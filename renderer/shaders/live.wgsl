// Real-time viewport passes, run after the 1-spp LIVE path-trace dispatch. The frame is traced, denoised and composed
// at the render resolution (the traced grid: `isz`), and one temporal upscaler takes it to the output grid (`size`), as
// UE's TSR does after Lumen and the vendor upscalers after a denoiser:
//   refl               - the specular reflection resolved from neighbours' rays
//   dtemporal, atrous* - diffuse irradiance: accumulated over its reprojected history, edge-avoiding wavelet filter
//   stemporal, sfilt*  - specular: accumulated over its surface / reflection-hit history, filtered by roughness
//   compose            - albedo x irradiance + specular + what the camera ray saw + deterministic direct light
//   judge, reject      - what of the output-grid colour history this frame's samples contradict
//   upscale            - the composed frame, by its sub-pixel jitter, into the output grid's one colour history
//   dof*, mblur        - depth of field and motion blur on the output grid
//   lum_down, exposure - quarter-resolution luminance: auto exposure's histogram, local exposure's layers, bloom's source
//   bloom_*            - bloom: a sum of Gaussians on a 1/4 .. 1/128 pyramid, the widest summed directly on its top
//   post               - exposure, local exposure, bloom, vignette, grading and tone curve (a 3D table), grain, BGRA8 output
// (The post chain is post.rs's, pass for pass: what each step is and where it comes from is said there.)

struct Cam { pos: vec4<f32>, fwd: vec4<f32>, right: vec4<f32>, up: vec4<f32> }; // pos.w = tan(fov/2), fwd.w = aspect
struct LiveParams {
    cur: Cam,
    prev: Cam,
    size: vec4<u32>,   // width, height, frame, reset history (1)
    misc: vec4<f32>,   // exposure scale, max history, vignette, the bloom pyramid is needed (1) / not (0)
    misc2: vec4<f32>,  // denoise strength, sample clamp (display units at the current exposure), motion blur's length over this frame's motion (0 = none), samples this frame
    mode: vec4<u32>,   // view mode (0 lit, 1 base color, 2 world normal, 3 lit no denoise, 4 raw sample, 5 history), display whites a unit of a reconstruction provider's input is (reconstruction.wgsl `rc_radiance_unit`), the scene's lighting is changing (live/mod.rs `live_lighting`), -
    post: vec4<f32>,   // chromatic aberration, film grain, bloom threshold (exposed luminance; < 0: everything blooms), longest motion blur (output pixels)
    ae: vec4<f32>,     // auto exposure: low / high fraction of the histogram, its log2 luminance min / max
    ae2: vec4<f32>,    // compensation (2^bias; manual: the exposure), min / max average luminance, mode (1 = auto)
    ae3: vec4<f32>,    // speed toward brighter / darker scenes (EV/s), frame time (s), snap to target
    lx: vec4<f32>,     // local exposure: highlight contrast, shadow contrast, blurred-luminance blend, detail strength
    isz: vec4<u32>,    // traced (internal) width, height (= size.xy at 100% render scale); the previous frame's (0 = none)
    bl: vec4<f32>,     // bloom (post.rs `BloomPlan`): weight of pyramid level 0..3
    bl2: vec4<f32>,    // of level 4, 5; the wide pass's reach (texels of the coarsest level; 0 = nothing to sum); weight of the output's own five-pixel kernel
    bw: array<vec4<f32>, 3>, // the wide Gaussians 0..5: a (weight, 1 / (2 sigma^2)) pair each (sigma in texels of the coarsest level)
    lb: vec4<f32>,     // local exposure's wide blur of log luminance: weight of level 0..3
    lb2: vec4<f32>,    // of level 4, 5; its wide Gaussian's weight, 1 / (2 sigma^2)
    dof: vec4<f32>,    // depth of field: CoC radius of infinity (output px; 0 = off), focus distance (m), max radius (px), -
    jit: vec4<f32>,    // this frame's sub-pixel jitter (every traced sample's: x, y in 0 .. 1 of a traced pixel); the output grid's guides' (z, w in 0 .. 1 of an output pixel: `gcompose`)
    state: vec4<u32>,  // which half of the lasting buffers is this frame's (0 / 1; `this_half`), the output grid is composed from its own guides (1; `gcompose`, `gupscale`), the scene has media the camera's rays are marched through (1), the previous frame's output was composed so too (1: `Thin`'s records of it are there)
    lt: vec4<u32>,     // the light tiles (`light_tiles`): this frame's grid offset x, y (traced pixels), -, tiles a row
    lens: vec4<f32>,   // lens flare (post.rs `lens_flare_at`): intensity (0 = off), threshold, ghost dispersal, halo radius
    lens2: vec4<f32>,  // lens flare chroma shift, lens dirt intensity (0 = off), lens dirt UV scale, -
    lens3: vec4<f32>,  // lens dirt linear RGB tint, -
};
// (`Pixel`, a sample of the trace: records.wgsl, a part of this module. normal.w: `medium_tr`, `medium_share`.)

@group(0) @binding(0) var<uniform> L: LiveParams;
@group(0) @binding(1) var<storage, read> sample_px: array<Pixel>;          // color.w = distance to the surface shown (0 = sky): the camera hit's, or the whole way to what a mirror chain shows

// ---- The live passes' buffers, by what they hold and how long.
//
// The declarations below are the passes' layout: build.rs reads them (with naga) when the renderer is built, and each
// pass binds what its entry point uses, natively and in a browser alike (at most eight storage buffers a pass, a
// browser's: live/layout.rs's test); live/layout.rs says what each binding is bound to, how large a buffer of the
// passes' own is, and the passes' order and grids. A buffer more: its declaration here, a line there.
//
// What lasts from one frame to the next has a buffer of its own, in two halves: this frame's, which the passes write
// (`this_half`), and the previous frame's, which they read (`last_half`); live/frame.rs alternates them (`L.state.x`). A half
// is L.size.x * L.size.y elements, indexed by traced sample (by output pixel: `color_hist`).
//   diffuse_hist  the diffuse irradiance's history: rgb, frames (`dtemporal`; the à-trous passes read its length)
//   diffuse_mom   its luminance moments: mean, mean square, -, 1 where written (`dtemporal`); z: within the frame
//                 the diffuse history's drift factor (`dtemporal`), then the specular history's change chart
//                 (`stemporal` reads the one and writes the other into the half `dtemporal` has written: `spec_chart`)
//   diffuse_fast  the diffuse history's change chart and drift ("The response of the histories"), eight bits each:
//                 x the level of the samples' share against the history (rgb) and the drift, y the pooled residual
//                 average (rgb) and the root of its mean square (`dtemporal`)
//   spec_hist     the specular history: rgb, frames (`stemporal`)
//   gbuffer       octahedral normal, view depth (0 = sky), roughness (`stemporal`; `GB`); once the temporal passes
//                 have read the previous half, `lock_carry` puts its locks' depths into it (`judge` reads it)
//   color_hist    the output grid's colour history: rgb, samples (`upscale`)
//   up_state      the upscaler's state per traced sample (`track`): x, y `Flicker`; z, w `Lock` (its life and the
//                 view depth of what it is for; where in the traced pixel that is, f16 each)
// What lives within a frame shares buffers whose uses do not overlap (the passes run in live/layout.rs `PASSES` order):
//   sample_vel    per traced sample: screen velocity (output pixels this frame), view depth, animated shading
//                 (`compose`; `judge`, `upscale`, depth of field and motion blur read it)
//   judged        `judge`'s findings per traced sample (`Judged`), in up_state's previous half: `track` has read it
//                 by then, and the next frame writes the other (`judged_slot`)
//   fa, fb        the irradiance filter's ping-pong on the traced grid; then fb the composed colour of the traced grid
//                 (`compose`; w: first-hit distance) and fa the image on the output grid (what the post chain reads);
//                 fb depth of field's output when motion blur follows
//   sb            the traced surfaces for the diffuse filter (`refl` writes, the à-trous passes read), then the
//                 upscaled image when depth of field / motion blur follow (w: the circle of confusion)
//   spec_pp       the specular filter's ping-pong (`stemporal` -> `sfilt0..2`: two f16 slots, the result in slot 1),
//                 then in slot 0 `reject`'s verdict
//   lumq          depth of field's tiles (`dof_tiles`, `dof`), then the quarter-resolution log2 luminance
//                 (`lum_down`, `lum_blur`)
//   bloom_a       the bloom pyramid: its levels one after another (`bloom_at`), each the picture's until its `bloom_up`
//                 makes it the sum from there down; then the coarsest eight times more: `bloom_wide`'s sum and
//                 `bloom_wide_rows`' row blurs
//   lock_fwd      per traced sample: the previous frame's lock that lands on it (`lock_carry` writes, `track` reads
//                 and clears it for the next frame)
@group(0) @binding(2) var<storage, read_write> diffuse_hist: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> color_hist: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> gbuffer: array<vec2<u32>>;
@group(0) @binding(5) var<storage, read_write> spec_hist: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> diffuse_mom: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> diffuse_fast: array<vec2<u32>>;
@group(0) @binding(8) var<storage, read_write> up_state: array<vec4<u32>>;
@group(0) @binding(9) var<storage, read_write> sample_vel: array<vec4<f32>>;
@group(0) @binding(10) var<storage, read_write> out_px: array<u32>;
@group(0) @binding(11) var lut: texture_3d<f32>;
@group(0) @binding(12) var lut_samp: sampler;
@group(0) @binding(13) var<storage, read_write> ae_bins: array<atomic<u32>, 128>;  // the luminance histogram: 64 counts, then 64 sums (`lum_down`)
@group(0) @binding(14) var<storage, read_write> ae_state: array<vec4<f32>, 2>;    // exposure, target, mean log2 lum, valid
@group(0) @binding(15) var<storage, read_write> lumq: array<f32>;                 // quarter res log2 luminance (unexposed)
@group(0) @binding(16) var<storage, read_write> lumb: array<f32>;                 // edge-aware blur of lumq
@group(0) @binding(17) var<storage, read_write> fa: array<vec4<f32>>;
@group(0) @binding(18) var<storage, read_write> fb: array<vec4<f32>>;
@group(0) @binding(19) var<storage, read_write> bloom_a: array<vec4<f32>>;    // rgb bloom, w log2 luminance
@group(0) @binding(21) var<storage, read_write> spec_pp: array<vec2<u32>>;
@group(0) @binding(22) var<storage, read_write> sb: array<vec4<f32>>;
// What the trace leaves (the kernel's group 1, live/targets.rs `Targets::kernel`). Reflection resolve: the specular-lobe rays,
// 2 per traced pixel ((radiance back, lobe pdf; 0 = none), (specular albedo E, octahedral direction)), and the
// resolved specular reflection per traced pixel (`refl`).
@group(0) @binding(23) var<storage, read> refl_in: array<vec4<f32>>;
@group(0) @binding(24) var<storage, read_write> refl_res: array<vec4<f32>>;
// Per traced pixel: where its surface point was the previous frame, as a world-space offset (w = 1: a moving object).
@group(0) @binding(25) var<storage, read> motion_in: array<vec4<f32>>;
// Directional lights' direct light (the sun: nearly deterministic) at camera hits per traced pixel: no denoiser
// (`compose` adds it as it is, UE lights directly).
@group(0) @binding(26) var<storage, read> direct_in: array<vec4<f32>>;
@group(0) @binding(27) var<storage, read_write> lock_fwd: array<atomic<u32>>;
// For `light_tiles` alone: the kernel's direct buffer again (w: the local light a traced pixel's camera hit's
// resampled shadow ray found; pathtrace.wgsl "Light tiles"; read only, bound as the lists are: in the merged layout
// both are ranges of one buffer, which a pass uses one way), and the tiles' lists it writes.
@group(0) @binding(28) var<storage, read_write> light_rw: array<vec4<f32>>;
@group(0) @binding(29) var<storage, read_write> light_lists: array<vec4<f32>>;
// The output grid's own composition of this frame (`gcompose`): rgb, w the distance of the surface its guide saw
// (negative: a surface that moves by itself; 0: the sky).
@group(0) @binding(30) var<storage, read_write> gout: array<vec4<f32>>;
// The output grid's thin things (`Thin`): per output pixel this frame's record and the previous frame's (two halves,
// as a lasting buffer's), then the best of the previous frame's records that land on the nine pixels around it now
// (`gcompose` clears it, `gcarry` writes, `gupscale` reads).
@group(0) @binding(31) var<storage, read_write> thin: array<atomic<u32>>;
// Procedural lens-dirt mask (post.rs `lens_dirt_mask`, 256x256 RGBA8) and its repeating linear sampler (`post`).
@group(0) @binding(32) var dirt_tex: texture_2d<f32>;
@group(0) @binding(33) var dirt_samp: sampler;

// Element i of this frame's half of a lasting buffer, and of the previous frame's.
fn this_half(i: u32) -> u32 { return L.state.x * L.size.x * L.size.y + i; }
fn last_half(i: u32) -> u32 { return (1u - L.state.x) * L.size.x * L.size.y + i; }
// Where `judge`'s findings for traced sample q are (see `judged` above).
fn judged_slot(q: u32) -> u32 { return last_half(q); }

fn spec_load(slot: u32, i: u32) -> vec4<f32> {
    let v = spec_pp[slot * L.size.x * L.size.y + i];
    return vec4<f32>(unpack2x16float(v.x), unpack2x16float(v.y));
}

fn spec_store(slot: u32, i: u32, c: vec4<f32>) {
    let v = min(c, vec4<f32>(6.0e4));
    spec_pp[slot * L.size.x * L.size.y + i] = vec2<u32>(pack2x16float(v.rg), pack2x16float(v.ba));
}

fn ray_dir(c: Cam, x: f32, y: f32) -> vec3<f32> {
    let w = f32(L.size.x);
    let h = f32(L.size.y);
    let nx = x / w * 2.0 - 1.0;
    let ny = 1.0 - y / h * 2.0;
    return normalize(c.fwd.xyz + c.right.xyz * (nx * c.pos.w * c.fwd.w) + c.up.xyz * (ny * c.pos.w));
}

fn non_finite(v: vec3<f32>) -> bool {
    let b = bitcast<vec3<u32>>(v) & vec3<u32>(0x7fffffffu);
    return any(b >= vec3<u32>(0x7f800000u));
}

// Exposure and bloom read the whole frame: one bad pixel must not poison them (bloom would spread it everywhere).
fn finite_or_zero(v: vec3<f32>) -> vec3<f32> {
    return select(v, vec3<f32>(0.0), non_finite(v));
}

// YCoCg (Malvar & Sullivan 2003, "YCoCg-R: A Color Space with RGB Reversibility and Low Dynamic Range", the lossy form):
// neighbourhood statistics in a luma / chroma space.
fn ycocg(c: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b);
}
fn ycocg_rgb(y: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(y.x + y.y - y.z, y.x + y.z, y.x - y.y - y.z);
}

