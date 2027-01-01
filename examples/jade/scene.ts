// A teapot and two cups of jade in a painted corner, under one lamp. Nothing but three.js: no files, no Blender.
import * as THREE from "three/webgpu";
import { vec4 } from "three/tsl";
import { TeapotGeometry } from "three/addons/geometries/TeapotGeometry.js";
import { RectAreaLightTexturesLib } from "three/addons/lights/RectAreaLightTexturesLib.js";
import { neuralGuide, type Lesson } from "@threert/three/neural";

export function tea() {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(32, 16 / 9, 0.05, 20);
  const add = (geometry: THREE.BufferGeometry, material: THREE.Material, x: number, y: number, z: number) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  };
  const paint = (color: number, roughness: number) => new THREE.MeshStandardNodeMaterial({ color, roughness });
  const stone = (color: number, radius: [number, number, number]) => {
    const m = new THREE.MeshPhysicalNodeMaterial({ color, roughness: 0.16, side: THREE.DoubleSide });
    // What glTF has no word for, in those of Blender's Principled BSDF: light goes 2 cm deep.
    m.userData.cycles = { "Subsurface Weight": 1, "Subsurface Radius": radius, "Subsurface Scale": 0.02 };
    neuralGuide(m, vec4(0, 0, 0, 1));
    return m;
  };
  const green = stone(0x8fc79a, [0.5, 1, 0.6]), white = stone(0xe9e2cf, [1, 0.8, 0.5]);
  add(new THREE.BoxGeometry(2.4, 0.04, 1.6), paint(0x6b4630, 0.35), 0, -0.02, 0.2);
  add(new THREE.BoxGeometry(2.4, 1.6, 0.04), paint(0xd8cdbb, 0.9), 0, 0.76, -0.62);
  add(new THREE.BoxGeometry(0.04, 1.6, 1.6), paint(0xc2452d, 0.9), -0.72, 0.76, 0.2);
  add(new THREE.BoxGeometry(0.04, 1.6, 1.6), paint(0x2c6e7f, 0.9), 0.82, 0.76, 0.2);
  const pot = add(new TeapotGeometry(0.11, 64), green, -0.03, 0.11, -0.08);
  const cup = new THREE.LatheGeometry([[0, 0], [0.026, 0], [0.028, 0.008], [0.024, 0.012], [0.042, 0.035], [0.05, 0.075], [0.046, 0.076], [0.038, 0.037], [0.02, 0.018], [0, 0.016]].map(([r, y]) => new THREE.Vector2(r, y)), 64);
  add(cup, white, 0.24, 0, 0.1);
  add(cup, green, 0.12, 0, 0.2);

  const lamp = new THREE.SpotLight(0xffd9a8, 9, 0, 0.5, 0.35);
  lamp.target.position.set(0, 0.06, 0);
  lamp.castShadow = true;
  lamp.shadow.mapSize.set(2048, 2048);
  Object.assign(lamp.shadow, { radius: 3, bias: -0.0005, normalBias: 0.004 });
  Object.assign(lamp.shadow.camera, { near: 0.1, far: 4 });
  THREE.RectAreaLightNode.setLTC(RectAreaLightTexturesLib.init());
  const window = new THREE.RectAreaLight(0xa9c8ff, 2.2, 1, 0.7);
  window.position.set(0.1, 1.3, 1.5);
  window.lookAt(0, 0.1, 0);
  // Stands for the light from wall to wall where three.js draws alone. The path tracer finds the real one.
  const room = new THREE.HemisphereLight(0xe0d6c8, 0x9a6a50, 0.55);
  room.userData.neural = false;
  scene.add(lamp, lamp.target, window, room);
  const setLamp = (angle: number, height: number) => lamp.position.set(Math.sin(angle) * 1.05, height, Math.cos(angle) * 1.05);
  setLamp(-0.5, 0.9);
  const look = (azimuth: number, elevation: number, distance: number, x = 0, y = 0.09) => {
    camera.position.set(x + Math.sin(azimuth) * Math.cos(elevation) * distance, y + Math.sin(elevation) * distance, Math.cos(azimuth) * Math.cos(elevation) * distance);
    camera.lookAt(x, y, 0);
  };
  look(0.1, 0.25, 1);
  return { scene, camera, pot, setLamp, look, conditions: () => [lamp.position.x, lamp.position.y, lamp.position.z] };
}

/** For tools/neural/teach.ts: every view that main.ts lets one reach. */
export default {
  origin: [0, 0.1, 0],
  load() {
    const t = tea();
    return {
      ...t,
      view(random) {
        const between = (a: number, b: number) => a + (b - a) * random();
        t.setLamp(between(-0.65, 0.65), between(0.4, 1.1));
        t.look(between(-0.6, 0.6), between(0.06, 0.6), between(0.5, 1.15), between(-0.1, 0.12), between(0.04, 0.14));
      },
    };
  },
} satisfies Lesson;
