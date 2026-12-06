//! Main-thread runtime services shared by every host module.
//!
//! The JavaScript context, the GL context and the UI tree live on the main (AppKit) thread.
//! Worker threads (network, decoding, host services) never touch them; they `post`
//! closures that the main thread runs between frames, and the app is woken to do so.
//!
//! A "page" is one JS global context (one navigation). Everything a host module keeps for a page
//! — protected callbacks, timers, sockets — must be dropped in `reset_page` before the context is
//! released, so modules register a reset hook when they install themselves.

use std::any::Any;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use jsc::Ctx;

type Task = Box<dyn FnOnce() + Send>;

static QUEUE: Mutex<Vec<Task>> = Mutex::new(Vec::new());
static WAKER: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();
static START: OnceLock<Instant> = OnceLock::new();

/// Install the function that wakes the main event loop (called from any thread).
pub fn set_waker(f: impl Fn() + Send + Sync + 'static) {
    let _ = WAKER.set(Box::new(f));
}

/// Run `task` on the main thread soon. Callable from any thread.
pub fn post(task: impl FnOnce() + Send + 'static) {
    QUEUE.lock().unwrap().push(Box::new(task));
    if let Some(w) = WAKER.get() {
        w();
    }
}

/// Main thread: run everything posted so far. Returns how many tasks ran.
pub fn drain() -> usize {
    let tasks = std::mem::take(&mut *QUEUE.lock().unwrap());
    let n = tasks.len();
    for t in tasks {
        t();
    }
    n
}

/// Milliseconds since process start (monotonic).
pub fn now_ms() -> f64 {
    START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

/// Requests a page makes of the app; handled after the current JS call returns.
#[derive(Debug, Clone)]
pub enum AppRequest {
    /// Load a new URL (location.href = …, location.reload()).
    Navigate(String),
    /// A message for the host shell bridge.
    Shell(String, Vec<String>),
    /// window.close() and similar.
    CloseWindow,
    /// The page wants a frame (rAF registered, UI dirty, …).
    Redraw,
}

type Continuation = Box<dyn FnOnce(Ctx, Box<dyn Any + Send>)>;

thread_local! {
    static CTX: Cell<Option<Ctx>> = const { Cell::new(None) };
    static GEN: Cell<u64> = const { Cell::new(0) };
    static PAGE_START: Cell<f64> = const { Cell::new(0.0) };
    static NEXT_ID: Cell<u64> = const { Cell::new(1) };
    static PENDING: RefCell<HashMap<u64, (u64, Continuation)>> = RefCell::new(HashMap::new());
    static RESETS: RefCell<Vec<fn()>> = const { RefCell::new(Vec::new()) };
    static REQUESTS: RefCell<Vec<AppRequest>> = const { RefCell::new(Vec::new()) };
}

/// Main thread: a new page's context is live.
pub fn begin_page(c: Ctx) {
    GEN.with(|g| g.set(g.get() + 1));
    CTX.with(|x| x.set(Some(c)));
    PAGE_START.with(|p| p.set(now_ms()));
}

/// Main thread: drop every per-page resource (before the context is released).
pub fn reset_page() {
    CTX.with(|x| x.set(None));
    GEN.with(|g| g.set(g.get() + 1));
    let pending = PENDING.with(|p| std::mem::take(&mut *p.borrow_mut()));
    drop(pending);
    let hooks = RESETS.with(|r| r.borrow().clone());
    for h in hooks {
        h();
    }
}

/// Register a hook run by `reset_page` (idempotent per function pointer).
pub fn on_reset(f: fn()) {
    RESETS.with(|r| {
        let mut r = r.borrow_mut();
        if !r.iter().any(|g| std::ptr::fn_addr_eq(*g, f)) {
            r.push(f);
        }
    });
}

/// The live page context, if any.
pub fn ctx() -> Option<Ctx> {
    CTX.with(|x| x.get())
}

/// The current page generation (changes on every navigation / teardown).
pub fn page_gen() -> u64 {
    GEN.with(|g| g.get())
}

/// `performance.now()` for the current page.
pub fn page_now() -> f64 {
    now_ms() - PAGE_START.with(|p| p.get())
}

/// Run `work` on a worker thread, then `then` on the main thread with the page context — unless
/// the page went away meanwhile, in which case the result is dropped.
pub fn spawn<R: Send + 'static>(work: impl FnOnce() -> R + Send + 'static, then: impl FnOnce(Ctx, R) + 'static) {
    let id = NEXT_ID.with(|n| {
        let v = n.get();
        n.set(v + 1);
        v
    });
    let generation = page_gen();
    let cont: Continuation = Box::new(move |c, any| {
        if let Ok(r) = any.downcast::<R>() {
            then(c, *r)
        }
    });
    PENDING.with(|p| p.borrow_mut().insert(id, (generation, cont)));
    std::thread::Builder::new()
        .name("rt-worker".into())
        .spawn(move || {
            let r = work();
            post(move || complete(id, Box::new(r)));
        })
        .expect("spawn worker");
}

