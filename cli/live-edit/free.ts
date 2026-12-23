// The camera with which the player looks around in the paused game. The game's own camera only stands there while a
// picture is drawn, so its lens, its layers and the steps of post-processing that ask it stay the same, and the game
// finds it where it left it.
import * as THREE from "three/webgpu";

/** Where one of the game's cameras stood in a picture. `lens`: its projection. */
export interface Stood { camera: THREE.Camera; world: ArrayLike<number>; lens: ArrayLike<number> }
/** Something with a value that a shader reads. */
export interface Input { value: any }

/** The numbers of a camera that games hand to their own shaders. */
function numbersOf(world: THREE.Matrix4, lens: THREE.Matrix4) {
  const back = world.clone().invert(), all = lens.clone().multiply(back);
  return { matrices: [world.clone(), back, lens.clone(), lens.clone().invert(), all, all.clone().invert()],
    vectors: [new THREE.Vector3().setFromMatrixPosition(world), new THREE.Vector3(0, 0, -1).transformDirection(world)] };
}
/** The same but for what sums in another order make of them. */
const close = (a: number[], b: number[]) => { const by = 1e-9 * Math.max(...b.map(Math.abs)); return a.every((v, i) => Math.abs(v - b[i]) <= by); };

export class FreeCamera {
  /** Where it stands and which way it looks. */
  readonly at = new THREE.Vector3();
  readonly turned = new THREE.Quaternion();
  /** For a camera without perspective, where coming closer changes nothing. */
  zoom = 1;
  private readonly from: Stood;
  private readonly up: THREE.Vector3;

  constructor(from: Stood) {
    this.from = { camera: from.camera, world: Array.from(from.world), lens: Array.from(from.lens) };
    new THREE.Matrix4().fromArray(this.from.world as number[]).decompose(this.at, this.turned, new THREE.Vector3());
    this.up = from.camera.up.clone().normalize();
  }

  /** Whether this one took over from there. A game can use one camera for several views. */
  is({ camera, world }: Pick<Stood, "camera" | "world">): boolean { return camera === this.from.camera && (this.from.world as number[]).every((v, i) => v === world[i]); }

  get world(): THREE.Matrix4 { return new THREE.Matrix4().compose(this.at, this.turned, new THREE.Vector3(1, 1, 1)); }
  private get flat() { return !!(this.from.camera as THREE.OrthographicCamera).isOrthographicCamera; }
  private axis(x: number, y: number, z: number) { return new THREE.Vector3(x, y, z).applyQuaternion(this.turned); }

  /** Goes around a point, by angles to the side and up. */
  turn(around: THREE.Vector3, side: number, rise: number) {
    // Straight up and straight down are as far as it goes: past them everything would be upside down.
    const angle = this.axis(0, 0, -1).angleTo(this.up), tilt = Math.min(angle - 0.02, Math.max(angle - Math.PI + 0.02, -rise));
    const by = new THREE.Quaternion().setFromAxisAngle(this.up, -side).multiply(new THREE.Quaternion().setFromAxisAngle(this.axis(1, 0, 0), tilt));
    this.turned.premultiply(by).normalize();
    this.at.sub(around).applyQuaternion(by).add(around);
  }

  /** Goes to the right, up and ahead, in the world's units. */
  move(right: number, up: number, ahead = 0) { this.at.add(this.axis(right, up, -ahead)); }

  /** Comes closer to a point, or goes away: the distance times `by`. The point stays where it is in the picture. */
  near(to: THREE.Vector3, by: number) {
    const way = this.at.clone().sub(to);
    if (this.flat) { way.projectOnPlane(this.axis(0, 0, 1)); this.zoom /= by; } else if (by < 1 && way.length() * by < (this.from.camera as THREE.PerspectiveCamera).near * 2) return;
    this.at.addScaledVector(way, by - 1);
  }

