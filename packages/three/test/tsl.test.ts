// three.js node materials (TSL) compiled into material functions: what the compiler writes for a slot, what it
// leaves to the standard material, and how the renderer sends it. No GPU here: `node tools/check-path-three.ts`
// renders node materials on the path tracer.
import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three/webgpu";
import {
  Fn, If, Loop, attribute, cameraPosition, color, cubeTexture, dot, float, fwidth, matcapUV, materialColor, mix, modelWorldMatrix, mx_noise_float, normalLocal, normalMap,
  normalWorld, oneMinus, output, positionLocal, instanceIndex, modelViewMatrix, modelPosition, modelScale, modelWorldMatrixInverse, modelNormalMatrix, positionViewDirection, positionWorld, pow, range, reflectVector, screenUV, sin, step, texture, time, uniform, userData, uv, vec2, vec3,
  vec4, vertexColor, wgslFn,
} from "three/tsl";
import { ThreeRTRenderer, type MaterialDesc, type NodeMaterialFrame, type PathEngine } from "../src/index.ts";
import { ThreeRTRenderer as NodeRenderer, compileNodeMaterial, hasNodeSlots } from "../src/tsl.ts";
import { RayTracedNode, rayTraced } from "../src/nodes.ts";
import { readFileSync } from "node:fs";

const frame: NodeMaterialFrame = { camera: new THREE.PerspectiveCamera(), scene: null, renderer: null, material: null, time: 0 };
const standard = (set: (m: THREE.MeshStandardNodeMaterial) => void) => { const m = new THREE.MeshStandardNodeMaterial(); set(m); return m; };
const flat = (code: string) => code.replace(/\s+/g, " ");

test("a slot is the body of a material function: inputs at the hit, uniforms as parameters, textures as slots", () => {
  const map = new THREE.Texture();
  map.colorSpace = THREE.SRGBColorSpace;
  const speed = uniform(0.1);
  const r = compileNodeMaterial(standard((m) => {
    m.colorNode = texture(map, uv().add(vec2(time.mul(speed), 0)));
    m.emissiveNode = color(0xff8800).mul(sin(time.mul(4)).mul(0.5).add(0.5));
    m.roughnessNode = float(0.3);
  }));
  assert.deepEqual(r.used, ["colorNode", "roughnessNode", "emissiveNode"]);
  assert.deepEqual(r.dropped, []);
  const code = flat(r.code);
  assert.match(code, /^ let hit = i;/);
  // three.js's uv has v up, the engine's v down: the uv a node reads is three.js's, a lookup is given the engine's.
  assert.match(code, new RegExp(`msample_color\\(m, hit, 0u, ${r.name}_engine_uv\\(\\( vec2<f32>\\(hit\\.uv\\.x, 1\\.0 - hit\\.uv\\.y\\) \\+ vec2<f32>\\( \\( hit\\.time \\* m\\.mp\\[0\\]\\.x \\), 0\\.0 \\) \\)\\), exp2\\(hit\\.uvd\\)\\)`));
  assert.match(r.helpers, new RegExp(`fn ${r.name}_engine_uv \\( uv : vec2<f32> \\) -> vec2<f32> \\{ return vec2<f32>\\( uv\\.x, 1\\.0 - uv\\.y \\); \\}`));
  assert.match(code, /o\.roughness = 0\.3;/);
  assert.match(code, /o\.emissive = \(.*sin\( \( hit\.time \* 4\.0 \) \).*\) \* base\.emissive;/);
  assert.match(code, /o\.animated = true;/, "a material that reads the clock says its shading moves");
  assert.equal(r.textures.length, 1);
  assert.equal(r.textures[0], map);
  assert.equal(r.params(frame)[0], 0.1);
  speed.value = 0.25;
  assert.equal(r.params(frame)[0], 0.25, "a uniform's value is read each time");
  assert.match(r.name, /^tsl_[0-9a-f]{8}$/);
});

test("uniforms pack into the function's vec4 parameters; a matrix takes a vec4 a column", () => {
  const rim = uniform(new THREE.Color(0.25, 0.5, 1));
  const power = uniform(3);
  const r = compileNodeMaterial(standard((m) => {
    m.emissiveNode = rim.mul(pow(oneMinus(dot(normalWorld, positionViewDirection).saturate()), power));
  }));
  assert.match(flat(r.code), /m\.mp\[0\]\.xyz \* vec3<f32>\( pow\( \( 1\.0 - clamp\( dot\( hit\.n, hit\.view \), 0\.0, 1\.0 \) \), m\.mp\[0\]\.w \) \)/);
  assert.deepEqual(r.params(frame).slice(0, 4), [0.25, 0.5, 1, 3]);

  const quads = new THREE.Texture();
  quads.repeat.set(3, 2);
  quads.offset.set(0.25, 0);
  const t = compileNodeMaterial(standard((m) => { m.colorNode = texture(quads); }));
  assert.deepEqual(t.used, ["colorNode"]);
  assert.match(flat(t.code), /mat3x3<f32>\(m\.mp\[0\]\.xyz, m\.mp\[1\]\.xyz, m\.mp\[2\]\.xyz\)/, "a texture's own repeat and offset are a matrix of the function");
  const p = t.params(frame);
  assert.deepEqual([p[0], p[5], p[8], p[9]], [3, 2, 0.25, 0]);
});

