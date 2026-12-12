use super::*;

/// A posed rigid model with nodes its clip leaves alone (tests/render/data/panel-slider.glb: a panel that emits on
/// a node 5 m along x, a grey quad on a node the clip moves) is posed and moved in place: a new pose moves the
/// node's instance alone; one moved takes the part left alone with it, whose emitters are moving ones from that
/// first move (still ones, in the light tree, until then), movable object or not. Each time the light list is its
/// triangles and the picture a build's. Under software traversal too, where its parts are units.
/// A posed rigid model given another clip of its file, which moves another node (tests/render/data/two-clips.glb), is
/// posed in place: its parts are the nodes any clip moves, so they are the same ones.
#[test]
fn a_posed_rigid_model_given_another_clip_is_posed_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let pose = |clip: &str, time| Some(crate::desc::Animation { clip: clip.into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let mut w = world();
    w.set_object(32, "posed".into(), None, Kind::Model { uri: "tests/render/data/two-clips.glb".into(), nodes: None, animation: pose("raise-left", 0.5), functions: vec![] }, true, false).unwrap();
    w.set_transform(32, Vec3::new(-0.2, 0.1, 0.6), glam::Quat::IDENTITY, Vec3::splat(0.12)).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let parts = |c: &LiveCore| {
        let r = c.sc.tables.retained.rigid(32).expect("a posed rigid model");
        (r.instances.iter().map(|&(node, i)| (node, c.sc.instances[i as usize].world)).collect::<Vec<_>>(), r.still.map(|i| c.sc.instances[i as usize].world))
    };
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        assert_eq!(parts(live), parts(&fresh), "{what}: its parts and where they stand, as a build's");
        forget(live);
        let (a, b) = (picture(live, 48), picture(&mut fresh, 48));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
    };
    let loaded = parts(&live);
    let at = |p: &(Vec<(usize, glam::Mat4)>, Option<glam::Mat4>), node: usize| p.0.iter().find(|q| q.0 == node).expect("the node's part").1;
    assert_eq!((loaded.0.len(), loaded.1.is_some()), (2, true), "a part each node a clip moves, and the node none does");
    against_a_build("a posed rigid model, as loaded", &mut live, &w);
    w.set_animation(32, pose("raise-right", 0.75)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "another clip of the file: in place ({:?})", live.fallback);
    let other = parts(&live);
    assert!(at(&other, 1) != at(&loaded, 1) && at(&other, 2) != at(&loaded, 2) && other.1 == loaded.1, "the first clip's node is back where the file has it, the other's is raised, the third stays");
    against_a_build("another clip of the file", &mut live, &w);
}

