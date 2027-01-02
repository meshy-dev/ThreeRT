import { Frustum, Matrix4, Vector3, WebGPUCoordinateSystem } from 'three/webgpu';

// Conservative broad phase for two finite WebGPU eye projections. Reuse
// the result only until the next call. Update both world matrices first.
export function createStereoFrustum() {
  const clip = new Matrix4();
  const views = [new Frustum(), new Frustum()];
  const corners = Array.from({ length: 16 }, () => new Vector3());
  const hull = new Frustum();

  return function update(left, right) {
    for (let i = 0; i < 2; ++i) {
      const eye = i === 0 ? left : right;
      clip.multiplyMatrices(eye.projectionMatrix, eye.matrixWorldInverse);
      views[i].setFromProjectionMatrix(clip, WebGPUCoordinateSystem);
      clip.multiplyMatrices(eye.matrixWorld, eye.projectionMatrixInverse);
      for (let j = 0; j < 8; ++j) {
        corners[i * 8 + j].set(j & 1 ? 1 : -1, j & 2 ? 1 : -1, j & 4 ? 1 : 0).applyMatrix4(clip);
      }
    }

    // Each plane must contain all 16 corners and therefore both convex
    // frusta. Prefer the normal requiring the smaller outward translation.
    for (let k = 0; k < 6; ++k) {
      const dst = hull.planes[k];
      let best = Infinity;
      for (const view of views) {
        const plane = view.planes[k];
        let shift = 0;
        for (const point of corners) shift = Math.max(shift, -plane.distanceToPoint(point));
        if (shift < best) {
          best = shift;
          dst.copy(plane);
          dst.constant += shift + 0.01; // metre units, margin for float32 GPU planes
        }
      }
      // Invalid or infinite projection. Fail open for this plane.
      if (!Number.isFinite(best)) dst.setComponents(0, 0, 0, 1);
    }
    return hull;
  };
}