fn lum(c: vec3<f32>) -> f32 {
    return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

// ------------------------------------------------------------------------------------------------ temporal

// One traced sample's parts (averaged over this frame's samples): diffuse lighting, specular lighting (with the
// resolved reflection, `refl`), and what the camera ray saw directly (emission, sky). Lighting is clamped at
// `sample_clamp()` (an exposure-relative ceiling: fireflies far above white). Each part on its own: a pass binds only
// what the part it takes reads.
fn sample_diffuse(q: u32) -> vec3<f32> {
    var d = sample_px[q].color.rgb / max(L.misc2.w, 1.0);
    if (non_finite(d)) { d = vec3<f32>(0.0); }
    let cl = sample_clamp();
    if (lum(d) > cl) { d *= cl / lum(d); }
    return d;
}

fn sample_specular(q: u32) -> vec3<f32> {
    var s = sample_px[q].spec.rgb / max(L.misc2.w, 1.0) + refl_res[q].rgb;
    if (non_finite(s)) { s = vec3<f32>(0.0); }
    let cl = sample_clamp();
    if (lum(s) > cl) { s *= cl / lum(s); }
    return s;
}

fn sample_emission(q: u32) -> vec3<f32> {
    var e = sample_px[q].emit.rgb / max(L.misc2.w, 1.0);
    if (non_finite(e)) { e = vec3<f32>(0.0); }
    return e;
}

// Roughness below which a surface counts as a near mirror: its reflection hit distance is the resolved one (pass `refl`).
const NEAR_MIRROR: f32 = 0.2;

// ------------------------------------------------------------------------------------------------ reflection resolve

// The specular lobe's distribution and visibility terms, as pathtrace.wgsl has them (`d_ggx`,
// `vis_smith_joint_approx`: GGX of Walter et al. 2007; the height-correlated Smith visibility of Heitz 2014 in Hammon's
// square-root-free form, GDC 2017), for the reflection resolve's weights.
fn d_ggx(a2: f32, noh: f32) -> f32 {
    let d = (noh * a2 - noh) * noh + 1.0;
    return a2 / (3.14159265 * d * d);
}

fn vis_smith(a2: f32, nov: f32, nol: f32) -> f32 {
    return 0.5 / max(mix(2.0 * nol * nov, nol + nov, sqrt(a2)), 1e-7);
}

fn oct_dec(u: u32) -> vec3<f32> {
    return oct_dec_f(unpack2x16snorm(u));
}

fn oct_dec_f(p: vec2<f32>) -> vec3<f32> {
    var n = vec3<f32>(p, 1.0 - abs(p.x) - abs(p.y));
    let t = max(-n.z, 0.0);
    n.x += select(t, -t, n.x >= 0.0);
    n.y += select(t, -t, n.y >= 0.0);
    return normalize(n);
}

fn oct_enc(n: vec3<f32>) -> vec2<f32> {
    let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
    if (n.z >= 0.0) { return p; }
    return (1.0 - abs(p.yx)) * select(vec2<f32>(-1.0), vec2<f32>(1.0), p >= vec2<f32>(0.0));
}

// The g-buffer (`gbuffer`), 8 bytes: octahedral normal (snorm16 x 2), view depth
// (0 = sky) and roughness (f16). The surface tests compare depths relatively (2-4 %), far coarser than f16. One fetch
// per tap for the specular filter and the history tests (it was 16 bytes, and roughness a second 16-byte fetch from the
// albedo / emission history): those passes are bandwidth-bound. `moves`: the surface is a moving object's and crossed
// a traced sample this frame (`stemporal`), kept in the roughness's sign (-1 - roughness), so the next frame knows what
// was in front of what it uncovers was moving (`judge`) and that a lock on it moved with it (`lock_carry`).
struct GB { n: vec3<f32>, depth: f32, rough: f32, moves: bool };

// The second word: view depth, roughness and `moves`.
fn gb_dr(depth: f32, rough: f32, moves: bool) -> u32 {
    return pack2x16float(vec2<f32>(min(depth, 6.0e4), select(rough, -1.0 - rough, moves)));
}

fn gb_pack(n: vec3<f32>, depth: f32, rough: f32, moves: bool) -> vec2<u32> {
    return vec2<u32>(pack2x16snorm(oct_enc(n)), gb_dr(depth, rough, moves));
}

fn gb_unpack(g: vec2<u32>) -> GB {
    let dr = unpack2x16float(g.y);
    let moves = dr.y < -0.5;
    return GB(oct_dec(g.x), dr.x, select(dr.y, -1.0 - dr.y, moves), moves);
}

const RESOLVE_N: u32 = 8u;

// Each traced pixel's specular reflection from its own and its neighbours' specular-lobe rays (Stachowiak 2015,
// Lumen's spatial reconstruction): a ray from neighbour j, re-aimed from this surface point at j's hit, counts with
// this pixel's BRDF over j's pdf, and the weighted mean times this pixel's specular albedo E is the estimate. The
// ratio cancels most of the pdf noise that a blur of the same samples keeps. Neighbours on another surface (depth,
// normal) don't count; the radius grows with roughness (mirror-like surfaces keep their own ray).
// w: the reflection's hit distance, weighted the same way (0: none), for the temporal pass's mirror-image
// reprojection. A pixel's own ray is one random direction of the lobe (or none, when it took the diffuse lobe), so
// its distance alone put the mirror image anywhere along the ray.
// ---- The light tiles: each 8 x 8 tile's pixels' reports made its list (pathtrace.wgsl "Light tiles": the lights
// reported, each once: index, reports; ascending; the 64th vec4 holds their number, 63 at most). A workgroup is a
// tile: the grid is the traced one shifted by L.lt.xy, another offset each frame, so tile borders do not stay put.
// (LT_LIST, LT_NONE: records.wgsl. A list is as long as a tile has pixels.)
var<workgroup> lt_keys: array<u32, 64>;
var<workgroup> lt_first: array<u32, 64>;
var<workgroup> lt_sg: array<u32, 16>;
var<workgroup> lt_any: u32;

@compute @workgroup_size(64)
fn light_tiles(
    @builtin(local_invocation_index) li: u32,
    @builtin(workgroup_id) wg: vec3<u32>,
    /* @sg-begin
    @builtin(subgroup_invocation_id) sg_lane: u32,
    @builtin(subgroup_id) sg_id: u32,
    @builtin(num_subgroups) sg_num: u32,
    @sg-end */
) {
    let gid = vec3<u32>(wg.x * 8u + (li & 7u), wg.y * 8u + (li >> 3u), 0u);
    let px = vec2<i32>(gid.xy) - vec2<i32>(L.lt.xy);
    var key = LT_NONE;
    if (px.x >= 0 && px.y >= 0 && px.x < i32(L.isz.x) && px.y < i32(L.isz.y)) {
        key = min(u32(light_rw[u32(px.y) * L.isz.x + u32(px.x)].w), LT_NONE);
    }
    let list = (wg.y * L.lt.w + wg.x) * LT_LIST;
    lt_keys[li] = key;
    /* @sg-begin
    let sg_has = subgroupAny(key != LT_NONE);
    if (sg_lane == 0u) { lt_sg[sg_id] = u32(sg_has); }
    workgroupBarrier();
    if (li == 0u) {
        var a = 0u;
        for (var s = 0u; s < sg_num; s++) { a |= lt_sg[s]; }
        lt_any = a;
    }
    @sg-end */
    // @nosg-begin
    workgroupBarrier();
    if (li < 8u) {
        var s8 = 0u;
        for (var k = 0u; k < 8u; k++) { s8 |= u32(lt_keys[li * 8u + k] != LT_NONE); }
        lt_sg[li] = s8;
    }
    workgroupBarrier();
    if (li == 0u) {
        lt_any = lt_sg[0] | lt_sg[1] | lt_sg[2] | lt_sg[3] | lt_sg[4] | lt_sg[5] | lt_sg[6] | lt_sg[7];
    }
    // @nosg-end
    if (workgroupUniformLoad(&lt_any) == 0u) {
        if (li == 0u) { light_lists[list + LT_LIST - 1u] = vec4<f32>(0.0); }
        return;
    }
    // Whether it is the first of the tile's reports of its light, and how many there are (four reports a step).
    var same = vec4<u32>(0u);
    var before = vec4<u32>(0u);
    let k0 = vec4<u32>(key);
    for (var j = 0u; j < 64u; j += 4u) {
        let eq = vec4<u32>(lt_keys[j], lt_keys[j + 1u], lt_keys[j + 2u], lt_keys[j + 3u]) == k0;
        same += vec4<u32>(eq);
        before += vec4<u32>(eq & (vec4<u32>(j, j + 1u, j + 2u, j + 3u) < vec4<u32>(li)));
    }
    let first = key != LT_NONE && before.x + before.y + before.z + before.w == 0u;
    lt_first[li] = u32(first);
    workgroupBarrier();
    // The first reports are the list: each after those of smaller keys.
    var less = vec4<u32>(0u);
    var all = vec4<u32>(0u);
    for (var j = 0u; j < 64u; j += 4u) {
        let f = vec4<u32>(lt_first[j], lt_first[j + 1u], lt_first[j + 2u], lt_first[j + 3u]);
        less += f * vec4<u32>(vec4<u32>(lt_keys[j], lt_keys[j + 1u], lt_keys[j + 2u], lt_keys[j + 3u]) < k0);
        all += f;
    }
    let at = less.x + less.y + less.z + less.w;
    if (first && at < LT_LIST - 1u) { light_lists[list + at] = vec4<f32>(f32(key), f32(same.x + same.y + same.z + same.w), 0.0, 0.0); }
    if (li == 0u) { light_lists[list + LT_LIST - 1u] = vec4<f32>(f32(min(all.x + all.y + all.z + all.w, LT_LIST - 1u)), 0.0, 0.0, 0.0); }
}

@compute @workgroup_size(8, 8, 1)
fn refl(@builtin(global_invocation_id) gid: vec3<u32>) {
    let iw = L.isz.x;
    let ih = L.isz.y;
    if (gid.x >= iw || gid.y >= ih) { return; }
    let i = gid.y * iw + gid.x;
    var outv = vec3<f32>(0.0);
    var rt = 0.0;
    let c0 = sample_px[i].color;
    let t = c0.w;
    let n0_raw = sample_px[i].normal.xyz;
    let anim0 = sample_px[i].albedo.w > 1.5 && t > 0.0;
    let n = normalize(n0_raw + vec3<f32>(1e-6));
    // (And a compact copy of the sample's surface for the diffuse filter's edge stops, `sb`, free until the upscaler:
    // normal, first-hit distance, negative on animated emitters. Here because this pass reads the sample whole: the
    // 80-byte samples cost the filter twice the bandwidth, and a pass of its own read them again, 0.18 ms.)
    sb[i] = vec4<f32>(n, select(t, -t, anim0));
    if (t > 0.0 && arrayLength(&refl_in) >= 2u * iw * ih) {
        let e = refl_in[i * 2u + 1u].rgb;
        if (any(e > vec3<f32>(0.0))) {
            let rough = max(sample_px[i].emit.w, 0.02);
            let a2 = rough * rough * rough * rough;
            let sp = sample_pos(i32(gid.x), i32(gid.y));
            let d = ray_dir(L.cur, sp.x, sp.y);
            let x = L.cur.pos.xyz + d * t;
            let v = -d;
            let nov = max(dot(n, v), 1e-4);
            let radius = clamp(rough * 24.0, 1.0, 10.0);
            let rot = f32((i * 2654435761u + L.size.z * 40503u) >> 8u) / 16777216.0 * 6.2831853;
            var sum = vec3<f32>(0.0);
            var wsum = 0.0;
            var tsum = 0.0;
            var twsum = 0.0;
            var own = vec3<f32>(0.0); // this pixel's specular share when its sample took the diffuse lobe
            for (var k = 0u; k <= RESOLVE_N; k++) {
                var q = vec2<i32>(gid.xy);
                if (k > 0u) {
                    // Vogel disk, rotated per pixel and frame.
                    let r = radius * sqrt((f32(k) - 0.5) / f32(RESOLVE_N));
                    let a = f32(k) * 2.3999632 + rot;
                    q += vec2<i32>(round(vec2<f32>(cos(a), sin(a)) * r));
                }
                if (q.x < 0 || q.y < 0 || q.x >= i32(iw) || q.y >= i32(ih)) { continue; }
                let j = u32(q.y) * iw + u32(q.x);
                let rj = refl_in[j * 2u];
                if (k == 0u && rj.w < 0.0) { own = rj.rgb; }
                if (rj.w <= 0.0) { continue; }
                var tj = t;
                if (k > 0u) { tj = sample_px[j].color.w; }
                if (k > 0u && (tj <= 0.0 || abs(tj - t) > 0.05 * t + 0.02)) { continue; }
                if (k > 0u && dot(normalize(sample_px[j].normal.xyz + vec3<f32>(1e-6)), n) < 0.9) { continue; }
                var l = oct_dec(bitcast<u32>(refl_in[j * 2u + 1u].w));
                let st = sample_px[j].spec.w;
                if (k > 0u && st > 0.0 && st < 1.0e3) {
                    // Re-aim at j's hit from this surface point (contact reflections).
                    let pjp = sample_pos(q.x, q.y);
                    let xj = L.cur.pos.xyz + ray_dir(L.cur, pjp.x, pjp.y) * tj;
                    l = normalize(xj + l * st - x);
                }
                let nol = dot(n, l);
                if (nol <= 0.0) { continue; }
                let h = normalize(v + l);
                let w = d_ggx(a2, max(dot(n, h), 0.0)) * vis_smith(a2, nov, nol) * nol / rj.w;
                if (!(w > 0.0) || non_finite(rj.rgb)) { continue; }
                sum += rj.rgb * w;
                wsum += w;
                if (st > 0.0 && st < 1.0e3) {
                    tsum += st * w;
                    twsum += w;
                }
            }
            if (wsum > 0.0) { outv = e * sum / wsum; } else { outv = own; }
            if (twsum > 0.0) { rt = tsum / twsum; }
        }
    }
    if (non_finite(outv)) { outv = vec3<f32>(0.0); }
    refl_res[i] = vec4<f32>(outv, select(0.0, rt, rt > 0.0 && rt < 1.0e3));
}

// Ceiling for one lighting sample: misc2.y display units at the current (auto) exposure.
fn sample_clamp() -> f32 {
    return L.misc2.y / max(exposure_scale(), 1e-8);
}

// The media between the camera and traced sample q's first hit (pathtrace.wgsl `media_composite`): their
// transmittance, which the sample's diffuse and specular lighting do not carry (it is applied where they are composed,
// after their histories and filters), and how much of the pixel is a medium that changes with time.
fn medium_tr(q: u32) -> f32 {
    return clamp(fract(sample_px[q].normal.w) * 2.0, 0.0, 1.0);
}
fn medium_share(q: u32) -> f32 {
    return floor(sample_px[q].normal.w) / 255.0;
}

fn sample_color(q: u32) -> vec3<f32> {
    return (sample_diffuse(q) + sample_specular(q)) * medium_tr(q) + sample_emission(q);
}

// The traced sample under an output pixel (nearest by the pixels' centres).
fn sample_under(x: u32, y: u32) -> u32 {
    let sx = min(u32((f32(x) + 0.5) * f32(L.isz.x) / f32(L.size.x)), L.isz.x - 1u);
    let sy = min(u32((f32(y) + 0.5) * f32(L.isz.y) / f32(L.size.y)), L.isz.y - 1u);
    return sy * L.isz.x + sx;
}

// Position of traced sample (qx, qy), in output pixels: every sample of a frame has the frame's jitter.
fn sample_pos(qx: i32, qy: i32) -> vec2<f32> {
    return (vec2<f32>(f32(qx), f32(qy)) + L.jit.xy) * vec2<f32>(f32(L.size.x) / f32(L.isz.x), f32(L.size.y) / f32(L.isz.y));
}


// Previous-frame pixel position of world point p (x < 0: behind the previous camera).
fn prev_pixel(p: vec3<f32>) -> vec3<f32> {
    let d = p - L.prev.pos.xyz;
    let z = dot(d, L.prev.fwd.xyz);
    if (z <= 1e-4) { return vec3<f32>(-1.0, -1.0, 0.0); }
    let px = dot(d, L.prev.right.xyz) / (z * L.prev.pos.w * L.prev.fwd.w);
    let py = dot(d, L.prev.up.xyz) / (z * L.prev.pos.w);
    return vec3<f32>((px * 0.5 + 0.5) * f32(L.size.x) - 0.5, (0.5 - py * 0.5) * f32(L.size.y) - 0.5, z);
}

// The same in this frame.
fn cur_pixel(p: vec3<f32>) -> vec3<f32> {
    let d = p - L.cur.pos.xyz;
    let z = dot(d, L.cur.fwd.xyz);
    if (z <= 1e-4) { return vec3<f32>(-1.0, -1.0, 0.0); }
    let px = dot(d, L.cur.right.xyz) / (z * L.cur.pos.w * L.cur.fwd.w);
    let py = dot(d, L.cur.up.xyz) / (z * L.cur.pos.w);
    return vec3<f32>((px * 0.5 + 0.5) * f32(L.size.x) - 0.5, (0.5 - py * 0.5) * f32(L.size.y) - 0.5, z);
}

fn camera_moves() -> bool {
    return any(L.cur.pos != L.prev.pos) || any(L.cur.fwd != L.prev.fwd) || any(L.cur.right != L.prev.right) || any(L.cur.up != L.prev.up);
}

// The world point camera c sees at output position e (pixel edges: sample_pos's) at view depth z (0: the sky, as far
// as compose puts it).
fn view_point(c: Cam, e: vec2<f32>, z: f32) -> vec3<f32> {
    let dir = ray_dir(c, e.x, e.y);
    return c.pos.xyz + dir * select(1.0e6, z / max(dot(dir, c.fwd.xyz), 1e-6), z > 0.0);
}

// ------------------------------------------------------------------------------------------------ diffuse, traced grid
// The diffuse irradiance (diffuse lighting / albedo) is accumulated (`dtemporal`) and filtered (`atrous*`) on the traced
// grid; `compose` remodulates it by each sample's own albedo.

// The previous frame's surface at its traced pixel (tx, ty) is this one (previous-view depth z, normal n; t = 0: sky).
fn same_surface(tx: i32, ty: i32, z: f32, n: vec3<f32>, t: f32) -> bool {
    return same_surface_n(tx, ty, z, n, t, 0.8);
}

// same_surface with the normals' least cosine `ncos`.
fn same_surface_n(tx: i32, ty: i32, z: f32, n: vec3<f32>, t: f32, ncos: f32) -> bool {
    let raw = gbuffer[last_half(u32(ty) * L.isz.z + u32(tx))];
    let depth = unpack2x16float(raw.y).x;
    if (t > 0.0) {
        if (depth <= 0.0 || abs(depth - z) >= 0.04 * z + 0.002) { return false; }
        return dot(oct_dec(raw.x), n) > ncos;
    }
    return depth == 0.0;
}

fn vec4_lane(v: vec4<f32>, idx: i32) -> f32 {
    if (idx == 0) { return v.x; }
    if (idx == 1) { return v.y; }
    if (idx == 2) { return v.z; }
    return v.w;
}

fn pow8_pos(x: f32) -> f32 {
    var p = x * x;
    p *= p;
    return p * p;
}

fn pow32_pos(x: f32) -> f32 {
    var p = x * x;
    p *= p;
    p *= p;
    p *= p;
    return p * p;
}

fn pow64_pos(x: f32) -> f32 {
    let p32 = pow32_pos(x);
    return p32 * p32;
}

// History length (frames) from which `dtemporal` reprojects the pixel's centre instead of its jittered sample.
const HIST_CENTRE: f32 = 16.0;
// Diffuse history length from which the firefly cut stops (dtemporal).
const FIREFLY_FRAMES: f32 = 16.0;
// The specular history's length from which it is resampled with the sharper kernel in motion (`catrom`).
const SPEC_CATROM_FROM: f32 = 8.0;

// The Catmull-Rom kernel's four weights along one axis, for the pixels at -1, 0, 1 and 2 of a position f past pixel 0.
fn catrom(f: f32) -> vec4<f32> {
    return vec4<f32>(f * (-0.5 + f * (1.0 - 0.5 * f)), 1.0 + f * f * (-2.5 + 1.5 * f), f * (0.5 + f * (2.0 - 1.5 * f)), f * f * (-0.5 + 0.5 * f));
}

// ---- The response of the histories: how long a pixel's history may be, and how it follows the lighting.
// (Written 2026-11; docs/RUNTIME.md "The temporal response of the live denoiser". Sources are named where a rule
// rests on one, and only texts that were opened for this work: Schied, Peters and Dachsbacher 2018, "Gradient
// Estimation for Real-Time Adaptive Temporal Filtering"; Karis 2014, "High-Quality Temporal Supersampling",
// SIGGRAPH Advances in Real-Time Rendering course slides; Stachowiak 2015, "Stochastic Screen-Space Reflections",
// same course, slides and notes; the NIST/SEMATECH e-Handbook of Statistical Methods, § 6.3.2.4, "EWMA Control
// Charts". The rest is this project's own.)
//
// Within the frame's bound (`L.misc.y`) a history's length is the pixel's own:
// - In motion. A history that moves over the grid is resampled bilinearly every frame, and each resampling blurs it
//   (Karis 2014, slide 47, "reprojection diffusion": reduce the feedback when reprojecting off the pixel). A
//   bilinear tap at a fraction f of a pixel is a two-point kernel of variance f (1 - f) pixels^2, so a history n
//   frames long has been blurred by about n times that; `moving_frames` bounds n so that the blur stays under a
//   variance budget, with f (1 - f) taken at the pixel's speed (its upper envelope beyond half a pixel a frame, so
//   the bound does not come and go with the fraction).
// - On animated shading: ANIM_FRAMES.
// - While the scene's lighting changes (`L.mode.z`), by a change chart per pixel, and a drift:
//   The renderer cannot re-trace last frame's path with last frame's random numbers, so the temporal gradient of
//   Schied et al. 2018 is not to be had; a difference of two independent one-sample estimates carries both their
//   variances (their § 3.2). What is to be had is each frame's sample against the pixel's own history. That is the
//   setting of a control chart: a stream of noisy readings whose mean may shift, watched by an exponentially
//   weighted moving average of the readings, which signals when it leaves a band of k of its own standard
//   deviations (NIST e-Handbook § 6.3.2.4, which credits the chart to Roberts 1959).
//   - The reading is not the sample but its share against the history, s / (s + h') per channel (`chart_share`): 0
//     for a dark sample, about a half for one at the history's level, towards 1 for one far above. A path-traced
//     sample is heavy-tailed (most are dark, a few carry the light), and a chart on the samples themselves reads
//     every run of dark ones as the light having gone. A share is bounded, so one sample moves the chart by a
//     bounded step however bright it is, and the chart counts how many samples changed sides, not by how much.
//   - Its residual is taken from the pixel's own running mean of that share (the level: about a half on a steadily
//     lit pixel, near 0 on one lit by rare bright samples), so every pixel's residual has mean 0 while its lighting
//     holds, whatever its surface, shadow edges or noise are. Residuals of different pixels can then be pooled.
//   - Pooled, because one pixel's few frames prove nothing: each frame the average is read from the pixel where
//     this one was and four at distance sqrt 5 around it (`chart_tap`), averaged, and this frame's residual added
//     with weight CHART_A. That recursion spreads over a few pixels' radius and CHART_A^-1 frames: about 250
//     residuals stand behind a pooled value, where one pixel's own average has 15 (the pooled value's deviation,
//     measured on white residuals: 0.063 of one residual's, CHART_SD; 0.073 without the pixel's own tap). The
//     pooled value is read before this frame's residual is added: the test lags a frame, and is on four times as
//     many samples.
//   - The band: CHART_K deviations of the pooled value, the residuals' own mean square pooled the same way standing
//     in for their variance (a bright sample is in the residual and in the mean square alike), and never less than
//     CHART_FLOOR. (K is 3.5 and not the handbook's usual 3: the residuals are not white. A bright sample raises
//     the history it is measured against, and the samples after it read low until it has faded.)
//   - The response is Schied et al.'s (eq. 15): the blend weight a becomes a + drop (1 - a), `drop` rising from 0 at
//     the band to 1 at 1 + CHART_GAIN^-1 bands (`chart_drop`). The history's length is what that weight leaves, so
//     the frames after it are plain accumulation from the shorter history. The level starts again with the history
//     (its weight is the history's, CHART_LEVEL frames at most), and a history of a frame or two is no level to
//     compare with: its residual counts by CHART_MATURE.
//   - In colour: the chart is kept per channel, and the largest channel's deviation decides. A red light switched
//     off next to a white one moves the red channel's share by far more than the luminance.
//   - The drift. A chart whose level follows the history sees a change and then gets used to it: under a light that
//     falls a little every frame (a dusk) the shares settle at a lower level, the residuals return to 0, and the
//     history trails the light by its whole length for as long as the fall lasts (the model: 2.4 times the light
//     after 170 frames of a fall of 2.6 % a frame under a bound of 24 frames; bench-window's tokyo-dusk under 48:
//     the city's diffuse light 3.5 times the held frame's). What does not get used to it is the plain relative
//     residual (l - h) / h of the luminance: its mean is 0 for a history that is the samples' mean, whatever their
//     distribution, and minus the lag for one that trails. It is pooled as the chart's average is, each pixel's
//     weighted by 1 / (1 + cv^2), cv its samples' own relative deviation (from the luminance moments; a pixel lit
//     by rare bright samples has a large one and counts for little, and its residual is bounded above by
//     DRIFT_CLIP besides, which is where a bounded mean of a skewed sample is biased: on such pixels the drift is
//     blind, and says so). The response is not to shorten the history but to move it: each frame the history (and
//     its moments) is scaled by 1 + DRIFT_GAIN x the pooled residual, less what the pixel's noise allows the
//     pooled value to be by chance (DRIFT_ALLOW of its deviations, DRIFT_ALLOW_UP above, where a sample's tail
//     is). A proportional correction on a pooled error: it takes the lag out and leaves the noise of a full
//     history, where a shorter history took the lag out by letting the noise in. The same factor goes to the
//     specular history of a rough surface (`stemporal`).
//   The constants are from a model of these rules on synthetic samples (tools/chart-model.py: a grid of pixels;
//   steady, exponential, one bright sample in 10 and in 100, a steady half with rare bright ones), then set on the
//   benches (docs/RUNTIME.md has the tables). In the model (frame bound 24), the mean of the histories over the
//   truth 2 / 4 / 8 / 16 frames after the light fell to 1/13: 7.6 / 1.00 / 1.00 / 1.00 on steady samples, 12.0 /
//   0.99 / 0.99 / 1.01 on exponential ones; halved: 1.90 / 1.48 / 1.01 / 1.00 and 1.92 / 1.80 / 1.20 / 1.04; under
//   a fall of 2.6 % a frame, after 170 frames: 1.13 and 1.28 (without the drift 2.41 and 2.21), a steady half with
//   one bright sample in 10: 1.49 (2.41), one bright sample in 10 alone: 2.25 (as without); with nothing changing
//   the histories kept 24.0 of 24 frames and their mean within 0.5 % on every kind but the last (1.8 % low), and
//   histories that started again (a surface uncovered) were 14 to 16 frames long after 16. What was tried and
//   dropped there: letting the chart's average give up the share it was acted on (the response stalled at partial
//   drops), a level that does not follow the history (false signals on exponential samples, 0.2 % of pixels a
//   frame), a level that counts a history's first share (every history that started again read its next frames as
//   the light having fallen: 1.3 frames long after 8), a floor of 0.025 (a steady pixel with rare bright samples
//   signalled on 1.4 % of pixels a frame), shortening the history by the drift instead of moving it (under a fall of
//   0.7 % a frame, steady samples: 1.10 of the light on 14 frames for 1.07 on 48), and a drift not weighted by the pixels' noise (it darkened pixels lit by
//   rare samples by a fifth).
//   The chart's and the drift's state lasts in `diffuse_fast` (per traced sample, eight bits each, rounded at
//   random so that a weight below a step still moves it in the mean: x the level's three channels and the drift; y
//   the residual average's three channels and the root of the mean square) and is kept up whether or not the
//   lighting changes, so that it is warm when it does. With `L.mode.z` 0 nothing responds: the history is the
//   plain mean of its frames.
// The specular history has the same chart on one channel (the mean of the three, `stemporal`), in `diffuse_mom`.z.

// The blur a moving history may have gathered, as a variance (previous traced pixels^2): diffuse irradiance (64
// frames at half a pixel a frame and faster), and the specular history (32 frames).
// The bound trades blur for noise, and which costs more depends on the scene and on how long the motion lasts; what
// a reflection needs in a move of the camera is not this bound but the parallax's (`stemporal`). Measured on the
// integrated tree, 2026-11-24, bench-ghosting --quick (Bistro night; excess dE over the settled frame: mid-turn,
// mid-strafe, half a second after turning back, after strafing back, 0.1 s after a stop), with the parallax bound
// as it is, for budgets of 8 and 8, 16 and 8, 16 and 16: 0.89 / 1.42 / 1.12 / 1.21 / 1.33, 0.87 / 1.39 / 1.13 /
// 1.22 / 1.31, 0.88 / 1.39 / 1.14 / 1.22 / 1.31 (the previous release: 0.85 / 1.60 / 1.13 / 1.25 / 1.34; these
// with rough surfaces still held to their neighbourhood in a move, which was then dropped for its cost: the last
// figure is 1.36 now). And
// bench-window's rooms-turn (768 lamps, a 24-frame turn out of a settled view) in the tree before it had specular
// light, dE to offline at the last moving frame for a diffuse budget of 4 / 8 / none: 2.23 / 2.12 / 1.99: a turn
// that short gathers little blur, and a history cut for it is that much noisier for seconds. (Not 4 for another
// reason too: its 16 frames are FIREFLY_FRAMES and HIST_CENTRE, and a history held at exactly their threshold
// falls to either side of it by rounding.)
const MOVE_BLUR: f32 = 16.0;
const SPEC_MOVE_BLUR: f32 = 8.0;
// Frames of history on animated shading.
const ANIM_FRAMES: f32 = 4.0;
// The change chart. CHART_A: the weight of a frame's residual in the pooled average. CHART_SD: the pooled average's
// standard deviation, in deviations of one residual (see above). CHART_K: the band, in deviations. CHART_FLOOR: the
// least deviation of the pooled share that counts. CHART_GAIN: `drop` per band beyond the band. CHART_MATURE: the
// history length from which a pixel's residual counts in full (a history of a frame or two is no level to compare
// with). CHART_LEVEL: the frames the level averages over at most. CHART_CHANNEL: the share of the history's
// luminance added to each channel's own level in the share's denominator, so that a channel the light has next to
// none of does not read its own noise as change. CHART_DARK: the light (display units at the current exposure)
// below which a change is none.
const CHART_A: f32 = 0.125;
const CHART_SD: f32 = 0.063;
const CHART_K: f32 = 3.5;
const CHART_FLOOR: f32 = 0.04;
const CHART_GAIN: f32 = 2.0;
const CHART_MATURE: f32 = 4.0;
const CHART_LEVEL: f32 = 32.0;
const CHART_CHANNEL: f32 = 0.25;
const CHART_DARK: f32 = 1.0e-3;
// The drift. DRIFT_GAIN: the share of the pooled relative residual taken out of the history a frame. DRIFT_ALLOW,
// DRIFT_ALLOW_UP: what of it is the noise's, in deviations of the pooled value, below and above (a sample's
// distribution has its tail above). DRIFT_CLIP: the most a sample's relative residual counts for.
const DRIFT_GAIN: f32 = 0.25;
const DRIFT_ALLOW: f32 = 2.0;
const DRIFT_ALLOW_UP: f32 = 4.0;
const DRIFT_CLIP: f32 = 7.0;

// The most frames a history moving `speed` pixels a frame over its grid may hold for its blur to stay under `blur`.
fn moving_frames(speed: f32, blur: f32) -> f32 {
    let f = min(speed, 0.5);
    return blur / max(f * (1.0 - f), 1.0e-6);
}

// The four pixels the chart's average is pooled from, around where the pixel was: a quarter turn apart at distance
// sqrt 5, mirrored every other frame (the recursion's reach is then the same along both diagonals).
fn chart_tap(k: i32) -> vec2<i32> {
    var o = vec2<i32>(-2, -1);
    if (k == 1) { o = vec2<i32>(1, -2); }
    if (k == 2) { o = vec2<i32>(2, 1); }
    if (k == 3) { o = vec2<i32>(-1, 2); }
    if ((L.size.z & 1u) == 1u) { o.x = -o.x; }
    return o;
}

// A sample's share against the history h (`level`: the history's own, luminance or mean), per channel.
fn chart_share(s: vec3<f32>, h: vec3<f32>, level: f32) -> vec3<f32> {
    return s / (s + h + vec3<f32>(CHART_CHANNEL * level + CHART_DARK / max(exposure_scale(), 1.0e-8)));
}

// The weight of this frame's share in the level, the history `frames` long with it: the level is the mean of the
// shares since the history started, but for the first (a share against no history is 1 whatever the light: counted,
// every history that started again read its next frames as the light having fallen, and started again: in the
// model 14 to 23 % of such pixels signalled a frame and their histories were 1.3 frames long after 8).
fn chart_level_weight(frames: f32) -> f32 {
    return 1.0 / clamp(frames - 1.0, 1.0, CHART_LEVEL);
}

fn chart_mature(frames: f32) -> f32 {
    return clamp((frames - 1.0) / (CHART_MATURE - 1.0), 0.0, 1.0);
}

// The share of the history a pooled residual average `dev` (its size) takes, `spread` the pooled mean square: none
// within the band, all of it from 1 + 1 / CHART_GAIN bands on.
fn chart_drop(dev: f32, spread: f32) -> f32 {
    return clamp((dev / max(CHART_K * CHART_SD * sqrt(max(spread, 0.0)), CHART_FLOOR) - 1.0) * CHART_GAIN, 0.0, 1.0);
}

// Three numbers in 0 .. 1 for sample q this frame, to round the chart's level at random.
fn chart_dither(q: u32) -> vec3<f32> {
    let k = q * 2654435761u + L.size.z * 40503u;
    return vec3<f32>(f32((k * 3u) >> 8u), f32((k * 5u + 0x9e3779b9u) >> 8u), f32((k * 7u + 0x3c6ef372u) >> 8u)) / 16777216.0;
}

// Diffuse temporal accumulation on the traced grid: the sample's irradiance (diffuse lighting / albedo) blended into
// the previous traced grid's history at its reprojected position (motion vectors for moving objects), with its
// moments (variance for the denoiser, firefly and change tests). Writes the denoiser input (fb, traced grid).
@compute @workgroup_size(8, 8, 1)
fn dtemporal(@builtin(global_invocation_id) gid: vec3<u32>) {
    let iw = L.isz.x;
    let ih = L.isz.y;
    if (gid.x >= iw || gid.y >= ih) { return; }
    let q = gid.y * iw + gid.x;
    let c0 = sample_px[q].color;
    let a0 = sample_px[q].albedo;
    let t = c0.w;
    let n = normalize(sample_px[q].normal.xyz + vec3<f32>(1e-6));
    let anim = a0.w > 1.5 || (a0.w > 1.1 && camera_moves());
    let sp = sample_pos(i32(gid.x), i32(gid.y));
    let dir = ray_dir(L.cur, sp.x, sp.y);
    let p = select(L.cur.pos.xyz + dir * 1.0e6, L.cur.pos.xyz + dir * t, t > 0.0);
    var d_raw = c0.rgb / max(L.misc2.w, 1.0);
    if (non_finite(d_raw)) { d_raw = vec3<f32>(0.0); }
    let cl_d = sample_clamp();
    let ld_raw = lum(d_raw);
    if (ld_raw > cl_d) { d_raw *= cl_d / ld_raw; }
    var irr = d_raw / max(a0.rgb, vec3<f32>(0.02));
    var l = lum(irr);
    var hd = vec4<f32>(0.0);
    var hm = vec4<f32>(0.0);
    // (For the response below: how far the pixel's centre moved over the previous traced grid this frame, in its
    // pixels; the history tap that counts most, -1: none; and the previous grid's pixel the history was read around.)
    var speed = 0.0;
    var near_tap = -1;
    var around = vec2<i32>(0);
    let ps = vec2<i32>(L.isz.zw);
    if (L.size.w == 0u && ps.x > 0) {
        let mv = motion_in[q];
        let pp = prev_pixel(p + select(vec3<f32>(0.0), mv.xyz, mv.w > 0.5 && t > 0.0));
        if (pp.z > 0.0) {
            // Where the jittered sample itself was: resampled bilinearly at a random sub-pixel offset every frame, a
            // blur that denoises a young history but grows with it (light bled from lit surfaces into the shadow next
            // to them, and the steep glow of a small lamp on a wall flattened: Bistro's lantern-lit facade 31 m away
            // read 0.46 of the offline radiance; Bistro / Zero Day ΔE rose from 64 to 256 frames). From HIST_CENTRE
            // frames on, the history is fetched where this pixel's centre was (moved by the sample's motion).
            let osz = vec2<f32>(f32(L.size.x), f32(L.size.y));
            var tc = (pp.xy + 0.5) * vec2<f32>(ps) / osz - 0.5;
            let centre = (vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5) * osz / vec2<f32>(L.isz.xy) - 0.5;
            let tcc = (centre + pp.xy - (sp - 0.5) + 0.5) * vec2<f32>(ps) / osz - 0.5;
            let jc = clamp(vec2<i32>(round(tcc)), vec2<i32>(0), ps - 1);
            // Holding still the centre lands on one history pixel exactly, whose stored normal is another jittered
            // sample's: on normal-mapped stones and facade detail it often missed 0.8 and the history restarted
            // (Bistro's street and facades at 256 frames held 8-30). The centre fetch takes 0.5 (depth unchanged).
            let centred = diffuse_hist[last_half(u32(jc.y * ps.x + jc.x))].w >= HIST_CENTRE;
            if (centred) { tc = tcc; }
            // (Nothing moved and the grid is the same one: exactly none, not the reprojection's rounding.)
            if (camera_moves() || (mv.w > 0.5 && t > 0.0) || any(ps != vec2<i32>(L.isz.xy))) { speed = length(tcc - vec2<f32>(f32(gid.x), f32(gid.y))); }
            around = vec2<i32>(round(tc));
            let x0 = i32(floor(tc.x));
            let y0 = i32(floor(tc.y));
            let f = tc - floor(tc);
            var wsum = 0.0;
            var most = 0.0;
            for (var k = 0; k < 4; k++) {
                let tx = x0 + (k & 1);
                let ty = y0 + (k >> 1u);
                if (tx < 0 || ty < 0 || tx >= ps.x || ty >= ps.y || !same_surface_n(tx, ty, pp.z, n, t, select(0.8, 0.5, centred))) { continue; }
                let bw = select(1.0 - f.x, f.x, (k & 1) == 1) * select(1.0 - f.y, f.y, (k >> 1u) == 1);
                let j = u32(ty * ps.x + tx);
                hd += diffuse_hist[last_half(j)] * bw;
                hm += diffuse_mom[last_half(j)] * bw;
                wsum += bw;
                if (bw > most) {
                    most = bw;
                    near_tap = i32(j);
                }
            }
            if (wsum > 1e-3) {
                hd /= wsum;
                hm /= wsum;
            } else {
                hd = vec4<f32>(0.0);
                hm = vec4<f32>(0.0);
            }
            // In motion a bilinear tap blurs the history a little every frame. A history old enough to be fetched at
            // its centre, whose 4 x 4 pixels around (less the corners) all show this surface, is resampled with the
            // Catmull-Rom kernel instead and held within the range of the four pixels around the position (the
            // kernel's negative lobes ring at a steep edge). Its length and its moments stay the bilinear ones.
            if (centred && speed > 0.0 && wsum > 0.999 && hd.w > 0.0) {
                let wx = catrom(f.x);
                let wy = catrom(f.y);
                var whole = true;
                var cs = vec3<f32>(0.0);
                var cw = 0.0;
                var lo = vec3<f32>(1.0e30);
                var hi = vec3<f32>(-1.0e30);
                for (var k = 0; k < 16; k++) {
                    let i = k % 4;
                    let j = k / 4;
                    if (!whole || ((i == 0 || i == 3) && (j == 0 || j == 3))) { continue; }
                    let tx = x0 + i - 1;
                    let ty = y0 + j - 1;
                    if (tx < 0 || ty < 0 || tx >= ps.x || ty >= ps.y || !same_surface_n(tx, ty, pp.z, n, t, 0.5)) { whole = false; continue; }
                    let v = diffuse_hist[last_half(u32(ty * ps.x + tx))].rgb;
                    let w_ij = vec4_lane(wx, i) * vec4_lane(wy, j);
                    cs += v * w_ij;
                    cw += w_ij;
                    if ((i == 1 || i == 2) && (j == 1 || j == 2)) {
                        lo = min(lo, v);
                        hi = max(hi, v);
                    }
                }
                if (whole && cw > 0.5) { hd = vec4<f32>(clamp(cs / cw, lo, hi), hd.w); }
            }
            if (non_finite(hd.rgb) || non_finite(hm.xyz)) {
                hd = vec4<f32>(0.0);
                hm = vec4<f32>(0.0);
            }
            if (hd.w <= 0.0) { near_tap = -1; }
        }
    }
    // ---- How long this pixel's history may be, and how it follows a change of the lighting ("The response of the
    // histories" above).
    // The change chart's state where this pixel was: its level at the history tap that counts most, the pooled
    // residual and its mean square from that tap and four pixels around (`chart_tap`).
    var level = vec3<f32>(0.0);
    var pooled = vec3<f32>(0.0);
    var spread = 0.0;
    var drift = 0.0;
    if (near_tap >= 0) {
        let own = diffuse_fast[last_half(u32(near_tap))];
        let l0 = unpack4x8snorm(own.x);
        level = l0.xyz * (127.0 / 255.0) + 0.5;
        drift = l0.w;
        let e0 = unpack4x8snorm(own.y);
        pooled = e0.xyz;
        spread = e0.w * e0.w;
        var taps = 1.0;
        for (var k = 0; k < 4; k++) {
            let c = around + chart_tap(k);
            if (c.x < 0 || c.y < 0 || c.x >= ps.x || c.y >= ps.y) { continue; }
            let tap = diffuse_fast[last_half(u32(c.y * ps.x + c.x))];
            let e = unpack4x8snorm(tap.y);
            pooled += e.xyz;
            spread += e.w * e.w;
            drift += unpack4x8snorm(tap.x).w;
            taps += 1.0;
        }
        pooled /= max(taps, 1.0);
        spread /= max(taps, 1.0);
        drift *= 0.5 / max(taps, 1.0);
    }
    // The drift ("The response of the histories"): what the pooled relative residual says the history is off by,
    // less what the pixel's own noise allows it to be, taken out of the history at DRIFT_GAIN a frame. The
    // luminance moments go with it.
    let cv2 = max(hm.y / max(hm.x * hm.x, 1.0e-12) - 1.0, 0.0);
    let trust = 1.0 / (1.0 + cv2);
    var drifted = 1.0;
    if (L.mode.z != 0u && !anim) {
        let allow = select(DRIFT_ALLOW, DRIFT_ALLOW_UP, drift > 0.0) * CHART_SD * trust * sqrt(cv2);
        drifted = 1.0 + DRIFT_GAIN * sign(drift) * max(abs(drift) - allow, 0.0) / max(trust, 0.5);
        hd = vec4<f32>(hd.rgb * drifted, hd.w);
        hm = vec4<f32>(hm.x * drifted, hm.y * drifted * drifted, hm.z, hm.w);
    }
    let cap = min(select(L.misc.y, min(L.misc.y, ANIM_FRAMES), anim), moving_frames(speed, MOVE_BLUR));
    var m1 = hm.x;
    var m2 = hm.y;
    let sd = sqrt(max(m2 - m1 * m1, 0.0));
    if (hd.w >= 4.0 && hd.w < FIREFLY_FRAMES) {
        // Firefly, while the history is young (after a disocclusion or a lighting change): a sample moves the pixel by
        // (l - mean) / frames; cut only what would show as a sparkle (more than half the mean above it). Not from
        // FIREFLY_FRAMES on: histories are capped while the view moves or the lighting changes, so a cut tied to the frame count
        // kept clipping the rare bright samples of small strong lights for good. Bistro crowd at 10 s, held: diffuse
        // 0.70 of our offline render with it, 0.82 without; moving ΔE 15.3 -> 12.9.
        let hi = m1 + 4.0 * sd + 0.5 * m1 * hd.w + 1e-4;
        if (l > hi) { irr *= hi / l; l = hi; }
    }
    // This frame's sample against the history, per channel, as a share (`chart_share`), and its residual from the
    // level: by how much more or less of the light the sample holds than this pixel's samples usually do.
    let hist = max(hd.rgb, vec3<f32>(0.0));
    let hist_l = lum(hist);
    let share = chart_share(max(irr, vec3<f32>(0.0)), hist, hist_l);
    let res = (share - level) * chart_mature(hd.w);
    // (The relative residual, for the drift: bounded above, weighted by how far the pixel's samples can be trusted.)
    let rel = clamp((l - hist_l) / (hist_l + CHART_DARK / max(exposure_scale(), 1.0e-8)), -1.0, DRIFT_CLIP) * chart_mature(hd.w) * trust;
    // The response: only while the scene's lighting changes, and not on animated shading (a few frames already).
    var drop = 0.0;
    if (L.mode.z != 0u && !anim) { drop = chart_drop(max(max(abs(pooled.x), abs(pooled.y)), abs(pooled.z)), spread); }
    // (Schied et al. 2018, eq. 15: the blend weight is the plain one, moved towards 1 by the share of the history the
    // change takes.)
    let plain = 1.0 / max(min(hd.w + 1.0, cap), 1.0);
    let a = plain + drop * (1.0 - plain);
    let count = 1.0 / a;
    // (z: the drift's factor this frame, for `stemporal`, which then puts its own chart there.)
    let mom = vec4<f32>(mix(m1, l, a), mix(m2, l * l, a), drifted, 1.0);
    let d = mix(hd.rgb, irr, a);
    diffuse_hist[this_half(q)] = vec4<f32>(d, count);
    diffuse_mom[this_half(q)] = mom;
    // The chart's state: the level follows the history (it starts again with it); the pooled averages take this
    // frame's residual. (None on animated shading or the sky.)
    let level_now = mix(level, share, chart_level_weight(count));
    var e_now = vec4<f32>(0.0);
    var drift_now = 0.0;
    if (!anim && t > 0.0) {
        e_now = vec4<f32>(mix(pooled, res, CHART_A), sqrt(mix(spread, max(max(res.x * res.x, res.y * res.y), res.z * res.z), CHART_A)));
        // (Less what a signal of the chart has just acted on: the history it leaves is of this frame, and a drift
        // read before it would be taken out again, an overshoot of a few per cent after a lamp came on.)
        drift_now = clamp(mix(drift, rel, CHART_A), -0.5, 0.5) * (1.0 - drop);
    }
    // (Eight bits each, rounded at random: the level about a half, the drift doubled.)
    let dither = (vec4<f32>(chart_dither(q), fract(chart_dither(q).x * 7.0 + 0.37)) - 0.5) / 127.0;
    diffuse_fast[this_half(q)] = vec2<u32>(pack4x8snorm(vec4<f32>((level_now - 0.5) * (255.0 / 127.0), 2.0 * drift_now) + dither), pack4x8snorm(e_now));
    // Denoiser input; w = variance of the accumulated mean luminance (its noise estimate).
    fb[q] = vec4<f32>(max(d, vec3<f32>(0.0)), max(mom.y - mom.x * mom.x, 0.0) / max(count, 1.0));
}

// A traced sample's surface (`dtemporal` copies it to sb): normal, first-hit distance (0 = sky).
fn traced_surface(q: u32) -> vec4<f32> {
    let v = sb[q];
    return vec4<f32>(v.xyz, abs(v.w));
}

// ------------------------------------------------------------------------------------------------ denoise

// Diffuse: edge-avoiding a-trous on demodulated irradiance, luminance edge-stop scaled by the pixel's temporal
// standard deviation (SVGF). Stage 0 reads the temporal output; odd stages read fa / write fb, even stages read fb /
// write fa. The last stage adds the denoised specular and the directly seen emission back (result in fa).
fn read_stage(stage: u32, q: u32) -> vec4<f32> {
    if (stage == 0u) { return fb[q]; }
    if ((stage & 1u) == 1u) { return fa[q]; }
    return fb[q];
}

fn write_stage(stage: u32, i: u32, v: vec4<f32>) {
    if ((stage & 1u) == 1u) { fb[i] = v; } else { fa[i] = v; }
}


// `max_noise`: a stage runs where the accumulated mean is still noisier than that (relative); `max_count`: history
// length above which wider stages (`stage >= 2`) skip immediately without touching `sb` or neighbour taps.
fn atrous_w1d(ad: i32) -> f32 {
    if (ad == 0) { return 0.375; }
    if (ad == 1) { return 0.25; }
    return 0.0625;
}

fn atrous_gated(gid: vec3<u32>, stage: u32, step: i32, max_noise: f32, max_count: f32) {
    let w = L.isz.x;
    let h = L.isz.y;
    if (stage < 2u && (gid.x >= w || gid.y >= h)) { return; }
    let in_bounds = gid.x < w && gid.y < h;
    var i = 0u;
    var c = vec4<f32>(0.0);
    var count = 0.0;
    var li = 0.0;
    var need = false;
    if (in_bounds) {
        i = gid.y * w + gid.x;
        c = read_stage(stage, i);
        count = diffuse_hist[this_half(i)].w;
        if (count < max_count) {
            let strength = L.misc2.x / sqrt(max(count, 1.0));
            if (strength >= 0.02) {
                li = lum(c.rgb);
                if (count < 4.0 || sqrt(max(c.w, 0.0)) > max_noise * max(li, 1e-4)) {
                    need = sb[i].w >= 0.0;
                }
            }
        }
    }
    /* @sg-begin
    if (stage >= 2u && subgroupAll(!need)) {
        if (in_bounds) { write_stage(stage, i, c); }
        return;
    }
    @sg-end */
    if (!in_bounds) { return; }
    if (!need) { write_stage(stage, i, c); return; }
    let irr = c.rgb;
    let g = traced_surface(i);
    var lmean = 0.0;
    var vmean = 0.0;
    var nmean = 0.0;
    for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
            let qx = i32(gid.x) + dx * step;
            let qy = i32(gid.y) + dy * step;
            if (qx < 0 || qy < 0 || qx >= i32(w) || qy >= i32(h)) { continue; }
            let cq = read_stage(stage, u32(qy) * w + u32(qx));
            lmean += lum(cq.rgb);
            vmean += max(cq.w, 0.0);
            nmean += 1.0;
        }
    }
    lmean = max(lmean / max(nmean, 1.0), 0.0);
    vmean /= max(nmean, 1.0);
    var sd = sqrt(max(max(c.w, 0.0), vmean));
    if (count < 4.0) { sd = max(sd, lmean); }
    let inv_z = 1.0 / (0.02 * g.w + 0.01);
    let inv_l = 1.0 / (4.0 * sd + 0.1 * lmean + 1e-4);
    let skip_lum = stage == 0u && count < 4.0;
    var sum = vec3<f32>(0.0);
    var wsum = 0.0;
    for (var dy = -2; dy <= 2; dy++) {
        let qy = i32(gid.y) + dy * step;
        if (qy < 0 || qy >= i32(h)) { continue; }
        let wy = atrous_w1d(abs(dy));
        for (var dx = -2; dx <= 2; dx++) {
            let qx = i32(gid.x) + dx * step;
            if (qx < 0 || qx >= i32(w)) { continue; }
            let q = u32(qy) * w + u32(qx);
            let gq = traced_surface(q);
            let iq = read_stage(stage, q).rgb;
            var wt = atrous_w1d(abs(dx)) * wy * pow32_pos(max(dot(g.xyz, gq.xyz), 0.0));
            if ((g.w == 0.0) != (gq.w == 0.0)) { wt = 0.0; }
            wt *= exp(-abs(gq.w - g.w) * inv_z);
            if (!skip_lum) { wt *= exp(-abs(lum(iq) - li) * inv_l); }
            sum += iq * wt;
            wsum += wt;
        }
    }
    var outv = select(irr, sum / wsum, wsum > 1e-6);
    if (non_finite(outv)) { outv = max(c.rgb, vec3<f32>(0.0)); }
    write_stage(stage, i, vec4<f32>(outv, c.w * 0.5));
}

