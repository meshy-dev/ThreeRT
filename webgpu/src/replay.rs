//! One ordered, bounded command stream per page. Only owned data crosses the
//! thread boundary. The worker never enters the VM or borrows a typed array.
//! Asynchronous observers register in submission order on the worker.
//! Present and synchronous observers join the CPU work without waiting for the GPU.

use crate::canvas::Canvas;
use crate::res::Change;
use crate::{Gpu, State, Stats, SubmitMode, cmd, encode_writes, flush_inline, frame_encoder, gpu};
use std::{
    mem,
    sync::mpsc::{self, Receiver, SyncSender},
    thread::{self, JoinHandle},
    time::Instant,
};

#[derive(Default, PartialEq, Eq)]
enum Progress {
    #[default]
    Idle,
    Encoding,
    FlushQueued,
}

#[derive(Default)]
pub(crate) struct Dispatcher {
    worker: Option<Worker>,
    unavailable: bool,
    progress: Progress,
    present_in_flight: bool,
    // The page owns first-use clears until a successful flush acknowledges them.
    sent_clears: Vec<u32>,
    free_staging: Vec<Vec<u8>>,
    free_ops: Vec<Vec<(u32, u64, u32, u32)>>,
    free_words: Vec<Vec<u32>>,
}

impl Dispatcher {
    pub(crate) fn pending(&self) -> bool {
        self.progress != Progress::Idle || self.present_in_flight
    }

    fn drain_recycled(&mut self) {
        let Some(w) = &self.worker else { return };
        while let Ok(r) = w.recycled.try_recv() {
            if r.staging.capacity() > 0 && self.free_staging.len() < 32 {
                self.free_staging.push(r.staging);
            }
            if r.ops.capacity() > 0 && self.free_ops.len() < 32 {
                self.free_ops.push(r.ops);
            }
            if r.words.capacity() > 0 && self.free_words.len() < 32 {
                self.free_words.push(r.words);
            }
        }
    }

    fn ready(&mut self) -> bool {
        if self.worker.is_none() && !self.unavailable {
            self.worker = gpu::get().and_then(Worker::start);
            self.unavailable = self.worker.is_none();
        }
        self.worker.is_some()
    }

    fn failed(&mut self) {
        // An interrupted packet cannot safely be replayed twice. Report
        // the loss, join the thread and handle future submissions inline.
        self.unavailable = true;
        self.progress = Progress::Idle;
        self.present_in_flight = false;
        self.sent_clears.clear();
        self.free_staging.clear();
        self.free_ops.clear();
        self.free_words.clear();
        self.worker = None;
        gpu::report(
            gpu::ErrKind::Internal,
            "WebGPU render worker stopped before completing queued work".into(),
        );
    }

    fn send(&mut self, job: Job) -> Result<(), Box<Job>> {
        // A disconnected channel returns ownership of an unstarted job.
        // Only this case is safe to retry on the page thread.
        let rejected = match &self.worker {
            Some(w) => match w.jobs.send(job) {
                Ok(()) => return Ok(()),
                Err(err) => err.0,
            },
            None => job,
        };
        self.failed();
        Err(Box::new(rejected))
    }
}

struct Recycled {
    staging: Vec<u8>,
    ops: Vec<(u32, u64, u32, u32)>,
    words: Vec<u32>,
}

struct Worker {
    jobs: SyncSender<Job>,
    done: Receiver<Reply>,
    present_done: Receiver<PresentReply>,
    recycled: Receiver<Recycled>,
    thread: Option<JoinHandle<()>>,
}

type Callback = Box<dyn FnOnce(&wgpu::Queue, Option<wgpu::SubmissionIndex>) + Send>;

enum Job {
    Submit(Packet, Vec<Vec<u32>>),
    SubmitOne(Packet, Vec<u32>),
    AfterSubmit(Packet, Callback),
    Flush(Packet, Vec<u32>),
    Present(Packet, Vec<u32>, Option<wgpu::SurfaceTexture>),
    Snapshot,
    Resources(Vec<Change>),
    Stop,
}

/// Writes and already encoded native work (e.g. acceleration structure builds)
/// belong immediately before these command streams, not at the end of the frame.
struct Packet {
    changes: Vec<Change>,
    staging: Vec<u8>,
    ops: Vec<(u32, u64, u32, u32)>,
    frame: Option<wgpu::CommandEncoder>,
    finished: Vec<wgpu::CommandBuffer>,
    uploads: bool,
    clears: Vec<u32>,
}

impl Packet {
    fn take(st: &mut State) -> Self {
        let mut clears = Vec::new();
        for canvas in st.canvases.iter().flatten() {
            if canvas.current != 0
                && canvas.pending_clear
                && !st.replay.sent_clears.contains(&canvas.current)
            {
                st.replay.sent_clears.push(canvas.current);
                clears.push(canvas.current);
            }
        }
        let (staging, ops) = if st.writes.ops.is_empty() {
            (Vec::new(), Vec::new())
        } else {
            st.replay.drain_recycled();
            (
                mem::replace(
                    &mut st.writes.staging,
                    st.replay.free_staging.pop().unwrap_or_default(),
                ),
                mem::replace(
                    &mut st.writes.ops,
                    st.replay.free_ops.pop().unwrap_or_default(),
                ),
            )
        };
        Self {
            changes: st.slab.changes(),
            staging,
            ops,
            frame: st.frame.take(),
            finished: mem::take(&mut st.finished),
            uploads: mem::take(&mut st.pending_uploads),
            clears,
        }
    }

