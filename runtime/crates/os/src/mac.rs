//! macOS providers: AppKit (NSWorkspace, NSImage, NSScreen, NSSound, NSCursor), CoreGraphics
//! (bitmap contexts, the window list, event-source idle time), ImageIO and IOKit power sources.
//!
//! Threading: `apps`, `draw_cells` and `image` run on worker threads (NSWorkspace, NSBundle,
//! NSFileManager and NSImage → CGImage are documented thread-safe; each icon is drawn in its own
//! CG bitmap context inside its own autorelease pool). Everything else is called from the main
//! thread by the JS binding.
#![allow(deprecated)] // iconForFileType:, NSAppearance.currentAppearance: still the simplest calls

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::path::{Path, PathBuf};

use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::{AnyClass, AnyObject};
use objc2::{msg_send, AnyThread, ClassType, MainThreadMarker};
use objc2_app_kit::{
    NSAppearance, NSAppearanceNameDarkAqua, NSApplicationActivationPolicy, NSColor, NSColorSpace, NSCursor, NSImage, NSImageSymbolConfiguration, NSRunningApplication,
    NSScreen, NSSound, NSWorkspace, NSWorkspaceDesktopImageFillColorKey,
};
use objc2_core_foundation::{CFArray, CFBoolean, CFDictionary, CFNumber, CFString, CFType, CFURL, CGFloat, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    kCGColorSpaceSRGB, CGBitmapContextCreate, CGBlendMode, CGColorSpace, CGContext, CGEventSource, CGEventSourceStateID, CGEventType, CGImage, CGImageAlphaInfo,
    CGInterpolationQuality, CGWindowListCopyWindowInfo, CGWindowListOption,
};
use objc2_foundation::{
    NSArray, NSBundle, NSData, NSDictionary, NSFileManager, NSFullUserName, NSHomeDirectory, NSNumber, NSPoint, NSProcessInfo, NSRect, NSSize, NSString, NSURL,
    NSUserDefaults, NSUserName,
};
use objc2_image_io::{kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceShouldCache, kCGImageSourceThumbnailMaxPixelSize, CGImageSource};
use serde_json::json;

use crate::{folder_items, parse_symbol, r4, sound_files, AppRecord};

pub const PLATFORM: &str = "macos";
const PROVIDERS: &[&str] = &[
    "apps", "running", "dock", "icons", "image", "wallpaper", "appearance", "screens", "windows", "idleSeconds", "power", "sounds", "playSound", "desktopItems", "user",
    "captureAccess",
];

/// Everything above, plus `capture` (ScreenCaptureKit screenshots: macOS 14+) and `thumbnail`
/// (QuickLookThumbnailing) when their frameworks load on this Mac.
pub fn providers() -> Vec<&'static str> {
    let mut v = PROVIDERS.to_vec();
    if screen_capture_kit() {
        v.push("capture");
    }
    if quick_look() {
        v.push("thumbnail");
    }
    v
}

// The account picture comes from Collaboration.framework's CBIdentity (looked up by name at run time).
#[link(name = "Collaboration", kind = "framework")]
unsafe extern "C" {}

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOPSCopyPowerSourcesInfo() -> *const c_void;
    fn IOPSCopyPowerSourcesList(blob: *const c_void) -> *const c_void;
    fn IOPSGetPowerSourceDescription(blob: *const c_void, ps: *const c_void) -> *const c_void;
}

unsafe extern "C" {
    fn CFRelease(cf: *const c_void);
}

fn ns(s: &str) -> Retained<NSString> {
    NSString::from_str(s)
}

fn home() -> PathBuf {
    PathBuf::from(NSHomeDirectory().to_string())
}

pub fn os_version() -> String {
    let v = NSProcessInfo::processInfo().operatingSystemVersion();
    if v.patchVersion > 0 {
        format!("{}.{}.{}", v.majorVersion, v.minorVersion, v.patchVersion)
    } else {
        format!("{}.{}", v.majorVersion, v.minorVersion)
    }
}

// ------------------------------------------------------------------------------- object helpers

fn as_string(o: &AnyObject) -> Option<String> {
    o.downcast_ref::<NSString>().map(|s| s.to_string())
}

fn as_number(o: &AnyObject) -> Option<f64> {
    o.downcast_ref::<NSNumber>().map(|n| n.doubleValue())
}

fn truthy(o: &AnyObject) -> bool {
    if let Some(n) = o.downcast_ref::<NSNumber>() {
        return n.boolValue();
    }
    as_string(o).is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "1" | "yes" | "true"))
}

/// `o` as an NSDictionary (checked).
fn is_kind(o: &AnyObject, cls: &AnyClass) -> bool {
    unsafe { msg_send![o, isKindOfClass: cls] }
}

fn as_dict(o: &AnyObject) -> Option<&NSDictionary<NSString, AnyObject>> {
    if is_kind(o, NSDictionary::<NSString, AnyObject>::class()) {
        // SAFETY: checked the class; keys of plist / CF dictionaries we read are strings
        Some(unsafe { &*(o as *const AnyObject as *const NSDictionary<NSString, AnyObject>) })
    } else {
        None
    }
}

fn as_array(o: &AnyObject) -> Option<&NSArray<AnyObject>> {
    if is_kind(o, NSArray::<AnyObject>::class()) {
        // SAFETY: checked the class
        Some(unsafe { &*(o as *const AnyObject as *const NSArray<AnyObject>) })
    } else {
        None
    }
}

fn get(d: &NSDictionary<NSString, AnyObject>, key: &str) -> Option<Retained<AnyObject>> {
    d.objectForKey(&ns(key))
}

fn get_str(d: &NSDictionary<NSString, AnyObject>, key: &str) -> Option<String> {
    get(d, key).and_then(|o| as_string(&o)).filter(|s| !s.is_empty())
}

fn get_num(d: &NSDictionary<NSString, AnyObject>, key: &str) -> Option<f64> {
    get(d, key).and_then(|o| as_number(&o))
}