// Each stage halves the variance it passes on; wider stages need more remaining noise (and fresh history) to run, so
// they work on disoccluded / relit history (the job Lumen's radiance cache does) and converged areas stop at a light 3x3.
@compute @workgroup_size(8, 8, 1) fn atrous0(@builtin(global_invocation_id) gid: vec3<u32>) { atrous_gated(gid, 0u, 1, 0.004, 1.0e9); }
@compute @workgroup_size(8, 8, 1) fn atrous1(@builtin(global_invocation_id) gid: vec3<u32>) { atrous_gated(gid, 1u, 2, 0.008, 1.0e9); }
@compute @workgroup_size(8, 8, 1) fn atrous2(@builtin(global_invocation_id) gid: vec3<u32>) { atrous_gated(gid, 2u, 4, 0.02, 32.0); }
@compute @workgroup_size(8, 8, 1) fn atrous3(@builtin(global_invocation_id) gid: vec3<u32>) { atrous_gated(gid, 3u, 8, 0.05, 8.0); }
@compute @workgroup_size(8, 8, 1) fn atrous4(@builtin(global_invocation_id) gid: vec3<u32>) { atrous_gated(gid, 4u, 16, 0.05, 8.0); }

// ------------------------------------------------------------------------------------------------ render resolution
// Everything noisy is accumulated and filtered on the traced grid (the render resolution), composed there into one
// colour, and one temporal upscaler takes that to the output grid (`upscale`): the structure of UE's TSR after Lumen
// and of the vendor upscalers after a denoiser. `gbuffer` is the traced grid's g-buffer.

// Specular history at previous-frame position pp (prev_pixel: output pixels, view depth) on the previous traced grid:
// bilinear over the taps that show this surface; `virt`: through a reflection (the reflecting surface's normal and
// roughness must match, not its depth).
fn spec_tap(tx: i32, ty: i32, pz: f32, n: vec3<f32>, t: f32, rough: f32, virt: bool) -> bool {
    let ps = vec2<i32>(L.isz.zw);
    if (tx < 0 || ty < 0 || tx >= ps.x || ty >= ps.y) { return false; }
    let raw = gbuffer[last_half(u32(ty * ps.x + tx))];
    let dr = unpack2x16float(raw.y);
    let depth = dr.x;
    if (virt) {
        if (depth <= 0.0) { return false; }
        let rq = select(dr.y, -1.0 - dr.y, dr.y < -0.5);
        if (abs(rq - rough) >= 0.1) { return false; }
        return dot(oct_dec(raw.x), n) > 0.95;
    }
    if (t > 0.0) {
        if (depth <= 0.0 || abs(depth - pz) >= 0.04 * pz + 0.002) { return false; }
        return dot(oct_dec(raw.x), n) > 0.8;
    }
    return depth == 0.0;
}

fn spec_history(pp: vec3<f32>, n: vec3<f32>, t: f32, rough: f32, virt: bool) -> vec4<f32> {
    let ps = vec2<i32>(L.isz.zw);
    let tc = (pp.xy + 0.5) * vec2<f32>(ps) / vec2<f32>(f32(L.size.x), f32(L.size.y)) - 0.5;
    let x0 = i32(floor(tc.x));
    let y0 = i32(floor(tc.y));
    let f = tc - floor(tc);
    var h = vec4<f32>(0.0);
    var wsum = 0.0;
    for (var k = 0; k < 4; k++) {
        let tx = x0 + (k & 1);
        let ty = y0 + (k >> 1u);
        if (!spec_tap(tx, ty, pp.z, n, t, rough, virt)) { continue; }
        let bw = select(1.0 - f.x, f.x, (k & 1) == 1) * select(1.0 - f.y, f.y, (k >> 1u) == 1);
        h += spec_hist[last_half(u32(ty * ps.x + tx))] * bw;
        wsum += bw;
    }
    if (wsum <= 1e-3) { return vec4<f32>(0.0); }
    h /= wsum;
    // (Off a pixel's centre, a history of some length whose 4 x 4 pixels around, less the corners, all pass: the
    // Catmull-Rom kernel, within the range of the four around, as the diffuse history's in `dtemporal`.)
    if (wsum > 0.999 && h.w >= SPEC_CATROM_FROM && max(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y)) > 1.0e-3) {
        let wx = catrom(f.x);
        let wy = catrom(f.y);
        var whole = true;
        var cs = vec3<f32>(0.0);
        var cw = 0.0;
        var lo = vec3<f32>(1.0e30);
        var hi = vec3<f32>(-1.0e30);
        for (var k = 0; k < 16; k++) {
            let i = k % 4;
            let j = k / 4;
            if (!whole || ((i == 0 || i == 3) && (j == 0 || j == 3))) { continue; }
            if (!spec_tap(x0 + i - 1, y0 + j - 1, pp.z, n, t, rough, virt)) { whole = false; continue; }
            let v = spec_hist[last_half(u32((y0 + j - 1) * ps.x + x0 + i - 1))].rgb;
            let w_ij = vec4_lane(wx, i) * vec4_lane(wy, j);
            cs += v * w_ij;
            cw += w_ij;
            if ((i == 1 || i == 2) && (j == 1 || j == 2)) {
                lo = min(lo, v);
                hi = max(hi, v);
            }
        }
        if (whole && cw > 0.5) { h = vec4<f32>(clamp(cs / cw, lo, hi), h.w); }
    }
    if (non_finite(h.rgb) || non_finite(vec3<f32>(h.w))) { return vec4<f32>(0.0); }
    return h;
}

// ---- The specular history's rules (`stemporal`; the lengths and the chart as "The response of the histories").
// Set on the integrated tree, 2026-11-24 (bench-ghosting, bench-object-ghosting, bench-temporal's water and edit,
// bench-window; docs/RUNTIME.md has the tables).
// A reflection's history is tried through the reflection too when the two places lie this far apart (previous traced
// pixels): nearer, they are one fetch.
const SPEC_PAR_MIN: f32 = 0.25;
// The roughness from which the reflection's own place is not tried (no second fetch), and from which the surface's
// history starts to lose against the reflection's below it.
const SPEC_VIRT_ROUGH: f32 = 0.6;
const SPEC_VIRT_FROM: f32 = 0.3;
// What the surface's history counts for on a mirror, where it is right only if nothing in the reflection differs.
const SPEC_SURFACE_MIRROR: f32 = 0.1;
// The neighbourhood's band a history is clamped into on animated shading, in the samples' deviations, and as a share
// of the history's own level.
const SPEC_GAMMA: f32 = 1.25;
const SPEC_REL: f32 = 0.1;
// The chart level below which a pixel counts as lit by rare samples (a dark neighbourhood is then no evidence against
// its history), and from which it counts as steadily lit.
const SPEC_RARE: f32 = 0.3;
const SPEC_STEADY: f32 = 0.45;
// How far a history may have slid against what it shows (previous traced pixels, summed over its frames) on a
// surface of roughness 0, and how much further by roughness squared (the lobe's width: a blurred image hides a
// slide); the share of the parallax that counts on a mirror, where the reflection's own place is known; and the
// share of the bound lifted where the history is the one found at the reflection's place.
const SPEC_SLIDE: f32 = 4.0;
const SPEC_SLIDE_ROUGH: f32 = 32.0;
const SPEC_PAR_MIRROR: f32 = 0.25;
const SPEC_FOUND: f32 = 0.9;
// On animated shading: the share of the band's allowance for rare samples that is kept. bench-temporal --shot
// water (a canal's waves under two lamps and a sign; dE to the converged frame of the same moment, the water's
// reflections, time held / running), for 1 (no clamp there) / 0.5 / 0.25 / 0: 1.16 / 3.22 / 3.67 / 3.77 and 20.6 /
// 12.5 / 10.8 / 9.0 (the previous release: 3.08 and 13.4); with a bound of 2 frames and no clamp 5.51 and 12.2.
const SPEC_ANIM_RARE: f32 = 0.5;
// The most frames while the scene's lighting changes: on a mirror, at the roughness where a reflection is still
// sharp but the filter already reaches (SPEC_GLOSS), and from SPEC_VIRT_ROUGH on (there the frame's bound alone).
const SPEC_LIVE_MIRROR: f32 = 24.0;
const SPEC_LIVE_GLOSS: f32 = 12.0;
const SPEC_GLOSS: f32 = 0.3;
// A traced sample's specular lighting, as `sample_specular`, the ceiling `cl` (`sample_clamp`) read once.
fn spec_sample(q: u32, cl: f32) -> vec3<f32> {
    var s = sample_px[q].spec.rgb / max(L.misc2.w, 1.0) + refl_res[q].rgb;
    if (non_finite(s)) { s = vec3<f32>(0.0); }
    let l = lum(s);
    if (l > cl) { s *= cl / l; }
    return max(s, vec3<f32>(0.0));
}

// The specular chart's state, a whole number below 2^24 in `diffuse_mom`.z (a float holds it exactly; 0, a cleared
// buffer, is no state): the level (8 bits, rounded at random), the residual average (8 bits, signed) and the root of
// the residuals' mean square (8 bits).
fn spec_chart(v: f32) -> vec3<f32> {
    let u = u32(clamp(v, 0.0, 16777215.0));
    return vec3<f32>(f32(u & 255u) / 255.0, f32(i32(((u >> 8u) & 255u) ^ 128u) - 128) / 127.0, f32((u >> 16u) & 255u) / 255.0);
}

fn spec_chart_pack(level: f32, e: f32, rms: f32, dither: f32) -> f32 {
    let a = u32(clamp(level * 255.0 + dither, 0.0, 255.0));
    let b = u32(i32(round(clamp(e, -1.0, 1.0) * 127.0))) & 255u;
    let c = u32(clamp(round(rms * 255.0), 0.0, 255.0));
    return f32(a | (b << 8u) | (c << 16u));
}

