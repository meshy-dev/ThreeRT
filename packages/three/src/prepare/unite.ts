// A renderer spends as long on an object as on thousands of its triangles, and does so for the picture, for the depth
// before it and for the rays. Things that stay where they are to each other and look different in numbers only (their
// colour, how rough they are, how much of a metal) are one object here: the colour goes to the vertices, the other two into a small
// picture. What comes out is an ordinary standard material, so every backend takes it.
import * as T from "three/webgpu";

const CELLS = 16, CELL = 4, SIDE = CELLS * CELL;
const maps = ["map", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "aoMap", "alphaMap", "bumpMap", "displacementMap", "lightMap", "envMap", "clearcoatMap", "clearcoatRoughnessMap", "clearcoatNormalMap", "transmissionMap", "sheenColorMap", "sheenRoughnessMap", "specularIntensityMap", "specularColorMap", "iridescenceMap", "thicknessMap", "anisotropyMap"];
/** What else a physical material has, by its value when it has none of it. */
const lobes = { clearcoat: 0, clearcoatRoughness: 0, transmission: 0, sheen: 0, iridescence: 0, anisotropy: 0, dispersion: 0, ior: 1.5, specularIntensity: 1 } as const;

/** What has to be the same for materials to be one. Undefined: this one has something that no number says, or it shines, may be
 *  switched on and off, and nobody said that this is seen to (`shining`). `together`: neither light of their own nor a coat of
 *  lacquer keeps them apart. */
export function kind(material: T.Material, shining = false, together = false): string | undefined {
  const m = material as T.MeshPhysicalMaterial & Record<string, unknown>;
  if (!m.isMeshStandardMaterial || m.transparent || m.alphaTest || m.alphaHash || m.wireframe || m.flatShading || !m.visible) return;
  const shines = !!m.emissive.getHex();
  if ((shines && !shining) || m.polygonOffset || m.stencilWrite || m.clippingPlanes || m.blending !== T.NormalBlending || !m.depthWrite || !m.depthTest || !m.colorWrite) return;
  if (maps.some((name) => m[name]) || Math.max(m.color.r, m.color.g, m.color.b) > 1) return;
  if ((m as unknown as T.NodeMaterial).isNodeMaterial && Object.keys(m).some((name) => name.endsWith("Node") && m[name])) return;
  // A flag of the app's own may mean anything.
  if (Object.keys(m.userData).length || m.onBeforeCompile !== T.Material.prototype.onBeforeCompile) return;
  return JSON.stringify([shines && !together, m.side, m.shadowSide, m.envMapIntensity, m.fog, m.toneMapped, m.dithering, ...Object.entries(lobes).map(([name, none]) => (together && name.startsWith("clearcoat") ? none : (m[name] ?? none))), m.specularColor?.getHex() ?? 0xffffff]);
}

/** Roughness and metalness of up to 256 materials in a picture that the one material reads, and how each shines in another one:
 *  lamps go on and off at any time, so a place there is a material's own, and `update` looks what became of them. */
export class Palette {
  readonly material: T.MeshStandardMaterial;
  private readonly rows: string[] = [];
  private readonly image: Uint8Array<ArrayBuffer> = new Uint8Array(4 * SIDE * SIDE);
  private readonly glow?: Uint8Array<ArrayBuffer>;
  private readonly coats?: Uint8Array<ArrayBuffer>;
  private readonly shining: T.MeshStandardMaterial[] = [];
  private readonly shone: number[] = [];

  /** Everything but the numbers is as with `like`. `glows`: some of the materials shine. `coats`: some have a coat of lacquer, not all
   *  the same one. */
  constructor(like: T.MeshStandardMaterial, { glows = !!like.emissive.getHex(), coats = false } = {}) {
    const physical = like as T.MeshPhysicalMaterial, map = picture(this.image);
    const m = (this.material = coats || physical.clearcoat || physical.sheen || physical.iridescence ? new T.MeshPhysicalMaterial() : new T.MeshStandardMaterial());
    const { side, shadowSide, envMapIntensity, fog, toneMapped, dithering } = like;
    Object.assign(m, { name: "Palette", side, shadowSide, envMapIntensity, fog, toneMapped, dithering, vertexColors: true, roughness: 1, metalness: 1, roughnessMap: map, metalnessMap: map });
    if (m instanceof T.MeshPhysicalMaterial) {
      for (const [name, none] of Object.entries(lobes)) (m as unknown as Record<string, unknown>)[name] = (like as unknown as Record<string, unknown>)[name] ?? none;
      if (physical.specularColor) m.specularColor.copy(physical.specularColor);
      if (coats) Object.assign(m, { clearcoat: 1, clearcoatRoughness: 1, clearcoatMap: (m.clearcoatRoughnessMap = picture((this.coats = new Uint8Array(4 * SIDE * SIDE)), "Palette's coats")) });
    }
    if (!glows) return;
    this.glow = new Uint8Array(4 * SIDE * SIDE);
    m.emissive.set(0xffffff);
    m.emissiveIntensity = 0;
    m.emissiveMap = picture(this.glow, "Palette's glow");
    m.emissiveMap.colorSpace = T.SRGBColorSpace;
    m.emissiveMap.needsUpdate = true;
  }

