// What is in a picture that the game uses as a texture.
import type * as THREE from "three/webgpu";

export interface Pixels { version: number; width: number; height: number; /** RGBA. Absent: it can't be read. */ data?: ArrayLike<number>; /** The number that stands for 1. */ most: number }

/** Larger pictures are read at this size. */
const SMALL = 256;
const known = new WeakMap<THREE.Texture, Pixels>();

export function readPixels(texture: THREE.Texture): Pixels {
  const old = known.get(texture), image = texture.image as any, { version } = texture;
  if (old?.version === version) return old;
  let { width = 0, height = 0, data } = image ?? {}, most = data instanceof Float32Array ? 1 : 255;
  try {
    if (!data && width && height && !(texture as THREE.CompressedTexture).isCompressedTexture) {
      width = Math.min(SMALL, width); height = Math.min(SMALL, height);
      const pen = new OffscreenCanvas(width, height).getContext("2d")!;
      pen.drawImage(image, 0, 0, width, height);
      data = pen.getImageData(0, 0, width, height).data;
    }
  } catch { data = undefined; }
  // Other kinds of numbers, and pictures that can't be read, count as whole.
  if (data?.length !== width * height * 4 || !(data instanceof Float32Array || data instanceof Uint8Array || data instanceof Uint8ClampedArray)) data = undefined;
  const out = { version, width, height, data, most };
  // A picture that is still on its way has no size yet.
  if (width) known.set(texture, out);
  return out;
}
