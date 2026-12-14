// Particle pass (gpu.rs `ParticleGpu`): every frame, before the trace, each particle system's particle function places
// its particles. A particle is a quad of its system's mesh (scene.rs `ParticleSystem`: four vertices) and its own
// object (pivot, bounds, per-particle data for material functions). The pass writes the vertices (positions and
// shading attributes; the systems' BLASes are built from them after it), last frame's positions as `prev_verts`
// (motion vectors; from its own copy `last`) and the objects.
//
// A particle function is a WGSL body (`ParticleFunction` in @threert/scene) run per particle:
//     fn pf_<name>(i: PIn, p: array<vec4<f32>, 8>) -> POut { var o = POut(...); <code> return o; }
// with its parameters in `p` ($Name in the DSL). It is a function of time, the camera, the particle's fixed random
// numbers and the data its node was given for it (`pdata`): no state, so every client places the same particles.

struct PIn {
    index: u32,       // particle index, 0 .. count
    count: u32,
    time: f32,        // scene time, s
    dt: f32,          // frame time, s
    cam: vec3<f32>,   // camera position, m
    fwd: vec3<f32>,   // camera forward
    rain: f32,        // scene.rain (0..1)
    wetness: f32,
    rand: vec4<f32>,  // four uniform random numbers, fixed per particle
    pivot: vec3<f32>, // the node's world position
    custom: vec4<f32>, // the node's per-instance data (`customData`; e.g. a burst's start time, set live by the game)
    up: vec3<f32>,    // camera up: with `fwd` the plane of the view (its right is cross(fwd, up))
    pixel: f32,       // what a pixel of the output spans one metre in front of the camera, m
    matrix: mat4x4<f32>, // the node's world matrix (`pivot` is its translation)
    data: u32,        // where this particle's rows of the node's data begin (read with `pdata`)
    rows: u32,        // rows a particle has (0: the node has no data)
};

struct POut {
    center: vec3<f32>,
    // Half extents of the quad: uv.x grows along `u`, image up (uv.y = 0) is at +`v`.
    u: vec3<f32>,
    v: vec3<f32>,
    visible: bool,
    custom: vec4<f32>, // per-particle data: the material function's `i.custom`
};

struct PP {
    cam: vec4<f32>,   // position, scene time
    fwd: vec4<f32>,   // forward, frame time
    // rain, wetness, first run (1: no last frame, motion vectors 0), a pixel of the translucency pass at one metre
    // from the camera, m (translucent.wgsl: of its grid, the traced pixels'; 0 offline, which has many rays a pixel)
    env: vec4<f32>,
    up: vec4<f32>,    // up, what an output pixel spans one metre in front of the camera
};

// (`TriAttr`: records.wgsl.)

// a: (its mesh's first vertex (four a particle), count, first object, function); b: (seed, where its vertices'
// previous positions begin (the instance's, `scene::Instance::prev`), its first row of `particle_data`, rows a
// particle); c.x: 1 the translucency pass draws it; c.w: 1 collapse every particle (the system was just hidden), 2 its
// first run since it was shown (no last frame: motion vectors 0) (gpu.rs `set_particles_hidden`); p: parameters; d:
// the node's customData; m: the node's world matrix.
struct System { a: vec4<u32>, b: vec4<u32>, c: vec4<f32>, p: array<vec4<f32>, 8>, d: vec4<f32>, m: mat4x4<f32> };

@group(0) @binding(0) var<uniform> PPS: PP;
@group(0) @binding(1) var<storage, read> systems: array<System>;
// The scene's vertices (pathtrace.wgsl `vertices`: three rows each) and those that move as they were the previous
// frame (their positions are read).
@group(0) @binding(2) var<storage, read_write> vertices: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> prev_verts: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> objects: array<vec4<f32>>;
// This pass's last positions of the particles' vertices (the previous positions' indexing).
@group(0) @binding(7) var<storage, read_write> last: array<vec4<f32>>;
// The data the nodes were given for their particles (`World::set_particle_data`): each system's rows, a particle after
// another (`System::b`). The words' section of it (heap.rs `Stream::ParticleData`) as a buffer of its own: what the
// kernel reads at a hit on a particle (`particle_row`).
@group(0) @binding(8) var<storage, read> particle_data: array<vec4<f32>>;

