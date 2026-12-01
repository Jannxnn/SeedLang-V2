// SeedLang 混合渲染：CUDA 侧屏幕空间环境光遮蔽（SSAO）。
//
// 为什么是一个 DLL 而不是链接进 exe：
//   D3D12 宿主由 MinGW gcc 编译，nvcc 的 host 编译器是 MSVC cl.exe。
//   两套 CRT 的 .o/.obj 不能混链，但 **DLL 的 C ABI 边界是稳定的** ——
//   MinGW 用 LoadLibrary + GetProcAddress 调这里导出的函数，只传裸指针和标量。
//   已验证：RTX 3080 / CUDA 13.2 / sm_86。
//
// 数据流（每帧，单向一圈，不做 interop）：
//   D3D12 1x 深度 → 回读堆 → 主机 float 缓冲
//     → 本 DLL 的 kernel（重建世界坐标 → 半球采样 → 遮蔽率）
//     → 主机 float 缓冲 → 调用方转 half → 上传成 R16_FLOAT 纹理
//     → D3D12 场景 pass 采样，只乘环境光项。
//
// 每帧搬运量：depth 4B/px + ao 4B/px（1920×1080 ≈ 16 MB）。走 PCIe 远没到瓶颈，
// 代价是 AO 用上一帧的深度 —— 镜头快速平移时遮蔽会滞后一帧，静止时无差别。

#include <cuda_runtime.h>
#include <math_constants.h>
#include <stdio.h>

#define SAO_SAMPLES 16

// 半球采样核：Cosine 加权分布的近似（z 为法线方向），预先归一化到 [0,1] 长度。
// 用常量表而不是运行时算，避免每像素 16 次三角函数。
__constant__ float c_kernel[SAO_SAMPLES][3] = {
    {0.5380f, 0.1050f, 0.8360f}, {0.2210f, 0.4590f, 0.8600f},
    {0.7020f, 0.4130f, 0.5790f}, {0.1060f, 0.7670f, 0.6320f},
    {0.8420f, 0.2210f, 0.4920f}, {0.3860f, 0.2030f, 0.9000f},
    {0.0780f, 0.2110f, 0.9740f}, {0.6110f, 0.7120f, 0.3470f},
    {0.9520f, 0.0410f, 0.3030f}, {0.0430f, 0.5290f, 0.8470f},
    {0.2800f, 0.8840f, 0.3740f}, {0.7340f, 0.6360f, 0.2400f},
    {0.1550f, 0.0980f, 0.9830f}, {0.4710f, 0.3220f, 0.8220f},
    {0.8690f, 0.4890f, 0.0770f}, {0.3290f, 0.6110f, 0.7200f},
};

typedef struct {
  float invVP[16]; // 行主序，和 C 侧 sl_gpu_mat4_mul 的输出一致
  float vp[16];
  float eye[4];
  int w, h;      // 深度缓冲（降采样后）的尺寸
  int fw, fh;    // 全分辨率尺寸
  int step;      // 降采样倍数：缓冲坐标 * step = 全分辨率像素
  float radius;
  float bias;
  float strength;
} SaoArgs;

__device__ __forceinline__ float3 mul_row(float4 v, const float *m)
{
  // 行向量 × 矩阵：v' = v * M（与渲染器同一约定，不能写成 M * v）
  float4 o;
  o.x = v.x * m[0] + v.y * m[4] + v.z * m[8] + v.w * m[12];
  o.y = v.x * m[1] + v.y * m[5] + v.z * m[9] + v.w * m[13];
  o.z = v.x * m[2] + v.y * m[6] + v.z * m[10] + v.w * m[14];
  o.w = v.x * m[3] + v.y * m[7] + v.z * m[11] + v.w * m[15];
  return make_float3(o.x, o.y, o.z);
}

__device__ __forceinline__ float3 view_pos(float d, int x, int y, const SaoArgs &a)
{
  // 缓冲坐标要换算回全分辨率像素，否则半分辨率下重建出来的坐标只覆盖左上角
  float nx = ((x + 0.5f) * a.step) * 2.0f / a.fw - 1.0f;
  float ny = 1.0f - ((y + 0.5f) * a.step) * 2.0f / a.fh;
  float4 ch = make_float4(nx, ny, d, 1.0f);
  float3 wp = mul_row(ch, a.invVP);
  // mul_row 只返回 xyz，w 丢了 —— 这里重新算一次 w 做透视除法
  float w = ch.x * a.invVP[3] + ch.y * a.invVP[7] + ch.z * a.invVP[11] + ch.w * a.invVP[15];
  float iw = fabsf(w) > 1e-9f ? 1.0f / w : 0.0f;
  return make_float3(wp.x * iw, wp.y * iw, wp.z * iw);
}

