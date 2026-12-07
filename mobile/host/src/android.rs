//! Android: the JNI entry points `dev.threert.Shell` calls, and the core's own loop on the main
//! thread: wake-ups and timers through the main ALooper (an eventfd and a timerfd), vsync through
//! AChoreographer, logs to logcat, the app's files read from the APK through AAssetManager. Only
//! what needs Java (the soft keyboard, haptics, opening a URL) calls back into the activity.

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::ptr::null_mut;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicPtr, Ordering};

use jni_sys::{JNIEnv, jboolean, jclass, jfloat, jint, jlong, jmethodID, jobject, jstring};
use ndk_sys as ndk;

use crate::Callbacks;

static EVENT_FD: AtomicI32 = AtomicI32::new(-1);
static TIMER_FD: AtomicI32 = AtomicI32::new(-1);
static FRAMES_ON: AtomicBool = AtomicBool::new(false);
static FRAME_POSTED: AtomicBool = AtomicBool::new(false);
static ASSETS: AtomicPtr<ndk::AAssetManager> = AtomicPtr::new(null_mut());
static WINDOW: AtomicPtr<ndk::ANativeWindow> = AtomicPtr::new(null_mut());

struct Java {
    env: *mut JNIEnv,
    shell: jobject,
    keyboard: jmethodID,
    open_url: jmethodID,
    haptic: jmethodID,
}
thread_local! {
    static JAVA: std::cell::RefCell<Option<Java>> = const { std::cell::RefCell::new(None) };
}

unsafe fn jstr(env: *mut JNIEnv, s: jstring) -> String {
    if s.is_null() {
        return String::new();
    }
    unsafe {
        let f = (**env).GetStringUTFChars.unwrap();
        let p = f(env, s, null_mut());
        let out = CStr::from_ptr(p).to_string_lossy().into_owned();
        (**env).ReleaseStringUTFChars.unwrap()(env, s, p);
        out
    }
}

// ------------------------------------------------------------------------------- the app's files

/// `asset:<path>` from the APK (AAssetManager), anything else from the file system.
pub fn read(path: &str) -> std::io::Result<Vec<u8>> {
    let Some(rel) = path.strip_prefix("asset:") else { return std::fs::read(path) };
    let am = ASSETS.load(Ordering::Acquire);
    if am.is_null() {
        return Err(std::io::Error::other("no asset manager"));
    }
    let name = CString::new(rel.trim_start_matches('/')).map_err(std::io::Error::other)?;
    unsafe {
        let a = ndk::AAssetManager_open(am, name.as_ptr(), ndk::AASSET_MODE_BUFFER as c_int);
        if a.is_null() {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, rel.to_string()));
        }
        let len = ndk::AAsset_getLength64(a) as usize;
        let buf = ndk::AAsset_getBuffer(a) as *const u8;
        let out = if buf.is_null() {
            let mut v = vec![0u8; len];
            let n = ndk::AAsset_read(a, v.as_mut_ptr().cast(), len);
            v.truncate(n.max(0) as usize);
            v
        } else {
            std::slice::from_raw_parts(buf, len).to_vec()
        };
        ndk::AAsset_close(a);
        Ok(out)
    }
}

// ------------------------------------------------------------------------------- the loop

unsafe extern "C" fn on_event(fd: c_int, _events: c_int, _data: *mut c_void) -> c_int {
    let mut v = 0u64;
    unsafe { libc::read(fd, (&mut v as *mut u64).cast(), 8) };
    crate::threert_wake();
    1
}

unsafe extern "C" fn on_frame(frame_time_nanos: i64, _data: *mut c_void) {
    FRAME_POSTED.store(false, Ordering::Relaxed);
    if !FRAMES_ON.load(Ordering::Relaxed) {
        return;
    }
    crate::threert_frame(frame_time_nanos as f64 / 1e6);
    post_frame();
}

fn post_frame() {
    if FRAMES_ON.load(Ordering::Relaxed) && !FRAME_POSTED.swap(true, Ordering::Relaxed) {
        unsafe {
            let ch = ndk::AChoreographer_getInstance();
            ndk::AChoreographer_postFrameCallback64(ch, Some(on_frame), null_mut());
        }
    }
}

