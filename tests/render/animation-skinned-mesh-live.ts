// A skinned mesh and a morphing mesh of scene code's own making, live (three.js's `SkinnedMesh`, `Skeleton`, `Bone`;
// `morphAttributes` and `morphTargetInfluences`): the model's strip and its blob built in the script. From 0.08 s the
// frame script turns the bone that holds the strip's upper half 45 degrees, and the binding deforms the mesh and
// sends it again: the strip of animation-blend-layers.ts (the same regions, a surface of the same colour).
import { Bone, BufferGeometry, Color, DoubleSide, Float32BufferAttribute, MeshStandardMaterial, Skeleton, SkinnedMesh, Uint16BufferAttribute } from "@threert/scene";
import { defineGame } from "@threert/gameplay";
import { animationView, BENT, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "animation/skinned-mesh-live", features: ["skinning", "animation", "dynamic-geometry"], reference: "converged", temporal: true,
  metric: { kind: "ratio", a: BENT.restTop, b: BENT.turned, expected: 2.6, tolerance: 0.4 },
  live: 30,
  note: "animation-blend-layers.ts's strip, built and skinned by scene code",
};

function strip(): SkinnedMesh {
  const SEG = 8;
  const p: number[] = [], n: number[] = [], j: number[] = [], w: number[] = [], index: number[] = [];
  for (let k = 0; k <= SEG; k++) {
    const y = k / SEG, tip = Math.min(1, Math.max(0, (y - 0.25) / 0.5));
    for (const x of [-0.15, 0.15]) {
      p.push(x, y, 0);
      n.push(0, 0, 1);
      j.push(0, 1, 0, 0);
      w.push(1 - tip, tip, 0, 0);
    }
    if (k < SEG) index.push(k * 2, k * 2 + 1, k * 2 + 2, k * 2 + 1, k * 2 + 3, k * 2 + 2);
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(p, 3));
  g.setAttribute("normal", new Float32BufferAttribute(n, 3));
  g.setAttribute("skinIndex", new Uint16BufferAttribute(j, 4));
  g.setAttribute("skinWeight", new Float32BufferAttribute(w, 4));
  g.setIndex(index);
  const mesh = new SkinnedMesh(g, new MeshStandardMaterial({ name: "strip", color: new Color().setRGB(0.8, 0.25, 0.2), roughness: 0.6, metalness: 0, side: DoubleSide }));
  const root = new Bone(), tip = new Bone();
  root.name = "root";
  tip.name = "tip";
  tip.position.y = 0.5;
  root.add(tip);
  mesh.add(root);
  mesh.bind(new Skeleton([root, tip]));
  return mesh;
}

export default defineGame<Record<string, never>>({
  state: {},
  setup: () => {
    const scene = sceneWithSky(1);
    const mesh = strip();
    mesh.id = "strip";
    return result(scene, animationView(scene), [mesh]);
  },
  frame(f) {
    if (f.time < 0.08) return;
    (f.object("strip") as SkinnedMesh).skeleton.getBoneByName("tip")!.rotation.z = Math.PI / 4;
  },
  handlers: {},
});
