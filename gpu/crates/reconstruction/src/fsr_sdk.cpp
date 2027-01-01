// https://gpuopen.com/manuals/fsr_sdk/techniques/frame-interpolation-swap-chain/
// Vulkan FSR backend. Every Vulkan object except the replacement chain is
// borrowed from the same wgpu device. SDK declarations come from AMD.
#include <api/include/ffx_api_loader.h>
#include <api/include/vk/ffx_api_vk.h>
#include <framegeneration/include/vk/ffx_api_framegeneration_vk.h>

namespace {
struct Backend {
    ffxCreateBackendVKDesc backend{};
    void bind(VkDevice device, VkPhysicalDevice physical, PFN_vkGetDeviceProcAddr lookup) {
        backend.header.type = FFX_API_CREATE_CONTEXT_DESC_TYPE_BACKEND_VK;
        backend.deviceContext = {device, physical, lookup};
    }
    void* queryDevice() { return &backend.deviceContext; }
};
} // namespace

#include "fsr_sdk/common.h"
#include "fsr_sdk/frame_generation.h"

extern "C" void threert_fsr_destroy(FsrView* view) {
    delete view;
}

extern "C" uint32_t threert_fsr_create(const wchar_t* path, VkDevice device, VkPhysicalDevice physical,
                                       PFN_vkGetDeviceProcAddr lookup, uint32_t width, uint32_t height,
                                       bool raster, bool prefer31, FsrView** result, const char** provider) {
    std::unique_ptr<FsrView> view(new (std::nothrow) FsrView{});
    if (!view) return FFX_API_RETURN_ERROR_MEMORY;
    if (!view->load(path)) return FFX_API_RETURN_NO_PROVIDER;
    view->bind(device, physical, lookup);
    return createView(std::move(view), width, height, raster, prefer31, result, provider);
}

static FfxApiResource image(VkImage handle, VkFormat format, FfxApiDimensions2D size, bool output = false) {
    VkImageCreateInfo desc{};
    desc.imageType = VK_IMAGE_TYPE_2D;
    desc.format = format;
    desc.extent = {size.width, size.height, 1};
    desc.mipLevels = desc.arrayLayers = 1;
    desc.samples = VK_SAMPLE_COUNT_1_BIT;
    desc.usage = output ? VK_IMAGE_USAGE_STORAGE_BIT : VK_IMAGE_USAGE_SAMPLED_BIT;
    return ffxApiGetResourceVK(handle, ffxApiGetImageResourceDescriptionVK(handle, desc, 0),
        output ? FFX_API_RESOURCE_STATE_UNORDERED_ACCESS : FFX_API_RESOURCE_STATE_COMPUTE_READ);
}

extern "C" uint32_t threert_fsr_dispatch(FsrView* view, VkCommandBuffer commands, const VkImage* images,
                                         uint32_t width, uint32_t height, float dx, float dy, float fov,
                                         float elapsed_ms, bool reset, float nearPlane, float farPlane) {
    const FfxApiDimensions2D size{width, height};
    FfxApiResource resources[] = {
        image(images[0], VK_FORMAT_R16G16B16A16_SFLOAT, size),
        image(images[1], VK_FORMAT_R32_SFLOAT, size),
        image(images[2], VK_FORMAT_R16G16_SFLOAT, size),
        image(images[3], VK_FORMAT_R16G16B16A16_SFLOAT, view->effect.maxUpscaleSize, true)
    };
    return upscale(view, commands, resources, width, height, dx, dy, fov, elapsed_ms, reset, nearPlane, farPlane);
}

namespace {
struct FsrSwapchain : FrameGeneration {
    VkDevice device{};
    VkSwapchainKHR raw{};
    VkFormat format{};
    PFN_vkDeviceWaitIdle wait{};
    ffxQueryDescSwapchainReplacementFunctionsVK fn{};
    void drain() {
        if (chain && !drained) {
            disable();
            ffxDispatchDescFrameGenerationSwapChainWaitForPresentsVK drain{};
            drain.header.type = FFX_API_DISPATCH_DESC_TYPE_FGSWAPCHAIN_WAIT_FOR_PRESENTS_VK;
            if (api.Dispatch(&chain, &drain.header)) ++errors;
            drained = true;
        }
    }

    ~FsrSwapchain() {
        if (chain && !drained) {
            drain();
            wait(device);
        }
        // SDK order: effect, swapchain context, replacement handle, loader.
        if (generation) api.DestroyContext(&generation, nullptr);
        if (chain) api.DestroyContext(&chain, nullptr);
        if (raw && fn.pOutDestroySwapchainFFXAPI)
            fn.pOutDestroySwapchainFFXAPI(device, raw, nullptr, nullptr);
    }
};
} // namespace

