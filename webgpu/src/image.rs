//! `copyExternalImageToTexture` from Canvas 2D bitmaps / decoded images / ImageData, and texture
//! readback to RGBA8 (canvas export, headless screenshots).
use std::borrow::Cow;
use wgpu::TextureFormat as F;

/// RGBA8 source pixels, rows top-down.
pub struct Source<'a> {
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    pub data: &'a [u8],
    /// colour channels are premultiplied by alpha (2D canvases and decoded images are)
    pub premultiplied: bool,
}

#[derive(Clone)]
pub struct CopyParams {
    pub origin: (u32, u32),
    pub flip_y: bool,
    pub size: (u32, u32),
    pub dst_premultiplied: bool,
}

fn bytes_per_texel(f: F) -> Option<usize> {
    Some(match f {
        F::R8Unorm => 1,
        F::Rg8Unorm => 2,
        F::Rgba8Unorm | F::Rgba8UnormSrgb | F::Bgra8Unorm | F::Bgra8UnormSrgb | F::Rgb10a2Unorm => 4,
        F::R16Float => 2,
        F::Rg16Float => 4,
        F::Rgba16Float => 8,
        F::R32Float => 4,
        F::Rg32Float => 8,
        F::Rgba32Float => 16,
        _ => return None,
    })
}

/// IEEE half from f32 (round to nearest even; values here are in [0, 1]).
pub fn f16_bits(x: f32) -> u16 {
    let b = x.to_bits();
    let sign = ((b >> 16) & 0x8000) as u16;
    let exp = ((b >> 23) & 0xff) as i32;
    let mant = b & 0x7f_ffff;
    if exp == 0xff {
        return sign | 0x7c00 | if mant != 0 { 0x200 } else { 0 };
    }
    let e = exp - 127 + 15;
    if e >= 0x1f {
        return sign | 0x7c00;
    }
    if e <= 0 {
        if e < -10 {
            return sign;
        }
        let m = mant | 0x80_0000;
        let shift = (14 - e) as u32;
        let half = m >> shift;
        let rem = m & ((1 << shift) - 1);
        let mid = 1 << (shift - 1);
        let round = if rem > mid || (rem == mid && half & 1 == 1) { 1 } else { 0 };
        return sign | (half + round) as u16;
    }
    let half = ((e as u32) << 10) | (mant >> 13);
    let rem = mant & 0x1fff;
    let round = if rem > 0x1000 || (rem == 0x1000 && half & 1 == 1) { 1 } else { 0 };
    sign | (half + round) as u16
}

pub fn f16_to_f32(h: u16) -> f32 {
    let sign = if h & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exp = ((h >> 10) & 0x1f) as i32;
    let mant = (h & 0x3ff) as f32;
    sign * match exp {
        0 => mant * (2f32).powi(-24),
        31 => {
            if mant == 0.0 {
                f32::INFINITY
            } else {
                f32::NAN
            }
        }
        e => (1.0 + mant / 1024.0) * (2f32).powi(e - 15),
    }
}

