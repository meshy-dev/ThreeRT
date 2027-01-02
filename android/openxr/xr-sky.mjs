// Three.js r188 WebGPU inserts its far-plane sphere after opaque sorting.
// Call just after Background.update, before encoding the opaque pass.
// Requires a conventional cleared depth buffer and an opaque scene that
// does not write geometry at the far plane or sample the background.
export function scheduleFarBackground(renderer, list, ctx, late = true) {
  if (!ctx.depth || !ctx.clearDepth || ctx.clearDepthValue !== 1 ||
      renderer.reversedDepthBuffer || ctx.stencil) return 0;
  const items = list.opaque, sky = items[0];
  if (sky?.object?.name !== 'Background.mesh' ||
      sky.material?.name !== 'Background.material' || sky.material.depthWrite ||
      sky.material.depthFunc !== 3 /* LessEqualDepth */) return 0;
  let i = 1;
  for (; i < items.length; i++) {
    const m = items[i].material;
    if (!m.depthWrite || !m.depthTest || !m.colorWrite || m.transparent ||
        m.stencilWrite || m.blending > 1 || m.alphaToCoverage) break;
  }
  if (i === 1) return 0;
  if (!sky.material.depthTest) {
    sky.material.depthTest = true;
    sky.material.needsUpdate = true;
  }
  if (!late) return 0;
  items.copyWithin(0, 1, i);
  items[i - 1] = sky;
  return i - 1;
}
