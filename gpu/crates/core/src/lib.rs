//! The GPU shared by a host's drawing, UI, compute and ray queries.
//! The host owns presentation, error scopes, device-loss recovery and submission.
//! Optional consumers record commands on the host's encoder.

pub mod pipeline_cache;

use pipeline_cache::{Making, Pace, PipelineCache};
use std::path::Path;
use wgpu::{Adapter, Device, Features, Instance, Queue};

pub const RAY_QUERY: Features = Features::EXPERIMENTAL_RAY_QUERY;

/// Number of valid timestamp bits in the selected Vulkan queue family.
/// Zero disables queue profiling on unsupported devices.
pub fn vulkan_timestamp_bits(device: &Device) -> u32 {
    #[cfg(any(windows, target_os = "linux", target_os = "android"))]
    {
        // SAFETY: wgpu owns the physical device and instance for the duration
        // of this read-only query. No raw handle escapes this scope.
        unsafe {
            device
                .as_hal::<wgpu::hal::api::Vulkan>()
                .and_then(|device| {
                    let instance = device.shared_instance().raw_instance();
                    let queues = instance
                        .get_physical_device_queue_family_properties(device.raw_physical_device());
                    Some(
                        queues
                            .get(device.queue_family_index() as usize)?
                            .timestamp_valid_bits,
                    )
                })
        }
        .unwrap_or(0)
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
    {
        let _ = device;
        0
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Capabilities {
    pub ray_query: bool,
    pub timestamps: bool,
    pub subgroups: bool,
    pub max_instances: u32,
    pub max_primitives: u32,
}

impl Capabilities {
    fn enabled(features: Features, limits: &wgpu::Limits) -> Self {
        Self {
            ray_query: features.contains(RAY_QUERY),
            timestamps: features.contains(Features::TIMESTAMP_QUERY),
            subgroups: features.contains(Features::SUBGROUP),
            max_instances: limits.max_tlas_instance_count,
            max_primitives: limits.max_blas_primitive_count,
        }
    }
}

pub fn rays_allowed() -> bool {
    !cfg!(target_arch = "wasm32") && !std::env::var_os("THREERT_HWRT").is_some_and(|v| v == "0")
}

#[derive(Debug)]
pub enum AdapterError {
    Request(wgpu::RequestAdapterError),
    NoMatch {
        requested: String,
        available: Vec<String>,
    },
}

impl std::fmt::Display for AdapterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Request(err) => write!(f, "{err}"),
            Self::NoMatch {
                requested,
                available,
            } => write!(
                f,
                "WGPU_ADAPTER_NAME={requested:?} matched no device. Available adapters: {}",
                available.join(", ")
            ),
        }
    }
}

impl std::error::Error for AdapterError {}

#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
fn name_rank(name: &str, query: &str, supports_requested_rays: bool) -> Option<(bool, bool)> {
    let name = name.to_lowercase();
    name.contains(query)
        .then_some((name == query, supports_requested_rays))
}

/// Window and reconstruction instances must agree on Vulkan presentation.
/// Keep the platform default unless the caller selects a wgpu swapchain via
/// WGPU_VULKAN_SWAPCHAIN_KIND. This does not change the rendering backend.
pub fn instance_descriptor() -> wgpu::InstanceDescriptor {
    let desc = wgpu::InstanceDescriptor::new_without_display_handle();
    #[cfg(windows)]
    let desc = {
        let mut desc = desc;
        desc.backend_options.vulkan.swapchain_kind =
            desc.backend_options.vulkan.swapchain_kind.with_env();
        desc
    };
    desc
}

/// Select once, before creating a surface or any device-local resource.
/// Some Windows drivers expose queries on Vulkan only. Never override a
/// restricted backend set, or change the adapter for a raster-only caller.
/// A desktop WGPU_ADAPTER_NAME selection takes precedence over automatic
/// switching. Prefer the exact device name, then a ray-capable backend.
pub async fn select_adapter(
    desc: wgpu::InstanceDescriptor,
    preference: wgpu::PowerPreference,
    prefer_rays: bool,
) -> Result<(Instance, Adapter), AdapterError> {
    let backends = desc.backends;
    let instance = Instance::new(desc);
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    if let Some(requested) = std::env::var("WGPU_ADAPTER_NAME")
        .ok()
        .filter(|s| !s.trim().is_empty() && backends != wgpu::Backends::NOOP)
    {
        let query = requested.trim().to_lowercase();
        let prefer_rays = prefer_rays && rays_allowed();
        let adapters = instance.enumerate_adapters(backends).await;
        let mut available = Vec::with_capacity(adapters.len());
        let mut best = None;
        for adapter in adapters {
            let info = adapter.get_info();
            available.push(format!("{} ({:?})", info.name, info.backend));
            let supports = prefer_rays && adapter.features().contains(RAY_QUERY);
            if let Some(rank) = name_rank(&info.name, &query, supports) {
                if best.as_ref().is_none_or(|(prior, _)| rank > *prior) {
                    best = Some((rank, adapter));
                }
            }
        }
        let (_, adapter) = best.ok_or(AdapterError::NoMatch {
            requested,
            available,
        })?;
        return Ok((instance, adapter));
    }
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: preference,
            ..Default::default()
        })
        .await
        .map_err(AdapterError::Request)?;
    #[cfg(not(target_arch = "wasm32"))]
    if prefer_rays
        && rays_allowed()
        && !adapter.features().contains(RAY_QUERY)
        && backends.contains(wgpu::Backends::VULKAN)
    {
        if let Some(capable) = instance
            .enumerate_adapters(wgpu::Backends::VULKAN)
            .await
            .into_iter()
            .filter(|a| a.features().contains(RAY_QUERY))
            .max_by_key(|a| {
                (a.get_info().device_type == wgpu::DeviceType::DiscreteGpu)
                    == (preference != wgpu::PowerPreference::LowPower)
            })
        {
            return Ok((instance, capable));
        }
    }
    #[cfg(target_arch = "wasm32")]
    let _ = (prefer_rays, backends);
    Ok((instance, adapter))
}

