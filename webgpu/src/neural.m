// Core ML networks over memory that the GPU shares. Each slot of a model has an IOSurface for its input and one for its
// output. Core ML reads and writes them where they are, and so does the page's GPUBuffer: nothing is copied.
#import <CoreML/CoreML.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <IOSurface/IOSurfaceRef.h>
#import <Metal/Metal.h>
#include <stdatomic.h>

enum { SLOTS = 3 };
typedef struct { uint32_t channels, width, height; } Shape;

@interface ThreertTensor : NSObject
@property(nonatomic) CVPixelBufferRef pixels;
@property(nonatomic, strong) MLMultiArray *array;
@property(nonatomic, strong) id<MTLBuffer> buffer;
@property(nonatomic) size_t stride;
@end
@implementation ThreertTensor
- (void)dealloc { if (_pixels) CVPixelBufferRelease(_pixels); }
// 1 x channels x height x width of half floats, one plane under the other.
- (instancetype)initWithShape:(Shape)s device:(id<MTLDevice>)device {
    if (!(self = [super init])) return nil;
    NSDictionary *how = @{ (id)kCVPixelBufferIOSurfacePropertiesKey : @{}, (id)kCVPixelBufferMetalCompatibilityKey : @YES };
    if (CVPixelBufferCreate(NULL, s.width, (size_t)s.height * s.channels, kCVPixelFormatType_OneComponent16Half, (__bridge CFDictionaryRef)how, &_pixels)) return nil;
    _array = [[MLMultiArray alloc] initWithPixelBuffer:_pixels shape:@[ @1, @(s.channels), @(s.height), @(s.width) ]];
    _stride = CVPixelBufferGetBytesPerRow(_pixels);
    IOSurfaceRef surface = CVPixelBufferGetIOSurface(_pixels);
    size_t page = 16384, bytes = (IOSurfaceGetAllocSize(surface) + page - 1) / page * page;
    // The GPU may still be at work on it when the network is gone: the memory stays for as long as the buffer.
    CVPixelBufferRef held = CVPixelBufferRetain(_pixels);
    _buffer = [device newBufferWithBytesNoCopy:IOSurfaceGetBaseAddress(surface) length:bytes options:MTLResourceStorageModeShared deallocator:^(void *_, NSUInteger __) { CVPixelBufferRelease(held); }];
    if (!_buffer) CVPixelBufferRelease(held);
    return _array && _buffer ? self : nil;
}
@end

@interface ThreertNetwork : NSObject {
@public
    _Atomic int busy[SLOTS];        // 0 free or finished, 1 on its way
    _Atomic double took[SLOTS];     // milliseconds of the last run
    _Atomic uint64_t finished;      // runs that are over
    _Atomic uint64_t order[SLOTS];  // the number of the slot's last finished run
    _Atomic int failed;
    double share[3];                // of the estimated cost: processor, GPU, Neural Engine
}
@property(nonatomic, strong) MLModel *model;
@property(nonatomic, copy) NSString *in, *out;
@property(atomic, copy) NSString *wrong;   // two threads
@property(nonatomic, strong) NSMutableArray<ThreertTensor *> *inputs, *outputs;
@property(nonatomic, strong) NSMutableArray<MLPredictionOptions *> *options;
@property(nonatomic, strong) NSMutableArray *features;
@property(nonatomic, strong) id<MTLSharedEvent> event;
@property(nonatomic, strong) MTLSharedEventListener *listener;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic) uint64_t ticket;
@end
@implementation ThreertNetwork
@end

static char *copied(NSString *s) { return strdup(s.UTF8String ?: "unknown"); }

