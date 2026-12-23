// The bounce at a fraction of the rays shades no materials. It must still
// receive every light without a place, and take only the light of the surface
// it meets from the last picture.
import * as T from "three/webgpu";
import { level, start, furnace } from "./furnace.ts";

start(async () => {
  const { camera, draw, read, check, world, materials, failures, finish } = await furnace();
  const sparse = { shadows: true, interleavedAO: true, interleavedGI: true, aoSamples: 1, diffuseSamples: 0, reflectionSamples: 0, historyLength: 32 };

  // A lone white sphere sends back all that the sky and the ambient lights bring.
  for (const source of ["environment", "mixed"]) for (const name of ["lambert", "matte"]) {
    // Three gives a Lambert surface no environment without a lamp.
    if (name === "lambert" && source === "environment") continue;
    const scene = world(source);
    scene.add(new T.Mesh(new T.SphereGeometry(0.8, 64, 32), materials[name]!()));
    check(["sparse", name, source].join(" "), await draw(scene, sparse), level, 0.04);
  }

  // A bright box jumps from one side to the other in front of a black wall.
  // In the next picture the floor is bright beneath it, and half of its history fades elsewhere.
  const scene = world("environment");
  scene.environmentIntensity = 0.01;
  const wall = new T.Mesh(new T.PlaneGeometry(12, 8), new T.MeshBasicMaterial({ color: 0 }));
  wall.position.z = -2;
  const floor = new T.Mesh(new T.PlaneGeometry(12, 8), materials.matte!());
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.8;
  const box = new T.Mesh(new T.BoxGeometry(1.2, 1.4, 0.3), new T.MeshBasicMaterial({ color: 0xffffff }));
  scene.add(wall, floor, box);
  camera.position.set(0, 0.6, 5);
  camera.lookAt(0, -0.3, 0);
  await draw(scene, { ...sparse, historyLength: 2 }, 0.1, frame => box.position.set(frame < 11 ? -0.8 : 0.8, -0.1, -1.6));
  const before = await read(0.06, 0.3, 0.72), now = await read(0.06, 0.7, 0.72);
  console.log("furnace uncovered " + before.toFixed(4) + " beneath " + now.toFixed(4));
  if (!(now > 1.5 * before)) failures.push("light of a surface that is not there: " + before.toFixed(4) + " / " + now.toFixed(4));
  finish("sparse light");
});
