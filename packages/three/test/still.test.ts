// What draws a prepared scene: which triangles it chooses, and what it makes one object of. Neither needs a GPU.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as T from "three/webgpu";
import { fit } from "../src/prepare/fit.ts";
import { describe, prepare, type Prepared } from "../src/prepare/prepare.ts";
import { StillScene, TRACED_LAYER, type StillOptions } from "../src/prepare/still.ts";
import { unite } from "../src/prepare/unite.ts";

const dataOf = ({ bytes }: Pick<Prepared, "bytes">) => { const out = new Uint8Array(bytes.size); let at = 0; for (const p of bytes.parts) { out.set(p, at); at += p.length; } return out.buffer; };
/** Every triangle that an object draws, by the places of its corners in the world, in order from the smallest. */
function triangles(mesh: T.Mesh, spans: number[][] = [[mesh.geometry.drawRange.start, Math.min(mesh.geometry.drawRange.count, mesh.geometry.index!.count)]]) {
  const { index, attributes: { position } } = mesh.geometry, out: string[] = [], p = new T.Vector3();
  mesh.updateWorldMatrix(true, false);
  for (const [start, count] of spans) for (let i = start; i < start + count; i += 3) {
    const corner = [0, 1, 2].map((k) => p.fromBufferAttribute(position, index!.getX(i + k)).applyMatrix4(mesh.matrixWorld).toArray().map((x) => (Math.round(x * 1000) / 1000 + 0).toFixed(3)).join()), least = corner.indexOf([...corner].sort()[0]);
    out.push([0, 1, 2].map((k) => corner[(least + k) % 3]).join(" "));
  }
  return out.sort();
}
type Pieces = { array: Uint32Array; count: number; triangles: number };
const piecesOf = (mesh: T.Mesh) => (mesh.geometry as unknown as Record<symbol, Pieces | undefined>)[Symbol.for("ThreeRT.pieces")];
/** A piece says where its corners begin and how many triangles it has. */
const spansOf = ({ array, count }: Pieces) => Array.from({ length: count }, (_, i) => [array[2 * i], 3 * array[2 * i + 1]]);

test("meshes that differ in numbers only become one, and look as before", () => {
  const root = new T.Group(), other = new T.Group(), box = new T.BoxGeometry(1, 2, 3), looks = [[0xff0000, 0.2, 0], [0x00ff00, 0.8, 1], [0x0000ff, 0.8, 1]].map(([color, roughness, metalness]) => new T.MeshStandardMaterial({ color, roughness, metalness }));
  const meshes = looks.map((look, i) => { const m = new T.Mesh(box, look); m.position.set(3 * i, 0, 0); m.rotation.y = i; if (i === 1) m.scale.x = -1; return m; });
  const glass = new T.Mesh(box, new T.MeshStandardMaterial({ transparent: true })), far = new T.Mesh(box, looks[0]);
  root.position.set(0, 5, 0);
  root.add(...meshes, glass);
  other.add(far);
  // three.js turns what is mirrored round again, one geometry cannot.
  const before = meshes.flatMap((m, i) => { const g = box.clone(); if (i === 1) { const a = g.index!.array; for (let k = 0; k < a.length; k += 3) [a[k + 1], a[k + 2]] = [a[k + 2], a[k + 1]]; } const c = new T.Mesh(g); c.matrixAutoUpdate = false; m.updateWorldMatrix(true, false); c.matrixWorld.copy(m.matrixWorld); c.updateWorldMatrix = () => false; return triangles(c); }).sort();
  const [one, ...more] = unite([...meshes, glass, far]);
  assert.equal(more.length, 0);
  assert.deepEqual(one.from, meshes);
  assert.deepEqual(root.children, [glass, one.mesh]);
  assert.deepEqual(other.children, [far]);
  assert.deepEqual(triangles(one.mesh), before);
  // Colour from the vertices, the other two from the picture.
  const { color, uv } = one.mesh.geometry.attributes, map = (one.mesh.material as T.MeshStandardMaterial).roughnessMap!.image as { data: Uint8Array; width: number };
  for (let i = 0; i < 3; i++) {
    const v = 24 * i, texel = 4 * (Math.floor(uv.getX(v) * map.width) + map.width * Math.floor(uv.getY(v) * map.width));
    assert.deepEqual([0, 1, 2].map((k) => color.getComponent(v, k)), looks[i].color.toArray());
    assert(Math.abs(map.data[texel + 1] / 255 - looks[i].roughness) < 0.003 && Math.abs(map.data[texel + 2] / 255 - looks[i].metalness) < 0.003);
  }
});

