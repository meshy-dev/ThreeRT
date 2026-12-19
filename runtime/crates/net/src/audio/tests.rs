//! The mixer rendered offline (no device), and the device lifecycle on the capture device.
use super::dsp::{self, FilterType};
use super::*;
use std::f64::consts::PI;

const RATE: f64 = 48000.0;
const CTX: u32 = 1;

fn mixer() -> Mixer {
    let mut m = Mixer::new(RATE);
    m.apply(Cmd::Ctx(CTX, CtxClock { offset: 0.0, suspended_at: None, closed: false }));
    m.apply(Cmd::Node(CTX, new_node(CTX, 0, RATE)));
    m
}

fn add(m: &mut Mixer, id: u32, kind: u8) {
    m.apply(Cmd::Node(id, new_node(CTX, kind, RATE)));
}

fn param(m: &mut Mixer, id: u32, i: usize, v: f32) {
    m.apply(Cmd::Param(id, i, v, vec![]));
}

fn buf(rate: f64, channels: Vec<Vec<f32>>) -> Option<Buf> {
    let len = channels[0].len();
    Some(Arc::new(BufData { rate, len, channels }))
}

fn ramp(n: usize) -> Vec<f32> {
    (0..n).map(|i| i as f32 / n as f32).collect()
}

/// Amplitude of the `f` Hz component of `x` (lock-in over whole cycles).
fn amplitude(x: &[f32], f: f64) -> f64 {
    let (mut s, mut c) = (0.0, 0.0);
    for (i, v) in x.iter().enumerate() {
        let w = 2.0 * PI * f * i as f64 / RATE;
        s += *v as f64 * w.sin();
        c += *v as f64 * w.cos();
    }
    2.0 * s.hypot(c) / x.len() as f64
}

/// |H| straight from the Audio EQ Cookbook (independent of `dsp::biquad_coefs`).
fn cookbook(ty: FilterType, f0: f64, q: f64, gain: f64, f: f64) -> f64 {
    let w0 = 2.0 * PI * f0 / RATE;
    let a = 10f64.powf(gain / 40.0);
    let (sn, cs) = w0.sin_cos();
    let (b, d): ([f64; 3], [f64; 3]) = match ty {
        FilterType::Lowpass => {
            let al = sn / (2.0 * 10f64.powf(q / 20.0));
            ([(1.0 - cs) / 2.0, 1.0 - cs, (1.0 - cs) / 2.0], [1.0 + al, -2.0 * cs, 1.0 - al])
        }
        FilterType::Highpass => {
            let al = sn / (2.0 * 10f64.powf(q / 20.0));
            ([(1.0 + cs) / 2.0, -(1.0 + cs), (1.0 + cs) / 2.0], [1.0 + al, -2.0 * cs, 1.0 - al])
        }
        FilterType::Bandpass => {
            let al = sn / (2.0 * q);
            ([al, 0.0, -al], [1.0 + al, -2.0 * cs, 1.0 - al])
        }
        FilterType::Peaking => {
            let al = sn / (2.0 * q);
            ([1.0 + al * a, -2.0 * cs, 1.0 - al * a], [1.0 + al / a, -2.0 * cs, 1.0 - al / a])
        }
        FilterType::Notch => {
            let al = sn / (2.0 * q);
            ([1.0, -2.0 * cs, 1.0], [1.0 + al, -2.0 * cs, 1.0 - al])
        }
        _ => unreachable!(),
    };
    let w = 2.0 * PI * f / RATE;
    let h = |c: &[f64; 3]| (c[0] + c[1] * w.cos() + c[2] * (2.0 * w).cos()).hypot(-c[1] * w.sin() - c[2] * (2.0 * w).sin());
    h(&b) / h(&d)
}

