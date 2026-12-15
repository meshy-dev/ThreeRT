// ------------------------------------------------------------------------------------------------

// What a live frame's first pass follows: a surface with a mirror's lobe alone (no diffuse lobe, no glass, no coat).
fn mirror_alone(s: Surface) -> bool {
    return s.roughness < DELTA_ROUGHNESS && s.metallic >= 1.0 && s.transmission <= 0.0 && s.coat <= 0.0 && !s.card;
}
// Whether a material's own numbers leave that possible (gpu.rs `mirror_possible`, which makes F_MIRROR of it): read
// before its textures and its function are, which the surfaces of other materials so never are for this. A material
// that is a mirror by its texture or its function alone is not followed.
fn mirror_possible(m: Material) -> bool {
    return m.params.y < DELTA_ROUGHNESS && m.params.x >= 1.0 && m.layer.x <= 0.0;
}
fn in_hmedia(p: vec3<f32>) -> bool {
    if (!has(F_HMEDIA) || P.time.w < 0.5) { return false; }
    let n = min(u32(P.time.w), 32u);
    for (var k = 0u; k < n; k++) {
        let md = medium_at(k);
        if (md.a.z == 0u || md.a.y >= 2u) { continue; }
        let lo = medium_local(md, p);
        if (md.a.y == 0u && all(abs(lo) <= vec3<f32>(0.5))) { return true; }
        if (md.a.y == 1u && dot(lo, lo) <= 0.25) { return true; }
    }
    return false;
}
// Clear architectural glass followed by `follow_mirrors`: smooth single-sheet, solid two-face, and double-glazed
// dielectric windows (`GLASS_CHAIN_MAX` interfaces) without homogeneous water media behind them, so primary G-Buffer
// depth and 3D motion track the interior surface seen through the window.
// Only reject on values the material cannot override. A material function can make the glass
// clear even when the mesh's roughness or metalness would rule it out. The actual decision uses
// the same surface() as the path, including tangent-space normals and the current frame's edits.
fn glass_possible(m: Material, max_roughness: f32) -> bool {
    if (!has(F_GLASS) || !approx(A_PATH_REG) || m.layer.x < 0.8 || m.layer.z > 0.01
        || (m.tex1.z & (MAT_EMITTER_CARD | MAT_UNLIT)) != 0) { return false; }
    return (has(F_FUNC) && m.tex1.w > 0)
        || ((m.params.y <= max_roughness || (has(F_TEX) && m.tex0.z >= 0))
            && (m.params.x <= 0.01 || (has(F_TEX) && m.tex0.w >= 0)));
}

fn glass_chain_alone(s: Surface) -> bool {
    return s.transmission >= 0.8 && s.roughness <= GLASS_DELTA
        && s.metallic <= 0.01 && s.coat <= 0.01 && !s.card && !in_hmedia(s.p - s.ng * 1e-3);
}

// Evaluate analytic sources at their centres (hard shadows), skipping distant
// groups as in local_lights(). Keep each light's diffuse and specular response
// even after the irradiance cache warms up.
fn glass_hit_lighting(s: Surface, lb: Lobes, v: vec3<f32>) -> vec3<f32> {
    let o = offset_origin(s.p, s.ng);
    let nd = P.counts2.x;
    // Keep the secondary roughness floor for punctual lights. A sampled image of
    // the environment and emissive geometry below uses the actual roughness.
    let floor_alpha = 0.16 * 0.16;
    var spread = lb;
    var sum = vec3<f32>(0.0);
    // Process directional lights together, then one bounded group at a
    // time. Lanes that reject a group rejoin at the same light index.
    var first = 0u;
    while (first < P.counts.x) {
        let local = first >= nd;
        var end = nd;
        if (local) {
            end = min(first + LIGHT_GROUP, P.counts.x);
            let bounds = light_group_at((first - nd) / LIGHT_GROUP);
            if (distance(s.p, bounds.xyz) > bounds.w) {
                first = end;
                continue;
            }
        }
        for (var index = first; index < end; index++) {
            let li = light_at(index);
            if (all(li.color.rgb <= vec3<f32>(0.0))) { continue; }
            var radiance = li.color.rgb;
            var dir = -li.dir.xyz;
            var reach = INF;
            var radius2 = max(1.0 - li.dir.w * li.dir.w, 0.0);
            if (local) {
                let delta = li.pos.xyz - s.p;
                let distance2 = max(dot(delta, delta), 1e-8);
                if (li.color.w > 0.0 && distance2 > li.color.w * li.color.w) { continue; }
                if (!two_sided(lb) && (dot(delta, s.ng) <= 0.0 || dot(delta, s.n) <= 0.0)) { continue; }
                let ls = local_light(li, s.p, vec2<f32>(0.5));
                if (all(ls.c <= vec3<f32>(0.0))) { continue; }
                radiance = ls.c;
                dir = ls.l;
                reach = 0.999 * sqrt(distance2);
                radius2 = li.dir.w * li.dir.w / distance2;
                if (u32(li.pos.w) == 3u) {
                    // A rectangle's projected area expressed as an equivalent disk radius squared.
                    radius2 = 4.0 * length(li.ext.xyz) * li.dir.w * max(dot(li.dir.xyz, -dir), 0.0) / (PI * distance2);
                }
            }
            // Fold the source's angular radius into the lobe. The half vector sweeps half
            // the angle of the light; add the squared spreads in slope space. Keeping the
            // normalized GGX lobe avoids turning a finite light into an arbitrarily hot point.
            spread.a2 = min(1.0, max(lb.a2, floor_alpha * floor_alpha) + 0.25 * radius2);
            spread.coat_alpha = sqrt(min(1.0, max(lb.coat_alpha * lb.coat_alpha, floor_alpha * floor_alpha) + 0.25 * radius2));
            let c = radiance * eval_bsdf_k(s, spread, v, dir, li.x.y);
            if (any(c > vec3<f32>(0.0))) {
                sum += c * light_vis(li.ext.w >= 0.5, o, dir, reach, rng_sub(rng_dim(D_LOCAL), index));
            }
        }
        first = end;
    }
    return sum;
}

// Emission and deterministic lighting stay sharp. A second image has no
// independent motion vectors or normals for a denoiser to track.
struct PaneLight { sharp: vec3<f32>, moving: bool, bounced: vec3<f32>, guide: vec3<f32> };
const PANE_SHARP: u32 = 0u;       // Output-grid guide over a lit surface.
const PANE_SKY: u32 = 1u;         // No transmitted surface to filter against. Use the specular lobe centre.
const PANE_FILTERED: u32 = 2u;    // Lighting is denoised.
fn pane_motion(r: Instance) -> bool {
    return (has(F_DEFORM) && (bitcast<u32>(r.n1.w) & INST_DEFORMS) != 0u)
        || any(r.p0 != r.m0) || any(r.p1 != r.m1) || any(r.p2 != r.m2);
}
// Only a clocked or recently edited secondary hit needs this check.
// Keep the extra state out of material evaluation on the other paths.
fn pane_edit(h: Hit, past: bool) -> bool {
    if (!has(F_INST) || h.inst == NO_INST) { return past; }
    let inst = instance_at(h.inst);
    if (has(F_PART) && (bitcast<u32>(inst.n1.w) & INST_PARTICLES) != 0u) { return past; }
    let info = inst.info;
    let stamp = object_at(info.y * OBJECT_STRIDE + 1u).w;
    if (stamp >= P.before.x && P.time.x > P.before.x) { return true; }
    if (!past || is_proc(h)) { return past; }
    return material_at(row_word(info.w, h.part, 0u) & ROW_MATERIAL).uv2.z > 0.5;
}
// A pane only asks the cache for broad illumination. Sample one trained
// parent level instead of evaluating the full hierarchy at every hit.
// Without adaptive interpolation, retain a warm local indirect estimate.
fn pane_cache(s: Surface, indirect: bool) -> vec4<f32> {
    let level = i32(floor(cache_raw_lvl(s.p)));
    if (indirect && !cache_adaptive()) {
        let e = cache_entry(cache_key_lvl(s.p, s.ng, level), true);
        if (e.w >= CACHE_WARM) { return e; }
    }
    let coarse = level + select(2, 1, cache_adaptive());
    return cache_sample_plane_d(s.p, s.ng, coarse, cache_dir_code(s.ng), indirect);
}
// An unlit display is visible to mirror paths, but its material has no
// scattering lobes. Keep its emission and skip lighting and cache work.
fn pane_emission_only(s: Surface) -> bool {
    return s.coat == 0.0 && s.transmission == 0.0 && s.specular == 0.0 && all(s.base == vec3<f32>(0.0));
}
fn pane_mesh_light(s: Surface, v: vec3<f32>, lb: Lobes, filtered: bool, matte: bool, confidence: f32) -> vec3<f32> {
    if (!emitters_on()) { return vec3<f32>(0.0); }
    // The cache's indirect term includes a cosine ray's share of mesh light,
    // scaled by its confidence. Over sky the centre ray covers only specular,
    // so the diffuse light sample has no competing ray.
    let sample_lobes = filtered && !matte;
    var response = lb;
    var scale = vec3<f32>(1.0);
    if (!sample_lobes) {
        response = white_lobes();
        scale = select(lb.diffuse * lb.kd * (1.0 - lb.e_coat), cache_reflectance(lb), matte);
        if (all(scale <= vec3<f32>(0.0))) { return vec3<f32>(0.0); }
    }
    mis_x = offset_origin(s.p, s.ng);
    mis_n = select(s.n, vec3<f32>(0.0), two_sided(response));
    let es = sample_emitter(mis_x, mis_n, rng_dim(D_EMIT));
    let share = select(confidence, 1.0, sample_lobes);
    return scale * shade_emitter_sample(s, response, v, mis_x, es, share).rgb;
}
// Trace the glossy surface's own BSDF. Reading a cosine average at this
// hit would paint bright cache cells onto the pane and lose highlights.
fn pane_scatter(s: Surface, d: vec3<f32>, lb: Lobes, width: f32, filtered: bool) -> vec3<f32> {
    let v = -d;
    let diff = lb.diffuse * lb.kd * (1.0 - lb.e_coat);
    var weight = max(cache_reflectance(lb) - diff, vec3<f32>(0.0));
    var l = reflect(d, s.n);
    var origin = offset_origin(s.p, s.ng);
    var pdf = 0.0;
    if (filtered) {
        l = sample_bsdf(s, lb, v);
        if (sampled_trans && !lb.rough_t) {
            weight = lb.tint / max(lb.p_trans, 1e-6);
        } else {
            pdf = pdf_bsdf(s, lb, v, l);
            if (pdf <= 0.0) { return vec3<f32>(0.0); }
            weight = eval_bsdf(s, lb, v, l) / pdf;
        }
        if (dot(l, s.ng) < 0.0) { origin = offset_origin(s.p, -s.ng); }
    } else if (dot(l, s.ng) <= 0.0) { return vec3<f32>(0.0); }
    if (all(weight <= vec3<f32>(0.0))) { return vec3<f32>(0.0); }
    cur_depth = 2u;
    // As in main, a diffuse ray cannot see a display that emits only to
    // the camera and its sharp specular paths.
    mirror_path = !filtered || (s.roughness < MIRROR_ROUGHNESS && (sampled_spec || sampled_trans));
    let h = trace(origin, l, INF, TRACE_CLOSEST);
    let miss = h.tri == 0xffffffffu;
    var rad = vec3<f32>(0.0);
    if (miss) {
        rad = env_radiance(l);
    } else {
        let alpha = select(1.0, s.roughness * s.roughness, sampled_spec || sampled_trans || !filtered);
        let next = surface(origin, l, h, width + 2.0 * alpha * h.t);
        if ((next.front || !next.card) && any(next.emissive > vec3<f32>(0.0))) {
            rad = next.emissive;
            if (pdf > 0.0) { rad *= emit_mis(h, l, pdf); }
        }
        if (filtered && cache_on() && !next.card && next.transmission <= 0.0 && !pane_emission_only(next)) {
            let e = pane_cache(next, false);
            if (e.w > 0.0) {
                let response = cache_reflectance(lobes(next, max(dot(next.n, -l), 1e-4)));
                rad += response * (smoothstep(0.0, 4.0 * CACHE_WARM, e.w) * e.rgb);
            }
        }
    }
    cur_depth = 1u;
    if (has(F_FOG) && P.fog.x > 0.0) {
        let tr = max(exp(-fog_depth(origin, l, 0.0, select(h.t, 2.0e4, miss))), 1.0 - P.fog_color.w);
        rad = mix(P.fog_color.rgb, rad, tr);
    }
    if (has(F_AERIAL) && !miss) {
        let tr = aerial_tr(origin, l, h.t);
        rad = rad * tr + (1.0 - tr) * aerial_light(l);
    }
    return weight * rad;
}