test("WGSL functions and the functions three.js generates are helpers, named as this material function's own", () => {
  const stripes = wgslFn(`fn stripes(p: vec3<f32>, k: f32) -> f32 { return step(0.5, fract(p.y * k)); }`);
  const band = stripes({ p: positionWorld, k: float(4) }) as unknown as ReturnType<typeof float>; // (typed as a plain node)
  const a = compileNodeMaterial(standard((m) => { m.roughnessNode = mix(float(0.8), float(0.15), band); }));
  assert.match(a.helpers, new RegExp(`fn ${a.name}_stripes \\(`));
  assert.match(flat(a.code), new RegExp(`${a.name}_stripes\\( hit\\.wp, 4\\.0 \\)`));

  const amount = uniform(0.5);
  const b = compileNodeMaterial(standard((m) => {
    m.colorNode = vec4(0.8, 0.3, 0.2, 1);
    m.opacityNode = step(amount, mx_noise_float(positionWorld.mul(3)).mul(0.5).add(0.5));
  }));
  assert.deepEqual(b.used, ["colorNode", "opacityNode"]);
  assert.ok(b.helpers.length > 1000, "MaterialX noise comes with its functions");
  assert.doesNotMatch(b.helpers, /\bfn fn\d+ \(/, "no helper keeps a name another material's could have");
  assert.match(flat(b.code), /o\.opacity = o\.opacity \* \(step\( m\.mp\[0\]\.x,/, "three.js: the colour's alpha times the opacity");
});

test("a loop's counter does not hide the hit; branches, the camera's position, a matcap and a normal map compile", () => {
  const rings = Fn(([p]: [typeof positionWorld]) => {
    const acc = float(0).toVar();
    Loop(4, ({ i }) => { acc.addAssign(sin(p.y.mul(float(i).add(1)))); });
    If(acc.greaterThan(0.6), () => { acc.assign(1); });
    return acc;
  });
  const loop = compileNodeMaterial(standard((m) => { m.roughnessNode = rings(positionWorld); }));
  assert.match(flat(loop.code), /for \( var i : i32 = 0; i < 4; i \+\+ \) \{ .*hit\.wp\.y/);
  assert.match(flat(loop.code), /if \( \( nodeVar0 > 0\.6 \) \)/);

  const cam = compileNodeMaterial(standard((m) => { m.roughnessNode = sin(cameraPosition.distance(positionWorld)); }));
  assert.deepEqual(cam.used, ["roughnessNode"]);
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(1, 2, 3);
  camera.updateMatrixWorld();
  assert.deepEqual(cam.params({ ...frame, camera }).slice(0, 3), [1, 2, 3], "a uniform three.js updates itself is updated with the frame's camera");

  const cap = new THREE.Texture();
  const matcap = compileNodeMaterial(standard((m) => { m.emissiveNode = texture(cap, matcapUV).rgb; }));
  assert.deepEqual(matcap.used, ["emissiveNode"]);
  assert.match(flat(matcap.code), /hit\.view/);

  const bumps = new THREE.Texture();
  const nm = compileNodeMaterial(standard((m) => { m.normalNode = normalMap(texture(bumps, uv().mul(2)), vec2(1.5, 1.5)); }));
  assert.deepEqual(nm.used, ["normalNode"]);
  assert.match(flat(nm.code), /mat3x3<f32>\( hit\.t, hit\.b, hit\.n \)/, "the tangent frame is the surface's own at the hit");
  assert.match(flat(nm.code), /o\.normal = normalize\(/);
});

test("a slot that needs what a hit does not have is left to the standard material, and says what it needed", () => {
  const cube = new THREE.CubeTexture();
  const cases: [string, (m: THREE.MeshStandardNodeMaterial) => void, RegExp][] = [
    ["screen space", (m) => { m.colorNode = vec4(screenUV, 0, 1); }, /pixel's coordinate/],
    ["derivatives", (m) => { m.colorNode = vec4(vec3(fwidth(uv().x)), 1); }, /fwidth/],
    ["a custom attribute", (m) => { m.colorNode = vec4(attribute("aTint", "vec3"), 1); }, /vertex attribute "aTint"/],
    ["a second uv set", (m) => { m.colorNode = texture(new THREE.Texture(), uv(1)); }, /vertex attribute "uv1"/],
    ["a matrix made with the camera's", (m) => { m.colorNode = vec4(modelViewMatrix.mul(vec4(0, 1, 0, 0)).xyz, 1); }, /modelViewMatrix/],
    ["a cube texture", (m) => { m.colorNode = cubeTexture(cube, reflectVector); }, /cube/],
  ];
  for (const [label, set, needs] of cases) {
    const r = compileNodeMaterial(standard((m) => { set(m); m.roughnessNode = float(0.25); }));
    assert.deepEqual(r.used, ["roughnessNode"], `${label}: the other slot is still compiled`);
    assert.equal(r.dropped.length, 1, label);
    assert.equal(r.dropped[0]!.slot, "colorNode", label);
    assert.match(r.dropped[0]!.needs.join("; "), needs, label);
    assert.equal(r.dropped[0]!.alternative, true, `${label}: it is what the slot's nodes read, which the material can stand in for`);
    assert.doesNotMatch(r.code, /o\.base/, `${label}: nothing of the dropped slot is written`);
    assert.equal(r.textures.length, 0, `${label}: what the dropped slot took is given back`);
    assert.ok(r.params(frame).every((v) => v === 0), `${label}: no parameter is kept for it`);
  }
  const moved = compileNodeMaterial(standard((m) => { m.vertexNode = vec4(positionLocal, 1); m.envNode = vec3(1, 1, 1); m.roughnessNode = float(0.5); }));
  assert.deepEqual(moved.used, ["roughnessNode"]);
  assert.deepEqual(moved.dropped.map((d) => d.slot).sort(), ["envNode", "vertexNode"]);
  assert.ok(moved.dropped.every((d) => d.alternative === undefined), "a slot the path tracer has no place for: no node in it would be compiled");

  // A slot of a material type the compiler has nothing for is named too, not passed over.
  const coated = new THREE.MeshPhysicalNodeMaterial();
  coated.roughnessNode = float(0.5);
  coated.clearcoatNode = float(1);
  const sprite = new THREE.SpriteNodeMaterial();
  sprite.colorNode = vec4(1, 0, 0, 1);
  sprite.scaleNode = float(2);
  assert.deepEqual(compileNodeMaterial(coated).dropped, [{ slot: "clearcoatNode", needs: ["a slot the compiler does not know"] }]);
  assert.deepEqual(compileNodeMaterial(sprite).dropped, [{ slot: "scaleNode", needs: ["a slot the compiler does not know"] }]);
});

test("the object's own space is the engine's: the hit taken back by the object's matrix", () => {
  const local = compileNodeMaterial(standard((m) => { m.colorNode = vec4(positionLocal, 1); m.roughnessNode = normalLocal.y.abs(); }));
  assert.deepEqual(local.used, ["colorNode", "roughnessNode"]);
  assert.deepEqual(local.dropped, []);
  assert.match(flat(local.code), /o\.base = \(vec4<f32>\( object_local_position\(hit\), 1\.0 \)\)\.rgb;/);
  assert.match(flat(local.code), /normalLocal = object_local_normal\(hit\); o\.roughness = abs\( normalLocal\.y \);/);
  const placed = compileNodeMaterial(standard((m) => { m.colorNode = vec4(modelWorldMatrix.mul(vec4(0, 1, 0, 0)).xyz, 1); m.emissiveNode = modelPosition.mul(modelScale); }));
  assert.deepEqual(placed.used, ["colorNode", "emissiveNode"]);
  assert.match(flat(placed.code), /object_matrix\(hit\) \* vec4<f32>\( 0\.0, 1\.0, 0\.0, 0\.0 \)/);
  assert.match(flat(placed.code), /hit\.op \* vec3<f32>\(length\(object_matrix\(hit\)\[0\]\.xyz\)/);
  const back = compileNodeMaterial(standard((m) => { m.colorNode = vec4(modelWorldMatrixInverse.mul(vec4(positionWorld, 1)).xyz, 1); m.normalNode = modelNormalMatrix.mul(normalLocal); }));
  assert.deepEqual(back.used, ["colorNode", "normalNode"]);
  assert.match(flat(back.code), /object_matrix_inverse\(hit\) \* vec4<f32>\( hit\.wp, 1\.0 \)/);
  assert.match(flat(back.code), /object_normal_matrix\(hit\) \* /);
});

test("which copy a hit is on, and the geometry's vertex colours, are the engine's to give", () => {
  const copy = compileNodeMaterial(standard((m) => { m.colorNode = vec4(vec3(float(instanceIndex).mul(0.1)), 1); }));
  assert.deepEqual([copy.used, copy.dropped], [["colorNode"], []]);
  assert.match(flat(copy.code), /f32\( object_copy_index\(hit\) \) \* 0\.1/);
  assert.equal(copy.vertexColors, false);

  // vertexColor() in a node: the function reads them, and says so (the renderer has the mesh carry them).
  const read = compileNodeMaterial(standard((m) => { m.roughnessNode = vertexColor().r; }));
  assert.deepEqual([read.used, read.dropped], [["roughnessNode"], []]);
  assert.match(flat(read.code), /vertex_color\(hit\)/);
  assert.equal(read.vertexColors, true);

  // A material with vertexColors: three.js multiplies its colour node by them.
  const tinted = new THREE.MeshStandardNodeMaterial({ vertexColors: true });
  tinted.colorNode = vec4(1, 0.5, 0.25, 1);
  const t = compileNodeMaterial(tinted);
  assert.match(flat(t.code), /o\.base = \(vec4<f32>\( 1\.0, 0\.5, 0\.25, 1\.0 \)\)\.rgb \* vertex_color\(hit\);/);
  assert.equal(t.vertexColors, true);
  assert.doesNotMatch(compileNodeMaterial(standard((m) => { m.colorNode = vec4(1, 0.5, 0.25, 1); })).code, /vertex_color/);

  // An attribute that is a value of each instance: from the instance's four custom floats, each after the one before.
  const perInstance = (m: THREE.MeshStandardNodeMaterial) => { m.colorNode = vec4(attribute("paint", "vec3"), 1); m.roughnessNode = attribute("seed", "float"); };
  const inst = compileNodeMaterial(standard(perInstance), { instanced: { paint: 3, seed: 1 } });
  assert.deepEqual([inst.used, inst.dropped], [["colorNode", "roughnessNode"], []]);
  assert.deepEqual(inst.instanced, [{ name: "paint", at: 0, size: 3 }, { name: "seed", at: 3, size: 1 }]);
  assert.match(flat(inst.code), /o\.base = \(vec4<f32>\( hit\.custom\.xyz, 1\.0 \)\)\.rgb;/);
  assert.match(flat(inst.code), /o\.roughness = hit\.custom\.w;/);
  // (On a mesh that is not instanced they are vertex attributes the engine does not carry: dropped.)
  assert.deepEqual(compileNodeMaterial(standard(perInstance)).used, []);
  // Four floats an instance: one more is not there.
  const many = compileNodeMaterial(standard(perInstance), { instanced: { paint: 4, seed: 1 } });
  assert.deepEqual(many.used, ["colorNode"]);
  assert.match(many.dropped[0]!.needs.join("; "), /more than four floats of per-instance attributes \("seed"\)/);

  // A vertex function moves a mesh that is not instanced: there the instance's index is nothing it has.
  const moved = compileNodeMaterial(standard((m) => { m.positionNode = positionLocal.add(vec3(float(instanceIndex), 0, 0)); }));
  assert.equal(moved.vertex, null);
  assert.match(moved.dropped[0]!.needs.join("; "), /the instance's index/);
});

test("positionNode is a vertex function: the mesh's corners moved in the mesh's own space", () => {
  const height = uniform(0.25);
  const wave = compileNodeMaterial(standard((m) => { m.positionNode = positionLocal.add(normalLocal.mul(sin(positionLocal.x.mul(4).add(time)).mul(height))); m.roughnessNode = float(0.5); }));
  assert.deepEqual(wave.used, ["roughnessNode", "positionNode"]);
  assert.deepEqual(wave.dropped, []);
  assert.equal(wave.surface, true);
  const v = wave.vertex!;
  assert.match(v.name, /^tslv_[0-9a-f]{8}$/);
  const body = flat(v.code);
  assert.match(body, /^ let vert = i;/);
  assert.match(body, /normalLocal = vert\.n; p = \( vert\.p \+ \( normalLocal \* vec3<f32>\( \( sin\( \( \( vert\.p\.x \* 4\.0 \) \+ vert\.time \) \) \* mp\[0\]\.x \) \) \) \);/);
  assert.equal(v.params(frame)[0], 0.25);
  height.value = 0.5;
  assert.equal(v.params(frame)[0], 0.5, "its parameters are its own, read each time");
  assert.equal(wave.params(frame)[0], 0, "and not the material function's");
  assert.doesNotMatch(wave.code, /vert\./);

  // A material with nothing but a positionNode has no material function.
  const only = compileNodeMaterial(standard((m) => { m.positionNode = positionLocal.mul(vec3(1, uv().y.add(1), 1)); }));
  assert.deepEqual(only.used, ["positionNode"]);
  assert.equal(only.surface, false);
  assert.match(flat(only.vertex!.code), /vec2<f32>\(vert\.uv\.x, 1\.0 - vert\.uv\.y\)\.y/, "uv() is three.js's here too");

  // The mesh's place in the world is not a vertex function's, nor a texture: the slot is dropped, the others kept.
  for (const [label, set, needs] of [
    ["the world", (m: THREE.MeshStandardNodeMaterial) => { m.positionNode = positionLocal.add(vec3(0, sin(positionWorld.x), 0)); }, /positionWorld \(a vertex function is given the mesh's own space/],
    ["a texture", (m: THREE.MeshStandardNodeMaterial) => { m.positionNode = positionLocal.add(texture(new THREE.Texture(), uv()).xyz); }, /a texture \(a vertex function has none\)/],
  ] as const) {
    const r = compileNodeMaterial(standard((m) => { set(m); m.roughnessNode = float(0.5); }));
    assert.deepEqual(r.used, ["roughnessNode"], label);
    assert.equal(r.vertex, null, label);
    assert.equal(r.dropped.length, 1, label);
    assert.match(r.dropped[0]!.needs.join("; "), needs, label);
    assert.equal(r.dropped[0]!.alternative, true, `${label}: it is what the slot's nodes read, which the material can stand in for`);
  }
});

test("a material that says the colour it shows is the unlit material with that colour", () => {
  const shownAs = /o\.emissive = \((.*)\)\.rgb \* base\.emissive; o\.base = vec3<f32>\(0\.0\); o\.metallic = 0\.0; o\.specular = 0\.0;/;
  // An unlit type: its colour is what it shows, no light falls on it.
  const basic = new THREE.MeshBasicNodeMaterial();
  basic.colorNode = vec4(mix(vec3(1, 0, 0), vec3(0, 0, 1), step(0.5, uv().x)), 1);
  basic.opacityNode = step(0.25, uv().y);
  const b = compileNodeMaterial(basic);
  assert.equal(b.shown, true);
  assert.deepEqual(b.used, ["colorNode", "opacityNode"]);
  assert.match(flat(b.code), shownAs);
  assert.doesNotMatch(flat(b.code), /o\.base = \(/, "nothing is given for light to fall on");
  assert.match(flat(b.code), /o\.opacity = o\.opacity \* \(step\( 0\.25, vec2<f32>\(hit\.uv\.x, 1\.0 - hit\.uv\.y\)\.y \)\)/);

  // A final colour on a lit material: the colour shown is its; what would have been lit is not compiled (three.js
  // lights it and throws the result away), what cuts the surface out still is.
  const final = compileNodeMaterial(standard((m) => { m.outputNode = vec4(sin(positionWorld.x), 0, 1, 1); m.roughnessNode = float(0.2); m.opacityNode = step(0.5, uv().x); }));
  assert.equal(final.shown, true);
  assert.deepEqual(final.used, ["outputNode", "opacityNode"]);
  assert.deepEqual(final.dropped, []);
  assert.match(flat(final.code), shownAs);
  assert.doesNotMatch(final.code, /o\.roughness/);

  // fragmentNode is the whole material.
  const whole = new THREE.NodeMaterial();
  whole.fragmentNode = vec4(0, 1, 0, 0.5);
  whole.colorNode = vec4(1, 0, 0, 1);
  const w = compileNodeMaterial(whole);
  assert.equal(w.shown, true);
  assert.deepEqual(w.used, ["fragmentNode"]);
  assert.match(flat(w.code), /o\.opacity = \(vec4<f32>\( 0\.0, 1\.0, 0\.0, 0\.5 \)\)\.a;/);

  // A final colour made from the lit colour is the path tracer's to make: it is dropped, the lit slots are compiled.
  const tinted = compileNodeMaterial(standard((m) => { m.outputNode = output.mul(vec4(1, 0.5, 0.5, 1)); m.roughnessNode = float(0.2); }));
  assert.equal(tinted.shown, false);
  assert.deepEqual(tinted.used, ["roughnessNode"]);
  assert.deepEqual(tinted.dropped, [{ slot: "outputNode", needs: ["the lit colour (output)"], alternative: true }]);

  // The lit materials are as they were.
  assert.equal(compileNodeMaterial(standard((m) => { m.colorNode = vec4(1, 0, 0, 1); })).shown, false);
});

test("materials with the same nodes share one function; hasNodeSlots tells a node material with a surface slot", () => {
  const make = (k: number) => standard((m) => { m.roughnessNode = sin(positionWorld.x.mul(uniform(k))); });
  const a = compileNodeMaterial(make(2));
  const b = compileNodeMaterial(make(5));
  assert.equal(a.name, b.name);
  assert.equal(a.code, b.code);
  assert.equal(a.params(frame)[0], 2);
  assert.equal(b.params(frame)[0], 5);
  const c = compileNodeMaterial(standard((m) => { m.roughnessNode = sin(positionWorld.y.mul(uniform(2))); }));
  assert.notEqual(a.name, c.name);
  assert.equal(hasNodeSlots(make(1)), true);
  assert.equal(hasNodeSlots(new THREE.MeshStandardNodeMaterial()), false);
  assert.equal(hasNodeSlots(new THREE.MeshStandardMaterial()), false);
});

test("rayTraced(raster, traced): the path tracer builds its second node, a rasterizer its first, and neither the other", () => {
  // In the compiler: the second node. The first reads what a hit does not have, and is not asked for it.
  const r = compileNodeMaterial(standard((m) => {
    m.emissiveNode = rayTraced(vec3(screenUV, 1), vec3(0, 1, 1));
    m.roughnessNode = mix(float(0.1), float(0.9), rayTraced(fwidth(uv().x), float(0.5)));
    m.positionNode = rayTraced(positionWorld, positionLocal.mul(vec3(0.5, 1, 1)));
  }));
  assert.deepEqual(r.used, ["roughnessNode", "emissiveNode", "positionNode"]);
  assert.deepEqual(r.dropped, [], "what the rasterizer's node reads is not missed");
  assert.match(flat(r.code), /o\.roughness = mix\( 0\.1, 0\.9, 0\.5 \);/);
  assert.match(flat(r.code), /o\.emissive = \(vec3<f32>\( 0\.0, 1\.0, 1\.0 \)\) \* base\.emissive;/);
  assert.match(flat(r.vertex!.code), /p = \( vert\.p \* vec3<f32>\( 0\.5, 1\.0, 1\.0 \) \);/, "in a vertex function too");

  // Without it, the same slot is left to the standard material.
  assert.equal(compileNodeMaterial(standard((m) => { m.emissiveNode = vec3(screenUV, 1); })).dropped.length, 1);
  // What the path tracer's own node cannot have is still said.
  const both = compileNodeMaterial(standard((m) => { m.emissiveNode = rayTraced(vec3(1, 0, 0), vec3(screenUV, 1)); }));
  assert.deepEqual(both.used, []);
  assert.match(both.dropped[0]!.needs.join("; "), /pixel's coordinate/);

  // The type is the taken node's.
  const typed = compileNodeMaterial(standard((m) => { m.colorNode = rayTraced(float(1) as never, vec4(0.2, 0.4, 0.6, 1)); }));
  assert.match(flat(typed.code), /o\.base = \(vec4<f32>\( 0\.2, 0\.4, 0\.6, 1\.0 \)\)\.rgb;/);

  // In three.js's own builder (what its WebGPURenderer makes for a material): the first node, and the second is
  // not built.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const stock = () => {
    const builder = new (THREE as unknown as { WGSLNodeBuilder: new (object: unknown, renderer: unknown) => any }).WGSLNodeBuilder(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial()), {
      backend: { utils: { getTextureSampleData: () => ({ primarySamples: 1 }) }, capabilities: { getUniformBufferLimit: () => 65536 }, compatibilityMode: false },
      debug: { diagnostics: { keywords: false } }, hasFeature: () => false, hasCompatibility: () => false, getRenderTarget: () => null, getMRT: () => null, contextNode: null, library: null,
    });
    builder.camera = new THREE.PerspectiveCamera();
    builder.scene = new THREE.Scene();
    builder.setShaderStage("fragment");
    return builder;
  };
  assert.equal(stock().isRayTraced, undefined, "three.js's builder says nothing of the kind");
  let built = 0;
  const counted = Fn(() => { built++; return vec3(0, 1, 1); });
  assert.equal(flat(stock().flowStagesNode(rayTraced(vec3(1, 0, 0), counted()), "vec3").result), "vec3<f32>( 1.0, 0.0, 0.0 )");
  assert.equal(built, 0, "a rasterizer does not build the path tracer's node");

  // The fact is the builder's: a function of an application's own reads it as the node does.
  const own = Fn(([a, b]: any[], builder: any) => (builder.isRayTraced === true ? b : a));
  assert.match(flat(compileNodeMaterial(standard((m) => { m.roughnessNode = own(float(0.1), float(0.7)); })).code), /o\.roughness = 0\.7;/);
  assert.equal(stock().flowStagesNode(own(float(0.1), float(0.7)), "float").result, "0.1");

  // It is a node like any other, and it wants both.
  const node = rayTraced(1 as never, vec3(0, 1, 1)) as unknown as RayTracedNode;
  assert.ok(node instanceof RayTracedNode && node.isRayTracedNode && node.raster.isNode === true, "a plain value is made a node");
  assert.throws(() => rayTraced(vec3(1, 0, 0), undefined as never), /both nodes are needed/);
  assert.throws(() => rayTraced(null as never, vec3(1, 0, 0)), /both nodes are needed/);

  // The entry an application's materials import in a browser too: three.js's node system, nothing of the renderer.
  const from = [...readFileSync(new URL("../src/nodes.ts", import.meta.url), "utf8").matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]!);
  assert.deepEqual([...new Set(from)].sort(), ["three/tsl", "three/webgpu"]);
});

test("the renderer compiles a node material once, sends its function and emission unit, and only parameters after", () => {
  const calls: { op: string; args: unknown[] }[] = [];
  const engine = new Proxy({}, { get: (_t, op) => (op === "then" ? undefined : (...args: unknown[]) => { calls.push({ op: String(op), args }); }) }) as unknown as PathEngine;
  let compiles = 0;
  const renderer = new ThreeRTRenderer({ engine, nodeMaterials: (m) => { compiles++; return compileNodeMaterial(m); } });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const power = uniform(3);
  const material = standard((m) => { m.emissiveNode = vec3(0.2, 0.4, 1).mul(pow(oneMinus(dot(normalWorld, positionViewDirection).saturate()), power)); });
  const dropped = standard((m) => { m.colorNode = vec4(screenUV, 0, 1); });
  dropped.name = "screen";
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), material), new THREE.Mesh(new THREE.BoxGeometry(), dropped), new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.join(" ")); };
  try {
    renderer.render(scene, camera);
    const shaders = calls.filter((c) => c.op === "shader");
    assert.equal(shaders.length, 1, "one function: the material whose only slot was dropped has none");
    assert.match(String(shaders[0]!.args[0]), /^tsl_[0-9a-f]{8}$/);
    assert.match(String(shaders[0]!.args[1]), /^fn mf_tsl_[0-9a-f]{8}\(i: MatIn, m: Material, base: MatOut\) -> MatOut \{/);
    const sent = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc);
    const withShader = sent.filter((d) => d.shader);
    assert.equal(withShader.length, 1);
    assert.equal(withShader[0]!.shader!.id, shaders[0]!.args[0]);
    assert.equal(withShader[0]!.shader!.params[0], 3);
    assert.deepEqual(withShader[0]!.emissive, [1, 1, 1], "the unit the function's emission is in");
    assert.equal(withShader[0]!.emissiveIntensity, 1);
    assert.equal(warned.length, 1);
    assert.match(warned[0]!, /colorNode of the node material "screen" is not compiled \(it needs the pixel's coordinate/);
    assert.match(warned[0]!, /rayTraced\(raster, traced\) of "@threert\/three\/nodes"/, "the warning names the way out");
    assert.deepEqual(renderer.getNodeMaterialReport(dropped), { used: [], dropped: [{ slot: "colorNode", needs: ["the pixel's coordinate (screen space)"], alternative: true }], approximations: [] });
    assert.deepEqual(renderer.getNodeMaterialReport(material)!.used, ["emissiveNode"]);
    assert.equal(renderer.getNodeMaterialReport(new THREE.MeshStandardMaterial()), null);

    calls.length = 0;
    renderer.render(scene, camera);
    assert.equal(calls.filter((c) => c.op === "material" || c.op === "shader").length, 0, "nothing is sent for a frame in which nothing changed");
    power.value = 0.8;
    renderer.render(scene, camera);
    assert.equal(calls.filter((c) => c.op === "shader").length, 0, "a uniform's change does not compile anything");
    const again = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc);
    assert.equal(again.length, 1);
    assert.equal(again[0]!.shader!.params[0], 0.8);
    assert.equal(compiles, 2, "each node material was compiled once");

    material.roughnessNode = float(0.2);
    material.needsUpdate = true;
    calls.length = 0;
    renderer.render(scene, camera);
    assert.equal(compiles, 3, "a material whose nodes changed (needsUpdate) is compiled again");
    assert.equal(calls.filter((c) => c.op === "shader").length, 1);
  } finally {
    console.warn = warn;
  }

  // Without a compiler a node material is the standard material it extends.
  calls.length = 0;
  const plain = new ThreeRTRenderer({ engine });
  plain.render(scene, camera);
  assert.equal(calls.filter((c) => c.op === "shader").length, 0);
  assert.equal(plain.getNodeMaterialReport(material), null);

  // A material whose function writes the colour it shows is sent as the engine's unlit one, its own colour as 1.
  calls.length = 0;
  const flatRed = new THREE.MeshBasicNodeMaterial({ color: 0x336699 });
  flatRed.colorNode = vec4(1, 0, 0, 1);
  const shownScene = new THREE.Scene();
  shownScene.add(new THREE.Mesh(new THREE.BoxGeometry(), flatRed));
  new ThreeRTRenderer({ engine, nodeMaterials: compileNodeMaterial }).render(shownScene, camera);
  const flatSent = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc).find((d) => d.shader)!;
  assert.equal(flatSent.unlit, true);
  assert.deepEqual(flatSent.color, [1, 1, 1]);

  // A function that reads the vertex colours of a material without `vertexColors`: on a geometry that has colours the
  // material is sent to carry them (not to be tinted by them); on one that has none it is sent as it is.
  calls.length = 0;
  const reading = standard((m) => { m.roughnessNode = vertexColor().r; });
  const painted = new THREE.BoxGeometry();
  painted.setAttribute("color", new THREE.BufferAttribute(new Float32Array(painted.getAttribute("position").count * 3).fill(0.5), 3));
  const colourScene = new THREE.Scene();
  colourScene.add(new THREE.Mesh(painted, reading), new THREE.Mesh(new THREE.BoxGeometry(), reading));
  new ThreeRTRenderer({ engine, nodeMaterials: compileNodeMaterial }).render(colourScene, camera);
  const colourSent = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc).filter((d) => d.shader);
  assert.deepEqual(colourSent.map((d) => [d.vertexColorData === true, d.vertexColors === true]), [[true, false], [false, false]]);

  // An instanced mesh's per-instance attributes are sent as its instances' custom data, where its material's function
  // reads them; again when an attribute changes.
  calls.length = 0;
  const painted4 = standard((m) => { m.colorNode = vec4(attribute("paint", "vec3"), 1); });
  const crowdGeometry = new THREE.BoxGeometry();
  const paint = new THREE.InstancedBufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 3);
  crowdGeometry.setAttribute("paint", paint);
  const crowd = new THREE.InstancedMesh(crowdGeometry, painted4, 3);
  for (let k = 0; k < 3; k++) crowd.setMatrixAt(k, new THREE.Matrix4().makeTranslation(k * 2, 0, 0));
  const crowdScene = new THREE.Scene();
  crowdScene.add(crowd);
  const crowdRenderer = new ThreeRTRenderer({ engine, nodeMaterials: compileNodeMaterial });
  crowdRenderer.render(crowdScene, camera);
  assert.match(String(calls.find((c) => c.op === "shader")!.args[1]), /hit\.custom\.xyz/);
  const sentInstances = calls.filter((c) => c.op === "instances");
  assert.deepEqual(Array.from(sentInstances.at(-1)!.args[4] as Float32Array), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  assert.deepEqual(crowdRenderer.getNodeMaterialReport(painted4)!.used, ["colorNode"]);
  calls.length = 0;
  crowdRenderer.render(crowdScene, camera);
  assert.equal(calls.filter((c) => c.op === "instances").length, 0, "nothing changed: nothing sent");
  paint.setXYZ(1, 1, 1, 0);
  paint.needsUpdate = true;
  crowdRenderer.render(crowdScene, camera);
  assert.deepEqual(Array.from(calls.filter((c) => c.op === "instances").at(-1)!.args[4] as Float32Array).slice(4, 8), [1, 1, 0, 0]);

  // A positionNode: its vertex function is registered once (told from a material function by its declaration) and
  // named by the material, with its parameters; a change of a uniform sends the parameters alone.
  calls.length = 0;
  const lift = uniform(0.5);
  const waving = standard((m) => { m.positionNode = positionLocal.add(vec3(0, lift, 0)); });
  const wavingScene = new THREE.Scene();
  wavingScene.add(new THREE.Mesh(new THREE.BoxGeometry(), waving));
  const wavingRenderer = new ThreeRTRenderer({ engine, nodeMaterials: compileNodeMaterial });
  wavingRenderer.render(wavingScene, camera);
  const vertexShaders = calls.filter((c) => c.op === "shader");
  assert.equal(vertexShaders.length, 1);
  assert.match(String(vertexShaders[0]!.args[1]), /^fn vf_tslv_[0-9a-f]{8}\(i: VertIn, mp: array<vec4<f32>, 8>\) -> vec3<f32> \{\n    var p = i\.p;/);
  const wavingSent = calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc).find((d) => d.vertex)!;
  assert.equal(wavingSent.vertex!.id, vertexShaders[0]!.args[0]);
  assert.equal(wavingSent.vertex!.params[0], 0.5);
  assert.equal(wavingSent.shader, undefined, "no material function for a material with only a positionNode");
  calls.length = 0;
  lift.value = 0.75;
  wavingRenderer.render(wavingScene, camera);
  assert.equal(calls.filter((c) => c.op === "shader").length, 0);
  assert.equal((calls.filter((c) => c.op === "material")[0]!.args[1] as MaterialDesc).vertex!.params[0], 0.75);
  // On an instanced mesh the material goes without its vertex function, and the renderer says so once.
  calls.length = 0;
  const copies = new THREE.InstancedMesh(new THREE.BoxGeometry(), waving, 2);
  copies.setMatrixAt(0, new THREE.Matrix4());
  copies.setMatrixAt(1, new THREE.Matrix4().makeTranslation(2, 0, 0));
  wavingScene.add(copies);
  const said: string[] = [];
  console.warn = (...a: unknown[]) => { said.push(a.join(" ")); };
  try { wavingRenderer.render(wavingScene, camera); wavingRenderer.render(wavingScene, camera); } finally { console.warn = warn; }
  assert.equal(said.length, 1);
  assert.match(said[0]!, /positionNode of the node material .* moves the vertices of a plain mesh only/);
  assert.ok(calls.filter((c) => c.op === "material").map((c) => c.args[1] as MaterialDesc).every((d) => d.vertex === undefined), "the instanced mesh's material has no vertex function");

  // The renderer of the ./tsl entry has the compiler without being given it, and can be told to go without.
  calls.length = 0;
  const nodes = new NodeRenderer({ engine });
  assert.equal(nodes.nodeMaterials, compileNodeMaterial);
  assert.ok(nodes instanceof ThreeRTRenderer);
  console.warn = () => {};
  try { nodes.render(scene, camera); } finally { console.warn = warn; }
  assert.equal(calls.filter((c) => c.op === "shader").length, 1);
  assert.deepEqual(nodes.getNodeMaterialReport(material)!.used, ["roughnessNode", "emissiveNode"]);
  assert.equal(new NodeRenderer({ engine, nodeMaterials: null }).nodeMaterials, null);
});

// (three.js's types do not say what type a `userData` node is of.)
const v3 = (n: unknown) => n as ReturnType<typeof vec3>;

test("each slot's code is a block of the function: what two slots declare does not meet", () => {
  // (three.js names a slot's variables by a count that starts again with each slot.)
  const r = compileNodeMaterial(standard((m) => {
    m.colorNode = Fn(() => { const v = vec3(0.2, 0.4, 0.6).toVar(); v.addAssign(0.1); return vec4(v, 1); })();
    m.roughnessNode = Fn(() => { const v = float(0.2).toVar(); v.addAssign(0.1); return v; })();
  }));
  assert.deepEqual(r.used, ["colorNode", "roughnessNode"]);
  const code = flat(r.code);
  assert.match(code, /\{ \/\/ colorNode var nodeVar0 : vec3<f32>; [^{}]* o\.opacity = [^{}]*; \} \{ \/\/ roughnessNode var nodeVar0 : f32; [^{}]* o\.roughness = nodeVar0; \}/);
});

test("an integer uniform is two floats, its halves of 16 bits; what three.js updates itself is updated as its renderer would", () => {
  const seed = uniform(0x12345678, "uint");
  const r = compileNodeMaterial(standard((m) => { m.roughnessNode = float(seed.bitAnd(255)).div(255); }));
  assert.match(flat(r.code), /o\.roughness = \( f32\( \( \(u32\(\(m\.mp\[0\]\.xy\)\.x\) \| \(u32\(\(m\.mp\[0\]\.xy\)\.y\) << 16u\)\) & 255u \) \) \/ 255\.0 \);/);
  assert.deepEqual(r.params(frame).slice(0, 2), [0x5678, 0x1234]);
  seed.value = 0xffffffff;
  assert.deepEqual(r.params(frame).slice(0, 2), [0xffff, 0xffff]);

  // A reference to the material (its colour): followed each time the parameters are asked for.
  const tinted = new THREE.MeshStandardNodeMaterial();
  tinted.color.setRGB(0.25, 0.5, 1);
  tinted.emissiveNode = materialColor.mul(0.5);
  const t = compileNodeMaterial(tinted);
  assert.deepEqual(t.used, ["emissiveNode"]);
  assert.deepEqual(t.params({ ...frame, material: tinted }).slice(0, 3), [0.25, 0.5, 1]);
  tinted.color.setRGB(1, 0.5, 0.25);
  assert.deepEqual(t.params({ ...frame, material: tinted }).slice(0, 3), [1, 0.5, 0.25]);
});

test("a value of each object is not a material's parameter: the slot that reads one is dropped, and says so", () => {
  const needs = ["a value of each object (userData, a uniform updated for each object): a material's parameters are the material's"];
  const r = compileNodeMaterial(standard((m) => {
    m.colorNode = vec4(v3(userData("tint", "color")), 1);
    m.roughnessNode = float(0.4);
  }));
  assert.deepEqual(r.used, ["roughnessNode"]);
  assert.deepEqual(r.dropped, [{ slot: "colorNode", needs, alternative: true }]);
  assert.doesNotThrow(() => r.params(frame));
  // range(): a value of each instance that three.js makes of the instance's index and a seed of the object.
  const spread = compileNodeMaterial(standard((m) => { m.colorNode = vec4(range(new THREE.Color(0x202020), new THREE.Color(0xffffff)).rgb, 1); }));
  assert.deepEqual(spread.dropped, [{ slot: "colorNode", needs, alternative: true }]);
  assert.doesNotThrow(() => spread.params(frame));
  // (three.js updates a texture's own matrix as it draws each object too: that one is the texture's, and a parameter.)
  const map = new THREE.Texture();
  map.repeat.set(3, 2);
  const mapped = compileNodeMaterial(standard((m) => { m.colorNode = texture(map); }));
  assert.deepEqual(mapped.dropped, []);
  assert.deepEqual([mapped.params(frame)[0], mapped.params(frame)[5]], [3, 2]);
});
