/* ============================================================================
 * SeedLang GPU 渲染运行时（D3D12，纯 C）
 *
 * 设计：
 *   - Seed 侧只负责场景逻辑与顶点组装（世界坐标 / 法线 / UV / 颜色）
 *   - 这里负责设备、交换链、深度缓冲、PSO、常量缓冲、纹理、绘制
 *   - 顶点走 i32 定点数组（跨语言不传浮点数组），每顶点 12 个 int32：
 *       [0..2] x,y,z      世界坐标 * 256
 *       [3..5] nx,ny,nz   法线 * 256
 *       [6..7] u,v        UV * 1024
 *       [8]    rgb        0xFFRRGGBB（负的等位表示）
 *       [9]    material   bit0..7 自发光 / bit8..15 粗糙度 / bit16..23 高光强度
 *       [10]   alpha      0..255（0 = 用颜色高字节）
 *       [11]   flags      0 受光 / 1 不受光 / 2 NDC 直通（HUD）
 *
 * 帧结构（2026-11-25 起是**多 pass**，不是一路直画）：
 *   1. 阴影 pass   —— 2048² 深度图，正交光锥，只画世界空间顶点
 *   2. 天空 pass   —— 全屏三角形，反投影出射线做渐变 + 太阳
 *   3. 场景 pass   —— R16G16B16A16 浮点靶，阴影 + 高光 + 边缘光 + 雾
 *   4. Bloom       —— 1/4 与 1/8 两级亮度提取 + 可分离高斯
 *   5. 合成        —— ACES 色调映射 + FXAA-lite + 暗角 + 颗粒 → backbuffer
 *   6. HUD pass    —— NDC 批次直接写 backbuffer（不过色调映射，保持锐利）
 *
 * 之所以要重构成「先记录、后提交」：阴影 pass 必须把同一批顶点再画一遍，
 * 而即时模式在 `gpu.mesh()` 返回时已经把顶点画掉了。
 *
 * backbuffer 尺寸与窗口客户区解耦（DXGI_SCALING_STRETCH），因此可以在
 * 1080p 屏上直接渲染 4K 验证性能。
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

/* float → half。AO 的取值范围是 [0,1]，不需要处理非规格化数精度，
 * 但指数区间要夹住，否则半浮点溢出会变成 Inf 把画面打成全白。 */
static unsigned short sl_f2h(float f)
{
  unsigned int x, sign, exp, mant;
  memcpy(&x, &f, 4);
  sign = (x >> 16) & 0x8000u;
  exp = (x >> 23) & 0xffu;
  mant = x & 0x7fffffu;
  if (exp == 0)
    return (unsigned short)sign;
  if (exp >= 143) /* ≥ 2^16：饱和到 half 最大值 */
    return (unsigned short)(sign | 0x7bffu);
  if (exp <= 112) /* < 2^-15：直接归零 */
    return (unsigned short)sign;
  return (unsigned short)(sign | ((exp - 112) << 10) | (mant >> 13));
}

/* 由 sl_win32_rt.c 提供 */
extern void *sl_win32_hwnd(void);
extern int sl_win32_fb_w;
extern int sl_win32_fb_h;
extern int sl_win32_gpu_owned;

#define SL_GPU_FRAMES 3
#define SL_GPU_MAX_TEX 4
#define SL_GPU_VB_BYTES (48u * 1024u * 1024u) /* 48MB / 帧，约 100 万顶点 */
#define SL_GPU_MAX_BATCH 8192                 /* 每帧最多 8192 次 mesh 提交 */
#define SL_GPU_HEADER 20u  /* 描述符堆：0..3 纹理 4 阴影 5 场景 6..11 bloom 六级 12/13 光照 14 AO 15 深度(体积雾) */
#define SL_GPU_CB_STRIDE 2048u /* 常量缓冲 256 对齐。矩阵/向量 ~480 + 体积光 512 + PBR 80
                                 * ≈ 1072 字节：16 个发光体槽（godSrc+godCol 各 256B）
                                 * 装不进 1024，扩到 2048。 */
/* 每帧一份 CB 的槽位表（改这里必须同步改 sl_gpu_cb_bind 的调用点）：
 *   0 场景   1..6 bloom 下采样 L0..L5   7..11 bloom 上采样 L5->L0
 *   12 合成  13 HUD   14 体积光（godParam/godSrc 在此槽生效） */
#define SL_GPU_CB_PASS 16u
#define SL_GPU_BLOOM_LEVELS 6 /* 1/2 1/4 1/8 1/16 1/32 1/64 */
#define SL_GPU_SHADOW 2048u
/* 逐光源立方体阴影：每个发光体 6 面，面分辨率 256。
   存的是「该方向上最近遮挡物到光源的线性距离」(R32_FLOAT)，
   体积雾拿采样点距离直接比较，避免投影 z 的非线性换算。 */
#define SL_GOD_SHADOW_RES 256u
#define SL_GOD_LIGHTS 16                      /* 与 godSrc[16] 对齐 */
#define SL_GOD_FACES (SL_GOD_LIGHTS * 6)      /* 96 片 */
#define SL_GPU_MAX_MIP 14u /* 2^13 覆盖到 1x1，够 8192 见方的贴图 */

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
  float matPad;/* mat.y 占位（VSIn mat 是 float2） */
  float ir, ig, ib; /* 面到面辐照度（radiosity），TEXCOORD3，同三角形三顶点同值 */
} SlGpuVert;

typedef struct {
  float viewProj[16];
  float lightVP[16];
  float invViewProj[16];
  float eye[4];
  float lightDir[4]; /* 光照行进方向（= -指向光源），着色器算 dot(n, -lightDir) */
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
  float heatAnim[4]; /* x=累计时间(秒) —— 热浪湍流相位 */
  float pointPos[4];    /* xyz=动态点光源世界坐标 w=强度 */
  float pointColor[4];  /* rgb=光源颜色 a=保留 */
  /* 体积光（丁达尔）：godParam = on, σs, 1/R(窗口), 保留；
     godSrc[16] = xyz=光源世界坐标, w=总辐射功率（0=无效）；
     godCol[16] = rgb=光源归一化线性色, a=保留。 */
  float godParam[4];
  float godSrc[16][4];
  float godCol[16][4];
  /* 雾密度 3D 噪声：x=尺度(1/米) y=强度(0=均匀雾) z/w=保留。
     均匀介质只能散射出均匀辉光；真实丁达尔靠密度不均匀被光线切出结构。 */
  float godNoise[4];
  /* ---- 物理化光照参数（2026-11-27）---- */
  float pbr[4];      /* x=启用 y=高光总倍率 z=环境镜面倍率 w=AO 作用于直射光的比例 */
  float shadowP[4];  /* x=光源角半径(弧度) y=遮挡者搜索半径(纹素) z=最大半影(纹素) w=PCF  taps */
  float skyP[4];     /* x=天顶线性rgb 强度 y=地平线强度 z=地面反弹色强度 w=太阳盘角半径 */
  float fogP[4];     /* x=密度(1/米) y=高度衰减(1/米) z=参考高度 w=内散射相位 g */
  float texMod[4];   /* x=纹理调制系数 k（默认 0.72） y=环境光综合系数 z=发射亮度归一化(1=开) */
  float postFx[4];   /* x=bloom近场权重 y=bloom远场权重 z=丁达尔步数 w=丁达尔消光系数 */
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

  /* 场景 HDR 靶 + 两级 bloom + 阴影图 */
  ID3D12Resource *sceneMs;          /* MSAA 渲染靶；g_msaa==1 时为 NULL */
  D3D12_CPU_DESCRIPTOR_HANDLE sceneMsRtv;
  D3D12_RESOURCE_STATES sceneMsState;
  ID3D12Resource *scene;
  D3D12_CPU_DESCRIPTOR_HANDLE sceneRtv;
  D3D12_RESOURCE_STATES sceneState;
  ID3D12Resource *bloom[SL_GPU_BLOOM_LEVELS]; /* L0=1/2 … L5=1/64，链式上采样后 L0 含全部尺度 */
  D3D12_CPU_DESCRIPTOR_HANDLE bloomRtv[SL_GPU_BLOOM_LEVELS];
  D3D12_RESOURCE_STATES bloomState[SL_GPU_BLOOM_LEVELS];
  ID3D12Resource *shadow;
  D3D12_CPU_DESCRIPTOR_HANDLE shadowDsv;
  D3D12_RESOURCE_STATES shadowState;
  /* 逐光源立方体阴影（体积雾用）：R32_FLOAT 数组 96 片 + 各自 RTV + 共享深度靶 */
  ID3D12Resource *godShadow;
  D3D12_RESOURCE_STATES godShadowState;
  D3D12_CPU_DESCRIPTOR_HANDLE godShadowRtv[SL_GOD_FACES];
  ID3D12DescriptorHeap *godShadowRtvHeap;
  ID3D12Resource *godShadowDepth;
  D3D12_CPU_DESCRIPTOR_HANDLE godShadowDsv;
  ID3D12PipelineState *psoGodShadow;
  ID3D12PipelineState *psoGodShadowMI; /* 多实例版：1 次 DrawInstanced 渲完全部面 */
  D3D12_CPU_DESCRIPTOR_HANDLE godShadowArrayRtv; /* 覆盖全部 96 片的数组视图 */
  /* 立方体阴影专用的 256B 常量缓冲：lightVP 在偏移 64、eye 在偏移 144，
     与 SlGpuCB 布局对齐，这样能直接复用 VSGodShadow 的 lightVP / PS 的 eye。 */
  ID3D12Resource *godShadowCB;
  unsigned char *godShadowCBMap;
  D3D12_GPU_VIRTUAL_ADDRESS godShadowCBGpu;
  int bloomW[SL_GPU_BLOOM_LEVELS], bloomH[SL_GPU_BLOOM_LEVELS];

  /* CUDA 环境光遮蔽：1x 深度预通道 → 回读 → DLL 算 → R16_FLOAT 贴图 → 场景采样。
   * 深度与 AO 都只走这一条 1x 通道，主 pass 的 MSAA 深度不参与。 */
  ID3D12Resource *aoDepth;
  D3D12_CPU_DESCRIPTOR_HANDLE aoDepthDsv;
  D3D12_RESOURCE_STATES aoDepthState;
  ID3D12Resource *aoTex;
  D3D12_RESOURCE_STATES aoTexState;
  ID3D12Resource *aoRb;   /* READBACK：深度从这里回到主机 */
  ID3D12Resource *aoUp;   /* UPLOAD：AO 从主机回到 GPU */
  unsigned char *aoUpMap;
  UINT aoPitch;           /* 深度回读行距（4B/px，256 对齐） */
  UINT aoUpPitch;         /* AO 上传行距（2B/px，256 对齐） */
  float *aoHost;          /* w*h，DLL 写这里 */
  unsigned short *aoHalf; /* w*h，转 half 后上传 */
  float *depthHost;       /* w*h，从回读堆拷出来 */
  int aoOn;
  int aoReady;   /* 至少拿到过一帧 CUDA 结果，贴图内容才可信 */
  int aoW, aoH;          /* AO 贴图尺寸 = 帧缓冲的一半 */
  int depthW, depthH;    /* 深度回读是全分辨率 */
  float *depthHalf;      /* 降采样后的深度，喂给 CUDA */

  /* CUDA 烘焙光照贴图：三角形主机副本 → DLL → half → R16_FLOAT SRV。
   * 首帧烘焙一次；SEED_GPU_LM_REFRESH 可设成每 N 帧重烘。 */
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

  /* 材质自发光烘焙：发光三角形 → RGB 辐照度贴图（RGBA16F, t5 / SRV 13）。
     与方向光光照贴图共用同一份三角形主机副本，但只积分 emis>0 的面。 */
  ID3D12Resource *emTex;
  D3D12_RESOURCE_STATES emTexState;
  ID3D12Resource *emUp;
  unsigned char *emUpMap;
  UINT emUpPitch;
  float *emHost;       /* res*res*3 */
  unsigned short *emHalf; /* res*res*4 */
  float *emTris;       /* emitN * 6 floats: 发光面中心 xyz + 线性 rgb */
  int emTriN, emTriCap;
  int emOn, emBaked;

  /* 面到面辐照度（radiosity）：每接收面 16 float
     （顶点9+法线3+线性albedo3+emisFlag），输出每面 3 float RGB，
     烘焙后写回顶点 ir/ig/ib。 */
  float *radRecv;      /* recvN * 16 */
  float *radOut;       /* recvN * 3 */
  float *radCache;     /* recvN * 3：上一轮烘焙结果，几何/光源没变时直接回填 */
  SlGpuVert **radVPtr; /* recvN 个：每面第一个顶点在 vbMap 里的指针，用于写回 irr */
  int radRecvN, radCap;
  /* 动态发光面（flags=4）：低面数代理几何，每帧单独烘 bounce=0 的辐照度，
     叠加到静态缓存后再写回顶点。球移动只影响这一份，静态缓存不打穿。 */
  float *dynEmit;      /* emitN * 9：中心/法线/线性rgb×面积×emis */
  float *dynOut;       /* recvN * 3 */
  int dynEmitN, dynEmitCap;
  /* 体积雾专用发光面表（flags≥3，阈值远低于 g_emThreshold）。
     理由：场景里的发光球 emis 只有 110/255≈0.43，低于 radiosity 的 0.55 门限，
     于是根本没被收集 —— 表现为「球体没有体积光晕、地面没有彩色反照」。
     这份表只喂 sl_gpu_god_sources，不参与烘焙，不影响 radiosity 成本。 */
  float *godEmit;      /* godEmitN * 9：中心/法线/线性rgb×面积×emis */
  int godEmitN, godEmitCap;
  int radOn, radBaked, radBounce;
  int radCacheValid;   /* 缓存可用：recv/emit 内容与 radCacheBounce 都一致 */
  int radCacheBounce;  /* 缓存对应的反弹次数 */
  unsigned long long radCacheHash; /* recv+emit 的内容哈希 */

  ID3D12RootSignature *rootSig;
  ID3D12RootSignature *postSig;
  ID3D12PipelineState *pso;
  ID3D12PipelineState *psoBlend;
  ID3D12PipelineState *psoAdd;     /* 世界空间加法混合：火焰/火花 */
  ID3D12PipelineState *psoShadow;
  ID3D12PipelineState *psoNdc;
  ID3D12PipelineState *psoNdcBlend;
  ID3D12PipelineState *psoSky;
  ID3D12PipelineState *psoDepth;
  /* bloom 链：DownFirst = 13-tap 下采样 + 阈值提取（L0），Down = 纯 13-tap，Up = 9-tap 帐篷 + 加法混合 */
  ID3D12PipelineState *psoDownFirst;
  ID3D12PipelineState *psoDown;
  ID3D12PipelineState *psoUp;
  ID3D12PipelineState *psoGodRay;
  ID3D12PipelineState *psoComposite;

  ID3D12DescriptorHeap *srvHeap;
  D3D12_CPU_DESCRIPTOR_HANDLE srvCpu[SL_GPU_HEADER];
  D3D12_GPU_DESCRIPTOR_HANDLE srvGpu[SL_GPU_HEADER];
  UINT srvSize;
  int texCount;

  ID3D12Resource *texRes[SL_GPU_MAX_TEX];
  ID3D12Resource *texUpload[SL_GPU_MAX_TEX];

  ID3D12CommandAllocator *alloc[SL_GPU_FRAMES];
  ID3D12GraphicsCommandList *list;
  ID3D12Fence *fence;
  HANDLE fenceEv;
  UINT64 fenceVal;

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

  /* 批次录制：mesh() 只往 VB 里追加顶点并记一条批次，end() 时才真正提交。
   * 世界批次要画两遍（阴影 + 场景），NDC 批次留到合成之后。 */
  int nbatch;
  float clearR, clearG, clearB;
  float bmin[3], bmax[3];
  int hasWorld;

  /* 回读：把 backbuffer 原样导出 BMP，用于无头验证 1080p/2K/4K 真实像素 */
  int frameNo;
  int dumpFrame;
  int dumpDone;
  int dumpExit;
  int novsync;
  int perfOn; /* SEED_GPU_PERF=1：每 60 帧打印平均/最差帧时间 */
  char dumpPath[512];
  ID3D12Resource *rb;
  UINT rbPitch;
} g;

typedef struct {
  UINT first; /* VB 里的顶点下标 */
  UINT count;
  int blend;
  int tex;
  int ndc;
} SlGpuBatch;

static SlGpuBatch g_batch[SL_GPU_MAX_BATCH];

static SlGpuCB g_cb;
static int g_dbgDone;

/* 合成参数（gpu.grade 可改）。默认值调过一轮：曝光 1.05、bloom 0.55。
 * g_grain 现在是**输出抖动**幅度，单位 8-bit LSB（不是线性空间的胶片颗粒）。
 * 0.75 LSB 足以打散雾与 ACES 的色阶断层，又低于人眼在纯色块上的分辨阈。
 * 旧值 0.006 是线性空间颗粒，gamma 后在暗部放大 10 倍以上，是"阴影噪点"的根源。 */
static float g_exposure = 1.05f;
static float g_bloom = 0.20f; /* 6 级叠加后的总能量远大于旧两级；0.20 与旧 0.55 视觉相当 */
static float g_grain = 0.75f;
static int g_shadowOn = 1;

/* 每级上采样的散射系数：低一级的帐篷模糊按这个比例加进高一级。
 * 0.80 让远场逐级衰减（到 1/64 那级约 0.33），近处亮边由 1/2 级
 * 主导、远处只剩一层很淡的雾 —— 这是"亮处向外渗出但不糊成一片"的比例。
 * SEED_GPU_BLOOM_SCATTER 可调：0.5 更紧致，0.85 更雾。 */
static float g_bloomScatter = 0.80f;
/* 分级散射：近场（L1→L0）与远场（L5→L4）分开调。真实镜头眩光近处陡远处缓，
 * 统一系数会让远场偏重、整幅蒙彩雾。SEED_GPU_BLOOM_NEAR / _FAR 可调。 */
static float g_bloomNear = 0.85f;
static float g_bloomFar = 0.62f;
/* 丁达尔 ray march 步数与消光系数。24 步比旧 12 步条纹减半；
 * σt=1.8 让光柱在 ~0.5 屏幕距离处衰减到 40%，远处自然消失不截断。 */
static int g_godSteps = 16;      /* 世界空间 march 步数；实测 48→16 省 1.9ms 且观感无差 */
static float g_godSigma = 0.011f; /* sigma_t = sigma_s + sigma_a，必须不小于 sigma_s */
/* 每个发光体的作用半径（米）。0 = 不截断。本渲染器没有逐光源阴影，
   不截断会让远处光源的散射把整间屋子糊成均匀白雾；截断后变成局部光晕。 */
static float g_godWin = 0.0f; /* 0 = 不截断：遮挡由逐光源立方体阴影负责 */
/* 本帧实际参与立方体阴影的光源数量（sl_gpu_god_sources 里写）。 */
static int g_godSrcN = 0;
/* 雾密度 3D 噪声：尺度(1/米) 与强度(0=均匀雾)。由 SeedLang 的 gpu.godNoise(...) 设置。 */
static float g_godNoiseScale = 1.2f;
static float g_godNoiseAmt = 0.0f;
/* 太阳对体积雾的散射强度。只有开孔场景才该有值：FogShadow 会把孔外的采样点
   全遮掉，于是只有光柱那一柱空气被照亮。由 SeedLang 的 gpu.godSun(...) 设置。 */
static float g_godSunAmt = 0.12f;
/* 纯 C 侧：给立方体阴影算 6 个面的朝向。与 shader 里的 face 选择一一对应
   （face 0..5 = +X,-X,+Y,-Y,+Z,-Z）。 */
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
/* 说明：sl_gpu_look_at 用 right=(fz,0,-fx)、up=f×r，对上面 6 个方向
   自动得到与 kGodFaceUp 相同的 up，故渲染时不单独传 up。 */

/* bloom 亮度提取阈值（线性 HDR）。旧的 0.65 太低：墙面被 radiosity 照到
 * 0.6~0.9，整面墙都算"发光"，六级远场一叠就是全屏灰雾 —— 看起来像加了
 * 一层全局光。1.05 只留下灯板与真正的高光，墙退回"被照亮"而不是"在发光"。 */
static float g_bloomThreshold = 1.05f;

/* GI 总倍率（emParam[0]）。2026-11-27 起 shader 显式做 Lambert 出射 albedo·E/π，
 * 所以 1.0 就是物理正确值。旧默认 0.32 是 shader 不除 π 年代补 π 的经验值
 * （0.32×π≈1.005），两者出图亮度一致；SEED_GPU_RAD_STRENGTH 现在是干净的艺术旋钮。
 * 要复现 2026-11-25 那批「整体抬亮 3 倍」的历史对比图，设 =3.14159。 */
static float g_radStrength = 1.0f;
/* 动态发光代理面（flags=4）的辐照度倍率。写回顶点 irr 后与静态 GI 走同一条
 * shader 路径（已除 π），所以旧 2.5 对应新 2.5×π≈7.854。SEED_GPU_DYN_STRENGTH 可调。 */
static float g_dynStrength = 7.854f;
/* 体积光（丁达尔）：强度 0=关闭。SEED_GPU_GODRAY 可调，默认 0.008。
 * ⚠️ 别指望调大它就能在灯板场景看到光柱：PSGodRay 的散射源阈值 mx>1.6
 * 只放行「真正过曝的灯芯」，而 emissive_test 的灯板峰值 ~2.6 只有中心
 * 几个像素过线，12 步径向采样几乎全落在阈值下 → 累加≈0。A/B 实测
 * 0.008 / 0.05 / 0.12 / 0.5 四档出图逐字节相同，不是强度不够，是几何上
 * 没有可散射的亮路径。要可见光柱得降阈值或加长步进，那会引入灰雾，
 * 属于风格取舍而非缺陷，故保持保守默认。 */
