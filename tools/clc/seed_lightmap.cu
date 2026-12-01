// SeedLang 混合渲染（路线 B）：CUDA 烘焙 world-space 光照贴图。
//
// 不是屏幕空间近似：宿主在 sl_gpu_mesh() 里把世界空间三角形的顶点留一份主机副本，
// 烘焙时一次拷进 GPU；kernel 对每张 lightmap texel 从地面朝「补光方向」发射一条
// 射线，与所有三角形做 Möller-Trumbore 求交。命中 = 阴影，未命中 = 受光；
// 再经两趟可分离模糊得到软阴影，输出 R16_FLOAT 给 D3D12 当第二光源采样。
//
// 边界仍是 DLL 的 C ABI：MinGW exe 用 LoadLibrary + GetProcAddress 调这里，
// 只传裸指针和标量。已验证环境：RTX 3080 / CUDA 13.2 / sm_86。
//
// 一次性烘焙（首帧），不是每帧计算；相机移动不需要重烘，场景几何变了才重烘
// （SEED_GPU_LM_REFRESH=<帧数> 可强制间隔重烘）。

#include <cuda_runtime.h>
#include <vector_functions.h>
#include <vector_types.h>
#include <math_constants.h>
#include <stdio.h>
#include <math.h>
#include <unordered_map>
#include <vector>
#include <algorithm>

#define SLM_MAX_TRIS 200000
/* radiosity 的动态光源记录步长：0..5 中心+法线，6..8 线性rgb×面积，
   9 = 等效半径 R（0 = 点光源模型，逐位兼容旧公式）。 */
#define SLM_EMIT_STRIDE 10

static float *g_dTri = NULL;   // triCount * 9 floats（三个顶点）
static float *g_dBox = NULL;   // triCount * 4 floats：minX, maxX, minZ, maxY
static float *g_dRaw = NULL;
static float *g_dTmp = NULL;
static float *g_dOut = NULL;
static int g_cap = 0;
static int g_lastErr = 0;

extern "C" __declspec(dllexport) const char *slm_info(void)
{
  return "CUDA lightmap bake (triangle raycast + separable blur)";
}

extern "C" __declspec(dllexport) int slm_last_error(void) { return g_lastErr; }

static int ensure(int triCount, int res)
{
  int n = res * res;
  if (triCount > SLM_MAX_TRIS || triCount < 1) { g_lastErr = 7; return 0; }
  if (triCount > g_cap) {
    cudaFree(g_dTri);
    cudaFree(g_dBox);
    g_cap = triCount;
    if (cudaMalloc((void **)&g_dTri, (size_t)g_cap * 9 * sizeof(float)) != cudaSuccess ||
        cudaMalloc((void **)&g_dBox, (size_t)g_cap * 4 * sizeof(float)) != cudaSuccess) {
      g_lastErr = 1;
      return 0;
    }
  }
  if (cudaMalloc((void **)&g_dRaw, (size_t)n * sizeof(float)) != cudaSuccess ||
      cudaMalloc((void **)&g_dTmp, (size_t)n * sizeof(float)) != cudaSuccess ||
      cudaMalloc((void **)&g_dOut, (size_t)n * sizeof(float)) != cudaSuccess) {
    g_lastErr = 2;
    return 0;
  }
  g_lastErr = 0;
  return 1;
}

static void release_tmp(void)
{
  cudaFree(g_dRaw); g_dRaw = NULL;
  cudaFree(g_dTmp); g_dTmp = NULL;
  cudaFree(g_dOut); g_dOut = NULL;
}

// Möller-Trumbore。起点已在地表之上；射线朝第二光源方向。
// box = (minX, maxX, minZ, maxY)：起点之上且朝上就挡不住光（地面属这一类），
// 横向只在 min 侧做粗剔除，max 侧交给精确求交，避免多占一份缓冲。
__global__ void bake_kernel2(const float *tris, const float *box, int triCount,
                             float minX, float minZ, float spanX, float spanZ,
                             float rayY, float dx, float dy, float dz, float hr,
                             float *out, int res)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= res || y >= res) return;

  float px = minX + (x + 0.5f) * spanX / (float)res;
  float pz = minZ + (y + 0.5f) * spanZ / (float)res;
  float best = CUDART_INF_F;

  for (int t = 0; t < triCount; t++) {
    const float *b = box + t * 4;
    if (b[3] <= rayY + 0.02f) continue;                // 整个三角形在起点下方
    // 斜射光的横向影响力 = 三角形高度 × 水平/垂直比；按这个放宽粗剔除，
    // 否则高墙投下的长影会被裁掉（冒烟测试里 5m 墙在 x=-4 的影子被误剔）。
    float reach = (b[3] - rayY) * hr + 2.0f;
    if (reach < 0.0f) reach = 2.0f;
    if (px < b[0] - reach || px > b[1] + reach || pz < b[2] - reach) continue;

    const float *v = tris + t * 9;
    float e1x = v[3] - v[0], e1y = v[4] - v[1], e1z = v[5] - v[2];
    float e2x = v[6] - v[0], e2y = v[7] - v[1], e2z = v[8] - v[2];
    // pv = d cross e2
    float pvx = dy * e2z - dz * e2y;
    float pvy = dz * e2x - dx * e2z;
    float pvz = dx * e2y - dy * e2x;
    float det = e1x * pvx + e1y * pvy + e1z * pvz;
    if (fabsf(det) < 1e-7f) continue;
    float inv = 1.0f / det;
    float tvx = px - v[0], tvy = rayY - v[1], tvz = pz - v[2];
    float u = (tvx * pvx + tvy * pvy + tvz * pvz) * inv;
    if (u < -1e-4f || u > 1.0001f) continue;
    // qv = tv cross e1
    float qvx = tvy * e1z - tvz * e1y;
    float qvy = tvz * e1x - tvx * e1z;
    float qvz = tvx * e1y - tvy * e1x;
    float vv = (dx * qvx + dy * qvy + dz * qvz) * inv;
    if (vv < -1e-4f || u + vv > 1.0001f) continue;
    float dist = (e2x * qvx + e2y * qvy + e2z * qvz) * inv;
    if (dist > 1e-3f && dist < best) best = dist;
  }
  out[y * res + x] = (best < CUDART_INF_F * 0.5f) ? 0.0f : 1.0f;
}

// 5 tap 可分离模糊：硬边太锯齿，1 纹素半径够软，又不把接触暗部糊没。
__global__ void blur_h(const float *src, float *dst, int res)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= res || y >= res) return;
  float s = 0.0f;
  #pragma unroll
  for (int k = -2; k <= 2; k++) {
    int xx = x + k;
    s += src[y * res + (xx < 0 ? 0 : (xx >= res ? res - 1 : xx))];
  }
  dst[y * res + x] = s * 0.2f;
}

__global__ void blur_v(const float *src, float *dst, int res)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= res || y >= res) return;
  float s = 0.0f;
  #pragma unroll
  for (int k = -2; k <= 2; k++) {
    int yy = y + k;
    s += src[(yy < 0 ? 0 : (yy >= res ? res - 1 : yy)) * res + x];
  }
  dst[y * res + x] = s * 0.2f;
}

extern "C" __declspec(dllexport) int slm_bake(const float *tris, int triCount,
                                              const float *bmin, const float *bmax,
                                              int res, const float *toLight,
                                              float *out)
{
  g_lastErr = 0;
  if (!tris || !bmin || !bmax || !out || res < 8 || triCount < 1) { g_lastErr = 3; return 0; }
  if (!ensure(triCount, res)) return 0;

  static float s_box[4 * SLM_MAX_TRIS];
  for (int t = 0; t < triCount; t++) {
    const float *v = tris + t * 9;
    s_box[t * 4 + 0] = fminf(fminf(v[0], v[3]), v[6]);
    s_box[t * 4 + 1] = fmaxf(fmaxf(v[0], v[3]), v[6]);
    s_box[t * 4 + 2] = fminf(fminf(v[2], v[5]), v[8]);
    s_box[t * 4 + 3] = fmaxf(fmaxf(v[1], v[4]), v[7]); // maxY
  }

  if (cudaMemcpy(g_dTri, tris, (size_t)triCount * 9 * sizeof(float), cudaMemcpyHostToDevice) != cudaSuccess ||
      cudaMemcpy(g_dBox, s_box, (size_t)triCount * 4 * sizeof(float), cudaMemcpyHostToDevice) != cudaSuccess) {
    g_lastErr = 4; release_tmp(); return 0;
  }

  float padX = (bmax[0] - bmin[0]) * 0.02f;
  float padZ = (bmax[2] - bmin[2]) * 0.02f;
  float minX = bmin[0] - padX;
  float minZ = bmin[2] - padZ;
  float spanX = (bmax[0] - bmin[0]) + 2.0f * padX;
  float spanZ = (bmax[2] - bmin[2]) + 2.0f * padZ;
  float rayY = bmin[1] + 0.12f;
  float dl = sqrtf(toLight[0] * toLight[0] + toLight[1] * toLight[1] + toLight[2] * toLight[2]);
  if (dl < 1e-5f) dl = 1.0f;
  float dx = toLight[0] / dl, dy = toLight[1] / dl, dz = toLight[2] / dl;
  if (dy < 0.05f) dy = 0.05f;

  dim3 blk(16, 16);
  dim3 grd((res + 15) / 16, (res + 15) / 16);
  float hr = sqrtf(dx * dx + dz * dz) / fmaxf(dy, 0.05f);
  bake_kernel2<<<grd, blk>>>(g_dTri, g_dBox, triCount, minX, minZ, spanX, spanZ,
                             rayY, dx, dy, dz, hr, g_dRaw, res);
  blur_h<<<grd, blk>>>(g_dRaw, g_dTmp, res);
  blur_v<<<grd, blk>>>(g_dTmp, g_dOut, res);
  if (cudaMemcpy(out, g_dOut, (size_t)res * res * sizeof(float), cudaMemcpyDeviceToHost) != cudaSuccess) {
    g_lastErr = 5; release_tmp(); return 0;
  }
  cudaError_t e = cudaGetLastError();
  release_tmp();
  if (e != cudaSuccess) { g_lastErr = 6; return 0; }
  return 1;
}

// ---------------------------------------------------------------------------
// 材质自发光：把发光三角形当作面光源，积分到地面 texel 的 RGB 辐照度。
// 每个发光面在宿主侧已折叠为 9 float：中心 xyz / 法线 xyz / 线性rgb×面积×emis。
// 与方向光烘焙共用遮挡三角形集合（g_dTri 由 slm_bake 准备，这里单独拷一份）。
// ---------------------------------------------------------------------------

static float *g_dEmit = NULL;   // emitN * 9 floats
static float *g_dERaw = NULL;   // res*res*3
static float *g_dETmp = NULL;
static float *g_dEOut = NULL;
static int g_eCap = 0;
static int g_eRes = 0;          // 已分配缓冲对应的分辨率；0 = 未分配

static void release_emis_tmp(void);

static int ensure_emis(int emitN, int res)
{
  int n = res * res;
  if (emitN < 1) { g_lastErr = 20; return 0; }
  if (emitN > g_eCap) {
    cudaFree(g_dEmit);
    g_eCap = emitN;
    if (cudaMalloc((void **)&g_dEmit, (size_t)g_eCap * 9 * sizeof(float)) != cudaSuccess) {
      g_lastErr = 21; return 0;
    }
  }
  /* 逐帧重烤（refresh>0）时不能每次 malloc/free：cudaMalloc 是同步的，
     每帧 9MB 分配/释放会带来 1~4 秒的偶发尖峰。按分辨率缓存复用。 */
  if (g_eRes != res) {
    release_emis_tmp();
    if (cudaMalloc((void **)&g_dERaw, (size_t)n * 3 * sizeof(float)) != cudaSuccess ||
        cudaMalloc((void **)&g_dETmp, (size_t)n * 3 * sizeof(float)) != cudaSuccess ||
        cudaMalloc((void **)&g_dEOut, (size_t)n * 3 * sizeof(float)) != cudaSuccess) {
      g_lastErr = 22; return 0;
    }
    g_eRes = res;
  }
  return 1;
}

/* 释放缓存缓冲（仅在分辨率变化或显式错误时调用；成功路径保留复用）。 */
static void release_emis_tmp(void)
{
  cudaFree(g_dERaw); g_dERaw = NULL;
  cudaFree(g_dETmp); g_dETmp = NULL;
  cudaFree(g_dEOut); g_dEOut = NULL;
  g_eRes = 0;
}

/* 三角形面光源路径的输入缓冲：triN * 12 floats。与 g_dEmit 分开按容量缓存。 */
static float *g_dETri = NULL;
static int g_eTriCap = 0;

