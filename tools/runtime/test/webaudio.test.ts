// The Web Audio classes of runtime/js/net.ts over a fake `__native.net`: AudioBuffer (validation, copies, the
// acquire-once cache), AudioBufferSourceNode (buffer rules, start arguments, loop, ended), BiquadFilterNode,
// DynamicsCompressorNode, StereoPannerNode, decodeAudioData (callbacks, promise, detaching, errors), and the globals.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { build } from "esbuild";

type Call = [string, ...any[]];
const calls: Call[] = [];
let nextId = 100;
let handler: (kind: number, id: number, ...a: any[]) => void = () => {};
const stores = new Map<number, { rate: number; len: number; channels: (Float32Array | null)[] }>();
const decodes: { data: ArrayBuffer; rate: number; cb: (...a: any[]) => void }[] = [];
const log = (...c: Call) => { calls.push(c); };
const last = (name: string) => calls.filter((c) => c[0] === name).at(-1);
const count = (name: string) => calls.filter((c) => c[0] === name).length;

const net = {
  setHandler(fn: typeof handler) { handler = fn; },
  audioRate: () => 48000,
  audioCreate: () => nextId++,
  audioTime: () => 1.5,
  audioSuspend() {}, audioResume() {}, audioClose() {},
  audioNode: (ctx: number, kind: number) => { const id = nextId++; log("node", id, kind, ctx); return id; },
  audioConnect: (...a: any[]) => log("connect", ...a),
  audioDisconnect: (...a: any[]) => log("disconnect", ...a),
  audioParam: (node: number, i: number, v: number, evs: Float64Array) => log("param", node, i, v, Array.from(evs)),
  audioParamValue: (_evs: Float64Array, intrinsic: number) => intrinsic,
  audioWave: (...a: any[]) => log("wave", ...a),
  audioFilter: (...a: any[]) => log("filter", ...a),
  audioFilterResponse: (type: number, f: number, q: number, g: number, d: number, rate: number, freqs: Float32Array, mag: Float32Array, phase: Float32Array) => {
    log("response", type, f, q, g, d, rate);
    freqs.forEach((x, i) => { mag[i] = x / 1000; phase[i] = -x / 1000; });
  },
  audioStart: (...a: any[]) => log("start", ...a),
  audioStop: (...a: any[]) => log("stop", ...a),
  audioLoop: (...a: any[]) => log("loop", ...a),
  audioWantEnded: (...a: any[]) => log("wantEnded", ...a),
  audioRelease: (...a: any[]) => log("release", ...a),
  audioReduction: () => -3.25,
  audioBufferStore: (id: number, rate: number, len: number, channels: (Float32Array | null)[]) => {
    const nid = id || nextId++;
    stores.set(nid, { rate, len, channels: channels.map((c) => (c ? Float32Array.from(c) : null)) });
    log("store", nid, channels.map((c) => (c ? Array.from(c.subarray(0, 4)) : null)));
    return nid;
  },
  audioBufferRead: (id: number, ch: number) => { log("read", id, ch); return Float32Array.from({ length: stores.get(id)!.len }, (_, i) => ch + i / 10); },
  audioBufferRelease: (id: number) => { stores.delete(id); },
  audioSetBuffer: (...a: any[]) => log("setBuffer", ...a),
  audioDecode: (data: ArrayBuffer, rate: number, cb: (...a: any[]) => void) => { decodes.push({ data, rate, cb }); },
  utf8Decode: (b: ArrayBuffer | ArrayBufferView) => new TextDecoder().decode(b),
  utf8Encode: (s: string) => new TextEncoder().encode(s),
};

