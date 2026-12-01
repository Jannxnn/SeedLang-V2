/* M6 第八步参考实现：顶点法线 + 方向光（Lambert）+ 世界矩阵进 CBV。
 *
 * 与 examples/clc/d3d12_light_seed.seed 做逐字节对拍；这里用 C + d3d12.h。
 * mat4/look_at/persp/rot_y 与 sl_gpu_rt.c 的约定一致（行主序 + 行向量）。
 *
 * 编译（MinGW-w64，优化档位需与 CLI 一致）：
 *   gcc -O3 -march=native tools/clc/sl_d3d12_light_ref.c -o d3d12_light_ref.exe -ld3d12 -ld3dcompiler
 */
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <initguid.h>
#include <windows.h>
#include <d3d12.h>
#include <d3dcompiler.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define W 128
#define H 128
#define NVERT 24

static const char *HLSL =
    "cbuffer CB : register(b0) { row_major float4x4 mvp; row_major float4x4 world;"
    " float4 lightDir; float4 lightColor; };\n"
    "Texture2D tex : register(t0);\n"
    "SamplerState smp : register(s0);\n"
    "struct VSIn { float3 p : POSITION; float3 nrm : NORMAL; };\n"
    "struct VSOut { float4 pos : SV_POSITION; float3 wpos : TEXCOORD0;"
    " float3 nrm : TEXCOORD1; float2 uv : TEXCOORD2; };\n"
    "VSOut VSMain(VSIn v) {\n"
    "  VSOut o;\n"
    "  o.wpos = mul(float4(v.p, 1.0f), world).xyz;\n"
    "  o.nrm = mul(float4(v.nrm, 0.0f), world).xyz;\n"
    "  o.pos = mul(float4(v.p, 1.0f), mvp);\n"
    "  o.uv = v.p.xy * 0.5f + 0.5f;\n"
    "  return o;\n"
    "}\n"
    "float4 PSMain(VSOut i) : SV_TARGET {\n"
    "  float4 base = tex.Sample(smp, i.uv);\n"
    "  float ndl = saturate(dot(normalize(i.nrm), normalize(lightDir.xyz)));\n"
    "  return float4(base.rgb * (0.25f + ndl * lightColor.rgb), 1.0f);\n"
    "}\n";

/* ---- 与 sl_gpu_rt.c 同约定的 mat4 ---- */
static void mat4_mul(float *out, const float *a, const float *b) {
  int r, c, k;
  for (r = 0; r < 4; r++) {
    for (c = 0; c < 4; c++) {
      float s = 0.0f;
      for (k = 0; k < 4; k++) {
        s = s + a[r * 4 + k] * b[k * 4 + c];
      }
      out[r * 4 + c] = s;
    }
  }
}

static void mat4_look_at(float *m, float ex, float ey, float ez,
                         float ax, float ay, float az) {
  float fx = ax - ex;
  float fy = ay - ey;
  float fz = az - ez;
  float fl = sqrtf(fx * fx + fy * fy + fz * fz);
  float rx, ry, rz, rl, ux, uy, uz;
  if (fl < 0.000001) {
    fl = 1.0f;
    fz = 1.0f;
  }
  fx = fx / fl;
  fy = fy / fl;
  fz = fz / fl;
  rx = fz;
  ry = 0.0f;
  rz = 0.0f - fx;
  rl = sqrtf(rx * rx + rz * rz);
  if (rl < 0.000001) {
    rx = 1.0f;
    rz = 0.0f;
    rl = 1.0f;
  }
  rx = rx / rl;
  rz = rz / rl;
  ux = fy * rz - fz * ry;
  uy = fz * rx - fx * rz;
  uz = fx * ry - fy * rx;
  m[0] = rx;  m[1] = ux;  m[2] = fx;  m[3] = 0.0f;
  m[4] = ry;  m[5] = uy;  m[6] = fy;  m[7] = 0.0f;
  m[8] = rz;  m[9] = uz;  m[10] = fz; m[11] = 0.0f;
  m[12] = 0.0f - (rx * ex + ry * ey + rz * ez);
  m[13] = 0.0f - (ux * ex + uy * ey + uz * ez);
  m[14] = 0.0f - (fx * ex + fy * ey + fz * ez);
  m[15] = 1.0f;
}

static void mat4_persp(float *m, float fovDeg, float aspect, float zn, float zf) {
  float f = 1.0 / tanf(fovDeg * 3.14159265 / 360.0);
  int i;
  for (i = 0; i < 16; i++) m[i] = 0.0f;
  m[0] = f / aspect;
  m[5] = f;
  m[10] = zf / (zf - zn);
  m[11] = 1.0f;
  m[14] = (0.0 - zn) * zf / (zf - zn);
}

static void mat4_rot_y(float *m, float deg) {
  float r = deg * 3.14159265 / 180.0;
  float c = cosf(r);
  float s = sinf(r);
  m[0] = c;    m[1] = 0.0f; m[2] = 0.0f - s; m[3] = 0.0f;
  m[4] = 0.0f; m[5] = 1.0f; m[6] = 0.0f;     m[7] = 0.0f;
  m[8] = s;    m[9] = 0.0f; m[10] = c;       m[11] = 0.0f;
  m[12] = 0.0f; m[13] = 0.0f; m[14] = 0.0f;  m[15] = 1.0f;
}

/* 与 Seed 的 sl_cn_f32_bits_sum 一致：memcpy 取位，避开严格别名。 */
static long long f32_bits_sum(const void *p, int n) {
  unsigned long long s = 0;
  int i;
  for (i = 0; i < n; i++) {
    uint32_t b;
    memcpy(&b, (const char *)p + (size_t)i * 4, 4);
    s += (unsigned long long)b;
  }
  return (long long)s;
}