/// A pose that moves other nodes than the one its parts were made for (it names a node the clip leaves alone): the
/// parts are a build's to make again. In place the named node would stay where the part it is merged into stands.
#[test]
fn a_posed_rigid_model_whose_new_pose_moves_other_nodes_is_rebuilt() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let pose = |time, nodes: &[(&str, [f32; 7])]| Some(crate::desc::Animation { clip: "slide".into(), time, r#loop: true, nodes: nodes.iter().map(|(n, v)| (n.to_string(), v.to_vec())).collect(), ..Default::default() });
    let model = |a| Kind::Model { uri: "tests/render/data/panel-slider.glb".into(), nodes: None, animation: a, functions: vec![] };
    let mut w = world();
    w.set_object(32, "posed".into(), None, model(pose(0.25, &[])), true, false).unwrap();
    w.set_transform(32, Vec3::new(-0.6, 0.2, 0.6), glam::Quat::IDENTITY, Vec3::splat(0.08)).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        list_is_its_triangles(what, live);
        let mut fresh = open(w).unwrap();
        let parts = |c: &LiveCore| c.sc.tables.retained.rigid(32).map(|r| (r.instances.iter().map(|&(node, i)| (node, c.sc.instances[i as usize].world)).collect::<Vec<_>>(), r.still.map(|i| c.sc.instances[i as usize].world)));
        assert_eq!(parts(live), parts(&fresh), "{what}: its parts and where they stand, as a build's");
        forget(live);
        let (a, b) = (picture(live, 48), picture(&mut fresh, 48));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let before = against_a_build("a posed rigid model, as loaded", &mut live, &w);
    // The panel, a node the clip leaves alone, named by the pose: lifted and turned.
    let lifted = [("panel", [2.0, 4.0, 0.0, 0.0, 0.0, 0.38268343, 0.92387953])];
    w.set_animation(32, pose(0.25, &lifted)).unwrap();
    assert!(live.commit(&mut w).unwrap(), "a pose that names a node the clip leaves alone: a rebuild");
    let named = against_a_build("a pose that names a node the clip leaves alone", &mut live, &w);
    assert!(apart(&before, &named) > 0.5, "the named node's pose is in the picture ({:.2} steps)", apart(&before, &named));
    // The same nodes named, posed on: in place.
    w.set_animation(32, pose(0.75, &[("panel", [3.0, 2.0, 0.0, 0.0, 0.0, 0.0, 1.0])])).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the same nodes posed on: in place ({:?})", live.fallback);
    against_a_build("the same nodes posed on", &mut live, &w);
    // Another placed with the same node named: the scene's parts, in place; posed on in place; named no more, a rebuild.
    w.set_object(33, "second".into(), None, model(pose(0.5, &lifted)), true, false).unwrap();
    w.set_transform(33, Vec3::new(0.5, -0.4, 0.7), glam::Quat::IDENTITY, Vec3::splat(0.08)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "another with the same node named: in place ({:?})", live.fallback);
    w.set_animation(33, pose(0.9, &lifted)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "it, posed on: in place ({:?})", live.fallback);
    against_a_build("another with the same node named, posed on", &mut live, &w);
    w.set_animation(33, pose(0.9, &[])).unwrap();
    assert!(live.commit(&mut w).unwrap(), "it, its node named no more: a rebuild");
    against_a_build("another, its node named no more", &mut live, &w);
    // Named no more: a rebuild again.
    w.set_animation(32, pose(0.75, &[])).unwrap();
    assert!(live.commit(&mut w).unwrap(), "a pose that names the node no more: a rebuild");
    against_a_build("a pose that names the node no more", &mut live, &w);
}

#[test]
fn a_posed_rigid_model_is_posed_and_moved_in_place_with_the_nodes_its_clip_leaves_alone() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let slide = |time| Some(crate::desc::Animation { clip: "slide".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let model = |time| Kind::Model { uri: "tests/render/data/panel-slider.glb".into(), nodes: None, animation: slide(time), functions: vec![] };
    let size = Vec3::splat(0.08);
    let mut w = world();
    w.set_object(32, "posed".into(), None, model(0.25), true, false).unwrap();
    w.set_transform(32, Vec3::new(-1.3, 0.6, 0.5), glam::Quat::IDENTITY, size).unwrap();
    w.set_object(33, "movable".into(), None, model(0.25), true, true).unwrap();
    w.set_transform(33, Vec3::new(0.2, -0.7, 0.6), glam::Quat::IDENTITY, size).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let rigid = |c: &LiveCore, id: u32| c.sc.tables.retained.rigid(id).expect("a posed rigid model").clone();
    let (a, b) = (rigid(&live, 32), rigid(&live, 33));
    assert_eq!((live.sc.meshes.len(), live.sc.instances[a.still.unwrap() as usize].mesh, live.sc.instances[a.instances[0].1 as usize].mesh), (live.sc.meshes.len(), live.sc.instances[b.still.unwrap() as usize].mesh, live.sc.instances[b.instances[0].1 as usize].mesh), "the two placements share their parts' meshes");
    let moves = |c: &LiveCore, record: u32| c.sc.tables.emitter_tris.iter().filter(|e| e.inst == record).map(|e| e.moves).collect::<Vec<bool>>();
    assert_eq!((moves(&live, a.still.unwrap()), moves(&live, b.still.unwrap())), (vec![false; 2], vec![false; 2]), "the panels' emitters are still ones as loaded");
    list_is_its_triangles("posed rigid models, as loaded", &live);
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        list_is_its_triangles(what, live);
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 48), picture(&mut fresh, 48));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let before = against_a_build("posed rigid models, as loaded", &mut live, &w);
    // A new pose: the node's instance, and no other.
    w.set_animation(32, slide(0.75)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a new pose: in place ({:?})", live.fallback);
    assert!(live.inst_moving.contains(&a.instances[0].1) && !live.inst_moving.contains(&a.still.unwrap()), "the node the clip moves is moved, the part it leaves alone is not");
    against_a_build("a posed rigid model's new pose", &mut live, &w);
    // The movable one moved, and turned: its panel with it.
    w.set_transform(33, Vec3::new(-0.6, -0.2, 0.9), glam::Quat::from_rotation_z(0.5), size).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a movable posed rigid model moved: in place ({:?})", live.fallback);
    assert!(live.inst_moving.contains(&b.still.unwrap()), "the part its clip leaves alone moves with the object");
    // (Its emitters: a new run of moving ones, the run it had at no weight.)
    let lit = |c: &LiveCore, record: u32| c.sc.tables.emitter_tris.iter().filter(|e| e.inst == record && e.area > 0.0).map(|e| e.moves).collect::<Vec<bool>>();
    assert_eq!((lit(&live, b.still.unwrap()), moves(&live, b.still.unwrap()).len(), lit(&live, a.still.unwrap())), (vec![true; 2], 4, vec![false; 2]), "the moved panel's emitters are moving ones now, the other's are not");
    let moving = live.sc.tables.retained.moving_records();
    assert!(moving.contains(&b.still.unwrap()) && !moving.contains(&a.still.unwrap()), "the moved panel is among the records an edit moves, the other is not");
    let moved = against_a_build("a movable posed rigid model moved", &mut live, &w);
    assert!(apart(&before, &moved) > 0.5, "the move is in the picture ({:.2} steps)", apart(&before, &moved));
    // Posed on where it stands now: the node alone again.
    w.set_animation(33, slide(0.6)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "posed where it stands now: in place ({:?})", live.fallback);
    assert!(!live.inst_moving.contains(&b.still.unwrap()), "the part left alone stays where the move put it");
    against_a_build("a moved posed rigid model posed on", &mut live, &w);
    // Moved and posed at once.
    w.set_transform(33, Vec3::new(0.4, 0.5, 0.7), glam::Quat::from_rotation_y(0.3), size).unwrap();
    w.set_animation(33, slide(0.1)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "moved and posed at once: in place ({:?})", live.fallback);
    assert_eq!(moves(&live, b.still.unwrap()).len(), 4, "a second move makes no new run of emitters");
    against_a_build("a posed rigid model moved and posed at once", &mut live, &w);
    // One that is not movable, moved: its panel as the movable one's.
    w.set_transform(32, Vec3::new(-1.0, -0.3, 0.8), glam::Quat::IDENTITY, size).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a posed rigid model that is not movable, moved: in place ({:?})", live.fallback);
    assert_eq!(lit(&live, a.still.unwrap()), vec![true; 2], "its panel's emitters are moving ones now");
    against_a_build("a posed rigid model that is not movable, moved", &mut live, &w);
}

/// A posed rigid model under groups is not moved by a new pose, though the build and an update multiply its
/// transforms in another order (their products differ in their last bits here): the part its clip leaves alone stays
/// where it is, its emitters still ones.
#[test]
fn a_posed_rigid_model_under_groups_is_not_moved_by_a_new_pose() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let slide = |time| Some(crate::desc::Animation { clip: "slide".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let mut w = world();
    w.set_object(50, "a".into(), None, Kind::Group, true, false).unwrap();
    w.set_transform(50, Vec3::new(0.13, -0.27, 0.31), glam::Quat::from_euler(glam::EulerRot::XYZ, 0.37, -0.53, 0.71), Vec3::new(1.1, 0.9, 1.3)).unwrap();
    w.set_object(51, "b".into(), Some(50), Kind::Group, true, false).unwrap();
    w.set_transform(51, Vec3::new(-0.21, 0.17, 0.09), glam::Quat::from_euler(glam::EulerRot::XYZ, -0.29, 0.61, 0.23), Vec3::new(0.7, 1.2, 0.8)).unwrap();
    w.set_object(32, "posed".into(), Some(51), Kind::Model { uri: "tests/render/data/panel-slider.glb".into(), nodes: None, animation: slide(0.25), functions: vec![] }, true, false).unwrap();
    w.set_transform(32, Vec3::new(-0.9, 0.3, 0.4), glam::Quat::from_rotation_y(0.4), Vec3::splat(0.08)).unwrap();
    let local = |id: u32| w.objects[&id].local();
    assert_ne!((local(50) * local(51)) * local(32), w.world_matrix(32), "the test's transforms: the two products differ");
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let still = live.sc.tables.retained.rigid(32).expect("a posed rigid model").still.expect("it has nodes left alone");
    w.set_animation(32, slide(0.75)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a new pose: in place ({:?})", live.fallback);
    assert!(!live.sc.tables.retained.rigid(32).unwrap().still_moves && !live.inst_moving.contains(&still), "the object did not move: the part left alone is not placed again");
    let moves: Vec<bool> = live.sc.tables.emitter_tris.iter().filter(|e| e.inst == still).map(|e| e.moves).collect();
    assert_eq!(moves, vec![false; 2], "its emitters are still ones");
    list_is_its_triangles("a posed rigid model under groups, posed again", &live);
    let mut fresh = open(&w).unwrap();
    forget(&mut live);
    let (a, b) = (picture(&mut live, 48), picture(&mut fresh, 48));
    assert!(apart(&a, &b) < 0.5, "the picture is {:.2} steps from a build's", apart(&a, &b));
}

/// A posed rigid model is hidden, shown and removed in place, under either traversal. Hidden, its parts are
/// instances no ray sees, their emitters at no weight, and it is posed and moved on; shown, it stands where it was
/// moved to, as its clip has it now; removed, its instances are no object's. Each time the light list is its
/// triangles and the picture a build's.
#[test]
fn a_posed_rigid_model_is_hidden_shown_and_removed_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let slide = |time| Some(crate::desc::Animation { clip: "slide".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let model = |time| Kind::Model { uri: "tests/render/data/panel-slider.glb".into(), nodes: None, animation: slide(time), functions: vec![] };
    let size = Vec3::splat(0.08);
    let mut w = world();
    w.set_object(32, "posed".into(), None, model(0.25), true, false).unwrap();
    w.set_transform(32, Vec3::new(-1.3, 0.6, 0.5), glam::Quat::IDENTITY, size).unwrap();
    w.set_object(33, "movable".into(), None, model(0.25), true, true).unwrap();
    w.set_transform(33, Vec3::new(0.2, -0.7, 0.6), glam::Quat::IDENTITY, size).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    assert!(live.sc.up.kernel.features & gpu::F_DEFORM == 0, "no mesh deforms here: the kernel has none of that");
    let records = |c: &LiveCore, id: u32| c.sc.tables.retained.rigid(id).expect("a posed rigid model").records();
    let (a, b) = (records(&live, 32), records(&live, 33));
    let seen = |c: &LiveCore, of: &[u32]| of.iter().map(|&i| (c.sc.instances[i as usize].hidden, c.sc.instances[i as usize].masked)).collect::<Vec<_>>();
    let lit = |c: &LiveCore, of: &[u32]| c.sc.tables.emitter_tris.iter().filter(|e| of.contains(&e.inst) && crate::emitter_power(e, &c.sc.tables.materials, &c.sc.tables.objects, c.sc.tables.stride) > 0.0).count();
    let rays = |c: &LiveCore, of: &[u32]| of.iter().map(|&i| seen_by_rays(c, i)).collect::<Vec<bool>>();
    // (The panel's two triangles: 32 m2 each in the model, 0.08 x 0.08 of that as it is placed.)
    let areas = |c: &LiveCore, of: &[u32]| c.sc.tables.emitter_tris.iter().filter(|e| of.contains(&e.inst) && e.area > 0.0).map(|e| (e.area * 1e4).round() / 1e4).collect::<Vec<f32>>();
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        list_is_its_triangles(what, live);
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 48), picture(&mut fresh, 48));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let before = against_a_build("posed rigid models, as loaded", &mut live, &w);
    assert_eq!((lit(&live, &a), lit(&live, &b)), (2, 2), "each panel's two emitters weigh something");
    // Hidden: instances no ray sees, emitters at no weight.
    w.set_visible(33, false).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a posed rigid model hidden: in place ({:?})", live.fallback);
    assert_eq!((seen(&live, &b), lit(&live, &b), seen(&live, &a), lit(&live, &a)), (vec![(true, true); 2], 0, vec![(false, false); 2], 2), "its parts are unseen, the other model's are not");
    assert_eq!((rays(&live, &b), rays(&live, &a)), (vec![false; 2], vec![true; 2]), "no ray sees its parts");
    assert_eq!((areas(&live, &b), areas(&live, &a)), (vec![32.0; 2], vec![0.2048; 2]), "an unseen instance's emitters have their mesh's own area, as a hidden mesh's");
    let hidden = against_a_build("a posed rigid model hidden", &mut live, &w);
    assert!(apart(&before, &hidden) > 0.5, "it is gone from the picture ({:.2} steps)", apart(&before, &hidden));
    // Posed while hidden, then moved while hidden: nothing of it is drawn.
    w.set_animation(33, slide(0.8)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "posed while hidden: in place ({:?})", live.fallback);
    assert_eq!(rays(&live, &b), vec![false; 2], "posed while hidden: no ray sees its parts");
    w.set_transform(33, Vec3::new(-0.5, -0.1, 0.9), glam::Quat::from_rotation_z(0.5), size).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "moved while hidden: in place ({:?})", live.fallback);
    assert_eq!((seen(&live, &b), lit(&live, &b)), (vec![(true, true); 2], 0));
    let still = against_a_build("a hidden posed rigid model posed and moved", &mut live, &w);
    assert!(apart(&hidden, &still) < 0.5, "nothing of it is in the picture ({:.2} steps)", apart(&hidden, &still));
    // Shown: where it was moved to, as its clip has it now.
    w.set_visible(33, true).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "shown again: in place ({:?})", live.fallback);
    assert_eq!((seen(&live, &b), lit(&live, &b)), (vec![(false, false); 2], 2), "its parts are seen, its emitters weigh something again");
    assert_eq!((rays(&live, &b), areas(&live, &b)), (vec![true; 2], vec![0.2048; 2]), "the rays see them, their emitters as they are placed");
    let shown = against_a_build("a posed rigid model shown where it was moved to while hidden", &mut live, &w);
    assert!(apart(&hidden, &shown) > 0.5 && apart(&before, &shown) > 0.5, "it is in the picture, and not where it was ({:.2}, {:.2} steps)", apart(&hidden, &shown), apart(&before, &shown));
    // The one that is not movable, hidden and shown where it stands.
    w.set_visible(32, false).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the other hidden: in place ({:?})", live.fallback);
    w.set_visible(32, true).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the other shown: in place ({:?})", live.fallback);
    let again = against_a_build("a posed rigid model hidden and shown where it stands", &mut live, &w);
    assert!(apart(&shown, &again) < 0.5, "as before it was hidden ({:.2} steps)", apart(&shown, &again));
    // Removed: its instances are no object's, its emitters at no weight.
    w.remove(33);
    assert!(!live.commit(&mut w).unwrap(), "a posed rigid model removed: in place ({:?})", live.fallback);
    assert!(live.sc.tables.retained.rigid(33).is_none() && seen(&live, &b) == vec![(true, false); 2] && lit(&live, &b) == 0, "its parts are no object's");
    let removed = against_a_build("a posed rigid model removed", &mut live, &w);
    assert!(apart(&again, &removed) > 0.5, "it is gone from the picture ({:.2} steps)", apart(&again, &removed));
    assert_eq!(rays(&live, &b), vec![false; 2], "no ray sees what was its parts");
    // The other posed on after: its own parts alone.
    w.set_animation(32, slide(0.6)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the other posed on: in place ({:?})", live.fallback);
    against_a_build("the other model posed on after the removal", &mut live, &w);
    // And removed, never having moved: the part its clip leaves alone goes with the node.
    w.remove(32);
    assert!(!live.commit(&mut w).unwrap(), "the one that never moved removed: in place ({:?})", live.fallback);
    assert_eq!((rays(&live, &a), lit(&live, &a)), (vec![false; 2], 0), "no ray sees what was its parts, its emitters weigh nothing");
    against_a_build("a posed rigid model that never moved removed", &mut live, &w);
}

/// A model the scene has is placed again in place, with its emitters: a still one (tests/render/data/panel.glb), and
/// a posed rigid one (panel-slider.glb), a part a record of the room in a run, each an instance of the mesh the
/// build's placement has. The one placed is then posed, moved, hidden, shown and removed as one a build placed; its
/// records and rows are the room's again, and the next one placed takes them. Each time the light list is its
/// triangles and the picture a build's.
#[test]
fn a_model_with_emitters_is_placed_again_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let slide = |time| Some(crate::desc::Animation { clip: "slide".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let still = || Kind::Model { uri: "tests/render/data/panel.glb".into(), nodes: None, animation: None, functions: vec![] };
    let posed = |time| Kind::Model { uri: "tests/render/data/panel-slider.glb".into(), nodes: None, animation: slide(time), functions: vec![] };
    let mut w = world();
    w.set_object(30, "still".into(), None, still(), true, false).unwrap();
    w.set_transform(30, Vec3::new(-1.4, 0.7, 0.4), glam::Quat::from_rotation_y(0.4), Vec3::splat(0.05)).unwrap();
    w.set_object(32, "posed".into(), None, posed(0.25), true, false).unwrap();
    w.set_transform(32, Vec3::new(-1.3, -0.6, 0.5), glam::Quat::IDENTITY, Vec3::splat(0.08)).unwrap();
    // (A mesh the scene says it edits: room for what is placed.)
    w.set_object(28, "own".into(), None, Kind::Mesh { geometry: 3, material: 1, own_blas: true, materials: vec![] }, true, false).unwrap();
    w.set_transform(28, Vec3::new(1.4, -0.7, 0.4), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let pictured = |what: &str, live: &mut LiveCore, w: &World| {
        list_is_its_triangles(what, live);
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 48), picture(&mut fresh, 48));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let lit = |c: &LiveCore, of: &[u32]| c.sc.tables.emitter_tris.iter().filter(|e| of.contains(&e.inst) && crate::emitter_power(e, &c.sc.tables.materials, &c.sc.tables.objects, c.sc.tables.stride) > 0.0).count();
    let before = pictured("as loaded", &mut live, &w);
    // The still model again.
    w.set_object(31, "still again".into(), None, still(), true, false).unwrap();
    w.set_transform(31, Vec3::new(1.2, 0.7, 0.5), glam::Quat::from_rotation_y(-0.3), Vec3::splat(0.05)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a still model with emitters placed again: in place ({:?})", live.fallback);
    let (first, again) = (*live.sc.tables.retained.instance(30).unwrap(), *live.sc.tables.retained.instance(31).expect("it is an instance"));
    assert_eq!((live.sc.instances[again.instance as usize].mesh, lit(&live, &[again.instance])), (live.sc.instances[first.instance as usize].mesh, 2), "an instance of the model's mesh, its two emitters its own");
    list_is_its_triangles("a still model with emitters placed again", &live);
    lit_as_a_build("a still model with emitters placed again", &mut live, &mut open(&w).unwrap());
    // The posed rigid model again, elsewhere in its clip.
    let place = |w: &mut World, id: u32, time: f32, at: Vec3| {
        w.set_object(id, format!("posed{id}"), None, posed(time), true, false).unwrap();
        w.set_transform(id, at, glam::Quat::from_rotation_z(0.3), Vec3::splat(0.08)).unwrap();
    };
    // (One whose pose names a node moves other nodes: other parts, a build's to make.)
    let named = crate::desc::Animation { clip: "slide".into(), time: 0.75, r#loop: true, nodes: [("panel".to_string(), vec![0.0, 0.0, 0.0, 1.0])].into(), ..Default::default() };
    w.set_object(35, "named".into(), None, Kind::Model { uri: "tests/render/data/panel-slider.glb".into(), nodes: None, animation: Some(named), functions: vec![] }, true, false).unwrap();
    w.set_transform(35, Vec3::new(0.2, 0.3, 0.8), glam::Quat::from_rotation_z(0.3), Vec3::splat(0.08)).unwrap();
    assert!(live.commit(&mut w).unwrap(), "a model whose pose names a node the clip leaves alone: a rebuild");
    w.remove(35);
    live.commit(&mut w).unwrap();
    place(&mut w, 33, 0.75, Vec3::new(0.2, 0.3, 0.8));
    assert!(!live.commit(&mut w).unwrap(), "a posed rigid model placed again: in place ({:?})", live.fallback);
    let (built, r) = (live.sc.tables.retained.rigid(32).unwrap().clone(), live.sc.tables.retained.rigid(33).expect("a posed rigid model").clone());
    let (records, mesh) = (r.records(), |c: &LiveCore, i: u32| c.sc.instances[i as usize].mesh);
    assert_eq!((r.instances.len(), mesh(&live, r.still.unwrap()), mesh(&live, r.instances[0].1)), (1, mesh(&live, built.still.unwrap()), mesh(&live, built.instances[0].1)), "its parts are instances of the meshes the build's placement has");
    let run: Vec<u32> = (0..2).map(|j| records.iter().min().unwrap() + j).collect();
    assert!(records.iter().all(|&i| live.sc.edit.in_room(i as usize) && run.contains(&i)), "a part a record of the room, in a run ({records:?})");
    assert_eq!((lit(&live, &[r.still.unwrap()]), r.moving()), (2, vec![r.instances[0].1]), "its panel's emitters are its own, still ones");
    assert!(live.sc.tables.emitter_tris.iter().filter(|e| e.inst == r.still.unwrap()).all(|e| !e.moves), "they are no moving emitters");
    list_is_its_triangles("a posed rigid model placed again", &live);
    let mut fresh = open(&w).unwrap();
    // (Each part where a build places it: its node, and where its instance stands.)
    let parts = |c: &LiveCore| {
        let r = c.sc.tables.retained.rigid(33).unwrap();
        let mut of: Vec<(usize, Vec<i64>)> = r.instances.iter().map(|&(n, i)| (n, i)).chain(r.still.map(|i| (scene::STILL_NODES, i))).map(|(n, i)| (n, c.sc.instances[i as usize].world.to_cols_array().iter().map(|x| (x * 1e4).round() as i64).collect())).collect();
        of.sort();
        of
    };
    assert_eq!(parts(&live), parts(&fresh), "each part stands where a build places it");
    assert!(records.iter().all(|&i| seen_by_rays(&live, i)), "the rays see its parts");
    lit_as_a_build("a posed rigid model placed again", &mut live, &mut fresh);
    let placed = pictured("a posed rigid model placed again", &mut live, &w);
    assert!(apart(&before, &placed) > 0.5, "the models placed are in the picture ({:.2} steps)", apart(&before, &placed));
    // Posed on, moved, hidden and shown, as one the build placed.
    w.set_animation(33, slide(0.4)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the one placed posed on: in place ({:?})", live.fallback);
    assert!(!live.sc.tables.retained.rigid(33).unwrap().still_moves, "a new pose is no move: its panel stays, its emitters still ones");
    pictured("the one placed posed on", &mut live, &w);
    w.set_transform(33, Vec3::new(-0.3, 0.1, 1.0), glam::Quat::from_rotation_z(-0.4), Vec3::splat(0.08)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the one placed moved: in place ({:?})", live.fallback);
    // (Every model's row of the object table as a build's: the moved one's pivot in its own row, no other's touched.
    // Its world bounds' size apart: a move in place keeps the size the object was placed with, for every kind.)
    let object_rows = |c: &LiveCore| {
        let st = c.sc.tables.stride;
        [30u32, 31, 32, 33].map(|id| {
            c.sc.tables.retained.proxies[&id].object.map(|o| {
                let mut row = c.sc.tables.objects[o as usize * st..(o as usize + 1) * st].to_vec();
                row[1] = [0.0; 4];
                row
            })
        })
    };
    assert_eq!(object_rows(&live), object_rows(&open(&w).unwrap()), "the one placed moved: each model's row of the object table, as a build's");
    let moved = pictured("the one placed moved", &mut live, &w);
    assert!(apart(&placed, &moved) > 0.5, "the move is in the picture ({:.2} steps)", apart(&placed, &moved));
    w.set_visible(33, false).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the one placed hidden: in place ({:?})", live.fallback);
    pictured("the one placed hidden", &mut live, &w);
    w.set_visible(33, true).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the one placed shown: in place ({:?})", live.fallback);
    let shown = pictured("the one placed shown", &mut live, &w);
    assert!(apart(&moved, &shown) < 0.5, "as before it was hidden ({:.2} steps)", apart(&moved, &shown));
    // Removed: its records and rows are the room's again, and the next one placed takes the records.
    let rows: Vec<(u32, u32)> = records.iter().map(|&i| (live.sc.instances[i as usize].rows, live.sc.meshes[live.sc.instances[i as usize].mesh as usize].sect_count)).collect();
    w.remove(33);
    assert!(!live.commit(&mut w).unwrap(), "the one placed removed: in place ({:?})", live.fallback);
    assert!(rows.iter().all(|&(at, n)| rows_free(&live, at, n)) && lit(&live, &records) == 0, "its rows are the room's again, its emitters weigh nothing");
    pictured("the one placed removed", &mut live, &w);
    // (Made visible in the commit that adds it: placed as it is, by the edit that places it.)
    place(&mut w, 34, 0.5, Vec3::new(0.4, -0.2, 0.9));
    w.set_visible(34, false).unwrap();
    w.set_visible(34, true).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "another placed after: in place ({:?})", live.fallback);
    let mut next = live.sc.tables.retained.rigid(34).unwrap().records();
    next.sort_unstable();
    assert_eq!(next, run, "it takes the records the first gave back");
    list_is_its_triangles("another posed rigid model placed after one was removed", &live);
    lit_as_a_build("another posed rigid model placed after one was removed", &mut live, &mut open(&w).unwrap());
}

/// A posed rigid model with a part's second mesh (tests/render/data/panel-decal.glb: a cutout on exactly an
/// emitter's vertices is a mesh apart, an instance beside the part's) is hidden, and removed, as its instances are:
/// in place. The picture is a build's.
#[test]
fn a_posed_rigid_model_with_a_second_mesh_is_hidden_and_removed_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let model = || Kind::Model { uri: "tests/render/data/panel-decal.glb".into(), nodes: None, animation: Some(crate::desc::Animation { clip: "slide".into(), time: 0.25, r#loop: true, nodes: Default::default(), ..Default::default() }), functions: vec![] };
    let scene = || {
        let mut w = world();
        w.set_object(32, "posed".into(), None, model(), true, false).unwrap();
        w.set_transform(32, Vec3::new(-0.4, 0.3, 0.6), glam::Quat::IDENTITY, Vec3::splat(0.08)).unwrap();
        w
    };
    let pictured = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 48), picture(&mut fresh, 48));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let mut w = scene();
    let mut live = match open(&w) {
        Ok(c) if c.g.hwrt => c,
        Ok(_) => return eprintln!("skipped: no hardware RT"),
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    {
        let r = live.sc.tables.retained.rigid(32).expect("a posed rigid model");
        assert!(r.records().iter().any(|&i| live.sc.meshes.iter().any(|m| m.over == live.sc.instances[i as usize].mesh)), "one of its instances is of a part's second mesh");
    }
    let before = picture(&mut live, 48);
    w.set_visible(32, false).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "hidden: in place ({:?})", live.fallback);
    let hidden = pictured("a posed rigid model with a second mesh hidden", &mut live, &w);
    assert!(apart(&before, &hidden) > 0.5, "it is gone from the picture ({:.2} steps)", apart(&before, &hidden));
    let mut w = scene();
    let mut live = open(&w).unwrap();
    w.take_changes();
    w.remove(32);
    assert!(!live.commit(&mut w).unwrap(), "removed: in place ({:?})", live.fallback);
    let removed = pictured("a posed rigid model with a second mesh removed", &mut live, &w);
    assert!(apart(&hidden, &removed) < 0.5, "as when it was hidden ({:.2} steps)", apart(&hidden, &removed));
    // Placed again: a model with a second mesh is a build's to make.
    let mut w = scene();
    // (A mesh the scene says it edits: room for what is placed.)
    w.set_object(28, "own".into(), None, Kind::Mesh { geometry: 3, material: 1, own_blas: true, materials: vec![] }, true, false).unwrap();
    w.set_transform(28, Vec3::new(1.4, -0.7, 0.4), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    let mut live = open(&w).unwrap();
    w.take_changes();
    let one = picture(&mut live, 48);
    w.set_object(33, "again".into(), None, model(), true, false).unwrap();
    w.set_transform(33, Vec3::new(0.6, -0.4, 0.8), glam::Quat::IDENTITY, Vec3::splat(0.08)).unwrap();
    assert!(live.commit(&mut w).unwrap(), "placed again: a rebuild");
    let two = pictured("a posed rigid model with a second mesh placed again", &mut live, &w);
    assert!(apart(&one, &two) > 0.5, "the second is in the picture ({:.2} steps)", apart(&one, &two));
}

/// Posed skinned models are each a mesh of their own, whatever their poses (tests/render/data/arm.glb: a skinned strip,
/// a dark half and a light half that a joint swings): two in the same pose are two meshes, posed again in place with
/// each triangle still in its section, and one of them given another pose alone is in place too (a pose two shared
/// was one mesh, and that was a rebuild). The picture is a build's.
#[test]
fn posed_skinned_models_are_meshes_of_their_own() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let bend = |time| Some(crate::desc::Animation { clip: "bend".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let mut w = world();
    for (id, x) in [(30, -0.7), (31, 0.7)] {
        w.set_object(id, format!("arm{id}"), None, Kind::Model { uri: "tests/render/data/arm.glb".into(), nodes: None, animation: bend(0.0), functions: vec![] }, true, false).unwrap();
        w.set_transform(id, Vec3::new(x, -1.0, 0.8), glam::Quat::IDENTITY, Vec3::splat(2.0)).unwrap();
    }
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let of = |c: &LiveCore, id: u32| c.sc.tables.retained.skinned.iter().find(|s| s.object == id).expect("a posed skinned model").clone();
    let (a, b) = (of(&live, 30), of(&live, 31));
    assert_eq!((live.sc.tables.retained.skinned.len(), a.mesh != b.mesh, a.source == b.source, live.sc.meshes[a.mesh as usize].sect_count), (2, true, true, 2), "two meshes of two sections, skinned from the model's one copy of its corners");
    assert!(live.sc.up.kernel.features & gpu::F_DEFORM != 0, "the kernel finds a deforming mesh's previous vertices by its instance");
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 64), picture(&mut fresh, 64));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let loaded = against_a_build("as loaded", &mut live, &w);
    for id in [30, 31] {
        w.set_animation(id, bend(0.75)).unwrap();
    }
    assert!(!live.commit(&mut w).unwrap(), "both posed again: in place ({:?})", live.fallback);
    let both = against_a_build("both posed again", &mut live, &w);
    assert!(apart(&loaded, &both) > 0.5, "the pose is in the picture ({:.2} steps)", apart(&loaded, &both));
    // One alone, and the other's mesh keeps its pose.
    w.set_animation(31, bend(0.2)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "one of two in the same pose posed alone: in place ({:?})", live.fallback);
    assert_eq!((of(&live, 30).animation.time, of(&live, 31).animation.time), (0.75, 0.2));
    let one = against_a_build("one posed alone", &mut live, &w);
    assert!(apart(&both, &one) > 0.5, "its pose is in the picture ({:.2} steps)", apart(&both, &one));
}

/// A posed skinned model with triangles that emit (tests/render/data/arm-glow.glb) is posed in place, and its emitters
/// follow: the light list's copies are its skinned triangles, the CPU's triangles of them the pose's, their weights
/// and the picture a build's at the new pose; also through a pose that leaves some of them no area. Under either
/// traversal.
#[test]
fn a_posed_skinned_models_emitters_follow_its_pose() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let bend = |time| Some(crate::desc::Animation { clip: "bend".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let mut w = world();
    w.set_object(30, "arm".into(), None, Kind::Model { uri: "tests/render/data/arm-glow.glb".into(), nodes: None, animation: bend(0.0), functions: vec![] }, true, false).unwrap();
    w.set_transform(30, Vec3::new(-0.3, -0.9, 0.8), glam::Quat::from_rotation_y(0.3), Vec3::splat(2.0)).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let sk = live.sc.tables.retained.skinned.iter().find(|s| s.object == 30).expect("a posed skinned model").clone();
    let its = |c: &LiveCore| c.sc.tables.emitter_tris.iter().filter(|e| e.inst == sk.instance && e.area > 0.0).copied().collect::<Vec<_>>();
    assert!(!its(&live).is_empty() && its(&live).iter().all(|e| e.moves), "its emitters are its instance's, moving ones");
    list_is_its_triangles("as loaded", &live);
    // (The codes the load uploaded are on record: the first write of the weights sends those that change, not all.)
    {
        let t = &live.sc.tables;
        let order = crate::emitter_order(&t.emitter_tris, t.light_tree.as_ref());
        assert_eq!(live.sc.codes_sent, crate::emitter_codes(&t.emitter_tris, &order, t.light_tree.as_ref()), "as loaded: the light list's codes as the GPU has them");
    }
    let loaded = picture(&mut live, 48);
    for time in [0.8, 0.3] {
        let what = format!("posed at {time}");
        w.set_animation(30, bend(time)).unwrap();
        assert!(!live.commit(&mut w).unwrap(), "{what}: in place ({:?})", live.fallback);
        list_is_its_triangles(&what, &live);
        // (The CPU's triangles of the emitters: the model skinned at the pose.)
        let cpu = skinned_on_cpu(&live, &sk, &bend(time).unwrap()).p;
        let m = live.sc.meshes[sk.mesh as usize];
        for e in its(&live) {
            let k = e.tri as usize - m.first as usize;
            let got: Vec<f32> = live.sc.pool_tris[m.first as usize + k].iter().flat_map(|v| v.to_array()).collect();
            assert!(got.iter().zip(&cpu[k * 9..k * 9 + 9]).all(|(a, b)| (a - b).abs() < 1e-5), "{what}: the CPU has triangle {k} at {got:?}, the pose {:?}", &cpu[k * 9..k * 9 + 9]);
        }
        lit_as_a_build(&what, &mut live, &mut open(&w).unwrap());
    }
    let last = picture(&mut live, 48);
    assert!(apart(&loaded, &last) > 0.5, "the pose is in the picture ({:.2} steps)", apart(&loaded, &last));
    // A pose that leaves some of its emitters no area (the file's other clip scales the joint they follow to nothing),
    // then one that gives it back: they weigh nothing, then what a build has them weigh again.
    let clip = |name: &str, time| Some(crate::desc::Animation { clip: name.into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let all = its(&live).len();
    w.set_animation(30, clip("vanish", 0.0)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "its joint scaled to nothing: in place ({:?})", live.fallback);
    let left = its(&live).len();
    assert!(left < all, "some of its {all} emitters have no area ({left} have)");
    lit_as_a_build("its joint scaled to nothing", &mut live, &mut open(&w).unwrap());
    w.set_animation(30, clip("bend", 0.3)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "its joint back: in place ({:?})", live.fallback);
    assert_eq!(its(&live).len(), all, "its emitters have their area again");
    list_is_its_triangles("its joint back", &live);
    lit_as_a_build("its joint back", &mut live, &mut open(&w).unwrap());
}

/// A posed skinned model is hidden and shown in place: hidden, no ray sees its instance and a new pose skins
/// nothing; shown, it is skinned as it is posed then, where it stands. The picture is a build's each time, under
/// either traversal.
#[test]
fn a_posed_skinned_model_is_hidden_and_shown_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let bend = |time| Some(crate::desc::Animation { clip: "bend".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let mut w = world();
    for (id, x) in [(30, -0.7), (31, 0.7)] {
        w.set_object(id, format!("arm{id}"), None, Kind::Model { uri: "tests/render/data/arm.glb".into(), nodes: None, animation: bend(0.0), functions: vec![] }, true, true).unwrap();
        w.set_transform(id, Vec3::new(x, -1.0, 0.8), glam::Quat::IDENTITY, Vec3::splat(2.0)).unwrap();
    }
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let of = |c: &LiveCore, id: u32| c.sc.tables.retained.skinned.iter().find(|s| s.object == id).expect("a posed skinned model").clone();
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 64), picture(&mut fresh, 64));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let loaded = against_a_build("as loaded", &mut live, &w);
    let record = of(&live, 31).instance;
    w.set_visible(31, false).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "hidden: in place ({:?})", live.fallback);
    assert!(!seen_by_rays(&live, record) && seen_by_rays(&live, of(&live, 30).instance), "no ray sees the hidden one; the other is seen");
    let hidden = against_a_build("hidden", &mut live, &w);
    assert!(apart(&loaded, &hidden) > 0.5, "it is out of the picture ({:.2} steps)", apart(&loaded, &hidden));
    // Posed and moved while hidden: nothing is skinned; the other is posed as ever.
    w.set_animation(31, bend(0.8)).unwrap();
    w.set_animation(30, bend(0.5)).unwrap();
    w.set_transform(31, Vec3::new(0.5, -0.8, 0.9), glam::Quat::from_rotation_y(0.4), Vec3::splat(2.0)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "posed and moved while hidden: in place ({:?})", live.fallback);
    assert_eq!((of(&live, 31).animation.time, of(&live, 30).animation.time), (0.0, 0.5), "the hidden one's mesh keeps the pose it had; the other's has the new one");
    against_a_build("posed and moved while hidden", &mut live, &w);
    // Shown: skinned as it is posed now, where it stands now.
    w.set_visible(31, true).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "shown: in place ({:?})", live.fallback);
    assert!(seen_by_rays(&live, record), "the rays see it again");
    assert_eq!(of(&live, 31).animation.time, 0.8, "its mesh has the pose it was given while hidden");
    let shown = against_a_build("shown", &mut live, &w);
    assert!(apart(&hidden, &shown) > 0.5, "it is in the picture again ({:.2} steps)", apart(&hidden, &shown));
    // Hidden and shown again with nothing between: as it was.
    w.set_visible(31, false).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "hidden again: in place ({:?})", live.fallback);
    w.set_visible(31, true).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "shown again: in place ({:?})", live.fallback);
    let again = against_a_build("shown again", &mut live, &w);
    assert!(apart(&shown, &again) < 0.5, "as before it was hidden ({:.2} steps)", apart(&shown, &again));
}

/// A posed skinned model of a model the scene has is added in place: a mesh of its own in the room, skinned as the
/// build skins one, its previous vertices its own, a job of the pass. It is then posed, moved, hidden, shown and
/// removed as one a build placed, and the next one added takes what it had. Many added at once make every room grow.
/// Its motion (the kernel finds a deforming mesh's previous vertices through its instance) is a built one's. One of a
/// model the scene has not, or in a pose that mirrors otherwise, is a rebuild's; so is any under software traversal.
#[test]
fn a_posed_skinned_model_is_added_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let pose = |clip: &str, time| crate::desc::Animation { clip: clip.into(), time, r#loop: true, nodes: Default::default(), ..Default::default() };
    let bend = |time| pose("bend", time);
    let file = |name: &str| format!("tests/render/data/{name}.glb");
    let model = |name: &str, a: crate::desc::Animation| Kind::Model { uri: file(name), nodes: None, animation: Some(a), functions: vec![] };
    let mut w = world();
    for (id, name, x) in [(30, "arm", -1.2), (31, "skin-blend", 1.3)] {
        w.set_object(id, format!("m{id}"), None, model(name, bend(0.0)), true, false).unwrap();
        w.set_transform(id, Vec3::new(x, -0.8, 0.8), glam::Quat::IDENTITY, Vec3::splat(1.2)).unwrap();
    }
    // (A movable rect light's card: an instance of the cards' mesh.)
    let card = serde_json::from_value(serde_json::json!({ "type": "rect", "color": [1, 1, 1], "castShadow": true, "intensity": 1, "width": 0.3, "height": 0.3, "range": 0 })).unwrap();
    w.set_object(22, "card".into(), None, Kind::Light(card), true, true).unwrap();
    w.set_transform(22, Vec3::new(-2.4, 1.3, 0.6), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    // (The build's frames counted from the live view's: a frame's samples go by its number, and a picture of many
    // thin models is two thirds of a step from itself at another count, more than a model that is not drawn.)
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        fresh.frame = live.frame;
        forget(live);
        let (a, b) = (picture(live, 64), picture(&mut fresh, 64));
        assert!(apart(&a, &b) < 0.35, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let loaded = against_a_build("as loaded", &mut live, &w);
    let add = |w: &mut World, id: u32, name: &str, a: crate::desc::Animation, at: Vec3| {
        w.set_object(id, format!("m{id}"), None, model(name, a), true, false).unwrap();
        w.set_transform(id, at, glam::Quat::from_rotation_y(0.3), Vec3::splat(1.2)).unwrap();
    };
    if !live.g.hwrt {
        // (With a mesh the scene says it edits, so that there is room for triangles: the model is still a rebuild's.)
        w.set_object(28, "own".into(), None, Kind::Mesh { geometry: 3, material: 1, own_blas: true, materials: vec![] }, true, false).unwrap();
        w.set_transform(28, Vec3::new(1.4, -0.7, 0.4), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
        live = open(&w).unwrap();
        w.take_changes();
        assert!(live.sc.edit.tris.cap > live.sc.edit.tris.end + 8, "the room has triangles to give");
        let loaded = against_a_build("as loaded, with a mesh to edit", &mut live, &w);
        add(&mut w, 32, "arm", bend(0.3), Vec3::new(-0.2, -0.8, 0.9));
        assert!(live.commit(&mut w).unwrap(), "added under software traversal: a rebuild");
        let added = against_a_build("added under software traversal", &mut live, &w);
        assert!(apart(&loaded, &added) > 0.5, "it is in the picture ({:.2} steps)", apart(&loaded, &added));
        return;
    }
    let read = |c: &LiveCore, b: &wgpu::Buffer, at: u64, bytes: u64| -> Vec<f32> { read_back(c, b, at, bytes) };
    let of = |c: &LiveCore, id: u32| c.sc.tables.retained.skinned.iter().position(|s| s.object == id && s.mesh != u32::MAX).expect("a posed skinned model");
    let cpu = |c: &LiveCore, id: u32, a: &crate::desc::Animation| skinned_on_cpu(c, &c.sc.tables.retained.skinned[of(c, id)], a).p;
    // A model's mesh on the GPU against the CPU skin of `now`; its previous positions against that of `before`.
    let check = |what: &str, c: &LiveCore, id: u32, now: &crate::desc::Animation, before: &crate::desc::Animation| {
        skinned_is_the_cpus(what, c, &c.sc.tables.retained.skinned[of(c, id)], &format!("m{id}"), now, before);
    };
    let built = live.sc.tables.retained.skinned.len();
    let prev_size = live.sc.up.prev_vertices.size();
    {
        let i = &live.sc.instances[live.sc.tables.retained.skinned[of(&live, 31)].instance as usize];
        assert!(i.prev == i.verts - live.sc.dynamic_verts.0, "a mesh's previous positions are counted from the first vertex that moves");
    }

    // One of a model the scene has, in a pose of its own.
    add(&mut w, 32, "arm", bend(0.3), Vec3::new(-0.2, -0.8, 0.9));
    assert!(!live.commit(&mut w).unwrap(), "added: in place ({:?})", live.fallback);
    let (g, t) = (of(&live, 32), of(&live, 30));
    let (sk, its) = (live.sc.tables.retained.skinned[g].clone(), live.sc.tables.retained.skinned[t].clone());
    assert_eq!((g, sk.source, sk.mesh != its.mesh, live.sc.meshes[sk.mesh as usize].deforms), (built, its.source, true, true), "a mesh of its own that deforms, skinned from the model's one copy of its corners, the next of the skinned");
    assert!(live.sc.edit.in_room(sk.instance as usize) && live.sc.instances[sk.instance as usize].prev as usize >= live.sc.edit.prev.base && seen_by_rays(&live, sk.instance), "its record and its previous vertices are the room's, and the rays see it");
    assert!(live.sc.up.prev_vertices.size() > prev_size, "the previous vertices' buffer was made again, larger");
    check("added", &live, 32, &bend(0.3), &bend(0.3));
    check("the built one beside it", &live, 30, &bend(0.0), &bend(0.0));
    let added = against_a_build("added", &mut live, &w);
    assert!(apart(&loaded, &added) > 0.5, "it is in the picture ({:.2} steps)", apart(&loaded, &added));

    // Its motion at a new pose is a built one's: the same world built, both posed on in place, a frame of each.
    let mut w2 = w.clone();
    let mut fresh = open(&w2).unwrap();
    w2.take_changes();
    for id in [30, 31, 32] {
        w.set_animation(id, Some(bend(0.8))).unwrap();
        w2.set_animation(id, Some(bend(0.8))).unwrap();
    }
    assert!(!live.commit(&mut w).unwrap() && !fresh.commit(&mut w2).unwrap(), "posed on: in place ({:?}, {:?})", live.fallback, fresh.fallback);
    check("posed on", &live, 32, &bend(0.8), &bend(0.3));
    check("the built one posed on", &live, 30, &bend(0.8), &bend(0.0));
    check("the other built one posed on", &live, 31, &bend(0.8), &bend(0.0));
    let motion = |c: &mut LiveCore| -> Vec<f32> {
        (c.fixed_dt, c.frame, c.reset) = (Some(1.0 / 60.0), 16, true);
        c.render(1, |_, _| {});
        let m = &c.targets.kernel.motion;
        read(c, &m.buffer, m.offset, m.size)
    };
    let (a, b) = (motion(&mut live), motion(&mut fresh));
    let moving = |m: &[f32]| m.chunks_exact(4).filter(|p| p[3] > 0.5 && (p[0].abs() + p[1].abs() + p[2].abs()) > 1e-3).count();
    assert!(moving(&a) > 20 && moving(&a) == moving(&b), "pixels that moved: {} here, {} in a build", moving(&a), moving(&b));
    let off = a.iter().zip(&b).map(|(x, y)| (x - y).abs()).fold(0.0f32, f32::max);
    assert!(off < 1e-3, "the motion vectors are a build's (off by {off} at most)");
    // No vector is longer than the furthest a corner of a model went (a kernel that takes another triangle's previous
    // vertices gives vectors as long as the mesh; another mesh's, anything), and some are nearly as long.
    let reach = |c: &LiveCore, id: u32, before: &crate::desc::Animation| -> f32 {
        let world = c.sc.instances[c.sc.tables.retained.skinned[of(c, id)].instance as usize].world;
        let corners = |v: &[f32]| -> Vec<Vec3> { v.chunks_exact(3).map(Vec3::from_slice).collect() };
        corners(&cpu(c, id, &bend(0.8))).iter().zip(corners(&cpu(c, id, before))).map(|(x, y)| world.transform_vector3(*x - y).length()).fold(0.0, f32::max)
    };
    let far = [(30, bend(0.0)), (31, bend(0.0)), (32, bend(0.3))].iter().map(|(id, before)| reach(&live, *id, before)).fold(0.0f32, f32::max);
    let longest = a.chunks_exact(4).filter(|p| p[3] > 0.5).map(|p| Vec3::new(p[0], p[1], p[2]).length()).fold(0.0f32, f32::max);
    assert!(longest <= far * 1.001 + 1e-4 && longest > far * 0.2, "the longest motion vector is {longest}; the furthest a corner went, {far}");
    drop(fresh);

    // Moved, hidden and shown, as one a build placed.
    w.set_transform(32, Vec3::new(0.2, -0.7, 1.0), glam::Quat::from_rotation_y(-0.4), Vec3::splat(1.2)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the one added moved: in place ({:?})", live.fallback);
    assert_eq!(live.sc.instances[sk.instance as usize].world, w.world_matrix(32), "its instance stands where it was moved to");
    let moved = against_a_build("the one added moved", &mut live, &w);
    w.set_visible(32, false).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the one added hidden: in place ({:?})", live.fallback);
    assert!(!seen_by_rays(&live, sk.instance), "no ray sees it");
    against_a_build("the one added hidden", &mut live, &w);
    w.set_visible(32, true).unwrap();
    w.set_animation(32, Some(bend(0.5))).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the one added shown and posed: in place ({:?})", live.fallback);
    check("shown and posed", &live, 32, &bend(0.5), &bend(0.8));
    let shown = against_a_build("the one added shown", &mut live, &w);
    assert!(apart(&moved, &shown) > 0.2, "its new pose is in the picture ({:.2} steps)", apart(&moved, &shown));

    // Many at once, of both models (more triangles than the room has): every room grows again, and each is skinned as
    // the build skins it.
    let rooms_size = |c: &LiveCore| (c.sc.up.vertices.size(), c.sc.up.words.cap(crate::heap::Stream::Indices));
    let (size, ids) = (rooms_size(&live), (100..140).collect::<Vec<u32>>());
    for (k, &id) in ids.iter().enumerate() {
        add(&mut w, id, if k % 2 == 0 { "skin-blend" } else { "arm" }, bend(0.1 + 0.02 * k as f32), Vec3::new(-1.5 + 0.075 * k as f32, 0.3, 0.6));
    }
    assert!(!live.commit(&mut w).unwrap(), "40 added at once: in place ({:?})", live.fallback);
    assert!(rooms_size(&live).0 > size.0 && rooms_size(&live).1 > size.1, "the vertices' buffer and the triangles' indices were made again, larger ({size:?} -> {:?})", rooms_size(&live));
    for (k, &id) in ids.iter().enumerate() {
        let a = bend(0.1 + 0.02 * k as f32);
        check(&format!("one of 40 added ({id})"), &live, id, &a, &a);
    }
    // (Frames were drawn since its last pose: its previous vertices are that pose's too.)
    check("the first added, after the rooms grew", &live, 32, &bend(0.5), &bend(0.5));
    against_a_build("40 added at once", &mut live, &w);
    // Every other one hidden, and shown again.
    for &id in ids.iter().step_by(2) {
        w.set_visible(id, false).unwrap();
    }
    assert!(!live.commit(&mut w).unwrap(), "20 of them hidden: in place ({:?})", live.fallback);
    against_a_build("20 of them hidden", &mut live, &w);
    for &id in ids.iter().step_by(2) {
        w.set_visible(id, true).unwrap();
    }
    assert!(!live.commit(&mut w).unwrap(), "shown again: in place ({:?})", live.fallback);
    // (A model shown has its power back, and what a power edit touched keeps a short history for half a second of the
    // scene's clock, which a game's frames advance and a test's do not: past it.)
    for _ in 0..6 {
        live.advance_time(0.1);
    }
    against_a_build("the 20 shown again", &mut live, &w);
    for &id in &ids {
        w.set_animation(id, Some(bend(0.9))).unwrap();
    }
    assert!(!live.commit(&mut w).unwrap(), "the 40 posed on: in place ({:?})", live.fallback);
    for (k, &id) in ids.iter().enumerate() {
        check(&format!("one of 40 posed on ({id})"), &live, id, &bend(0.9), &bend(0.1 + 0.02 * k as f32));
    }
    against_a_build("the 40 posed on", &mut live, &w);

    // Removed: its slot among the skinned, its record, its triangles and its previous vertices are the room's again,
    // and the next one added takes them.
    let (mesh, prev, tri, vertices) = (sk.mesh, live.sc.instances[sk.instance as usize].prev, live.sc.gpu_instances[sk.instance as usize].info[0], live.sc.meshes[sk.mesh as usize].vcount);
    let first_vertex = live.sc.instances[sk.instance as usize].verts;
    w.remove(32);
    assert!(!live.commit(&mut w).unwrap(), "the one added removed: in place ({:?})", live.fallback);
    assert!(live.sc.tables.retained.skinned[g].mesh == u32::MAX && live.sc.edit.free_skinned == vec![g as u32] && live.sc.edit.dead_meshes.contains(&mesh) && !seen_by_rays(&live, sk.instance), "its slot and its mesh are free, no ray sees it");
    assert!(live.sc.edit.prev.free.iter().any(|(&at, &n)| at <= prev as usize && prev as usize + vertices as usize <= at + n), "its previous vertices are the room's again");
    against_a_build("the one added removed", &mut live, &w);
    add(&mut w, 34, "arm", bend(0.6), Vec3::new(0.0, -0.8, 0.9));
    assert!(!live.commit(&mut w).unwrap(), "the next added: in place ({:?})", live.fallback);
    let next = live.sc.tables.retained.skinned[of(&live, 34)].clone();
    assert_eq!((of(&live, 34), next.mesh, next.instance, live.sc.instances[next.instance as usize].prev, live.sc.gpu_instances[next.instance as usize].info[0]), (g, mesh, sk.instance, prev, tri), "it has the slot, the mesh, the record, the previous vertices and the triangles of the one removed");
    assert_eq!(live.sc.instances[next.instance as usize].verts, first_vertex, "and its vertices");
    check("the next added", &live, 34, &bend(0.6), &bend(0.6));
    w.set_animation(34, Some(bend(0.2))).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the next added posed on: in place ({:?})", live.fallback);
    check("the next added posed on", &live, 34, &bend(0.2), &bend(0.6));
    against_a_build("the next added posed on", &mut live, &w);

    // One the build placed removed, and another of its model added: the build's mesh stays, the model is still the scene's.
    w.remove(30);
    add(&mut w, 35, "arm", bend(0.4), Vec3::new(-1.2, -0.8, 0.8));
    assert!(!live.commit(&mut w).unwrap(), "a built one removed and another of its model added: in place ({:?})", live.fallback);
    check("another of a removed one's model", &live, 35, &bend(0.4), &bend(0.4));
    against_a_build("a built one removed and another added", &mut live, &w);

    // More of them, in one commit that makes no room grow but the skinning pass's own: the pass reads its new table.
    let (grows, rooms, more) = (live.sc.edit.grows, live.sc.up.skin.as_ref().unwrap().rooms(), (200..224).collect::<Vec<u32>>());
    for (k, &id) in more.iter().enumerate() {
        add(&mut w, id, "arm", bend(0.33), Vec3::new(-2.8 + 0.1 * k as f32, -1.6, 0.9));
    }
    assert!(!live.commit(&mut w).unwrap(), "24 more added: in place ({:?})", live.fallback);
    assert!(live.sc.edit.grows == grows && live.sc.up.skin.as_ref().unwrap().rooms() != rooms, "no room grew but the pass's ({:?} -> {:?})", rooms, live.sc.up.skin.as_ref().unwrap().rooms());
    for &id in &more {
        w.set_animation(id, Some(bend(0.7))).unwrap();
    }
    assert!(!live.commit(&mut w).unwrap(), "the 24 posed on: in place ({:?})", live.fallback);
    for &id in &more {
        check(&format!("one of 24 more posed on ({id})"), &live, id, &bend(0.7), &bend(0.33));
    }
    for &id in &more {
        w.remove(id);
    }
    assert!(!live.commit(&mut w).unwrap(), "the 24 removed: in place ({:?})", live.fallback);
    against_a_build("24 more added, posed and removed", &mut live, &w);

    // Previous vertices kept mesh by mesh. Two more, one after the other in the room; the first posed and, before a
    // frame is drawn, removed, a mesh of two triangles and a third model taking what it had: the third's previous
    // vertices are where the first's were, its triangles are not.
    let place = |c: &LiveCore, id: u32| {
        let i = c.sc.tables.retained.instance(id).unwrap().instance as usize;
        (c.sc.gpu_instances[i].info[0], c.sc.instances[i].prev)
    };
    // (A model's vertices: fewer than three a triangle.)
    let nv = live.sc.meshes[live.sc.tables.retained.skinned[of(&live, 35)].mesh as usize].vcount;
    assert!(nv > 0 && nv < 12, "the model's four triangles share vertices ({nv})");
    add(&mut w, 50, "arm", bend(0.1), Vec3::new(-2.6, -0.2, 0.7));
    add(&mut w, 51, "arm", bend(0.1), Vec3::new(-2.1, -0.2, 0.7));
    assert!(!live.commit(&mut w).unwrap(), "two more: in place ({:?})", live.fallback);
    let ((ta, pa), (tb, pb)) = (place(&live, 50), place(&live, 51));
    assert_eq!((tb, pb), (ta + 4, pa + nv), "the two lie one after the other");
    picture(&mut live, 2);
    w.set_animation(50, Some(bend(0.5))).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the first posed: in place ({:?})", live.fallback);
    w.remove(50);
    w.set_geometry(8, Geometry { positions: vec![-0.1, -0.1, 0.0, 0.1, -0.1, 0.0, 0.1, 0.1, 0.0, -0.1, 0.1, 0.0], normals: [0.0, 0.0, 1.0].repeat(4), uvs: vec![0.0; 8], indices: vec![0, 1, 2, 0, 2, 3], groups: vec![], colors: vec![] }).unwrap();
    w.set_object(49, "two".into(), None, Kind::Mesh { geometry: 8, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
    w.set_transform(49, Vec3::new(-2.6, 0.6, 0.7), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    add(&mut w, 52, "arm", bend(0.2), Vec3::new(-2.6, -0.2, 0.7));
    assert!(!live.commit(&mut w).unwrap(), "the first removed, a mesh and a third added: in place ({:?})", live.fallback);
    assert_eq!(place(&live, 52), (tb + 4, pa), "the third: its triangles after the second's, its previous vertices where the first's were");
    picture(&mut live, 4);
    check("the third, frames on (the first's pose is no one's to keep)", &live, 52, &bend(0.2), &bend(0.2));
    // The second and the third posed; then, before a frame is drawn, the third alone again: the second's previous
    // vertices are its pose's (it stands), the third's the pose between.
    w.set_animation(51, Some(bend(0.6))).unwrap();
    w.set_animation(52, Some(bend(0.7))).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "both posed: in place ({:?})", live.fallback);
    w.set_animation(52, Some(bend(0.9))).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the third posed again: in place ({:?})", live.fallback);
    check("the second, which stands", &live, 51, &bend(0.6), &bend(0.6));
    check("the third, posed twice", &live, 52, &bend(0.9), &bend(0.7));
    against_a_build("previous vertices kept mesh by mesh", &mut live, &w);

    // A rebuild's: one whose pose mirrors other primitives than the scene's; one of a model the scene has not (by its nodes).
    add(&mut w, 36, "skin-blend", pose("flip", 0.9), Vec3::new(0.6, 0.4, 0.7));
    assert!(live.commit(&mut w).unwrap(), "one whose pose mirrors otherwise: a rebuild");
    against_a_build("one whose pose mirrors otherwise", &mut live, &w);
    w.set_object(37, "m37".into(), None, Kind::Model { uri: file("skin-blend"), nodes: Some(vec!["strip".into()]), animation: Some(bend(0.2)), functions: vec![] }, true, false).unwrap();
    w.set_transform(37, Vec3::new(-0.6, 0.5, 0.7), glam::Quat::IDENTITY, Vec3::splat(1.2)).unwrap();
    assert!(live.commit(&mut w).unwrap(), "one of a model the scene has not: a rebuild");
    against_a_build("one of a model the scene has not", &mut live, &w);
}

/// In a scene with particle systems the rooms for edits do not grow (the particle passes hold the scene's buffers),
/// and a skinned model added needs room for its previous vertices: a rebuild's, as a mesh larger than the room is
/// there. Posed on and removed, the build's are in place as anywhere.
#[test]
fn a_posed_skinned_model_added_beside_particles_is_a_rebuilds() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let bend = |time| Some(crate::desc::Animation { clip: "bend".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let arm = |time| Kind::Model { uri: "tests/render/data/arm.glb".into(), nodes: None, animation: bend(time), functions: vec![] };
    let mut w = world();
    w.set_particle_fn("spark", "fn pf_spark(i: PIn, p: array<vec4<f32>, 8>) -> POut { return POut(vec3<f32>(0.3, 0.2, 1.0), vec3<f32>(0.05, 0.0, 0.0), vec3<f32>(0.0, 0.05, 0.0), true, vec4<f32>(0.0)); }".into(), String::new());
    w.set_object(18, "sparks".into(), None, Kind::Particles { count: 3, emitter: "spark".into(), params: vec![], material: 5, emitter_area: 0.01 }, true, false).unwrap();
    // (A mesh the scene says it edits: room for triangles and records, which a model's instance would take.)
    w.set_object(28, "own".into(), None, Kind::Mesh { geometry: 3, material: 1, own_blas: true, materials: vec![] }, true, false).unwrap();
    w.set_transform(28, Vec3::new(1.4, -0.7, 0.4), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    for (id, x) in [(30, -0.9), (31, 0.0)] {
        w.set_object(id, format!("arm{id}"), None, arm(0.0), true, false).unwrap();
        w.set_transform(id, Vec3::new(x, -1.0, 0.8), glam::Quat::IDENTITY, Vec3::splat(2.0)).unwrap();
    }
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    if !live.g.hwrt {
        return eprintln!("skipped: no hardware ray tracing");
    }
    assert!(live.sc.up.particles.is_some() && live.sc.edit.tris.cap >= live.sc.edit.tris.end + 4, "a scene with a particle pass, and room for a model's triangles");
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        fresh.frame = live.frame;
        forget(live);
        let (a, b) = (picture(live, 64), picture(&mut fresh, 64));
        assert!(apart(&a, &b) < 0.35, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
    };
    w.set_animation(30, bend(0.6)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a built one posed: in place ({:?})", live.fallback);
    against_a_build("a built one posed", &mut live, &w);
    w.set_object(32, "arm32".into(), None, arm(0.3), true, false).unwrap();
    w.set_transform(32, Vec3::new(0.9, -1.0, 0.8), glam::Quat::IDENTITY, Vec3::splat(2.0)).unwrap();
    assert!(live.commit(&mut w).unwrap(), "one added beside particles: a rebuild");
    assert!(live.fallback.as_deref().is_some_and(|f| f.contains("previous vertices")), "for its previous vertices' room ({:?})", live.fallback);
    against_a_build("one added beside particles", &mut live, &w);
    w.remove(31);
    assert!(!live.commit(&mut w).unwrap(), "one removed beside particles: in place ({:?})", live.fallback);
    against_a_build("one removed beside particles", &mut live, &w);
}

/// A posed skinned model is removed in place: its instance is no object's and no ray sees it, the others are posed
/// on as ever, and the picture is a build's. One that is hidden is removed in place too. Under either traversal.
#[test]
fn a_posed_skinned_model_is_removed_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let bend = |time| Some(crate::desc::Animation { clip: "bend".into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let mut w = world();
    for (id, x) in [(30, -0.9), (31, 0.0), (32, 0.9)] {
        w.set_object(id, format!("arm{id}"), None, Kind::Model { uri: "tests/render/data/arm.glb".into(), nodes: None, animation: bend(0.0), functions: vec![] }, true, false).unwrap();
        w.set_transform(id, Vec3::new(x, -1.0, 0.8), glam::Quat::IDENTITY, Vec3::splat(2.0)).unwrap();
    }
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 64), picture(&mut fresh, 64));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let loaded = against_a_build("as loaded", &mut live, &w);
    let record = |c: &LiveCore, id: u32| c.sc.tables.retained.instance(id).expect("a posed skinned model").instance;
    let (r30, r31, r32) = (record(&live, 30), record(&live, 31), record(&live, 32));
    w.remove(31);
    assert!(!live.commit(&mut w).unwrap(), "removed: in place ({:?})", live.fallback);
    assert!(!seen_by_rays(&live, r31) && seen_by_rays(&live, r30) && seen_by_rays(&live, r32), "no ray sees the one removed; the others are seen");
    assert!(live.sc.tables.retained.instance(31).is_none() && live.pick(0.5, 0.5).is_none_or(|p| p.0 != "arm31"), "it is no object's, and a click does not find it");
    let removed = against_a_build("removed", &mut live, &w);
    assert!(apart(&loaded, &removed) > 0.5, "it is out of the picture ({:.2} steps)", apart(&loaded, &removed));
    // The others posed and moved on, in place.
    w.set_animation(30, bend(0.7)).unwrap();
    w.set_transform(32, Vec3::new(0.3, -0.9, 0.9), glam::Quat::from_rotation_y(0.4), Vec3::splat(2.0)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "the others posed and moved: in place ({:?})", live.fallback);
    let on = against_a_build("the others posed and moved", &mut live, &w);
    assert!(apart(&removed, &on) > 0.5, "that is in the picture ({:.2} steps)", apart(&removed, &on));
    // One hidden, then removed: in place both.
    w.set_visible(32, false).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "hidden: in place ({:?})", live.fallback);
    w.remove(32);
    assert!(!live.commit(&mut w).unwrap(), "a hidden one removed: in place ({:?})", live.fallback);
    assert!(!seen_by_rays(&live, r32) && live.sc.tables.retained.instance(32).is_none(), "no ray sees it, it is no object's");
    against_a_build("a hidden one removed", &mut live, &w);
    // The last, posed in the commit that removes it: in place, nothing left of it.
    w.set_animation(30, bend(0.2)).unwrap();
    w.remove(30);
    assert!(!live.commit(&mut w).unwrap(), "posed and removed at once: in place ({:?})", live.fallback);
    assert!(!seen_by_rays(&live, r30), "no ray sees it");
    against_a_build("all removed", &mut live, &w);
}

/// Morph targets and blended clips in the skinning pass. Two of tests/render/data/morph-blend.glb (a skinned strip
/// with two targets and a quad beside the skin with one, at weight 0.5 as the file has it) and a model without
/// targets, each a mesh of its own: after each new pose (clips blended by weights, weights from a clip, weights the
/// pose names, a model posed alone) the GPU's triangles and shading attributes of each mesh are its model's triangles
/// for the pose as the CPU skins them, in place, and the picture is a build's (which skins on the CPU).
#[test]
fn the_skinning_pass_morphs_and_blends_as_the_cpu_skin() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let layer = |clip: &str, time, weight| crate::desc::Layer { clip: clip.into(), time, weight, r#loop: false, within: vec![], group: 0 };
    let rest = crate::desc::Animation { layers: vec![layer("bend", 0.0, 1.0)], ..Default::default() };
    let mut w = world();
    for (id, uri, x) in [(30, "morph-blend", -0.7), (31, "arm", 1.5), (32, "morph-blend", 0.4)] {
        w.set_object(id, format!("m{id}"), None, Kind::Model { uri: format!("tests/render/data/{uri}.glb"), nodes: None, animation: Some(rest.clone()), functions: vec![] }, true, false).unwrap();
        w.set_transform(id, Vec3::new(x, -0.6, 0.8), glam::Quat::from_rotation_y(0.2), Vec3::splat(1.1)).unwrap();
    }
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    assert_eq!(live.sc.morphs.verts.len(), 22, "the model's morph targets once, whatever its placements");
    let check = |what: &str, c: &LiveCore, poses: &[(u32, &crate::desc::Animation, &crate::desc::Animation)]| {
        for (id, now, before) in poses {
            let sk = c.sc.tables.retained.skinned.iter().find(|sk| sk.object == *id).expect("the model's mesh");
            skinned_is_the_cpus(&format!("{what}, object {id}"), c, sk, &format!("m{id}"), now, before);
        }
    };
    check("as built", &live, &[(30, &rest, &rest), (31, &rest, &rest), (32, &rest, &rest)]);
    // Clips blended, a clip's weights, weights the pose names.
    let blended = crate::desc::Animation { layers: vec![layer("bend", 0.7, 0.6), layer("twist", 0.3, 0.8), layer("swell", 0.8, 1.0)], morphs: [("blob".to_string(), vec![1.0])].into(), ..Default::default() };
    let bent = crate::desc::Animation { clip: "bend".into(), time: 0.6, ..Default::default() };
    for (id, a) in [(30, &blended), (31, &bent), (32, &blended)] {
        w.set_animation(id, Some(a.clone())).unwrap();
    }
    assert!(!live.commit(&mut w).unwrap(), "blended: in place ({:?})", live.fallback);
    check("blended", &live, &[(30, &blended, &rest), (31, &bent, &rest), (32, &blended, &rest)]);
    let cpu = |c: &LiveCore, id: u32, a: &crate::desc::Animation| skinned_on_cpu(c, c.sc.tables.retained.skinned.iter().find(|sk| sk.object == id).unwrap(), a).p;
    assert!(cpu(&live, 30, &blended).iter().zip(&cpu(&live, 30, &crate::desc::Animation { morphs: Default::default(), ..blended.clone() })).any(|(a, b)| (a - b).abs() > 0.05), "the weights the pose names move the mesh");
    // One posed alone, by weights only: the other of its model stays as it was.
    let swollen = crate::desc::Animation { clip: "twist".into(), time: 0.6, r#loop: false, morphs: [("strip".to_string(), vec![0.7, 1.3]), ("#3".to_string(), vec![-0.5])].into(), ..Default::default() };
    w.set_animation(32, Some(swollen.clone())).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "one posed alone: in place ({:?})", live.fallback);
    check("one posed alone", &live, &[(32, &swollen, &blended), (30, &blended, &blended), (31, &bent, &bent)]);
    // The picture is a build's.
    let mut fresh = open(&w).unwrap();
    forget(&mut live);
    let (a, b) = (picture(&mut live, 64), picture(&mut fresh, 64));
    assert!(apart(&a, &b) < 0.5, "posed in place: the picture is {:.2} steps from a build's", apart(&a, &b));
}

/// The skinning pass writes what the CPU skin writes. Two models (tests/render/data/skin-blend.glb: 72 triangles,
/// vertices two joints hold, weights that do not sum to one, a primitive with tangents and one without normals, a
/// mesh on a node beside the skin that mirrors it, a joint turned about an axis that is neither the normals' nor the
/// tangents', its materials in an order a mesh laid out by material does not keep; and arm.glb), two of each, each
/// a mesh of its own, in a scene with a movable light's card: after each new pose the GPU's
/// triangles, shading attributes and BLAS input of each mesh are its model's triangles for the pose, the previous
/// frame's vertices are the pose before, and the CPU has the mesh as it is now when asked. One posed alone leaves
/// the others' as they were. Also after the scene's buffers were made again larger, and a pose that mirrors other
/// primitives than the mesh was made for is a rebuild's. Under software traversal there is no BLAS input: each mesh's
/// tree keeps its model's shape and has the pose's boxes, and the top tree its unit by them. The motion vectors of a
/// pose are no longer than its corners went, under either.
#[test]
fn the_skinning_pass_writes_what_the_cpu_skin_writes() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let pose = |clip: &str, time| crate::desc::Animation { clip: clip.into(), time, r#loop: true, nodes: Default::default(), ..Default::default() };
    let bend = |time| pose("bend", time);
    let mut w = world();
    for (id, uri, x) in [(30, "skin-blend", -0.5), (31, "skin-blend", 0.9), (32, "arm", -1.5), (33, "arm", 1.6)] {
        w.set_object(id, format!("m{id}"), None, Kind::Model { uri: format!("tests/render/data/{uri}.glb"), nodes: None, animation: Some(bend(0.0)), functions: vec![] }, true, false).unwrap();
        w.set_transform(id, Vec3::new(x, -0.6, 0.8), glam::Quat::from_rotation_y(0.3), Vec3::splat(1.1)).unwrap();
    }
    // (A rect light's card, far below: an instance of a mesh that does not deform.)
    let card = serde_json::from_value(serde_json::json!({ "type": "rect", "color": [1, 1, 1], "castShadow": true, "intensity": 1, "width": 0.2, "height": 0.2, "range": 0 })).unwrap();
    w.set_object(21, "card".into(), None, Kind::Light(card), true, false).unwrap();
    w.set_transform(21, Vec3::new(0.0, -60.0, 0.0), glam::Quat::IDENTITY, Vec3::ONE).unwrap();
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let hw = live.g.hwrt;
    assert!(live.sc.meshes.iter().any(|m| m.deforms && m.first > 0), "a deforming mesh that is not the pool's first");
    {
        let g = live.sc.tables.retained.skinned.iter().find(|g| g.uri.ends_with("skin-blend.glb")).expect("the model's mesh");
        assert!(g.order.iter().enumerate().any(|(at, &(k, _, _))| at as u32 != k), "the mesh has the model's triangles in another order (by material)");
    }
    // (A mesh, its instance and its object, for each deforming mesh of the scene.)
    let deforming = |c: &LiveCore| c.sc.tables.retained.skinned.iter().map(|g| (g.uri.clone(), g.order.clone(), g.instance, g.object)).collect::<Vec<_>>();
    assert_eq!(deforming(&live).len(), 4, "four models, each a mesh of its own");
    let read = |c: &LiveCore, b: &wgpu::Buffer, at: u64, bytes: u64| -> Vec<f32> { read_back(c, b, at, bytes) };
    // What the CPU skin gives a mesh for a pose: its triangles' corners, nine numbers a triangle.
    let cpu = |c: &LiveCore, g: usize, a: &crate::desc::Animation| skinned_on_cpu(c, &c.sc.tables.retained.skinned[g], a).p;
    // Software traversal: a mesh's tree on the GPU has its model's tree's shape (the links, word for word) and the
    // pose's boxes: a leaf's its triangles' (`corners`: the CPU skin's, nine numbers a triangle), an interior node's
    // its two children's. The mesh's bounds are the root's, and the top tree's leaf of its unit is those, placed.
    let tree = |what: &str, c: &LiveCore, g: usize, corners: &[f32]| {
        let Some(units) = &c.sc.up.units else { return };
        let sk = &c.sc.tables.retained.skinned[g];
        let (t, shape) = (units.trees[sk.mesh as usize].expect("a unit's tree"), &c.sc.skin_trees[sk.source as usize]);
        assert!(t.len as usize == shape.len() && t.len > 0, "{what}: its tree is as long as its model's ({} nodes, {})", t.len, shape.len());
        let words = read(c, &c.sc.up.bg_parts.nodes, t.root as u64 * 32, t.len as u64 * 32);
        let nodes: &[crate::bvh::GpuNode] = bytemuck::cast_slice(&words);
        let (mut leaves, mut seen) = (0, vec![false; corners.len() / 9]);
        for (k, (n, m)) in nodes.iter().zip(shape).enumerate() {
            assert_eq!((n.left_or_first, n.count), (m.left_or_first, m.count), "{what}: node {k} is linked as its model's");
            let (lo, hi) = (Vec3::from(n.bmin), Vec3::from(n.bmax));
            if n.count > 0 {
                let own = &corners[n.left_or_first as usize * 9..(n.left_or_first + n.count) as usize * 9];
                let (a, b) = own.chunks_exact(3).fold((Vec3::splat(f32::INFINITY), Vec3::splat(f32::NEG_INFINITY)), |(a, b), p| (a.min(Vec3::from_slice(p)), b.max(Vec3::from_slice(p))));
                assert!((lo - a).abs().max_element() <= 2e-5 * a.abs().max_element().max(1.0) && (hi - b).abs().max_element() <= 2e-5 * b.abs().max_element().max(1.0), "{what}: leaf {k}'s box is {lo} .. {hi}; its triangles', {a} .. {b}");
                (n.left_or_first..n.left_or_first + n.count).for_each(|i| seen[i as usize] = true);
                leaves += 1;
            } else {
                let (x, y) = (nodes[n.left_or_first as usize], nodes[n.left_or_first as usize + 1]);
                assert_eq!((lo, hi), (Vec3::from(x.bmin).min(y.bmin.into()), Vec3::from(x.bmax).max(y.bmax.into())), "{what}: node {k}'s box is its children's");
            }
        }
        // (A leaf holds 16 triangles at most: the larger model's tree has interior nodes.)
        assert!((leaves > 1 || seen.len() <= 16) && seen.iter().all(|&s| s), "{what}: every triangle is in a leaf ({leaves} leaves)");
        assert_eq!((Vec3::from(t.lo), Vec3::from(t.hi)), (nodes[0].bmin.into(), nodes[0].bmax.into()), "{what}: the mesh's bounds are its root's");
        let unit = crate::units::UnitBox::new(sk.instance, c.sc.instances[sk.instance as usize].world, t.lo, t.hi);
        let leaf = units.kept.nodes.iter().find(|n| n.count > 0 && n.left_or_first == sk.instance).expect("the unit's leaf of the top tree");
        assert_eq!((leaf.bmin, leaf.bmax), (unit.lo.into(), unit.hi.into()), "{what}: the top tree has the unit by its mesh's bounds, placed");
    };
    let check_one = |what: &str, c: &LiveCore, g: usize, now: &crate::desc::Animation, before: &crate::desc::Animation| {
        let sk = &c.sc.tables.retained.skinned[g];
        let what = format!("{what}, {} (object {})", sk.uri, sk.object);
        let corners = skinned_is_the_cpus(&what, c, sk, &format!("m{}", sk.object), now, before);
        tree(&what, c, g, &corners);
    };
    let check = |what: &str, c: &LiveCore, now: &crate::desc::Animation, before: &crate::desc::Animation| {
        for g in 0..deforming(c).len() {
            check_one(what, c, g, now, before);
        }
    };
    let all = |w: &mut World, a: &crate::desc::Animation| {
        for id in [30, 31, 32, 33] {
            w.set_animation(id, Some(a.clone())).unwrap();
        }
    };
    let (first, second, third) = (bend(0.0), bend(0.75), bend(0.4));
    let loaded: Vec<Vec<f32>> = (0..4).map(|g| cpu(&live, g, &first)).collect();
    for (what, now, before) in [("a new pose", &second, &first), ("the next", &third, &second)] {
        all(&mut w, now);
        assert!(!live.commit(&mut w).unwrap(), "{what}: in place ({:?})", live.fallback);
        check(what, &live, now, before);
    }
    assert!((0..4).all(|g| cpu(&live, g, &third).iter().zip(&loaded[g]).any(|(a, b)| (a - b).abs() > 0.05)), "the pose moves every mesh");
    // One posed alone: its mesh, and the others' as they were (their previous frame's vertices their own pose now).
    let alone = bend(0.15);
    w.set_animation(31, Some(alone.clone())).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "one posed alone: in place ({:?})", live.fallback);
    for g in 0..4 {
        if deforming(&live)[g].3 == 31 {
            check_one("one posed alone", &live, g, &alone, &third);
        } else {
            check_one("the others, left alone", &live, g, &third, &third);
        }
    }
    w.set_animation(31, Some(third.clone())).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "and back: in place ({:?})", live.fallback);
    // The picture is a build's.
    let pictured = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 64), picture(&mut fresh, 64));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
    };
    pictured("posed in place", &mut live, &w);
    // Moved alone (a model the scene did not call movable): its instance, in place, and the picture a build's.
    w.set_transform(31, Vec3::new(1.1, -0.4, 0.9), glam::Quat::from_rotation_y(0.5), Vec3::splat(1.1)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "a posed model moved: in place ({:?})", live.fallback);
    let stands = |c: &LiveCore, id: u32| c.sc.instances[c.sc.tables.retained.instance(id).unwrap().instance as usize].world;
    assert_eq!(stands(&live, 31), w.world_matrix(31), "its instance stands where the model was moved to");
    pictured("a posed model moved", &mut live, &w);
    // Posed in the same frame as moved: in place, the mesh skinned, the instance moved.
    w.set_transform(30, Vec3::new(-0.9, -0.5, 0.9), glam::Quat::from_rotation_y(-0.2), Vec3::splat(1.1)).unwrap();
    all(&mut w, &bend(0.9));
    assert!(!live.commit(&mut w).unwrap(), "posed and moved at once: in place ({:?})", live.fallback);
    check("posed and moved at once", &live, &bend(0.9), &third);
    assert_eq!(stands(&live, 30), w.world_matrix(30), "its instance stands where the model was moved to");
    pictured("posed and moved at once", &mut live, &w);
    // The scene's buffers made again, larger (a mesh of more triangles and more vertices than the room for edits has,
    // added in place, far below the view): the pass writes the new ones.
    let rooms_size = |c: &LiveCore| (c.sc.up.vertices.size(), c.sc.up.words.cap(crate::heap::Stream::Indices));
    let size = rooms_size(&live);
    let n = (((live.sc.edit.verts.cap - live.sc.edit.verts.end) as f64).sqrt() as u32 + 1).max(200);
    let positions: Vec<f32> = (0..=n).flat_map(|y| (0..=n).flat_map(move |x| [x as f32, y as f32, 0.0])).collect();
    let indices: Vec<u32> = (0..n).flat_map(|y| (0..n).flat_map(move |x| { let k = y * (n + 1) + x; [k, k + 1, k + n + 2, k, k + n + 2, k + n + 1] })).collect();
    let corners = ((n + 1) * (n + 1)) as usize;
    w.set_geometry(7, Geometry { normals: [0.0, 0.0, 1.0].repeat(corners), uvs: vec![0.0; corners * 2], positions, indices, groups: vec![], colors: vec![] }).unwrap();
    w.set_object(40, "sheet".into(), None, Kind::Mesh { geometry: 7, material: 1, own_blas: false, materials: vec![] }, true, false).unwrap();
    w.set_transform(40, Vec3::new(0.0, -80.0, 0.0), glam::Quat::IDENTITY, Vec3::splat(0.001)).unwrap();
    // (Software traversal's room does not grow: a rebuild's there.)
    assert_eq!(live.commit(&mut w).unwrap(), !hw, "a large mesh added: in place under hardware traversal ({:?})", live.fallback);
    assert!(!hw || (rooms_size(&live).0 > size.0 && rooms_size(&live).1 > size.1), "the vertices' buffer and the triangles' indices were made again, larger ({size:?} -> {:?})", rooms_size(&live));
    if !hw {
        picture(&mut live, 2);
    }
    // (Under software traversal this is a build's: the meshes, and their trees, as the build makes them for a pose.)
    check("after a large mesh was added", &live, &bend(0.9), &bend(0.9));
    all(&mut w, &bend(0.25));
    assert!(!live.commit(&mut w).unwrap(), "posed after the buffers grew: in place ({:?})", live.fallback);
    check("posed after the buffers grew", &live, &bend(0.25), &bend(0.9));
    // The motion of that pose: no vector is longer than the furthest a corner of a model went (a kernel that takes
    // another triangle's previous vertices gives vectors as long as the mesh), and some are nearly as long.
    {
        (live.fixed_dt, live.frame, live.reset) = (Some(1.0 / 60.0), 16, true);
        live.render(1, |_, _| {});
        let m = &live.targets.kernel.motion;
        let moved = read(&live, &m.buffer, m.offset, m.size);
        let corners = |v: &[f32]| -> Vec<Vec3> { v.chunks_exact(3).map(Vec3::from_slice).collect() };
        let far = (0..4).map(|g| {
            let world = live.sc.instances[deforming(&live)[g].2 as usize].world;
            corners(&cpu(&live, g, &bend(0.25))).iter().zip(corners(&cpu(&live, g, &bend(0.9)))).map(|(x, y)| world.transform_vector3(*x - y).length()).fold(0.0f32, f32::max)
        }).fold(0.0f32, f32::max);
        let vectors: Vec<f32> = moved.chunks_exact(4).filter(|p| p[3] > 0.5).map(|p| Vec3::new(p[0], p[1], p[2]).length()).collect();
        let longest = vectors.iter().copied().fold(0.0f32, f32::max);
        assert!(vectors.iter().filter(|&&l| l > 1e-3).count() > 20 && longest <= far * 1.001 + 1e-4 && longest > far * 0.2, "{} pixels moved; the longest motion vector is {longest}; the furthest a corner went, {far}", vectors.iter().filter(|&&l| l > 1e-3).count());
    }
    pictured("posed after the buffers grew", &mut live, &w);
    // A pose that mirrors other primitives than the mesh was made for (the clip `flip` turns the badge's node the
    // other way round): its triangles are in another order, a build's to make.
    for id in [30, 31] {
        w.set_animation(id, Some(pose("flip", 0.9))).unwrap();
    }
    assert!(live.commit(&mut w).unwrap(), "a pose that mirrors other primitives: a rebuild");
    pictured("a pose that mirrors other primitives", &mut live, &w);
}

/// Models the game poses node by node (tests/render/data/arm.glb's joint `tip`, no clip): each is a pose of its own, even
/// in the same pose as another, so posing them apart is in place; the picture is a build's.
#[test]
fn models_posed_node_by_node_are_posed_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let turn = |a: f32| {
        let q = glam::Quat::from_rotation_z(a);
        Some(crate::desc::Animation { clip: String::new(), time: 0.0, r#loop: true, nodes: [("tip".to_string(), q.to_array().to_vec())].into(), ..Default::default() })
    };
    let mut w = world();
    for (id, x) in [(30, -0.7), (31, 0.7)] {
        w.set_object(id, format!("arm{id}"), None, Kind::Model { uri: "tests/render/data/arm.glb".into(), nodes: None, animation: turn(0.0), functions: vec![] }, true, false).unwrap();
        w.set_transform(id, Vec3::new(x, -1.0, 0.8), glam::Quat::IDENTITY, Vec3::splat(2.0)).unwrap();
    }
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    assert_eq!(live.sc.tables.retained.skinned.len(), 2, "each a mesh of its own, though in the same pose");
    let before = picture(&mut live, 64);
    for (id, a) in [(30, 0.9), (31, -1.2)] {
        w.set_animation(id, turn(a)).unwrap();
    }
    assert!(!live.commit(&mut w).unwrap(), "posed apart in place ({:?})", live.fallback);
    let mut fresh = open(&w).unwrap();
    forget(&mut live);
    let (a, b) = (picture(&mut live, 64), picture(&mut fresh, 64));
    assert!(apart(&a, &b) < 0.5, "the picture is {:.2} steps from a build's", apart(&a, &b));
    assert!(apart(&before, &a) > 0.5, "the new poses are in the picture ({:.2} steps)", apart(&before, &a));
}

/// A scene whose only volume is hidden has its media passes made when it is loaded: the frame that shows the volume
/// compiles nothing (an idle fireball's first fire).
#[test]
fn a_hidden_volumes_passes_are_made_at_load() {
    let presets = crate::default_presets_dir();
    let mut w = world();
    w.set_volume_fn("f", "o.extinction = 1.0;".into(), String::new());
    w.set_object(40, "fog".into(), None, Kind::Volume { function: "f".into(), params: vec![], shape: 0, majorant: 1.0, g: 0.0, homogeneous: true, animated: false, grid: None }, true, false).unwrap();
    w.set_visible(40, false).unwrap();
    let mut live = match gpu::Gpu::new().and_then(|g| LiveCore::new(g, &w, Path::new("."), &presets, 96, 54)) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    assert!(live.sc.up.kernel.features & gpu::F_MEDIA != 0, "a hidden volume is the scene's medium");
    let made = |c: &LiveCore| {
        let mut v: Vec<&'static str> = c.g.kernel_passes_made().into_iter().filter(|e| e.starts_with("media")).collect();
        v.sort_unstable();
        v
    };
    assert_eq!(made(&live), ["media_composite", "media_train"], "made when the scene was loaded");
    picture(&mut live, 2);
    w.set_visible(40, true).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "shown in place ({:?})", live.fallback);
    picture(&mut live, 2);
    assert_eq!(made(&live), ["media_composite", "media_train"], "the frame that shows it makes none");
}

/// Models that are hidden when the scene is built (a pool: the enemies of a wave yet to come) are each shown in
/// place the first time: a posed skinned one, in the pose it was given while hidden, a posed rigid one, and a still
/// one where the traversal is the hardware's. The build has them as instances no ray sees; it left them out before,
/// and the first showing of each was a rebuild. The picture is a build's each time.
#[test]
fn models_hidden_at_the_build_are_shown_in_place() {
    let presets = crate::default_presets_dir();
    let open = |w: &World| gpu::Gpu::new().and_then(|g| LiveCore::new(g, w, Path::new(".."), &presets, 96, 54));
    let clip = |name: &str, time| Some(crate::desc::Animation { clip: name.into(), time, r#loop: true, nodes: Default::default(), ..Default::default() });
    let model = |file: &str, animation| Kind::Model { uri: format!("tests/render/data/{file}"), nodes: None, animation, functions: vec![] };
    let mut w = world();
    w.set_object(30, "skinned".into(), None, model("arm.glb", clip("bend", 0.0)), true, true).unwrap();
    w.set_transform(30, Vec3::new(0.7, -1.0, 0.8), glam::Quat::IDENTITY, Vec3::splat(2.0)).unwrap();
    w.set_object(31, "rigid".into(), None, model("panel-slider.glb", clip("slide", 0.25)), true, true).unwrap();
    w.set_transform(31, Vec3::new(-1.3, 0.6, 0.5), glam::Quat::IDENTITY, Vec3::splat(0.08)).unwrap();
    w.set_object(32, "still".into(), None, model("panel.glb", None), true, true).unwrap();
    w.set_transform(32, Vec3::new(0.5, 0.4, 0.7), glam::Quat::from_rotation_y(0.4), Vec3::splat(0.2)).unwrap();
    for id in [30, 31, 32] {
        w.set_visible(id, false).unwrap();
    }
    let mut live = match open(&w) {
        Ok(c) => c,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    w.take_changes();
    let against_a_build = |what: &str, live: &mut LiveCore, w: &World| {
        let mut fresh = open(w).unwrap();
        forget(live);
        let (a, b) = (picture(live, 64), picture(&mut fresh, 64));
        assert!(apart(&a, &b) < 0.5, "{what}: the picture is {:.2} steps from a build's", apart(&a, &b));
        a
    };
    let skinned = live.sc.tables.retained.skinned.iter().find(|s| s.object == 30).expect("the hidden skinned model is built").instance;
    let parts = live.sc.tables.retained.rigid(31).expect("the hidden rigid model is built").records();
    assert!(!seen_by_rays(&live, skinned) && parts.iter().all(|&i| !seen_by_rays(&live, i)), "no ray sees what is hidden");
    let mut before = picture(&mut live, 64);
    // (Posed while hidden: nothing is skinned until it is shown.)
    w.set_animation(30, clip("bend", 0.8)).unwrap();
    assert!(!live.commit(&mut w).unwrap(), "posed while hidden: in place ({:?})", live.fallback);
    for (id, what) in [(30, "the skinned one"), (31, "the rigid one"), (32, "the still one")] {
        w.set_visible(id, true).unwrap();
        let rebuilt = live.commit(&mut w).unwrap();
        // (Software traversal has no instance of a still model to show: a rebuild there, as before.)
        assert!(!rebuilt || (id == 32 && !live.g.hwrt), "{what} shown for the first time: in place ({:?})", live.fallback);
        let now = against_a_build(what, &mut live, &w);
        assert!(apart(&before, &now) > 0.5, "{what} is in the picture ({:.2} steps)", apart(&before, &now));
        before = now;
    }
    let sk = live.sc.tables.retained.skinned.iter().find(|s| s.object == 30).unwrap();
    assert_eq!(sk.animation.time, 0.8, "its mesh has the pose it was given while hidden");
    assert!(seen_by_rays(&live, sk.instance), "the rays see it");
}
