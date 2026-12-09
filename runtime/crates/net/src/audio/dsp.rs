//! The signal processing behind the Web Audio nodes, kept free of graph and thread concerns so the
//! render callback, `getFrequencyResponse` and the tests share one implementation:
//! the BiquadFilterNode's coefficients (the spec's Audio EQ Cookbook formulas), the
//! DynamicsCompressorNode's curve and envelope, the StereoPannerNode's equal-power law, and the
//! band-limited resampler `decodeAudioData` uses to bring a file to the context's rate.

use std::f64::consts::PI;

// ---------------------------------------------------------------- BiquadFilterNode

/// `BiquadFilterType`, in the order the page passes its index.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FilterType {
    Lowpass,
    Highpass,
    Bandpass,
    Lowshelf,
    Highshelf,
    Peaking,
    Notch,
    Allpass,
}

impl FilterType {
    pub fn from_index(i: u32) -> FilterType {
        match i {
            1 => FilterType::Highpass,
            2 => FilterType::Bandpass,
            3 => FilterType::Lowshelf,
            4 => FilterType::Highshelf,
            5 => FilterType::Peaking,
            6 => FilterType::Notch,
            7 => FilterType::Allpass,
            _ => FilterType::Lowpass,
        }
    }
}

/// Biquad coefficients normalised by a0: `[b0, b1, b2, a1, a2]`.
pub type Coefs = [f64; 5];

const PASS: Coefs = [1.0, 0.0, 0.0, 0.0, 0.0];
const ZERO: Coefs = [0.0, 0.0, 0.0, 0.0, 0.0];

fn norm(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Coefs {
    [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0]
}

/// Coefficients of a BiquadFilterNode (Web Audio §1.13.4). `frequency`, `q`, `gain` and `detune`
/// are the params' computed values. At the ends of the frequency range and for Q ≤ 0, where the
/// formulas divide by zero, the filter takes its limit there (as Chromium and Firefox do).
pub fn biquad_coefs(ty: FilterType, frequency: f64, q: f64, gain: f64, detune: f64, rate: f64) -> Coefs {
    let nyquist = rate / 2.0;
    let f0 = frequency * (detune / 1200.0).exp2();
    // normalised frequency, 1 = Nyquist
    let w = if f0.is_nan() { 0.0 } else { (f0 / nyquist).clamp(0.0, 1.0) };
    let a = 10f64.powf(gain / 40.0);
    let inner = w > 0.0 && w < 1.0;
    let w0 = PI * w;
    let (sin, cos) = w0.sin_cos();
    let alpha_q = sin / (2.0 * q);
    let alpha_qdb = sin / (2.0 * 10f64.powf(q / 20.0));
    // S = 1: alpha_S = sin(w0) / 2 * sqrt((A + 1/A)(1/S - 1) + 2)
    let alpha_s = sin / 2.0 * 2f64.sqrt();
    let sa = a.sqrt();
    match ty {
        FilterType::Lowpass => {
            if w >= 1.0 {
                PASS
            } else if w <= 0.0 {
                ZERO
            } else {
                norm((1.0 - cos) / 2.0, 1.0 - cos, (1.0 - cos) / 2.0, 1.0 + alpha_qdb, -2.0 * cos, 1.0 - alpha_qdb)
            }
        }
        FilterType::Highpass => {
            if w >= 1.0 {
                ZERO
            } else if w <= 0.0 {
                PASS
            } else {
                norm((1.0 + cos) / 2.0, -(1.0 + cos), (1.0 + cos) / 2.0, 1.0 + alpha_qdb, -2.0 * cos, 1.0 - alpha_qdb)
            }
        }
        FilterType::Bandpass => {
            if !inner {
                ZERO
            } else if q <= 0.0 {
                PASS
            } else {
                norm(alpha_q, 0.0, -alpha_q, 1.0 + alpha_q, -2.0 * cos, 1.0 - alpha_q)
            }
        }
        FilterType::Notch => {
            if !inner {
                PASS
            } else if q <= 0.0 {
                ZERO
            } else {
                norm(1.0, -2.0 * cos, 1.0, 1.0 + alpha_q, -2.0 * cos, 1.0 - alpha_q)
            }
        }
        FilterType::Allpass => {
            if !inner {
                PASS
            } else if q <= 0.0 {
                [-1.0, 0.0, 0.0, 0.0, 0.0]
            } else {
                norm(1.0 - alpha_q, -2.0 * cos, 1.0 + alpha_q, 1.0 + alpha_q, -2.0 * cos, 1.0 - alpha_q)
            }
        }
        FilterType::Peaking => {
            if !inner {
                PASS
            } else if q <= 0.0 {
                [a * a, 0.0, 0.0, 0.0, 0.0]
            } else {
                norm(1.0 + alpha_q * a, -2.0 * cos, 1.0 - alpha_q * a, 1.0 + alpha_q / a, -2.0 * cos, 1.0 - alpha_q / a)
            }
        }
        FilterType::Lowshelf => {
            if w >= 1.0 {
                [a * a, 0.0, 0.0, 0.0, 0.0]
            } else if w <= 0.0 {
                PASS
            } else {
                norm(
                    a * ((a + 1.0) - (a - 1.0) * cos + 2.0 * alpha_s * sa),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
                    a * ((a + 1.0) - (a - 1.0) * cos - 2.0 * alpha_s * sa),
                    (a + 1.0) + (a - 1.0) * cos + 2.0 * alpha_s * sa,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cos),
                    (a + 1.0) + (a - 1.0) * cos - 2.0 * alpha_s * sa,
                )
            }
        }
        FilterType::Highshelf => {
            if w >= 1.0 {
                PASS
            } else if w <= 0.0 {
                [a * a, 0.0, 0.0, 0.0, 0.0]
            } else {
                norm(
                    a * ((a + 1.0) + (a - 1.0) * cos + 2.0 * alpha_s * sa),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
                    a * ((a + 1.0) + (a - 1.0) * cos - 2.0 * alpha_s * sa),
                    (a + 1.0) - (a - 1.0) * cos + 2.0 * alpha_s * sa,
                    2.0 * ((a - 1.0) - (a + 1.0) * cos),
                    (a + 1.0) - (a - 1.0) * cos - 2.0 * alpha_s * sa,
                )
            }
        }
    }
}

