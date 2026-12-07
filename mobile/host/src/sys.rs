//! `__native.sys`: the page's clock, frames, timers, log, storage, the app's files, and the
//! phone's own services (keyboard, haptics, opening URLs).

use std::ffi::CString;
use std::path::{Path, PathBuf};

use jsc::{Ctx, Value};

use crate::{Config, callbacks, log, set_wake_at, want_frame};

fn arg(a: &[Value], i: usize, c: Ctx) -> Value {
    a.get(i).copied().unwrap_or(c.undefined())
}
fn text(c: Ctx, a: &[Value], i: usize) -> String {
    a.get(i).map(|v| v.to_string(c)).unwrap_or_default()
}

/// A bundle-relative path with no way out of the bundle.
fn inside(root: &Path, rel: &str) -> Option<PathBuf> {
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() || rel.split(['/', '\\']).any(|p| p == "..") {
        return None;
    }
    Some(root.join(rel))
}

fn storage_path(data: &Path, key: &str) -> PathBuf {
    // one small JSON file per storage area (localStorage of an origin)
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for b in key.bytes() {
        h = (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3);
    }
    data.join("storage").join(format!("{h:016x}.json"))
}

pub fn install(c: Ctx, sys: Value, cfg: &Config, local: bool) {
    let def = |name: &str, f: Value| sys.set(c, name, f);
    def("now", c.function(|c, _, _| Ok(c.num(rt::page_now()))));
    def("wakeAt", c.function(|c, _, a| {
        set_wake_at(arg(a, 0, c).to_num(c));
        Ok(c.undefined())
    }));
    def("requestFrame", c.function(|c, _, _| {
        want_frame();
        Ok(c.undefined())
    }));
    def("log", c.function(|c, _, a| {
        let level = match text(c, a, 0).as_str() {
            "error" => 3,
            "warn" => 2,
            "debug" => 0,
            _ => 1,
        };
        log(level, &text(c, a, 1));
        Ok(c.undefined())
    }));
    def("navigate", c.function(|c, _, a| {
        rt::request(rt::AppRequest::Navigate(text(c, a, 0)));
        Ok(c.undefined())
    }));
    def("shell", c.function(|c, _, _| Ok(c.undefined())));
    def("closeWindow", c.function(|c, _, _| Ok(c.undefined())));
    def("shot", c.function(|c, _, _| Ok(c.undefined())));
    def("exit", c.function(|c, _, _| Ok(c.undefined())));
    def("randomBytes", c.function(|c, _, a| {
        let v = arg(a, 0, c);
        if let Some(b) = v.bytes(c) {
            fill_random(b);
        }
        Ok(v)
    }));
    let lang = if cfg.lang.is_empty() { "en-US".to_string() } else { cfg.lang.clone() };
    def("locale", c.function(move |c, _, _| Ok(c.str(&lang))));

    let data = cfg.data.clone();
    def("storageGet", c.function(move |c, _, a| {
        let p = storage_path(&data, &text(c, a, 0));
        Ok(std::fs::read_to_string(p).map(|s| c.str(&s)).unwrap_or(c.null()))
    }));
    let data = cfg.data.clone();
    def("storageSet", c.function(move |c, _, a| {
        let p = storage_path(&data, &text(c, a, 0));
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let tmp = p.with_extension("tmp");
        if std::fs::write(&tmp, text(c, a, 1)).is_ok() {
            let _ = std::fs::rename(&tmp, &p);
        }
        Ok(c.undefined())
    }));

    // the app's files: a text resource (sync), any file (async, for fetch of the page's origin)
    let bundle = cfg.bundle.clone();
    def("resource", c.function(move |c, _, a| {
        let Some(p) = inside(&bundle, &text(c, a, 0)) else { return Ok(c.null()) };
        Ok(crate::files::read_to_string(&p).map(|s| c.str(&s)).unwrap_or(c.null()))
    }));
    if local {
        let bundle = cfg.bundle.clone();
        def("readFile", c.function(move |c, _, a| {
            let cb = arg(a, 1, c);
            if !cb.is_function(c) {
                return Err("readFile(path, callback)".into());
            }
            let keep = jsc::Persistent::new(c, cb);
            let path = inside(&bundle, &text(c, a, 0));
            rt::spawn(
                move || path.and_then(|p| crate::files::read(&p).ok()),
                move |c, bytes: Option<Vec<u8>>| {
                    let v = match bytes {
                        Some(b) => c.array_buffer(b),
                        None => c.null(),
                    };
                    if let Err(e) = c.call(keep.get(), None, &[v]) {
                        rt::report("readFile callback", &e);
                    }
                },
            );
            Ok(c.undefined())
        }));
    }

    // the phone
    def("keyboard", c.function(|c, _, a| {
        let kind = match text(c, a, 0).as_str() {
            "" | "hide" | "none" => -1,
            "number" | "numeric" | "decimal" => 1,
            "url" => 2,
            "email" => 3,
            "search" => 4,
            _ => 0,
        };
        if let Some(cb) = callbacks() {
            if let Some(f) = cb.keyboard {
                unsafe { f(cb.ctx, kind) };
            }
        }
        Ok(c.undefined())
    }));
    def("haptic", c.function(|c, _, a| {
        let kind = match text(c, a, 0).as_str() {
            "medium" => 1,
            "heavy" => 2,
            "selection" => 3,
            "success" => 4,
            "warning" => 5,
            "error" => 6,
            _ => 0,
        };
        if let Some(cb) = callbacks() {
            if let Some(f) = cb.haptic {
                unsafe { f(cb.ctx, kind) };
            }
        }
        Ok(c.undefined())
    }));
    def("openURL", c.function(|c, _, a| {
        let url = text(c, a, 0);
        if let (Some(cb), Ok(s)) = (callbacks(), CString::new(url)) {
            if let Some(f) = cb.open_url {
                unsafe { f(cb.ctx, s.as_ptr()) };
            }
        }
        Ok(c.undefined())
    }));
    // the benchmark's marks: `[bench] <name> <ms since process start> <json>`
    def("mark", c.function(|c, _, a| {
        let extra = arg(a, 1, c);
        let json = if extra.is_object(c) { extra.to_json(c).unwrap_or_default() } else { String::new() };
        crate::bench_mark(&text(c, a, 0), &json);
        Ok(c.undefined())
    }));
}

