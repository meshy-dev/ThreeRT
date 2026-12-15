//! Unit and GPU validation tests for shader variants, bind-group layouts, texel density, and runtime options.

use super::compiler::{guard_limit, kernel_checks_of, RECORDS};
use super::effects::{LeafJob, SkinJob, SKIN_BLOCK, SKIN_ROW};
use super::*;

/// A package built before the kernel was WESL carries the scene library's old hash (`a * b ^ c * d`): as it is,
/// WESL refuses it (Daylight Home on ThreeRT 0.4.2: the engine panicked); through `legacy_wgsl` it compiles.
#[test]
fn a_package_with_the_old_scene_library_still_compiles() {
    let old = "fn std_pcg(v: u32) -> u32 {\n    let s = v * 747796405u + 2891336453u;\n    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;\n    return (w >> 22u) ^ w;\n}\nfn std_hashi(x: i32, y: i32, z: i32) -> f32 {\n    return f32(std_pcg(bitcast<u32>(x) * 73856093u ^ bitcast<u32>(y) * 19349663u ^ bitcast<u32>(z) * 83492791u) >> 8u) * (1.0 / 16777216.0);\n}\nfn std_hash3(x: f32, y: f32, z: f32) -> f32 {\n    let v = bitcast<u32>(x) * 73856093u ^ bitcast<u32>(y) * 19349663u ^ bitcast<u32>(z) * 83492791u;\n    return f32(std_pcg(v) >> 8u) * (1.0 / 16777216.0);\n}\n";
    let slot = "fn material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\nfn material_function_clocked(f: i32) -> bool { return false; }\nfn translucent_material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\nfn alpha_material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\nfn emissive_material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\n";
    let template = kernel_template();
    let with = |functions: &str| {
        let (head, rest) = template.split_once("// @material-functions-begin").unwrap();
        let (_, tail) = rest.split_once("// @material-functions-end").unwrap();
        format!("{head}{functions}{slot}{tail}")
    };
    let v = KernelVariant::new(false, KernelSwitches::default(), 0);
    assert!(try_kernel_wgsl(&with(old), &v).is_err(), "WESL takes the old hash as written: the shim is no longer needed");
    let fixed = legacy_wgsl(old.to_string());
    assert!(!fixed.contains("73856093u ^ "), "{fixed}");
    let wgsl = try_kernel_wgsl(&with(&fixed), &v).expect("the old library, parenthesised, compiles");
    naga_valid(&wgsl);
    // What is not the old library is left alone.
    assert_eq!(legacy_wgsl("fn f() -> u32 { return 1u ^ 2u; }".into()), "fn f() -> u32 { return 1u ^ 2u; }");
}

/// The dispatch marks what a function emits as moving with time for the functions that read the clock, in their
/// code or in their helpers, and for no other: a function that emits the same every frame is called as it is, and
/// so is one whose only mention of the clock is a comment or a longer name.
#[test]
fn the_dispatch_marks_the_emission_of_the_functions_that_read_the_clock() {
    let function = |name: &str, body: &str| format!("fn mf_{name}(i: MatIn, m: Material, base: MatOut) -> MatOut {{\n    var o = base;\n    {body}\n    return o;\n}}\n");
    let shaders: Vec<(String, String, String)> = [
        ("steady", "o.emissive = vec3<f32>(2.0);", ""),
        ("beats", "o.emissive = vec3<f32>(2.0) * sin(i.time);", ""),
        ("helped", "o.emissive = vec3<f32>(2.0) * beat(i);", "fn beat(i: MatIn) -> f32 { return sin(i.time); }\n"),
        ("noted", "o.emissive = vec3<f32>(2.0); // i.time", ""),
        ("timer", "o.emissive = vec3<f32>(m.mp[0].x); let timer = 1.0;", ""),
    ]
    .iter()
    .map(|(name, body, helpers)| (name.to_string(), function(name, body), helpers.to_string()))
    .collect();
    let text = Kernel::material_functions(&shaders, &Default::default(), &Default::default());
    let dispatch = text.split_once("fn material_function(").unwrap().1.split_once("fn translucent_material_function(").unwrap().0;
    let plain = |k: usize, name: &str| dispatch.contains(&format!("case {k} {{ return mf_{name}(i, m, base); }}"));
    let marked = |k: usize, name: &str| dispatch.contains(&format!("case {k} {{ var r = mf_{name}(i, m, base); r.animated = r.animated || any(r.emissive > vec3<f32>(0.0)); return r; }}"));
    assert!(plain(0, "steady") && plain(3, "noted") && plain(4, "timer"), "{dispatch}");
    assert!(marked(1, "beats") && marked(2, "helped"), "{dispatch}");
}

/// The dispatch of the sites that read one field of a function's result has the functions that write the field; the
/// emitter sampling's those of them that a material that emits has (`emitting`), which are the ones a triangle of
/// the light list can meet.
#[test]
fn the_emitter_samplings_dispatch_has_the_functions_of_the_materials_that_emit() {
    let function = |name: &str, body: &str| format!("fn mf_{name}(i: MatIn, m: Material, base: MatOut) -> MatOut {{\n    var o = base;\n    {body}\n    return o;\n}}\n");
    let shaders: Vec<(String, String, String)> = [("glows", "o.emissive = vec3<f32>(2.0);"), ("shown", "o.emissive = base.emissive * 0.5;"), ("cut", "o.opacity = 0.0;"), ("rough", "o.roughness = 1.0;")]
        .iter()
        .map(|(name, body)| (name.to_string(), function(name, body), String::new()))
        .collect();
    let cases = |emitting: &[i32], dispatch: &str| -> Vec<usize> {
        let text = Kernel::material_functions(&shaders, &Default::default(), &emitting.iter().copied().collect());
        let body = text.split_once(&format!("fn {dispatch}(")).unwrap().1.split_once("default").unwrap().0.to_string();
        (0..shaders.len()).filter(|k| body.contains(&format!("case {k} {{ return mf_{}(i, m, base); }}", shaders[*k].0))).collect()
    };
    assert_eq!(cases(&[], "emissive_material_function"), [0usize; 0], "no material emits");
    assert_eq!(cases(&[0], "emissive_material_function"), [0], "the function of one that does; one that writes its emission on a material that does not emit is not sampled");
    assert_eq!(cases(&[0, 1, 2, 3], "emissive_material_function"), [0, 1], "of the materials that emit, the functions that write the emission");
    assert_eq!(cases(&[], "alpha_material_function"), [2], "the alpha tests' has the functions that write the opacity, whatever emits");
    assert_eq!(cases(&[], "material_function"), [0, 1, 2, 3], "and the surfaces' has them all");
}

/// Whether `text` has `code`, however either is spaced (a kernel's text is WESL's writing of it).
fn has_code(text: &str, code: &str) -> bool {
    let tokens = |s: &str| crate::fn_text::tokens(s).map(|t| format!("{t:?}")).collect::<Vec<_>>();
    let (text, code) = (tokens(text), tokens(code));
    text.windows(code.len()).any(|w| w == code)
}