static int ensure_emis_tri(int triN, int res)
{
  if (triN < 1) { g_lastErr = 20; return 0; }
  if (!ensure_emis(1, res)) return 0;     /* 复用 res*res 的输出缓冲分配 */
  if (triN > g_eTriCap) {
    cudaFree(g_dETri); g_dETri = NULL;
    if (cudaMalloc((void **)&g_dETri, (size_t)triN * 12 * sizeof(float)) != cudaSuccess) {
      g_lastErr = 28; return 0;
    }
    g_eTriCap = triN;
  }
  return 1;
}

// 从地面点 p 朝发光面中心发射射线，用 Möller-Trumbore 判断有没有被遮挡。
// 忽略距离起点 0.15m 内的命中，避开地面自身的三角形。
__device__ __forceinline__ bool em_occluded(const float *tris, int triCount,
                                            const float *box, float px, float py, float pz,
                                            float dx, float dy, float dz, float maxDist)
{
  for (int t = 0; t < triCount; t++) {
    const float *b = box + t * 4;
    // box = (minX, maxX, minZ, maxY)：射线只在 XZ 投影方向做粗剔除
    if (dx > 0.001f) { if (px > b[1] + 0.1f) continue; }
    else if (dx < -0.001f) { if (px < b[0] - 0.1f) continue; }
    if (dz > 0.001f) { if (pz > b[3] + 0.1f) continue; } // b=(minX,maxX,minZ,maxZ)
    else if (dz < -0.001f) { if (pz < b[2] - 0.1f) continue; }
    const float *v = tris + t * 9;
    float e1x = v[3] - v[0], e1y = v[4] - v[1], e1z = v[5] - v[2];
    float e2x = v[6] - v[0], e2y = v[7] - v[1], e2z = v[8] - v[2];
    // pv = d cross e2
    float pvx = dy * e2z - dz * e2y;
    float pvy = dz * e2x - dx * e2z;
    float pvz = dx * e2y - dy * e2x;
    float det = e1x * pvx + e1y * pvy + e1z * pvz;
    if (fabsf(det) < 1e-7f) continue;
    float inv = 1.0f / det;
    float tvx = px - v[0], tvy = py - v[1], tvz = pz - v[2];
    float u = (tvx * pvx + tvy * pvy + tvz * pvz) * inv;
    if (u < -1e-4f || u > 1.0001f) continue;
    float qvx = tvy * e1z - tvz * e1y;
    float qvy = tvz * e1x - tvx * e1z;
    float qvz = tvx * e1y - tvy * e1x;
    float vv = (dx * qvx + dy * qvy + dz * qvz) * inv;
    if (vv < -1e-4f || u + vv > 1.0001f) continue;
    float dist = (e2x * qvx + e2y * qvy + e2z * qvz) * inv;
    // 起点在地面盒内部（rayY 取包围盒底+0.12），穿出地面顶面约 0.4m，
    // 这段命中是地面自身，不算遮挡；只认更远的柱子/墙。
    if (dist > 0.55f && dist < maxDist - 0.05f) return true;
  }
  return false;
}

__global__ void emis_kernel(const float *emit, int emitN,
                            const float *occ, const float *occBox, int occN,
                            float minX, float minZ, float spanX, float spanZ, float rayY,
                            int enableOcc, float *out, int res)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= res || y >= res) return;
  float px = minX + (x + 0.5f) * spanX / (float)res;
  float pz = minZ + (y + 0.5f) * spanZ / (float)res;
  float accR = 0.0f, accG = 0.0f, accB = 0.0f;

  for (int e = 0; e < emitN; e++) {
    const float *q = emit + e * 9;
    float dx = q[0] - px, dy = q[1] - rayY, dz = q[2] - pz;
    if (dy < 0.0f) continue;                 // 发光面在地面下方，照不到
    float realD = sqrtf(dx * dx + dy * dy + dz * dz);
    if (realD < 0.5f) realD = 0.5f;
    /* 物理平方反比。旧式 d2 = dx²+0.25·dy²+dz² 把垂直距离压扁，
       等效于把光源在竖直方向「拉近」2 倍 —— 光斑横向扩散被人为放大，
       这就是用户看到的「外溢绿光」：5m 高的面板本该只照亮 ~3m 半径，
       压扁后变成 ~6m，三块面板的光斑连成一片。
       正下方过曝由 1/d² 下限 + 后续 ACES 肩部自然处理，不需要几何作弊。 */
    float d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < 0.25f) d2 = 0.25f;
    float invD = 1.0f / realD;
    // 面法线朝向接收点：双面取绝对值（发光面两侧都发光）
    float nl = fabsf(q[3] * (-dx) + q[4] * (-dy) + q[5] * (-dz)) * invD;
    float rec = dy * invD;                   // 地面法线朝上
    if (nl < 0.05f || rec < 0.05f) continue;
    if (enableOcc && occN > 0) {
      float ox = dx / realD, oy = dy / realD, oz = dz / realD;
      if (em_occluded(occ, occN, occBox, px, rayY, pz, ox, oy, oz, realD)) continue;
    }
    float w = (nl * rec) / d2;
    accR += q[6] * w; accG += q[7] * w; accB += q[8] * w;
  }
  out[(y * res + x) * 3 + 0] = accR;
  out[(y * res + x) * 3 + 1] = accG;
  out[(y * res + x) * 3 + 2] = accB;
}

// ---------------------------------------------------------------------------
// 三角形面光源解析辐照度（slm_bake_emis_tri）。
// 宿主侧每个发光三角形传 12 float：v0(3) / v1(3) / v2(3) / 线性rgb×emis(3)。
// 用 Lambert 多边形辐照度闭合式，对地面 texel 做真正的面积分：
//   E = (L/2) · | n_rec · Σ_i  (a_i × b_i)/|a_i × b_i| · θ_i |
// a_i = v_i - p，b_i = v_{i+1} - p，θ_i = 两者在 p 处张角。
// 与「收缩成一个点 + 1/d²」的区别：
//   · 正下方不再发散，因此不需要 0.5m 距离下限那个补丁；E 有界且随位置平滑。
//   · 光斑轮廓来自真实三角形形状，不是 6 个圆形光斑的叠。
//   · L 均匀时面积已含在闭合式里，不需要额外乘 area。
// 双面发光取 |sy|，与旧内核的 fabsf(nl) 语义保持一致。
// ---------------------------------------------------------------------------
__device__ __forceinline__ float tri_irradiance(const float *v,
                                                float px, float py, float pz)
{
  float ax[3], ay[3], az[3];
#pragma unroll
  for (int i = 0; i < 3; i++) {
    ax[i] = v[i * 3 + 0] - px;
    ay[i] = v[i * 3 + 1] - py;
    az[i] = v[i * 3 + 2] - pz;
  }
  float sy = 0.0f;
#pragma unroll
  for (int i = 0; i < 3; i++) {
    const int j = (i == 2) ? 0 : i + 1;
    /* c = a_i × b_j，方向 = 该边对 p 张开的半平面法线 */
    float cx = ay[i] * az[j] - az[i] * ay[j];
    float cy = az[i] * ax[j] - ax[i] * az[j];
    float cz = ax[i] * ay[j] - ay[i] * ax[j];
    float cl = sqrtf(cx * cx + cy * cy + cz * cz);
    if (cl < 1e-12f) continue;
    float la = sqrtf(ax[i] * ax[i] + ay[i] * ay[i] + az[i] * az[i]);
    float lb = sqrtf(ax[j] * ax[j] + ay[j] * ay[j] + az[j] * az[j]);
    if (la < 1e-9f || lb < 1e-9f) continue;
    float ct = (ax[i] * ax[j] + ay[i] * ay[j] + az[i] * az[j]) / (la * lb);
    ct = ct > 1.0f ? 1.0f : (ct < -1.0f ? -1.0f : ct);
    sy += cy * (acosf(ct) / cl);   /* 接收面法线固定 (0,1,0)，只累 y 分量 */
  }
  return 0.5f * fabsf(sy);
}

__global__ void emis_tri_kernel(const float *tri, int triN,
                                const float *occ, const float *occBox, int occN,
                                float minX, float minZ, float spanX, float spanZ, float rayY,
                                int enableOcc, float *out, int res)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= res || y >= res) return;
  float px = minX + (x + 0.5f) * spanX / (float)res;
  float pz = minZ + (y + 0.5f) * spanZ / (float)res;
  float accR = 0.0f, accG = 0.0f, accB = 0.0f;

  for (int e = 0; e < triN; e++) {
    const float *v = tri + e * 12;
    /* 质心：粗剔除 + 遮挡射线目标点 */
    float cx = (v[0] + v[3] + v[6]) * (1.0f / 3.0f);
    float cy = (v[1] + v[4] + v[7]) * (1.0f / 3.0f);
    float cz = (v[2] + v[5] + v[8]) * (1.0f / 3.0f);
    if (cy <= rayY) continue;                       /* 发光面在地面以下，照不到 */
    float dx = cx - px, dy = cy - rayY, dz = cz - pz;
    if (enableOcc && occN > 0) {
      float realD = sqrtf(dx * dx + dy * dy + dz * dz);
      if (realD > 1e-4f) {
        float ox = dx / realD, oy = dy / realD, oz = dz / realD;
        if (em_occluded(occ, occN, occBox, px, rayY, pz, ox, oy, oz, realD)) continue;
      }
    }
    float E = tri_irradiance(v, px, rayY, pz);
    if (E <= 0.0f) continue;
    accR += v[9] * E; accG += v[10] * E; accB += v[11] * E;
  }
  out[(y * res + x) * 3 + 0] = accR;
  out[(y * res + x) * 3 + 1] = accG;
  out[(y * res + x) * 3 + 2] = accB;
}

// 3x3 盒模糊 RGB：发光面离散成三角中心，邻域平均能抹掉三角状亮斑。
__global__ void emis_blur(const float *src, float *dst, int res)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= res || y >= res) return;
  float r = 0.0f, g = 0.0f, b = 0.0f;
  int cnt = 0;
  for (int yy = -1; yy <= 1; yy++) {
    int sy = y + yy; if (sy < 0 || sy >= res) continue;
    for (int xx = -1; xx <= 1; xx++) {
      int sx = x + xx; if (sx < 0 || sx >= res) continue;
      const float *p = src + (sy * res + sx) * 3;
      r += p[0]; g += p[1]; b += p[2]; cnt++;
    }
  }
  float inv = 1.0f / (float)cnt;
  float *o = dst + (y * res + x) * 3;
  o[0] = r * inv; o[1] = g * inv; o[2] = b * inv;
}

// ---------------------------------------------------------------------------
// 竖直高度限位场（slm_emis_height）
// XZ 光照贴图是二维的：它只对「地面上的点」烘辐照度，shader 再按法线朝上把
// 这张图贴给所有朝上的面。于是悬空板的**顶面**也吃到底下发光源的光 —— 光斑
// 穿透实心板，物理上不成立（用户实测：板下发光、板顶出现光斑）。
// 这里为每个 texel 记一个高度上限：从 (x, rayY, z) 沿 +Y 走，第一个撞到的遮挡
// 面的世界 y；撞不到填 1e4（视为不限）。shader 端要求 i.wp.y < limit + eps 才
// 允许接收自发光贴图：
//   · 板下地面 y=0      < 板底 2.52  → 吃光（正确）
//   · 板顶面   y=2.68   > 板底 2.52  → 不吃（修掉穿透）
//   · 实心台顶面 y=1.0，向上第一个交点就是它自己 1.0 → 1.0 < 1.0+eps 通过
// 只依赖遮挡几何，与光源位置/强度无关，静态场景只需烘一次。
// ---------------------------------------------------------------------------
__device__ __forceinline__ float em_up_limit(const float *tris, const float *box, int triCount,
                                             float px, float py, float pz)
{
  float best = 1.0e4f;
  for (int t = 0; t < triCount; t++) {
    const float *b = box + t * 4;
    if (px < b[0] - 1e-4f || px > b[1] + 1e-4f) continue;
    if (pz < b[2] - 1e-4f || pz > b[3] + 1e-4f) continue;
    const float *v = tris + t * 9;
    float x1 = v[0], z1 = v[2], x2 = v[3], z2 = v[5], x3 = v[6], z3 = v[8];
    /* XZ 平面重心坐标：竖直射线的 (x,z) 投影落在三角形内才有交点 */
    float d = (z2 - z3) * (x1 - x3) + (x3 - x2) * (z1 - z3);
    if (fabsf(d) < 1e-9f) continue;
    float l1 = ((z2 - z3) * (px - x3) + (x3 - x2) * (pz - z3)) / d;
    float l2 = ((z3 - z1) * (px - x3) + (x1 - x3) * (pz - z3)) / d;
    float l3 = 1.0f - l1 - l2;
    if (l1 < -1e-4f || l2 < -1e-4f || l3 < -1e-4f) continue;
    float hy = l1 * v[1] + l2 * v[4] + l3 * v[7];
    if (hy > py + 1e-3f && hy < best) best = hy;
  }
  return best;
}

