#![cfg_attr(not(target_os = "macos"), allow(dead_code))]
//! The Web Audio subset pages use, mixed into the default output device (AUHAL or AAudio): oscillators,
//! buffer sources, gains, biquad filters, a dynamics compressor, delay lines and a stereo panner, with
//! AudioParam automation, in stereo.
//!
//! Rendering follows the spec's model: the graph renders 128-frame quanta (k-rate params take
//! their value at a quantum's start), each node's output is mono or stereo (mono up-mixes to both
//! speakers, stereo down-mixes to (L + R) / 2 where one channel is wanted), and the destination
//! sums what reaches it. A delay in a feedback cycle reads before the rest of the cycle and writes
//! after it. A cycle without a delay hears silence from the part not yet rendered.
//!
//! Energy: the device runs only while something can sound. It starts on the first `start()`
//! (on a helper thread, so the main thread never waits for CoreAudio) and is torn down after 1 s
//! with no live source, so an idle page has no audio thread. While the device is off, every
//! context's `currentTime` follows the monotonic clock instead, so time keeps moving as in Chromium.
//! While the device is starting the clock holds still: a sound scheduled at `currentTime` plays in
//! full once the first buffer renders instead of being cut by the start-up latency.
//!
//! Threads: the main thread builds nodes and buffers and queues commands (`submit`); the render
//! callback applies them at the start of each buffer with `try_lock`, so it never waits on the
//! page. Graph state lives in `MIXER`, which only the render callback touches while the device
//! runs. The render callback neither blocks nor (in steady state) allocates or frees: node buses
//! and delay lines are allocated with the node on the main thread, finished nodes and replaced
//! event lists and buffers go to a trash list, and the device's helper thread (alive exactly as
//! long as the device) empties the trash, delivers `ended`, and stops the device when the render
//! callback asks. Sample data crosses as `Arc<BufData>`: the page's buffer is copied once when a
//! source starts (when the spec acquires its content), never by the render callback.

pub mod decode;
pub mod dsp;

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use dsp::{BiquadState, CompressorCurve, Envelope, EnvelopeRates, FilterType};

/// Frames per render quantum.
pub const QUANTUM: usize = 128;

// ---------------------------------------------------------------- AudioParam timeline

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Ev {
    Set { t: f64, v: f32 },
    Linear { t: f64, v: f32, t0: f64 },
    Exp { t: f64, v: f32, t0: f64 },
    Target { t: f64, v: f32, tau: f64 },
}

impl Ev {
    fn time(&self) -> f64 {
        match *self {
            Ev::Set { t, .. } | Ev::Linear { t, .. } | Ev::Exp { t, .. } | Ev::Target { t, .. } => t,
        }
    }
    /// Event types as the page encodes them: [type, time, value, tau, scheduledAt] per event.
    pub fn from_flat(f: &[f64]) -> Option<Ev> {
        let (ty, t, v, tau, t0) = (f[0] as u32, f[1], f[2] as f32, f[3], f[4]);
        Some(match ty {
            0 => Ev::Set { t, v },
            1 => Ev::Linear { t, v, t0 },
            2 => Ev::Exp { t, v, t0 },
            3 => Ev::Target { t, v, tau },
            _ => return None,
        })
    }
}

/// A quantum reads the timeline in chronological order. Resolve the chain of
/// overlapping targets once on entry, then only when crossing another event.
/// No allocations or recursion on the audio callback, even for long schedules.
struct Automation<'a> {
    remaining: &'a [Ev],
    prev: Option<Ev>,
    // Value at the start of a target curve, or the endpoint of a set/ramp.
    anchor: f32,
}

impl<'a> Automation<'a> {
    fn new(events: &'a [Ev], intrinsic: f32, t: f64) -> Self {
        let end = events.partition_point(|e| e.time() <= t);
        let start = events[..end].iter().rposition(|e| !matches!(e, Ev::Target { .. })).unwrap_or(0);
        Self { remaining: &events[start..], prev: None, anchor: intrinsic }
    }

    fn target_at(&self, t: f64) -> f32 {
        if let Some(Ev::Target { t: ts, v, tau }) = self.prev {
            if tau <= 0.0 { v } else { v + (self.anchor - v) * (-(t - ts) / tau).exp() as f32 }
        } else {
            self.anchor
        }
    }

    fn sample(&mut self, t: f64) -> f32 {
        while let Some(&event) = self.remaining.first() {
            if event.time() > t {
                break;
            }
            self.anchor = match event {
                Ev::Target { t: ts, .. } => self.target_at(ts),
                Ev::Set { v, .. } | Ev::Linear { v, .. } | Ev::Exp { v, .. } => v,
            };
            self.prev = Some(event);
            self.remaining = &self.remaining[1..];
        }
        let Some(&next) = self.remaining.first() else { return self.target_at(t) };
        let (t1, v1, scheduled) = match next {
            Ev::Linear { t, v, t0 } | Ev::Exp { t, v, t0 } => (t, v, t0),
            _ => return self.target_at(t),
        };
        // A ramp following a target starts at that target's original anchor.
        let ta = self.prev.map_or(scheduled.min(t1), |e| e.time());
        if t1 <= ta {
            return v1;
        }
        let x = ((t - ta) / (t1 - ta)).clamp(0.0, 1.0) as f32;
        let va = self.anchor;
        if matches!(next, Ev::Linear { .. }) {
            va + (v1 - va) * x
        } else if va == 0.0 || va.signum() != v1.signum() {
            va
        } else {
            va * (v1 / va).powf(x)
        }
    }
}

/// Value of an automation timeline at time `t` (Web Audio §1.6.3). `evs` is sorted by time.
pub fn param_value(evs: &[Ev], intrinsic: f32, t: f64) -> f32 {
    Automation::new(evs, intrinsic, t).sample(t)
}

struct Param {
    events: Vec<Ev>,
    intrinsic: f32,
    /// the nominal range the computed value is clamped to
    min: f32,
    max: f32,
    /// nodes whose output is added to this param (a-rate modulation)
    inputs: Vec<u32>,
}

impl Param {
    fn new(default: f32, min: f32, max: f32) -> Param {
        Param { events: Vec::new(), intrinsic: default, min, max, inputs: Vec::new() }
    }
}

// ---------------------------------------------------------------- sample data

/// Decoded or page-written sample frames: one vector per channel, all `len` long.
pub struct BufData {
    pub rate: f64,
    pub len: usize,
    pub channels: Vec<Vec<f32>>,
}

pub type Buf = Arc<BufData>;

// ---------------------------------------------------------------- graph

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Wave {
    Sine,
    Square,
    Sawtooth,
    Triangle,
}

/// Node kinds as the page names them (`audioNode(ctx, kind)`).
pub const NODE_GAIN: u8 = 1;
pub const NODE_OSCILLATOR: u8 = 2;
pub const NODE_BUFFER_SOURCE: u8 = 3;
pub const NODE_BIQUAD: u8 = 4;
pub const NODE_COMPRESSOR: u8 = 5;
pub const NODE_STEREO_PANNER: u8 = 6;
pub const NODE_DELAY: u8 = 7;

/// One node's output for the current quantum.
struct Bus {
    ch: usize,
    data: [[f32; QUANTUM]; 2],
}

impl Bus {
    fn new() -> Box<Bus> {
        Box::new(Bus { ch: 1, data: [[0.0; QUANTUM]; 2] })
    }
}

#[derive(Clone, Copy)]
struct Sched {
    /// NaN until `start()`
    start: f64,
    stop: f64,
    ended: bool,
}

struct Source {
    buf: Option<Buf>,
    offset: f64,
    /// seconds of buffer content to play (`start(when, offset, duration)`), infinite without one
    duration: f64,
    looping: bool,
    loop_start: f64,
    loop_end: f64,
    /// the playhead has been placed (the spec's `started` in its playback algorithm)
    playing: bool,
    entered_loop: bool,
    /// playhead, in buffer frames
    pos: f64,
    /// buffer frames played so far, for `duration`
    elapsed: f64,
}

struct Compressor {
    env: Envelope,
    /// the look-ahead delay line, `frames` per channel
    delay: Vec<f32>,
    frames: usize,
    write: usize,
    /// `reduction` in dB as f32 bits, read by the page
    meter: Arc<AtomicU32>,
}