/// A scene's function that does not compile is left out of the kernel alone: the kernel has the others' code and
/// their cases, under their own numbers, and the reason names the function at fault. Whichever compiler says so
/// (WESL, which reads the text first; the device's, parsing it, validating it, giving a pipeline's constants), and
/// wherever the fault is found (in the function, in its helpers, in the dispatch that calls it).
#[test]
fn a_function_that_does_not_compile_is_left_out_alone() {
    let source = kernel_template();
    let v = KernelVariant::new(false, KernelSwitches::default(), 0);
    let device = DeviceCompiler { features: wgpu::Features::empty(), downlevel: wgpu::DownlevelFlags::all() };
    let mf = |name: &str, body: &str, helpers: &str| -> Function { (name.to_string(), format!("fn mf_{name}(i: MatIn, m: Material, base: MatOut) -> MatOut {{\n    var o = base;\n    {body}\n    return o;\n}}\n"), helpers.to_string()) };
    let check = |material: &[Function]| {
        let k = Kernel::of(0, KernelFunctions { material: material.into(), ..Default::default() }, 0);
        let (wgsl, left) = checked_wgsl(&source, &k, &v, Some(&device));
        naga_valid(&wgsl);
        (wgsl, left, k)
    };
    let (red, blue) = (mf("red", "o.base = vec3<f32>(1.0, 0.0, 0.0);", ""), mf("blue", "o.base = vec3<f32>(0.0, 0.0, 1.0);", ""));
    let has = |wgsl: &str, k: usize, name: &str| has_code(wgsl, &format!("fn mf_{name}(")) && has_code(wgsl, &format!("case {k} {{ return mf_{name}(i, m, base); }}"));
    let gone = |wgsl: &str, name: &str| !wgsl.contains(&format!("mf_{name}"));

    // Nothing at fault: every function, and the text the kernel had before there was a check.
    let (wgsl, left, k) = check(&[red.clone(), blue.clone()]);
    assert!(left.is_empty() && has(&wgsl, 0, "red") && has(&wgsl, 1, "blue"), "{left:?}");
    let spliced = |functions: &str| {
        let (head, rest) = source.split_once("// @material-functions-begin").unwrap();
        format!("{head}{functions}{}", rest.split_once("// @material-functions-end").unwrap().1)
    };
    assert_eq!(wgsl, kernel_wgsl(&spliced(&k.functions), &v), "the kernel's text is the one spliced with its functions");

    // One at fault between two that compile: that one alone, and the others keep their numbers.
    let alone = |what: &str, bad: Function, says: &str| {
        let (wgsl, left, _) = check(&[red.clone(), bad, blue.clone()]);
        assert!(left.len() == 1 && left[0].0 == Some(FunctionId::Material(1)), "{what}: {left:?}");
        assert!(left[0].1.contains(says), "{what}: the compiler's reason: {}", left[0].1);
        assert!(has(&wgsl, 0, "red") && has(&wgsl, 2, "blue") && gone(&wgsl, "bad"), "{what}: the others are in the kernel, it is not");
    };
    alone("a text WESL does not read", mf("bad", "o.base = vec3<f32>(0.1, 0.8, 0.2;", ""), "unexpected token");
    alone("a name nothing declares", mf("bad", "o.base = vec3<f32>(nothing_of_this_name);", ""), "nothing_of_this_name");
    alone("a value of another type than what takes it", mf("bad", "o.base = vec2<f32>(0.1, 0.8);", ""), "mf_bad");
    alone("a fault in its helpers", mf("bad", "o.base = vec3<f32>(shade());", "fn shade() -> f32 { return vec2<f32>(1.0); }\n"), "return vec2<f32>(1.0)");
    alone("parameters that are not the dispatch's", ("bad".into(), "fn mf_bad(i: MatIn, m: Material) -> MatOut { var o: MatOut; return o; }\n".into(), String::new()), "mf_bad");
    alone("a result that is not the dispatch's", ("bad".into(), "fn mf_bad(i: MatIn, m: Material, base: MatOut) -> f32 { return 1.0; }\n".into(), String::new()), "mf_bad");
    alone("code that does not declare the function", ("bad".into(), "fn mf_other(i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\n".into(), String::new()), "does not declare `fn mf_bad`");
    // (naga 31 does not take this function once a pipeline's constants are given, though it is WGSL: the two-component
    // value's members are evaluated twice. The fault is the compiler's; what it must not be is the process's end.
    // When naga takes it, this case goes.)
    alone("a function the device's compiler loses with a pipeline's constants", mf("bad", "let q = vec2<f32>(1.0, 1.0); let b = max(q.x, q.y); o.base = vec3<f32>(b, 0.2, 0.2);", ""), "with a pipeline's constants");

    // Helpers several functions have: a fault in them is each one's that has them; the helpers of a function left
    // out for its own code stay where another has them, and go where none has.
    let shared = "fn tone(x: f32) -> f32 { return x * 0.5; }\n";
    let broken = "fn tone(x: f32) -> f32 { return vec3<f32>(x); }\n";
    let (wgsl, left, _) = check(&[mf("red", "o.base = vec3<f32>(tone(1.0));", broken), blue.clone(), mf("green", "o.base = vec3<f32>(0.0, tone(1.0), 0.0);", broken)]);
    let whose: Vec<_> = left.iter().map(|(id, _)| *id).collect();
    assert_eq!(whose, [Some(FunctionId::Material(0)), Some(FunctionId::Material(2))], "helpers at fault: both functions that have them");
    assert!(has(&wgsl, 1, "blue") && gone(&wgsl, "red") && gone(&wgsl, "green") && !has_code(&wgsl, "fn tone("));
    let (wgsl, left, _) = check(&[mf("red", "o.base = vec3<f32>(tone(1.0));", shared), mf("bad", "o.base = vec2<f32>(tone(1.0));", shared)]);
    assert!(left.len() == 1 && left[0].0 == Some(FunctionId::Material(1)) && has(&wgsl, 0, "red") && has_code(&wgsl, "fn tone("), "helpers another function has stay: {left:?}");
    let (wgsl, left, _) = check(&[red.clone(), mf("bad", "o.base = vec2<f32>(tone(1.0));", shared)]);
    assert!(left.len() == 1 && has(&wgsl, 0, "red") && !has_code(&wgsl, "fn tone("), "helpers of the one left out alone go with it: {left:?}");

    // Two at fault: each is told, each with its own reason; the third is drawn.
    let (wgsl, left, _) = check(&[mf("first", "o.base = vec2<f32>(1.0);", ""), blue.clone(), mf("second", "o.base = vec3<f32>(1.0;", "")]);
    let mut whose: Vec<_> = left.iter().map(|(id, _)| *id).collect();
    whose.sort();
    assert_eq!(whose, [Some(FunctionId::Material(0)), Some(FunctionId::Material(2))]);
    assert!(has(&wgsl, 1, "blue") && gone(&wgsl, "first") && gone(&wgsl, "second"));

    // A fault that is no function's by its place or its name (helpers that close a brace nobody opened): the kernel
    // as written, and the reason with no function.
    let (wgsl, left, _) = check(&[red.clone(), mf("stray", "o.base = vec3<f32>(1.0);", "}\n")]);
    assert!(left.len() == 1 && left[0].0.is_none(), "{left:?}");
    assert_eq!(wgsl, kernel_wgsl(&source, &v), "the kernel without the scene's functions");
}

/// A volume function and a geometry function that do not compile are left out as a material's is: each alone, the
/// others of their kind and the material functions in the kernel.
#[test]
fn a_volume_or_a_geometry_function_that_does_not_compile_is_left_out_alone() {
    let source = kernel_template();
    let v = KernelVariant::new(false, KernelSwitches::default(), 0);
    let device = DeviceCompiler { features: wgpu::Features::empty(), downlevel: wgpu::DownlevelFlags::all() };
    let f = |name: &str, code: String| -> Function { (name.to_string(), code, String::new()) };
    let vf = |name: &str, extinction: &str| f(name, format!("fn vf_{name}(i: VIn, p: array<vec4<f32>, 8>) -> VOut {{ return VOut({extinction}, vec3<f32>(1.0), vec3<f32>(0.0)); }}\n"));
    let gf = |name: &str, t: &str| f(name, format!("fn gf_{name}(i: GIn) -> GOut {{ return GOut({t}, vec3<f32>(0.0, 1.0, 0.0), 0u, vec2<f32>(0.0)); }}\n"));
    let sources = KernelFunctions {
        material: vec![f("red", "fn mf_red(i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\n".into())].into(),
        volume: vec![vf("mist", "0.5"), vf("bad", "vec2<f32>(0.5)")].into(),
        geometry: vec![gf("bad", "true"), gf("ball", "1.0")].into(),
        ..Default::default()
    };
    let k = Kernel::of(0, sources, 0);
    let (wgsl, left) = checked_wgsl(&source, &k, &v, Some(&device));
    naga_valid(&wgsl);
    let mut whose: Vec<_> = left.iter().map(|(id, _)| id.unwrap()).collect();
    whose.sort();
    assert_eq!(whose, [FunctionId::Volume(1), FunctionId::Geometry(0)], "{left:?}");
    assert!(left.iter().all(|(id, why)| why.contains(if matches!(id, Some(FunctionId::Volume(_))) { "VOut(vec2<f32>(0.5)" } else { "GOut(true" })), "{left:?}");
    assert!(has_code(&wgsl, "case 0u { return vf_mist(i, p); }") && has_code(&wgsl, "case 1u { return gf_ball(i); }") && has_code(&wgsl, "case 0 { return mf_red(i, m, base); }"), "the others, under their numbers");
    assert!(!wgsl.contains("vf_bad") && !wgsl.contains("gf_bad"));
    assert_eq!((k.sources.name(FunctionId::Volume(1)), k.sources.name(FunctionId::Geometry(1))), ("bad", "ball"));
}