#[test]
fn automation() {
    let evs = [Ev::Set { t: 1.0, v: 0.025 }, Ev::Exp { t: 1.05, v: 0.0001, t0: 1.0 }];
    assert_eq!(param_value(&evs, 1.0, 0.5), 1.0);
    assert!((param_value(&evs, 1.0, 1.0) - 0.025).abs() < 1e-6);
    let mid = param_value(&evs, 1.0, 1.025);
    assert!((mid - (0.025f32 * 0.0001).sqrt()).abs() < 1e-5, "{mid}");
    assert!((param_value(&evs, 1.0, 2.0) - 0.0001).abs() < 1e-7);
    let lin = [Ev::Set { t: 0.0, v: 0.0 }, Ev::Linear { t: 1.0, v: 1.0, t0: 0.0 }];
    assert!((param_value(&lin, 5.0, 0.25) - 0.25).abs() < 1e-6);
    let tgt = [Ev::Set { t: 0.0, v: 1.0 }, Ev::Target { t: 1.0, v: 0.0, tau: 0.5 }];
    assert!((param_value(&tgt, 0.0, 1.5) - (-1.0f32).exp()).abs() < 1e-5);
    // ramp with no previous event starts when it was scheduled
    let r = [Ev::Linear { t: 2.0, v: 1.0, t0: 1.0 }];
    assert!((param_value(&r, 0.0, 1.5) - 0.5).abs() < 1e-6);
}

#[test]
fn target_chain_quantum_matches_unpruned_curve_sample_for_sample() {
    let mut p = Param::new(0.25, -1.0, 1.0);
    let mut anchors = Vec::new();
    let mut anchor = p.intrinsic;
    let step = 32.0 / RATE;
    let mut prev: Option<(f64, f32, f64)> = None;
    for i in 0..320 {
        let time = i as f64 * step;
        if let Some((start, value, tau)) = prev {
            anchor = if tau == 0.0 { value } else { value + (anchor - value) * f64::exp(-(time - start) / tau) as f32 };
        }
        anchors.push(anchor);
        let target = ((i * 17) % 37) as f32 / 19.0 - 1.0;
        let tau = if i % 71 == 0 { 0.0 } else { 0.01 };
        p.events.push(Ev::Target { t: time, v: target, tau });
        prev = Some((time, target, tau));
    }
    let mut compact = Param::new(p.intrinsic, p.min, p.max);
    compact.events.push(Ev::Set { t: p.events[240].time(), v: anchors[240] });
    compact.events.extend_from_slice(&p.events[240..]);
    for k in 60..82 {
        let t0 = (k * QUANTUM) as f64 / RATE;
        for param in [&p, &compact] {
            let mut block = [0.0; QUANTUM];
            param_block(&HashMap::new(), 1, param, t0, 1.0 / RATE, &mut block);
            for (j, sample) in block.iter().enumerate() {
                let time = t0 + j as f64 * (1.0 / RATE);
                let i = p.events.partition_point(|ev| ev.time() <= time) - 1;
                let Ev::Target { t, v, tau } = p.events[i] else { unreachable!() };
                let expected = if tau == 0.0 { v } else { v + (anchors[i] - v) * (-(time - t) / tau).exp() as f32 };
                assert_eq!(*sample, expected, "block {k}, sample {j}");
            }
        }
    }
}

#[test]
fn consecutive_targets_preserve_the_start_of_a_later_ramp() {
    let mut events = vec![Ev::Target { t: 0.0, v: 0.0, tau: 0.5 }];
    events.push(Ev::Target { t: 1.0, v: 0.8, tau: 0.1 });
    events.push(Ev::Linear { t: 2.0, v: 0.5, t0: 0.0 });
    let start = (-2.0f64).exp() as f32;
    assert_eq!(param_value(&events, 1.0, 1.5), start + (0.5 - start) * 0.5);
    let events = vec![Ev::Target { t: 0.0, v: 1.0, tau: 0.2 }; 100_000];
    assert_eq!(param_value(&events, 0.0, 0.2), 1.0 - (-1.0f64).exp() as f32);
}

