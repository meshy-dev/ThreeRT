// From a click to an asset: which mesh was hit, which file and copy it belongs to, and how that copy stands in the
// world, so that "top" and "left" mean what the player sees.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { readPixels } from "./pixels.ts";
import { invert, move, multiply, normalize, type Vec3 } from "../asset/model.ts";
import type { Place } from "../asset/plan.ts";
import { sightOf } from "./answer.ts";
import { cannotSave, saveMesh, titleOf, toBase64 } from "./made.ts";
import type { Clicked } from "./messages.ts";
import { isGL, pointOf } from "./older.ts";
import { fills, isBare, placesItself, texturesOf, type View } from "./stage.ts";
import { stretches, type Swapper } from "./swap.ts";
import { inScene, partId, type Asset, type Copy, type Tracker } from "./track.ts";

export { inScene };
export interface Picked { scene: THREE.Scene; asset: Asset; copy: Copy; mesh: THREE.Mesh; /** The one of many instances. */ nth?: number; /** In the world. */ point: THREE.Vector3; place: Place; clicked: Clicked; made?: string }
/** What a look finds at the end of a ray. A string says why it can't be used, and what lies behind may be. */
type End<T> = (hit: THREE.Intersection, view: View, material: THREE.MeshStandardMaterial, ray: THREE.Ray) => T | string;
/** The place in the world under a point of the window. */
export interface Under { point: THREE.Vector3; /** Which way the surface looks there. */ facing: THREE.Vector3; mesh: THREE.Mesh; nth?: number; view: View; /** Far away and all around. */ sky: boolean }
/** What a look goes through as if it was not there. */
export type Through = (mesh: THREE.Object3D, instance?: number) => boolean;

/** The asset's own space to the world, for one of its meshes. `at` is where the mesh, or one instance of it, stands. */
function assetToWorld(mesh: THREE.Mesh, toAsset: ArrayLike<number>, fit: THREE.Matrix4, at = mesh.matrixWorld): number[] {
  const skin = mesh as THREE.SkinnedMesh;
  // Bones carry a skinned surface, whatever its own mesh node does.
  const vertex = skin.isSkinnedMesh && skin.skeleton?.bones.length
    ? new THREE.Matrix4().multiplyMatrices(skin.skeleton.bones[0].matrixWorld, skin.skeleton.boneInverses[0]).multiply(skin.bindMatrix)
    : at;
  const home = multiply(multiply(vertex.elements, fit.elements), invert(toAsset)), scale = stretches.get(mesh.geometry);
  // The bones carry the edit's scale. The asset's space is the one the edits work in, which has it already.
  return scale ? multiply(home, invert(scale.asset)) : home;
}

/** The direction in the asset's space along which things get higher in the world. */
function upOf(toWorld: number[], loose: boolean): Vec3 {
  const up = normalize([toWorld[1], toWorld[5], toWorld[9]]);
  // An animated object sways. It still stands on its feet.
  const most = up.map(Math.abs).indexOf(Math.max(...up.map(Math.abs)));
  if (Math.abs(up[most]) > (loose ? 0.8 : 0.9995)) return up.map((v, i) => i === most ? Math.sign(v) : 0) as Vec3;
  return up.map(v => Math.round(v * 1e5) / 1e5) as Vec3;
}

/** A ray through a point of a camera's picture, from (0, 0) at the bottom left to (1, 1). It ends where the picture does. */
/** Whether a camera looks along +z, as a bare one without a projection does. It sees the front of what faces the other way. */
const isTurned = (c: THREE.Camera) => !hasLens(c) && c.projectionMatrix.determinant() > 0;
const hasLens = (c: THREE.Camera) => (c as THREE.PerspectiveCamera).isPerspectiveCamera || (c as THREE.OrthographicCamera).isOrthographicCamera;
function rayAt(camera: THREE.Camera, { x, y }: { x: number; y: number }): THREE.Raycaster {
  const ray = new THREE.Raycaster(), { near, far, isOrthographicCamera } = camera as THREE.OrthographicCamera;
  camera.updateMatrixWorld();
  if (!hasLens(camera)) {
    // A bare Camera, as full-screen steps often have. A game that gives it a projection may leave out the inverse.
    const back = camera.projectionMatrix.clone().invert().premultiply(camera.matrixWorld);
    const [from, to] = (isTurned(camera) ? [1, -1] : [-1, 1]).map(z => new THREE.Vector3(x * 2 - 1, y * 2 - 1, z).applyMatrix4(back));
    ray.far = from.distanceTo(to);
    ray.set(from, to.sub(from).normalize());
    return ray;
  }
  ray.setFromCamera(new THREE.Vector2(x * 2 - 1, y * 2 - 1), camera as THREE.PerspectiveCamera);
  if (isOrthographicCamera) { ray.ray.origin.addScaledVector(ray.ray.direction, near); ray.far = far - near; } else if (far > near) {
    const slant = ray.ray.direction.dot(new THREE.Vector3(0, 0, -1).transformDirection(camera.matrixWorld));
    ray.near = near / slant; ray.far = far / slant;
  }
  return ray;
}

