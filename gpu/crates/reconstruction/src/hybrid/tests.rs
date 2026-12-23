use super::*;

// Exercise the packing pipelines and the exact reset bit a provider sees,
// without loading a native SDK or requiring a physical GPU.
struct Probe(std::vec::IntoIter<bool>);

impl UpscaleProvider for Probe {
    fn prepare(&mut self, _: &Context, size: ReconstructionSize) -> Result<crate::Prepared> {
        Ok(crate::Prepared::ready(size))
    }

    fn resize_input(&mut self, _: ReconstructionSize) -> bool {
        true
    }

    fn encode(
        &mut self,
        frame: ReconstructionFrame<'_>,
        _: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>> {
        assert_eq!(self.0.next(), Some(frame.reset));
        Ok(None)
    }
}

impl JointProvider for Probe {
    fn prepare(&mut self, _: &Context, size: ReconstructionSize) -> Result<crate::Prepared> {
        Ok(crate::Prepared::ready(size))
    }

    fn encode(
        &mut self,
        frame: ReconstructionFrame<'_>,
        _: JointGuides<'_>,
        encoder: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>> {
        UpscaleProvider::encode(self, frame, encoder)
    }
}

#[test]
fn rebinding_inputs_preserves_display_history() {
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
    let g = pollster::block_on(Context::request(
        instance,
        adapter,
        Default::default(),
        wgpu::Features::empty(),
        None,
    ))
    .unwrap();
    let make_texture = |side, format, usage| {
        g.device.create_texture(&wgpu::TextureDescriptor {
            label: None,
            size: wgpu::Extent3d {
                width: side,
                height: side,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
            texture_binding_view_dimension: None,
        })
    };
    let texture = |side, format| {
        let mut usage = Usage::TEXTURE_BINDING;
        if side == 32 {
            usage |= Usage::STORAGE_BINDING | Usage::COPY_DST;
        }
        make_texture(side, format, usage)
    };
    let movement = |rows: u64| {
        g.device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: rows * 64,
            usage: wgpu::BufferUsages::STORAGE,
            mapped_at_creation: false,
        })
    };
    let inputs = |side, output| Inputs {
        color: texture(side, Rgba16Float),
        depth: texture(side, Depth32Float),
        velocity: Some(texture(side, Rgba16Float)),
        normal_id: texture(side, Rgba16Float),
        movement: Some(movement(32)),
        specular: None,
        reflection_surface: None,
        material_albedo: None,
        output,
    };
    let size = ReconstructionSize {
        input: [16; 2],
        output: [32; 2],
        dynamic: false,
    };
    for (joint, start_with_albedo) in [(false, false), (true, false), (true, true)] {
        let mut resets = vec![true]; // First frame.
        resets.extend([false; 6]); // Movement, color, hits, surface add/replace/remove.
        resets.extend([false; 4]); // Material add/replace/remove/restore.
        resets.extend([true; 3]); // Camera cut, projection and output.
        if !joint {
            resets.push(false); // Compatible input resize.
        }
        let probe = Box::new(Probe(resets.into_iter()));
        let mut view = View::new(&g, size, "probe").unwrap();
        view.provider = if joint {
            Provider::Joint(probe)
        } else {
            Provider::Upscale("probe", probe)
        };
        let draw = |view: &mut View, t: &Inputs, z, reset| {
            let mut camera = Camera {
                projection: [0.; 16],
                view: [0.; 16],
                jitter: [0.; 2],
                exposure: 1.,
                reset,
            };
            camera.projection[10] = -1.;
            camera.projection[11] = -1.;
            camera.projection[14] = z;
            let mut encoder = g.device.create_command_encoder(&Default::default());
            view.encode(&g, t.clone(), camera, &mut encoder).unwrap();
            g.queue.submit([encoder.finish()]);
        };
        let mut t = inputs(16, texture(32, Rgba16Float));
        t.material_albedo = start_with_albedo.then(|| texture(16, Rg32Uint));
        draw(&mut view, &t, -0.1, false);
        let passes = &view.signals.as_ref().unwrap().guides;
        assert_eq!(passes.is_some(), joint);
        if let Some(passes) = passes {
            assert_eq!(passes.material.is_some(), start_with_albedo);
            assert_eq!(passes.plain.is_some(), !start_with_albedo);
        }
        let packed = view.signals.as_ref().unwrap().base.signals[0].clone();
        let group = view.bindings.as_ref().unwrap().base.clone();
        t.movement.take().unwrap().destroy();
        t.movement = Some(movement(64));
        draw(&mut view, &t, -0.1, false);
        assert_eq!(view.bindings.as_ref().unwrap().base != group, joint);
        t.color = texture(16, Rgba16Float);
        draw(&mut view, &t, -0.1, false);
        assert_ne!(view.bindings.as_ref().unwrap().base, group);
        t.specular = Some(texture(16, Rgba16Float));
        draw(&mut view, &t, -0.1, false);
        for invalid in [texture(8, Rgba16Float), texture(16, Rgba8Unorm)] {
            t.reflection_surface = Some(invalid);
            assert!(t.check(size, true).is_err());
        }
        for surface in [
            Some(texture(16, Rgba16Float)),
            Some(texture(16, Rgba16Float)),
            None,
        ] {
            let before = view.bindings.as_ref().unwrap();
            let group = before.base.clone();
            let guides = before.guides.clone();
            t.reflection_surface = surface;
            draw(&mut view, &t, -0.1, false);
            let after = view.bindings.as_ref().unwrap();
            assert_eq!(after.guides != guides, joint);
            if !joint {
                assert_eq!(after.base, group);
            }
        }
        for invalid in [
            texture(8, Rg32Uint),
            texture(16, Rgba16Float),
            make_texture(16, Rg32Uint, Usage::COPY_DST),
        ] {
            t.material_albedo = Some(invalid);
            assert!(t.check(size, true).is_err());
        }
        for albedo in [
            Some(texture(16, Rg32Uint)),
            Some(texture(16, Rg32Uint)),
            None,
            Some(texture(16, Rg32Uint)),
        ] {
            let before = view.bindings.as_ref().unwrap();
            let group = before.base.clone();
            let guides = before.guides.clone();
            t.material_albedo = albedo;
            draw(&mut view, &t, -0.1, false);
            let after = view.bindings.as_ref().unwrap();
            assert_eq!(after.guides != guides, joint);
            if !joint {
                assert_eq!(after.base, group);
            }
        }
        if let Some(passes) = &view.signals.as_ref().unwrap().guides {
            let plain = passes.plain.as_ref().unwrap();
            let material = passes.material.as_ref().unwrap();
            assert_eq!(plain.signals, material.signals);
            assert_ne!(plain.pipeline, material.pipeline);
        }
        assert_eq!(view.signals.as_ref().unwrap().base.signals[0], packed);
        draw(&mut view, &t, -0.1, true);
        draw(&mut view, &t, -0.2, false);
        t.output = texture(32, Rgba16Float);
        draw(&mut view, &t, -0.2, false);
        let smaller = ReconstructionSize {
            input: [12; 2],
            ..size
        };
        assert_eq!(view.resize_input(smaller, "probe"), !joint);
        if !joint {
            t = inputs(12, t.output);
            draw(&mut view, &t, -0.2, false);
            assert_ne!(view.signals.as_ref().unwrap().base.signals[0], packed);
        }
    }
}

// A provider that hands its input on. The picture must keep its radiance,
// whatever the unit, and a small change of exposure must keep the history.
struct Passthrough(std::sync::mpsc::Sender<(f32, bool)>);

impl JointProvider for Passthrough {
    fn prepare(&mut self, _: &Context, size: ReconstructionSize) -> Result<crate::Prepared> {
        Ok(crate::Prepared::ready(size))
    }

