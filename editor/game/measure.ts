// How large the game's shapes are. three.js keeps a shape's bounds on the shape and trusts them from then on, so one that
// the game has not filled in yet must not get any from here.
import * as THREE from "three/webgpu";

interface Size { points: unknown; version: number; count: number; box: THREE.Box3; ball?: THREE.Sphere }
const known = new WeakMap<THREE.BufferGeometry, Size>();

function measure(g: THREE.BufferGeometry): Size {
  const points = g.getAttribute("position") as THREE.BufferAttribute | undefined, version = versionOf(g), count = points?.count ?? 0, was = known.get(g);
  if (was && was.points === points && was.version === version && was.count === count) return was;
  const out: Size = { points, version, count, box: new THREE.Box3() };
  if (points) out.box.setFromBufferAttribute(points);
  known.set(g, out);
  return out;
}

/** Every write to a vertex buffer raises its version. */
export const versionOf = (g: THREE.BufferGeometry): number => { const p = g.getAttribute("position") as any; return (p?.data ?? p)?.version ?? 0; };

/** The box around a shape's points, in its own space. Not to be written to. */
export const extentOf = (g: THREE.BufferGeometry): THREE.Box3 => measure(g).box;

/** The ball around a shape's points, about the middle of their box. Not to be written to. */
export function sphereOf(g: THREE.BufferGeometry): THREE.Sphere {
  const of = measure(g);
  if (!of.ball) {
    const ball = of.ball = new THREE.Sphere(), p = g.getAttribute("position"), v = new THREE.Vector3();
    if (p?.count) {
      of.box.getCenter(ball.center);
      let far = 0;
      for (let i = 0; i < p.count; i++) far = Math.max(far, ball.center.distanceToSquared(v.fromBufferAttribute(p, i)));
      ball.radius = Math.sqrt(far);
    }
  }
  return of.ball!;
}
