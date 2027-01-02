// A view without rays for the host's upscaler and generated frames: a fine pattern far away, a material that writes its own
// color, smoke that writes no depth, light from an environment map, and a bloom. `stages`, from the check, changes the
// settings every 12 frames. With `standIn`, a device without an upscaler has a plain one.
import * as T from "three/webgpu";
import { pass, positionLocal, sin, time, vec4 } from "three/tsl";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { addUpscaler } from "../upscaler.ts";

type Options = { upscaler: string; renderScale: number; frameGeneration: boolean };
declare const stages: Partial<Options>[] | undefined;
declare const standIn: boolean | undefined;
declare const __native: { gpu: { rasterFrameStats?(): string } };
const LENGTH = 12;
if (typeof standIn !== "undefined") addUpscaler();

const renderer = new T.WebGPURenderer({ antialias: true }) as T.WebGPURenderer & {
  setRasterOptions(update: Partial<Options>): object;
};
document.body.appendChild(renderer.domElement);
renderer.toneMapping = T.ACESFilmicToneMapping;
await renderer.init();
const scene = new T.Scene(), camera = new T.PerspectiveCamera(50, 1, .1, 200);
scene.background = new T.Color(0x20283a);
camera.position.set(0, 1.4, 6);
const sky = new T.DataTexture(new Float32Array([.05, .04, .03, 1, .6, .75, 1, 1]), 1, 2, T.RGBAFormat, T.FloatType);
sky.mapping = T.EquirectangularReflectionMapping;
sky.needsUpdate = true;
scene.environment = sky;
scene.environmentIntensity = 2;
const sun = new T.DirectionalLight(0xfff0dd, 3);
sun.position.set(3, 5, 2);
scene.add(sun);

const tiles = new Uint8Array(256 * 256 * 4);
for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
  const light = (x >> 3 ^ y >> 3) & 1 ? 220 : 60, line = x % 8 && y % 8 ? 1 : .4;
  tiles.set([light * line, light * line * .9, light * line * .8, 255], 4 * (y * 256 + x));
}
const map = new T.DataTexture(tiles, 256, 256);
map.colorSpace = T.SRGBColorSpace;
map.wrapS = map.wrapT = T.RepeatWrapping;
map.repeat.set(8, 8);
map.magFilter = T.LinearFilter;
map.minFilter = T.LinearMipmapLinearFilter;
map.generateMipmaps = true;
map.anisotropy = 8;
map.needsUpdate = true;
const floor = new T.Mesh(new T.PlaneGeometry(60, 60), new T.MeshStandardNodeMaterial({ map, roughness: .8 }));
floor.rotation.x = -Math.PI / 2;
const own = new T.NodeMaterial();
own.fragmentNode = vec4(positionLocal.mul(2).add(.5).saturate(), 1);
const ball = new T.Mesh(new T.IcosahedronGeometry(.8, 5), own);
ball.position.set(-1.4, .9, 1);
const lamp = new T.Mesh(new T.BoxGeometry(.7, .7, .7), new T.MeshStandardNodeMaterial({ emissive: 0xffaa55, emissiveIntensity: 6 }));
lamp.position.set(1.5, .9, 0);
const smoke = new T.MeshBasicNodeMaterial({ color: 0x99bbff, transparent: true, depthWrite: false, opacity: .35 });
// (Its vertices move without a history of it.)
smoke.positionNode = positionLocal.add(sin(time).mul(0));
const veil = new T.Mesh(new T.PlaneGeometry(1.6, 1.6), smoke);
veil.position.set(0, 1, 2);
scene.add(floor, ball, lamp, veil);

const world = pass(scene, camera), color = world.getTextureNode();
const pipeline = new T.RenderPipeline(renderer, color.add(bloom(color, .25, .3, 1)));
function resize() {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}
resize();
addEventListener("resize", resize);

const list = typeof stages === "undefined" ? [] : stages;
let frame = 0;
await renderer.setAnimationLoop(() => {
  const stage = list[Math.floor(frame / LENGTH)];
  if (stage && frame % LENGTH === 0) renderer.setRasterOptions(stage);
  if (list.length) {
    camera.position.x = Math.sin(frame * .05);
    lamp.rotation.y = frame * .05;
  }
  pipeline.render();
  // A page can draw the same canvas again before it is shown.
  if (frame % LENGTH === 5) pipeline.render();
  frame++;
  // (What the last stage has left to show is through by the third frame.)
  if (!list.length || [3, LENGTH - 1].includes(frame % LENGTH))
    console.log("raster " + (__native.gpu.rasterFrameStats?.() ?? "{}"));
});
