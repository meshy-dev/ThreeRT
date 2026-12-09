// Builds site/media/desktop: the macOS desktop launch film and the pictures of the desktop apps, for the landing
// page's #desktop section and the desktop docs (docs/desktop/).
//   bun site/tools/desktop.ts --film <dir> --examples <dir>
//     --film      the launch film's web render: threert-macos-1080.mp4, threert-macos-720.mp4 and poster.png (H.264
//                 with its music, 45.7 s; rendered outside this repository)
//     --examples  a checkout of github.com/threert/examples (its docs/*.jpg: the apps' own renders)
// -> site/media/desktop/film-1080.mp4, film-720.mp4   copied as they are (each must stay under the 25 MiB a file
//                                                     that Workers static assets take; build.ts checks)
//    site/media/desktop/poster.webp, poster-960.webp   what shows until the film plays
//    site/media/desktop/{pets,icons,saver}.webp         the three cards: frames of the film (the real desktop)
//    site/media/desktop/arrive.webp                     the docs' picture of Arrive (a frame of the film's opening)
//    site/media/desktop/{helmet,ferris,pocketling}.webp the docs’ pictures of the pets, from the examples
// Needs ffmpeg on PATH. Frames are taken at fixed times of the film: re-check them when the film changes.
import { $ } from "bun";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";

const site = resolve(import.meta.dir, "..");
const media = join(site, "media/desktop");
const args = process.argv.slice(2);
const opt = (k: string) => (args.includes(k) ? resolve(args[args.indexOf(k) + 1]) : null);
const film = opt("--film"), examples = opt("--examples");
if (!film || !examples) {
  console.error("usage: bun site/tools/desktop.ts --film <dir with threert-macos-1080.mp4> --examples <threert/examples checkout>");
  process.exit(1);
}
const MAX_FILE = 25 * 1024 * 1024;
mkdirSync(media, { recursive: true });

// 1. The film, as rendered.
for (const [from, to] of [["threert-macos-1080.mp4", "film-1080.mp4"], ["threert-macos-720.mp4", "film-720.mp4"]]) {
  const src = join(film, from);
  if (!existsSync(src)) throw new Error(`missing ${src}`);
  if (statSync(src).size > MAX_FILE) throw new Error(`${from} is ${(statSync(src).size / 1048576).toFixed(1)} MiB: re-encode it under 25 MiB`);
  copyFileSync(src, join(media, to));
}
await sharp(join(film, "poster.png")).webp({ quality: 84, effort: 6 }).toFile(join(media, "poster.webp"));
await sharp(join(film, "poster.png")).resize(960).webp({ quality: 82, effort: 6 }).toFile(join(media, "poster-960.webp"));

// 2. Frames of the film. Its desktop shots sit in a 1528 × 992 inset of the 1920 × 1080 frame; the close-ups fill it.
// Each crop keeps clear of the film's captions.
const tmp = mkdtempSync(join(tmpdir(), "threert-desktop-"));
const frame = async (t: number) => {
  const png = join(tmp, `${t}.png`);
  await $`ffmpeg -v error -y -ss ${t} -i ${join(film, "threert-macos-1080.mp4")} -frames:v 1 ${png}`;
  return png;
};
const crops: [string, number, { left: number; top: number; width: number; height: number }][] = [
  ["pets", 7, { left: 620, top: 50, width: 1300, height: 975 }],         // Pocketling and Ferris, close
  ["icons", 24, { left: 300, top: 44, width: 1323, height: 992 }],       // Icon Remix: the heap blown up (Blast)
  ["saver", 31.5, { left: 470, top: 40, width: 1008, height: 756 }],     // Lamella, the film stirred by the pointer
  ["arrive", 3, { left: 196, top: 44, width: 1528, height: 992 }],       // Arrive: the ray's triangle over the desktop
];
for (const [name, t, box] of crops) {
  await sharp(await frame(t)).extract(box).resize(Math.min(960, box.width)).webp({ quality: 82, effort: 6 }).toFile(join(media, `${name}.webp`));
}
rmSync(tmp, { recursive: true, force: true });

// 3. The examples' own pictures (their README's), for the docs.
for (const name of ["helmet", "ferris", "pocketling"]) {
  await sharp(join(examples, "docs", `${name}.jpg`)).webp({ quality: 86, effort: 6 }).toFile(join(media, `${name}.webp`));
}
console.log(`-> ${media}`);
