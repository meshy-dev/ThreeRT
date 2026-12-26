// The battle on VideoCore IV: `bun console/vc4/tools/build.ts examples/cards/console.ts --hud=examples/cards/hud.tsx`.
import { registerConsoleRenderer } from "../../console/js/capabilities.ts";
import { ConsoleRenderer } from "../../console/js/renderer.ts";
import { camera, scene, turn, update } from "./scene";

registerConsoleRenderer();
const renderer = new ConsoleRenderer();
renderer.setClearColor(0x141626);

// The fingers that the HUD left: x and y of each, in 0..1 of the picture.
let last: number[] = [];
globalThis.__v3d3d!.frame = (seconds, touches) => {
  const now = Array.from(touches);
  if (now.length === 2 && last.length === 2) turn(now[0]! - last[0]!, now[1]! - last[1]!);
  last = now;
  update(seconds);
  renderer.render(scene, camera);
};
