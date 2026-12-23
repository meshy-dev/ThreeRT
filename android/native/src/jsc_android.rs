//! The Android VM requires the group API for safe destruction and cancellable
//! classic workers. Link these symbols explicitly to reject incomplete builds.
use jsc::{JSContextRef, JSGlobalContextRef};
use std::ffi::c_void;

type Group = *mut c_void;
type Terminate = unsafe extern "C" fn(JSContextRef, *mut c_void) -> bool;
unsafe extern "C" {
    fn JSContextGetGroup(c: JSContextRef) -> Group;
    fn JSContextGroupRetain(group: Group) -> Group;
    fn JSContextGroupRelease(group: Group);
    fn JSContextGroupSetExecutionTimeLimit(
        group: Group,
        seconds: f64,
        callback: Terminate,
        data: *mut c_void,
    );
    fn JSContextGroupClearExecutionTimeLimit(group: Group);

    // Resolved by --wrap=JSGlobalContextRelease, including for PocketJS's
    // Context::drop, so plain pages, the launcher and workers use one policy.
    fn __real_JSGlobalContextRelease(ctx: JSGlobalContextRef);
}

#[unsafe(no_mangle)]
unsafe extern "C" fn __wrap_JSGlobalContextRelease(ctx: JSGlobalContextRef) {
    // Oven's JSGlobalContextRelease can destroy the last VM without holding
    // its API lock. JSContextGroupRelease acquires that lock. Retain the group
    // across the ordinary context release, then drop the final reference under
    // the lock. This doesn't keep the old global object or VM alive across pages.
    // SAFETY: ctx is an owned global context, released exactly once here.
    unsafe {
        let group = JSContextGroupRetain(JSContextGetGroup(ctx));
        __real_JSGlobalContextRelease(ctx);
        JSContextGroupRelease(group);
    }
}

/// What a new page or worker needs before its first script.
pub fn prepare(c: jsc::Ctx) -> Result<(), String> {
    c.eval(include_str!("hypot.js"), "hypot.js").map(drop)
}

pub mod watchdog {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    unsafe extern "C" fn check(c: JSContextRef, data: *mut c_void) -> bool {
        // SAFETY: the owner retains the Arc until JS execution has ended.
        if unsafe { (*data.cast::<AtomicBool>()).load(Ordering::Acquire) } {
            return true;
        }
        unsafe { JSContextGroupSetExecutionTimeLimit(JSContextGetGroup(c), 0.25, check, data) };
        false
    }

    pub struct Guard {
        group: Group,
        _stop: Arc<AtomicBool>,
    }
    impl Guard {
        pub fn install(c: jsc::Ctx, stop: Arc<AtomicBool>) -> Self {
            // SAFETY: this context is private to the worker thread. Drop the
            // guard before releasing the context and its associated group.
            let group = unsafe { JSContextGetGroup(c.0) };
            unsafe {
                JSContextGroupSetExecutionTimeLimit(group, 0.25, check, Arc::as_ptr(&stop).cast_mut().cast())
            };
            Self { group, _stop: stop }
        }
    }
    impl Drop for Guard {
        fn drop(&mut self) {
            unsafe { JSContextGroupClearExecutionTimeLimit(self.group) };
        }
    }
}