#[test]
fn renders_blip() {
    let mut m = mixer();
    add(&mut m, 2, NODE_OSCILLATOR);
    add(&mut m, 3, NODE_GAIN);
    m.apply(Cmd::Wave(2, Wave::Triangle));
    m.apply(Cmd::Param(3, 0, 1.0, vec![Ev::Set { t: 0.0, v: 0.025 }, Ev::Exp { t: 0.05, v: 0.0001, t0: 0.0 }]));
    m.apply(Cmd::Connect(2, 3, -1));
    m.apply(Cmd::Connect(3, CTX, -1));
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    m.apply(Cmd::Stop(2, 0.06));
    m.apply(Cmd::WantEnded(2));
    m.apply(Cmd::Release(2));
    m.apply(Cmd::Release(3));
    let [l, r] = m.render_frames(0.0, 512);
    let peak = l.iter().fold(0f32, |a, s| a.max(s.abs()));
    assert!(peak > 0.01 && peak <= 0.026, "{peak}");
    assert_eq!(l, r, "a mono source reaches both speakers");
    assert!(m.active());
    for i in 1..8 {
        m.render_frames(i as f64 * 512.0 / RATE, 512);
    }
    assert!(!m.active());
    assert_eq!(m.ended, vec![2]);
    // released and finished: the oscillator and its gain are gone (to the trash), the destination stays
    assert_eq!(m.nodes.len(), 1);
    assert_eq!(m.trash.len(), 2);
}

/// Steady sines through a biquad: the rendered magnitude matches the cookbook's |H|.
#[test]
fn biquad_magnitude() {
    let cases = [
        (FilterType::Lowpass, 1000.0, 1.0, 0.0, [200.0, 1000.0, 4000.0]),
        (FilterType::Highpass, 1000.0, 3.0, 0.0, [250.0, 1000.0, 6000.0]),
        (FilterType::Bandpass, 2300.0, 2.5, 0.0, [500.0, 2300.0, 8000.0]),
        (FilterType::Peaking, 800.0, 1.4, 9.0, [100.0, 800.0, 5000.0]),
        (FilterType::Notch, 3000.0, 5.0, 0.0, [1000.0, 2900.0, 9000.0]),
    ];
    let index = |t: FilterType| [FilterType::Lowpass, FilterType::Highpass, FilterType::Bandpass, FilterType::Lowshelf, FilterType::Highshelf, FilterType::Peaking, FilterType::Notch, FilterType::Allpass].iter().position(|x| *x == t).unwrap() as u32;
    for (ty, f0, q, gain, freqs) in cases {
        for f in freqs {
            let mut m = mixer();
            add(&mut m, 2, NODE_OSCILLATOR);
            add(&mut m, 3, NODE_BIQUAD);
            param(&mut m, 2, 0, f as f32);
            m.apply(Cmd::Filter(3, FilterType::from_index(index(ty))));
            // frequency, detune, Q, gain; the frequency as 1/2 detuned up an octave
            param(&mut m, 3, 0, (f0 / 2.0) as f32);
            param(&mut m, 3, 1, 1200.0);
            param(&mut m, 3, 2, q as f32);
            param(&mut m, 3, 3, gain as f32);
            m.apply(Cmd::Connect(2, 3, -1));
            m.apply(Cmd::Connect(3, CTX, -1));
            m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
            let [l, _] = m.render_frames(0.0, 48000 + 12032);
            let got = amplitude(&l[12032..], f);
            let want = cookbook(ty, f0, q, gain, f);
            assert!((got - want).abs() < 2e-3 * want.max(0.05), "{ty:?} f0 {f0} at {f} Hz: rendered {got}, cookbook {want}");
            // getFrequencyResponse agrees
            let (mag, _) = dsp::biquad_response(&dsp::biquad_coefs(ty, f0 / 2.0, q, gain, 1200.0, RATE), f, RATE);
            assert!((mag - want).abs() < 1e-9, "{ty:?}: response {mag} vs {want}");
        }
    }
}

