use super::*;

/// Emitters in a section that is not its mesh's first, close before a wall: the wall beside two of them is lit as
/// by the same triangles a mesh each (the same rays: the two pictures are one). A light sample is told its emitter's section, whose row has the material that emits; a surface's own ray
/// that meets one finds it in that section.
#[test]
fn emitters_in_a_meshs_second_section_light_as_meshes_of_their_own() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let (mut one, mut each) = match (open(&emitters_world(false)), open(&emitters_world(true))) {
        (Ok(a), Ok(b)) => (a, b),
        (Err(e), _) | (_, Err(e)) => return eprintln!("skipped: {e}"),
    };
    let e = &one.sc.tables.emitter_tris;
    assert!(e.len() == 3 && e.iter().all(|e| e.inst != crate::NO_INST && e.part == 1), "the mesh's three emitters, of its second section");
    let (pa, pb) = (picture(&mut one, 96), picture(&mut each, 96));
    for region in BESIDE_EMITTERS {
        let (a, b) = (region_mean(&pa, region), region_mean(&pb, region));
        assert!(b > 30.0 && (a / b - 1.0).abs() < 0.01, "the wall beside an emitter ({region:?}): {a:.1} of 255 as one mesh's second section, {b:.1} as meshes of their own");
    }
}

/// Offline, a surface's own ray that meets an emitter weighs it against the light sample that could have picked it,
/// by that triangle's entry of the light list: its section's first and its index on (under software traversal's
/// units its tree's leaf has the index). The same wall, lit alike by the emitters as one section and as a mesh each
/// (a mesh of one triangle: index 0).
#[test]
fn a_ray_that_meets_an_emitter_weighs_it_by_that_triangles_entry() {
    let g = match gpu::Gpu::new() {
        Ok(g) => g,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    let lit = |apart: bool| {
        let mut sc = scene::build(&emitters_world(apart), Path::new(".."), &crate::default_presets_dir(), None).unwrap();
        (sc.width, sc.height) = (96, 54);
        // (Under software traversal with units, as a live view has the scene.)
        let prep = crate::prepare_as(g.hwrt, &mut sc, &mut vec![]);
        let frame = g.render(&sc, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, &prep.emitter_runs, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 64, &mut vec![]).unwrap();
        BESIDE_EMITTERS.map(|[x0, y0, x1, y1]| (y0..y1).flat_map(|y| (x0..x1).map(move |x| y * 96 + x)).map(|k| frame.color[k].iter().sum::<f32>() as f64).sum::<f64>() / (3 * (x1 - x0) * (y1 - y0)) as f64)
    };
    let (one, each) = (lit(false), lit(true));
    for ((a, b), region) in one.into_iter().zip(each).zip(BESIDE_EMITTERS) {
        assert!(b > 0.01 && (a / b - 1.0).abs() < 0.003, "the wall beside an emitter ({region:?}): {a:.4} as one mesh's second section, {b:.4} as meshes of their own");
    }
}

/// The light a surface's own ray brings back from what it meets is that surface's from a view's first frames on,
/// while the cache is cold and such a pixel is left to the kernel's second pass: a wall lit by nothing but a patch
/// under a spot light is lit alike with the patch a mesh of its own, the second section of a mesh whose first is
/// black, and (hardware traversal, which draws particles) a particle that follows a black one. (The record a pixel
/// is left by says which section its ray met; a triangle no instance places is its own row.)
#[test]
fn a_first_frames_bounce_is_off_the_section_the_ray_met() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let quad = |x: f32, z: f32, h: f32| [[[x - h, -0.7, z + h], [x + h, -0.7, z + h], [x + h, -0.7, z - h]], [[x - h, -0.7, z + h], [x + h, -0.7, z - h], [x - h, -0.7, z - h]]];
    let (far, patch) = (quad(-3.0, 3.0, 0.05), quad(0.0, 0.75, 0.5));
    // (`how` 0: the patch a mesh of its own; 1: a mesh's second section; 2: a particle.)
    let scene = |how: u32| {
        let mut w = wall_world(3.0, serde_json::json!({ "name": "patch", "color": [0.8, 0.8, 0.8], "opacity": 1, "metalness": 0, "roughness": 1, "emissive": [0, 0, 0], "emissiveIntensity": 0, "doubleSided": true }));
        let spot = serde_json::from_value(serde_json::json!({ "type": "spot", "color": [1, 1, 1], "castShadow": true, "intensity": 60, "radius": 0, "range": 0, "angle": 0.25, "penumbra": 0.2 })).unwrap();
        w.set_object(21, "spot".into(), None, Kind::Light(spot), true, false).unwrap();
        w.set_transform(21, Vec3::new(0.0, 1.4, 0.75), glam::Quat::from_rotation_x(-std::f32::consts::FRAC_PI_2), Vec3::ONE).unwrap();
        match how {
            0 => {
                for (k, (t, material)) in [(far, 2), (patch, 3)].into_iter().enumerate() {
                    w.set_geometry(30 + k as u32, soup(&t, [0.0, 1.0, 0.0], vec![])).unwrap();
                    w.set_object(30 + k as u32, format!("part{k}"), None, Kind::Mesh { geometry: 30 + k as u32, material, own_blas: false, materials: vec![] }, true, false).unwrap();
                }
            }
            1 => {
                w.set_geometry(30, soup(&[far, patch].concat(), [0.0, 1.0, 0.0], vec![[0, 6, 0], [6, 6, 1]])).unwrap();
                w.set_object(30, "floor".into(), None, Kind::Mesh { geometry: 30, material: 2, own_blas: false, materials: vec![2, 3] }, true, false).unwrap();
            }
            _ => {
                for (id, name, material, at) in [(30, "far", 2, "vec3<f32>(-3.0, -0.7, 3.0), vec3<f32>(0.05, 0.0, 0.0), vec3<f32>(0.0, 0.0, -0.05)"), (31, "patch", 3, "vec3<f32>(0.0, -0.7, 0.75), vec3<f32>(0.5, 0.0, 0.0), vec3<f32>(0.0, 0.0, -0.5)")] {
                    w.set_particle_fn(name, format!("fn pf_{name}(i: PIn, p: array<vec4<f32>, 8>) -> POut {{ return POut({at}, true, vec4<f32>(0.0)); }}"), String::new());
                    w.set_object(id, name.into(), None, Kind::Particles { count: 1, emitter: name.into(), params: vec![], material, emitter_area: 0.0 }, true, false).unwrap();
                }
            }
        }
        w
    };
    // (The wall above the patch: lit by nothing but what the patch sends back.)
    let region = [39, 22, 57, 38];
    let mut lit = vec![];
    for how in 0..3 {
        let mut live = match open(&scene(how)) {
            Ok(c) if how == 2 && !c.g.hwrt => break,
            Ok(c) => c,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        lit.push(region_mean(&picture(&mut live, 2), region));
    }
    assert!(lit[0] > 20.0 && lit[1..].iter().all(|x| (x / lit[0] - 1.0).abs() < 0.1), "the wall above the patch after two frames, of 255: {lit:.1?} (the patch a mesh, a mesh's second section, a particle)");
}

/// A particle of a cutout's material is tested by its own material (its triangle's row has it): one whose opacity is
/// under its material's alpha test is not there, before a wall the sun lights, after a particle of another material.
#[test]
fn a_cutout_particle_is_tested_by_its_own_material() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let scene = |cut: bool| {
        let mut w = wall_world(3.0, serde_json::json!({ "name": "cut", "color": [0, 0, 0], "opacity": 0.3, "alphaTest": 0.5, "metalness": 0, "roughness": 1, "emissive": [0, 0, 0], "emissiveIntensity": 0, "doubleSided": true }));
        let sun = serde_json::from_value(serde_json::json!({ "type": "directional", "color": [1.0, 1.0, 1.0], "castShadow": true, "intensity": 1.0, "angularDiameter": 0.5 })).unwrap();
        w.set_object(20, "sun".into(), None, Kind::Light(sun), true, false).unwrap();
        for (id, name, material, at) in [(30, "solid", 1, "vec3<f32>(-0.8, -0.8, 0.3), vec3<f32>(0.05, 0.0, 0.0), vec3<f32>(0.0, 0.05, 0.0)"), (31, "cut", 3, "vec3<f32>(0.0, 0.0, 0.5), vec3<f32>(0.5, 0.0, 0.0), vec3<f32>(0.0, 0.5, 0.0)")] {
            if cut || id == 30 {
                w.set_particle_fn(name, format!("fn pf_{name}(i: PIn, p: array<vec4<f32>, 8>) -> POut {{ return POut({at}, true, vec4<f32>(0.0)); }}"), String::new());
                w.set_object(id, name.into(), None, Kind::Particles { count: 1, emitter: name.into(), params: vec![], material, emitter_area: 0.0 }, true, false).unwrap();
            }
        }
        w
    };
    let (mut with, mut without) = match (open(&scene(true)), open(&scene(false))) {
        (Ok(a), Ok(b)) if a.g.hwrt => (a, b),
        (Ok(_), Ok(_)) => return eprintln!("skipped: no hardware RT"),
        (Err(e), _) | (_, Err(e)) => return eprintln!("skipped: {e}"),
    };
    // (The wall's middle, behind the particle.)
    let region = [40, 19, 56, 35];
    let (a, b) = (region_mean(&picture(&mut with, 16), region), region_mean(&picture(&mut without, 16), region));
    assert!(b > 30.0 && (a / b - 1.0).abs() < 0.05, "the wall behind the particle: {a:.1} of 255 with it, {b:.1} without");
}

/// An emitting particle lights both its sides (a rect light's card alone lights one, and whether an emitter is one
/// its own row's material says): a wall behind it is lit alike with the particle's face or its back to it, in a
/// scene whose first triangles are a light's card.
#[test]
fn an_emitting_particle_lights_both_its_sides_beside_a_lights_card() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let scene = |turned: bool| {
        let mut w = wall_world(3.0, serde_json::json!({ "name": "glow", "color": [0, 0, 0], "opacity": 1, "metalness": 0, "roughness": 1, "emissive": [1, 1, 1], "emissiveIntensity": 3, "doubleSided": true }));
        // (A card far behind the camera, turned away.)
        let card = serde_json::from_value(serde_json::json!({ "type": "rect", "color": [1, 1, 1], "castShadow": true, "intensity": 0.05, "width": 0.2, "height": 0.2, "range": 0 })).unwrap();
        w.set_object(21, "card".into(), None, Kind::Light(card), true, false).unwrap();
        w.set_transform(21, Vec3::new(0.0, 0.0, 9.0), glam::Quat::from_rotation_y(std::f32::consts::PI), Vec3::ONE).unwrap();
        let v = if turned { -0.15 } else { 0.15 };
        w.set_particle_fn("glow", format!("fn pf_glow(i: PIn, p: array<vec4<f32>, 8>) -> POut {{ return POut(vec3<f32>(0.0, 0.0, 0.3), vec3<f32>(0.15, 0.0, 0.0), vec3<f32>(0.0, {v}, 0.0), true, vec4<f32>(0.0)); }}"), String::new());
        w.set_object(31, "glow".into(), None, Kind::Particles { count: 1, emitter: "glow".into(), params: vec![], material: 3, emitter_area: 0.09 }, true, false).unwrap();
        w
    };
    let (mut face, mut back) = match (open(&scene(false)), open(&scene(true))) {
        (Ok(a), Ok(b)) if a.g.hwrt => (a, b),
        (Ok(_), Ok(_)) => return eprintln!("skipped: no hardware RT"),
        (Err(e), _) | (_, Err(e)) => return eprintln!("skipped: {e}"),
    };
    let e = &face.sc.tables.emitter_tris;
    assert!(e.first().is_some_and(|e| !e.nominal) && e.iter().any(|e| e.nominal), "the light list: a card's triangles first, then the particle's");
    // (The wall beside the particle, as the camera sees it.)
    let region = [35, 20, 43, 34];
    let (a, b) = (region_mean(&picture(&mut face, 64), region), region_mean(&picture(&mut back, 64), region));
    assert!(b > 20.0 && (a / b - 1.0).abs() < 0.05, "the wall beside the particle: {a:.1} of 255 with its back to the wall, {b:.1} with its face");
}

/// A rect light's card lights its front side alone: a wall it faces is lit, and with its back to the wall the wall is
/// dark (the light list's entry says that an emitter is a card's: `EMITTER_CARD`). Under either traversal.
#[test]
fn a_card_lights_its_front_side_alone() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let scene = |turned: bool| {
        let mut w = wall_world(3.0, serde_json::json!({ "name": "none", "color": [0, 0, 0], "opacity": 1, "metalness": 0, "roughness": 1, "emissive": [0, 0, 0], "emissiveIntensity": 0, "doubleSided": true }));
        let card = serde_json::from_value(serde_json::json!({ "type": "rect", "color": [1, 1, 1], "castShadow": true, "intensity": 5, "width": 0.4, "height": 0.4, "range": 0 })).unwrap();
        w.set_object(21, "card".into(), None, Kind::Light(card), true, false).unwrap();
        // (Half a metre before the wall; a rect light shines down its own -Z: at the wall, or turned, at the camera.)
        w.set_transform(21, Vec3::new(0.0, 0.0, 0.5), glam::Quat::from_rotation_y(if turned { std::f32::consts::PI } else { 0.0 }), Vec3::ONE).unwrap();
        w
    };
    let (mut facing, mut turned) = match (open(&scene(false)), open(&scene(true))) {
        (Ok(a), Ok(b)) => (a, b),
        (Err(e), _) | (_, Err(e)) => return eprintln!("skipped: {e}"),
    };
    let e = &facing.sc.tables.emitter_tris;
    assert!(e.len() == 2 && e.iter().all(|e| e.card && e.inst != crate::NO_INST), "the light list: the card's two triangles, its instance's");
    // (The wall beside the card, as the camera sees it.)
    let region = [26, 18, 36, 36];
    let (a, b) = (region_mean(&picture(&mut facing, 64), region), region_mean(&picture(&mut turned, 64), region));
    assert!(a > 20.0 && b < a * 0.1, "the wall beside the card: {a:.1} of 255 with the card's face to it, {b:.1} with its back");
}

