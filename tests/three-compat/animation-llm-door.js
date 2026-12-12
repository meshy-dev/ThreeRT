// area: animation
// source: LLM-typical: a door that swings open once and stays (a number track on one angle, LoopOnce, the finished event)
import * as THREE from "@threert/scene";

export default function () {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
  camera.position.set(1.5, 1.6, 5);
  camera.lookAt(0.5, 1, 0);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.5));
  const sun = new THREE.DirectionalLight(0xffffff, 2);
  sun.position.set(3, 5, 4);
  scene.add(sun);
  const wall = new THREE.Mesh(new THREE.BoxGeometry(6, 2.4, 0.1), new THREE.MeshStandardMaterial({ color: 0xd8d2c4 }));
  wall.position.set(0, 1.2, -0.2);
  scene.add(wall);

  // The hinge is a group at the door's edge; the door hangs off it.
  const hinge = new THREE.Group();
  hinge.name = "hinge";
  hinge.position.set(0, 0, 0);
  const door = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 0.06), new THREE.MeshStandardMaterial({ color: 0x8b4513 }));
  door.position.set(0.5, 1, 0);
  hinge.add(door);
  scene.add(hinge);

  const open = new THREE.AnimationClip("open", -1, [new THREE.NumberKeyframeTrack("hinge.rotation[y]", [0, 0.8], [0, -Math.PI / 2])]);
  const mixer = new THREE.AnimationMixer(scene);
  const action = mixer.clipAction(open);
  action.setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();

  let opened = false;
  mixer.addEventListener("finished", (e) => {
    if (e.action === action) opened = true;
  });

  let last = 0;
  return {
    scene, camera, expect: { colorful: true },
    frame(t) {
      mixer.update(t - last);
      last = t;
    },
    check: () => opened && Math.abs(hinge.rotation.y + Math.PI / 2) < 1e-6 && Math.abs(open.duration - 0.8) < 1e-6 && action.paused && !action.isRunning(),
  };
}