/// Automating a biquad's frequency per sample (a sweep) stays finite and filters.
#[test]
fn biquad_automation() {
    let mut m = mixer();
    add(&mut m, 2, NODE_OSCILLATOR);
    add(&mut m, 3, NODE_BIQUAD);
    m.apply(Cmd::Wave(2, Wave::Sawtooth));
    m.apply(Cmd::Param(3, 0, 350.0, vec![Ev::Set { t: 0.0, v: 100.0 }, Ev::Exp { t: 0.5, v: 12000.0, t0: 0.0 }]));
    param(&mut m, 3, 2, 12.0);
    m.apply(Cmd::Connect(2, 3, -1));
    m.apply(Cmd::Connect(3, CTX, -1));
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    let [l, _] = m.render_frames(0.0, 24064);
    assert!(l.iter().all(|s| s.is_finite()));
    let early = l[1000..3000].iter().fold(0f32, |a, s| a.max(s.abs()));
    let late = l[20000..24000].iter().fold(0f32, |a, s| a.max(s.abs()));
    assert!(early < late, "a 100 Hz low pass under a 440 Hz saw is quieter than an open one: {early} vs {late}");
}

/// A full-scale sine into a hard-knee compressor: reduction near the curve's -22 dB, output
/// at the curve plus makeup; a quiet one passes with the makeup gain and the 6 ms look-ahead.
#[test]
fn compressor_reduction() {
    let mut m = mixer();
    add(&mut m, 2, NODE_OSCILLATOR);
    add(&mut m, 3, NODE_COMPRESSOR);
    param(&mut m, 3, 1, 0.0); // knee 0, threshold -24, ratio 12 (defaults)
    m.apply(Cmd::Connect(2, 3, -1));
    m.apply(Cmd::Connect(3, CTX, -1));
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    let [l, _] = m.render_frames(0.0, 48000);
    let meter = match &m.nodes[&3].kind {
        Kind::Compressor(c) => f32::from_bits(c.meter.load(Ordering::Relaxed)),
        _ => unreachable!(),
    };
    assert!((-22.5..=-20.0).contains(&meter), "reduction {meter} dB");
    let peak = dsp::linear_to_db(l[24000..].iter().fold(0f32, |a, s| a.max(s.abs())));
    let expect = -22.0 + 13.2; // the curve at 0 dBFS, plus makeup (22 dB · 0.6)
    assert!((peak - expect).abs() < 1.5, "output peak {peak} dBFS, expected about {expect}");
    // the attack: louder at the very start than once compressed
    let first = l[288..800].iter().fold(0f32, |a, s| a.max(s.abs()));
    assert!(first > 2.0 * dsp::db_to_linear(peak), "attack {first}");

    let mut m = mixer();
    add(&mut m, 2, NODE_BUFFER_SOURCE);
    add(&mut m, 3, NODE_COMPRESSOR);
    let x: Vec<f32> = (0..4096).map(|i| 0.01 * ((i as f32) * 0.05).sin()).collect();
    m.apply(Cmd::Buffer(2, buf(RATE, vec![x.clone()])));
    m.apply(Cmd::Connect(2, 3, -1));
    m.apply(Cmd::Connect(3, CTX, -1));
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    let [l, _] = m.render_frames(0.0, 4096);
    let makeup = dsp::CompressorCurve { threshold: -24.0, knee: 30.0, ratio: 12.0 }.makeup();
    for i in (300..4000).step_by(37) {
        assert!((l[i] - x[i - 288] * makeup).abs() < 1e-5, "{i}: {} vs {}", l[i], x[i - 288] * makeup);
    }
}

fn source(m: &mut Mixer, id: u32, b: Option<Buf>) {
    add(m, id, NODE_BUFFER_SOURCE);
    m.apply(Cmd::Buffer(id, b));
    m.apply(Cmd::Connect(id, CTX, -1));
    m.apply(Cmd::WantEnded(id));
}

#[test]
fn buffer_source_offset_duration() {
    let r = ramp(4800);
    let mut m = mixer();
    source(&mut m, 2, buf(RATE, vec![r.clone()]));
    // start at 1 ms, 10 ms into the buffer, for 5 ms of content
    m.apply(Cmd::Start(2, 0.001, 0.010, 0.005));
    let [l, _] = m.render_frames(0.0, 1024);
    assert!(l[..48].iter().all(|s| *s == 0.0));
    for k in 0..240 {
        assert_eq!(l[48 + k], r[480 + k], "frame {k}");
    }
    assert!(l[48 + 240..].iter().all(|s| *s == 0.0));
    assert_eq!(m.ended, vec![2]);
    assert!(!m.active());
}