/** Where on a texture a hit lies, as shaders count: (0, 0) is its first row. */
function placeOn(texture: THREE.Texture, hit: THREE.Intersection): THREE.Vector2 | undefined {
  const uv = (texture.channel === 1 ? hit.uv1 : undefined) ?? hit.uv;
  if (!uv) return;
  if (texture.matrixAutoUpdate) texture.updateMatrix();
  const at = texture.transformUv(uv.clone());
  if (texture.flipY) at.y = 1 - at.y;
  return at;
}

/** The scene behind a surface: `at` is the point of its picture, counted from the bottom left. `place`: the clicked
 *  point of the picture that the surface is in, for shaders that look things up by the place on the screen. */
function pictureOn(material: THREE.Material & Record<string, any>, hit: THREE.Intersection, views: View[], camera: THREE.Camera, place?: THREE.Vector2): { view: View; at: THREE.Vector2 } | undefined {
  // The one drawn last is the one that is seen.
  const drawn = (t: any) => t?.isTexture && !t.isCubeTexture ? views.findLast(v => v.target && texturesOf(v.target).includes(t)) : undefined;
  for (const [name, node] of [["map", "colorNode"], ["emissiveMap", "emissiveNode"]]) {
    const texture = material[node] ? undefined : material[name], view = drawn(texture), at = view && placeOn(texture, hit);
    // The first row of a picture is its lowest in WebGL.
    if (at) return { view: view!, at: new THREE.Vector2(at.x, isGL(view!.renderer) ? at.y : 1 - at.y) };
  }
  // A triangle over the whole picture often has no place on a texture. Its shader goes by the place on the screen.
  const on = isBare(camera) && placesItself(material) && place || (hit.uv ?? place);
  for (const u of Object.values(material.uniforms ?? {}) as ({ value?: unknown } | undefined)[]) { const view = drawn(u?.value); if (view && on) return { view, at: on.clone() }; }
  const seen = new Set<unknown>();
  const look = (node: any): ReturnType<typeof pictureOn> => {
    // One channel by itself is a mask, a height or a depth, and no picture.
    if (!node?.isNode || seen.has(node) || node.isSplitNode && node.components.length === 1) return;
    seen.add(node);
    if (!node.isTextureNode) { for (const c of node.getChildren()) { const found = look(c); if (found) return found; } return; }
    const view = drawn(node.value), by = node.uvNode;
    if (!view || !on) return;
    let flat = false;
    by?.traverse?.((n: any) => { flat ||= n === TSL.screenCoordinate; });
    if (flat) return place && { view, at: place };
    const at = by || !hit.uv ? on.clone() : placeOn(node.value, hit)!;
    // Sums on the place are most often there to turn the picture over, so that its first row is at the top.
    if (!by || by.type === "AttributeNode") at.y = 1 - at.y;
    return { view, at };
  };
  for (const node of ["colorNode", "emissiveNode", "fragmentNode", "outputNode"]) { const found = look(material[node]); if (found) return found; }
}

/** How solid a surface is where it was hit, from 0 to 1. */
function solidAt(material: THREE.MeshStandardMaterial, hit: THREE.Intersection): number {
  let out = material.opacity;
  for (const [texture, channel] of [[material.map, 3], [material.alphaMap, 1]] as const) {
    if (!texture?.image || texture.isRenderTargetTexture) continue;
    const { width, height, data, most } = readPixels(texture), at = data && placeOn(texture, hit);
    if (!at) continue;
    const x = Math.min(width - 1, Math.floor(at.x * width)), y = Math.min(height - 1, Math.floor((texture.flipY ? 1 - at.y : at.y) * height));
    out *= data![(Math.max(0, y) * width + Math.max(0, x)) * 4 + channel] / most;
  }
  return out;
}

