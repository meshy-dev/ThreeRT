// Shading that an edit moves over a still surface (geometry_surface.wgsl `shown_change`, live.wgsl `upscale`): an
// emitting wall fills the view, its function lights bars a quarter of the view wide, and a parameter set every
// frame moves them three pixels to the right. Behind a bar's trailing edge the wall is dark. (Nothing moves, so no
// motion vector says what the camera sees has changed: the kernel shades the camera's hit as the frame before had
// its material too, and says where the two differ. Without it the upscaler held its full history there, unclamped
// as on any still surface, and the pixel a bar's edge had lain in kept part of the bar: a line a frame, fading over
// its history's length.)
import { Color, MaterialFunction, Mesh, MeshStandardMaterial, PlaneGeometry } from "@threert/scene";
import { defineGame } from "@threert/gameplay";
import { camera, result, sceneWithSky, type TestMeta } from "./lib.ts";

// (After 90 frames, 1.5 s, the bars' phase is 0.375: one lies over u 0.4375 .. 0.6875, its trailing edge at 0.4375,
// what it has left to the left of that, dark from u 0.1875. The regions keep more than a frame's step from the edges.)
export const test: TestMeta = {
  id: "upscale/marching-bars-live", features: ["dynamic-emission", "material-function", "upscaler"], reference: "analytic", temporal: true,
  metric: { kind: "ratio", a: [0.24, 0.3, 0.41, 0.7], b: [0.5, 0.3, 0.64, 0.7], expected: 0, tolerance: 0.00005 },
  live: 90,
  note: "bars of light a parameter moves 3 pixels a frame over a still wall: the wall a bar has left, over the bar",
};

// The view at the wall: 30 degrees, 16 : 9, 8 m away.
const WIDTH = (16 / 9) * 2 * 8 * Math.tan((15 * Math.PI) / 180);
const BARS = new MaterialFunction("marching_bars", {
  params: { At: 0, Width: WIDTH },
  code: `
    o.base = vec3<f32>(0.0);
    let c = fract((i.wp.x / $Width + 0.5) * 2.0 - $At);
    o.emissive = vec3<f32>(40.0 * smoothstep(0.5, 0.56, c) * (1.0 - smoothstep(0.94, 1.0, c)));`,
});
// Periods a second: 0.0375 a frame at the 60 frames a second a test's frame script runs at.
const SPEED = 2.25;

let wall: MeshStandardMaterial;
export default defineGame<Record<string, never>>({
  state: {},
  setup: () => {
    const scene = sceneWithSky(0);
    wall = new MeshStandardMaterial({ name: "wall", color: new Color(0, 0, 0), emissive: new Color(1, 1, 1), emissiveIntensity: 1, roughness: 1 });
    wall.shader = BARS.with({ At: 0 });
    const back = new Mesh(new PlaneGeometry(40, 40), wall);
    back.name = "back";
    back.position.z = -5;
    return result(scene, camera(scene, [0, 0, 3], [0, 0, -5]), [back]);
  },
  frame(f) {
    wall.shader = BARS.with({ At: f.time * SPEED });
  },
  handlers: {},
});
