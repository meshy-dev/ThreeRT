import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { moduleBody, moduleLoader, applyPlan, PARAMETERS } from '../runtime/modules.ts';
import { planGraph } from '../tools/graph.ts';

const origin = 'https://example.org';
const entry = origin + '/games/demo/app.html';
const renderer = 'export class R { constructor(){ this.isWebGLRenderer = true; } }';
const importMap = (imports: Record<string, string | null>) =>
  '<script type="importmap">' + JSON.stringify({ imports }) + '</script>';

function fixture(files: Record<string, string>, map = '') {
  const reads: string[] = [];
  const fetch = async (url: string, digest?: string) => {
    const path = new URL(url).pathname;
    assert.equal(new URL(url).origin, origin);
    assert.ok(Object.hasOwn(files, path), 'unplanned read ' + path);
    reads.push(path);
    const bytes = Buffer.from(files[path]);
    if (digest) assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
    return bytes;
  };
  const plan = () => planGraph(map, entry, 'main.js', fetch);
  const open = (modules: Awaited<ReturnType<typeof plan>>) => moduleLoader(entry, modules, async (url, digest) => (await fetch(url, digest)).toString());
  const run = async () => {
    const modules = await plan();
    reads.length = 0;
    const load = open(modules);
    return { load, modules, main: await load('main.js') as any };
  };
  return { files, reads, plan, open, run };
}

test('cross-directory imports pin shared modules once and instrument the renderer owner', async () => {
  const f = fixture({
    '/games/demo/main.js': `
      import { id } from 'lib/utils/id.mjs';
      export { R as Renderer } from 'engine';
      export { id };
      export const meta = import.meta.resolve('engine');
      export const lazy = () => import('lib/extra.js');`,
    '/shared/three/r.js': renderer,
    '/shared/util/id.mjs': 'export const id = import.meta.url;',
    '/shared/pkg/extra.js': 'export { id as again } from "lib/utils/id.mjs"; export const foo = 4;',
  }, importMap({ engine: '../../shared/three/r.js', 'lib/': '/shared/pkg/', 'lib/utils/': '/shared/util/' }));
  const { main, load, modules } = await f.run();
  assert.equal(modules['main.js'].path, 'migrated');
  assert.equal(modules['main.js'].referenceOffset, undefined);
  assert.equal(renderer[modules['/shared/three/r.js'].referenceOffset!], '}');
  assert.equal(main.id, origin + '/shared/util/id.mjs');
  assert.equal(main.meta, origin + '/shared/three/r.js');
  assert.ok(Object.hasOwn(main, 'Renderer'));
  assert.equal(f.reads.length, 3);
  const [a, b] = await Promise.all([main.lazy(), main.lazy()]);
  assert.equal(a, b);
  assert.equal(a.again, main.id);
  assert.equal(a.foo, 4);
  assert.equal(f.reads.length, 4);
  await assert.rejects(load('https://elsewhere.org/shared/three/r.js'), /Unknown module/);
  await assert.rejects(load('/shared/pkg/extra.js?rev=2'), /Unknown module/);
  assert.equal(f.reads.length, 4);
});

test('a host with compiled modules is asked for each body, and its refusal is the error', async () => {
  const f = fixture({ '/games/demo/main.js': 'import { two } from "./two.js"; export const four = two + two;', '/games/demo/two.js': renderer + 'export const two = 2;' });
  const modules = await f.plan(), asked: string[] = [];
  const bodies = new Map<string, string>(Object.entries(modules).map(([name, plan]) => [moduleBody(f.files['/games/demo/' + name], plan), name]));
  const g = globalThis as any;
  g.__native = { sys: { compiled(body: string, name: string) {
    asked.push(name);
    if (bodies.get(body) !== name) throw Error(name + ' is not part of this build');
    return new Function(...PARAMETERS, body);
  } } };
  try {
    assert.equal((await f.open(modules)('main.js') as any).four, 4);
    assert.deepEqual(asked.sort(), ['main.js', 'two.js']);
    bodies.clear();
    await assert.rejects(f.open(modules)('main.js'), /is not part of this build/);
  } finally { delete g.__native; }
});

test('a sibling renderer determines the light, async readback and PMREM path', async () => {
  const code = `import "./engine.js";
    export class Sun { constructor(){ this.isDirectionalLight = true; } }
    export class Env {fromEquirectangular(){} fromCubemap(){} fromScene(){}}
    export async function read(r){ r.readRenderTargetPixels(); }`;
  const modules = await fixture({ '/games/demo/main.js': code, '/games/demo/engine.js': renderer }).plan();
  const result = applyPlan(code, modules['main.js']);
  assert.match(result, /THREE\.DirectionalLight/);
  assert.match(result, /THREE\.PMREMGenerator/);
  assert.match(result, /await r\.readRenderTargetPixels/);
});

