// The still life through three.js's post-processing: the game never calls render() on the renderer itself.
import * as THREE from "three/webgpu";
import { pass } from "three/tsl";
import { camera, renderer, scene } from "./world.ts";

const picture = new THREE.RenderPipeline(renderer);
picture.outputNode = pass(scene, camera).mul(1.02);
renderer.setAnimationLoop(() => picture.render());