fn glass_refl_shade(o: vec3<f32>, d: vec3<f32>, h: Hit, width: f32, mode: u32) -> PaneLight {
    // Read the reflected hit's actual emission (including a shader, an unlit display
    // or a particle), normal and BSDF at the reflected footprint.
    cur_depth = 1u;
    mirror_path = true;
    let s = surface(o, d, h, width);
    var rad = select(s.emissive, vec3<f32>(0.0), s.card && !s.front);
    var bounced = vec3<f32>(0.0);
    var guide = vec3<f32>(0.0);
    if (!s.card && !pane_emission_only(s)) {
        let lb = path_lobes(s, max(dot(s.n, -d), 1e-4), mode == PANE_FILTERED);
        // With output-grid guides, evaluate the static term there exactly
        // once. Animated normals need filtering with the sampled lighting.
        let stable = mode == PANE_SKY || !(s.anim || s.past);
        let output = mode != PANE_FILTERED || P.cache.w < 0.5;
        let matte = cache_on() && mode != PANE_SKY && s.roughness >= 0.55
            && s.metallic <= 0.0 && s.transmission <= 0.0 && lb.coat <= 0.0;
        // Broad diffuse surfaces can use the cache's smooth indirect
        // lighting directly. Keep the analytic lights separate even here.
        // Even with separate output guides the traced emitter draw needs the
        // same cache weight used to evaluate indirect light at this surface.
        var e = vec4<f32>(0.0);
        if (matte && (output || emitters_on())) { e = pane_cache(s, true); }
        let confidence = smoothstep(0.0, CACHE_WARM, e.w);
        if ((matte || mode == PANE_SKY) && output) {
            var ambient = e.rgb * confidence;
            let diffuse = lb.diffuse * lb.kd * (1.0 - lb.e_coat);
            if (mode == PANE_SKY && P.motion.y > 1.5 && P.misc.w < 0.5 &&
                any(diffuse > vec3<f32>(0.0)) && emitters_on()) {
                // The zero high byte lets a float store all three normal components
                // exactly as packed. Compare surfaces independently of the light draw.
                let n = pack4x8snorm(vec4<f32>(s.n, 0.0));
                let material = pack4x8unorm(vec4<f32>(s.base, s.metallic));
                let section = (h.part << 7u) | cache_dir_code(s.ng);
                let key = pcg(pcg(h.inst ^ pcg(section)) ^ material) & 0xffffffu;
                guide = vec3<f32>(h.t, f32(n), f32(key));
            }
            if (confidence < 1.0 && env_sampled() && (matte || any(diffuse > vec3<f32>(0.0)))) {
                let o_s = offset_origin(s.p, s.ng);
                ambient += (1.0 - confidence) * env_radiance(s.n) * sky_tr(o_s, s.n, rng_dim(D_ENV_VIS));
            }
            rad += select(diffuse, cache_reflectance(lb), matte) * ambient;
        }
        // Walk the light groups together for static and animated hits.
        // Only their destination differs when both are on the traced grid.
        if (select(mode == PANE_FILTERED, output, stable)) {
            let analytic = glass_hit_lighting(s, lb, -d);
            if (stable) { rad += analytic; } else { bounced += analytic; }
        }
        if (mode != PANE_SHARP) {
            RNG_PATH = 2u;
            let filtered = mode == PANE_FILTERED;
            bounced += pane_mesh_light(s, -d, lb, filtered, matte, confidence);
            if (!matte) {
                let scattered = pane_scatter(s, d, lb, width, filtered);
                if (filtered) { bounced += scattered; }
                else { rad += scattered; }
            }
            RNG_PATH = 0u;
        }
    }
    cur_depth = 0u;
    mirror_path = false;
    if (has(F_FOG) && P.fog.x > 0.0) {
        let tr_f = max(exp(-fog_depth(o, d, 0.0, h.t)), 1.0 - P.fog_color.w);
        rad = rad * tr_f + (1.0 - tr_f) * P.fog_color.rgb;
        bounced *= tr_f;
    }
    if (has(F_AERIAL)) {
        let ta = aerial_tr(o, d, h.t);
        rad = rad * ta + (1.0 - ta) * aerial_light(d);
        bounced *= ta;
    }
    var moving = (s.anim || s.past) && any(s.emissive > vec3<f32>(0.0));
    if (P.motion.x > 0.5 && has(F_INST) && h.inst != NO_INST) {
        moving = moving || pane_motion(instance_at(h.inst));
    }
    return PaneLight(rad, moving, bounced, guide);
}
fn glass_fresnel_refl(o_pane: vec3<f32>, r_vec: vec3<f32>, pane_t: f32, cone_a: f32, mode: u32) -> PaneLight {
    let r_len = length(r_vec);
    if (!has(F_GLASS) || !approx(A_PATH_REG) || P.jitter.z > 0.5 || r_len <= 1e-3) { return PaneLight(); }
    let r_dir = r_vec / r_len;
    let o_glass = offset_origin(o_pane, r_dir);
    let rh = trace(o_glass, r_dir, INF, TRACE_CLOSEST);
    var result: PaneLight;
    if (rh.tri == 0xffffffffu) {
        // The environment illuminates the pane even with a separate camera background.
        // No competing light sample here: use a large finite PDF for full disk weight.
        result.sharp = env_radiance(r_dir) + sun_disks(r_dir, 1e12);
        if (has(F_FOG) && P.fog.x > 0.0) {
            let tr_f = max(exp(-fog_depth(o_glass, r_dir, 0.0, 2.0e4)), 1.0 - P.fog_color.w);
            result.sharp = result.sharp * tr_f + (1.0 - tr_f) * P.fog_color.rgb;
        }
    } else {
        // A reflected normal map must be filtered over the traced pixel, even when the
        // transmitted image is using a sharper, output-grid texture LOD.
        let pixel = max(cone_a, 2.0 * P.cam_pos.w / f32(P.size.y));
        result = glass_refl_shade(o_glass, r_dir, rh, pixel * (pane_t + rh.t), mode);
    }
    result.sharp *= r_len;
    result.bounced *= r_len;
    // Apply the indirect clamp in camera units after the Fresnel split.
    result.bounced *= min(1.0, P.misc.x / max(luminance(result.bounced), 1e-8));
    if (non_finite(result.sharp)) { result.sharp = vec3<f32>(0.0); }
    if (non_finite(result.bounced)) { result.bounced = vec3<f32>(0.0); }
    return result;
}

// The camera hit's motion: from the hit point `p` to where that surface point was the previous frame (w = 1), zeros
// where it stands still.
fn first_motion(hit: Hit, p: vec3<f32>) -> vec4<f32> {
    var mv = vec4<f32>(0.0);
    // A deforming mesh keeps its previous vertices in model space, where its instance's record says.
    var deforms = false;
    if (LIVE && P.motion.x > 0.5 && !is_proc(hit) && has(F_INST)) {
        deforms = has(F_DEFORM) && (bitcast<u32>(instance_at(hit.inst).n1.w) & INST_DEFORMS) != 0u;
    }
    if (LIVE && P.motion.x > 0.5 && is_proc(hit)) {
        // Procedural geometry: its object-space hit point through the previous frame's rows.
        let r = instance_at(hit.inst);
        if (any(r.p0 != r.m0) || any(r.p1 != r.m1) || any(r.p2 != r.m2)) {
            let lp = vec4<f32>(proc_point(r, p), 1.0);
            mv = vec4<f32>(vec3<f32>(dot(r.p0, lp), dot(r.p1, lp), dot(r.p2, lp)) - p, 1.0);
        }
    } else if (LIVE && P.motion.x > 0.5 && has(F_INST)) {
        // A movable instance: its model-space hit point (the previous pose's for a deforming mesh) through the
        // previous frame's transform (p rows; the same as m when it did not move).
        let r = instance_at(hit.inst);
        if (deforms || any(r.p0 != r.m0) || any(r.p1 != r.m1) || any(r.p2 != r.m2)) {
            let ix = tri_indices(hit.tri);
            let now = (ix + vec3<u32>(r.info.z)) * VERTEX_VEC4;
            var q0 = vertices[now.x].xyz;
            var q1 = vertices[now.y].xyz;
            var q2 = vertices[now.z].xyz;
            // (A deforming mesh's previous positions are where its record says, n2.w, its vertices as the
            // mesh has them. F_DEFORM: a scene with such a mesh.)
            if (has(F_DEFORM) && deforms) {
                let before = (ix + vec3<u32>(bitcast<u32>(r.n2.w))) * VERTEX_VEC4;
                q0 = prev_verts[before.x].xyz;
                q1 = prev_verts[before.y].xyz;
                q2 = prev_verts[before.z].xyz;
            }
            let lp = vec4<f32>(q0 + (q1 - q0) * hit.u + (q2 - q0) * hit.v, 1.0);
            mv = vec4<f32>(vec3<f32>(dot(r.p0, lp), dot(r.p1, lp), dot(r.p2, lp)) - p, 1.0);
        }
    }
    return mv;
}

// A pixel's camera ray. `cam`: its random numbers (the jitter offline, the lens).
struct CamRay { o: vec3<f32>, d: vec3<f32> };
fn camera_ray(gid: vec2<u32>, cam: vec4<f32>) -> CamRay {
    let w = P.size.x;
    let h = P.size.y;
    // Live: one sub-pixel jitter a frame for the whole image (live/frame.rs: Halton 2, 3), which the temporal upscaler
    // resolves (live.wgsl `upscale`). Offline, every sample draws its own.
    var jx = cam.x;
    var jy = cam.y;
    if (LIVE) {
        jx = P.jitter.x;
        jy = P.jitter.y;
    }
    let ndc = vec2<f32>((f32(gid.x) + jx) / f32(w) * 2.0 - 1.0, 1.0 - (f32(gid.y) + jy) / f32(h) * 2.0);
    var d = normalize(P.cam_fwd.xyz + P.cam_right.xyz * (ndc.x * P.cam_pos.w * P.cam_fwd.w) + P.cam_up.xyz * (ndc.y * P.cam_pos.w));
    var o = P.cam_pos.xyz;
    if (P.cam_right.w > 0.0) {
        let focus = o + d * (P.cam_up.w / dot(d, P.cam_fwd.xyz));
        let r = sqrt(cam.z) * P.cam_right.w;
        let phi = 2.0 * PI * cam.w;
        o += P.cam_right.xyz * (r * cos(phi)) + P.cam_up.xyz * (r * sin(phi));
        d = normalize(focus - o);
    }
    return CamRay(o, d);
}

// A live frame's first pass: every pixel's camera ray, which is the frame's (one jitter, no lens: its samples share
// it). It leaves the hit for `main`'s paths (`first_hits`) and the hit's motion vector, which needs no material: what
// runs between the two passes has this frame's depth (the hit's t) and motion.
// Through mirrors from a camera hit to the surface the pixel shows (`Chain`: what `main` starts its path from, and
// the guides' pass its surface), at most `longest` of them: the surface shown, where its ray starts and which way it
// goes, the mirrors passed, the way to the last one, the turn of a direction there, what the chain left of the light
// and what it added. The material is read only where its record says it can be a mirror. Not procedural geometry.
// Minimal-arc rotation taking unit vector `a` to unit vector `b` (identity when `a == b`), used to project a moving
// interior object's displacement from a bent refracted ray frame `sd` back onto the camera ray frame `cr.d`.
fn rot_ray_frame(v: vec3<f32>, a: vec3<f32>, b: vec3<f32>) -> vec3<f32> {
    let c = dot(a, b);
    if (c > 0.99995 || c < -0.999) { return v; }
    let ab = a + b;
    return v - ab * (dot(ab, v) / (1.0 + c)) + 2.0 * b * dot(a, v);
}

// A tiny drop can turn the entire ray away from a distant lamp. For a thin pane
// with normal detail, estimate the coherent slope over one traced pixel. Probe the
// same triangle analytically at the four quadrant centres (no more scene traces).
// Preserve a uniform tilt exactly, including one that moves with the clock. Shrink
// the mean deviation toward the face only by the share of its squared length that
// the measured variance of the mean explains. A single outlier thus has zero pull.
fn chain_surface(o: vec3<f32>, d: vec3<f32>, h: Hit, width: f32, probe: bool) -> Surface {
    var primary: Surface;
    var delta_sum = vec3<f32>(0.0);
    var square_sum = 0.0;
    var count = 0.0;
    for (var tap = 0u; tap < select(1u, 5u, probe); tap++) {
        var dir = d;
        var hit = h;
        if (tap > 0u) {
            let t = tap - 1u;
            let uv = vec2<f32>(0.25) + 0.5 * vec2<f32>(f32(t & 1u), f32(t >> 1u));
            let offset = uv - P.jitter.xy;
            let pitch = 2.0 * P.cam_pos.w * dot(P.cam_fwd.xyz, d) / f32(P.size.y);
            dir = normalize(d + pitch * (P.cam_right.xyz * offset.x - P.cam_up.xyz * offset.y));
            hit = ray_tri_hit(o, dir, h.tri, h.inst, h.part);
            if (hit.tri == 0xffffffffu) { continue; }
        }
        let sample_s = surface(o, dir, hit, width);
        if (tap == 0u) {
            primary = sample_s;
            if (!probe || primary.roughness > GLASS_DELTA || primary.transmission < 0.8) { break; }
        }
        let delta = sample_s.n - primary.ng;
        delta_sum += delta;
        square_sum += dot(delta, delta);
        count += 1.0;
    }
    if (count > 1.0) {
        let power = dot(delta_sum, delta_sum);
        let noise = (count * square_sum - power) / (count - 1.0);
        let coherence = clamp(1.0 - noise / max(power, 1e-12), 0.0, 1.0);
        primary.n = normalize(primary.ng + delta_sum * (coherence / count));
    }
    return primary;
}

