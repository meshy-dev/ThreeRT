// area: animation
// source: LLM-typical: two actions on one object and a cross-fade between them (idle bob, then a spin)
import * as THREE from "@threert/scene";

export default function () {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
  camera.position.set(0, 2, 6);
  camera.lookAt(0, 1, 0);
  scene.add(new THREE.AmbientLight(0xffffff, 0.6));
  const key = new THREE.DirectionalLight(0xffffff, 2.5);
  key.position.set(2, 4, 3);
  scene.add(key);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshStandardMaterial({ color: 0x55aa55 }));
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);

  const robot = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.8, 1.2, 0.5), new THREE.MeshStandardMaterial({ color: 0xcc3333 }));
  body.position.y = 1;
  robot.add(body);
  scene.add(robot);

  const up = new THREE.Vector3(0, 1, 0);
  const q = (angle) => new THREE.Quaternion().setFromAxisAngle(up, angle).toArray();
  const idleClip = new THREE.AnimationClip("idle", 1, [new THREE.VectorKeyframeTrack(".position", [0, 0.5, 1], [0, 0, 0, 0, 0.2, 0, 0, 0, 0])]);
  const spinClip = new THREE.AnimationClip("spin", 1, [
    new THREE.QuaternionKeyframeTrack(".quaternion", [0, 0.5, 1], [...q(0), ...q(Math.PI), ...q(2 * Math.PI)]),
    new THREE.VectorKeyframeTrack(".position", [0, 1], [0, 1, 0, 0, 1, 0]),
  ]);

  const mixer = new THREE.AnimationMixer(robot);
  const idle = mixer.clipAction(idleClip);
  const spin = mixer.clipAction(spinClip);
  idle.play();

  let last = 0, faded = false;
  return {
    scene, camera, expect: { colorful: true },
    frame(t) {
      mixer.update(t - last);
      last = t;
      if (t >= 0.5 && !faded) {
        faded = true;
        spin.reset().play();
        idle.crossFadeTo(spin, 1, false);
      }
    },
    // Half a second into a one-second cross-fade: each action at half weight, the position half way between theirs.
    check: () =>
      Math.abs(idle.getEffectiveWeight() - 0.5) < 1e-6 && Math.abs(spin.getEffectiveWeight() - 0.5) < 1e-6 &&
      Math.abs(robot.position.y - 0.5) < 1e-6 && Math.abs(Math.abs(robot.quaternion.y) - Math.sin(Math.PI / 4)) < 1e-6,
  };
}