/// A mesh changed in place to triangles of more vertices (a crease: its two triangles share no corner any more) takes
/// another run of vertices, and the mesh that lies after it keeps its own; changed back, it stays where it is. Each
/// is read back through its indices, and the picture is a build's.
#[test]
fn a_mesh_changed_in_place_to_more_vertices_takes_another_run() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let quad = |s: f32| Geometry { positions: vec![-s, -s, 0.0, s, -s, 0.0, s, s, 0.0, -s, s, 0.0], normals: [0.0, 0.0, 1.0].repeat(4), uvs: vec![0.0; 8], indices: vec![0, 1, 2, 0, 2, 3], groups: vec![], colors: vec![] };
    let creased = |s: f32| Geometry {
        positions: vec![-s, -s, 0.0, s, -s, 0.0, s, s, 0.0, -s, -s, 0.0, s, s, 0.0, -s, s, 0.0],
        normals: [[0.0, 0.0, 1.0].repeat(3), [0.6, 0.0, 0.8].repeat(3)].concat(),
        uvs: vec![0.0; 12],
        indices: vec![0, 1, 2, 3, 4, 5],
        groups: vec![],
        colors: vec![],
    };
    let mut w = world();
    w.set_geometry(31, quad(0.3)).unwrap();
    w.set_geometry(32, quad(0.2)).unwrap();
    for (id, geometry, x) in [(40, 31, -0.5), (41, 32, 0.5)] {
        w.set_object(id, format!("o{id}"), None, Kind::Mesh { geometry, material: 1, own_blas: true, materials: vec![] }, true, false).unwrap();
        w.set_transform(id, Vec3::new(x, 0.6, 0.8), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    }
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let run = |c: &LiveCore, id: u32| {
        let m = c.sc.meshes[c.sc.instances[c.sc.tables.retained.instance(id).unwrap().instance as usize].mesh as usize];
        (m.vfirst, m.vcount)
    };
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 32), picture(&mut fresh, 32));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
    };
    let (a, b) = (run(&live, 40), run(&live, 41));
    assert_eq!((a.1, b), (4, (a.0 + 4, 4)), "two meshes of four vertices, one after the other");
    w.set_geometry(31, creased(0.3)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "creased: in place ({:?})", live.fallback);
    let creased_run = run(&live, 40);
    assert!(creased_run.1 == 6 && creased_run.0 >= b.0 + b.1 && run(&live, 41) == b, "another run of six vertices, past the other mesh's ({creased_run:?})");
    mesh_is_the_cpus("the creased mesh", &live, 40);
    mesh_is_the_cpus("the mesh after it", &live, 41);
    against_a_build("creased", &mut live, &w);
    w.set_geometry(31, quad(0.25)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "flat again: in place ({:?})", live.fallback);
    assert_eq!(run(&live, 40), creased_run, "four vertices fit where six were");
    mesh_is_the_cpus("the mesh, flat again", &live, 40);
    mesh_is_the_cpus("the mesh after it, still", &live, 41);
    against_a_build("flat again", &mut live, &w);
}

/// Two movable rect lights' cards beside a still one (instances of the card mesh): each moved alone has its instance
/// where its light is, the others' as they were; the motion vectors at its pixels are its step back; the picture is
/// a build's.
#[test]
fn a_moved_card_beside_another_is_placed_where_its_light_is() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let turn = glam::Quat::from_rotation_y(3.3);
    let mut w = world();
    let mut at = [Vec3::new(0.0, -0.8, 1.2), Vec3::new(-0.8, 0.8, 1.2), Vec3::new(0.8, 0.8, 1.2)];
    for (k, id) in [20, 21, 22].into_iter().enumerate() {
        let card = serde_json::from_value(serde_json::json!({ "type": "rect", "color": [1, 0.7, 0.4], "castShadow": true, "intensity": 2, "width": 0.4, "height": 0.3, "range": 0 })).unwrap();
        w.set_object(id + 100, format!("card{id}"), None, Kind::Light(card), true, k > 0).unwrap();
        w.set_transform(id + 100, at[k], turn, Vec3::ONE).unwrap();
    }
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    // Each card's instance: its transform, and its record's on the GPU.
    let cards = |live: &LiveCore| -> Vec<(glam::Mat4, scene::GpuInstance)> {
        (120..123u32)
            .map(|id| {
                let i = live.sc.tables.retained.instance(id).expect("a card is an instance").instance as usize;
                let size = std::mem::size_of::<scene::GpuInstance>() as u64;
                let r: Vec<scene::GpuInstance> = read_back(live, &live.sc.up.heap.buffer, live.sc.up.heap.at(Table::Instances) + i as u64 * size, size);
                assert_eq!(r[0].m, live.sc.gpu_instances[i].m, "card {id}: its record on the GPU is the CPU's");
                (live.sc.instances[i].world, r[0])
            })
            .collect()
    };
    let placed = |m: glam::Mat4, to: Vec3| m.abs_diff_eq(scene::card_world(glam::Mat4::from_rotation_translation(turn, to), 0.4, 0.3), 1e-6);
    let first = cards(&live);
    assert!((0..3).all(|k| placed(first[k].0, at[k])), "as loaded: each card where its light is");
    assert!(first.iter().all(|c| c.1.m == c.1.p), "as loaded: nothing has moved");
    picture(&mut live, 2);
    for (k, to) in [(2, Vec3::new(0.5, 0.5, 1.4)), (1, Vec3::new(-0.4, 0.3, 1.0)), (2, Vec3::new(0.9, 0.9, 1.1))] {
        let (what, before, step) = (format!("card {k} moved"), cards(&live), at[k] - to);
        at[k] = to;
        w.set_transform(120 + k as u32, to, turn, Vec3::ONE).unwrap();
        assert!(!live.commit(&mut w).unwrap(), "{what}: in place ({:?})", live.fallback);
        let now = cards(&live);
        for j in 0..3 {
            if j == k {
                assert!(placed(now[j].0, to), "{what}: its instance is where its light is");
                assert_eq!(now[j].1.p, before[j].1.m, "{what}: its record keeps where it was");
            } else {
                assert_eq!(now[j].0, before[j].0, "{what}: card {j} stays");
            }
        }
        // The frame after: where the card is seen, the way back to where it was.
        live.render(1, |_, _| {});
        let m = &live.targets.kernel.motion;
        let vectors: Vec<Vec3> = read_back::<f32>(&live, &m.buffer, m.offset, m.size).chunks_exact(4).filter(|p| p[3] > 0.5).map(|p| Vec3::new(p[0], p[1], p[2])).filter(|v| v.length() > 1e-4).collect();
        assert!(vectors.len() > 10 && vectors.iter().all(|v| (*v - step).length() < 2e-4), "{what}: {} pixels moved, each by the card's step back {step} (the first: {:?})", vectors.len(), vectors.first());
        let mut fresh = open(&w).unwrap();
        forget(&mut live);
        let (a, b) = (picture(&mut live, 32), picture(&mut fresh, 32));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
    }
}

/// Ray tracing off and on again (`LiveCore::set_rays`): off, nothing is shadowed (what the panel shadowed on the
/// wall is lit); on again, the picture is the first one's.
#[test]
fn rays_off_is_another_picture_and_on_again_the_first() {
    let presets = crate::default_presets_dir();
    let w = world();
    let mut live = match gpu::Gpu::new().and_then(|g| LiveCore::new(g, &w, Path::new("."), &presets, 96, 54)) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    // (Pixels more than 20 steps apart in a colour: where a shadow was, where light had bounced.)
    let changed = |a: &[u8], b: &[u8]| a.chunks_exact(4).zip(b.chunks_exact(4)).filter(|(x, y)| (0..3).any(|c| x[c].abs_diff(y[c]) > 20)).count();
    let on = picture(&mut live, 48);
    live.set_rays(false);
    forget(&mut live);
    let off = picture(&mut live, 48);
    live.set_rays(true);
    forget(&mut live);
    let again = picture(&mut live, 48);
    // What changes is what was in shadow: lit now, none dimmed as much. (Measured: 47 pixels, none on again.)
    let by = |a: &[u8], b: &[u8], up: bool| a.chunks_exact(4).zip(b.chunks_exact(4)).filter(|(x, y)| (0..3).any(|c| if up { y[c] > x[c].saturating_add(20) } else { x[c] > y[c].saturating_add(20) })).count();
    let (lit, dimmed) = (by(&on, &off, true), by(&on, &off, false));
    eprintln!("rays off: {lit} pixels lit, {dimmed} dimmed");
    assert!(changed(&on, &off) > 20 && lit > 20 && dimmed * 4 < lit, "rays off: {} pixels of the traced picture changed, {lit} lit and {dimmed} dimmed", changed(&on, &off));
    assert!(changed(&on, &again) < 4 && apart(&on, &again) < 0.2, "rays on again: {} pixels from the first picture, {:.2} steps", changed(&on, &again), apart(&on, &again));
}

/// A particle that drifts, beside a system that stands still: its vertices' previous positions are the pass's last
/// (the motion vectors at its pixels are its step back, and nothing else moves), and the pass leaves the vertices'
/// UVs as the build made them.
#[test]
fn a_particle_that_moves_has_its_last_positions_and_keeps_its_uvs() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let mut w = world();
    w.set_particle_fn("drift", "fn pf_drift(i: PIn, p: array<vec4<f32>, 8>) -> POut { return POut(vec3<f32>(-0.6 + 0.6 * i.time, 0.5, 1.0), vec3<f32>(0.3, 0.0, 0.0), vec3<f32>(0.0, 0.3, 0.0), true, vec4<f32>(0.0)); }".into(), String::new());
    // (Another system before it, two quads that stand still: the drifting one's vertices and their previous positions
    // are not the scene's first that move.)
    w.set_particle_fn("still", "fn pf_still(i: PIn, p: array<vec4<f32>, 8>) -> POut { return POut(vec3<f32>(-0.6 + 0.5 * f32(i.index), -0.5, 1.0), vec3<f32>(0.1, 0.0, 0.0), vec3<f32>(0.0, 0.1, 0.0), true, vec4<f32>(0.0)); }".into(), String::new());
    w.set_object(17, "still".into(), None, Kind::Particles { count: 2, emitter: "still".into(), params: vec![], material: 1, emitter_area: 0.0 }, true, false).unwrap();
    w.set_object(18, "drift".into(), None, Kind::Particles { count: 1, emitter: "drift".into(), params: vec![], material: 1, emitter_area: 0.01 }, true, false).unwrap();
    let mut live = match open(&w) {
        Ok(c) if c.g.hwrt => c,
        Ok(_) => return eprintln!("skipped: no hardware RT"),
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    // (The vertices that move: four a particle, the systems' meshes.)
    let vertices = |c: &LiveCore| -> (Vec<[f32; 3]>, Vec<[f32; 2]>) {
        let (first, n) = (c.sc.dynamic_verts.0 as u64, c.sc.dynamic_verts.1 as u64);
        let size = crate::indexed::VERTEX_BYTES as u64;
        let v: Vec<crate::indexed::Vertex> = read_back(c, &c.sc.up.vertices, first * size, n * size);
        (v.iter().map(|v| [v[0][0], v[0][1], v[0][2]]).collect(), v.iter().map(|v| [v[0][3], v[1][3]]).collect())
    };
    let built = vertices(&live);
    assert!(built.1.len() == 12 && built.1.chunks(4).all(|q| q == [[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]]), "four vertices a particle (its mesh's quad, in the order the pass writes it), with the build's UVs: {:?}", built.1);
    live.fixed_dt = Some(1.0 / 60.0);
    for k in 0..4 {
        live.advance_time(1.0 / 60.0);
        live.render(1, |_, _| {});
        // (A pass's first run has no last frame: the previous positions are the positions, and nothing moves.)
        if k == 0 {
            let m = &live.targets.kernel.motion;
            let moved = read_back::<f32>(&live, &m.buffer, m.offset, m.size).chunks_exact(4).filter(|p| p[3] > 0.5 && Vec3::new(p[0], p[1], p[2]).length() > 1e-4).count();
            assert_eq!(moved, 0, "the first frame: no pixel moves");
        }
    }
    let now = vertices(&live);
    assert!(now.0 != built.0 && now.1 == built.1, "the pass moved the vertices and left their UVs ({:?} -> {:?})", built.1, now.1);
    let (m, step) = (&live.targets.kernel.motion, Vec3::new(-0.6 / 60.0, 0.0, 0.0));
    let vectors: Vec<Vec3> = read_back::<f32>(&live, &m.buffer, m.offset, m.size).chunks_exact(4).filter(|p| p[3] > 0.5).map(|p| Vec3::new(p[0], p[1], p[2])).filter(|v| v.length() > 1e-4).collect();
    assert!(vectors.len() > 20 && vectors.iter().all(|v| (*v - step).length() < 2e-4), "{} pixels moved, each by the particle's step back {step} (the first: {:?})", vectors.len(), vectors.first());
}

