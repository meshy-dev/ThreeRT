//! A module with a scene's functions in it, made of as many of them as compile.
//!
//! A scene's functions are a game's code, spliced into the engine's own modules (the kernel, the particle passes, the
//! skinning pass, the grids', the post effects'). One that does not compile is the game's fault to be told of, not
//! the app's to end on: wgpu's answer to a module or a pipeline the device does not take is an error nobody is there
//! to take, a panic. So a module with functions is read by the device's compiler before the device is given it
//! (`DeviceCompiler`), a fault is laid on the function it is in (`checked`), that function is left out (its dispatch
//! answers as the engine does without one) and the game's log says which and why; the others are drawn. What the
//! device still refuses past that (a driver's compiler) is taken, not left to panic (`taken`), and the module is made
//! without the functions.

use crate::fn_text;

/// What a compiler said against a module's text, and where: what `checked` reads to find whose it is.
#[derive(Debug)]
pub struct Fault {
    pub message: String,
    /// The module-scope declaration it is in (a function, a constant): the compiler's word, or the one its first
    /// place is in.
    pub(super) declaration: Option<String>,
    /// The lines of the text the compiler points at (the first line of each place).
    pub(super) lines: Vec<String>,
}

impl Fault {
    /// A fault at the bytes `places` of `text` (the compiler's first place first), in `declaration` if the compiler
    /// named one.
    pub(super) fn at(message: String, declaration: Option<String>, places: &[usize], text: &str) -> Fault {
        let places: Vec<usize> = places.iter().copied().filter(|&at| at <= text.len() && text.is_char_boundary(at)).collect();
        let declaration = declaration.or_else(|| places.first().and_then(|&at| fn_text::declaration_at(text, at)).map(str::to_string));
        let line = |at: usize| {
            let begin = text[..at].rfind('\n').map_or(0, |k| k + 1);
            text[begin..].lines().next().unwrap_or("").to_string()
        };
        Fault { message, declaration, lines: places.into_iter().map(line).collect() }
    }

    /// A fault that has no place.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn nowhere(message: String) -> Fault {
        Fault { message, declaration: None, lines: vec![] }
    }
}

/// The compiler a device reads a module with (naga, as wgpu has it) and what the device lets a module use: what the
/// device would say of a text, asked before the device is.
#[derive(Clone, Copy, Debug)]
pub struct DeviceCompiler {
    pub features: wgpu::Features,
    pub downlevel: wgpu::DownlevelFlags,
}

impl DeviceCompiler {
    /// `wgsl` as the device would have it for a pipeline given `constants`: parsed, validated, its overrides given
    /// their values and what they leave validated again (a pipeline's first step; for every entry point of the
    /// module at once here).
    #[cfg(not(target_arch = "wasm32"))]
    pub fn check(&self, wgsl: &str, constants: &[(&str, f64)]) -> Result<(), Fault> {
        use wgpu::naga::{self, back::pipeline_constants::{process_overrides, PipelineConstantError}, valid::{ValidationError, ValidationFlags}};
        let mut options = naga::front::wgsl::Options::new();
        options.capabilities = wgpu::wgc::device::features_to_naga_capabilities(self.features, self.downlevel);
        let module = naga::front::wgsl::Frontend::new_with_options(options).parse(wgsl).map_err(|e| {
            let places: Vec<usize> = e.labels().filter_map(|(span, _)| span.to_range()).map(|r| r.start).collect();
            Fault::at(e.emit_to_string(wgsl), None, &places, wgsl)
        })?;
        let invalid = |e: &naga::WithSpan<ValidationError>| {
            let name = match e.as_inner() {
                ValidationError::Function { name, .. } | ValidationError::Constant { name, .. } | ValidationError::Override { name, .. } | ValidationError::GlobalVariable { name, .. } | ValidationError::Type { name, .. } => Some(name.clone()),
                _ => None,
            };
            let places: Vec<usize> = e.spans().filter_map(|(span, _)| span.to_range()).map(|r| r.start).collect();
            Fault::at(e.emit_to_string(wgsl), name, &places, wgsl)
        };
        let info = wgpu::wgc::device::create_validator(self.features, self.downlevel, ValidationFlags::all()).validate(&module).map_err(|e| invalid(&e))?;
        let constants: naga::back::PipelineConstants = constants.iter().map(|&(name, x)| (name.to_string(), x)).collect();
        process_overrides(&module, &info, None, &constants).map_err(|e| match e {
            PipelineConstantError::ValidationError(e) => {
                let f = invalid(&e);
                Fault { message: format!("with a pipeline's constants: {}", f.message), ..f }
            }
            e => Fault::nowhere(format!("with a pipeline's constants: {e}")),
        })?;
        Ok(())
    }