// Specular temporal accumulation on the traced grid: this frame's specular sample (with the resolved reflection,
// `refl`) blended into its history. Writes `spec_hist` (rgb, frames), the specular filter's input (`spec_store(0u, ..)`),
// the specular chart's state (`diffuse_mom`.z of this frame's half, which `dtemporal` has written by then) and the
// traced grid's g-buffer.
// - Where the history is. A reflection's image does not move with the surface that shows it: "reflected objects
//   move according to their depth, not the depth of the surface which reflects them", and reprojected by the
//   surface they smear (Stachowiak 2015, notes to the slides on temporal reprojection, who reproject by the average
//   depth of what is reflected). Here: seen in a plane mirror, a thing at distance d behind the surface point at
//   distance t lies at t + d along the view ray. Both places are read when they differ: where the surface point was
//   (`prev_pixel`, moving objects by their motion), and where that point behind the surface was (for a surface
//   that moved: carried by twice its move along its normal, the law of reflection for an image of what stands
//   still). Which to believe this frame's samples cannot say: both count, by what the roughness says of each place
//   (the reflection's on a mirror, the surface's from SPEC_VIRT_ROUGH), the reflection's being a history that was
//   found there, on surfaces of this normal and roughness (`spec_history`). Until 2026-12-02 each also counted by
//   exp(-e^2), e its distance from the mean of the nine samples around in bands of their deviation. One path a
//   pixel is heavy-tailed: nine samples of a reflection that comes by rare bright ones are mostly dark, so of two
//   histories the darker lay nearer them and won, frame after frame, for as long as the camera moved past. The
//   hall of machines' specular signal against its offline render (linear, the whole frame; an M4 at half
//   resolution): mid-strafe 0.73, as the camera stops from 8 m/s 0.84, a tenth of a second on 0.86, along its own
//   path 0.76, for 0.87, 0.95, 0.92 and 0.82 without that count (0.86 standing still either way), and the frame's
//   light at the stop 0.87 of the offline frame's for 0.95. Nothing else measured moved: bench-object-ghosting's
//   sixteen readings (the thrown lamp's trail a tenth of a second after its flight 84 pixels for 74),
//   bench-ghosting's five within 0.02, bench-temporal's water and edit to the last digit (a still camera has one
//   history).
// - How long it may be: the frame's bound; the bound of a history resampled in motion (`moving_frames`); and a bound
//   by the parallax, the distance between the two places a frame: a history n frames long has slid n times that
//   against one of them, and may by SPEC_SLIDE pixels and more the wider the lobe. The parallax is none in a turn
//   of the camera, when nothing bounds, and in a move it is what a reflection needs: where the sample has no hit
//   distance the parallax of a far reflection is taken (the most it can be), and rough surfaces are bound too (a
//   lamp's highlight on wet stones slides with the view as a mirror's image does, only blurred: without that, the
//   street 0.1 s after a stop read an excess dE of 1.78 for 1.33). On a mirror only a share of it counts, and
//   little of it where the history is the one found in the reflection's place. While the
//   lighting changes, a bound by roughness: shortest where a reflection is sharp enough to show a lag and the
//   filter already reaches (SPEC_GLOSS), longer on a mirror, which has the temporal mean alone against its noise,
//   and the frame's bound alone on rough surfaces, whose reflection is too blurred to show one. Their histories
//   take the diffuse history's drift instead (above).
// - What it follows while the lighting changes: the chart (above), on the mean of the three channels, pooled around
//   where the surface point was. The history is not held to this frame's nine samples there, nor where a reflection
//   moves against its surface: one sample a pixel is heavy-tailed, and a band around nine of them cut light that
//   comes by rare bright samples and flickered with them, for nothing the chart does not follow. (Held to them:
//   Bistro crowd 4 % darker than the mean of its samples, and bench-object-ghosting's orb, a light thrown over a
//   polished floor, at its end and 0.1 s after: dE 8.30 / 4.67, trail 393 / 121 px, for 7.45 / 4.30 and 233 / 63.)
// - On animated shading (waves, ripples), always: the neighbourhood's band. The surface holds still and its normal
//   does not, so what it reflects is another thing each frame, which the chart does not say: the history is clamped
//   into mean +- (SPEC_GAMMA deviations + a share of its own level), Karis's neighbourhood clamp (slides 30 to 34)
//   on those statistics, with one more term. Where the light comes by rare bright samples, nine dark ones around
//   say nothing against a history that holds their mean, and clipping it to them every frame darkens the
//   reflection for good. The chart's level knows which pixels those are (the mean share of their samples is far
//   below a half): there the band is wider by SPEC_ANIM_RARE of the history's level (a glint that has moved on is
//   not a rare sample; a glint under a stopped clock is), and tight only where the samples were steady. While the
//   lighting changes, a history the clamp raises (all nine samples above it at once) has its level set to a steady
//   one, and a pixel takes the highest level of the pixels its chart pools from. What the clamp takes shortens the
//   history by the same share. (A bound in frames did worse both ways: short, the stopped water is noise; long,
//   the running water is the blur of its waves. Without the clamp, bench-temporal --shot water's reflections, time
//   held / running: dE 1.16 / 20.58 for 3.22 / 12.45.)
@compute @workgroup_size(8, 8, 1)
fn stemporal(@builtin(global_invocation_id) gid: vec3<u32>) {
    let iw = L.isz.x;
    let ih = L.isz.y;
    if (gid.x >= iw || gid.y >= ih) { return; }
    let q = gid.y * iw + gid.x;
    let t = sample_px[q].color.w;
    let n = normalize(sample_px[q].normal.xyz + vec3<f32>(1e-6));
    let rough = sample_px[q].emit.w;
    let sp0 = sample_px[q].spec;
    let alb_w = sample_px[q].albedo.w;
    // The history is the traced pixel's, whatever sub-pixel point each frame's jitter sampled it at: it is fetched
    // where the pixel's centre was (the sample's surface, through the centre). Fetched where the jittered sample
    // itself was, it was resampled at a new sub-pixel offset every frame, each time a little blurrier: the wet
    // street's reflections converged to blobs (Kabukichō, bench-ghosting's converged frames).
    let sp = (vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5) * vec2<f32>(f32(L.size.x) / f32(iw), f32(L.size.y) / f32(ih));
    let dir = ray_dir(L.cur, sp.x, sp.y);
    var p = L.cur.pos.xyz + dir * 1.0e6;
    var depth = 0.0;
    if (t > 0.0) {
        p = L.cur.pos.xyz + dir * t;
        depth = dot(p - L.cur.pos.xyz, L.cur.fwd.xyz);
    }
    let cl = sample_clamp();
    var cur = sp0.rgb / max(L.misc2.w, 1.0) + refl_res[q].rgb;
    if (non_finite(cur)) { cur = vec3<f32>(0.0); }
    let cur_l = lum(cur);
    if (cur_l > cl) { cur *= cl / cur_l; }
    cur = max(cur, vec3<f32>(0.0));
    let mv = motion_in[q];
    let live = L.mode.z != 0u;
    // The diffuse history's drift factor at this pixel this frame (`dtemporal` left it in this frame's half).
    let drifted = diffuse_mom[this_half(q)].z;
    let ps = vec2<i32>(L.isz.zw);
    var h = vec4<f32>(0.0);  // the surface's history
    var hv = vec4<f32>(0.0); // the reflection's
    var speed = 0.0;
    var par = 0.0;
    var chart = vec3<f32>(0.0); // the level where the surface point was, the pooled residual average and mean square
    var around_level = 0.0;     // the highest level among the pooled pixels
    if (L.size.w == 0u && ps.x > 0) {
        let object_moves = mv.w > 0.5 && t > 0.0;
        let moved = select(vec3<f32>(0.0), mv.xyz, object_moves);
        let pps = prev_pixel(p + moved);
        if (pps.z > 0.0) {
            let k = vec2<f32>(ps) / vec2<f32>(f32(L.size.x), f32(L.size.y));
            let in_motion = camera_moves() || object_moves || any(ps != vec2<i32>(L.isz.xy));
            if (in_motion) { speed = length((pps.xy - (sp - 0.5)) * k); }
            h = spec_history(pps, n, t, rough, false);
            // The reflection's hit distance: this sample's ray's, or the resolved one (`refl`) on a near mirror and
            // where the sample has none (it took the diffuse lobe). With neither, the frame knows nothing of the
            // reflection's place: the surface's history, and for the bound the parallax of a reflection far away,
            // which is the most it can be (none in a turn of the camera, the surface's own motion against the
            // distance in a move).
            var dist = sp0.w;
            if (rough < NEAR_MIRROR || !(dist > 0.0 && dist < 1.0e3)) { dist = refl_res[q].w; }
            let known = dist > 0.0 && dist < 1.0e3;
            if (t > 0.0 && in_motion) {
                // Local surface curvature from immediate neighbours compresses the virtual reflection distance on
                // convex surfaces so curved reflectors do not over-shift under camera translation.
                var virt_d = select(1.0e4, dist, known);
                if (known && gid.x + 1u < iw && gid.y + 1u < ih) {
                    let tr_r = sample_px[q + 1u].color.w;
                    let tu_u = sample_px[q + iw].color.w;
                    let step_w = max(t * 2.0 * L.cur.pos.w / max(f32(ih), 1.0), 1e-4);
                    var dn = 0.0;
                    if (tr_r > 0.0 && abs(tr_r - t) < 0.05 * t) { dn = max(dn, length(normalize(sample_px[q + 1u].normal.xyz + vec3<f32>(1e-6)) - n)); }
                    if (tu_u > 0.0 && abs(tu_u - t) < 0.05 * t) { dn = max(dn, length(normalize(sample_px[q + iw].normal.xyz + vec3<f32>(1e-6)) - n)); }
                    let curv = dn / step_w;
                    virt_d = dist / (1.0 + 2.0 * curv * dist / max(abs(dot(n, -dir)), 0.12));
                }
                let ppv = prev_pixel(p + dir * virt_d + 2.0 * dot(moved, n) * n);
                if (ppv.z > 0.0) {
                    par = length((ppv.xy - pps.xy) * k);
                    if (known && par >= SPEC_PAR_MIN && rough < SPEC_VIRT_ROUGH) { hv = spec_history(ppv, n, t, rough, true); }
                }
            }
            // The chart's state: the level at the pixel the surface point was in, the averages from it and four
            // around it.
            let c0 = vec2<i32>(round((pps.xy + 0.5) * k - 0.5));
            if (t > 0.0 && c0.x >= 0 && c0.y >= 0 && c0.x < ps.x && c0.y < ps.y) {
                chart = spec_chart(diffuse_mom[last_half(u32(c0.y * ps.x + c0.x))].z);
                around_level = chart.x;
                chart.z *= chart.z;
                var taps = 1.0;
                for (var j = 0; j < 4; j++) {
                    let c = c0 + chart_tap(j);
                    if (c.x < 0 || c.y < 0 || c.x >= ps.x || c.y >= ps.y) { continue; }
                    let e = spec_chart(diffuse_mom[last_half(u32(c.y * ps.x + c.x))].z);
                    around_level = max(around_level, e.x);
                    chart.y += e.y;
                    chart.z += e.z * e.z;
                    taps += 1.0;
                }
                chart.y /= max(taps, 1.0);
                chart.z /= max(taps, 1.0);
            }
        }
    }
    // (The two histories: by the roughness alone. This frame's samples around are read only to hold a history to
    // them on animated shading, below.)
    // The light that drifts for the diffuse history drifts for a rough reflection of it too: the same factor, from
    // SPEC_GLOSS on (a sharp reflection is of one thing, and has its own short bound).
    if (live && drifted > 0.0) {
        let share = smoothstep(SPEC_GLOSS, SPEC_VIRT_ROUGH, rough);
        h = vec4<f32>(h.rgb * mix(1.0, drifted, share), h.w);
        hv = vec4<f32>(hv.rgb * mix(1.0, drifted, share), hv.w);
    }
    // Animated shading (waves, ripples, or bent glass under camera motion) that is sharp enough to show it: held to
    // this frame's samples, whether or not the lighting changes.
    let anim = (alb_w > 1.5 || (alb_w > 1.1 && camera_moves())) && rough < SPEC_GLOSS;
    let two = hv.w > 0.0;
    let held = anim && (h.w > 0.0 || two);
    var clamped = 0.0; // the share of the history the clamp took
    var found = 0.0;   // how far the history is the one found at the reflection's place
    var risen = 0.0;   // the share by which the clamp raised the history
    if (two) {
        // (What the roughness says of each place; the reflection's history is one that was found there, `spec_history`.)
        let of_surface = smoothstep(SPEC_VIRT_FROM, SPEC_VIRT_ROUGH, rough);
        let ws = select(0.0, mix(SPEC_SURFACE_MIRROR, 1.0, smoothstep(0.0, SPEC_VIRT_FROM, rough)), h.w > 0.0);
        let wv = 1.0 - of_surface;
        h = (h * ws + hv * wv) / max(ws + wv, 1.0e-6);
        found = wv / max(ws + wv, 1.0e-6);
    }
    if (held && h.w > 0.0) {
        var s1 = vec3<f32>(0.0);
        var s2 = vec3<f32>(0.0);
        var sn = 0.0;
        for (var j = 0; j < 9; j++) {
            let qx = i32(gid.x) + j % 3 - 1;
            let qy = i32(gid.y) + j / 3 - 1;
            if (qx < 0 || qy < 0 || qx >= i32(iw) || qy >= i32(ih)) { continue; }
            let y = ycocg(select(spec_sample(u32(qy) * iw + u32(qx), cl), cur, j == 4));
            s1 += y;
            s2 += y * y;
            sn += 1.0;
        }
        let mean = s1 / sn;
        let dev = sqrt(max(s2 / sn - mean * mean, vec3<f32>(0.0)));
        let dark = CHART_DARK / max(exposure_scale(), 1.0e-8);
        let hy = ycocg(h.rgb);
        // (Steadily lit: by the level, and by a history long enough for its level to mean it. While the lighting
        // changes, by the level here or of a pooled pixel beside it, the rim of a passing reflection being lit
        // as its middle is, and from a history half as long.)
        let steady = smoothstep(SPEC_RARE, SPEC_STEADY, select(chart.x, around_level, live)) * chart_mature(select(0.5, 1.0, live) * h.w);
        let rare = (1.0 - steady) * SPEC_ANIM_RARE;
        // (Chroma to twice the luma: a saturated colour's Co is.)
        let band = SPEC_GAMMA * dev + (SPEC_REL + rare) * max(hy.x, 0.0) * vec3<f32>(1.0, 2.0, 2.0) + dark;
        let hc = clamp(hy, mean - band, mean + band);
        let took = abs(hc - hy);
        clamped = clamp(max(max(took.x, took.y), took.z) / (max(hy.x, mean.x) + dark), 0.0, 1.0);
        // (Raised: all nine samples are above the history at once. That is no rare sample but a light that
        // has come, a reflection passing: the level is told so below, or when it has passed, the nine dark
        // samples would count for nothing against it: a thrown light's reflection stayed along its path.)
        if (live && hc.x > hy.x) { risen = clamped; }
        h = vec4<f32>(max(ycocg_rgb(hc), vec3<f32>(0.0)), h.w);
    }
    // The chart: this frame's share against the history (one channel: the mean of the three), its residual from the
    // level, and, while the lighting changes, what the pooled average takes of the history.
    let third = vec3<f32>(1.0 / 3.0);
    let level = dot(h.rgb, third);
    let share = chart_share(vec3<f32>(dot(cur, third)), vec3<f32>(level), level).x;
    let res = (share - chart.x) * chart_mature(h.w);
    var drop = 0.0;
    if (live) { drop = chart_drop(abs(chart.y), chart.z); }
    // The history's length.
    var cap = min(L.misc.y, moving_frames(speed, SPEC_MOVE_BLUR));
    if (par > 0.0) {
        // (The share of the parallax that counts: SPEC_PAR_MIRROR on a mirror, all of it from NEAR_MIRROR, none
        // from SPEC_VIRT_ROUGH, where the reflection stays with its surface.)
        // Less where the history is the one found at the reflection's place: the bound is for a place that is not
        // known.
        let counts = mix(SPEC_PAR_MIRROR, 1.0, smoothstep(0.0, NEAR_MIRROR, rough)) * (1.0 - SPEC_FOUND * found);
        cap = min(cap, 1.0 + (SPEC_SLIDE + SPEC_SLIDE_ROUGH * rough * rough) / max(par * counts, 1.0e-6));
    }
    if (live) {
        let sharp = mix(SPEC_LIVE_MIRROR, SPEC_LIVE_GLOSS, smoothstep(0.0, SPEC_GLOSS, rough));
        cap = min(cap, mix(sharp, max(L.misc.y, sharp), smoothstep(SPEC_GLOSS, SPEC_VIRT_ROUGH, rough)));
    }
    // What the clamp took shortens the history by the same share, as the chart's signal does (the response's rule),
    // but not below CHART_MATURE frames, and the chart's level does not start again for it as it does with a history
    // the chart itself cut. The clamp leaves the history at the band's edge, still off (by several times the light
    // where the samples are noisy), and the chart is what follows the rest: a history too short to count in it, or
    // a level learnt against a history still off, and the chart went quiet. (A synthetic signal through this pass,
    // the lamp's pool 8 frames after it went out, over the settled frame: 1.58 so, 1.23 as it is; and not
    // shortened at all, the pool 8 frames after the lamp came on: 0.88 for 0.94.)
    let plain = 1.0 / max(min(h.w + 1.0, cap), 1.0);
    let a = max(plain + drop * (1.0 - plain), min(plain + clamped * (1.0 - plain), max(plain, 1.0 / CHART_MATURE)));
    let count_s = 1.0 / a;
    let count_chart = 1.0 / (plain + drop * (1.0 - plain));
    let s_out = max(mix(h.rgb, cur, a), vec3<f32>(0.0));
    var keep_dist = sp0.w;
    if (rough < NEAR_MIRROR || !(keep_dist > 0.0 && keep_dist < 1.0e3)) { keep_dist = refl_res[q].w; }
    refl_res[q].w = select(0.0, keep_dist, keep_dist > 0.0 && keep_dist < 1.0e3);
    spec_hist[this_half(q)] = vec4<f32>(s_out, count_s);
    spec_store(0u, q, vec4<f32>(s_out, count_s));
    var state = 0.0;
    if (t > 0.0) {
        state = spec_chart_pack(mix(mix(chart.x, share, chart_level_weight(count_chart)), 1.0 / (2.0 + CHART_CHANNEL), risen), mix(chart.y, res, CHART_A), sqrt(mix(chart.z, res * res, CHART_A)), chart_dither(q).x);
    }
    diffuse_mom[this_half(q)].z = state;
    // `moves`: a moving object's surface that crossed a traced sample this frame. One that moved less (a leaf in the
    // wind, a walker far away) has not left its place among the nine: what it shows and hides is the jitter's, as at
    // a still edge, and the rules for what a moving object uncovers made every such edge start again each frame.
    var swept = false;
    if (mv.w > 0.5 && t > 0.0) {
        let now = prev_pixel(p + mv.xyz);
        let still = prev_pixel(p);
        swept = now.z <= 0.0 || still.z <= 0.0 || length(now.xy - still.xy) >= f32(L.size.x) / f32(max(L.isz.z, 1u));
    }
    gbuffer[this_half(q)] = gb_pack(n, depth, rough, swept);
}

// The specular filter's reach (traced pixels) a unit of roughness squared. bench-window's rooms-turn (a floor of
// roughness 0.3 under 768 lamps, turning), p99 dE to offline at the last moving frame and 30 frames after the
// stop: 3.88 and 2.74 at 25 (the floor got the first pass alone), 3.32 and 2.43 from 64 on (all three; the previous
// release: 3.44 and 2.50).
const SPEC_REACH: f32 = 64.0;

// The specular filter on the traced grid: checks packed `(depth, rough)` first so sky and smooth mirror pixels copy raw
// `vec2<u32>` `spec_pp` words without unpacking octahedral normals or reading `refl_res`.
fn spec_filter_traced(gid: vec3<u32>, step: i32, from_a: bool) {
    let w = L.isz.x;
    let h = L.isz.y;
    let in_bounds = gid.x < w && gid.y < h;
    let cap = L.size.x * L.size.y;
    let src_off = select(cap, 0u, from_a);
    let dst_off = select(0u, cap, from_a);
    var i = 0u;
    var raw_v = vec2<u32>(0u);
    var c = vec4<f32>(0.0);
    var gb0 = vec2<u32>(0u);
    var depth = 0.0;
    var rough = 0.0;
    var strength = 0.0;
    var need = false;
    if (in_bounds) {
        i = gid.y * w + gid.x;
        raw_v = spec_pp[src_off + i];
        gb0 = gbuffer[this_half(i)];
        let dr = unpack2x16float(gb0.y);
        depth = dr.x;
        rough = select(dr.y, -1.0 - dr.y, dr.y < -0.5);
        if (SPEC_REACH * rough * rough >= f32(step)) {
            c = vec4<f32>(unpack2x16float(raw_v.x), unpack2x16float(raw_v.y));
            let hit_d = refl_res[i].w;
            let contact = select(1.0, clamp(hit_d / (hit_d + depth * max(rough * 2.5, 0.06)), 0.18, 1.0), hit_d > 0.0 && depth > 0.0);
            let reach = SPEC_REACH * rough * rough * contact;
            strength = (0.25 + smoothstep(0.08, 0.5, rough)) * contact / sqrt(max(c.w, 1.0)) * 4.0;
            need = strength >= 0.02 && f32(step) <= reach;
        }
    }
    /* @sg-begin
    if (step >= 2 && subgroupAll(!need)) {
        if (in_bounds) { spec_pp[dst_off + i] = raw_v; }
        return;
    }
    @sg-end */
    if (!in_bounds) { return; }
    if (!need) {
        spec_pp[dst_off + i] = raw_v;
        return;
    }
    let gn = oct_dec(gb0.x);
    let young = c.w < 4.0;
    let sp = (vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5) * vec2<f32>(f32(L.size.x) / f32(w), f32(L.size.y) / f32(h));
    let vdir = ray_dir(L.cur, sp.x, sp.y);
    let nov = abs(dot(gn, -vdir));
    let n_scr = vec2<f32>(dot(gn, L.cur.right.xyz), -dot(gn, L.cur.up.xyz));
    let n_len = length(n_scr);
    let axis_y = select(vec2<f32>(0.0, 1.0), n_scr / max(n_len, 1e-5), n_len > 0.1);
    let axis_x = vec2<f32>(-axis_y.y, axis_y.x);
    let aniso = select(1.0, mix(1.0, clamp(nov * 1.8 + 0.15, 0.28, 1.0), 1.0 - rough), n_len > 0.1);
    let src = select(1u, 0u, from_a);
    var li = lum(c.rgb);
    var nl = 1.0;
    for (var k = 1; k < 9; k += 2) {
        let qx = i32(gid.x) + (k % 3 - 1) * step;
        let qy = i32(gid.y) + (k / 3 - 1) * step;
        if (qx < 0 || qy < 0 || qx >= i32(w) || qy >= i32(h)) { continue; }
        li += lum(spec_load(src, u32(qy) * w + u32(qx)).rgb);
        nl += 1.0;
    }
    li /= nl;
    let inv_z = 1.0 / (0.02 * depth + 0.01);
    let inv_l = 1.0 / (strength * 8.0 * (li + 1e-3));
    var sum = vec3<f32>(0.0);
    var wsum = 0.0;
    for (var dy = -1; dy <= 1; dy++) {
        let qy = i32(gid.y) + dy * step;
        if (qy < 0 || qy >= i32(h)) { continue; }
        let wy = select(0.25, 0.5, dy == 0);
        for (var dx = -1; dx <= 1; dx++) {
            let qx = i32(gid.x) + dx * step;
            if (qx < 0 || qx >= i32(w)) { continue; }
            let q = u32(qy) * w + u32(qx);
            let raw_q = gbuffer[this_half(q)];
            let sq = spec_load(src, q).rgb;
            let dr_q = unpack2x16float(raw_q.y);
            let dq = dr_q.x;
            let rq = select(dr_q.y, -1.0 - dr_q.y, dr_q.y < -0.5);
            let ndot = max(dot(gn, oct_dec(raw_q.x)), 0.0);
            let nw = select(pow64_pos(ndot), pow8_pos(ndot), young);
            let across = abs(dot(vec2<f32>(f32(dx), f32(dy)), axis_x)) / aniso;
            var wt = select(0.25, 0.5, dx == 0) * wy * nw;
            if ((depth == 0.0) != (dq == 0.0)) { wt = 0.0; }
            wt *= exp(-max(across - 1.0, 0.0) * 1.2 - abs(dq - depth) * inv_z - abs(rq - rough) * 10.0 - abs(lum(sq) - li) * inv_l);
            sum += sq * wt;
            wsum += wt;
        }
    }
    var outv = select(c.rgb, sum / wsum, wsum > 1e-6);
    if (non_finite(outv)) { outv = c.rgb; }
    spec_store(1u - src, i, vec4<f32>(outv, c.w));
}

@compute @workgroup_size(8, 8, 1) fn sfilt0(@builtin(global_invocation_id) gid: vec3<u32>) { spec_filter_traced(gid, 1, true); }
@compute @workgroup_size(8, 8, 1) fn sfilt1(@builtin(global_invocation_id) gid: vec3<u32>) { spec_filter_traced(gid, 2, false); }
@compute @workgroup_size(8, 8, 1) fn sfilt2(@builtin(global_invocation_id) gid: vec3<u32>) { spec_filter_traced(gid, 4, true); }

// The frame at render resolution: each traced sample's colour (its own albedo times the denoised irradiance, the
// denoised specular, both through the media before the surface, what the camera ray saw directly and the deterministic
// direct light) into fb (w: first-hit distance), and its motion into `sample_vel`: screen velocity (output pixels this
// frame; camera and object), view depth, and the upscaler's reactive mask, as FSR 2 and UE's responsive AA take one
// (what changes there has no motion vector): 1 where the surface's shading is animated (signs, screens), and up to 1
// with the share of the pixel that is a medium changing with time (fire, simulated smoke).
@compute @workgroup_size(8, 8, 1)
fn compose(@builtin(global_invocation_id) gid: vec3<u32>) {
    let iw = L.isz.x;
    let ih = L.isz.y;
    if (gid.x >= iw || gid.y >= ih) { return; }
    let q = gid.y * iw + gid.x;
    let c0 = sample_px[q].color;
    let a0 = sample_px[q].albedo;
    let nw = sample_px[q].normal.w;
    let em0 = sample_px[q].emit.rgb;
    let t = c0.w;
    var lighting: vec3<f32>;
    if (L.mode.w == 1u) {
        // The trace kept the whole specular path, including deferred-cache lighting. No irradiance
        // demodulation or temporal/spatial filter here. Keep the pre-reconstruction signals for snapshots.
        var spec = finite_or_zero(sample_px[q].spec.rgb / L.misc2.w);
        let ceiling = sample_clamp();
        spec *= min(1.0, ceiling / max(lum(spec), 1e-8));
        spec_store(1u, q, vec4<f32>(spec, 1.0));
        var d_s = c0.rgb / max(L.misc2.w, 1.0);
        if (non_finite(d_s)) { d_s = vec3<f32>(0.0); }
        if (lum(d_s) > ceiling) { d_s *= ceiling / lum(d_s); }
        lighting = d_s + spec;
    } else {
        lighting = fa[q].rgb * max(a0.rgb, vec3<f32>(0.02)) + spec_load(1u, q).rgb;
    }
    let m_tr = clamp(fract(nw) * 2.0, 0.0, 1.0);
    let m_sh = floor(nw) / 255.0;
    let em_c = finite_or_zero(em0 / max(L.misc2.w, 1.0));
    let c = lighting * m_tr + em_c + direct_in[q].rgb;
    let sp = sample_pos(i32(gid.x), i32(gid.y));
    let dir = ray_dir(L.cur, sp.x, sp.y);
    var p = L.cur.pos.xyz + dir * 1.0e6;
    var depth = 0.0;
    if (t > 0.0) {
        p = L.cur.pos.xyz + dir * t;
        depth = dot(p - L.cur.pos.xyz, L.cur.fwd.xyz);
    }
    // (A static surface under a camera that holds still has no velocity: exactly none, not the reprojection's rounding,
    // so the upscaler reads its history where it wrote it.)
    var vel = vec2<f32>(0.0);
    let mv = motion_in[q];
    let object_moves = mv.w > 0.5 && t > 0.0;
    if (L.size.w == 0u && (camera_moves() || object_moves)) {
        let pv = prev_pixel(p + select(vec3<f32>(0.0), mv.xyz, object_moves));
        if (pv.z > 0.0) { vel = clamp(sp - 0.5 - pv.xy, vec2<f32>(-2048.0), vec2<f32>(2048.0)); }
    }
    let shown = finite_or_zero(max(c, vec3<f32>(0.0)));
    fb[q] = vec4<f32>(shown, t);
    // (None on animated shading or bent glass in camera motion: it shows this frame's picture without refractive trail.)
    let reactive = max(select(0.0, 1.0, a0.w > 1.5 || (a0.w > 1.1 && camera_moves())), clamp(m_sh / UP_MEDIUM, 0.0, 1.0));
    sample_vel[q] = vec4<f32>(vel, depth, reactive);
}

// ---- The output grid composed from its own guides (live/frame.rs `decoupled`).
// The kernel's guides pass (pathtrace.wgsl `guides`) leaves, for every OUTPUT pixel and at this frame's place in it
// (L.jit.zw), what the camera sees there: the surface's distance, albedo and normal, and the light that is the
// pixel's own (what it sees directly, and the directional lights' direct light on the surface): two vec4s a pixel
// after the traced pixels' direct light in `direct_in` (`guide_px`). The lighting stays on the traced grid, whose
// samples do not move (no jitter): each keeps one surface, and one texel of it, while the camera holds still. Here
// each output pixel takes the denoised irradiance and specular light of the traced samples around it that lie on
// ITS surface (within G_PLANE of its plane, by the normals' agreement), multiplies the irradiance by its own albedo
// and adds its own light.
struct Guide { own: vec3<f32>, t: f32, albedo: vec3<f32>, n: vec3<f32> };
fn guide_px(p: u32) -> Guide {
    let at = L.size.x * L.size.y + 2u * p;
    let a = direct_in[at];
    let b = direct_in[at + 1u];
    // (The normal as the kernel's `dir_pack` has it: octahedral, twelve bits each way in one float.)
    let hi = floor(b.w / 4096.0);
    let q = vec2<f32>(hi, b.w - hi * 4096.0) / 4095.0 * 2.0 - 1.0;
    return Guide(a.rgb, a.w, b.rgb, oct_dec_f(q));
}
// A traced sample counts for a pixel within this share of the pixel's distance off its plane, and by its normal's
// cosine to this power.
const G_PLANE: f32 = 0.01;
const G_NPOW: f32 = 32.0;
struct Lit { irr: vec3<f32>, spec: vec3<f32>, w: f32 };
// Traced sample (qx, qy)'s lighting for a surface point pg (normal ng, at distance tg), by `ws` and its guides.
fn lit_tap(qx: i32, qy: i32, ws: f32, pg: vec3<f32>, ng: vec3<f32>, tg: f32, guided: bool) -> Lit {
    if (qx < 0 || qy < 0 || qx >= i32(L.isz.x) || qy >= i32(L.isz.y)) { return Lit(vec3<f32>(0.0), vec3<f32>(0.0), 0.0); }
    let q = u32(qy) * L.isz.x + u32(qx);
    var wt = ws;
    if (guided) {
        let raw = gbuffer[this_half(q)];
        let s_depth = unpack2x16float(raw.y).x;
        if (s_depth <= 0.0) { return Lit(vec3<f32>(0.0), vec3<f32>(0.0), 0.0); }
        let s_n = oct_dec(raw.x);
        let ndot = dot(ng, s_n);
        if (ndot <= 0.40) { return Lit(vec3<f32>(0.0), vec3<f32>(0.0), 0.0); }
        let sp = sample_pos(qx, qy);
        let nx = sp.x / f32(L.size.x) * 2.0 - 1.0;
        let ny = 1.0 - sp.y / f32(L.size.y) * 2.0;
        let unnorm = L.cur.fwd.xyz + L.cur.right.xyz * (nx * L.cur.pos.w * L.cur.fwd.w) + L.cur.up.xyz * (ny * L.cur.pos.w);
        let ps = L.cur.pos.xyz + unnorm * s_depth;
        let pd = abs(dot(ng, ps - pg)) / (G_PLANE * tg);
        if (pd > 4.2) { return Lit(vec3<f32>(0.0), vec3<f32>(0.0), 0.0); }
        wt *= exp(-pd * pd) * pow32_pos(ndot);
        if (wt <= 1e-7) { return Lit(vec3<f32>(0.0), vec3<f32>(0.0), 0.0); }
    }
    return Lit(fa[q].rgb * wt, spec_load(1u, q).rgb * wt, wt);
}