unsafe extern "C" fn cb_wake(_: *mut c_void) {
    let fd = EVENT_FD.load(Ordering::Relaxed);
    if fd >= 0 {
        let one = 1u64;
        unsafe { libc::write(fd, (&one as *const u64).cast(), 8) };
    }
}
unsafe extern "C" fn cb_schedule(_: *mut c_void, ms: f64) {
    let fd = TIMER_FD.load(Ordering::Relaxed);
    if fd < 0 {
        return;
    }
    let mut spec: libc::itimerspec = unsafe { std::mem::zeroed() };
    if ms >= 0.0 {
        // a zero value disarms: the earliest is 1 ns
        let ns = ((ms * 1e6) as i64).max(1);
        spec.it_value.tv_sec = ns / 1_000_000_000;
        spec.it_value.tv_nsec = ns % 1_000_000_000;
    }
    unsafe { libc::timerfd_settime(fd, 0, &spec, null_mut()) };
}
unsafe extern "C" fn cb_frames(_: *mut c_void, on: bool) {
    FRAMES_ON.store(on, Ordering::Relaxed);
    if on {
        post_frame();
    }
}
unsafe extern "C" fn cb_log(_: *mut c_void, level: i32, msg: *const c_char) {
    let prio = match level {
        0 => ndk::android_LogPriority::ANDROID_LOG_DEBUG,
        1 => ndk::android_LogPriority::ANDROID_LOG_INFO,
        2 => ndk::android_LogPriority::ANDROID_LOG_WARN,
        _ => ndk::android_LogPriority::ANDROID_LOG_ERROR,
    };
    // the benchmark harness reads its marks under the tag "bench"
    let bench = !msg.is_null() && unsafe { CStr::from_ptr(msg) }.to_bytes().starts_with(b"[bench]");
    let tag = if bench { c"bench" } else { c"ThreeRT" };
    unsafe { ndk::__android_log_write(prio.0 as c_int, tag.as_ptr(), msg) };
}
fn call_java(f: impl FnOnce(&Java)) {
    JAVA.with(|j| {
        if let Some(j) = j.borrow().as_ref() {
            f(j);
        }
    });
}
unsafe extern "C" fn cb_keyboard(_: *mut c_void, kind: i32) {
    call_java(|j| unsafe { (**j.env).CallVoidMethod.unwrap()(j.env, j.shell, j.keyboard, kind as jint) });
}
unsafe extern "C" fn cb_haptic(_: *mut c_void, kind: i32) {
    call_java(|j| unsafe { (**j.env).CallVoidMethod.unwrap()(j.env, j.shell, j.haptic, kind as jint) });
}
unsafe extern "C" fn cb_open_url(_: *mut c_void, url: *const c_char) {
    call_java(|j| unsafe {
        let s = (**j.env).NewStringUTF.unwrap()(j.env, url);
        (**j.env).CallVoidMethod.unwrap()(j.env, j.shell, j.open_url, s);
        (**j.env).DeleteLocalRef.unwrap()(j.env, s);
    });
}

// ------------------------------------------------------------------------------- JNI

/// # Safety
/// Called by the JVM on the main thread.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_threert_Shell_nativeStart(env: *mut JNIEnv, _: jclass, shell: jobject, assets: jobject, config: jstring) -> jboolean {
    unsafe {
        let e = &**env;
        let shell = e.NewGlobalRef.unwrap()(env, shell);
        let assets_ref = e.NewGlobalRef.unwrap()(env, assets);
        ASSETS.store(ndk::AAssetManager_fromJava(env.cast(), assets_ref.cast()), Ordering::Release);
        let cls = e.GetObjectClass.unwrap()(env, shell);
        let m = |name: &CStr, sig: &CStr| e.GetMethodID.unwrap()(env, cls, name.as_ptr(), sig.as_ptr());
        let java = Java { env, shell, keyboard: m(c"keyboard", c"(I)V"), open_url: m(c"openUrl", c"(Ljava/lang/String;)V"), haptic: m(c"haptic", c"(I)V") };
        JAVA.with(|j| *j.borrow_mut() = Some(java));

        // the main looper: posted work and timers wake it
        let looper = ndk::ALooper_forThread();
        let efd = libc::eventfd(0, libc::EFD_NONBLOCK | libc::EFD_CLOEXEC);
        let tfd = libc::timerfd_create(libc::CLOCK_MONOTONIC, libc::TFD_NONBLOCK | libc::TFD_CLOEXEC);
        EVENT_FD.store(efd, Ordering::Relaxed);
        TIMER_FD.store(tfd, Ordering::Relaxed);
        for fd in [efd, tfd] {
            ndk::ALooper_addFd(looper, fd, ndk::ALOOPER_POLL_CALLBACK, ndk::ALOOPER_EVENT_INPUT as c_int, Some(on_event), null_mut());
        }

        let config = jstr(env, config);
        // JavaScriptCore's process settings, before the first context (android/jsc/README.md):
        // its GC signals threads with SIGUSR1, which ART's signal catcher owns, so it takes a free
        // real-time signal instead; and its default locale comes from LANG.
        let lang = serde_json::from_str::<serde_json::Value>(&config).ok().and_then(|v| v.get("lang").and_then(|l| l.as_str()).map(String::from));
        std::env::set_var("JSC_SIGNAL_FOR_GC", (libc::SIGRTMIN() + 4).to_string());
        if let Some(lang) = lang.filter(|l| !l.is_empty()) {
            std::env::set_var("LANG", lang);
        }
        let c = CString::new(config).unwrap_or_default();
        let cbs = Callbacks {
            ctx: null_mut(),
            wake: Some(cb_wake),
            schedule: Some(cb_schedule),
            frames: Some(cb_frames),
            keyboard: Some(cb_keyboard),
            log: Some(cb_log),
            open_url: Some(cb_open_url),
            haptic: Some(cb_haptic),
        };
        crate::threert_start(c.as_ptr(), &cbs) as jboolean
    }
}

