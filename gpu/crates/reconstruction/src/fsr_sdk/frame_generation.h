// Shared temporal contract. Present, synchronization, COM lifetimes and
// native texture imports are handled by the corresponding backend.
// https://gpuopen.com/manuals/fsr_sdk/techniques/frame-interpolation-api/
#pragma once
namespace {
struct FrameStats {
    uint64_t real, presented, prepares, callbacks, generated, errors, resets, frame, enabled;
    uint64_t rectWidth, rectHeight;
};

struct FrameGeneration : FsrRuntime {
    void* swapHandle{};
    FfxApiDimensions2D extent{};
    FfxApiDimensions2D area{};
    ffxContext chain{}, generation{};
    // The SDK may dispatch interpolation from a worker thread. Never hold
    // this mutex while presenting or draining the presentation queues.
    std::mutex effect;
    bool enabled = false, prepared = false, drained = false;
    uint64_t frame = 0, real = 0, prepares = 0;
    std::atomic<uint64_t> callbacks{0}, generated{0}, errors{0}, resets{0};

    static ffxReturnCode_t interpolate(ffxDispatchDescFrameGeneration* pass, void* context) {
        auto& self = *static_cast<FrameGeneration*>(context);
        std::lock_guard lock(self.effect);
        const auto rc = self.api.Dispatch(&self.generation, &pass->header);
        ++self.callbacks;
        if (rc) ++self.errors;
        else self.generated += pass->numGeneratedFrames;
        if (pass->reset) ++self.resets;
        return rc;
    }

    uint32_t configure(bool on) {
        ffxConfigureDescFrameGeneration cfg{};
        cfg.header.type = FFX_API_CONFIGURE_DESC_TYPE_FRAMEGENERATION;
        cfg.swapChain = swapHandle;
        cfg.frameID = ++frame;
        cfg.frameGenerationEnabled = on;
        cfg.allowAsyncWorkloads = false;
        cfg.frameGenerationCallback = on ? interpolate : nullptr;
        cfg.frameGenerationCallbackUserContext = on ? this : nullptr;
        // Match the canvas blit. The HTML overlay has its own surface.
        // The motion and depth origin maps to the top left of this rectangle.
        const auto rect = on ? area : extent;
        cfg.generationRect = {0, 0, int(rect.width), int(rect.height)};
        const auto rc = api.Configure(&generation, &cfg.header);
        if (!rc) enabled = on;
        return rc;
    }

    uint32_t createEffect(void* handle, uint32_t format) {
        swapHandle = handle;
        ffxCreateContextDescFrameGenerationVersion v{};
        v.header = {FFX_API_CREATE_CONTEXT_DESC_TYPE_FRAMEGENERATION_VERSION, &backend.header};
        v.version = FFX_FRAMEGENERATION_VERSION;
        ffxCreateContextDescFrameGeneration fg{};
        fg.header = {FFX_API_CREATE_CONTEXT_DESC_TYPE_FRAMEGENERATION, &v.header};
        fg.displaySize = fg.maxRenderSize = {extent.width, extent.height};
        fg.backBufferFormat = format;
        return api.CreateContext(&generation, &fg.header, nullptr);
    }

    void disable() {
        if (enabled) {
            std::lock_guard lock(effect);
            if (configure(false)) ++errors;
        }
    }

    void beforePresent() {
        // Skipped draws, menus and disabled FG have no valid motion history.
        if (!prepared) disable();
        prepared = false;
    }

    void stats(FrameStats* out, uint64_t count) const {
        *out = {real, count, prepares, callbacks.load(), generated.load(), errors.load(),
                resets.load(), frame, uint64_t(enabled), area.width, area.height};
    }
};

static uint32_t prepare(FrameGeneration* s, void* cmd, FfxApiResource depth, FfxApiResource motion,
                        uint32_t width, uint32_t height, float dx, float dy, float fov,
                        float nearPlane, float farPlane, const float* world, float ms, bool reset,
                        uint32_t rectWidth, uint32_t rectHeight) {
    std::lock_guard lock(s->effect);
    // A window resize can temporarily put the canvas ahead of the
    // swapchain. Skip interpolation, never import an out-of-range guide.
    if (!rectWidth && !rectHeight) {
        rectWidth = s->extent.width;
        rectHeight = s->extent.height;
    }
    if (s->drained || width > rectWidth || height > rectHeight ||
        rectWidth > s->extent.width || rectHeight > s->extent.height)
        return FFX_API_RETURN_OK;
    if (s->prepared) return FFX_API_RETURN_ERROR_PARAMETER;
    reset |= !s->enabled || rectWidth != s->area.width || rectHeight != s->area.height;
    s->area = {rectWidth, rectHeight};
    auto rc = s->configure(true);
    if (rc) return rc;
    ffxDispatchDescFrameGenerationPrepareV2 pass{};
    pass.header.type = FFX_API_DISPATCH_DESC_TYPE_FRAMEGENERATION_PREPARE_V2;
    pass.frameID = s->frame;
    pass.commandList = cmd;
    pass.renderSize = {width, height};
    pass.depth = depth;
    pass.motionVectors = motion;
    pass.motionVectorScale = {1, 1};
    pass.jitterOffset = {dx, dy};
    pass.frameTimeDelta = ms;
    pass.reset = reset;
    pass.cameraNear = nearPlane;
    pass.cameraFar = farPlane;
    pass.cameraFovAngleVertical = fov;
    pass.viewSpaceToMetersFactor = 1;
    for (int i = 0; i < 3; ++i) {
        pass.cameraPosition[i] = world[12 + i];
        pass.cameraUp[i] = world[4 + i];
        pass.cameraRight[i] = world[i];
        pass.cameraForward[i] = -world[8 + i];
    }
    rc = s->api.Dispatch(&s->generation, &pass.header);
    if (!rc) {
        s->prepared = true;
        ++s->prepares;
    } else ++s->errors;
    return rc;
}

} // namespace
