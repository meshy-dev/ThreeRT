//! The PocketJS interface's glue: its font slots, and touches and keyboard text as its input.

#[cfg(feature = "ui")]
use crate::Config;

/// PocketJS's built-in type ramp (framework/compiler/tailwind.ts `fontSlotFor`): px → [regular slot, bold slot].
const RAMP: &[(f32, u8, u8)] = &[(12.0, 0, 7), (14.0, 1, 8), (16.0, 2, 9), (18.0, 3, 10), (20.0, 4, 11), (24.0, 5, 12), (36.0, 6, 13), (54.0, 14, 15), (10.0, 19, 20)];

#[cfg(feature = "ui")]
pub fn slots(cfg: &Config, json: Option<&str>) -> Vec<Option<pocket_host::SlotFont>> {
    use pocket_host::SlotFont;
    if let Some(list) = json.and_then(|j| serde_json::from_str::<Vec<serde_json::Value>>(j).ok()) {
        return list
            .iter()
            .map(|s| {
                let fam = s.get("family").or_else(|| s.get("families"))?.as_array()?.iter().filter_map(|f| f.as_str().map(String::from)).collect();
                Some(SlotFont {
                    families: fam,
                    weight: s.get("weight").and_then(|w| w.as_u64()).unwrap_or(400) as u16,
                    italic: s.get("italic").and_then(|w| w.as_bool()).unwrap_or(false),
                    size: s.get("size").and_then(|w| w.as_f64()).unwrap_or(16.0) as f32,
                    line_height: s.get("lineHeight").and_then(|w| w.as_f64()).map(|v| v as f32),
                })
            })
            .collect();
    }
    // the system face, CJK behind it
    let families: Vec<String> = match cfg.platform.as_str() {
        "android" => vec!["Roboto".into(), "Noto Sans CJK SC".into(), "sans-serif".into()],
        _ => vec!["system-ui".into(), "PingFang SC".into(), "sans-serif".into()],
    };
    let mut out: Vec<Option<SlotFont>> = vec![None; 21];
    for &(px, regular, bold) in RAMP {
        for (slot, weight) in [(regular, 400u16), (bold, 700u16)] {
            out[slot as usize] = Some(SlotFont { families: families.clone(), weight, italic: false, size: px, line_height: Some((px * 1.3).round()) });
        }
    }
    out
}

/// The interface's input for the next turn, from touches and the keyboard. Pointer states are
/// queued and handed over one per frame, so a tap whose down and up arrive between two frames
/// (a quick tap, or `adb shell input tap`) is still a press and a release.
#[cfg(feature = "ui")]
#[derive(Default)]
pub struct UiInput {
    /// (x, y, down) states not yet delivered
    queue: std::collections::VecDeque<(f32, f32, bool)>,
    /// what the last frame delivered
    current: Option<(f32, f32, bool)>,
    /// the pointer goes away once the release was delivered (a lifted finger leaves no hover)
    lift: bool,
    text: Vec<pocket_host::TextEvent>,
}

#[cfg(feature = "ui")]
impl UiInput {
    /// A pointer from the shell (CSS px = PocketJS logical px). Only the first touch drives the
    /// interface; a mouse hovers.
    pub fn pointer(&mut self, kind: i32, primary: bool, x: f64, y: f64, mouse: bool) {
        if !primary {
            return;
        }
        let (x, y) = (x as f32, y as f32);
        let held = self.queue.back().or(self.current.as_ref()).is_some_and(|p| p.2);
        let down = match kind {
            0 => true,
            1 => held,
            _ => false,
        };
        // moves with the same button state replace each other
        if kind == 1 && self.queue.back().is_some_and(|p| p.2 == down) {
            self.queue.pop_back();
        }
        self.queue.push_back((x, y, down));
        if kind >= 2 {
            self.lift = !mouse;
        }
    }

    pub fn text(&mut self, kind: i32, s: &str) {
        use pocket_host::TextEvent;
        let key = |k: &str, events: &mut Vec<TextEvent>| {
            events.push(TextEvent::Key { key: k.into(), pressed: true, repeat: false });
            events.push(TextEvent::Key { key: k.into(), pressed: false, repeat: false });
        };
        match kind {
            0 => self.text.push(TextEvent::Commit(s.to_string())),
            1 => {
                let n = s.encode_utf16().count() as u32;
                self.text.push(TextEvent::Composition { text: s.to_string(), selection_start: n, selection_end: n });
            }
            2 => self.text.push(TextEvent::CompositionEnd),
            3 => key("Backspace", &mut self.text),
            _ => key("Enter", &mut self.text),
        }
    }

    /// Hand this frame's input to the interface.
    pub fn apply(&mut self, ui: &mut pocket_host::UiHost) {
        if let Some(next) = self.queue.pop_front() {
            self.current = Some(next);
        } else if self.lift && self.current.is_some_and(|p| !p.2) {
            // the release went out last frame
            self.current = None;
            self.lift = false;
        }
        let mut input = ui.input();
        input.pointer = self.current.map(|(x, y, down)| pocket_host::Pointer { surface: 0, x, y, buttons: down as u32 });
        input.text.append(&mut self.text);
    }
}