fn srgb_components(c: &NSColor) -> Option<[f64; 3]> {
    let c = c.colorUsingColorSpace(&NSColorSpace::sRGBColorSpace())?;
    Some([r4(c.redComponent()), r4(c.greenComponent()), r4(c.blueComponent())])
}

// ------------------------------------------------------------------------------- applications

/// Where applications live, with how deep to look for `.app` bundles in folders.
fn app_roots() -> Vec<(PathBuf, usize)> {
    vec![
        (PathBuf::from("/Applications"), 2),
        (home().join("Applications"), 2),
        (PathBuf::from("/System/Applications"), 2),
        (PathBuf::from("/System/Library/CoreServices/Applications"), 1),
    ]
}

fn collect_apps(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.starts_with('.') {
            continue;
        }
        if p.extension().is_some_and(|e| e.eq_ignore_ascii_case("app")) {
            out.push(p);
        } else if depth > 1 && std::fs::metadata(&p).is_ok_and(|m| m.is_dir()) {
            collect_apps(&p, depth - 1, out);
        }
    }
}

fn is_system_path(path: &Path) -> bool {
    path.starts_with("/System/") || std::fs::canonicalize(path).is_ok_and(|p| p.starts_with("/System/"))
}

/// One bundle's record (None for background-only agents and unreadable bundles).
fn app_record(fm: &NSFileManager, path: &Path) -> Option<AppRecord> {
    let p = path.to_str()?;
    let nsp = ns(p);
    let bundle = NSBundle::bundleWithPath(&nsp)?;
    let info = bundle.infoDictionary();
    let info = info.as_deref();
    if info.and_then(|d| get(d, "LSBackgroundOnly")).is_some_and(|o| truthy(&o)) {
        return None;
    }
    let bundle_id = bundle.bundleIdentifier().map(|s| s.to_string()).filter(|s| !s.is_empty());
    let version = info.and_then(|d| get_str(d, "CFBundleShortVersionString").or_else(|| get_str(d, "CFBundleVersion")));
    let category = info.and_then(|d| get_str(d, "LSApplicationCategoryType"));
    let name = fm.displayNameAtPath(&nsp).to_string();
    let name = name.strip_suffix(".app").map(str::to_string).unwrap_or(name);
    Some(AppRecord {
        id: bundle_id.clone().unwrap_or_else(|| p.to_string()),
        name,
        path: p.to_string(),
        bundle_id,
        version,
        category,
        system: is_system_path(path),
        pid: None,
        active: None,
    })
}

/// bundle id → path of every app the last scan found (for `app:` sources LaunchServices does not
/// resolve, such as apps it considers unsupported on this Mac).
static SCANNED: std::sync::Mutex<Option<HashMap<String, String>>> = std::sync::Mutex::new(None);

fn scanned_path(bundle_id: &str) -> Option<String> {
    if SCANNED.lock().ok()?.is_none() {
        apps();
    }
    SCANNED.lock().ok()?.as_ref()?.get(bundle_id).cloned()
}

pub fn apps() -> Vec<AppRecord> {
    let mut paths = Vec::new();
    for (root, depth) in app_roots() {
        collect_apps(&root, depth, &mut paths);
    }
    paths.push(PathBuf::from("/System/Library/CoreServices/Finder.app"));
    let fm = NSFileManager::defaultManager();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in paths {
        autoreleasepool(|_| {
            if let Some(r) = app_record(&fm, &p)
                && seen.insert(r.id.clone())
            {
                out.push(r);
            }
        });
    }
    out.sort_by_key(|r| r.name.to_lowercase());
    if let Ok(mut s) = SCANNED.lock() {
        *s = Some(out.iter().filter_map(|r| Some((r.bundle_id.clone()?, r.path.clone()))).collect());
    }
    out
}

pub fn running() -> Vec<AppRecord> {
    let me = std::process::id() as i32;
    let fm = NSFileManager::defaultManager();
    let ws = NSWorkspace::sharedWorkspace();
    let mut out = Vec::new();
    for app in ws.runningApplications().iter() {
        if app.activationPolicy() != NSApplicationActivationPolicy::Regular || app.processIdentifier() == me {
            continue;
        }
        let path = app.bundleURL().and_then(|u| u.path()).map(|s| s.to_string());
        let mut r = path.as_deref().and_then(|p| autoreleasepool(|_| app_record(&fm, Path::new(p)))).unwrap_or_default();
        if r.id.is_empty() {
            r.bundle_id = app.bundleIdentifier().map(|s| s.to_string());
            r.path = path.clone().unwrap_or_default();
            r.id = r.bundle_id.clone().unwrap_or_else(|| r.path.clone());
            r.system = is_system_path(Path::new(&r.path));
        }
        if let Some(n) = app.localizedName() {
            r.name = n.to_string();
        }
        r.pid = Some(app.processIdentifier());
        r.active = Some(app.isActive());
        out.push(r);
    }
    out
}

/// `file:///Applications/Safari.app/` → `/Applications/Safari.app`
fn file_url_path(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file://")?;
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(b) = u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?, 16)
        {
            out.push(b);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    let s = String::from_utf8(out).ok()?;
    Some(s.trim_end_matches('/').to_string())
}

