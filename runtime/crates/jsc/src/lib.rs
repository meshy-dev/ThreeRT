//! JavaScript engine bindings for the desktop runtime.
//!
//! By default this re-exports PocketJS's JavaScriptCore guest (`pocket-guest-jsc`), which ships
//! with macOS/iOS at zero disk cost with full Apple ARM64 JIT tiers.
//! With `--features v8` it exposes the same handle/context API over V8 (`v8` crate) for Windows
//! and Linux A/B validation and deployment.
//! With `--features tsn` the same API runs a page that was compiled to machine code before (see `tsn_backend.rs`).
#[cfg(all(feature = "jsc", not(any(feature = "v8", feature = "tsn"))))]
pub use pocket_guest_jsc::jsc::*;

#[cfg(feature = "v8")]
mod v8_backend;
#[cfg(feature = "v8")]
pub use v8_backend::*;
#[cfg(feature = "v8")]
pub use v8;

#[cfg(feature = "tsn")]
mod tsn_backend;
#[cfg(feature = "tsn")]
pub use tsn_backend::*;

#[cfg(not(any(feature = "jsc", feature = "v8", feature = "tsn")))]
compile_error!("threert-jsc requires the `jsc`, `v8` or `tsn` feature");
#[cfg(all(feature = "v8", feature = "tsn"))]
compile_error!("threert-jsc has one engine: `v8` or `tsn`");

// (A page that was compiled before runs no other scripts, so it has no workers.)
#[cfg(not(feature = "tsn"))]
mod thread;
#[cfg(not(feature = "tsn"))]
pub use thread::{Rest, Stop, Waker, Watch};

/// An ArrayBuffer that takes `bytes` over (freed by the engine's collector): no copy.
#[cfg(all(feature = "jsc", not(any(feature = "v8", feature = "tsn"))))]
pub fn array_buffer(c: Ctx, bytes: Vec<u8>) -> Value {
    use std::ffi::c_void;
    unsafe extern "C" fn free(bytes: *mut c_void, len: *mut c_void) {
        unsafe { drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(bytes.cast::<u8>(), len as usize))) }
    }
    if bytes.is_empty() {
        return c.typed_array(TypedArrayType::Uint8, 0, &[]).get(c, "buffer");
    }
    let len = bytes.len();
    let p = Box::into_raw(bytes.into_boxed_slice()).cast::<u8>();
    let o = unsafe { JSObjectMakeArrayBufferWithBytesNoCopy(c.0, p.cast(), len, Some(free), len as *mut c_void, std::ptr::null_mut()) };
    if o.is_null() {
        unsafe { free(p.cast(), len as *mut c_void) };
        return c.undefined();
    }
    Value(o)
}

/// Runs a script. If it throws, this gives the value, for which `Ctx::eval` gives a text.
#[cfg(all(feature = "jsc", not(any(feature = "v8", feature = "tsn"))))]
pub fn run(c: Ctx, script: &str, url: &str) -> Result<Value, Value> {
    // (Text may have zeros in it.)
    let [script, url] = [script, url].map(|text| {
        let text = text.encode_utf16().collect::<Vec<_>>();
        unsafe { JSStringCreateWithCharacters(text.as_ptr(), text.len()) }
    });
    let mut thrown = std::ptr::null();
    let value = unsafe { JSEvaluateScript(c.0, script, std::ptr::null_mut(), url, 1, &mut thrown) };
    for text in [script, url] {
        unsafe { JSStringRelease(text) };
    }
    if thrown.is_null() { Ok(Value(value)) } else { Err(Value(thrown)) }
}

#[cfg(feature = "v8")]
pub fn run(c: Ctx, script: &str, url: &str) -> Result<Value, Value> {
    c.run(script, url)
}

#[cfg(any(feature = "v8", feature = "tsn"))]
pub fn array_buffer(c: Ctx, bytes: Vec<u8>) -> Value {
    c.array_buffer(bytes)
}