/// Convert a source region into texel bytes of `format` (tightly packed rows). `Err` for formats
/// WebGPU does not allow as copyExternalImageToTexture destinations here.
pub fn convert(src: &Source, p: &CopyParams, format: F) -> Result<Vec<u8>, String> {
    let bpt = bytes_per_texel(format).ok_or_else(|| format!("copyExternalImageToTexture: unsupported destination format {format:?}"))?;
    let (w, h) = p.size;
    let (ox, oy) = p.origin;
    if ox as u64 + w as u64 > src.width as u64 || oy as u64 + h as u64 > src.height as u64 {
        return Err(format!("copyExternalImageToTexture: source region {ox},{oy} {w}x{h} exceeds the {}x{} source", src.width, src.height));
    }
    let mut out = vec![0u8; w as usize * h as usize * bpt];
    let mut px = [0f32; 4];
    for y in 0..h {
        // flipY flips the source image; the origin addresses the flipped image
        let sy = if p.flip_y { src.height - 1 - (oy + y) } else { oy + y } as usize;
        let row = &src.data[sy * src.stride..];
        for x in 0..w {
            let s = &row[(ox + x) as usize * 4..(ox + x) as usize * 4 + 4];
            let (mut r, mut g, mut b, a) = (s[0], s[1], s[2], s[3]);
            if src.premultiplied && !p.dst_premultiplied && a != 0 && a != 255 {
                let un = |c: u8| ((c as u32 * 255 + a as u32 / 2) / a as u32).min(255) as u8;
                (r, g, b) = (un(r), un(g), un(b));
            } else if !src.premultiplied && p.dst_premultiplied && a != 255 {
                let pm = |c: u8| ((c as u32 * a as u32 + 127) / 255) as u8;
                (r, g, b) = (pm(r), pm(g), pm(b));
            }
            let o = &mut out[(y as usize * w as usize + x as usize) * bpt..][..bpt];
            match format {
                F::Rgba8Unorm | F::Rgba8UnormSrgb => o.copy_from_slice(&[r, g, b, a]),
                F::Bgra8Unorm | F::Bgra8UnormSrgb => o.copy_from_slice(&[b, g, r, a]),
                F::R8Unorm => o[0] = r,
                F::Rg8Unorm => o.copy_from_slice(&[r, g]),
                F::Rgb10a2Unorm => {
                    let c = |v: u8| (v as u32 * 1023 + 127) / 255;
                    let v = c(r) | (c(g) << 10) | (c(b) << 20) | (((a as u32 * 3 + 127) / 255) << 30);
                    o.copy_from_slice(&v.to_le_bytes());
                }
                _ => {
                    px[0] = r as f32 / 255.0;
                    px[1] = g as f32 / 255.0;
                    px[2] = b as f32 / 255.0;
                    px[3] = a as f32 / 255.0;
                    let n = match format {
                        F::R16Float | F::R32Float => 1,
                        F::Rg16Float | F::Rg32Float => 2,
                        _ => 4,
                    };
                    if matches!(format, F::R16Float | F::Rg16Float | F::Rgba16Float) {
                        for i in 0..n {
                            o[i * 2..i * 2 + 2].copy_from_slice(&f16_bits(px[i]).to_le_bytes());
                        }
                    } else {
                        for i in 0..n {
                            o[i * 4..i * 4 + 4].copy_from_slice(&px[i].to_le_bytes());
                        }
                    }
                }
            }
        }
    }
    Ok(out)
}

// In RGBA8 data, alpha 255 needs no conversion. The reference converter
// also leaves alpha 0 alone when unpremultiplying (including its RGB bytes).
// Bias 255 to 0 and 0 to 1, then reduce the row with a vectorizable OR.
fn compatible_alpha(row: &[u8], unpremultiply: bool) -> bool {
    row.chunks_exact(4).fold(0u8, |mask, px| mask | px[3].wrapping_add(1)) <= u8::from(unpremultiply)
}

// For 0 < a < 255, n = c * 255 + a / 2 is below 2^16. Rounding 2^24 / a
// upwards changes n / a by less than 1/256, smaller than the distance of any
// non-integral result to the next integer. This preserves exact rounding.
const INV_ALPHA: [u32; 256] = {
    let mut table = [0; 256];
    let mut a = 1;
    while a < 256 {
        table[a] = (1u32 << 24).div_ceil(a as u32);
        a += 1;
    }
    table
};

fn convert_alpha(row: &mut [u8], unpremultiply: bool) {
    if unpremultiply {
        for px in row.chunks_exact_mut(4) {
            let a = px[3] as usize;
            if a == 0 || a == 255 { continue; }
            let inv = INV_ALPHA[a] as u64;
            for c in &mut px[..3] {
                let n = *c as u64 * 255 + a as u64 / 2;
                *c = ((n * inv) >> 24).min(255) as u8;
            }
        }
    } else {
        for px in row.chunks_exact_mut(4) {
            let a = px[3] as u16;
            for c in &mut px[..3] {
                *c = ((*c as u16 * a + 127) / 255) as u8;
            }
        }
    }
}

