//! Runs `placing.wgsl` over the copies of `world::placed`, on the way to the ray scene and to the rows of the view.
use crate::world::{PrimitiveId, RetainedWorld};
use threert_rt_scene::InstanceLayout;
use wgpu::BufferUsages as U;

/// No row.
pub(crate) const NONE: u32 = u32::MAX;

pub(crate) struct Placing {
    place: wgpu::ComputePipeline,
    follow: wgpu::ComputePipeline,
    parents: wgpu::Buffer,
    copies: wgpu::Buffer,
    rows: wgpu::Buffer,
    /// Stands in for `movers`.
    none: wgpu::Buffer,
    /// The frame of the scene's world whose copies are in the buffers, and how many they are.
    epoch: u64,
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
    /// For a device that lets shaders place instances.
    pub fn new(device: &wgpu::Device) -> Self {
        Self::with(device, InstanceLayout::of(device).unwrap_or(InstanceLayout::ROWS))
    }

    fn with(device: &wgpu::Device, layout: InstanceLayout) -> Self {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("placing"),
            source: wgpu::ShaderSource::Wgsl(include_str!("placing.wgsl").into()),
        });
        let constants = [("stride", layout.stride.into()), ("columns", f64::from(u8::from(layout.columns)))];
        let pipeline = |entry| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(entry),
                layout: None,
                module: &module,
                entry_point: Some(entry),
                compilation_options: wgpu::PipelineCompilationOptions { constants: &constants, ..Default::default() },
                cache: None,
            })
        };
        Self {
            place: pipeline("place"),
            follow: pipeline("follow"),
            parents: storage(device, 0),
            copies: storage(device, 0),
            rows: storage(device, 0),
            none: storage(device, 0),
            epoch: 0,
            count: 0,
        }
    }

    /// Whichever pass is the first of a frame brings the copies along.
    fn load(&mut self, to: &mut Recorder<'_>, world: &RetainedWorld) -> bool {
        if self.epoch != world.epoch() {
            let placed = world.placed();
            (self.epoch, self.count) = (world.epoch(), placed.copies());
            to.write(&mut self.parents, placed.parent_bytes());
            to.write(&mut self.copies, placed.copy_bytes());
        }
        self.count > 0
    }

    fn dispatch(&self, to: &mut Recorder<'_>, pipeline: &wgpu::ComputePipeline, rest: &[wgpu::BindGroupEntry<'_>]) {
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
    pub fn place(&mut self, mut to: Recorder<'_>, world: &RetainedWorld, instances: &wgpu::Buffer) {
        if self.load(&mut to, world) {
            self.dispatch(&mut to, &self.place, &[wgpu::BindGroupEntry { binding: 2, resource: instances.as_entire_binding() }]);
        }
    }

    /// Writes how far the copies came. `pairs` has batches and their first rows in `movement`. A batch can have several,
    /// and those in `movers` are of its first ones.
    pub fn follow(&mut self, mut to: Recorder<'_>, world: &RetainedWorld, pairs: &[[u32; 2]], movement: &wgpu::Buffer, movers: Option<&wgpu::Buffer>) {
        if !self.load(&mut to, world) {
            return;
        }
        let mut rounds: Vec<Vec<u32>> = Vec::new();
        for &[id, row] in pairs {
            let Some(batch) = world.placed_batch(PrimitiveId(id)) else { continue };
            let free = rounds.iter().position(|rows| rows[batch] == NONE).unwrap_or_else(|| {
                rounds.push(vec![NONE; world.placed().batches()]);
                rounds.len() - 1
            });
            rounds[free][batch] = row;
        }
        for (round, rows) in rounds.iter().enumerate() {
            let bytes: Vec<u8> = rows.iter().flat_map(|r| r.to_ne_bytes()).collect();
            to.write(&mut self.rows, &bytes);
            let movers = movers.filter(|_| round == 0).unwrap_or(&self.none);
            self.dispatch(&mut to, &self.follow, &[
                wgpu::BindGroupEntry { binding: 3, resource: self.rows.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 4, resource: movement.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 5, resource: movers.as_entire_binding() },
            ]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::world::placed::tests::{ABSENT, COUNT, Wood, poses};
    use crate::world::{IDENTITY_4X4, SYNC_PLACE, SYNC_RAY_BATCH};

    /// All that `buffers` have, as numbers.
    fn read(gpu: &crate::Gpu, mut encoder: wgpu::CommandEncoder, writes: &mut crate::Writes, buffers: &[&wgpu::Buffer]) -> Vec<Vec<f32>> {
        let copies: Vec<_> = buffers.iter().map(|from| {
            let to = gpu.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: from.size(), usage: U::MAP_READ | U::COPY_DST, mapped_at_creation: false });
            encoder.copy_buffer_to_buffer(from, 0, &to, 0, from.size());
            to
        }).collect();
        writes.finish_belt();
        gpu.queue.submit([encoder.finish()]);
        for copy in &copies {
            copy.slice(..).map_async(wgpu::MapMode::Read, |r| r.unwrap());
        }
        gpu.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        copies.iter().map(|copy| copy.slice(..).get_mapped_range().unwrap().chunks_exact(4).map(|b| f32::from_ne_bytes(b.try_into().unwrap())).collect()).collect()
    }

    /// The poses and the motion that the shader writes against those of the ordinary way, which are worked out in f64.
    #[test]
    #[ignore = "needs a GPU"]
    fn the_shader_agrees_with_the_host() {
        let gpu = crate::init(&Default::default()).unwrap();
        let device = &gpu.device;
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
            wood.frame(SYNC_PLACE, &parent(1.), &poses(1., far), None);
            let mut placing = Placing::with(device, InstanceLayout::ROWS);
            assert_eq!(wood.world.placed().copies(), COUNT - 1);

            let make = |size, usage| device.create_buffer(&wgpu::BufferDescriptor { label: None, size, usage, mapped_at_creation: false });
            let size = 2 * COUNT as u64 * 64;
            let [instances, columns] = [0; 2].map(|_| make(size * 2, U::STORAGE | U::COPY_SRC));
            let movement = make(size * 2, U::STORAGE | U::COPY_SRC);
            let movers = make(2 * COUNT as u64 * 4, U::STORAGE | U::COPY_SRC);
            let mut writes = crate::Writes::default();
            let mut encoder = device.create_command_encoder(&Default::default());
            // Two materials of its have a row for each copy.
            let (first, again) = (3, 3 + COUNT as u32);
            placing.place(Recorder { device, writes: &mut writes, encoder: &mut encoder }, &wood.world, &instances);
            placing.follow(Recorder { device, writes: &mut writes, encoder: &mut encoder }, &wood.world, &[[wood.id.0, first], [wood.id.0, again]], &movement, Some(&movers));
            // The same for a device that has the poses in columns.
            Placing::with(device, InstanceLayout::COLUMNS).place(Recorder { device, writes: &mut writes, encoder: &mut encoder }, &wood.world, &columns);
            let data = read(&gpu, encoder, &mut writes, &[&instances, &movement, &movers, &columns]);
            let row = |of: usize, at: usize| <[f32; 12]>::try_from(&data[of][at * 16..at * 16 + 12]).unwrap();
            let mut worst = [0f32; 2];
            for (i, known) in host.records().iter().enumerate() {
                let motion = row(1, first as usize + i);
                assert_eq!(motion, row(1, again as usize + i).map(|v| v + 0.));
                if i == ABSENT {
                    assert_eq!(motion, [0.; 12]);
                    continue;
                }
                let slot = wood.slots[i] as usize;
                assert_eq!((data[2][slot], data[2][slot + 1]), ((first as usize + i + 1) as f32, 0.));
                let pose = row(0, slot);
                let other = &data[3][18 * slot..][..18];
                assert!((0..12).all(|k| other[k / 4 + k % 4 * 3] == pose[k]) && other[12..] == [0.; 6]);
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

    /// Copies of any size have a motion, those that come to rest lose theirs, and one that stays at rest keeps what it has.
    #[test]
    #[ignore = "needs a GPU"]
    fn what_was_written_stays_until_a_copy_moves_or_rests() {
        let gpu = crate::init(&Default::default()).unwrap();
        let device = &gpu.device;
        let make = |stride| device.create_buffer(&wgpu::BufferDescriptor {
            label: None, size: 2 * COUNT as u64 * stride, usage: U::STORAGE | U::COPY_SRC, mapped_at_creation: false,
        });
        let (instances, movement, movers) = (make(64), make(64), make(4));
        let here = IDENTITY_4X4.map(f64::from);
        let sized = |size: f32, x: f32| {
            let mut all = poses(0., 5.);
            for i in [0, 5, 10] { all[i] = size.to_bits(); }
            all[12] = x.to_bits();
            all[12 + 16] = x.to_bits();
            all
        };
        for size in [1e-16f32, 1., -1e16] {
            let (mut wood, mut placing) = (Wood::new(&here, &sized(size, 1.)), Placing::with(device, InstanceLayout::ROWS));
            let mut frame = |x: f32| {
                let n = wood.frame(SYNC_PLACE, &here, &sized(size, x), None) & 0xffff;
                let (mut writes, mut encoder) = (crate::Writes::default(), device.create_command_encoder(&Default::default()));
                placing.place(Recorder { device, writes: &mut writes, encoder: &mut encoder }, &wood.world, &instances);
                placing.follow(Recorder { device, writes: &mut writes, encoder: &mut encoder }, &wood.world, &[[wood.id.0, 0]], &movement, Some(&movers));
                let data = read(&gpu, encoder, &mut writes, &[&instances, &movement, &movers]);
                wood.commit(n as usize);
                data
            };
            let data = frame(3.);
            assert_eq!([data[0][3], data[0][64 / 4 * 2 + 3]], [3., 3.]);
            for row in [&data[1][..12], &data[1][16..28]] {
                let same = [1., 0., 0., -2., 0., 1., 0., 0., 0., 0., 1., 0.];
                assert!(row.iter().zip(same).all(|(a, b)| (a - b).abs() < 1e-5), "{size}: {row:?}");
            }
            assert_eq!(data[2][..4], [1., 0., 2., 0.]);
            for _ in 0..2 {
                let data = frame(3.);
                assert_eq!((data[0][3], &data[1][..12], &data[2][..4]), (3., &crate::world::IDENTITY_3X4[..], &[0.; 4][..]));
            }
        }
    }
}