struct Followed { c: Chain, n: u32, d: vec3<f32> };
fn follow_mirrors(o: vec3<f32>, d: vec3<f32>, hit: Hit, longest: u32) -> Followed {
    var seen = hit;
    var so = o;
    var sd = d;
    var chain = 0u;
    var way = 0.0;
    var weight = vec3<f32>(1.0);
    var light = vec3<f32>(0.0);
    var cone_w = 0.0;
    var cone_a = 2.0 * P.cam_pos.w / lod_height();
    let id_xf = mat3x3<f32>(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0));
    var xf = id_xf;
    var glass_chain = false;
    var glass_refl = vec3<f32>(0.0);
    var glass_moving = false;
    var glass_clock = false;
    var glass_shaded = false;
    var glass_abort = false;
    var in_slab = false;
    var slab_r1 = 0.0;
    var slab_c1 = vec3<f32>(1.0);
    var slab_w0 = vec3<f32>(1.0);
    var slab_n = vec3<f32>(0.0, 0.0, 1.0);
    let max_steps = select(longest, max(longest, GLASS_CHAIN_MAX), longest > 0u && has(F_GLASS) && approx(A_PATH_REG));
    for (var b = 0u; b < max_steps; b++) {
        if (seen.tri == 0xffffffffu || is_proc(seen) || !has(F_INST) || seen.inst == NO_INST) { break; }
        let r_inst = instance_at(seen.inst);
        let m = material_at(row_word(r_inst.info.w, seen.part, 0u) & ROW_MATERIAL);
        let may_mirror = b < longest && has(F_MIRROR) && !glass_chain && mirror_possible(m);
        let may_glass = b < GLASS_CHAIN_MAX && (chain == 0u || glass_chain) && glass_possible(m, GLASS_DELTA);
        if (!may_mirror && !may_glass) { break; }
        let width = cone_w + cone_a * seen.t;
        // Use the covering pixel for the pane's mip and procedural antialiasing. A
        // subpixel normal detail redirects the whole reflected ray at this resolution.
        let pane_width = select(width, max(width, 2.0 * P.cam_pos.w * seen.t / f32(P.size.y)),
            may_glass && P.motion.y > 1.5);
        let probe = b == 0u && may_glass && P.motion.y > 1.5 && (m.tex1.z & MAT_THIN_WALLED) != 0
            && (m.tex1.w > 0 || m.tex0.y >= 0);
        let s = chain_surface(so, sd, seen, pane_width, probe);
        let is_mir = may_mirror && mirror_alone(s);
        let is_gls = may_glass && glass_chain_alone(s);
        if (!is_mir && !is_gls) { break; }
        let nov = max(dot(s.n, -sd), 1e-4);
        var next_d = reflect(sd, s.n);
        var f_diel = 0.0;
        if (is_gls) {
            if (s.thin) {
                f_diel = fresnel_dielectric_thin(nov, s.ior);
                next_d = sd;
                if (f_diel >= 0.98) {
                    glass_abort = glass_chain || in_slab;
                    break;
                }
            } else {
                let eta = select(1.0 / s.ior, s.ior, s.front);
                f_diel = fresnel_dielectric(nov, eta);
                next_d = refract(sd, s.n, 1.0 / eta);
                // Entering a slab (`s.front`) may refract up to grazing (`dot >= 0.72`, up to ~85 deg incidence in ior 1.5)
                // because a parallel exit face un-bends the ray back to `d`. Exiting a strongly curved solid (`dot(s.n, slab_n) < 0.92`
                // or `dot(next_d, d) < 0.90`) or hitting total internal reflection rolls back the whole glass chain so `main`
                // runs multi-bounce BSDF refraction from the front surface.
                let bad_exit = !s.front && in_slab && (dot(s.n, slab_n) < 0.92 || dot(next_d, d) < 0.90);
                let bad_enter = s.front && dot(next_d, d) < 0.72;
                if (all(next_d == vec3<f32>(0.0)) || f_diel >= 0.98 || bad_exit || bad_enter) {
                    glass_abort = glass_chain || in_slab;
                    break;
                }
            }
        }
        // Atmospheric fog and sky haze apply across air segments (`!in_slab`), never inside solid glass thickness.
        if (!in_slab) {
            if (has(F_FOG) && P.fog.x > 0.0) {
                let t0 = max(P.fog.w - way, 0.0);
                var od = fog_depth(so, sd, t0, seen.t);
                if (has(F_VOLUME) && P.vol.x > 0.0) {
                    let tv = select(seen.t, min(seen.t, max(P.vol2.w - way, 0.0)), P.vol2.w > 0.0);
                    od += fog_depth(so, sd, t0, max(tv, t0)) * (P.vol.z - 1.0);
                }
                let tr = max(exp(-od), 1.0 - P.fog_color.w);
                light += weight * (1.0 - tr) * P.fog_color.rgb;
                weight *= tr;
            }
            if (has(F_AERIAL)) {
                let ta = aerial_tr(so, sd, seen.t);
                light += weight * (1.0 - ta) * aerial_light(sd);
                weight *= ta;
            }
            if (has(F_HMEDIA) && chain > 0u) { weight *= media_homogeneous(so, sd, seen.t, false, 0u).tr; }
        }
        way += seen.t;
        chain += 1u;
        cone_w = width;
        cone_a += 2.0 * s.roughness * s.roughness;
        light += weight * s.emissive;
        if (is_gls) {
            glass_chain = true;
            glass_shaded = glass_shaded || m.tex1.w > 0 || any(m.tex0 >= vec4<i32>(0)) || m.tex1.x >= 0
                || m.uv.z > 0.5 || (has(F_VCOLOR) && m.uv.w == 1.0);
            glass_clock = glass_clock || s.anim || s.past;
            if (LIVE && P.motion.x > 0.5) { glass_moving = glass_moving || pane_motion(r_inst); }
            let luma = vec3<f32>(0.2126, 0.7152, 0.0722);
            let t_share = s.transmission * (1.0 - s.metallic);
            let f_base = 0.08 * s.specular;
            let r_face = t_share * f_diel + (1.0 - t_share) * (f_base + (1.0 - f_base) * pow(1.0 - nov, 5.0));
            let t_face = s.base * (t_share * (1.0 - f_diel));
            if (!s.thin && !s.front && in_slab) {
                // Exiting a solid slab: fold the exact geometric series `1 / (1 - R1 * R2)` of internal inter-reflections
                // into both the transmitted throughput and the front-escaping reflection when faces are parallel.
                let par_slab = dot(s.n, slab_n) > 0.98;
                let r2 = t_share * f_diel;
                let interrefl = select(1.0, 1.0 / max(1.0 - slab_r1 * r2, 1e-3), par_slab);
                let w_back = slab_w0 * slab_c1;
                let r_esc = dot(w_back * w_back, luma) * r_face * interrefl;
                let r_dir = reflect(sd, s.n);
                let g_len = length(glass_refl);
                if (g_len > 0.0 && dot(glass_refl, r_dir) > 0.0) {
                    glass_refl = (glass_refl / g_len) * min(g_len + r_esc, 1.0);
                }
                weight *= t_face * interrefl;
                in_slab = false;
            } else {
                // Entering a pane (thin-walled sheet or front face of a solid slab, possibly behind an earlier pane).
                let r_esc = dot(weight * weight, luma) * r_face;
                let r_dir = reflect(sd, s.n);
                let g_len = length(glass_refl);
                if (g_len == 0.0) {
                    glass_refl = r_dir * max(r_esc, 1e-5);
                } else if (dot(glass_refl, r_dir) > 0.0) {
                    glass_refl = (glass_refl / g_len) * min(g_len + r_esc, 1.0);
                }
                if (!s.thin) {
                    slab_w0 = weight;
                    slab_r1 = t_share * f_diel;
                    slab_c1 = t_face;
                    slab_n = s.n;
                    in_slab = s.front;
                }
                weight *= t_face;
            }
            so = offset_origin(s.p, select(-s.ng, s.ng, dot(next_d, s.ng) > 0.0));
        } else {
            // The mirror: its own light, then its Fresnel reflectance (a metal's: its colour at F0); I - 2 n n^T.
            weight *= f_schlick(s.base, vec3<f32>(1.0), nov);
            xf = xf * mat3x3<f32>(vec3<f32>(1.0, 0.0, 0.0) - 2.0 * s.n * s.n.x, vec3<f32>(0.0, 1.0, 0.0) - 2.0 * s.n * s.n.y, vec3<f32>(0.0, 0.0, 1.0) - 2.0 * s.n * s.n.z);
            so = offset_origin(s.p, select(s.ng, -s.ng, dot(next_d, s.ng) < 0.0));
        }
        sd = next_d;
        seen = trace(so, sd, INF, TRACE_CLOSEST);
    }
    // Roll back curved lenses, prisms, TIR, or single-sheet panes whose net exiting deflection exceeds ~25.8 deg (`dot < 0.90`).
    if (glass_chain && (glass_abort || dot(sd, d) < 0.90)) {
        return Followed(Chain(hit, o, 0.0, id_xf, vec3<f32>(1.0), vec3<f32>(0.0), 0u), 0u, d);
    }
    var flags = 0u;
    if (chain > 0u && glass_chain) {
        xf = mat3x3<f32>(sd, glass_refl, vec3<f32>(0.0));
        flags = CHAIN_GLASS | select(0u, CHAIN_BENT_GLASS, dot(sd, d) < 0.992)
            | select(0u, CHAIN_MOVING_GLASS, glass_moving) | select(0u, CHAIN_SHADED_GLASS, glass_shaded)
            | select(0u, CHAIN_CLOCK_GLASS, glass_clock);
    }
    return Followed(Chain(seen, so, way, xf, weight, light, flags), chain, sd);
}

@compute @workgroup_size(8, 8, 1)
fn first_hit(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = P.size.x;
    let h = P.size.y;
    if (gid.x >= w || gid.y >= h || first_len() < 2u * w * h) { return; }
    rng_start(gid.xy, P.size.z, P.size.w, 0u);
    cur_depth = 0u;
    mirror_path = false;
    let pix = gid.y * w + gid.x;
    let cr = camera_ray(gid.xy, rng4(rng_dim(D_CAMERA)));
    let hit = trace(cr.o, cr.d, INF, TRACE_CLOSEST);
    // Through mirrors to the surface the pixel shows (`follow_mirrors`). Not with ray tracing off.
    let can_chain = has(F_MIRROR) || (has(F_GLASS) && approx(A_PATH_REG));
    let longest = select(min(MIRROR_CHAIN, max(P.counts.z, 1u) - 1u), 0u, !can_chain || P.jitter.z > 0.5 || first_len() < (2u + CHAIN_VECS) * w * h);
    let f = follow_mirrors(cr.o, cr.d, hit, longest);
    let seen = f.c.seen;
    let so = f.c.o;
    let sd = f.d;
    let chain = f.n;
    let xf = f.c.xf;
    first_store(pix, hit, chain);
    // The motion of the surface shown, as the pixel sees it: through the chain.
    var mv = vec4<f32>(0.0);
    // (The hit point as `surface` has it.)
    if (seen.tri != 0xffffffffu) { mv = first_motion(seen, so + sd * seen.t); }
    if (chain > 0u) {
        if ((f.c.flags & CHAIN_GLASS) != 0u) {
            if (mv.w > 0.5) { mv = vec4<f32>(rot_ray_frame(mv.xyz, sd, cr.d), mv.w); }
            if (P.motion.y > 1.5) {
                // Joint compose compares the transmission of camera rays, even
                // when both see the same surface. Four bits per channel, zero
                // reserved for full absorption. Quantize only the comparison,
                // never the light. The sign keeps the motion test (w > 0.5).
                let tint = vec3<u32>(ceil(15.0 * sqrt(clamp(f.c.weight, vec3<f32>(0.0), vec3<f32>(1.0)))));
                let key = tint.x | (tint.y << 4u) | (tint.z << 8u);
                mv.w = select(-1.0, 1.0, mv.w > 0.5) * f32(key + 1u);
            }
        } else {
            mv = vec4<f32>(xf * mv.xyz, mv.w);
        }
        chain_store(pix, f.c);
    }
    if (motion_len() >= w * h) { motion_store(pix, select(vec4<f32>(0.0), mv, !non_finite(mv.xyz))); }
}

// The guides of the output grid, where a frame's output is composed from them (live/frame.rs `decoupled`, live.wgsl
// `gcompose`): for every OUTPUT pixel, at the frame's place in it (P.jitter.xy: a jitter of its own), what the camera
// sees there as `main` has it at a path's camera hit: the surface shown (through mirrors, `follow_mirrors`), its
// distance, albedo, normal and roughness; the light seen directly (emission, the sky, the fog's and the haze's own
// light on the way), under what the way lets through; and the directional lights' direct light on the surface
// (`direct_light`'s first part, DL_SUN: deterministic but for the disk's reach, and this pixel's own shadow ray, so
// a shadow's edge has the output's resolution). No light is gathered beyond that: the lighting is the traced
// grid's. Two vec4s a pixel after the traced pixels' direct light in `direct_out` (`guide_at`): the light that is the
// pixel's own (what it sees directly and that sun light) and the distance; the albedo and the normal (`dir_pack`).
// P.size is the output's here.
fn camera_ray_wh(gid: vec2<u32>, w: u32, h: u32, jx: f32, jy: f32, cam: vec4<f32>) -> CamRay {
    let ndc = vec2<f32>((f32(gid.x) + jx) / f32(w) * 2.0 - 1.0, 1.0 - (f32(gid.y) + jy) / f32(h) * 2.0);
    var d = normalize(P.cam_fwd.xyz + P.cam_right.xyz * (ndc.x * P.cam_pos.w * P.cam_fwd.w) + P.cam_up.xyz * (ndc.y * P.cam_pos.w));
    var o = P.cam_pos.xyz;
    if (P.cam_right.w > 0.0) {
        let focus = o + d * (P.cam_up.w / dot(d, P.cam_fwd.xyz));
        let r = sqrt(cam.z) * P.cam_right.w;
        let phi = 2.0 * PI * cam.w;
        o += P.cam_right.xyz * (r * cos(phi)) + P.cam_up.xyz * (r * sin(phi));
        d = normalize(focus - o);
    }
    return CamRay(o, d);
}

fn ray_tri_hit(o: vec3<f32>, d: vec3<f32>, ti: u32, inst: u32, part: u32) -> Hit {
    var v0 = vec3<f32>(0.0);
    var e1 = vec3<f32>(0.0);
    var e2 = vec3<f32>(0.0);
    if (has(F_INST) && inst != NO_INST) {
        let r = instance_at(inst);
        let ix = (tri_indices(ti) + vec3<u32>(r.info.z)) * VERTEX_VEC4;
        let p0 = vertices[ix.x].xyz;
        v0 = inst_vec(r, p0) + vec3<f32>(r.m0.w, r.m1.w, r.m2.w);
        e1 = inst_vec(r, vertices[ix.y].xyz - p0);
        e2 = inst_vec(r, vertices[ix.z].xyz - p0);
    } else {
        let ix = tri_indices(ti) * VERTEX_VEC4;
        v0 = vertices[ix.x].xyz;
        e1 = vertices[ix.y].xyz - v0;
        e2 = vertices[ix.z].xyz - v0;
    }
    let pv = cross(d, e2);
    let det = dot(e1, pv);
    if (abs(det) < 1e-12) { return Hit(INF, 0xffffffffu, 0.0, 0.0, NO_INST, 0u); }
    let inv = 1.0 / det;
    let tv = o - v0;
    let u = dot(tv, pv) * inv;
    let qv = cross(tv, e1);
    let v = dot(d, qv) * inv;
    let t = dot(e2, qv) * inv;
    if (t <= 0.0 || u < -1e-4 || v < -1e-4 || u + v > 1.0001) {
        return Hit(INF, 0xffffffffu, 0.0, 0.0, NO_INST, 0u);
    }
    let uc = clamp(u, 0.0, 1.0);
    let vc = clamp(v, 0.0, max(1.0 - uc, 0.0));
    return Hit(t, ti, uc, vc, inst, part);
}