@compute @workgroup_size(8, 8, 1)
fn gcompose(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = L.size.x;
    let h = L.size.y;
    if (gid.x >= w || gid.y >= h) { return; }
    let p = gid.y * w + gid.x;
    let g = guide_px(p);
    let tg = g.t;
    let e = vec2<f32>(f32(gid.x), f32(gid.y)) + L.jit.zw;
    let up = vec2<f32>(f32(w), f32(h)) / vec2<f32>(f32(L.isz.x), f32(L.isz.y));
    // In traced-sample units: sample (qx, qy) sits at (qx, qy).
    let rc = e / up - L.jit.xy;
    let f0 = vec2<i32>(floor(rc));
    let ft = rc - floor(rc);
    // A medium before the surface (smoke, fire: `media_composite` marched the traced samples' rays and left its
    // light and its transmittance after the guides in `direct_in`): between the four samples around. (L.state.z: the
    // scene has such media.)
    var med = vec4<f32>(0.0);
    var mw = 0.0;
    for (var k = 0; k < select(0, 4, L.state.z != 0u); k++) {
        let qx = f0.x + (k & 1);
        let qy = f0.y + (k >> 1u);
        if (qx < 0 || qy < 0 || qx >= i32(L.isz.x) || qy >= i32(L.isz.y)) { continue; }
        let bw = select(1.0 - ft.x, ft.x, (k & 1) == 1) * select(1.0 - ft.y, ft.y, (k >> 1u) == 1);
        med += direct_in[3u * L.size.x * L.size.y + u32(qy) * L.isz.x + u32(qx)] * bw;
        mw += bw;
    }
    med = select(vec4<f32>(0.0, 0.0, 0.0, 1.0), med / mw, mw > 1e-4);
    if (non_finite(med.rgb) || non_finite(vec3<f32>(med.w))) { med = vec4<f32>(0.0, 0.0, 0.0, 1.0); }
    // The pixel's own light: what the camera sees directly, and the directional lights' light on the surface.
    var c = finite_or_zero(g.own) * med.w + med.rgb;
    if (tg > 0.0) {
        let pg = L.cur.pos.xyz + ray_dir(L.cur, e.x, e.y) * tg;
        let ng = g.n;
        var irr = vec3<f32>(0.0);
        var spec = vec3<f32>(0.0);
        var wsum = 0.0;
        for (var k = 0; k < 4; k++) {
            let bw = select(1.0 - ft.x, ft.x, (k & 1) == 1) * select(1.0 - ft.y, ft.y, (k >> 1u) == 1);
            let t = lit_tap(f0.x + (k & 1), f0.y + (k >> 1u), bw, pg, ng, tg, true);
            irr += t.irr; spec += t.spec; wsum += t.w;
        }
        if (wsum < 0.05) {
            // None of the four is of this surface: the sixteen around, by their distance.
            irr = vec3<f32>(0.0); spec = vec3<f32>(0.0); wsum = 0.0;
            for (var k = 0; k < 16; k++) {
                let o = vec2<i32>(k % 4 - 1, k / 4 - 1);
                let d = vec2<f32>(o) - ft;
                let t = lit_tap(f0.x + o.x, f0.y + o.y, exp(-dot(d, d) / 1.5), pg, ng, tg, true);
                irr += t.irr; spec += t.spec; wsum += t.w;
            }
            if (wsum < 1e-4) {
                // Nor of those (a thing thinner than the traced grid): the four nearest as they are.
                irr = vec3<f32>(0.0); spec = vec3<f32>(0.0); wsum = 0.0;
                for (var k = 0; k < 4; k++) {
                    let bw = select(1.0 - ft.x, ft.x, (k & 1) == 1) * select(1.0 - ft.y, ft.y, (k >> 1u) == 1);
                    let t = lit_tap(f0.x + (k & 1), f0.y + (k >> 1u), bw, pg, ng, tg, false);
                    irr += t.irr; spec += t.spec; wsum += t.w;
                }
            }
        }
        if (wsum > 0.0) { c += (max(g.albedo, vec3<f32>(0.02)) * irr + spec) / wsum * med.w; }
    }
    // (Whether the surface moves by itself is the nearest traced sample's to say: the guides have the camera's rays alone.)
    let nq = clamp(vec2<i32>(round(rc)), vec2<i32>(0), vec2<i32>(L.isz.xy) - 1);
    let moves = unpack2x16float(gbuffer[this_half(u32(nq.y) * L.isz.x + u32(nq.x))].y).y < -0.5;
    gout[p] = vec4<f32>(finite_or_zero(max(c, vec3<f32>(0.0))), select(tg, -tg, moves));
    if (atomicLoad(&thin[2u * w * h + p]) != 0u) {
        atomicStore(&thin[2u * w * h + p], 0u);
    }
}

