//! Split the triangles of many meshes into chunks that lie apart in space. A city exported in slices of eighty
//! thousand triangles leaves a hundred acceleration structures on top of each other, and a ray has to enter all of
//! them: on an Adreno 740 the same street traced four times as fast as thirty chunks.
//!
//! The page adds its meshes, sorts once, takes the chunks one at a time (positions for a BLAS, and for each of its
//! triangles the mesh and triangle it came from) and drops the rest.
use std::cell::RefCell;

/// A triangle's origin: the number of its mesh above, its own number below.
pub const TRIANGLE_BITS: u32 = 20;
const MAX_TRIANGLES: usize = 1 << TRIANGLE_BITS;
const MAX_MESHES: u32 = 1 << (32 - TRIANGLE_BITS);

#[derive(Default)]
pub struct Chunks {
    corners: Vec<[f32; 9]>,
    origins: Vec<u32>,
    meshes: u32,
    order: Vec<u32>,
    ends: Vec<usize>,
}

pub enum Indices<'a> {
    None,
    U16(&'a [u16]),
    U32(&'a [u32]),
}

impl Chunks {
    /// False, and nothing added, for a mesh whose origins do not fit or whose indices point outside.
    pub fn add(&mut self, positions: &[f32], indices: Indices) -> bool {
        let vertices = positions.len() / 3;
        let count = match indices {
            Indices::None => vertices,
            Indices::U16(i) => i.len(),
            Indices::U32(i) => i.len(),
        };
        if count == 0 || count % 3 != 0 || count / 3 > MAX_TRIANGLES || self.meshes == MAX_MESHES {
            return false;
        }
        let start = self.corners.len();
        self.corners.reserve(count / 3);
        let mut push = |t: [usize; 3]| {
            let mut c = [0f32; 9];
            for (k, v) in t.into_iter().enumerate() {
                let Some(p) = positions.get(v * 3..v * 3 + 3) else { return false };
                c[k * 3..k * 3 + 3].copy_from_slice(p);
            }
            self.corners.push(c);
            true
        };
        let whole = match indices {
            Indices::None => (0..count / 3).all(|t| push([3 * t, 3 * t + 1, 3 * t + 2])),
            Indices::U16(i) => i.chunks_exact(3).all(|t| push([t[0] as usize, t[1] as usize, t[2] as usize])),
            Indices::U32(i) => i.chunks_exact(3).all(|t| push([t[0] as usize, t[1] as usize, t[2] as usize])),
        };
        if !whole {
            self.corners.truncate(start);
            return false;
        }
        self.origins.extend((0..count as u32 / 3).map(|t| self.meshes << TRIANGLE_BITS | t));
        self.meshes += 1;
        true
    }

    /// The number of chunks, none with more than `limit` triangles.
    pub fn sort(&mut self, limit: usize) -> usize {
        let n = self.corners.len();
        self.order = (0..n as u32).collect();
        if n == 0 {
            self.ends.clear();
            return 0;
        }
        let parts = n.div_ceil(limit.max(1));
        divide(&self.corners, &mut self.order, parts, 3);
        self.ends = ends(n, parts);
        parts
    }

    pub fn len(&self, chunk: usize) -> usize {
        self.range(chunk).len()
    }

    fn range(&self, chunk: usize) -> std::ops::Range<usize> {
        let end = self.ends.get(chunk).copied().unwrap_or(0);
        let start = if chunk == 0 { 0 } else { self.ends.get(chunk - 1).copied().unwrap_or(end) };
        start.min(end)..end
    }

    pub fn take(&self, chunk: usize, positions: &mut [[f32; 9]], origins: &mut [u32]) -> bool {
        let range = self.range(chunk);
        if range.is_empty() || positions.len() < range.len() || origins.len() < range.len() {
            return false;
        }
        for (i, &t) in self.order[range].iter().enumerate() {
            positions[i] = self.corners[t as usize];
            origins[i] = self.origins[t as usize];
        }
        true
    }
}

/// How many triangles the first half of the parts gets.
fn half(n: usize, parts: usize) -> usize {
    (n as u64 * (parts / 2) as u64 / parts as u64) as usize
}

fn ends(n: usize, parts: usize) -> Vec<usize> {
    fn walk(start: usize, n: usize, parts: usize, out: &mut Vec<usize>) {
        if parts == 1 {
            return out.push(start + n);
        }
        let left = half(n, parts);
        walk(start, left, parts / 2, out);
        walk(start + left, n - left, parts - parts / 2, out);
    }
    let mut out = Vec::with_capacity(parts);
    walk(0, n, parts, &mut out);
    out
}

/// Halve along the longest side of the triangles' centres until every part is one chunk.
fn divide(corners: &[[f32; 9]], ids: &mut [u32], parts: usize, threads: u32) {
    if parts <= 1 || ids.len() < 2 {
        return;
    }
    let centre = |t: u32, a: usize| {
        let c = &corners[t as usize];
        c[a].min(c[a + 3]).min(c[a + 6]) + c[a].max(c[a + 3]).max(c[a + 6])
    };
    let (mut lo, mut hi) = ([f32::INFINITY; 3], [f32::NEG_INFINITY; 3]);
    for &t in ids.iter() {
        for a in 0..3 {
            let v = centre(t, a);
            lo[a] = lo[a].min(v);
            hi[a] = hi[a].max(v);
        }
    }
    let axis = (0..3).max_by(|&a, &b| (hi[a] - lo[a]).total_cmp(&(hi[b] - lo[b]))).unwrap();
    let at = half(ids.len(), parts);
    if at > 0 {
        let mut keyed: Vec<(f32, u32)> = ids.iter().map(|&t| (centre(t, axis), t)).collect();
        // The number settles ties, so the same meshes always make the same chunks.
        keyed.select_nth_unstable_by(at, |a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        for (id, (_, t)) in ids.iter_mut().zip(keyed) {
            *id = t;
        }
    }
    let (left, right) = ids.split_at_mut(at);
    let (a, b) = (parts / 2, parts - parts / 2);
    if threads > 0 {
        std::thread::scope(|s| {
            s.spawn(|| divide(corners, left, a, threads - 1));
            divide(corners, right, b, threads - 1);
        });
    } else {
        divide(corners, left, a, 0);
        divide(corners, right, b, 0);
    }
}

thread_local! {
    static CURRENT: RefCell<Chunks> = RefCell::default();
}

pub fn with<R>(f: impl FnOnce(&mut Chunks) -> R) -> R {
    CURRENT.with(|c| f(&mut c.borrow_mut()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A row of triangles along x, from `first`, in an order that jumps about.
    fn row(first: usize, n: usize) -> Vec<f32> {
        (0..n)
            .flat_map(|i| {
                let x = (first + i * 7 % n) as f32;
                [x, 0., 0., x + 0.5, 0., 0., x, 0.5, 0.]
            })
            .collect()
    }

    #[test]
    fn chunks_hold_every_triangle_once_and_do_not_overlap() {
        let (a, b) = (row(0, 100), row(50, 100));
        let mut c = Chunks::default();
        assert!(c.add(&a, Indices::None));
        let every: Vec<u32> = (0..300).rev().collect();
        assert!(c.add(&b, Indices::U32(&every)));
        let n = c.sort(30);
        assert_eq!(n, 7);
        let mut seen = std::collections::HashSet::new();
        let mut boxes = Vec::new();
        for i in 0..n {
            let len = c.len(i);
            assert!(len > 0 && len <= 30, "{len}");
            let (mut p, mut o) = (vec![[0f32; 9]; len], vec![0u32; len]);
            assert!(c.take(i, &mut p, &mut o));
            assert!(!c.take(i, &mut p[..len - 1], &mut o));
            let (mut lo, mut hi) = (f32::MAX, f32::MIN);
            for (t, &id) in p.iter().zip(&o) {
                assert!(seen.insert(id));
                let (mesh, tri) = ((id >> TRIANGLE_BITS) as usize, (id & 0xfffff) as usize);
                let source: Vec<f32> = if mesh == 0 {
                    a[tri * 9..tri * 9 + 9].to_vec()
                } else {
                    (0..3).flat_map(|k| { let v = every[tri * 3 + k] as usize; b[v * 3..v * 3 + 3].to_vec() }).collect()
                };
                assert_eq!(t.as_slice(), source.as_slice());
                lo = lo.min(t[0]);
                hi = hi.max(t[0]);
            }
            boxes.push((lo, hi));
        }
        assert_eq!(seen.len(), 200);
        boxes.sort_by(|a, b| a.0.total_cmp(&b.0));
        assert!(boxes.windows(2).all(|w| w[0].1 <= w[1].0));
    }

    #[test]
    fn a_mesh_that_cannot_be_numbered_is_left_out_whole() {
        let mut c = Chunks::default();
        assert!(!c.add(&row(0, 2), Indices::U16(&[0, 1, 9])));
        assert!(!c.add(&row(0, 2), Indices::U16(&[0, 1])));
        assert!(!c.add(&[], Indices::None));
        assert_eq!(c.sort(10), 0);
        assert!(!c.take(0, &mut [], &mut []));
        assert!(c.add(&row(0, 1), Indices::None));
        assert_eq!((c.sort(10), c.len(0)), (1, 1));
    }
}
