// Copies above a mirror, whose places and motion the host may let the GPU work out. They move and rest, all or some of
// them, come and go, and get other colors, materials and shapes.
import * as T from "three/webgpu";

const renderer = new T.WebGPURenderer();
await renderer.init();
renderer.setSize(innerWidth, innerHeight);
const scene = new T.Scene();
const camera = new T.PerspectiveCamera(50, innerWidth / innerHeight, .1, 40);
camera.position.set(0, 3, 9);
camera.lookAt(0, .5, 0);
const sun = new T.DirectionalLight(0xffeedd, 3);
sun.position.set(2, 3, 1);
sun.castShadow = true;
scene.add(sun, new T.HemisphereLight(0xddeeff, 0x664433, .5));

const floor = new T.Mesh(new T.PlaneGeometry(16, 12), new T.MeshStandardMaterial({ metalness: .8, roughness: .1 }));
floor.rotation.x = -Math.PI / 2;
const first = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial({ color: 0xce3311 }));
first.position.set(-5, .6, 1);
const COUNT = 100, ABSENT = 41;
const reeds = new T.InstancedMesh(new T.BoxGeometry(.12, 1.2, .3).translate(0, .6, 0), new T.MeshStandardMaterial({ color: 0x55aa44 }), COUNT);
const ground = new T.Group();
ground.add(reeds);
for (const mesh of [floor, first, reeds]) {
  mesh.castShadow = mesh !== floor;
  mesh.receiveShadow = true;
}
scene.add(floor, first, ground);
/** Light for the others. */
const lamps = new T.InstancedMesh(new T.BoxGeometry(.3, .3, .3), new T.MeshStandardMaterial({ color: 0, emissive: 0xffcc88, emissiveIntensity: 12 }), 3);
/** The sides have a material of their own. */
const tins = new T.InstancedMesh(new T.CylinderGeometry(.25, .25, .6, 12), [0x3366cc, 0xdddddd, 0xdddddd].map(color => new T.MeshStandardMaterial({ color })), 5);
/** Two shapes in one batch. */
const toys = new T.BatchedMesh(6, 1000, 3000, new T.MeshStandardMaterial({ color: 0xcc9966 }));
const shapes = [new T.BoxGeometry(.5, .5, .5), new T.SphereGeometry(.3, 16, 12)].map(shape => toys.addGeometry(shape));
for (let i = 0; i < 6; i++) toys.addInstance(shapes[i % 2]);
for (const mesh of [lamps, tins, toys]) {
  mesh.castShadow = mesh.receiveShadow = mesh !== lamps;
  scene.add(mesh);
}

const pose = new T.Matrix4(), turn = new T.Quaternion(), axis = new T.Vector3(0, 0, 1), one = new T.Vector3(1, 1, 1), at = new T.Vector3();
function sway(time: number, all = true, absent = ABSENT) {
  for (let i = 0; i < COUNT; i++) {
    if (!all && i % 2) continue;
    at.set((i % 20) * .42 - 4, .05, Math.floor(i / 20) * .8 - 2);
    turn.setFromAxisAngle(axis, .25 * Math.sin(time * .4 + i * .7));
    reeds.setMatrixAt(i, i === absent ? pose.makeScale(0, 0, 0) : pose.compose(at, turn, one));
  }
  reeds.instanceMatrix.needsUpdate = true;
}

/** A few of each, one by one and together. */
function play(f: number) {
  for (let i = 0; i < 3; i++) lamps.setMatrixAt(i, pose.makeTranslation(3 * i - 3, 1.8 + (f < 20 || i === 1 ? .04 * f : .8), -1));
  for (let i = 0; i < 5; i++) if (i === f % 7 || f > 30 || !f) tins.setMatrixAt(i, pose.makeTranslation(i - 2, .35 + .02 * (f % 5), 3));
  for (let i = 0; i < 6; i++) if (i !== 4 || !f) toys.setMatrixAt(i, pose.makeRotationY(.1 * f).setPosition(4.4, .5, 2.5 - i));
  lamps.instanceMatrix.needsUpdate = tins.instanceMatrix.needsUpdate = true;
  if (f === 15) toys.setGeometryIdAt(2, shapes[1]);
  toys.setVisibleAt(3, f < 18 || f > 21);
  if (f === 27) toys.setColorAt(1, new T.Color(0, 1, 1));
}

let frame = 0;
renderer.setAnimationLoop(() => {
  const f = frame++;
  if (f < 8) sway(f);
  // Half of them, then none for a while, and all again.
  else if (f < 11) sway(f, false);
  else if (f >= 14 && f < 34) sway(f, true, f < 26 ? ABSENT : -1);
  // What comes before them in every table goes, and is there again.
  first.visible = f !== 5 && f !== 6;
  // Their parent takes them along.
  if (f >= 17 && f < 20) ground.rotation.y += .03;
  if (f === 22) reeds.setColorAt(3, new T.Color(1, 0, 0));
  if (f === 24) reeds.material.color.set(0xaa8833);
  reeds.count = f === 28 || f === 29 ? 80 : COUNT;
  reeds.visible = f !== 31;
  if (f < 36) play(f);
  renderer.render(scene, camera);
});