/// Both consumers use the same explicit opt-in. The native-only query
/// extension is never advertised as a browser WebGPU feature.
pub fn device_descriptor<'a>(
    label: &'a str,
    features: Features,
    limits: wgpu::Limits,
    memory: wgpu::MemoryHints,
) -> wgpu::DeviceDescriptor<'a> {
    wgpu::DeviceDescriptor {
        label: Some(label),
        required_features: features,
        required_limits: limits,
        memory_hints: memory,
        experimental_features: if features.contains(RAY_QUERY) {
            // SAFETY: the sole experimental feature requested here is ray
            // query. Native hosts validate geometry and use safe TLAS builds.
            unsafe { wgpu::ExperimentalFeatures::enabled() }
        } else {
            wgpu::ExperimentalFeatures::disabled()
        },
        ..Default::default()
    }
}

pub struct GpuContext {
    pub instance: Instance,
    pub adapter: Adapter,
    pub device: Device,
    pub queue: Queue,
    pub adapter_info: wgpu::AdapterInfo,
    pub capabilities: Capabilities,
    pipeline_cache: Option<PipelineCache>,
}

impl GpuContext {
    /// Request a host device. If an optional experimental extension fails,
    /// retain every required raster feature when retrying.
    pub async fn request(
        instance: Instance,
        adapter: Adapter,
        mut desc: wgpu::DeviceDescriptor<'_>,
        optional: Features,
        cache_dir: Option<&Path>,
    ) -> Result<Self, wgpu::RequestDeviceError> {
        let result = adapter.request_device(&desc).await;
        let (device, queue) = if result.is_err() && desc.required_features.intersects(optional) {
            eprintln!("[gpu] retrying device without optional features {optional:?}");
            desc.required_features.remove(optional);
            desc.experimental_features = wgpu::ExperimentalFeatures::disabled();
            adapter.request_device(&desc).await?
        } else {
            result?
        };
        Ok(Self::new(instance, adapter, device, queue, cache_dir))
    }

    /// Accept an externally created pair as well, e.g. a Vulkan device
    /// initialized by the DLSS SDK. Query the granted features after fallback.
    pub fn new(
        instance: Instance,
        adapter: Adapter,
        device: Device,
        queue: Queue,
        cache_dir: Option<&Path>,
    ) -> Self {
        let adapter_info = adapter.get_info();
        let capabilities = Capabilities::enabled(device.features(), &device.limits());
        let pipeline_cache = cache_dir.and_then(|dir| {
            if !device.features().contains(Features::PIPELINE_CACHE) {
                return None;
            }
            PipelineCache::open(&device, dir, &adapter_info)
        });
        Self {
            instance,
            adapter,
            device,
            queue,
            adapter_info,
            capabilities,
            pipeline_cache,
        }
    }

    pub fn cache(&self) -> Option<&wgpu::PipelineCache> {
        self.pipeline_cache
            .as_ref()
            .map(PipelineCache::for_pipeline)
    }

    /// The cache for a pipeline that takes a while, or that another thread makes. Keep it until the pipeline is made.
    pub fn making(&self) -> Option<Making> {
        self.pipeline_cache.as_ref().map(PipelineCache::making)
    }

    /// Saves the cache if it is time to (`PipelineCache::settle`). False: there is none.
    pub fn settle_pipeline_cache(&self, pace: &mut Pace) -> bool {
        self.pipeline_cache
            .as_ref()
            .map(|c| c.settle(pace))
            .is_some()
    }

    pub fn save_pipeline_cache(&self) {
        if let Some(c) = &self.pipeline_cache {
            c.save();
        }
    }

    pub fn timestamp_period_ns(&self) -> Option<f32> {
        self.capabilities
            .timestamps
            .then(|| self.queue.get_timestamp_period())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_adapter_does_not_jump_to_an_unrelated_ray_device() {
        assert_eq!(name_rank("Discrete GPU", "integrated", true), None);
        let exact = name_rank("Integrated", "integrated", false).unwrap();
        let partial = name_rank("Integrated Plus", "integrated", true).unwrap();
        assert!(exact > partial);
        assert!(name_rank("Integrated", "integrated", true).unwrap() > exact);
    }

    #[test]
    fn capabilities_follow_device_features_even_on_an_rt_adapter() {
        let limits = wgpu::Limits::default();
        let raster = Capabilities::enabled(Features::TIMESTAMP_QUERY, &limits);
        assert!(!raster.ray_query);
        assert!(raster.timestamps);
        let rays = Capabilities::enabled(RAY_QUERY, &limits);
        assert!(rays.ray_query && !rays.timestamps);
    }
}
