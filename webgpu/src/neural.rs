//! Networks on the Neural Engine, fed by the page's GPU work (`GPUDevice.neural`). A model has three slots, each an input
//! and an output buffer in memory that the GPU and Core ML share. The page fills an input in a compute pass and calls `run`:
//! the engine starts when the GPU has got that far, while the GPU goes on with the next frame.
use crate::res::{BufferRes, MapState, Res};
use crate::{Gpu, State};
use objc2::{rc::Retained, runtime::ProtocolObject};
use objc2_metal::{MTLBuffer, MTLSharedEvent};
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, channel};
use wgpu::hal::{api::Metal, metal};

pub const SLOTS: usize = 3;

unsafe extern "C" {
    fn threert_neural_open(device: *const c_void, package: *const c_char, compiled: *const c_char, units: c_int, shapes: *mut u32, strides: *mut u64, buffers: *mut *mut c_void, share: *mut f64, wrong: *mut *mut c_char) -> *mut c_void;
    fn threert_neural_run(network: *mut c_void, slot: u32, event: *mut *mut c_void) -> u64;
    fn threert_neural_state(network: *mut c_void, state: *mut f64) -> c_int;
    fn threert_neural_wrong(network: *mut c_void) -> *mut c_char;
    fn threert_neural_close(network: *mut c_void);
    fn free(p: *mut c_void);
}

fn text(p: *mut c_char) -> String {
    // SAFETY: a string that neural.m made with strdup, or nothing.
    unsafe {
        if p.is_null() { return "unknown".into(); }
        let s = CStr::from_ptr(p).to_string_lossy().into_owned();
        free(p.cast());
        s
    }
}

pub(crate) struct Open {
    network: *mut c_void,
    shapes: [u32; 6],
    strides: [u64; 2],
    buffers: [*mut c_void; SLOTS * 2],
    share: [f64; 3],
}
// SAFETY: retained Objective-C objects, which may go to another thread.
unsafe impl Send for Open {}
impl Drop for Open {
    fn drop(&mut self) {
        // SAFETY: retained once by threert_neural_open.
        unsafe { threert_neural_close(self.network) }
    }
}

pub(crate) enum Model {
    Opening(Receiver<Result<Open, String>>),
    /// With its inputs, and four bytes for `run`.
    Ready(Open, Vec<wgpu::Buffer>, wgpu::Buffer),
}

/// What the page needs to know of a model once it is there.
pub(crate) struct Facts {
    pub shapes: [u32; 6],
    pub strides: [u64; 2],
    pub buffers: [(u32, u64); SLOTS * 2],
    pub share: [f64; 3],
}