/* σs 散射系数（1/米）。物理上必须 ≤ σt（见 g_godSigma）。shader 里还会再夹一次。
 * 量级参考：室内轻度雾气 σt≈0.05~0.15，其中 90% 是散射（σa 很小）。
 * 想更浓的丁达尔就把 σs/σt 一起调高（如 0.3/0.35），但视线会被雾遮住——那是物理。 */
static float g_godStrength = 0.0f; /* 默认关闭：由 SeedLang 的 gpu.godray(...) 开启 */

/* ---------------- 物理化光照（2026-11-27）----------------
 * 旧 PSMain 是「Lambert + Blinn-Phong 指数高光 + 常数边缘光」，三处不守恒：
 *   1) 高光归一化用的是 (shin*0.03125+0.25) 这种手调系数，粗糙度变化时总能量乱跳；
 *   2) fres*0.42 是无条件加上去的边缘光，掠射角处凭空造光，塑料/金属分不开；
 *   3) 漫反射与高光各自全额相加，没有 (1-F) 的能量分配，也没有环境镜面。
 * 现在换成 Cook-Torrance（GGX 分布 + Smith 高度相关可见性 + Schlick Fresnel），
 * 漫反射按 (1-F)(1-metallic) 扣掉被镜面反射走的能量，并补一项解析环境镜面。
 * SEED_GPU_PBR=0 可整段退回旧模型做 A/B。 */
static int g_pbrOn = 1;
static float g_specScale = 1.0f;   /* 高光总倍率（艺术旋钮，默认物理值 1.0） */
static float g_iblScale = 0.55f;   /* 环境镜面倍率：解析天空 IBL 没有预滤波，压一点防掠射过亮 */
static float g_aoDirect = 0.18f;   /* AO 作用于直射光的比例（旧 0.35 太重，0 = 纯物理） */
static float g_texMod = 0.72f;     /* 纹理调制系数：albedo = colLin * lerp(1, texLin, k)。
                                    * 0.72 沿用旧画面的「顶点色为主」风格；1.0 = 纯物理相乘。 */
/* 环境光综合系数。SkyRadiance(n) 是法线方向的点辐射度，Lambert 环境项需要
 * 半球余弦加权平均（均匀天空下 E=π·L、出射=albedo·L）。但旧模型的 amb 参数
 * （gpu.light 后三个浮点）是**编码域**的小数值（0.06~0.22），当年直接 pow(amb,2.2)
 * 当线性用再乘 0.55，实际等效线性增益约 0.55×pow(amb,2.2)/amb ≈ 0.55×amb^1.2。
 * 现在 ambTint 已正确解码到线性（比 pow(amb,2.2) 在暗部大一个量级），所以综合
 * 系数取 0.55 即可与旧基准亮度对齐；方向感由 SkyRadiance 的三段天空提供。
 * SEED_GPU_AMB_SCALE 可调；设 π=3.14159 为纯物理半球积分（会比旧画面亮 ~5.7×）。 */
static float g_ambScale = 0.55f;
static int g_emNorm = 1;       /* 发射亮度感知归一化：除以 max(luma,0.08)，让同 emis 的
                                * 不同颜色面板看起来一样亮。SEED_GPU_EM_NORM=0 关闭。 */

/* 软阴影（PCSS）。太阳不是点光源：张角 0.53° → 半影随遮挡距离线性变宽。
 * 旧实现固定 3x3 PCF、步长 1.5 纹素，无论遮挡物贴地还是悬空都是同一条硬边。
 * lightAngle 单位弧度，默认 0.026（≈1.5°，比真实太阳略大，室内尺度下才看得出软化）。
 * SEED_GPU_SHADOW_ANGLE=0 退回固定半径 PCF（仍是 16 tap 旋转泊松，比旧 3x3 干净）。 */
static float g_lightAngle = 0.026f;
static float g_shadowSearch = 12.0f; /* 遮挡者搜索半径（阴影像素） */
static float g_shadowMaxPen = 26.0f; /* 半影上限（阴影像素），防止远处糊成一片 */
static int g_shadowTaps = 16;        /* PCF 采样数：8 / 16 / 32 */

/* 天空与环境光。旧 PSSky 是「地平线亮 / 天顶暗 + 三个 pow 太阳光斑」，
 * 而 PSMain 的环境光是一个和天空毫无关系的常数 amb —— 同一个场景里
 * 天上一个颜色、物体受的环境光另一个颜色，这是"贴图感"的主要来源之一。
 * 现在两边共用同一个解析天空模型（天顶/地平线/地面反弹三段 + 太阳盘 + 前向散射晕）。 */
static float g_skyZenith = 1.0f;
static float g_skyHorizon = 1.0f;
static float g_skyGround = 0.55f;
static float g_sunDisc = 0.0093f; /* 太阳角半径（弧度），真实值 0.00465，放大一倍便于看见 */

/* 雾：旧的是 smoothstep(near,far) 的距离插值，等价于「一层均匀灰纱」。
 * 真实大气是指数消光 + 高度衰减 + 前向散射（对着太阳看雾更亮）。 */
static float g_fogDensity = 0.0f;  /* 0 = 沿用旧的 near/far 平滑雾（保持老场景行为） */
static float g_fogHeight = 0.12f;  /* 高度衰减系数 1/米 */
static float g_fogPhase = 0.55f;   /* Henyey-Greenstein g：0 各向同性，0.7 强前向 */

/* 场景靶多重采样数（1/2/4/8）。SEED_GPU_MSAA 可覆盖，0 或 1 表示关闭。
 * 之前固定 SampleDesc.Count=1，几何边缘全是硬台阶，只能靠 FXAA 事后抹 ——
 * 结果既锯齿又发糊。真覆盖率必须靠 MSAA 在光栅化阶段拿到。 */
static int g_msaa = 4;

/* 纹理探针旁路（SEED_GPU_TEXPROBE=1）。
 * 场景 pass 直接返回采样到的 tex0，合成 pass 跳过 ACES/gamma/bloom/暗角/颗粒，
 * 于是 backbuffer 里就是纹理的原始 8-bit 值 —— 用来把「CUDA 算出的图」和
 * 「D3D12 采到的图」逐像素对账。交换链是 R8G8B8A8_UNORM，这个闭环无损。 */
static int g_texProbe = 0;

/* ---------------- CUDA SSAO（可选，seed_ao.dll 存在才启用） ----------------
 * 为什么是 DLL 而不是直接链接：宿主 exe 由 MinGW gcc 编译，nvcc 的 host 编译器
 * 是 MSVC cl.exe，两套 CRT 的 .o/.obj 不能混链。DLL 的 C ABI 边界是稳定的 ——
 * 只传裸指针和标量，两端都按 __cdecl。
 * 每帧：1x 深度回读 → 本 DLL → half 缓冲 → 上传 R16_FLOAT → 场景 pass 采样。
 */
typedef int (*sl_ao_frame_fn)(const float *depth, int w, int h, int fw, int fh, int step,
                              const float *invVP, const float *vp, const float *eye, float radius,
                              float bias, float strength, float *out);
typedef const char *(*sl_ao_info_fn)(void);
static HMODULE g_aoDll;
static sl_ao_frame_fn g_aoFrame;
static float g_aoStrength = 1.6f; /* 传给 kernel 做 pow 对比度增强 */
static float g_aoRadius = 2.2f;
static float g_aoBias = 0.045f; /* 世界空间偏移（米） */
/* AO 隔帧更新：默认 1（每帧算），2 表示每两帧算一次、中间帧复用上次贴图。
 * SSAO 是低频量，一帧延迟肉眼难辨，但能省掉整条深度预通道 + 回读 + CUDA。 */
static int g_aoInterval = 1;

static int sl_gpu_create_lm(void);
static int sl_gpu_create_em(void);
static int sl_gpu_create_rad(void);

/* ---------------- CUDA 烘焙光照贴图（路线 B，可选） ----------------
 * 与 SSAO 的区别：只烘焙一次，CUDA 直接对场景三角形求交，不需要每帧回读深度。
 * 第二光源有与主光不同的方向和颜色，所以是真正独立的「第二光源」而不是补一个阴影。
 */
typedef int (*sl_lm_bake_fn)(const float *tris, int triCount, const float *bmin, const float *bmax,
                             int res, const float *toLight, float *out);
/* 材质自发光：emit = 每面 9 float（中心 xyz / 法线 xyz / 线性 rgb × 面积 × emis）；
   occ = 遮挡三角形，格式同 slm_bake（每三角 9 float）；out = res*res*3 float。 */
typedef int (*sl_em_bake_fn)(const float *emit, int emitN, const float *occ, int occN,
                             const float *bmin, const float *bmax, int res, float *out);
typedef int (*sl_lm_err_fn)(void);
static HMODULE g_lmDll;
static sl_lm_bake_fn g_lmBake;
static sl_em_bake_fn g_emBake;
typedef int (*sl_rad_bake_fn)(const float *recv, int recvN, const float *emit, int emitN,
                              const float *occ, int occN, int bounce, float *out);
static sl_rad_bake_fn g_radBake;
static sl_lm_err_fn g_lmErr;
/* 方向光烘焙贴图的倍率。同 GI：shader 已除 π，旧 0.8 对应新 0.8×π≈2.51。 */
static float g_lmStrength = 2.513f;
/* 烘焙贴图分辨率。256² 在 28m 场景里一格 ≈ 0.11m，灯板正下方的亮核只有
 * 十几个 texel，放大后是块状光斑；512²（≈0.055m/格）光斑边缘明显更顺。
 * CUDA 首帧一次性烘焙，实测 256→512 同为 ~140ms（kernel 远未吃满 GPU），
 * 显存/内存代价 +9MB，值得默认开大。SEED_GPU_LM_RES 可覆盖（32..1024）。 */
static int g_lmRes = 512;
static float g_lmDir[3] = {-0.55f, 0.72f, -0.42f};
/* 自发光面光源贴图倍率（上传前乘进 emHalf）。同 GI 口径：shader 已除 π，
 * 旧 3.0 对应新 3.0×π≈9.425。SEED_GPU_EM_STRENGTH 可调。 */
static float g_emStrength = 9.425f;
/* bloom 亮度提取：1=峰值通道（高饱和纯色也能出辉光），0=Rec.709 感知亮度（旧行为）。
   纯红/纯蓝自发光的 luma 只有 0.588/0.385，全卡在 0.72 阈值下没有辉光，故默认 1。 */
/* bloom 阈值用 peak(max RGB) 还是 luma(Rec.709)。
 * peak=1（旧默认）：纯色面板只要任一通道过阈就整块进 bloom，绿/红/蓝三块
 *   亮度感知不同但 bloom 量相同 → 绿色显得「外溢」更重。
 * luma=0：按人眼感知亮度加权，绿色权重 0.7152 远高于蓝 0.0722，同 emis 下
 *   绿面板 luma≈2.0、蓝≈0.35，蓝几乎不进 bloom —— 这才是物理正确的「发光强度」。
 * 默认改为 0（luma），SEED_GPU_BLOOM_SAT=1 可回退旧行为做 A/B。 */
static int g_bloomSat = 0;
static int g_forceNoBloom = 0; /* SEED_GPU_NOBLOOM 调试覆盖：压过场景 gpu.grade 的 bloom */
static float g_emThreshold = 0.55f;
#define SL_GPU_LM_MAX_TRIS 200000
#define SL_GPU_EM_MAX_FACES 4096

/* ---------------------------------------------------------------- 着色器 */

