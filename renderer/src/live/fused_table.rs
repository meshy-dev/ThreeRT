// The live passes fused on the native tier, each with its parts in the order it runs them: included by build.rs, which
// writes the fused entry points from the parts' own (`$OUT_DIR/live_fused.wgsl`), and by live/layout.rs (`FUSED`).
// A pass may be a part only where it reads, of the other parts' outputs, its own sample's alone, through every function
// it calls (`stemporal` reads its neighbours' `refl_res` in `spec_sample`: `refl` is not a part with it): see layout::FUSED.
const FUSED_PASSES: &[(&str, &[&str])] = &[("dstemporal", &["dtemporal", "stemporal"]), ("compose_track", &["compose", "track"])];
