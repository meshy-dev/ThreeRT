//! Linux providers (best effort, plain std + Canvas 2D's decoder): applications from XDG
//! `.desktop` entries with their PNG icons from the icon themes, shell icons by freedesktop icon
//! name, images, the desktop picture (Omarchy, GNOME), appearance (GNOME settings), battery, the
//! Desktop folder and the user. SVG-only icons count as missing (no SVG rasteriser here).
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use serde_json::json;

use crate::{folder_items, AppRecord};

pub const PLATFORM: &str = "linux";
const PROVIDERS: &[&str] = &["apps", "icons", "image", "wallpaper", "appearance", "power", "desktopItems", "user"];

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

fn data_home() -> PathBuf {
    std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".local/share"))
}

fn data_dirs() -> Vec<PathBuf> {
    let dirs = std::env::var("XDG_DATA_DIRS").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    let mut v = vec![data_home()];
    v.extend(dirs.split(':').filter(|s| !s.is_empty()).map(PathBuf::from));
    for extra in [home().join(".local/share/flatpak/exports/share"), PathBuf::from("/var/lib/flatpak/exports/share")] {
        if !v.contains(&extra) {
            v.push(extra);
        }
    }
    v
}

pub fn os_version() -> String {
    let text = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
    let field = |k: &str| text.lines().find_map(|l| l.strip_prefix(&format!("{k}="))).map(|v| v.trim_matches('"').to_string());
    field("PRETTY_NAME").or_else(|| field("VERSION_ID")).unwrap_or_default()
}

// ------------------------------------------------------------------------------- desktop entries

/// The `[Desktop Entry]` group of a `.desktop` file; localized keys resolved for `lang`
/// ("zh_CN" → `Name[zh_CN]`, then `Name[zh]`, then `Name`).
pub(crate) fn parse_desktop(text: &str, lang: &str) -> HashMap<String, String> {
    let mut plain = HashMap::new();
    let mut local: HashMap<String, (usize, String)> = HashMap::new();
    let short = lang.split(['_', '.', '@']).next().unwrap_or("");
    let full = lang.split(['.', '@']).next().unwrap_or("");
    let mut in_entry = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_entry = line == "[Desktop Entry]";
            continue;
        }
        if !in_entry || line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let (k, v) = (k.trim(), v.trim().to_string());
        if let Some((base, loc)) = k.strip_suffix(']').and_then(|k| k.split_once('[')) {
            let rank = if !full.is_empty() && loc == full {
                2
            } else if !short.is_empty() && loc == short {
                1
            } else {
                continue;
            };
            if local.get(base).is_none_or(|(r, _)| *r < rank) {
                local.insert(base.to_string(), (rank, v));
            }
        } else {
            plain.insert(k.to_string(), v);
        }
    }
    for (k, (_, v)) in local {
        plain.insert(k, v);
    }
    plain
}

struct Entry {
    id: String,
    path: PathBuf,
    name: String,
    icon: Option<String>,
    category: Option<String>,
}

const MAIN_CATEGORIES: &[&str] = &["AudioVideo", "Audio", "Video", "Development", "Education", "Game", "Graphics", "Network", "Office", "Science", "Settings", "System", "Utility"];

fn collect_desktop(dir: &Path, prefix: &str, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        let Some(name) = p.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
        if p.is_dir() {
            collect_desktop(&p, &format!("{prefix}{name}-"), out);
        } else if let Some(stem) = name.strip_suffix(".desktop") {
            out.push((format!("{prefix}{stem}"), p));
        }
    }
}

fn lang() -> String {
    std::env::var("LC_ALL").or_else(|_| std::env::var("LC_MESSAGES")).or_else(|_| std::env::var("LANG")).unwrap_or_default()
}

