//! Runs `placing.wgsl` over the copies of `world::placed`, on the way to the ray scene and to the rows of the view.
use crate::world::placed::Placed;
use wgpu::BufferUsages as U;

/// No row.
pub(crate) const NONE: u32 = u32::MAX;

pub(crate) struct Placing {
    place: wgpu::ComputePipeline,
    follow: wgpu::ComputePipeline,
    parents: wgpu::Buffer,
    copies: wgpu::Buffer,
    rows: wgpu::Buffer,
    /// The copies of the last build, whose poses are in the buffers.
    count: usize,
}

fn storage(device: &wgpu::Device, size: usize) -> wgpu::Buffer {
    let size = (size.max(1024) as u64).next_power_of_two();
    device.create_buffer(&wgpu::BufferDescriptor { label: Some("placing"), size, usage: U::STORAGE | U::COPY_DST, mapped_at_creation: false })
}

/// What records the work of a frame.
pub(crate) struct Recorder<'a> {
    pub device: &'a wgpu::Device,
    pub writes: &'a mut crate::Writes,
    pub encoder: &'a mut wgpu::CommandEncoder,
}

impl Recorder<'_> {
    fn write(&mut self, buffer: &mut wgpu::Buffer, bytes: &[u8]) {
        if buffer.size() < bytes.len() as u64 {
            *buffer = storage(self.device, bytes.len());
        }
        self.writes.copy_into(self.device, self.encoder, buffer, bytes);
    }
}

