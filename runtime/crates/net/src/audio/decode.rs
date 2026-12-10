//! `decodeAudioData`: encoded bytes → planar f32 at the context's rate. Runs on a worker thread.
//!
//! WAV (PCM 8/16/24/32-bit and 32/64-bit float, plain or WAVE_FORMAT_EXTENSIBLE) is parsed here
//! on every platform. On macOS everything else Core Audio reads (MP3, AAC/M4A/ADTS, ALAC, AIFF,
//! CAF, FLAC, Opus in CAF, ...) goes through AudioToolbox from memory (`AudioFileOpenWithCallbacks`
//! and `ExtAudioFileWrapAudioFileID`), as does a WAV in a format the parser does not take
//! (µ-law, ADPCM). The result is resampled to the context's rate with `dsp::resample`.

use super::BufData;
use super::dsp::resample;

/// The most channels an AudioBuffer may have.
const MAX_CHANNELS: usize = 32;

/// Decode `bytes` and bring them to `rate` Hz.
pub fn decode(bytes: &[u8], rate: f64) -> Result<BufData, String> {
    let (src_rate, channels) = decode_native_rate(bytes)?;
    let channels: Vec<Vec<f32>> = if (src_rate - rate).abs() < 1e-9 { channels } else { channels.iter().map(|c| resample(c, src_rate, rate)).collect() };
    let len = channels.first().map_or(0, Vec::len);
    if len == 0 {
        return Err("the file has no audio frames".into());
    }
    Ok(BufData { rate, len, channels })
}

/// Decode at the file's own rate: (rate, channels).
pub fn decode_native_rate(bytes: &[u8]) -> Result<(f64, Vec<Vec<f32>>), String> {
    match wav(bytes) {
        Some(Ok(d)) => return Ok(d),
        Some(Err(e)) => {
            #[cfg(target_os = "macos")]
            if let Ok(d) = coreaudio::decode(bytes) {
                return Ok(d);
            }
            return Err(e);
        }
        None => {}
    }
    #[cfg(target_os = "macos")]
    {
        coreaudio::decode(bytes)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("unsupported audio format (this platform decodes WAV only)".into())
    }
}

fn u16le(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn u32le(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

/// A RIFF/WAVE file: `None` when `b` is not one, `Some(Err)` when it is one this parser cannot read.
pub fn wav(b: &[u8]) -> Option<Result<(f64, Vec<Vec<f32>>), String>> {
    if b.len() < 12 || &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" {
        return None;
    }
    Some(wav_body(b))
}

fn wav_body(b: &[u8]) -> Result<(f64, Vec<Vec<f32>>), String> {
    let mut at = 12;
    let mut fmt: Option<(u16, usize, u32, usize, usize)> = None; // format, channels, rate, block align, bits
    while at + 8 <= b.len() {
        let id = &b[at..at + 4];
        let size = u32le(b, at + 4) as usize;
        let body = at + 8;
        // a data chunk of unknown size (streamed) runs to the end of the file
        let end = body.saturating_add(size).min(b.len());
        match id {
            b"fmt " => {
                if end - body < 16 {
                    return Err("WAV: short fmt chunk".into());
                }
                let mut format = u16le(b, body);
                let channels = u16le(b, body + 2) as usize;
                let rate = u32le(b, body + 4);
                let align = u16le(b, body + 12) as usize;
                let bits = u16le(b, body + 14) as usize;
                if format == 0xFFFE && end - body >= 26 {
                    format = u16le(b, body + 24); // the sub-format GUID starts with the format tag
                }
                fmt = Some((format, channels, rate, align, bits));
            }
            b"data" => {
                let Some((format, channels, rate, align, bits)) = fmt else { return Err("WAV: data before fmt".into()) };
                if channels == 0 || channels > MAX_CHANNELS {
                    return Err(format!("WAV: {channels} channels"));
                }
                if rate == 0 {
                    return Err("WAV: sample rate 0".into());
                }
                let bytes = bits.div_ceil(8);
                let read: fn(&[u8]) -> f32 = match (format, bits) {
                    (1, 8) => |s| (s[0] as f32 - 128.0) / 128.0,
                    (1, 16) => |s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0,
                    (1, 24) => |s| (i32::from_le_bytes([0, s[0], s[1], s[2]]) >> 8) as f32 / 8_388_608.0,
                    (1, 32) => |s| (i32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f64 / 2_147_483_648.0) as f32,
                    (3, 32) => |s| f32::from_le_bytes([s[0], s[1], s[2], s[3]]),
                    (3, 64) => |s| f64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]) as f32,
                    _ => return Err(format!("WAV: format {format} at {bits} bits")),
                };
                let align = align.max(bytes * channels);
                let data = &b[body..end];
                let frames = data.len() / align;
                let mut out = vec![Vec::with_capacity(frames); channels];
                for f in data.chunks_exact(align) {
                    for (c, o) in out.iter_mut().enumerate() {
                        o.push(read(&f[c * bytes..]));
                    }
                }
                return Ok((rate as f64, out));
            }
            _ => {}
        }
        at = body.saturating_add(size).saturating_add(size & 1);
    }
    Err("WAV: no data chunk".into())
}