fn scan_entries() -> Vec<Entry> {
    let lang = lang();
    let mut files = Vec::new();
    for d in data_dirs() {
        collect_desktop(&d.join("applications"), "", &mut files);
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (id, path) in files {
        // the first directory in XDG order wins, even when it hides the entry
        if !seen.insert(id.clone()) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let e = parse_desktop(&text, &lang);
        let yes = |k: &str| e.get(k).is_some_and(|v| v == "true");
        if e.get("Type").map(String::as_str) != Some("Application") || yes("NoDisplay") || yes("Hidden") {
            continue;
        }
        let Some(name) = e.get("Name").cloned() else { continue };
        let category = e.get("Categories").and_then(|c| c.split(';').find(|c| MAIN_CATEGORIES.contains(c)).map(str::to_string));
        out.push(Entry { id, path, name, icon: e.get("Icon").cloned().filter(|s| !s.is_empty()), category });
    }
    out
}

/// desktop id → icon name, from the last scan
static ICONS_BY_ID: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

pub fn apps() -> Vec<AppRecord> {
    let entries = scan_entries();
    if let Ok(mut m) = ICONS_BY_ID.lock() {
        *m = Some(entries.iter().filter_map(|e| Some((e.id.clone(), e.icon.clone()?))).collect());
    }
    let mut out: Vec<AppRecord> = entries
        .into_iter()
        .map(|e| AppRecord {
            id: e.id.clone(),
            name: e.name,
            system: e.path.starts_with("/usr/"),
            path: e.path.to_string_lossy().into_owned(),
            bundle_id: Some(e.id),
            version: None,
            category: e.category,
            pid: None,
            active: None,
        })
        .collect();
    out.sort_by_key(|r| r.name.to_lowercase());
    out
}

pub fn running() -> Vec<AppRecord> {
    Vec::new()
}

pub fn dock() -> Vec<AppRecord> {
    Vec::new()
}

// ------------------------------------------------------------------------------- icons

const SIZES: &[u32] = &[1024, 512, 256, 192, 128, 96, 72, 64, 48, 32, 24, 16];
const CONTEXTS: &[&str] = &["apps", "places", "mimetypes", "devices", "status", "actions", "categories"];

fn icon_themes() -> Vec<String> {
    let mut v = Vec::new();
    if let Some(t) = gsetting("org.gnome.desktop.interface", "icon-theme") {
        v.push(t);
    }
    for t in ["hicolor", "Adwaita", "breeze", "Papirus", "Yaru", "elementary"] {
        if !v.iter().any(|x| x == t) {
            v.push(t.into());
        }
    }
    v
}

/// A PNG for a freedesktop icon name: the smallest size at least `want` px, else the largest.
fn find_icon(name: &str, want: u32) -> Option<PathBuf> {
    if name.starts_with('/') {
        return Path::new(name).is_file().then(|| PathBuf::from(name));
    }
    let mut bases = vec![home().join(".icons")];
    bases.extend(data_dirs().into_iter().map(|d| d.join("icons")));
    let mut best: Option<(u32, PathBuf)> = None;
    for theme in icon_themes() {
        for base in &bases {
            let root = base.join(&theme);
            if !root.is_dir() {
                continue;
            }
            for &s in SIZES {
                for dir in [format!("{s}x{s}"), format!("{s}x{s}@2")] {
                    for ctx in CONTEXTS {
                        for p in [root.join(&dir).join(ctx).join(format!("{name}.png")), root.join(ctx).join(&dir).join(format!("{name}.png"))] {
                            if p.is_file() {
                                let better = match &best {
                                    None => true,
                                    Some((b, _)) => (s >= want && (*b < want || s < *b)) || (*b < want && s > *b),
                                };
                                if better {
                                    best = Some((s, p));
                                }
                            }
                        }
                    }
                }
            }
        }
        if best.is_some() {
            break;
        }
    }
    best.map(|(_, p)| p).or_else(|| {
        let p = PathBuf::from("/usr/share/pixmaps").join(format!("{name}.png"));
        p.is_file().then_some(p)
    })
}

fn system_icon_name(name: &str) -> Option<&'static str> {
    Some(match name {
        "trash" => "user-trash",
        "trash-full" => "user-trash-full",
        "folder" => "folder",
        "home" => "user-home",
        "desktop" => "user-desktop",
        "documents" => "folder-documents",
        "downloads" => "folder-download",
        "applications" => "applications-other",
        "computer" => "computer",
        "network" => "network-workgroup",
        "cloud" => "folder-cloud",
        "alert" => "dialog-warning",
        "info" => "dialog-information",
        "stop" => "process-stop",
        "burn" => "media-optical",
        "document" => "text-x-generic",
        _ => return None,
    })
}

fn type_icon_name(t: &str) -> &'static str {
    let t = t.trim_start_matches('.').to_ascii_lowercase();
    match t.as_str() {
        "folder" | "public.folder" | "directory" => "folder",
        "pdf" | "com.adobe.pdf" => "application-pdf",
        "mp3" | "wav" | "ogg" | "oga" | "flac" | "m4a" | "aac" | "public.audio" => "audio-x-generic",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "heic" | "bmp" | "svg" | "public.image" => "image-x-generic",
        "mp4" | "mov" | "mkv" | "webm" | "avi" | "public.movie" => "video-x-generic",
        "zip" | "tar" | "gz" | "xz" | "zst" | "7z" | "rar" | "public.archive" => "package-x-generic",
        "html" | "htm" | "public.html" => "text-html",
        "sh" | "py" | "js" | "ts" | "rs" | "c" | "cpp" | "public.source-code" => "text-x-script",
        _ => "text-x-generic",
    }
}