    fn encode(
        &mut self,
        frame: ReconstructionFrame<'_>,
        _: JointGuides<'_>,
        encoder: &mut CommandEncoder,
    ) -> Result<Option<CommandBuffer>> {
        self.0.send((frame.radiance_unit, frame.reset)).unwrap();
        let module = frame
            .gpu
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: None,
                source: wgpu::ShaderSource::Wgsl(
                    "@group(0) @binding(0) var source: texture_2d<f32>;
                     @group(0) @binding(1) var to: texture_storage_2d<rgba16float,write>;
                     @compute @workgroup_size(16,16) fn main(@builtin(global_invocation_id) id: vec3u) {
                       textureStore(to,id.xy,textureLoad(source,id.xy,0));
                     }"
                    .into(),
                ),
            });
        let pipeline = frame
            .gpu
            .device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: None,
                layout: None,
                module: &module,
                entry_point: None,
                compilation_options: Default::default(),
                cache: None,
            });
        let group = frame
            .gpu
            .device
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &pipeline.get_bind_group_layout(0),
                entries: &[tex(0, frame.color), tex(1, frame.output)],
            });
        let mut pass = encoder.begin_compute_pass(&Default::default());
        pass.set_pipeline(&pipeline);
        pass.set_bind_group(0, &group, &[]);
        pass.dispatch_workgroups(1, 1, 1);
        drop(pass);
        Ok(None)
    }

    fn white_units(&self) -> f32 {
        8.0
    }
}