/// Magnitude and phase of the filter at `f` Hz (`getFrequencyResponse`); NaN outside 0..Nyquist.
pub fn biquad_response(c: &Coefs, f: f64, rate: f64) -> (f64, f64) {
    let nyquist = rate / 2.0;
    if !(0.0..=nyquist).contains(&f) {
        return (f64::NAN, f64::NAN);
    }
    let w = PI * f / nyquist;
    // z^-1 = e^{-jw}
    let (s1, c1) = (-w).sin_cos();
    let (s2, c2) = (-2.0 * w).sin_cos();
    let (nr, ni) = (c[0] + c[1] * c1 + c[2] * c2, c[1] * s1 + c[2] * s2);
    let (dr, di) = (1.0 + c[3] * c1 + c[4] * c2, c[3] * s1 + c[4] * s2);
    let d2 = dr * dr + di * di;
    let (hr, hi) = ((nr * dr + ni * di) / d2, (ni * dr - nr * di) / d2);
    (hr.hypot(hi), hi.atan2(hr))
}

/// One channel of a direct-form-I biquad (f64 state, as the spec asks for in its note on precision).
#[derive(Clone, Copy, Default)]
pub struct BiquadState {
    x1: f64,
    x2: f64,
    y1: f64,
    y2: f64,
}

impl BiquadState {
    #[inline]
    pub fn tick(&mut self, c: &Coefs, x: f32) -> f32 {
        let x = x as f64;
        let y = c[0] * x + c[1] * self.x1 + c[2] * self.x2 - c[3] * self.y1 - c[4] * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = y;
        y as f32
    }
    /// Flush a decayed tail to zero so it never lingers in denormals.
    pub fn flush(&mut self) {
        if self.y1.abs() < 1e-30 && self.y2.abs() < 1e-30 && self.x1 == 0.0 && self.x2 == 0.0 {
            *self = BiquadState::default();
        }
    }
}