__global__ void emis_height_kernel(const float *occ, const float *occBox, int occN,
                                   float minX, float minZ, float spanX, float spanZ,
                                   float rayY, float *hout, int res)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= res || y >= res) return;
  float px = minX + (x + 0.5f) * spanX / (float)res;
  float pz = minZ + (y + 0.5f) * spanZ / (float)res;
  hout[y * res + x] = (occN > 0) ? em_up_limit(occ, occBox, occN, px, rayY, pz) : 1.0e4f;
}

static float *g_dEH = NULL;
static int g_eHCap = 0;

extern "C" __declspec(dllexport) int slm_emis_height(const float *occ, int occN,
                                                    const float *bmin, const float *bmax,
                                                    int res, float *outH)
{
  g_lastErr = 0;
  if (!bmin || !bmax || !outH || res < 8) { g_lastErr = 23; return 0; }
  if (occN < 0) occN = 0;
  int oc = occN < SLM_MAX_TRIS ? occN : SLM_MAX_TRIS;

  static float s_occBoxH[4 * SLM_MAX_TRIS];
  for (int t = 0; t < oc; t++) {
    const float *v = occ + t * 9;
    s_occBoxH[t * 4 + 0] = fminf(fminf(v[0], v[3]), v[6]);
    s_occBoxH[t * 4 + 1] = fmaxf(fmaxf(v[0], v[3]), v[6]);
    s_occBoxH[t * 4 + 2] = fminf(fminf(v[2], v[5]), v[8]);
    s_occBoxH[t * 4 + 3] = fmaxf(fmaxf(v[2], v[5]), v[8]);
  }
  static float *g_dHOcc = NULL, *g_dHBox = NULL;
  static int g_hOccCap = 0;
  if (oc > g_hOccCap) {
    cudaFree(g_dHOcc); cudaFree(g_dHBox);
    g_dHOcc = g_dHBox = NULL;
    if (cudaMalloc((void **)&g_dHOcc, (size_t)(oc > 0 ? oc : 1) * 9 * sizeof(float)) != cudaSuccess ||
        cudaMalloc((void **)&g_dHBox, (size_t)(oc > 0 ? oc : 1) * 4 * sizeof(float)) != cudaSuccess) {
      g_lastErr = 24; return 0;
    }
    g_hOccCap = oc;
  }
  if (oc > 0) {
    cudaMemcpy(g_dHOcc, occ, (size_t)oc * 9 * sizeof(float), cudaMemcpyHostToDevice);
    cudaMemcpy(g_dHBox, s_occBoxH, (size_t)oc * 4 * sizeof(float), cudaMemcpyHostToDevice);
  }
  if (res > g_eHCap) {
    cudaFree(g_dEH); g_dEH = NULL;
    if (cudaMalloc((void **)&g_dEH, (size_t)res * res * sizeof(float)) != cudaSuccess) {
      g_lastErr = 28; return 0;
    }
    g_eHCap = res;
  }

  float padX = (bmax[0] - bmin[0]) * 0.02f;
  float padZ = (bmax[2] - bmin[2]) * 0.02f;
  float minX = bmin[0] - padX;
  float minZ = bmin[2] - padZ;
  float spanX = (bmax[0] - bmin[0]) + 2.0f * padX;
  float spanZ = (bmax[2] - bmin[2]) + 2.0f * padZ;
  float rayY = bmin[1] + 0.12f;

  dim3 blk(16, 16);
  dim3 grd((res + 15) / 16, (res + 15) / 16);
  emis_height_kernel<<<grd, blk>>>(g_dHOcc, g_dHBox, oc,
                                   minX, minZ, spanX, spanZ, rayY, g_dEH, res);
  if (cudaMemcpy(outH, g_dEH, (size_t)res * res * sizeof(float), cudaMemcpyDeviceToHost) != cudaSuccess) {
    g_lastErr = 26; return 0;
  }
  cudaError_t e = cudaGetLastError();
  if (e != cudaSuccess) { g_lastErr = 27; return 0; }
  return 1;
}

extern "C" __declspec(dllexport) int slm_bake_emis(const float *emit, int emitN,
                                                   const float *occ, int occN,
                                                   const float *bmin, const float *bmax,
                                                   int res, float *out)
{
  g_lastErr = 0;
  if (!emit || !occ || !bmin || !bmax || !out || res < 8 || emitN < 1) { g_lastErr = 23; return 0; }
  if (!ensure_emis(emitN, res)) return 0;
  if (occN < 0) occN = 0;

  // 遮挡三角形 + XZ 包围盒（与 slm_bake 同格式）
  static float s_occBox[4 * SLM_MAX_TRIS];
  int oc = occN < SLM_MAX_TRIS ? occN : SLM_MAX_TRIS;
  for (int t = 0; t < oc; t++) {
    const float *v = occ + t * 9;
    s_occBox[t * 4 + 0] = fminf(fminf(v[0], v[3]), v[6]);
    s_occBox[t * 4 + 1] = fmaxf(fmaxf(v[0], v[3]), v[6]);
    s_occBox[t * 4 + 2] = fminf(fminf(v[2], v[5]), v[8]);
    s_occBox[t * 4 + 3] = fmaxf(fmaxf(v[2], v[5]), v[8]); // maxZ，见 kernel 注释
  }
  /* 遮挡缓冲同样按容量缓存，避免逐帧 cudaMalloc/free。 */
  static float *g_dEmOcc = NULL, *g_dEmOccBox = NULL;
  static int g_emOccCap = 0;
  float *dOcc = g_dEmOcc, *dOccBox = g_dEmOccBox;
  if (oc > g_emOccCap) {
    cudaFree(g_dEmOcc); cudaFree(g_dEmOccBox);
    g_dEmOcc = g_dEmOccBox = NULL;
    if (cudaMalloc((void **)&g_dEmOcc, (size_t)oc * 9 * sizeof(float)) != cudaSuccess ||
        cudaMalloc((void **)&g_dEmOccBox, (size_t)oc * 4 * sizeof(float)) != cudaSuccess) {
      g_lastErr = 24; release_emis_tmp(); return 0;
    }
    g_emOccCap = oc;
    dOcc = g_dEmOcc; dOccBox = g_dEmOccBox;
  }
  if (oc > 0) {
    cudaMemcpy(dOcc, occ, (size_t)oc * 9 * sizeof(float), cudaMemcpyHostToDevice);
    cudaMemcpy(dOccBox, s_occBox, (size_t)oc * 4 * sizeof(float), cudaMemcpyHostToDevice);
  }

  if (cudaMemcpy(g_dEmit, emit, (size_t)emitN * 9 * sizeof(float), cudaMemcpyHostToDevice) != cudaSuccess) {
    g_lastErr = 25; release_emis_tmp(); return 0;
  }

  float padX = (bmax[0] - bmin[0]) * 0.02f;
  float padZ = (bmax[2] - bmin[2]) * 0.02f;
  float minX = bmin[0] - padX;
  float minZ = bmin[2] - padZ;
  float spanX = (bmax[0] - bmin[0]) + 2.0f * padX;
  float spanZ = (bmax[2] - bmin[2]) + 2.0f * padZ;
  float rayY = bmin[1] + 0.12f;

  dim3 blk(16, 16);
  dim3 grd((res + 15) / 16, (res + 15) / 16);
  emis_kernel<<<grd, blk>>>(g_dEmit, emitN, dOcc, dOccBox, oc,
                            minX, minZ, spanX, spanZ, rayY, oc > 0 ? 1 : 0, g_dERaw, res);
  emis_blur<<<grd, blk>>>(g_dERaw, g_dEOut, res);
  if (cudaMemcpy(out, g_dEOut, (size_t)res * res * 3 * sizeof(float), cudaMemcpyDeviceToHost) != cudaSuccess) {
    g_lastErr = 26; release_emis_tmp(); return 0;
  }
  cudaError_t e = cudaGetLastError();
  if (e != cudaSuccess) { g_lastErr = 27; return 0; }
  return 1;
}

/* 三角形面光源版本：见 tri_irradiance 注释。
   doBlur=1 时保留 3x3 盒模糊（与旧内核严格可比），=0 时不模糊（解析场本身连续）。 */
extern "C" __declspec(dllexport) int slm_bake_emis_tri(const float *tri, int triN,
                                                       const float *occ, int occN,
                                                       const float *bmin, const float *bmax,
                                                       int res, float *out, int doBlur)
{
  g_lastErr = 0;
  if (!tri || !occ || !bmin || !bmax || !out || res < 8 || triN < 1) { g_lastErr = 23; return 0; }
  if (!ensure_emis_tri(triN, res)) return 0;
  if (occN < 0) occN = 0;

  static float s_occBox[4 * SLM_MAX_TRIS];
  int oc = occN < SLM_MAX_TRIS ? occN : SLM_MAX_TRIS;
  for (int t = 0; t < oc; t++) {
    const float *v = occ + t * 9;
    s_occBox[t * 4 + 0] = fminf(fminf(v[0], v[3]), v[6]);
    s_occBox[t * 4 + 1] = fmaxf(fmaxf(v[0], v[3]), v[6]);
    s_occBox[t * 4 + 2] = fminf(fminf(v[2], v[5]), v[8]);
    s_occBox[t * 4 + 3] = fmaxf(fmaxf(v[2], v[5]), v[8]);
  }
  static float *g_dEmOccT = NULL, *g_dEmOccBoxT = NULL;
  static int g_emOccCapT = 0;
  float *dOcc = g_dEmOccT, *dOccBox = g_dEmOccBoxT;
  if (oc > g_emOccCapT) {
    cudaFree(g_dEmOccT); cudaFree(g_dEmOccBoxT);
    g_dEmOccT = g_dEmOccBoxT = NULL;
    if (cudaMalloc((void **)&g_dEmOccT, (size_t)oc * 9 * sizeof(float)) != cudaSuccess ||
        cudaMalloc((void **)&g_dEmOccBoxT, (size_t)oc * 4 * sizeof(float)) != cudaSuccess) {
      g_lastErr = 24; release_emis_tmp(); return 0;
    }
    g_emOccCapT = oc;
    dOcc = g_dEmOccT; dOccBox = g_dEmOccBoxT;
  }
  if (oc > 0) {
    cudaMemcpy(dOcc, occ, (size_t)oc * 9 * sizeof(float), cudaMemcpyHostToDevice);
    cudaMemcpy(dOccBox, s_occBox, (size_t)oc * 4 * sizeof(float), cudaMemcpyHostToDevice);
  }
  if (cudaMemcpy(g_dETri, tri, (size_t)triN * 12 * sizeof(float), cudaMemcpyHostToDevice) != cudaSuccess) {
    g_lastErr = 29; release_emis_tmp(); return 0;
  }

  float padX = (bmax[0] - bmin[0]) * 0.02f;
  float padZ = (bmax[2] - bmin[2]) * 0.02f;
  float minX = bmin[0] - padX;
  float minZ = bmin[2] - padZ;
  float spanX = (bmax[0] - bmin[0]) + 2.0f * padX;
  float spanZ = (bmax[2] - bmin[2]) + 2.0f * padZ;
  float rayY = bmin[1] + 0.12f;

  dim3 blk(16, 16);
  dim3 grd((res + 15) / 16, (res + 15) / 16);
  emis_tri_kernel<<<grd, blk>>>(g_dETri, triN, dOcc, dOccBox, oc,
                                minX, minZ, spanX, spanZ, rayY, oc > 0 ? 1 : 0, g_dERaw, res);
  if (doBlur) emis_blur<<<grd, blk>>>(g_dERaw, g_dEOut, res);
  else        cudaMemcpy(g_dEOut, g_dERaw, (size_t)res * res * 3 * sizeof(float),
                         cudaMemcpyDeviceToDevice);
  if (cudaMemcpy(out, g_dEOut, (size_t)res * res * 3 * sizeof(float), cudaMemcpyDeviceToHost) != cudaSuccess) {
    g_lastErr = 26; release_emis_tmp(); return 0;
  }
  cudaError_t e = cudaGetLastError();
  if (e != cudaSuccess) { g_lastErr = 27; return 0; }
  return 1;
}

