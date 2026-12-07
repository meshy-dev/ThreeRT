// The live passes fused on the native tier, each with its parts in the order it runs them: included by build.rs, which
// writes the fused entry points from the parts' own (`$OUT_DIR/live_fused.wgsl`), and by live/layout.rs (`FUSED`).
// A pass may be a part only where it reads, of the other parts' outputs, its own sample's alone: see layout::FUSED.
const FUSED_PASSES: &[(&str, &[&str])] = &[("refl_temporal", &["refl", "dtemporal", "stemporal"]), ("compose_track", &["compose", "track"])];
