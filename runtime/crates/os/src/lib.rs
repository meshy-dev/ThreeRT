//! `__native.os`: the host operating system's own assets and state for `runtime/js/os.ts`
//! (`ThreeRT.os`): installed applications and their icons, SF Symbols and shell icons, the
//! desktop picture, appearance, screens, on-screen windows, idle time, power, system sounds, the
//! Desktop folder and the signed-in user. The contract is `interface NativeOS` in
//! `runtime/js/native.d.ts`.
//!
//! Every provider is also a plain Rust function here, so hosts without JavaScript (and the
//! `probe` example) can use them. Calls that scan the disk or draw pixels run on a worker thread
//! (`rt::spawn`) and answer on the main thread; images cross to JS as Canvas 2D image ids
//! (premultiplied RGBA8, rows top-down, sRGB), so the page adopts them as `ImageBitmap`s with no
//! encode/decode and no copy.
//!
//! macOS implements every provider. Linux lists `.desktop` applications and their PNG icons and
//! reads idle time / power from the usual places where cheap. Other platforms report no providers.
//! `info().providers` names exactly what works on the running platform.

use jsc::{Ctx, NativeResult, Persistent, Value};
use serde_json::json;

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "macos")]
use mac as imp;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux as imp;

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod other;

// The Linux providers are plain std code: build and unit-test them on every host.
#[cfg(all(test, not(target_os = "linux")))]
#[path = "linux.rs"]
#[allow(dead_code)]
mod linux;

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
use other as imp;

/// One application. `id` is the bundle id when there is one, else the path.
#[derive(Debug, Clone, Default)]
pub struct AppRecord {
    pub id: String,
    pub name: String,
    pub path: String,
    pub bundle_id: Option<String>,
    pub version: Option<String>,
    /// the app's declared category ("public.app-category.developer-tools")
    pub category: Option<String>,
    /// shipped with the OS
    pub system: bool,
    pub pid: Option<i32>,
    pub active: Option<bool>,
}

impl AppRecord {
    pub fn to_json(&self) -> serde_json::Value {
        let mut v = json!({
            "id": self.id,
            "name": self.name,
            "path": self.path,
            "bundleId": self.bundle_id,
            "version": self.version,
            "category": self.category,
            "system": self.system,
        });
        if let Some(pid) = self.pid {
            v["pid"] = json!(pid);
        }
        if let Some(a) = self.active {
            v["active"] = json!(a);
        }
        v
    }
}

pub fn apps_json(apps: &[AppRecord]) -> String {
    serde_json::Value::Array(apps.iter().map(AppRecord::to_json).collect()).to_string()
}

/// An icon sheet: `cols` columns of `cell`×`cell` px cells, row-major.
pub struct IconSheet {
    pub width: u32,
    pub height: u32,
    /// premultiplied RGBA8, rows top-down, stride width × 4
    pub data: Vec<u8>,
    /// indices of the sources that could not be drawn (their cells are clear)
    pub missing: Vec<usize>,
}

/// Largest image the Canvas 2D registry takes (Chrome's limits).
const MAX_SIDE: u64 = 32767;
const MAX_AREA: u64 = 268_435_456;

/// Sheet size for `n` sources, or None if it is empty or too large.
pub fn sheet_size(n: usize, cell: u32, cols: u32) -> Option<(u32, u32)> {
    if n == 0 || cell == 0 || cols == 0 {
        return None;
    }
    let cols = (cols as u64).min(n as u64);
    let rows = (n as u64).div_ceil(cols);
    let (w, h) = (cols * cell as u64, rows * cell as u64);
    (w <= MAX_SIDE && h <= MAX_SIDE && w * h <= MAX_AREA).then_some((w as u32, h as u32))
}

// ------------------------------------------------------------------------------- providers

/// `{platform, version, providers}`
pub fn info_json() -> String {
    json!({ "platform": imp::PLATFORM, "version": imp::os_version(), "providers": imp::providers() }).to_string()
}