/// Frame pairs are interleaved in a ring allocated on the page thread.
struct Delay {
    ring: Vec<[f32; 2]>,
    write: usize,
    channels: usize,
    feedback: bool,
    tail: usize,
}

impl Delay {
    fn new(rate: f64, maximum: f64) -> Self {
        let frames = ((rate * maximum).ceil() as usize).max(QUANTUM) + 2;
        Self { ring: vec![[0.; 2]; frames], write: 0, channels: 1, feedback: false, tail: 0 }
    }

    fn store(&mut self, left: f32, right: f32) {
        self.ring[self.write] = [left, right];
        self.write = (self.write + 1) % self.ring.len();
        self.tail = if left.abs().max(right.abs()) > 1e-7 { self.ring.len() } else { self.tail.saturating_sub(1) };
    }

    fn render(&mut self, bus: &mut Bus, delay: &[f32; QUANTUM], rate: f64) {
        let n = self.ring.len();
        let input = bus.ch;
        if !self.feedback {
            self.channels = if self.tail > 0 { self.channels.max(input) } else { input };
        }
        bus.ch = self.channels;
        for (i, time) in delay.iter().enumerate() {
            let samples = (*time as f64 * rate).clamp(if self.feedback { QUANTUM as f64 } else { 0.0 }, (n - 2) as f64);
            let whole = samples as usize;
            let fraction = (samples - whole as f64) as f32;
            // On a feed-forward path a zero delay reads the current input.
            // A cycle always reads at least a quantum into the past.
            let at = (self.write + n + if self.feedback { i } else { 0 } - whole) % n;
            if !self.feedback {
                self.store(bus.data[0][i], bus.data[input - 1][i]);
            }
            for c in 0..bus.ch {
                let a = self.ring[at][c];
                let b = self.ring[(at + n - 1) % n][c];
                bus.data[c][i] = a + fraction * (b - a);
            }
        }
    }
}

enum Kind {
    Destination,
    Gain,
    Osc { wave: Wave, phase: f64 },
    Source(Box<Source>),
    Biquad { ty: FilterType, state: [BiquadState; 2] },
    Compressor(Box<Compressor>),
    Delay(Box<Delay>),
    Panner,
}

struct Node {
    ctx: u32,
    kind: Kind,
    sched: Sched,
    inputs: Vec<u32>,
    params: Vec<Param>,
    released: bool,
    want_ended: bool,
    /// graph walk of the current quantum: on the stack / ordered / rendered
    visiting: bool,
    stamp: u64,
    done: u64,
    bus: Box<Bus>,
}

impl Node {
    fn is_source(&self) -> bool {
        matches!(self.kind, Kind::Osc { .. } | Kind::Source(_))
    }
    fn source_alive(&self) -> bool {
        self.is_source() && !self.sched.start.is_nan() && !self.sched.ended
    }
}

/// A node as the main thread builds it: params with their defaults and ranges, a bus, and for a
/// compressor its delay line, so applying `Cmd::Node` on the render thread allocates nothing.
fn new_node(ctx: u32, kind: u8, rate: f64) -> Node {
    new_node_with_delay(ctx, kind, rate, 1.0)
}

fn new_node_with_delay(ctx: u32, kind: u8, rate: f64, maximum: f64) -> Node {
    const BIG: f32 = f32::MAX;
    const DETUNE: f32 = 153_600.0; // 1200 · log2(FLT_MAX)
    let nyquist = (rate / 2.0) as f32;
    let p = Param::new;
    let (kind, params) = match kind {
        0 => (Kind::Destination, vec![]),
        NODE_GAIN => (Kind::Gain, vec![p(1.0, -BIG, BIG)]),
        NODE_OSCILLATOR => (Kind::Osc { wave: Wave::Sine, phase: 0.0 }, vec![p(440.0, -nyquist, nyquist), p(0.0, -DETUNE, DETUNE)]),
        NODE_BUFFER_SOURCE => {
            let s = Source { buf: None, offset: 0.0, duration: f64::INFINITY, looping: false, loop_start: 0.0, loop_end: 0.0, playing: false, entered_loop: false, pos: 0.0, elapsed: 0.0 };
            (Kind::Source(Box::new(s)), vec![p(1.0, -BIG, BIG), p(0.0, -BIG, BIG)])
        }
        NODE_BIQUAD => (
            Kind::Biquad { ty: FilterType::Lowpass, state: Default::default() },
            vec![p(350.0, 0.0, nyquist), p(0.0, -DETUNE, DETUNE), p(1.0, -BIG, BIG), p(0.0, -BIG, 1541.0)],
        ),
        NODE_COMPRESSOR => {
            let frames = ((dsp::COMPRESSOR_DELAY_S * rate).round() as usize).max(1);
            let c = Compressor { env: Envelope::default(), delay: vec![0.0; frames * 2], frames, write: 0, meter: Arc::new(AtomicU32::new(0)) };
            (Kind::Compressor(Box::new(c)), vec![p(-24.0, -100.0, 0.0), p(30.0, 0.0, 40.0), p(12.0, 1.0, 20.0), p(0.003, 0.0, 1.0), p(0.25, 0.0, 1.0)])
        }
        NODE_DELAY => {
            let maximum = if maximum > 0.0 && maximum < 180.0 { maximum } else { 1.0 };
            (Kind::Delay(Box::new(Delay::new(rate, maximum))), vec![p(0.0, 0.0, maximum as f32)])
        }
        NODE_STEREO_PANNER => (Kind::Panner, vec![p(0.0, -1.0, 1.0)]),
        _ => unreachable!("unknown audio node"),
    };
    Node {
        ctx,
        kind,
        sched: Sched { start: f64::NAN, stop: f64::INFINITY, ended: false },
        inputs: Vec::with_capacity(8),
        params,
        released: false,
        want_ended: false,
        visiting: false,
        stamp: 0,
        done: 0,
        bus: Bus::new(),
    }
}

#[derive(Clone, Copy)]
struct CtxClock {
    /// device time at which this context's time is 0 (suspensions add to it)
    offset: f64,
    /// device time of a suspension in progress
    suspended_at: Option<f64>,
    closed: bool,
}

impl CtxClock {
    fn time(&self, dev: f64) -> f64 {
        (self.suspended_at.unwrap_or(dev) - self.offset).max(0.0)
    }
    fn running(&self) -> bool {
        self.suspended_at.is_none() && !self.closed
    }
}

enum Cmd {
    Ctx(u32, CtxClock),
    CloseCtx(u32),
    Node(u32, Node),
    Connect(u32, u32, i32),
    Disconnect(u32, u32, i32),
    Param(u32, usize, f32, Vec<Ev>),
    Wave(u32, Wave),
    Filter(u32, FilterType),
    /// node, when, offset (s), duration (s, < 0 for none)
    Start(u32, f64, f64, f64),
    Stop(u32, f64),
    Loop(u32, bool, f64, f64),
    Buffer(u32, Option<Buf>),
    WantEnded(u32),
    Release(u32),
    Reset,
}

/// What the render thread lets go of; freed on the helper thread (or the main thread while the
/// device is off), never in the render callback.
#[allow(dead_code)]
enum Trash {
    Node(Node),
    Events(Vec<Ev>),
    Buf(Buf),
}

struct Mixer {
    nodes: HashMap<u32, Node>,
    ctxs: HashMap<u32, CtxClock>,
    rate: f64,
    stamp: u64,
    order: Vec<u32>,
    path: Vec<u32>,
    feedback: Vec<u32>,
    roots: Vec<u32>,
    /// the bus being written (swapped with the node's own while it renders)
    scratch: Box<Bus>,
    /// param values over the quantum
    pv: Box<[[f32; QUANTUM]; 5]>,
    /// the destination mix of the last quantum, and how much of it the device has taken
    mix: [[f32; QUANTUM]; 2],
    read: usize,
    silent_frames: u64,
    ended: Vec<u32>,
    trash: Vec<Trash>,
    dead: Vec<u32>,
}

impl Mixer {
    fn new(rate: f64) -> Self {
        Mixer {
            nodes: HashMap::with_capacity(1024),
            ctxs: HashMap::with_capacity(16),
            rate,
            stamp: 0,
            order: Vec::with_capacity(1024),
            path: Vec::with_capacity(128),
            feedback: Vec::with_capacity(16),
            roots: Vec::with_capacity(1024),
            scratch: Bus::new(),
            pv: Box::new([[0.0; QUANTUM]; 5]),
            mix: [[0.0; QUANTUM]; 2],
            read: QUANTUM,
            silent_frames: 0,
            ended: Vec::with_capacity(256),
            trash: Vec::with_capacity(256),
            dead: Vec::with_capacity(256),
        }
    }

