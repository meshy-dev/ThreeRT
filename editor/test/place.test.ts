// Where an edit puts the game's objects, on real three.js objects but without a renderer: what moves as one, how the
// game's own writing goes on, what goes along, and that undo gives back exactly what the game had.
import assert from "node:assert/strict";
import { test } from "node:test";
import { placeAfter, type Round } from "../asset/asks.ts";
import { describe } from "../asset/describe.ts";
import { loadModel } from "../asset/model.ts";
import { applyPlan, seen, wayOf, type Place, type Plan, type Step, type Thing } from "../asset/plan.ts";
import { bytesOf } from "./samples.ts";

Object.assign(globalThis, { self: globalThis, location: { href: "http://game/index.html" }, requestAnimationFrame: () => 0 });
const load = (name: string): Promise<any> => import(name);
const [{ Tracker }, { Swapper }, { Colliders }, { Placer, ladder, wayTo, waysBeside, clearance, verdict }, { frames }, { saveMesh }] = await Promise.all(["track", "swap", "physics", "place", "frames", "made"].map(n => load(`../game/${n}.ts`)));
const THREE = await load("three/webgpu"), { GLTFLoader } = await load("three/addons/loaders/GLTFLoader.js"), rapier = await load("@dimforge/rapier3d-compat"), R = rapier.default ?? rapier;
await R.init();

const tracker = new Tracker(), swapper = new Swapper(tracker);
tracker.install(Tracker.listen());
tracker.onLoaded = (m: any) => swapper.prepare(m);
let time = 0;

/** A game with a scene, and the editor's hand on it. `frame`: what happens around each picture. */
function game({ physics = false } = {}) {
  tracker.assets.clear();
  const colliders = new Colliders((g: any) => tracker.original(g));
  if (physics) colliders.watch(R);
  const placer = new Placer(tracker, colliders), scene = new THREE.Scene(), saved = new Map<any, Step[]>();
  const show = (asset: any, steps: Step[]) => { saved.set(asset, steps); return tracker.silently(() => { swapper.prepareChange(asset, steps).show(); return placer.show(asset, steps, swapper.waiting) as string[]; }); };
  const frame = (game = () => {}) => { frames.count++; time += 16; colliders.meet(() => swapper.edited()); game(); tracker.settle(scene); placer.keep(); scene.updateMatrixWorld(); };
  // A click makes an asset of a mesh that the game has built in code.
  const tag = (mesh: any) => { const known = tracker.tag(mesh); return known?.copy ? known : tracker.adoptMade(mesh, saveMesh)!; }, thing = (mesh: any, name = "object", nth?: number) => ladder(mesh, `${tag(mesh).node}/${tag(mesh).primitive}`, nth, tracker).find((r: any) => r.name === name).thing;
  /** Moves what `mesh` belongs to, as a note about it would. `all`: all copies. */
  const move = (mesh: any, values: Record<string, unknown>, { what = "object", nth, all = false }: { what?: string; nth?: number; all?: boolean } = {}) => {
    const { asset, copy } = tag(mesh), before = saved.get(asset) ?? [], now = applyPlan(before, { add: [{ op: "move", ...values }] }, ["Part"], { ...(all ? {} : { on: [copy.id] }), things: { object: thing(mesh, what, nth) } }), { id } = now.at(-1)!;
    return { asset, steps: now, notes: show(asset, now), undo: () => show(asset, saved.get(asset)!.filter(s => s.id !== id)) };
  };
  return { scene, colliders, placer, show, frame, move, tag, thing };
}
const box = (x = 1, y = 1, z = 1, color = 0x808080) => new THREE.Mesh(new THREE.BoxGeometry(x, y, z), new THREE.MeshStandardMaterial({ color }));
const put = <T>(o: T, x: number, y: number, z: number): T => { (o as any).position.set(x, y, z); return o; };
const at = (o: any): number[] => { o.updateWorldMatrix(true, false); return new THREE.Vector3().setFromMatrixPosition(o.matrixWorld).toArray(); };
const close = (a: number[], b: number[], what: string, by = 1e-4) => assert.ok(a.every((v, i) => Math.abs(v - b[i]) <= by), `${what}: ${a.map(v => +v.toFixed(4))}, not ${b}`);

test("an object that the game leaves alone gets a new place of its own, and undo gives back the very numbers", () => {
  const { scene, frame, move } = game(), group = put(new THREE.Group(), 0.1, 0.2, 0.3), crate = box();
  scene.add(group.add(crate)); frame();
  const was = group.position.toArray(), { notes, undo } = move(crate, { right: 2, up: 0.5, away: 1 });
  assert.deepEqual(notes, []);
  close(at(crate), [2.1, 0.7, -0.7], "moved");
  close(group.position.toArray(), [2.1, 0.7, -0.7], "the game's own rules find it there");
  for (let i = 0; i < 5; i++) frame();
  close(at(crate), [2.1, 0.7, -0.7], "still there");
  undo();
  assert.deepEqual(group.position.toArray(), was);
  assert.ok(!Object.hasOwn(group, "updateMatrix"));
});

test("a game that goes on from an object's place takes the edit along; one that sets it anew has the edit added", () => {
  const { scene, frame, move } = game();
  // One walks, one floats up and down, one is led along a path, one is pulled home slowly, one is put back for each round.
  const all = Array.from({ length: 5 }, (_, i) => put(box(), i * 10, 1, 0)), [walks, floats, led, pulled, reset] = all;
  scene.add(...all); frame();
  let t = 0;
  const path = () => [20 + 3 * Math.sin(t), 1, 3 * Math.cos(t)], play = () => {
    t += 1 / 60;
    walks.position.z += 0.05;
    floats.position.y = 1 + 0.3 * Math.sin(t * 5);
    led.position.set(...path());
    pulled.position.lerp(new THREE.Vector3(30, 1, 0), 0.1);
  };
  for (let i = 0; i < 10; i++) frame(play);
  // Less than the game moves them in some pictures, and more.
  for (const [n, by] of [0.02, 0.4, 6].entries()) {
    const before = walks.position.z, moves = all.map(m => move(m, { right: by, up: by }));
    for (let i = 0; i < 200; i++) frame(play);
    close(at(walks), [by, 1 + by, before + 10], `walking, ${by}`, 1e-3);
    close(at(floats), [10 + by, 1 + 0.3 * Math.sin(t * 5) + by, 0], `floating, ${by}`);
    close(at(led), path().map((v, i) => i < 2 ? v + by : v), `on its path, ${by}`);
    close(at(pulled), [30 + by, 1 + by, 0], `pulled, ${by}`, 1e-3);
    frame(() => reset.position.set(40, 1, 0));
    for (let i = 0; i < 150; i++) frame(play);
    close(at(reset), [40 + by, 1 + by, 0], `a new round, ${by}`);
    const again = move(led, { up: 1 });
    assert.match(again.notes.join(), /sets its place by itself/, "the player hears of it");
    for (const m of [again, ...moves]) m.undo();
    frame(play);
    close(at(led), path(), `undone ${n}`);
    close(at(floats), [10, 1 + 0.3 * Math.sin(t * 5), 0], `undone ${n}`);
    close(at(reset), [40, 1, 0], `undone ${n}`);
  }
});

test("nobody can take a fast object's own way for the edit's, or the other way round", () => {
  assert.equal(verdict(0, 2, 2, false), "on");
  assert.equal(verdict(2, 0, 2, false), "anew");
  assert.equal(verdict(0.5, 0.5, 0.2, false), "drift");
  assert.equal(verdict(50, 50.1, 0.2, false), "jump");
  assert.equal(verdict(50, 50.1, 0.2, true), "on", "a body that the physics library throws leads its object");
});