/// The providers this build implements on this platform (and OS version).
pub fn providers() -> Vec<&'static str> {
    imp::providers()
}

/// Installed applications, sorted by name (any thread; scans the disk).
pub fn apps() -> Vec<AppRecord> {
    imp::apps()
}

/// Running GUI applications (main thread).
pub fn running() -> Vec<AppRecord> {
    imp::running()
}

/// The Dock's kept applications, in Dock order.
pub fn dock() -> Vec<AppRecord> {
    imp::dock()
}

/// Cells only the main thread can draw (macOS: AppKit's cursors). Call on the main thread before
/// handing the rest to a worker with [`render_prepared`]; [`render_icons`] does both in place.
pub struct PreparedIcons(Vec<Option<Option<Vec<u8>>>>);

/// Main thread: draw the sources that need it (cheap; usually none).
pub fn prepare_icons(sources: &[String], cell: u32) -> PreparedIcons {
    PreparedIcons(imp::main_thread_cells(sources, cell))
}

/// Draw icon sources into one sheet (from the main thread, cursors included).
pub fn render_icons(sources: &[String], cell: u32, cols: u32) -> Option<IconSheet> {
    render_prepared(sources, cell, cols, prepare_icons(sources, cell))
}

/// Draw icon sources into one sheet (any thread; draws on a few threads at once).
pub fn render_prepared(sources: &[String], cell: u32, cols: u32, pre: PreparedIcons) -> Option<IconSheet> {
    let (width, height) = sheet_size(sources.len(), cell, cols)?;
    let cols = cols.min(sources.len() as u32);
    let mut data = Vec::new();
    data.try_reserve_exact(width as usize * height as usize * 4).ok()?;
    data.resize(width as usize * height as usize * 4, 0);
    let cells = imp::draw_cells(sources, cell, pre.0);
    let mut missing = Vec::new();
    let stride = width as usize * 4;
    let row = cell as usize * 4;
    for (i, px) in cells.into_iter().enumerate() {
        let Some(px) = px else {
            missing.push(i);
            continue;
        };
        let (cx, cy) = ((i as u32 % cols) as usize, (i as u32 / cols) as usize);
        for y in 0..cell as usize {
            let dst = (cy * cell as usize + y) * stride + cx * row;
            data[dst..dst + row].copy_from_slice(&px[y * row..(y + 1) * row]);
        }
    }
    Some(IconSheet { width, height, data, missing })
}

/// Decode an image file with its longest side at most `max_size` px (any thread).
pub fn image(path: &str, max_size: u32) -> Option<canvas2d::Decoded> {
    imp::image(path, max_size.max(1))
}

/// Desktop picture of screen `index` (main thread): `{path, fill}` or None.
pub fn wallpaper_json(index: usize) -> Option<String> {
    imp::wallpaper(index)
}

/// `{dark, accent, highlight, reduceMotion, reduceTransparency, increaseContrast}` (main thread).
pub fn appearance_json() -> String {
    imp::appearance()
}

/// Screens, main first (main thread).
pub fn screens_json() -> String {
    imp::screens()
}

/// On-screen windows front to back, this process excluded.
pub fn windows_json() -> String {
    imp::windows()
}

/// Seconds since the last user input in the session.
pub fn idle_seconds() -> f64 {
    imp::idle_seconds()
}

/// `{battery, charging, lowPower, thermal}`
pub fn power_json() -> String {
    imp::power()
}

/// System alert sound names.
pub fn sounds() -> Vec<String> {
    imp::sounds()
}

/// Play a system sound (main thread); false if unknown.
pub fn play_sound(name: &str, volume: f64) -> bool {
    imp::play_sound(name, volume.clamp(0.0, 1.0))
}

/// The visible items of the user's Desktop folder.
pub fn desktop_items_json() -> String {
    imp::desktop_items()
}

/// `{name, fullName}`
pub fn user_json() -> String {
    imp::user()
}

pub use imp::CaptureTarget;

/// Screen Recording permission; with `prompt`, ask for it when missing (never prompts otherwise).
pub fn capture_access(prompt: bool) -> bool {
    imp::capture_access(prompt)
}

