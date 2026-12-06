// Objective-C owns the MetalFX scaler. wgpu owns the Metal device, textures and command buffer.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <math.h>
#include <string.h>

#if __has_include(<MetalFX/MetalFX.h>)
#import <MetalFX/MetalFX.h>
#endif
// What the SDK declares, on either platform: input content scale queries (macOS 14, iOS 17) and the reactive mask
// (macOS 14.4, iOS 17.4). Each use also asks the object at run time.
#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED)
#define FX_SDK_SCALE_QUERY (__MAC_OS_X_VERSION_MAX_ALLOWED >= 140000)
#define FX_SDK_REACTIVE (__MAC_OS_X_VERSION_MAX_ALLOWED >= 140400)
#elif defined(__IPHONE_OS_VERSION_MAX_ALLOWED)
#define FX_SDK_SCALE_QUERY (__IPHONE_OS_VERSION_MAX_ALLOWED >= 170000)
#define FX_SDK_REACTIVE (__IPHONE_OS_VERSION_MAX_ALLOWED >= 170400)
#else
#define FX_SDK_SCALE_QUERY 0
#define FX_SDK_REACTIVE 0
#endif

// NULL with *why: 1 = no such scaler on this OS or device, 2 = the input's scale is outside scales[0..2], 3 = it failed.
void *threert_fx_create(void *device, bool denoise, bool dynamic, uint32_t iw, uint32_t ih, uint32_t ow, uint32_t oh, float *scales, int32_t *why) {
    @autoreleasepool {
        *why = 1;
#if __has_include(<MetalFX/MetalFX.h>)
        if (@available(macOS 13, iOS 16, *)) {
            // Resolve the framework at runtime so the same binary runs on older systems.
            NSBundle *framework = [NSBundle bundleWithPath:@"/System/Library/Frameworks/MetalFX.framework"];
            if (![framework load]) return NULL;
            Class cls = NSClassFromString(denoise ? @"MTLFXTemporalDenoisedScalerDescriptor" : @"MTLFXTemporalScalerDescriptor");
            id<MTLDevice> gpu = (__bridge id<MTLDevice>)device;
            if (!cls || ![cls supportsDevice:gpu]) return NULL;
            // Apple reports output / input (e.g. 1..3). Integer input dimensions can be rounded.
            // Earlier SDKs have no capability query. Limit reuse to this configuration there.
            scales[0] = fminf((float)ow / iw, (float)oh / ih);
            scales[1] = fmaxf((float)ow / iw, (float)oh / ih);
#if FX_SDK_SCALE_QUERY
            if ([cls respondsToSelector:@selector(supportedInputContentMaxScaleForDevice:)]) {
                float maxScale = [cls supportedInputContentMaxScaleForDevice:gpu];
                float minScale = [cls supportedInputContentMinScaleForDevice:gpu];
                if (!(minScale > 0 && maxScale >= minScale)) return NULL;
                scales[0] = minScale;
                scales[1] = maxScale;
                if (iw < floorf(ow / maxScale) || ih < floorf(oh / maxScale) ||
                    iw > ceilf(ow / minScale) || ih > ceilf(oh / minScale)) { *why = 2; return NULL; }
            }
#endif
            id desc = [cls new];
            [desc setInputWidth:dynamic ? ow : iw];
            [desc setInputHeight:dynamic ? oh : ih];
            [desc setOutputWidth:ow];
            [desc setOutputHeight:oh];
            [desc setColorTextureFormat:MTLPixelFormatRGBA16Float];
            [desc setDepthTextureFormat:MTLPixelFormatR32Float];
            [desc setMotionTextureFormat:MTLPixelFormatRG16Float];
            [desc setOutputTextureFormat:MTLPixelFormatRGBA16Float];
            [desc setAutoExposureEnabled:NO];
#if FX_SDK_REACTIVE
            if ([desc respondsToSelector:@selector(setReactiveMaskTextureEnabled:)]) {
                [desc setReactiveMaskTextureEnabled:YES];
                [desc setReactiveMaskTextureFormat:MTLPixelFormatR8Unorm];
            }
#endif
            if (denoise) {
#if __has_include(<MetalFX/MTLFXTemporalDenoisedScaler.h>)
                if (@available(macOS 26, iOS 26, *)) {
                    MTLFXTemporalDenoisedScalerDescriptor *d = desc;
                    d.diffuseAlbedoTextureFormat = MTLPixelFormatRGBA8Unorm;
                    d.specularAlbedoTextureFormat = MTLPixelFormatRGBA8Unorm;
                    d.normalTextureFormat = MTLPixelFormatRGBA16Float;
                    d.roughnessTextureFormat = MTLPixelFormatR16Float;
                    d.specularHitDistanceTextureEnabled = YES;
                    d.specularHitDistanceTextureFormat = MTLPixelFormatR16Float;
                    d.denoiseStrengthMaskTextureEnabled = YES;
                    d.denoiseStrengthMaskTextureFormat = MTLPixelFormatR8Unorm;
                    d.transparencyOverlayTextureEnabled = YES;
                    d.transparencyOverlayTextureFormat = MTLPixelFormatRGBA16Float;
                    id made = [d newTemporalDenoisedScalerWithDevice:gpu];
                    *why = made ? 0 : 3;
                    return (__bridge_retained void *)made;
                }
#endif
                return NULL;
            }
            MTLFXTemporalScalerDescriptor *t = desc;
            if (dynamic) {
                t.inputContentPropertiesEnabled = YES;
                t.inputContentMinScale = scales[0];
                t.inputContentMaxScale = scales[1];
            }
            id made = [t newTemporalScalerWithDevice:gpu];
            *why = made ? 0 : 3;
            return (__bridge_retained void *)made;
        }
#endif
        return NULL;
    }
}

