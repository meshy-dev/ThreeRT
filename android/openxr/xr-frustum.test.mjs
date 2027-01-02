import assert from 'node:assert/strict';
import { PerspectiveCamera, Vector3, WebGPUCoordinateSystem } from 'three/webgpu';
import { createStereoFrustum } from './xr-frustum.mjs';

const update = createStereoFrustum();
const eyes = [new PerspectiveCamera(), new PerspectiveCamera()];
const point = new Vector3();
for (let i = 0; i < 120; ++i) {
  for (const [j, camera] of eyes.entries()) {
    const sign = j ? 1 : -1;
    camera.position.set(24 + sign * 0.035, 1.6, 3357);
    camera.rotation.set(Math.sin(i) * 0.8, i * 0.07 + sign * 0.12, 0.15);
    camera.updateMatrixWorld();
    const shift = 0.02 * sign;
    camera.projectionMatrix.makePerspective(-0.17 + shift, 0.17 + shift, 0.16, -0.14, 0.16, 3000, WebGPUCoordinateSystem);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  }
  const hull = update(...eyes);
  for (const camera of eyes) {
    for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [0, 0.5, 1]) {
      point.set(x, y, z).unproject(camera);
      assert.ok(hull.containsPoint(point));
    }
    camera.getWorldDirection(point).multiplyScalar(-20).add(camera.position);
    assert.ok(!hull.containsPoint(point));
  }
}
console.log('Stereo frustum tests passed');
