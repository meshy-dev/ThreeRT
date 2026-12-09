//! Headless 2D canvas rasterizer (`OffscreenCanvas` / `document.createElement("canvas")` for procedural
//! `CanvasTexture`s in the embedded script host, and the native window's `hud.set(...)` overlay).
//!
//! - macOS: system `CoreGraphics` + `CoreText` + `CoreFoundation` frameworks (full Unicode / CJK system fonts,
//!   gradients, shadows, paths, compositing; zero third-party crates).
//! - Non-macOS: self-contained pure-Rust software rasterizer speaking the same command stream, so headless Linux
//!   and Windows builds run with zero system packages.

use anyhow::{anyhow, Result};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug)]
pub struct ParsedColor(pub [f64; 4]);

#[derive(Clone, Debug)]
pub struct ParsedFont {
    pub family: String,
    pub size: f64,
    pub weight: f64,
    pub italic: bool,
}

pub fn parse_css_color(raw: &str) -> [f64; 4] {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() {
        return [0.0, 0.0, 0.0, 1.0];
    }
    if let Some(hex) = s.strip_prefix('#') {
        let h = hex.as_bytes();
        let nib = |b: u8| -> Option<u8> {
            match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                _ => None,
            }
        };
        match h.len() {
            3 | 4 => {
                if let (Some(r), Some(g), Some(b)) = (nib(h[0]), nib(h[1]), nib(h[2])) {
                    let a = if h.len() == 4 { nib(h[3]).unwrap_or(15) } else { 15 };
                    return [
                        (r * 17) as f64 / 255.0,
                        (g * 17) as f64 / 255.0,
                        (b * 17) as f64 / 255.0,
                        (a * 17) as f64 / 255.0,
                    ];
                }
            }
            6 | 8 => {
                let byte = |i: usize| Some((nib(h[i])? << 4) | nib(h[i + 1])?);
                if let (Some(r), Some(g), Some(b)) = (byte(0), byte(2), byte(4)) {
                    let a = if h.len() == 8 { byte(6).unwrap_or(255) } else { 255 };
                    return [r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0, a as f64 / 255.0];
                }
            }
            _ => {}
        }
    }
    if let Some(inner) = s
        .strip_prefix("rgba(")
        .or_else(|| s.strip_prefix("rgb("))
        .and_then(|x| x.strip_suffix(')'))
    {
        let cleaned = inner.replace('/', " ").replace(',', " ");
        let parts: Vec<&str> = cleaned.split_whitespace().collect();
        if parts.len() >= 3 {
            let chan = |p: &str| -> f64 {
                if let Some(pct) = p.strip_suffix('%') {
                    pct.parse::<f64>().unwrap_or(0.0).clamp(0.0, 100.0) / 100.0
                } else {
                    p.parse::<f64>().unwrap_or(0.0).clamp(0.0, 255.0) / 255.0
                }
            };
            let a = parts.get(3).map_or(1.0, |p| {
                if let Some(pct) = p.strip_suffix('%') {
                    pct.parse::<f64>().unwrap_or(100.0).clamp(0.0, 100.0) / 100.0
                } else {
                    p.parse::<f64>().unwrap_or(1.0).clamp(0.0, 1.0)
                }
            });
            return [chan(parts[0]), chan(parts[1]), chan(parts[2]), a];
        }
    }
    if let Some(inner) = s
        .strip_prefix("hsla(")
        .or_else(|| s.strip_prefix("hsl("))
        .and_then(|x| x.strip_suffix(')'))
    {
        let cleaned = inner.replace('/', " ").replace(',', " ");
        let parts: Vec<&str> = cleaned.split_whitespace().collect();
        if parts.len() >= 3 {
            let h = parts[0].trim_end_matches("deg").parse::<f64>().unwrap_or(0.0).rem_euclid(360.0) / 360.0;
            let sat = parts[1].trim_end_matches('%').parse::<f64>().unwrap_or(0.0).clamp(0.0, 100.0) / 100.0;
            let l = parts[2].trim_end_matches('%').parse::<f64>().unwrap_or(0.0).clamp(0.0, 100.0) / 100.0;
            let a = parts.get(3).map_or(1.0, |p| {
                if let Some(pct) = p.strip_suffix('%') {
                    pct.parse::<f64>().unwrap_or(100.0).clamp(0.0, 100.0) / 100.0
                } else {
                    p.parse::<f64>().unwrap_or(1.0).clamp(0.0, 1.0)
                }
            });
            let (r, g, b) = hsl_to_rgb(h, sat, l);
            return [r, g, b, a];
        }
    }
    match s.as_str() {
        "transparent" => [0.0, 0.0, 0.0, 0.0],
        "black" => [0.0, 0.0, 0.0, 1.0],
        "white" => [1.0, 1.0, 1.0, 1.0],
        "red" => [1.0, 0.0, 0.0, 1.0],
        "green" => [0.0, 128.0 / 255.0, 0.0, 1.0],
        "lime" => [0.0, 1.0, 0.0, 1.0],
        "blue" => [0.0, 0.0, 1.0, 1.0],
        "yellow" => [1.0, 1.0, 0.0, 1.0],
        "cyan" | "aqua" => [0.0, 1.0, 1.0, 1.0],
        "magenta" | "fuchsia" => [1.0, 0.0, 1.0, 1.0],
        "orange" => [1.0, 165.0 / 255.0, 0.0, 1.0],
        "gold" => [1.0, 215.0 / 255.0, 0.0, 1.0],
        "gray" | "grey" => [128.0 / 255.0, 128.0 / 255.0, 128.0 / 255.0, 1.0],
        "silver" => [192.0 / 255.0, 192.0 / 255.0, 192.0 / 255.0, 1.0],
        "pink" => [1.0, 192.0 / 255.0, 203.0 / 255.0, 1.0],
        "purple" => [128.0 / 255.0, 0.0, 128.0 / 255.0, 1.0],
        "navy" => [0.0, 0.0, 128.0 / 255.0, 1.0],
        "teal" => [0.0, 128.0 / 255.0, 128.0 / 255.0, 1.0],
        "coral" => [1.0, 127.0 / 255.0, 80.0 / 255.0, 1.0],
        "crimson" => [220.0 / 255.0, 20.0 / 255.0, 60.0 / 255.0, 1.0],
        "skyblue" => [135.0 / 255.0, 206.0 / 255.0, 235.0 / 255.0, 1.0],
        _ => [0.0, 0.0, 0.0, 1.0],
    }
}

fn hsl_to_rgb(h: f64, s: f64, l: f64) -> (f64, f64, f64) {
    if s == 0.0 {
        return (l, l, l);
    }
    let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
    let p = 2.0 * l - q;
    let hue = |mut t: f64| {
        if t < 0.0 {
            t += 1.0;
        }
        if t > 1.0 {
            t -= 1.0;
        }
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    };
    (hue(h + 1.0 / 3.0), hue(h), hue(h - 1.0 / 3.0))
}

pub fn parse_css_font(raw: &str) -> ParsedFont {
    let mut italic = false;
    let mut weight = 400.0;
    let mut size = 10.0;
    let mut family = "Helvetica Neue".to_string();
    let tokens: Vec<&str> = raw.split_whitespace().collect();
    for (idx, tok) in tokens.iter().enumerate() {
        let low = tok.to_ascii_lowercase();
        if low == "italic" || low == "oblique" {
            italic = true;
            continue;
        }
        if low == "bold" || low == "bolder" {
            weight = 700.0;
            continue;
        }
        if low == "normal" || low == "small-caps" {
            continue;
        }
        if let Ok(w) = low.parse::<u32>() {
            if (100..=900).contains(&w) {
                weight = w as f64;
                continue;
            }
        }
        let size_part = low.split('/').next().unwrap_or(&low);
        let parsed_sz = if let Some(px) = size_part.strip_suffix("px") {
            px.parse::<f64>().ok()
        } else if let Some(pt) = size_part.strip_suffix("pt") {
            pt.parse::<f64>().ok().map(|v| v * (4.0 / 3.0))
        } else {
            None
        };
        if let Some(sz) = parsed_sz {
            size = sz.clamp(1.0, 2048.0);
            let rest = tokens[idx + 1..].join(" ");
            if let Some(first) = rest.split(',').map(|f| f.trim().trim_matches('"').trim_matches('\'')).find(|f| !f.is_empty()) {
                family = match first.to_ascii_lowercase().as_str() {
                    "sans-serif" | "system-ui" | "-apple-system" | "ui-sans-serif" => "Helvetica Neue".to_string(),
                    "monospace" | "ui-monospace" => "Menlo".to_string(),
                    "serif" | "ui-serif" => "Times New Roman".to_string(),
                    _ => first.to_string(),
                };
            }
            break;
        }
    }
    ParsedFont { family, size, weight, italic }
}

/// Measure single-line text width in CSS pixels for `ctx.measureText(text)`.
pub fn measure_text(font_str: &str, text: &str) -> f64 {
    let font = parse_css_font(font_str);
    #[cfg(target_os = "macos")]
    {
        macos::measure_text(&font, text)
    }
    #[cfg(not(target_os = "macos"))]
    {
        portable::measure_text(&font, text)
    }
}

/// Execute a batch of Canvas 2D JSON commands onto a `width x height` unpremultiplied RGBA8 buffer.
/// `base` (when given and matching `width * height * 4`) seeds the canvas before running `cmds_json`.
pub fn rasterize(width: u32, height: u32, base: Option<&[u8]>, cmds_json: &str) -> Result<Vec<u8>> {
    let cmds: Vec<Value> = if cmds_json.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(cmds_json).map_err(|e| anyhow!("canvas2d commands: {e}"))?
    };
    Ok(rasterize_cmds(width, height, base, &cmds))
}

/// Execute pre-parsed Canvas 2D commands without a JSON serialize/parse roundtrip.
pub fn rasterize_cmds(width: u32, height: u32, base: Option<&[u8]>, cmds: &[Value]) -> Vec<u8> {
    let w = width.clamp(1, 8192);
    let h = height.clamp(1, 8192);
    #[cfg(target_os = "macos")]
    {
        macos::rasterize(w, h, base, cmds)
    }
    #[cfg(not(target_os = "macos"))]
    {
        portable::rasterize(w, h, base, cmds)
    }
}