__device__ __forceinline__ float hash12(float2 p)
{
  float d = p.x * 12.9898f + p.y * 78.233f;
  float s = sinf(d) * 43758.5453f;
  return s - floorf(s);
}

__global__ void ssao_kernel(const float *__restrict__ depth, float *__restrict__ out, SaoArgs a)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= a.w || y >= a.h)
    return;

  int i = y * a.w + x;
  float d = depth[i];
  if (d <= 0.0f || d >= 0.999999f) {
    out[i] = 1.0f;
    return;
  }

  float3 P = view_pos(d, x, y, a);

  // 法线：用相邻像素重建的世界坐标做叉积（没有 G-Buffer，这是唯一来源）。
  int xm = x > 0 ? x - 1 : x, xp = x < a.w - 1 ? x + 1 : x;
  int ym = y > 0 ? y - 1 : y, yp = y < a.h - 1 ? y + 1 : y;
  float3 Px0 = view_pos(depth[y * a.w + xm], xm, y, a);
  float3 Px1 = view_pos(depth[y * a.w + xp], xp, y, a);
  float3 Py0 = view_pos(depth[ym * a.w + x], x, ym, a);
  float3 Py1 = view_pos(depth[yp * a.w + x], x, yp, a);
  float3 dx = make_float3(Px1.x - Px0.x, Px1.y - Px0.y, Px1.z - Px0.z);
  float3 dy = make_float3(Py1.x - Py0.x, Py1.y - Py0.y, Py1.z - Py0.z);
  float3 n = make_float3(dx.y * dy.z - dx.z * dy.y, dx.z * dy.x - dx.x * dy.z,
                         dx.x * dy.y - dx.y * dy.x);
  float nl = sqrtf(n.x * n.x + n.y * n.y + n.z * n.z);
  if (nl < 1e-12f) {
    out[i] = 1.0f;
    return;
  }
  n = make_float3(n.x / nl, n.y / nl, n.z / nl);
  // 朝相机一侧：叉积的旋向取决于投影手性，直接按视线翻转最稳
  float3 toEye = make_float3(a.eye[0] - P.x, a.eye[1] - P.y, a.eye[2] - P.z);
  if (n.x * toEye.x + n.y * toEye.y + n.z * toEye.z < 0.0f)
    n = make_float3(-n.x, -n.y, -n.z);

  // 逐像素旋转采样核，避免 12 个方向在整屏上形成规则条纹
  float rnd = hash12(make_float2((float)x, (float)y)) * 6.2831853f;
  float3 helper = fabsf(n.z) < 0.9f ? make_float3(0.0f, 0.0f, 1.0f) : make_float3(1.0f, 0.0f, 0.0f);
  float3 T = make_float3(n.y * helper.z - n.z * helper.y, n.z * helper.x - n.x * helper.z,
                         n.x * helper.y - n.y * helper.x);
  float tl = sqrtf(T.x * T.x + T.y * T.y + T.z * T.z);
  if (tl > 1e-9f)
    T = make_float3(T.x / tl, T.y / tl, T.z / tl);
  float3 B = make_float3(n.y * T.z - n.z * T.y, n.z * T.x - n.x * T.z, n.x * T.y - n.y * T.x);
  float cs = cosf(rnd), sn = sinf(rnd);
  float3 Tr = make_float3(T.x * cs + B.x * sn, T.y * cs + B.y * sn, T.z * cs + B.z * sn);
  float3 Br = make_float3(n.y * Tr.z - n.z * Tr.y, n.z * Tr.x - n.x * Tr.z, n.x * Tr.y - n.y * Tr.x);

  float occ = 0.0f;
  for (int s = 0; s < SAO_SAMPLES; s++) {
    float kx = c_kernel[s][0], ky = c_kernel[s][1], kz = c_kernel[s][2];
    float3 sp = make_float3(P.x + (Tr.x * kx + Br.x * ky + n.x * kz) * a.radius,
                            P.y + (Tr.y * kx + Br.y * ky + n.y * kz) * a.radius,
                            P.z + (Tr.z * kx + Br.z * ky + n.z * kz) * a.radius);

    float4 ch = make_float4(sp.x, sp.y, sp.z, 1.0f);
    float cw = ch.x * a.vp[3] + ch.y * a.vp[7] + ch.z * a.vp[11] + ch.w * a.vp[15];
    if (cw <= 1e-6f)
      continue;
    float cx = ch.x * a.vp[0] + ch.y * a.vp[4] + ch.z * a.vp[8] + ch.w * a.vp[12];
    float cy = ch.x * a.vp[1] + ch.y * a.vp[5] + ch.z * a.vp[9] + ch.w * a.vp[13];
    float cz = ch.x * a.vp[2] + ch.y * a.vp[6] + ch.z * a.vp[10] + ch.w * a.vp[14];
    float inv = 1.0f / cw;
    float ndx = cx * inv, ndy = cy * inv, ndz = cz * inv;
    if (ndx < -1.0f || ndx > 1.0f || ndy < -1.0f || ndy > 1.0f)
      continue;
    int sx = (int)((ndx * 0.5f + 0.5f) * (float)a.fw / (float)a.step);
    int sy = (int)((0.5f - ndy * 0.5f) * (float)a.fh / (float)a.step);
    if (sx < 0 || sy < 0 || sx >= a.w || sy >= a.h)
      continue;
    float sd = depth[sy * a.w + sx];
    if (sd <= 0.0f || sd >= 0.999999f)
      continue; // 天空不算遮挡物
    // 遮挡判定必须在**世界空间**做：NDC 深度在透视投影下非线性，
    // 这个场景里地面全挤在 0.996~0.9994，用常数 bias 比较会把所有遮挡判掉。
    float3 Q = view_pos(sd, sx, sy, a);
    float qx = Q.x - a.eye[0], qy = Q.y - a.eye[1], qz = Q.z - a.eye[2];
    float sx2 = sp.x - a.eye[0], sy2 = sp.y - a.eye[1], sz2 = sp.z - a.eye[2];
    float dq = sqrtf(qx * qx + qy * qy + qz * qz); // 该像素的几何离相机多远
    float ds = sqrtf(sx2 * sx2 + sy2 * sy2 + sz2 * sz2); // 采样点离相机多远
    if (dq >= ds - a.bias)
      continue; // 几何比采样点还远 → 没挡住

    // 距离衰减按**深度差**算，不能按 |Q-P|：
    // 采样点埋进墙里时，屏幕上看得到的是墙的正面，它离地面点可能有几米，
    // 用 |Q-P| 卡半径会把最该算的墙角遮挡全部丢掉。
    float dz = ds - dq;
    if (dz > a.radius)
      continue; // 太远（前景把背景糊黑）
    occ += 1.0f - dz / a.radius;
  }

  float ao = 1.0f - occ / (float)SAO_SAMPLES;
  ao = ao < 0.0f ? 0.0f : ao;
  ao = powf(ao, a.strength);
  out[i] = ao;
}