fn decode_file(path: &Path) -> Option<canvas2d::Decoded> {
    let bytes = std::fs::read(path).ok()?;
    canvas2d::decode_image(&bytes).ok()
}

fn app_icon_name(id: &str) -> Option<String> {
    let lookup = || ICONS_BY_ID.lock().ok()?.as_ref()?.get(id).cloned();
    lookup().or_else(|| {
        apps();
        lookup()
    })
}

fn source_pixels(src: &str, cell: u32) -> Option<canvas2d::Decoded> {
    let file = src.strip_prefix("file:").unwrap_or(src);
    let name: String = if file.starts_with('/') {
        let p = Path::new(file);
        if p.extension().is_some_and(|e| e == "desktop") {
            let e = parse_desktop(&std::fs::read_to_string(p).ok()?, &lang());
            e.get("Icon")?.clone()
        } else if p.is_dir() {
            "folder".into()
        } else if let Some(img) = decode_file(p) {
            return Some(img);
        } else {
            type_icon_name(p.extension().and_then(|e| e.to_str()).unwrap_or("")).into()
        }
    } else if let Some(id) = src.strip_prefix("app:") {
        app_icon_name(id)?
    } else if let Some(n) = src.strip_prefix("system:") {
        system_icon_name(n)?.into()
    } else if let Some(t) = src.strip_prefix("type:") {
        type_icon_name(t).into()
    } else if src == "user:" || src == "user" {
        let user = std::env::var("USER").unwrap_or_default();
        let face = [home().join(".face"), home().join(".face.icon"), PathBuf::from(format!("/var/lib/AccountsService/icons/{user}"))].into_iter().find(|p| p.is_file())?;
        return decode_file(&face);
    } else {
        return None;
    };
    decode_file(&find_icon(&name, cell)?)
}

/// Resample premultiplied RGBA `src` into a `dw`×`dh` image (area average when shrinking,
/// bilinear when growing).
pub(crate) fn resample(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    let mut out = vec![0u8; dw * dh * 4];
    if sw == 0 || sh == 0 || dw == 0 || dh == 0 {
        return out;
    }
    let (fx, fy) = (sw as f64 / dw as f64, sh as f64 / dh as f64);
    for y in 0..dh {
        for x in 0..dw {
            let mut acc = [0f64; 4];
            if fx >= 1.0 && fy >= 1.0 {
                let (x0, x1) = ((x as f64 * fx) as usize, (((x + 1) as f64 * fx).ceil() as usize).min(sw));
                let (y0, y1) = ((y as f64 * fy) as usize, (((y + 1) as f64 * fy).ceil() as usize).min(sh));
                let mut n = 0.0;
                for sy in y0..y1.max(y0 + 1) {
                    for sx in x0..x1.max(x0 + 1) {
                        let i = (sy.min(sh - 1) * sw + sx.min(sw - 1)) * 4;
                        for (k, a) in acc.iter_mut().enumerate() {
                            *a += src[i + k] as f64;
                        }
                        n += 1.0;
                    }
                }
                for a in &mut acc {
                    *a /= n;
                }
            } else {
                let sx = ((x as f64 + 0.5) * fx - 0.5).clamp(0.0, (sw - 1) as f64);
                let sy = ((y as f64 + 0.5) * fy - 0.5).clamp(0.0, (sh - 1) as f64);
                let (x0, y0) = (sx.floor() as usize, sy.floor() as usize);
                let (x1, y1) = ((x0 + 1).min(sw - 1), (y0 + 1).min(sh - 1));
                let (tx, ty) = (sx - x0 as f64, sy - y0 as f64);
                for (k, a) in acc.iter_mut().enumerate() {
                    let p = |xx: usize, yy: usize| src[(yy * sw + xx) * 4 + k] as f64;
                    *a = (p(x0, y0) * (1.0 - tx) + p(x1, y0) * tx) * (1.0 - ty) + (p(x0, y1) * (1.0 - tx) + p(x1, y1) * tx) * ty;
                }
            }
            let o = (y * dw + x) * 4;
            for k in 0..4 {
                out[o + k] = acc[k].round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    out
}

/// `img` fitted (aspect kept) and centred in a `cell`² bitmap.
fn fit(img: &canvas2d::Decoded, cell: u32) -> Vec<u8> {
    let (sw, sh) = (img.width as usize, img.height as usize);
    let c = cell as usize;
    let s = (c as f64 / sw as f64).min(c as f64 / sh as f64);
    let (w, h) = (((sw as f64 * s).round() as usize).clamp(1, c), ((sh as f64 * s).round() as usize).clamp(1, c));
    let scaled = resample(&img.data, sw, sh, w, h);
    let mut out = vec![0u8; c * c * 4];
    let (ox, oy) = ((c - w) / 2, (c - h) / 2);
    for y in 0..h {
        let d = ((oy + y) * c + ox) * 4;
        out[d..d + w * 4].copy_from_slice(&scaled[y * w * 4..(y + 1) * w * 4]);
    }
    out
}

pub fn main_thread_cells(sources: &[String], _cell: u32) -> Vec<Option<Option<Vec<u8>>>> {
    vec![None; sources.len()]
}

pub fn draw_cells(sources: &[String], cell: u32, pre: Vec<Option<Option<Vec<u8>>>>) -> Vec<Option<Vec<u8>>> {
    let n = sources.len();
    let mut out: Vec<Option<Vec<u8>>> = pre.into_iter().map(Option::flatten).collect();
    out.resize(n, None);
    let threads = std::thread::available_parallelism().map(|p| p.get()).unwrap_or(4).clamp(1, 8).min(n.max(1));
    std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads)
            .map(|t| {
                s.spawn(move || {
                    let mut done = Vec::new();
                    let mut i = t;
                    while i < n {
                        done.push((i, source_pixels(&sources[i], cell).map(|img| fit(&img, cell))));
                        i += threads;
                    }
                    done
                })
            })
            .collect();
        for h in handles {
            if let Ok(done) = h.join() {
                for (i, px) in done {
                    if out[i].is_none() {
                        out[i] = px;
                    }
                }
            }
        }
    });
    out
}