// `Thin`, per output pixel: a thing thinner than two pixels that the pixel's guide saw (`gupscale`), kept while the
// guides of the frames after miss it. Every output pixel has a guide each frame, at the frame's place in the pixel:
// a lamp a third of a pixel wide is seen by one frame in nine, and the others see what is behind it. The history
// holds its light; what the frames that miss it need to know is that it is still there, and where: else its light
// goes with what is behind it (before a sky that does not move with the camera's slide, a field of such lamps left
// 0.79 of its light beside its edge; `upscale` has its locks for this, live.wgsl `Lock`, found by the traced
// samples' emission), and in motion the clamp into this frame's compositions cuts it. Here the test is the guides'
// distances, which have no noise and are every pixel's own: thin is a guide nearer than both of some pair of
// opposite neighbours that no 2 x 2 block of the nine is like (within THIN_FRONT of its distance: `Lock`'s rule, on
// distance for luminance), so a wire and a leaf's tip as a lamp, lit or not. A record is the
// thing's distance, where in its pixel it was seen, and how many frames it is kept without being seen again
// (THIN_LIFE: a sequence and a half of the guides' eight places); in one word: the distance's logarithm in sixteen
// bits (a 2048th of a stop), the life in four, the place in six each way.
// - `gcarry` takes each record of the previous frame to where its point is now, by the two cameras alone (a thing
//   on a surface that moves by itself is not recorded: it is found again when a guide next sees it), onto the pixel
//   it falls in and the eight around that one: the longest-lived where several come to one pixel, then the nearest.
//   (A pixel reads one word so; reading the nine landing places around itself, most of them empty, was a fifth of
//   `gupscale`'s time.)
// - `gupscale` takes, for a pixel, the thing its own guide saw, else the one that came to it if it lies in front
//   of what the pixel sees: the history there moves by that thing's motion (an edge moves with what is in front of
//   it), is spared the clamp in motion while the record's life is young, and `judge`'s finding of something gone
//   is not taken for it. The pixel the thing lies in keeps its record (of things in neighbouring pixels the best
//   one's is kept, and the others are found again when a guide sees them). Where no thing is around now and one
//   was recorded around the place the history comes from, the history holds a thing that has gone on: if this
//   frame's compositions do not explain its colour it is dropped.
const THIN_LIFE: u32 = 12u;
const THIN_FRONT: f32 = 0.05;
// A record's word, 0: none. From the top: the life + 1 in four bits, the distance's code from the far end in
// fourteen (a 512th of a stop), the place in seven each way: from a pixel before this one to a pixel after it, for
// the records `gcarry` leaves at a thing's neighbours. The greater of two words is the longer-lived record, then the
// nearer.
struct Thin { t: f32, life: u32, at: vec2<f32> };
fn thin_pack(t: f32, life: u32, at: vec2<f32>) -> u32 {
    let code = u32(clamp(round((log2(max(t, 1.0e-6)) + 10.0) * 512.0), 0.0, 16383.0));
    let a = vec2<u32>(clamp((at + 1.0) * (128.0 / 3.0), vec2<f32>(0.0), vec2<f32>(127.0)));
    return ((min(life, 13u) + 1u) << 28u) | ((16383u - code) << 14u) | (a.x << 7u) | a.y;
}
fn thin_unpack(v: u32) -> Thin {
    return Thin(exp2(f32(16383u - ((v >> 14u) & 0x3fffu)) / 512.0 - 10.0), (v >> 28u) - 1u, (vec2<f32>(f32((v >> 7u) & 127u), f32(v & 127u)) + 0.5) * (3.0 / 128.0) - 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn gcarry(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = i32(L.size.x);
    let h = i32(L.size.y);
    if (L.size.w != 0u || L.state.w == 0u || i32(gid.x) >= w || i32(gid.y) >= h) { return; }
    let v = atomicLoad(&thin[last_half(gid.y * L.size.x + gid.x)]);
    if ((v >> 28u) <= 1u) { return; }
    let r = thin_unpack(v);
    let was = vec2<f32>(gid.xy) + r.at;
    let pw = L.prev.pos.xyz + ray_dir(L.prev, was.x, was.y) * r.t;
    let c = cur_pixel(pw);
    let at = c.xy + 0.5;
    let q = vec2<i32>(floor(at));
    if (c.z <= 0.0 || q.x < 0 || q.y < 0 || q.x >= w || q.y >= h) { return; }
    let t = distance(pw, L.cur.pos.xyz);
    for (var k = 0; k < 9; k++) {
        let x = q.x + k % 3 - 1;
        let y = q.y + k / 3 - 1;
        if (x < 0 || y < 0 || x >= w || y >= h) { continue; }
        atomicMax(&thin[u32(2 * w * h + y * w + x)], thin_pack(t, r.life - 1u, at - vec2<f32>(f32(x), f32(y))));
    }
}

// The upscaler's state of each traced sample, after `compose`: how much it flickers (`Flicker`) and the thin feature's
// lock (`Lock`), into this frame's half of `up_state`.
@compute @workgroup_size(8, 8, 1)
fn track(@builtin(global_invocation_id) gid: vec3<u32>) {
    let iw = L.isz.x;
    let ih = L.isz.y;
    if (gid.x >= iw || gid.y >= ih) { return; }
    let q = gid.y * iw + gid.x;
    let sp = sample_pos(i32(gid.x), i32(gid.y));
    let sv = sample_vel[q];
    let vel = sv.xy;
    let depth = sv.z;
    let reactive = sv.w;
    // How much this sample flickers (`Flicker`), from where its surface was in the previous frame's traced grid.
    let now = min(lum(fb[q].rgb), 6.0e4);
    var f = Flicker(vec2<f32>(0.0), 0.0, 0.0);
    let ps = vec2<i32>(L.isz.zw);
    if (L.size.w == 0u && ps.x > 0) {
        let pc = vec2<i32>(floor((sp - vel) * vec2<f32>(ps) / vec2<f32>(f32(L.size.x), f32(L.size.y))));
        if (pc.x >= 0 && pc.y >= 0 && pc.x < ps.x && pc.y < ps.y) {
            f = flicker_at(u32(pc.y * ps.x + pc.x));
        }
    }
    let still = 1.0 - clamp(length(vel) / UP_SPEED, 0.0, 1.0);
    // The light here changed (a shadow's edge passed, a lamp's pool moved, a light switched): the composed sample
    // jumped by more than LIGHT_CHANGE of itself since the previous frame at the same surface point, and by far more
    // than it flickers under the jitter (`Flicker`). Its history is of the light before: `upscale` holds it to this
    // frame's samples. Without it, a shadow swept over a still floor (a character running in the sun) left a
    // line of its edge a frame, fading over UP_SAMPLES frames: the floor stands still, so nothing clamped it, and a
    // line a pixel wide widens its own range. While the lighting is live (`mode.z`: something moved, as anti-lag).
    // The flicker's frame count starts again there (`n`): until it is LIGHT_SETTLE again, `upscale` holds the history
    // around to this frame's samples (the line of an edge outlives the frame that edge passed).
    var changed = false;
    if (L.mode.z != 0u && f.n >= 2.0) {
        let jump = abs(now - f.last.x) / max(max(now, f.last.x), 1.0e-4 / exposure_scale());
        changed = jump > LIGHT_CHANGE && jump > LIGHT_FLICKER * f.sd;
    }
    var sd = select(1.0, f.sd, f.n >= 1.0);
    if (f.n >= 2.0) {
        let bend = min(abs(now - 2.0 * f.last.x + f.last.y) / max(max(now, max(f.last.x, f.last.y)), 1e-9), UP_ONSET * max(f.sd, 0.01));
        sd = sqrt(mix(f.sd * f.sd, bend * bend / 6.0, still / min(f.n - 1.0, 8.0)));
    }
    // The thin feature's lock here (`Lock`): new where this sample's emission is one, else the one `lock_carry` brought
    // here, a frame older.
    let floor_l = 0.01 / exposure_scale();
    let inv_s = 1.0 / max(L.misc2.w, 1.0);
    let e4 = lum(sample_px[q].emit.rgb) * inv_s + floor_l;
    var like = 16u;
    var across = false;
    for (var k = 0; k < 4; k++) {
        let ox = k % 3 - 1;
        let oy = k / 3 - 1;
        let ja = u32(clamp(i32(gid.y) + oy, 0, i32(ih) - 1)) * iw + u32(clamp(i32(gid.x) + ox, 0, i32(iw) - 1));
        let jb = u32(clamp(i32(gid.y) - oy, 0, i32(ih) - 1)) * iw + u32(clamp(i32(gid.x) - ox, 0, i32(iw) - 1));
        let a = lum(sample_px[ja].emit.rgb) * inv_s + floor_l;
        let b = lum(sample_px[jb].emit.rgb) * inv_s + floor_l;
        if (max(a, e4) < THIN_LIKE * min(a, e4)) { like |= 1u << u32(k); }
        if (max(b, e4) < THIN_LIKE * min(b, e4)) { like |= 1u << u32(8 - k); }
        across = across || (e4 > THIN_LIKE * max(a, b)) || (THIN_LIKE * e4 < min(a, b));
    }
    let thin = across && (like & 27u) != 27u && (like & 54u) != 54u && (like & 216u) != 216u && (like & 432u) != 432u;
    let fw = atomicLoad(&lock_fwd[q]);
    if (fw != 0u) { atomicStore(&lock_fwd[q], 0u); }
    var was = Carried(0.0, 0.0, 0.0, vec2<f32>(0.0), false);
    // (Not onto a moving object's surface: the thing locked there a frame ago has moved, likely with the object that
    // started moving under it.)
    if (fw != 0u && L.size.w == 0u && ps.x > 0 && !gb_unpack(gbuffer[this_half(q)]).moves) { was = carry((fw & 0x1ffffffu) - 1u); }
    var life = max(was.life - 1.0 / jitter_phases(), 0.0);
    var lz = was.depth;
    var at = clamp(was.at - vec2<f32>(f32(gid.x), f32(gid.y)), vec2<f32>(0.0), vec2<f32>(0.999));
    if (thin) {
        life = 1.0;
        lz = depth;
        at = L.jit.xy;
    }
    life *= 1.0 - reactive;
    up_state[this_half(q)] = vec4<u32>(pack2x16float(vec2<f32>(now, select(now, f.last.x, f.n >= 1.0))), pack2x16float(vec2<f32>(sd * still, select(min(max(f.n + still, 1.0), 9.0), 1.0, changed))), pack2x16float(vec2<f32>(life, min(lz, 6.0e4))), pack2x16float(at));
}

// The upscaler works on linear radiance and its means are plain ones. (Weighted by 1 / (1 + luminance x exposure), so
// that a bright sample does not outweigh its neighbours, the blend with the history lost light around lamps: Bistro
// read 0.974 of offline's luminance for 1.015, with no less flicker and no shorter a trail in motion to show for it.)

// Samples of colour history an output pixel holds at most (a frame adds its nearest traced sample's weight): holding
// still, and moving UP_SPEED output pixels a frame or faster.
const UP_SAMPLES: f32 = 16.0;
const UP_MOVING: f32 = 4.0;
// The most it holds while the scene's lighting changes (`L.mode.z`), as the denoiser's histories are bounded then
// (live/mod.rs `HISTORY_LIVE`): a change of the lighting too slow or too noisy for `reject` to find trails by the
// history's length. A city through an afternoon in ten seconds, the camera still, ΔE against offline 2.32 → 1.91 (a
// still view gathers less under a light that changes: 0.95 of offline's detail → 0.91). Not at a thin feature
// (`Lock`): a lamp finer than a pixel is hit once in a jitter sequence, and a history shorter than the sequence shows
// each hit (thirty-six lamps a centimetre wide before a wall while something moves: the picture's 4 x 4 means change
// 1.40 steps of 255 a frame without the exception, 1.27 with it; the city's ΔE is 1.81 without it). Tried and not
// kept: the same bound for every history that is resampled, whatever the lighting does (no clip's picture, detail or
// flicker differs between 12 and 16 samples there, and with 8 the lamps' wall changes a fifth more than it did);
// 8 samples everywhere (a still room of lamps changes a quarter more from frame to frame).
const UP_LIVE: f32 = 8.0;
const UP_SPEED: f32 = 1.0;
// The reconstruction kernel exp(-UP_SHARP d^2), d in output pixels from the pixel's centre to a traced sample.
const UP_SHARP: f32 = 3.5;
// A history that this frame's samples lie outside of by this share of their luminance is dropped entirely (`reject`).
const UP_REJECT: f32 = 0.25;
// The same on animated shading (`compose`'s reactive mask): it shows this frame's picture, not a mean of the last ones.
const UP_REACTIVE: f32 = 4.0;
// The share of a pixel a medium that changes with time takes (`medium_share`) from which the pixel is as reactive.
const UP_MEDIUM: f32 = 0.25;
// How much a composed sample's luminance changes from the previous frame, as a share of it, and in deviations of its
// own flicker, before the light there counts as changed (`track`), and the flicker frame count from which it counts
// as settled again (`upscale`).
const LIGHT_CHANGE: f32 = 0.35;
const LIGHT_FLICKER: f32 = 2.5;
const LIGHT_SETTLE: f32 = 6.0;
// How far outside the range of the history's pixels around it a point sample may lie (`judge`): this many deviations
// of the traced sample's own flicker (`Flicker`). Of 1, 2, 3 (measured while the deviation was still an amount of
// light): Bistro held still changes 0.49, 0.42, 0.38 from frame to frame, and Tokyo's skyline at dusk is furthest from
// its held frame at 3.
const UP_FLICKER: f32 = 2.0;
// The most a frame's change counts for in the flicker, in deviations of what it was (or of 1 % of the level).
const UP_ONSET: f32 = 4.0;
// A surface counts as gone from in front when what is nearest now lies behind what was nearest by this share of its
// depth (`judge`), and the history as stale there when it lies outside this frame's range by UP_STALE of its luminance.
const UP_GONE: f32 = 0.05;
// How many of its own standard errors the mean distance of the samples around a traced pixel stands from zero before
// it counts as a finding against the history, and from where it counts in full (`reject`).
const UP_FINDING: f32 = 2.5;
const UP_CERTAIN: f32 = 5.0;
const UP_STALE: f32 = 0.05;

// History rejection at the render resolution (where UE's TSR judges its history too), in two passes. What a frame
// can say about the history is its low frequencies. Clipping each output pixel's history into the traced colours'
// range (a full-resolution TAA's rule) cut the detail finer than a traced pixel every frame; here the test is turned
// round: each traced sample is held against the range of the history around the very point it was taken at (where
// that point was a frame ago). A still, converged image explains every sample, however fine its detail and whichever
// side of an edge the jitter put the sample on; what the history cannot explain (a disocclusion, a light switched) is
// how far the sample lies outside that range.

// The one case that test cannot see is the rim of something that went away: output pixels that were part object, part
// background, whose colour the background's samples next to them explain. That is a disocclusion, and it is found the
// way every upscaler finds one, by depth: what is nearest the camera among the nine samples now lies behind what was
// nearest among the nine of the previous frame there (both dilated, so a still edge under the jitter mostly agrees
// with itself), confirmed by colour (the history there lies outside this frame's range), so the still edges that the
// jitter does catch keep their history. Not where a thin feature is locked (`Lock`): a lamp finer than a pixel comes
// and goes among the nine samples with the jitter alone, in front of whatever is behind it, its light in the history
// and not in this frame; every lamp against the sky was something gone each frame the samples missed it, and a field
// of them, held still, kept a third of its light. (Thin things that do not emit, a wire, a lattice by day, are still
// taken so. Asking that the two depths move against each other on screen was tried and is wrong here: a wall blown
// out uncovers what is behind it with nothing moving.)

// A sample is a point and the history's pixels are means over a pixel: of a feature finer than a pixel (a row of
// windows, a grating) a sample lies outside their range in a still picture too, a little further on some jitters than
// on others, and correcting for that flickers. How far is not the history's to say. (It was: half the range of the
// history's nine pixels. A pixel standing off the truth then widened the range of the samples next to it, which were
// allowed to stand off by half of that, and so outward: under a sky that dimmed every frame a silhouette kept the sky
// of seconds ago in a glow ten pixels wide, with nothing but the blend to bound it.) It is the samples': how much the
// traced sample at this place changes from one frame to the next under the jitter, which is what a temporal
// upscaler's flicker history is for (UE's TSR keeps the input's luminance over time for the same decision).

// `Flicker`, per traced sample, in `up_state`'s x and y (f16; `track` keeps it): the composed sample's luminance of
// the last frame and of the one before, the deviation of its frame-to-frame change as a share of its level, and of how
// many frames that is (0: none; the deviation is then 1: unknown, as much as the level), all read where the sample's
// surface was a frame ago (in motion the place on screen would read the motion as flicker).
// - The deviation is of the second difference (this frame's, less twice the last, plus the one before: of
//   independent samples its mean square is six variances), which a steady rise or fall does not have: a sky dimming
//   4 % a frame is no flicker. A running mean over the first eight frames, an exponential one after.
// - A share of the level (the largest of the three frames), not an amount of light: what a lit floor's samples
//   scattered by says nothing of the same floor with the lamp off.
// - Tolerance is earned slowly: a frame's second difference counts for UP_ONSET deviations at most, so a light
//   switched (two large ones) raises it by a fifth and a pixel that really flickers reaches its level in a second.
// - Flicker is the jitter's with all else still: a pixel in motion changes by its motion (a wet street's reflections
//   every frame), so the deviation is added to by how still the pixel is and kept by the same, none from UP_SPEED on
//   (TSR fades its flicker rule out with velocity too): a pixel that moved has none and earns it again at rest,
//   while its history, cut to UP_MOVING samples by the motion, grows back.
// `Lock`, per traced sample, in `up_state`'s z (f16; the other half free): how much longer the picture here counts as a
// thin feature, 1 when a sample showed one, a jitter sequence later 0 (FSR 2's pixel locks). A thin feature is a sample
// no 2 x 2 block of the nine around it is like (within THIN_LIKE of its luminance: FSR 2's rule) and that is above both
// or below both of some pair of opposite neighbours: a lamp or a lit window finer than a traced pixel, which most
// frames' samples miss, and the dark sample between two of them, which is this frame's miss. (FSR 2 asks for a sample
// brighter or darker than all those unlike it, a single line's rule: of lamps strung a pixel apart, in several colours,
// most have a brighter neighbour, and Tokyo Tower's legs went unlocked. A slope is above one neighbour and below the
// other in every direction and stays out.) The rules that hold the history to this frame's samples stand back for a
// locked pixel: at the locked thing its history is not clamped into the nine samples in motion (`upscale`, LOCK_REACH:
// the lamp no sample hit this frame is still there; Tokyo Tower in a turn lost a quarter of its light and its legs), and its
// sample's distance from the history's range is no finding (`judge`: a hit lies above the range, a miss within it, and
// the corrections went one way); nor is a lamp the samples miss this frame something gone from in front (`judge`'s
// depth test). UE's TSR loosens its clamp the same way where it detects thin geometry.
// A lock moves with what it is for, not with the surface the sample behind it hit: it keeps that thing's view depth
// (in z's other half: the lamp's, the sample's that hit it) and where in its traced pixel it was (w: the sample's
// jitter then), and the next frame `lock_carry` takes that point to where it is now, by the two cameras alone (a lamp
// that moves itself is found again when a sample next hits it), onto the traced sample whose pixel it falls in. And
// it moves the history there: in `judge` a locked lamp is a candidate for the nearest surface among the nine, with the
// motion of its own depth. (Before, a lamp no sample hit this frame went with what was behind it: its lock drifted
// over the background in a parallax, and its history was read where the background had been, a second copy of the
// lamp where something else had been one; the clamp in motion, spared only in part over the nine samples around a
// lock, bounded that copy.)
// The test runs on what the camera ray saw directly (the sample's emission: lamps, windows, signs), which has no noise:
// FSR 2's test is made for a rasterised frame, and on the composed sample of a traced one (short histories in motion,
// reflections without a spatial filter: more than 5 % from sample to sample) it called most of Kabukichō thin; the
// clamp was then off everywhere and the reflections on the wet street trailed 78 pixels in a strafe for 53.
const THIN_LIKE: f32 = 1.05;
// How far from the locked thing (output pixels, from where in its traced pixel it is: `Lock`) the lock spares the
// history from the clamp in motion, in full; half a pixel further, not at all. The reconstruction's own reach (a
// sample's weight a pixel away is 3 %, UP_SHARP). Nearer, the lamp's own light is cut; further, the halo that
// resampling the history spreads around it every frame is kept. Tokyo Tower in a quick orbit of the play window (1.146
// degrees a frame about a point 50 m ahead) against offline, the last moving frame, ΔE / luminance: 0.5 pixel
// 4.31 / 0.73, 1 pixel 3.90 / 0.97, 1.5 pixels 4.17 / 1.17; before (every output pixel of the nine traced samples
// around a lock spared by 0.75) 4.30 / 0.99. In a turn (0.25 degrees a frame) 2.29 / 0.69, 2.01 / 0.92, 2.13 / 1.06;
// before 2.12 / 0.84. (Spared in full over the nine, the tower was too bright even in the turn, where nothing moves
// against what is behind it: 1.10.)
const LOCK_REACH: f32 = 1.0;
// The frames of the jitter sequence (live/frame.rs: 8 at full resolution, as many more as an output pixel has fewer samples).
fn jitter_phases() -> f32 {
    return clamp(round(8.0 * f32(L.size.x) * f32(L.size.y) / (f32(L.isz.x) * f32(L.isz.y))), 8.0, 512.0);
}
// (In full for the first half of its life, fading over the second.)
fn locked(q: u32) -> f32 { return clamp(2.0 * unpack2x16float(up_state[this_half(q)].z).x, 0.0, 1.0); }

// The previous frame's lock at its traced sample p (`Lock`): its life, the view depth of what it is for in the previous
// frame's view (`was`: the previous g-buffer's) and in this frame's (`depth`; 0 both: the sky), and where it is now,
// in this frame's traced coordinates (sample q sits at q + L.jit.xy); `ahead`: in front of the camera.
struct Carried { life: f32, was: f32, depth: f32, at: vec2<f32>, ahead: bool };
fn carry(p: u32) -> Carried {
    let ps = vec2<f32>(L.isz.zw);
    let v = up_state[last_half(p)];
    let lz = unpack2x16float(v.z);
    let was = (vec2<f32>(f32(p % L.isz.z), f32(p / L.isz.z)) + unpack2x16float(v.w)) * vec2<f32>(f32(L.size.x), f32(L.size.y)) / ps;
    let c = cur_pixel(view_point(L.prev, was, lz.y));
    return Carried(lz.x, lz.y, select(0.0, c.z, lz.y > 0.0), (c.xy + 0.5) * vec2<f32>(f32(L.isz.x), f32(L.isz.y)) / vec2<f32>(f32(L.size.x), f32(L.size.y)), c.z > 0.0);
}

// Each lock of the previous frame onto the traced sample its point falls in now (`Lock`), the longest-lived where two
// fall in one (the later sample where they tie): an atomic max of (life in 7 bits, the sample + 1 in 25: an 8K grid),
// which `track` reads. And the previous frame's g-buffer learns what was locked there: the nearest thing in that
// traced pixel was the lamp, which its sample most frames missed (`judge`'s test for something gone from in front
// reads it: the sky a lamp has passed over keeps the lamp in its history otherwise, which no sample there contradicts,
// since the history's pixels around a sparse lamp are dark too). Over the previous frame's traced grid (live/frame.rs).
@compute @workgroup_size(8, 8, 1)
fn lock_carry(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (L.size.w != 0u || gid.x >= L.isz.z || gid.y >= L.isz.w) { return; }
    let p = gid.y * L.isz.z + gid.x;
    let c = carry(p);
    let g = gb_unpack(gbuffer[last_half(p)]);
    // (A lock on a moving object's surface went with it: the two cameras cannot take it there, and left where it was
    // it kept the object's light in the history over whatever it uncovered, a copy of its screen's text a frame. It
    // is found again where a sample next shows the thing.)
    if (g.moves) { return; }
    if (c.life > 0.0 && c.was > 0.0 && (g.depth <= 0.0 || c.was < g.depth)) {
        gbuffer[last_half(p)].y = gb_dr(c.was, g.rough, g.moves);
    }
    if (c.life * jitter_phases() <= 1.0 || !c.ahead) { return; }
    let q = vec2<i32>(floor(c.at));
    if (q.x < 0 || q.y < 0 || q.x >= i32(L.isz.x) || q.y >= i32(L.isz.y)) { return; }
    atomicMax(&lock_fwd[u32(q.y) * L.isz.x + u32(q.x)], ((u32(c.life * 126.0) + 1u) << 25u) | (p + 1u));
}

// The motion of the lock at traced sample j (`Lock`) by its own depth: from where its point was the previous frame
// to where it is (output pixels, as `compose`'s).
fn lock_vel(j: u32) -> vec2<f32> {
    let v = up_state[this_half(j)];
    let up = vec2<f32>(f32(L.size.x), f32(L.size.y)) / vec2<f32>(f32(L.isz.x), f32(L.isz.y));
    let e = (vec2<f32>(f32(j % L.isz.x), f32(j / L.isz.x)) + unpack2x16float(v.w)) * up;
    let pv = prev_pixel(view_point(L.cur, e, unpack2x16float(v.z).y));
    if (pv.z <= 0.0) { return vec2<f32>(0.0); }
    return clamp(e - 0.5 - pv.xy, vec2<f32>(-2048.0), vec2<f32>(2048.0));
}

struct Flicker { last: vec2<f32>, sd: f32, n: f32 };
fn flicker_at(q: u32) -> Flicker {
    let v = up_state[last_half(q)];
    let b = unpack2x16float(v.y);
    return Flicker(unpack2x16float(v.x), b.x, b.y);
}

// `judge`: per traced sample, into `judged_slot` (f16): that distance (linear RGB), the sample's luminance (< 0: no
// history there), the motion its output pixels reproject by: the surface nearest the camera among the nine samples
// around (the sky the farthest), since an edge moves with what is in front of it; and whether its history is of
// something that is gone.
// (`dark`: the light that counts as none at this frame's exposure, a hundredth of display white; for `gupscale`, which
// has the frame's exposure from here.)
struct Judged { d: vec3<f32>, lum: f32, vel: vec2<f32>, gone: bool, moved: bool, dark: f32 };
fn judged_at(q: u32) -> Judged {
    let v = up_state[judged_slot(q)];
    let b = unpack2x16float(v.y);
    return Judged(vec3<f32>(unpack2x16float(v.x), b.x), b.y, unpack2x16float(v.z), (v.w & 3u) != 0u, (v.w & 3u) == 2u, unpack2x16float(v.w).y);
}

@compute @workgroup_size(8, 8, 1)
fn judge(@builtin(global_invocation_id) gid: vec3<u32>) {
    let iw = i32(L.isz.x);
    let ih = i32(L.isz.y);
    if (i32(gid.x) >= iw || i32(gid.y) >= ih) { return; }
    let q = gid.y * L.isz.x + gid.x;
    var near = 1.0e30;
    var vel = vec2<f32>(0.0);
    // (A lock's depth among them, for the motion only: a lamp the samples missed moves the history by its own.)
    var vnear = 1.0e30;
    let parallax = L.size.w == 0u && camera_moves();
    for (var k = 0; k < 9; k++) {
        let qx = i32(gid.x) + k % 3 - 1;
        let qy = i32(gid.y) + k / 3 - 1;
        if (qx < 0 || qy < 0 || qx >= iw || qy >= ih) { continue; }
        let j = u32(qy * iw + qx);
        let mv = sample_vel[j];
        let z = select(1.0e29, mv.z, mv.z > 0.0);
        near = min(near, z);
        if (z < vnear) {
            vnear = z;
            vel = mv.xy;
        }
        // (Not the lamp this sample hit: its own depth, to f16's rounding, and its own motion, the lamp's if it moves.)
        if (parallax) {
            let lz = unpack2x16float(up_state[this_half(j)].z);
            if (lz.x > 0.0 && lz.y > 0.0 && lz.y < vnear && lz.y < 0.98 * z) {
                vnear = lz.y;
                vel = lock_vel(j);
            }
        }
    }
    var d = vec3<f32>(0.0);
    var l = -1.0;
    var gone = false;
    var gone_moving = false;
    if (L.size.w == 0u) {
        let up = vec2<f32>(f32(L.size.x), f32(L.size.y)) / vec2<f32>(f32(iw), f32(ih));
        // Where this sample's point was a frame ago (output pixels; a pixel's centre at + 0.5).
        let was = (vec2<f32>(f32(gid.x), f32(gid.y)) + L.jit.xy) * up - vel;
        let pp = vec2<i32>(floor(was));
        var lo = vec3<f32>(1.0e30);
        var hi = vec3<f32>(-1.0e30);
        var hsum = vec3<f32>(0.0);
        var hn = 0.0;
        for (var k = 0; k < 9; k++) {
            let x = pp.x + k % 3 - 1;
            let y = pp.y + k / 3 - 1;
            if (x < 0 || y < 0 || x >= i32(L.size.x) || y >= i32(L.size.y)) { continue; }
            let hv = color_hist[last_half(u32(y) * L.size.x + u32(x))];
            if (hv.w <= 0.0 || non_finite(hv.rgb)) { continue; }
            lo = min(lo, hv.rgb);
            hi = max(hi, hv.rgb);
            hsum += hv.rgb;
            hn += 1.0;
        }
        if (hn > 0.0) {
            // (The sample is a point and the history's pixels are means: UP_FLICKER deviations of its own flicker
            // outside their range are the jitter's.)
            let c = fb[q].rgb;
            let slack = UP_FLICKER * unpack2x16float(up_state[this_half(q)].y).x * c;
            d = clamp(c - clamp(c, lo - slack, hi + slack), vec3<f32>(-6.0e4), vec3<f32>(6.0e4));
            l = min(lum(c), 6.0e4);
            // Gone from in front: the previous frame's nearest depth around where this point was (its traced grid's
            // g-buffer) against this frame's nearest, taken to the previous view by this sample's own depths.
            let ps = vec2<i32>(L.isz.zw);
            if (ps.x > 0) {
                var zr = 1.0;
                let t = fb[q].w;
                let z = sample_vel[q].z;
                if (t > 0.0 && z > 0.0) {
                    let sp = sample_pos(i32(gid.x), i32(gid.y));
                    let mv = motion_in[q];
                    let pv = prev_pixel(L.cur.pos.xyz + ray_dir(L.cur, sp.x, sp.y) * t + select(vec3<f32>(0.0), mv.xyz, mv.w > 0.5));
                    if (pv.z > 0.0) { zr = pv.z / z; }
                }
                let pc = vec2<i32>(floor(was * vec2<f32>(ps) / vec2<f32>(f32(L.size.x), f32(L.size.y))));
                var was_near = 1.0e30;
                var was_moving = false;
                for (var k = 0; k < 9; k++) {
                    let x = pc.x + k % 3 - 1;
                    let y = pc.y + k / 3 - 1;
                    if (x < 0 || y < 0 || x >= ps.x || y >= ps.y) { continue; }
                    let gq = gb_unpack(gbuffer[last_half(u32(y * ps.x + x))]);
                    let zq = select(1.0e29, gq.depth, gq.depth > 0.0);
                    if (zq < was_near) {
                        was_near = zq;
                        was_moving = gq.moves;
                    }
                }
                let now_near = select(near * zr, 1.0e29, near >= 1.0e29);
                // Uncovered by something moving: this sample's own surface (not the nearest of the nine) stands still
                // and lies behind the moving object's surface that was nearest here. The band behind a moving edge
                // takes the edge's motion (the nearest of the nine is still the object), so its history is the
                // object's, and the clamp in motion keeps it (the object's colour is among the nine): each frame
                // left a line of it where the edge had been.
                let own = select(1.0e29, sample_vel[q].z * zr, sample_vel[q].z > 0.0);
                let uncovered = was_moving && motion_in[q].w <= 0.5 && was_near < 1.0e29 && own > was_near * (1.0 + UP_GONE) + 0.01;
                if (was_near < 1.0e29 && (uncovered || now_near > was_near * (1.0 + UP_GONE) + 0.01)) {
                    var clo = vec3<f32>(1.0e30);
                    var chi = vec3<f32>(-1.0e30);
                    // (And no thin feature's lock alive among the nine: a lamp the samples miss this frame is not gone.
                    // The lock is where the lamp is now, `lock_carry`; one that has gone on leaves its last place.)
                    var alive = 0.0;
                    for (var k = 0; k < 9; k++) {
                        let qx = i32(gid.x) + k % 3 - 1;
                        let qy = i32(gid.y) + k / 3 - 1;
                        if (qx < 0 || qy < 0 || qx >= iw || qy >= ih) { continue; }
                        let j = u32(qy * iw + qx);
                        let cq = fb[j].rgb;
                        clo = min(clo, cq);
                        chi = max(chi, cq);
                        alive = max(alive, unpack2x16float(up_state[this_half(j)].z).x);
                    }
                    let hm = hsum / hn;
                    // (What was in front and is gone was a moving object's surface: it went, the jitter did not take it
                    // out of the nine. No colour asked: a rim half the object's light, half what it uncovers, lies
                    // within the noisy range of the samples of what it uncovers, and stayed a line where the object's
                    // edge was, one a frame, fading over UP_SAMPLES frames.)
                    gone = alive <= 0.0 && (was_moving || lum(abs(hm - clamp(hm, clo, chi))) > UP_STALE * lum(hm) + 0.01 / exposure_scale());
                    gone_moving = was_moving;
                }
            }
        }
    }
    // A locked sample's distance from the history's range is no finding (a lamp finer than a pixel lies above it
    // whenever a sample hits it).
    d *= 1.0 - locked(q);
    // (w: 1 gone, 2 gone with what was in front moving; its other half `dark`.)
    up_state[judged_slot(q)] = vec4<u32>(pack2x16float(d.xy), pack2x16float(vec2<f32>(d.z, l)), pack2x16float(vel), select(u32(gone), 2u, gone && gone_moving) | pack2x16float(vec2<f32>(0.0, min(0.01 / exposure_scale(), 6.0e4))));
}

// `reject`: per traced pixel, into `spec_pp`'s slot 0 (free once the specular filter is done; f16): the correction
// `upscale` adds to every output pixel's history here (linear RGB), and the share of that history to drop. The
// correction is the mean of the distances of the 5 x 5 samples around (binomial weights), as far as it is a finding. A
// traced sample is noisy: one bright sample of a lamp's light lies outside the history's range by more than the range,
// and its distance is no change of the picture. Noise is spread about zero and a change is one way, so the mean counts
// by how many of its own standard errors (the samples' scatter over the root of their number) it stands from zero:
// not under UP_FINDING, in full from UP_CERTAIN. A correction that is a large share of the colour drops the history
// too, as do samples that found none (asked of the nine nearest) and one whose history is of something gone.
// (Before, the mean of the nine nearest counted less half its scatter's share of it, about one standard error, and a
// bright sample or two among the nine passed for a change: the history was corrected by noise and dropped, anew every
// frame where the light is sparse. The change of a picture's 4 x 4 block means from a frame to the next, luma of 255,
// at 960 x 540 and half resolution on an M4, 2026-11-29, before / after / the scene's own (two offline renders a frame
// apart): a night street with a crowd, the camera drifting, 1.39 / 1.01 / 0.54; a hall of moving machines 1.20 / 0.85 /
// 0.52; a still room of lamps 0.043 / 0.033 / 0. With every sample four times over the rule before read 0.91 and 0.90
// to 1.00: the excess was the samples' noise. The thresholds were first 2 and 4, the highest at which what a moving
// object leaves behind was no worse (bench-object-ghosting: of sixteen moments fifteen as before or better, one 1.5 %
// more). They are 2.5 and 5 since 2026-12-01, for what the picture does while the camera moves, which those clips,
// their cameras all but still, do not show. Two scenes recorded in lockstep at 60 frames a second (1280 x 720, half
// resolution, an M4) while the camera turns at 40 degrees a second, strafes, orbits and stops from 8 m/s; the same
// measure over the six frames after a move ends, at 2 and 4 / 2.5 and 5 / 3 and 6 / under MetalFX's upscaler given the
// same denoised frames. The street, nothing in it moving: after the turn 0.63 / 0.43 / 0.34 / 0.38, the strafe 0.92 /
// 0.63 / 0.51 / 0.48, the stop 1.00 / 0.67 / 0.49 / 0.44, and before any move 0.18 / 0.13 / 0.12 / 0.30. The hall, its
// machines moving throughout: 1.95 / 1.52 / 1.29 / 1.13, 2.78 / 2.25 / 1.94 / 1.88, 2.38 / 1.96 / 1.73 / 2.16, and 1.65
// / 1.41 / 1.28 / 1.22. Against offline renders of nine moments of the hall's moves the picture's ΔE is within 0.05 of
// what it was (mid-turn 4.81 → 4.82, as the camera stops 5.65 → 5.67) and it has 1 to 5 % less of their detail
// (mid-turn 0.462 → 0.453). The three clips read 0.75, 0.72, 0.025. The price is what a moving object leaves behind: 3
// to 12 % more over the sixteen moments (5.9 % in the mean), its trails as long to within five pixels but for a thrown
// lamp's as it stops (259 → 275). At 3 and 6 that is 6 to 22 % more (11.2 %), and the lamp's trail a tenth of a second
// after its stop 95 pixels for 64. At 1.5 and 3 the street reads 1.61. A change keeps its sign from frame to frame and
// noise does not: within one frame they are told no further apart. Over 7 x 7 samples: the same as over 5 x 5. The
// frame's time is as it was, clips alternated.)
@compute @workgroup_size(8, 8, 1)
fn reject(@builtin(global_invocation_id) gid: vec3<u32>) {
    let iw = i32(L.isz.x);
    let ih = i32(L.isz.y);
    if (i32(gid.x) >= iw || i32(gid.y) >= ih) { return; }
    let q = gid.y * L.isz.x + gid.x;
    let jq = judged_at(q);
    if (jq.gone) {
        spec_store(0u, q, vec4<f32>(0.0, 0.0, 0.0, select(1.0, 2.0, jq.moved)));
        return;
    }
    let e = exposure_scale();
    var d1 = vec3<f32>(0.0);
    var x1 = 0.0;
    var x2 = 0.0;
    var level = 0.0;
    var wsum = 0.0;
    var wsq = 0.0;
    var wall = 0.0;
    var wfound = 0.0;
    for (var k = 0; k < 25; k++) {
        let dx = k % 5 - 2;
        let dy = k / 5 - 2;
        let qx = i32(gid.x) + dx;
        let qy = i32(gid.y) + dy;
        if (qx < 0 || qy < 0 || qx >= iw || qy >= ih) { continue; }
        // (Whether a sample found a history is asked of the nine nearest.)
        let adx = abs(dx);
        let ady = abs(dy);
        var w9 = 0.0;
        if (adx <= 1 && ady <= 1) { w9 = select(0.25, 0.5, adx == 0) * select(0.25, 0.5, ady == 0); }
        wall += w9;
        var j = jq;
        if (k != 12) { j = judged_at(u32(qy * iw + qx)); }
        if (j.lum < 0.0) { continue; }
        wfound += w9;
        let wt = atrous_w1d(adx) * atrous_w1d(ady);
        let hw = 1.0 / (1.0 + j.lum * e);
        let x = lum(j.d) * hw;
        d1 += j.d * wt;
        x1 += x * wt;
        x2 += x * x * wt;
        level += j.lum * hw * wt;
        wsum += wt;
        wsq += wt * wt;
    }
    var delta = vec3<f32>(0.0);
    var drop = 1.0;
    if (wsum > 0.0) {
        let mean = x1 / wsum;
        let n = wsum * wsum / max(wsq, 1e-12);
        let se = sqrt(max(x2 / wsum - mean * mean, 0.0) / max(n - 1.0, 1.0));
        let keep = clamp((abs(mean) / max(se, 1e-12) - UP_FINDING) / (UP_CERTAIN - UP_FINDING), 0.0, 1.0);
        delta = d1 / wsum * keep;
        var found = 0.0;
        if (wall > 0.0) { found = wfound / wall; }
        drop = clamp(abs(mean) * keep / (UP_REJECT * level / wsum + 0.01 / e), 0.0, 1.0) * found + (1.0 - found);
    }
    spec_store(0u, q, vec4<f32>(clamp(delta, vec3<f32>(-6.0e4), vec3<f32>(6.0e4)), drop));
}

// Colour history (linear, w = samples) at previous-frame output position (fx, fy): Catmull-Rom over 4 x 4 pixels
// (bilinear resampling every frame blurs while the view moves), held within the range of the four pixels around the
// position (the filter's negative lobes ring at strong edges).
fn up_history(fx: f32, fy: f32) -> vec4<f32> {
    let x1 = floor(fx);
    let y1 = floor(fy);
    let t = vec2<f32>(fx - x1, fy - y1);
    let wx = catrom(t.x);
    let wy = catrom(t.y);
    var h = vec4<f32>(0.0);
    var lo = vec4<f32>(1.0e30);
    var hi = vec4<f32>(-1.0e30);
    for (var j = 0; j < 4; j++) {
        let qy = u32(clamp(i32(y1) + j - 1, 0, i32(L.size.y) - 1));
        let wy_j = vec4_lane(wy, j);
        for (var i = 0; i < 4; i++) {
            let qx = u32(clamp(i32(x1) + i - 1, 0, i32(L.size.x) - 1));
            let v = color_hist[last_half(qy * L.size.x + qx)];
            h += v * (vec4_lane(wx, i) * wy_j);
            if ((i == 1 || i == 2) && (j == 1 || j == 2)) {
                lo = min(lo, v);
                hi = max(hi, v);
            }
        }
    }
    return clamp(h, lo, hi);
}

// The temporal upscaler: the composed frame of the traced grid (fb, `compose`) to the output grid, one colour history. Each output pixel takes this frame's traced samples around it by their distance (the frame's jitter moves
// them), reprojects its history by the motion `judge` chose there, corrects and discounts that history by `reject`'s
// verdict, and blends by how near a sample came.
@compute @workgroup_size(8, 8, 1)
fn upscale(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = L.size.x;
    let h = L.size.y;
    if (gid.x >= w || gid.y >= h) { return; }
    let i = gid.y * w + gid.x;
    let iw = i32(L.isz.x);
    let ih = i32(L.isz.y);
    let up = vec2<f32>(f32(w), f32(h)) / vec2<f32>(f32(iw), f32(ih)); // output pixels a traced pixel
    // In traced-sample units: sample (qx, qy) sits at (qx, qy), this pixel's centre at rc.
    let rc = vec2<f32>(f32(gid.x) + 0.5, f32(gid.y) + 0.5) / up - L.jit.xy;
    let bc = clamp(vec2<i32>(round(rc)), vec2<i32>(0), vec2<i32>(iw - 1, ih - 1));
    var sum = vec3<f32>(0.0);
    var wsum = 0.0;
    var xlo = vec3<f32>(1.0e30);
    var xhi = vec3<f32>(-1.0e30);
    // (A lock spares the output pixels at the thing it is for: where in its traced pixel that is, `Lock`; full within
    // LOCK_REACH output pixels, none half a pixel further.)
    var lock = 0.0;
    var shaded = 0.0;
    let centre = vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5;
    for (var k = 0; k < 9; k++) {
        let qx = bc.x + k % 3 - 1;
        let qy = bc.y + k / 3 - 1;
        if (qx < 0 || qy < 0 || qx >= iw || qy >= ih) { continue; }
        let d = (vec2<f32>(f32(qx), f32(qy)) - rc) * up;
        let wt = exp(-UP_SHARP * dot(d, d));
        let c = fb[u32(qy * iw + qx)].rgb;
        sum += c * wt;
        wsum += wt;
        xlo = min(xlo, c);
        xhi = max(xhi, c);
        let j = u32(qy * iw + qx);
        let at = (vec2<f32>(f32(qx), f32(qy)) + unpack2x16float(up_state[this_half(j)].w)) * up;
        lock = max(lock, locked(j) * clamp(LOCK_REACH + 0.5 - length(at - centre), 0.0, 1.0));
        // (A sample whose light changed lately, `track`, near enough to count: fully the frame it changed, less as its
        // flicker's count grows back to LIGHT_SETTLE.)
        if (L.mode.z != 0u && wt > 0.02) {
            shaded = max(shaded, clamp((LIGHT_SETTLE - unpack2x16float(up_state[this_half(j)].y).y) / (LIGHT_SETTLE - 1.0), 0.0, 1.0));
        }
    }
    let cur = select(fb[u32(bc.y * iw + bc.x)].rgb, sum / wsum, wsum > 1e-9);
    let conf = min(wsum, 1.0);
    // `reject`'s verdict, bilinear over the four traced pixels around; the motion `judge` chose at the nearest.
    let f0 = vec2<i32>(floor(rc));
    let ft = rc - floor(rc);
    var verdict = vec4<f32>(0.0);
    var vsum = 0.0;
    var gone_near = false;
    for (var k = 0; k < 4; k++) {
        let qx = f0.x + (k & 1);
        let qy = f0.y + (k >> 1u);
        if (qx < 0 || qy < 0 || qx >= iw || qy >= ih) { continue; }
        let bw = select(1.0 - ft.x, ft.x, (k & 1) == 1) * select(1.0 - ft.y, ft.y, (k >> 1u) == 1);
        let v = spec_load(0u, u32(qy * iw + qx));
        // (A history of something gone, `reject`'s drop 2, goes wherever its verdict reaches: blended with its
        // neighbours' it left part of a moving object's edge where the edge had been, a dashed line a frame.)
        gone_near = gone_near || (v.w > 1.5 && bw > 0.0);
        verdict += vec4<f32>(v.xyz, min(v.w, 1.0)) * bw;
        vsum += bw;
    }
    verdict = select(vec4<f32>(0.0, 0.0, 0.0, 1.0), verdict / vsum, vsum > 1e-4);
    if (gone_near) { verdict = vec4<f32>(0.0, 0.0, 0.0, 1.0); }
    let vel = judged_at(u32(bc.y * iw + bc.x)).vel;
    var hist = vec4<f32>(0.0);
    if (L.size.w == 0u) {
        let hp = vec2<f32>(f32(gid.x), f32(gid.y)) - vel;
        if (hp.x > -0.5 && hp.y > -0.5 && hp.x < f32(w) - 0.5 && hp.y < f32(h) - 0.5) {
            if (vel.x == 0.0 && vel.y == 0.0) { hist = color_hist[last_half(i)]; } else { hist = up_history(hp.x, hp.y); }
        }
        if (non_finite(hist.rgb) || non_finite(vec3<f32>(hist.w))) { hist = vec4<f32>(0.0); }
    }
    var outc = cur;
    var count = conf;
    // In motion the history is resampled every frame, each time a little blurrier, and what it holds of another
    // surface (the band behind a moving edge reprojects by the edge's motion) nothing else removes: so, as the pixel's
    // speed nears UP_SPEED, it holds fewer samples (UE TSR's r.TSR.Velocity.WeightClampingSampleCount / PixelSpeed) and
    // is clamped into the range of this frame's nine samples (every temporal AA's rule; FSR 2's rectification), but for
    // a thin feature (`Lock`). Holding still it keeps both its length and the detail finer than a traced pixel, which
    // the clamp would cut. The orbit of Thames at 9 pixels a frame against offline (detail / trail px): neither
    // 0.48 / 49, the clamp 0.45 / 36, 4 samples 0.57 / 37, both 0.53 / 31.
    let moving = clamp(length(vel) / UP_SPEED, 0.0, 1.0);
    let kept = hist.w * (1.0 - verdict.w);
    if (kept > 0.0) {
        var hc = max(hist.rgb + verdict.xyz, vec3<f32>(0.0));
        // (And where the light changed among the samples around: the history is of the light before.)
        hc = mix(hc, clamp(hc, xlo, xhi), max(moving, shaded) * (1.0 - lock));
        // (While the lighting changes it holds UP_LIVE, but for a thin feature.)
        var rest = UP_SAMPLES;
        if (L.mode.z != 0u) { rest = mix(UP_LIVE, UP_SAMPLES, lock); }
        let most = min(mix(rest, UP_MOVING, moving), mix(UP_SAMPLES, UP_REACTIVE, clamp(sample_vel[u32(bc.y * iw + bc.x)].w, 0.0, 1.0)));
        count = min(kept + conf, most);
        let a = clamp(conf / max(count, 1e-4), 0.0, 1.0);
        outc = mix(hc, cur, a);
    }
    let lin = finite_or_zero(max(outc, vec3<f32>(0.0)));
    color_hist[this_half(i)] = vec4<f32>(lin, count);
    // The image: into fa, or into sb for depth of field / motion blur to read (w: the CoC of the nearest sample's depth).
    let img = vec4<f32>(lin, dof_coc(sample_vel[u32(bc.y * iw + bc.x)].z));
    if (L.misc2.z > 0.0 || L.dof.x > 0.0) { sb[i] = img; } else { fa[i] = img; }
}

// The output's history where the output is composed from its own guides (`gcompose`; live/frame.rs `decoupled`), in
// place of `upscale`: every pixel has a composition of its own each frame, on this frame's surfaces and by the
// denoised lighting, so there are no samples to gather. What judges the history stays (`track`, `judge`, `reject`:
// a traced sample's flicker, its distance from the history, the verdict of the samples around together): measured
// without them on 2026-12-04, what a moving object leaves behind was 28 % further from its settled frame than with
// the upscaler (for 18 % nearer with them) and a lamp's bounce took four times as long to settle. A thing thinner
// than two pixels is the output grid's own to keep (`Thin`): the traced samples do not move and see such a thing
// always or never, so the upscaler's locks, which those samples' emission finds, say nothing here.
// - The motion is the one `judge` chose at the nearest traced sample, or a thin thing's own; the history is
//   corrected and discounted by `reject`'s verdict between the four around, as `upscale` takes it.
// - A frame weighs G_REST by the guide sample's distance from the pixel's centre (the upscaler's kernel) at rest,
//   where the history holds UP_SAMPLES: as many frames as the upscaler's does. A pixel that moves takes whole
//   frames (G_MOVING) into its UP_MOVING samples: the composition is this frame's surfaces at the output's
//   resolution and has nothing of a resampled history's blur, so the shorter history shows more (Bistro walking,
//   detail against offline: 0.46 for 0.41 with the weight at rest, 0.54 with whole frames, flicker after a move no
//   higher). At rest whole frames flicker as the upscaler does (Bistro held, 4 x 4 change 0.144 for 0.046).
// - While the scene's lighting changes (L.mode.z) the history's level over nine pixels follows the composition's by
//   G_FOLLOW a frame (means by 1 2 1 each way: with a plain mean, whose response is negative at some frequencies,
//   the correction fed those until the picture burst). What differs between the two at that scale is the light,
//   not the sampling, and the history is sharper than the upscaler's, so a traced sample falls outside its range
//   less often and `judge` finds a slow change later (a city at dusk read 1.12 of offline's light for the
//   upscaler's 1.09; with this 1.07). Not otherwise, and no faster: the composition's own slow noise comes through
//   by the same gain (Bistro held, a tenth a frame: 4 x 4 change 0.41 for 0.046; a jump rule on one frame's
//   difference lets a bright outlier through as a lamp switched on: 1.09).
const G_REST: f32 = 0.42;
const G_MOVING: f32 = 1.0;
const G_FOLLOW: f32 = 0.03;
@compute @workgroup_size(8, 8, 1)
fn gupscale(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = L.size.x;
    let h = L.size.y;
    if (gid.x >= w || gid.y >= h) { return; }
    let i = gid.y * w + gid.x;
    let iw = i32(L.isz.x);
    let ih = i32(L.isz.y);
    let up = vec2<f32>(f32(w), f32(h)) / vec2<f32>(f32(iw), f32(ih));
    let g = gout[i];
    let cur = g.rgb;
    var xlo = vec3<f32>(1.0e30);
    var xhi = vec3<f32>(-1.0e30);
    var coarse = vec3<f32>(0.0);
    // Thin (`Thin`): this pixel's guide is nearer than both of some pair of opposite neighbours' (`far`), and no 2 x 2
    // block of the nine is like it (`like`). (The guides' distances, the sky the farthest. Two masks and no array
    // of the nine: with one, the pass took 1.29 ms for 1.09 at 1280 x 720 on an M4 while the camera moves.)
    let own = select(1.0e29, abs(g.w), g.w != 0.0);
    var like = 0u;
    var far = 0u;
    for (var k = 0; k < 9; k++) {
        let ox = k % 3 - 1;
        let oy = k / 3 - 1;
        let x = clamp(i32(gid.x) + ox, 0, i32(w) - 1);
        let y = clamp(i32(gid.y) + oy, 0, i32(h) - 1);
        var c9 = g;
        if (k != 4) { c9 = gout[u32(y) * w + u32(x)]; }
        xlo = min(xlo, c9.rgb);
        xhi = max(xhi, c9.rgb);
        coarse += c9.rgb * f32((2 - abs(ox)) * (2 - abs(oy)));
        let d = select(1.0e29, abs(c9.w), c9.w != 0.0);
        if (max(d, own) < (1.0 + THIN_FRONT) * min(d, own)) { like |= 1u << u32(k); }
        if ((1.0 + THIN_FRONT) * own < d) { far |= 1u << u32(k); }
    }
    coarse /= 16.0;
    // (Not on a surface that moves by itself.)
    let still = g.w >= 0.0;
    let across = (far & (((far >> 8u) & 1u) | ((far >> 6u) & 2u) | ((far >> 4u) & 4u) | ((far >> 2u) & 8u))) != 0u;
    let seen = still && own < 1.0e29 && across && (like & 27u) != 27u && (like & 54u) != 54u && (like & 216u) != 216u && (like & 432u) != 432u;
    // The thin thing here: the one this pixel's guide saw, else the one that came to it (`gcarry`) if it lies in front
    // of what the pixel sees.
    // (`at`: where it is, output pixels, a pixel's centre at + 0.5. `around`: one is among the nine pixels now, in
    // front of what this pixel sees or not.)
    var thing = Thin(0.0, 0u, vec2<f32>(0.0));
    var record = 0u;
    var around = seen;
    if (seen) {
        thing = Thin(own, THIN_LIFE, vec2<f32>(gid.xy) + L.jit.zw);
        record = thin_pack(own, THIN_LIFE, L.jit.zw);
    } else if (L.size.w == 0u) {
        let near = atomicLoad(&thin[2u * w * h + i]);
        if (near != 0u) {
            around = true;
            let c = thin_unpack(near);
            if (still && c.t * (1.0 + THIN_FRONT) < own) {
                thing = Thin(c.t, c.life, vec2<f32>(gid.xy) + c.at);
                // (The record stays with the pixel the thing lies in.)
                if (all(c.at >= vec2<f32>(0.0)) && all(c.at < vec2<f32>(1.0))) { record = near; }
            }
        }
    }
    if (atomicLoad(&thin[this_half(i)]) != record) {
        atomicStore(&thin[this_half(i)], record);
    }
    // (In full for the first half of its life, fading over the second, as a lock.)
    let lock = select(0.0, clamp(2.0 * f32(thing.life) / f32(THIN_LIFE), 0.0, 1.0), thing.t > 0.0);
    // The traced sample nearest the pixel: its reactive mask, its depth for the circle of confusion, the motion
    // `judge` chose there; `reject`'s verdict between the four around (`upscale`'s reading of both).
    let rc = (vec2<f32>(gid.xy) + 0.5) / up - L.jit.xy;
    let bc = clamp(vec2<i32>(round(rc)), vec2<i32>(0), vec2<i32>(iw - 1, ih - 1));
    let bq = u32(bc.y * iw + bc.x);
    let f0 = vec2<i32>(floor(rc));
    let ft = rc - floor(rc);
    var verdict = vec4<f32>(0.0);
    var vsum = 0.0;
    var gone_near = false;
    var shaded = 0.0;
    for (var k = 0; k < 4; k++) {
        let qx = f0.x + (k & 1);
        let qy = f0.y + (k >> 1u);
        if (qx < 0 || qy < 0 || qx >= iw || qy >= ih) { continue; }
        let bw = select(1.0 - ft.x, ft.x, (k & 1) == 1) * select(1.0 - ft.y, ft.y, (k >> 1u) == 1);
        let j = u32(qy * iw + qx);
        let v = spec_load(0u, j);
        gone_near = gone_near || (v.w > 1.5 && bw > 0.0);
        verdict += vec4<f32>(v.xyz, min(v.w, 1.0)) * bw;
        vsum += bw;
        // (A sample whose light changed lately, `track`: the history is of the light before.)
        if (L.mode.z != 0u && bw > 0.02) { shaded = max(shaded, clamp((LIGHT_SETTLE - unpack2x16float(up_state[this_half(j)].y).y) / (LIGHT_SETTLE - 1.0), 0.0, 1.0)); }
    }
    verdict = select(vec4<f32>(0.0, 0.0, 0.0, 1.0), verdict / vsum, vsum > 1e-4);
    // (A thin thing the traced samples saw a frame ago and miss now is not gone: its record says where it is.)
    if (gone_near && lock < 0.5) { verdict = vec4<f32>(0.0, 0.0, 0.0, 1.0); }
    let judged = judged_at(bq);
    var vel = judged.vel;
    if (thing.t > 0.0 && camera_moves()) {
        // (The thing's own motion, by its distance: what is behind it moves otherwise.)
        let pv = prev_pixel(L.cur.pos.xyz + ray_dir(L.cur, thing.at.x, thing.at.y) * thing.t);
        if (pv.z > 0.0) { vel = clamp(thing.at - 0.5 - pv.xy, vec2<f32>(-2048.0), vec2<f32>(2048.0)); }
    }
    var hist = vec4<f32>(0.0);
    if (L.size.w == 0u) {
        let hp = vec2<f32>(f32(gid.x), f32(gid.y)) - vel;
        if (hp.x > -0.5 && hp.y > -0.5 && hp.x < f32(w) - 0.5 && hp.y < f32(h) - 0.5) {
            if (vel.x == 0.0 && vel.y == 0.0) { hist = color_hist[last_half(i)]; } else { hist = up_history(hp.x, hp.y); }
        }
        if (non_finite(hist.rgb) || non_finite(vec3<f32>(hist.w))) { hist = vec4<f32>(0.0); }
        // A thing that has gone on: none around now, one around where the history comes from, and a colour there
        // that this frame's compositions do not explain (`judge`'s rule for what is gone, UP_STALE).
        if (hist.w > 0.0 && !around && L.state.w != 0u && lum(abs(hist.rgb - clamp(hist.rgb, xlo, xhi))) > UP_STALE * lum(hist.rgb) + judged.dark) {
            let hq = vec2<i32>(round(hp));
            var was = false;
            for (var k = 0; k < 9; k++) {
                let x = hq.x + k % 3 - 1;
                let y = hq.y + k / 3 - 1;
                if (x < 0 || y < 0 || x >= i32(w) || y >= i32(h)) { continue; }
                was = was || atomicLoad(&thin[last_half(u32(y) * w + u32(x))]) != 0u;
            }
            if (was) { verdict = vec4<f32>(0.0, 0.0, 0.0, 1.0); }
        }
        if (hist.w > 0.0 && L.mode.z != 0u) {
            let hq = vec2<i32>(round(hp));
            var hm = vec3<f32>(0.0);
            var hn = 0.0;
            for (var k = 0; k < 9; k++) {
                let x = hq.x + k % 3 - 1;
                let y = hq.y + k / 3 - 1;
                if (x < 0 || y < 0 || x >= i32(w) || y >= i32(h)) { continue; }
                let hv = color_hist[last_half(u32(y) * w + u32(x))];
                if (hv.w <= 0.0 || non_finite(hv.rgb)) { continue; }
                let b9 = f32((2 - abs(k % 3 - 1)) * (2 - abs(k / 3 - 1)));
                hm += hv.rgb * b9;
                hn += b9;
            }
            if (hn > 15.5) {
                hist = vec4<f32>(max(hist.rgb + G_FOLLOW * (coarse - hm / hn), vec3<f32>(0.0)), hist.w);
            }
        }
    }
    let moving = clamp(length(vel) / UP_SPEED, 0.0, 1.0);
    let dj = L.jit.zw - 0.5;
    let conf = mix(G_REST * exp(-UP_SHARP * dot(dj, dj)), G_MOVING, moving);
    var outc = cur;
    var count = conf;
    let kept = hist.w * (1.0 - verdict.w);
    if (kept > 0.0) {
        var hc = max(hist.rgb + verdict.xyz, vec3<f32>(0.0));
        // (Not at a thin thing: the one no guide saw this frame is still there.)
        hc = mix(hc, clamp(hc, xlo, xhi), max(moving, shaded) * (1.0 - lock));
        var rest = UP_SAMPLES;
        if (L.mode.z != 0u) { rest = mix(UP_LIVE, UP_SAMPLES, lock); }
        let most = min(mix(rest, UP_MOVING, moving), mix(UP_SAMPLES, UP_REACTIVE, clamp(sample_vel[bq].w, 0.0, 1.0)));
        count = min(kept + conf, most);
        outc = mix(hc, cur, clamp(conf / max(count, 1e-4), 0.0, 1.0));
    }
    let lin = finite_or_zero(max(outc, vec3<f32>(0.0)));
    color_hist[this_half(i)] = vec4<f32>(lin, count);
    let img = vec4<f32>(lin, dof_coc(sample_vel[bq].z));
    if (L.misc2.z > 0.0 || L.dof.x > 0.0) { sb[i] = img; } else { fa[i] = img; }
}

// ------------------------------------------------------------------------------------------------ exposure

// Exposure applied to scene radiance: manual (ae2.x) or this frame's auto exposure.
fn exposure_scale() -> f32 {
    if (L.ae2.w > 0.5) { return ae_state[0].x; }
    return L.misc.x;
}

fn qw() -> u32 { return (L.size.x + 3u) / 4u; }
fn qh() -> u32 { return (L.size.y + 3u) / 4u; }

// The exposure the frame's metering and thresholds go by: the manual one, or auto exposure's as the last frame left
// it (its first frame: the exposure the view starts with).
fn metering_exposure() -> f32 {
    if (L.ae2.w > 0.5 && ae_state[0].w > 0.5) { return ae_state[0].x; }
    return L.misc.x;
}

const AE_BINS: u32 = 64u;
// What a sample's position in the histogram's range (0 .. 1) is multiplied by in a bin's sum: as fine as 32 bits hold
// for every quarter-resolution texel in one bin.
fn ae_fix() -> f32 { return min(65536.0, floor(4.0e9 / f32(qw() * qh()))); }

// How much of a pixel blooms (post.rs `bloom_share`): all of it under a negative threshold, else from the threshold
// (exposed luminance) to one unit above it.
fn bloom_share(exposed: f32) -> f32 {
    if (L.post.z < 0.0) { return 1.0; }
    return clamp(exposed - L.post.z, 0.0, 1.0);
}

// The quarter-resolution view of the image (`fa`, unexposed), one read of it for three users. Per 4 x 4 block: the
// log2 of its mean luminance into `lumq` (`lum_blur` and local exposure read it; not under 12 stops below middle grey
// at the frame's exposure, post.rs `log_floor`); the same into auto exposure's histogram (`ae_bins`: a count and the
// sum of the positions in the range per bin; luminances outside the range are not counted, post.rs `exposure_scale`);
// and the mean of what blooms with that log2 luminance as the bloom pyramid's level 0 (post.rs `Pyramid`).
var<workgroup> ae_loc: array<atomic<u32>, 128>;

@compute @workgroup_size(8, 8, 1)
fn lum_down(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_index) li: u32) {
    let auto_ae = L.ae2.w > 0.5;
    if (auto_ae) {
        atomicStore(&ae_loc[li], 0u);
        atomicStore(&ae_loc[AE_BINS + li], 0u);
        workgroupBarrier();
    }
    let in_bounds = gid.x < qw() && gid.y < qh();
    if (!in_bounds && !auto_ae) { return; }
    if (in_bounds) {
        let e = metering_exposure();
        var glow = vec3<f32>(0.0);
        var sum = 0.0;
        var n = 0.0;
        for (var y = gid.y * 4u; y < min(gid.y * 4u + 4u, L.size.y); y++) {
            for (var x = gid.x * 4u; x < min(gid.x * 4u + 4u, L.size.x); x++) {
                let c = finite_or_zero(max(fa[y * L.size.x + x].rgb, vec3<f32>(0.0)));
                let l = lum(c);
                glow += c * bloom_share(l * e);
                sum += l;
                n += 1.0;
            }
        }
        let mean = sum / max(n, 1.0);
        let floor_l = log2(0.18 / 4096.0 / max(e, 1e-20));
        var l2 = floor_l;
        if (mean > 0.0) {
            l2 = log2(mean);
            if (auto_ae) {
                let t = (l2 - L.ae.z) / (L.ae.w - L.ae.z);
                if (t >= 0.0 && t <= 1.0) {
                    let b = min(u32(t * f32(AE_BINS)), AE_BINS - 1u);
                    atomicAdd(&ae_loc[b], 1u);
                    atomicAdd(&ae_loc[AE_BINS + b], u32(t * ae_fix() + 0.5));
                }
            }
        }
        let q = gid.y * qw() + gid.x;
        lumq[q] = max(l2, floor_l);
        if (L.misc.w > 0.5) { bloom_a[q] = vec4<f32>(glow / max(n, 1.0), max(l2, floor_l)); }
    }
    if (auto_ae) {
        workgroupBarrier();
        let bc = atomicLoad(&ae_loc[li]);
        if (bc > 0u) {
            atomicAdd(&ae_bins[li], bc);
            atomicAdd(&ae_bins[AE_BINS + li], atomicLoad(&ae_loc[AE_BINS + li]));
        }
    }
}

// Beyond this distance from its target (stops) auto exposure moves at its speed; within it, it closes in
// exponentially (no stop at the speed's last step). Unreal's documentation describes the same two regimes and this
// default distance.
const AE_EASE: f32 = 1.5;

// Auto exposure (L.ae2.w > 0.5) from the histogram, into `ae_state[0]` = (exposure scale, its target, log2 of the
// metered average luminance, 1 = valid): post.rs `metered_average` (the average luminance between the low and the
// high fraction of the histogram) and `auto_target` (middle grey x compensation over it, the average within its
// limits), then the exposure moved toward the target at the speed for a scene that got brighter / darker (L.ae3;
// snapped on a reset). One invocation does it and clears the histogram for the next frame.
@compute @workgroup_size(64, 1, 1)
fn exposure(@builtin(local_invocation_id) lid: vec3<u32>) {
    if (lid.x != 0u || L.ae2.w < 0.5) { return; }
    let prev = ae_state[0];
    var total = 0.0;
    for (var b = 0u; b < AE_BINS; b++) { total += f32(atomicLoad(&ae_bins[b])); }
    var goal = select(L.misc.x, prev.y, prev.w > 0.5);
    var avg_log = prev.z;
    if (total > 0.0) {
        let lo = clamp(L.ae.x, 0.0, 1.0) * total;
        let hi = max(clamp(L.ae.y, 0.0, 1.0), clamp(L.ae.x, 0.0, 1.0)) * total;
        let fix = ae_fix();
        var seen = 0.0;
        var sum = 0.0;
        var n = 0.0;
        var at_low = -1.0;
        for (var b = 0u; b < AE_BINS; b++) {
            let c = f32(atomicLoad(&ae_bins[b]));
            if (c > 0.0) {
                let l = exp2(L.ae.z + f32(atomicLoad(&ae_bins[AE_BINS + b])) / (c * fix) * (L.ae.w - L.ae.z));
                let part = min(seen + c, hi) - max(seen, lo);
                if (part > 0.0) {
                    sum += part * l;
                    n += part;
                }
                // (A window narrower than one sample: the sample at the low bound.)
                if (at_low < 0.0 && seen + c >= lo) { at_low = l; }
            }
            seen += c;
        }
        var avg = at_low;
        if (n > 0.0) { avg = sum / n; }
        if (avg > 0.0) {
            goal = 0.18 * L.ae2.x / clamp(avg, L.ae2.y, L.ae2.z);
            avg_log = log2(avg);
        }
    }
    var e = goal;
    if (prev.w > 0.5 && prev.x > 0.0 && L.ae3.w < 0.5) {
        // Stops still to go: positive when the scene got brighter (the exposure has to come down).
        let d = log2(prev.x / goal);
        let speed = select(L.ae3.y, L.ae3.x, d > 0.0) * L.ae3.z;
        let far = max(abs(d) - AE_EASE, 0.0);
        let linear = min(far, speed);
        // (What of the frame's time the linear part did not use closes in exponentially.)
        var rest = abs(d) - linear;
        if (far <= speed) { rest *= exp(-(speed - linear) / AE_EASE); }
        e = goal * exp2(sign(d) * rest);
    }
    ae_state[0] = vec4<f32>(e, goal, avg_log, 1.0);
    for (var b = 0u; b < 2u * AE_BINS; b++) { atomicStore(&ae_bins[b], 0u); }
}

// Edge-aware blur of the quarter-res log luminance (local exposure's base layer): range weight on log2 lum.
@compute @workgroup_size(8, 8, 1)
fn lum_blur(@builtin(global_invocation_id) gid: vec3<u32>) {
    let W = qw();
    let H = qh();
    if (gid.x >= W || gid.y >= H) { return; }
    let c = lumq[gid.y * W + gid.x];
    var acc = 0.0;
    var ws = 0.0;
    for (var j = -4; j <= 4; j++) {
        for (var i = -4; i <= 4; i++) {
            let x = clamp(i32(gid.x) + i * 2, 0, i32(W) - 1);
            let y = clamp(i32(gid.y) + j * 2, 0, i32(H) - 1);
            let v = lumq[u32(y) * W + u32(x)];
            let d = v - c;
            let wgt = exp(-f32(i * i + j * j) / 18.0 - d * d * 0.5);
            acc += v * wgt;
            ws += wgt;
        }
    }
    lumb[gid.y * W + gid.x] = acc / ws;
}

// Local exposure's factor (post.rs `local_exposure_factor`: a base / detail decomposition of log luminance) for exposed
// log2 luminance `l` at output pixel (x, y), exposure scale `e`: the base is `lumb` (the edge-aware blur of `lumq`)
// blended with `wide` (the wide plain blur, the bloom pyramid's fourth channel) by L.lx.z; its distance from the pivot
// (middle grey, times auto exposure's compensation) is scaled by L.lx.x above and L.lx.y below, the detail by L.lx.w.
fn local_exposure(l: f32, x: f32, y: f32, e: f32, wide: f32) -> f32 {
    if (L.lx.x == 1.0 && L.lx.y == 1.0 && L.lx.w == 1.0) { return 1.0; }
    let p = (vec2<f32>(x, y) + 0.5) / 4.0 - 0.5;
    let p0 = vec2<i32>(floor(p));
    let f = p - floor(p);
    let hi = vec2<i32>(i32(qw()) - 1, i32(qh()) - 1);
    let a = clamp(p0, vec2<i32>(0), hi);
    let b = clamp(p0 + 1, vec2<i32>(0), hi);
    let W = i32(qw());
    let edge = mix(mix(lumb[a.y * W + a.x], lumb[a.y * W + b.x], f.x), mix(lumb[b.y * W + a.x], lumb[b.y * W + b.x], f.x), f.y);
    let le = log2(max(e, 1e-20));
    let base = mix(edge, wide, L.lx.z) + le;
    let pivot = log2(0.18 * select(1.0, L.ae2.x, L.ae2.w > 0.5));
    let o = pivot + (base - pivot) * select(L.lx.y, L.lx.x, base > pivot) + (l - base) * L.lx.w;
    return exp2(clamp(o - l, -8.0, 8.0));
}

// ------------------------------------------------------------------------------------------------ bloom

// Bloom (post.rs `BloomPlan`, `Pyramid`: the same arithmetic on the CPU): a sum of Gaussians of the picture, one a
// stage, as a weighted sum of the levels of an image pyramid (Burt & Adelson 1983, "The Laplacian Pyramid as a
// Compact Image Code": each level the one above under a small binomial kernel, at half the resolution) with the
// Gaussians wider than its coarsest level summed directly on that level's few texels. Level 0 is `lum_down`'s
// (a quarter of the output each way), `bloom_down1..5` make the rest, `bloom_wide_rows` and `bloom_wide` the coarsest
// level's part of the sum, `bloom_up4..0` add each level by its weight to the sum from below, bilinearly; `bloom_at`
// reads level 0. The fourth channel carries log2 luminance through the same passes with weights of its own: the wide
// blur local exposure blends its base with. 12 passes after `lum_down`, of 1/64 of the output's pixels and less. A stage
// narrower than level 0 can be (under about 2 output pixels: the first stages of a small output) is blended with a
// five-pixel kernel of the output's own pixels in `post`.
// (The offline chain takes each stage's Gaussian to its own shape, post.rs `gaussian`: next to a light hundreds of
// times brighter than its surroundings the pyramid's compact kernels end sooner than a Gaussian's tail.)
const BLOOM_TOP: u32 = 5u;

fn bloom_size(j: u32) -> vec2<u32> {
    var d = vec2<u32>(qw(), qh());
    for (var k = 0u; k < j; k++) { d = (d + 1u) / 2u; }
    return max(d, vec2<u32>(1u));
}

// Where level j starts in `bloom_a` (BLOOM_TOP + 1: `bloom_wide`'s sum; after it, `bloom_wide_rows`' copies).
fn bloom_base(j: u32) -> u32 {
    var d = max(vec2<u32>(qw(), qh()), vec2<u32>(1u));
    var o = 0u;
    for (var k = 0u; k < j; k++) {
        o += d.x * d.y;
        if (k < BLOOM_TOP) { d = max((d + 1u) / 2u, vec2<u32>(1u)); }
    }
    return o;
}

fn bloom_texel(base: u32, d: vec2<u32>, x: i32, y: i32) -> vec4<f32> {
    return bloom_a[base + u32(clamp(y, 0, i32(d.y) - 1)) * d.x + u32(clamp(x, 0, i32(d.x) - 1))];
}

fn bloom_bilinear(base: u32, d: vec2<u32>, p: vec2<f32>) -> vec4<f32> {
    let p0 = vec2<i32>(floor(p));
    let f = p - floor(p);
    return mix(mix(bloom_texel(base, d, p0.x, p0.y), bloom_texel(base, d, p0.x + 1, p0.y), f.x), mix(bloom_texel(base, d, p0.x, p0.y + 1), bloom_texel(base, d, p0.x + 1, p0.y + 1), f.x), f.y);
}

// Level j from level j - 1: the binomial [1 3 3 1] / 8 each way, centred between its texels.
fn bloom_down(gid: vec3<u32>, j: u32) {
    let d = bloom_size(j);
    if (L.misc.w < 0.5 || gid.x >= d.x || gid.y >= d.y) { return; }
    let sd = bloom_size(j - 1u);
    let so = bloom_base(j - 1u);
    var s = vec4<f32>(0.0);
    for (var dy = 0; dy < 4; dy++) {
        for (var dx = 0; dx < 4; dx++) {
            let k = select(0.375, 0.125, dx == 0 || dx == 3) * select(0.375, 0.125, dy == 0 || dy == 3);
            s += bloom_texel(so, sd, i32(gid.x) * 2 + dx - 1, i32(gid.y) * 2 + dy - 1) * k;
        }
    }
    bloom_a[bloom_base(j) + gid.y * d.x + gid.x] = s;
}

@compute @workgroup_size(8, 8, 1)
fn bloom_down1(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_down(gid, 1u); }
@compute @workgroup_size(8, 8, 1)
fn bloom_down2(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_down(gid, 2u); }
@compute @workgroup_size(8, 8, 1)
fn bloom_down3(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_down(gid, 3u); }
@compute @workgroup_size(8, 8, 1)
fn bloom_down4(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_down(gid, 4u); }
@compute @workgroup_size(8, 8, 1)
fn bloom_down5(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_down(gid, 5u); }

// The Gaussians wider than the pyramid, summed on the coarsest level's texels within L.bl2.z of each (the edge texels
// repeat outward), each way in turn: a Gaussian is the product of its two axes, so one pass blurs the rows once per
// Gaussian (its own copy of the level behind the pyramid in `bloom_a`: BLOOM_TOP + 2 + k; the last for the fourth
// channel's) and the next the columns, adding them by their weights (L.bw; L.lb2.zw for the fourth channel) to the
// level's own share: the coarsest level's part of the sum (BLOOM_TOP + 1). Each kernel is divided by its own sum.
const BLOOM_WIDE: u32 = 6u;

fn bloom_wide_pair(k: u32) -> vec2<f32> {
    if (k == BLOOM_WIDE) { return L.lb2.zw; }
    let pair = L.bw[k / 2u];
    if ((k & 1u) == 0u) { return pair.xy; }
    return pair.zw;
}

@compute @workgroup_size(8, 8, 1)
fn bloom_wide_rows(@builtin(global_invocation_id) gid: vec3<u32>) {
    let d = bloom_size(BLOOM_TOP);
    let r = i32(L.bl2.z);
    if (L.misc.w < 0.5 || r <= 0 || gid.x >= d.x || gid.y >= d.y) { return; }
    let o = bloom_base(BLOOM_TOP);
    let n = d.x * d.y;
    for (var k = 0u; k <= BLOOM_WIDE; k++) {
        let pair = bloom_wide_pair(k);
        if (pair.x <= 0.0) { continue; }
        var s = vec4<f32>(0.0);
        var ws = 0.0;
        for (var dx = -r; dx <= r; dx++) {
            let g = exp(-f32(dx * dx) * pair.y);
            s += bloom_texel(o, d, i32(gid.x) + dx, i32(gid.y)) * g;
            ws += g;
        }
        bloom_a[o + (2u + k) * n + gid.y * d.x + gid.x] = s / ws;
    }
}

@compute @workgroup_size(8, 8, 1)
fn bloom_wide(@builtin(global_invocation_id) gid: vec3<u32>) {
    let d = bloom_size(BLOOM_TOP);
    if (L.misc.w < 0.5 || gid.x >= d.x || gid.y >= d.y) { return; }
    let o = bloom_base(BLOOM_TOP);
    let n = d.x * d.y;
    let own = bloom_a[o + gid.y * d.x + gid.x];
    var sum = vec4<f32>(own.rgb * L.bl2.y, own.w * L.lb2.y);
    let r = i32(L.bl2.z);
    for (var k = 0u; k <= BLOOM_WIDE; k++) {
        let pair = bloom_wide_pair(k);
        if (r <= 0 || pair.x <= 0.0) { continue; }
        var s = vec4<f32>(0.0);
        var ws = 0.0;
        for (var dy = -r; dy <= r; dy++) {
            let g = exp(-f32(dy * dy) * pair.y);
            s += bloom_texel(o + (2u + k) * n, d, i32(gid.x), i32(gid.y) + dy) * g;
            ws += g;
        }
        s *= pair.x / ws;
        if (k == BLOOM_WIDE) { sum.w += s.w; } else { sum += vec4<f32>(s.rgb, 0.0); }
    }
    bloom_a[o + n + gid.y * d.x + gid.x] = sum;
}

// Level j becomes the sum from it down: itself by its weights, plus the level below's sum, bilinear.
fn bloom_up(gid: vec3<u32>, j: u32) {
    let d = bloom_size(j);
    if (L.misc.w < 0.5 || gid.x >= d.x || gid.y >= d.y) { return; }
    let o = bloom_base(j) + gid.y * d.x + gid.x;
    var src = j + 1u;
    if (src == BLOOM_TOP) { src = BLOOM_TOP + 1u; }
    let below = bloom_bilinear(bloom_base(src), bloom_size(j + 1u), (vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5) / 2.0 - 0.5);
    let own = bloom_a[o];
    var wc = L.bl2[j & 3u];
    var wb = L.lb2[j & 3u];
    if (j < 4u) {
        wc = L.bl[j];
        wb = L.lb[j];
    }
    bloom_a[o] = vec4<f32>(own.rgb * wc + below.rgb, own.w * wb + below.w);
}

@compute @workgroup_size(8, 8, 1)
fn bloom_up4(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_up(gid, 4u); }
@compute @workgroup_size(8, 8, 1)
fn bloom_up3(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_up(gid, 3u); }
@compute @workgroup_size(8, 8, 1)
fn bloom_up2(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_up(gid, 2u); }
@compute @workgroup_size(8, 8, 1)
fn bloom_up1(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_up(gid, 1u); }
@compute @workgroup_size(8, 8, 1)
fn bloom_up0(@builtin(global_invocation_id) gid: vec3<u32>) { bloom_up(gid, 0u); }

// The pyramid's sum at output pixel (x, y): rgb the bloom to add (unexposed), w the wide blur of log2 luminance.
fn bloom_at(x: f32, y: f32) -> vec4<f32> {
    return bloom_bilinear(0u, vec2<u32>(qw(), qh()), (vec2<f32>(x, y) + 0.5) / 4.0 - 0.5);
}

// ------------------------------------------------------------------------------------------------ depth of field

// The signed circle-of-confusion radius (output px) at view depth z (0 = sky: as far as can be), negative in front
// of the focus plane: a thin lens' (live/mod.rs `dof_params`: L.dof.x the radius of a point at infinity, L.dof.y the
// focus distance), r_inf (1 - s / z), held to the largest radius L.dof.z.
fn dof_coc(z: f32) -> f32 {
    if (L.dof.x <= 0.0) { return 0.0; }
    if (z <= 0.0) { return min(L.dof.x, L.dof.z); }
    return clamp(L.dof.x * (1.0 - L.dof.y / z), -L.dof.z, L.dof.z);
}

const DOF_TILE: u32 = 16u;
const DOF_SAMPLES: i32 = 48;

// Largest CoC per 16 x 16 tile (into lumq, free until `lum_down`): bounds each pixel's gather.
@compute @workgroup_size(8, 8, 1)
fn dof_tiles(@builtin(global_invocation_id) gid: vec3<u32>) {
    let tw = (L.size.x + DOF_TILE - 1u) / DOF_TILE;
    let th = (L.size.y + DOF_TILE - 1u) / DOF_TILE;
    if (gid.x >= tw || gid.y >= th || L.dof.x <= 0.0) { return; }
    var m = 0.0;
    for (var y = gid.y * DOF_TILE; y < min((gid.y + 1u) * DOF_TILE, L.size.y); y++) {
        for (var x = gid.x * DOF_TILE; x < min((gid.x + 1u) * DOF_TILE, L.size.x); x++) {
            m = max(m, abs(sb[y * L.size.x + x].w));
        }
    }
    lumq[gid.y * tw + gid.x] = m;
}

// Depth of field on the upscaled HDR image (sb -> fa, or fb when motion blur follows), before motion blur as in UE.
// Scatter as gather over the largest CoC around: each pixel spreads its colour over its own CoC disk. Samples in front
// of this pixel form a foreground layer over the rest, its coverage from their spread; samples behind count only as
// far as this pixel's own CoC reaches, so blurred background doesn't cover a sharp pixel.
@compute @workgroup_size(8, 8, 1)
fn dof(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = L.size.x;
    let h = L.size.y;
    if (gid.x >= w || gid.y >= h || L.dof.x <= 0.0) { return; }
    let i = gid.y * w + gid.x;
    let center = sb[i];
    let ci = abs(center.w);
    let tw = (w + DOF_TILE - 1u) / DOF_TILE;
    let th = (h + DOF_TILE - 1u) / DOF_TILE;
    let tx = i32(gid.x / DOF_TILE);
    let ty = i32(gid.y / DOF_TILE);
    var r = ci;
    for (var k = 0; k < 9; k++) {
        let x = tx + k % 3 - 1;
        let y = ty + k / 3 - 1;
        if (x < 0 || y < 0 || x >= i32(tw) || y >= i32(th)) { continue; }
        r = max(r, lumq[u32(y) * tw + u32(x)]);
    }
    var outv = center.rgb;
    if (r >= 0.5) {
        let pi = 3.14159265;
        let zi = view_depth(i);
        let area = pi * r * r / f32(DOF_SAMPLES); // pixels each sample stands for
        let rot = 6.2831853 * fract(52.9829189 * fract(0.06711056 * f32(gid.x) + 0.00583715 * f32(gid.y)));
        var bw = 1.0 / (pi * max(ci * ci, 0.25));
        var bg = center.rgb * bw;
        var fg = vec3<f32>(0.0);
        var fw = 0.0;
        let pc = vec2<f32>(f32(gid.x), f32(gid.y));
        for (var k = 0; k < DOF_SAMPLES; k++) {
            let a = f32(k) * 2.39996323 + rot; // Vogel disk
            let q = vec2<i32>(round(pc + r * sqrt((f32(k) + 0.5) / f32(DOF_SAMPLES)) * vec2<f32>(cos(a), sin(a))));
            if (q.x < 0 || q.y < 0 || q.x >= i32(w) || q.y >= i32(h)) { continue; }
            let j = u32(q.y) * w + u32(q.x);
            let sj = sb[j];
            let cj = abs(sj.w);
            let d = length(vec2<f32>(q) - pc);
            let front = clamp((zi - view_depth(j)) / (0.02 * zi + 0.05), 0.0, 1.0);
            let wf = front * clamp(cj - d + 0.5, 0.0, 1.0) * area / (pi * max(cj * cj, 0.25));
            let rb = min(cj, ci);
            let wb = (1.0 - front) * clamp(rb - d + 0.5, 0.0, 1.0) * area / (pi * max(rb * rb, 0.25));
            fg += sj.rgb * wf;
            fw += wf;
            bg += sj.rgb * wb;
            bw += wb;
        }
        outv = bg / bw;
        if (fw > 1e-6) { outv = mix(outv, fg / fw, clamp(fw, 0.0, 1.0)); }
        if (non_finite(outv)) { outv = center.rgb; }
    }
    if (L.misc2.z > 0.0) { fb[i] = vec4<f32>(outv, 0.0); } else { fa[i] = vec4<f32>(outv, 0.0); }
}

// ------------------------------------------------------------------------------------------------ motion blur

// The image motion blur reads: depth of field's output, or the composed image.
fn mb_src(q: u32) -> vec3<f32> {
    if (L.dof.x > 0.0) { return fb[q].rgb; }
    return sb[q].rgb;
}

// Output pixel q's motion and depth: those of the traced sample under it (`compose`).
fn motion_under(q: u32) -> vec4<f32> {
    return sample_vel[sample_under(q % L.size.x, q / L.size.x)];
}

fn velocity(q: u32) -> vec2<f32> {
    return motion_under(q).xy * L.misc2.z;
}

fn view_depth(q: u32) -> f32 {
    let z = motion_under(q).z;
    return select(z, 1.0e6, z <= 0.0);
}

const MB_SAMPLES: i32 = 12;

// UE-style motion blur on the HDR image before bloom (MotionBlurAmount / Max / TargetFPS: misc2.z scales this frame's
// velocity to the blur length, post.w caps it). A reconstruction filter after McGuire et al. 2012 without tiles:
// samples along the pixel's own blur; a sample counts where it is in front and its own blur reaches this pixel, or
// behind and this pixel's blur reaches it, so moving objects smear over a static background but a static foreground
// stays sharp. sb (`upscale` writes there while it runs: misc2.z > 0, set only when the view or an object moved), or
// fb after depth of field -> fa.
@compute @workgroup_size(8, 8, 1)
fn mblur(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = L.size.x;
    let h = L.size.y;
    if (gid.x >= w || gid.y >= h || L.misc2.z <= 0.0) { return; }
    let i = gid.y * w + gid.x;
    var vc = velocity(i);
    let len_c = length(vc);
    let c = mb_src(i);
    if (len_c < 0.5) {
        fa[i] = vec4<f32>(c, 0.0);
        return;
    }
    if (len_c > L.post.w) { vc *= L.post.w / len_c; }
    let lc = min(len_c, L.post.w);
    let zc = view_depth(i);
    let jit = f32(((gid.x * 73856093u) ^ (gid.y * 19349663u) ^ (L.size.z * 83492791u)) & 1023u) / 1024.0 - 0.5;
    var sum = c / lc;
    var wsum = 1.0 / lc;
    for (var k = 0; k < MB_SAMPLES; k++) {
        let t = (f32(k) + 0.5 + jit) / f32(MB_SAMPLES) - 0.5;
        let q = vec2<i32>(round(vec2<f32>(f32(gid.x), f32(gid.y)) + vc * t));
        if (q.x < 0 || q.y < 0 || q.x >= i32(w) || q.y >= i32(h)) { continue; }
        let j = u32(q.y) * w + u32(q.x);
        let lj = min(length(velocity(j)), L.post.w);
        let zj = view_depth(j);
        let d = abs(t) * lc;
        let front = clamp(1.0 - (zj - zc) / (0.02 * zc + 0.05), 0.0, 1.0); // j at or in front of this pixel
        let back = clamp(1.0 - (zc - zj) / (0.02 * zc + 0.05), 0.0, 1.0);  // j at or behind it
        let cone_j = clamp(1.0 - d / max(lj, 1e-3), 0.0, 1.0) / max(lj, 1.0);
        let cone_c = clamp(1.0 - d / lc, 0.0, 1.0) / lc;
        let both = (1.0 - smoothstep(0.95 * lj, 1.05 * lj, d)) * (1.0 - smoothstep(0.95 * lc, 1.05 * lc, d)) / max(max(lj, lc), 1.0);
        let wt = front * cone_j + back * cone_c + 2.0 * both;
        sum += mb_src(j) * wt;
        wsum += wt;
    }
    var outv = sum / wsum;
    if (non_finite(outv)) { outv = c; }
    fa[i] = vec4<f32>(outv, 0.0);
}

// ------------------------------------------------------------------------------------------------ view modes

// Unreal-style view modes (`L.mode.x`), passes of their own before `post` that run only in them (live/layout.rs
// `PASSES`), so that `post` binds only what the picture needs. `view_raw`: base colour (1), world normal (2) and the
// diffuse history's length (5) of the traced sample under each output pixel, as they are, into the output (`post`
// leaves it).
@compute @workgroup_size(8, 8, 1)
fn view_raw(@builtin(global_invocation_id) gid: vec3<u32>) {
    let mode = L.mode.x;
    if (gid.x >= L.size.x || gid.y >= L.size.y || (mode != 1u && mode != 2u && mode != 5u)) { return; }
    let tq = sample_under(gid.x, gid.y);
    var d = vec3<f32>(0.0);
    if (mode == 1u) {
        let a = clamp(sample_px[tq].albedo.rgb, vec3<f32>(0.0), vec3<f32>(1.0));
        d = select(pow((a + 0.055) / 1.055, vec3<f32>(1.0 / 2.4)) * 1.055 - 0.055, a * 12.92, a <= vec3<f32>(0.0031308));
    } else if (mode == 2u) {
        let g = gb_unpack(gbuffer[this_half(tq)]);
        d = select(g.n * 0.5 + 0.5, vec3<f32>(0.0), g.depth == 0.0);
    } else if (mode == 5u) {
        let t = clamp(log2(max(diffuse_hist[this_half(tq)].w, 1.0)) / 12.0, 0.0, 1.0); // 1 .. 4096 frames (diffuse)
        d = clamp(vec3<f32>(1.5 - abs(4.0 * t - 3.0), 1.5 - abs(4.0 * t - 2.0), 1.5 - abs(4.0 * t - 1.0)), vec3<f32>(0.0), vec3<f32>(1.0));
    } else {
        return;
    }
    let q = vec3<u32>(clamp(d, vec3<f32>(0.0), vec3<f32>(1.0)) * 255.0 + 0.5);
    out_px[gid.y * L.size.x + gid.x] = q.z | (q.y << 8u) | (q.x << 16u) | (255u << 24u);
}

// `view_hdr`: in place of the image `post` exposes and tonemaps (`fa`), the traced sample under the pixel: its
// accumulations without the spatial filters (3), and the denoised signals apart: diffuse (6: the composed colour less
// the rest), specular (7), deterministic direct light (8). (6 does not hold with depth of field and motion blur both
// on: the composed colour's buffer is theirs then.)
@compute @workgroup_size(8, 8, 1)
fn view_hdr(@builtin(global_invocation_id) gid: vec3<u32>) {
    let mode = L.mode.x;
    if (gid.x >= L.size.x || gid.y >= L.size.y || (mode != 3u && mode != 6u && mode != 7u && mode != 8u)) { return; }
    let i = gid.y * L.size.x + gid.x;
    let tq = sample_under(gid.x, gid.y);
    var src = fa[i].rgb;
    if (mode == 3u) { src = (diffuse_hist[this_half(tq)].rgb * max(sample_px[tq].albedo.rgb, vec3<f32>(0.02)) + spec_hist[this_half(tq)].rgb) * medium_tr(tq) + sample_emission(tq) + direct_in[tq].rgb; }
    if (mode == 6u) { src = max(fb[tq].rgb - spec_load(1u, tq).rgb * medium_tr(tq) - sample_emission(tq) - direct_in[tq].rgb, vec3<f32>(0.0)); }
    if (mode == 8u) { src = direct_in[tq].rgb; }
    if (mode == 7u) { src = spec_load(1u, tq).rgb * medium_tr(tq); }
    fa[i] = vec4<f32>(src, fa[i].w);
}

// `view_sample`: the same with the raw sample under the pixel (4).
@compute @workgroup_size(8, 8, 1)
fn view_sample(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= L.size.x || gid.y >= L.size.y || L.mode.x != 4u) { return; }
    let i = gid.y * L.size.x + gid.x;
    fa[i] = vec4<f32>(sample_color(sample_under(gid.x, gid.y)), fa[i].w);
}