test("a turn goes around the object's own middle, whatever turns it already, and an animation goes on in it", () => {
  const { scene, frame, move } = game(), island = put(new THREE.Group(), 5, 0, 0), pole = put(box(0.2, 2, 4), 1, 0, 0), coin = put(box(), -20, 0, 0);
  island.rotation.y = Math.PI / 2; island.scale.setScalar(2);
  // Its shape is far from its own origin, as in a level that is one file.
  pole.geometry.translate(3, 0, 0);
  scene.add(island.add(pole), coin); frame();
  const middle = (o: any) => new THREE.Box3().setFromObject(o, true).getCenter(new THREE.Vector3()).toArray(), size = (o: any) => new THREE.Box3().setFromObject(o, true).getSize(new THREE.Vector3()).toArray(), was = middle(pole), long = size(pole);
  const { undo } = move(pole, { turn: 90 });
  frame();
  close(middle(pole), was, "it stays where it is", 1e-3);
  close(size(pole), [long[2], long[1], long[0]], "a quarter turn", 1e-3);
  undo(); frame();
  close(size(pole), long, "back");
  // A coin that spins, by adding to its turn or by the clock.
  let t = 0;
  for (const spin of [() => { coin.rotation.y += 0.1; }, () => { coin.rotation.y = t += 0.1; }]) {
    coin.rotation.y = t = 0;
    const turned = move(coin, { turn: 45 });
    for (let i = 0; i < 40; i++) frame(spin);
    const e = coin.matrixWorld.elements;
    assert.ok(Math.abs(Math.sin(Math.atan2(-e[2], e[0]) - (4 + Math.PI / 4))) < 1e-3, "it spins on, turned by the edit");
    turned.undo();
  }
});

test("somebody with bones turns on the spot, also in the very first picture", async () => {
  const { scene, frame, show } = game(), one = await new Promise<any>(done => new GLTFLoader().parse(bytesOf("sprout").slice().buffer, "", (g: any) => done(g.scene)));
  scene.add(put(one, 5, 0, 2));
  // As a saved edit goes on: the game has set it up, and three.js has not drawn it yet.
  show(tracker.tag(one.getObjectByProperty("isMesh", true)).asset, applyPlan([], { add: [{ op: "move", turn: 90 }] }, ["Sprout"])); frame();
  close([...at(one), ...new THREE.Box3().setFromObject(one, true).getCenter(new THREE.Vector3()).toArray()], [5, 0, 2, 5, 0.7, 2], "it stands", 0.01);
});

test("a body that is turned turns its object, once, whether it moves by itself or the game copies every body to its mesh", () => {
  const { scene, frame, move } = game({ physics: true }), world = new R.World({ x: 0, y: 0, z: 0 }), all = [R.RigidBodyDesc.dynamic(), R.RigidBodyDesc.fixed()].map((desc, i) => {
    const mesh = put(box(1, 1, 3), i * 10, 0, 0), body = world.createRigidBody(desc.setTranslation(i * 10, 0, 0));
    world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 1.5), body); scene.add(mesh);
    return { mesh, body };
  }), step = () => { world.step(); for (const { mesh, body } of all) { mesh.position.copy(body.translation()); mesh.quaternion.copy(body.rotation()); } };
  for (let i = 0; i < 4; i++) frame(step);
  const angle = (o: any) => Math.atan2(-o.matrixWorld.elements[2], o.matrixWorld.elements[0]) * 180 / Math.PI;
  for (const { mesh, body } of all) {
    const turned = move(mesh, { turn: 30 });
    for (let i = 0; i < 4; i++) { frame(step); close([angle(mesh)], [30], `picture ${i}`, 0.01); }
    close([body.rotation().y], [Math.sin(Math.PI / 12)], "the body");
    turned.undo(); frame(step);
    close([angle(mesh), body.rotation().y], [0, 0], "undone");
  }
});

test("a body that comes after the first picture leads its object like one that was there from the start", () => {
  const { scene, frame, move } = game({ physics: true }), world = new R.World({ x: 0, y: 0, z: 0 }), o = box();
  scene.add(o); frame(); move(o, { right: 2, turn: 45 }); frame();
  const body = world.createRigidBody(R.RigidBodyDesc.dynamic()); world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.5), body);
  for (const what of ["at first", "in the next round"]) {
    body.setTranslation({ x: 0, y: 0, z: 0 }, true); body.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
    for (let i = 0; i < 5; i++) frame(() => { o.position.copy(body.translation()); o.quaternion.copy(body.rotation()); });
    const { x } = body.translation(), e = o.matrixWorld.elements;
    close([...at(o), x, body.rotation().y, Math.atan2(-e[2], e[0])], [2, 0, 0, 2, Math.sin(Math.PI / 8), Math.PI / 4], what, 1e-3);
  }
});

test("what moves is the object that a player sees: the whole tree, the machine and not the forest, the crate and not its file's nodes", async () => {
  const { scene, frame, thing } = game(), forest = new THREE.Group(), trees = Array.from({ length: 6 }, (_, i) => { const tree = put(new THREE.Group(), i * 8, 0, 0); tree.name = "tree"; tree.add(put(box(0.4, 2, 0.4), 0, 1, 0), put(box(2, 2, 2), 0, 3, 0)); return tree; });
  forest.add(...trees); scene.add(forest);
  const file = await new Promise<any>(done => new GLTFLoader().parse(bytesOf("lantern").slice().buffer, "", done)), wrapped = put(new THREE.Group(), 0, 0, 20);
  wrapped.add(file.scene); scene.add(wrapped); frame();
  const trunk = trees[2].children[0], rungs = ladder(trunk, "0/0");
  assert.deepEqual(rungs.map((r: any) => [r.name, r.stands.length, r.thing.up]), [["piece", 1, 0], ["object", 2, 1], ["group", 12, 2]]);
  assert.equal(rungs[1].object, trees[2]);
  assert.equal(rungs[1].label, "tree");
  const glass = file.scene.getObjectByProperty("isMesh", true);
  let top = glass;
  for (let i = 0; i < thing(glass).up; i++) top = top.parent;
  assert.equal(top, wrapped, "the group that the game has put somewhere");
  // A lid on a large machine that is built of many touching parts.
  const machine = put(new THREE.Group(), 0, 0, -30);
  for (let i = 0; i < 8; i++) machine.add(put(box(), i, 0.5, 0));
  scene.add(machine); frame();
  assert.equal(ladder(machine.children[3], "0/0").find((r: any) => r.name === "object").object, machine);
});

test("one of many instances moves with what stands at its place, and the others stay", () => {
  const { scene, frame, move } = game(), count = 20, grove = put(new THREE.Group(), 3, 0, 0), M = new THREE.Matrix4();
  const trunks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.2, 0.2, 2), new THREE.MeshStandardMaterial(), count), crowns = new THREE.InstancedMesh(new THREE.ConeGeometry(1, 2), new THREE.MeshStandardMaterial(), count);
  const plant = (sway = 0) => { for (let i = 0; i < count; i++) { trunks.setMatrixAt(i, M.makeRotationZ(sway).setPosition(i * 4, 1, 0)); crowns.setMatrixAt(i, M.makeRotationZ(sway).setPosition(i * 4, 3, 0)); } trunks.instanceMatrix.needsUpdate = crowns.instanceMatrix.needsUpdate = true; };
  plant(); grove.rotation.y = Math.PI / 2; scene.add(grove.add(trunks, crowns)); trunks.computeBoundingSphere(); frame();
  const where = (m: any, i: number) => { m.getMatrixAt(i, M); return new THREE.Vector3().setFromMatrixPosition(M).applyMatrix4(m.matrixWorld).toArray(); }, was = [trunks, crowns].map(m => m.instanceMatrix.array.slice());
  const { undo } = move(trunks, { right: 5, up: 1 }, { nth: 7 });
  close(where(trunks, 7), [8, 2, -28], "the trunk"); close(where(crowns, 7), [8, 4, -28], "its crown"); close(where(trunks, 6), [3, 1, -24], "the next one");
  assert.ok(trunks.boundingSphere.containsPoint(new THREE.Vector3(...where(trunks, 7)).applyMatrix4(trunks.matrixWorld.clone().invert())), "it is not left out of the picture");
  // The wind writes all of them anew for every picture.
  for (let i = 0; i < 10; i++) frame(() => plant(0.01 * i));
  close(where(trunks, 7), [8, 2, -28], "in the wind"); close(where(crowns, 6), [3, 3, -24], "the next crown");
  plant(); frame(); undo();
  assert.deepEqual([trunks, crowns].map(m => m.instanceMatrix.array.slice()), was);
});