/// A particle function is given the plane of the view (the camera's forward and up), what a pixel of the output spans,
/// its node's matrix, and the rows its node was given for each of its particles: its quads are where those say. The
/// node moving, and other numbers in the same rows, are in place, and the next pass places by them.
#[test]
fn a_particle_function_is_given_the_view_its_nodes_matrix_and_each_particles_rows() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let mut w = world();
    // A card: its centre is its first row through the node's matrix; it lies in the view's plane, its second row's
    // x pixels at one metre along the camera's right, y metres along its up. (A row past the two it has is zero.)
    let card = "fn pf_card(i: PIn, p: array<vec4<f32>, 8>) -> POut { let d = pdata(i, 1u); return POut((i.matrix * vec4<f32>(pdata(i, 0u).xyz, 1.0)).xyz, cross(i.fwd, i.up) * d.x * i.pixel, i.up * d.y, i.rows == 2u && all(pdata(i, 2u) == vec4<f32>(0.0)), vec4<f32>(0.0)); }";
    w.set_particle_fn("card", card.into(), String::new());
    // (Another system before it with a row a particle, and one after it with none: the cards' rows are not the
    // buffer's first, and a node that was given nothing reads zeros.)
    w.set_particle_fn("still", "fn pf_still(i: PIn, p: array<vec4<f32>, 8>) -> POut { return POut(vec3<f32>(pdata(i, 0u).x, -0.5, 1.0), vec3<f32>(0.1, 0.0, 0.0), vec3<f32>(0.0, 0.1, 0.0), true, vec4<f32>(0.0)); }".into(), String::new());
    let particles = |count, emitter: &str| Kind::Particles { count, emitter: emitter.into(), params: vec![], material: 1, emitter_area: 0.0 };
    w.set_object(17, "still".into(), None, particles(2, "still"), true, false).unwrap();
    w.set_particle_data(17, 1, &[-0.6, 0.0, 0.0, 0.0, -0.1, 0.0, 0.0, 0.0]).unwrap();
    w.set_object(18, "cards".into(), None, particles(2, "card"), true, false).unwrap();
    w.set_transform(18, Vec3::new(0.2, 0.1, 0.0), glam::Quat::from_rotation_z(0.5), Vec3::splat(2.0)).unwrap();
    w.set_particle_data(18, 2, &[0.1, 0.2, 0.5, 0.0, 8.0, 0.1, 0.0, 0.0, -0.2, 0.0, 0.4, 0.0, 4.0, 0.2, 0.0, 0.0]).unwrap();
    w.set_object(19, "bare".into(), None, particles(1, "still"), true, false).unwrap();
    let mut live = match open(&w) {
        Ok(c) if c.g.hwrt => c,
        Ok(_) => return eprintln!("skipped: no hardware RT"),
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    // Each particle's quad as the pass wrote it: its centre and its half extents (particles.wgsl: the corners are
    // centre -u -v, +u -v, +u +v, -u +v).
    let quads = |c: &LiveCore| -> Vec<[Vec3; 3]> {
        let (first, n) = (c.sc.dynamic_verts.0 as u64, c.sc.dynamic_verts.1 as u64);
        let size = crate::indexed::VERTEX_BYTES as u64;
        let v: Vec<crate::indexed::Vertex> = read_back(c, &c.sc.up.vertices, first * size, n * size);
        let p: Vec<Vec3> = v.iter().map(|v| Vec3::new(v[0][0], v[0][1], v[0][2])).collect();
        p.chunks(4).map(|q| [(q[0] + q[2]) * 0.5, (q[1] - q[0]) * 0.5, (q[3] - q[0]) * 0.5]).collect()
    };
    // What the cards' function says of the node's matrix and a particle's two rows.
    let expected = |c: &LiveCore, w: &World, rows: [[f32; 4]; 2]| -> [Vec3; 3] {
        let (cam, pixel) = (c.cam, 2.0 * c.cam.tan_half_fov / 54.0);
        [w.world_matrix(18).transform_point3(Vec3::new(rows[0][0], rows[0][1], rows[0][2])), cam.fwd.cross(cam.up) * rows[1][0] * pixel, cam.up * rows[1][1]]
    };
    let near = |a: &[Vec3; 3], b: &[Vec3; 3]| a.iter().zip(b).all(|(a, b)| (*a - *b).length() < 1e-5);
    live.render(1, |_, _| {});
    let q = quads(&live);
    assert_eq!(q.len(), 5, "two systems of two particles and one of one");
    // (Where each system's rows are, for a hit on one of its particles: its instance's record, `particle_row`.)
    let at: Vec<u32> = live.sc.instances.iter().filter(|i| i.bits & crate::scene::INST_PARTICLES != 0).map(|i| i.pdata).collect();
    assert_eq!(at, [crate::scene::particle_rows_word(0, 1), crate::scene::particle_rows_word(2, 2), crate::scene::particle_rows_word(6, 0)], "a row a particle from the first, two from the third, none");
    assert!((q[0][0] - Vec3::new(-0.6, -0.5, 1.0)).length() < 1e-6 && (q[1][0] - Vec3::new(-0.1, -0.5, 1.0)).length() < 1e-6, "the first system's own row: {:?}", &q[..2]);
    assert!((q[4][0] - Vec3::new(0.0, -0.5, 1.0)).length() < 1e-6, "a node that was given nothing reads zeros: {:?}", q[4]);
    let (a, b) = (expected(&live, &w, [[0.1, 0.2, 0.5, 0.0], [8.0, 0.1, 0.0, 0.0]]), expected(&live, &w, [[-0.2, 0.0, 0.4, 0.0], [4.0, 0.2, 0.0, 0.0]]));
    assert!(near(&q[2], &a) && near(&q[3], &b), "the cards as built: {:?}, for {a:?} and {b:?}", &q[2..4]);
    assert!(a[1].length() > 1e-3 && a[1].dot(live.cam.fwd).abs() < 1e-6 && a[1].dot(a[2]).abs() < 1e-6, "(in the view's plane, a pixel's size not nothing: {a:?})");
    // The node moved, and its second particle given other rows: both in place, the first system's rows as they were.
    w.set_transform(18, Vec3::new(-0.3, 0.2, 0.1), glam::Quat::from_rotation_y(0.3), Vec3::new(1.0, 1.5, 1.0)).unwrap();
    w.set_particle_data(18, 2, &[0.1, 0.2, 0.5, 0.0, 8.0, 0.1, 0.0, 0.0, 0.3, -0.1, 0.2, 0.0, 16.0, 0.05, 0.0, 0.0]).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a node moved and its data: in place ({:?})", live.fallback);
    live.render(1, |_, _| {});
    let q = quads(&live);
    let (a, b) = (expected(&live, &w, [[0.1, 0.2, 0.5, 0.0], [8.0, 0.1, 0.0, 0.0]]), expected(&live, &w, [[0.3, -0.1, 0.2, 0.0], [16.0, 0.05, 0.0, 0.0]]));
    assert!(near(&q[2], &a) && near(&q[3], &b), "the cards after the edit: {:?}, for {a:?} and {b:?}", &q[2..4]);
    assert!((q[0][0] - Vec3::new(-0.6, -0.5, 1.0)).length() < 1e-6 && (q[1][0] - Vec3::new(-0.1, -0.5, 1.0)).length() < 1e-6, "the other system's rows are its own: {:?}", &q[..2]);
    // Another number of rows is the build's: the scene is built again with them.
    w.set_particle_data(18, 1, &[0.0, 0.0, 0.5, 0.0, 0.0, 0.0, 0.4, 0.0]).unwrap();
    assert!(live.commit(&mut w).unwrap(), "another number of rows: a rebuild");
    live.render(1, |_, _| {});
    let q = quads(&live);
    assert!(q.len() == 5 && q[2][1].length() < 1e-9 && q[3][1].length() < 1e-9, "with a row each the cards' function shows none (it asks for two): {:?}", &q[2..4]);
}

/// A particles node set again with other parameters for its function is in place: nothing is built again, and the
/// next pass places its particles by them. Another system's are its own.
#[test]
fn a_particles_node_given_other_parameters_places_by_them_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let mut w = world();
    // A row of cards: the first at (p[0].x, p[7].w), the next p[0].y further along x each.
    w.set_particle_fn("row", "fn pf_row(i: PIn, p: array<vec4<f32>, 8>) -> POut { return POut(vec3<f32>(p[0].x + f32(i.index) * p[0].y, p[7].w, 1.0), vec3<f32>(0.05, 0.0, 0.0), vec3<f32>(0.0, 0.05, 0.0), true, vec4<f32>(0.0)); }".into(), String::new());
    let row = |count, first: f32, step: f32, y: f32| {
        let mut params = vec![0.0; 32];
        (params[0], params[1], params[31]) = (first, step, y);
        Kind::Particles { count, emitter: "row".into(), params, material: 1, emitter_area: 0.0 }
    };
    w.set_object(17, "before".into(), None, row(1, -0.7, 0.0, 0.4), true, false).unwrap();
    w.set_object(18, "cards".into(), None, row(2, -0.2, 0.3, -0.1), true, false).unwrap();
    let mut live = match open(&w) {
        Ok(c) if c.g.hwrt => c,
        Ok(_) => return eprintln!("skipped: no hardware RT"),
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let centres = |c: &LiveCore| -> Vec<Vec3> {
        let (first, n) = (c.sc.dynamic_verts.0 as u64, c.sc.dynamic_verts.1 as u64);
        let size = crate::indexed::VERTEX_BYTES as u64;
        let v: Vec<crate::indexed::Vertex> = read_back(c, &c.sc.up.vertices, first * size, n * size);
        v.chunks(4).map(|q| (Vec3::new(q[0][0][0], q[0][0][1], q[0][0][2]) + Vec3::new(q[2][0][0], q[2][0][1], q[2][0][2])) * 0.5).collect()
    };
    let near = |a: &[Vec3], b: &[[f32; 3]]| a.len() == b.len() && a.iter().zip(b).all(|(a, b)| (*a - Vec3::from(*b)).length() < 1e-6);
    live.render(1, |_, _| {});
    assert!(near(&centres(&live), &[[-0.7, 0.4, 1.0], [-0.2, -0.1, 1.0], [0.1, -0.1, 1.0]]), "as built: {:?}", centres(&live));
    w.set_object(18, "cards".into(), None, row(2, 0.1, -0.4, 0.25), true, false).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "other parameters: in place ({:?})", live.fallback);
    live.render(1, |_, _| {});
    assert!(near(&centres(&live), &[[-0.7, 0.4, 1.0], [0.1, 0.25, 1.0], [-0.3, 0.25, 1.0]]), "by the parameters it has now: {:?}", centres(&live));
    // (Another count is the build's.)
    w.set_object(18, "cards".into(), None, row(3, 0.1, -0.4, 0.25), true, false).unwrap();
    assert!(live.commit(&mut w).unwrap(), "another count: a rebuild");
}

/// A particles node given other parameters for its function and other rows for its particles in the same batch
/// (a line that grows: another vertex, and one more segment drawn) is in place, and the next pass places by both.
#[test]
fn a_particles_node_given_other_parameters_and_other_rows_at_once_places_by_both() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let mut w = world();
    // A card at its row's x and y, p[0].x further along x; shown while its index is below p[0].y.
    w.set_particle_fn("at", "fn pf_at(i: PIn, p: array<vec4<f32>, 8>) -> POut { let d = pdata(i, 0u); return POut(vec3<f32>(d.x + p[0].x, d.y, 1.0), vec3<f32>(0.05, 0.0, 0.0), vec3<f32>(0.0, 0.05, 0.0), f32(i.index) < p[0].y, vec4<f32>(0.0)); }".into(), String::new());
    let at = |shift: f32, shown: f32| {
        let mut params = vec![0.0; 32];
        (params[0], params[1]) = (shift, shown);
        Kind::Particles { count: 2, emitter: "at".into(), params, material: 1, emitter_area: 0.0 }
    };
    w.set_object(18, "cards".into(), None, at(0.0, 1.0), true, false).unwrap();
    w.set_particle_data(18, 1, &[-0.5, 0.2, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]).unwrap();
    let mut live = match open(&w) {
        Ok(c) if c.g.hwrt => c,
        Ok(_) => return eprintln!("skipped: no hardware RT"),
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    // Each particle's quad as the pass wrote it: its centre, and whether it has an extent (one not shown has none).
    let cards = |c: &LiveCore| -> Vec<(Vec3, bool)> {
        let (first, n) = (c.sc.dynamic_verts.0 as u64, c.sc.dynamic_verts.1 as u64);
        let size = crate::indexed::VERTEX_BYTES as u64;
        let v: Vec<crate::indexed::Vertex> = read_back(c, &c.sc.up.vertices, first * size, n * size);
        let p: Vec<Vec3> = v.iter().map(|v| Vec3::new(v[0][0], v[0][1], v[0][2])).collect();
        p.chunks(4).map(|q| ((q[0] + q[2]) * 0.5, (q[1] - q[0]).length() > 1e-6)).collect()
    };
    let near = |a: Vec3, b: [f32; 3]| (a - Vec3::from(b)).length() < 1e-6;
    live.render(1, |_, _| {});
    let c = cards(&live);
    assert!(c.len() == 2 && near(c[0].0, [-0.5, 0.2, 1.0]) && c[0].1 && !c[1].1, "as built, the first shown: {c:?}");
    // The node set again, then its rows; and the rows, then the node set again.
    for (shift, rows, set_first) in [(0.1, [-0.4, 0.3, 0.0, 0.0, 0.2, -0.1, 0.0, 0.0], true), (0.3, [-0.6, 0.1, 0.0, 0.0, 0.1, -0.2, 0.0, 0.0], false)] {
        if set_first {
            w.set_object(18, "cards".into(), None, at(shift, 2.0), true, false).unwrap();
        }
        w.set_particle_data(18, 1, &rows).unwrap();
        if !set_first {
            w.set_object(18, "cards".into(), None, at(shift, 2.0), true, false).unwrap();
        }
        assert!(!live.commit(&mut w).unwrap(), "other parameters and other rows: in place ({:?})", live.fallback);
        live.render(1, |_, _| {});
        let c = cards(&live);
        assert!(c.len() == 2 && c[0].1 && c[1].1 && near(c[0].0, [rows[0] + shift, rows[1], 1.0]) && near(c[1].0, [rows[4] + shift, rows[5], 1.0]), "both shown, by the rows and the parameters given at once (the node set {}): {c:?}", if set_first { "first" } else { "last" });
    }
}

