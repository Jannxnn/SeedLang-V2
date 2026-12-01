/*
 * M4a：D3D12 / DXGI 扁平导出实现。
 *
 * 这里只用 COM 的 C 宏（COBJMACROS），把 vtable 调用包成普通函数；
 * Seed 侧只看到 sl_d3d12_* 与 void*，因此不需要语言级 COM 就能先跑通。
 */

#define COBJMACROS
#include <windows.h>
#include <d3d12.h>
#include <dxgi1_4.h>
#include <string.h>

#include "sl_d3d12_shim.h"

static IDXGIFactory1 *g_factory = NULL;

static int32_t ensure_factory(void) {
    if (g_factory) return 0;
    HRESULT hr = CreateDXGIFactory1(&IID_IDXGIFactory1, (void **)&g_factory);
    return SUCCEEDED(hr) ? 0 : -1;
}

int32_t sl_d3d12_adapter_count(void) {
    UINT i = 0;
    IDXGIAdapter1 *adapter = NULL;

    if (ensure_factory() != 0) return -1;
    for (;;) {
        HRESULT hr = IDXGIFactory1_EnumAdapters1(g_factory, i, &adapter);
        if (hr == DXGI_ERROR_NOT_FOUND) break;
        if (FAILED(hr)) return -1;
        IDXGIAdapter1_Release(adapter);
        adapter = NULL;
        i++;
    }
    return (int32_t)i;
}

int32_t sl_d3d12_adapter_info(int32_t index, void *out) {
    IDXGIAdapter1 *adapter = NULL;
    DXGI_ADAPTER_DESC1 desc;
    SlD3D12AdapterInfo *info;
    HRESULT hr;

    if (!out) return -2;
    if (ensure_factory() != 0) return -1;
    if (index < 0) return -3;

    hr = IDXGIFactory1_EnumAdapters1(g_factory, (UINT)index, &adapter);
    if (hr == DXGI_ERROR_NOT_FOUND) return -3;
    if (FAILED(hr)) return -4;

    memset(&desc, 0, sizeof(desc));
    hr = IDXGIAdapter1_GetDesc1(adapter, &desc);
    IDXGIAdapter1_Release(adapter);
    if (FAILED(hr)) return -4;

    info = (SlD3D12AdapterInfo *)out;
    memset(info, 0, sizeof(*info));
    info->vendor_id = desc.VendorId;
    info->device_id = desc.DeviceId;
    info->luid_low = desc.AdapterLuid.LowPart;
    info->luid_high = (int32_t)desc.AdapterLuid.HighPart;
    info->is_software = (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) ? 1 : 0;
    memcpy(info->description, desc.Description, sizeof(info->description));
    return 0;
}

int32_t sl_d3d12_create_device(void **out) {
    HRESULT hr;

    if (!out) return -2;
    *out = NULL;
    hr = D3D12CreateDevice(NULL, D3D_FEATURE_LEVEL_11_0, &IID_ID3D12Device, out);
    return (int32_t)hr;
}