/// Rasterize a gameplay `Hud` JSON description (`packages/gameplay/src/hud.ts`) onto a transparent
/// unpremultiplied RGBA8 overlay of `width x height` physical pixels at UI scale `scale`.
pub fn render_hud(width: u32, height: u32, scale: f32, hud: &Value) -> Vec<u8> {
    let w = width.max(1) as f64;
    let h = height.max(1) as f64;
    let s = (scale as f64).clamp(1.0, 4.0);
    let mut cmds: Vec<Value> = Vec::new();
    if !hud.is_object() {
        return vec![0u8; (width.max(1) * height.max(1) * 4) as usize];
    }

    let tone_rgba = |tone: Option<&str>, alpha: f64| -> String {
        let (r, g, b) = match tone.unwrap_or("default") {
            "good" => (72, 236, 156),
            "warn" => (255, 200, 68),
            "bad" => (255, 86, 102),
            "accent" => (56, 232, 255),
            "dim" => (176, 190, 210),
            _ => (244, 248, 255),
        };
        let a = if tone == Some("dim") { alpha * 0.82 } else { alpha };
        format!("rgba({r},{g},{b},{a:.3})")
    };

    // Crosshair at screen center.
    if let Some(ch) = hud.get("crosshair").filter(|v| v.is_object()) {
        let cx = w * 0.5;
        let cy = h * 0.5;
        let gap = ch["gap"].as_f64().unwrap_or(0.15).clamp(0.0, 1.0);
        let col = tone_rgba(ch["tone"].as_str(), 0.92);
        cmds.push(json!(["save"]));
        cmds.push(json!(["strokeStyle", col]));
        cmds.push(json!(["fillStyle", col]));
        cmds.push(json!(["lineWidth", 1.75 * s]));
        cmds.push(json!(["shadowColor", "rgba(0,0,0,0.65)"]));
        cmds.push(json!(["shadowBlur", 3.0 * s]));
        match ch["style"].as_str().unwrap_or("cross") {
            "dot" => {
                cmds.push(json!(["beginPath"]));
                cmds.push(json!(["arc", cx, cy, 2.4 * s, 0.0, std::f64::consts::TAU, false]));
                cmds.push(json!(["fill"]));
            }
            "circle" => {
                cmds.push(json!(["beginPath"]));
                cmds.push(json!(["arc", cx, cy, (6.0 + gap * 14.0) * s, 0.0, std::f64::consts::TAU, false]));
                cmds.push(json!(["stroke"]));
            }
            _ => {
                let inner = (4.0 + gap * 14.0) * s;
                let len = 7.0 * s;
                cmds.push(json!(["beginPath"]));
                cmds.push(json!(["moveTo", cx - inner - len, cy]));
                cmds.push(json!(["lineTo", cx - inner, cy]));
                cmds.push(json!(["moveTo", cx + inner, cy]));
                cmds.push(json!(["lineTo", cx + inner + len, cy]));
                cmds.push(json!(["moveTo", cx, cy - inner - len]));
                cmds.push(json!(["lineTo", cx, cy - inner]));
                cmds.push(json!(["moveTo", cx, cy + inner]));
                cmds.push(json!(["lineTo", cx, cy + inner + len]));
                cmds.push(json!(["stroke"]));
            }
        }
        cmds.push(json!(["restore"]));
    }

    // Group items by anchor in their declared order.
    let anchors = ["top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right"];
    let items = hud["items"].as_array().map(Vec::as_slice).unwrap_or_default();
    let pad_x = 20.0 * s;
    let pad_y = 18.0 * s;
    let gap_y = 8.0 * s;

    for anchor in anchors {
        let group: Vec<&Value> = items.iter().filter(|it| it["anchor"].as_str() == Some(anchor)).collect();
        if group.is_empty() {
            continue;
        }
        // Measure each card's (width, height).
        let mut cards: Vec<(&Value, f64, f64)> = Vec::with_capacity(group.len());
        for &it in &group {
            let (cw, ch_box) = match it["type"].as_str().unwrap_or("") {
                "text" => {
                    let sz = match it["size"].as_str().unwrap_or("normal") {
                        "small" => 13.0 * s,
                        "large" => 22.0 * s,
                        _ => 15.5 * s,
                    };
                    let font = format!("600 {sz:.1}px sans-serif");
                    let txt = it["text"].as_str().unwrap_or("");
                    let tw = measure_text(&font, txt);
                    let lw = it["label"].as_str().map_or(0.0, |l| measure_text(&format!("600 {:.1}px sans-serif", 10.5 * s), l));
                    let card_w = tw.max(lw) + 22.0 * s;
                    let card_h = if it["label"].as_str().is_some() { sz + 24.0 * s } else { sz + 13.0 * s };
                    (card_w.max(54.0 * s), card_h)
                }
                "bar" => {
                    let lw = it["label"].as_str().map_or(0.0, |l| measure_text(&format!("700 {:.1}px sans-serif", 11.0 * s), l));
                    let vw = it["text"].as_str().map_or(0.0, |t| measure_text(&format!("600 {:.1}px sans-serif", 11.5 * s), t));
                    let bar_w = (168.0 * s).max(lw + vw + 34.0 * s);
                    let bar_h = if it["label"].is_string() || it["text"].is_string() { 36.0 * s } else { 20.0 * s };
                    (bar_w, bar_h)
                }
                "list" => {
                    let lines = it["lines"].as_array().map(Vec::as_slice).unwrap_or_default();
                    if lines.is_empty() {
                        continue;
                    }
                    let font = format!("500 {:.1}px sans-serif", 13.0 * s);
                    let max_w = lines
                        .iter()
                        .map(|l| l.as_str().or_else(|| l["text"].as_str()).unwrap_or(""))
                        .map(|t| measure_text(&font, t))
                        .fold(80.0 * s, f64::max);
                    (max_w + 22.0 * s, lines.len() as f64 * 19.0 * s + 12.0 * s)
                }
                "table" => {
                    let cols = it["columns"].as_array().map(Vec::as_slice).unwrap_or_default();
                    let rows = it["rows"].as_array().map(Vec::as_slice).unwrap_or_default();
                    let col_n = cols.len().max(1);
                    let cw = (col_n as f64 * 96.0 * s + 28.0 * s).min(w - 2.0 * pad_x);
                    let title_h = if it["title"].is_string() { 24.0 * s } else { 0.0 };
                    let ch_h = title_h + (rows.len() as f64 + 1.0) * 22.0 * s + 16.0 * s;
                    (cw, ch_h)
                }
                _ => continue,
            };
            cards.push((it, cw, ch_box));
        }
        if cards.is_empty() {
            continue;
        }
        let total_h: f64 = cards.iter().map(|c| c.2).sum::<f64>() + gap_y * (cards.len().saturating_sub(1) as f64);
        let mut y = if anchor.starts_with("top") {
            pad_y
        } else if anchor.starts_with("bottom") {
            (h - pad_y - total_h).max(pad_y)
        } else {
            ((h - total_h) * 0.5).max(pad_y)
        };

        for (it, cw, ch_box) in cards {
            let x = if anchor.ends_with("left") {
                pad_x
            } else if anchor.ends_with("right") {
                (w - pad_x - cw).max(pad_x)
            } else {
                (w - cw) * 0.5
            };

            // Frosted dark HUD pill backdrop + hairline border.
            let radius = 8.0 * s;
            cmds.push(json!(["save"]));
            cmds.push(json!(["fillStyle", "rgba(10, 14, 24, 0.66)"]));
            cmds.push(json!(["strokeStyle", "rgba(255, 255, 255, 0.14)"]));
            cmds.push(json!(["lineWidth", 1.0 * s]));
            cmds.push(json!(["beginPath"]));
            cmds.push(json!(["roundRect", x, y, cw, ch_box, [radius, radius, radius, radius, radius, radius, radius, radius]]));
            cmds.push(json!(["fill"]));
            cmds.push(json!(["stroke"]));

            match it["type"].as_str().unwrap_or("") {
                "text" => {
                    let sz = match it["size"].as_str().unwrap_or("normal") {
                        "small" => 13.0 * s,
                        "large" => 22.0 * s,
                        _ => 15.5 * s,
                    };
                    let mut ty = y + 7.0 * s;
                    if let Some(lbl) = it["label"].as_str() {
                        cmds.push(json!(["font", format!("700 {:.1}px sans-serif", 10.5 * s)]));
                        cmds.push(json!(["fillStyle", "rgba(170, 186, 210, 0.82)"]));
                        cmds.push(json!(["textBaseline", "top"]));
                        cmds.push(json!(["textAlign", "left"]));
                        cmds.push(json!(["fillText", lbl, x + 11.0 * s, ty]));
                        ty += 13.5 * s;
                    }
                    cmds.push(json!(["font", format!("600 {sz:.1}px sans-serif")]));
                    cmds.push(json!(["fillStyle", tone_rgba(it["tone"].as_str(), 0.96)]));
                    cmds.push(json!(["textBaseline", "top"]));
                    if anchor == "top" || anchor == "bottom" || anchor == "center" {
                        cmds.push(json!(["textAlign", "center"]));
                        cmds.push(json!(["fillText", it["text"].as_str().unwrap_or(""), x + cw * 0.5, ty]));
                    } else {
                        cmds.push(json!(["textAlign", "left"]));
                        cmds.push(json!(["fillText", it["text"].as_str().unwrap_or(""), x + 11.0 * s, ty]));
                    }
                }
                "bar" => {
                    let val = it["value"].as_f64().unwrap_or(0.0).clamp(0.0, 1.0);
                    let mut by = y + 6.0 * s;
                    if it["label"].is_string() || it["text"].is_string() {
                        if let Some(lbl) = it["label"].as_str() {
                            cmds.push(json!(["font", format!("700 {:.1}px sans-serif", 11.0 * s)]));
                            cmds.push(json!(["fillStyle", "rgba(195, 210, 232, 0.90)"]));
                            cmds.push(json!(["textBaseline", "top"]));
                            cmds.push(json!(["textAlign", "left"]));
                            cmds.push(json!(["fillText", lbl, x + 11.0 * s, by]));
                        }
                        if let Some(txt) = it["text"].as_str() {
                            cmds.push(json!(["font", format!("600 {:.1}px sans-serif", 11.0 * s)]));
                            cmds.push(json!(["fillStyle", tone_rgba(it["tone"].as_str(), 0.95)]));
                            cmds.push(json!(["textBaseline", "top"]));
                            cmds.push(json!(["textAlign", "right"]));
                            cmds.push(json!(["fillText", txt, x + cw - 11.0 * s, by]));
                        }
                        by += 16.0 * s;
                    } else {
                        by = y + (ch_box - 7.0 * s) * 0.5;
                    }
                    let track_x = x + 11.0 * s;
                    let track_w = (cw - 22.0 * s).max(10.0);
                    let track_h = 7.0 * s;
                    let tr = 3.5 * s;
                    cmds.push(json!(["fillStyle", "rgba(255, 255, 255, 0.14)"]));
                    cmds.push(json!(["beginPath"]));
                    cmds.push(json!(["roundRect", track_x, by, track_w, track_h, [tr, tr, tr, tr, tr, tr, tr, tr]]));
                    cmds.push(json!(["fill"]));
                    if val > 0.005 {
                        let fill_w = (track_w * val).max(track_h);
                        cmds.push(json!(["fillStyle", tone_rgba(it["tone"].as_str().or(Some("accent")), 0.95)]));
                        cmds.push(json!(["beginPath"]));
                        cmds.push(json!(["roundRect", track_x, by, fill_w.min(track_w), track_h, [tr, tr, tr, tr, tr, tr, tr, tr]]));
                        cmds.push(json!(["fill"]));
                    }
                }
                "list" => {
                    let lines = it["lines"].as_array().map(Vec::as_slice).unwrap_or_default();
                    cmds.push(json!(["font", format!("500 {:.1}px sans-serif", 13.0 * s)]));
                    cmds.push(json!(["textBaseline", "top"]));
                    cmds.push(json!(["textAlign", "left"]));
                    for (idx, line) in lines.iter().enumerate() {
                        let (txt, tone) = match line.as_str() {
                            Some(t) => (t, None),
                            None => (line["text"].as_str().unwrap_or(""), line["tone"].as_str()),
                        };
                        cmds.push(json!(["fillStyle", tone_rgba(tone, 0.94)]));
                        cmds.push(json!(["fillText", txt, x + 11.0 * s, y + 7.0 * s + idx as f64 * 19.0 * s]));
                    }
                }
                "table" => {
                    let cols = it["columns"].as_array().map(Vec::as_slice).unwrap_or_default();
                    let rows = it["rows"].as_array().map(Vec::as_slice).unwrap_or_default();
                    let highlight = it["highlight"].as_i64();
                    let col_n = cols.len().max(1);
                    let col_w = (cw - 24.0 * s) / col_n as f64;
                    let mut ry = y + 8.0 * s;
                    cmds.push(json!(["textBaseline", "top"]));
                    cmds.push(json!(["textAlign", "left"]));
                    if let Some(title) = it["title"].as_str() {
                        cmds.push(json!(["font", format!("700 {:.1}px sans-serif", 14.0 * s)]));
                        cmds.push(json!(["fillStyle", "rgba(244, 248, 255, 0.96)"]));
                        cmds.push(json!(["fillText", title, x + 12.0 * s, ry]));
                        ry += 24.0 * s;
                    }
                    cmds.push(json!(["font", format!("700 {:.1}px sans-serif", 11.5 * s)]));
                    cmds.push(json!(["fillStyle", "rgba(165, 182, 208, 0.85)"]));
                    for (ci, col) in cols.iter().enumerate() {
                        cmds.push(json!(["fillText", col.as_str().unwrap_or(""), x + 12.0 * s + ci as f64 * col_w, ry]));
                    }
                    ry += 22.0 * s;
                    cmds.push(json!(["font", format!("500 {:.1}px sans-serif", 13.0 * s)]));
                    for (ri, row) in rows.iter().enumerate() {
                        let hi = highlight == Some(ri as i64);
                        if hi {
                            cmds.push(json!(["fillStyle", "rgba(56, 232, 255, 0.18)"]));
                            cmds.push(json!(["fillRect", x + 6.0 * s, ry - 3.0 * s, cw - 12.0 * s, 20.0 * s]));
                        }
                        cmds.push(json!(["fillStyle", if hi { tone_rgba(Some("accent"), 0.98) } else { tone_rgba(None, 0.92) }]));
                        if let Some(cells) = row.as_array() {
                            for (ci, cell) in cells.iter().take(col_n).enumerate() {
                                let text = match cell {
                                    Value::String(st) => st.clone(),
                                    Value::Number(n) => n.to_string(),
                                    _ => String::new(),
                                };
                                cmds.push(json!(["fillText", text, x + 12.0 * s + ci as f64 * col_w, ry]));
                            }
                        }
                        ry += 22.0 * s;
                    }
                }
                _ => {}
            }
            cmds.push(json!(["restore"]));
            y += ch_box + gap_y;
        }
    }

    // Center banner message ("Round 2", etc.).
    if let Some(msg) = hud.get("message").filter(|v| v.is_object()) {
        let title = msg["title"].as_str().unwrap_or("");
        if !title.is_empty() {
            let sub = msg["subtitle"].as_str().unwrap_or("");
            let tf = format!("700 {:.1}px sans-serif", 28.0 * s);
            let sf = format!("500 {:.1}px sans-serif", 15.0 * s);
            let mw = measure_text(&tf, title).max(if sub.is_empty() { 0.0 } else { measure_text(&sf, sub) }) + 36.0 * s;
            let mh = if sub.is_empty() { 52.0 * s } else { 76.0 * s };
            let mx = (w - mw) * 0.5;
            let my = h * 0.24;
            let r = 10.0 * s;
            cmds.push(json!(["save"]));
            cmds.push(json!(["fillStyle", "rgba(10, 14, 24, 0.76)"]));
            cmds.push(json!(["strokeStyle", "rgba(255, 255, 255, 0.18)"]));
            cmds.push(json!(["lineWidth", 1.2 * s]));
            cmds.push(json!(["beginPath"]));
            cmds.push(json!(["roundRect", mx, my, mw, mh, [r, r, r, r, r, r, r, r]]));
            cmds.push(json!(["fill"]));
            cmds.push(json!(["stroke"]));
            cmds.push(json!(["textAlign", "center"]));
            cmds.push(json!(["textBaseline", "top"]));
            cmds.push(json!(["font", tf]));
            cmds.push(json!(["fillStyle", tone_rgba(msg["tone"].as_str(), 0.98)]));
            cmds.push(json!(["fillText", title, w * 0.5, my + 11.0 * s]));
            if !sub.is_empty() {
                cmds.push(json!(["font", sf]));
                cmds.push(json!(["fillStyle", "rgba(195, 210, 232, 0.90)"]));
                cmds.push(json!(["fillText", sub, w * 0.5, my + 46.0 * s]));
            }
            cmds.push(json!(["restore"]));
        }
    }

    rasterize_cmds(width.max(1), height.max(1), None, &cmds)
}