/** Whether a click goes through a surface to what is behind it. `overlay`: it lies over another scene. */
function letsThrough(material: THREE.MeshStandardMaterial, hit: THREE.Intersection, overlay: boolean): boolean {
  if (!material || material.visible === false || material.colorWrite === false) return true;
  if (overlay && material.transparent) return true;
  // Sprites are glows, smoke and labels: what counts is what one sees more of.
  if ((hit.object as THREE.Sprite).isSprite) return material.blending === THREE.AdditiveBlending || solidAt(material, hit) < 0.5;
  return !!(material.transparent || material.alphaTest > 0) && solidAt(material, hit) < Math.max(0.05, material.alphaTest);
}

/** A dome or a box around everything, seen from inside or painted first. One that takes light is a room. */
const isSky = (m: THREE.Material) => m.side === THREE.BackSide && !/^Mesh(Standard|Physical|Lambert|Phong|Toon)/.test(m.type) || !m.depthWrite && !m.transparent;

/** A light beam or a halo. It only adds light, so that what is behind it shows, and that is what one means to click.
 *  How strong a shader's light is can't be told from here. */
const isGlow = (m: THREE.MeshStandardMaterial & Record<string, any>, hit: THREE.Intersection) => m?.blending === THREE.AdditiveBlending && !m.depthWrite && (m.isShaderMaterial || !!m.opacityNode || solidAt(m, hit) < 0.5);

/** Whether a surface is missing where it was hit, because the game cuts the object open. */
function cutAway({ object, point }: THREE.Intersection, material: THREE.Material | undefined, renderer: View["renderer"]): boolean {
  const beyond = (p: THREE.Plane) => p.distanceToPoint(point) < 0, own = renderer?.localClippingEnabled && material?.clippingPlanes;
  if (renderer && isGL(renderer) && (renderer.clippingPlanes?.some(beyond) || own && own.length && (material.clipIntersection ? own.every(beyond) : own.some(beyond)))) return true;
  for (let at: THREE.Object3D | null = object; at; at = at.parent) {
    const { isClippingGroup, enabled, clippingPlanes: planes, clipIntersection } = at as THREE.ClippingGroup;
    if (isClippingGroup && enabled && planes.length && (clipIntersection ? planes.every(beyond) : planes.some(beyond))) return true;
  }
  return false;
}

/** three.js's own test, from before the game runs. Libraries such as three-mesh-bvh put one in its place that knows no bones. */
const testMesh = THREE.Mesh.prototype.raycast;

const materialOf = (hit: THREE.Intersection) => { const own = (hit.object as THREE.Mesh).material; return (Array.isArray(own) ? own[hit.face?.materialIndex ?? 0] : own) as THREE.MeshStandardMaterial; };
/** Whether three.js draws `a` after `b`. Of two surfaces in one plane, that one is seen. */
function drawnLater(a: THREE.Intersection, b: THREE.Intersection, gl: boolean): boolean {
  const m = materialOf(a), n = materialOf(b);
  return (+!!m?.transparent - +!!n?.transparent || a.object.renderOrder - b.object.renderOrder || (gl && !m?.transparent ? m?.id - n?.id : 0) || a.object.id - b.object.id) > 0;
}

const NOTHING = "There is nothing here. Click an object.";

const spot: End<Under> = (hit, view, material, ray) => {
  const mesh = hit.object as THREE.Mesh, stands = mesh.matrixWorld.clone(), nth = hit.instanceId;
  if (nth !== undefined) { const own = new THREE.Matrix4(); (mesh as THREE.InstancedMesh).getMatrixAt(nth, own); stands.multiply(own); }
  const facing = (hit.face?.normal ?? new THREE.Vector3(0, 1, 0)).clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(stands));
  // A sheet or a room that is seen from its other side.
  if (facing.dot(ray.direction) > 0) facing.negate();
  return { point: hit.point.clone(), facing, mesh, nth, view, sky: isSky(material) };
};

export class Picker {
  private readonly tracker: Tracker;
  private readonly swapper: Swapper;
  constructor(tracker: Tracker, swapper: Swapper) { this.tracker = tracker; this.swapper = swapper; }

  /** What is under a point of the window, in the scene drawn last that has something there. A string says why nothing
   *  there can be edited. */
  pick(views: View[], x: number, y: number): Picked | string { return this.seek(views, x, y, (hit, view) => this.describe(hit, view)); }

  /** The place there, whatever it belongs to. */
  under(views: View[], x: number, y: number, through?: Through): Under | undefined {
    this.through = through;
    try { const found = this.seek<Under>(views, x, y, spot, false); return typeof found === "string" ? undefined : found; } finally { this.through = undefined; }
  }