  /** Games copy where their camera stands into their own shaders: for clouds, water, outlines, shadows in screen space.
   *  Gives those the place of this one. Returns what takes that back. */
  tell(inputs: Iterable<Input>): () => void {
    const matrix = (from: ArrayLike<number>) => new THREE.Matrix4().fromArray(from as number[]), lens = matrix(this.from.lens), was = numbersOf(matrix(this.from.world), lens);
    const now = numbersOf(this.world, this.zoom === 1 ? lens : new THREE.Matrix4().makeScale(this.zoom, this.zoom, 1).multiply(lens)), back: (() => void)[] = [];
    // One that stands at the origin has the numbers that anything has before it is set.
    const plain = close(was.matrices[0].elements, new THREE.Matrix4().elements), known = plain ? [2, 3] : [0, 1, 2, 3, 4, 5];
    for (const { value } of inputs) {
      const from = value?.isMatrix4 ? was.matrices : value?.isVector3 ? was.vectors : undefined;
      if (!from) continue;
      const own = value.toArray() as number[], i = from.findIndex((f, i) => (from === was.vectors ? !plain : known.includes(i)) && close(own, f.toArray()));
      if (i < 0) continue;
      value.copy(from === was.matrices ? now.matrices[i] : now.vectors[i]);
      back.push(() => value.fromArray(own));
    }
    return () => { for (const undo of back.reverse()) undo(); };
  }

  /** The lens, with the zoom. */
  private through(camera: THREE.Camera) {
    const { projectionMatrix: m, projectionMatrixInverse: back } = camera;
    if (this.zoom === 1) return;
    m.premultiply(new THREE.Matrix4().makeScale(this.zoom, this.zoom, 1));
    back.copy(m).invert();
  }

  /** Makes a camera of the tool's own stand here. */
  place(camera: THREE.Camera) {
    camera.matrixWorld.copy(camera.matrix.copy(this.world));
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    this.through(camera);
  }

  /** Makes the game's camera stand here. What the game has fixed to it, such as the tool in the player's hand, stays where
   *  it is in the world, and a sky goes along. `skies`: those of the scene. Returns what takes that back, but for the
   *  camera's own place. */
  put(skies: Iterable<THREE.Object3D> = []): () => void {
    const { camera } = this.from, { matrixAutoUpdate } = camera, lens = [camera.projectionMatrix, camera.projectionMatrixInverse].map(m => ({ m, was: m.clone() }));
    camera.updateWorldMatrix(true, false);
    const { world } = this, way = this.at.clone().sub(new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)), sky = new Set(skies);
    const children = [...new Set([...camera.children, ...sky])].map(o => {
      const { matrixAutoUpdate } = o;
      o.updateWorldMatrix(true, false);
      const was = o.matrix.clone(), stands = o.matrixWorld.clone();
      if (sky.has(o)) stands.premultiply(new THREE.Matrix4().makeTranslation(way));
      o.matrixAutoUpdate = false;
      o.matrix.copy(o.parent === camera ? world : o.parent?.matrixWorld ?? new THREE.Matrix4()).invert().multiply(stands);
      o.matrixWorldNeedsUpdate = true;
      return () => { o.matrixAutoUpdate = matrixAutoUpdate; o.matrix.copy(was); o.matrixWorldNeedsUpdate = true; };
    });
    camera.matrix.copy(world);
    if (camera.parent) camera.matrix.premultiply(camera.parent.matrixWorld.clone().invert());
    camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
    camera.matrixAutoUpdate = false;
    camera.matrixWorldNeedsUpdate = true;
    camera.matrixWorld.copy(world);
    camera.matrixWorldInverse.copy(world).invert();
    this.through(camera);
    return () => {
      camera.matrixAutoUpdate = matrixAutoUpdate;
      camera.matrixWorldNeedsUpdate = true;
      for (const undo of children) undo();
      for (const { m, was } of lens) m.copy(was);
    };
  }
}