    fn apply(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Ctx(id, c) => {
                self.ctxs.insert(id, c);
            }
            Cmd::CloseCtx(id) => {
                for (_, n) in self.nodes.extract_if(|_, n| n.ctx == id) {
                    self.trash.push(Trash::Node(n));
                }
                self.ctxs.remove(&id);
            }
            Cmd::Node(id, node) => {
                if let Some(old) = self.nodes.insert(id, node) {
                    self.trash.push(Trash::Node(old));
                }
            }
            Cmd::Connect(from, to, param) => {
                if let Some(n) = self.nodes.get_mut(&to) {
                    let list = if param < 0 {
                        &mut n.inputs
                    } else if let Some(p) = n.params.get_mut(param as usize) {
                        &mut p.inputs
                    } else {
                        return;
                    };
                    if !list.contains(&from) {
                        list.push(from);
                    }
                }
            }
            Cmd::Disconnect(from, to, param) => {
                for (id, n) in self.nodes.iter_mut() {
                    if to != 0 && *id != to {
                        continue;
                    }
                    if param < 0 || to == 0 {
                        n.inputs.retain(|&x| x != from);
                    }
                    for (i, p) in n.params.iter_mut().enumerate() {
                        if to == 0 || param == i as i32 {
                            p.inputs.retain(|&x| x != from);
                        }
                    }
                }
            }
            Cmd::Param(id, i, intrinsic, events) => {
                if let Some(p) = self.nodes.get_mut(&id).and_then(|n| n.params.get_mut(i)) {
                    p.intrinsic = intrinsic;
                    let old = std::mem::replace(&mut p.events, events);
                    if old.capacity() > 0 {
                        self.trash.push(Trash::Events(old));
                    }
                }
            }
            Cmd::Wave(id, w) => {
                if let Some(Node { kind: Kind::Osc { wave, .. }, .. }) = self.nodes.get_mut(&id) {
                    *wave = w;
                }
            }
            Cmd::Filter(id, t) => {
                if let Some(Node { kind: Kind::Biquad { ty, .. }, .. }) = self.nodes.get_mut(&id) {
                    *ty = t;
                }
            }
            Cmd::Start(id, when, offset, duration) => {
                if let Some(n) = self.nodes.get_mut(&id) {
                    n.sched.start = when;
                    if let Kind::Source(s) = &mut n.kind {
                        s.offset = offset.max(0.0);
                        s.duration = if duration >= 0.0 { duration } else { f64::INFINITY };
                    }
                }
            }
            Cmd::Stop(id, when) => {
                if let Some(n) = self.nodes.get_mut(&id) {
                    n.sched.stop = when;
                }
            }
            Cmd::Loop(id, on, start, end) => {
                if let Some(Node { kind: Kind::Source(s), .. }) = self.nodes.get_mut(&id) {
                    s.looping = on;
                    s.loop_start = start;
                    s.loop_end = end;
                }
            }
            Cmd::Buffer(id, buf) => match self.nodes.get_mut(&id) {
                Some(Node { kind: Kind::Source(s), .. }) => {
                    if let Some(old) = std::mem::replace(&mut s.buf, buf) {
                        self.trash.push(Trash::Buf(old));
                    }
                }
                _ => {
                    if let Some(b) = buf {
                        self.trash.push(Trash::Buf(b));
                    }
                }
            },
            Cmd::WantEnded(id) => {
                if let Some(n) = self.nodes.get_mut(&id) {
                    n.want_ended = true;
                }
            }
            Cmd::Release(id) => {
                if let Some(n) = self.nodes.get_mut(&id) {
                    n.released = true;
                }
            }
            Cmd::Reset => {
                for (_, n) in self.nodes.drain() {
                    self.trash.push(Trash::Node(n));
                }
                self.ctxs.clear();
            }
        }
    }

    /// Any source that is playing or scheduled in a running context?
    fn active(&self) -> bool {
        self.nodes.values().any(|n| {
            (n.source_alive() || matches!(&n.kind, Kind::Delay(d) if d.tail > 0 && n.done == self.stamp))
                && self.ctxs.get(&n.ctx).is_some_and(|c| c.running())
        })
    }

    /// Drop nodes the page released that can no longer sound.
    fn collect(&mut self) {
        let Mixer { nodes, dead, trash, .. } = self;
        loop {
            dead.clear();
            for (id, n) in nodes.iter() {
                let gone = n.released
                    && match n.kind {
                        Kind::Destination => false,
                        Kind::Osc { .. } | Kind::Source(_) => n.sched.ended || n.sched.start.is_nan(),
                        Kind::Delay(ref d) if d.tail > 0 && n.done == self.stamp => false,
                        _ => n.inputs.is_empty() && n.params.iter().all(|p| p.inputs.is_empty()),
                    };
                if gone {
                    dead.push(*id);
                }
            }
            if dead.is_empty() {
                return;
            }
            for id in dead.iter() {
                if let Some(n) = nodes.remove(id) {
                    trash.push(Trash::Node(n));
                }
            }
            for n in nodes.values_mut() {
                n.inputs.retain(|x| !dead.contains(x));
                for p in n.params.iter_mut() {
                    p.inputs.retain(|x| !dead.contains(x));
                }
            }
        }
    }

    fn visit(&mut self, id: u32) {
        let Some(n) = self.nodes.get_mut(&id) else { return };
        if n.stamp == self.stamp {
            return;
        }
        if n.visiting {
            // Mark only delays on this cycle. An ordinary short delay on
            // the way to the destination keeps its sub-quantum resolution.
            for &d in self.path.iter().rev() {
                if let Kind::Delay(delay) = &mut self.nodes.get_mut(&d).unwrap().kind {
                    if !delay.feedback {
                        delay.feedback = true;
                        self.feedback.push(d);
                    }
                }
                if d == id { break; }
            }
            return;
        }
        self.path.push(id);
        n.visiting = true;
        let ni = if matches!(&n.kind, Kind::Delay(d) if d.feedback) { 0 } else { n.inputs.len() };
        for i in 0..ni {
            let d = self.nodes[&id].inputs[i];
            self.visit(d);
        }
        let np = self.nodes[&id].params.len();
        for p in 0..np {
            let k = self.nodes[&id].params[p].inputs.len();
            for i in 0..k {
                let d = self.nodes[&id].params[p].inputs[i];
                self.visit(d);
            }
        }
        let n = self.nodes.get_mut(&id).unwrap();
        self.path.pop();
        n.visiting = false;
        n.stamp = self.stamp;
        self.order.push(id);
    }

    /// Render one quantum starting at device time `dev` into `self.mix`.
    fn render(&mut self, dev: f64) {
        self.stamp += 1;
        self.order.clear();
        self.mix = [[0.0; QUANTUM]; 2];
        // Roots: the destinations of running contexts, and live sources nobody listens to (they
        // still advance and end on time).
        let mut roots = std::mem::take(&mut self.roots);
        roots.clear();
        for (id, n) in &self.nodes {
            if (matches!(n.kind, Kind::Destination) || n.source_alive()) && self.ctxs.get(&n.ctx).is_some_and(|c| c.running()) {
                roots.push(*id);
            }
        }
        for &r in &roots {
            self.visit(r);
        }
        // Split each cyclic delay into an early read and a deferred write.
        // Reorder only a graph containing such a cycle.
        if !self.feedback.is_empty() {
            self.stamp += 1;
            self.order.clear();
            for &r in &roots {
                self.visit(r);
            }
            for i in 0..self.feedback.len() {
                let d = self.feedback[i];
                for j in 0..self.nodes[&d].inputs.len() {
                    self.visit(self.nodes[&d].inputs[j]);
                }
            }
        }
        self.roots = roots;
        let order = std::mem::take(&mut self.order);
        for &id in &order {
            self.process(id, dev);
        }
        for d in self.feedback.drain(..) {
            sum_inputs(&self.nodes, &self.nodes[&d], self.stamp, &mut self.scratch, None);
            if let Kind::Delay(delay) = &mut self.nodes.get_mut(&d).unwrap().kind {
                delay.feedback = false;
                delay.channels = self.scratch.ch;
                for i in 0..QUANTUM {
                    delay.store(self.scratch.data[0][i], self.scratch.data[delay.channels - 1][i]);
                }
            }
        }
        self.order = order;
    }

    fn process(&mut self, id: u32, dev: f64) {
        let Mixer { nodes, ctxs, scratch, pv, mix, ended, stamp, rate, .. } = self;
        let (stamp, rate) = (*stamp, *rate);
        let dt = 1.0 / rate;
        let Some(node) = nodes.get_mut(&id) else { return };
        let Some(t0) = ctxs.get(&node.ctx).map(|c| c.time(dev)) else { return };
        // Work on the node's bus and state outside the map, so the other nodes stay readable.
        std::mem::swap(scratch, &mut node.bus);
        let mut kind = std::mem::replace(&mut node.kind, Kind::Gain);
        let mut sched = node.sched;
        let was_ended = sched.ended;
        let node = &nodes[&id];
        let out: &mut Bus = scratch;

        match &mut kind {
            Kind::Destination => {
                sum_inputs(nodes, node, stamp, out, Some(2));
                for c in 0..2 {
                    for (m, s) in mix[c].iter_mut().zip(&out.data[c]) {
                        *m += s;
                    }
                }
            }
            Kind::Gain => {
                sum_inputs(nodes, node, stamp, out, None);
                let g = &mut pv[0];
                if param_block(nodes, stamp, &node.params[0], t0, dt, g) {
                    let g = g[0];
                    if g != 1.0 {
                        for c in 0..out.ch {
                            out.data[c].iter_mut().for_each(|s| *s *= g);
                        }
                    }
                } else {
                    for c in 0..out.ch {
                        for (s, g) in out.data[c].iter_mut().zip(g.iter()) {
                            *s *= g;
                        }
                    }
                }
            }
            Kind::Osc { wave, phase } => {
                out.ch = 1;
                out.data[0] = [0.0; QUANTUM];
                if !sched.start.is_nan() && !sched.ended {
                    let [freq, det, ..] = &mut **pv;
                    param_block(nodes, stamp, &node.params[0], t0, dt, freq);
                    param_block(nodes, stamp, &node.params[1], t0, dt, det);
                    for k in 0..QUANTUM {
                        let t = t0 + k as f64 * dt;
                        if t < sched.start {
                            continue;
                        }
                        if t >= sched.stop {
                            sched.ended = true;
                            break;
                        }
                        let f = freq[k] as f64 * (det[k] as f64 / 1200.0).exp2();
                        let inc = (f * dt).clamp(-0.5, 0.5);
                        out.data[0][k] = osc_sample(*wave, *phase, inc.abs());
                        *phase += inc;
                        *phase -= phase.floor();
                    }
                    // a stop scheduled exactly at the end of this quantum
                    if t0 + QUANTUM as f64 * dt >= sched.stop {
                        sched.ended = true;
                    }
                }
            }
            Kind::Source(s) => {
                let rate_k = param_k(nodes, stamp, &node.params[0], t0) as f64 * (param_k(nodes, stamp, &node.params[1], t0) as f64 / 1200.0).exp2();
                render_source(s, &mut sched, out, t0, dt, rate, rate_k);
            }
            Kind::Biquad { ty, state } => {
                sum_inputs(nodes, node, stamp, out, None);
                let [f, d, q, g, _] = &mut **pv;
                let constant = param_block(nodes, stamp, &node.params[0], t0, dt, f)
                    & param_block(nodes, stamp, &node.params[1], t0, dt, d)
                    & param_block(nodes, stamp, &node.params[2], t0, dt, q)
                    & param_block(nodes, stamp, &node.params[3], t0, dt, g);
                let ch = out.ch;
                if constant {
                    let co = dsp::biquad_coefs(*ty, f[0] as f64, q[0] as f64, g[0] as f64, d[0] as f64, rate);
                    for c in 0..ch {
                        let st = &mut state[c];
                        out.data[c].iter_mut().for_each(|x| *x = st.tick(&co, *x));
                    }
                } else {
                    for k in 0..QUANTUM {
                        let co = dsp::biquad_coefs(*ty, f[k] as f64, q[k] as f64, g[k] as f64, d[k] as f64, rate);
                        for c in 0..ch {
                            out.data[c][k] = state[c].tick(&co, out.data[c][k]);
                        }
                    }
                }
                state.iter_mut().for_each(BiquadState::flush);
            }
            Kind::Compressor(cmp) => {
                sum_inputs(nodes, node, stamp, out, None);
                let k = |i: usize| param_k(nodes, stamp, &node.params[i], t0);
                let curve = CompressorCurve { threshold: k(0), knee: k(1), ratio: k(2) };
                let rates = EnvelopeRates::new(k(3), k(4), rate);
                let makeup = curve.makeup();
                let (frames, ch) = (cmp.frames, out.ch);
                for i in 0..QUANTUM {
                    let level = if ch == 2 { out.data[0][i].abs().max(out.data[1][i].abs()) } else { out.data[0][i].abs() };
                    let gain = cmp.env.tick(&curve, &rates, level) * makeup;
                    let w = cmp.write;
                    for c in 0..ch {
                        let slot = &mut cmp.delay[c * frames + w];
                        let delayed = *slot;
                        *slot = out.data[c][i];
                        out.data[c][i] = delayed * gain;
                    }
                    cmp.write = if w + 1 == frames { 0 } else { w + 1 };
                }
                cmp.meter.store(dsp::linear_to_db(cmp.env.compressor_gain).to_bits(), Ordering::Relaxed);
            }
            Kind::Delay(delay) => {
                if !delay.feedback {
                    sum_inputs(nodes, node, stamp, out, None);
                }
                param_block(nodes, stamp, &node.params[0], t0, dt, &mut pv[0]);
                delay.render(out, &pv[0], rate);
            }
            Kind::Panner => {
                sum_inputs(nodes, node, stamp, out, None);
                let pan = &mut pv[0];
                let constant = param_block(nodes, stamp, &node.params[0], t0, dt, pan);
                if out.ch == 1 {
                    let [l, r] = &mut out.data;
                    if constant {
                        let (gl, gr) = dsp::pan_mono(pan[0]);
                        for k in 0..QUANTUM {
                            r[k] = l[k] * gr;
                            l[k] *= gl;
                        }
                    } else {
                        for k in 0..QUANTUM {
                            let (gl, gr) = dsp::pan_mono(pan[k]);
                            r[k] = l[k] * gr;
                            l[k] *= gl;
                        }
                    }
                } else {
                    for k in 0..QUANTUM {
                        let (l, r) = dsp::pan_stereo(pan[k], out.data[0][k], out.data[1][k]);
                        out.data[0][k] = l;
                        out.data[1][k] = r;
                    }
                }
                out.ch = 2;
            }
        }

        let node = nodes.get_mut(&id).unwrap();
        node.kind = kind;
        node.sched = sched;
        node.done = stamp;
        std::mem::swap(scratch, &mut node.bus);
        if sched.ended && !was_ended && node.want_ended {
            ended.push(id);
        }
    }

    /// Render `frames` frames (a multiple of the quantum) at device time `dev`, collect, and
    /// return the stereo mix (tests).
    #[cfg(test)]
    fn render_frames(&mut self, dev: f64, frames: usize) -> [Vec<f32>; 2] {
        let mut out = [Vec::new(), Vec::new()];
        for q in 0..frames / QUANTUM {
            self.render(dev + (q * QUANTUM) as f64 / self.rate);
            out[0].extend_from_slice(&self.mix[0]);
            out[1].extend_from_slice(&self.mix[1]);
        }
        self.collect();
        out
    }
}