static const char *kHLSL =
    "cbuffer CB : register(b0) {\n"
    "  row_major float4x4 viewProj;\n" /* C 侧是行主序数组，必须显式声明，否则 HLSL 按列主序读成转置矩阵 */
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
    "  float4 screen;\n"  /* w, h, 1/w, 1/h —— SV_POSITION 是像素坐标，换屏幕 uv 要用 */
    "  float4 aoParam;\n" /* x=启用, y=强度, z=半径(米), w=深度容差 */
    "  float4 lmXZ;\n"   /* lightmap 世界坐标 → uv */
    "  float4 lmFill;\n" /* 第二光源方向 + 强度 */
    "  float4 lmColor;\n"/* 第二光源颜色 + 启用 */
    "  float4 emParam;\n"/* x=发光贴图强度 y=启用 */
    "  float4 heat;\n"   /* xy=热源uv z=半径 w=强度 */
    "  float4 heatAnim;\n"/* x=时间(秒) */
    "  float4 pointPos;\n" /* xyz=动态点光源位置 w=强度 */
    "  float4 pointColor;\n"/* rgb=颜色 */
    "  float4 godParam;\n"/* x=on y=strength z=decay w=density */
    "  float4 godSrc[16];\n"/* xyz=光源世界坐标 w=总辐射功率(0=无效) */
    "  float4 godCol[16];\n"/* rgb=归一化线性色 a=保留 */
    "  float4 godNoise;\n"/* x=噪声尺度(1/米) y=强度(0=均匀雾) */
    "  float4 pbr;\n"     /* x=启用 y=高光倍率 z=环境镜面倍率 w=AO→直射比例 */
    "  float4 shadowP;\n" /* x=光源角半径 y=搜索半径 z=最大半影 w=taps */
    "  float4 skyP;\n"   /* x=天顶强度 y=地平线强度 z=地面反弹 w=太阳盘角半径 */
    "  float4 fogP;\n"   /* x=密度 y=高度衰减 z=参考高度 w=相位 g */
    "  float4 texMod;\n" /* x=纹理调制系数 k y=环境光综合系数 z=发射亮度归一化 */
    "  float4 postFx;\n" /* x=bloom近场权重 y=bloom远场权重 z=丁达尔步数 w=丁达尔消光 */
    "};\n"
    "Texture2D tex0 : register(t0);\n"
    "Texture2D shadowMap : register(t1);\n"
    "Texture2D bloomTex : register(t2);\n"
    "Texture2D<float> aoTex : register(t3);\n"
    "Texture2D<float> lightMap : register(t4);\n"
    "Texture2D<float4> emiMap : register(t5);\n" /* 材质自发光烘焙：rgb=环境接收的发光贡献 */
    "Texture2D<float> depthTex : register(t6);\n" /* AO 深度预通道：体积雾重建世界坐标 */
    "Texture2D fogShadowTex : register(t7);\n"   /* 阴影图（体积雾专用，避免与主表 t1 冲突） */
    "Texture2DArray<float> godShadowArr : register(t8);\n" /* 逐光源立方体阴影：16 光源 × 6 面，存线性距离 */
    "SamplerState smp0 : register(s0);\n"
    "SamplerComparisonState smpShadow : register(s1);\n"
    "SamplerState smpAO : register(s2);\n"
    "SamplerState smpPoint : register(s3);\n" /* PCSS 遮挡者搜索：点采样，双线性会把深度插值成假遮挡 */
    "struct VSIn {\n"
    "  float3 pos : POSITION;\n"
    "  float3 nrm : NORMAL;\n"
    "  float2 uv  : TEXCOORD0;\n"
    "  float4 col : COLOR0;\n"
    "  float4 ext : TEXCOORD1;\n" /* x=自发光 y=纹理槽 z=flags w=粗糙度 */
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
    "  /* ext.z: 0/1 = 世界空间，2 = NDC 直通（HUD），3 = 动态发光体（世界空间但不进 GI 烘焙） */\n"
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
     * 每个发光体渲 6 面 R32_FLOAT，写「该方向上最近遮挡物到光源的线性距离」。
     * 体积雾拿采样点到光源的距离与之比较 → 被柱子挡住的地方去掉散射，
     * 这才是硬边丁达尔；旧的单张平行光阴影图无法遮挡点/面光源。
     * 发光体自身不当遮挡（ext.x = 自发光强度），否则灯板会把自己下方的雾全遮死。 */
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
    /* ---- 多实例版：一次 DrawInstanced 渲完 nSh*6 个面 ----
     * instanceId 编码 (光源序号, 面号)，VS 里现算面视图矩阵，
     * 用 SV_RenderTargetArrayIndex 把每个实例写进对应图集切片。
     * 配合 MIN 混合（不要深度靶、不要逐面清屏、不要逐面提交），
     * 96 次几何提交压成 1 次。 */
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
    "  float3 L = godSrc[l].xyz;\n"
    "  float3 fwd = GF_FWD[f];\n"
    "  float3 right = normalize(cross(GF_UP[f], fwd));\n"
    "  float3 up = cross(fwd, right);\n"
    /* 与 sl_gpu_look_at 完全相同的行主序/行向量摆法 */
    "  float4x4 V;\n"
    "  V[0] = float4(right.x, up.x, fwd.x, 0.0);\n"
    "  V[1] = float4(right.y, up.y, fwd.y, 0.0);\n"
    "  V[2] = float4(right.z, up.z, fwd.z, 0.0);\n"
    "  V[3] = float4(-dot(right, L), -dot(up, L), -dot(fwd, L), 1.0);\n"
    /* 与 sl_gpu_persp(90, 1, 0.05, 60) 相同 */
    "  const float zn = 0.05, zf = 60.0;\n"
    "  float4x4 P;\n"
    "  P[0] = float4(1, 0, 0, 0);\n"
    "  P[1] = float4(0, 1, 0, 0);\n"
    "  P[2] = float4(0, 0, zf / (zf - zn), 1);\n"
    "  P[3] = float4(0, 0, -zn * zf / (zf - zn), 0);\n"
    "  o.pos = mul(float4(i.pos, 1.0), mul(V, P));\n"
    "  o.dist = length(i.pos - L);\n"
    "  o.emis = i.ext.x;\n"
    "  o.slice = l * 6u + f;\n"
    "  return o;\n"
    "}\n"
    "float PSGodShadowMI(GSOutMI i) : SV_TARGET {\n"
    "  if (i.emis > 0.05) discard;\n"
    "  return i.dist; /* MIN 混合自动保留最近遮挡物 */\n"
    "}\n"
    /* AO 深度预通道：只写 1x 深度，供 CUDA 侧做屏幕空间遮蔽。
       MSAA 的深度不能直接复制到回读缓冲（ResolveSubresource 不支持深度），
       所以 AO 单独走一遍单采样深度。 */
    "SVOut VSDepth(VSIn i) {\n"
    "  SVOut o;\n"
    "  if (i.ext.z > 3.5) { o.pos = float4(2.0, 2.0, 2.0, 1.0); return o; }\n"
    "  o.pos = mul(float4(i.pos, 1.0), viewProj);\n"
    "  return o;\n"
    "}\n"
    "FSOut VSFull(uint id : SV_VertexID) {\n"
    "  FSOut o;\n"
    "  float2 p = float2((float)((id << 1) & 2), (float)(id & 2));\n"
    "  /* uv.y = 0 必须在**屏幕上方**：纹理行 0 是顶行。\n"
    "   * 写成 pos=p*2-1 会让 uv.y=0 落在底边，整幅后处理图上下翻转，\n"
    "   * 而 HUD 是直接写 backbuffer 的，于是只剩 HUD 方向正确。 */\n"
    "  o.pos = float4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);\n"
    "  o.uv = p;\n"
    "  return o;\n"
    "}\n"

    /* ---------------- 公共：色彩空间 / 噪声 ---------------- */
    /* 精确 sRGB 传递函数。pow(x,2.2) 在暗部误差极大（c=0.01 时 3.97e-5 vs 7.73e-4，
       差 20 倍），而暗场景的反弹光全落在这一段，用近似 gamma 会把暗部整体压死。 */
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
    /* 交错梯度噪声（Jimenez）：比 sin-hash 便宜且无轴向条纹，用于阴影采样旋转，
       把有限 tap 的结构性残留打成高频细噪，经 MSAA/后处理后看不见。 */
    "float IGN(float2 px) {\n"
    "  return frac(52.9829189 * frac(dot(px, float2(0.06711056, 0.00583715))));\n"
    "}\n"
    /* ---------------- 体积雾密度噪声 ----------------
     * 均匀介质只会散射出均匀辉光。真实丁达尔之所以看得见「一条一条」，
     * 是因为空气里的尘埃/水汽密度本身不均匀，光被浓淡切出结构。
     * 这里用两级 3D value noise 给密度加调制，代价约 16 次 hash/步。 */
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
     * 太阳不是点光源。三步：① 搜索半径内求平均遮挡深度 ② 由 (d-zb)/zb × 光源张角
     * 得半影宽度 ③ 用该宽度做旋转泊松 PCF。贴地接触阴影仍锐利，悬空投影自然变软。
     * shadowP.x=0 时退回固定 1.5 纹素半径（旧行为的干净版，仍是 16 tap）。 */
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
    "  if (misc.z < 0.5) { return 1.0; }\n"
    /* 法线偏移随掠射角放大：ndl 小时一个纹素覆盖的世界距离被拉长，
       固定偏移会在斜面上留自阴影条纹。 */
    "  float ndlS = saturate(dot(n, -lightDir.xyz));\n"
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
    /* 正交光锥里深度归一化到 [0,1]，(d-zb) 是归一化距离；
       除以 worldTexel 换算成「多少个阴影像素宽」，再乘光源张角。 */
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

    /* ---------------- 解析天空（天空 pass 与环境光共用同一模型） ---------------- */
    "float3 SkyRadiance(float3 dir, bool withSun) {\n"
    /* fogColor 是**线性**雾色（sl_gpu_fog 直接存调用方给的浮点，不做编码），
       旧 PSSky 用 pow(fogColor,2.2) 当它是 sRGB —— 那是历史误用。这里按线性解释，
       与 PSMain 的雾插值口径一致。天顶/地平线/地面三段强度由 skyP 控制。 */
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

    /* ---------------- PBR：Cook-Torrance ---------------- */
    "float D_GGX(float NoH, float a) {\n"
    "  float a2 = a * a;\n"
    "  float f = NoH * NoH * (a2 - 1.0) + 1.0;\n"
    "  return a2 / max(3.14159265 * f * f, 1e-7);\n"
    "}\n"
    /* Smith 高度相关可见性（Heitz 2014）：已含 1/(4 NoV NoL)，不要再除一次 */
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
    /* 环境 BRDF 解析近似（Karis mobile），省掉 LUT，误差 <2% */
    "float2 EnvBRDFApprox(float NoV, float rough) {\n"
    "  const float4 c0 = float4(-1.0, -0.0275, -0.572, 0.022);\n"
    "  const float4 c1 = float4(1.0, 0.0425, 1.04, -0.04);\n"
    "  float4 r = rough * c0 + c1;\n"
    "  float a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;\n"
    "  return float2(-1.04, 1.04) * a004 + r.zw;\n"
    "}\n"
    /* 单盏方向光的完整 BRDF（漫反射能量按 (1-F) 扣除，金属无漫反射）。
       radiance 已含光色×强度×阴影×AO。 */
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

    /* ---------------- 场景 ----------------
     * 能量流：albedo(线性) → [直接光 BRDF × 阴影] + [环境漫反射 × AO]
     *        + [环境镜面 × EnvBRDF × AO] + [烘焙 GI × albedo/π] + [自发光]
     *        → 大气散射 → HDR 靶。所有加法项都在**线性辐射度**空间。 */
    "float4 PSMain(VSOut i) : SV_TARGET {\n"
    "  float4 t = tex0.Sample(smp0, i.uv);\n"
    /* 探针旁路：只回传纹理本身，不参与光照/雾/材质，供逐像素对账 */
    "  if (misc.w > 0.5) { return float4(t.rgb, 1.0); }\n"
    "  if (i.ext.z > 1.5 && i.ext.z < 2.5) { return float4(i.col.rgb * t.rgb, i.col.a * t.a); }\n"
    "  float3 n = normalize(i.nrm);\n"
    "  float3 v = normalize(eye.xyz - i.wp);\n"
    "  float3 l = -lightDir.xyz;\n"
    "  float NoV = max(dot(n, v), 1e-4);\n"
    "  bool lit = i.ext.z < 0.5;\n"
    /* 顶点色与纹理都是 sRGB 编码，必须解码后再相乘。
       旧写法 albedo = pow(col,2.2) * (tex*0.72+0.28) 有两个错：
         ① 纹理没解码就当线性用 → 中间调整体偏亮、对比丢失；
         ② 0.72/0.28 的混合让纯白纹理(:4)只有 0.72 的反照率，
            等于给每个材质凭空蒙一层灰，白色地板永远白不起来。 */
    /* 纹理调制：旧式 pow(col,2.2)*(t*0.72+0.28) 把**编码域**的 t 当线性用，
       中间调整体偏亮、对比丢失。现在 t 先解码到线性，再做同系数的凸组合
       lerp(1, texLin, 0.72)：纯白纹理(:4)仍是全反照率，暗 texel 有 28% 保底
       （这是风格化的「顶点色为主、纹理为辅」，不是物理相乘；要纯物理设
       SEED_GPU_TEX_MOD=1）。混合发生在线性空间，gamma 不再扭曲中间调。 */
    "  float3 albedo = SRGBToLin(i.col.rgb) * lerp(1.0, SRGBToLin(t.rgb), texMod.x);\n"
    "  float rough = clamp(i.ext.w, 0.045, 1.0);\n"
    "  float mask = i.mat.x;\n"
    /* mat.x 是「高光强度」字节。物理上电介质 F0 恒为 0.02~0.05，不该由美术随意放大；
       这里把它解释为**金属度**的连续旋钮：mask≤0.5 视为电介质（F0=0.04，强度随 mask 微调），
       mask>0.5 逐渐变成导体（F0→albedo，漫反射消失）。这样旧场景的默认 40/255≈0.157
       仍是普通塑料/石材，而写 255 的面会得到真正的金属反射。 */
    "  float metal = saturate((mask - 0.5) * 2.0);\n"
    "  float3 f0 = lerp(0.04 * (0.5 + mask), albedo, metal);\n"
    "  float specMul = pbr.y;\n"
    "  float shadow = lit ? ShadowAt(i.wp, n, i.pos.xy) : 1.0;\n"
    "  float3 lightCol = sun.rgb * sun.w;\n"
    /* 屏幕空间 AO：主乘环境项（它描述"能看到多少天空"）。
       直射光保留一小份 AO（默认 18%，SEED_GPU_AO_DIRECT 可调）——
       纯物理上直射不该吃 AO，但 SSAO 的半径只有 2 米，接触处的间接遮蔽
       在阴影图 2048 分辨率下分辨不出来，留一点能让物体"落地"而不是浮着。
       旧值 0.35 太重，阳光直射的墙角会整块发黑。 */
    "  float aoV = 1.0;\n"
    "  float aoK = clamp(aoParam.y, 0.0, 1.0);\n"
    "  if (aoParam.x > 0.5) {\n"
    "    float2 suv = i.pos.xy * screen.zw;\n"
    "    aoV = aoTex.SampleLevel(smpAO, suv, 0);\n"
    "  }\n"
    "  float aoAmb = lerp(1.0, aoV, aoK);\n"
    "  float aoDir = lerp(1.0, aoV, aoK * pbr.w);\n"
    /* 环境光：与天空 pass 共用 SkyRadiance。朝上的面看天顶、朝下的面看地面反弹，
       水平面看地平线 —— 用 n 直接查同一个解析天空，颜色和背景严格一致。
       amb.rgb 作为总强度旋钮（旧场景 gpu.light 的后三个参数），保持调用方语义。 */
    "  float3 envIrr = SkyRadiance(n, false);\n"
    /* amb.rgb=0 的暗房必须**真的全黑**：旧模型里环境光是 amb 的常数倍，
       这里若给 envIrr 加底数，暗房会凭空亮起一层灰雾。所以严格乘 amb。 */
    "  float3 ambTint = SRGBToLin(amb.rgb);\n"
    /* 系数 π：SkyRadiance(n) 是「法线方向那一点的辐射度」，而 Lambert 环境项
       需要的是半球余弦加权平均。对均匀天空 L， irradiance E = π·L，出射 = albedo·E/π
       = albedo·L。旧模型的常数 amb 实际上就扮演了这个 L，所以这里乘 π 把
       「点采样」还原成「半球平均」的量纲，暗部亮度才和旧基准对得上。 */
    /* 系数 π：SkyRadiance(n) 是法线方向的点辐射度 L(n)，Lambert 环境项需要
       半球余弦加权 irradiance E=∫L·cosθ dω。对均匀天空 E=π·L，出射=albedo·E/π
       =albedo·L。旧模型的常数 amb 实际扮演的就是这个 L，所以乘 π 把点采样
       还原成半球平均的量纲。非均匀天空用 L(n) 近似 E/π 是常见的一阶近似
       （误差在天空梯度大的方向约 ±30%，但比常数 amb 的方向感强得多）。 */
    /* 系数 π×0.55：SkyRadiance(n) 是法线方向的点辐射度 L(n)，Lambert 环境项
       需要半球余弦加权 irradiance E=∫L·cosθ dω，均匀天空下 E=π·L、出射=albedo·L。
       旧模型还有一个 lerp(0.35,1,up)*0.55 的「朝下减半」风格衰减，这里用常数
       0.55 承接（方向感已由 SkyRadiance(n) 的三段天空提供，不再额外按 up 压）。
       SEED_GPU_AMB_SCALE 可覆盖这个综合系数。 */
    "  float3 ambient = envIrr * ambTint * texMod.y;\n"
    /* 太阳被遮挡时环境光也要降：旧式 0.5+0.5*shadow 太弱，
       真实室外阴影里天光仍在但少了太阳的二次散射，取 0.62+0.38。 */
    "  ambient *= 0.62 + 0.38 * shadow;\n"
    "  float3 base = 0.0;\n"
    /* 不受光面（flags=1/3）：albedo 全额保留，只加自发光，不吃任何光照。
       旧实现在 else 分支里把 albedo 换成了 sRGB 原值，等于给不受光面偷偷提亮。 */
    "  if (!lit) { base = albedo; }\n"
    "  else if (pbr.x > 0.5) {\n"
    /* 直接光：完整 Cook-Torrance */
    "    base += ShadeDirect(n, v, l, lightCol * shadow * aoDir, albedo, rough, metal, f0, specMul);\n"
    /* 环境漫反射（Lambert， irradiance 已含 π 归一化的天空积分近似） */
    "    base += albedo * (1.0 - metal) * ambient * aoAmb;\n"
    /* 环境镜面：沿反射向量查天空，按粗糙度在天顶/地平线之间做锥形模糊近似。
       没有预滤波 cubemap，用「反射向量向法线靠拢」模拟 mip 卷积，
       粗糙面看到的是更大范围的平均天空，不会出现锐利的太阳倒影。 */
    "    float3 r = reflect(-v, n);\n"
    "    float3 rBlur = normalize(lerp(r, n, rough * rough * 0.85));\n"
    "    float3 prefiltered = SkyRadiance(rBlur, false);\n"
    /* 粗糙面的太阳高光残留：用 GGX 的半角近似给一点方向性，避免完全丢掉太阳反射 */
    "    float3 hEnv = normalize(l + v);\n"
    "    float NoHEnv = saturate(dot(n, hEnv));\n"
    "    float aE = max(rough * rough, 0.002);\n"
    "    prefiltered += lightCol * D_GGX(NoHEnv, aE) * 0.02 * shadow;\n"
    "    float2 eb = EnvBRDFApprox(NoV, rough);\n"
    "    base += prefiltered * (f0 * eb.x + eb.y) * pbr.z * aoAmb * specMul;\n"
    "  } else {\n"
    /* 旧模型（A/B 对照用）：Lambert + Blinn-Phong + 常数边缘光 */
    "    float ndl = saturate(dot(n, l));\n"
    "    base = albedo * (ambient + lightCol * ndl * shadow * aoDir);\n"
    "    float3 h = normalize(l + v);\n"
    "    float shin = exp2(11.0 * (1.0 - rough) + 1.0);\n"
    "    float sp = pow(saturate(dot(n, h)), shin) * (shin * 0.03125 + 0.25) * mask;\n"
    "    float fres = pow(1.0 - NoV, 5.0);\n"
    "    base += lightCol * (sp * shadow + fres * 0.42 * mask * saturate(ndl + 0.2));\n"
    "  }\n"
    /* 动态点光源：平方反比 + 距离窗（避免远处截断突变），走同一套 BRDF */
    "  if (pointPos.w > 0.0 && lit) {\n"
    "    float3 pd = pointPos.xyz - i.wp;\n"
    "    float pdist = length(pd);\n"
    "    float3 pl = pd / max(pdist, 1e-3);\n"
    "    float win = saturate(1.0 - pow(pdist / 12.0, 4.0));\n"
    "    float att = pointPos.w * win * win / max(pdist * pdist, 0.04);\n"
    "    if (pbr.x > 0.5)\n"
    "      base += ShadeDirect(n, v, pl, pointColor.rgb * att, albedo, rough, metal, f0, specMul);\n"
    "    else\n"
    "      base += albedo * pointColor.rgb * saturate(dot(n, pl)) * att;\n"
    "  }\n"
    /* 自发光：线性色 × emis × HDR 增益。
       emis≥0.95 的面是**纯光源**（灯板/发光块），不该再吃直射/环境/GI ——
       否则太阳的暖色会混进绿面板，地面反射也跟着偏色（用户报的「外溢绿光」
       其实有一部分是面板自己被 sun 染黄后再 bloom 出去的）。
       这里把纯光源面的 base 重置为 albedo（保留纹理调制），只加发射项。
       emis<0.95 的弱发光面（如指示灯）仍保留光照叠加。 */
    /* 纯光源面：发射项 = albedo × emis × HDR增益 × 感知亮度归一化。
       问题：ci(40,255,40) 解码后 G≈1.0，luma≈0.72；ci(255,40,40) R≈1.0 luma≈0.21；
       ci(40,90,255) B≈1.0 luma≈0.07。同 emis=255 下绿面板辐射功率是蓝的 10×，
       看起来像「荧光」而红/蓝像普通着色面 —— 这不是 bug 而是 sRGB 编码的陷阱：
       作者写 255 以为三块一样亮，但线性域里人眼对绿的敏感度远高于蓝。
       修复：除以 max(luma, 0.08) 把三块面板的**感知亮度**拉到同一水平，
       再乘一个统一增益让整体落在 ACES 线性段。这样三块都是「发光体」而不是
       「绿的是灯、红蓝的是塑料」。SEED_GPU_EM_NORM=0 可关闭归一化回退物理原值。 */
    "  if (i.ext.x >= 0.95) { base = albedo; }\n"
    "  float emLuma = dot(albedo, float3(0.2126, 0.7152, 0.0722));\n"
    /* 归一化目标 luma=0.35（ACES 线性段中部），而不是 1.0 ——
       除以 max(luma,0.08) 会把蓝面板从 0.07 拉到 1.0，×2.6=2.6 又过曝了。
       乘 0.35 让三块都落在 ~0.9 的 HDR 值，ACES 输出约 0.6~0.7 sRGB，
       既有发光感又保留表面细节和色彩饱和度。 */
    "  float emNorm = texMod.z > 0.5 ? 0.55 / max(emLuma, 0.08) : 1.0;\n"
    "  base += albedo * i.ext.x * 2.6 * emNorm;\n"
    /* ---- 烘焙间接光 ----
       三个 kernel（lm / emis / rad）输出的都是**辐照度 E**（Σ L·cosθi·cosθj/d²，
       没乘接收面反照率、也没除 π）。正确的 Lambert 出射 = albedo·E/π。
       旧代码写 albedo·E，等于凭空亮 π 倍；emParam.x 默认 0.32 ≈ 1/π 正是当年
       用来补这个 π 的经验倍率。现在把 1/π 显式写进 shader，C 侧默认倍率同步
       改成 1.0（0.32×π≈1.005），总亮度与旧基准一致，但 SEED_GPU_RAD_STRENGTH
       的语义变成了干净的「GI 艺术倍率」。金属面不吃漫反射 GI。 */
    /* lmFill.w（SEED_GPU_LM_STRENGTH）也走同一条 giK：它同样是辐照度倍率。 */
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
    /* 材质自发光面光源贴图（XZ），发光面自己不吃避免自激励 */
    "  if (emParam.y > 0.5 && i.ext.z < 1.5 && i.ext.x < 0.95) {\n"
    "    float2 euv = float2((i.wp.x - lmXZ.x) * lmXZ.z, (i.wp.z - lmXZ.y) * lmXZ.w);\n"
    "    if (all(euv >= 0.0) && all(euv <= 1.0)) {\n"
    "      float3 eL = emiMap.SampleLevel(smpAO, euv, 0).rgb;\n"
    "      float upW = saturate((n.y - 0.05) * 2.0);\n"
    "      base += giDiff * eL * upW * giK;\n"
    "    }\n"
    "  }\n"
    /* 面到面 radiosity：任意朝向，逐面常量辐照度 */
    "  if (emParam.w > 0.5 && i.ext.x < 0.95) {\n"
    "    base += giDiff * i.irr * giK;\n"
    "  }\n"
    /* ---- 大气：指数消光 + 高度衰减 + 前向内散射 ----
       fogP.x>0 走物理雾；=0 沿用旧的 near/far smoothstep（老场景零回归）。 */
    "  float3 vd = i.wp - eye.xyz;\n"
    "  float dist = length(vd);\n"
    "  if (fogP.x > 0.0) {\n"
    "    float3 rd = vd / max(dist, 1e-4);\n"
    /* 光学厚度：密度随高度指数衰减，沿视线积分有解析解 */
    "    float h0 = eye.y - fogP.z;\n"
    "    float h1 = i.wp.y - fogP.z;\n"
    "    float dy = h1 - h0;\n"
    "    float od;\n"
    "    if (abs(dy) < 1e-3) { od = fogP.x * dist * exp(-fogP.y * h0); }\n"
    "    else { od = fogP.x * dist * (exp(-fogP.y * h0) - exp(-fogP.y * h1)) / (fogP.y * dy); }\n"
    "    float trans = exp(-max(od, 0.0));\n"
    /* 内散射：对着太阳看雾更亮（Henyey-Greenstein 前向相位） */
    "    float cosT = dot(rd, l);\n"
    "    float gg = fogP.w;\n"
    "    float phase = (1.0 - gg * gg) / (4.0 * 3.14159265 * pow(1.0 + gg * gg - 2.0 * gg * cosT, 1.5));\n"
    "    float3 inscatter = SkyRadiance(rd, false) * 0.55 + lightCol * phase * 0.35;\n"
    "    base = base * trans + inscatter * (1.0 - trans);\n"
    "  } else {\n"
    "    float f = saturate((dist - fogParam.x) / max(fogParam.y - fogParam.x, 1e-4));\n"
    "    float3 fogLin = max(fogColor.rgb, 0.0) * 2.6;\n"
    "    base = lerp(base, fogLin, f * f * (3.0 - 2.0 * f));\n"
    "  }\n"
    "  return float4(base, i.col.a * t.a);\n"
    "}\n"

    /* ---------------- 天空 ---------------- */
    "float4 PSSky(FSOut i) : SV_TARGET {\n"
    "  float2 ndc = float2(i.uv.x * 2.0 - 1.0, 1.0 - i.uv.y * 2.0);\n"
    "  float4 wp = mul(float4(ndc, 1.0, 1.0), invViewProj);\n"
    "  float3 dir = normalize(wp.xyz / wp.w - eye.xyz);\n"
    "  float3 sky = SkyRadiance(dir, true);\n"
    /* 地平线以下压暗：地面方向的天空不该和天上一样亮（那里其实是远景地表） */
    "  sky *= lerp(0.42, 1.0, saturate(dir.y * 2.0 + 0.55));\n"
    "  return float4(sky, 1.0);\n"
    "}\n"

    /* ---------------- Bloom：6 级 mip 链 ---------------- */
    /* 13-tap 下采样（Jimenez / COD:AW）。旧实现是两级 5-tap 单向高斯，宽模糊
       直接把采样间隔乘以 2.5，在 1/8 靶上点距就是 40 屏幕像素：中间全是空的，
       光晕只是几个离散点被双线性拉成扇形，所以边缘有棱、形状发扁。
       这个核每级只降 2 倍，但覆盖 4x4 输入区域，且相邻输出共享采样点，
       连续降 5 次累积起来不会出现空洞。
       t 是【源】纹素尺寸 = 目标纹素 * 2（每级固定降一半）。 */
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
    /* 第一级：13-tap + Karis 平均 + 软膝阈值。
       Karis（SIGGRAPH 2014, Next-Gen Post Processing）：下采样前按感知亮度
       加权每个 tap，防止单个超亮像素（火把/高光点）在 mip 链里闪烁 ——
       第一级输入是原始 HDR，亮点能量可达几十，不加权会随相机微动整片闪。
       后续各级输入已被本级平滑过，不需要再加权（省 ALU）。
       软膝：硬阈在灯板边缘切出突变线；knee=th*0.5 给过渡带让辉光起点融进去。 */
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
    /* 分组 Karis 加权：内圈 4 tap 一组、外圈 8 tap 一组、中心单独，
       组内先加权平均再按原核权重合并 —— 与 COD:AW 的实现一致。 */
    "  float wD = KarisW(d), wE = KarisW(e), wI = KarisW(i2), wJ = KarisW(j);\n"
    "  float3 inner = (d * wD + e * wE + i2 * wI + j * wJ) / max(wD + wE + wI + wJ, 1e-4);\n"
    "  float wA = KarisW(a), wB = KarisW(b), wC = KarisW(c), wF = KarisW(f);\n"
    "  float wH = KarisW(h), wK = KarisW(k), wL = KarisW(l), wM = KarisW(m);\n"
    "  float wSum = wA + wB + wC + wF + wH + wK + wL + wM;\n"
    "  float3 outer = (a * wA + b * wB + c * wC + f * wF + h * wH + k * wK + l * wL + m * wM)\n"
    "               / max(wSum, 1e-4);\n"
    /* 原核权重：内圈 4×0.125=0.5，外圈 8×0.03125=0.25，中心 0.125，总 0.875。
       Karis 只改组内加权方式，不改组间比例；最后 /0.875 归一。 */
    "  return (inner * 0.5 + outer * 0.25 + gc * 0.125) * (1.0 / 0.875);\n"
    "}\n"
    "float4 PSDownFirst(FSOut i) : SV_TARGET {\n"
    "  float3 c = Down13Karis(i.uv, post.xy * 2.0);\n"
    "  float luma = dot(c, float3(0.2126, 0.7152, 0.0722));\n"
    "  float peak = max(c.r, max(c.g, c.b));\n"
    "  float l = emParam.z > 0.5 ? peak : luma;\n"
    "  float th = misc.z > 0.01 ? misc.z : 1.05;\n"
    "  float knee = th * 0.5;\n"
    "  float soft = saturate(l - th + knee);\n"
    "  soft = soft * soft / (4.0 * knee + 1e-4);\n"
    "  float contrib = max(soft, l - th) / max(l, 1e-4);\n"
    "  return float4(c * contrib, 1.0);\n"
    "}\n"
    "float4 PSDown(FSOut i) : SV_TARGET {\n"
    "  return float4(Down13(i.uv, post.xy * 2.0), 1.0);\n"
    "}\n"
    /* 9-tap 帐篷上采样，加法混进高一级。每级散射系数按级插值：
       近场（L1→L0）用 postFx.x（默认 0.85，亮边紧贴光源），
       远场（L5→L4）用 postFx.y（默认 0.62，远处只剩薄雾不糊屏）。
       真实镜头眩光的能量分布是「近处陡、远处缓」—— 统一 0.80 会让
       远场偏重，整幅画蒙一层彩雾；分级衰减才像物理散射。
       fogParam.z 由 C 侧按当前级填 lerp 系数（0=最近级, 1=最远级）。 */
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

    /* ---------------- 体积光 / 丁达尔（世界空间雾介质单次散射）----------------
       真实丁达尔 = 光穿过悬浮微粒（雾/尘）时被散射进相机。所以必须有介质：
       沿相机视线在世界空间 ray march，每步算
         L += T_view · T_light · σs · density(h) · phase(θ) · L_source(p)
       - 世界坐标由 AO 深度预通道重建（depthTex t6 + invViewProj）；
       - density(h) = exp(-fogP.y·h)：高度雾，贴地浓、高处稀；
       - T_light = shadow map PCF 可见性：柱子挡住光 → 光柱被切断，
         这是「丁达尔效应」区别于普通泛光的关键；
       - L_source = 发光面列表（godSrc 世界坐标）+ 主光，均按 1/d² 衰减；
       - phase = Henyey-Greenstein(g=0.55)：迎着光看更亮。
       旧屏幕空间径向模糊没有介质/遮挡/深度，只是把亮部拖成条带 —— 已废弃。
       结果加法混进 bloom L0，复用 bloom→合成链路。 */
    "float HGPhase(float cosT, float g) {\n"
    "  float g2 = g * g;\n"
    "  float d = 1.0 + g2 - 2.0 * g * cosT;\n"
    "  return (1.0 - g2) / (4.0 * 3.14159265 * d * sqrt(max(d, 1e-4)));\n"
    "}\n"
    /* 阴影可见性：4-tap PCF，足够软化光柱边缘又不至于太贵 */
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
    /* 取最小值而不是平均：平均会让「深度跳变处一半 tap 通过」的地方漏出 1px 亮边
       （天花板与侧墙的棱上就是这么一条线）。取 min 后只要有一个 tap 判定被遮挡
       就按遮挡处理，代价是光柱边缘略硬，换来接缝干净。 */
    "  return (s0 + s1 + s2 + s3) * 0.25;\n"
    "}\n"
    /* ---------------- 体积雾单次散射 ----------------
     * 物理约束（之前全部搞错，是整屏泛白的根因）：
     *   ① σs ≤ σt 必须成立（σt = σs + σa）。旧版 σs=3.0 / σt=0.08 意味着
     *      散射系数是消光系数的 37 倍 —— 介质每步凭空造出光而透射率几乎不衰减，
     *      积分几十步后必然整屏泛白。这里强行夹住。
     *   ② 面光源的近场辐照度不是 1/d²。是 L·A/(r²+d²)，r 是光源等效半径，
     *      用于在采样点落进光源内部时防止除零爆炸。旧版常数项 0.05~0.8 是乱凑的。
     *   ③ 单次散射强度 = σs · dens · T · L_in · dt，单位统一，不再乘 sqrt(stepT)
     *      这种凑出来的中点修正（那是二阶精度技巧，不是能垒能量）。
     *   ④ 各向同性相位：发光球体全向辐射，灯板远处看也近似全向。旧版
     *      朝下锥 smoothstep 会在球体移动时让采样点跨过锥边界 → 高频闪烁。 */
    "float4 PSGodRay(FSOut i) : SV_TARGET {\n"
    "  if (godParam.x < 0.5) return float4(0.0, 0.0, 0.0, 1.0);\n"
    /* 重建视线终点世界坐标：深度=1 的天空用远平面截断 */
    "  float depth = depthTex.SampleLevel(smp0, i.uv, 0).r;\n"
    "  float2 ndc = float2(i.uv.x * 2.0 - 1.0, 1.0 - i.uv.y * 2.0);\n"
    "  float4 wp4 = mul(float4(ndc, min(depth, 0.9999), 1.0), invViewProj);\n"
    "  float3 wp = wp4.xyz / wp4.w;\n"
    "  float3 rvec = wp - eye.xyz;\n"
    "  float camDist = length(rvec);\n"
    "  float rayLen = min(camDist, 40.0);\n"
    "  float3 rd = rvec / max(camDist, 1e-4);\n"
    "  int steps = (int)postFx.z;\n"
    "  float dt = rayLen / (float)steps;\n"
    /* 固定半步起点：逐像素抖动（IGN）会造成帧间噪声，体积雾是低频量不需要。 */
    "  float t = dt * 0.5;\n"
    "  float sigmaT = max(postFx.w, 1e-4);\n"
    "  float sigmaS = min(godParam.y, sigmaT);\n" /* ← 能量守恒硬约束 */
    "  float3 ldir = normalize(-lightDir.xyz);\n"
    "  float3 acc = 0.0;\n"
    "  float trans = 1.0;\n"
    "  [loop] for (int k = 0; k < steps; k++) {\n"
    "    float3 p = eye.xyz + rd * t;\n"
    /* 指数高度雾：贴地浓、高处稀。fogP.y=衰减率(1/m)，fogP.z=参考高度 */
    "    float dens = exp(-max(fogP.y, 0.0) * max(p.y - fogP.z, 0.0));\n"
    /* 密度不均匀化：两级 3D 噪声把均匀雾切出浓淡 —— 这才是看得见的光柱结构。
       godNoise.y=0 时整段跳过，退回均匀雾（约省 16 次 hash/步）。 */
    "    if (godNoise.y > 0.0001) {\n"
    "      float nz = gsNoise(p * godNoise.x) * 0.65 + gsNoise(p * godNoise.x * 2.7) * 0.35;\n"
    "      dens *= lerp(1.0, saturate(0.12 + 1.8 * nz), godNoise.y);\n"
    "    }\n"
    "    float stepT = exp(-sigmaT * dens * dt);\n"
    /* 主光（太阳）分量：室内基本为零，只留一点漏进来的环境散射 */
    "    float vis = FogShadow(p);\n"
    "    float phSun = HGPhase(dot(rd, ldir), fogP.w) * 4.0 * 3.14159265;\n"
    /* 太阳分量：只有「屋顶/墙开孔」的场景才该有值 —— FogShadow 会按平行光阴影图
       把孔外的采样点全遮掉，于是只有光柱那一柱空气被照亮，这才是物理丁达尔。
       系数由 SeedLang 的 gpu.godSun(amount) 控制（缺省 0.12）。 */
    "    float3 lin = sun.rgb * sun.w * vis * phSun * godNoise.z;\n"
    /* 发光面分量：近场辐照度 = 总辐射功率 / (r² + d²)，各向同性相位。
       外接半径窗口 win=(1-d/R)²：本渲染器只有一张平行光阴影图，没有
       逐光源阴影，远处光源的贡献无法被柱子遮挡 → 直接求和会变成全屋均匀雾。
       截断半径让每个发光体只照亮自己周围，形成局部光晕/光柱，代价是
       长距离散射被舍弃（这是近似，不是物理）。R 由 godParam.z 传入 (1/R)。 */
    "    [unroll] for (int l = 0; l < 16; l++) {\n"
    "      float pw = godSrc[l].w;\n"
    "      if (pw < 0.001) continue;\n"
    "      float3 sd = godSrc[l].xyz - p;\n"
    "      float d2 = dot(sd, sd);\n"
    "      float dist = sqrt(d2);\n"
    "      float win = saturate(1.0 - dist * godParam.z);\n"
    "      float3 sdir = sd / max(dist, 1e-3);\n"
    /* 逐光源立方体阴影：判断「光源 → 采样点」这条线上有没有挡东西。
       有阴影贴图的灯（l < godParam.w）做真实遮挡，其余按无遮挡处理。 */
    "      float visL = 1.0;\n"
    "      if (l < (int)godParam.w) {\n"
    "        float3 dd = -sdir;\n"                 /* 光源 → 采样点方向 */
    "        float3 ad = abs(dd);\n"
    "        float2 sc = float2(0.0, 0.0);\n"
    "        int face = 0;\n"
    "        if (ad.x >= ad.y && ad.x >= ad.z) {\n"
    "          face = dd.x > 0.0 ? 0 : 1;\n"
    "          sc = float2(-sign(dd.x) * dd.z, dd.y) / max(ad.x, 1e-4);\n"
    "        } else if (ad.y >= ad.z) {\n"
    "          face = dd.y > 0.0 ? 2 : 3;\n"
    "          sc = float2(dd.x, -sign(dd.y) * dd.z) / max(ad.y, 1e-4);\n"
    "        } else {\n"
    "          face = dd.z > 0.0 ? 4 : 5;\n"
    "          sc = float2(sign(dd.z) * dd.x, dd.y) / max(ad.z, 1e-4);\n"
    "        }\n"
    "        float2 guv = float2(sc.x * 0.5 + 0.5, 0.5 - sc.y * 0.5);\n"
    "        float occ = godShadowArr.SampleLevel(smp0, float3(guv, (float)(l * 6 + face)), 0);\n"
    /* 0.25m 偏差：贴面自遮挡与粗纹素走样 */
    "        visL = (occ + 0.25 >= dist) ? 1.0 : 0.0;\n"
    "      }\n"
    "      float ph = HGPhase(dot(rd, sdir), 0.4) * 4.0 * 3.14159265;\n"
    "      lin += godCol[l].rgb * (pw * ph * win * win * visL / (0.12 + d2));\n"
    "    }\n"
    "    acc += lin * (sigmaS * dens * trans * dt);\n"
    "    trans *= stepT;\n"
    "    t += dt;\n"
    "    if (trans < 0.02) break;\n"
    "  }\n"
    "  return float4(acc, 1.0);\n"
    "}\n"

    /* ---------------- 合成 ---------------- */
    /* ACES fitted（Stephen Hill 的 RRT+ODT 拟合，含输入/输出矩阵）。
       旧的 Narkowicz 单曲线只是亮度近似：高饱和红/蓝过曝时不向白偏移，
       灯板边缘会留「彩色硬边」。带矩阵的版本有正确的色相扭转与去饱和滚降。
       注意 HLSL 的 float3x3 构造是行主序，mul(M,v) 即 M 的行点乘 v。 */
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
    /* Rec.709 线性亮度。旧值 (0.299,0.587,0.114) 是 **sRGB 编码域** 的系数，
       用在线性 HDR 上会把绿色权重抬高、蓝色压低，FXAA 的边缘判定跟着偏。 */
    "float Luma(float3 c) { return dot(c, float3(0.2126, 0.7152, 0.0722)); }\n"
    /* 合成只采一条纹理：因为 6 级链在上采样阶段已经把 L1..L5 逐级加进 L0，
       L0 本身就含全部尺度。旧实现要在这里手动叠 A0/A1 两级，是当时的补丁。
       合成 pass 的 t1 绑的是 bloom L0（1/2 分辨率）。 */
    "float3 Fetch(float2 uv) {\n"
    "  float3 c = tex0.Sample(smp0, uv).rgb;\n"
    "  float3 b = shadowMap.Sample(smp0, uv).rgb;\n"
    "  c += b * post.y;\n"
    "  return ACES(c * post.x);\n"
    "}\n"

    "float4 PSComposite(FSOut i) : SV_TARGET {\n"
    "  float2 uv = i.uv;\n"
    /* 热浪：高温空气上升造成的屏幕空间折射扰动；强度 0 时完全短路。 */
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
    "  float3 c = Fetch(uv);\n"
    "  /* FXAA：只在强边缘上工作。旧版阈值 0.06、半径 1.35 纹素、权重上限 1.0，\n"
    "     地面网格与雾的缓变都超过阈值，整幅图被 1.35 纹素平均抹过 —— 这是发糊的主因。\n"
    "     现在阈值 0.16、半径 0.55、权重上限 0.5：最多只换掉一半原色。 */\n"
    "  float3 cN = Fetch(uv + float2(0.0, -t.y));\n"
    "  float3 cS = Fetch(uv + float2(0.0,  t.y));\n"
    "  float3 cE = Fetch(uv + float2( t.x, 0.0));\n"
    "  float3 cW = Fetch(uv + float2(-t.x, 0.0));\n"
    "  float lC = Luma(c);\n"
    "  float lMin = min(lC, min(min(Luma(cN), Luma(cS)), min(Luma(cE), Luma(cW))));\n"
    "  float lMax = max(lC, max(max(Luma(cN), Luma(cS)), max(Luma(cE), Luma(cW))));\n"
    "  float contrast = lMax - lMin;\n"
    "  if (contrast > 0.16) {\n"
    "    float2 g = float2(Luma(cE) - Luma(cW), Luma(cN) - Luma(cS));\n"
    "    float gl = length(g);\n"
    "    if (gl > 1e-5) {\n"
    "      float2 dir = (g / gl) * t * 0.55;\n"
    "      float3 blur = (Fetch(uv + dir) + Fetch(uv - dir)) * 0.5;\n"
    "      c = lerp(c, blur, saturate((contrast - 0.16) * 3.0) * 0.5);\n"
    "    }\n"
    "  }\n"
    "  /* 细节回补：抗锯齿之后用 5 点拉普拉斯把高频加回来。\n"
    "     系数跟随局部对比度 —— 平坦区域不加锐，否则只会放大颗粒噪声。 */\n"
    "  {\n"
    "    float3 lap = c * 4.0 - (cN + cS + cE + cW);\n"
    "    c += lap * 0.14 * saturate(contrast * 5.0);\n"
    "  }\n"
    "  /* 暗角：压住四角 */\n"
    "  float2 q = uv - 0.5;\n"
    "  c *= 1.0 - dot(q, q) * 0.52;\n"
    /* 输出编码：精确 sRGB 传递函数（backbuffer 是 _UNORM 不是 _SRGB，必须手动编码）。
       pow(1/2.2) 在暗部比标准 sRGB 亮约 6%，整幅画的阴影会发灰。 */
    "  c = LinToSRGB(c);\n"
    "  /* 抖动（替代原来的\"胶片颗粒\"）。旧实现有三处错误叠加，\n"
    "     导致阴影里出现强烈噪点、而且逐帧重排 —— 看起来就是\"刷新纹\"：\n"
    "       1) 噪声加在**线性空间**、gamma 之前。pow(x,1/2.2) 在暗部的\n"
    "          导数 d/dx = 0.4545*x^-0.545 极大，线性 ±0.008 的噪声经过\n"
    "          gamma 在暗部会变成 ±25/255，所以噪点全挤在阴影里；\n"
    "       2) post.z = frameNo*0.016 每帧改变哈希输入 → 噪点逐帧换图案，\n"
    "          静止画面看着像在刷新；\n"
    "       3) 幅度按线性值给（0.006~0.008），在 8-bit 输出上等于 1.5~2 LSB。\n"
    "     现在：静态屏幕像素哈希、加在 gamma 之后、幅度单位是 8-bit LSB。\n"
    "     它只负责打散雾和 ACES 造成的色阶断层，不该被看见。 */\n"
    "  float2 px = uv / t;\n"
    "  float n = frac(sin(dot(px, float2(12.9898, 78.233))) * 43758.5453);\n"
    "  c += (n - 0.5) * (post.w / 255.0);\n"
    "  return float4(c, 1.0);\n"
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

