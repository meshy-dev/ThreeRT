//! ThreeRT for iOS and Android: the shell core.
//!
//! The platform apps (`mobile/ios`, `mobile/android`) are thin. Each is one full-screen view whose
//! layer (CAMetalLayer) or surface (ANativeWindow) wgpu draws into, the display's vsync, touches,
//! the system keyboard and the app lifecycle. They call the `threert_*` functions below on their
//! main (UI) thread. This crate runs the page: one JavaScriptCore realm with ThreeRT's runtime
//! (the web platform, Canvas 2D, fetch, WebGPU over wgpu) and the app's bundle, a three.js app.
//!
//! ```text
//! threert_start(config, callbacks)  GPU device on a worker thread; the page evaluates meanwhile
//! threert_surface(layer, w, h, …)   the view has a size: the swapchain, a resize event
//! threert_frame(t)                  vsync: timers, rAF (__rt.frame) into the drawable, present
//! threert_wake()                    posted work and timers between frames
//! threert_pointer / _text / _key    input, in CSS px
//! threert_lifecycle(state)          foreground / background: visibilitychange, frames off
//! threert_open(url)                 a dev server or a deep link: a new page from that URL
//! ```
//!
//! A page is "local" (the app's files, served as `https://app.local/`) or a dev server's
//! (`http://<lan ip>:<port>/`): the dev client loads `app.js` from there and reloads on change.

use std::cell::{Cell, RefCell};
use std::ffi::{CStr, CString, c_char, c_void};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Instant;

use jsc::{Ctx, Value};

mod files;
mod page;
mod surface;
mod sys;
mod ui;
#[cfg(target_os = "android")]
pub mod android;

pub use page::Page;

/// What the platform app does for the core. Every function is optional; `ctx` is passed back.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Callbacks {
    pub ctx: *mut c_void,
    /// any thread: call `threert_wake` on the main thread soon
    pub wake: Option<unsafe extern "C" fn(*mut c_void)>,
    /// main thread: call `threert_wake` after `ms` milliseconds (replaces the previous request; < 0 cancels)
    pub schedule: Option<unsafe extern "C" fn(*mut c_void, f64)>,
    /// main thread: vsync callbacks (`threert_frame`) on or off
    pub frames: Option<unsafe extern "C" fn(*mut c_void, bool)>,
    /// main thread: show the system keyboard (`kind` ≥ 0: 0 text, 1 number, 2 url, 3 email, 4 search) or hide it (-1)
    pub keyboard: Option<unsafe extern "C" fn(*mut c_void, i32)>,
    /// any thread: one log line (0 debug, 1 info, 2 warn, 3 error)
    pub log: Option<unsafe extern "C" fn(*mut c_void, i32, *const c_char)>,
    /// main thread: open a URL outside the app (a browser, another app)
    pub open_url: Option<unsafe extern "C" fn(*mut c_void, *const c_char)>,
    /// main thread: haptic feedback (0 light, 1 medium, 2 heavy, 3 selection, 4 success, 5 warning, 6 error)
    pub haptic: Option<unsafe extern "C" fn(*mut c_void, i32)>,
}
// SAFETY: the app promises its callbacks follow the thread notes above.
unsafe impl Send for Callbacks {}
unsafe impl Sync for Callbacks {}

static CALLBACKS: OnceLock<Callbacks> = OnceLock::new();
fn cb() -> Option<&'static Callbacks> {
    CALLBACKS.get()
}

/// How long the process has been running, in ms (the `[bench]` lines' clock). The OS's figure
/// when the platform passes it at start (Android: `Process.getStartElapsedRealtime`), else the
/// kernel's (iOS: the process's start time).
static AGE_BASE: OnceLock<(f64, Instant)> = OnceLock::new();
pub fn process_age_ms() -> f64 {
    match AGE_BASE.get() {
        Some((age, at)) => age + at.elapsed().as_secs_f64() * 1000.0,
        None => sys::process_age_ms(),
    }
}

/// Log through the app (os_log / logcat) and to stderr.
pub fn log(level: i32, msg: &str) {
    if let Some(c) = cb() {
        if let Some(f) = c.log {
            let s = CString::new(msg.replace('\0', " ")).unwrap_or_default();
            unsafe { f(c.ctx, level, s.as_ptr()) };
            return;
        }
    }
    eprintln!("{msg}");
}
macro_rules! say {
    ($($t:tt)*) => { $crate::log(1, &format!($($t)*)) };
}
#[allow(unused_imports)]
pub(crate) use say;

