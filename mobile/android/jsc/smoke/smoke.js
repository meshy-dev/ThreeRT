// Run by jsc-smoke after three.webgpu.iife.js. print(...) writes a line, fail(...) records a failed check, now() is a
// native monotonic clock in ms.
const check = (name, cond, got) => { if (!cond) fail(name, got === undefined ? "" : String(got)); };
const result = (name, value) => print(name, value);

// --- Modern ECMAScript -------------------------------------------------------------------------------------------
{
  class Counter {
    #n = 0;
    static #made = 0;
    static { Counter.kind = "counter"; }
    constructor() { Counter.#made++; }
    inc() { return ++this.#n; }
    get n() { return this.#n; }
    static made() { return Counter.#made; }
    has(o) { return #n in o; }
  }
  const c = new Counter();
  c.inc(); c.inc();
  check("class private fields", c.n === 2 && Counter.made() === 1 && c.has(c) && !c.has({}) && Counter.kind === "counter");
  const o = { a: { b: null } };
  check("optional chaining / nullish", o?.a?.b?.c === undefined && (o.a.b ?? 7) === 7 && o.x?.() === undefined);
  let logged = [];
  const p = new Proxy({}, { get: (t, k) => (logged.push(k), k === "x" ? 1 : Reflect.get(t, k)) });
  check("Proxy/Reflect", p.x === 1 && logged[0] === "x");
  check("BigInt", (2n ** 64n).toString() === "18446744073709551616" && BigInt.asUintN(8, 257n) === 1n);
  check("BigInt64Array", new BigInt64Array([1n, -1n])[1] === -1n);
  function* gen() { yield* [1, 2, 3]; }
  check("generators/spread", [...gen()].join() === "1,2,3");
  const { a: { b = 5 } = {}, ...rest } = { a: {}, z: 1 };
  check("destructuring", b === 5 && rest.z === 1);
  check("Array ES2023", [3, 1, 2].toSorted().join() === "1,2,3" && [1, 2, 3].findLast((x) => x < 3) === 2 && [1, 2].at(-1) === 2 && [1, 2, 3].with(0, 9)[0] === 9);
  check("Object.groupBy", Object.groupBy([1, 2, 3], (x) => (x % 2 ? "odd" : "even")).odd.length === 2);
  check("Promise.withResolvers", typeof Promise.withResolvers === "function");
  check("Set methods", typeof Set.prototype.union === "function" && new Set([1]).union(new Set([2])).size === 2);
  check("Iterator helpers", typeof Iterator === "function" && [1, 2, 3].values().map((x) => x * 2).toArray().join() === "2,4,6");
  check("RegExp named groups / lookbehind", /(?<y>\d{4})/.exec("in 2026").groups.y === "2026" && /(?<=\$)\d+/.exec("$42")[0] === "42");
  check("RegExp unicode properties", /\p{Script=Han}/u.test("中") && /^\p{L}+$/u.test("Größe"));
  check("RegExp v flag", /[\p{L}--[a-z]]/v.test("A") && !/[\p{L}--[a-z]]/v.test("a"));
  check("String.isWellFormed", "a\uD800".isWellFormed() === false);
  check("WeakRef/FinalizationRegistry", typeof WeakRef === "function" && typeof FinalizationRegistry === "function");
  check("Array.fromAsync", typeof Array.fromAsync === "function");
  check("TypedArray/DataView", new DataView(new Float32Array([1.5]).buffer).getFloat32(0, true) === 1.5);
  check("globalThis", typeof globalThis === "object" && globalThis.Math === Math);
  (async () => {
    const v = await new Promise((r) => r(40));
    globalThis.asyncResult = v + (await 2);
  })();
}

// --- Strings, case mapping, normalisation, Intl (ICU) -------------------------------------------------------------
{
  check("toUpperCase ß", "straße".toUpperCase() === "STRASSE", "straße".toUpperCase());
  check("toLowerCase İ", "İ".toLowerCase() === "i̇");
  check("toLocaleUpperCase tr", "i".toLocaleUpperCase("tr") === "İ", "i".toLocaleUpperCase("tr"));
  check("Greek final sigma", "ΟΔΟΣ".toLowerCase() === "οδος".replace(/σ$/, "ς"), "ΟΔΟΣ".toLowerCase());
  check("normalize NFC/NFD", "é".normalize("NFD").length === 2 && "é".normalize("NFC") === "é");
  check("normalize NFKC/NFKD", "ﬁ".normalize("NFKC") === "fi" && "①".normalize("NFKD") === "1");
  check("localeCompare", "a".localeCompare("b") < 0 && "a".localeCompare("A", undefined, { sensitivity: "base" }) === 0);
  const zh = ["香蕉", "苹果", "橙子"].sort(new Intl.Collator("zh").compare).join("");
  check("Intl.Collator zh pinyin", zh === "橙子苹果香蕉", zh);
  const nf = new Intl.NumberFormat("en-US").format(1234567.891);
  check("Intl.NumberFormat en", nf === "1,234,567.891", nf);
  const cny = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" }).format(1234.5);
  check("Intl.NumberFormat zh currency", cny === "¥1,234.50", cny);
  const d = new Date(Date.UTC(2026, 11, 7, 12, 0, 0));
  const df = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone: "UTC" }).format(d);
  check("Intl.DateTimeFormat en", df === "Monday, December 7, 2026", df);
  const dzh = new Intl.DateTimeFormat("zh-CN", { dateStyle: "full", timeZone: "Asia/Shanghai" }).format(d);
  check("Intl.DateTimeFormat zh", dzh === "2026年12月7日星期一", dzh);
  const pr = new Intl.PluralRules("en-US").select(1) + "," + new Intl.PluralRules("en-US", { type: "ordinal" }).select(2);
  check("Intl.PluralRules", pr === "one,two", pr);
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(-1, "day");
  check("Intl.RelativeTimeFormat", rtf === "yesterday", rtf);
  const lf = new Intl.ListFormat("en", { type: "conjunction" }).format(["a", "b", "c"]);
  check("Intl.ListFormat", lf === "a, b, and c", lf);
  const seg = [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment("é👍🏽")].length;
  check("Intl.Segmenter grapheme", seg === 2, seg);
  const dn = new Intl.DisplayNames(["zh-Hans"], { type: "region" }).of("CN");
  check("Intl.DisplayNames zh", dn === "中国", dn);
  check("toLocaleString", (1234.5).toLocaleString("en-US") === "1,234.5" && typeof new Date().toLocaleString() === "string");
  check("Date local time", new Date(2026, 0, 15, 10, 30).getHours() === 10 && !isNaN(Date.parse("2026-12-07T10:00:00Z")));
  check("Date.toString", /GMT[+-]\d{4}/.test(new Date().toString()), new Date().toString());
  result("default_locale", new Intl.NumberFormat().resolvedOptions().locale);
  result("time_zone", Intl.DateTimeFormat().resolvedOptions().timeZone);
  result("supported_locales_sample", Intl.NumberFormat.supportedLocalesOf(["en-US", "zh-CN", "fr-FR", "ja-JP"]).join(" "));
}

// --- three.js r187 (three/webgpu) ---------------------------------------------------------------------------------
{
  check("three loaded", typeof THREE === "object" && THREE.REVISION === "187", typeof THREE === "object" && THREE.REVISION);
  const t0 = now();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 100);
  camera.position.set(0, 2, 5);
  camera.lookAt(0, 0, 0);
  const material = new THREE.MeshStandardNodeMaterial({ color: 0x3366ff, roughness: 0.4 });
  const { color, uv, sin, time } = THREE.TSL;
  material.colorNode = color(0xff8800).mul(sin(time).mul(0.5).add(0.5)).mix(color(0x2266ff), uv().x);
  for (let i = 0; i < 200; i++) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
    mesh.position.set(i % 20, Math.floor(i / 20), 0);
    mesh.rotation.set(i * 0.1, i * 0.2, 0);
    scene.add(mesh);
  }
  scene.add(new THREE.DirectionalLight(0xffffff, 2));
  scene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(scene);
  check("three scene graph", scene.children.length === 201 && box.max.x > 19, box.max.x);
  const json = JSON.stringify(scene.toJSON()).length;
  result("three_construct_ms", (now() - t0).toFixed(2));
  result("three_scene_json_bytes", json);
  try {
    const r = new THREE.WebGPURenderer();
    result("three_webgpu_renderer", typeof r.init);
  } catch (e) {
    result("three_webgpu_renderer", "throws without a host: " + String(e).slice(0, 80));
  }
}

// --- CPU benchmarks: compare runs with JSC_useJIT=0 (LLInt only) / JSC_useDFGJIT=0 (Baseline only) / default -------
{
  const bench = (name, fn) => {
    const t0 = now();
    const v = fn();
    result("bench_" + name + "_ms", (now() - t0).toFixed(1) + " (" + v + ")");
  };
  bench("numeric", () => {
    let s = 0;
    for (let i = 0; i < 20_000_000; i++) s += (i % 7) * 0.5 + Math.sqrt(i & 1023);
    return Math.round(s);
  });
  bench("three_math", () => {
    const a = new THREE.Matrix4().makeRotationY(0.3), m = new THREE.Matrix4(), v = new THREE.Vector3(), q = new THREE.Quaternion();
    let s = 0;
    for (let i = 0; i < 400_000; i++) {
      m.makeRotationFromQuaternion(q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, i * 1e-4)).multiply(a);
      v.set(i, 1, 2).applyMatrix4(m).normalize();
      s += v.x;
    }
    return s.toFixed(3);
  });
  bench("objects_strings", () => {
    const map = new Map();
    let n = 0;
    for (let i = 0; i < 300_000; i++) {
      const key = "k" + (i % 5000);
      const o = map.get(key) ?? { key, hits: 0, tags: [] };
      o.hits++;
      if (o.tags.length < 4) o.tags.push(key.toUpperCase());
      map.set(key, o);
      n += o.tags.length;
    }
    return n;
  });
}

