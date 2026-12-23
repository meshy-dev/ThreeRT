// From a click to an asset: which mesh was hit, which file and copy it belongs to, and how that copy stands in the
// world, so that "top" and "left" mean what the player sees.
import * as THREE from "three/webgpu";
import { invert, move, multiply, normalize, type Vec3 } from "../src/edit-model.ts";
import type { Place } from "../src/edit-plan.ts";
import { cannotSave, saveMesh, toBase64 } from "./made.ts";
import type { Clicked } from "./messages.ts";
import type { View } from "./stage.ts";
import { stretches, type Swapper } from "./swap.ts";
import { partId, within, type Asset, type Copy, type Tracker } from "./track.ts";

export interface Picked { scene: THREE.Scene; asset: Asset; copy: Copy; mesh: THREE.Mesh; place: Place; clicked: Clicked; made?: string }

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

/** A ray through a point of a camera's picture, from (0, 0) at the bottom left to (1, 1). */
function rayAt(camera: THREE.Camera, u: number, v: number): THREE.Raycaster {
  const ray = new THREE.Raycaster();
  camera.updateMatrixWorld();
  ray.setFromCamera(new THREE.Vector2(u * 2 - 1, v * 2 - 1), camera as THREE.PerspectiveCamera);
  return ray;
}

/** The pictures that a material shows, also those in its shader nodes. */
function texturesOf(material: THREE.Material): Set<unknown> {
  const out = new Set<unknown>();
  for (const value of Object.values(material ?? {}) as any[]) {
    if (value?.isTexture) out.add(value);
    else if (value?.isNode) value.traverse?.((n: any) => { if (n.value?.isTexture) out.add(n.value); });
  }
  return out;
}

const NOTHING = "There is nothing here. Click an object.";

export class Picker {
  private readonly tracker: Tracker;
  private readonly swapper: Swapper;
  constructor(tracker: Tracker, swapper: Swapper) { this.tracker = tracker; this.swapper = swapper; }