/// Settings of JavaScriptCore for a page that runs for hours, as (option, value).
///
/// A function leaves its optimized code when it meets something new, say a branch it had never taken. Each time the engine
/// doubles the calls it then waits before it optimizes again, up to 2^21 times. A large function that runs per object of a
/// scene meets something new every few seconds, so after a minute it stays in the slowest compiled code for good.
///
/// The first setting ends the doubling at 2^3 (or 2^2 on devices with at most two performance cores). The engine has a
/// setting for that limit, but overwrites it from this threshold as the largest power keeping `threshold << power` within
/// 31 bits. Trade-off: if a single very long loop (e.g. 120M iterations) takes an OSR exit mid-loop, raising this threshold
/// makes that invocation unlikely to re-enter the optimized tier before the loop finishes. The second setting lets a
/// function reach FTL after a quarter of the default calls. Both cost compile time, which other cores spend.
#[cfg(all(feature = "jsc", not(any(feature = "v8", feature = "tsn"))))]
const LONG_RUNS: [(&str, &str); 2] = [
    ("JSC_thresholdForOptimizeAfterLongWarmUp", "134217728"),
    ("JSC_thresholdForFTLOptimizeAfterWarmUp", "16000"),
];

/// Tunes JavaScriptCore for long runs. Call it first in `main`: the engine reads its settings once, before the first
/// context, and no other thread may read the environment meanwhile. A setting already in the environment stays.
pub fn tune_for_long_runs() {
    #[cfg(all(feature = "jsc", not(any(feature = "v8", feature = "tsn"))))]
    for (name, value) in LONG_RUNS {
        if std::env::var_os(name).is_some() {
            continue;
        }
        // SAFETY: the caller promises that this is the only thread.
        #[cfg(not(windows))]
        unsafe {
            std::env::set_var(name, value)
        };
        // The engine reads the copy of the C runtime, which `set_var` leaves as it was.
        #[cfg(windows)]
        {
            use std::ffi::{CString, c_char, c_int};
            unsafe extern "C" {
                fn _putenv_s(name: *const c_char, value: *const c_char) -> c_int;
            }
            let (name, value) = (CString::new(name).unwrap(), CString::new(value).unwrap());
            // SAFETY: two C strings, and the caller promises that this is the only thread.
            unsafe { _putenv_s(name.as_ptr(), value.as_ptr()) };
        }
    }
}

/// Has JavaScriptCore on Windows let the heap of a page grow to twice what the page keeps before it collects all of it, as
/// it does on a computer with less memory. With 16 GB or more its own rule is close to four times, and most of that is
/// garbage. A value in the environment stays. The engine reads its options once, so call this before the first context.
pub fn limit_heap() {
    #[cfg(all(windows, feature = "jsc", not(feature = "v8")))]
    {
        use std::ffi::{c_char, c_int};
        unsafe extern "C" {
            fn _putenv_s(name: *const c_char, value: *const c_char) -> c_int;
        }
        if std::env::var_os("JSC_aggressiveHeapThresholdInMB").is_none() {
            // The engine asks the C runtime, whose copy of the environment `set_var` does not reach. So many megabytes no
            // computer has.
            // SAFETY: two C strings. The runtime locks its environment.
            unsafe { _putenv_s(c"JSC_aggressiveHeapThresholdInMB".as_ptr(), c"1073741824".as_ptr()) };
        }
    }
}