/* ============================================================================
 * 面到面辐照度（radiosity / 光追式多次反射）
 * ----------------------------------------------------------------------------
 * 与 slm_bake_emis 的区别： emis_kernel 只在 XZ 地面平面采样、且只作用朝上面。
 * 这里对**每个接收三角形**（任意朝向：墙、天花板、地板）算它从所有发光面收到的
 * 辐照度，可做多轮反弹：第 k+1 轮把第 k 轮照亮的表面当作二次面光源再照别的面。
 *
 * C ABI：
 *   slm_rad_bake(recv, recvN, emit, emitN, occ, occN, bounce, out)
 *   recv : recvN * 16 float = 每面 [v0(3), v1(3), v2(3), normal(3), albedo(3), emisFlag]
 *          法线由宿主给（顶点法线，见宿主注释），面积 kernel 内算。
 *          emisFlag=1 表示该面自己就是发光面，不做二次发光（避免自激励）。
 *   emit : emitN * 9 float = [中心xyz, 法线xyz, 线性rgb×面积×emis]
 *          与 slm_bake_emis 的 emit 格式完全一致，宿主可直接复用。
 *   occ  : occN * 9 float 遮挡三角形（三个顶点）
 *   out  : recvN * 3 float，每个接收面的 RGB 辐照度（线性）
 *   bounce : 反弹次数 0..4；0 = 只算直接照明，1 = 加一次间接反射。
 * ==========================================================================*/

static float *g_dRadRecv = NULL;   // recvN * 16
static float *g_dRadEmit = NULL;   // 动态发光面（含反弹）
static float *g_dRadFace = NULL;   // 原始发光面顶点（面光源模式）faceN*12
static int g_dRadFaceCap = 0;
static float *g_dRadOcc = NULL;
static float *g_dRadBox = NULL;
static float *g_dRadAcc = NULL;    // recvN * 3 累加辐照度
static float *g_dRadTmp = NULL;    // recvN * 3 本轮辐照度
static float *g_dRadPow = NULL;    // recvN 每面二次发光功率（剔除用）
static int *g_dRadCnt = NULL;      // 1 个 int：本轮实际二次光源数

/* ---- 辐照度邻域平滑（消除逐三角形常量的低模块状） ------------------------
 * 根因：irr 是每面一个常数值，写回时三顶点同值 → 1m 网格能看到整块明暗台阶。
 * 正解：把 irr 按「共享顶点」在邻域面之间做面积加权平均，写回时仍然三顶点同值，
 * 但相邻块的差异被抹平。用共享顶点而非空间距离，保证只在同一闭合曲面内平滑，
 * 不会把相邻的独立物体（例如靠墙的箱子）混在一起。
 * 默认关；SEED_GPU_RAD_SMOOTH=1 开，K=迭代轮数（默认 1，0..4），
 * W=混合系数（默认 0.5，0=原值 1=完全邻域平均）。发光面 emisFlag=1 不参与平滑，
 * 避免把纯光源的辐照度抹到别的面。 */
static void rad_smooth_irr(const float *recv, int recvN, float *out)
{
  const char *sw = getenv("SEED_GPU_RAD_SMOOTH");
  if (!sw || !atoi(sw)) return;
  const char *sk = getenv("SEED_GPU_RAD_SMOOTH_K");
  const char *swt = getenv("SEED_GPU_RAD_SMOOTH_W");
  int iter = sk ? atoi(sk) : 1;
  float wgt = swt ? (float)atof(swt) : 0.5f;
  if (iter < 0) iter = 0;
  if (iter > 4) iter = 4;
  if (wgt < 0.0f) wgt = 0.0f;
  if (wgt > 1.0f) wgt = 1.0f;
  if (iter == 0 || wgt == 0.0f) return;

  /* 顶点坐标量化到 1/10000 米作为共享 key：同一曲面相邻三角形会精确共享顶点，
     靠得很近但独立的物体（墙边的箱子）不会误并。每轴 21 位足够覆盖 ±1600 米。 */
  const float Q = 10000.0f;
  struct KeyHash {
    size_t operator()(unsigned long long k) const {
      return (size_t)((k ^ (k >> 33)) * 11400714819323198485ull >> 32);
    }
  };
  auto keyOf = [&](const float *p) -> unsigned long long {
    long long ix = (long long)llroundf(p[0] * Q);
    long long iy = (long long)llroundf(p[1] * Q);
    long long iz = (long long)llroundf(p[2] * Q);
    unsigned long long ux = (unsigned long long)(ix + 1048576) & 0x1FFFFFull;
    unsigned long long uy = (unsigned long long)(iy + 1048576) & 0x1FFFFFull;
    unsigned long long uz = (unsigned long long)(iz + 1048576) & 0x1FFFFFull;
    return (ux << 42) | (uy << 21) | uz;
  };

  /* 顶点 id → 邻接面列表；面 i 的三个顶点 id 存在 fv 里。 */
  std::unordered_map<unsigned long long, int, KeyHash> vidOf;
  std::vector<std::vector<int> > vertFaces;
  vidOf.reserve((size_t)recvN * 3u);
  vertFaces.reserve((size_t)recvN * 2u);
  std::vector<int> fv((size_t)recvN * 3u);
  for (int i = 0; i < recvN; i++) {
    const float *v = recv + (size_t)i * 16u;
    for (int k = 0; k < 3; k++) {
      unsigned long long key = keyOf(v + k * 3);
      auto it = vidOf.find(key);
      int vid;
      if (it == vidOf.end()) {
        vid = (int)vertFaces.size();
        vidOf.insert(std::make_pair(key, vid));
        vertFaces.push_back(std::vector<int>());
      } else {
        vid = it->second;
      }
      fv[(size_t)i * 3u + k] = vid;
      vertFaces[vid].push_back(i);
    }
  }

  /* 发光面不参与：既不作平滑源，也不修改自身值。 */
  std::vector<float> src((size_t)recvN * 3u), dst((size_t)recvN * 3u), area((size_t)recvN);
  memcpy(src.data(), out, (size_t)recvN * 3u * sizeof(float));
  for (int i = 0; i < recvN; i++) {
    const float *v = recv + (size_t)i * 16u;
    float e1x=v[3]-v[0], e1y=v[4]-v[1], e1z=v[5]-v[2];
    float e2x=v[6]-v[0], e2y=v[7]-v[1], e2z=v[8]-v[2];
    float cx=e1y*e2z-e1z*e2y, cy=e1z*e2x-e1x*e2z, cz=e1x*e2y-e1y*e2x;
    area[i] = 0.5f * sqrtf(cx*cx + cy*cy + cz*cz);
  }
  for (int it = 0; it < iter; it++) {
    memcpy(dst.data(), src.data(), (size_t)recvN * 3u * sizeof(float));
    for (int i = 0; i < recvN; i++) {
      if (recv[(size_t)i * 16u + 15] > 0.5f) continue; /* 发光面保持原值 */
      double wr = 0.0, wg = 0.0, wb = 0.0, wa = 0.0;
      for (int k = 0; k < 3; k++) {
        const std::vector<int> &nb = vertFaces[fv[(size_t)i * 3u + k]];
        for (size_t j = 0; j < nb.size(); j++) {
          int f = nb[j];
          if (recv[(size_t)f * 16u + 15] > 0.5f) continue; /* 发光面不扩散 */
          double a = area[f];
          wr += src[(size_t)f*3u+0] * a;
          wg += src[(size_t)f*3u+1] * a;
          wb += src[(size_t)f*3u+2] * a;
          wa += a;
        }
      }
      if (wa <= 0.0) continue;
      dst[(size_t)i*3u+0] = (float)(src[(size_t)i*3u+0] * (1.0-wgt) + (wr/wa) * wgt);
      dst[(size_t)i*3u+1] = (float)(src[(size_t)i*3u+1] * (1.0-wgt) + (wg/wa) * wgt);
      dst[(size_t)i*3u+2] = (float)(src[(size_t)i*3u+2] * (1.0-wgt) + (wb/wa) * wgt);
    }
    src.swap(dst);
  }
  memcpy(out, src.data(), (size_t)recvN * 3u * sizeof(float));
}
static int *g_dRadMax = NULL;      // 1 个 int：功率最大值（位序）
static float *g_dRadSum = NULL;    // 2 个 float：[0] 总功率 [1] 保留功率（诊断）
static int g_radCap = 0;

/* ---------------- 遮挡 BVH ----------------
 * 没有 BVH 时每条射线都要遍历全部遮挡三角形：主场景 8868 面 × 9158 个光源的
 * 二次发射面 = 8100 万条射线 × 8868 次三角形测试，实测 35.6 s；关掉遮挡只剩 <1 ms。
 * 所以成本几乎全在求交，用中位分割 BVH 把每条射线压到 ~13 次 AABB + 少量三角形。
 * 只影响速度：三角形求交的公式和 epsilon 与旧实现完全一致，结果应逐像素相同。
 */
typedef struct {
  float bmin[3], bmax[3];
  int left, right; /* 内部节点：两个孩子；叶子用 count/start */
  int count, start;
} RadNode;

static RadNode *g_radNodes = NULL;   /* 主机侧构建，上传到 g_dRadNodes */
static int *g_radIdx = NULL;         /* 主机侧：按 BVH 顺序重排的三角形下标 */
static RadNode *g_dRadNodes = NULL;  /* 设备侧 */
static int *g_dRadIdx = NULL;        /* 设备侧 */
static int g_radNodeCap = 0;

/* 构建期上下文（静态，避免递归传参爆炸；烘焙是单线程调用） */
static const float *g_bvTris;
static float *g_bvCen;
static int *g_bvIdx;
static float *g_bvKey;
static int g_bvUsed;
static int g_bvLeaf = 4;   /* 叶子三角形上限，可用 SEED_GPU_RAD_LEAF 覆盖 */

static void rad_bvh_release(void)
{
  free(g_radNodes); g_radNodes = NULL;
  free(g_radIdx);   g_radIdx = NULL;
  cudaFree(g_dRadNodes); g_dRadNodes = NULL;
  cudaFree(g_dRadIdx);   g_dRadIdx = NULL;
  g_radNodeCap = 0;
}

static void rad_release(void)
{
  cudaFree(g_dRadRecv); g_dRadRecv = NULL;
  cudaFree(g_dRadEmit); g_dRadEmit = NULL;
  cudaFree(g_dRadFace); g_dRadFace = NULL; g_dRadFaceCap = 0;
  cudaFree(g_dRadOcc);  g_dRadOcc = NULL;
  cudaFree(g_dRadBox);  g_dRadBox = NULL;
  cudaFree(g_dRadAcc);  g_dRadAcc = NULL;
  cudaFree(g_dRadTmp);  g_dRadTmp = NULL;
  cudaFree(g_dRadPow);  g_dRadPow = NULL;
  cudaFree(g_dRadCnt);  g_dRadCnt = NULL;
  cudaFree(g_dRadMax);  g_dRadMax = NULL;
  cudaFree(g_dRadSum);  g_dRadSum = NULL;
  rad_bvh_release();
  g_radCap = 0;
}

/* ---- BVH 构建（主机侧）---- */

static void rad_bv_bounds(int start, int count, float *mn, float *mx)
{
  int i, k, a;
  for (a = 0; a < 3; a++) { mn[a] = 1e30f; mx[a] = -1e30f; }
  for (i = start; i < start + count; i++) {
    const float *v = g_bvTris + (size_t)g_bvIdx[i] * 9u;
    for (k = 0; k < 3; k++) {
      for (a = 0; a < 3; a++) {
        float p = v[k * 3 + a];
        if (p < mn[a]) mn[a] = p;
        if (p > mx[a]) mx[a] = p;
      }
    }
  }
}

/* 按 key 做原地快速选择：把 [lo,hi) 调整到 k 位置的元素就位（左右不保证有序）。 */
static void rad_bv_select(int lo, int hi, int k)
{
  while (hi - lo > 1) {
    float pivot = g_bvKey[(lo + hi) >> 1];
    int i = lo, j = hi - 1;
    while (i <= j) {
      while (g_bvKey[i] < pivot) i++;
      while (g_bvKey[j] > pivot) j--;
      if (i <= j) {
        float tk = g_bvKey[i]; g_bvKey[i] = g_bvKey[j]; g_bvKey[j] = tk;
        int ti = g_bvIdx[i]; g_bvIdx[i] = g_bvIdx[j]; g_bvIdx[j] = ti;
        i++; j--;
      }
    }
    if (k <= j) hi = j + 1;
    else if (k >= i) lo = i;
    else break;
  }
}