    /// (A browser's compiler is the browser's, and answers later: nothing is asked here.)
    #[cfg(target_arch = "wasm32")]
    pub fn check(&self, _: &str, _: &[(&str, f64)]) -> Result<(), Fault> {
        Ok(())
    }

    /// `wgsl` itself where `check` has nothing against it: a module's compiler, for `checked`.
    pub fn takes(&self, wgsl: &str, constants: &[(&str, f64)]) -> Result<String, Fault> {
        self.check(wgsl, constants).map(|()| wgsl.to_string())
    }
}

/// One of a scene's functions in a module's text: what the module's dispatch calls it by (`mf_<name>`; a particle
/// program's two, `pe_<name>` and `pu_<name>`), and its texts (its code, its helpers).
pub struct Part<'a> {
    pub calls: Vec<String>,
    pub texts: Vec<&'a str>,
}

impl Part<'_> {
    fn declares(&self, name: &str) -> bool {
        self.texts.iter().any(|text| fn_text::declarations(text).iter().any(|&(_, declared)| declared == name))
    }
}

/// A module's text made of as many of `parts` as compile, and what it is made without: each part left out, with the
/// compiler's reason. `text(kept)`: the module's text with the parts `kept` says, by their numbers in `parts`;
/// `compile`: what the module's compilers make of a text, or say against it.
///
/// Whose a fault is: the part whose texts declare what the compiler names, or what the fault's place is in; where
/// that is none's (the module's dispatch: a function whose parameters are not the dispatch's), the part a line the
/// compiler points at calls. A part whose code does not declare what the dispatch calls is left out before anything is compiled.
/// Each round leaves at least one more part out, so the rounds end.
///
/// The text is `None` where a fault is no part's by these: the module is then the caller's to make without any (the
/// last reason, with no part, says why).
pub fn checked(parts: &[Part], text: &dyn Fn(&dyn Fn(usize) -> bool) -> String, compile: &dyn Fn(&str) -> Result<String, Fault>) -> (Option<String>, Vec<(Option<usize>, String)>) {
    let mut out = std::collections::BTreeSet::new();
    let mut left = vec![];
    for (k, part) in parts.iter().enumerate() {
        if let Some(call) = part.calls.iter().find(|call| !part.declares(call)) {
            out.insert(k);
            left.push((Some(k), format!("its code does not declare `fn {call}`")));
        }
    }
    loop {
        let fault = match compile(&text(&|k| !out.contains(&k))) {
            Ok(wgsl) => return (Some(wgsl), left),
            Err(fault) => fault,
        };
        let of = |is: &dyn Fn(&Part) -> bool| -> Vec<usize> { (0..parts.len()).filter(|k| !out.contains(k) && is(&parts[*k])).collect() };
        let mut whose = fault.declaration.as_deref().map(|name| of(&|part| part.declares(name))).unwrap_or_default();
        if whose.is_empty() {
            let called: Vec<&str> = fault.lines.iter().flat_map(|line| fn_text::tokens(line)).filter_map(|t| match t { fn_text::Token::Ident(name) => Some(name), _ => None }).collect();
            whose = of(&|part| part.calls.iter().any(|call| called.contains(&call.as_str())));
        }
        if whose.is_empty() {
            left.push((None, fault.message));
            return (None, left);
        }
        for k in whose {
            out.insert(k);
            left.push((Some(k), fault.message.clone()));
        }
    }
}