/// # Safety
/// Called by the JVM on the main thread with the SurfaceView's surface.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_threert_Shell_nativeSurface(env: *mut JNIEnv, _: jclass, surface: jobject, width: jint, height: jint, density: jfloat, top: jfloat, right: jfloat, bottom: jfloat, left: jfloat) {
    unsafe {
        let w = ndk::ANativeWindow_fromSurface(env.cast(), surface.cast());
        let old = WINDOW.swap(w, Ordering::AcqRel);
        let safe = [top as f64, right as f64, bottom as f64, left as f64];
        crate::threert_surface(w.cast(), width as u32, height as u32, density as f64, safe.as_ptr());
        if !old.is_null() {
            ndk::ANativeWindow_release(old);
        }
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_Shell_nativeSurfaceLost(_: *mut JNIEnv, _: jclass) {
    crate::threert_surface_lost();
    let old = WINDOW.swap(null_mut(), Ordering::AcqRel);
    if !old.is_null() {
        unsafe { ndk::ANativeWindow_release(old) };
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_Shell_nativePointer(_: *mut JNIEnv, _: jclass, kind: jint, id: jlong, x: jfloat, y: jfloat, pressure: jfloat, kind_of: jint, button: jint, buttons: jint) {
    crate::threert_pointer(kind, id, x as f64, y as f64, pressure as f64, kind_of, button, buttons);
}

/// # Safety
/// Called by the JVM on the main thread.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_threert_Shell_nativeText(env: *mut JNIEnv, _: jclass, kind: jint, text: jstring) {
    let s = CString::new(unsafe { jstr(env, text) }).unwrap_or_default();
    unsafe { crate::threert_text(kind, s.as_ptr()) };
}

/// # Safety
/// Called by the JVM on the main thread.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_threert_Shell_nativeKey(env: *mut JNIEnv, _: jclass, down: jboolean, key: jstring, mods: jint, repeat: jboolean) {
    let k = CString::new(unsafe { jstr(env, key) }).unwrap_or_default();
    unsafe { crate::threert_key(down != 0, k.as_ptr(), c"".as_ptr(), mods as u32, repeat != 0) };
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_Shell_nativeLifecycle(_: *mut JNIEnv, _: jclass, state: jint) {
    crate::threert_lifecycle(state);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_Shell_nativeKeyboard(_: *mut JNIEnv, _: jclass, height: jfloat) {
    crate::threert_keyboard(height as f64);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_Shell_nativeMemoryWarning(_: *mut JNIEnv, _: jclass) {
    crate::threert_memory_warning();
}

/// # Safety
/// Called by the JVM on the main thread.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_threert_Shell_nativeOpen(env: *mut JNIEnv, _: jclass, url: jstring) {
    let u = CString::new(unsafe { jstr(env, url) }).unwrap_or_default();
    unsafe { crate::threert_open(u.as_ptr()) };
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_Shell_nativeReload(_: *mut JNIEnv, _: jclass) {
    crate::threert_reload();
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_Shell_nativeIsDev(_: *mut JNIEnv, _: jclass) -> jboolean {
    crate::threert_is_dev() as jboolean
}