  /** What each of the materials shines with now, relative to the brightest. */
  update() {
    const { shining, shone, glow } = this;
    let peak = 0, changed = false;
    for (let i = 0; i < shining.length; i++) {
      const { emissive: { r, g, b }, emissiveIntensity } = shining[i];
      for (const [k, part] of [r, g, b].entries()) {
        const value = part * emissiveIntensity;
        if (shone[3 * i + k] !== value) { shone[3 * i + k] = value; changed = true; }
        peak = Math.max(peak, value);
      }
    }
    if (!changed || !glow) return;
    this.material.emissiveIntensity = peak;
    for (let i = 0; i < shining.length; i++) {
      const [r, g, b] = [0, 1, 2].map((k) => (peak ? Math.round(255 * tint.setScalar(shone[3 * i + k] / peak).convertLinearToSRGB().r) : 0));
      fill(glow, i, r, g, b);
    }
    this.material.emissiveMap!.needsUpdate = true;
  }

  /** Where a material's numbers are, as texture coordinates. Undefined once the picture is full. */
  place(material: T.MeshStandardMaterial): [number, number] | undefined {
    const { roughness, metalness, clearcoat = 0, clearcoatRoughness = 0 } = material as T.MeshPhysicalMaterial, { coats } = this;
    const row = this.glow ? material.uuid : [roughness, metalness, ...(coats ? [clearcoat, clearcoatRoughness] : [])].map((part) => (part * 255 + 0.5) | 0).join();
    let i = this.rows.indexOf(row);
    if (i < 0) {
      if (this.rows.length === CELLS * CELLS) return;
      i = this.rows.push(row) - 1;
      if (this.glow) this.shining.push(material);
      fill(this.image, i, 255, roughness * 255 + 0.5, metalness * 255 + 0.5);
      this.material.roughnessMap!.needsUpdate = true;
      if (coats) {
        fill(coats, i, clearcoat * 255 + 0.5, clearcoatRoughness * 255 + 0.5, 0);
        (this.material as T.MeshPhysicalMaterial).clearcoatMap!.needsUpdate = true;
      }
    }
    return [((i % CELLS) + 0.5) / CELLS, (((i / CELLS) | 0) + 0.5) / CELLS];
  }
}

function picture(image: Uint8Array<ArrayBuffer>, name = "Palette") {
  const map = new T.DataTexture(image, SIDE, SIDE, T.RGBAFormat, T.UnsignedByteType);
  map.name = name;
  map.generateMipmaps = false;
  return map;
}

/** More than a texel of each, so that a renderer may keep the picture in another size. */
function fill(image: Uint8Array, i: number, r: number, g: number, b: number) {
  for (let y = 0; y < CELL; y++) for (let x = 0; x < CELL; x++)
    image.set([r, g, b, 255], 4 * ((i % CELLS) * CELL + x + SIDE * (((i / CELLS) | 0) * CELL + y)));
}

/** Colours of `count` vertices with a material's own in them, four 16 bit numbers each. `at`: where the first goes, or each. */
export function painted(to: Uint16Array, at: number | ((i: number) => number), count: number, { color, vertexColors }: T.MeshStandardMaterial, from?: T.BufferAttribute | T.InterleavedBufferAttribute) {
  const rgb = [color.r, color.g, color.b], own = vertexColors ? from : undefined;
  for (let i = 0; i < count; i++) {
    const o = typeof at === "number" ? at + i : at(i);
    if (o === NONE) continue;
    for (let k = 0; k < 3; k++) to[4 * o + k] = 65535 * Math.min(1, rgb[k] * (own ? own.getComponent(i, k) : 1)) + 0.5;
    to[4 * o + 3] = 65535;
  }
}

/** One level of detail of a mesh: where its corners begin, how many they are, and what it is off by. */
export type Level = { start: number; count: number; error: number };
/** `update`: of those that shine, before a picture in which one may have been switched. */
export type United = { mesh: T.Mesh; levels: Level[]; from: T.Mesh[]; update?: () => void };
const whole = ({ geometry: g }: T.Mesh): Level[] => [{ start: 0, count: (g.index ?? g.getAttribute("position")).count, error: 0 }];

/** Makes one of those meshes that have the same parent and can be one. They leave it for the new one. A level of what comes out holds
 *  that level of each, so its error is the largest of theirs. `shining`: those that shine too, by themselves; the caller calls
 *  `update` of what comes out. `together`: with those that do not, and lacquer with what has none. Its pixels then read a picture
 *  more for each of the two, which something small does not notice. */
