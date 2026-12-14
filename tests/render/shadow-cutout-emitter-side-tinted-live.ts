// shadow/cutout-emitter-side-live with a material function on the card that leaves its opacity alone (it writes the
// base colour): the card's alpha is still its texture's, its map is made as without the function
// (renderer/src/cutout.rs `map_key`), and the panel's shadow rays go by it.
import { MaterialFunction, type Mesh, type MeshStandardMaterial } from "@threert/scene";
import def, { test as base } from "./shadow-cutout-emitter-side.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "shadow/cutout-emitter-side-tinted-live", features: [...base.features, "material-function"], temporal: true, live: 120 };

const TINT = new MaterialFunction("card_tint", {
  params: {},
  code: `
    o.base = vec3<f32>(0.0);`,
});

export default function () {
  const r = def();
  const card = r.scene.getObjectByName("card") as Mesh;
  (card.material as MeshStandardMaterial).shader = TINT.with({});
  return r;
}