/// The other modules that have a scene's functions in them (the particle passes, the skinning pass, the grids', the
/// post effects' is the live renderer's) leave out the one that does not compile as the kernel does: the others are
/// in the module under their numbers, and the reason names the one at fault.
#[test]
fn the_passes_with_a_scenes_functions_leave_out_the_one_that_does_not_compile() {
    let device = DeviceCompiler { features: wgpu::Features::empty(), downlevel: wgpu::DownlevelFlags::all() };
    let f = |name: &str, code: String| -> Function { (name.to_string(), code, String::new()) };
    let alone = |what: &str, fns: &Functions, text: &dyn Fn(&dyn Fn(usize) -> bool) -> String, constants: &[(&str, f64)], bad: usize, kept: &[&str]| {
        assert!(device.check(&text(&|_| false), constants).is_ok(), "{what}: the module without a function is valid");
        let (wgsl, left) = checked(&fns.parts, text, &|wgsl| device.takes(wgsl, constants));
        let wgsl = wgsl.unwrap_or_else(|| panic!("{what}: the fault is a function's: {left:?}"));
        let its = &fns.parts[bad].calls;
        assert!(left.len() == 1 && left[0].0 == Some(bad) && its.iter().any(|call| left[0].1.contains(call)), "{what}: {left:?}");
        assert!(kept.iter().all(|code| has_code(&wgsl, code)) && !its.iter().any(|call| wgsl.contains(call)), "{what}: the others are in the module under their numbers, it is not");
        assert!(device.check(&wgsl, constants).is_ok(), "{what}: what is made is valid");
    };

    let pf = |name: &str, centre: &str| f(name, format!("fn pf_{name}(i: PIn, p: array<vec4<f32>, 8>) -> POut {{ return POut({centre}, vec3<f32>(0.1, 0.0, 0.0), vec3<f32>(0.0, 0.1, 0.0), true, vec4<f32>(0.0)); }}\n"));
    let fns = [pf("bad", "vec2<f32>(0.0)"), pf("card", "i.pivot")];
    alone("particle functions", &Functions::of("particle function", "", "pf_", &fns), &|kept| effects::particle_source(&fns, kept), &[("OBJECT_STRIDE", 3.0)], 0, &["case 1u { return pf_card(i, p); }"]);

    let program = |name: &str, life: &str| -> (String, String, String, String) {
        (name.to_string(), format!("fn pe_{name}(i: EIn, p: array<vec4<f32>, 8>) -> PState {{ return PState(i.pivot, vec3<f32>(0.0), 0.0, 1.0, vec4<f32>(1.0), 0.1); }}\n"), format!("fn pu_{name}(s: PState, i: UIn, p: array<vec4<f32>, 8>) -> PState {{ var n = s; n.life = {life}; return n; }}\n"), String::new())
    };
    let programs = [program("puff", "1.0"), program("bad", "vec3<f32>(1.0)")];
    // (A program is its two functions: a fault in the one that updates takes the one that emits out with it.)
    alone("particle programs", &effects::gpu_particle_functions(&programs), &|kept| effects::gpu_particle_source(&programs, kept), &[("OBJECT_STRIDE", 3.0)], 1, &["case 0u { return pe_puff(i, p); }", "case 0u { return pu_puff(s, i, p); }"]);
    assert!(!effects::gpu_particle_source(&programs, &|k| k == 0).contains("pe_bad"));

    let gp = |name: &str, body: &str| f(name, format!("fn gp_{name}(s: Cell, i: CIn, p: array<vec4<f32>, 8>) -> Cell {{ var c = s; {body} return c; }}\n"));
    let grid = [gp("fill", "c.a.x = 1.0;"), gp("bad", "c.a = 1.0;")];
    alone("grid programs", &Functions::of("grid program", "", "gp_", &grid), &|kept| effects::grid_sim_source(&grid, kept), &[], 1, &["case 0u { return gp_fill(s, i, p); }"]);

    let vf = |name: &str, p: &str| f(name, format!("fn vf_{name}(i: VertIn, mp: array<vec4<f32>, 8>) -> vec3<f32> {{ return {p}; }}\n"));
    let vertex = [vf("bad", "i.uv"), vf("wave", "i.p + vec3<f32>(0.0, sin(i.time), 0.0)")];
    // (A job names its function from 1.)
    alone("vertex functions", &Functions::of("vertex function", "", "vf_", &vertex), &|kept| effects::skin_wgsl_of(&vertex, kept), &[], 0, &["case 2u: { return vf_wave(i, mp); }"]);
    // Helpers two vertex functions have are in the module once.
    let helped: Vec<Function> = ["a", "b"].iter().map(|name| (name.to_string(), format!("fn vf_{name}(i: VertIn, mp: array<vec4<f32>, 8>) -> vec3<f32> {{ return i.p * lift(); }}\n"), "fn lift() -> f32 { return 2.0; }\n".to_string())).collect();
    assert!(device.check(&effects::skin_wgsl(&helped), &[]).is_ok(), "two vertex functions with the same helpers");
}

/// What a device says against a module or a pipeline is taken where a scope is there for it, and the device goes on:
/// a kernel with a scene's functions that the device's own compiler makes no pipeline of (a driver's compiler, past
/// the check's reach; here a module without the entry point, in the kernel's place) is made without the functions,
/// for that pipeline and for those after it.
#[test]
fn a_pipeline_the_device_refuses_of_a_kernel_with_functions_is_made_without_them() {
    let Ok(g) = Gpu::new() else { return eprintln!("skipped: no GPU") };
    let module = |wgsl: &str| g.device.create_shader_module(wgpu::ShaderModuleDescriptor { label: None, source: wgpu::ShaderSource::Wgsl(wgsl.to_string().into()) });
    let said = taken(&g.device, || module("fn f() -> f32 { return vec2<f32>(1.0); }")).err().expect("a module that is not valid: the device's word, not a panic");
    assert!(said.contains("create_shader_module"), "{said}");
    let said = taken(&g.device, || g.device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor { label: None, layout: None, module: &module("@compute @workgroup_size(1) fn other() {}"), entry_point: Some("main"), compilation_options: Default::default(), cache: None }));
    assert!(said.is_err(), "a pipeline of an entry point the module has not");
    assert!(taken(&g.device, || module("@compute @workgroup_size(1) fn other() {}")).is_ok(), "and what the device takes is what was made");

    let maker = g.maker();
    let red: Function = ("red".into(), "fn mf_red(i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\n".into(), String::new());
    let k = Kernel::of(0, KernelFunctions { material: vec![red].into(), ..Default::default() }, g.approx);
    let wrong = module("@compute @workgroup_size(1) fn other() {}");
    maker.modules.lock().unwrap().insert((k.hash, 0), wrong.clone());
    let p = maker.make(&k, true, "main", "pathtrace-live", Some(&maker.layout), None);
    assert!(maker.modules.lock().unwrap().get(&(k.hash, 0)) == Some(&maker.module), "the scene's kernel is the one as written from here on");
    // (A pipeline the device did not make answers nothing: asking it is an error nobody takes.)
    let _ = p.get_bind_group_layout(0);
    let again = maker.make(&k, false, "main", "pathtrace", Some(&maker.layout), None);
    let _ = again.get_bind_group_layout(0);
}

