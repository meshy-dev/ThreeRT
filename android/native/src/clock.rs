//! The GPU's clock while a page draws a heavy picture at a steady rate. An Adreno's governor looks for the lowest clock
//! that still keeps up, and finds it by falling behind: with a traced frame every 33 ms it settled where the GPU needs
//! 30 of them, and one dearer frame made the next five late. Qualcomm's OpenCL has a hint for work that must not wait
//! (`cl_qcom_perf_hint`): the GPU stays at its highest clock while a context that has it works, and for some
//! 30 ms after. A job of 64 bytes every 20 ms is enough, and a page that stops drawing lets go by itself.
//!
//! The context lives in another process (GpuClock.java), which gets a byte for every frame.
use std::ffi::{CStr, c_char, c_void};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::sync::Mutex;
use std::time::{Duration, Instant};

type Handle = *mut c_void;

const PLATFORM: isize = 0x1084;
const PERF_HINT: isize = 0x40C2;
const PERF_HINT_HIGH: isize = 0x40C3;
const DEVICE_GPU: u64 = 1 << 2;
const DEVICE_EXTENSIONS: u32 = 0x1030;
const MEM_READ_WRITE: u64 = 1;
const BYTES: usize = 64;
const EVERY: Duration = Duration::from_millis(20);
/// A page that has not drawn for this long does not need it.
const CALM: Duration = Duration::from_millis(150);

static FRAMES: Mutex<Option<OwnedFd>> = Mutex::new(None);

/// Where frames are told from now on, any thread. Negative: nowhere.
pub(crate) fn tell(socket: i32) {
    // SAFETY: Java detached the descriptor for us.
    let socket = (socket >= 0).then(|| unsafe { OwnedFd::from_raw_fd(socket) });
    *FRAMES.lock().unwrap() = socket;
}

/// The page has drawn.
pub(crate) fn frame() {
    if let Some(socket) = &*FRAMES.lock().unwrap() {
        // SAFETY: one byte from the stack. A full or closed socket is none of the page's business.
        unsafe { libc::send(socket.as_raw_fd(), [0u8].as_ptr().cast(), 1, libc::MSG_DONTWAIT | libc::MSG_NOSIGNAL) };
    }
}

/// Keeps the clock up while frames arrive. Returns when the page's end of the socket is gone.
pub(crate) fn hold(socket: i32) {
    if socket < 0 {
        return;
    }
    // SAFETY: Java detached the descriptor for us.
    let socket = unsafe { OwnedFd::from_raw_fd(socket) };
    if wait(&socket, None) == News::Gone {
        return;
    }
    // SAFETY: the library stays loaded, and every handle is used on this thread only.
    let Some(hint) = (unsafe { Hint::open() }) else { return };
    log::info!("The GPU keeps its highest clock while the page draws");
    let mut drawn = Instant::now();
    loop {
        match wait(&socket, (drawn.elapsed() <= CALM).then_some(EVERY)) {
            News::Frame => drawn = Instant::now(),
            News::None => {}
            News::Gone => return,
        }
        // SAFETY: as above.
        if !unsafe { hint.job() } {
            return;
        }
    }
}

#[derive(Debug, PartialEq)]
enum News {
    Frame,
    None,
    Gone,
}

fn wait(socket: &OwnedFd, most: Option<Duration>) -> News {
    let mut poll = libc::pollfd { fd: socket.as_raw_fd(), events: libc::POLLIN, revents: 0 };
    let mut bytes = [0u8; 64];
    // SAFETY: one descriptor that is open, and a buffer with its length.
    unsafe {
        if libc::poll(&mut poll, 1, most.map_or(-1, |t| t.as_millis() as i32)) <= 0 {
            return News::None;
        }
        if libc::recv(socket.as_raw_fd(), bytes.as_mut_ptr().cast(), bytes.len(), libc::MSG_DONTWAIT) > 0 { News::Frame } else { News::Gone }
    }
}

struct Hint {
    api: Api,
    context: Handle,
    queue: Handle,
    buffer: Handle,
}

macro_rules! api {
    ($($name:ident: fn($($arg:ty),*) -> $out:ty = $symbol:literal;)*) => {
        #[derive(Clone, Copy)]
        struct Api { $($name: unsafe extern "C" fn($($arg),*) -> $out,)* }
        impl Api {
            /// # Safety
            /// `library` is an OpenCL driver.
            unsafe fn load(library: Handle) -> Option<Self> {
                Some(Self { $($name: {
                    let symbol = unsafe { libc::dlsym(library, $symbol.as_ptr()) };
                    if symbol.is_null() { return None; }
                    // SAFETY: the types are those of the OpenCL 1.2 headers.
                    unsafe { std::mem::transmute::<Handle, unsafe extern "C" fn($($arg),*) -> $out>(symbol) }
                },)* })
            }
        }
    };
}
api! {
    platforms: fn(u32, *mut Handle, *mut u32) -> i32 = c"clGetPlatformIDs";
    devices: fn(Handle, u64, u32, *mut Handle, *mut u32) -> i32 = c"clGetDeviceIDs";
    device_info: fn(Handle, u32, usize, *mut c_void, *mut usize) -> i32 = c"clGetDeviceInfo";
    create_context: fn(*const isize, u32, *const Handle, Handle, Handle, *mut i32) -> Handle = c"clCreateContext";
    create_queue: fn(Handle, Handle, u64, *mut i32) -> Handle = c"clCreateCommandQueue";
    create_buffer: fn(Handle, u64, usize, Handle, *mut i32) -> Handle = c"clCreateBuffer";
    fill: fn(Handle, Handle, *const c_void, usize, usize, usize, u32, *const Handle, *mut Handle) -> i32 = c"clEnqueueFillBuffer";
    flush: fn(Handle) -> i32 = c"clFlush";
    release_buffer: fn(Handle) -> i32 = c"clReleaseMemObject";
    release_queue: fn(Handle) -> i32 = c"clReleaseCommandQueue";
    release_context: fn(Handle) -> i32 = c"clReleaseContext";
}