/// Sum a node's inputs into `out` with the speakers up/down-mix: the node takes as many channels
/// as its widest input (`force` for the destination, which is always stereo).
fn sum_inputs(nodes: &HashMap<u32, Node>, node: &Node, stamp: u64, out: &mut Bus, force: Option<usize>) {
    let ready = |id: &u32| nodes.get(id).filter(|s| s.done == stamp);
    let ch = force.unwrap_or_else(|| node.inputs.iter().filter_map(ready).map(|s| s.bus.ch).max().unwrap_or(1));
    out.ch = ch;
    for c in 0..ch {
        out.data[c] = [0.0; QUANTUM];
    }
    for src in node.inputs.iter().filter_map(ready) {
        match (src.bus.ch, ch) {
            (1, 2) => {
                for c in 0..2 {
                    for (o, s) in out.data[c].iter_mut().zip(&src.bus.data[0]) {
                        *o += s;
                    }
                }
            }
            (2, 1) => {
                for k in 0..QUANTUM {
                    out.data[0][k] += 0.5 * (src.bus.data[0][k] + src.bus.data[1][k]);
                }
            }
            _ => {
                for c in 0..ch {
                    for (o, s) in out.data[c].iter_mut().zip(&src.bus.data[c]) {
                        *o += s;
                    }
                }
            }
        }
    }
}

