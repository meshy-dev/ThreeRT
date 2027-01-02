// Draws each view as the network gets it in the application, and sends that to capture.py.
import * as THREE from "three/webgpu";
import { CELL, NeuralInputs, type Layout } from "@threert/three/neural";
import { stillLife } from "../scene.ts";
import layout from "./layout.json";

interface View { id: number; eye: [number, number, number]; look: [number, number, number]; fov: number; sun: [number, number, number]; turn: number }
const AT = "http://127.0.0.1:8791/", get = async (name: string) => (await fetch(AT + name)).arrayBuffer();

const { views, width, height } = JSON.parse(new TextDecoder().decode(await get("job"))) as { views: View[]; width: number; height: number };
const renderer = new THREE.WebGPURenderer();
document.body.appendChild(renderer.domElement);
renderer.shadowMap.enabled = true;
await renderer.init();
const life = await stillLife(await get("still-life.glb"), await get("fur.bin")), camera = new THREE.PerspectiveCamera(30, width / height, 0.05, 12);
const inputs = new NeuralInputs(renderer, layout as Layout, width, height), device = (renderer.backend as unknown as { device: GPUDevice }).device;
const stride = width / CELL * 2, size = stride * height / CELL * inputs.channels;
const tensor = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
const numbers = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
const albedo = device.createBuffer({ size: width * height * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
async function send(buffer: GPUBuffer, to: string) {
  await buffer.mapAsync(GPUMapMode.READ);
  await fetch(AT + to, { method: "POST", body: new Uint8Array(buffer.getMappedRange()).slice() });
  buffer.unmap();
}
for (const v of views) {
  life.setSun(Math.atan2(v.sun[2], -v.sun[0]), Math.asin(v.sun[1]));
  life.bear.rotation.y = v.turn;
  camera.fov = v.fov;
  camera.updateProjectionMatrix();
  camera.position.set(...v.eye);
  camera.lookAt(...v.look);
  camera.updateMatrixWorld();
  inputs.draw(life.scene, camera);
  inputs.pack(tensor, stride, camera, life.conditions());
  const e = device.createCommandEncoder();
  e.copyBufferToBuffer(tensor, 0, numbers, 0, size);
  e.copyTextureToBuffer({ texture: inputs.texture(1) }, { buffer: albedo, bytesPerRow: width * 4 }, [width, height]);
  device.queue.submit([e.finish()]);
  await send(numbers, "tensor/" + v.id);
  await send(albedo, "albedo/" + v.id);
}
await get("done");