pub fn dock() -> Vec<AppRecord> {
    let Some(domain) = NSUserDefaults::standardUserDefaults().persistentDomainForName(&ns("com.apple.dock")) else { return Vec::new() };
    let Some(tiles) = get(&domain, "persistent-apps") else { return Vec::new() };
    let Some(tiles) = as_array(&tiles) else { return Vec::new() };
    let fm = NSFileManager::defaultManager();
    let ws = NSWorkspace::sharedWorkspace();
    let mut out = Vec::new();
    for tile in tiles.iter() {
        let Some(tile) = as_dict(&tile) else { continue };
        let Some(data) = get(tile, "tile-data") else { continue };
        let Some(data) = as_dict(&data) else { continue };
        let label = get_str(data, "file-label");
        let bid = get_str(data, "bundle-identifier");
        let mut path = get(data, "file-data").and_then(|fd| as_dict(&fd).and_then(|fd| get_str(fd, "_CFURLString"))).and_then(|u| file_url_path(&u));
        if path.as_deref().is_none_or(|p| !Path::new(p).exists()) {
            path = bid.as_deref().and_then(|b| ws.URLForApplicationWithBundleIdentifier(&ns(b))).and_then(|u| u.path()).map(|s| s.to_string());
        }
        let Some(path) = path else { continue };
        if let Some(mut r) = autoreleasepool(|_| app_record(&fm, Path::new(&path))) {
            if let Some(l) = label {
                r.name = l;
            }
            out.push(r);
        }
    }
    out
}

// ------------------------------------------------------------------------------- drawing

fn srgb() -> objc2_core_foundation::CFRetained<CGColorSpace> {
    CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB })).expect("sRGB color space")
}

/// A `w`×`h` premultiplied RGBA8 sRGB bitmap, drawn by `f` into a CG context (origin bottom-left).
fn with_bitmap(w: usize, h: usize, f: impl FnOnce(&CGContext)) -> Option<Vec<u8>> {
    let mut px = vec![0u8; w * h * 4];
    let cs = srgb();
    let ctx = unsafe { CGBitmapContextCreate(px.as_mut_ptr().cast(), w, h, 8, w * 4, Some(&cs), CGImageAlphaInfo::PremultipliedLast.0) }?;
    CGContext::set_interpolation_quality(Some(&ctx), CGInterpolationQuality::High);
    f(&ctx);
    drop(ctx);
    Some(px)
}

/// Draw `img` fitted (aspect kept) and centred in a `cell` px square, `pad` of the side clear on
/// each edge, optionally filled with `tint` where it has coverage (template images, symbols).
fn draw_fitted(img: &NSImage, cell: u32, pad: f64, request: NSSize, tint: Option<[f64; 3]>) -> Option<Vec<u8>> {
    let mut rect = NSRect::new(NSPoint::new(0.0, 0.0), request);
    let cg = unsafe { img.CGImageForProposedRect_context_hints(&mut rect, None, None) }?;
    let (iw, ih) = (CGImage::width(Some(&cg)) as f64, CGImage::height(Some(&cg)) as f64);
    if iw < 1.0 || ih < 1.0 {
        return None;
    }
    let side = cell as f64;
    let room = side * (1.0 - 2.0 * pad);
    let s = (room / iw).min(room / ih);
    let (w, h) = (iw * s, ih * s);
    let dst = CGRect { origin: CGPoint { x: (side - w) / 2.0, y: (side - h) / 2.0 }, size: CGSize { width: w, height: h } };
    with_bitmap(cell as usize, cell as usize, |ctx| {
        CGContext::draw_image(Some(ctx), dst, Some(&cg));
        if let Some([r, g, b]) = tint {
            CGContext::set_blend_mode(Some(ctx), CGBlendMode::SourceIn);
            CGContext::set_rgb_fill_color(Some(ctx), r, g, b, 1.0);
            CGContext::fill_rect(Some(ctx), CGRect { origin: CGPoint { x: 0.0, y: 0.0 }, size: CGSize { width: side, height: side } });
        }
    })
}

fn symbol_weight(name: &str) -> CGFloat {
    // NSFontWeight values (NSFontWeightUltraLight … NSFontWeightBlack)
    match name {
        "ultralight" => -0.8,
        "thin" => -0.6,
        "light" => -0.4,
        "medium" => 0.23,
        "semibold" => 0.3,
        "bold" => 0.4,
        "heavy" => 0.56,
        "black" => 0.62,
        _ => 0.0,
    }
}

fn draw_symbol(spec: &str, cell: u32) -> Option<Vec<u8>> {
    let (name, color, weight) = parse_symbol(spec);
    let base = NSImage::imageWithSystemSymbolName_accessibilityDescription(&ns(&name), None)?;
    let cfg = NSImageSymbolConfiguration::configurationWithPointSize_weight(cell as f64 * 0.8, symbol_weight(&weight));
    let img = base.imageWithSymbolConfiguration(&cfg)?;
    let size = img.size();
    if size.width <= 0.0 || size.height <= 0.0 {
        return None;
    }
    // rasterise the vector at the size it will be drawn
    let s = cell as f64 / size.width.max(size.height);
    draw_fitted(&img, cell, 0.06, NSSize::new(size.width * s, size.height * s), Some(color))
}

fn image_file(path: &str) -> Option<Retained<NSImage>> {
    if !Path::new(path).exists() {
        return None;
    }
    NSImage::initWithContentsOfFile(NSImage::alloc(), &ns(path))
}

const CORE_TYPES: &str = "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources";

/// `system:<name>` → the shell's own icon for it.
fn system_icon(name: &str) -> Option<Retained<NSImage>> {
    let files: &[&str] = match name {
        "trash" => &["TrashIcon"],
        "trash-full" => &["FullTrashIcon"],
        "folder" => &["GenericFolderIcon"],
        "home" => &["HomeFolderIcon"],
        "desktop" => &["DesktopFolderIcon"],
        "documents" => &["DocumentsFolderIcon"],
        "downloads" => &["DownloadsFolder"],
        "applications" => &["ApplicationsFolderIcon"],
        "network" => &["GenericNetworkIcon"],
        "info" => &["ToolbarInfo"],
        "stop" => &["AlertStopIcon"],
        "burn" => &["BurnableFolderIcon"],
        "document" => &["GenericDocumentIcon"],
        _ => &[],
    };
    for f in files {
        if let Some(i) = image_file(&format!("{CORE_TYPES}/{f}.icns")) {
            return Some(i);
        }
    }
    match name {
        // this Mac's own model picture
        "computer" => NSImage::imageNamed(&ns("NSComputer")),
        "alert" => NSImage::imageNamed(&ns("NSCaution")).or_else(|| image_file(&format!("{CORE_TYPES}/AlertCautionBadgeIcon.icns"))),
        "cloud" => image_file("/System/Library/CoreServices/Setup Assistant.app/Contents/Resources/iCloudDrive.icns")
            .or_else(|| image_file(&format!("{CORE_TYPES}/SidebariCloud.icns"))),
        _ => None,
    }
}