// ---------------------------------------------------------------- DynamicsCompressorNode

/// The compression curve (Web Audio §1.19.2), in dB: the identity up to `threshold`, a quadratic
/// soft knee from `threshold` to `threshold + knee` whose slope falls from 1 to 1/ratio, then a
/// line of slope 1/ratio. Continuous, monotonic and differentiable, as the spec requires.
#[derive(Clone, Copy, Debug)]
pub struct CompressorCurve {
    pub threshold: f32,
    pub knee: f32,
    pub ratio: f32,
}

impl CompressorCurve {
    pub fn db(&self, x: f32) -> f32 {
        let (t, k, r) = (self.threshold, self.knee, self.ratio);
        let s = 1.0 / r - 1.0;
        if x <= t {
            x
        } else if k > 0.0 && x < t + k {
            x + s * (x - t) * (x - t) / (2.0 * k)
        } else {
            t + k + s * k / 2.0 + (x - t - k) / r
        }
    }
    /// The curve on a linear amplitude.
    pub fn linear(&self, x: f32) -> f32 {
        db_to_linear(self.db(linear_to_db(x)))
    }
    /// The makeup gain: (1 / curve(1.0)) ^ 0.6.
    pub fn makeup(&self) -> f32 {
        (1.0 / self.linear(1.0)).powf(0.6)
    }
}

pub fn linear_to_db(v: f32) -> f32 {
    if v <= 0.0 { -1000.0 } else { 20.0 * v.log10() }
}

pub fn db_to_linear(v: f32) -> f32 {
    10f32.powf(v / 20.0)
}

/// The compressor's envelope follower (the spec's EnvelopeFollower, §1.19.2): per sample, the
/// attenuation the curve asks for drives the detector, and the compressor gain follows it at the
/// attack rate when it has to fall and at the release rate when it may rise.
#[derive(Clone, Copy, Debug)]
pub struct Envelope {
    pub detector_average: f32,
    pub compressor_gain: f32,
}

impl Default for Envelope {
    fn default() -> Self {
        Envelope { detector_average: 0.0, compressor_gain: 1.0 }
    }
}

/// Per-block constants of the envelope follower (attack and release are k-rate, in seconds).
#[derive(Clone, Copy, Debug)]
pub struct EnvelopeRates {
    /// fraction of the way to the detector average the gain moves per sample while attacking
    attack: f32,
    /// exponent of the release curve: gain *= (average / gain) ^ release per sample
    release: f32,
}

impl EnvelopeRates {
    pub fn new(attack_s: f32, release_s: f32, rate: f64) -> Self {
        let a = attack_s as f64 * rate;
        let r = release_s as f64 * rate;
        EnvelopeRates {
            attack: if a <= 1.0 { 1.0 } else { (1.0 - (-1.0 / a).exp()) as f32 },
            release: if r <= 1.0 { 1.0 } else { (1.0 / r) as f32 },
        }
    }
}

impl Envelope {
    /// One sample: `level` is the detector input (the largest absolute value over the channels).
    /// Returns the compressor gain to apply (before makeup).
    #[inline]
    pub fn tick(&mut self, curve: &CompressorCurve, rates: &EnvelopeRates, level: f32) -> f32 {
        let attenuation = if level < 0.0001 { 1.0 } else { curve.linear(level) / level };
        let releasing = attenuation > self.compressor_gain;
        // detector curve: the detector follows the attenuation at once (rate 1, within [0, 1])
        self.detector_average += attenuation - self.detector_average;
        self.detector_average = self.detector_average.min(1.0);
        if releasing {
            // release curve: (average / gain) ^ (1 / (release * rate)), > 1 while releasing
            let rate = (self.detector_average / self.compressor_gain.max(1e-9)).powf(rates.release);
            self.compressor_gain = (self.compressor_gain * rate).min(1.0);
        } else {
            self.compressor_gain += (self.detector_average - self.compressor_gain) * rates.attack;
        }
        self.compressor_gain
    }
}