/// The app's settings, from `threert_start`'s JSON.
#[derive(Clone, Debug, Default)]
pub struct Config {
    /// "ios" | "android"
    pub platform: String,
    pub os_version: String,
    /// the user's language (BCP 47)
    pub lang: String,
    /// the app's files (app.js and its assets)
    pub bundle: PathBuf,
    /// ThreeRT's runtime bundle (runtime.js)
    pub runtime: PathBuf,
    /// writable, kept: localStorage and the like
    pub data: PathBuf,
    /// a dev server to load from instead of the bundle (`http://host:port/`)
    pub url: Option<String>,
    pub title: String,
    /// frames per second the page is driven at (vsync-divided): 60 by default, 120 on ProMotion if asked
    pub fps: f64,
    /// `[bench]` lines and the benchmark hooks
    pub bench: bool,
    /// the view's size before it is laid out (the screen's), so the page boots with its viewport
    pub view: View,
}

impl Config {
    fn parse(json: &str) -> Config {
        let v: serde_json::Value = serde_json::from_str(json).unwrap_or_default();
        let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
        Config {
            platform: s("platform"),
            os_version: s("osVersion"),
            lang: s("lang"),
            bundle: PathBuf::from(s("bundle")),
            runtime: PathBuf::from(s("runtime")),
            data: PathBuf::from(s("data")),
            url: v.get("url").and_then(|x| x.as_str()).filter(|u| !u.is_empty()).map(String::from),
            title: s("title"),
            fps: v.get("fps").and_then(|x| x.as_f64()).unwrap_or(60.0).clamp(1.0, 240.0),
            bench: v.get("bench").and_then(|x| x.as_bool()).unwrap_or(false),
            view: View {
                width: v.get("width").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
                height: v.get("height").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
                scale: v.get("scale").and_then(|x| x.as_f64()).unwrap_or(1.0),
                safe: [0.0; 4],
            },
        }
    }
}

/// The view's geometry: device px, the scale, the safe area in CSS px (top, right, bottom, left).
#[derive(Clone, Copy, Debug, Default)]
pub struct View {
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub safe: [f64; 4],
}
impl View {
    pub fn logical(&self) -> (f64, f64) {
        let s = if self.scale > 0.0 { self.scale } else { 1.0 };
        (self.width as f64 / s, self.height as f64 / s)
    }
}

struct Shell {
    config: Config,
    page: Option<Page>,
    surface: Option<surface::Surface>,
    view: View,
    /// app state: 0 active, 1 inactive (visible, not focused), 2 background
    state: i32,
    frames_on: bool,
    last_frame: f64,
    started: Instant,
    first_frame: bool,
    frames: u64,
    gc_at: Option<f64>,
    /// a page to open when the current call returns (navigation from inside JS)
    pending_open: Option<String>,
    /// the page drew with WebGPU last frame (a PocketJS page then keeps its drawable)
    game_drew: bool,
    #[cfg(feature = "ui")]
    ui_input: ui::UiInput,
}

thread_local! {
    static SHELL: RefCell<Option<Shell>> = const { RefCell::new(None) };
    static WAKE_AT: Cell<f64> = const { Cell::new(f64::INFINITY) };
    static WANT_FRAME: Cell<bool> = const { Cell::new(false) };
}

pub(crate) fn set_wake_at(ms: f64) {
    WAKE_AT.with(|w| w.set(if ms.is_nan() { f64::INFINITY } else { ms }));
}
pub(crate) fn want_frame() {
    WANT_FRAME.with(|w| w.set(true));
}
pub(crate) fn callbacks() -> Option<&'static Callbacks> {
    cb()
}

fn with_shell<R>(f: impl FnOnce(&mut Shell) -> R) -> Option<R> {
    SHELL.with(|s| s.borrow_mut().as_mut().map(f))
}

/// `[bench] <name> <ms since process start> <json>`: the line the benchmark harness reads, the
/// same as the WebView baselines print.
pub fn bench_mark(name: &str, extra: &str) {
    let ms = process_age_ms();
    log(1, &format!("[bench] {name} {ms:.1} {}", if extra.is_empty() { "{}" } else { extra }));
}

// ------------------------------------------------------------------------------------- C ABI

