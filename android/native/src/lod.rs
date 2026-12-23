//! Geometry index reduction in the render realm. Source meshes, collision
//! queries and attribute buffers stay in the guest. Persist only reduced indices
//! for verified catalog builds, keyed by the complete input and algorithm.
use jsc::{Ctx, TypedArrayType as Kind, Value};
use meshopt::ffi::{meshopt_generatePositionRemap, meshopt_simplifyWithAttributes};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

const MAX_VERTS: usize = 600_000;
const MAX_INDICES: usize = 1_200_000;
const MAX_ATTRS: usize = 16;
const BUDGET: u64 = 32 << 20;
// A level made up of many small meshes can exceed 512 index streams
// within a few MiB. Bound directory fanout separately from the byte cap.
const MAX_FILES: usize = 4096;

struct Geometry {
    positions: Vec<f32>,
    indices: Vec<u32>,
    attributes: Vec<f32>,
    weights: Vec<f32>,
    target: usize,
    tolerance: f32,
    flags: u32,
    indexed: bool,
}
struct Level {
    indices: Vec<u32>,
    error: f32,
    cached: bool,
}

fn floats(c: Ctx, v: Value, max: usize) -> Option<Vec<f32>> {
    if v.typed_kind(c) != Kind::Float32 {
        return None;
    }
    let b = v.bytes(c)?;
    if b.len() > max * 4 || b.len() % 4 != 0 {
        return None;
    }
    Some(
        b.chunks_exact(4)
            .map(|x| f32::from_ne_bytes(x.try_into().unwrap()))
            .collect(),
    )
}
// SAFETY: 32-bit scalars have no padding and the returned immutable slice is
// bounded by the lifetime of v. All supported Android targets are little endian.
fn index_bytes(v: &[u32]) -> &[u8] {
    unsafe { std::slice::from_raw_parts(v.as_ptr().cast(), std::mem::size_of_val(v)) }
}
fn float_bytes(v: &[f32]) -> &[u8] {
    // SAFETY: same layout and lifetime guarantees as index_bytes.
    unsafe { std::slice::from_raw_parts(v.as_ptr().cast(), std::mem::size_of_val(v)) }
}
impl Geometry {
    fn parse(c: Ctx, a: &[Value]) -> Option<Self> {
        let [p, idx, attr, weights, target, tol, flags, out] = a else {
            return None;
        };
        if out.typed_kind(c) != Kind::Uint32 {
            return None;
        }
        let positions = floats(c, *p, MAX_VERTS * 3)?;
        let weights = floats(c, *weights, MAX_ATTRS)?;
        let attributes = floats(c, *attr, MAX_ATTRS * MAX_VERTS)?;
        let indexed = !idx.is_nullish(c);
        let indices = if indexed {
            let kind = idx.typed_kind(c);
            let b = idx.bytes(c)?;
            match kind {
                Kind::Uint16 if b.len() <= MAX_INDICES * 2 => b
                    .chunks_exact(2)
                    .map(|x| u16::from_ne_bytes(x.try_into().unwrap()) as u32)
                    .collect(),
                Kind::Uint32 if b.len() <= MAX_INDICES * 4 => b
                    .chunks_exact(4)
                    .map(|x| u32::from_ne_bytes(x.try_into().unwrap()))
                    .collect(),
                _ => return None,
            }
        } else {
            Vec::new()
        };
        let g = Self {
            positions,
            indices,
            attributes,
            weights,
            target: target.to_u32(c) as usize,
            tolerance: tol.to_num(c) as f32,
            flags: flags.to_u32(c),
            indexed,
        };
        g.valid().then_some(g)
    }
    fn valid(&self) -> bool {
        let count = self.positions.len() / 3;
        let n = self.size();
        (3..=MAX_VERTS).contains(&count)
            && self.positions.len() == count * 3
            && (3..=MAX_INDICES).contains(&n)
            && n % 3 == 0
            && (1..=MAX_ATTRS).contains(&self.weights.len())
            && self.attributes.len() == count * self.weights.len()
            && self.indices.iter().all(|&i| (i as usize) < count)
            && self
                .positions
                .iter()
                .chain(&self.attributes)
                .all(|v| v.abs() <= 1e10)
            && self.weights.iter().all(|v| (0.0..=16.0).contains(v))
            && (3..=n).contains(&self.target)
            && self.target % 3 == 0
            && (0.0..=1.0).contains(&self.tolerance)
            && matches!(self.flags, 1 | 17 | 32 | 33)
    }
    fn size(&self) -> usize {
        if self.indexed {
            self.indices.len()
        } else {
            self.positions.len() / 3
        }
    }
    fn key(&self) -> [u8; 32] {
        let mut hash = Sha256::new();
        hash.update(b"ThreeRT-meshopt-1.3/v1");
        for n in [
            self.positions.len(),
            self.weights.len(),
            self.indices.len(),
            self.target,
            self.flags as usize,
        ] {
            hash.update((n as u32).to_le_bytes());
        }
        hash.update(self.tolerance.to_le_bytes());
        hash.update(float_bytes(&self.positions));
        hash.update(index_bytes(&self.indices));
        hash.update(float_bytes(&self.attributes));
        hash.update(float_bytes(&self.weights));
        hash.finalize().into()
    }
    fn simplify(&self) -> Option<Level> {
        if !self.valid() {
            return None;
        }
        let count = self.positions.len() / 3;
        let stride = self.weights.len();
        let mut remap;
        let ids = if self.indexed {
            &self.indices
        } else {
            remap = vec![0; count];
            // SAFETY: validated count packed float3 positions and distinct count-sized output.
            unsafe {
                meshopt_generatePositionRemap(
                    remap.as_mut_ptr(),
                    self.positions.as_ptr(),
                    count,
                    12,
                );
            }
            for (i, j) in remap.iter_mut().enumerate() {
                let k = *j as usize;
                if k >= count {
                    return None;
                }
                if k != i
                    && self.attributes[i * stride..(i + 1) * stride]
                        != self.attributes[k * stride..(k + 1) * stride]
                {
                    *j = i as u32;
                }
            }
            &remap
        };
        let mut indices = vec![0; ids.len()];
        let mut error = 0.;
        // SAFETY: valid() verifies all indices, counts, strides, attributes,
        // weights, destination capacity and option bits. The C API does not
        // retain any pointer, call JSC or share its temporary allocator.
        let n = unsafe {
            meshopt_simplifyWithAttributes(
                indices.as_mut_ptr(),
                ids.as_ptr(),
                ids.len(),
                self.positions.as_ptr(),
                count,
                12,
                self.attributes.as_ptr(),
                stride * 4,
                self.weights.as_ptr(),
                stride,
                std::ptr::null(),
                self.target,
                self.tolerance,
                self.flags | if self.indexed { 0 } else { 2 }, // Sparse remap after welding.
                &mut error,
            )
        };
        if n > indices.len() || n % 3 != 0 || n == 0 || !error.is_finite() {
            return None;
        }
        indices.truncate(n);
        Some(Level {
            indices,
            error,
            cached: false,
        })
    }
    fn run(&self, cache: Option<&Path>) -> Option<Level> {
        let Some(dir) = cache else {
            return self.simplify();
        };
        let key = self.key();
        let filename = key.iter().map(|v| format!("{v:02x}")).collect::<String>() + ".idx";
        let file = dir.join(filename);
        if let Some(hit) = self.read(&file, &key) {
            return Some(hit);
        }
        let result = self.simplify()?;
        if result.indices.len() * 100 <= self.size() * 85
            && result.error <= self.tolerance
            && fs::create_dir_all(dir).is_ok()
        {
            let data = result.encode(&key);
            let tmp = file.with_extension("tmp");
            if fs::write(&tmp, data).is_ok() {
                let _ = fs::rename(&tmp, &file);
            }
        }
        Some(result)
    }
    fn read(&self, path: &Path, key: &[u8; 32]) -> Option<Level> {
        if fs::metadata(path).ok()?.len() > (self.size() * 4 + 36) as u64 {
            return None;
        }
        let data = fs::read(path).ok()?;
        if data.len() < 48 || (data.len() - 36) % 12 != 0 {
            return None;
        }
        let (tag, rest) = data.split_at(32);
        if tag
            != &Sha256::new()
                .chain_update(key)
                .chain_update(rest)
                .finalize()[..]
        {
            return None;
        }
        let error = f32::from_le_bytes(rest[..4].try_into().ok()?);
        if !(0.0..=self.tolerance).contains(&error) {
            return None;
        }
        let indices: Vec<_> = rest[4..]
            .chunks_exact(4)
            .map(|x| u32::from_le_bytes(x.try_into().unwrap()))
            .collect();
        if indices
            .iter()
            .any(|&i| i as usize >= self.positions.len() / 3)
        {
            return None;
        }
        Some(Level {
            indices,
            error,
            cached: true,
        })
    }
}
impl Level {
    fn encode(&self, key: &[u8; 32]) -> Vec<u8> {
        let mut data = Vec::with_capacity(36 + self.indices.len() * 4);
        data.extend([0; 32]);
        data.extend(self.error.to_le_bytes());
        data.extend(index_bytes(&self.indices));
        let sum = Sha256::new()
            .chain_update(key)
            .chain_update(&data[32..])
            .finalize();
        data[..32].copy_from_slice(&sum);
        data
    }
    fn write(&self, c: Ctx, out: Value) -> Value {
        // Reuse JS-managed scratch storage. No JSC calls while holding
        // the view's byte slice, and no arguments are retained after return.
        let src = index_bytes(&self.indices);
        if let Some(dst) = out.bytes(c).and_then(|b| b.get_mut(..src.len())) {
            dst.copy_from_slice(src);
        } else {
            return c.null();
        }
        let result = c.object();
        result.set(c, "count", c.num(self.indices.len() as f64));
        result.set(c, "error", c.num(self.error as f64));
        result.set(c, "cached", c.num(self.cached as u8 as f64));
        result
    }
}

