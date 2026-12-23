// From a click to an asset: which mesh was hit, which file and copy it belongs to, and how that copy stands in the
// world, so that "top" and "left" mean what the player sees.
import * as THREE from "three/webgpu";
import { invert, move, multiply, normalize, type Vec3 } from "../src/edit-model.ts";
import type { Place } from "../src/edit-plan.ts";
import { cannotSave, saveMesh, toBase64 } from "./made.ts";
import type { Clicked } from "./messages.ts";
import type { View } from "./stage.ts";
import type { Swapper } from "./swap.ts";
import { partId, type Asset, type Copy, type Tracker } from "./track.ts";

export interface Picked { asset: Asset; copy: Copy; mesh: THREE.Mesh; place: Place; clicked: Clicked; made?: string }

/** The asset's own space to the world, for one of its meshes. */
function assetToWorld(mesh: THREE.Mesh, toAsset: ArrayLike<number>, fit: THREE.Matrix4): number[] {
  const skin = mesh as THREE.SkinnedMesh;
  // Bones carry a skinned surface, whatever its own mesh node does.
  const vertex = skin.isSkinnedMesh && skin.skeleton?.bones.length
    ? new THREE.Matrix4().multiplyMatrices(skin.skeleton.bones[0].matrixWorld, skin.skeleton.boneInverses[0]).multiply(skin.bindMatrix)
    : mesh.matrixWorld;
  return multiply(multiply(vertex.elements, fit.elements), invert(toAsset));
}

/** The direction in the asset's space along which things get higher in the world. */
function upOf(toWorld: number[], loose: boolean): Vec3 {
  const up = normalize([toWorld[1], toWorld[5], toWorld[9]]);
  // An animated object sways. It still stands on its feet.
  const most = up.map(Math.abs).indexOf(Math.max(...up.map(Math.abs)));
  if (Math.abs(up[most]) > (loose ? 0.8 : 0.9995)) return up.map((v, i) => i === most ? Math.sign(v) : 0) as Vec3;
  return up.map(v => Math.round(v * 1e5) / 1e5) as Vec3;
}

export class Picker {
  private readonly tracker: Tracker;
  private readonly swapper: Swapper;
  constructor(tracker: Tracker, swapper: Swapper) { this.tracker = tracker; this.swapper = swapper; }

  /** What is under a point of the window. A string says why nothing there can be edited. */
  pick(view: View, x: number, y: number): Picked | string {
    const { camera, renderer } = view, box = renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2((x - box.left) / (box.width || innerWidth) * 2 - 1, 1 - (y - box.top) / (box.height || innerHeight) * 2);
    const ray = new THREE.Raycaster();
    camera.updateMatrixWorld();
    ray.setFromCamera(ndc, camera as THREE.PerspectiveCamera);
    return this.along(ray, view);
  }

  /** The first thing on a ray. */
  along(ray: THREE.Raycaster, view: View): Picked | string {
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
      return m.visible !== false && !(m.transparent && m.opacity < 0.05);
    });
    if (!hit) return "There is nothing here. Click an object.";
    return this.describe(hit, view);
  }

  private describe(hit: THREE.Intersection, { camera, scene }: View): Picked | string {
    const mesh = hit.object as THREE.Mesh;
    let tag = this.tracker.tag(mesh), made: string | undefined;
    const label = mesh.name || mesh.parent?.name || mesh.geometry.type.replace(/Geometry$/, "").toLowerCase();
    if (!tag?.copy) {
      const why = cannotSave(mesh);
      if (why) return `${label} can't be edited: ${why}.`;
      tag = this.tracker.adoptMade(mesh, m => { const glb = saveMesh(m); made = toBase64(glb); return glb; });
    }
    const { asset, copy } = tag!, id = partId(tag!);
    let model;
    try { model = asset.model(); } catch (e) { return `${asset.name} can't be edited: ${(e as Error).message}`; }
    const part = model.parts.find(p => p.id === id), why = this.swapper.refusal(mesh, part);
    if (why || !part) return `${label} can't be edited: ${why}.`;
    const matrix = (m: THREE.Mesh, p = part) => assetToWorld(m, p.toAsset, this.swapper.fit(m, p) ?? new THREE.Matrix4());
    const toWorld = matrix(mesh), back = invert(toWorld), skinned = !!(mesh as THREE.SkinnedMesh).isSkinnedMesh;
    const direction = (v: THREE.Vector3): Vec3 => normalize([
      back[0] * v.x + back[4] * v.y + back[8] * v.z, back[1] * v.x + back[5] * v.y + back[9] * v.z, back[2] * v.x + back[6] * v.y + back[10] * v.z]);

    // The hit on the resting surface, also when bones have moved it.
    const p = mesh.geometry.attributes.position, { a, b, c } = hit.face!, corner = (i: number) => new THREE.Vector3().fromBufferAttribute(p, i);
    const posed = [a, b, c].map(i => mesh.getVertexPosition(i, new THREE.Vector3())), local = mesh.worldToLocal(hit.point.clone());
    if ((mesh as unknown as THREE.InstancedMesh).isInstancedMesh && hit.instanceId !== undefined) {
      const m = new THREE.Matrix4();
      (mesh as unknown as THREE.InstancedMesh).getMatrixAt(hit.instanceId, m);
      local.applyMatrix4(m.invert());
    }
    const share = THREE.Triangle.getBarycoord(local, posed[0], posed[1], posed[2], new THREE.Vector3()) ?? new THREE.Vector3(1, 0, 0);
    const rest = corner(a).multiplyScalar(share.x).addScaledVector(corner(b), share.y).addScaledVector(corner(c), share.z);
    const fit = this.swapper.fit(mesh, part)!, toAsset = multiply(part.toAsset, fit.clone().invert().elements);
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
      for (let i = 0; i < position.count; i += step) bounds.expandByPoint(m.getVertexPosition(i, v).applyMatrix4(m.matrixWorld));
    }
    const size = bounds.getSize(new THREE.Vector3()), height = (hit.point.y - bounds.min.y) / (size.y || 1);
    const world = hit.face!.normal.clone().transformDirection(mesh.matrixWorld);
    const material = mesh.material as THREE.MeshStandardMaterial;
    return {
      asset, copy: copy!, mesh, made,
      place: { up, ups, at: at.map(round) as Vec3, facing: normalize([flat.x, flat.y, flat.z]).map(round) as Vec3, right: direction(right).map(round) as Vec3, away: direction(away).map(round) as Vec3,
        seed: 1 + asset.copies.indexOf(copy!) * 37, ...(within ? { within } : {}) },
      clicked: { part: part.name, height: Math.round(Math.min(1, Math.max(0, height)) * 100) / 100, facing: world.y > 0.6 ? "top" : world.y < -0.6 ? "bottom" : "side",
        size: size.toArray().map(s => Math.round(s * 100) / 100) as Vec3, textured: !!material.map, animated: skinned, copy: copy!.id, copies: copies.length },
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
  for (const ref of copy.meshes.values()) for (let o: THREE.Object3D | null | undefined = ref.deref(); o; o = o.parent) if (o === scene) return true;
  return false;
}