    fn apply(mut self, st: &mut State, clears: &mut Vec<u32>) {
        st.slab.apply(mem::take(&mut self.changes));
        clears.append(&mut self.clears);
        self.restore(st);
    }

    // The page already owns the authoritative slab and canvas state.
    fn restore(self, st: &mut State) {
        if !self.ops.is_empty() || !self.staging.is_empty() {
            st.writes.staging = self.staging;
            st.writes.ops = self.ops;
        }
        st.frame = self.frame;
        st.finished.extend(self.finished);
        st.pending_uploads |= self.uploads;
    }
}

struct Reply {
    stats: Stats,
    clears: Vec<u32>,
}

struct PresentReply {
    stats: Stats,
}

fn send_recycled(tx: &SyncSender<Recycled>, st: &mut State, words: Option<Vec<u32>>) {
    let staging = if st.writes.staging.is_empty()
        && st.writes.staging.capacity() > 0
        && st.writes.staging.capacity() <= 16 << 20
    {
        mem::take(&mut st.writes.staging)
    } else {
        Vec::new()
    };
    let ops = if st.writes.ops.is_empty()
        && st.writes.ops.capacity() > 0
        && st.writes.ops.capacity() <= 65536
    {
        mem::take(&mut st.writes.ops)
    } else {
        Vec::new()
    };
    let words = words
        .filter(|v| v.capacity() > 0 && v.capacity() <= 256 * 1024)
        .map(|mut v| {
            v.clear();
            v
        })
        .unwrap_or_default();
    if staging.capacity() > 0 || ops.capacity() > 0 || words.capacity() > 0 {
        let _ = tx.try_send(Recycled { staging, ops, words });
    }
}

