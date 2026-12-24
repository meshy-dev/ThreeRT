// Where an edit puts the game's objects, on real three.js objects but without a renderer: what moves as one, how the
// game's own writing goes on, what goes along, and that undo gives back exactly what the game had.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPlan, seen, wayOf, type Place, type Plan, type Step } from "../asset/plan.ts";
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
  const tag = (mesh: any) => { const known = tracker.tag(mesh); return known?.copy ? known : tracker.adoptMade(mesh, saveMesh)!; }, thing = (mesh: any, name = "object", nth?: number) => ladder(mesh, `${tag(mesh).node}/${tag(mesh).primitive}`, nth).find((r: any) => r.name === name).thing;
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
  assert.deepEqual(seen(there, other.sight).values, { right: 2, away: -4, up: 0.5, turn: 0 });
  assert.deepEqual(wayOf(left), [4, 0.5, -1]);
  assert.deepEqual(steps({ change: [{ step: "move1", right: 2 }] }, [there], other), [there], "the same again changes nothing");
  // From where it is now to the next place.
  assert.deepEqual(wayOf(steps({ change: [{ step: "move1", to: "spot1", up: 1 }] }, [there])[0]), [8, 2, -4]);
  const refused = (plan: Plan, why: RegExp, p = place) => assert.throws(() => steps(plan, [there], p), why);
  refused({ add: [{ op: "move", to: "spot2" }] }, /no place "spot2".*Allowed: spot1.*"op":"move"/);
  refused({ add: [{ op: "move", to: "spot1" }] }, /only numbers/, {});
  refused({ add: [{ op: "move", what: "lid" }] }, /called "lid".*object, piece/);
  refused({ add: [{ op: "move", part: "A", up: 1 }] }, /whole object/);
  refused({ add: [{ op: "move", right: 1e6 }] }, /-10000 to 10000/);
  refused({ add: [{ op: "flatten", where: "top", to: "spot1" }] }, /no value called "to"/);
});