/// The computed value of an a-rate param over the quantum (automation + its inputs, down-mixed
/// to mono, clamped to the nominal range). Returns true when it is the same for every frame.
fn param_block(nodes: &HashMap<u32, Node>, stamp: u64, p: &Param, t0: f64, dt: f64, out: &mut [f32; QUANTUM]) -> bool {
    let mut constant = true;
    if p.events.is_empty() {
        out.fill(p.intrinsic);
    } else {
        let mut curve = Automation::new(&p.events, p.intrinsic, t0);
        let first = curve.sample(t0);
        if curve.remaining.is_empty() && !matches!(curve.prev, Some(Ev::Target { .. })) {
            out.fill(first);
        } else {
            constant = false;
            out[0] = first;
            for (k, o) in out.iter_mut().enumerate().skip(1) {
                *o = curve.sample(t0 + k as f64 * dt);
            }
        }
    }
    for src in p.inputs.iter().filter_map(|id| nodes.get(id).filter(|s| s.done == stamp)) {
        constant = false;
        if src.bus.ch == 2 {
            for k in 0..QUANTUM {
                out[k] += 0.5 * (src.bus.data[0][k] + src.bus.data[1][k]);
            }
        } else {
            for (o, s) in out.iter_mut().zip(&src.bus.data[0]) {
                *o += s;
            }
        }
    }
    let (min, max) = (p.min, p.max);
    if constant {
        let v = out[0].clamp(min, max);
        if v != out[0] {
            out.fill(v);
        }
    } else {
        out.iter_mut().for_each(|v| *v = v.clamp(min, max));
    }
    constant
}

/// The value of a k-rate param for the quantum starting at `t0`.
fn param_k(nodes: &HashMap<u32, Node>, stamp: u64, p: &Param, t0: f64) -> f32 {
    let mut v = if p.events.is_empty() { p.intrinsic } else { param_value(&p.events, p.intrinsic, t0) };
    for src in p.inputs.iter().filter_map(|id| nodes.get(id).filter(|s| s.done == stamp)) {
        v += if src.bus.ch == 2 { 0.5 * (src.bus.data[0][0] + src.bus.data[1][0]) } else { src.bus.data[0][0] };
    }
    v.clamp(p.min, p.max)
}

/// One quantum of an AudioBufferSourceNode: the spec's playback algorithm (§1.9.5), with the
/// playhead in buffer frames, linear interpolation between them, and the buffer's channels
/// down-mixed to at most stereo (quad and 5.1 by the speakers rules, others by their first two).
fn render_source(s: &mut Source, sched: &mut Sched, out: &mut Bus, t0: f64, dt: f64, ctx_rate: f64, rate_k: f64) {
    let nch = s.buf.as_ref().map_or(1, |b| b.channels.len().clamp(1, 2));
    out.ch = nch;
    for c in 0..nch {
        out.data[c] = [0.0; QUANTUM];
    }
    if sched.start.is_nan() || sched.ended {
        return;
    }
    let quantum_end = t0 + QUANTUM as f64 * dt;
    let Some(buf) = s.buf.as_ref() else {
        // started without a buffer: silent until one is set, ends at its stop time
        if quantum_end >= sched.stop {
            sched.ended = true;
        }
        return;
    };
    let len = buf.len as f64;
    let br = buf.rate;
    let step = rate_k * br / ctx_rate; // buffer frames per output frame
    let (mut ls, mut le) = (0.0, len);
    if s.looping && s.loop_start >= 0.0 && s.loop_end > 0.0 && s.loop_start < s.loop_end {
        ls = s.loop_start * br;
        le = (s.loop_end * br).min(len);
        if ls >= le {
            (ls, le) = (0.0, len);
        }
    }
    let offset = s.offset * br;
    let duration = s.duration * br;
    let chans = &buf.channels;
    for k in 0..QUANTUM {
        let t = t0 + k as f64 * dt;
        if t < sched.start {
            continue;
        }
        if t >= sched.stop || s.elapsed >= duration {
            sched.ended = true;
            break;
        }
        if !s.playing {
            let mut off = offset;
            if s.looping && step >= 0.0 && off >= le {
                // past the loop: start inside it (the spec's clamp to the loop end, wrapped)
                off = le;
                s.entered_loop = true;
            }
            if s.looping && step < 0.0 && off < ls {
                off = ls;
            }
            s.pos = off;
            s.playing = true;
        }
        if s.looping {
            if !s.entered_loop && ((offset < le && s.pos >= ls) || (offset >= le && s.pos < le)) {
                s.entered_loop = true;
            }
            if s.entered_loop && le > ls && (s.pos >= le || s.pos < ls) {
                s.pos = ls + (s.pos - ls).rem_euclid(le - ls);
            }
        }
        if s.pos >= 0.0 && s.pos < len {
            let i = s.pos as usize;
            let frac = (s.pos - i as f64) as f32;
            let j = if i + 1 < buf.len {
                i + 1
            } else if s.looping && s.entered_loop {
                (ls.ceil() as usize).min(buf.len - 1)
            } else {
                i
            };
            let at = |c: usize| {
                let d = &chans[c];
                let a = d[i];
                if frac == 0.0 { a } else { a + (d[j] - a) * frac }
            };
            match chans.len() {
                1 => out.data[0][k] = at(0),
                2 => {
                    out.data[0][k] = at(0);
                    out.data[1][k] = at(1);
                }
                4 => {
                    out.data[0][k] = 0.5 * (at(0) + at(2));
                    out.data[1][k] = 0.5 * (at(1) + at(3));
                }
                6 => {
                    let c = at(2);
                    out.data[0][k] = at(0) + std::f32::consts::FRAC_1_SQRT_2 * (c + at(4));
                    out.data[1][k] = at(1) + std::f32::consts::FRAC_1_SQRT_2 * (c + at(5));
                }
                _ => {
                    out.data[0][k] = at(0);
                    out.data[1][k] = at(1);
                }
            }
        } else if !s.looping {
            // played past the end (or, backwards, the start) of the buffer
            sched.ended = true;
            break;
        }
        s.pos += step;
        s.elapsed += step.abs();
    }
    if quantum_end >= sched.stop {
        sched.ended = true;
    }
}

fn poly_blep(t: f64, dt: f64) -> f64 {
    if dt <= 0.0 {
        0.0
    } else if t < dt {
        let x = t / dt;
        x + x - x * x - 1.0
    } else if t > 1.0 - dt {
        let x = (t - 1.0) / dt;
        x * x + x + x + 1.0
    } else {
        0.0
    }
}

/// One sample of a unit waveform at `phase` (0..1). Phases match Chromium's tables: every shape
/// starts at 0 (square at +1) and rises. Square and sawtooth are band-limited with PolyBLEP.
fn osc_sample(wave: Wave, phase: f64, inc: f64) -> f32 {
    let v = match wave {
        Wave::Sine => (phase * std::f64::consts::TAU).sin(),
        Wave::Square => {
            let mut v = if phase < 0.5 { 1.0 } else { -1.0 };
            v += poly_blep(phase, inc);
            v -= poly_blep((phase + 0.5).fract(), inc);
            v
        }
        Wave::Sawtooth => {
            let p = (phase + 0.5).fract();
            2.0 * p - 1.0 - poly_blep(p, inc)
        }
        Wave::Triangle => 1.0 - 4.0 * (((phase + 0.25).fract()) - 0.5).abs(),
    };
    v as f32
}

// ---------------------------------------------------------------- device clock

const STOPPED: u8 = 0;
const STARTING: u8 = 1;
const RUNNING: u8 = 2;
const STOPPING: u8 = 3;