#[test]
fn buffer_source_rate_and_resampling() {
    let r = ramp(4800);
    // playbackRate 2 skips every other frame; detune -1200 brings it back to 1
    let mut m = mixer();
    source(&mut m, 2, buf(RATE, vec![r.clone()]));
    param(&mut m, 2, 0, 2.0);
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    let [l, _] = m.render_frames(0.0, 256);
    assert!((0..256).all(|k| l[k] == r[2 * k]));
    param(&mut m, 2, 1, -1200.0);
    let [l, _] = m.render_frames(256.0 / RATE, 128);
    assert!((0..128).all(|k| (l[k] - r[512 + k]).abs() < 1e-6));

    // a 24 kHz buffer at 48 kHz: half steps, interpolated
    let mut m = mixer();
    source(&mut m, 2, buf(24000.0, vec![r.clone()]));
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    let [l, _] = m.render_frames(0.0, 256);
    assert_eq!(l[10], r[5]);
    assert!((l[11] - (r[5] + r[6]) / 2.0).abs() < 1e-6);
    // runs out after 9600 output frames and ends
    m.render_frames(256.0 / RATE, 9600);
    assert_eq!(m.ended, vec![2]);
}

#[test]
fn buffer_source_loop() {
    let r = ramp(1000);
    let mut m = mixer();
    source(&mut m, 2, buf(RATE, vec![r.clone()]));
    // loop frames 240..480 after playing 0..480 once
    m.apply(Cmd::Loop(2, true, 0.005, 0.010));
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    let [l, _] = m.render_frames(0.0, 1280);
    for k in 0..1280 {
        let want = if k < 480 { r[k] } else { r[240 + (k - 480) % 240] };
        assert_eq!(l[k], want, "frame {k}");
    }
    // duration counts content played, loops included
    let mut m = mixer();
    source(&mut m, 2, buf(RATE, vec![r.clone()]));
    m.apply(Cmd::Loop(2, true, 0.0, 0.0)); // whole buffer
    m.apply(Cmd::Start(2, 0.0, 0.0, 2500.0 / RATE));
    let [l, _] = m.render_frames(0.0, 2560);
    assert_eq!(l[1999], r[999]);
    assert_eq!(l[2000], r[0]);
    assert_eq!(l[2499], r[499]);
    assert!(l[2500..].iter().all(|s| *s == 0.0));
    assert_eq!(m.ended, vec![2]);
    // looping without a duration plays until stop()
    let mut m = mixer();
    source(&mut m, 2, buf(RATE, vec![r.clone()]));
    m.apply(Cmd::Loop(2, true, 0.0, 0.0));
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    m.render_frames(0.0, 9600);
    assert!(m.active() && m.ended.is_empty());
    m.apply(Cmd::Stop(2, 0.25));
    m.render_frames(9600.0 / RATE, 4800);
    assert_eq!(m.ended, vec![2]);
}

#[test]
fn ended_events() {
    let mut m = mixer();
    // stopped before its start: ends at the stop time without sounding
    source(&mut m, 2, buf(RATE, vec![vec![1.0; 4800]]));
    m.apply(Cmd::Start(2, 0.01, 0.0, -1.0));
    m.apply(Cmd::Stop(2, 0.005));
    // plays out: ends when the buffer does
    source(&mut m, 3, buf(RATE, vec![vec![0.5; 300]]));
    m.apply(Cmd::Start(3, 0.0, 0.0, -1.0));
    // no listener: ends silently
    add(&mut m, 4, NODE_BUFFER_SOURCE);
    m.apply(Cmd::Buffer(4, buf(RATE, vec![vec![0.5; 10]])));
    m.apply(Cmd::Start(4, 0.0, 0.0, -1.0));
    // never started: never ends
    source(&mut m, 5, buf(RATE, vec![vec![0.5; 10]]));
    let [l, _] = m.render_frames(0.0, 1024);
    assert!(l[..300].iter().all(|s| *s == 0.5));
    assert!(l[300..].iter().all(|s| *s == 0.0));
    m.ended.sort();
    assert_eq!(m.ended, vec![2, 3]);
    m.ended.clear();
    m.render_frames(1024.0 / RATE, 1024);
    assert!(m.ended.is_empty(), "ended fires once");
}