static void placement(ThreertNetwork *n, NSURL *url, MLModelConfiguration *how) API_AVAILABLE(macos(14.4), ios(17.4)) {
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [MLComputePlan loadContentsOfURL:url configuration:how completionHandler:^(MLComputePlan *plan, NSError *e) {
        MLModelStructureProgramFunction *f = plan.modelStructure.program.functions[@"main"];
        for (MLModelStructureProgramOperation *op in f.block.operations) {
            double w = [plan estimatedCostOfMLProgramOperation:op].weight;
            id d = [plan computeDeviceUsageForMLProgramOperation:op].preferredComputeDevice;
            n->share[[d isKindOfClass:MLNeuralEngineComputeDevice.class] ? 2 : [d isKindOfClass:MLGPUComputeDevice.class] ? 1 : 0] += w;
        }
        dispatch_semaphore_signal(done);
    }];
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_SEC));
}

static Shape shapeOf(MLFeatureDescription *d) {
    NSArray<NSNumber *> *s = d.multiArrayConstraint.shape;
    if (s.count != 4 || s[0].intValue != 1 || d.multiArrayConstraint.dataType != MLMultiArrayDataTypeFloat16) return (Shape){0};
    return (Shape){ s[1].unsignedIntValue, s[3].unsignedIntValue, s[2].unsignedIntValue };
}

static BOOL hasEngine(void) {
    if (@available(macOS 14, iOS 17, *)) {
        for (id d in MLAllComputeDevices()) if ([d isKindOfClass:MLNeuralEngineComputeDevice.class]) return YES;
        return NO;
    }
    return YES;
}

// `package`: an .mlpackage on disk, read if `compiled` is not there or cannot be used. `compiled`: where its compiled form is kept for the next start. `units`: 0 Neural
// Engine, 1 GPU, 2 processor only. Blocks for as long as Core ML takes: not for the page's thread.
void *threert_neural_open(void *device, const char *package, const char *compiled, int units, uint32_t *shapes, uint64_t *strides, void **buffers, double *share, char **wrong) {
    @autoreleasepool {
        if (@available(macOS 13, iOS 16, *)) {
            if (units == 0 && !hasEngine()) { *wrong = copied(@"this device has no Neural Engine"); return NULL; }
            NSError *e = nil;
            NSFileManager *files = NSFileManager.defaultManager;
            NSURL *kept = [NSURL fileURLWithPath:@(compiled)];
            MLModelConfiguration *how = [MLModelConfiguration new];
            how.computeUnits = units == 0 ? MLComputeUnitsCPUAndNeuralEngine : units == 1 ? MLComputeUnitsCPUAndGPU : MLComputeUnitsCPUOnly;
            ThreertNetwork *n = [ThreertNetwork new];
            if ([files fileExistsAtPath:kept.path]) n.model = [MLModel modelWithContentsOfURL:kept configuration:how error:&e];
            if (!n.model) {
                NSURL *made = [MLModel compileModelAtURL:[NSURL fileURLWithPath:@(package)] error:&e];
                if (!made) { *wrong = copied(e.localizedDescription); return NULL; }
                // (Another process may have been first: then its copy serves.)
                if (![files moveItemAtURL:made toURL:kept error:&e] && ![files fileExistsAtPath:kept.path]) { *wrong = copied(e.localizedDescription); return NULL; }
                n.model = [MLModel modelWithContentsOfURL:kept configuration:how error:&e];
            }
            if (!n.model) { *wrong = copied(e.localizedDescription); return NULL; }
            NSDictionary *ins = n.model.modelDescription.inputDescriptionsByName, *outs = n.model.modelDescription.outputDescriptionsByName;
            if (ins.count != 1 || outs.count != 1) { *wrong = copied(@"a network has one input and one output"); return NULL; }
            n.in = ins.allKeys[0]; n.out = outs.allKeys[0];
            Shape a = shapeOf(ins[n.in]), b = shapeOf(outs[n.out]);
            if (!a.channels || !b.channels) { *wrong = copied(@"input and output are 1 x channels x height x width of half floats"); return NULL; }
            id<MTLDevice> gpu = (__bridge id<MTLDevice>)device;
            n.inputs = [NSMutableArray new]; n.outputs = [NSMutableArray new]; n.options = [NSMutableArray new]; n.features = [NSMutableArray new];
            for (int i = 0; i < SLOTS; i++) {
                ThreertTensor *x = [[ThreertTensor alloc] initWithShape:a device:gpu], *y = [[ThreertTensor alloc] initWithShape:b device:gpu];
                if (!x || !y) { *wrong = copied(@"no memory to share with the GPU"); return NULL; }
                [n.inputs addObject:x]; [n.outputs addObject:y];
                MLPredictionOptions *o = [MLPredictionOptions new];
                o.outputBackings = @{ n.out : y.array };
                [n.options addObject:o];
                [n.features addObject:[[MLDictionaryFeatureProvider alloc] initWithDictionary:@{ n.in : x.array } error:&e]];
                buffers[i] = (__bridge void *)x.buffer; buffers[i + SLOTS] = (__bridge void *)y.buffer;
            }
            if (@available(macOS 14.4, iOS 17.4, *)) placement(n, kept, how);
            // The first run is where the engine gets its program: not in a frame.
            for (int i = 0; i < 2; i++)
                if (![n.model predictionFromFeatures:n.features[0] options:n.options[0] error:&e]) { *wrong = copied(e.localizedDescription); return NULL; }
            n.event = [gpu newSharedEvent];
            dispatch_queue_attr_t eager = dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0);
            n.queue = dispatch_queue_create("threert.neural", eager);
            n.listener = [[MTLSharedEventListener alloc] initWithDispatchQueue:n.queue];
            memcpy(shapes, &a, sizeof a); memcpy(shapes + 3, &b, sizeof b);
            strides[0] = n.inputs[0].stride; strides[1] = n.outputs[0].stride;
            memcpy(share, n->share, sizeof n->share);
            return (__bridge_retained void *)n;
        }
        *wrong = copied(@"needs macOS 13 or iOS 16");
        return NULL;
    }
}

