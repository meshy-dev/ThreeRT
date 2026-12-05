// Custom post-processing pass (live/post_fx.rs `PostFxGpu`): runs user-authored WGSL `PostFunction`s on the
// scene-linear HDR image (`fa` / `fb` ping-pong) after motion blur and bloom, before the built-in `post` pass
// (exposure, bloom composite, lens optics, vignette, tone curve, sRGB).
//
// A post function is a WGSL body (`PostFunction` in @threert/scene), parameters `$Name` in `p`:
//     fn post_<name>(c_in: vec3<f32>, i: PostIn, p: array<vec4<f32>, 8>) -> vec3<f32> { var c = c_in; <code> return c; }
// It may read the current HDR frame (`color(uv)`), the bloom pyramid (`bloom(uv)`), screen-space velocity
// (`velocity(uv)`), and view depth (`depth(uv)`), and returns the modified scene-linear HDR colour (nits).
// Scenes without post functions never compile or dispatch this pass.

struct PostIn {
    px: vec2<u32>,   // output pixel coordinates
    size: vec2<u32>, // output dimensions (width, height)
    uv: vec2<f32>,   // normalized screen coordinates (0..1, pixel centres)
    aspect: f32,     // width / height
    time: f32,       // scene time, s
    dt: f32,         // frame time, s
    frame: u32,      // frame counter
    exposure: f32,   // current exposure scale (nits -> exposed linear)
    rain: f32,       // scene.rain (0..1)
    wetness: f32,    // scene.wetness (0..1)
};

struct PostFxParams {
    size: vec4<u32>,  // output w, h, frame, fn_index
    isz: vec4<u32>,   // traced iw, ih, auto_exposure (0/1), bloom_on (0/1)
    env: vec4<f32>,   // scene time (s), frame dt (s), rain (0..1), wetness (0..1)
    cam: vec4<f32>,   // manual exposure scale, aspect (w / h), -, -
    p: array<vec4<f32>, 8>,
};

@group(0) @binding(0) var<uniform> PF: PostFxParams;
@group(0) @binding(1) var<storage, read> src_img: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> dst_img: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> bloom_a: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> sample_vel: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> ae_state: array<vec4<f32>, 2>;

fn pcg(v: u32) -> u32 {
    let s = v * 747796405u + 2891336453u;
    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

fn unit(h: u32) -> f32 { return f32(h >> 8u) * (1.0 / 16777216.0); }

// Bilinear sample of the scene-linear HDR frame (`src_img`) at normalized UV (0..1).
fn color(uv: vec2<f32>) -> vec3<f32> {
    let w = i32(PF.size.x);
    let h = i32(PF.size.y);
    let hi = vec2<i32>(w - 1, h - 1);
    let p = clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * vec2<f32>(f32(w), f32(h)) - 0.5;
    let p0 = vec2<i32>(floor(p));
    let f = p - floor(p);
    let a = clamp(p0, vec2<i32>(0), hi);
    let b = clamp(p0 + 1, vec2<i32>(0), hi);
    return mix(
        mix(src_img[a.y * w + a.x].rgb, src_img[a.y * w + b.x].rgb, f.x),
        mix(src_img[b.y * w + a.x].rgb, src_img[b.y * w + b.x].rgb, f.x),
        f.y,
    );
}

// Bilinear sample of the bloom pyramid level 0 (`bloom_a`, unexposed radiance) at normalized UV (0..1).
fn bloom(uv: vec2<f32>) -> vec3<f32> {
    if (PF.isz.w == 0u) { return vec3<f32>(0.0); }
    let qw = i32((PF.size.x + 3u) / 4u);
    let qh = i32((PF.size.y + 3u) / 4u);
    let hi = vec2<i32>(qw - 1, qh - 1);
    let p = clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * vec2<f32>(f32(qw), f32(qh)) - 0.5;
    let p0 = vec2<i32>(floor(p));
    let f = p - floor(p);
    let a = clamp(p0, vec2<i32>(0), hi);
    let b = clamp(p0 + 1, vec2<i32>(0), hi);
    return mix(
        mix(bloom_a[a.y * qw + a.x].rgb, bloom_a[a.y * qw + b.x].rgb, f.x),
        mix(bloom_a[b.y * qw + a.x].rgb, bloom_a[b.y * qw + b.x].rgb, f.x),
        f.y,
    );
}

// Screen-space motion vector (output pixels per frame) at normalized UV (0..1).
fn velocity(uv: vec2<f32>) -> vec2<f32> {
    let iw = PF.isz.x;
    let ih = PF.isz.y;
    let c = clamp(uv, vec2<f32>(0.0), vec2<f32>(0.999999));
    let x = u32(c.x * f32(iw));
    let y = u32(c.y * f32(ih));
    return sample_vel[y * iw + x].xy;
}

// View-space depth in metres (0 = sky) at normalized UV (0..1).
fn depth(uv: vec2<f32>) -> f32 {
    let iw = PF.isz.x;
    let ih = PF.isz.y;
    let c = clamp(uv, vec2<f32>(0.0), vec2<f32>(0.999999));
    let x = u32(c.x * f32(iw));
    let y = u32(c.y * f32(ih));
    return sample_vel[y * iw + x].z;
}

// @post-functions-begin
fn post_function(f: u32, c: vec3<f32>, i: PostIn, p: array<vec4<f32>, 8>) -> vec3<f32> { return c; }
// @post-functions-end

@compute @workgroup_size(8, 8, 1)
fn post_fx(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = PF.size.x;
    let h = PF.size.y;
    if (gid.x >= w || gid.y >= h) { return; }
    let idx = gid.y * w + gid.x;
    let raw = src_img[idx];
    let exposure = select(PF.cam.x, ae_state[0].x, PF.isz.z != 0u && ae_state[0].w > 0.5);
    let sz = vec2<f32>(f32(w), f32(h));
    let uv = (vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5) / sz;
    let i = PostIn(gid.xy, PF.size.xy, uv, PF.cam.y, PF.env.x, PF.env.y, PF.size.z, exposure, PF.env.z, PF.env.w);
    let out_rgb = post_function(PF.size.w, raw.rgb, i, PF.p);
    dst_img[idx] = vec4<f32>(out_rgb, raw.w);
}
