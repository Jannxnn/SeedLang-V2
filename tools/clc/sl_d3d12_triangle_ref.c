/* M6 第二步参考实现：最小三角形（根签名 + PSO + 顶点缓冲 + VS/PS）-> 回读 -> BMP。
 *
 * 与 examples/clc/d3d12_triangle_seed.seed 做逐字节对拍；这里用 C + d3d12.h，
 * 目的是独立验证 Seed 侧生成的 vtable 调用序列、结构体布局与 D3D12 参数是否正确。
 *
 * 编译（MinGW-w64）：
 *   gcc -O2 tools/clc/sl_d3d12_triangle_ref.c -o d3d12_triangle_ref.exe -ld3d12 -ld3dcompiler
 */
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <initguid.h>
#include <windows.h>
#include <d3d12.h>
#include <d3dcompiler.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define W 64
#define H 64

static const char *HLSL =
    "struct VSOut { float4 pos : SV_POSITION; float4 color : COLOR; };\n"
    "VSOut VSMain(float3 position : POSITION) {\n"
    "  VSOut o;\n"
    "  o.pos = float4(position, 1.0f);\n"
    "  o.color = float4(position * 0.5f + 0.5f, 1.0f);\n"
    "  return o;\n"
    "}\n"
    "float4 PSMain(VSOut i) : SV_TARGET { return i.color; }\n";

static const float VERTS[9] = {
    -0.5f, -0.5f, 0.0f,
     0.0f,  0.5f, 0.0f,
     0.5f, -0.5f, 0.0f,
};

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
}

int main(void) {
  ID3D12Device *dev = NULL;
  ID3D12CommandQueue *queue = NULL;
  ID3D12CommandAllocator *alloc = NULL;
  ID3D12GraphicsCommandList *list = NULL;
  ID3D12DescriptorHeap *heap = NULL;
  ID3D12RootSignature *root = NULL;
  ID3D12PipelineState *pso = NULL;
  ID3D12Resource *rt = NULL;
  ID3D12Resource *rb = NULL;
  ID3D12Resource *vb = NULL;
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
  D3D12_RESOURCE_BARRIER bar;
  D3D12_ROOT_SIGNATURE_DESC rsd;
  D3D12_GRAPHICS_PIPELINE_STATE_DESC pd;
  D3D12_INPUT_ELEMENT_DESC elem;
  D3D12_VERTEX_BUFFER_VIEW vbv;
  D3D12_VIEWPORT viewport;
  D3D12_RECT scissor;
  const float color[4] = {0.25f, 0.5f, 0.75f, 1.0f};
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

  /* 空根签名：无参数、无静态采样器。 */
  memset(&rsd, 0, sizeof(rsd));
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

  /* 顶点缓冲：UPLOAD 堆 + GENERIC_READ。 */
  memset(&td, 0, sizeof(td));
  td.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
  td.Width = sizeof(VERTS);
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
  memcpy(mapped, VERTS, sizeof(VERTS));
  ID3D12Resource_Unmap(vb, 0, NULL);

  memset(&vbv, 0, sizeof(vbv));
  vbv.BufferLocation = ID3D12Resource_GetGPUVirtualAddress(vb);
  vbv.SizeInBytes = sizeof(VERTS);
  vbv.StrideInBytes = 12;
  printf("%llu\n", (unsigned long long)vbv.BufferLocation);

  /* PSO。 */
  memset(&elem, 0, sizeof(elem));
  elem.SemanticName = "POSITION";
  elem.SemanticIndex = 0;
  elem.Format = DXGI_FORMAT_R32G32B32_FLOAT;
  elem.InputSlot = 0;
  elem.AlignedByteOffset = 0;
  elem.InputSlotClass = D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA;
  elem.InstanceDataStepRate = 0;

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
  pd.DepthStencilState.DepthEnable = FALSE;
  pd.DepthStencilState.DepthWriteMask = D3D12_DEPTH_WRITE_MASK_ZERO;
  pd.DepthStencilState.DepthFunc = D3D12_COMPARISON_FUNC_ALWAYS;
  pd.DepthStencilState.StencilEnable = FALSE;
  pd.DepthStencilState.StencilReadMask = D3D12_DEFAULT_STENCIL_READ_MASK;
  pd.DepthStencilState.StencilWriteMask = D3D12_DEFAULT_STENCIL_WRITE_MASK;
  pd.DepthStencilState.FrontFace.StencilFailOp = D3D12_STENCIL_OP_KEEP;
  pd.DepthStencilState.FrontFace.StencilDepthFailOp = D3D12_STENCIL_OP_KEEP;
  pd.DepthStencilState.FrontFace.StencilPassOp = D3D12_STENCIL_OP_KEEP;
  pd.DepthStencilState.FrontFace.StencilFunc = D3D12_COMPARISON_FUNC_ALWAYS;
  pd.DepthStencilState.BackFace = pd.DepthStencilState.FrontFace;
  pd.InputLayout.pInputElementDescs = &elem;
  pd.InputLayout.NumElements = 1;
  pd.IBStripCutValue = D3D12_INDEX_BUFFER_STRIP_CUT_VALUE_DISABLED;
  pd.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
  pd.NumRenderTargets = 1;
  pd.RTVFormats[0] = DXGI_FORMAT_R8G8B8A8_UNORM;
  pd.DSVFormat = DXGI_FORMAT_UNKNOWN;
  pd.SampleDesc.Count = 1;
  pd.SampleDesc.Quality = 0;
  pd.NodeMask = 0;
  pd.Flags = D3D12_PIPELINE_STATE_FLAG_NONE;

  hr = ID3D12Device_CreateGraphicsPipelineState(dev, &pd, &IID_ID3D12PipelineState, (void **)&pso);
  if (FAILED(hr)) { printf("pso %ld\n", (long)hr); return 14; }

  heap->lpVtbl->GetCPUDescriptorHandleForHeapStart(heap, &rtv);
  ID3D12Device_CreateRenderTargetView(dev, rt, NULL, rtv);

  list->lpVtbl->SetGraphicsRootSignature(list, root);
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
  list->lpVtbl->OMSetRenderTargets(list, 1, &rtv, FALSE, NULL);
  list->lpVtbl->IASetPrimitiveTopology(list, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
  list->lpVtbl->IASetVertexBuffers(list, 0, 1, &vbv);
  list->lpVtbl->ClearRenderTargetView(list, rtv, color, 0, NULL);
  list->lpVtbl->DrawInstanced(list, 3, 1, 0, 0);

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
  printf("%d\n", write_bmp("d3d12_triangle_ref.bmp", pixels, W, H));

  ID3D12Resource_Unmap(rb, 0, NULL);
  return 0;
}