// ------------------------------------------------------------------------------------------------ post

// The colour table's axis (post.rs `lut_coord`): log2 of the exposed linear value over LUT_LOG_MIN .. LUT_LOG_MAX.
const LUT_LOG_MIN: f32 = -10.5;
const LUT_LOG_MAX: f32 = 6.5;
// post.rs `VIGNETTE_FIELD`, `FRINGE`, `GRAIN`, `FLARE_GAIN`, `GHOST_TINTS`.
const VIGNETTE_FIELD: f32 = 1.425;
const FRINGE: f32 = 0.002;
const GRAIN: f32 = 0.085;
const FLARE_GAIN: f32 = 1.0;
const FRAC_1_SQRT_2: f32 = 0.70710678;

fn ghost_tint(k: u32) -> vec3<f32> {
    switch k {
        case 0u { return vec3<f32>(1.05, 0.96, 0.86); }
        case 1u { return vec3<f32>(0.86, 0.98, 1.06); }
        case 2u { return vec3<f32>(0.98, 0.88, 1.06); }
        default { return vec3<f32>(0.90, 1.02, 0.94); }
    }
}

// Soft bloom sum (pyramid level 2, 1/16 res) at normalized UV (0..1): wide optical blur without sharp pinpoints,
// used by `lens_flare_at` so ghosts are smooth overlapping halos.
fn bloom_soft_at(uv: vec2<f32>) -> vec3<f32> {
    let d = bloom_size(2u);
    let p = clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * vec2<f32>(f32(d.x), f32(d.y)) - 0.5;
    return bloom_bilinear(bloom_base(2u), d, p).rgb;
}