// 可分离的深度感知模糊：横、竖各一趟 7 tap，代价从 49 次降到 14 次。
// 权重按「中心像素与邻像素的深度差」衰减，避免前景的暗部被抹到背景上。
#define SAO_BLUR_R 3

__global__ void blur_h(const float *__restrict__ ao, const float *__restrict__ depth,
                       float *__restrict__ out, int w, int h, float sharpness)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= w || y >= h)
    return;
  float dc = depth[y * w + x];
  float sum = 0.0f, wsum = 0.0f;
  for (int ox = -SAO_BLUR_R; ox <= SAO_BLUR_R; ox++) {
    int sx = min(max(x + ox, 0), w - 1);
    float d = depth[y * w + sx];
    float wgt = expf(-fabsf(d - dc) * sharpness);
    sum += ao[y * w + sx] * wgt;
    wsum += wgt;
  }
  out[y * w + x] = wsum > 1e-6f ? sum / wsum : 1.0f;
}

__global__ void blur_v(const float *__restrict__ src, const float *__restrict__ depth,
                       float *__restrict__ out, int w, int h, float sharpness)
{
  int x = blockIdx.x * blockDim.x + threadIdx.x;
  int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= w || y >= h)
    return;
  float dc = depth[y * w + x];
  float sum = 0.0f, wsum = 0.0f;
  for (int oy = -SAO_BLUR_R; oy <= SAO_BLUR_R; oy++) {
    int sy = min(max(y + oy, 0), h - 1);
    float d = depth[sy * w + x];
    float wgt = expf(-fabsf(d - dc) * sharpness);
    sum += src[sy * w + x] * wgt;
    wsum += wgt;
  }
  out[y * w + x] = wsum > 1e-6f ? sum / wsum : 1.0f;
}

