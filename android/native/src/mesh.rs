//! Native broad phase for Three.js CPU picking. For dense, double-sided meshes
//! with simple vertex normals, one query can also resolve all r187 hit data.
//! Other queries return ordered face candidates for Three.js to intersect.
mod geometry;
mod probes;
use jsc::{Ctx, TypedArrayType as Kind, Value};
use std::{cell::RefCell, collections::HashMap, time::Instant};
use webgpu::js_number;

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_SOURCE: usize = 24 * 1024 * 1024;
const MAX_FACES: usize = 750_000;
const MAX_TREES: usize = 256;
const LEAF: usize = 8;
const DENSE_BURST: u8 = 15;
const MAX_DENSE_BURST: u8 = 63;
const MAX_SCRATCH: usize = 1024 * 1024;
const FACE_BASE: u64 = 1 << 20;
const _: () = assert!(MAX_FACES < FACE_BASE as usize);

#[derive(Clone, Copy)]
struct Bounds {
    lo: [f32; 3],
    hi: [f32; 3],
}
impl Bounds {
    const EMPTY: Self = Self {
        lo: [f32::INFINITY; 3],
        hi: [f32::NEG_INFINITY; 3],
    };
    fn extend(&mut self, other: Self) {
        for i in 0..3 {
            self.lo[i] = self.lo[i].min(other.lo[i]);
            self.hi[i] = self.hi[i].max(other.hi[i]);
        }
    }
    fn intersects(self, ray: &Ray) -> bool {
        let mut start = 0.0_f64;
        let mut end = ray.max_t;
        for i in 0..3 {
            // Expand each slab conservatively for rays on shared edges and
            // corners. Extra candidates are harmless. Missing a hit is not.
            let lo = self.lo[i] as f64;
            let hi = self.hi[i] as f64;
            let pad = 32.0 * f64::EPSILON * (1.0 + lo.abs().max(hi.abs()).max(ray.origin[i].abs()));
            let a = lo - ray.origin[i] - pad;
            let b = hi - ray.origin[i] + pad;
            let inv = ray.inv[i];
            if inv.is_infinite() {
                if a > 0.0 || b < 0.0 {
                    return false;
                }
            } else {
                start = start.max((a * inv).min(b * inv));
                end = end.min((a * inv).max(b * inv));
                if start > end {
                    return false;
                }
            }
        }
        true
    }
}

struct Ray {
    origin: [f64; 3],
    direction: [f64; 3],
    inv: [f64; 3],
    permutation: [usize; 3],
    shear: [f64; 2],
    max_t: f64,
}

#[derive(Clone, Copy)]
struct Projected {
    x: f64,
    y: f64,
    z: f64,
    scale: f64,
}
impl Ray {
    fn new(origin: [f64; 3], dir: [f64; 3]) -> Option<Self> {
        Self::with_max_t(origin, dir, f64::INFINITY)
    }

    fn with_max_t(origin: [f64; 3], dir: [f64; 3], max_t: f64) -> Option<Self> {
        if !origin.iter().chain(&dir).all(|n| n.is_finite())
            || dir == [0.; 3]
            || max_t.is_nan()
            || max_t < 0.0
        {
            return None;
        }
        let inv = dir.map(f64::recip);
        if (0..3).any(|i| dir[i] != 0.0 && !inv[i].is_finite()) {
            return None;
        }
        // Project along the dominant axis as in Three's watertight ray test.
        // The signed edge test is two-sided, so winding order is irrelevant.
        let [x, y, z] = dir.map(f64::abs);
        let permutation = if x >= y && x >= z {
            [1, 2, 0]
        } else if y >= z {
            [2, 0, 1]
        } else {
            [0, 1, 2]
        };
        let [x, y, z] = permutation;
        Some(Self {
            origin,
            direction: dir,
            inv,
            permutation,
            shear: [dir[x] / dir[z], dir[y] / dir[z]],
            max_t,
        })
    }

    #[inline]
    fn project(&self, p: [f64; 3]) -> Projected {
        let [x, y, z] = self.permutation;
        let [sx, sy] = self.shear;
        let dx = p[x] - self.origin[x];
        let dy = p[y] - self.origin[y];
        let dz = p[z] - self.origin[z];
        Projected {
            x: dx - sx * dz,
            y: dy - sy * dz,
            z: dz,
            scale: dx.abs().max(dy.abs()).max(dz.abs()),
        }
    }

    #[inline]
    fn may_hit(&self, vertices: [[f64; 3]; 3]) -> bool {
        self.may_hit_projected(vertices.map(|v| self.project(v)))
    }