// --- WebAssembly ----------------------------------------------------------------------------------------------------
{
  result("typeof_WebAssembly", typeof WebAssembly);
  if (typeof WebAssembly === "object") {
    // (func $add (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)
    // (func $loop (param $n i32) (result f64) (local $i i32) (local $acc f64)
    //   loop  acc += f64(i) * 0.5;  i++;  br_if (i < n)  end  acc)
    const leb = (n) => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
    const section = (id, bytes) => [id, ...leb(bytes.length), ...bytes];
    const str = (s) => [s.length, ...[...s].map((c) => c.charCodeAt(0))];
    const half = [...new Uint8Array(new Float64Array([0.5]).buffer)];
    const addBody = [0x00, 0x20, 0, 0x20, 1, 0x6a, 0x0b];
    const loopBody = [0x02, 0x01, 0x7f, 0x01, 0x7c,
      0x03, 0x40, 0x20, 2, 0x20, 1, 0xb7, 0x44, ...half, 0xa2, 0xa0, 0x21, 2,
      0x20, 1, 0x41, 1, 0x6a, 0x22, 1, 0x20, 0, 0x48, 0x0d, 0, 0x0b, 0x20, 2, 0x0b];
    const bytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...section(1, [2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7c]),
      ...section(3, [2, 0, 1]),
      ...section(7, [2, ...str("add"), 0, 0, ...str("loop"), 0, 1]),
      ...section(10, [2, ...leb(addBody.length), ...addBody, ...leb(loopBody.length), ...loopBody]),
    ]);
    const t0 = now();
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
    result("wasm_instantiate_ms", (now() - t0).toFixed(2));
    check("wasm add", inst.exports.add(2, 3) === 5, inst.exports.add(2, 3));
    const N = 50_000_000;
    let t = now();
    const w = inst.exports.loop(N);
    result("bench_wasm_loop_ms", (now() - t).toFixed(1) + " (" + w + ")");
    t = now();
    let acc = 0;
    for (let i = 0; i < N; i++) acc += i * 0.5;
    result("bench_js_loop_ms", (now() - t).toFixed(1) + " (" + acc + ")");
    check("wasm loop result", w === acc, w + " vs " + acc);
  }
}
