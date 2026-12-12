// area: animation
// source: three.js examples webgl_morphtargets (a box with two morph targets: spherify and twist), an influence a frame
import * as THREE from "@threert/scene";

function createGeometry() {
  const geometry = new THREE.BoxGeometry(2, 2, 2, 16, 16, 16);

  // create an empty array to hold targets for the attribute we want to morph
  // morphing positions and normals is supported
  geometry.morphAttributes.position = [];

  // the original positions of the cube's vertices
  const positionAttribute = geometry.attributes.position;

  // for the first morph target we'll move the cube's vertices onto the surface of a sphere
  const spherePositions = [];

  // for the second morph target, we'll twist the cubes vertices
  const twistPositions = [];
  const direction = new THREE.Vector3(1, 0, 0);
  const vertex = new THREE.Vector3();

  for (let i = 0; i < positionAttribute.count; i++) {
    const x = positionAttribute.getX(i);
    const y = positionAttribute.getY(i);
    const z = positionAttribute.getZ(i);

    spherePositions.push(
      x * Math.sqrt(1 - (y * y / 2) - (z * z / 2) + (y * y * z * z / 3)),
      y * Math.sqrt(1 - (z * z / 2) - (x * x / 2) + (z * z * x * x / 3)),
      z * Math.sqrt(1 - (x * x / 2) - (y * y / 2) + (x * x * y * y / 3)),
    );

    // stretch along the x-axis so we can see the twist better
    vertex.set(x * 2, y, z);

    vertex.applyAxisAngle(direction, Math.PI * x / 2).toArray(twistPositions, twistPositions.length);
  }

  // add the spherical positions as the first morph target
  geometry.morphAttributes.position[0] = new THREE.Float32BufferAttribute(spherePositions, 3);

  // add the twisted positions as the second morph target
  geometry.morphAttributes.position[1] = new THREE.Float32BufferAttribute(twistPositions, 3);

  return geometry;
}

export default function () {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x8fbcd4);
  const camera = new THREE.PerspectiveCamera(45, 16 / 9, 1, 20);
  camera.position.z = 10;
  scene.add(camera);
  scene.add(new THREE.AmbientLight(0x8fbcd4, 1.5));
  const pointLight = new THREE.PointLight(0xffffff, 200);
  pointLight.position.set(3, 4, 6);
  scene.add(pointLight);

  const geometry = createGeometry();
  const material = new THREE.MeshPhongMaterial({ color: 0xff0000, flatShading: true });
  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);

  return {
    scene, camera, expect: { colorful: true },
    frame(t) {
      mesh.morphTargetInfluences[0] = t;
      mesh.morphTargetInfluences[1] = t / 2;
    },
    // A corner of the cube (1, 1, 1): on the sphere it is at 1 / sqrt(3) a side; the twist takes it elsewhere.
    check: () => {
      const corner = [...Array(geometry.attributes.position.count).keys()].find((i) => geometry.attributes.position.getX(i) === 1 && geometry.attributes.position.getY(i) === 1 && geometry.attributes.position.getZ(i) === 1);
      const sphere = new THREE.Vector3().fromBufferAttribute(geometry.morphAttributes.position[0], corner);
      const twist = new THREE.Vector3().fromBufferAttribute(geometry.morphAttributes.position[1], corner);
      const want = new THREE.Vector3(1, 1, 1).add(sphere.clone().sub(new THREE.Vector3(1, 1, 1))).add(twist.clone().sub(new THREE.Vector3(1, 1, 1)).multiplyScalar(0.5));
      return mesh.morphTargetInfluences.length === 2 && Math.abs(sphere.x - 1 / Math.sqrt(3)) < 1e-6 && mesh.getVertexPosition(corner, new THREE.Vector3()).distanceTo(want) < 1e-6;
    },
  };
}