static int rad_bv_build(int start, int count)
{
  int ni = g_bvUsed++;
  RadNode *n = g_radNodes + ni;
  float cmn[3], cmx[3], ext[3];
  int axis = 0, i, mid, l, r;

  rad_bv_bounds(start, count, n->bmin, n->bmax);
  /* 盒体略放大：细长/贴边三角形的 slab 区间在浮点下可能被算成空，
     放大只会多访问节点，不会漏命中。 */
  {
    int a;
    for (a = 0; a < 3; a++) {
      float e = (n->bmax[a] - n->bmin[a]) * 1e-6f + 1e-5f;
      n->bmin[a] -= e;
      n->bmax[a] += e;
    }
  }
  n->left = n->right = -1;
  n->start = start;
  n->count = 0;
  if (count <= g_bvLeaf) { n->count = count; return ni; }

  /* 按质心最长轴中位分割 */
  for (i = 0; i < 3; i++) { cmn[i] = 1e30f; cmx[i] = -1e30f; }
  for (i = start; i < start + count; i++) {
    const float *c = g_bvCen + (size_t)g_bvIdx[i] * 3u;
    int a;
    for (a = 0; a < 3; a++) {
      if (c[a] < cmn[a]) cmn[a] = c[a];
      if (c[a] > cmx[a]) cmx[a] = c[a];
    }
  }
  for (i = 0; i < 3; i++) ext[i] = cmx[i] - cmn[i];
  if (ext[1] > ext[axis]) axis = 1;
  if (ext[2] > ext[axis]) axis = 2;

  for (i = start; i < start + count; i++)
    g_bvKey[i] = g_bvCen[(size_t)g_bvIdx[i] * 3u + axis];
  mid = start + count / 2;
  rad_bv_select(start, start + count, mid);

  l = rad_bv_build(start, mid - start);
  r = rad_bv_build(mid, start + count - mid);
  n = g_radNodes + ni; /* 递归不会 realloc，但重新取指针更稳 */
  n->left = l; n->right = r; n->count = 0;
  return ni;
}

/* 建树并上传。occN<=0 或失败返回 0（调用方退回线性遍历）。 */
static int rad_bvh_build(const float *occ, int occN)
{
  int i, cap;
  cudaError_t ce;
  if (occN <= 0) return 0;
  {
    /* 叶子大小可调：叶子越大节点越少（少做 AABB），但每个叶子要多测三角形。
       默认 4 是实测折中，扫参用 SEED_GPU_RAD_LEAF。 */
    const char *lf = getenv("SEED_GPU_RAD_LEAF");
    if (lf) {
      int v = atoi(lf);
      if (v < 1) v = 1;
      if (v > 32) v = 32;
      g_bvLeaf = v;
    }
  }
  cap = 2 * occN + 8;
  free(g_radNodes); g_radNodes = NULL;
  free(g_radIdx);   g_radIdx = NULL;
  g_radNodes = (RadNode *)malloc((size_t)cap * sizeof(RadNode));
  g_radIdx = (int *)malloc((size_t)occN * sizeof(int));
  g_bvCen = (float *)malloc((size_t)occN * 3u * sizeof(float));
  g_bvKey = (float *)malloc((size_t)occN * sizeof(float));
  if (!g_radNodes || !g_radIdx || !g_bvCen || !g_bvKey) return 0;
  g_bvTris = occ;
  for (i = 0; i < occN; i++) {
    const float *v = occ + (size_t)i * 9u;
    g_radIdx[i] = i;
    g_bvCen[i * 3 + 0] = (v[0] + v[3] + v[6]) / 3.0f;
    g_bvCen[i * 3 + 1] = (v[1] + v[4] + v[7]) / 3.0f;
    g_bvCen[i * 3 + 2] = (v[2] + v[5] + v[8]) / 3.0f;
  }
  g_bvIdx = g_radIdx;
  g_bvUsed = 0;
  rad_bv_build(0, occN);

  if (cap > g_radNodeCap) {
    cudaFree(g_dRadNodes); g_dRadNodes = NULL;
    cudaFree(g_dRadIdx);   g_dRadIdx = NULL;
    g_radNodeCap = 0;
    if (cudaMalloc((void **)&g_dRadNodes, (size_t)cap * sizeof(RadNode)) != cudaSuccess ||
        cudaMalloc((void **)&g_dRadIdx, (size_t)occN * sizeof(int)) != cudaSuccess) {
      rad_bvh_release();
      return 0;
    }
    g_radNodeCap = cap;
  }
  ce = cudaMemcpy(g_dRadNodes, g_radNodes, (size_t)g_bvUsed * sizeof(RadNode), cudaMemcpyHostToDevice);
  if (ce == cudaSuccess)
    ce = cudaMemcpy(g_dRadIdx, g_radIdx, (size_t)occN * sizeof(int), cudaMemcpyHostToDevice);
  free(g_bvCen); g_bvCen = NULL;
  free(g_bvKey); g_bvKey = NULL;
  if (ce != cudaSuccess) { rad_bvh_release(); return 0; }

  /* 结构自检：每个三角形必须恰好出现在一个叶子里。建树有 bug 就退回线性遍历，
     宁可慢也不能漏遮挡（漏了就是"光穿墙"）。 */
  {
    unsigned char *seen = (unsigned char *)calloc((size_t)occN, 1u);
    int ok = seen ? 1 : 0;
    if (ok) {
      for (i = 0; i < g_bvUsed && ok; i++) {
        const RadNode *n = g_radNodes + i;
        int k;
        if (n->count <= 0) continue;
        for (k = 0; k < n->count; k++) {
          int t = g_radIdx[n->start + k];
          if (t < 0 || t >= occN || seen[t]) { ok = 0; break; }
          seen[t] = 1;
        }
      }
      for (i = 0; i < occN && ok; i++) if (!seen[i]) ok = 0;
      free(seen);
    }
    if (!ok) { rad_bvh_release(); return 0; }
  }
  return 1;
}

// 从接收面中心朝发光面中心发射射线；忽略起点 0.1m 与终点 0.1m 内的命中
// （起点是自己所在面，终点是发光面自身）。
__device__ __forceinline__ bool rad_occluded(const float *tris, const float *box, int triCount,
                                              float px, float py, float pz,
                                              float dx, float dy, float dz, float maxDist)
{
  for (int t = 0; t < triCount; t++) {
    /* box 为空 = 不做 2D 盒剔除（调试用，验证剔除是否漏掉真实命中） */
    if (box) {
      const float *b = box + t * 4;
      if (dx > 0.001f)      { if (px > b[1]) continue; }
      else if (dx < -0.001f){ if (px < b[0]) continue; }
      if (dz > 0.001f)      { if (pz > b[3]) continue; }
      else if (dz < -0.001f){ if (pz < b[2]) continue; }
    }
    const float *v = tris + t * 9;
    float e1x=v[3]-v[0], e1y=v[4]-v[1], e1z=v[5]-v[2];
    float e2x=v[6]-v[0], e2y=v[7]-v[1], e2z=v[8]-v[2];
    float pvx=dy*e2z-dz*e2y, pvy=dz*e2x-dx*e2z, pvz=dx*e2y-dy*e2x;
    float det=e1x*pvx+e1y*pvy+e1z*pvz;
    if (fabsf(det) < 1e-7f) continue;
    float inv=1.0f/det;
    float tvx=px-v[0], tvy=py-v[1], tvz=pz-v[2];
    float u=(tvx*pvx+tvy*pvy+tvz*pvz)*inv;
    if (u < -1e-4f || u > 1.0001f) continue;
    float qvx=tvy*e1z-tvz*e1y, qvy=tvz*e1x-tvx*e1z, qvz=tvx*e1y-tvy*e1x;
    float vv=(dx*qvx+dy*qvy+dz*qvz)*inv;
    if (vv < -1e-4f || u+vv > 1.0001f) continue;
    float dist=(e2x*qvx+e2y*qvy+e2z*qvz)*inv;
    if (dist > 0.12f && dist < maxDist-0.12f) return true;
  }
  return false;
}

// 射线-AABB 的 slab 测试。方向分量为 0 时退化成「原点是否在 slab 内」，
// 不能直接乘 1/0（0*inf = NaN 会把整条射线判丢）。
__device__ __forceinline__ bool rad_aabb_hit(const RadNode *n,
                                             float px, float py, float pz,
                                             float dx, float dy, float dz,
                                             float tmin, float tmax)
{
  /* slab 区间略放宽：精确判定在三角形测试里做，这里宁可多访问几个节点，
     也不能因为 AABB 的浮点舍入把擦边命中裁掉（否则和线性遍历对不上）。 */
  float lo = tmin - 1e-4f, hi = tmax + 1e-4f + tmax * 1e-5f;
  if (lo < 0.0f) lo = 0.0f;
  if (fabsf(dx) > 1e-8f) {
    float inv = 1.0f / dx;
    float t0 = (n->bmin[0] - px) * inv, t1 = (n->bmax[0] - px) * inv;
    if (t0 > t1) { float tt = t0; t0 = t1; t1 = tt; }
    if (t0 > lo) lo = t0;
    if (t1 < hi) hi = t1;
  } else if (px < n->bmin[0] - 1e-5f || px > n->bmax[0] + 1e-5f) return false;
  if (fabsf(dy) > 1e-8f) {
    float inv = 1.0f / dy;
    float t0 = (n->bmin[1] - py) * inv, t1 = (n->bmax[1] - py) * inv;
    if (t0 > t1) { float tt = t0; t0 = t1; t1 = tt; }
    if (t0 > lo) lo = t0;
    if (t1 < hi) hi = t1;
  } else if (py < n->bmin[1] - 1e-5f || py > n->bmax[1] + 1e-5f) return false;
  if (fabsf(dz) > 1e-8f) {
    float inv = 1.0f / dz;
    float t0 = (n->bmin[2] - pz) * inv, t1 = (n->bmax[2] - pz) * inv;
    if (t0 > t1) { float tt = t0; t0 = t1; t1 = tt; }
    if (t0 > lo) lo = t0;
    if (t1 < hi) hi = t1;
  } else if (pz < n->bmin[2] - 1e-5f || pz > n->bmax[2] + 1e-5f) return false;
  return lo <= hi;
}

// 同一套 Möller-Trumbore 与 epsilon（0.12m），只是先走 BVH 缩小三角形候选集，
// 所以结果应与线性遍历逐位一致。
__device__ bool rad_occluded_bvh(const float *tris, const int *idx, const RadNode *nodes,
                                 float px, float py, float pz,
                                 float dx, float dy, float dz, float maxDist)
{
  int stack[32];
  int sp = 0;
  float tmin = 0.12f, tmax = maxDist - 0.12f;
  if (tmax <= tmin) return false;
  stack[sp++] = 0;
  while (sp > 0) {
    const RadNode *n = nodes + stack[--sp];
    if (!rad_aabb_hit(n, px, py, pz, dx, dy, dz, tmin, tmax)) continue;
    if (n->count > 0) {
      for (int i = 0; i < n->count; i++) {
        const float *v = tris + (size_t)idx[n->start + i] * 9u;
        float e1x=v[3]-v[0], e1y=v[4]-v[1], e1z=v[5]-v[2];
        float e2x=v[6]-v[0], e2y=v[7]-v[1], e2z=v[8]-v[2];
        float pvx=dy*e2z-dz*e2y, pvy=dz*e2x-dx*e2z, pvz=dx*e2y-dy*e2x;
        float det=e1x*pvx+e1y*pvy+e1z*pvz;
        if (fabsf(det) < 1e-7f) continue;
        float inv=1.0f/det;
        float tvx=px-v[0], tvy=py-v[1], tvz=pz-v[2];
        float u=(tvx*pvx+tvy*pvy+tvz*pvz)*inv;
        if (u < -1e-4f || u > 1.0001f) continue;
        float qvx=tvy*e1z-tvz*e1y, qvy=tvz*e1x-tvx*e1z, qvz=tvx*e1y-tvy*e1x;
        float vv=(dx*qvx+dy*qvy+dz*qvz)*inv;
        if (vv < -1e-4f || u+vv > 1.0001f) continue;
        float dist=(e2x*qvx+e2y*qvy+e2z*qvz)*inv;
        if (dist > 0.12f && dist < maxDist-0.12f) return true;
      }
    } else if (n->left >= 0 && n->right >= 0 && sp + 2 <= 32) {
      stack[sp++] = n->left;
      stack[sp++] = n->right;
    }
  }
  return false;
}

/* 发光面是否单面发射。
   0（默认，旧行为）：双面 fabsf(nl) —— 薄板两面都发光，逐位兼容。
   1（SEED_GPU_EM_PHYS 物理模式）：只沿顶点法线一侧发射。
   封闭立方体灯在双面模式下，背对地的那个面也给地面计光，总功率凭空 ×2；
   实测 1cm 立方霓虹 rad 输出 2.3e-4，单面公式 8.8e-5 —— 2.6 倍就是这里来的。 */
__device__ int g_radSingleSided = 0;

/* ---------- 面光源 radiosity（条状灯形状正确）----------
   旧路径把每个发光三角形收缩成质心点光源，用 1/d² 衰减。条状灯被切成 N 个
   三角面 → N 个离散点 → 墙上的光斑是一串圆点，跟灯的条状对不上（用户实测）。
   这里对「原始发光面」改用真正的三角形面积分：复用上面的 Lambert 闭合式，
   但接收面法线是任意的（墙面/天花板），不再是固定 +Y。
   只有 bounce 之后的二次光源仍是点/球近似（它们本来就是聚合出来的，没有形状）。

   generalized Lambert: E = (L/2) · | n_rec · Σ_i (a_i × b_i)/|a_i × b_i| · θ_i |
   与 tri_irradiance 的差别就是把固定 y 分量换成 dot(n_rec, cross)。 */