void threert_fx_release(void *scaler) { CFRelease(scaler); }

// The order is metalfx.rs's: the frame's colour, depth, motion, reactive; then the joint guides (live/reconstruction.rs).
void threert_fx_bind(void *scaler, bool denoise, void *const *inputs, void *output) {
#if __has_include(<MetalFX/MetalFX.h>)
    id s = (__bridge id)scaler;
    [s setColorTexture:(__bridge id)inputs[0]];
    [s setDepthTexture:(__bridge id)inputs[1]];
    [s setMotionTexture:(__bridge id)inputs[2]];
#if FX_SDK_REACTIVE
    if ([s respondsToSelector:@selector(setReactiveMaskTexture:)]) [s setReactiveMaskTexture:(__bridge id)inputs[3]];
#endif
    [s setOutputTexture:(__bridge id)output];
#if __has_include(<MetalFX/MTLFXTemporalDenoisedScaler.h>)
    if (denoise) {
        id<MTLFXTemporalDenoisedScaler> d = s;
        d.diffuseAlbedoTexture = (__bridge id)inputs[6];
        d.specularAlbedoTexture = (__bridge id)inputs[7];
        d.normalTexture = (__bridge id)inputs[8];
        d.roughnessTexture = (__bridge id)inputs[9];
        d.specularHitDistanceTexture = (__bridge id)inputs[10];
        d.denoiseStrengthMaskTexture = (__bridge id)inputs[5];
        d.transparencyOverlayTexture = (__bridge id)inputs[4];
    }
#endif
#endif
}

void threert_fx_encode(void *scaler, bool denoise, void *command, bool reset, uint32_t iw, uint32_t ih, float jx, float jy,
                       const float *view, const float *projection) {
#if __has_include(<MetalFX/MetalFX.h>)
    @autoreleasepool {
        id s = (__bridge id)scaler;
        [s setDepthReversed:YES];
        [s setJitterOffsetX:jx];
        [s setJitterOffsetY:jy];
        [s setMotionVectorScaleX:1.0f];
        [s setMotionVectorScaleY:1.0f];
        if (denoise) {
#if __has_include(<MetalFX/MTLFXTemporalDenoisedScaler.h>)
            id<MTLFXTemporalDenoisedScaler> d = s;
            simd_float4x4 v, p;
            memcpy(&v, view, sizeof(v));
            memcpy(&p, projection, sizeof(p));
            d.worldToViewMatrix = v;
            d.viewToClipMatrix = p;
            d.shouldResetHistory = reset;
#endif
        } else {
            id<MTLFXTemporalScaler> t = s;
            t.inputContentWidth = iw;
            t.inputContentHeight = ih;
            t.reset = reset;
        }
        id<MTLCommandBuffer> buffer = (__bridge id<MTLCommandBuffer>)command;
        [(id<MTLFXTemporalScaler>)s encodeToCommandBuffer:buffer];
        // wgpu uses unretained Metal command buffers. Keep the scaler (and its private working set)
        // alive even when the next frame switches backend or recreates the surfaces.
        [buffer addCompletedHandler:^(id<MTLCommandBuffer> completed) {
            (void)[s class];
            (void)completed;
        }];
    }
#endif
}

