// helmet: the DamagedHelmet glTF (assets/DamagedHelmet.LICENSE.md) lit by a RoomEnvironment PMREM;
// orbit it by touch.
import "../shared/start.ts";
import * as THREE from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { FrameProbe } from "../shared/bench.ts";

async function main(): Promise<void> {
  // Start the download and decode while the renderer initialises.
  const model = new GLTFLoader().loadAsync("assets/DamagedHelmet.glb");

  const renderer = new THREE.WebGPURenderer({ antialias: true });
  renderer.setPixelRatio(devicePixelRatio);
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  document.body.appendChild(renderer.domElement);
  await renderer.init();

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1b1e24);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

  const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 100);
  camera.position.set(0, 0.4, 4.2 * Math.max(1, 0.85 / camera.aspect)); // back off in portrait

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.enablePan = false;
  controls.minDistance = 2;
  controls.maxDistance = 14;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 1.5;

  addEventListener("resize", () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });

  let loaded = false;
  model.then((gltf) => {
    scene.add(gltf.scene);
    loaded = true;
  });

  const probe = new FrameProbe(renderer);
  renderer.setAnimationLoop((time: number) => {
    probe.begin(time);
    controls.update();
    renderer.render(scene, camera);
    probe.end(loaded);
  });
}

main();
