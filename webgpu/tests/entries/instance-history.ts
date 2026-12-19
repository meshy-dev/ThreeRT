// A subclass with a custom pose getter takes the general path. Comparing
// that run with stock InstancedMesh exercises reuse without a renderer flag.
import * as THREE from "three/webgpu";

class ReadThrough extends THREE.InstancedMesh {
  override getMatrixAt(index: number, matrix: THREE.Matrix4) {
    return super.getMatrixAt(index, matrix);
  }
}
const Mesh = (globalThis as typeof globalThis & { readThrough: boolean }).readThrough
  ? ReadThrough : THREE.InstancedMesh;
const renderer = new THREE.WebGPURenderer();
await renderer.init();
renderer.setSize(innerWidth, innerHeight);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, 0.1, 30);
camera.position.set(1.5, 3, 5);
camera.lookAt(0, 0.4, 0);
const sun = new THREE.DirectionalLight(0xffefdd, 3);
sun.position.set(-2, 4, 1);
sun.castShadow = true;
const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 12),
  new THREE.MeshStandardMaterial({ color: 0x7799aa, roughness: 0.05, metalness: 0.7 }));
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
const parent = new THREE.Group();
const geometry = new THREE.BoxGeometry(0.64, 0.9, 0.64);
const material = new THREE.MeshStandardMaterial({ color: 0xffdddd });
// Cross the run threshold and shrink below it during the sequence.
const copies = 36;
const cubes = new Mesh(geometry, material, copies);
const other = new Mesh(geometry, material.clone(), 1);
cubes.castShadow = other.castShadow = true;
cubes.frustumCulled = other.frustumCulled = false;
const pose = new THREE.Matrix4();
for (let i = 0; i < 4; i++) {
  cubes.setMatrixAt(i, pose.makeTranslation(i - 1.5, 0.45, 0));
  cubes.setColorAt(i, new THREE.Color().setHSL(i / 4, 0.8, 0.5));
}
for (let i = 4; i < copies; i++) {
  const x = ((i - 4) % 8 - 3.5) * 0.55;
  const z = 1.25 + Math.floor((i - 4) / 8) * 0.5;
  cubes.setMatrixAt(i, pose.makeScale(0.4, 0.4, 0.4).setPosition(x, 0.18, z));
  cubes.setColorAt(i, new THREE.Color().setHSL(i / copies, 0.6, 0.5));
}
other.position.set(0, 0.45, -1.25);
parent.add(cubes);
scene.add(sun, new THREE.HemisphereLight(0xaabbee, 0x493326), floor, parent, other);
let frame = 0;
renderer.setAnimationLoop(() => {
  switch (frame++) {
    case 2:
      cubes.setMatrixAt(2, pose.makeTranslation(0.3, 1.2, 0.5));
      cubes.instanceMatrix.addUpdateRange(32, 16);
      cubes.instanceMatrix.needsUpdate = true;
      break;
    case 4: parent.rotation.y = 0.35; break;
    case 5: cubes.setColorAt(0, new THREE.Color(0x1122ff)); cubes.instanceColor!.needsUpdate = true; break;
    case 6: material.emissive.set(0x661100); break;
    case 7: material.roughness = 0.3; material.metalness = 0.6; break;
    case 8: scene.remove(parent); scene.add(parent); break;
    case 9: cubes.count = 2; break;
    case 10: other.visible = false; break;
    case 11: cubes.count = copies; break;
    case 12: other.visible = true; break;
    case 13: cubes.castShadow = false; break;
    case 14: cubes.setMatrixAt(1, pose.makeScale(0, 0, 0)); cubes.instanceMatrix.needsUpdate = true; break;
    case 16: cubes.setMatrixAt(1, pose.makeTranslation(-1, 1.4, 0.5)); cubes.instanceMatrix.needsUpdate = true; break;
    case 17: geometry.translate(0, 0.2, 0); break;
    case 18: material.needsUpdate = true; break;
    case 19: parent.visible = false; break;
    case 20: parent.visible = true; cubes.castShadow = true; break;
    case 21: camera.position.x += 0.05; break;
  }
  renderer.render(scene, camera);
});