// NULL with *why: 1 = no frame interpolator on this OS or device, 2 = it failed to build for these dimensions.
void *threert_fg_create(void *device, void *scaler, uint32_t iw, uint32_t ih, uint32_t ow, uint32_t oh, int32_t *why) {
    @autoreleasepool {
        *why = 1;
#if __has_include(<MetalFX/MTLFXFrameInterpolator.h>)
        if (@available(macOS 26, iOS 26, *)) {
            NSBundle *framework = [NSBundle bundleWithPath:@"/System/Library/Frameworks/MetalFX.framework"];
            if (![framework load]) return NULL;
            Class cls = NSClassFromString(@"MTLFXFrameInterpolatorDescriptor");
            id<MTLDevice> gpu = (__bridge id<MTLDevice>)device;
            if (!cls || ![cls supportsDevice:gpu]) return NULL;
            MTLFXFrameInterpolatorDescriptor *d = [cls new];
            d.inputWidth = iw;
            d.inputHeight = ih;
            d.outputWidth = ow;
            d.outputHeight = oh;
            d.colorTextureFormat = MTLPixelFormatBGRA8Unorm;
            d.outputTextureFormat = MTLPixelFormatBGRA8Unorm;
            d.depthTextureFormat = MTLPixelFormatR32Float;
            d.motionTextureFormat = MTLPixelFormatRG16Float;
            d.scaler = (__bridge id<MTLFXFrameInterpolatableScaler>)scaler;
            id<MTLFXFrameInterpolator> made = [d newFrameInterpolatorWithDevice:gpu];
            if (!made && scaler) {
                d.scaler = nil;
                made = [d newFrameInterpolatorWithDevice:gpu];
            }
            *why = made ? 0 : 2;
            return (__bridge_retained void *)made;
        }
#endif
        (void)device; (void)scaler; (void)iw; (void)ih; (void)ow; (void)oh;
        return NULL;
    }
}

void threert_fg_release(void *interpolator) { CFRelease(interpolator); }

void threert_fg_encode(void *interpolator, void *command, void *cur_color, void *prev_color, void *depth, void *motion,
                       void *output, bool reset, float dt, float near_z, float far_z, float fov_deg, float aspect,
                       float jx, float jy) {
#if __has_include(<MetalFX/MTLFXFrameInterpolator.h>)
    if (@available(macOS 26, iOS 26, *)) {
        @autoreleasepool {
            id<MTLFXFrameInterpolator> fi = (__bridge id<MTLFXFrameInterpolator>)interpolator;
            fi.colorTexture = (__bridge id<MTLTexture>)cur_color;
            fi.prevColorTexture = (__bridge id<MTLTexture>)prev_color;
            fi.depthTexture = (__bridge id<MTLTexture>)depth;
            fi.motionTexture = (__bridge id<MTLTexture>)motion;
            fi.outputTexture = (__bridge id<MTLTexture>)output;
            fi.motionVectorScaleX = 1.0f;
            fi.motionVectorScaleY = 1.0f;
            fi.deltaTime = dt;
            fi.nearPlane = near_z;
            fi.farPlane = far_z;
            fi.fieldOfView = fov_deg;
            fi.aspectRatio = aspect;
            fi.jitterOffsetX = jx;
            fi.jitterOffsetY = jy;
            fi.depthReversed = YES;
            fi.shouldResetHistory = reset;
            id<MTLCommandBuffer> buffer = (__bridge id<MTLCommandBuffer>)command;
            [fi encodeToCommandBuffer:buffer];
            [buffer addCompletedHandler:^(id<MTLCommandBuffer> completed) {
                (void)[fi class];
                (void)completed;
            }];
        }
        return;
    }
#endif
    (void)interpolator; (void)command; (void)cur_color; (void)prev_color; (void)depth; (void)motion; (void)output;
    (void)reset; (void)dt; (void)near_z; (void)far_z; (void)fov_deg; (void)aspect; (void)jx; (void)jy;
}