static STATE: AtomicU8 = AtomicU8::new(STOPPED);
/// Frames rendered since the device started (whole quanta).
static FRAMES: AtomicU64 = AtomicU64::new(0);
/// Device time of the first rendered frame, as f64 bits, so the render callback reads it without a lock.
static DEV_BASE: AtomicU64 = AtomicU64::new(0);
/// The idle clock frozen at start-up (f64 bits), where the first buffer picks up.
static FROZEN_BASE: AtomicU64 = AtomicU64::new(0);
static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);
static RESTART: AtomicBool = AtomicBool::new(false);

struct Clock {
    idle_base: f64,
    idle_since: Instant,
}

static CLOCK: Mutex<Option<Clock>> = Mutex::new(None);
static CMDS: Mutex<Vec<Cmd>> = Mutex::new(Vec::new());
static MIXER: Mutex<Option<Mixer>> = Mutex::new(None);

/// Device time in seconds: rendered frames while the device runs, the monotonic clock otherwise.
fn device_time() -> f64 {
    let mut g = CLOCK.lock().unwrap();
    let c = g.get_or_insert_with(|| Clock { idle_base: 0.0, idle_since: Instant::now() });
    match STATE.load(Ordering::SeqCst) {
        RUNNING | STOPPING => f64::from_bits(DEV_BASE.load(Ordering::SeqCst)) + FRAMES.load(Ordering::SeqCst) as f64 / sample_rate(),
        STARTING => c.idle_base,
        _ => c.idle_base + c.idle_since.elapsed().as_secs_f64(),
    }
}

pub fn sample_rate() -> f64 {
    static RATE: OnceLock<f64> = OnceLock::new();
    *RATE.get_or_init(|| device::default_rate().filter(|r| (8000.0..=384000.0).contains(r)).unwrap_or(48000.0))
}

// ---------------------------------------------------------------- page-facing API (main thread)

thread_local! {
    static CTXS: RefCell<HashMap<u32, CtxClock>> = RefCell::new(HashMap::new());
    /// AudioBuffer contents by id, as last acquired (copied from the page or decoded)
    static BUFS: RefCell<HashMap<u32, Buf>> = RefCell::new(HashMap::new());
    /// compressors' `reduction`
    static METERS: RefCell<HashMap<u32, Arc<AtomicU32>>> = RefCell::new(HashMap::new());
}

fn submit(cmd: Cmd) {
    CMDS.lock().unwrap().push(cmd);
    if STATE.load(Ordering::SeqCst) == STOPPED {
        // Nothing renders: apply now so the queue cannot grow while the device is off.
        if let Ok(mut m) = MIXER.try_lock() {
            let m = m.get_or_insert_with(|| Mixer::new(sample_rate()));
            for c in std::mem::take(&mut *CMDS.lock().unwrap()) {
                m.apply(c);
            }
            m.collect();
            m.trash.clear();
        }
    }
}

static NEXT_ID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);

/// Node, context and buffer ids are process-wide, so a late `ended` from a previous page never
/// matches a node of the next one.
fn next_id() -> u32 {
    NEXT_ID.fetch_add(1, Ordering::Relaxed)
}

/// A new context; its id is also the id of its destination node.
pub fn create_context() -> u32 {
    let id = next_id();
    let c = CtxClock { offset: device_time(), suspended_at: None, closed: false };
    CTXS.with(|m| m.borrow_mut().insert(id, c));
    submit(Cmd::Ctx(id, c));
    submit(Cmd::Node(id, new_node(id, 0, sample_rate()))); // the destination shares the context's id
    id
}

pub fn context_time(id: u32) -> f64 {
    CTXS.with(|m| m.borrow().get(&id).map(|c| c.time(device_time()))).unwrap_or(0.0)
}

pub fn suspend(id: u32) {
    let dev = device_time();
    let c = CTXS.with(|m| {
        let mut m = m.borrow_mut();
        let c = m.get_mut(&id)?;
        if c.suspended_at.is_none() {
            c.suspended_at = Some(dev);
        }
        Some(*c)
    });
    if let Some(c) = c {
        submit(Cmd::Ctx(id, c));
    }
}

pub fn resume(id: u32) {
    let dev = device_time();
    let c = CTXS.with(|m| {
        let mut m = m.borrow_mut();
        let c = m.get_mut(&id)?;
        if let Some(at) = c.suspended_at.take() {
            c.offset += dev - at;
        }
        Some(*c)
    });
    if let Some(c) = c {
        submit(Cmd::Ctx(id, c));
        ensure_device();
    }
}

pub fn close_context(id: u32) {
    CTXS.with(|m| m.borrow_mut().remove(&id));
    submit(Cmd::CloseCtx(id));
}

/// `kind`: one of the `NODE_*` constants.
pub fn create_node(ctx: u32, kind: u8) -> u32 {
    create_node_with_delay(ctx, kind, 1.0)
}

pub fn create_node_with_delay(ctx: u32, kind: u8, maximum: f64) -> u32 {
    let id = next_id();
    let node = new_node_with_delay(ctx, kind, sample_rate(), maximum);
    if let Kind::Compressor(c) = &node.kind {
        METERS.with(|m| m.borrow_mut().insert(id, c.meter.clone()));
    }
    submit(Cmd::Node(id, node));
    id
}
pub fn connect(from: u32, to: u32, param: i32) {
    submit(Cmd::Connect(from, to, param));
}
pub fn disconnect(from: u32, to: u32, param: i32) {
    submit(Cmd::Disconnect(from, to, param));
}
pub fn set_param(node: u32, index: usize, intrinsic: f32, events: Vec<Ev>) {
    submit(Cmd::Param(node, index, intrinsic, events));
}
pub fn set_wave(node: u32, wave: Wave) {
    submit(Cmd::Wave(node, wave));
}
pub fn set_filter(node: u32, ty: FilterType) {
    submit(Cmd::Filter(node, ty));
}
/// `duration` < 0: play to the end (or forever when looping).
pub fn start(node: u32, when: f64, offset: f64, duration: f64) {
    submit(Cmd::Start(node, when, offset, duration));
    ensure_device();
}
pub fn stop(node: u32, when: f64) {
    submit(Cmd::Stop(node, when));
}
pub fn set_loop(node: u32, on: bool, start: f64, end: f64) {
    submit(Cmd::Loop(node, on, start, end));
}
pub fn want_ended(node: u32) {
    submit(Cmd::WantEnded(node));
}
pub fn release(node: u32) {
    METERS.with(|m| m.borrow_mut().remove(&node));
    submit(Cmd::Release(node));
}
/// A compressor's `reduction` (dB, ≤ 0), as of the last rendered quantum.
pub fn reduction(node: u32) -> f32 {
    METERS.with(|m| m.borrow().get(&node).map_or(0.0, |a| f32::from_bits(a.load(Ordering::Relaxed))))
}

/// Store an AudioBuffer's content: under `id`, or a new id when `id` is 0. Sources that already
/// play the previous content keep it.
pub fn store_buffer(id: u32, data: BufData) -> u32 {
    let id = if id == 0 { next_id() } else { id };
    BUFS.with(|b| b.borrow_mut().insert(id, Arc::new(data)));
    id
}
pub fn buffer(id: u32) -> Option<Buf> {
    BUFS.with(|b| b.borrow().get(&id).cloned())
}
pub fn release_buffer(id: u32) {
    BUFS.with(|b| b.borrow_mut().remove(&id));
}
/// Give a buffer source the content stored under `buffer` (0: none).
pub fn set_buffer(node: u32, buffer: u32) {
    let b = if buffer == 0 { None } else { self::buffer(buffer) };
    submit(Cmd::Buffer(node, b));
}

/// Page teardown: silence everything and drop the graph.
pub fn reset() {
    CTXS.with(|m| m.borrow_mut().clear());
    BUFS.with(|m| m.borrow_mut().clear());
    METERS.with(|m| m.borrow_mut().clear());
    submit(Cmd::Reset);
    ENDED.lock().unwrap().clear();
}

/// Suspend only playing contexts when Android loses the app Surface. Do not
/// accidentally resume a game that had already paused itself.
#[cfg(target_os = "android")]
pub fn suspend_for_background() -> Vec<u32> {
    let ids: Vec<_> = CTXS.with(|m| m.borrow().iter().filter_map(|(&id, ctx)| ctx.running().then_some(id)).collect());
    for &id in &ids {
        suspend(id);
    }
    ids
}

#[cfg(target_os = "android")]
pub fn resume_from_background(ids: &[u32]) {
    for &id in ids {
        resume(id);
    }
}