    /// Reject only clear misses and points strictly behind the ray. Leave
    /// winding, near-parallel triangles, edges and clipping to Three.js.
    #[inline]
    fn may_hit_projected(&self, [a, b, c]: [Projected; 3]) -> bool {
        let edge = |p: Projected, q: Projected| p.x * q.y - p.y * q.x;
        let (u, v, w) = (edge(b, c), edge(c, a), edge(a, b));
        // Both shear factors are bounded by 1. Scale the tolerance by the
        // unprojected coordinates to account for cancellation in the shear.
        let scale = a.scale.max(b.scale).max(c.scale);
        let pad = 128.0 * f64::EPSILON * scale * scale;
        // Even when most boxes overlap, the projected triangle usually misses.
        let outside = ((u > pad) | (v > pad) | (w > pad)) & ((u < -pad) | (v < -pad) | (w < -pad));
        if outside {
            return false;
        }
        // A triangle's box can span the origin even when its intersection
        // is behind it. Compare the signed numerator of the hit distance
        // with the determinant, avoiding division. Allow error in all three
        // edge weights and both summation orders (BackSide reverses ABC).
        let det = u + v + w;
        let depth = u * a.z + v * b.z + w * c.z;
        let inv = self.inv[self.permutation[2]];
        let forward = if inv < 0.0 { -depth } else { depth };
        let det_pad = 4.0 * pad;
        let depth_pad = det_pad * scale;
        let behind = ((det > det_pad) & (forward < -depth_pad)) | ((det < -det_pad) & (forward > depth_pad));
        !(behind & ((inv * depth).abs() >= f64::MIN_POSITIVE))
    }
}
struct Face {
    bounds: Bounds,
    id: u32,
}
struct Node {
    bounds: Bounds,
    // Leaf face offset, or maximum source face ID for an internal
    // node (count == 0). Probe traversal uses it to replay the last ray.
    start: u32,
    count: u32,
    next: u32,
}
struct Morph {
    raw: Box<[u8]>,
    weight: f64,
    relative: bool,
}
impl Morph {
    // A vertex with one linear morph target is monotone along each
    // coordinate. The two endpoint positions enclose all intermediate
    // poses, so the BVH can be reused as the weight changes. Preserve
    // ordinary single-pose behavior for extrapolation.
    fn interval(weight: f64) -> (f64, f64) {
        if (0.0..=1.0).contains(&weight) {
            (0., 1.)
        } else {
            (weight, weight)
        }
    }

    fn input(c: Ctx, args: &[Value]) -> Option<(Value, f64, bool)> {
        let [attribute, weight, relative] = args else {
            return None;
        };
        let weight = js_number(c, *weight);
        if !weight.is_finite() || attribute.typed_kind(c) != Kind::Float32 {
            return None;
        }
        Some((*attribute, weight, jsc::to_int32(js_number(c, *relative)) != 0))
    }
}
struct Geometry {
    positions: Box<[u8]>,
    kind: Kind,
    stride: usize,
    offset: usize,
    normalized: bool,
    morph: Option<Morph>,
    index: Box<[u8]>,
    step: usize,
}
impl Geometry {
    fn vertex_id(&self, i: usize) -> Option<usize> {
        Some(match self.step {
            0 => i,
            2 => u16::from_ne_bytes(self.index[i * 2..i * 2 + 2].try_into().ok()?) as usize,
            4 => u32::from_ne_bytes(self.index[i * 4..i * 4 + 4].try_into().ok()?) as usize,
            _ => return None,
        })
    }

    fn components(v: &[u8], kind: Kind, normalized: bool) -> Option<[f64; 3]> {
        Some(match kind {
            Kind::Float32 => {
                let v = v.get(..12)?;
                std::array::from_fn(|i| f32::from_ne_bytes(v[i * 4..i * 4 + 4].try_into().unwrap()) as f64)
            }
            Kind::Int16 | Kind::Uint16 => {
                let v = v.get(..6)?;
                std::array::from_fn(|i| {
                    let bytes = v[i * 2..i * 2 + 2].try_into().unwrap();
                    let (raw, scale) = if kind == Kind::Int16 {
                        (i16::from_ne_bytes(bytes) as f64, 32767.)
                    } else {
                        (u16::from_ne_bytes(bytes) as f64, 65535.)
                    };
                    // Match Three's normalization in double precision, including
                    // the -32768 endpoint of a normalized signed attribute.
                    if normalized { (raw / scale).max(-1.) } else { raw }
                })
            }
            _ => return None,
        })
    }

    fn vertex(&self, i: usize, weight: f64) -> Option<[f64; 3]> {
        let id = self.vertex_id(i)?;
        let start = id.checked_mul(self.stride)?.checked_add(self.offset)?;
        let mut point = Self::components(self.positions.get(start..)?, self.kind, self.normalized)?;
        if let Some(morph) = &self.morph {
            let start = id.checked_mul(12)?;
            let attr = morph.raw.get(start..start + 12)?;
            for (i, coord) in point.iter_mut().enumerate() {
                let target = f32::from_ne_bytes(attr[i * 4..i * 4 + 4].try_into().unwrap()) as f64;
                let delta = if morph.relative { target } else { target - *coord };
                *coord += delta * weight;
            }
        }
        point
            .into_iter()
            .all(|x| x.abs() <= f32::MAX as f64)
            .then_some(point)
    }

    fn triangle(&self, face: usize) -> Option<[[f64; 3]; 3]> {
        self.triangle_at(face, self.morph.as_ref().map_or(0., |m| m.weight))
    }

    fn triangle_at(&self, face: usize, weight: f64) -> Option<[V3; 3]> {
        let i = 3 * face;
        Some([
            self.vertex(i, weight)?,
            self.vertex(i + 1, weight)?,
            self.vertex(i + 2, weight)?,
        ])
    }

    fn face_count(&self) -> Option<usize> {
        if self.positions.len() % self.stride != 0 {
            return None;
        }
        let n = if self.step == 0 {
            self.positions.len() / self.stride
        } else {
            self.index.len() / self.step
        };
        (n % 3 == 0 && (1..=MAX_FACES).contains(&(n / 3))).then_some(n / 3)
    }