/// "screen:<index>" / "window:<id>" → what to capture (main thread for screens other than 0).
pub fn capture_target(source: &str) -> Option<CaptureTarget> {
    imp::capture_target(source)
}

/// A screenshot (this process's own windows left out of screen captures), longest side at most
/// `max_size` px. Blocks the calling thread: call from a worker. None without permission.
pub fn capture(target: CaptureTarget, max_size: u32) -> Option<canvas2d::Decoded> {
    imp::capture(target, max_size.max(1))
}

/// The Finder-style preview of a file, fitted in `size`² px. Blocks: call from a worker.
pub fn thumbnail(path: &str, size: u32) -> Option<canvas2d::Decoded> {
    imp::thumbnail(path, size.max(1))
}

// ------------------------------------------------------------------------------- JS binding

fn arg(a: &[Value], i: usize, c: Ctx) -> Value {
    a.get(i).copied().unwrap_or_else(|| c.undefined())
}

/// A positive pixel size (at most 16384), `default` when missing or invalid.
fn size_arg(c: Ctx, v: Value, default: u32) -> u32 {
    let n = v.to_num(c);
    if n.is_finite() && n >= 1.0 { n.min(16384.0) as u32 } else { default }
}

fn callback(c: Ctx, cb: Value, what: &str) -> Result<Persistent, String> {
    if cb.is_function(c) { Ok(Persistent::new(c, cb)) } else { Err(format!("{what}: callback required")) }
}

/// cb(imageId, width, height) with the image in Canvas 2D's registry; (0, 0, 0) for none.
fn image_callback(c: Ctx, cb: &Persistent, img: Option<canvas2d::Decoded>, what: &str) {
    let args = match img {
        Some(d) => {
            let (w, h) = (d.width, d.height);
            let id = canvas2d::insert_image(d);
            [c.num(id as f64), c.num(w as f64), c.num(h as f64)]
        }
        None => [c.num(0.0), c.num(0.0), c.num(0.0)],
    };
    report(what, c.call(cb.get(), None, &args));
}

fn report(what: &str, r: NativeResult) {
    if let Err(e) = r {
        rt::report(what, &e);
    }
}