test("a light that shines from inside goes along, and so does what it shines at; the sun and other lamps stay", () => {
  const { scene, frame, move } = game(), lamp = put(box(0.4, 1, 0.4), 2, 0.5, 0), bulb = put(new THREE.PointLight(), 2, 0.6, 0), spot = put(new THREE.SpotLight(), 2, 0.9, 0), other = put(new THREE.PointLight(), 5, 1, 0), sun = put(new THREE.DirectionalLight(), 2, 0.5, 0);
  spot.target.position.set(2, 0, 3);
  scene.add(lamp, bulb, spot, other, sun); frame();
  const { undo } = move(lamp, { away: 4 });
  frame(() => { bulb.intensity = 3; });
  close(at(bulb), [2, 0.6, -4], "the bulb"); close(at(spot), [2, 0.9, -4], "the spot light"); close(at(spot.target), [2, 0, -1], "what it shines at");
  close(at(other), [5, 1, 0], "another lamp"); close(at(sun), [2, 0.5, 0], "the sun");
  undo();
  close(at(bulb), [2, 0.6, 0], "back"); close(at(spot.target), [2, 0, 3], "back");
});

test("bodies and colliders go along, also those that come later; somebody who stands next to it stays", () => {
  const { scene, frame, move } = game({ physics: true }), world = new R.World({ x: 0, y: 0, z: 0 });
  const crate = put(box(), 0, 0.5, 0), post = put(new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 3), new THREE.MeshStandardMaterial()), 10, 1.5, 0), player = put(box(0.6, 1.8, 0.6), 10.5, 0.9, 0), ground = put(box(100, 1, 100), 0, -0.5, 0), wall = put(box(4, 2, 0.5), 0, 1, 20);
  scene.add(crate, post, player, ground, wall);
  const body = (o: any, desc: any, ...half: number[]) => { const b = world.createRigidBody(desc.setTranslation(...o.position.toArray())); world.createCollider(R.ColliderDesc.cuboid(...half), b); return b; };
  const loose = body(crate, R.RigidBodyDesc.dynamic(), 0.5, 0.5, 0.5), walker = body(player, R.RigidBodyDesc.kinematicPositionBased(), 0.3, 0.9, 0.3);
  // The post has a collider of its own, the level one body for everything.
  const pole = world.createCollider(R.ColliderDesc.cylinder(1.5, 0.2).setTranslation(10, 1.5, 0)), level = world.createRigidBody(R.RigidBodyDesc.fixed()), floor = world.createCollider(R.ColliderDesc.cuboid(50, 0.5, 50).setTranslation(0, -0.5, 0), level), bricks = world.createCollider(R.ColliderDesc.cuboid(2, 1, 0.25).setTranslation(0, 1, 20), level);
  const step = () => { world.step(); crate.position.copy(loose.translation()); crate.quaternion.copy(loose.rotation()); }, of = (o: any) => { const { x, y, z } = o.translation(); return [x, y, z]; };
  world.step(); for (let i = 0; i < 5; i++) frame(step);
  loose.setLinvel({ x: 0, y: 0, z: 3 }, true); frame(step);
  const before = at(crate), a = move(crate, { right: 0.02, up: 2 }), b = move(post, { away: 5 }), c = move(wall, { right: -3 });
  close(of(loose), [before[0] + 0.02, before[1] + 2, before[2]], "the crate's body");
  assert.ok(Math.abs(loose.linvel().z - 3) < 1e-6, "it keeps its speed");
  for (let i = 0; i < 60; i++) frame(step);
  close(at(crate), [before[0] + 0.02, before[1] + 2, before[2] + 3], "the crate slides on from there", 0.01);
  close(of(pole), [10, 1.5, -5], "the post's collider"); close(of(walker), [10.5, 0.9, 0], "the player");
  close(of(bricks), [-3, 1, 20], "the wall's part of the level"); close(of(floor), [0, -0.5, 0], "the floor");
  // The game makes the collider for a sign only when its library is ready, at the place that it remembers.
  const sign = put(box(1, 1, 0.2), 30, 0.5, 0);
  scene.add(sign); frame(step);
  move(sign, { right: 4 });
  const late = world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.1).setTranslation(30, 0.5, 0)), known = world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.1).setTranslation(...sign.position.toArray()));
  world.step(); frame(step); world.step();
  close(of(late), [34, 0.5, 0], "from the old place"); close(of(known), [34, 0.5, 0], "from the new one");
  for (const m of [a, b, c]) m.undo();
  world.step();
  assert.deepEqual(of(pole), [10, 1.5, 0]); close(of(bricks), [0, 1, 20], "back");
});

test("a body in the next round's world goes along, whether the game has freed the world before or just left it", () => {
  for (const free of [true, false]) {
    const { scene, frame, move } = game({ physics: true }), o = box(), make = () => { const world = new R.World({ x: 0, y: 0, z: 0 }), body = world.createRigidBody(R.RigidBodyDesc.dynamic()); world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.5), body); return { world, body }; };
    scene.add(o); const { world } = make(); frame(); move(o, { right: 4 }); frame();
    if (free) world.free();
    const { body } = make(); frame();
    close([body.translation().x], [4], free ? "freed" : "left");
  }
});

test("an object that the game sets back between two pictures, with a new body, goes along again", () => {
  for (const kind of ["dynamic", "fixed"]) {
    const { scene, frame, move } = game({ physics: true }), o = box();
    scene.add(o); frame(); move(o, { right: 4 });
    for (const what of ["the first round", "the second round"]) {
      // As a key does that starts the round again.
      const world = new R.World({ x: 0, y: 0, z: 0 }), body = world.createRigidBody(R.RigidBodyDesc[kind]()); world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.5), body); o.position.set(0, 0, 0);
      for (let i = 0; i < 9; i++) frame(() => o.position.copy(body.translation()));
      close([...at(o), body.translation().x], [4, 0, 0, 4], `${what}, ${kind}`);
    }
  }
});

test("a copy of a moved object starts where the game had it, and all copies go the same way", () => {
  const { scene, frame, move, show, tag } = game(), geometry = new THREE.BoxGeometry(), material = new THREE.MeshStandardMaterial(), one = put(new THREE.Mesh(geometry, material), 1, 0, 0);
  scene.add(one); frame();
  const { asset, steps } = move(one, { right: 3 }, { all: true });
  const two = one.clone();
  close(two.position.toArray(), [1, 0, 0], "a copy");
  two.position.z = 9; scene.add(two); frame(); assert.equal(tag(two).asset, asset); show(asset, steps); frame();
  close(at(two), [4, 0, 9], "and then it moves like the others"); close(at(one), [4, 0, 0], "the first");
});

test("an object whose matrix the game keeps by itself", () => {
  const { scene, frame, move } = game(), a = box(), b = put(box(), 5, 0, 0);
  for (const o of [a, b]) o.matrixAutoUpdate = false;
  a.matrix.makeTranslation(1, 0, 0); b.updateMatrix(); scene.add(a, b); frame();
  const was = a.matrix.toArray(), moves = [move(a, { up: 2, turn: 90 }), move(b, { up: 2 })];
  frame(); close(at(a), [1, 2, 0], "by its matrix"); close(at(b), [5, 2, 0], "by its values");
  for (let i = 0; i < 8; i++) frame(() => a.matrix.makeTranslation(1 + i, 0, 0));
  close(at(a), [8, 2, 0], "written anew");
  b.position.x += 1; b.updateMatrix(); frame(); close(at(b), [6, 2, 0], "put together anew");
  a.matrix.fromArray(was); for (const m of moves) m.undo();
  frame(); assert.deepEqual(a.matrix.toArray(), was); close(at(b), [6, 0, 0], "undone");
});

test("a place that was pointed out: on the ground, on a slope, under a ceiling, at a wall, beside something", () => {
  const rock = { box: new THREE.Box3(new THREE.Vector3(-1, -0.2, -1), new THREE.Vector3(1, 1, 1)), foot: new THREE.Vector3(0.1, -0.2, 0) }, P = (...v: number[]) => new THREE.Vector3(...v);
  const keeps = clearance(rock, 0);
  assert.equal(keeps, -0.2, "it sits in the ground");
  close(wayTo(rock, P(5, 2, 3), P(0, 1, 0), keeps), [4.9, 2, 3], "as deep in the ground there");
  close(wayTo(rock, P(5, 2, 3), P(0, -1, 0)), [5, 1, 3], "its top at the ceiling");
  close(wayTo(rock, P(5, 2, 3), P(1, 0.1, 0)), [6, 1.6, 3], "its side at the wall");
  assert.equal(clearance(rock, undefined), 0); assert.equal(clearance(rock, -30), 0, "it is up in the air for another reason"); assert.equal(clearance(rock, -0.203), 0);
  const other = new THREE.Box3(P(9, 0, 9), P(11, 3, 11)), beside = waysBeside(rock, other, P(1, 0, 0), P(0, 0, -1));
  close(beside.left, [7.95, 0.2, 10], "to the left of it"); close(beside.front, [10, 0.2, 12.05], "in front of it"); close(beside.top, [10, 3.2, 10], "on top of it");
});