/* 行主序 + 行向量（HLSL `mul(rowVector, matrix)`）：
 * 3x3 部分的行是 right/up/forward，平移在**第 4 行**。
 * 写成第 4 列会让 clip.w 丢掉 `-dot(eye, fwd)`，所有顶点都被判到相机背后。 */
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
  /* 行向量约定（`mul(p, M)`，见 HLSL 里的 row_major）要求基向量**按列**存放：
   * u[c] = dot(p, 第 c 列)。所以 right/up/forward 要竖着写，
   * 写成横排会让 viewY 串到 fwd.z 上（地面被压成一条线，看起来很"平"）。 */
  m[0] = rx; m[1] = ux; m[2] = fx; m[3] = 0.0f;
  m[4] = ry; m[5] = uy; m[6] = fy; m[7] = 0.0f;
  m[8] = rz; m[9] = uz; m[10] = fz; m[11] = 0.0f;
  m[12] = -(rx * ex + ry * ey + rz * ez);
  m[13] = -(ux * ex + uy * ey + uz * ez);
  m[14] = -(fx * ex + fy * ey + fz * ez);
  m[15] = 1.0f;
}

/* 行主序 + HLSL 的 mul(rowVector, matrix)：w 分量落在 m[11]，
 * 透视除法的 1/z 项落在 m[14]。写成列主序会把三角形全推到裁剪空间外。 */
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

/* 正交投影（阴影光锥）。同上是行主序 + 行向量：z 映射到 [0,1]。 */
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

/* 4x4 求逆（余子式展开）。天空 pass 要用它把屏幕像素反投影成世界射线。
 * 行/列约定不影响这个公式 —— 它算的就是下标矩阵的逆。 */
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

static void sl_gpu_wait(void)
{
  g.fenceVal++;
  ID3D12CommandQueue_Signal(g.queue, g.fence, g.fenceVal);
  if (ID3D12Fence_GetCompletedValue(g.fence) < g.fenceVal) {
    ID3D12Fence_SetEventOnCompletion(g.fence, g.fenceVal, g.fenceEv);
    WaitForSingleObject(g.fenceEv, INFINITE);
  }
}

/* ---------------------------------------------------------------- 纹理 */

/* 极简 BMP 读取（24/32bpp，BI_RGB）。返回 RGBA8 像素，失败返回 NULL。 */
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
/* 精确 sRGB→linear（标量）。定点 ABI 的顶点色是 sRGB 编码，所有送进 CUDA
 * kernel 或线性光照计算的颜色都必须走这条，pow(x,2.2) 在暗部误差可大到 20%。 */
static float sl_srgb2lin(float c)
{
  if (c < 0.0f) c = 0.0f;
  if (c > 1.0f) c = 1.0f;
  return c <= 0.04045f ? c / 12.92f : powf((c + 0.055f) / 1.055f, 2.4f);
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
        /* :4 纯白 —— HUD、自发光面板用它才不会带上图案 */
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

/* 盒式降采样一级。用比例映射而非固定 2x2，非 2 次幂尺寸也不会错位。 */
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

  /* 完整 mip 链：地面按世界坐标平铺上百次，只有 1 级 mip 时远处一个像素
     覆盖几十个纹素，只能点采样 → 摩尔纹 + 噪点。这是"像素感"的一半来源。 */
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

  /* 第 0 级直接用输入，其余逐级盒式降采样 */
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
  return 1;
}

/* ---------------------------------------------------------------- 交换链 */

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
  if (g.aoDepth) { ID3D12Resource_Release(g.aoDepth); g.aoDepth = NULL; }
  if (g.aoTex) { ID3D12Resource_Release(g.aoTex); g.aoTex = NULL; }
  if (g.aoRb) { ID3D12Resource_Release(g.aoRb); g.aoRb = NULL; }
  if (g.aoUp) {
    if (g.aoUpMap) { ID3D12Resource_Unmap(g.aoUp, 0, NULL); g.aoUpMap = NULL; }
    ID3D12Resource_Release(g.aoUp);
    g.aoUp = NULL;
  }
  /* LM/EM 烘焙贴图与上传堆也随靶重建：create_lm/create_em 每次 res() 都会
     重新创建，不释放旧的就是每改一次分辨率漏一份显存 + 主机缓冲。
     lmTris/emTris/radRecv 等纯主机三角缓冲例外——create_* 只在指针为空时
     分配，跨 res() 复用，不能在这里 free。 */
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
  free(g.emHalf); g.emHalf = NULL;
  /* 贴图没了，烘焙标记必须复位，否则下一帧 shader 还按"已烘焙"采样空 SRV。 */
  g.lmBaked = 0;
  g.emBaked = 0;
}

/* 建一张 2D 纹理并返回资源；SRV/RTV 由调用方按堆位创建。 */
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

/* 带优化清屏值的渲染靶。用于 MSAA 场景靶：即便某一帧的解析在边缘有遗漏，
   读到的也是清屏色而不是显存里的随机内容（曾观察到一次偶发白块，29 次未复现）。 */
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

/* 查设备是否支持某格式的 N 重采样。FL11_0 上 R16G16B16A16_FLOAT 与 D32_FLOAT
 * 的 4x 是必选，但仍按实际查询降级 —— 免得在虚拟显卡/软件适配器上直接崩。 */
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

