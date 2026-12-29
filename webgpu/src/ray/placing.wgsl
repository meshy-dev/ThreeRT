// What follows from the poses of copies that have moved or come to rest (webgpu/src/world/placed.rs): where rays meet
// them, and how far each came since the last frame.

// The rows of an affine transform.
struct Pose { x: vec4f, y: vec4f, z: vec4f }
// Where the object of a batch stands, and what is to be added to that for the last frame.
struct Parent { now: Pose, back: Pose }
struct Copy { now: Pose, before: Pose, slot: u32, batch: u32, index: u32, moves: u32 }
// How the device keeps the instances (`InstanceLayout` of threert-rt-scene). The pose comes first, and the rest is the host's.
override stride = 16u;
override columns = false;
struct Row { motion: Pose, rest: vec4f }

@group(0) @binding(0) var<storage, read> parents: array<Parent>;
@group(0) @binding(1) var<storage, read> copies: array<Copy>;
@group(0) @binding(2) var<storage, read_write> instances: array<f32>;
// The first row of each batch, or none.
@group(0) @binding(3) var<storage, read> rows: array<u32>;
@group(0) @binding(4) var<storage, read_write> movement: array<Row>;
// For each instance one more than its row while it moves, or zero.
@group(0) @binding(5) var<storage, read_write> movers: array<f32>;

fn mixed(a: vec4f, b: Pose) -> vec4f { return a.x * b.x + a.y * b.y + a.z * b.z; }
fn times(a: vec4f, b: Pose) -> vec4f { return mixed(a, b) + vec4f(0, 0, 0, a.w); }
fn moved(back: vec4f, unit: vec3f, inverse: mat3x3f, at: vec3f) -> vec4f {
  let turn = back.xyz * inverse;
  return vec4f(unit + turn, back.w - dot(turn, at));
}
fn placed(copy: Copy) -> Pose {
  let parent = parents[copy.batch].now;
  return Pose(times(parent.x, copy.now), times(parent.y, copy.now), times(parent.z, copy.now));
}

@compute @workgroup_size(64) fn place(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&copies)) { return; }
  let copy = copies[id.x];
  let pose = placed(copy);
  var rows = array(pose.x, pose.y, pose.z);
  for (var r = 0u; r < 3u; r++) {
    for (var c = 0u; c < 4u; c++) {
      instances[copy.slot * stride + select(4u * r + c, 3u * c + r, columns)] = rows[r][c];
    }
  }
}

// The pose before times the inverse of the one now. From the small difference of both, for the poses themselves have too
// few digits far from the origin. A copy that stands still gets the identity to the last bit.
@compute @workgroup_size(64) fn follow(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&copies)) { return; }
  let copy = copies[id.x];
  let row = rows[copy.batch];
  if (row == ~0u) { return; }
  let parent = parents[copy.batch];
  if (copy.slot < arrayLength(&movers)) { movers[copy.slot] = select(0.0, f32(row + copy.index + 1u), copy.moves != 0u); }
  let step = Pose(copy.before.x - copy.now.x, copy.before.y - copy.now.y, copy.before.z - copy.now.z);
  let now = placed(copy);
  // Of a pose as large as one, for the volume of a small copy is none in these numbers.
  let sizes = max(max(abs(now.x.xyz), abs(now.y.xyz)), abs(now.z.xyz));
  let unit = 1.0 / max(sizes.x, max(sizes.y, sizes.z));
  let x = now.x.xyz * unit;
  let y = now.y.xyz * unit;
  let z = now.z.xyz * unit;
  let a = cross(y, z);
  let volume = dot(x, a);
  let inverse = mat3x3f(a, cross(z, x), cross(x, y)) * select(0.0, unit / volume, abs(volume) > 1e-30);
  let at = vec3f(now.x.w, now.y.w, now.z.w);
  movement[row + copy.index].motion = Pose(
    moved(times(parent.back.x, copy.before) + mixed(parent.now.x, step), vec3f(1, 0, 0), inverse, at),
    moved(times(parent.back.y, copy.before) + mixed(parent.now.y, step), vec3f(0, 1, 0), inverse, at),
    moved(times(parent.back.z, copy.before) + mixed(parent.now.z, step), vec3f(0, 0, 1), inverse, at));
}