test("a plan's moves: names of places, numbers as the player sees them, and what is refused", () => {
  const thing = { part: "0/0", up: 1, about: [0, 0, 0] as [number, number, number] }, piece = { ...thing, up: 0 };
  const place: Place = { on: ["crate#1"], things: { object: thing, piece }, sight: { right: [0, 0, 1], away: [1, 0, 0] }, spots: { spot1: { object: [4, 0.5, -2], piece: [3, 0, 0] } } };
  const steps = (plan: Plan, before: Step[] = [], p = place) => applyPlan(before, plan, ["A", "B"], p), [there] = steps({ add: [{ op: "move", to: "spot1" }] });
  assert.deepEqual(there.values, { right: -2, away: 4, up: 0.5, turn: 0 });
  assert.deepEqual([there.thing, there.on, wayOf(there)], [thing, ["crate#1"], [4, 0.5, -2]]);
  assert.deepEqual(steps({ add: [{ op: "move", to: "spot1", what: "piece", up: 1 }] })[0], { ...there, values: { right: 0, away: 3, up: 1, turn: 0 }, thing: piece });
  // The player has walked to the other side: left is another way now, and what they see moves by what they say.
  const other = { ...place, sight: { right: [0, 0, -1], away: [-1, 0, 0] } } as Place, [left] = steps({ change: [{ step: "move1", right: 1 }] }, [there], other);
  assert.deepEqual(seen(there, { sight: other.sight }).values, { right: 2, away: -4, up: 0.5, turn: 0 });
  assert.deepEqual(wayOf(left), [4, 0.5, -1]);
  assert.deepEqual(steps({ change: [{ step: "move1", right: 2 }] }, [there], other), [there], "the same again changes nothing");
  // Numbers beside a place go on from there.
  assert.deepEqual(wayOf(steps({ change: [{ step: "move1", to: "spot1", up: 1 }] }, [there])[0]), [4, 1.5, -2]);
  const refused = (plan: Plan, why: RegExp, p = place) => assert.throws(() => steps(plan, [there], p), why);
  refused({ add: [{ op: "move", to: "spot2" }] }, /no place "spot2".*Allowed: spot1.*"op":"move"/);
  refused({ add: [{ op: "move", to: "spot1" }] }, /only numbers/, {});
  refused({ add: [{ op: "move", what: "lid" }] }, /called "lid".*object, piece/);
  refused({ add: [{ op: "move", part: "A", up: 1 }] }, /whole object/);
  refused({ add: [{ op: "move", right: 1e6 }] }, /-10000 to 10000/);
  refused({ add: [{ op: "flatten", where: "top", to: "spot1" }] }, /no value called "to"/);
});

test("a place is where the player has pointed, whatever else a plan or somebody else does to the moves", () => {
  const thing: Thing = { part: "0/0", up: 1, about: [0, 0, 0] }, piece = { ...thing, up: 0 }, things = { object: thing, piece }, at: Place = { on: ["crate#1"], things, sight: { right: [1, 0, 0], away: [0, 0, -1] } };
  const move = (id: string, right: number, away = 0, t = thing): Step => ({ id, op: "move", values: { right, away, up: 0, turn: 0 }, on: ["crate#1"], thing: t, right: [1, 0, 0], away: [0, 0, -1], up: [0, 1, 0], seed: 1 });
  const had = [move("move1", 5), move("move2", 0, 2), { ...move("move3", 9), on: ["crate#2"] }], point = (steps: Step[]): Round => ({ ask: { for: "place", say: "" }, reply: { spot: { on: "the floor", facing: "up", from: { right: 0, away: 0, up: 0 }, moves: { object: [-3, 0, 5], piece: [1, 0, 0] } } }, steps });
  const place = placeAfter(at, [point(had)]), sum = (steps: Step[], up = 1) => steps.filter(s => s.on![0] === "crate#1" && s.thing!.up === up).map(wayOf).reduce((a, b) => a.map((v, i) => v + b[i]) as typeof a, [0, 0, 0]);
  // It stood at 5, 0, -2 when the player clicked 2, 0, 3.
  const plans: Plan[] = [
    { add: [{ op: "move", to: "spot1" }] }, { change: [{ step: "move1", to: "spot1" }] }, { remove: ["move1"], add: [{ op: "move", to: "spot1" }] }, { remove: ["move1", "move2"], add: [{ op: "move", to: "spot1" }] },
    { change: [{ step: "move1", to: "spot1" }, { step: "move2", away: 0 }] }, { remove: ["move2"], change: [{ step: "move1", to: "spot1" }] }, { change: [{ step: "move1", right: 0 }], add: [{ op: "move", to: "spot1" }] },
  ];
  for (const plan of plans) close(sum(applyPlan(had, plan, ["A"], place)), [2, 0, 3], JSON.stringify(plan));
  // Undone while the model still thinks.
  close(sum(applyPlan(had.slice(1), { add: [{ op: "move", to: "spot1" }] }, ["A"], place)), [2, 0, 3], "after an undo");
  // A step about a piece takes the piece's way, also when the plan does not say so.
  const lid = [...had, move("move4", 0.4, 0, piece)];
  close(sum(applyPlan(lid, { change: [{ step: "move4", to: "spot1" }] }, ["A"], placeAfter(at, [point(lid)])), 0), [1.4, 0, 0], "the lid");
  assert.throws(() => applyPlan([...had, move("move4", 1, 0, { ...thing, part: "2/0", up: 0 })], { change: [{ step: "move4", to: "spot1" }] }, ["A"], place), /something else than what was clicked/);
  // Another part was clicked since: what was measured for the first one is not for that.
  const cap = { ...piece, part: "2/0" }, later = placeAfter(at, [point(had), { ask: { for: "part", say: "" }, reply: { part: { name: "Cap", at: [0, 1, 0], facing: [0, 1, 0], side: "top", height: 1, things: { object: thing, piece: cap } } } }]);
  assert.deepEqual([later.at, later.things!.piece, Object.keys(later.spots!.spot1)], [[0, 1, 0], cap, ["object"]]);
  assert.throws(() => applyPlan(had, { add: [{ op: "move", what: "piece", to: "spot1" }] }, ["A"], later), /way to spot1 for piece.*again/);
});

test("a move is about the object that was clicked, also when the game makes more of them later", () => {
  const { scene, frame, show, tag, thing } = game(), geometry = new THREE.BoxGeometry(), material = new THREE.MeshStandardMaterial(), one = new THREE.Mesh(geometry, material);
  scene.add(one); frame();
  const { asset, copy } = tag(one), place: Place = { copy: copy.id, things: { object: thing(one) } }, plan: Plan = { add: [{ op: "move", right: 5 }] };
  const steps = applyPlan([], plan, ["A"], place);
  show(asset, steps);
  const two = put(new THREE.Mesh(geometry, material), 0, 0, 8);
  scene.add(two); frame(); tag(two); show(asset, steps); frame();
  close(at(one), [5, 0, 0], "the clicked one"); close(at(two), [0, 0, 8], "a later one");
  assert.deepEqual([steps[0].on, applyPlan([], plan, ["A"], { ...place, all: true })[0].on, applyPlan([], { add: [{ op: "smooth" }] }, ["A"], place)[0].on], [[copy.id], undefined, undefined]);
});