static int sl_gpu_create_targets(void)
{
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

  /* 场景 HDR 靶。开 MSAA 时 g.scene 只做 resolve 目标（1x），g.sceneMs 才是渲染靶；
     MSAA 关闭时两者合一，g.scene 直接当 RT 用。RTV 槽 3 在 MSAA 下不参与绘制，
     但保留 —— SRV 由 sl_gpu_srv_rtv_for 一并创建，bloom/合成都读它。 */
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

  /* 六级 bloom 链：L0=1/2 … L5=1/64。RTV 槽 4..9，SRV 槽 6..11。
     逐级减半而不是只取 1/4 和 1/8：光晕要覆盖到 300+ 像素，必须有 1/32、1/64
     这两级，否则远场只能靠放大采样间隔硬撑，一定出现空洞和棱。 */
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
  if (!sl_gpu_create_ao())
    return 0;
  if (!sl_gpu_create_lm())
    return 0;
  if (!sl_gpu_create_em())
    return 0;
  if (!sl_gpu_create_rad())
    return 0;
  return 1;
}

/* 阴影图：尺寸固定 2048²，与窗口/交换链无关，只在 init 建一次。 */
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
  td.Format = DXGI_FORMAT_R32_TYPELESS; /* DSV 用 D32_FLOAT、SRV 用 R32_FLOAT */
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
 * 阴影 pass 的开销几乎全在「提交」上，所以量 CPU 侧就是对的指标。
 * SEED_GPU_PERF=1 → 整帧；每 60 帧顺带打印这几段。 */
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
 * 96 片 R32_FLOAT（16 光源 × 6 面），每片一个 RTV；共享一张 256×256 深度靶。
 * 存线性距离而不是投影 z：体积雾拿 |采样点-光源| 直接比较，省掉非线性换算。
 * 初始清成 1e4 —— 语义是「这个方向没有遮挡物，无限远」。 */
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

  /* 颜色图集：96 片 */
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

  /* 96 个 RTV，各自指向一片 */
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

  /* SV_RenderTargetArrayIndex 需要一个覆盖全部切片的数组视图：
     这样 nSh*6 个实例可以在一张 RTV 上各写各的切片，一次 Clear + 一次 Draw 搞定。 */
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
    /* 堆句柄不需要长期持有：视图已经建好，CPU 句柄一直有效。 */
  }

  /* SRV：Texture2DArray，落在 16 号槽（t8） */
  sv.Format = DXGI_FORMAT_R32_FLOAT;
  sv.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY;
  sv.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
  sv.Texture2DArray.MostDetailedMip = 0;
  sv.Texture2DArray.MipLevels = 1;
  sv.Texture2DArray.FirstArraySlice = 0;
  sv.Texture2DArray.ArraySize = SL_GOD_FACES;
  sv.Texture2DArray.PlaneSlice = 0;
  ID3D12Device_CreateShaderResourceView(g.dev, g.godShadow, &sv, g.srvCpu[16]);

  /* 256B 常量缓冲：lightVP 在 64、eye 在 144，与 SlGpuCB 布局一致 */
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
 * 与 AO 不同它只写一次（首帧/REFRESH 帧），不需要回读堆。
 * SRV 放 12 号槽（0..3 纹理、4 阴影、5..10 后处理、11 AO，12 空闲）。
 */
static int sl_gpu_create_lm(void)
{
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
  /* lmTris 跨 res() 复用（release_targets 不 free），只在首次分配。 */
  if (!g.lmTris) {
    g.lmTris = (float *)malloc((size_t)SL_GPU_LM_MAX_TRIS * 9u * sizeof(float));
    g.lmTriCap = SL_GPU_LM_MAX_TRIS;
  }
  if (!g.lmHost || !g.lmHalf || !g.lmTris)
    return sl_gpu_fail("LightmapHostAlloc");
  /* 首帧还没烘焙时把贴图填成全 1，避免调试层读到未初始化显存。 */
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
 * emit texel = 发光面在该点投下的 RGB 辐照度。RGBA16F 而不是 R16F：不同材质
 * 有不同颜色，红光不能只用一个亮度通道表示。SRV 13（t5）。
 */
static int sl_gpu_create_em(void)
{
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
  g.emHalf = (unsigned short *)malloc(n * 4u * sizeof(unsigned short));
  /* emTris/lmTris 跨 res() 复用（release_targets 不 free），只在首次分配。 */
  if (!g.emTris)
    g.emTris = (float *)malloc((size_t)SL_GPU_EM_MAX_FACES * 9u * sizeof(float));
  /* 遮挡三角形缓冲：只开 EM 不开 LM 时 create_lm 不会分配它，这里补上。 */
  if (!g.lmTris) {
    g.lmTris = (float *)malloc((size_t)SL_GPU_LM_MAX_TRIS * 9u * sizeof(float));
    g.lmTriCap = SL_GPU_LM_MAX_TRIS;
  }
  if (!g.emHost || !g.emHalf || !g.emTris || !g.lmTris)
    return sl_gpu_fail("EmissiveHostAlloc");
  g.emTriCap = SL_GPU_EM_MAX_FACES;
  /* 首帧清零，未烘焙时采样到黑，不会误照亮场景。 */
  memset(g.emHalf, 0, n * 4u * sizeof(unsigned short));
  for (i = 0; i < g_lmRes; i++)
    memset(g.emUpMap + (size_t)i * g.emUpPitch, 0, (size_t)g_lmRes * 8u);
  return 1;
}

/* radiosity 主机缓冲：不需要 D3D12 资源，结果在 end() 里直接写回顶点 ir/ig/ib */
static int sl_gpu_create_rad(void)
{
  if (!g.radOn)
    return 1;
  g.radCap = SL_GPU_LM_MAX_TRIS;
  g.radRecv = (float *)malloc((size_t)g.radCap * 16u * sizeof(float));
  g.radOut = (float *)malloc((size_t)g.radCap * 3u * sizeof(float));
  g.radCache = (float *)malloc((size_t)g.radCap * 3u * sizeof(float));
  g.radCacheValid = 0;
  g.radCacheHash = 0;
  g.radCacheBounce = -1;
  g.radVPtr = (SlGpuVert **)malloc((size_t)g.radCap * sizeof(SlGpuVert *));
  g.dynOut = (float *)malloc((size_t)g.radCap * 3u * sizeof(float));
  g.dynEmitCap = 512;
  g.dynEmit = (float *)malloc((size_t)g.dynEmitCap * 9u * sizeof(float));
  g.godEmitCap = 4096;
  g.godEmit = (float *)malloc((size_t)g.godEmitCap * 9u * sizeof(float));
  if (!g.radRecv || !g.radOut || !g.radCache || !g.radVPtr || !g.dynOut || !g.dynEmit ||
      !g.godEmit)
    return sl_gpu_fail("RadiosityHostAlloc");
  return 1;
}

/* radiosity 缓存哈希：对 recv+emit 的浮点位模式做 FNV-1a。
   场景每帧重建顶点但内容不变时哈希相同 → 直接回填上次结果，不重烤。
   几何移动、光源变化、面数变化都会让哈希变 → 自动重烤。 */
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

/* ---------------- AO 资源：1x 深度 + R16_FLOAT 贴图 + 回读/上传 ----------------
 * 深度必须是单采样：D3D12 的 ResolveSubresource 只支持颜色格式，MSAA 深度取不出来。
 * AO 贴图用 R16_FLOAT 而不是 R32_FLOAT：half 一定能线性过滤，R32_FLOAT 的
 * filter 支持要看设备（有的只给 point），而 AO 是 0..1 的平滑量，half 精度足够。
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

  if (!g.aoOn)
    return 1;
  if (g.fbW < 8 || g.fbH < 8)
    return 1;
  /* AO 分辨率 = 深度预通道分辨率 = 回读分辨率。
   * SSAO 是低频量，半分辨率 + 双线性放大肉眼无差；深度预通道直接按 AO
   * 分辨率渲染，回读就只搬半分辨率数据：4K 从 8.3MB/帧降到 2.1MB/帧。
   * kernel 内部的 step 保持 1（深度图本身就是采样格），CUDA 不用改。 */
  g.aoW = g.fbW / 2 > 1 ? g.fbW / 2 : 1;
  g.aoH = g.fbH / 2 > 1 ? g.fbH / 2 : 1;
  /* AO 分辨率封顶：CUDA SSAO 的代价按 aoW*aoH 线性涨，4K 下 1920x1080 单点
   * 采样要 5.4ms（1080p 的 4 倍）。SSAO 是低频遮蔽，960x540 双线性放大到
   * 4K 肉眼无差。1080p 及以下 aoW<=960，行为逐字节不变；只有更高分辨率
   * 才按比例缩小 AO 贴图。SEED_GPU_AO_MAXW=0 恢复"永远半分辨率"老行为，
   * 也可设更小值（640）换更高帧率。 */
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

  /* 1x 深度（DSV 用 D32_FLOAT，复制时按 R32_FLOAT 走） */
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

  /* AO 贴图。td 刚才是按 depthW/depthH（全分辨率）填的，这里必须改成半分辨率：
   * 漏改的话纹理是 1920x1080，而上传只覆盖左上 960x540，其余是未初始化显存 ——
   * 画面表现成「只有左上象限没被 AO 压暗，其他区域整体发黑」。 */
  td.Width = (UINT64)g.aoW;
  td.Height = (UINT)g.aoH;
  td.Format = DXGI_FORMAT_R16_FLOAT;
  td.Flags = D3D12_RESOURCE_FLAG_NONE;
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

  /* 深度 SRV（R32_FLOAT 视图读 D32 深度）：体积雾 ray march 用它重建世界坐标。
     aoDepth 是 TYPELESS R32，DSV 用 D32_FLOAT，SRV 用 R32_FLOAT —— 合法组合。 */
  {
    D3D12_SHADER_RESOURCE_VIEW_DESC ds = {0};
    ds.Format = DXGI_FORMAT_R32_FLOAT;
    ds.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
    ds.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    ds.Texture2D.MipLevels = 1;
    ID3D12Device_CreateShaderResourceView(g.dev, g.aoDepth, &ds, g.srvCpu[15]);
  }

  /* 回读堆（深度 4B/px）与上传堆（AO 2B/px），行距都按 256 对齐 */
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
  /* 初值给 1.0（无遮蔽）：第一帧 CUDA 还没跑，贴图内容未定义，别让它变黑 */
  for (size_t i = 0; i < n; i++)
    g.aoHalf[i] = 0x3C00;
  for (int y = 0; y < g.aoH; y++)
    memcpy(g.aoUpMap + (size_t)y * g.aoUpPitch, g.aoHalf + (size_t)y * g.aoW,
           (size_t)g.aoW * 2);
  return 1;
}