    fn from_js(c: Ctx, positions: Value, index: Value, layout: &[Value]) -> Option<Self> {
        let kind = positions.typed_kind(c);
        let width = match kind {
            Kind::Float32 => 4,
            Kind::Int16 | Kind::Uint16 => 2,
            _ => return None,
        };
        let stride = layout.first().map_or(3, |v| v.to_u32(c)) as usize;
        let offset = layout.get(1).map_or(0, |v| v.to_u32(c)) as usize;
        let normalized = layout.get(2).is_some_and(|v| v.to_u32(c) != 0);
        if !(3..=256).contains(&stride) || offset > stride - 3 {
            return None;
        }
        let step = if index.is_nullish(c) {
            0
        } else {
            match index.typed_kind(c) {
                Kind::Uint16 => 2,
                Kind::Uint32 => 4,
                _ => return None,
            }
        };
        let p = positions.bytes(c)?;
        if p.len() > MAX_SOURCE {
            return None;
        }
        let positions = p.to_vec().into_boxed_slice();
        let index = if step == 0 {
            Box::default()
        } else {
            let indices = index.bytes(c)?;
            if indices.len() + positions.len() > MAX_SOURCE {
                return None;
            }
            indices.to_vec().into_boxed_slice()
        };
        let morph = if layout.len() > 3 {
            let (attribute, weight, relative) = Morph::input(c, &layout[3..])?;
            let raw = attribute.bytes(c)?;
            if raw.len() != positions.len() / (stride * width) * 12
                || raw.len() + positions.len() + index.len() > MAX_SOURCE
            {
                return None;
            }
            Some(Morph {
                raw: raw.into(),
                weight,
                relative,
            })
        } else {
            None
        };
        Some(Self {
            positions,
            kind,
            stride: stride * width,
            offset: offset * width,
            normalized,
            morph,
            index,
            step,
        })
    }
}

struct Tree {
    geo: Geometry,
    nodes: Vec<Node>,
    faces: Vec<Face>,
    cost: usize,
    dense_for: u8,
    next_burst: u8,
}
impl Tree {
    fn build(geo: Geometry, budget: usize) -> Option<Self> {
        let n = geo.face_count()?;
        // A balanced median split uses fewer than four nodes per leaf-size
        // group. Account for capacity, not just populated entries.
        let node_limit = 4 * n.div_ceil(LEAF);
        let cost = geo.index.len()
            + geo.positions.len()
            + geo.morph.as_ref().map_or(0, |m| m.raw.len())
            + n * size_of::<Face>()
            + node_limit * size_of::<Node>();
        if cost > budget {
            return None;
        }
        let mut faces = Vec::with_capacity(n);
        let (lo, hi) = geo.morph.as_ref().map_or((0., 0.), |m| Morph::interval(m.weight));
        for i in 0..n {
            let mut bounds = Bounds::EMPTY;
            let mut add = |p: V3| {
                let v = p.map(|c| c as f32);
                // Normalized integers can land between representable floats.
                // Round the enclosing slab outwards on both sides.
                bounds.extend(if geo.normalized || geo.morph.is_some() {
                    Bounds {
                        lo: v.map(f32::next_down),
                        hi: v.map(f32::next_up),
                    }
                } else {
                    Bounds { lo: v, hi: v }
                });
            };
            for p in geo.triangle_at(i, lo)? {
                add(p);
            }
            if hi != lo {
                for p in geo.triangle_at(i, hi)? {
                    add(p);
                }
            }
            faces.push(Face { bounds, id: i as u32 });
        }
        let mut nodes = Vec::with_capacity(node_limit);
        Self::split(&mut nodes, &mut faces, 0);
        Some(Self {
            geo,
            nodes,
            faces,
            cost,
            dense_for: 0,
            next_burst: DENSE_BURST,
        })
    }

    fn split(nodes: &mut Vec<Node>, faces: &mut [Face], base: usize) {
        let mut bounds = Bounds::EMPTY;
        let mut max_face = 0;
        for f in faces.iter() {
            max_face = max_face.max(f.id);
            bounds.extend(f.bounds);
        }
        let at = nodes.len();
        nodes.push(Node {
            bounds,
            start: base as u32,
            count: faces.len() as u32,
            next: 0,
        });
        if faces.len() > LEAF {
            let longest = (0..3)
                .max_by(|&a, &b| (bounds.hi[a] - bounds.lo[a]).total_cmp(&(bounds.hi[b] - bounds.lo[b])))
                .unwrap();
            let center = |f: &Face| f.bounds.lo[longest] + f.bounds.hi[longest];
            let mid = faces.len() / 2;
            faces.select_nth_unstable_by(mid, |a, b| center(a).total_cmp(&center(b)));
            let (left, right) = faces.split_at_mut(mid);
            nodes[at].count = 0;
            nodes[at].start = max_face;
            Self::split(nodes, left, base);
            Self::split(nodes, right, base + mid);
        }
        nodes[at].next = nodes.len() as u32;
    }

