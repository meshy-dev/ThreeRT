//! Dedicated classic Blob workers for loaders. One JSC global context per
//! thread. No GPU, file, network or Android capabilities are shared with it.
//! The owner thread alone holds and releases the callback in the page realm.
use jsc::{Ctx, Persistent, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

const SCRIPT: &str = include_str!("worker.js");
const MAX_SOURCE: usize = 8 * 1024 * 1024;
const MAX_META: usize = 2 * 1024 * 1024;
const MAX_WORKERS: usize = 8;
const MAX_QUEUED: usize = 128 * 1024 * 1024;

static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static QUEUED: AtomicUsize = AtomicUsize::new(0);

struct Reservation(usize);
impl Reservation {
    fn add(&mut self, n: usize) -> Result<(), String> {
        QUEUED
            .try_update(Ordering::AcqRel, Ordering::Acquire, |used| {
                used.checked_add(n).filter(|&size| size <= MAX_QUEUED)
            })
            .map_err(|_| "Worker messages exceed the transfer budget")?;
        self.0 += n;
        Ok(())
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        QUEUED.fetch_sub(self.0, Ordering::Release);
    }
}

struct Packet {
    meta: String,
    buffers: Vec<Vec<u8>>,
    _budget: Reservation,
}
impl Packet {
    fn from_js(c: Ctx, args: &[Value]) -> Result<Self, String> {
        let [meta, list, ..] = args else {
            return Err("Malformed Worker message".into());
        };
        let meta = meta.to_string(c);
        if meta.len() > MAX_META || !list.is_array(c) {
            return Err("Bad Worker metadata".into());
        }
        let n = list.len(c);
        if n > 512 {
            return Err("Too many Worker buffers".into());
        }
        let mut budget = Reservation(0);
        // A minimum charge also bounds a burst of small completion callbacks.
        budget.add(meta.len() + 4096)?;
        let mut buffers = Vec::with_capacity(n as usize);
        for i in 0..n {
            let bytes = list.at(c, i).bytes(c).ok_or("Expected a Worker ArrayBuffer")?;
            budget.add(bytes.len())?;
            buffers.push(bytes.to_owned());
        }
        Ok(Self {
            meta,
            buffers,
            _budget: budget,
        })
    }

    fn deliver(self, c: Ctx, callback: Value) -> Result<(), String> {
        let array = c.array(&[]);
        for (i, bytes) in self.buffers.into_iter().enumerate() {
            let value = super::binary(c, bytes);
            array.set_at(c, i as u32, value);
        }
        let meta = c.json(&self.meta);
        if meta.is_undefined(c) {
            return Err("Invalid Worker message".into());
        }
        c.call(callback, None, &[meta, array]).map(|_| ())
    }
}

struct Port {
    tx: mpsc::SyncSender<Packet>,
    stopped: Arc<AtomicBool>,
    callback: Persistent,
}
impl Drop for Port {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
    }
}
thread_local! {
    static PORTS: RefCell<HashMap<u32, Port>> = RefCell::new(HashMap::new());
}
fn reset() {
    PORTS.with_borrow_mut(HashMap::clear);
}

#[cfg(test)]
pub(super) fn port_count() -> usize {
    PORTS.with_borrow(HashMap::len)
}

enum Reply {
    Message(Packet),
    Closed(Result<(), String>),
}

/// All responses are queued, including errors on initial script evaluation.
/// A late response cannot cross page boundaries even if ids are reused.
fn send(page: &rt::PageSender, id: u32, stopped: Arc<AtomicBool>, reply: Reply) {
    page.post(move || {
        if stopped.load(Ordering::Acquire) {
            return;
        }
        let Some(c) = rt::ctx() else {
            return;
        };
        let Some(callback) = PORTS.with_borrow(|p| p.get(&id).map(|port| port.callback.get())) else {
            return;
        };
        let closed = matches!(reply, Reply::Closed(_));
        let result = match reply {
            Reply::Message(message) => message.deliver(c, callback),
            Reply::Closed(Err(e)) => c.call(callback, None, &[c.null(), c.str(&e)]).map(|_| ()),
            Reply::Closed(Ok(())) => c.call(callback, None, &[]).map(|_| ()),
        };
        // Release the JS callback on its own render thread, strictly after
        // messages posted before self.close(). An error handler may already
        // have called terminate() and even opened a new port with this id.
        if closed {
            PORTS.with_borrow_mut(|ports| {
                if ports.get(&id).is_some_and(|port| Arc::ptr_eq(&port.stopped, &stopped)) {
                    ports.remove(&id);
                }
            });
        }
        if let Err(e) = result {
            log::error!("Worker callback: {e}");
        }
    });
}

