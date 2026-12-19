# Web Audio in the native runtime

> Status: macOS plays; other platforms keep time and decode WAV but have no output device yet.
> Native: `runtime/crates/net/src/audio/` (`threert-net`, mounted as `__native.net`). JavaScript:
> `runtime/js/net.ts` (mounted by `installRuntime()` when the host installs `__native.net`). Contract:
> `interface NativeNet` in `runtime/js/net.ts`. Tests: `tools/runtime/test/webaudio.test.ts` and
> `cargo test -p threert-net` (the mixer rendered offline, the decoders, the device lifecycle). A page run
> end to end: `cargo run --release -p threert-net --example webaudio -- page.js [out.wav] [file]`.
> First user: the Pocketling desk pet in [threert/examples](https://github.com/threert/examples), whose
> `Sound` class runs unchanged.

Web code ported to ThreeRT keeps its Web Audio. The runtime implements the part of the API that pages
actually use, spec-faithful within it, and renders it in Rust: no WebView, no audio thread while
nothing sounds.

```ts
const ctx = new AudioContext();
const comp = ctx.createDynamicsCompressor();
comp.threshold.value = -14; comp.ratio.value = 4;
comp.connect(ctx.destination);
const noise = ctx.createBuffer(1, ctx.sampleRate * 0.05, ctx.sampleRate);
noise.getChannelData(0).forEach((_, i, d) => (d[i] = Math.random() * 2 - 1));
const src = new AudioBufferSourceNode(ctx, { buffer: noise });
const bp = new BiquadFilterNode(ctx, { type: "bandpass", frequency: 2300, Q: 2.5 });
src.connect(bp).connect(comp);
src.start(ctx.currentTime, 0.01, 0.03);
const music = await ctx.decodeAudioData(await (await fetch("theme.m4a")).arrayBuffer());
```

## What a page gets

| Interface | Supported |
|---|---|
| `AudioContext` (`webkitAudioContext`, `BaseAudioContext`) | `currentTime`, `sampleRate` (the device's), `state`, `resume` / `suspend` / `close`, `onstatechange`, every `create*` below, `decodeAudioData`, `getOutputTimestamp` |
| `AudioParam` | `value`, `setValueAtTime`, `linearRampToValueAtTime`, `exponentialRampToValueAtTime`, `setTargetAtTime`, `setValueCurveAtTime`, `cancelScheduledValues`, `cancelAndHoldAtTime`; a node's output connected to a param (modulation); computed values clamped to the nominal range; `automationRate` as the spec fixes it |
| `GainNode` | `gain` |
| `DelayNode` | `createDelay(maxDelayTime)`, a-rate `delayTime`, fractional stereo delay and feedback |
| `OscillatorNode` | `type` sine / square / sawtooth / triangle (band-limited), `frequency`, `detune`; `setPeriodicWave` plays a sine |
| `AudioBuffer` | `new AudioBuffer(…)`, `createBuffer`, `numberOfChannels` (1–32), `length`, `sampleRate`, `duration`, `getChannelData`, `copyFromChannel`, `copyToChannel` |
| `AudioBufferSourceNode` | `buffer`, `loop`, `loopStart`, `loopEnd`, `playbackRate` and `detune` (k-rate), `start(when, offset, duration)`, `stop(when)`; buffers at any rate (interpolated) |
| `BiquadFilterNode` | all eight types, `frequency`, `detune`, `Q`, `gain` (a-rate: coefficients per sample while automated), `getFrequencyResponse` |
| `DynamicsCompressorNode` | `threshold`, `knee`, `ratio`, `attack`, `release` (k-rate), `reduction` |
| `StereoPannerNode` | `pan` (equal power, mono and stereo inputs) |
| `AudioScheduledSourceNode` | `onended` / `addEventListener("ended")`, delivered even when the page dropped the node |
| `AudioNode` | `connect` (to nodes and params, chainable), `disconnect` (all, a node, a param) |

`decodeAudioData(data, success?, error?)` returns a promise and calls the callbacks, detaches `data` as the spec
says, decodes on a worker thread and resamples to the context's rate (a windowed-sinc resampler, polyphase for the
usual rate pairs). WAV (8/16/24/32-bit PCM and 32/64-bit float, plain or extensible) is decoded in Rust everywhere.
On macOS everything Core Audio reads goes through AudioToolbox from memory: MP3, AAC (M4A, ADTS), ALAC, FLAC,
AIFF, CAF, Opus, µ-law and ADPCM WAV. Failures reject with `EncodingError`, a detached buffer with `DataCloneError`.

## How it renders

- **The spec's model.** The graph renders 128-frame quanta in dependency order. k-rate params take their value at
  a quantum's start; a-rate params are evaluated per frame. Each node's output is mono or stereo: a node takes as
  many channels as its widest input (the destination is always stereo), mono up-mixes to both speakers, stereo
  down-mixes as (L + R) / 2 where mono is wanted (param inputs), quad and 5.1 buffers down-mix by the speaker
  rules. A feedback path through a delay reads the previous samples before writing the current block.
  The minimum delay in a feedback cycle is one render quantum. Other cycles hear silence from any part
  that has yet to render.
- **Buffer sources** follow the spec's playback algorithm (§1.9.5): playhead in buffer frames, linear
  interpolation, `offset` and `duration` in buffer time (loops included), loop points clamped to the buffer, the
  source ends at the end of a non-looping buffer, when `duration` is used up, or at its stop time.
- **Biquads** use the spec's Audio EQ Cookbook coefficients with f64 state; at 0 Hz, Nyquist and Q ≤ 0, where the
  formulas divide by zero, the filter takes its limit there, as Chromium and Firefox do.
- **The compressor** has the spec's structure: a 6 ms look-ahead, the curve (identity to `threshold`, a quadratic
  soft knee to `threshold + knee`, then slope 1/`ratio`), an envelope that falls at the `attack` time constant and
  recovers (in dB) at the `release` one, and the makeup gain `(1 / curve(1.0))^0.6`. `reduction` is the
  envelope's gain in dB, without makeup, as browsers report it. The curve's knee and the envelope's shapes are
  this runtime's (the spec leaves them to the implementation), so levels are close to Chromium's, not identical.
