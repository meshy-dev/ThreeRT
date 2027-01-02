// A still life in front of a window. Blender has the same scene with 884,711 hairs on the bear, and path traced it for the
// network (tools/neural/README.md). Here are 160,000 of them, which tell the network where hair is and how it lies.
import * as THREE from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RectAreaLightTexturesLib } from "three/addons/lights/RectAreaLightTexturesLib.js";
import { cameraPosition, cameraViewMatrix, cross, float, instanceIndex, mix, modelWorldMatrix, normalize, positionGeometry, positionWorld, storage, transformDirection, varying, vec4 } from "three/tsl";
import { neuralGuide } from "@threert/three/neural";

const STRANDS = 160_000, POINTS = 6, WIDTH = 0.0003;

/** What the network was told of each material, in the last of its four guides. Hair has 0.7 to 1, from root to tip. */
const KINDS: Record<string, number> = { marble_bust_01: 0.5, food_pears_asian_01: 0.25 };

export async function stillLife(glb: ArrayBuffer, hair: ArrayBuffer) {
  THREE.RectAreaLightNode.setLTC(RectAreaLightTexturesLib.init());
  const scene = new THREE.Scene(), room = (await new GLTFLoader().parseAsync(glb, "")).scene;
  scene.add(room);
  room.traverse(o => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = mesh.receiveShadow = true;
    const old = mesh.material as THREE.MeshStandardMaterial;
    const material = (old as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial ? new THREE.MeshPhysicalNodeMaterial() : new THREE.MeshStandardNodeMaterial();
    material.copy(old as never);
    material.side = THREE.FrontSide;
    material.shadowSide = THREE.DoubleSide;
    for (const t of [material.map, material.normalMap, material.roughnessMap]) if (t) t.anisotropy = 8;
    neuralGuide(material, vec4(0, 0, 0, KINDS[old.name] ?? 0));
    mesh.material = material;
  });
  const bear = room.getObjectByName("bear")!;
  bear.add(fur(hair));

  const sun = new THREE.DirectionalLight();
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  Object.assign(sun.shadow, { radius: 3, bias: -0.0004, normalBias: 0.002 });
  Object.assign(sun.shadow.camera, { left: -1.1, right: 1.1, top: 1.1, bottom: -1.1, near: 0.1, far: 7 });
  sun.target.position.set(0, 0.2, 0);
  const sky = new THREE.RectAreaLight(new THREE.Color(0.62, 0.78, 1), 20 / (Math.PI * 1.16 * 1.26), 1.16, 1.26);
  sky.position.set(-1.68, 0.65, 0.22);
  sky.lookAt(0, 0.65, 0.22);
  const around = new THREE.HemisphereLight(0xffffff, 0xffffff, 1.1);
  scene.add(sun, sun.target, sky, around);

  const toSun = new THREE.Vector3();
  const life = {
    scene, bear,
    /** Radians: where the sun stands behind the window, and how high. A low sun is a warm one. */
    setSun(azimuth: number, height: number) {
      const day = THREE.MathUtils.clamp((height - 0.18) / 0.6, 0, 1);
      toSun.set(-Math.cos(height) * Math.cos(azimuth), Math.sin(height), Math.cos(height) * Math.sin(azimuth));
      sun.position.copy(toSun).multiplyScalar(3.5).add(sun.target.position);
      sun.color.setRGB(1, 0.56 + 0.34 * day, 0.26 + 0.5 * day);
      sun.intensity = 13 + 7 * day;
      around.color.copy(sun.color).multiplyScalar(0.55).addScalar(0.25);
      around.groundColor.copy(around.color).multiplyScalar(0.8);
    },
    /** What moves in this scene, in the order in which the network learned it. */
    conditions: () => [toSun.x, toSun.y, toSun.z, Math.sin(bear.rotation.y), Math.cos(bear.rotation.y)],
  };
  life.setSun(0.24, 0.43);
  return life;
}

/** Ribbons that turn to the camera. The file: the box that they are in, then of each strand six points, a colour and the
 *  normal of the skin under it. */
function fur(file: ArrayBuffer) {
  const box = new Float32Array(file, 0, 6), packed = new Uint16Array(file, 24, STRANDS * POINTS * 3);
  const colors = new Uint8Array(file, 24 + packed.byteLength, STRANDS * 3), normals = new Int8Array(file, 24 + packed.byteLength + colors.byteLength, STRANDS * 3);
  const points = new Float32Array(STRANDS * POINTS * 4), tints = new Float32Array(STRANDS * 4), skins = new Float32Array(STRANDS * 4);
  for (let i = 0; i < STRANDS * POINTS; i++) {
    for (let k = 0; k < 3; k++) points[i * 4 + k] = box[k]! + packed[i * 3 + k]! / 65535 * box[k + 3]!;
    points[i * 4 + 3] = i % POINTS / (POINTS - 1);
  }
  for (let i = 0; i < STRANDS * 3; i++) {
    tints[(i / 3 | 0) * 4 + i % 3] = colors[i]! / 255;
    skins[(i / 3 | 0) * 4 + i % 3] = normals[i]! / 127;
  }
  const list = (data: Float32Array) => (storage as any)(new THREE.StorageBufferAttribute(data, 4), "vec4", data.length / 4);
  const ribbon = new THREE.InstancedBufferGeometry(), corners: number[] = [], index: number[] = [];
  for (let i = 0; i < POINTS; i++) corners.push(-1, i, 0, 1, i, 0);
  for (let i = 0; i < (POINTS - 1) * 2; i += 2) index.push(i, i + 1, i + 2, i + 2, i + 1, i + 3);
  ribbon.setAttribute("position", new THREE.Float32BufferAttribute(corners, 3));
  ribbon.setIndex(index);
  ribbon.instanceCount = STRANDS;

  const at = list(points), first = instanceIndex.mul(POINTS), k = positionGeometry.y.toUint() as any;
  const point = at.element(first.add(k)), before = at.element(first.add(k.max(1).sub(1))), after = at.element(first.add(k.add(1).min(POINTS - 1)));
  const turned = (v: any) => (modelWorldMatrix as any).mul(vec4(v, 0)).xyz;
  const along = turned(normalize(after.xyz.sub(before.xyz))), t = varying(point.w) as any;
  const side = normalize(cross(along, (cameraPosition as any).sub((modelWorldMatrix as any).mul(vec4(point.xyz, 1)).xyz)));
  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.55, side: THREE.DoubleSide });
  // (The bear only turns, so the transpose of its matrix takes a direction back.)
  material.positionNode = point.xyz.add((modelWorldMatrix as any).transpose().mul(vec4(side, 0)).xyz.mul(positionGeometry.x.mul(WIDTH).mul(float(1).sub(point.w.mul(0.75)))));
  material.colorNode = vec4((varying(list(tints).element(instanceIndex).xyz) as any).mul(mix(0.35, 1, t)), 1) as never;
  // Lit as the skin under it for the most part, and across the strand for the rest.
  const tangent = varying(normalize(along)) as any, skin = varying(normalize(turned(list(skins).element(instanceIndex).xyz)));
  const facing = normalize((cameraPosition as any).sub(positionWorld)) as any, across = normalize(facing.sub(tangent.mul(facing.dot(tangent)))) as any;
  material.normalNode = transformDirection((mix(across, skin as any, 0.65) as any).normalize(), cameraViewMatrix as any) as never;
  neuralGuide(material, vec4(normalize(tangent), mix(0.7, 1, t) as any));
  const strands = new THREE.Mesh(ribbon, material);
  strands.frustumCulled = false;
  strands.castShadow = strands.receiveShadow = true;
  return strands;
}