// Camera lens flare (post.rs `lens_flare_at`): four symmetric chromatic ghosts projected through the screen centre
// plus an aspect-corrected circular halo, sampled from the soft bloom pyramid (`bloom_a` level 2, unexposed) and
// soft-thresholded in exposed radiance.
fn lens_flare_at(uv: vec2<f32>, size: vec2<f32>, e: f32) -> vec3<f32> {
    let f = vec2<f32>(1.0) - uv;
    let gv = (vec2<f32>(0.5) - f) * L.lens.z;
    let glen = length(gv);
    let dir = select(vec2<f32>(0.0), gv / glen, glen > 1e-6);
    let shift = max(L.lens2.x, 0.0);
    let thresh = max(L.lens.y, 0.0);
    let aspect = size.x / max(size.y, 1.0);
    var acc = vec3<f32>(0.0);
    for (var k = 0u; k < 4u; k++) {
        let su = f + gv * f32(k + 1u);
        if (su.x >= 0.0 && su.x <= 1.0 && su.y >= 0.0 && su.y <= 1.0) {
            let d = length(vec2<f32>(0.5) - su) / FRAC_1_SQRT_2;
            let w0 = max(1.0 - d, 0.0);
            let w = w0 * w0 * w0 * w0;
            if (w > 0.0) {
                var col: vec3<f32>;
                if (shift > 0.0) {
                    col = vec3<f32>(bloom_soft_at(su + dir * shift).r, bloom_soft_at(su).g, bloom_soft_at(su - dir * shift).b);
                } else {
                    col = bloom_soft_at(su);
                }
                acc += max(col * e - vec3<f32>(thresh), vec3<f32>(0.0)) * ghost_tint(k) * w;
            }
        }
    }
    if (L.lens.w > 0.0) {
        let a = vec2<f32>((0.5 - f.x) * aspect, 0.5 - f.y);
        let al = length(a);
        if (al > 1e-5) {
            let hu = f + vec2<f32>(a.x / al / aspect, a.y / al) * L.lens.w;
            if (hu.x >= 0.0 && hu.x <= 1.0 && hu.y >= 0.0 && hu.y <= 1.0) {
                let d = length(vec2<f32>(0.5) - hu) / FRAC_1_SQRT_2;
                let w0 = max(1.0 - d, 0.0);
                let w = w0 * w0 * w0 * w0 * w0;
                if (w > 0.0) {
                    var col: vec3<f32>;
                    if (shift > 0.0) {
                        col = vec3<f32>(bloom_soft_at(hu + dir * shift).r, bloom_soft_at(hu).g, bloom_soft_at(hu - dir * shift).b);
                    } else {
                        col = bloom_soft_at(hu);
                    }
                    acc += max(col * e - vec3<f32>(thresh), vec3<f32>(0.0)) * (w * 0.65);
                }
            }
        }
    }
    return acc * (L.lens.x * FLARE_GAIN);
}

// A 32-bit integer hash (Chris Wellons' "lowbias32", public domain: https://nullprogram.com/blog/2018/07/31/).
fn hash32(v: u32) -> u32 {
    var x = v;
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return x;
}

// The image (`fa`) at p (pixels, centres at integers), bilinear.
fn image_bilinear(p: vec2<f32>) -> vec3<f32> {
    let hi = vec2<i32>(i32(L.size.x) - 1, i32(L.size.y) - 1);
    let p0 = vec2<i32>(floor(p));
    let f = p - floor(p);
    let a = clamp(p0, vec2<i32>(0), hi);
    let b = clamp(p0 + 1, vec2<i32>(0), hi);
    let W = i32(L.size.x);
    return mix(mix(fa[a.y * W + a.x].rgb, fa[a.y * W + b.x].rgb, f.x), mix(fa[b.y * W + a.x].rgb, fa[b.y * W + b.x].rgb, f.x), f.y);
}

// The final pass: post.rs `finish`, step for step. Chromatic aberration (red and blue read from where the lens puts
// them: magnified / reduced about the centre), exposure, local exposure, bloom added, the cos^4 vignette, colour
// grading and the tone curve (the `lut` texture, live/targets.rs `tonemap_lut`: sRGB-encoded display values by the
// log2 of the exposed linear colour, trilinear), film grain, 8-bit output (BGRA in memory) into `out_px`.
@compute @workgroup_size(8, 8, 1)
fn post(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = L.size.x;
    let h = L.size.y;
    if (gid.x >= w || gid.y >= h) { return; }
    let i = gid.y * w + gid.x;
    let mode = L.mode.x;
    // (The view modes that show a buffer as it is are `view_raw`'s picture.)
    if (mode == 1u || mode == 2u || mode == 5u) { return; }
    let e = exposure_scale();
    let centre = vec2<f32>(f32(w), f32(h)) * 0.5;
    let at = vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5 - centre;
    var c = fa[i].rgb;
    if (L.post.x > 0.0) {
        let k = L.post.x * FRINGE;
        c = vec3<f32>(image_bilinear(centre + at * (1.0 - k) - 0.5).r, c.g, image_bilinear(centre + at * (1.0 + k) - 0.5).b);
    }
    c = finite_or_zero(max(c, vec3<f32>(0.0))) * e;
    if (L.misc.w > 0.5) {
        let glow = bloom_at(f32(gid.x), f32(gid.y));
        let floor_l = log2(0.18 / 4096.0);
        c *= local_exposure(max(log2(max(lum(c), 1e-30)), floor_l), f32(gid.x), f32(gid.y), e, glow.w);
        let g = glow.rgb * e;
        c += g;
        if (L.lens2.y > 0.0) {
            let uv = (vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5) / vec2<f32>(f32(w), f32(h));
            let duv = (uv - 0.5) * max(L.lens2.z, 0.05) + 0.5;
            let dirt = textureSampleLevel(dirt_tex, dirt_samp, duv, 0.0).r;
            c += g * (dirt * L.lens2.y) * L.lens3.rgb;
        }
        if (L.lens.x > 0.0) {
            let sz = vec2<f32>(f32(w), f32(h));
            let uv = (vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5) / sz;
            c += lens_flare_at(uv, sz, e);
        }
    }
    if (L.bl2.w > 0.0) {
        // The bloom stages narrower than the pyramid's first level (post.rs `BloomPlan::fine`; at output sizes where
        // there are any): the pixel and its four neighbours, a fifth each (a kernel of variance 0.4 each way).
        var s = vec3<f32>(0.0);
        for (var k = 0; k < 5; k++) {
            let x = u32(clamp(i32(gid.x) + select(0, k * 2 - 1, k < 2), 0, i32(w) - 1));
            let y = u32(clamp(i32(gid.y) + select(0, k * 2 - 5, k > 1 && k < 4), 0, i32(h) - 1));
            let t = finite_or_zero(max(fa[y * w + x].rgb, vec3<f32>(0.0)));
            s += t * bloom_share(lum(t) * e);
        }
        c += s * (0.2 * L.bl2.w * e);
    }
    let t = VIGNETTE_FIELD * L.misc.z * length(at) / length(centre);
    c /= (1.0 + t * t) * (1.0 + t * t);
    let n = f32(textureDimensions(lut).x);
    let u = clamp((log2(max(c, vec3<f32>(1e-9))) - LUT_LOG_MIN) / (LUT_LOG_MAX - LUT_LOG_MIN), vec3<f32>(0.0), vec3<f32>(1.0));
    var d = textureSampleLevel(lut, lut_samp, (u * (n - 1.0) + 0.5) / n, 0.0).rgb;
    if (L.post.y > 0.0) {
        // Film grain (post.rs `grain`): zero-mean, triangular, the same on the three channels, most in the mid-tones.
        let r = hash32(gid.x ^ hash32(gid.y ^ hash32(L.size.z)));
        let v = lum(d);
        d += min(L.post.y, 1.0) * GRAIN * (f32(r & 0xffffu) / 65536.0 + f32(r >> 16u) / 65536.0 - 1.0) * 4.0 * v * (1.0 - v);
    }
    let q = vec3<u32>(clamp(d, vec3<f32>(0.0), vec3<f32>(1.0)) * 255.0 + 0.5);
    out_px[i] = q.z | (q.y << 8u) | (q.x << 16u) | (255u << 24u); // BGRA in memory
}
