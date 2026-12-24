// The still life in coarse pixels: drawn into a small texture first, which then fills the window.
import * as THREE from "three/webgpu";
import { texture } from "three/tsl";
import { camera, renderer, scene } from "./world.ts";

const small = new THREE.RenderTarget(240, 150, { magFilter: THREE.NearestFilter }), look = new THREE.MeshBasicNodeMaterial();
look.colorNode = texture(small.texture);
const page = new THREE.QuadMesh(look);
renderer.setAnimationLoop(() => {
  renderer.setRenderTarget(small);
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  page.render(renderer);
});