static int write_bmp(const char *path, const unsigned char *rgba, int w, int h) {
  unsigned char header[54];
  int rowBytes = w * 4;
  int imageBytes = rowBytes * h;
  int fileBytes = 54 + imageBytes;
  unsigned char *buf;
  FILE *f;
  int x, y;
  memset(header, 0, sizeof(header));
  header[0] = 'B';
  header[1] = 'M';
#define PUT16(o, v) do { header[(o)] = (unsigned char)((v) & 0xff); header[(o) + 1] = (unsigned char)(((v) >> 8) & 0xff); } while (0)
#define PUT32(o, v) do { header[(o)] = (unsigned char)((v) & 0xff); header[(o) + 1] = (unsigned char)(((v) >> 8) & 0xff); header[(o) + 2] = (unsigned char)(((v) >> 16) & 0xff); header[(o) + 3] = (unsigned char)(((v) >> 24) & 0xff); } while (0)
  PUT32(2, fileBytes);
  PUT32(10, 54);
  PUT32(14, 40);
  PUT32(18, w);
  PUT32(22, h);
  PUT16(26, 1);
  PUT16(28, 32);
  PUT32(34, imageBytes);
  PUT32(38, 2835);
  PUT32(42, 2835);
#undef PUT16
#undef PUT32

  buf = (unsigned char *)malloc((size_t)fileBytes);
  if (!buf) return 0;
  memcpy(buf, header, 54);
  /* 回读是自上而下 RGBA；BMP 32bpp 是自下而上 BGRA。 */
  for (y = 0; y < h; y++) {
    for (x = 0; x < w; x++) {
      const unsigned char *s = rgba + ((size_t)(h - 1 - y) * w + x) * 4;
      unsigned char *d = buf + 54 + ((size_t)y * w + x) * 4;
      d[0] = s[2];
      d[1] = s[1];
      d[2] = s[0];
      d[3] = 255;
    }
  }
  f = fopen(path, "wb");
  if (!f) {
    free(buf);
    return 0;
  }
  fwrite(buf, 1, (size_t)fileBytes, f);
  fclose(f);
  free(buf);
  return 1;
}

static uint64_t hash_pixels(const unsigned char *p, int n) {
  uint64_t h = 1469598103934665603ull;
  int i;
  for (i = 0; i < n; i++) {
    h ^= (uint64_t)p[i];
    h *= 1099511628211ull;
  }
  return h;
}

static void print_layout(void) {
  /* 与 Seed 侧 print(sizeof/offsetof) 的输出顺序、格式完全一致（纯数字行）。 */
  printf("%lld\n", (long long)sizeof(D3D12_GRAPHICS_PIPELINE_STATE_DESC));
  printf("%lld\n", (long long)offsetof(D3D12_GRAPHICS_PIPELINE_STATE_DESC, VS));
  printf("%lld\n", (long long)offsetof(D3D12_GRAPHICS_PIPELINE_STATE_DESC, BlendState));
  printf("%lld\n", (long long)offsetof(D3D12_GRAPHICS_PIPELINE_STATE_DESC, RasterizerState));
  printf("%lld\n", (long long)offsetof(D3D12_GRAPHICS_PIPELINE_STATE_DESC, DepthStencilState));
  printf("%lld\n", (long long)offsetof(D3D12_GRAPHICS_PIPELINE_STATE_DESC, InputLayout));
  printf("%lld\n", (long long)offsetof(D3D12_GRAPHICS_PIPELINE_STATE_DESC, RTVFormats));
  printf("%lld\n", (long long)offsetof(D3D12_GRAPHICS_PIPELINE_STATE_DESC, CachedPSO));
  printf("%lld\n", (long long)sizeof(D3D12_BLEND_DESC));
  printf("%lld\n", (long long)sizeof(D3D12_ROOT_SIGNATURE_DESC));
  printf("%lld\n", (long long)sizeof(D3D12_INPUT_ELEMENT_DESC));
  printf("%lld\n", (long long)sizeof(D3D12_ROOT_PARAMETER));
  printf("%lld\n", (long long)offsetof(D3D12_ROOT_PARAMETER, ShaderVisibility));
  printf("%lld\n", (long long)sizeof(D3D12_DESCRIPTOR_RANGE));
  printf("%lld\n", (long long)sizeof(D3D12_STATIC_SAMPLER_DESC));
  printf("%lld\n", (long long)offsetof(D3D12_STATIC_SAMPLER_DESC, ShaderRegister));
  printf("%lld\n", (long long)sizeof(D3D12_SHADER_RESOURCE_VIEW_DESC));
  printf("%lld\n", (long long)offsetof(D3D12_SHADER_RESOURCE_VIEW_DESC, Texture2D));
  printf("%lld\n", (long long)sizeof(D3D12_CONSTANT_BUFFER_VIEW_DESC));
  printf("%lld\n", (long long)offsetof(D3D12_CONSTANT_BUFFER_VIEW_DESC, SizeInBytes));
}

