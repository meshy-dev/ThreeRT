// area: animation
// source: three.js docs, SkinnedMesh (a cylinder skinned to a chain of bones, bent by turning them)
import * as THREE from "@threert/scene";

export default function () {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 200);
  camera.position.set(0, 10, 60);
  camera.lookAt(0, 0, 0);
  scene.add(new THREE.AmbientLight(0xffffff, 0.8));
  const light = new THREE.DirectionalLight(0xffffff, 3);
  light.position.set(20, 30, 40);
  scene.add(light);

  const segmentHeight = 8;
  const segmentCount = 4;
  const height = segmentHeight * segmentCount;
  const halfHeight = height * 0.5;
  const sizing = { segmentHeight, segmentCount, height, halfHeight };

  const geometry = new THREE.CylinderGeometry(5, 5, sizing.height, 8, sizing.segmentCount * 3, true);

  // create the skin indices and skin weights manually
  // (typically a loader would read this data from a 3D model for you)
  const position = geometry.attributes.position;
  const vertex = new THREE.Vector3();
  const skinIndices = [];
  const skinWeights = [];

  for (let i = 0; i < position.count; i++) {
    vertex.fromBufferAttribute(position, i);

    // compute skinIndex and skinWeight based on some configuration data
    const y = vertex.y + sizing.halfHeight;
    const skinIndex = Math.floor(y / sizing.segmentHeight);
    const skinWeight = (y % sizing.segmentHeight) / sizing.segmentHeight;

    skinIndices.push(skinIndex, skinIndex + 1, 0, 0);
    skinWeights.push(1 - skinWeight, skinWeight, 0, 0);
  }

  geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(skinIndices, 4));
  geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(skinWeights, 4));

  // create skinned mesh and skeleton
  const material = new THREE.MeshPhongMaterial({ color: 0x156289, emissive: 0x072534, side: THREE.DoubleSide, flatShading: true });
  const mesh = new THREE.SkinnedMesh(geometry, material);

  const bones = [];
  let prevBone = new THREE.Bone();
  bones.push(prevBone);
  prevBone.position.y = -sizing.halfHeight;
  for (let i = 0; i < sizing.segmentCount; i++) {
    const bone = new THREE.Bone();
    bone.position.y = sizing.segmentHeight;
    bones.push(bone);
    prevBone.add(bone);
    prevBone = bone;
  }
  const skeleton = new THREE.Skeleton(bones);

  // see example from THREE.Skeleton
  const rootBone = skeleton.bones[0];
  mesh.add(rootBone);

  // bind the skeleton to the mesh
  mesh.bind(skeleton);
  scene.add(mesh);

  return {
    scene, camera, expect: { colorful: true },
    frame(t) {
      // move the bones and manipulate the model
      for (let i = 0; i < mesh.skeleton.bones.length; i++) mesh.skeleton.bones[i].rotation.z = (Math.sin(t * Math.PI / 2) * 2) / mesh.skeleton.bones.length;
    },
    // The top ring's centre: where the chain of four turned segments puts it (each bone turns 0.4 rad more).
    check: () => {
      const top = new THREE.Vector3();
      let n = 0;
      const v = new THREE.Vector3();
      for (let i = 0; i < position.count; i++) {
        if (Math.abs(position.getY(i) - sizing.halfHeight) > 1e-6) continue;
        top.add(mesh.getVertexPosition(i, v));
        n++;
      }
      top.multiplyScalar(1 / n);
      let x = 0, y = -sizing.halfHeight, a = 0;
      for (let k = 0; k < sizing.segmentCount; k++) {
        a += 0.4;
        x -= Math.sin(a) * sizing.segmentHeight;
        y += Math.cos(a) * sizing.segmentHeight;
      }
      return mesh.isSkinnedMesh && skeleton.bones.length === 5 && Math.abs(top.x - x) < 1e-3 && Math.abs(top.y - y) < 1e-3;
    },
  };
}
