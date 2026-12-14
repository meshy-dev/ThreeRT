// shadow/cutout-emitter-side with the card's alpha written by a material function in place of a texture: a 0.2 m
// emissive panel 2 m above an albedo-0.5 Lambert plane at x = 2.05, and at 1 m a black card whose function keeps it
// where the world x is over 0.75 and cuts it before. The ray from the plane's middle meets the card at x = 1.025, in
// its solid part: no light. The ray from 1.1 m to the left meets it at x = 0.475, in the hole: lit. The middle
// against that reads 0.
import { Color, MaterialFunction, Mesh, MeshStandardMaterial, PlaneGeometry } from "@threert/scene";
import { camera, lambert, plane, result, sceneWithSky, type TestMeta } from "./lib.ts";

/** The two points of the plane the tests read: its middle, and 1.1 m to the left of it. */
export const MIDDLE: [number, number, number, number] = [0.48, 0.48, 0.52, 0.52];
export const LEFT: [number, number, number, number] = [0.1, 0.48, 0.14, 0.52];

/** What the plane sends back 1.1 m to the left, where the panel is seen through the card's hole: albedo / pi x the
 * panel's radiance x its area x the two cosines over the distance squared (the panel is 0.2 m at 3.7 m: a point). */
const [NITS, SIDE, DX, DY] = [20000, 0.2, 2.05 + 1.1, 2];
export const LIT = (0.5 / Math.PI) * NITS * SIDE * SIDE * (DY * DY) / (DX * DX + DY * DY) ** 2;

export const test: TestMeta = {
  id: "shadow/cutout-function-emitter", features: ["emissive", "alpha-test", "shadows", "material-function"], reference: "analytic", temporal: false,
  metric: { kind: "ratio", a: MIDDLE, b: LEFT, expected: 0, tolerance: 0.02 },
  spp: 256,
  note: "the card 12 x 12 m at y = 1, kept by its function's alpha where world x > 0.75; the camera at y = 0.6 under it",
};

const RIGHT_KEPT = new MaterialFunction("right_kept", {
  params: {},
  code: `
    o.opacity = select(0.0, 1.0, i.wp.x > 0.75);`,
});

export default function () {
  const scene = sceneWithSky(0);
  const panel = new Mesh(new PlaneGeometry(SIDE, SIDE), new MeshStandardMaterial({ name: "panel", color: new Color(0, 0, 0), emissive: new Color(1, 1, 1), emissiveIntensity: NITS, roughness: 1 }));
  panel.name = "panel";
  panel.rotation.x = Math.PI / 2;
  panel.position.set(2.05, DY, 0);
  const material = new MeshStandardMaterial({ name: "card", color: 0x000000, alphaTest: 0.5, roughness: 1, side: "double" });
  material.shader = RIGHT_KEPT.with({});
  const card = new Mesh(new PlaneGeometry(12, 12), material);
  card.name = "card";
  card.rotation.x = -Math.PI / 2;
  card.position.set(0, 1, 0);
  return result(scene, camera(scene, [0, 0.6, 3], [0, 0, 0]), [panel, card, plane(20, lambert(0.5))]);
}
