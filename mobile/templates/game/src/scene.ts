// The game: a lake at dusk. Tap the water and a lantern rises from where you tapped, carrying
// the wish written in the field below (drawn on its paper with Canvas 2D).
import * as THREE from "three/webgpu";

export interface Lake {
  release(x: number, y: number, wish: string): boolean;
  clear(): void;
  onCount(f: (n: number) => void): void;
}

export function createLake(): Lake {
  const renderer = new THREE.WebGPURenderer({ antialias: true });
  renderer.setPixelRatio(devicePixelRatio);
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  document.body.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x2b3a6e);
  scene.fog = new THREE.Fog(0x2b3a6e, 14, 45);
  const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 100);
  camera.position.set(0, 3.2, 9);
  camera.lookAt(0, 2.4, 0);

  scene.add(new THREE.HemisphereLight(0x9aa8e8, 0x1a2040, 2.2));
  const moon = new THREE.DirectionalLight(0xd8e0ff, 1.6);
  moon.position.set(-6, 10, -4);
  scene.add(moon);

  const water = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), new THREE.MeshStandardMaterial({ color: 0x1c2a5a, roughness: 0.35, metalness: 0.0 }));
  water.rotation.x = -Math.PI / 2;
  scene.add(water);
  const hills = new THREE.Mesh(new THREE.ConeGeometry(14, 5, 7), new THREE.MeshStandardMaterial({ color: 0x141c3c, roughness: 1 }));
  hills.position.set(-6, 1.5, -26);
  scene.add(hills);

  const body = new THREE.CylinderGeometry(0.32, 0.26, 0.62, 16, 1, true);
  const glow = new THREE.SphereGeometry(0.12, 8, 8);
  interface Lantern { group: THREE.Group; v: number; sway: number; age: number }
  const lanterns: Lantern[] = [];
  let count = (_n: number) => {};

  function paper(wish: string) {
    const c = document.createElement("canvas") as HTMLCanvasElement;
    c.width = 256; c.height = 128;
    const g = c.getContext("2d")!;
    const grd = g.createLinearGradient(0, 0, 0, 128);
    grd.addColorStop(0, "#ffd27a"); grd.addColorStop(1, "#ff8a3d");
    g.fillStyle = grd; g.fillRect(0, 0, 256, 128);
    g.fillStyle = "#6a2a10";
    g.font = "600 30px system-ui, PingFang SC, sans-serif";
    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(wish.slice(0, 14) || "✦", 128, 64);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }

  const timer = new THREE.Timer();
  renderer.setAnimationLoop((t: number) => {
    timer.update(t);
    const dt = Math.min(timer.getDelta(), 0.05);
    for (let i = lanterns.length - 1; i >= 0; i--) {
      const l = lanterns[i];
      l.age += dt;
      l.group.position.y += l.v * dt;
      l.group.position.x += Math.sin(l.age * 0.7 + l.sway) * 0.12 * dt;
      l.group.rotation.y += 0.3 * dt;
      if (l.group.position.y > 16) {
        scene.remove(l.group);
        lanterns.splice(i, 1);
        count(lanterns.length);
      }
    }
    renderer.render(scene, camera);
  });
  addEventListener("resize", () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });

  const ray = new THREE.Raycaster();
  return {
    release(x, y, wish) {
      ray.setFromCamera(new THREE.Vector2((x / innerWidth) * 2 - 1, -(y / innerHeight) * 2 + 1), camera);
      const hit = ray.intersectObject(water)[0];
      if (!hit) return false;
      const group = new THREE.Group();
      const mat = new THREE.MeshStandardMaterial({ map: paper(wish), emissive: 0xff9a40, emissiveIntensity: 0.55, emissiveMap: null, side: THREE.DoubleSide, transparent: true, opacity: 0.95 });
      mat.emissiveMap = mat.map;
      group.add(new THREE.Mesh(body, mat));
      const flame = new THREE.Mesh(glow, new THREE.MeshBasicMaterial({ color: 0xfff0c0 }));
      flame.position.y = -0.2;
      group.add(flame);
      group.position.copy(hit.point).setY(0.35);
      scene.add(group);
      lanterns.push({ group, v: 0.45 + Math.random() * 0.25, sway: Math.random() * 6, age: 0 });
      count(lanterns.length);
      return true;
    },
    clear() {
      for (const l of lanterns) scene.remove(l.group);
      lanterns.length = 0;
      count(0);
    },
    onCount(f) { count = f; },
  };
}