test('module admission rejects unpinned, ambiguous, cyclic, stale or escaping inputs', async () => {
  const load = (spec: string, map = '', extra = {}) =>
    fixture({ '/games/demo/main.js': renderer + 'import ' + JSON.stringify(spec) + ';', ...extra }, map).plan();
  for (const spec of ['../sibling.js', 'https://elsewhere.org/e.js', '/shared/x.js', './a?rev=3', './%2e%2e/x.js',
    './pkg%2fsub/y.js', '//example.org/a.js', './a.css', 'three']) await assert.rejects(load(spec));
  await assert.rejects(load('lib/../x.js', importMap({'lib/':'/vendor/'})), /escapes/);
  await assert.rejects(load('lib', importMap({lib:null})), /Blocked/);
  await assert.rejects(load('lib', importMap({lib:'https://elsewhere.org/lib.js'})), /outside/);
  await assert.rejects(load('lib', importMap({lib:'/vendor/pkg/index.js'}), {
    '/vendor/pkg/index.js':'import "../x.js";'
  }), /outside/);
  await assert.rejects(load('./a.js','',{'/games/demo/a.js':renderer}), /found 2/);
  await assert.rejects(load('./a.js','',{'/games/demo/a.js':'import "./main.js"'}), /Cyclic/);
  await assert.rejects(fixture({'/games/demo/main.js':'const name="a.js"; import(name);'}).plan(), /dynamic/);
  await assert.rejects(fixture({'/games/demo/main.js':'export const value = 1;'}).plan(), /found 0/);
});

test('only safe detached feature probes are nullable, raw GL drawing is rejected', async () => {
  const code = 'document.createElement("canvas").getContext("webgl2")';
  for (const expr of ['!'+code, 'const ctx='+code+', ext=ctx?.getExtension("optional")']) {
    const { modules } = await fixture({'/games/demo/main.js':renderer+expr+';'}).run();
    assert.doesNotMatch(applyPlan(renderer+expr+';',modules['main.js']), /getContext/);
  }
  for (const expr of [code+'.drawArrays(0,0,3)', '!canvas.getContext("webgl")']) {
    await assert.rejects(fixture({'/games/demo/main.js':renderer+expr+';'}).plan(), /Unconverted GL/);
  }
});

test('network order cannot reorder sibling effects or run a partially verified graph', async () => {
  const files: Record<string,string> = {
    '/games/demo/main.js': renderer + 'import "./first.js"; import "./second.js"; export const result=globalThis.__graphOrder;',
    '/games/demo/first.js': 'import "./shared.js"; globalThis.__graphOrder += "A";',
    '/games/demo/second.js': 'import "./shared.js"; globalThis.__graphOrder += "B";',
    '/games/demo/shared.js': 'globalThis.__graphOrder += "S";',
  };
  const plans = await fixture(files).plan();
  const host = globalThis as any;
  try {
    for (const fail of [true,false]) {
      host.__graphOrder = '';
      const reads: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => {release = resolve;});
      const load = moduleLoader(entry, plans, async url => {
        const key = new URL(url).pathname;
        reads.push(key);
        if (key.endsWith('first.js')) {
          await gate;
          if (fail) throw Error('digest mismatch');
        }
        return files[key];
      });
      const main = load('main.js');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(reads.length, 4);
      assert.equal(host.__graphOrder, '');
      release();
      if (fail) {
        await assert.rejects(main, /digest mismatch/);
        assert.equal(host.__graphOrder, '');
        await assert.rejects(load('main.js'), /digest mismatch/);
      } else {
        assert.equal((await main).result, 'SAB');
        assert.equal(await main, await load('main.js'));
      }
      assert.equal(reads.length, 4);
    }
  } finally {delete host.__graphOrder;}
});

test('top-level await allows sibling progress while shared initialization runs once', async () => {
  try {
    const {main} = await fixture({
      '/games/demo/main.js': renderer + 'import "./a.js"; import "./b.js"; export const order=globalThis.__graphOrder;',
      '/games/demo/a.js': 'globalThis.__graphOrder="A"; await new Promise(r=>globalThis.__resumeGraph=r); globalThis.__graphOrder+="C";',
      '/games/demo/b.js': 'globalThis.__graphOrder+="B"; globalThis.__resumeGraph();',
    }).run();
    assert.equal(main.order, 'ABC');
  } finally {
    delete (globalThis as any).__graphOrder;
    delete (globalThis as any).__resumeGraph;
  }
});