    /// Folded geometry can cause almost every node and leaf to overlap. In
    /// that case project each unique vertex once, using exactly the same
    /// signed edges, tolerance and final face bounds as the sparse traversal.
    /// Only immutable snapshots with the supported packed layout enter here.
    fn dense(&self, ray: &Ray, scratch: &mut Vec<Projected>) -> Vec<u32> {
        scratch.clear();
        let positions = self.geo.positions.as_chunks::<12>().0;
        scratch.reserve_exact(positions.len());
        for p in positions {
            let v =
                std::array::from_fn(|i| f32::from_ne_bytes(p[i * 4..i * 4 + 4].try_into().unwrap()) as f64);
            scratch.push(ray.project(v));
        }
        let faces = self.geo.index.as_chunks::<6>().0;
        let mut out = Vec::new();
        // Source order keeps neighboring triangles' projected vertices hot
        // and already produces the tie order expected by Raycaster.
        for (id, indices) in faces.iter().enumerate() {
            // Index bounds were checked during build, and each query first
            // verifies every byte of both arrays against the same snapshot.
            let vertices = std::array::from_fn(|i| {
                scratch[u16::from_ne_bytes([indices[2 * i], indices[2 * i + 1]]) as usize]
            });
            if ray.may_hit_projected(vertices) {
                // Only surviving triangles need their exact bounds. Rebuild
                // from the same float positions instead of a second BVH table.
                let mut bounds = Bounds::EMPTY;
                for chunk in indices.as_chunks::<2>().0 {
                    let p = positions[u16::from_ne_bytes(*chunk) as usize];
                    let v =
                        std::array::from_fn(|i| f32::from_ne_bytes(p[i * 4..i * 4 + 4].try_into().unwrap()));
                    bounds.extend(Bounds { lo: v, hi: v });
                }
                if bounds.intersects(ray) {
                    out.push(id as u32);
                }
            }
        }
        out
    }

    fn can_project_all(&self) -> bool {
        let geo = &self.geo;
        let vertices = geo.positions.len() / 12;
        geo.kind == Kind::Float32
            && geo.step == 2
            && geo.stride == 12
            && geo.offset == 0
            && !geo.normalized
            && geo.morph.is_none()
            && self.faces.len() >= 512
            && vertices <= self.faces.len()
            && vertices * size_of::<Projected>() <= MAX_SCRATCH
    }

    fn query(&mut self, ray: &Ray) -> Vec<u32> {
        let mut out = Vec::new();
        let mut pos = 0;
        let mut visited = 0;
        let mut tested = 0;
        while pos < self.nodes.len() {
            visited += 1;
            let node = &self.nodes[pos];
            if !node.bounds.intersects(ray) {
                pos = node.next as usize;
                continue;
            }
            if node.count != 0 {
                tested += node.count as usize;
                for f in &self.faces[node.start as usize..(node.start + node.count) as usize] {
                    if f.bounds.intersects(ray)
                        && self.geo.triangle(f.id as usize).is_none_or(|v| ray.may_hit(v))
                    {
                        out.push(f.id);
                    }
                }
            }
            pos += 1;
        }
        // A sparse probe over folded geometry can cost several full projections.
        // Back off only on repeated positive probes. A miss resets immediately.
        if visited * 4 > self.nodes.len() * 3 && tested * 2 > self.faces.len() && self.can_project_all() {
            self.dense_for = self.next_burst;
            self.next_burst = (self.next_burst * 2 + 1).min(MAX_DENSE_BURST);
        } else {
            self.dense_for = 0;
            self.next_burst = DENSE_BURST;
        }
        // Three uses face order to break ties after Raycaster sorts by distance.
        out.sort_unstable();
        out
    }
}

#[derive(Default)]
struct Store {
    trees: HashMap<u32, Tree>,
    scratch: Vec<Projected>,
    bytes: usize,
    next: u32,
    builds: u64,
    build_ns: u64,
    rays: u64,
    dense_rays: u64,
    triangles: u64,
    candidates: u64,
    query_ns: u64,
    resolved_rays: u64,
    resolved_faces: u64,
    resolve_ns: u64,
}
thread_local! {
    static STORE:RefCell<Store>=RefCell::new(Store::default());
}
fn reset() {
    #[cfg(test)]
    STORE.with_borrow(|s| {
        if s.builds > 0 {
            eprintln!(
                "Native mesh: {} trees in {:.2} ms, {} rays in {:.2} ms, {}/{} candidates",
                s.builds,
                s.build_ns as f64 / 1e6,
                s.rays,
                s.query_ns as f64 / 1e6,
                s.candidates,
                s.triangles
            );
        }
    });
    STORE.set(Store::default());
}

fn build(c: Ctx, args: &[Value]) -> Option<u32> {
    let [positions, index, layout @ ..] = args else {
        return None;
    };
    let now = Instant::now();
    let geo = Geometry::from_js(c, *positions, *index, layout)?;
    STORE.with_borrow_mut(|store| {
        if store.trees.len() >= MAX_TREES {
            return None;
        }
        let tree = Tree::build(geo, MAX_BYTES.saturating_sub(store.bytes))?;
        // Prefer retaining user geometry to an optional projection buffer.
        if store.bytes + tree.cost + store.scratch.capacity() * size_of::<Projected>() > MAX_BYTES {
            store.scratch = Vec::new();
        }
        let id = store.next.checked_add(1)?;
        store.next = id;
        store.bytes += tree.cost;
        store.trees.insert(id, tree);
        store.builds += 1;
        store.build_ns += now.elapsed().as_nanos() as u64;
        Some(id)
    })
}

