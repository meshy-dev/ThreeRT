//! Presentation on an inactive desktop can wait for the display indefinitely.
//! Track the session on the owning window thread, without polling a service
//! on every frame. Test windows explicitly exercising presentation opt out.

use std::cell::Cell;
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::RemoteDesktop::{
        NOTIFY_FOR_THIS_SESSION, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK, WTSFreeMemory,
        WTSINFOEXW, WTSQuerySessionInformationW, WTSRegisterSessionNotification, WTSSessionInfoEx,
        WTSUnRegisterSessionNotification,
    },
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK},
    },
};
use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use winit::window::Window;

// One preview per event-loop thread. The callback never borrows the preview
// or the VM, including when Windows delivers a notification synchronously.
thread_local! {
    static LOCKED: Cell<bool> = const { Cell::new(false) };
}

pub(super) fn locked_at_start() -> bool {
    let mut data = windows::core::PWSTR::null();
    let mut bytes = 0;
    // SAFETY: query only the current session. Check size and level before
    // accessing the union, then release the service-owned buffer once.
    unsafe {
        if WTSQuerySessionInformationW(
            None,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut data,
            &mut bytes,
        )
        .is_err()
            || data.is_null()
        {
            return false;
        }
        let locked = bytes as usize >= size_of::<WTSINFOEXW>() && {
            let info = &*data.0.cast::<WTSINFOEXW>();
            info.Level == 1
                && info.Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_LOCK as i32
        };
        WTSFreeMemory(data.0.cast());
        locked
    }
}

fn update(locked: bool, event: u32) -> bool {
    match event {
        WTS_SESSION_LOCK => true,
        WTS_SESSION_UNLOCK => false,
        _ => locked,
    }
}

unsafe extern "system" fn notify(
    hwnd: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    if msg == WM_WTSSESSION_CHANGE {
        LOCKED.set(update(LOCKED.get(), w.0 as u32));
    }
    // SAFETY: forward the unmodified message on the receiving thread.
    unsafe { DefSubclassProc(hwnd, msg, w, l) }
}

pub(super) struct Session(HWND);

impl Session {
    pub(super) fn watch(window: &Window) -> Option<Self> {
        let RawWindowHandle::Win32(handle) = window.window_handle().ok()?.as_raw() else {
            return None;
        };
        let hwnd = HWND(handle.hwnd.get() as _);
        // SAFETY: called by the thread that created this HWND. The subclass
        // stores no pointer into Rust state. A failed subscription must never
        // strand a window in the locked state.
        unsafe {
            if !SetWindowSubclass(hwnd, Some(notify), 1, 0).as_bool() {
                return None;
            }
            if WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION).is_err() {
                let _ = RemoveWindowSubclass(hwnd, Some(notify), 1);
                return None;
            }
        }
        LOCKED.set(locked_at_start());
        Some(Self(hwnd))
    }

    pub(super) fn locked(&self) -> bool {
        LOCKED.get()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        // SAFETY: the preview drops this guard before its window, on its owner thread.
        unsafe {
            let _ = WTSUnRegisterSessionNotification(self.0);
            let _ = RemoveWindowSubclass(self.0, Some(notify), 1);
        }
        LOCKED.set(false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a Windows desktop with session notifications"]
    fn session_guard_observes_lock_and_unlock_on_its_own_window() {
        use windows::Win32::UI::WindowsAndMessaging::SendMessageW;
        use winit::event_loop::EventLoop;
        use winit::platform::windows::EventLoopBuilderExtWindows;

        let event_loop = EventLoop::builder().with_any_thread(true).build().unwrap();
        #[allow(deprecated)]
        let window = event_loop
            .create_window(Window::default_attributes().with_visible(false))
            .unwrap();
        let guard = Session::watch(&window).unwrap();
        assert_eq!(guard.locked(), locked_at_start());
        let hwnd = guard.0;
        // SAFETY: deliver test notifications only to the hidden window we
        // own on this thread. The desktop session itself is unchanged.
        let send = |event: u32| unsafe {
            SendMessageW(hwnd, WM_WTSSESSION_CHANGE, Some(WPARAM(event as usize)), None)
        };
        send(WTS_SESSION_LOCK);
        assert!(guard.locked());
        send(WTS_SESSION_UNLOCK);
        assert!(!guard.locked());
        drop(guard);
        send(WTS_SESSION_LOCK);
        assert!(!LOCKED.get());
    }

    #[test]
    fn only_session_lock_and_unlock_toggle_presentation() {
        assert!(update(false, WTS_SESSION_LOCK));
        assert!(update(true, 0));
        assert!(!update(true, WTS_SESSION_UNLOCK));
        assert!(!update(false, 0));
    }
}