  /** The height of what is right under a place in the world. */
  below(view: View, from: THREE.Vector3, through: Through): number | undefined {
    this.through = through;
    try {
      const found = this.follow(new THREE.Raycaster(from, new THREE.Vector3(0, -1, 0)), view, false, [], undefined, spot, false);
      return typeof found === "string" || found.sky || Math.abs(found.facing.y) < 0.3 ? undefined : found.point.y;
    } finally { this.through = undefined; }
  }
  private through?: Through;

  /** `into`: also into the scene that a screen in the world shows. */
  private seek<T>(views: View[], x: number, y: number, end: End<T>, into = true): T | string {
    let why: string | undefined;
    const under: { view: View; at: THREE.Vector2 }[] = [];
    for (const view of views) {
      const { area, renderer } = view;
      if (!area) continue;
      const box = renderer.domElement.getBoundingClientRect(), left = (x - box.left) / (box.width || innerWidth), top = (y - box.top) / (box.height || innerHeight);
      const is = (a: THREE.Vector4) => left >= a.x && left <= a.x + a.z && top >= a.y && top <= a.y + a.w;
      if (is(area) && !view.hidden?.some(is)) under.push({ view, at: new THREE.Vector2((left - area.x) / area.z, 1 - (top - area.y) / area.w) });
    }
    for (const [i, { view, at }] of [...under.entries()].reverse()) {
      const found = this.follow(rayAt(view.camera, at), view, under.slice(0, i).some(u => u.view.scene !== view.scene), views, at, end, into);
      if (typeof found !== "string") return found;
      if (found !== NOTHING) why ??= found;
    }
    return why ?? NOTHING;
  }

  /** What is on a ray through a scene. */
  along(ray: THREE.Raycaster, view: View): Picked | string { return this.follow(ray, view, false, [], undefined, (hit, view) => this.describe(hit, view), true); }

  /** The first thing on a ray. What is see-through in an overlay, such as a vignette, lets the click pass, and a surface
   *  that shows the picture of another scene leads there. `at`: the point of the view's picture. */
  private follow<T>(ray: THREE.Raycaster, view: View, overlay: boolean, views: View[], at: THREE.Vector2 | undefined, end: End<T>, into: boolean): T | string {
    // The game may have moved things since.
    const back = view.cast?.stand(true);
    try { return this.look(ray, view, overlay, views, at, end, into); } finally { back?.(); }
  }

  private look<T>(ray: THREE.Raycaster, view: View, overlay: boolean, views: View[], at: THREE.Vector2 | undefined, end: End<T>, into: boolean): T | string {
    const { camera } = view, others = views.filter(v => v !== view), back = view.cast?.put();
    let hit: THREE.Intersection | undefined, material!: THREE.MeshStandardMaterial, behind: ReturnType<typeof pictureOn>;
    try {
      let found = this.first(ray, view, overlay);
      if (!found && isBare(camera)) { found = this.first(rayAt(camera, { x: 0.5, y: 0.5 }), view, overlay); if (!found || !placesItself(found.material) || !fills(found.hit.object as THREE.Mesh, camera)) found = undefined; }
      if (found) ({ hit, material } = found);
      if (found) behind = pictureOn(found.material, found.hit, others, camera, at);
    } finally { back?.(); }
    if (!hit) return NOTHING;
    const mesh = hit.object as THREE.Mesh;
    if (behind && (into || fills(mesh, camera))) {
      const found = this.follow(rayAt(behind.view.camera, behind.at), behind.view, false, others, behind.at, end, into);
      if (found !== NOTHING || fills(mesh, camera)) return found;
    }
    return end(hit, view, material, ray.ray);
  }