/// A stateful GPU particle that drifts, as the one above: its pass keeps its vertices' last positions too, a vertex
/// each, and leaves their UVs.
#[test]
fn a_gpu_particle_that_moves_has_its_last_positions_and_keeps_its_uvs() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let mut w = world();
    let emit = "fn pe_drift(i: EIn, p: array<vec4<f32>, 8>) -> PState { var s: PState; s.pos = i.at; s.life = 1000.0; s.color = i.color; s.size = 0.3; s.vel = vec3<f32>(0.6, 0.0, 0.0); return s; }";
    w.set_particle_program("drift", emit.into(), "fn pu_drift(s: PState, i: UIn, p: array<vec4<f32>, 8>) -> PState { return s; }".into(), String::new());
    // (Another system before it, two quads that stand still: the drifting one's vertices and their previous positions
    // are not the scene's first that move.)
    w.set_particle_fn("still", "fn pf_still(i: PIn, p: array<vec4<f32>, 8>) -> POut { return POut(vec3<f32>(-0.6 + 0.5 * f32(i.index), -0.5, 1.0), vec3<f32>(0.1, 0.0, 0.0), vec3<f32>(0.0, 0.1, 0.0), true, vec4<f32>(0.0)); }".into(), String::new());
    w.set_object(17, "still".into(), None, Kind::Particles { count: 2, emitter: "still".into(), params: vec![], material: 1, emitter_area: 0.0 }, true, false).unwrap();
    w.set_object(18, "drift".into(), None, Kind::GpuParticles { capacity: 1, program: "drift".into(), params: vec![], material: 1, emitter_area: 0.01, rate: 0.0, collide: Default::default() }, true, false).unwrap();
    let mut live = match open(&w) {
        Ok(c) if c.g.hwrt => c,
        Ok(_) => return eprintln!("skipped: no hardware RT"),
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    // (The game spawns one: the next commit takes it.)
    w.spawn_particles(18, &[-0.6, 0.5, 1.0, 0.0, 1.0, 1.0, 1.0, 1.0]).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a spawn: in place ({:?})", live.fallback);
    let vertices = |c: &LiveCore| -> (Vec<[f32; 3]>, Vec<[f32; 2]>) {
        let (first, n) = (c.sc.dynamic_verts.0 as u64, c.sc.dynamic_verts.1 as u64);
        let size = crate::indexed::VERTEX_BYTES as u64;
        let v: Vec<crate::indexed::Vertex> = read_back(c, &c.sc.up.vertices, first * size, n * size);
        (v.iter().map(|v| [v[0][0], v[0][1], v[0][2]]).collect(), v.iter().map(|v| [v[0][3], v[1][3]]).collect())
    };
    let built = vertices(&live);
    assert!(built.1.len() == 12 && built.1.chunks(4).all(|q| q == [[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]]), "four vertices a particle (its mesh's quad, in the order the pass writes it), with the build's UVs: {:?}", built.1);
    live.fixed_dt = Some(1.0 / 60.0);
    for k in 0..6 {
        live.advance_time(1.0 / 60.0);
        live.render(1, |_, _| {});
        // (A pass's first run has no last frame: the previous positions are the positions, and nothing moves.)
        if k == 0 {
            let m = &live.targets.kernel.motion;
            let moved = read_back::<f32>(&live, &m.buffer, m.offset, m.size).chunks_exact(4).filter(|p| p[3] > 0.5 && Vec3::new(p[0], p[1], p[2]).length() > 1e-4).count();
            assert_eq!(moved, 0, "the first frame: no pixel moves");
        }
    }
    let now = vertices(&live);
    assert!(now.0 != built.0 && now.1 == built.1, "the pass moved the vertices and left their UVs ({:?} -> {:?})", built.1, now.1);
    let (m, step) = (&live.targets.kernel.motion, Vec3::new(-0.6 / 60.0, 0.0, 0.0));
    let vectors: Vec<Vec3> = read_back::<f32>(&live, &m.buffer, m.offset, m.size).chunks_exact(4).filter(|p| p[3] > 0.5).map(|p| Vec3::new(p[0], p[1], p[2])).filter(|v| v.length() > 1e-4).collect();
    assert!(vectors.len() > 20 && vectors.iter().all(|v| (*v - step).length() < 2e-4), "{} pixels moved, each by the particle's step back {step} (the first: {:?})", vectors.len(), vectors.first());
}