/// The kernel features are one bit each, no two the same (`override FEAT` gets them all, the source-patching ones
/// too), and pathtrace.wgsl's constants for the ones it switches on are the same bits.
#[test]
fn feature_bits_are_distinct() {
    let all = [
        ("F_MASKED", F_MASKED), ("F_FOG", F_FOG), ("F_VOLUME", F_VOLUME), ("F_TEX", F_TEX), ("F_FUNC", F_FUNC),
        ("F_GLASS", F_GLASS), ("F_COAT", F_COAT), ("F_INST", F_INST), ("F_MEDIA", F_MEDIA), ("F_PEMIT", F_PEMIT),
        ("F_HMEDIA", F_HMEDIA), ("F_PROC", F_PROC), ("F_TINT", F_TINT), ("F_OBJECT", F_OBJECT), ("F_UNLIT", F_UNLIT), ("F_BACKGROUND", F_BACKGROUND),
        ("F_VCOLOR", F_VCOLOR), ("F_AERIAL", F_AERIAL), ("F_GRID", F_GRID), ("F_LISTS", F_LISTS), ("F_IFUNC", F_IFUNC), ("F_IGLASS", F_IGLASS),
        ("F_DEFORM", F_DEFORM), ("F_PART", F_PART), ("F_MIRROR", F_MIRROR),
    ];
    let mut seen = 0u32;
    for (name, bit) in all {
        assert!(bit.is_power_of_two() && seen & bit == 0, "{name} = {bit:#x} is not a bit of its own");
        seen |= bit;
    }
    let wgsl = include_str!("../../shaders/kernel/bindings.wgsl");
    // The live approximations: one bit each, the shader's the same, `A_LIVE` all of them.
    let approx = [("A_GLASS_SHADOWS", A_GLASS_SHADOWS), ("A_MEDIA_SHADOWS", A_MEDIA_SHADOWS), ("A_CUTOUT_PATHS", A_CUTOUT_PATHS), ("A_CUTOUT_EMITTERS", A_CUTOUT_EMITTERS), ("A_FAR_EMITTERS", A_FAR_EMITTERS), ("A_CUTOUT_DEEP", A_CUTOUT_DEEP), ("A_PATH_REG", A_PATH_REG)];
    assert_eq!(approx.iter().fold(0, |all, a| { assert!(a.1.is_power_of_two() && all & a.1 == 0, "{} = {}", a.0, a.1); all | a.1 }), A_LIVE);
    let declared: Vec<&str> = wgsl.lines().filter(|l| l.starts_with("const A_")).collect();
    assert_eq!(declared.len(), approx.len());
    for (name, bit) in approx {
        assert!(declared.iter().any(|l| l.starts_with(&format!("const {name}: u32 = {bit}u;"))), "{name}: pathtrace.wgsl and gpu.rs differ");
    }
    // (The render tests' names for them: tests/render/lib.ts `APPROX`.)
    let lib = include_str!("../../../tests/render/lib.ts");
    for (name, bit) in [("glassShadows", A_GLASS_SHADOWS), ("mediaShadows", A_MEDIA_SHADOWS), ("cutoutPaths", A_CUTOUT_PATHS), ("cutoutEmitters", A_CUTOUT_EMITTERS), ("farEmitters", A_FAR_EMITTERS), ("cutoutDeep", A_CUTOUT_DEEP), ("pathRegularization", A_PATH_REG)] {
        assert!(lib.contains(&format!("{name}: {bit},")), "{name}: tests/render/lib.ts and gpu.rs differ");
    }
    assert!(lib.contains(&format!("all: {A_LIVE},")));
    assert!(wgsl.contains(&format!("const RIS_EXACT: u32 = {RIS_EXACT}u;")), "RIS_EXACT: pathtrace.wgsl and gpu.rs differ");
    for line in wgsl.lines().filter(|l| l.starts_with("const F_")) {
        let name = &line[6..line.find(':').unwrap()];
        let value: u32 = line[line.find('=').unwrap() + 1..line.find("u;").unwrap()].trim().parse().unwrap();
        let rust = all.iter().find(|(n, _)| *n == name).unwrap_or_else(|| panic!("{name}: not in gpu.rs")).1;
        assert_eq!(value, rust, "{name}: pathtrace.wgsl and gpu.rs differ");
    }
}

/// The level the kernel reads a texture at, less the texture's own size (`mesh_density` and `mesh_lod`, their own
/// text, run on the GPU): half the log of a triangle's UV area times the material's repeat over its area, times a
/// footprint's square, over what else divides; the repeat alone for the triangle where it or its UVs have no
/// area. Triangles of every size and UV scale against the same in 64-bit floats.
#[test]
fn the_kernels_texel_density_is_the_triangles() {
    use wgpu::util::DeviceExt;
    let g = match super::Gpu::new() {
        Ok(g) => g,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    let part = |src: &'static str, from: &str, to: &str| {
        let at = src.find(from).unwrap_or_else(|| panic!("the kernel has `{from}`"));
        &src[at..at + src[at..].find(to).expect("its end") + to.len()]
    };
    let attr = part(include_str!("../../shaders/records.wgsl"), "struct TriAttr {", "};");
    let kernel = include_str!("../../shaders/kernel/geometry_surface.wgsl");
    let density = part(kernel, "fn mesh_density(e1: vec3<f32>, e2: vec3<f32>, a: TriAttr, m: Material) -> vec2<f32> {", "\n}\n");
    let level = part(kernel, "fn mesh_lod(density: vec2<f32>, footprint2: f32, over: f32) -> f32 {", "}\n");
    // (A row: the two edges, with the footprint's square and the divisor in their fourth words; the attributes; the
    // material's `uv`.)
    let src = format!(
        "{attr}\nstruct Material {{ uv: vec4<f32> }};\nstruct In {{ e1: vec4<f32>, e2: vec4<f32>, a: TriAttr, m: vec4<f32> }};\n\
         @group(0) @binding(0) var<storage, read> input: array<In>;\n@group(0) @binding(1) var<storage, read_write> out: array<f32>;\n{density}\n{level}\n\
         @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {{\n    if (id.x >= arrayLength(&input)) {{ return; }}\n    let i = input[id.x];\n    out[id.x] = mesh_lod(mesh_density(i.e1.xyz, i.e2.xyz, i.a, Material(i.m)), i.e1.w, i.e2.w);\n}}\n"
    );
    // A deterministic stream in [0, 1).
    let mut seed = 0x9e3779b97f4a7c15u64;
    let mut f = move || {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        ((seed >> 40) as f32) / (1u64 << 24) as f32
    };
    let (mut rows, mut want): (Vec<[f32; 32]>, Vec<f64>) = (vec![], vec![]);
    for k in 0..512 {
        // Sizes from a millimetre to a hundred metres, UVs from a hundredth of the texture to a hundred repeats,
        // footprints from a tenth of a millimetre to ten metres, a divisor from a thousandth to one.
        let (size, uvs) = (10f32.powf(f() * 5.0 - 3.0), 10f32.powf(f() * 4.0 - 2.0));
        let (fp2, over) = (10f32.powf(f() * 10.0 - 8.0), 10f32.powf(-f() * 3.0));
        let mut v = |s: f32| [(f() - 0.5) * s, (f() - 0.5) * s, (f() - 0.5) * s];
        let (mut e1, mut e2) = (v(size), v(size));
        let (uv0, mut uv1, mut uv2) = ([f() * uvs, f() * uvs], [f() * uvs, f() * uvs], [f() * uvs, f() * uvs]);
        let rep = if k % 4 == 0 { [10f32.powf(f() * 2.0 - 1.0), -10f32.powf(f() * 2.0 - 1.0)] } else { [1.0, 1.0] };
        match k % 16 {
            // A triangle without area (its edges along one line, or none), UVs without area.
            5 => e2 = e1.map(|x| x * 2.0),
            6 => (e1, e2) = ([0.0; 3], [0.0; 3]),
            7 => (uv1, uv2) = (uv0, uv0),
            8 => uv2 = [uv0[0] + (uv1[0] - uv0[0]) * 3.0, uv0[1] + (uv1[1] - uv0[1]) * 3.0],
            _ => {}
        }
        let mut row = [0f32; 32];
        row[..3].copy_from_slice(&e1);
        row[4..7].copy_from_slice(&e2);
        (row[3], row[7]) = (fp2, over);
        // (The attributes' UV words: n0.w, n1.w = uv0; n2.w, uv.x = uv1; uv.y, uv.z = uv2.)
        (row[8 + 3], row[8 + 7], row[8 + 11], row[8 + 12], row[8 + 13], row[8 + 14]) = (uv0[0], uv0[1], uv1[0], uv1[1], uv2[0], uv2[1]);
        // (The attributes: five vec4s; then the material's.)
        (row[28], row[29]) = (rep[0], rep[1]);
        rows.push(row);
        let d = |a: [f32; 3]| a.map(|x| x as f64);
        let (a, b) = (d(e1), d(e2));
        let cross = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        let area = 0.5 * (cross[0] * cross[0] + cross[1] * cross[1] + cross[2] * cross[2]).sqrt();
        let (d1, d2) = ([(uv1[0] - uv0[0]) as f64, (uv1[1] - uv0[1]) as f64], [(uv2[0] - uv0[0]) as f64, (uv2[1] - uv0[1]) as f64]);
        let uv_area = 0.5 * (d1[0] * d2[1] - d2[0] * d1[1]).abs();
        let ratio = if area > 1e-12 && uv_area > 1e-14 { uv_area / area } else { 1.0 };
        want.push(0.5 * (ratio * ((rep[0] * rep[1]).abs() as f64).max(1e-12) * fp2 as f64 / over as f64).max(1e-30).log2());
    }
    let d = &g.device;
    let module = d.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("texel density"), source: wgpu::ShaderSource::Wgsl(src.into()) });
    let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor { label: None, layout: None, module: &module, entry_point: Some("main"), compilation_options: Default::default(), cache: None });
    let input = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&rows), usage: wgpu::BufferUsages::STORAGE });
    let bytes = (rows.len() * 4) as u64;
    let out = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: bytes, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC, mapped_at_creation: false });
    let to = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: bytes, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
    let bg = d.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &pipeline.get_bind_group_layout(0), entries: &[wgpu::BindGroupEntry { binding: 0, resource: input.as_entire_binding() }, wgpu::BindGroupEntry { binding: 1, resource: out.as_entire_binding() }] });
    let mut e = d.create_command_encoder(&Default::default());
    {
        let mut pass = e.begin_compute_pass(&Default::default());
        pass.set_pipeline(&pipeline);
        pass.set_bind_group(0, &bg, &[]);
        pass.dispatch_workgroups(rows.len().div_ceil(64) as u32, 1, 1);
    }
    e.copy_buffer_to_buffer(&out, 0, &to, 0, bytes);
    g.queue.submit([e.finish()]);
    to.slice(..).map_async(wgpu::MapMode::Read, |_| {});
    d.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    let got: Vec<f32> = bytemuck::pod_collect_to_vec(&to.slice(..).get_mapped_range().unwrap());
    let (mut flat, mut spread) = (0, (f64::MAX, f64::MIN));
    for (k, (g, w)) in got.iter().zip(&want).enumerate() {
        // (A triangle or UVs at the edge of having an area may fall on either side of it in 32 bits: not those.)
        let edge = matches!(k % 16, 5 | 8);
        assert!(edge || (*g as f64 - w).abs() <= 2e-4 + 2e-5 * w.abs(), "triangle {k}: the kernel's {g}, {w} in 64 bits");
        flat += (k % 16 == 6 || k % 16 == 7) as usize;
        spread = (spread.0.min(*w), spread.1.max(*w));
    }
    assert!(flat > 40 && spread.0 < -8.0 && spread.1 > 8.0, "the triangles span the levels ({spread:?}) and {flat} have no area");
}

