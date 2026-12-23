//! Which core a page runs on. A page is one thread, and where it needs most of a frame every millisecond counts.
//! Phones with one or two cores faster than all others leave such a thread on the slower ones for most of a game:
//! on a Snapdragon 8 Gen 2 the scheduler kept it off the fast core two thirds of the time, and scripts took 40 %
//! longer. While a page is that busy it stays on the fast core, and every other thread of the app keeps away.
/// Share of the time between frames the page works, in thousandths.
const BUSY: u32 = 450;
const IDLE: u32 = 200;
/// A governor gives a thread the clock with which it works about three quarters of the time. One that has to work
/// more than this is not given what it needs.
const SHORT: u32 = 850;
/// Ticks to stay away from a fast core that heat has made a slow one.
const COOL: u32 = 60;

/// The fast cores of `capacity`, as a mask, and what the next best can do. None if there are not one or two.
fn fast(capacity: &[u32]) -> Option<(u64, u32)> {
    let top = *capacity.iter().max()?;
    let cores: Vec<usize> = (0..capacity.len().min(64)).filter(|&i| capacity[i] == top).collect();
    let next = *capacity.iter().filter(|&&c| c < top).max()?;
    // A core that is hardly faster is not worth the detour.
    (cores.len() <= 2 && next * 10 <= top * 9).then(|| (cores.iter().fold(0, |m, i| m | 1 << i), next))
}

#[derive(Default)]
struct Policy {
    held: bool,
    calm: u32,
    slow: u32,
    rest: u32,
}

impl Policy {
    /// Once per tick: whether the page belongs on the fast core. `speed` is what that core does now, in units of
    /// capacity, and `next` what the others can do.
    fn hold(&mut self, share: u32, speed: u32, next: u32) -> bool {
        self.rest = self.rest.saturating_sub(1);
        if !self.held {
            self.calm = 0;
            self.slow = 0;
            self.held = share >= BUSY && self.rest == 0;
            return self.held;
        }
        self.calm = if share < IDLE { self.calm + 1 } else { 0 };
        // A core that keeps up may well be slow. One that is slow and does not keep up has been held back.
        self.slow = if share >= SHORT && speed < next { self.slow + 1 } else { 0 };
        if self.slow >= 6 {
            self.rest = COOL;
        }
        self.held = self.calm < 4 && self.slow < 6;
        self.held
    }
}

#[cfg(target_os = "android")]
pub(crate) use device::Cores;