#[cfg(target_os = "macos")]
pub mod coreaudio {
    //! AudioToolbox decoding from memory.
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Default)]
    struct StreamDescription {
        rate: f64,
        format: u32,
        flags: u32,
        bytes_per_packet: u32,
        frames_per_packet: u32,
        bytes_per_frame: u32,
        channels: u32,
        bits: u32,
        reserved: u32,
    }
    #[repr(C)]
    struct Buffer {
        channels: u32,
        size: u32,
        data: *mut c_void,
    }
    #[repr(C)]
    struct BufferList {
        count: u32,
        buffers: [Buffer; 1],
    }

    type ReadProc = unsafe extern "C" fn(*mut c_void, i64, u32, *mut c_void, *mut u32) -> i32;
    type GetSizeProc = unsafe extern "C" fn(*mut c_void) -> i64;

    #[link(name = "AudioToolbox", kind = "framework")]
    unsafe extern "C" {
        fn AudioFileOpenWithCallbacks(client: *mut c_void, read: ReadProc, write: *const c_void, get_size: GetSizeProc, set_size: *const c_void, hint: u32, out: *mut *mut c_void) -> i32;
        fn AudioFileClose(file: *mut c_void) -> i32;
        fn ExtAudioFileWrapAudioFileID(file: *mut c_void, for_writing: u8, out: *mut *mut c_void) -> i32;
        fn ExtAudioFileGetProperty(f: *mut c_void, id: u32, size: *mut u32, data: *mut c_void) -> i32;
        fn ExtAudioFileSetProperty(f: *mut c_void, id: u32, size: u32, data: *const c_void) -> i32;
        fn ExtAudioFileRead(f: *mut c_void, frames: *mut u32, data: *mut BufferList) -> i32;
        fn ExtAudioFileDispose(f: *mut c_void) -> i32;
    }

    const fn fourcc(s: &[u8; 4]) -> u32 {
        (s[0] as u32) << 24 | (s[1] as u32) << 16 | (s[2] as u32) << 8 | s[3] as u32
    }

    struct Source<'a>(&'a [u8]);

    unsafe extern "C" fn read(client: *mut c_void, pos: i64, count: u32, buf: *mut c_void, actual: *mut u32) -> i32 {
        unsafe {
            let src = &*(client as *const Source);
            let len = src.0.len() as i64;
            let start = pos.clamp(0, len) as usize;
            let n = (count as usize).min(src.0.len() - start);
            std::ptr::copy_nonoverlapping(src.0.as_ptr().add(start), buf.cast::<u8>(), n);
            *actual = n as u32;
        }
        0
    }

    unsafe extern "C" fn size(client: *mut c_void) -> i64 {
        let src = unsafe { &*(client as *const Source) };
        src.0.len() as i64
    }

    /// File type hints from the first bytes; AudioFile also sniffs on its own (hint 0).
    fn hints(b: &[u8]) -> Vec<u32> {
        let mut h = Vec::new();
        let starts = |m: &[u8]| b.starts_with(m);
        if starts(b"ID3") {
            h.push(fourcc(b"MPG3"));
        } else if b.len() > 2 && b[0] == 0xFF && b[1] & 0xE0 == 0xE0 {
            // MPEG audio sync: layer bits 00 are ADTS AAC
            h.push(if b[1] & 0x06 == 0 { fourcc(b"adts") } else { fourcc(b"MPG3") });
        } else if b.len() > 8 && &b[4..8] == b"ftyp" {
            h.extend([fourcc(b"m4af"), fourcc(b"mp4f")]);
        } else if starts(b"fLaC") {
            h.push(fourcc(b"flac"));
        } else if starts(b"caff") {
            h.push(fourcc(b"caff"));
        } else if starts(b"FORM") && b.len() > 12 {
            h.push(if &b[8..12] == b"AIFC" { fourcc(b"AIFC") } else { fourcc(b"AIFF") });
        } else if starts(b"RIFF") {
            h.push(fourcc(b"WAVE"));
        } else if starts(b"#!AMR") {
            h.push(fourcc(b"amrf"));
        }
        h.push(0);
        h
    }

    /// Decode with AudioToolbox: (rate, channels) at the file's rate.
    pub fn decode(bytes: &[u8]) -> Result<(f64, Vec<Vec<f32>>), String> {
        let src = Source(bytes);
        let client = &src as *const Source as *mut c_void;
        let mut file: *mut c_void = std::ptr::null_mut();
        let mut status = -1;
        for hint in hints(bytes) {
            status = unsafe { AudioFileOpenWithCallbacks(client, read, std::ptr::null(), size, std::ptr::null(), hint, &mut file) };
            if status == 0 {
                break;
            }
        }
        if status != 0 || file.is_null() {
            return Err(format!("unsupported or damaged audio file (AudioFile error {})", fourcc_or_num(status)));
        }
        let mut ext: *mut c_void = std::ptr::null_mut();
        let result = (|| unsafe {
            let st = ExtAudioFileWrapAudioFileID(file, 0, &mut ext);
            if st != 0 {
                return Err(format!("ExtAudioFile error {}", fourcc_or_num(st)));
            }
            let mut fmt = StreamDescription::default();
            let mut sz = size_of::<StreamDescription>() as u32;
            let st = ExtAudioFileGetProperty(ext, fourcc(b"ffmt"), &mut sz, (&mut fmt as *mut StreamDescription).cast());
            if st != 0 {
                return Err(format!("ExtAudioFile format error {}", fourcc_or_num(st)));
            }
            let channels = fmt.channels as usize;
            if channels == 0 || channels > super::MAX_CHANNELS || !(fmt.rate > 0.0) {
                return Err(format!("unsupported audio layout ({channels} channels at {} Hz)", fmt.rate));
            }
            // interleaved float32 at the file's rate
            let client_fmt = StreamDescription {
                rate: fmt.rate,
                format: fourcc(b"lpcm"),
                flags: 1 | 8, // float, packed
                bytes_per_packet: 4 * channels as u32,
                frames_per_packet: 1,
                bytes_per_frame: 4 * channels as u32,
                channels: channels as u32,
                bits: 32,
                reserved: 0,
            };
            let st = ExtAudioFileSetProperty(ext, fourcc(b"cfmt"), size_of::<StreamDescription>() as u32, (&client_fmt as *const StreamDescription).cast());
            if st != 0 {
                return Err(format!("ExtAudioFile client format error {}", fourcc_or_num(st)));
            }
            let mut total: i64 = 0;
            let mut sz = 8u32;
            let _ = ExtAudioFileGetProperty(ext, fourcc(b"#frm"), &mut sz, (&mut total as *mut i64).cast());
            let mut out: Vec<Vec<f32>> = vec![Vec::with_capacity(total.clamp(0, 1 << 28) as usize); channels];
            const CHUNK: usize = 8192;
            let mut tmp = vec![0f32; CHUNK * channels];
            loop {
                let mut frames = CHUNK as u32;
                let mut list = BufferList { count: 1, buffers: [Buffer { channels: channels as u32, size: (tmp.len() * 4) as u32, data: tmp.as_mut_ptr().cast() }] };
                let st = ExtAudioFileRead(ext, &mut frames, &mut list);
                if st != 0 {
                    if out[0].is_empty() {
                        return Err(format!("decode error {}", fourcc_or_num(st)));
                    }
                    break; // keep what decoded before a damaged tail
                }
                if frames == 0 {
                    break;
                }
                for f in tmp[..frames as usize * channels].chunks_exact(channels) {
                    for (o, s) in out.iter_mut().zip(f) {
                        o.push(*s);
                    }
                }
            }
            Ok((fmt.rate, out))
        })();
        unsafe {
            if !ext.is_null() {
                ExtAudioFileDispose(ext);
            }
            AudioFileClose(file);
        }
        result
    }

    fn fourcc_or_num(st: i32) -> String {
        let b = (st as u32).to_be_bytes();
        if b.iter().all(|c| c.is_ascii_graphic() || *c == b' ') { format!("'{}'", String::from_utf8_lossy(&b)) } else { st.to_string() }
    }
}