/// Borrow live bitmap bytes when possible. For flipped rows or partial
/// coverage, copy the requested rectangle and transform only affected rows.
fn rgba_rows<'a>(src: &Source<'a>, p: &CopyParams, format: F) -> Option<(Cow<'a, [u8]>, u32)> {
    let (w, h) = p.size;
    let (x, y) = p.origin;
    if !matches!(format, F::Rgba8Unorm | F::Rgba8UnormSrgb)
        || w == 0 || h == 0 || x.checked_add(w)? > src.width || y.checked_add(h)? > src.height {
        return None;
    }
    let pitch = u32::try_from(src.stride).ok()?;
    if pitch % 4 != 0 || pitch < src.width.checked_mul(4)? {
        return None;
    }
    let row = w as usize * 4;
    let y = if p.flip_y { src.height - y - h } else { y };
    let start = (y as usize).checked_mul(src.stride)?.checked_add(x as usize * 4)?;
    let len = (h as usize - 1).checked_mul(src.stride)?.checked_add(row)?;
    let data = src.data.get(start..start.checked_add(len)?)?;
    let same = src.premultiplied == p.dst_premultiplied;
    if !p.flip_y && (same || data.chunks(src.stride).all(|r| compatible_alpha(&r[..row], src.premultiplied))) {
        return Some((Cow::Borrowed(data), pitch));
    }
    let mut out = Vec::with_capacity(row * h as usize);
    for i in 0..h {
        let offset = if p.flip_y { h - 1 - i } else { i } as usize * src.stride;
        let src_row = &data[offset..offset + row];
        let base = out.len();
        out.extend_from_slice(src_row);
        if !same && !compatible_alpha(src_row, src.premultiplied) {
            convert_alpha(&mut out[base..], src.premultiplied);
        }
    }
    Some((Cow::Owned(out), w * 4))
}

/// Queue::write_texture takes its own snapshot before returning. In the common
/// native RGBA8 case we can skip the pixel conversion and full-size CPU copy.
pub(crate) fn upload_source(queue: &wgpu::Queue, tex: &wgpu::Texture, mip: u32,
    origin: wgpu::Origin3d, src: &Source, p: &CopyParams, format: F, tuned: bool) -> Result<(), String> {
    if let Some((data, pitch)) = tuned.then(|| rgba_rows(src, p, format)).flatten() {
        queue.write_texture(
            wgpu::TexelCopyTextureInfo { texture: tex, mip_level: mip, origin, aspect: wgpu::TextureAspect::All },
            data.as_ref(),
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(pitch), rows_per_image: Some(p.size.1) },
            wgpu::Extent3d { width: p.size.0, height: p.size.1, depth_or_array_layers: 1 },
        );
    } else {
        let bytes = convert(src, p, format)?;
        upload(queue, tex, mip, origin, p.size, format, &bytes);
    }
    Ok(())
}

pub fn upload(queue: &wgpu::Queue, tex: &wgpu::Texture, mip: u32, origin: wgpu::Origin3d, size: (u32, u32), format: F, bytes: &[u8]) {
    let bpt = bytes_per_texel(format).unwrap_or(4) as u32;
    queue.write_texture(
        wgpu::TexelCopyTextureInfo { texture: tex, mip_level: mip, origin, aspect: wgpu::TextureAspect::All },
        bytes,
        wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(size.0 * bpt), rows_per_image: Some(size.1) },
        wgpu::Extent3d { width: size.0, height: size.1, depth_or_array_layers: 1 },
    );
}