/// Lets the engine do what it has put off: tell the page which objects are gone (`FinalizationRegistry`, which is how GPU
/// resources, canvases, images and sounds are given back) and free what a collection found dead. Call it in every turn of
/// the host's loop, outside of any script. It does not wait. JavaScriptCore does this work from the WebKit run loop of its
/// thread. On Apple's systems the loop of the app turns that one, and on Windows and Android nobody else does.
pub fn chores(c: Ctx) {
    #[cfg(feature = "v8")]
    c.pump_platform();
    #[cfg(not(feature = "v8"))]
    let _ = c;
    #[cfg(all(target_os = "android", feature = "jsc", not(any(feature = "v8", feature = "tsn"))))]
    {
        unsafe extern "C" {
            // android/tools/jsc/run_loop.c
            fn ThreeRTCycleRunLoop();
        }
        // SAFETY: runs the due timers of this thread's own loop.
        unsafe { ThreeRTCycleRunLoop() };
    }
    #[cfg(all(windows, feature = "jsc", not(any(feature = "v8", feature = "tsn"))))]
    {
        use std::ffi::{c_int, c_uint, c_void};
        #[link(name = "user32")]
        unsafe extern "system" {
            fn GetQueueStatus(flags: c_uint) -> u32;
            fn PostQuitMessage(code: c_int);
            fn PeekMessageW(message: *mut c_void, window: *mut c_void, first: c_uint, last: c_uint, remove: c_uint) -> c_int;
        }
        unsafe extern "C" {
            // `WTF::RunLoop::cycle`, which tools/windows-jsc.ts puts into the import library.
            #[link_name = "?cycle@RunLoop@WTF@@SA?AW4CycleResult@12@I@Z"]
            fn cycle(mode: c_uint) -> c_uint;
        }
        // Keys, mouse, raw input, touch and pen: `QS_INPUT`.
        const INPUT: c_uint = 0x1c07;
        // The engine posts itself what is due and then hands out messages until there are none, those for the windows of this
        // thread too. A window that is in the middle of an event puts a repaint back, so that would never end. The request to
        // quit comes after what was posted and before repaints and timers, and it ends the call. Input stays for the loop of
        // the app: a press on a title bar would keep the page in here for as long as somebody moves the window.
        // To the system the request still waits after that, and a loop that waits for messages would never rest. A look at
        // what was posted settles it. (A look at everything would lose a repaint that somebody asked for.)
        const POSTED: c_uint = 0x8 << 16;
        let mut message = [0u64; 6]; // `MSG`
        // SAFETY: runs what is due on this thread's own loop. The look takes nothing out and has room for a message.
        unsafe {
            if GetQueueStatus(INPUT) >> 16 == 0 {
                PostQuitMessage(0);
                cycle(0);
                PeekMessageW(message.as_mut_ptr().cast(), std::ptr::null_mut(), 0, 0, POSTED);
            }
        }
    }
}

/// Has what the page dropped collected. On Windows it is gone when this returns: JavaScriptCore frees large arrays from a
/// timer of its run loop, which waits for [`chores`]. Elsewhere the engine is told to do it soon.
pub fn collect(c: Ctx) {
    #[cfg(all(windows, feature = "jsc", not(any(feature = "v8", feature = "tsn"))))]
    {
        unsafe extern "C" {
            fn JSSynchronousGarbageCollectForDebugging(c: JSContextRef);
        }
        // SAFETY: a live context on its own thread. The function takes the engine's lock itself.
        unsafe { JSSynchronousGarbageCollectForDebugging(c.0) };
    }
    #[cfg(not(all(windows, feature = "jsc", not(any(feature = "v8", feature = "tsn")))))]
    c.gc();
}

#[cfg(all(test, feature = "jsc", not(any(feature = "v8", feature = "tsn"))))]
mod tests {
    use super::*;

    #[test]
    fn long_run_threshold_caps_reoptimization_doubling_at_eight() {
        let threshold: u64 = LONG_RUNS[0].1.parse().unwrap();
        assert!(threshold << 3 <= i32::MAX as u64);
        assert!(threshold << 4 > i32::MAX as u64);
    }

    #[test]
    fn tune_for_long_runs_respects_existing_environment_overrides() {
        let (first, second) = (LONG_RUNS[0].0, LONG_RUNS[1].0);
        let saved = (std::env::var_os(first), std::env::var_os(second));
        // SAFETY: only this test mutates these JSC_* variables in this test binary.
        unsafe {
            std::env::set_var(first, "999");
            std::env::remove_var(second);
        }
        tune_for_long_runs();
        assert_eq!(std::env::var(first).as_deref(), Ok("999"));
        assert_eq!(std::env::var(second).as_deref(), Ok(LONG_RUNS[1].1));
        unsafe {
            match saved.0 {
                Some(v) => std::env::set_var(first, v),
                None => std::env::remove_var(first),
            }
            match saved.1 {
                Some(v) => std::env::set_var(second, v),
                None => std::env::remove_var(second),
            }
        }
    }
}
