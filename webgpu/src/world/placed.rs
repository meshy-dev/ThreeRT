//! Batches of copies that move together: a wood in the wind, a crowd. The script gives their poses, and the GPU works out
//! what follows from these for the rays and for the view (`ray/placing.rs`). Here is told which batches those are, and
//! what the GPU has to know of them. Any other change of a batch takes the ordinary way, copy by copy.
use super::*;

/// A smaller batch, or one of which a smaller share moves, costs less copy by copy.
const LEAST: usize = 64;
const SHARE: usize = 8;
/// So many copies are looked at to know how many move.
const LOOKS: usize = 512;
/// A batch goes back to the ordinary way, which costs as much as moving it once more, when it has rested so long.
const RESTS: u8 = 30;
/// The inverse of a pose must fit into the numbers of a shader.
const VOLUMES: std::ops::Range<f64> = 1e-30..1e30;

/// Rows of an affine transform.
type Rows = [f32; 12];

/// Where the object of a batch stands, and what is to be added to that for the last frame.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Parent {
    now: Rows,
    back: Rows,
}

/// A copy in its batch, now and in the last frame.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Copy {
    now: Rows,
    before: Rows,
    slot: u32,
    batch: u32,
    index: u32,
    unused: u32,
}

const _: () = assert!(size_of::<Parent>() == 96 && size_of::<Copy>() == 112);

/// The batches of this frame.
#[derive(Default)]
pub struct Placed {
    ids: Vec<PrimitiveId>,
    /// Their first copies.
    firsts: Vec<usize>,
    parents: Vec<Parent>,
    copies: Vec<Copy>,
}

fn bytes<T>(all: &[T]) -> &[u8] {
    // Sound: only for the two structs above, which are `repr(C)` and without padding.
    unsafe { std::slice::from_raw_parts(all.as_ptr().cast(), size_of_val(all)) }
}

impl Placed {
    pub(super) fn clear(&mut self) {
        self.ids.clear();
        self.firsts.clear();
        self.parents.clear();
        self.copies.clear();
    }

    /// Takes back the batch that was added last, if it is this one.
    pub(super) fn withdraw(&mut self, id: PrimitiveId) {
        if self.ids.last() == Some(&id) {
            self.ids.pop();
            self.parents.pop();
            self.copies.truncate(self.firsts.pop().unwrap());
        }
    }

    pub fn copies(&self) -> usize {
        self.copies.len()
    }

    /// Which of the batches it is.
    pub fn batch(&self, id: PrimitiveId) -> Option<usize> {
        self.ids.iter().position(|&other| other == id)
    }

    pub fn batches(&self) -> usize {
        self.ids.len()
    }