@compute @workgroup_size(8, 8, 1)
fn guides(
    @builtin(global_invocation_id) gid: vec3<u32>,
    @builtin(workgroup_id) wg: vec3<u32>,
) {
    let adapt = P.procs.w != 0u && P.counts2.z > 0u;
    let iw = P.size.x;
    let ih = P.size.y;
    let h = select(ih, P.counts2.z, adapt);
    let w = select(iw, P.ltile2.z / max(h, 1u), adapt);
    if (gid.x >= w || gid.y >= h || direct_len() < 3u * P.ltile2.z) { return; }
    let jx = select(P.jitter.x, f32((P.procs.w >> 8u) & 0xfffu) / 4095.0, adapt);
    let jy = select(P.jitter.y, f32((P.procs.w >> 20u) & 0xfffu) / 4095.0, adapt);
    let scale_xy = vec2<f32>(f32(iw), f32(ih)) / vec2<f32>(f32(max(w, 1u)), f32(max(h, 1u)));
    let pix = gid.y * w + gid.x;
    rng_start(gid.xy, P.size.z, P.size.w, 0u);
    cur_depth = 0u;
    mirror_path = false;
    rays_off = false;
    let cam_u = rng4(rng_dim(D_CAMERA));
    var cr = camera_ray(gid.xy, cam_u);
    if (adapt) {
        cr = camera_ray_wh(gid.xy, w, h, jx, jy, cam_u);
    }
    // Workgroup-uniform rotating sentinel (`gcd(8, 11) = 1` across the 8 Halton jitter phases) keeps SIMD waves 100%
    // coherent while visiting sub-pixel wires that slip between the 4 enclosing unjittered traced centers.
    let sentinel_wg = (((wg.x * 3u + wg.y * 5u + (P.size.z >> 4u)) % 11u) == 0u);
    let adapt_coh = adapt && P.cam_right.w <= 0.0 && iw > 0u && ih > 0u && first_len() >= 2u * iw * ih && !(sentinel_wg && P.counts2.x == 0u);
    let tc = (vec2<f32>(gid.xy) + vec2<f32>(jx, jy)) * scale_xy;
    let f0 = vec2<i32>(floor(tc - 0.5));
    let c_px = vec2<i32>(floor(tc));
    var coh_sky = false;
    var coh_tri1 = false;
    var all4_chain0 = false;
    var all_surf = false;
    var coh_umbra = false;
    var coh_clear = false;
    var d_min = INF;
    var d_max = 0.0;
    var tri0 = 0xffffffffu;
    var inst0 = NO_INST;
    var part0 = 0u;
    var chain0 = 0u;
    if (adapt_coh) {
        let has_ch_buf = has_chain_room() && first_len() >= (2u + CHAIN_VECS) * iw * ih;
        let has_sun_buf = P.counts2.x > 0u && direct_len() >= iw * ih;
        coh_sky = !sentinel_wg;
        coh_tri1 = !sentinel_wg;
        all4_chain0 = true;
        all_surf = true;
        coh_umbra = P.counts2.x > 0u;
        coh_clear = P.counts2.x > 0u;
        for (var qk = 0u; qk < 4u; qk++) {
            let qx = u32(clamp(f0.x + i32(qk & 1u), 0, i32(iw) - 1));
            let qy = u32(clamp(f0.y + i32(qk >> 1u), 0, i32(ih) - 1));
            let qp = qy * iw + qx;
            let fh = first_load(qp);
            if (qk == 0u) {
                tri0 = fh.hit.tri;
                inst0 = fh.hit.inst;
                part0 = fh.hit.part;
                chain0 = fh.chain;
                if (tri0 == 0xffffffffu || is_proc(fh.hit)) {
                    coh_tri1 = false;
                }
            } else {
                coh_tri1 = coh_tri1 && fh.hit.tri == tri0 && fh.hit.inst == inst0 && fh.hit.part == part0 && fh.chain == chain0;
            }
            coh_sky = coh_sky && fh.hit.tri == 0xffffffffu;
            all4_chain0 = all4_chain0 && fh.chain == 0u;
            var eff_t = select(fh.hit.t, 0.0, fh.hit.tri == 0xffffffffu);
            if (fh.chain > 0u && has_ch_buf) {
                let cat = chain_at(qp);
                let ch_s = hit_load(cat);
                let ch_w = first_vec_load(cat + 2u).w;
                eff_t = select(ch_w + ch_s.hit.t, 0.0, ch_s.hit.tri == 0xffffffffu);
            }
            if (eff_t > 0.0) {
                d_min = min(d_min, eff_t);
                d_max = max(d_max, eff_t);
            } else {
                all_surf = false;
            }
            if (has_sun_buf) {
                let dw = direct_load(qp).w;
                let st = select(dw, max(dw - f32(LT_NONE), 0.0), has(F_LISTS));
                coh_umbra = coh_umbra && abs(st - 4.0) < 0.5;
                coh_clear = coh_clear && abs(st - 8.0) < 0.5;
            } else {
                coh_umbra = false;
                coh_clear = false;
            }
            if (!coh_sky && !coh_tri1 && !coh_umbra && !coh_clear) {
                all4_chain0 = false;
                break;
            }
        }
    }
    var hit = Hit(INF, 0xffffffffu, 0.0, 0.0, NO_INST, 0u);
    var need_trace = !(coh_sky && !sentinel_wg);
    if (need_trace && coh_tri1 && !sentinel_wg) {
        let th = ray_tri_hit(cr.o, cr.d, tri0, inst0, part0);
        var tri_ok = th.tri != 0xffffffffu;
        if (tri_ok && has(F_MASKED) && has(F_INST) && inst0 != NO_INST) {
            if ((row_word(instance_at(inst0).info.w, part0, 0u) & ROW_CUTOUT) != 0u) {
                tri_ok = alpha_pass(tri0, inst0, part0, th.u, th.v, th.t);
            }
        }
        if (tri_ok) {
            hit = th;
            need_trace = false;
        }
    }
    // Single primary `trace` call site: avoids duplicating inlined `ray_query` state registers across branches on Metal.
    if (need_trace) {
        hit = trace(cr.o, cr.d, INF, TRACE_CLOSEST);
    }
    let same_prim1 = coh_tri1 && hit.tri == tri0 && hit.inst == inst0 && hit.part == part0;
    var o = cr.o;
    var d = cr.d;
    var thr = vec3<f32>(1.0);
    var e0 = vec3<f32>(0.0);
    var way = 0.0;
    var chain = 0u;
    var glass_chain = false;
    var glass_rvec = vec3<f32>(0.0);
    var weight = vec3<f32>(1.0);
    var xf = mat3x3<f32>(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0));
    let cone_a = 2.0 * P.cam_pos.w / lod_height();
    var cone_w = 0.0;
    let pane_t = hit.t;
    let can_chain = has(F_MIRROR) || (has(F_GLASS) && approx(A_PATH_REG));
    if (can_chain && P.jitter.z < 0.5 && hit.tri != 0xffffffffu) {
        var fast_glass = false;
        if (same_prim1 && chain0 > 0u && has(F_GLASS) && approx(A_PATH_REG) && has_chain_room() && first_len() >= (2u + CHAIN_VECS) * iw * ih) {
            let cx = u32(clamp(c_px.x, 0, i32(iw) - 1));
            let cy = u32(clamp(c_px.y, 0, i32(ih) - 1));
            let c_pix = cy * iw + cx;
            let ch0 = chain_load(c_pix, chain0);
            // Reusing a neighbour's flat pane would replace a shader's wet reflection normal with the
            // mesh normal and freeze any variation in tint and emission across an entire traced pixel.
            if (ch0.flags == CHAIN_GLASS && !is_proc(ch0.seen)) {
                var quad_same = true;
                for (var qk = 0u; qk < 4u; qk++) {
                    let qx = u32(clamp(f0.x + i32(qk & 1u), 0, i32(iw) - 1));
                    let qy = u32(clamp(f0.y + i32(qk >> 1u), 0, i32(ih) - 1));
                    let qp = qy * iw + qx;
                    let qs = hit_load(chain_at(qp));
                    if (qs.chain != ch0.flags || qs.hit.tri != ch0.seen.tri || qs.hit.inst != ch0.seen.inst || qs.hit.part != ch0.seen.part) {
                        quad_same = false;
                        break;
                    }
                }
                if (quad_same) {
                    let cr_c = camera_ray_wh(vec2<u32>(cx, cy), iw, ih, 0.5, 0.5, vec4<f32>(0.0));
                    let t_pane_c = first_vec_load(c_pix * 2u).x;
                    let p_pane = cr.o + cr.d * pane_t;
                    let o_exit = p_pane + (ch0.o - (cr_c.o + cr_c.d * t_pane_c));
                    let d_exit = normalize(cr.d + (ch0.xf[0] - cr_c.d));
                    var seen_hit = Hit(INF, 0xffffffffu, 0.0, 0.0, NO_INST, 0u);
                    var seen_ok = ch0.seen.tri == 0xffffffffu;
                    if (!seen_ok) {
                        let sh = ray_tri_hit(o_exit, d_exit, ch0.seen.tri, ch0.seen.inst, ch0.seen.part);
                        seen_ok = sh.tri != 0xffffffffu;
                        if (seen_ok && has(F_MASKED) && has(F_INST) && ch0.seen.inst != NO_INST) {
                            if ((row_word(instance_at(ch0.seen.inst).info.w, ch0.seen.part, 0u) & ROW_CUTOUT) != 0u) {
                                seen_ok = alpha_pass(ch0.seen.tri, ch0.seen.inst, ch0.seen.part, sh.u, sh.v, sh.t);
                            }
                        }
                        seen_hit = sh;
                    }
                    if (seen_ok) {
                        fast_glass = true;
                        chain = chain0;
                        glass_chain = true;
                        way = max(pane_t + (ch0.way - t_pane_c), pane_t);
                        e0 += ch0.light;
                        weight = ch0.weight;
                        thr *= weight;
                        cone_w = cone_a * way;
                        o = o_exit;
                        d = d_exit;
                        let r_len = length(ch0.xf[1]);
                        if (r_len > 1e-3) {
                            let td_p = tri_data(hit.tri, hit.inst, hit.part);
                            var a_p = td_p.a;
                            var e1_p = td_p.e1;
                            var e2_p = td_p.e2;
                            var side_p = 1.0;
                            if (has(F_INST) && hit.inst != NO_INST) {
                                let r_p = instance_at(hit.inst);
                                e1_p = inst_vec(r_p, e1_p);
                                e2_p = inst_vec(r_p, e2_p);
                                a_p = inst_attr(r_p, a_p);
                                side_p = inst_sign(r_p);
                            }
                            let w_p = 1.0 - hit.u - hit.v;
                            var ng_p = normalize(cross(e1_p, e2_p)) * side_p;
                            var n_p = normalize(a_p.n0.xyz * w_p + a_p.n1.xyz * hit.u + a_p.n2.xyz * hit.v);
                            if (dot(ng_p, cr.d) >= 0.0) { ng_p = -ng_p; }
                            if (dot(n_p, ng_p) < 0.0) { n_p = -n_p; }
                            glass_rvec = reflect(cr.d, n_p) * r_len;
                        }
                        hit = seen_hit;
                    }
                }
            }
        }
        var skip_chain = all4_chain0 && hit.inst == inst0 && hit.part == part0;
        if (skip_chain && has(F_GLASS) && has(F_INST) && hit.inst != NO_INST) {
            if ((row_word(instance_at(hit.inst).info.w, hit.part, 0u) & ROW_GLASS) != 0u) {
                skip_chain = false;
            }
        }
        if (!fast_glass && !skip_chain) {
            // (As `main` takes a chain from the first pass: the surface it shows, the light it added, what it left.)
            let f = follow_mirrors(cr.o, cr.d, hit, min(MIRROR_CHAIN, max(P.counts.z, 1u) - 1u));
            if (f.n > 0u) {
                chain = f.n;
                glass_chain = (f.c.flags & CHAIN_GLASS) != 0u;
                way = f.c.way;
                e0 += f.c.light;
                weight = f.c.weight;
                thr *= weight;
                cone_w = cone_a * way;
                o = f.c.o;
                if (glass_chain) {
                    d = f.c.xf[0];
                    glass_rvec = f.c.xf[1];
                } else {
                    xf = f.c.xf;
                    d = transpose(xf) * d;
                }
                hit = f.c.seen;
            }
        }
        if (glass_chain) {
            let mode = select(PANE_SHARP, PANE_SKY, hit.tri == 0xffffffffu);
            let pane = glass_fresnel_refl(cr.o + cr.d * pane_t, glass_rvec, pane_t, cone_a, mode);
            e0 += pane.sharp + pane.bounced;
        }
    }
    let miss = hit.tri == 0xffffffffu;
    // The way to the surface, as `main`'s camera segment: fog (its own light is seen directly), the sky's haze, water
    // behind a mirror. (The fog's sampled scattering is lighting: the traced grid's.)
    if (has(F_FOG) && P.fog.x > 0.0) {
        let t0 = max(P.fog.w - way, 0.0);
        let t1 = select(hit.t, 2.0e4, miss);
        var od = fog_depth(o, d, t0, t1);
        if (has(F_VOLUME) && P.vol.x > 0.0) {
            let tv = select(t1, min(t1, max(P.vol2.w - way, 0.0)), P.vol2.w > 0.0);
            od += fog_depth(o, d, t0, max(tv, t0)) * (P.vol.z - 1.0);
        }
        let tr = max(exp(-od), 1.0 - P.fog_color.w);
        e0 += thr * (1.0 - tr) * P.fog_color.rgb;
        thr *= tr;
    }
    if (has(F_AERIAL) && !miss) {
        let ta = aerial_tr(o, d, hit.t);
        e0 += thr * (1.0 - ta) * aerial_light(d);
        thr *= ta;
    }
    if (has(F_HMEDIA) && chain > 0u) { thr *= media_homogeneous(o, d, select(hit.t, 1.0e30, miss), true, rng_sub(rng_dim(D_MEDIA), 1u)).tr; }
    var first_t = 0.0;
    var albedo = vec3<f32>(0.0);
    var normal = vec3<f32>(0.0);
    var sun = vec3<f32>(0.0);
    if (miss) {
        e0 += thr * sky_mis(d, 0.0);
    } else {
        let s = surface(o, d, hit, cone_w + cone_a * hit.t);
        first_t = way + hit.t;
        albedo = select(s.base, s.emissive / max(max(s.emissive.r, max(s.emissive.g, s.emissive.b)), 1e-6), s.card);
        normal = s.n;
        if (any(s.emissive > vec3<f32>(0.0)) && (s.front || !s.card)) { e0 += thr * s.emissive; }
        if (P.counts2.x > 0u && !s.card) {
            let v = -d;
            let lb_g = lobes(s, max(dot(s.n, v), 1e-4));
            let d_band = 0.06 * max(d_max, 1e-3);
            let depth_coh = adapt_coh && all_surf && (d_max - d_min) <= d_band
                && first_t >= d_min - 0.5 * d_band && first_t <= d_max + 0.5 * d_band;
            if (depth_coh && coh_umbra) {
                sun = vec3<f32>(0.0);
            } else if (depth_coh && coh_clear) {
                sun = thr * directional_only_unoccluded(s, lb_g, v);
            } else {
                sun = thr * directional_only_light(s, lb_g, v);
            }
        }
        if (chain > 0u) {
            // (Behind a mirror or glass chain, as the pixel sees it: the albedo under the chain's weight, the normal turned by mirrors.)
            albedo *= weight;
            if (!glass_chain) { normal = xf * normal; }
        }
    }
    if (non_finite(e0)) { e0 = vec3<f32>(0.0); }
    if (non_finite(sun)) { sun = vec3<f32>(0.0); }
    if (non_finite(albedo)) { albedo = vec3<f32>(0.0); }
    if (non_finite(normal) || dot(normal, normal) < 1e-12) { normal = vec3<f32>(0.0, 1.0, 0.0); }
    if (non_finite(vec3<f32>(first_t))) { first_t = 0.0; }
    direct_store(guide_at(pix), vec4<f32>(e0 + sun, first_t));
    direct_store(guide_at(pix) + 1u, vec4<f32>(albedo, dir_pack(normal)));
}

// Recover incident light for either reflection gather. A pane can absorb a
// colour completely. Distinguish that missing measurement from a dark surface
// (reflection_sample). Dividing by a vanishing throughput amplifies roundoff.
fn ray_incident(light: vec3<f32>, weight: vec3<f32>, chain_flags: u32) -> vec3<f32> {
    let missing = select(0.0, -1.0, has(F_GLASS) && (chain_flags & CHAIN_GLASS) != 0u);
    return select(light / max(weight, vec3<f32>(1e-6)), vec3<f32>(missing), weight < vec3<f32>(1e-6));
}

// A glossy receiver can see an emitter in a second, clear surface. A
// straight shadow ray cannot sample that path. Use the deterministic
// reflection guide as a candidate plane, independent of both BSDF draws.
fn image_guide_on(rough: f32, spec: vec3<f32>) -> bool {
    return LIVE && has(F_GLASS) && has(F_INST) && P.counts.y > 0u && P.counts.z >= 2u
        && P.motion.y > 1.5 && P.jitter.z == 0.0 && P.cam_right.w <= 0.0
        && rough >= DELTA_ROUGHNESS && rough < MIRROR_ROUGHNESS && any(spec > vec3<f32>(0.005))
        && jspec_on() && first_len() >= (2u + CHAIN_VECS) * P.size.x * P.size.y;
}

struct GlassImage {
    x: vec3<f32>, alpha: f32,
    plane: vec3<f32>, gap: f32,
    n: vec3<f32>, proposal: EmitterProposal,
};

fn image_roughness(h: Hit) -> f32 {
    if (h.tri == 0xffffffffu || is_proc(h) || h.inst == NO_INST) { return 0.0; }
    let m = material_at(row_word(instance_at(h.inst).info.w, h.part, 0u) & ROW_MATERIAL);
    if ((m.tex1.z & MAT_THIN_WALLED) == 0 || m.layer.x < 1.0 || !glass_possible(m, MIRROR_ROUGHNESS)) { return 0.0; }
    return clamp(m.params.y, 0.02, MIRROR_ROUGHNESS);
}

