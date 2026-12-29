//! Bound to a ray scene so independent views never share a vendor history.
//! Only the explicit offline denoiser reads the scene color back to the CPU.
use crate::res::{MapState, Res, Slab};
use crate::{Gpu, State};
use threert_reconstruction::{
    ReconstructionSize,
    hybrid::{Camera, Inputs, View},
};

fn status(view: &View) -> String {
    let (method, reason) = view.status();
    serde_json::json!({ "method": method, "version": view.version(), "reason": reason, "input": view.input_size() })
        .to_string()
}

pub(crate) fn prepare(
    g: &Gpu,
    slab: &mut Slab,
    id: u32,
    method: &str,
    dimensions: [u32; 4],
) -> Result<String, String> {
    let Some(Res::RayScene(scene)) = slab.get_mut(id) else {
        return Err("invalid ray scene".into());
    };
    let [iw, ih, w, h] = dimensions;
    let size = ReconstructionSize {
        input: [iw, ih],
        output: [w, h],
        dynamic: false,
    };
    if let Some(v) = &mut scene.view {
        if v.matches(size, method) || v.resize_input(size, method) {
            return Ok(status(v));
        }
    }
    let mut last = scene.view.take();
    if let Some(v) = &mut last {
        v.park();
    }
    let parked = std::mem::replace(&mut scene.parked, last);
    let view = match parked.filter(|v| v.matches(size, method)) {
        Some(v) => v,
        None => View::new(&g.context, size, method).map_err(|e| e.to_string())?,
    };
    let result = status(&view);
    scene.view = Some(view);
    Ok(result)
}

pub(crate) fn encode(
    g: &Gpu,
    st: &mut State,
    ids: [u32; 8],
    data: &[u32],
    reflection_surface: u32,
    material_albedo: u32,
) -> Result<String, String> {
    let [
        scene_id,
        color,
        output,
        depth,
        normal_id,
        velocity,
        movement,
        specular,
    ] = ids;
    if data.len() != 35 {
        return Err("invalid reconstruction parameters".into());
    }
    let floats = std::array::from_fn::<_, 35, _>(|i| f32::from_bits(data[i]));
    if floats.iter().any(|f| !f.is_finite()) {
        return Err("non-finite camera".into());
    }
    let camera = Camera {
        view: floats[0..16].try_into().unwrap(),
        projection: floats[16..32].try_into().unwrap(),
        jitter: [floats[32], floats[33]],
        reset: floats[34] != 0.,
    };
    let texture = |id| st.slab.texture(id).map(|r| r.tex.clone());
    let optional = |id| (id != 0).then(|| texture(id)).transpose();
    let movement = if movement != 0 {
        let m = st.slab.buffer(movement)?;
        if m.destroyed || !matches!(m.map, MapState::Unmapped) {
            return Err("motion buffer is unavailable".into());
        }
        Some(m.buf.clone())
    } else {
        None
    };
    let inputs = Inputs {
        color: texture(color)?,
        output: texture(output)?,
        depth: texture(depth)?,
        normal_id: texture(normal_id)?,
        velocity: optional(velocity)?,
        movement,
        specular: optional(specular)?,
        reflection_surface: optional(reflection_surface)?,
        material_albedo: optional(material_albedo)?,
    };
    crate::ray::before_build(g, st);
    let Some(Res::RayScene(scene)) = st.slab.get_mut(scene_id) else {
        return Err("invalid ray scene".into());
    };
    let view = scene
        .view
        .as_mut()
        .ok_or("prepare reconstruction before encoding")?;
    let encoder = crate::frame_encoder(&mut st.frame, g);
    let native = view
        .encode(&g.context, inputs, camera, encoder)
        .map_err(|e| format!("{e:#}"))?;
    if let Some(commands) = native {
        // A native buffer follows its resource transitions in the host's submit.
        st.finished.push(st.frame.take().unwrap().finish());
        st.finished.push(commands);
    }
    Ok(status(view))
}

#[cfg(feature = "oidn")]
pub(crate) fn denoise(g: &Gpu, st: &mut State, id: u32, exposure: f32) -> Result<bool, String> {
    use crate::image;
    use wgpu::{TextureFormat::Rgba16Float, TextureUsages as Uses};
    let tex = st.slab.texture(id)?.tex.clone();
    let (w, h) = (tex.width(), tex.height());
    if tex.format() != Rgba16Float
        || tex.sample_count() != 1
        || tex.depth_or_array_layers() != 1
        || tex.dimension() != wgpu::TextureDimension::D2
        || !tex.usage().contains(Uses::COPY_SRC | Uses::COPY_DST)
        || !exposure.is_finite()
        || exposure <= 0.0
        || u64::from(w) * u64::from(h) * 8 > g.device.limits().max_buffer_size
    {
        return Err(
            "OIDN needs a readable and writable linear HDR texture and a positive exposure".into(),
        );
    }
    crate::flush_writes_now(st, g);
    let (buf, padded) = image::read_pixels(&g.device, &g.queue, &tex, 8)?;
    let data = buf
        .slice(..)
        .get_mapped_range()
        .map_err(|e| format!("OIDN readback: {e}"))?;
    let mut pixels = Vec::with_capacity(w as usize * h as usize * 3);
    let mut rgba = Vec::with_capacity(w as usize * h as usize * 8);
    for row in data.chunks_exact(padded as usize) {
        let bytes = &row[..w as usize * 8];
        rgba.extend_from_slice(bytes);
        for pixel in bytes.chunks_exact(8) {
            for c in pixel[..6].chunks_exact(2) {
                pixels.push(image::f16_to_f32(u16::from_le_bytes([c[0], c[1]])).max(0.0));
            }
        }
    }
    drop(data);
    buf.unmap();
    let Some(filtered) =
        threert_reconstruction::offline::oidn(w as usize, h as usize, &pixels, None, exposure)
    else {
        return Ok(false);
    };
    for (dst, src) in rgba.chunks_exact_mut(8).zip(filtered.chunks_exact(3)) {
        for (out, &x) in dst[..6].chunks_exact_mut(2).zip(src) {
            out.copy_from_slice(&image::f16_bits(x.clamp(0., 65504.)).to_le_bytes());
        }
    }
    image::upload(
        &g.queue,
        &tex,
        0,
        wgpu::Origin3d::ZERO,
        (w, h),
        Rgba16Float,
        &rgba,
    );
    st.pending_uploads = true;
    Ok(true)
}