    /// Adds the places where the copies of a batch are and were to those near which the light of earlier frames counts for
    /// little: `MotionRegions` in packages/three/src/hybrid/view/motion.ts, for all of them at once. Those that rest do not
    /// count. `ball` is around the shape. False: there is no room for all.
    pub fn regions(&self, batch: usize, ball: [f64; 4], regions: &mut Vec<Ball>, most: usize) -> bool {
        let Parent { now: parent, back } = self.parents[batch];
        let copies = &self.copies[self.firsts[batch]..self.firsts.get(batch + 1).copied().unwrap_or(self.copies.len())];
        let turned = back != [0.; 12];
        let copies = || copies.iter().filter(move |copy| turned || copy.now != copy.before);
        let last: Rows = std::array::from_fn(|i| parent[i] + back[i]);
        let stretch = |m: &Rows| (0..3).map(|c| [m[c], m[c + 4], m[c + 8]].iter().map(|v| f64::from(v * v)).sum::<f64>()).fold(0., f64::max);
        let (wide, was_wide) = (stretch(&parent).sqrt(), stretch(&last).sqrt());
        // The surfaces around something that moves are part of it.
        let radius = ball[3] * 1.5;

        // Most of the time a region has them all already.
        let (mut low, mut high, mut largest) = ([f64::MAX; 3], [f64::MIN; 3], 0f64);
        for copy in copies() {
            for m in [&copy.now, &copy.before] {
                for (k, v) in [m[3], m[7], m[11]].into_iter().enumerate() {
                    low[k] = low[k].min(v.into());
                    high[k] = high[k].max(v.into());
                }
                largest = largest.max(stretch(m));
            }
        }
        if low[0] > high[0] {
            return true;
        }
        let middle: [f64; 3] = std::array::from_fn(|k| (low[k] + high[k]) / 2.);
        let reach = distance(low, high) / 2. + largest.sqrt() * (radius + (ball[0] * ball[0] + ball[1] * ball[1] + ball[2] * ball[2]).sqrt());
        let all = [Ball { center: at(&parent, middle), radius: reach * wide }, Ball { center: at(&last, middle), radius: reach * was_wide }];
        if regions.iter().any(|r| all.iter().all(|b| distance(r.center, b.center) + b.radius <= r.radius)) {
            return true;
        }

        let shape = [ball[0], ball[1], ball[2]];
        let mut fits = true;
        for copy in copies() {
            let mut old = Ball { center: at(&last, at(&copy.before, shape)), radius: radius * was_wide * stretch(&copy.before).sqrt() };
            let new = Ball { center: at(&parent, at(&copy.now, shape)), radius: radius * wide * stretch(&copy.now).sqrt() };
            if distance(old.center, new.center) <= old.radius + new.radius {
                old.unite(new);
                fits &= include(regions, old, most);
            } else {
                fits &= include(regions, old, most);
                fits &= include(regions, new, most);
            }
        }
        fits
    }

    pub fn parent_bytes(&self) -> &[u8] {
        bytes(&self.parents)
    }

    pub fn copy_bytes(&self) -> &[u8] {
        bytes(&self.copies)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Ball {
    pub center: [f64; 3],
    pub radius: f64,
}

fn distance(a: [f64; 3], b: [f64; 3]) -> f64 {
    let [x, y, z] = std::array::from_fn(|k| a[k] - b[k]);
    (x * x + y * y + z * z).sqrt()
}

fn at(m: &Rows, p: [f64; 3]) -> [f64; 3] {
    std::array::from_fn(|r| {
        let [x, y, z, w] = std::array::from_fn(|c| f64::from(m[4 * r + c]));
        x * p[0] + y * p[1] + z * p[2] + w
    })
}

impl Ball {
    /// The smallest around both.
    fn unite(&mut self, other: Self) {
        let apart = distance(self.center, other.center);
        if apart + other.radius <= self.radius {
            return;
        }
        if apart + self.radius <= other.radius {
            *self = other;
            return;
        }
        let radius = (apart + self.radius + other.radius) / 2.;
        let share = (radius - self.radius) / apart;
        self.center = std::array::from_fn(|k| self.center[k] + (other.center[k] - self.center[k]) * share);
        self.radius = radius;
    }
}

fn include(regions: &mut Vec<Ball>, ball: Ball, most: usize) -> bool {
    if !(ball.radius > 0. && ball.radius.is_finite() && ball.center.iter().all(|v| v.is_finite())) {
        return false;
    }
    if let Some(near) = regions.iter_mut().find(|r| distance(r.center, ball.center) < r.radius.max(ball.radius)) {
        near.unite(ball);
    } else if regions.len() < most {
        regions.push(ball);
    } else {
        return false;
    }
    true
}

/// How a batch stands with the GPU.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Stay {
    /// The records of its copies are out of date, and so are their poses in the ray scene as the host knows it.
    pub away: bool,
    /// The ray scene knows that a shader places it.
    handed: bool,
    /// Frames in which hardly any of it moved.
    rested: u8,
}

fn volume(m: [f64; 9]) -> f64 {
    m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6])
}

/// The rows of a copy's own matrix, unless it is more than affine.
#[inline]
fn rows(m: &[u32; 16]) -> Option<Rows> {
    if m[3] | m[7] | m[11] != 0 || m[15] != 1f32.to_bits() {
        return None;
    }
    Some([0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14].map(|i| f32::from_bits(m[i])))
}