// Mapped GPU memory can be uncached. Read it just once in contiguous
// spans and swizzle/convert on regular memory. Never copy row padding.
fn read_u8_row(src: &[u8], dst: &mut [u8], bgra: bool, opaque: bool, premultiplied: bool) {
    dst.copy_from_slice(src);
    if bgra {
        for px in dst.chunks_exact_mut(4) {
            px.swap(0, 2);
        }
    }
    if opaque {
        for px in dst.chunks_exact_mut(4) {
            px[3] = 255;
        }
    } else if premultiplied && !compatible_alpha(dst, true) {
        convert_alpha(dst, true);
    }
}

pub(crate) fn read_pixels(dev: &wgpu::Device, queue: &wgpu::Queue, tex: &wgpu::Texture, bpt: u64) -> Result<(wgpu::Buffer, u64), String> {
    if !tex.usage().contains(wgpu::TextureUsages::COPY_SRC) {
        return Err("texture lacks COPY_SRC".into());
    }
    let (w, h) = (tex.width(), tex.height());
    let row = w as u64 * bpt;
    let padded = row.div_ceil(256) * 256;
    let buf = dev.create_buffer(&wgpu::BufferDescriptor { label: Some("readback"), size: (padded * h as u64).max(4), usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
    let mut enc = dev.create_command_encoder(&Default::default());
    enc.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo { texture: tex, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
        wgpu::TexelCopyBufferInfo { buffer: &buf, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(padded as u32), rows_per_image: Some(h) } },
        wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
    );
    queue.submit([enc.finish()]);
    let (tx, rx) = std::sync::mpsc::channel();
    let slice = buf.slice(..);
    slice.map_async(wgpu::MapMode::Read, move |r| {
        let _ = tx.send(r.is_ok());
    });
    dev.poll(wgpu::PollType::wait_indefinitely()).map_err(|e| format!("GPU readback failed: {e}"))?;
    // Wait has already run the mapping callback. Do not block a second time
    // on a channel that a lost device may never deliver to.
    if !rx.try_recv().unwrap_or(false) {
        return Err("readback map failed".into());
    }
    Ok((buf, padded))
}

/// Read a 2D texture (mip 0, layer 0) back as RGBA8, rows top-down. Blocks until the GPU is done.
/// `opaque` forces alpha to 255 (an opaque canvas as composited); otherwise colours are
/// un-premultiplied when `premultiplied`.
pub fn read_rgba(dev: &wgpu::Device, queue: &wgpu::Queue, tex: &wgpu::Texture, opaque: bool, premultiplied: bool) -> Result<(u32, u32, Vec<u8>), String> {
    let format = tex.format();
    let bpt = match format {
        F::Rgba8Unorm | F::Rgba8UnormSrgb | F::Bgra8Unorm | F::Bgra8UnormSrgb => 4,
        F::Rgba16Float => 8,
        F::Rgba32Float => 16,
        f => return Err(format!("readback of {f:?} is not supported")),
    };
    let (w, h) = (tex.width(), tex.height());
    let row = w as u64 * bpt;
    let (buf, padded) = read_pixels(dev, queue, tex, bpt)?;
    let slice = buf.slice(..);
    let data = slice.get_mapped_range().map_err(|e| format!("GPU readback range: {e}"))?;
    let mut out = vec![0u8; w as usize * h as usize * 4];
    for y in 0..h as usize {
        let src = &data[y * padded as usize..][..row as usize];
        let dst = &mut out[y * w as usize * 4..][..w as usize * 4];
        if bpt == 4 {
            let bgra = matches!(format, F::Bgra8Unorm | F::Bgra8UnormSrgb);
            read_u8_row(src, dst, bgra, opaque, premultiplied);
            continue;
        }
        for x in 0..w as usize {
            let mut p = [0u8; 4];
            for (i, v) in p.iter_mut().enumerate() {
                let f = if bpt == 8 {
                    f16_to_f32(u16::from_le_bytes([src[x * 8 + i * 2], src[x * 8 + i * 2 + 1]]))
                } else {
                    f32::from_le_bytes(src[x * 16 + i * 4..x * 16 + i * 4 + 4].try_into().unwrap())
                };
                *v = (f.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            }
            if opaque {
                p[3] = 255;
            } else if premultiplied && p[3] != 0 && p[3] != 255 {
                let a = p[3] as u32;
                for c in &mut p[..3] {
                    *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
                }
            }
            dst[x * 4..x * 4 + 4].copy_from_slice(&p);
        }
    }
    drop(data);
    buf.unmap();
    Ok((w, h, out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readback_matches_channel_conversion() {
        let input: Vec<_> = (0..=255u8).flat_map(|a| {
            (0..=255u8).flat_map(move |c| [c, a ^ c, 255 - c, a])
        }).collect();
        for bgra in [false, true] {
            for opaque in [false, true] {
                for premul in [false, true] {
                    let mut output = vec![0; input.len()];
                    // Uneven rows exercise both full vectors and their tails.
                    for (s, d) in input.chunks(67 * 4).zip(output.chunks_mut(67 * 4)) {
                        read_u8_row(s, d, bgra, opaque, premul);
                    }
                    for (src, dst) in input.chunks_exact(4).zip(output.chunks_exact(4)) {
                        let mut p = [src[0], src[1], src[2], src[3]];
                        if bgra { p.swap(0, 2); }
                        let a = p[3] as u32;
                        if opaque {
                            p[3] = 255;
                        } else if premul && a != 0 && a != 255 {
                            for c in &mut p[..3] {
                                *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
                            }
                        }
                        assert_eq!(p, dst);
                    }
                }
            }
        }
    }

    #[test]
    fn half_floats() {
        for v in [0.0f32, 1.0, 0.5, 0.25, 1.0 / 255.0, 0.999, 65504.0, 6.1e-5, 3.0e-7] {
            let back = f16_to_f32(f16_bits(v));
            assert!((back - v).abs() <= v.abs() * 1e-3 + 6e-8, "{v} → {back}");
        }
        assert_eq!(f16_bits(1.0), 0x3c00);
        assert_eq!(f16_bits(-2.0), 0xc000);
        assert_eq!(f16_bits(1e9), 0x7c00);
    }

    #[test]
    fn direct_rows_preserve_pitch_origin_alpha_and_color() {
        // Padded rows with translucent neighbors outside the selected region.
        let mut pixels = [0u8; 48];
        pixels[19] = 128;
        pixels[20..28].copy_from_slice(&[1,2,3,255,4,5,6,255]);
        pixels[36..44].copy_from_slice(&[7,8,9,255,10,11,12,255]);
        let src = Source { width:3, height:3, stride:16, data:&pixels, premultiplied:true };
        let p = CopyParams { origin:(1,1), flip_y:false, size:(2,2), dst_premultiplied:false };
        let (data, pitch) = rgba_rows(&src, &p, F::Rgba8UnormSrgb).unwrap();
        assert!(matches!(data, Cow::Borrowed(_)));
        assert_eq!(data.as_ptr(), pixels[20..].as_ptr());
        assert_eq!(pitch, 16);
        assert_eq!([&data[..8],&data[16..]].concat(), convert(&src,&p,F::Rgba8UnormSrgb).unwrap());
        let flipped = CopyParams {flip_y:true,..p};
        let (data, pitch) = rgba_rows(&src, &flipped, F::Rgba8Unorm).unwrap();
        assert!(matches!(data, Cow::Owned(_)));
        assert_eq!(pitch, 8);
        assert_eq!(data.as_ref(), convert(&src,&flipped,F::Rgba8Unorm).unwrap());
        assert!(rgba_rows(&src, &p, F::Bgra8Unorm).is_none());
        let near = CopyParams {origin:(0,1),..p};
        assert!(matches!(rgba_rows(&src,&near,F::Rgba8Unorm),Some((Cow::Owned(_),8))));
        let same = CopyParams {dst_premultiplied:true,..near};
        assert!(matches!(rgba_rows(&src,&same,F::Rgba8Unorm),Some((Cow::Borrowed(_),16))));
        let last = CopyParams {origin:(0,2),size:(2,1),..p};
        assert!(matches!(rgba_rows(&src,&last,F::Rgba8Unorm),Some((Cow::Borrowed(_),16))));
        assert!(rgba_rows(&src,&CopyParams {origin:(1,2),..p},F::Rgba8Unorm).is_none());
    }

    #[test]
    fn rgba_upload_matches_every_channel_and_alpha_pair() {
        // Each row has one alpha and every channel value. Include over-range
        // premultiplied inputs, nonzero transparent RGB, and both orientations.
        let mut pixels = Vec::with_capacity(4 * 256 * 256);
        for a in 0..=255u8 {
            for c in 0..=255u8 { pixels.extend_from_slice(&[c, !c, c.rotate_left(3), a]); }
        }
        for premultiplied in [true, false] {
            let src = Source { width:256, height:256, stride:1024, data:&pixels, premultiplied };
            for flip_y in [false, true] {
                for dst_premultiplied in [true, false] {
                    let p = CopyParams { origin:(0,0), size:(256,256), flip_y, dst_premultiplied };
                    for format in [F::Rgba8Unorm, F::Rgba8UnormSrgb] {
                        let (bytes, pitch) = rgba_rows(&src, &p, format).unwrap();
                        assert_eq!(pitch, 1024);
                        assert_eq!(bytes.as_ref(), convert(&src, &p, format).unwrap());
                    }
                }
            }
        }
    }

    #[test]
    fn convert_flip_unpremultiply_swizzle() {
        // 2x2 premultiplied: top row red (opaque) + half-transparent white, bottom row blue + black
        let data = [255, 0, 0, 255, 128, 128, 128, 128, 0, 0, 255, 255, 0, 0, 0, 255];
        let src = Source { width: 2, height: 2, stride: 8, data: &data, premultiplied: true };
        let p = CopyParams { origin: (0, 0), flip_y: false, size: (2, 2), dst_premultiplied: false };
        let out = convert(&src, &p, F::Rgba8Unorm).unwrap();
        assert_eq!(&out[..8], &[255, 0, 0, 255, 255, 255, 255, 128]);
        let flipped = convert(&src, &CopyParams { flip_y: true, ..p }, F::Rgba8Unorm).unwrap();
        assert_eq!(&flipped[..4], &[0, 0, 255, 255], "bottom row first");
        let bgra = convert(&src, &CopyParams { dst_premultiplied: true, ..p }, F::Bgra8Unorm).unwrap();
        assert_eq!(&bgra[..8], &[0, 0, 255, 255, 128, 128, 128, 128]);
        let half = convert(&src, &p, F::Rgba16Float).unwrap();
        assert_eq!(u16::from_le_bytes([half[0], half[1]]), 0x3c00);
        let region = convert(&src, &CopyParams { origin: (1, 1), size: (1, 1), ..p }, F::Rgba8Unorm).unwrap();
        assert_eq!(region, vec![0, 0, 0, 255]);
        assert!(convert(&src, &CopyParams { origin: (1, 1), size: (2, 1), ..p }, F::Rgba8Unorm).is_err());
        assert!(convert(&src, &p, F::Depth24Plus).is_err());
        // ImageData (unpremultiplied) into a premultiplied destination
        let id = [200, 100, 50, 0, 255, 255, 255, 51];
        let src = Source { width: 2, height: 1, stride: 8, data: &id, premultiplied: false };
        let out = convert(&src, &CopyParams { origin: (0, 0), flip_y: false, size: (2, 1), dst_premultiplied: true }, F::Rgba8Unorm).unwrap();
        assert_eq!(out, vec![0, 0, 0, 0, 51, 51, 51, 51]);
    }
}
