// A page that notes what reaches it.
import { next, state, turn } from "./state.ts";

// What `start()` of @threert/three/start asks before a game runs.
const told = "__threertGame" in globalThis;
const log: string[] = [];
document.body.style.cssText = "margin:0;background:#000;touch-action:none";
const scene = document.createElement("div");
scene.style.cssText = "position:fixed;inset:0";
document.body.append(scene);
for (const type of ["pointerdown", "pointerup", "mousedown", "click", "touchstart", "touchend"]) scene.addEventListener(type, () => { log.push(type); });
let moved = 0;
scene.addEventListener("pointermove", e => { if (e.buttons) moved += e.movementX; });
Object.assign(globalThis, { test: { told, state, next, get turn() { return turn; }, take: () => { const seen = { log: log.splice(0), moved }; moved = 0; return seen; } } });