  /** What is under a point of the window, in the scene drawn last that has something there. A string says why nothing
   *  there can be edited. */
  pick(views: View[], x: number, y: number): Picked | string {
    let why: string | undefined;
    const shown = views.filter(v => v.area);
    for (const [i, view] of [...shown.entries()].reverse()) {
      const { camera, renderer } = view, area = view.area!, box = renderer.domElement.getBoundingClientRect();
      const u = ((x - box.left) / (box.width || innerWidth) - area.x) / area.z, v = ((y - box.top) / (box.height || innerHeight) - area.y) / area.w;
      if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) continue;
      const found = this.along(rayAt(camera, u, 1 - v), view, i > 0, views);
      if (found !== NOTHING && typeof found !== "string") return found;
      if (found !== NOTHING) why ??= found;
    }
    return why ?? NOTHING;
  }

  /** The first thing on a ray. What is see-through in an overlay, such as a vignette, lets the click pass, and a surface
   *  that shows the picture of another scene leads there. */
  along(ray: THREE.Raycaster, view: View, overlay = false, views: View[] = []): Picked | string {
    const { camera, scene } = view;
    ray.layers.mask = camera.layers.mask;
    const meshes: THREE.Object3D[] = [];
    (function walk(o: THREE.Object3D) {
      if (!o.visible) return;
      if ((o as THREE.Mesh).isMesh) meshes.push(o);
      for (const c of o.children) walk(c);
    })(scene);
    for (const o of meshes) {
      const own = o as THREE.SkinnedMesh;
      // Kept from an earlier pose, these would hide the object from the ray.
      if (own.isSkinnedMesh || (own as unknown as THREE.InstancedMesh).isInstancedMesh) { own.boundingBox = null as never; own.boundingSphere = null as never; }
    }
    const hit = ray.intersectObjects(meshes, false).find(h => {
      const m = [(h.object as THREE.Mesh).material].flat()[0] as THREE.Material;
      return m.visible !== false && !(m.transparent && (overlay || m.opacity < 0.05));
    });
    if (!hit) return NOTHING;
    const pictures = texturesOf((hit.object as THREE.Mesh).material as THREE.Material), behind = views.find(v => v !== view && v.target?.textures.some(t => pictures.has(t)));
    if (behind && hit.uv) return this.along(rayAt(behind.camera, hit.uv.x, hit.uv.y), behind, false, views.filter(v => v !== view && v !== behind));
    return this.describe(hit, view);
  }

  private describe(hit: THREE.Intersection, { camera, scene }: View): Picked | string {
    const mesh = hit.object as THREE.Mesh;
    let tag = this.tracker.tag(mesh), made: string | undefined;
    const label = mesh.name || mesh.parent?.name || mesh.geometry.type.replace(/Geometry$/, "").toLowerCase();
    if (!tag?.copy) {
      const why = cannotSave(mesh, this.tracker.reshaped(mesh));
      if (why) return `${label} can't be edited: ${why}.`;
      tag = this.tracker.adoptMade(mesh, m => { const glb = saveMesh(m); made = toBase64(glb); return glb; });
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
    const posed = [a, b, c].map(i => mesh.getVertexPosition(i, new THREE.Vector3())), local = hit.point.clone().applyMatrix4(stands.clone().invert());
    const share = THREE.Triangle.getBarycoord(local, posed[0], posed[1], posed[2], new THREE.Vector3()) ?? new THREE.Vector3(1, 0, 0);
    const rest = corner(a).multiplyScalar(share.x).addScaledVector(corner(b), share.y).addScaledVector(corner(c), share.z);
    const fit = this.swapper.fit(mesh, part)!, plain = multiply(part.toAsset, fit.clone().invert().elements), toAsset = stretches.has(mesh.geometry) ? multiply(stretches.get(mesh.geometry)!.asset, plain) : plain;
    const at = move(toAsset, [rest.x, rest.y, rest.z]);
    const flat = new THREE.Triangle(corner(a), corner(b), corner(c)).getNormal(new THREE.Vector3()).transformDirection(new THREE.Matrix4().fromArray(toAsset));

    const up = upOf(toWorld, skinned), ups: Record<string, Vec3> = {}, copies = asset.copies.filter(o => inScene(o, scene));
    for (const other of copies) {
      const m = other.meshes.get(id)?.deref();
      if (!m || other === copy) continue;
      m.updateWorldMatrix(true, false);
      const its = upOf(matrix(m), skinned);
      if (its[0] * up[0] + its[1] * up[1] + its[2] * up[2] < 0.9995) ups[other.id] = its;
    }
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0), away = camera.getWorldDirection(new THREE.Vector3()).setY(0).normalize();
    const within = this.together(copy!, mesh, scene, model.parts.length);

    // How the object stands, for the description.
    const bounds = new THREE.Box3(), v = new THREE.Vector3();
    for (const [other, ref] of copy!.meshes) {
      const m = ref.deref();
      if (!m || (within && !within.includes(other))) continue;
      const position = m.geometry.attributes.position, step = Math.max(1, Math.floor(position.count / 3000));
      for (let i = 0; i < position.count; i += step) bounds.expandByPoint(m.getVertexPosition(i, v).applyMatrix4(m === mesh ? stands : m.matrixWorld));
    }
    const size = bounds.getSize(new THREE.Vector3()), height = (hit.point.y - bounds.min.y) / (size.y || 1);
    const world = hit.face!.normal.clone().transformDirection(stands);
    const material = mesh.material as THREE.MeshStandardMaterial;
    return {
      scene, asset, copy: copy!, mesh, made,
      place: { up, ups, at: at.map(round) as Vec3, facing: normalize([flat.x, flat.y, flat.z]).map(round) as Vec3, right: direction(right).map(round) as Vec3, away: direction(away).map(round) as Vec3,
        seed: 1 + (copy!.n - 1) * 37, ...(within ? { within } : {}) },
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

export function inScene(copy: Copy, scene: THREE.Object3D): boolean {
  for (const ref of copy.meshes.values()) { const m = ref.deref(); if (m && within(m, scene)) return true; }
  return false;
}
