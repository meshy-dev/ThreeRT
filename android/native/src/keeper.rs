//! When a page's memory is worth tidying. A collection stops the page for 50 ms or more, so it waits for the end
//! of a load, where a page leaves most behind: archives it has unpacked, images it has uploaded, geometry it has
//! moved into other buffers. Ordinary play is left to the script engine, which collects next to the running page,
//! and is reminded when memory grows all the same. That is no small thing either: it slows the page down for 160 ms
//! and stops it for 40.
use std::time::{Duration, Instant};

/// A reply smaller than this is a page's traffic, not a load.
const LOAD: usize = 256 << 10;
/// A load has ended once nothing has arrived for this long.
const QUIET: Duration = Duration::from_millis(1500);
/// Growth since the last time that makes it worth the pause.
const WORTH: u64 = 128 << 20;
/// Images are looked at again after this, for those which nobody has used in the meantime.
const IDLE: Duration = Duration::from_secs(6);
/// How often memory is looked at during play.
const WATCH: Duration = Duration::from_secs(5);
/// Growth in play that is more than the engine lets lie between two collections of its own: this much, and a quarter
/// of what the page held. A page of 2.5 GB comes and goes by 400 MB, and looking through it costs two frames.
const GROWN: u64 = 256 << 20;
const SHARE: u64 = 4;
/// Reminders before the growth is taken for what the page needs. The first may bring no more than a look at the
/// newest objects, after which the engine knows that it has to look at all of them.
const REMINDERS: u8 = 2;
/// Android repeats that memory is short as long as it is.
const PATIENCE: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Task {
    Nothing,
    /// Mark idle images, or drop those marked before.
    Trim,
    /// Trim, and collect the script heap.
    Collect,
    /// Have the engine collect in its own time, without stopping the page.
    Remind,
}

#[derive(Default)]
pub(crate) struct Keeper {
    arrived: Option<Instant>,
    trim: Option<Instant>,
    collected: Option<Instant>,
    watched: Option<Instant>,
    reminded: u8,
    held: u64,
}

impl Keeper {
    /// `bytes` were handed to the page.
    pub fn arrived(&mut self, bytes: usize, now: Instant) {
        if bytes >= LOAD {
            self.arrived = Some(now);
        }
    }

    /// Once per frame. `held` measures the memory of the process and is only asked after a load and every
    /// few seconds.
    pub fn due(&mut self, now: Instant, short: bool, held: impl Fn() -> u64) -> Task {
        let rested = self.collected.is_none_or(|t| now - t >= PATIENCE);
        if short && rested {
            return self.collect(now);
        }
        if self.arrived.is_some_and(|t| now - t >= QUIET) {
            self.arrived = None;
            if held() >= self.held + WORTH {
                return self.collect(now);
            }
        }
        if self.trim.is_some_and(|t| now >= t) {
            self.trim = None;
            return Task::Trim;
        }
        // The end of a load comes first: until then there is nothing to compare with.
        if self.arrived.is_none() && self.collected.is_some() && self.watched.is_none_or(|t| now - t >= WATCH) {
            self.watched = Some(now);
            return self.watch(held());
        }
        Task::Nothing
    }

    fn watch(&mut self, held: u64) -> Task {
        if held < self.held + GROWN.max(self.held / SHARE) {
            self.reminded = 0;
            self.held = self.held.min(held);
        } else if self.reminded < REMINDERS {
            self.reminded += 1;
            return Task::Remind;
        } else {
            self.reminded = 0;
            self.held = held;
        }
        Task::Nothing
    }

    fn collect(&mut self, now: Instant) -> Task {
        self.arrived = None;
        self.collected = Some(now);
        self.trim = Some(now + IDLE);
        self.watched = Some(now);
        self.reminded = 0;
        Task::Collect
    }

    /// What the process holds after a collection.
    pub fn settled(&mut self, held: u64) {
        self.held = held;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_once_a_load_has_ended_and_left_enough_behind() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut k = Keeper::default();
        k.arrived(1000, at(0));
        assert_eq!(k.due(at(9000), false, || panic!("small replies are no load")), Task::Nothing);
        k.arrived(LOAD, at(10_000));
        k.arrived(LOAD, at(11_000));
        assert_eq!(k.due(at(12_400), false, || panic!("still loading")), Task::Nothing);
        assert_eq!(k.due(at(12_500), false, || WORTH), Task::Collect);
        k.settled(100 << 20);
        // Images are marked with the collection and dropped once, some seconds later.
        assert_eq!(k.due(at(18_400), false, || 100 << 20), Task::Nothing);
        assert_eq!(k.due(at(18_500), false, || 100 << 20), Task::Trim);
        assert_eq!(k.due(at(60_000), false, || 100 << 20), Task::Nothing);
        k.arrived(LOAD, at(61_000));
        assert_eq!(k.due(at(63_000), false, || (100 << 20) + WORTH - 1), Task::Nothing);
        assert_eq!(k.due(at(64_000), false, || panic!("asked once per load")), Task::Nothing);
    }

    #[test]
    fn reminds_the_engine_when_memory_grows_in_play() {
        let start = Instant::now();
        let at = |s| start + Duration::from_secs(s);
        let mut k = Keeper::default();
        assert_eq!(k.due(at(0), false, || panic!("nothing has been loaded")), Task::Nothing);
        k.arrived(LOAD, at(0));
        assert_eq!(k.due(at(2), false, || 1 << 30), Task::Collect);
        k.settled(1 << 30);
        assert_eq!(k.due(at(6), false, || panic!("too early")), Task::Nothing);
        assert_eq!(k.due(at(8), false, || 0), Task::Trim);
        // Less is what later growth is measured from.
        assert_eq!(k.due(at(9), false, || 900 << 20), Task::Nothing);
        assert_eq!(k.due(at(14), false, || (900 << 20) + GROWN - 1), Task::Nothing);
        assert_eq!(k.due(at(19), false, || (900 << 20) + GROWN), Task::Remind);
        assert_eq!(k.due(at(23), false, || panic!("too early")), Task::Nothing);
        assert_eq!(k.due(at(24), false, || 950 << 20), Task::Nothing);
        // What stays after two reminders belongs to the page.
        assert_eq!(k.due(at(29), false, || 2 << 30), Task::Remind);
        assert_eq!(k.due(at(34), false, || 2 << 30), Task::Remind);
        assert_eq!(k.due(at(39), false, || 2 << 30), Task::Nothing);
        // The more a page holds, the more it may grow.
        assert_eq!(k.due(at(44), false, || (2 << 30) + (512 << 20) - 1), Task::Nothing);
        assert_eq!(k.due(at(49), false, || (2 << 30) + (512 << 20)), Task::Remind);
        // A load is judged at its end.
        k.arrived(LOAD, at(54));
        assert_eq!(k.due(at(55), false, || panic!("still loading")), Task::Nothing);
    }

    #[test]
    fn shortage_collects_at_once_but_not_every_frame() {
        let start = Instant::now();
        let mut k = Keeper::default();
        assert_eq!(k.due(start, true, || 0), Task::Collect);
        assert_eq!(k.due(start + Duration::from_secs(1), true, || 0), Task::Nothing);
        assert_eq!(k.due(start + PATIENCE, true, || 0), Task::Collect);
    }
}
