//! Page-owned workers for asynchronous pipelines and ray-scene shaders.
//! Only owned specifications and wgpu handles cross the thread boundary.
//! The page resolves input IDs before enqueueing and inserts completed
//! pipelines into its own slab on the next poll.
//!
//! On macOS several workers compile at once ([`workers`]). Jobs then finish in
//! any order: a job never needs the result of another one in the queue, because
//! its inputs are resolved before it goes in. Elsewhere a single worker runs.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use crate::desc::{ComputePipelineSpec, PipelineInputs, RenderPipelineSpec};
use crate::res::{ComputeRes, RenderRes, Res, ShaderRes, Slab};
use crate::shader::ShaderSpec;

pub(crate) enum Spec {
    Shader(ShaderSpec),
    Compute(ComputePipelineSpec),
    Render(RenderPipelineSpec),
}

enum Work {
    Shader(ShaderSpec),
    Compute(ComputePipelineSpec, PipelineInputs),
    Render(RenderPipelineSpec, PipelineInputs),
}

struct Task {
    token: f64,
    work: Work,
    cache: Option<wgpu::PipelineCache>,
}

pub(crate) enum Compiled {
    Shader(ShaderRes),
    Render(RenderRes),
    Compute(ComputeRes),
}

impl Compiled {
    pub fn resource(self) -> Res {
        match self {
            Self::Shader(s) => Res::Shader(s),
            Self::Render(p) => Res::RenderPipeline(p),
            Self::Compute(p) => Res::ComputePipeline(p),
        }
    }
}

pub(crate) struct Finished {
    pub token: f64,
    pub shader: bool,
    pub elapsed_ns: u64,
    pub result: Result<Compiled, (String, &'static str)>,
}

impl Task {
    fn compile(self, device: &wgpu::Device) -> Finished {
        // wgpu 31 with std scopes native errors to this thread. The JS
        // page's error scopes may be open while a worker job is running.
        let start = Instant::now();
        let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
        let oom = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let cache = self.cache.as_ref();
        let shader = matches!(self.work, Work::Shader(_));
        let compiled = match self.work {
            Work::Shader(spec) => {
                let (shader, error) = spec.build(device);
                match error {
                    Some((e, message)) => Err(format!("{e}\n{message}")),
                    None => Ok(Compiled::Shader(shader)),
                }
            }
            Work::Render(spec, inputs) => spec.build(device, &inputs, cache).map(|pipeline| {
                Compiled::Render(RenderRes {
                    pipeline,
                    label: spec.label.as_deref().map(Into::into),
                })
            }),
            Work::Compute(spec, inputs) => spec.build(device, &inputs, cache).map(|pipeline| {
                Compiled::Compute(ComputeRes {
                    pipeline,
                    label: spec.label,
                })
            }),
        };
        let oom = pollster::block_on(oom.pop());
        let internal = pollster::block_on(internal.pop());
        let validation = pollster::block_on(validation.pop());
        let result = if let Some(error) = oom.or(internal) {
            Err((error.to_string(), "internal"))
        } else if let Some(error) = validation {
            Err((error.to_string(), "validation"))
        } else {
            compiled.map_err(|message| (message, "validation"))
        };
        Finished {
            token: self.token,
            shader,
            elapsed_ns: start.elapsed().as_nanos() as u64,
            result,
        }
    }
}

pub(crate) struct Compiler {
    sender: Option<Sender<Task>>,
    results: Option<Receiver<Finished>>,
    cancelled: Arc<AtomicBool>,
    workers: Vec<JoinHandle<()>>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn worker_count(cores: usize) -> usize {
    (cores / 3).clamp(1, 6)
}

/// How many jobs are compiled at once.
///
/// On macOS, Metal compiles in separate processes: a third of the cores
/// (clamped to 1..=6) compiles several shaders and pipelines at once while
/// leaving the remaining cores to the page, the system and the driver.
///
/// Elsewhere a single worker runs: on DX12 `wgpu-hal` shares one unlocked
/// `IDxcCompiler3` across the device (which DXC does not guarantee thread-safe),
/// Linux has not been tested, and mobile hosts bound memory use.
fn workers() -> usize {
    if cfg!(target_os = "macos") {
        thread::available_parallelism().map_or(1, |cores| worker_count(cores.get()))
    } else {
        1
    }
}

impl Compiler {
    pub fn new(device: wgpu::Device) -> std::io::Result<Self> {
        let count = workers();
        #[cfg(target_os = "macos")]
        if count > 1 {
            crate::gpu::compile_at_once(&device);
        }
        Self::with(device, count)
    }