impl Placing {
    pub fn new(device: &wgpu::Device) -> Self {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("placing"),
            source: wgpu::ShaderSource::Wgsl(include_str!("placing.wgsl").into()),
        });
        let pipeline = |entry| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(entry),
                layout: None,
                module: &module,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                cache: None,
            })
        };
        Self {
            place: pipeline("place"),
            follow: pipeline("follow"),
            parents: storage(device, 0),
            copies: storage(device, 0),
            rows: storage(device, 0),
            count: 0,
        }
    }

    fn dispatch(&self, to: Recorder<'_>, pipeline: &wgpu::ComputePipeline, rest: &[wgpu::BindGroupEntry<'_>]) {
        let size = wgpu::BufferSize::new((self.count * size_of::<crate::world::placed::Copy>()) as u64);
        let copies = wgpu::BindingResource::Buffer(wgpu::BufferBinding { buffer: &self.copies, offset: 0, size });
        let mut entries = vec![
            wgpu::BindGroupEntry { binding: 0, resource: self.parents.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 1, resource: copies },
        ];
        entries.extend_from_slice(rest);
        let group = to.device.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("placing"), layout: &pipeline.get_bind_group_layout(0), entries: &entries });
        let mut pass = to.encoder.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("placing"), timestamp_writes: None });
        pass.set_pipeline(pipeline);
        pass.set_bind_group(0, &group, &[]);
        pass.dispatch_workgroups(self.count.div_ceil(64) as u32, 1, 1);
    }

    /// Puts the copies into `instances`, before a ray scene is built from them.
    pub fn place(&mut self, mut to: Recorder<'_>, placed: &Placed, instances: &wgpu::Buffer) {
        self.count = placed.copies();
        to.write(&mut self.parents, placed.parent_bytes());
        to.write(&mut self.copies, placed.copy_bytes());
        self.dispatch(to, &self.place, &[wgpu::BindGroupEntry { binding: 2, resource: instances.as_entire_binding() }]);
    }

    /// Writes how far the copies of the last build came. `rows` has the first row of each batch in `movement`.
    pub fn follow(&mut self, mut to: Recorder<'_>, rows: &[u32], movement: &wgpu::Buffer) {
        let bytes: Vec<u8> = rows.iter().flat_map(|r| r.to_ne_bytes()).collect();
        to.write(&mut self.rows, &bytes);
        self.dispatch(to, &self.follow, &[
            wgpu::BindGroupEntry { binding: 3, resource: self.rows.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 4, resource: movement.as_entire_binding() },
        ]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::world::placed::tests::{ABSENT, COUNT, Wood, poses};
    use crate::world::{IDENTITY_4X4, SYNC_PLACE, SYNC_RAY_BATCH};

    /// The poses and the motion that the shader writes against those of the ordinary way, which are worked out in f64.
    #[test]
    #[ignore = "needs a GPU"]
    fn the_shader_agrees_with_the_host() {
        let gpu = crate::init(&Default::default()).unwrap();
        let (device, queue) = (&gpu.device, &gpu.queue);
        let mut placing = Placing::new(device);
        for (far, turn) in [(5f32, 0f64), (5., 0.02), (4000., 0.), (4000., 0.0001)] {
            let parent = |t: f64| {
                let mut m = IDENTITY_4X4.map(f64::from);
                let (s, c) = (t * turn).sin_cos();
                (m[0], m[2], m[8], m[10]) = (2. * c, -2. * s, 2. * s, 2. * c);
                m[12] = 30.;
                m
            };
            let [mut host, mut wood] = [0; 2].map(|_| Wood::new(&parent(0.), &poses(0., far)));
            host.frame(SYNC_RAY_BATCH, &parent(1.), &poses(1., far), None);
            wood.frame(SYNC_RAY_BATCH | SYNC_PLACE, &parent(1.), &poses(1., far), None);
            assert_eq!(wood.world.placed().copies(), COUNT - 1);

            let make = |size, usage| device.create_buffer(&wgpu::BufferDescriptor { label: None, size, usage, mapped_at_creation: false });
            let size = 2 * COUNT as u64 * 64;
            let instances = make(size, U::STORAGE | U::COPY_SRC);
            let movement = make(size, U::STORAGE | U::COPY_SRC);
            let read = make(2 * size, U::MAP_READ | U::COPY_DST);
            let mut writes = crate::Writes::default();
            let mut encoder = device.create_command_encoder(&Default::default());
            let first = 3;
            placing.place(Recorder { device, writes: &mut writes, encoder: &mut encoder }, wood.world.placed(), &instances);
            placing.follow(Recorder { device, writes: &mut writes, encoder: &mut encoder }, &[first], &movement);
            encoder.copy_buffer_to_buffer(&instances, 0, &read, 0, size);
            encoder.copy_buffer_to_buffer(&movement, 0, &read, size, size);
            writes.finish_belt();
            queue.submit([encoder.finish()]);
            read.slice(..).map_async(wgpu::MapMode::Read, |r| r.unwrap());
            device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
            let data: Vec<f32> = read.slice(..).get_mapped_range().unwrap().chunks_exact(4).map(|b| f32::from_ne_bytes(b.try_into().unwrap())).collect();
            let row = |at: usize| <[f32; 12]>::try_from(&data[at * 16..at * 16 + 12]).unwrap();
            let mut worst = [0f32; 2];
            for (i, known) in host.records().iter().enumerate() {
                let (pose, motion) = (row(2 * i), row(2 * COUNT + first as usize + i));
                if i == ABSENT {
                    assert_eq!((pose, motion), ([0.; 12], [0.; 12]));
                    continue;
                }
                let at = [pose[3], pose[7], pose[11]];
                for r in 0..3 {
                    for c in 0..4 { worst[0] = worst[0].max((pose[4 * r + c] - known.world_3x4[4 * r + c]).abs()); }
                    let before = |m: &[f32; 12]| (0..3).map(|c| f64::from(m[4 * r + c]) * f64::from(at[c])).sum::<f64>() + f64::from(m[4 * r + 3]);
                    worst[1] = worst[1].max((before(&motion) - before(&known.motion_3x4)).abs() as f32);
                }
            }
            eprintln!("{far} m from the origin, turning by {turn}: poses differ by {} m, where they were by {} m", worst[0], worst[1]);
            // Seven digits.
            assert!(worst[0] <= 3e-7 * far.max(30.) * 2. && worst[1] <= 3e-7 * far.max(30.) * 2., "{worst:?}");
        }
    }
}
