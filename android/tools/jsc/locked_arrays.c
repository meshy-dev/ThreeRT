// Copyright (c) 2026 Meshy LLC
// SPDX-License-Identifier: MIT
//
// Android WebKit e2d48d224 only. JSCallbackObject drops the VM lock before
// entering native code. This revision's JSTypedArray C API does not reacquire
// it, even for calls that may allocate or materialize a backing buffer.
// The exported functions keep the upstream prototypes and call the renamed
// originals under the same recursive API lock used by JSObjectRef.cpp.
// JSSynchronousGarbageCollectForDebugging and JSReportExtraMemoryCost expect
// their caller to hold the lock as well. ThreeRT tidies up after a page has
// loaded and while it runs, see android/JSC.md.
#include <JavaScriptCore/JSTypedArray.h>

// API/APICast.h casts JSContextRef directly to JSC::JSGlobalObject*. Use the
// matching JSLock static overloads, without depending on a private VM layout.
// These symbols resolve within libjsc.so and never enter its public ABI.
extern void lock_context(JSContextRef) __asm__("_ZN3JSC6JSLock4lockEPNS_14JSGlobalObjectE");
extern void unlock_context(JSContextRef) __asm__("_ZN3JSC6JSLock6unlockEPNS_14JSGlobalObjectE");

#define LOCKED(Type, Name, Params, Args)          \
    extern __typeof__(Name) unlocked_##Name;     \
    Type Name Params                             \
    {                                            \
        lock_context(ctx);                       \
        Type result = unlocked_##Name Args;      \
        unlock_context(ctx);                     \
        return result;                           \
    }

LOCKED(JSObjectRef, JSObjectMakeTypedArray,
    (JSContextRef ctx, JSTypedArrayType kind, size_t length, JSValueRef* exception),
    (ctx, kind, length, exception))

LOCKED(JSObjectRef, JSObjectMakeArrayBufferWithBytesNoCopy,
    (JSContextRef ctx, void* bytes, size_t length, JSTypedArrayBytesDeallocator release,
        void* user, JSValueRef* exception),
    (ctx, bytes, length, release, user, exception))

LOCKED(JSTypedArrayType, JSValueGetTypedArrayType,
    (JSContextRef ctx, JSValueRef value, JSValueRef* exception),
    (ctx, value, exception))

#define GETTER(Type, Name) \
    LOCKED(Type, Name, (JSContextRef ctx, JSObjectRef object, JSValueRef* exception), (ctx, object, exception))

GETTER(size_t, JSObjectGetArrayBufferByteLength)
GETTER(void*, JSObjectGetArrayBufferBytesPtr)
GETTER(size_t, JSObjectGetTypedArrayByteLength)
GETTER(size_t, JSObjectGetTypedArrayByteOffset)
GETTER(void*, JSObjectGetTypedArrayBytesPtr)
GETTER(size_t, JSObjectGetTypedArrayLength)

// Declared in JSBasePrivate.h, which the upstream package omits.
extern void JSSynchronousGarbageCollectForDebugging(JSContextRef);
extern void unlocked_JSSynchronousGarbageCollectForDebugging(JSContextRef);
void JSSynchronousGarbageCollectForDebugging(JSContextRef ctx)
{
    lock_context(ctx);
    unlocked_JSSynchronousGarbageCollectForDebugging(ctx);
    unlock_context(ctx);
}

extern void JSReportExtraMemoryCost(JSContextRef, size_t);
extern void unlocked_JSReportExtraMemoryCost(JSContextRef, size_t);
void JSReportExtraMemoryCost(JSContextRef ctx, size_t bytes)
{
    lock_context(ctx);
    unlocked_JSReportExtraMemoryCost(ctx, bytes);
    unlock_context(ctx);
}