unsafe fn cstr<'a>(p: *const c_char) -> &'a str {
    if p.is_null() { "" } else { unsafe { CStr::from_ptr(p) }.to_str().unwrap_or("") }
}

/// Start the core: the GPU device on a worker thread, then the first page (the bundle, or
/// `config.url`). Main thread, once.
///
/// # Safety
/// `config` is a NUL-terminated UTF-8 JSON string; `callbacks` points to a `Callbacks` (copied).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn threert_start(config: *const c_char, callbacks: *const Callbacks) -> bool {
    if !callbacks.is_null() {
        let _ = CALLBACKS.set(unsafe { *callbacks });
    }
    let json = unsafe { cstr(config) };
    if let Some(age) = serde_json::from_str::<serde_json::Value>(json).ok().and_then(|v| v.get("processAgeMs").and_then(|a| a.as_f64())) {
        let _ = AGE_BASE.set((age, Instant::now()));
    }
    let config = Config::parse(json);
    if config.bench {
        bench_mark("native-start", "{}");
    }
    // the drawable's format, known before the surface exists: the page configures its canvas with
    // it (getPreferredCanvasFormat) and renders straight into the drawable, no conversion pass
    webgpu::set_preferred_format(surface::FORMAT);
    webgpu::init_in_background(webgpu::GpuOptions {
        power_preference: wgpu::PowerPreference::HighPerformance,
        memory_hints: wgpu::MemoryHints::MemoryUsage,
        ..Default::default()
    });
    if config.bench {
        std::thread::spawn(|| {
            let ok = webgpu::gpu().is_some();
            bench_mark("gpu-ready", if ok { "{}" } else { r#"{"error":"no device"}"# });
        });
    }
    rt::set_waker(|| {
        if let Some(c) = cb() {
            if let Some(f) = c.wake {
                unsafe { f(c.ctx) };
            }
        }
    });
    let url = config.url.clone();
    let view = config.view;
    SHELL.with(|s| {
        *s.borrow_mut() = Some(Shell {
            config,
            page: None,
            surface: None,
            view,
            state: 0,
            frames_on: false,
            last_frame: 0.0,
            started: Instant::now(),
            first_frame: false,
            frames: 0,
            gc_at: None,
            pending_open: None,
            game_drew: false,
            #[cfg(feature = "ui")]
            ui_input: ui::UiInput::default(),
        })
    });
    open(url.as_deref());
    true
}

/// The view's layer (iOS: a `CAMetalLayer*`) or window (Android: an `ANativeWindow*`) and its size
/// in device px; `safe` = 4 doubles (top, right, bottom, left, CSS px) or null. Called again on a
/// resize or rotation with the same handle; a new handle replaces the surface.
///
/// # Safety
/// `handle` stays valid until `threert_surface_lost` or the next call with another handle.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn threert_surface(handle: *mut c_void, width: u32, height: u32, scale: f64, safe: *const f64) {
    let safe = if safe.is_null() { [0.0; 4] } else { unsafe { [*safe, *safe.add(1), *safe.add(2), *safe.add(3)] } };
    let view = View { width: width.max(1), height: height.max(1), scale: if scale > 0.0 { scale } else { 1.0 }, safe };
    with_shell(|sh| {
        let resized = sh.view.width != view.width || sh.view.height != view.height || sh.view.scale != view.scale || sh.view.safe != view.safe;
        sh.view = view;
        let same = sh.surface.as_ref().is_some_and(|s| s.handle() == handle);
        if !same {
            sh.surface = None;
            match unsafe { surface::Surface::new(handle, view) } {
                Ok(s) => {
                    webgpu::set_preferred_format(s.format());
                    sh.surface = Some(s);
                }
                Err(e) => log(3, &format!("[threert] surface: {e}")),
            }
        } else if resized {
            if let Some(s) = sh.surface.as_mut() {
                s.resize(view);
            }
        }
        if resized {
            if let Some(p) = sh.page.as_mut() {
                p.resized(view);
            }
        }
    });
    WANT_FRAME.with(|w| w.set(true));
    // the first drawable: draw now rather than at the next vsync (the page asked for its first
    // frame while the view was being laid out)
    let first = with_shell(|sh| sh.frames == 0 && sh.page.is_some() && sh.surface.is_some() && sh.state != 2).unwrap_or(false);
    if first {
        pump();
        let ui = with_shell(|sh| sh.page.as_ref().is_some_and(|p| p.has_ui())).unwrap_or(false);
        if ui {
            #[cfg(feature = "ui")]
            render_ui();
        } else {
            WANT_FRAME.with(|w| w.set(false));
            render();
        }
        after_turn();
        return;
    }
    update_schedule();
}