/// Sources that ended (for `onended`), handed over by the render thread.
static ENDED: Mutex<Vec<u32>> = Mutex::new(Vec::new());

pub fn take_ended() -> Vec<u32> {
    // drain, so the shared list keeps its capacity for the render thread
    ENDED.lock().unwrap().drain(..).collect()
}

static ENDED_NOTIFY: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// Set how the audio thread tells the main thread about ended sources.
pub fn set_ended_notify(f: impl Fn() + Send + Sync + 'static) {
    let _ = ENDED_NOTIFY.set(Box::new(f));
}

// ---------------------------------------------------------------- device lifecycle

/// Garbage from the render thread, freed by the helper thread.
static TRASH: Mutex<Vec<Trash>> = Mutex::new(Vec::new());
/// The device's helper thread while the device runs (the render callback wakes it).
static HELPER: Mutex<Option<std::thread::Thread>> = Mutex::new(None);
static WAKE_ENDED: AtomicBool = AtomicBool::new(false);

/// Move `mine` into `shared` without blocking or allocating; false when it has to wait.
fn hand_over<T>(mine: &mut Vec<T>, shared: &Mutex<Vec<T>>) -> bool {
    let Ok(mut g) = shared.try_lock() else { return false };
    if g.is_empty() {
        std::mem::swap(&mut *g, mine);
    } else if g.capacity() - g.len() >= mine.len() {
        g.append(mine);
    } else {
        return false;
    }
    true
}

fn ensure_device() {
    match STATE.load(Ordering::SeqCst) {
        STOPPED => {}
        STOPPING => {
            RESTART.store(true, Ordering::SeqCst);
            return;
        }
        _ => return,
    }
    {
        // Freeze the clock until the first buffer renders.
        let mut g = CLOCK.lock().unwrap();
        let c = g.get_or_insert_with(|| Clock { idle_base: 0.0, idle_since: Instant::now() });
        if STATE.compare_exchange(STOPPED, STARTING, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            return;
        }
        c.idle_base += c.idle_since.elapsed().as_secs_f64();
        c.idle_since = Instant::now();
        FROZEN_BASE.store(c.idle_base.to_bits(), Ordering::SeqCst);
    }
    if std::thread::Builder::new().name("net-audio".into()).spawn(run_device).is_err() {
        idle_again();
    }
}

fn idle_again() {
    let mut g = CLOCK.lock().unwrap();
    if let Some(c) = g.as_mut() {
        c.idle_since = Instant::now();
    }
    STATE.store(STOPPED, Ordering::SeqCst);
}

/// The device's helper thread: starts the device, then lives as long as it runs, delivering
/// `ended`, freeing the render thread's trash, and stopping the device when asked.
fn run_device() {
    if !device::start() {
        eprintln!("[audio] could not start the output device");
        idle_again();
        return;
    }
    *HELPER.lock().unwrap() = Some(std::thread::current());
    loop {
        std::thread::park_timeout(Duration::from_millis(250));
        flush();
        if STOP_REQUESTED.load(Ordering::SeqCst) {
            if STATE.compare_exchange(RUNNING, STOPPING, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
                break;
            }
            STOP_REQUESTED.store(false, Ordering::SeqCst);
        }
    }
    device::stop();
    *HELPER.lock().unwrap() = None;
    {
        let mut g = CLOCK.lock().unwrap();
        let c = g.as_mut().unwrap();
        c.idle_base = f64::from_bits(DEV_BASE.load(Ordering::SeqCst)) + FRAMES.load(Ordering::SeqCst) as f64 / sample_rate();
        c.idle_since = Instant::now();
        STATE.store(STOPPED, Ordering::SeqCst);
    }
    STOP_REQUESTED.store(false, Ordering::SeqCst);
    flush();
    // Sounds requested while we were stopping must still play.
    let pending = {
        let mut m = MIXER.lock().unwrap();
        let m = m.get_or_insert_with(|| Mixer::new(sample_rate()));
        for c in std::mem::take(&mut *CMDS.lock().unwrap()) {
            m.apply(c);
        }
        m.collect();
        m.trash.clear();
        m.read = QUANTUM;
        m.silent_frames = 0;
        m.active()
    };
    if RESTART.swap(false, Ordering::SeqCst) || pending {
        ensure_device();
    }
}

/// Helper thread: deliver `ended` and free what the render thread let go of.
fn flush() {
    if WAKE_ENDED.swap(false, Ordering::SeqCst) {
        if let Some(f) = ENDED_NOTIFY.get() {
            f();
        }
    }
    let garbage = {
        let mut g = TRASH.lock().unwrap();
        if g.is_empty() {
            return;
        }
        let cap = g.capacity();
        std::mem::replace(&mut *g, Vec::with_capacity(cap))
    };
    drop(garbage);
}

static ZEROS: [f32; QUANTUM] = [0.0; QUANTUM];

/// The render callback body: render whole quanta and hand `frames` frames of the stereo mix to
/// `out(at, left, right)` in pieces.
fn render_into(frames: usize, mut out: impl FnMut(usize, &[f32], &[f32])) {
    let rate = sample_rate();
    if STATE.load(Ordering::SeqCst) == STARTING {
        // First buffer: device time continues from where the idle clock was frozen.
        DEV_BASE.store(FROZEN_BASE.load(Ordering::SeqCst), Ordering::SeqCst);
        FRAMES.store(0, Ordering::SeqCst);
        STATE.store(RUNNING, Ordering::SeqCst);
    }
    let silence = |out: &mut dyn FnMut(usize, &[f32], &[f32])| {
        let mut at = 0;
        while at < frames {
            let n = (frames - at).min(QUANTUM);
            out(at, &ZEROS[..n], &ZEROS[..n]);
            at += n;
        }
    };
    // Only the main thread's brief apply-while-stopped can hold the mixer: play silence then.
    let Ok(mut guard) = MIXER.try_lock() else { return silence(&mut out) };
    let Some(m) = guard.as_mut() else { return silence(&mut out) };
    if let Ok(mut q) = CMDS.try_lock() {
        for c in q.drain(..) {
            m.apply(c);
        }
    }
    let mut at = 0;
    while at < frames {
        if m.read >= QUANTUM {
            let dev = f64::from_bits(DEV_BASE.load(Ordering::SeqCst)) + FRAMES.load(Ordering::SeqCst) as f64 / rate;
            m.render(dev);
            FRAMES.fetch_add(QUANTUM as u64, Ordering::SeqCst);
            m.read = 0;
        }
        let n = (frames - at).min(QUANTUM - m.read);
        out(at, &m.mix[0][m.read..m.read + n], &m.mix[1][m.read..m.read + n]);
        m.read += n;
        at += n;
    }
    m.collect();
    let mut wake = false;
    if !m.ended.is_empty() && hand_over(&mut m.ended, &ENDED) {
        WAKE_ENDED.store(true, Ordering::SeqCst);
        wake = true;
    }
    if !m.trash.is_empty() && hand_over(&mut m.trash, &TRASH) {
        wake = true;
    }
    if m.active() {
        m.silent_frames = 0;
    } else {
        m.silent_frames += frames as u64;
        if m.silent_frames as f64 >= rate && !STOP_REQUESTED.swap(true, Ordering::SeqCst) {
            m.silent_frames = 0;
            wake = true;
        }
    }
    drop(guard);
    if wake {
        if let Ok(h) = HELPER.try_lock() {
            if let Some(t) = h.as_ref() {
                t.unpark();
            }
        }
    }
}

// ---------------------------------------------------------------- capture device (tests)

static CAPTURE: AtomicBool = AtomicBool::new(false);
static CAPTURED: Mutex<Vec<f32>> = Mutex::new(Vec::new());
static CAPTURE_RUN: AtomicBool = AtomicBool::new(false);
static CAPTURE_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);

/// Test hook: play into memory instead of the output device (a thread renders in real time,
/// 512 frames at a time). Set before the first sound.
pub fn capture_output(on: bool) {
    CAPTURE.store(on, Ordering::SeqCst);
}

/// Test hook: what the capture device played so far (interleaved stereo at `sample_rate()`).
pub fn take_captured() -> Vec<f32> {
    std::mem::take(&mut *CAPTURED.lock().unwrap())
}

/// Test hook: is the device (and its helper thread) up?
pub fn device_running() -> bool {
    STATE.load(Ordering::SeqCst) != STOPPED
}

mod capture {
    use super::*;