  private first(ray: THREE.Raycaster, { camera, scene, renderer }: View, overlay: boolean): { hit: THREE.Intersection; material: THREE.MeshStandardMaterial } | undefined {
    const hits: THREE.Intersection[] = [];
    ray.camera ??= camera;
    ray.layers.mask = camera.layers.mask;
    (function walk(o: THREE.Object3D) {
      if (!o.visible) return;
      const mesh = o as THREE.SkinnedMesh;
      if ((mesh.isMesh || (o as unknown as THREE.Sprite).isSprite) && o.layers.test(ray.layers)) {
        // Kept from an earlier pose, these would hide the object from the ray. The game goes on with its own. A mesh with
        // bones is tested whole, because r152 looks for its bounds in a wrong place.
        const kept = [mesh, mesh.geometry].filter(on => on && "boundingSphere" in on).map(on => ({ on, boundingBox: on.boundingBox, boundingSphere: on.boundingSphere }));
        const holder = mesh.isSkinnedMesh ? mesh.geometry : (o as THREE.InstancedMesh).isInstancedMesh && "boundingSphere" in o ? mesh : undefined;
        if (holder) Object.assign(holder, { boundingBox: null, boundingSphere: mesh.isSkinnedMesh ? new THREE.Sphere(new THREE.Vector3(), Infinity) : null });
        // Games switch off an object's own test so that their aim passes it. It can be seen all the same.
        const { raycast } = Object.hasOwn(o, "raycast") ? Object.getPrototypeOf(o) as THREE.Object3D : o;
        try { (mesh.isSkinnedMesh && raycast === THREE.SkinnedMesh.prototype.raycast ? testMesh : raycast).call(o as THREE.Mesh, ray, hits); } finally {
          // A shape that had none gets none: the game may fill it in later, and three.js would trust the old ones.
          for (const { on, boundingBox, boundingSphere } of kept) {
            if (on.boundingBox !== boundingBox) on.boundingBox = boundingBox;
            if (on.boundingSphere !== boundingSphere) on.boundingSphere = boundingSphere;
          }
        }
      }
      for (const c of o.children) walk(c);
    })(scene);
    let front: { hit: THREE.Intersection; material: THREE.MeshStandardMaterial } | undefined, glow: typeof front;
    // What a turned camera shows in front is what its ray gets to last.
    const sign = isTurned(camera) ? -1 : 1;
    for (const hit of hits.sort((a, b) => sign * (a.distance - b.distance))) {
      if (this.through?.(hit.object, hit.instanceId)) continue;
      const material = materialOf(hit), level = front && Math.abs(hit.distance - front.hit.distance) <= 1e-6 * hit.distance;
      // Behind something that is solid, only what is drawn over everything can be seen.
      if (front && (level ? !drawnLater(hit, front.hit, !!renderer && isGL(renderer)) : material?.depthTest !== false || hit.object.renderOrder < front.hit.object.renderOrder || front.material.transparent && !material.transparent)) continue;
      if (cutAway(hit, material, renderer) || letsThrough(material, hit, overlay)) continue;
      if (isGlow(material, hit)) glow ??= { hit, material }; else front = { hit, material };
    }
    return front && !isSky(front.material) ? front : glow ?? front;
  }

  private describe(hit: THREE.Intersection, { camera, scene, plain: bare }: View): Picked | string {
    const mesh = hit.object as THREE.Mesh;
    if ((hit.object as THREE.Sprite).isSprite) return `${mesh.name || mesh.parent?.name || "sprite"} can't be edited: it is a flat picture that always faces the camera.`;
    let tag = this.tracker.tag(mesh), made: string | undefined;
    const label = titleOf(mesh);
    if (!tag?.copy) {
      const why = cannotSave(mesh, this.tracker.reshaped(mesh));
      if (why) return `${label} can't be edited: ${why}.`;
      tag = this.tracker.adoptMade(mesh, (m, nth) => { const glb = saveMesh(m, nth); made = toBase64(glb); return glb; });
    }
    const { asset, copy } = tag!, id = partId(tag!);
    let model;
    try { model = asset.model(); } catch (e) { return `${asset.name} can't be edited: ${(e as Error).message}`; }
    const part = model.parts.find(p => p.id === id), why = this.swapper.refusal(mesh, part);
    if (why || !part) return `${label} can't be edited: ${why}.`;
    if (asset.inside) { asset.inside = false; made = toBase64(asset.bytes); }
    const matrix = (m: THREE.Mesh, at?: THREE.Matrix4) => assetToWorld(m, part.toAsset, this.swapper.fit(m, part) ?? new THREE.Matrix4(), at);
    // One of many instances stands somewhere else than its mesh.
    const many = (mesh as unknown as THREE.InstancedMesh).isInstancedMesh ? mesh as unknown as THREE.InstancedMesh : undefined, stands = mesh.matrixWorld.clone();
    if (many && hit.instanceId !== undefined) { const own = new THREE.Matrix4(); many.getMatrixAt(hit.instanceId, own); stands.multiply(own); }
    const toWorld = matrix(mesh, stands), back = invert(toWorld), skinned = !!(mesh as THREE.SkinnedMesh).isSkinnedMesh;
    const direction = (v: THREE.Vector3): Vec3 => normalize([
      back[0] * v.x + back[4] * v.y + back[8] * v.z, back[1] * v.x + back[5] * v.y + back[9] * v.z, back[2] * v.x + back[6] * v.y + back[10] * v.z]);

    // The hit on the resting surface, also when bones have moved it.
    const p = mesh.geometry.attributes.position, { a, b, c } = hit.face!, corner = (i: number) => new THREE.Vector3().fromBufferAttribute(p, i);
    const posed = [a, b, c].map(i => pointOf(mesh, i, new THREE.Vector3())), local = hit.point.clone().applyMatrix4(stands.clone().invert());
    const share = THREE.Triangle.getBarycoord(local, posed[0], posed[1], posed[2], new THREE.Vector3()) ?? new THREE.Vector3(1, 0, 0);
    const rest = corner(a).multiplyScalar(share.x).addScaledVector(corner(b), share.y).addScaledVector(corner(c), share.z);
    const fit = this.swapper.fit(mesh, part)!, plain = multiply(part.toAsset, fit.clone().invert().elements), toAsset = stretches.has(mesh.geometry) ? multiply(stretches.get(mesh.geometry)!.asset, plain) : plain;
    const at = move(toAsset, [rest.x, rest.y, rest.z]);
    const flat = new THREE.Triangle(corner(a), corner(b), corner(c)).getNormal(new THREE.Vector3()).applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(new THREE.Matrix4().fromArray(toAsset)));

