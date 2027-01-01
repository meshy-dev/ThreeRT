// Windows / Direct3D 12. Public AMD FSR SDK 2.4 API and DXGI COM objects.
// https://gpuopen.com/manuals/fsr_sdk/techniques/frame-interpolation-swap-chain/
#define NOMINMAX
#include <api/include/ffx_api_loader.h>
#include <api/include/dx12/ffx_api_dx12.h>
#include <framegeneration/include/dx12/ffx_api_framegeneration_dx12.h>

namespace {
struct Backend {
    ffxCreateBackendDX12Desc backend{};
    void bind(ID3D12Device* device) {
        backend.header.type = FFX_API_CREATE_CONTEXT_DESC_TYPE_BACKEND_DX12;
        backend.device = device;
    }
    void* queryDevice() { return backend.device; }
};
} // namespace

#include "common.h"
#include "frame_generation.h"

namespace {
// wgpu's TextureUses::RESOURCE is both PIXEL and NON_PIXEL_SHADER_RESOURCE.
// Some wgpu textures use typeless resources. Supply the actual view formats
// validated by the raster contract, not the underlying typeless allocation.
FfxApiResource image(ID3D12Resource* resource, DXGI_FORMAT format, bool write = false) {
    auto result = ffxApiGetResourceDX12(resource, write ? FFX_API_RESOURCE_STATE_UNORDERED_ACCESS
                                                        : FFX_API_RESOURCE_STATE_PIXEL_COMPUTE_READ);
    result.description.format = ffxApiGetSurfaceFormatDX12(format);
    return result;
}

struct DxgiChain : FrameGeneration {
    IDXGISwapChain4* raw{};

    void drain() {
        if (!chain || drained) return;
        disable();
        ffxDispatchDescFrameGenerationSwapChainWaitForPresentsDX12 wait{};
        wait.header.type = FFX_API_DISPATCH_DESC_TYPE_FRAMEGENERATIONSWAPCHAIN_WAIT_FOR_PRESENTS_DX12;
        if (api.Dispatch(&chain, &wait.header)) ++errors;
        drained = true;
    }

    ~DxgiChain() {
        drain();
        if (generation) api.DestroyContext(&generation, nullptr);
        if (chain) api.DestroyContext(&chain, nullptr);
        // The proxy's final COM release must precede unloading the SDK.
        if (raw) raw->Release();
    }
};
} // namespace

extern "C" uint32_t threert_dx12_create(const wchar_t* path, ID3D12Device* device,
                                        uint32_t width, uint32_t height, bool raster, bool prefer31,
                                        FsrView** result, const char** provider) {
    std::unique_ptr<FsrView> view(new (std::nothrow) FsrView{});
    if (!view) return FFX_API_RETURN_ERROR_MEMORY;
    if (!view->load(path)) return FFX_API_RETURN_NO_PROVIDER;
    view->bind(device);
    return createView(std::move(view), width, height, raster, prefer31, result, provider);
}

extern "C" void threert_dx12_destroy(FsrView* view) { delete view; }

extern "C" uint32_t threert_dx12_dispatch(FsrView* view, ID3D12GraphicsCommandList* commands,
                                          ID3D12Resource* const* images, uint32_t width, uint32_t height,
                                          float dx, float dy, float fov, float ms, bool reset,
                                          float nearPlane, float farPlane) {
    const FfxApiResource resources[] = {
        image(images[0], DXGI_FORMAT_R16G16B16A16_FLOAT),
        image(images[1], DXGI_FORMAT_R32_FLOAT),
        image(images[2], DXGI_FORMAT_R16G16_FLOAT),
        image(images[3], DXGI_FORMAT_R16G16B16A16_FLOAT, true)
    };
    return upscale(view, commands, resources, width, height, dx, dy, fov, ms, reset, nearPlane, farPlane);
}

extern "C" uint32_t threert_dx12_chain(const wchar_t* path, ID3D12Device* device, ID3D12CommandQueue* queue,
                                       IDXGIFactory* factory, HWND hwnd, const DXGI_SWAP_CHAIN_DESC1* desc,
                                       DxgiChain** result, IDXGISwapChain4** handle, const char** provider) {
    std::unique_ptr<DxgiChain> s(new (std::nothrow) DxgiChain{});
    if (!s) return FFX_API_RETURN_ERROR_MEMORY;
    if (!s->load(path)) return FFX_API_RETURN_NO_PROVIDER;
    s->bind(device);
    s->extent = {desc->Width, desc->Height};
    auto requested = *desc;
    ffxCreateContextDescFrameGenerationSwapChainVersionDX12 version{};
    version.header.type = FFX_API_CREATE_CONTEXT_DESC_TYPE_FRAMEGENERATIONSWAPCHAIN_VERSION_DX12;
    version.version = FFX_FRAMEGENERATION_SWAPCHAIN_DX12_VERSION;
    ffxCreateContextDescFrameGenerationSwapChainForHwndDX12 sc{};
    sc.header = {FFX_API_CREATE_CONTEXT_DESC_TYPE_FRAMEGENERATIONSWAPCHAIN_FOR_HWND_DX12, &version.header};
    sc.swapchain = &s->raw;
    sc.hwnd = hwnd;
    sc.desc = &requested;
    sc.dxgiFactory = factory;
    sc.gameQueue = queue;
    auto rc = s->api.CreateContext(&s->chain, &sc.header, nullptr);
    if (rc) return rc;
    if (!s->raw) return FFX_API_RETURN_NO_PROVIDER;
    rc = s->createEffect(s->raw, ffxApiGetSurfaceFormatDX12(desc->Format));
    if (rc) return rc;
    ffxQueryGetProviderVersion query{};
    query.header.type = FFX_API_QUERY_DESC_TYPE_GET_PROVIDER_VERSION;
    if (!s->api.Query(&s->generation, &query.header)) *provider = query.versionName;
    *handle = s->raw;
    *result = s.release();
    return FFX_API_RETURN_OK;
}

extern "C" void threert_dx12_drain(DxgiChain* s) { s->drain(); }
extern "C" void threert_dx12_drop(DxgiChain* s) { delete s; }
extern "C" void threert_dx12_before(DxgiChain* s) { s->beforePresent(); }
extern "C" void threert_dx12_after(DxgiChain* s) { ++s->real; }

extern "C" void threert_dx12_stats(DxgiChain* s, FrameStats* stats) {
    UINT count = 0;
    s->raw->GetLastPresentCount(&count);
    s->stats(stats, count);
}

extern "C" uint32_t threert_dx12_prepare(DxgiChain* s, ID3D12GraphicsCommandList* cmd,
                                         ID3D12Resource* depth, ID3D12Resource* motion,
                                         uint32_t width, uint32_t height, float dx, float dy,
                                         float fov, float nearPlane, float farPlane, const float* world,
                                         float ms, bool reset, uint32_t rectWidth, uint32_t rectHeight) {
    return prepare(s, cmd, image(depth, DXGI_FORMAT_R32_FLOAT), image(motion, DXGI_FORMAT_R16G16_FLOAT),
                   width, height, dx, dy, fov, nearPlane, farPlane, world, ms, reset, rectWidth, rectHeight);
}