__device__ __forceinline__ float tri_irradiance_n(const float *v,
                                                   float px, float py, float pz,
                                                   float nx, float ny, float nz)
{
  float ax[3], ay[3], az[3];
#pragma unroll
  for (int i = 0; i < 3; i++) {
    ax[i] = v[i * 3 + 0] - px;
    ay[i] = v[i * 3 + 1] - py;
    az[i] = v[i * 3 + 2] - pz;
  }
  float sx = 0.0f, sy = 0.0f, sz = 0.0f;
#pragma unroll
  for (int i = 0; i < 3; i++) {
    const int j = (i == 2) ? 0 : i + 1;
    float cx = ay[i] * az[j] - az[i] * ay[j];
    float cy = az[i] * ax[j] - ax[i] * az[j];
    float cz = ax[i] * ay[j] - ay[i] * ax[j];
    float cl = sqrtf(cx * cx + cy * cy + cz * cz);
    if (cl < 1e-12f) continue;
    float la = sqrtf(ax[i] * ax[i] + ay[i] * ay[i] + az[i] * az[i]);
    float lb = sqrtf(ax[j] * ax[j] + ay[j] * ay[j] + az[j] * az[j]);
    if (la < 1e-9f || lb < 1e-9f) continue;
    float ct = (ax[i] * ax[j] + ay[i] * ay[j] + az[i] * az[j]) / (la * lb);
    ct = ct > 1.0f ? 1.0f : (ct < -1.0f ? -1.0f : ct);
    float w = acosf(ct) / cl;
    sx += cx * w; sy += cy * w; sz += cz * w;
  }
  float s = nx * sx + ny * sy + nz * sz;
  return 0.5f * fabsf(s);   /* 双面；单面由调用方按发射面法线再过滤 */
}

/* 原始发光面的面光源积分：face = emitN*12（v0v1v2 + 线性rgb×emis，与 g_emFace 同布局）。
   输出直接写到 g_dRadTmp，供 rad_add_kernel 累加——与 rad_kernel 完全同一接口。 */
__global__ void rad_face_kernel(const float *recv, int recvN,
                                const float *face, int faceN,
                                const float *occ, const float *occBox, int occN,
                                const RadNode *bvhNodes, const int *bvhIdx,
                                int enableOcc, int singleSided, float *out)
{
  int r = blockIdx.x * blockDim.x + threadIdx.x;
  if (r >= recvN) return;
  const float *v = recv + r * 16;
  float px=(v[0]+v[3]+v[6])/3.0f, py=(v[1]+v[4]+v[7])/3.0f, pz=(v[2]+v[5]+v[8])/3.0f;
  float nx=v[9], ny=v[10], nz=v[11];
  float accR=0.0f, accG=0.0f, accB=0.0f;
  for (int e = 0; e < faceN; e++) {
    const float *q = face + e * 12;
    /* 发射面法线（顶点法线不能用——face 布局只带顶点；用几何叉积）。
       单面模式下要求法线朝向接收点，避免封闭灯背面漏光。 */
    float e1x=q[3]-q[0], e1y=q[4]-q[1], e1z=q[5]-q[2];
    float e2x=q[6]-q[0], e2y=q[7]-q[1], e2z=q[8]-q[2];
    float gx=e1y*e2z-e1z*e2y, gy=e1z*e2x-e1x*e2z, gz=e1x*e2y-e1y*e2x;
    float gl=sqrtf(gx*gx+gy*gy+gz*gz);
    if (gl < 1e-9f) continue;
    /* 质心：粗剔除 + 遮挡射线目标 */
    float cx=(q[0]+q[3]+q[6])/3.0f, cy=(q[1]+q[4]+q[7])/3.0f, cz=(q[2]+q[5]+q[8])/3.0f;
    float dx=cx-px, dy=cy-py, dz=cz-pz;
    float dist=sqrtf(dx*dx+dy*dy+dz*dz);
    if (!(dist >= 0.05f)) continue;
    float inv=1.0f/dist;
    float ox=dx*inv, oy=dy*inv, oz=dz*inv;
    /* 接收面朝向发光面 */
    float nr = nx*ox + ny*oy + nz*oz;
    if (!(nr >= 0.02f)) continue;
    if (singleSided) {
      float nl = (gx*(-ox) + gy*(-oy) + gz*(-oz)) / gl;
      if (!(nl >= 0.02f)) continue;
    }
    if (enableOcc && occN > 0) {
      int blocked = bvhNodes ? rad_occluded_bvh(occ, bvhIdx, bvhNodes, px,py,pz, ox,oy,oz, dist)
                             : rad_occluded(occ, occBox, occN, px,py,pz, ox,oy,oz, dist);
      if (blocked) continue;
    }
    float E = tri_irradiance_n(q, px,py,pz, nx,ny,nz);
    if (!(E > 0.0f)) continue;
    /* q[9..11] = 线性rgb×emis（radiance）；闭合式 E 已含面积，不再乘 area */
    accR += q[9]*E; accG += q[10]*E; accB += q[11]*E;
  }
  out[r*3+0]=accR; out[r*3+1]=accG; out[r*3+2]=accB;
}

// 一轮积分：每个接收面对所有（原始+反弹）发光面求和。
// recv = recvN*16（15 + emisFlag），emit = emitN*9，out = recvN*3
__global__ void rad_kernel(const float *recv, int recvN,
                           const float *emit, int emitN,
                           const float *occ, const float *occBox, int occN,
                           const RadNode *bvhNodes, const int *bvhIdx,
                           int enableOcc, float *out)
{
  int r = blockIdx.x * blockDim.x + threadIdx.x;
  if (r >= recvN) return;
  const float *v = recv + r * 16;
  float px=(v[0]+v[3]+v[6])/3.0f, py=(v[1]+v[4]+v[7])/3.0f, pz=(v[2]+v[5]+v[8])/3.0f;
  float nx=v[9], ny=v[10], nz=v[11];       // 接收面法线（宿主已归一化）
  float accR=0.0f, accG=0.0f, accB=0.0f;
  for (int e=0; e<emitN; e++) {
    const float *q = emit + e*SLM_EMIT_STRIDE;
    float dx=q[0]-px, dy=q[1]-py, dz=q[2]-pz;
    float dist=sqrtf(dx*dx+dy*dy+dz*dz);
    /* 接收面可能正好落在某桶光源的功率加权中心（同一块面自己），d=0 时
       inv=1/0、ox=0*Inf=NaN，而 NaN 的比较恒 false 会污染整条积分。
       下限 5cm：自照射在物理上贡献为 0（共面 nl≈0），丢弃是对的。 */
    if (!(dist >= 0.05f)) continue;
    if (dist < 0.2f && q[9] <= 0.0f) continue;
    float inv=1.0f/dist;
    float ox=dx*inv, oy=dy*inv, oz=dz*inv;
    // 接收面必须朝向发光面（否则光打在背面）；!>= 写法同时挡住 NaN
    float nr = nx*ox + ny*oy + nz*oz;
    if (!(nr >= 0.02f)) continue;
    // 发光面法线朝向接收点；双面模式取绝对值（和 emis_kernel 一致），
    // 单面模式只认朝向接收点的那一侧
    float nlRaw = q[3]*(-ox) + q[4]*(-oy) + q[5]*(-oz);
    float nl = g_radSingleSided ? nlRaw : fabsf(nlRaw);
    if (!(nl >= 0.02f)) continue;
    if (enableOcc && occN > 0) {
      int blocked = bvhNodes ? rad_occluded_bvh(occ, bvhIdx, bvhNodes, px,py,pz, ox,oy,oz, dist)
                             : rad_occluded(occ, occBox, occN, px,py,pz, ox,oy,oz, dist);
      if (blocked) continue;
    }
    /* 软化：把聚合光源当等效半径 R 的球，远场 R→0 时逐位退化为 1/d² */
    float d2 = dist*dist, r2 = q[9]*q[9];
    float w = (nl * nr) / (d2 > r2 ? d2 : r2);
    accR += q[6]*w; accG += q[7]*w; accB += q[8]*w;
  }
  out[r*3+0]=accR; out[r*3+1]=accG; out[r*3+2]=accB;
}

__global__ void rad_add_kernel(float *acc, const float *cur, int recvN)
{
  int r = blockIdx.x * blockDim.x + threadIdx.x;
  if (r >= recvN) return;
  acc[r*3+0] += cur[r*3+0];
  acc[r*3+1] += cur[r*3+1];
  acc[r*3+2] += cur[r*3+2];
}

// 每面的二次发光功率（albedo 亮度 × 辐照度 × 面积），用于按贡献剔除暗面。
__global__ void rad_power_kernel(const float *recv, int recvN, const float *irr, float *power)
{
  int r = blockIdx.x * blockDim.x + threadIdx.x;
  if (r >= recvN) return;
  const float *v = recv + r * 16;
  float e1x=v[3]-v[0], e1y=v[4]-v[1], e1z=v[5]-v[2];
  float e2x=v[6]-v[0], e2y=v[7]-v[1], e2z=v[8]-v[2];
  float cx=e1y*e2z-e1z*e2y, cy=e1z*e2x-e1x*e2z, cz=e1x*e2y-e1y*e2x;
  float len=sqrtf(cx*cx+cy*cy+cz*cz);
  float area = (len < 1e-6f || v[15] > 0.5f) ? 0.0f : 0.5f*len; /* 发光面不二次发光 */
  float alb = (v[12]+v[13]+v[14]) / 3.0f;
  power[r] = alb * (irr[r*3+0]+irr[r*3+1]+irr[r*3+2]) * area;
}

// 求最大值：正浮点的 int 位序单调，直接用 atomicMax 做整数比较。
__global__ void rad_max_kernel(const float *v, int n, int *outInt)
{
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  int b = __float_as_int(v[i]);
  if (b > 0) atomicMax(outInt, b);
}

// 功率求和（诊断：剔除掉了多少能量）
__global__ void rad_sum_kernel(const float *v, int n, float *out)
{
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  atomicAdd(out, v[i]);
}

__global__ void rad_to_emit_cull(const float *recv, int recvN, const float *irr,
                                 float thresh, int *counter, int maxOut, float *emit,
                                 float *keptSum)
{
  int r = blockIdx.x * blockDim.x + threadIdx.x;
  if (r >= recvN) return;
  const float *v = recv + r * 16;
  float e1x=v[3]-v[0], e1y=v[4]-v[1], e1z=v[5]-v[2];
  float e2x=v[6]-v[0], e2y=v[7]-v[1], e2z=v[8]-v[2];
  float cx=e1y*e2z-e1z*e2y, cy=e1z*e2x-e1x*e2z, cz=e1x*e2y-e1y*e2x;
  float len=sqrtf(cx*cx+cy*cy+cz*cz);
  if (len < 1e-6f || v[15] > 0.5f) return;
  float area=0.5f*len;
  float alb = (v[12]+v[13]+v[14]) / 3.0f;
  float pw = alb * (irr[r*3+0]+irr[r*3+1]+irr[r*3+2]) * area;
  if (pw <= thresh) return;
  if (keptSum) atomicAdd(keptSum, pw);
  int slot = atomicAdd(counter, 1);
  if (slot >= maxOut) return;
  float *o = emit + (size_t)slot * SLM_EMIT_STRIDE;
  o[0]=(v[0]+v[3]+v[6])/3.0f;
  o[1]=(v[1]+v[4]+v[7])/3.0f;
  o[2]=(v[2]+v[5]+v[8])/3.0f;
  o[3]=cx/len; o[4]=cy/len; o[5]=cz/len;
  o[6]=v[12]*irr[r*3+0]*area;
  o[7]=v[13]*irr[r*3+1]*area;
  o[8]=v[14]*irr[r*3+2]*area;
  o[9]=0.0f;   /* 逐面光源保持点光源模型，基准结果逐位不变 */
}

