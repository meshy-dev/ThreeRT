//! JS renderer -> renderer-owned GPU textures. Only camera parameters and
//! texture IDs cross the boundary, never pixel data.
use crate::{Gpu, State};
use std::time::{Duration, Instant};
use threert_reconstruction::raster::RasterInputs;

pub(crate) fn stats(g: &Gpu, st: &State) -> String {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    let tick = START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.;
    let view = &st.raster_fsr;
    let s = g.context.frame_generation_stats().unwrap_or_default();
    serde_json::json!({
        "record": view.frames, "upscale": view.upscaled, "provider": view.provider(),
        "real": s.real, "presented": s.presented, "prepares": s.prepares,
        "callbacks": s.callbacks, "generated": s.generated, "errors": s.errors,
        "resets": s.resets, "frame": s.frame, "enabled": s.enabled != 0, "tick": tick,
        "generationSize": [s.rect_width, s.rect_height],
    })
    .to_string()
}

pub(crate) fn record(
    g: &Gpu,
    st: &mut State,
    ids: [u32; 4],
    words: &[u32],
    generate: bool,
) -> Result<(), String> {
    let params: &[u32; 22] = words.try_into().map_err(|_| "invalid raster camera size")?;
    let p = params.map(f32::from_bits);
    if p.iter().any(|x| !x.is_finite()) || p[0] <= 0. || p[1] <= p[0] || p[2] <= 0. {
        return Err("invalid raster camera".into());
    }
    let tex = |id| st.slab.texture(id).map(|t| t.tex.clone());
    let depth = tex(ids[2])?;
    let velocity = tex(ids[3])?;
    let color = if ids[0] == 0 && ids[1] == 0 {
        None
    } else {
        Some((tex(ids[0])?, tex(ids[1])?))
    };
    // The world pass can run before lazy surface acquisition has joined
    // the previous Present. That worker still owns the interpolation slot.
    // Join only its CPU reply, never wait for the GPU to go idle. Keep the
    // window's bounded wait policy and continue rendering the real image
    // on a stall. An unprepared Present disables FG and resets its history.
    let ready = !generate || crate::replay::wait_present_for(st, Some(Duration::from_millis(24)));
    if !ready && color.is_none() {
        return Ok(());
    }
    let frame = RasterInputs {
        depth: &depth,
        velocity: &velocity,
        color: color.as_ref().map(|(a, b)| (a, b)),
        clip: [p[0], p[1]],
        fov: p[2],
        jitter: [p[3], p[4]],
        reset: p[5] != 0.,
        native_canvas: crate::canvas::native_fit(),
        world: (generate && ready).then(|| std::array::from_fn(|i| p[i + 6])),
    };
    crate::ray::before_build(g, st);
    let enc = crate::frame_encoder(&mut st.frame, g);
    let commands = st
        .raster_fsr
        .encode(&g.context, enc, frame)
        .map_err(|e| format!("{e:#}"))?;
    st.finished.push(st.frame.take().unwrap().finish());
    st.finished.push(commands);
    Ok(())
}