/// The system's cursor artwork (vector PDFs), one folder per cursor.
const CURSORS: &str = "/System/Library/Frameworks/ApplicationServices.framework/Versions/A/Frameworks/HIServices.framework/Versions/A/Resources/cursors";

/// `cursor:<name>`: the cursor's own vector artwork where the system keeps one (any thread), else
/// AppKit's NSCursor (main thread only: off the main thread AppKit hands out no cursors). Besides
/// the portable names, any folder name of the system's cursor set works ("cursor:poof").
fn cursor_image(name: &str) -> Option<Retained<NSImage>> {
    let folder = match name {
        "pointing-hand" => "pointinghand",
        "open-hand" => "openhand",
        "closed-hand" => "closedhand",
        "crosshair" => "cross",
        "not-allowed" => "notallowed",
        "arrow" | "ibeam" => "",
        other if !other.contains('/') && !other.contains("..") => other,
        _ => return None,
    };
    if !folder.is_empty()
        && let Some(img) = image_file(&format!("{CURSORS}/{folder}/cursor.pdf"))
    {
        return Some(img);
    }
    MainThreadMarker::new()?;
    let cls = NSCursor::class();
    let c: Option<Retained<NSCursor>> = unsafe {
        match name {
            "arrow" => msg_send![cls, arrowCursor],
            "ibeam" => msg_send![cls, IBeamCursor],
            "pointing-hand" => msg_send![cls, pointingHandCursor],
            "open-hand" => msg_send![cls, openHandCursor],
            "closed-hand" => msg_send![cls, closedHandCursor],
            "crosshair" => msg_send![cls, crosshairCursor],
            "not-allowed" => msg_send![cls, operationNotAllowedCursor],
            _ => None,
        }
    };
    let c = c?;
    unsafe { msg_send![&*c, image] }
}

/// The account picture: CBIdentity, else the directory's JPEGPhoto.
fn avatar() -> Option<Retained<NSImage>> {
    let from_identity = || -> Option<Retained<NSImage>> {
        let auth_cls = AnyClass::get(c"CBIdentityAuthority")?;
        let id_cls = AnyClass::get(c"CBIdentity")?;
        let auth: Option<Retained<AnyObject>> = unsafe { msg_send![auth_cls, defaultIdentityAuthority] };
        let auth = auth?;
        let ident: Option<Retained<AnyObject>> = unsafe { msg_send![id_cls, identityWithName: &*NSUserName(), authority: &*auth] };
        let ident = ident?;
        unsafe { msg_send![&*ident, image] }
    };
    from_identity().or_else(|| {
        let out = std::process::Command::new("/usr/bin/dscl").args([".", "-read", &format!("/Users/{}", NSUserName()), "JPEGPhoto"]).output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let hex: String = text.split_once(':')?.1.chars().filter(|c| c.is_ascii_hexdigit()).collect();
        let bytes: Vec<u8> = (0..hex.len() / 2).filter_map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).ok()).collect();
        if bytes.len() < 16 {
            return None;
        }
        NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(&bytes))
    })
}

/// Resolve a non-symbol icon source to an NSImage.
fn source_image(src: &str) -> Option<Retained<NSImage>> {
    let ws = NSWorkspace::sharedWorkspace();
    let file = src.strip_prefix("file:").unwrap_or(src);
    if file.starts_with('/') {
        // through symlinks (/Applications/Safari.app), or the icon wears an alias arrow
        let real = std::fs::canonicalize(file).ok()?;
        return Some(ws.iconForFile(&ns(real.to_str()?)));
    }
    if let Some(id) = src.strip_prefix("app:") {
        let path = ws.URLForApplicationWithBundleIdentifier(&ns(id)).and_then(|u| u.path()).map(|p| p.to_string()).or_else(|| scanned_path(id))?;
        return Some(ws.iconForFile(&ns(&path)));
    }
    if let Some(t) = src.strip_prefix("type:") {
        return (!t.is_empty()).then(|| ws.iconForFileType(&ns(t.trim_start_matches('.'))));
    }
    if let Some(n) = src.strip_prefix("system:") {
        return system_icon(n);
    }
    if let Some(n) = src.strip_prefix("cursor:") {
        return cursor_image(n);
    }
    if src == "user:" || src == "user" {
        return avatar();
    }
    None
}

fn draw_source(src: &str, cell: u32) -> Option<Vec<u8>> {
    autoreleasepool(|_| {
        if let Some(spec) = src.strip_prefix("symbol:") {
            return draw_symbol(spec, cell);
        }
        let img = source_image(src)?;
        let side = cell as f64;
        let size = img.size();
        // icons fill the cell (their artwork has its own margin); cursors and pictures keep their aspect
        let request = if size.width > 0.0 && size.height > 0.0 {
            let s = side / size.width.max(size.height);
            NSSize::new(size.width * s, size.height * s)
        } else {
            NSSize::new(side, side)
        };
        draw_fitted(&img, cell, 0.0, request, None)
    })
}

/// Main thread, before the worker: draw the sources only the main thread can (cursors AppKit
/// keeps no artwork file for). Their slots come back `Some`.
pub fn main_thread_cells(sources: &[String], cell: u32) -> Vec<Option<Option<Vec<u8>>>> {
    let main = MainThreadMarker::new().is_some();
    sources.iter().map(|s| (main && s.starts_with("cursor:")).then(|| draw_source(s, cell))).collect()
}