/// Define `__native.os` on `native` (Canvas 2D must be installed too: images are its ids).
pub fn install(c: Ctx, native: Value) {
    let o = c.object();
    let def = |name: &str, f: Value| o.set(c, name, f);

    def("info", c.function(|c, _, _| Ok(c.str(&info_json()))));

    def("apps", c.function(|c, _, a| {
        let cb = arg(a, 0, c);
        if !cb.is_function(c) {
            return Err("os.apps: callback required".into());
        }
        let cb = Persistent::new(c, cb);
        rt::spawn(|| apps_json(&apps()), move |c, json| report("os.apps callback", c.call(cb.get(), None, &[c.str(&json)])));
        Ok(c.undefined())
    }));
    def("running", c.function(|c, _, _| Ok(c.str(&apps_json(&running())))));
    def("dock", c.function(|c, _, _| Ok(c.str(&apps_json(&dock())))));

    def("icons", c.function(|c, _, a| {
        let list = arg(a, 0, c).to_string(c);
        let sources: Vec<String> = serde_json::from_str(&list).map_err(|e| format!("os.icons: sources must be a JSON string array ({e})"))?;
        let cell = arg(a, 1, c).to_u32(c).clamp(1, 2048);
        let cols = arg(a, 2, c).to_u32(c).max(1);
        let cb = arg(a, 3, c);
        if !cb.is_function(c) {
            return Err("os.icons: callback required".into());
        }
        let cb = Persistent::new(c, cb);
        let n = sources.len();
        let pre = if sheet_size(n, cell, cols).is_some() { prepare_icons(&sources, cell) } else { PreparedIcons(Vec::new()) };
        rt::spawn(
            move || render_prepared(&sources, cell, cols, pre),
            move |c, sheet| {
                let args = match sheet {
                    Some(s) => {
                        let missing = serde_json::to_string(&s.missing).unwrap_or_else(|_| "[]".into());
                        let (w, h) = (s.width, s.height);
                        let id = canvas2d::insert_image(canvas2d::Decoded { width: w, height: h, data: s.data });
                        [c.num(id as f64), c.num(w as f64), c.num(h as f64), c.str(&missing)]
                    }
                    None => {
                        let all: Vec<usize> = (0..n).collect();
                        [c.num(0.0), c.num(0.0), c.num(0.0), c.str(&serde_json::to_string(&all).unwrap_or_default())]
                    }
                };
                report("os.icons callback", c.call(cb.get(), None, &args));
            },
        );
        Ok(c.undefined())
    }));

    def("image", c.function(|c, _, a| {
        let path = arg(a, 0, c).to_string(c);
        let max = size_arg(c, arg(a, 1, c), 4096);
        let cb = callback(c, arg(a, 2, c), "os.image")?;
        rt::spawn(move || image(&path, max), move |c, img| image_callback(c, &cb, img, "os.image callback"));
        Ok(c.undefined())
    }));

    def("wallpaper", c.function(|c, _, a| {
        let i = arg(a, 0, c).to_num(c);
        let i = if i.is_finite() && i >= 0.0 { i as usize } else { 0 };
        Ok(match wallpaper_json(i) {
            Some(s) => c.str(&s),
            None => c.null(),
        })
    }));
    def("appearance", c.function(|c, _, _| Ok(c.str(&appearance_json()))));
    def("screens", c.function(|c, _, _| Ok(c.str(&screens_json()))));
    def("windows", c.function(|c, _, _| Ok(c.str(&windows_json()))));
    def("idleSeconds", c.function(|c, _, _| Ok(c.num(idle_seconds()))));
    def("power", c.function(|c, _, _| Ok(c.str(&power_json()))));
    def("sounds", c.function(|c, _, _| Ok(c.str(&serde_json::to_string(&sounds()).unwrap_or_default()))));
    def("playSound", c.function(|c, _, a| {
        let name = arg(a, 0, c).to_string(c);
        let v = arg(a, 1, c);
        let vol = if v.is_undefined(c) { 1.0 } else { v.to_num(c) };
        Ok(c.bool(play_sound(&name, if vol.is_finite() { vol } else { 1.0 })))
    }));
    def("desktopItems", c.function(|c, _, _| Ok(c.str(&desktop_items_json()))));
    def("captureAccess", c.function(|c, _, a| Ok(c.bool(capture_access(arg(a, 0, c).to_bool(c))))));
    def("capture", c.function(|c, _, a| {
        let target = capture_target(&arg(a, 0, c).to_string(c));
        let max = size_arg(c, arg(a, 1, c), 4096);
        let cb = callback(c, arg(a, 2, c), "os.capture")?;
        rt::spawn(move || target.and_then(|t| capture(t, max)), move |c, img| image_callback(c, &cb, img, "os.capture callback"));
        Ok(c.undefined())
    }));
    def("thumbnail", c.function(|c, _, a| {
        let path = arg(a, 0, c).to_string(c);
        let size = size_arg(c, arg(a, 1, c), 256);
        let cb = callback(c, arg(a, 2, c), "os.thumbnail")?;
        rt::spawn(move || thumbnail(&path, size), move |c, img| image_callback(c, &cb, img, "os.thumbnail callback"));
        Ok(c.undefined())
    }));
    def("user", c.function(|c, _, _| Ok(c.str(&user_json()))));

    native.set(c, "os", o);
}

// ------------------------------------------------------------------------------- shared helpers

/// `symbol:<name>[?color=rrggbb&weight=bold]` → (name, rgb 0..1, weight name)
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn parse_symbol(spec: &str) -> (String, [f64; 3], String) {
    let (name, query) = spec.split_once('?').unwrap_or((spec, ""));
    let mut color = [1.0, 1.0, 1.0];
    let mut weight = "regular".to_string();
    for kv in query.split('&') {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        match k {
            "color" => {
                if let Some(c) = parse_hex(v) {
                    color = c;
                }
            }
            "weight" => weight = v.to_ascii_lowercase(),
            _ => {}
        }
    }
    (name.to_string(), color, weight)
}