test("a room, a level, a camera and a skeleton are not what moves with the thing in them; a player at the start is", () => {
  const { scene, frame, move } = game(), names = (o: any) => ladder(o, "0/0").map((r: any) => [r.name, r.object.name]), named = <T>(o: T, name: string): T => Object.assign(o as any, { name });
  const room = named(new THREE.Group(), "room"), sofa = named(put(box(2.2, 0.8, 0.9), 0, 0.4, -3.4), "sofa"), bed = named(put(box(1.6, 0.6, 2), -3, 0.3, -2.9), "bed");
  room.add(named(put(box(8, 0.1, 8), 0, -0.05, 0), "floor"), put(box(8, 3, 0.1), 0, 1.5, -4), put(box(0.1, 3, 8), -4, 1.5, 0), sofa, bed); scene.add(room);
  const camera = named(put(new THREE.PerspectiveCamera(), 2, 1.7, 5), "camera"), gun = named(put(box(0.1, 0.1, 0.5), 0.3, -0.25, -0.6), "gun"), hips = named(put(new THREE.Bone(), 0, 1.1, 0), "hips"), hand = put(new THREE.Bone(), 0.4, 0.2, 0), sword = named(put(box(0.1, 1, 0.1), 0, 0.4, 0), "sword");
  scene.add(camera.add(gun), hips.add(hand.add(sword)));
  const player = named(new THREE.Group(), "player"), body = put(box(0.5, 1.8, 0.5), 0, 0.9, 0), pivot = new THREE.Group(), planet = named(put(box(), 9, 0, 0), "planet");
  scene.add(player.add(body), pivot.add(planet)); frame();
  assert.deepEqual([names(sofa)[0], names(bed)[0], names(gun)[0], names(sword)[0]], [["object", "sofa"], ["object", "bed"], ["object", "gun"], ["object", "sword"]]);
  assert.deepEqual([names(body), names(planet)], [[["object", "player"]], [["object", "planet"]]]);
  move(gun, { right: -0.3 }); move(sword, { up: 0.2 }); move(body, { right: 5 }); frame();
  close(camera.position.toArray(), [2, 1.7, 5], "the camera"); close(at(gun), [2, 1.45, 4.4], "the gun"); close(hips.position.toArray(), [0, 1.1, 0], "the hips"); close(at(sword), [0.4, 1.9, 0], "the sword");
  // It turns on the spot and not around the start.
  frame(() => { player.rotation.y = Math.PI; }); close(at(body), [5, 0.9, 0], "the player");
});

test("the camera, a bone and the group of all enemies never stand for the thing in them, and what has a wide foot is no room", () => {
  const { scene, frame } = game(), names = (o: any) => ladder(o, "0/0").map((r: any) => [r.name, r.object.name]), named = <T>(o: T, name: string): T => Object.assign(o as any, { name }), group = (name: string, ...of: any[]) => named(new THREE.Group().add(...of), name);
  const camera = put(new THREE.PerspectiveCamera(), 2, 1.7, 5), barrel = named(put(box(0.05, 0.05, 0.5), 0.3, -0.2, -0.8), "barrel");
  scene.add(camera.add(barrel, put(box(0.05, 0.2, 0.1), 0.3, -0.3, -0.6)));
  // A robot whose stiff parts hang on bones.
  const hips = put(new THREE.Bone(), 0, 1, 0), neck = put(new THREE.Bone(), 0, 0.6, 0), head = named(put(box(0.4, 0.4, 0.4), 0, 0.2, 0), "head"), robot = group("robot", hips.add(put(box(0.6, 0.6, 0.4), 0, 0.2, 0), put(box(0.5, 0.9, 0.3), 0, -0.55, 0), neck.add(head)));
  // One enemy is left, and its own groups are at 0.
  const zombie = named(put(new THREE.Group().add(new THREE.Group().add(put(box(0.6, 1.8, 0.4), 0, 0.9, 0))), 10, 0, 5), "zombie"), enemies = group("enemies", zombie);
  const boat = group("boat", put(box(2, 0.8, 5), 0, 0.4, 0), put(box(0.1, 3, 0.1), 0, 2.3, 1), put(box(1, 1, 1), 0, 1.3, -1)), raft = group("raft", ...[-1, 0, 1].map(x => put(box(0.95, 0.5, 4), x, 0.25, 0)));
  const castle = group("castle", put(box(12, 1.5, 12), 0, 0.75, 0), ...[[-4, -4], [4, -4], [4, 4], [-4, 4]].map(([x, z]) => put(box(2, 6, 2), x, 4.5, z)));
  boat.position.x = 40; raft.position.x = 60; castle.position.x = 90; scene.add(robot, enemies, boat, raft, castle); frame();
  assert.deepEqual([names(barrel), names(head).find(([n]: string[]) => n === "object")], [[["object", "barrel"]], ["object", "robot"]]);
  assert.deepEqual(names(zombie.children[0].children[0]), [["object", "zombie"]]);
  for (const o of [boat, raft, castle]) for (const part of o.children) assert.equal(ladder(part, "0/0").find((r: any) => r.name === "object").object, o, o.name);
});

test("what the game has put into a hand moves without the one who holds it", async () => {
  const { scene, frame, move } = game(), [knight, lantern] = await Promise.all(["sprout", "lantern"].map(n => new Promise<any>(done => new GLTFLoader().parse(bytesOf(n).slice().buffer, "", (g: any) => done(g.scene))))); let hand: any;
  knight.traverse((o: any) => { if (o.isBone) hand = o; });
  hand.add(lantern); lantern.scale.setScalar(0.3); scene.add(put(knight, 3, 0, 0)); frame();
  const [x, y, z] = at(lantern); move(lantern.getObjectByProperty("isMesh", true), { up: 0.2 }); frame();
  close([...at(knight), ...at(lantern)], [3, 0, 0, x, y + 0.2, z], "the lantern");
});

test("a game that puts an object somewhere once more, or takes it along, has its picture and its rules in one place", () => {
  const { scene, frame, move } = game(), player = put(box(), 0, 1, 0), coin = put(box(), 4, 0.5, 0), cart = put(box(), 10, 0, 0), foe = put(box(), 3, 0.5, 0);
  scene.add(player, coin, cart, foe); frame();
  move(player, { right: 5 }); move(coin, { right: 2 }); move(cart, { right: 15 }); move(foe, { right: 3 });
  const agree = (o: any, what: string) => close(at(o), o.position.toArray(), what);
  for (let i = 0; i < 30; i++) frame(() => { player.position.z -= 0.1; cart.position.x = Math.min(20, cart.position.x + 0.05); });
  agree(cart, "held at the edge"); close([cart.position.x], [20], "at the edge");
  frame(() => player.position.set(0, 1, 0)); agree(player, "back at the start");
  frame(() => coin.position.set(-4, 0.5, -5)); agree(coin, "a coin that comes back elsewhere");
  // Its new place is by chance the one where it was before the edit.
  const gem = put(box(), 4, 0.2, 5); scene.add(gem); frame(); move(gem, { right: 3 }); frame(() => scene.remove(gem));
  frame(() => { scene.add(gem); gem.position.set(1, 0.2, 5); }); frame(); frame();
  agree(gem, "a gem that comes back"); close(at(gem), [4, 0.2, 5], "a gem that comes back");
  // It goes for the player by its own place.
  for (let i = 0; i < 200; i++) frame(() => foe.position.lerp(player.position, 0.1));
  agree(foe, "who follows the player");
  // Something slow that comes by its old place does not leap.
  const cloud = put(box(), 0, 9, 0); scene.add(cloud); frame(); move(cloud, { right: 30 });
  for (let i = 0, x = 30; i < 4000; i++) { frame(() => { cloud.position.x -= 0.01; }); assert.ok(Math.abs(at(cloud)[0] - x) < 0.02, `picture ${i}`); x = at(cloud)[0]; }
});

test("a thing that the game takes into its hand is where the hand is, and stays where the game puts it down", () => {
  const { scene, frame, move, show, tag } = game(), player = put(new THREE.Group(), 12, 0, 5), swords = [0, 1].map(i => put(box(0.1, 1, 0.1, i ? 0xff0000 : 0x00ff00), i * 4, 0.5, 0));
  player.add(box()); scene.add(player, ...swords); frame();
  const steps = swords.map(s => move(s, { right: 3 }).steps); frame();
  frame(() => { player.add(swords[0]); swords[0].position.set(0.5, 1, 0); player.attach(swords[1]); });
  close(at(swords[0]), [12.5, 1, 5], "in the hand"); close(at(swords[1]), [7, 0.5, 0], "taken as it was");
  for (const [i, s] of swords.entries()) show(tag(s).asset, steps[i]);
  close(at(swords[0]), [12.5, 1, 5], "after the next note");
  frame(() => { scene.add(swords[0]); swords[0].position.set(-6, 0.5, 0); });
  show(tag(swords[0]).asset, steps[0]); frame();
  close(at(swords[0]), [-6, 0.5, 0], "put down again");
  const more = applyPlan(steps[0], { add: [{ op: "move", right: 1 }] }, ["A"], {});
  show(tag(swords[0]).asset, more); frame(); close(at(swords[0]), [-5, 0.5, 0], "a new move goes on from there");
  show(tag(swords[0]).asset, []); frame(); assert.deepEqual(swords[0].position.toArray(), [-6, 0.5, 0]);
});