    fn with(device: wgpu::Device, count: usize) -> std::io::Result<Self> {
        let count = count.max(1);
        let (sender, jobs) = mpsc::channel::<Task>();
        let (finished, results) = mpsc::channel();
        let jobs = Arc::new(Mutex::new(jobs));
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut workers = Vec::with_capacity(count);
        for _ in 0..count {
            let (jobs, finished, device, cancelled) =
                (jobs.clone(), finished.clone(), device.clone(), cancelled.clone());
            // Whoever holds the lock waits for the next job. The others wait for the lock.
            let next = move || {
                let guard = jobs.lock().unwrap_or_else(PoisonError::into_inner);
                if cancelled.load(Ordering::Acquire) {
                    return None;
                }
                guard.recv().ok().filter(|_| !cancelled.load(Ordering::Acquire))
            };
            let worker = thread::Builder::new()
                .name("WebGPU pipeline compiler".into())
                .spawn(move || {
                    while let Some(task) = next() {
                        let token = task.token;
                        let shader = matches!(task.work, Work::Shader(_));
                        let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            task.compile(&device)
                        }))
                        .unwrap_or_else(|_| Finished {
                            token,
                            shader,
                            elapsed_ns: 0,
                            result: Err(("GPU compilation failed".into(), "internal")),
                        });
                        if finished.send(done).is_err() {
                            break; // The owning page was released. Discard queued tasks.
                        }
                    }
                });
            match worker {
                Ok(worker) => workers.push(worker),
                Err(error) if workers.is_empty() => return Err(error),
                Err(_) => break,
            }
        }
        Ok(Self {
            sender: Some(sender),
            results: Some(results),
            cancelled,
            workers,
        })
    }

    pub fn enqueue(
        &self,
        token: f64,
        spec: Spec,
        slab: &Slab,
        cache: Option<&wgpu::PipelineCache>,
    ) -> Result<(), String> {
        let work = match spec {
            Spec::Shader(spec) => Work::Shader(spec),
            Spec::Compute(spec) => {
                let inputs = spec.resolve(slab)?;
                Work::Compute(spec, inputs)
            }
            Spec::Render(spec) => {
                let inputs = spec.resolve(slab)?;
                Work::Render(spec, inputs)
            }
        };
        self.sender
            .as_ref()
            .unwrap()
            .send(Task {
                token,
                work,
                cache: cache.cloned(),
            })
            .map_err(|_| "Pipeline compiler is unavailable".into())
    }

    pub fn take(&self) -> impl Iterator<Item = Finished> + '_ {
        self.results.as_ref().unwrap().try_iter()
    }
}

