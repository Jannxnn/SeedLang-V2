/* ============================================================================
 * SeedLang GPU 渲染运行时（D3D12，纯 C�?
 *
 * 设计�?
 *   - Seed 侧只负责场景逻辑与顶点组装（世界坐标 / 法线 / UV / 颜色�?
 *   - 这里负责设备、交换链、深度缓冲、PSO、常量缓冲、纹理、绘�?
 *   - 顶点�?i32 定点数组（跨语言不传浮点数组），每顶�?12 �?int32�?
 *       [0..2] x,y,z      世界坐标 * 256
 *       [3..5] nx,ny,nz   法线 * 256
 *       [6..7] u,v        UV * 1024
 *       [8]    rgb        0xFFRRGGBB（负的等位表示）
 *       [9]    material   bit0..7 自发�?/ bit8..15 粗糙�?/ bit16..23 高光强度
 *       [10]   alpha      0..255�? = 用颜色高字节�?
 *       [11]   flags      0 受光 / 1 不受�?/ 2 NDC 直通（HUD�?
 *
 * 帧结构（2026-11-25 起是**�?pass**，不是一路直画）�?
 *   1. 阴影 pass   —�?2048² 深度图，正交光锥，只画世界空间顶�?
 *   2. 天空 pass   —�?全屏三角形，反投影出射线做渐�?+ 太阳
 *   3. 场景 pass   —�?R16G16B16A16 浮点靶，阴影 + 高光 + 边缘�?+ �?
 *   4. Bloom       —�?1/4 �?1/8 两级亮度提取 + 可分离高�?
 *   5. 合成        —�?ACES 色调映射 + FXAA-lite + 暗角 + 颗粒 �?backbuffer
 *   6. HUD pass    —�?NDC 批次直接�?backbuffer（不过色调映射，保持锐利�?
 *
 * 之所以要重构成「先记录、后提交」：阴影 pass 必须把同一批顶点再画一遍，
 * 而即时模式在 `gpu.mesh()` 返回时已经把顶点画掉了�?
 *
 * backbuffer 尺寸与窗口客户区解耦（DXGI_SCALING_STRETCH），因此可以�?
 * 1080p 屏上直接渲染 4K 验证性能�?
 * ========================================================================== */
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <initguid.h>
#include <windows.h>
#include <d3d12.h>
#include <dxgi1_6.h>
#include <d3dcompiler.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <math.h>

/* float �?half。AO 的取值范围是 [0,1]，不需要处理非规格化数精度�?
 * 但指数区间要夹住，否则半浮点溢出会变�?Inf 把画面打成全白�?*/
static unsigned short sl_f2h(float f)
{
  unsigned int x, sign, exp, mant;
  memcpy(&x, &f, 4);
  sign = (x >> 16) & 0x8000u;
  exp = (x >> 23) & 0xffu;
  mant = x & 0x7fffffu;
  if (exp == 0)
    return (unsigned short)sign;
  if (exp >= 143) /* �?2^16：饱和到 half 最大�?*/
    return (unsigned short)(sign | 0x7bffu);
  if (exp <= 112) /* < 2^-15：直接归�?*/
    return (unsigned short)sign;
  return (unsigned short)(sign | ((exp - 112) << 10) | (mant >> 13));
}

/* �?sl_win32_rt.c 提供 */
extern void *sl_win32_hwnd(void);
extern int sl_win32_fb_w;
extern int sl_win32_fb_h;
extern int sl_win32_gpu_owned;
extern void sl_win32_force_repaint(void);

#define SL_GPU_FRAMES 3
#define SL_GPU_MAX_TEX 4
#define SL_GPU_VB_BYTES (48u * 1024u * 1024u) /* 48MB / 帧，约 100 万顶点 */
#define SL_GPU_MAX_BATCH 8192                 /* 每帧最多 8192 次 mesh 提交 */
#define SL_GPU_HEADER 38u  /* 0..3 纹理 4 阴影 5 场景 6..11 bloom 12/13 光照 14 AO 15 深度 16 立方阴影 17 聚光 18 反射 19 噪声 20 AO乒乓 21 雾靶 22/23 反射模糊 26..29 法线 30..32 管状光源 33 点光源阴影 34..36 点光源缓冲 */
#define SL_TUBE_MAX 64u    /* 每帧最多自动提取 64 段 3D 管状/线段面光源用于 GGX 镜面高光与彩色体积雾 */
#define SL_PT_MAX 16u      /* 最多 16 盏动态点光源（按功率降序，前 g_ptShadowN 盏自动配全向立方体软阴影） */
#define SL_PT_SHADOW_MAX SL_PT_MAX /* 阴影图集容量上限：每一盏都有资格配阴影 */
#define SL_PT_SHADOW_RES 256u       /* 每个立方面的默认边长；SEED_GPU_PT_SHADOW_RES 覆盖（512 约 +1ms / 96MB，画面差异均值仅 0.01） */

/* 点光源阴影图集的运行时配置：图集创建前由 sl_gpu_pt_shadow_cfg() 读环境变量定型，之后不变。
   SEED_GPU_PT_SHADOW_N    配阴影的盏数（1..16，默认 16）
   SEED_GPU_PT_SHADOW_RES  每个立方面边长（32..1024，默认 256） */
static int g_ptShadowN = (int)SL_PT_SHADOW_MAX;
static int g_ptShadowRes = (int)SL_PT_SHADOW_RES;
static void sl_gpu_pt_shadow_cfg(void)
{
  static int done = 0;
  const char *sn, *sr;
  int v;
  if (done) return;
  done = 1;
  sn = getenv("SEED_GPU_PT_SHADOW_N");
  sr = getenv("SEED_GPU_PT_SHADOW_RES");
  if (sn) { v = atoi(sn); if (v < 1) v = 1; if (v > (int)SL_PT_SHADOW_MAX) v = (int)SL_PT_SHADOW_MAX; g_ptShadowN = v; }
  if (sr) { v = atoi(sr); if (v < 32) v = 32; if (v > 1024) v = 1024; g_ptShadowRes = v; }
}
#define SL_GPU_CB_STRIDE 2048u /* 常量缓冲 256 对齐。矩阵+向量 ~480 + 体积光 512 + PBR 80
                                 * 共 1072 字节；16 个发光体槽（godSrc+godCol 各 256B）
                                 * 装不下 1024，扩到 2048。 */
/* 每帧一套 CB 的槽位表（改这里必须同步各 sl_gpu_cb_bind 的调用点）：
 *   0 场景/阴影/深度   1..6 bloom 下采样 L0..L5   7..11 bloom 上采样 L5->L0
 *   12 合成   13 HUD   14 体积光   15..17 平面反射(地板/左墙/右墙)
 *   18 自动曝光   19..21 原生 D3D12 SSAO   22 体积雾模糊   23/24 地板反射预滤波 H/V */
#define SL_GPU_CB_PASS 27u
#define SL_GPU_BLOOM_LEVELS 6 /* 1/2 1/4 1/8 1/16 1/32 1/64 */
#define SL_GPU_SHADOW 2048u
/* 逐光源立方体阴影：每个发光体 6 面，面分辨率 256?
   存的是「该方向上最近遮挡物到光源的线性距离?R32_FLOAT)?
   体积雾拿采样点距离直接比较，避免投影 z 的非线性换算?*/
#define SL_GOD_SHADOW_RES 256u
#define SL_GOD_LIGHTS 16                      /* ?godSrc[16] 对齐 */
#define SL_GOD_FACES (SL_GOD_LIGHTS * 6)      /* 96 ?*/
/* 平面反射的镜面数：0=地板(锐利) 1=左墙 2=右墙 3=地板宽核预滤波散光 */
#define SL_MIRROR_PLANES 4
#define SL_GPU_MAX_MIP 14u /* 2^13 覆盖�?1x1，够 8192 见方的贴�?*/

typedef struct {
  float p0[4];  /* xyz=线段起点, w=管半径(米) */
  float p1[4];  /* xyz=线段终点, w=总辐射功率 */
  float col[4]; /* rgb=归一化线性色, w=保留 */
} SlTubeLight;

typedef struct {
  float pos[4]; /* xyz=世界坐标, w=辐射强度(0=关) */
  float col[4]; /* rgb=线性光色, w=球体半径(米, 默认0.08) */
  float fx[4];  /* x=物理射程(米), y=阴影槽位(-1=无阴影, 0..3=立方图编号), zw=保留 */
} SlPointLight;

typedef struct {
  float x, y, z;
  float nx, ny, nz;
  float u, v;
  float r, g, b, a;
  float emis;  /* bit0..7 */
  float tex;
  float flags;
  float rough; /* bit8..15，归一化到 0..1 */
  float spec;  /* bit16..23，归一化到 0..1 */
  float matPad;/* mat.y 占位（VSIn mat �?float2�?*/
  float ir, ig, ib; /* 面到面辐照度（radiosity），TEXCOORD3，同三角形三顶点同�?*/
} SlGpuVert;

typedef struct {
  float viewProj[16];
  float lightVP[16];
  float invViewProj[16];
  float eye[4];
  float lightDir[4]; /* 光照行进方向�? -指向光源），着色器�?dot(n, -lightDir) */
  float amb[4];
  float fogColor[4];
  float fogParam[4]; /* near, far, blurDirX, blurDirY */
  float sun[4];      /* rgb, w = 强度 */
  float post[4];     /* exposure, bloomStrength, time, grain */
  float misc[4];     /* 1.5/shadowSize, worldTexel, shadowOn, texProbe */
  float screen[4];   /* fbW, fbH, 1/fbW, 1/fbH */
  float aoParam[4];  /* on, strength, radius, bias */
  float lmXZ[4];     /* lightmap: minX, minZ, 1/spanX, 1/spanZ */
  float lmFill[4];   /* 第二光源方向(指向光源) xyz + 强度 */
  float lmColor[4];  /* 第二光源颜色 rgb + 启用 */
  float emParam[4];  /* x=发光贴图强度 y=启用 z=保留 w=保留 */
  float heat[4];     /* xy=热源屏幕uv z=半径(uv) w=强度(0=关闭) */
  float heatAnim[4]; /* x=累计时间(�? —�?热浪湍流相位 */
  float ptParam[4];     /* x=动态点光源数量（槽位光源统一走 StructuredBuffer t14，这里不再存单盏复本） */
  /* 体积光（丁达尔）：godParam = on, σs, 1/R(窗口), 保留�?
     godSrc[16] = xyz=光源世界坐标, w=总辐射功率（0=无效）；
     godCol[16] = rgb=光源归一化线性色, a=保留�?*/
  float godParam[4];
  float godSrc[16][4];
  float godCol[16][4];
  /* 雾密�?3D 噪声：x=尺度(1/�? y=强度(0=均匀�? z/w=保留�?
     均匀介质只能散射出均匀辉光；真实丁达尔靠密度不均匀被光线切出结构�?*/
  float godNoise[4];
  /* ---- 物理化光照参数（2026-11-27�?--- */
  float pbr[4];      /* x=启用 y=高光总倍率 z=环境镜面倍率 w=AO 作用于直射光的比�?*/
  float shadowP[4];  /* x=光源角半�?弧度) y=遮挡者搜索半�?纹素) z=最大半�?纹素) w=PCF  taps */
  float skyP[4];     /* x=天顶线性rgb 强度 y=地平线强�?z=地面反弹色强�?w=太阳盘角半径 */
  float fogP[4];     /* x=密度(1/�? y=高度衰减(1/�? z=参考高�?w=内散射相�?g */
  float texMod[4];   /* x=纹理调制系数 k（默�?0.72�?y=环境光综合系�?z=发射亮度归一�?1=开) */
  float postFx[4];   /* x=bloom近场权重 y=bloom远场权重 z=丁达尔步�?w=丁达尔消光系�?*/
  /* 聚光灯：spotPos.xyz=位置 w=强度(0=�?；spotDir.xyz=方向 w=cos外锥半角�?
     spotCol.rgb=颜色 a=cos内锥半角。锥形衰减给光束明确边界 —�?宽面光源只产�?
     弥散辉光，锥形光源才能在雾里切出可见光柱�?*/
  float spotPos[4];
  float spotDir[4];
  float spotCol[4];
  /* 聚光灯衰减：x=近场软化半径²(米�? y=作用距离上限(�? z/w 预留�?
     理想点光源是 1/d²，贴近发射体必然爆白，R16F 还会把这段巨大动态范围量化成
     洋葱圈；真实灯有发光面尺寸，�?1/(r²+d²) 就平滑了。r �?
     SeedLang �?gpu.spotFalloff(soften, maxDist) 给�?*/
  float spotFx[4];
  /* 六个立方体面的相对视图矩阵：C 侧用 sl_gpu_look_at 算好（主相机那套已验证）�?
     HLSL 里不再手写基向量 —�?手写版本的手性写反了，导致整个图集零写入�?*/
  float faceV[6][4][4];
  /* 聚光灯专�?2D 阴影：spotVP = 灯视角的 view*proj；spotS = x=开�?y=分辨�?z=偏置 */
  float spotVP[16];
  float spotS[4];
  /* 平面反射（SeedLang gpu.reflect / gpu.reflectWalls）：
     x=开�?0/1) y=强度 z=模糊半径(镜像靶纹�? w=镜面坐标(�?�?
     地板�?y 轴平面（w=高度），左右墙用 x 轴平面（w=X 坐标）�?
     镜像 pass �?x 被强制写 0 —�?那一趟的 PSMain 不能采样自己正在写的靶�?*/
  float mirrorP[4];
  float mirrorP2[4];  /* 左墙：保�?x > w 的那一�?*/
  float mirrorP3[4];  /* 右墙：保�?x < w 的那一�?*/
  /* 镜像 pass 专用：x=模式(0=Y 平面/地板 1=X 平面/侧墙) y=平面坐标 z=方向符号 */
  float mirrorPass[4];
  /* 屏幕空间尘埃粒子（gpu.dust）：x=粒子�?y=世界尺寸(�? z=漂移速度(�?�? w=亮度�?
     粒子位置�?SV_InstanceID �?VS �?hash 出来并随时间漂移 + 世界对齐网格 wrap�?
     所�?CPU 每帧只写�?4 个数，不传顶点、不�?structured buffer�?*/
  float dustP[4];
  /* 每体积雾光源簇的真实空间方差半径²（Σ|p-c|²·E/ΣE）：小灯保持 0.12，大圆拱不再在空心质心处聚出假亮点 */
  float godRad[16];
} SlGpuCB;

static struct {
  int inited, ok;
  int fbW, fbH;
  int winW, winH;
  HWND hwnd;

  ID3D12Device *dev;
  ID3D12CommandQueue *queue;
  IDXGISwapChain3 *swap;
  ID3D12DescriptorHeap *rtvHeap;
  ID3D12Resource *rt[SL_GPU_FRAMES];
  D3D12_CPU_DESCRIPTOR_HANDLE rtv[SL_GPU_FRAMES];
  UINT rtvSize;
  UINT dsvSize;
  UINT idx;

  ID3D12Resource *depth;
  ID3D12DescriptorHeap *dsvHeap;
  D3D12_CPU_DESCRIPTOR_HANDLE dsv;
  D3D12_RESOURCE_STATES depthState;

  /* 场景 HDR �?+ 两级 bloom + 阴影�?*/
  ID3D12Resource *sceneMs;          /* MSAA 渲染靶；g_msaa==1 时为 NULL */
  D3D12_CPU_DESCRIPTOR_HANDLE sceneMsRtv;
  D3D12_RESOURCE_STATES sceneMsState;
  ID3D12Resource *scene;
  D3D12_CPU_DESCRIPTOR_HANDLE sceneRtv;
  D3D12_RESOURCE_STATES sceneState;
  ID3D12Resource *bloom[SL_GPU_BLOOM_LEVELS]; /* L0=1/2 �?L5=1/64，链式上采样�?L0 含全部尺�?*/
  D3D12_CPU_DESCRIPTOR_HANDLE bloomRtv[SL_GPU_BLOOM_LEVELS];
  D3D12_RESOURCE_STATES bloomState[SL_GPU_BLOOM_LEVELS];
  ID3D12Resource *shadow;
  D3D12_CPU_DESCRIPTOR_HANDLE shadowDsv;
  D3D12_RESOURCE_STATES shadowState;
  /* 逐光源立方体阴影（体积雾用）：R32_FLOAT 数组 96 �?+ 各自 RTV + 共享深度�?*/
  ID3D12Resource *godShadow;
  D3D12_RESOURCE_STATES godShadowState;
  D3D12_CPU_DESCRIPTOR_HANDLE godShadowRtv[SL_GOD_FACES];
  ID3D12DescriptorHeap *godShadowRtvHeap;
  /* 聚光灯专�?2D 深度阴影（不�?256² 立方体图，避免掠射角假影与面分界直边�?*/
  ID3D12Resource *spotShadow;
  D3D12_CPU_DESCRIPTOR_HANDLE spotShadowRtv;
  ID3D12DescriptorHeap *spotShadowRtvHeap;
  int spotS_on;
  D3D12_RESOURCE_STATES spotShadowState;
  /* 平面反射：半分辨�?R16G16B16A16_FLOAT **数组**�? �?
     (0=地板 y 平面, 1=左墙 x 平面, 2=右墙 x 平面) + 共用一�?1x 深度�?
     用数组而不是三张纹理：一�?SRV 槽（18）就够、采样函数只需多一�?slice 参数�?
     根签名也不用再加描述符表。靶�?fbW/fbH 变化，在 create_targets 里重建�?*/
  ID3D12Resource *mirror;
  D3D12_CPU_DESCRIPTOR_HANDLE mirrorRtv[SL_MIRROR_PLANES];
  ID3D12Resource *mirrorMs;          /* MSAA 镜像渲染靶（g_msaa>1 时先画此靶再 Resolve 到 mirror[slice]） */
  D3D12_RESOURCE_STATES mirrorMsState;
  D3D12_CPU_DESCRIPTOR_HANDLE mirrorMsRtv;
  ID3D12Resource *mirrorTmp;         /* 地板反射宽核预滤波中间靶 A（1x，SRV 槽 22） */
  D3D12_RESOURCE_STATES mirrorTmpState;
  ID3D12Resource *mirrorTmp2;        /* 地板反射宽核预滤波中间靶 B（1/2 分辨率，SRV 槽 23） */
  D3D12_RESOURCE_STATES mirrorTmp2State;
  D3D12_CPU_DESCRIPTOR_HANDLE mirrorTmp2Rtv;
  ID3D12DescriptorHeap *mirrorRtvHeap;
  D3D12_RESOURCE_STATES mirrorState;
  ID3D12Resource *mirrorDepth;
  D3D12_CPU_DESCRIPTOR_HANDLE mirrorDsv;
  ID3D12DescriptorHeap *mirrorDsvHeap;
  int mirrorW, mirrorH;
  int mirrorDrawn; /* 位掩码：bit0 地板 / bit1 左墙 / bit2 右墙 —�?�?pass 只采渲过的片 */
  /* 体积雾的 3D 噪声纹理�?4³ R8_UNORM，value noise 4 个倍频，SRV �?19）�?
     程序�?hash 噪声只有 8 个格点插值，肉眼能看�?块状静止"；一张真正的 3D
     噪声�?+ 双频不同速度滚动，才�?空气在流�?的结构�?*/
  ID3D12Resource *fogNoise;
  D3D12_RESOURCE_STATES fogNoiseState;
  ID3D12Resource *fogTex;            /* 半分辨率体积雾独立靶（SRV 槽 21），先渲染再双边模糊并入 bloom[0] */
  D3D12_RESOURCE_STATES fogTexState;
  ID3D12DescriptorHeap *fogRtvHeap;
  D3D12_CPU_DESCRIPTOR_HANDLE fogRtv;
  ID3D12Resource *godShadowDepth;
  D3D12_CPU_DESCRIPTOR_HANDLE godShadowDsv;
  ID3D12PipelineState *psoGodShadow;
  ID3D12PipelineState *psoGodShadowMI;
  ID3D12PipelineState *psoPtShadow;
  ID3D12Resource *ptShadow;
  D3D12_RESOURCE_STATES ptShadowState;
  ID3D12DescriptorHeap *ptShadowRtvHeap;
  D3D12_CPU_DESCRIPTOR_HANDLE ptShadowArrayRtv;
  ID3D12PipelineState *psoSpot2D; /* 多实例版�? �?DrawInstanced 渲完全部�?*/
  /* 平面反射：Y 平面（地板）�?X 平面（侧墙）各一套，每套两个混合状�?
     （不透明 + 加法，让火焰/发光体也进倒影）。背面剔除在镜像里要翻转�?
     �?g_pso_cull_override �?build_psos 期间临时覆盖，不额外�?PSO�?*/
  ID3D12PipelineState *psoMirrorY;
  ID3D12PipelineState *psoMirrorYAdd;
  ID3D12PipelineState *psoMirrorX;
  ID3D12PipelineState *psoMirrorXAdd;
  ID3D12PipelineState *psoMirrorSky; /* 镜像的天空：单采样版（镜像靶不是 MSAA�?*/
  ID3D12PipelineState *psoDust;      /* 尘埃粒子：instanced billboard + 加法混合 */
  D3D12_CPU_DESCRIPTOR_HANDLE godShadowArrayRtv; /* 覆盖全部 96 片的数组视图 */
  /* 立方体阴影专用的 256B 常量缓冲：lightVP 在偏�?64、eye 在偏�?144�?
     �?SlGpuCB 布局对齐，这样能直接复用 VSGodShadow �?lightVP / PS �?eye�?*/
  ID3D12Resource *godShadowCB;
  unsigned char *godShadowCBMap;
  D3D12_GPU_VIRTUAL_ADDRESS godShadowCBGpu;
  int bloomW[SL_GPU_BLOOM_LEVELS], bloomH[SL_GPU_BLOOM_LEVELS];

  /* CUDA 环境光遮蔽：1x 深度预通道 �?回读 �?DLL �?�?R16_FLOAT 贴图 �?场景采样�?
   * 深度�?AO 都只走这一�?1x 通道，主 pass �?MSAA 深度不参与�?*/
  ID3D12Resource *aoDepth;
  D3D12_CPU_DESCRIPTOR_HANDLE aoDepthDsv;
  D3D12_RESOURCE_STATES aoDepthState;
  ID3D12Resource *aoTex;
  D3D12_RESOURCE_STATES aoTexState;
  ID3D12Resource *aoTemp;
  D3D12_RESOURCE_STATES aoTempState;
  ID3D12DescriptorHeap *aoRtvHeap;
  D3D12_CPU_DESCRIPTOR_HANDLE aoRtv;
  D3D12_CPU_DESCRIPTOR_HANDLE aoTempRtv;
  ID3D12Resource *aoRb;   /* READBACK：深度从这里回到主机 */
  ID3D12Resource *aoUp;   /* UPLOAD：AO 从主机回�?GPU */
  unsigned char *aoUpMap;
  UINT aoPitch;           /* 深度回读行距�?B/px�?56 对齐�?*/
  UINT aoUpPitch;         /* AO 上传行距�?B/px�?56 对齐�?*/
  float *aoHost;          /* w*h，DLL 写这�?*/
  unsigned short *aoHalf; /* w*h，转 half 后上�?*/
  float *depthHost;       /* w*h，从回读堆拷出来 */
  int aoOn;
  int aoReady;   /* 至少拿到过一�?CUDA 结果，贴图内容才可信 */
  int aoW, aoH;          /* AO 贴图尺寸 = 帧缓冲的一�?*/
  int depthW, depthH;    /* 深度回读是全分辨�?*/
  float *depthHalf;      /* 降采样后的深度，喂给 CUDA */

  /* CUDA 烘焙光照贴图：三角形主机副本 �?DLL �?half �?R16_FLOAT SRV�?
   * 首帧烘焙一次；SEED_GPU_LM_REFRESH 可设成每 N 帧重烘�?*/
  ID3D12Resource *lmTex;
  D3D12_RESOURCE_STATES lmTexState;
  ID3D12Resource *lmUp;
  unsigned char *lmUpMap;
  UINT lmUpPitch;
  float *lmHost;
  unsigned short *lmHalf;
  float *lmTris;         /* triCount * 9 floats */
  int lmTriN, lmTriCap;
  int lmOn, lmBaked, lmRefresh;
  float lmMinX, lmMinZ, lmSpanX, lmSpanZ;

  /* 材质自发光烘焙：发光三角�?�?RGB 辐照度贴图（RGBA16F, t5 / SRV 13）�?
     与方向光光照贴图共用同一份三角形主机副本，但只积�?emis>0 的面�?*/
  ID3D12Resource *emTex;
  D3D12_RESOURCE_STATES emTexState;
  ID3D12Resource *emUp;
  unsigned char *emUpMap;
  UINT emUpPitch;
  float *emHost;       /* res*res*3 */
  unsigned short *emHalf; /* res*res*4 */
  /* res*res：每个 texel 的「竖直高度上限」——从地面沿 +Y 第一个撞到的遮挡面
     世界 y，撞不到为 1e4。只依赖静态遮挡几何，与光源无关，首帧烘一次。 */
  float *emHostH;
  float *emTris;       /* emitN * 6 floats: 发光面中�?xyz + 线�?rgb */
  int emTriN, emTriCap;
  int emOn, emBaked;
  int emRefresh;       /* >0 = 每 N 帧重烤发光贴图；0 = 首帧一次（旧行为）*/

  /* 面到面辐照度（radiosity）：每接收面 16 float
     （顶�?+法线3+线性albedo3+emisFlag），输出每面 3 float RGB�?
     烘焙后写回顶�?ir/ig/ib�?*/
  float *radRecv;      /* recvN * 16 */
  float *radOut;       /* recvN * 3：CUDA 烘焙的每�?irr */
  float *radCache;     /* recvN * 9：上一轮顶点插值结果，几何/光源没变时直接回�?*/
  float *radVOut;      /* recvN * 9：每顶点 rgb，写回顶点缓冲的�?*/
  SlGpuVert **radVPtr; /* recvN 个：每面第一个顶点在 vbMap 里的指针，用于写�?irr */
  int radRecvN, radCap;
  /* 动态发光面（flags=4）：低面数代理几何，每帧单独�?bounce=0 的辐照度�?
     叠加到静态缓存后再写回顶点。球移动只影响这一份，静态缓存不打穿�?*/
  float *dynEmit;      /* emitN * 9：中�?法线/线性rgb×面积×emis */
  float *dynOut;       /* recvN * 3 */
  int dynEmitN, dynEmitCap;
  /* 体积雾专用发光面表（flags�?，阈值远低于 g_emThreshold）�?
     理由：场景里的发光球 emis 只有 110/255�?.43，低�?radiosity �?0.55 门限�?
     于是根本没被收集 —�?表现为「球体没有体积光晕、地面没有彩色反照」�?
     这份表只�?sl_gpu_god_sources，不参与烘焙，不影响 radiosity 成本�?*/
  float *godEmit;      /* godEmitN * 9：中�?法线/线性rgb×面积×emis */
  int godEmitN, godEmitCap;
  int radOn, radBaked, radBounce;
  int radApiOn;        /* 通过 gpu.radiosity() 显式启用：自动屏蔽旧 XZ emiMap 避免地板重复计光 */
  int radCacheValid;   /* 缓存可用：recv/emit 内容�?radCacheBounce 都一�?*/
  int radCacheBounce;  /* 缓存对应的反弹次�?*/
  unsigned long long radCacheHash; /* recv+emit 的内容哈�?*/

  ID3D12RootSignature *rootSig;
  ID3D12RootSignature *postSig;
  ID3D12PipelineState *pso;
  ID3D12PipelineState *psoBlend;
  ID3D12PipelineState *psoAdd;     /* 世界空间加法混合：火�?火花 */
  ID3D12PipelineState *psoShadow;
  ID3D12PipelineState *psoNdc;
  ID3D12PipelineState *psoNdcBlend;
  ID3D12PipelineState *psoSky;
  ID3D12PipelineState *psoDepth;
  /* bloom 链：DownFirst = 13-tap 下采�?+ 阈值提取（L0），Down = �?13-tap，Up = 9-tap 帐篷 + 加法混合 */
  ID3D12PipelineState *psoDownFirst;
  ID3D12PipelineState *psoDown;
  ID3D12PipelineState *psoUp;
  ID3D12PipelineState *psoAe;       /* 自动曝光测光：scene -> 8x8 log2 亮度 */
  ID3D12PipelineState *psoAoRaw;    /* 原生 D3D12 SSAO 原始遮蔽 pass */
  ID3D12PipelineState *psoAoBlur;   /* 原生 D3D12 SSAO 可分离双边模糊 pass */
  ID3D12PipelineState *psoGodRay;
  ID3D12PipelineState *psoGodBlur;  /* 体积雾深度感知双边模糊 + 加法并入 bloom[0] */
  ID3D12PipelineState *psoMirrorBlur; /* 地板反射宽核可分离高斯预滤波（生成湿地面光晕散射） */
  ID3D12PipelineState *psoComposite;

  ID3D12DescriptorHeap *srvHeap;
  D3D12_CPU_DESCRIPTOR_HANDLE srvCpu[SL_GPU_HEADER];
  D3D12_GPU_DESCRIPTOR_HANDLE srvGpu[SL_GPU_HEADER];
  UINT srvSize;
  int texCount;

  ID3D12Resource *texRes[SL_GPU_MAX_TEX];
  ID3D12Resource *texUpload[SL_GPU_MAX_TEX];
  ID3D12Resource *texNrm[SL_GPU_MAX_TEX];    /* 自动生成的切线空间法线(.rgb) + 微粗糙度(.a)贴图（SRV 26..29） */
  ID3D12Resource *texNrmUp[SL_GPU_MAX_TEX];
  ID3D12Resource *tubeBuf[SL_GPU_FRAMES];    /* 管状面光源 StructuredBuffer（SRV 30..32） */
  unsigned char *tubeMap[SL_GPU_FRAMES];
  int tubeCount;
  unsigned long long tubeCacheHash;
  SlTubeLight tubeCpu[SL_TUBE_MAX];
  ID3D12Resource *ptBuf[SL_GPU_FRAMES];      /* 动态点光源 StructuredBuffer（SRV 34..36） */
  unsigned char *ptMap[SL_GPU_FRAMES];
  SlPointLight ptSlots[SL_PT_MAX];           /* 16 槽持久化点光源定义 */
  SlPointLight ptPacked[SL_PT_MAX];          /* 按功率降序打包后的本帧活动光源 */
  int ptCount;
  int ptShadowCount;

  ID3D12CommandAllocator *alloc[SL_GPU_FRAMES];
  ID3D12GraphicsCommandList *list;
  ID3D12Fence *fence;
  HANDLE fenceEv;
  UINT64 fenceVal;
  UINT64 frameFence[SL_GPU_FRAMES]; /* 每帧槽位的独立完成 fence，实现三缓冲 CPU/GPU 并行 */
  UINT64 aeFence;                   /* 自动曝光最近一次 CopyTextureRegion 对应的 fence */
  int aeRecordedThisFrame;
  int lastTex;                      /* 当前 pass 已绑定的纹理槽缓存，避免重复绑表 */

  ID3D12Resource *vb[SL_GPU_FRAMES];
  unsigned char *vbMap[SL_GPU_FRAMES];
  UINT64 vbGpu[SL_GPU_FRAMES];
  UINT vbUsed[SL_GPU_FRAMES];

  ID3D12Resource *cb;
  unsigned char *cbMap;
  UINT64 cbGpu;

  int frameOpen;
  int blendOn;
  long long verts, calls;
  int texBound;
  int dbgDone;

  /* 批次录制：mesh() 只往 VB 里追加顶点并记一条批次，end() 时才真正提交�?
   * 世界批次要画两遍（阴�?+ 场景），NDC 批次留到合成之后�?*/
  int nbatch;
  float clearR, clearG, clearB;
  float bmin[3], bmax[3];
  int hasWorld;

  /* 回读：把 backbuffer 原样导出 BMP，用于无头验�?1080p/2K/4K 真实像素 */
  int frameNo;
  int dumpFrame;
  /* 连续 dump 帧数（SEED_GPU_DUMP_SEQ，默�?1 = 老行为）�?
     单帧 dump 只能�?某时刻长什么样"，查不了时序问题（频�?闪烁/爬行）�?
     >1 时从 dumpFrame 起连�?N 帧，文件�?<path>_<frameNo>.bmp，最后一帧存完才退出�?*/
  int dumpSeq;
  int dumpDone;
  int dumpExit;
  int novsync;
  int perfOn; /* SEED_GPU_PERF=1：每 60 帧打印平�?最差帧时间 */
  char dumpPath[512];
  ID3D12Resource *rb;
  UINT rbPitch;
} g;

/* 发光三角形顶点副本（每面 12 float：v0 xyz / v1 xyz / v2 xyz / 线性rgb×emis），
   只给 CUDA 的解析积分内核用。g.emTris 的 9 float 布局被 godray 与 radiosity
   共享，不能改，所以单开一条流。 */
static float *g_emFace = NULL;

typedef struct {
  UINT first; /* VB 里的顶点下标 */
  UINT count;
  int blend;
  int tex;
  int ndc;
  int emis; /* 自发光批次：默认不进太阳阴影 pass，见 SEED_GPU_EM_SHADOW */
} SlGpuBatch;

static SlGpuBatch g_batch[SL_GPU_MAX_BATCH];

static SlGpuCB g_cb;
static int g_dbgDone;

/* 合成参数（gpu.grade 可改）。默认值调过一轮：曝光 1.05、bloom 0.55�?
 * g_grain 现在�?*输出抖动**幅度，单�?8-bit LSB（不是线性空间的胶片颗粒）�?
 * 0.75 LSB 足以打散雾与 ACES 的色阶断层，又低于人眼在纯色块上的分辨阈�?
 * 旧�?0.006 是线性空间颗粒，gamma 后在暗部放大 10 倍以上，�?阴影噪点"的根源�?*/
static float g_exposure = 1.05f;
/* 手动曝光（grade / SEED_GPU_EXPOSURE 写的值）：自动曝光关闭时回到它 */
static float g_exposureManual = 1.05f;
static float g_bloom = 0.20f; /* 6 级叠加后的总能量远大于旧两级；0.20 与旧 0.55 视觉相当 */
static float g_grain = 0.75f;
static int g_shadowOn = 1;
/* 自发光体是否参与太阳阴影（默认不参与）：见 sl_gpu_mesh 里 b->emis 的说明。
   -1 = 未读环境变量。 */
static int g_emShadowOn = -1;
static int sl_gpu_em_shadow_on(void)
{
  if (g_emShadowOn < 0) {
    const char *e = getenv("SEED_GPU_EM_SHADOW");
    /* 默认 1 = 保留「不透明发光体也挡太阳」的物理行为；=0 时发光批次不进
       shadow pass，地面上的光斑旁边不再拖着那块离本体近 2 米的硬黑块。 */
    g_emShadowOn = (e && e[0] == '0') ? 0 : 1;
  }
  return g_emShadowOn;
}

/* 每级上采样的散射系数：低一级的帐篷模糊按这个比例加进高一级�?
 * 0.80 让远场逐级衰减（到 1/64 那级�?0.33），近处亮边�?1/2 �?
 * 主导、远处只剩一层很淡的�?—�?这是"亮处向外渗出但不糊成一�?的比例�?
 * SEED_GPU_BLOOM_SCATTER 可调�?.5 更紧致，0.85 更雾�?*/
static float g_bloomScatter = 0.80f;
/* 分级散射：近场（L1→L0）与远场（L5→L4）分开调。真实镜头眩光近处陡远处缓，
 * 统一系数会让远场偏重、整幅蒙彩雾。SEED_GPU_BLOOM_NEAR / _FAR 可调�?*/
static float g_bloomNear = 0.85f;
static float g_bloomFar = 0.62f;
/* 丁达�?ray march 步数与消光系数�?4 步比�?12 步条纹减半；
 * σt=1.8 让光柱在 ~0.5 屏幕距离处衰减到 40%，远处自然消失不截断�?*/
static int g_godSteps = 16;      /* 世界空间 march 步数；实�?48�?6 �?1.9ms 且观感无�?*/
static float g_godSigma = 0.011f; /* sigma_t = sigma_s + sigma_a，必须不小于 sigma_s */
/* march 抖动相位档位（写进体积光专属 CB 槽的 misc.w，由 PSGodRay 选分支）�?
 *   0 = 固定半步（旧行为：采样点排在等距格上，光柱里「一级一级」的横阶�?
 *   1 = IGN 整条射线共用一个相位（上一版默认）
 *   2 = Bayer8Rot 整条共用
 *   3 = IGN 逐段相位（每步一个相位，黄金比旋转）
 *   4 = IGN 分组相位（每 4 步一个相位；斜向网纹会回来，只作对比�?
 *   5 = **GodHash 逐段相位（默认）**：各向同性白噪声，amp>1 时不会和像素网格拍出摩尔�?
 *   6 = IGN/GodHash 混合（各半），最保守的一档（噪音略低、仍无摩尔纹�?
 *   注：Bayer8Rot 整条/逐段都实测更差（8×8 离散相位撞成明显的迷宫块），只保留对比档 2�?
 * SEED_GPU_GOD_JIT 可覆盖，用于 A/B�?*/
static int g_godJit = 5;
/* 每个发光体的作用半径（米）�? = 不截断。本渲染器没有逐光源阴影，
   不截断会让远处光源的散射把整间屋子糊成均匀白雾；截断后变成局部光晕�?*/
static float g_godWin = 0.0f; /* 0 = 不截断：遮挡由逐光源立方体阴影负责 */
/* 本帧真的渲了立方体阴影的发光体数量；聚光灯紧排在它们后面占一格�?
   必须�?bind(0) 之前算好并写�?CB，否则阴�?VS 读到的是上一帧的值�?*/
static int g_godShN = 0;
static int g_godCubeN = 0; static int g_godCubeDrawn = 0;
/* 本帧实际参与立方体阴影的光源数量（sl_gpu_god_sources 里写）�?*/
static int g_godSrcN = 0;
/* 雾密�?3D 噪声：尺�?1/�? 与强�?0=均匀�?。由 SeedLang �?gpu.godNoise(...) 设置�?*/
static float g_godNoiseScale = 1.2f;
static float g_godNoiseAmt = 0.0f;
/* 密度场漂移速度（米/秒量级）�? = 静态（默认，与历史画面一致）�?*/
static float g_godNoiseDrift = 0.0f;
/* 太阳对体积雾的散射强度。只有开孔场景才该有值：FogShadow 会把孔外的采样点
   全遮掉，于是只有光柱那一柱空气被照亮。由 SeedLang �?gpu.godSun(...) 设置�?*/
static float g_godSunAmt = 0.12f;
/* 聚光灯（SeedLang gpu.spotLight / gpu.spotOff）。默认关闭�?*/
static float g_spot[3] = {0.0f, 4.5f, 4.0f};   /* 位置 */
static float g_spotDir[3] = {0.0f, -0.5f, -1.0f}; /* 方向（会归一化） */
static float g_spotPower = 0.0f;
static float g_spotCosOut = 0.94f;  /* cos(20°) 外锥 */
static float g_spotCosIn = 0.985f;  /* cos(10°) 内锥 */
static float g_spotRGB[3] = {1.0f, 0.95f, 0.85f};
/* 近场软化半径（米）：0.5 对应 r²=0.25，是旧版的硬编码值�?
   理想点光�?1/d² �?d�? 处无界，贴脸就爆�?+ R16F 量化成同心环�?
   真实灯有发光面，1/(r²+d²) 才有界。r 越大近场越平�?*/
static float g_spotSoften = 0.5f;
/* 作用距离上限（米）：超出后线性衰减到 0�?/�?= 不截断�?*/
static float g_spotMaxDist = 22.0f;
/* 平面反射（SeedLang gpu.reflect）。strength 0 = 关闭；blur 以镜像靶纹素为单位；
   mirrorY = 镜面高度（米），本场景地板在 y=0�?*/
static int g_mirrorOn = 0;
static float g_mirrorStrength = 0.0f;
static float g_mirrorBlur = 1.0f;
static float g_mirrorY = 0.0f;
/* 侧墙平面反射（SeedLang gpu.reflectWalls）：x 平面，左右各一张切片�?
   约定：xL 是房间左墙（保留 x > xL 的一侧），xR 是右墙（保留 x < xR）�?*/
static int g_wallOn = 0;
static float g_wallStrength = 0.0f;
static float g_wallBlur = 1.0f;
static float g_wallXL = 0.0f;
static float g_wallXR = 0.0f;
/* 尘埃粒子（SeedLang gpu.dust）：count 0 = 关。粒子位置完全在 VS 里生成，
   CPU 只写 4 �?uniform —�?体积雾给不出"颗粒�?（连续介�?+ 光柱饱和），
   离散点才是尘埃�?*/
static int g_dustCount = 0;
static float g_dustSize = 0.02f;
static float g_dustSpeed = 0.25f;
static float g_dustBright = 1.0f;
/* �?C 侧：给立方体阴影�?6 个面的朝向。与 shader 里的 face 选择一一对应
   （face 0..5 = +X,-X,+Y,-Y,+Z,-Z）�?*/
static const float kGodFaceFwd[6][3] = {
  { 1.0f, 0.0f, 0.0f}, {-1.0f, 0.0f, 0.0f},
  { 0.0f, 1.0f, 0.0f}, { 0.0f,-1.0f, 0.0f},
  { 0.0f, 0.0f, 1.0f}, { 0.0f, 0.0f,-1.0f}
};
static const float kGodFaceUp[6][3] = {
  {0.0f, 1.0f, 0.0f}, {0.0f, 1.0f, 0.0f},
  {0.0f, 0.0f,-1.0f}, {0.0f, 0.0f, 1.0f},
  {0.0f, 1.0f, 0.0f}, {0.0f, 1.0f, 0.0f}
};
/* 说明：sl_gpu_look_at �?right=(fz,0,-fx)、up=f×r，对上面 6 个方�?
   自动得到�?kGodFaceUp 相同�?up，故渲染时不单独�?up�?*/

/* bloom 亮度提取阈值（线�?HDR）。旧�?0.65 太低：墙面被 radiosity 照到
 * 0.6~0.9，整面墙都算"发光"，六级远场一叠就是全屏灰�?—�?看起来像加了
 * 一层全局光�?.05 只留下灯板与真正的高光，墙退�?被照�?而不�?在发�?�?*/
static float g_bloomThreshold = 1.05f;

/* GI 总倍率（emParam[0]）�?026-11-27 �?shader 显式�?Lambert 出射 albedo·E/π�?
 * 所�?1.0 就是物理正确值。旧默认 0.32 �?shader 不除 π 年代�?π 的经验�?
 * �?.32×π�?.005），两者出图亮度一致；SEED_GPU_RAD_STRENGTH 现在是干净的艺术旋钮�?
 * 要复�?2026-11-25 那批「整体抬�?3 倍」的历史对比图，�?=3.14159�?*/
static float g_radStrength = 1.0f;
/* 动态发光代理面（flags=4）的辐照度倍率。写回顶�?irr 后与静�?GI 走同一�?
 * shader 路径（已�?π），所以旧 2.5 对应�?2.5×π�?.854。SEED_GPU_DYN_STRENGTH 可调�?*/
static float g_dynStrength = 7.854f;
/* 体积光（丁达尔）：强�?0=关闭。SEED_GPU_GODRAY 可调，默�?0.008�?
 * ⚠️ 别指望调大它就能在灯板场景看到光柱：PSGodRay 的散射源阈�?mx>1.6
 * 只放行「真正过曝的灯芯」，�?emissive_test 的灯板峰�?~2.6 只有中心
 * 几个像素过线�?2 步径向采样几乎全落在阈值下 �?累加�?。A/B 实测
 * 0.008 / 0.05 / 0.12 / 0.5 四档出图逐字节相同，不是强度不够，是几何�?
 * 没有可散射的亮路径。要可见光柱得降阈值或加长步进，那会引入灰雾，
 * 属于风格取舍而非缺陷，故保持保守默认�?*/
/* march 抖动**幅度**（单�?= 一个步�?dt）�?.0 = 只在本步区间内抖（旧行为）�?
 * 为什么需�?>1：掠射地面时视线与地面夹�?θ 很小，相邻两个深度切片在地面上隔
 * dt/sinθ 米；抖动幅度只有 dt 时，相邻像素的层位置最多挪 ±dt/sinθ —�?恰好等于一�?
 * 层间距，于是层带在屏幕上�?*连续**的一条带（不是噪声）。幅度放�?2~3 步，
 * 相邻像素的采样位置跨越多个层间距，层带才被打散成颗粒�?
 * 代价：采样窗与相邻步重叠，积分有轻微偏差（体积雾本来就是近似，实测亮度漂�?<1%）�?*/
static float g_godAmp = 2.0f;
/* 地平线柔化强度：视线越接近水平（|rd.y|�?），高度雾的积分路径越长，屏幕上沿地平线
 * 会是一圈亮带。这个值把那一带的雾压�?(1-x) 倍；1.0 = 全压掉，0 = 不压（老行为）�?
 * 只影�?|rd.y| < 1/11（约 5°）的窄带，光柱主体不受影响。SEED_GPU_GOD_HORIZ 可覆盖�?*/
static float g_godHoriz = 0.0f;
/* σs 散射系数�?/米）。物理上必须 �?σt（见 g_godSigma）。shader 里还会再夹一次�?
 * 量级参考：室内轻度雾气 σt�?.05~0.15，其�?90% 是散射（σa 很小）�?
 * 想更浓的丁达尔就�?σs/σt 一起调高（�?0.3/0.35），但视线会被雾遮住——那是物理�?*/
static float g_godStrength = 0.0f; /* 默认关闭：由 SeedLang �?gpu.godray(...) 开�?*/

/* ---------------- 物理化光照（2026-11-27�?---------------
 * �?PSMain 是「Lambert + Blinn-Phong 指数高光 + 常数边缘光」，三处不守恒：
 *   1) 高光归一化用的是 (shin*0.03125+0.25) 这种手调系数，粗糙度变化时总能量乱跳；
 *   2) fres*0.42 是无条件加上去的边缘光，掠射角处凭空造光，塑�?金属分不开�?
 *   3) 漫反射与高光各自全额相加，没�?(1-F) 的能量分配，也没有环境镜面�?
 * 现在换成 Cook-Torrance（GGX 分布 + Smith 高度相关可见�?+ Schlick Fresnel），
 * 漫反射按 (1-F)(1-metallic) 扣掉被镜面反射走的能量，并补一项解析环境镜面�?
 * SEED_GPU_PBR=0 可整段退回旧模型�?A/B�?*/
static int g_pbrOn = 1;
static float g_specScale = 1.0f;   /* 高光总倍率（艺术旋钮，默认物理�?1.0�?*/
static float g_iblScale = 0.55f;   /* 环境镜面倍率：解析天�?IBL 没有预滤波，压一点防掠射过亮 */
static float g_aoDirect = 0.18f;   /* AO 作用于直射光的比例（�?0.35 太重�? = 纯物理） */
static float g_texMod = 0.72f;     /* 纹理调制系数：albedo = colLin * lerp(1, texLin, k)�?
                                    * 0.72 沿用旧画面的「顶点色为主」风格；1.0 = 纯物理相乘�?*/
/* 环境光综合系数。SkyRadiance(n) 是法线方向的点辐射度，Lambert 环境项需�?
 * 半球余弦加权平均（均匀天空�?E=π·L、出�?albedo·L）。但旧模型的 amb 参数
 * （gpu.light 后三个浮点）�?*编码�?*的小数值（0.06~0.22），当年直接 pow(amb,2.2)
 * 当线性用再乘 0.55，实际等效线性增益约 0.55×pow(amb,2.2)/amb �?0.55×amb^1.2�?
 * 现在 ambTint 已正确解码到线性（�?pow(amb,2.2) 在暗部大一个量级），所以综�?
 * 系数�?0.55 即可与旧基准亮度对齐；方向感�?SkyRadiance 的三段天空提供�?
 * SEED_GPU_AMB_SCALE 可调；设 π=3.14159 为纯物理半球积分（会比旧画面�?~5.7×）�?*/
static float g_ambScale = 0.55f;
static int g_emNorm = 1;       /* 发射亮度感知归一化：除以 max(luma,0.08)，让�?emis �?
                                * 不同颜色面板看起来一样亮。SEED_GPU_EM_NORM=0 关闭�?*/

/* 软阴影（PCSS）。太阳不是点光源：张�?0.53° �?半影随遮挡距离线性变宽�?
 * 旧实现固�?3x3 PCF、步�?1.5 纹素，无论遮挡物贴地还是悬空都是同一条硬边�?
 * lightAngle 单位弧度，默�?0.026（≈1.5°，比真实太阳略大，室内尺度下才看得出软化）�?
 * SEED_GPU_SHADOW_ANGLE=0 退回固定半�?PCF（仍�?16 tap 旋转泊松，比�?3x3 干净）�?*/
static float g_lightAngle = 0.026f;
static float g_shadowSearch = 12.0f; /* 遮挡者搜索半径（阴影像素�?*/
static float g_shadowMaxPen = 26.0f; /* 半影上限（阴影像素），防止远处糊成一�?*/
static int g_shadowTaps = 16;        /* PCF 采样数：8 / 16 / 32 */

/* 天空与环境光。旧 PSSky 是「地平线�?/ 天顶�?+ 三个 pow 太阳光斑」，
 * �?PSMain 的环境光是一个和天空毫无关系的常�?amb —�?同一个场景里
 * 天上一个颜色、物体受的环境光另一个颜色，这是"贴图�?的主要来源之一�?
 * 现在两边共用同一个解析天空模型（天顶/地平�?地面反弹三段 + 太阳�?+ 前向散射晕）�?*/
static float g_skyZenith = 1.0f;
static float g_skyHorizon = 1.0f;
static float g_skyGround = 0.55f;
static float g_sunDisc = 0.0093f; /* 太阳角半径（弧度），真实�?0.00465，放大一倍便于看�?*/

/* 雾：旧的�?smoothstep(near,far) 的距离插值，等价于「一层均匀灰纱」�?
 * 真实大气是指数消�?+ 高度衰减 + 前向散射（对着太阳看雾更亮）�?*/
static float g_fogDensity = 0.0f;  /* 0 = 沿用旧的 near/far 平滑雾（保持老场景行为） */
static float g_fogHeight = 0.12f;  /* 高度衰减系数 1/�?*/
static float g_fogPhase = 0.55f;   /* Henyey-Greenstein g�? 各向同性，0.7 强前�?*/

/* 场景靶多重采样数�?/2/4/8）。SEED_GPU_MSAA 可覆盖，0 �?1 表示关闭�?
 * 之前固定 SampleDesc.Count=1，几何边缘全是硬台阶，只能靠 FXAA 事后�?—�?
 * 结果既锯齿又发糊。真覆盖率必须靠 MSAA 在光栅化阶段拿到�?*/
static int g_msaa = 4;

/* 纹理探针旁路（SEED_GPU_TEXPROBE=1）�?
 * 场景 pass 直接返回采样到的 tex0，合�?pass 跳过 ACES/gamma/bloom/暗角/颗粒�?
 * 于是 backbuffer 里就是纹理的原始 8-bit �?—�?用来把「CUDA 算出的图」和
 * 「D3D12 采到的图」逐像素对账。交换链�?R8G8B8A8_UNORM，这个闭环无损�?*/
static int g_texProbe = 0;

/* ---------------- CUDA SSAO（可选，seed_ao.dll 存在才启用） ----------------
 * 为什么是 DLL 而不是直接链接：宿主 exe �?MinGW gcc 编译，nvcc �?host 编译�?
 * �?MSVC cl.exe，两�?CRT �?.o/.obj 不能混链。DLL �?C ABI 边界是稳定的 —�?
 * 只传裸指针和标量，两端都�?__cdecl�?
 * 每帧�?x 深度回读 �?�?DLL �?half 缓冲 �?上传 R16_FLOAT �?场景 pass 采样�?
 */
typedef int (*sl_ao_frame_fn)(const float *depth, int w, int h, int fw, int fh, int step,
                              const float *invVP, const float *vp, const float *eye, float radius,
                              float bias, float strength, float *out);
typedef const char *(*sl_ao_info_fn)(void);
static HMODULE g_aoDll;
static sl_ao_frame_fn g_aoFrame;
static float g_aoStrength = 1.6f; /* 传给 kernel �?pow 对比度增�?*/
static float g_aoRadius = 2.2f;
static float g_aoBias = 0.045f; /* 世界空间偏移（米�?*/
/* AO 隔帧更新：默�?1（每帧算），2 表示每两帧算一次、中间帧复用上次贴图�?
 * SSAO 是低频量，一帧延迟肉眼难辨，但能省掉整条深度预通道 + 回读 + CUDA�?*/
static int g_aoInterval = 1;
static int g_aoUseCuda = 0;  /* SEED_GPU_AO_CUDA=1 回退旧 CUDA 回读路径便于 A/B */
static int g_noPipeline = 0; /* SEED_GPU_NO_PIPELINE=1 回退旧每帧同步等待便于 A/B */

/* 高频热路径环境变量缓存（init 时只读一次，消除每帧/每批 getenv 锁与线性扫描） */
static struct {
  int inited;
  float psProbe;
  int dumpTris;
  int degen;
  int gpuDebug;
  int godNoSpotVis;
  int godNoShadow;
  int godShadowMax; /* -1 = 未设 */
  int godDebug;
  int cbDebug;
  int cubeDebug;
  int aoDebug;
  int aoDumpFrame;
  const char *aoDumpPath;
  int emCollectOnly;
  int emHeightOff;
  int emKernelPoint;
  int emNoBlur;
  int emDebug;
  const char *emDumpPath;
  int lmDebug;
  const char *lmDumpPath;
  int radNoOcc;
  int radNoCache;
  int radDebug;
  int radVsmooth;
  int radPoint;
  int radNoDedup;
  const char *radDumpPath;
  int aeDebug;
  float aePct;
  int tonemapAces; /* SEED_GPU_TONEMAP=aces 回退旧 ACES，默认 AgX 电影色域映射 */
  int cinemaOff;   /* SEED_GPU_CINEMA=0 关闭电影镜头光学链路（宽银幕拉丝/红晕/色散/景深/调色） */
  int ptNoShadow;  /* SEED_GPU_PT_NOSHADOW=1 关闭点光源全向阴影（A/B 对照） */
} g_env;

static void sl_gpu_cache_env(void)
{
  const char *s;
  if (g_env.inited)
    return;
  g_env.inited = 1;
  s = getenv("SEED_PS_PROBE");
  g_env.psProbe = s ? (float)atof(s) : 0.0f;
  g_env.dumpTris = getenv("SEED_GPU_DUMPTRIS") != NULL;
  g_env.degen = getenv("SEED_GPU_DEGEN") != NULL;
  g_env.gpuDebug = getenv("SL_GPU_DEBUG") != NULL;
  g_env.godNoSpotVis = getenv("SEED_GPU_GOD_NOSPOTVIS") != NULL;
  g_env.godNoShadow = getenv("SEED_GPU_GOD_NOSHADOW") != NULL;
  s = getenv("SEED_GPU_GOD_SHADOW_MAX");
  g_env.godShadowMax = s ? atoi(s) : -1;
  g_env.godDebug = getenv("SEED_GPU_GODDEBUG") != NULL;
  g_env.cbDebug = getenv("SEED_GPU_CBDEBUG") != NULL;
  g_env.cubeDebug = getenv("SEED_GPU_CUBEDEBUG") != NULL;
  g_env.aoDebug = getenv("SEED_GPU_AODEBUG") != NULL;
  s = getenv("SEED_GPU_AODUMP_FRAME");
  g_env.aoDumpFrame = (s && atoi(s) >= 1) ? atoi(s) : 1;
  g_env.aoDumpPath = getenv("SEED_GPU_AODUMP");
  g_env.emCollectOnly = getenv("SEED_GPU_EM_COLLECT_ONLY") != NULL;
  s = getenv("SEED_GPU_EM_HEIGHT");
  g_env.emHeightOff = (s && s[0] == '0') ? 1 : 0;
  s = getenv("SEED_GPU_EM_KERNEL");
  g_env.emKernelPoint = (s && (s[0] == 'p' || s[0] == 'P')) ? 1 : 0;
  s = getenv("SEED_GPU_EM_BLUR");
  g_env.emNoBlur = (s && s[0] == '0') ? 1 : 0;
  g_env.emDebug = getenv("SEED_GPU_EMDEBUG") != NULL;
  g_env.emDumpPath = getenv("SEED_GPU_EMDUMP");
  g_env.lmDebug = getenv("SEED_GPU_LMDEBUG") != NULL;
  g_env.lmDumpPath = getenv("SEED_GPU_LMDUMP");
  g_env.radNoOcc = getenv("SEED_GPU_RAD_NOOCC") != NULL;
  g_env.radNoCache = getenv("SEED_GPU_RAD_NO_CACHE") != NULL;
  g_env.radDebug = getenv("SEED_GPU_RADDEBUG") != NULL;
  s = getenv("SEED_GPU_RAD_VSMOOTH");
  g_env.radVsmooth = (s == NULL || atoi(s) != 0) ? 1 : 0;
  g_env.radPoint = getenv("SEED_GPU_RAD_POINT") != NULL;
  g_env.radNoDedup = getenv("SEED_GPU_RAD_NO_DEDUP") != NULL;
  g_env.radDumpPath = getenv("SEED_GPU_RAD_DUMP");
  g_env.aeDebug = getenv("SEED_GPU_AEDEBUG") != NULL;
  s = getenv("SEED_GPU_AE_PCT");
  g_env.aePct = s ? (float)atof(s) : 0.75f;
  s = getenv("SEED_GPU_TONEMAP");
  g_env.tonemapAces = (s && (s[0] == 'a' || s[0] == 'A') && (s[1] == 'c' || s[1] == 'C')) ? 1 : 0;
  s = getenv("SEED_GPU_CINEMA");
  g_env.cinemaOff = (s && s[0] == '0') ? 1 : 0;
  g_env.ptNoShadow = getenv("SEED_GPU_PT_NOSHADOW") != NULL;
}

static int sl_gpu_create_lm(void);
static int sl_gpu_create_em(void);
static int sl_gpu_create_rad(void);

/* ---------------- CUDA 烘焙光照贴图（路�?B，可选） ----------------
 * �?SSAO 的区别：只烘焙一次，CUDA 直接对场景三角形求交，不需要每帧回读深度�?
 * 第二光源有与主光不同的方向和颜色，所以是真正独立的「第二光源」而不是补一个阴影�?
 */
typedef int (*sl_lm_bake_fn)(const float *tris, int triCount, const float *bmin, const float *bmax,
                             int res, const float *toLight, float *out);
/* 材质自发光：emit = 每面 9 float（中�?xyz / 法线 xyz / 线�?rgb × 面积 × emis）；
   occ = 遮挡三角形，格式�?slm_bake（每三角 9 float）；out = res*res*3 float�?*/
typedef int (*sl_em_bake_fn)(const float *emit, int emitN, const float *occ, int occN,
                             const float *bmin, const float *bmax, int res, float *out);
/* 三角形面光源解析积分：tri = 每面 12 float（v0 xyz / v1 xyz / v2 xyz / 线性rgb×emis）。
   与上面的点近似版本并存，宿主按 SEED_GPU_EM_KERNEL 选择。 */
typedef int (*sl_em_bake_tri_fn)(const float *tri, int triN, const float *occ, int occN,
                                 const float *bmin, const float *bmax, int res, float *out,
                                 int doBlur);
/* 竖直高度限位场：occ = 遮挡三角形（每三角 9 float），outH = res*res float。
   用来修「光斑穿透悬空板顶面」——XZ 光照贴图本身不带高度信息。 */
typedef int (*sl_em_height_fn)(const float *occ, int occN, const float *bmin, const float *bmax,
                               int res, float *outH);
typedef int (*sl_lm_err_fn)(void);
static HMODULE g_lmDll;
static sl_lm_bake_fn g_lmBake;
static sl_em_bake_fn g_emBake;
static sl_em_bake_tri_fn g_emBakeTri;
static sl_em_height_fn g_emHeight;
typedef int (*sl_rad_bake_fn)(const float *recv, int recvN, const float *emit, int emitN,
                              const float *occ, int occN, int bounce, float *out);
static sl_rad_bake_fn g_radBake;
typedef int (*sl_rad_bake_face_fn)(const float *recv, int recvN, const float *emit, int emitN,
                                   const float *face, int faceN,
                                   const float *occ, int occN, int bounce, float *out);
static sl_rad_bake_face_fn g_radBakeFace;  /* NULL = 旧 DLL，回退点光源 */
typedef int (*sl_rad_sided_fn)(int single);
static sl_rad_sided_fn g_radSetSided;
static sl_lm_err_fn g_lmErr;

/* 物理一致发光模式（SEED_GPU_EM_PHYS=1）。默认 0 = 旧行为逐位不变。
   旧行为里同一个发光面有三套互不相干的「发光强度」：
     本体 radiance（shader）     = albedo × emis × 2.6 × emNorm
     XZ 贴图路径投到地面的功率   = albedo × emis × emStrength(9.425)
     radiosity 路径投出去的功率 = albedo × emis × 1.0（且双面 ×2）
   灯看着 1.4 亮、地面按 9.4 被照、墙面按 2 被照 —— 这就是「发光不自然」的根源：
   眼睛看到的灯和它照亮的环境不是同一份能量。
   物理模式：三条路径同一 radiance L = albedo_lin × emis × 2.6 × emNorm，
   只走 radiosity（任意朝向、含反弹、单面发射），XZ 贴图只保留高度场不再计光。 */
static int g_emPhys = 0;

/* 找 seed_lightmap.dll（CUDA 光追烘焙）：先按工作目录，再按 exe 所在目录。
   demo 常在 examples/clc 下运行而 DLL 在 tools/clc，只按 CWD 会静默找不到。
   找到一次就缓存，init 与 gpu.emissiveBake 共用。 */
static void sl_gpu_load_bake_dll(void)
{
  char exePath[MAX_PATH];
  char dir[MAX_PATH];
  char *slash;
  if (g_lmDll) return;
  g_lmDll = LoadLibraryA("seed_lightmap.dll");
  if (!g_lmDll) g_lmDll = LoadLibraryA("tools/clc/seed_lightmap.dll");
  if (!g_lmDll && GetModuleFileNameA(NULL, exePath, (DWORD)sizeof(exePath)) > 0) {
    strncpy(dir, exePath, sizeof(dir) - 1);
    dir[sizeof(dir) - 1] = '\0';
    slash = strrchr(dir, '\\');
    if (slash) {
      *slash = '\0';
      snprintf(exePath, sizeof(exePath), "%s\\seed_lightmap.dll", dir);
      g_lmDll = LoadLibraryA(exePath);
      if (!g_lmDll) {
        /* examples/clc/demo.exe -> 上两级再进 tools/clc */
        snprintf(exePath, sizeof(exePath), "%s\\..\\..\\tools\\clc\\seed_lightmap.dll", dir);
        g_lmDll = LoadLibraryA(exePath);
      }
    }
  }
  if (!g_lmDll) return;
  g_lmBake = (sl_lm_bake_fn)(void *)GetProcAddress(g_lmDll, "slm_bake");
  g_emBake = (sl_em_bake_fn)(void *)GetProcAddress(g_lmDll, "slm_bake_emis");
  g_emBakeTri = (sl_em_bake_tri_fn)(void *)GetProcAddress(g_lmDll, "slm_bake_emis_tri");
  g_radBake = (sl_rad_bake_fn)(void *)GetProcAddress(g_lmDll, "slm_rad_bake");
  g_radBakeFace = (sl_rad_bake_face_fn)(void *)GetProcAddress(g_lmDll, "slm_rad_bake_face");
  g_emHeight = (sl_em_height_fn)(void *)GetProcAddress(g_lmDll, "slm_emis_height");
  g_radSetSided = (sl_rad_sided_fn)(void *)GetProcAddress(g_lmDll, "slm_rad_set_sided");
  g_lmErr = (sl_lm_err_fn)(void *)GetProcAddress(g_lmDll, "slm_last_error");
  /* 物理模式：发光面只沿法线一侧发射。旧 DLL 没有这个符号就保持双面并提示一次。 */
  if (g_emPhys && g_radBake) {
    if (g_radSetSided) {
      int r = g_radSetSided(1);
      if (r != 1) printf("[gpu] em-phys: slm_rad_set_sided 失败 rc=%d，仍按双面发光\n", r);
    } else {
      static int warnedSided = 0;
      if (!warnedSided) {
        printf("[gpu] em-phys: seed_lightmap.dll 缺 slm_rad_set_sided（旧版 DLL），"
               "封闭灯体会按双面计光（功率 ×2）\n");
        warnedSided = 1;
      }
    }
  }
}
/* 方向光烘焙贴图的倍率。同 GI：shader 已除 π，旧 0.8 对应�?0.8×π�?.51�?*/
static float g_lmStrength = 2.513f;
/* 烘焙贴图分辨率�?56² �?28m 场景里一�?�?0.11m，灯板正下方的亮核只�?
 * 十几�?texel，放大后是块状光斑；512²（≈0.055m/格）光斑边缘明显更顺�?
 * CUDA 首帧一次性烘焙，实测 256�?12 同为 ~140ms（kernel 远未吃满 GPU），
 * 显存/内存代价 +9MB，值得默认开大。SEED_GPU_LM_RES 可覆盖（32..1024）�?*/
static int g_lmRes = 512;
static float g_lmDir[3] = {-0.55f, 0.72f, -0.42f};
/* 自发光面光源贴图倍率（上传前乘进 emHalf）。同 GI 口径：shader 已除 π�?
 * �?3.0 对应�?3.0×π�?.425。SEED_GPU_EM_STRENGTH 可调�?*/
static float g_emStrength = 9.425f;
/* bloom 亮度提取�?=峰值通道（高饱和纯色也能出辉光）�?=Rec.709 感知亮度（旧行为）�?
   纯红/纯蓝自发光的 luma 只有 0.588/0.385，全卡在 0.72 阈值下没有辉光，故默认 1�?*/
/* bloom 阈值用 peak(max RGB) 还是 luma(Rec.709)�?
 * peak=1（旧默认）：纯色面板只要任一通道过阈就整块进 bloom，绿/�?蓝三�?
 *   亮度感知不同�?bloom 量相�?�?绿色显得「外溢」更重�?
 * luma=0：按人眼感知亮度加权，绿色权�?0.7152 远高于蓝 0.0722，同 emis �?
 *   绿面�?luma�?.0、蓝�?.35，蓝几乎不进 bloom —�?这才是物理正确的「发光强度」�?
 * 默认改为 0（luma），SEED_GPU_BLOOM_SAT=1 可回退旧行为做 A/B�?*/
static int g_bloomSat = 0;
static int g_forceNoBloom = 0; /* SEED_GPU_NOBLOOM 调试覆盖：压过场�?gpu.grade �?bloom */
static float g_emThreshold = 0.55f;
static int g_emThresholdSet = 0; /* 脚本显式调过 gpu.emissive(threshold) 就尊重脚本 */

/* 有效「发光面」阈值。
 *
 * 两道闸门原来不一致：
 *   - 收集（能不能当地面/体积光源）：emis ≥ g_emThreshold = 0.55 → 140/255
 *   - 本体看得出发光（过 bloom）：表面 luma = albedo×(emis/255)×2.6×emNorm，
 *     emNorm = 0.55/max(luma,0.08) 把 luma 归一到 0.55（与颜色无关），
 *     要越过 g_bloomThreshold(1.05) 需 emis/255 > 1.05/(2.6×0.55) = 0.734 → 187/255
 * 140..187 这段就是「地面亮起来、材质本体却像涂了层黄漆」——用户报的正是这个。
 * 默认把光源门槛抬到 bloom 门槛；emNorm 关掉后没有统一门槛（阈值随颜色变），
 * 退回旧值；脚本显式设过阈值则一律不动（win32_godray_beams / win32_raycast_lab
 * 都显式传 0.55，要保持它们原来的行为）。 */
static float sl_gpu_em_threshold(void)
{
  float th = g_emThreshold;
  /* 物理模式：照明强度与 emis 线性相关，低 emis 也应贡献光（只是暗一些）。
     旧 bloom 门槛 0.734（emis≈187）是「看得见光晕」的门槛，不该拿来
     决定「是否参与照明」——否则 emis=160 的灯完全不发光，不符合物理。 */
  if (g_emPhys)
    return th > 0.004f ? 0.004f : th;
  if (!g_emThresholdSet && g_emNorm > 0) {
    const float emGain = 2.6f;  /* 与 HLSL 里 base += albedo*i.ext.x*2.6*emNorm 同值 */
    const float emNormLuma = 0.55f;
    float need = g_bloomThreshold / (emGain * emNormLuma);
    if (need > 1.0f) need = 1.0f;
    if (need > th) th = need;
  }
  return th;
}

/* ---- PSO 磁盘缓存（ID3D12PipelineLibrary） ----
 * 场景首次启动慢主要慢在驱动编译 PSO（10-20 秒）。Windows 10+ 的
 * ID3D12PipelineLibrary 可以把已编译的 PSO 序列化到磁盘，下次直接复用。
 * 缓存文件与 exe 同名：<exe>_psocache.bin。设备不支持或缓存损坏时自动回退。 */
static ID3D12Device1 *g_dev1;
static ID3D12PipelineLibrary *g_psoLib;
static char g_psoCachePath[520];
static int g_psoLibTried;
static int g_psoCacheOn = 0;   /* ID3D12PipelineLibrary 磁盘库（驱动上 LoadGraphicsPipeline 会卡死，默认关；SEED_GPU_PSO_LIB=1 开启） */
static int g_shDiskCache = 1;  /* D3DCompile 字节码磁盘缓存（默认开，gpu.psoCache(0) 关闭） */

#define SL_GPU_LM_MAX_TRIS 200000
#define SL_GPU_EM_MAX_FACES 4096

/* ---------------------------------------------------------------- 着色器 */

static const char *kHLSL =
    "cbuffer CB : register(b0) {\n"
    "  row_major float4x4 viewProj;\n" /* C 侧是行主序数组，必须显式声明，否�?HLSL 按列主序读成转置矩阵 */
    "  row_major float4x4 lightVP;\n"
    "  row_major float4x4 invViewProj;\n"
    "  float4 eye;\n"
    "  float4 lightDir;\n"
    "  float4 amb;\n"
    "  float4 fogColor;\n"
    "  float4 fogParam;\n"
    "  float4 sun;\n"
    "  float4 post;\n"
    "  float4 misc;\n"
    "  float4 screen;\n"  /* w, h, 1/w, 1/h —�?SV_POSITION 是像素坐标，换屏�?uv 要用 */
    "  float4 aoParam;\n" /* x=启用, y=强度, z=半径(�?, w=深度容差 */
    "  float4 lmXZ;\n"   /* lightmap 世界坐标 �?uv */
    "  float4 lmFill;\n" /* 第二光源方向 + 强度 */
    "  float4 lmColor;\n"/* 第二光源颜色 + 启用 */
    "  float4 emParam;\n"/* x=发光贴图强度 y=启用 */
    "  float4 heat;\n"   /* xy=热源uv z=半径 w=强度 */
    "  float4 heatAnim;\n"/* x=时间(�? */
    "  float4 ptParam;\n" /* x=动态点光源数量 */
    "  float4 godParam;\n"/* x=on y=strength z=decay w=density */
    "  float4 godSrc[16];\n"/* xyz=光源世界坐标 w=总辐射功�?0=无效) */
    "  float4 godCol[16];\n"/* rgb=归一化线性色 a=保留 */
    "  float4 godNoise;\n"/* x=噪声尺度(1/�? y=强度(0=均匀�? */
    "  float4 pbr;\n"     /* x=启用 y=高光倍率 z=环境镜面倍率 w=AO→直射比�?*/
    "  float4 shadowP;\n" /* x=光源角半�?y=搜索半径 z=最大半�?w=taps */
    "  float4 skyP;\n"   /* x=天顶强度 y=地平线强�?z=地面反弹 w=太阳盘角半径 */
    "  float4 fogP;\n"   /* x=密度 y=高度衰减 z=参考高�?w=相位 g */
    "  float4 texMod;\n" /* x=纹理调制系数 k y=环境光综合系�?z=发射亮度归一�?*/
    "  float4 postFx;\n"
    "  float4 spotPos;\n"/* xyz=位置 w=强度 */
    "  float4 spotDir;\n"/* xyz=方向 w=cos外锥 */
    "  float4 spotCol;\n"/* rgb=颜色 a=cos内锥 */
    "  float4 spotFx;\n"/* x=近场软化半径² y=作用距离上限 z=立方体阴影槽�?*/
    "  float4x4 faceV[6];\n"/* 六个立方体面的相对视图矩阵（C 侧算好，避免 HLSL 里手写手性出错） */
    "  row_major float4x4 spotVP;\n"
    "  float4 spotS;\n"
    "  float4 mirrorP;\n" /* 地板：x=开�?y=强度 z=模糊(镜像纹素) w=平面高度(�? */
    "  float4 mirrorP2;\n"/* 左墙：保�?x > w */
    "  float4 mirrorP3;\n"/* 右墙：保�?x < w */
    "  float4 mirrorPass;\n"/* 镜像 pass：x=模式 y=平面坐标 z=方向符号 */
    "  float4 dustP;\n"/* 尘埃粒子：x=数目 y=尺寸(�? z=速度(�?�? w=亮度 */
    "  float4 godRad[4];\n"
    "};\n"
    "Texture2D tex0 : register(t0);\n"
    "Texture2D shadowMap : register(t1);\n"
    "Texture2D bloomTex : register(t2);\n"
    "Texture2D<float> aoTex : register(t3);\n"
    "Texture2D<float> lightMap : register(t4);\n"
    "Texture2D<float4> emiMap : register(t5);\n" /* 材质自发光烘焙：rgb=环境接收的发光贡�?*/
    "Texture2D<float> depthTex : register(t6);\n" /* AO 深度预通道：体积雾重建世界坐标 */
    "Texture2D fogShadowTex : register(t7);\n"   /* 阴影图（体积雾专用，避免与主�?t1 冲突�?*/
    "Texture2DArray<float> godShadowArr : register(t8);\n"/* 逐光源立方体阴影�?6 光源 × 6 面，存线性距�?*/
    "Texture2D<float> spotShadowTex : register(t9);\n"/* 聚光灯专�?2D 阴影（深度） */
    "Texture2DArray<float4> mirrorArr : register(t10);\n"/* 平面反射�? 片镜像相机渲染（0=地板 1=左墙 2=右墙�?*/
    "Texture3D<float> fogNoiseTex : register(t11);\n"/* 体积�?64³ 3D 噪声�? 倍频 value noise�?*/
    "Texture2D nrmMap : register(t12);\n"
    "struct TubeLight { float4 p0; float4 p1; float4 col; };\n"
    "StructuredBuffer<TubeLight> tubeLights : register(t13);\n"
    "struct PointLight { float4 pos; float4 col; float4 fx; };\n"
    "StructuredBuffer<PointLight> ptLights : register(t14);\n"
    "Texture2DArray<float> ptShadowArr : register(t15);\n"
    "SamplerState smp0 : register(s0);\n"
    "SamplerComparisonState smpShadow : register(s1);\n"
    "SamplerState smpAO : register(s2);\n"
    "SamplerState smpPoint : register(s3);\n" /* PCSS 遮挡者搜索：点采样，双线性会把深度插值成假遮�?*/
    "SamplerState smpWrap3 : register(s4);\n" /* 体积�?3D 噪声：WRAP + 线性，频率很高必须 wrap */
    "struct VSIn {\n"
    "  float3 pos : POSITION;\n"
    "  float3 nrm : NORMAL;\n"
    "  float2 uv  : TEXCOORD0;\n"
    "  float4 col : COLOR0;\n"
    "  float4 ext : TEXCOORD1;\n" /* x=自发�?y=纹理�?z=flags w=粗糙�?*/
    "  float2 mat : TEXCOORD2;\n" /* x=高光强度 */
    "  float3 irr : TEXCOORD3;\n" /* 面到面辐照度 */
    "};\n"
    "struct VSOut {\n"
    "  float4 pos : SV_POSITION;\n"
    "  float2 uv  : TEXCOORD0;\n"
    "  float4 col : COLOR0;\n"
    "  float3 nrm : NORMAL;\n"
    "  float3 wp  : TEXCOORD1;\n"
    "  float4 ext : TEXCOORD2;\n"
    "  float2 mat : TEXCOORD3;\n"
    "  float3 irr : TEXCOORD4;\n" /* 面到面辐照度 */
    "};\n"
    "struct FSOut {\n"
    "  float4 pos : SV_POSITION;\n"
    "  float2 uv  : TEXCOORD0;\n"
    "};\n"

    /* ---------------- 几何 ---------------- */
    "VSOut VSMain(VSIn i) {\n"
    "  VSOut o;\n"
    "  /* ext.z: 0/1 = 世界空间�? = NDC 直通（HUD），3 = 动态发光体（世界空间但不进 GI 烘焙�?*/\n"
    "  if (i.ext.z > 3.5) { o.pos = float4(2.0, 2.0, 2.0, 1.0); } /* flags=4 GI代理面不渲染 */\n"
    "  else if (i.ext.z > 1.5 && i.ext.z < 2.5) { o.pos = float4(i.pos.xy, 0.0, 1.0); }\n"
    "  else { o.pos = mul(float4(i.pos, 1.0), viewProj); }\n"
    "  o.uv = i.uv;\n"
    "  o.col = i.col;\n"
    "  o.nrm = i.nrm;\n"
    "  o.wp = i.pos;\n"
    "  o.ext = i.ext;\n"
    "  o.mat = i.mat;\n"
    "  o.irr = i.irr;\n"
    "  return o;\n"
    "}\n"
    "struct SVOut { float4 pos : SV_POSITION; };\n"
    "SVOut VSShadow(VSIn i) {\n"
    "  SVOut o;\n"
    "  if (i.ext.z > 3.5) { o.pos = float4(2.0, 2.0, 2.0, 1.0); return o; }\n"
    "  o.pos = mul(float4(i.pos, 1.0), lightVP);\n"
    "  return o;\n"
    "}\n"
    /* ---------------- 逐光源立方体阴影 ----------------
     * 每个发光体渲 6 �?R32_FLOAT，写「该方向上最近遮挡物到光源的线性距离」�?
     * 体积雾拿采样点到光源的距离与之比�?�?被柱子挡住的地方去掉散射�?
     * 这才是硬边丁达尔；旧的单张平行光阴影图无法遮挡点/面光源�?
     * 发光体自身不当遮挡（ext.x = 自发光强度），否则灯板会把自己下方的雾全遮死�?*/
    "struct GSOut {\n"
    "  float4 pos : SV_POSITION;\n"
    "  float3 wp  : TEXCOORD0;\n"
    "  float  emis : TEXCOORD1;\n"
    "};\n"
    "GSOut VSGodShadow(VSIn i) {\n"
    "  GSOut o;\n"
    "  o.pos = mul(float4(i.pos, 1.0), lightVP);\n"
    "  o.wp = i.pos;\n"
    "  o.emis = i.ext.x;\n"
    "  return o;\n"
    "}\n"
    "float PSGodShadow(GSOut i) : SV_TARGET {\n"
    "  if (i.emis > 0.05) discard;\n"
    "  return length(i.wp - eye.xyz);\n"
    "}\n"
    /* ---- 多实例版：一�?DrawInstanced 渲完 nSh*6 个面 ----
     * instanceId 编码 (光源序号, 面号)，VS 里现算面视图矩阵�?
     * �?SV_RenderTargetArrayIndex 把每个实例写进对应图集切片�?
     * 配合 MIN 混合（不要深度靶、不要逐面清屏、不要逐面提交），
     * 96 次几何提交压�?1 次�?*/
    "static const float3 GF_FWD[6] = {\n"
    "  float3( 1, 0, 0), float3(-1, 0, 0),\n"
    "  float3( 0, 1, 0), float3( 0,-1, 0),\n"
    "  float3( 0, 0, 1), float3( 0, 0,-1)\n"
    "};\n"
    "static const float3 GF_UP[6] = {\n"
    "  float3(0, 1, 0), float3(0, 1, 0),\n"
    "  float3(0, 0,-1), float3(0, 0, 1),\n"
    "  float3(0, 1, 0), float3(0, 1, 0)\n"
    "};\n"
    "struct GSOutMI {\n"
    "  float4 pos : SV_POSITION;\n"
    "  float  dist : TEXCOORD0;\n"
    "  float  emis : TEXCOORD1;\n"
    "  uint   slice : SV_RenderTargetArrayIndex;\n"
    "};\n"
    "GSOutMI VSGodShadowMI(VSIn i, uint inst : SV_InstanceID) {\n"
    "  GSOutMI o;\n"
    "  uint l = inst / 6u;\n"
    "  uint f = inst % 6u;\n"
    /* 立方体阴影源：前 godParam.w 个是发光面聚类，之后（恰好一格）是聚光灯�?
       聚光灯也用它：光柱是否被箱子/柱子挡住，靠的就是这张立方体距离图�?*/
    "  uint nE = (uint)godParam.w;\n"
    "  float3 L = (l < nE) ? godSrc[l].xyz : spotPos.xyz;\n"
    "  float3 fwd = GF_FWD[f];\n"
    "  float3 right = normalize(cross(GF_UP[f], fwd));\n"
    "  float3 up = cross(fwd, right);\n"
    /* �?sl_gpu_look_at 完全相同的行主序/行向量摆�?*/
    "  float4x4 V;\n"
    "  V[0] = float4(right.x, up.x, fwd.x, 0.0);\n"
    "  V[1] = float4(right.y, up.y, fwd.y, 0.0);\n"
    "  V[2] = float4(right.z, up.z, fwd.z, 0.0);\n"
    "  V[3] = float4(-dot(right, L), -dot(up, L), -dot(fwd, L), 1.0);\n"
    /* �?sl_gpu_persp(90, 1, 0.05, 60) 相同 */
    "  const float zn = 0.05, zf = 60.0;\n"
    "  float4x4 P;\n"
    "  P[0] = float4(1, 0, 0, 0);\n"
    "  P[1] = float4(0, 1, 0, 0);\n"
    "  P[2] = float4(0, 0, zf / (zf - zn), 1);\n"
    "  P[3] = float4(0, 0, -zn * zf / (zf - zn), 0);\n"
    "  o.pos = mul(float4(i.pos - L, 1.0), mul(faceV[f], P));\n"
    "  o.dist = length(i.pos - L);\n"
    "  o.emis = i.ext.x;\n"
    "  o.slice = l * 6u + f;\n"
    "  return o;\n"
    "}\n"
    "float PSGodShadowMI(GSOutMI i) : SV_TARGET {\n"
    "  if (i.emis > 0.05) discard;\n"
    "  return i.dist; /* MIN 混合自动保留最近遮挡物 */\n"
    "}\n"
    /* 动态点光源 512²×6 全向距离阴影：复用 faceV[6] 与 PSGodShadowMI（MIN 混合无深度靶） */
    "GSOutMI VSPtShadow(VSIn i, uint inst : SV_InstanceID) {\n"
    "  GSOutMI o;\n"
    "  if (i.ext.z > 3.5) { o.pos = float4(2.0, 2.0, 2.0, 1.0); o.dist = 1e4; o.emis = 1.0; o.slice = 0; return o; }\n"
    "  uint l = inst / 6u;\n"
    "  uint f = inst % 6u;\n"
    "  float3 L = ptLights[l].pos.xyz;\n"
    "  const float zn = 0.04, zf = 64.0;\n"
    "  float4x4 P;\n"
    "  P[0] = float4(1, 0, 0, 0);\n"
    "  P[1] = float4(0, 1, 0, 0);\n"
    "  P[2] = float4(0, 0, zf / (zf - zn), 1);\n"
    "  P[3] = float4(0, 0, -zn * zf / (zf - zn), 0);\n"
    "  o.pos = mul(float4(i.pos - L, 1.0), mul(faceV[f], P));\n"
    "  o.dist = length(i.pos - L);\n"
    "  o.emis = i.ext.x;\n"
    "  o.slice = l * 6u + f;\n"
    "  return o;\n"
    "}\n"
    /* AO 深度预通道：只�?1x 深度，供 CUDA 侧做屏幕空间遮蔽�?
       MSAA 的深度不能直接复制到回读缓冲（ResolveSubresource 不支持深度）�?
       所�?AO 单独走一遍单采样深度�?*/
    /* 聚光�?2D 阴影：存「灯到片元的距离（米）」，MIN 混合保留最近遮挡物�?
       为什么不�?NDC 深度：斜面上 4 taps 取平均得到的深度系统性偏近，
       地面会把自己判成被遮�?—�?那正�?灯下多出一个方�?的原因�?
       米制距离的比较与视锥/近远裁无关，偏置可以直接按米给�?*/
    "struct SpotShOut { float4 pos : SV_POSITION; float dist : TEXCOORD0; };\n"
    "SpotShOut VSGodSpot(VSIn i) {\n"
    "  SpotShOut o;\n"
    "  o.pos = mul(float4(i.pos, 1.0), spotVP);\n"
    "  o.dist = length(i.pos - spotPos.xyz);\n"
    "  return o;\n"
    "}\n"
    "float PSGodSpot(SpotShOut i) : SV_TARGET { return i.dist; }\n"
    "SVOut VSDepth(VSIn i) {\n"
    "  SVOut o;\n"
    "  if (i.ext.z > 3.5) { o.pos = float4(2.0, 2.0, 2.0, 1.0); return o; }\n"
    "  o.pos = mul(float4(i.pos, 1.0), viewProj);\n"
    "  return o;\n"
    "}\n"
    "FSOut VSFull(uint id : SV_VertexID) {\n"
    "  FSOut o;\n"
    "  float2 p = float2((float)((id << 1) & 2), (float)(id & 2));\n"
    "  /* uv.y = 0 必须�?*屏幕上方**：纹理行 0 是顶行。\n"
    "   * 写成 pos=p*2-1 会让 uv.y=0 落在底边，整幅后处理图上下翻转，\n"
    "   * �?HUD 是直接写 backbuffer 的，于是只剩 HUD 方向正确�?*/\n"
    "  o.pos = float4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);\n"
    "  o.uv = p;\n"
    "  return o;\n"
    "}\n"

    /* ---------------- 公共：色彩空�?/ 噪声 ---------------- */
    /* 精确 sRGB 传递函数。pow(x,2.2) 在暗部误差极大（c=0.01 �?3.97e-5 vs 7.73e-4�?
       �?20 倍），而暗场景的反弹光全落在这一段，用近�?gamma 会把暗部整体压死�?*/
    "float3 SRGBToLin(float3 c) {\n"
    "  c = saturate(c);\n"
    "  float3 lo = c / 12.92;\n"
    "  float3 hi = pow((c + 0.055) / 1.055, 2.4);\n"
    "  return lerp(lo, hi, step(0.04045, c));\n"
    "}\n"
    "float3 LinToSRGB(float3 c) {\n"
    "  c = saturate(c);\n"
    "  float3 lo = c * 12.92;\n"
    "  float3 hi = 1.055 * pow(c, 1.0 / 2.4) - 0.055;\n"
    "  return lerp(lo, hi, step(0.0031308, c));\n"
    "}\n"
    /* 交错梯度噪声（Jimenez）：�?sin-hash 便宜且无轴向条纹，用于阴影采样旋转，
       把有�?tap 的结构性残留打成高频细噪，�?MSAA/后处理后看不见�?*/
    "float IGN(float2 px) {\n"
    "  return frac(52.9829189 * frac(dot(px, float2(0.06711056, 0.00583715))));\n"
    "}\n"
    /* 8x8 Bayer 有序抖动：递归构造，返回 [0,1)。规则点阵打�?8-bit 色阶断层�?
       不会�?sin-hash 白噪声那样留�?10 行恒亮的水平台阶，也不显颗粒�?*/
    "float bayer2(float2 a) { a = floor(a); return frac(a.x * 0.5 + a.y * a.y * 0.75); }\n"
    "float bayer4(float2 a) { return bayer2(a * 0.5) * 0.25 + bayer2(a); }\n"
    "float Bayer8(float2 a) { return bayer4(a * 0.5) * 0.25 + bayer2(a); }\n"
    /* 8x8 块级 4 向旋转：单块 Bayer 行均值不�?0.37 vs 0.67 交替)，缩到小�?
       会显出规则横纹。按 8x8 块坐标旋�?0/90/180/270°，相邻块互相抵消�?
       行均值波动从 0.30 降到 0.019，横纹消失且不引入白噪声颗粒�?*/
    "float Bayer8Rot(float2 p) {\n"
    "  float2 c = floor(p / 8.0);\n"
    "  float2 q = fmod(floor(p), 8.0);\n"
    "  int r = (int)(c.x + c.y) & 3;\n"
    "  if (r == 1) q = float2(q.y, 7.0 - q.x);\n"
    "  else if (r == 2) q = float2(7.0 - q.x, 7.0 - q.y);\n"
    "  else if (r == 3) q = float2(7.0 - q.y, q.x);\n"
    "  return Bayer8(q);\n"
    "}\n"
    /* 体积�?march 起点抖动核。为什么不�?IGN（本次修复的根因）：
       IGN 是「连续近似随机」的一维交错梯度，单点看像白噪声，�?*局部均值在空间上缓慢漂�?*
       —�?实测 480×270 网格上能看到 200~400px 尺度的低频云带（相位在某一整片区域系统性偏�?
       或偏小）。march 起点整体后移/前移一整步（jitter∈[0,1)·dt 是整条射线的平移，不�?
       逐采样点的微扰），这片区域于是整体偏亮或偏暗；密度有梯度的光柱里就成�?*贴在屏幕�?
       的亮暗斑�?*，相机一动，斑块跟着镜头�?—�?这就是「屏幕空间抖动」的实际观感�?
       Bayer8Rot 在任�?8×8 邻域内相位严格是 0/64..63/64 各一次，局部均值恒�?0.5�?
       没有可漂移的低频分量，只�?1px 级棋盘纹；它�?IGN 贵几�?ALU，每像素一次可忽略�?
       misc.w 传档位（该槽在体积光 pass 里闲置，�?pass 拿它�?texProbe，两者不重叠）�?*/
    /* 各向同性白噪声（hash12 变体）。IGN 单点像随机但**有斜向结�?*�?
       amp 一�?>1，相位差被放大，那套结构就和屏幕像素网格拍成摩尔纹�?
       这个 hash �?x/y 两个方向都做了乘加混合，没有轴向/斜向周期�?
       同样�?amp 下只会得到均匀颗粒�?*/
    "float GodHash(float2 p) {\n"
    "  float3 q = frac(float3(p.xyx) * 0.1031);\n"
    "  q += dot(q, q.yzx + 33.33);\n"
    "  return frac((q.x + q.y) * q.z);\n"
    "}\n"
    "float GodJitter(float2 px) {\n"
    "  float m = misc.w;\n"
    "  if (m < 0.5) return 0.5;\n"
    "  if (m < 1.5) return IGN(px);\n"
    "  if (m < 2.5) return Bayer8Rot(px);\n"
    "  if (m < 4.5) return IGN(px);\n"
    "  if (m < 5.5) return GodHash(px);\n"
    "  return frac(IGN(px) * 0.5 + GodHash(px) * 0.5);\n"
    "}\n"
    /* ---------------- 体积雾密度噪�?----------------
     * 均匀介质只会散射出均匀辉光。真实丁达尔之所以看得见「一条一条」，
     * 是因为空气里的尘�?水汽密度本身不均匀，光被浓淡切出结构�?
     * 这里用两�?3D value noise 给密度加调制，代价约 16 �?hash/步�?*/
    "float gsHash(float3 p) {\n"
    "  p = frac(p * 0.3183099 + float3(0.11, 0.17, 0.13));\n"
    "  p *= 17.0;\n"
    "  return frac(p.x * p.y * p.z * (p.x + p.y + p.z));\n"
    "}\n"
    "float gsNoise(float3 x) {\n"
    "  float3 i = floor(x);\n"
    "  float3 f = frac(x);\n"
    "  f = f * f * (3.0 - 2.0 * f);\n"
    "  float n000 = gsHash(i + float3(0, 0, 0));\n"
    "  float n100 = gsHash(i + float3(1, 0, 0));\n"
    "  float n010 = gsHash(i + float3(0, 1, 0));\n"
    "  float n110 = gsHash(i + float3(1, 1, 0));\n"
    "  float n001 = gsHash(i + float3(0, 0, 1));\n"
    "  float n101 = gsHash(i + float3(1, 0, 1));\n"
    "  float n011 = gsHash(i + float3(0, 1, 1));\n"
    "  float n111 = gsHash(i + float3(1, 1, 1));\n"
    "  float nx00 = lerp(n000, n100, f.x);\n"
    "  float nx10 = lerp(n010, n110, f.x);\n"
    "  float nx01 = lerp(n001, n101, f.x);\n"
    "  float nx11 = lerp(n011, n111, f.x);\n"
    "  return lerp(lerp(nx00, nx10, f.y), lerp(nx01, nx11, f.y), f.z);\n"
    "}\n"

    /* ---------------- 阴影：PCSS（可变半影） ----------------
     * 太阳不是点光源。三步：�?搜索半径内求平均遮挡深度 �?�?(d-zb)/zb × 光源张角
     * 得半影宽�?�?用该宽度做旋转泊�?PCF。贴地接触阴影仍锐利，悬空投影自然变软�?
     * shadowP.x=0 时退回固�?1.5 纹素半径（旧行为的干净版，仍是 16 tap）�?*/
    "static const float2 kPoisson[16] = {\n"
    "  float2(-0.94201624, -0.39906216), float2( 0.94558609, -0.76890725),\n"
    "  float2(-0.09418410, -0.92938870), float2( 0.34495938,  0.29387760),\n"
    "  float2(-0.91588581,  0.45771432), float2(-0.81544232, -0.87912464),\n"
    "  float2(-0.38277543,  0.27676845), float2( 0.97484398,  0.75648379),\n"
    "  float2( 0.44323325, -0.97511554), float2( 0.53742981, -0.47373420),\n"
    "  float2(-0.26496911, -0.41893023), float2( 0.79197514,  0.19090188),\n"
    "  float2(-0.24188840,  0.99706507), float2(-0.81409955,  0.91437590),\n"
    "  float2( 0.19984126,  0.78641367), float2( 0.14383161, -0.14100790)\n"
    "};\n"
    "float ShadowAt(float3 wp, float3 n, float2 px) {\n"
    "  if (misc.z < 0.5 || sun.w <= 0.0) { return 1.0; }\n"
    /* 法线偏移随掠射角放大：ndl 小时一个纹素覆盖的世界距离被拉长，
       固定偏移会在斜面上留自阴影条纹。 */
    "  float ndlRaw = dot(n, -lightDir.xyz);\n"
    "  if (ndlRaw <= 0.0) { return 0.0; }\n"
    "  float ndlS = saturate(ndlRaw);\n"
    "  float slope = clamp(1.0 / max(ndlS, 0.09), 1.0, 12.0);\n"
    "  float3 p = wp + n * misc.y * (1.2 + 1.8 * slope);\n"
    "  float4 lp = mul(float4(p, 1.0), lightVP);\n"
    "  if (lp.w <= 0.0001) { return 1.0; }\n"
    "  float2 uv = float2(lp.x * 0.5, -lp.y * 0.5) / lp.w + 0.5;\n"
    "  float bias = 0.0006 + 0.0032 * (1.0 - ndlS);\n"
    "  float d = lp.z / lp.w - bias;\n"
    "  if (any(uv < 0.0) || any(uv > 1.0) || d > 1.0) { return 1.0; }\n"
    "  float texel = 1.0 / 2048.0;\n"
    "  float ang = shadowP.x;\n"
    "  float radius = 1.5;\n"
    "  float rot = IGN(px) * 6.2831853;\n"
    "  float cs = cos(rot), sn = sin(rot);\n"
    "  float2x2 R = float2x2(cs, -sn, sn, cs);\n"
    "  if (ang > 0.0) {\n"
    "    float searchR = shadowP.y * texel;\n"
    "    float sum = 0.0, cnt = 0.0;\n"
    "    [unroll] for (int k = 0; k < 8; k++) {\n"
    "      float2 o = mul(kPoisson[k * 2], R) * searchR;\n"
    "      float z = shadowMap.SampleLevel(smpPoint, uv + o, 0).r;\n"
    "      if (z < d) { sum += z; cnt += 1.0; }\n"
    "    }\n"
    "    if (cnt < 0.5) { return 1.0; }\n"
    "    float zb = sum / cnt;\n"
    /* 正交光锥里深度归一化到 [0,1]�?d-zb) 是归一化距离；
       除以 worldTexel 换算成「多少个阴影像素宽」，再乘光源张角�?*/
    "    float pen = ang * (d - zb) / max(misc.y, 1e-5);\n"
    "    radius = clamp(pen, 1.0, shadowP.z);\n"
    "  }\n"
    "  float r = radius * texel;\n"
    "  int taps = (int)shadowP.w;\n"
    "  float s = 0.0;\n"
    "  if (taps <= 8) {\n"
    "    [unroll] for (int k = 0; k < 8; k++)\n"
    "      s += shadowMap.SampleCmpLevelZero(smpShadow, uv + mul(kPoisson[k * 2], R) * r, d);\n"
    "    return s * (1.0 / 8.0);\n"
    "  }\n"
    "  if (taps >= 32) {\n"
    "    [unroll] for (int k = 0; k < 16; k++) {\n"
    "      float2 o = mul(kPoisson[k], R) * r;\n"
    "      s += shadowMap.SampleCmpLevelZero(smpShadow, uv + o, d);\n"
    "      s += shadowMap.SampleCmpLevelZero(smpShadow, uv + o * 0.55, d);\n"
    "    }\n"
    "    return s * (1.0 / 32.0);\n"
    "  }\n"
    "  [unroll] for (int k = 0; k < 16; k++)\n"
    "    s += shadowMap.SampleCmpLevelZero(smpShadow, uv + mul(kPoisson[k], R) * r, d);\n"
    "  return s * (1.0 / 16.0);\n"
    "}\n"

    /* ---------------- 解析天空（天�?pass 与环境光共用同一模型�?---------------- */
    "float3 SkyRadiance(float3 dir, bool withSun) {\n"
    /* fogColor �?*线�?*雾色（sl_gpu_fog 直接存调用方给的浮点，不做编码）�?
       �?PSSky �?pow(fogColor,2.2) 当它�?sRGB —�?那是历史误用。这里按线性解释，
       �?PSMain 的雾插值口径一致。天�?地平�?地面三段强度�?skyP 控制�?*/
    "  float3 hz = max(fogColor.rgb, 0.0);\n"
    "  float3 zen = hz * skyP.x;\n"
    "  float3 hor = hz * skyP.y * 2.6 + sun.rgb * (0.05 * sun.w);\n"
    "  float3 gnd = hz * skyP.z;\n"
    "  float up = dir.y;\n"
    "  float t = pow(saturate(up * 1.3), 0.48);\n"
    "  float3 sky = lerp(hor, zen, t);\n"
    "  sky += hor * 0.45 * exp(-abs(up) * 7.0);\n"
    "  float gt = saturate(-up * 2.2);\n"
    "  sky = lerp(sky, gnd, gt);\n"
    "  if (withSun) {\n"
    "    float cosA = dot(dir, -lightDir.xyz);\n"
    "    float ang = acos(clamp(cosA, -1.0, 1.0));\n"
    "    float rad = max(skyP.w, 1e-4);\n"
    "    float disc = 1.0 - smoothstep(rad * 0.86, rad * 1.14, ang);\n"
    "    float limb = 1.0 - 0.28 * saturate(ang / rad);\n"
    "    sky += sun.rgb * sun.w * disc * limb * 9.0;\n"
    "    float dd = saturate(cosA);\n"
    "    sky += sun.rgb * sun.w * (pow(dd, 64.0) * 0.22 + pow(dd, 5.0) * 0.08);\n"
    "  }\n"
    "  return sky;\n"
    "}\n"
    /* 聚光�?2D 阴影：把世界点变换到灯的裁剪空间，比较深度�?
       斜率缩放偏置 —�?掠射角下面上一个像素对应的世界跨度很大，固定偏置必然出假影�?
       4 taps PCF，避�?1024² 阴影图在近距离出现阶梯�?*/
    "float SpotVis(float3 wp, float3 n, float biasK) {\n"
    "  if (spotS.x < 0.5) return 1.0;\n"
    "  float4 sp = mul(float4(wp, 1.0), spotVP);\n"
    "  if (sp.w <= 0.0001) return 1.0;\n"
    "  float2 suv = float2(sp.x / sp.w * 0.5 + 0.5, 0.5 - sp.y / sp.w * 0.5);\n"
    "  if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) return 1.0;\n"
    "  float d = length(wp - spotPos.xyz);\n"
    "  float texel = 1.0 / max(spotS.y, 16.0);\n"
    "  float acc = 0.0;\n"
    "  [unroll] for (int k = 0; k < 4; k++) {\n"
    "    float2 o = float2((k == 1 || k == 3) ? texel : -texel, (k >= 2) ? texel : -texel) * 0.5;\n"
    /* 必须用 CLAMP 采样器：smp0 是 WRAP，靠近阴影图边界的那几 tap 会**环绕到对侧**，
       把对侧的深度当成遮挡，光斑边缘于是被切出一条直线、外侧还多一条亮边。
       smpAO(s2)=线性+CLAMP，正是这里要的。 */
    "    acc += spotShadowTex.SampleLevel(smpAO, suv + o, 0);\n"
    "  }\n"
    "  acc *= 0.25;\n"
    "  float bias = 0.05 + 0.02 * d;\n"
    "  float soft = 0.10 + 0.05 * d;\n"
    "  return saturate((acc + bias - d) / soft);\n"
    "}\n"
    /* ---------------- 平面反射采样 ----------------
     * 镜像相机�?viewProj = S·viewProj（S = 关于镜面的镜像矩阵），平面上的点投影
     * 位置不变 �?�?uv 采样就是精确倒影。blur 的单位是**镜像靶纹�?*（靶是半分辨率，
     * 所�?1 纹素 = 2 屏幕像素）。slice 选镜面（0=地板 1=左墙 2=右墙）�?*/
    "float3 MirrorFetch(float2 muv, float slice, float blur, float rough) {\n"
    "  float effBlur = min(blur * (0.35 + 1.40 * rough), 2.8);\n"
    "  if (effBlur < 0.05) return min(mirrorArr.SampleLevel(smpAO, float3(muv, slice), 0).rgb, 6.0);\n"
    "  uint mw, mh, ms;\n"
    "  mirrorArr.GetDimensions(mw, mh, ms);\n"
    "  float2 r = (1.0 / max(float2(mw, mh), 1.0)) * effBlur;\n"
    /* 潮湿地板（slice==0）微表面反射沿视线纵向拉长，更贴近真实湿混凝土光泽 */
    "  if (slice < 0.5) r.y *= 1.85;\n"
    "  float3 c = mirrorArr.SampleLevel(smpAO, float3(muv, slice), 0).rgb * 4.0;\n"
    "  float2 r1 = r * 0.45;\n"
    "  c += (mirrorArr.SampleLevel(smpAO, float3(muv + float2(-r1.x, -r1.y), slice), 0).rgb\n"
    "      + mirrorArr.SampleLevel(smpAO, float3(muv + float2( r1.x, -r1.y), slice), 0).rgb\n"
    "      + mirrorArr.SampleLevel(smpAO, float3(muv + float2(-r1.x,  r1.y), slice), 0).rgb\n"
    "      + mirrorArr.SampleLevel(smpAO, float3(muv + float2( r1.x,  r1.y), slice), 0).rgb) * 2.5;\n"
    "  float2 r2 = r * 0.75;\n"
    "  c += (mirrorArr.SampleLevel(smpAO, float3(muv + float2(-r2.x,  0.0), slice), 0).rgb\n"
    "      + mirrorArr.SampleLevel(smpAO, float3(muv + float2( r2.x,  0.0), slice), 0).rgb\n"
    "      + mirrorArr.SampleLevel(smpAO, float3(muv + float2( 0.0, -r2.y), slice), 0).rgb\n"
    "      + mirrorArr.SampleLevel(smpAO, float3(muv + float2( 0.0,  r2.y), slice), 0).rgb) * 1.5;\n"
    "  float2 r3 = r * 1.10;\n"
    "  c += (mirrorArr.SampleLevel(smpAO, float3(muv + float2(-r3.x, -r3.y), slice), 0).rgb\n"
    "      + mirrorArr.SampleLevel(smpAO, float3(muv + float2( r3.x, -r3.y), slice), 0).rgb\n"
    "      + mirrorArr.SampleLevel(smpAO, float3(muv + float2(-r3.x,  r3.y), slice), 0).rgb\n"
    "      + mirrorArr.SampleLevel(smpAO, float3(muv + float2( r3.x,  r3.y), slice), 0).rgb) * 0.75;\n"
    "  return min(c * (1.0 / 23.0), 6.0);\n"
    "}\n"
    /* ---------------- PBR：Cook-Torrance ---------------- */
    "float D_GGX(float NoH, float a) {\n"
    "  float a2 = a * a;\n"
    "  float f = NoH * NoH * (a2 - 1.0) + 1.0;\n"
    "  return a2 / max(3.14159265 * f * f, 1e-7);\n"
    "}\n"
    /* Smith 高度相关可见性（Heitz 2014）：已含 1/(4 NoV NoL)，不要再除一�?*/
    "float V_SmithGGX(float NoV, float NoL, float a) {\n"
    "  float a2 = a * a;\n"
    "  float gv = NoL * sqrt(NoV * NoV * (1.0 - a2) + a2);\n"
    "  float gl = NoV * sqrt(NoL * NoL * (1.0 - a2) + a2);\n"
    "  return 0.5 / max(gv + gl, 1e-5);\n"
    "}\n"
    "float3 F_Schlick(float u, float3 f0) {\n"
    "  float f = pow(1.0 - u, 5.0);\n"
    "  return f0 + (1.0 - f0) * f;\n"
    "}\n"
    /* 环境 BRDF 解析近似（Karis mobile），省掉 LUT，误�?<2% */
    "float2 EnvBRDFApprox(float NoV, float rough) {\n"
    "  const float4 c0 = float4(-1.0, -0.0275, -0.572, 0.022);\n"
    "  const float4 c1 = float4(1.0, 0.0425, 1.04, -0.04);\n"
    "  float4 r = rough * c0 + c1;\n"
    "  float a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;\n"
    "  return float2(-1.04, 1.04) * a004 + r.zw;\n"
    "}\n"
    /* 单盏方向光的完整 BRDF（漫反射能量�?(1-F) 扣除，金属无漫反射）�?
       radiance 已含光色×强度×阴影×AO�?*/
    "float3 ShadeDirect(float3 n, float3 v, float3 l, float3 radiance,\n"
    "                  float3 albedo, float rough, float metal, float3 f0, float specMul) {\n"
    "  float NoL = saturate(dot(n, l));\n"
    "  if (NoL <= 0.0) return 0.0;\n"
    "  float NoV = max(dot(n, v), 1e-4);\n"
    "  float3 h = normalize(l + v);\n"
    "  float NoH = saturate(dot(n, h));\n"
    "  float VoH = saturate(dot(v, h));\n"
    "  float a = max(rough * rough, 0.002);\n"
    "  float3 F = F_Schlick(VoH, f0);\n"
    "  float3 spec = D_GGX(NoH, a) * V_SmithGGX(NoV, NoL, a) * F * specMul;\n"
    "  float3 kd = (1.0 - F) * (1.0 - metal);\n"
    "  return (kd * albedo / 3.14159265 + spec) * radiance * NoL;\n"
    "}\n"
    /* 屏幕空间余切帧法线贴图（无需顶点切线属性，支持任意 UV 朝向） */
    "float3 PerturbNormal(float3 nGeo, float3 wp, float2 uv, float3 tn, float str) {\n"
    "  float3 dp1 = ddx(wp);\n"
    "  float3 dp2 = ddy(wp);\n"
    "  float2 duv1 = ddx(uv);\n"
    "  float2 duv2 = ddy(uv);\n"
    "  float3 dp2perp = cross(dp2, nGeo);\n"
    "  float3 dp1perp = cross(nGeo, dp1);\n"
    "  float3 T = dp2perp * duv1.x + dp1perp * duv2.x;\n"
    "  float3 B = dp2perp * duv1.y + dp1perp * duv2.y;\n"
    "  float invmax = rsqrt(max(max(dot(T, T), dot(B, B)), 1e-8));\n"
    "  float3 nMap = normalize(T * (tn.x * str * invmax) + B * (tn.y * str * invmax) + nGeo * tn.z);\n"
    "  return nMap;\n"
    "}\n"
    /* 有机 2D 水洼噪声（低频 + 中频两倍频平滑值噪声，用于湿水泥地板积水/半湿/偏干分区） */
    "float PuddleHash(float2 p) {\n"
    "  float h = dot(p, float2(127.1, 311.7));\n"
    "  return frac(sin(h) * 43758.5453);\n"
    "}\n"
    "float PuddleVal(float2 p) {\n"
    "  float2 i = floor(p);\n"
    "  float2 f = frac(p);\n"
    "  f = f * f * (3.0 - 2.0 * f);\n"
    "  float a = PuddleHash(i);\n"
    "  float b = PuddleHash(i + float2(1.0, 0.0));\n"
    "  float c = PuddleHash(i + float2(0.0, 1.0));\n"
    "  float d = PuddleHash(i + float2(1.0, 1.0));\n"
    "  return lerp(lerp(a, b, f.x), lerp(c, d, f.x), f.y);\n"
    "}\n"
    "float PuddleMask(float2 xz, float cavity) {\n"
    "  float n1 = PuddleVal(xz * 0.42 + float2(3.1, 7.4));\n"
    "  float n2 = PuddleVal(xz * 1.15 - float2(5.7, 2.3));\n"
    "  float h = n1 * 0.68 + n2 * 0.32 - (cavity - 0.5) * 0.22;\n"
    "  return smoothstep(0.36, 0.66, h);\n"
    "}\n"
    /* Karis 线段/管状面光源 GGX 镜面高光（UE4 Representative Point Method）：
       给粗糙混凝土墙、天花板、金属梁和卡扣补上霓虹灯管的真实方向性高光。 */
    "float3 ShadeTubeSpec(float3 wp, float3 n, float3 v, float rough, float3 f0, float specMul, float aoK) {\n"
    "  int nT = (int)texMod.w;\n"
    "  if (nT <= 0) return 0.0;\n"
    "  float NoV = max(dot(n, v), 1e-4);\n"
    "  float3 R = reflect(-v, n);\n"
    "  float a = max(rough * rough, 0.004);\n"
    "  float3 acc = 0.0;\n"
    "  [loop] for (int k = 0; k < nT; k++) {\n"
    "    TubeLight tl = tubeLights[k];\n"
    "    float3 L0 = tl.p0.xyz - wp;\n"
    "    float3 L1 = tl.p1.xyz - wp;\n"
    "    float3 Ld = L1 - L0;\n"
    "    float RoL0 = dot(R, L0);\n"
    "    float RoLd = dot(R, Ld);\n"
    "    float Ld2 = dot(Ld, Ld);\n"
    "    float tSeg = saturate((RoL0 * RoLd - dot(L0, Ld)) / max(Ld2 - RoLd * RoLd, 1e-4));\n"
    "    float3 Lrep = L0 + Ld * tSeg;\n"
    "    float dist = length(Lrep);\n"
    "    if (dist < 0.04 || dist > 11.0) continue;\n"
    "    float3 L = Lrep / dist;\n"
    "    float NoL = dot(n, L);\n"
    "    if (NoL <= 0.001) continue;\n"
    /* 线段两端可见性柔和门控：避免灯管落在接收面背面时仍漏出虚假高光 */
    "    float3 h = normalize(L + v);\n"
    "    float NoH = saturate(dot(n, h));\n"
    "    float VoH = saturate(dot(v, h));\n"
    "    float rad = max(tl.p0.w, 0.02);\n"
    "    float aTube = clamp(a + rad / (2.0 * max(dist, 0.08)), 0.004, 1.0);\n"
    "    float eNorm = (a / aTube) * (a / aTube);\n"
    "    float3 F = F_Schlick(VoH, f0);\n"
    "    float3 sp = D_GGX(NoH, aTube) * V_SmithGGX(NoV, NoL, aTube) * F * eNorm;\n"
    "    float att = tl.p1.w / (0.18 + dist * dist);\n"
    "    acc += tl.col.rgb * (sp * NoL * att);\n"
    "  }\n"
    "  return acc * specMul * aoK * 0.42;\n"
    "}\n"
    /* 3D 方向向量 → 6 面立方体阴影图 (face, uv)，与 faceV[6] 严格对齐 */
    "float3 CubeDirToSliceUV(float3 dd, float slotBase) {\n"
    "  float3 ad = abs(dd);\n"
    "  float2 sc;\n"
    "  float face;\n"
    "  if (ad.x >= ad.y && ad.x >= ad.z) {\n"
    "    face = dd.x > 0.0 ? 0.0 : 1.0;\n"
    "    sc = float2(-sign(dd.x) * dd.z, dd.y) / max(ad.x, 1e-4);\n"
    "  } else if (ad.y >= ad.z) {\n"
    "    face = dd.y > 0.0 ? 2.0 : 3.0;\n"
    "    sc = float2(dd.x, -sign(dd.y) * dd.z) / max(ad.y, 1e-4);\n"
    "  } else {\n"
    "    face = dd.z > 0.0 ? 4.0 : 5.0;\n"
    "    sc = float2(sign(dd.z) * dd.x, dd.y) / max(ad.z, 1e-4);\n"
    "  }\n"
    "  return float3(sc.x * 0.5 + 0.5, 0.5 - sc.y * 0.5, slotBase + face);\n"
    "}\n"
    /* ---- 动态点光源统一函数库（表面 PSMain / 尘埃 VSDust / 体积雾 PSGodRay 共用）----
       同一盏灯在三处必须用同一套射程、半径、窗口和阴影口径。
       之前三处各写一套：表面是四次方射程窗口，尘埃和雾是线性窗口 —— 雾和尘埃比表面亮得更远。 */
    "float PtRange(PointLight pt) { return max(pt.fx.x, 0.5); }\n"
    "float PtRadius(PointLight pt) { return max(pt.col.w, 0.01); }\n"
    "float PtWindow(float dist, float range) { return saturate(1.0 - pow(dist / range, 4.0)); }\n"
    "float PtAtten(PointLight pt, float dist, float win) {\n"
    "  float pr = PtRadius(pt);\n"
    "  return pt.pos.w * win * win / (pr * pr + dist * dist);\n"
    "}\n"
    /* 立方阴影单次采样：dir = 光源指向采样点的单位方向；无阴影槽返回 1e4（=不遮挡） */
    "float PtShadowOcc(float3 dir, int shSlot) {\n"
    "  if (shSlot < 0) return 1e4;\n"
    "  return ptShadowArr.SampleLevel(smpPoint, CubeDirToSliceUV(dir, (float)(shSlot * 6)), 0);\n"
    "}\n"
    /* 单次采样可见性（雾逐步 marching、尘埃逐粒子用；表面走下面的 8-tap PointVis 软阴影） */
    "float PtVisCone(float3 dirToLight, float dist, int shSlot) {\n"
    "  if (shSlot < 0) return 1.0;\n"
    "  return saturate((PtShadowOcc(-dirToLight, shSlot) + 0.16 - dist) / 0.24);\n"
    "}\n"
    /* 全向点光源 8-tap IGN 旋转 3D 切向圆盘软阴影：扰动 3D 方向自动跨立方体面边界无缝采样 */
    "float PointVis(float3 wp, float3 n, float3 lPos, float radius, int shSlot, float2 px) {\n"
    "  if (shSlot < 0) return 1.0;\n"
    "  float3 dvec = wp - lPos;\n"
    "  float dist = length(dvec);\n"
    "  if (dist < 0.05) return 1.0;\n"
    "  float3 dir = dvec / dist;\n"
    "  float NoL = saturate(dot(n, -dir));\n"
    "  float3 upRef = abs(dir.y) < 0.9 ? float3(0.0, 1.0, 0.0) : float3(1.0, 0.0, 0.0);\n"
    "  float3 T = normalize(cross(upRef, dir));\n"
    "  float3 B = cross(dir, T);\n"
    "  float rot = IGN(px) * 6.2831853;\n"
    "  float cs = cos(rot), sn = sin(rot);\n"
    "  float2x2 R = float2x2(cs, -sn, sn, cs);\n"
    /* 滤波角半径按光源球体张角 + 512 纹素下限缩放，近处清晰、远处与大灯球柔和软影 */
    "  float texel = 2.304 / max(ptParam.y, 32.0);\n" /* 滤波角半径下限 = 2.3 纹素，随图集分辨率缩放（512 时 = 0.0045，与旧值逐位一致） */
    "  float angR = clamp(radius / max(dist, 0.25) * 0.45 + texel, texel, 0.045);\n"
    "  float bias = 0.035 + 0.012 * dist + 0.030 * (1.0 - NoL);\n"
    "  float pen  = 0.045 + 0.020 * dist + radius * 0.35;\n"
    "  float slotBase = (float)(shSlot * 6);\n"
    "  float vis = 0.0;\n"
    "  [unroll] for (int k = 0; k < 8; k++) {\n"
    "    float2 o = mul(kPoisson[k * 2], R) * angR;\n"
    "    float3 sdir = normalize(dir + T * o.x + B * o.y);\n"
    "    float occ = ptShadowArr.SampleLevel(smpPoint, CubeDirToSliceUV(sdir, slotBase), 0);\n"
    "    vis += saturate((occ + bias - dist) / pen);\n"
    "  }\n"
    "  return vis * 0.125;\n"
    "}\n"
    /* Karis 球体点光源 PBR（球面代表点 GGX 高光 + 平滑 1/(r²+d²) 近场衰减 + 能量守恒展宽） */
    "float3 ShadePointSphere(float3 wp, float3 n, float3 v, float3 lPos, float radius, float3 radiance,\n"
    "                        float3 albedo, float rough, float metal, float3 f0, float specMul) {\n"
    "  float3 pd = lPos - wp;\n"
    "  float dist = length(pd);\n"
    "  float3 pl = pd / max(dist, 1e-3);\n"
    "  float NoL = saturate(dot(n, pl));\n"
    "  if (NoL <= 0.0) return 0.0;\n"
    "  float NoV = max(dot(n, v), 1e-4);\n"
    "  float3 R = reflect(-v, n);\n"
    "  float3 c2r = dot(pd, R) * R - pd;\n"
    "  float3 closest = pd + c2r * saturate(radius / max(length(c2r), 1e-4));\n"
    "  float3 ls = normalize(closest);\n"
    "  float NoLs = saturate(dot(n, ls));\n"
    "  float3 h = normalize(ls + v);\n"
    "  float NoH = saturate(dot(n, h));\n"
    "  float VoH = saturate(dot(v, h));\n"
    "  float a = max(rough * rough, 0.002);\n"
    "  float aPrime = clamp(a + radius / (2.0 * max(dist, radius)), 0.002, 1.0);\n"
    "  float eNorm = (a / aPrime) * (a / aPrime);\n"
    "  float3 F = F_Schlick(VoH, f0);\n"
    "  float3 spec = D_GGX(NoH, aPrime) * V_SmithGGX(NoV, max(NoLs, 1e-4), aPrime) * F * (eNorm * specMul * NoLs);\n"
    "  float3 diff = (1.0 - F) * (1.0 - metal) * (albedo / 3.14159265) * NoL;\n"
    "  return (diff + spec) * radiance;\n"
    "}\n"

    /* ---------------- 场景 ----------------
     * 能量流：albedo(线�? �?[直接�?BRDF × 阴影] + [环境漫反�?× AO]
     *        + [环境镜面 × EnvBRDF × AO] + [烘焙 GI × albedo/π] + [自发光]
     *        �?大气散射 �?HDR 靶。所有加法项都在**线性辐射度**空间�?*/
    /* 天光被太阳阴影衰减的系数：0 = 天光完全不看太阳阴影（物理正确）。
       旧行为等价于 0.38（阴影里天光只留 62%），那条边会让阴影看起来有两层。 */
    "static const float ambShadowK = 0.0;\n"
    "float4 PSMain(VSOut i) : SV_TARGET {\n"
    "  float4 t = tex0.Sample(smp0, i.uv);\n"
    "  if (misc.w > 0.5) {\n"
    "    float3 psd = spotPos.xyz - i.wp;\n"
    "    float psdist = length(psd);\n"
    "    float3 psl = psd / max(psdist, 1e-3);\n"
    "    float pcosT = dot(-psl, spotDir.xyz);\n"
    "    float pcone = saturate((pcosT - spotDir.w) / max(spotCol.a - spotDir.w, 1e-4));\n"
    "    float3 pdbg = float3(1.0, 0.0, 0.0);\n"
    "    if (misc.w < 1.5) pdbg = pcone.xxx;\n"
    "    else if (misc.w < 2.5) pdbg = saturate(psdist / 30.0).xxx;\n"
    "    else if (misc.w < 3.5) pdbg = saturate(spotPos.w / 600.0).xxx;\n"
    "    else if (misc.w < 4.5) pdbg = saturate(pcosT).xxx;\n"
    "    else {\n"
    "      float pwin = saturate(1.0 - pow(psdist / max(spotFx.y, 0.05), 4.0));\n"
    "      float psatt = spotPos.w * pcone * pwin * pwin / max(spotFx.x + psdist * psdist, 0.0025);\n"
    "      pdbg = saturate(psatt / 4.0).xxx;\n"
    "    }\n"
    "  }\n"
    "  float3 nGeo = normalize(i.nrm);\n"
    "  float3 n = nGeo;\n"
    "  float3 v = normalize(eye.xyz - i.wp);\n"
    "  float3 l = -lightDir.xyz;\n"
    "  bool lit = i.ext.z < 0.5;\n"
    "  float3 albedo = SRGBToLin(i.col.rgb);\n"
    "  if (i.ext.z < 1.5) albedo *= lerp(1.0, SRGBToLin(t.rgb), texMod.x);\n"
    "  float baseRough = clamp(i.ext.w, 0.045, 1.0);\n"
    "  float rough = baseRough;\n"
    "  float puddle = 0.0;\n"
    "  float3 nBump = float3(0.0, 0.0, 0.0);\n"
    "  bool isWetFloor = (mirrorP.x > 0.5 && abs(i.wp.y - mirrorP.w) < 0.06 && nGeo.y > 0.55 && baseRough < 0.35);\n"
    "  if (lit && i.ext.x < 0.95 && i.ext.z < 1.5) {\n"
    "    float4 ns = nrmMap.Sample(smp0, i.uv);\n"
    "    float3 tn = float3(ns.xy * 2.0 - 1.0, max(ns.z, 0.15));\n"
    "    float nStr = isWetFloor ? 0.55 : 0.65;\n"
    "    float3 nPert = PerturbNormal(nGeo, i.wp, i.uv, tn, nStr);\n"
    "    rough = clamp(baseRough + (ns.a - 0.5) * 0.20, 0.045, 1.0);\n"
    "    if (isWetFloor) {\n"
    "      puddle = PuddleMask(i.wp.xz, ns.a);\n"
    /* 积水区：水面抚平微凹凸、粗糙度骤降至 0.05、多孔水泥浸水物理变暗；非积水区保留粗糙混凝土微凹凸 */
    "      n = normalize(lerp(nPert, nGeo, puddle * 0.88));\n"
    "      rough = lerp(clamp(rough + 0.18, 0.18, 0.72), 0.045, puddle);\n"
    "      albedo *= lerp(1.0, 0.56, puddle);\n"
    "    } else {\n"
    "      n = nPert;\n"
    /* 混凝土墙/顶宏观风化 + 墙脚返潮渐变（打破大面积墙面过于干净均一的 CG 感） */
    "      if (i.mat.x < 0.45 && texMod.x > 0.01) {\n"
    "        float wMacro = PuddleVal(i.wp.xz * 0.38 + float2(i.wp.y * 0.45, 2.3));\n"
    "        float wStreak = PuddleVal(float2((i.wp.z + i.wp.x) * 2.1, i.wp.y * 0.32));\n"
    "        float damp = smoothstep(0.90, 0.04, i.wp.y) * (0.45 + 0.55 * PuddleVal(float2(i.wp.z * 0.85, i.wp.x * 0.85 + 3.7)));\n"
    "        albedo *= lerp(0.84, 1.08, wMacro * 0.7 + wStreak * 0.3) * lerp(1.0, 0.74, damp);\n"
    "        rough = clamp(rough + (wMacro - 0.5) * 0.14 - damp * 0.24, 0.18, 0.96);\n"
    "      }\n"
    "    }\n"
    "    nBump = n - nGeo;\n"
    "  }\n"
    "  float NoV = max(dot(n, v), 1e-4);\n"
    "  float mask = i.mat.x;\n"
    /* mat.x 是「高光强度」字节。物理上电介�?F0 恒为 0.02~0.05，不该由美术随意放大�?
       这里把它解释�?*金属�?*的连续旋钮：mask�?.5 视为电介质（F0=0.04，强度随 mask 微调），
       mask>0.5 逐渐变成导体（F0→albedo，漫反射消失）。这样旧场景的默�?40/255�?.157
       仍是普通塑�?石材，而写 255 的面会得到真正的金属反射�?*/
    "  float metal = saturate((mask - 0.5) * 2.0);\n"
    "  float3 f0 = lerp(0.04 * (0.5 + mask), albedo, metal);\n"
    "  float specMul = pbr.y;\n"
    "  float3 lightCol = sun.rgb * sun.w;\n"
    "  bool pureEmis = (i.ext.x >= 0.95);\n"
    "  float3 base = 0.0;\n"
    "  if (pureEmis) {\n"
    "    base = albedo;\n"
    "  } else if (!lit) {\n"
    "    base = albedo;\n"
    "  } else {\n"
    "    float shadow = ShadowAt(i.wp, n, i.pos.xy);\n"
    "    float aoV = 1.0;\n"
    "    float aoK = clamp(aoParam.y, 0.0, 1.0);\n"
    "    if (aoParam.x > 0.5) {\n"
    "      float2 suv = i.pos.xy * screen.zw;\n"
    "      aoV = aoTex.SampleLevel(smpAO, suv, 0);\n"
    "    }\n"
    "    float aoAmb = lerp(1.0, aoV, aoK);\n"
    "    float aoDir = lerp(1.0, aoV, aoK * pbr.w);\n"
    "    float3 envIrr = SkyRadiance(n, false);\n"
    "    float3 ambTint = SRGBToLin(amb.rgb);\n"
    "    float3 ambient = envIrr * ambTint * texMod.y;\n"
    "    ambient *= (1.0 - ambShadowK * (1.0 - shadow));\n"
    "    if (pbr.x > 0.5) {\n"
    "      if (sun.w > 0.0)\n"
    "        base += ShadeDirect(n, v, l, lightCol * shadow * aoDir, albedo, rough, metal, f0, specMul);\n"
    "      base += albedo * (1.0 - metal) * ambient * aoAmb;\n"
    "      float3 r = reflect(-v, n);\n"
    "      float3 rBlur = normalize(lerp(r, n, rough * rough * 0.85));\n"
    "      float3 prefiltered = SkyRadiance(rBlur, false);\n"
    "      if (sun.w > 0.0) {\n"
    "        float3 hEnv = normalize(l + v);\n"
    "        float NoHEnv = saturate(dot(n, hEnv));\n"
    "        float aE = max(rough * rough, 0.002);\n"
    "        prefiltered += lightCol * D_GGX(NoHEnv, aE) * 0.02 * shadow;\n"
    "      }\n"
    "      float2 eb = EnvBRDFApprox(NoV, rough);\n"
    "      base += prefiltered * (f0 * eb.x + eb.y) * pbr.z * aoAmb * specMul;\n"
    "      base += ShadeTubeSpec(i.wp, n, v, rough, f0, specMul, aoAmb);\n"
    "    } else {\n"
    "      float ndl = saturate(dot(n, l));\n"
    "      base = albedo * (ambient + lightCol * ndl * shadow * aoDir);\n"
    "      float3 h = normalize(l + v);\n"
    "      float shin = exp2(11.0 * (1.0 - rough) + 1.0);\n"
    "      float sp = pow(saturate(dot(n, h)), shin) * (shin * 0.03125 + 0.25) * mask;\n"
    "      float fres = pow(1.0 - NoV, 5.0);\n"
    "      base += lightCol * (sp * shadow + fres * 0.42 * mask * saturate(ndl + 0.2));\n"
    "    }\n"
    "    int nPt = (int)ptParam.x;\n"
    "    [loop] for (int pi = 0; pi < nPt; pi++) {\n"
    "      PointLight pt = ptLights[pi];\n"
    "      float pwr = pt.pos.w;\n"
    "      if (pwr <= 0.0) continue;\n"
    "      float3 pd = pt.pos.xyz - i.wp;\n"
    "      float pdist = length(pd);\n"
    "      float prange = PtRange(pt);\n"
    "      if (pdist >= prange) continue;\n"
    "      float win = PtWindow(pdist, prange);\n"
    "      if (win <= 0.0) continue;\n"
    "      float pr = PtRadius(pt);\n"
    "      float att = PtAtten(pt, pdist, win);\n"
    "      float pvis = PointVis(i.wp, nGeo, pt.pos.xyz, pr, (int)pt.fx.y, i.pos.xy);\n"
    "      if (pvis <= 0.001) continue;\n"
    "      if (pbr.x > 0.5)\n"
    "        base += ShadePointSphere(i.wp, n, v, pt.pos.xyz, pr, pt.col.rgb * (att * pvis * aoDir), albedo, rough, metal, f0, specMul);\n"
    "      else\n"
    "        base += albedo * pt.col.rgb * (saturate(dot(n, pd / max(pdist, 1e-3))) * att * pvis);\n"
    "    }\n"
    "    if (spotPos.w > 0.0) {\n"
    "      float3 sd = spotPos.xyz - i.wp;\n"
    "      float sdist = length(sd);\n"
    "      float swin = saturate(1.0 - pow(sdist / max(spotFx.y, 0.05), 4.0));\n"
    "      if (swin > 0.0) {\n"
    "        float3 sl = sd / max(sdist, 1e-3);\n"
    "        float cosT = dot(-sl, spotDir.xyz);\n"
    "        float cone = saturate((cosT - spotDir.w) / max(spotCol.a - spotDir.w, 1e-4));\n"
    "        if (cone > 0.0) {\n"
    "          cone = cone * cone * (3.0 - 2.0 * cone);\n"
    "          float satt = spotPos.w * cone * swin * swin / max(spotFx.x + sdist * sdist, 0.0025);\n"
    "          satt = satt * SpotVis(i.wp, n, 1.0);\n"
    "          if (satt > 0.0) {\n"
    "            if (pbr.x > 0.5)\n"
    "              base += ShadeDirect(n, v, sl, spotCol.rgb * satt, albedo, rough, metal, f0, specMul);\n"
    "            else\n"
    "              base += albedo * spotCol.rgb * saturate(dot(n, sl)) * satt;\n"
    "          }\n"
    "        }\n"
    "      }\n"
    "    }\n"
    "  }\n"
    "  if (i.ext.x > 0.0) {\n"
    "    float emLuma = dot(albedo, float3(0.2126, 0.7152, 0.0722));\n"
    "    float emNorm = texMod.z > 0.5 ? 0.55 / max(emLuma, 0.08) : 1.0;\n"
    "    base += albedo * i.ext.x * 2.6 * emNorm;\n"
    "  }\n"
    /* ---- 烘焙间接�?----
       三个 kernel（lm / emis / rad）输出的都是**辐照�?E**（�?L·cosθi·cosθj/d²�?
       没乘接收面反照率、也没除 π）。正确的 Lambert 出射 = albedo·E/π�?
       旧代码写 albedo·E，等于凭空亮 π 倍；emParam.x 默认 0.32 �?1/π 正是当年
       用来补这�?π 的经验倍率。现在把 1/π 显式写进 shader，C 侧默认倍率同步
       改成 1.0�?.32×π�?.005），总亮度与旧基准一致，�?SEED_GPU_RAD_STRENGTH
       的语义变成了干净的「GI 艺术倍率」。金属面不吃漫反�?GI�?*/
    /* lmFill.w（SEED_GPU_LM_STRENGTH）也走同一�?giK：它同样是辐照度倍率�?*/
    "  float giK = emParam.x * (1.0 / 3.14159265);\n"
    "  float3 giDiff = albedo * (1.0 - metal);\n"
    /* 第二光源：CUDA 烘焙的方向光贴图（XZ 平面），只作用朝上面 */
    "  if (lmColor.w > 0.5 && i.ext.z < 1.5) {\n"
    "    float2 luv = float2((i.wp.x - lmXZ.x) * lmXZ.z, (i.wp.z - lmXZ.y) * lmXZ.w);\n"
    "    if (all(luv >= 0.0) && all(luv <= 1.0)) {\n"
    "      float lv = lightMap.SampleLevel(smpAO, luv, 0);\n"
    "      float upW = saturate((n.y - 0.15) * 2.5);\n"
    "      float nl2 = saturate(dot(n, lmFill.xyz)) * upW;\n"
    "      base += giDiff * lmColor.rgb * (lv * nl2 * lmFill.w) * giK;\n"
    "    }\n"
    "  }\n"
    /* 材质自发光面光源贴图（XZ），发光面自己不吃避免自激�?*/
    "  if (emParam.y > 0.5 && i.ext.z < 1.5 && i.ext.x < 0.95) {\n"
    "    float2 euv = float2((i.wp.x - lmXZ.x) * lmXZ.z, (i.wp.z - lmXZ.y) * lmXZ.w);\n"
    "    if (all(euv >= 0.0) && all(euv <= 1.0)) {\n"
    "      float4 eS = emiMap.SampleLevel(smpAO, euv, 0);\n"
    "      float upW = saturate((n.y - 0.05) * 2.0);\n"
    /* 高度门控：XZ 贴图只对「地面上的点」烘辐照度，却被所有朝上的面共用。
       若不加这一层，光源在悬空板下方时板顶面也会被点亮 —— 光斑穿透实心板。
       eS.a = 该 XZ 点沿 +Y 第一个遮挡面的世界 y（烘焙时算的竖直高度上限），
       高于它的接收面一律不吃光；0.05m 软过渡避免硬边。 */
    "      float hOk = saturate((eS.a + 0.05 - i.wp.y) * 20.0);\n"
    "      base += giDiff * eS.rgb * upW * hOk * giK;\n"
    "    }\n"
    "  }\n"
    /* 面到�?radiosity：任意朝向，逐面常量辐照�?*/
    "  if (emParam.w > 0.5 && i.ext.x < 0.95) {\n"
    "    base += giDiff * i.irr * giK;\n"
    "  }\n"
    /* ---- 大气：指数消�?+ 高度衰减 + 前向内散�?----
       fogP.x>0 走物理雾�?0 沿用旧的 near/far smoothstep（老场景零回归）�?*/
    "  float3 vd = i.wp - eye.xyz;\n"
    "  float dist = length(vd);\n"
    "  if (fogP.x > 0.0) {\n"
    "    float3 rd = vd / max(dist, 1e-4);\n"
    /* 光学厚度：密度随高度指数衰减，沿视线积分有解析解 */
    "    float h0 = eye.y - fogP.z;\n"
    "    float h1 = i.wp.y - fogP.z;\n"
    "    float dy = h1 - h0;\n"
    "    float od;\n"
    "    if (abs(fogP.y * dy) < 1e-4) { od = fogP.x * dist * exp(-fogP.y * h0); }\n"
    "    else { od = fogP.x * dist * (exp(-fogP.y * h0) - exp(-fogP.y * h1)) / (fogP.y * dy); }\n"
    "    float trans = exp(-max(od, 0.0));\n"
    /* 内散射：对着太阳看雾更亮（Henyey-Greenstein 前向相位�?*/
    "    float cosT = dot(rd, l);\n"
    "    float gg = fogP.w;\n"
    "    float phase = (1.0 - gg * gg) / (4.0 * 3.14159265 * pow(1.0 + gg * gg - 2.0 * gg * cosT, 1.5));\n"
    "    float skySum = skyP.x + skyP.y + skyP.z;\n"
    "    float3 ambFog = skySum > 1e-4 ? (SkyRadiance(rd, false) * 0.55) : max(fogColor.rgb, 0.0);\n"
    "    float3 inscatter = ambFog + lightCol * phase * 0.35;\n"
    "    base = base * trans + inscatter * (1.0 - trans);\n"
    "  } else {\n"
    "    float f = saturate((dist - fogParam.x) / max(fogParam.y - fogParam.x, 1e-4));\n"
    "    float3 fogLin = max(fogColor.rgb, 0.0) * 2.6;\n"
    "    base = lerp(base, fogLin, f * f * (3.0 - 2.0 * f));\n"
    "  }\n"
    /* 物理粗糙度门控：rough>=0.72 的粗糙水泥/哑光面不应出现清晰镜像倒影，光滑/湿润面保留清晰倒影 */
    "  float mRoughK = smoothstep(0.72, 0.18, rough);\n"
    /* 镜面反射接入 PBR 镜面遮蔽（aoAmb），在墙-地 90° 夹角处自然衰减，避免反射光晕在墙角一刀切断层 */
    "  float mAoK = (aoParam.x > 0.5) ? lerp(1.0, aoTex.SampleLevel(smpAO, i.pos.xy * screen.zw, 0), clamp(aoParam.y, 0.0, 1.0)) : 1.0;\n"
    "  if (mirrorP.x > 0.5) {\n"
    "    float msk = saturate((0.06 - abs(i.wp.y - mirrorP.w)) * 20.0)\n"
    "              * saturate((nGeo.y - 0.55) * 8.0);\n"
    "    if (msk > 0.001) {\n"
    "      float2 muv = saturate(i.pos.xy * screen.zw + nBump.xz * (isWetFloor ? lerp(0.011, 0.0018, puddle) : 0.004));\n"
    "      float3 mc = MirrorFetch(muv, 0.0, mirrorP.z, rough);\n"
    "      float3 mg = min(mirrorArr.SampleLevel(smpAO, float3(muv, 3.0), 0).rgb, 8.0);\n"
    "      float mfres = pow(1.0 - NoV, 3.0);\n"
    "      float crispMix = isWetFloor ? lerp(0.32, 1.05, puddle) : 1.0;\n"
    "      float glowMix  = isWetFloor ? lerp(0.75, 0.42, puddle) : 0.50;\n"
    "      float mW = saturate(mirrorP.y * (0.14 + 0.86 * mfres) * mRoughK * crispMix * mAoK * msk);\n"
    "      float gW = saturate(mirrorP.y * (0.34 + 0.66 * mfres) * mRoughK * mAoK * msk);\n"
    "      base += mc * mW + mg * gW * glowMix;\n"
    "    }\n"
    "  }\n"
    "  if (mirrorP2.x > 0.5) {\n"
    "    float msk = saturate((0.06 - abs(i.wp.x - mirrorP2.w)) * 20.0)\n"
    "              * saturate((abs(n.x) - 0.55) * 8.0);\n"
    "    if (msk > 0.001) {\n"
    "      float3 mc = MirrorFetch(i.pos.xy * screen.zw, 1.0, mirrorP2.z, rough);\n"
    "      float mfres = pow(1.0 - NoV, 3.0);\n"
    "      base += mc * saturate(mirrorP2.y * (0.14 + 0.86 * mfres) * mRoughK * msk);\n"
    "    }\n"
    "  }\n"
    "  if (mirrorP3.x > 0.5) {\n"
    "    float msk = saturate((0.06 - abs(i.wp.x - mirrorP3.w)) * 20.0)\n"
    "              * saturate((abs(n.x) - 0.55) * 8.0);\n"
    "    if (msk > 0.001) {\n"
    "      float3 mc = MirrorFetch(i.pos.xy * screen.zw, 2.0, mirrorP3.z, rough);\n"
    "      float mfres = pow(1.0 - NoV, 3.0);\n"
    "      base += mc * saturate(mirrorP3.y * (0.14 + 0.86 * mfres) * mRoughK * msk);\n"
    "    }\n"
    "  }\n"
    /* HUD / NDC 批次（flags=2）直接写 backbuffer，跳过了合成 pass �?LinToSRGB�?
       顶点色是 sRGB 编码的，PSMain 先把它解码成线性；不回编码就会把面板的
       (52,52,58) 写成 (9,9,11) —�?面板整体暗一个量级，出图断言
       "面板�?2 行必须是 rgb(52,52,58)" 永远过不了。只�?NDC 这一路要补�?*/
    "  if (i.ext.z > 1.5 && i.ext.z < 2.5) base = LinToSRGB(base);\n"
    "  return float4(base, i.col.a * t.a);\n"
    "}\n"
    /* ---------------- 镜像 pass 的片元入�?----------------
       同一套光照，只是换掉 viewProj/eye�?*必须裁掉镜面另一侧的几何**�?
       墙体自己（含厚度）镜像后会落在房间内侧，把整个倒影盖住�?
       Y 平面（地板）保留 wp.y > planeY，X 平面（侧墙）�?mirrorPass.z 的符�?
       保留房间那一半。真实镜面只反射镜面这一侧的东西�?*/
    "float4 PSMirrorY(VSOut i) : SV_TARGET {\n"
    "  if (i.wp.y < mirrorPass.y + 0.001) discard;\n"
    "  return PSMain(i);\n"
    "}\n"
    "float4 PSMirrorX(VSOut i) : SV_TARGET {\n"
    "  if (mirrorPass.z * (i.wp.x - mirrorPass.y) <= 0.001) discard;\n"
    "  return PSMain(i);\n"
    "}\n"

    /* ---------------- 尘埃粒子（屏幕空�?billboard，零顶点缓冲�?----------------
     * 为什么不是体积雾：雾�?*连续介质**，光柱中心亮度饱�?+ bloom，密度涨落被
     * tone mapping 压平（v69 实测），怎么调都�?云团"。尘埃是**离散亮点**�?
     * 只有在光里才亮、有视差、有前后遮挡 —�?这些体积雾都给不了�?
     * 位置不占带宽：SV_InstanceID �?hash 出基准点，按时间漂移，再�?*世界对齐网格**
     * wrap 到相机周围的盒子里（不是 camera-relative，否则相机一走尘埃就粘在屏上）�?
     * 每个实例画一个面向相机的 quad（SV_VertexID �?6 顶点）�?
     * 亮度 = 聚光灯锥内衰�?× 1/(r²+d²) × 距离窗；PS 再用 1024² 米制距离图做遮挡�?*/
    "struct DustOut {\n"
    "  float4 pos : SV_POSITION;\n"
    "  float2 uv  : TEXCOORD0;\n"
    "  float3 col : COLOR0;\n"
    "  float3 wp  : TEXCOORD1;\n"
    "  float  dist: TEXCOORD2;\n"
    "};\n"
    "float3 DustHash3(uint id) {\n"
    "  float f = (float)id;\n"
    "  return frac(sin(float3(f * 12.9898, f * 78.233, f * 37.719)) * 43758.5453);\n"
    "}\n"
    "DustOut VSDust(uint vid : SV_VertexID, uint iid : SV_InstanceID) {\n"
    "  DustOut o;\n"
    "  float3 h1 = DustHash3(iid);\n"
    "  float3 h2 = DustHash3(iid + 7919u);\n"
    "  float3 box = float3(24.0, 8.0, 24.0);\n"
    "  float t = fmod(heatAnim.x, 3600.0);\n"
    /* 灰尘的位移以**下落**为主（重力），不是被风吹着乱飘�?
       竖直分量占绝对主导，侧向只有一点点空气流，个体速度�?0.7~1.3 倍�?
       之前�?(0.40,-1.0,0.55) 三轴同量�?+ 0.18 m 摆幅，看起来�?随机漂浮"�?*/
    "  float3 vel = dustP.z * (0.70 + 0.60 * h2.y) * float3(0.06, -1.0, 0.05);\n"
    "  float3 p = h1 * box + vel * t;\n"
    /* 轻微摆动：幅�?1.5 cm、频�?0.3 rad/s（周�?20 s）�?
       之前 4 cm + 三轴异相，屏幕上�?左右�?，会被读成乱飘。灰尘就是往下掉�?*/
    "  p += 0.015 * sin(t * float3(0.35, 0.27, 0.31) + h2 * 6.2831853);\n"
    /* 世界对齐网格 wrap：粒子相位在世界里是固定的，相机移动不带着它跑 */
    "  float3 base = eye.xyz - box * 0.5;\n"
    "  float3 q = frac((p - base) / box) * box;\n"
    "  p = base + q;\n"
    "  float3 toEye = eye.xyz - p;\n"
    "  float dist = length(toEye);\n"
    "  float3 fwd = toEye / max(dist, 1e-3);\n"
    "  float3 upRef = abs(fwd.y) > 0.99 ? float3(1.0, 0.0, 0.0) : float3(0.0, 1.0, 0.0);\n"
    "  float3 right = normalize(cross(upRef, fwd));\n"
    "  float3 up = cross(fwd, right);\n"
    /* 尺寸�?*屏幕角尺�?*给（dustP.y 是弧度，�?1~2.5 px），而不是世界尺寸：
       世界尺寸 8 mm �?6 m 处只�?0.8 px，光栅化直接吃掉；反过来 2 cm �?0.5 m �?
       �?60 px 的大圆盘 —�?那就�?下雪"。恒定角尺寸才是灰尘的观感�?*/
    "  float size = dist * dustP.y * (0.6 + 0.8 * h1.x);\n"
    "  float2 q2;\n"
    "  if (vid == 0 || vid == 3) q2 = float2(-1.0, -1.0);\n"
    "  else if (vid == 1) q2 = float2(1.0, -1.0);\n"
    "  else if (vid == 2 || vid == 4) q2 = float2(1.0, 1.0);\n"
    "  else q2 = float2(-1.0, 1.0);\n"
    "  float3 wp = p + (right * q2.x + up * q2.y) * size;\n"
    "  o.pos = mul(float4(wp, 1.0), viewProj);\n"
    "  o.uv = q2;\n"
    "  o.wp = p;\n"
    "  o.dist = dist;\n"
    /* 亮度：只有落进聚光灯**核心**才亮 —�?尘埃本来只有被强光切到才看得见�?
       锥项�?4 次方：外锥边缘迅速衰减，光柱外面几乎看不到粒子（原来�?3 次平滑，
       光柱外一大片墙面上都浮着点，看起来像噪点而不是空气中被照亮的灰）�?*/
    "  float3 spv = p - spotPos.xyz;\n"
    "  float dS = length(spv);\n"
    "  float3 sdir = spv / max(dS, 1e-3);\n"
    "  float cosT = dot(sdir, spotDir.xyz);\n"
    "  float cone = saturate((cosT - spotDir.w) / max(spotCol.a - spotDir.w, 1e-4));\n"
    "  cone = cone * cone * cone * cone;\n"
    "  float win = saturate(1.0 - pow(dS / max(spotFx.y, 0.05), 4.0));\n"
    "  float att = spotPos.w * cone * win * win / max(spotFx.x + dS * dS, 0.0025);\n"
    /* 相位：尘埃是米氏前向散射，朝光源看更亮（HG，内�?g=0.55�?
       这段�?HGPhase 定义之前，不能调用它）�?*/
    "  float cT = dot(fwd, -sdir);\n"
    "  float gHG = 0.55;\n"
    "  float ph = (1.0 - gHG * gHG) / pow(max(1.0 + gHG * gHG - 2.0 * gHG * cT, 1e-4), 1.5);\n"
    /* 亮度必须�?*幂律**：均匀亮度的点阵看起来就是雪�?
       真实灰尘只有少数颗粒的角度正好把光反进眼睛，
       所�?pow(h,2) 让多数颗粒偏暗、少数闪亮�?
       再叠一个每粒子不同频率的闪烁（粒子在动，前向散射角一直在变）�?*/
    "  float spark = pow(saturate(h1.y), 2.0);\n"
    "  float tw = 0.80 + 0.20 * sin(t * (0.5 + 0.7 * h2.x) + h1.z * 6.2831853);\n"
    "  float3 dCol = spotCol.rgb * (att * ph * 2.20);\n"
    /* 无聚光灯时由 3D 管状霓虹光源照亮空气微尘（走廊漂浮的粉/青/橙微粒） */
    "  if (spotPos.w <= 0.0 && texMod.w > 0.5) {\n"
    "    int nT = min((int)texMod.w, 32);\n"
    "    float3 tAcc = 0.0;\n"
    "    [loop] for (int k = 0; k < nT; k++) {\n"
    "      TubeLight tl = tubeLights[k];\n"
    "      float3 ab = tl.p1.xyz - tl.p0.xyz;\n"
    "      float u = saturate(dot(p - tl.p0.xyz, ab) / max(dot(ab, ab), 1e-4));\n"
    "      float3 cp = tl.p0.xyz + ab * u;\n"
    "      float3 dv = p - cp;\n"
    "      float d2 = dot(dv, dv);\n"
    "      if (d2 < 9.0) tAcc += tl.col.rgb * (tl.p1.w / (0.16 + d2 * 1.4));\n"
    "    }\n"
    "    float dFade = saturate(1.0 - dist / 14.0) * smoothstep(0.3, 1.2, dist);\n"
    "    dCol += tAcc * dFade * 0.55;\n"
    "  }\n"
    "  if (ptParam.x > 0.5) {\n"
    "    int nPt = min((int)ptParam.x, 16);\n"
    "    float3 pAcc = 0.0;\n"
    "    [loop] for (int pi = 0; pi < nPt; pi++) {\n"
    "      PointLight pt = ptLights[pi];\n"
    "      float3 dv = p - pt.pos.xyz;\n"
    "      float d2 = dot(dv, dv);\n"
    "      float prange = PtRange(pt);\n"
    "      if (d2 < prange * prange) {\n"
    "        float pd = sqrt(d2);\n"
    "        float vis = PtVisCone(dv / max(pd, 1e-3), pd, (int)pt.fx.y);\n"
    "        if (vis > 0.001) pAcc += pt.col.rgb * PtAtten(pt, pd, PtWindow(pd, prange)) * vis;\n"
    "      }\n"
    "    }\n"
    "    float dFade = saturate(1.0 - dist / 18.0) * smoothstep(0.3, 1.2, dist);\n"
    "    dCol += pAcc * dFade * 0.45;\n"
    "  }\n"
    "  o.col = dCol * (dustP.w * spark * tw);\n"
    "  return o;\n"
    "}\n"
    "float4 PSDust(DustOut i) : SV_TARGET {\n"
    "  float r2 = dot(i.uv, i.uv);\n"
    "  if (r2 >= 1.0) discard;\n"
    "  float core = 1.0 - r2;\n"
    "  float a = core * core * core;\n"/* 软核：硬边会看出方块 */
    /* 遮挡�? tap 米制距离（尘埃不需�?4 taps，它本来就是亚像素级的小点） */
    "  float vis = 1.0;\n"
    "  if (spotS.x > 0.5) {\n"
    "    float4 spc = mul(float4(i.wp, 1.0), spotVP);\n"
    "    if (spc.w > 0.0001) {\n"
    "      float2 suv = float2(spc.x / spc.w * 0.5 + 0.5, 0.5 - spc.y / spc.w * 0.5);\n"
    "      if (all(suv >= 0.0) && all(suv <= 1.0)) {\n"
    "        float occ = spotShadowTex.SampleLevel(smpAO, suv, 0);\n"
    "        vis = saturate((occ + 0.06 - i.dist) / 0.25);\n"
    "      }\n"
    "    }\n"
    "  }\n"
    "  return float4(i.col * a * vis, 1.0);\n"/* 加法混合：颜色直接当辐射度叠�?scene */
    "}\n"

    /* ---------------- 天空 ---------------- */
    "float4 PSSky(FSOut i) : SV_TARGET {\n"
    "  float2 ndc = float2(i.uv.x * 2.0 - 1.0, 1.0 - i.uv.y * 2.0);\n"
    "  float4 wp = mul(float4(ndc, 1.0, 1.0), invViewProj);\n"
    "  float3 dir = normalize(wp.xyz / wp.w - eye.xyz);\n"
    /* 镜像 pass 不画太阳盘（mirrorPass.w = 1）：镜像相机在房间内部，房间 z=+9 那面
       没有墙，视锥会越界看到天空；天空里的太阳盘是 ×9 强度的点源，�?bloom 晕开
       就成了墙上一�?亮白圆球"。墙面不是完美镜子，反射里去掉太阳盘是合理近似�?*/
    "  float3 sky = SkyRadiance(dir, mirrorPass.w < 0.5);\n"
    "  sky *= lerp(0.42, 1.0, saturate(dir.y * 2.0 + 0.55));\n"
    "  if (fogP.x > 0.0 && (skyP.x + skyP.y + skyP.z) < 1e-4) sky = max(fogColor.rgb, 0.0);\n"
    "  return float4(sky, 1.0);\n"
    "}\n"

    /* ---------------- Bloom�? �?mip �?---------------- */
    /* 13-tap 下采样（Jimenez / COD:AW）。旧实现是两�?5-tap 单向高斯，宽模糊
       直接把采样间隔乘�?2.5，在 1/8 靶上点距就是 40 屏幕像素：中间全是空的，
       光晕只是几个离散点被双线性拉成扇形，所以边缘有棱、形状发扁�?
       这个核每级只�?2 倍，但覆�?4x4 输入区域，且相邻输出共享采样点，
       连续�?5 次累积起来不会出现空洞�?
       t 是【源】纹素尺�?= 目标纹素 * 2（每级固定降一半）�?*/
    "float3 Down13(float2 uv, float2 t) {\n"
    "  float3 a = tex0.SampleLevel(smp0, uv + float2(-2.0, -2.0) * t, 0).rgb;\n"
    "  float3 b = tex0.SampleLevel(smp0, uv + float2( 0.0, -2.0) * t, 0).rgb;\n"
    "  float3 c = tex0.SampleLevel(smp0, uv + float2( 2.0, -2.0) * t, 0).rgb;\n"
    "  float3 d = tex0.SampleLevel(smp0, uv + float2(-1.0, -1.0) * t, 0).rgb;\n"
    "  float3 e = tex0.SampleLevel(smp0, uv + float2( 1.0, -1.0) * t, 0).rgb;\n"
    "  float3 f = tex0.SampleLevel(smp0, uv + float2(-2.0,  0.0) * t, 0).rgb;\n"
    "  float3 gc= tex0.SampleLevel(smp0, uv, 0).rgb;\n"
    "  float3 h = tex0.SampleLevel(smp0, uv + float2( 2.0,  0.0) * t, 0).rgb;\n"
    "  float3 i2= tex0.SampleLevel(smp0, uv + float2(-1.0,  1.0) * t, 0).rgb;\n"
    "  float3 j = tex0.SampleLevel(smp0, uv + float2( 1.0,  1.0) * t, 0).rgb;\n"
    "  float3 k = tex0.SampleLevel(smp0, uv + float2(-2.0,  2.0) * t, 0).rgb;\n"
    "  float3 l = tex0.SampleLevel(smp0, uv + float2( 0.0,  2.0) * t, 0).rgb;\n"
    "  float3 m = tex0.SampleLevel(smp0, uv + float2( 2.0,  2.0) * t, 0).rgb;\n"
    "  float3 s = (d + e + i2 + j) * 0.125\n"
    "           + (a + b + c + f + h + k + l + m) * 0.03125\n"
    "           + gc * 0.125;\n"
    "  return s * (1.0 / 0.875);\n"
    "}\n"
    /* 第一级：13-tap + Karis 平均 + 软膝阈值�?
       Karis（SIGGRAPH 2014, Next-Gen Post Processing）：下采样前按感知亮�?
       加权每个 tap，防止单个超亮像素（火把/高光点）�?mip 链里闪烁 —�?
       第一级输入是原始 HDR，亮点能量可达几十，不加权会随相机微动整片闪�?
       后续各级输入已被本级平滑过，不需要再加权（省 ALU）�?
       软膝：硬阈在灯板边缘切出突变线；knee=th*0.5 给过渡带让辉光起点融进去�?*/
    "float KarisW(float3 c) {\n"
    "  return 1.0 / (1.0 + dot(c, float3(0.2126, 0.7152, 0.0722)));\n"
    "}\n"
    "float3 Down13Karis(float2 uv, float2 t) {\n"
    "  float3 a = tex0.SampleLevel(smp0, uv + float2(-2.0, -2.0) * t, 0).rgb;\n"
    "  float3 b = tex0.SampleLevel(smp0, uv + float2( 0.0, -2.0) * t, 0).rgb;\n"
    "  float3 c = tex0.SampleLevel(smp0, uv + float2( 2.0, -2.0) * t, 0).rgb;\n"
    "  float3 d = tex0.SampleLevel(smp0, uv + float2(-1.0, -1.0) * t, 0).rgb;\n"
    "  float3 e = tex0.SampleLevel(smp0, uv + float2( 1.0, -1.0) * t, 0).rgb;\n"
    "  float3 f = tex0.SampleLevel(smp0, uv + float2(-2.0,  0.0) * t, 0).rgb;\n"
    "  float3 gc= tex0.SampleLevel(smp0, uv, 0).rgb;\n"
    "  float3 h = tex0.SampleLevel(smp0, uv + float2( 2.0,  0.0) * t, 0).rgb;\n"
    "  float3 i2= tex0.SampleLevel(smp0, uv + float2(-1.0,  1.0) * t, 0).rgb;\n"
    "  float3 j = tex0.SampleLevel(smp0, uv + float2( 1.0,  1.0) * t, 0).rgb;\n"
    "  float3 k = tex0.SampleLevel(smp0, uv + float2(-2.0,  2.0) * t, 0).rgb;\n"
    "  float3 l = tex0.SampleLevel(smp0, uv + float2( 0.0,  2.0) * t, 0).rgb;\n"
    "  float3 m = tex0.SampleLevel(smp0, uv + float2( 2.0,  2.0) * t, 0).rgb;\n"
    /* 分组 Karis 加权：内�?4 tap 一组、外�?8 tap 一组、中心单独，
       组内先加权平均再按原核权重合�?—�?�?COD:AW 的实现一致�?*/
    "  float wD = KarisW(d), wE = KarisW(e), wI = KarisW(i2), wJ = KarisW(j);\n"
    "  float3 inner = (d * wD + e * wE + i2 * wI + j * wJ) / max(wD + wE + wI + wJ, 1e-4);\n"
    "  float wA = KarisW(a), wB = KarisW(b), wC = KarisW(c), wF = KarisW(f);\n"
    "  float wH = KarisW(h), wK = KarisW(k), wL = KarisW(l), wM = KarisW(m);\n"
    "  float wSum = wA + wB + wC + wF + wH + wK + wL + wM;\n"
    "  float3 outer = (a * wA + b * wB + c * wC + f * wF + h * wH + k * wK + l * wL + m * wM)\n"
    "               / max(wSum, 1e-4);\n"
    /* 原核权重：内�?4×0.125=0.5，外�?8×0.03125=0.25，中�?0.125，�?0.875�?
       Karis 只改组内加权方式，不改组间比例；最�?/0.875 归一�?*/
    "  return (inner * 0.5 + outer * 0.25 + gc * 0.125) * (1.0 / 0.875);\n"
    "}\n"
    "float3 BloomTap(float2 uv, float th, bool usePeak) {\n"
    "  float3 c = min(tex0.SampleLevel(smp0, uv, 0).rgb, 16.0);\n"
    "  float luma = dot(c, float3(0.2126, 0.7152, 0.0722));\n"
    "  float peak = max(c.r, max(c.g, c.b));\n"
    /* 线光谱霓虹（emNorm=0 或 BLOOM_SAT=1）按通道峰值混合，避免高饱和粉/蓝/紫被 luma 拒之门外 */
    "  float l = usePeak ? lerp(luma, peak, 0.85) : luma;\n"
    "  float knee = th * 0.5;\n"
    "  float soft = clamp(l - th + knee, 0.0, 2.0 * knee);\n"
    "  soft = soft * soft / (4.0 * knee + 1e-4);\n"
    "  float contrib = max(soft, l - th) / max(l, 1e-4);\n"
    "  return c * contrib;\n"
    "}\n"
    "float4 PSDownFirst(FSOut i) : SV_TARGET {\n"
    /* 先逐采样点做软阈值预滤再 13-tap 降采样，避免 1~2px 细霓虹灯管被 Karis 平均压到阈值以下丢失辉光 */
    "  float2 t = post.xy * 2.0;\n"
    "  float th = misc.z > 0.0 ? misc.z : 1.05;\n"
    "  bool usePeak = (emParam.z > 0.5 || texMod.z < 0.5);\n"
    "  float3 a = BloomTap(i.uv + float2(-2.0, -2.0) * t, th, usePeak);\n"
    "  float3 b = BloomTap(i.uv + float2( 0.0, -2.0) * t, th, usePeak);\n"
    "  float3 c = BloomTap(i.uv + float2( 2.0, -2.0) * t, th, usePeak);\n"
    "  float3 d = BloomTap(i.uv + float2(-1.0, -1.0) * t, th, usePeak);\n"
    "  float3 e = BloomTap(i.uv + float2( 1.0, -1.0) * t, th, usePeak);\n"
    "  float3 f = BloomTap(i.uv + float2(-2.0,  0.0) * t, th, usePeak);\n"
    "  float3 gc= BloomTap(i.uv,                           th, usePeak);\n"
    "  float3 h = BloomTap(i.uv + float2( 2.0,  0.0) * t, th, usePeak);\n"
    "  float3 i2= BloomTap(i.uv + float2(-1.0,  1.0) * t, th, usePeak);\n"
    "  float3 j = BloomTap(i.uv + float2( 1.0,  1.0) * t, th, usePeak);\n"
    "  float3 k = BloomTap(i.uv + float2(-2.0,  2.0) * t, th, usePeak);\n"
    "  float3 l = BloomTap(i.uv + float2( 0.0,  2.0) * t, th, usePeak);\n"
    "  float3 m = BloomTap(i.uv + float2( 2.0,  2.0) * t, th, usePeak);\n"
    "  float3 s = (d + e + i2 + j) * 0.125 + (a + c + k + m) * 0.03125\n"
    "           + (b + f + h + l) * 0.0625 + gc * 0.125;\n"
    "  return float4(s, 1.0);\n"
    "}\n"
    "float4 PSDown(FSOut i) : SV_TARGET {\n"
    "  return float4(Down13(i.uv, post.xy * 2.0), 1.0);\n"
    "}\n"
    /* 自动曝光测光：把 HDR 场景降到 8x8，每格 4x4 采样，输出 log2 亮度。
       每像素亮度先夹到 [1e-4, 8]：
         上限 —— 霓虹本体那种极亮小面积（4 个像素 × 5.7）若不裁，会把整幅的
                 log 均值拉高两个数量级，暗室永远曝光不足；相机测光同样会被
                 高光「骗」，所以影视流程都做高光裁剪；
         下限 —— 纯黑像素取 log 会得到 -inf。 */
    "float4 PSAutoExp(FSOut i) : SV_TARGET {\n"
    "  float acc = 0.0;\n"
    "  float2 t = post.xy * 0.25;\n"
    "  for (int y = 0; y < 4; y++) {\n"
    "    for (int x = 0; x < 4; x++) {\n"
    "      float2 uv = i.uv + (float2(x, y) - 1.5) * t;\n"
    "      float3 c = tex0.SampleLevel(smp0, uv, 0).rgb;\n"
    "      float L = dot(c, float3(0.2126, 0.7152, 0.0722));\n"
    "      L = clamp(L, 1e-7, 8.0);\n"
    "      acc += log2(L);\n"
    "    }\n"
    "  }\n"
    "  return float4(acc / 16.0, 0.0, 0.0, 1.0);\n"
    "}\n"
    /* ---------------- 原生 D3D12 HLSL SSAO（零回读、零 1 帧滞后） ---------------- */
    "static const float3 kSaoKernel[16] = {\n"
    "  float3(0.5380, 0.1050, 0.8360), float3(0.2210, 0.4590, 0.8600),\n"
    "  float3(0.7020, 0.4130, 0.5790), float3(0.1060, 0.7670, 0.6320),\n"
    "  float3(0.8420, 0.2210, 0.4920), float3(0.3860, 0.2030, 0.9000),\n"
    "  float3(0.0780, 0.2110, 0.9740), float3(0.6110, 0.7120, 0.3470),\n"
    "  float3(0.9520, 0.0410, 0.3030), float3(0.0430, 0.5290, 0.8470),\n"
    "  float3(0.2800, 0.8840, 0.3740), float3(0.7340, 0.6360, 0.2400),\n"
    "  float3(0.1550, 0.0980, 0.9830), float3(0.4710, 0.3220, 0.8220),\n"
    "  float3(0.8690, 0.4890, 0.0770), float3(0.3290, 0.6110, 0.7200)\n"
    "};\n"
    "float3 SaoWorldPos(float d, float2 uv) {\n"
    "  float2 ndc = float2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);\n"
    "  float4 wp4 = mul(float4(ndc, d, 1.0), invViewProj);\n"
    "  return wp4.xyz / (abs(wp4.w) > 1e-9 ? wp4.w : 1.0);\n"
    "}\n"
    "float PSSAORaw(FSOut i) : SV_TARGET {\n"
    "  float d = depthTex.SampleLevel(smpPoint, i.uv, 0).r;\n"
    "  if (d <= 0.0 || d >= 0.999999) return 1.0;\n"
    "  float2 t = post.xy;\n"
    "  float3 P = SaoWorldPos(d, i.uv);\n"
    "  float2 uL = saturate(i.uv - float2(t.x, 0.0));\n"
    "  float2 uR = saturate(i.uv + float2(t.x, 0.0));\n"
    "  float2 uU = saturate(i.uv - float2(0.0, t.y));\n"
    "  float2 uD = saturate(i.uv + float2(0.0, t.y));\n"
    "  float3 dx = SaoWorldPos(depthTex.SampleLevel(smpPoint, uR, 0).r, uR)\n"
    "            - SaoWorldPos(depthTex.SampleLevel(smpPoint, uL, 0).r, uL);\n"
    "  float3 dy = SaoWorldPos(depthTex.SampleLevel(smpPoint, uD, 0).r, uD)\n"
    "            - SaoWorldPos(depthTex.SampleLevel(smpPoint, uU, 0).r, uU);\n"
    "  float3 n = cross(dx, dy);\n"
    "  float nl = length(n);\n"
    "  if (nl < 1e-6) return 1.0;\n"
    "  n /= nl;\n"
    "  if (dot(n, eye.xyz - P) < 0.0) n = -n;\n"
    "  float3 helper = abs(n.z) < 0.9 ? float3(0.0, 0.0, 1.0) : float3(1.0, 0.0, 0.0);\n"
    "  float3 T = normalize(cross(n, helper));\n"
    "  float3 B = cross(n, T);\n"
    "  float rnd = IGN(i.pos.xy) * 6.2831853;\n"
    "  float cs = cos(rnd), sn = sin(rnd);\n"
    "  float3 Tr = T * cs + B * sn;\n"
    "  float3 Br = cross(n, Tr);\n"
    "  float radius = aoParam.z;\n"
    "  float bias = aoParam.w;\n"
    "  float occ = 0.0;\n"
    "  [loop] for (int s = 0; s < 16; s++) {\n"
    "    float3 k = kSaoKernel[s];\n"
    "    float3 sp = P + (Tr * k.x + Br * k.y + n * k.z) * radius;\n"
    "    float4 ch = mul(float4(sp, 1.0), viewProj);\n"
    "    if (ch.w > 1e-6) {\n"
    "      float2 ndc = ch.xy / ch.w;\n"
    "      if (abs(ndc.x) <= 1.0 && abs(ndc.y) <= 1.0) {\n"
    "        float2 suv = float2(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);\n"
    "        float sd = depthTex.SampleLevel(smpPoint, suv, 0).r;\n"
    "        if (sd > 0.0 && sd < 0.999999) {\n"
    "          float3 Q = SaoWorldPos(sd, suv);\n"
    "          float dq = length(Q - eye.xyz);\n"
    "          float ds = length(sp - eye.xyz);\n"
    "          float dz = ds - dq;\n"
    "          if (dz > bias && dz <= radius)\n"
    "            occ += 1.0 - dz / radius;\n"
    "        }\n"
    "      }\n"
    "    }\n"
    "  }\n"
    "  float ao = saturate(1.0 - occ * (1.0 / 16.0));\n"
    "  return pow(ao, aoParam.y);\n"
    "}\n"
    "float PSSAOBlur(FSOut i) : SV_TARGET {\n"
    "  float dc = depthTex.SampleLevel(smpPoint, i.uv, 0).r;\n"
    "  float2 stepUv = fogParam.zw;\n"
    "  float sum = 0.0, wsum = 0.0;\n"
    "  [unroll] for (int o = -3; o <= 3; o++) {\n"
    "    float2 suv = saturate(i.uv + stepUv * (float)o);\n"
    "    float d = depthTex.SampleLevel(smpPoint, suv, 0).r;\n"
    "    float wgt = exp(-abs(d - dc) * 900.0);\n"
    "    sum += tex0.SampleLevel(smpPoint, suv, 0).r * wgt;\n"
    "    wsum += wgt;\n"
    "  }\n"
    "  return wsum > 1e-6 ? sum / wsum : 1.0;\n"
    "}\n"
    /* 9-tap 帐篷上采样，加法混进高一级。每级散射系数按级插值：
       近场（L1→L0）用 postFx.x（默�?0.85，亮边紧贴光源）�?
       远场（L5→L4）用 postFx.y（默�?0.62，远处只剩薄雾不糊屏）�?
       真实镜头眩光的能量分布是「近处陡、远处缓」—�?统一 0.80 会让
       远场偏重，整幅画蒙一层彩雾；分级衰减才像物理散射�?
       fogParam.z �?C 侧按当前级填 lerp 系数�?=最近级, 1=最远级）�?*/
    "float4 PSUp(FSOut i) : SV_TARGET {\n"
    "  float2 t = post.xy * 2.0;\n"
    "  float3 s = tex0.SampleLevel(smp0, i.uv + float2(-1.0, -1.0) * t, 0).rgb;\n"
    "  s += tex0.SampleLevel(smp0, i.uv + float2( 0.0, -1.0) * t, 0).rgb * 2.0;\n"
    "  s += tex0.SampleLevel(smp0, i.uv + float2( 1.0, -1.0) * t, 0).rgb;\n"
    "  s += tex0.SampleLevel(smp0, i.uv + float2(-1.0,  0.0) * t, 0).rgb * 2.0;\n"
    "  s += tex0.SampleLevel(smp0, i.uv, 0).rgb * 4.0;\n"
    "  s += tex0.SampleLevel(smp0, i.uv + float2( 1.0,  0.0) * t, 0).rgb * 2.0;\n"
    "  s += tex0.SampleLevel(smp0, i.uv + float2(-1.0,  1.0) * t, 0).rgb;\n"
    "  s += tex0.SampleLevel(smp0, i.uv + float2( 0.0,  1.0) * t, 0).rgb * 2.0;\n"
    "  s += tex0.SampleLevel(smp0, i.uv + float2( 1.0,  1.0) * t, 0).rgb;\n"
    "  float scatter = lerp(postFx.x, postFx.y, fogParam.z);\n"
    "  return float4(s * (1.0 / 16.0) * scatter, 1.0);\n"
    "}\n"

    /* ---------------- 体积�?/ 丁达尔（世界空间雾介质单次散射）----------------
       真实丁达�?= 光穿过悬浮微粒（�?尘）时被散射进相机。所以必须有介质�?
       沿相机视线在世界空间 ray march，每步算
         L += T_view · T_light · σs · density(h) · phase(θ) · L_source(p)
       - 世界坐标�?AO 深度预通道重建（depthTex t6 + invViewProj）；
       - density(h) = exp(-fogP.y·h)：高度雾，贴地浓、高处稀�?
       - T_light = shadow map PCF 可见性：柱子挡住�?�?光柱被切断，
         这是「丁达尔效应」区别于普通泛光的关键�?
       - L_source = 发光面列表（godSrc 世界坐标�? 主光，均�?1/d² 衰减�?
       - phase = Henyey-Greenstein(g=0.55)：迎着光看更亮�?
       旧屏幕空间径向模糊没有介�?遮挡/深度，只是把亮部拖成条带 —�?已废弃�?
       结果加法混进 bloom L0，复�?bloom→合成链路�?*/
    "float HGPhase(float cosT, float g) {\n"
    "  float g2 = g * g;\n"
    "  float d = 1.0 + g2 - 2.0 * g * cosT;\n"
    "  return (1.0 - g2) / (4.0 * 3.14159265 * d * sqrt(max(d, 1e-4)));\n"
    "}\n"
    /* 阴影可见性：4-tap PCF，足够软化光柱边缘又不至于太�?*/
    "float FogShadow(float3 wp) {\n"
    "  float4 lp = mul(float4(wp, 1.0), lightVP);\n"
    "  if (lp.w <= 0.0) return 1.0;\n"
    "  float3 pr = lp.xyz / lp.w;\n"
    "  float2 suv = float2(pr.x * 0.5 + 0.5, 0.5 - pr.y * 0.5);\n"
    "  if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) return 1.0;\n"
    "  float z = pr.z - 0.0025;\n"
    "  float t = misc.x;\n"
    "  float s0 = fogShadowTex.SampleCmpLevelZero(smpShadow, suv, z);\n"
    "  float s1 = fogShadowTex.SampleCmpLevelZero(smpShadow, suv + float2(t, 0.0), z);\n"
    "  float s2 = fogShadowTex.SampleCmpLevelZero(smpShadow, suv + float2(0.0, t), z);\n"
    "  float s3 = fogShadowTex.SampleCmpLevelZero(smpShadow, suv + float2(-t, -t), z);\n"
    /* 取最小值而不是平均：平均会让「深度跳变处一�?tap 通过」的地方漏出 1px 亮边
       （天花板与侧墙的棱上就是这么一条线）。取 min 后只要有一�?tap 判定被遮�?
       就按遮挡处理，代价是光柱边缘略硬，换来接缝干净�?*/
    "  return (s0 + s1 + s2 + s3) * 0.25;\n"
    "}\n"
    /* ---------------- 体积雾单次散�?----------------
     * 物理约束（之前全部搞错，是整屏泛白的根因）：
     *   �?σs �?σt 必须成立（σt = σs + σa）。旧�?σs=3.0 / σt=0.08 意味着
     *      散射系数是消光系数的 37 �?—�?介质每步凭空造出光而透射率几乎不衰减�?
     *      积分几十步后必然整屏泛白。这里强行夹住�?
     *   �?面光源的近场辐照度不�?1/d²。是 L·A/(r²+d²)，r 是光源等效半径，
     *      用于在采样点落进光源内部时防止除零爆炸。旧版常数项 0.05~0.8 是乱凑的�?
     *   �?单次散射强度 = σs · dens · T · L_in · dt，单位统一，不再乘 sqrt(stepT)
     *      这种凑出来的中点修正（那是二阶精度技巧，不是能垒能量）�?
     *   �?各向同性相位：发光球体全向辐射，灯板远处看也近似全向。旧�?
     *      朝下�?smoothstep 会在球体移动时让采样点跨过锥边界 �?高频闪烁�?*/
    "float4 PSGodRay(FSOut i) : SV_TARGET {\n"
    "  if (godParam.x < 0.5) return float4(0.0, 0.0, 0.0, 1.0);\n"
    /* 重建视线终点世界坐标：深�?1 的天空用远平面截�?*/
    /* 深度�?*点采�?*（smpPoint）：smp0 是各向异性过滤，会把相邻两个深度插成
       「墙与地板之间」的假位置，在深度阶跃处制造额外跳变�?
       试过 5 tap 取最远深度（边缘感知），对墙脚那条亮度台�?*没有作用**
       （bandRms 0.7487 �?0.7488），白花采样开销，已回退�?*/
    "  float depth = depthTex.SampleLevel(smpPoint, i.uv, 0).r;\n"
    "  float2 ndc = float2(i.uv.x * 2.0 - 1.0, 1.0 - i.uv.y * 2.0);\n"
    "  float4 wp4 = mul(float4(ndc, min(depth, 0.9999), 1.0), invViewProj);\n"
    "  float3 wp = wp4.xyz / wp4.w;\n"
    "  float3 rvec = wp - eye.xyz;\n"
    "  float camDist = length(rvec);\n"
    "  float maxRay = (godParam.z > 1e-4) ? min(40.0, 1.35 / godParam.z) : 40.0;\n"
    "  float rayLen = min(camDist * 0.998, maxRay);\n"
    "  float3 rd = rvec / max(camDist, 1e-4);\n"
    "  int steps = (int)postFx.z;\n"
    "  float dt = rayLen / (float)steps;\n"
    /* 逐像素抖�?march 相位：固定半步会让相邻像素采样同一组距离，沿视线形成等距横�?
       �?一级一�?）。把相位错开�?[0,1) 后横纹被打散�?
       �?抖动的观感取决于两件事，缺一不可�?
         �?相位核的空间结构 —�?IGN �?连续近似随机"，局部均值在 200~400px 尺度上缓�?
            漂移，与密度梯度耦合就在光柱里留下黏屏亮暗斑；Bayer8Rot 在任�?8×8 内相位严�?
            均匀，局部均值恒 0.5�?
         �?相位是否"整条射线共用"。共�?= 整条积分窗平移一整步，误差是低频的（成片斑纹）；
            逐段独立 = 每步只在自己�?[k·dt,(k+1)·dt) 内偏移，误差退化成高频颗粒�?
            且采样点严格落在 [0,rayLen]，不再多采一步�?
       模式（misc.w，SEED_GPU_GOD_JIT 可覆盖）�?
         0 固定半步（旧行为，横阶）  1 IGN 整条  2 Bayer 整条
         3 IGN 逐段（黄金比旋转，默认）  4 IGN �?4 步一组（方差更小，但斜纹会回来）
       实测�?600×900�?6 步、光柱内�?4× 放大）：1 是斜向交叉网纹�? �?8×8 迷宫块，
       3/4 是均匀细颗�?—�?「屏幕空间抖动」的观感来自 ①×② 的乘积，两半都得改�?
       相位不含帧号：图案静�?�?静止画面不闪；也不做时间抖动，相机移动时不会"沸腾"�?*/
    "  float jit0 = GodJitter(i.pos.xy);\n"
    "  float jitMode = misc.w;\n"
    "  float sigmaT = max(postFx.w, 1e-4);\n"
    "  float sigmaS = min(godParam.y, sigmaT);\n" /* �?能量守恒硬约�?*/
    "  float3 ldir = normalize(-lightDir.xyz);\n"
    "  bool hasSun = (sun.w > 0.0001 && godNoise.z > 0.0001);\n"
    "  float3 sunRad = hasSun ? (sun.rgb * (sun.w * godNoise.z * HGPhase(dot(rd, ldir), fogP.w) * 4.0 * 3.14159265)) : 0.0;\n"
    "  int nLights = (int)godCol[0].a;\n"
    "  int nTubes = (int)texMod.w;\n"
    "  bool useTubeFog = (nTubes > 12);\n"
    "  int nSh = (int)godParam.w;\n"
    "  bool hasSpot = (spotPos.w > 0.0);\n"
    "  float spotMaxD = max(spotFx.y, 0.05);\n"
    "  float3 acc = 0.0;\n"
    "  float trans = 1.0;\n"
    "  [loop] for (int k = 0; k < steps; k++) {\n"
    "    float sidx = (jitMode > 3.5) ? floor((float)k * 0.25) : (float)k;\n"
    "    float jph = (jitMode > 2.5) ? frac(jit0 + sidx * 0.6180339887) : jit0;\n"
    "    float amp = max(spotFx.w, 1.0);\n"
    "    float t = clamp(((float)k + 0.5 + (jph - 0.5) * amp) * dt, 0.01, rayLen);\n"
    "    float3 p = eye.xyz + rd * t;\n"
    "    float dens = exp(-max(fogP.y, 0.0) * max(p.y - fogP.z, 0.0));\n"
    "    if (p.y < fogP.z) dens = 0.0;\n"
    "    if (godNoise.y > 0.0001 && dens > 0.0) {\n"
    "      float ts = (godNoise.w > 0.0001) ? fmod(heatAnim.x * godNoise.w, 900.0) : 0.0;\n"
    "      float3 sc = p * (0.095 * godNoise.x);\n"
    /* 柔和 3D 域扭曲：以水平横向冷气流为主，保留连续大气基底，绝不切出孤立“棉花球” */
    "      float wx = fogNoiseTex.SampleLevel(smpWrap3, sc * 0.50 + float3( ts * 0.08,  ts * 0.03, -ts * 0.06), 0) - 0.5;\n"
    "      float wy = fogNoiseTex.SampleLevel(smpWrap3, sc * 0.50 + float3(-ts * 0.06,  ts * 0.05,  ts * 0.05) + float3(0.37, 0.71, 0.19), 0) - 0.5;\n"
    "      float wz = fogNoiseTex.SampleLevel(smpWrap3, sc * 0.50 + float3( ts * 0.05, -ts * 0.04,  ts * 0.08) + float3(0.61, 0.23, 0.83), 0) - 0.5;\n"
    "      float3 warp = float3(wx, wy, wz) * (0.65 * godNoise.y);\n"
    "      float3 adv1 = float3( ts * 0.24, -ts * 0.04,  ts * 0.14);\n"
    "      float3 adv2 = float3(-ts * 0.34, -ts * 0.07, -ts * 0.11);\n"
    "      float n1 = fogNoiseTex.SampleLevel(smpWrap3, sc * 0.80 + adv1 * 0.14 + warp * 0.30, 0);\n"
    "      float n2 = fogNoiseTex.SampleLevel(smpWrap3, sc * 1.85 + adv2 * 0.14 - warp * 0.35, 0);\n"
    "      float wisps = smoothstep(0.18, 0.86, n1 * 0.68 + n2 * 0.32);\n"
    /* 连续基底 0.62 + 柔和丝缕起伏 0.78，真实潮湿空气的渐进浓淡而非孤立团块 */
    "      dens *= lerp(1.0, 0.62 + 0.78 * wisps, godNoise.y);\n"
    "    }\n"
    "    float stepT = exp(-sigmaT * dens * dt);\n"
    "    if (dens > 0.0) {\n"
    "      float3 lin = hasSun ? (sunRad * FogShadow(p)) : 0.0;\n"
    "      if (useTubeFog) {\n"
    /* 真实 3D 管状线段体积雾散射：直接按采样点到每段霓虹管的最近距离积分，紧贴拱形灯管染出饱和彩色气晕 */
    "        int limT = min(nTubes, 48);\n"
    "        [loop] for (int tlIdx = 0; tlIdx < limT; tlIdx++) {\n"
    "          TubeLight tl = tubeLights[tlIdx];\n"
    "          float3 ab = tl.p1.xyz - tl.p0.xyz;\n"
    "          float u = saturate(dot(p - tl.p0.xyz, ab) / max(dot(ab, ab), 1e-4));\n"
    "          float3 sd = (tl.p0.xyz + ab * u) - p;\n"
    "          float d2 = dot(sd, sd);\n"
    "          float dist = sqrt(d2);\n"
    "          float win = saturate(1.0 - dist * godParam.z);\n"
    "          if (win <= 0.0) continue;\n"
    "          float3 sdir = sd / max(dist, 1e-3);\n"
    "          float ph = HGPhase(dot(rd, sdir), 0.22) * 4.0 * 3.14159265;\n"
    /* 近场多重散射软化半径 0.55m²：避免雾絮贴近灯管时突然炸出单侧发光圆团 */
    "          float softR2 = max(0.55, dt * dt * 0.25);\n"
    "          lin += tl.col.rgb * (tl.p1.w * 0.72 * ph * win * win / (softR2 + d2));\n"
    "        }\n"
    "      } else {\n"
    "      [loop] for (int l = 0; l < nLights; l++) {\n"
    "        float pw = godSrc[l].w;\n"
    "        if (pw < 0.001) continue;\n"
    "        float3 sd = godSrc[l].xyz - p;\n"
    "        float d2 = dot(sd, sd);\n"
    "        float dist = sqrt(d2);\n"
    "        float win = saturate(1.0 - dist * godParam.z);\n"
    "        if (win <= 0.0) continue;\n"
    "        float3 sdir = sd / max(dist, 1e-3);\n"
    "        float visL = 1.0;\n"
    "        if (l < nSh) {\n"
    "          float3 dd = -sdir;\n"
    "          float3 ad = abs(dd);\n"
    "          float2 sc = float2(0.0, 0.0);\n"
    "          int face = 0;\n"
    "          if (ad.x >= ad.y && ad.x >= ad.z) {\n"
    "            face = dd.x > 0.0 ? 0 : 1;\n"
    "            sc = float2(-sign(dd.x) * dd.z, dd.y) / max(ad.x, 1e-4);\n"
    "          } else if (ad.y >= ad.z) {\n"
    "            face = dd.y > 0.0 ? 2 : 3;\n"
    "            sc = float2(dd.x, -sign(dd.y) * dd.z) / max(ad.y, 1e-4);\n"
    "          } else {\n"
    "            face = dd.z > 0.0 ? 4 : 5;\n"
    "            sc = float2(sign(dd.z) * dd.x, dd.y) / max(ad.z, 1e-4);\n"
    "          }\n"
    "          float2 guv = float2(sc.x * 0.5 + 0.5, 0.5 - sc.y * 0.5);\n"
    "          float occ = godShadowArr.SampleLevel(smp0, float3(guv, (float)(l * 6 + face)), 0);\n"
    "          visL = saturate((occ + 0.35 - dist) / 0.45);\n"
    "        }\n"
        "        float ph = HGPhase(dot(rd, sdir), 0.4) * 4.0 * 3.14159265;\n"
    "        float cluR2 = godRad[l >> 2][l & 3];\n"
    "        float softR2 = max(0.12, max(cluR2, dt * dt * 0.25));\n"
    "        lin += godCol[l].rgb * (pw * ph * win * win * visL / (softR2 + d2));\n"
    "      }\n"
    "      }\n"
    "      if (ptParam.x > 0.5) {\n"
    /* 动态点光源 360° 体积雾散射 + 512²×6 立方体阴影遮挡（真全向丁达尔光束） */
    "        int nPtF = min((int)ptParam.x, 16);\n"
    "        [loop] for (int pi = 0; pi < nPtF; pi++) {\n"
    "          PointLight pt = ptLights[pi];\n"
    "          float pwr = pt.pos.w;\n"
    "          if (pwr <= 0.0) continue;\n"
    "          float3 sd = pt.pos.xyz - p;\n"
    "          float d2 = dot(sd, sd);\n"
    "          float prange = PtRange(pt);\n"
    "          if (d2 >= prange * prange) continue;\n"
    "          float dist = sqrt(d2);\n"
    "          float win = PtWindow(dist, prange);\n"
    "          float3 sdir = sd / max(dist, 1e-3);\n"
    "          float visP = PtVisCone(sdir, dist, (int)pt.fx.y);\n"
    "          if (visP <= 0.001) continue;\n"
    "          float ph = HGPhase(dot(rd, sdir), 0.48) * 4.0 * 3.14159265;\n"
    "          float softR2 = max(pt.col.w * pt.col.w + 0.08, dt * dt * 0.25);\n"
    "          lin += pt.col.rgb * (pwr * ph * win * win * visP / (softR2 + d2));\n"
    "        }\n"
    "      }\n"
    "      if (hasSpot) {\n"
    "        float3 spd = p - spotPos.xyz;\n"
    "        float spd2 = dot(spd, spd);\n"
    "        float spdist = sqrt(spd2);\n"
    "        float swin = saturate(1.0 - spdist / spotMaxD);\n"
    "        if (swin > 0.0) {\n"
    "          float3 spdir = spd / max(spdist, 1e-3);\n"
    "          float scos = dot(spdir, spotDir.xyz);\n"
    "          float scone = saturate((scos - spotDir.w) / max(spotCol.a - spotDir.w, 1e-4));\n"
    "          if (scone > 0.0005) {\n"
    "            scone = scone * scone * (3.0 - 2.0 * scone);\n"
    "            float sph = HGPhase(dot(rd, -spdir), 0.55) * 4.0 * 3.14159265;\n"
    "            float visS = 1.0;\n"
    "            if (spotS.x > 0.5 && spotS.w > 0.5) {\n"
    "              float4 spc = mul(float4(p, 1.0), spotVP);\n"
    "              if (spc.w > 0.0001) {\n"
    "                float2 suvS = float2(spc.x / spc.w * 0.5 + 0.5, 0.5 - spc.y / spc.w * 0.5);\n"
    "                if (all(suvS >= 0.0) && all(suvS <= 1.0)) {\n"
    "                  float texelS = 1.0 / max(spotS.y, 16.0);\n"
    "                  float occS = spotShadowTex.SampleLevel(smpPoint, suvS, 0);\n"
    "                  occS += spotShadowTex.SampleLevel(smpPoint, suvS + float2(texelS, 0.0), 0);\n"
    "                  occS += spotShadowTex.SampleLevel(smpPoint, suvS + float2(0.0, texelS), 0);\n"
    "                  occS += spotShadowTex.SampleLevel(smpPoint, suvS + float2(texelS, texelS), 0);\n"
    "                  occS *= 0.25;\n"
    "                  float biasS = 0.08 + 0.02 * spdist;\n"
    "                  float penS = 0.30 + 0.20 * spdist;\n"
    "                  visS = saturate((occS + biasS - spdist) / penS);\n"
    "                }\n"
    "              }\n"
    "            }\n"
    "            lin += spotCol.rgb * (spotPos.w * scone * sph * swin * swin * visS / max(spotFx.x + spd2, 0.0025));\n"
    "          }\n"
    "        }\n"
    "      }\n"
    "      acc += lin * (sigmaS * dens * trans * dt);\n"
    "    }\n"
    "    trans *= stepT;\n"
    "    if (trans < 0.02) break;\n"
    "  }\n"
    /* 结果加法并进 bloom L0，而合成是 (scene + L0 * bloom)。若直接写，雾的可见强度
       就被 bloom 权重绑死（gpu.grade 的第二个数），调雾必须跟着�?bloom —�?语言�?
       根本没法独立控制体积光。这里先�?1/bloom 预补偿，合成那一步再乘回去，
       雾的强度就只�?gpu.godray �?σs 决定。缩放系数由 heat.z 传入（该槽本 pass 不用）�?*/
    /* 地平线柔化：视线越接近水平（|rd.y|�?），整条路径越待在低空浓雾里，积分自然最厚；
       这在屏幕上是沿地平线的一圈亮�?亮带。按 |rd.y| 把这一带往下压一点，过渡才平�?
       |rd.y| > 0.09（约 5°）时完全不压，光柱主体不受影响�?*/
    "  float hz = saturate(abs(rd.y) * 11.0);\n"
    /* misc.z = 地平线柔化强度（0=不压�?=压到 0）�?*/
    "  float horizonFade = lerp(1.0 - misc.z, 1.0, hz);\n"
    /* alpha 通道保存真实 Beer-Lambert 透射率 trans，供合成 pass 物理衰减雾后景物 */
    "  return float4(acc * max(heat.z, 1.0) * horizonFade, trans);\n"
    "}\n"
    /* 体积雾深度感知双边空间平滑：消除半分辨率 march 抖动噪点，同时沿墙/灯管深度边缘保边 */
    "float4 PSGodBlur(FSOut i) : SV_TARGET {\n"
    "  float dc = depthTex.SampleLevel(smpPoint, i.uv, 0).r;\n"
    "  float2 t = post.xy * 1.35;\n"
    "  float3 sum = 0.0;\n"
    "  float wsum = 0.0;\n"
    "  [unroll] for (int oy = -1; oy <= 1; oy++) {\n"
    "    [unroll] for (int ox = -1; ox <= 1; ox++) {\n"
    "      float2 suv = saturate(i.uv + float2((float)ox, (float)oy) * t);\n"
    "      float d = depthTex.SampleLevel(smpPoint, suv, 0).r;\n"
    "      float sw = (ox == 0 && oy == 0) ? 4.0 : ((ox == 0 || oy == 0) ? 2.0 : 1.0);\n"
    "      float dw = exp(-abs(d - dc) * 500.0);\n"
    "      float w = sw * dw;\n"
    "      sum += tex0.SampleLevel(smp0, suv, 0).rgb * w;\n"
    "      wsum += w;\n"
    "    }\n"
    "  }\n"
    "  return float4(wsum > 1e-6 ? sum / wsum : tex0.SampleLevel(smp0, i.uv, 0).rgb, 1.0);\n"
    "}\n"
    /* 地板反射宽核可分离高斯预滤波：横向对称 11-tap，纵向朝屏幕下方（相机侧）偏置，
       贴近真实潮湿地面掠射拉丝，同时避免灯带反射光晕向上涂抹到灯带后方的墙脚被一刀切。 */
    "float4 PSMirrorBlur(FSOut i) : SV_TARGET {\n"
    "  static const float kW[6] = { 0.196, 0.175, 0.122, 0.066, 0.028, 0.011 };\n"
    "  float2 stepUv = fogParam.zw;\n"
    "  float3 sum = min(tex0.SampleLevel(smp0, i.uv, 0).rgb, 12.0) * kW[0];\n"
    "  if (stepUv.y > 0.0) {\n"
    "    float wsum = kW[0];\n"
    "    [unroll] for (int k = 1; k <= 5; k++) {\n"
    "      float2 oDown = float2(0.0, -stepUv.y * (float)k);\n" /* 读上方亮源 → 往下（相机侧）拖出倒影光晕 */
    "      float2 oUp   = float2(0.0,  stepUv.y * (float)k * 0.25);\n" /* 仅微弱向上，绝不越过灯带背后涂到墙脚 */
    "      sum += min(tex0.SampleLevel(smp0, saturate(i.uv + oDown), 0).rgb, 12.0) * (kW[k] * 1.45);\n"
    "      sum += min(tex0.SampleLevel(smp0, saturate(i.uv + oUp),   0).rgb, 12.0) * (kW[k] * 0.35);\n"
    "      wsum += kW[k] * 1.80;\n"
    "    }\n"
    "    return float4(sum / wsum, 1.0);\n"
    "  }\n"
    "  [unroll] for (int k = 1; k <= 5; k++) {\n"
    "    float2 o = stepUv * (float)k;\n"
    "    sum += (min(tex0.SampleLevel(smp0, saturate(i.uv + o), 0).rgb, 12.0)\n"
    "          + min(tex0.SampleLevel(smp0, saturate(i.uv - o), 0).rgb, 12.0)) * kW[k];\n"
    "  }\n"
    "  return float4(sum, 1.0);\n"
    "}\n"

    /* ---------------- 合成 ---------------- */
    /* ACES fitted（Stephen Hill �?RRT+ODT 拟合，含输入/输出矩阵）�?
       旧的 Narkowicz 单曲线只是亮度近似：高饱和红/蓝过曝时不向白偏移，
       灯板边缘会留「彩色硬边」。带矩阵的版本有正确的色相扭转与去饱和滚降�?
       注意 HLSL �?float3x3 构造是行主序，mul(M,v) �?M 的行点乘 v�?*/
    "static const float3x3 ACESIn = {\n"
    "  0.59719, 0.35458, 0.04823,\n"
    "  0.07600, 0.90834, 0.01566,\n"
    "  0.02840, 0.13383, 0.83777\n"
    "};\n"
    "static const float3x3 ACESOut = {\n"
    "   1.60475, -0.53108, -0.07367,\n"
    "  -0.10208,  1.10813, -0.00605,\n"
    "  -0.00327, -0.07276,  1.07602\n"
    "};\n"
    "float3 ACES(float3 x) {\n"
    "  float3 v = mul(ACESIn, x);\n"
    "  float3 a = v * (v + 0.0245786) - 0.000090537;\n"
    "  float3 b = v * (0.983729 * v + 0.4329510) + 0.238081;\n"
    "  return saturate(mul(ACESOut, a / b));\n"
    "}\n"
    /* AgX 电影色域映射（Troy Sobotka / Blender 4.0 拟合）：高饱和霓虹红/粉/青/紫在过曝滚降时保持色相不偏黄 */
    "static const float3x3 AgXIn = {\n"
    "  0.84247906, 0.07843360, 0.07922375,\n"
    "  0.04232824, 0.87846864, 0.07916613,\n"
    "  0.04237565, 0.07843360, 0.87914297\n"
    "};\n"
    "static const float3x3 AgXOut = {\n"
    "   1.19687900, -0.09802088, -0.09902974,\n"
    "  -0.05289685,  1.15190313, -0.09896118,\n"
    "  -0.05297163, -0.09804345,  1.15107367\n"
    "};\n"
    "float3 AgX(float3 x) {\n"
    "  float3 v = max(mul(AgXIn, max(x, 0.0)), 1e-6);\n"
    "  v = clamp((log2(v) + 12.47393) / 16.5, 0.0, 1.0);\n"
    "  float3 v2 = v * v;\n"
    "  float3 v4 = v2 * v2;\n"
    "  v = + 15.5 * v4 * v2 - 40.14 * v4 * v + 31.96 * v4 - 6.868 * v2 * v + 0.4298 * v2 + 0.1191 * v - 0.00232;\n"
    "  v = saturate(mul(AgXOut, v));\n"
    "  return pow(v, 2.2);\n"
    "}\n"
    "float Luma(float3 c) { return dot(c, float3(0.2126, 0.7152, 0.0722)); }\n"
    "float3 FetchRaw(float2 uv, bool cinemaOn) {\n"
    "  float3 c;\n"
    "  if (cinemaOn) {\n"
    /* 边缘微弱镜头色散：画面中心 0 偏移保持 100% 锐利，仅四角按径向距离轻度分离 R/B */
    "    float2 q = uv - 0.5;\n"
    "    float ca = dot(q, q) * 0.0026;\n"
    "    c.r = tex0.SampleLevel(smp0, saturate(uv + q * ca), 0).r;\n"
    "    c.g = tex0.SampleLevel(smp0, uv, 0).g;\n"
    "    c.b = tex0.SampleLevel(smp0, saturate(uv - q * ca), 0).b;\n"
    "  } else {\n"
    "    c = tex0.SampleLevel(smp0, uv, 0).rgb;\n"
    "  }\n"
    "  float3 b = (post.y > 0.0) ? shadowMap.SampleLevel(smp0, uv, 0).rgb : 0.0;\n"
    "  if (cinemaOn && post.y > 0.0) {\n"
    /* 宽银幕变形镜头水平拉丝光晕（Anamorphic Streak）+ 胶片红橙微晕（Halation） */
    "    float3 st = (shadowMap.SampleLevel(smp0, saturate(uv + float2(-0.016, 0.0)), 0).rgb\n"
    "               + shadowMap.SampleLevel(smp0, saturate(uv + float2( 0.016, 0.0)), 0).rgb) * 0.32\n"
    "              + (shadowMap.SampleLevel(smp0, saturate(uv + float2(-0.036, 0.0)), 0).rgb\n"
    "               + shadowMap.SampleLevel(smp0, saturate(uv + float2( 0.036, 0.0)), 0).rgb) * 0.16;\n"
    "    b += st * 0.22;\n"
    "    float bPeak = max(b.r, max(b.g, b.b));\n"
    "    b += float3(1.0, 0.28, 0.14) * (saturate(bPeak - 0.35) * 0.09);\n"
    "  }\n"
    "  if (godParam.x > 0.5) {\n"
    "    float fogT = saturate(fogShadowTex.SampleLevel(smp0, uv, 0).a);\n"
    "    c *= lerp(1.0, fogT, 0.85);\n"
    "  }\n"
    "  return c * post.x + b * post.y;\n"
    "}\n"
    "float3 Tonemap(float3 hdr) {\n"
    "  return (post.z > 0.5) ? ACES(hdr) : AgX(hdr);\n"
    "}\n"
    "float3 Fetch(float2 uv) {\n"
    "  return Tonemap(FetchRaw(uv, fogParam.z < 0.5));\n"
    "}\n"

    "float4 PSComposite(FSOut i) : SV_TARGET {\n"
    "  float2 uv = i.uv;\n"
    "  bool cinemaOn = (fogParam.z < 0.5);\n"
    "  if (heat.w > 0.0) {\n"
    "    float2 hd = uv - heat.xy;\n"
    "    float hr2 = dot(hd, hd);\n"
    "    float hf = exp(-hr2 / max(heat.z * heat.z, 1e-5)) * heat.w;\n"
    "    float ht = heatAnim.x;\n"
    "    float2 hn = float2(sin(uv.y * 58.0 + ht * 9.0) * 0.6 + sin(uv.y * 101.0 - ht * 13.0) * 0.4,\n"
    "                       sin(uv.x * 43.0 + ht * 7.0) * 0.5);\n"
    "    uv += hn * hf * 0.0035;\n"
    "  }\n"
    "  float2 t = misc.xy;\n"
    "  float3 c   = Fetch(uv);\n"
    "  float3 cNW = Fetch(uv + float2(-t.x, -t.y));\n"
    "  float3 cNE = Fetch(uv + float2( t.x, -t.y));\n"
    "  float3 cSW = Fetch(uv + float2(-t.x,  t.y));\n"
    "  float3 cSE = Fetch(uv + float2( t.x,  t.y));\n"
    "  float lM  = sqrt(max(Luma(c),   0.0));\n"
    "  float lNW = sqrt(max(Luma(cNW), 0.0));\n"
    "  float lNE = sqrt(max(Luma(cNE), 0.0));\n"
    "  float lSW = sqrt(max(Luma(cSW), 0.0));\n"
    "  float lSE = sqrt(max(Luma(cSE), 0.0));\n"
    "  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));\n"
    "  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));\n"
    "  float contrast = lMax - lMin;\n"
    /* FXAA 3.11 沿边缘切线方向抗锯齿：只平滑锯齿阶梯，不跨边糊化表面细节 */
    "  if (contrast > max(0.055, lMax * 0.125)) {\n"
    "    float2 dir;\n"
    "    dir.x = -((lNW + lNE) - (lSW + lSE));\n"
    "    dir.y =  ((lNW + lSW) - (lNE + lSE));\n"
    "    float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 1.0 / 128.0);\n"
    "    float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);\n"
    "    dir = clamp(dir * rcpDirMin, float2(-6.0, -6.0), float2(6.0, 6.0)) * t;\n"
    "    float3 rgbA = 0.5 * (Fetch(uv + dir * (1.0 / 3.0 - 0.5)) + Fetch(uv + dir * (2.0 / 3.0 - 0.5)));\n"
    "    float3 rgbB = rgbA * 0.5 + 0.25 * (Fetch(uv + dir * -0.5) + Fetch(uv + dir * 0.5));\n"
    "    float lB = sqrt(max(Luma(rgbB), 0.0));\n"
    "    c = (lB < lMin || lB > lMax) ? rgbA : rgbB;\n"
    "  } else if (contrast > 0.012) {\n"
    /* 仅在低中对比度纹理区轻度提锐，避免高对比边缘锯齿回弹 */
    "    float3 avg4 = (cNW + cNE + cSW + cSE) * 0.25;\n"
    "    c = max(c + (c - avg4) * 0.25, 0.0);\n"
    "  }\n"
    /* 克制的浅景深柔焦（DoF）：中景焦点完全锐利，极近前景与远处深雾略微柔焦增强 35mm 镜头纵深 */
    "  if (cinemaOn) {\n"
    "    float d = depthTex.SampleLevel(smpPoint, uv, 0).r;\n"
    "    if (d > 0.001 && d < 0.9999) {\n"
    "      float2 ndc = float2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);\n"
    "      float4 wp4 = mul(float4(ndc, d, 1.0), invViewProj);\n"
    "      float camD = length(wp4.xyz / max(wp4.w, 1e-4) - eye.xyz);\n"
    "      float coc = saturate((abs(camD - 5.5) - 2.8) / 8.0) * 1.45;\n"
    "      if (coc > 0.08) {\n"
    "        float2 r = t * coc;\n"
    "        float3 dofC = (Fetch(uv + float2(-r.x, -r.y)) + Fetch(uv + float2(r.x, -r.y))\n"
    "                     + Fetch(uv + float2(-r.x,  r.y)) + Fetch(uv + float2(r.x,  r.y))) * 0.25;\n"
    "        c = lerp(c, dofC, saturate(coc * 0.45));\n"
    "      }\n"
    "    }\n"
    /* 电影暗部冷暖分离调色 + 暗部压实（冷青蓝深影 + 干净对比度） */
    "    float lum = Luma(c);\n"
    "    float3 grade = lerp(float3(0.94, 0.98, 1.06), float3(1.03, 1.00, 0.97), smoothstep(0.02, 0.45, lum));\n"
    "    c *= grade;\n"
    "    c = pow(max(c, 0.0), 1.04);\n"
    "  }\n"
    "  float2 q = uv - 0.5;\n"
    "  c *= 1.0 - dot(q, q) * 0.56;\n"
    "  c = LinToSRGB(c);\n"
    "  float2 px = uv / t;\n"
    "  float bn = Bayer8Rot(px);\n"
    "  if (cinemaOn) {\n"
    /* 35mm 亮度加权有机胶片颗粒（暗部/中间调细腻银盐质感，亮部自动衰减） */
    "    float gr = IGN(px + frac(heatAnim.x * 17.3) * 137.0) - 0.5;\n"
    "    float lS = Luma(c);\n"
    "    float gW = (1.0 - smoothstep(0.12, 0.85, lS)) * 0.024;\n"
    "    c += gr * gW;\n"
    "  }\n"
    "  c += (bn - 0.5) * (post.w / 255.0);\n"
    "  return float4(saturate(c), 1.0);\n"
    "}\n";

/* ---------------------------------------------------------------- 工具 */

static int sl_gpu_fail(const char *what)
{
  printf("[gpu] %s failed\n", what);
  fflush(stdout);
  return 0;
}

static void sl_gpu_mat4_mul(float *out, const float *a, const float *b)
{
  for (int r = 0; r < 4; r++)
    for (int c = 0; c < 4; c++) {
      float s = 0;
      for (int k = 0; k < 4; k++)
        s += a[r * 4 + k] * b[k * 4 + c];
      out[r * 4 + c] = s;
    }
}

/* 行主�?+ 行向量（HLSL `mul(rowVector, matrix)`）：
 * 3x3 部分的行�?right/up/forward，平移在**�?4 �?*�?
 * 写成�?4 列会�?clip.w 丢掉 `-dot(eye, fwd)`，所有顶点都被判到相机背后�?*/
static void sl_gpu_look_at(float *m, float ex, float ey, float ez, float ax, float ay, float az)
{
  float fx = ax - ex, fy = ay - ey, fz = az - ez;
  float fl = sqrtf(fx * fx + fy * fy + fz * fz);
  if (fl < 1e-6f) { fl = 1.0f; fz = 1.0f; }
  fx /= fl; fy /= fl; fz /= fl;
  float rx = fz, ry = 0.0f, rz = -fx;
  float rl = sqrtf(rx * rx + rz * rz);
  if (rl < 1e-6f) { rx = 1.0f; rz = 0.0f; rl = 1.0f; }
  rx /= rl; rz /= rl;
  float ux = fy * rz - fz * ry;
  float uy = fz * rx - fx * rz;
  float uz = fx * ry - fy * rx;
  /* 行向量约定（`mul(p, M)`，见 HLSL 里的 row_major）要求基向量**按列**存放�?
   * u[c] = dot(p, �?c �?。所�?right/up/forward 要竖着写，
   * 写成横排会让 viewY 串到 fwd.z 上（地面被压成一条线，看起来�?�?）�?*/
  m[0] = rx; m[1] = ux; m[2] = fx; m[3] = 0.0f;
  m[4] = ry; m[5] = uy; m[6] = fy; m[7] = 0.0f;
  m[8] = rz; m[9] = uz; m[10] = fz; m[11] = 0.0f;
  m[12] = -(rx * ex + ry * ey + rz * ez);
  m[13] = -(ux * ex + uy * ey + uz * ez);
  m[14] = -(fx * ex + fy * ey + fz * ez);
  m[15] = 1.0f;
}

/* 行主�?+ HLSL �?mul(rowVector, matrix)：w 分量落在 m[11]�?
 * 透视除法�?1/z 项落�?m[14]。写成列主序会把三角形全推到裁剪空间外�?*/
static void sl_gpu_persp(float *m, float fovDeg, float aspect, float zn, float zf)
{
  float f = 1.0f / tanf(fovDeg * 3.14159265f / 360.0f);
  memset(m, 0, sizeof(float) * 16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = zf / (zf - zn);
  m[11] = 1.0f;
  m[14] = -zn * zf / (zf - zn);
}

/* 正交投影（阴影光锥）。同上是行主�?+ 行向量：z 映射�?[0,1]�?*/
static void sl_gpu_ortho(float *m, float halfExtent, float zn, float zf)
{
  memset(m, 0, sizeof(float) * 16);
  m[0] = 1.0f / halfExtent;
  m[5] = 1.0f / halfExtent;
  m[10] = 1.0f / (zf - zn);
  m[12] = 0.0f;
  m[13] = 0.0f;
  m[14] = -zn / (zf - zn);
  m[15] = 1.0f;
}

/* 4x4 求逆（余子式展开）。天�?pass 要用它把屏幕像素反投影成世界射线�?
 * �?列约定不影响这个公式 —�?它算的就是下标矩阵的逆�?*/
static int sl_gpu_mat4_inv(float *out, const float *m)
{
  float a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  float a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  float a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  float a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
  float b00 = a00 * a11 - a01 * a10;
  float b01 = a00 * a12 - a02 * a10;
  float b02 = a00 * a13 - a03 * a10;
  float b03 = a01 * a12 - a02 * a11;
  float b04 = a01 * a13 - a03 * a11;
  float b05 = a02 * a13 - a03 * a12;
  float b06 = a20 * a31 - a21 * a30;
  float b07 = a20 * a32 - a22 * a30;
  float b08 = a20 * a33 - a23 * a30;
  float b09 = a21 * a32 - a22 * a31;
  float b10 = a21 * a33 - a23 * a31;
  float b11 = a22 * a33 - a23 * a32;
  float det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (fabsf(det) < 1e-12f)
    return 0;
  det = 1.0f / det;
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return 1;
}

static void sl_gpu_trace(const char *msg);

static void sl_gpu_wait_fence(UINT64 val)
{
  if (val == 0 || !g.fence)
    return;
  if (ID3D12Fence_GetCompletedValue(g.fence) < val) {
    ID3D12Fence_SetEventOnCompletion(g.fence, val, g.fenceEv);
    WaitForSingleObject(g.fenceEv, INFINITE);
  }
}

static void sl_gpu_wait(void)
{
  sl_gpu_trace("wait:enter");
  g.fenceVal++;
  ID3D12CommandQueue_Signal(g.queue, g.fence, g.fenceVal);
  sl_gpu_wait_fence(g.fenceVal);
}

/* ---------------------------------------------------------------- 纹理 */

/* 极简 BMP 读取�?4/32bpp，BI_RGB）。返�?RGBA8 像素，失败返�?NULL�?*/
static unsigned char *sl_gpu_load_bmp(const char *path, int *outW, int *outH)
{
  FILE *f = fopen(path, "rb");
  unsigned char *data = NULL;
  long sz;
  if (!f)
    return NULL;
  fseek(f, 0, SEEK_END);
  sz = ftell(f);
  fseek(f, 0, SEEK_SET);
  if (sz <= 54) { fclose(f); return NULL; }
  data = (unsigned char *)malloc((size_t)sz);
  if (!data) { fclose(f); return NULL; }
  if (fread(data, 1, (size_t)sz, f) != (size_t)sz) { free(data); fclose(f); return NULL; }
  fclose(f);

  if (data[0] != 'B' || data[1] != 'M') { free(data); return NULL; }
  {
    unsigned int off = *(unsigned int *)(data + 10);
    int w = *(int *)(data + 18);
    int h = *(int *)(data + 22);
    int bpp = *(unsigned short *)(data + 28);
    int flip = h > 0;
    int aw = w < 0 ? -w : w;
    int ah = h < 0 ? -h : h;
    int rowBytes = ((aw * bpp + 31) / 32) * 4;
    unsigned char *out;
    if (bpp != 24 && bpp != 32) { free(data); return NULL; }
    if (aw <= 0 || ah <= 0 || aw > 4096 || ah > 4096) { free(data); return NULL; }
    out = (unsigned char *)malloc((size_t)aw * (size_t)ah * 4);
    if (!out) { free(data); return NULL; }
    for (int y = 0; y < ah; y++) {
      int srcY = flip ? (ah - 1 - y) : y;
      const unsigned char *srow = data + off + (size_t)srcY * (size_t)rowBytes;
      unsigned char *drow = out + (size_t)y * (size_t)aw * 4;
      for (int x = 0; x < aw; x++) {
        const unsigned char *s = srow + (size_t)x * (bpp / 8);
        drow[x * 4 + 0] = s[2];
        drow[x * 4 + 1] = s[1];
        drow[x * 4 + 2] = s[0];
        drow[x * 4 + 3] = (bpp == 32) ? s[3] : 255;
      }
    }
    free(data);
    *outW = aw;
    *outH = ah;
    return out;
  }
}

/* 程序化纹理：kind 0=棋盘 1=噪点 2=网格 3=渐变 */
/* 精确 sRGB→linear（标量）。定�?ABI 的顶点色�?sRGB 编码，所有送进 CUDA
 * kernel 或线性光照计算的颜色都必须走这条，pow(x,2.2) 在暗部误差可大到 20%�?*/
static float sl_srgb2lin(float c)
{
  if (c < 0.0f) c = 0.0f;
  if (c > 1.0f) c = 1.0f;
  return c <= 0.04045f ? c / 12.92f : powf((c + 0.055f) / 1.055f, 2.4f);
}

static float g_srgbLut[256];
static void sl_srgb_lut_init(void)
{
  for (int i = 0; i < 256; i++)
    g_srgbLut[i] = sl_srgb2lin((float)i * (1.0f / 255.0f));
}
static inline float sl_srgb2lin_u8(unsigned int v)
{
  return g_srgbLut[v & 0xFFu];
}

static unsigned char *sl_gpu_proc_tex(int kind, int w, int h)
{
  unsigned char *p = (unsigned char *)malloc((size_t)w * (size_t)h * 4);
  unsigned int seed = 0x9E3779B9u;
  if (!p)
    return NULL;
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      int i = (y * w + x) * 4;
      unsigned char r, gg, b, a = 255;
      int cell = ((x >> 4) + (y >> 4)) & 1;
      if (kind == 0) {
        r = gg = b = cell ? 214 : 150;
      } else if (kind == 1) {
        seed = seed * 1664525u + 1013904223u;
        r = gg = b = (unsigned char)(140 + ((seed >> 16) & 63));
      } else if (kind == 2) {
        int line = ((x & 15) < 1) || ((y & 15) < 1);
        r = gg = b = line ? 226 : 120;
      } else if (kind == 3) {
        r = (unsigned char)(90 + (x * 120) / (w > 1 ? w - 1 : 1));
        gg = (unsigned char)(110 + (y * 90) / (h > 1 ? h - 1 : 1));
        b = 170;
      } else {
        /* :4 纯白 —�?HUD、自发光面板用它才不会带上图�?*/
        r = gg = b = 255;
      }
      p[i + 0] = r;
      p[i + 1] = gg;
      p[i + 2] = b;
      p[i + 3] = a;
    }
  }
  return p;
}

/* 盒式降采样一级。用比例映射而非固定 2x2，非 2 次幂尺寸也不会错位�?*/
static void sl_gpu_box_down(const unsigned char *src, int sw, int sh, unsigned char *dst, int dw,
                            int dh)
{
  for (int y = 0; y < dh; y++) {
    int y0 = (y * sh) / dh, y1 = ((y + 1) * sh) / dh;
    if (y1 <= y0) y1 = y0 + 1;
    if (y1 > sh) y1 = sh;
    for (int x = 0; x < dw; x++) {
      int x0 = (x * sw) / dw, x1 = ((x + 1) * sw) / dw;
      int r = 0, g = 0, b = 0, a = 0, n = 0;
      if (x1 <= x0) x1 = x0 + 1;
      if (x1 > sw) x1 = sw;
      for (int yy = y0; yy < y1; yy++) {
        const unsigned char *row = src + ((size_t)yy * (size_t)sw + (size_t)x0) * 4;
        for (int xx = x0; xx < x1; xx++) {
          r += row[0];
          g += row[1];
          b += row[2];
          a += row[3];
          row += 4;
          n++;
        }
      }
      if (n < 1) n = 1;
      int o = (y * dw + x) * 4;
      dst[o + 0] = (unsigned char)(r / n);
      dst[o + 1] = (unsigned char)(g / n);
      dst[o + 2] = (unsigned char)(b / n);
      dst[o + 3] = (unsigned char)(a / n);
    }
  }
}

static int sl_gpu_make_srv(int slot, const unsigned char *rgba, int w, int h)
{
  D3D12_RESOURCE_DESC td = {0};
  D3D12_HEAP_PROPERTIES hp = {0};
  D3D12_PLACED_SUBRESOURCE_FOOTPRINT fps[SL_GPU_MAX_MIP];
  UINT rowsArr[SL_GPU_MAX_MIP];
  UINT64 rowArr[SL_GPU_MAX_MIP];
  unsigned char *levels[SL_GPU_MAX_MIP];
  int lw[SL_GPU_MAX_MIP], lh[SL_GPU_MAX_MIP];
  UINT64 total = 0;
  UINT mipCount = 1;
  D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};

  if (slot < 0 || slot >= SL_GPU_MAX_TEX)
    return 0;

  /* 旧槽位可能已经绑过纹理，先释放，避免重复 gpu.tex 泄漏 */
  if (g.texRes[slot]) {
    ID3D12Resource_Release(g.texRes[slot]);
    g.texRes[slot] = NULL;
  }
  if (g.texUpload[slot]) {
    ID3D12Resource_Release(g.texUpload[slot]);
    g.texUpload[slot] = NULL;
  }

  /* 完整 mip 链：地面按世界坐标平铺上百次，只�?1 �?mip 时远处一个像�?
     覆盖几十个纹素，只能点采�?�?摩尔�?+ 噪点。这�?像素�?的一半来源�?*/
  {
    int mw = w, mh = h;
    while ((mw > 1 || mh > 1) && mipCount < SL_GPU_MAX_MIP) {
      mw = mw > 1 ? mw / 2 : 1;
      mh = mh > 1 ? mh / 2 : 1;
      mipCount++;
    }
  }

  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = (UINT64)w;
  td.Height = (UINT)h;
  td.DepthOrArraySize = 1;
  td.MipLevels = (UINT16)mipCount;
  td.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
  td.SampleDesc.Count = 1;
  td.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;

  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                 D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                 &IID_ID3D12Resource, (void **)&g.texRes[slot])))
    return sl_gpu_fail("CreateTexture");

  ID3D12Device_GetCopyableFootprints(g.dev, &td, 0, mipCount, 0, fps, rowsArr, rowArr, &total);

  {
    D3D12_RESOURCE_DESC bd = {0};
    D3D12_HEAP_PROPERTIES bh = {0};
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = total;
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    bd.SampleDesc.Count = 1;
    bh.Type = D3D12_HEAP_TYPE_UPLOAD;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &bh, D3D12_HEAP_FLAG_NONE, &bd,
                                                    D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                    &IID_ID3D12Resource,
                                                    (void **)&g.texUpload[slot])))
      return sl_gpu_fail("CreateUploadTex");
  }

  /* �?0 级直接用输入，其余逐级盒式降采�?*/
  levels[0] = (unsigned char *)rgba;
  lw[0] = w;
  lh[0] = h;
  for (UINT m = 1; m < mipCount; m++) {
    lw[m] = lw[m - 1] > 1 ? lw[m - 1] / 2 : 1;
    lh[m] = lh[m - 1] > 1 ? lh[m - 1] / 2 : 1;
    levels[m] = (unsigned char *)malloc((size_t)lw[m] * (size_t)lh[m] * 4);
    if (!levels[m]) {
      for (UINT k = 1; k < m; k++)
        free(levels[k]);
      return sl_gpu_fail("MipAlloc");
    }
    sl_gpu_box_down(levels[m - 1], lw[m - 1], lh[m - 1], levels[m], lw[m], lh[m]);
  }

  {
    unsigned char *mp = NULL;
    D3D12_RANGE rr = {0, 0};
    ID3D12Resource_Map(g.texUpload[slot], 0, &rr, (void **)&mp);
    for (UINT m = 0; m < mipCount; m++) {
      UINT pitch = fps[m].Footprint.RowPitch;
      unsigned char *dstp = mp + fps[m].Offset;
      for (int y = 0; y < lh[m]; y++)
        memcpy(dstp + (size_t)y * pitch, levels[m] + (size_t)y * (size_t)lw[m] * 4,
               (size_t)lw[m] * 4);
    }
    ID3D12Resource_Unmap(g.texUpload[slot], 0, NULL);
  }

  {
    int cur = g.idx;
    D3D12_TEXTURE_COPY_LOCATION dst = {0}, src = {0};
    D3D12_RESOURCE_BARRIER b = {0};
    ID3D12CommandAllocator_Reset(g.alloc[cur]);
    ID3D12GraphicsCommandList_Reset(g.list, g.alloc[cur], NULL);
    dst.pResource = g.texRes[slot];
    dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    src.pResource = g.texUpload[slot];
    src.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    for (UINT m = 0; m < mipCount; m++) {
      dst.SubresourceIndex = m;
      src.PlacedFootprint = fps[m];
      ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
    }
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = g.texRes[slot];
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    ID3D12GraphicsCommandList_ResourceBarrier(g.list, 1, &b);
    ID3D12GraphicsCommandList_Close(g.list);
    ID3D12CommandQueue_ExecuteCommandLists(g.queue, 1, (ID3D12CommandList **)&g.list);
    sl_gpu_wait();
  }

  for (UINT m = 1; m < mipCount; m++)
    free(levels[m]);

  sv.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture2D.MipLevels = mipCount;
  ID3D12Device_CreateShaderResourceView(g.dev, g.texRes[slot], &sv, g.srvCpu[slot]);
  if (slot + 1 > g.texCount)
    g.texCount = slot + 1;

  /* 自动合成配套切线空间法线(.rgb) + 微粗糙度(.a) 贴图，绑到 SRV 26 + slot（t12） */
  {
    unsigned char *nrm0 = (unsigned char *)malloc((size_t)w * (size_t)h * 4);
    if (nrm0) {
      if (slot == 0) {
        for (int k = 0; k < w * h; k++) {
          nrm0[k * 4 + 0] = 128;
          nrm0[k * 4 + 1] = 128;
          nrm0[k * 4 + 2] = 255;
          nrm0[k * 4 + 3] = 128;
        }
      } else {
        /* 由亮度高度场用 Sobel 3x3 算切线法线，同时计算局部微孔洞/粗糙度调制存入 alpha */
        const float str = 2.6f;
        for (int y = 0; y < h; y++) {
          int ym = (y + h - 1) % h, yp = (y + 1) % h;
          for (int x = 0; x < w; x++) {
            int xm = (x + w - 1) % w, xp = (x + 1) % w;
            #define SL_LUM(xx, yy) (0.299f * rgba[((size_t)(yy)*w + (xx))*4 + 0] + \
                                    0.587f * rgba[((size_t)(yy)*w + (xx))*4 + 1] + \
                                    0.114f * rgba[((size_t)(yy)*w + (xx))*4 + 2]) * (1.0f / 255.0f)
            float tl = SL_LUM(xm, ym), tc = SL_LUM(x, ym), tr = SL_LUM(xp, ym);
            float ml = SL_LUM(xm, y),  mc = SL_LUM(x, y),  mr = SL_LUM(xp, y);
            float bl = SL_LUM(xm, yp), bc = SL_LUM(x, yp), br = SL_LUM(xp, yp);
            #undef SL_LUM
            float gx = (tr + 2.0f * mr + br) - (tl + 2.0f * ml + bl);
            float gy = (bl + 2.0f * bc + br) - (tl + 2.0f * tc + tr);
            float nx = -gx * str, ny = -gy * str, nz = 1.0f;
            float inv = 1.0f / sqrtf(nx * nx + ny * ny + nz * nz);
            float avg = (tl + tc + tr + ml + mr + bl + bc + br) * 0.125f;
            /* 凹坑（低于周围）微粗糙度略降便于积水，凸起略增粗糙度 */
            float cav = 0.5f + (mc - avg) * 2.2f;
            int o = (y * w + x) * 4;
            int r8 = (int)((nx * inv * 0.5f + 0.5f) * 255.0f + 0.5f);
            int g8 = (int)((ny * inv * 0.5f + 0.5f) * 255.0f + 0.5f);
            int b8 = (int)((nz * inv * 0.5f + 0.5f) * 255.0f + 0.5f);
            int a8 = (int)(cav * 255.0f + 0.5f);
            nrm0[o + 0] = (unsigned char)(r8 < 0 ? 0 : (r8 > 255 ? 255 : r8));
            nrm0[o + 1] = (unsigned char)(g8 < 0 ? 0 : (g8 > 255 ? 255 : g8));
            nrm0[o + 2] = (unsigned char)(b8 < 0 ? 0 : (b8 > 255 ? 255 : b8));
            nrm0[o + 3] = (unsigned char)(a8 < 0 ? 0 : (a8 > 255 ? 255 : a8));
          }
        }
      }
      if (g.texNrm[slot]) { ID3D12Resource_Release(g.texNrm[slot]); g.texNrm[slot] = NULL; }
      if (g.texNrmUp[slot]) { ID3D12Resource_Release(g.texNrmUp[slot]); g.texNrmUp[slot] = NULL; }
      if (SUCCEEDED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                         D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                         &IID_ID3D12Resource, (void **)&g.texNrm[slot]))) {
        D3D12_RESOURCE_DESC bd = {0};
        D3D12_HEAP_PROPERTIES bh = {0};
        bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
        bd.Width = total; bd.Height = 1; bd.DepthOrArraySize = 1; bd.MipLevels = 1;
        bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR; bd.SampleDesc.Count = 1;
        bh.Type = D3D12_HEAP_TYPE_UPLOAD;
        if (SUCCEEDED(ID3D12Device_CreateCommittedResource(g.dev, &bh, D3D12_HEAP_FLAG_NONE, &bd,
                                                           D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                           &IID_ID3D12Resource, (void **)&g.texNrmUp[slot]))) {
          unsigned char *mp = NULL;
          D3D12_RANGE rr = {0, 0};
          levels[0] = nrm0;
          for (UINT m = 1; m < mipCount; m++) {
            levels[m] = (unsigned char *)malloc((size_t)lw[m] * (size_t)lh[m] * 4);
            if (levels[m])
              sl_gpu_box_down(levels[m - 1], lw[m - 1], lh[m - 1], levels[m], lw[m], lh[m]);
          }
          ID3D12Resource_Map(g.texNrmUp[slot], 0, &rr, (void **)&mp);
          for (UINT m = 0; m < mipCount; m++) {
            if (!levels[m]) continue;
            UINT pitch = fps[m].Footprint.RowPitch;
            unsigned char *dstp = mp + fps[m].Offset;
            for (int y = 0; y < lh[m]; y++)
              memcpy(dstp + (size_t)y * pitch, levels[m] + (size_t)y * (size_t)lw[m] * 4,
                     (size_t)lw[m] * 4);
          }
          ID3D12Resource_Unmap(g.texNrmUp[slot], 0, NULL);
          {
            int cur = g.idx;
            D3D12_TEXTURE_COPY_LOCATION dst = {0}, src = {0};
            D3D12_RESOURCE_BARRIER b = {0};
            ID3D12CommandAllocator_Reset(g.alloc[cur]);
            ID3D12GraphicsCommandList_Reset(g.list, g.alloc[cur], NULL);
            dst.pResource = g.texNrm[slot];
            dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
            src.pResource = g.texNrmUp[slot];
            src.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
            for (UINT m = 0; m < mipCount; m++) {
              dst.SubresourceIndex = m;
              src.PlacedFootprint = fps[m];
              ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
            }
            b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
            b.Transition.pResource = g.texNrm[slot];
            b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
            b.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
            b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
            ID3D12GraphicsCommandList_ResourceBarrier(g.list, 1, &b);
            ID3D12GraphicsCommandList_Close(g.list);
            ID3D12CommandQueue_ExecuteCommandLists(g.queue, 1, (ID3D12CommandList **)&g.list);
            sl_gpu_wait();
          }
          for (UINT m = 1; m < mipCount; m++)
            free(levels[m]);
          ID3D12Device_CreateShaderResourceView(g.dev, g.texNrm[slot], &sv, g.srvCpu[26 + slot]);
        }
      }
      free(nrm0);
    }
  }
  return 1;
}

/* ---------------------------------------------------------------- 交换�?*/

static void sl_gpu_release_targets(void)
{
  for (int i = 0; i < SL_GPU_FRAMES; i++) {
    if (g.rt[i]) { ID3D12Resource_Release(g.rt[i]); g.rt[i] = NULL; }
  }
  if (g.depth) {
    ID3D12Resource_Release(g.depth);
    g.depth = NULL;
  }
  if (g.sceneMs) {
    ID3D12Resource_Release(g.sceneMs);
    g.sceneMs = NULL;
  }
  if (g.scene) {
    ID3D12Resource_Release(g.scene);
    g.scene = NULL;
  }
  for (int i = 0; i < SL_GPU_BLOOM_LEVELS; i++) {
    if (g.bloom[i]) { ID3D12Resource_Release(g.bloom[i]); g.bloom[i] = NULL; }
  }
  if (g.fogTex) { ID3D12Resource_Release(g.fogTex); g.fogTex = NULL; }
  if (g.fogRtvHeap) { ID3D12DescriptorHeap_Release(g.fogRtvHeap); g.fogRtvHeap = NULL; }
  if (g.aoDepth) { ID3D12Resource_Release(g.aoDepth); g.aoDepth = NULL; }
  if (g.aoTex) { ID3D12Resource_Release(g.aoTex); g.aoTex = NULL; }
  if (g.aoTemp) { ID3D12Resource_Release(g.aoTemp); g.aoTemp = NULL; }
  if (g.aoRtvHeap) { ID3D12DescriptorHeap_Release(g.aoRtvHeap); g.aoRtvHeap = NULL; }
  g.aoReady = 0;
  /* 平面反射靶：颜色 + 深度 + 两层描述符堆，随分辨率重�?*/
  if (g.mirror) { ID3D12Resource_Release(g.mirror); g.mirror = NULL; }
  if (g.mirrorMs) { ID3D12Resource_Release(g.mirrorMs); g.mirrorMs = NULL; }
  if (g.mirrorTmp) { ID3D12Resource_Release(g.mirrorTmp); g.mirrorTmp = NULL; }
  if (g.mirrorTmp2) { ID3D12Resource_Release(g.mirrorTmp2); g.mirrorTmp2 = NULL; }
  if (g.mirrorDepth) { ID3D12Resource_Release(g.mirrorDepth); g.mirrorDepth = NULL; }
  if (g.mirrorRtvHeap) { ID3D12DescriptorHeap_Release(g.mirrorRtvHeap); g.mirrorRtvHeap = NULL; }
  if (g.mirrorDsvHeap) { ID3D12DescriptorHeap_Release(g.mirrorDsvHeap); g.mirrorDsvHeap = NULL; }
  if (g.aoRb) { ID3D12Resource_Release(g.aoRb); g.aoRb = NULL; }
  if (g.aoUp) {
    if (g.aoUpMap) { ID3D12Resource_Unmap(g.aoUp, 0, NULL); g.aoUpMap = NULL; }
    ID3D12Resource_Release(g.aoUp);
    g.aoUp = NULL;
  }
  /* LM/EM 烘焙贴图与上传堆也随靶重建：create_lm/create_em 每次 res() 都会
     重新创建，不释放旧的就是每改一次分辨率漏一份显�?+ 主机缓冲�?
     lmTris/emTris/radRecv 等纯主机三角缓冲例外——create_* 只在指针为空�?
     分配，跨 res() 复用，不能在这里 free�?*/
  if (g.lmTex) { ID3D12Resource_Release(g.lmTex); g.lmTex = NULL; }
  if (g.lmUp) {
    if (g.lmUpMap) { ID3D12Resource_Unmap(g.lmUp, 0, NULL); g.lmUpMap = NULL; }
    ID3D12Resource_Release(g.lmUp);
    g.lmUp = NULL;
  }
  if (g.emTex) { ID3D12Resource_Release(g.emTex); g.emTex = NULL; }
  if (g.emUp) {
    if (g.emUpMap) { ID3D12Resource_Unmap(g.emUp, 0, NULL); g.emUpMap = NULL; }
    ID3D12Resource_Release(g.emUp);
    g.emUp = NULL;
  }
  free(g.lmHost); g.lmHost = NULL;
  free(g.lmHalf); g.lmHalf = NULL;
  free(g.emHost); g.emHost = NULL;
  free(g.emHostH); g.emHostH = NULL;
  free(g.emHalf); g.emHalf = NULL;
  /* 贴图没了，烘焙标记必须复位，否则下一�?shader 还按"已烘�?采样�?SRV�?*/
  g.lmBaked = 0;
  g.emBaked = 0;
}

/* 建一�?2D 纹理并返回资源；SRV/RTV 由调用方按堆位创建�?*/
static int sl_gpu_tex2d_n(ID3D12Resource **out, UINT w, UINT h, DXGI_FORMAT fmt,
                          D3D12_RESOURCE_FLAGS flags, D3D12_RESOURCE_STATES init, UINT samples)
{
  D3D12_RESOURCE_DESC td = {0};
  D3D12_HEAP_PROPERTIES hp = {0};
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  if (samples < 1) samples = 1;
  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = w;
  td.Height = h;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = fmt;
  td.SampleDesc.Count = samples;
  td.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
  td.Flags = flags;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td, init, NULL,
                                                 &IID_ID3D12Resource, (void **)out)))
    return sl_gpu_fail("CreateTexture2D");
  return 1;
}

static int sl_gpu_tex2d(ID3D12Resource **out, UINT w, UINT h, DXGI_FORMAT fmt,
                        D3D12_RESOURCE_FLAGS flags, D3D12_RESOURCE_STATES init)
{
  return sl_gpu_tex2d_n(out, w, h, fmt, flags, init, 1);
}

/* 带优化清屏值的渲染靶。用�?MSAA 场景靶：即便某一帧的解析在边缘有遗漏�?
   读到的也是清屏色而不是显存里的随机内容（曾观察到一次偶发白块，29 次未复现）�?*/
static int sl_gpu_tex2d_clear(ID3D12Resource **out, UINT w, UINT h, DXGI_FORMAT fmt, UINT samples,
                              float cr, float cg, float cb)
{
  D3D12_RESOURCE_DESC td = {0};
  D3D12_HEAP_PROPERTIES hp = {0};
  D3D12_CLEAR_VALUE cv = {0};
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = w;
  td.Height = h;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = fmt;
  td.SampleDesc.Count = samples < 1 ? 1 : samples;
  td.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
  cv.Format = fmt;
  cv.Color[0] = cr;
  cv.Color[1] = cg;
  cv.Color[2] = cb;
  cv.Color[3] = 1.0f;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                 D3D12_RESOURCE_STATE_RENDER_TARGET, &cv,
                                                 &IID_ID3D12Resource, (void **)out)))
    return sl_gpu_fail("CreateTexture2D(clear)");
  return 1;
}

/* 查设备是否支持某格式�?N 重采样。FL11_0 �?R16G16B16A16_FLOAT �?D32_FLOAT
 * �?4x 是必选，但仍按实际查询降�?—�?免得在虚拟显�?软件适配器上直接崩�?*/
static int sl_gpu_msaa_ok(DXGI_FORMAT fmt, UINT samples)
{
  D3D12_FEATURE_DATA_MULTISAMPLE_QUALITY_LEVELS mq = {0};
  if (samples < 2)
    return 0;
  mq.Format = fmt;
  mq.SampleCount = samples;
  mq.Flags = D3D12_MULTISAMPLE_QUALITY_LEVELS_FLAG_NONE;
  if (FAILED(ID3D12Device_CheckFeatureSupport(g.dev, D3D12_FEATURE_MULTISAMPLE_QUALITY_LEVELS, &mq,
                                              sizeof(mq))))
    return 0;
  return mq.NumQualityLevels > 0;
}

static void sl_gpu_srv_rtv_for(ID3D12Resource *res, DXGI_FORMAT fmt, D3D12_CPU_DESCRIPTOR_HANDLE rtv,
                               D3D12_CPU_DESCRIPTOR_HANDLE srv)
{
  D3D12_RENDER_TARGET_VIEW_DESC rv = {0};
  D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
  rv.Format = fmt;
  rv.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2D;
  ID3D12Device_CreateRenderTargetView(g.dev, res, &rv, rtv);
  sv.Format = fmt;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture2D.MipLevels = 1;
  ID3D12Device_CreateShaderResourceView(g.dev, res, &sv, srv);
}

static int sl_gpu_create_ao(void);
static int sl_gpu_create_mirror(void);

static int sl_gpu_create_targets(void)
{
  sl_gpu_trace("targets:enter");
  D3D12_CPU_DESCRIPTOR_HANDLE h0, d0;
  D3D12_DEPTH_STENCIL_VIEW_DESC dv = {0};
  D3D12_RESOURCE_DESC dd = {0};
  D3D12_HEAP_PROPERTIES hp = {0};

  sl_gpu_release_targets();

  g.rtvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.rtvHeap, &h0);
  for (UINT i = 0; i < SL_GPU_FRAMES; i++) {
    if (FAILED(IDXGISwapChain3_GetBuffer(g.swap, i, &IID_ID3D12Resource, (void **)&g.rt[i])))
      return sl_gpu_fail("GetBuffer");
    g.rtv[i] = h0;
    g.rtv[i].ptr += (SIZE_T)i * g.rtvSize;
    ID3D12Device_CreateRenderTargetView(g.dev, g.rt[i], NULL, g.rtv[i]);
  }

  dd.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  dd.Width = (UINT64)g.fbW;
  dd.Height = (UINT)g.fbH;
  dd.DepthOrArraySize = 1;
  dd.MipLevels = 1;
  dd.Format = DXGI_FORMAT_D32_FLOAT;
  dd.SampleDesc.Count = (UINT)g_msaa;
  dd.Flags = D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  {
    D3D12_CLEAR_VALUE cv = {0};
    cv.Format = DXGI_FORMAT_D32_FLOAT;
    cv.DepthStencil.Depth = 1.0f;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &dd,
                                                    D3D12_RESOURCE_STATE_DEPTH_WRITE, &cv,
                                                    &IID_ID3D12Resource, (void **)&g.depth)))
      return sl_gpu_fail("CreateDepth");
  }
  g.dsvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.dsvHeap, &d0);
  g.dsv = d0;
  dv.Format = DXGI_FORMAT_D32_FLOAT;
  dv.ViewDimension =
      g_msaa > 1 ? D3D12_DSV_DIMENSION_TEXTURE2DMS : D3D12_DSV_DIMENSION_TEXTURE2D;
  ID3D12Device_CreateDepthStencilView(g.dev, g.depth, &dv, g.dsv);
  g.depthState = D3D12_RESOURCE_STATE_DEPTH_WRITE;

  /* 场景 HDR 靶。开 MSAA �?g.scene 只做 resolve 目标�?x），g.sceneMs 才是渲染靶；
     MSAA 关闭时两者合一，g.scene 直接�?RT 用。RTV �?3 �?MSAA 下不参与绘制�?
     但保�?—�?SRV �?sl_gpu_srv_rtv_for 一并创建，bloom/合成都读它�?*/
  if (!sl_gpu_tex2d(&g.scene, (UINT)g.fbW, (UINT)g.fbH, DXGI_FORMAT_R16G16B16A16_FLOAT,
                    D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET, D3D12_RESOURCE_STATE_RENDER_TARGET))
    return 0;
  {
    D3D12_CPU_DESCRIPTOR_HANDLE rv = h0, sv;
    rv.ptr += (SIZE_T)3 * g.rtvSize;
    g.sceneRtv = rv;
    sv = g.srvCpu[5];
    sl_gpu_srv_rtv_for(g.scene, DXGI_FORMAT_R16G16B16A16_FLOAT, g.sceneRtv, sv);
  }
  g.sceneState = D3D12_RESOURCE_STATE_RENDER_TARGET;

  if (g_msaa > 1) {
    D3D12_CPU_DESCRIPTOR_HANDLE rv = h0;
    if (!sl_gpu_tex2d_clear(&g.sceneMs, (UINT)g.fbW, (UINT)g.fbH, DXGI_FORMAT_R16G16B16A16_FLOAT,
                            (UINT)g_msaa, g.clearR, g.clearG, g.clearB))
      return 0;
    rv.ptr += (SIZE_T)(SL_GPU_FRAMES + 7) * g.rtvSize;
    g.sceneMsRtv = rv;
    ID3D12Device_CreateRenderTargetView(g.dev, g.sceneMs, NULL, g.sceneMsRtv);
    g.sceneMsState = D3D12_RESOURCE_STATE_RENDER_TARGET;
  }

  /* 六级 bloom 链：L0=1/2 �?L5=1/64。RTV �?4..9，SRV �?6..11�?
     逐级减半而不是只�?1/4 �?1/8：光晕要覆盖�?300+ 像素，必须有 1/32�?/64
     这两级，否则远场只能靠放大采样间隔硬撑，一定出现空洞和棱�?*/
  for (int i = 0; i < SL_GPU_BLOOM_LEVELS; i++) {
    int div = 2 << i; /* 2,4,8,16,32,64 */
    g.bloomW[i] = g.fbW / div > 2 ? g.fbW / div : 2;
    g.bloomH[i] = g.fbH / div > 2 ? g.fbH / div : 2;
    D3D12_CPU_DESCRIPTOR_HANDLE rv = h0;
    if (!sl_gpu_tex2d(&g.bloom[i], (UINT)g.bloomW[i], (UINT)g.bloomH[i],
                      DXGI_FORMAT_R16G16B16A16_FLOAT, D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET,
                      D3D12_RESOURCE_STATE_RENDER_TARGET))
      return 0;
    rv.ptr += (SIZE_T)(4 + i) * g.rtvSize;
    g.bloomRtv[i] = rv;
    sl_gpu_srv_rtv_for(g.bloom[i], DXGI_FORMAT_R16G16B16A16_FLOAT, g.bloomRtv[i], g.srvCpu[6 + i]);
    g.bloomState[i] = D3D12_RESOURCE_STATE_RENDER_TARGET;
  }
  /* 半分辨率体积雾独立靶（SRV 槽 21）：PSGodRay 写入，再经 PSGodBlur 深度感知双边模糊叠入 bloom[0] */
  {
    D3D12_DESCRIPTOR_HEAP_DESC dh = {0};
    if (!sl_gpu_tex2d(&g.fogTex, (UINT)g.bloomW[0], (UINT)g.bloomH[0],
                      DXGI_FORMAT_R16G16B16A16_FLOAT, D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET,
                      D3D12_RESOURCE_STATE_RENDER_TARGET))
      return 0;
    dh.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
    dh.NumDescriptors = 1;
    if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &dh, &IID_ID3D12DescriptorHeap,
                                                 (void **)&g.fogRtvHeap)))
      return sl_gpu_fail("CreateFogRtvHeap");
    g.fogRtvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.fogRtvHeap, &g.fogRtv);
    sl_gpu_srv_rtv_for(g.fogTex, DXGI_FORMAT_R16G16B16A16_FLOAT, g.fogRtv, g.srvCpu[21]);
    g.fogTexState = D3D12_RESOURCE_STATE_RENDER_TARGET;
  }
  if (!sl_gpu_create_ao())
    return 0;
  if (!sl_gpu_create_lm())
    return 0;
  if (!sl_gpu_create_em())
    return 0;
  if (!sl_gpu_create_rad())
    return 0;
  /* 平面反射靶随 fbW/fbH 变，必须跟着分辨率重�?*/
  if (!sl_gpu_create_mirror())
    return 0;
  return 1;
}

/* 阴影图：尺寸固定 2048²，与窗口/交换链无关，只在 init 建一次�?*/
static int sl_gpu_create_shadow(void)
{
  D3D12_RESOURCE_DESC td = {0};
  D3D12_HEAP_PROPERTIES hp = {0};
  D3D12_CLEAR_VALUE cv = {0};
  D3D12_DEPTH_STENCIL_VIEW_DESC dv = {0};
  D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
  D3D12_CPU_DESCRIPTOR_HANDLE d1;
  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = SL_GPU_SHADOW;
  td.Height = SL_GPU_SHADOW;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_R32_TYPELESS; /* DSV �?D32_FLOAT、SRV �?R32_FLOAT */
  td.SampleDesc.Count = 1;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  cv.Format = DXGI_FORMAT_D32_FLOAT;
  cv.DepthStencil.Depth = 1.0f;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                  D3D12_RESOURCE_STATE_DEPTH_WRITE, &cv,
                                                  &IID_ID3D12Resource, (void **)&g.shadow)))
    return sl_gpu_fail("CreateShadow");

  g.dsvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.dsvHeap, &d1);
  d1.ptr += g.dsvSize;
  g.shadowDsv = d1;
  dv.Format = DXGI_FORMAT_D32_FLOAT;
  dv.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2D;
  ID3D12Device_CreateDepthStencilView(g.dev, g.shadow, &dv, g.shadowDsv);

  sv.Format = DXGI_FORMAT_R32_FLOAT;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture2D.MipLevels = 1;
  ID3D12Device_CreateShaderResourceView(g.dev, g.shadow, &sv, g.srvCpu[4]);
  g.shadowState = D3D12_RESOURCE_STATE_DEPTH_WRITE;
  return 1;
}

/* ---------------- 分段计时（CPU 提交侧） ----------------
 * 阴影 pass 的开销几乎全在「提交」上，所以量 CPU 侧就是对的指标�?
 * SEED_GPU_PERF=1 �?整帧；每 60 帧顺带打印这几段�?*/
static double sl_gpu_now_ms(void)
{
  static LARGE_INTEGER f;
  LARGE_INTEGER c;
  if (!f.QuadPart)
    QueryPerformanceFrequency(&f);
  QueryPerformanceCounter(&c);
  return (double)c.QuadPart * 1000.0 / (double)f.QuadPart;
}
static double g_ptGodSrcMs, g_ptShadowMs, g_ptFogMs;

/* ---------------- 逐光源立方体阴影资源 ----------------
 * 96 �?R32_FLOAT�?6 光源 × 6 面），每片一�?RTV；共享一�?256×256 深度靶�?
 * 存线性距离而不是投�?z：体积雾�?|采样�?光源| 直接比较，省掉非线性换算�?
 * 初始清成 1e4 —�?语义是「这个方向没有遮挡物，无限远」�?*/
/* 聚光灯专�?2D 深度阴影（R32_TYPELESS：D32 DSV + R32 SRV�?024²）�?
   为什么不复用 256² 的立方体图：每面 90°/256 纹素，掠射角下单个纹素在地面上横�?
   几十厘米到几米，深度误差是米级；再叠上双线性插值（MIN 混合的距离缓冲不能插值）
   和六面分界的 uv 切换，就会在地面上糊出一块跟着灯跑的假阴影�?
   聚光灯视锥只有三四十度，1024² 的纹素比立方体图小一个数量级，且没有面分界�?*/
#define SL_SPOT_SHADOW 1024u
static int sl_gpu_create_spot_shadow(void)
{
  D3D12_HEAP_PROPERTIES hp = {0};
  D3D12_RESOURCE_DESC td = {0};
  D3D12_CLEAR_VALUE cv = {0};
  D3D12_DESCRIPTOR_HEAP_DESC dh = {0};
  D3D12_RENDER_TARGET_VIEW_DESC rv = {0};
  D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
  if (g.spotShadow)
    return 1;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = SL_SPOT_SHADOW;
  td.Height = SL_SPOT_SHADOW;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_R32_FLOAT;
  td.SampleDesc.Count = 1;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
  cv.Format = DXGI_FORMAT_R32_FLOAT;
  cv.Color[0] = 1e4f;
  cv.Color[1] = 0.0f;
  cv.Color[2] = 0.0f;
  cv.Color[3] = 1.0f;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                 D3D12_RESOURCE_STATE_RENDER_TARGET, &cv,
                                                 &IID_ID3D12Resource, (void **)&g.spotShadow)))
    return sl_gpu_fail("CreateSpotShadow");
  g.spotShadowState = D3D12_RESOURCE_STATE_RENDER_TARGET;
  dh.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
  dh.NumDescriptors = 1;
  if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &dh, &IID_ID3D12DescriptorHeap,
                                              (void **)&g.spotShadowRtvHeap)))
    return sl_gpu_fail("CreateSpotShadowRtvHeap");
  g.spotShadowRtvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.spotShadowRtvHeap, &g.spotShadowRtv);
  rv.Format = DXGI_FORMAT_R32_FLOAT;
  rv.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2D;
  ID3D12Device_CreateRenderTargetView(g.dev, g.spotShadow, &rv, g.spotShadowRtv);
  sv.Format = DXGI_FORMAT_R32_FLOAT;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture2D.MipLevels = 1;
  ID3D12Device_CreateShaderResourceView(g.dev, g.spotShadow, &sv, g.srvCpu[17]);
  return 1;
}

/* ---------------- 平面反射靶（半分辨率 HDR 数组 + 共用 1x 深度�?----------------
 * 镜像相机不是 look_at 出来的（up 仍是 +Y 会让基向量变左手系、画面上下翻，同 uv
 * 采样就不再是精确解），而是 viewProj' = S·viewProj，S 是「关于镜面平面的镜像矩阵」�?
 * 这样平面上的点投影位置完全不�?�?镜面像素�?uv 采样就是精确倒影�?
 * 三张镜面（地�?+ 左右墙）共用一�?Texture2DArray 与一�?SRV 槽：
 * 一张靶只能精确�?*一�?*平面，所以面与面之间必须是不同的切片，不能共用同一片�?
 * 深度靶独立：镜像靶是 1x，主深度靶是 MSAA，SampleDesc 不一致不能共用；
 * 三面顺序渲染、每次清深度，所以一张就够�?
 * SRV 固定占槽 18�?7 已经给了聚光�?2D 阴影）�?*/
#define SL_MIRROR_DIV 2
static int sl_gpu_create_mirror(void)
{
  D3D12_HEAP_PROPERTIES hp = {0};
  D3D12_RESOURCE_DESC td = {0};
  D3D12_CLEAR_VALUE cv = {0};
  D3D12_DESCRIPTOR_HEAP_DESC dh = {0};
  D3D12_DEPTH_STENCIL_VIEW_DESC dv = {0};
  UINT inc = 0;
  int k, mdiv;

  if (g.mirror)
    return 1;
  /* 默认 <=1280 宽用全分辨率，更高分辨率用半分辨率；搭配 g_msaa 消除细灯管倒影断线 */
  {
    const char *md = getenv("SEED_GPU_MIRROR_DIV");
    mdiv = md ? atoi(md) : (g.fbW <= 1280 ? 1 : SL_MIRROR_DIV);
    if (mdiv < 1) mdiv = 1;
    if (mdiv > 4) mdiv = 4;
  }
  g.mirrorW = g.fbW / mdiv > 4 ? g.fbW / mdiv : 4;
  g.mirrorH = g.fbH / mdiv > 4 ? g.fbH / mdiv : 4;

  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = (UINT64)g.mirrorW;
  td.Height = (UINT)g.mirrorH;
  td.DepthOrArraySize = SL_MIRROR_PLANES;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
  td.SampleDesc.Count = 1;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
  cv.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
  cv.Color[0] = 0.0f;
  cv.Color[1] = 0.0f;
  cv.Color[2] = 0.0f;
  cv.Color[3] = 1.0f;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                 D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE, &cv,
                                                 &IID_ID3D12Resource, (void **)&g.mirror)))
    return sl_gpu_fail("CreateMirror");
  g.mirrorState = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;

  dh.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
  dh.NumDescriptors = SL_MIRROR_PLANES + 2; /* 0..3 各切片 RTV，槽 4 给 MSAA 靶，槽 5 给宽核模糊中间靶 */
  if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &dh, &IID_ID3D12DescriptorHeap,
                                              (void **)&g.mirrorRtvHeap)))
    return sl_gpu_fail("CreateMirrorRtvHeap");
  inc = ID3D12Device_GetDescriptorHandleIncrementSize(g.dev, D3D12_DESCRIPTOR_HEAP_TYPE_RTV);
  g.mirrorRtvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.mirrorRtvHeap, &g.mirrorRtv[0]);
  for (k = 0; k < SL_MIRROR_PLANES; k++) {
    D3D12_RENDER_TARGET_VIEW_DESC rv = {0};
    g.mirrorRtv[k] = g.mirrorRtv[0];
    g.mirrorRtv[k].ptr += (SIZE_T)k * inc;
    rv.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
    rv.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2DARRAY;
    rv.Texture2DArray.MipSlice = 0;
    rv.Texture2DArray.FirstArraySlice = (UINT)k;
    rv.Texture2DArray.ArraySize = 1;
    rv.Texture2DArray.PlaneSlice = 0;
    ID3D12Device_CreateRenderTargetView(g.dev, g.mirror, &rv, g.mirrorRtv[k]);
  }
  if (g_msaa > 1) {
    D3D12_RESOURCE_DESC md = td;
    md.DepthOrArraySize = 1;
    md.SampleDesc.Count = (UINT)g_msaa;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &md,
                                                   D3D12_RESOURCE_STATE_RENDER_TARGET, &cv,
                                                   &IID_ID3D12Resource, (void **)&g.mirrorMs)))
      return sl_gpu_fail("CreateMirrorMs");
    g.mirrorMsState = D3D12_RESOURCE_STATE_RENDER_TARGET;
    g.mirrorMsRtv = g.mirrorRtv[0];
    g.mirrorMsRtv.ptr += (SIZE_T)SL_MIRROR_PLANES * inc;
    ID3D12Device_CreateRenderTargetView(g.dev, g.mirrorMs, NULL, g.mirrorMsRtv);
  }
  /* 地板反射宽核预滤波中间靶：mirrorTmp(SRV 22, CopyDest) + mirrorTmp2(SRV 23, RTV) */
  {
    D3D12_RESOURCE_DESC mt = td;
    D3D12_SHADER_RESOURCE_VIEW_DESC sv2 = {0};
    mt.DepthOrArraySize = 1;
    mt.SampleDesc.Count = 1;
    mt.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &mt,
                                                   D3D12_RESOURCE_STATE_COPY_DEST, &cv,
                                                   &IID_ID3D12Resource, (void **)&g.mirrorTmp)))
      return sl_gpu_fail("CreateMirrorTmp");
    g.mirrorTmpState = D3D12_RESOURCE_STATE_COPY_DEST;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &mt,
                                                   D3D12_RESOURCE_STATE_RENDER_TARGET, &cv,
                                                   &IID_ID3D12Resource, (void **)&g.mirrorTmp2)))
      return sl_gpu_fail("CreateMirrorTmp2");
    g.mirrorTmp2State = D3D12_RESOURCE_STATE_RENDER_TARGET;
    g.mirrorTmp2Rtv = g.mirrorRtv[0];
    g.mirrorTmp2Rtv.ptr += (SIZE_T)(SL_MIRROR_PLANES + 1) * inc;
    ID3D12Device_CreateRenderTargetView(g.dev, g.mirrorTmp2, NULL, g.mirrorTmp2Rtv);
    sv2.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
    sv2.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
    sv2.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    sv2.Texture2D.MipLevels = 1;
    ID3D12Device_CreateShaderResourceView(g.dev, g.mirrorTmp, &sv2, g.srvCpu[22]);
    ID3D12Device_CreateShaderResourceView(g.dev, g.mirrorTmp2, &sv2, g.srvCpu[23]);
  }
  {
    D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
    sv.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
    sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY;
    sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    sv.Texture2DArray.MipLevels = 1;
    sv.Texture2DArray.FirstArraySlice = 0;
    sv.Texture2DArray.ArraySize = SL_MIRROR_PLANES;
    sv.Texture2DArray.PlaneSlice = 0;
    ID3D12Device_CreateShaderResourceView(g.dev, g.mirror, &sv, g.srvCpu[18]);
  }

  /* 镜像深度靶：与 mirrorMs/PSO 保持相同 MSAA 采样数 */
  td.DepthOrArraySize = 1;
  td.Format = DXGI_FORMAT_D32_FLOAT;
  td.SampleDesc.Count = (UINT)g_msaa;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL;
  memset(&cv, 0, sizeof(cv));
  cv.Format = DXGI_FORMAT_D32_FLOAT;
  cv.DepthStencil.Depth = 1.0f;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                 D3D12_RESOURCE_STATE_DEPTH_WRITE, &cv,
                                                 &IID_ID3D12Resource, (void **)&g.mirrorDepth)))
    return sl_gpu_fail("CreateMirrorDepth");
  dh.Type = D3D12_DESCRIPTOR_HEAP_TYPE_DSV;
  dh.NumDescriptors = 1;
  if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &dh, &IID_ID3D12DescriptorHeap,
                                              (void **)&g.mirrorDsvHeap)))
    return sl_gpu_fail("CreateMirrorDsvHeap");
  g.mirrorDsvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.mirrorDsvHeap, &g.mirrorDsv);
  dv.Format = DXGI_FORMAT_D32_FLOAT;
  dv.ViewDimension = g_msaa > 1 ? D3D12_DSV_DIMENSION_TEXTURE2DMS : D3D12_DSV_DIMENSION_TEXTURE2D;
  ID3D12Device_CreateDepthStencilView(g.dev, g.mirrorDepth, &dv, g.mirrorDsv);
  return 1;
}

/* ---------------- 体积�?3D 噪声纹理 ----------------
 * 64³ R8_UNORM，四个倍频�?value noise 烘焙进一张图，SRV �?19�?
 * 为什么不用现成的程序�?hash 噪声：gsNoise �?8 格点插值，一个纹素级特征
 * �?8 �?hash，为了省 ALU 只能取很低的频率，结果就�?块状、静止、像一层棉"�?
 * 一张真正的 3D 纹理用三线性硬件采样，两个不同频率/不同方向滚动就能做出
 * 空气流动的结构，成本反而更低（2 次采�?vs 16 �?hash）�?*/
#define SL_FOG_NOISE_RES 64u
static float sl_noise_hash3(int x, int y, int z)
{
  unsigned int h = (unsigned int)(x * 374761393 + y * 668265263 + z * 1440662683);
  h = (h ^ (h >> 13)) * 1274126177u;
  h ^= h >> 16;
  return (float)(h & 0xffffffu) / (float)0xffffff;
}
static float sl_noise3(float x, float y, float z)
{
  int xi = (int)floorf(x), yi = (int)floorf(y), zi = (int)floorf(z);
  float fx = x - (float)xi, fy = y - (float)yi, fz = z - (float)zi;
  fx = fx * fx * (3.0f - 2.0f * fx);
  fy = fy * fy * (3.0f - 2.0f * fy);
  fz = fz * fz * (3.0f - 2.0f * fz);
  float n000 = sl_noise_hash3(xi, yi, zi), n100 = sl_noise_hash3(xi + 1, yi, zi);
  float n010 = sl_noise_hash3(xi, yi + 1, zi), n110 = sl_noise_hash3(xi + 1, yi + 1, zi);
  float n001 = sl_noise_hash3(xi, yi, zi + 1), n101 = sl_noise_hash3(xi + 1, yi, zi + 1);
  float n011 = sl_noise_hash3(xi, yi + 1, zi + 1), n111 = sl_noise_hash3(xi + 1, yi + 1, zi + 1);
  float a = n000 + (n100 - n000) * fx, b = n010 + (n110 - n010) * fx;
  float c = n001 + (n101 - n001) * fx, d = n011 + (n111 - n011) * fx;
  float e = a + (b - a) * fy, f = c + (d - c) * fy;
  return e + (f - e) * fz;
}
static int sl_gpu_create_fog_noise(void)
{
  D3D12_RESOURCE_DESC td = {0}, bd = {0};
  D3D12_HEAP_PROPERTIES hp = {0}, bh = {0};
  D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
  D3D12_PLACED_SUBRESOURCE_FOOTPRINT fp = {0};
  D3D12_TEXTURE_COPY_LOCATION dst = {0}, src = {0};
  D3D12_RESOURCE_BARRIER b = {0};
  D3D12_RANGE rr = {0, 0};
  UINT nRows = 0;
  UINT64 rowBytes = 0, total = 0;
  unsigned char *up = NULL;
  int x, y, z, k;

  if (g.fogNoise)
    return 1;

  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE3D;
  td.Width = SL_FOG_NOISE_RES;
  td.Height = SL_FOG_NOISE_RES;
  td.DepthOrArraySize = (UINT16)SL_FOG_NOISE_RES;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_R8_UNORM;
  td.SampleDesc.Count = 1;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                 D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                 &IID_ID3D12Resource, (void **)&g.fogNoise)))
    return sl_gpu_fail("CreateFogNoise");
  g.fogNoiseState = D3D12_RESOURCE_STATE_COPY_DEST;

  ID3D12Device_GetCopyableFootprints(g.dev, &td, 0, 1, 0, &fp, &nRows, &rowBytes, &total);
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = total;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  bd.SampleDesc.Count = 1;
  bh.Type = D3D12_HEAP_TYPE_UPLOAD;
  {
    ID3D12Resource *upRes = NULL;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &bh, D3D12_HEAP_FLAG_NONE, &bd,
                                                   D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                   &IID_ID3D12Resource, (void **)&upRes)))
      return sl_gpu_fail("CreateFogNoiseUp");
    ID3D12Resource_Map(upRes, 0, &rr, (void **)&up);
    if (up) {
      /* 4 个倍频（period 4/8/16/32 格）叠加，再做平滑归一化到 0..255�?
         period 越大 -> 频率越高 -> 细节越碎；第一层给大结构，最后一层给碎絮�?*/
      const int per[4] = {4, 8, 16, 32};
      const float amp[4] = {0.50f, 0.27f, 0.15f, 0.08f};
      for (z = 0; z < (int)SL_FOG_NOISE_RES; z++) {
        for (y = 0; y < (int)SL_FOG_NOISE_RES; y++) {
          unsigned char *row = up + (size_t)fp.Offset + (size_t)z * (size_t)fp.Footprint.RowPitch *
                                                                      (size_t)SL_FOG_NOISE_RES +
                               (size_t)y * (size_t)fp.Footprint.RowPitch;
          for (x = 0; x < (int)SL_FOG_NOISE_RES; x++) {
            float v = 0.0f, asum = 0.0f;
            for (k = 0; k < 4; k++) {
              float p = (float)per[k];
              v += amp[k] * sl_noise3((float)x / (float)SL_FOG_NOISE_RES * p,
                                      (float)y / (float)SL_FOG_NOISE_RES * p,
                                      (float)z / (float)SL_FOG_NOISE_RES * p);
              asum += amp[k];
            }
            v /= asum;
            v = (v - 0.5f) * 1.6f + 0.5f; /* 拉开对比：均匀 0..1 的噪声看起来太平 */
            if (v < 0.0f) v = 0.0f;
            if (v > 1.0f) v = 1.0f;
            row[x] = (unsigned char)(v * 255.0f + 0.5f);
          }
        }
      }
      ID3D12Resource_Unmap(upRes, 0, NULL);
    }
    /* 录制上传：UPLOAD -> Texture3D */
    ID3D12CommandAllocator_Reset(g.alloc[0]);
    ID3D12GraphicsCommandList_Reset(g.list, g.alloc[0], NULL);
    dst.pResource = g.fogNoise;
    dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    dst.SubresourceIndex = 0;
    src.pResource = upRes;
    src.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    src.PlacedFootprint = fp;
    ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = g.fogNoise;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    ID3D12GraphicsCommandList_ResourceBarrier(g.list, 1, &b);
    ID3D12GraphicsCommandList_Close(g.list);
    ID3D12CommandQueue_ExecuteCommandLists(g.queue, 1, (ID3D12CommandList **)&g.list);
    sl_gpu_wait();
    g.fogNoiseState = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    ID3D12Resource_Release(upRes);
  }

  sv.Format = DXGI_FORMAT_R8_UNORM;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE3D;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture3D.MipLevels = 1;
  sv.Texture3D.MostDetailedMip = 0;
  ID3D12Device_CreateShaderResourceView(g.dev, g.fogNoise, &sv, g.srvCpu[19]);
  return 1;
}

static int sl_gpu_create_god_shadow(void)
{
  D3D12_RESOURCE_DESC td = {0}, bd = {0};
  D3D12_HEAP_PROPERTIES hp = {0};
  D3D12_DESCRIPTOR_HEAP_DESC hd = {0};
  D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
  D3D12_DEPTH_STENCIL_VIEW_DESC dv = {0};
  D3D12_RENDER_TARGET_VIEW_DESC rv = {0};
  D3D12_CLEAR_VALUE cv = {0};
  D3D12_RANGE rr = {0, 0};
  D3D12_CPU_DESCRIPTOR_HANDLE h;
  UINT inc;
  int i;

  if (g.godShadow)
    return 1;

  /* 颜色图集�?6 �?*/
  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = SL_GOD_SHADOW_RES;
  td.Height = SL_GOD_SHADOW_RES;
  td.DepthOrArraySize = SL_GOD_FACES;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_R32_FLOAT;
  td.SampleDesc.Count = 1;
  td.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  cv.Format = DXGI_FORMAT_R32_FLOAT;
  cv.Color[0] = 1e4f;
  cv.Color[1] = 0.0f;
  cv.Color[2] = 0.0f;
  cv.Color[3] = 1.0f;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                 D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE, &cv,
                                                 &IID_ID3D12Resource, (void **)&g.godShadow)))
    return sl_gpu_fail("CreateGodShadow");
  g.godShadowState = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;

  /* 96 �?RTV，各自指向一�?*/
  hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
  hd.NumDescriptors = SL_GOD_FACES + 1; /* 末位留给「覆盖全部切片」的数组视图 */
  hd.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_NONE;
  if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &hd, &IID_ID3D12DescriptorHeap,
                                              (void **)&g.godShadowRtvHeap)))
    return sl_gpu_fail("CreateGodShadowRtvHeap");
  inc = ID3D12Device_GetDescriptorHandleIncrementSize(g.dev, D3D12_DESCRIPTOR_HEAP_TYPE_RTV);
  g.godShadowRtvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.godShadowRtvHeap, &h);
  rv.Format = DXGI_FORMAT_R32_FLOAT;
  rv.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2DARRAY;
  rv.Texture2DArray.MipSlice = 0;
  rv.Texture2DArray.ArraySize = 1;
  rv.Texture2DArray.PlaneSlice = 0;
  for (i = 0; i < (int)SL_GOD_FACES; i++) {
    g.godShadowRtv[i] = h;
    g.godShadowRtv[i].ptr += (SIZE_T)i * inc;
    rv.Texture2DArray.FirstArraySlice = (UINT)i;
    ID3D12Device_CreateRenderTargetView(g.dev, g.godShadow, &rv, g.godShadowRtv[i]);
  }

  /* SV_RenderTargetArrayIndex 需要一个覆盖全部切片的数组视图�?
     这样 nSh*6 个实例可以在一�?RTV 上各写各的切片，一�?Clear + 一�?Draw 搞定�?*/
  g.godShadowArrayRtv = h;
  g.godShadowArrayRtv.ptr += (SIZE_T)SL_GOD_FACES * inc;
  rv.Texture2DArray.FirstArraySlice = 0;
  rv.Texture2DArray.ArraySize = SL_GOD_FACES;
  ID3D12Device_CreateRenderTargetView(g.dev, g.godShadow, &rv, g.godShadowArrayRtv);

  /* 共享深度靶（每次渲一面清一次） */
  td.DepthOrArraySize = 1;
  td.Format = DXGI_FORMAT_R32_TYPELESS;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL;
  cv.Format = DXGI_FORMAT_D32_FLOAT;
  cv.Color[0] = 0.0f;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                 D3D12_RESOURCE_STATE_DEPTH_WRITE, &cv,
                                                 &IID_ID3D12Resource, (void **)&g.godShadowDepth)))
    return sl_gpu_fail("CreateGodShadowDepth");
  {
    D3D12_DESCRIPTOR_HEAP_DESC dh = {0};
    ID3D12DescriptorHeap *dheap = NULL;
    dh.Type = D3D12_DESCRIPTOR_HEAP_TYPE_DSV;
    dh.NumDescriptors = 1;
    dh.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_NONE;
    if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &dh, &IID_ID3D12DescriptorHeap,
                                                (void **)&dheap)))
      return sl_gpu_fail("CreateGodShadowDsvHeap");
    dheap->lpVtbl->GetCPUDescriptorHandleForHeapStart(dheap, &g.godShadowDsv);
    dv.Format = DXGI_FORMAT_D32_FLOAT;
    dv.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2D;
    ID3D12Device_CreateDepthStencilView(g.dev, g.godShadowDepth, &dv, g.godShadowDsv);
    /* 堆句柄不需要长期持有：视图已经建好，CPU 句柄一直有效�?*/
  }

  /* SRV：Texture2DArray，落�?16 号槽（t8�?*/
  sv.Format = DXGI_FORMAT_R32_FLOAT;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture2DArray.MostDetailedMip = 0;
  sv.Texture2DArray.MipLevels = 1;
  sv.Texture2DArray.FirstArraySlice = 0;
  sv.Texture2DArray.ArraySize = SL_GOD_FACES;
  sv.Texture2DArray.PlaneSlice = 0;
  ID3D12Device_CreateShaderResourceView(g.dev, g.godShadow, &sv, g.srvCpu[16]);

  /* 256B 常量缓冲：lightVP �?64、eye �?144，与 SlGpuCB 布局一�?*/
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = 256;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.Format = DXGI_FORMAT_UNKNOWN;
  bd.SampleDesc.Count = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                 D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                 &IID_ID3D12Resource, (void **)&g.godShadowCB)))
    return sl_gpu_fail("CreateGodShadowCB");
  if (FAILED(ID3D12Resource_Map(g.godShadowCB, 0, &rr, (void **)&g.godShadowCBMap)))
    return sl_gpu_fail("MapGodShadowCB");
  g.godShadowCBGpu = ID3D12Resource_GetGPUVirtualAddress(g.godShadowCB);
  memset(g.godShadowCBMap, 0, 256);
  return 1;
}

/* ---------------- 烘焙光照贴图资源：R16_FLOAT + UPLOAD ----------------
 * �?AO 不同它只写一次（首帧/REFRESH 帧），不需要回读堆�?
 * SRV �?12 号槽�?..3 纹理�? 阴影�?..10 后处理�?1 AO�?2 空闲）�?
 */
static int sl_gpu_create_lm(void)
{
  sl_gpu_trace("lm:enter");
  D3D12_RESOURCE_DESC td = {0}, bd = {0};
  D3D12_HEAP_PROPERTIES hp = {0};
  D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
  D3D12_RANGE rr = {0, 0};
  size_t n;
  int i;
  if (!g.lmOn)
    return 1;

  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = (UINT64)g_lmRes;
  td.Height = (UINT)g_lmRes;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_R16_FLOAT;
  td.SampleDesc.Count = 1;
  td.Flags = D3D12_RESOURCE_FLAG_NONE;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                  D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                  &IID_ID3D12Resource, (void **)&g.lmTex)))
    return sl_gpu_fail("CreateLightmapTex");
  g.lmTexState = D3D12_RESOURCE_STATE_COPY_DEST;

  sv.Format = DXGI_FORMAT_R16_FLOAT;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture2D.MipLevels = 1;
  ID3D12Device_CreateShaderResourceView(g.dev, g.lmTex, &sv, g.srvCpu[12]);

  g.lmUpPitch = ((UINT)g_lmRes * 2u + 255u) & ~255u;
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = (UINT64)g.lmUpPitch * (UINT64)g_lmRes;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  bd.SampleDesc.Count = 1;
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                  D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                  &IID_ID3D12Resource, (void **)&g.lmUp)))
    return sl_gpu_fail("CreateLightmapUpload");
  ID3D12Resource_Map(g.lmUp, 0, &rr, (void **)&g.lmUpMap);

  n = (size_t)g_lmRes * (size_t)g_lmRes;
  g.lmHost = (float *)malloc(n * sizeof(float));
  g.lmHalf = (unsigned short *)malloc(n * sizeof(unsigned short));
  /* lmTris �?res() 复用（release_targets �?free），只在首次分配�?*/
  if (!g.lmTris) {
    g.lmTris = (float *)malloc((size_t)SL_GPU_LM_MAX_TRIS * 9u * sizeof(float));
    g.lmTriCap = SL_GPU_LM_MAX_TRIS;
  }
  if (!g.lmHost || !g.lmHalf || !g.lmTris)
    return sl_gpu_fail("LightmapHostAlloc");
  /* 首帧还没烘焙时把贴图填成�?1，避免调试层读到未初始化显存�?*/
  {
    unsigned short one = sl_f2h(1.0f);
    for (i = 0; i < (int)n; i++)
      g.lmHalf[i] = one;
    for (i = 0; i < g_lmRes; i++)
      memcpy(g.lmUpMap + (size_t)i * g.lmUpPitch, g.lmHalf + (size_t)i * g_lmRes,
             (size_t)g_lmRes * 2u);
  }
  return 1;
}

/* ---------------- 材质自发光烘焙资源：RGBA16F 贴图 + UPLOAD ----------------
 * emit texel = 发光面在该点投下�?RGB 辐照度。RGBA16F 而不�?R16F：不同材�?
 * 有不同颜色，红光不能只用一个亮度通道表示。SRV 13（t5）�?
 */
static int sl_gpu_create_em(void)
{
  sl_gpu_trace("em:enter");
  D3D12_RESOURCE_DESC td = {0}, bd = {0};
  D3D12_HEAP_PROPERTIES hp = {0};
  D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
  D3D12_RANGE rr = {0, 0};
  size_t n = (size_t)g_lmRes * (size_t)g_lmRes;
  int i;
  if (!g.emOn)
    return 1;

  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = (UINT64)g_lmRes;
  td.Height = (UINT)g_lmRes;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
  td.SampleDesc.Count = 1;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                  D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                  &IID_ID3D12Resource, (void **)&g.emTex)))
    return sl_gpu_fail("CreateEmissiveTex");
  g.emTexState = D3D12_RESOURCE_STATE_COPY_DEST;

  sv.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture2D.MipLevels = 1;
  ID3D12Device_CreateShaderResourceView(g.dev, g.emTex, &sv, g.srvCpu[13]);

  g.emUpPitch = ((UINT)g_lmRes * 8u + 255u) & ~255u;
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = (UINT64)g.emUpPitch * (UINT64)g_lmRes;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  bd.SampleDesc.Count = 1;
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                  D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                  &IID_ID3D12Resource, (void **)&g.emUp)))
    return sl_gpu_fail("CreateEmissiveUpload");
  ID3D12Resource_Map(g.emUp, 0, &rr, (void **)&g.emUpMap);

  g.emHost = (float *)malloc(n * 3u * sizeof(float));
  g.emHostH = (float *)malloc(n * sizeof(float));
  g.emHalf = (unsigned short *)malloc(n * 4u * sizeof(unsigned short));
  /* emTris/lmTris �?res() 复用（release_targets �?free），只在首次分配�?*/
  if (!g.emTris)
    g.emTris = (float *)malloc((size_t)SL_GPU_EM_MAX_FACES * 9u * sizeof(float));
  /* 同一批发光三角形的顶点副本（每面 12 float），只给解析积分内核用；
     emTris 的 9 float 布局要留给 godray/radiosity，不能改。 */
  if (!g_emFace)
    g_emFace = (float *)malloc((size_t)SL_GPU_EM_MAX_FACES * 12u * sizeof(float));
  /* 遮挡三角形缓冲：只开 EM 不开 LM �?create_lm 不会分配它，这里补上�?*/
  if (!g.lmTris) {
    g.lmTris = (float *)malloc((size_t)SL_GPU_LM_MAX_TRIS * 9u * sizeof(float));
    g.lmTriCap = SL_GPU_LM_MAX_TRIS;
  }
  if (g.emHostH)
    for (i = 0; i < n; i++) g.emHostH[i] = 1.0e4f; /* 默认「不限高度」，等价旧行为 */
  if (!g.emHost || !g.emHostH || !g.emHalf || !g.emTris || !g.lmTris || !g_emFace)
    return sl_gpu_fail("EmissiveHostAlloc");
  g.emTriCap = SL_GPU_EM_MAX_FACES;
  /* 首帧清零，未烘焙时采样到黑，不会误照亮场景�?*/
  memset(g.emHalf, 0, n * 4u * sizeof(unsigned short));
  for (i = 0; i < g_lmRes; i++)
    memset(g.emUpMap + (size_t)i * g.emUpPitch, 0, (size_t)g_lmRes * 8u);
  return 1;
}

/* 高度限位场「3x3 腐蚀」：把「有遮挡」的区域向外扩一个 texel。
   原因：shader 用双线性采样高度，遮挡边界处的 texel 会把 1e4（无遮挡）和
   2.52（板底）混成中间值，于是紧贴板边的那一条板顶面仍被判为可见，漏出细光斑。
   膨胀一个 texel（约 0.19m）后，板外一圈地面会少一点光，但板顶彻底干净。 */
static void sl_gpu_em_height_shrink(float *h, int res)
{
  static float *tmp = NULL;
  static int cap = 0;
  size_t n = (size_t)res * (size_t)res;
  int x, y, dx, dy;
  if (!h || res < 3) return;
  if ((int)n > cap) {
    free(tmp);
    tmp = (float *)malloc(n * sizeof(float));
    cap = tmp ? (int)n : 0;
    if (!tmp) return;
  }
  memcpy(tmp, h, n * sizeof(float));
  for (y = 0; y < res; y++) {
    for (x = 0; x < res; x++) {
      float m = tmp[(size_t)y * res + x];
      for (dy = -1; dy <= 1; dy++) {
        int sy = y + dy;
        if (sy < 0 || sy >= res) continue;
        for (dx = -1; dx <= 1; dx++) {
          int sx = x + dx;
          float v;
          if (sx < 0 || sx >= res) continue;
          v = tmp[(size_t)sy * res + sx];
          if (v < m) m = v;
        }
      }
      h[(size_t)y * res + x] = m;
    }
  }
}

/* ---- 顶点辐照度插值（消除逐三角形常量的格子化�?-------------------------------
 * 背景：radOut 是每面一�?rgb 常量，写回时三顶点同�?�?1m 网格能看到整块明暗台阶�?
 * 做法：按「共享顶�?+ 法线夹角小于 crease」找邻面，把�?irr 面积加权平均到顶点，
 * 得到每面三个不同�?rgb（radVOut，recvN*9）。GPU 光栅化时自动插�?�?格子消失�?
 * 法线夹角限制保证只在平滑曲面（地板、同向墙面）内抹平，墙地折角/箱子边界不被混�?
 * 默认开。SEED_GPU_RAD_VSMOOTH=0 关闭，_W 混合系数默认 1.0，_CREASE 角度默认 60 度�?
 * 构建一次邻接表后在缓存命中路径零开销（缓存里直接存插值后�?9 float/面）�?*/
static void sl_gpu_rad_vert_smooth(const float *recv, int n,
                                   const float *faceIrr, float *vertIrr)
{
  const char *ws = getenv("SEED_GPU_RAD_VSMOOTH_W");
  const char *cs = getenv("SEED_GPU_RAD_VSMOOTH_CREASE");
  float wgt = ws ? (float)atof(ws) : 1.0f;
  float cosCrease = 0.5f; /* cos(60°) */
  const float Q = 10000.0f;
  const int HB = 17, HS = 1 << HB;
  int *head = NULL, *next = NULL, *id = NULL, *vh = NULL, *vnext = NULL, *vface = NULL;
  unsigned long long *key = NULL;
  float *area = NULL;
  int nv = 0, i, k;

  if (cs) {
    float deg = (float)atof(cs);
    if (deg > 0.0f && deg < 180.0f)
      cosCrease = cosf(deg * 3.14159265358979323846f / 180.0f);
  }
  if (wgt < 0.0f) wgt = 0.0f;
  if (wgt > 1.0f) wgt = 1.0f;
  if (n <= 0 || wgt == 0.0f) return;

  head = (int *)malloc((size_t)HS * sizeof(int));
  next = (int *)malloc((size_t)n * 3u * sizeof(int));
  id   = (int *)malloc((size_t)n * 3u * sizeof(int));
  key  = (unsigned long long *)malloc((size_t)n * 3u * sizeof(unsigned long long));
  vh   = (int *)malloc((size_t)n * 3u * sizeof(int));
  vnext= (int *)malloc((size_t)n * 3u * sizeof(int));
  vface= (int *)malloc((size_t)n * 3u * sizeof(int));
  area = (float *)malloc((size_t)n * sizeof(float));
  if (!head || !next || !id || !key || !vh || !vnext || !vface || !area)
    goto done;
  for (i = 0; i < HS; i++) head[i] = -1;
  for (i = 0; i < n * 3; i++) vh[i] = -1;

  for (i = 0; i < n; i++) {
    const float *v = recv + (size_t)i * 16u;
    float e1x = v[3]-v[0], e1y = v[4]-v[1], e1z = v[5]-v[2];
    float e2x = v[6]-v[0], e2y = v[7]-v[1], e2z = v[8]-v[2];
    float cx = e1y*e2z-e1z*e2y, cy = e1z*e2x-e1x*e2z, cz = e1x*e2y-e1y*e2x;
    area[i] = 0.5f * sqrtf(cx*cx + cy*cy + cz*cz);
    for (k = 0; k < 3; k++) {
      const float *p = v + k * 3;
      long long ix = (long long)llroundf(p[0]*Q), iy = (long long)llroundf(p[1]*Q),
                iz = (long long)llroundf(p[2]*Q);
      unsigned long long kk =
        (((unsigned long long)(ix + 1048576)) & 0x1FFFFFull) << 42 |
        (((unsigned long long)(iy + 1048576)) & 0x1FFFFFull) << 21 |
        (((unsigned long long)(iz + 1048576)) & 0x1FFFFFull);
      unsigned int h = (unsigned int)((kk ^ (kk >> 33)) * 11400714819323198485ull >> 47) & (HS-1);
      int vid = -1, e;
      for (e = head[h]; e >= 0; e = next[e])
        if (key[e] == kk) { vid = e; break; }
      if (vid < 0) {
        vid = nv++;
        key[vid] = kk; vh[vid] = -1;
        next[vid] = head[h]; head[h] = vid;
      }
      id[(size_t)i*3u+k] = vid;
      vface[(size_t)i*3u+k] = i;
      vnext[(size_t)i*3u+k] = vh[vid];
      vh[vid] = (int)(i*3+k);
    }
  }

  for (i = 0; i < n; i++) {
    const float *ni = recv + (size_t)i*16u + 9; /* 顶点法线 */
    if (recv[(size_t)i*16u+15] > 0.5f) { /* 发光面保持原�?*/
      for (k = 0; k < 3; k++)
        for (int c = 0; c < 3; c++) vertIrr[(size_t)i*9u+(size_t)k*3u+c] = faceIrr[(size_t)i*3u+c];
      continue;
    }
    for (k = 0; k < 3; k++) {
      int vid = id[(size_t)i*3u+k], e;
      double wr = 0.0, wg = 0.0, wb = 0.0, wa = 0.0;
      for (e = vh[vid]; e >= 0; e = vnext[e]) {
        int f = vface[e];
        const float *nf;
        float dot, a;
        if (recv[(size_t)f*16u+15] > 0.5f) continue; /* 发光面不扩散 */
        nf = recv + (size_t)f*16u + 9;
        dot = ni[0]*nf[0] + ni[1]*nf[1] + ni[2]*nf[2];
        if (dot < cosCrease) continue;
        a = area[f];
        wr += faceIrr[(size_t)f*3u+0] * a;
        wg += faceIrr[(size_t)f*3u+1] * a;
        wb += faceIrr[(size_t)f*3u+2] * a;
        wa += a;
      }
      for (int c = 0; c < 3; c++) {
        double orig = faceIrr[(size_t)i*3u+c];
        double avg = wa > 0.0 ? (c==0 ? wr/wa : (c==1 ? wg/wa : wb/wa)) : orig;
        vertIrr[(size_t)i*9u+(size_t)k*3u+c] = (float)(orig * (1.0-wgt) + avg * wgt);
      }
    }
  }
done:
  free(head); free(next); free(id); free(key);
  free(vh); free(vnext); free(vface); free(area);
}

/* radiosity 主机缓冲：不需�?D3D12 资源，结果在 end() 里直接写回顶�?ir/ig/ib */
static int sl_gpu_create_rad(void)
{
  sl_gpu_trace("rad:enter");
  if (!g.radOn)
    return 1;
  if (g.radRecv)
    return 1; /* 已建（emissiveBake 在 res 之后补开时走这里） */
  g.radCap = SL_GPU_LM_MAX_TRIS;
  g.radRecv = (float *)malloc((size_t)g.radCap * 16u * sizeof(float));
  g.radOut = (float *)malloc((size_t)g.radCap * 3u * sizeof(float));
  g.radVOut = (float *)malloc((size_t)g.radCap * 9u * sizeof(float));
  g.radCache = (float *)malloc((size_t)g.radCap * 9u * sizeof(float));
  g.radCacheValid = 0;
  g.radCacheHash = 0;
  g.radCacheBounce = -1;
  g.radVPtr = (SlGpuVert **)malloc((size_t)g.radCap * sizeof(SlGpuVert *));
  g.dynOut = (float *)malloc((size_t)g.radCap * 3u * sizeof(float));
  g.dynEmitCap = 512;
  g.dynEmit = (float *)malloc((size_t)g.dynEmitCap * 9u * sizeof(float));
  g.godEmitCap = 4096;
  g.godEmit = (float *)malloc((size_t)g.godEmitCap * 9u * sizeof(float));
  if (!g.radRecv || !g.radOut || !g.radVOut || !g.radCache || !g.radVPtr || !g.dynOut || !g.dynEmit ||
      !g.godEmit)
    return sl_gpu_fail("RadiosityHostAlloc");
  return 1;
}

/* radiosity 缓存哈希：对 recv+emit 的浮点位模式�?FNV-1a�?
   场景每帧重建顶点但内容不变时哈希相同 �?直接回填上次结果，不重烤�?
   几何移动、光源变化、面数变化都会让哈希�?�?自动重烤�?*/
static unsigned long long sl_gpu_rad_hash(const float *recv, int recvN,
                                          const float *emit, int emitN)
{
  unsigned long long h = 1469598103934665603ULL;
  const unsigned char *p = (const unsigned char *)recv;
  size_t n = (size_t)recvN * 16u * sizeof(float), i;
  for (i = 0; i < n; i++) { h ^= p[i]; h *= 1099511628211ULL; }
  p = (const unsigned char *)emit;
  n = (size_t)emitN * 9u * sizeof(float);
  for (i = 0; i < n; i++) { h ^= p[i]; h *= 1099511628211ULL; }
  h ^= (unsigned long long)recvN * 2654435761u;
  h ^= (unsigned long long)emitN << 32;
  return h;
}

/* ---------------- AO 资源�?x 深度 + R16_FLOAT 贴图 + 回读/上传 ----------------
 * 深度必须是单采样：D3D12 �?ResolveSubresource 只支持颜色格式，MSAA 深度取不出来�?
 * AO 贴图�?R16_FLOAT 而不�?R32_FLOAT：half 一定能线性过滤，R32_FLOAT �?
 * filter 支持要看设备（有的只�?point），�?AO �?0..1 的平滑量，half 精度足够�?
 */
static int sl_gpu_create_ao(void)
{
  D3D12_RESOURCE_DESC td = {0};
  D3D12_HEAP_PROPERTIES hp = {0};
  D3D12_CLEAR_VALUE cv = {0};
  D3D12_DEPTH_STENCIL_VIEW_DESC dv = {0};
  D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
  D3D12_RESOURCE_DESC bd = {0};
  D3D12_CPU_DESCRIPTOR_HANDLE d2;
  UINT64 total;
  size_t n;

  if (g.fbW < 8 || g.fbH < 8)
    return 1;
  /* AO 分辨率 = 深度预通道分辨率（半分辨率，封顶 SEED_GPU_AO_MAXW 默认 960）。
     即使 g.aoOn==0 也创建 1x 深度与 SRV 槽 15，避免关闭 AO 时体积雾缺深度图。 */
  g.aoW = g.fbW / 2 > 1 ? g.fbW / 2 : 1;
  g.aoH = g.fbH / 2 > 1 ? g.fbH / 2 : 1;
  {
    const char *cap = getenv("SEED_GPU_AO_MAXW");
    int maxW = cap ? atoi(cap) : 960;
    if (maxW > 0 && g.aoW > maxW) {
      g.aoH = (g.aoH * maxW + g.aoW - 1) / g.aoW;
      g.aoW = maxW;
    }
  }
  g.depthW = g.aoW;
  g.depthH = g.aoH;

  /* 1x 深度（DSV 用 D32_FLOAT，SRV/复制按 R32_FLOAT 走） */
  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = (UINT64)g.depthW;
  td.Height = (UINT)g.depthH;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_R32_TYPELESS;
  td.SampleDesc.Count = 1;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL;
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  cv.Format = DXGI_FORMAT_D32_FLOAT;
  cv.DepthStencil.Depth = 1.0f;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                  D3D12_RESOURCE_STATE_DEPTH_WRITE, &cv,
                                                  &IID_ID3D12Resource, (void **)&g.aoDepth)))
    return sl_gpu_fail("CreateAoDepth");
  g.dsvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.dsvHeap, &d2);
  d2.ptr += (SIZE_T)2 * g.dsvSize;
  g.aoDepthDsv = d2;
  dv.Format = DXGI_FORMAT_D32_FLOAT;
  dv.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2D;
  ID3D12Device_CreateDepthStencilView(g.dev, g.aoDepth, &dv, g.aoDepthDsv);
  g.aoDepthState = D3D12_RESOURCE_STATE_DEPTH_WRITE;

  /* 深度 SRV（槽 15）：体积雾 ray march 与原生 SSAO 共用 */
  {
    D3D12_SHADER_RESOURCE_VIEW_DESC ds = {0};
    ds.Format = DXGI_FORMAT_R32_FLOAT;
    ds.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
    ds.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    ds.Texture2D.MipLevels = 1;
    ID3D12Device_CreateShaderResourceView(g.dev, g.aoDepth, &ds, g.srvCpu[15]);
  }

  if (!g.aoOn)
    return 1;

  /* AO 主贴图（R16_FLOAT，SRV 槽 14）；原生模式允许作为 RenderTarget 直接写入 */
  td.Width = (UINT64)g.aoW;
  td.Height = (UINT)g.aoH;
  td.Format = DXGI_FORMAT_R16_FLOAT;
  td.Flags = g_aoUseCuda ? D3D12_RESOURCE_FLAG_NONE : D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                  D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE, NULL,
                                                  &IID_ID3D12Resource, (void **)&g.aoTex)))
    return sl_gpu_fail("CreateAoTex");
  sv.Format = DXGI_FORMAT_R16_FLOAT;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture2D.MipLevels = 1;
  ID3D12Device_CreateShaderResourceView(g.dev, g.aoTex, &sv, g.srvCpu[14]);
  g.aoTexState = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;

  if (!g_aoUseCuda) {
    /* 原生 D3D12 SSAO 乒乓靶（SRV 槽 20）+ 2 槽 RTV 堆 */
    D3D12_DESCRIPTOR_HEAP_DESC dh = {0};
    UINT inc;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                    D3D12_RESOURCE_STATE_RENDER_TARGET, NULL,
                                                    &IID_ID3D12Resource, (void **)&g.aoTemp)))
      return sl_gpu_fail("CreateAoTemp");
    ID3D12Device_CreateShaderResourceView(g.dev, g.aoTemp, &sv, g.srvCpu[20]);
    g.aoTempState = D3D12_RESOURCE_STATE_RENDER_TARGET;

    dh.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
    dh.NumDescriptors = 2;
    if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &dh, &IID_ID3D12DescriptorHeap,
                                                 (void **)&g.aoRtvHeap)))
      return sl_gpu_fail("CreateAoRtvHeap");
    inc = ID3D12Device_GetDescriptorHandleIncrementSize(g.dev, D3D12_DESCRIPTOR_HEAP_TYPE_RTV);
    g.aoRtvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.aoRtvHeap, &g.aoRtv);
    g.aoTempRtv = g.aoRtv;
    g.aoTempRtv.ptr += (SIZE_T)inc;
    ID3D12Device_CreateRenderTargetView(g.dev, g.aoTex, NULL, g.aoRtv);
    ID3D12Device_CreateRenderTargetView(g.dev, g.aoTemp, NULL, g.aoTempRtv);
    return 1;
  }

  /* 旧 CUDA SSAO 回读/上传堆（仅 SEED_GPU_AO_CUDA=1 时分配） */
  g.aoPitch = (UINT)((((UINT64)g.depthW * 4) + 255ull) & ~255ull);
  g.aoUpPitch = (UINT)((((UINT64)g.aoW * 2) + 255ull) & ~255ull);
  total = (UINT64)g.aoPitch * (UINT64)g.depthH;

  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = total;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  bd.SampleDesc.Count = 1;
  hp.Type = D3D12_HEAP_TYPE_READBACK;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                  D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                  &IID_ID3D12Resource, (void **)&g.aoRb)))
    return sl_gpu_fail("CreateAoRb");

  bd.Width = (UINT64)g.aoUpPitch * (UINT64)g.aoH;
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                  D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                  &IID_ID3D12Resource, (void **)&g.aoUp)))
    return sl_gpu_fail("CreateAoUp");
  {
    D3D12_RANGE rr = {0, 0};
    if (FAILED(ID3D12Resource_Map(g.aoUp, 0, &rr, (void **)&g.aoUpMap)))
      return sl_gpu_fail("MapAoUp");
  }

  n = (size_t)g.aoW * (size_t)g.aoH;
  free(g.aoHost);
  free(g.depthHalf);
  free(g.aoHalf);
  g.aoHost = (float *)malloc(n * sizeof(float));
  g.depthHalf = (float *)malloc(n * sizeof(float));
  g.aoHalf = (unsigned short *)malloc(n * sizeof(unsigned short));
  if (!g.aoHost || !g.depthHalf || !g.aoHalf)
    return sl_gpu_fail("mallocAo");
  for (size_t i = 0; i < n; i++)
    g.aoHalf[i] = 0x3C00;
  for (int y = 0; y < g.aoH; y++)
    memcpy(g.aoUpMap + (size_t)y * g.aoUpPitch, g.aoHalf + (size_t)y * g.aoW,
           (size_t)g.aoW * 2);
  return 1;
}

static int sl_gpu_create_swap(int w, int h)
{
  sl_gpu_trace("swap:enter");
  IDXGIFactory4 *fac = NULL;
  DXGI_SWAP_CHAIN_DESC1 sd = {0};
  IDXGISwapChain1 *sc1 = NULL;

  if (FAILED(CreateDXGIFactory1(&IID_IDXGIFactory4, (void **)&fac)))
    return sl_gpu_fail("CreateDXGIFactory1");
  sd.Width = (UINT)w;
  sd.Height = (UINT)h;
  sd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
  sd.SampleDesc.Count = 1;
  sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
  sd.BufferCount = SL_GPU_FRAMES;
  sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
  sd.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
  sd.Scaling = DXGI_SCALING_STRETCH;
  if (FAILED(IDXGIFactory2_CreateSwapChainForHwnd((IDXGIFactory2 *)fac, (IUnknown *)g.queue, g.hwnd, &sd,
                                                NULL, NULL, &sc1))) {
    IDXGIFactory4_Release(fac);
    return sl_gpu_fail("CreateSwapChainForHwnd");
  }
  IDXGISwapChain1_QueryInterface(sc1, &IID_IDXGISwapChain3, (void **)&g.swap);
  IDXGISwapChain1_Release(sc1);
  IDXGIFactory4_MakeWindowAssociation(fac, g.hwnd, DXGI_MWA_NO_ALT_ENTER);
  IDXGIFactory4_Release(fac);

  {
    D3D12_DESCRIPTOR_HEAP_DESC hd = {0};
    hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
hd.NumDescriptors = SL_GPU_FRAMES + 8 + 1; /* +1：体积雾立方阴影�?96 片数组视�?*/
    if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &hd, &IID_ID3D12DescriptorHeap,
                                                (void **)&g.rtvHeap)))
      return sl_gpu_fail("CreateRTVHeap");
  }
  g.rtvSize = ID3D12Device_GetDescriptorHandleIncrementSize(g.dev, D3D12_DESCRIPTOR_HEAP_TYPE_RTV);

  {
    D3D12_DESCRIPTOR_HEAP_DESC hd = {0};
    hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_DSV;
    hd.NumDescriptors = 3; /* 0 = 主深度，1 = 阴影图，2 = AO �?1x 深度 */
    if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &hd, &IID_ID3D12DescriptorHeap,
                                                (void **)&g.dsvHeap)))
      return sl_gpu_fail("CreateDSVHeap");
    g.dsvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.dsvHeap, &g.dsv);
  }
  g.dsvSize = ID3D12Device_GetDescriptorHandleIncrementSize(g.dev, D3D12_DESCRIPTOR_HEAP_TYPE_DSV);

  if (!sl_gpu_create_targets())
    return 0;
  g.idx = IDXGISwapChain3_GetCurrentBackBufferIndex(g.swap);
  return 1;
}

/* ---------------------------------------------------------------- PSO */

#define SL_FMT_HDR DXGI_FORMAT_R16G16B16A16_FLOAT
#define SL_FMT_SWAP DXGI_FORMAT_R8G8B8A8_UNORM

/* 两套根签名：
 *   场景 —�?CBV + t0(纹理) + t1(阴影)，两个静态采样器（普�?+ 比较�?
 *   后处�?—�?CBV + 一张三描述符表 t0..t2（场�?/ bloom L0 / bloom L1�?
 * 分开是因为场景每个批次要�?t0 基址，后处理整帧只绑一次�?*/
static int sl_gpu_root_sigs(void)
{
  D3D12_ROOT_PARAMETER rp[13] = {0};
  D3D12_DESCRIPTOR_RANGE dr[13] = {0};
  D3D12_STATIC_SAMPLER_DESC ss[4] = {0};
  D3D12_ROOT_SIGNATURE_DESC rsd = {0};
  ID3DBlob *sig = NULL, *err = NULL;

  if (g.rootSig && g.postSig)
    return 1;

  if (!g.rootSig) {
    rp[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_CBV;
    rp[0].Descriptor.ShaderRegister = 0;
    rp[0].Descriptor.RegisterSpace = 0;
    rp[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;

    /* t5：材质自发光烘焙贴图（RGBA16F），整帧绑一次，采样器复�?smpAO�?*/
    dr[4].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[4].NumDescriptors = 1;
    dr[4].BaseShaderRegister = 5;
    dr[4].RegisterSpace = 0;
    dr[4].OffsetInDescriptorsFromTableStart = 0;
    rp[5].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[5].DescriptorTable.NumDescriptorRanges = 1;
    rp[5].DescriptorTable.pDescriptorRanges = &dr[4];
    rp[5].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* t8：逐光源立方体阴影（Texture2DArray，R32_FLOAT 距离）�?
       体积雾那套（post root signature）早就有；主 pass 原来没有，导�?
       PSMain 一采样�?CreatePSO E_INVALIDARG。聚光灯的表面遮挡要用它�?*/
    dr[5].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[5].NumDescriptors = 1;
    dr[5].BaseShaderRegister = 8;
    dr[5].RegisterSpace = 0;
    dr[5].OffsetInDescriptorsFromTableStart = 0;
    rp[6].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[6].DescriptorTable.NumDescriptorRanges = 1;
    rp[6].DescriptorTable.pDescriptorRanges = &dr[5];
    rp[6].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* t9：聚光灯 2D 阴影（深度）。单独一张图，不再借立方体图�?*/
    dr[6].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[6].NumDescriptors = 1;
    dr[6].BaseShaderRegister = 9;
    dr[6].RegisterSpace = 0;
    dr[6].OffsetInDescriptorsFromTableStart = 0;
    rp[7].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[7].DescriptorTable.NumDescriptorRanges = 1;
    rp[7].DescriptorTable.pDescriptorRanges = &dr[6];
    rp[7].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* t10：平面反射的镜像靶（半分辨率 R16G16B16A16_FLOAT）�?
       采样器直接复用静�?s2（smpAO，线�?+ CLAMP），不新增采样器�?*/
    dr[7].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[7].NumDescriptors = 1;
    dr[7].BaseShaderRegister = 10;
    dr[7].RegisterSpace = 0;
    dr[7].OffsetInDescriptorsFromTableStart = 0;
    rp[8].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[8].DescriptorTable.NumDescriptorRanges = 1;
    rp[8].DescriptorTable.pDescriptorRanges = &dr[7];
    rp[8].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* t12：切线空间法线 + 微粗糙度贴图（SRV 26..29，与 t0 同批次切换） */
    dr[8].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[8].NumDescriptors = 1;
    dr[8].BaseShaderRegister = 12;
    dr[8].RegisterSpace = 0;
    dr[8].OffsetInDescriptorsFromTableStart = 0;
    rp[9].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[9].DescriptorTable.NumDescriptorRanges = 1;
    rp[9].DescriptorTable.pDescriptorRanges = &dr[8];
    rp[9].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* t13：管状/线段自发光面光源 StructuredBuffer（SRV 30..32，VS 尘埃与 PS 高光共用） */
    dr[9].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[9].NumDescriptors = 1;
    dr[9].BaseShaderRegister = 13;
    dr[9].RegisterSpace = 0;
    dr[9].OffsetInDescriptorsFromTableStart = 0;
    rp[10].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[10].DescriptorTable.NumDescriptorRanges = 1;
    rp[10].DescriptorTable.pDescriptorRanges = &dr[9];
    rp[10].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;

    /* t14：动态点光源 StructuredBuffer（SRV 34..36，VS 阴影/尘埃 与 PS 光照共用） */
    dr[10].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[10].NumDescriptors = 1;
    dr[10].BaseShaderRegister = 14;
    dr[10].RegisterSpace = 0;
    dr[10].OffsetInDescriptorsFromTableStart = 0;
    rp[11].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[11].DescriptorTable.NumDescriptorRanges = 1;
    rp[11].DescriptorTable.pDescriptorRanges = &dr[10];
    rp[11].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;

    /* t15：动态点光源 512²×6 全向软阴影图集（SRV 33） */
    dr[11].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[11].NumDescriptors = 1;
    dr[11].BaseShaderRegister = 15;
    dr[11].RegisterSpace = 0;
    dr[11].OffsetInDescriptorsFromTableStart = 0;
    rp[12].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[12].DescriptorTable.NumDescriptorRanges = 1;
    rp[12].DescriptorTable.pDescriptorRanges = &dr[11];
    rp[12].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL; /* 尘埃的光照与阴影在 VSDust 里算，必须对 VS 可见 */

    dr[0].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[0].NumDescriptors = 1;
    dr[0].BaseShaderRegister = 0;
    dr[0].RegisterSpace = 0;
    dr[0].OffsetInDescriptorsFromTableStart = 0;
    rp[1].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[1].DescriptorTable.NumDescriptorRanges = 1;
    rp[1].DescriptorTable.pDescriptorRanges = &dr[0];
    rp[1].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    dr[1].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[1].NumDescriptors = 1;
    dr[1].BaseShaderRegister = 1;
    dr[1].RegisterSpace = 0;
    dr[1].OffsetInDescriptorsFromTableStart = 0;
    rp[2].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[2].DescriptorTable.NumDescriptorRanges = 1;
    rp[2].DescriptorTable.pDescriptorRanges = &dr[1];
    rp[2].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* AO 贴图（t3）：整帧绑一次。t2 已经被后处理�?bloomTex 占了�?
       同一个着色器源码里两个资源不能落在同一个寄存器�?*/
    dr[2].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[2].NumDescriptors = 1;
    dr[2].BaseShaderRegister = 3;
    dr[2].RegisterSpace = 0;
    dr[2].OffsetInDescriptorsFromTableStart = 0;
    rp[3].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[3].DescriptorTable.NumDescriptorRanges = 1;
    rp[3].DescriptorTable.pDescriptorRanges = &dr[2];
    rp[3].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 烘焙光照贴图（t4）：整帧绑一次，采样器复�?smpAO（线�?+ CLAMP）�?*/
    dr[3].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[3].NumDescriptors = 1;
    dr[3].BaseShaderRegister = 4;
    dr[3].RegisterSpace = 0;
    dr[3].OffsetInDescriptorsFromTableStart = 0;
    rp[4].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[4].DescriptorTable.NumDescriptorRanges = 1;
    rp[4].DescriptorTable.pDescriptorRanges = &dr[3];
    rp[4].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 场景采样器：地面以极掠射角铺开，各向异�?8x 才能保住远处的网格线�?
       否则 mip 等级按最长边选，横向细节被过度模糊成一片�?*/
    ss[0].Filter = D3D12_FILTER_ANISOTROPIC;
    ss[0].AddressU = D3D12_TEXTURE_ADDRESS_MODE_WRAP;
    ss[0].AddressV = D3D12_TEXTURE_ADDRESS_MODE_WRAP;
    ss[0].AddressW = D3D12_TEXTURE_ADDRESS_MODE_WRAP;
    ss[0].MipLODBias = 0.0f;
    ss[0].MaxAnisotropy = 8;
    ss[0].ComparisonFunc = D3D12_COMPARISON_FUNC_ALWAYS;
    ss[0].BorderColor = D3D12_STATIC_BORDER_COLOR_OPAQUE_WHITE;
    ss[0].MinLOD = 0.0f;
    ss[0].MaxLOD = D3D12_FLOAT32_MAX;
    ss[0].ShaderRegister = 0;
    ss[0].RegisterSpace = 0;
    ss[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    ss[1].Filter = D3D12_FILTER_COMPARISON_MIN_MAG_LINEAR_MIP_POINT;
    ss[1].AddressU = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[1].AddressV = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[1].AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[1].MipLODBias = 0.0f;
    ss[1].MaxAnisotropy = 1;
    ss[1].ComparisonFunc = D3D12_COMPARISON_FUNC_LESS_EQUAL;
    ss[1].BorderColor = D3D12_STATIC_BORDER_COLOR_OPAQUE_WHITE;
    ss[1].MinLOD = 0.0f;
    ss[1].MaxLOD = D3D12_FLOAT32_MAX;
    ss[1].ShaderRegister = 1;
    ss[1].RegisterSpace = 0;
    ss[1].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* AO 采样器：屏幕空间、无 mip，线�?+ CLAMP 就够，不需要各向异�?*/
    ss[2].Filter = D3D12_FILTER_MIN_MAG_LINEAR_MIP_POINT;
    ss[2].AddressU = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[2].AddressV = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[2].AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[2].MipLODBias = 0.0f;
    ss[2].MaxAnisotropy = 1;
    ss[2].ComparisonFunc = D3D12_COMPARISON_FUNC_ALWAYS;
    ss[2].BorderColor = D3D12_STATIC_BORDER_COLOR_OPAQUE_WHITE;
    ss[2].MinLOD = 0.0f;
    ss[2].MaxLOD = D3D12_FLOAT32_MAX;
    ss[2].ShaderRegister = 2;
    ss[2].RegisterSpace = 0;
    ss[2].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* s3：PCSS 遮挡者搜索用的点采样器。深度图做双线性插值会在边缘产�?
       「介于遮挡物与背景之间」的假深度，平均遮挡深度被拉�?�?半影宽度错�?*/
    ss[3].Filter = D3D12_FILTER_MIN_MAG_MIP_POINT;
    ss[3].AddressU = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[3].AddressV = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[3].AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[3].MipLODBias = 0.0f;
    ss[3].MaxAnisotropy = 1;
    ss[3].ComparisonFunc = D3D12_COMPARISON_FUNC_ALWAYS;
    ss[3].BorderColor = D3D12_STATIC_BORDER_COLOR_OPAQUE_WHITE;
    ss[3].MinLOD = 0.0f;
    ss[3].MaxLOD = 0.0f;
    ss[3].ShaderRegister = 3;
    ss[3].RegisterSpace = 0;
    ss[3].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL; /* VSDust 采点光源立方阴影也用它，与 rp[12] 同步放开 */

    rsd.NumParameters = 13;
    rsd.pParameters = rp;
    rsd.NumStaticSamplers = 4;
    rsd.pStaticSamplers = ss;
    rsd.Flags = D3D12_ROOT_SIGNATURE_FLAG_ALLOW_INPUT_ASSEMBLER_INPUT_LAYOUT;

    if (FAILED(D3D12SerializeRootSignature(&rsd, D3D_ROOT_SIGNATURE_VERSION_1_0, &sig, &err))) {
      printf("[gpu] scene root sig: %s\n", err ? (const char *)err->lpVtbl->GetBufferPointer(err) : "?");
      return 0;
    }
    if (FAILED(ID3D12Device_CreateRootSignature(g.dev, 0, sig->lpVtbl->GetBufferPointer(sig),
                                                sig->lpVtbl->GetBufferSize(sig), &IID_ID3D12RootSignature,
                                                (void **)&g.rootSig)))
      return sl_gpu_fail("CreateRootSignature");
    sig->lpVtbl->Release(sig);
    sig = NULL;
  }

  if (!g.postSig) {
    rp[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_CBV;
    rp[0].Descriptor.ShaderRegister = 0;
    rp[0].Descriptor.RegisterSpace = 0;
    rp[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;

    for (int i = 0; i < 3; i++) {
      dr[i].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
      dr[i].NumDescriptors = 1;
      dr[i].BaseShaderRegister = (UINT)i;
      dr[i].RegisterSpace = 0;
      dr[i].OffsetInDescriptorsFromTableStart = (UINT)i;
    }
    rp[1].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[1].DescriptorTable.NumDescriptorRanges = 3;
    rp[1].DescriptorTable.pDescriptorRanges = dr;
    rp[1].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 根参�?2：阴影图 SRV（t7），体积雾做光柱遮挡�?
       不能�?t1 —�?主表已占 t0/t1/t2，D3D12 不允许寄存器重叠�?
       shader 里用 fogShadowTex(t7) 采样，与主表�?shadowMap(t1) 分开�?*/
    dr[3].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[3].NumDescriptors = 1;
    dr[3].BaseShaderRegister = 7;
    dr[3].RegisterSpace = 0;
    dr[3].OffsetInDescriptorsFromTableStart = 0;
    rp[2].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[2].DescriptorTable.NumDescriptorRanges = 1;
    rp[2].DescriptorTable.pDescriptorRanges = &dr[3];
    rp[2].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 根参�?3：深�?SRV（t6），体积雾重建世界坐标�?*/
    dr[4].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[4].NumDescriptors = 1;
    dr[4].BaseShaderRegister = 6;
    dr[4].RegisterSpace = 0;
    dr[4].OffsetInDescriptorsFromTableStart = 0;
    rp[3].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[3].DescriptorTable.NumDescriptorRanges = 1;
    rp[3].DescriptorTable.pDescriptorRanges = &dr[4];
    rp[3].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 根参�?4：逐光源立方体阴影（t8，Texture2DArray）。体积雾用它判断
       采样点到发光体之间有没有被柱�?台座挡住 —�?这才是硬边丁达尔�?*/
    dr[5].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[5].NumDescriptors = 1;
    dr[5].BaseShaderRegister = 8;
    dr[5].RegisterSpace = 0;
    dr[5].OffsetInDescriptorsFromTableStart = 0;
    rp[4].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[4].DescriptorTable.NumDescriptorRanges = 1;
    rp[4].DescriptorTable.pDescriptorRanges = &dr[5];
    rp[4].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    ss[0].Filter = D3D12_FILTER_MIN_MAG_MIP_LINEAR;
    ss[0].AddressU = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[0].AddressV = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[0].AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss[0].MipLODBias = 0.0f;
    ss[0].MaxAnisotropy = 1;
    ss[0].ComparisonFunc = D3D12_COMPARISON_FUNC_ALWAYS;
    ss[0].BorderColor = D3D12_STATIC_BORDER_COLOR_OPAQUE_WHITE;
    ss[0].MinLOD = 0.0f;
    ss[0].MaxLOD = D3D12_FLOAT32_MAX;
    ss[0].ShaderRegister = 0;
    ss[0].RegisterSpace = 0;
    ss[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* s1：比较采样器（体积雾读阴影图做光柱遮挡）。与�?rootSig �?s1 同配置�?*/
    ss[1] = ss[0];
    ss[1].Filter = D3D12_FILTER_COMPARISON_MIN_MAG_LINEAR_MIP_POINT;
    ss[1].ComparisonFunc = D3D12_COMPARISON_FUNC_LESS_EQUAL;
    ss[1].ShaderRegister = 1;

    /* t9：聚光灯 2D 阴影，体积雾里也要用它做遮挡（与表面一致）�?
       dr[6] 在主 root sig 那段已经填成 t9，这里直接复用它的地址 —�?
       千万别用局部变量取地址，出块就悬空了�?*/
    rp[5].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[5].DescriptorTable.NumDescriptorRanges = 1;
    rp[5].DescriptorTable.pDescriptorRanges = &dr[6];
    rp[5].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 根参�?6：体积雾�?3D 噪声纹理（t11�?4³ R8）。采样器 s4 �?WRAP�?
       否则 3D 坐标一�?[0,1] 就夹边，雾会在某个平面上出现一道硬边�?*/
    dr[7].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[7].NumDescriptors = 1;
    dr[7].BaseShaderRegister = 11;
    dr[7].RegisterSpace = 0;
    dr[7].OffsetInDescriptorsFromTableStart = 0;
    rp[6].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[6].DescriptorTable.NumDescriptorRanges = 1;
    rp[6].DescriptorTable.pDescriptorRanges = &dr[7];
    rp[6].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    ss[2] = ss[0];
    ss[2].AddressU = D3D12_TEXTURE_ADDRESS_MODE_WRAP;
    ss[2].AddressV = D3D12_TEXTURE_ADDRESS_MODE_WRAP;
    ss[2].AddressW = D3D12_TEXTURE_ADDRESS_MODE_WRAP;
    ss[2].ShaderRegister = 4;
    ss[2].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* s3 = 点采样。体积雾读深度必须用它：线性过滤会把地�?墙的深度阶跃插成假位置，
       雾的积分长度在那条棱上突�?�?屏幕上一条水平亮带。主 pass �?smpPoint �?s3�?
       �?post root signature 原来只有 s0/s1/s4，PSGodRay 一引用�?CreatePSO 失败�?*/
    ss[3] = ss[0];
    ss[3].Filter = D3D12_FILTER_MIN_MAG_MIP_POINT;
    ss[3].MaxLOD = 0.0f;
    ss[3].ShaderRegister = 3;
    ss[3].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 根参数 7：管状/线段面光源（t13），供 PSGodRay 做真实 3D 管状体积雾散射 */
    dr[9].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[9].NumDescriptors = 1;
    dr[9].BaseShaderRegister = 13;
    dr[9].RegisterSpace = 0;
    dr[9].OffsetInDescriptorsFromTableStart = 0;
    rp[7].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[7].DescriptorTable.NumDescriptorRanges = 1;
    rp[7].DescriptorTable.pDescriptorRanges = &dr[9];
    rp[7].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 根参数 8/9：动态点光源缓冲(t14) + 点光源 512²×6 立方阴影(t15)，供 PSGodRay 做全向 360° 体积丁达尔 */
    dr[10].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[10].NumDescriptors = 1;
    dr[10].BaseShaderRegister = 14;
    dr[10].RegisterSpace = 0;
    dr[10].OffsetInDescriptorsFromTableStart = 0;
    rp[8].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[8].DescriptorTable.NumDescriptorRanges = 1;
    rp[8].DescriptorTable.pDescriptorRanges = &dr[10];
    rp[8].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    dr[11].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[11].NumDescriptors = 1;
    dr[11].BaseShaderRegister = 15;
    dr[11].RegisterSpace = 0;
    dr[11].OffsetInDescriptorsFromTableStart = 0;
    rp[9].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[9].DescriptorTable.NumDescriptorRanges = 1;
    rp[9].DescriptorTable.pDescriptorRanges = &dr[11];
    rp[9].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    rsd.NumParameters = 10;
    rsd.pParameters = rp;
    rsd.NumStaticSamplers = 4;
    rsd.pStaticSamplers = ss;
    rsd.Flags = D3D12_ROOT_SIGNATURE_FLAG_ALLOW_INPUT_ASSEMBLER_INPUT_LAYOUT;

    if (FAILED(D3D12SerializeRootSignature(&rsd, D3D_ROOT_SIGNATURE_VERSION_1_0, &sig, &err))) {
      printf("[gpu] post root sig: %s\n", err ? (const char *)err->lpVtbl->GetBufferPointer(err) : "?");
      return 0;
    }
    if (FAILED(ID3D12Device_CreateRootSignature(g.dev, 0, sig->lpVtbl->GetBufferPointer(sig),
                                                sig->lpVtbl->GetBufferSize(sig), &IID_ID3D12RootSignature,
                                                (void **)&g.postSig)))
      return sl_gpu_fail("CreatePostRootSignature");
    sig->lpVtbl->Release(sig);
  }
  if (err)
    err->lpVtbl->Release(err);
  return 1;
}

/* 通用 PSO 构造：nRt=0 时是纯深�?pass（阴影）�?*/
static int g_pso_cull_override = -1; /* -1 = 跟随 SEED_GPU_CULL�?/1/2 = 强制 NONE/BACK/FRONT */
/* 着色器字节码缓存：同一 entry+profile 只编译一次，避免 PSMain×5 / VSMain×9 / VSFull×9 重复 D3DCompile */
typedef struct {
  const char *entry;
  const char *profile;
  ID3DBlob *blob;
} SlShaderCacheEntry;
static SlShaderCacheEntry g_shCache[48];
static int g_shCacheN = 0;

extern char *sl_win32_exe_dir(void);

/* 着色器字节码磁盘缓存：D3DCompile 的 DXBC 跨进程复用。
   ID3D12PipelineLibrary 的 LoadGraphicsPipeline 在本机驱动上会卡死，
   所以跨进程缓存改用「编译器产物」而不是「驱动 PSO」：文件头带源哈希，
   HLSL 改动后自动失效，不会读到过期字节码。 */
static unsigned sl_sh_hash32(const char *s)
{
  unsigned h = 2166136261u;
  while (*s) {
    h ^= (unsigned char)*s++;
    h *= 16777619u;
  }
  return h;
}

static void sl_sh_disk_path(char *out, size_t n, const char *entry, const char *profile)
{
  char dir[520];
  const char *exe = sl_win32_exe_dir();
  snprintf(dir, sizeof(dir), "%s/seed_shadercache", (exe && exe[0]) ? exe : ".");
  CreateDirectoryA(dir, NULL);
  snprintf(out, n, "%s/%s_%s.cso", dir, entry, profile);
}

static ID3DBlob *sl_gpu_compile_cached(const char *entry, const char *profile)
{
  int i;
  ID3DBlob *b = NULL, *err = NULL;
  for (i = 0; i < g_shCacheN; i++) {
    if (strcmp(g_shCache[i].entry, entry) == 0 && strcmp(g_shCache[i].profile, profile) == 0)
      return g_shCache[i].blob;
  }
  {
    char path[640];
    unsigned hh = sl_sh_hash32(kHLSL);
    if (g_shDiskCache) {
      sl_sh_disk_path(path, sizeof(path), entry, profile);
      {
        FILE *fp = fopen(path, "rb");
        if (fp) {
          unsigned fh = 0, fsz = 0;
          if (fread(&fh, 4, 1, fp) == 1 && fread(&fsz, 4, 1, fp) == 1 && fh == hh &&
              fsz > 0 && fsz < (16u << 20)) {
            if (SUCCEEDED(D3DCreateBlob((SIZE_T)fsz, &b))) {
              if (fread(b->lpVtbl->GetBufferPointer(b), 1, (size_t)fsz, fp) == (size_t)fsz) {
                fclose(fp);
                if (g_shCacheN < 48) {
                  g_shCache[g_shCacheN].entry = entry;
                  g_shCache[g_shCacheN].profile = profile;
                  g_shCache[g_shCacheN].blob = b;
                  g_shCacheN++;
                }
                return b;
              }
              b->lpVtbl->Release(b);
              b = NULL;
            }
          }
          fclose(fp);
        }
      }
    }
  }
  if (FAILED(D3DCompile(kHLSL, strlen(kHLSL), "seed.hlsl", NULL, NULL, entry, profile,
                        D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &b, &err))) {
    printf("[gpu] %s %s: %s\n", profile, entry,
           err ? (const char *)err->lpVtbl->GetBufferPointer(err) : "?");
    fflush(stdout);
    if (err)
      err->lpVtbl->Release(err);
    return NULL;
  }
  if (err)
    err->lpVtbl->Release(err);
  if (g_shDiskCache && b) {
    char path[640];
    unsigned hh = sl_sh_hash32(kHLSL);
    unsigned fsz = (unsigned)b->lpVtbl->GetBufferSize(b);
    sl_sh_disk_path(path, sizeof(path), entry, profile);
    {
      FILE *fp = fopen(path, "wb");
      if (fp) {
        fwrite(&hh, 4, 1, fp);
        fwrite(&fsz, 4, 1, fp);
        fwrite(b->lpVtbl->GetBufferPointer(b), 1, (size_t)fsz, fp);
        fclose(fp);
      }
    }
  }
  if (g_shCacheN < 48) {
    g_shCache[g_shCacheN].entry = entry;
    g_shCache[g_shCacheN].profile = profile;
    g_shCache[g_shCacheN].blob = b;
    g_shCacheN++;
  }
  return b;
}

static int sl_gpu_make_pso(ID3D12PipelineState **out, const char *vsName, const char *psName, UINT nRt,
                           DXGI_FORMAT fmt, int depthTest, int depthWrite, int blend,
                           ID3D12RootSignature *sig, UINT samples)
{
  ID3DBlob *vs = NULL, *ps = NULL;
  D3D12_GRAPHICS_PIPELINE_STATE_DESC pd = {0};
  D3D12_INPUT_ELEMENT_DESC ie[7];
  D3D12_RASTERIZER_DESC rast = {0};
  D3D12_BLEND_DESC bd = {0};
  D3D12_DEPTH_STENCIL_DESC ds = {0};

  if (*out)
    return 1;
  sl_gpu_trace("pso-enter");
  sl_gpu_trace(psName ? psName : vsName);

  vs = sl_gpu_compile_cached(vsName, "vs_5_0");
  if (!vs)
    return 0;
  if (psName) {
    ps = sl_gpu_compile_cached(psName, "ps_5_0");
    if (!ps)
      return 0;
  }

  ie[0].SemanticName = "POSITION"; ie[0].SemanticIndex = 0; ie[0].Format = DXGI_FORMAT_R32G32B32_FLOAT;
  ie[0].InputSlot = 0; ie[0].AlignedByteOffset = 0;
  ie[0].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA; ie[0].InstanceDataStepRate = 0;
  ie[1].SemanticName = "NORMAL"; ie[1].SemanticIndex = 0; ie[1].Format = DXGI_FORMAT_R32G32B32_FLOAT;
  ie[1].InputSlot = 0; ie[1].AlignedByteOffset = 12;
  ie[1].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA; ie[1].InstanceDataStepRate = 0;
  ie[2].SemanticName = "TEXCOORD"; ie[2].SemanticIndex = 0; ie[2].Format = DXGI_FORMAT_R32G32_FLOAT;
  ie[2].InputSlot = 0; ie[2].AlignedByteOffset = 24;
  ie[2].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA; ie[2].InstanceDataStepRate = 0;
  ie[3].SemanticName = "COLOR"; ie[3].SemanticIndex = 0; ie[3].Format = DXGI_FORMAT_R32G32B32A32_FLOAT;
  ie[3].InputSlot = 0; ie[3].AlignedByteOffset = 32;
  ie[3].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA; ie[3].InstanceDataStepRate = 0;
  ie[4].SemanticName = "TEXCOORD"; ie[4].SemanticIndex = 1; ie[4].Format = DXGI_FORMAT_R32G32B32A32_FLOAT;
  ie[4].InputSlot = 0; ie[4].AlignedByteOffset = 48;
  ie[4].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA; ie[4].InstanceDataStepRate = 0;
  ie[5].SemanticName = "TEXCOORD"; ie[5].SemanticIndex = 2; ie[5].Format = DXGI_FORMAT_R32G32_FLOAT;
  ie[5].InputSlot = 0; ie[5].AlignedByteOffset = 64;
  ie[5].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA; ie[5].InstanceDataStepRate = 0;
  /* 面到面辐照度：TEXCOORD3 = ir/ig/ib @ 72/76/80，共 12 字节�?*/
  ie[6].SemanticName = "TEXCOORD"; ie[6].SemanticIndex = 3; ie[6].Format = DXGI_FORMAT_R32G32B32_FLOAT;
  ie[6].InputSlot = 0; ie[6].AlignedByteOffset = 72;
  ie[6].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA; ie[6].InstanceDataStepRate = 0;

  rast.FillMode = D3D12_FILL_MODE_SOLID;
  /* 背面剔除：默�?NONE 是为了兼容「绕序不确定」的老场景（封闭房间内表�?
     的绕序可能与朝内法线相反）。但 NONE 意味着双面渲染 —�?墙的前后两层
     都会被画出来，厚度失效，站在室外也能看到被照亮的内壁�?
     SEED_GPU_CULL=1 开 BACK�?2 开 FRONT，用�?A/B 验证�?*/
  {
    const char *cm = getenv("SEED_GPU_CULL");
    int cmode = cm ? atoi(cm) : 0;
    /* 平面反射的镜像矩�?det = -1，会把绕序整体翻过来：场景一开 BACK/FRONT�?
       镜像 pass 就必须用相反的模式，否则整个倒影被剔光（静默失效）�?
       build_psos 里建镜像 PSO 之前�?g_pso_cull_override 设成翻转值即可�?*/
    if (g_pso_cull_override >= 0)
      cmode = g_pso_cull_override;
    rast.CullMode = cmode == 1 ? D3D12_CULL_MODE_BACK
                  : cmode == 2 ? D3D12_CULL_MODE_FRONT
                  : D3D12_CULL_MODE_NONE;
  }
  rast.FrontCounterClockwise = FALSE;
  rast.DepthClipEnable = TRUE;

  bd.AlphaToCoverageEnable = FALSE;
  bd.IndependentBlendEnable = FALSE;
  bd.RenderTarget[0].BlendEnable = blend ? TRUE : FALSE;
  /* blend=2：加法混合，bloom 上采样用。写多少加多少，不能把目标已有的
     下采样内容乘掉；SRC_ALPHA/INV_SRC_ALPHA �?HUD 那类半透明叠加用的�?*/
  bd.RenderTarget[0].SrcBlend = blend >= 2 ? D3D12_BLEND_ONE : D3D12_BLEND_SRC_ALPHA;
  bd.RenderTarget[0].DestBlend = blend >= 2 ? D3D12_BLEND_ONE : D3D12_BLEND_INV_SRC_ALPHA;
  bd.RenderTarget[0].BlendOp = D3D12_BLEND_OP_ADD;
  bd.RenderTarget[0].SrcBlendAlpha = D3D12_BLEND_ONE;
  bd.RenderTarget[0].DestBlendAlpha = blend >= 2 ? D3D12_BLEND_ONE : D3D12_BLEND_INV_SRC_ALPHA;
  bd.RenderTarget[0].BlendOpAlpha = D3D12_BLEND_OP_ADD;
  /* blend=3：MIN 混合（体积雾光源立方阴影用）。目标清�?1e4，每个片元写距离�?
     MIN 自动留下最近遮挡物 —�?这样 96 个面可以共用一次提交、不要深度靶�?
     也不要逐面清屏。SrcBlend/DestBlend �?MIN 下被忽略�?*/
  if (blend == 3) {
    bd.RenderTarget[0].BlendEnable = TRUE;
    bd.RenderTarget[0].SrcBlend = D3D12_BLEND_ONE;
    bd.RenderTarget[0].DestBlend = D3D12_BLEND_ONE;
    bd.RenderTarget[0].BlendOp = D3D12_BLEND_OP_MIN;
    bd.RenderTarget[0].SrcBlendAlpha = D3D12_BLEND_ONE;
    bd.RenderTarget[0].DestBlendAlpha = D3D12_BLEND_ONE;
    bd.RenderTarget[0].BlendOpAlpha = D3D12_BLEND_OP_MIN;
  }
  bd.RenderTarget[0].RenderTargetWriteMask = D3D12_COLOR_WRITE_ENABLE_ALL;

  ds.DepthEnable = depthTest ? TRUE : FALSE;
  ds.DepthWriteMask = depthWrite ? D3D12_DEPTH_WRITE_MASK_ALL : D3D12_DEPTH_WRITE_MASK_ZERO;
  ds.DepthFunc = D3D12_COMPARISON_FUNC_LESS;
  ds.StencilEnable = FALSE;

  pd.pRootSignature = sig;
  pd.VS.pShaderBytecode = vs->lpVtbl->GetBufferPointer(vs);
  pd.VS.BytecodeLength = vs->lpVtbl->GetBufferSize(vs);
  if (ps) {
    pd.PS.pShaderBytecode = ps->lpVtbl->GetBufferPointer(ps);
    pd.PS.BytecodeLength = ps->lpVtbl->GetBufferSize(ps);
  }
  pd.BlendState = bd;
  pd.SampleMask = UINT_MAX;
  pd.RasterizerState = rast;
  pd.DepthStencilState = ds;
  pd.InputLayout.pInputElementDescs = ie;
  pd.InputLayout.NumElements = 7;
  pd.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
  pd.NumRenderTargets = nRt;
  for (UINT i = 0; i < 8; i++)
    pd.RTVFormats[i] = i < nRt ? fmt : DXGI_FORMAT_UNKNOWN;
  pd.DSVFormat = depthTest ? DXGI_FORMAT_D32_FLOAT : DXGI_FORMAT_UNKNOWN;
  pd.SampleDesc.Count = samples < 1 ? 1 : samples; /* 必须与渲染靶一�?*/
  pd.NodeMask = 0;
  pd.Flags = D3D12_PIPELINE_STATE_FLAG_NONE;

  HRESULT hrPso = E_FAIL;
  {
    char psoName[192];
    wchar_t wpso[192];
    snprintf(psoName, sizeof(psoName), "%s|%s|rt%u|f%u|d%d%d|b%d|s%u",
             vsName, psName ? psName : "-", (unsigned)nRt, (unsigned)fmt, depthTest,
             depthWrite, blend, (unsigned)samples);
    MultiByteToWideChar(CP_UTF8, 0, psoName, -1, wpso, 192);
    /* 1) 先查磁盘库：命中直接复用驱动编译结果 */
    if (g_psoLib)
      hrPso = ID3D12PipelineLibrary_LoadGraphicsPipeline(g_psoLib, wpso, &pd,
                                                         &IID_ID3D12PipelineState, (void **)out);
    /* 2) 未命中则正常编译并存入库 */
    if (FAILED(hrPso)) {
      hrPso = ID3D12Device_CreateGraphicsPipelineState(g.dev, &pd, &IID_ID3D12PipelineState,
                                                       (void **)out);
      if (SUCCEEDED(hrPso) && g_psoLib)
        ID3D12PipelineLibrary_StorePipeline(g_psoLib, wpso, *out);
    }
  }
  if (FAILED(hrPso)) {
    printf("[gpu] CreatePSO %s/%s failed hr=0x%08x sizeofVert=%u\n",
           vsName, psName ? psName : "-", (unsigned)hrPso, (unsigned)sizeof(SlGpuVert));
    fflush(stdout);
    return 0;
  }
  return 1;
}

static int sl_gpu_build_psos(void)
{
  sl_gpu_trace("psos:enter");
  /* 只有画进场景 MSAA 靶的三个 PSO �?g_msaa；后处理、阴影图、NDC/HUD 全是单采样�?*/
  if (!sl_gpu_root_sigs())
    return 0;
  if (!sl_gpu_make_pso(&g.pso, "VSMain", "PSMain", 1, SL_FMT_HDR, 1, 1, 0, g.rootSig,
                       (UINT)g_msaa))
    return 0;
  if (!sl_gpu_make_pso(&g.psoBlend, "VSMain", "PSMain", 1, SL_FMT_HDR, 1, 0, 1, g.rootSig,
                       (UINT)g_msaa))
    return 0;
  /* blend=2 �?ONE/ONE 加法，写 HDR 靶；火焰靠它累积出高亮核心喂�?bloom */
  if (!sl_gpu_make_pso(&g.psoAdd, "VSMain", "PSMain", 1, SL_FMT_HDR, 1, 0, 2, g.rootSig,
                       (UINT)g_msaa))
    return 0;
  if (!sl_gpu_make_pso(&g.psoShadow, "VSShadow", NULL, 0, DXGI_FORMAT_UNKNOWN, 1, 1, 0, g.rootSig,
                       1))
    return 0;
  /* AO 深度预通道：单采样、只写深度、用 viewProj�?
     MSAA 深度没法 resolve（D3D12 �?ResolveSubresource 只支持颜色）�?
     所�?AO 的深度来源必须是独立�?1x 目标�?*/
  if (!sl_gpu_make_pso(&g.psoDepth, "VSDepth", NULL, 0, DXGI_FORMAT_UNKNOWN, 1, 1, 0, g.rootSig,
                       1))
    return 0;
  /* 逐光源立方体阴影：多实例版。一�?DrawInstanced 渲完 nSh*6 个面�?
     依赖 SV_RenderTargetArrayIndex + MIN 混合（无深度靶、无逐面清屏）�?*/
  /* 聚光�?2D 阴影：R32_FLOAT 颜色�?+ MIN 混合，PS 写米制距离�?*/
  if (!sl_gpu_make_pso(&g.psoSpot2D, "VSGodSpot", "PSGodSpot", 1,
                       DXGI_FORMAT_R32_FLOAT, 0, 0, 3, g.rootSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoGodShadowMI, "VSGodShadowMI", "PSGodShadowMI", 1,
                       DXGI_FORMAT_R32_FLOAT, 0, 0, 3, g.rootSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoPtShadow, "VSPtShadow", "PSGodShadowMI", 1,
                       DXGI_FORMAT_R32_FLOAT, 0, 0, 3, g.rootSig, 1))
    return 0;
  /* 平面反射：同一�?VS/光照，PS 换成 PSMirrorY（Y 平面�?PSMirrorX（X 平面），
     �?discard 裁掉镜面另一侧的几何。镜像靶�?1x，所�?samples 必须�?1
     （主场景 PSO �?g_msaa，不能复用）。每套两个混合状态：不透明 + 加法�?
     让发光体/火焰也进倒影。天空也要单采样版本，否则倒影里那一�?天空"射不出来�?
     背面剔除在这里翻转到相反模式（镜像矩�?det<0），�?make_pso 里的注释�?*/
  {
    const char *cm = getenv("SEED_GPU_CULL");
    int cmode = cm ? atoi(cm) : 0;
    g_pso_cull_override = cmode == 1 ? 2 : (cmode == 2 ? 1 : 0);
    if (!sl_gpu_make_pso(&g.psoMirrorY, "VSMain", "PSMirrorY", 1, SL_FMT_HDR, 1, 1, 0, g.rootSig, (UINT)g_msaa))
      return 0;
    if (!sl_gpu_make_pso(&g.psoMirrorYAdd, "VSMain", "PSMirrorY", 1, SL_FMT_HDR, 1, 0, 2, g.rootSig, (UINT)g_msaa))
      return 0;
    if (!sl_gpu_make_pso(&g.psoMirrorX, "VSMain", "PSMirrorX", 1, SL_FMT_HDR, 1, 1, 0, g.rootSig, (UINT)g_msaa))
      return 0;
    if (!sl_gpu_make_pso(&g.psoMirrorXAdd, "VSMain", "PSMirrorX", 1, SL_FMT_HDR, 1, 0, 2, g.rootSig, (UINT)g_msaa))
      return 0;
    g_pso_cull_override = -1;
  }
  if (!sl_gpu_make_pso(&g.psoMirrorSky, "VSFull", "PSSky", 1, SL_FMT_HDR, 0, 0, 0, g.rootSig, (UINT)g_msaa))
    return 0;
  /* 尘埃粒子：没有顶点布局（VS 只用 SV_VertexID/SV_InstanceID），
     depthTest=1 让几何能挡住它，depthWrite=0 + blend=2（加法）叠进 scene HDR�?
     画进 scene 而不�?bloom L0：合成时 bloom 会自然把它晕开，不用做 1/bloom 预补偿�?*/
  if (!sl_gpu_make_pso(&g.psoDust, "VSDust", "PSDust", 1, SL_FMT_HDR, 1, 0, 2, g.rootSig,
                       (UINT)g_msaa))
    return 0;
  if (!sl_gpu_make_pso(&g.psoSky, "VSFull", "PSSky", 1, SL_FMT_HDR, 0, 0, 0, g.rootSig,
                       (UINT)g_msaa))
    return 0;
  if (!sl_gpu_make_pso(&g.psoDownFirst, "VSFull", "PSDownFirst", 1, SL_FMT_HDR, 0, 0, 0, g.postSig,
                       1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoDown, "VSFull", "PSDown", 1, SL_FMT_HDR, 0, 0, 0, g.postSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoUp, "VSFull", "PSUp", 1, SL_FMT_HDR, 0, 0, 2, g.postSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoGodRay, "VSFull", "PSGodRay", 1, SL_FMT_HDR, 0, 0, 0, g.postSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoGodBlur, "VSFull", "PSGodBlur", 1, SL_FMT_HDR, 0, 0, 2, g.postSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoMirrorBlur, "VSFull", "PSMirrorBlur", 1, SL_FMT_HDR, 0, 0, 0, g.postSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoAoRaw, "VSFull", "PSSAORaw", 1, DXGI_FORMAT_R16_FLOAT, 0, 0, 0,
                       g.postSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoAoBlur, "VSFull", "PSSAOBlur", 1, DXGI_FORMAT_R16_FLOAT, 0, 0, 0,
                       g.postSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoComposite, "VSFull", "PSComposite", 1, SL_FMT_SWAP, 0, 0, 0, g.postSig,
                       1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoNdc, "VSMain", "PSMain", 1, SL_FMT_SWAP, 0, 0, 0, g.rootSig, 1))
    return 0;
  if (!sl_gpu_make_pso(&g.psoNdcBlend, "VSMain", "PSMain", 1, SL_FMT_SWAP, 0, 0, 1, g.rootSig, 1))
    return 0;
  return 1;
}
/* ---------------------------------------------------------------- 初始�?*/


/* 临时诊断：SEED_GPU_TRACE=1 时把关键阶段写进 seed_gpu_trace.log */
static void sl_gpu_trace(const char *msg)
{
  static int on = -1;
  FILE *f;
  if (on < 0) {
    const char *e = getenv("SEED_GPU_TRACE");
    on = (e && e[0] == '1') ? 1 : 0;
  }
  if (!on)
    return;
  f = fopen("seed_gpu_trace.log", "a");
  if (!f)
    return;
  fprintf(f, "%lu %s\n", (unsigned long)GetTickCount(), msg);
  fclose(f);
}

int sl_gpu_init(void)
{
  sl_gpu_trace("init:enter");
  D3D12_COMMAND_QUEUE_DESC qd = {0};
  int i;

  if (g.inited) {
    if (g.ok && !g.swap) {
      if (sl_gpu_create_swap((int)g.fbW, (int)g.fbH))
        sl_win32_gpu_owned = 1;
    }
    return g.ok;
  }
  g.inited = 1;
  sl_gpu_cache_env();
  sl_srgb_lut_init();
  {
    const char *ac = getenv("SEED_GPU_AO_CUDA");
    const char *np = getenv("SEED_GPU_NO_PIPELINE");
    g_aoUseCuda = (ac && atoi(ac) != 0) ? 1 : 0;
    g_noPipeline = (np && atoi(np) != 0) ? 1 : 0;
  }

  g.hwnd = (HWND)sl_win32_hwnd();
  if (!g.hwnd)
    return g.ok = sl_gpu_fail("no hwnd");

  if (FAILED(D3D12CreateDevice(NULL, D3D_FEATURE_LEVEL_11_0, &IID_ID3D12Device, (void **)&g.dev)))
    return g.ok = sl_gpu_fail("D3D12CreateDevice");

  /* 采样数：默认 4x，SEED_GPU_MSAA 可覆盖（0/1 = 关）。设备不支持就逐级减半�?
     必须�?create_targets / build_psos 之前定下�?—�?两边�?SampleDesc 必须一致�?*/
  {
    const char *msEnv = getenv("SEED_GPU_MSAA");
    int want = msEnv ? atoi(msEnv) : g_msaa;
    if (want <= 1)
      want = 1;
    if (want > 8)
      want = 8;
    while (want > 1 &&
           (!sl_gpu_msaa_ok(DXGI_FORMAT_R16G16B16A16_FLOAT, (UINT)want) ||
            !sl_gpu_msaa_ok(DXGI_FORMAT_D32_FLOAT, (UINT)want)))
      want >>= 1;
    g_msaa = want;
    printf("[gpu] msaa=%dx\n", g_msaa);
  }

  qd.Type = D3D12_COMMAND_LIST_TYPE_DIRECT;
  if (FAILED(ID3D12Device_CreateCommandQueue(g.dev, &qd, &IID_ID3D12CommandQueue, (void **)&g.queue)))
    return g.ok = sl_gpu_fail("CreateCommandQueue");

  g.fbW = sl_win32_fb_w > 0 ? sl_win32_fb_w : 1280;
  g.fbH = sl_win32_fb_h > 0 ? sl_win32_fb_h : 720;

  /* CUDA SSAO：找 seed_ao.dll。找不到就把整条 AO 路径关掉，其余渲染完全不变�?
   * 搜索顺序：exe 同目�?�?当前目录 �?tools/clc（开发时直接跑）�?*/
  {
    const char *off = getenv("SEED_GPU_AO");
    if (!off || atoi(off) != 0) {
      if (!g_aoUseCuda) {
        g.aoOn = 1;
        printf("[gpu] ao: native d3d12 ssao on\n");
      } else {
      static const char *kCand[] = {"seed_ao.dll", "tools/clc/seed_ao.dll", NULL};
      for (i = 0; kCand[i] && !g_aoDll; i++)
        g_aoDll = LoadLibraryA(kCand[i]);
      if (g_aoDll) {
        g_aoFrame = (sl_ao_frame_fn)(void *)GetProcAddress(g_aoDll, "sao_frame");
        if (g_aoFrame) {
          const char *nm = "?";
          sl_ao_info_fn info = (sl_ao_info_fn)(void *)GetProcAddress(g_aoDll, "sao_info");
          if (info)
            nm = info();
          g.aoOn = 1;
          printf("[gpu] ao: cuda ssao on (%s)\n", nm);
        } else {
          printf("[gpu] ao: seed_ao.dll �?sao_frame，已关闭\n");
        }
      }
      }
      {
        const char *s = getenv("SEED_GPU_AO_STRENGTH");
        const char *r = getenv("SEED_GPU_AO_RADIUS");
        if (s)
          g_aoStrength = (float)atof(s);
        if (r)
          g_aoRadius = (float)atof(r);
        {
          const char *iv = getenv("SEED_GPU_AO_INTERVAL");
          if (iv && atoi(iv) > 0) {
            g_aoInterval = atoi(iv);
            printf("[gpu] ao interval = %d frames\n", g_aoInterval);
          }
        }
      }
    }
  }

  /* CUDA 烘焙（可选）：SEED_GPU_LM=1 方向光贴图；SEED_GPU_EM=1 材质自发光贴图�?
     两者共�?seed_lightmap.dll，DLL 不在就完全退回旧路径�?*/
  {
    const char *en = getenv("SEED_GPU_LM");
    const char *ee = getenv("SEED_GPU_EM");
    const char *er = getenv("SEED_GPU_RAD");
    const char *s;
    int wantEm = ee && atoi(ee) != 0;
    int wantRad = er && atoi(er) != 0;
    /* 物理一致发光模式：必须在 load_bake_dll 之前读（那里要据此设单面发射） */
    if ((s = getenv("SEED_GPU_EM_PHYS")) != NULL && atoi(s) != 0)
      g_emPhys = 1;
    /* 物理模式只走 radiosity，任何自发光场景都要它开着 */
    if (g_emPhys)
      wantRad = 1;
    if ((en && atoi(en) != 0) || wantEm || wantRad) {
      sl_gpu_load_bake_dll();
      if (g_lmDll) {
        if (en && atoi(en) != 0 && g_lmBake) {
          g.lmOn = 1;
          printf("[gpu] lightmap: cuda bake on\n");
        }
        if (wantEm && g_emBake) {
          g.emOn = 1;
          printf("[gpu] emissive: cuda area-light bake on\n");
        } else if (wantEm) {
          printf("[gpu] emissive: seed_lightmap.dll �?slm_bake_emis，已关闭\n");
        }
        if (wantRad && g_radBake) {
          g.radOn = 1;
          /* 默认 1 次反弹：0 次只有发光面对接收面的直接光，看不到「光在面之间反弹」，
             用户会以�?radiosity 没生效。可�?SEED_GPU_RAD_BOUNCE 覆盖�?*/
          g.radBounce = 1;
          printf("[gpu] radiosity: cuda face-to-face bake on%s\n",
                 g_emPhys ? " (em-phys: 单面发射、本体=照明同一 radiance)" : "");
        } else if (wantRad) {
          printf("[gpu] radiosity: seed_lightmap.dll �?slm_rad_bake，已关闭\n");
        }
      }
    }
    if ((s = getenv("SEED_GPU_RAD_BOUNCE")) != NULL) {
      g.radBounce = atoi(s);
      if (g.radBounce < 0) g.radBounce = 0;
      if (g.radBounce > 4) g.radBounce = 4;
    }
    if ((s = getenv("SEED_GPU_LM_RES")) != NULL) {
      g_lmRes = atoi(s);
      if (g_lmRes < 32) g_lmRes = 32;
      if (g_lmRes > 1024) g_lmRes = 1024;
    }
    if ((s = getenv("SEED_GPU_LM_STRENGTH")) != NULL)
      g_lmStrength = (float)atof(s);
    if ((s = getenv("SEED_GPU_LM_REFRESH")) != NULL)
      g.lmRefresh = atoi(s);
    if ((s = getenv("SEED_GPU_LM_DIR")) != NULL) {
      float a, b, c;
      if (sscanf(s, "%f,%f,%f", &a, &b, &c) == 3) {
        g_lmDir[0] = a; g_lmDir[1] = b; g_lmDir[2] = c;
      }
    }
    if ((s = getenv("SEED_GPU_EM_STRENGTH")) != NULL)
      g_emStrength = (float)atof(s);
    if ((s = getenv("SEED_GPU_BLOOM_SAT")) != NULL)
      g_bloomSat = atoi(s) != 0;
    if ((s = getenv("SEED_GPU_BLOOM_TH")) != NULL) {
      float th = (float)atof(s);
      if (th > 0.0f) g_bloomThreshold = th;
    }
    if ((s = getenv("SEED_GPU_BLOOM_SCATTER")) != NULL) {
      float sc = (float)atof(s);
      if (sc < 0.0f) sc = 0.0f;
      if (sc > 1.0f) sc = 1.0f;
      g_bloomScatter = sc;
      g_bloomNear = sc;
      g_bloomFar = sc * 0.73f;
    }
    if ((s = getenv("SEED_GPU_BLOOM_NEAR")) != NULL) {
      float v = (float)atof(s);
      g_bloomNear = v < 0.0f ? 0.0f : (v > 1.0f ? 1.0f : v);
    }
    if ((s = getenv("SEED_GPU_BLOOM_FAR")) != NULL) {
      float v = (float)atof(s);
      g_bloomFar = v < 0.0f ? 0.0f : (v > 1.0f ? 1.0f : v);
    }
    if ((s = getenv("SEED_GPU_GOD_STEPS")) != NULL) {
      int v = atoi(s);
      g_godSteps = v < 8 ? 8 : (v > 128 ? 128 : v);
    }
    if ((s = getenv("SEED_GPU_GOD_JIT")) != NULL) {
      int v = atoi(s);
      g_godJit = v < 0 ? 0 : (v > 6 ? 6 : v);
    }
    if ((s = getenv("SEED_GPU_GOD_AMP")) != NULL) {
      float v = (float)atof(s);
      g_godAmp = v < 0.5f ? 0.5f : (v > 4.0f ? 4.0f : v);
    }
    if ((s = getenv("SEED_GPU_GOD_HORIZ")) != NULL) {
      float v = (float)atof(s);
      g_godHoriz = v < 0.0f ? 0.0f : (v > 1.0f ? 1.0f : v);
    }
    if ((s = getenv("SEED_GPU_GOD_SIGMA")) != NULL) {
      float v = (float)atof(s);
      g_godSigma = v < 0.001f ? 0.001f : (v > 2.0f ? 2.0f : v);
    }
    /* 语义变更：旧版是�?/4 级权重」，现在整条链只输出一张图�?
       这个变量退化为总强度倍率�? = 关掉 bloom），保住旧脚本的行为�?*/
    if ((s = getenv("SEED_GPU_BLOOM_MIX")) != NULL)
      g_bloom *= (float)atof(s);
    if ((s = getenv("SEED_GPU_RAD_STRENGTH")) != NULL)
      g_radStrength = (float)atof(s);
    if ((s = getenv("SEED_GPU_EM_THRESHOLD")) != NULL) {
      g_emThreshold = (float)atof(s);
      if (g_emThreshold < 0.05f) g_emThreshold = 0.05f;
      if (g_emThreshold > 1.0f) g_emThreshold = 1.0f;
      g_emThresholdSet = 1; /* 环境变量也是显式设定，不再自动对齐 */
    }

    if ((s = getenv("SEED_GPU_DYN_STRENGTH")) != NULL)
      g_dynStrength = (float)atof(s);
    if ((s = getenv("SEED_GPU_GODRAY")) != NULL)
      g_godStrength = (float)atof(s);
    if ((s = getenv("SEED_GPU_GOD_WIN")) != NULL)
      g_godWin = (float)atof(s);
    /* 能量守恒：σs 不能超过 σt，超了介质就会凭空造光（整屏泛白）�?
       用户单独调大 σs 时反向抬 σt 保住意图。必须在两个 env 都读完后再夹�?*/
    if (g_godStrength > g_godSigma)
      g_godSigma = g_godStrength;
  }

  /* 描述符堆（SRV�?*/
  {
    D3D12_DESCRIPTOR_HEAP_DESC hd = {0};
    D3D12_CPU_DESCRIPTOR_HANDLE c0;
    D3D12_GPU_DESCRIPTOR_HANDLE g0;
    hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV;
    hd.NumDescriptors = SL_GPU_HEADER;
    hd.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_SHADER_VISIBLE;
    if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &hd, &IID_ID3D12DescriptorHeap,
                                                 (void **)&g.srvHeap)))
      return g.ok = sl_gpu_fail("CreateSRVHeap");
    g.srvSize = ID3D12Device_GetDescriptorHandleIncrementSize(g.dev, D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
    g.srvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.srvHeap, &c0);
    g.srvHeap->lpVtbl->GetGPUDescriptorHandleForHeapStart(g.srvHeap, &g0);
    for (i = 0; i < (int)SL_GPU_HEADER; i++) {
      g.srvCpu[i] = c0;
      g.srvCpu[i].ptr += (SIZE_T)i * g.srvSize;
      g.srvGpu[i] = g0;
      g.srvGpu[i].ptr += (UINT64)i * g.srvSize;
    }
  }

  if (!sl_gpu_create_swap(g.fbW, g.fbH))
    return g.ok = 0;

  for (i = 0; i < SL_GPU_FRAMES; i++) {
    if (FAILED(ID3D12Device_CreateCommandAllocator(g.dev, D3D12_COMMAND_LIST_TYPE_DIRECT,
                                                   &IID_ID3D12CommandAllocator, (void **)&g.alloc[i])))
      return g.ok = sl_gpu_fail("CreateCommandAllocator");
  }
  if (FAILED(ID3D12Device_CreateCommandList(g.dev, 0, D3D12_COMMAND_LIST_TYPE_DIRECT, g.alloc[0], NULL,
                                            &IID_ID3D12GraphicsCommandList, (void **)&g.list)))
    return g.ok = sl_gpu_fail("CreateCommandList");
  ID3D12GraphicsCommandList_Close(g.list);

  if (FAILED(ID3D12Device_CreateFence(g.dev, 0, D3D12_FENCE_FLAG_NONE, &IID_ID3D12Fence,
                                     (void **)&g.fence)))
    return g.ok = sl_gpu_fail("CreateFence");
  g.fenceEv = CreateEventW(NULL, FALSE, FALSE, NULL);

  /* 默认白色纹理（槽 0），保证未绑定纹理时采样有意�?*/
  {
    unsigned char white[4 * 4 * 4];
    int k;
    for (k = 0; k < 16; k++) {
      white[k * 4 + 0] = 255;
      white[k * 4 + 1] = 255;
      white[k * 4 + 2] = 255;
      white[k * 4 + 3] = 255;
    }
    if (!sl_gpu_make_srv(0, white, 4, 4))
      return g.ok = 0;
    /* 槽 21..25 预填合法白色 2D SRV，槽 27..29 预填平法线 fallback，槽 30..32 给管状面光源 */
    {
      D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
      sv.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
      sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
      sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
      sv.Texture2D.MipLevels = 1;
      for (k = 21; k < 26; k++)
        ID3D12Device_CreateShaderResourceView(g.dev, g.texRes[0], &sv, g.srvCpu[k]);
      if (g.texNrm[0]) {
        for (k = 27; k < 30; k++)
          ID3D12Device_CreateShaderResourceView(g.dev, g.texNrm[0], &sv, g.srvCpu[k]);
      }
    }
  }

  /* 管状面光源三缓冲 StructuredBuffer（每帧 40 段 × 48B = 1920B，SRV 槽 30..32） */
  for (i = 0; i < SL_GPU_FRAMES; i++) {
    D3D12_RESOURCE_DESC bd = {0};
    D3D12_HEAP_PROPERTIES bh = {0};
    D3D12_RANGE rr = {0, 0};
    D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = (UINT64)SL_TUBE_MAX * (UINT64)sizeof(SlTubeLight);
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    bd.SampleDesc.Count = 1;
    bh.Type = D3D12_HEAP_TYPE_UPLOAD;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &bh, D3D12_HEAP_FLAG_NONE, &bd,
                                                    D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                    &IID_ID3D12Resource, (void **)&g.tubeBuf[i])))
      return g.ok = sl_gpu_fail("CreateTubeBuf");
    ID3D12Resource_Map(g.tubeBuf[i], 0, &rr, (void **)&g.tubeMap[i]);
    memset(g.tubeMap[i], 0, (size_t)bd.Width);
    sv.Format = DXGI_FORMAT_UNKNOWN;
    sv.ViewDimension = D3D12_SRV_DIMENSION_BUFFER;
    sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    sv.Buffer.FirstElement = 0;
    sv.Buffer.NumElements = SL_TUBE_MAX;
    sv.Buffer.StructureByteStride = (UINT)sizeof(SlTubeLight);
    ID3D12Device_CreateShaderResourceView(g.dev, g.tubeBuf[i], &sv, g.srvCpu[30 + i]);
  }

  /* 动态点光源三缓冲 StructuredBuffer（每帧 16 盏 × 48B，SRV 槽 34..36） */
  for (i = 0; i < SL_GPU_FRAMES; i++) {
    D3D12_RESOURCE_DESC bd = {0};
    D3D12_HEAP_PROPERTIES bh = {0};
    D3D12_RANGE rr = {0, 0};
    D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = (UINT64)SL_PT_MAX * (UINT64)sizeof(SlPointLight);
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    bd.SampleDesc.Count = 1;
    bh.Type = D3D12_HEAP_TYPE_UPLOAD;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &bh, D3D12_HEAP_FLAG_NONE, &bd,
                                                    D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                    &IID_ID3D12Resource, (void **)&g.ptBuf[i])))
      return g.ok = sl_gpu_fail("CreatePtBuf");
    ID3D12Resource_Map(g.ptBuf[i], 0, &rr, (void **)&g.ptMap[i]);
    memset(g.ptMap[i], 0, (size_t)bd.Width);
    sv.Format = DXGI_FORMAT_UNKNOWN;
    sv.ViewDimension = D3D12_SRV_DIMENSION_BUFFER;
    sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    sv.Buffer.FirstElement = 0;
    sv.Buffer.NumElements = SL_PT_MAX;
    sv.Buffer.StructureByteStride = (UINT)sizeof(SlPointLight);
    ID3D12Device_CreateShaderResourceView(g.dev, g.ptBuf[i], &sv, g.srvCpu[34 + i]);
  }

  /* 动态点光源全向阴影图集（g_ptShadowN 盏 × 6 面 R32_FLOAT，SRV 槽 33） */
  {
    D3D12_RESOURCE_DESC td = {0};
    D3D12_HEAP_PROPERTIES hp = {0};
    D3D12_CLEAR_VALUE cv = {0};
    D3D12_DESCRIPTOR_HEAP_DESC dh = {0};
    D3D12_RENDER_TARGET_VIEW_DESC rv = {0};
    sl_gpu_pt_shadow_cfg();
    D3D12_SHADER_RESOURCE_VIEW_DESC sv = {0};
    td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    td.Width = (UINT64)g_ptShadowRes;
    td.Height = g_ptShadowRes;
    td.DepthOrArraySize = (UINT16)(g_ptShadowN * 6);
    td.MipLevels = 1;
    td.Format = DXGI_FORMAT_R32_FLOAT;
    td.SampleDesc.Count = 1;
    td.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
    hp.Type = D3D12_HEAP_TYPE_DEFAULT;
    cv.Format = DXGI_FORMAT_R32_FLOAT;
    cv.Color[0] = 1e4f;
    cv.Color[3] = 1.0f;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                                    D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE, &cv,
                                                    &IID_ID3D12Resource, (void **)&g.ptShadow)))
      return g.ok = sl_gpu_fail("CreatePtShadow");
    g.ptShadowState = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
    dh.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
    dh.NumDescriptors = 1;
    if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &dh, &IID_ID3D12DescriptorHeap,
                                                 (void **)&g.ptShadowRtvHeap)))
      return g.ok = sl_gpu_fail("CreatePtShadowRtvHeap");
    g.ptShadowRtvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g.ptShadowRtvHeap,
                                                                  &g.ptShadowArrayRtv);
    rv.Format = DXGI_FORMAT_R32_FLOAT;
    rv.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2DARRAY;
    rv.Texture2DArray.MipSlice = 0;
    rv.Texture2DArray.FirstArraySlice = 0;
    rv.Texture2DArray.ArraySize = (UINT)g_ptShadowN * 6u;
    ID3D12Device_CreateRenderTargetView(g.dev, g.ptShadow, &rv, g.ptShadowArrayRtv);
    sv.Format = DXGI_FORMAT_R32_FLOAT;
    sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY;
    sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    sv.Texture2DArray.MipLevels = 1;
    sv.Texture2DArray.FirstArraySlice = 0;
    sv.Texture2DArray.ArraySize = (UINT)g_ptShadowN * 6u;
    ID3D12Device_CreateShaderResourceView(g.dev, g.ptShadow, &sv, g.srvCpu[33]);
    printf("[gpu] point shadows: n=%d res=%d (%.1f MB)\n", g_ptShadowN, g_ptShadowRes,
           (double)g_ptShadowN * 6.0 * g_ptShadowRes * g_ptShadowRes * 4.0 / 1048576.0);
  }

  /* 每帧顶点缓冲（upload heap�?*/
  for (i = 0; i < SL_GPU_FRAMES; i++) {
    D3D12_RESOURCE_DESC bd = {0};
    D3D12_HEAP_PROPERTIES bh = {0};
    D3D12_RANGE rr = {0, 0};
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = SL_GPU_VB_BYTES;
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    bd.SampleDesc.Count = 1;
    bh.Type = D3D12_HEAP_TYPE_UPLOAD;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &bh, D3D12_HEAP_FLAG_NONE, &bd,
                                                    D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                    &IID_ID3D12Resource, (void **)&g.vb[i])))
      return g.ok = sl_gpu_fail("CreateVB");
    ID3D12Resource_Map(g.vb[i], 0, &rr, (void **)&g.vbMap[i]);
    g.vbGpu[i] = ID3D12Resource_GetGPUVirtualAddress(g.vb[i]);
    g.vbUsed[i] = 0;
  }

  /* 常量缓冲�?56 字节对齐�?*/
  {
    D3D12_RESOURCE_DESC bd = {0};
    D3D12_HEAP_PROPERTIES bh = {0};
    D3D12_RANGE rr = {0, 0};
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = (UINT64)SL_GPU_CB_STRIDE * SL_GPU_CB_PASS * SL_GPU_FRAMES;
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    bd.SampleDesc.Count = 1;
    bh.Type = D3D12_HEAP_TYPE_UPLOAD;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &bh, D3D12_HEAP_FLAG_NONE, &bd,
                                                    D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                                    &IID_ID3D12Resource, (void **)&g.cb)))
      return g.ok = sl_gpu_fail("CreateCB");
    ID3D12Resource_Map(g.cb, 0, &rr, (void **)&g.cbMap);
    g.cbGpu = ID3D12Resource_GetGPUVirtualAddress(g.cb);
  }

  if (!sl_gpu_create_shadow())
    return g.ok = 0;
  if (!sl_gpu_create_spot_shadow())
    return 0;
  if (!sl_gpu_create_god_shadow())
    return g.ok = 0;
  if (!sl_gpu_create_fog_noise())
    return g.ok = 0;
  /* PSO 缓存：先尝试读磁盘库，失败则建空库；构建完 PSO 后再序列化回磁盘。
     开关：gpu.psoCache(0)（需在 gpu.init 之前调用）或 SEED_GPU_PSO_CACHE=0 关闭。 */
  if (!g_psoLibTried) {
    const char *pcEnv = getenv("SEED_GPU_PSO_CACHE");
    g_psoLibTried = 1;
    if (pcEnv && pcEnv[0] == '0' && pcEnv[1] == 0)
      g_psoCacheOn = 0;
  {
    const char *pl = getenv("SEED_GPU_PSO_LIB");
    if (pl && pl[0] == '1')
      g_psoCacheOn = 1;
  }
    if (g_psoCacheOn &&
        SUCCEEDED(ID3D12Device_QueryInterface(g.dev, &IID_ID3D12Device1, (void **)&g_dev1)) &&
        g_dev1) {
      char exePath[520];
      GetModuleFileNameA(NULL, exePath, (int)sizeof(exePath));
      {
        char *slash = strrchr(exePath, '\\');
        char *dot = strrchr(exePath, '.');
        if (dot && (!slash || dot > slash)) *dot = 0;
      }
      snprintf(g_psoCachePath, sizeof(g_psoCachePath), "%s_psocache.bin", exePath);
      {
        FILE *fp = fopen(g_psoCachePath, "rb");
        if (fp) {
          long sz;
          fseek(fp, 0, SEEK_END);
          sz = ftell(fp);
          fseek(fp, 0, SEEK_SET);
          if (sz > 0 && sz < (64L << 20)) {
            void *buf = malloc((size_t)sz);
            if (buf && fread(buf, 1, (size_t)sz, fp) == (size_t)sz &&
                SUCCEEDED(ID3D12Device1_CreatePipelineLibrary(g_dev1, buf, (SIZE_T)sz,
                                                              &IID_ID3D12PipelineLibrary,
                                                              (void **)&g_psoLib))) {
              printf("[gpu] pso cache: hit %s (%.1f MB)\n", g_psoCachePath,
                     (double)sz / 1048576.0);
            } else {
              g_psoLib = NULL;
              DeleteFileA(g_psoCachePath);
            }
            free(buf);
          }
          fclose(fp);
        }
        if (!g_psoLib) {
          if (FAILED(ID3D12Device1_CreatePipelineLibrary(g_dev1, NULL, 0,
                                                         &IID_ID3D12PipelineLibrary,
                                                         (void **)&g_psoLib)))
            g_psoLib = NULL;
          else
            printf("[gpu] pso cache: cold start -> %s\n", g_psoCachePath);
        }
      }
    }
  }
  if (!sl_gpu_build_psos())
    return g.ok = 0;
  /* 构建完成后把库序列化回磁盘（下次启动直接复用） */
  if (g_psoLib && g_psoCachePath[0]) {
    SIZE_T serSize = ID3D12PipelineLibrary_GetSerializedSize(g_psoLib);
    if (serSize > 0) {
      void *serBuf = malloc(serSize);
      if (serBuf && SUCCEEDED(ID3D12PipelineLibrary_Serialize(g_psoLib, serBuf, serSize))) {
        FILE *fp = fopen(g_psoCachePath, "wb");
        if (fp) {
          fwrite(serBuf, serSize, 1, fp);
          fclose(fp);
          printf("[gpu] pso cache: saved %.1f MB\n", (double)serSize / 1048576.0);
        }
      }
      free(serBuf);
    }
  }

  memset(&g_cb, 0, sizeof(g_cb));
  /* 立方体阴影的六面投影矩阵：手工写死，严格对齐 PS 里的 uv 公式
       face0 (+X): sc = (-d.z, d.y)/d.x     face1 (-X): sc = ( d.z, d.y)/|d.x|
       face2 (+Y): sc = ( d.x,-d.z)/d.y     face3 (-Y): sc = ( d.x, d.z)/|d.y|
       face4 (+Z): sc = ( d.x, d.y)/d.z     face5 (-Z): sc = (-d.x, d.y)/|d.z|
       guv = (sc.x*0.5+0.5, 0.5-sc.y*0.5)，NDC y 朝上、RT v 朝下，所以直接把 sc 当裁剪坐标即可�?
     以前�?sl_gpu_look_at 生成（那�?Y-up 相机矩阵），±Y 两个面会退�?�?整面误判为遮�?
     �?地上凭空多出一块影子，箱子藏不藏都在�?*/
  {
    static const float kFaceM[6][16] = {
      /* +X */ { 0,0,-1,0,  0,1,0,0,  0.5f,0,0,0,  1,0,0,0 },
      /* -X */ { 0,0, 1,0,  0,1,0,0, -0.5f,0,0,0, -1,0,0,0 },
      /* +Y */ { 1,0, 0,0,  0,0,-1,0, 0,0.5f,0,0, 0,1,0,0 },
      /* -Y */ { 1,0, 0,0,  0,0, 1,0, 0,-0.5f,0,0, 0,-1,0,0 },
      /* +Z */ { 1,0,0,0,  0,1,0,0,  0,0,0.5f,0, 0,0,1,0 },
      /* -Z */ { -1,0,0,0, 0,1,0,0,  0,0,-0.5f,0, 0,0,-1,0 }
    };
    int ff, kk;
    for (ff = 0; ff < 6; ff++)
      for (kk = 0; kk < 16; kk++)
        g_cb.faceV[ff][kk / 4][kk % 4] = kFaceM[ff][kk];
  }
  g_cb.amb[0] = 0.14f;
  g_cb.amb[1] = 0.17f;
  g_cb.amb[2] = 0.22f;
  g_cb.lightDir[0] = 0.44f;
  g_cb.lightDir[1] = -0.72f;
  g_cb.lightDir[2] = -0.53f;
  g_cb.fogParam[0] = 40.0f;
  g_cb.fogParam[1] = 160.0f;
  g_cb.fogColor[0] = 0.10f;
  g_cb.fogColor[1] = 0.15f;
  g_cb.fogColor[2] = 0.20f;
  g_cb.sun[0] = 1.0f;
  g_cb.sun[1] = 0.94f;
  g_cb.sun[2] = 0.84f;
  g_cb.sun[3] = 1.6f;
  g_cb.post[0] = g_exposure;
  g_cb.post[1] = g_bloom;
  g_cb.post[2] = 0.0f;
  g_cb.post[3] = g_grain;
  g_cb.misc[0] = 1.5f / (float)SL_GPU_SHADOW;
  g_cb.misc[1] = 0.06f;
  g_cb.misc[2] = 1.0f;
  {
    const char *tp = getenv("SEED_GPU_TEXPROBE");
    g_texProbe = (tp && tp[0] && tp[0] != '0') ? 1 : 0;
  }
  g_cb.misc[3] = getenv("SEED_PS_PROBE") ? (float)atof(getenv("SEED_PS_PROBE")) : 0.0f;

  g.ok = 1;
  /* 无头验证通道：SEED_GPU_DUMP_BMP=<路径> 在第 N 帧把 backbuffer 存成 BMP�?
   * 默认�?40 帧、存完即退出（SEED_GPU_DUMP_EXIT=0 可保留窗口继续跑）�?
   * SEED_GPU_DUMP_SEQ=N 连存 N 帧（<path>_<frameNo>.bmp，最后一帧才退出）—�?
   * 查频�?闪烁/爬行这类**时序**问题只能靠它，单�?dump 看不出来�?*/
  {
    const char *dp = getenv("SEED_GPU_DUMP_BMP");
    const char *df = getenv("SEED_GPU_DUMP_FRAME");
    const char *de = getenv("SEED_GPU_DUMP_EXIT");
    const char *dq = getenv("SEED_GPU_DUMP_SEQ");
    if (dp && dp[0]) {
      strncpy(g.dumpPath, dp, sizeof(g.dumpPath) - 1);
      g.dumpFrame = df ? atoi(df) : 40;
      if (g.dumpFrame < 1)
        g.dumpFrame = 1;
      g.dumpExit = de ? atoi(de) : 1;
      g.dumpSeq = dq ? atoi(dq) : 1;
      if (g.dumpSeq < 1)
        g.dumpSeq = 1;
      if (g.dumpSeq > 600)
        g.dumpSeq = 600;
    }
    {
      const char *nv = getenv("SEED_GPU_NOVSYNC");
      g.novsync = nv ? atoi(nv) : 0;
    if (getenv("SEED_GPU_PERF"))
      g.perfOn = 1;
    }
  }
  /* 调光旋钮（只在无头调�?出对照图时用）：曝光、太阳强度、环境光倍数 */
  {
    const char *e = getenv("SEED_GPU_EXPOSURE");
    const char *su = getenv("SEED_GPU_SUN");
    const char *am = getenv("SEED_GPU_AMB");
    if (e) {
      g_exposure = (float)atof(e);
      g_exposureManual = g_exposure;
    }
    if (su)
      g_cb.sun[3] = (float)atof(su);
    if (am) {
      float k = (float)atof(am);
      g_cb.amb[0] *= k;
      g_cb.amb[1] *= k;
      g_cb.amb[2] *= k;
    }
  }
  /* A/B 对照开关：用来单独关掉某一层，出对照图时不必改代码 */
  {
    const char *nv = getenv("SEED_GPU_NOBLOOM");
    const char *ns = getenv("SEED_GPU_NOSHADOW");
    const char *gr = getenv("SEED_GPU_GRAIN");
    /* NOBLOOM/NOSHADOW/GRAIN �?*调试覆盖**，必须在场景 gpu.grade() 之后仍生效：
       sl_gpu_grade 每帧被调用会重写 g_bloom，所以这里记一个标志，�?grade 里短路�?*/
    g_forceNoBloom = (nv && atoi(nv)) ? 1 : 0;
    if (g_forceNoBloom)
      g_bloom = 0.02f; /* 不置 0：L0 里还有体积雾，合成是 (scene + L0*bloom)，置 0 会把雾一起抹�?*/
    if (ns && atoi(ns))
      g_shadowOn = 0;
    if (gr)
      g_grain = (float)atof(gr);
  }
  /* ---- 物理化光照旋钮（2026-11-27�?---
   * SEED_GPU_PBR=0        退回旧 Lambert+Blinn-Phong（A/B 基准�?
   * SEED_GPU_SPEC         高光总倍率（默�?1.0 = 物理值）
   * SEED_GPU_IBL          环境镜面倍率（默�?0.55�?
   * SEED_GPU_AO_DIRECT    AO 作用于直射光的比例（默认 0.18，旧行为 0.35�?
   * SEED_GPU_SHADOW_ANGLE 光源角半�?弧度)�? = 固定半径 PCF（默�?0.026�?
   * SEED_GPU_SHADOW_TAPS  PCF 采样�?8/16/32（默�?16�?
   * SEED_GPU_SHADOW_SEARCH / SEED_GPU_SHADOW_PEN  搜索半径 / 半影上限（纹素）
   * SEED_GPU_SKY_ZENITH / _HORIZON / _GROUND / SEED_GPU_SUN_DISC  天空模型
   * SEED_GPU_FOG_DENSITY  >0 启用指数高度雾（默认 0 = �?near/far 雾）
   * SEED_GPU_FOG_HEIGHT / SEED_GPU_FOG_PHASE  高度衰减 / HG 相位 g */
  {
    const char *s;
    if ((s = getenv("SEED_GPU_PBR")))
      g_pbrOn = atoi(s) != 0;
    if ((s = getenv("SEED_GPU_SPEC")))
      g_specScale = (float)atof(s);
    if ((s = getenv("SEED_GPU_IBL")))
      g_iblScale = (float)atof(s);
    if ((s = getenv("SEED_GPU_AO_DIRECT")))
      g_aoDirect = (float)atof(s);
    if ((s = getenv("SEED_GPU_SHADOW_ANGLE")))
      g_lightAngle = (float)atof(s);
    if ((s = getenv("SEED_GPU_SHADOW_SEARCH")))
      g_shadowSearch = (float)atof(s);
    if ((s = getenv("SEED_GPU_SHADOW_PEN")))
      g_shadowMaxPen = (float)atof(s);
    if ((s = getenv("SEED_GPU_SHADOW_TAPS"))) {
      int t = atoi(s);
      g_shadowTaps = t <= 8 ? 8 : (t >= 32 ? 32 : 16);
    }
    if ((s = getenv("SEED_GPU_SKY_ZENITH")))
      g_skyZenith = (float)atof(s);
    if ((s = getenv("SEED_GPU_SKY_HORIZON")))
      g_skyHorizon = (float)atof(s);
    if ((s = getenv("SEED_GPU_SKY_GROUND")))
      g_skyGround = (float)atof(s);
    if ((s = getenv("SEED_GPU_SUN_DISC")))
      g_sunDisc = (float)atof(s);
    if ((s = getenv("SEED_GPU_FOG_DENSITY")))
      g_fogDensity = (float)atof(s);
    if ((s = getenv("SEED_GPU_FOG_HEIGHT")))
      g_fogHeight = (float)atof(s);
    if ((s = getenv("SEED_GPU_FOG_PHASE")))
      g_fogPhase = (float)atof(s);
    if ((s = getenv("SEED_GPU_TEX_MOD")))
      g_texMod = (float)atof(s);
    if (g_texMod < 0.0f)
      g_texMod = 0.0f;
    if (g_texMod > 1.0f)
      g_texMod = 1.0f;
    if ((s = getenv("SEED_GPU_AMB_SCALE")))
      g_ambScale = (float)atof(s);
    if (g_ambScale < 0.0f)
      g_ambScale = 0.0f;
    if ((s = getenv("SEED_GPU_EM_NORM")))
      g_emNorm = atoi(s) != 0;
    if (g_lightAngle < 0.0f)
      g_lightAngle = 0.0f;
    if (g_shadowSearch < 1.0f)
      g_shadowSearch = 1.0f;
    if (g_shadowMaxPen < 1.0f)
      g_shadowMaxPen = 1.0f;
    printf("[gpu] pbr=%d spec=%.2f ibl=%.2f aoDir=%.2f shadowAng=%.4f taps=%d fog=%.4f\n",
           g_pbrOn, g_specScale, g_iblScale, g_aoDirect, g_lightAngle, g_shadowTaps, g_fogDensity);
  }
  /* 接管窗口绘制：之�?WM_PAINT 不再�?GDI 位图 */
  sl_win32_gpu_owned = 1;
  return 1;
}

int sl_gpu_ok(void) { return g.ok; }

/* 渲染分辨率（backbuffer），与窗口客户区解�?*/
/* GPU 渲染目标的像素尺�?—�?语言层通过 gpu.width() / gpu.height() 读取�?
   win32.width() 给的�?Win32 DIB 尺寸，两者在 GPU 模式下并不相同，
   界面几何必须用这一对，否则 NDC 换算会整体缩放错位�?*/
int sl_gpu_width(void) { return g.ok ? (int)g.fbW : 0; }
int sl_gpu_height(void) { return g.ok ? (int)g.fbH : 0; }

/* 场景切回总表：D3D12 flip-model 交换链会一直盖住窗口，GDI 画不出来。
   释放交换链 + 后备缓冲，把窗口交还 GDI；D3D12 设备/PSO/阴影等资源全部保留，
   下一个场景只重建交换链（毫秒级，不再重新编译着色器）。 */
int sl_gpu_swap_ready(void) { return g.ok && g.swap != NULL; }

void sl_gpu_detach_swapchain(void)
{
  if (!g.ok || !g.swap)
    return;
  sl_gpu_wait();
  sl_gpu_release_targets();
  IDXGISwapChain3_Release(g.swap);
  g.swap = NULL;
  sl_win32_gpu_owned = 0;
  sl_win32_force_repaint();
}

void sl_gpu_res(int w, int h)
{
  if (!g.ok)
    return;
  if (w < 64) w = 64;
  if (h < 64) h = 64;
  if (w > 7680) w = 7680;
  if (h > 4320) h = 4320;
  if (w == g.fbW && h == g.fbH) {
    if (!g.swap) {
      if (sl_gpu_create_swap(w, h)) {
        sl_win32_gpu_owned = 1;
        return;
      }
    }
    return;
  }
  sl_gpu_wait();
  if (!g.swap) {
    g.fbW = w;
    g.fbH = h;
    if (sl_gpu_create_swap(w, h))
      sl_win32_gpu_owned = 1;
    return;
  }
  sl_gpu_release_targets();
  g.fbW = w;
  g.fbH = h;
  if (FAILED(IDXGISwapChain3_ResizeBuffers(g.swap, SL_GPU_FRAMES, (UINT)w, (UINT)h,
                                           DXGI_FORMAT_R8G8B8A8_UNORM, 0))) {
    printf("[gpu] ResizeBuffers failed\n");
    return;
  }
  g.idx = IDXGISwapChain3_GetCurrentBackBufferIndex(g.swap);
  sl_gpu_create_targets();
}

void sl_gpu_camera(float ex, float ey, float ez, float ax, float ay, float az, float fovDeg,
                   float zn, float zf)
{
  float view[16], proj[16];
  float aspect = (g.fbH > 0) ? (float)g.fbW / (float)g.fbH : 1.0f;
  sl_gpu_look_at(view, ex, ey, ez, ax, ay, az);
  sl_gpu_persp(proj, fovDeg, aspect, zn, zf);
  sl_gpu_mat4_mul(g_cb.viewProj, view, proj);
  g_cb.eye[0] = ex;
  g_cb.eye[1] = ey;
  g_cb.eye[2] = ez;
  g_cb.eye[3] = 1.0f;
}

/* 光照：dx/dy/dz �?*指向光源**的方向（例如太阳在斜上方 = 0.45,0.72,-0.53）�?
 * 着色器里算 dot(n, -lightDir)，所以这里取反存「光照行进方向」，避免调用方到处写负号�?*/
/**
 * 平行光（太阳）的颜色与强度：SeedLang `gpu.sun(r g b intensity)`�?
 *
 * ⚠️ 这组值原来是 C 里写死的常量（sun.rgb=1/0.94/0.84，sun.w=1.6），语言�?
 * 只能�?`gpu.light()` �?*方向**�?*环境�?*，改不了太阳本身的亮�?—�?
 * 于是场景�?把太阳关�?永远做不到：gpu.godSun(0) 只关掉雾里的散射项，
 * 直射光还在，房间照样亮着，背后那团光也照样在�?
 * intensity = 0 才是真的关灯（RGB 一起置 0 更保险，避免残留色偏）�?
 */
/**
 * 渲染参数分组入口（SeedLang `gpu.shadow/ao/bloom/surface/quality/sunDisc/fogShape`）�?
 *
 * 下面这些量原来是文件作用域的 static 初值，只有 SEED_GPU_* 环境变量能改�?
 * 语言层完全够不着 —�?调画面必须先�?C 重编译，或绕过语言用环境变量�?
 * 全部成组开到语言层，且每次调用都做区间夹取，脚本写错不会把管线搞崩�?
 */

/** `gpu.shadow(on angleDeg taps searchRadius maxPenumbra)`：平行光阴影质量�?*/
void sl_gpu_shadow(float on, float angleDeg, float taps, float searchRadius, float maxPenumbra)
{
  g_shadowOn = on > 0.5f ? 1 : 0;
  if (angleDeg >= 0.0f) g_lightAngle = angleDeg < 0.0005f ? 0.0005f : (angleDeg > 0.5f ? 0.5f : angleDeg);
  if (taps > 0.0f) {
    int t = (int)(taps + 0.5f);
    g_shadowTaps = t <= 8 ? 8 : (t >= 32 ? 32 : (t <= 12 ? 8 : 16));
  }
  if (searchRadius > 0.0f) g_shadowSearch = searchRadius > 64.0f ? 64.0f : searchRadius;
  if (maxPenumbra > 0.0f) g_shadowMaxPen = maxPenumbra > 128.0f ? 128.0f : maxPenumbra;
}

/** `gpu.ao(strength radius bias direct)`：环境光遮蔽（SSAO）强度与半径�?*/
void sl_gpu_ao(float strength, float radius, float bias, float direct)
{
  if (strength >= 0.0f) g_aoStrength = strength > 8.0f ? 8.0f : strength;
  if (radius > 0.0f) g_aoRadius = radius > 20.0f ? 20.0f : radius;
  if (bias >= 0.0f) g_aoBias = bias > 1.0f ? 1.0f : bias;
  if (direct >= 0.0f) g_aoDirect = direct > 4.0f ? 4.0f : direct;
}

/** `gpu.bloom(threshold near far scatter)`：bloom 的亮度阈值与�?远场权重、级间散射�?*/
void sl_gpu_bloom(float threshold, float nearW, float farW, float scatter)
{
  if (threshold >= 0.0f) g_bloomThreshold = threshold > 32.0f ? 32.0f : threshold;
  if (nearW >= 0.0f) g_bloomNear = nearW > 4.0f ? 4.0f : nearW;
  if (farW >= 0.0f) g_bloomFar = farW > 4.0f ? 4.0f : farW;
  if (scatter >= 0.0f) g_bloomScatter = scatter > 2.0f ? 2.0f : scatter;
}

/** `gpu.surface(spec ibl ambient texMod)`：PBR 三件套强�?+ 纹理调制。负�?= 不改�?*/
void sl_gpu_surface(float spec, float ibl, float ambient, float texMod)
{
  if (spec >= 0.0f) g_specScale = spec > 8.0f ? 8.0f : spec;
  if (ibl >= 0.0f) g_iblScale = ibl > 8.0f ? 8.0f : ibl;
  if (ambient >= 0.0f) g_ambScale = ambient > 8.0f ? 8.0f : ambient;
  if (texMod >= 0.0f) g_texMod = texMod > 1.0f ? 1.0f : texMod;
}

/** `gpu.sunDisc(rad)`：太阳盘角半径（弧度），0 = 不画太阳盘�?*/
/** `gpu.psoCache(on)`：开关 PSO 磁盘缓存（ID3D12PipelineLibrary）。
 *  必须在 gpu.init() 之前调用才生效；默认开。缓存文件与 exe 同名：<exe>_psocache.bin。
 *  SEED_GPU_PSO_CACHE=0 等价于 psoCache(0)。 */
void sl_gpu_pso_cache(float on)
{
  g_shDiskCache = on > 0.5f ? 1 : 0;
}

void sl_gpu_sun_disc(float rad)
{
  g_sunDisc = rad > 0.0f ? (rad > 0.5f ? 0.5f : rad) : 0.0f;
}

/** `gpu.fogShape(density phase)`：线性雾密度�? = 关）与内散射相位 g�?*/
void sl_gpu_fog_shape(float density, float phase)
{
  g_fogDensity = density > 0.0f ? (density > 4.0f ? 4.0f : density) : 0.0f;
  if (phase >= -0.95f) g_fogPhase = phase > 0.95f ? 0.95f : phase;
}

/** `gpu.emissive(norm threshold lmStrength emStrength)`：自发光/光照图的归一化与增益�?*/
void sl_gpu_emissive(float norm, float threshold, float lmStrength, float emStrength)
{
  if (norm >= 0.0f) g_emNorm = norm > 1.0f ? 1 : (int)(norm + 0.5f);
  if (threshold >= 0.0f) {
    g_emThreshold = threshold > 8.0f ? 8.0f : threshold;
    g_emThresholdSet = 1; /* 显式设定：不再自动对齐 bloom 门槛 */
  }
  if (lmStrength > 0.0f) g_lmStrength = lmStrength > 64.0f ? 64.0f : lmStrength;
  if (emStrength > 0.0f) g_emStrength = emStrength > 64.0f ? 64.0f : emStrength;
}

/** `gpu.emissiveBake(on refresh [res])`：seed 层开关发光烘焙。
 *  on>0.5 打开（lazy-load CUDA 光追 DLL）；refresh<=0 = 首帧一次（旧行为），
 *  refresh>0 = 每 N 帧重跑光追烘焙（N=1 逐帧，地面光斑跟随运动发光体）。
 *  res>0 = 该烘焙的分辨率（默认沿用 SEED_GPU_LM_RES / 512）；光斑是软光斑，
 *  256 与 512 出图逐像素一致、成本 1/4，逐帧刷新时应传 256。
 *  只在 EM 贴图尚未创建时生效（res() 之后才调用本函数就能赶上）。 */
void sl_gpu_emissive_bake(float on, float refresh, float res)
{
  int rf;
  /* SEED_GPU_EM=0 是硬开关：脚本里写了 emissiveBake(1 ...) 也照样关掉。
     否则没法在不改 demo 的前提下做「开/关烘焙」的 A/B 对照。 */
  {
    const char *kill = getenv("SEED_GPU_EM");
    if (kill && kill[0] == '0' && kill[1] == 0) on = 0.0f;
  }
  /* SEED_GPU_EM_RES 覆盖分辨率，配合 SEED_GPU_EM_REFRESH 做成本矩阵，
     不用为每个分辨率重编 demo。 */
  {
    const char *rv = getenv("SEED_GPU_EM_RES");
    if (rv) {
      float rr = (float)atof(rv);
      if (rr >= 32.0f) res = rr;
    }
  }
  if (on > 0.5f) {
    sl_gpu_load_bake_dll();
    if (!g_emBake) {
      printf("[gpu] emissiveBake: seed_lightmap.dll missing or slm_bake_emis absent\n");
      return;
    }
    /* 分辨率必须赶在 create_em 之前定：LM 也共用 g_lmRes，LM 已开则不动。 */
    if (res >= 32.0f && !g.lmOn && !g.emTex) {
      int rr = (int)(res + 0.5f);
      if (rr < 32) rr = 32;
      if (rr > 1024) rr = 1024;
      g_lmRes = rr;
    }
    g.emOn = 1;
    /* 物理模式：emissiveBake 常在 init 之后才调，此时 rad 缓冲还没建 ——
       这里补开 radiosity 并补建主机缓冲（create_rad 幂等：已建则跳过）。 */
    if (g_emPhys && g_radBake && !g.radOn) {
      g.radOn = 1;
      g.radBounce = 1;
      printf("[gpu] radiosity: cuda face-to-face bake on (em-phys: 单面发射、本体=照明同一 radiance)\n");
    }
    if (g.radOn && !g.radRecv && !sl_gpu_create_rad()) {
      g.radOn = 0;
      printf("[gpu] radiosity: create_rad failed, disabled\n");
    }
    /* res() 时 emOn 还是 0，create_em 跳过了，这里补建贴图/上传堆。
       必须在 res 之后调用（g.ok 且靶已建）；提前调则由 res 一次性建好。 */
    if (g.ok && !g.emTex && !sl_gpu_create_em()) {
      g.emOn = 0;
      printf("[gpu] emissiveBake: create_em failed, disabled\n");
      return;
    }
  } else {
    g.emOn = 0;
  }
  rf = (int)(refresh + 0.5f);
  if (rf < 0) rf = 0;
  /* 环境变量覆盖，便于不重编 demo 就做 refresh 频率 A/B */
  {
    const char *ov = getenv("SEED_GPU_EM_REFRESH");
    if (ov) {
      rf = atoi(ov);
      if (rf < 0) rf = 0;
    }
  }
  g.emRefresh = rf;
  if (getenv("SEED_GPU_EMDEBUG"))
    printf("[gpu] emissiveBake: on=%d refresh=%d\n", g.emOn, g.emRefresh);
}

/** `gpu.radiosity(on, bounce, strength)`：seed 层显式开关面到面光照（radiosity）。
 *  之前这条路径只能靠 SEED_GPU_RAD 环境变量开，seed 脚本无法自己请求 —— 结果
 *  「发光材质只亮自己、照不亮墙」。本函数让脚本能直接打开：只需一条灯管，
 *  光就能沿任意朝向扩散到墙/天花板（XZ 发光贴图只照朝上的面，做不到）。
 *  on>0.5 打开（lazy-load CUDA DLL、补建主机缓冲，幂等），bounce 0..4，
 *  strength 为 GI 艺术倍率（<=0 表示不改）。必须在 res() 之后、mesh 收集之前调用。
 *  环境变量 SEED_GPU_RAD / _BOUNCE / _STRENGTH 仍可覆盖，便于不改 seed 做 A/B。 */
void sl_gpu_radiosity(float on, float bounce, float strength)
{
  if (on > 0.5f) {
    const char *kill = getenv("SEED_GPU_RAD");
    if (kill && kill[0] == '0' && kill[1] == 0) {
      g.radOn = 0;
      return;
    }
    sl_gpu_load_bake_dll();
    if (!g_radBake) {
      printf("[gpu] radiosity: seed_lightmap.dll 缺 slm_rad_bake，已关闭\n");
      g.radOn = 0;
      return;
    }
    g.radOn = 1;
    g.radApiOn = 1;
    {
      const char *bs = getenv("SEED_GPU_RAD_BOUNCE");
      int b = bs ? atoi(bs) : (int)(bounce + 0.5f);
      if (b < 0) b = 0;
      if (b > 4) b = 4;
      g.radBounce = b;
    }
    if (strength > 0.0f) {
      const char *ss = getenv("SEED_GPU_RAD_STRENGTH");
      g_radStrength = ss ? (float)atof(ss) : strength;
    }
    if (!g.radRecv && !sl_gpu_create_rad()) {
      g.radOn = 0;
      printf("[gpu] radiosity: create_rad failed, disabled\n");
      return;
    }
    if (getenv("SEED_GPU_RADDEBUG"))
      printf("[gpu] radiosity: gpu API on=%d bounce=%d strength=%.3f\n",
             g.radOn, g.radBounce, g_radStrength);
  } else {
    g.radOn = 0;
  }
}

void sl_gpu_sun(float r, float g, float b, float intensity)
{
  float k = intensity > 0.0f ? intensity : 0.0f;
  g_cb.sun[0] = r > 0.0f ? r : 0.0f;
  g_cb.sun[1] = g > 0.0f ? g : 0.0f;
  g_cb.sun[2] = b > 0.0f ? b : 0.0f;
  g_cb.sun[3] = k;
}

void sl_gpu_light(float dx, float dy, float dz, float ar, float ag, float ab)
{
  g_cb.lightDir[0] = -dx;
  g_cb.lightDir[1] = -dy;
  g_cb.lightDir[2] = -dz;
  g_cb.amb[0] = ar;
  g_cb.amb[1] = ag;
  g_cb.amb[2] = ab;
}

void sl_gpu_fog(float r, float gg, float b, float nearZ, float farZ)
{
  g_cb.fogColor[0] = r;
  g_cb.fogColor[1] = gg;
  g_cb.fogColor[2] = b;
  g_cb.fogParam[0] = nearZ;
  g_cb.fogParam[1] = farZ;
}

void sl_gpu_tex(int slot, const char *path)
{
  int w = 0, h = 0;
  unsigned char *px;
  if (!g.ok || slot < 0 || slot >= SL_GPU_MAX_TEX)
    return;
  if (!path || !path[0])
    return;
  if (path[0] == ':') {
    /* ":0"..":3" 走程序化纹理，省掉外部素材依�?*/
    int kind = path[1] - '0';
    px = sl_gpu_proc_tex(kind, 64, 64);
    w = h = 64;
  } else {
    px = sl_gpu_load_bmp(path, &w, &h);
  }
  if (!px) {
    printf("[gpu] tex load failed: %s\n", path);
    return;
  }
  sl_gpu_make_srv(slot, px, w, h);
  free(px);
}

/* on: 0=不透明 1=alpha 2=加法(ONE/ONE) */
void sl_gpu_blend(int on) { g.blendOn = (on >= 0 && on <= 2) ? on : 0; }

/* 高温空气的屏幕空间折射：x,y=热源屏幕uv，r=半径(uv)，s=强度(0关闭)�?*/
void sl_gpu_heat(float x, float y, float r, float s)
{
  g_cb.heat[0] = x;
  g_cb.heat[1] = y;
  g_cb.heat[2] = r > 0.001f ? r : 0.001f;
  g_cb.heat[3] = s > 0.0f ? s : 0.0f;
}

/* 动态点光源（扩展多槽版）：支持 0..15 共 16 盏点光源、物理球体半径与自动/显式射程；
   按功率降序，前 4 盏自动分配 512²×6 全向立方体软阴影。 */
void sl_gpu_point_light_ex(int slot, float x, float y, float z, float power, float r, float gg,
                           float b, float radius, float range)
{
  SlPointLight *p;
  float effR, effRange;
  if (slot < 0 || slot >= (int)SL_PT_MAX)
    return;
  p = &g.ptSlots[slot];
  if (power <= 0.0f) {
    memset(p, 0, sizeof(*p));
    p->fx[1] = -1.0f;
    return;
  }
  effR = radius > 0.0f ? (radius < 0.01f ? 0.01f : (radius > 4.0f ? 4.0f : radius)) : 0.08f;
  if (range > 0.0f) {
    effRange = range < 0.5f ? 0.5f : (range > 80.0f ? 80.0f : range);
  } else {
    effRange = sqrtf(power / 0.004f);
    if (effRange < 4.0f) effRange = 4.0f;
    if (effRange > 48.0f) effRange = 48.0f;
  }
  p->pos[0] = x; p->pos[1] = y; p->pos[2] = z; p->pos[3] = power;
  p->col[0] = r > 0.0f ? r : 0.0f;
  p->col[1] = gg > 0.0f ? gg : 0.0f;
  p->col[2] = b > 0.0f ? b : 0.0f;
  p->col[3] = effR;
  p->fx[0] = effRange;
  p->fx[1] = -1.0f;
  p->fx[2] = 0.0f;
  p->fx[3] = 0.0f;
}

/* 动态点光源（兼容 7 参经典接口）：写槽 0，默认球体半径 0.08m、自动物理射程与全向软阴影 */
void sl_gpu_point_light(float x, float y, float z, float power, float r, float gg, float b)
{
  sl_gpu_point_light_ex(0, x, y, z, power, r, gg, b, 0.0f, 0.0f);
}

static void sl_gpu_pack_point_lights(void)
{
  int n = 0, i, j;
  int used[SL_PT_MAX] = {0};
  if (!g.ptMap[g.idx]) {
    g.ptCount = 0;
    g.ptShadowCount = 0;
    return;
  }
  while (n < (int)SL_PT_MAX) {
    int best = -1;
    float mx = 0.0f;
    for (i = 0; i < (int)SL_PT_MAX; i++) {
      if (!used[i] && g.ptSlots[i].pos[3] > mx) {
        mx = g.ptSlots[i].pos[3];
        best = i;
      }
    }
    if (best < 0) break;
    used[best] = 1;
    g.ptPacked[n] = g.ptSlots[best];
    g.ptPacked[n].fx[1] = (!g_env.ptNoShadow && n < g_ptShadowN) ? (float)n : -1.0f;
    n++;
  }
  g.ptCount = n;
  g.ptShadowCount = (!g_env.ptNoShadow && n > 0) ? (n < g_ptShadowN ? n : g_ptShadowN) : 0;
  for (j = n; j < (int)SL_PT_MAX; j++) {
    memset(&g.ptPacked[j], 0, sizeof(SlPointLight));
    g.ptPacked[j].fx[1] = -1.0f;
  }
  if (n > 0)
    memcpy(g.ptMap[g.idx], g.ptPacked, (size_t)n * sizeof(SlPointLight));
}

/* 曝光 / bloom 强度 / 输出抖动。任一�?<0 表示保持原值�?
 * grain 单位�?8-bit LSB�? 关闭（会露出色阶断层），0.5~1.0 正常�?3 才看得出颗粒 */
void sl_gpu_grade(float exposure, float bloom, float grain)
{
  if (exposure >= 0.0f) { g_exposure = exposure; g_exposureManual = exposure; }
  if (bloom >= 0.0f && !g_forceNoBloom) g_bloom = bloom;
  if (grain >= 0.0f) g_grain = grain > 4.0f ? 4.0f : grain;
  g_cb.post[0] = g_exposure;
  g_cb.post[1] = g_bloom;
  g_cb.post[3] = g_grain;
}

/** 体积雾丁达尔（SeedLang 内置 `gpu.godray(sigmaS, sigmaT[, winR])` 的落点）�?
 *  sigmaS = 散射系数 1/米，sigmaT = 消光系数 1/米（必须 >= sigmaS，这里强行夹住，
 *  否则介质凭空造光 �?整屏泛白），winR = 单个发光体作用半径，0 = 不截断�?
 *  sigmaS <= 0 视为关闭。发光体由顶�?emis 自动聚类，不需要在脚本里列举�?*/
void sl_gpu_godray(float sigmaS, float sigmaT, float winR, float steps)
{
  if (!(sigmaS > 0.0f)) {
    g_godStrength = 0.0f;
    g_godSrcN = 0;
    return;
  }
  g_godStrength = sigmaS;
  g_godSigma = sigmaT > sigmaS ? sigmaT : sigmaS;
  g_godWin = winR > 0.0f ? winR : 0.0f;
  /* �?4 个参数是 march 步数。⚠�?这个函数曾经只有 3 个形参，语言层传的第 4 �?
     被静默丢�?—�?于是 `gpu.godray(σs σt 0 256)` �?256 完全没生效，光柱上那�?
     等距横纹（点光源被按固定步长采样）怎么加步数都去不掉。别再把形参删回去了�?*/
  if (steps >= 4.0f) {
    int s = (int)(steps + 0.5f);
    g_godSteps = s < 8 ? 8 : (s > 256 ? 256 : s);
  }
}

/** 雾密�?3D 噪声（SeedLang 内置 `gpu.godNoise(scale, amount)` 的落点）�?
 *  scale = 噪声频率(1/�?，amount = 调制强度 0..1�? = 退回均匀雾）�?
 *  均匀介质只能出均匀辉光；加了密度起伏，光柱才会被切出「一条一条」的结构�?*/
void sl_gpu_god_noise(float scale, float amount, float drift)
{
  g_godNoiseScale = scale > 0.01f ? scale : 0.01f;
  g_godNoiseAmt = amount > 0.0f ? (amount > 1.0f ? 1.0f : amount) : 0.0f;
  /* drift = 密度场漂移速度（米/秒量级）�? = 静态场（v68 之前的行为）�?
     雾要�?尘埃在飘"必须�?*随时间变化的密度�?*，静态噪声再怎么调频率也只是
     一块不动的棉絮 —�?�?notes �?v69�?*/
  g_godNoiseDrift = drift > 0.0f ? (drift > 8.0f ? 8.0f : drift) : 0.0f;
}

/** 雾高度衰减（SeedLang 内置 `gpu.godFog(height)` 的落点）�?
 *  height = 密度随高度衰减的系数(1/�?：dens = exp(-height · max(y,0))�?
 *  默认 0.12 太松 —�?6 米高的房间里天花板处还剩 49% 密度�?
 *  相机朝天看时视线穿过整层雾，会把上方糊成一片灰�?
 *  调到 0.5~0.6 后雾贴地，上方干净，光柱集中在下半部�?*/
void sl_gpu_god_fog(float height)
{
  if (height < 0.0f)
    height = 0.0f;
  if (height > 4.0f)
    height = 4.0f;
  g_fogHeight = height;
  g_cb.fogP[1] = height;
}

/** 太阳对体积雾的散射强度（SeedLang 内置 `gpu.godSun(amount)` 的落点）�?
 *  amount=0 表示雾只被发光材质照亮（封闭室内场景）；
 *  开�?花格窗场景给 0.1~0.5，光柱才有亮度�?*/
void sl_gpu_god_sun(float amount)
{
  if (amount < 0.0f)
    amount = 0.0f;
  if (amount > 8.0f)
    amount = 8.0f;
  g_godSunAmt = amount;
  g_cb.godNoise[2] = amount;
}

/** 聚光灯（SeedLang `gpu.spotLight(x y z dx dy dz power)`）�?
 *  锥形光束：外锥半�?20°、内�?10°，之间平滑过渡�?
 *  与宽面光源不同，锥形光在体积雾里能切出明确的柱状边界�?*/
void sl_gpu_spot_light(float x, float y, float z, float dx, float dy, float dz, float power)
{
  float dl = sqrtf(dx * dx + dy * dy + dz * dz);
  if (dl < 1e-5f) { dx = 0.0f; dy = -1.0f; dz = 0.0f; dl = 1.0f; }
  g_spot[0] = x; g_spot[1] = y; g_spot[2] = z;
  g_spotDir[0] = dx / dl; g_spotDir[1] = dy / dl; g_spotDir[2] = dz / dl;
  g_spotPower = power > 0.0f ? power : 0.0f;
}

/**
 * 聚光灯衰减造型（SeedLang `gpu.spotFalloff(soften maxDist)`）�?
 *   soften  近场软化半径（米）。灯�?1/(soften² + d²) 衰减�? = 理想点光�?
 *           （贴近就爆白），0.5 是默认，越大近场越平、越像面光源�?
 *   maxDist 作用距离上限（米）�?=0 = 不截断�?
 * 两个数都由语言给，所�?光柱贴脸爆炸"这件事可以在 seed 里调，不必改渲染器�?
 */
void sl_gpu_spot_falloff(float soften, float maxDist)
{
  if (soften < 0.0f) soften = 0.0f;
  if (soften > 30.0f) soften = 30.0f;
  g_spotSoften = soften;
  g_spotMaxDist = maxDist > 0.05f ? (maxDist > 200.0f ? 200.0f : maxDist) : 0.05f;
}

/** 聚光灯锥角与颜色（SeedLang `gpu.spotCone(innerDeg outerDeg r g b)`）�?*/void sl_gpu_spot_cone(float innerDeg, float outerDeg, float r, float g, float b)
{
  const float D2R = 0.0174532925f;
  if (outerDeg < 1.0f) outerDeg = 1.0f;
  if (outerDeg > 89.0f) outerDeg = 89.0f;
  if (innerDeg < 0.0f) innerDeg = 0.0f;
  if (innerDeg >= outerDeg) innerDeg = outerDeg * 0.5f;
  g_spotCosOut = cosf(outerDeg * D2R);
  g_spotCosIn = cosf(innerDeg * D2R);
  g_spotRGB[0] = r; g_spotRGB[1] = g; g_spotRGB[2] = b;
}

/**
 * 平面反射（SeedLang `gpu.reflect(strength blur[, planeY])`）�?
 *   strength 总强�?0..1�? = 关闭（不额外渲一遍镜�?pass，零成本）�?
 *   blur     模糊半径，单位是**镜像靶纹�?*（靶是半分辨率，所�?1 纹素 = 2 屏幕像素）�?
 *            0 = 逐像素精确采样（照得到就是清晰的倒影），1~2 适合抛光石材�?
 *   planeY   镜面高度（米）。缺�?0 = 地板；侧墙那种竖直平面需要另接一张靶
 *            （单张靶只能精确解一个平面），本轮先只做地板�?
 * 实现要点：镜像相机是 S·viewProj 而不�?look_at(镜像 eye, 镜像 target) —�?
 * 后�?up 仍朝上会让画面上下翻、同 uv 采样就不是精确解了。详�?sl_gpu_create_mirror�?
 */
void sl_gpu_reflect(float strength, float blur, float planeY)
{
  if (strength < 0.0f) strength = 0.0f;
  if (strength > 1.0f) strength = 1.0f;
  if (blur < 0.0f) blur = 0.0f;
  if (blur > 8.0f) blur = 8.0f;
  g_mirrorStrength = strength;
  g_mirrorBlur = blur;
  g_mirrorY = planeY;
  g_mirrorOn = strength > 0.0005f;
}

/**
 * 左右侧墙的平面反射（SeedLang `gpu.reflectWalls(strength blur xLeft xRight)`）�?
 *   strength 0 = 关闭（两面一起关，不额外跑镜�?pass）�?
 *   blur     �?gpu.reflect，单位是镜像靶纹素（半分辨率�? 纹素 = 2 屏幕像素）�?
 *   xLeft    左墙内表面的 X 坐标；约�?*房间在它右侧**（保�?x > xLeft 的一侧）�?
 *   xRight   右墙内表面的 X 坐标；约�?*房间在它左侧**（保�?x < xRight 的一侧）�?
 * 两张切片各自一个镜像相机（S 关于各自平面），一面一�?—�?一张靶只能精确解一个平面�?
 * 墙体自身的厚度在平面外侧，靠 PSMirrorX �?discard 剔掉，否则镜像后它会落在房间
 * 内侧、把整块倒影糊死�?
 */
void sl_gpu_reflect_walls(float strength, float blur, float xLeft, float xRight)
{
  if (strength < 0.0f) strength = 0.0f;
  if (strength > 1.0f) strength = 1.0f;
  if (blur < 0.0f) blur = 0.0f;
  if (blur > 8.0f) blur = 8.0f;
  g_wallStrength = strength;
  g_wallBlur = blur;
  g_wallXL = xLeft;
  g_wallXR = xRight;
  g_wallOn = strength > 0.0005f;
}

/**
 * 尘埃粒子（SeedLang `gpu.dust(count size speed bright)`）�?
 *   count  粒子数，0 = 关闭（默认）。房�?12×6×18 m �?6000~8000 刚好稀疏�?
 *   size   **屏幕角尺寸（弧度�?*，默�?0.003 �?900p �?1.9 px。不是世界尺寸：
 *          世界尺寸在近处会变成 60 px 的大圆盘�?下雪"），远处又掉到亚像素被光栅化吃掉�?
 *   speed  漂移速度（米/秒），默�?0.25�? = 只有抖动�?
 *   bright 亮度倍率，默�?1.0�?
 * 位置完全�?VS 里由 SV_InstanceID hash 生成 + 世界对齐网格 wrap�?
 * CPU 每帧只写 4 �?float —�?不需要顶点缓冲，也不需�?structured buffer�?
 * 亮度是幂律（pow(h,3)�? 每粒子闪烁：均匀亮度的点阵就是雪，灰尘是「偶尔闪一下」�?
 */
void sl_gpu_dust(float count, float size, float speed, float bright)
{
  int n = (int)(count + 0.5f);
  if (n < 0) n = 0;
  if (n > 65536) n = 65536;
  g_dustCount = n;
  g_dustSize = size > 0.0002f ? (size > 0.05f ? 0.05f : size) : 0.003f;
  g_dustSpeed = speed > 0.0f ? (speed > 4.0f ? 4.0f : speed) : 0.0f;
  g_dustBright = bright > 0.0f ? bright : 1.0f;
}
/** 绑定后续 draw 使用的纹理槽�?..SL_GPU_MAX_TEX-1）�?*/
void sl_gpu_bind(int slot)
{
  if (slot < 0 || slot >= SL_GPU_MAX_TEX)
    return;
  if (slot >= g.texCount && slot != 0)
    return;
  g.texBound = slot;
}

/* ---------------------------------------------------------------- �?*/

/* 每个 pass 一�?CB�?12 字节对齐）。同一帧里 8 个槽位互不覆盖，
 * 这样记录命令时就能随便改 g_cb，不必担�?GPU 还在读上一份�?*/
/* 投影发光面中心到屏幕 uv，按屏幕格聚类取�?8 个作为体积光光源�?
 * viewProj 是行主序：clip = M * vec4(x,y,z,1)，M 按行主序存�?
 * 纹理 uv.y=0 在屏幕上方，VSMain �?ndc �?y 向上，故 v 要翻�?*/
/* 把线�?rgb 归一化到 max=1，保留色相。全零时退回暖白�?*/
static void sl_god_norm3(float r, float g, float b, float *o)
{
  float mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
  if (mx > 1e-6f) {
    o[0] = r / mx;
    o[1] = g / mx;
    o[2] = b / mx;
  } else {
    o[0] = 1.0f;
    o[1] = 0.95f;
    o[2] = 0.85f;
  }
}

static void sl_gpu_god_sources(void)
{
  int n = 0;
  int i, j;
  int total;
  /* 世界空间聚类（并查集，不用网格）�?
     网格聚类的致命问题：球体每帧移动，一旦跨过格边界所属簇就跳�?
     �?godSrc 质心跳变 �?光晕闪烁。改成「距�?+ 色相」连边：
       �?两三角形中心�?< GOD_LINK，且 �?归一化色相夹角余�?> GOD_HUE
     才并到同一簇。球体内部三角形彼此 0.1~0.2m、同�?�?稳定成簇�?
     灯板内部同色 �?稳定成簇；不同颜色球体色相差异大 �?永不合并�?
     簇成员不随位置连续变化而跳变，闪烁根除�?*/
  #define GOD_MAXTRI 4096
  #define GOD_LINK 1.7f  /* 连边距离�? 大灯板对角，< 球体间典型间�?*/
  #define GOD_HUE 0.98f  /* 归一化色相余弦下�?*/
  static int parent[GOD_MAXTRI];
  static float tcx[GOD_MAXTRI], tcy[GOD_MAXTRI], tcz[GOD_MAXTRI];
  static float te[GOD_MAXTRI], tcl[GOD_MAXTRI][3], th[GOD_MAXTRI][3];
  static float cE[GOD_MAXTRI], cX[GOD_MAXTRI], cY[GOD_MAXTRI], cZ[GOD_MAXTRI];
  static float cR[GOD_MAXTRI], cG[GOD_MAXTRI], cB[GOD_MAXTRI], cP2[GOD_MAXTRI];
  static int seen[GOD_MAXTRI];

  memset(g_cb.godSrc, 0, sizeof(g_cb.godSrc));
  memset(g_cb.godCol, 0, sizeof(g_cb.godCol));
  memset(g_cb.godRad, 0, sizeof(g_cb.godRad));
  if (g_godStrength <= 0.0f)
    return;

  total = g.emTriN + g.godEmitN;
  g_godSrcN = 0;
  if (total <= 1)
    return;
  if (total > GOD_MAXTRI)
    total = GOD_MAXTRI;

  for (i = 0; i < total; i++) {
    const float *f = (i < g.emTriN) ? (g.emTris + i * 9u) : (g.godEmit + (i - g.emTriN) * 9u);
    float ar[3], la;
    tcx[i] = f[0]; tcy[i] = f[1]; tcz[i] = f[2];
    tcl[i][0] = f[6]; tcl[i][1] = f[7]; tcl[i][2] = f[8];
    te[i] = f[6] + f[7] + f[8];
    sl_god_norm3(tcl[i][0], tcl[i][1], tcl[i][2], ar);
    la = sqrtf(ar[0] * ar[0] + ar[1] * ar[1] + ar[2] * ar[2]);
    if (la > 1e-6f) {
      th[i][0] = ar[0] / la; th[i][1] = ar[1] / la; th[i][2] = ar[2] / la;
    } else {
      th[i][0] = th[i][1] = th[i][2] = 0.0f;
    }
    parent[i] = i;
  }

  /* 并查集 union（预归一化色相 + 路径压缩；单三角门限 1e-4 避免细霓虹灯管被全滤掉） */
  {
    float link2 = GOD_LINK * GOD_LINK;
    for (i = 0; i < total; i++) {
      if (!(te[i] > 1e-4f)) continue;
      for (j = i + 1; j < total; j++) {
        float dx, dy, dz, d2, dt;
        if (!(te[j] > 1e-4f)) continue;
        dx = tcx[j] - tcx[i]; dy = tcy[j] - tcy[i]; dz = tcz[j] - tcz[i];
        d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > link2) continue;
        dt = th[i][0] * th[j][0] + th[i][1] * th[j][1] + th[i][2] * th[j][2];
        if (dt < GOD_HUE) continue;
        {
          int a = i, b = j, t;
          while (parent[a] != a) a = parent[a];
          while (parent[b] != b) b = parent[b];
          if (a != b) parent[b] = a;
          for (t = i; parent[t] != a; ) { int nx = parent[t]; parent[t] = a; t = nx; }
          for (t = j; parent[t] != a; ) { int nx = parent[t]; parent[t] = a; t = nx; }
        }
      }
    }
  }

  /* 按根聚合：能量、能量加权质心、颜色线性累加 */
  for (i = 0; i < total; i++) { seen[i] = 0; }
  {
    int nc = 0;
    for (i = 0; i < total; i++) {
      int r;
      if (!(te[i] > 1e-4f)) continue;
      r = i;
      while (parent[r] != r) r = parent[r];
      if (!seen[r]) { seen[r] = 1; cE[nc] = 0; cX[nc] = 0; cY[nc] = 0; cZ[nc] = 0;
                      cR[nc] = 0; cG[nc] = 0; cB[nc] = 0; cP2[nc] = 0; seen[r] = nc + 1; nc++; }
      {
        int k = seen[r] - 1;
        cE[k] += te[i];
        cX[k] += tcx[i] * te[i];
        cY[k] += tcy[i] * te[i];
        cZ[k] += tcz[i] * te[i];
        cP2[k] += (tcx[i] * tcx[i] + tcy[i] * tcy[i] + tcz[i] * tcz[i]) * te[i];
        cR[k] += tcl[i][0]; cG[k] += tcl[i][1]; cB[k] += tcl[i][2];
      }
    }

    /* 取能量最高的 16 簇（聚合后再按 0.01 门槛过滤极微弱噪声簇） */
    while (n < 16) {
      int best = -1;
      float m = 0.01f;
      for (i = 0; i < nc; i++)
        if (cE[i] > m) { m = cE[i]; best = i; }
      if (best < 0 || m <= 0.01f) break;
      {
        float cx = cX[best] / m, cy = cY[best] / m, cz = cZ[best] / m;
        float varR2 = cP2[best] / m - (cx * cx + cy * cy + cz * cz);
        g_cb.godSrc[n][0] = cx;
        g_cb.godSrc[n][1] = cy;
        g_cb.godSrc[n][2] = cz;
        g_cb.godSrc[n][3] = m;
        g_cb.godRad[n] = varR2 > 0.12f ? varR2 : 0.12f;
      }
      sl_god_norm3(cR[best], cG[best], cB[best], &g_cb.godCol[n][0]);
      g_cb.godCol[n][3] = 0.0f;
      cE[best] = 0.0f;
      n++;
    }
  }

  g_godSrcN = n;
  if (g_env.godDebug) {
    static int dbgOnce = 0;
    if (!dbgOnce) {
      char buf[1024];
      int off = 0;
      dbgOnce = 1;
      off += snprintf(buf + off, sizeof(buf) - (size_t)off, "[gpu] godSources n=%d tri=%d (em=%d god=%d) |", n, total, g.emTriN, g.godEmitN);
      for (i = 0; i < n && off < (int)sizeof(buf) - 96; i++)
        off += snprintf(buf + off, sizeof(buf) - (size_t)off,
                        " [%d](%.1f,%.1f,%.1f)pw=%.2f c(%.2f,%.2f,%.2f)", i,
                        g_cb.godSrc[i][0], g_cb.godSrc[i][1], g_cb.godSrc[i][2],
                        g_cb.godSrc[i][3],
                        g_cb.godCol[i][0], g_cb.godCol[i][1], g_cb.godCol[i][2]);
      snprintf(buf + off, sizeof(buf) - (size_t)off, " | sS=%.4f sT=%.4f win=%.1f",
               g_godStrength, g_godSigma, g_godWin);
      printf("%s\n", buf);
    }
  }
  #undef GOD_MAXTRI
  #undef GOD_LINK
  #undef GOD_HUE
}

/* 从本帧自发光三角形自动提取最多 SL_TUBE_MAX 段 3D 管状面光源（用于 Karis GGX 镜面高光）。
   按「空间网格 1.05m × 色相」分桶，用两趟最远点求精确线段端点 (p0, p1)；内容哈希命中时 0 开销。 */
static void sl_gpu_tube_lights(void)
{
  int total = g.emTriN;
  if (total <= 0 || !g.tubeMap[g.idx]) {
    g.tubeCount = 0;
    return;
  }
  /* 快速哈希判定静帧缓存命中 */
  {
    unsigned long long h = 1469598103934665603ULL ^ (unsigned long long)total;
    int step = total > 256 ? total / 256 : 1;
    for (int i = 0; i < total; i += step) {
      const unsigned int *p = (const unsigned int *)(g.emTris + (size_t)i * 9u);
      h ^= p[0]; h *= 1099511628211ULL;
      h ^= p[1]; h *= 1099511628211ULL;
      h ^= p[2]; h *= 1099511628211ULL;
      h ^= p[6]; h *= 1099511628211ULL;
      h ^= p[7]; h *= 1099511628211ULL;
      h ^= p[8]; h *= 1099511628211ULL;
    }
    if (h == g.tubeCacheHash && g.tubeCount > 0) {
      memcpy(g.tubeMap[g.idx], g.tubeCpu, (size_t)g.tubeCount * sizeof(SlTubeLight));
      return;
    }
    g.tubeCacheHash = h;
  }

  #define TUBE_BUCKETS 256
  static int bHead[TUBE_BUCKETS];
  static int bNext[4096];
  static int bKx[TUBE_BUCKETS], bKy[TUBE_BUCKETS], bKz[TUBE_BUCKETS];
  static float bHr[TUBE_BUCKETS], bHg[TUBE_BUCKETS], bHb[TUBE_BUCKETS];
  static float bE[TUBE_BUCKETS], bCr[TUBE_BUCKETS], bCg[TUBE_BUCKETS], bCb[TUBE_BUCKETS];
  int nb = 0;
  int lim = total > 4096 ? 4096 : total;
  const float invCell = 1.0f / 1.15f;

  for (int i = 0; i < lim; i++) {
    const float *f = g.emTris + (size_t)i * 9u;
    float e = f[6] + f[7] + f[8];
    float nr[3], ln;
    int kx, ky, kz, hit = -1;
    if (!(e > 1e-4f)) continue;
    sl_god_norm3(f[6], f[7], f[8], nr);
    ln = sqrtf(nr[0]*nr[0] + nr[1]*nr[1] + nr[2]*nr[2]);
    if (ln < 1e-6f) continue;
    nr[0] /= ln; nr[1] /= ln; nr[2] /= ln;
    kx = (int)floorf(f[0] * invCell);
    ky = (int)floorf(f[1] * invCell);
    kz = (int)floorf(f[2] * invCell);
    /* 同格内高饱和彩色灯管优先：避免贴在彩色灯管内部的白色过曝内芯另开白光桶冲淡雾色 */
    {
      float cmax = f[6] > f[7] ? (f[6] > f[8] ? f[6] : f[8]) : (f[7] > f[8] ? f[7] : f[8]);
      float cmin = f[6] < f[7] ? (f[6] < f[8] ? f[6] : f[8]) : (f[7] < f[8] ? f[7] : f[8]);
      int isWhiteCore = (cmax > 1e-6f && (cmin / cmax) > 0.68f);
      for (int b = 0; b < nb; b++) {
        if (bKx[b] == kx && bKy[b] == ky && bKz[b] == kz) {
          if ((bHr[b]*nr[0] + bHg[b]*nr[1] + bHb[b]*nr[2]) > 0.96f) {
            hit = b;
            break;
          }
          /* 白芯落入同格已有的饱和彩色灯管桶：只叠加能量，不稀释色相 */
          if (isWhiteCore) {
            float bm = bCr[b] > bCg[b] ? (bCr[b] > bCb[b] ? bCr[b] : bCb[b]) : (bCg[b] > bCb[b] ? bCg[b] : bCb[b]);
            float bn = bCr[b] < bCg[b] ? (bCr[b] < bCb[b] ? bCr[b] : bCb[b]) : (bCg[b] < bCb[b] ? bCg[b] : bCb[b]);
            if (bm > 1e-6f && (bn / bm) < 0.55f) {
              bE[b] += e;
              hit = -2;
              break;
            }
          }
        }
      }
      if (hit == -2) continue;
    }
    if (hit < 0) {
      if (nb >= TUBE_BUCKETS) continue;
      hit = nb++;
      bHead[hit] = -1;
      bKx[hit] = kx; bKy[hit] = ky; bKz[hit] = kz;
      bHr[hit] = nr[0]; bHg[hit] = nr[1]; bHb[hit] = nr[2];
      bE[hit] = 0; bCr[hit] = 0; bCg[hit] = 0; bCb[hit] = 0;
    }
    bNext[i] = bHead[hit];
    bHead[hit] = i;
    bE[hit] += e;
    bCr[hit] += f[6]; bCg[hit] += f[7]; bCb[hit] += f[8];
  }

  /* 选能量最高的 SL_TUBE_MAX 个桶，对每个桶两趟求真实线段端点 (p0, p1) */
  int nOut = 0;
  while (nOut < (int)SL_TUBE_MAX) {
    int best = -1;
    float mx = 0.004f;
    for (int b = 0; b < nb; b++)
      if (bE[b] > mx) { mx = bE[b]; best = b; }
    if (best < 0) break;
    {
      float cx = 0, cy = 0, cz = 0;
      int idxA = bHead[best], idxB = bHead[best];
      float bestD = -1.0f;
      for (int t = bHead[best]; t >= 0; t = bNext[t]) {
        const float *f = g.emTris + (size_t)t * 9u;
        float e = f[6] + f[7] + f[8];
        cx += f[0] * e; cy += f[1] * e; cz += f[2] * e;
      }
      cx /= mx; cy /= mx; cz /= mx;
      for (int t = bHead[best]; t >= 0; t = bNext[t]) {
        const float *f = g.emTris + (size_t)t * 9u;
        float dx = f[0] - cx, dy = f[1] - cy, dz = f[2] - cz;
        float d2 = dx*dx + dy*dy + dz*dz;
        if (d2 > bestD) { bestD = d2; idxA = t; }
      }
      {
        const float *fA = g.emTris + (size_t)idxA * 9u;
        bestD = -1.0f;
        for (int t = bHead[best]; t >= 0; t = bNext[t]) {
          const float *f = g.emTris + (size_t)t * 9u;
          float dx = f[0] - fA[0], dy = f[1] - fA[1], dz = f[2] - fA[2];
          float d2 = dx*dx + dy*dy + dz*dz;
          if (d2 > bestD) { bestD = d2; idxB = t; }
        }
        {
          const float *fB = g.emTris + (size_t)idxB * 9u;
          SlTubeLight *o = &g.tubeCpu[nOut++];
          o->p0[0] = fA[0]; o->p0[1] = fA[1]; o->p0[2] = fA[2]; o->p0[3] = 0.035f;
          o->p1[0] = fB[0]; o->p1[1] = fB[1]; o->p1[2] = fB[2]; o->p1[3] = mx * 2.6f;
          sl_god_norm3(bCr[best], bCg[best], bCb[best], o->col);
          o->col[3] = 0.0f;
        }
      }
    }
    bE[best] = 0.0f;
  }
  g.tubeCount = nOut;
  if (nOut > 0)
    memcpy(g.tubeMap[g.idx], g.tubeCpu, (size_t)nOut * sizeof(SlTubeLight));
  #undef TUBE_BUCKETS
}

static void sl_gpu_cb_bind(int pass)
{
  UINT64 off = ((UINT64)g.idx * SL_GPU_CB_PASS + (UINT64)pass) * SL_GPU_CB_STRIDE;
  memcpy(g.cbMap + (size_t)off, &g_cb, sizeof(g_cb));
  ID3D12GraphicsCommandList_SetGraphicsRootConstantBufferView(g.list, 0, g.cbGpu + off);
}

/* 镜像 pass 排在这几个辅助函数之前，先声明（它们都定义在下面）�?*/
static void sl_gpu_cb_bind_copy(int pass, const void *block);
static void sl_gpu_barrier_tex(ID3D12Resource *res, D3D12_RESOURCE_STATES *state,
                               D3D12_RESOURCE_STATES after);
static void sl_gpu_vp(int w, int h);
static void sl_gpu_fullscreen(void);
static void sl_gpu_bind_vb(void);
static void sl_gpu_draw_batch(const SlGpuBatch *b);
static void sl_gpu_draw_batch_notex(const SlGpuBatch *b);

/* 单面镜像 pass：把整个场景按镜面相机渲�?mirror 的某个切片�?
 * slice=0 地板(y 平面) / 1 左墙(x 平面) / 2 右墙(x 平面)�?
 * S = 镜像矩阵（作用在 viewProj 左侧）；mode=0(Y 平面)/1(X 平面)；plane=平面坐标�?
 * 三个面共用一�?Texture2DArray 与一�?PSO，靠 mirrorPass 区分裁剪方向�?*/
static int sl_gpu_mirror_pass(int slice, const float *S, int mode, float plane)
{
  SlGpuCB mcb;
  float clearV[4] = {0.0f, 0.0f, 0.0f, 1.0f};
  D3D12_CPU_DESCRIPTOR_HANDLE rtvM = g.mirrorMs ? g.mirrorMsRtv : g.mirrorRtv[slice];
  ID3D12PipelineState *psoOpaque = mode == 0 ? g.psoMirrorY : g.psoMirrorX;
  ID3D12PipelineState *psoAdd = mode == 0 ? g.psoMirrorYAdd : g.psoMirrorXAdd;
  int mw = g.mirrorW, mh = g.mirrorH;
  int i;

  if (!psoOpaque || !g.mirror || !g.mirrorDepth)
    return 0;
  if (g.mirrorMs)
    sl_gpu_barrier_tex(g.mirrorMs, &g.mirrorMsState, D3D12_RESOURCE_STATE_RENDER_TARGET);
  memcpy(&mcb, &g_cb, sizeof(mcb));
  sl_gpu_mat4_mul(mcb.viewProj, S, g_cb.viewProj);
  sl_gpu_mat4_inv(mcb.invViewProj, mcb.viewProj);
  if (mode == 0) {
    mcb.eye[1] = 2.0f * plane - g_cb.eye[1];
  } else {
    mcb.eye[0] = 2.0f * plane - g_cb.eye[0];
  }
  mcb.screen[0] = (float)mw;
  mcb.screen[1] = (float)mh;
  mcb.screen[2] = 1.0f / (float)mw;
  mcb.screen[3] = 1.0f / (float)mh;
  /* 这一趟的 PSMain 不能采样镜像靶（它正被当渲染目标），三面开关全部置 0�?*/
  mcb.mirrorP[0] = 0.0f;
  mcb.mirrorP2[0] = 0.0f;
  mcb.mirrorP3[0] = 0.0f;
  mcb.mirrorPass[0] = (float)mode;
  mcb.mirrorPass[1] = plane;
  mcb.mirrorPass[2] = (slice == 1) ? 1.0f : -1.0f;
  /* w=1：这一趟是镜像 pass，PSSky 不要画太阳盘（否则天空里那点 ×9 的太�?
     �?bloom 晕成墙上一个大白球 —�?实测过）�?*/
  mcb.mirrorPass[3] = 1.0f;

  ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &rtvM, FALSE, &g.mirrorDsv);
  ID3D12GraphicsCommandList_ClearRenderTargetView(g.list, rtvM, clearV, 0, NULL);
  ID3D12GraphicsCommandList_ClearDepthStencilView(g.list, g.mirrorDsv, D3D12_CLEAR_FLAG_DEPTH,
                                                  1.0f, 0, 0, NULL);
  sl_gpu_vp(mw, mh);
  ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
  /* 每个镜面切片独占独立 CB 槽位（15=地板 / 16=左墙 / 17=右墙），避免同一命令列表互相覆写 */
  sl_gpu_cb_bind_copy(15 + slice, &mcb);
  /* 与主 pass 同一批纹理：t1 阴影 / t3 AO / t4 光照贴图 / t5 发光 / t8 立方阴影 / t9 聚光灯 */
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 2, g.srvGpu[4]);
  if (g.aoOn && g.aoReady)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 3, g.srvGpu[14]);
  if (g.lmOn && g.lmBaked)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 4, g.srvGpu[12]);
  if (g.emOn && g.emBaked)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 5, g.srvGpu[13]);
  if (g.godShadow)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 6, g.srvGpu[16]);
  if (g.spotShadow)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 7, g.srvGpu[17]);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 8, g.srvGpu[0]);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 10, g.srvGpu[30 + g.idx]);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 11, g.srvGpu[34 + g.idx]);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 12, g.srvGpu[33]);
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoMirrorSky);
  sl_gpu_fullscreen();
  sl_gpu_bind_vb();
  ID3D12GraphicsCommandList_SetPipelineState(g.list, psoOpaque);
  for (i = 0; i < g.nbatch; i++)
    if (!g_batch[i].ndc && !g_batch[i].blend)
      sl_gpu_draw_batch(&g_batch[i]);
  ID3D12GraphicsCommandList_SetPipelineState(g.list, psoAdd);
  for (i = 0; i < g.nbatch; i++)
    if (!g_batch[i].ndc && g_batch[i].blend == 2)
      sl_gpu_draw_batch(&g_batch[i]);
  if (g.mirrorMs) {
    sl_gpu_barrier_tex(g.mirrorMs, &g.mirrorMsState, D3D12_RESOURCE_STATE_RESOLVE_SOURCE);
    ID3D12GraphicsCommandList_ResolveSubresource(g.list, g.mirror, (UINT)slice, g.mirrorMs, 0,
                                                 SL_FMT_HDR);
  }
  return 1;
}

/* 用一份临�?CB 绑定某个槽位（镜�?pass 用）：g_cb 本身要继续给�?pass 用，
   不能为了镜像相机把它改掉。槽�?15 是唯一没被其它 pass 占用的�?*/
static void sl_gpu_cb_bind_copy(int pass, const void *block)
{
  UINT64 off = ((UINT64)g.idx * SL_GPU_CB_PASS + (UINT64)pass) * SL_GPU_CB_STRIDE;
  memcpy(g.cbMap + (size_t)off, block, sizeof(g_cb));
  ID3D12GraphicsCommandList_SetGraphicsRootConstantBufferView(g.list, 0, g.cbGpu + off);
}

static void sl_gpu_barrier_tex(ID3D12Resource *res, D3D12_RESOURCE_STATES *state,
                               D3D12_RESOURCE_STATES after)
{
  D3D12_RESOURCE_BARRIER b = {0};
  if (*state == after)
    return;
  b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
  b.Transition.pResource = res;
  b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
  b.Transition.StateBefore = *state;
  b.Transition.StateAfter = after;
  ID3D12GraphicsCommandList_ResourceBarrier(g.list, 1, &b);
  *state = after;
}

static void sl_gpu_vp(int w, int h)
{
  D3D12_VIEWPORT vp;
  D3D12_RECT sc;
  vp.TopLeftX = 0;
  vp.TopLeftY = 0;
  vp.Width = (float)w;
  vp.Height = (float)h;
  vp.MinDepth = 0.0f;
  vp.MaxDepth = 1.0f;
  sc.left = 0;
  sc.top = 0;
  sc.right = w;
  sc.bottom = h;
  ID3D12GraphicsCommandList_RSSetViewports(g.list, 1, &vp);
  ID3D12GraphicsCommandList_RSSetScissorRects(g.list, 1, &sc);
}

/* 全屏三角形：不需要顶点缓冲，�?SV_VertexID */
static void sl_gpu_fullscreen(void)
{
  ID3D12GraphicsCommandList_IASetPrimitiveTopology(g.list, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
  ID3D12GraphicsCommandList_DrawInstanced(g.list, 3, 1, 0, 0);
}

static void sl_gpu_bind_vb(void)
{
  D3D12_VERTEX_BUFFER_VIEW vbv;
  if (g.vbUsed[g.idx] == 0)
    return;
  vbv.BufferLocation = g.vbGpu[g.idx];
  vbv.SizeInBytes = g.vbUsed[g.idx];
  vbv.StrideInBytes = (UINT)sizeof(SlGpuVert);
  ID3D12GraphicsCommandList_IASetVertexBuffers(g.list, 0, 1, &vbv);
  ID3D12GraphicsCommandList_IASetPrimitiveTopology(g.list, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
  g.lastTex = -1;
}

static void sl_gpu_draw_batch(const SlGpuBatch *b)
{
  if (b->count < 3)
    return;
  if (b->tex != g.lastTex) {
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 1, g.srvGpu[b->tex]);
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 9, g.srvGpu[26 + b->tex]);
    g.lastTex = b->tex;
  }
  ID3D12GraphicsCommandList_DrawInstanced(g.list, (UINT)b->count, 1, (UINT)b->first, 0);
  g.calls += b->count / 3;
}

static void sl_gpu_draw_batch_notex(const SlGpuBatch *b)
{
  if (b->count < 3)
    return;
  ID3D12GraphicsCommandList_DrawInstanced(g.list, (UINT)b->count, 1, (UINT)b->first, 0);
  g.calls += b->count / 3;
}

/**
 * 天空亮度（SeedLang `gpu.sky(zenith horizon ground)`）�?
 *
 * 以前天空的三项亮度只能在 C 里用 SEED_GPU_SKY_ZENITH/_HORIZON/_GROUND 改，
 * 语言层拿不到 —�?于是"把背景关掉、只看一盏灯"这种最基本的调试动作做不到�?
 * 花格窗的孔洞里那一片亮天空永远在，光柱根本没法和纯黑背景对比�?
 * 三个参数都是线性强度（0 = 纯黑）。回到缺省就�?1.0 1.0 0.55�?
 */
void sl_gpu_sky(float zenith, float horizon, float ground)
{
  g_skyZenith = zenith > 0.0f ? zenith : 0.0f;
  g_skyHorizon = horizon > 0.0f ? horizon : 0.0f;
  g_skyGround = ground > 0.0f ? ground : 0.0f;
}

void sl_gpu_begin(float cr, float cg, float cb)
{
  sl_gpu_trace("begin:enter");
  if (!g.ok)
    return;
  /* 三缓冲帧并行：仅等待即将复用的当前帧槽位完成，保证 vbMap/cbMap/alloc 无竞争 */
  sl_gpu_wait_fence(g.frameFence[g.idx]);
  sl_gpu_trace("begin:waited");
  /* 只做录制准备：命令列表在 end() 里一次性 reset + 提交 */
  g.vbUsed[g.idx] = 0;
  g.nbatch = 0;
  g.verts = 0;
  g.calls = 0;
  g.lmTriN = 0;
  g.emTriN = 0;
  g.radRecvN = 0;
  g.dynEmitN = 0;
  g.godEmitN = 0;
  g.clearR = cr;
  g.clearG = cg;
  g.clearB = cb;
  g.hasWorld = 0;
  g.bmin[0] = g.bmin[1] = g.bmin[2] = 1e30f;
  g.bmax[0] = g.bmax[1] = g.bmax[2] = -1e30f;
  g.frameOpen = 1;
}

/* 提交一段顶点（�?3 个顶点一个三角形）。v �?i32 定点数组，每顶点 12 个�?
 * 这里只解�?+ 记批次；真正画在 end()，因为阴�?pass 要把同一批再画一遍�?*/
void sl_gpu_mesh(const int *v, int nVerts)
{
  int cur, base, k;
  SlGpuVert *dst;
  if (!g.ok || !g.frameOpen || nVerts < 3)
    return;
  if (nVerts % 3)
    nVerts -= nVerts % 3;
  cur = g.idx;
  if ((UINT64)g.vbUsed[cur] + (UINT64)nVerts * sizeof(SlGpuVert) > SL_GPU_VB_BYTES) {
    printf("[gpu] vertex buffer overflow (%d verts)\n", nVerts);
    return;
  }
  dst = (SlGpuVert *)(g.vbMap[cur] + g.vbUsed[cur]);
  base = (int)g.vbUsed[cur];
  const float flags0 = (float)v[11];

  for (int i = 0; i < nVerts; i++) {
    const int *s = v + i * 12;
    SlGpuVert *o = dst + i;
    int m = s[9];
    int emis = m & 0xFF;
    int rough = (m >> 8) & 0xFF;
    int spec = (m >> 16) & 0xFF;
    o->x = (float)s[0] * (1.0f / 256.0f);
    o->y = (float)s[1] * (1.0f / 256.0f);
    o->z = (float)s[2] * (1.0f / 256.0f);
    o->nx = (float)s[3] * (1.0f / 256.0f);
    o->ny = (float)s[4] * (1.0f / 256.0f);
    o->nz = (float)s[5] * (1.0f / 256.0f);
    o->u = (float)s[6] * (1.0f / 1024.0f);
    o->v = (float)s[7] * (1.0f / 1024.0f);
    {
      unsigned int c = (unsigned int)s[8];
      o->r = (float)(c & 0xFF) * (1.0f / 255.0f);
      o->g = (float)((c >> 8) & 0xFF) * (1.0f / 255.0f);
      o->b = (float)((c >> 16) & 0xFF) * (1.0f / 255.0f);
      /* s[10] 是独�?alpha�?..255）。颜色字�?0xFFRRGGBB 已顶�?int32 上限�?
       * 再把 alpha 塞进高位会让数组升级�?I64�?>i32 变空指针。s[10]==0 时退回颜色字节�?*/
      o->a = s[10] > 0 ? (float)s[10] * (1.0f / 255.0f) : (float)((c >> 24) & 0xFF) * (1.0f / 255.0f);
    }
    o->emis = (float)emis * (1.0f / 255.0f);
    o->tex = 0.0f;
    o->flags = (float)s[11];
    /* 材质：低两位字节没写就用默认电介质（粗糙 0.55 / 高光 0.16），
     * 这样老样例不改也立刻有高光和边缘光�?*/
    if (rough == 0 && spec == 0) {
      rough = 140;
      spec = 40;
    }
    o->rough = (float)rough * (1.0f / 255.0f);
    o->spec = (float)spec * (1.0f / 255.0f);
    o->ir = 0.0f; o->ig = 0.0f; o->ib = 0.0f;
  }
  /* 诊断：dump 首帧所有三角形的世界坐标，供离线找「细长薄片」�?
     SEED_GPU_DUMPTRIS=1 �?每行 [tri] flags=.. a=(x y z) b=(..) c=(..) */
  if (g_env.dumpTris) {
    static int dumpFrame = -1;
    int t;
    if (dumpFrame < 0)
      dumpFrame = g.frameNo;
    if (g.frameNo == dumpFrame) {
      for (t = 0; t + 2 < nVerts; t += 3) {
        const int *sa = v + t * 12, *sb = v + (t + 1) * 12, *sc = v + (t + 2) * 12;
        printf("[tri] flags=%.0f a=(%.4f %.4f %.4f) b=(%.4f %.4f %.4f) c=(%.4f %.4f %.4f)\n",
               flags0,
               (float)sa[0] / 256.0f, (float)sa[1] / 256.0f, (float)sa[2] / 256.0f,
               (float)sb[0] / 256.0f, (float)sb[1] / 256.0f, (float)sb[2] / 256.0f,
               (float)sc[0] / 256.0f, (float)sc[1] / 256.0f, (float)sc[2] / 256.0f);
      }
    }
  }
  if (g_env.degen) {
    static int printed = 0;
    int t;
    if (printed < 20) {
      for (t = 0; t + 2 < nVerts; t += 3) {
        const int *sa = v + t * 12, *sb = v + (t + 1) * 12, *sc = v + (t + 2) * 12;
        float ax = (float)sa[0] * (1.0f / 256.0f), ay = (float)sa[1] * (1.0f / 256.0f),
              az = (float)sa[2] * (1.0f / 256.0f);
        float bx = (float)sb[0] * (1.0f / 256.0f), by = (float)sb[1] * (1.0f / 256.0f),
              bz = (float)sb[2] * (1.0f / 256.0f);
        float cx = (float)sc[0] * (1.0f / 256.0f), cy = (float)sc[1] * (1.0f / 256.0f),
              cz = (float)sc[2] * (1.0f / 256.0f);
        float e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        float e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        float nx = e1y * e2z - e1z * e2y;
        float ny = e1z * e2x - e1x * e2z;
        float nz = e1x * e2y - e1y * e2x;
        if (sqrtf(nx * nx + ny * ny + nz * nz) * 0.5f < 1e-3f) {
          printf("[degen] flags=%.0f v=(%.3f %.3f %.3f) (%.3f %.3f %.3f) (%.3f %.3f %.3f)\n",
                 flags0, ax, ay, az, bx, by, bz, cx, cy, cz);
          printed++;
          if (printed >= 20)
            break;
        }
      }
    }
  }

  if (((g.lmOn && (!g.lmBaked ||
                    (g.lmRefresh > 0 && (g.frameNo % g.lmRefresh) == 0))) ||
       (g.emOn && (!g.emBaked || g.radOn || g.emRefresh > 0))) &&
      flags0 < 1.5f && g.lmTriN + nVerts / 3 <= g.lmTriCap) {
    int t, k;
    for (t = 0; t < nVerts; t += 3) {
      float *o = g.lmTris + (size_t)g.lmTriN * 9u;
      for (k = 0; k < 3; k++) {
        const int *s = v + (t + k) * 12;
        o[k * 3 + 0] = (float)s[0] * (1.0f / 256.0f);
        o[k * 3 + 1] = (float)s[1] * (1.0f / 256.0f);
        o[k * 3 + 2] = (float)s[2] * (1.0f / 256.0f);
      }
      g.lmTriN++;
    }
  }

  /* 材质自发光面：只�?emis 达阈值的三角形。每个面�?9 float�?
   * 中心 xyz / 法线 xyz / 线�?rgb×面积×emis。面积决定这块面发多少光�?
   * flags<1.5 = 静态世界空间；flags�? = sl_ball 动态球体（也需收集�?emit�?
   * 否则球体不进 godSrc �?无体积光晕、地面无反射光照）�?
   * flags>3.5 = GI 代理面，走下�?dynEmit 单独�?bounce=0�?*/
  if (g.emOn && (!g.emBaked || g.radOn || g.emRefresh > 0) && flags0 < 1.5f &&
      g.emTriN + nVerts / 3 <= g.emTriCap) {
    int t, k;
    /* 阈值每批算一次（含 bloom 对齐逻辑，见 sl_gpu_em_threshold）*/
    const float emThresh = sl_gpu_em_threshold();
    for (t = 0; t < nVerts; t += 3) {
      /* �?SeedLang �?int 源数组解码，**不要**回读 dst：dst �?write-combined
         映射内存里，逐字节读的延迟比解码高一个数量级（实测三处收集合�?49ms�?
         全在这里）�?*/
      const int *sa = v + t * 12, *sb = v + (t + 1) * 12, *sc = v + (t + 2) * 12;
      float ax = (float)sa[0] * (1.0f / 256.0f), ay = (float)sa[1] * (1.0f / 256.0f),
            az = (float)sa[2] * (1.0f / 256.0f);
      float bx = (float)sb[0] * (1.0f / 256.0f), by = (float)sb[1] * (1.0f / 256.0f),
            bz = (float)sb[2] * (1.0f / 256.0f);
      float cx = (float)sc[0] * (1.0f / 256.0f), cy = (float)sc[1] * (1.0f / 256.0f),
            cz = (float)sc[2] * (1.0f / 256.0f);
      float area, emis;
      float *o;
      /* emis 先判：只有极少数面发光，先滤�?99% 的三角形，叉积和开方就不用算�?*/
      emis = (float)((sa[9] & 0xFF) + (sb[9] & 0xFF) + (sc[9] & 0xFF)) * (1.0f / 765.0f);
      if (emis < emThresh)
        continue;
      {
        float e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        float e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        float nx = e1y * e2z - e1z * e2y;
        float ny = e1z * e2x - e1x * e2z;
        float nz = e1x * e2y - e1y * e2x;
        float len2 = nx * nx + ny * ny + nz * nz;
        if (len2 < 1e-9f)
          continue;
        area = 0.5f * sqrtf(len2);
      }
      o = g.emTris + (size_t)g.emTriN * 9u;
      o[0] = (ax + bx + cx) * (1.0f / 3.0f);
      o[1] = (ay + by + cy) * (1.0f / 3.0f);
      o[2] = (az + bz + cz) * (1.0f / 3.0f);
      /* 法线取顶点法线（作者指定的发光朝向），不是叉积——薄板双面都可发光，
         但「朝哪边照」由场景作者决定。必须归一化：定点 ABI �?256 缩放 + int
         截断会让 (0,1,0) 变成 (0, 255/256, 0)，kernel �?nl=dot(n,dir) 不除 |n|�?
         未归一化会把辐照度整体压低 ~0.4%，斜法线误差更大�?*/
      {
        float nnx = (float)sa[3] * (1.0f / 256.0f);
        float nny = (float)sa[4] * (1.0f / 256.0f);
        float nnz = (float)sa[5] * (1.0f / 256.0f);
        float nl2 = nnx * nnx + nny * nny + nnz * nnz;
        float inv = nl2 > 1e-9f ? 1.0f / sqrtf(nl2) : 0.0f;
        o[3] = nnx * inv;
        o[4] = nny * inv;
        o[5] = nnz * inv;
      }
      /* 颜色�?sRGB 顶点色，用精�?sRGB→linear 解码（pow 2.2 在暗部误差大�?
         绿色面板�?R=40/255 会被 pow2.2 压到 0.0185 而精确值是 0.0212�?
         �?15% —�?这正是「外溢绿光偏色」的来源之一），再乘面积�?emis�?*/
      {
        unsigned int c0 = (unsigned int)sa[8];
        float cr = sl_srgb2lin_u8(c0);
        float cg = sl_srgb2lin_u8(c0 >> 8);
        float cb = sl_srgb2lin_u8(c0 >> 16);
        /* 物理模式：辐射亮度与 shader 本体完全同值 L = albedo × emis × 2.6 × emNorm。
           emNorm 的 luma 用同一份线性 albedo 算，与 HLSL 里 dot(albedo, (0.2126,0.7152,0.0722))
           逐位同口径（shader 的 texMod.z>0.5 ⇔ 这里 g_emNorm）。 */
        float eGain = 1.0f;
        if (g_emPhys) {
          float luma = 0.2126f * cr + 0.7152f * cg + 0.0722f * cb;
          eGain = 2.6f * (g_emNorm ? 0.55f / (luma > 0.08f ? luma : 0.08f) : 1.0f);
        }
        o[6] = cr * area * emis * eGain;
        o[7] = cg * area * emis * eGain;
        o[8] = cb * area * emis * eGain;
        /* 解析积分内核要三个顶点：闭合式里面积由顶点自己带出来，
           所以这里传的是「辐射亮度」= 颜色 × emis，不再乘 area。 */
        if (g_emFace) {
          float *f = g_emFace + (size_t)g.emTriN * 12u;
          f[0] = ax; f[1] = ay; f[2] = az;
          f[3] = bx; f[4] = by; f[5] = bz;
          f[6] = cx; f[7] = cy; f[8] = cz;
          f[9] = cr * emis; f[10] = cg * emis; f[11] = cb * emis;
        }
      }
      g.emTriN++;
    }
  }

  /* 动态发光面（flags=3 球体 / flags=4 GI代理）：每帧重收�?dynEmit�?
     单独�?bounce=0 直接辐照度叠加到静态缓存，避免运动顶点打穿静态哈希�?
     flags=3 �?sl_ball 也走这里——它们每帧位置变化，不能进静�?emTris
     （否�?radHash 每帧变→每帧重烤→闪烁）�?*/
  if (g.radOn && g_radBake && flags0 > 3.5f &&
      g.dynEmitN + nVerts / 3 <= g.dynEmitCap) {
    int t;
    for (t = 0; t < nVerts; t += 3) {
      const int *sa = v + t * 12, *sb = v + (t + 1) * 12, *sc = v + (t + 2) * 12;
      float ax = (float)sa[0] * (1.0f / 256.0f), ay = (float)sa[1] * (1.0f / 256.0f),
            az = (float)sa[2] * (1.0f / 256.0f);
      float bx = (float)sb[0] * (1.0f / 256.0f), by = (float)sb[1] * (1.0f / 256.0f),
            bz = (float)sb[2] * (1.0f / 256.0f);
      float cx = (float)sc[0] * (1.0f / 256.0f), cy = (float)sc[1] * (1.0f / 256.0f),
            cz = (float)sc[2] * (1.0f / 256.0f);
      float emis = (float)((sa[9] & 0xFF) + (sb[9] & 0xFF) + (sc[9] & 0xFF)) * (1.0f / 765.0f);
      float e1x, e1y, e1z, e2x, e2y, e2z, nx, ny, nz, len2, area, *o;
      if (emis < 0.30f) continue;
      e1x=bx-ax; e1y=by-ay; e1z=bz-az;
      e2x=cx-ax; e2y=cy-ay; e2z=cz-az;
      nx=e1y*e2z-e1z*e2y; ny=e1z*e2x-e1x*e2z; nz=e1x*e2y-e1y*e2x;
      len2=nx*nx+ny*ny+nz*nz;
      if (len2 < 1e-9f) continue;
      area = 0.5f * sqrtf(len2);
      o = g.dynEmit + (size_t)g.dynEmitN * 9u;
      o[0]=(ax+bx+cx)*(1.0f/3.0f); o[1]=(ay+by+cy)*(1.0f/3.0f); o[2]=(az+bz+cz)*(1.0f/3.0f);
      {
        float nnx=(float)sa[3]*(1.0f/256.0f), nny=(float)sa[4]*(1.0f/256.0f), nnz=(float)sa[5]*(1.0f/256.0f);
        float nl2=nnx*nnx+nny*nny+nnz*nnz;
        float inv=nl2>1e-9f?1.0f/sqrtf(nl2):0.0f;
        o[3]=nnx*inv; o[4]=nny*inv; o[5]=nnz*inv;
      }
      {
        unsigned int c0=(unsigned int)sa[8];
        o[6]=sl_srgb2lin_u8(c0)*area*emis;
        o[7]=sl_srgb2lin_u8(c0>>8)*area*emis;
        o[8]=sl_srgb2lin_u8(c0>>16)*area*emis;
      }
      g.dynEmitN++;
    }
  }

  /* 体积雾光源表（独立低阈值）：只要面在自发光就收，不�?g_emThreshold�?
     球体 emis�?.43 低于烘焙门限 0.55，必须走这条独立通道才有可能出现在雾里�?
     这份表只�?sl_gpu_god_sources 读取，不参与 radiosity/lightmap 烘焙�?*/
  if (g_godStrength > 0.0f && flags0 > 2.5f &&
      g.godEmitN + nVerts / 3 <= g.godEmitCap) {
    int t;
    for (t = 0; t < nVerts; t += 3) {
      const int *sa = v + t * 12, *sb = v + (t + 1) * 12, *sc = v + (t + 2) * 12;
      float ax = (float)sa[0] * (1.0f / 256.0f), ay = (float)sa[1] * (1.0f / 256.0f),
            az = (float)sa[2] * (1.0f / 256.0f);
      float bx = (float)sb[0] * (1.0f / 256.0f), by = (float)sb[1] * (1.0f / 256.0f),
            bz = (float)sb[2] * (1.0f / 256.0f);
      float cx = (float)sc[0] * (1.0f / 256.0f), cy = (float)sc[1] * (1.0f / 256.0f),
            cz = (float)sc[2] * (1.0f / 256.0f);
      float emis = (float)((sa[9] & 0xFF) + (sb[9] & 0xFF) + (sc[9] & 0xFF)) * (1.0f / 765.0f);
      float e1x, e1y, e1z, e2x, e2y, e2z, nx, ny, nz, len2, area, *o;
      unsigned int c0;
      if (emis < 0.05f) continue;
      e1x = bx - ax; e1y = by - ay; e1z = bz - az;
      e2x = cx - ax; e2y = cy - ay; e2z = cz - az;
      nx = e1y * e2z - e1z * e2y;
      ny = e1z * e2x - e1x * e2z;
      nz = e1x * e2y - e1y * e2x;
      len2 = nx * nx + ny * ny + nz * nz;
      if (len2 < 1e-12f) continue;
      area = 0.5f * sqrtf(len2);
      o = g.godEmit + (size_t)g.godEmitN * 9u;
      o[0] = (ax + bx + cx) * (1.0f / 3.0f);
      o[1] = (ay + by + cy) * (1.0f / 3.0f);
      o[2] = (az + bz + cz) * (1.0f / 3.0f);
      o[3] = 0.0f; o[4] = 0.0f; o[5] = 0.0f;
      c0 = (unsigned int)sa[8];
      o[6] = sl_srgb2lin_u8(c0) * area * emis;
      o[7] = sl_srgb2lin_u8(c0 >> 8) * area * emis;
      o[8] = sl_srgb2lin_u8(c0 >> 16) * area * emis;
      g.godEmitN++;
    }
  }

  if (g.radOn && flags0 < 1.5f &&
      g.radRecvN + nVerts / 3 <= g.radCap) {
    int t, k;
    for (t = 0; t < nVerts; t += 3) {
      const int *sa = v + t * 12, *sb = v + (t + 1) * 12, *sc = v + (t + 2) * 12;
      float ax = (float)sa[0] * (1.0f / 256.0f), ay = (float)sa[1] * (1.0f / 256.0f),
            az = (float)sa[2] * (1.0f / 256.0f);
      float bx = (float)sb[0] * (1.0f / 256.0f), by = (float)sb[1] * (1.0f / 256.0f),
            bz = (float)sb[2] * (1.0f / 256.0f);
      float cx = (float)sc[0] * (1.0f / 256.0f), cy = (float)sc[1] * (1.0f / 256.0f),
            cz = (float)sc[2] * (1.0f / 256.0f);
      float e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      float e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
      float crx = e1y * e2z - e1z * e2y;
      float cry = e1z * e2x - e1x * e2z;
      float crz = e1x * e2y - e1y * e2x;
      float len = sqrtf(crx * crx + cry * cry + crz * crz);
      float *o;
      if (len < 1e-6f)
        continue;
      o = g.radRecv + (size_t)g.radRecvN * 16u;
      o[0] = ax; o[1] = ay; o[2] = az;
      o[3] = bx; o[4] = by; o[5] = bz;
      o[6] = cx; o[7] = cy; o[8] = cz;
      /* 法线用顶点法线（作者显式指定朝向），不用叉积—�?
         封闭房间内表面的绕序与「朝内」法线可能相反（背面可见场景）�?*/
      {
        float nnx = (float)sa[3] * (1.0f / 256.0f);
        float nny = (float)sa[4] * (1.0f / 256.0f);
        float nnz = (float)sa[5] * (1.0f / 256.0f);
        float nl2 = nnx * nnx + nny * nny + nnz * nnz;
        float inv = nl2 > 1e-9f ? 1.0f / sqrtf(nl2) : 0.0f;
        o[9] = nnx * inv;
        o[10] = nny * inv;
        o[11] = nnz * inv;
      }
      /* 线�?albedo：用首顶点色（精�?sRGB→线性），反弹时当反射率 */
      {
        unsigned int c0 = (unsigned int)sa[8];
        o[12] = sl_srgb2lin_u8(c0);
        o[13] = sl_srgb2lin_u8(c0 >> 8);
        o[14] = sl_srgb2lin_u8(c0 >> 16);
      }
      /* �?EM 收集用同一阈值：自己发光的面不再当二次光�?*/
      o[15] = ((sa[9] & 0xFF) >= (int)(sl_gpu_em_threshold() * 255.0f)) ? 1.0f : 0.0f;
      g.radVPtr[g.radRecvN] = dst + t;
      g.radRecvN++;
    }
  }

  g.vbUsed[cur] += (UINT)nVerts * (UINT)sizeof(SlGpuVert);
  g.verts += nVerts;

  /* 世界包围盒：阴影光锥按它自动拟合，不用调用方传太阳范�?*/
  if (flags0 < 1.5f) {
    for (int i = 0; i < nVerts; i++) {
      const int *s = v + i * 12;
      float vx = (float)s[0] * (1.0f / 256.0f);
      float vy = (float)s[1] * (1.0f / 256.0f);
      float vz = (float)s[2] * (1.0f / 256.0f);
      if (!(vx == vx) || !(vy == vy) || !(vz == vz))
        continue;
      if (vx < g.bmin[0]) g.bmin[0] = vx;
      if (vy < g.bmin[1]) g.bmin[1] = vy;
      if (vz < g.bmin[2]) g.bmin[2] = vz;
      if (vx > g.bmax[0]) g.bmax[0] = vx;
      if (vy > g.bmax[1]) g.bmax[1] = vy;
      if (vz > g.bmax[2]) g.bmax[2] = vz;
      g.hasWorld = 1;
    }
  }

  if (g.nbatch < SL_GPU_MAX_BATCH) {
    SlGpuBatch *b = &g_batch[g.nbatch++];
    b->first = (UINT)base / (UINT)sizeof(SlGpuVert);
    b->count = (UINT)nVerts;
    b->blend = g.blendOn;
    b->tex = g.texBound;
    b->ndc = (flags0 > 1.5f && flags0 < 2.5f) ? 1 : 0;
    b->emis = ((v[9] & 0xFF) > 140) ? 1 : 0;
  }

  if (g_env.gpuDebug && g.frameNo == 30) {
    float mnx = 1e30f, mxx = -1e30f, mny = 1e30f, mxy = -1e30f, mnz = 1e30f, mxz = -1e30f;
    int bad = 0;
    for (int i = 0; i < nVerts; i++) {
      float vx = dst[i].x, vy = dst[i].y, vz = dst[i].z;
      if (!(vx == vx) || !(vy == vy) || !(vz == vz)) { bad++; continue; }
      if (vx < mnx) mnx = vx;
      if (vx > mxx) mxx = vx;
      if (vy < mny) mny = vy;
      if (vy > mxy) mxy = vy;
      if (vz < mnz) mnz = vz;
      if (vz > mxz) mxz = vz;
    }
    printf("[gpu] batch=%d x[%.2f,%.2f] y[%.2f,%.2f] z[%.2f,%.2f] nan=%d flags0=%.1f blend=%d\n",
           nVerts, mnx, mxx, mny, mxy, mnz, mxz, bad, flags0, g.blendOn);
    fflush(stdout);
  }
  if (!g_dbgDone && g_env.gpuDebug) {
    g_dbgDone = 1;
    printf("[gpu] v0 pos=%.3f %.3f %.3f n=%.3f %.3f %.3f uv=%.3f %.3f\n",
           dst[0].x, dst[0].y, dst[0].z, dst[0].nx, dst[0].ny, dst[0].nz, dst[0].u, dst[0].v);
    printf("[gpu] nVerts=%d fb=%dx%d eye=%.2f %.2f %.2f\n", nVerts, g.fbW, g.fbH, g_cb.eye[0],
           g_cb.eye[1], g_cb.eye[2]);
    fflush(stdout);
  }
}

/* ------------------------------------------------- backbuffer 回读 �?BMP */

/* 256 字节行对齐是 D3D12 �?Buffer 纹理拷贝硬要�?*/
static UINT sl_gpu_row_pitch(UINT w) { return (w * 4u + 255u) & ~255u; }

static int sl_gpu_rb_ensure(UINT w, UINT h)
{
  D3D12_RESOURCE_DESC bd = {0};
  D3D12_HEAP_PROPERTIES bh = {0};
  if (g.rb && g.rbPitch == sl_gpu_row_pitch(w)) {
    D3D12_RESOURCE_DESC old;
    /* GetDesc 返回结构体，COBJMACROS 的宏生成不了，只能走 vtable */
    g.rb->lpVtbl->GetDesc(g.rb, &old);
    if (old.Height >= h)
      return 1;
  }
  if (g.rb) {
    ID3D12Resource_Release(g.rb);
    g.rb = NULL;
  }
  g.rbPitch = sl_gpu_row_pitch(w);
  bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  bd.Width = (UINT64)g.rbPitch * h;
  bd.Height = 1;
  bd.DepthOrArraySize = 1;
  bd.MipLevels = 1;
  bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  bd.SampleDesc.Count = 1;
  bh.Type = D3D12_HEAP_TYPE_READBACK;
  bh.CPUPageProperty = D3D12_CPU_PAGE_PROPERTY_UNKNOWN;
  bh.MemoryPoolPreference = D3D12_MEMORY_POOL_UNKNOWN;
  if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &bh, D3D12_HEAP_FLAG_NONE, &bd,
                                                  D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                  &IID_ID3D12Resource, (void **)&g.rb))) {
    g.rb = NULL;
    return 0;
  }
  return 1;
}

/* 在命令列表关闭前调用：把当前 backbuffer 拷到回读缓冲，并置回 PRESENT 状�?*/
static int sl_gpu_record_copy(void)
{
  D3D12_TEXTURE_COPY_LOCATION src = {0}, dst = {0};
  D3D12_RESOURCE_BARRIER b = {0};
  D3D12_BOX box;
  int cur = g.idx;

  if (!g.rb)
    return 0;
  b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
  b.Transition.pResource = g.rt[cur];
  b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
  b.Transition.StateBefore = D3D12_RESOURCE_STATE_RENDER_TARGET;
  b.Transition.StateAfter = D3D12_RESOURCE_STATE_COPY_SOURCE;
  ID3D12GraphicsCommandList_ResourceBarrier(g.list, 1, &b);

  src.pResource = g.rt[cur];
  src.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
  src.SubresourceIndex = 0;
  dst.pResource = g.rb;
  dst.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
  dst.PlacedFootprint.Offset = 0;
  dst.PlacedFootprint.Footprint.Format = DXGI_FORMAT_R8G8B8A8_UNORM; /* 必须与交换链一�?*/
  dst.PlacedFootprint.Footprint.Width = (UINT)g.fbW;
  dst.PlacedFootprint.Footprint.Height = (UINT)g.fbH;
  dst.PlacedFootprint.Footprint.Depth = 1;
  dst.PlacedFootprint.Footprint.RowPitch = g.rbPitch;
  box.left = 0; box.top = 0; box.front = 0;
  box.right = (UINT)g.fbW; box.bottom = (UINT)g.fbH; box.back = 1;
  ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, &box);

  b.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_SOURCE;
  b.Transition.StateAfter = D3D12_RESOURCE_STATE_PRESENT;
  ID3D12GraphicsCommandList_ResourceBarrier(g.list, 1, &b);
  return 1;
}

/* GPU 侧已完成后调用：Map 回读缓冲，写 32bpp 顶行在前�?BMP */
static int sl_gpu_write_bmp(const char *path)
{
  unsigned char *p = NULL;
  D3D12_RANGE rr;
  FILE *fp;
  UINT w = (UINT)g.fbW, h = (UINT)g.fbH;
  unsigned char hdr[54];
  size_t rowBytes = (size_t)w * 4;
  UINT y;

  if (!g.rb)
    return 0;
  rr.Begin = 0;
  rr.End = (SIZE_T)g.rbPitch * h;
  if (FAILED(ID3D12Resource_Map(g.rb, 0, &rr, (void **)&p)) || !p)
    return 0;

  memset(hdr, 0, sizeof(hdr));
  hdr[0] = 'B'; hdr[1] = 'M';
  {
    UINT32 fsz = (UINT32)(54 + rowBytes * h);
    memcpy(hdr + 2, &fsz, 4);
    {
      UINT32 off = 54;
      memcpy(hdr + 10, &off, 4);
    }
    {
      UINT32 dib = 40;
      memcpy(hdr + 14, &dib, 4);
    }
    memcpy(hdr + 18, &w, 4);
    {
      int nh = -(int)h; /* 负高�?= 顶行在前，省一次翻�?*/
      memcpy(hdr + 22, &nh, 4);
    }
    {
      UINT16 planes = 1, bpp = 32;
      memcpy(hdr + 26, &planes, 2);
      memcpy(hdr + 28, &bpp, 2);
    }
  }

  fp = fopen(path, "wb");
  if (!fp) {
    ID3D12Resource_Unmap(g.rb, 0, NULL);
    return 0;
  }
  fwrite(hdr, 1, 54, fp);
  { /* 交换链是 RGBA8，BMP �?BGRA：逐行�?R/B */
    unsigned char *line = (unsigned char *)malloc(rowBytes);
    if (!line) {
      fclose(fp);
      ID3D12Resource_Unmap(g.rb, 0, NULL);
      return 0;
    }
    for (y = 0; y < h; y++) {
      const unsigned char *s = p + (size_t)y * g.rbPitch;
      size_t x;
      for (x = 0; x < rowBytes; x += 4) {
        line[x + 0] = s[x + 2];
        line[x + 1] = s[x + 1];
        line[x + 2] = s[x + 0];
        line[x + 3] = s[x + 3];
      }
      fwrite(line, 1, rowBytes, fp);
    }
    free(line);
  }
  fclose(fp);
  ID3D12Resource_Unmap(g.rb, 0, NULL);
  printf("[gpu] dumped %ux%u -> %s\n", w, h, path);
  fflush(stdout);
  return 1;
}

/* 后处理单 pass：全屏三角形 + 独立 CB 槽位�?
 * tableSlot 是描述符堆下标：5=scene 6=A0 7=A1 8=B0 9=B1�?*/
static void sl_gpu_post_pass(ID3D12PipelineState *pso, D3D12_CPU_DESCRIPTOR_HANDLE rtv, int w, int h,
                             int pass, int tableSlot, float dirX, float dirY)
{
  ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &rtv, FALSE, NULL);
  sl_gpu_vp(w, h);
  ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.postSig);
  g_cb.post[0] = 1.0f / (float)w;
  g_cb.post[1] = 1.0f / (float)h;
  g_cb.fogParam[2] = dirX;
  g_cb.fogParam[3] = dirY;
  sl_gpu_cb_bind(pass);
  ID3D12GraphicsCommandList_SetPipelineState(g.list, pso);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 1, g.srvGpu[tableSlot]);
  sl_gpu_fullscreen();
}

static void sl_gpu_ao_blur_pass(D3D12_CPU_DESCRIPTOR_HANDLE rtv, int pass, int srcSlot,
                                float dirX, float dirY)
{
  ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &rtv, FALSE, NULL);
  sl_gpu_vp(g.aoW, g.aoH);
  ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.postSig);
  g_cb.post[0] = 1.0f / (float)g.aoW;
  g_cb.post[1] = 1.0f / (float)g.aoH;
  g_cb.fogParam[2] = dirX;
  g_cb.fogParam[3] = dirY;
  sl_gpu_cb_bind(pass);
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoAoBlur);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 1, g.srvGpu[srcSlot]);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 3, g.srvGpu[15]); /* t6=depth */
  sl_gpu_fullscreen();
}

/* ============================ 自动曝光（eye adaptation）============================
 * 影视镜头 / 人眼在暗室里能看见霓虹照亮周围，靠的不是灯更亮，而是曝光 +10~14 EV。
 * 实测 1cm 霓虹（radiance 5.7）照到 1.25m 外的地面：E≈5e-4，albedo 0.1 的出射
 * radiance ≈ 1.6e-5 —— 曝光 1.0 下是 0 级黑；曝光 1.5e4 才到中灰。
 * 流程：每 2 帧把 HDR 场景降到 8x8 的 log2 亮度靶并拷到 readback；再隔 2 帧
 * 才读（此时 GPU 早已完成，Map 不阻塞）。CPU 求均值 → 目标 log2 曝光 =
 * log2(key) - avg；在 log 域按速度平滑趋近（人眼适应也近似对数时间）。
 * 曝光夹在 [2^-10, 2^+18]：下限防纯黑场景把噪声放大成雪花，上限防 NaN。 */
#define SL_AE_RES 8
#define SL_AE_ROW_PITCH 256u /* 8 texel x 4B = 32B，CopyTextureRegion 要求 256 对齐 */
#define SL_AE_LOG_MIN (-10.0f)
#define SL_AE_LOG_MAX (18.0f)
static ID3D12Resource *g_aeTex = NULL; /* 8x8 R32F：log2 亮度 */
static ID3D12Resource *g_aeRb = NULL;  /* readback：8x8 R32F */
static ID3D12DescriptorHeap *g_aeRtvHeap = NULL;
static D3D12_CPU_DESCRIPTOR_HANDLE g_aeRtv;
static D3D12_RESOURCE_STATES g_aeState = D3D12_RESOURCE_STATE_RENDER_TARGET;
static int g_autoExp = 0;
static int g_aeInit = 0;     /* 第一次拿到测光结果直接到位，不从 1.0 慢慢爬 */
static int g_aeHave = 0;     /* 已拿到至少一次有效测光 */
static int g_aePending = 0;   /* 已录制拷贝、尚待读回的帧数 */
static float g_aeKey = 0.18f; /* 测光目标：场景几何平均亮度落在线性 0.18 */
static float g_aeSpeed = 1.5f;/* 适应速度（1/秒）；影视常用 1~3，人眼暗适应要几十秒 */
static float g_aeLog = 0.0f;  /* 当前 log2 曝光 */
static float g_aeAvg = 0.0f; /* 最近一次测光的平均 log2 亮度（诊断用） */
static LARGE_INTEGER g_aeT0;  /* 平滑用的墙钟 */
static int g_aeHaveT = 0;

static int sl_gpu_create_ae(void)
{
  if (g_aeTex)
    return 1;
  if (!sl_gpu_tex2d(&g_aeTex, SL_AE_RES, SL_AE_RES, DXGI_FORMAT_R32_FLOAT,
                    D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET, D3D12_RESOURCE_STATE_RENDER_TARGET))
    return 0;
  {
    D3D12_DESCRIPTOR_HEAP_DESC hd = {0};
    hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
    hd.NumDescriptors = 1;
    if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &hd, &IID_ID3D12DescriptorHeap,
                                                  (void **)&g_aeRtvHeap)))
      return 0;
    g_aeRtvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(g_aeRtvHeap, &g_aeRtv);
    ID3D12Device_CreateRenderTargetView(g.dev, g_aeTex, NULL, g_aeRtv);
  }
  {
    D3D12_HEAP_PROPERTIES hp = {0};
    D3D12_RESOURCE_DESC bd = {0};
    hp.Type = D3D12_HEAP_TYPE_READBACK;
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = (UINT64)SL_AE_ROW_PITCH * SL_AE_RES;
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    bd.SampleDesc.Count = 1;
    if (FAILED(ID3D12Device_CreateCommittedResource(g.dev, &hp, D3D12_HEAP_FLAG_NONE, &bd,
                                                    D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                                    &IID_ID3D12Resource, (void **)&g_aeRb)))
      return 0;
  }
  return 1;
}

/** `gpu.autoExposure(on, key, speed)`：自动曝光。key = 几何平均亮度的目标
 *  （0.18 中灰，电影测光；暗场景想更亮给 0.3~0.5），speed = 每秒收敛比例。
 *  关闭后曝光回到 gpu.grade / SEED_GPU_EXPOSURE 设的手动值。 */
void sl_gpu_auto_exposure(float on, float key, float speed)
{
  g_autoExp = on > 0.5f ? 1 : 0;
  if (key > 0.0f)
    g_aeKey = key > 4.0f ? 4.0f : key;
  if (speed > 0.0f)
    g_aeSpeed = speed > 30.0f ? 30.0f : speed;
  g_aeInit = 0;
  g_aePending = 0;
  g_aeHaveT = 0;
  if (!g_autoExp)
    g_exposure = g_exposureManual; /* 关闭：回到手动曝光 */
}

static void sl_gpu_auto_exposure_step(void)
{
  if (!g_autoExp)
    return;
  if (!g.psoAe) {
    if (!sl_gpu_make_pso(&g.psoAe, "VSFull", "PSAutoExp", 1, DXGI_FORMAT_R32_FLOAT, 0, 0, 0,
                         g.postSig, 1)) {
      printf("[gpu] autoExposure: PSAutoExp 编译失败，关闭\n");
      g_autoExp = 0;
      return;
    }
  }
  if (!sl_gpu_create_ae()) {
    printf("[gpu] autoExposure: 资源创建失败，关闭\n");
    g_autoExp = 0;
    return;
  }
  /* 1. 读两帧前录制的拷贝（先等对应的 aeFence 完成，保证三缓冲并行下零数据竞争） */
  if (g_aePending > 0) {
    g_aePending--;
    if (g_aePending == 0) {
      void *p = NULL;
      D3D12_RANGE rr = {0, 0};
      sl_gpu_wait_fence(g.aeFence);
      if (SUCCEEDED(ID3D12Resource_Map(g_aeRb, 0, &rr, &p))) {
        double acc = 0.0;
        float vals[SL_AE_RES * SL_AE_RES];
        int x, y, n = 0;
        for (y = 0; y < SL_AE_RES; y++) {
          const float *row = (const float *)((const char *)p + (size_t)y * SL_AE_ROW_PITCH);
          for (x = 0; x < SL_AE_RES; x++) {
            float v = row[x];
            if (!(v > -30.0f && v < 30.0f))
              continue; /* NaN / Inf 格子丢弃 */
            acc += v;
            vals[n++] = v;
          }
        }
        /* debug 打印必须在 Unmap 之前读映射内存 */
        if (g_env.aeDebug && (g.frameNo % 20) == 0) {
          int yy;
          printf("[ae] raw 8x8 log2 (n=%d):\n", n);
          for (yy = 0; yy < SL_AE_RES; yy++) {
            const float *row = (const float *)((const char *)p + (size_t)yy * SL_AE_ROW_PITCH);
            int xx;
            printf("  ");
            for (xx = 0; xx < SL_AE_RES; xx++) printf("%6.2f", row[xx]);
            printf("\n");
          }
        }
        {
          D3D12_RANGE rw = {0, 0};
          ID3D12Resource_Unmap(g_aeRb, 0, &rw);
        }
        if (n > 0) {
          float pct = g_env.aePct;
          if (pct > 0.0f) {
            int i, j;
            if (pct > 1.0f) pct = 1.0f;
            for (i = 1; i < n; i++) {
              float v = vals[i];
              j = i - 1;
              while (j >= 0 && vals[j] > v) { vals[j + 1] = vals[j]; j--; }
              vals[j + 1] = v;
            }
            g_aeAvg = vals[(int)((n - 1) * pct)];
          } else {
            g_aeAvg = (float)(acc / n);
          }
          g_aeHave = 1;
        }
      }
    }
  }
  /* 2. 平滑趋近目标曝光 */
  if (g_aePending == 0 && g_aeHave) {
    float target = log2f(g_aeKey > 1e-6f ? g_aeKey : 1e-6f) - g_aeAvg;
    float now, dt = 1.0f / 60.0f;
    LARGE_INTEGER t, f;
    if (target < SL_AE_LOG_MIN) target = SL_AE_LOG_MIN;
    if (target > SL_AE_LOG_MAX) target = SL_AE_LOG_MAX;
    QueryPerformanceCounter(&t);
    QueryPerformanceFrequency(&f);
    now = (float)((double)t.QuadPart / (double)f.QuadPart);
    if (g_aeHaveT)
      dt = now - (float)((double)g_aeT0.QuadPart / (double)f.QuadPart);
    g_aeT0 = t;
    g_aeHaveT = 1;
    if (dt < 0.0f) dt = 0.0f;
    if (dt > 0.25f) dt = 0.25f;
    if (!g_aeInit) {
      g_aeLog = target;
      g_aeInit = 1;
    } else {
      g_aeLog += (target - g_aeLog) * (1.0f - expf(-g_aeSpeed * dt));
    }
    g_exposure = exp2f(g_aeLog);
    if (g_env.aeDebug && (g.frameNo % 20) == 0)
      printf("[ae] frame=%d avgLog2=%.3f target=%.3f log2E=%.3f exposure=%.4g dt=%.3f\n",
             g.frameNo, g_aeAvg, target, g_aeLog, (double)g_exposure, (double)dt);
  }
  /* 3. 录制测光 + 拷贝（每 2 帧一次），独占 CB 槽位 18（不与平面反射撞槽） */
  if ((g.frameNo & 1) == 0 && g_aePending == 0) {
    D3D12_TEXTURE_COPY_LOCATION src = {0}, dst = {0};
    sl_gpu_barrier_tex(g_aeTex, &g_aeState, D3D12_RESOURCE_STATE_RENDER_TARGET);
    sl_gpu_post_pass(g.psoAe, g_aeRtv, SL_AE_RES, SL_AE_RES, 18, 5, 0.0f, 0.0f); /* t0=scene(HDR) */
    sl_gpu_barrier_tex(g_aeTex, &g_aeState, D3D12_RESOURCE_STATE_COPY_SOURCE);
    src.pResource = g_aeTex;
    src.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    dst.pResource = g_aeRb;
    dst.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    dst.PlacedFootprint.Footprint.Format = DXGI_FORMAT_R32_FLOAT;
    dst.PlacedFootprint.Footprint.Width = SL_AE_RES;
    dst.PlacedFootprint.Footprint.Height = SL_AE_RES;
    dst.PlacedFootprint.Footprint.Depth = 1;
    dst.PlacedFootprint.Footprint.RowPitch = SL_AE_ROW_PITCH;
    ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
    g_aePending = 2;
    g.aeRecordedThisFrame = 1;
  }
}

/* bloom 阈值恒在曝光后域（=scene 原始 HDR 域，因为曝光移到合成才做）。
   旧版把阈值除以曝光，是为了配合「bloom 跟着 scene 一起被曝光」的错误结构；
   现在 bloom 在曝光后加，阈值固定 1.05，霓虹本体(5.7)过阈值、墙面(1e-5)不过。 */
static float sl_gpu_bloom_threshold_now(void)
{
  return g_bloomThreshold;
}


void sl_gpu_end(void)
{
  sl_gpu_trace("end:enter");
  int cur = g.idx;
  int doDump;
  int i;
  float cx = 0.0f, cy = 0.0f, cz = 0.0f, radius = 8.0f;
  float col[4];

  if (!g.ok || !g.frameOpen)
    return;

  /* ---- 阴影光锥：按本帧世界包围盒自动拟合，调用方不用管太阳范围 ---- */
  if (g.hasWorld) {
    float ex = g.bmax[0] - g.bmin[0];
    float ey = g.bmax[1] - g.bmin[1];
    float ez = g.bmax[2] - g.bmin[2];
    cx = (g.bmin[0] + g.bmax[0]) * 0.5f;
    cy = (g.bmin[1] + g.bmax[1]) * 0.5f;
    cz = (g.bmin[2] + g.bmax[2]) * 0.5f;
    radius = 0.5f * sqrtf(ex * ex + ey * ey + ez * ez);
    if (radius < 6.0f)
      radius = 6.0f;
    /* 地表平面动辄几百单位，会把光锥撑到纹�?0.3 米、阴影全糊�?
     * 封顶 80 单位�?048 �?�?纹素 0.08 米，远景交给雾遮�?*/
    if (radius > 80.0f)
      radius = 80.0f;
  }
  {
    float dx = -g_cb.lightDir[0], dy = -g_cb.lightDir[1], dz = -g_cb.lightDir[2];
    float dl = sqrtf(dx * dx + dy * dy + dz * dz);
    float view[16], proj[16];
    float dist;
    if (dl < 1e-5f) { dx = 0.3f; dy = 0.8f; dz = 0.5f; dl = 1.0f; }
    dx /= dl;
    dy /= dl;
    dz /= dl;
    dist = radius * 2.4f;
    sl_gpu_look_at(view, cx + dx * dist, cy + dy * dist, cz + dz * dist, cx, cy, cz);
    sl_gpu_ortho(proj, radius * 1.08f, 0.1f, dist + radius * 2.2f);
    sl_gpu_mat4_mul(g_cb.lightVP, view, proj);
    g_cb.misc[1] = (2.0f * radius * 1.08f) / (float)SL_GPU_SHADOW;
  }
  sl_gpu_mat4_inv(g_cb.invViewProj, g_cb.viewProj);
  /* post[2] 现在由合�?pass 写成 bloom 近场权重（原先是 frameNo*0.016�?
     颗粒改成静态屏幕哈希后就没人用了）。这里不再赋值，避免两处语义打架�?*/
  /* misc 每帧重建：合�?pass 会把 misc[0..1] 借去存纹素尺寸，
   * 不还原的话下一帧阴影步长变�?1/宽、法线偏移几乎为 0 �?满屏自阴影�?*/
  g_cb.misc[0] = 1.5f / (float)SL_GPU_SHADOW;
  g_cb.misc[2] = g_shadowOn ? 1.0f : 0.0f;
  g_cb.misc[3] = g_env.psProbe;
  /* 屏幕尺寸�?PSMain �?SV_POSITION 换成 uv，AO 是屏幕空间的 */
  g_cb.screen[0] = (float)g.fbW;
  g_cb.screen[1] = (float)g.fbH;
  g_cb.screen[2] = 1.0f / (float)g.fbW;
  g_cb.screen[3] = 1.0f / (float)g.fbH;
  g_cb.aoParam[0] = (g.aoOn && g.aoReady) ? 1.0f : 0.0f;
  g_cb.aoParam[1] = g_aoStrength;
  g_cb.aoParam[2] = g_aoRadius;
  g_cb.aoParam[3] = g_aoBias;
  g_cb.lmXZ[0] = g.lmMinX;
  g_cb.lmXZ[1] = g.lmMinZ;
  g_cb.lmXZ[2] = g.lmSpanX > 0.0f ? 1.0f / g.lmSpanX : 0.0f;
  g_cb.lmXZ[3] = g.lmSpanZ > 0.0f ? 1.0f / g.lmSpanZ : 0.0f;
  g_cb.lmFill[0] = g_lmDir[0];
  g_cb.lmFill[1] = g_lmDir[1];
  g_cb.lmFill[2] = g_lmDir[2];
  g_cb.lmFill[3] = g_lmStrength;
  /* 冷色补光：与主光的暖色形成对比，A/B 图里一眼能看出第二光源的贡献�?*/
  g_cb.lmColor[0] = 0.42f;
  g_cb.lmColor[1] = 0.62f;
  g_cb.lmColor[2] = 1.0f;
  g_cb.lmColor[3] = (g.lmOn && g.lmBaked) ? 1.0f : 0.0f;
  /* radiosity 的辐照度总倍率。标准式 E = ρEA·cosθi·cosθj / (π·d²)�?
     kernel 里少除了一�?π —�?所以严格校准值约 1/π = 0.318�?
     默认仍给 1.0（历史画面的基准，改默认会影响所有已归档对比图）�?
     �?SEED_GPU_RAD_STRENGTH 覆盖即可做校准对比�?*/
  g_cb.emParam[0] = g_radStrength;
  g_cb.emParam[1] = (g.emOn && g.emBaked) ? 1.0f : 0.0f;
  g_cb.emParam[2] = g_bloomSat ? 1.0f : 0.0f;
  g_cb.emParam[3] = (g.radOn && g.radBaked) ? 1.0f : 0.0f;

  /* ---- 物理化光照参数（每帧重建，合�?pass 会借用 misc/post，不能只设一次） ---- */
  g_cb.pbr[0] = g_pbrOn ? 1.0f : 0.0f;
  g_cb.pbr[1] = g_specScale;
  g_cb.pbr[2] = g_iblScale;
  g_cb.pbr[3] = g_aoDirect;
  g_cb.shadowP[0] = g_lightAngle;
  g_cb.shadowP[1] = g_shadowSearch;
  g_cb.shadowP[2] = g_shadowMaxPen;
  g_cb.shadowP[3] = (float)g_shadowTaps;
  g_cb.skyP[0] = g_skyZenith;
  g_cb.skyP[1] = g_skyHorizon;
  g_cb.skyP[2] = g_skyGround;
  g_cb.skyP[3] = g_sunDisc;
  /* 聚光灯（每帧重建，与雾无关）：以前只在体积雾�?if(g_godStrength>0) 块里填，
     于是 gpu.godray(σs=0) 关掉雾时，聚光灯的表面照明也一起消失�?*/
  g_cb.spotPos[0] = g_spot[0]; g_cb.spotPos[1] = g_spot[1];
  g_cb.spotPos[2] = g_spot[2]; g_cb.spotPos[3] = g_spotPower;
  g_cb.spotDir[0] = g_spotDir[0]; g_cb.spotDir[1] = g_spotDir[1];
  g_cb.spotDir[2] = g_spotDir[2]; g_cb.spotDir[3] = g_spotCosOut;
  g_cb.spotCol[0] = g_spotRGB[0]; g_cb.spotCol[1] = g_spotRGB[1];
  g_cb.spotCol[2] = g_spotRGB[2]; g_cb.spotCol[3] = g_spotCosIn;
  g_cb.spotFx[0] = g_spotSoften * g_spotSoften;
  g_cb.spotFx[1] = g_spotMaxDist;
  { static float s_spotDbg = -1.0f;
    if (s_spotDbg < 0.0f) { const char *d = getenv("SEED_SPOT_DBG"); s_spotDbg = d ? (float)atof(d) : 0.0f; }
    g_cb.spotFx[3] = s_spotDbg; }
  /* 聚光灯视角的 view*proj：给 2D 阴影用。视锥取外锥�?1.15 倍，保证光斑边缘也在图内�?*/
  {
    float sv[16], spj[16];
    float fov = 2.0f * (float)(acos((double)g_spotCosOut) * 57.2957795);
    if (fov < 8.0f) fov = 8.0f;
    if (fov > 120.0f) fov = 120.0f;
    sl_gpu_look_at(sv, g_spot[0], g_spot[1], g_spot[2],
                   g_spot[0] + g_spotDir[0], g_spot[1] + g_spotDir[1], g_spot[2] + g_spotDir[2]);
    sl_gpu_persp(spj, fov * 2.30f, 1.0f, 0.5f, 30.0f);
    sl_gpu_mat4_mul(g_cb.spotVP, sv, spj);
    g_cb.spotS[0] = (g.spotShadow && g_spotPower > 0.0f) ? 1.0f : 0.0f;
    g.spotS_on = (g.spotShadow != NULL && g_spotPower > 0.0f && g_godSunAmt >= 0.0f) ? 1 : 0;
    g_cb.spotS[1] = (float)SL_SPOT_SHADOW;
    g_cb.spotS[2] = 0.0f;
    /* spotS.w：雾里聚光灯遮挡�?A/B 开关（1=开）。表面那一路上限不�?—�?
       关掉它只影响体积雾里的光柱遮挡，便于单独判断雾这一路的画质�?*/
    g_cb.spotS[3] = g_env.godNoSpotVis ? 0.0f : 1.0f;
  }
  {
    int haveTgt = g.mirror ? 1 : 0;
    g_cb.mirrorP[0] = (haveTgt && g_mirrorOn && g_mirrorStrength > 0.0f && g.psoMirrorY) ? 1.0f : 0.0f;
    g_cb.mirrorP[1] = g_mirrorStrength;
    g_cb.mirrorP[2] = g_mirrorBlur;
    g_cb.mirrorP[3] = g_mirrorY;
    g_cb.mirrorP2[0] = (haveTgt && g_wallOn && g_wallStrength > 0.0f && g.psoMirrorX) ? 1.0f : 0.0f;
    g_cb.mirrorP2[1] = g_wallStrength;
    g_cb.mirrorP2[2] = g_wallBlur;
    g_cb.mirrorP2[3] = g_wallXL;
    g_cb.mirrorP3[0] = (haveTgt && g_wallOn && g_wallStrength > 0.0f && g.psoMirrorX) ? 1.0f : 0.0f;
    g_cb.mirrorP3[1] = g_wallStrength;
    g_cb.mirrorP3[2] = g_wallBlur;
    g_cb.mirrorP3[3] = g_wallXR;
    g_cb.mirrorPass[0] = 0.0f;
    g_cb.mirrorPass[1] = 0.0f;
    g_cb.mirrorPass[2] = 1.0f;
    g_cb.mirrorPass[3] = 0.0f;
  }
  /* 尘埃粒子：位置在 VS 里生成，这里只给 4 个数。时间单独喂 —�?场景 pass �?
     合成早，heatAnim.x 那时还是上一帧的值（�?16ms 无所谓，但写清楚更好）�?*/
  g_cb.dustP[0] = (float)g_dustCount;
  g_cb.dustP[1] = g_dustSize;
  g_cb.dustP[2] = g_dustSpeed;
  g_cb.dustP[3] = g_dustBright;
  g_cb.heatAnim[0] = (float)g.frameNo * 0.016f;
  g_cb.fogP[0] = g_fogDensity;
  /* 体积雾开启时给一个默认密度（即使表面雾关着，空气里也有微粒）�?
     fogP.y �?god shader 里是高度衰减系数；fogP.x>0 才走表面物理雾�?
     这里不强制开表面�?—�?体积光独立于表面消光，只有介质散射�?*/
  g_cb.fogP[1] = g_fogHeight;
  g_cb.fogP[2] = 0.0f; /* 参考高度：地面 y=0 */
  g_cb.fogP[3] = g_fogPhase;
  g_cb.texMod[0] = g_texMod;
  g_cb.texMod[1] = g_ambScale;
  g_cb.texMod[2] = g_emNorm ? 1.0f : 0.0f;
  g_cb.postFx[0] = g_bloomNear;
  g_cb.postFx[1] = g_bloomFar;
  g_cb.postFx[2] = (float)g_godSteps;
  g_cb.postFx[3] = g_godSigma;

  g.frameNo++;
  doDump = (g.dumpPath[0] && !g.dumpDone && g.frameNo >= g.dumpFrame &&
            g.frameNo < g.dumpFrame + (g.dumpSeq > 0 ? g.dumpSeq : 1));

  ID3D12CommandAllocator_Reset(g.alloc[cur]);
  ID3D12GraphicsCommandList_Reset(g.list, g.alloc[cur], NULL);
  ID3D12GraphicsCommandList_SetDescriptorHeaps(g.list, 1, &g.srvHeap);

  /* ============ 0.5 CUDA 光照贴图烘焙（首帧一次，�?REFRESH 重烘�?============
   * 注意在命令列�?Reset 之后：CUDA 算完直接�?UPLOAD 堆，再记一条上传拷贝�?*/
  if (g.lmOn && g_lmBake && g.lmTriN > 0 &&
      (!g.lmBaked || (g.lmRefresh > 0 && (g.frameNo % g.lmRefresh) == 0))) {
    ULONGLONG t0 = GetTickCount64();
    float bmin[3] = {g.bmin[0], g.bmin[1], g.bmin[2]};
    float bmax[3] = {g.bmax[0], g.bmax[1], g.bmax[2]};
    int n = g_lmRes * g_lmRes, i, rc;
    float padX = (bmax[0] - bmin[0]) * 0.02f;
    float padZ = (bmax[2] - bmin[2]) * 0.02f;
    sl_gpu_trace("lm-bake:in");
    rc = g_lmBake(g.lmTris, g.lmTriN, bmin, bmax, g_lmRes, g_lmDir, g.lmHost);
    if (rc == 1) {
      D3D12_TEXTURE_COPY_LOCATION src = {0}, dst = {0};
      g.lmMinX = bmin[0] - padX;
      g.lmMinZ = bmin[2] - padZ;
      g.lmSpanX = (bmax[0] - bmin[0]) + 2.0f * padX;
      g.lmSpanZ = (bmax[2] - bmin[2]) + 2.0f * padZ;
      for (i = 0; i < n; i++)
        g.lmHalf[i] = sl_f2h(g.lmHost[i]);
      if (g.frameNo > 1)
        sl_gpu_wait();
      for (i = 0; i < g_lmRes; i++)
        memcpy(g.lmUpMap + (size_t)i * g.lmUpPitch, g.lmHalf + (size_t)i * g_lmRes,
               (size_t)g_lmRes * 2u);
      sl_gpu_barrier_tex(g.lmTex, &g.lmTexState, D3D12_RESOURCE_STATE_COPY_DEST);
      src.pResource = g.lmUp;
      src.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
      src.PlacedFootprint.Footprint.Format = DXGI_FORMAT_R16_FLOAT;
      src.PlacedFootprint.Footprint.Width = (UINT)g_lmRes;
      src.PlacedFootprint.Footprint.Height = (UINT)g_lmRes;
      src.PlacedFootprint.Footprint.Depth = 1;
      src.PlacedFootprint.Footprint.RowPitch = g.lmUpPitch;
      dst.pResource = g.lmTex;
      dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
      ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
      sl_gpu_barrier_tex(g.lmTex, &g.lmTexState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
      g.lmBaked = 1;
      {
        const char *lmPath = g_env.lmDumpPath;
        if (lmPath && lmPath[0]) {
          FILE *fp = fopen(lmPath, "wb");
          if (fp) {
            fprintf(fp, "P5\n%d %d\n255\n", g_lmRes, g_lmRes);
            for (i = 0; i < n; i++) {
              int q = (int)(g.lmHost[i] * 255.0f + 0.5f);
              fputc(q < 0 ? 0 : (q > 255 ? 255 : q), fp);
            }
            fclose(fp);
          }
        }
      }
      if (g_env.lmDebug) {
        float mn = 1e9f, mx = -1e9f, sum = 0.0f;
        for (i = 0; i < n; i++) {
          if (g.lmHost[i] < mn) mn = g.lmHost[i];
          if (g.lmHost[i] > mx) mx = g.lmHost[i];
          sum += g.lmHost[i];
        }
        printf("[gpu] lightmap: %dx%d tris=%d %.0fms min=%.2f max=%.2f avg=%.3f\n",
               g_lmRes, g_lmRes, g.lmTriN, (double)(GetTickCount64() - t0), mn, mx, sum / (float)n);
      }
    } else {
      printf("[gpu] lightmap: CUDA 烘焙失败 rc=%d err=%d，本帧不启用\n", rc,
             g_lmBake ? 0 : -1);
    }
  }

  /* ============ 0.75 材质自发光烘焙（首帧一次，发光面本身是光源�?============ */
  /* SEED_GPU_EM_COLLECT_ONLY=1 时只收发光面（radiosity 需�?emTris），
     不烘 XZ 贴图：否则朝上的地板会同时吃 emiMap �?radiosity，重复计光�?*/
  /* 内核选择：
     · 默认（g_emBakeTri 存在）= 三角形面光源解析积分。辐照度用 Lambert 多边形
       闭合式逐 texel 积分，正下方有界，不再需要 0.5m 距离下限那个人工补丁。
     · SEED_GPU_EM_KERNEL=point = 旧的「收缩成点 + 1/d²」路径，只用于 A/B。
     · SEED_GPU_EM_BLUR=0 = 解析路径不做 3x3 盒模糊（解析场本身连续）。 */
  if (g.emOn && g_emBake && g.emTriN > 0 &&
      (!g.emBaked || (g.emRefresh > 0 && (g.frameNo % g.emRefresh) == 0)) &&
      !g_env.emCollectOnly) {
    ULONGLONG t0 = GetTickCount64();
    float bmin[3] = {g.bmin[0], g.bmin[1], g.bmin[2]};
    float bmax[3] = {g.bmax[0], g.bmax[1], g.bmax[2]};
    int n = g_lmRes * g_lmRes, i, rc;
    float padX = (bmax[0] - bmin[0]) * 0.02f;
    float padZ = (bmax[2] - bmin[2]) * 0.02f;
    if (g.emHostH && g_emHeight && !g.emBaked) {
      if (!g_env.emHeightOff) {
        if (g_emHeight(g.lmTris, g.lmTriN, bmin, bmax, g_lmRes, g.emHostH) == 1)
          sl_gpu_em_height_shrink(g.emHostH, g_lmRes);
      }
    }
    {
      int usePoint = g_env.emKernelPoint || !g_emBakeTri || !g_emFace;
      int doBlur = !g_env.emNoBlur;
      sl_gpu_trace("em-bake:in");
      { char tb[128]; snprintf(tb, sizeof(tb), "em-cfg usePoint=%d emTri=%d lmTri=%d res=%d", usePoint, g.emTriN, g.lmTriN, g_lmRes); sl_gpu_trace(tb); }
      if (usePoint)
        rc = g_emBake(g.emTris, g.emTriN, g.lmTris, g.lmTriN, bmin, bmax, g_lmRes, g.emHost);
      else
        rc = g_emBakeTri(g_emFace, g.emTriN, g.lmTris, g.lmTriN, bmin, bmax, g_lmRes,
                         g.emHost, doBlur);
    }
    if (rc == 1) {
      D3D12_TEXTURE_COPY_LOCATION src = {0}, dst = {0};
      g.lmMinX = bmin[0] - padX;
      g.lmMinZ = bmin[2] - padZ;
      g.lmSpanX = (bmax[0] - bmin[0]) + 2.0f * padX;
      g.lmSpanZ = (bmax[2] - bmin[2]) + 2.0f * padZ;
      /* 物理模式：XZ 贴图不再计光（rgb=0，只留 alpha 的高度场）。
         地面光全部来自 radiosity —— 与墙面、天花板同一套积分、同一份 radiance，
         也不再和 radiosity 重复计光（旧行为 RAD=1 时地面是两份叠加）。 */
      {
        const float xzK = g_emPhys ? 0.0f : g_emStrength;
        for (i = 0; i < n; i++) {
          g.emHalf[i * 4 + 0] = sl_f2h(g.emHost[i * 3 + 0] * xzK);
          g.emHalf[i * 4 + 1] = sl_f2h(g.emHost[i * 3 + 1] * xzK);
          g.emHalf[i * 4 + 2] = sl_f2h(g.emHost[i * 3 + 2] * xzK);
          /* alpha 通道 = 该 XZ 点的竖直高度上限（世界 y）。shader 用它拒绝
             「比这个高度更高」的接收面，修掉光斑穿透悬空板顶面。 */
          g.emHalf[i * 4 + 3] = sl_f2h(g.emHostH ? g.emHostH[i] : 1.0e4f);
        }
      }
      if (g.frameNo > 1)
        sl_gpu_wait();
      for (i = 0; i < g_lmRes; i++)
        memcpy(g.emUpMap + (size_t)i * g.emUpPitch, g.emHalf + (size_t)i * g_lmRes * 4u,
               (size_t)g_lmRes * 8u);
      sl_gpu_barrier_tex(g.emTex, &g.emTexState, D3D12_RESOURCE_STATE_COPY_DEST);
      src.pResource = g.emUp;
      src.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
      src.PlacedFootprint.Footprint.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
      src.PlacedFootprint.Footprint.Width = (UINT)g_lmRes;
      src.PlacedFootprint.Footprint.Height = (UINT)g_lmRes;
      src.PlacedFootprint.Footprint.Depth = 1;
      src.PlacedFootprint.Footprint.RowPitch = g.emUpPitch;
      dst.pResource = g.emTex;
      dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
      ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
      sl_gpu_barrier_tex(g.emTex, &g.emTexState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
      g.emBaked = 1;
      {
        const char *emPath = g_env.emDumpPath;
        if (emPath && emPath[0]) {
          FILE *fp = fopen(emPath, "wb");
          if (fp) {
            fprintf(fp, "P6\n%d %d\n255\n", g_lmRes, g_lmRes);
            for (i = 0; i < n; i++) {
              int q0 = (int)(g.emHost[i * 3 + 0] * g_emStrength * 255.0f);
              int q1 = (int)(g.emHost[i * 3 + 1] * g_emStrength * 255.0f);
              int q2 = (int)(g.emHost[i * 3 + 2] * g_emStrength * 255.0f);
              fputc(q0 < 0 ? 0 : (q0 > 255 ? 255 : q0), fp);
              fputc(q1 < 0 ? 0 : (q1 > 255 ? 255 : q1), fp);
              fputc(q2 < 0 ? 0 : (q2 > 255 ? 255 : q2), fp);
            }
            fclose(fp);
          }
        }
      }
      if (g_env.emDebug) {
        float mn = 1e9f, mx = -1e9f, sum = 0.0f;
        for (i = 0; i < n; i++) {
          float v = g.emHost[i * 3] + g.emHost[i * 3 + 1] + g.emHost[i * 3 + 2];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
          sum += v;
        }
        printf("[gpu] emissive: %dx%d faces=%d occ=%d %.0fms min=%.3f max=%.3f avg=%.3f\n",
               g_lmRes, g_lmRes, g.emTriN, g.lmTriN, (double)(GetTickCount64() - t0),
               mn, mx, sum / (float)n);
      }
    } else {
      printf("[gpu] emissive: CUDA 烘焙失败 rc=%d err=%d faces=%d occ=%d，本帧不启用\n",
             rc, g_lmErr ? g_lmErr() : -1, g.emTriN, g.lmTriN);
    }
  }

  /* ---- radiosity：面到面辐照度（任意朝向的面都能吃光，含多次反弹�?----
     复用 EM 收集的发光面 g.emTris 作为光源；接收面是本帧收集的 g.radRecv�?
     烘焙结果写回顶点�?ir/ig/ib，shader �?albedo。发光面自己�?shader 排除�?*/
  /* 只开 SEED_GPU_RAD 而不开 SEED_GPU_EM �?emTriN 恒为 0，烘焙整段会被跳过，
     画面看起来跟没开一样。这里提示一次，省得再踩�?*/
  if (g.radOn && g.emTriN == 0 && g.radRecvN > 0) {
    static int warnedNoEm = 0;
    if (!warnedNoEm) {
      printf("[gpu] radiosity: 收不到发光面 �?emis 面由 EM 通道收集，需同时�?SEED_GPU_EM=1"
             "（配 SEED_GPU_EM_COLLECT_ONLY=1 可避�?XZ 贴图�?radiosity 重复计光）\n");
      warnedNoEm = 1;
    }
  }
  /* 静态场景缓存：场景每帧重建顶点（buildRoom 等），irr 会随顶点清零，所以每帧都�?
     把结�?*写回**顶点；但没必要每�?*重烤**：recv+emit 内容哈希没变就直接回�?
     radCache。动画几�?移动光源改哈�?�?自动重烤�?
     SEED_GPU_RAD_NO_CACHE=1 强制每帧重烤（旧行为 / 性能对照）�?*/
  if (g.radOn && g_radBake && g.radRecvN > 0 && g.emTriN > 0) {
    ULONGLONG t0 = GetTickCount64();
    int radOcc = g_env.radNoOcc ? 0 : g.lmTriN;
    int forceBake = g_env.radNoCache;
    unsigned long long h = sl_gpu_rad_hash(g.radRecv, g.radRecvN, g.emTris, g.emTriN);
    int hit = !forceBake && g.radCacheValid && h == g.radCacheHash &&
              g.radBounce == g.radCacheBounce;
    int dbg = g_env.radDebug;
    int vsmooth = g_env.radVsmooth;
    int rc = 1;
    if (hit) {
      /* 缓存里恒存顶点插值后�?9 float/面；关平滑时也是三顶点同值，行为不变�?*/
      memcpy(g.radVOut, g.radCache, (size_t)g.radRecvN * 9u * sizeof(float));
    } else {
      if (dbg) {
        printf("[gpu] rad emit0: c=(%.2f %.2f %.2f) n=(%.2f %.2f %.2f) e=(%.6f %.6f %.6f)\n",
               g.emTris[0],g.emTris[1],g.emTris[2],g.emTris[3],g.emTris[4],g.emTris[5],
               g.emTris[6],g.emTris[7],g.emTris[8]);
        printf("[gpu] rad recv0: v=(%.2f %.2f %.2f)(%.2f %.2f %.2f)(%.2f %.2f %.2f) n=(%.2f %.2f %.2f) alb=(%.2f %.2f %.2f) emis=%d\n",
               g.radRecv[0],g.radRecv[1],g.radRecv[2],g.radRecv[3],g.radRecv[4],g.radRecv[5],
               g.radRecv[6],g.radRecv[7],g.radRecv[8],g.radRecv[9],g.radRecv[10],g.radRecv[11],
               g.radRecv[12],g.radRecv[13],g.radRecv[14],(int)g.radRecv[15]);
      }
      /* 面光源优先：条状灯的光斑必须跟三角形形状一致，不是 N 个离散点。
         旧 DLL 没有 slm_rad_bake_face 时自动回退点光源（逐位兼容）。 */
      int faceMode = g_radBakeFace && g_emFace && !g_env.radPoint;
      if (faceMode)
        rc = g_radBakeFace(g.radRecv, g.radRecvN, g.emTris, g.emTriN,
                           g_emFace, g.emTriN,
                           g.lmTris, radOcc, g.radBounce, g.radOut);
      else
        sl_gpu_trace("rad-bake:in");
        rc = g_radBake(g.radRecv, g.radRecvN, g.emTris, g.emTriN,
                       g.lmTris, radOcc, g.radBounce, g.radOut);
      if (rc) {
        if (vsmooth) {
          sl_gpu_rad_vert_smooth(g.radRecv, g.radRecvN, g.radOut, g.radVOut);
        } else {
          /* 关平滑：三顶点同值，与旧代码逐字节一致�?*/
          for (int i = 0; i < g.radRecvN; i++)
            for (int k = 0; k < 3; k++)
              for (int c = 0; c < 3; c++)
                g.radVOut[(size_t)i*9u+(size_t)k*3u+c] = g.radOut[(size_t)i*3u+c];
        }
        memcpy(g.radCache, g.radVOut, (size_t)g.radRecvN * 9u * sizeof(float));
        g.radCacheValid = 1;
        g.radCacheHash = h;
        g.radCacheBounce = g.radBounce;
      }
    }
    /* 动态发光球（flags=4 代理面）：每帧单独烘 bounce=0 的直接辐照度�?
       �?occN=0 跳过遮挡 BVH 重建（球悬在房间中央，遮挡影响很小，�?~3.5ms 建树）�?
       结果与静态缓存相加后一起写回顶�?ir/ig/ib�?*/
    if (g_radBake && g.dynEmitN > 0 && g.dynOut) {
      int dRc = g_radBake(g.radRecv, g.radRecvN, g.dynEmit, g.dynEmitN,
                          g.lmTris, 0, 0, g.dynOut);
      if (!dRc && dbg)
        printf("[gpu] radiosity: 动态发光面烘焙失败 rc=%d err=%d emit=%d\n",
               dRc, g_lmErr ? g_lmErr() : -1, g.dynEmitN);
    }
    if (rc) {
      int i;
      for (i = 0; i < g.radRecvN; i++) {
        SlGpuVert *v = g.radVPtr[i];
        if (!v) continue;
        {
          float dr = 0.0f, dg = 0.0f, db = 0.0f;
          if (g.dynEmitN > 0 && g.dynOut) {
            dr = g.dynOut[i * 3 + 0] * g_dynStrength;
            dg = g.dynOut[i * 3 + 1] * g_dynStrength;
            db = g.dynOut[i * 3 + 2] * g_dynStrength;
          }
          /* 每顶点独�?irr：GPU 光栅化插值消除整面常量的格子化�?
             动态发光贡献仍是每面常量（球光影响小），三顶点同加�?*/
          v[0].ir = g.radVOut[(size_t)i*9u+0] + dr;
          v[0].ig = g.radVOut[(size_t)i*9u+1] + dg;
          v[0].ib = g.radVOut[(size_t)i*9u+2] + db;
          v[1].ir = g.radVOut[(size_t)i*9u+3] + dr;
          v[1].ig = g.radVOut[(size_t)i*9u+4] + dg;
          v[1].ib = g.radVOut[(size_t)i*9u+5] + db;
          v[2].ir = g.radVOut[(size_t)i*9u+6] + dr;
          v[2].ig = g.radVOut[(size_t)i*9u+7] + dg;
          v[2].ib = g.radVOut[(size_t)i*9u+8] + db;
        }
      }
      g.radBaked = 1;
      g_cb.emParam[3] = 1.0f;
      if (g.radApiOn && !g_env.radNoDedup)
        g_cb.emParam[1] = 0.0f;
      if (dbg && !hit && g.radVPtr[0]) {
        int nz = 0;
        float mx = 0.0f;
        for (int q = 0; q < g.radRecvN; q++) {
          if (g.radVPtr[q] && g.radVPtr[q]->ir > 1e-8f) nz++;
          if (g.radVPtr[q] && g.radVPtr[q]->ir > mx) mx = g.radVPtr[q]->ir;
        }
        printf("[gpu] rad writeback v0.ir=%.6f out0=(%.6f %.6f %.6f) nzVerts=%d/%d maxIR=%.6f\n",
               g.radVPtr[0]->ir, g.radOut[0], g.radOut[1], g.radOut[2],
               nz, g.radRecvN * 3, mx);
      }
      if (dbg) {
        float mn = 1e9f, mx = -1e9f, sum = 0.0f;
        for (i = 0; i < g.radRecvN; i++) {
          float v = g.radOut[i*3] + g.radOut[i*3+1] + g.radOut[i*3+2];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
          sum += v;
        }
        printf("[gpu] radiosity: recv=%d emit=%d bounce=%d cache=%s %.1fms min=%.3f max=%.3f avg=%.3f\n",
               g.radRecvN, g.emTriN, g.radBounce, hit ? "hit" : "bake",
               (double)(GetTickCount64() - t0), mn, mx, sum / (float)g.radRecvN);
      }
      {
        /* 调试：把每面辐照�?dump �?float32，用于逐面 A/B（BVH vs 线性遍历） */
        const char *dumpPath = g_env.radDumpPath;
        if (dumpPath && dumpPath[0] && !hit) {
          FILE *fp = fopen(dumpPath, "wb");
          if (fp) {
            fwrite(g.radOut, sizeof(float), (size_t)g.radRecvN * 3u, fp);
            fclose(fp);
          }
        }
      }
    } else {
      g.radCacheValid = 0;
      printf("[gpu] radiosity: CUDA 烘焙失败 rc=%d err=%d recv=%d emit=%d\n",
             rc, g_lmErr ? g_lmErr() : -1, g.radRecvN, g.emTriN);
    }
  }

  /* ============================ 0. 旧 CUDA AO 上传 ============================ */
  if (g.aoOn && g_aoUseCuda && g.aoReady) {
    D3D12_TEXTURE_COPY_LOCATION dst = {0}, src = {0};
    sl_gpu_barrier_tex(g.aoTex, &g.aoTexState, D3D12_RESOURCE_STATE_COPY_DEST);
    dst.pResource = g.aoTex;
    dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    dst.SubresourceIndex = 0;
    src.pResource = g.aoUp;
    src.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    src.PlacedFootprint.Footprint.Format = DXGI_FORMAT_R16_FLOAT;
    src.PlacedFootprint.Footprint.Width = (UINT)g.aoW;
    src.PlacedFootprint.Footprint.Height = (UINT)g.aoH;
    src.PlacedFootprint.Footprint.Depth = 1;
    src.PlacedFootprint.Footprint.RowPitch = g.aoUpPitch;
    ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
    sl_gpu_barrier_tex(g.aoTex, &g.aoTexState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
  }

  /* ==================== 0. 体积雾光源聚类 + 管状面光源 + 动态点光源打包 ==================== */
  sl_gpu_tube_lights();
  g_cb.texMod[3] = (float)g.tubeCount;
  sl_gpu_pack_point_lights();
  g_cb.ptParam[0] = (float)g.ptCount;
  g_cb.ptParam[1] = (float)g_ptShadowRes;
  if (g_godStrength > 0.0f) {
    double tGs = sl_gpu_now_ms();
    sl_gpu_god_sources();
    g_ptGodSrcMs += sl_gpu_now_ms() - tGs;
  } else {
    g_godSrcN = 0;
  }

  /* ============================ 1. 太阳阴影 pass ============================ */
  {
    int nSh = g_godSrcN < (int)SL_GOD_LIGHTS ? g_godSrcN : (int)SL_GOD_LIGHTS;
    if (g_env.godShadowMax >= 0) {
      int cap = g_env.godShadowMax;
      if (cap < nSh) nSh = cap;
    }
    g_godShN = (g_godStrength > 0.0f && g.godShadow) ? nSh : 0;
  }
  g_cb.godParam[3] = (float)g_godShN;
  g_cb.spotFx[2] = (g_spotPower > 0.0f && g_godShN < (int)SL_GOD_LIGHTS) ? (float)g_godShN : -1.0f;
  g_cb.spotFx[3] = 0.0f;
  /* 太阳关闭或阴影关闭时跳过 2048² 阴影 pass */
  if (g_shadowOn && g_cb.sun[3] > 0.0f) {
    sl_gpu_barrier_tex(g.shadow, &g.shadowState, D3D12_RESOURCE_STATE_DEPTH_WRITE);
    ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 0, NULL, FALSE, &g.shadowDsv);
    ID3D12GraphicsCommandList_ClearDepthStencilView(g.list, g.shadowDsv, D3D12_CLEAR_FLAG_DEPTH, 1.0f, 0,
                                                    0, NULL);
    sl_gpu_vp((int)SL_GPU_SHADOW, (int)SL_GPU_SHADOW);
    ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
    sl_gpu_cb_bind(0);
    ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoShadow);
    sl_gpu_bind_vb();
    {
      int emSh = sl_gpu_em_shadow_on();
      for (i = 0; i < g.nbatch; i++)
        if (!g_batch[i].ndc && (emSh || !g_batch[i].emis))
          sl_gpu_draw_batch_notex(&g_batch[i]);
    }
  }
  sl_gpu_barrier_tex(g.shadow, &g.shadowState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);

  /* ==================== 1.05 动态点光源 512²×6 全向软阴影 ====================
   * 与体积光立方体阴影同一套机制：多实例单次提交 + SV_RenderTargetArrayIndex + MIN 混合，
   * 一次 Clear（数组视图覆盖全部切片）+ 一次 DrawInstanced 渲完 ptShadowCount*6 个面。 */
  if (g.ptShadow && g.psoPtShadow && g.ptShadowCount > 0) {
    float clearV[4] = {1e4f, 0.0f, 0.0f, 1.0f};
    UINT instCount = (UINT)g.ptShadowCount * 6u;
    sl_gpu_barrier_tex(g.ptShadow, &g.ptShadowState, D3D12_RESOURCE_STATE_RENDER_TARGET);
    ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &g.ptShadowArrayRtv, FALSE, NULL);
    ID3D12GraphicsCommandList_ClearRenderTargetView(g.list, g.ptShadowArrayRtv, clearV, 0, NULL);
    sl_gpu_vp(g_ptShadowRes, g_ptShadowRes);
    ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
    sl_gpu_cb_bind(0);
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 11, g.srvGpu[34 + g.idx]);
    ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoPtShadow);
    sl_gpu_bind_vb();
    for (i = 0; i < g.nbatch; i++) {
      const SlGpuBatch *b = &g_batch[i];
      if (b->ndc || b->count < 3)
        continue;
      ID3D12GraphicsCommandList_DrawInstanced(g.list, (UINT)b->count, instCount, (UINT)b->first, 0);
    }
    sl_gpu_barrier_tex(g.ptShadow, &g.ptShadowState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
  }

  /* ==================== 1.1 1x 深度预通道 + 原生 D3D12 SSAO ====================
   * 放在镜面与主场景 pass 之前：原生 HLSL SSAO 本帧直接出图，零 1 帧滞后、零回读。
   * 即使 AO 关闭，只要体积雾开启也要渲染 aoDepth 供 PSGodRay 重建世界坐标。 */
  {
    int wantAoThisFrame = (g.aoOn && (g.frameNo % g_aoInterval == 0)) ? 1 : 0;
    if (g.aoDepth && (wantAoThisFrame || g_godStrength > 0.0f)) {
      sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_DEPTH_WRITE);
      ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 0, NULL, FALSE, &g.aoDepthDsv);
      ID3D12GraphicsCommandList_ClearDepthStencilView(g.list, g.aoDepthDsv,
                                                      D3D12_CLEAR_FLAG_DEPTH, 1.0f, 0, 0, NULL);
      sl_gpu_vp(g.depthW, g.depthH);
      ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
      sl_gpu_cb_bind(0);
      ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoDepth);
      sl_gpu_bind_vb();
      for (i = 0; i < g.nbatch; i++)
        if (!g_batch[i].ndc)
          sl_gpu_draw_batch_notex(&g_batch[i]);

      if (wantAoThisFrame && !g_aoUseCuda && g.psoAoRaw && g.psoAoBlur && g.aoTex && g.aoTemp) {
        sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
        /* 1.1a 原始 SSAO（CB 槽 19） */
        sl_gpu_barrier_tex(g.aoTex, &g.aoTexState, D3D12_RESOURCE_STATE_RENDER_TARGET);
        ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &g.aoRtv, FALSE, NULL);
        sl_gpu_vp(g.aoW, g.aoH);
        ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.postSig);
        g_cb.post[0] = 1.0f / (float)g.aoW;
        g_cb.post[1] = 1.0f / (float)g.aoH;
        sl_gpu_cb_bind(19);
        ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoAoRaw);
        ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 3, g.srvGpu[15]);
        sl_gpu_fullscreen();
        /* 1.1b 横向双边模糊（CB 槽 20：aoTex -> aoTemp） */
        sl_gpu_barrier_tex(g.aoTex, &g.aoTexState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
        sl_gpu_barrier_tex(g.aoTemp, &g.aoTempState, D3D12_RESOURCE_STATE_RENDER_TARGET);
        sl_gpu_ao_blur_pass(g.aoTempRtv, 20, 14, 1.0f / (float)g.aoW, 0.0f);
        /* 1.1c 纵向双边模糊（CB 槽 21：aoTemp -> aoTex） */
        sl_gpu_barrier_tex(g.aoTemp, &g.aoTempState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
        sl_gpu_barrier_tex(g.aoTex, &g.aoTexState, D3D12_RESOURCE_STATE_RENDER_TARGET);
        sl_gpu_ao_blur_pass(g.aoRtv, 21, 20, 0.0f, 1.0f / (float)g.aoH);
        sl_gpu_barrier_tex(g.aoTex, &g.aoTexState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
        g_cb.fogParam[2] = 0.0f;
        g_cb.fogParam[3] = 0.0f;
        g.aoReady = 1;
        g_cb.aoParam[0] = 1.0f;
      } else if (wantAoThisFrame && g_aoUseCuda && g.aoRb) {
        D3D12_TEXTURE_COPY_LOCATION dst = {0}, src = {0};
        sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_COPY_SOURCE);
        src.pResource = g.aoDepth;
        src.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
        src.SubresourceIndex = 0;
        dst.pResource = g.aoRb;
        dst.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
        dst.PlacedFootprint.Footprint.Format = DXGI_FORMAT_R32_FLOAT;
        dst.PlacedFootprint.Footprint.Width = (UINT)g.depthW;
        dst.PlacedFootprint.Footprint.Height = (UINT)g.depthH;
        dst.PlacedFootprint.Footprint.Depth = 1;
        dst.PlacedFootprint.Footprint.RowPitch = g.aoPitch;
        ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
        sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
      } else {
        sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
      }
    }
  }

  /* ==================== 1.15 聚光灯 2D 阴影 ==================== */
  if (g.spotShadow && g.psoSpot2D && g.spotS_on) {
    float clearV[4] = {1e4f, 0.0f, 0.0f, 1.0f};
    D3D12_CPU_DESCRIPTOR_HANDLE rtvS = g.spotShadowRtv;
    sl_gpu_barrier_tex(g.spotShadow, &g.spotShadowState, D3D12_RESOURCE_STATE_RENDER_TARGET);
    ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &rtvS, FALSE, NULL);
    ID3D12GraphicsCommandList_ClearRenderTargetView(g.list, rtvS, clearV, 0, NULL);
    sl_gpu_vp((int)SL_SPOT_SHADOW, (int)SL_SPOT_SHADOW);
    ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
    sl_gpu_cb_bind(0);
    ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoSpot2D);
    sl_gpu_bind_vb();
    for (i = 0; i < g.nbatch; i++)
      if (!g_batch[i].ndc)
        sl_gpu_draw_batch_notex(&g_batch[i]);
    sl_gpu_barrier_tex(g.spotShadow, &g.spotShadowState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
  }

  /* ==================== 1.18 平面反射（地板 + 左右侧墙） ====================
   * 合并屏障：所有启用的镜面切片共做 1 次 RT 切换 + 1 次 SRV 切换（6 次降为 2 次），
   * 每切片用独立 CB 槽位 15/16/17，彻底消除互相覆写。 */
  {
    int anyMirror = (g_cb.mirrorP[0] > 0.5f || g_cb.mirrorP2[0] > 0.5f || g_cb.mirrorP3[0] > 0.5f);
    g.mirrorDrawn = 0;
    if (anyMirror && g.mirror) {
      sl_gpu_barrier_tex(g.mirror, &g.mirrorState,
                         g.mirrorMs ? D3D12_RESOURCE_STATE_RESOLVE_DEST
                                    : D3D12_RESOURCE_STATE_RENDER_TARGET);
      if (g_cb.mirrorP[0] > 0.5f) {
        float S[16] = {1.0f, 0.0f, 0.0f, 0.0f,
                       0.0f, -1.0f, 0.0f, 0.0f,
                       0.0f, 0.0f, 1.0f, 0.0f,
                       0.0f, 2.0f * g_mirrorY, 0.0f, 1.0f};
        if (sl_gpu_mirror_pass(0, S, 0, g_mirrorY))
          g.mirrorDrawn |= 1;
      }
      if (g_cb.mirrorP2[0] > 0.5f) {
        float S[16] = {-1.0f, 0.0f, 0.0f, 0.0f,
                        0.0f, 1.0f, 0.0f, 0.0f,
                        0.0f, 0.0f, 1.0f, 0.0f,
                        2.0f * g_wallXL, 0.0f, 0.0f, 1.0f};
        if (sl_gpu_mirror_pass(1, S, 1, g_wallXL))
          g.mirrorDrawn |= 2;
      }
      if (g_cb.mirrorP3[0] > 0.5f) {
        float S[16] = {-1.0f, 0.0f, 0.0f, 0.0f,
                        0.0f, 1.0f, 0.0f, 0.0f,
                        0.0f, 0.0f, 1.0f, 0.0f,
                        2.0f * g_wallXR, 0.0f, 0.0f, 1.0f};
        if (sl_gpu_mirror_pass(2, S, 1, g_wallXR))
          g.mirrorDrawn |= 4;
      }
      /* 地板反射宽核预滤波：两级连续高斯（先 1.5/1.8px 铺宽消波纹，再 3.0/3.8px 拉宽柔光） */
      if ((g.mirrorDrawn & 1) && g.mirrorTmp && g.mirrorTmp2 && g.psoMirrorBlur) {
        D3D12_TEXTURE_COPY_LOCATION src = {0}, dst = {0};
        sl_gpu_barrier_tex(g.mirror, &g.mirrorState, D3D12_RESOURCE_STATE_COPY_SOURCE);
        sl_gpu_barrier_tex(g.mirrorTmp, &g.mirrorTmpState, D3D12_RESOURCE_STATE_COPY_DEST);
        src.pResource = g.mirror;
        src.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
        src.SubresourceIndex = 0;
        dst.pResource = g.mirrorTmp;
        dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
        dst.SubresourceIndex = 0;
        ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
        /* 第 1 级（紧步长 1.4/1.7px，无空隙铺宽细灯管） */
        sl_gpu_barrier_tex(g.mirrorTmp, &g.mirrorTmpState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
        sl_gpu_barrier_tex(g.mirrorTmp2, &g.mirrorTmp2State, D3D12_RESOURCE_STATE_RENDER_TARGET);
        sl_gpu_post_pass(g.psoMirrorBlur, g.mirrorTmp2Rtv, g.mirrorW, g.mirrorH, 23, 22,
                         1.4f / (float)g.mirrorW, 0.0f);
        sl_gpu_barrier_tex(g.mirrorTmp2, &g.mirrorTmp2State, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
        {
          sl_gpu_barrier_tex(g.mirror, &g.mirrorState, D3D12_RESOURCE_STATE_RENDER_TARGET);
          sl_gpu_post_pass(g.psoMirrorBlur, g.mirrorRtv[3], g.mirrorW, g.mirrorH, 24, 23,
                           0.0f, 1.7f / (float)g.mirrorH);
          /* 第 2 级（已铺宽至 ~12px，再用 3.0/3.8px 拉出宽幅无波纹湿地面散光） */
          sl_gpu_barrier_tex(g.mirror, &g.mirrorState, D3D12_RESOURCE_STATE_COPY_SOURCE);
          sl_gpu_barrier_tex(g.mirrorTmp, &g.mirrorTmpState, D3D12_RESOURCE_STATE_COPY_DEST);
          src.SubresourceIndex = 3;
          ID3D12GraphicsCommandList_CopyTextureRegion(g.list, &dst, 0, 0, 0, &src, NULL);
          sl_gpu_barrier_tex(g.mirrorTmp, &g.mirrorTmpState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
          sl_gpu_barrier_tex(g.mirrorTmp2, &g.mirrorTmp2State, D3D12_RESOURCE_STATE_RENDER_TARGET);
          sl_gpu_post_pass(g.psoMirrorBlur, g.mirrorTmp2Rtv, g.mirrorW, g.mirrorH, 25, 22,
                           2.2f / (float)g.mirrorW, 0.0f);
          sl_gpu_barrier_tex(g.mirrorTmp2, &g.mirrorTmp2State, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
          sl_gpu_barrier_tex(g.mirror, &g.mirrorState, D3D12_RESOURCE_STATE_RENDER_TARGET);
          sl_gpu_post_pass(g.psoMirrorBlur, g.mirrorRtv[3], g.mirrorW, g.mirrorH, 26, 23,
                           0.0f, 3.8f / (float)g.mirrorH);
        }
        g_cb.fogParam[2] = 0.0f;
        g_cb.fogParam[3] = 0.0f;
      }
      sl_gpu_barrier_tex(g.mirror, &g.mirrorState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    }
  }

  /* ==================== 1.2 逐光源立方体阴影（多实例单次提交） ==================== */
  if (g_godStrength > 0.0f && g.godShadow && g.psoGodShadowMI) {
    int nSh = g_godShN;
    int spotSlot = (int)g_cb.spotFx[2];
    int nCube = nSh + (spotSlot >= 0 ? 1 : 0);
    g_godCubeN = nCube;
    if (nCube > 0) {
      float clearV[4] = {1e4f, 0.0f, 0.0f, 1.0f};
      UINT instCount = (UINT)nCube * 6u;
      double tPt = sl_gpu_now_ms();
      D3D12_CPU_DESCRIPTOR_HANDLE rtvA = g.godShadowArrayRtv;
      sl_gpu_barrier_tex(g.godShadow, &g.godShadowState, D3D12_RESOURCE_STATE_RENDER_TARGET);
      ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &rtvA, FALSE, NULL);
      ID3D12GraphicsCommandList_ClearRenderTargetView(g.list, rtvA, clearV, 0, NULL);
      sl_gpu_vp((int)SL_GOD_SHADOW_RES, (int)SL_GOD_SHADOW_RES);
      ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
      sl_gpu_cb_bind(0);
      ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoGodShadowMI);
      sl_gpu_bind_vb();
      for (i = 0; i < g.nbatch; i++) {
        const SlGpuBatch *b = &g_batch[i];
        if (b->ndc || b->count < 3)
          continue;
        ID3D12GraphicsCommandList_DrawInstanced(g.list, (UINT)b->count, instCount, (UINT)b->first, 0);
      }
      sl_gpu_barrier_tex(g.godShadow, &g.godShadowState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
      g_ptShadowMs += sl_gpu_now_ms() - tPt;
    }
  }

  /* ============================ 2. 场景 pass ============================ */
  {
    D3D12_CPU_DESCRIPTOR_HANDLE sceneTarget = g.sceneMs ? g.sceneMsRtv : g.sceneRtv;
    if (g.sceneMs)
      sl_gpu_barrier_tex(g.sceneMs, &g.sceneMsState, D3D12_RESOURCE_STATE_RENDER_TARGET);
    else
      sl_gpu_barrier_tex(g.scene, &g.sceneState, D3D12_RESOURCE_STATE_RENDER_TARGET);
    col[0] = g.clearR;
    col[1] = g.clearG;
    col[2] = g.clearB;
    col[3] = 1.0f;
    ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &sceneTarget, FALSE, &g.dsv);
    ID3D12GraphicsCommandList_ClearRenderTargetView(g.list, sceneTarget, col, 0, NULL);
  }
  ID3D12GraphicsCommandList_ClearDepthStencilView(g.list, g.dsv, D3D12_CLEAR_FLAG_DEPTH, 1.0f, 0, 0,
                                                  NULL);
  sl_gpu_vp(g.fbW, g.fbH);
  ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
  sl_gpu_cb_bind(0);
  /* 阴影图是根参�?2（t1）�?*整帧绑一�?*：漏了这一�?SampleCmp 读的是未绑定
   * 描述符（返回 0），所有像素都判成"没遮�?—�?阴影 pass 白跑，画面全亮�?*/
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 2, g.srvGpu[4]);
  /* AO 也只绑一次（t3）。关闭时不绑，着色器�?aoParam.x=0 会短路，不会采样�?*/
  if (g.aoOn && g.aoReady)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 3, g.srvGpu[14]);
  if (g.lmOn && g.lmBaked)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 4, g.srvGpu[12]);
  if (g.emOn && g.emBaked)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 5, g.srvGpu[13]);
  /* 根参�?6：逐光源立方体阴影（t8）。主 pass �?PSMain 用它在聚光灯下做表面遮挡�?
     必须与世界绘制在同一轮绑定里；这张图集在本帧早些时候已渲染完成�?*/
  if (g.godShadow)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 6, g.srvGpu[16]);
  if (g.spotShadow) ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 7, g.srvGpu[17]);
  /* 根参�?8：平面反射靶（t10）。没渲镜�?pass 时绑白纹�?—�?mirrorP.x 也是 0�?
     着色器不会采样，但描述符必须是有效的�?*/
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(
      g.list, 8, g.srvGpu[g.mirrorDrawn ? 18 : 0]);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 10, g.srvGpu[30 + g.idx]);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 11, g.srvGpu[34 + g.idx]);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 12, g.srvGpu[33]);
  /* 天空先铺满，几何再盖上去（天�?PSO 不写深度�?*/
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoSky);
  sl_gpu_fullscreen();
  sl_gpu_bind_vb();
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.pso);
  for (i = 0; i < g.nbatch; i++)
    if (!g_batch[i].ndc && !g_batch[i].blend)
      sl_gpu_draw_batch(&g_batch[i]);
  /* alpha 批次先画，加法批次后画：火焰叠在烟雾之上，亮度在 HDR 靶里累积 */
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoBlend);
  for (i = 0; i < g.nbatch; i++)
    if (!g_batch[i].ndc && g_batch[i].blend == 1)
      sl_gpu_draw_batch(&g_batch[i]);
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoAdd);
  for (i = 0; i < g.nbatch; i++)
    if (!g_batch[i].ndc && g_batch[i].blend == 2)
      sl_gpu_draw_batch(&g_batch[i]);
  /* 尘埃粒子：一�?DrawInstanced(6, N)，无顶点缓冲（VS �?SV_VertexID �?quad）�?
     加法混合叠进 scene HDR，所以合成时 bloom 会顺手把它晕开�?*/
  if (g_dustCount > 0 && g.psoDust) {
    ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoDust);
    ID3D12GraphicsCommandList_DrawInstanced(g.list, 6, (UINT)g_dustCount, 0, 0);
  }

  /* ============================ 3. Bloom ============================ */
  if (g.sceneMs) {
    /* MSAA 靶不能直�?Sample：resolve �?1x �?g.scene，bloom 与合成都读它 */
    sl_gpu_barrier_tex(g.sceneMs, &g.sceneMsState, D3D12_RESOURCE_STATE_RESOLVE_SOURCE);
    sl_gpu_barrier_tex(g.scene, &g.sceneState, D3D12_RESOURCE_STATE_RESOLVE_DEST);
    ID3D12GraphicsCommandList_ResolveSubresource(g.list, g.scene, 0, g.sceneMs, 0, SL_FMT_HDR);
  }
  sl_gpu_barrier_tex(g.scene, &g.sceneState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
  /* 自动曝光：读上一轮测光、更新 g_exposure（合成 pass 用的是更新后的值） */
  sl_gpu_auto_exposure_step();
  /* bloom=0 且体积光关闭时跳过全部 11 趟 bloom 上下采样 */
  if (g_bloom > 0.0f || g_godStrength > 0.0f) {
    g_cb.misc[2] = sl_gpu_bloom_threshold_now();
    for (i = 0; i < SL_GPU_BLOOM_LEVELS; i++) {
      if (i == 0) {
        sl_gpu_barrier_tex(g.bloom[0], &g.bloomState[0], D3D12_RESOURCE_STATE_RENDER_TARGET);
        sl_gpu_post_pass(g.psoDownFirst, g.bloomRtv[0], g.bloomW[0], g.bloomH[0], 1, 5, 0.0f, 0.0f);
      } else {
        sl_gpu_barrier_tex(g.bloom[i - 1], &g.bloomState[i - 1],
                           D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
        sl_gpu_barrier_tex(g.bloom[i], &g.bloomState[i], D3D12_RESOURCE_STATE_RENDER_TARGET);
        sl_gpu_post_pass(g.psoDown, g.bloomRtv[i], g.bloomW[i], g.bloomH[i], 1 + i, 5 + i, 0.0f,
                         0.0f);
      }
    }
    for (i = SL_GPU_BLOOM_LEVELS - 1; i >= 1; i--) {
      sl_gpu_barrier_tex(g.bloom[i], &g.bloomState[i], D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
      sl_gpu_barrier_tex(g.bloom[i - 1], &g.bloomState[i - 1], D3D12_RESOURCE_STATE_RENDER_TARGET);
      g_cb.post[2] = g_bloomScatter;
      {
        float lvlT = (float)(i - 1) / (float)(SL_GPU_BLOOM_LEVELS - 2);
        sl_gpu_post_pass(g.psoUp, g.bloomRtv[i - 1], g.bloomW[i - 1], g.bloomH[i - 1],
                         7 + (SL_GPU_BLOOM_LEVELS - 1 - i), 6 + i, lvlT, 0.0f);
      }
    }
  }
  if (g_godStrength > 0.0f) {
    if (g_env.cbDebug && g.frameNo == 40)
      printf("[god] src0 world=[%.2f %.2f %.2f] I=%.2f | src1=[%.2f %.2f %.2f] I=%.2f steps=%d sigmaT=%.2f n=%d | spotPwr=%.1f spotSlot=%.0f godShN=%d\n",
             g_cb.godSrc[0][0], g_cb.godSrc[0][1], g_cb.godSrc[0][2], g_cb.godSrc[0][3],
             g_cb.godSrc[1][0], g_cb.godSrc[1][1], g_cb.godSrc[1][2], g_cb.godSrc[1][3],
             g_godSteps, g_godSigma, g_godSrcN,
             g_spotPower, g_cb.spotFx[2], g_godShN);
    g_cb.godParam[0] = 1.0f;
    g_cb.godParam[1] = g_godStrength;
    g_cb.godParam[2] = g_godWin > 0.0f ? 1.0f / g_godWin : 0.0f;
    g_cb.godParam[3] = (float)g_godShN;
    g_cb.godCol[0][3] = (float)g_godSrcN; /* 有效发光体数，PSGodRay 用它短路空槽 */
    g_cb.godNoise[0] = g_godNoiseScale;
    g_cb.godNoise[1] = g_godNoiseAmt;
    g_cb.godNoise[2] = g_godSunAmt;
    g_cb.godNoise[3] = g_godStrength > 0.0f ? g_godNoiseDrift : 0.0f;
    g_cb.heatAnim[0] = (float)g.frameNo * 0.016f;
    g_cb.spotPos[0] = g_spot[0]; g_cb.spotPos[1] = g_spot[1];
    g_cb.spotPos[2] = g_spot[2]; g_cb.spotPos[3] = g_spotPower;
    g_cb.spotDir[0] = g_spotDir[0]; g_cb.spotDir[1] = g_spotDir[1];
    g_cb.spotDir[2] = g_spotDir[2]; g_cb.spotDir[3] = g_spotCosOut;
    g_cb.spotCol[0] = g_spotRGB[0]; g_cb.spotCol[1] = g_spotRGB[1];
    g_cb.spotCol[2] = g_spotRGB[2]; g_cb.spotCol[3] = g_spotCosIn;
    g_cb.spotFx[0] = g_spotSoften * g_spotSoften;
    g_cb.spotFx[1] = g_spotMaxDist;
    if (g_env.godNoShadow) {
      g_cb.godParam[3] = 0.0f;
      g_cb.spotFx[2] = -1.0f;
    }
    g_cb.postFx[2] = (float)g_godSteps;
    g_cb.postFx[3] = g_godSigma;
    /* spotFx.w 在体积光这条 pass 里借给「抖动幅度（单位=步长）」用�?
       表面光照那条 pass 只读 spotFx.xy，聚光灯阴影序号�?.z�?w 一直闲置�?*/
    g_cb.spotFx[3] = g_godAmp;
    /* 预补�?1/bloom：合成是 (scene + L0*bloom)，雾并进 L0 后会�?bloom 权重放大/缩小�?
       这里先除回去，合成再乘回�?—�?体积光的绝对强度就只�?σs 定，�?bloom 解耦�?
       0.02 下限�?SEED_GPU_NOBLOOM 的取值一致，避免除零放大成满屏白�?*/
    {
      float fogExp = g_exposure < 1.0f ? 1.0f : (g_exposure > 8.0f ? 8.0f : g_exposure);
      g_cb.heat[2] = fogExp / (g_bloom > 0.02f ? g_bloom : 0.02f);
    }
    /* 抖动核档位走 misc.w。体积光有专�?CB 槽（14），不会碰到�?pass �?misc.w(texProbe)�?*/
    g_cb.misc[3] = (float)g_godJit;
    /* misc.z 在体积光这条 pass 里借给「地平线柔化强度」（�?pass 用它�?shadowOn�?
       �?pass 里闲）。shader �?misc.z 把水平方向的雾压�?(1-x) 倍�?*/
    g_cb.misc[2] = g_godHoriz;
    /* 体积雾需要三张纹理：scene(t0 via table slot5)、shadow(t1 via rp2)、depth(t6 via rp3)�?
       不能�?post_pass（它直接 draw），手动展开绑定序列�?*/
    sl_gpu_barrier_tex(g.shadow, &g.shadowState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    double tFog = sl_gpu_now_ms();
    if (g.aoDepth)
      sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    if (g.fogTex && g.psoGodBlur) {
      /* 1) PSGodRay 写入独立半分辨率雾靶 g.fogTex（CB 槽 14） */
      sl_gpu_barrier_tex(g.fogTex, &g.fogTexState, D3D12_RESOURCE_STATE_RENDER_TARGET);
      ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &g.fogRtv, FALSE, NULL);
      sl_gpu_vp(g.bloomW[0], g.bloomH[0]);
      ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.postSig);
      g_cb.post[0] = 1.0f / (float)g.bloomW[0];
      g_cb.post[1] = 1.0f / (float)g.bloomH[0];
      g_cb.fogParam[2] = 0.0f;
      g_cb.fogParam[3] = 0.0f;
      sl_gpu_cb_bind(14);
      ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoGodRay);
      ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 1, g.srvGpu[5]); /* t0=scene */
      ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 2, g.srvGpu[4]); /* t1=shadow */
      if (g.aoDepth)
        ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 3, g.srvGpu[15]); /* t6=depth */
      ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 4, g.srvGpu[16]); /* t8=立方阴影 */
      if (g.spotShadow) ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 5, g.srvGpu[17]); /* t9=聚光 2D 阴影 */
      if (g.fogNoise) ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 6, g.srvGpu[19]); /* t11=3D 噪声 */
      ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 7, g.srvGpu[30 + g.idx]); /* t13=管状光源 */
      ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 8, g.srvGpu[34 + g.idx]); /* t14=点光源 */
      ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 9, g.srvGpu[33]);          /* t15=点光源立方阴影 */
      sl_gpu_fullscreen();
      /* 2) PSGodBlur 深度感知双边模糊 + 加法并入 bloom[0]（CB 槽 22） */
      sl_gpu_barrier_tex(g.fogTex, &g.fogTexState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
      sl_gpu_barrier_tex(g.bloom[0], &g.bloomState[0], D3D12_RESOURCE_STATE_RENDER_TARGET);
      {
        D3D12_CPU_DESCRIPTOR_HANDLE rtv = g.bloomRtv[0];
        ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &rtv, FALSE, NULL);
        sl_gpu_vp(g.bloomW[0], g.bloomH[0]);
        ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.postSig);
        sl_gpu_cb_bind(22);
        ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoGodBlur);
        ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 1, g.srvGpu[21]); /* t0=fogTex */
        if (g.aoDepth)
          ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 3, g.srvGpu[15]); /* t6=depth */
        sl_gpu_fullscreen();
      }
      g_ptFogMs += sl_gpu_now_ms() - tFog;
    }
  } else {
    g_cb.godParam[0] = 0.0f;
  }
  /* L0 最后一次写是上采样（或体积光），合成要采样它，必须先转 SRV�?*/
  sl_gpu_barrier_tex(g.bloom[0], &g.bloomState[0], D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);

  /* ============================ 4. 合成�?backbuffer ============================ */
  {
    D3D12_RESOURCE_BARRIER b = {0};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = g.rt[cur];
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = D3D12_RESOURCE_STATE_PRESENT;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_RENDER_TARGET;
    ID3D12GraphicsCommandList_ResourceBarrier(g.list, 1, &b);
  }
  ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &g.rtv[cur], FALSE, NULL);
  sl_gpu_vp(g.fbW, g.fbH);
  ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.postSig);
  g_cb.post[0] = g_exposure;
  g_cb.post[1] = g_bloom;
  g_cb.post[2] = g_env.tonemapAces ? 1.0f : 0.0f; /* 0=AgX 电影映射, 1=ACES 回退 */
  g_cb.post[3] = g_grain;
  g_cb.fogParam[2] = g_env.cinemaOff ? 1.0f : 0.0f; /* 0=电影光学链路开, 1=关 */
  g_cb.heatAnim[0] = (float)g.frameNo * 0.016f;
  g_cb.misc[0] = 1.0f / (float)g.fbW;
  g_cb.misc[1] = 1.0f / (float)g.fbH;
  if (g_env.cbDebug && g.frameNo == 5) {
    printf("[cb] probe=%d post=[%.3f %.3f %.3f %.3f] misc=[%.5f %.5f %.3f %.3f]\n", g_texProbe,
           g_cb.post[0], g_cb.post[1], g_cb.post[2], g_cb.post[3], g_cb.misc[0], g_cb.misc[1],
           g_cb.misc[2], g_cb.misc[3]);
    printf("[cb] emParam=[%.4f %.2f %.2f %.2f] radOn=%d radBaked=%d radStrength=%.4f\n",
           g_cb.emParam[0], g_cb.emParam[1], g_cb.emParam[2], g_cb.emParam[3],
           g.radOn, g.radBaked, g_radStrength);
    printf("[cb] pbr=[%.2f %.2f %.2f %.2f] texMod=[%.3f %.3f] amb=[%.3f %.3f %.3f] fog=[%.3f %.3f %.3f] sizeof=%u\n",
           g_cb.pbr[0], g_cb.pbr[1], g_cb.pbr[2], g_cb.pbr[3], g_cb.texMod[0], g_cb.texMod[1],
           g_cb.amb[0], g_cb.amb[1], g_cb.amb[2], g_cb.fogColor[0], g_cb.fogColor[1],
           g_cb.fogColor[2], (unsigned)sizeof(SlGpuCB));
  }
  sl_gpu_cb_bind(12);
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoComposite);
  /* 5=scene 6=A0 7=A1 三个描述符连续；rp2 绑 fogTex 读真实透射率 trans；rp3 绑 depthTex 供浅景深读取 */
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 1, g.srvGpu[5]);
  if (g.fogTex)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 2, g.srvGpu[21]);
  if (g.aoDepth) {
    sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 3, g.srvGpu[15]);
  }
  sl_gpu_fullscreen();

  /* ============================ 5. HUD（不经过色调映射�?============================ */
  {
    int psoCur = 0;
    ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
    sl_gpu_cb_bind(13);
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 10, g.srvGpu[30 + g.idx]);
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 11, g.srvGpu[34 + g.idx]);
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 12, g.srvGpu[33]);
    sl_gpu_bind_vb();
    for (i = 0; i < g.nbatch; i++) {
      int want;
      if (!g_batch[i].ndc)
        continue;
      want = g_batch[i].blend ? 2 : 1;
      if (want != psoCur) {
        ID3D12GraphicsCommandList_SetPipelineState(g.list, want == 2 ? g.psoNdcBlend : g.psoNdc);
        psoCur = want;
      }
      sl_gpu_draw_batch(&g_batch[i]);
    }
  }

  /* ============================ 6. 收尾 ============================ */
  if (doDump) {
    if (!sl_gpu_rb_ensure((UINT)g.fbW, (UINT)g.fbH) || !sl_gpu_record_copy())
      doDump = 0;
  }
  if (!doDump || g.dumpSeq > 1) {
    D3D12_RESOURCE_BARRIER b = {0};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = g.rt[cur];
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = D3D12_RESOURCE_STATE_RENDER_TARGET;
    b.Transition.StateAfter = D3D12_RESOURCE_STATE_PRESENT;
    ID3D12GraphicsCommandList_ResourceBarrier(g.list, 1, &b);
  }
  ID3D12GraphicsCommandList_Close(g.list);
  ID3D12CommandQueue_ExecuteCommandLists(g.queue, 1, (ID3D12CommandList **)&g.list);
  /* SEED_GPU_NOVSYNC=1 关垂直同步：用于量真实帧率上限，正常演示保持 1（画面不撕裂） */
  sl_gpu_trace("before-present");
  IDXGISwapChain3_Present(g.swap, g.novsync ? 0 : 1, 0);
  g.fenceVal++;
  ID3D12CommandQueue_Signal(g.queue, g.fence, g.fenceVal);
  g.frameFence[cur] = g.fenceVal;
  sl_gpu_trace("end:signaled");
  if (g.aeRecordedThisFrame) {
    g.aeFence = g.fenceVal;
    g.aeRecordedThisFrame = 0;
  }
  g.idx = IDXGISwapChain3_GetCurrentBackBufferIndex(g.swap);
  /* 三缓冲帧并行：仅在截屏、回退旧 CUDA AO 回读或显式 SEED_GPU_NO_PIPELINE=1 时等待本帧排空；
     普通交互/渲染帧不阻塞 CPU，下一帧 sl_gpu_begin 复用槽位时再按 frameFence[g.idx] 精准等待。 */
  {
    int needSyncCudaAo = (g.aoOn && g_aoUseCuda && g_aoFrame && g.aoHost && g.aoRb &&
                          (g.frameNo % g_aoInterval == 0)) ? 1 : 0;
    if (doDump || g_noPipeline || needSyncCudaAo)
      sl_gpu_wait_fence(g.fenceVal);
  }
  g.frameOpen = 0;

  /* 帧时间统计。放�?sl_gpu_wait 之后：已经等 GPU 空闲，量到的是完整一帧，
     不是"提交完就�?的假数字。第一帧含烘焙/PSO 编译，剔除不进平均�?*/
  if (g.perfOn) {
    static LARGE_INTEGER pfreq, plast;
    static int pcnt = 0;
    static double psum = 0.0, pmax = 0.0;
    LARGE_INTEGER pnow;
    if (pfreq.QuadPart == 0) {
      QueryPerformanceFrequency(&pfreq);
      QueryPerformanceCounter(&plast);
    } else {
      QueryPerformanceCounter(&pnow);
      double dt = (double)(pnow.QuadPart - plast.QuadPart) * 1000.0 / (double)pfreq.QuadPart;
      plast = pnow;
      if (pcnt > 0) {
        psum += dt;
        if (dt > pmax) pmax = dt;
      }
      pcnt++;
      if (pcnt % 60 == 0 && psum > 0.0) {
        printf("[perf] frame %d  avg=%.2f ms (%.0f fps)  max=%.2f ms | godSrc=%.2f shadow=%.2f fog=%.2f ms | godShN=%d spotSlot=%.0f spotPwr=%.1f\n",
               g.frameNo, psum / 59.0, 59000.0 / psum, pmax,
               g_ptGodSrcMs / 59.0, g_ptShadowMs / 59.0, g_ptFogMs / 59.0,
               g_godShN, g_cb.spotFx[2], g_spotPower);
        /* 立方体阴影调试：默认不打印（以前这里无条件每 60 帧刷两行，污染出图日志）。 */
        if (g_env.cubeDebug)
          printf("[cube] n=%d drawn=%d pso=%p res=%p spotFx3=%.1f\n", g_godCubeN,
                 g_godCubeDrawn, (void *)g.psoGodShadowMI, (void *)g.godShadow,
                 g_cb.spotFx[3]);
        psum = 0.0;
        pmax = 0.0;
        g_ptGodSrcMs = 0.0;
        g_ptShadowMs = 0.0;
        g_ptFogMs = 0.0;
      }
    }
  }

  /* 无头出图：此�?GPU 已空闲，回读堆内容稳定，Map 是安全的�?
   * 放在 CUDA AO 之前 —�?dump 帧通常紧接着 exit，没必要再算一�?AO�?*/
  if (doDump) {
    char seqPath[600];
    const char *outPath = g.dumpPath;
    int lastFrame = 1;
    if (g.dumpSeq > 1) {
      /* 连续帧：<stem>_<frameNo>.bmp，方便直接按帧号排序做时序分�?*/
      const char *dot = strrchr(g.dumpPath, '.');
      int stem = dot ? (int)(dot - g.dumpPath) : (int)strlen(g.dumpPath);
      if (stem > (int)sizeof(seqPath) - 32)
        stem = (int)sizeof(seqPath) - 32;
      memcpy(seqPath, g.dumpPath, (size_t)stem);
      snprintf(seqPath + stem, sizeof(seqPath) - (size_t)stem, "_%05d.bmp", g.frameNo);
      outPath = seqPath;
      lastFrame = (g.frameNo + 1 >= g.dumpFrame + g.dumpSeq);
    }
    if (sl_gpu_write_bmp(outPath) && lastFrame) {
      g.dumpDone = 1;
      if (g.dumpExit) {
        fflush(stdout);
        exit(0);
      }
    }
  }

  /* ==================== CUDA SSAO：放在帧�?====================
   * GPU 已经空闲，回读堆里的深度是本帧刚拷进去的；这里取上一帧…不，是**本帧**�?
   * 深度�?AO，结果下一帧才上传 —�?所以画面上�?AO 会滞后一帧�?
   * 反过来（先算 AO 再渲染）就得在帧中间�?GPU，代价大得多�?*/
  if (g.aoOn && g_aoUseCuda && g_aoFrame && g.aoHost && g.aoRb && (g.frameNo % g_aoInterval == 0)) {
    D3D12_RANGE rr;
    void *p = NULL;
    LARGE_INTEGER t0, t1, t2, t3, freq;
    int y, rc = -1;
    rr.Begin = 0;
    rr.End = (SIZE_T)g.aoPitch * (SIZE_T)g.depthH;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&t0);
    if (SUCCEEDED(ID3D12Resource_Map(g.aoRb, 0, &rr, &p)) && p) {
      /* 回读堆里已经�?AO 分辨率的深度，直接搬�?CUDA 输入缓冲�?
       * 省掉全分辨率 memcpy + CPU 逐点降采样（原来 1080p 这两段占 1.38ms）�?*/
      for (y = 0; y < g.depthH; y++)
        memcpy(g.depthHalf + (size_t)y * (size_t)g.aoW,
               (const unsigned char *)p + (size_t)y * (size_t)g.aoPitch,
               (size_t)g.aoW * 4);
      ID3D12Resource_Unmap(g.aoRb, 0, NULL);
      QueryPerformanceCounter(&t1);
      rc = g_aoFrame(g.depthHalf, g.aoW, g.aoH, g.depthW, g.depthH, 1,
                     g_cb.invViewProj, g_cb.viewProj, g_cb.eye, g_aoRadius, g_aoBias,
                     g_aoStrength, g.aoHost);
    }
    QueryPerformanceCounter(&t2);

    if (rc == 0) {
      size_t n = (size_t)g.aoW * (size_t)g.aoH;
      size_t k;
      for (k = 0; k < n; k++)
        g.aoHalf[k] = sl_f2h(g.aoHost[k]);
      for (y = 0; y < g.aoH; y++)
        memcpy(g.aoUpMap + (size_t)y * (size_t)g.aoUpPitch,
               g.aoHalf + (size_t)y * (size_t)g.aoW, (size_t)g.aoW * 2);
      g.aoReady = 1;
      QueryPerformanceCounter(&t3);
      if (g_env.aoDebug) {
        static int cnt = 0;
        static double acc = 0, acc2 = 0, acc3 = 0;
        int dbgFrame = g_env.aoDumpFrame;
        acc += (double)(t1.QuadPart - t0.QuadPart) * 1000.0 / (double)freq.QuadPart;
        acc2 += (double)(t2.QuadPart - t1.QuadPart) * 1000.0 / (double)freq.QuadPart;
        acc3 += (double)(t3.QuadPart - t2.QuadPart) * 1000.0 / (double)freq.QuadPart;
        cnt++;
        if (cnt == dbgFrame) {
          float mn = 1e9f, mx = -1e9f, sum = 0;
          for (k = 0; k < n; k++) {
            if (g.aoHost[k] < mn) mn = g.aoHost[k];
            if (g.aoHost[k] > mx) mx = g.aoHost[k];
            sum += g.aoHost[k];
          }
          printf("[gpu] ao map %dx%d min=%.3f max=%.3f avg=%.4f\n", g.aoW, g.aoH, mn, mx,
                 sum / (float)n);
          if (g_env.aoDumpPath && g_env.aoDumpPath[0]) {
            const char *ap = g_env.aoDumpPath;
            FILE *f = fopen(ap, "wb");
            if (f) {
              fprintf(f, "P5\n%d %d\n255\n", g.aoW, g.aoH);
              for (k = 0; k < n; k++) {
                int v = (int)(g.aoHost[k] * 255.0f + 0.5f);
                unsigned char c = (unsigned char)(v < 0 ? 0 : v > 255 ? 255 : v);
                fwrite(&c, 1, 1, f);
              }
              fclose(f);
              printf("[gpu] ao map -> %s\n", ap);
            }
          }
        }
        if (cnt == 60)
          printf("[gpu] ao 分段: 回读+map %.2f + cuda %.2f + 转换+写回 %.2f = %.2f ms/帧\n",
                 acc / 60.0, acc2 / 60.0, acc3 / 60.0, (acc + acc2 + acc3) / 60.0);
      }
    } else if (!g.dbgDone) {
      printf("[gpu] ao: sao_frame 失败 rc=%d，保留上一帧结果\n", rc);
      g.dbgDone = 1;
    }
  }
}

long long sl_gpu_stat(int which)
{
  switch (which) {
  case 0: return g.verts;
  case 1: return g.calls;
  case 2: return g.fbW;
  case 3: return g.fbH;
  default: return 0;
  }
}

/* 显卡名（用于 HUD 显示，取第一个适配器） */
static char g_gpuName[128];
static int g_gpuNameOk;
const char *sl_gpu_name(void)
{
  IDXGIFactory4 *fac = NULL;
  IDXGIAdapter1 *ad = NULL;
  if (g_gpuNameOk)
    return g_gpuName;
  g_gpuName[0] = 0;
  if (SUCCEEDED(CreateDXGIFactory1(&IID_IDXGIFactory4, (void **)&fac))) {
    if (SUCCEEDED(IDXGIFactory4_EnumAdapters1(fac, 0, &ad))) {
      DXGI_ADAPTER_DESC1 d;
      if (SUCCEEDED(IDXGIAdapter1_GetDesc1(ad, &d))) {
        WideCharToMultiByte(CP_UTF8, 0, d.Description, -1, g_gpuName, sizeof(g_gpuName), NULL, NULL);
        g_gpuNameOk = 1;
      }
      IDXGIAdapter1_Release(ad);
    }
    IDXGIFactory4_Release(fac);
  }
  return g_gpuName;
}

/* 在窗�?HUD 上画显卡名（�?sl_win32_draw_text，同一个位图） */
extern void sl_win32_draw_text(int x, int y, uint32_t color, const char *text);
/* ---------------- GPU 文字（HUD�?---------------
 * GPU 模式�?WM_PAINT �?sl_win32_gpu_owned 短路，CPU framebuffer 不显示，
 * 因此 win32.drawText / ui_button 的标签在 GPU 场景里看不见�?
 * 这里�?8x8 位图字体直接生成 NDC 顶点（flags=2），�?HUD pass 画在场景之上�?
 * 语言层通过 gpu.text(x, y, scale, r, g, b, str) 调用�?*/
static const unsigned char kFont8x8[96][8] = {
  {0,0,0,0,0,0,0,0},            /* space */
  {0x18,0x3C,0x3C,0x18,0x18,0x00,0x18,0x00}, /* ! */
  {0x36,0x36,0x00,0x00,0x00,0x00,0x00,0x00}, /* " */
  {0x36,0x36,0x7F,0x36,0x7F,0x36,0x36,0x00}, /* # */
  {0x0C,0x3E,0x03,0x1E,0x30,0x1F,0x0C,0x00}, /* $ */
  {0x00,0x63,0x33,0x18,0x0C,0x66,0x63,0x00}, /* % */
  {0x1C,0x36,0x1C,0x6E,0x3B,0x33,0x6E,0x00}, /* & */
  {0x06,0x06,0x03,0x00,0x00,0x00,0x00,0x00}, /* ' */
  {0x18,0x0C,0x06,0x06,0x06,0x0C,0x18,0x00}, /* ( */
  {0x06,0x0C,0x18,0x18,0x18,0x0C,0x06,0x00}, /* ) */
  {0x00,0x66,0x3C,0xFF,0x3C,0x66,0x00,0x00}, /* * */
  {0x00,0x0C,0x0C,0x3F,0x0C,0x0C,0x00,0x00}, /* + */
  {0x00,0x00,0x00,0x00,0x00,0x0C,0x0C,0x06}, /* , */
  {0x00,0x00,0x00,0x3F,0x00,0x00,0x00,0x00}, /* - */
  {0x00,0x00,0x00,0x00,0x00,0x0C,0x0C,0x00}, /* . */
  {0x60,0x30,0x18,0x0C,0x06,0x03,0x01,0x00}, /* / */
  {0x3E,0x63,0x73,0x7B,0x6F,0x67,0x3E,0x00}, /* 0 */
  {0x0C,0x0E,0x0C,0x0C,0x0C,0x0C,0x3F,0x00}, /* 1 */
  {0x1E,0x33,0x30,0x1C,0x06,0x33,0x3F,0x00}, /* 2 */
  {0x1E,0x33,0x30,0x1C,0x30,0x33,0x1E,0x00}, /* 3 */
  {0x38,0x3C,0x36,0x33,0x7F,0x30,0x78,0x00}, /* 4 */
  {0x3F,0x03,0x1F,0x30,0x30,0x33,0x1E,0x00}, /* 5 */
  {0x1C,0x06,0x03,0x1F,0x33,0x33,0x1E,0x00}, /* 6 */
  {0x3F,0x33,0x30,0x18,0x0C,0x0C,0x0C,0x00}, /* 7 */
  {0x1E,0x33,0x33,0x1E,0x33,0x33,0x1E,0x00}, /* 8 */
  {0x1E,0x33,0x33,0x3E,0x30,0x18,0x0E,0x00}, /* 9 */
  {0x00,0x0C,0x0C,0x00,0x00,0x0C,0x0C,0x00}, /* : */
  {0x00,0x0C,0x0C,0x00,0x00,0x0C,0x0C,0x06}, /* ; */
  {0x18,0x0C,0x06,0x03,0x06,0x0C,0x18,0x00}, /* < */
  {0x00,0x00,0x3F,0x00,0x00,0x3F,0x00,0x00}, /* = */
  {0x06,0x0C,0x18,0x30,0x18,0x0C,0x06,0x00}, /* > */
  {0x1E,0x33,0x30,0x18,0x0C,0x00,0x0C,0x00}, /* ? */
  {0x3E,0x63,0x7B,0x7B,0x7B,0x03,0x1E,0x00}, /* @ */
  {0x0C,0x1E,0x33,0x33,0x3F,0x33,0x33,0x00}, /* A */
  {0x3F,0x66,0x66,0x3E,0x66,0x66,0x3F,0x00}, /* B */
  {0x3C,0x66,0x03,0x03,0x03,0x66,0x3C,0x00}, /* C */
  {0x1F,0x36,0x66,0x66,0x66,0x36,0x1F,0x00}, /* D */
  {0x7F,0x03,0x03,0x1F,0x03,0x03,0x7F,0x00}, /* E */
  {0x7F,0x03,0x03,0x1F,0x03,0x03,0x03,0x00}, /* F */
  {0x3C,0x66,0x03,0x03,0x73,0x66,0x7C,0x00}, /* G */
  {0x33,0x33,0x33,0x3F,0x33,0x33,0x33,0x00}, /* H */
  {0x1E,0x0C,0x0C,0x0C,0x0C,0x0C,0x1E,0x00}, /* I */
  {0x78,0x30,0x30,0x30,0x33,0x33,0x1E,0x00}, /* J */
  {0x67,0x66,0x36,0x1E,0x36,0x66,0x67,0x00}, /* K */
  {0x03,0x03,0x03,0x03,0x03,0x03,0x7F,0x00}, /* L */
  {0x63,0x77,0x7F,0x7F,0x6B,0x63,0x63,0x00}, /* M */
  {0x63,0x67,0x6F,0x7B,0x73,0x63,0x63,0x00}, /* N */
  {0x1C,0x36,0x63,0x63,0x63,0x36,0x1C,0x00}, /* O */
  {0x3F,0x66,0x66,0x3E,0x06,0x06,0x0F,0x00}, /* P */
  {0x1E,0x33,0x33,0x33,0x3B,0x1E,0x38,0x00}, /* Q */
  {0x3F,0x66,0x66,0x3E,0x36,0x66,0x67,0x00}, /* R */
  {0x1E,0x33,0x07,0x0E,0x38,0x33,0x1E,0x00}, /* S */
  {0x3F,0x2D,0x0C,0x0C,0x0C,0x0C,0x1E,0x00}, /* T */
  {0x33,0x33,0x33,0x33,0x33,0x33,0x3F,0x00}, /* U */
  {0x33,0x33,0x33,0x33,0x33,0x1E,0x0C,0x00}, /* V */
  {0x63,0x63,0x63,0x6B,0x7F,0x77,0x63,0x00}, /* W */
  {0x63,0x63,0x36,0x1C,0x1C,0x36,0x63,0x00}, /* X */
  {0x33,0x33,0x33,0x1E,0x0C,0x0C,0x1E,0x00}, /* Y */
  {0x7F,0x63,0x31,0x18,0x4C,0x66,0x7F,0x00}, /* Z */
};

/* GPU 文字：把 ASCII 文本�?8x8 位图展开�?NDC 矩形，直接写�?VB 并登�?
   一�?ndc=1 的批�?—�?HUD pass 会把它画在场景之上（不过色调映射）�?
   x,y = 屏幕像素左上角；scale = 每点位边�?像素)；color = 0xAARRGGBB�?
   语言层：gpu.text(x, y, scale, r, g, b, str)。调用后不需要再 gpu.mesh�?*/
void sl_gpu_text(int x, int y, int scale, unsigned int color, const char *s)
{
  const char *p = s ? s : "";
  int cur, base, nverts = 0;
  SlGpuVert *dst;
  float sw, sh, rr, gg, bb;
  int cx = x;
  if (!g.ok || !g.frameOpen || !*p) return;
  if (scale < 1) scale = 1;
  /* 预估上限：每字符最�?64 �?* 6 顶点；超长字符串截断防溢�?*/
  {
    int len = 0;
    const char *q = p;
    while (*q && len < 64) { len++; q++; }
    if ((UINT64)g.vbUsed[g.idx] + (UINT64)len * 64 * 6 * sizeof(SlGpuVert) > SL_GPU_VB_BYTES)
      return;
  }
  cur = g.idx;
  dst = (SlGpuVert *)(g.vbMap[cur] + g.vbUsed[cur]);
  base = (int)g.vbUsed[cur];
  sw = (float)g.fbW; sh = (float)g.fbH;
  rr = (float)((color >> 16) & 0xFF) / 255.0f;
  gg = (float)((color >> 8) & 0xFF) / 255.0f;
  bb = (float)(color & 0xFF) / 255.0f;
  while (*p) {
    unsigned char ch = (unsigned char)*p++;
    if (ch == 10) { cx = x; y += 9 * scale; continue; }
    if (ch >= 97 && ch <= 122) ch = (unsigned char)(ch - 32); /* 小写转大�?*/
    if (ch < 32 || ch > 90) { cx += 6 * scale; continue; }
    {
      const unsigned char *gl = kFont8x8[ch - 32];
      int row, col;
      for (row = 0; row < 8; row++) {
        unsigned char bits = gl[row];
        if (!bits) continue;
        for (col = 0; col < 8; col++) {
          float px0, py0, px1, py1, nx0, nx1, ny0, ny1;
          SlGpuVert *o;
          if (!(bits & (0x01u << col))) continue;
          px0 = (float)(cx + col * scale);
          py0 = (float)(y + row * scale);
          px1 = px0 + (float)scale;
          py1 = py0 + (float)scale;
          nx0 = px0 / sw * 2.0f - 1.0f;
          nx1 = px1 / sw * 2.0f - 1.0f;
          ny0 = 1.0f - py0 / sh * 2.0f;
          ny1 = 1.0f - py1 / sh * 2.0f;
          o = dst + nverts;
          /* 6 顶点两三角形；flags=2 -> VS NDC 直通、PS 原样输出颜色 */
          o[0].x = nx0; o[0].y = ny0;
          o[1].x = nx1; o[1].y = ny0;
          o[2].x = nx1; o[2].y = ny1;
          o[3].x = nx0; o[3].y = ny0;
          o[4].x = nx1; o[4].y = ny1;
          o[5].x = nx0; o[5].y = ny1;
          for (int k = 0; k < 6; k++) {
            o[k].z = 0.0f;
            o[k].nx = 0.0f; o[k].ny = 0.0f; o[k].nz = 1.0f;
            o[k].u = 0.0f; o[k].v = 0.0f;
            o[k].r = rr; o[k].g = gg; o[k].b = bb; o[k].a = 1.0f;
            o[k].emis = 0.0f; o[k].tex = 0.0f; o[k].flags = 2.0f;
            o[k].rough = 0.5f; o[k].spec = 0.0f;
            o[k].ir = 0.0f; o[k].ig = 0.0f; o[k].ib = 0.0f;
          }
          nverts += 6;
        }
      }
    }
    cx += 6 * scale;
  }
  if (nverts <= 0) return;
  g.vbUsed[cur] += (UINT)nverts * (UINT)sizeof(SlGpuVert);
  g.verts += nverts;
  if (g.nbatch < SL_GPU_MAX_BATCH) {
    SlGpuBatch *b = &g_batch[g.nbatch++];
    b->first = (UINT)base / (UINT)sizeof(SlGpuVert);
    b->count = (UINT)nverts;
    b->blend = 0;
    b->tex = 0;
    b->ndc = 1;
  }
}
void sl_gpu_hud_name(int x, int y, unsigned int color)
{
  sl_win32_draw_text(x, y, (uint32_t)color, sl_gpu_name());
}