// This only selects a pose within the tree's conservative bounds.
// Every query still validates the geometry, target bytes and weight.
fn pose(c: Ctx, args: &[Value]) -> Option<()> {
    let &[id, weight] = args else {
        return None;
    };
    let id = id.to_u32(c);
    let weight = js_number(c, weight);
    if !weight.is_finite() {
        return None;
    }
    STORE.with_borrow_mut(|s| {
        let morph = s.trees.get_mut(&id)?.geo.morph.as_mut()?;
        if Morph::interval(weight) != Morph::interval(morph.weight) {
            return None;
        }
        morph.weight = weight;
        Some(())
    })
}

fn query_inner(c: Ctx, args: &[Value], bounded: bool) -> Option<(u32, Ray, Vec<u32>)> {
    let (handle, ox, oy, oz, dx, dy, dz, max_t, position, index, pose) = if bounded {
        let [handle, ox, oy, oz, dx, dy, dz, max_t, position, index, pose @ ..] = args else {
            return None;
        };
        (handle, ox, oy, oz, dx, dy, dz, js_number(c, *max_t), position, index, pose)
    } else {
        let [handle, ox, oy, oz, dx, dy, dz, position, index, pose @ ..] = args else {
            return None;
        };
        (handle, ox, oy, oz, dx, dy, dz, f64::INFINITY, position, index, pose)
    };
    let now = Instant::now();
    let id = jsc::to_int32(js_number(c, *handle)) as u32;
    let ray = Ray::with_max_t(
        [ox, oy, oz].map(|v| js_number(c, *v)),
        [dx, dy, dz].map(|v| js_number(c, *v)),
        max_t,
    )?;
    // Writes to BufferAttribute.array may bypass needsUpdate/version. Verify
    // the exact bytes before each query. Never call JSC with a store borrow.
    if !pose.is_empty() {
        let (attribute, weight, relative) = Morph::input(c, pose)?;
        let raw = attribute.bytes(c)?;
        STORE.with_borrow(|s| {
            let m = s.trees.get(&id)?.geo.morph.as_ref()?;
            (m.weight == weight && m.relative == relative && m.raw.as_ref() == raw).then_some(())
        })?;
    }
    let kind = position.typed_kind(c);
    let bytes = position.bytes(c)?;
    let step = STORE.with_borrow(|s| {
        let geo = &s.trees.get(&id)?.geo;
        (geo.morph.is_none() == pose.is_empty() && geo.kind == kind && geo.positions.as_ref() == bytes)
            .then_some(geo.step)
    })?;
    let indices = match (step, index.typed_kind(c)) {
        (0, Kind::None) if index.is_nullish(c) => &[][..],
        (2, Kind::Uint16) | (4, Kind::Uint32) => &*index.bytes(c)?,
        _ => return None,
    };
    STORE.with_borrow_mut(|s| {
        let tree = s.trees.get_mut(&id)?;
        if tree.geo.index.as_ref() != indices {
            return None;
        }
        let out = if tree.dense_for > 0
            && ray.max_t.is_infinite()
            && tree.nodes[0].bounds.intersects(&ray)
            && s.bytes + (tree.geo.positions.len() / 12) * size_of::<Projected>() <= MAX_BYTES
        {
            tree.dense_for -= 1;
            s.dense_rays += 1;
            tree.dense(&ray, &mut s.scratch)
        } else {
            tree.query(&ray)
        };
        s.rays += 1;
        s.triangles += tree.faces.len() as u64;
        s.candidates += out.len() as u64;
        s.query_ns += now.elapsed().as_nanos() as u64;
        Some((id, ray, out))
    })
}

type V3 = [f64; 3];

#[inline]
fn sub(a: V3, b: V3) -> V3 {
    std::array::from_fn(|i| a[i] - b[i])
}