impl Drop for Compiler {
    fn drop(&mut self) {
        // Stop queued work and disconnect results first. No job may settle in
        // another page, even if its resource IDs happen to match.
        self.cancelled.store(true, Ordering::Release);
        self.results.take();
        self.sender.take();
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn fixture() -> (wgpu::Device, Slab, u32) {
        let (device, _) = wgpu::Device::noop(&Default::default());
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("pipeline fixture"),
            source: wgpu::ShaderSource::Wgsl("@compute @workgroup_size(1) fn main() {}".into()),
        });
        let mut slab = Slab::default();
        let id = slab.insert(Res::Shader(ShaderRes { module }));
        (device, slab, id)
    }

    fn spec(id: u32, entry: &str) -> Spec {
        let json = serde_json::json!({"layout":"auto","compute":{"module":id,"entryPoint":entry}});
        Spec::Compute(crate::desc::compute_pipeline(&json).unwrap())
    }

    #[test]
    fn async_pipelines_retain_inputs_and_isolate_error_scopes() {
        let (device, slab, id) = fixture();
        // One worker so results arrive in submission order.
        let compiler = Compiler::with(device.clone(), 1).unwrap();
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        compiler.enqueue(1., spec(id, "bad"), &slab, None).unwrap();
        compiler.enqueue(2., spec(id, "main"), &slab, None).unwrap();
        drop(slab);
        let receive = || {
            compiler
                .results
                .as_ref()
                .unwrap()
                .recv_timeout(Duration::from_secs(10))
                .unwrap()
        };
        let invalid = receive();
        assert_eq!(invalid.token, 1.);
        assert!(matches!(invalid.result, Err((_, "validation"))));
        let valid = receive();
        assert_eq!(valid.token, 2.);
        assert!(matches!(valid.result, Ok(Compiled::Compute(_))));
        assert!(pollster::block_on(scope.pop()).is_none());
        assert!(
            compiler
                .enqueue(3., spec(id, "main"), &Slab::default(), None)
                .is_err()
        );
    }

    #[test]
    fn shader_jobs_report_validation_and_return_reusable_modules() {
        let (device, mut slab, _) = fixture();
        // One worker so results arrive in submission order.
        let compiler = Compiler::with(device.clone(), 1).unwrap();
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = |code: &str| {
            Spec::Shader(ShaderSpec {
                label: Some("test".into()),
                code: code.into(),
            })
        };
        compiler
            .enqueue(1., shader("invalid wgsl"), &slab, None)
            .unwrap();
        compiler
            .enqueue(
                2.,
                shader("@compute @workgroup_size(1) fn main() {}"),
                &slab,
                None,
            )
            .unwrap();
        let receive = || {
            compiler
                .results
                .as_ref()
                .unwrap()
                .recv_timeout(Duration::from_secs(10))
                .unwrap()
        };
        let invalid = receive();
        assert!(invalid.shader && invalid.token == 1.);
        assert!(matches!(invalid.result, Err((message, "validation")) if !message.is_empty()));
        let valid = receive();
        assert!(valid.shader && valid.token == 2.);
        let id = slab.insert(valid.result.unwrap().resource());
        compiler.enqueue(3., spec(id, "main"), &slab, None).unwrap();
        drop(slab);
        let pipeline = receive();
        assert!(!pipeline.shader && pipeline.token == 3.);
        assert!(matches!(pipeline.result, Ok(Compiled::Compute(_))));
        assert!(pollster::block_on(scope.pop()).is_none());
    }

    #[test]
    fn reset_discards_queued_and_completed_pipeline_results() {
        let (device, slab, id) = fixture();
        let old = Compiler::new(device.clone()).unwrap();
        for token in 1..64 {
            old.enqueue(token as f64, spec(id, "main"), &slab, None)
                .unwrap();
        }
        drop(old);
        let current = Compiler::new(device).unwrap();
        assert!(current.take().next().is_none());
        current
            .enqueue(100., spec(id, "main"), &slab, None)
            .unwrap();
        let done = current
            .results
            .as_ref()
            .unwrap()
            .recv_timeout(Duration::from_secs(10))
            .unwrap();
        assert_eq!(done.token, 100.);
        assert!(done.result.is_ok());
    }

    #[test]
    fn several_workers_keep_the_errors_of_their_own_jobs() {
        let (device, slab, id) = fixture();
        let compiler = Compiler::with(device.clone(), 4).unwrap();
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        for token in 0..64 {
            let entry = if token % 3 == 0 { "bad" } else { "main" };
            compiler
                .enqueue(f64::from(token), spec(id, entry), &slab, None)
                .unwrap();
        }
        drop(slab);
        let results = compiler.results.as_ref().unwrap();
        let mut seen = [false; 64];
        for _ in 0..64 {
            let done = results.recv_timeout(Duration::from_secs(10)).unwrap();
            let token = done.token as usize;
            assert!(!std::mem::replace(&mut seen[token], true));
            assert_eq!(done.result.is_err(), token % 3 == 0, "{token}");
        }
        assert!(pollster::block_on(scope.pop()).is_none());
    }

    #[test]
    fn several_workers_compile_shaders_and_pipelines_concurrently() {
        let (device, slab, id) = fixture();
        let compiler = Compiler::with(device.clone(), 4).unwrap();
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        for token in 0..24 {
            let job = match token % 4 {
                0 => Spec::Shader(ShaderSpec {
                    label: Some("ok".into()),
                    code: "@compute @workgroup_size(1) fn main() {}".into(),
                }),
                1 => Spec::Shader(ShaderSpec {
                    label: Some("bad".into()),
                    code: "invalid wgsl".into(),
                }),
                2 => spec(id, "main"),
                _ => spec(id, "missing"),
            };
            compiler.enqueue(f64::from(token), job, &slab, None).unwrap();
        }
        drop(slab);
        let results = compiler.results.as_ref().unwrap();
        let mut seen = [false; 24];
        for _ in 0..24 {
            let done = results.recv_timeout(Duration::from_secs(10)).unwrap();
            let token = done.token as usize;
            assert!(!std::mem::replace(&mut seen[token], true));
            assert_eq!(done.shader, token % 4 < 2, "{token}");
            assert_eq!(done.result.is_ok(), token % 2 == 0, "{token}");
        }
        assert!(pollster::block_on(scope.pop()).is_none());
    }

    #[test]
    fn worker_count_scales_with_cores_and_stays_bounded() {
        assert_eq!(worker_count(1), 1);
        assert_eq!(worker_count(3), 1);
        assert_eq!(worker_count(6), 2);
        assert_eq!(worker_count(12), 4);
        assert_eq!(worker_count(18), 6);
        assert_eq!(worker_count(64), 6);
    }
}