// Has the network run on a slot once the GPU has signalled `event` with the value that is returned: zero if the slot is
// busy. The caller puts that signal behind the work that fills the input. Returns at once.
uint64_t threert_neural_run(void *network, uint32_t slot, void **event) {
    @autoreleasepool {
        ThreertNetwork *n = (__bridge ThreertNetwork *)network;
        if (slot >= SLOTS || atomic_exchange(&n->busy[slot], 1)) return 0;
        uint64_t ticket = ++n.ticket;
        *event = (__bridge void *)n.event;
        [n.event notifyListener:n.listener atValue:ticket block:^(id<MTLSharedEvent> _, uint64_t __) {
            @autoreleasepool {
                NSError *e = nil;
                uint64_t t = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
                id<MLFeatureProvider> r = [n.model predictionFromFeatures:n.features[slot] options:n.options[slot] error:&e];
                // Core ML may answer in memory of its own where it cannot use ours.
                if (!r || [r featureValueForName:n.out].multiArrayValue != n.outputs[slot].array) { n.wrong = e.localizedDescription ?: @"the output was not written in place"; atomic_store(&n->failed, 1); }
                atomic_store(&n->took[slot], (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - t) / 1e6);
                atomic_store(&n->order[slot], ticket);
                atomic_fetch_add(&n->finished, 1);
                atomic_store(&n->busy[slot], 0);
            }
        }];
        return ticket;
    }
}

// state: for each slot whether it runs, the number of its last finished run, and its milliseconds.
int threert_neural_state(void *network, double *state) {
    ThreertNetwork *n = (__bridge ThreertNetwork *)network;
    for (int i = 0; i < SLOTS; i++) {
        state[i * 3] = atomic_load(&n->busy[i]); state[i * 3 + 1] = atomic_load(&n->order[i]); state[i * 3 + 2] = atomic_load(&n->took[i]);
    }
    return atomic_load(&n->failed);
}
char *threert_neural_wrong(void *network) { return copied(((__bridge ThreertNetwork *)network).wrong); }
void threert_neural_close(void *network) {
    // A run under way holds the network until it is over.
    CFRelease(network);
}