#[inline]
fn dot(a: V3, b: V3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

// Match r187 Ray.intersectTriangle for DoubleSide. Keep the vertex order,
// negative-direction axis swap and division order of the watertight test.
fn intersect(ray: &Ray, triangle: [V3; 3]) -> Option<V3> {
    let inv = ray.inv[ray.permutation[2]];
    let [a, b, c] = triangle.map(|p| {
        let mut v = ray.project(p);
        if inv < 0. {
            std::mem::swap(&mut v.x, &mut v.y);
        }
        v
    });
    let u = c.x * b.y - c.y * b.x;
    let v = a.x * c.y - a.y * c.x;
    let w = b.x * a.y - b.y * a.x;
    if (u < 0. || v < 0. || w < 0.) && (u > 0. || v > 0. || w > 0.) {
        return None;
    }
    let det = u + v + w;
    let scaled = inv * (u * a.z + v * b.z + w * c.z);
    if det == 0. || (det > 0. && scaled < 0.) || (det < 0. && scaled > 0.) {
        return None;
    }
    let t = scaled / det;
    Some(std::array::from_fn(|i| ray.origin[i] + ray.direction[i] * t))
}

// Three computes barycentrics again from the local hit. Reusing the projected
// weights loses agreement for near-degenerate triangles and interpolated normals.
fn barycentric([a, b, c]: [V3; 3], point: V3) -> V3 {
    let (ac, ab, ap) = (sub(c, a), sub(b, a), sub(point, a));
    let (aa, ab_dot, bb) = (dot(ac, ac), dot(ac, ab), dot(ab, ab));
    let det = aa * bb - ab_dot * ab_dot;
    if det == 0. {
        return [0.; 3];
    }
    let (pa, pb) = (dot(ac, ap), dot(ab, ap));
    let inv = 1. / det;
    let u = (bb * pa - ab_dot * pb) * inv;
    let v = (aa * pb - ab_dot * pa) * inv;
    [1. - u - v, v, u]
}

fn face_normal([a, b, c]: [V3; 3]) -> V3 {
    let [x, y, z] = sub(c, b);
    let [i, j, k] = sub(a, b);
    let normal = [y * k - z * j, z * i - x * k, x * j - y * i];
    let length_sq = dot(normal, normal);
    if length_sq == 0. {
        return [0.; 3];
    }
    let scale = 1. / length_sq.sqrt();
    normal.map(|n| n * scale)
}

const HIT_WORDS: usize = 14;

// One transient buffer at most 1.75 MiB. Small queries use compact face IDs.
// Keep the original order so equal-distance ties are identical after sorting.
fn resolve(c: Ctx, id: u32, ray: &Ray, faces: &[u32], layout: Value, normals: Value) -> Option<Value> {
    if !(8..=16384).contains(&faces.len()) || layout.typed_kind(c) != Kind::Float64 {
        return None;
    }
    let now = Instant::now();
    let bytes: &[u8; 24 * 8] = (&*layout.bytes(c)?).try_into().ok()?;
    let p: [f64; 24] =
        std::array::from_fn(|i| f64::from_ne_bytes(bytes[i * 8..i * 8 + 8].try_into().unwrap()));
    let (near, far) = (p[3], p[4]);
    if !p[..4].iter().chain(&p[5..]).all(|n| n.is_finite()) || far.is_nan() {
        return None;
    }
    let kind = normals.typed_kind(c);
    let width = match kind {
        Kind::Float32 => 4,
        Kind::Uint16 | Kind::Int16 => 2,
        _ => return None,
    };
    if !(3.0..=256.0).contains(&p[5])
        || p[6] < 0.
        || p[6] + 3. > p[5]
        || p[5].fract() != 0.
        || p[6].fract() != 0.
        || (p[7] != 0. && p[7] != 1.)
    {
        return None;
    }
    let (stride, offset) = (p[5] as usize * width, p[6] as usize * width);
    let m = &p[8..];
    // Borrow the live normal data only until the next JSC call. The query
    // already verified geometry positions and indices against exact snapshots.
    let data = normals.bytes(c)?;
    let out = STORE.with_borrow_mut(|s| {
        let geo = &s.trees.get(&id)?.geo;
        if geo.morph.is_some() || data.len() != stride.checked_mul(geo.positions.len() / geo.stride)? {
            return None;
        }
        let normal_at = |i| {
            let start = geo.vertex_id(i)?.checked_mul(stride)?.checked_add(offset)?;
            Geometry::components(data.get(start..)?, kind, p[7] != 0.)
        };
        let mut result = Vec::with_capacity(faces.len() * HIT_WORDS);
        for &face in faces {
            let triangle = geo.triangle(face as usize)?;
            let Some(local) = intersect(ray, triangle) else {
                continue;
            };
            let [x, y, z] = local;
            let w = 1. / (m[3] * x + m[7] * y + m[11] * z + m[15]);
            let point = std::array::from_fn(|i| (m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12]) * w);
            let delta = sub([p[0], p[1], p[2]], point);
            let distance = dot(delta, delta).sqrt();
            if distance < near || distance > far {
                continue;
            }
            let bary = barycentric(triangle, local);
            let first = 3 * face as usize;
            let a = normal_at(first)?;
            let b = normal_at(first + 1)?;
            let c = normal_at(first + 2)?;
            let mut normal = std::array::from_fn(|i| 0. + a[i] * bary[0] + b[i] * bary[1] + c[i] * bary[2]);
            if dot(normal, ray.direction) > 0. {
                normal = normal.map(|n| -n);
            }
            result.extend([face as f64, distance]);
            result.extend(point);
            result.extend(normal);
            result.extend(face_normal(triangle));
            result.extend(bary);
        }
        if !result.iter().all(|x| x.is_finite()) {
            return None;
        }
        s.resolved_rays += 1;
        s.resolved_faces += faces.len() as u64;
        s.resolve_ns += now.elapsed().as_nanos() as u64;
        Some(result)
    })?;
    if out.is_empty() {
        return Some(c.num(0.));
    }
    // SAFETY: f64 is densely packed, JSC copies all initialized bytes.
    let bytes = unsafe { std::slice::from_raw_parts(out.as_ptr().cast(), out.len() * 8) };
    Some(c.typed_array(Kind::Float64, out.len(), bytes))
}

fn answer(c: Ctx, a: &[Value], compact: bool, detailed: bool, bounded: bool) -> Value {
    if detailed && a.len() != 11 {
        return c.null();
    }
    let args = if detailed { &a[..9] } else { a };
    let Some((id, ray, faces)) = query_inner(c, args, bounded) else {
        return c.null();
    };
    if detailed {
        if let Some(hits) = resolve(c, id, &ray, &faces, a[9], a[10]) {
            return hits;
        }
    }
    if compact {
        // Common ray misses, single hits and opposite faces require no JSC
        // typed-array allocation. Two 20-bit one-based IDs fit exactly in a
        // JS Number, reserving zero for a missing face.
        match &faces[..] {
            [] => return c.num(0.0),
            [a] => return c.num((*a + 1) as f64),
            [a, b] => return c.num(((*b as u64 + 1) * FACE_BASE + *a as u64 + 1) as f64),
            _ => {}
        }
    }
    // SAFETY: u32 has no padding. Both Rust and JSC use native endian.
    // typed_array copies the entire initialized slice before it is dropped.
    let bytes = unsafe { std::slice::from_raw_parts(faces.as_ptr().cast(), faces.len() * 4) };
    c.typed_array(Kind::Uint32, faces.len(), bytes)
}