impl Hint {
    unsafe fn open() -> Option<Self> {
        unsafe {
            let library = libc::dlopen(c"libOpenCL.so".as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
            if library.is_null() {
                return None;
            }
            let api = Api::load(library)?;
            let (mut platform, mut device, mut found) = (std::ptr::null_mut(), std::ptr::null_mut(), 0);
            if (api.platforms)(1, &mut platform, &mut found) != 0 || found == 0 {
                return None;
            }
            if (api.devices)(platform, DEVICE_GPU, 1, &mut device, &mut found) != 0 || found == 0 {
                return None;
            }
            let mut size = 0;
            (api.device_info)(device, DEVICE_EXTENSIONS, 0, std::ptr::null_mut(), &mut size);
            let mut names = vec![0u8; size + 1];
            if (api.device_info)(device, DEVICE_EXTENSIONS, size, names.as_mut_ptr().cast(), std::ptr::null_mut()) != 0
                || !supports(CStr::from_ptr(names.as_ptr().cast::<c_char>()))
            {
                return None;
            }
            let properties = [PLATFORM, platform as isize, PERF_HINT, PERF_HINT_HIGH, 0];
            let mut error = 0;
            let context = (api.create_context)(properties.as_ptr(), 1, &device, std::ptr::null_mut(), std::ptr::null_mut(), &mut error);
            if context.is_null() {
                return None;
            }
            let queue = (api.create_queue)(context, device, 0, &mut error);
            let buffer = (api.create_buffer)(context, MEM_READ_WRITE, BYTES, std::ptr::null_mut(), &mut error);
            let hint = Self { api, context, queue, buffer };
            (!queue.is_null() && !buffer.is_null()).then_some(hint)
        }
    }

    unsafe fn job(&self) -> bool {
        let zero = 0u32;
        unsafe {
            (self.api.fill)(self.queue, self.buffer, (&raw const zero).cast(), 4, 0, BYTES, 0, std::ptr::null(), std::ptr::null_mut()) == 0
                && (self.api.flush)(self.queue) == 0
        }
    }
}

impl Drop for Hint {
    fn drop(&mut self) {
        unsafe {
            if !self.buffer.is_null() {
                (self.api.release_buffer)(self.buffer);
            }
            if !self.queue.is_null() {
                (self.api.release_queue)(self.queue);
            }
            (self.api.release_context)(self.context);
        }
    }
}

fn supports(extensions: &CStr) -> bool {
    extensions.to_bytes().split(|&b| b == b' ').any(|name| name == b"cl_qcom_perf_hint")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (OwnedFd, OwnedFd) {
        let mut ends = [0; 2];
        // SAFETY: two descriptors that nobody else has.
        unsafe {
            assert_eq!(libc::socketpair(libc::AF_UNIX, libc::SOCK_STREAM, 0, ends.as_mut_ptr()), 0);
            (OwnedFd::from_raw_fd(ends[0]), OwnedFd::from_raw_fd(ends[1]))
        }
    }

    #[test]
    fn frames_reach_the_holder_until_the_page_is_gone() {
        use std::os::fd::IntoRawFd;
        let (page, holder) = pair();
        tell(page.into_raw_fd());
        assert_eq!(wait(&holder, Some(Duration::ZERO)), News::None);
        frame();
        frame();
        // Frames that came together count once.
        assert_eq!(wait(&holder, None), News::Frame);
        assert_eq!(wait(&holder, Some(Duration::ZERO)), News::None);
        // A holder that has stopped reading costs the page nothing.
        (0..1_000_000).for_each(|_| frame());
        assert_eq!(wait(&holder, None), News::Frame);
        tell(-1);
        frame();
        while wait(&holder, None) == News::Frame {}
        assert_eq!(wait(&holder, None), News::Gone);
    }

    #[test]
    fn only_a_driver_with_the_hint_gets_a_context() {
        assert!(supports(c"cl_khr_fp16 cl_qcom_perf_hint cl_qcom_priority_hint"));
        assert!(!supports(c"cl_qcom_perf_hint_v2 cl_khr_fp16"));
    }
}