/// The surface went away (Android `surfaceDestroyed`, iOS before the view is torn down).
#[unsafe(no_mangle)]
pub extern "C" fn threert_surface_lost() {
    with_shell(|sh| sh.surface = None);
    update_schedule();
}

/// Vsync: run what is due and draw if the page asked for a frame. `t` = the platform's frame
/// timestamp in ms (unused for pacing beyond the fps divider).
#[unsafe(no_mangle)]
pub extern "C" fn threert_frame(t: f64) {
    pump();
    let draw = with_shell(|sh| {
        let interval = 1000.0 / sh.config.fps;
        // vsync faster than the page's rate (120 Hz display, 60 fps page): skip alternate ticks
        if sh.last_frame > 0.0 && t - sh.last_frame < interval * 0.75 {
            return false;
        }
        sh.last_frame = t;
        sh.state != 2 && sh.surface.is_some() && sh.page.is_some()
    })
    .unwrap_or(false);
    let ui = with_shell(|sh| sh.page.as_ref().is_some_and(|p| p.has_ui())).unwrap_or(false);
    if draw && ui {
        #[cfg(feature = "ui")]
        render_ui();
    } else if draw && WANT_FRAME.with(|w| w.get()) {
        WANT_FRAME.with(|w| w.set(false));
        render();
    }
    after_turn();
}

/// Posted work or a timer is due.
#[unsafe(no_mangle)]
pub extern "C" fn threert_wake() {
    pump();
    after_turn();
}

/// A pointer: `kind` 0 down, 1 move, 2 up, 3 cancel; `kind_of` 0 touch, 1 mouse, 2 pen; CSS px.
#[unsafe(no_mangle)]
pub extern "C" fn threert_pointer(kind: i32, id: i64, x: f64, y: f64, pressure: f64, kind_of: i32, button: i32, buttons: i32) {
    let k = match kind {
        0 => "down",
        1 => "move",
        2 => "up",
        _ => "cancel",
    };
    let t = match kind_of {
        1 => "mouse",
        2 => "pen",
        _ => "touch",
    };
    // a touch that starts on the interface (a HUD button) is the interface's alone
    thread_local!(static UI_OWNED: RefCell<Vec<i64>> = const { RefCell::new(Vec::new()) });
    #[cfg(feature = "ui")]
    if kind == 0 && with_shell(|sh| sh.page.as_mut().and_then(|p| p.ui()).is_some_and(|u| u.hit(x as f32, y as f32))).unwrap_or(false) {
        UI_OWNED.with(|o| o.borrow_mut().push(id));
    }
    let owned = UI_OWNED.with(|o| {
        let mut o = o.borrow_mut();
        let has = o.contains(&id);
        if kind >= 2 {
            o.retain(|i| *i != id);
        }
        has
    });
    if !owned {
        call_rt("pointer", |c| vec![c.str(k), c.num(id as f64), c.num(x), c.num(y), c.num(pressure), c.str(t), c.num(button as f64), c.num(buttons as f64)]);
    }
    #[cfg(feature = "ui")]
    with_shell(|sh| {
        // the first finger down drives the interface
        thread_local!(static PRIMARY: Cell<i64> = const { Cell::new(-1) });
        let primary = PRIMARY.with(|p| {
            if kind == 0 && p.get() < 0 {
                p.set(id);
            }
            let is = p.get() == id || kind_of == 1;
            if kind >= 2 && p.get() == id {
                p.set(-1);
            }
            is
        });
        sh.ui_input.pointer(kind, primary, x, y, kind_of == 1);
    });
    after_turn();
}

/// Text from the system keyboard: `kind` 0 commit, 1 compose (preedit), 2 compose-end, 3 backspace, 4 enter.
///
/// # Safety
/// `text` is NUL-terminated UTF-8 or null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn threert_text(kind: i32, text: *const c_char) {
    let k = match kind {
        0 => "commit",
        1 => "compose",
        2 => "compose-end",
        3 => "backspace",
        _ => "enter",
    };
    let s = unsafe { cstr(text) }.to_string();
    call_rt("text", |c| vec![c.str(k), c.str(&s)]);
    #[cfg(feature = "ui")]
    with_shell(|sh| sh.ui_input.text(kind, &s));
    after_turn();
}