#[test]
fn panner_law() {
    let ones = || buf(RATE, vec![vec![1.0; 256]]);
    for pan in [-1.0f32, -0.3, 0.0, 0.5, 1.0] {
        let mut m = mixer();
        add(&mut m, 2, NODE_BUFFER_SOURCE);
        add(&mut m, 3, NODE_STEREO_PANNER);
        m.apply(Cmd::Buffer(2, ones()));
        param(&mut m, 3, 0, pan);
        m.apply(Cmd::Connect(2, 3, -1));
        m.apply(Cmd::Connect(3, CTX, -1));
        m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
        let [l, r] = m.render_frames(0.0, 128);
        let x = (pan + 1.0) / 2.0 * std::f32::consts::FRAC_PI_2;
        assert!((l[64] - x.cos()).abs() < 1e-6 && (r[64] - x.sin()).abs() < 1e-6, "pan {pan}: {} {}", l[64], r[64]);
        assert!((l[64] * l[64] + r[64] * r[64] - 1.0).abs() < 1e-5, "equal power");
    }
    // a stereo source panned hard left: both channels on the left
    let mut m = mixer();
    add(&mut m, 2, NODE_BUFFER_SOURCE);
    add(&mut m, 3, NODE_STEREO_PANNER);
    m.apply(Cmd::Buffer(2, buf(RATE, vec![vec![0.25; 256], vec![0.5; 256]])));
    m.apply(Cmd::Param(3, 0, 0.0, vec![Ev::Set { t: 0.0, v: -1.0 }]));
    m.apply(Cmd::Connect(2, 3, -1));
    m.apply(Cmd::Connect(3, CTX, -1));
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    let [l, r] = m.render_frames(0.0, 128);
    assert!((l[5] - 0.75).abs() < 1e-6 && r[5].abs() < 1e-6, "{} {}", l[5], r[5]);
}

#[test]
fn channel_mixing() {
    // stereo into a gain into the destination stays stereo; a stereo source modulating a param
    // is down-mixed to mono
    let mut m = mixer();
    add(&mut m, 2, NODE_BUFFER_SOURCE);
    add(&mut m, 3, NODE_GAIN);
    m.apply(Cmd::Buffer(2, buf(RATE, vec![vec![0.2; 256], vec![-0.4; 256]])));
    param(&mut m, 3, 0, 0.5);
    m.apply(Cmd::Connect(2, 3, -1));
    m.apply(Cmd::Connect(3, CTX, -1));
    m.apply(Cmd::Start(2, 0.0, 0.0, -1.0));
    add(&mut m, 4, NODE_BUFFER_SOURCE);
    add(&mut m, 5, NODE_GAIN);
    m.apply(Cmd::Buffer(4, buf(RATE, vec![vec![1.0; 256], vec![0.0; 256]])));
    param(&mut m, 5, 0, 0.0);
    m.apply(Cmd::Connect(4, 5, 0)); // into gain.gain: (1 + 0) / 2
    add(&mut m, 6, NODE_BUFFER_SOURCE);
    m.apply(Cmd::Buffer(6, buf(RATE, vec![vec![0.1; 256]])));
    m.apply(Cmd::Connect(6, 5, -1));
    m.apply(Cmd::Connect(5, CTX, -1));
    m.apply(Cmd::Start(4, 0.0, 0.0, -1.0));
    m.apply(Cmd::Start(6, 0.0, 0.0, -1.0));
    let [l, r] = m.render_frames(0.0, 128);
    assert!((l[7] - (0.1 + 0.05)).abs() < 1e-6, "{}", l[7]);
    assert!((r[7] - (-0.2 + 0.05)).abs() < 1e-6, "{}", r[7]);
}