pub fn image(path: &str, max_size: u32) -> Option<canvas2d::Decoded> {
    let img = decode_file(Path::new(path))?;
    let side = img.width.max(img.height);
    if side <= max_size {
        return Some(img);
    }
    let s = max_size as f64 / side as f64;
    let (w, h) = (((img.width as f64 * s).round() as u32).max(1), ((img.height as f64 * s).round() as u32).max(1));
    let data = resample(&img.data, img.width as usize, img.height as usize, w as usize, h as usize);
    Some(canvas2d::Decoded { width: w, height: h, data })
}

// ------------------------------------------------------------------------------- desktop

fn gsetting(schema: &str, key: &str) -> Option<String> {
    let out = Command::new("gsettings").args(["get", schema, key]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().trim_matches('\'').to_string();
    (!s.is_empty()).then_some(s)
}

pub fn wallpaper(index: usize) -> Option<String> {
    if index > 0 {
        return None;
    }
    // Omarchy keeps the current background as a symlink
    let omarchy = home().join(".config/omarchy/current/background");
    let path = std::fs::canonicalize(&omarchy).ok().filter(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned()).or_else(|| {
        let dark = appearance_dark();
        let uri = if dark { gsetting("org.gnome.desktop.background", "picture-uri-dark") } else { None }.or_else(|| gsetting("org.gnome.desktop.background", "picture-uri"))?;
        let p = uri.strip_prefix("file://").unwrap_or(&uri).to_string();
        Path::new(&p).is_file().then_some(p)
    });
    Some(json!({ "path": path, "fill": null }).to_string())
}

fn appearance_dark() -> bool {
    gsetting("org.gnome.desktop.interface", "color-scheme").is_some_and(|s| s.contains("dark"))
        || std::env::var("GTK_THEME").is_ok_and(|t| t.to_ascii_lowercase().contains("dark"))
        // Omarchy themes are dark unless the theme ships a light.mode marker
        || {
            let omarchy = home().join(".config/omarchy");
            omarchy.is_dir() && !omarchy.join("current/theme/light.mode").exists()
        }
}

pub fn appearance() -> String {
    let accent = match gsetting("org.gnome.desktop.interface", "accent-color").as_deref() {
        Some("teal") => [0.129, 0.565, 0.643],
        Some("green") => [0.227, 0.580, 0.290],
        Some("yellow") => [0.784, 0.533, 0.0],
        Some("orange") => [0.929, 0.357, 0.0],
        Some("red") => [0.902, 0.176, 0.259],
        Some("pink") => [0.835, 0.380, 0.596],
        Some("purple") => [0.569, 0.255, 0.675],
        Some("slate") => [0.435, 0.514, 0.588],
        _ => [0.208, 0.518, 0.894],
    };
    let reduce_motion = gsetting("org.gnome.desktop.interface", "enable-animations").is_some_and(|v| v == "false");
    let contrast = gsetting("org.gnome.desktop.a11y.interface", "high-contrast").is_some_and(|v| v == "true");
    json!({
        "dark": appearance_dark(),
        "accent": accent,
        "highlight": accent,
        "reduceMotion": reduce_motion,
        "reduceTransparency": false,
        "increaseContrast": contrast,
    })
    .to_string()
}

pub fn screens() -> String {
    "[]".into()
}

pub fn windows() -> String {
    "[]".into()
}

pub fn idle_seconds() -> f64 {
    0.0
}

pub fn power() -> String {
    let mut battery: Option<f64> = None;
    let mut charging = false;
    if let Ok(rd) = std::fs::read_dir("/sys/class/power_supply") {
        for e in rd.flatten() {
            let p = e.path();
            let read = |f: &str| std::fs::read_to_string(p.join(f)).map(|s| s.trim().to_string()).unwrap_or_default();
            if read("type") != "Battery" {
                continue;
            }
            if let Ok(c) = read("capacity").parse::<f64>() {
                battery = Some((c / 100.0).clamp(0.0, 1.0));
            }
            charging = read("status") == "Charging";
            break;
        }
    }
    let low = std::fs::read_to_string("/sys/firmware/acpi/platform_profile").is_ok_and(|s| s.trim() == "low-power");
    json!({ "battery": battery, "charging": charging, "lowPower": low, "thermal": 0 }).to_string()
}

pub fn sounds() -> Vec<String> {
    Vec::new()
}

pub fn play_sound(_name: &str, _volume: f64) -> bool {
    false
}

fn desktop_dir() -> PathBuf {
    let conf = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".config"));
    std::fs::read_to_string(conf.join("user-dirs.dirs"))
        .ok()
        .and_then(|t| t.lines().find_map(|l| l.trim().strip_prefix("XDG_DESKTOP_DIR=").map(|v| v.trim_matches('"').replace("$HOME", &home().to_string_lossy()))))
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join("Desktop"))
}