/// "rrggbb" / "#rrggbb" / "rgb" → sRGB 0..1
pub(crate) fn parse_hex(s: &str) -> Option<[f64; 3]> {
    let s = s.trim_start_matches('#');
    let v = u32::from_str_radix(s, 16).ok()?;
    match s.len() {
        6 => Some([((v >> 16) & 255) as f64 / 255.0, ((v >> 8) & 255) as f64 / 255.0, (v & 255) as f64 / 255.0]),
        3 => Some([((v >> 8) & 15) as f64 / 15.0, ((v >> 4) & 15) as f64 / 15.0, (v & 15) as f64 / 15.0]),
        _ => None,
    }
}

/// Round a colour channel for JSON (4 decimals).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn r4(x: f64) -> f64 {
    (x * 10000.0).round() / 10000.0
}

/// Names of sound files in `dirs` (extension stripped), sorted, deduplicated; with their paths.
#[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // sounds are a macOS provider for now
pub(crate) fn sound_files(dirs: &[std::path::PathBuf], exts: &[&str]) -> Vec<(String, std::path::PathBuf)> {
    let mut out: Vec<(String, std::path::PathBuf)> = Vec::new();
    for d in dirs {
        let Ok(rd) = std::fs::read_dir(d) else { continue };
        let mut here: Vec<_> = rd.flatten().map(|e| e.path()).collect();
        here.sort();
        for p in here {
            let ext = p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).unwrap_or_default();
            if !exts.contains(&ext.as_str()) {
                continue;
            }
            let Some(stem) = p.file_stem().and_then(|s| s.to_str()) else { continue };
            if stem.starts_with('.') || out.iter().any(|(n, _)| n == stem) {
                continue;
            }
            out.push((stem.to_string(), p.clone()));
        }
    }
    out.sort_by_key(|a| a.0.to_lowercase());
    out
}

/// Visible entries of a folder as `[{name, path, kind, ext}]`.
#[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
pub(crate) fn folder_items(dir: &std::path::Path, display_name: impl Fn(&std::path::Path) -> String) -> String {
    let Ok(rd) = std::fs::read_dir(dir) else { return "[]".into() };
    let mut items: Vec<(String, serde_json::Value)> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "Icon\r" {
            continue;
        }
        let p = e.path();
        let ext = p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).unwrap_or_default();
        let is_dir = std::fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(false);
        let kind = if is_dir && ext == "app" {
            "app"
        } else if is_dir {
            "dir"
        } else {
            "file"
        };
        let shown = display_name(&p);
        items.push((shown.to_lowercase(), json!({ "name": shown, "path": p.to_string_lossy(), "kind": kind, "ext": ext })));
    }
    items.sort_by(|a, b| a.0.cmp(&b.0));
    serde_json::Value::Array(items.into_iter().map(|(_, v)| v).collect()).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symbol_spec() {
        let (n, c, w) = parse_symbol("star.fill?color=ffcc00&weight=bold");
        assert_eq!(n, "star.fill");
        assert_eq!(w, "bold");
        assert!((c[0] - 1.0).abs() < 1e-9 && (c[1] - 0.8).abs() < 1e-9 && c[2] == 0.0);
        let (n, c, w) = parse_symbol("heart.fill");
        assert_eq!((n.as_str(), c, w.as_str()), ("heart.fill", [1.0, 1.0, 1.0], "regular"));
    }

    #[test]
    fn sheet_limits() {
        assert_eq!(sheet_size(10, 128, 4), Some((512, 384)));
        assert_eq!(sheet_size(3, 128, 32), Some((384, 128)));
        assert_eq!(sheet_size(0, 128, 4), None);
        assert_eq!(sheet_size(1, 40000, 1), None);
    }
}