/// The Pocketling desk pet's key tick (its `Sound.tick`): noise through a band pass and an
/// enveloped sine, into a gain and a compressor. Set AUDIO_WAV=path to listen.
#[test]
fn pocketling_tick() {
    let mut m = mixer();
    let (comp, master, src, bp, g, osc, og) = (10, 11, 12, 13, 14, 15, 16);
    add(&mut m, comp, NODE_COMPRESSOR);
    for (i, v) in [-14.0, 30.0, 4.0, 0.002, 0.12].into_iter().enumerate() {
        param(&mut m, comp, i, v);
    }
    add(&mut m, master, NODE_GAIN);
    param(&mut m, master, 0, 0.8);
    m.apply(Cmd::Connect(master, comp, -1));
    m.apply(Cmd::Connect(comp, CTX, -1));
    let mut seed = 1u32;
    let noise: Vec<f32> = (0..2400)
        .map(|_| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0
        })
        .collect();
    let t = 0.002;
    add(&mut m, src, NODE_BUFFER_SOURCE);
    m.apply(Cmd::Buffer(src, buf(RATE, vec![noise])));
    add(&mut m, bp, NODE_BIQUAD);
    m.apply(Cmd::Filter(bp, FilterType::Bandpass));
    param(&mut m, bp, 0, 2300.0);
    param(&mut m, bp, 2, 2.5);
    add(&mut m, g, NODE_GAIN);
    m.apply(Cmd::Param(g, 0, 1.0, vec![Ev::Set { t, v: 0.0 }, Ev::Linear { t: t + 0.0012, v: 0.55, t0: 0.0 }, Ev::Exp { t: t + 0.018, v: 0.001, t0: 0.0 }]));
    m.apply(Cmd::Connect(src, bp, -1));
    m.apply(Cmd::Connect(bp, g, -1));
    m.apply(Cmd::Connect(g, master, -1));
    m.apply(Cmd::Start(src, t, 0.01, 0.03));
    add(&mut m, osc, NODE_OSCILLATOR);
    m.apply(Cmd::Param(osc, 0, 440.0, vec![Ev::Set { t, v: 210.0 }, Ev::Exp { t: t + 0.03, v: 120.0, t0: 0.0 }]));
    add(&mut m, og, NODE_GAIN);
    m.apply(Cmd::Param(og, 0, 1.0, vec![Ev::Set { t, v: 0.0 }, Ev::Linear { t: t + 0.002, v: 0.495, t0: 0.0 }, Ev::Exp { t: t + 0.04, v: 0.001, t0: 0.0 }]));
    m.apply(Cmd::Connect(osc, og, -1));
    m.apply(Cmd::Connect(og, master, -1));
    m.apply(Cmd::Start(osc, t, 0.0, -1.0));
    m.apply(Cmd::Stop(osc, t + 0.06));
    for id in [src, bp, g, osc, og] {
        m.apply(Cmd::Release(id));
    }
    let [l, r] = m.render_frames(0.0, 4800);
    let peak = l.iter().fold(0f32, |a, s| a.max(s.abs()));
    assert!(peak > 0.1 && peak < 1.0, "peak {peak}");
    assert!(l[4000..].iter().all(|s| s.abs() < 0.01), "decays");
    // everything of the tick is collected once it is over; the master chain stays
    assert_eq!(m.nodes.len(), 3);
    if let Ok(path) = std::env::var("AUDIO_WAV") {
        std::fs::write(path, decode::encode_wav(RATE as u32, &[l, r], false)).unwrap();
    }
}

