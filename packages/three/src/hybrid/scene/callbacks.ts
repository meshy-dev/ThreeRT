// The render callbacks that an application has on its objects.
import * as THREE from "three/webgpu";

// Three invokes these callbacks for every renderer.render/renderObject.
// The geometry pass is internal: a second call can advance simulation,
// render a portal recursively, or hand a game's uniforms a normal material.
// Restore even inherited properties and their exact descriptors on failure.
export function mutePrepassCallbacks(object: THREE.Object3D) {
  if (callsBack(object)) return mute(object, prototypeOf(object));
}

// A batch notes in a callback of its own that the list of its draws changes.
const prototypeOf = (object: THREE.Object3D) =>
  (object as THREE.BatchedMesh).isBatchedMesh ? THREE.BatchedMesh.prototype : THREE.Object3D.prototype;

/** Whether the application has a render callback on the object. */
export function callsBack(object: THREE.Object3D) {
  const proto = prototypeOf(object);
  return object.onBeforeRender !== proto.onBeforeRender || object.onAfterRender !== proto.onAfterRender;
}

function mute(object: THREE.Object3D, proto: THREE.Object3D) {
  const restore: (()=>void)[] = [];
  for (const key of ["onBeforeRender","onAfterRender"] as const) {
    if (object[key] === proto[key]) continue;
    const d = Object.getOwnPropertyDescriptor(object,key);
    if (d && !d.configurable && !d.writable) continue;
    if (!d && !Object.isExtensible(object)) continue;
    Object.defineProperty(object,key,{value:proto[key],configurable:d?.configurable ?? true,writable:true});
    restore.push(()=>{ if (d) Object.defineProperty(object,key,d); else Reflect.deleteProperty(object,key); });
  }
  return () => { for (const reset of restore) reset(); };
}

/** Leaves out the walk through the scene for its matrices with which Three starts a render, if they are up to date. That
 * walk comes before all callbacks of the application, and whatever those render places the scene as ever. The result takes
 * it back where there was no render. */
export function skipPlacing(scene: THREE.Scene) {
  const own = Object.getOwnPropertyDescriptor(scene, "updateMatrixWorld");
  if (!scene.matrixWorldAutoUpdate || own?.configurable === false) return;
  let waits = true;
  const restore = () => {
    if (!waits) return;
    waits = false;
    if (own) Object.defineProperty(scene, "updateMatrixWorld", own);
    else Reflect.deleteProperty(scene, "updateMatrixWorld");
  };
  Object.defineProperty(scene, "updateMatrixWorld", { value: restore, configurable: true });
  return restore;
}