#[test]
fn radiance_survives_the_unit_of_a_provider() {
    let (instance, adapter) = match pollster::block_on(threert_gpu::select_adapter(
        wgpu::InstanceDescriptor::new_without_display_handle(),
        Default::default(),
        false,
    )) {
        Ok(found) => found,
        Err(_) => return, // No device on this machine.
    };
    let g = pollster::block_on(Context::request(
        instance,
        adapter,
        Default::default(),
        wgpu::Features::empty(),
        None,
    ))
    .unwrap();
    let texture = |format: wgpu::TextureFormat, usage| {
        g.device.create_texture(&wgpu::TextureDescriptor {
            label: None,
            size: wgpu::Extent3d {
                width: 16,
                height: 16,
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
    };
    let target = Usage::RENDER_ATTACHMENT;
    let t = Inputs {
        color: texture(Rgba16Float, target),
        depth: texture(Depth32Float, target),
        velocity: Some(texture(Rgba16Float, target)),
        normal_id: texture(Rgba16Float, target),
        movement: Some(g.device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: 64,
            usage: wgpu::BufferUsages::STORAGE,
            mapped_at_creation: false,
        })),
        specular: None,
        reflection_surface: None,
        material_albedo: None,
        output: texture(
            Rgba16Float,
            Usage::STORAGE_BINDING | Usage::COPY_DST | Usage::COPY_SRC,
        ),
    };
    let size = ReconstructionSize {
        input: [16; 2],
        output: [16; 2],
        dynamic: false,
    };
    let (send, seen) = std::sync::mpsc::channel();
    let mut view = View::new(&g, size, "probe").unwrap();
    view.provider = Provider::Joint(Box::new(Passthrough(send)));
    for (exposure, unit, reset) in [(2.0, 4.0, true), (1.5, 4.0, false), (0.5, 16.0, true)] {
        let mut encoder = g.device.create_command_encoder(&Default::default());
        let paint = |view: &TextureView, depth: &TextureView, encoder: &mut CommandEncoder| {
            encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: None,
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: 3.0,
                            g: 40.0,
                            b: 0.25,
                            a: 1.0,
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                // In front of the sky, which is not for the denoiser.
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: depth,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.5),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        };
        paint(&super::view(&t.color), &super::view(&t.depth), &mut encoder);
        let mut camera = Camera {
            projection: [0.; 16],
            view: [0.; 16],
            jitter: [0.; 2],
            exposure,
            reset: false,
        };
        camera.projection[10] = -1.;
        camera.projection[11] = -1.;
        camera.projection[14] = -0.1;
        assert!(
            view.encode(&g, t.clone(), camera, &mut encoder)
                .unwrap()
                .is_none()
        );
        assert!(view.signals.is_some(), "{:?}", view.status());
        assert_eq!(seen.recv().unwrap(), (unit, reset));
        view.finish(&mut encoder);
        let read = g.device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: 256 * 16,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        encoder.copy_texture_to_buffer(
            t.output.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &read,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(256),
                    rows_per_image: None,
                },
            },
            t.output.size(),
        );
        g.queue.submit([encoder.finish()]);
        read.slice(..)
            .map_async(wgpu::MapMode::Read, |r| r.unwrap());
        g.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        let bytes = read.slice(..).get_mapped_range().unwrap();
        // 3, 40 and 0.25 as half floats.
        let pixel: Vec<_> = bytes[..6]
            .chunks(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect();
        assert_eq!(pixel, [0x4200, 0x5100, 0x3400]);
    }
}
