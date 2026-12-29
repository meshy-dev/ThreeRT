//! Which cores a page's frames are made on. The small ones of an iPhone do the same work for a third of the energy in
//! twice the time, and what the processor leaves of a phone's power its GPU has. So a frame begins on the small cores
//! and goes to the big ones only for the part that would be late there. A phone that has worked hard for a minute holds
//! its big cores at a third of their clock, and then the small ones are the faster: so both are measured in every frame.
//! The host says how long a frame may take ([`begin`]). Without it nothing here happens.
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Duration;

/// The part of a frame's time that the page may use. The rest is for the worker's last commands and for frames that
/// have more to do than the ones before.
const SHARE: f64 = 0.86;
/// How much more a big core does in a cycle than a small one: 1.56 on an A19 Pro, for a page of three.js. Where it is
/// less, `late` sees it.
const EACH: f64 = 1.56;
/// Big cores that aren't that much faster aren't worth a move.
const FASTER: f64 = 1.1;
/// Every so many frames without the big cores, one goes there to see what they do by now.
const LOOK: u32 = 90;
/// A frame that has so many times more to do than the most of late is still in time.
const MORE: f64 = 1.35;

/// What the page's last frames were like. Times are in milliseconds, and work is in what a small core does in one at 1 GHz.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Plan {
    /// A frame's work: the most of late.
    work: f64,
    /// How much longer than planned the frames were of late.
    late: f64,
    /// What a small core and a big one do in a millisecond.
    small: f64,
    big: f64,
    /// Frames since the big cores were last in use.
    alone: u32,
}

impl Plan {
    /// Clocks of 2.6 and 3.9 GHz, until they are measured.
    const NEW: Self = Self { work: f64::INFINITY, late: 0.0, small: 2.6, big: 3.9 * EACH, alone: 0 };

    /// How long the next frame can stay on the small cores and still be done in time.
    fn head(&self, frame: f64) -> f64 {
        let end = SHARE * frame - self.late;
        if self.big < FASTER * self.small && self.work.is_finite() {
            return if self.alone < LOOK { f64::INFINITY } else { 0.5 * self.work / self.small };
        }
        let gain = (self.big - self.small).max(0.01);
        // All of it, if that is enough: then there is no turn before the end.
        let most = if self.work <= end * self.small { end } else { (end * self.big - self.work) / gain };
        most.min((0.98 * frame * self.big - MORE * self.work) / gain).max(0.0)
    }

    /// A frame is over: it took so long on the small cores, then so long on the big ones.
    fn seen(&mut self, frame: f64, small: f64, big: f64) {
        let work = big * self.big + small * self.small;
        self.work = if self.work.is_finite() { work.max(self.work + (work - self.work) * 0.05) } else { work };
        self.alone = if big > 0.0 { 0 } else { self.alone + 1 };
        let over = small + big - (SHARE + 0.04) * frame;
        // Without a part on the small cores there is nothing to plan better, nor without one on the big ones.
        self.late = if over > 0.0 && small > 0.0 && big > 0.0 { (self.late + over / 4.0).min(frame / 2.0) } else { self.late * 0.99 };
    }

    /// The clock of the cores in use, in GHz. A thread that was interrupted meanwhile measures too little, so a lower one
    /// counts for less.
    fn clocked(&mut self, small: bool, clock: f64) {
        let (known, now) = if small { (&mut self.small, clock) } else { (&mut self.big, clock * EACH) };
        *known += (now - *known) * if now > *known { 0.3 } else { 0.1 };
    }
}

/// When the big cores take over, on the system's clock in nanoseconds. Zero: they have all of it.
static TURN: AtomicU64 = AtomicU64::new(0);

fn due() -> bool {
    let turn = TURN.load(Relaxed);
    turn == 0 || clock::now() >= turn
}