extern "C" uint32_t threert_fsr_swap_create(const wchar_t* path, VkDevice device, VkPhysicalDevice physical,
                                            PFN_vkGetDeviceProcAddr lookup, uint32_t family,
                                            const VkSwapchainCreateInfoKHR* info, FsrSwapchain** owner,
                                            VkSwapchainKHR* handle, const char** provider) {
    std::unique_ptr<FsrSwapchain> s(new (std::nothrow) FsrSwapchain{});
    if (!s) return FFX_API_RETURN_ERROR_MEMORY;
    if (!s->load(path)) return FFX_API_RETURN_NO_PROVIDER;
    s->bind(device, physical, lookup);
    s->device = device;
    s->extent = {info->imageExtent.width, info->imageExtent.height};
    s->format = info->imageFormat;
    s->wait = reinterpret_cast<PFN_vkDeviceWaitIdle>(lookup(device, "vkDeviceWaitIdle"));
    auto getQueue = reinterpret_cast<PFN_vkGetDeviceQueue>(lookup(device, "vkGetDeviceQueue"));
    if (!getQueue || !s->wait) return FFX_API_RETURN_NO_PROVIDER;
    auto queue = [&](uint32_t index) {
        VkQueueInfoFFXAPI q{};
        getQueue(device, family, index, &q.queue);
        return q;
    };
    ffxCreateContextDescFrameGenerationSwapChainVersionVK v{};
    v.header.type = FFX_API_CREATE_CONTEXT_DESC_TYPE_FRAMEGENERATIONSWAPCHAIN_VERSION_VK;
    v.version = FFX_FRAMEGENERATION_SWAPCHAIN_VK_VERSION;
    ffxCreateContextDescFrameGenerationSwapChainVK sc{};
    sc.header = {FFX_API_CREATE_CONTEXT_DESC_TYPE_FGSWAPCHAIN_VK, &v.header};
    sc.device = device;
    sc.physicalDevice = physical;
    sc.swapchain = &s->raw;
    sc.createInfo = *info;
    sc.gameQueue = queue(0);
    sc.asyncComputeQueue = queue(1);
    sc.presentQueue = queue(2);
    sc.imageAcquireQueue = queue(3);
    auto rc = s->api.CreateContext(&s->chain, &sc.header, nullptr);
    if (rc) return rc;
    s->fn.header.type = FFX_API_QUERY_DESC_TYPE_FGSWAPCHAIN_FUNCTIONS_VK;
    rc = s->api.Query(&s->chain, &s->fn.header);
    if (rc) return rc;
    if (!s->raw || !s->fn.pOutQueuePresentKHR || !s->fn.pOutGetSwapchainImagesKHR ||
        !s->fn.pOutAcquireNextImageKHR || !s->fn.pOutDestroySwapchainFFXAPI)
        return FFX_API_RETURN_NO_PROVIDER;
    rc = s->createEffect(s->raw, ffxApiGetSurfaceFormatVK(s->format));
    if (rc) return rc;
    ffxQueryGetProviderVersion query{};
    query.header.type = FFX_API_QUERY_DESC_TYPE_GET_PROVIDER_VERSION;
    if (!s->api.Query(&s->generation, &query.header)) *provider = query.versionName;
    *handle = s->raw;
    *owner = s.release();
    return FFX_API_RETURN_OK;
}

extern "C" void threert_fsr_swap_drain(FsrSwapchain* s) {
    s->drain();
}

extern "C" void threert_fsr_swap_destroy(FsrSwapchain* s) {
    delete s;
}

extern "C" VkResult threert_fsr_images(FsrSwapchain* s, uint32_t* n, VkImage* images) {
    return s->fn.pOutGetSwapchainImagesKHR(s->device, s->raw, n, images);
}

extern "C" VkResult threert_fsr_acquire(FsrSwapchain* s, uint64_t timeout, VkSemaphore sem,
                                         VkFence fence, uint32_t* index) {
    return s->fn.pOutAcquireNextImageKHR(s->device, s->raw, timeout, sem, fence, index);
}

extern "C" VkResult threert_fsr_present(FsrSwapchain* s, VkQueue queue, const VkPresentInfoKHR* info) {
    s->beforePresent();
    const auto rc = s->fn.pOutQueuePresentKHR(queue, info);
    if (rc == VK_SUCCESS || rc == VK_SUBOPTIMAL_KHR) ++s->real;
    return rc;
}

extern "C" void threert_fsr_stats(FsrSwapchain* s, FrameStats* stats) {
    const auto count = s->fn.pOutGetLastPresentCountFFXAPI;
    s->stats(stats, count ? uint64_t(count(s->raw)) : 0);
}

extern "C" uint32_t threert_fsr_prepare(FsrSwapchain* s, VkCommandBuffer cmd, VkImage depth, VkImage motion,
                                       uint32_t width, uint32_t height, float dx, float dy, float fov,
                                       float nearPlane, float farPlane, const float* world, float ms, bool reset,
                                       uint32_t rectWidth, uint32_t rectHeight) {
    const FfxApiDimensions2D size{width, height};
    return prepare(s, cmd, image(depth, VK_FORMAT_R32_SFLOAT, size),
                   image(motion, VK_FORMAT_R16G16_SFLOAT, size), width, height, dx, dy,
                   fov, nearPlane, farPlane, world, ms, reset, rectWidth, rectHeight);
}