test("what an object hangs in may turn: the way that it was moved turns with it, now, at the next note and after a new start", () => {
  const ride = (turned: number) => {
    const g = game(), wheel = put(new THREE.Group(), 0, 0, 0), horse = put(box(), 8, 1, 0);
    wheel.rotation.y = turned; g.scene.add(wheel.add(horse, put(box(1, 1, 1, 0xff0000), -8, 1, 0))); g.frame();
    return { ...g, wheel, horse, far: () => Math.hypot(at(horse)[0], at(horse)[2]) };
  };
  const a = ride(0.6), out = at(a.horse).map(v => v / 8), { asset, steps } = a.move(a.horse, { right: out[0] * 2, away: -out[2] * 2 });
  close([a.far()], [10], "two metres further out");
  a.frame(() => { a.wheel.rotation.y = 2; }); a.show(asset, steps); a.frame();
  close([a.far()], [10], "at the next note");
  const b = ride(0);
  b.show(b.tag(b.horse).asset, steps.map(s => ({ ...s, on: undefined }))); b.frame();
  close([b.far()], [10], "after a new start");
  // A lid that was pushed aside, on a chest that is turned later. The order of the two in the lists does not matter.
  const g = game(), chest = put(new THREE.Group(), 3, 0, 0), lid = put(box(1, 0.2, 1, 0x00ff00), 0, 0.6, 0), base = box();
  g.scene.add(chest.add(base, lid)); g.frame();
  const beside = () => at(lid).map((v, i) => v - at(base)[i]), pushed = g.move(lid, { right: 0.4 }, { what: "piece" }), turned = g.move(base, { turn: 90 });
  g.frame(); close(beside(), [0, 0.6, -0.4], "it turns along", 1e-3);
  g.show(pushed.asset, pushed.steps); g.frame(); close(beside(), [0, 0.6, -0.4], "at the next note", 1e-3);
  turned.undo(); g.frame(); close(at(lid), [3.4, 0.6, 0], "turned back", 1e-3);
  // The next note is as the player sees it now.
  const frame = [0, Math.SQRT1_2, 0, Math.SQRT1_2] as Thing["frame"], now = { things: { object: { ...pushed.steps[0].thing!, frame } }, sight: { right: [1, 0, 0], away: [0, 0, -1] } } as Place;
  assert.deepEqual(seen(pushed.steps[0], now).values, { right: 0, away: 0.4, up: 0, turn: 0 });
});

test("the ground stays under what moves, the rock at the foot of a tree stays, and a body that is set back goes along again", () => {
  const { scene, frame, move } = game({ physics: true }), world = new R.World({ x: 0, y: 0, z: 0 }), fixed = (desc: any, x = 0, y = 0, z = 0) => world.createCollider(desc, world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(x, y, z))), of = (o: any) => { const { x, y, z } = o.translation(); return [x, y, z]; };
  const land = fixed(R.ColliderDesc.heightfield(8, 8, new Float32Array(81), { x: 60, y: 1, z: 60 })), fountain = put(box(2, 1, 2), 0, 0.5, 0), tree = new THREE.Group(), rock = put(box(0.6, 0.6, 0.6), 21, 0.3, 0.3);
  tree.position.set(20, 0, 0); tree.add(put(box(0.4, 4, 0.4), 0, 2, 0), put(box(3, 3, 3), 0, 5, 0));
  const trunk = fixed(R.ColliderDesc.cuboid(0.2, 2, 0.2), 20, 2, 0), stone = fixed(R.ColliderDesc.cuboid(0.3, 0.3, 0.3), 21, 0.3, 0.3);
  const crate = put(box(), 40, 0.5, 0), loose = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(40, 0.5, 0));
  const pebbles = new THREE.InstancedMesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial(), 2), pebble = fixed(R.ColliderDesc.cuboid(0.25, 0.25, 0.25), 20, 0.25, -0.5);
  pebbles.setMatrixAt(0, new THREE.Matrix4().setPosition(0, 0.25, 9)); pebbles.setMatrixAt(1, new THREE.Matrix4().setPosition(20, 0.25, -0.5));
  world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.5), loose); scene.add(fountain, tree, rock, crate, pebbles); world.step();
  const step = () => { world.step(); crate.position.copy(loose.translation()); crate.quaternion.copy(loose.rotation()); };
  for (let i = 0; i < 4; i++) frame(step);
  move(fountain, { right: 4 }); move(tree.children[0], { right: 6 }); world.step();
  close(of(land), [0, 0, 0], "the land"); close(of(trunk), [26, 2, 0], "the trunk"); close(of(stone), [21, 0.3, 0.3], "the rock"); close(of(pebble), [20, 0.25, -0.5], "one of many pebbles");
  const { undo } = move(crate, { right: 3 });
  for (let i = 0; i < 5; i++) frame(step);
  // The next round begins.
  loose.setTranslation({ x: 40, y: 0.5, z: 0 }, true);
  for (let i = 0; i < 5; i++) frame(step);
  close(of(loose), [43, 0.5, 0], "the body"); close(at(crate), [43, 0.5, 0], "the crate");
  undo(); for (let i = 0; i < 3; i++) frame(step);
  close([...of(loose), ...at(crate)], [40, 0.5, 0, 40, 0.5, 0], "undone");
});

test("instances: a trunk takes its crown along, one that the game steps from its own matrix does not run off, and undo reaches one that is not drawn", () => {
  const { scene, frame, move } = game(), count = 6, M = new THREE.Matrix4(), many = (g: any) => new THREE.InstancedMesh(g, new THREE.MeshStandardMaterial(), count), trunks = many(new THREE.CylinderGeometry(0.2, 0.2, 1.5)), crowns = many(new THREE.ConeGeometry(1.2, 3)), tops = many(new THREE.ConeGeometry(0.8, 2)), rocks = many(new THREE.BoxGeometry());
  for (let i = 0; i < count; i++) { tops.setMatrixAt(i, M.makeTranslation(i * 5, 5, 0)); trunks.setMatrixAt(i, M.makeTranslation(i * 5, 0.75, 0)); crowns.setMatrixAt(i, M.makeTranslation(i * 5, 3, 0)); rocks.setMatrixAt(i, M.makeTranslation(0, 0, 50 + i * 5)); }
  scene.add(trunks, crowns, tops, rocks); frame();
  const x = (m: any, i: number) => { m.getMatrixAt(i, M); return M.elements[12]; }, was = rocks.instanceMatrix.array.slice(), tree = move(trunks, { right: 2 }, { nth: 3 });
  close([x(trunks, 3), x(crowns, 3), x(tops, 3), x(crowns, 2)], [17, 17, 17, 10], "the tree"); tree.undo();
  const { undo } = move(rocks, { right: 0.4 }, { nth: 2 });
  for (let i = 0; i < 50; i++) frame(() => { rocks.getMatrixAt(2, M); M.elements[12] += 0.15; rocks.setMatrixAt(2, M); });
  close([x(rocks, 2)], [0.4 + 50 * 0.15], "stepped");
  frame(() => { rocks.setMatrixAt(2, M.makeTranslation(0, 0, 60)); }); close([x(rocks, 2)], [0.4], "set anew");
  rocks.count = 1; undo(); rocks.count = count;
  assert.deepEqual(rocks.instanceMatrix.array.slice(), was);
});

test("an instance turned on the spot is turned once, also when the game goes on from its matrix, and one that was hidden comes back", () => {
  const M = new THREE.Matrix4(), step = new THREE.Matrix4().makeRotationY(0.01), stones = () => { const g = game(), m = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 2), new THREE.MeshStandardMaterial(), 3); for (let i = 0; i < 3; i++) m.setMatrixAt(i, M.makeTranslation(i * 5, 0, 0)); g.scene.add(m); g.frame(); return { ...g, m }; };
  for (const play of [(m: any) => { m.getMatrixAt(2, M); m.setMatrixAt(2, M.multiply(step)); }, (m: any, i: number) => m.setMatrixAt(2, M.makeRotationY(0.01 * i).setPosition(10, 0, 0))]) {
    const { m, frame, move } = stones(); move(m, { turn: 45 }, { nth: 2 });
    for (let i = 1; i <= 50; i++) frame(() => play(m, i));
    m.getMatrixAt(2, M); close([Math.atan2(-M.elements[2], M.elements[0])], [Math.PI / 4 + 0.5], "its turn", 1e-3);
  }
  const { m, frame, move, show } = stones(), { asset, steps } = move(m, { right: 2 }, { nth: 2 }), back = (what: string) => { frame(() => m.setMatrixAt(2, M.makeTranslation(10, 0, 0))); m.getMatrixAt(2, M); close([M.determinant(), M.elements[12]], [1, 12], what); };
  frame(() => m.setMatrixAt(2, M.makeScale(0, 0, 0))); back("back");
  frame(() => m.setMatrixAt(2, M.makeScale(0, 0, 0))); show(asset, steps.map(s => ({ ...s, values: { ...s.values, right: 3 } }))); back("back after a slider was moved meanwhile");
});

