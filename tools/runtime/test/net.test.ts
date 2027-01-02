// `fetch` and `WebSocket` of a packaged page, over a stand-in for the host (runtime/crates/net has the connections' tests).
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { deflateRawSync, deflateSync, gunzipSync, gzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { build } from "esbuild";

const bundle = (await build({
  stdin: { contents: 'import { installRuntime } from "../../../runtime/js/index.ts"; installRuntime();', resolveDir: import.meta.dirname, loader: "ts" },
  bundle: true, format: "iife", write: false, target: "es2022",
})).outputFiles[0].text;

const HEAD = 1, BODY = 2, ERROR = 3;
const utf8 = (s: string) => new Uint8Array(new TextEncoder().encode(s)).buffer;

function page(connections = true) {
  const asked: any[][] = [], dropped: number[] = [];
  let answer!: (kind: number, id: number, ...rest: any[]) => void;
  const net = {
    features: ["fetch", "websocket"], setHandler(f: typeof answer) { answer = f; },
    fetch: (...a: any[]) => asked.push(a), fetchAbort: (id: number) => dropped.push(id),
    utf8Decode: (b: any) => new TextDecoder().decode(new Uint8Array(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength)), utf8Encode: (s: string) => new TextEncoder().encode(s),
  };
  const sys: any = {
    now: () => 0, wakeAt() {}, requestFrame() {}, log() {},
    files: { "/data/level.json": ["a1", "application/json"] }, readAsset: (id: string) => utf8(JSON.stringify({ id })),
  };
  // (The host's buffers are the page's own kind.)
  const g: any = { ArrayBuffer, Uint8Array, __boot: { url: "http://game.test/", width: 1, height: 1, dpr: 1 }, __native: connections ? { sys, net } : { sys } };
  runInNewContext(bundle, g);
  return { g, asked, dropped, answer: (...a: Parameters<typeof answer>) => answer(...a) };
}
const failure = (p: Promise<unknown>) => p.then(() => "no failure", (e) => `${e.name}: ${e.message}`);

test("a page's own files come from its package, everything else from the network", async () => {
  const { g, asked, answer } = page();
  assert.equal((await (await g.fetch("data/level.json")).json()).id, "a1");
  assert.equal((await g.fetch("/not-there.json")).status, 404);
  assert.equal(asked.length, 0);

  const reply = g.fetch("https://scores.test/top#x", { method: "POST", body: "7" });
  const [id, method, url, , body] = asked[0];
  assert.deepEqual([method, url, body], ["POST", "https://scores.test/top", "7"]);
  answer(HEAD, id, 200, "OK", ["content-type", "text/plain"], url, false, false);
  answer(BODY, id, utf8("好"));
  const r = await reply;
  assert.deepEqual([r.status, r.type, r.headers.get("content-type"), await r.text()], [200, "cors", "text/plain", "好"]);
});

test("a range of a page's own file is read off its thread", async () => {
  const { g } = page(false), sys = g.__native.sys, asked: number[][] = [];
  let polls = 0;
  sys.readAssetRange = (_: string, offset: number, bytes: number) => asked.push([offset, bytes]);
  sys.takeAssetRange = (ticket: number) => ++polls < 3 ? null : new Uint8Array([1, 2, 3, 4, 5, 6]).slice(...[asked[ticket - 1][0], asked[ticket - 1][0] + asked[ticket - 1][1]]).buffer;
  g.setTimeout = (done: () => void) => queueMicrotask(done);
  const ranged = (range: string) => g.fetch("data/level.json", { headers: { range } });
  const part = await ranged("bytes=2-4");
  assert.deepEqual([part.status, part.headers.get("content-range"), [...new Uint8Array(await part.arrayBuffer())]], [206, "bytes 2-4/*", [3, 4, 5]]);
  assert.equal(polls, 3);
  // The end of the file cuts it short, and past the end there is nothing.
  assert.equal((await ranged("bytes=4-99")).headers.get("content-range"), "bytes 4-5/*");
  assert.equal((await ranged("bytes=9-12")).status, 416);
  // Other forms of a range get the whole file, as the standard allows.
  assert.equal((await ranged("bytes=-2")).status, 200);
});

test("a page unpacks on a thread of the host, in all formats of the standard", async () => {
  const { g } = page(), { net } = g.__native, asked: string[] = [];
  assert.equal(g.DecompressionStream, undefined, "a host that cannot unpack does not say it can");
  const unpackers: Record<string, (b: Uint8Array) => Uint8Array> = { gzip: gunzipSync, deflate: inflateSync, "deflate-raw": inflateRawSync };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  net.unpack = (format: string, bytes: Uint8Array, done: (out: ArrayBuffer | null, why?: string) => void) => {
    asked.push(format);
    void held.then(() => {
      try { done(new Uint8Array(unpackers[format](bytes)).buffer); } catch { done(null, "not valid"); }
    });
  };
  runInNewContext(bundle, g);
  assert.equal(g.CompressionStream, undefined, "only what the host has");

  const text = "the same words ".repeat(5000);
  const unpack = (format: string, bytes: Uint8Array) => new g.Response(new g.Blob([bytes]).stream().pipeThrough(new g.DecompressionStream(format)));
  const reading = ([["gzip", gzipSync], ["deflate", deflateSync], ["deflate-raw", deflateRawSync]] as const)
    .map(([format, pack]) => unpack(format, new Uint8Array(pack(text))).text());
  let ready = false;
  void Promise.race(reading).then(() => { ready = true; });
  // The page goes on while the host works.
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual([asked, ready], [["gzip", "deflate", "deflate-raw"], false]);
  release();
  assert.deepEqual(await Promise.all(reading), [text, text, text]);

  assert.equal(await failure(unpack("gzip", new Uint8Array([1, 2, 3])).arrayBuffer()), "TypeError: not valid");
  assert.throws(() => new g.DecompressionStream("br"), (e: any) => e.name === "TypeError");
  const once = new g.DecompressionStream("gzip"), stream = () => new g.Blob([new Uint8Array(gzipSync("a"))]).stream();
  assert.equal(await new g.Response(stream().pipeThrough(once)).text(), "a");
  assert.throws(() => stream().pipeThrough(once), (e: any) => e.name === "TypeError");
});

test("a failure reads as it does in a browser", async () => {
  const { g, asked, dropped, answer } = page();
  const start = (init?: object) => { const reply = g.fetch("https://scores.test/", init); return { reply, id: asked.at(-1)![0] }; };
  const head = (id: number) => answer(HEAD, id, 200, "OK", [], "https://scores.test/", false, false);

  const refused = start();
  answer(ERROR, refused.id, "net::ERR_CONNECTION_REFUSED");
  assert.equal(await failure(refused.reply), "TypeError: Failed to fetch");

  for (const [read, words] of [[(r: any) => r.text(), "Failed to fetch"], [(r: any) => r.body.getReader().read(), "network error"]] as const) {
    const cut = start();
    head(cut.id);
    const reading = failure(read(await cut.reply));
    answer(ERROR, cut.id, "net::ERR_CONTENT_LENGTH_MISMATCH");
    assert.equal(await reading, `TypeError: ${words}`);
  }

  const control = new g.AbortController(), left = start({ signal: control.signal });
  control.abort();
  assert.equal(await failure(left.reply), "AbortError: signal is aborted without reason");
  assert.deepEqual(dropped, [left.id]);
});

test("a host says whether it has connections", async () => {
  assert.deepEqual([...page().g.ThreeRT.capabilities.network], ["fetch", "websocket"]);
  const { g } = page(false);
  assert.deepEqual([...g.ThreeRT.capabilities.network], []);
  assert.equal(g.WebSocket, undefined);
  assert.equal((await g.fetch("data/level.json")).status, 200);
  assert.equal(await failure(g.fetch("https://scores.test/")), "TypeError: This application loads local assets only");
});
