// What a coarser level looks like: the mean of what it stands for. A corner of it is one corner of the finest mesh, and
// that may be the bright top of a moulding or its dark underside. Taken alone, a column with rings gets spots. So the
// colour and the light around it are added up, as in the smaller levels of a texture: on a grid as fine as the level, and
// apart for the six ways that a surface can face.
const SIDEWAYS = 0.1;

export type Means = {
  /** Fills `out` with the mean around a place, of what faces somewhat as it does. False: there is nothing. */
  at(x: number, y: number, z: number, nx: number, ny: number, nz: number, size: number, out: Float64Array): boolean;
};

/** `add` adds the `width` numbers of a corner times a weight to a list, from a place in it on. Whoever asks for sizes in
 *  order, and for few of them, has each grid made once: only the last is kept. */
export function means(position: Float32Array, normal: Float32Array, index: ArrayLike<number>, width: number, add: (corner: number, weight: number, to: Float32Array, at: number) => void): Means {
  const wide = width + 1;
  let size = 0, slots = new Int32Array(), keys = new Int32Array(), sums = new Float32Array(), used = 0, mask = 0;
  const find = (x: number, y: number, z: number, face: number) => {
    let slot = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791) ^ Math.imul(face + 1, 2654435)) >>> 0;
    for (slot = (slot ^ (slot >>> 15)) & mask; slots[slot] >= 0; slot = (slot + 1) & mask) {
      const k = 4 * slots[slot];
      if (keys[k] === x && keys[k + 1] === y && keys[k + 2] === z && keys[k + 3] === face) break;
    }
    return slot;
  };
  const grid = (cell: number) => {
    size = cell;
    // At most three ways for each corner, and hardly ever more than one and a half.
    let room = 1024;
    while (room < index.length) room *= 2;
    mask = 2 * room - 1;
    slots = new Int32Array(2 * room).fill(-1);
    keys = new Int32Array(4 * 1024);
    sums = new Float32Array(wide * 1024);
    used = 0;
    for (let t = 0; t < index.length; t += 3) {
      const [a, b, c] = [3 * index[t], 3 * index[t + 1], 3 * index[t + 2]];
      const ux = position[b] - position[a], uy = position[b + 1] - position[a + 1], uz = position[b + 2] - position[a + 2], vx = position[c] - position[a], vy = position[c + 1] - position[a + 1], vz = position[c + 2] - position[a + 2];
      // No more than what there is of it in one square.
      const area = Math.min(cell * cell, Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 6) + 1e-9;
      for (let k = 0; k < 3; k++) {
        const v = 3 * index[t + k], x = Math.floor(position[v] / cell), y = Math.floor(position[v + 1] / cell), z = Math.floor(position[v + 2] / cell);
        for (let e = 0; e < 3; e++) {
          const much = normal[v + e] * normal[v + e];
          if (much < SIDEWAYS) continue;
          const face = 2 * e + Number(normal[v + e] < 0);
          let slot = find(x, y, z, face);
          if (slots[slot] < 0) {
            if (4 * (used + 1) > keys.length) { const k = new Int32Array(2 * keys.length), s = new Float32Array(2 * sums.length); k.set(keys); s.set(sums); keys = k; sums = s; }
            if (2 * used > mask) { mask = 2 * mask + 1; slots = new Int32Array(mask + 1).fill(-1); for (let n = 0; n < used; n++) slots[find(keys[4 * n], keys[4 * n + 1], keys[4 * n + 2], keys[4 * n + 3])] = n; slot = find(x, y, z, face); }
            keys.set([x, y, z, face], 4 * used);
            slots[slot] = used++;
          }
          const o = wide * slots[slot];
          sums[o + width] += area * much;
          add(index[t + k], area * much, sums, o);
        }
      }
    }
  };
  return {
    at(x, y, z, nx, ny, nz, cell, out) {
      if (cell !== size) grid(cell);
      const n = [nx, ny, nz], fx = x / cell - 0.5, fy = y / cell - 0.5, fz = z / cell - 0.5, ix = Math.floor(fx), iy = Math.floor(fy), iz = Math.floor(fz);
      let weight = 0;
      out.fill(0);
      for (let corner = 0; corner < 8; corner++) {
        const i = corner & 1, j = (corner >> 1) & 1, k = corner >> 2, share = Math.abs(1 - i - (fx - ix)) * Math.abs(1 - j - (fy - iy)) * Math.abs(1 - k - (fz - iz));
        if (share < 1e-3) continue;
        for (let e = 0; e < 3; e++) {
          const much = n[e] * n[e] * share;
          if (n[e] * n[e] < SIDEWAYS) continue;
          const at = slots[find(ix + i, iy + j, iz + k, 2 * e + Number(n[e] < 0))];
          if (at < 0) continue;
          const o = wide * at;
          weight += much * sums[o + width];
          for (let c = 0; c < width; c++) out[c] += much * sums[o + c];
        }
      }
      if (!(weight > 0)) return false;
      for (let c = 0; c < width; c++) out[c] /= weight;
      return true;
    },
  };
}
