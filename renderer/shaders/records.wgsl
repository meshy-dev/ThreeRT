// What more than one shader reads or writes, declared once. This file is part of the kernel (gpu.rs `KERNEL_FILES`),
// of the particle passes (`particle_source`, `gpu_particle_source`) and of the live passes (live/targets.rs
// `live_source`, build.rs).

// A triangle's shading attributes as a hit reads them of its three vertices (pathtrace.wgsl `tri_data`): normals (w:
// uv parts), uv parts (w: material index, bits), x: (a spare word, object (bits), a spare word, its emitter
// entry + 1 (bits; 0: it is not light-sampled)). (Its tangents are read where a frame is asked, `hit_tangent`; its
// texel density is computed where it is hit, `mesh_density`.) A triangle of a mesh with sections: uv.w its section,
// x.w its index in it (its instance's row has the material and where the section's emitters start: `material_of`,
// `row_word`).
struct TriAttr { n0: vec4<f32>, n1: vec4<f32>, n2: vec4<f32>, uv: vec4<f32>, x: vec4<f32> };

// A sample the kernel leaves in `accum`. Live: color = diffuse lighting at the first hit (w: first-hit distance, 0 =
// sky), emit = what the camera ray sees directly (emission, sky; kept out of the denoiser; w: first-hit roughness),
// spec = specular lighting at the first hit (w: distance to what the first specular bounce hit, for the reflections'
// reprojection), normal.w = the media before the first hit (`media_composite`: 0.5 = none). Offline: color / albedo /
// normal sums.
struct Pixel { color: vec4<f32>, albedo: vec4<f32>, normal: vec4<f32>, emit: vec4<f32>, spec: vec4<f32> };

// A path stays mirror-like through specular samples off surfaces smoother
// than this. A pane's local glossy reconstruction uses the same boundary.
const MIRROR_ROUGHNESS: f32 = 0.3;

// In a joint sample the sign of albedo.w marks a pane. Its magnitude
// has room above the 1..2 material tags for the lobe classification.
// Keep the fractional edit share intact for both reflection gathers.
const NARROW_PANE_FLAG: f32 = 4.0;

fn reflection_radius(rough: f32) -> f32 { return clamp(rough * 24.0, 1.0, 10.0); }

// A GGX slope of roughness² rotates the reflected ray across the plane
// of incidence by about 2 * NoV * roughness² radians. When that narrow
// axis fits inside the ray-sharing spiral, use local samples even while
// moving. Re-aiming a distant tap can carry it outside the lobe.
fn narrow_pane_lobe(rough: f32, nov: f32, pixel_angle: f32) -> bool {
    return 2.0 * rough * rough * max(nov, 0.0) <= reflection_radius(rough) * pixel_angle;
}

// Both reflection gathers read the incident light, before the receiver's
// transmission and specular response. A pane may have absorbed a channel
// completely (-1 in that channel). The ray still describes the other colours
// and the hit distance for a receiver that also blocks the missing channel.
// Fold the sign test into the usual finite check for ordinary positive rays.
const PANE_CHANNEL_FLOOR: f32 = 1.0 / 16384.0; // smallest normal f16, as used in a deferred ray's weight
fn reflection_sample(ray: vec4<f32>, receiver: vec3<f32>) -> vec4<f32> {
    let bits = bitcast<vec3<u32>>(ray.rgb);
    if (all(bits < vec3<u32>(0x7f800000u))) { return ray; }
    if (any((bits & vec3<u32>(0x7fffffffu)) >= vec3<u32>(0x7f800000u)) ||
        any((ray.rgb < vec3<f32>(0.0)) & (receiver > vec3<f32>(PANE_CHANNEL_FLOOR)))) { return vec4<f32>(0.0); }
    return vec4<f32>(max(ray.rgb, vec3<f32>(0.0)), ray.w);
}

// The light tiles (pathtrace.wgsl "Light tiles", live.wgsl `light_tiles`): a tile's side in traced pixels, the vec4s
// of its list (the last holds how many lights it lists), and the report of a pixel that found no light. (Indices and
// counts are stored as float values, not as their bits: a small integer's bits are a denormal float, which a driver
// may flush to zero. So a light-table index stays below LT_NONE, 2^24.)
const LT_TILE: u32 = 8u;
const LT_LIST: u32 = 64u;
const LT_NONE: u32 = 16777216u;