fn naga_valid(src: &str) {
    let m = naga::front::wgsl::parse_str(src).unwrap_or_else(|e| panic!("{}", e.emit_to_string(src)));
    naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all()).validate(&m).unwrap_or_else(|e| panic!("{}", e.emit_to_string(src)));
}

/// The kernel's bind group layouts are what its source declares, in every layout and traversal: a variant's
/// bindings are the layout's, each of its kind (a storage buffer's access too), but for the loop guard's count,
/// which a layout as written has room for and a kernel without the guard does not name.
#[test]
fn the_kernels_layouts_are_its_declarations() {
    use naga::{AddressSpace, ImageClass, ImageDimension as Dim, ScalarKind, StorageAccess, TypeInner};
    use wgpu::TextureViewDimension as View;
    type Entry = (u32, u32, wgpu::BindingType);
    let declared = |v: &KernelVariant| -> Vec<Entry> {
        let src = kernel_wgsl(&kernel_template(), v);
        let m = naga::front::wgsl::parse_str(&src).unwrap_or_else(|e| panic!("{}", e.emit_to_string(&src)));
        let mut out: Vec<Entry> = m
            .global_variables
            .iter()
            .filter_map(|(_, g)| {
                let b = g.binding.as_ref()?;
                let name = g.name.as_deref().unwrap_or("");
                let ty = match (g.space, &m.types[g.ty].inner) {
                    (AddressSpace::Uniform, _) => UNIFORM_BUFFER,
                    (AddressSpace::Storage { access }, _) => storage_buffer(!access.contains(StorageAccess::STORE)),
                    (AddressSpace::Handle, TypeInner::Image { dim: Dim::D2, arrayed: false, class: ImageClass::Sampled { kind: ScalarKind::Uint, multi: false } }) => {
                        wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Uint, view_dimension: View::D2, multisampled: false }
                    }
                    (AddressSpace::Handle, TypeInner::Image { dim, arrayed, class: ImageClass::Sampled { kind: ScalarKind::Float, multi: false } }) => float_texture(match (dim, arrayed) {
                        (Dim::D2, true) => View::D2Array,
                        (Dim::D2, false) => View::D2,
                        (Dim::D3, false) => View::D3,
                        other => panic!("{name}: a {other:?} texture"),
                    }),
                    (AddressSpace::Handle, TypeInner::Sampler { comparison: false }) => wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    (AddressSpace::Handle, TypeInner::AccelerationStructure { .. }) => ACCELERATION_STRUCTURE,
                    (space, _) => panic!("{name}: a {space:?} binding the layouts do not know"),
                };
                Some((b.group, b.binding, ty))
            })
            .collect();
        out.sort_by_key(|e| (e.0, e.1));
        out
    };
    let mut checked = 0;
    for (hwrt, merged, whole_tables) in [(true, false, false), (true, false, true), (false, false, false), (false, false, true), (false, true, false)] {
        for native_tier in if hwrt && !merged { vec![false, true] } else { vec![false] } {
            for room in [false, true] {
                let mut layout: Vec<Entry> = kernel_layout_entries(LayoutShape { hwrt, native_tier, merged, whole_tables, guard: room }).iter().enumerate().flat_map(|(g, es)| es.iter().map(move |e| (g as u32, e.binding, e.ty))).collect();
                layout.sort_by_key(|e| (e.0, e.1));
                for guard in [None, Some(1 << 16)] {
                    // (As written, a kernel with the guard needs the room.)
                    if guard.is_some() && !room && !merged {
                        continue;
                    }
                    for features in if hwrt { vec![0] } else { vec![0, F_UNITS] } {
                        let mut want = layout.clone();
                        if guard.is_none() && !merged {
                            want.retain(|e| (e.0, e.1) != (1, crate::merged::GUARD_BINDING));
                        }
                        let v = KernelVariant { native_tier, merged, whole_tables, guard, ..KernelVariant::new(hwrt, KernelSwitches::default(), features) };
                        assert_eq!(declared(&v), want, "{v:?} in a layout {} room for the guard", if room { "with" } else { "without" });
                        checked += 1;
                    }
                }
            }
        }
    }
    assert_eq!(checked, 4 * 3 + 2 * 6 + 8);
}

/// The native default has no loop guard, and the live passes are their file. Every variant the kernel's flags
/// make is valid WGSL (naga, wgpu's front end): each traversal with no switch, each alone and all of them, by no
/// scene feature, each alone and all of them (units are software traversal's), with the tables read whole, and
/// with the loop guard. (The merged layout's: merged.rs.) Prints the default variants'
/// SHA-256 (`--nocapture`).
#[test]
fn every_kernel_variant_is_valid() {
    use sha2::{Digest, Sha256};
    if std::env::var("THREERT_LOOP_GUARD").is_ok() {
        return;
    }
    assert_eq!(loop_guard(), None);
    let sha = |s: &str| Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>();
    assert!(crate::live::live_source().starts_with(RECORDS) && crate::live::live_source().len() > RECORDS.len());
    let template = kernel_template();
    let all = KernelSwitches { strict: true, cutout_lite: 2, last_direct: true, last_sun: false, light_pick: true };
    let switches = [
        KernelSwitches::default(),
        KernelSwitches { strict: true, ..Default::default() },
        KernelSwitches { cutout_lite: 1, ..Default::default() },
        KernelSwitches { cutout_lite: 2, ..Default::default() },
        KernelSwitches { last_direct: true, ..Default::default() },
        KernelSwitches { last_sun: true, ..Default::default() },
        KernelSwitches { light_pick: true, ..Default::default() },
        all,
    ];
    for hwrt in [false, true] {
        println!("source kernel hwrt={hwrt} {}", sha(&kernel_wgsl(&template, &KernelVariant::new(hwrt, KernelSwitches::default(), 0))));
        for &k in &switches {
            for f in [0, F_UNITS] {
                naga_valid(&kernel_wgsl(&template, &KernelVariant::new(hwrt, k, if hwrt { f & !F_UNITS } else { f })));
            }
            let all_features = KernelVariant::new(hwrt, k, if hwrt { F_SOURCE & !F_UNITS } else { F_SOURCE });
            naga_valid(&kernel_wgsl(&template, &KernelVariant { whole_tables: true, ..all_features }));
            naga_valid(&kernel_wgsl(&template, &KernelVariant { guard: Some(1 << 16), ..all_features }));
            if hwrt {
                naga_valid(&kernel_wgsl(&template, &KernelVariant { native_tier: true, ..all_features }));
                naga_valid(&kernel_wgsl(&template, &KernelVariant { native_tier: true, subgroups: true, ..all_features }));
            }
        }
    }
}

