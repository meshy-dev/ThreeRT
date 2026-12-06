// WebAssembly's promise APIs on the native runtime.
//
// JavaScriptCore settles `WebAssembly.instantiate` / `compile` from its deferred-work timer, which
// runs on the platform run loop (CFRunLoop on Apple platforms). A ThreeRT host drives the page
// from its own loop — the headless renderer sleeps between frames, the Wayland wallpaper polls its
// socket — so on those hosts the promise never settles and a wasm library (a physics engine, a
// decoder) waits forever. The synchronous constructors work everywhere, so the promise APIs are
// rebuilt on them: compile on the calling thread, settle in a microtask. Streaming variants read
// the response body first.

export function installWasm() {
  const W = (globalThis as any).WebAssembly;
  if (!W || W.__threertSync) return;
  const toBytes = (src: any): any => (ArrayBuffer.isView(src) || src instanceof ArrayBuffer ? src : new Uint8Array(src));
  const settle = <T>(fn: () => T): Promise<T> => new Promise((resolve, reject) => {
    try { resolve(fn()); } catch (e) { reject(e); }
  });
  W.compile = (bytes: any) => settle(() => new W.Module(toBytes(bytes)));
  W.instantiate = (src: any, imports?: any) => settle(() => {
    if (src instanceof W.Module) return new W.Instance(src, imports);
    const module = new W.Module(toBytes(src));
    return { module, instance: new W.Instance(module, imports) };
  });
  W.compileStreaming = async (res: any) => W.compile(await (await res).arrayBuffer());
  W.instantiateStreaming = async (res: any, imports?: any) => W.instantiate(await (await res).arrayBuffer(), imports);
  W.validate ??= () => true;
  Object.defineProperty(W, "__threertSync", { value: true, configurable: true });
}
