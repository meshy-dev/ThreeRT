//! Intervals between returns from present, with the same queue depth as play.
//! Neither a visible window nor keyboard focus proves a frame reached the display.
use winit::window::Window;

#[derive(Default)]
pub(super) struct PresentTiming {
    previous_us: u64,
    intervals_us: Vec<u64>,
    stages_us: Vec<[u64; 6]>,
    focused: Vec<bool>,
}

impl PresentTiming {
    pub(super) fn record(&mut self, win: &Window, times: [u64; 5], acquire_us: u64) {
        let [enter, callback, returned, encoded, now] = times;
        self.intervals_us.push(now - self.previous_us);
        // Acquire is lazy and runs inside the callback. Charge it only once.
        self.stages_us.push([
            enter - self.previous_us,
            acquire_us,
            callback - enter,
            returned - callback - acquire_us,
            encoded - returned,
            now - encoded,
        ]);
        self.previous_us = now;
        self.focused.push(focused(win));
    }

    pub(super) fn report(
        &self,
        win: &Window,
        visible: bool,
        config: &wgpu::SurfaceConfiguration,
        drain: u64,
    ) {
        let metadata = serde_json::json!({
            "requestedVisible": visible,
            "visibleAtEnd": win.is_visible(),
            "focused": self.focused,
            "desiredMaximumFrameLatency": config.desired_maximum_frame_latency,
        });
        eprintln!(
            "[swapchain] {}x{} {:?} drain_us={drain}",
            config.width, config.height, config.present_mode
        );
        eprintln!("[present-window] {metadata}");
        eprintln!("[present-us] {:?}", self.intervals_us);
        eprintln!("[present-parts-us] {:?}", self.stages_us);
    }
}

fn focused(win: &Window) -> bool {
    #[cfg(windows)]
    {
        // Activation can outlive a switch to the lock screen or another desktop.
        use wgpu::rwh::{HasWindowHandle, RawWindowHandle};
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let Ok(RawWindowHandle::Win32(hwnd)) = win.window_handle().map(|handle| handle.as_raw())
        else {
            return false;
        };
        // SAFETY: Compare the handle by value only. No window is accessed.
        let foreground = unsafe { GetForegroundWindow() };
        if foreground.0 as isize != hwnd.hwnd.get() {
            return false;
        }
    }
    win.has_focus()
}