fn fill_random(b: &mut [u8]) {
    #[cfg(any(target_vendor = "apple", target_os = "android"))]
    unsafe {
        libc::arc4random_buf(b.as_mut_ptr().cast(), b.len());
    }
    #[cfg(not(any(target_vendor = "apple", target_os = "android")))]
    {
        let mut x = rt::now_ms().to_bits() | 1;
        for byte in b.iter_mut() {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            *byte = x as u8;
        }
    }
}

/// How long ago the OS started this process, in ms (the benchmark's clock: launch → first frame).
pub fn process_age_ms() -> f64 {
    let now = {
        let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
        unsafe { libc::clock_gettime(libc::CLOCK_REALTIME, &mut ts) };
        ts.tv_sec as f64 * 1000.0 + ts.tv_nsec as f64 / 1e6
    };
    #[cfg(target_vendor = "apple")]
    {
        // kinfo_proc (libc declares it for macOS only): kp_proc.p_starttime, a timeval, is its
        // first field (extern_proc's p_un union)
        let mut buf = [0u64; 128];
        let mut size = std::mem::size_of_val(&buf);
        let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, unsafe { libc::getpid() }];
        let ok = unsafe { libc::sysctl(mib.as_mut_ptr(), 4, buf.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) } == 0;
        if ok && size >= 16 {
            let st: libc::timeval = unsafe { std::ptr::read_unaligned(buf.as_ptr().cast()) };
            return now - (st.tv_sec as f64 * 1000.0 + st.tv_usec as f64 / 1000.0);
        }
        0.0
    }
    #[cfg(target_os = "android")]
    {
        // /proc/self/stat field 22: start time in clock ticks since boot; uptime from CLOCK_BOOTTIME
        let _ = now;
        let stat = std::fs::read_to_string("/proc/self/stat").unwrap_or_default();
        let after = stat.rsplit_once(')').map(|(_, r)| r).unwrap_or("");
        let start_ticks: f64 = after.split_whitespace().nth(19).and_then(|s| s.parse().ok()).unwrap_or(0.0);
        let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as f64;
        let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
        unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut ts) };
        let up = ts.tv_sec as f64 * 1000.0 + ts.tv_nsec as f64 / 1e6;
        up - start_ticks / hz * 1000.0
    }
    #[cfg(not(any(target_vendor = "apple", target_os = "android")))]
    {
        let _ = now;
        0.0
    }
}
