// Compare the last frame of a camera strafe in neon-reflections with the same pose
// after 256 frames of accumulation. The adjacent held frame measures the stationary noise floor.
//   THREERT_BIN=/path/to/threert-render node tools/bench-specular-sparkle.ts
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { bundleGame } from "./bundle-game.ts";
import { rendererBin, repoRoot, requireGpuLock } from "./lib/bench.ts";
import { startLive } from "./lib/live.ts";

const out = join(repoRoot, "out/bench-specular-sparkle");
mkdirSync(out, { recursive: true });
const bundle = join(out, "neon-reflections.js");
await bundleGame(join(repoRoot, "scenes/neon-reflections.ts"), bundle);
requireGpuLock("bench-specular-sparkle");

const width = 640;
const height = 360;
const tan = Math.tan(40 * Math.PI / 360);
const live = startLive({ label: "neon-reflections", bin: rendererBin, assets: repoRoot, bundles: out, presets: join(repoRoot, "presets") }, bundle, {
  width, height, scale: "1", args: ["--reconstruction", "builtin"],
  env: { THREERT_NO_GRAIN: "1", THREERT_MOTION_BLUR: "0,5,30" },
});
void live.firstFrame.catch(() => {});

const target = [0.2, 0.9, -0.6];
const at = (step: number) => ({ cmd: "camera", pos: [0.3 + step * 0.10, 1.5, 5.6], target, tan });
const moving = join(out, "moving.png");
const settled = join(out, "settled.png");
const held = join(out, "held.png");

async function snapshot(command: object, path: string) {
  live.send({ ...command, snapshot: path });
  await live.wait(line => line.includes(`snapshot ${path} at history`), 60_000);
}

try {
  live.send({ cmd: "lockstep", dt: 1 / 60 });
  live.send({ ...at(0), frames: 96 });
  for (let i = 1; i < 12; i++) live.send({ ...at(i), frames: 1 });
  await snapshot({ ...at(12), frames: 1 }, moving);
  await snapshot({ cmd: "frames", n: 256 }, settled);
  await snapshot({ cmd: "frames", n: 1 }, held);
} finally {
  if (live.p.exitCode === null && live.p.signalCode === null) await live.quit();
}

async function grey(path: string) {
  const { data, info } = await sharp(path).greyscale().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== width || info.height !== height || info.channels !== 1) {
    throw new Error(`Unexpected snapshot dimensions for ${path}`);
  }
  return data;
}
const reference = await grey(settled);
function compare(pixels: Buffer) {
  let brightPixels = 0;
  let darkPixels = 0;
  let peakExcess = 0;
  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      let low = 255;
      let high = 0;
      // Allow a two-pixel shift in the reference to avoid counting subpixel AA at edges as a bright outlier.
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const value = reference[(y + dy) * width + x + dx];
          low = Math.min(low, value);
          high = Math.max(high, value);
        }
      }
      const value = pixels[y * width + x];
      const excess = value - high;
      if (excess >= 24) brightPixels++;
      if (low - value >= 24) darkPixels++;
      peakExcess = Math.max(peakExcess, excess);
    }
  }
  return { brightPixels, darkPixels, peakExcess };
}

console.log(JSON.stringify({ moving: compare(await grey(moving)), held: compare(await grey(held)) }, null, 2));