- **AudioBuffer data** is copied to the mixer when a source starts (when the spec acquires the content), and only
  if it may have changed since the last copy: `getChannelData` and `copyToChannel` mark it changed. Writes through
  an array from `getChannelData` before a `start()` are heard; writes after that start are not, unless the page
  calls `getChannelData` again (Chromium shares the memory; the spec and Firefox, like this runtime, do not).
  Decoded buffers stay native; their JS arrays are made on first `getChannelData`.

## Threads and energy

The main thread builds nodes and buffers and queues commands; the render callback applies them at the start of a
buffer with `try_lock` and never waits on the page. It does not block and, in steady state, does not allocate or
free: buses and delay lines are allocated with their node on the main thread, and finished nodes, replaced
automation lists and buffers go to a trash list that the device's helper thread empties. The output device (AUHAL)
starts on the first `start()` on that helper thread, so the main thread never waits for Core Audio, and is torn
down a second after the last source ended, with the helper thread: an idle page has no audio thread. While the
device is off, `currentTime` follows the monotonic clock.

## Not there yet

`AudioWorklet`, `ScriptProcessorNode`, `OfflineAudioContext`, `AnalyserNode`, `ConvolverNode`,
`WaveShaperNode`, `PannerNode` and `AudioListener`, `ConstantSourceNode`, `IIRFilterNode`, channel splitters and
mergers, media element and media stream nodes, custom `PeriodicWave` shapes (they play as a sine), the
`channelCount` / `channelCountMode` / `channelInterpretation` settings (reported, not applied), more than two output
channels, sub-sample start times, and the `AudioContext` options (it runs at the device's rate). Ogg Vorbis and
WebM are not decoded. Output on Linux, Windows and Android.

## For a host

Depend on `threert-net`, call `threert_net::install(ctx, native)` on the `__native` object before the runtime JS
runs (`installRuntime()` then installs the Web Audio globals), and do what any host of the runtime already does:
`rt::set_waker` to wake the main loop, `rt::drain()` on the main thread (decode results and `ended` events arrive
through it), and `rt::reset_page()` on navigation (it silences and drops the page's graph). Test hooks:
`threert_net::capture_output(true)` plays into memory instead of the device, `take_captured()` returns it,
`encode_wav` writes it, and `device_running()` tells whether the device and its thread are up.