/// A hardware key. `mods`: bit 0 meta, 1 ctrl, 2 alt, 3 shift.
///
/// # Safety
/// `key` and `code` are NUL-terminated UTF-8 or null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn threert_key(down: bool, key: *const c_char, code: *const c_char, mods: u32, repeat: bool) {
    let (k, cd) = unsafe { (cstr(key).to_string(), cstr(code).to_string()) };
    call_rt("key", |c| vec![c.str(if down { "keydown" } else { "keyup" }), c.str(&k), c.str(&cd), c.num(mods as f64), c.bool(repeat)]);
    after_turn();
}

/// The app's state: 0 active, 1 inactive (visible), 2 background (not visible: no frames).
#[unsafe(no_mangle)]
pub extern "C" fn threert_lifecycle(state: i32) {
    let changed = with_shell(|sh| {
        let was = sh.state;
        sh.state = state;
        (was == 2) != (state == 2)
    })
    .unwrap_or(false);
    if changed {
        let visible = state != 2;
        call_rt("windowEvent", |c| vec![c.str("visibility"), c.num(if visible { 1.0 } else { 0.0 })]);
        if visible {
            WANT_FRAME.with(|w| w.set(true));
        }
    }
    if state == 1 || state == 0 {
        call_rt("windowEvent", |c| vec![c.str(if state == 0 { "focus" } else { "blur" })]);
    }
    after_turn();
}

/// The system keyboard now covers `height` CSS px at the bottom of the view (0: hidden).
#[unsafe(no_mangle)]
pub extern "C" fn threert_keyboard(height: f64) {
    call_rt("windowEvent", |c| vec![c.str("keyboard"), c.num(height.max(0.0))]);
    after_turn();
}

/// The OS is short of memory: collect the page's garbage now.
#[unsafe(no_mangle)]
pub extern "C" fn threert_memory_warning() {
    if let Some(c) = rt::ctx() {
        rt::collect_garbage(c);
    }
}

/// Open a page: a dev server's URL (`http://…`), or null / "" for the app's own bundle.
///
/// # Safety
/// `url` is NUL-terminated UTF-8 or null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn threert_open(url: *const c_char) {
    let u = unsafe { cstr(url) }.to_string();
    open(if u.is_empty() { None } else { Some(&u) });
    after_turn();
}

/// The dev menu's Reload: the current page again (a dev server's bundle is fetched again).
#[unsafe(no_mangle)]
pub extern "C" fn threert_reload() {
    let url = with_shell(|sh| sh.page.as_ref().map(|p| p.url.clone())).flatten();
    match url {
        Some(u) if !u.starts_with(page::LOCAL_ORIGIN) => open(Some(&u)),
        _ => open(None),
    }
    after_turn();
}

/// Is the page a dev server's (the dev menu offers Reload and the way back to ThreeRT Go)?
#[unsafe(no_mangle)]
pub extern "C" fn threert_is_dev() -> bool {
    with_shell(|sh| sh.page.as_ref().is_some_and(|p| !p.url.starts_with(page::LOCAL_ORIGIN))).unwrap_or(false)
}

// ------------------------------------------------------------------------------------- the loop

fn call_rt(name: &str, args: impl FnOnce(Ctx) -> Vec<Value>) {
    let Some(c) = rt::ctx() else { return };
    let rtv = c.global().get(c, "__rt");
    if !rtv.is_object(c) {
        return;
    }
    let f = rtv.get(c, name);
    if f.is_function(c) {
        let a = args(c);
        if let Err(e) = c.call(f, Some(rtv), &a) {
            rt::report(&format!("__rt.{name}"), &e);
        }
    }
}

/// Worker results, then timers, then the page's requests (navigation).
fn pump() {
    rt::drain();
    if rt::ctx().is_some() {
        let now = rt::page_now();
        if WAKE_AT.with(|w| w.get()) <= now + 0.5 {
            WAKE_AT.with(|w| w.set(f64::INFINITY));
            call_rt("timers", |c| vec![c.num(now)]);
        }
    }
    apply_requests();
}

