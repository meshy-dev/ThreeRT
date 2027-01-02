# Drawing the sky after opaque surfaces

An opt-in helper for a Three.js r188 WebGPU guest with an expensive procedural sky.
Use only with normal depth, a cleared depth attachment, no background-dependent
opaque shaders, no depth-only prepass, no projection at the far plane, and a
dedicated scene and renderer. It relies on r188 internals. Keep the default path
for arbitrary guests, especially renderers using custom depth or stencil.

Once after renderer initialization, before drawing the first frame:

```js
import {scheduleFarBackground} from './xr-sky.mjs';

const bg = renderer._background;
const update = bg.update;
bg.update = function (scene, list, ctx) {
  update.call(this, scene, list, ctx);
  if (scene === city) scheduleFarBackground(renderer, list, ctx);
};
```

The built-in sky sphere is projected at the far plane. This enables depth
testing on its dedicated material without writing depth. It moves the sphere
past the leading opaque depth writers, leaving the overlay and transparent
queues in order. Passing false as the last argument keeps the sphere first
with depth testing enabled for timing comparisons. The helper returns the
number of items moved ahead of the sky. Check this for both eyes.

Run `node xr-sky.test.mjs` for ordering and guard tests. Compare both eyes
and GPU timestamp distributions on the target hardware. Scenes with little
occlusion or inexpensive backgrounds may see no benefit.