/// A 16-bit PCM or 32-bit float WAV of planar channels (tests, and the hosts' capture hooks).
pub fn encode_wav(rate: u32, channels: &[Vec<f32>], float: bool) -> Vec<u8> {
    let nch = channels.len().max(1);
    let frames = channels.first().map_or(0, Vec::len);
    let bytes = if float { 4 } else { 2 };
    let data_len = frames * nch * bytes;
    let mut w = Vec::with_capacity(44 + data_len);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + data_len as u32).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&(if float { 3u16 } else { 1u16 }).to_le_bytes());
    w.extend_from_slice(&(nch as u16).to_le_bytes());
    w.extend_from_slice(&rate.to_le_bytes());
    w.extend_from_slice(&(rate * (nch * bytes) as u32).to_le_bytes());
    w.extend_from_slice(&((nch * bytes) as u16).to_le_bytes());
    w.extend_from_slice(&((bytes * 8) as u16).to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&(data_len as u32).to_le_bytes());
    for f in 0..frames {
        for c in channels {
            let s = c[f];
            if float {
                w.extend_from_slice(&s.to_le_bytes());
            } else {
                w.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes());
            }
        }
    }
    w
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(n: usize, f: f32, rate: f32) -> Vec<f32> {
        (0..n).map(|i| 0.5 * (std::f32::consts::TAU * f * i as f32 / rate).sin()).collect()
    }

    /// A WAV with a given sample format, written by hand.
    fn wav_with(format: u16, bits: u16, extensible: bool, rate: u32, chans: &[Vec<f32>]) -> Vec<u8> {
        let nch = chans.len();
        let bytes = (bits / 8) as usize;
        let mut data = Vec::new();
        for f in 0..chans[0].len() {
            for c in chans {
                let s = c[f] as f64;
                match (format, bits) {
                    (1, 8) => data.push(((s * 128.0).round() + 128.0).clamp(0.0, 255.0) as u8),
                    (1, 16) => data.extend_from_slice(&((s * 32767.0).round() as i16).to_le_bytes()),
                    (1, 24) => data.extend_from_slice(&((s * 8_388_607.0).round() as i32).to_le_bytes()[..3]),
                    (1, 32) => data.extend_from_slice(&((s * 2_147_483_647.0).round() as i32).to_le_bytes()),
                    (3, 32) => data.extend_from_slice(&(s as f32).to_le_bytes()),
                    (3, 64) => data.extend_from_slice(&s.to_le_bytes()),
                    _ => unreachable!(),
                }
            }
        }
        let mut fmt = Vec::new();
        fmt.extend_from_slice(&(if extensible { 0xFFFEu16 } else { format }).to_le_bytes());
        fmt.extend_from_slice(&(nch as u16).to_le_bytes());
        fmt.extend_from_slice(&rate.to_le_bytes());
        fmt.extend_from_slice(&(rate * (nch * bytes) as u32).to_le_bytes());
        fmt.extend_from_slice(&((nch * bytes) as u16).to_le_bytes());
        fmt.extend_from_slice(&bits.to_le_bytes());
        if extensible {
            fmt.extend_from_slice(&22u16.to_le_bytes());
            fmt.extend_from_slice(&bits.to_le_bytes());
            fmt.extend_from_slice(&3u32.to_le_bytes());
            fmt.extend_from_slice(&format.to_le_bytes());
            fmt.extend_from_slice(&[0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71]);
        }
        let mut w = Vec::new();
        w.extend_from_slice(b"RIFF");
        w.extend_from_slice(&((4 + 8 + fmt.len() + 8 + 6 + 8 + data.len()) as u32).to_le_bytes());
        w.extend_from_slice(b"WAVEfmt ");
        w.extend_from_slice(&(fmt.len() as u32).to_le_bytes());
        w.extend_from_slice(&fmt);
        // an odd-sized chunk to skip, padded
        w.extend_from_slice(b"LIST");
        w.extend_from_slice(&5u32.to_le_bytes());
        w.extend_from_slice(b"abcde\0");
        w.extend_from_slice(b"data");
        w.extend_from_slice(&(data.len() as u32).to_le_bytes());
        w.extend_from_slice(&data);
        w
    }

    #[test]
    fn wav_formats() {
        let l = tone(1000, 440.0, 48000.0);
        let r = tone(1000, 660.0, 48000.0);
        for (format, bits, tol) in [(1u16, 8u16, 1.0 / 64.0), (1, 16, 1e-4), (1, 24, 1e-6), (1, 32, 1e-6), (3, 32, 0.0), (3, 64, 1e-7)] {
            for ext in [false, true] {
                let bytes = wav_with(format, bits, ext, 48000, &[l.clone(), r.clone()]);
                let (rate, ch) = wav(&bytes).unwrap().unwrap();
                assert_eq!(rate, 48000.0);
                assert_eq!(ch.len(), 2);
                assert_eq!(ch[0].len(), 1000);
                let err = ch[0].iter().zip(&l).chain(ch[1].iter().zip(&r)).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
                assert!(err <= tol, "format {format}/{bits} ext {ext}: {err}");
            }
        }
        assert!(wav(b"not a wav").is_none());
        assert!(wav(&wav_with(1, 16, false, 0, &[l.clone()])).unwrap().is_err());
    }

    #[test]
    fn decode_resamples() {
        let x = tone(22050, 1000.0, 44100.0);
        let d = decode(&encode_wav(44100, &[x.clone(), x], true), 48000.0).unwrap();
        assert_eq!(d.rate, 48000.0);
        assert_eq!(d.channels.len(), 2);
        assert_eq!(d.len, 24000);
        let want = tone(24000, 1000.0, 48000.0);
        let err = d.channels[1][300..23700].iter().zip(&want[300..]).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
        assert!(err < 2e-3, "{err}");
        assert!(decode(b"garbage that is no audio file at all", 48000.0).is_err());
    }

    /// AIFF (big-endian PCM) and a WAV forced through AudioToolbox, from memory.
    #[cfg(target_os = "macos")]
    #[test]
    fn coreaudio_from_memory() {
        let x = tone(4800, 440.0, 48000.0);
        let (rate, ch) = coreaudio::decode(&encode_wav(48000, &[x.clone()], false)).unwrap();
        assert_eq!((rate, ch.len(), ch[0].len()), (48000.0, 1, 4800));
        assert!(ch[0].iter().zip(&x).all(|(a, b)| (a - b).abs() < 1e-4));

        // AIFF: FORM/AIFF, COMM (channels, frames, bits, 80-bit rate), SSND
        let mut comm = Vec::new();
        comm.extend_from_slice(&2u16.to_be_bytes());
        comm.extend_from_slice(&4800u32.to_be_bytes());
        comm.extend_from_slice(&16u16.to_be_bytes());
        comm.extend_from_slice(&[0x40, 0x0E, 0xBB, 0x80, 0, 0, 0, 0, 0, 0]); // 48000 as an 80-bit float
        let mut ssnd = vec![0u8; 8];
        for s in &x {
            let v = ((s * 32767.0).round() as i16).to_be_bytes();
            ssnd.extend_from_slice(&v);
            ssnd.extend_from_slice(&(-(s * 32767.0).round() as i16).to_be_bytes());
        }
        let mut aiff = b"FORM\0\0\0\0AIFF".to_vec();
        aiff.extend_from_slice(b"COMM");
        aiff.extend_from_slice(&(comm.len() as u32).to_be_bytes());
        aiff.extend_from_slice(&comm);
        aiff.extend_from_slice(b"SSND");
        aiff.extend_from_slice(&(ssnd.len() as u32).to_be_bytes());
        aiff.extend_from_slice(&ssnd);
        let n = (aiff.len() - 8) as u32;
        aiff[4..8].copy_from_slice(&n.to_be_bytes());
        let d = decode(&aiff, 44100.0).unwrap();
        assert_eq!(d.channels.len(), 2);
        assert_eq!(d.len, 4410);
        let peak = d.channels[1][100..4300].iter().fold(0f32, |a, s| a.max(s.abs()));
        assert!((peak - 0.5).abs() < 0.01, "{peak}");
        assert!(d.channels[0][1000] + d.channels[1][1000] < 1e-3);

        assert!(coreaudio::decode(b"definitely not audio, just some text bytes").is_err());
    }
}