/// The compressor's fixed look-ahead (the spec's internal DelayNode of 6 ms).
pub const COMPRESSOR_DELAY_S: f64 = 0.006;

// ---------------------------------------------------------------- StereoPannerNode

/// Equal-power panning of a mono input (Web Audio §1.31.3): (left gain, right gain).
pub fn pan_mono(pan: f32) -> (f32, f32) {
    let x = (pan.clamp(-1.0, 1.0) + 1.0) / 2.0;
    let (s, c) = (x * std::f32::consts::FRAC_PI_2).sin_cos();
    (c, s)
}

/// Equal-power panning of a stereo input: (left, right) out.
pub fn pan_stereo(pan: f32, l: f32, r: f32) -> (f32, f32) {
    let pan = pan.clamp(-1.0, 1.0);
    if pan <= 0.0 {
        let x = pan + 1.0;
        let (s, c) = (x * std::f32::consts::FRAC_PI_2).sin_cos();
        (l + r * c, r * s)
    } else {
        let (s, c) = (pan * std::f32::consts::FRAC_PI_2).sin_cos();
        (l * c, r + l * s)
    }
}

// ---------------------------------------------------------------- resampling

/// Zero crossings of the sinc on each side of the kernel (at the lower of the two rates).
const HALF_ZEROS: f64 = 16.0;
/// Passband edge as a fraction of the lower Nyquist frequency.
const CUTOFF: f64 = 0.95;

fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 { a } else { gcd(b, a % b) }
}

/// The resampling kernel at `x` input samples from the output instant: a Blackman-windowed sinc
/// low-passed at `fc` (fraction of the input Nyquist), `half` input samples wide on each side.
fn kernel(x: f64, fc: f64, half: f64) -> f64 {
    if x.abs() >= half {
        return 0.0;
    }
    let s = if x == 0.0 { 1.0 } else { (PI * fc * x).sin() / (PI * fc * x) };
    let u = x / half;
    let w = 0.42 + 0.5 * (PI * u).cos() + 0.08 * (2.0 * PI * u).cos();
    fc * s * w
}