/// Where the compiled form of a network is kept, by the hash of its two parts.
fn kept(spec: &[u8], weights: &[u8]) -> PathBuf {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for part in [spec, weights] {
        for w in part.chunks(8) {
            let mut b = [0; 8];
            b[..w.len()].copy_from_slice(w);
            hash = (hash ^ u64::from_le_bytes(b)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
            hash ^= hash >> 29;
        }
        hash = hash.wrapping_add(part.len() as u64);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    home.join("Library/Caches/threert-neural").join(format!("{hash:016x}.mlmodelc"))
}

/// An .mlpackage is a folder. Core ML compiles it from there, and then it goes.
fn write_package(package: &Path, spec: &[u8], weights: &[u8]) -> std::io::Result<()> {
    let data = package.join("Data/com.apple.CoreML");
    std::fs::create_dir_all(data.join("weights"))?;
    std::fs::write(data.join("model.mlmodel"), spec)?;
    std::fs::write(data.join("weights/weight.bin"), weights)?;
    let item = |id: &str, name: &str, path: &str| format!(r#""{id}":{{"author":"com.apple.CoreML","description":"{name}","name":"{name}","path":"com.apple.CoreML/{path}"}}"#);
    let (a, b) = ("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222");
    std::fs::write(package.join("Manifest.json"), format!(r#"{{"fileFormatVersion":"1.0.0","itemInfoEntries":{{{},{}}},"rootModelIdentifier":"{a}"}}"#, item(a, "model.mlmodel", "model.mlmodel"), item(b, "weights", "weights")))
}

/// `units`: 0 the Neural Engine, 1 the GPU, 2 the processor only. Opens it on a thread of its own.
pub(crate) fn open(g: &Gpu, spec: Vec<u8>, weights: Vec<u8>, units: i32) -> Model {
    let (send, receive) = channel();
    let device = g.device.clone();
    std::thread::spawn(move || {
        // One at a time: two that open the same network would be in each other's files.
        static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
        let attempt = |package: &Path, compiled: &Path| {
            let c = |p: &Path| CString::new(p.to_string_lossy().as_bytes()).map_err(|e| e.to_string());
            let (from, to) = (c(package)?, c(compiled)?);
            let (mut shapes, mut strides, mut buffers, mut share) = ([0; 6], [0; 2], [std::ptr::null_mut(); SLOTS * 2], [0.; 3]);
            let mut wrong = std::ptr::null_mut();
            // SAFETY: the device outlives the call, and every pointer is to memory of the size that neural.m writes.
            let network = unsafe {
                let hal = device.as_hal::<Metal>().ok_or("the Neural Engine shares memory with Metal only")?;
                let raw = Retained::as_ptr(hal.raw_device()).cast();
                threert_neural_open(raw, from.as_ptr(), to.as_ptr(), units, shapes.as_mut_ptr(), strides.as_mut_ptr(), buffers.as_mut_ptr(), share.as_mut_ptr(), &mut wrong)
            };
            if network.is_null() { Err(text(wrong)) } else { Ok(Open { network, shapes, strides, buffers, share }) }
        };
        let compiled = kept(&spec, &weights);
        let package = compiled.with_extension(format!("{}.mlpackage", std::process::id()));
        let known = if compiled.exists() { attempt(&package, &compiled).ok() } else { None };
        let _ = send.send(known.map_or_else(|| {
            // Not compiled yet, or by a system that this one does not understand.
            let _ = std::fs::remove_dir_all(&compiled);
            let opened = write_package(&package, &spec, &weights).map_err(|e| e.to_string()).and_then(|()| attempt(&package, &compiled));
            let _ = std::fs::remove_dir_all(&package);
            opened
        }, Ok));
    });
    Model::Opening(receive)
}

impl Model {
    /// Nothing while it opens. Then, once, its buffers as the page's own.
    pub fn poll(&mut self, g: &Gpu, st: &mut State) -> Result<Option<Facts>, String> {
        let Model::Opening(r) = self else { return Err("the model is open".into()) };
        let o = match r.try_recv() {
            Ok(o) => o?,
            Err(std::sync::mpsc::TryRecvError::Empty) => return Ok(None),
            Err(_) => return Err("Core ML stopped".into()),
        };
        let usage = wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST;
        let (mut buffers, mut inputs) = ([(0, 0); SLOTS * 2], Vec::new());
        for (i, (at, &raw)) in buffers.iter_mut().zip(&o.buffers).enumerate() {
            // SAFETY: an MTLBuffer that the network holds. wgpu retains it too.
            let raw = unsafe { Retained::retain(raw.cast::<ProtocolObject<dyn MTLBuffer>>()) }.ok_or("no buffer")?;
            let size = raw.length() as u64;
            let buf = unsafe {
                g.device.create_buffer_from_hal::<Metal>(metal::Device::buffer_from_raw(raw), &wgpu::BufferDescriptor { label: Some("ThreeRT neural"), size, usage, mapped_at_creation: false })
            };
            if i < SLOTS { inputs.push(buf.clone()); }
            *at = (st.slab.insert(Res::Buffer(BufferRes { buf, size, usage, map: MapState::Unmapped, map_range: 0..0, map_write: false, map_token: 0., destroyed: false, arguments: None })), size);
        }
        let facts = Facts { shapes: o.shapes, strides: o.strides, buffers, share: o.share };
        let word = g.device.create_buffer(&wgpu::BufferDescriptor { label: Some("ThreeRT neural"), size: 4, usage: wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        *self = Model::Ready(o, inputs, word);
        Ok(Some(facts))
    }

    /// Runs on `slot` after everything that the page has submitted. The number of the run, or zero if the slot is busy.
    pub fn run(&self, g: &Gpu, st: &mut State, slot: u32) -> Result<u64, String> {
        let Model::Ready(o, inputs, word) = self else { return Err("the model is not open yet".into()) };
        // (This waits for a thread that submits for the page. Its next submit would take the signal along.)
        crate::flush_writes_now(st, g);
        let mut event = std::ptr::null_mut();
        // SAFETY: an open network. The event is its own and is retained here.
        unsafe {
            let ticket = threert_neural_run(o.network, slot, &mut event);
            if ticket != 0 {
                let event = Retained::retain(event.cast::<ProtocolObject<dyn MTLSharedEvent>>()).ok_or("no event")?;
                // The signal goes behind the last command buffer of the next submit, which is this one. It reads the input,
                // so that the GPU does not begin it before that is written.
                let mut commands = g.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("ThreeRT neural") });
                commands.copy_buffer_to_buffer(&inputs[slot as usize], 0, word, 0, 4);
                g.queue.as_hal::<Metal>().ok_or("no Metal queue")?.add_signal_event(event, ticket);
                g.queue.submit([commands.finish()]);
            }
            Ok(ticket)
        }
    }

    /// For each slot: whether it runs, the number of its last finished run, the milliseconds that took.
    pub fn state(&self) -> Result<[f64; SLOTS * 3], String> {
        let Model::Ready(o, ..) = self else { return Err("the model is not open yet".into()) };
        let mut state = [0.; SLOTS * 3];
        // SAFETY: an open network, and room for all it writes.
        unsafe {
            if threert_neural_state(o.network, state.as_mut_ptr()) != 0 { return Err(text(threert_neural_wrong(o.network))); }
        }
        Ok(state)
    }
}
