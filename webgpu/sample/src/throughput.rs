//! Throughput of real GPU draws without a presentation surface. Keep two
//! canvas draws in flight, including draws from startup and timer callbacks.
//! The queue orders writes to the same offscreen texture, with no readback.
use super::webgpu;
use std::collections::VecDeque;
use std::sync::mpsc::{Receiver, RecvTimeoutError, sync_channel};
use std::time::{Duration, Instant};

const IN_FLIGHT: usize = 2;
const WAIT_SLICE: Duration = Duration::from_millis(1);

#[derive(Default)]
pub(super) struct Throughput {
    pending: VecDeque<Receiver<()>>,
    previous: Option<Instant>,
    intervals: Vec<u64>,
}

fn poll_gpu() -> Result<wgpu::PollStatus, wgpu::PollError> {
    assert!(!webgpu::gpu::is_lost(), "offscreen GPU device lost");
    // Bound the wait for later work when the oldest draw finishes first.
    webgpu::device().poll(wgpu::PollType::Wait {
        submission_index: None,
        timeout: Some(WAIT_SLICE),
    })
}

impl Throughput {
    pub(super) fn before_turn(&mut self) {
        self.previous.get_or_insert_with(Instant::now);
        if self.pending.len() >= IN_FLIGHT {
            webgpu::poll();
            self.wait_oldest(poll_gpu);
        }
    }

    fn wait_oldest(&mut self, mut poll: impl FnMut() -> Result<wgpu::PollStatus, wgpu::PollError>) {
        let done = self.pending.front().expect("outstanding canvas draw");
        let mut timeout = Duration::ZERO;
        loop {
            match done.recv_timeout(timeout) {
                Ok(()) => break,
                Err(RecvTimeoutError::Disconnected) => panic!("offscreen completion dropped"),
                Err(RecvTimeoutError::Timeout) => {}
            }
            // A successful poll can see an idle queue before a worker registers
            // or delivers this callback. Only this draw's signal frees its slot.
            timeout = match poll() {
                Ok(_) => WAIT_SLICE,
                Err(wgpu::PollError::Timeout) => Duration::ZERO,
                Err(error) => panic!("offscreen GPU wait failed: {error:?}"),
            };
        }
        self.pending.pop_front();
    }

    pub(super) fn submitted(&mut self) {
        let (tx, rx) = sync_channel(1);
        webgpu::on_submitted_work_done(move || {
            let _ = tx.send(());
        });
        self.pending.push_back(rx);
        let now = Instant::now();
        let previous = self.previous.replace(now).expect("began the canvas turn");
        self.intervals.push((now - previous).as_micros() as u64);
    }

    pub(super) fn finish(mut self) {
        webgpu::wait_idle();
        while !self.pending.is_empty() {
            self.wait_oldest(poll_gpu);
        }
        let drain = self.previous.map_or(0, |last| last.elapsed().as_micros());
        eprintln!("[offscreen] in_flight={IN_FLIGHT} drain_us={drain}");
        eprintln!("[offscreen-us] {:?}", self.intervals);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_queue_and_newer_completion_do_not_free_the_oldest_slot() {
        let mut bench = Throughput::default();
        let (old, first) = sync_channel(1);
        let (new, second) = sync_channel(1);
        bench.pending.extend([first, second]);

        let mut polls = 0;
        bench.wait_oldest(|| {
            polls += 1;
            match polls {
                1 => Ok(wgpu::PollStatus::QueueEmpty),
                2 => {
                    new.send(()).unwrap();
                    Ok(wgpu::PollStatus::WaitSucceeded)
                }
                3 => {
                    old.send(()).unwrap();
                    Err(wgpu::PollError::Timeout)
                }
                _ => panic!("missed the first completion"),
            }
        });
        assert_eq!(polls, 3);
        assert_eq!(bench.pending.len(), 1);
        bench.wait_oldest(|| panic!("second draw already completed"));
        assert!(bench.pending.is_empty());
    }

    #[test]
    #[should_panic(expected = "offscreen completion dropped")]
    fn dropped_registration_invalidates_the_measurement() {
        let mut bench = Throughput::default();
        let (tx, rx) = sync_channel(1);
        bench.pending.push_back(rx);
        drop(tx);
        bench.wait_oldest(|| panic!("no callback left to poll"));
    }
}
