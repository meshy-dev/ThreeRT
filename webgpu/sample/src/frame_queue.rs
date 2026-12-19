//! Bounded offscreen control for separating renderer throughput from the
//! window system. Track whole canvas frames, including draws outside rAF.
use super::webgpu;
use std::collections::VecDeque;
use std::time::{Duration, Instant};

pub(super) struct FrameQueue {
    depth: usize,
    timeout: Duration,
    pending: VecDeque<wgpu::SubmissionIndex>,
    previous: Instant,
    intervals_us: Vec<u128>,
    waits_us: Vec<u128>,
}

impl FrameQueue {
    pub(super) fn new(depth: u8, timeout: Duration) -> Self {
        Self {
            depth: usize::from(depth),
            timeout,
            pending: VecDeque::new(),
            previous: Instant::now(),
            intervals_us: Vec::new(),
            waits_us: Vec::new(),
        }
    }

    fn wait_us(&self, index: wgpu::SubmissionIndex) -> Result<u128, String> {
        let before = Instant::now();
        webgpu::device()
            .poll(wgpu::PollType::Wait {
                submission_index: Some(index),
                timeout: Some(self.timeout),
            })
            .map(|_| before.elapsed().as_micros())
            .map_err(|e| format!("waiting for a queued frame failed: {e}"))
    }

    pub(super) fn record(&mut self) -> Result<(), String> {
        // end_window_frame has joined native replay. An empty submission
        // marks all work for this canvas, even with multiple JS submits.
        let index = webgpu::queue()
            .submit([])
            .ok_or("the GPU queue did not return a submission index")?;
        self.pending.push_back(index);
        let wait_us = if self.pending.len() == self.depth {
            let oldest = self.pending.pop_front().unwrap();
            self.wait_us(oldest)?
        } else {
            0
        };
        let now = Instant::now();
        self.intervals_us.push((now - self.previous).as_micros());
        self.waits_us.push(wait_us);
        self.previous = now;
        Ok(())
    }

    pub(super) fn finish(mut self) -> Result<(), String> {
        let drain = if let Some(last) = self.pending.pop_back() {
            self.wait_us(last)?
        } else {
            0
        };
        eprintln!("[queue] frames_in_flight={} drain_us={drain}", self.depth);
        eprintln!("[queue-us] {:?}", self.intervals_us);
        eprintln!("[queue-wait-us] {:?}", self.waits_us);
        Ok(())
    }
}
