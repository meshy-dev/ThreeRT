//! Validate view negotiation, texture compatibility and fallback selection even
//! on build machines without a physical GPU or an installed vendor SDK.
#![cfg(feature = "hybrid")]

use threert_reconstruction::{
    Context, ReconstructionSize,
    hybrid::{Camera, Inputs, View},
};
use wgpu::{TextureFormat, TextureUsages as Usage};

fn gpu() -> Context {
    let desc = wgpu::InstanceDescriptor {
        backends: wgpu::Backends::NOOP,
        backend_options: wgpu::BackendOptions {
            noop: wgpu::NoopBackendOptions::enabled(),
            ..Default::default()
        },
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    };
    let (instance, adapter) =
        pollster::block_on(threert_gpu::select_adapter(desc, Default::default(), false)).unwrap();
    pollster::block_on(Context::request(
        instance,
        adapter,
        Default::default(),
        wgpu::Features::empty(),
        None,
    ))
    .unwrap()
}

const SIZE: ReconstructionSize = ReconstructionSize {
    input: [19, 11],
    output: [31, 17],
    dynamic: false,
};

fn texture(
    g: &Context,
    [width, height]: [u32; 2],
    format: TextureFormat,
    usage: Usage,
) -> wgpu::Texture {
    g.device.create_texture(&wgpu::TextureDescriptor {
        label: None,
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage: usage | Usage::TEXTURE_BINDING,
        view_formats: &[],
        texture_binding_view_dimension: None,
    })
}

fn frame(g: &Context, size: ReconstructionSize) -> Inputs {
    use TextureFormat::*;
    Inputs {
        color: texture(g, size.input, Rgba16Float, Usage::empty()),
        output: texture(
            g,
            size.output,
            Rgba16Float,
            Usage::STORAGE_BINDING | Usage::COPY_DST,
        ),
        depth: texture(g, size.input, Depth32Float, Usage::empty()),
        velocity: None,
        normal_id: texture(g, size.input, Rgba16Float, Usage::empty()),
        movement: None,
        specular: None,
        reflection_surface: None,
        material_albedo: None,
    }
}

fn camera() -> Camera {
    Camera {
        view: [0.; 16],
        projection: [0.; 16],
        jitter: [0.; 2],
        reset: false,
        exposure: 1.,
    }
}

#[test]
fn unsupported_provider_returns_to_the_temporal_resolve_across_texture_replacements() {
    let g = gpu();
    let mut view = View::new(&g, SIZE, "unavailable").unwrap();
    assert!(view.matches(SIZE, "unavailable"));
    assert!(!view.matches(SIZE, "fsr"));
    assert_eq!(view.input_size(), SIZE.input);
    assert_eq!(view.status().0, "temporal");
    assert_eq!(view.version(), None);
    assert!(!view.resize_input(SIZE, "unavailable"));
    assert!(view.status().1.unwrap().contains("unavailable"));
    let first = frame(&g, SIZE);
    for inputs in [first.clone(), first, frame(&g, SIZE)] {
        let mut encoder = g.device.create_command_encoder(&Default::default());
        assert!(
            view.encode(&g, inputs, camera(), &mut encoder)
                .unwrap()
                .is_none()
        );
        g.queue.submit([encoder.finish()]);
    }
    g.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
}

#[test]
fn validates_extents_formats_usage_and_distinct_output_before_recording() {
    let g = gpu();
    for input in [[0, 1], [32, 11], [19, 18]] {
        assert!(View::new(&g, ReconstructionSize { input, ..SIZE }, "fsr").is_err());
    }
    let max = g.device.limits().max_texture_dimension_2d;
    assert!(
        View::new(
            &g,
            ReconstructionSize {
                output: [max + 1, max],
                ..SIZE
            },
            "fsr"
        )
        .is_err()
    );
    let size = ReconstructionSize {
        output: SIZE.input,
        ..SIZE
    };
    let mut view = View::new(&g, size, "fsr").unwrap();
    assert_eq!(view.status().0, "temporal");
    assert!(view.status().1.is_some());
    assert_eq!(view.version(), None);
    assert!(!view.matches(SIZE, "fsr"));
    let mut encoder = g.device.create_command_encoder(&Default::default());
    let mut f = frame(&g, size);
    f.color = f.output.clone();
    assert!(view.encode(&g, f, camera(), &mut encoder).is_err());
    let mut f = frame(&g, size);
    f.output = texture(&g, size.output, TextureFormat::Rgba16Float, Usage::COPY_DST);
    assert!(view.encode(&g, f, camera(), &mut encoder).is_err());
    let mut f = frame(&g, size);
    f.color = texture(&g, size.input, TextureFormat::Rgba8Unorm, Usage::empty());
    assert!(view.encode(&g, f, camera(), &mut encoder).is_err());
    assert!(
        view.encode(&g, frame(&g, SIZE), camera(), &mut encoder)
            .is_err()
    );
}