/// The real lifecycle on the capture device: a sound starts the device and its helper thread,
/// `ended` comes back through the notify hook, and a second of silence stops both.
#[test]
fn device_lifecycle() {
    static NOTIFIED: AtomicBool = AtomicBool::new(false);
    capture_output(true);
    set_ended_notify(|| NOTIFIED.store(true, Ordering::SeqCst));
    let ctx = create_context();
    let osc = create_node(ctx, NODE_OSCILLATOR);
    connect(osc, ctx, -1);
    want_ended(osc);
    let now = context_time(ctx);
    assert!(!device_running(), "an idle page has no audio thread");
    start(osc, now, 0.0, -1.0);
    stop(osc, now + 0.1);
    assert!(device_running());
    let t = Instant::now();
    while !NOTIFIED.load(Ordering::SeqCst) {
        assert!(t.elapsed() < Duration::from_secs(5), "no ended");
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(take_ended(), vec![osc]);
    while device_running() {
        assert!(t.elapsed() < Duration::from_secs(5), "the device did not stop");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(HELPER.lock().unwrap().is_none());
    let pcm = take_captured();
    let peak = pcm.iter().fold(0f32, |a, s| a.max(s.abs()));
    assert!(peak > 0.9, "it played: {peak}");
    // the clock keeps running while idle
    let a = context_time(ctx);
    std::thread::sleep(Duration::from_millis(20));
    assert!(context_time(ctx) > a);
    // and a new sound brings the device back
    let osc2 = create_node(ctx, NODE_OSCILLATOR);
    connect(osc2, ctx, -1);
    start(osc2, context_time(ctx), 0.0, -1.0);
    stop(osc2, context_time(ctx) + 0.05);
    assert!(device_running());
    close_context(ctx);
    while device_running() {
        assert!(t.elapsed() < Duration::from_secs(10), "the device did not stop after close");
        std::thread::sleep(Duration::from_millis(10));
    }
    capture_output(false);
}

#[test]
fn stereo_fractional_delay_and_zero_delay() {
    for frames in [0.0, 2.5, 145.5, 479.5] {
        let mut m = mixer();
        add(&mut m, 2, NODE_BUFFER_SOURCE);
        m.apply(Cmd::Node(3, new_node_with_delay(CTX, NODE_DELAY, RATE, 0.01)));
        let mut a = vec![0.0; 768];
        a[0] = 1.0;
        a[512] = 0.25;
        let b = a.iter().map(|v| -v * 0.5).collect();
        m.apply(Cmd::Buffer(2, buf(RATE, vec![a, b])));
        param(&mut m, 3, 0, (frames / RATE) as f32);
        m.apply(Cmd::Connect(2, 3, -1));
        m.apply(Cmd::Connect(3, CTX, -1));
        m.apply(Cmd::Start(2, 0., 0., -1.));
        let [l, r] = m.render_frames(0.0, 1280);
        for (i, (&left, &right)) in l.iter().zip(&r).enumerate() {
            let impulse = |x: f64| (1.0 - (x - frames).abs()).max(0.0) as f32;
            let expected = impulse(i as f64) + 0.25 * impulse(i as f64 - 512.);
            assert!((left - expected).abs() < 0.0001 && (right + expected * 0.5).abs() < 0.0001, "{frames} @ {i}: {left} {right}");
        }
    }
}

#[test]
fn delay_feedback_reads_before_writing_the_quantum() {
    for frames in [0, 350] {
        let mut m = mixer();
        add(&mut m, 2, NODE_BUFFER_SOURCE);
        add(&mut m, 3, NODE_DELAY);
        add(&mut m, 4, NODE_GAIN);
        add(&mut m, 5, NODE_GAIN);
        m.apply(Cmd::Buffer(2, buf(RATE, vec![vec![1.]])));
        param(&mut m, 3, 0, (frames as f64 / RATE) as f32);
        param(&mut m, 5, 0, 0.5);
        for (a, b) in [(2, 3), (3, 4), (4, 5), (5, 3), (4, CTX)] {
            m.apply(Cmd::Connect(a, b, -1));
        }
        m.apply(Cmd::Start(2, 0., 0., -1.));
        let [l, _] = m.render_frames(0.0, 1536);
        let gap = frames.max(QUANTUM);
        for k in 1..=4 {
            assert!((l[k * gap] - 0.5f32.powi(k as i32 - 1)).abs() < 0.0001, "gap {gap}, k {k}");
        }
    }
}