// vec4s an object in `objects` (scene.rs `object_stride`: 4 in a scene with instance colours, 7 where its material
// functions ask for an object's matrix), the pipeline's constant.
override OBJECT_STRIDE: u32 = 3u;

fn pcg(v: u32) -> u32 {
    let s = v * 747796405u + 2891336453u;
    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

fn unit(h: u32) -> f32 { return f32(h >> 8u) * (1.0 / 16777216.0); }

// Row `row` of the data the node was given for particle `i` (zero past the rows a particle has).
fn pdata(i: PIn, row: u32) -> vec4<f32> {
    if (row >= i.rows) { return vec4<f32>(0.0); }
    return particle_data[i.data + row];
}

// @particle-functions-begin
fn particle_function(f: u32, i: PIn, p: array<vec4<f32>, 8>) -> POut { return POut(i.pivot, vec3<f32>(0.0), vec3<f32>(0.0), false, vec4<f32>(0.0)); }
// @particle-functions-end

// A particle of the translucency pass that is thinner than a pixel of it, or shorter: the pass has one ray a pixel,
// through its middle, which finds the particle or misses it, so a streak of rain far off is a row of dots that come
// and go as it falls. A particle under two pixels wide is drawn as a pixel shows it under a tent two pixels wide
// instead: its quad two pixels wide, and the pass makes it as much fainter, most along its middle (translucent.wgsl
// `drawn_share`). What it covers of the picture stays what it was, and where its line is between two pixels both
// show their part of it.
// `kept`: the particle's share of the drawn quad, along u and along v (1: drawn as it is).
struct Drawn { u: vec3<f32>, v: vec3<f32>, kept: vec2<f32> };

fn pixel_wide(center: vec3<f32>, u: vec3<f32>, v: vec3<f32>) -> Drawn {
    let to = center - PPS.cam.xyz;
    let depth = dot(to, PPS.fwd.xyz);
    // A pixel at its depth, m: the least half width drawn.
    let px = PPS.env.w * depth;
    if (px <= 0.0) { return Drawn(u, v, vec2<f32>(1.0)); }
    // Its axes as the camera sees them: along the view's rays onto the plane at its depth, where every pixel is as
    // wide. The longer of the two and the other.
    let ua = u - to * (dot(u, PPS.fwd.xyz) / depth);
    let va = v - to * (dot(v, PPS.fwd.xyz) / depth);
    let u_longer = dot(ua, ua) >= dot(va, va);
    let la = select(va, ua, u_longer);
    let sa = select(ua, va, u_longer);
    let along = length(la);
    // (A collapsed quad stays collapsed.)
    if (along < 1e-9) { return Drawn(u, v, vec2<f32>(1.0)); }
    // Its half length along the longer axis and its half width across it, in that plane.
    let n = normalize(cross(PPS.fwd.xyz, la));
    let across = dot(sa, n);
    let drawn_along = max(along, px);
    let drawn_across = max(abs(across), px);
    // What is missing is added in that plane: the quad stays where it is in depth.
    let l = select(v, u, u_longer) + la * ((drawn_along - along) / along);
    let s = select(u, v, u_longer) + n * (select(-1.0, 1.0, across >= 0.0) * (drawn_across - abs(across)));
    let kl = along / drawn_along;
    let ks = abs(across) / drawn_across;
    return Drawn(select(s, l, u_longer), select(l, s, u_longer), select(vec2<f32>(ks, kl), vec2<f32>(kl, ks), u_longer));
}

// One vertex of a system's mesh (`v`; `j`: where its previous position is kept): its position, the last frame's as
// the previous position, its normal and tangent.
fn put_vertex(v: u32, j: u32, p: vec3<f32>, n: vec3<f32>, tg: vec3<f32>, first: bool) {
    let i = v * 3u;
    // (The w's hold the uv, left as built.)
    vertices[i] = vec4<f32>(p, vertices[i].w);
    vertices[i + 1u] = vec4<f32>(n, vertices[i + 1u].w);
    vertices[i + 2u] = vec4<f32>(tg, 1.0);
    let now = vec4<f32>(p, 0.0);
    prev_verts[j * 3u] = select(last[j], now, first);
    last[j] = now;
}

@compute @workgroup_size(64, 1, 1)
fn particles(@builtin(global_invocation_id) gid: vec3<u32>) {
    let s = systems[gid.y];
    let k = gid.x;
    if (k >= s.a.y) { return; }
    var i: PIn;
    i.index = k;
    i.count = s.a.y;
    i.time = PPS.cam.w;
    i.dt = PPS.fwd.w;
    i.cam = PPS.cam.xyz;
    i.fwd = PPS.fwd.xyz;
    i.rain = PPS.env.x;
    i.wetness = PPS.env.y;
    let h = pcg((s.b.x * 2654435761u) ^ pcg(k));
    i.rand = vec4<f32>(unit(pcg(h)), unit(pcg(h + 1u)), unit(pcg(h + 2u)), unit(pcg(h + 3u)));
    i.pivot = s.m[3].xyz;
    i.custom = s.d;
    i.up = PPS.up.xyz;
    i.pixel = PPS.up.w;
    i.matrix = s.m;
    // (A system whose rows are not all in the buffer has none.)
    i.data = s.b.z + k * s.b.w;
    i.rows = select(0u, s.b.w, s.b.z + s.a.y * s.b.w <= arrayLength(&particle_data));
    var o = particle_function(s.a.w, i, s.p);
    if (!o.visible || (s.c.w > 0.5 && s.c.w < 1.5)) {
        o.u = vec3<f32>(0.0);
        o.v = vec3<f32>(0.0);
    }
    let layered = s.c.x > 0.5;
    var kept = vec2<f32>(1.0);
    if (layered) {
        let q = pixel_wide(o.center, o.u, o.v);
        o.u = q.u;
        o.v = q.v;
        kept = q.kept;
    }
    // The quad's corners, uv (0, 1) (1, 1) (1, 0) (0, 0) as the scene build gave them.
    let c00 = o.center - o.u - o.v;
    let c10 = o.center + o.u - o.v;
    let c11 = o.center + o.u + o.v;
    let c01 = o.center - o.u + o.v;
    // Normal u x v, tangent (dP/du) along u, bitangent (image up) along v.
    let uxv = cross(o.u, o.v);
    let area = length(uxv);
    let n = select(vec3<f32>(0.0, 0.0, 1.0), uxv / area, area > 1e-12);
    let tg = select(vec3<f32>(1.0, 0.0, 0.0), normalize(o.u), dot(o.u, o.u) > 1e-24);
    let first = PPS.env.z > 0.5 || s.c.w > 1.5;
    // Its mesh's quad: the corners in the order the build indexed them.
    let t = s.a.x + 4u * k;
    let j = s.b.y + 4u * k;
    put_vertex(t, j, c00, n, tg, first);
    put_vertex(t + 1u, j + 1u, c10, n, tg, first);
    put_vertex(t + 2u, j + 2u, c11, n, tg, first);
    put_vertex(t + 3u, j + 3u, c01, n, tg, first);
    let oi = (s.a.z + k) * OBJECT_STRIDE;
    objects[oi] = vec4<f32>(o.center, objects[oi].w);
    // (The translucency pass's: the particle's shares of the drawn quad, 12 bits each, along u the upper; where an
    // object of the scene's has the time of its last power edit.)
    let shares = floor(kept.x * 4095.0 + 0.5) * 4096.0 + floor(kept.y * 4095.0 + 0.5);
    objects[oi + 1u] = vec4<f32>(2.0 * (abs(o.u) + abs(o.v)), select(objects[oi + 1u].w, shares, layered));
    objects[oi + 2u] = o.custom;
    // (A scene whose material functions ask for an object's matrix keeps its rows last in the object: the node's, as
    // it is this frame.)
    if (OBJECT_STRIDE >= 7u) {
        let rows = transpose(s.m);
        objects[oi + 4u] = rows[0];
        objects[oi + 5u] = rows[1];
        objects[oi + 6u] = rows[2];
    }
}