#[cfg(target_os = "android")]
mod device {
    use super::{Policy, fast};
    use std::sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicU32, Ordering::Relaxed},
    };
    use std::time::Duration;

    const TICK: Duration = Duration::from_millis(500);

    fn number(path: String) -> Option<u32> {
        std::fs::read_to_string(path).ok()?.trim().parse().ok()
    }

    fn capacities() -> Vec<u32> {
        (0..64).map_while(|i| number(format!("/sys/devices/system/cpu/cpu{i}/cpu_capacity"))).collect()
    }

    fn place(thread: i32, mask: u64) {
        // Threads come and go. One that is gone needs no core.
        unsafe {
            let mut set: libc::cpu_set_t = std::mem::zeroed();
            (0..64).filter(|i| mask >> i & 1 == 1).for_each(|i| libc::CPU_SET(i, &mut set));
            libc::sched_setaffinity(thread, size_of::<libc::cpu_set_t>(), &set);
        }
    }

    fn threads() -> Vec<i32> {
        let Ok(dir) = std::fs::read_dir("/proc/self/task") else { return vec![] };
        dir.flatten().filter_map(|e| e.file_name().to_str()?.parse().ok()).collect()
    }

    /// What the core under this thread runs at, in MHz: a loop of one cycle a step, 20 microseconds of it. The number
    /// the system reports is only what its governor asked for. On the AYN Thor that was 1843 MHz for a core at 2750.
    fn clock() -> u32 {
        const STEPS: u32 = 1 << 16;
        let start = std::time::Instant::now();
        unsafe {
            std::arch::asm!("2: subs {n:w}, {n:w}, #1", "b.ne 2b", n = inout(reg) STEPS => _, options(nomem, nostack));
        }
        (STEPS as u64 * 1000 / (start.elapsed().as_nanos() as u64).max(1)) as u32
    }

    #[derive(Default)]
    struct Shared {
        /// MHz at the end of a frame, where a core under load is as fast as it gets.
        clock: AtomicU32,
        /// Thousandths of the time between frames, smoothed.
        share: AtomicU32,
        frames: AtomicU32,
        closed: Mutex<bool>,
        wake: Condvar,
    }

    pub(crate) struct Cores {
        shared: Arc<Shared>,
        helper: Option<std::thread::JoinHandle<()>>,
    }

    impl Cores {
        /// For the page on this thread. None where no core stands out.
        pub fn new() -> Option<Self> {
            let capacity = capacities();
            let (fast, next) = fast(&capacity)?;
            let all = u64::MAX >> (64 - capacity.len());
            let core = fast.trailing_zeros();
            let top = number(format!("/sys/devices/system/cpu/cpu{core}/cpufreq/cpuinfo_max_freq"))?.max(1);
            let shared = Arc::new(Shared::default());
            let (page, state) = (unsafe { libc::gettid() }, shared.clone());
            let helper = std::thread::Builder::new()
                .name("ThreeRT-cores".into())
                .spawn(move || {
                    let (mut policy, mut held, mut seen) = (Policy::default(), false, 0);
                    let mut closed = state.closed.lock().unwrap();
                    while !*closed {
                        closed = state.wake.wait_timeout(closed, TICK).unwrap().0;
                        let frames = state.frames.load(Relaxed);
                        let share = if frames == seen { 0 } else { state.share.load(Relaxed) };
                        seen = frames;
                        let now = state.clock.load(Relaxed);
                        let speed = (1024 * 1000 * now as u64 / top as u64) as u32;
                        let hold = !*closed && policy.hold(share, speed, next);
                        if hold != held {
                            log::info!("Page {} the fast core, {} % of a frame, at {} MHz", if hold { "keeps to" } else { "leaves" }, share / 10, now);
                        }
                        // New threads start where the one that made them was, and the page makes some.
                        if hold {
                            for t in threads() {
                                place(t, if t == page { fast } else { all & !fast });
                            }
                        } else if held {
                            threads().into_iter().for_each(|t| place(t, all));
                        }
                        held = hold;
                    }
                })
                .ok()?;
            Some(Self { shared, helper: Some(helper) })
        }

        /// The page worked for `work` in a frame that began `interval` after the one before.
        pub fn frame(&self, work: Duration, interval: Duration) {
            let share = (1000 * work.as_micros() / interval.as_micros().max(1)).min(1000) as u32;
            let s = &self.shared.share;
            s.store((s.load(Relaxed) * 31 + share).div_ceil(32), Relaxed);
            if self.shared.frames.fetch_add(1, Relaxed) % 8 == 0 {
                self.shared.clock.store(clock(), Relaxed);
            }
        }
    }

    impl Drop for Cores {
        fn drop(&mut self) {
            *self.shared.closed.lock().unwrap() = true;
            self.shared.wake.notify_all();
            if let Some(helper) = self.helper.take() {
                let _ = helper.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_or_two_clearly_faster_cores_count() {
        assert_eq!(fast(&[280, 280, 280, 855, 855, 855, 855, 1024]), Some((0x80, 855)));
        assert_eq!(fast(&[250, 250, 250, 250, 620, 620, 1024, 1024]), Some((0xc0, 620)));
        assert_eq!(fast(&[400, 400, 400, 400, 1024, 1024, 1024, 1024]), None);
        assert_eq!(fast(&[1024; 8]), None);
        assert_eq!(fast(&[300, 300, 1000, 1024]), None);
        assert_eq!(fast(&[]), None);
    }

    #[test]
    fn holds_a_busy_page_and_lets_a_calm_or_throttled_one_go() {
        let mut p = Policy::default();
        assert!(!p.hold(300, 1024, 855));
        assert!(p.hold(700, 600, 855));
        // On the fast core the same page needs less of its frame.
        assert!((0..100).all(|_| p.hold(300, 500, 855)));
        assert!((0..3).all(|_| p.hold(100, 500, 855)));
        assert!(!p.hold(100, 500, 855));
        // Slow by choice of the governor.
        assert!((0..2).any(|_| p.hold(700, 1024, 855)));
        assert!((0..100).all(|_| p.hold(700, 600, 855)));
        // Heat holds the core back.
        assert!((0..5).all(|_| p.hold(900, 600, 855)));
        assert!(!p.hold(900, 600, 855));
        assert!((0..58).all(|_| !p.hold(900, 1024, 855)));
        assert!((0..2).any(|_| p.hold(900, 1024, 855)));
    }
}
