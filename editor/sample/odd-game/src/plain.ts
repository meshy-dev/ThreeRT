// The still life, drawn straight to the window.
import { camera, renderer, scene } from "./world.ts";

renderer.setAnimationLoop(() => renderer.render(scene, camera));