// 把本轮辐照度转成下一轮的二次面光源：emit = 接收面颜色 × 辐照度 × 面积
// recv 的前 9 float 是顶点，颜色需要从顶点里带；这里约定 recv[12..14] 额外存线性 albedo，
// recv[15] 是 emisFlag（1 = 本面自己就是发光面）。
// 发光面自己不再参与二次发光：否则它把自己算成光源，能量凭空放大（自激励）。
__global__ void rad_to_emit(const float *recv, int recvN, const float *irr, float *emit)
{
  int r = blockIdx.x * blockDim.x + threadIdx.x;
  if (r >= recvN) return;
  const float *v = recv + r * 16;
  float *o = emit + (size_t)r * SLM_EMIT_STRIDE;
  if (v[15] > 0.5f) { for(int k=0;k<SLM_EMIT_STRIDE;k++) o[k]=0.0f; return; }
  float e1x=v[3]-v[0], e1y=v[4]-v[1], e1z=v[5]-v[2];
  float e2x=v[6]-v[0], e2y=v[7]-v[1], e2z=v[8]-v[2];
  float cx=e1y*e2z-e1z*e2y, cy=e1z*e2x-e1x*e2z, cz=e1x*e2y-e1y*e2x;
  float len=sqrtf(cx*cx+cy*cy+cz*cz);
  if (len < 1e-6f) { for(int k=0;k<SLM_EMIT_STRIDE;k++) o[k]=0.0f; return; }
  float area=0.5f*len;
  o[0]=(v[0]+v[3]+v[6])/3.0f;
  o[1]=(v[1]+v[4]+v[7])/3.0f;
  o[2]=(v[2]+v[5]+v[8])/3.0f;
  o[3]=cx/len; o[4]=cy/len; o[5]=cz/len;
  // 二次光源 = albedo × 收到的辐照度 × 面积（能量守恒的漫反射近似）
  o[6]=v[12]*irr[r*3+0]*area;
  o[7]=v[13]*irr[r*3+1]*area;
  o[8]=v[14]*irr[r*3+2]*area;
  o[9]=0.0f;   /* 逐面光源保持点光源模型，基准结果逐位不变 */
}

/* ---------------- 二次光源聚类（CPU，法线分桶） ----------------
   上一版失败的原因不是「聚合」本身，而是「只按空间分格、把朝向不同的面平均成一条法线」：
   地板(+Y) 和墙(-X) 落进同一格 → 平均法线指向斜上方 → nl = |n̄·(-o)| 恒小于各自的
   |n_i·(-o)|，间接光总量掉 18%（实测 -18.4%）。桶内法线方差小，平均法线才成立，
   所以 key 里必须带法线量化。

   在 CPU 做而不是 kernel：key 是 6 维、桶天然稀疏，CPU 哈希表不用预分配格数组；
   8880 个面线性插入 ≈ 1 ms，比再写一套 CUDA 归约简单得多，且便于诊断。

   能量守恒：rgb 功率分别相加；位置/法线按功率加权；等效半径 R = sqrt(总面积/π)，
   rad_kernel 用 max(d², R²) 做近场软化（远场 R→0 时逐位退化为点光源）。 */

static unsigned long long rad_bin_hash(int ix,int iy,int iz,int qx,int qy,int qz)
{
  unsigned long long h = 1469598103934665603ull;
  int v[6]; int i;
  v[0]=ix; v[1]=iy; v[2]=iz; v[3]=qx; v[4]=qy; v[5]=qz;
  for (i=0;i<6;i++) { h ^= (unsigned long long)(unsigned int)v[i]; h *= 1099511628211ull; }
  return h ? h : 1ull;
}

/* 返回聚合后的光源数（每条写 SLM_EMIT_STRIDE float 到 out）。
   sumIn/sumOut 返回聚合前/后的总功率（rgb 之和），用来确认能量守恒。 */
static int rad_cluster_host(const float *recv, int recvN, const float *irr,
                            float cell, float *out, int maxOut,
                            double *sumIn, double *sumOut)
{
  int i, n = 0, cap = 1, mask;
  unsigned long long *keys;
  float *acc;
  float invCell;
  double in = 0.0, ou = 0.0;

  if (sumIn) *sumIn = 0.0;
  if (sumOut) *sumOut = 0.0;
  if (cell <= 0.0f || !recv || !irr || !out || maxOut < 1) return 0;
  invCell = 1.0f / cell;
  while (cap < recvN * 2) cap <<= 1;
  mask = cap - 1;
  keys = (unsigned long long*)calloc((size_t)cap, sizeof(unsigned long long));
  acc  = (float*)calloc((size_t)cap * 11u, sizeof(float));
  if (!keys || !acc) { free(keys); free(acc); return 0; }

  for (i = 0; i < recvN; i++) {
    const float *v = recv + (size_t)i * 16u;
    float e1x, e1y, e1z, e2x, e2y, e2z, cx, cy, cz, len, area, ax, ay, az;
    float pr, pg, pb, w;
    int ix, iy, iz, qx, qy, qz, idx;
    unsigned long long k;
    float *a;

    if (v[15] > 0.5f) continue;                 /* 发光面不二次发光（防自激励） */
    e1x=v[3]-v[0]; e1y=v[4]-v[1]; e1z=v[5]-v[2];
    e2x=v[6]-v[0]; e2y=v[7]-v[1]; e2z=v[8]-v[2];
    ax=e1y*e2z-e1z*e2y; ay=e1z*e2x-e1x*e2z; az=e1x*e2y-e1y*e2x;
    len=sqrtf(ax*ax+ay*ay+az*az);
    if (len < 1e-6f) continue;
    area = 0.5f*len;
    ax/=len; ay/=len; az/=len;

    /* 二次光源 = albedo × 辐照度 × 面积，与 rad_to_emit 同一口径 */
    pr=v[12]*irr[i*3+0]*area;
    pg=v[13]*irr[i*3+1]*area;
    pb=v[14]*irr[i*3+2]*area;
    w = pr+pg+pb;
    if (!(w > 0.0f)) continue;
    in += (double)w;

    cx=(v[0]+v[3]+v[6])/3.0f;
    cy=(v[1]+v[4]+v[7])/3.0f;
    cz=(v[2]+v[5]+v[8])/3.0f;
    ix=(int)floorf(cx*invCell); iy=(int)floorf(cy*invCell); iz=(int)floorf(cz*invCell);
    /* 法线量化到 [-1,1] 的 5 档；桶内法线相近，平均才有意义 */
    qx=(int)floorf((ax+1.0f)*2.0f);
    qy=(int)floorf((ay+1.0f)*2.0f);
    qz=(int)floorf((az+1.0f)*2.0f);

    k = rad_bin_hash(ix,iy,iz,qx,qy,qz);
    idx = (int)(k & (unsigned long long)mask);
    while (keys[idx] != 0ull && keys[idx] != k) idx = (idx+1) & mask;
    if (keys[idx] == 0ull) keys[idx] = k;

    a = acc + (size_t)idx * 11u;
    a[0]+=pr;      a[1]+=pg;      a[2]+=pb;
    a[3]+=cx*w;    a[4]+=cy*w;    a[5]+=cz*w;
    a[6]+=ax*w;    a[7]+=ay*w;    a[8]+=az*w;
    a[9]+=area;
    a[10]+=w;
  }

  /* 紧凑写出 */
  {
    /* 软化默认关：实测 cell=1.0 时不开软化辐照度偏差 max 0.23（峰值 15.5），
       开了反而 -2.66%（max 2.35）—— 桶小的时候等效圆盘半径过大，属于过度修正。
       只在大 cell（>2m）才需要，用 SEED_GPU_RAD_NBIN_SOFT=1 打开。 */
    int soft = getenv("SEED_GPU_RAD_NBIN_SOFT") ? 1 : 0;
  for (i = 0; i < cap; i++) {
    float *a, *o, wsum, nl;
    if (keys[i] == 0ull) continue;
    if (n >= maxOut) break;
    a = acc + (size_t)i * 11u;
    wsum = a[10];
    if (!(wsum > 0.0f)) continue;
    o = out + (size_t)n * SLM_EMIT_STRIDE;
    o[0]=a[3]/wsum; o[1]=a[4]/wsum; o[2]=a[5]/wsum;
    nl = sqrtf(a[6]*a[6]+a[7]*a[7]+a[8]*a[8]);
    if (nl < 1e-6f) { o[3]=0.0f; o[4]=0.0f; o[5]=0.0f; }
    else            { o[3]=a[6]/nl; o[4]=a[7]/nl; o[5]=a[8]/nl; }
    o[6]=a[0]; o[7]=a[1]; o[8]=a[2];
    o[9]= soft ? sqrtf(a[9]/3.14159265f) : 0.0f;   /* 0 = 点光源模型（默认） */
    ou += (double)(a[0]+a[1]+a[2]);
    n++;
  }
  }
  if (sumIn)  *sumIn  = in;
  if (sumOut) *sumOut = ou;
  if (getenv("SEED_GPU_RAD_NBIN_DBG")) {
    int q2;
    for (q2 = 0; q2 < n && q2 < 14; q2++) {
      const float *o = out + (size_t)q2*SLM_EMIT_STRIDE;
      printf("[rad] clu%d c=(%.2f %.2f %.2f) n=(%.3f %.3f %.3f) p=(%.4f %.4f %.4f) R=%.3f\n",
             q2, (double)o[0],(double)o[1],(double)o[2],
             (double)o[3],(double)o[4],(double)o[5],
             (double)o[6],(double)o[7],(double)o[8],(double)o[9]);
    }
    fflush(stdout);
  }
  free(keys); free(acc);
  return n;
}

/* 单/双面发光开关（见 g_radSingleSided）。宿主 SEED_GPU_EM_PHYS=1 时置 1；
   返回设置后的值；cudaMemcpyToSymbol 失败返回 -1，调用方应视为未生效。 */
static int s_radSingleSidedHost = 0;  /* host 镜像（device 变量不能在 host 直接读） */
extern "C" __declspec(dllexport) int slm_rad_set_sided(int single)
{
  int v = single ? 1 : 0;
  if (cudaMemcpyToSymbol(g_radSingleSided, &v, sizeof(int)) != cudaSuccess) return -1;
  s_radSingleSidedHost = v;
  return v;
}

/* 面光源模式的状态（由 slm_rad_bake_face 设置，slm_rad_bake 内部读取）。
   默认 NULL = 旧点光源路径，逐位兼容。 */
static const float *s_radFace = NULL;
static int s_radFaceN = 0;

/* 前向声明：包装函数定义在 slm_rad_bake 之后（全文末尾） */
extern "C" __declspec(dllexport) int slm_rad_bake(const float *recv, int recvN,
                                                   const float *emit, int emitN,
                                                   const float *occ, int occN,
                                                   int bounce, float *out);