fn run(
    page: rt::PageSender,
    id: u32,
    src: String,
    rx: mpsc::Receiver<Packet>,
    stopped: &Arc<AtomicBool>,
) -> Result<(), String> {
    let context = jsc::Context::new("ThreeRT worker");
    let c = context.ctx();
    #[cfg(target_os = "android")]
    let _guard = crate::jsc_android::watchdog::Guard::install(c, stopped.clone());
    let host = c.object();
    c.global().set(c, "__thread", host);
    let out = stopped.clone();
    host.set(
        c,
        "post",
        c.function(move |c, _, args| {
            if !out.load(Ordering::Acquire) {
                send(&page, id, out.clone(), Reply::Message(Packet::from_js(c, args)?));
            }
            Ok(c.undefined())
        }),
    );
    let start = Instant::now();
    host.set(
        c,
        "now",
        c.function(move |c, _, _| Ok(c.num(start.elapsed().as_secs_f64() * 1e3))),
    );
    host.set(
        c,
        "log",
        c.function(move |c, _, a| {
            if let Some(v) = a.first() {
                log::info!("[worker {id}] {}", v.to_string(c));
            }
            Ok(c.undefined())
        }),
    );
    #[cfg(target_os = "android")]
    crate::jsc_android::prepare(c)?;
    c.eval(SCRIPT, "worker-bootstrap.js")?;
    c.eval(&src, "worker.js")?;
    drop(src);
    let dispatch = c.global().get(c, "__workerReceive");
    let tick = c.global().get(c, "__workerTick");
    if !dispatch.is_function(c) || !tick.is_function(c) {
        return Err("Worker environment replaced".into());
    }
    let callback = Persistent::new(c, dispatch);
    let timer = Persistent::new(c, tick);
    while !stopped.load(Ordering::Acquire) {
        let delay = c.call(timer.get(), None, &[])?.to_num(c);
        if delay < 0.0 {
            break;
        } // self.close()
        let wait = Duration::from_millis(delay.clamp(1., 60_000.) as u64);
        #[cfg(target_os = "android")]
        crate::memory::chores();
        match rx.recv_timeout(wait) {
            Ok(message) => {
                if stopped.load(Ordering::Acquire) {
                    break;
                }
                message.deliver(c, callback.get())?;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    Ok(())
}

struct Slot;
impl Drop for Slot {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::Release);
    }
}

pub fn install(c: Ctx, native: Value) -> Result<(), String> {
    if !c.global().get(c, "Blob").is_function(c) {
        return Ok(());
    }
    rt::on_reset(reset);
    let host = c.object();
    native.set(c, "workers", host);
    host.set(
        c,
        "start",
        c.function(|c, _, args| {
            let [id, source, callback, ..] = args else {
                return Err("Missing Worker arguments".into());
            };
            let id = id.to_u32(c);
            let src = source.to_string(c);
            if id == 0 || src.len() > MAX_SOURCE || !callback.is_function(c) {
                return Err("Invalid Worker".into());
            }
            if PORTS.with_borrow(|p| p.contains_key(&id)) {
                return Err("Duplicate Worker".into());
            }
            ACTIVE
                .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                    (n < MAX_WORKERS).then_some(n + 1)
                })
                .map_err(|_| "Worker limit reached")?;
            let slot = Slot;
            let (tx, rx) = mpsc::sync_channel(256);
            let stopped = Arc::new(AtomicBool::new(false));
            let port = Port {
                tx,
                stopped: stopped.clone(),
                callback: Persistent::new(rt::ctx().ok_or("No page")?, *callback),
            };
            let page = rt::page_sender();
            std::thread::Builder::new()
                .name(format!("ThreeRT-worker-{id}"))
                .stack_size(4 * 1024 * 1024)
                .spawn(move || {
                    let _slot = slot;
                    let result = run(page.clone(), id, src, rx, &stopped);
                    if !stopped.load(Ordering::Acquire) {
                        send(&page, id, stopped, Reply::Closed(result));
                    }
                })
                .map_err(|e| e.to_string())?;
            PORTS.with_borrow_mut(|p| p.insert(id, port));
            Ok(c.undefined())
        }),
    );
    host.set(
        c,
        "post",
        c.function(|c, _, args| {
            let id = args.first().ok_or("Missing Worker id")?.to_u32(c);
            let packet = Packet::from_js(c, &args[1..])?;
            PORTS.with_borrow(|p| {
                let port = p.get(&id).ok_or("Worker is not running")?;
                // The worker can already be closed while its last replies
                // are waiting on this thread. Preserve those replies.
                match port.tx.try_send(packet) {
                    Ok(()) | Err(mpsc::TrySendError::Disconnected(_)) => Ok(()),
                    Err(mpsc::TrySendError::Full(_)) => Err("Worker queue full"),
                }
            })?;
            Ok(c.undefined())
        }),
    );
    host.set(
        c,
        "end",
        c.function(|c, _, args| {
            let id = args.first().ok_or("Missing Worker id")?.to_u32(c);
            PORTS.with_borrow_mut(|p| p.remove(&id));
            Ok(c.undefined())
        }),
    );
    c.eval(SCRIPT, "page-workers.js").map(|_| ())
}
