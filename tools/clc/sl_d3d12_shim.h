#ifndef SL_D3D12_SHIM_H
#define SL_D3D12_SHIM_H

/*
 * M4a：D3D12 / DXGI 的扁平 C 导出（不暴露 COM vtable）。
 *
 * Seed 侧用 `extern "C"` 声明这几个函数、`*void` 传递不透明句柄，
 * 结构体由 Seed 自己按相同布局声明（见 examples/clc/d3d12_info_seed.seed）。
 * 这样在语言级 COM（M4b）落地前，也能先用 Seed 读取适配器信息。
 */

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* 与 Seed 侧 `struct D3D12AdapterInfo` 字段顺序/类型严格一致。 */
typedef struct SlD3D12AdapterInfo {
    uint32_t vendor_id;
    uint32_t device_id;
    uint32_t luid_low;
    int32_t  luid_high;
    int32_t  is_software;
    uint16_t description[128];
} SlD3D12AdapterInfo;

/* 适配器数量；失败返回负数（-1 = DXGI 工厂创建失败）。 */
int32_t sl_d3d12_adapter_count(void);

/*
 * 读取第 index 个适配器的信息写入 out（指向 SlD3D12AdapterInfo 的内存）。
 * 返回 0 成功；-1 工厂失败；-2 out 为空；-3 下标越界；-4 读取描述失败。
 */
int32_t sl_d3d12_adapter_info(int32_t index, void *out);

/*
 * 尝试用默认适配器创建 ID3D12Device（feature level 11_0）。
 * 返回 HRESULT（0 即 S_OK）；*out 接收设备指针，失败时为 NULL。
 * 调用方负责最终释放（本 shim 不导出 Release，M4a 只做探测/打印）。
 */
int32_t sl_d3d12_create_device(void **out);

#ifdef __cplusplus
}
#endif

#endif /* SL_D3D12_SHIM_H */