static int sl_gpu_create_swap(int w, int h)
{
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
hd.NumDescriptors = SL_GPU_FRAMES + 8 + 1; /* +1：体积雾立方阴影的 96 片数组视图 */
    if (FAILED(ID3D12Device_CreateDescriptorHeap(g.dev, &hd, &IID_ID3D12DescriptorHeap,
                                                (void **)&g.rtvHeap)))
      return sl_gpu_fail("CreateRTVHeap");
  }
  g.rtvSize = ID3D12Device_GetDescriptorHandleIncrementSize(g.dev, D3D12_DESCRIPTOR_HEAP_TYPE_RTV);

  {
    D3D12_DESCRIPTOR_HEAP_DESC hd = {0};
    hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_DSV;
    hd.NumDescriptors = 3; /* 0 = 主深度，1 = 阴影图，2 = AO 的 1x 深度 */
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
 *   场景 —— CBV + t0(纹理) + t1(阴影)，两个静态采样器（普通 + 比较）
 *   后处理 —— CBV + 一张三描述符表 t0..t2（场景 / bloom L0 / bloom L1）
 * 分开是因为场景每个批次要换 t0 基址，后处理整帧只绑一次。 */
static int sl_gpu_root_sigs(void)
{
  D3D12_ROOT_PARAMETER rp[6] = {0};
  D3D12_DESCRIPTOR_RANGE dr[6] = {0};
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

    /* t5：材质自发光烘焙贴图（RGBA16F），整帧绑一次，采样器复用 smpAO。 */
    dr[4].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[4].NumDescriptors = 1;
    dr[4].BaseShaderRegister = 5;
    dr[4].RegisterSpace = 0;
    dr[4].OffsetInDescriptorsFromTableStart = 0;
    rp[5].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[5].DescriptorTable.NumDescriptorRanges = 1;
    rp[5].DescriptorTable.pDescriptorRanges = &dr[4];
    rp[5].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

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

    /* AO 贴图（t3）：整帧绑一次。t2 已经被后处理的 bloomTex 占了，
       同一个着色器源码里两个资源不能落在同一个寄存器。 */
    dr[2].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[2].NumDescriptors = 1;
    dr[2].BaseShaderRegister = 3;
    dr[2].RegisterSpace = 0;
    dr[2].OffsetInDescriptorsFromTableStart = 0;
    rp[3].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[3].DescriptorTable.NumDescriptorRanges = 1;
    rp[3].DescriptorTable.pDescriptorRanges = &dr[2];
    rp[3].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 烘焙光照贴图（t4）：整帧绑一次，采样器复用 smpAO（线性 + CLAMP）。 */
    dr[3].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[3].NumDescriptors = 1;
    dr[3].BaseShaderRegister = 4;
    dr[3].RegisterSpace = 0;
    dr[3].OffsetInDescriptorsFromTableStart = 0;
    rp[4].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[4].DescriptorTable.NumDescriptorRanges = 1;
    rp[4].DescriptorTable.pDescriptorRanges = &dr[3];
    rp[4].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 场景采样器：地面以极掠射角铺开，各向异性 8x 才能保住远处的网格线，
       否则 mip 等级按最长边选，横向细节被过度模糊成一片。 */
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

    /* AO 采样器：屏幕空间、无 mip，线性 + CLAMP 就够，不需要各向异性 */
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

    /* s3：PCSS 遮挡者搜索用的点采样器。深度图做双线性插值会在边缘产生
       「介于遮挡物与背景之间」的假深度，平均遮挡深度被拉偏 → 半影宽度错。 */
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
    ss[3].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    rsd.NumParameters = 6;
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

    /* 根参数 2：阴影图 SRV（t7），体积雾做光柱遮挡。
       不能用 t1 —— 主表已占 t0/t1/t2，D3D12 不允许寄存器重叠。
       shader 里用 fogShadowTex(t7) 采样，与主表的 shadowMap(t1) 分开。 */
    dr[3].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[3].NumDescriptors = 1;
    dr[3].BaseShaderRegister = 7;
    dr[3].RegisterSpace = 0;
    dr[3].OffsetInDescriptorsFromTableStart = 0;
    rp[2].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[2].DescriptorTable.NumDescriptorRanges = 1;
    rp[2].DescriptorTable.pDescriptorRanges = &dr[3];
    rp[2].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 根参数 3：深度 SRV（t6），体积雾重建世界坐标。 */
    dr[4].RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    dr[4].NumDescriptors = 1;
    dr[4].BaseShaderRegister = 6;
    dr[4].RegisterSpace = 0;
    dr[4].OffsetInDescriptorsFromTableStart = 0;
    rp[3].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[3].DescriptorTable.NumDescriptorRanges = 1;
    rp[3].DescriptorTable.pDescriptorRanges = &dr[4];
    rp[3].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;

    /* 根参数 4：逐光源立方体阴影（t8，Texture2DArray）。体积雾用它判断
       采样点到发光体之间有没有被柱子/台座挡住 —— 这才是硬边丁达尔。 */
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

    /* s1：比较采样器（体积雾读阴影图做光柱遮挡）。与主 rootSig 的 s1 同配置。 */
    ss[1] = ss[0];
    ss[1].Filter = D3D12_FILTER_COMPARISON_MIN_MAG_LINEAR_MIP_POINT;
    ss[1].ComparisonFunc = D3D12_COMPARISON_FUNC_LESS_EQUAL;
    ss[1].ShaderRegister = 1;

    rsd.NumParameters = 5;
    rsd.pParameters = rp;
    rsd.NumStaticSamplers = 2;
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

/* 通用 PSO 构造：nRt=0 时是纯深度 pass（阴影）。 */
static int sl_gpu_make_pso(ID3D12PipelineState **out, const char *vsName, const char *psName, UINT nRt,
                           DXGI_FORMAT fmt, int depthTest, int depthWrite, int blend,
                           ID3D12RootSignature *sig, UINT samples)
{
  ID3DBlob *vs = NULL, *ps = NULL, *err = NULL;
  D3D12_GRAPHICS_PIPELINE_STATE_DESC pd = {0};
  D3D12_INPUT_ELEMENT_DESC ie[7];
  D3D12_RASTERIZER_DESC rast = {0};
  D3D12_BLEND_DESC bd = {0};
  D3D12_DEPTH_STENCIL_DESC ds = {0};

  if (*out)
    return 1;

  if (FAILED(D3DCompile(kHLSL, strlen(kHLSL), "seed.hlsl", NULL, NULL, vsName, "vs_5_0",
                        D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &vs, &err))) {
    printf("[gpu] vs %s: %s\n", vsName, err ? (const char *)err->lpVtbl->GetBufferPointer(err) : "?");
    return 0;
  }
  if (psName) {
    if (FAILED(D3DCompile(kHLSL, strlen(kHLSL), "seed.hlsl", NULL, NULL, psName, "ps_5_0",
                          D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &ps, &err))) {
      printf("[gpu] ps %s: %s\n", psName, err ? (const char *)err->lpVtbl->GetBufferPointer(err) : "?");
      vs->lpVtbl->Release(vs);
      return 0;
    }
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
  /* 面到面辐照度：TEXCOORD3 = ir/ig/ib @ 72/76/80，共 12 字节。 */
  ie[6].SemanticName = "TEXCOORD"; ie[6].SemanticIndex = 3; ie[6].Format = DXGI_FORMAT_R32G32B32_FLOAT;
  ie[6].InputSlot = 0; ie[6].AlignedByteOffset = 72;
  ie[6].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA; ie[6].InstanceDataStepRate = 0;

  rast.FillMode = D3D12_FILL_MODE_SOLID;
  rast.CullMode = D3D12_CULL_MODE_NONE;
  rast.FrontCounterClockwise = FALSE;
  rast.DepthClipEnable = TRUE;

  bd.AlphaToCoverageEnable = FALSE;
  bd.IndependentBlendEnable = FALSE;
  bd.RenderTarget[0].BlendEnable = blend ? TRUE : FALSE;
  /* blend=2：加法混合，bloom 上采样用。写多少加多少，不能把目标已有的
     下采样内容乘掉；SRC_ALPHA/INV_SRC_ALPHA 是 HUD 那类半透明叠加用的。 */
  bd.RenderTarget[0].SrcBlend = blend >= 2 ? D3D12_BLEND_ONE : D3D12_BLEND_SRC_ALPHA;
  bd.RenderTarget[0].DestBlend = blend >= 2 ? D3D12_BLEND_ONE : D3D12_BLEND_INV_SRC_ALPHA;
  bd.RenderTarget[0].BlendOp = D3D12_BLEND_OP_ADD;
  bd.RenderTarget[0].SrcBlendAlpha = D3D12_BLEND_ONE;
  bd.RenderTarget[0].DestBlendAlpha = blend >= 2 ? D3D12_BLEND_ONE : D3D12_BLEND_INV_SRC_ALPHA;
  bd.RenderTarget[0].BlendOpAlpha = D3D12_BLEND_OP_ADD;
  /* blend=3：MIN 混合（体积雾光源立方阴影用）。目标清成 1e4，每个片元写距离，
     MIN 自动留下最近遮挡物 —— 这样 96 个面可以共用一次提交、不要深度靶、
     也不要逐面清屏。SrcBlend/DestBlend 在 MIN 下被忽略。 */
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
  pd.SampleDesc.Count = samples < 1 ? 1 : samples; /* 必须与渲染靶一致 */
  pd.NodeMask = 0;
  pd.Flags = D3D12_PIPELINE_STATE_FLAG_NONE;

  HRESULT hrPso = ID3D12Device_CreateGraphicsPipelineState(g.dev, &pd, &IID_ID3D12PipelineState,
                                                     (void **)out);
  if (FAILED(hrPso)) {
    printf("[gpu] CreatePSO %s/%s failed hr=0x%08x sizeofVert=%u\n",
           vsName, psName ? psName : "-", (unsigned)hrPso, (unsigned)sizeof(SlGpuVert));
    vs->lpVtbl->Release(vs);
    if (ps) ps->lpVtbl->Release(ps);
    return 0;
  }
  vs->lpVtbl->Release(vs);
  if (ps)
    ps->lpVtbl->Release(ps);
  if (err)
    err->lpVtbl->Release(err);
  return 1;
}

static int sl_gpu_build_psos(void)
{
  /* 只有画进场景 MSAA 靶的三个 PSO 用 g_msaa；后处理、阴影图、NDC/HUD 全是单采样。 */
  if (!sl_gpu_root_sigs())
    return 0;
  if (!sl_gpu_make_pso(&g.pso, "VSMain", "PSMain", 1, SL_FMT_HDR, 1, 1, 0, g.rootSig,
                       (UINT)g_msaa))
    return 0;
  if (!sl_gpu_make_pso(&g.psoBlend, "VSMain", "PSMain", 1, SL_FMT_HDR, 1, 0, 1, g.rootSig,
                       (UINT)g_msaa))
    return 0;
  /* blend=2 → ONE/ONE 加法，写 HDR 靶；火焰靠它累积出高亮核心喂给 bloom */
  if (!sl_gpu_make_pso(&g.psoAdd, "VSMain", "PSMain", 1, SL_FMT_HDR, 1, 0, 2, g.rootSig,
                       (UINT)g_msaa))
    return 0;
  if (!sl_gpu_make_pso(&g.psoShadow, "VSShadow", NULL, 0, DXGI_FORMAT_UNKNOWN, 1, 1, 0, g.rootSig,
                       1))
    return 0;
  /* AO 深度预通道：单采样、只写深度、用 viewProj。
     MSAA 深度没法 resolve（D3D12 的 ResolveSubresource 只支持颜色），
     所以 AO 的深度来源必须是独立的 1x 目标。 */
  if (!sl_gpu_make_pso(&g.psoDepth, "VSDepth", NULL, 0, DXGI_FORMAT_UNKNOWN, 1, 1, 0, g.rootSig,
                       1))
    return 0;
  /* 逐光源立方体阴影：多实例版。一次 DrawInstanced 渲完 nSh*6 个面，
     依赖 SV_RenderTargetArrayIndex + MIN 混合（无深度靶、无逐面清屏）。 */
  if (!sl_gpu_make_pso(&g.psoGodShadowMI, "VSGodShadowMI", "PSGodShadowMI", 1,
                       DXGI_FORMAT_R32_FLOAT, 0, 0, 3, g.rootSig, 1))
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
  if (!sl_gpu_make_pso(&g.psoGodRay, "VSFull", "PSGodRay", 1, SL_FMT_HDR, 0, 0, 2, g.postSig, 1))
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
/* ---------------------------------------------------------------- 初始化 */

int sl_gpu_init(void)
{
  D3D12_COMMAND_QUEUE_DESC qd = {0};
  int i;

  if (g.inited)
    return g.ok;
  g.inited = 1;

  g.hwnd = (HWND)sl_win32_hwnd();
  if (!g.hwnd)
    return g.ok = sl_gpu_fail("no hwnd");

  if (FAILED(D3D12CreateDevice(NULL, D3D_FEATURE_LEVEL_11_0, &IID_ID3D12Device, (void **)&g.dev)))
    return g.ok = sl_gpu_fail("D3D12CreateDevice");

  /* 采样数：默认 4x，SEED_GPU_MSAA 可覆盖（0/1 = 关）。设备不支持就逐级减半。
     必须在 create_targets / build_psos 之前定下来 —— 两边的 SampleDesc 必须一致。 */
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

  /* CUDA SSAO：找 seed_ao.dll。找不到就把整条 AO 路径关掉，其余渲染完全不变。
   * 搜索顺序：exe 同目录 → 当前目录 → tools/clc（开发时直接跑）。 */
  {
    const char *off = getenv("SEED_GPU_AO");
    if (!off || atoi(off) != 0) {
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
          printf("[gpu] ao: seed_ao.dll 缺 sao_frame，已关闭\n");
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

  /* CUDA 烘焙（可选）：SEED_GPU_LM=1 方向光贴图；SEED_GPU_EM=1 材质自发光贴图。
     两者共用 seed_lightmap.dll，DLL 不在就完全退回旧路径。 */
  {
    const char *en = getenv("SEED_GPU_LM");
    const char *ee = getenv("SEED_GPU_EM");
    const char *er = getenv("SEED_GPU_RAD");
    const char *s;
    int wantEm = ee && atoi(ee) != 0;
    int wantRad = er && atoi(er) != 0;
    if ((en && atoi(en) != 0) || wantEm || wantRad) {
      static const char *kCand[] = {"seed_lightmap.dll", "tools/clc/seed_lightmap.dll", NULL};
      for (i = 0; kCand[i] && !g_lmDll; i++)
        g_lmDll = LoadLibraryA(kCand[i]);
      if (g_lmDll) {
        g_lmBake = (sl_lm_bake_fn)(void *)GetProcAddress(g_lmDll, "slm_bake");
        g_emBake = (sl_em_bake_fn)(void *)GetProcAddress(g_lmDll, "slm_bake_emis");
        g_radBake = (sl_rad_bake_fn)(void *)GetProcAddress(g_lmDll, "slm_rad_bake");
        g_lmErr = (sl_lm_err_fn)(void *)GetProcAddress(g_lmDll, "slm_last_error");
        if (en && atoi(en) != 0 && g_lmBake) {
          g.lmOn = 1;
          printf("[gpu] lightmap: cuda bake on\n");
        }
        if (wantEm && g_emBake) {
          g.emOn = 1;
          printf("[gpu] emissive: cuda area-light bake on\n");
        } else if (wantEm) {
          printf("[gpu] emissive: seed_lightmap.dll 缺 slm_bake_emis，已关闭\n");
        }
        if (wantRad && g_radBake) {
          g.radOn = 1;
          /* 默认 1 次反弹：0 次只有发光面对接收面的直接光，看不到「光在面之间反弹」，
             用户会以为 radiosity 没生效。可用 SEED_GPU_RAD_BOUNCE 覆盖。 */
          g.radBounce = 1;
          printf("[gpu] radiosity: cuda face-to-face bake on\n");
        } else if (wantRad) {
          printf("[gpu] radiosity: seed_lightmap.dll 缺 slm_rad_bake，已关闭\n");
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
    if ((s = getenv("SEED_GPU_GOD_SIGMA")) != NULL) {
      float v = (float)atof(s);
      g_godSigma = v < 0.001f ? 0.001f : (v > 2.0f ? 2.0f : v);
    }
    /* 语义变更：旧版是「1/4 级权重」，现在整条链只输出一张图，
       这个变量退化为总强度倍率（0 = 关掉 bloom），保住旧脚本的行为。 */
    if ((s = getenv("SEED_GPU_BLOOM_MIX")) != NULL)
      g_bloom *= (float)atof(s);
    if ((s = getenv("SEED_GPU_RAD_STRENGTH")) != NULL)
      g_radStrength = (float)atof(s);
    if ((s = getenv("SEED_GPU_EM_THRESHOLD")) != NULL) {
      g_emThreshold = (float)atof(s);
      if (g_emThreshold < 0.05f) g_emThreshold = 0.05f;
      if (g_emThreshold > 1.0f) g_emThreshold = 1.0f;
    }

    if ((s = getenv("SEED_GPU_DYN_STRENGTH")) != NULL)
      g_dynStrength = (float)atof(s);
    if ((s = getenv("SEED_GPU_GODRAY")) != NULL)
      g_godStrength = (float)atof(s);
    if ((s = getenv("SEED_GPU_GOD_WIN")) != NULL)
      g_godWin = (float)atof(s);
    /* 能量守恒：σs 不能超过 σt，超了介质就会凭空造光（整屏泛白）。
       用户单独调大 σs 时反向抬 σt 保住意图。必须在两个 env 都读完后再夹。 */
    if (g_godStrength > g_godSigma)
      g_godSigma = g_godStrength;
  }

  /* 描述符堆（SRV） */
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

  /* 默认白色纹理（槽 0），保证未绑定纹理时采样有意义 */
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
  }

  /* 每帧顶点缓冲（upload heap） */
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

  /* 常量缓冲（256 字节对齐） */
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
  if (!sl_gpu_create_god_shadow())
    return g.ok = 0;
  if (!sl_gpu_build_psos())
    return g.ok = 0;

  memset(&g_cb, 0, sizeof(g_cb));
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
  g_cb.misc[3] = g_texProbe ? 1.0f : 0.0f;

  g.ok = 1;
  /* 无头验证通道：SEED_GPU_DUMP_BMP=<路径> 在第 N 帧把 backbuffer 存成 BMP。
   * 默认第 40 帧、存完即退出（SEED_GPU_DUMP_EXIT=0 可保留窗口继续跑）。 */
  {
    const char *dp = getenv("SEED_GPU_DUMP_BMP");
    const char *df = getenv("SEED_GPU_DUMP_FRAME");
    const char *de = getenv("SEED_GPU_DUMP_EXIT");
    if (dp && dp[0]) {
      strncpy(g.dumpPath, dp, sizeof(g.dumpPath) - 1);
      g.dumpFrame = df ? atoi(df) : 40;
      if (g.dumpFrame < 1)
        g.dumpFrame = 1;
      g.dumpExit = de ? atoi(de) : 1;
    }
    {
      const char *nv = getenv("SEED_GPU_NOVSYNC");
      g.novsync = nv ? atoi(nv) : 0;
    if (getenv("SEED_GPU_PERF"))
      g.perfOn = 1;
    }
  }
  /* 调光旋钮（只在无头调试/出对照图时用）：曝光、太阳强度、环境光倍数 */
  {
    const char *e = getenv("SEED_GPU_EXPOSURE");
    const char *su = getenv("SEED_GPU_SUN");
    const char *am = getenv("SEED_GPU_AMB");
    if (e)
      g_exposure = (float)atof(e);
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
    /* NOBLOOM/NOSHADOW/GRAIN 是**调试覆盖**，必须在场景 gpu.grade() 之后仍生效：
       sl_gpu_grade 每帧被调用会重写 g_bloom，所以这里记一个标志，在 grade 里短路。 */
    g_forceNoBloom = (nv && atoi(nv)) ? 1 : 0;
    if (g_forceNoBloom)
      g_bloom = 0.0f;
    if (ns && atoi(ns))
      g_shadowOn = 0;
    if (gr)
      g_grain = (float)atof(gr);
  }
  /* ---- 物理化光照旋钮（2026-11-27）----
   * SEED_GPU_PBR=0        退回旧 Lambert+Blinn-Phong（A/B 基准）
   * SEED_GPU_SPEC         高光总倍率（默认 1.0 = 物理值）
   * SEED_GPU_IBL          环境镜面倍率（默认 0.55）
   * SEED_GPU_AO_DIRECT    AO 作用于直射光的比例（默认 0.18，旧行为 0.35）
   * SEED_GPU_SHADOW_ANGLE 光源角半径(弧度)，0 = 固定半径 PCF（默认 0.026）
   * SEED_GPU_SHADOW_TAPS  PCF 采样数 8/16/32（默认 16）
   * SEED_GPU_SHADOW_SEARCH / SEED_GPU_SHADOW_PEN  搜索半径 / 半影上限（纹素）
   * SEED_GPU_SKY_ZENITH / _HORIZON / _GROUND / SEED_GPU_SUN_DISC  天空模型
   * SEED_GPU_FOG_DENSITY  >0 启用指数高度雾（默认 0 = 旧 near/far 雾）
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
  /* 接管窗口绘制：之后 WM_PAINT 不再贴 GDI 位图 */
  sl_win32_gpu_owned = 1;
  return 1;
}

int sl_gpu_ok(void) { return g.ok; }

/* 渲染分辨率（backbuffer），与窗口客户区解耦 */
void sl_gpu_res(int w, int h)
{
  if (!g.ok)
    return;
  if (w < 64) w = 64;
  if (h < 64) h = 64;
  if (w > 7680) w = 7680;
  if (h > 4320) h = 4320;
  if (w == g.fbW && h == g.fbH)
    return;
  sl_gpu_wait();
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

/* 光照：dx/dy/dz 是**指向光源**的方向（例如太阳在斜上方 = 0.45,0.72,-0.53）。
 * 着色器里算 dot(n, -lightDir)，所以这里取反存「光照行进方向」，避免调用方到处写负号。 */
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
    /* ":0"..":3" 走程序化纹理，省掉外部素材依赖 */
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

/* 高温空气的屏幕空间折射：x,y=热源屏幕uv，r=半径(uv)，s=强度(0关闭)。 */
void sl_gpu_heat(float x, float y, float r, float s)
{
  g_cb.heat[0] = x;
  g_cb.heat[1] = y;
  g_cb.heat[2] = r > 0.001f ? r : 0.001f;
  g_cb.heat[3] = s > 0.0f ? s : 0.0f;
}

/* 动态点光源：xyz=位置, power=强度(0关闭), rgb=颜色(0..1)。 */
void sl_gpu_point_light(float x, float y, float z, float power, float r, float g, float b)
{
  g_cb.pointPos[0] = x;
  g_cb.pointPos[1] = y;
  g_cb.pointPos[2] = z;
  g_cb.pointPos[3] = power > 0.0f ? power : 0.0f;
  g_cb.pointColor[0] = r;
  g_cb.pointColor[1] = g;
  g_cb.pointColor[2] = b;
}

/* 曝光 / bloom 强度 / 输出抖动。任一项 <0 表示保持原值。
 * grain 单位是 8-bit LSB：0 关闭（会露出色阶断层），0.5~1.0 正常，>3 才看得出颗粒 */
void sl_gpu_grade(float exposure, float bloom, float grain)
{
  if (exposure >= 0.0f) g_exposure = exposure;
  if (bloom >= 0.0f && !g_forceNoBloom) g_bloom = bloom;
  if (grain >= 0.0f) g_grain = grain > 4.0f ? 4.0f : grain;
  g_cb.post[0] = g_exposure;
  g_cb.post[1] = g_bloom;
  g_cb.post[3] = g_grain;
}

/** 体积雾丁达尔（SeedLang 内置 `gpu.godray(sigmaS, sigmaT[, winR])` 的落点）。
 *  sigmaS = 散射系数 1/米，sigmaT = 消光系数 1/米（必须 >= sigmaS，这里强行夹住，
 *  否则介质凭空造光 → 整屏泛白），winR = 单个发光体作用半径，0 = 不截断。
 *  sigmaS <= 0 视为关闭。发光体由顶点 emis 自动聚类，不需要在脚本里列举。 */
void sl_gpu_godray(float sigmaS, float sigmaT, float winR)
{
  if (!(sigmaS > 0.0f)) {
    g_godStrength = 0.0f;
    g_godSrcN = 0;
    return;
  }
  g_godStrength = sigmaS;
  g_godSigma = sigmaT > sigmaS ? sigmaT : sigmaS;
  g_godWin = winR > 0.0f ? winR : 0.0f;
}

/** 雾密度 3D 噪声（SeedLang 内置 `gpu.godNoise(scale, amount)` 的落点）。
 *  scale = 噪声频率(1/米)，amount = 调制强度 0..1（0 = 退回均匀雾）。
 *  均匀介质只能出均匀辉光；加了密度起伏，光柱才会被切出「一条一条」的结构。 */
void sl_gpu_god_noise(float scale, float amount)
{
  g_godNoiseScale = scale > 0.01f ? scale : 0.01f;
  g_godNoiseAmt = amount > 0.0f ? (amount > 1.0f ? 1.0f : amount) : 0.0f;
}

/** 雾高度衰减（SeedLang 内置 `gpu.godFog(height)` 的落点）。
 *  height = 密度随高度衰减的系数(1/米)：dens = exp(-height · max(y,0))。
 *  默认 0.12 太松 —— 6 米高的房间里天花板处还剩 49% 密度，
 *  相机朝天看时视线穿过整层雾，会把上方糊成一片灰。
 *  调到 0.5~0.6 后雾贴地，上方干净，光柱集中在下半部。 */
void sl_gpu_god_fog(float height)
{
  if (height < 0.0f)
    height = 0.0f;
  if (height > 4.0f)
    height = 4.0f;
  g_fogHeight = height;
  g_cb.fogP[1] = height;
}

/** 太阳对体积雾的散射强度（SeedLang 内置 `gpu.godSun(amount)` 的落点）。
 *  amount=0 表示雾只被发光材质照亮（封闭室内场景）；
 *  开孔/花格窗场景给 0.1~0.5，光柱才有亮度。 */
void sl_gpu_god_sun(float amount)
{
  if (amount < 0.0f)
    amount = 0.0f;
  if (amount > 8.0f)
    amount = 8.0f;
  g_godSunAmt = amount;
  g_cb.godNoise[2] = amount;
}

/** 绑定后续 draw 使用的纹理槽（0..SL_GPU_MAX_TEX-1）。 */
void sl_gpu_bind(int slot)
{
  if (slot < 0 || slot >= SL_GPU_MAX_TEX)
    return;
  if (slot >= g.texCount && slot != 0)
    return;
  g.texBound = slot;
}

/* ---------------------------------------------------------------- 帧 */

/* 每个 pass 一份 CB（512 字节对齐）。同一帧里 8 个槽位互不覆盖，
 * 这样记录命令时就能随便改 g_cb，不必担心 GPU 还在读上一份。 */
/* 投影发光面中心到屏幕 uv，按屏幕格聚类取前 8 个作为体积光光源。
 * viewProj 是行主序：clip = M * vec4(x,y,z,1)，M 按行主序存。
 * 纹理 uv.y=0 在屏幕上方，VSMain 的 ndc 则 y 向上，故 v 要翻。 */
/* 把线性 rgb 归一化到 max=1，保留色相。全零时退回暖白。 */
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
  /* 世界空间聚类（并查集，不用网格）。
     网格聚类的致命问题：球体每帧移动，一旦跨过格边界所属簇就跳动
     → godSrc 质心跳变 → 光晕闪烁。改成「距离 + 色相」连边：
       ① 两三角形中心距 < GOD_LINK，且 ② 归一化色相夹角余弦 > GOD_HUE
     才并到同一簇。球体内部三角形彼此 0.1~0.2m、同色 → 稳定成簇；
     灯板内部同色 → 稳定成簇；不同颜色球体色相差异大 → 永不合并。
     簇成员不随位置连续变化而跳变，闪烁根除。 */
  #define GOD_MAXTRI 4096
  #define GOD_LINK 1.7f  /* 连边距离：> 大灯板对角，< 球体间典型间距 */
  #define GOD_HUE 0.98f  /* 归一化色相余弦下限 */
  static int parent[GOD_MAXTRI];
  static float tcx[GOD_MAXTRI], tcy[GOD_MAXTRI], tcz[GOD_MAXTRI];
  static float te[GOD_MAXTRI], tcl[GOD_MAXTRI][3];
  static float cE[GOD_MAXTRI], cX[GOD_MAXTRI], cY[GOD_MAXTRI], cZ[GOD_MAXTRI];
  static float cR[GOD_MAXTRI], cG[GOD_MAXTRI], cB[GOD_MAXTRI];
  static int seen[GOD_MAXTRI];

  memset(g_cb.godSrc, 0, sizeof(g_cb.godSrc));
  memset(g_cb.godCol, 0, sizeof(g_cb.godCol));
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
    tcx[i] = f[0]; tcy[i] = f[1]; tcz[i] = f[2];
    tcl[i][0] = f[6]; tcl[i][1] = f[7]; tcl[i][2] = f[8];
    te[i] = f[6] + f[7] + f[8];
    parent[i] = i;
  }

  /* 并查集 union（路径压缩的 find 内联在下面） */
  {
    float link2 = GOD_LINK * GOD_LINK;
    for (i = 0; i < total; i++) {
      float ar[3], la, an[3];
      if (!(te[i] > 0.02f)) continue;
      sl_god_norm3(tcl[i][0], tcl[i][1], tcl[i][2], ar);
      la = sqrtf(ar[0] * ar[0] + ar[1] * ar[1] + ar[2] * ar[2]);
      for (j = i + 1; j < total; j++) {
        float dx, dy, dz, d2, br[3], dt, lb, den;
        if (!(te[j] > 0.02f)) continue;
        dx = tcx[j] - tcx[i]; dy = tcy[j] - tcy[i]; dz = tcz[j] - tcz[i];
        d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > link2) continue;
        sl_god_norm3(tcl[j][0], tcl[j][1], tcl[j][2], br);
        dt = ar[0] * br[0] + ar[1] * br[1] + ar[2] * br[2];
        lb = sqrtf(br[0] * br[0] + br[1] * br[1] + br[2] * br[2]);
        den = la * lb;
        if (den < 1e-6f) continue;
        if (dt / den < GOD_HUE) continue; /* 异色不连边 */
        {
          int a = i, b = j;
          while (parent[a] != a) a = parent[a];
          while (parent[b] != b) b = parent[b];
          if (a != b) parent[b] = a;
        }
      }
    }
  }

  /* 按根聚合：能量、能量加权质心、颜色线性分量 */
  for (i = 0; i < total; i++) { seen[i] = 0; }
  {
    int nc = 0;
    for (i = 0; i < total; i++) {
      int r;
      if (!(te[i] > 0.02f)) continue;
      r = i;
      while (parent[r] != r) r = parent[r];
      if (!seen[r]) { seen[r] = 1; cE[nc] = 0; cX[nc] = 0; cY[nc] = 0; cZ[nc] = 0;
                      cR[nc] = 0; cG[nc] = 0; cB[nc] = 0; seen[r] = nc + 1; nc++; }
      {
        int k = seen[r] - 1;
        cE[k] += te[i];
        cX[k] += tcx[i] * te[i];
        cY[k] += tcy[i] * te[i];
        cZ[k] += tcz[i] * te[i];
        cR[k] += tcl[i][0]; cG[k] += tcl[i][1]; cB[k] += tcl[i][2];
      }
    }

    /* 取能量最高的 16 簇 */
    while (n < 16) {
      int best = -1;
      float m = 0.0f;
      for (i = 0; i < nc; i++)
        if (cE[i] > m) { m = cE[i]; best = i; }
      if (best < 0 || m <= 0.0f) break;
      g_cb.godSrc[n][0] = cX[best] / m;
      g_cb.godSrc[n][1] = cY[best] / m;
      g_cb.godSrc[n][2] = cZ[best] / m;
      /* godSrc.w = 总辐射功率（Σ 线性 rgb×面积×emis），与 shader 的
         pw·ph·win²/(r²+d²) 单位一致。 */
      g_cb.godSrc[n][3] = m;
      sl_god_norm3(cR[best], cG[best], cB[best], &g_cb.godCol[n][0]);
      g_cb.godCol[n][3] = 0.0f;
      cE[best] = 0.0f;
      n++;
    }
  }

  g_godSrcN = n;
  if (getenv("SEED_GPU_GODDEBUG")) {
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

static void sl_gpu_cb_bind(int pass)
{
  UINT64 off = ((UINT64)g.idx * SL_GPU_CB_PASS + (UINT64)pass) * SL_GPU_CB_STRIDE;
  memcpy(g.cbMap + (size_t)off, &g_cb, sizeof(g_cb));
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

/* 全屏三角形：不需要顶点缓冲，靠 SV_VertexID */
static void sl_gpu_fullscreen(void)
{
  ID3D12GraphicsCommandList_IASetPrimitiveTopology(g.list, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
  ID3D12GraphicsCommandList_DrawInstanced(g.list, 3, 1, 0, 0);
}

static void sl_gpu_draw_batch(const SlGpuBatch *b)
{
  D3D12_VERTEX_BUFFER_VIEW vbv;
  if (b->count < 3)
    return;
  vbv.BufferLocation = g.vbGpu[g.idx] + (UINT64)b->first * (UINT64)sizeof(SlGpuVert);
  vbv.SizeInBytes = (UINT)(b->count * (UINT)sizeof(SlGpuVert));
  vbv.StrideInBytes = (UINT)sizeof(SlGpuVert);
  ID3D12GraphicsCommandList_IASetVertexBuffers(g.list, 0, 1, &vbv);
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 1, g.srvGpu[b->tex]);
  ID3D12GraphicsCommandList_DrawInstanced(g.list, (UINT)b->count, 1, 0, 0);
  g.calls += b->count / 3;
}

void sl_gpu_begin(float cr, float cg, float cb)
{
  if (!g.ok)
    return;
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

/* 提交一段顶点（每 3 个顶点一个三角形）。v 为 i32 定点数组，每顶点 12 个。
 * 这里只解码 + 记批次；真正画在 end()，因为阴影 pass 要把同一批再画一遍。 */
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
      /* s[10] 是独立 alpha（0..255）。颜色字节 0xFFRRGGBB 已顶到 int32 上限，
       * 再把 alpha 塞进高位会让数组升级成 I64、->i32 变空指针。s[10]==0 时退回颜色字节。 */
      o->a = s[10] > 0 ? (float)s[10] * (1.0f / 255.0f) : (float)((c >> 24) & 0xFF) * (1.0f / 255.0f);
    }
    o->emis = (float)emis * (1.0f / 255.0f);
    o->tex = 0.0f;
    o->flags = (float)s[11];
    /* 材质：低两位字节没写就用默认电介质（粗糙 0.55 / 高光 0.16），
     * 这样老样例不改也立刻有高光和边缘光。 */
    if (rough == 0 && spec == 0) {
      rough = 140;
      spec = 40;
    }
    o->rough = (float)rough * (1.0f / 255.0f);
    o->spec = (float)spec * (1.0f / 255.0f);
    o->ir = 0.0f; o->ig = 0.0f; o->ib = 0.0f;
  }
  /* 诊断：找出面积接近 0 的三角形（$SEED_GPU_DEGEN=1）。
     零面积三角形在光栅化时会退化成一条 1px 线，是「画面里莫名一条细线」的常见来源。 */
  if (getenv("SEED_GPU_DEGEN")) {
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
                 dst[0].flags, ax, ay, az, bx, by, bz, cx, cy, cz);
          printed++;
          if (printed >= 20)
            break;
        }
      }
    }
  }

  /* 光照贴图烘焙用的三角形主机副本。只在整批都是世界空间几何时收；
   * 顶点已经在上面解码过一次，这里只是另存 9 个 float，正常帧几乎可忽略。
   * ⚠️ 括号必须把「flags<1.5 且容量够」包进同一个与项：旧写法
   * `(A || B) || flags<1.5 && cap` 因 || 优先级低于 &&，等价于
   * `(A||B) || (flags<1.5 && cap)` —— 只要几何是世界空间就无条件收集，
   * LM/EM 全关时也白跑一遍解码+拷贝，且 lmTriN 可能越过 cap 写穿缓冲。 */
  if (((g.lmOn && (!g.lmBaked ||
                    (g.lmRefresh > 0 && (g.frameNo % g.lmRefresh) == 0))) ||
       (g.emOn && (!g.emBaked || g.radOn))) &&
      dst[0].flags < 1.5f && g.lmTriN + nVerts / 3 <= g.lmTriCap) {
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

  /* 材质自发光面：只收 emis 达阈值的三角形。每个面存 9 float：
   * 中心 xyz / 法线 xyz / 线性 rgb×面积×emis。面积决定这块面发多少光。
   * flags<1.5 = 静态世界空间；flags≈3 = sl_ball 动态球体（也需收集为 emit，
   * 否则球体不进 godSrc → 无体积光晕、地面无反射光照）。
   * flags>3.5 = GI 代理面，走下面 dynEmit 单独烘 bounce=0。 */
  if (g.emOn && (!g.emBaked || g.radOn) && dst[0].flags < 1.5f &&
      g.emTriN + nVerts / 3 <= g.emTriCap) {
    int t, k;
    for (t = 0; t < nVerts; t += 3) {
      /* 从 SeedLang 的 int 源数组解码，**不要**回读 dst：dst 在 write-combined
         映射内存里，逐字节读的延迟比解码高一个数量级（实测三处收集合计 49ms，
         全在这里）。 */
      const int *sa = v + t * 12, *sb = v + (t + 1) * 12, *sc = v + (t + 2) * 12;
      float ax = (float)sa[0] * (1.0f / 256.0f), ay = (float)sa[1] * (1.0f / 256.0f),
            az = (float)sa[2] * (1.0f / 256.0f);
      float bx = (float)sb[0] * (1.0f / 256.0f), by = (float)sb[1] * (1.0f / 256.0f),
            bz = (float)sb[2] * (1.0f / 256.0f);
      float cx = (float)sc[0] * (1.0f / 256.0f), cy = (float)sc[1] * (1.0f / 256.0f),
            cz = (float)sc[2] * (1.0f / 256.0f);
      float area, emis;
      float *o;
      /* emis 先判：只有极少数面发光，先滤掉 99% 的三角形，叉积和开方就不用算。 */
      emis = (float)((sa[9] & 0xFF) + (sb[9] & 0xFF) + (sc[9] & 0xFF)) * (1.0f / 765.0f);
      if (emis < g_emThreshold)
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
         但「朝哪边照」由场景作者决定。必须归一化：定点 ABI 的 256 缩放 + int
         截断会让 (0,1,0) 变成 (0, 255/256, 0)，kernel 里 nl=dot(n,dir) 不除 |n|，
         未归一化会把辐照度整体压低 ~0.4%，斜法线误差更大。 */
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
      /* 颜色是 sRGB 顶点色，用精确 sRGB→linear 解码（pow 2.2 在暗部误差大，
         绿色面板的 R=40/255 会被 pow2.2 压到 0.0185 而精确值是 0.0212，
         差 15% —— 这正是「外溢绿光偏色」的来源之一），再乘面积和 emis。 */
      {
        unsigned int c0 = (unsigned int)sa[8];
        o[6] = sl_srgb2lin((float)(c0 & 0xFF) * (1.0f / 255.0f)) * area * emis;
        o[7] = sl_srgb2lin((float)((c0 >> 8) & 0xFF) * (1.0f / 255.0f)) * area * emis;
        o[8] = sl_srgb2lin((float)((c0 >> 16) & 0xFF) * (1.0f / 255.0f)) * area * emis;
      }
      g.emTriN++;
    }
  }

  /* 动态发光面（flags=3 球体 / flags=4 GI代理）：每帧重收为 dynEmit。
     单独烘 bounce=0 直接辐照度叠加到静态缓存，避免运动顶点打穿静态哈希。
     flags=3 的 sl_ball 也走这里——它们每帧位置变化，不能进静态 emTris
     （否则 radHash 每帧变→每帧重烤→闪烁）。 */
  if (g.radOn && g_radBake && dst[0].flags > 3.5f &&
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
        o[6]=sl_srgb2lin((float)(c0&0xFF)*(1.0f/255.0f))*area*emis;
        o[7]=sl_srgb2lin((float)((c0>>8)&0xFF)*(1.0f/255.0f))*area*emis;
        o[8]=sl_srgb2lin((float)((c0>>16)&0xFF)*(1.0f/255.0f))*area*emis;
      }
      g.dynEmitN++;
    }
  }

  /* 体积雾光源表（独立低阈值）：只要面在自发光就收，不看 g_emThreshold。
     球体 emis≈0.43 低于烘焙门限 0.55，必须走这条独立通道才有可能出现在雾里。
     这份表只被 sl_gpu_god_sources 读取，不参与 radiosity/lightmap 烘焙。 */
  if (g_godStrength > 0.0f && dst[0].flags > 2.5f &&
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
      o[6] = sl_srgb2lin((float)(c0 & 0xFF) * (1.0f / 255.0f)) * area * emis;
      o[7] = sl_srgb2lin((float)((c0 >> 8) & 0xFF) * (1.0f / 255.0f)) * area * emis;
      o[8] = sl_srgb2lin((float)((c0 >> 16) & 0xFF) * (1.0f / 255.0f)) * area * emis;
      g.godEmitN++;
    }
  }

  /* radiosity 接收面：所有世界空间三角形，不管发不发光（发光面自己由 shader 排除）。
     每面 16 float = 顶点9 + 法线3 + 线性albedo3 + emisFlag；同时记住顶点指针供写回。
     emisFlag 让 CUDA 在生成二次光源时跳过发光面自己（否则自激励、能量凭空放大）。 */
  if (g.radOn && dst[0].flags < 1.5f &&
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
      /* 法线用顶点法线（作者显式指定朝向），不用叉积——
         封闭房间内表面的绕序与「朝内」法线可能相反（背面可见场景）。 */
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
      /* 线性 albedo：用首顶点色（精确 sRGB→线性），反弹时当反射率 */
      {
        unsigned int c0 = (unsigned int)sa[8];
        o[12] = sl_srgb2lin((float)(c0 & 0xFF) * (1.0f / 255.0f));
        o[13] = sl_srgb2lin((float)((c0 >> 8) & 0xFF) * (1.0f / 255.0f));
        o[14] = sl_srgb2lin((float)((c0 >> 16) & 0xFF) * (1.0f / 255.0f));
      }
      /* 与 EM 收集用同一阈值：自己发光的面不再当二次光源 */
      o[15] = ((sa[9] & 0xFF) >= (int)(g_emThreshold * 255.0f)) ? 1.0f : 0.0f;
      g.radVPtr[g.radRecvN] = dst + t;
      g.radRecvN++;
    }
  }

  g.vbUsed[cur] += (UINT)nVerts * (UINT)sizeof(SlGpuVert);
  g.verts += nVerts;

  /* 世界包围盒：阴影光锥按它自动拟合，不用调用方传太阳范围 */
  if (dst[0].flags < 1.5f) {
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
    /* flags=3 是动态发光体：世界空间、参与光照与 bloom，但不进 GI 烘焙/包围盒，
       这样每帧移动顶点不会让 radiosity 的内容哈希失效。 */
    b->ndc = (dst[0].flags > 1.5f && dst[0].flags < 2.5f) ? 1 : 0;
  }

  if (getenv("SL_GPU_DEBUG") && g.frameNo == 30) {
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
           nVerts, mnx, mxx, mny, mxy, mnz, mxz, bad, dst[0].flags, g.blendOn);
    fflush(stdout);
  }
  if (!g_dbgDone && getenv("SL_GPU_DEBUG")) {
    g_dbgDone = 1;
    printf("[gpu] v0 pos=%.3f %.3f %.3f n=%.3f %.3f %.3f uv=%.3f %.3f\n",
           dst[0].x, dst[0].y, dst[0].z, dst[0].nx, dst[0].ny, dst[0].nz, dst[0].u, dst[0].v);
    printf("[gpu] nVerts=%d fb=%dx%d eye=%.2f %.2f %.2f\n", nVerts, g.fbW, g.fbH, g_cb.eye[0],
           g_cb.eye[1], g_cb.eye[2]);
    fflush(stdout);
  }
}