/// Resample one channel from `from` Hz to `to` Hz with a windowed-sinc filter (band-limited:
/// no aliasing when going down, no images when going up). Integer rates with a small ratio
/// (44100 ↔ 48000, 22050 → 48000, ...) use precomputed polyphase weights.
pub fn resample(input: &[f32], from: f64, to: f64) -> Vec<f32> {
    if input.is_empty() || from <= 0.0 || to <= 0.0 || (from - to).abs() < 1e-9 {
        return input.to_vec();
    }
    let out_len = ((input.len() as f64) * to / from).round().max(1.0) as usize;
    let fc = (to / from).min(1.0) * CUTOFF;
    let half = HALF_ZEROS / fc;
    let taps = 2 * half.ceil() as usize;
    let lead = half.ceil() as isize - 1; // first tap is `lead` samples before the integer position
    let at = |i: isize| -> f32 { if i >= 0 && (i as usize) < input.len() { input[i as usize] } else { 0.0 } };
    let mut out = Vec::with_capacity(out_len);

    let (fi, ti) = (from.round() as u64, to.round() as u64);
    let integral = (from - fi as f64).abs() < 1e-9 && (to - ti as f64).abs() < 1e-9;
    let g = if integral { gcd(fi, ti) } else { 1 };
    let (l, m) = (ti / g.max(1), fi / g.max(1));
    if integral && l <= 2048 {
        // output n sits at input n·m/l: integer part (n·m) / l, phase (n·m) % l
        let mut table = vec![0f32; l as usize * taps];
        for p in 0..l as usize {
            let frac = p as f64 / l as f64;
            let row = &mut table[p * taps..(p + 1) * taps];
            let mut sum = 0.0;
            for (k, w) in row.iter_mut().enumerate() {
                let x = frac + lead as f64 - k as f64;
                let v = kernel(x, fc, half);
                *w = v as f32;
                sum += v;
            }
            // unity gain at DC for every phase
            if sum.abs() > 1e-12 {
                for w in row.iter_mut() {
                    *w = (*w as f64 / sum) as f32;
                }
            }
        }
        for n in 0..out_len as u64 {
            let pos = n * m;
            let i = (pos / l) as isize;
            let p = (pos % l) as usize;
            let row = &table[p * taps..(p + 1) * taps];
            let first = i - lead;
            let mut acc = 0f32;
            if first >= 0 && (first as usize + taps) <= input.len() {
                let src = &input[first as usize..first as usize + taps];
                for (s, w) in src.iter().zip(row) {
                    acc += s * w;
                }
            } else {
                for (k, w) in row.iter().enumerate() {
                    acc += at(first + k as isize) * w;
                }
            }
            out.push(acc);
        }
    } else {
        let step = from / to;
        for n in 0..out_len {
            let t = n as f64 * step;
            let i = t.floor() as isize;
            let frac = t - i as f64;
            let first = i - lead;
            let (mut acc, mut sum) = (0f64, 0f64);
            for k in 0..taps {
                let w = kernel(frac + lead as f64 - k as f64, fc, half);
                acc += at(first + k as isize) as f64 * w;
                sum += w;
            }
            out.push(if sum.abs() > 1e-12 { (acc / sum) as f32 } else { 0.0 });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// |H| of the cookbook formulas written out on their own (not through `biquad_coefs`).
    fn cookbook_mag(ty: FilterType, f0: f64, q: f64, gain: f64, rate: f64, f: f64) -> f64 {
        let w0 = 2.0 * PI * f0 / rate;
        let a = 10f64.powf(gain / 40.0);
        let (b, aa): ([f64; 3], [f64; 3]) = match ty {
            FilterType::Lowpass => {
                let al = w0.sin() / (2.0 * 10f64.powf(q / 20.0));
                ([(1.0 - w0.cos()) / 2.0, 1.0 - w0.cos(), (1.0 - w0.cos()) / 2.0], [1.0 + al, -2.0 * w0.cos(), 1.0 - al])
            }
            FilterType::Bandpass => {
                let al = w0.sin() / (2.0 * q);
                ([al, 0.0, -al], [1.0 + al, -2.0 * w0.cos(), 1.0 - al])
            }
            FilterType::Peaking => {
                let al = w0.sin() / (2.0 * q);
                ([1.0 + al * a, -2.0 * w0.cos(), 1.0 - al * a], [1.0 + al / a, -2.0 * w0.cos(), 1.0 - al / a])
            }
            _ => unreachable!(),
        };
        let w = 2.0 * PI * f / rate;
        let h = |c: &[f64; 3]| {
            let re = c[0] + c[1] * w.cos() + c[2] * (2.0 * w).cos();
            let im = -c[1] * w.sin() - c[2] * (2.0 * w).sin();
            re.hypot(im)
        };
        h(&b) / h(&aa)
    }

    #[test]
    fn response_matches_cookbook() {
        let rate = 48000.0;
        for (ty, f0, q, g) in [(FilterType::Lowpass, 1000.0, 1.0, 0.0), (FilterType::Bandpass, 2300.0, 2.5, 0.0), (FilterType::Peaking, 500.0, 1.0, 6.0)] {
            let c = biquad_coefs(ty, f0, q, g, 0.0, rate);
            for f in [50.0, 300.0, 1000.0, 2300.0, 8000.0] {
                let (m, _) = biquad_response(&c, f, rate);
                let want = cookbook_mag(ty, f0, q, g, rate, f);
                assert!((m - want).abs() < 1e-9 * want.max(1.0), "{ty:?} {f} Hz: {m} vs {want}");
            }
        }
        // detune scales the frequency
        let a = biquad_coefs(FilterType::Lowpass, 1000.0, 1.0, 0.0, 1200.0, rate);
        let b = biquad_coefs(FilterType::Lowpass, 2000.0, 1.0, 0.0, 0.0, rate);
        assert_eq!(a, b);
        // limits
        assert_eq!(biquad_coefs(FilterType::Lowpass, 30000.0, 1.0, 0.0, 0.0, rate), PASS);
        assert_eq!(biquad_coefs(FilterType::Highpass, 0.0, 1.0, 0.0, 0.0, rate), PASS);
        assert!(biquad_response(&PASS, 30000.0, rate).0.is_nan());
        assert!(biquad_response(&PASS, -1.0, rate).1.is_nan());
    }

    #[test]
    fn compressor_curve() {
        let c = CompressorCurve { threshold: -24.0, knee: 30.0, ratio: 12.0 };
        assert_eq!(c.db(-40.0), -40.0);
        // slope 1/ratio past the knee, continuous at its end
        let e = c.db(6.0);
        assert!((c.db(6.0 + 12.0) - (e + 1.0)).abs() < 1e-4);
        assert!((c.db(6.0 - 1e-3) - e).abs() < 1e-3);
        let mut last = -100.0;
        for i in 0..1000 {
            let y = c.db(-60.0 + i as f32 * 0.08);
            assert!(y >= last);
            last = y;
        }
        let hard = CompressorCurve { threshold: -24.0, knee: 0.0, ratio: 12.0 };
        assert!((hard.db(0.0) - (-22.0)).abs() < 1e-5);
        assert!((linear_to_db(hard.makeup()) - 13.2).abs() < 1e-3);
    }

    #[test]
    fn panner_law() {
        let (l, r) = pan_mono(0.0);
        assert!((l - r).abs() < 1e-6 && (l * l + r * r - 1.0).abs() < 1e-6);
        assert_eq!(pan_mono(-1.0), (1.0, 0.0));
        let (l, r) = pan_mono(1.0);
        assert!(l.abs() < 1e-6 && (r - 1.0).abs() < 1e-6);
        // stereo: centre passes through, hard left folds the right channel in
        let (l, r) = pan_stereo(0.0, 0.3, 0.7);
        assert!((l - 0.3).abs() < 1e-6 && (r - 0.7).abs() < 1e-6);
        let (l, r) = pan_stereo(-1.0, 0.3, 0.7);
        assert!((l - 1.0).abs() < 1e-6 && r.abs() < 1e-6);
        let (l, r) = pan_stereo(0.5, 0.4, 0.0);
        let g = (0.25 * std::f32::consts::PI).sin_cos();
        assert!((l - 0.4 * g.1).abs() < 1e-6 && (r - 0.4 * g.0).abs() < 1e-6);
    }

    fn sine(f: f64, rate: f64, n: usize) -> Vec<f32> {
        (0..n).map(|i| (2.0 * PI * f * i as f64 / rate).sin() as f32).collect()
    }

    #[test]
    fn resampler() {
        for (from, to) in [(44100.0, 48000.0), (48000.0, 44100.0), (22050.0, 48000.0), (32000.5, 48000.0)] {
            let x = sine(1000.0, from, from as usize / 2);
            let y = resample(&x, from, to);
            assert_eq!(y.len(), (x.len() as f64 * to / from).round() as usize);
            // the same 1 kHz tone at the new rate, away from the edges
            let want = sine(1000.0, to, y.len());
            let err = y[200..y.len() - 200].iter().zip(&want[200..]).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
            assert!(err < 2e-3, "{from} -> {to}: {err}");
        }
        // a tone above the new Nyquist is filtered out, not folded down
        let x = sine(23000.0, 48000.0, 24000);
        let y = resample(&x, 48000.0, 22050.0);
        let peak = y[200..y.len() - 200].iter().fold(0f32, |a, s| a.max(s.abs()));
        assert!(peak < 0.01, "{peak}");
    }
}