/// The code of the functions `kept` says ((name, code, helpers), by their numbers), after the helpers any of them
/// has: a text several have, once.
pub fn code_of(fns: &[(String, String, String)], kept: &dyn Fn(usize) -> bool, to: &mut String) {
    let mut seen = std::collections::HashSet::new();
    for (_, (_, _, helpers)) in fns.iter().enumerate().filter(|&(k, _)| kept(k)) {
        if !helpers.is_empty() && seen.insert(helpers.as_str()) {
            to.push_str(helpers);
            to.push('\n');
        }
    }
    for (_, (_, code, _)) in fns.iter().enumerate().filter(|&(k, _)| kept(k)) {
        to.push_str(code);
        to.push('\n');
    }
}

/// A scene's functions of one kind as their module's check sees them, and how the game's log speaks of them.
pub struct Functions<'a> {
    /// What one is called ("particle function"), and what a scene has instead where one is left out ("its particles
    /// are not drawn").
    pub kind: &'static str,
    pub cost: &'static str,
    /// Their names as the scene gave them, and each as the check sees it, in the order of their numbers.
    pub names: Vec<&'a str>,
    pub parts: Vec<Part<'a>>,
}

impl<'a> Functions<'a> {
    /// Functions (name, code, helpers) whose module's dispatch calls each `<prefix><name>`.
    pub fn of(kind: &'static str, cost: &'static str, prefix: &str, fns: &'a [(String, String, String)]) -> Functions<'a> {
        Functions {
            kind,
            cost,
            names: fns.iter().map(|(name, _, _)| name.as_str()).collect(),
            parts: fns.iter().map(|(name, code, helpers)| Part { calls: vec![format!("{prefix}{name}")], texts: vec![code, helpers] }).collect(),
        }
    }
}

/// What `make` makes of a module's text (the module, its pipelines) with as many of the scene's functions `fns` as
/// compile (`checked`): `text(kept)` is the module's text with the functions `kept` says, `compile` what the module's
/// compilers make of a text. Each function left out is said in the game's log, with the compiler's reason. What the
/// device then refuses of the text is taken, and `make` is given the text without any of them.
///
/// A module without functions is the engine's own: `make` is given its text, and what the device says against it is
/// not taken.
pub fn made_of<T>(device: &wgpu::Device, fns: &Functions, text: &dyn Fn(&dyn Fn(usize) -> bool) -> String, compile: &dyn Fn(&str) -> Result<String, Fault>, make: &dyn Fn(String) -> T) -> T {
    if fns.parts.is_empty() {
        return make(text(&|_| true));
    }
    let (kind, cost) = (fns.kind, fns.cost);
    let (wgsl, left) = checked(&fns.parts, text, compile);
    for (k, why) in &left {
        game_error(&match k {
            Some(k) => format!("{kind} `{}` does not compile, so {cost}: {why}", fns.names[*k]),
            None => format!("this scene's {kind}s do not compile, so none of them runs: {why}"),
        });
    }
    let Some(wgsl) = wgsl else { return make(text(&|_| false)) };
    taken(device, || make(wgsl)).unwrap_or_else(|e| {
        game_error(&format!("this device does not take this scene's {kind}s, so none of them runs: {e}"));
        make(text(&|_| false))
    })
}

/// What the device makes in `make`, or what it says against it. (An error of the device's that no scope takes is a
/// panic; one a scope takes leaves what was made unusable, and the caller makes another.)
#[cfg(not(target_arch = "wasm32"))]
pub fn taken<T>(device: &wgpu::Device, make: impl FnOnce() -> T) -> Result<T, String> {
    let validation = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
    let made = make();
    let internal = pollster::block_on(internal.pop());
    let validation = pollster::block_on(validation.pop());
    match validation.or(internal) {
        Some(e) => Err(e.to_string()),
        None => Ok(made),
    }
}

/// (A browser says it later, and to its console.)
#[cfg(target_arch = "wasm32")]
pub fn taken<T>(_: &wgpu::Device, make: impl FnOnce() -> T) -> Result<T, String> {
    Ok(make())
}

/// A line of the engine's about the game's code, to the game's log.
pub fn game_error(msg: &str) {
    #[cfg(not(target_arch = "wasm32"))]
    crate::script::engine_log("error", msg);
    #[cfg(target_arch = "wasm32")]
    eprintln!("{msg}");
}