test("lamps that became one mesh are switched as before", () => {
  const root = new T.Group(), lamps = [1, 2].map((power) => new T.Mesh(new T.SphereGeometry(1, 8, 6), new T.MeshStandardMaterial({ color: 0, emissive: 0xffffff, emissiveIntensity: power })));
  root.add(...lamps);
  assert.equal(unite(lamps).length, 0, "nobody said that somebody looks after them");
  const [{ mesh, update }] = unite(lamps, undefined, { shining: true }), material = mesh.material as T.MeshStandardMaterial, image = material.emissiveMap!.image as { data: Uint8Array; width: number }, { uv } = mesh.geometry.attributes;
  const shines = () => [0, uv.count - 1].map((v) => image.data[4 * (Math.floor(uv.getX(v) * image.width) + image.width * Math.floor(uv.getY(v) * image.width))]);
  assert.equal(material.emissiveIntensity, 2);
  assert.equal(shines()[1], 255);
  assert(shines()[0] > 180 && shines()[0] < 194, `half as much light is 188 in sRGB, not ${shines()[0]}`);
  lamps[1].material.emissiveIntensity = 0;
  update!();
  assert.equal(material.emissiveIntensity, 1);
  assert.deepEqual(shines(), [255, 0]);
});

test("a mesh of several keeps their levels of detail", () => {
  const root = new T.Group(), ball = (x: number) => { const m = new T.Mesh(new T.SphereGeometry(1, 16, 12), new T.MeshStandardMaterial({ roughness: 0.3 + x / 10 })); m.position.x = x; root.add(m); return m; }, [a, b] = [ball(0), ball(3)], all = a.geometry.index!.count;
  const [{ levels, mesh }] = unite([a, b], (m) => (m === a ? [{ start: 0, count: all, error: 0 }, { start: 0, count: 60, error: 0.1 }] : [{ start: 0, count: all, error: 0.02 }]));
  assert.deepEqual(levels, [{ start: 0, count: 2 * all, error: 0.02 }, { start: 2 * all, count: 60 + all, error: 0.1 }]);
  assert.equal(mesh.geometry.drawRange.count, 2 * all);
});

