// A view that adapts its size crosses the size of the display. One resolve
// serves the smaller view and another the full one, and the picture must go on
// from one to the other: a grille finer than a pixel shows every restart.
import * as T from "three/webgpu";
import { mrt, output, pass, velocity } from "three/tsl";
import { createMotionResolve } from "@threert/three/hybrid";
import { displayResolve } from "../../packages/three/src/hybrid-resolve.ts";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const width = 256, height = 144;

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  await renderer.init();
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  const half = { type: T.HalfFloatType } as const;
  const display = new T.RenderTarget(width, height, half);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(60, width / height, 0.1, 12);
  scene.background = new T.Color(0.7, 0.7, 0.7);
  camera.position.z = 3;
  const unit = 4 * Math.tan(Math.PI / 6) / height, blade = new T.PlaneGeometry(0.925 * unit, 5);
  const ink = new T.MeshBasicMaterial({ color: 0x151515 });
  for (let x = -204; x <= 204; x += 7) {
    const mesh = new T.Mesh(blade, ink);
    mesh.position.set(x * unit, 0, 1);
    mesh.rotation.z = 0.468;
    scene.add(mesh);
  }
  // A plate in front that leaves the picture in the frame that changes size.
  const plate = new T.Mesh(new T.PlaneGeometry(0.4, 0.4), new T.MeshBasicMaterial({ color: 0xffffff }));
  plate.position.z = 1.2;
  scene.add(plate);

  // Draw the view at a size of its own, as a pass with a budget does.
  let scale = 1, restart = true;
  const views = new Map<number, T.RenderTarget>();
  const view = () => {
    let target = views.get(scale);
    if (!target) {
      const w = Math.ceil(width * scale), h = Math.ceil(height * scale);
      target = new T.RenderTarget(w, h, { ...half, count: 2, depthTexture: new T.DepthTexture(w, h) });
      target.textures[0]!.name = "output";
      target.textures[1]!.name = "velocity";
      views.set(scale, target);
    }
    return target;
  };
  const render = renderer.render.bind(renderer);
  renderer.render = ((drawn: T.Scene, eye: T.Camera) => {
    const target = renderer.getRenderTarget(), request = drawn === scene && target ? displayResolve(target as T.RenderTarget, eye) : undefined;
    if (!request) return render(drawn, eye);
    const source = view(), { x, y } = request.jitter;
    const projection = camera.projectionMatrix.clone(), inverse = camera.projectionMatrixInverse.clone();
    camera.projectionMatrix.copy(request.projection);
    camera.projectionMatrix.elements[8]! += 2 * x / source.width;
    camera.projectionMatrix.elements[9]! -= 2 * y / source.height;
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    renderer.setRenderTarget(source);
    render(drawn, eye);
    camera.projectionMatrix.copy(projection);
    camera.projectionMatrixInverse.copy(inverse);
    renderer.setRenderTarget(target);
    request.resolve(renderer, source, x, y, restart);
    request.complete = "motion";
    restart = false;
  }) as typeof renderer.render;

  const base = pass(scene, camera);
  base.setMRT(mrt({ output, velocity }));
  const resolve = createMotionResolve(base.getTextureNode(), base.getTextureNode("depth"), base.getTextureNode("velocity"), camera);
  const pipeline = new T.RenderPipeline(renderer, resolve.getTextureNode());
  pipeline.outputColorTransform = false;
  const draw = async (frames: number) => {
    for (let i = 0; i < frames; i++) {
      await next();
      renderer.setRenderTarget(display);
      pipeline.render();
      renderer.setRenderTarget(null);
    }
    const pixels = await renderer.readRenderTargetPixelsAsync(display, 0, 0, width, height) as Uint16Array;
    const stride = pixels.length / height;
    // Without the plate and the border, and the plate alone.
    const grille: number[] = [], middle: number[] = [];
    for (let y = 16; y < height - 16; y++) for (let x = 16; x < width - 16; x++) {
      const dx = Math.abs(x - width / 2), dy = Math.abs(y - height / 2), value = T.DataUtils.fromHalfFloat(pixels[y * stride + x * 4]!);
      if (dx > 24 || dy > 24) grille.push(value);
      else if (dx < 8 && dy < 8) middle.push(value);
    }
    return { grille, middle };
  };
  const distance = (a: number[], b: number[]) => Math.sqrt(a.reduce((sum, v, i) => sum + (v - b[i]!) ** 2, 0) / a.length);

  const failures: string[] = [];
  for (const [from, to] of [[0.75, 1], [1, 0.75], [0.75, 0.6], [0.6, 0.75]] as const) {
    const run = async (again: boolean) => {
      scale = from;
      restart = plate.visible = true;
      resolve.reset();
      const settled = await draw(32);
      scale = to;
      restart = again;
      plate.visible = false;
      const first = await draw(1);
      return { jump: distance(first.grille, settled.grille), ghost: Math.max(...first.middle) };
    };
    const kept = await run(false), fresh = await run(true);
    const line = `${from} to ${to}: change ${kept.jump.toFixed(4)}, after a restart ${fresh.jump.toFixed(4)}, brightest ${kept.ghost.toFixed(3)} / ${fresh.ghost.toFixed(3)}`;
    console.log("handover " + line);
    if (!(kept.jump < 0.5 * fresh.jump) || !(kept.ghost < fresh.ghost + 0.05)) failures.push(line);
  }
  if (failures.length) throw Error("The picture did not go on:\n" + failures.join("\n"));
  console.log("resolve handover checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