fn apply_requests() {
    for r in rt::take_requests() {
        match r {
            rt::AppRequest::Navigate(url) => {
                with_shell(|sh| sh.pending_open = Some(url));
            }
            rt::AppRequest::Redraw => WANT_FRAME.with(|w| w.set(true)),
            rt::AppRequest::CloseWindow | rt::AppRequest::Shell(..) => {}
        }
    }
    if let Some(url) = with_shell(|sh| sh.pending_open.take()).flatten() {
        // a reload of the bundle's own origin is the bundle again; anything else is a dev server
        let local = url.starts_with(page::LOCAL_ORIGIN);
        open(if local { None } else { Some(&url) });
    }
}

/// After every entry: frames on while the page wants them, a timer for its next wake-up.
fn after_turn() {
    apply_requests();
    let gc_due = with_shell(|sh| sh.gc_at.is_some_and(|t| rt::now_ms() >= t)).unwrap_or(false);
    if gc_due {
        with_shell(|sh| sh.gc_at = None);
        threert_memory_warning();
    }
    update_schedule();
}

fn update_schedule() {
    let Some(c) = cb() else { return };
    let (want_frames, visible, ui) = with_shell(|sh| (sh.page.is_some() && sh.surface.is_some(), sh.state != 2, sh.page.as_ref().is_some_and(|p| p.has_ui()))).unwrap_or((false, false, false));
    // a PocketJS interface runs a turn every frame (its animations, gestures, text input)
    let frames = visible && want_frames && (ui || WANT_FRAME.with(|w| w.get()));
    let changed = with_shell(|sh| {
        let ch = sh.frames_on != frames;
        sh.frames_on = frames;
        ch
    })
    .unwrap_or(false);
    if changed {
        if let Some(f) = c.frames {
            unsafe { f(c.ctx, frames) };
        }
    }
    if let Some(f) = c.schedule {
        let wake = WAKE_AT.with(|w| w.get());
        let gc = with_shell(|sh| sh.gc_at).flatten();
        let mut ms = if wake.is_finite() && rt::ctx().is_some() { (wake - rt::page_now()).max(0.0) } else { f64::INFINITY };
        if let Some(g) = gc {
            ms = ms.min((g - rt::now_ms()).max(0.0));
        }
        unsafe { f(c.ctx, if ms.is_finite() { ms } else { -1.0 }) };
    }
}