/// The class of the thread that asks for it, which is what chooses the cores.
struct Thread { small: std::cell::Cell<bool>, since: std::cell::Cell<u64>, begun: std::cell::Cell<u64>, plan: std::cell::Cell<Plan>, frame: std::cell::Cell<f64> }
thread_local! {
    static HERE: Thread = const { Thread {
        small: std::cell::Cell::new(false), since: std::cell::Cell::new(0), begun: std::cell::Cell::new(0),
        plan: std::cell::Cell::new(Plan::NEW), frame: std::cell::Cell::new(0.0),
    } };
}

/// A frame begins on this thread, which has so long for it.
pub fn begin(frame: Duration) {
    HERE.with(|t| {
        let now = clock::now();
        t.frame.set(frame.as_secs_f64() * 1e3);
        let head = t.plan.get().head(t.frame.get());
        t.begun.set(now);
        t.since.set(now);
        // Less than that is not worth a move.
        let small = head > 1.0;
        TURN.store(if small { now.saturating_add((head * 1e6) as u64) } else { 0 }, Relaxed);
        if small != t.small.replace(small) { clock::class(small); }
    });
}

/// Between two of the page's calls to the GPU: whether it is time for the big cores.
pub(crate) fn check() {
    HERE.with(|t| {
        if t.small.get() && t.begun.get() != 0 && due() {
            measure(t);
            t.small.set(false);
            t.since.set(clock::now());
            clock::class(false);
        }
    });
}

/// The clock of the cores that the frame is on.
fn measure(t: &Thread) {
    if let Some(clock) = clock::ghz() {
        let mut plan = t.plan.get();
        plan.clocked(t.small.get(), clock);
        t.plan.set(plan);
    }
}

/// The frame is over. It `waited` for something that no core makes faster.
pub fn end(waited: Duration) {
    HERE.with(|t| {
        let begun = t.begun.replace(0);
        if begun == 0 { return; }
        let ms = |ns: u64| ns as f64 / 1e6;
        let (now, small) = (clock::now(), t.small.get());
        let waited = waited.as_secs_f64() * 1e3;
        let (mut low, mut high) = if small { (ms(now - begun), 0.0) } else { (ms(t.since.get() - begun), ms(now - t.since.get())) };
        // It asks for the picture late, so it waits on the cores it ends on.
        if small { low = (low - waited).max(0.0) } else { high = (high - waited).max(0.0) }
        measure(t);
        let mut plan = t.plan.get();
        plan.seen(t.frame.get(), low, high);
        t.plan.set(plan);
        // While it loads, there is much to do between the frames as well.
        if small && low > t.frame.get() {
            t.small.set(false);
            clock::class(false);
        }
    });
}