/// Draw every source not drawn yet into its own `cell`² bitmap, on up to 8 threads.
pub fn draw_cells(sources: &[String], cell: u32, pre: Vec<Option<Option<Vec<u8>>>>) -> Vec<Option<Vec<u8>>> {
    let n = sources.len();
    let todo: Vec<usize> = (0..n).filter(|&i| pre.get(i).is_none_or(|p| p.is_none())).collect();
    let mut out: Vec<Option<Vec<u8>>> = pre.into_iter().map(Option::flatten).collect();
    out.resize(n, None);
    if todo.is_empty() {
        return out;
    }
    let threads = std::thread::available_parallelism().map(|p| p.get()).unwrap_or(4).clamp(1, 8).min(todo.len());
    let todo = &todo;
    std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads)
            .map(|t| {
                s.spawn(move || {
                    let mut done = Vec::new();
                    let mut k = t;
                    while k < todo.len() {
                        let i = todo[k];
                        done.push((i, draw_source(&sources[i], cell)));
                        k += threads;
                    }
                    done
                })
            })
            .collect();
        for h in handles {
            if let Ok(done) = h.join() {
                for (i, px) in done {
                    out[i] = px;
                }
            }
        }
    });
    out
}

// ------------------------------------------------------------------------------- images

pub fn image(path: &str, max_size: u32) -> Option<canvas2d::Decoded> {
    autoreleasepool(|_| {
        if !Path::new(path).is_file() {
            return None;
        }
        let url = NSURL::fileURLWithPath(&ns(path));
        // NSURL and CFURL are toll-free bridged
        let cfurl: &CFURL = unsafe { &*(Retained::as_ptr(&url) as *const CFURL) };
        let no_cache = CFDictionary::<CFString, CFType>::from_slices(&[unsafe { kCGImageSourceShouldCache }], &[CFBoolean::new(false) as &CFType]);
        let src = unsafe { CGImageSource::with_url(cfurl, Some(no_cache.as_opaque())) }?;
        if unsafe { src.count() } == 0 {
            return None;
        }
        let idx = unsafe { src.primary_image_index() };
        let max = CFNumber::new_i64(max_size as i64);
        let t = CFBoolean::new(true);
        let opts = CFDictionary::<CFString, CFType>::from_slices(
            &[unsafe { kCGImageSourceCreateThumbnailWithTransform }, unsafe { kCGImageSourceCreateThumbnailFromImageAlways }, unsafe { kCGImageSourceThumbnailMaxPixelSize }],
            &[t as &CFType, t as &CFType, &*max as &CFType],
        );
        let img = unsafe { src.thumbnail_at_index(idx, Some(opts.as_opaque())) }?;
        decoded(&img)
    })
}

/// A CGImage as premultiplied RGBA8 in sRGB (any thread).
fn decoded(img: &CGImage) -> Option<canvas2d::Decoded> {
    let (w, h) = (CGImage::width(Some(img)), CGImage::height(Some(img)));
    if w == 0 || h == 0 {
        return None;
    }
    let data = with_bitmap(w, h, |ctx| {
        CGContext::set_blend_mode(Some(ctx), CGBlendMode::Copy);
        CGContext::draw_image(Some(ctx), CGRect { origin: CGPoint { x: 0.0, y: 0.0 }, size: CGSize { width: w as f64, height: h as f64 } }, Some(img));
    })?;
    Some(canvas2d::Decoded { width: w as u32, height: h as u32, data })
}

// ------------------------------------------------------------------------------- desktop

fn screen_at(mtm: MainThreadMarker, index: usize) -> Option<Retained<NSScreen>> {
    let screens = NSScreen::screens(mtm);
    (index < screens.count()).then(|| screens.objectAtIndex(index))
}

pub fn wallpaper(index: usize) -> Option<String> {
    let mtm = MainThreadMarker::new()?;
    let screen = screen_at(mtm, index)?;
    let ws = NSWorkspace::sharedWorkspace();
    let path = ws.desktopImageURLForScreen(&screen).and_then(|u| u.path()).map(|s| s.to_string());
    let fill = ws
        .desktopImageOptionsForScreen(&screen)
        .and_then(|d| d.objectForKey(unsafe { NSWorkspaceDesktopImageFillColorKey }))
        .and_then(|o| o.downcast::<NSColor>().ok())
        .and_then(|c| srgb_components(&c));
    Some(json!({ "path": path, "fill": fill }).to_string())
}

pub fn appearance() -> String {
    let dark = NSUserDefaults::standardUserDefaults().stringForKey(&ns("AppleInterfaceStyle")).is_some_and(|s| s.to_string().eq_ignore_ascii_case("dark"));
    // dynamic colours resolve against the current drawing appearance: make it match the system's
    let previous = NSAppearance::currentAppearance();
    if dark && let Some(a) = NSAppearance::appearanceNamed(unsafe { NSAppearanceNameDarkAqua }) {
        unsafe { NSAppearance::setCurrentAppearance(Some(&a)) };
    }
    let accent = srgb_components(&NSColor::controlAccentColor());
    let highlight = srgb_components(&NSColor::selectedTextBackgroundColor());
    if dark {
        unsafe { NSAppearance::setCurrentAppearance(previous.as_deref()) };
    }
    let ws = NSWorkspace::sharedWorkspace();
    json!({
        "dark": dark,
        "accent": accent.unwrap_or([0.0, 0.4784, 1.0]),
        "highlight": highlight.unwrap_or([0.7, 0.84, 1.0]),
        "reduceMotion": ws.accessibilityDisplayShouldReduceMotion(),
        "reduceTransparency": ws.accessibilityDisplayShouldReduceTransparency(),
        "increaseContrast": ws.accessibilityDisplayShouldIncreaseContrast(),
    })
    .to_string()
}

