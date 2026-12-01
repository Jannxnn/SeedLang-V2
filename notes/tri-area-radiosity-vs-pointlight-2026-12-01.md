# radiosity 点光源近似导致条状灯光斑失真：三角形面积分修复（2026-12-01）

项目：SeedLang / Seed-three 3D 引擎（G:/Seed）
前篇：知识库《霓虹灯真实发光原理与条状拱廊实现》《gpu.radiosity 语言层入口》《自动曝光测光 bug 亮部百分位修复》
交付图：`scratch/nb/face_fix_deliver.png`（固定曝光前后）、`scratch/nb/zoom_left.png`（虚线放大）、`scratch/nb/show1.png`（镜像靶诊断）

## 结论先行

用户反馈：「灯是条状的，理应整条自发光；光斑效果对不上形状；左侧有多余灯效。」

定位出两个独立问题：

1. **光斑形状失真（已修）**：radiosity 把每个发光三角形收缩成质心点光源，用 `1/d²` 衰减。条状灯切成 N 个三角面 → N 个离散点 → 墙上/地面光斑是点串，跟灯的条状形状对不上。修复：原始发光面改用三角形 Lambert 面积分，只有 bounce 后的二次光源仍用点近似。
2. **左侧多余灯效 + 虚线灯管（未修）**：侧墙平面反射的系统性 bug。关 `NC_REFLECT` 即消失；镜像靶里几乎没有霓虹灯，反射内容错位。这是前篇「地板反射 slice0 无内容」的同类问题，两轮定位都卡在镜像 pass 的 viewProj 改动传导不到靶内容。

## 1. 光斑形状根因（A/B 铁证）

固定曝光 `NB_AE=0 NB_EXPO=12000`：

| 配置 | 墙面光斑 | 说明 |
|---|---|---|
| 基准（radiosity on） | 竖条色带 + 地面大块色斑 | 光斑全部来自 radiosity |
| `NC_BLOOM=0` | 与基准逐字节相同 | bloom 对墙面光斑零贡献 |
| `SEED_GPU_RAD=0` | 墙全黑，只有灯管自身 | radiosity 是唯一照明来源 |
| `NC_EMIS=0` | 墙全黑，只剩管芯 | 发光面是唯一光源 |

诊断关键：CUDA `slm_rad_bake` 收到的 emit 是 9-float「质心 + 法线 + 线性rgb×面积×emis」，`rad_kernel` 里用 `w = nl*nr/d²`。而真正的 Lambert 面积分 `tri_irradiance` 只在 XZ 烘焙路径存在，物理模式 `xzK=0` 又把它关掉了 —— 所以墙面/地面照明 100% 走点光源。

## 2. 修复（可回滚，都是新增）

- `tools/clc/seed_lightmap.cu`：
  - 新增泛化 `tri_irradiance_n(v, px,py,pz, nx,ny,nz)`：把原 `tri_irradiance` 的固定 +Y 接收法线换成 `dot(n_rec, cross)`，支持墙面/天花板任意朝向。
  - 新增 `rad_face_kernel`：对原始发光面用面积分，`q[9..11]` 是 radiance，闭合式 E 已含面积不再乘 area；支持遮挡 BVH、单面/双面。
  - 新增 device 缓冲 `g_dRadFace` + 导出 `slm_rad_bake_face(recv,recvN,emit,emitN,face,faceN,occ,occN,bounce,out)`。`b=0` 走面积分，`b>=1` 二次光源仍点近似。
  - host 单面开关用 `s_radSingleSidedHost` 镜像（CUDA device 变量不能在 host 直接读）。
- `tools/clc/sl_gpu_rt.c`：新增 `g_radBakeFace` 函数指针，加载 `slm_rad_bake_face`；缺符号自动回退旧 `g_radBake`。`SEED_GPU_RAD_POINT=1` 强制旧路径 A/B。
- 迁移前 DLL 340992 → 388096 字节。

### CUDA DLL 重建配方（沙箱坑）

`vcvars64.bat` 调 `reg.exe` 被安全策略禁止。手动设环境变量：

```bash
MSVC="/c/Program Files/Microsoft Visual Studio/2022/Community/VC/Tools/MSVC/14.38.33130"
SV="10.0.22621.0"
export INCLUDE="<MSVC>/include;<SDK>/Include/$SV/ucrt;<SDK>/Include/$SV/shared;<SDK>/Include/$SV/um"
export LIB="<MSVC>/lib/x64;<SDK>/Lib/$SV/ucrt/x64;<SDK>/Lib/$SV/um/x64"
export PATH="$MSVC/bin/Hostx64/x64:/c/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.2/bin:$PATH"
nvcc -O3 -arch=sm_86 --shared -Xcompiler=-utf-8 -o tools/clc/seed_lightmap.dll tools/clc/seed_lightmap.cu
```

## 3. 验证

- 新编译 DLL 在未启用面光源时与旧 DLL **逐字节一致**（diff mean=0）——基线可复现。
- 固定曝光 A/B（点光源 vs 面光源）：diff mean 6.58/6.12/6.34（全屏），mean 64.2→70.3。
- 默认 AE 下 diff 仅 0.77 —— AE 75 百分位测光把面光源的亮度增益又自适应抵消了；这是已知反馈行为，不是 bug。
- 门禁：`npm test` 全过、`npm run verify:clc-win32` OK。
- 回滚：`SEED_GPU_RAD_POINT=1` 退回旧路径；或直接换回备份 DLL。

## 4. 未修：左侧虚线拱 = 平面反射系统性 bug

- `NC_REFLECT=0` → 虚线拱完全消失；开反射 → 出现。确认是反射，不是 radiosity/bloom。
- 放大图 `zoom_left.png`：反射里的拱是断续虚线、管芯中间黑；主画面里的拱是连续实心亮条。
- 直接显示镜像靶 slice1（`show1.png`）：靶里**几乎没有霓虹灯**，只有左半一个白色墙体楔形 —— 反射采样的内容错位。
- 试过且**无效、已回滚**：① `SL_MIRROR_DIV` 2→1 全分辨率靶（虚线变双线但仍断续）；② `MirrorFetch` max + 均值混合（亮点变粗但仍虚线）；③ 全屏强制输出 slice0/slice1 诊断。
- 判断：与上一轮「地板 slice0 无内容」是同一类问题；镜像 pass 的 viewProj 改动传导不到靶内容。下轮若继续，应从 C 侧把 mirror texture 回读存 BMP，而不是在 shader 侧打标记 —— 那几轮已证明改 viewProj 对靶内容零影响。

## 5. 纪律

用户明确反对「绕开，特意做效果」。本轮没在 seed 里堆假光、没关 AE 掩盖问题，而是修引擎光照积分的根因（点光源 → 面积分）。反射问题两轮未解，如实标注未修，不拿视觉 patch 冒充修好。

备份：`seed_lightmap.cu.bak-facesrc-20261201`、`sl_gpu_rt.c.bak-facesrc-20261201`、`seed_lightmap.dll.bak-beforeface-20261201`。
