// upscale/marching-bars-live with the bars moved by the clock the function reads, not by an edit. A function that
// reads the clock is animated where it emits, which shortens the history there; the pixels a bar has just left emit
// nothing. The kernel shades the camera's hit at the frame before's time too (geometry_surface.wgsl `shown_change`),
// and the history is held to this frame's samples where the two differ.
import { Color, MaterialFunction, Mesh, MeshStandardMaterial, PlaneGeometry } from "@threert/scene";
import { defineGame } from "@threert/gameplay";
import { camera, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "upscale/marching-bars-clock-live", features: ["dynamic-emission", "material-function", "upscaler"], reference: "analytic", temporal: true,
  metric: { kind: "ratio", a: [0.24, 0.3, 0.41, 0.7], b: [0.5, 0.3, 0.64, 0.7], expected: 0, tolerance: 0.00005 },
  live: 90,
  note: "bars of light the clock moves 3 pixels a frame over a still wall: the wall a bar has left, over the bar",
};

const WIDTH = (16 / 9) * 2 * 8 * Math.tan((15 * Math.PI) / 180);
const BARS = new MaterialFunction("clock_bars", {
  params: { Width: WIDTH },
  code: `
    let c = fract((i.wp.x / $Width + 0.5) * 2.0 - i.time * 2.25);
    o.base = vec3<f32>(0.0);
    o.emissive = vec3<f32>(40.0 * smoothstep(0.5, 0.56, c) * (1.0 - smoothstep(0.94, 1.0, c)));`,
});

export default defineGame<Record<string, never>>({
  state: {},
  setup: () => {
    const scene = sceneWithSky(0);
    const wall = new MeshStandardMaterial({ name: "wall", color: new Color(0, 0, 0), emissive: new Color(1, 1, 1), emissiveIntensity: 1, roughness: 1 });
    wall.shader = BARS.with({});
    const back = new Mesh(new PlaneGeometry(40, 40), wall);
    back.name = "back";
    back.position.z = -5;
    return result(scene, camera(scene, [0, 0, 3], [0, 0, -5]), [back]);
  },
  frame() {},
  handlers: {},
});
