//! Opt-in stall diagnostics. The observer never enters JSC, wgpu or the JNI
//! owner. It can report a stuck operation even if the render thread cannot
//! return. Only static stage names and the frame sequence are visible.
use std::{
    cell::RefCell,
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant},
};

struct Status {
    frame: u64,
    stage: &'static str,
    binding: &'static str,
    since: Instant,
    queue: Option<webgpu::Stats>,
}
thread_local! {
    static TRACE: RefCell<Option<Arc<Mutex<Status>>>> = const { RefCell::new(None) };
}

fn update(f: impl FnOnce(&mut Status)) {
    TRACE.with_borrow(|slot| {
        if let Some(status) = slot {
            f(&mut status.lock().unwrap_or_else(|e| e.into_inner()));
        }
    });
}

pub fn stage(name: &'static str) {
    update(|s| {
        s.stage = name;
        s.binding = "";
        s.since = Instant::now();
        s.queue = None;
    });
}

// A stalled driver may never return its timing query. Preserve CPU counts
// from just before the flush without touching the GPU on the watchdog thread.
pub fn submit() {
    update(|s| {
        s.stage = "queue.submit";
        s.binding = "";
        s.since = Instant::now();
        s.queue = Some(webgpu::known_stats());
    });
}

pub fn frame(number: u64) {
    update(|s| s.frame = number);
    stage("frame");
}

fn binding(name: &'static str) {
    update(|s| s.binding = name);
}

pub struct Observer {
    _shutdown: mpsc::Sender<()>,
}
impl Observer {
    pub fn start(enabled: bool) -> Option<Self> {
        if !enabled {
            return None;
        }
        let status = Arc::new(Mutex::new(Status {
            frame: 0,
            stage: "open",
            binding: "",
            since: Instant::now(),
            queue: None,
        }));
        let state = status.clone();
        #[cfg(all(target_arch = "aarch64", feature = "stall-stack"))]
        let stack = crate::stall_stack::Sampler::new();
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("ThreeRT-stall".into())
            .spawn(move || {
                let mut last = None;
                while let Err(mpsc::RecvTimeoutError::Timeout) = rx.recv_timeout(Duration::from_secs(1)) {
                    let s = state.lock().unwrap_or_else(|e| e.into_inner());
                    if s.stage.is_empty() || s.since.elapsed() < Duration::from_secs(2) {
                        continue;
                    }
                    let now = (s.since, s.binding, s.since.elapsed().as_secs() / 15);
                    if last != Some(now) {
                        last = Some(now);
                        let (frame, stage, binding, elapsed, queue) =
                            (s.frame, s.stage, s.binding, s.since.elapsed(), s.queue);
                        drop(s);
                        log::error!(
                            "stall frame={frame} stage={stage} binding={binding} elapsed={elapsed:?}"
                        );
                        if let Some(stats) = queue {
                            log::error!("pre-submit CPU counters {stats:?}");
                        }
                        #[cfg(all(target_arch = "aarch64", feature = "stall-stack"))]
                        if let Some(sampler) = &stack {
                            sampler.sample();
                        }
                    }
                }
            })
            .ok()?;
        TRACE.set(Some(status));
        rt::set_call_trace(Some(binding));
        log::error!("frame stall diagnostics enabled");
        Some(Self { _shutdown: tx })
    }
}
impl Drop for Observer {
    fn drop(&mut self) {
        rt::set_call_trace(None);
        TRACE.take();
    }
}