pub fn screens() -> String {
    let Some(mtm) = MainThreadMarker::new() else { return "[]".into() };
    let screens = NSScreen::screens(mtm);
    let Some(primary) = screens.firstObject() else { return "[]".into() };
    let top = primary.frame().size.height;
    let list: Vec<_> = screens
        .iter()
        .map(|s| {
            let f = s.frame();
            json!({
                "x": f.origin.x,
                "y": top - (f.origin.y + f.size.height),
                "width": f.size.width,
                "height": f.size.height,
                "scale": s.backingScaleFactor(),
                "maxFps": s.maximumFramesPerSecond(),
                "edr": s.maximumPotentialExtendedDynamicRangeColorComponentValue(),
                "name": s.localizedName().to_string(),
                "safeTop": s.safeAreaInsets().top,
            })
        })
        .collect();
    serde_json::Value::Array(list).to_string()
}

pub fn windows() -> String {
    let me = std::process::id() as i64;
    let Some(arr) = CGWindowListCopyWindowInfo(CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements, 0) else { return "[]".into() };
    // CFArray of CFDictionary, toll-free bridged to Foundation
    let list: &NSArray<AnyObject> = unsafe { &*(&*arr as *const CFArray as *const NSArray<AnyObject>) };
    let mut bundles: HashMap<i64, Option<String>> = HashMap::new();
    let mut out = Vec::new();
    autoreleasepool(|_| {
        for w in list.iter() {
            let Some(d) = as_dict(&w) else { continue };
            let pid = get_num(d, "kCGWindowOwnerPID").unwrap_or(-1.0) as i64;
            if pid == me || get_num(d, "kCGWindowAlpha").is_some_and(|a| a <= 0.0) {
                continue;
            }
            let Some(b) = get(d, "kCGWindowBounds") else { continue };
            let Some(b) = as_dict(&b) else { continue };
            let bid = bundles
                .entry(pid)
                .or_insert_with(|| NSRunningApplication::runningApplicationWithProcessIdentifier(pid as i32).and_then(|a| a.bundleIdentifier()).map(|s| s.to_string()))
                .clone();
            out.push(json!({
                "id": get_num(d, "kCGWindowNumber").unwrap_or(0.0) as u64,
                "pid": pid,
                "app": get_str(d, "kCGWindowOwnerName").unwrap_or_default(),
                "bundleId": bid,
                "title": get_str(d, "kCGWindowName").unwrap_or_default(),
                "x": get_num(b, "X").unwrap_or(0.0),
                "y": get_num(b, "Y").unwrap_or(0.0),
                "width": get_num(b, "Width").unwrap_or(0.0),
                "height": get_num(b, "Height").unwrap_or(0.0),
                "layer": get_num(d, "kCGWindowLayer").unwrap_or(0.0) as i64,
            }));
        }
    });
    serde_json::Value::Array(out).to_string()
}

pub fn idle_seconds() -> f64 {
    // kCGAnyInputEventType = ~0
    CGEventSource::seconds_since_last_event_type(CGEventSourceStateID::CombinedSessionState, CGEventType(u32::MAX))
}

pub fn power() -> String {
    let mut battery: Option<f64> = None;
    let mut charging = false;
    unsafe {
        let blob = IOPSCopyPowerSourcesInfo();
        if !blob.is_null() {
            let list = IOPSCopyPowerSourcesList(blob);
            if !list.is_null() {
                let arr: &NSArray<AnyObject> = &*(list as *const NSArray<AnyObject>);
                for ps in arr.iter() {
                    let desc = IOPSGetPowerSourceDescription(blob, Retained::as_ptr(&ps) as *const c_void);
                    if desc.is_null() {
                        continue;
                    }
                    let d: &NSDictionary<NSString, AnyObject> = &*(desc as *const NSDictionary<NSString, AnyObject>);
                    if get_str(d, "Type").as_deref() != Some("InternalBattery") {
                        continue;
                    }
                    let (cur, max) = (get_num(d, "Current Capacity"), get_num(d, "Max Capacity"));
                    if let (Some(c), Some(m)) = (cur, max)
                        && m > 0.0
                    {
                        battery = Some(r4((c / m).clamp(0.0, 1.0)));
                    }
                    charging = get(d, "Is Charging").is_some_and(|o| truthy(&o));
                }
                CFRelease(list);
            }
            CFRelease(blob);
        }
    }
    let pi = NSProcessInfo::processInfo();
    json!({ "battery": battery, "charging": charging, "lowPower": pi.isLowPowerModeEnabled(), "thermal": pi.thermalState().0 }).to_string()
}

// ------------------------------------------------------------------------------- sounds

fn sound_dirs() -> Vec<PathBuf> {
    vec![PathBuf::from("/System/Library/Sounds"), PathBuf::from("/Library/Sounds"), home().join("Library/Sounds")]
}

/// The interface sounds (empty trash, drag to trash, ...), one folder per area.
const UI_SOUNDS: &str = "/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds";

const SOUND_EXTS: &[&str] = &["aiff", "aif", "wav", "caf", "mp3", "m4a"];

/// Alert sounds by name, then interface sounds as "<area>/<name>" ("finder/empty trash").
fn sound_table() -> Vec<(String, PathBuf)> {
    let mut all = sound_files(&sound_dirs(), SOUND_EXTS);
    if let Ok(rd) = std::fs::read_dir(UI_SOUNDS) {
        let mut areas: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        areas.sort();
        for area in areas {
            let Some(a) = area.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
            for (n, p) in sound_files(std::slice::from_ref(&area), SOUND_EXTS) {
                all.push((format!("{a}/{n}"), p));
            }
        }
    }
    all
}

pub fn sounds() -> Vec<String> {
    sound_table().into_iter().map(|(n, _)| n).collect()
}

thread_local! {
    static SOUND_PATHS: RefCell<Option<HashMap<String, PathBuf>>> = const { RefCell::new(None) };
    /// players per sound; finished ones are reused, playing ones stay retained
    static SOUND_POOL: RefCell<HashMap<PathBuf, Vec<Retained<NSSound>>>> = RefCell::new(HashMap::new());
}

const VOICES_PER_SOUND: usize = 8;