export function unite(meshes: Iterable<T.Mesh>, levels: (mesh: T.Mesh) => Level[] | undefined = whole, { shining = false, together = false } = {}): United[] {
  const groups = new Map<T.Object3D, Map<string, T.Mesh[]>>(), out: United[] = [];
  for (const mesh of meshes) {
    const { parent, geometry: g, material } = mesh;
    if (!parent || mesh.children.length || Array.isArray(material) || (mesh as Partial<T.SkinnedMesh>).isSkinnedMesh || (mesh as Partial<T.InstancedMesh>).isInstancedMesh || (mesh as Partial<T.BatchedMesh>).isBatchedMesh) continue;
    const look = kind(material, shining, together);
    if (look === undefined || !mesh.visible || !g.getAttribute("normal") || Object.keys(g.morphAttributes).length || Object.keys(mesh.userData).some((name) => name.startsWith("threeRT"))) continue;
    const key = `${look} ${mesh.castShadow} ${mesh.receiveShadow} ${mesh.renderOrder} ${mesh.layers.mask}`, of = groups.get(parent) ?? new Map<string, T.Mesh[]>();
    groups.set(parent, of);
    of.set(key, [...(of.get(key) ?? []), mesh]);
  }
  for (const [parent, of] of groups) for (const from of of.values()) if (from.length > 1) {
    const parts = from.map((mesh) => ({ mesh, g: mesh.geometry as T.BufferGeometry, levels: levels(mesh) ?? whole(mesh), at: new Uint32Array(0) }));
    let count = 0, corners = 0;
    // Several meshes may each show a part of the same vertices: only those that are shown come along.
    for (const part of parts) {
      const { index } = part.g, place = (part.at = new Uint32Array(part.g.getAttribute("position").count).fill(NONE));
      for (const { start, count: many } of part.levels) for (let c = start; c < start + many; c++) { const v = index ? index.getX(c) : c; if (place[v] === NONE) place[v] = count++; }
    }
    const deep = Math.max(...parts.map((p) => p.levels.length)), at = (p: (typeof parts)[number], k: number) => p.levels[Math.min(k, p.levels.length - 1)];
    const chosen = Array.from({ length: deep }, (_, k): Level => {
      const start = corners;
      for (const p of parts) corners += at(p, k).count;
      return { start, count: corners - start, error: Math.max(...parts.map((p) => at(p, k).error)) };
    });
    const position = new Float32Array(3 * count), normal = new Float32Array(3 * count), color = new Uint16Array(4 * count), uv = new Float32Array(2 * count), index = count > 65535 ? new Uint32Array(corners) : new Uint16Array(corners);
    const { castShadow, receiveShadow, renderOrder, layers } = from[0], looks = from.map((mesh) => mesh.material as T.MeshPhysicalMaterial);
    const coats = new Set(looks.map(({ clearcoat = 0, clearcoatRoughness = 0 }) => (clearcoat ? `${clearcoat} ${clearcoatRoughness}` : "")));
    const palette = new Palette(looks[0], { glows: looks.some((m) => m.emissive.getHex()), coats: coats.size > 1 });
    for (const { mesh, g, at: place } of parts) {
      const p = g.getAttribute("position"), n = g.getAttribute("normal"), material = mesh.material as T.MeshStandardMaterial, cell = palette.place(material)!;
      if (mesh.matrixAutoUpdate) mesh.updateMatrix();
      turn.getNormalMatrix(mesh.matrix);
      for (let i = 0; i < p.count; i++) if (place[i] !== NONE) {
        point.fromBufferAttribute(p, i).applyMatrix4(mesh.matrix).toArray(position, 3 * place[i]);
        point.fromBufferAttribute(n, i).applyNormalMatrix(turn).toArray(normal, 3 * place[i]);
        uv.set(cell, 2 * place[i]);
      }
      painted(color, (i) => place[i], p.count, material, g.getAttribute("color"));
    }
    let to = 0;
    for (let k = 0; k < deep; k++) for (const p of parts) {
      // A mirrored part would be seen from inside.
      const { start, count: many } = at(p, k), own = p.g.index, mirrored = p.mesh.matrix.determinant() < 0;
      for (let i = 0; i < many; i++) { const c = start + (mirrored ? i + [0, 1, -1][i % 3] : i); index[to++] = p.at[own ? own.getX(c) : c]; }
    }
    const g = new T.BufferGeometry(), mesh = new T.Mesh(g, palette.material);
    for (const [name, array, size] of [["position", position, 3], ["normal", normal, 3], ["color", color, 4], ["uv", uv, 2]] as const) g.setAttribute(name, new T.BufferAttribute(array, size, array instanceof Uint16Array));
    g.setIndex(new T.BufferAttribute(index, 1));
    g.setDrawRange(0, chosen[0].count);
    g.computeBoundingSphere();
    g.computeBoundingBox();
    mesh.name = from.map((m) => m.name).join(" + ");
    Object.assign(mesh, { castShadow, receiveShadow, renderOrder });
    mesh.layers.mask = layers.mask;
    for (const old of from) old.removeFromParent();
    parent.add(mesh);
    const glows = !!palette.material.emissiveMap;
    if (glows) palette.update();
    out.push({ mesh, levels: chosen, from, ...(glows && { update: () => palette.update() }) });
  }
  return out;
}
const NONE = 0xffffffff, point = new T.Vector3(), turn = new T.Matrix3(), tint = new T.Color();