fn complete(id: u64, r: Box<dyn Any + Send>) {
    let Some((generation, cont)) = PENDING.with(|p| p.borrow_mut().remove(&id)) else { return };
    if generation != page_gen() {
        return;
    }
    if let Some(c) = ctx() {
        cont(c, r);
    }
}

/// Queue a request for the app (processed after the current JS call returns).
pub fn request(r: AppRequest) {
    REQUESTS.with(|q| q.borrow_mut().push(r));
    if let Some(w) = WAKER.get() {
        w();
    }
}

/// Main thread: take queued app requests.
pub fn take_requests() -> Vec<AppRequest> {
    REQUESTS.with(|q| std::mem::take(&mut *q.borrow_mut()))
}

/// Log an uncaught JS error the same way everywhere.
pub fn report(what: &str, err: &str) {
    eprintln!("[js] {what}: {err}");
}

// ------------------------------------------------------------------------------- host helpers

/// Does the page have animation-frame callbacks waiting (`__rt.pendingFrames()`)? A host can skip
/// a frame — and acquiring a drawable for it — when nothing would draw: a wake-up for a redraw
/// request, an occlusion change, or a frame the page asked for and then cancelled. True when the
/// page has no such entry point (an older runtime), so hosts stay correct either way.
pub fn frame_pending(c: Ctx) -> bool {
    let rt = c.global().get(c, "__rt");
    if !rt.is_object(c) {
        return true;
    }
    let f = rt.get(c, "pendingFrames");
    if !f.is_function(c) {
        return true;
    }
    c.call(f, Some(rt), &[]).map(|v| v.to_num(c) > 0.0).unwrap_or(true)
}

/// Have the page's garbage collected. JavaScriptCore collects as a page allocates; a page that has
/// gone still (a desktop pet at rest, a paused scene) allocates nothing and so keeps whatever its
/// loading left behind — file buffers, decoded data. Hosts call this once things settle (a few
/// seconds after the first frame). It is `JSGarbageCollect`: it tells the collector an object
/// graph was abandoned, so a full collection follows soon rather than within the call.
pub fn collect_garbage(c: Ctx) {
    c.gc();
}

/// macOS: run without malloc's large-block cache. Freed large blocks (a decoded 2048² image and
/// its upload copy are 16 MB each) stay in that cache, dirty, and count in the footprint: ~200 MB
/// for a desktop pet after loading its textures. The cache can only be turned off before malloc
/// starts, by environment (`MallocLargeCache=0`), so this restarts the process once with it set
/// — call it first thing in `main`. App bundles can set it in Info.plist's `LSEnvironment`
/// instead, which makes the restart unnecessary. The variable is then removed from this process's
/// environment so child processes start with the defaults. No-op elsewhere.
pub fn without_malloc_large_cache() {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::process::CommandExt;
        const VAR: &str = "MallocLargeCache";
        if std::env::var_os(VAR).is_some() {
            // SAFETY: called first thing in main, before any other thread exists
            unsafe { std::env::remove_var(VAR) };
            return;
        }
        if let Ok(exe) = std::env::current_exe() {
            let err = std::process::Command::new(exe).args(std::env::args_os().skip(1)).env(VAR, "0").exec();
            eprintln!("[threert-rt] restart without the malloc large cache failed: {err}");
        }
    }
}
