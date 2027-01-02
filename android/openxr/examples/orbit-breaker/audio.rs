//! AAudio output for Orbit Breaker. Only an atomic event mask crosses from
//! the XR thread to the audio callback. All samples are synthesized at startup.
use std::f32::consts::TAU;
use std::sync::atomic::{AtomicU32, Ordering};

const RATE: usize = 48000;
const COUNT: usize = 8;
static EVENTS: AtomicU32 = AtomicU32::new(0);
pub fn play(id: i32) {
    if (0..COUNT as i32).contains(&id) {
        EVENTS.fetch_or(1 << id, Ordering::Relaxed);
    }
}
fn synth(id: usize) -> Vec<f32> {
    let duration = [0.14, 0.14, 0.24, 0.95, 0.38, 0.32, 0.86, 0.14][id];
    let mut seed = 193u32;
    let mut filtered = 0.0;
    let mut phase = 0.0f32;
    let mut phase2 = 0.0f32;
    let mut samples = Vec::new();
    for n in 0..(duration * RATE as f32) as usize {
        let t = n as f32 / RATE as f32;
        let u = t / duration;
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let noise = seed as f32 / 2147483648. - 1.;
        filtered += 0.14 * (noise - filtered);
        let (freq, harmonic, body, air, decay) = match id {
            // Two distinct descending lasers and a centered head-aim shot.
            0 | 1 | 7 => (
                185. + [830., 1010., 900.][id.min(2)] * (-33. * t).exp(),
                2.03,
                0.15,
                0.04,
                4.6,
            ),
            2 => (320. + 1200. * (-70. * t).exp(), 3.2, 0.21, 0.45, 5.8), // crystalline impact
            3 => (51. + 175. * (-13. * t).exp(), 1.52, 0.39, 0.48, 3.8),  // expanding pulse
            4 => (128. + 120. * (-12. * t).exp(), 1.12, 0.24, 0.40, 4.0), // shield strike
            5 => (760. + 580. * u, 1.5, 0.11, 0.0, 3.7),                  // charged
            _ => (65. + 220. * (1. - u).powi(3), 1.07, 0.28, 0.17, 2.6),  // shield collapse
        };
        phase += TAU * freq / RATE as f32;
        phase2 += TAU * freq * harmonic / RATE as f32;
        let attack = (t / 0.002).min(1.);
        let env = attack * (-decay * u).exp() * ((1. - u) * 18.).min(1.);
        let texture = if id == 2 {
            noise * 0.5 + filtered
        } else {
            filtered
        };
        samples.push(env * (body * (phase.sin() + 0.38 * phase2.sin()) + air * texture));
    }
    samples
}
struct Mixer {
    samples: [Vec<f32>; COUNT],
    cursor: [usize; COUNT],
}
impl Mixer {
    fn new() -> Self {
        Self {
            samples: std::array::from_fn(synth),
            cursor: [usize::MAX; COUNT],
        }
    }
    fn render(&mut self, out: &mut [f32], events: u32) {
        out.fill(0.);
        for (i, sound) in self.samples.iter().enumerate() {
            let cursor = &mut self.cursor[i];
            if events & (1 << i) != 0 {
                *cursor = 0;
            }
            if *cursor >= sound.len() {
                continue;
            }
            let (l, r) = match i {
                0 => (1., 0.45),
                1 => (0.45, 1.),
                _ => (0.8, 0.8),
            };
            for (frame, &v) in out.chunks_exact_mut(2).zip(&sound[*cursor..]) {
                frame[0] += v * l;
                frame[1] += v * r;
                *cursor += 1;
            }
        }
        for v in out {
            *v /= 1. + v.abs();
        }
    }
}

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use std::ffi::c_void;
    type Ptr = *mut c_void;
    #[link(name = "aaudio")]
    unsafe extern "C" {
        fn AAudio_createStreamBuilder(b: *mut Ptr) -> i32;
        fn AAudioStreamBuilder_delete(b: Ptr) -> i32;
        fn AAudioStreamBuilder_setFormat(b: Ptr, format: i32);
        fn AAudioStreamBuilder_setUsage(b: Ptr, usage: i32);
        fn AAudioStreamBuilder_setPerformanceMode(b: Ptr, mode: i32);
        fn AAudioStreamBuilder_setChannelCount(b: Ptr, count: i32);
        fn AAudioStreamBuilder_setSampleRate(b: Ptr, hz: i32);
        fn AAudioStreamBuilder_setDataCallback(
            b: Ptr,
            cb: unsafe extern "C" fn(Ptr, Ptr, Ptr, i32) -> i32,
            user: Ptr,
        );
        fn AAudioStreamBuilder_openStream(b: Ptr, s: *mut Ptr) -> i32;
        fn AAudioStream_requestStart(s: Ptr) -> i32;
        fn AAudioStream_close(s: Ptr) -> i32;
    }
    unsafe extern "C" fn callback(_: Ptr, data: Ptr, out: Ptr, frames: i32) -> i32 {
        // AAudio serializes callbacks on a stream and supplies interleaved stereo floats.
        unsafe {
            let buffer = std::slice::from_raw_parts_mut(out.cast::<f32>(), frames as usize * 2);
            (*data.cast::<Mixer>()).render(buffer, EVENTS.swap(0, Ordering::Relaxed));
        }
        0
    }
    pub struct Output {
        stream: Ptr,
        mixer: *mut Mixer,
    }
    impl Output {
        pub fn start() -> Result<Self, i32> {
            let mut b = std::ptr::null_mut();
            let mut stream = std::ptr::null_mut();
            EVENTS.store(0, Ordering::Relaxed);
            unsafe {
                let result = AAudio_createStreamBuilder(&mut b);
                if result != 0 {
                    return Err(result);
                }
                let mixer = Box::into_raw(Box::new(Mixer::new()));
                AAudioStreamBuilder_setUsage(b, 14); // GAME
                AAudioStreamBuilder_setPerformanceMode(b, 12); // LOW_LATENCY
                AAudioStreamBuilder_setFormat(b, 2); // PCM_FLOAT
                AAudioStreamBuilder_setSampleRate(b, RATE as i32);
                AAudioStreamBuilder_setChannelCount(b, 2);
                AAudioStreamBuilder_setDataCallback(b, callback, mixer.cast());
                let code = AAudioStreamBuilder_openStream(b, &mut stream);
                AAudioStreamBuilder_delete(b);
                if code != 0 {
                    drop(Box::from_raw(mixer));
                    return Err(code);
                }
                let output = Self { stream, mixer };
                let code = AAudioStream_requestStart(stream);
                if code != 0 {
                    return Err(code);
                }
                Ok(output)
            }
        }
    }
    impl Drop for Output {
        fn drop(&mut self) {
            // Close joins the callback before releasing its private mixer.
            unsafe {
                if AAudioStream_close(self.stream) == 0 {
                    drop(Box::from_raw(self.mixer))
                }
            }
        }
    }
}
#[cfg(target_os = "android")]
pub use android::Output;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stereo_mix_and_decay() {
        let mut mixer = Mixer::new();
        let mut buffer = vec![0f32; RATE * 2];
        for i in 0..COUNT {
            play(i as i32);
            mixer.render(&mut buffer, EVENTS.swap(0, Ordering::Relaxed));
            let power = |side| {
                buffer
                    .iter()
                    .skip(side)
                    .step_by(2)
                    .map(|x| x * x)
                    .sum::<f32>()
            };
            assert!(power(0) > 0.1 && power(1) > 0.1);
            if i < 2 {
                assert!(power(i) > 3. * power(1 - i))
            }
            assert!(buffer[RATE * 2 - 100..].iter().all(|v| *v == 0.));
        }
        mixer.render(&mut buffer, 255);
        assert!(buffer.iter().all(|v| v.is_finite() && v.abs() < 1.));
        mixer.render(&mut buffer, 0);
        assert!(buffer.iter().all(|v| *v == 0.));
    }
}