// At a silhouette the ideal ray can stop short of a sheet in the
// reflection lobe. Look just beyond its hit, at most as far along the
// ray as the camera is from the receiver. Probe across the reflection
// at half and one transverse GGX width. Read only this frame's camera
// hits, never another invocation's chain storage.
fn image_hint(s: Surface, d: vec3<f32>, h: Hit) -> vec2<u32> {
    let none = vec2<u32>(0xffffffffu);
    let eye = s.p - P.cam_pos.xyz;
    let reach = length(eye);
    let p = eye + d * select(min(reach, 2.0 * h.t), reach, h.tri == 0xffffffffu);
    let z = dot(p, P.cam_fwd.xyz);
    if (!(z > 1e-6 * reach)) { return none; }
    let wh = vec2<f32>(P.size.xy);
    let focal = 0.5 * wh / (P.cam_pos.w * vec2<f32>(P.cam_fwd.w, -1.0));
    let uv = 0.5 * wh + focal * vec2<f32>(dot(p, P.cam_right.xyz), dot(p, P.cam_up.xyz)) / z;
    let hi = wh - vec2<f32>(1.0);
    let projected = round(uv - P.jitter.xy);
    let mid = clamp(projected, vec2<f32>(0.0), hi);
    let side = cross(s.n, d);
    let t = vec2<f32>(dot(side, P.cam_right.xyz), dot(side, P.cam_up.xyz));
    let width = 2.0 * max(0.0, dot(s.n, d)) * s.roughness * s.roughness;
    let step_px = focal * t * (0.5 * width * inverseSqrt(max(dot(t, t), 1e-12)));
    for (var i = 0u; i < 5u; i++) {
        let radius = f32((i + 1u) / 2u) * select(1.0, -1.0, (i & 1u) == 0u);
        let q = vec2<u32>(clamp(mid + round(radius * step_px), vec2<f32>(0.0), hi));
        if (first_load(q.x + q.y * P.size.x).chain != 0u) { return q; }
        if (all(abs(step_px) < vec2<f32>(0.25))) { break; }
    }
    // Outside the viewport a sheet may only be visible along the
    // clipped edge. Sweep that edge at the wider angular scale 2 alpha.
    // When a step crosses the obstruction's silhouette, look inside
    // that interval for a narrow opening instead of stepping farther.
    let outside = abs(projected - mid);
    if (all(outside == vec2<f32>(0.0))) { return none; }
    let axis = select(vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), outside.x > outside.y);
    let half_width = s.roughness * s.roughness * dot(abs(focal), axis);
    if (half_width < 0.5) { return none; }
    let obstruction = h.tri != 0xffffffffu && h.inst != NO_INST && !is_proc(h);
    for (var j = 0u; j < 2u; j++) {
        let step_dir = select(axis, -axis, j != 0u);
        let limit_px = dot(axis, select(hi - mid, mid, j != 0u));
        var lo = 0.0;
        var end_px = 0.0;
        for (var k = 0u; k < 5u; k++) {
            var dist = min(limit_px, round((f32(k) + select(1.0, 2.0, obstruction)) * half_width));
            if (end_px > 0.0) { dist = floor(0.5 * (lo + end_px)); }
            if (dist <= lo) { break; }
            let q = vec2<u32>(mid + step_dir * dist);
            let probe = first_load(q.x + q.y * P.size.x);
            if (probe.chain != 0u) { return q; }
            if (obstruction && (probe.hit.inst != h.inst || probe.hit.part != h.part)) { end_px = dist; }
            else { lo = dist; }
        }
    }
    return none;
}

// Same 32-bit instance and 16-bit part as hit_store, in two exact
// 24-bit integers. Needed when the proposal and guide hits differ.
fn image_key(h: Hit) -> vec2<f32> {
    return vec2<f32>(f32(h.inst & 0xffffffu), f32((h.inst >> 24u) | (h.part << 8u)));
}

// This pixel has no camera chain. Its six unused vec4s hold the guide
// hit (two) and the emitter proposal (four). The latter is read only
// for the rare competing BSDF hit, not carried through the path loop.
fn image_guide(at: u32, s: Surface, v: vec3<f32>) -> GlassImage {
    let d = reflect(-v, s.n);
    let o = offset_origin(s.p, d);
    cur_depth = 1u;
    mirror_path = true;
    let h = trace(o, d, INF, TRACE_CLOSEST);
    cur_depth = 0u;
    mirror_path = false;
    var rough = image_roughness(h);
    let fallback = rough == 0.0;
    // Keep the true mirror hit for reconstruction even if the proposal
    // uses a different sheet. The unused chain count tags that layout.
    hit_store(at, h, select(0u, 1u, fallback));
    if (!emitters_on()) { return GlassImage(); }
    var sheet = h;
    var ray = CamRay(o, d);
    if (fallback) {
        let q = image_hint(s, d, h);
        if (q.x == 0xffffffffu) { return GlassImage(); }
        sheet = first_load(q.x + q.y * P.size.x).hit;
        rough = image_roughness(sheet);
        if (rough == 0.0) { return GlassImage(); }
        ray = camera_ray(q, vec4<f32>(0.0));
    }
    let face = glass_at(sheet, ray.d, sheet.t).ng;
    let n = select(face, -face, dot(face, d) > 0.0);
    let x = offset_origin(s.p, s.ng);
    let gap = dot(x - (ray.o + sheet.t * ray.d), n);
    if (gap <= 0.0) { return GlassImage(); }
    // Reflect the observer. The image and camera lighting can use the
    // same light tree, triangle sampler and angular importance model.
    var sf = s;
    sf.n = reflect(s.n, n);
    var stored_n = sf.n;
    if (fallback) {
        // Quantize only the proposal normal, before either density is
        // evaluated. The two actual BSDFs retain their full precision.
        stored_n = vec3<f32>(dir_pack(sf.n), image_key(sheet));
        sf.n = dir_unpack(stored_n.x);
    }
    let proposal = emitter_proposal(sf, reflect(v, n));
    let image = GlassImage(x - 2.0 * gap * n, rough * rough, n, gap, sf.n, proposal);
    first_vec_store(at + 2u, vec4<f32>(image.x, image.alpha));
    first_vec_store(at + 3u, vec4<f32>(n, gap));
    first_vec_store(at + 4u, vec4<f32>(stored_n, proposal.share));
    first_vec_store(at + 5u, proposal.lobe);
    return image;
}

fn image_load(at: u32) -> GlassImage {
    let x = first_vec_load(at + 2u);
    let plane = first_vec_load(at + 3u);
    let n = first_vec_load(at + 4u);
    var normal = n.xyz;
    if (hit_load(at).chain != 0u) { normal = dir_unpack(n.x); }
    return GlassImage(x.xyz, x.w, plane.xyz, plane.w, normal, EmitterProposal(first_vec_load(at + 5u), n.w));
}

// Thin sheets reflect with the same microfacets on both sides of the
// smooth-transmission cutoff. Only replace the reflected mesh sample
// on the guide sheet. Test the same support in both directions.
fn image_matches(at: u32, h: Hit) -> bool {
    let guide = hit_load(at);
    if (guide.chain != 0u) { return all(first_vec_load(at + 4u).yz == image_key(h)); }
    return h.inst == guide.hit.inst && h.part == guide.hit.part;
}

fn image_sheet(s: Surface) -> bool {
    return s.thin && s.transmission >= 1.0 && s.metallic <= 0.0 && s.coat <= 0.0 &&
        s.roughness < MIRROR_ROUGHNESS && !s.card && !in_hmedia(s.p - s.ng * 1e-3);
}

// For an emitter point Y in front of the plane, the ray from the image
// to Y unfolds the ideal reflection. Perturb that direction with a
// visible microfacet. Its angular width at the receiver is foreshortened
// by the fraction of the path from the plane to Y.
fn image_axis(image: GlassImage, em: EmitterTri, b: vec2<f32>) -> vec4<f32> {
    if (em.inst == NO_INST || (em.flags & EMITTER_GONE) != 0u) { return vec4<f32>(0.0); }
    let delta = em.v0 + em.e1 * b.x + em.e2 * b.y - image.x;
    let span = dot(image.plane, delta);
    if (span <= image.gap || dot(image.n, delta) <= 0.0) { return vec4<f32>(0.0); }
    // An edge-on light has zero resampling target at the image even
    // when the actual (rough) reflection sees it. Retain the BSDF path.
    let axis = normalize(delta);
    let cr = cross(em.e1, em.e2);
    if (!(abs(dot(cr, axis)) > 1e-6 * length(cr))) { return vec4<f32>(0.0); }
    return vec4<f32>(axis, max(0.0004, image.alpha * (1.0 - image.gap / span)));
}

// Near a smooth sheet's peak n.h can round to one. Use the slope
// perpendicular to n for both the proposal and the actual reflection.
fn image_ggx(a2: f32, n: vec3<f32>, h: vec3<f32>) -> f32 {
    let tangent = cross(n, h);
    let den = a2 + (1.0 - a2) * dot(tangent, tangent);
    return a2 / (PI * den * den);
}

// eval_bsdf and pdf_bsdf for the pure thin reflection in image_sheet.
// sample_bsdf chooses reflection by Fresnel at the smooth normal for a
// clear path and at the sampled microfacet for a rough transmission.
fn image_reflection(s: Surface, lb: Lobes, v: vec3<f32>, l: vec3<f32>) -> vec2<f32> {
    let nol = dot(s.n, l);
    if (nol <= 0.0 || dot(s.ng, l) <= 0.0) { return vec2<f32>(0.0); }
    let nov = max(dot(s.n, v), 1e-4);
    let h = normalize(v + l);
    let f = fresnel_dielectric_thin(max(dot(v, h), 1e-4), s.ior);
    let d = image_ggx(lb.a2, s.n, h);
    let value = lb.t * f * d * vis_smith_joint_approx(lb.a2, nov, nol) * nol;
    let choice = mix(1.0, select(lb.e_glass, f, lb.rough_t), lb.p_trans);
    return vec2<f32>(value, choice * g1(lb.a2, nov) * d / (4.0 * nov));
}

fn image_pdf(image: GlassImage, axis: vec4<f32>, d: vec3<f32>) -> f32 {
    if (axis.w <= 0.0 || dot(image.plane, d) >= 0.0) { return 0.0; }
    let h = normalize(axis.xyz - d);
    let c = max(dot(image.plane, axis.xyz), 1e-6);
    let a2 = axis.w * axis.w;
    return g1(a2, c) * image_ggx(a2, image.plane, h) / (4.0 * c);
}

fn image_draws() -> u32 {
    return select(EMIT_RIS_M, max(1u, u32(P.ltree.w)), lt_on());
}

// Balance the two BSDF draws against the image proposal. Scale both
// densities by the emitter's projected area divided by distance squared,
// then square a bounded ratio even for tiny, distant or grazing lights.
fn image_share(pdf0: f32, pdf1: f32, dir_pdf: f32, mass: f32, solid_angle: f32) -> f32 {
    if (!(mass > 0.0 && solid_angle > 0.0)) { return 0.0; }
    let p = pdf0 * pdf1 * solid_angle;
    let q = f32(image_draws()) * dir_pdf * mass;
    if (!(q > 0.0)) { return 0.0; }
    let ratio = min(p, q) / max(p, q);
    return select(ratio * ratio, 1.0, q >= p) / (1.0 + ratio * ratio);
}

fn image_entry(h: Hit) -> u32 {
    if (h.tri == 0xffffffffu || is_proc(h) || h.inst == NO_INST) { return NO_EMITTER; }
    let rows = instance_at(h.inst).info.w;
    let first = row_word(rows, h.part, 2u);
    if (first == NO_EMITTER) { return NO_EMITTER; }
    return first + hit_rank(h, rows);
}

fn image_hit_share(at: u32, h: Hit, d0: vec3<f32>, d1: vec3<f32>, pdf0: f32, pdf1: f32) -> f32 {
    let idx = image_entry(h);
    if (idx >= P.counts.y || !(h.t > 0.0)) { return 0.0; }
    let em = emitter_tri_at(idx);
    let image = image_load(at);
    let axis = image_axis(image, em, vec2<f32>(h.u, h.v));
    let q = image_pdf(image, axis, d0);
    if (!(q > 0.0)) { return 0.0; }
    let choice = emitter_pmf_plane(idx, em, image.x, image.n, image.proposal, vec4<f32>(image.plane, image.gap));
    let point = emitter_point(em, image.x, image.n, image.proposal.lobe, vec2<f32>(h.u, h.v), false);
    let omega = 0.5 * abs(dot(cross(em.e1, em.e2), d1)) / (h.t * h.t);
    return image_share(pdf0, pdf1, q, choice * point.z, omega);
}

fn image_attenuation(o: vec3<f32>, d: vec3<f32>, t: f32) -> vec3<f32> {
    var tr = vec3<f32>(1.0);
    if (has(F_FOG) && P.fog.x > 0.0) { tr *= max(exp(-fog_depth(o, d, 0.0, t)), 1.0 - P.fog_color.w); }
    if (has(F_AERIAL)) { tr *= aerial_tr(o, d, t); }
    if (has(F_HMEDIA)) { tr *= media_homogeneous(o, d, t, false, 0u).tr; }
    return tr;
}