pub fn install(c: Ctx, native: Value) {
    rt::on_reset(reset);
    let mesh = c.object();
    native.set(c, "mesh", mesh);
    geometry::install(c, mesh);
    probes::install(c, mesh);
    mesh.set(c, "strided", c.num(1.));
    mesh.set(c, "morph", c.num(1.));
    mesh.set(
        c,
        "pose",
        c.function(|c, _, a| Ok(c.num(if pose(c, a).is_some() { 1. } else { 0. }))),
    );
    mesh.set(
        c,
        "build",
        c.function(|c, _, a| Ok(c.num(build(c, a).unwrap_or(0) as f64))),
    );
    mesh.set(c, "query", c.function(|c, _, a| Ok(answer(c, a, false, false, false))));
    mesh.set(
        c,
        "queryCompact",
        c.function(|c, _, a| Ok(answer(c, a, true, false, false))),
    );
    mesh.set(
        c,
        "queryBounded",
        c.function(|c, _, a| Ok(answer(c, a, true, false, true))),
    );
    mesh.set(c, "queryHits", c.function(|c, _, a| Ok(answer(c, a, true, true, false))));
    mesh.set(
        c,
        "release",
        c.function(|c, _, a| {
            if let Some(handle) = a.first() {
                let id = handle.to_u32(c);
                STORE.with_borrow_mut(|s| {
                    if let Some(tree) = s.trees.remove(&id) {
                        s.bytes -= tree.cost;
                        if s.trees.is_empty() {
                            s.scratch = Vec::new();
                        }
                    }
                });
            }
            Ok(c.undefined())
        }),
    );
    mesh.set(
        c,
        "stats",
        c.function(|c, _, _| {
            let stats = STORE.with_borrow(|s| {
                serde_json::json!({
                    "active":s.trees.len(),"bytes":s.bytes+s.scratch.capacity()*size_of::<Projected>(),
                    "denseRays":s.dense_rays,"builds":s.builds,"buildNs":s.build_ns,
                    "rays":s.rays,"triangles":s.triangles,"candidates":s.candidates,"queryNs":s.query_ns,
                    "resolvedRays":s.resolved_rays,"resolvedFaces":s.resolved_faces,"resolveNs":s.resolve_ns
                })
            });
            Ok(c.json(&stats.to_string()))
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn triangles(data: &[[[f32; 3]; 3]]) -> Geometry {
        Geometry {
            positions: data
                .iter()
                .flatten()
                .flatten()
                .flat_map(|v| v.to_ne_bytes())
                .collect(),
            kind: Kind::Float32,
            stride: 12,
            offset: 0,
            normalized: false,
            morph: None,
            index: Box::default(),
            step: 0,
        }
    }

    #[test]
    fn projected_edges_reject_only_clear_misses_at_every_axis_and_scale() {
        for scale in [1e-13_f64, 1., 1e6, 1e20] {
            for axis in 0..3 {
                for sign in [-1., 1.] {
                    let v = |x: f64, y: f64, z: f64| {
                        let mut a = [x * scale, y * scale, z * scale];
                        a.rotate_left(axis);
                        a
                    };
                    let triangle = [v(-1., -1., 0.), v(1., -1., 0.), v(-1., 1., 0.)];
                    for (x, y, hit) in [
                        (-1., -1., true),
                        (0., 0., true),
                        (1., -1., true),
                        (-0.1, -0.2, true),
                        (0.9, 0.9, false),
                    ] {
                        for slope in [0., 0.125, 1.] {
                            let ray = Ray::new(v(x - slope, y, sign), v(slope, 0., -sign)).unwrap();
                            assert_eq!(ray.may_hit(triangle), hit);
                            assert_eq!(ray.may_hit([triangle[2], triangle[1], triangle[0]]), hit);
                        }
                    }
                }
            }
        }
        assert!(Ray::new([0.; 3], [0.; 3]).is_none());
        assert!(Ray::new([f64::NAN; 3], [0., 1., 0.]).is_none());
    }

    #[test]
    fn depth_rejects_behind_origin_even_when_a_box_straddles_the_ray() {
        for axis in 0..3 {
            for scale in [1e-20_f64, 1., 1e15] {
                for sign in [-1., 1.] {
                    let point = |x: f64, y: f64, z: f64| {
                        let mut p = [x, y, z * sign].map(|v| v * scale);
                        p.rotate_left(axis);
                        p
                    };
                    let a = point(-1., -1., -1.);
                    let b = point(1., -1., -1.);
                    let d = point(0., 0., 1. / scale);
                    for (z, accepted) in [(0.25, false), (1. - f64::EPSILON, true), (1., true), (2., true)] {
                        let c = point(0., 1., z);
                        let ray = Ray::new([0.; 3], d).unwrap();
                        assert_eq!(ray.may_hit([a, b, c]), accepted);
                        assert_eq!(ray.may_hit([c, b, a]), accepted);
                    }
                }
            }
        }
    }

    #[test]
    fn median_tree_preserves_face_order_and_copes_with_repeated_bounds() {
        let faces: Vec<_> = (0..537)
            .map(|i| {
                let x = ((i * 173) % 31) as f32;
                [[x, 0., 0.], [x + 0.5, 0., 0.], [x, 0.5, 0.]]
            })
            .collect();
        let mut tree = Tree::build(triangles(&faces), MAX_BYTES).unwrap();
        assert!(tree.nodes.capacity() <= 4 * faces.len().div_ceil(LEAF));
        for i in 0..31 {
            let expected: Vec<_> = faces
                .iter()
                .enumerate()
                .filter_map(|(j, f)| (f[0][0] == i as f32).then_some(j as u32))
                .collect();
            let ray = Ray::new([i as f64 + 0.25, 0.25, 3.], [0., -0., -1.]).unwrap();
            assert_eq!(tree.query(&ray), expected);
            let missing = Ray::new([i as f64 + 0.4, 0.4, 3.], [0., -0., -1.]).unwrap();
            assert!(tree.query(&missing).is_empty());
        }
    }

    #[test]
    fn dense_order_matches_tree_and_sparse_probes_reset_after_a_miss() {
        let mut geo = triangles(&[
            [[-1., -1., -1.], [1., -1., -1.], [0., 1., 0.25]],
            [[0., 1., 2.], [-1., -1., 1.], [1., -1., 0.]],
        ]);
        geo.step = 2;
        geo.index = (0..1024u16)
            .flat_map(|i| [i % 2, 1 - i % 2, if i % 7 == 0 { 3 } else { 2 }])
            .flat_map(u16::to_ne_bytes)
            .collect();
        let mut tree = Tree::build(geo, MAX_BYTES).unwrap();
        let mut scratch = Vec::new();
        let center = Ray::new([0., 0., 0.], [0., 0., 1.]).unwrap();
        for burst in [15, 31, 63, 63] {
            let sparse = tree.query(&center);
            assert_eq!(sparse.len(), 147);
            assert_eq!(sparse, tree.dense(&center, &mut scratch));
            assert_eq!(tree.dense_for, burst);
        }
        let outside = Ray::new([2., 0., 0.], [0., 0., 1.]).unwrap();
        assert!(tree.query(&outside).is_empty());
        assert_eq!(tree.dense_for, 0);
        tree.query(&center);
        assert_eq!(tree.dense_for, DENSE_BURST);
        for i in -8..=8 {
            for sign in [-1., 1.] {
                let ray = Ray::new([i as f64 / 8., 0., 0.], [0., 0., sign]).unwrap();
                assert_eq!(tree.query(&ray), tree.dense(&ray, &mut scratch));
            }
        }
    }

    #[test]
    fn swept_faces_enclose_every_intermediate_pose_and_keep_exact_contacts() {
        let data = [[[-1., -1., 0.], [1., -1., 0.], [0., 1., 0.]]];
        let target = [[[3., -0.5, 0.25], [4., -0.5, 1.], [3., 1., 0.]]];
        for relative in [true, false] {
            let mut geo = triangles(&data);
            geo.morph = Some(Morph {
                raw: triangles(&target).positions,
                weight: 0.5,
                relative,
            });
            let mut tree = Tree::build(geo, MAX_BYTES).unwrap();
            for i in 0..=256 {
                let weight = i as f64 / 256.;
                tree.geo.morph.as_mut().unwrap().weight = weight;
                let tri = tree.geo.triangle(0).unwrap();
                let center: V3 = std::array::from_fn(|axis| tri.iter().map(|v| v[axis]).sum::<f64>() / 3.);
                let ray = Ray::new([center[0], center[1], 4.], [0., 0., -1.]).unwrap();
                assert_eq!(tree.query(&ray), vec![0]);
                // Other poses in the same swept box do not become hits.
                let x = if weight < 0.5 { 3.9 } else { -0.9 };
                let miss = Ray::new([x, 0., 4.], [0., 0., -1.]).unwrap();
                assert!(tree.nodes[0].bounds.intersects(&miss));
                assert!(tree.query(&miss).is_empty());
            }
        }
        assert_eq!(Morph::interval(-0.25), (-0.25, -0.25));
        assert_eq!(Morph::interval(1.25), (1.25, 1.25));
    }

    #[test]
    fn invalid_sources_and_budget_overflow_decline_acceleration() {
        let data = [[[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]]];
        let mut bad_index = triangles(&data);
        bad_index.index = [0u16, 1, 3].iter().flat_map(|n| n.to_ne_bytes()).collect();
        bad_index.step = 2;
        assert!(Tree::build(bad_index, MAX_BYTES).is_none());
        let mut nan = data;
        nan[0][0][0] = f32::NAN;
        assert!(Tree::build(triangles(&nan), MAX_BYTES).is_none());
        assert!(Tree::build(triangles(&data), 1).is_none());
    }

    #[test]
    fn bounded_rays_prune_distant_faces_and_keep_boundary_contacts() {
        let faces: Vec<_> = (0..64)
            .map(|i| {
                let z = (i * 2) as f32;
                [[-1., -1., z], [1., -1., z], [0., 1., z]]
            })
            .collect();
        let mut tree = Tree::build(triangles(&faces), MAX_BYTES).unwrap();
        let short = Ray::with_max_t([0., 0., -1.], [0., 0., 1.], 5.0).unwrap();
        assert_eq!(tree.query(&short), vec![0, 1, 2]);
        let miss = Ray::with_max_t([0., 0., -1.], [0., 0., 1.], 0.5).unwrap();
        assert!(tree.query(&miss).is_empty());
    }
}