fn render() {
    let Some(c) = rt::ctx() else { return };
    // nothing would draw (a frame asked for and cancelled): don't take a drawable for it
    if !rt::frame_pending(c) {
        return;
    }
    let ok = with_shell(|sh| {
        let Some(s) = sh.surface.as_mut() else { return None };
        let (lw, lh) = sh.view.logical();
        Some((s.acquire(), lw, lh))
    })
    .flatten();
    let Some((frame, lw, lh)) = ok else { return };
    let frame = match frame {
        Ok(f) => f,
        Err(e) => {
            log(2, &format!("[threert] drawable: {e}"));
            WANT_FRAME.with(|w| w.set(true));
            return;
        }
    };
    let now = rt::page_now();
    let t0 = rt::now_ms();
    webgpu::set_window_target(&frame.texture, lw, lh);
    call_rt("frame", |c| vec![c.num(now)]);
    let t1 = rt::now_ms();
    let fr = webgpu::end_window_frame();
    let t2 = rt::now_ms();
    if with_shell(|sh| sh.config.bench && sh.frames < 3).unwrap_or(false) {
        let g = webgpu::stats();
        bench_mark("frame", &format!(r#"{{"n":{},"js":{:.1},"flush":{:.1},"drew":{},"shaders":{},"shaderMs":{:.1},"pipelines":{},"pipelineMs":{:.1}}}"#, with_shell(|sh| sh.frames).unwrap_or(0), t1 - t0, t2 - t1, fr.drew, g.shaders, g.shader_ns as f64 / 1e6, g.pipelines, g.pipeline_ns as f64 / 1e6));
    }
    if fr.drew {
        frame.present();
        let first = with_shell(|sh| {
            sh.frames += 1;
            let first = !sh.first_frame;
            if first {
                sh.first_frame = true;
                // collect what loading left behind once the app has settled
                sh.gc_at = Some(rt::now_ms() + 3000.0);
            }
            (first, sh.config.bench, sh.started.elapsed().as_secs_f64() * 1000.0)
        });
        if let Some((true, bench, since_start)) = first {
            say!("[threert] first frame {since_start:.0} ms after start");
            if bench {
                bench_mark("native-first-present", "{}");
            }
        }
    } else {
        drop(frame);
    }
    webgpu::poll();
}

/// A PocketJS page's frame: rAF (the page's WebGPU drawing, if any), the interface's turn, the
/// interface drawn over the picture, present. A drawable is taken only when something draws.
#[cfg(feature = "ui")]
fn render_ui() {
    let Some(c) = rt::ctx() else { return };
    let want = WANT_FRAME.with(|w| w.get());
    let game = want && rt::frame_pending(c) || with_shell(|sh| sh.game_drew).unwrap_or(false);
    let mut frame = None;
    if game {
        frame = with_shell(|sh| sh.surface.as_mut().map(|s| s.acquire().ok()).flatten()).flatten();
    }
    let (lw, lh, size) = with_shell(|sh| {
        let (lw, lh) = sh.view.logical();
        (lw, lh, (sh.view.width, sh.view.height))
    })
    .unwrap_or((1.0, 1.0, (1, 1)));
    match &frame {
        Some(f) => webgpu::set_window_target(&f.texture, lw, lh),
        None => webgpu::clear_window_target(),
    }
    let now = rt::page_now();
    if want {
        WANT_FRAME.with(|w| w.set(false));
        call_rt("frame", |c| vec![c.num(now)]);
    }
    // the interface's turn
    let mut page = with_shell(|sh| sh.page.take()).flatten();
    let Some(p) = page.as_mut() else { return };
    let ui = p.ui().expect("a PocketJS page");
    with_shell(|sh| sh.ui_input.apply(ui));
    let turn = ui.advance();
    if let Err(e) = &turn {
        log(3, &format!("[ui] {e}"));
    }
    let drawn = webgpu::end_window_frame();
    with_shell(|sh| sh.game_drew = drawn.drew);
    if frame.is_none() && turn.is_ok() && ui.changed() {
        frame = with_shell(|sh| sh.surface.as_mut().map(|s| s.acquire().ok()).flatten()).flatten();
    }
    if let Some(f) = frame {
        let view = f.texture.create_view(&wgpu::TextureViewDescriptor::default());
        // over the page's picture, or over the backdrop when the page drew nothing this frame
        let clear = (!drawn.drew).then_some(wgpu::Color { r: 0.05, g: 0.066, b: 0.09, a: 1.0 });
        if let Err(e) = ui.present(&view, size, clear) {
            log(3, &format!("[ui] present: {e}"));
        }
        f.present();
        let first = with_shell(|sh| {
            sh.frames += 1;
            let first = !sh.first_frame;
            sh.first_frame = true;
            (first, sh.config.bench, sh.started.elapsed().as_secs_f64() * 1000.0)
        });
        if let Some((true, bench, since)) = first {
            say!("[threert] first frame {since:.0} ms after start (PocketJS)");
            if bench {
                bench_mark("native-first-present", "{}");
            }
        }
    }
    with_shell(|sh| {
        if sh.page.is_none() {
            sh.page = page.take();
        }
    });
    webgpu::poll();
}

/// Replace the page: the bundle (`None`) or a dev server's URL.
fn open(url: Option<&str>) {
    with_shell(|sh| {
        sh.page = None; // tears the old realm down (rt::reset_page)
        sh.first_frame = false;
    });
    WAKE_AT.with(|w| w.set(f64::INFINITY));
    WANT_FRAME.with(|w| w.set(false));
    let Some((config, view)) = with_shell(|sh| (sh.config.clone(), sh.view)) else { return };
    match url {
        None => {
            let page = Page::local(&config, view);
            with_shell(|sh| sh.page = page);
        }
        Some(u) => {
            // a dev server: fetch the bundle on a worker, start the page when it arrives
            let u = u.to_string();
            let cfg = config.clone();
            std::thread::Builder::new()
                .name("threert-load".into())
                .spawn(move || {
                    let got = page::download(&u);
                    rt::post(move || {
                        let view = with_shell(|sh| sh.view).unwrap_or_default();
                        match got {
                            Ok(bundle) => {
                                let page = Page::remote(&cfg, view, &u, &bundle);
                                with_shell(|sh| sh.page = page);
                            }
                            Err(e) => {
                                log(3, &format!("[threert] {u}: {e}"));
                                let page = Page::failed(&cfg, view, &u, &e);
                                with_shell(|sh| sh.page = page);
                            }
                        }
                        WANT_FRAME.with(|w| w.set(true));
                    });
                })
                .ok();
        }
    }
    WANT_FRAME.with(|w| w.set(true));
}