impl RetainedWorld {
    pub fn placed(&self) -> &Placed {
        &self.placed
    }

    /// The geometry and the slots of a batch that the GPU places in this frame, and whether that is new.
    #[cfg(feature = "ray-query")]
    pub(crate) fn placed_batch(&self, id: PrimitiveId) -> Option<(&MeshRecord, &[u32], bool)> {
        let idx = self.prims.resolve(id)?;
        self.placed.batch(id)?;
        Some((self.mesh(self.prims.mesh[idx])?, &self.prims.ray_slots[idx], !self.prims.shadow[idx].stay.handed))
    }

    /// The ray scene has accepted it.
    pub fn hand_over(&mut self, id: PrimitiveId) {
        if let Some(idx) = self.prims.resolve(id) {
            self.prims.shadow[idx].stay.handed = true;
        }
    }

    /// Takes the poses of a batch over for the GPU, if it is one for it. Its slots have been bound, and it was brought up
    /// to date in the last frame.
    pub(super) fn place(&mut self, idx: usize, id: PrimitiveId, parent: &[f64; 16], local: &[u32], colors: Option<&[u32]>) -> bool {
        let shadow = &mut self.prims.shadow[idx];
        let slots = &self.prims.ray_slots[idx];
        let count = slots.len();
        let same_colors = match colors {
            Some(now) => shadow.color_bits == now[..count * 3],
            None => shadow.color_bits.is_empty(),
        };
        if count < LEAST || !shadow.has_world || shadow.local_bits.len() != count * 16 || !same_colors {
            return false;
        }
        let (local, _) = local[..count * 16].as_chunks::<16>();
        let (last, _) = shadow.local_bits.as_chunks_mut::<16>();
        let before = self.prims.world_matrix[idx];
        let step = count.div_ceil(LOOKS);
        let looks = (0..count).step_by(step);
        let many = before != *parent || {
            let moved = looks.clone().filter(|&i| local[i] != last[i]).count();
            moved * SHARE >= looks.len()
        };
        if many {
            shadow.stay.rested = 0;
        } else if shadow.stay.away && shadow.stay.rested < RESTS {
            shadow.stay.rested += 1;
        } else {
            return false;
        }

        let size = volume([0, 4, 8, 1, 5, 9, 2, 6, 10].map(|i| parent[i]));
        let affine = [3, 7, 11, 15].map(|i| parent[i]) == [0., 0., 0., 1.];
        if !affine || !parent.iter().all(|v| (*v as f32).is_finite()) || !VOLUMES.contains(&size.abs()) {
            return false;
        }
        let placed = &mut self.placed;
        let (first, batch) = (placed.copies.len(), placed.ids.len() as u32);
        placed.copies.reserve(count);
        for (i, ((now, was), &slot)) in local.iter().zip(&*last).zip(slots).enumerate() {
            let live = slot != u32::MAX;
            let pose = rows(now).filter(|m| {
                now == was || {
                    // Whether a ray can meet a copy decides if it has a slot, and that is not for the GPU to change.
                    let inside = volume([m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]].map(f64::from));
                    m.iter().all(|v| v.is_finite()) && if live { VOLUMES.contains(&(inside * size).abs()) } else { inside == 0. }
                }
            });
            let (Some(now), Some(before)) = (pose, rows(was)) else {
                placed.copies.truncate(first);
                return false;
            };
            if live {
                placed.copies.push(Copy { now, before, slot, batch, index: i as u32, unused: 0 });
            }
        }
        if placed.copies.len() == first {
            return false;
        }
        placed.ids.push(id);
        placed.firsts.push(first);
        let back = std::array::from_fn(|i| before[i] - parent[i]);
        placed.parents.push(Parent {
            now: col_major_to_row_major_3x4(&parent.map(|v| v as f32)),
            back: col_major_to_row_major_3x4(&back.map(|v: f64| v as f32)),
        });