// Evict by creation/last write at the start of a page. No directory walks
// or metadata writes occur on a per-frame or cache-hit path.
fn trim(dir: &Path) {
    let Ok(list) = fs::read_dir(dir) else { return };
    let mut files = Vec::new();
    let mut total = 0;
    for f in list.flatten() {
        let Ok(m) = f.metadata() else { continue };
        if !m.is_file() {
            continue;
        }
        let p = f.path();
        if p.extension().and_then(|s| s.to_str()) != Some("idx") {
            continue;
        }
        files.push((m.modified().ok(), m.len(), p));
        total += m.len();
    }
    if total <= BUDGET && files.len() <= MAX_FILES {
        return;
    }
    files.sort_unstable();
    let mut count = files.len();
    for (_, size, path) in files {
        if total <= BUDGET && count <= MAX_FILES {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total = total.saturating_sub(size);
            count -= 1
        }
    }
}

pub fn install(c: Ctx, native: Value, boot: &serde_json::Value) {
    let cache = if boot["game"]["revision"].is_object() && boot["tune"] != "stock" {
        boot["cacheDir"]
            .as_str()
            .map(|v| PathBuf::from(v).join("lod-v1"))
    } else {
        None
    };
    if let Some(d) = cache.as_ref() {
        trim(d)
    }
    native.set(
        c,
        "simplify",
        c.function(move |c, _, a| {
            Ok(Geometry::parse(c, a)
                .and_then(|g| g.run(cache.as_deref()))
                .map_or_else(|| c.null(), |v| v.write(c, a[7])))
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    fn grid(width: usize) -> Geometry {
        let mut positions = Vec::new();
        let mut attributes = Vec::new();
        let mut indices = Vec::new();
        for y in 0..width {
            for x in 0..width {
                positions.extend([x as f32, y as f32, 0.]);
                attributes.extend([0., 0., 1.]);
                if x + 1 < width && y + 1 < width {
                    let i = (y * width + x) as u32;
                    let j = i + width as u32;
                    indices.extend([i, i + 1, j, j, i + 1, j + 1]);
                }
            }
        }
        let target = indices.len() / 12 * 3;
        Geometry {
            positions,
            indices,
            attributes,
            weights: vec![0.01; 3],
            target,
            tolerance: 0.01,
            flags: 1,
            indexed: true,
        }
    }
    #[test]
    fn content_cache_is_checked_and_repairable() {
        let dir = std::env::temp_dir().join(format!("trt-lod-cache-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut g = grid(32);
        let first = g.run(Some(&dir)).unwrap();
        assert!(!first.cached);
        assert!(first.indices.len() <= g.target + 6);
        assert!(first.indices.iter().all(|&i| i < 1024));
        let second = g.run(Some(&dir)).unwrap();
        assert!(second.cached);
        assert_eq!(first.indices, second.indices);
        let path = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
        let mut b = fs::read(&path).unwrap();
        b[40] ^= 0x80;
        fs::write(&path, b).unwrap();
        let repaired = g.run(Some(&dir)).unwrap();
        assert!(!repaired.cached);
        assert_eq!(first.indices, repaired.indices);
        g.attributes[899] = 0.75;
        assert!(!g.run(Some(&dir)).unwrap().cached);
        g.flags = 33;
        assert!(!g.run(Some(&dir)).unwrap().cached);
        fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn unsafe_or_malformed_meshes_are_rejected_before_ffi() {
        let mut g = grid(32);
        g.indices[60] = u32::MAX;
        assert!(g.simplify().is_none());
        g.indices[60] = 4;
        g.positions[9] = f32::NAN;
        assert!(g.simplify().is_none());
        g.positions[9] = 0.;
        g.flags = 1024;
        assert!(g.simplify().is_none());
        g.flags = 1;
        g.attributes.pop();
        assert!(g.simplify().is_none());
    }
    #[test]
    fn nonindexed_position_remap_preserves_a_flat_grid() {
        let mut g = grid(16);
        g.positions = g
            .indices
            .iter()
            .flat_map(|&i| g.positions[i as usize * 3..][..3].iter().copied())
            .collect();
        g.attributes = [0., 0., 1.].repeat(g.indices.len());
        g.indices.clear();
        g.indexed = false;
        let level = g.simplify().unwrap();
        assert!(
            level.indices.len() <= g.target + 6,
            "{} vs {}",
            level.indices.len(),
            g.target
        );
        assert!(level.indices.iter().all(|&i| (i as usize) < g.size()));
    }
}