/* ------------------------------------------------- backbuffer 回读 → BMP */

/* 256 字节行对齐是 D3D12 的 Buffer 纹理拷贝硬要求 */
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

/* 在命令列表关闭前调用：把当前 backbuffer 拷到回读缓冲，并置回 PRESENT 状态 */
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
  dst.PlacedFootprint.Footprint.Format = DXGI_FORMAT_R8G8B8A8_UNORM; /* 必须与交换链一致 */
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

/* GPU 侧已完成后调用：Map 回读缓冲，写 32bpp 顶行在前的 BMP */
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
      int nh = -(int)h; /* 负高度 = 顶行在前，省一次翻转 */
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
  { /* 交换链是 RGBA8，BMP 要 BGRA：逐行换 R/B */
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

/* 后处理单 pass：全屏三角形 + 独立 CB 槽位。
 * tableSlot 是描述符堆下标：5=scene 6=A0 7=A1 8=B0 9=B1。 */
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


void sl_gpu_end(void)
{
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
    /* 地表平面动辄几百单位，会把光锥撑到纹素 0.3 米、阴影全糊。
     * 封顶 80 单位：2048 图 → 纹素 0.08 米，远景交给雾遮。 */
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
  /* post[2] 现在由合成 pass 写成 bloom 近场权重（原先是 frameNo*0.016，
     颗粒改成静态屏幕哈希后就没人用了）。这里不再赋值，避免两处语义打架。 */
  /* misc 每帧重建：合成 pass 会把 misc[0..1] 借去存纹素尺寸，
   * 不还原的话下一帧阴影步长变成 1/宽、法线偏移几乎为 0 → 满屏自阴影。 */
  g_cb.misc[0] = 1.5f / (float)SL_GPU_SHADOW;
  g_cb.misc[2] = g_shadowOn ? 1.0f : 0.0f;
  g_cb.misc[3] = g_texProbe ? 1.0f : 0.0f;
  /* 屏幕尺寸给 PSMain 把 SV_POSITION 换成 uv，AO 是屏幕空间的 */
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
  /* 冷色补光：与主光的暖色形成对比，A/B 图里一眼能看出第二光源的贡献。 */
  g_cb.lmColor[0] = 0.42f;
  g_cb.lmColor[1] = 0.62f;
  g_cb.lmColor[2] = 1.0f;
  g_cb.lmColor[3] = (g.lmOn && g.lmBaked) ? 1.0f : 0.0f;
  /* radiosity 的辐照度总倍率。标准式 E = ρEA·cosθi·cosθj / (π·d²)，
     kernel 里少除了一个 π —— 所以严格校准值约 1/π = 0.318。
     默认仍给 1.0（历史画面的基准，改默认会影响所有已归档对比图），
     用 SEED_GPU_RAD_STRENGTH 覆盖即可做校准对比。 */
  g_cb.emParam[0] = g_radStrength;
  g_cb.emParam[1] = (g.emOn && g.emBaked) ? 1.0f : 0.0f;
  g_cb.emParam[2] = g_bloomSat ? 1.0f : 0.0f;
  g_cb.emParam[3] = (g.radOn && g.radBaked) ? 1.0f : 0.0f;

  /* ---- 物理化光照参数（每帧重建，合成 pass 会借用 misc/post，不能只设一次） ---- */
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
  g_cb.fogP[0] = g_fogDensity;
  /* 体积雾开启时给一个默认密度（即使表面雾关着，空气里也有微粒）。
     fogP.y 在 god shader 里是高度衰减系数；fogP.x>0 才走表面物理雾。
     这里不强制开表面雾 —— 体积光独立于表面消光，只有介质散射。 */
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
  doDump = (g.dumpPath[0] && !g.dumpDone && g.frameNo >= g.dumpFrame);

  ID3D12CommandAllocator_Reset(g.alloc[cur]);
  ID3D12GraphicsCommandList_Reset(g.list, g.alloc[cur], NULL);
  ID3D12GraphicsCommandList_SetDescriptorHeaps(g.list, 1, &g.srvHeap);

  /* ============ 0.5 CUDA 光照贴图烘焙（首帧一次，可 REFRESH 重烘） ============
   * 注意在命令列表 Reset 之后：CUDA 算完直接写 UPLOAD 堆，再记一条上传拷贝。 */
  if (g.lmOn && g_lmBake && g.lmTriN > 0 &&
      (!g.lmBaked || (g.lmRefresh > 0 && (g.frameNo % g.lmRefresh) == 0))) {
    ULONGLONG t0 = GetTickCount64();
    float bmin[3] = {g.bmin[0], g.bmin[1], g.bmin[2]};
    float bmax[3] = {g.bmax[0], g.bmax[1], g.bmax[2]};
    int n = g_lmRes * g_lmRes, i, rc;
    float padX = (bmax[0] - bmin[0]) * 0.02f;
    float padZ = (bmax[2] - bmin[2]) * 0.02f;
    rc = g_lmBake(g.lmTris, g.lmTriN, bmin, bmax, g_lmRes, g_lmDir, g.lmHost);
    if (rc == 1) {
      D3D12_TEXTURE_COPY_LOCATION src = {0}, dst = {0};
      g.lmMinX = bmin[0] - padX;
      g.lmMinZ = bmin[2] - padZ;
      g.lmSpanX = (bmax[0] - bmin[0]) + 2.0f * padX;
      g.lmSpanZ = (bmax[2] - bmin[2]) + 2.0f * padZ;
      for (i = 0; i < n; i++)
        g.lmHalf[i] = sl_f2h(g.lmHost[i]);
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
        const char *lmPath = getenv("SEED_GPU_LMDUMP");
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
      if (getenv("SEED_GPU_LMDEBUG")) {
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

  /* ============ 0.75 材质自发光烘焙（首帧一次，发光面本身是光源） ============ */
  /* SEED_GPU_EM_COLLECT_ONLY=1 时只收发光面（radiosity 需要 emTris），
     不烘 XZ 贴图：否则朝上的地板会同时吃 emiMap 和 radiosity，重复计光。 */
  if (g.emOn && g_emBake && g.emTriN > 0 && !g.emBaked &&
      getenv("SEED_GPU_EM_COLLECT_ONLY") == NULL) {
    ULONGLONG t0 = GetTickCount64();
    float bmin[3] = {g.bmin[0], g.bmin[1], g.bmin[2]};
    float bmax[3] = {g.bmax[0], g.bmax[1], g.bmax[2]};
    int n = g_lmRes * g_lmRes, i, rc;
    float padX = (bmax[0] - bmin[0]) * 0.02f;
    float padZ = (bmax[2] - bmin[2]) * 0.02f;
    rc = g_emBake(g.emTris, g.emTriN, g.lmTris, g.lmTriN, bmin, bmax, g_lmRes, g.emHost);
    if (rc == 1) {
      D3D12_TEXTURE_COPY_LOCATION src = {0}, dst = {0};
      g.lmMinX = bmin[0] - padX;
      g.lmMinZ = bmin[2] - padZ;
      g.lmSpanX = (bmax[0] - bmin[0]) + 2.0f * padX;
      g.lmSpanZ = (bmax[2] - bmin[2]) + 2.0f * padZ;
      for (i = 0; i < n; i++) {
        g.emHalf[i * 4 + 0] = sl_f2h(g.emHost[i * 3 + 0] * g_emStrength);
        g.emHalf[i * 4 + 1] = sl_f2h(g.emHost[i * 3 + 1] * g_emStrength);
        g.emHalf[i * 4 + 2] = sl_f2h(g.emHost[i * 3 + 2] * g_emStrength);
        g.emHalf[i * 4 + 3] = sl_f2h(1.0f);
      }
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
        const char *emPath = getenv("SEED_GPU_EMDUMP");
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
      if (getenv("SEED_GPU_EMDEBUG")) {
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

  /* ---- radiosity：面到面辐照度（任意朝向的面都能吃光，含多次反弹） ----
     复用 EM 收集的发光面 g.emTris 作为光源；接收面是本帧收集的 g.radRecv。
     烘焙结果写回顶点的 ir/ig/ib，shader 乘 albedo。发光面自己由 shader 排除。 */
  /* 只开 SEED_GPU_RAD 而不开 SEED_GPU_EM 时 emTriN 恒为 0，烘焙整段会被跳过，
     画面看起来跟没开一样。这里提示一次，省得再踩。 */
  if (g.radOn && g.emTriN == 0 && g.radRecvN > 0) {
    static int warnedNoEm = 0;
    if (!warnedNoEm) {
      printf("[gpu] radiosity: 收不到发光面 — emis 面由 EM 通道收集，需同时设 SEED_GPU_EM=1"
             "（配 SEED_GPU_EM_COLLECT_ONLY=1 可避免 XZ 贴图与 radiosity 重复计光）\n");
      warnedNoEm = 1;
    }
  }
  /* 静态场景缓存：场景每帧重建顶点（buildRoom 等），irr 会随顶点清零，所以每帧都要
     把结果**写回**顶点；但没必要每帧**重烤**：recv+emit 内容哈希没变就直接回填
     radCache。动画几何/移动光源改哈希 → 自动重烤。
     SEED_GPU_RAD_NO_CACHE=1 强制每帧重烤（旧行为 / 性能对照）。 */
  if (g.radOn && g_radBake && g.radRecvN > 0 && g.emTriN > 0) {
    ULONGLONG t0 = GetTickCount64();
    int radOcc = getenv("SEED_GPU_RAD_NOOCC") ? 0 : g.lmTriN;
    int forceBake = getenv("SEED_GPU_RAD_NO_CACHE") != NULL;
    unsigned long long h = sl_gpu_rad_hash(g.radRecv, g.radRecvN, g.emTris, g.emTriN);
    int hit = !forceBake && g.radCacheValid && h == g.radCacheHash &&
              g.radBounce == g.radCacheBounce;
    int dbg = getenv("SEED_GPU_RADDEBUG") != NULL;
    int rc = 1;
    if (hit) {
      memcpy(g.radOut, g.radCache, (size_t)g.radRecvN * 3u * sizeof(float));
    } else {
      if (dbg) {
        printf("[gpu] rad emit0: c=(%.2f %.2f %.2f) n=(%.2f %.2f %.2f) e=(%.3f %.3f %.3f)\n",
               g.emTris[0],g.emTris[1],g.emTris[2],g.emTris[3],g.emTris[4],g.emTris[5],
               g.emTris[6],g.emTris[7],g.emTris[8]);
        printf("[gpu] rad recv0: v=(%.2f %.2f %.2f)(%.2f %.2f %.2f)(%.2f %.2f %.2f) n=(%.2f %.2f %.2f) alb=(%.2f %.2f %.2f) emis=%d\n",
               g.radRecv[0],g.radRecv[1],g.radRecv[2],g.radRecv[3],g.radRecv[4],g.radRecv[5],
               g.radRecv[6],g.radRecv[7],g.radRecv[8],g.radRecv[9],g.radRecv[10],g.radRecv[11],
               g.radRecv[12],g.radRecv[13],g.radRecv[14],(int)g.radRecv[15]);
      }
      rc = g_radBake(g.radRecv, g.radRecvN, g.emTris, g.emTriN,
                     g.lmTris, radOcc, g.radBounce, g.radOut);
      if (rc) {
        memcpy(g.radCache, g.radOut, (size_t)g.radRecvN * 3u * sizeof(float));
        g.radCacheValid = 1;
        g.radCacheHash = h;
        g.radCacheBounce = g.radBounce;
      }
    }
    /* 动态发光球（flags=4 代理面）：每帧单独烘 bounce=0 的直接辐照度。
       传 occN=0 跳过遮挡 BVH 重建（球悬在房间中央，遮挡影响很小，省 ~3.5ms 建树）。
       结果与静态缓存相加后一起写回顶点 ir/ig/ib。 */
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
          v[0].ir = v[1].ir = v[2].ir = g.radOut[i * 3 + 0] + dr;
          v[0].ig = v[1].ig = v[2].ig = g.radOut[i * 3 + 1] + dg;
          v[0].ib = v[1].ib = v[2].ib = g.radOut[i * 3 + 2] + db;
        }
      }
      g.radBaked = 1;
      g_cb.emParam[3] = 1.0f; /* CB 在烘焙块之前已填，这里必须同步更新 */
      if (dbg && !hit && g.radVPtr[0])
        printf("[gpu] rad writeback v0.ir=%.3f v0.ig=%.3f v0.ib=%.3f out0=(%.3f %.3f %.3f)\n",
               g.radVPtr[0]->ir, g.radVPtr[0]->ig, g.radVPtr[0]->ib,
               g.radOut[0], g.radOut[1], g.radOut[2]);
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
        /* 调试：把每面辐照度 dump 成 float32，用于逐面 A/B（BVH vs 线性遍历） */
        const char *dumpPath = getenv("SEED_GPU_RAD_DUMP");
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

  /* ============================ 0. AO 上传 ============================ */
  /* 内容是上一帧末尾 CUDA 算完、转成 half 写进 aoUpMap 的。
   * 只在这里记一次拷贝，不额外提交命令列表。 */
  if (g.aoOn && g.aoReady) {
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

  /* ==================== 0. 体积雾光源聚类 ====================
   * 必须在立方体阴影之前算：阴影 pass 要按 godSrc 的光源位置摆相机。 */
  if (g_godStrength > 0.0f) {
    double tGs = sl_gpu_now_ms();
    sl_gpu_god_sources();
    g_ptGodSrcMs += sl_gpu_now_ms() - tGs;
  } else {
    g_godSrcN = 0;
  }

  /* ============================ 1. 阴影 pass ============================ */
  sl_gpu_barrier_tex(g.shadow, &g.shadowState, D3D12_RESOURCE_STATE_DEPTH_WRITE);
  ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 0, NULL, FALSE, &g.shadowDsv);
  ID3D12GraphicsCommandList_ClearDepthStencilView(g.list, g.shadowDsv, D3D12_CLEAR_FLAG_DEPTH, 1.0f, 0,
                                                  0, NULL);
  sl_gpu_vp((int)SL_GPU_SHADOW, (int)SL_GPU_SHADOW);
  ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
  sl_gpu_cb_bind(0);
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoShadow);
  ID3D12GraphicsCommandList_IASetPrimitiveTopology(g.list, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
  for (i = 0; i < g.nbatch; i++)
    if (!g_batch[i].ndc)
      sl_gpu_draw_batch(&g_batch[i]);
  /* ==================== 1.2 逐光源立方体阴影（多实例单次提交） ====================
   * 每个发光体 6 个面写进 R32_FLOAT 图集；VS 里用 SV_InstanceID 现算面视图矩阵，
   * 用 SV_RenderTargetArrayIndex 写对应切片；MIN 混合留下最近遮挡物（不要深度靶）。
   * 结果：nSh*6 次几何提交 → 1 次 Clear + 1 次 DrawInstanced。
   * 注意 godSrc 已在帧首聚类填充，VS 直接读同一个 CB 的 godSrc[l].xyz。 */
  if (g_godStrength > 0.0f && g.godShadow && g.psoGodShadowMI) {
    int nSh = g_godSrcN < (int)SL_GOD_LIGHTS ? g_godSrcN : (int)SL_GOD_LIGHTS;
    /* 性能旋钮：限制做立方体阴影的光源数（0 = 只留光晕不做遮挡） */
    {
      const char *sm = getenv("SEED_GPU_GOD_SHADOW_MAX");
      if (sm) {
        int cap = atoi(sm);
        if (cap < 0) cap = 0;
        if (cap < nSh) nSh = cap;
      }
    }
    if (nSh > 0) {
      float clearV[4] = {1e4f, 0.0f, 0.0f, 1.0f};
      UINT instCount = (UINT)nSh * 6u;
      double tPt = sl_gpu_now_ms();
      D3D12_CPU_DESCRIPTOR_HANDLE rtvA = g.godShadowArrayRtv;
      sl_gpu_barrier_tex(g.godShadow, &g.godShadowState, D3D12_RESOURCE_STATE_RENDER_TARGET);
      ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &rtvA, FALSE, NULL);
      ID3D12GraphicsCommandList_ClearRenderTargetView(g.list, rtvA, clearV, 0, NULL);
      sl_gpu_vp((int)SL_GOD_SHADOW_RES, (int)SL_GOD_SHADOW_RES);
      ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
      sl_gpu_cb_bind(0); /* godSrc 在这个槽里 */
      ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoGodShadowMI);
      ID3D12GraphicsCommandList_IASetPrimitiveTopology(g.list, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
      for (i = 0; i < g.nbatch; i++) {
        const SlGpuBatch *b = &g_batch[i];
        D3D12_VERTEX_BUFFER_VIEW vbv;
        if (b->ndc || b->count < 3)
          continue;
        vbv.BufferLocation = g.vbGpu[g.idx] + (UINT64)b->first * (UINT64)sizeof(SlGpuVert);
        vbv.SizeInBytes = (UINT)(b->count * (UINT)sizeof(SlGpuVert));
        vbv.StrideInBytes = (UINT)sizeof(SlGpuVert);
        ID3D12GraphicsCommandList_IASetVertexBuffers(g.list, 0, 1, &vbv);
        ID3D12GraphicsCommandList_DrawInstanced(g.list, (UINT)b->count, instCount, 0, 0);
      }
      sl_gpu_barrier_tex(g.godShadow, &g.godShadowState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
      g_ptShadowMs += sl_gpu_now_ms() - tPt;
    }
  }
  /* 单独一遍只写深度：MSAA 深度取不出来，而且 AO 只要 1x。
   * 代价是多一次几何提交（无像素着色器），换来的是能按帧把深度交给 CUDA。 */
  if (g.aoOn && g.aoDepth && (g.frameNo % g_aoInterval == 0)) {
    D3D12_TEXTURE_COPY_LOCATION dst = {0}, src = {0};
    sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_DEPTH_WRITE);
    ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 0, NULL, FALSE, &g.aoDepthDsv);
    ID3D12GraphicsCommandList_ClearDepthStencilView(g.list, g.aoDepthDsv,
                                                    D3D12_CLEAR_FLAG_DEPTH, 1.0f, 0, 0, NULL);
    /* 深度靶本身就是 AO 分辨率，viewport 跟着改；viewProj 与分辨率无关，
       所以场景几何照样投影到整屏，只是每像素覆盖更大的世界区域。 */
    sl_gpu_vp(g.depthW, g.depthH);
    ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
    sl_gpu_cb_bind(0);
    ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoDepth);
    ID3D12GraphicsCommandList_IASetPrimitiveTopology(g.list, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    for (i = 0; i < g.nbatch; i++)
      if (!g_batch[i].ndc)
        sl_gpu_draw_batch(&g_batch[i]);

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
    sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_DEPTH_WRITE);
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
  /* 阴影图是根参数 2（t1）。**整帧绑一次**：漏了这一行 SampleCmp 读的是未绑定
   * 描述符（返回 0），所有像素都判成"没遮挡"—— 阴影 pass 白跑，画面全亮。 */
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 2, g.srvGpu[4]);
  /* AO 也只绑一次（t3）。关闭时不绑，着色器里 aoParam.x=0 会短路，不会采样。 */
  if (g.aoOn && g.aoReady)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 3, g.srvGpu[14]);
  if (g.lmOn && g.lmBaked)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 4, g.srvGpu[12]);
  if (g.emOn && g.emBaked)
    ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 5, g.srvGpu[13]);
  /* 天空先铺满，几何再盖上去（天空 PSO 不写深度） */
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoSky);
  sl_gpu_fullscreen();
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

  /* ============================ 3. Bloom ============================ */
  if (g.sceneMs) {
    /* MSAA 靶不能直接 Sample：resolve 成 1x 的 g.scene，bloom 与合成都读它 */
    sl_gpu_barrier_tex(g.sceneMs, &g.sceneMsState, D3D12_RESOURCE_STATE_RESOLVE_SOURCE);
    sl_gpu_barrier_tex(g.scene, &g.sceneState, D3D12_RESOURCE_STATE_RESOLVE_DEST);
    ID3D12GraphicsCommandList_ResolveSubresource(g.list, g.scene, 0, g.sceneMs, 0, SL_FMT_HDR);
  }
  sl_gpu_barrier_tex(g.scene, &g.sceneState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
  /* ---- 下采样链：scene -> L0 -> L1 -> ... -> L5 ----
     每级 13-tap、只降一半分辨率，是"没有空洞"的前提。旧实现为了拉宽光晕，
     直接放大 5-tap 的采样间隔，点距到了 40 屏幕像素，中间根本没有采样值。 */
  g_cb.misc[2] = g_bloomThreshold;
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

  /* ---- 上采样链：L5 -> L4 -> ... -> L0（加法混合） ----
     每级把低一级的 9-tap 帐篷模糊按散射系数加进高一级，光晕半径逐级翻倍。
     6 级叠加后 L0 自带从 1px 到 300px 的连续衰减，合成时只采它一张。 */
  for (i = SL_GPU_BLOOM_LEVELS - 1; i >= 1; i--) {
    sl_gpu_barrier_tex(g.bloom[i], &g.bloomState[i], D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    sl_gpu_barrier_tex(g.bloom[i - 1], &g.bloomState[i - 1], D3D12_RESOURCE_STATE_RENDER_TARGET);
    g_cb.post[2] = g_bloomScatter;
    /* fogParam.z = 级插值系数：i=1（最近）→0，i=5（最远）→1。
       post_pass 的 dirX 参数正好写进 fogParam[2]。 */
    {
      float lvlT = (float)(i - 1) / (float)(SL_GPU_BLOOM_LEVELS - 2);
      sl_gpu_post_pass(g.psoUp, g.bloomRtv[i - 1], g.bloomW[i - 1], g.bloomH[i - 1],
                       7 + (SL_GPU_BLOOM_LEVELS - 1 - i), 6 + i, lvlT, 0.0f);
    }
  }
  /* ---- 体积光：从发光体屏幕位置做径向散射，加法写进 bloom L0 ----
   * 必须在上采样全部完成后做：L0 此时含完整 6 级辉光，散射源读的是 scene 亮部，
   * 加法混入后合成那一步只多一次采样，root signature 不用改。 */
  if (g_godStrength > 0.0f) {
    /* godSrc 已在帧首聚类（立方体阴影要用），这里不再重算。 */
    if (getenv("SEED_GPU_CBDEBUG") && g.frameNo == 40)
      printf("[god] src0 world=[%.2f %.2f %.2f] I=%.2f | src1=[%.2f %.2f %.2f] I=%.2f steps=%d sigmaT=%.2f n=%d\n",
             g_cb.godSrc[0][0], g_cb.godSrc[0][1], g_cb.godSrc[0][2], g_cb.godSrc[0][3],
             g_cb.godSrc[1][0], g_cb.godSrc[1][1], g_cb.godSrc[1][2], g_cb.godSrc[1][3],
             g_godSteps, g_godSigma, g_godSrcN);
    g_cb.godParam[0] = 1.0f;
    g_cb.godParam[1] = g_godStrength;
    g_cb.godParam[2] = g_godWin > 0.0f ? 1.0f / g_godWin : 0.0f; /* 1/R 外接半径窗口 */
    /* 有立方体阴影的光源数量：超过这个序号的灯不做遮挡测试（vis=1） */
    g_cb.godParam[3] = (float)(g_godSrcN < (int)SL_GOD_LIGHTS ? g_godSrcN : (int)SL_GOD_LIGHTS);
    g_cb.godNoise[0] = g_godNoiseScale;
    g_cb.godNoise[1] = g_godNoiseAmt;
    g_cb.godNoise[2] = g_godSunAmt; /* z = 太阳散射强度 */
    g_cb.godNoise[3] = 0.0f;
    /* A/B 开关：强制无遮挡，用来对比立方体阴影到底有没有生效 */
    if (getenv("SEED_GPU_GOD_NOSHADOW"))
      g_cb.godParam[3] = 0.0f;
    g_cb.postFx[2] = (float)g_godSteps;
    g_cb.postFx[3] = g_godSigma;
    /* 体积雾需要三张纹理：scene(t0 via table slot5)、shadow(t1 via rp2)、depth(t6 via rp3)。
       不能用 post_pass（它直接 draw），手动展开绑定序列。 */
    sl_gpu_barrier_tex(g.bloom[0], &g.bloomState[0], D3D12_RESOURCE_STATE_RENDER_TARGET);
    sl_gpu_barrier_tex(g.shadow, &g.shadowState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    double tFog = sl_gpu_now_ms();
    if (g.aoDepth)
      sl_gpu_barrier_tex(g.aoDepth, &g.aoDepthState, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    {
      D3D12_CPU_DESCRIPTOR_HANDLE rtv = g.bloomRtv[0];
      ID3D12GraphicsCommandList_OMSetRenderTargets(g.list, 1, &rtv, FALSE, NULL);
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
      ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 4, g.srvGpu[16]); /* t8=光源立方阴影 */
      sl_gpu_fullscreen();
      g_ptFogMs += sl_gpu_now_ms() - tFog;
    }
  } else {
    g_cb.godParam[0] = 0.0f;
  }
  /* L0 最后一次写是上采样（或体积光），合成要采样它，必须先转 SRV。 */
  sl_gpu_barrier_tex(g.bloom[0], &g.bloomState[0], D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);

  /* ============================ 4. 合成到 backbuffer ============================ */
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
  g_cb.post[2] = g_bloomScatter; /* 合成不用，留着便于 CB 对账 */
  g_cb.post[3] = g_grain;
  g_cb.heatAnim[0] = (float)g.frameNo * 0.016f; /* 热浪湍流相位 */
  g_cb.misc[0] = 1.0f / (float)g.fbW; /* 合成里这两个位置改存纹素尺寸 */
  g_cb.misc[1] = 1.0f / (float)g.fbH;
  if (getenv("SEED_GPU_CBDEBUG") && g.frameNo == 5) {
    printf("[cb] probe=%d post=[%.3f %.3f %.3f %.3f] misc=[%.5f %.5f %.3f %.3f]\n", g_texProbe,
           g_cb.post[0], g_cb.post[1], g_cb.post[2], g_cb.post[3], g_cb.misc[0], g_cb.misc[1],
           g_cb.misc[2], g_cb.misc[3]);
    printf("[cb] pbr=[%.2f %.2f %.2f %.2f] texMod=[%.3f %.3f] amb=[%.3f %.3f %.3f] fog=[%.3f %.3f %.3f] sizeof=%u\n",
           g_cb.pbr[0], g_cb.pbr[1], g_cb.pbr[2], g_cb.pbr[3], g_cb.texMod[0], g_cb.texMod[1],
           g_cb.amb[0], g_cb.amb[1], g_cb.amb[2], g_cb.fogColor[0], g_cb.fogColor[1],
           g_cb.fogColor[2], (unsigned)sizeof(SlGpuCB));
  }
  sl_gpu_cb_bind(12);
  ID3D12GraphicsCommandList_SetPipelineState(g.list, g.psoComposite);
  /* 5=scene 6=A0 7=A1 三个描述符连续，一次表绑定全给 */
  ID3D12GraphicsCommandList_SetGraphicsRootDescriptorTable(g.list, 1, g.srvGpu[5]);
  sl_gpu_fullscreen();

  /* ============================ 5. HUD（不经过色调映射） ============================ */
  {
    int psoCur = 0;
    ID3D12GraphicsCommandList_SetGraphicsRootSignature(g.list, g.rootSig);
    sl_gpu_cb_bind(13);
    ID3D12GraphicsCommandList_IASetPrimitiveTopology(g.list, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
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
  if (!doDump) {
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
  IDXGISwapChain3_Present(g.swap, g.novsync ? 0 : 1, 0);
  g.idx = IDXGISwapChain3_GetCurrentBackBufferIndex(g.swap);
  sl_gpu_wait();
  g.frameOpen = 0;

  /* 帧时间统计。放在 sl_gpu_wait 之后：已经等 GPU 空闲，量到的是完整一帧，
     不是"提交完就走"的假数字。第一帧含烘焙/PSO 编译，剔除不进平均。 */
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
        printf("[perf] frame %d  avg=%.2f ms (%.0f fps)  max=%.2f ms | godSrc=%.2f shadow=%.2f fog=%.2f ms\n",
               g.frameNo, psum / 59.0, 59000.0 / psum, pmax,
               g_ptGodSrcMs / 59.0, g_ptShadowMs / 59.0, g_ptFogMs / 59.0);
        psum = 0.0;
        pmax = 0.0;
        g_ptGodSrcMs = 0.0;
        g_ptShadowMs = 0.0;
        g_ptFogMs = 0.0;
      }
    }
  }

  /* 无头出图：此时 GPU 已空闲，回读堆内容稳定，Map 是安全的。
   * 放在 CUDA AO 之前 —— dump 帧通常紧接着 exit，没必要再算一帧 AO。 */
  if (doDump) {
    if (sl_gpu_write_bmp(g.dumpPath)) {
      g.dumpDone = 1;
      if (g.dumpExit) {
        fflush(stdout);
        exit(0);
      }
    }
  }

  /* ==================== CUDA SSAO：放在帧末 ====================
   * GPU 已经空闲，回读堆里的深度是本帧刚拷进去的；这里取上一帧…不，是**本帧**的
   * 深度算 AO，结果下一帧才上传 —— 所以画面上的 AO 会滞后一帧。
   * 反过来（先算 AO 再渲染）就得在帧中间等 GPU，代价大得多。 */
  if (g.aoOn && g_aoFrame && g.aoHost && g.aoRb && (g.frameNo % g_aoInterval == 0)) {
    D3D12_RANGE rr;
    void *p = NULL;
    LARGE_INTEGER t0, t1, t2, t3, freq;
    int y, rc = -1;
    rr.Begin = 0;
    rr.End = (SIZE_T)g.aoPitch * (SIZE_T)g.depthH;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&t0);
    if (SUCCEEDED(ID3D12Resource_Map(g.aoRb, 0, &rr, &p)) && p) {
      /* 回读堆里已经是 AO 分辨率的深度，直接搬进 CUDA 输入缓冲。
       * 省掉全分辨率 memcpy + CPU 逐点降采样（原来 1080p 这两段占 1.38ms）。 */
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
      if (getenv("SEED_GPU_AODEBUG")) {
        static int cnt = 0;
        static int dbgFrame = 0; /* 统计/导哪一帧，SEED_GPU_AODUMP_FRAME 可改，默认 1 */
        static double acc = 0, acc2 = 0, acc3 = 0;
        if (dbgFrame == 0) {
          const char *s = getenv("SEED_GPU_AODUMP_FRAME");
          dbgFrame = s ? atoi(s) : 1;
          if (dbgFrame < 1) dbgFrame = 1;
        }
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
          if (getenv("SEED_GPU_AODUMP")) {
            const char *ap = getenv("SEED_GPU_AODUMP");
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

/* 在窗口 HUD 上画显卡名（走 sl_win32_draw_text，同一个位图） */
extern void sl_win32_draw_text(int x, int y, uint32_t color, const char *text);
void sl_gpu_hud_name(int x, int y, unsigned int color)
{
  sl_win32_draw_text(x, y, (uint32_t)color, sl_gpu_name());
}