/// The worker has something to do: on the same cores as the page.
pub(crate) fn follow() {
    HERE.with(|t| {
        let small = !due();
        if small != t.small.replace(small) { clock::class(small); }
    });
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod clock {
    const CLOCK_UPTIME_RAW: i32 = 8;
    const USER_INTERACTIVE: u32 = 0x21;
    const UTILITY: u32 = 0x11;
    unsafe extern "C" {
        fn clock_gettime_nsec_np(clock: i32) -> u64;
        fn pthread_set_qos_class_self_np(class: u32, priority: i32) -> i32;
    }
    /// The clock of the core this runs on. It takes 8000 cycles: two microseconds on a fast core.
    #[cfg(target_arch = "aarch64")]
    pub fn ghz() -> Option<f64> {
        const TURNS: u64 = 8000;
        let begun = now();
        // SAFETY: it counts a register down. All of Apple's cores take one cycle for a turn of this loop.
        unsafe { std::arch::asm!("2:", "subs {n}, {n}, #1", "b.ne 2b", n = inout(reg) TURNS => _, options(nomem, nostack)) };
        let time = now() - begun;
        (time > 0).then(|| TURNS as f64 / time as f64)
    }
    #[cfg(not(target_arch = "aarch64"))]
    pub fn ghz() -> Option<f64> { None }
    // SAFETY: both take numbers only and concern the calling thread.
    pub fn now() -> u64 { unsafe { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) } }
    pub fn class(small: bool) { unsafe { pthread_set_qos_class_self_np(if small { UTILITY } else { USER_INTERACTIVE }, 0); } }
}
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
mod clock {
    pub fn now() -> u64 { 0 }
    pub fn ghz() -> Option<f64> { None }
    pub fn class(_: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    const FRAME: f64 = 1000.0 / 60.0;

    /// Frames of so much work, with a call to the GPU every millisecond: how long each took, and how much of it was on
    /// the small cores. The work is in milliseconds on big cores at 3.9 GHz, which are `each` times as fast as small
    /// ones per cycle. `clock`: that of the small and the big ones.
    fn run(work: impl Fn(usize) -> f64, each: f64, clock: impl Fn(usize) -> (f64, f64), frames: usize) -> Vec<(f64, f64)> {
        let mut plan = Plan::NEW;
        (0..frames).map(|i| {
            let head = plan.head(FRAME);
            let (low, high) = clock(i);
            let (mut left, mut small) = (work(i) * 3.9 * each, 0.0);
            if head > 1.0 {
                while left > 1e-9 && small < head { let step = f64::min(1.0, left / low); small += step; left -= step * low; }
                plan.clocked(true, low);
            }
            let big = if left > 1e-9 { left / (high * each) } else { 0.0 };
            if big > 0.0 { plan.clocked(false, high); }
            plan.seen(FRAME, small, big);
            (small + big, small)
        }).collect()
    }
    const COOL: fn(usize) -> (f64, f64) = |_| (2.65, 3.9);

    #[test]
    fn little_work_stays_on_the_small_cores() {
        for (time, small) in &run(|_| 5.0, 1.56, COOL, 100)[2..] { assert!(time == small && *time < FRAME); }
    }

    #[test]
    fn more_of_it_gets_only_as_much_help_as_it_needs() {
        let all = run(|_| 9.0, 1.56, COOL, 100);
        for (time, small) in &all[2..] { assert!(*time < FRAME && *time > 0.7 * FRAME && *small > 0.3 * FRAME, "{time} {small}"); }
    }

    #[test]
    fn work_that_fills_the_frame_has_the_big_cores_alone() {
        for (_, small) in &run(|_| 15.0, 1.56, COOL, 100)[1..] { assert_eq!(*small, 0.0); }
    }

    #[test]
    fn small_cores_that_are_slower_than_thought_get_less() {
        let all = run(|_| 7.5, 2.3, COOL, 300);
        assert!(all[200..].iter().all(|(time, _)| *time < FRAME), "{:?}", &all[290..]);
    }

    #[test]
    fn a_frame_with_more_to_do_than_the_others_is_still_in_time() {
        let all = run(|i| if i % 40 == 39 { 7.8 } else { 6.0 }, 1.56, COOL, 400);
        assert!(all[2..].iter().all(|(time, _)| *time < FRAME), "{all:?}");
    }

    #[test]
    fn big_cores_that_the_phone_holds_back_are_left_alone_until_they_are_faster_again() {
        let all = run(|_| 6.6, 1.56, |i| (2.65, if (200..1000).contains(&i) { 1.31 } else { 3.9 }), 1400);
        let most = |part: &[(f64, f64)]| part.iter().filter(|(time, small)| time == small).count() as f64 / part.len() as f64;
        assert!(most(&all[..200]) < 0.1);
        assert!(most(&all[300..1000]) > 0.95);
        assert!(all[300..1000].iter().all(|(time, _)| *time < 1.15 * FRAME), "{:?}", &all[300..1000]);
        assert!(most(&all[1200..]) < 0.1 && all[1200..].iter().all(|(time, _)| *time < FRAME));
    }

    #[test]
    #[cfg(all(target_vendor = "apple", target_arch = "aarch64"))]
    fn the_clock_is_that_of_a_core() {
        let most = (0..100).filter_map(|_| clock::ghz()).fold(0.0, f64::max);
        assert!((0.9..6.0).contains(&most), "{most}");
    }
}