    const up = upOf(toWorld, skinned), ups: Record<string, Vec3> = {}, copies = asset.copies.filter(o => inScene(o, scene));
    for (const other of copies) {
      const m = other.meshes.get(id)?.deref();
      if (!m || other === copy) continue;
      m.updateWorldMatrix(true, false);
      const its = upOf(matrix(m), skinned);
      if (its[0] * up[0] + its[1] * up[1] + its[2] * up[2] < 0.9995) ups[other.id] = its;
    }
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0), away = new THREE.Vector3(...sightOf(camera).away);
    const within = this.together(copy!, mesh, scene, model.parts.length);

    // How the object stands, for the description.
    const bounds = new THREE.Box3(), v = new THREE.Vector3();
    for (const [other, ref] of copy!.meshes) {
      const m = ref.deref();
      if (!m || (within && !within.includes(other))) continue;
      const position = m.geometry.attributes.position, step = Math.max(1, Math.floor(position.count / 3000));
      for (let i = 0; i < position.count; i += step) bounds.expandByPoint(pointOf(m, i, v).applyMatrix4(m === mesh ? stands : m.matrixWorld));
    }
    const size = bounds.getSize(new THREE.Vector3()), height = (hit.point.y - bounds.min.y) / (size.y || 1);
    const world = hit.face!.normal.clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(stands));
    const material = mesh.material as THREE.MeshStandardMaterial;
    return {
      scene, asset, copy: copy!, mesh, made, point: hit.point.clone(), ...(many && many.count > 1 ? { nth: hit.instanceId } : {}),
      place: { up, ups, at: at.map(round) as Vec3, facing: normalize([flat.x, flat.y, flat.z]).map(round) as Vec3, right: direction(right).map(round) as Vec3, away: direction(away).map(round) as Vec3,
        seed: 1 + (copy!.n - 1) * 37, ...(within ? { within } : {}), plain: !!bare },
      clicked: { part: part.name, height: Math.round(Math.min(1, Math.max(0, height)) * 100) / 100, facing: world.y > 0.6 ? "top" : world.y < -0.6 ? "bottom" : "side",
        size: size.toArray().map(s => Math.round(s * 100) / 100) as Vec3, textured: !!material.map, animated: skinned, copy: copy!.id, copies: copies.length, ...(many && many.count > 1 ? { together: many.count } : {}) },
    };
  }

  /** The parts that belong to the clicked thing, when the game shows only some of the file's parts together. */
  private together(copy: Copy, mesh: THREE.Mesh, scene: THREE.Object3D, all: number): string[] | undefined {
    const top = (o: THREE.Object3D) => { while (o.parent && o.parent !== scene) o = o.parent; return o; };
    const root = top(mesh), ids = [...copy.meshes].filter(([, r]) => { const m = r.deref(); return m && top(m) === root; }).map(([id]) => id);
    return ids.length < all ? ids : undefined;
  }
}

const round = (v: number) => Math.round(v * 1e6) / 1e6;