const g = globalThis as any;
g.__boot = { width: 800, height: 600, dpr: 1, url: "https://pet.example/", title: "", lang: "en-US" };
g.__native = {
  sys: { now: () => 0, wakeAt() {}, requestFrame() {}, log() {}, navigate() {}, storageGet: () => null, storageSet() {}, locale: () => "en-US", randomBytes: (a: any) => a },
  net,
};
// bundled first: its imports use TypeScript that node's type stripping doesn't take
const out = await build({ entryPoints: [join(import.meta.dirname, "../../../runtime/js/net.ts")], bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent" });
const mod = await import("data:text/javascript," + encodeURIComponent(out.outputFiles[0].text));
mod.installNet();
const { AudioContext, AudioBuffer, AudioBufferSourceNode, BiquadFilterNode, DynamicsCompressorNode, StereoPannerNode } = mod;

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("Web Audio globals", () => {
  it("registers the new constructors and factories", () => {
    for (const k of ["AudioBuffer", "AudioBufferSourceNode", "BiquadFilterNode", "DynamicsCompressorNode", "StereoPannerNode", "AudioContext", "webkitAudioContext"]) {
      assert.equal(typeof g[k], "function", k);
    }
    const ctx = new AudioContext();
    assert.ok(ctx.createBuffer(1, 10, 48000) instanceof AudioBuffer);
    assert.ok(ctx.createBufferSource() instanceof AudioBufferSourceNode);
    assert.ok(ctx.createBiquadFilter() instanceof BiquadFilterNode);
    assert.ok(ctx.createDynamicsCompressor() instanceof DynamicsCompressorNode);
    assert.ok(ctx.createStereoPanner() instanceof StereoPannerNode);
    assert.deepEqual(calls.filter((c) => c[0] === "node").slice(-4).map((c) => c[2]), [3, 4, 5, 6]);
  });
});

describe("AudioBuffer", () => {
  it("validates its options like Chromium", () => {
    const err = (f: () => void, name: string) => assert.throws(f, (e: any) => e.name === name);
    err(() => new AudioBuffer({ length: 0, sampleRate: 48000 }), "NotSupportedError");
    err(() => new AudioBuffer({ length: 1, numberOfChannels: 0, sampleRate: 48000 }), "NotSupportedError");
    err(() => new AudioBuffer({ length: 1, numberOfChannels: 33, sampleRate: 48000 }), "NotSupportedError");
    err(() => new AudioBuffer({ length: 1, sampleRate: 1000 }), "NotSupportedError");
    assert.throws(() => new AudioBuffer({ sampleRate: 48000 } as any), TypeError);
    const b = new AudioBuffer({ length: 4800, numberOfChannels: 2, sampleRate: 48000 });
    assert.equal(b.duration, 0.1);
    assert.equal(b.numberOfChannels, 2);
    assert.equal(b.getChannelData(1), b.getChannelData(1));
    err(() => b.getChannelData(2), "IndexSizeError");
  });

  it("copies from and to channels within bounds", () => {
    const b = new AudioBuffer({ length: 6, sampleRate: 48000 });
    b.copyToChannel(Float32Array.of(1, 2, 3), 0, 4); // only two fit
    assert.deepEqual(Array.from(b.getChannelData(0)), [0, 0, 0, 0, 1, 2]);
    const d = new Float32Array(4);
    b.copyFromChannel(d, 0, 3);
    assert.deepEqual(Array.from(d), [0, 1, 2, 0]);
    b.copyFromChannel(d, 0, 99); // past the end: nothing
    assert.throws(() => b.copyFromChannel(d, 1), (e: any) => e.name === "IndexSizeError");
    assert.throws(() => b.copyToChannel([1] as any, 0), TypeError);
  });
});

describe("AudioBufferSourceNode", () => {
  it("copies a buffer to native once, again only after it may have changed", () => {
    const ctx = new AudioContext();
    const buf = ctx.createBuffer(1, 8, 48000);
    buf.getChannelData(0).set([0.5, -0.5]);
    const stores0 = count("store");
    const a = ctx.createBufferSource();
    a.buffer = buf;
    assert.equal(count("store"), stores0, "not acquired before start");
    a.start(0);
    assert.equal(count("store"), stores0 + 1);
    const id = last("store")![1];
    assert.deepEqual(last("store")![2], [[0.5, -0.5, 0, 0]]);
    assert.deepEqual(last("setBuffer"), ["setBuffer", a._id, id]);
    // unchanged: a second source reuses the stored content
    const b = ctx.createBufferSource();
    b.buffer = buf;
    b.start(0);
    assert.equal(count("store"), stores0 + 1);
    assert.deepEqual(last("setBuffer"), ["setBuffer", b._id, id]);
    // getChannelData hands out a writable view: the next start copies again, under the same id
    buf.getChannelData(0)[0] = 0.25;
    const c = ctx.createBufferSource();
    c.buffer = buf;
    c.start(0);
    assert.equal(count("store"), stores0 + 2);
    assert.equal(last("store")![1], id);
    assert.equal(last("store")![2][0][0], 0.25);
    buf.copyToChannel(Float32Array.of(0.75), 0);
    const d = new AudioBufferSourceNode(ctx, { buffer: buf });
    d.start();
    assert.equal(count("store"), stores0 + 3);
  });

  it("acquires on assignment once started, and sets a buffer only once", () => {
    const ctx = new AudioContext();
    const s = ctx.createBufferSource();
    s.start(0.5);
    assert.deepEqual(last("setBuffer"), ["setBuffer", s._id, 0]);
    const buf = ctx.createBuffer(2, 4, 44100);
    s.buffer = buf;
    assert.equal(last("setBuffer")![2], last("store")![1]);
    assert.deepEqual(last("store")![2], [null, null], "untouched channels are silent natively");
    assert.throws(() => { s.buffer = buf; }, (e: any) => e.name === "InvalidStateError");
    s.buffer = null;
    assert.throws(() => { s.buffer = buf; }, (e: any) => e.name === "InvalidStateError");
    assert.throws(() => { (s as any).buffer = {}; }, TypeError);
  });

  it("passes start(when, offset, duration) through and validates it", () => {
    const ctx = new AudioContext();
    const s = ctx.createBufferSource();
    assert.throws(() => s.start(0, -1), RangeError);
    assert.throws(() => s.start(0, 0, -1), RangeError);
    assert.throws(() => s.start(-1), RangeError);
    assert.throws(() => s.start(0, NaN), TypeError);
    s.start(2, 0.25, 0.5);
    assert.deepEqual(last("start"), ["start", s._id, 2, 0.25, 0.5]);
    assert.throws(() => s.start(3), (e: any) => e.name === "InvalidStateError");
    const t = ctx.createBufferSource();
    t.start();
    assert.deepEqual(last("start"), ["start", t._id, 0, 0, -1], "no duration: to the end");
    const o = ctx.createOscillator();
    o.start(1);
    assert.deepEqual(last("start"), ["start", o._id, 1, 0, -1]);
  });

  it("sends loop settings, keeps playbackRate and detune k-rate", () => {
    const ctx = new AudioContext();
    const s = new AudioBufferSourceNode(ctx, { loop: true, loopStart: 0.1, loopEnd: 0.2, playbackRate: 1.5 });
    assert.deepEqual(last("loop"), ["loop", s._id, true, 0.1, 0.2]);
    s.loop = false;
    assert.deepEqual(last("loop"), ["loop", s._id, false, 0.1, 0.2]);
    assert.throws(() => { s.loopEnd = Infinity; }, TypeError);
    assert.equal(s.playbackRate.value, 1.5);
    assert.equal(s.playbackRate.automationRate, "k-rate");
    assert.throws(() => { s.detune.automationRate = "a-rate"; }, (e: any) => e.name === "InvalidStateError");
    s.playbackRate.setValueAtTime(2, 1);
    assert.deepEqual(last("param")!.slice(0, 3), ["param", s._id, 0]);
  });

  it("fires ended, through onended and listeners, even when dropped", () => {
    const ctx = new AudioContext();
    const s = ctx.createBufferSource();
    let fired = 0;
    s.onended = () => { fired++; };
    s.addEventListener("ended", () => { fired++; });
    assert.equal(last("wantEnded")![1], s._id);
    s.start(0);
    handler(20, s._id);
    assert.equal(fired, 2);
  });
});

describe("BiquadFilterNode", () => {
  it("has the spec's params, types and frequency response", () => {
    const ctx = new AudioContext();
    const f = new BiquadFilterNode(ctx, { type: "bandpass", frequency: 2300, Q: 2.5 });
    assert.deepEqual(last("filter"), ["filter", f._id, 2]);
    assert.equal(f.frequency.maxValue, 24000);
    assert.equal(f.frequency.defaultValue, 350);
    assert.equal(f.Q.defaultValue, 1);
    assert.equal(f.gain.maxValue, 1541);
    f.type = "nope" as any;
    assert.equal(f.type, "bandpass");
    f.type = "allpass";
    assert.deepEqual(last("filter"), ["filter", f._id, 7]);
    const hz = Float32Array.of(100, 1000), mag = new Float32Array(2), phase = new Float32Array(2);
    f.getFrequencyResponse(hz, mag, phase);
    assert.deepEqual(last("response"), ["response", 7, 2300, 2.5, 0, 0, 48000]);
    assert.deepEqual(Array.from(mag), [Math.fround(0.1), 1]);
    assert.throws(() => f.getFrequencyResponse(hz, new Float32Array(1), phase), (e: any) => e.name === "InvalidAccessError");
    assert.throws(() => f.getFrequencyResponse(hz, [0, 0] as any, phase), TypeError);
  });
});

describe("DynamicsCompressorNode and StereoPannerNode", () => {
  it("compressor: k-rate params with the spec's defaults, reduction from native", () => {
    const ctx = new AudioContext();
    const c = new DynamicsCompressorNode(ctx, { threshold: -14, ratio: 4 });
    assert.equal(c.threshold.value, -14);
    assert.equal(c.knee.value, 30);
    assert.equal(c.ratio.value, 4);
    assert.equal(c.attack.value, 0.003);
    assert.equal(c.release.value, 0.25);
    assert.equal(c.threshold.minValue, -100);
    assert.equal(c.attack.automationRate, "k-rate");
    assert.equal(c.channelCountMode, "clamped-max");
    assert.equal(c.reduction, -3.25);
    assert.deepEqual(last("param")!.slice(1, 4), [c._id, 2, 4]);
  });

  it("panner: pan in -1..1", () => {
    const ctx = new AudioContext();
    const p = ctx.createStereoPanner();
    assert.equal(p.pan.minValue, -1);
    assert.equal(p.pan.maxValue, 1);
    p.pan.value = -0.5;
    assert.deepEqual(last("param")!.slice(1, 4), [p._id, 0, -0.5]);
  });
});

describe("decodeAudioData", () => {
  it("resolves an AudioBuffer whose samples are read from native on first use", async () => {
    const ctx = new AudioContext();
    const data = new Uint8Array([1, 2, 3, 4]).buffer;
    let cb: any = null;
    const p = ctx.decodeAudioData(data, (b: any) => { cb = b; });
    assert.equal(data.byteLength, 0, "the page's ArrayBuffer is detached");
    const d = decodes.at(-1)!;
    assert.equal(d.rate, 48000);
    assert.deepEqual(Array.from(new Uint8Array(d.data)), [1, 2, 3, 4]);
    stores.set(555, { rate: 48000, len: 3, channels: [null, null] });
    d.cb(555, 2, 3, 48000);
    const b = await p;
    assert.equal(cb, b);
    assert.ok(b instanceof AudioBuffer);
    assert.equal(b.length, 3);
    assert.equal(b.numberOfChannels, 2);
    // a source copies nothing for an untouched decoded buffer...
    const stores0 = count("store");
    const s = ctx.createBufferSource();
    s.buffer = b;
    s.start();
    assert.equal(count("store"), stores0);
    assert.deepEqual(last("setBuffer"), ["setBuffer", s._id, 555]);
    // ... its JS arrays are made on first use ...
    const reads = count("read");
    assert.ok(Math.abs(b.getChannelData(1)[1] - 1.1) < 1e-6);
    assert.equal(count("read"), reads + 1);
    // ... and once changed, the next start sends the changed channel; the untouched one (null) keeps the decoded samples
    const s2 = ctx.createBufferSource();
    s2.buffer = b;
    s2.start();
    assert.equal(count("store"), stores0 + 1);
    assert.deepEqual(last("store"), ["store", 555, [null, [1, 1.100000023841858, 1.2000000476837158]]]);
  });

  it("rejects bad input with the spec's errors and calls the error callback", async () => {
    const ctx = new AudioContext();
    let errs: string[] = [];
    const data = new ArrayBuffer(8);
    const p = ctx.decodeAudioData(data, null, (e: any) => { errs.push(e.name); });
    decodes.at(-1)!.cb(0, "unsupported audio format");
    await assert.rejects(p, (e: any) => e.name === "EncodingError" && /unsupported audio format/.test(e.message));
    assert.deepEqual(errs, ["EncodingError"]);
    // detached by the first call
    await assert.rejects(ctx.decodeAudioData(data, null, (e: any) => { errs.push(e.name); }), (e: any) => e.name === "DataCloneError");
    await tick();
    assert.deepEqual(errs, ["EncodingError", "DataCloneError"]);
    await assert.rejects(ctx.decodeAudioData("nope" as any), TypeError);
  });
});