static float *g_dDepth = NULL, *g_dAo = NULL, *g_dBlur = NULL, *g_dTmp = NULL;
static int g_w = 0, g_h = 0;
static int g_lastErr = 0;

extern "C" __declspec(dllexport) const char *sao_info(void)
{
  static char buf[256] = {0};
  cudaDeviceProp p;
  if (cudaGetDeviceProperties(&p, 0) != cudaSuccess)
    return "no cuda device";
  snprintf(buf, sizeof(buf), "%s sm_%d%d", p.name, p.major, p.minor);
  return buf;
}

extern "C" __declspec(dllexport) int sao_reset(void)
{
  if (g_dDepth) { cudaFree(g_dDepth); g_dDepth = NULL; }
  if (g_dAo) { cudaFree(g_dAo); g_dAo = NULL; }
  if (g_dBlur) { cudaFree(g_dBlur); g_dBlur = NULL; }
  if (g_dTmp) { cudaFree(g_dTmp); g_dTmp = NULL; }
  g_w = g_h = 0;
  return 0;
}

// depth / invVP / vp / eye 由调用方持有；out 是主机内存（调用方每帧复用同一块）。
extern "C" __declspec(dllexport) int sao_frame(const float *depth, int w, int h, int fw, int fh,
                                               int step, const float *invVP, const float *vp,
                                               const float *eye, float radius, float bias,
                                               float strength, float *out)
{
  if (!depth || !out || w <= 0 || h <= 0)
    return -1;
  if (w != g_w || h != g_h) {
    sao_reset();
    size_t n = (size_t)w * h * sizeof(float);
    if (cudaMalloc(&g_dDepth, n) != cudaSuccess) return -10;
    if (cudaMalloc(&g_dAo, n) != cudaSuccess) return -11;
    if (cudaMalloc(&g_dBlur, n) != cudaSuccess) return -12;
    if (cudaMalloc(&g_dTmp, n) != cudaSuccess) return -13;
    g_w = w;
    g_h = h;
  }

  SaoArgs a;
  for (int i = 0; i < 16; i++) {
    a.invVP[i] = invVP[i];
    a.vp[i] = vp[i];
  }
  a.eye[0] = eye[0];
  a.eye[1] = eye[1];
  a.eye[2] = eye[2];
  a.eye[3] = 0.0f;
  a.w = w;
  a.h = h;
  a.fw = fw;
  a.fh = fh;
  a.step = step < 1 ? 1 : step;
  a.radius = radius;
  a.bias = bias;
  a.strength = strength;

  size_t n = (size_t)w * h * sizeof(float);
  if (cudaMemcpy(g_dDepth, depth, n, cudaMemcpyHostToDevice) != cudaSuccess) return -20;

  dim3 blk(16, 16);
  dim3 grd((w + 15) / 16, (h + 15) / 16);
  ssao_kernel<<<grd, blk>>>(g_dDepth, g_dAo, a);
  cudaError_t e = cudaGetLastError();
  if (e != cudaSuccess) { g_lastErr = (int)e; return -30; }

  blur_h<<<grd, blk>>>(g_dAo, g_dDepth, g_dTmp, w, h, 900.0f);
  e = cudaGetLastError();
  if (e != cudaSuccess) { g_lastErr = (int)e; return -31; }
  blur_v<<<grd, blk>>>(g_dTmp, g_dDepth, g_dBlur, w, h, 900.0f);
  e = cudaGetLastError();
  if (e != cudaSuccess) { g_lastErr = (int)e; return -32; }

  if (cudaMemcpy(out, g_dBlur, n, cudaMemcpyDeviceToHost) != cudaSuccess) return -40;
  return 0;
}

extern "C" __declspec(dllexport) int sao_last_error(void) { return g_lastErr; }
