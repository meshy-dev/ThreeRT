//! AVIF pictures, read as a browser reads them: the container and the colours by CrabbyAvif, the library browsers use
//! for it, and the AV1 frame by that library's own decoder. That one is Rust without unsafe code, so nothing but cargo
//! builds it, and it gives the pixels the format defines, bit for bit.
//!
//! It reads key frames only: a still picture, or an animation's first frame (which is all a texture or a canvas asks
//! for). A layered picture, whose later layers are not key frames, is an error here, not its first coarse layer.
use std::num::NonZeroU32;

use crabby_avif::decoder::{Decoder, ProgressiveState, Strictness, StrictnessFlag};
use crabby_avif::image::Image;
use crabby_avif::reformat::rgb;
use crabby_avif::utils::clap::CropRect;
use crabby_avif::utils::pixels::Pixels;
use image::{imageops, RgbaImage};

/// A browser's number too. It decodes several pictures at once, each with few threads, whatever their sizes.
const THREADS: u32 = 2;

pub fn is_avif(bytes: &[u8]) -> bool {
    Decoder::peek_compatible_file_type(bytes)
}

/// Premultiplied RGBA8, cropped, turned and mirrored as the file asks.
pub fn decode(bytes: &[u8]) -> Result<RgbaImage, String> {
    let failed = |e| format!("decode AVIF: {e}");
    let mut decoder = Decoder::default();
    let settings = &mut decoder.settings;
    settings.max_threads = THREADS;
    settings.image_dimension_limit = NonZeroU32::new(super::portable::MAX_SIDE);
    settings.image_size_limit = NonZeroU32::new(super::portable::MAX_PIXELS);
    settings.ignore_exif = true;
    settings.ignore_xmp = true;
    // What browsers let pass: files of older writers leave `pixi` out, and a bad `clap` shows the whole picture.
    settings.strictness = Strictness::SpecificExclude(vec![StrictnessFlag::PixiRequired, StrictnessFlag::ClapValid]);
    decoder.set_io_vec(bytes.to_vec());
    decoder.parse().map_err(failed)?;
    if decoder.image().is_some_and(|i| !matches!(i.progressive_state, ProgressiveState::Unavailable)) {
        return Err("decode AVIF: layered pictures are not supported".into());
    }
    decoder.next_image().map_err(failed)?;
    let image = decoder.image().ok_or("decode AVIF: no picture")?;

    let mut out = rgb::Image::create_from_yuv(image);
    out.depth = 8;
    out.format = rgb::Format::Rgba;
    out.premultiply_alpha = true;
    out.max_threads = THREADS as i32;
    out.allocate().map_err(failed)?;
    out.convert_from_yuv(image).map_err(failed)?;
    let Some(Pixels::Buffer(pixels)) = out.pixels else { return Err("decode AVIF: no pixels".into()) };
    let picture = RgbaImage::from_raw(image.width, image.height, pixels).ok_or("decode AVIF: too few pixels")?;
    Ok(placed(picture, image))
}

/// The format's order: the crop, then the turn (counterclockwise), then the mirror.
fn placed(mut picture: RgbaImage, image: &Image) -> RgbaImage {
    // Browsers take a crop from the top left corner only. Any other would hide pixels the file still has.
    let crop = image.clap.as_ref().and_then(|clap| CropRect::create_from(clap, image.width, image.height, image.yuv_format).ok());
    if let Some(crop) = crop.filter(|c| (c.x, c.y) == (0, 0)) {
        picture = imageops::crop_imm(&picture, 0, 0, crop.width, crop.height).to_image();
    }
    picture = match image.irot_angle {
        Some(1) => imageops::rotate270(&picture),
        Some(2) => imageops::rotate180(&picture),
        Some(3) => imageops::rotate90(&picture),
        _ => picture,
    };
    match image.imir_axis {
        Some(0) => imageops::flip_vertical_in_place(&mut picture),
        Some(1) => imageops::flip_horizontal_in_place(&mut picture),
        _ => {}
    }
    picture
}