impl Worker {
    fn start(g: gpu::Handle) -> Option<Self> {
        let (jobs, rx) = mpsc::sync_channel(64);
        let (tx, done) = mpsc::channel();
        let (present_tx, present_done) = mpsc::channel();
        let (recycle_tx, recycled) = mpsc::sync_channel(64);
        let thread = thread::Builder::new()
            .name("webgpu-render".into())
            .spawn(move || {
                let mut st = State::default();
                let mut clears = Vec::new();
                while let Ok(job) = rx.recv() {
                    let start = Instant::now();
                    let remaining = match job {
                        Job::Stop => break,
                        Job::Resources(changes) => {
                            st.slab.apply(changes);
                            continue;
                        }
                        Job::Submit(packet, mut streams) => {
                            packet.apply(&mut st, &mut clears);
                            encode(&mut st, g.as_ref(), &streams, &mut clears);
                            send_recycled(&recycle_tx, &mut st, streams.pop());
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            continue;
                        }
                        Job::SubmitOne(packet, words) => {
                            packet.apply(&mut st, &mut clears);
                            encode(&mut st, g.as_ref(), std::slice::from_ref(&words), &mut clears);
                            send_recycled(&recycle_tx, &mut st, Some(words));
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            continue;
                        }
                        Job::AfterSubmit(packet, register) => {
                            packet.apply(&mut st, &mut clears);
                            let submission = flush_inline(&mut st, g.as_ref(), false);
                            register(&g.queue, submission);
                            send_recycled(&recycle_tx, &mut st, None);
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            // The page can keep recording against the same canvas.
                            // Only a synchronous flush acknowledges the pending clears.
                            continue;
                        }
                        Job::Flush(packet, release) => {
                            packet.apply(&mut st, &mut clears);
                            flush_inline(&mut st, g.as_ref(), false);
                            send_recycled(&recycle_tx, &mut st, None);
                            // Release direct swapchain references before the host can
                            // present or resize, even if the page never submits again.
                            for id in release {
                                st.slab.discard(id);
                            }
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            mem::take(&mut clears)
                        }
                        Job::Present(packet, release, frame) => {
                            packet.apply(&mut st, &mut clears);
                            flush_inline(&mut st, g.as_ref(), false);
                            send_recycled(&recycle_tx, &mut st, None);
                            for id in release {
                                st.slab.discard(id);
                            }
                            clears.clear();
                            st.stats.replay_ns += start.elapsed().as_nanos() as u64;
                            if let Some(frame) = frame {
                                if !crate::gpu::is_lost() {
                                    g.queue.present(frame);
                                } else {
                                    drop(frame);
                                }
                            }
                            if present_tx
                                .send(PresentReply {
                                    stats: mem::take(&mut st.stats),
                                })
                                .is_err()
                            {
                                break;
                            }
                            continue;
                        }
                        Job::Snapshot => Vec::new(),
                    };
                    if tx
                        .send(Reply {
                            stats: mem::take(&mut st.stats),
                            clears: remaining,
                        })
                        .is_err()
                    {
                        break;
                    }
                }
            })
            .ok()?;
        Some(Self {
            jobs,
            done,
            present_done,
            recycled,
            thread: Some(thread),
        })
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.jobs.send(Job::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Reuse a previously allocated command-word buffer (from inline or threaded replay).
pub(crate) fn take_command_words(st: &mut State) -> Vec<u32> {
    if st.command_words.capacity() > 0 {
        let mut v = mem::take(&mut st.command_words);
        v.clear();
        return v;
    }
    st.replay.drain_recycled();
    st.replay.free_words.pop().unwrap_or_default()
}

fn enqueue(st: &mut State, streams: &mut Vec<Vec<u32>>) -> bool {
    let job = Job::Submit(Packet::take(st), mem::take(streams));
    if let Err(job) = st.replay.send(job) {
        let Job::Submit(packet, original) = *job else {
            unreachable!()
        };
        packet.restore(st);
        *streams = original;
        return false;
    }
    st.replay.progress = Progress::Encoding;
    st.stats.async_submits += 1;
    true
}

fn enqueue_one(st: &mut State, words: Vec<u32>) -> Result<(), Vec<u32>> {
    let job = Job::SubmitOne(Packet::take(st), words);
    if let Err(job) = st.replay.send(job) {
        let Job::SubmitOne(packet, original) = *job else {
            unreachable!()
        };
        packet.restore(st);
        return Err(original);
    }
    st.replay.progress = Progress::Encoding;
    st.stats.async_submits += 1;
    Ok(())
}

pub(crate) fn submit(st: &mut State, g: &Gpu, streams: &mut Vec<Vec<u32>>) {
    // Upload deduplication needs immediate buffer-write feedback, and GPU
    // timestamp queries and page error scopes are local to their owner.
    if crate::submit_mode() == SubmitMode::Threaded
        && !st.tuned
        && st.timer.is_none()
        && !gpu::has_scope()
        && st.replay.ready()
        && enqueue(st, streams)
    {
        return;
    }
    if st.replay.pending() {
        flush(st);
    }
    encode(st, g, streams, &mut Vec::new());
}

pub(crate) fn submit_one(st: &mut State, g: &Gpu, mut words: Vec<u32>) {
    if crate::submit_mode() == SubmitMode::Threaded
        && !st.tuned
        && st.timer.is_none()
        && !gpu::has_scope()
        && st.replay.ready()
    {
        match enqueue_one(st, words) {
            Ok(()) => return,
            Err(original) => words = original,
        }
    }
    if st.replay.pending() {
        flush(st);
    }
    encode(st, g, std::slice::from_ref(&words), &mut Vec::new());
    if words.capacity() > 0 && words.capacity() <= 256 * 1024 {
        words.clear();
        st.command_words = words;
    }
}

/// Flush all earlier commands and register the observer before later work.
/// Keep the worker pending until the next synchronous boundary. No reply is
/// needed to deliver a completion to the page's thread-safe event queue.
pub(crate) fn after_submit(
    st: &mut State,
    g: &Gpu,
    register: impl FnOnce(&wgpu::Queue, Option<wgpu::SubmissionIndex>) + Send + 'static,
) {
    if !st.replay.pending() {
        let submission = flush_inline(st, g, false);
        register(&g.queue, submission);
        return;
    }
    // Native work can already reference chunks allocated on the page. Attach
    // their remapping to the last encoder in this submission, so future writes
    // can proceed without either reusing them early or awaiting a page join.
    if st.writes.belt_active {
        let encoder = frame_encoder(&mut st.frame, g);
        st.writes
            .belt
            .as_mut()
            .unwrap()
            .finish_and_recall_on_submit(encoder);
        st.writes.belt_active = false;
    }
    if let Err(register) = enqueue_callback(st, Box::new(register)) {
        let submission = flush_inline(st, g, false);
        register(&g.queue, submission);
    }
}

fn enqueue_callback(st: &mut State, register: Callback) -> Result<(), Callback> {
    let start = Instant::now();
    let job = Job::AfterSubmit(Packet::take(st), register);
    if let Err(job) = st.replay.send(job) {
        let Job::AfterSubmit(packet, register) = *job else {
            unreachable!()
        };
        packet.restore(st);
        return Err(register);
    }
    st.replay.progress = Progress::FlushQueued;
    st.stats.async_callbacks += 1;
    st.stats.submit_ns += start.elapsed().as_nanos() as u64;
    Ok(())
}

fn merge_stats(dst: &mut Stats, src: Stats) {
    dst.replay_ns += src.replay_ns;
    dst.replay_stage_ns += src.write_ns;
    dst.replay_queue_ns += src.submit_ns;
    dst.upload_bytes += src.upload_bytes;
    dst.upload_ops += src.upload_ops;
    dst.draws += src.draws;
    dst.bundle_draws += src.bundle_draws;
    dst.cached_draws += src.cached_draws;
    dst.bundle_builds += src.bundle_builds;
    dst.passes += src.passes;
    dst.submits += src.submits;
    #[cfg(feature = "native-raster")]
    dst.raster.add(src.raster);
}

pub(crate) fn poll_present(st: &mut State) {
    if !st.replay.present_in_flight {
        return;
    }
    let reply = match st.replay.worker.as_ref().map(|w| w.present_done.try_recv()) {
        Some(Ok(reply)) => reply,
        Some(Err(mpsc::TryRecvError::Empty)) => return,
        Some(Err(mpsc::TryRecvError::Disconnected)) | None => {
            st.replay.failed();
            return;
        }
    };
    st.replay.present_in_flight = false;
    merge_stats(&mut st.stats, reply.stats);
    st.replay.drain_recycled();
}

pub(crate) fn wait_present(st: &mut State) {
    if !st.replay.present_in_flight {
        return;
    }
    let reply = match st.replay.worker.as_ref().map(|w| w.present_done.try_recv()) {
        Some(Ok(reply)) => reply,
        Some(Err(mpsc::TryRecvError::Empty)) => {
            let start = Instant::now();
            let received = st
                .replay
                .worker
                .as_ref()
                .and_then(|w| w.present_done.recv().ok());
            let wait = start.elapsed().as_nanos() as u64;
            let Some(reply) = received else {
                st.replay.failed();
                return;
            };
            st.stats.replay_wait_ns += wait;
            st.stats.submit_ns += wait;
            reply
        }
        Some(Err(mpsc::TryRecvError::Disconnected)) | None => {
            st.replay.failed();
            return;
        }
    };
    st.replay.present_in_flight = false;
    merge_stats(&mut st.stats, reply.stats);
    st.replay.drain_recycled();
}

fn enqueue_present(
    st: &mut State,
    release: Vec<u32>,
    frame: Option<wgpu::SurfaceTexture>,
) -> Result<(), Option<wgpu::SurfaceTexture>> {
    let packet = Packet::take(st);
    st.replay.sent_clears.clear();
    st.replay.progress = Progress::Idle;
    if let Err(job) = st.replay.send(Job::Present(packet, release, frame)) {
        let Job::Present(packet, _, frame) = *job else {
            unreachable!()
        };
        packet.restore(st);
        return Err(frame);
    }
    st.replay.present_in_flight = true;
    Ok(())
}

pub(crate) fn present(
    st: &mut State,
    g: &Gpu,
    release: Vec<u32>,
    frame: wgpu::SurfaceTexture,
) {
    if st.replay.present_in_flight {
        wait_present(st);
    }
    if st.replay.worker.is_none() {
        flush_inline(st, g, true);
        if !gpu::is_lost() {
            g.queue.present(frame);
        }
        return;
    }
    if st.writes.belt_active {
        let encoder = frame_encoder(&mut st.frame, g);
        st.writes
            .belt
            .as_mut()
            .unwrap()
            .finish_and_recall_on_submit(encoder);
        st.writes.belt_active = false;
    }
    if let Err(frame) = enqueue_present(st, release, Some(frame)) {
        flush_inline(st, g, true);
        if let Some(frame) = frame {
            if !gpu::is_lost() {
                g.queue.present(frame);
            }
        }
    }
}

fn join(st: &mut State, job: Job) -> Option<Vec<u32>> {
    let start = Instant::now();
    if let Err(job) = st.replay.send(job) {
        if let Job::Flush(packet, _) = *job {
            packet.restore(st);
            if let Some(g) = gpu::get() {
                flush_inline(st, g.as_ref(), false);
            }
        }
        return None;
    }
    if st.replay.present_in_flight {
        let Some(PresentReply { stats }) = st
            .replay
            .worker
            .as_ref()
            .and_then(|w| w.present_done.recv().ok())
        else {
            st.replay.failed();
            return None;
        };
        st.replay.present_in_flight = false;
        merge_stats(&mut st.stats, stats);
    }
    let Some(Reply { stats, clears }) = st.replay.worker.as_ref().and_then(|w| w.done.recv().ok())
    else {
        st.replay.failed();
        return None;
    };
    let wait = start.elapsed().as_nanos() as u64;
    st.stats.replay_wait_ns += wait;
    st.stats.submit_ns += wait;
    merge_stats(&mut st.stats, stats);
    Some(clears)
}

/// A timer turn that only queued an asynchronous observer has no canvas
/// to present. Its flush is already in the FIFO. Later commands, writes,
/// uploads or an acquired canvas still require the ordinary boundary.
pub(crate) fn frame_submitted(st: &State) -> bool {
    st.replay.progress == Progress::FlushQueued
        && !st.replay.present_in_flight
        && st.replay.sent_clears.is_empty()
        && st.writes.ops.is_empty()
        && st.frame.is_none()
        && st.finished.is_empty()
        && !st.pending_uploads
        && st.timer.is_none()
        && st.canvases.iter().flatten().all(|c| c.current == 0)
}

/// Inspect the counters without making an observable queue submission.
pub(crate) fn snapshot(st: &mut State) {
    poll_present(st);
    if st.replay.progress == Progress::Idle {
        wait_present(st);
    } else {
        join(st, Job::Snapshot);
    }
}

/// An idle page can drop the whole scene without another submit. Let the
/// mirror release the corresponding handles after the host removes its views.
pub(crate) fn idle(st: &mut State) {
    if st.replay.worker.is_some() {
        let changes = st.slab.changes();
        if !changes.is_empty() {
            let _ = st.replay.send(Job::Resources(changes));
        }
    }
}

pub(crate) fn flush(st: &mut State) {
    let packet = Packet::take(st);
    let mut release = Vec::new();
    for c in st.canvases.iter().flatten() {
        if c.current != 0 && c.owned.as_ref().map(|o| o.0) != Some(c.current) {
            release.push(c.current);
            release.extend_from_slice(&c.direct_views);
        }
    }
    // A mid-frame flush can be followed by another use of the same texture.
    for &id in &release {
        st.slab.resend(id);
    }
    // Native encoding on the producer can also have used its own staging belt.
    st.writes.finish_belt();
    let clears = join(st, Job::Flush(packet, release));
    st.replay.progress = Progress::Idle;
    st.replay.sent_clears.clear();
    st.replay.drain_recycled();
    if st.writes.staging.capacity() == 0 {
        if let Some(buf) = st.replay.free_staging.pop() {
            st.writes.staging = buf;
        }
    }
    if st.writes.ops.capacity() == 0 {
        if let Some(ops) = st.replay.free_ops.pop() {
            st.writes.ops = ops;
        }
    }
    if st.command_words.capacity() == 0 {
        if let Some(words) = st.replay.free_words.pop() {
            st.command_words = words;
        }
    }
    if !gpu::is_lost() {
        if let Some(belt) = &mut st.writes.belt {
            belt.recall();
        }
    }
    if let Some(clears) = clears {
        for c in st.canvases.iter_mut().flatten() {
            c.pending_clear = clears.contains(&c.current);
        }
    }
}

struct CanvasHooks<'a> {
    canvases: &'a [Option<Canvas>],
    pending: &'a [u32],
    used: Vec<u32>,
    timer: Option<&'a mut crate::timing::Timer>,
    history: &'a mut crate::uploads::History,
}

impl cmd::Hooks for CanvasHooks<'_> {
    fn buffer_written(&mut self, id: u32) {
        self.history.forget(id);
    }

    fn profile(&mut self) -> Option<crate::timing::RenderProfile> {
        self.timer.as_ref()?.profile()
    }

    fn finish_profile(&mut self, pass: crate::timing::RenderProfile) {
        if let Some(timer) = self.timer.as_mut() {
            timer.finish_profile(pass);
        }
    }

    fn canvas_use(&mut self, texture: u32, load: bool) -> bool {
        let first = self.pending.contains(&texture)
            || self
                .canvases
                .iter()
                .flatten()
                .any(|c| c.current == texture && c.pending_clear);
        if first && !self.used.contains(&texture) {
            self.used.push(texture);
            return load;
        }
        false
    }
}

/// Both paths use one encoder and validation scope per WebGPU submit.
fn encode(st: &mut State, g: &Gpu, streams: &[Vec<u32>], pending: &mut Vec<u32>) {
    let mut writes = st.frame.take();
    if !st.writes.ops.is_empty() {
        encode_writes(st, g, frame_encoder(&mut writes, g));
    }
    if let Some(enc) = writes {
        st.finished.push(enc.finish());
    }
    // its command buffers in an encoder of their own: an invalid one is dropped (and its error
    // reported), so it cannot fail the frame's other command buffers in the batched submit
    let mut enc = g
        .device
        .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
    let scope = g.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let State {
        slab,
        canvases,
        stats,
        finished,
        timer,
        history,
        ..
    } = st;
    let mut counts = cmd::Counts::default();
    let checkpoint = timer.as_ref().map_or(0, crate::timing::Timer::checkpoint);
    let mut hooks = CanvasHooks {
        canvases,
        pending,
        used: Vec::new(),
        timer: timer.as_mut(),
        history,
    };
    let mut decoded = Ok(());
    let mut bundles = mem::take(&mut slab.bundles);
    for words in streams {
        let cache = Some((&g.device, &mut bundles));
        if let Err(e) = cmd::encode_stream(&mut enc, slab, words, &mut hooks, &mut counts, cache) {
            decoded = Err(e);
            break;
        }
    }
    let used = hooks.used;
    let cb = enc.finish();
    let invalid = pollster::block_on(scope.pop());
    if decoded.is_err() || invalid.is_some() {
        if let Some(timer) = timer {
            timer.rollback(checkpoint);
        }
    }
    match (decoded, invalid) {
        (Ok(()), None) => {
            slab.bundles = bundles;
            // An invalid submit must not consume a canvas's first-use clear.
            if !used.is_empty() {
                pending.retain(|id| !used.contains(id));
                for c in canvases.iter_mut().flatten() {
                    if used.contains(&c.current) {
                        c.pending_clear = false;
                    }
                }
            }
            #[cfg(feature = "native-raster")]
            stats.raster.add(counts.raster);
            finished.push(cb);
        }
        (Err(e), _) => gpu::validation(format!("GPUQueue.submit: {e}")),
        (Ok(()), Some(e)) => crate::gpu::sink_wgpu(e),
    }
    stats.passes += counts.passes as u64;
    stats.draws += counts.draws as u64;
    stats.bundle_draws += counts.bundle_draws as u64;
    stats.cached_draws += counts.cached_draws as u64;
    stats.bundle_builds += counts.bundle_builds as u64;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::Sender;
    use std::time::Duration;

    fn page() -> (State, Receiver<Job>, Sender<Reply>, Sender<PresentReply>) {
        let mut st = State::default();
        let (jobs, rx) = mpsc::sync_channel(64);
        let (tx, done) = mpsc::channel();
        let (present_tx, present_done) = mpsc::channel();
        let (_rtx, recycled) = mpsc::sync_channel(64);
        st.replay.worker = Some(Worker {
            jobs,
            done,
            present_done,
            recycled,
            thread: None,
        });
        let mut canvas = Canvas::new(false, 1, 1);
        canvas.current = 17;
        canvas.pending_clear = true;
        st.canvases.push(Some(canvas));
        (st, rx, tx, present_tx)
    }

    #[test]
    fn rejected_submit_returns_the_unstarted_work_for_inline_encoding() {
        let (mut st, rx, _tx, _ptx) = page();
        drop(rx);
        st.writes.staging = vec![1, 2, 3, 4];
        st.writes.ops.push((42, 0, 0, 4));
        st.pending_uploads = true;
        let mut streams = vec![vec![123]];
        let (queued, error) = gpu::capture(|| enqueue(&mut st, &mut streams));
        assert!(!queued && error.is_some());
        assert!(!st.replay.pending() && !st.replay.ready());
        assert_eq!(st.stats.async_submits, 0);
        assert_eq!(streams, [vec![123]]);
        assert_eq!(st.writes.staging, [1, 2, 3, 4]);
        assert_eq!(st.writes.ops, [(42, 0, 0, 4)]);
        assert!(st.pending_uploads);
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn rejected_submit_one_returns_words_and_packet() {
        let (mut st, rx, _tx, _ptx) = page();
        drop(rx);
        st.writes.staging = vec![1, 2, 3, 4];
        st.writes.ops.push((42, 0, 0, 4));
        st.pending_uploads = true;
        let (result, error) = gpu::capture(|| enqueue_one(&mut st, vec![7, 8, 9]));
        assert!(error.is_some());
        assert_eq!(result, Err(vec![7, 8, 9]));
        assert!(!st.replay.pending() && !st.replay.ready());
        assert_eq!(st.stats.async_submits, 0);
        assert_eq!(st.writes.staging, [1, 2, 3, 4]);
        assert_eq!(st.writes.ops, [(42, 0, 0, 4)]);
        assert!(st.pending_uploads);
    }

    #[test]
    fn callbacks_queue_in_order_without_an_ack_or_a_second_clear() {
        let (mut st, rx, _tx, _ptx) = page();
        assert!(enqueue(&mut st, &mut vec![vec![1]]));
        st.writes.staging = vec![4; 4];
        st.writes.ops.push((1, 0, 0, 4));
        assert!(enqueue_callback(&mut st, Box::new(|_, _| {})).is_ok());
        assert!(enqueue(&mut st, &mut vec![vec![2]]));
        assert!(st.replay.pending());
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
        assert_eq!((st.stats.async_callbacks, st.stats.replay_wait_ns), (1, 0));
        let Job::Submit(before, a) = rx.try_recv().unwrap() else {
            panic!()
        };
        let Job::AfterSubmit(packet, _) = rx.try_recv().unwrap() else {
            panic!()
        };
        let Job::Submit(after, b) = rx.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!((a, b), (vec![vec![1]], vec![vec![2]]));
        assert_eq!(before.clears, [17]);
        assert!(packet.clears.is_empty() && after.clears.is_empty());
        assert_eq!(packet.staging, [4; 4]);
        assert!(before.ops.is_empty() && after.ops.is_empty());
    }

    #[test]
    fn only_an_already_submitted_offscreen_turn_can_skip_the_join() {
        let (mut st, _rx, _tx, _ptx) = page();
        st.canvases.clear();
        assert!(enqueue(&mut st, &mut Vec::new()));
        assert!(!frame_submitted(&st));
        assert!(enqueue_callback(&mut st, Box::new(|_, _| {})).is_ok());
        assert!(frame_submitted(&st));
        st.replay.present_in_flight = true;
        assert!(!frame_submitted(&st));
        st.replay.present_in_flight = false;
        st.pending_uploads = true;
        assert!(!frame_submitted(&st));
        st.pending_uploads = false;
        st.writes.ops.push((2, 0, 0, 4));
        assert!(!frame_submitted(&st));
        st.writes.ops.clear();
        let mut canvas = Canvas::new(false, 1, 1);
        canvas.current = 8;
        st.canvases.push(Some(canvas));
        assert!(!frame_submitted(&st));
        st.canvases.clear();
        assert!(enqueue(&mut st, &mut Vec::new()));
        assert!(!frame_submitted(&st));
    }

    #[test]
    fn rejected_callback_returns_the_registration_and_its_writes() {
        let (mut st, rx, _tx, _ptx) = page();
        assert!(enqueue(&mut st, &mut Vec::new()));
        drop(rx);
        st.writes.staging = vec![5; 4];
        st.writes.ops.push((2, 0, 0, 4));
        let (result, error) = gpu::capture(|| enqueue_callback(&mut st, Box::new(|_, _| {})));
        assert!(result.is_err() && error.is_some());
        assert!(!st.replay.pending() && !st.replay.ready());
        assert_eq!(st.stats.async_callbacks, 0);
        assert_eq!(st.writes.staging, [5; 4]);
        assert_eq!(st.writes.ops, [(2, 0, 0, 4)]);
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn rejected_flush_preserves_both_old_and_new_canvas_state() {
        let (mut st, rx, _tx, _ptx) = page();
        assert!(enqueue(&mut st, &mut Vec::new()));
        drop(rx);
        // Another canvas acquired its target between submit and flush.
        for (id, pending) in [(18, true), (19, false)] {
            let mut canvas = Canvas::new(false, 1, 1);
            canvas.current = id;
            canvas.pending_clear = pending;
            st.canvases.push(Some(canvas));
        }
        let (_, error) = gpu::capture(|| flush(&mut st));
        assert!(error.is_some());
        let pending: Vec<_> = st
            .canvases
            .iter()
            .flatten()
            .map(|c| c.pending_clear)
            .collect();
        assert_eq!(pending, [true, true, false]);
    }

    #[test]
    fn interrupted_flush_keeps_unconfirmed_clears() {
        let (mut st, rx, tx, _ptx) = page();
        assert!(enqueue(&mut st, &mut vec![vec![123]]));
        // The worker accepted the commands but stopped before replying.
        drop(tx);
        let (_, error) = gpu::capture(|| flush(&mut st));
        assert!(error.is_some());
        assert!(matches!(rx.recv(), Ok(Job::Submit(..))));
        assert!(matches!(rx.recv(), Ok(Job::Flush(..))));
        assert!(!st.replay.pending());
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn only_flush_acknowledges_a_clear_once_per_batch() {
        let (mut st, rx, tx, _ptx) = page();
        for expected in [vec![17], vec![]] {
            assert!(enqueue(&mut st, &mut Vec::new()));
            let Ok(Job::Submit(packet, _)) = rx.recv() else {
                panic!()
            };
            assert_eq!(packet.clears, expected);
        }
        let acknowledge = || {
            tx.send(Reply {
                stats: Stats::default(),
                clears: vec![],
            })
            .unwrap()
        };
        acknowledge();
        snapshot(&mut st);
        assert!(st.canvases[0].as_ref().unwrap().pending_clear);
        acknowledge();
        flush(&mut st);
        assert!(!st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn async_present_and_poll_present_drain_reply_and_merge_stats() {
        let (mut st, rx, _tx, ptx) = page();
        assert!(enqueue_one(&mut st, vec![10, 20]).is_ok());
        assert!(enqueue_present(&mut st, vec![17, 18], None).is_ok());
        assert!(st.replay.present_in_flight);
        assert!(st.replay.progress == Progress::Idle);
        assert!(st.replay.pending());
        assert!(st.replay.sent_clears.is_empty());

        let Job::SubmitOne(sub_pkt, words) = rx.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(sub_pkt.clears, [17]);
        assert_eq!(words, [10, 20]);
        let Job::Present(pres_pkt, release, frame) = rx.try_recv().unwrap() else {
            panic!()
        };
        assert!(pres_pkt.clears.is_empty());
        assert_eq!(release, [17, 18]);
        assert!(frame.is_none());

        // Non-blocking poll leaves present_in_flight set while reply is pending.
        poll_present(&mut st);
        assert!(st.replay.present_in_flight);
        assert!(st.replay.pending());

        ptx.send(PresentReply {
            stats: Stats {
                draws: 7,
                submits: 1,
                replay_ns: 500,
                write_ns: 100,
                submit_ns: 200,
                ..Stats::default()
            },
        })
        .unwrap();
        poll_present(&mut st);
        assert!(!st.replay.present_in_flight);
        assert!(!st.replay.pending());
        assert_eq!(st.stats.draws, 7);
        assert_eq!(st.stats.submits, 1);
        assert_eq!(st.stats.replay_ns, 500);
        assert_eq!(st.stats.replay_stage_ns, 100);
        assert_eq!(st.stats.replay_queue_ns, 200);
        assert_eq!(st.stats.replay_wait_ns, 0);
    }

    #[test]
    fn wait_present_with_next_frame_submit_one_queued_behind_present() {
        let (mut st, rx, _tx, ptx) = page();
        assert!(enqueue_one(&mut st, vec![1]).is_ok());
        assert!(enqueue_present(&mut st, vec![17], None).is_ok());
        // Frame N+1 enqueues work behind Frame N's Job::Present.
        assert!(enqueue_one(&mut st, vec![2, 3]).is_ok());
        assert!(st.replay.present_in_flight);
        assert!(st.replay.progress == Progress::Encoding);

        assert!(matches!(rx.try_recv(), Ok(Job::SubmitOne(_, w)) if w == [1]));
        assert!(matches!(rx.try_recv(), Ok(Job::Present(_, r, None)) if r == [17]));
        assert!(matches!(rx.try_recv(), Ok(Job::SubmitOne(_, w)) if w == [2, 3]));

        // Fast path: reply already queued records 0 wait.
        ptx.send(PresentReply {
            stats: Stats {
                draws: 3,
                ..Stats::default()
            },
        })
        .unwrap();
        wait_present(&mut st);
        assert!(!st.replay.present_in_flight);
        assert!(st.replay.progress == Progress::Encoding);
        assert!(st.replay.pending());
        assert_eq!(st.stats.draws, 3);
        assert_eq!(st.stats.replay_wait_ns, 0);

        // Blocking path: reply arrives after try_recv sees Empty and records wait time.
        assert!(enqueue_present(&mut st, vec![19], None).is_ok());
        assert!(matches!(rx.try_recv(), Ok(Job::Present(_, r, None)) if r == [19]));
        let sender = thread::spawn(move || {
            thread::sleep(Duration::from_millis(5));
            ptx.send(PresentReply {
                stats: Stats {
                    draws: 5,
                    ..Stats::default()
                },
            })
            .unwrap();
        });
        wait_present(&mut st);
        sender.join().unwrap();
        assert!(!st.replay.present_in_flight);
        assert!(!st.replay.pending());
        assert_eq!(st.stats.draws, 8);
        assert!(st.stats.replay_wait_ns > 0);
        assert!(st.stats.submit_ns >= st.stats.replay_wait_ns);
    }

    #[test]
    fn flush_and_snapshot_drain_present_and_done_replies_in_order() {
        // 1. snapshot() while Idle + present_in_flight drains present_done without Job::Snapshot.
        let (mut st, rx, _tx, ptx) = page();
        assert!(enqueue_present(&mut st, vec![17], None).is_ok());
        assert!(matches!(rx.try_recv(), Ok(Job::Present(..))));
        ptx.send(PresentReply {
            stats: Stats {
                draws: 4,
                ..Stats::default()
            },
        })
        .unwrap();
        snapshot(&mut st);
        assert!(rx.try_recv().is_err());
        assert!(!st.replay.present_in_flight);
        assert_eq!(st.stats.draws, 4);

        // 2. flush() with present_in_flight + Frame N+1 SubmitOne drains present_done before done.
        let (mut st, rx, tx, ptx) = page();
        assert!(enqueue_present(&mut st, vec![17], None).is_ok());
        assert!(enqueue_one(&mut st, vec![9]).is_ok());
        let worker = thread::spawn(move || {
            assert!(matches!(rx.recv(), Ok(Job::Present(..))));
            assert!(matches!(rx.recv(), Ok(Job::SubmitOne(..))));
            assert!(matches!(rx.recv(), Ok(Job::Flush(..))));
            ptx.send(PresentReply {
                stats: Stats {
                    passes: 2,
                    ..Stats::default()
                },
            })
            .unwrap();
            tx.send(Reply {
                stats: Stats {
                    passes: 5,
                    ..Stats::default()
                },
                clears: vec![],
            })
            .unwrap();
        });
        flush(&mut st);
        worker.join().unwrap();
        assert!(!st.replay.present_in_flight);
        assert!(!st.replay.pending());
        assert_eq!(st.stats.passes, 7);
        assert!(!st.canvases[0].as_ref().unwrap().pending_clear);
    }

    #[test]
    fn rejected_present_restores_packet_and_marks_worker_failed() {
        let (mut st, rx, _tx, _ptx) = page();
        assert!(enqueue_one(&mut st, vec![1]).is_ok());
        drop(rx);
        st.writes.staging = vec![9, 8, 7, 6];
        st.writes.ops.push((3, 0, 0, 4));
        st.pending_uploads = true;
        let (result, error) = gpu::capture(|| enqueue_present(&mut st, vec![17], None));
        assert!(result.is_err() && error.is_some());
        assert!(!st.replay.present_in_flight);
        assert!(!st.replay.pending() && !st.replay.ready());
        assert_eq!(st.writes.staging, [9, 8, 7, 6]);
        assert_eq!(st.writes.ops, [(3, 0, 0, 4)]);
        assert!(st.pending_uploads);
    }
}
