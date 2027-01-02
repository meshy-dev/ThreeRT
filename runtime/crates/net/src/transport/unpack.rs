//! `DecompressionStream` of a page, the same on every system.

use std::io::Read;

use flate2::bufread::{DeflateDecoder, GzDecoder, ZlibDecoder};

/// What `DecompressionStream` makes of `data`, by the rules of the Compression Standard: one stream, whole, with the right
/// checksum and nothing after it. (A `Content-Encoding` is taken less strictly, as browsers do.)
pub fn unpack(format: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut rest = data;
    let read = match format {
        "gzip" => GzDecoder::new(&mut rest).read_to_end(&mut out),
        "deflate" => ZlibDecoder::new(&mut rest).read_to_end(&mut out),
        "deflate-raw" => DeflateDecoder::new(&mut rest).read_to_end(&mut out),
        _ => return Err(format!("Unsupported compression format: '{format}'")),
    };
    read.map_err(|e| format!("The compressed data was not valid: {e}"))?;
    if !rest.is_empty() {
        return Err("Junk found after end of compressed data".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stream_is_unpacked_whole_or_not_at_all() {
        use flate2::{Compression, write::{DeflateEncoder, GzEncoder, ZlibEncoder}};
        use std::io::Write;
        let data: Vec<u8> = (0..200_000u32).map(|i| (i.wrapping_mul(i) >> 7) as u8).collect();
        let level = Compression::default();
        let mut gzip = GzEncoder::new(Vec::new(), level);
        gzip.write_all(&data).unwrap();
        let mut zlib = ZlibEncoder::new(Vec::new(), level);
        zlib.write_all(&data).unwrap();
        let mut raw = DeflateEncoder::new(Vec::new(), level);
        raw.write_all(&data).unwrap();
        // How many bytes at the end are the checksum.
        for (format, packed, sum) in
            [("gzip", gzip.finish().unwrap(), 8), ("deflate", zlib.finish().unwrap(), 4), ("deflate-raw", raw.finish().unwrap(), 0)]
        {
            assert!(unpack(format, &packed).unwrap() == data, "{format}");
            let end = packed.len();
            for cut in [0, 1, end / 2, end - 1] {
                assert!(unpack(format, &packed[..cut]).is_err(), "{format}: {cut} of {end} bytes");
            }
            for at in end - sum..end {
                let mut wrong = packed.clone();
                wrong[at] ^= 1;
                assert!(unpack(format, &wrong).is_err(), "{format}: checksum");
            }
            assert!(unpack(format, &[&packed[..], &[0]].concat()).is_err(), "{format}: a byte after it");
            assert!(unpack(format, &packed.repeat(2)).is_err(), "{format}: a second stream");
        }
        assert!(unpack("br", &[]).unwrap_err().contains("'br'"));
    }
}