/// A kernel with units has the loop guard natively with nothing set, at the browser's limit; THREERT_LOOP_GUARD=0
/// takes it out, a limit set is the limit, a page's limit comes first. A kernel without units has it only where
/// one is set, or in a browser.
#[test]
fn a_kernel_with_units_has_the_loop_guard() {
    assert_eq!(guard_limit(0, None, true, false), Some(65536));
    assert_eq!(guard_limit(0, None, false, false), None);
    assert_eq!(guard_limit(0, Some(0), true, false), None);
    assert_eq!(guard_limit(0, Some(0), true, true), None);
    assert_eq!(guard_limit(0, Some(16), true, false), Some(16));
    assert_eq!(guard_limit(0, Some(16), false, false), Some(16));
    assert_eq!(guard_limit(0, None, false, true), Some(65536));
    assert_eq!(guard_limit(8192, Some(0), false, false), Some(8192));
    if std::env::var("THREERT_LOOP_GUARD").is_ok() {
        return;
    }
    // As compiled: the source with units has every loop bounded and the count's buffer; hardware traversal, which
    // never has units, has room for the count only when a limit is set.
    let v = KernelVariant { guard: loop_guard_of(true), ..KernelVariant::new(false, KernelSwitches::default(), F_UNITS) };
    assert_eq!((v.guard, loop_guard_of(false)), (Some(65536), None), "units told to have no guard: the source as written");
    // What a native session with units compiles with nothing set, to naga (wgpu's front end); the unit walk's loops
    // are bounded too (that every loop is: merged.rs `the_guard_bounds_every_loop`).
    let wgsl = kernel_wgsl(&kernel_template(), &v);
    assert!(wgsl.contains("const LOOP_GUARD_LIMIT = 65536u;") && wgsl.contains("var<storage, read_write> loop_guard_trips: array<atomic<u32>, GUARD_WORDS>;"), "the guard and its count");
    naga_valid(&wgsl);
    let walk = &wgsl[wgsl.find("fn trace_units(").expect("the unit walk")..];
    assert!(walk[..walk[1..].find("\nfn ").unwrap_or(walk.len() - 1)].contains("loop_guard()"));
    assert!(guard_room(false) && !guard_room(true));
}

/// Software traversal's units are in a kernel only when the scene has them (F_UNITS, `units`): without, there is
/// no unit walk; with, `trace` calls `trace_units`, whose stack is the module's (the procedural objects' walk
/// keeps its own). Hardware traversal has neither software walk.
#[test]
fn units_are_software_traversals_only() {
    let t = kernel_template();
    let sw = kernel_wgsl(&t, &KernelVariant::new(false, KernelSwitches::default(), 0));
    let u = kernel_wgsl(&t, &KernelVariant::new(false, KernelSwitches::default(), F_UNITS));
    let hw = kernel_wgsl(&t, &KernelVariant::new(true, KernelSwitches::default(), 0));
    assert!(!sw.contains("trace_units") && !hw.contains("trace_units") && !hw.contains("fn trace_procs("));
    assert_eq!((u.matches("fn trace_units(").count(), u.matches("hit = trace_units(").count()), (1, 1));
    let stacks = |s: &str| (s.matches("var<private> stack: array<u32, 64>").count(), s.matches("var stack: array<u32, 48>").count());
    assert_eq!((stacks(&sw), stacks(&u)), ((0, 1), (1, 1)));
}

/// With nothing set, every platform but Android opens the device as it was before the options existed: no
/// pipeline cache, the kernel's source the files (`every_kernel_variant_is_valid` prints the default variants'
/// hashes). Android's defaults are the tables read whole and the switches its GPUs needed; the environment
/// overrides either way, and the merged layout never has the views.
#[test]
fn the_options_default_to_the_device_as_written() {
    let vars = |set: &'static [(&'static str, &'static str)]| move |name: &str| set.iter().find(|(n, _)| *n == name).map(|(_, v)| v.to_string());
    let desktop = GpuOptions::from_vars(&vars(&[]), false);
    assert_eq!(desktop, GpuOptions::default());
    assert_eq!(desktop.kernel, KernelSwitches { strict: false, cutout_lite: 0, last_direct: false, last_sun: false, light_pick: false });
    assert!(desktop.table_views_on(false, false));
    for hwrt in [false, true] {
        assert!(KernelVariant::new(hwrt, desktop.kernel, 0).flags().iter().all(|&(name, on)| on == (name == "hwrt" && hwrt)));
    }
    let android = GpuOptions::from_vars(&vars(&[]), true);
    assert_eq!(android.kernel, KernelSwitches { strict: true, cutout_lite: 1, last_direct: true, last_sun: false, light_pick: false });
    // `sun`: the directional lights alone at the last vertex, in place of all of them, on either platform.
    let sun = GpuOptions::from_vars(&vars(&[("THREERT_LAST_DIRECT", "sun")]), true);
    assert_eq!((sun.kernel.last_direct, sun.kernel.last_sun), (false, true));
    assert_eq!((android.table_views, android.pipeline_cache.clone()), (None, None));
    // Android reads the tables whole; with the views asked for, the views.
    assert!(!android.table_views_on(false, true));
    let views = GpuOptions::from_vars(&vars(&[("THREERT_TABLE_VIEWS", "1")]), true);
    assert!(views.table_views_on(false, true) && !views.table_views_on(true, true));
    // Set: what is asked, on either platform.
    let off = GpuOptions::from_vars(&vars(&[("THREERT_KERNEL_STRICT", "0"), ("THREERT_CUTOUT_LITE", "0"), ("THREERT_LAST_DIRECT", "0")]), true);
    assert_eq!(off.kernel, KernelSwitches::default());
    let on = GpuOptions::from_vars(&vars(&[("THREERT_CUTOUT_LITE", "2"), ("THREERT_LIGHT_PICK", "1"), ("THREERT_PIPELINE_CACHE", "/data/cache/pipelines")]), false);
    // Elsewhere the views unless asked otherwise.
    assert!(on.table_views_on(false, false) && !on.table_views_on(true, false));
    let whole = GpuOptions::from_vars(&vars(&[("THREERT_TABLE_VIEWS", "0")]), false);
    assert!(!whole.table_views_on(false, false));
    assert_eq!(on.kernel, KernelSwitches { strict: false, cutout_lite: 2, last_direct: false, last_sun: false, light_pick: true });
    assert_eq!(on.pipeline_cache.as_deref(), Some(std::path::Path::new("/data/cache/pipelines")));
    assert_eq!(GpuOptions::from_vars(&vars(&[("THREERT_PIPELINE_CACHE", "")]), true).pipeline_cache, None);
    assert_eq!(GpuOptions::from_vars(&vars(&[("THREERT_TIER", "native")]), false).tier, Some(PipelineTier::Native));
    assert_eq!(GpuOptions::from_vars(&vars(&[("THREERT_TIER", "web")]), false).tier, Some(PipelineTier::WebCompat));
    assert_eq!(GpuOptions::from_vars(&vars(&[("THREERT_TIER", "web-compat")]), false).tier, Some(PipelineTier::WebCompat));
    assert_eq!(GpuOptions::from_vars(&vars(&[("THREERT_TIER", "auto")]), false).tier, None);
    // The light tiles: everywhere but Android unless asked.
    assert_eq!([light_tiles_of(None, false), light_tiles_of(None, true), light_tiles_of(Some("1"), true), light_tiles_of(Some("0"), false)], [true, false, true, false]);
    // (And the environment map's light sampling, which is the scene's preparation's: lib.rs `env_nee_on`.)
    assert_eq!([crate::env_nee_of(None, false), crate::env_nee_of(None, true), crate::env_nee_of(Some("1"), true), crate::env_nee_of(Some("0"), false)], [true, false, true, false]);
}