test("the bounds of a shape are the game's, also when one of its instances is moved", () => {
  const { scene, frame, move } = game(), grass = new THREE.InstancedMesh(new THREE.ConeGeometry(0.1, 1), new THREE.MeshStandardMaterial(), 3), ball = grass.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity);
  for (let i = 0; i < 3; i++) grass.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i * 5, 0, 0));
  scene.add(grass); frame(); move(grass, { right: 2 }, { nth: 1 }); frame();
  assert.deepEqual([grass.instanceMatrix.array[28], grass.geometry.boundingSphere, ball.radius], [7, ball, Infinity]);
});

test("objects that the game has thrown away are let go, and nothing of a later level goes by them", async () => {
  const { scene, frame, show, tag, placer } = game({ physics: true }), geometry = new THREE.BoxGeometry(), material = new THREE.MeshStandardMaterial(), first = new THREE.Mesh(geometry, material), world = new R.World({ x: 0, y: 0, z: 0 });
  scene.add(first); frame();
  const { asset } = tag(first), steps = applyPlan([], { add: [{ op: "move", right: 4 }] }, ["A"], {}), gone: WeakRef<object>[] = [];
  show(asset, steps);
  for (let i = 0; i < 40; i++) { const coin = put(new THREE.Mesh(geometry, material), 0, 0, i); scene.add(coin); frame(); tag(coin); show(asset, steps); scene.remove(coin); gone.push(new WeakRef(coin)); }
  scene.remove(first);
  const barrel = put(new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 1), new THREE.MeshStandardMaterial()), 0, 0, 0), body = world.createRigidBody(R.RigidBodyDesc.fixed());
  scene.add(barrel); world.createCollider(R.ColliderDesc.cylinder(0.5, 0.5), body); world.step(); frame(); world.step();
  close([body.translation().x], [0], "the barrel's body");
  (await import("node:v8")).setFlagsFromString("--expose-gc");
  const collect = (await import("node:vm")).runInNewContext("gc") as () => void;
  for (let i = 0; i < 5; i++) { await new Promise(done => setTimeout(done, 5)); collect(); }
  frame();
  assert.ok(gone.filter(r => r.deref()).length <= 2 && [...placer.all()].length <= 3, `${gone.filter(r => r.deref()).length} of 40 are still held`);
});

test("the light in somebody's hand stays with them", () => {
  const { scene, frame, move } = game(), house = put(box(6, 4, 6), 0, 2, 0), player = put(new THREE.Group(), 1, 0, 1), torch = put(new THREE.PointLight(), 0, 1, 0);
  scene.add(house, player.add(put(box(0.4, 1.8, 0.4), 0, 0.9, 0), torch)); frame(); move(house, { right: 8 }); frame();
  close(at(torch), [1, 1, 1], "the torch");
});

/** A body that moves by itself, on ground that is as thick as it says, and the mesh that the game draws at it. */
function rolling(shape: any, collider: any, y: number, thick = 1) {
  const g = game({ physics: true }), world = new R.World({ x: 0, y: -9.81, z: 0 }), it = put(shape, 0, y, 0), body = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(0, y, 0).setLinearDamping(0.8));
  world.timestep = 1 / 60;
  world.createCollider(R.ColliderDesc.cuboid(200, thick / 2, 200).setTranslation(0, -thick / 2, 0)); world.createCollider(collider, body); g.scene.add(it);
  const step = () => { world.step(); it.position.copy(body.translation()); it.quaternion.copy(body.rotation()); }, play = (n: number, f = step) => { for (let i = 0; i < n; i++) g.frame(f); };
  play(30);
  return { ...g, it, body, step, play, kick: (x: number) => body.setLinvel({ x, y: 0, z: 0 }, true) };
}
const ball = () => rolling(new THREE.Mesh(new THREE.SphereGeometry(0.3), new THREE.MeshStandardMaterial()), R.ColliderDesc.ball(0.3), 0.3);

test("a crate that was lifted and has fallen down again stays on the ground when that is undone", () => {
  for (const [thick, up] of [[0.2, 1], [1, 1.5]]) {
    const { it, move, play } = rolling(box(), R.ColliderDesc.cuboid(0.5, 0.5, 0.5), 0.5, thick), { undo } = move(it, { up });
    close([at(it)[1]], [0.5 + up], "lifted", 0.02);
    play(150); close([at(it)[1]], [0.5], "fallen", 0.02);
    undo(); close([at(it)[1]], [0.5], "undone", 0.02);
    play(180); close([at(it)[1]], [0.5], "3 s later", 0.02);
  }
});

test("a new round begins where the game began, with the edit, however far a thing has gone by itself", () => {
  for (const speed of [0, 8, -8]) {
    const { it, body, move, play, kick, step, frame } = ball(), { undo } = move(it, { right: 2 });
    kick(speed); play(300);
    frame(() => { body.setTranslation({ x: 0, y: 0.3, z: 0 }, true); body.setLinvel({ x: 0, y: 0, z: 0 }, true); body.setAngvel({ x: 0, y: 0, z: 0 }, true); step(); });
    play(10); close([body.translation().x, at(it)[0]], [2, 2], `a ball that rolled with ${speed}`, 0.01);
    undo(); close([body.translation().x, at(it)[0]], [0, 0], "undone", 0.01);
  }
  for (const way of [1, -1]) {
    const { scene, frame, move } = game(), man = put(box(0.6, 1.8, 0.6), 0, 0.9, 0);
    scene.add(man); frame();
    const { undo } = move(man, { right: 3 });
    for (let i = 0; i < 180; i++) frame(() => { man.position.x += way / 12; });
    frame(() => man.position.set(0, 0.9, 0)); frame();
    close(at(man), [3, 0.9, 0], "a runner starts again");
    undo(); frame(); close(at(man), [0, 0.9, 0], "undone");
  }
});

test("a ball that was moved a little flies on when it is kicked, either way, and is drawn where its body is", () => {
  for (const [right, speed] of [[0.2, -12], [0.1, -6], [0.3, -15], [0.2, 15]]) {
    const { it, body, move, play, kick } = ball();
    move(it, { right }); play(20); kick(speed);
    const from = body.translation().x;
    play(6); assert.ok(Math.abs(body.translation().x - from) > 0.06 * Math.abs(speed), `${right} m, ${speed} m/s: it stands still`);
    play(200); close([at(it)[0]], [body.translation().x], `${right} m, ${speed} m/s`, 0.01);
  }
});

test("one tree of many is one object, whichever of its parts is clicked", () => {
  const { scene, frame, move } = game(), M = new THREE.Matrix4(), many = (g: any) => new THREE.InstancedMesh(g, new THREE.MeshStandardMaterial(), 6), trunk = many(new THREE.CylinderGeometry(0.2, 0.3, 2)), crown = many(new THREE.ConeGeometry(1.5, 2.5));
  for (let i = 0; i < 6; i++) { trunk.setMatrixAt(i, M.makeTranslation(i * 8, 1, 0)); crown.setMatrixAt(i, M.makeTranslation(i * 8, 2.8, 0)); }
  scene.add(trunk, crown); frame();
  const x = () => [trunk, crown].map(m => { m.getMatrixAt(3, M); return M.elements[12] - 24; }), wait = () => { for (let i = 0; i < 60; i++) frame(); };
  const first = move(trunk, { right: 5 }, { nth: 3 }); wait();
  const second = move(crown, { right: -4 }, { nth: 3 }); wait();
  close(x(), [1, 1], "both moves");
  first.undo(); wait(); close(x(), [-4, -4], "the second alone");
  second.undo(); wait(); close(x(), [0, 0], "none");
});