// ================================================================================================
// macOS CoreGraphics + CoreText implementation
// ================================================================================================

#[cfg(target_os = "macos")]
mod macos {
    use super::{parse_css_color, parse_css_font, ParsedFont};
    use base64::Engine;
    use serde_json::Value;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct CGPoint {
        x: f64,
        y: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct CGSize {
        width: f64,
        height: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }
    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct CGAffineTransform {
        a: f64,
        b: f64,
        c: f64,
        d: f64,
        tx: f64,
        ty: f64,
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    #[link(name = "CoreGraphics", kind = "framework")]
    #[link(name = "CoreText", kind = "framework")]
    extern "C" {
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
        static kCTFontAttributeName: *const c_void;
        static kCTForegroundColorAttributeName: *const c_void;
        static kCTStrokeWidthAttributeName: *const c_void;
        static kCTStrokeColorAttributeName: *const c_void;
        static kCTFontWeightTrait: *const c_void;
        static kCTFontSlantTrait: *const c_void;
        static kCTFontTraitsAttribute: *const c_void;
        static kCTFontFamilyNameAttribute: *const c_void;

        fn CFRelease(cf: *const c_void);
        fn CFRetain(cf: *const c_void) -> *const c_void;
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external: u8,
        ) -> *const c_void;
        fn CFNumberCreate(alloc: *const c_void, the_type: isize, value_ptr: *const c_void) -> *const c_void;
        fn CFDictionaryCreate(
            alloc: *const c_void,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: isize,
            key_cb: *const c_void,
            val_cb: *const c_void,
        ) -> *const c_void;
        fn CFAttributedStringCreate(alloc: *const c_void, str_ref: *const c_void, attrs: *const c_void) -> *const c_void;
        fn CFDataCreate(alloc: *const c_void, bytes: *const u8, length: isize) -> *const c_void;

        fn CGColorSpaceCreateDeviceRGB() -> *const c_void;
        fn CGColorCreateSRGB(r: f64, g: f64, b: f64, a: f64) -> *const c_void;
        fn CGBitmapContextCreate(
            data: *mut c_void,
            width: usize,
            height: usize,
            bits_per_component: usize,
            bytes_per_row: usize,
            space: *const c_void,
            bitmap_info: u32,
        ) -> *mut c_void;
        fn CGContextSaveGState(c: *mut c_void);
        fn CGContextRestoreGState(c: *mut c_void);
        fn CGContextTranslateCTM(c: *mut c_void, tx: f64, ty: f64);
        fn CGContextScaleCTM(c: *mut c_void, sx: f64, sy: f64);
        fn CGContextRotateCTM(c: *mut c_void, angle: f64);
        fn CGContextConcatCTM(c: *mut c_void, transform: CGAffineTransform);
        fn CGContextSetAlpha(c: *mut c_void, alpha: f64);
        fn CGContextSetBlendMode(c: *mut c_void, mode: i32);
        fn CGContextSetRGBFillColor(c: *mut c_void, r: f64, g: f64, b: f64, a: f64);
        fn CGContextSetRGBStrokeColor(c: *mut c_void, r: f64, g: f64, b: f64, a: f64);
        fn CGContextSetLineWidth(c: *mut c_void, width: f64);
        fn CGContextSetLineCap(c: *mut c_void, cap: i32);
        fn CGContextSetLineJoin(c: *mut c_void, join: i32);
        fn CGContextSetMiterLimit(c: *mut c_void, limit: f64);
        fn CGContextSetLineDash(c: *mut c_void, phase: f64, lengths: *const f64, count: usize);
        fn CGContextSetShadowWithColor(c: *mut c_void, offset: CGSize, blur: f64, color: *const c_void);
        fn CGContextFillRect(c: *mut c_void, rect: CGRect);
        fn CGContextStrokeRect(c: *mut c_void, rect: CGRect);
        fn CGContextClearRect(c: *mut c_void, rect: CGRect);
        fn CGContextBeginPath(c: *mut c_void);
        fn CGContextAddPath(c: *mut c_void, path: *const c_void);
        fn CGContextFillPath(c: *mut c_void);
        fn CGContextEOFillPath(c: *mut c_void);
        fn CGContextStrokePath(c: *mut c_void);
        fn CGContextClip(c: *mut c_void);
        fn CGContextEOClip(c: *mut c_void);
        fn CGContextReplacePathWithStrokedPath(c: *mut c_void);
        fn CGContextIsPathEmpty(c: *mut c_void) -> bool;

        fn CGPathCreateMutable() -> *mut c_void;
        fn CGPathCreateMutableCopy(path: *const c_void) -> *mut c_void;
        fn CGPathMoveToPoint(path: *mut c_void, m: *const CGAffineTransform, x: f64, y: f64);
        fn CGPathAddLineToPoint(path: *mut c_void, m: *const CGAffineTransform, x: f64, y: f64);
        fn CGPathAddQuadCurveToPoint(path: *mut c_void, m: *const CGAffineTransform, cpx: f64, cpy: f64, x: f64, y: f64);
        fn CGPathAddCurveToPoint(
            path: *mut c_void,
            m: *const CGAffineTransform,
            cp1x: f64,
            cp1y: f64,
            cp2x: f64,
            cp2y: f64,
            x: f64,
            y: f64,
        );
        fn CGPathAddArc(path: *mut c_void, m: *const CGAffineTransform, x: f64, y: f64, r: f64, start: f64, end: f64, clockwise: bool);
        fn CGPathAddArcToPoint(path: *mut c_void, m: *const CGAffineTransform, x1: f64, y1: f64, x2: f64, y2: f64, r: f64);
        fn CGPathAddRect(path: *mut c_void, m: *const CGAffineTransform, rect: CGRect);
        fn CGPathCloseSubpath(path: *mut c_void);
        fn CGPathIsEmpty(path: *const c_void) -> bool;

        fn CGGradientCreateWithColorComponents(
            space: *const c_void,
            components: *const f64,
            locations: *const f64,
            count: usize,
        ) -> *const c_void;
        fn CGContextDrawLinearGradient(
            c: *mut c_void,
            gradient: *const c_void,
            start: CGPoint,
            end: CGPoint,
            options: u32,
        );
        fn CGContextDrawRadialGradient(
            c: *mut c_void,
            gradient: *const c_void,
            start_center: CGPoint,
            start_radius: f64,
            end_center: CGPoint,
            end_radius: f64,
            options: u32,
        );

        fn CGDataProviderCreateWithCFData(data: *const c_void) -> *const c_void;
        fn CGImageCreate(
            width: usize,
            height: usize,
            bits_per_component: usize,
            bits_per_pixel: usize,
            bytes_per_row: usize,
            space: *const c_void,
            bitmap_info: u32,
            provider: *const c_void,
            decode: *const f64,
            should_interpolate: bool,
            intent: i32,
        ) -> *const c_void;
        fn CGContextDrawImage(c: *mut c_void, rect: CGRect, image: *const c_void);

        fn CGContextSetTextMatrix(c: *mut c_void, t: CGAffineTransform);
        fn CGContextSetTextPosition(c: *mut c_void, x: f64, y: f64);
        fn CGContextSetShouldAntialias(c: *mut c_void, should: bool);
        fn CGContextSetAllowsAntialiasing(c: *mut c_void, allows: bool);

        fn CTFontDescriptorCreateWithAttributes(attributes: *const c_void) -> *const c_void;
        fn CTFontCreateWithFontDescriptor(descriptor: *const c_void, size: f64, matrix: *const CGAffineTransform) -> *const c_void;
        fn CTLineCreateWithAttributedString(attr_string: *const c_void) -> *const c_void;
        fn CTLineGetTypographicBounds(line: *const c_void, ascent: *mut f64, descent: *mut f64, leading: *mut f64) -> f64;
        fn CTLineDraw(line: *const c_void, context: *mut c_void);
    }

    const UTF8_ENCODING: u32 = 0x0800_0100;
    const CF_NUMBER_FLOAT64_TYPE: isize = 13;
    const PREMUL_LAST: u32 = 1; // kCGImageAlphaPremultipliedLast
    const GRAD_EXTEND_BOTH: u32 = 1 | 2;

    unsafe fn cf_str(s: &str) -> *const c_void {
        CFStringCreateWithBytes(ptr::null(), s.as_ptr(), s.len() as isize, UTF8_ENCODING, 0)
    }

    unsafe fn cf_f64(v: f64) -> *const c_void {
        CFNumberCreate(ptr::null(), CF_NUMBER_FLOAT64_TYPE, (&v as *const f64).cast())
    }

    unsafe fn create_ct_font(f: &ParsedFont) -> *const c_void {
        // Map CSS weight 100..900 onto CoreText's normalized weight trait (-0.8 .. +0.6).
        let norm_w = ((f.weight - 400.0) / 500.0).clamp(-0.8, 0.8);
        let slant = if f.italic { 0.18 } else { 0.0 };
        let w_num = cf_f64(norm_w);
        let s_num = cf_f64(slant);
        let trait_keys = [kCTFontWeightTrait, kCTFontSlantTrait];
        let trait_vals = [w_num, s_num];
        let traits = CFDictionaryCreate(
            ptr::null(),
            trait_keys.as_ptr(),
            trait_vals.as_ptr(),
            2,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        );
        let fam = cf_str(&f.family);
        let desc_keys = [kCTFontFamilyNameAttribute, kCTFontTraitsAttribute];
        let desc_vals = [fam, traits];
        let desc = CFDictionaryCreate(
            ptr::null(),
            desc_keys.as_ptr(),
            desc_vals.as_ptr(),
            2,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        );
        let fd = CTFontDescriptorCreateWithAttributes(desc);
        let ct = CTFontCreateWithFontDescriptor(fd, f.size, ptr::null());
        CFRelease(fd);
        CFRelease(desc);
        CFRelease(fam);
        CFRelease(traits);
        CFRelease(s_num);
        CFRelease(w_num);
        ct
    }

    pub fn measure_text(font: &ParsedFont, text: &str) -> f64 {
        if text.is_empty() {
            return 0.0;
        }
        unsafe {
            let ct = create_ct_font(font);
            let s = cf_str(text);
            let keys = [kCTFontAttributeName];
            let vals = [ct];
            let attrs = CFDictionaryCreate(
                ptr::null(),
                keys.as_ptr(),
                vals.as_ptr(),
                1,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            );
            let astr = CFAttributedStringCreate(ptr::null(), s, attrs);
            let line = CTLineCreateWithAttributedString(astr);
            let mut asc = 0.0;
            let mut desc = 0.0;
            let mut lead = 0.0;
            let width = CTLineGetTypographicBounds(line, &mut asc, &mut desc, &mut lead);
            CFRelease(line);
            CFRelease(astr);
            CFRelease(attrs);
            CFRelease(s);
            CFRelease(ct);
            width.max(0.0)
        }
    }

    #[derive(Clone)]
    enum Paint {
        Solid([f64; 4]),
        Grad(u32),
    }

    #[derive(Clone)]
    struct GradDef {
        linear: bool,
        coords: [f64; 6],
        stops: Vec<(f64, [f64; 4])>,
    }

    #[derive(Clone)]
    struct DrawState {
        fill: Paint,
        stroke: Paint,
        alpha: f64,
        blend: i32,
        line_width: f64,
        line_cap: i32,
        line_join: i32,
        miter_limit: f64,
        dash: Vec<f64>,
        dash_offset: f64,
        shadow_color: [f64; 4],
        shadow_blur: f64,
        shadow_x: f64,
        shadow_y: f64,
        font: ParsedFont,
        text_align: String,
        text_baseline: String,
        ctm: CGAffineTransform,
    }

    impl Default for DrawState {
        fn default() -> Self {
            Self {
                fill: Paint::Solid([0.0, 0.0, 0.0, 1.0]),
                stroke: Paint::Solid([0.0, 0.0, 0.0, 1.0]),
                alpha: 1.0,
                blend: 0,
                line_width: 1.0,
                line_cap: 0,
                line_join: 0,
                miter_limit: 10.0,
                dash: Vec::new(),
                dash_offset: 0.0,
                shadow_color: [0.0; 4],
                shadow_blur: 0.0,
                shadow_x: 0.0,
                shadow_y: 0.0,
                font: parse_css_font("10px sans-serif"),
                text_align: "start".into(),
                text_baseline: "alphabetic".into(),
                ctm: CGAffineTransform { a: 1.0, b: 0.0, c: 0.0, d: 1.0, tx: 0.0, ty: 0.0 },
            }
        }
    }

    fn concat_ctm(t1: CGAffineTransform, t2: CGAffineTransform) -> CGAffineTransform {
        // Post-multiply user transform: new_ctm = t2 * t1 in CoreGraphics row-vector convention.
        CGAffineTransform {
            a: t2.a * t1.a + t2.b * t1.c,
            b: t2.a * t1.b + t2.b * t1.d,
            c: t2.c * t1.a + t2.d * t1.c,
            d: t2.c * t1.b + t2.d * t1.d,
            tx: t2.tx * t1.a + t2.ty * t1.c + t1.tx,
            ty: t2.tx * t1.b + t2.ty * t1.d + t1.ty,
        }
    }

    fn blend_mode(s: &str) -> i32 {
        match s {
            "multiply" => 1,
            "screen" => 2,
            "overlay" => 3,
            "darken" => 4,
            "lighten" => 5,
            "color-dodge" => 6,
            "color-burn" => 7,
            "soft-light" => 8,
            "hard-light" => 9,
            "difference" => 10,
            "exclusion" => 11,
            "copy" => 17,
            "source-in" => 18,
            "source-out" => 19,
            "source-atop" => 20,
            "destination-over" => 21,
            "destination-in" => 22,
            "destination-out" => 23,
            "destination-atop" => 24,
            "xor" => 25,
            "lighter" | "plus-lighter" => 27,
            _ => 0,
        }
    }

    unsafe fn apply_common_state(ctx: *mut c_void, st: &DrawState, height: f64) {
        CGContextSetAlpha(ctx, st.alpha.clamp(0.0, 1.0));
        CGContextSetBlendMode(ctx, st.blend);
        CGContextSetLineWidth(ctx, st.line_width.max(0.001));
        CGContextSetLineCap(ctx, st.line_cap);
        CGContextSetLineJoin(ctx, st.line_join);
        CGContextSetMiterLimit(ctx, st.miter_limit.max(0.001));
        if st.dash.is_empty() {
            CGContextSetLineDash(ctx, 0.0, ptr::null(), 0);
        } else {
            CGContextSetLineDash(ctx, st.dash_offset, st.dash.as_ptr(), st.dash.len());
        }
        if st.shadow_color[3] > 0.0 && (st.shadow_blur > 0.0 || st.shadow_x != 0.0 || st.shadow_y != 0.0) {
            // CoreGraphics shadow offset is in device space (Y-up before our root flip -> negate shadow_y).
            let col = CGColorCreateSRGB(st.shadow_color[0], st.shadow_color[1], st.shadow_color[2], st.shadow_color[3]);
            let _ = height;
            CGContextSetShadowWithColor(ctx, CGSize { width: st.shadow_x, height: -st.shadow_y }, st.shadow_blur.max(0.0), col);
            CFRelease(col);
        } else {
            CGContextSetShadowWithColor(ctx, CGSize { width: 0.0, height: 0.0 }, 0.0, ptr::null());
        }
    }

    unsafe fn draw_gradient(ctx: *mut c_void, space: *const c_void, g: &GradDef) {
        if g.stops.is_empty() {
            return;
        }
        let mut stops = g.stops.clone();
        stops.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        if stops.len() == 1 {
            stops.push(stops[0]);
            stops[0].0 = 0.0;
            stops[1].0 = 1.0;
        }
        let mut comps = Vec::with_capacity(stops.len() * 4);
        let mut locs = Vec::with_capacity(stops.len());
        for (loc, c) in &stops {
            locs.push(loc.clamp(0.0, 1.0));
            comps.extend_from_slice(c);
        }
        let cg = CGGradientCreateWithColorComponents(space, comps.as_ptr(), locs.as_ptr(), locs.len());
        if !cg.is_null() {
            if g.linear {
                CGContextDrawLinearGradient(
                    ctx,
                    cg,
                    CGPoint { x: g.coords[0], y: g.coords[1] },
                    CGPoint { x: g.coords[2], y: g.coords[3] },
                    GRAD_EXTEND_BOTH,
                );
            } else {
                CGContextDrawRadialGradient(
                    ctx,
                    cg,
                    CGPoint { x: g.coords[0], y: g.coords[1] },
                    g.coords[2].max(0.0),
                    CGPoint { x: g.coords[3], y: g.coords[4] },
                    g.coords[5].max(0.0),
                    GRAD_EXTEND_BOTH,
                );
            }
            CFRelease(cg);
        }
    }

    pub fn rasterize(width: u32, height: u32, base: Option<&[u8]>, cmds: &[Value]) -> Vec<u8> {
        let len = (width as usize) * (height as usize) * 4;
        let mut buf = vec![0u8; len];
        if let Some(src) = base.filter(|b| b.len() == len) {
            for (dst, s) in buf.chunks_exact_mut(4).zip(src.chunks_exact(4)) {
                let a = s[3] as u32;
                dst[0] = ((s[0] as u32 * a + 127) / 255) as u8;
                dst[1] = ((s[1] as u32 * a + 127) / 255) as u8;
                dst[2] = ((s[2] as u32 * a + 127) / 255) as u8;
                dst[3] = s[3];
            }
        }
        unsafe {
            let space = CGColorSpaceCreateDeviceRGB();
            let ctx = CGBitmapContextCreate(
                buf.as_mut_ptr().cast(),
                width as usize,
                height as usize,
                8,
                (width as usize) * 4,
                space,
                PREMUL_LAST,
            );
            if ctx.is_null() {
                CFRelease(space);
                return vec![0u8; len];
            }
            CGContextSetAllowsAntialiasing(ctx, true);
            CGContextSetShouldAntialias(ctx, true);
            // Root flip: top-left (0, 0), +Y down.
            CGContextTranslateCTM(ctx, 0.0, height as f64);
            CGContextScaleCTM(ctx, 1.0, -1.0);

            let mut st = DrawState::default();
            let mut stack: Vec<DrawState> = Vec::new();
            let mut grads: HashMap<u32, GradDef> = HashMap::new();
            let mut path = CGPathCreateMutable();

            let reset_ctm_on_cg = |ctx: *mut c_void, stack_len: usize, ctm: CGAffineTransform| {
                // Keep clip states intact while replacing CTM: invert current CTM if invertible, else identity fallback.
                let _ = stack_len;
                let _ = (ctx, ctm);
            };
            let _ = reset_ctm_on_cg;

            for cmd in cmds {
                let Some(arr) = cmd.as_array() else { continue };
                let Some(op) = arr.first().and_then(|v| v.as_str()) else { continue };
                let f = |i: usize| arr.get(i).and_then(|v| v.as_f64()).unwrap_or(0.0);

                match op {
                    "save" => {
                        CGContextSaveGState(ctx);
                        stack.push(st.clone());
                    }
                    "restore" => {
                        if let Some(prev) = stack.pop() {
                            CGContextRestoreGState(ctx);
                            st = prev;
                        }
                    }
                    "translate" => {
                        let (tx, ty) = (f(1), f(2));
                        CGContextTranslateCTM(ctx, tx, ty);
                        st.ctm = concat_ctm(st.ctm, CGAffineTransform { a: 1.0, b: 0.0, c: 0.0, d: 1.0, tx, ty });
                    }
                    "scale" => {
                        let (sx, sy) = (f(1), f(2));
                        CGContextScaleCTM(ctx, sx, sy);
                        st.ctm = concat_ctm(st.ctm, CGAffineTransform { a: sx, b: 0.0, c: 0.0, d: sy, tx: 0.0, ty: 0.0 });
                    }
                    "rotate" => {
                        let ang = f(1);
                        CGContextRotateCTM(ctx, ang);
                        let (s, c) = ang.sin_cos();
                        st.ctm = concat_ctm(st.ctm, CGAffineTransform { a: c, b: s, c: -s, d: c, tx: 0.0, ty: 0.0 });
                    }
                    "transform" => {
                        let m = CGAffineTransform { a: f(1), b: f(2), c: f(3), d: f(4), tx: f(5), ty: f(6) };
                        CGContextConcatCTM(ctx, m);
                        st.ctm = concat_ctm(st.ctm, m);
                    }
                    "setTransform" => {
                        let det = st.ctm.a * st.ctm.d - st.ctm.b * st.ctm.c;
                        if det.abs() > 1e-12 {
                            let inv = CGAffineTransform {
                                a: st.ctm.d / det,
                                b: -st.ctm.b / det,
                                c: -st.ctm.c / det,
                                d: st.ctm.a / det,
                                tx: (st.ctm.c * st.ctm.ty - st.ctm.d * st.ctm.tx) / det,
                                ty: (st.ctm.b * st.ctm.tx - st.ctm.a * st.ctm.ty) / det,
                            };
                            CGContextConcatCTM(ctx, inv);
                        }
                        let m = CGAffineTransform { a: f(1), b: f(2), c: f(3), d: f(4), tx: f(5), ty: f(6) };
                        CGContextConcatCTM(ctx, m);
                        st.ctm = m;
                    }
                    "fillStyle" => {
                        if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                            st.fill = Paint::Solid(parse_css_color(s));
                        } else if let Some(gid) = arr.get(1).and_then(|v| v.get("grad")).and_then(|v| v.as_u64()) {
                            st.fill = Paint::Grad(gid as u32);
                        }
                    }
                    "strokeStyle" => {
                        if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                            st.stroke = Paint::Solid(parse_css_color(s));
                        } else if let Some(gid) = arr.get(1).and_then(|v| v.get("grad")).and_then(|v| v.as_u64()) {
                            st.stroke = Paint::Grad(gid as u32);
                        }
                    }
                    "linearGrad" => {
                        let id = arr.get(1).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                        let stops = parse_grad_stops(arr.get(6));
                        grads.insert(id, GradDef { linear: true, coords: [f(2), f(3), f(4), f(5), 0.0, 0.0], stops });
                    }
                    "radialGrad" => {
                        let id = arr.get(1).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                        let stops = parse_grad_stops(arr.get(8));
                        grads.insert(id, GradDef { linear: false, coords: [f(2), f(3), f(4), f(5), f(6), f(7)], stops });
                    }
                    "globalAlpha" => st.alpha = f(1).clamp(0.0, 1.0),
                    "globalCompositeOperation" => {
                        if let Some(m) = arr.get(1).and_then(|v| v.as_str()) {
                            st.blend = blend_mode(m);
                        }
                    }
                    "lineWidth" => {
                        let w = f(1);
                        if w.is_finite() && w > 0.0 {
                            st.line_width = w;
                        }
                    }
                    "lineCap" => {
                        st.line_cap = match arr.get(1).and_then(|v| v.as_str()).unwrap_or("butt") {
                            "round" => 1,
                            "square" => 2,
                            _ => 0,
                        };
                    }
                    "lineJoin" => {
                        st.line_join = match arr.get(1).and_then(|v| v.as_str()).unwrap_or("miter") {
                            "round" => 1,
                            "bevel" => 2,
                            _ => 0,
                        };
                    }
                    "miterLimit" => {
                        let m = f(1);
                        if m.is_finite() && m > 0.0 {
                            st.miter_limit = m;
                        }
                    }
                    "setLineDash" => {
                        st.dash = arr
                            .get(1)
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_f64()).filter(|&x| x >= 0.0 && x.is_finite()).collect())
                            .unwrap_or_default();
                    }
                    "lineDashOffset" => st.dash_offset = f(1),
                    "shadowColor" => {
                        if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                            st.shadow_color = parse_css_color(s);
                        }
                    }
                    "shadowBlur" => st.shadow_blur = f(1).max(0.0),
                    "shadowOffsetX" => st.shadow_x = f(1),
                    "shadowOffsetY" => st.shadow_y = f(1),
                    "font" => {
                        if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                            st.font = parse_css_font(s);
                        }
                    }
                    "textAlign" => {
                        if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                            st.text_align = s.to_string();
                        }
                    }
                    "textBaseline" => {
                        if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                            st.text_baseline = s.to_string();
                        }
                    }
                    "clearRect" => {
                        CGContextClearRect(ctx, CGRect { origin: CGPoint { x: f(1), y: f(2) }, size: CGSize { width: f(3), height: f(4) } });
                    }
                    "fillRect" => {
                        let r = CGRect { origin: CGPoint { x: f(1), y: f(2) }, size: CGSize { width: f(3), height: f(4) } };
                        CGContextSaveGState(ctx);
                        apply_common_state(ctx, &st, height as f64);
                        match &st.fill {
                            Paint::Solid(c) => {
                                CGContextSetRGBFillColor(ctx, c[0], c[1], c[2], c[3]);
                                CGContextFillRect(ctx, r);
                            }
                            Paint::Grad(gid) => {
                                if let Some(g) = grads.get(gid) {
                                    CGContextBeginPath(ctx);
                                    let p = CGPathCreateMutable();
                                    CGPathAddRect(p, ptr::null(), r);
                                    CGContextAddPath(ctx, p);
                                    CFRelease(p);
                                    CGContextClip(ctx);
                                    draw_gradient(ctx, space, g);
                                }
                            }
                        }
                        CGContextRestoreGState(ctx);
                    }
                    "strokeRect" => {
                        let r = CGRect { origin: CGPoint { x: f(1), y: f(2) }, size: CGSize { width: f(3), height: f(4) } };
                        CGContextSaveGState(ctx);
                        apply_common_state(ctx, &st, height as f64);
                        match &st.stroke {
                            Paint::Solid(c) => {
                                CGContextSetRGBStrokeColor(ctx, c[0], c[1], c[2], c[3]);
                                CGContextStrokeRect(ctx, r);
                            }
                            Paint::Grad(gid) => {
                                if let Some(g) = grads.get(gid) {
                                    let p = CGPathCreateMutable();
                                    CGPathAddRect(p, ptr::null(), r);
                                    CGContextBeginPath(ctx);
                                    CGContextAddPath(ctx, p);
                                    CFRelease(p);
                                    CGContextReplacePathWithStrokedPath(ctx);
                                    if !CGContextIsPathEmpty(ctx) {
                                        CGContextClip(ctx);
                                        draw_gradient(ctx, space, g);
                                    }
                                }
                            }
                        }
                        CGContextRestoreGState(ctx);
                    }
                    "beginPath" => {
                        CFRelease(path);
                        path = CGPathCreateMutable();
                    }
                    "closePath" => {
                        if !CGPathIsEmpty(path) {
                            CGPathCloseSubpath(path);
                        }
                    }
                    "moveTo" => CGPathMoveToPoint(path, &st.ctm, f(1), f(2)),
                    "lineTo" => {
                        if CGPathIsEmpty(path) {
                            CGPathMoveToPoint(path, &st.ctm, f(1), f(2));
                        } else {
                            CGPathAddLineToPoint(path, &st.ctm, f(1), f(2));
                        }
                    }
                    "quadraticCurveTo" => {
                        if CGPathIsEmpty(path) {
                            CGPathMoveToPoint(path, &st.ctm, f(1), f(2));
                        }
                        CGPathAddQuadCurveToPoint(path, &st.ctm, f(1), f(2), f(3), f(4));
                    }
                    "bezierCurveTo" => {
                        if CGPathIsEmpty(path) {
                            CGPathMoveToPoint(path, &st.ctm, f(1), f(2));
                        }
                        CGPathAddCurveToPoint(path, &st.ctm, f(1), f(2), f(3), f(4), f(5), f(6));
                    }
                    "arc" => {
                        let (x, y, r, start, end) = (f(1), f(2), f(3), f(4), f(5));
                        let ccw = arr.get(6).and_then(|v| v.as_bool()).unwrap_or(false);
                        if r >= 0.0 {
                            // Note: our root CTM is Y-flipped, so in user space +angle is clockwise (matching HTML5 Canvas);
                            // CGPathAddArc's `clockwise` parameter is in unflipped math space, so `clockwise = ccw`.
                            CGPathAddArc(path, &st.ctm, x, y, r, start, end, ccw);
                        }
                    }
                    "ellipse" => {
                        let (x, y, rx, ry, rot, start, end) = (f(1), f(2), f(3), f(4), f(5), f(6), f(7));
                        let ccw = arr.get(8).and_then(|v| v.as_bool()).unwrap_or(false);
                        if rx > 0.0 && ry > 0.0 {
                            let (sr, cr) = rot.sin_cos();
                            let local = CGAffineTransform { a: rx * cr, b: rx * sr, c: -ry * sr, d: ry * cr, tx: x, ty: y };
                            let full = concat_ctm(st.ctm, local);
                            CGPathAddArc(path, &full, 0.0, 0.0, 1.0, start, end, ccw);
                        }
                    }
                    "arcTo" => {
                        if f(5) >= 0.0 {
                            CGPathAddArcToPoint(path, &st.ctm, f(1), f(2), f(3), f(4), f(5));
                        }
                    }
                    "rect" => {
                        CGPathAddRect(path, &st.ctm, CGRect { origin: CGPoint { x: f(1), y: f(2) }, size: CGSize { width: f(3), height: f(4) } });
                    }
                    "roundRect" => {
                        add_round_rect(path, &st.ctm, f(1), f(2), f(3), f(4), arr.get(5));
                    }
                    "fill" => {
                        if !CGPathIsEmpty(path) {
                            let evenodd = arr.get(1).and_then(|v| v.as_str()) == Some("evenodd");
                            CGContextSaveGState(ctx);
                            // Path points were transformed by `st.ctm` when added: reset CTM to root device flip while drawing `path`.
                            reset_to_device_space(ctx, &st.ctm);
                            apply_common_state(ctx, &st, height as f64);
                            CGContextBeginPath(ctx);
                            let copy = CGPathCreateMutableCopy(path);
                            CGContextAddPath(ctx, copy);
                            CFRelease(copy);
                            match &st.fill {
                                Paint::Solid(c) => {
                                    CGContextSetRGBFillColor(ctx, c[0], c[1], c[2], c[3]);
                                    if evenodd {
                                        CGContextEOFillPath(ctx);
                                    } else {
                                        CGContextFillPath(ctx);
                                    }
                                }
                                Paint::Grad(gid) => {
                                    if let Some(g) = grads.get(gid) {
                                        if evenodd {
                                            CGContextEOClip(ctx);
                                        } else {
                                            CGContextClip(ctx);
                                        }
                                        CGContextConcatCTM(ctx, st.ctm);
                                        draw_gradient(ctx, space, g);
                                    }
                                }
                            }
                            CGContextRestoreGState(ctx);
                        }
                    }
                    "stroke" => {
                        if !CGPathIsEmpty(path) {
                            CGContextSaveGState(ctx);
                            reset_to_device_space(ctx, &st.ctm);
                            apply_common_state(ctx, &st, height as f64);
                            CGContextBeginPath(ctx);
                            let copy = CGPathCreateMutableCopy(path);
                            CGContextAddPath(ctx, copy);
                            CFRelease(copy);
                            match &st.stroke {
                                Paint::Solid(c) => {
                                    CGContextSetRGBStrokeColor(ctx, c[0], c[1], c[2], c[3]);
                                    CGContextStrokePath(ctx);
                                }
                                Paint::Grad(gid) => {
                                    if let Some(g) = grads.get(gid) {
                                        CGContextReplacePathWithStrokedPath(ctx);
                                        if !CGContextIsPathEmpty(ctx) {
                                            CGContextClip(ctx);
                                            CGContextConcatCTM(ctx, st.ctm);
                                            draw_gradient(ctx, space, g);
                                        }
                                    }
                                }
                            }
                            CGContextRestoreGState(ctx);
                        }
                    }
                    "clip" => {
                        if !CGPathIsEmpty(path) {
                            let evenodd = arr.get(1).and_then(|v| v.as_str()) == Some("evenodd");
                            reset_to_device_space(ctx, &st.ctm);
                            CGContextBeginPath(ctx);
                            CGContextAddPath(ctx, path);
                            if evenodd {
                                CGContextEOClip(ctx);
                            } else {
                                CGContextClip(ctx);
                            }
                            CGContextConcatCTM(ctx, st.ctm);
                        }
                    }
                    "fillText" | "strokeText" => {
                        let text = arr.get(1).and_then(|v| v.as_str()).unwrap_or("");
                        if !text.is_empty() {
                            let (x, y) = (f(2), f(3));
                            let max_w = arr.get(4).and_then(|v| v.as_f64()).filter(|&w| w > 0.0 && w.is_finite());
                            let is_stroke = op == "strokeText";
                            let col = match if is_stroke { &st.stroke } else { &st.fill } {
                                Paint::Solid(c) => *c,
                                Paint::Grad(gid) => grads.get(gid).and_then(|g| g.stops.first()).map_or([1.0; 4], |s| s.1),
                            };
                            draw_text(ctx, &st, height as f64, text, x, y, max_w, col, is_stroke);
                        }
                    }
                    "drawImage" => {
                        // ["drawImage", sw, sh, base64_rgba, sx, sy, s_w, s_h, dx, dy, dw, dh]
                        let sw = arr.get(1).and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                        let sh = arr.get(2).and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                        if let Some(b64) = arr.get(3).and_then(|v| v.as_str()) {
                            if let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                                if sw > 0 && sh > 0 && raw.len() == sw * sh * 4 {
                                    let (sx, sy, s_w, s_h, dx, dy, dw, dh) = (f(4), f(5), f(6), f(7), f(8), f(9), f(10), f(11));
                                    draw_rgba_subimage(ctx, space, &st, height as f64, &raw, sw, sh, sx, sy, s_w, s_h, dx, dy, dw, dh);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }

            CFRelease(path);
            CFRelease(ctx);
            CFRelease(space);
        }

        // Unpremultiply RGBA8 back to straight Web-spec RGBA8.
        for px in buf.chunks_exact_mut(4) {
            let a = px[3] as u32;
            if a > 0 && a < 255 {
                px[0] = ((px[0] as u32 * 255 + a / 2) / a).min(255) as u8;
                px[1] = ((px[1] as u32 * 255 + a / 2) / a).min(255) as u8;
                px[2] = ((px[2] as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
        buf
    }

    unsafe fn reset_to_device_space(ctx: *mut c_void, ctm: &CGAffineTransform) {
        let det = ctm.a * ctm.d - ctm.b * ctm.c;
        if det.abs() > 1e-12 {
            let inv = CGAffineTransform {
                a: ctm.d / det,
                b: -ctm.b / det,
                c: -ctm.c / det,
                d: ctm.a / det,
                tx: (ctm.c * ctm.ty - ctm.d * ctm.tx) / det,
                ty: (ctm.b * ctm.tx - ctm.a * ctm.ty) / det,
            };
            CGContextConcatCTM(ctx, inv);
        }
    }

    unsafe fn add_round_rect(path: *mut c_void, ctm: &CGAffineTransform, x: f64, y: f64, w: f64, h: f64, radii: Option<&Value>) {
        if w == 0.0 || h == 0.0 {
            return;
        }
        let mut r = [0.0f64; 8];
        if let Some(arr) = radii.and_then(|v| v.as_array()) {
            if arr.len() == 8 {
                for (i, slot) in r.iter_mut().enumerate() {
                    *slot = arr[i].as_f64().unwrap_or(0.0).max(0.0);
                }
            } else if let Some(v) = arr.first().and_then(|v| v.as_f64()) {
                r = [v.max(0.0); 8];
            }
        } else if let Some(v) = radii.and_then(|v| v.as_f64()) {
            r = [v.max(0.0); 8];
        }
        let aw = w.abs();
        let ah = h.abs();
        let scale = [
            aw / (r[0] + r[2]).max(aw),
            ah / (r[3] + r[5]).max(ah),
            aw / (r[4] + r[6]).max(aw),
            ah / (r[7] + r[1]).max(ah),
        ]
        .into_iter()
        .fold(1.0f64, f64::min);
        for v in &mut r {
            *v *= scale;
        }
        let (x0, x1) = if w >= 0.0 { (x, x + w) } else { (x + w, x) };
        let (y0, y1) = if h >= 0.0 { (y, y + h) } else { (y + h, y) };
        CGPathMoveToPoint(path, ctm, x0 + r[0], y0);
        CGPathAddLineToPoint(path, ctm, x1 - r[2], y0);
        if r[2] > 0.0 || r[3] > 0.0 {
            CGPathAddArcToPoint(path, ctm, x1, y0, x1, y0 + r[3], r[2].min(r[3]));
        }
        CGPathAddLineToPoint(path, ctm, x1, y1 - r[5]);
        if r[4] > 0.0 || r[5] > 0.0 {
            CGPathAddArcToPoint(path, ctm, x1, y1, x1 - r[4], y1, r[4].min(r[5]));
        }
        CGPathAddLineToPoint(path, ctm, x0 + r[6], y1);
        if r[6] > 0.0 || r[7] > 0.0 {
            CGPathAddArcToPoint(path, ctm, x0, y1, x0, y1 - r[7], r[6].min(r[7]));
        }
        CGPathAddLineToPoint(path, ctm, x0, y0 + r[1]);
        if r[0] > 0.0 || r[1] > 0.0 {
            CGPathAddArcToPoint(path, ctm, x0, y0, x0 + r[0], y0, r[0].min(r[1]));
        }
        CGPathCloseSubpath(path);
    }

    fn parse_grad_stops(v: Option<&Value>) -> Vec<(f64, [f64; 4])> {
        v.and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let pair = item.as_array()?;
                        Some((pair.first()?.as_f64()?.clamp(0.0, 1.0), parse_css_color(pair.get(1)?.as_str()?)))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn draw_text(
        ctx: *mut c_void,
        st: &DrawState,
        height: f64,
        text: &str,
        x: f64,
        y: f64,
        max_w: Option<f64>,
        col: [f64; 4],
        is_stroke: bool,
    ) {
        let ct = create_ct_font(&st.font);
        let s = cf_str(text);
        let cg_col = CGColorCreateSRGB(col[0], col[1], col[2], col[3]);
        let stroke_pct = (st.line_width / st.font.size.max(1.0)) * 100.0;
        let sw_num = cf_f64(stroke_pct);
        let (keys, vals, count): ([*const c_void; 3], [*const c_void; 3], isize) = if is_stroke {
            (
                [kCTFontAttributeName, kCTStrokeColorAttributeName, kCTStrokeWidthAttributeName],
                [ct, cg_col, sw_num],
                3,
            )
        } else {
            (
                [kCTFontAttributeName, kCTForegroundColorAttributeName, ptr::null()],
                [ct, cg_col, ptr::null()],
                2,
            )
        };
        let attrs = CFDictionaryCreate(
            ptr::null(),
            keys.as_ptr(),
            vals.as_ptr(),
            count,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        );
        let astr = CFAttributedStringCreate(ptr::null(), s, attrs);
        let line = CTLineCreateWithAttributedString(astr);
        let mut asc = 0.0;
        let mut desc = 0.0;
        let mut lead = 0.0;
        let width = CTLineGetTypographicBounds(line, &mut asc, &mut desc, &mut lead).max(0.0);

        let eff_w = max_w.map_or(width, |mw| width.min(mw));
        let pen_x = match st.text_align.as_str() {
            "center" => x - eff_w * 0.5,
            "right" | "end" => x - eff_w,
            _ => x,
        };
        let pen_y = match st.text_baseline.as_str() {
            "top" | "hanging" => y + asc,
            "middle" => y + (asc - desc) * 0.5,
            "bottom" | "ideographic" => y - desc,
            _ => y,
        };

        CGContextSaveGState(ctx);
        apply_common_state(ctx, st, height);
        if let Some(mw) = max_w {
            if width > mw && width > 1e-6 {
                CGContextTranslateCTM(ctx, pen_x, pen_y);
                CGContextScaleCTM(ctx, mw / width, 1.0);
                CGContextTranslateCTM(ctx, -pen_x, -pen_y);
            }
        }
        // Flip glyph y-axis back upright inside our Y-down canvas coordinate space.
        CGContextSetTextMatrix(ctx, CGAffineTransform { a: 1.0, b: 0.0, c: 0.0, d: -1.0, tx: 0.0, ty: 0.0 });
        CGContextSetTextPosition(ctx, pen_x, pen_y);
        CTLineDraw(line, ctx);
        CGContextRestoreGState(ctx);

        CFRelease(line);
        CFRelease(astr);
        CFRelease(attrs);
        CFRelease(sw_num);
        CFRelease(cg_col);
        CFRelease(s);
        CFRelease(ct);
        let _ = CFRetain;
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn draw_rgba_subimage(
        ctx: *mut c_void,
        space: *const c_void,
        st: &DrawState,
        height: f64,
        raw: &[u8],
        sw: usize,
        sh: usize,
        sx: f64,
        sy: f64,
        s_w: f64,
        s_h: f64,
        dx: f64,
        dy: f64,
        dw: f64,
        dh: f64,
    ) {
        if s_w <= 0.0 || s_h <= 0.0 || dw == 0.0 || dh == 0.0 {
            return;
        }
        let x0 = (sx.floor() as isize).clamp(0, sw as isize - 1) as usize;
        let y0 = (sy.floor() as isize).clamp(0, sh as isize - 1) as usize;
        let x1 = ((sx + s_w).ceil() as isize).clamp(x0 as isize + 1, sw as isize) as usize;
        let y1 = ((sy + s_h).ceil() as isize).clamp(y0 as isize + 1, sh as isize) as usize;
        let cw = x1 - x0;
        let ch = y1 - y0;
        let mut premul = vec![0u8; cw * ch * 4];
        for row in 0..ch {
            for col in 0..cw {
                let si = ((y0 + row) * sw + (x0 + col)) * 4;
                let di = (row * cw + col) * 4;
                let a = raw[si + 3] as u32;
                premul[di] = ((raw[si] as u32 * a + 127) / 255) as u8;
                premul[di + 1] = ((raw[si + 1] as u32 * a + 127) / 255) as u8;
                premul[di + 2] = ((raw[si + 2] as u32 * a + 127) / 255) as u8;
                premul[di + 3] = raw[si + 3];
            }
        }
        let cf_data = CFDataCreate(ptr::null(), premul.as_ptr(), premul.len() as isize);
        let provider = CGDataProviderCreateWithCFData(cf_data);
        let img = CGImageCreate(cw, ch, 8, 32, cw * 4, space, PREMUL_LAST, provider, ptr::null(), true, 0);
        if !img.is_null() {
            CGContextSaveGState(ctx);
            apply_common_state(ctx, st, height);
            // CGContextDrawImage draws upright in Y-up coordinates, so flip locally around destination rect.
            CGContextTranslateCTM(ctx, dx, dy + dh);
            CGContextScaleCTM(ctx, 1.0, -1.0);
            CGContextDrawImage(ctx, CGRect { origin: CGPoint { x: 0.0, y: 0.0 }, size: CGSize { width: dw, height: dh } }, img);
            CGContextRestoreGState(ctx);
            CFRelease(img);
        }
        CFRelease(provider);
        CFRelease(cf_data);
    }
}

// ================================================================================================
// Portable software rasterizer (Linux / Windows / headless CI)
// ================================================================================================

#[cfg(any(not(target_os = "macos"), test))]
mod portable {
    use super::{parse_css_color, parse_css_font, ParsedFont};
    use base64::Engine;
    use serde_json::Value;
    use std::collections::HashMap;

    pub fn measure_text(font: &ParsedFont, text: &str) -> f64 {
        let unit = font.size * 0.56;
        text.chars()
            .map(|c| if c.is_ascii() { unit } else { font.size * 0.96 })
            .sum()
    }

    #[derive(Clone, Copy)]
    struct Mat2D {
        a: f64,
        b: f64,
        c: f64,
        d: f64,
        tx: f64,
        ty: f64,
    }

    impl Mat2D {
        const ID: Self = Self { a: 1.0, b: 0.0, c: 0.0, d: 1.0, tx: 0.0, ty: 0.0 };
        fn mul(self, m: Self) -> Self {
            Self {
                a: m.a * self.a + m.b * self.c,
                b: m.a * self.b + m.b * self.d,
                c: m.c * self.a + m.d * self.c,
                d: m.c * self.b + m.d * self.d,
                tx: m.tx * self.a + m.ty * self.c + self.tx,
                ty: m.tx * self.b + m.ty * self.d + self.ty,
            }
        }
        fn apply(self, x: f64, y: f64) -> (f64, f64) {
            (self.a * x + self.c * y + self.tx, self.b * x + self.d * y + self.ty)
        }
        fn invert(self) -> Option<Self> {
            let det = self.a * self.d - self.b * self.c;
            if det.abs() < 1e-12 {
                return None;
            }
            Some(Self {
                a: self.d / det,
                b: -self.b / det,
                c: -self.c / det,
                d: self.a / det,
                tx: (self.c * self.ty - self.d * self.tx) / det,
                ty: (self.b * self.tx - self.a * self.ty) / det,
            })
        }
    }

    #[derive(Clone)]
    enum Paint {
        Solid([f64; 4]),
        Grad(u32),
    }

    #[derive(Clone)]
    struct GradDef {
        linear: bool,
        coords: [f64; 6],
        stops: Vec<(f64, [f64; 4])>,
    }

    impl GradDef {
        fn sample(&self, ux: f64, uy: f64) -> [f64; 4] {
            if self.stops.is_empty() {
                return [0.0; 4];
            }
            let t = if self.linear {
                let (dx, dy) = (self.coords[2] - self.coords[0], self.coords[3] - self.coords[1]);
                let l2 = dx * dx + dy * dy;
                if l2 < 1e-9 {
                    0.0
                } else {
                    (((ux - self.coords[0]) * dx + (uy - self.coords[1]) * dy) / l2).clamp(0.0, 1.0)
                }
            } else {
                let d = (ux - self.coords[3]).hypot(uy - self.coords[4]);
                let span = (self.coords[5] - self.coords[2]).max(1e-6);
                ((d - self.coords[2]) / span).clamp(0.0, 1.0)
            };
            if t <= self.stops[0].0 {
                return self.stops[0].1;
            }
            for w in self.stops.windows(2) {
                if t <= w[1].0 {
                    let f = ((t - w[0].0) / (w[1].0 - w[0].0).max(1e-6)).clamp(0.0, 1.0);
                    return [
                        w[0].1[0] + (w[1].1[0] - w[0].1[0]) * f,
                        w[0].1[1] + (w[1].1[1] - w[0].1[1]) * f,
                        w[0].1[2] + (w[1].1[2] - w[0].1[2]) * f,
                        w[0].1[3] + (w[1].1[3] - w[0].1[3]) * f,
                    ];
                }
            }
            self.stops.last().unwrap().1
        }
    }

    #[derive(Clone)]
    struct State {
        ctm: Mat2D,
        fill: Paint,
        stroke: Paint,
        alpha: f64,
        line_width: f64,
        font: ParsedFont,
        text_align: String,
        text_baseline: String,
        clip: [f64; 4],
    }

    fn blend_over(dst: &mut [u8], src: [f64; 4], alpha: f64) {
        let sa = (src[3] * alpha).clamp(0.0, 1.0);
        if sa <= 0.0 {
            return;
        }
        let da = dst[3] as f64 / 255.0;
        let out_a = sa + da * (1.0 - sa);
        if out_a <= 1e-6 {
            return;
        }
        for k in 0..3 {
            let dc = dst[k] as f64 / 255.0;
            let oc = (src[k] * sa + dc * da * (1.0 - sa)) / out_a;
            dst[k] = (oc.clamp(0.0, 1.0) * 255.0).round() as u8;
        }
        dst[3] = (out_a.clamp(0.0, 1.0) * 255.0).round() as u8;
    }

    fn eval_paint(paint: &Paint, grads: &HashMap<u32, GradDef>, inv: Option<Mat2D>, px: f64, py: f64) -> [f64; 4] {
        match paint {
            Paint::Solid(c) => *c,
            Paint::Grad(id) => {
                let Some(g) = grads.get(id) else { return [0.0; 4] };
                let (ux, uy) = inv.map_or((px, py), |m| m.apply(px, py));
                g.sample(ux, uy)
            }
        }
    }

    fn fill_polys(
        buf: &mut [u8],
        w: u32,
        h: u32,
        polys: &[Vec<(f64, f64)>],
        evenodd: bool,
        st: &State,
        grads: &HashMap<u32, GradDef>,
    ) {
        if polys.is_empty() {
            return;
        }
        let mut x0 = st.clip[0];
        let mut y0 = st.clip[1];
        let mut x1 = st.clip[2];
        let mut y1 = st.clip[3];
        let mut bx0 = f64::INFINITY;
        let mut by0 = f64::INFINITY;
        let mut bx1 = f64::NEG_INFINITY;
        let mut by1 = f64::NEG_INFINITY;
        for p in polys {
            for &(x, y) in p {
                bx0 = bx0.min(x);
                by0 = by0.min(y);
                bx1 = bx1.max(x);
                by1 = by1.max(y);
            }
        }
        if !bx0.is_finite() {
            return;
        }
        x0 = x0.max(bx0.floor()).max(0.0);
        y0 = y0.max(by0.floor()).max(0.0);
        x1 = x1.min(bx1.ceil()).min(w as f64);
        y1 = y1.min(by1.ceil()).min(h as f64);
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let inv = st.ctm.invert();
        let (ix0, iy0, ix1, iy1) = (x0 as u32, y0 as u32, x1 as u32, y1 as u32);
        // 2x2 supersampled scanline winding / parity test. A pixel's four samples are counted before it is blended,
        // once: blended a row of samples at a time, a pixel the path covers whole came out 3/4 opaque.
        let crossings = |sy: f64| -> Vec<(f64, i32)> {
            let mut xs: Vec<(f64, i32)> = Vec::new();
            for p in polys.iter().filter(|p| p.len() >= 2) {
                for i in 0..p.len() {
                    let (ax, ay) = p[i];
                    let (bx, by) = p[(i + 1) % p.len()];
                    if (ay <= sy && by > sy) || (by <= sy && ay > sy) {
                        let t = (sy - ay) / (by - ay);
                        xs.push((ax + t * (bx - ax), if by > ay { 1 } else { -1 }));
                    }
                }
            }
            xs.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
            xs
        };
        let inside = |xs: &[(f64, i32)], sx: f64| -> bool {
            let left = xs.iter().take_while(|c| c.0 <= sx);
            if evenodd { left.count() & 1 == 1 } else { left.map(|c| c.1).sum::<i32>() != 0 }
        };
        for py in iy0..iy1 {
            let rows = [crossings(py as f64 + 0.25), crossings(py as f64 + 0.75)];
            if rows.iter().all(Vec::is_empty) {
                continue;
            }
            for px in ix0..ix1 {
                let hits = rows.iter().flat_map(|xs| [0.25, 0.75].map(|sub_x| inside(xs, px as f64 + sub_x))).filter(|&hit| hit).count();
                if hits > 0 {
                    let col = eval_paint(&st.fill, grads, inv, px as f64 + 0.5, py as f64 + 0.5);
                    let off = ((py * w + px) * 4) as usize;
                    blend_over(&mut buf[off..off + 4], col, st.alpha * hits as f64 * 0.25);
                }
            }
        }
    }

    fn stroke_polys(
        buf: &mut [u8],
        w: u32,
        h: u32,
        polys: &[(Vec<(f64, f64)>, bool)],
        st: &State,
        grads: &HashMap<u32, GradDef>,
    ) {
        let half = (st.line_width * 0.5 * (st.ctm.a.hypot(st.ctm.b) + st.ctm.c.hypot(st.ctm.d)) * 0.5).max(0.5);
        let inv = st.ctm.invert();
        // The stroke's coverage of a pixel is its nearest segment's, and the pixel is blended once: where two segments
        // both reach (every joint, most of a curve's short segments) a translucent stroke is not drawn twice. Each
        // segment visits its own box only, so the work follows the stroke's area and not its bounds'.
        let segs: Vec<(f64, f64, f64, f64)> = polys
            .iter()
            .filter(|(pts, _)| pts.len() >= 2)
            .flat_map(|(pts, closed)| {
                let n = if *closed { pts.len() } else { pts.len() - 1 };
                (0..n).map(move |i| (pts[i].0, pts[i].1, pts[(i + 1) % pts.len()].0, pts[(i + 1) % pts.len()].1))
            })
            .filter(|s| s.0.is_finite() && s.1.is_finite() && s.2.is_finite() && s.3.is_finite())
            .collect();
        let pad = half + 1.0;
        let (cx0, cy0) = (st.clip[0].max(0.0), st.clip[1].max(0.0));
        let (cx1, cy1) = (st.clip[2].min(w as f64), st.clip[3].min(h as f64));
        // (A box in pixels, clipped: x0, y0, x1, y1, empty when a first is not below its second.)
        let clipped = |x0: f64, y0: f64, x1: f64, y1: f64| -> (u32, u32, u32, u32) {
            ((x0 - pad).floor().max(cx0) as u32, (y0 - pad).floor().max(cy0) as u32, (x1 + pad).ceil().min(cx1).max(0.0) as u32, (y1 + pad).ceil().min(cy1).max(0.0) as u32)
        };
        let bounds = segs.iter().fold((f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY), |b, s| {
            (b.0.min(s.0.min(s.2)), b.1.min(s.1.min(s.3)), b.2.max(s.0.max(s.2)), b.3.max(s.1.max(s.3)))
        });
        if segs.is_empty() {
            return;
        }
        let (ix0, iy0, ix1, iy1) = clipped(bounds.0, bounds.1, bounds.2, bounds.3);
        if ix1 <= ix0 || iy1 <= iy0 {
            return;
        }
        let bw = (ix1 - ix0) as usize;
        let mut cover = vec![0u8; bw * (iy1 - iy0) as usize];
        for &(ax, ay, bx, by) in &segs {
            let (sx0, sy0, sx1, sy1) = clipped(ax.min(bx), ay.min(by), ax.max(bx), ay.max(by));
            let (vx, vy) = (bx - ax, by - ay);
            let l2 = vx * vx + vy * vy;
            for py in sy0..sy1 {
                for px in sx0..sx1 {
                    let (cx, cy) = (px as f64 + 0.5, py as f64 + 0.5);
                    let t = if l2 > 1e-9 { (((cx - ax) * vx + (cy - ay) * vy) / l2).clamp(0.0, 1.0) } else { 0.0 };
                    let d = (cx - (ax + t * vx)).hypot(cy - (ay + t * vy));
                    let c = ((half + 0.5 - d).clamp(0.0, 1.0) * 255.0).round() as u8;
                    let at = &mut cover[(py - iy0) as usize * bw + (px - ix0) as usize];
                    *at = (*at).max(c);
                }
            }
        }
        for py in iy0..iy1 {
            for px in ix0..ix1 {
                let c = cover[(py - iy0) as usize * bw + (px - ix0) as usize];
                if c > 0 {
                    let col = eval_paint(&st.stroke, grads, inv, px as f64 + 0.5, py as f64 + 0.5);
                    let off = ((py * w + px) * 4) as usize;
                    blend_over(&mut buf[off..off + 4], col, st.alpha * c as f64 / 255.0);
                }
            }
        }
    }

    // Compact 5x7 ASCII glyph bitmaps (0x20..=0x7E) so portable headless builds draw legible labels & numbers.
    fn glyph_5x7(ch: char) -> [u8; 7] {
        match ch {
            '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
            '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
            '2' => [0x0E, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1F],
            '3' => [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E],
            '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
            '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
            '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
            '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
            '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
            '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
            'A' | 'a' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
            'B' | 'b' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
            'C' | 'c' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
            'D' | 'd' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
            'E' | 'e' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
            'F' | 'f' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
            'G' | 'g' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
            'H' | 'h' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
            'I' | 'i' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
            'J' | 'j' => [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C],
            'K' | 'k' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
            'L' | 'l' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
            'M' | 'm' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
            'N' | 'n' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
            'O' | 'o' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
            'P' | 'p' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
            'Q' | 'q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
            'R' | 'r' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
            'S' | 's' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
            'T' | 't' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
            'U' | 'u' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
            'V' | 'v' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
            'W' | 'w' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
            'X' | 'x' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
            'Y' | 'y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
            'Z' | 'z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
            ':' => [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
            '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
            '-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
            '+' => [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00],
            '/' => [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
            '%' => [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
            ' ' => [0; 7],
            _ => [0x1F, 0x11, 0x15, 0x15, 0x15, 0x11, 0x1F],
        }
    }

    pub fn rasterize(width: u32, height: u32, base: Option<&[u8]>, cmds: &[Value]) -> Vec<u8> {
        let len = (width as usize) * (height as usize) * 4;
        let mut buf = vec![0u8; len];
        if let Some(src) = base.filter(|b| b.len() == len) {
            buf.copy_from_slice(src);
        }
        let mut st = State {
            ctm: Mat2D::ID,
            fill: Paint::Solid([0.0, 0.0, 0.0, 1.0]),
            stroke: Paint::Solid([0.0, 0.0, 0.0, 1.0]),
            alpha: 1.0,
            line_width: 1.0,
            font: parse_css_font("10px sans-serif"),
            text_align: "start".into(),
            text_baseline: "alphabetic".into(),
            clip: [0.0, 0.0, width as f64, height as f64],
        };
        let mut stack: Vec<State> = Vec::new();
        let mut grads: HashMap<u32, GradDef> = HashMap::new();
        let mut subpaths: Vec<(Vec<(f64, f64)>, bool)> = Vec::new();

        for cmd in cmds {
            let Some(arr) = cmd.as_array() else { continue };
            let Some(op) = arr.first().and_then(|v| v.as_str()) else { continue };
            let f = |i: usize| arr.get(i).and_then(|v| v.as_f64()).unwrap_or(0.0);
            match op {
                "save" => stack.push(st.clone()),
                "restore" => {
                    if let Some(prev) = stack.pop() {
                        st = prev;
                    }
                }
                "translate" => st.ctm = st.ctm.mul(Mat2D { a: 1.0, b: 0.0, c: 0.0, d: 1.0, tx: f(1), ty: f(2) }),
                "scale" => st.ctm = st.ctm.mul(Mat2D { a: f(1), b: 0.0, c: 0.0, d: f(2), tx: 0.0, ty: 0.0 }),
                "rotate" => {
                    let (s, c) = f(1).sin_cos();
                    st.ctm = st.ctm.mul(Mat2D { a: c, b: s, c: -s, d: c, tx: 0.0, ty: 0.0 });
                }
                "transform" => st.ctm = st.ctm.mul(Mat2D { a: f(1), b: f(2), c: f(3), d: f(4), tx: f(5), ty: f(6) }),
                "setTransform" => st.ctm = Mat2D { a: f(1), b: f(2), c: f(3), d: f(4), tx: f(5), ty: f(6) },
                "fillStyle" => {
                    if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                        st.fill = Paint::Solid(parse_css_color(s));
                    } else if let Some(gid) = arr.get(1).and_then(|v| v.get("grad")).and_then(|v| v.as_u64()) {
                        st.fill = Paint::Grad(gid as u32);
                    }
                }
                "strokeStyle" => {
                    if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                        st.stroke = Paint::Solid(parse_css_color(s));
                    } else if let Some(gid) = arr.get(1).and_then(|v| v.get("grad")).and_then(|v| v.as_u64()) {
                        st.stroke = Paint::Grad(gid as u32);
                    }
                }
                "linearGrad" => {
                    let id = arr.get(1).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                    let mut stops = parse_stops(arr.get(6));
                    stops.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
                    grads.insert(id, GradDef { linear: true, coords: [f(2), f(3), f(4), f(5), 0.0, 0.0], stops });
                }
                "radialGrad" => {
                    let id = arr.get(1).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                    let mut stops = parse_stops(arr.get(8));
                    stops.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
                    grads.insert(id, GradDef { linear: false, coords: [f(2), f(3), f(4), f(5), f(6), f(7)], stops });
                }
                "globalAlpha" => st.alpha = f(1).clamp(0.0, 1.0),
                "lineWidth" => {
                    if f(1) > 0.0 {
                        st.line_width = f(1);
                    }
                }
                "font" => {
                    if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                        st.font = parse_css_font(s);
                    }
                }
                "textAlign" => {
                    if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                        st.text_align = s.to_string();
                    }
                }
                "textBaseline" => {
                    if let Some(s) = arr.get(1).and_then(|v| v.as_str()) {
                        st.text_baseline = s.to_string();
                    }
                }
                "clearRect" => {
                    let (x, y, rw, rh) = (f(1), f(2), f(3), f(4));
                    let pts = [st.ctm.apply(x, y), st.ctm.apply(x + rw, y), st.ctm.apply(x + rw, y + rh), st.ctm.apply(x, y + rh)];
                    let ix0 = pts.iter().map(|p| p.0).fold(f64::INFINITY, f64::min).floor().max(0.0) as u32;
                    let iy0 = pts.iter().map(|p| p.1).fold(f64::INFINITY, f64::min).floor().max(0.0) as u32;
                    let ix1 = pts.iter().map(|p| p.0).fold(f64::NEG_INFINITY, f64::max).ceil().min(width as f64) as u32;
                    let iy1 = pts.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max).ceil().min(height as f64) as u32;
                    for py in iy0..iy1 {
                        for px in ix0..ix1 {
                            let off = ((py * width + px) * 4) as usize;
                            buf[off..off + 4].fill(0);
                        }
                    }
                }
                "fillRect" => {
                    let (x, y, rw, rh) = (f(1), f(2), f(3), f(4));
                    let poly = vec![st.ctm.apply(x, y), st.ctm.apply(x + rw, y), st.ctm.apply(x + rw, y + rh), st.ctm.apply(x, y + rh)];
                    fill_polys(&mut buf, width, height, &[poly], false, &st, &grads);
                }
                "strokeRect" => {
                    let (x, y, rw, rh) = (f(1), f(2), f(3), f(4));
                    let poly = vec![st.ctm.apply(x, y), st.ctm.apply(x + rw, y), st.ctm.apply(x + rw, y + rh), st.ctm.apply(x, y + rh)];
                    stroke_polys(&mut buf, width, height, &[(poly, true)], &st, &grads);
                }
                "beginPath" => subpaths.clear(),
                "closePath" => {
                    if let Some(last) = subpaths.last_mut() {
                        last.1 = true;
                    }
                }
                "moveTo" => subpaths.push((vec![st.ctm.apply(f(1), f(2))], false)),
                "lineTo" => {
                    let pt = st.ctm.apply(f(1), f(2));
                    if let Some(last) = subpaths.last_mut().filter(|l| !l.1) {
                        last.0.push(pt);
                    } else {
                        subpaths.push((vec![pt], false));
                    }
                }
                "quadraticCurveTo" => {
                    let (cx, cy, x, y) = (f(1), f(2), f(3), f(4));
                    let p1 = st.ctm.apply(cx, cy);
                    let p2 = st.ctm.apply(x, y);
                    if subpaths.is_empty() {
                        subpaths.push((vec![p1], false));
                    }
                    let p0 = *subpaths.last().unwrap().0.last().unwrap();
                    let cur = &mut subpaths.last_mut().unwrap().0;
                    for step in 1..=12 {
                        let t = step as f64 / 12.0;
                        let u = 1.0 - t;
                        cur.push((u * u * p0.0 + 2.0 * u * t * p1.0 + t * t * p2.0, u * u * p0.1 + 2.0 * u * t * p1.1 + t * t * p2.1));
                    }
                }
                "bezierCurveTo" => {
                    let p1 = st.ctm.apply(f(1), f(2));
                    let p2 = st.ctm.apply(f(3), f(4));
                    let p3 = st.ctm.apply(f(5), f(6));
                    if subpaths.is_empty() {
                        subpaths.push((vec![p1], false));
                    }
                    let p0 = *subpaths.last().unwrap().0.last().unwrap();
                    let cur = &mut subpaths.last_mut().unwrap().0;
                    for step in 1..=16 {
                        let t = step as f64 / 16.0;
                        let u = 1.0 - t;
                        cur.push((
                            u * u * u * p0.0 + 3.0 * u * u * t * p1.0 + 3.0 * u * t * t * p2.0 + t * t * t * p3.0,
                            u * u * u * p0.1 + 3.0 * u * u * t * p1.1 + 3.0 * u * t * t * p2.1 + t * t * t * p3.1,
                        ));
                    }
                }
                "arc" | "ellipse" => {
                    let (cx, cy, rx, ry, rot, a0, a1, ccw) = if op == "arc" {
                        (f(1), f(2), f(3), f(3), 0.0, f(4), f(5), arr.get(6).and_then(|v| v.as_bool()).unwrap_or(false))
                    } else {
                        (f(1), f(2), f(3), f(4), f(5), f(6), f(7), arr.get(8).and_then(|v| v.as_bool()).unwrap_or(false))
                    };
                    if rx >= 0.0 && ry >= 0.0 {
                        let mut sweep = a1 - a0;
                        if !ccw && sweep < 0.0 {
                            sweep += std::f64::consts::TAU * ((-sweep / std::f64::consts::TAU).floor() + 1.0);
                        } else if ccw && sweep > 0.0 {
                            sweep -= std::f64::consts::TAU * ((sweep / std::f64::consts::TAU).floor() + 1.0);
                        }
                        let steps = ((sweep.abs() * 12.0).ceil() as usize).clamp(8, 64);
                        let (sr, cr) = rot.sin_cos();
                        let mut pts = Vec::with_capacity(steps + 1);
                        for k in 0..=steps {
                            let ang = a0 + sweep * (k as f64 / steps as f64);
                            let (lx, ly) = (ang.cos() * rx, ang.sin() * ry);
                            pts.push(st.ctm.apply(cx + lx * cr - ly * sr, cy + lx * sr + ly * cr));
                        }
                        if let Some(last) = subpaths.last_mut().filter(|l| !l.1) {
                            last.0.extend(pts);
                        } else {
                            subpaths.push((pts, false));
                        }
                    }
                }
                "rect" | "roundRect" => {
                    let (x, y, rw, rh) = (f(1), f(2), f(3), f(4));
                    subpaths.push((
                        vec![st.ctm.apply(x, y), st.ctm.apply(x + rw, y), st.ctm.apply(x + rw, y + rh), st.ctm.apply(x, y + rh)],
                        true,
                    ));
                }
                "fill" => {
                    let evenodd = arr.get(1).and_then(|v| v.as_str()) == Some("evenodd");
                    let closed: Vec<Vec<(f64, f64)>> = subpaths.iter().filter(|(p, _)| p.len() >= 3).map(|(p, _)| p.clone()).collect();
                    fill_polys(&mut buf, width, height, &closed, evenodd, &st, &grads);
                }
                "stroke" => {
                    stroke_polys(&mut buf, width, height, &subpaths, &st, &grads);
                }
                "clip" => {
                    let mut bx0 = f64::INFINITY;
                    let mut by0 = f64::INFINITY;
                    let mut bx1 = f64::NEG_INFINITY;
                    let mut by1 = f64::NEG_INFINITY;
                    for (p, _) in &subpaths {
                        for &(x, y) in p {
                            bx0 = bx0.min(x);
                            by0 = by0.min(y);
                            bx1 = bx1.max(x);
                            by1 = by1.max(y);
                        }
                    }
                    if bx0.is_finite() {
                        st.clip = [st.clip[0].max(bx0), st.clip[1].max(by0), st.clip[2].min(bx1), st.clip[3].min(by1)];
                    }
                }
                "fillText" | "strokeText" => {
                    let text = arr.get(1).and_then(|v| v.as_str()).unwrap_or("");
                    if !text.is_empty() {
                        let (x, y) = (f(2), f(3));
                        let tw = measure_text(&st.font, text);
                        let mut pen_x = match st.text_align.as_str() {
                            "center" => x - tw * 0.5,
                            "right" | "end" => x - tw,
                            _ => x,
                        };
                        let top_y = match st.text_baseline.as_str() {
                            "top" | "hanging" => y,
                            "middle" => y - st.font.size * 0.45,
                            "bottom" | "ideographic" => y - st.font.size,
                            _ => y - st.font.size * 0.8,
                        };
                        let col = match if op == "strokeText" { &st.stroke } else { &st.fill } {
                            Paint::Solid(c) => *c,
                            Paint::Grad(gid) => grads.get(gid).and_then(|g| g.stops.first()).map_or([1.0; 4], |s| s.1),
                        };
                        let cell_h = st.font.size / 7.0;
                        for ch in text.chars() {
                            let adv = if ch.is_ascii() { st.font.size * 0.56 } else { st.font.size * 0.96 };
                            let cell_w = (adv * 0.84) / 5.0;
                            let rows = glyph_5x7(ch);
                            for (ry, row_bits) in rows.iter().enumerate() {
                                for rx in 0..5 {
                                    if (row_bits >> (4 - rx)) & 1 != 0 {
                                        let gx = pen_x + rx as f64 * cell_w;
                                        let gy = top_y + ry as f64 * cell_h;
                                        let poly = vec![
                                            st.ctm.apply(gx, gy),
                                            st.ctm.apply(gx + cell_w, gy),
                                            st.ctm.apply(gx + cell_w, gy + cell_h),
                                            st.ctm.apply(gx, gy + cell_h),
                                        ];
                                        let mut tmp = st.clone();
                                        tmp.fill = Paint::Solid(col);
                                        fill_polys(&mut buf, width, height, &[poly], false, &tmp, &grads);
                                    }
                                }
                            }
                            pen_x += adv;
                        }
                    }
                }
                "drawImage" => {
                    let sw = arr.get(1).and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    let sh = arr.get(2).and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    if let Some(b64) = arr.get(3).and_then(|v| v.as_str()) {
                        if let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                            if sw > 0 && sh > 0 && raw.len() == sw * sh * 4 {
                                let (sx, sy, s_w, s_h, dx, dy, dw, dh) = (f(4), f(5), f(6), f(7), f(8), f(9), f(10), f(11));
                                let (p0, p1) = (st.ctm.apply(dx, dy), st.ctm.apply(dx + dw, dy + dh));
                                let ix0 = p0.0.min(p1.0).floor().max(0.0) as u32;
                                let iy0 = p0.1.min(p1.1).floor().max(0.0) as u32;
                                let ix1 = p0.0.max(p1.0).ceil().min(width as f64) as u32;
                                let iy1 = p0.1.max(p1.1).ceil().min(height as f64) as u32;
                                let (bw, bh) = ((ix1 - ix0).max(1) as f64, (iy1 - iy0).max(1) as f64);
                                for py in iy0..iy1 {
                                    for px in ix0..ix1 {
                                        let u = sx + ((px - ix0) as f64 + 0.5) / bw * s_w;
                                        let v = sy + ((py - iy0) as f64 + 0.5) / bh * s_h;
                                        let su = (u.floor() as isize).clamp(0, sw as isize - 1) as usize;
                                        let sv = (v.floor() as isize).clamp(0, sh as isize - 1) as usize;
                                        let si = (sv * sw + su) * 4;
                                        let c = [raw[si] as f64 / 255.0, raw[si + 1] as f64 / 255.0, raw[si + 2] as f64 / 255.0, raw[si + 3] as f64 / 255.0];
                                        let off = ((py * width + px) * 4) as usize;
                                        blend_over(&mut buf[off..off + 4], c, st.alpha);
                                    }
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        buf
    }

    fn parse_stops(v: Option<&Value>) -> Vec<(f64, [f64; 4])> {
        v.and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let pair = item.as_array()?;
                        Some((pair.first()?.as_f64()?.clamp(0.0, 1.0), parse_css_color(pair.get(1)?.as_str()?)))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_colors_and_fonts_parse_cleanly() {
        assert_eq!(parse_css_color("#ff8000"), [1.0, 128.0 / 255.0, 0.0, 1.0]);
        assert_eq!(parse_css_color("rgba(0, 255, 128, 0.5)"), [0.0, 1.0, 128.0 / 255.0, 0.5]);
        let f = parse_css_font("italic bold 36px 'PingFang SC', sans-serif");
        assert!(f.italic && (f.weight - 700.0).abs() < 1e-6 && (f.size - 36.0).abs() < 1e-6);
    }

    #[test]
    fn canvas2d_rasterizes_shapes_gradients_and_unicode_text_top_down() {
        let cmds = json!([
            ["fillStyle", "#102040"],
            ["fillRect", 0, 0, 128, 64],
            ["fillStyle", "#ff2060"],
            ["fillRect", 0, 0, 128, 16],
            ["font", "bold 24px sans-serif"],
            ["fillStyle", "#ffffff"],
            ["textAlign", "center"],
            ["textBaseline", "middle"],
            ["fillText", "海风A1", 64, 40],
        ])
        .to_string();
        let px = rasterize(128, 64, None, &cmds).unwrap();
        assert_eq!(px.len(), 128 * 64 * 4);
        // Top row (y = 4) is solid #ff2060 (top-down coordinate system verified).
        let top = &px[(4 * 128 + 8) * 4..(4 * 128 + 8) * 4 + 4];
        assert_eq!(top, &[255, 32, 96, 255]);
        // Bottom corner (y = 60, x = 4) is background #102040.
        let bot = &px[(60 * 128 + 4) * 4..(60 * 128 + 4) * 4 + 4];
        assert_eq!(bot, &[16, 32, 64, 255]);
        // Text band around y = 30..50 has bright glyph ink pixels over #102040.
        let text_ink = (26..54)
            .flat_map(|y| (16..112).map(move |x| (x, y)))
            .filter(|&(x, y)| px[(y * 128 + x) * 4] > 160)
            .count();
        assert!(text_ink > 30, "expected visible glyph ink, got {text_ink} bright pixels");
        assert!(measure_text("bold 24px sans-serif", "海风A1") > 24.0);
    }

    #[test]
    fn hud_renderer_produces_non_empty_overlay_for_items_and_crosshair() {
        let hud = json!({
            "crosshair": { "style": "cross", "gap": 0.2, "tone": "accent" },
            "items": [
                { "type": "text", "anchor": "top-left", "label": "SPEED", "text": "214 km/h", "size": "large" },
                { "type": "bar", "anchor": "bottom-right", "label": "NITRO", "value": 0.75, "text": "75%", "tone": "accent" }
            ]
        });
        let px = render_hud(320, 180, 1.0, &hud);
        assert_eq!(px.len(), 320 * 180 * 4);
        let non_zero_alpha = px.chunks_exact(4).filter(|p| p[3] > 0).count();
        assert!(non_zero_alpha > 400, "HUD overlay should paint panels and crosshair ({non_zero_alpha} pixels)");
    }

    /// The rasterizer of the platforms without CoreGraphics, run here on every platform: what the two tests above ask
    /// of the platform's own (`canvas2d_rasterizes_...`, and script.rs's `headless_canvas2d_draws_...`), and a stroke.
    #[test]
    fn the_portable_rasterizer_fills_whole_pixels_opaque_and_strokes_a_joint_once() {
        let cmds = vec![
            json!(["fillStyle", "#102040"]),
            json!(["fillRect", 0, 0, 128, 64]),
            json!(["fillStyle", "#ff2060"]),
            json!(["fillRect", 0, 0, 128, 16]),
            json!(["font", "bold 24px sans-serif"]),
            json!(["fillStyle", "#ffffff"]),
            json!(["textAlign", "center"]),
            json!(["textBaseline", "middle"]),
            json!(["fillText", "海风A1", 64, 40]),
        ];
        let px = portable::rasterize(128, 64, None, &cmds);
        let at = |px: &[u8], w: usize, x: usize, y: usize| -> [u8; 4] { px[(y * w + x) * 4..(y * w + x) * 4 + 4].try_into().unwrap() };
        assert_eq!(px.len(), 128 * 64 * 4);
        // (A second fill over the first: a fill that left its pixels 3/4 opaque showed the first through.)
        assert_eq!(at(&px, 128, 8, 4), [255, 32, 96, 255]);
        assert_eq!(at(&px, 128, 4, 60), [16, 32, 64, 255]);
        let ink = (26..54).flat_map(|y| (16..112).map(move |x| (x, y))).filter(|&(x, y)| at(&px, 128, x, y)[0] > 160).count();
        assert!(ink > 30, "glyph ink: {ink} bright pixels");
        assert!(portable::measure_text(&parse_css_font("bold 24px sans-serif"), "海风A1") > 24.0);

        let cmds = vec![
            json!(["fillStyle", "#123456"]),
            json!(["fillRect", 0, 0, 64, 32]),
            json!(["font", "bold 18px sans-serif"]),
            json!(["fillStyle", "#00ffcc"]),
            json!(["textAlign", "center"]),
            json!(["textBaseline", "middle"]),
            json!(["fillText", "海风CAFE", 32, 16]),
        ];
        let px = portable::rasterize(64, 32, None, &cmds);
        assert_eq!(at(&px, 64, 0, 0), [0x12, 0x34, 0x56, 0xff]);
        let bright = px.chunks_exact(4).filter(|p| p[1] > 180).count();
        assert!(bright > 15, "text pixels: {bright}");

        // A translucent stroke is as opaque at a corner, where two of its segments meet, as along a side.
        let cmds = vec![json!(["strokeStyle", "rgba(255,255,255,0.5)"]), json!(["lineWidth", 6]), json!(["strokeRect", 16, 16, 32, 24])];
        let px = portable::rasterize(64, 56, None, &cmds);
        let (side, corner) = (at(&px, 64, 32, 16), at(&px, 64, 16, 16));
        assert_eq!(side, [255, 255, 255, 128]);
        assert_eq!(corner, side);
        assert_eq!(at(&px, 64, 32, 28)[3], 0, "the rectangle's inside is not stroked");
    }
}