        last.copy_from_slice(local);
        shadow.stay.away = true;
        shadow.ray_epoch = 0;
        shadow.ray_moves.clear();
        self.prims.world_matrix[idx] = *parent;
        if before != *parent {
            let depth_center = self.meshes.get(self.prims.mesh[idx].0).map_or([0.; 3], |m| m.depth_center);
            self.prims.world_sphere[idx] = transform_sphere_f64(parent, self.prims.local_cull_sphere[idx]);
            self.prims.depth_point[idx] = transform_point_f64(parent, depth_center);
        }
        true
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const COUNT: usize = 100;
    pub(crate) const ABSENT: usize = 7;

    /// A batch whose slots are bound, and two frames of it: `poses` has the matrices of a frame.
    pub(crate) struct Wood {
        pub world: RetainedWorld,
        pub id: PrimitiveId,
        pub entries: Vec<u32>,
    }

    pub(crate) fn poses(time: f32, far: f32) -> Vec<u32> {
        let mut all = Vec::new();
        for i in 0..COUNT {
            let (turn, size) = (time * 0.01 + i as f32, 0.5 + i as f32 * 0.02);
            let (s, c) = turn.sin_cos();
            let size = if i == ABSENT { 0. } else { size };
            let m = [c * size, 0., -s * size, 0., 0.02 * time, size, 0., 0., s * size, 0., c * size, 0., far + i as f32, time * 0.001, -far, 1.];
            all.extend(m.map(f32::to_bits));
        }
        all
    }

    impl Wood {
        pub fn new(parent: &[f64; 16], first: &[u32]) -> Self {
            let mut world = RetainedWorld::new();
            let mesh = world.insert_mesh(super::super::tests::unit_mesh()).unwrap();
            let material = world.insert_material(super::super::tests::std_material()).unwrap();
            let id = world.insert_primitive(PrimitiveDesc {
                object_id: 1, flags: PrimFlags::VISIBLE, layers: 1, rt_mask: 7, mesh, material, group_order: 0., render_order: 0.,
                instance_count: COUNT as u32, local_cull_sphere: None,
            }).unwrap();
            let mut wood = Self { world, id, entries: vec![0; COUNT * WORLD_SYNC_STRIDE] };
            assert_eq!(wood.frame(SYNC_FORCE_ALL, parent, first, None), COUNT as u32);
            wood.world.commit_ray_frame();
            assert!(wood.world.bind_ray_slots(id, (0..COUNT as u32).map(|i| if i == ABSENT as u32 { u32::MAX } else { 2 * i }).collect()));
            wood
        }

        pub fn frame(&mut self, flags: u32, parent: &[f64; 16], local: &[u32], colors: Option<&[u32]>) -> u32 {
            self.world.begin_frame();
            self.world.sync_primitive_transforms_packed(self.id, flags, parent, Some(local), colors, &mut self.entries).unwrap()
        }

        pub fn records(&self) -> &[GpuInstance] {
            &self.world.instances.records[self.world.prims.instance_offset[self.world.prims.resolve(self.id).unwrap()] as usize..][..COUNT]
        }
    }

    const ORDINARY: u32 = SYNC_RAY_BATCH;
    const PLACE: u32 = SYNC_RAY_BATCH | SYNC_PLACE;
    const PLACED: u32 = RAY_BATCH_READY | RAY_BATCH_MOVED | RAY_BATCH_PLACED;