test("in a room only its walls and its floor stand for it; a base takes along what stands on it", () => {
  const named = (name: string, o: any) => Object.assign(o, { name }), what = (group: any) => {
    const { scene, frame, tag } = game();
    scene.add(group); frame();
    return Object.fromEntries(group.children.map((o: any) => [o.name, ladder(o, `${tag(o).node}/${tag(o).primitive}`).find((r: any) => r.name === "object").object.name]));
  };
  const room = () => named("room", new THREE.Group()).add(named("floor", put(box(4, 0.1, 4), 0, -0.05, 0)), ...[[4, 0.15, 0, -2], [0.15, 4, -2, 0], [0.15, 4, 2, 0]].map(([w, d, x, z], i) => named(`wall${i}`, put(box(w, 2.8, d), x, 1.4, z))),
    named("bed", put(box(1.6, 0.5, 2.1), -1.1, 0.25, -0.85)), named("picture", put(box(1.4, 0.9, 0.05), 0.5, 1.7, -1.9)), named("shelf", put(box(1.5, 0.05, 0.25), -1, 1.9, -1.8)), named("door", put(box(0.95, 2.1, 0.1), 1.2, 1.05, -1.95)));
  const inside = room(); inside.position.x = 9;
  assert.deepEqual(what(inside), { floor: "room", wall0: "room", wall1: "room", wall2: "room", bed: "bed", picture: "picture", shelf: "shelf", door: "door" });
  const house = named("house", room()); house.position.x = 9; house.add(named("roof", put(new THREE.Mesh(new THREE.ConeGeometry(3.4, 2, 4), new THREE.MeshStandardMaterial()), 0, 3.8, 0)));
  assert.equal(what(house).door, "house", "seen from outside");
  const set = named("chess set", new THREE.Group()).add(named("board", put(box(0.5, 0.03, 0.5), 0, 0.015, 0)), ...[0, 1, 2, 3].map(i => named(`piece${i}`, put(box(0.03, 0.08, 0.03), -0.2 + i * 0.1, 0.07, -0.2)))); set.position.x = 9;
  assert.deepEqual([what(set).board, what(set).piece1], ["chess set", "piece1"]);
});

test("a move that the game has made its own can still be changed, taken back and done again", () => {
  const start = () => { const g = game(), hero = put(new THREE.Group(), 12, 0, 5), lamp = put(box(0.4, 0.6, 0.4), 0, 0.3, 0); hero.add(box(0.5, 1.8, 0.5)); g.scene.add(hero, lamp); g.frame(); const m = g.move(lamp, { right: 3 }); g.frame(); g.frame(() => { hero.add(lamp); lamp.position.set(0.5, 1, 0); }); return { ...g, lamp, m }; };
  const change = (g: ReturnType<typeof start>, right: number) => { g.show(g.m.asset, applyPlan(g.m.steps, { change: [{ step: "move1", right }] }, ["Part"], {})); g.frame(); };
  const held = start(), hand = [0.5, 1, 0];
  for (const f of [held.m.undo, () => held.show(held.m.asset, held.m.steps)]) { f(); held.frame(); close(held.lamp.position.toArray(), hand, "in the hand"); }
  const down = start();
  down.frame(() => { down.scene.add(down.lamp); down.lamp.position.set(-6, 0.3, 0); }); down.frame();
  for (const [right, x] of [[5, -4], [3, -6], [4, -5]]) { change(down, right); close(at(down.lamp), [x, 0.3, 0], `right ${right}`); }
});

test("a small move of a fast thing shows, also in a game that draws two scenes, and after another try", () => {
  for (const [scenes, again] of [[1, false], [2, false], [1, true]] as const) {
    const g = game(), car = put(box(2, 1, 4), 0, 0.5, 0), other = new THREE.Scene();
    let x = 0;
    const play = () => g.frame(() => { x += 20 / 60; car.position.x = x; }), draw = () => { if (scenes === 2) { tracker.settle(other); g.placer.keep(); } };
    g.scene.add(car);
    for (let i = 0; i < 10; i++) { play(); draw(); }
    const { undo } = g.move(car, { right: 0.5 });
    if (again) { undo(); g.move(car, { right: 0.5 }); }
    for (let i = 0; i < 30; i++) { play(); draw(); }
    close([at(car)[0] - x], [0.5], `${scenes} scenes, ${again ? "another" : "one"} try`);
  }
});

test("a weapon beside the camera moves in the view, and a light that follows somebody stays with them", () => {
  const g = game(), player = new THREE.Group(), camera = new THREE.PerspectiveCamera(), gun = put(new THREE.Group(), 0.3, -0.25, -0.6), barrel = box(0.05, 0.05, 0.5);
  let x = 0;
  const play = () => g.frame(() => { x += 0.05; player.position.set(x, 1.7, 5); });
  g.scene.add(player.add(camera, gun.add(barrel, put(box(0.05, 0.15, 0.06), 0, -0.08, 0.15)))); play();
  g.move(barrel, { right: -0.2 }); for (let i = 0; i < 5; i++) play();
  close([...at(camera), ...at(gun)], [x, 1.7, 5, x + 0.1, 1.45, 4.4], "the camera, and the gun");
  const { scene, frame, move } = game(), tent = put(box(4, 3, 4), 0, 1.5, 0), light = new THREE.PointLight(), hero = [1, 1.5, 1], fire = put(box(1, 0.6, 1), 30, 0.3, 0), glow = put(new THREE.PointLight(), 30, 0.6, 0);
  let t = 0;
  const follow = () => { light.position.set(hero[0], hero[1], hero[2]); glow.position.set(30 + 0.05 * Math.sin(t += 0.15), 0.6, 0); };
  scene.add(tent, light, fire, glow); for (let i = 0; i < 5; i++) frame(follow);
  move(tent, { away: 8 }); move(fire, { away: 4 });
  for (let i = 0; i < 200; i++) frame(() => { hero[0] += 0.05; follow(); });
  close(at(light), hero, "the hero's light"); close(at(glow), [30, 0.6, -4], "the light of a fire", 0.06);
});

test("what keeps its matrix by itself is taken into the hand, and a collider stays with a crate that is hung on something", () => {
  const { scene, frame, move } = game(), hero = put(new THREE.Group(), 12, 0, 5), crate = put(box(), 0, 0.5, 0);
  crate.matrixAutoUpdate = false; crate.updateMatrix(); scene.add(hero, crate); frame(); move(crate, { right: 3 }); frame();
  for (let i = 0; i < 3; i++) { frame(() => { if (i) return; hero.add(crate); crate.position.set(0.5, 1, 0); crate.updateMatrix(); }); close(at(crate), [12.5, 1, 5], "in the hand"); }
  const g = game({ physics: true }), world = new R.World({ x: 0, y: 0, z: 0 }), load = put(box(), 0, 0.5, 0), cart = put(new THREE.Group(), 5, 0, 0), wall = world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.5).setTranslation(0, 0.5, 0));
  g.scene.add(load, cart); world.step(); for (let i = 0; i < 4; i++) g.frame(() => world.step());
  const { asset, steps } = g.move(load, { right: 3 }); g.frame(); g.frame(() => cart.attach(load)); g.frame();
  g.show(asset, applyPlan(steps, { add: [{ op: "recolor", color: "#ff0000" }] }, ["Part"], {})); g.frame(); world.step();
  close([at(load)[0], wall.translation().x], [3, 3], "the crate and its collider");
});

test("a saved move of something that the game hides for now is the same when it is shown", () => {
  for (const hide of ["none", "crate", "room"]) {
    const { scene, frame, show, tag } = game(), room = put(new THREE.Group(), 20, 0, 0), crate = put(box(), 1, 0.5, 0), lamp = put(new THREE.PointLight(), 21, 0.6, 0);
    scene.add(room.add(put(box(10, 0.1, 10), 0, -0.05, 0), crate, put(box(1, 1, 1, 0xff0000), -3, 0.5, 2)), lamp); frame();
    const { asset } = tag(crate);
    (({ none: {}, crate, room }) as any)[hide].visible = false;
    show(asset, applyPlan([], { add: [{ op: "move", right: 2, turn: 90 }] }, ["Part"]));
    assert.deepEqual([at(room), at(crate), at(lamp)].map(v => v.map(x => +x.toFixed(3))), [[20, 0, 0], [23, 0.5, 0], [23, 0.6, 0]], `hidden: ${hide}`);
  }
});