pub fn desktop_items() -> String {
    folder_items(&desktop_dir(), |p| p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

pub fn user() -> String {
    let name = std::env::var("USER").ok().filter(|s| !s.is_empty()).or_else(|| {
        let out = Command::new("id").arg("-un").output().ok()?;
        Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
    });
    let name = name.unwrap_or_default();
    let full = std::fs::read_to_string("/etc/passwd")
        .ok()
        .and_then(|t| t.lines().find(|l| l.split(':').next() == Some(name.as_str())).and_then(|l| l.split(':').nth(4)).map(|g| g.split(',').next().unwrap_or("").to_string()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| name.clone());
    json!({ "name": name, "fullName": full }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_entry() {
        let text = "[Desktop Entry]\nType=Application\nName=Files\nName[zh]=文件\nName[zh_CN]=文件管理\nIcon=org.gnome.Nautilus\nCategories=GNOME;Utility;Core;\n[Desktop Action new]\nName=New Window\n";
        let e = parse_desktop(text, "zh_CN.UTF-8");
        assert_eq!(e["Name"], "文件管理");
        assert_eq!(e["Icon"], "org.gnome.Nautilus");
        let e = parse_desktop(text, "zh_TW.UTF-8");
        assert_eq!(e["Name"], "文件");
        let e = parse_desktop(text, "C");
        assert_eq!(e["Name"], "Files");
    }

    #[test]
    fn resample_shapes() {
        let src: Vec<u8> = (0..16 * 16).flat_map(|_| [255u8, 0, 0, 255]).collect();
        let down = resample(&src, 16, 16, 4, 4);
        assert_eq!(down.len(), 4 * 4 * 4);
        assert!(down.chunks(4).all(|p| p == [255, 0, 0, 255]));
        let up = resample(&src, 16, 16, 40, 40);
        assert!(up.chunks(4).all(|p| p == [255, 0, 0, 255]));
    }
}

pub fn providers() -> Vec<&'static str> {
    PROVIDERS.to_vec()
}

pub fn capture_access(_prompt: bool) -> bool {
    false
}

/// What `capture` grabs (no capture on this platform yet).
#[derive(Debug, Clone, Copy)]
pub enum CaptureTarget {
    Display(u32),
    Window(u32),
}

pub fn capture_target(_source: &str) -> Option<CaptureTarget> {
    None
}

pub fn capture(_target: CaptureTarget, _max_size: u32) -> Option<canvas2d::Decoded> {
    None
}

pub fn thumbnail(_path: &str, _size: u32) -> Option<canvas2d::Decoded> {
    None
}