fn image_light(at: u32, image: GlassImage, s: Surface, lb: Lobes, v: vec3<f32>, cone: vec2<f32>) -> vec3<f32> {
    var sf = s;
    sf.p = image.x;
    sf.n = image.n;
    sf.ng = image.n;
    let rd = rng_sub(rng_dim(D_EMIT), 0x80000000u);
    let c = draw_emitter_candidates(image.x, image.n, image_draws(), sf, lb, reflect(v, image.plane), false, rd,
                                    image.proposal, vec4<f32>(image.plane, image.gap));
    if (!(c.w_area > 0.0 && c.pdf_a > 0.0)) { return vec3<f32>(0.0); }
    let em = emitter_tri_at(c.idx);
    let axis = image_axis(image, em, c.b);
    if (axis.w <= 0.0) { return vec3<f32>(0.0); }
    let r = rng2(rng_sub(rng_dim(D_BSDF), 0x80000000u));
    let d = reflect(axis.xyz, sample_vndf(axis.xyz, basis(image.plane), axis.w, r.x, r.y));
    let q = image_pdf(image, axis, d);
    if (!(q > 0.0)) { return vec3<f32>(0.0); }
    let f0 = eval_bsdf(s, lb, v, d);
    if (!any(f0 > vec3<f32>(0.0))) { return vec3<f32>(0.0); }
    let frac = split_frac;
    let p0 = pdf_bsdf(s, lb, v, d);

    // The virtual point was only a proposal. Both segments must exist,
    // and the two actual BSDFs and emitter orientation set the radiance.
    cur_depth = 1u;
    mirror_path = true;
    let o = offset_origin(s.p, s.ng);
    let h = trace(o, d, INF, TRACE_CLOSEST);
    if (h.tri == 0xffffffffu || is_proc(h) || !image_matches(at, h)) { return vec3<f32>(0.0); }
    let width = cone.x + cone.y * h.t;
    let sheet = surface(o, d, h, width);
    if (!image_sheet(sheet)) { return vec3<f32>(0.0); }
    let z = offset_origin(sheet.p, sheet.ng);
    let ray = em.v0 + em.e1 * c.b.x + em.e2 * c.b.y - z;
    let dist = length(ray);
    if (!(dist > 0.0)) { return vec3<f32>(0.0); }
    let l = ray / dist;
    let cr = cross(em.e1, em.e2);
    let cos_l = dot(normalize(cr), -l);
    if (emitter_is_card(em) && cos_l * inst_sign(instance_at(em.inst)) <= 0.0) { return vec3<f32>(0.0); }
    let sheet_lb = lobes(sheet, max(dot(sheet.n, -d), 1e-4));
    let reflection = image_reflection(sheet, sheet_lb, -d, l);
    if (!(reflection.x > 0.0)) { return vec3<f32>(0.0); }

    // Require the actual emitter hit. Stopping the ray short can skip
    // a thin blocker at the light or fail to notice a hole in its mask.
    cur_depth = 2u;
    let light = trace(z, l, INF, TRACE_CLOSEST);
    if (image_entry(light) != c.idx || !(light.t > 0.0)) { return vec3<f32>(0.0); }
    let area = 0.5 * length(cr);
    let geometry = abs(cos_l) / (light.t * light.t);
    let share = image_share(p0, reflection.y, q, c.pdf_a * area, area * geometry);
    let tr = image_attenuation(o, d, h.t) * image_attenuation(z, l, light.t);
    // This is the same visible hit as on the competing BSDF path.
    // Advance its cone through both reflections, including a textured
    // or procedural lamp's dependence on footprint and orientation.
    let spread = cone.y + 2.0 * sheet.roughness * sheet.roughness;
    let le = surface(z, l, light, width + spread * light.t).emissive;
    let rgb = le * f0 * reflection.x * tr * (share * c.w_area * geometry / q);
    if (non_finite(rgb)) { return vec3<f32>(0.0); }
    dl_spec += rgb * frac;
    return rgb;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = P.size.x;
    let h = P.size.y;
    if (gid.x >= w || gid.y >= h) { return; }
    let pix = gid.y * w + gid.x;
    // Every pixel's deterministic direct light is written each frame (0 unless the camera hits a surface): a pixel that
    // turned to sky must not keep what a surface left there.
    if (LIVE && P.misc.w < 0.5 && direct_len() >= w * h) { direct_store(pix, vec4<f32>(0.0, 0.0, 0.0, select(0.0, f32(LT_NONE), has(F_LISTS)))); }
    if (has(F_LISTS)) { lt_fb = LT_NONE; }
    // A live frame's camera hit has the lights it resamples in a pass of their own (`direct`), which lights the
    // surface left for it below (`surf_store`): none, unless the path reaches the hit's lighting.
    let apart = surf_room();
    if (apart && P.misc.w < 0.5) { surf_none(pix); }
    if (jspec_on()) { jspec_none(pix); }
    rng_start(gid.xy, P.size.z, P.size.w, 0u);
    cur_depth = 0u;
    let cr = camera_ray(gid.xy, rng4(rng_dim(D_CAMERA)));
    var d = cr.d;
    var o = cr.o;

    var radiance = vec3<f32>(0.0);
    var first_t = 0.0;
    var thr = vec3<f32>(1.0);
    var albedo = vec3<f32>(0.0);
    var normal = vec3<f32>(0.0);
    var anim = false;
    var changed = 0.0;
    var e0 = vec3<f32>(0.0); // emission / sky seen directly (camera ray): the live denoiser leaves it unfiltered
    // Diffuse / specular split at the first hit: specular direct light, the specular share of the first BSDF sample
    // (everything gathered after it scales the same way), radiance before it, roughness, reflection hit distance.
    var spec0 = vec3<f32>(0.0);
    var k_spec = vec3<f32>(0.0);
    var rad0 = vec3<f32>(0.0);
    var split = false;
    var rough0 = 1.0;
    var spec_lobe = false;
    var spec_t = 0.0;
    var last_pdf = 0.0;
    // The camera hit's specular-lobe sample for the reflection resolve: direction, lobe pdf, path weight, albedo E;
    // and whether the camera hit's sample went through glass.
    var refl_l = vec3<f32>(0.0);
    var refl_pdf = 0.0;
    var image_p0 = 0.0;
    var saved_guide = false;
    var refl_w = vec3<f32>(0.0);
    var refl_e = vec3<f32>(0.0);
    var guide_diffuse = vec3<f32>(0.0);
    var guide_glass = vec2<f32>(0.0); // transmitted share and incident/transmitted index ratio
    var through0 = false;
    var coat0 = false;
    // The camera hit is transmissive (glass, water): its reflections stay in the specular signal too (the resolve's
    // neighbours there mostly went through, so it had no rays to rebuild them from: live glass lost its reflection).
    var glass0 = false;
    dl_det = vec3<f32>(0.0);
    dl_det_spec = vec3<f32>(0.0);
    dl_sun_tag = 0.0;
    var specular_bounce = true;
    // Every bounce so far a delta sample off a smooth mirror or clear glass: an emitter the path then hits is seen
    // sharply (MetalFX denoised takes it as emission: upscaled, not denoised).
    var delta_path = true;
    // Glass passed since the last scattering vertex: any (behind_glass), and whether an odd number of surfaces (bent).
    // The vertex's shadow rays toward emitters stopped at the glass and those toward the sky at bending glass, so
    // what the path finds there counts in full; behind glass that does not bend (a pane) the sky and the directional
    // lights' disks are weighed against the vertex's samples, which passed it (counted in full, they were counted
    // twice: a white furnace through water read 1.53).
    var behind_glass = false;
    var bent = false;
    // Only glass passed so far (straight through): what lies behind is seen directly, not clamped as indirect.
    var straight = true;
    let clamp_v = P.misc.x;
    // Ray cone (Akenine-Moller et al. 2019) for texture LOD: footprint width at the origin + spread angle.
    var cone_w = 0.0;
    var cone_a = 2.0 * P.cam_pos.w / lod_height();

    mirror_path = false;
    // The outer reflection needs its own scattering ray, emitter sample and
    // material evaluations. Finish it before carrying the transmitted path's
    // BSDF, ray reuse and lighting state through the bounce loop.
    var hit: Hit;
    var chain = 0u;
    var chain_flags = 0u;
    var narrow_pane = false;
    var way = 0.0;
    var last = P.counts.z;
    if (LIVE) {
        let f = first_load(pix);
        hit = f.hit;
        if (has_chain_room() && f.chain > 0u) {
            let c = chain_load(pix, f.chain);
            chain = f.chain;
            chain_flags = c.flags;
            way = c.way;
            let is_glass_ch = (c.flags & CHAIN_GLASS) != 0u;
            // A straight transparent chain has already paid for its
            // visibility and attenuation. Preserve the scattering
            // budget at the surface it shows. Otherwise two bounces
            // stop before the room's indirect lighting is evaluated.
            if (!is_glass_ch || (chain_flags & CHAIN_BENT_GLASS) != 0u) { last -= min(chain, last); }
            if (is_glass_ch) { last = max(1u, last); }
            radiance += c.light;
            e0 += c.light;
            thr *= c.weight;
            cone_w = cone_a * way;
            o = c.o;
            if (is_glass_ch) {
                d = c.xf[0];
                // Deterministic outer-pane Fresnel reflection split: trace one reflection ray off the front pane
                // and add its own emission and lighting, eliminating 1-spp coin-flip flicker.
                let mode = select(PANE_FILTERED, PANE_SKY, c.seen.tri == 0xffffffffu);
                let r_c = glass_fresnel_refl(cr.o + cr.d * f.hit.t, c.xf[1], f.hit.t, cone_a, mode);
                radiance += r_c.sharp + r_c.bounced;
                e0 += r_c.sharp;
                // Builtin filters this in its specular pass. Joint combines
                // both signals before denoising, so leave this side's
                // stochastic light in the colour residual. Its specular
                // slot then holds just the surface seen through the pane.
                // Over sky, the joint specular slot has no transmitted
                // surface. Keep sampled mesh light there, separate from
                // the visible sky and sharp reflection in the overlay.
                if (mode == PANE_SKY && P.motion.y <= 1.5) {
                    e0 += r_c.bounced;
                } else if (mode == PANE_SKY || P.motion.y <= 1.5) {
                    spec0 = r_c.bounced;
                }
                // No transmitted hit has motion over sky. Keep the transmission
                // key in w, and use xyz for the reflected path's length, normal
                // and surface key. The first sample supplies the frame's guide.
                if (r_c.guide.x > 0.0 && motion_len() >= w * h) {
                    motion_store(pix, vec4<f32>(f.hit.t + r_c.guide.x, r_c.guide.yz, motion_load(pix).w));
                }
                // A parallel slab may move while the transmitted surface stands still.
                // Only moving *bent* refraction invalidates the builtin surface history.
                // The output guides see their own reflection: track/judge compare its
                // actual light, even for a stationary bright strip under a clocked normal.
                let bent_pane = (chain_flags & CHAIN_BENT_GLASS) != 0u;
                let moving_pane = (chain_flags & CHAIN_MOVING_GLASS) != 0u;
                let changing_pane = moving_pane || (chain_flags & CHAIN_CLOCK_GLASS) != 0u;
                anim = bent_pane && changing_pane;
                if (P.motion.y > 1.5) {
                    // Joint reconstruction also accumulates the reflected overlay itself.
                    anim = anim || moving_pane || r_c.moving;
                }
            } else {
                d = transpose(c.xf) * d;
            }
            hit = c.seen;
        }
    }
    let ir_active = ireuse_on();
    var ir_eligible = false;
    var ir_has_hit = false;
    var ir_c_self = 0.0;
    var ir_dist1 = 0.0;
    var ir_n1 = vec3<f32>(0.0);
    var ir_ng1 = vec3<f32>(0.0);
    var ir_fdiff = vec3<f32>(0.0);
    var ir_fdiff_lum = 0.0;
    var ir_w0 = 0.0;
    var ir_thr_after0 = vec3<f32>(0.0);
    var ir_x2 = vec3<f32>(0.0);
    var ir_n2 = vec3<f32>(0.0);
    var ir_l2 = vec3<f32>(0.0);
    var ir_withheld = vec3<f32>(0.0);
    for (var depth = 0u; depth <= last; depth++) {
        cur_depth = depth;
        if (!LIVE || depth > 0u) {
            // A diffuse draw can reach the very same sheet as a
            // specular one. Test cutouts on both paired segments.
            let saved_path = mirror_path;
            if (has(F_MASKED) && image_p0 > 0.0 && depth <= 2u) { mirror_path = true; }
            hit = trace(o, d, INF, TRACE_CLOSEST);
            mirror_path = saved_path;
        }
        // Ray tracing off: the camera ray above was the last one traced for this pixel.
        if (depth == 0u) { rays_off = LIVE && P.jitter.z > 0.5; }
        if (has(F_FOG) && P.fog.x > 0.0) {
            // Height fog on every segment (attenuation + ambient inscattering); lit volumetric scattering on camera rays.
            // (The fog's start distance and its volumetric range are the camera's: behind a mirror chain, what is
            // left of them after the way to its last mirror.)
            let t0 = select(0.0, max(P.fog.w - way, 0.0), depth == 0u);
            let t1 = select(hit.t, 2.0e4, hit.tri == 0xffffffffu);
            // Inside the volumetric range (camera rays) the medium is denser by the extinction scale (UE).
            var od = fog_depth(o, d, t0, t1);
            var tv = t1;
            var trv = 1.0;
            if (has(F_VOLUME) && depth == 0u && P.vol.x > 0.0) {
                tv = select(t1, min(t1, max(P.vol2.w - way, 0.0)), P.vol2.w > 0.0);
                let odv = fog_depth(o, d, t0, max(tv, t0));
                od += odv * (P.vol.z - 1.0);
                trv = exp(-odv * P.vol.z);
            }
            let tr = max(exp(-od), 1.0 - P.fog_color.w);
            // Interleaved over 8x4 tiles (one SIMD group each, so skipped tiles really idle), rotating per sample:
            // a quarter of the pixels at 4x weight; the low-frequency fog converges in the accumulation.
            // (Not where the live frame keeps this light in a volume of its own, `fog_apart`: it is the air's, before
            // the sky as before a wall, and no surface's albedo is taken out of it.)
            if (has(F_VOLUME) && depth == 0u && P.vol.x > 0.0 && !fog_apart() && (((gid.x >> 3u) + 2u * (gid.y >> 2u) + pcg(P.size.z)) & VOL_RATE_MASK) == 0u) {
                // Firefly clamp: a fog point next to a bright sign is rare and huge; haze is a few nits.
                var fs = f32(VOL_RATE_MASK + 1u) * fog_scatter(o, d, t0, max(tv, t0), trv, rng_dim(D_FOG));
                let fl = luminance(fs);
                let fmax = 0.02 * clamp_v;
                if (fl > fmax) { fs *= fmax / fl; }
                radiance += thr * fs;
            }
            let ambient = thr * (1.0 - tr) * P.fog_color.rgb;
            radiance += ambient;
            // Live: the camera ray's fog light is light the camera sees directly, not the surface's (as its haze
            // below): it joins the emission signal, unfiltered, and is not divided by the surface's albedo.
            if (depth == 0u) { e0 += ambient; }
            thr *= tr;
        }
        if (has(F_AERIAL) && hit.tri != 0xffffffffu) {
            let ta = aerial_tr(o, d, hit.t);
            let haze = thr * (1.0 - ta) * aerial_light(d);
            radiance += haze;
            // Live: the camera ray's haze is light the camera sees directly, not the surface's: it joins the emission
            // signal (left out of the diffuse one, which the denoiser divides by the albedo).
            if (depth == 0u) { e0 += haze; }
            thr *= ta;
        }
        // Live media are composited after the trace (media_composite); past the camera ray, homogeneous ones (water)
        // attenuate and light the path here. Offline paths track every medium.
        // (The segment a mirror chain's last mirror shows is one of those.)
        if (LIVE && has(F_HMEDIA) && (depth > 0u || (has_chain_room() && chain > 0u))) {
            let mh = media_homogeneous(o, d, select(hit.t, 1.0e30, hit.tri == 0xffffffffu), true, rng_sub(rng_dim(D_MEDIA), 1u));
            radiance += thr * mh.light;
            thr *= mh.tr;
        }
        if (!LIVE && has(F_MEDIA) && P.time.w > 0.5) {
            // Media on this segment: emission on the way; a real collision scatters the path there.
            let tk = media_track(o, d, select(hit.t, 1.0e30, hit.tri == 0xffffffffu), rng_dim(D_MEDIA));
            radiance += thr * tk.emission;
            if (tk.t >= 0.0) {
                let x = o + d * tk.t;
                thr *= tk.albedo;
                if (depth == 0u) {
                    first_t = tk.t;
                    albedo = tk.albedo;
                    normal = -d;
                }
                var c = thr * phase_direct(x, d, tk.g, rng_dim(D_VOL_LIGHT));
                if (depth > 0u && !straight) {
                    let lum = luminance(c);
                    if (lum > clamp_v) { c *= clamp_v / lum; }
                }
                radiance += c;
                if (depth == last) { break; }
                let nd = sample_hg(d, tk.g);
                last_pdf = hg_phase(tk.g, dot(nd, d));
                specular_bounce = false;
                behind_glass = false;
                bent = false;
                straight = false;
                mirror_path = false;
                delta_path = false;
                cone_w += cone_a * tk.t;
                cone_a += 2.0;
                if (depth >= P.counts.w) {
                    let q = min(max(thr.x, max(thr.y, thr.z)), 0.95);
                    if (rng1(rng_dim(D_RR)) > q) { break; }
                    thr /= q;
                }
                o = x;
                d = nd;
                continue;
            }
        }
        if (hit.tri == 0xffffffffu) {
            var c = thr * sky_mis(d, select(0.0, last_pdf, depth > 0u && !bent));
            if (depth > 1u && !straight) {
                let lum = luminance(c);
                if (lum > clamp_v) { c *= clamp_v / lum; }
            }
            if (depth == 0u) { e0 += c; }
            if (depth == 1u && spec_lobe) { spec_t = 1.0e4; }
            radiance += c;
            break;
        }
        let width = cone_w + cone_a * hit.t;
        if (depth == 1u && image_p0 > 0.0 && !image_matches(chain_at(pix), hit)) { image_p0 = 0.0; }
        // Evaluate the candidate sheet and lamp at the image's material
        // detail. Restore the sampled path for all other lighting.
        let saved_path = mirror_path;
        if (!mirror_path && image_p0 > 0.0 && (depth == 1u || (depth == 2u && image_entry(hit) < P.counts.y))) {
            mirror_path = true;
        }
        let s = surface(o, d, hit, width);
        mirror_path = saved_path;
        if (depth == 1u && image_p0 > 0.0 && !image_sheet(s)) { image_p0 = 0.0; }
        if (depth == 0u) {
            // (Behind mirrors: where the pixel sees it, the whole way along the camera ray, its normal turned.)
            first_t = way + hit.t;
            if (has(F_LISTS)) {
                // (Where the hit was the previous frame: the first pass's motion vector.)
                var before = s.p;
                if (has_chain_room() && chain > 0u) {
                    if ((chain_flags & CHAIN_GLASS) == 0u || (chain_flags & CHAIN_BENT_GLASS) != 0u) { before = cr.o + cr.d * first_t; }
                }
                if (LIVE && motion_len() >= w * h) { before += motion_load(pix).xyz; }
                lt_list_start(before);
            }
            albedo = select(s.base, s.emissive / max(max(s.emissive.r, max(s.emissive.g, s.emissive.b)), 1e-6), s.card);
            normal = s.n;
            // A clocked normal can be stationary or move by a fraction of the
            // lobe width. Use its measured change below for a transmitted surface,
            // keeping the unconditional reactive flag for animated emission.
            let pane_lit = P.motion.y > 1.5 && (chain_flags & CHAIN_GLASS) != 0u;
            if (pane_lit && s.roughness < MIRROR_ROUGHNESS) {
                // For local ray sharing the lobe must be narrow on both
                // the surface and its normal map. A single texel tipped
                // toward grazing does not make the whole footprint grazing.
                let nov_max = max(dot(s.n, -d), dot(s.ng, -d));
                // Off axis, the largest angular step per pixel is the image
                // plane pitch divided by the unnormalized ray length.
                let pitch = 2.0 * P.cam_pos.w * dot(P.cam_fwd.xyz, cr.d) / f32(h);
                narrow_pane = narrow_pane_lobe(s.roughness, nov_max, pitch);
            }
            anim = anim || (s.anim && (!pane_lit || any(s.emissive > vec3<f32>(0.0))));
            // (What an edit or the clock has changed of what shows here since the frame before: the first sample's to say.)
            if (LIVE && s.past && P.misc.w < 0.5) { changed = max(changed, shown_change(s, o, d, hit, width)); }
            rough0 = s.roughness;
        }
        if (depth == 1u && spec_lobe) {
            spec_t = hit.t;
            // An edited emitter still has a surface when its new radiance
            // is zero. Report the edit even when this path returned black.
            if (has(F_GLASS) && P.motion.y > 1.5 && (chain_flags & CHAIN_GLASS) != 0u &&
                rough0 < MIRROR_ROUGHNESS && (s.anim || s.past) && pane_edit(hit, s.past)) { changed = 1.0; }
        }
        // Emission (one-sided for rect light cards)
        if (any(s.emissive > vec3<f32>(0.0)) && (s.front || !s.card)) {
            var wgt = 1.0;
            // Behind glass an emitter counts in full: shadow rays toward emitters stop at glass (emitter_tr).
            if (depth > 0u && !specular_bounce && !behind_glass) {
                if (depth == 2u && image_p0 > 0.0) {
                    // Without support from the image, keep the complete hit.
                    wgt = 1.0 - image_hit_share(chain_at(pix), hit, refl_l, d, image_p0, last_pdf);
                } else {
                    wgt = emit_mis(hit, d, last_pdf);
                }
            }
            var c = thr * s.emissive * wgt;
            if (depth > 1u && !straight) {
                let lum = luminance(c);
                if (lum > clamp_v) { c *= clamp_v / lum; }
            }
            // Past a clear chain even a very smooth transmitted surface draws a
            // random lobe. Its emitter belongs to that lobe's resolve, never also
            // to the deterministic pane overlay.
            let resolved_pane = P.motion.y > 1.5 && (chain_flags & CHAIN_GLASS) != 0u;
            if (depth == 0u || (LIVE && P.motion.y > 0.5 && delta_path && !resolved_pane)) { e0 += c; }
            radiance += c;
        }
        if (s.card) { break; }
        if (depth > 0u && (chain_flags & CHAIN_GLASS) != 0u && pane_emission_only(s)) { break; }
        // A ray returning to glass may scatter again only within the
        // original budget. It can still see light through a clear sheet.
        // Take that straight path at its actual transmission, avoiding
        // another random reflection or a singular highlight at the sheet.
        if (has(F_GLASS) && depth > 0u && (chain_flags & CHAIN_GLASS) != 0u && s.transmission > 0.0) {
            let budget = P.counts.z - min(chain, P.counts.z);
            if (depth >= budget && depth < last && s.thin && glass_chain_alone(s)) {
                let f = fresnel_dielectric_thin(max(dot(s.n, -d), 1e-4), s.ior);
                thr *= s.base * (s.transmission * (1.0 - s.metallic) * (1.0 - f));
                if (all(thr <= vec3<f32>(0.0))) { break; }
                behind_glass = true;
                cone_w = width;
                cone_a += 2.0 * s.roughness * s.roughness;
                o = offset_origin(s.p, -s.ng);
                continue;
            }
            last = min(last, max(depth, budget));
        }
        @if(!last_direct && !last_sun) if (depth == last) { break; }
        @if(last_sun && !last_direct) if (depth == last) {
            // gpu.rs `KernelSwitches::last_sun`: the last vertex's light from the directional lights alone.
            // (Or what a mirror chain shows, the chain having taken the path's bounces.)
            if (depth > 0u || chain > 0u) {
                var dz = thr * sun_light(s, lobes(s, max(dot(s.n, -d), 1e-4)), -d);
                let lum = luminance(dz);
                if (lum > clamp_v && !straight) { dz *= clamp_v / lum; }
                radiance += dz;
            }
            break;
        }
        @if(last_direct) if (depth == last) {
            // gpu.rs `KernelSwitches::last_direct`: the last vertex's direct light.
            // (Or what a mirror chain shows, the chain having taken the path's bounces.)
            if (depth > 0u || chain > 0u) {
                var dz = thr * direct_light(s, lobes(s, max(dot(s.n, -d), 1e-4)), -d);
                let lum = luminance(dz);
                if (lum > clamp_v && !straight) { dz *= clamp_v / lum; }
                radiance += dz;
            }
            break;
        }
        // Live: the path ends in the radiance cache at its first bounce (`cache_end`).
        if (cache_on() && depth >= 1u && !(has(F_GLASS) && s.transmission > 0.0)) {
            let adapt_fin = adaptive_finish_on();
            var hit_light = spec_lobe && rough0 < 0.4 && depth == 1u;
            var e_pre = vec4<f32>(0.0);
            var have_e = false;
            if (adapt_fin && hit_light && rough0 >= 0.24 && !through0) {
                let a0 = rough0 * rough0;
                let spec_fp = width + 2.0 * hit.t * a0 * inverseSqrt(max(2.0 - a0 * a0, 1.0));
                let cell0 = exp2(floor(cache_raw_lvl(s.p)));
                if (spec_fp >= 0.90 * cell0) {
                    let e_tot = cache_get_cone(s, false, spec_fp);
                    if (e_tot.w >= CACHE_WARM) {
                        hit_light = false;
                        e_pre = e_tot;
                        have_e = true;
                    }
                }
            }
            let train_seq = select(pcg(P.size.z), ((P.size.z >> 4u) + (P.size.z & 15u)) * 3u, cache_adaptive());
            let train = (((gid.x >> 3u) + 3u * (gid.y >> 2u) + train_seq) & CACHE_TRAIN_MASK) == 0u;
            @if(merged) { radiance += cache_end(s, d, vec2<f32>(width, cone_a), thr, depth, train, hit_light, straight, e_pre, have_e); }
            @if(!merged) {
                // Here only what a warm voxel holds; a pixel with more to trace is left for `finish`.
                let fast_b = fast_bounce_on();
                var e = e_pre;
                if (!have_e) {
                    if (fast_b && (!spec_lobe || rough0 >= 0.4)) {
                        e = cache_get_stochastic(s, hit_light, width, rng_sub(rng_dim(D_CACHE), 0x40000001u));
                    } else {
                        e = cache_get_cone(s, hit_light, width);
                    }
                }
                let later = hit_light || e.w < CACHE_WARM;
                if (ir_eligible && depth == 1u && !spec_lobe && later) {
                    // Cold voxels (`e.w < CACHE_WARM`) stay on `finish`'s direct path so noisy 1-sample cache estimates
                    // never enter reservoir target weights.
                    ir_eligible = false;
                }
                if (later || train) {
                    let def_idx = atomicAdd(&deferred.n, 1u);
                    let at = def_idx * DEFERRED_VECS;
                    if (at + DEFERRED_VECS <= arrayLength(&deferred.recs)) {
                        let warm_surf = adapt_fin && later && e.w >= CACHE_WARM;
                        let part_or_front = select(hit.part, select(0u, 1u, s.front), warm_surf);
                        let fl = (min(depth, 63u) << 8u) | (part_or_front << 16u) | select(0u, DF_WARM_SURF, warm_surf)
                            | select(0u, DF_TRAIN, train) | select(0u, DF_OUT, later) | select(0u, DF_HIT_LIGHT, hit_light) | select(0u, DF_STRAIGHT, straight)
                            | select(0u, DF_MIRROR, mirror_path) | select(0u, DF_RESOLVE, resolve_on() && !through0 && !glass0) | select(0u, DF_REFL_RAY, refl_pdf > 0.0)
                            | select(0u, DF_JRESOLVE, jspec_on() && !through0 && !glass0 && !coat0 && rough0 < 0.55);
                        var lt = 0u;
                        if (has(F_LISTS) && lt_list_n > 0u) { lt = lt_list + lt_list_n; }
                        deferred.recs[at + 2u] = bitcast<vec4<u32>>(vec4<f32>(s.p, width));
                        deferred.recs[at + 3u] = bitcast<vec4<u32>>(vec4<f32>(d, cone_a));
                        if (warm_surf) {
                            let ec_cl = min(e.rgb, vec3<f32>(6.0e4));
                            let th_cl = min(thr, vec3<f32>(6.0e4));
                            let rw_cl = min(refl_w, vec3<f32>(6.0e4));
                            let bs_cl = min(s.base, vec3<f32>(6.0e4));
                            deferred.recs[at] = vec4<u32>(pix, fl, lt, bitcast<u32>(dir_pack(s.n)));
                            deferred.recs[at + 1u] = vec4<u32>(
                                bitcast<u32>(dir_pack(s.ng)),
                                pack2x16float(vec2<f32>(s.roughness, s.metallic)),
                                pack2x16float(bs_cl.xy),
                                pack2x16float(vec2<f32>(bs_cl.z, s.specular))
                            );
                            deferred.recs[at + 4u] = vec4<u32>(
                                pack2x16float(vec2<f32>(s.coat, max(s.coat_rough, 0.02))),
                                pack2x16float(ec_cl.xy),
                                pack2x16float(vec2<f32>(ec_cl.z, min(k_spec.x, 6.0e4))),
                                pack2x16float(min(k_spec.yz, vec2<f32>(6.0e4)))
                            );
                            deferred.recs[at + 5u] = vec4<u32>(
                                pack2x16float(th_cl.xy),
                                pack2x16float(vec2<f32>(th_cl.z, rw_cl.x)),
                                pack2x16float(rw_cl.yz),
                                0u
                            );
                        } else {
                            deferred.recs[at] = vec4<u32>(pix, fl, lt, select(select(0u, 1u, s.front), hit.tri, later));
                            deferred.recs[at + 1u] = select(
                                bitcast<vec4<u32>>(vec4<f32>(s.n, s.roughness)),
                                vec4<u32>(hit.inst, bitcast<u32>(hit.u), bitcast<u32>(hit.v), bitcast<u32>(k_spec.x)),
                                vec4<bool>(later)
                            );
                            deferred.recs[at + 4u] = bitcast<vec4<u32>>(select(vec4<f32>(s.ng, s.metallic), vec4<f32>(thr, k_spec.y), vec4<bool>(later)));
                            deferred.recs[at + 5u] = bitcast<vec4<u32>>(select(vec4<f32>(s.base, s.specular), vec4<f32>(refl_w, k_spec.z), vec4<bool>(later)));
                        }
                    }
                }
                if (!later) {
                    let nov1 = max(dot(s.n, -d), 1e-4);
                    var refl1: vec3<f32>;
                    if (fast_b) {
                        refl1 = fast_cache_reflectance(s, nov1);
                    } else {
                        refl1 = cache_reflectance(lobes(s, nov1));
                    }
                    let l2_base = refl1 * e.rgb;
                    var c = thr * l2_base;
                    var c_scale = 1.0;
                    let lum = luminance(c);
                    if (lum > clamp_v && !straight) { c_scale = clamp_v / lum; c *= c_scale; }
                    radiance += c;
                    if (ir_eligible && depth == 1u) {
                        if (ir_c_self > 0.0 && ir_w0 > 0.0) {
                            let tr_seg1 = select(vec3<f32>(1.0), thr / max(ir_thr_after0, vec3<f32>(1e-12)), ir_thr_after0 > vec3<f32>(1e-12));
                            let l2_cand = tr_seg1 * l2_base * c_scale;
                            if (!non_finite(l2_cand) && any(l2_cand > vec3<f32>(0.0))) {
                                ir_has_hit = true;
                                ir_x2 = s.p;
                                ir_n2 = s.ng;
                                ir_l2 = l2_cand;
                            }
                        }
                        ir_withheld = c * (vec3<f32>(1.0) - k_spec);
                    }
                }
            }
            break;
        }

        let v = -d;
        let nov = max(dot(s.n, v), 1e-4);
        let lb = path_lobes(s, nov, depth == 0u && (chain_flags & CHAIN_GLASS) != 0u);
        var proposed_image = false;
        if (depth == 0u && chain == 0u && s.transmission <= 0.0 && lb.coat <= 0.0 && image_guide_on(s.roughness, lb.e_spec)) {
            proposed_image = image_guide(chain_at(pix), s, v).alpha > 0.0;
            saved_guide = true;
        }
        image_masks = has(F_MASKED) && approx(A_CUTOUT_PATHS) && proposed_image;
        if (apart && depth == 0u) {
            dl_part = DL_REST;
            if (P.misc.w < 0.5) { surf_store(pix, s, thr, chain, image_masks); }
        }
        if (depth == 1u && image_p0 > 0.0) { dl_part = DL_IMAGE; }
        pane_punctual = LIVE && P.motion.y > 1.5 && depth == 0u && (chain_flags & CHAIN_GLASS) != 0u
            && s.roughness < MIRROR_ROUGHNESS && !media_shadows();
        var dl = thr * direct_light(s, lb, v);
        image_masks = false;
        pane_punctual = false;
        dl_part = DL_ALL;
        if (proposed_image) {
            let image = image_load(chain_at(pix));
            dl += thr * image_light(chain_at(pix), image, s, lb, v, vec2<f32>(width, cone_a + 2.0 * s.roughness * s.roughness));
            cur_depth = 0u;
            mirror_path = false;
        }
        if (depth > 0u && !straight) {
            let lum = luminance(dl);
            if (lum > clamp_v) { dl *= clamp_v / lum; }
        }
        radiance += dl;
        // Live: the deterministic direct light leaves the radiance (and its specular part the specular) for a signal of
        // its own, written here so nothing more stays live through the path. It carries the transmittance to the camera
        // (fog, media) as the radiance did: left out, the diffuse signal's clamp at 0 dropped the attenuation.
        if (LIVE && depth == 0u && direct_len() >= P.size.x * P.size.y && !non_finite(dl_det) && !non_finite(dl_det_spec)) {
            radiance -= thr * dl_det;
            dl_spec = max(dl_spec - dl_det_spec, vec3<f32>(0.0));
            let w_tag = select(dl_sun_tag, select(f32(lt_fb), f32(LT_NONE) + dl_sun_tag, lt_fb == LT_NONE), has(F_LISTS));
            if (P.misc.w < 0.5) { direct_store(gid.y * P.size.x + gid.x, vec4<f32>(thr * dl_det, w_tag)); }
        }

        let l = sample_bsdf(s, lb, v);
        // Through smooth glass: a delta lobe (weight tint / its sampling share, no MIS: what lies behind counts in full).
        // Rough glass's transmission has a density like any lobe. Either way the live viewport files the light with
        // the specular, like a reflection.
        let through = has(F_GLASS) && sampled_trans && !lb.rough_t;
        // The image only competes on reflection. A rough transmitted path
        // keeps its ordinary mesh sample and emitter-hit MIS.
        if (depth == 1u && sampled_trans) { image_p0 = 0.0; }
        var pdf = 0.0;
        var wgt = lb.tint / max(lb.p_trans, 1e-6);
        if (through) {
            split_frac = vec3<f32>(1.0);
        } else if (depth == 1u && image_p0 > 0.0) {
            let reflection = image_reflection(s, lb, v, l);
            pdf = reflection.y;
            wgt = vec3<f32>(reflection.x / max(pdf, 1e-20));
        } else {
            pdf = pdf_bsdf(s, lb, v, l);
            wgt = eval_bsdf(s, lb, v, l) / max(pdf, 1e-20);
        }
        if (depth == 0u) {
            if (proposed_image) { image_p0 = pdf; refl_l = l; }
            spec0 += thr * dl_spec;
            k_spec = split_frac;
            rad0 = radiance;
            split = true;
            spec_lobe = sampled_spec || sampled_trans;
            through0 = through;
            coat0 = has(F_COAT) && lb.coat > 0.0;
            glass0 = has(F_GLASS) && s.transmission > 0.0;
            refl_e = lb.e_spec;
            if (LIVE && P.motion.y > 0.5) {
                // MetalFX takes the directional reflectances of the layered BSDF, including glass and coat.
                guide_diffuse = lb.diffuse * lb.kd * (1.0 - lb.e_coat);
                refl_e = cache_reflectance(lb) - guide_diffuse;
                if (has(F_GLASS)) { guide_glass = vec2<f32>(s.transmission * (1.0 - s.metallic), lb.eta); }
            }
            if (sampled_spec && !through && lb.coat <= 0.0) {
                refl_l = l;
                refl_pdf = pdf_spec(s, lb, v, l);
                refl_w = wgt;
                // The receiver supplies the transmission for both resolves.
                // Strip it from each shared ray, also the contribution deferred
                // to finish(). Keep blocked channels zero through its f16 pack.
                if (has(F_GLASS) && (chain_flags & CHAIN_GLASS) != 0u && (resolve_on() || jspec_on())) {
                    let transmission = chain_load(pix, chain).weight;
                    refl_w = select(refl_w * transmission, vec3<f32>(0.0), transmission < vec3<f32>(PANE_CHANNEL_FLOOR));
                }
            }
            if (ir_active && !rays_off && chain == 0u && P.cam_right.w <= 0.0 && !s.card && !glass0 && hit.t > 1e-4) {
                let p_diff = (1.0 - lb.p_coat - lb.p_trans) * (1.0 - lb.p_spec);
                var kd0 = lb.diffuse * lb.kd;
                if (has(F_COAT) && lb.coat > 0.0) { kd0 *= 1.0 - lb.e_coat; }
                let fd0 = thr * kd0;
                let fdl0 = luminance(fd0);
                if (p_diff > 0.15 && fdl0 > 1e-4 && !non_finite(fd0)) {
                    ir_eligible = true;
                    ir_dist1 = hit.t;
                    ir_n1 = s.n;
                    ir_ng1 = s.ng;
                    ir_fdiff = fd0;
                    ir_fdiff_lum = fdl0;
                    if (!spec_lobe && !through) {
                        ir_c_self = 1.0;
                        let nol0 = dot(s.n, l);
                        if (nol0 > 1e-4 && dot(s.ng, l) > 1e-4 && any(wgt > vec3<f32>(0.0))) {
                            ir_w0 = PI / nol0;
                        }
                    }
                }
            }
        }
        if ((!through && pdf <= 0.0) || all(wgt <= vec3<f32>(0.0))) { break; }
        thr *= wgt;
        if (through && dot(l, s.ng) < 0.0) {
            behind_glass = true;
            if (!s.thin) { bent = !bent; }
        } else if (through) {
            // (A refracted direction the geometric normal keeps on this side: a specular vertex.)
            last_pdf = 0.0;
            specular_bounce = true;
            behind_glass = false;
            bent = false;
        } else {
            last_pdf = pdf;
            specular_bounce = false;
            behind_glass = false;
            bent = false;
        }
        straight = straight && through;
        cone_w = width;
        cone_a += 2.0 * s.roughness * s.roughness;
        mirror_path = (depth == 0u || mirror_path) && s.roughness < MIRROR_ROUGHNESS && (sampled_spec || sampled_trans);
        delta_path = delta_path && s.roughness < DELTA_ROUGHNESS && (sampled_spec || sampled_trans);
        if (fast_bounce_on() && depth == 0u && !spec_lobe && !through && !mirror_path) {
            let thr_m = max(thr.x, max(thr.y, thr.z));
            if (thr_m < 0.10) {
                let train_seq0 = select(pcg(P.size.z), ((P.size.z >> 4u) + (P.size.z & 15u)) * 3u, cache_adaptive());
                let on_train = cache_on() && (((gid.x >> 3u) + 3u * (gid.y >> 2u) + train_seq0) & CACHE_TRAIN_MASK) == 0u;
                if (!on_train) {
                    let q_b = max(thr_m * 10.0, 0.25);
                    if (rng1(rng_sub(rng_dim(D_RR), 0x31u)) > q_b) {
                        ir_w0 = 0.0;
                        break;
                    }
                    thr /= q_b;
                    ir_w0 /= q_b;
                }
            }
        }
        if (depth >= P.counts.w) {
            let q = min(max(thr.x, max(thr.y, thr.z)), 0.95);
            if (rng1(rng_dim(D_RR)) > q) {
                if (depth == 0u) { ir_w0 = 0.0; }
                break;
            }
            thr /= q;
            if (depth == 0u) { ir_w0 /= q; }
        }
        if (depth == 0u && ir_w0 > 0.0) { ir_thr_after0 = thr; }
        o = offset_origin(s.p, select(s.ng, -s.ng, dot(l, s.ng) < 0.0));
        d = l;
    }

    if (has_chain_room() && chain > 0u) {
        // Behind a mirror or glass chain, what the surface shown left for the passes after is as the pixel sees it: its
        // normal and its specular ray turned by a mirror chain, its albedo under the chain's weight. (Read again here:
        // nothing of the chain is kept through the loop but its length and its way.)
        let c = chain_load(pix, chain);
        albedo *= c.weight;
        if ((c.flags & CHAIN_GLASS) == 0u) {
            normal = c.xf * normal;
            refl_l = c.xf * refl_l;
        }
        if (P.motion.y > 0.5 || (c.flags & CHAIN_GLASS) != 0u) {
            guide_diffuse *= c.weight;
            refl_e *= c.weight;
        }
    }
    // Integer tests: Metal's fast-math folds `x != x` away, so float NaN checks are unreliable.
    if (non_finite(radiance)) { radiance = vec3<f32>(0.0); }
    if (non_finite(albedo)) { albedo = vec3<f32>(0.0); }
    if (non_finite(normal)) { normal = vec3<f32>(0.0, 1.0, 0.0); }
    if (non_finite(vec3<f32>(first_t))) { first_t = 0.0; }
    if (LIVE) {
        if (non_finite(e0)) { e0 = vec3<f32>(0.0); }
        var spec = spec0;
        // With the reflection resolve, the sampled ray's specular share is left out of both signals: the resolve
        // estimates the whole specular integral from the neighbourhood's specular-lobe rays. Its diffuse share stays.
        let resolve = resolve_on() && split && !through0 && !glass0;
        let j_resolve = jspec_on() && split && !through0 && !glass0 && !coat0 && rough0 < 0.55;
        var dropped = vec3<f32>(0.0);
        if (split) {
            if (resolve || j_resolve) { dropped = (radiance - rad0) * k_spec; } else { spec += (radiance - rad0) * k_spec; }
        }
        if (non_finite(spec)) { spec = vec3<f32>(0.0); }
        if (non_finite(dropped)) { dropped = vec3<f32>(0.0); }
        if (non_finite(ir_withheld)) { ir_withheld = vec3<f32>(0.0); }
        spec = clamp(spec, vec3<f32>(0.0), max(radiance - e0, vec3<f32>(0.0)));
        let diff = max(radiance - e0 - spec - dropped - ir_withheld, vec3<f32>(0.0));
        if (ir_active) {
            let cs_at = ireuse_cand_slot(pix);
            if (ir_eligible) {
                res_store(cs_at + 2u, vec4<f32>(ir_dist1, dir_pack(ir_n1), select(ir_fdiff_lum, -ir_fdiff_lum, anim), ir_c_self));
                res_store(cs_at + 3u, vec4<f32>(ir_fdiff, dir_pack(ir_ng1)));
                if (ir_has_hit && ir_w0 > 0.0) {
                    res_store(cs_at, vec4<f32>(ir_x2, -(dir_pack(ir_n2) + 1.0)));
                    res_store(cs_at + 1u, vec4<f32>(ir_l2, ir_w0));
                } else {
                    res_store(cs_at, vec4<f32>(0.0));
                    res_store(cs_at + 1u, vec4<f32>(0.0));
                }
            } else {
                res_store(cs_at + 2u, vec4<f32>(0.0));
                res_store(ireuse_hist_slot((P.ltile2.w >> 1u) & 1u, pix) + 2u, vec4<f32>(0.0));
            }
        }
        if (P.motion.y > 0.5 && P.misc.w < 0.5 && resolve_bound()) {
            // The reconstruction consumes the noisy path itself. Its material guides reuse the idle ray slots.
            refl_store(pix * 2u, vec4<f32>(guide_diffuse, guide_glass.x));
            refl_store(pix * 2u + 1u, vec4<f32>(refl_e, guide_glass.y));
            if (j_resolve) {
                var li = vec3<f32>(0.0);
                if (refl_pdf > 0.0) {
                    li = ray_incident(radiance - rad0, refl_w, chain_flags);
                } else {
                    li = dropped;
                }
                if (non_finite(li)) { li = vec3<f32>(0.0); }
                let ja = jspec_at(pix);
                res_store(ja, vec4<f32>(li, select(-1.0, min(refl_pdf, 1e6), refl_pdf > 0.0)));
                // A negative depth marks a guide hit written for this
                // very sample. jspec_none clears it before every path.
                let guide_depth = select(first_t, -first_t, saved_guide);
                res_store(ja + 1u, vec4<f32>(guide_depth, dir_pack(normal), dir_pack(select(vec3<f32>(0.0, 0.0, 1.0), refl_l, refl_pdf > 0.0)), spec_t));
            }
        } else if (resolve_bound() && P.misc.w < 0.5) {
            // Radiance along the specular ray: what the path gathered after it, over the ray's weight.
            var li = vec3<f32>(0.0);
            if (resolve && refl_pdf > 0.0) {
                li = ray_incident(radiance - rad0, refl_w, chain_flags);
            }
            if (non_finite(li)) { li = vec3<f32>(0.0); }
            // A sample that took the diffuse lobe leaves its specular share (dropped) for the resolve to return when no
            // specular-lobe ray around it can stand in (w = -1 marks it).
            if (resolve && !(refl_pdf > 0.0)) { li = dropped; }
            refl_store(pix * 2u, vec4<f32>(li, select(select(0.0, -1.0, resolve), min(refl_pdf, 1e6), resolve && refl_pdf > 0.0)));
            refl_store(pix * 2u + 1u, vec4<f32>(select(vec3<f32>(0.0), refl_e, resolve), bitcast<f32>(oct_enc(select(vec3<f32>(0.0, 0.0, 1.0), refl_l, refl_pdf > 0.0)))));
        }
        // misc.w = index of this sample within the frame: the first one also writes the g-buffer.
        if (P.misc.w < 0.5) {
            // normal.w: no medium before the hit (`media_composite` writes it where there is one).
            // albedo.w: 1.0 static, 1.25 stationary bent-glass refraction (clamped only during camera motion), 2.0 animated;
            // and with it a sixteenth of the share of what shows here that is other than in the frame before
            // (`shown_change`; live.wgsl `compose` reads it).
            let jit = 0.5;
            let bent_glass = (chain_flags & CHAIN_BENT_GLASS) != 0u;
            let anim_tag = select(select(1.0, 1.25, bent_glass), 2.0, anim) + min(changed, 0.996) * 0.0625;
            // In a raw frame the sign marks a pane over a lit surface or sky for rc_joint_inputs.
            // The light behind the pane needs denoising even when the reflection is brighter.
            let mixed = P.motion.y > 1.5 && (split || first_t == 0.0) && (chain_flags & CHAIN_GLASS) != 0u;
            let pane_tag = anim_tag + select(0.0, NARROW_PANE_FLAG, narrow_pane);
            accum[pix] = Pixel(vec4<f32>(diff, first_t), vec4<f32>(albedo, select(anim_tag, -pane_tag, mixed)), vec4<f32>(normal, jit), vec4<f32>(e0, rough0), vec4<f32>(spec, spec_t));
        } else {
            var px = accum[pix];
            px.color = vec4<f32>(px.color.rgb + diff, px.color.w);
            px.emit = vec4<f32>(px.emit.rgb + e0, px.emit.w);
            px.spec = vec4<f32>(px.spec.rgb + spec, px.spec.w);
            accum[pix] = px;
        }
        return;
    }
    var px = accum[pix];
    px.color += vec4<f32>(radiance, 1.0);
    let lum = luminance(radiance);
    px.albedo += vec4<f32>(albedo, lum);
    px.normal += vec4<f32>(normal, lum * lum);
    // `render --signals` (P.motion.y, a live-only lane otherwise): what the camera ray saw directly and the specular
    // share at the camera hit, split as the live denoiser splits them (no reflection resolve), in the slots only live
    // renders use. The diffuse signal is the rest.
    if (P.motion.y > 0.5) {
        var sp = spec0;
        if (split) { sp += (radiance - rad0) * k_spec; }
        let em = select(e0, vec3<f32>(0.0), non_finite(e0));
        sp = select(clamp(sp, vec3<f32>(0.0), max(radiance - em, vec3<f32>(0.0))), vec3<f32>(0.0), non_finite(sp));
        px.emit += vec4<f32>(em, 0.0);
        px.spec += vec4<f32>(sp, 0.0);
    }
    accum[pix] = px;
}