/// The other shader files are WGSL as the specification writes it: wesl's parser is as strict as a browser's
/// (Chrome's Tint) where naga is not. naga took `a * b ^ c`, which WGSL's grammar forbids (a bitwise operator's
/// operands are unary expressions): the scene library's surface materials and both particle passes would not
/// compile in a browser until 2026-11-14. (The kernel's files: `every_kernel_variant_is_valid`.)
#[test]
fn the_other_shaders_are_wgsl_as_the_specification_writes_it() {
    wesl_wgsl(crate::live::live_source(), &[], &[]);
    for src in [include_str!("../../shaders/particles.wgsl"), include_str!("../../shaders/gpu_particles.wgsl")] {
        wesl_wgsl(&[RECORDS, src].concat(), &[], &[]);
    }
    wesl_wgsl(include_str!("../../shaders/grid_sim.wgsl"), &[], &[]);
    wesl_wgsl(include_str!("../../shaders/post_fx.wgsl"), &[], &[]);
    wesl_wgsl(include_str!("../../shaders/skin.wgsl"), &[], &[]);
    wesl_wgsl(include_str!("../../shaders/leaf_gather.wgsl"), &[], &[]);
}

/// No struct ends inside a word. One whose last member is a `bool` ends a byte into a word, and from there to the
/// struct's end no member covers it (what Metal is given has those bytes as padding). Where a function copies such
/// a struct whole and writes its members, Metal's compiler has failed ("unable to legalize instruction"; its report
/// names a 24-bit integer, and the bytes from such a `bool` to the next word are three): no pipeline, and the host
/// aborts. `MatOut` ended with `animated` until 2026-12-13, and a material function that called
/// `object_local_point` twice was enough on a translucent particle (inplace_tests
/// `a_material_function_that_asks_for_its_objects_space_twice_compiles`). With the `bool` before a member of a whole
/// word, or three more of them after it, or kept in a `u32`, the same kernel compiled.
#[test]
fn no_struct_ends_inside_a_word() {
    let template = kernel_template();
    let mut sources: Vec<(String, String)> = Vec::new();
    // (A variant has the structs its code names: every flag of the kernel's is on in one of these, and off in one.)
    for hwrt in [false, true] {
        for switches in [KernelSwitches::default(), KernelSwitches { strict: true, cutout_lite: 2, last_direct: true, last_sun: false, light_pick: true }, KernelSwitches { cutout_lite: 1, last_sun: true, ..Default::default() }] {
            let all = KernelVariant::new(hwrt, switches, if hwrt { F_SOURCE & !F_UNITS } else { F_SOURCE });
            let mut variants = vec![all, KernelVariant { whole_tables: true, guard: Some(1 << 16), ..all }];
            if hwrt {
                variants.push(KernelVariant { native_tier: true, subgroups: true, ..all });
            }
            for v in variants {
                sources.push(("the kernel".into(), kernel_wgsl(&template, &v)));
            }
        }
    }
    sources.push(("the live passes".into(), crate::live::live_source().into()));
    for (name, src) in [("reconstruction.wgsl", include_str!("../../shaders/reconstruction.wgsl")), ("fsr.wgsl", include_str!("../../shaders/fsr.wgsl"))] {
        sources.push((name.into(), [crate::live::live_source(), src].concat()));
    }
    for (name, src) in [("particles.wgsl", include_str!("../../shaders/particles.wgsl")), ("gpu_particles.wgsl", include_str!("../../shaders/gpu_particles.wgsl"))] {
        sources.push((name.into(), [RECORDS, src].concat()));
    }
    for (name, src) in [
        ("grid_sim.wgsl", include_str!("../../shaders/grid_sim.wgsl")),
        ("post_fx.wgsl", include_str!("../../shaders/post_fx.wgsl")),
        ("skin.wgsl", include_str!("../../shaders/skin.wgsl")),
        ("leaf_gather.wgsl", include_str!("../../shaders/leaf_gather.wgsl")),
        ("emitter_fill.wgsl", include_str!("../../shaders/emitter_fill.wgsl")),
        ("emitter_weights.wgsl", include_str!("../../shaders/emitter_weights.wgsl")),
    ] {
        sources.push((name.into(), src.into()));
    }
    let (mut structs, mut inside) = (0, Vec::<String>::new());
    for (name, src) in &sources {
        let m = naga::front::wgsl::parse_str(src).unwrap_or_else(|e| panic!("{name}: {}", e.emit_to_string(src)));
        for (_, ty) in m.types.iter() {
            let naga::TypeInner::Struct { members, .. } = &ty.inner else { continue };
            let Some(last) = members.last() else { continue };
            structs += 1;
            let end = last.offset + m.types[last.ty].inner.size(m.to_ctx());
            // (`__...`: a type of the language's own, the result of a builtin.)
            let of = ty.name.as_deref().unwrap_or("?");
            if end % 4 != 0 && !of.starts_with("__") {
                let found = format!("{name}: {of} ends with `{}`, {} bytes into a word", last.name.as_deref().unwrap_or("?"), end % 4);
                if !inside.contains(&found) {
                    inside.push(found);
                }
            }
        }
    }
    assert!(structs > 100, "{structs} structs");
    assert!(inside.is_empty(), "{}", inside.join("\n"));
}

/// The kernel is compiled with its loops bounded and nothing else checked, unless asked.
#[test]
fn the_kernels_loops_are_bounded() {
    let of = |v| { let c = kernel_checks_of(v); (c.force_loop_bounding, c.bounds_checks, c.ray_query_initialization_tracking) };
    assert_eq!([of(None), of(Some(0)), of(Some(1)), of(Some(2)), of(Some(12))], [(true, false, false), (false, false, false), (true, true, true), (false, true, false), (true, false, true)]);
}

/// The skinning pass is valid WGSL, and its block size and dispatch row are the ones the CPU lays its work out by.
#[test]
fn the_skinning_pass_is_valid_and_its_sizes_are_the_cpus() {
    let src = include_str!("../../shaders/skin.wgsl");
    let module = naga::front::wgsl::parse_str(src).expect("skin.wgsl parses");
    naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all()).validate(&module).expect("skin.wgsl validates");
    assert!(src.contains(&format!("@compute @workgroup_size({SKIN_BLOCK})")) && src.contains(&format!("const ROW: u32 = {SKIN_ROW}u;")));
    // (A job: its four numbers, the vertex function that moves its corners, and three spare: skin.wgsl `Job`.)
    assert_eq!((std::mem::size_of::<SkinJob>(), std::mem::size_of::<crate::skin::SkinCorner>(), std::mem::size_of::<crate::skin::PaletteRows>()), (32, 64, 48));
    let job = module.types.iter().find(|(_, t)| t.name.as_deref() == Some("Job")).expect("skin.wgsl has Job").1;
    assert_eq!(job.inner.size(module.to_ctx()) as usize, std::mem::size_of::<SkinJob>(), "the shader's job is the CPU's");
    // (The pass that takes the leaves again after it: the same blocks and rows.)
    let src = include_str!("../../shaders/leaf_gather.wgsl");
    let module = naga::front::wgsl::parse_str(src).expect("leaf_gather.wgsl parses");
    naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all()).validate(&module).expect("leaf_gather.wgsl validates");
    assert!(src.contains(&format!("@compute @workgroup_size({SKIN_BLOCK})")) && src.contains(&format!("const ROW: u32 = {SKIN_ROW}u;")));
    assert_eq!(std::mem::size_of::<LeafJob>(), 16);
}

