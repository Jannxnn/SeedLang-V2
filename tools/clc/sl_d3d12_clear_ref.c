/* M6 参考实现：离屏清屏 -> 回读 -> BMP。
 *
 * 与 examples/clc/d3d12_clear_seed.seed 做逐字节对拍；这里用 C + d3d12.h，
 * 目的是独立验证 Seed 侧生成的 vtable 序列与 D3D12 调用参数是否正确。
 *
 * 编译（MinGW-w64）：
 *   gcc -O2 tools/clc/sl_d3d12_clear_ref.c -o d3d12_clear_ref.exe -ld3d12
 */
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <initguid.h>
#include <windows.h>
#include <d3d12.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define W 64
#define H 64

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

int main(void) {
  ID3D12Device *dev = NULL;
  ID3D12CommandQueue *queue = NULL;
  ID3D12CommandAllocator *alloc = NULL;
  ID3D12GraphicsCommandList *list = NULL;
  ID3D12DescriptorHeap *heap = NULL;
  ID3D12Resource *rt = NULL;
  ID3D12Resource *rb = NULL;
  ID3D12Fence *fence = NULL;
  D3D12_COMMAND_QUEUE_DESC qd;
  D3D12_DESCRIPTOR_HEAP_DESC hd;
  D3D12_RESOURCE_DESC td;
  D3D12_HEAP_PROPERTIES hp;
  D3D12_CPU_DESCRIPTOR_HANDLE rtv;
  D3D12_RESOURCE_BARRIER bar;
  const float color[4] = {0.25f, 0.5f, 0.75f, 1.0f};
  HRESULT hr;
  UINT64 done;
  void *mapped = NULL;
  unsigned char *pixels;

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
  if (FAILED(hr)) { printf("rt %ld\n", (long)hr); return 6; }

  /* READBACK 堆只接受 BUFFER；用 CopyTextureRegion 把纹理拷进回读缓冲区。 */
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
  if (FAILED(hr)) { printf("rb %ld\n", (long)hr); return 7; }

  heap->lpVtbl->GetCPUDescriptorHandleForHeapStart(heap, &rtv);
  ID3D12Device_CreateRenderTargetView(dev, rt, NULL, rtv);

  ID3D12GraphicsCommandList_ClearRenderTargetView(list, rtv, color, 0, NULL);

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
  if (FAILED(hr)) { printf("close %ld\n", (long)hr); return 8; }

  {
    ID3D12CommandList *lists[1];
    lists[0] = (ID3D12CommandList *)list;
    ID3D12CommandQueue_ExecuteCommandLists(queue, 1, lists);
  }

  hr = ID3D12Device_CreateFence(dev, 0, D3D12_FENCE_FLAG_NONE, &IID_ID3D12Fence, (void **)&fence);
  if (FAILED(hr)) { printf("fence %ld\n", (long)hr); return 9; }
  hr = ID3D12CommandQueue_Signal(queue, fence, 1);
  if (FAILED(hr)) { printf("signal %ld\n", (long)hr); return 10; }
  while ((done = ID3D12Fence_GetCompletedValue(fence)) < 1) {
    (void)done;
  }

  hr = ID3D12Resource_Map(rb, 0, NULL, &mapped);
  if (FAILED(hr)) { printf("map %ld\n", (long)hr); return 11; }
  pixels = (unsigned char *)mapped;

  printf("%lld\n", (long long)hash_pixels(pixels, W * H * 4));
  printf("%u\n%u\n%u\n%u\n", pixels[0], pixels[1], pixels[2], pixels[3]);
  printf("%d\n", write_bmp("d3d12_clear_ref.bmp", pixels, W, H));

  ID3D12Resource_Unmap(rb, 0, NULL);
  return 0;
}