extern "C" __declspec(dllexport) int slm_rad_bake(const float *recv, int recvN,
                                                   const float *emit, int emitN,
                                                   const float *occ, int occN,
                                                   int bounce, float *out)
{
  if (!recv || !emit || !out || recvN < 1 || emitN < 1) { g_lastErr = 40; return 0; }
  if (bounce < 0) bounce = 0;
  if (bounce > 4) bounce = 4;
  // 每轮追加 recvN 个二次光源：总数 = emitN + recvN*bounce
  int maxEmit = emitN + recvN * bounce;
  if (recvN > SLM_MAX_TRIS || maxEmit > SLM_MAX_TRIS) { g_lastErr = 41; return 0; }

  if (recvN > g_radCap || maxEmit > g_radCap) {
    rad_release();
    g_radCap = recvN > maxEmit ? recvN : maxEmit;
    if (cudaMalloc((void**)&g_dRadRecv, (size_t)g_radCap*16*sizeof(float)) != cudaSuccess ||
        cudaMalloc((void**)&g_dRadEmit, (size_t)g_radCap*SLM_EMIT_STRIDE*sizeof(float)) != cudaSuccess ||
        cudaMalloc((void**)&g_dRadOcc,  (size_t)g_radCap*9*sizeof(float)) != cudaSuccess ||
        cudaMalloc((void**)&g_dRadBox,  (size_t)g_radCap*4*sizeof(float)) != cudaSuccess ||
        cudaMalloc((void**)&g_dRadAcc,  (size_t)g_radCap*3*sizeof(float)) != cudaSuccess ||
        cudaMalloc((void**)&g_dRadTmp,  (size_t)g_radCap*3*sizeof(float)) != cudaSuccess ||
        cudaMalloc((void**)&g_dRadPow,  (size_t)g_radCap*sizeof(float)) != cudaSuccess ||
        cudaMalloc((void**)&g_dRadCnt,  sizeof(int)) != cudaSuccess ||
        cudaMalloc((void**)&g_dRadMax,  sizeof(int)) != cudaSuccess ||
        cudaMalloc((void**)&g_dRadSum,  2*sizeof(float)) != cudaSuccess) {
      g_lastErr = 42; rad_release(); return 0;
    }
  }
  // 接收面：16 float/面（顶点9 + 法线3 + 线性albedo3 + emisFlag）
  if (cudaMemcpy(g_dRadRecv, recv, (size_t)recvN*16*sizeof(float), cudaMemcpyHostToDevice) != cudaSuccess) {
    g_lastErr = 43; return 0;
  }
  // 原始发光面：host 是 9 float/条，device 是 SLM_EMIT_STRIDE/条（末位 R=0 = 点光源）
  {
    static float *s_emit10 = NULL;
    static int s_emit10Cap = 0;
    if (emitN > s_emit10Cap) {
      free(s_emit10);
      s_emit10Cap = emitN;
      s_emit10 = (float*)malloc((size_t)s_emit10Cap * SLM_EMIT_STRIDE * sizeof(float));
    }
    if (!s_emit10) { g_lastErr = 44; return 0; }
    for (int i = 0; i < emitN; i++) {
      memcpy(s_emit10 + (size_t)i * SLM_EMIT_STRIDE, emit + (size_t)i * 9u, 9u * sizeof(float));
      s_emit10[(size_t)i * SLM_EMIT_STRIDE + 9] = 0.0f;
    }
    if (cudaMemcpy(g_dRadEmit, s_emit10, (size_t)emitN*SLM_EMIT_STRIDE*sizeof(float), cudaMemcpyHostToDevice) != cudaSuccess) {
      g_lastErr = 44; return 0;
    }
  }
  /* 面光源模式：把 host 的发光面顶点上传到 device（与 emit 一一对应，只用于 b=0 的直接光） */
  if (s_radFace && s_radFaceN > 0) {
    if (s_radFaceN > g_dRadFaceCap) {
      if (g_dRadFace) cudaFree(g_dRadFace);
      g_dRadFaceCap = s_radFaceN;
      if (cudaMalloc((void**)&g_dRadFace, (size_t)g_dRadFaceCap*12u*sizeof(float)) != cudaSuccess) {
        g_dRadFace = NULL; g_dRadFaceCap = 0; g_lastErr = 59; return 0;
      }
    }
    if (cudaMemcpy(g_dRadFace, s_radFace, (size_t)s_radFaceN*12u*sizeof(float), cudaMemcpyHostToDevice) != cudaSuccess) {
      g_lastErr = 60; return 0;
    }
  }
  int oc = occN > g_radCap ? g_radCap : occN;
  int useBvh = 0, noBox = 0;
  int prof = getenv("SEED_GPU_RADDEBUG") ? 1 : 0;
  cudaEvent_t evA, evB, evC;
  if (prof) {
    cudaEventCreate(&evA); cudaEventCreate(&evB); cudaEventCreate(&evC);
    cudaEventRecord(evA);
  }
  {
    const char *lo = getenv("SEED_GPU_RAD_LINEAR_OCC");
    if (lo && atoi(lo) == 2) noBox = 1; /* 调试：线性遍历且不做 2D 盒剔除 */
  }
  if (oc > 0) {
    if (cudaMemcpy(g_dRadOcc, occ, (size_t)oc*9*sizeof(float), cudaMemcpyHostToDevice) != cudaSuccess) {
      g_lastErr = 45; return 0;
    }
    /* 遮挡 BVH：建不起来就退回逐三角形遍历（结果一样，只是慢）。
       SEED_GPU_RAD_LINEAR_OCC=1 强制线性遍历，用于验证 BVH 与旧路径逐像素一致。 */
    useBvh = getenv("SEED_GPU_RAD_LINEAR_OCC") ? 0 : rad_bvh_build(occ, oc);
    // box = (minX, maxX, minZ, maxZ)
    float *hostBox = (float *)malloc((size_t)oc*4*sizeof(float));
    for (int t=0;t<oc;t++) {
      const float *p = occ + t*9;
      float mnx=p[0],mxx=p[0],mnz=p[2],mxz=p[2];
      for (int k=1;k<3;k++) {
        if (p[k*3+0]<mnx) mnx=p[k*3+0];
        if (p[k*3+0]>mxx) mxx=p[k*3+0];
        if (p[k*3+2]<mnz) mnz=p[k*3+2];
        if (p[k*3+2]>mxz) mxz=p[k*3+2];
      }
      hostBox[t*4+0]=mnx; hostBox[t*4+1]=mxx; hostBox[t*4+2]=mnz; hostBox[t*4+3]=mxz;
    }
    if (cudaMemcpy(g_dRadBox, hostBox, (size_t)oc*4*sizeof(float), cudaMemcpyHostToDevice) != cudaSuccess) {
      free(hostBox); g_lastErr = 46; return 0;
    }
    free(hostBox);
  }
  cudaMemset(g_dRadAcc, 0, (size_t)recvN*3*sizeof(float));
  if (prof) cudaEventRecord(evB);

  int blk = 128;
  int grd = (recvN + blk - 1) / blk;
  int curEmit = emitN;
  /* 二次光源剔除比例：功率低于 max*frac 的面不参与下一轮（0 = 全保留，老行为）。
     默认 0.0005：实测主场景保留 ~9% 的面、间接光能量掉 0.30%，烘焙 596→97 ms。
     frac 越大越快，但暗面反射的光会丢；SEED_GPU_RAD_CULL=0 关闭。 */
  float cullFrac = 0.0005f;
  {
    const char *cf = getenv("SEED_GPU_RAD_CULL");
    if (cf) cullFrac = (float)atof(cf);
    if (cullFrac < 0.0f) cullFrac = 0.0f;
    if (cullFrac > 0.5f) cullFrac = 0.5f;
  }
  /* 二次光源聚类格边长（米）：>0 时把本轮的二次发射面按「空间格 × 法线桶」合并，
     功率相加（能量守恒、不丢光），比剔除准、比全量快一个量级。0 = 关闭。 */
  float clusterCell = 0.0f;
  {
    const char *cv = getenv("SEED_GPU_RAD_NBIN");
    if (cv) clusterCell = (float)atof(cv);
    if (clusterCell < 0.0f) clusterCell = 0.0f;
  }
  for (int b=0; b<=bounce; b++) {
    if (b == 0 && s_radFace && s_radFaceN > 0) {
      /* 原始发光面：真正的三角形面积分，光斑轮廓跟着灯的形状，不是一串圆点。 */
      rad_face_kernel<<<grd, blk>>>(g_dRadRecv, recvN, g_dRadFace, s_radFaceN,
                             g_dRadOcc, noBox ? NULL : g_dRadBox, oc,
                             useBvh ? g_dRadNodes : NULL,
                             useBvh ? g_dRadIdx : NULL,
                             oc>0?1:0, s_radSingleSidedHost, g_dRadTmp);
    } else {
      rad_kernel<<<grd, blk>>>(g_dRadRecv, recvN, g_dRadEmit, curEmit,
                             g_dRadOcc, noBox ? NULL : g_dRadBox, oc,
                             useBvh ? g_dRadNodes : NULL,
                             useBvh ? g_dRadIdx : NULL,
                             oc>0?1:0, g_dRadTmp);
    }
    // 累加到 acc
    rad_add_kernel<<<grd, blk>>>(g_dRadAcc, g_dRadTmp, recvN);
    if (b < bounce) {
      /* 用本轮新增辐照度 g_dRadTmp 生成下一轮二次光源，直接覆写到 g_dRadEmit[0..]：
         上一轮光源（含 b=0 原始发光面）已累加进 g_dRadAcc，绝不能保留在 g_dRadEmit 里，
         否则 b>=1 的 rad_kernel 会把原始灯管当质心点光源重复累加，把条状光斑打成圆点！ */
      if (clusterCell > 0.0f) {
        static float *s_hostIrr = NULL;
        static int s_hostIrrCap = 0;
        static float *s_cluOut = NULL;
        static int s_cluOutCap = 0;
        int cn, cnMax;
        double sIn = 0.0, sOut = 0.0;
        if (recvN > s_hostIrrCap) {
          free(s_hostIrr);
          s_hostIrrCap = recvN;
          s_hostIrr = (float*)malloc((size_t)s_hostIrrCap * 3u * sizeof(float));
        }
        if (recvN > s_cluOutCap) {
          free(s_cluOut);
          s_cluOutCap = recvN;
          s_cluOut = (float*)malloc((size_t)s_cluOutCap * SLM_EMIT_STRIDE * sizeof(float));
        }
        if (!s_hostIrr || !s_cluOut ||
            cudaMemcpy(s_hostIrr, g_dRadTmp, (size_t)recvN*3*sizeof(float),
                       cudaMemcpyDeviceToHost) != cudaSuccess) {
          g_lastErr = 49; return 0;
        }
        cnMax = g_radCap;
        if (cnMax > recvN) cnMax = recvN;
        cn = rad_cluster_host(recv, recvN, s_hostIrr, clusterCell, s_cluOut, cnMax, &sIn, &sOut);
        if (cn <= 0) {
          if (prof) printf("[rad] nbin: 本轮无二次光源，后续反弹跳过\n");
          break;
        }
        if (cudaMemcpy(g_dRadEmit, s_cluOut,
                       (size_t)cn * SLM_EMIT_STRIDE * sizeof(float),
                       cudaMemcpyHostToDevice) != cudaSuccess) {
          g_lastErr = 50; return 0;
        }
        if (prof)
          printf("[rad] nbin cell=%.2f 二次光源 %d（%.1f%%），能量 %.2f%%\n",
                 (double)clusterCell, cn,
                 100.0 * (double)cn / (double)recvN,
                 sIn > 0.0 ? 100.0 * sOut / sIn : 100.0);
        curEmit = cn;
      } else if (cullFrac > 0.0f) {
        int zero = 0, cnt = 0;
        float maxPow = 0.0f, sums[2] = {0.0f, 0.0f};
        cudaMemset(g_dRadCnt, 0, sizeof(int));
        cudaMemset(g_dRadMax, 0, sizeof(int));
        cudaMemset(g_dRadSum, 0, 2*sizeof(float));
        rad_power_kernel<<<grd, blk>>>(g_dRadRecv, recvN, g_dRadTmp, g_dRadPow);
        rad_max_kernel<<<grd, blk>>>(g_dRadPow, recvN, g_dRadMax);
        cudaMemcpy(&zero, g_dRadMax, sizeof(int), cudaMemcpyDeviceToHost);
        memcpy(&maxPow, &zero, sizeof(float));
        if (prof) rad_sum_kernel<<<grd, blk>>>(g_dRadPow, recvN, g_dRadSum);
        rad_to_emit_cull<<<grd, blk>>>(g_dRadRecv, recvN, g_dRadTmp,
                                       maxPow * cullFrac, g_dRadCnt,
                                       g_radCap, g_dRadEmit,
                                       prof ? g_dRadSum + 1 : NULL);
        cudaMemcpy(&cnt, g_dRadCnt, sizeof(int), cudaMemcpyDeviceToHost);
        if (cnt > g_radCap) cnt = g_radCap;
        if (cnt <= 0) {
          if (prof) printf("[rad] cull: 本轮无二次光源，后续反弹跳过\n");
          break;
        }
        if (prof) {
          cudaMemcpy(sums, g_dRadSum, 2*sizeof(float), cudaMemcpyDeviceToHost);
          printf("[rad] cull frac=%.4f maxPower=%.4f 二次光源 %d（%.1f%% 保留，能量保留 %.2f%%）\n",
                 (double)cullFrac, (double)maxPow, cnt,
                 100.0 * (double)cnt / (double)recvN,
                 sums[0] > 0.0f ? 100.0 * (double)sums[1] / (double)sums[0] : 100.0);
        }
        curEmit = cnt;
      } else {
        int nNext = recvN < g_radCap ? recvN : g_radCap;
        rad_to_emit<<<grd, blk>>>(g_dRadRecv, nNext, g_dRadTmp, g_dRadEmit);
        curEmit = nNext;
      }
    }
  }
  if (cudaMemcpy(out, g_dRadAcc, (size_t)recvN*3*sizeof(float), cudaMemcpyDeviceToHost) != cudaSuccess) {
    g_lastErr = 47; return 0;
  }
  /* 邻域平滑在主机端做：irr 已回读到 out，按共享顶点把相邻面的值平均，
     消除逐三角形常量的低模块状。runtime 写回逻辑不变。 */
  rad_smooth_irr(recv, recvN, out);
  cudaError_t e = cudaGetLastError();
  if (e != cudaSuccess) { g_lastErr = 48; return 0; }
  if (prof) {
    float msBuild = 0.0f, msKernel = 0.0f;
    cudaEventRecord(evC);
    cudaEventSynchronize(evC);
    cudaEventElapsedTime(&msBuild, evA, evB);
    cudaEventElapsedTime(&msKernel, evB, evC);
    printf("[rad] prof build+upload=%.1fms kernel+readback=%.1fms leaf=%d bvh=%d\n",
           (double)msBuild, (double)msKernel, g_bvLeaf, useBvh);
    cudaEventDestroy(evA); cudaEventDestroy(evB); cudaEventDestroy(evC);
  }
  return 1;
}

/* 面光源包装：设置 host 侧 face 指针后调用同一套 slm_rad_bake。
   slm_rad_bake 在 b=0 时若检测到 s_radFace 就走三角形面积分。 */
extern "C" __declspec(dllexport) int slm_rad_bake_face(const float *recv, int recvN,
                                                       const float *emit, int emitN,
                                                       const float *face, int faceN,
                                                       const float *occ, int occN,
                                                       int bounce, float *out)
{
  s_radFace = face; s_radFaceN = faceN;
  int rc = slm_rad_bake(recv, recvN, emit, emitN, occ, occN, bounce, out);
  s_radFace = NULL; s_radFaceN = 0;
  return rc;
}