/// Each switch changes what it says, under both traversals (that every combination is valid WGSL:
/// `every_kernel_variant_is_valid`). Strict guards every ray query the hardware kernel makes; software traversal
/// has none and takes only `env_pdf`'s index; the cutout switches are hardware traversal's.
#[test]
fn the_kernel_switches_change_what_they_say() {
    let t = kernel_template();
    let v = |hwrt: bool, k: KernelSwitches| kernel_wgsl(&t, &KernelVariant::new(hwrt, k, 0));
    for hwrt in [false, true] {
        let plain = v(hwrt, KernelSwitches::default());
        let strict = v(hwrt, KernelSwitches { strict: true, ..Default::default() });
        let queries = strict.matches("rayQueryInitialize(").count();
        assert_eq!(queries, if hwrt { 2 } else { 0 });
        assert_eq!(strict.matches("ray_bad(o, d, tmax").count(), queries, "every ray query is guarded");
        assert_eq!(strict.matches("fn ray_bad(").count(), hwrt as usize);
        assert!(!strict.contains("env_cdf_at(y - 1u)") && !strict.contains("env_cdf_at(base + x - 1u)") && plain.contains("env_cdf_at(y - 1u)"));
        let lit = v(hwrt, KernelSwitches { strict: true, cutout_lite: 2, last_direct: true, last_sun: false, light_pick: true });
        assert_eq!(lit.matches("radiance += dz;").count(), 1);
        assert!(!lit.contains("fn sun_light("), "last_direct takes the directional lights already");
        let sun = v(hwrt, KernelSwitches { last_sun: true, ..Default::default() });
        assert_eq!((sun.matches("radiance += dz;").count(), sun.matches("fn sun_light(").count(), sun.matches("sun_light(s, lobes(").count()), (1, 1, 1));
        assert!(!plain.contains("sun_light"));
        assert_eq!(lit.matches("env_on = take_env && has_env && !lights_only && dl_part != DL_SAMPLED;").count(), 1);
        assert_eq!(lit.contains("let steps = 4u;"), hwrt);
        assert_eq!(v(hwrt, KernelSwitches { cutout_lite: 2, ..Default::default() }) == plain, !hwrt);
    }
}

/// The order of a layout's entries and of a bind group's is not the device's to see: wgpu puts both in binding
/// order before its backend gets them (wgpu-core 30: `bgl::EntryMap::from_entries` sorts a layout's, and
/// `create_bind_group` its entries), and takes two layouts of the same entries as one. So the kernel's layout,
/// whose acceleration structure (binding 13) is pushed last, needs no sorting here for a driver that minds the
/// order. Held on this machine's GPU: a bind group made of one order runs with a pipeline laid out in another,
/// without a validation error, and each binding reads its own buffer. (Skipped without a GPU.)
#[test]
fn wgpu_takes_bind_group_entries_in_any_order() {
    let g = match Gpu::new_with(GpuOptions::default()) {
        Ok(g) => g,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    let d = &g.device;
    let entry = |binding: u32, ty: wgpu::BufferBindingType| wgpu::BindGroupLayoutEntry { binding, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty, has_dynamic_offset: false, min_binding_size: None }, count: None };
    let (uni, read, write) = (entry(0, wgpu::BufferBindingType::Uniform), entry(5, wgpu::BufferBindingType::Storage { read_only: true }), entry(9, wgpu::BufferBindingType::Storage { read_only: false }));
    let scope = d.push_error_scope(wgpu::ErrorFilter::Validation);
    let ordered = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: None, entries: &[uni, read, write] });
    let shuffled = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: None, entries: &[write, uni, read] });
    let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: None,
        source: wgpu::ShaderSource::Wgsl("@group(0) @binding(0) var<uniform> a: vec4<u32>;\n@group(0) @binding(5) var<storage, read> b: array<u32>;\n@group(0) @binding(9) var<storage, read_write> c: array<u32>;\n@compute @workgroup_size(1) fn main() { c[0] = a.x; c[1] = b[0]; }\n".into()),
    });
    let layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(&ordered)], immediate_size: 0 });
    let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor { label: None, layout: Some(&layout), module: &module, entry_point: Some("main"), compilation_options: Default::default(), cache: None });
    let buf = |words: [u32; 4], usage| d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&words), usage });
    let (a, b, c) = (buf([11, 0, 0, 0], wgpu::BufferUsages::UNIFORM), buf([22, 0, 0, 0], wgpu::BufferUsages::STORAGE), buf([0; 4], wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC));
    fn e(binding: u32, b: &wgpu::Buffer) -> wgpu::BindGroupEntry<'_> {
        wgpu::BindGroupEntry { binding, resource: b.as_entire_binding() }
    }
    let bg = d.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &shuffled, entries: &[e(9, &c), e(5, &b), e(0, &a)] });
    let out = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: 16, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
    let mut enc = d.create_command_encoder(&Default::default());
    {
        let mut pass = enc.begin_compute_pass(&Default::default());
        pass.set_pipeline(&pipeline);
        pass.set_bind_group(0, &bg, &[]);
        pass.dispatch_workgroups(1, 1, 1);
    }
    enc.copy_buffer_to_buffer(&c, 0, &out, 0, 16);
    g.queue.submit([enc.finish()]);
    assert!(pollster::block_on(scope.pop()).is_none(), "a layout's entries in another order are another layout to wgpu");
    out.slice(..).map_async(wgpu::MapMode::Read, |_| {});
    d.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    let words: Vec<u32> = bytemuck::cast_slice(&out.slice(..).get_mapped_range().unwrap()).to_vec();
    assert_eq!(words[..2], [11, 22]);
}

/// A scene's features other than units are `FEAT` bits, not source: the kernel's text is the same for each, and
/// what they switch is fixed when a pipeline sets `FEAT` (naga's override processing; `OBJECT_STRIDE` from F_TINT and
/// F_OBJECT).
#[test]
fn scene_features_are_feat_bits() {
    let t = kernel_template();
    let v = |f: u32| kernel_wgsl(&t, &KernelVariant::new(false, KernelSwitches::default(), f));
    let base = v(0);
    for f in [F_TINT, F_OBJECT, F_UNLIT, F_BACKGROUND, F_VCOLOR, F_GRID] {
        assert_eq!(v(f), base, "{f:#x}");
    }
    assert_ne!(v(F_UNITS), base);
    let m = naga::front::wgsl::parse_str(&base).unwrap();
    let info = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all()).validate(&m).unwrap();
    for (feat, stride) in [(0, 3.0), (F_TINT, 4.0), (F_OBJECT, 7.0), (F_OBJECT | F_TINT, 7.0)] {
        let c = naga::back::PipelineConstants::from([("LIVE".to_string(), 0.0), ("FEAT".to_string(), feat as f64)]);
        let (m, _) = naga::back::pipeline_constants::process_overrides(&m, &info, None, &c).unwrap();
        let (_, k) = m.constants.iter().find(|(_, k)| k.name.as_deref() == Some("OBJECT_STRIDE")).expect("OBJECT_STRIDE");
        assert_eq!(m.global_expressions[k.init], naga::Expression::Literal(naga::Literal::U32(stride as u32)));
    }
}

/// The skinning pass's module with a scene's vertex functions is valid WGSL, calls each by its number, and without
/// any is the file as it is.
#[test]
fn the_skinning_pass_takes_a_scenes_vertex_functions() {
    let valid = |wgsl: &str| {
        let m = naga::front::wgsl::parse_str(wgsl).unwrap_or_else(|e| panic!("{}", e.emit_to_string(wgsl)));
        naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all()).validate(&m).unwrap();
    };
    let plain = effects::skin_wgsl(&[]);
    assert_eq!(plain, include_str!("../../shaders/skin.wgsl"));
    valid(&plain);
    let fns = vec![
        ("still".to_string(), "fn vf_still(i: VertIn, mp: array<vec4<f32>, 8>) -> vec3<f32> { return i.p * mp[0].y; }".to_string(), String::new()),
        ("wave".to_string(), "fn vf_wave(i: VertIn, mp: array<vec4<f32>, 8>) -> vec3<f32> { return i.p + i.n * lift(i.uv.x + i.time) * mp[0].x; }".to_string(), "fn lift(x: f32) -> f32 { return sin(x * 6.0); }".to_string()),
    ];
    let with = effects::skin_wgsl(&fns);
    valid(&with);
    assert!(with.contains("case 1u: { return vf_still(i, mp); }") && with.contains("case 2u: { return vf_wave(i, mp); }") && with.contains("fn lift(x: f32)"));
    assert_eq!(with.matches("fn vertex_function(").count(), 1, "the one that moves nothing is replaced");
}
