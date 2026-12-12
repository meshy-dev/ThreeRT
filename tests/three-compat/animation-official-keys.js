// area: animation
// source: three.js examples misc_animation_keys (the keyframe tracks, the clip, the mixer), lit and on a floor
import * as THREE from "@threert/scene";

export default function () {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 1000);
  camera.position.set(25, 25, 50);
  camera.lookAt(15, 0, 0);
  scene.add(new THREE.AmbientLight(0xffffff, 1));
  const light = new THREE.DirectionalLight(0xffffff, 3);
  light.position.set(10, 30, 20);
  scene.add(light);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshStandardMaterial({ color: 0x4466aa }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -6;
  scene.add(floor);

  const geometry = new THREE.BoxGeometry(5, 5, 5);
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, transparent: true });
  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);

  // create a keyframe track (i.e. a timed sequence of keyframes) for each animated property
  // Note: the keyframe track type should correspond to the type of the property being animated

  // POSITION
  const positionKF = new THREE.VectorKeyframeTrack(".position", [0, 1, 2], [0, 0, 0, 30, 0, 0, 0, 0, 0]);

  // SCALE
  const scaleKF = new THREE.VectorKeyframeTrack(".scale", [0, 1, 2], [1, 1, 1, 2, 2, 2, 1, 1, 1]);

  // ROTATION
  // Rotation should be performed using quaternions, using a THREE.QuaternionKeyframeTrack
  // Interpolating Euler angles (.rotation property) can be problematic and is currently not supported

  // set up rotation about x axis
  const xAxis = new THREE.Vector3(1, 0, 0);

  const qInitial = new THREE.Quaternion().setFromAxisAngle(xAxis, 0);
  const qFinal = new THREE.Quaternion().setFromAxisAngle(xAxis, Math.PI);
  const quaternionKF = new THREE.QuaternionKeyframeTrack(".quaternion", [0, 1, 2], [qInitial.x, qInitial.y, qInitial.z, qInitial.w, qFinal.x, qFinal.y, qFinal.z, qFinal.w, qInitial.x, qInitial.y, qInitial.z, qInitial.w]);

  // COLOR
  const colorKF = new THREE.ColorKeyframeTrack(".material.color", [0, 1, 2], [1, 0, 0, 0, 1, 0, 0, 0, 1], THREE.InterpolateDiscrete);

  // OPACITY
  const opacityKF = new THREE.NumberKeyframeTrack(".material.opacity", [0, 1, 2], [1, 0.5, 1]);

  // create an animation sequence with the tracks
  // If a negative time value is passed, the duration will be calculated from the times of the passed tracks array
  const clip = new THREE.AnimationClip("Action", 3, [scaleKF, positionKF, quaternionKF, colorKF, opacityKF]);

  // setup the THREE.AnimationMixer
  const mixer = new THREE.AnimationMixer(mesh);

  // create a ClipAction and set it to play
  const clipAction = mixer.clipAction(clip);
  clipAction.play();

  let last = 0;
  return {
    scene, camera, expect: { colorful: true },
    frame(t) {
      mixer.update(t - last);
      last = t;
    },
    check: () =>
      Math.abs(mesh.position.x - 30) < 1e-6 && Math.abs(mesh.scale.y - 2) < 1e-6 && Math.abs(mesh.quaternion.x - 1) < 1e-6 &&
      material.color.g === 1 && material.color.r === 0 && Math.abs(material.opacity - 0.5) < 1e-6 && clipAction.isRunning() && clip.duration === 3,
  };
}
