// A surface that absorbs nothing disappears in a uniform environment. This
// catches indirect light that is counted twice or lost, whatever its source.
import * as T from "three/webgpu";
import { lights, vec3 } from "three/tsl";
import { furnace, level, start } from "./furnace.ts";

start(async () => {
  const { draw, check, sources, world, both, lobes, materials, failures, finish } = await furnace();
  for (const [name, make] of Object.entries(materials)) {
    for (const source of Object.keys(sources)) for (const lobe of source === "environment" ? Object.keys(lobes) : ["both"]) {
      if (name === "lambert" && lobe !== "both") continue;
      const scene = world(source);
      scene.add(new T.Mesh(new T.SphereGeometry(0.8, 64, 32), make()));
      check([name, source, lobe].join(" "), await draw(scene, lobes[lobe]!), level, 0.03);
    }
  }

  // Half of the hemisphere above this floor is a black wall. The source of
  // the sky must not matter, on the floor or in its reflection of the wall.
  const blocked: number[] = [];
  for (const source of Object.keys(sources)) {
    const scene = world(source);
    const floor = new T.Mesh(new T.PlaneGeometry(200, 200), new T.MeshStandardMaterial({ color: 0xffffff, roughness: 1 }));
    const wall = new T.Mesh(new T.PlaneGeometry(400, 400), new T.MeshBasicMaterial({ color: 0, side: T.DoubleSide }));
    wall.rotation.y = Math.PI / 2;
    wall.position.x = -0.9;
    scene.add(floor, wall);
    blocked.push(await draw(scene, both, 0.05));
  }
  for (const [i, source] of Object.keys(sources).entries()) check("wall " + source, blocked[i]!, blocked[0]!, 0.02);
  if (!(blocked[0]! < 0.8 * level && blocked[0]! > 0.45 * level)) failures.push("wall occlusion " + blocked[0]);

  // The lights of a single material replace those of the scene. A mirror
  // shows such a panel behind the camera.
  for (const lobe of ["both", "bounces", "sorted bounces"]) for (const lit of [false, true]) {
    const studio = new T.Scene();
    if (lit) sources.ambient!(studio);
    const card = new T.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 1, side: T.DoubleSide });
    card.lightsNode = lights([new T.AmbientLight(0xffffff, level * Math.PI)]);
    const panel = new T.Mesh(new T.PlaneGeometry(400, 400), card);
    panel.position.z = 10;
    studio.add(panel, new T.Mesh(new T.SphereGeometry(0.8, 64, 32), materials.mirror!()));
    check(["own ambient", lit ? "in a lit scene" : "alone", lobe].join(" "), await draw(studio, lobes[lobe]!), level, 0.03);
  }

  // Rays can't evaluate an environment graph. Three alone lights its receivers.
  const graph = world("ambient");
  graph.environmentNode = vec3(0);
  graph.add(new T.Mesh(new T.SphereGeometry(0.8, 64, 32), materials.matte!()));
  check("environment graph", await draw(graph, both), level, 0.03);

  finish("furnace");
});