    pub fn start() -> bool {
        CAPTURE_RUN.store(true, Ordering::SeqCst);
        let t = std::thread::Builder::new().name("net-audio-capture".into()).spawn(|| {
            let period = Duration::from_secs_f64(512.0 / sample_rate());
            let mut next = Instant::now();
            let mut buf = vec![0f32; 1024];
            while CAPTURE_RUN.load(Ordering::SeqCst) {
                render_into(512, |at, l, r| {
                    for k in 0..l.len() {
                        buf[2 * (at + k)] = l[k].clamp(-1.0, 1.0);
                        buf[2 * (at + k) + 1] = r[k].clamp(-1.0, 1.0);
                    }
                });
                CAPTURED.lock().unwrap().extend_from_slice(&buf);
                next += period;
                std::thread::sleep(next.saturating_duration_since(Instant::now()));
            }
        });
        match t {
            Ok(t) => {
                *CAPTURE_THREAD.lock().unwrap() = Some(t);
                true
            }
            Err(_) => false,
        }
    }

    pub fn stop() {
        CAPTURE_RUN.store(false, Ordering::SeqCst);
        if let Some(t) = CAPTURE_THREAD.lock().unwrap().take() {
            let _ = t.join();
        }
    }
}

mod device {
    use super::*;

    pub fn default_rate() -> Option<f64> {
        output::default_rate()
    }
    pub fn start() -> bool {
        if CAPTURE.load(Ordering::SeqCst) { capture::start() } else { output::start() }
    }
    pub fn stop() {
        if CAPTURE_RUN.load(Ordering::SeqCst) { capture::stop() } else { output::stop() }
    }
}

#[cfg(target_os = "macos")]
mod output {
    use super::*;
    use std::ffi::c_void;

    #[repr(C)]
    struct AudioComponentDescription {
        ty: u32,
        sub: u32,
        manufacturer: u32,
        flags: u32,
        mask: u32,
    }
    #[repr(C)]
    struct StreamDescription {
        rate: f64,
        format: u32,
        flags: u32,
        bytes_per_packet: u32,
        frames_per_packet: u32,
        bytes_per_frame: u32,
        channels: u32,
        bits: u32,
        reserved: u32,
    }
    type RenderProc = unsafe extern "C" fn(*mut c_void, *mut u32, *const c_void, u32, u32, *mut BufferList) -> i32;
    #[repr(C)]
    struct RenderCallback {
        proc_: RenderProc,
        refcon: *mut c_void,
    }
    #[repr(C)]
    struct Buffer {
        channels: u32,
        size: u32,
        data: *mut c_void,
    }
    #[repr(C)]
    struct BufferList {
        count: u32,
        buffers: [Buffer; 1],
    }
    #[repr(C)]
    struct PropertyAddress {
        selector: u32,
        scope: u32,
        element: u32,
    }

    const fn fourcc(s: &[u8; 4]) -> u32 {
        (s[0] as u32) << 24 | (s[1] as u32) << 16 | (s[2] as u32) << 8 | s[3] as u32
    }

    #[link(name = "AudioToolbox", kind = "framework")]
    unsafe extern "C" {
        fn AudioComponentFindNext(c: *mut c_void, d: *const AudioComponentDescription) -> *mut c_void;
        fn AudioComponentInstanceNew(c: *mut c_void, out: *mut *mut c_void) -> i32;
        fn AudioComponentInstanceDispose(u: *mut c_void) -> i32;
        fn AudioUnitSetProperty(u: *mut c_void, id: u32, scope: u32, elem: u32, data: *const c_void, size: u32) -> i32;
        fn AudioUnitInitialize(u: *mut c_void) -> i32;
        fn AudioUnitUninitialize(u: *mut c_void) -> i32;
        fn AudioOutputUnitStart(u: *mut c_void) -> i32;
        fn AudioOutputUnitStop(u: *mut c_void) -> i32;
    }
    #[link(name = "CoreAudio", kind = "framework")]
    unsafe extern "C" {
        fn AudioObjectGetPropertyData(obj: u32, addr: *const PropertyAddress, qsize: u32, q: *const c_void, size: *mut u32, data: *mut c_void) -> i32;
    }

    struct Unit(*mut c_void);
    unsafe impl Send for Unit {}
    static UNIT: Mutex<Option<Unit>> = Mutex::new(None);

    pub fn default_rate() -> Option<f64> {
        unsafe {
            let mut dev: u32 = 0;
            let mut size = 4u32;
            let addr = PropertyAddress { selector: fourcc(b"dOut"), scope: fourcc(b"glob"), element: 0 };
            if AudioObjectGetPropertyData(1, &addr, 0, std::ptr::null(), &mut size, (&mut dev as *mut u32).cast()) != 0 || dev == 0 {
                return None;
            }
            let mut rate: f64 = 0.0;
            let mut size = 8u32;
            let addr = PropertyAddress { selector: fourcc(b"nsrt"), scope: fourcc(b"glob"), element: 0 };
            if AudioObjectGetPropertyData(dev, &addr, 0, std::ptr::null(), &mut size, (&mut rate as *mut f64).cast()) != 0 {
                return None;
            }
            Some(rate)
        }
    }

    unsafe extern "C" fn render(_refcon: *mut c_void, _flags: *mut u32, _ts: *const c_void, _bus: u32, frames: u32, data: *mut BufferList) -> i32 {
        unsafe {
            let list = &mut *data;
            let bufs = std::slice::from_raw_parts_mut(list.buffers.as_mut_ptr(), list.count as usize);
            render_into(frames as usize, |at, l, r| {
                // non-interleaved: buffer 0 is the left speaker, buffer 1 the right
                for (i, b) in bufs.iter_mut().enumerate() {
                    let n = b.size as usize / 4;
                    let dst = std::slice::from_raw_parts_mut(b.data.cast::<f32>(), n);
                    let src = if i % 2 == 0 { l } else { r };
                    for (k, s) in src.iter().enumerate() {
                        if let Some(d) = dst.get_mut(at + k) {
                            *d = s.clamp(-1.0, 1.0);
                        }
                    }
                }
            });
        }
        0
    }

    pub fn start() -> bool {
        unsafe {
            let desc = AudioComponentDescription { ty: fourcc(b"auou"), sub: fourcc(b"def "), manufacturer: fourcc(b"appl"), flags: 0, mask: 0 };
            let comp = AudioComponentFindNext(std::ptr::null_mut(), &desc);
            if comp.is_null() {
                return false;
            }
            let mut unit: *mut c_void = std::ptr::null_mut();
            if AudioComponentInstanceNew(comp, &mut unit) != 0 || unit.is_null() {
                return false;
            }
            let fmt = StreamDescription {
                rate: sample_rate(),
                format: fourcc(b"lpcm"),
                flags: 1 | 8 | 0x20, // float, packed, non-interleaved
                bytes_per_packet: 4,
                frames_per_packet: 1,
                bytes_per_frame: 4,
                channels: 2,
                bits: 32,
                reserved: 0,
            };
            let cb = RenderCallback { proc_: render, refcon: std::ptr::null_mut() };
            let ok = AudioUnitSetProperty(unit, 8, 1, 0, (&fmt as *const StreamDescription).cast(), size_of::<StreamDescription>() as u32) == 0
                && AudioUnitSetProperty(unit, 23, 1, 0, (&cb as *const RenderCallback).cast(), size_of::<RenderCallback>() as u32) == 0
                && AudioUnitInitialize(unit) == 0;
            if !ok || AudioOutputUnitStart(unit) != 0 {
                AudioComponentInstanceDispose(unit);
                return false;
            }
            *UNIT.lock().unwrap() = Some(Unit(unit));
            true
        }
    }

    /// Stop and release the device: nothing of CoreAudio's I/O machinery stays awake.
    pub fn stop() {
        if let Some(Unit(u)) = UNIT.lock().unwrap().take() {
            unsafe {
                AudioOutputUnitStop(u);
                AudioUnitUninitialize(u);
                AudioComponentInstanceDispose(u);
            }
        }
    }
}

#[cfg(target_os = "android")]
#[path = "android.rs"]
mod output;

#[cfg(not(any(target_os = "macos", target_os = "android")))]
mod output {
    pub fn default_rate() -> Option<f64> {
        None
    }
    pub fn start() -> bool {
        false
    }
    pub fn stop() {}
}

#[cfg(test)]
mod tests;
