// A floor that rays meet as two others, which lie a little above the one in the picture. STAND_IN is how far.
import * as T from "three/webgpu";

const off = (globalThis as { STAND_IN?: number }).STAND_IN ?? 0;
const renderer = new T.WebGPURenderer();
await renderer.init();
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
const scene = new T.Scene();
scene.background = new T.Color(0x88aacc);
const camera = new T.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 40);
camera.position.set(0, 1.6, 6);
camera.lookAt(0, 0.4, 0);
const sun = new T.DirectionalLight(0xffeedd, 3);
sun.position.set(2, 3, 1);
sun.castShadow = true;
sun.shadow.camera.layers.enable(31);
scene.add(sun);

const plane = new T.PlaneGeometry(12, 8).rotateX(-Math.PI / 2), metal = new T.MeshStandardMaterial({ metalness: 0.8, roughness: 0.15 });
const floor = new T.Mesh(plane, metal);
floor.userData.threeRTTraced = false;
scene.add(floor);
for (const share of off ? [0.5, 1] : [0]) {
  const other = new T.Mesh(plane, metal);
  other.position.y = share * off;
  other.layers.set(31);
  other.userData.threeRTTraced = "only";
  scene.add(other);
  other.castShadow = true;
}
floor.receiveShadow = floor.castShadow = true;
for (const [x, color] of [[-1.5, 0xce3311], [0.8, 0x33aa55]] as const) {
  const box = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial({ color }));
  box.position.set(x, 0.7, 0);
  box.castShadow = box.receiveShadow = true;
  scene.add(box);
}
renderer.setAnimationLoop(() => {
  renderer.render(scene, camera);
  const { active } = (renderer as unknown as { hybridStats?: { active: boolean } }).hybridStats ?? {};
  console.log("entry", JSON.stringify({ active }));
});