test("a prepared scene is drawn", async (t) => {
  const root = Object.assign(new T.Group(), { static: true }), add = (name: string, g: T.BufferGeometry, x: number, y: number, z: number) => { const m = new T.Mesh(g, new T.MeshStandardMaterial({ name })); m.name = name; m.position.set(x, y, z); root.add(m); };
  add("ground", new T.PlaneGeometry(40, 40, 20, 20).rotateX(-Math.PI / 2), 0, 0, 0);
  add("knot", new T.TorusKnotGeometry(0.8, 0.25, 200, 24), -4, 1.6, 0);
  add("box", new T.BoxGeometry(1, 1, 1), 3, 0.5, 0);
  add("flag", new T.PlaneGeometry(1.5, 1, 6, 4).rotateY(Math.PI / 2), 0, 2, 3);
  const sun = new T.DirectionalLight(), eyes = new T.PerspectiveCamera();
  describe(sun, { moves: { at: [12], towards: () => ({ x: 0, y: 1, z: 0 }) }, sky: { all: () => 1 } });
  describe(eyes, { within: { area: [-9, -9, 9, 9], floor: () => 0, eyes: [1.5, 1.8] } });
  root.add(sun, eyes);
  const all = await prepare(root), { plan, bytes } = fit(all.plan, dataOf(all), { geometry: 1e9, vertex: 26, index: 2, radians: 0.0005, light: ["sky", "sun"] }), data = dataOf({ bytes });
  const looks = new Map(["ground", "knot", "box", "flag"].map((name, i) => [name, new T.MeshStandardMaterial({ name, side: T.DoubleSide, roughness: 0.2 * (i + 1) })]));
  const camera = new T.PerspectiveCamera(60, 16 / 9, 0.1, 100), scene = (options: Partial<StillOptions> = {}) => { const s = new StillScene(plan, data, { material: ({ key }) => looks.get(key), ...options }); s.choose(camera, 720, 1); return s; };
  camera.position.set(0, 1.6, 8);
  const meshes = (s: StillScene) => s.group.children.filter((m): m is T.Mesh => (m as T.Mesh).isMesh && m.visible);
  const seen = (s: StillScene) => meshes(s).flatMap((m) => { const pieces = piecesOf(m); return pieces ? triangles(m, spansOf(pieces)) : triangles(m); }).sort();
  const plain = scene();

  await t.test("a list of pieces is the same as an index of its own", () => {
    const s = scene({ pieces: true }), sent = meshes(s).filter(piecesOf);
    assert(sent.length > 0, "nothing was large enough");
    for (const m of sent) { const p = piecesOf(m)!; assert.equal(p.triangles, spansOf(p).reduce((n, [, count]) => n + count, 0) / 3); }
    assert.deepEqual(seen(s), seen(plain));
  });
  await t.test("pieces and an index of its own take turns, and each shows the same", () => {
    const s = scene({ pieces: true }), of = (on: boolean, x: number) => { camera.position.x = x; s.pieces = on; s.choose(camera, 720, 1); plain.choose(camera, 720, 1); return seen(s); };
    for (const [on, x] of [[false, 0], [false, 2], [true, 2], [false, 2], [true, -2]] as const) {
      const now = of(on, x);
      assert.equal(meshes(s).some(piecesOf), on);
      // Whoever draws the range of its index has all of it.
      if (!on) for (const m of meshes(s)) assert.deepEqual(m.geometry.drawRange, { start: 0, count: triangles(m).length * 3 });
      assert.deepEqual(now, seen(plain), `${on} at ${x}`);
    }
    camera.position.x = 0;
    plain.choose(camera, 720, 1);
  });
  await t.test("one mesh of several shows what they do", () => {
    const s = scene({ unite: true });
    assert(meshes(s).length < meshes(plain).length);
    assert.deepEqual(seen(s), seen(plain));
  });
  await t.test("each side of a sheet is drawn alone, and looks as the app says", () => {
    const flag = plain.mesh("flag (sheets)")!, look = looks.get("flag")!, material = flag.material as T.MeshStandardMaterial;
    assert.equal(material.side, T.FrontSide);
    assert.equal(looks.get("flag")!.side, T.DoubleSide);
    look.roughness = 0.11;
    look.color.set(0x123456);
    assert.equal(material.roughness, 0.11);
    assert.equal(material.color.getHex(), 0x123456);
    assert.equal((plain.mesh("ground")!.material as T.Material).side, T.DoubleSide);
  });
  await t.test("rays get a scene that stays, and no camera sees it", () => {
    const s = scene(), cut = s.traced(0.05), count = cut.children.reduce((n, m) => n + (m as T.Mesh).geometry.index!.count, 0);
    assert(count > 0);
    for (const m of cut.children) { assert.equal(m.layers.mask, (1 << TRACED_LAYER) >>> 0); assert.equal(m.userData.threeRTTraced, "only"); assert(!m.layers.test(camera.layers)); }
    assert(meshes(s).every((m) => m.userData.threeRTTraced === false));
    camera.position.set(4, 1.6, 6);
    s.choose(camera, 720, 1);
    assert.equal(cut.children.reduce((n, m) => n + (m as T.Mesh).geometry.index!.count, 0), count);
    camera.position.set(0, 1.6, 8);
  });
});
