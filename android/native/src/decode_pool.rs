//! Bursts of texture and sound loads share a few background threads. Keep
//! capacity for the renderer, audio device and the GPU driver. A new page
//! creates workers only if it actually submits asynchronous work.
use std::{
    cell::RefCell,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
};

type Task = Box<dyn FnOnce() + Send>;
struct Pool {
    jobs: mpsc::Sender<Task>,
    cancelled: Arc<AtomicBool>,
}
impl Pool {
    fn new(count: usize) -> Self {
        let (jobs, rx) = mpsc::channel::<Task>();
        let receiver = Arc::new(Mutex::new(rx));
        let cancelled = Arc::new(AtomicBool::new(false));
        for index in 0..count {
            let inbox = receiver.clone();
            let stop = cancelled.clone();
            if let Err(e) = thread::Builder::new()
                .name(format!("ThreeRT-load-{index}"))
                .spawn(move || {
                    loop {
                        // Release the receiver lock before running the job.
                        let task = inbox.lock().unwrap_or_else(|e| e.into_inner()).recv();
                        let Ok(task) = task else {
                            break;
                        };
                        if stop.load(Ordering::Acquire) {
                            break;
                        }
                        task();
                    }
                })
            {
                log::warn!("Decode worker unavailable: {e}");
                break;
            }
        }
        Self { jobs, cancelled }
    }
}
impl Drop for Pool {
    fn drop(&mut self) {
        // Do not join threads from the render loop. Running jobs can finish;
        // their stale completions are rejected by rt::reset_page.
        self.cancelled.store(true, Ordering::Release);
    }
}
thread_local! {
    static POOL: RefCell<Option<Pool>> = const { RefCell::new(None) };
}

fn submit(task: Task) {
    let queued = POOL.with_borrow_mut(|slot| {
        let pool = slot.get_or_insert_with(|| {
            let cores = thread::available_parallelism().map_or(2, usize::from);
            Pool::new(cores.saturating_sub(2).clamp(2, 6))
        });
        pool.jobs.send(task)
    });
    if let Err(e) = queued {
        // Even if OS thread creation failed, complete the request.
        (e.0)();
    }
}

pub fn install() {
    rt::set_worker_executor(submit);
    rt::on_reset(|| drop(POOL.take()));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn bounds_decode_parallelism_and_discards_queued_work_at_reset() {
        let pool = Pool::new(2);
        let (ready, requests) = mpsc::channel();
        let mut release = Vec::new();
        for index in 0..12 {
            let signal = ready.clone();
            let (tx, rx) = mpsc::channel::<()>();
            release.push(tx);
            pool.jobs
                .send(Box::new(move || {
                    signal.send(index).unwrap();
                    let _ = rx.recv_timeout(Duration::from_secs(3));
                }))
                .unwrap();
        }
        drop(ready);
        let first = requests.recv_timeout(Duration::from_secs(3)).unwrap();
        let second = requests.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_ne!(first, second);
        assert!(requests.try_recv().is_err());
        drop(pool);
        drop(release);
        assert_eq!(
            requests.recv_timeout(Duration::from_secs(3)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
    }
}