/// Play a sound by name (see `sounds()`, case-insensitive) or by absolute path to an audio file.
pub fn play_sound(name: &str, volume: f64) -> bool {
    let path = if name.starts_with('/') {
        Some(PathBuf::from(name)).filter(|p| p.is_file())
    } else {
        SOUND_PATHS.with(|p| {
            let mut p = p.borrow_mut();
            let map = p.get_or_insert_with(|| sound_table().into_iter().map(|(n, p)| (n.to_lowercase(), p)).collect());
            map.get(&name.to_lowercase()).cloned()
        })
    };
    let Some(path) = path else { return false };
    let Some(file) = path.to_str().map(str::to_string) else { return false };
    SOUND_POOL.with(|pool| {
        let mut pool = pool.borrow_mut();
        let voices = pool.entry(path).or_default();
        let s = if let Some(s) = voices.iter().find(|s| !s.isPlaying()) {
            s.clone()
        } else if voices.len() < VOICES_PER_SOUND {
            let Some(s) = NSSound::initWithContentsOfFile_byReference(NSSound::alloc(), &ns(&file), true) else { return false };
            voices.push(s.clone());
            s
        } else {
            // every voice busy: restart the one that has played longest
            let Some(s) = voices.iter().max_by(|a, b| a.currentTime().total_cmp(&b.currentTime())).cloned() else { return false };
            s.stop();
            s
        };
        s.setVolume(volume as f32);
        s.play()
    })
}

// ------------------------------------------------------------------------------- user

pub fn desktop_items() -> String {
    let fm = NSFileManager::defaultManager();
    folder_items(&home().join("Desktop"), |p| {
        p.to_str().map(|s| fm.displayNameAtPath(&ns(s)).to_string()).unwrap_or_default()
    })
}

pub fn user() -> String {
    json!({ "name": NSUserName().to_string(), "fullName": NSFullUserName().to_string() }).to_string()
}

// ------------------------------------------------------------------------------- capture, thumbnails
//
// ScreenCaptureKit and QuickLookThumbnailing are opened at run time (dlopen), so the binary still
// starts on Macs without them; their completion handlers arrive on their own queues, so callers
// block a worker thread on a channel (with a timeout) and never the main thread.

unsafe extern "C" {
    fn dlopen(path: *const std::ffi::c_char, mode: std::ffi::c_int) -> *mut c_void;
}
const RTLD_LAZY: std::ffi::c_int = 0x1;

fn load(framework: &std::ffi::CStr, class: &std::ffi::CStr) -> bool {
    (!unsafe { dlopen(framework.as_ptr(), RTLD_LAZY) }.is_null()) && AnyClass::get(class).is_some()
}

fn screen_capture_kit() -> bool {
    static OK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *OK.get_or_init(|| {
        NSProcessInfo::processInfo().operatingSystemVersion().majorVersion >= 14
            && load(c"/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit", c"SCScreenshotManager")
    })
}

fn quick_look() -> bool {
    static OK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *OK.get_or_init(|| load(c"/System/Library/Frameworks/QuickLookThumbnailing.framework/QuickLookThumbnailing", c"QLThumbnailGenerator"))
}

/// Screen Recording permission. With `prompt`, ask for it when missing (the system shows its
/// dialog once; the answer applies after the app restarts). Never prompts otherwise.
pub fn capture_access(prompt: bool) -> bool {
    if objc2_core_graphics::CGPreflightScreenCaptureAccess() {
        return true;
    }
    prompt && objc2_core_graphics::CGRequestScreenCaptureAccess()
}

/// What `capture` grabs: a display (CGDirectDisplayID) or one window (CGWindowID).
#[derive(Debug, Clone, Copy)]
pub enum CaptureTarget {
    Display(u32),
    Window(u32),
}

/// "screen:<index>" (order of `screens()`; needs the main thread except for 0) or "window:<id>".
pub fn capture_target(source: &str) -> Option<CaptureTarget> {
    if let Some(i) = source.strip_prefix("screen:") {
        let i: usize = i.trim().parse().ok()?;
        return match MainThreadMarker::new() {
            Some(mtm) => screen_at(mtm, i).map(|s| CaptureTarget::Display(s.CGDirectDisplayID())),
            None if i == 0 => Some(CaptureTarget::Display(objc2_core_graphics::CGMainDisplayID())),
            None => None,
        };
    }
    source.strip_prefix("window:").and_then(|w| w.trim().parse().ok()).map(CaptureTarget::Window)
}

/// An object handed across a completion queue (retained; used by one thread at a time).
struct Sent(Retained<AnyObject>);
unsafe impl Send for Sent {}

const WAIT: std::time::Duration = std::time::Duration::from_secs(15);

fn shareable_content(on_screen_only: bool) -> Option<Retained<AnyObject>> {
    let cls = AnyClass::get(c"SCShareableContent")?;
    let (tx, rx) = std::sync::mpsc::channel::<Option<Sent>>();
    let block = block2::RcBlock::new(move |content: *mut AnyObject, _error: *mut AnyObject| {
        let _ = tx.send(unsafe { Retained::retain(content) }.map(Sent));
    });
    let _: () = unsafe { msg_send![cls, getShareableContentExcludingDesktopWindows: false, onScreenWindowsOnly: on_screen_only, completionHandler: &*block] };
    rx.recv_timeout(WAIT).ok().flatten().map(|s| s.0)
}

fn objects(o: &AnyObject, sel_list: &str) -> Vec<Retained<AnyObject>> {
    let arr: Option<Retained<NSArray<AnyObject>>> = unsafe {
        match sel_list {
            "displays" => msg_send![o, displays],
            "windows" => msg_send![o, windows],
            _ => msg_send![o, applications],
        }
    };
    arr.map(|a| a.to_vec()).unwrap_or_default()
}

