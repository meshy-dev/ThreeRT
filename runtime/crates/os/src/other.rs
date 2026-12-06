//! Platforms without an OS-assets implementation yet (Windows, iOS, Android, consoles): every
//! provider answers empty and `info().providers` is empty, so pages fall back cleanly.
use crate::AppRecord;

#[cfg(target_os = "windows")]
pub const PLATFORM: &str = "windows";
#[cfg(target_os = "ios")]
pub const PLATFORM: &str = "ios";
#[cfg(target_os = "android")]
pub const PLATFORM: &str = "android";
#[cfg(not(any(target_os = "windows", target_os = "ios", target_os = "android")))]
pub const PLATFORM: &str = "unknown";
const PROVIDERS: &[&str] = &[];

pub fn os_version() -> String {
    String::new()
}
pub fn apps() -> Vec<AppRecord> {
    Vec::new()
}
pub fn running() -> Vec<AppRecord> {
    Vec::new()
}
pub fn dock() -> Vec<AppRecord> {
    Vec::new()
}
pub fn main_thread_cells(sources: &[String], _cell: u32) -> Vec<Option<Option<Vec<u8>>>> {
    vec![None; sources.len()]
}
pub fn draw_cells(sources: &[String], _cell: u32, _pre: Vec<Option<Option<Vec<u8>>>>) -> Vec<Option<Vec<u8>>> {
    vec![None; sources.len()]
}
pub fn image(_path: &str, _max_size: u32) -> Option<canvas2d::Decoded> {
    None
}
pub fn wallpaper(_index: usize) -> Option<String> {
    None
}
pub fn appearance() -> String {
    r#"{"dark":false,"accent":[0,0.4784,1],"highlight":[0.7,0.84,1],"reduceMotion":false,"reduceTransparency":false,"increaseContrast":false}"#.into()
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
    r#"{"battery":null,"charging":false,"lowPower":false,"thermal":0}"#.into()
}
pub fn sounds() -> Vec<String> {
    Vec::new()
}
pub fn play_sound(_name: &str, _volume: f64) -> bool {
    false
}
pub fn desktop_items() -> String {
    "[]".into()
}
pub fn user() -> String {
    r#"{"name":"","fullName":""}"#.into()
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