int main(void) {
  ID3D12Device *dev = NULL;
  ID3D12CommandQueue *queue = NULL;
  ID3D12CommandAllocator *alloc = NULL;
  ID3D12GraphicsCommandList *list = NULL;
  ID3D12DescriptorHeap *heap = NULL;
  ID3D12DescriptorHeap *dheap = NULL;
  ID3D12RootSignature *root = NULL;
  ID3D12PipelineState *pso = NULL;
  ID3D12Resource *rt = NULL;
  ID3D12Resource *rb = NULL;
  ID3D12Resource *vb = NULL;
  ID3D12Resource *depth = NULL;
  ID3D12Resource *ib = NULL;
  ID3D12Resource *ubuf = NULL;
  ID3D12Resource *tex = NULL;
  ID3D12Resource *cbvBuf = NULL;
  ID3D12DescriptorHeap *srvHeap = NULL;
  ID3D12Fence *fence = NULL;
  ID3DBlob *rsBlob = NULL;
  ID3DBlob *rsErr = NULL;
  ID3DBlob *vsBlob = NULL;
  ID3DBlob *psBlob = NULL;
  ID3DBlob *compileErr = NULL;
  D3D12_COMMAND_QUEUE_DESC qd;
  D3D12_DESCRIPTOR_HEAP_DESC hd;
  D3D12_RESOURCE_DESC td;
  D3D12_HEAP_PROPERTIES hp;
  D3D12_CPU_DESCRIPTOR_HANDLE rtv;
  D3D12_CPU_DESCRIPTOR_HANDLE dsv;
  D3D12_RESOURCE_BARRIER bar;
  D3D12_ROOT_SIGNATURE_DESC rsd;
  D3D12_ROOT_PARAMETER rparam[2];
  D3D12_DESCRIPTOR_RANGE cbrange;
  D3D12_DESCRIPTOR_RANGE srange;
  D3D12_STATIC_SAMPLER_DESC ssamp;
  D3D12_SHADER_RESOURCE_VIEW_DESC srvd;
  D3D12_CONSTANT_BUFFER_VIEW_DESC cbvd;
  D3D12_GPU_DESCRIPTOR_HANDLE gh;
  D3D12_CPU_DESCRIPTOR_HANDLE scpu;
  D3D12_GPU_DESCRIPTOR_HANDLE cbvGpu0;
  D3D12_GPU_DESCRIPTOR_HANDLE cbvGpu1;
  UINT inc;
  D3D12_GRAPHICS_PIPELINE_STATE_DESC pd;
  D3D12_INPUT_ELEMENT_DESC elems[2];
  D3D12_VERTEX_BUFFER_VIEW vbv;
  D3D12_INDEX_BUFFER_VIEW ibv;
  D3D12_VIEWPORT viewport;
  D3D12_RECT scissor;
  const float color[4] = {0.25f, 0.5f, 0.75f, 1.0f};
  float vdata[NVERT * 6];
  float mvp0[16];
  float mvp1[16];
  float world0[16];
  float world1[16];
  const float lightDir[4] = {0.5f, 1.0f, 0.75f, 0.0f};
  const float lightColor[4] = {1.0f, 0.95f, 0.85f, 0.0f};
  HRESULT hr;
  UINT64 done;
  void *mapped = NULL;
  unsigned char *pixels;

  print_layout();

  hr = D3D12CreateDevice(NULL, D3D_FEATURE_LEVEL_11_0, &IID_ID3D12Device, (void **)&dev);
  if (FAILED(hr)) {
    printf("device %ld\n", (long)hr);
    return 1;
  }

  memset(&qd, 0, sizeof(qd));
  qd.Type = D3D12_COMMAND_LIST_TYPE_DIRECT;
  hr = ID3D12Device_CreateCommandQueue(dev, &qd, &IID_ID3D12CommandQueue, (void **)&queue);
  if (FAILED(hr)) { printf("queue %ld\n", (long)hr); return 2; }

  hr = ID3D12Device_CreateCommandAllocator(dev, D3D12_COMMAND_LIST_TYPE_DIRECT,
                                           &IID_ID3D12CommandAllocator, (void **)&alloc);
  if (FAILED(hr)) { printf("alloc %ld\n", (long)hr); return 3; }

  hr = ID3D12Device_CreateCommandList(dev, 0, D3D12_COMMAND_LIST_TYPE_DIRECT, alloc, NULL,
                                      &IID_ID3D12GraphicsCommandList, (void **)&list);
  if (FAILED(hr)) { printf("list %ld\n", (long)hr); return 4; }

  memset(&hd, 0, sizeof(hd));
  hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV;
  hd.NumDescriptors = 1;
  hr = ID3D12Device_CreateDescriptorHeap(dev, &hd, &IID_ID3D12DescriptorHeap, (void **)&heap);
  if (FAILED(hr)) { printf("heap %ld\n", (long)hr); return 5; }

  memset(&hd, 0, sizeof(hd));
  hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_DSV;
  hd.NumDescriptors = 1;
  hr = ID3D12Device_CreateDescriptorHeap(dev, &hd, &IID_ID3D12DescriptorHeap, (void **)&dheap);
  if (FAILED(hr)) { printf("dheap %ld\n", (long)hr); return 51; }

  /* 根签名：CBV 描述符表(b0) + SRV 描述符表(t0) + 静态采样器(s0)。 */
  memset(&cbrange, 0, sizeof(cbrange));
  cbrange.RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_CBV;
  cbrange.NumDescriptors = 1;
  cbrange.BaseShaderRegister = 0;
  cbrange.RegisterSpace = 0;
  cbrange.OffsetInDescriptorsFromTableStart = 0;
  memset(&srange, 0, sizeof(srange));
  srange.RangeType = D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
  srange.NumDescriptors = 1;
  srange.BaseShaderRegister = 0;
  srange.RegisterSpace = 0;
  srange.OffsetInDescriptorsFromTableStart = 0;
  memset(rparam, 0, sizeof(rparam));
  rparam[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
  rparam[0].DescriptorTable.NumDescriptorRanges = 1;
  rparam[0].DescriptorTable.pDescriptorRanges = &cbrange;
  rparam[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;
  rparam[1].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
  rparam[1].DescriptorTable.NumDescriptorRanges = 1;
  rparam[1].DescriptorTable.pDescriptorRanges = &srange;
  rparam[1].ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;
  memset(&ssamp, 0, sizeof(ssamp));
  ssamp.Filter = D3D12_FILTER_MIN_MAG_MIP_POINT;
  ssamp.AddressU = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
  ssamp.AddressV = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
  ssamp.AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
  ssamp.MipLODBias = 0.0f;
  ssamp.MaxAnisotropy = 1;
  ssamp.ComparisonFunc = D3D12_COMPARISON_FUNC_NEVER;
  ssamp.BorderColor = D3D12_STATIC_BORDER_COLOR_TRANSPARENT_BLACK;
  ssamp.MinLOD = 0.0f;
  ssamp.MaxLOD = 16.0f;
  ssamp.ShaderRegister = 0;
  ssamp.RegisterSpace = 0;
  ssamp.ShaderVisibility = D3D12_SHADER_VISIBILITY_ALL;
  memset(&rsd, 0, sizeof(rsd));
  rsd.NumParameters = 2;
  rsd.pParameters = rparam;
  rsd.NumStaticSamplers = 1;
  rsd.pStaticSamplers = &ssamp;
  rsd.Flags = D3D12_ROOT_SIGNATURE_FLAG_ALLOW_INPUT_ASSEMBLER_INPUT_LAYOUT;
  hr = D3D12SerializeRootSignature(&rsd, D3D_ROOT_SIGNATURE_VERSION_1, &rsBlob, &rsErr);
  if (FAILED(hr)) {
    printf("serialize %ld\n", (long)hr);
    if (rsErr) printf("err: %s\n", (const char *)rsErr->lpVtbl->GetBufferPointer(rsErr));
    return 6;
  }
  hr = ID3D12Device_CreateRootSignature(dev, 0,
                                        rsBlob->lpVtbl->GetBufferPointer(rsBlob),
                                        rsBlob->lpVtbl->GetBufferSize(rsBlob),
                                        &IID_ID3D12RootSignature, (void **)&root);
  if (FAILED(hr)) { printf("root %ld\n", (long)hr); return 7; }

  hr = D3DCompile(HLSL, strlen(HLSL), "embedded.hlsl", NULL, NULL, "VSMain", "vs_5_0",
                  D3DCOMPILE_ENABLE_STRICTNESS, 0, &vsBlob, &compileErr);
  if (FAILED(hr)) {
    printf("vs %ld\n", (long)hr);
    if (compileErr) printf("err: %s\n", (const char *)compileErr->lpVtbl->GetBufferPointer(compileErr));
    return 8;
  }
  compileErr = NULL;
  hr = D3DCompile(HLSL, strlen(HLSL), "embedded.hlsl", NULL, NULL, "PSMain", "ps_5_0",
                  D3DCOMPILE_ENABLE_STRICTNESS, 0, &psBlob, &compileErr);
  if (FAILED(hr)) {
    printf("ps %ld\n", (long)hr);
    if (compileErr) printf("err: %s\n", (const char *)compileErr->lpVtbl->GetBufferPointer(compileErr));
    return 9;
  }
  printf("%lld\n", (long long)vsBlob->lpVtbl->GetBufferSize(vsBlob));
  printf("%lld\n", (long long)psBlob->lpVtbl->GetBufferSize(psBlob));

  /* 渲染目标：64x64 R8G8B8A8_UNORM。 */
  memset(&td, 0, sizeof(td));
  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = W;
  td.Height = H;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
  td.SampleDesc.Count = 1;
  td.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;

  memset(&hp, 0, sizeof(hp));
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  hr = ID3D12Device_CreateCommittedResource(dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                            D3D12_RESOURCE_STATE_RENDER_TARGET, NULL,
                                            &IID_ID3D12Resource, (void **)&rt);
  if (FAILED(hr)) { printf("rt %ld\n", (long)hr); return 10; }

  /* 深度缓冲：D32_FLOAT / ALLOW_DEPTH_STENCIL / DEPTH_WRITE。 */
  memset(&td, 0, sizeof(td));
  td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  td.Width = W;
  td.Height = H;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_D32_FLOAT;
  td.SampleDesc.Count = 1;
  td.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
  td.Flags = D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL;
  memset(&hp, 0, sizeof(hp));
  hp.Type = D3D12_HEAP_TYPE_DEFAULT;
  hr = ID3D12Device_CreateCommittedResource(dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                            D3D12_RESOURCE_STATE_DEPTH_WRITE, NULL,
                                            &IID_ID3D12Resource, (void **)&depth);
  if (FAILED(hr)) { printf("depth %ld\n", (long)hr); return 52; }

  /* 回读缓冲区：READBACK 堆只接受 BUFFER。 */
  memset(&td, 0, sizeof(td));
  td.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  td.Width = (UINT64)(W * 4) * H;
  td.Height = 1;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_UNKNOWN;
  td.SampleDesc.Count = 1;
  td.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  td.Flags = D3D12_RESOURCE_FLAG_NONE;
  hp.Type = D3D12_HEAP_TYPE_READBACK;
  hr = ID3D12Device_CreateCommittedResource(dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                            D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                            &IID_ID3D12Resource, (void **)&rb);
  if (FAILED(hr)) { printf("rb %ld\n", (long)hr); return 11; }

  /* --- mat4 / 相机 / 顶点组装（与 Seed 侧逐条一致） --- */
  {
    float view[16], proj[16], tmp0[16], tmp1[16];
    static const float facePos[72] = {
      -1, -1,  1,  1, -1,  1,  1,  1,  1, -1,  1,  1,  /* +z */
       1, -1, -1, -1, -1, -1, -1,  1, -1,  1,  1, -1,  /* -z */
       1, -1,  1,  1, -1, -1,  1,  1, -1,  1,  1,  1,  /* +x */
      -1, -1, -1, -1, -1,  1, -1,  1,  1, -1,  1, -1,  /* -x */
      -1,  1,  1,  1,  1,  1,  1,  1, -1, -1,  1, -1,  /* +y */
      -1, -1, -1,  1, -1, -1,  1, -1,  1, -1, -1,  1,  /* -y */
    };
    static const float faceNrm[72] = {
      0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
      0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1,
      1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0,
      -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0,
      0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,
      0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
    };
    int i;
    mat4_rot_y(world0, 30.0f);
    world0[12] = 1.2f;
    mat4_rot_y(world1, -30.0f);
    world1[12] = -1.2f;
    mat4_look_at(view, 0.0f, 1.2f, 3.2f, 0.0f, 0.0f, 0.0f);
    mat4_persp(proj, 60.0f, 1.0f, 0.1f, 100.0f);
    mat4_mul(tmp0, world0, view);
    mat4_mul(mvp0, tmp0, proj);
    mat4_mul(tmp1, world1, view);
    mat4_mul(mvp1, tmp1, proj);
    for (i = 0; i < NVERT; i++) {
      vdata[i * 6 + 0] = facePos[i * 3 + 0];
      vdata[i * 6 + 1] = facePos[i * 3 + 1];
      vdata[i * 6 + 2] = facePos[i * 3 + 2];
      vdata[i * 6 + 3] = faceNrm[i * 3 + 0];
      vdata[i * 6 + 4] = faceNrm[i * 3 + 1];
      vdata[i * 6 + 5] = faceNrm[i * 3 + 2];
    }
    printf("%lld\n", f32_bits_sum(mvp0, 16));
    printf("%lld\n", f32_bits_sum(mvp1, 16));
    printf("%lld\n", f32_bits_sum(world0, 16));
    printf("%lld\n", f32_bits_sum(world1, 16));
    printf("%lld\n", f32_bits_sum(lightDir, 4));
    printf("%lld\n", f32_bits_sum(lightColor, 4));
    printf("%lld\n", f32_bits_sum(vdata, NVERT * 6));
  }

  /* 顶点缓冲：UPLOAD 堆 + GENERIC_READ，24 顶点 * 24 字节 = 576。 */
  memset(&td, 0, sizeof(td));
  td.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  td.Width = 576;
  td.Height = 1;
  td.DepthOrArraySize = 1;
  td.MipLevels = 1;
  td.Format = DXGI_FORMAT_UNKNOWN;
  td.SampleDesc.Count = 1;
  td.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
  td.Flags = D3D12_RESOURCE_FLAG_NONE;
  memset(&hp, 0, sizeof(hp));
  hp.Type = D3D12_HEAP_TYPE_UPLOAD;
  hr = ID3D12Device_CreateCommittedResource(dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                            D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                            &IID_ID3D12Resource, (void **)&vb);
  if (FAILED(hr)) { printf("vb %ld\n", (long)hr); return 12; }
  hr = ID3D12Resource_Map(vb, 0, NULL, &mapped);
  if (FAILED(hr)) { printf("vbmap %ld\n", (long)hr); return 13; }
  memcpy(mapped, vdata, 576);
  ID3D12Resource_Unmap(vb, 0, NULL);

  memset(&vbv, 0, sizeof(vbv));
  vbv.BufferLocation = ID3D12Resource_GetGPUVirtualAddress(vb);
  vbv.SizeInBytes = 576;
  vbv.StrideInBytes = 24;
  printf("%llu\n", (unsigned long long)vbv.BufferLocation);
  printf("%u\n", vbv.SizeInBytes);

  /* 常量缓冲：UPLOAD 堆，512 字节 = 两个 256 对齐槽；槽 0 存 mvp0，槽 1 存 mvp1。 */
  {
    memset(&td, 0, sizeof(td));
    td.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    td.Width = 512;
    td.Height = 1;
    td.DepthOrArraySize = 1;
    td.MipLevels = 1;
    td.Format = DXGI_FORMAT_UNKNOWN;
    td.SampleDesc.Count = 1;
    td.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    td.Flags = D3D12_RESOURCE_FLAG_NONE;
    memset(&hp, 0, sizeof(hp));
    hp.Type = D3D12_HEAP_TYPE_UPLOAD;
    hr = ID3D12Device_CreateCommittedResource(dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                              D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                              &IID_ID3D12Resource, (void **)&cbvBuf);
    if (FAILED(hr)) { printf("cbv %ld\n", (long)hr); return 59; }
    hr = ID3D12Resource_Map(cbvBuf, 0, NULL, &mapped);
    if (FAILED(hr)) { printf("cbvmap %ld\n", (long)hr); return 60; }
    memcpy((float *)mapped + 0, mvp0, 64);
    memcpy((float *)mapped + 16, world0, 64);
    memcpy((float *)mapped + 32, lightDir, 16);
    memcpy((float *)mapped + 36, lightColor, 16);
    memcpy((float *)mapped + 64, mvp1, 64);
    memcpy((float *)mapped + 80, world1, 64);
    memcpy((float *)mapped + 96, lightDir, 16);
    memcpy((float *)mapped + 100, lightColor, 16);
    ID3D12Resource_Unmap(cbvBuf, 0, NULL);
  }

  /* 索引缓冲：UPLOAD 堆，每个面 4 顶点 -> 2 个三角形，共 36 个 UINT16 = 72 字节。 */
  {
    memset(&td, 0, sizeof(td));
    td.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    td.Width = 72;
    td.Height = 1;
    td.DepthOrArraySize = 1;
    td.MipLevels = 1;
    td.Format = DXGI_FORMAT_UNKNOWN;
    td.SampleDesc.Count = 1;
    td.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    td.Flags = D3D12_RESOURCE_FLAG_NONE;
    memset(&hp, 0, sizeof(hp));
    hp.Type = D3D12_HEAP_TYPE_UPLOAD;
    hr = ID3D12Device_CreateCommittedResource(dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                              D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                              &IID_ID3D12Resource, (void **)&ib);
    if (FAILED(hr)) { printf("ib %ld\n", (long)hr); return 53; }
    hr = ID3D12Resource_Map(ib, 0, NULL, &mapped);
    if (FAILED(hr)) { printf("ibmap %ld\n", (long)hr); return 54; }
    {
      uint16_t *idst = (uint16_t *)mapped;
      int fi;
      for (fi = 0; fi < 6; fi++) {
        int b = fi * 4;
        idst[fi * 6 + 0] = (uint16_t)b;
        idst[fi * 6 + 1] = (uint16_t)(b + 1);
        idst[fi * 6 + 2] = (uint16_t)(b + 2);
        idst[fi * 6 + 3] = (uint16_t)b;
        idst[fi * 6 + 4] = (uint16_t)(b + 2);
        idst[fi * 6 + 5] = (uint16_t)(b + 3);
      }
    }
    {
      long long isum = 0;
      const uint16_t *idst = (const uint16_t *)mapped;
      int ij;
      for (ij = 0; ij < 36; ij++) isum += (long long)idst[ij];
      printf("%lld\n", isum);
    }
    ID3D12Resource_Unmap(ib, 0, NULL);
    memset(&ibv, 0, sizeof(ibv));
    ibv.BufferLocation = ID3D12Resource_GetGPUVirtualAddress(ib);
    ibv.SizeInBytes = 72;
    ibv.Format = DXGI_FORMAT_R16_UINT;
  }

  /* 纹理：8x8 棋盘，UPLOAD 缓冲（行距 256）-> CopyTextureRegion -> DEFAULT 纹理。 */
  {
    unsigned char texdata[2048];
    unsigned long long tsum = 0;
    int x, y, i;
    memset(texdata, 0, sizeof(texdata));
    for (y = 0; y < 8; y++) {
      for (x = 0; x < 8; x++) {
        int off = y * 256 + x * 4;
        if (((x + y) & 1) == 0) {
          texdata[off + 0] = 255; texdata[off + 1] = 64; texdata[off + 2] = 64;
        } else {
          texdata[off + 0] = 64; texdata[off + 1] = 64; texdata[off + 2] = 255;
        }
        texdata[off + 3] = 255;
      }
    }
    for (i = 0; i < 2048; i++) tsum += texdata[i];

    memset(&td, 0, sizeof(td));
    td.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    td.Width = 2048;
    td.Height = 1;
    td.DepthOrArraySize = 1;
    td.MipLevels = 1;
    td.Format = DXGI_FORMAT_UNKNOWN;
    td.SampleDesc.Count = 1;
    td.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    td.Flags = D3D12_RESOURCE_FLAG_NONE;
    memset(&hp, 0, sizeof(hp));
    hp.Type = D3D12_HEAP_TYPE_UPLOAD;
    hr = ID3D12Device_CreateCommittedResource(dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                              D3D12_RESOURCE_STATE_GENERIC_READ, NULL,
                                              &IID_ID3D12Resource, (void **)&ubuf);
    if (FAILED(hr)) { printf("ubuf %ld\n", (long)hr); return 55; }
    hr = ID3D12Resource_Map(ubuf, 0, NULL, &mapped);
    if (FAILED(hr)) { printf("ubmap %ld\n", (long)hr); return 56; }
    memcpy(mapped, texdata, 2048);
    ID3D12Resource_Unmap(ubuf, 0, NULL);
    printf("%llu\n", tsum);

    memset(&td, 0, sizeof(td));
    td.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    td.Width = 8;
    td.Height = 8;
    td.DepthOrArraySize = 1;
    td.MipLevels = 1;
    td.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    td.SampleDesc.Count = 1;
    td.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
    td.Flags = D3D12_RESOURCE_FLAG_NONE;
    memset(&hp, 0, sizeof(hp));
    hp.Type = D3D12_HEAP_TYPE_DEFAULT;
    hr = ID3D12Device_CreateCommittedResource(dev, &hp, D3D12_HEAP_FLAG_NONE, &td,
                                              D3D12_RESOURCE_STATE_COPY_DEST, NULL,
                                              &IID_ID3D12Resource, (void **)&tex);
    if (FAILED(hr)) { printf("tex %ld\n", (long)hr); return 57; }
    {
      D3D12_TEXTURE_COPY_LOCATION tsrc;
      D3D12_TEXTURE_COPY_LOCATION tdst;
      D3D12_RESOURCE_BARRIER tbar;
      memset(&tsrc, 0, sizeof(tsrc));
      tsrc.pResource = ubuf;
      tsrc.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
      tsrc.PlacedFootprint.Offset = 0;
      tsrc.PlacedFootprint.Footprint.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
      tsrc.PlacedFootprint.Footprint.Width = 8;
      tsrc.PlacedFootprint.Footprint.Height = 8;
      tsrc.PlacedFootprint.Footprint.Depth = 1;
      tsrc.PlacedFootprint.Footprint.RowPitch = 256;
      memset(&tdst, 0, sizeof(tdst));
      tdst.pResource = tex;
      tdst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
      tdst.SubresourceIndex = 0;
      ID3D12GraphicsCommandList_CopyTextureRegion(list, &tdst, 0, 0, 0, &tsrc, NULL);
      memset(&tbar, 0, sizeof(tbar));
      tbar.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
      tbar.Transition.pResource = tex;
      tbar.Transition.Subresource = 0;
      tbar.Transition.StateBefore = D3D12_RESOURCE_STATE_COPY_DEST;
      tbar.Transition.StateAfter = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
      ID3D12GraphicsCommandList_ResourceBarrier(list, 1, &tbar);
    }

    memset(&hd, 0, sizeof(hd));
    hd.Type = D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV;
    hd.NumDescriptors = 3;
    hd.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_SHADER_VISIBLE;
    hr = ID3D12Device_CreateDescriptorHeap(dev, &hd, &IID_ID3D12DescriptorHeap, (void **)&srvHeap);
    if (FAILED(hr)) { printf("srvHeap %ld\n", (long)hr); return 58; }
    inc = ID3D12Device_GetDescriptorHandleIncrementSize(dev, D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
    srvHeap->lpVtbl->GetGPUDescriptorHandleForHeapStart(srvHeap, &gh);
    srvHeap->lpVtbl->GetCPUDescriptorHandleForHeapStart(srvHeap, &scpu);
    /* SRV 在槽 0。 */
    memset(&srvd, 0, sizeof(srvd));
    srvd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    srvd.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
    srvd.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    srvd.Texture2D.MostDetailedMip = 0;
    srvd.Texture2D.MipLevels = 1;
    srvd.Texture2D.PlaneSlice = 0;
    srvd.Texture2D.ResourceMinLODClamp = 0.0f;
    ID3D12Device_CreateShaderResourceView(dev, tex, &srvd, scpu);
    /* CBV 在槽 1 / 2：BufferLocation 指向常量缓冲 offset 0 / 256。 */
    cbvGpu0.ptr = gh.ptr + (UINT64)inc;
    cbvGpu1.ptr = gh.ptr + (UINT64)inc * 2;
    memset(&cbvd, 0, sizeof(cbvd));
    cbvd.BufferLocation = ID3D12Resource_GetGPUVirtualAddress(cbvBuf);
    cbvd.SizeInBytes = 256;
    {
      D3D12_CPU_DESCRIPTOR_HANDLE h0 = scpu;
      h0.ptr += (SIZE_T)inc;
      ID3D12Device_CreateConstantBufferView(dev, &cbvd, h0);
      cbvd.BufferLocation += 256;
      {
        D3D12_CPU_DESCRIPTOR_HANDLE h1 = scpu;
        h1.ptr += (SIZE_T)inc * 2;
        ID3D12Device_CreateConstantBufferView(dev, &cbvd, h1);
      }
    }
  }

  /* PSO。 */
  memset(elems, 0, sizeof(elems));
  elems[0].SemanticName = "POSITION";
  elems[0].SemanticIndex = 0;
  elems[0].Format = DXGI_FORMAT_R32G32B32_FLOAT;
  elems[0].InputSlot = 0;
  elems[0].AlignedByteOffset = 0;
  elems[0].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA;
  elems[0].InstanceDataStepRate = 0;
  elems[1].SemanticName = "NORMAL";
  elems[1].SemanticIndex = 0;
  elems[1].Format = DXGI_FORMAT_R32G32B32_FLOAT;
  elems[1].InputSlot = 0;
  elems[1].AlignedByteOffset = 12;
  elems[1].InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA;
  elems[1].InstanceDataStepRate = 0;

  memset(&pd, 0, sizeof(pd));
  pd.pRootSignature = root;
  pd.VS.pShaderBytecode = vsBlob->lpVtbl->GetBufferPointer(vsBlob);
  pd.VS.BytecodeLength = vsBlob->lpVtbl->GetBufferSize(vsBlob);
  pd.PS.pShaderBytecode = psBlob->lpVtbl->GetBufferPointer(psBlob);
  pd.PS.BytecodeLength = psBlob->lpVtbl->GetBufferSize(psBlob);
  pd.BlendState.RenderTarget[0].BlendEnable = FALSE;
  pd.BlendState.RenderTarget[0].LogicOpEnable = FALSE;
  pd.BlendState.RenderTarget[0].SrcBlend = D3D12_BLEND_ONE;
  pd.BlendState.RenderTarget[0].DestBlend = D3D12_BLEND_ZERO;
  pd.BlendState.RenderTarget[0].BlendOp = D3D12_BLEND_OP_ADD;
  pd.BlendState.RenderTarget[0].SrcBlendAlpha = D3D12_BLEND_ONE;
  pd.BlendState.RenderTarget[0].DestBlendAlpha = D3D12_BLEND_ZERO;
  pd.BlendState.RenderTarget[0].BlendOpAlpha = D3D12_BLEND_OP_ADD;
  pd.BlendState.RenderTarget[0].LogicOp = D3D12_LOGIC_OP_NOOP;
  pd.BlendState.RenderTarget[0].RenderTargetWriteMask = D3D12_COLOR_WRITE_ENABLE_ALL;
  pd.SampleMask = UINT_MAX;
  pd.RasterizerState.FillMode = D3D12_FILL_MODE_SOLID;
  pd.RasterizerState.CullMode = D3D12_CULL_MODE_NONE;
  pd.RasterizerState.FrontCounterClockwise = FALSE;
  pd.RasterizerState.DepthBias = D3D12_DEFAULT_DEPTH_BIAS;
  pd.RasterizerState.DepthBiasClamp = D3D12_DEFAULT_DEPTH_BIAS_CLAMP;
  pd.RasterizerState.SlopeScaledDepthBias = D3D12_DEFAULT_SLOPE_SCALED_DEPTH_BIAS;
  pd.RasterizerState.DepthClipEnable = TRUE;
  pd.RasterizerState.MultisampleEnable = FALSE;
  pd.RasterizerState.AntialiasedLineEnable = FALSE;
  pd.RasterizerState.ForcedSampleCount = 0;
  pd.RasterizerState.ConservativeRaster = D3D12_CONSERVATIVE_RASTERIZATION_MODE_OFF;
  pd.DepthStencilState.DepthEnable = TRUE;
  pd.DepthStencilState.DepthWriteMask = D3D12_DEPTH_WRITE_MASK_ALL;
  pd.DepthStencilState.DepthFunc = D3D12_COMPARISON_FUNC_LESS;
  pd.DepthStencilState.StencilEnable = FALSE;
  pd.DepthStencilState.StencilReadMask = D3D12_DEFAULT_STENCIL_READ_MASK;
  pd.DepthStencilState.StencilWriteMask = D3D12_DEFAULT_STENCIL_WRITE_MASK;
  pd.DepthStencilState.FrontFace.StencilFailOp = D3D12_STENCIL_OP_KEEP;
  pd.DepthStencilState.FrontFace.StencilDepthFailOp = D3D12_STENCIL_OP_KEEP;
  pd.DepthStencilState.FrontFace.StencilPassOp = D3D12_STENCIL_OP_KEEP;
  pd.DepthStencilState.FrontFace.StencilFunc = D3D12_COMPARISON_FUNC_ALWAYS;
  pd.DepthStencilState.BackFace = pd.DepthStencilState.FrontFace;
  pd.InputLayout.pInputElementDescs = elems;
  pd.InputLayout.NumElements = 2;
  pd.IBStripCutValue = D3D12_INDEX_BUFFER_STRIP_CUT_VALUE_DISABLED;
  pd.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
  pd.NumRenderTargets = 1;
  pd.RTVFormats[0] = DXGI_FORMAT_R8G8B8A8_UNORM;
  pd.DSVFormat = DXGI_FORMAT_D32_FLOAT;
  pd.SampleDesc.Count = 1;
  pd.SampleDesc.Quality = 0;
  pd.NodeMask = 0;
  pd.Flags = D3D12_PIPELINE_STATE_FLAG_NONE;

  hr = ID3D12Device_CreateGraphicsPipelineState(dev, &pd, &IID_ID3D12PipelineState, (void **)&pso);
  if (FAILED(hr)) { printf("pso %ld\n", (long)hr); return 14; }

  heap->lpVtbl->GetCPUDescriptorHandleForHeapStart(heap, &rtv);
  ID3D12Device_CreateRenderTargetView(dev, rt, NULL, rtv);
  dheap->lpVtbl->GetCPUDescriptorHandleForHeapStart(dheap, &dsv);
  ID3D12Device_CreateDepthStencilView(dev, depth, NULL, dsv);

  list->lpVtbl->SetGraphicsRootSignature(list, root);
  list->lpVtbl->SetDescriptorHeaps(list, 1, &srvHeap);
  list->lpVtbl->SetGraphicsRootDescriptorTable(list, 1, gh);
  list->lpVtbl->SetPipelineState(list, pso);
  memset(&viewport, 0, sizeof(viewport));
  viewport.Width = (float)W;
  viewport.Height = (float)H;
  viewport.MinDepth = 0.0f;
  viewport.MaxDepth = 1.0f;
  list->lpVtbl->RSSetViewports(list, 1, &viewport);
  scissor.left = 0;
  scissor.top = 0;
  scissor.right = W;
  scissor.bottom = H;
  list->lpVtbl->RSSetScissorRects(list, 1, &scissor);
  list->lpVtbl->OMSetRenderTargets(list, 1, &rtv, FALSE, &dsv);
  list->lpVtbl->IASetPrimitiveTopology(list, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
  list->lpVtbl->IASetVertexBuffers(list, 0, 1, &vbv);
  list->lpVtbl->IASetIndexBuffer(list, &ibv);
  list->lpVtbl->ClearRenderTargetView(list, rtv, color, 0, NULL);
  list->lpVtbl->ClearDepthStencilView(list, dsv, D3D12_CLEAR_FLAG_DEPTH, 1.0f, 0, 0, NULL);
  /* 两次绘制：根描述符表 0 切到 CBV0 / CBV1。 */
  list->lpVtbl->SetGraphicsRootDescriptorTable(list, 0, cbvGpu0);
  list->lpVtbl->DrawIndexedInstanced(list, 36, 1, 0, 0, 0);
  list->lpVtbl->SetGraphicsRootDescriptorTable(list, 0, cbvGpu1);
  list->lpVtbl->DrawIndexedInstanced(list, 36, 1, 0, 0, 0);

  memset(&bar, 0, sizeof(bar));
  bar.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
  bar.Flags = D3D12_RESOURCE_BARRIER_FLAG_NONE;
  bar.Transition.pResource = rt;
  bar.Transition.Subresource = 0;
  bar.Transition.StateBefore = D3D12_RESOURCE_STATE_RENDER_TARGET;
  bar.Transition.StateAfter = D3D12_RESOURCE_STATE_COPY_SOURCE;
  ID3D12GraphicsCommandList_ResourceBarrier(list, 1, &bar);

  {
    D3D12_TEXTURE_COPY_LOCATION src;
    D3D12_TEXTURE_COPY_LOCATION dst;
    memset(&src, 0, sizeof(src));
    memset(&dst, 0, sizeof(dst));
    src.pResource = rt;
    src.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    src.SubresourceIndex = 0;
    dst.pResource = rb;
    dst.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    dst.PlacedFootprint.Offset = 0;
    dst.PlacedFootprint.Footprint.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    dst.PlacedFootprint.Footprint.Width = W;
    dst.PlacedFootprint.Footprint.Height = H;
    dst.PlacedFootprint.Footprint.Depth = 1;
    dst.PlacedFootprint.Footprint.RowPitch = W * 4;
    ID3D12GraphicsCommandList_CopyTextureRegion(list, &dst, 0, 0, 0, &src, NULL);
  }
  hr = ID3D12GraphicsCommandList_Close(list);
  if (FAILED(hr)) { printf("close %ld\n", (long)hr); return 15; }

  {
    ID3D12CommandList *lists[1];
    lists[0] = (ID3D12CommandList *)list;
    ID3D12CommandQueue_ExecuteCommandLists(queue, 1, lists);
  }

  hr = ID3D12Device_CreateFence(dev, 0, D3D12_FENCE_FLAG_NONE, &IID_ID3D12Fence, (void **)&fence);
  if (FAILED(hr)) { printf("fence %ld\n", (long)hr); return 16; }
  hr = ID3D12CommandQueue_Signal(queue, fence, 1);
  if (FAILED(hr)) { printf("signal %ld\n", (long)hr); return 17; }
  while ((done = ID3D12Fence_GetCompletedValue(fence)) < 1) {
    (void)done;
  }

  hr = ID3D12Resource_Map(rb, 0, NULL, &mapped);
  if (FAILED(hr)) { printf("map %ld\n", (long)hr); return 18; }
  pixels = (unsigned char *)mapped;

  printf("%lld\n", (long long)hash_pixels(pixels, W * H * 4));
  printf("%u\n%u\n%u\n%u\n", pixels[0], pixels[1], pixels[2], pixels[3]);
  printf("%d\n", write_bmp("d3d12_light_ref.bmp", pixels, W, H));

  ID3D12Resource_Unmap(rb, 0, NULL);
  return 0;
}