fn content_filter(content: &AnyObject, target: CaptureTarget) -> Option<Retained<AnyObject>> {
    let cls = AnyClass::get(c"SCContentFilter")?;
    match target {
        CaptureTarget::Display(id) => {
            let display = objects(content, "displays").into_iter().find(|d| {
                let did: u32 = unsafe { msg_send![&**d, displayID] };
                did == id
            })?;
            // leave this process's own windows out (a screensaver covers the very screen it shows)
            let me = std::process::id() as i32;
            let mine: Vec<Retained<AnyObject>> = objects(content, "applications")
                .into_iter()
                .filter(|a| {
                    let pid: i32 = unsafe { msg_send![&**a, processID] };
                    pid == me
                })
                .collect();
            if std::env::var_os("THREERT_OS_DEBUG").is_some() {
                eprintln!("[os] capture display {id}: excluding {} app(s) of pid {me}", mine.len());
            }
            let excluded = NSArray::from_retained_slice(&mine);
            let excepting = NSArray::<AnyObject>::new();
            let a: objc2::rc::Allocated<AnyObject> = unsafe { msg_send![cls, alloc] };
            unsafe { msg_send![a, initWithDisplay: &*display, excludingApplications: &*excluded, exceptingWindows: &*excepting] }
        }
        CaptureTarget::Window(id) => {
            let window = objects(content, "windows").into_iter().find(|w| {
                let wid: u32 = unsafe { msg_send![&**w, windowID] };
                wid == id
            })?;
            let a: objc2::rc::Allocated<AnyObject> = unsafe { msg_send![cls, alloc] };
            unsafe { msg_send![a, initWithDesktopIndependentWindow: &*window] }
        }
    }
}

/// A screenshot of a display or a window, its longest side at most `max_size` px. Blocks the
/// calling thread (not the main thread: call it from a worker) until ScreenCaptureKit answers.
/// None without Screen Recording permission (never prompts), before macOS 14, or on failure.
pub fn capture(target: CaptureTarget, max_size: u32) -> Option<canvas2d::Decoded> {
    if !screen_capture_kit() || !objc2_core_graphics::CGPreflightScreenCaptureAccess() {
        return None;
    }
    autoreleasepool(|_| {
        // all windows, not only on-screen ones: a window of ours that is just appearing must still
        // be listed, or its app is missing from the exclusion below and lands in the picture
        let content = shareable_content(false)?;
        let filter = content_filter(&content, target)?;
        let rect: CGRect = unsafe { msg_send![&*filter, contentRect] };
        let scale: f32 = unsafe { msg_send![&*filter, pointPixelScale] };
        let (pw, ph) = (rect.size.width * scale.max(1.0) as f64, rect.size.height * scale.max(1.0) as f64);
        if pw < 1.0 || ph < 1.0 {
            return None;
        }
        let s = (max_size.max(1) as f64 / pw.max(ph)).min(1.0);
        let (w, h) = (((pw * s).round() as usize).max(1), ((ph * s).round() as usize).max(1));
        let cfg_cls = AnyClass::get(c"SCStreamConfiguration")?;
        let cfg: Retained<AnyObject> = unsafe { msg_send![cfg_cls, new] };
        unsafe {
            let _: () = msg_send![&*cfg, setWidth: w];
            let _: () = msg_send![&*cfg, setHeight: h];
            let _: () = msg_send![&*cfg, setShowsCursor: false];
            if matches!(target, CaptureTarget::Window(_)) {
                let _: () = msg_send![&*cfg, setIgnoreShadowsSingleWindow: true];
            }
        }
        let mgr = AnyClass::get(c"SCScreenshotManager")?;
        let (tx, rx) = std::sync::mpsc::channel::<Option<canvas2d::Decoded>>();
        let block = block2::RcBlock::new(move |image: *mut CGImage, _error: *mut AnyObject| {
            let _ = tx.send(unsafe { image.as_ref() }.and_then(decoded));
        });
        let _: () = unsafe { msg_send![mgr, captureImageWithFilter: &*filter, configuration: &*cfg, completionHandler: &*block] };
        rx.recv_timeout(WAIT).ok().flatten()
    })
}

/// QuickLook's preview of a file (the Finder's thumbnail: a PDF's first page, an image, a movie
/// frame, else the file's icon), fitted in `size`×`size` px. Blocks the calling thread (a worker).
pub fn thumbnail(path: &str, size: u32) -> Option<canvas2d::Decoded> {
    if !quick_look() {
        return None;
    }
    // through symlinks (/Applications/Safari.app), or QuickLook previews the link itself
    let real = std::fs::canonicalize(path).ok()?;
    let real = real.to_str()?;
    autoreleasepool(|_| {
        let url = NSURL::fileURLWithPath(&ns(real));
        let req_cls = AnyClass::get(c"QLThumbnailGenerationRequest")?;
        let gen_cls = AnyClass::get(c"QLThumbnailGenerator")?;
        let side = size.max(1) as CGFloat;
        let a: objc2::rc::Allocated<AnyObject> = unsafe { msg_send![req_cls, alloc] };
        // representation types: all (icon, low-quality thumbnail, thumbnail); the best one wins
        let req: Option<Retained<AnyObject>> =
            unsafe { msg_send![a, initWithFileAtURL: &*url, size: CGSize { width: side, height: side }, scale: 1.0 as CGFloat, representationTypes: usize::MAX] };
        let req = req?;
        let generator: Option<Retained<AnyObject>> = unsafe { msg_send![gen_cls, sharedGenerator] };
        let generator = generator?;
        let (tx, rx) = std::sync::mpsc::channel::<Option<canvas2d::Decoded>>();
        let block = block2::RcBlock::new(move |rep: *mut AnyObject, _error: *mut AnyObject| {
            let d = unsafe { rep.as_ref() }.and_then(|r| {
                let img: *mut CGImage = unsafe { msg_send![r, CGImage] };
                unsafe { img.as_ref() }.and_then(decoded)
            });
            let _ = tx.send(d);
        });
        let _: () = unsafe { msg_send![&*generator, generateBestRepresentationForRequest: &*req, completionHandler: &*block] };
        rx.recv_timeout(WAIT).ok().flatten()
    })
}
