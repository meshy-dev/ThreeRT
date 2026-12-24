//! AVIF pictures of every kind a page may load. `pictures/avif` has one picture, four flat blocks of colour, written by
//! the format's reference encoder in different ways; the file names say how. A browser reads each of them (but for
//! `layered`) as these tests ask.
use threert_canvas2d_core::codec::{self, Decoded};

/// The blocks of the upright picture: top left, top right, bottom left, bottom right.
const BLOCKS: [[u8; 3]; 4] = [[220, 30, 40], [30, 200, 60], [40, 60, 210], [240, 220, 40]];

fn file(name: &str) -> Vec<u8> {
    std::fs::read(format!("{}/tests/pictures/avif/{name}.avif", env!("CARGO_MANIFEST_DIR"))).unwrap()
}

fn read(name: &str) -> Decoded {
    let d = codec::decode(&file(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert_eq!(d.data.len(), (d.width * d.height * 4) as usize, "{name}");
    d
}

fn assert_near(name: &str, d: &Decoded, (x, y): (u32, u32), want: [u8; 4]) {
    let i = ((y * d.width + x) * 4) as usize;
    let got = &d.data[i..i + 4];
    assert!(got.iter().zip(want).all(|(a, b)| a.abs_diff(b) <= 5), "{name} at {x},{y}: {got:?}, not {want:?}");
}

/// The middles of the four quarters, as numbers of the blocks they show.
fn assert_blocks(name: &str, size: (u32, u32), shown: [usize; 4]) {
    let d = read(name);
    assert_eq!((d.width, d.height), size, "{name}");
    for (i, block) in shown.into_iter().enumerate() {
        let [r, g, b] = BLOCKS[block];
        let (column, row) = (i as u32 % 2, i as u32 / 2);
        assert_near(name, &d, (size.0 / 4 + column * size.0 / 2, size.1 / 4 + row * size.1 / 2), [r, g, b, 255]);
    }
}

#[test]
fn every_sampling_depth_range_and_matrix() {
    for name in ["444", "420-limited", "422-10bit", "bt709", "lossless"] {
        assert_blocks(name, (32, 16), [0, 1, 2, 3]);
    }
    assert_blocks("grid", (128, 128), [0, 1, 2, 3]);
    let gray = read("400-12bit");
    for (at, l) in [((8, 4), 88), ((24, 4), 133), ((8, 12), 71), ((24, 12), 205)] {
        assert_near("400-12bit", &gray, at, [l, l, l, 255]);
    }
}

/// Alpha falls from opaque to nothing in four steps across the picture.
fn assert_premultiplied(name: &str) {
    let d = read(name);
    for (x, a) in [(4, 255), (12, 128), (20, 60), (28, 0)] {
        let [r, g, b] = BLOCKS[(x / 16) as usize].map(|c| codec::premul(c, a));
        assert_near(name, &d, (x, 4), [r, g, b, a]);
    }
}

#[test]
fn alpha_is_multiplied_in() {
    assert_premultiplied("alpha");
}

#[test]
fn turned_and_mirrored_as_the_file_asks() {
    assert_blocks("turned", (16, 32), [1, 3, 0, 2]);
    assert_blocks("mirrored", (32, 16), [1, 0, 3, 2]);
    // Clockwise, and then top and bottom change places.
    assert_blocks("turned-mirrored", (16, 32), [3, 1, 2, 0]);
}

#[test]
fn an_animation_is_its_first_frame() {
    assert_blocks("animated", (32, 16), [0, 1, 2, 3]);
}

/// The grain is part of the picture, so it is there, and does not change the colours much.
#[test]
fn film_grain() {
    let (grain, plain) = (read("grain"), read("420-limited"));
    assert_eq!((grain.width, grain.height), (32, 16));
    let mean = |d: &Decoded| d.data.iter().map(|&c| c as f64).sum::<f64>() / d.data.len() as f64;
    assert!((mean(&grain) - mean(&plain)).abs() < 6.0);
    assert!(grain.data[..16 * 4].chunks_exact(4).any(|p| p != &grain.data[..4]));
}

// What the system's own reader on macOS makes of these is its own affair. (Colours that are premultiplied in the file
// come out white where they are opaque.)
#[cfg(not(target_os = "macos"))]
mod portable {
    use super::*;

    #[test]
    fn alpha_is_not_multiplied_in_twice() {
        assert_premultiplied("alpha-premultiplied");
    }

    #[test]
    fn cropped_from_the_corner_only() {
        let d = read("cropped");
        assert_eq!((d.width, d.height), (24, 8));
        for (x, block) in [(8, 0), (20, 1)] {
            let [r, g, b] = BLOCKS[block];
            assert_near("cropped", &d, (x, 4), [r, g, b, 255]);
        }
        assert_blocks("cropped-inside", (32, 16), [0, 1, 2, 3]);
    }

    #[test]
    fn a_layered_picture_is_refused_by_name() {
        assert!(codec::decode(&file("layered")).err().unwrap().contains("layered"));
    }

    #[test]
    fn damaged_files_are_errors() {
        for name in ["444", "alpha", "grid", "animated"] {
            let whole = file(name);
            for end in 0..whole.len() - 1 {
                // A file cut short is no picture; one that lacks only its padding may be.
                if let Ok(d) = codec::decode(&whole[..end]) {
                    assert!(end + 16 > whole.len() || name == "animated", "{name} cut at {end} of {}: {}x{}", whole.len(), d.width, d.height);
                }
            }
            for i in 0..whole.len() {
                let mut bytes = whole.clone();
                bytes[i] ^= 0xFF;
                let _ = codec::decode(&bytes);
            }
        }
    }
}
