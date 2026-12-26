//! Inlines the functions of a shader with rays that take a private variable by reference.
//!
//! naga writes a function without saying whether it is to be inlined, and Metal's compiler decides. It inlines nearly
//! everything, but it left calls to `readSurface` when the decals' code added more of them. On an M4 Max (macOS 26) such
//! a call, made in the loop of a path tracer, hung the GPU, and with it the whole computer, although the shader is
//! correct: the same MSL runs when an attribute inlines the function, and a variant that runs hangs when an attribute
//! forbids it. The function takes private variables by reference that the loop writes. What exactly fails is not known,
//! so no function with such a parameter stays a call. PATCH.md has the measurements and the cost.
//!
//! In MSL these parameters are `thread T&`. naga writes one for each `var<private>` that a function or one it calls uses,
//! and for each `ptr<private>` and `ptr<function>` in its own parameters. References to buffers (`device T&`,
//! `constant T&`) and to workgroup memory (`threadgroup T&`) are none, and neither is a value: a function with only those
//! stays as the compiler has it.

use std::string::String;

const INLINE: &str = "inline __attribute__((always_inline)) ";

/// naga writes this type into every shader with a ray query, and into no other.
fn traces_rays(source: &str) -> bool {
    source.contains("intersection_query")
}

/// The name of the function whose definition starts with `line`: naga puts the return type and the name at its
/// beginning, `metal::float3 name(`. Entry points begin with an attribute or their kind, and are no such functions.
fn defined(line: &str) -> Option<&str> {
    if !line.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
        return None;
    }
    let (result, name) = line.split_once('(')?.0.rsplit_once(' ')?;
    let other = [
        "constant",
        "constexpr",
        "fragment",
        "kernel",
        "struct",
        "typedef",
        "using",
        "vertex",
    ];
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let is = !name.is_empty()
        && name.chars().all(word)
        && !result.contains('=')
        && !other.contains(&result.split(' ').next()?);
    is.then_some(name)
}

/// Whether a function takes a `thread T&`. `definition` starts at its name's line. Every reference in MSL names its
/// address space, so the last one named before a `&` is that of the `&`.
fn takes_private(definition: &str) -> bool {
    let parameters = definition.split_once('(').map_or("", |(_, rest)| rest);
    let parameters = parameters.split(')').next().unwrap_or_default();
    let other = |c: char| !(c.is_ascii_alphanumeric() || c == '_');
    let space = |word: &&str| matches!(*word, "constant" | "device" | "thread" | "threadgroup");
    parameters.match_indices('&').any(|(at, _)| {
        let named = parameters[..at].split(other).filter(space).last();
        named == Some("thread")
    })
}

/// Puts `INLINE` before the definitions that take a private variable by reference.
fn mark(source: &str) -> String {
    let mut out = String::with_capacity(source.len() + source.len() / 32);
    let mut at = 0;
    for line in source.split_inclusive('\n') {
        if defined(line).is_some() && takes_private(&source[at..]) {
            out.push_str(INLINE);
        }
        out.push_str(line);
        at += line.len();
    }
    out
}

/// The MSL to compile for what naga wrote
pub fn calls(source: String) -> String {
    if !traces_rays(&source) {
        return source;
    }
    mark(&source)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::vec::Vec;

    /// Every form in which naga 31 writes a definition, and what looks like one
    const SOURCE: &str = "\
// language: metal4.0
#include <metal_stdlib>
using metal::uint;
struct Hit {
    metal::float3 p;
};
typedef metal::uint4 type_8[1];
constant metal::float2 half_ = metal::float2(0.5, 0.5);
constant uint many = max(1u, 2u);
RayIntersection ray_query_get_intersection_true(metal::raytracing::intersection_query<metal::raytracing::instancing> q
) {
    return RayIntersection {};
}
uint naga_div(uint lhs, uint rhs) {
    return lhs / metal::select(rhs, 1u, rhs == 0u);
}
template <typename A>
_atomic_result naga_atomic_compare_exchange_weak_explicit(
    device A *atomic_ptr,
    uint cmp
) {
}
metal::float3 one(
    int a
    , uint b
) {
    metal::float3 x = two(
        a);
    if (a > 0) {
        return x;
    }
}
void two(
) {
}
Surface read(
    Hit hit,
    device type_8 const& corners,
    thread metal::float4x3& model,
    constant Params& params
) {
}
void step(thread uint& seed) {
}
float stored(
    uint thread_,
    device Table& table,
    threadgroup metal::uint4& shared,
    constant _mslBufferSizes& _buffer_sizes
) {
    thread float& x = y;
}
struct main_Input {
};
[[max_total_threads_per_threadgroup(64)]] kernel void main_(
  metal::uint3 id [[thread_position_in_grid]]
) {
}
kernel void other(
) {
}
vertex main_Output vs(
) {
}
fragment main_Output fs(
) {
}
";
    const FUNCTIONS: [&str; 8] = [
        "ray_query_get_intersection_true",
        "naga_div",
        "naga_atomic_compare_exchange_weak_explicit",
        "one",
        "two",
        "read",
        "step",
        "stored",
    ];

    #[test]
    fn a_function_that_takes_a_private_variable_by_reference_is_inlined() {
        let names: Vec<_> = SOURCE.lines().filter_map(defined).collect();
        assert_eq!(names, FUNCTIONS, "every definition is found");
        let out = mark(SOURCE);
        assert_eq!(out.replace(INLINE, ""), SOURCE, "nothing else changes");
        let inlined: Vec<_> = out
            .lines()
            .filter_map(|line| defined(line.strip_prefix(INLINE)?))
            .collect();
        assert_eq!(inlined, ["read", "step"]);
        assert_eq!(out.matches(INLINE).count(), 2);
    }

    #[test]
    fn only_references_to_private_variables_count() {
        let takes =
            |parameters: &str| takes_private(&std::format!("void f({parameters}) {{\n}}\n"));
        assert!(takes("thread uint& a"));
        assert!(takes(
            "\n    float a,\n    thread metal::vec<float, 3>& b\n"
        ));
        assert!(takes("device A& a, thread B const& b, constant C& c"));
        assert!(!takes(""));
        assert!(!takes("uint a, metal::float3 b"));
        assert!(!takes("device A& a, device B const& b, constant C& c"));
        assert!(
            !takes("threadgroup uint& a"),
            "all threads of a group share it"
        );
        assert!(!takes("device A& thread_a, uint my_thread, constant C& c"));
    }

    #[test]
    fn a_shader_without_rays_stays_as_it_is() {
        let plain = SOURCE.replace("intersection_query", "something");
        assert_eq!(calls(plain.clone()), plain);
        assert_ne!(calls(SOURCE.into()), SOURCE);
    }
}
