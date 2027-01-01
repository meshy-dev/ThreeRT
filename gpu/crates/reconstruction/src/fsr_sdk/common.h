// Shared by the Vulkan and D3D12 translation units. SDK 2.4 public API only.
// Keep backend descriptors in the owning object until the last dispatch.
#pragma once
#include <cfloat>
#include <cstring>
#include <mutex>
#include <atomic>
#include <memory>
#include <new>
#include <api/include/ffx_api_loader.h>
#include <upscalers/include/ffx_upscale.h>
#include <framegeneration/include/ffx_framegeneration.h>

namespace {
static_assert(FFX_UPSCALER_VERSION >= FFX_UPSCALER_MAKE_VERSION(4, 1, 2),
              "FSR SDK 2.4 or newer is required");

struct FsrRuntime : Backend {
    HMODULE loader{};
    ffxFunctions api{};

    bool load(const wchar_t* path) {
        loader = LoadLibraryExW(path, nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!loader) return false;
        ffxLoadFunctions(&api, loader);
        return api.CreateContext && api.DestroyContext && api.Query && api.Dispatch && api.Configure;
    }

    ~FsrRuntime() {
        if (loader) FreeLibrary(loader);
    }
};

struct FsrView : FsrRuntime {
    ffxContext context{};
    ffxOverrideVersion provider{};
    ffxCreateContextDescUpscaleVersion version{};
    ffxCreateContextDescUpscale effect{};

    // Normally the SDK chooses its best provider. When explicitly requested,
    // find a published 3.1 provider rather than guessing a provider ID.
    bool select31() {
        ffxQueryDescGetVersions q{};
        q.header.type = FFX_API_QUERY_DESC_TYPE_GET_VERSIONS;
        q.createDescType = FFX_API_CREATE_CONTEXT_DESC_TYPE_UPSCALE;
        q.device = queryDevice();
        uint64_t count = 0;
        q.outputCount = &count;
        if (api.Query(nullptr, &q.header) || !count || count > 128) return false;
        uint64_t ids[128]{};
        const char* names[128]{};
        q.versionIds = ids;
        q.versionNames = names;
        if (api.Query(nullptr, &q.header) || count > 128) return false;
        for (uint64_t i = 0; i < count; ++i) {
            if (names[i] && std::strstr(names[i], "3.1.")) {
                provider.header = {FFX_API_DESC_TYPE_OVERRIDE_VERSION, &backend.header};
                provider.versionId = ids[i];
                version.header.pNext = &provider.header;
                return true;
            }
        }
        return false;
    }

    ~FsrView() {
        if (context) api.DestroyContext(&context, nullptr);
    }
};

static uint32_t createView(std::unique_ptr<FsrView> view, uint32_t width, uint32_t height,
                           bool raster, bool prefer31, FsrView** result, const char** provider) {
    auto& api = view->api;
    view->version.header = {FFX_API_CREATE_CONTEXT_DESC_TYPE_UPSCALE_VERSION, &view->backend.header};
    view->version.version = FFX_UPSCALER_VERSION;
    if (prefer31 && !view->select31()) return FFX_API_RETURN_NO_PROVIDER;
    auto& effect = view->effect;
    effect.header = {FFX_API_CREATE_CONTEXT_DESC_TYPE_UPSCALE, &view->version.header};
    effect.maxRenderSize = effect.maxUpscaleSize = {width, height};
    effect.flags = FFX_UPSCALE_ENABLE_HIGH_DYNAMIC_RANGE | FFX_UPSCALE_ENABLE_AUTO_EXPOSURE |
                   FFX_UPSCALE_ENABLE_DYNAMIC_RESOLUTION;
    if (!raster) effect.flags |= FFX_UPSCALE_ENABLE_DEPTH_INVERTED | FFX_UPSCALE_ENABLE_DEPTH_INFINITE;
    auto code = api.CreateContext(&view->context, &effect.header, nullptr);
    if (code != FFX_API_RETURN_OK) return code;

    ffxQueryGetProviderVersion query{};
    query.header.type = FFX_API_QUERY_DESC_TYPE_GET_PROVIDER_VERSION;
    code = api.Query(&view->context, &query.header);
    if (code != FFX_API_RETURN_OK) return code;
    if (!query.versionName) return FFX_API_RETURN_NO_PROVIDER;
    *provider = query.versionName;
    *result = view.release();
    return FFX_API_RETURN_OK;
}

static uint32_t upscale(FsrView* view, void* commands, const FfxApiResource* images,
                        uint32_t width, uint32_t height, float dx, float dy, float fov,
                        float elapsed_ms, bool reset, float nearPlane, float farPlane) {
    ffxDispatchDescUpscale pass{};
    pass.header.type = FFX_API_DISPATCH_DESC_TYPE_UPSCALE;
    pass.commandList = commands;
    pass.renderSize = {width, height};
    pass.upscaleSize = view->effect.maxUpscaleSize;
    pass.color = images[0];
    pass.depth = images[1];
    pass.motionVectors = images[2];
    // History rejection is not transparency coverage. Leave optional masks
    // unset until actual material reactivity is available.
    pass.output = images[3];
    pass.motionVectorScale = {1.0f, 1.0f};
    pass.jitterOffset = {dx, dy};
    pass.preExposure = 1.0f;
    pass.frameTimeDelta = elapsed_ms;
    pass.reset = reset;
    pass.cameraNear = nearPlane;
    pass.cameraFar = farPlane;
    pass.cameraFovAngleVertical = fov;
    pass.viewSpaceToMetersFactor = 1.0f;
    return view->api.Dispatch(&view->context, &pass.header);
}

} // namespace