/// A skinned model's primitive whose file has no normals is shaded by its triangles' own, which the kernel makes where
/// a triangle is hit: offline, a camera before the largest such triangle of a posed model sees that triangle's normal.
/// (Under either traversal: the model's mesh an instance's, or a unit's.)
#[test]
fn a_skinned_primitive_without_normals_is_shaded_by_its_triangles() {
    let g = match gpu::Gpu::new() {
        Ok(g) => g,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    let mut w = world();
    let pose = crate::desc::Animation { clip: "bend".into(), time: 0.4, r#loop: true, nodes: Default::default(), ..Default::default() };
    w.set_object(31, "m31".into(), None, Kind::Model { uri: "tests/render/data/skin-blend.glb".into(), nodes: None, animation: Some(pose), functions: vec![] }, true, false).unwrap();
    w.set_transform(31, Vec3::new(0.0, 6.0, 2.0), glam::Quat::from_rotation_y(0.3), Vec3::splat(2.5)).unwrap();
    let built = |w: &World| {
        let mut sc = scene::build(w, Path::new(".."), &crate::default_presets_dir(), None).unwrap();
        (sc.width, sc.height) = (96, 54);
        let prep = crate::prepare_as(g.hwrt, &mut sc, &mut vec![]);
        (sc, prep)
    };
    // The mesh's triangles whose three vertices have no normal, as the instance places them: the largest.
    let (centre, normal, edge) = {
        let (sc, _) = built(&w);
        let m = sc.meshes.iter().position(|m| m.deforms).expect("a deforming mesh");
        let (im, world, x) = (sc.meshes[m], sc.instances.iter().find(|i| i.mesh as usize == m).unwrap().world, &sc.indexed);
        let first = im.first as usize;
        let bare = x.indices[first..first + im.count as usize].iter().filter(|t| t.iter().all(|&v| x.vertices[(im.vfirst + v) as usize][1][..3] == [0.0; 3]));
        let placed = bare.map(|t| t.map(|v| world.transform_point3(Vec3::from_slice(&x.vertices[(im.vfirst + v) as usize][0][..3]))));
        let p = placed.max_by(|a, b| (a[1] - a[0]).cross(a[2] - a[0]).length().total_cmp(&(b[1] - b[0]).cross(b[2] - b[0]).length())).expect("triangles without normals");
        ((p[0] + p[1] + p[2]) / 3.0, (p[1] - p[0]).cross(p[2] - p[0]).normalize(), (p[1] - p[0]).length().max((p[2] - p[0]).length()))
    };
    w.set_transform(4, centre + normal * edge, glam::Quat::from_rotation_arc(Vec3::NEG_Z, -normal), Vec3::ONE).unwrap();
    let (sc, prep) = built(&w);
    let frame = g.render(&sc, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, &prep.emitter_runs, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 1, &mut vec![]).unwrap();
    let seen = Vec3::from(frame.normal[27 * 96 + 48]);
    assert!(seen.dot(normal).abs() > 0.999 && (seen.length() - 1.0).abs() < 1e-3, "the picture's middle has the normal {seen}; the triangle's is {normal}");
}

/// Each edit, on one view that takes them one after another, against a view built from the world as it is then.
#[test]
fn edits_in_place_leave_what_a_build_does() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let mut w = world();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let mut before = picture(&mut live, 24);
    let fog = |density: f32, volumetric: bool| -> crate::desc::Fog {
        let mut f = serde_json::json!({ "density": density, "heightFalloff": 0.05, "height": 0.0, "color": [0.4, 0.5, 0.7], "intensity": 1.0 });
        if volumetric {
            f["volumetric"] = serde_json::json!({ "scattering": 0.9 });
        }
        serde_json::from_value(f).unwrap()
    };
    type Edit = (&'static str, bool, Box<dyn Fn(&mut World)>);
    let edits: Vec<Edit> = vec![
        ("a longer lens", true, Box::new(|w| w.set_camera_desc(4, camera(25.0, None, manual(0.0))).unwrap())),
        ("a depth of field", false, Box::new(|w| w.set_camera_desc(4, camera(25.0, Some(4.5), manual(0.0))).unwrap())),
        ("a manual exposure", true, Box::new(|w| w.set_camera_desc(4, camera(25.0, Some(4.5), manual(1.5))).unwrap())),
        ("auto exposure", false, Box::new(|w| w.set_camera_desc(4, camera(25.0, Some(4.5), serde_json::json!({ "mode": "auto", "compensation": 0.5, "minEv100": -3, "maxEv100": 4 }))).unwrap())),
        ("manual again, no depth of field", false, Box::new(|w| w.set_camera_desc(4, camera(25.0, None, manual(0.0))).unwrap())),
        ("fog", true, Box::new(move |w| w.set_environment(crate::desc::Environment { fog: Some(fog(0.25, false)), ..w.environment.clone() }))),
        ("volumetric fog", false, Box::new(move |w| w.set_environment(crate::desc::Environment { fog: Some(fog(0.25, true)), ..w.environment.clone() }))),
        ("no fog", true, Box::new(|w| w.set_environment(crate::desc::Environment { fog: None, ..w.environment.clone() }))),
        ("a background", true, Box::new(|w| w.set_environment(crate::desc::Environment { background: Some([0.2, 0.6, 0.1]), ..w.environment.clone() }))),
        ("no background", true, Box::new(|w| w.set_environment(crate::desc::Environment { background: None, ..w.environment.clone() }))),
        ("a sky of one colour", true, Box::new(|w| w.set_environment(crate::desc::Environment { sky: sky(serde_json::json!({ "type": "color", "color": [0.3, 0.5, 1.0], "intensity": 0.5, "skyLightIntensity": 1 })), ..w.environment.clone() }))),
        ("a gradient sky (a map where there was none)", true, Box::new(|w| w.set_environment(crate::desc::Environment { sky: sky(serde_json::json!({ "type": "gradient", "zenith": [0.1, 0.2, 0.9], "horizon": [0.9, 0.5, 0.2], "ground": [0.1, 0.1, 0.1], "intensity": 0.8, "skyLightIntensity": 1 })), ..w.environment.clone() }))),
        ("an atmosphere with its sun", true, Box::new(|w| w.set_environment(crate::desc::Environment { sky: sky(atmosphere(false)), ..w.environment.clone() }))),
        ("the atmosphere as a dynamic sky (a map of another size)", false, Box::new(|w| w.set_environment(crate::desc::Environment { sky: sky(atmosphere(true)), ..w.environment.clone() }))),
        ("the sun turned (a sun's move)", true, Box::new(|w| w.set_transform(20, Vec3::ZERO, glam::Quat::from_rotation_x(-0.9) * glam::Quat::from_rotation_y(-0.3), Vec3::ONE).unwrap())),
        ("a planet's sky (an altitude, aerial perspective)", true, Box::new(|w| w.set_environment(crate::desc::Environment { sky: sky(planet(400_000.0)), ..w.environment.clone() }))),
        ("the planet's altitude moved (re-baked in place)", true, Box::new(|w| w.set_environment(crate::desc::Environment { sky: sky(planet(12_000.0)), ..w.environment.clone() }))),
        ("one colour again (the sun is a light of its own)", true, Box::new(|w| w.set_environment(crate::desc::Environment { sky: sky(serde_json::json!({ "type": "color", "color": [1.0, 1.0, 1.0], "intensity": 0.2, "skyLightIntensity": 1 })), ..w.environment.clone() }))),
        ("the light turned and made an atmosphere's sun at once", true, Box::new(|w| {
            w.set_transform(20, Vec3::ZERO, glam::Quat::from_rotation_x(-0.3) * glam::Quat::from_rotation_y(0.8), Vec3::ONE).unwrap();
            w.set_environment(crate::desc::Environment { sky: sky(atmosphere(false)), ..w.environment.clone() })
        })),
        ("no sky", true, Box::new(|w| w.set_environment(crate::desc::Environment { sky: sky(serde_json::json!({ "type": "color", "color": [0, 0, 0], "intensity": 0, "skyLightIntensity": 1 })), ..w.environment.clone() }))),
        ("the preset's overrides", false, Box::new(|w| w.set_settings(Settings { overrides: Some(serde_json::json!({ "native": { "maxBounces": 1, "energyCompensation": 0.0, "clampIndirect": 3.0 }, "post": { "vignette": 0.9 } })), name: "renamed".into(), ..w.settings.clone() }))),
        ("another preset", false, Box::new(|w| w.set_settings(Settings { preset: "preview".into(), overrides: None, ..w.settings.clone() }))),
    ];
    for (what, seen, edit) in &edits {
        edit(&mut w);
        let t = std::time::Instant::now();
        assert!(!live.commit(&mut w).unwrap(), "{what}: in place");
        eprintln!("{what}: committed in {:.1} ms", t.elapsed().as_secs_f64() * 1e3);
        let mut fresh = open(&w).unwrap();
        // (With no history, as the new view has none: the radiance cache and the frames' histories hold the light as
        // it was for a while, here as after a rebuild; fog gone was still 5 steps off after 264 frames.)
        let now = picture(&mut live, 2);
        forget(&mut live);
        let (a, b) = (picture(&mut live, 24), picture(&mut fresh, 24));
        assert!(apart(&a, &b) < 2.0, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        same_state(what, &live, &fresh);
        if *seen {
            assert!(apart(&now, &before) > 1.0, "{what}: the picture did not change at once ({:.2} steps)", apart(&now, &before));
        }
        before = a;
    }
    // Another camera becomes the scene's: its place, its lens and its exposure.
    w.set_object(6, "second".into(), None, Kind::Camera(camera(70.0, None, manual(-1.0))), true, false).unwrap();
    w.set_transform(6, Vec3::new(1.0, 0.5, 4.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    live.commit(&mut w).unwrap();
    w.set_settings(Settings { camera: Some(6), ..w.settings.clone() });
    assert!(!live.commit(&mut w).unwrap(), "another camera: in place");
    let mut fresh = open(&w).unwrap();
    (picture(&mut live, 1), picture(&mut fresh, 1));
    same_state("another camera", &live, &fresh);
    assert!(live.cam == fresh.cam, "the view is at the scene's camera");
    // A view moved away from the scene's camera stays there through a depth of field or an exposure; a lens takes it back.
    let away = Camera { pos: live.cam.pos + Vec3::new(0.5, 0.0, 0.0), ..live.cam };
    live.cam = away;
    w.set_camera_desc(6, camera(70.0, Some(3.0), manual(2.0))).unwrap();
    assert!(!live.commit(&mut w).unwrap() && live.cam == away && live.view.dof.is_some(), "a depth of field and an exposure: the view stays");
    w.set_camera_desc(6, camera(40.0, Some(3.0), manual(2.0))).unwrap();
    assert!(!live.commit(&mut w).unwrap() && live.cam == live.view.camera && live.cam != away, "a lens: the view takes the scene's camera");
    // A commit that rebuilds (a rect light with a card: its triangles are a build's to place) and brings another
    // preset with it.
    w.set_object(13, "card".into(), None, Kind::Light(serde_json::from_value(serde_json::json!({ "type": "rect", "color": [1, 1, 1], "castShadow": true, "intensity": 50, "width": 0.2, "height": 0.2, "visible": true })).unwrap()), true, false).unwrap();
    w.set_settings(Settings { preset: "cinematic".into(), overrides: Some(serde_json::json!({ "post": { "vignette": 0.3 } })), ..w.settings.clone() });
    assert!(live.commit(&mut w).unwrap(), "a rect light's card: a rebuild");
    let mut fresh = open(&w).unwrap();
    (picture(&mut live, 1), picture(&mut fresh, 1));
    same_state("a rebuild with another preset", &live, &fresh);
}

/// A view at another size, against a view built at that size: the same state and picture, with the scene's data and
/// the radiance cache it had; an edit and a rebuild after it as in a view of that size; a size the device does not
/// hold refused.
#[test]
fn a_resized_view_is_a_view_built_at_that_size() {
    let presets = crate::default_presets_dir();
    let open = |w: &World, (x, y): (u32, u32)| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, x, y));
    let mut w = world();
    let mut live = match open(&w, (96, 54)) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    picture(&mut live, 8);
    let (verts, cache, out) = (live.sc.up.vertices.clone(), live.targets.kernel.cache.val.buffer.clone(), live.targets.out.clone());
    live.resize(96, 54).unwrap();
    assert!(live.targets.out == out && !live.reset, "the same size: the view as it was");
    let against = |what: &str, live: &mut LiveCore, w: &World| {
        let size = (live.w, live.h);
        let mut fresh = open(w, size).unwrap();
        forget(live);
        let (a, b) = (picture(live, 24), picture(&mut fresh, 24));
        assert_eq!(a.len(), (size.0 * size.1 * 4) as usize, "{what}: the output's size");
        // (0.02 to 0.13 steps as measured; 9 with the scene bound to the old size's samples.)
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        same_state(what, live, &fresh);
    };
    // (Smaller than a tile of 8 too.)
    for size in [(160, 90), (54, 96), (97, 55), (5, 3), (1, 1), (96, 54)] {
        live.resize(size.0, size.1).unwrap();
        assert!(live.reset && (live.w, live.h) == size, "{size:?}: the histories start again");
        assert!(live.sc.up.vertices == verts, "{size:?}: the scene's data is as it was");
        assert!(live.g.merged || live.targets.kernel.cache.val.buffer == cache, "{size:?}: the radiance cache is as it was");
        against(&format!("{size:?}"), &mut live, &w);
    }
    // An edit in place, then a rebuild, in a view that was resized.
    live.resize(128, 72).unwrap();
    w.set_camera_desc(4, camera(25.0, Some(4.5), manual(1.0))).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a lens after another size: in place");
    against("a lens after another size", &mut live, &w);
    live.rebuild(&w).unwrap();
    against("a rebuild after another size", &mut live, &w);
    // More pixels than a buffer holds.
    assert!(live.resize(1 << 20, 1 << 20).is_err() && (live.w, live.h) == (128, 72), "a size the device does not hold is refused");
    against("a size refused", &mut live, &w);
    // A display of another density: dynamic resolution starts again from its points' resolution, a fixed scale stays.
    live.set_scale(0.0);
    live.set_display_scale(2.0);
    assert!(live.dynamic_res && live.render_scale == 0.5, "dynamic resolution on a display of two pixels a point");
    live.set_scale(0.75);
    live.set_display_scale(1.0);
    assert!(!live.dynamic_res && live.render_scale == 0.75, "a fixed scale through another density");
}

/// Moves and geometry edits a view takes in place, alone and several in one commit, against a view built from the
/// world as it is then: the same picture, so the acceleration structures hold what moved, built once a commit
/// (`LiveCore::build_top`). Each kind of object that
/// moves its own way: triangles re-transformed (a movable mesh), an instance's transform (a mesh a body drives), an
/// instanced object's copies, a mesh added and removed in place.
#[test]
fn moves_in_place_leave_what_a_build_does() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let mut w = world();
    let mesh = |own_blas| Kind::Mesh { geometry: 3, material: 1, own_blas, materials: vec![] };
    w.set_object(13, "mover".into(), None, mesh(false), true, true).unwrap();
    w.set_transform(13, Vec3::new(0.35, -0.45, 0.6), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    w.set_object(14, "driven".into(), None, mesh(true), true, false).unwrap();
    w.set_driven(14).unwrap();
    w.set_transform(14, Vec3::new(-0.6, 0.5, 0.7), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    w.set_object(15, "copies".into(), None, Kind::Instanced { geometry: 3, procedural: false, materials: vec![1], capacity: 2 }, true, false).unwrap();
    let copies = |x: f32| [glam::Mat4::from_translation(Vec3::new(x, -0.5, 0.4)).to_cols_array(), glam::Mat4::from_translation(Vec3::new(0.6, 0.6, 0.8)).to_cols_array()].concat();
    w.set_instances(15, 2, Some(copies(-0.7)), None, None).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let at = |x: f32, y: f32, z: f32| Vec3::new(x, y, z);
    type Edit = (&'static str, Box<dyn Fn(&mut World)>);
    let edits: Vec<Edit> = vec![
        ("a movable mesh moved", Box::new(move |w| w.set_transform(13, at(0.1, -0.3, 0.9), glam::Quat::from_rotation_z(0.5), Vec3::ONE).unwrap())),
        ("a driven mesh moved", Box::new(move |w| assert!(w.place_driven(14, at(-0.2, 0.3, 1.0), glam::Quat::from_rotation_z(-0.4))))),
        ("an instanced object's copy moved", Box::new(move |w| w.set_instances(15, 2, Some(copies(-0.2)), None, None).unwrap())),
        (
            "an instanced object's copy mirrored",
            Box::new(move |w| {
                let mirror = glam::Mat4::from_translation(Vec3::new(-0.2, -0.5, 0.4)) * glam::Mat4::from_scale(Vec3::new(-1.0, 1.5, 1.0));
                w.set_instances(15, 2, Some([mirror.to_cols_array(), glam::Mat4::from_translation(Vec3::new(0.6, 0.6, 0.8)).to_cols_array()].concat()), None, None).unwrap()
            }),
        ),
        (
            "all three moved at once",
            Box::new(move |w| {
                w.set_transform(13, at(0.5, -0.1, 0.5), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
                assert!(w.place_driven(14, at(-0.7, 0.1, 0.6), glam::Quat::IDENTITY));
                w.set_instances(15, 2, Some(copies(-0.9)), None, None).unwrap();
            }),
        ),
        (
            "a mesh added, the driven one moved",
            Box::new(move |w| {
                w.set_object(16, "added".into(), None, mesh(true), true, false).unwrap();
                w.set_transform(16, at(0.0, 0.65, 0.5), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
                assert!(w.place_driven(14, at(-0.3, -0.1, 1.1), glam::Quat::IDENTITY));
            }),
        ),
        (
            "the added mesh removed, the movable one moved",
            Box::new(move |w| {
                w.remove(16);
                w.set_transform(13, at(0.2, 0.2, 0.7), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            }),
        ),
        // (Scene code hides by scaling to 0: the instance stands at a point where no ray sees it, and comes back.)
        ("the movable mesh scaled to nothing", Box::new(move |w| w.set_transform(13, at(0.2, 0.2, 0.7), glam::Quat::IDENTITY, Vec3::ZERO).unwrap())),
        ("the movable mesh back at its size", Box::new(move |w| w.set_transform(13, at(-0.1, 0.3, 0.8), glam::Quat::IDENTITY, Vec3::ONE).unwrap())),
    ];
    for (what, edit) in &edits {
        edit(&mut w);
        let builds = live.top_builds;
        let rebuilt = live.commit(&mut w).unwrap();
        // (Software traversal places some of these another way, and may rebuild: the picture holds either way.)
        assert!(!(rebuilt && live.g.hwrt), "{what}: in place ({:?})", live.fallback);
        assert_eq!(live.top_builds - builds, u32::from(!rebuilt), "{what}: one build above the triangles a commit, whatever moved");
        assert!(live.sc.instances.iter().all(|i| i.world.is_finite() && i.world.determinant() != 0.0), "{what}: every instance has a size above the triangles");
        let mut fresh = open(&w).unwrap();
        forget(&mut live);
        let (a, b) = (picture(&mut live, 24), picture(&mut fresh, 24));
        // (0.02 to 0.08 steps as measured; 0.9 after a move with nothing built above the triangles.)
        assert!(apart(&a, &b) < 0.2, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
    }
}

/// An instanced object whose copies emit is gone from the picture once it is removed.
#[test]
fn an_emitting_instanced_object_removed_is_gone() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let mut w = world();
    w.set_object(15, "copies".into(), None, Kind::Instanced { geometry: 3, procedural: false, materials: vec![5], capacity: 2 }, true, false).unwrap();
    let copies = [glam::Mat4::from_translation(Vec3::new(-0.6, -0.5, 0.4)).to_cols_array(), glam::Mat4::from_translation(Vec3::new(0.5, 0.6, 0.8)).to_cols_array()].concat();
    w.set_instances(15, 2, Some(copies), None, None).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let with = picture(&mut live, 24);
    w.remove(15);
    live.commit(&mut w).unwrap();
    let mut fresh = open(&w).unwrap();
    forget(&mut live);
    let (a, b) = (picture(&mut live, 24), picture(&mut fresh, 24));
    assert!(apart(&with, &b) > 1.0, "the copies were in the picture ({:.2} steps)", apart(&with, &b));
    assert!(apart(&a, &b) < 0.2, "removed: the picture is {:.2} steps from a build's without it", apart(&a, &b));
}

/// An instanced object an edit added in place keeps each copy's own data when its node's data changes, as one the
/// build placed does: the objects table's entries of its copies against a build's.
#[test]
fn an_instanced_object_added_in_place_keeps_its_copies_data() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let mut w = world();
    // (A mesh with its own BLAS: the scene has instances, so another instanced mesh is added in place.)
    w.set_object(14, "own".into(), None, Kind::Mesh { geometry: 3, material: 1, own_blas: true, materials: vec![] }, true, false).unwrap();
    w.set_transform(14, Vec3::new(-0.6, 0.5, 0.7), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    let mut live = match open(&w) {
        Ok(c) if c.g.hwrt => c,
        Ok(_) => return eprintln!("skipped: no hardware RT"),
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    w.set_object(17, "copies".into(), None, Kind::Instanced { geometry: 3, procedural: false, materials: vec![1], capacity: 2 }, true, false).unwrap();
    let copies = [glam::Mat4::from_translation(Vec3::new(-0.6, -0.5, 0.4)).to_cols_array(), glam::Mat4::from_translation(Vec3::new(0.5, 0.6, 0.8)).to_cols_array()].concat();
    w.set_instances(17, 2, Some(copies), None, Some(vec![1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0])).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "added in place ({:?})", live.fallback);
    w.set_custom(17, [9.0; 4]).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "its node's data: in place");
    let fresh = open(&w).unwrap();
    let entries = |c: &LiveCore| {
        let (place, st) = (*c.sc.tables.retained.instanced(17).expect("placed as instances"), c.sc.tables.stride);
        (0..place.capacity as usize).map(|i| c.sc.tables.objects[(place.object as usize + i) * st + 2]).collect::<Vec<_>>()
    };
    assert_eq!(entries(&live), entries(&fresh), "each copy's data, in place against a build's");
    assert_eq!(entries(&fresh), [[1.0, 2.0, 3.0, 4.0], [5.0, 6.0, 7.0, 8.0]]);
}

/// What the kernel's light sampling reads against the triangles it stands for, on the GPU: every emitter of the list
/// has the light tree's path code for it, and one that is alive its triangle's rows (an instance's: its mesh's
/// triangle placed by the instance, to rounding), its instance and moving flag, and a ray that hits its triangle
/// finds it (the attributes' number, from the instance's first).
pub(super) fn list_is_its_triangles(what: &str, c: &LiveCore) {
    use crate::heap::Stream;
    let read = |b: &wgpu::Buffer, at: u64, bytes: u64| -> Vec<u8> { read_back(c, b, at, bytes) };
    let (tables, up) = (&c.sc.tables, &c.sc.up);
    let size = std::mem::size_of::<crate::GpuEmitterTri>();
    let list = read(&up.heap.buffer, up.heap.at(Table::EmitterTris), (tables.emitter_tris.len() * size) as u64);
    // (The triangles as the kernel reads them: three indices each; the vertices.)
    let vertices: Vec<crate::indexed::Vertex> = read_back(c, &up.vertices, 0, up.vertices.size());
    let index: Vec<u32> = read_back(c, &up.words.buffer, up.words.at(Stream::Indices), up.words.cap(Stream::Indices));
    // (Software traversal: the trees' leaves, whose ids say a mesh's triangle's section and its index there.)
    let leaves: Vec<crate::indexed::Leaf> = if c.g.hwrt { vec![] } else { read_back(c, &up.bg_parts.leaves, 0, up.bg_parts.leaves.size() / crate::indexed::LEAF_BYTES as u64 * crate::indexed::LEAF_BYTES as u64) };
    let codes = crate::emitter_codes(&tables.emitter_tris, &crate::emitter_order(&tables.emitter_tris, tables.light_tree.as_ref()), tables.light_tree.as_ref());
    // (The CDF as the kernel reads it: an emitter that is not the tree's is found by the entry its code names.)
    let cdf = read(&up.heap.buffer, up.heap.at(Table::Emitters), (tables.emitter_tris.len() * 16) as u64);
    let record_size = std::mem::size_of::<scene::GpuInstance>();
    let records = read(&up.heap.buffer, up.heap.at(Table::Instances), (c.sc.gpu_instances.len() * record_size) as u64);
    let gpu_rows = read(&up.words.buffer, up.words.at(crate::heap::Stream::Rows), up.words.cap(crate::heap::Stream::Rows));
    let mut alive = 0;
    for (i, e) in tables.emitter_tris.iter().enumerate() {
        let r: crate::GpuEmitterTri = bytemuck::pod_read_unaligned(&list[i * size..][..size]);
        let code = codes[i];
        assert_eq!(r.code, code, "{what}: emitter {i}'s code (its path in the tree, or its entry in the CDF)");
        if code & !crate::EMITTER_MOVES < 1 << crate::ltree::PATH_BITS {
            let entry: [u32; 4] = bytemuck::pod_read_unaligned(&cdf[(code & !crate::EMITTER_MOVES) as usize * 16..][..16]);
            assert_eq!(entry[0], i as u32, "{what}: the CDF entry emitter {i}'s code names is its own");
        }
        if e.area <= 0.0 {
            continue;
        }
        // (A mesh's indices count from its instance's first vertex.)
        let base = c.sc.instances[e.inst as usize].verts;
        let p: [glam::Vec3A; 3] = std::array::from_fn(|k| glam::Vec3A::from_slice(&vertices[(base + index[e.tri as usize * 3 + k]) as usize][0][..3]));
        // (The record as the GPU has it.)
        let (inst, record) = (&c.sc.instances[e.inst as usize], bytemuck::pod_read_unaligned::<scene::GpuInstance>(&records[e.inst as usize * record_size..][..record_size]));
        let placed = [inst.world.transform_point3(p[0].into()), inst.world.transform_vector3((p[1] - p[0]).into()), inst.world.transform_vector3((p[2] - p[0]).into())];
        assert_eq!(record.info[2], inst.verts, "{what}: instance {}'s record has its mesh's first vertex", e.inst);
        assert_eq!((r.tri, r.inst, r.code, r.part), (e.tri, e.inst, code, e.part), "{what}: emitter {i}'s words (its triangle, its instance, its code, its section)");
        for (got, want) in [r.v0, r.e1, r.e2].into_iter().zip(placed) {
            assert!((glam::Vec3::from(got) - want).length() <= 1e-4 * (1.0 + want.length()), "{what}: emitter {i}'s triangle {got:?}, its instance places it at {want:?}");
        }
        // Its section's row as the GPU has it says the material and where the section's emitters start, the
        // triangle its index among them: its place after the section's first triangle (hardware traversal), or
        // what its tree's leaf says (software traversal: a tree has a mesh's triangles in its own order).
        let at = (record.info[3] + e.part) as usize;
        let row: scene::Row = bytemuck::pod_read_unaligned(&gpu_rows[at * 16..][..16]);
        assert_eq!(row, c.sc.rows[at], "{what}: row {at} on the GPU is the scene's");
        assert_eq!(record.info[3], inst.rows, "{what}: instance {}'s record has its rows", e.inst);
        assert!(inst.first_emitter <= i as u32, "{what}: emitter {i} is of instance {}'s run, from {}", e.inst, inst.first_emitter);
        let rank = if c.g.hwrt {
            e.tri.wrapping_sub(row[1])
        } else {
            let l = &leaves[e.tri as usize];
            assert_eq!(l[0][3].to_bits(), e.part, "{what}: triangle {}'s leaf has its section", e.tri);
            l[1][3].to_bits()
        };
        assert_eq!((row[2].wrapping_add(rank), scene::row_material(&row)), (i as u32, e.mat), "{what}: triangle {} of instance {} finds its emitter, of its row's material", e.tri, e.inst);
        alive += 1;
    }
    assert!(alive > 0, "{what}: the list has emitters");
}

/// A glass mesh added in place is drawn as a build draws it, whether the scene had glass on an instance or not: a
/// mesh that is all glass needs nothing of the kernel (its instances are out of a shadow ray's way by their mask).
/// And a material of an instance's triangles that turns glass rebuilds.
#[test]
fn a_glass_mesh_added_is_drawn_as_a_build_draws_it() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    for has in [true, false] {
        let mut w = world();
        w.set_material(7, serde_json::from_value(serde_json::json!({ "name": "glass", "color": [0.5, 0.5, 0.5], "opacity": 1, "metalness": 0, "roughness": 0, "emissive": [0, 0, 0], "emissiveIntensity": 0, "doubleSided": true, "transmission": 1, "ior": 1.5 })).unwrap());
        let mesh = |geometry, material| Kind::Mesh { geometry, material, own_blas: true, materials: vec![] };
        // (A mesh with its own BLAS: the scene has instances either way.)
        w.set_object(14, "own".into(), None, mesh(3, 1), true, false).unwrap();
        w.set_transform(14, Vec3::new(-0.6, 0.5, 0.7), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
        if has {
            w.set_object(18, "glass".into(), None, mesh(3, 7), true, false).unwrap();
            w.set_transform(18, Vec3::new(0.8, -0.7, 0.4), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
        }
        let mut live = match open(&w) {
            Ok(c) if c.g.hwrt => c,
            Ok(_) => return eprintln!("skipped: no hardware RT"),
            Err(e) => return eprintln!("skipped: {e}"),
        };
        w.take_changes();
        assert_eq!(live.sc.up.kernel.features & gpu::F_IGLASS, 0, "no mesh has glass among other triangles");
        let before = picture(&mut live, 24);
        // A pane before the wall, in the sun's and the lamp's light.
        w.set_object(19, "pane".into(), None, mesh(2, 7), true, false).unwrap();
        w.set_transform(19, Vec3::new(0.1, 0.0, 0.9), glam::Quat::from_rotation_y(0.4), Vec3::splat(0.5)).unwrap();
        assert!(!live.commit(&mut w).unwrap(), "glass on an instance already: {has}: in place ({:?})", live.fallback);
        let pane = live.sc.instances.iter().find(|i| i.name == "pane").expect("the pane is an instance");
        assert!(!pane.cast_shadow, "an instance of a mesh that is all glass casts no shadow");
        let mut fresh = open(&w).unwrap();
        forget(&mut live);
        let (a, b) = (picture(&mut live, 64), picture(&mut fresh, 64));
        assert!(apart(&before, &b) > 0.5, "the pane is in the picture ({:.2} steps)", apart(&before, &b));
        assert!(apart(&a, &b) < 0.5, "glass on an instance already: {has}: the picture is {:.2} steps from a build's", apart(&a, &b));
        // A material of instances' triangles that turns glass (the mesh of its own, and the wall), and is plain
        // again: their rows and their masks say so, in place.
        w.set_material(1, serde_json::from_value(serde_json::json!({ "name": "m", "color": [0.8, 0.4, 0.8], "opacity": 1, "metalness": 0, "roughness": 1, "emissive": [1, 1, 1], "emissiveIntensity": 0, "doubleSided": true, "transmission": 1, "ior": 1.5 })).unwrap());
        assert!(!live.commit(&mut w).unwrap(), "a material of instances' triangles turned glass: in place ({:?})", live.fallback);
        let wall = live.sc.instances.iter().find(|i| i.name == "wall").expect("the wall is an instance");
        assert!(!wall.cast_shadow && wall.bits & scene::INST_GLASS != 0, "the wall is glass: it casts no shadow");
        let mut fresh = open(&w).unwrap();
        forget(&mut live);
        let (a, b) = (picture(&mut live, 64), picture(&mut fresh, 64));
        assert!(apart(&a, &b) < 0.5, "a material turned glass: the picture is {:.2} steps from a build's", apart(&a, &b));
        w.set_material(1, serde_json::from_value(serde_json::json!({ "name": "m", "color": [0.8, 0.4, 0.8], "opacity": 1, "metalness": 0, "roughness": 1, "emissive": [1, 1, 1], "emissiveIntensity": 0, "doubleSided": true })).unwrap());
        assert!(!live.commit(&mut w).unwrap(), "the material plain again: in place ({:?})", live.fallback);
        let wall = live.sc.instances.iter().find(|i| i.name == "wall").expect("the wall is an instance");
        assert!(wall.cast_shadow && wall.bits & scene::INST_GLASS == 0, "the wall casts its shadow again");
        let mut fresh = open(&w).unwrap();
        forget(&mut live);
        let (c, b) = (picture(&mut live, 64), picture(&mut fresh, 64));
        assert!(apart(&c, &b) < 0.5, "the material plain again: the picture is {:.2} steps from a build's", apart(&c, &b));
        assert!(apart(&a, &c) > 0.5, "glass or not is in the picture ({:.2} steps)", apart(&a, &c));
    }
}

/// An instanced object's copies that emit, changed in place, are lit as a build lights them: a copy moved, made
/// larger, shown by the count, hidden by a matrix scaled to 0 and by the count, the node's power changed, the object
/// removed; with and without a light tree. After each: no rebuild, the light list is its triangles, the emitters'
/// weights are a build's, and so is the picture; and the tree's moving subtree is no wider for a copy that is not
/// shown (one waits 300 m away), nor for an object that was removed.
#[test]
fn emitting_copies_changed_in_place_are_lit_as_a_build_lights_them() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    for tree in [false, true] {
        let mut w = world();
        // (The sun and the lamp away: the copies light the scene.)
        w.set_visible(20, false).unwrap();
        w.set_visible(12, false).unwrap();
        w.set_object(15, "copies".into(), None, Kind::Instanced { geometry: 3, procedural: false, materials: vec![5], capacity: 3 }, true, false).unwrap();
        let at = |x: f32, y: f32, z: f32, s: f32| glam::Mat4::from_scale_rotation_translation(Vec3::splat(s), glam::Quat::from_rotation_y(0.3), Vec3::new(x, y, z)).to_cols_array();
        let set = |w: &mut World, count: u32, m: [[f32; 16]; 3]| w.set_instances(15, count, Some(m.concat()), None, None).unwrap();
        // (The third copy waits far away, past the count.)
        let (b, c, far) = (at(0.5, 0.5, 1.0, 0.4), at(0.0, 0.0, 1.4, 0.4), at(300.0, 0.0, 1.4, 0.4));
        set(&mut w, 2, [at(-0.6, -0.4, 0.8, 0.4), b, far]);
        // (Another such object, one copy, stays: what is left in the tree's moving subtree when the first is removed.)
        w.set_object(16, "another".into(), None, Kind::Instanced { geometry: 3, procedural: false, materials: vec![5], capacity: 1 }, true, false).unwrap();
        w.set_instances(16, 1, Some(at(0.7, -0.6, 0.9, 0.3).to_vec()), None, None).unwrap();
        if tree {
            strip(&mut w);
        }
        let mut live = match open(&w) {
            Ok(c) => c,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        w.take_changes();
        if !live.g.hwrt {
            return;
        }
        assert!(live.sc.tables.retained.instanced(15).is_some_and(|p| p.mesh.is_some()), "the copies are instances");
        assert_eq!(live.sc.tables.light_tree.as_ref().is_some_and(|t| t.moving_count > 0), tree, "the copies' emitters are in the tree's moving subtree");
        list_is_its_triangles("emitting copies, as loaded", &live);
        // A copy that is not shown bounds nothing in the tree: the moving subtree holds the shown ones (within 2 m).
        let reach = |c: &LiveCore| c.sc.tables.light_tree.as_ref().and_then(|t| t.moving_sphere()).map_or(0.0, |s| s.1);
        assert!(reach(&live) < 10.0, "as loaded: the moving subtree reaches {} m", reach(&live));
        picture(&mut live, 4);
        type Edit = (&'static str, Box<dyn Fn(&mut World)>);
        let zero = glam::Mat4::from_scale(Vec3::ZERO).to_cols_array();
        let edits: Vec<Edit> = vec![
            ("a copy moved", Box::new(move |w| set(w, 2, [at(-0.2, -0.5, 1.1, 0.4), b, far]))),
            ("a copy three times larger", Box::new(move |w| set(w, 2, [at(-0.2, -0.5, 1.1, 1.2), b, far]))),
            ("a third copy shown", Box::new(move |w| set(w, 3, [at(-0.2, -0.5, 1.1, 1.2), b, c]))),
            ("a copy scaled to 0", Box::new(move |w| set(w, 3, [zero, b, c]))),
            ("two copies past the count", Box::new(move |w| set(w, 1, [at(-0.6, 0.4, 0.9, 0.8), b, c]))),
            ("the node's power", Box::new(move |w| w.set_power(15, 0.25).unwrap())),
            (
                "the object removed",
                Box::new(move |w| {
                    w.remove(15);
                }),
            ),
        ];
        for (what, edit) in &edits {
            let what = format!("{what}, {} a light tree", if tree { "with" } else { "without" });
            edit(&mut w);
            assert!(!live.commit(&mut w).unwrap(), "{what}: in place ({:?})", live.fallback);
            // (Removed without a tree's strip: no emitter is left to hold.)
            if live.sc.tables.emitter_tris.iter().any(|e| e.area > 0.0) {
                list_is_its_triangles(&what, &live);
            }
            // (The two objects' copies are a metre apart; the one left when the first is removed is 0.1 m wide.)
            if tree {
                let alone = what.starts_with("the object removed");
                assert!(reach(&live) < if alone { 0.3 } else { 10.0 } && (alone || reach(&live) > 0.3), "{what}: the moving subtree reaches {} m", reach(&live));
            }
            lit_as_a_build(&what, &mut live, &mut open(&w).unwrap());
        }
    }
}

/// The emitters' total weight as the kernel reads it: the header of their table on the GPU.
pub(super) fn kernel_total(c: &LiveCore) -> f32 {
    let heap = &c.sc.up.heap;
    let n = c.sc.tables.emitter_tris.len();
    if n == 0 {
        return 0.0;
    }
    read_back::<[f32; 4]>(c, &heap.buffer, heap.at(Table::Emitters) + crate::emitter_header(n) as u64 * 16, 16)[0][0]
}

/// A view that took edits in place against one built from the edited world: the emitters that weigh something are as
/// many, each weighs what a build's does where a build's is, the kernel's total weight is a build's, and so is the
/// picture after 64 frames.
pub(super) fn lit_as_a_build(what: &str, live: &mut LiveCore, fresh: &mut LiveCore) {
    let weights = |c: &LiveCore| {
        let t = &c.sc.tables;
        let mut v: Vec<(f32, [f32; 3])> = t.emitter_tris.iter().map(|e| (crate::emitter_power(e, &t.materials, &t.objects, t.stride), e.c)).filter(|(p, _)| *p > 0.0).collect();
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        v
    };
    let (wl, wf) = (weights(live), weights(fresh));
    assert_eq!(wl.len(), wf.len(), "{what}: as many emitters weigh something as in a build");
    for (l, f) in wl.iter().zip(&wf) {
        assert!((l.0 - f.0).abs() <= 1e-5 * f.0 && (Vec3::from(l.1) - Vec3::from(f.1)).length() <= 1e-4, "{what}: an emitter weighs {l:?}, a build's {f:?}");
    }
    forget(live);
    let (a, b) = (picture(live, 64), picture(fresh, 64));
    // (After a frame: the weights an edit left dirty are made by then.)
    let (tl, tf) = (kernel_total(live), kernel_total(fresh));
    assert!((tl - tf).abs() <= 1e-4 * tf.abs(), "{what}: the kernel's total weight {tl}, a build's {tf}");
    // (And the build's table, which its first frame made on the GPU, is what the CPU makes of the same scene.)
    weights_as_the_cpus(&format!("{what}, the build"), fresh);
    assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
}

/// An instanced object whose copies emit, added in place, is lit as a build lights it; so it is after its copies
/// changed in place (one moved, one more shown) and after it was removed. With and without a light tree. After each:
/// no rebuild, the light list is its triangles, the weights and the picture are a build's.
#[test]
fn an_emitting_instanced_object_added_in_place_is_lit_as_a_build_lights_it() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    for tree in [false, true] {
        let mut w = world();
        // (The sun and the lamp away: the copies will light the scene. A mesh with its own BLAS: the scene has
        // instances, so an instanced mesh is added in place.)
        w.set_visible(20, false).unwrap();
        w.set_visible(12, false).unwrap();
        w.set_object(14, "own".into(), None, Kind::Mesh { geometry: 3, material: 1, own_blas: true, materials: vec![] }, true, false).unwrap();
        w.set_transform(14, Vec3::new(-0.6, 0.5, 0.7), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
        if tree {
            strip(&mut w);
        }
        let mut live = match open(&w) {
            Ok(c) if c.g.hwrt => c,
            Ok(_) => return eprintln!("skipped: no hardware RT"),
            Err(e) => return eprintln!("skipped: {e}"),
        };
        w.take_changes();
        picture(&mut live, 4);
        let at = |x: f32, y: f32, z: f32, s: f32| glam::Mat4::from_scale_rotation_translation(Vec3::splat(s), glam::Quat::from_rotation_y(0.3), Vec3::new(x, y, z)).to_cols_array();
        let set = |w: &mut World, count: u32, m: [[f32; 16]; 3]| w.set_instances(15, count, Some(m.concat()), None, None).unwrap();
        let (b, c) = (at(0.5, 0.5, 1.0, 0.4), at(0.0, 0.0, 1.4, 0.4));
        type Edit = (&'static str, Box<dyn Fn(&mut World)>);
        let edits: Vec<Edit> = vec![
            (
                "added",
                Box::new(move |w| {
                    w.set_object(15, "copies".into(), None, Kind::Instanced { geometry: 3, procedural: false, materials: vec![5], capacity: 3 }, true, false).unwrap();
                    set(w, 2, [at(-0.6, -0.4, 0.8, 0.4), b, c]);
                }),
            ),
            ("a copy moved, a third shown", Box::new(move |w| set(w, 3, [at(-0.2, -0.5, 1.1, 0.8), b, c]))),
            (
                "removed",
                Box::new(move |w| {
                    w.remove(15);
                }),
            ),
        ];
        let mut run = 0;
        for (what, edit) in &edits {
            let what = format!("an emitting instanced object {what} in place, {} a light tree", if tree { "with" } else { "without" });
            edit(&mut w);
            assert!(!live.commit(&mut w).unwrap(), "{what}: in place ({:?})", live.fallback);
            // Its copies' rows: a run of the room's, the room's again once it is removed.
            match live.sc.tables.retained.instanced(15) {
                Some(place) => {
                    run = live.sc.instances[place.first as usize].rows;
                    assert!((0..3).all(|i| live.sc.instances[place.first as usize + i].rows == run + i as u32) && !rows_free(&live, run, 3), "{what}: a row a copy, in a run");
                }
                None => assert!(rows_free(&live, run, 3), "{what}: its rows are the room's again"),
            }
            if live.sc.tables.emitter_tris.iter().any(|e| e.area > 0.0) {
                list_is_its_triangles(&what, &live);
            }
            lit_as_a_build(&what, &mut live, &mut open(&w).unwrap());
        }
    }
}

/// 300 small emitting triangles: enough for a light tree.
pub(super) fn strip(w: &mut World) {
    let (mut positions, mut indices) = (vec![], vec![]);
    for q in 0..150u32 {
        let x = -1.5 + q as f32 * 0.02;
        positions.extend([x, -0.9, 0.2, x + 0.008, -0.9, 0.2, x + 0.008, -0.892, 0.2, x, -0.892, 0.2]);
        indices.extend([0, 1, 2, 0, 2, 3].map(|k| q * 4 + k));
    }
    w.set_geometry(6, Geometry { normals: [0.0, 0.0, 1.0].repeat(600), uvs: vec![0.0; 1200], positions, indices, groups: vec![], colors: vec![] }).unwrap();
    w.set_object(17, "strip".into(), None, Kind::Mesh { geometry: 6, material: 5, own_blas: false, materials: vec![] }, true, false).unwrap();
}

/// An emitter that changes size in place is lit as a build lights it: a movable model (its instance is scaled) and a
/// movable mesh (the CPU moves its triangles), the scene's main light, three times larger and three times smaller,
/// with and without a light tree. The weights it was given at load are not what its triangles are now.
#[test]
fn an_emitter_scaled_in_place_is_lit_as_a_build_lights_it() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    for (is_model, tree, grow) in [(true, false, true), (true, true, true), (false, false, true), (false, true, true), (true, false, false), (false, false, false)] {
        let what = format!("a movable {} {} in place, {} a light tree", if is_model { "model" } else { "mesh" }, if grow { "three times larger" } else { "three times smaller" }, if tree { "with" } else { "without" });
        let mut w = world();
        // (The sun and the lamp away: the emitter lights the scene.)
        w.set_visible(20, false).unwrap();
        w.set_visible(12, false).unwrap();
        let (small, large) = if is_model { (0.05f32, 0.15f32) } else { (0.4, 1.2) };
        let (from, to) = if grow { (small, large) } else { (large, small) };
        if is_model {
            w.set_object(31, "movable".into(), None, Kind::Model { uri: "tests/render/data/panel.glb".into(), nodes: None, animation: None, functions: vec![] }, true, true).unwrap();
            w.set_power(31, 60.0).unwrap();
        } else {
            w.set_object(31, "movable".into(), None, Kind::Mesh { geometry: 3, material: 5, own_blas: false, materials: vec![] }, true, true).unwrap();
            w.set_power(31, 1.5).unwrap();
        }
        w.set_transform(31, Vec3::new(0.5, -0.5, 0.6), glam::Quat::IDENTITY, Vec3::splat(from)).unwrap();
        if tree {
            strip(&mut w);
        }
        let mut live = match open(&w) {
            Ok(c) => c,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        w.take_changes();
        if !live.g.hwrt {
            return;
        }
        assert_eq!(live.sc.tables.light_tree.is_some(), tree, "{what}");
        picture(&mut live, 4);
        w.set_transform(31, Vec3::new(0.2, -0.2, 0.9), glam::Quat::from_rotation_z(0.5), Vec3::splat(to)).unwrap();
        assert!(!live.commit(&mut w).unwrap(), "{what}: in place ({:?})", live.fallback);
        let mut fresh = open(&w).unwrap();
        forget(&mut live);
        let (a, b) = (picture(&mut live, 64), picture(&mut fresh, 64));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
    }
}

/// Power edits of emitters (a game flashing its glowing bodies every frame) write only the light list's codes that
/// changed (`LoadedScene::codes_sent`: each code is a write of its own, and rewriting a list of 133 k moving emitters
/// cost a frame 470 ms). After several, an emitter moved between them, and two materials of still meshes that start
/// emitting one after the other (emitters added in place, their records made with code 0), every emitter on the GPU
/// has its code: with emitters that move (their codes stay), and in a scene whose emitters all stand still, where the
/// light tree has a slot for the added ones and the second material's regrows it (the first one's codes change).
#[test]
fn power_edits_keep_the_light_lists_codes() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    let late = |emissive: f32| serde_json::from_value(serde_json::json!({ "name": "late", "color": [0.2, 0.2, 0.2], "opacity": 1, "metalness": 0, "roughness": 1, "emissive": [1.0, 0.6, 0.3], "emissiveIntensity": emissive, "doubleSided": true })).unwrap();
    for (tree, moving) in [(true, true), (false, true), (true, false)] {
        let what = |s: &str| format!("{s}, {}, {} a light tree", if moving { "emitters that move" } else { "still emitters" }, if tree { "with" } else { "without" });
        let mut w = world();
        w.set_material(6, late(0.0));
        w.set_material(7, late(0.0));
        // Two that emit (moving or not), and two still meshes of the materials that emit later, of their own BLASes
        // (the scene edits meshes: a tree without moving emitters has a slot for emitters added in place).
        for (id, x, material, movable) in [(13u32, 0.35f32, 5u32, moving), (14, -0.35, 5, moving), (15, 0.0, 6, false), (16, -0.7, 7, false)] {
            w.set_object(id, format!("mesh{id}"), None, Kind::Mesh { geometry: 3, material, own_blas: !movable, materials: vec![] }, true, movable).unwrap();
            w.set_transform(id, Vec3::new(x, -0.45, 0.6), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
        }
        if tree {
            strip(&mut w);
        }
        let mut live = match open(&w) {
            Ok(c) => c,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        w.take_changes();
        if !live.g.hwrt {
            return;
        }
        assert_eq!(live.sc.tables.light_tree.as_ref().map(|t| t.dynamic.is_some()), tree.then_some(!moving), "{}: the tree's slot", what("as loaded"));
        list_is_its_triangles(&what("as loaded"), &live);
        for (k, power) in [3.0f32, 0.5, 2.0].into_iter().enumerate() {
            if k > 0 {
                w.set_material(5 + k as u32, late(30.0));
            }
            w.set_power(13, power).unwrap();
            if moving {
                w.set_transform(14, Vec3::new(-0.35 + 0.1 * k as f32, -0.45, 0.6), glam::Quat::from_rotation_z(0.3 * k as f32), Vec3::ONE).unwrap();
            }
            live.commit(&mut w).unwrap();
            list_is_its_triangles(&what(&format!("power {power}{}", if k > 0 { " and a material that starts emitting" } else { "" })), &live);
        }
        let t = &live.sc.tables;
        let emitting = t.emitter_tris.iter().filter(|e| crate::emitter_power(e, &t.materials, &t.objects, t.stride) > 0.0).count();
        assert!(emitting >= 8, "{}: the late materials' emitters were added ({emitting} emit)", what("at the end"));
    }
}

/// The light list's copies of its emitters' triangles follow them: as loaded, after an emitter the CPU moves has
/// moved (in the light tree's moving subtree, and without a tree), after an emitting mesh a body drives has moved,
/// after a model's placement or its clip has moved its emitters, after a particle's pass has placed it, and after
/// the edits that make emitters in place (a mesh added, given other triangles and removed, with the tree's slot for
/// them; a material that starts emitting): the moves and edits also against a build's picture.
#[test]
fn the_light_list_holds_its_triangles() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new("."), &presets, 96, 54));
    // An emitter that moves: a movable mesh is an instance of its mesh, its emitters its instance's.
    for tree in [true, false] {
        let mut w = world();
        w.set_object(13, "mover".into(), None, Kind::Mesh { geometry: 3, material: 5, own_blas: false, materials: vec![] }, true, true).unwrap();
        w.set_transform(13, Vec3::new(0.35, -0.45, 0.6), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
        if tree {
            strip(&mut w);
        }
        let mut live = match open(&w) {
            Ok(c) => c,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        w.take_changes();
        assert_eq!(live.sc.tables.light_tree.as_ref().is_some_and(|t| t.moving_count > 0), tree, "the mover is in the tree's moving subtree");
        assert!(live.sc.tables.emitter_tris.iter().any(|e| e.inst != crate::NO_INST && e.moves), "the mover's emitters are its instance's");
        list_is_its_triangles("a moving emitter, as loaded", &live);
        w.set_transform(13, Vec3::new(0.1, -0.3, 0.9), glam::Quat::from_rotation_z(0.5), Vec3::ONE).unwrap();
        let rebuilt = live.commit(&mut w).unwrap();
        assert!(!(rebuilt && live.g.hwrt), "the mover moved in place ({:?})", live.fallback);
        list_is_its_triangles("a moving emitter, moved", &live);
    }
    // An emitting mesh a body drives: an instance of its mesh, whose emitters follow it.
    let mut w = world();
    w.set_object(13, "driven".into(), None, Kind::Mesh { geometry: 3, material: 5, own_blas: true, materials: vec![] }, true, false).unwrap();
    w.set_driven(13).unwrap();
    w.set_transform(13, Vec3::new(-0.6, 0.5, 0.7), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    let mut live = open(&w).unwrap();
    w.take_changes();
    assert!(live.sc.tables.emitter_tris.iter().any(|e| e.inst != crate::NO_INST && e.moves), "the driven mesh's emitters are its instance's");
    list_is_its_triangles("a driven emitting mesh, as loaded", &live);
    assert!(w.place_driven(13, Vec3::new(-0.2, 0.3, 1.0), glam::Quat::from_rotation_z(-0.4)));
    let rebuilt = live.commit(&mut w).unwrap();
    assert!(!(rebuilt && live.g.hwrt), "the driven mesh moved in place ({:?})", live.fallback);
    list_is_its_triangles("a driven emitting mesh, moved", &live);
    // A model's emitters (tests/render/data/panel.glb: a grey quad, then a quad that only emits: its emitting triangles
    // are not its mesh's first): a placement that stays, one that is movable and moves, and one posed by a clip that
    // moves its node (a rigid model: the node is an instance), each against a build's picture.
    let open_at_root = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let model = |animation| Kind::Model { uri: "tests/render/data/panel.glb".into(), nodes: None, animation, functions: vec![] };
    let slide = |time| Some(crate::desc::Animation { clip: "slide".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let small = Vec3::splat(0.05);
    let mut w = world();
    w.set_object(30, "still".into(), None, model(None), true, false).unwrap();
    w.set_transform(30, Vec3::new(-0.6, -0.5, 0.6), glam::Quat::from_rotation_y(0.4), small).unwrap();
    w.set_object(31, "movable".into(), None, model(None), true, true).unwrap();
    w.set_transform(31, Vec3::new(0.5, -0.5, 0.6), glam::Quat::IDENTITY, small).unwrap();
    w.set_object(32, "posed".into(), None, model(slide(0.25)), true, false).unwrap();
    w.set_transform(32, Vec3::new(0.0, 0.6, 0.4), glam::Quat::IDENTITY, small).unwrap();
    let mut live = open_at_root(&w).unwrap();
    w.take_changes();
    if live.g.hwrt {
        let of_instances = live.sc.tables.emitter_tris.iter().filter(|e| e.inst != crate::NO_INST).count();
        assert_eq!(of_instances, 8, "the lamp's two, and two a placement of the model, each its instance's");
        // (An instance an edit moves in place has moving emitters: no light LOD from a centroid that goes stale, the
        // light tree's moving subtree. One that stays has not.)
        let moves = |id: u32| {
            let records: Vec<u32> = match &live.sc.tables.retained.proxies[&id].draw {
                scene::Draw::Instance(i) => vec![i.instance],
                scene::Draw::Rigid(r) => r.instances.iter().map(|&(_, i)| i).collect(),
                _ => vec![],
            };
            let of: Vec<bool> = live.sc.tables.emitter_tris.iter().filter(|e| records.contains(&e.inst)).map(|e| e.moves).collect();
            (of.len(), of.iter().all(|m| *m))
        };
        assert_eq!((moves(31), moves(32)), ((2, true), (2, true)), "the movable and the posed model's emitters move");
        assert!(live.sc.tables.emitter_tris.iter().filter(|e| e.inst != crate::NO_INST && !e.moves).count() == 4, "the lamp's and the still model's do not");
        list_is_its_triangles("a model's emitters, as loaded", &live);
        type Move = (&'static str, Box<dyn Fn(&mut World)>);
        let moves: Vec<Move> = vec![
            ("a movable model moved", Box::new(move |w| w.set_transform(31, Vec3::new(0.2, -0.2, 0.9), glam::Quat::from_rotation_z(0.5), small).unwrap())),
            ("a posed model's node moved by its clip", Box::new(move |w| w.set_animation(32, slide(0.75)).unwrap())),
        ];
        for (what, edit) in &moves {
            edit(&mut w);
            assert!(!live.commit(&mut w).unwrap(), "{what}: in place ({:?})", live.fallback);
            list_is_its_triangles(what, &live);
            let mut fresh = open_at_root(&w).unwrap();
            forget(&mut live);
            let (a, b) = (picture(&mut live, 24), picture(&mut fresh, 24));
            assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        }
    }
    // A light-sampled particle: collapsed as loaded, placed by its pass in the first frame.
    let mut w = world();
    w.set_particle_fn("spark", "fn pf_spark(i: PIn, p: array<vec4<f32>, 8>) -> POut { return POut(vec3<f32>(0.3, 0.2, 1.0), vec3<f32>(0.05, 0.0, 0.0), vec3<f32>(0.0, 0.05, 0.0), true, vec4<f32>(0.0)); }".into(), String::new());
    w.set_object(18, "sparks".into(), None, Kind::Particles { count: 3, emitter: "spark".into(), params: vec![], material: 5, emitter_area: 0.01 }, true, false).unwrap();
    let mut live = open(&w).unwrap();
    if live.g.hwrt {
        let spark = live.sc.tables.emitter_tris.iter().position(|e| e.nominal).expect("the particles are emitters");
        let side = |c: &LiveCore| {
            let at = c.sc.up.heap.at(Table::EmitterTris) + (spark * std::mem::size_of::<crate::GpuEmitterTri>()) as u64;
            let size = std::mem::size_of::<crate::GpuEmitterTri>() as u64;
            let to = c.g.device.create_buffer(&wgpu::BufferDescriptor { label: None, size, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
            let mut e = c.g.device.create_command_encoder(&Default::default());
            e.copy_buffer_to_buffer(&c.sc.up.heap.buffer, at, &to, 0, size);
            c.g.queue.submit([e.finish()]);
            to.slice(..).map_async(wgpu::MapMode::Read, |_| {});
            c.g.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
            let r: crate::GpuEmitterTri = bytemuck::pod_read_unaligned(&to.slice(..).get_mapped_range().unwrap());
            Vec3::from(r.e1).length()
        };
        list_is_its_triangles("a particle, as loaded", &live);
        assert_eq!(side(&live), 0.0, "a particle is collapsed until its pass places it");
        picture(&mut live, 1);
        list_is_its_triangles("a particle, placed", &live);
        assert!(side(&live) > 0.01, "the list has the particle where its pass placed it ({})", side(&live));
    }
    // Emitters made in place, in a scene with the tree's slot for them (one that has a mesh of its own: its geometry
    // can be edited).
    let mut w = world();
    strip(&mut w);
    w.set_material(7, serde_json::from_value(serde_json::json!({ "name": "m", "color": [0.5, 0.5, 0.5], "opacity": 1, "metalness": 0, "roughness": 1, "emissive": [0, 0, 0], "emissiveIntensity": 0, "doubleSided": true })).unwrap());
    w.set_object(14, "own".into(), None, Kind::Mesh { geometry: 3, material: 7, own_blas: true, materials: vec![] }, true, false).unwrap();
    w.set_transform(14, Vec3::new(-0.6, 0.5, 0.7), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    let mut live = open(&w).unwrap();
    w.take_changes();
    list_is_its_triangles("as loaded", &live);
    if !live.g.hwrt {
        return;
    }
    assert!(live.sc.tables.light_tree.as_ref().is_some_and(|t| t.dynamic.is_some()), "the tree has the slot");
    type Edit = (&'static str, Box<dyn Fn(&mut World)>);
    let quad = |s: f32| Geometry { positions: vec![-s, -s, 0.0, s, -s, 0.0, s, s, 0.0, -s, s, 0.0], normals: [0.0, 0.0, 1.0].repeat(4), uvs: vec![0.0; 8], indices: vec![0, 1, 2, 0, 2, 3], groups: vec![], colors: vec![] };
    let edits: Vec<Edit> = vec![
        (
            "an emitting mesh added",
            Box::new(move |w| {
                w.set_geometry(8, quad(0.25)).unwrap();
                w.set_object(16, "added".into(), None, Kind::Mesh { geometry: 8, material: 5, own_blas: true, materials: vec![] }, true, false).unwrap();
                w.set_transform(16, Vec3::new(0.0, 0.65, 0.5), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
            }),
        ),
        ("the added mesh's triangles changed", Box::new(move |w| w.set_geometry(8, quad(0.15)).unwrap())),
        ("a material starts emitting", Box::new(|w| w.set_material(1, serde_json::from_value(serde_json::json!({ "name": "m", "color": [0.8, 0.4, 0.8], "opacity": 1, "metalness": 0, "roughness": 1, "emissive": [1, 1, 1], "emissiveIntensity": 2, "doubleSided": true })).unwrap()))),
        ("the added mesh removed", Box::new(|w| drop(w.remove(16)))),
    ];
    for (what, edit) in &edits {
        let before = live.sc.tables.emitter_tris.len();
        let added = live.sc.tables.retained.instance(16).map(|i| i.instance);
        edit(&mut w);
        assert!(!live.commit(&mut w).unwrap(), "{what}: in place ({:?})", live.fallback);
        list_is_its_triangles(what, &live);
        // (An instance that is gone lights nothing: its run of the list has no weight.)
        if live.sc.tables.retained.instance(16).is_none() {
            let left: Vec<f32> = live.sc.tables.emitter_tris.iter().filter(|e| Some(e.inst) == added).map(|e| e.area).collect();
            assert!(!left.is_empty() && left.iter().all(|a| *a == 0.0), "{what}: the removed instance's emitters keep no weight ({left:?})");
        }
        // (A mesh given other triangles takes its entries back; the other edits that add emitters make new ones.)
        let grew = live.sc.tables.emitter_tris.len() > before;
        assert_eq!(grew, matches!(*what, "an emitting mesh added" | "a material starts emitting"), "{what}: the list's length");
        // (The list agrees with the instances; that the instances are where a build puts them is the picture's to say.)
        let mut fresh = open(&w).unwrap();
        forget(&mut live);
        let (a, b) = (picture(&mut live, 24), picture(&mut fresh, 24));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
    }
}

