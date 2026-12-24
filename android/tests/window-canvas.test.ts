import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: { contents: ["export {installDocument} from './runtime/dom/document.ts';", "export * from './runtime/js/core/events.ts';"].join("\n"), resolveDir: fileURLToPath(new URL("../../", import.meta.url)) },
  platform: "browser", bundle: true, format: "iife", write: false, globalName: "api",
}).outputFiles[0].text;

/** A page whose renderer made no canvas: it draws on the window's, which is no node of the document. */
function page(body = "") {
  const host: any = { atob, btoa, __native: { sys: { now: () => performance.now() } }, performance, innerWidth: 300, innerHeight: 200, addEventListener() {}, dispatchEvent: () => true, navigator: {}, location: { href: "https://example.test/" } };
  runInNewContext(bundle + ";Object.assign(globalThis,api);globalThis.__threertGpuCanvas=Object.defineProperties(new api.EventTarget(),Object.getOwnPropertyDescriptors({_ctx:{},get ownerDocument(){return globalThis.document},getBoundingClientRect:()=>({left:0,top:0,width:300,height:200})}));", host);
  const messages: any[] = [], dom = host.installDocument(`<html><body>${body}</body></html>`, { post: (m: any) => messages.push(m), surfaces: { contextFactories: new Map() } });
  return { dom, doc: dom.doc, canvas: host.__threertGpuCanvas, messages };
}

test("append and prepend put the window's canvas into the page, not its name", () => {
  for (const how of ["append", "prepend", "appendChild"]) {
    const { dom, doc, canvas, messages } = page("<p>one</p>");
    doc.body[how](canvas);
    if (how !== "appendChild") doc.body.append(" two");
    dom.flush(1e6);
    assert.equal(canvas.parentNode, doc.body);
    assert.match(messages[0].body, how === "appendChild" ? /^<p[^>]*>one<\/p>$/ : /^<p[^>]*>one<\/p> two$/);
  }
});

test("a press reaches the window's canvas once it is in the page, and goes on to its parents", () => {
  const { dom, doc, canvas } = page(), got: string[] = [];
  const press = () => { for (const phase of ["down", "up"]) dom.input({ type: "touch", phase, id: 0, x: 20, y: 30, pointerType: "mouse" }); };
  canvas.addEventListener("click", (e: any) => got.push("canvas " + e.clientX));
  doc.body.addEventListener("click", () => got.push("body"));
  doc.addEventListener("click", () => got.push("document"));
  press();
  assert.deepEqual(got.splice(0), ["body", "document"]);
  doc.body.append(canvas);
  press();
  assert.deepEqual(got.splice(0), ["canvas 20", "body", "document"]);
  assert.equal(dom.primary(), canvas);
});