    #[test]
    fn a_batch_goes_to_the_gpu_while_most_of_it_moves_and_comes_back_whole() {
        let here = IDENTITY_4X4.map(f64::from);
        let mut wood = Wood::new(&here, &poses(0., 5.));
        let mut plain = Wood::new(&here, &poses(0., 5.));
        let mut both = |wood: &mut Wood, local: &[u32], colors: Option<&[u32]>| {
            let got = wood.frame(PLACE, &here, local, colors);
            plain.frame(ORDINARY, &here, local, colors);
            wood.world.commit_ray_frame();
            plain.world.commit_ray_frame();
            (got, plain.records().to_vec(), plain.entries.clone())
        };
        let (got, ..) = both(&mut wood, &poses(1., 5.), None);
        assert_eq!(got, PLACED);
        assert_eq!((wood.world.placed().batches(), wood.world.placed().copies()), (1, COUNT - 1));
        assert!(wood.world.placed_batch(wood.id).unwrap().2 && wood.world.ray_batch(wood.id).is_none());
        wood.world.hand_over(wood.id);
        // It is not given back in the first frame in which it stands still.
        for _ in 0..RESTS {
            assert_eq!(both(&mut wood, &poses(1., 5.), None).0, PLACED);
            assert!(!wood.world.placed_batch(wood.id).unwrap().2);
        }
        let (got, records, _) = both(&mut wood, &poses(1., 5.), None);
        assert_eq!(got, RAY_BATCH_READY | RAY_BATCH_MOVED | COUNT as u32 - 1);
        assert_eq!(wood.records(), records);
        assert_eq!(wood.world.placed().batches(), 0);
        // One of them alone is no reason.
        let mut local = poses(1., 5.);
        local[12] = 9f32.to_bits();
        assert_eq!(both(&mut wood, &local, None).0, RAY_BATCH_READY | RAY_BATCH_MOVED | 1);

        // From the GPU straight into a frame that it cannot do. What each copy did since the last frame is known.
        for last in [Some(ABSENT), None] {
            assert_eq!(both(&mut wood, &poses(2., 5.), None).0, PLACED);
            let mut local = poses(3., 5.);
            let blue = vec![1f32.to_bits(); COUNT * 3];
            if let Some(last) = last {
                local[last * 16 + 5] = 1f32.to_bits();
                local[last * 16] = 1f32.to_bits();
                local[last * 16 + 10] = 1f32.to_bits();
            }
            let colors = last.is_none().then_some(&blue[..]);
            let (got, records, entries) = both(&mut wood, &local, colors);
            assert_eq!(got & RAY_BATCH_PLACED, 0);
            assert_eq!(wood.records(), records);
            assert_eq!(wood.entries, entries);
            if last.is_some() {
                both(&mut wood, &poses(1., 5.), None);
            }
        }
    }

    #[test]
    fn regions_cover_what_moves_and_stay_few() {
        let here = IDENTITY_4X4.map(f64::from);
        let mut wood = Wood::new(&here, &poses(0., 5.));
        assert_eq!(wood.frame(PLACE, &here, &poses(1., 5.), None), PLACED);
        let ball = [0., 0.5, 0., 1.];
        let mut regions = Vec::new();
        assert!(wood.world.placed().regions(0, ball, &mut regions, 16));
        for (i, r) in wood.records().iter().enumerate().filter(|&(i, _)| i != ABSENT) {
            let center = [f64::from(r.world_3x4[3]), 0.5, -5.];
            assert!(regions.iter().any(|b| distance(b.center, center) <= b.radius), "copy {i} in {regions:?}");
        }
        assert!(regions.len() < 16);
        // Something that has them all is left as it is.
        let all = vec![Ball { center: [50., 0., 0.], radius: 500. }];
        let mut known = all.clone();
        assert!(wood.world.placed().regions(0, ball, &mut known, 16));
        assert_eq!(known, all);
        // While it rests, nothing of it moves.
        wood.world.commit_ray_frame();
        assert_eq!(wood.frame(PLACE, &here, &poses(1., 5.), None), PLACED);
        assert!(wood.world.placed().regions(0, ball, &mut known, 16) && known == all);
        let mut none = Vec::new();
        assert!(wood.world.placed().regions(0, ball, &mut none, 16) && none.is_empty());
        wood.world.commit_ray_frame();
        assert_eq!(wood.frame(PLACE, &here, &poses(2., 5.), None), PLACED);
        assert!(!wood.world.placed().regions(0, [0., 0., 0., 0.01], &mut Vec::new(), 2));
    }
}
