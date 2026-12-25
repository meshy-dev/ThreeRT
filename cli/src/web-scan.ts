// What a game's own scripts say about it: which renderer it makes and which physics it imports.
import { transform, type Loader } from "esbuild";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

export type Renderer = "webgl" | "webgpu";
/** "three/webgpu" alone is a hint: a page may take only a helper from there. */
export type Evidence = ("WebGPURenderer" | "WebGLRenderer" | "three/webgpu")[];

/** Rapier's packages by name or on a CDN, but not the files inside one. */
export const RAPIER = /^(?:https?:\/\/.*\/)?@dimforge\/rapier[23]d[\w-]*(?:@[^/]*)?(?:\/\+esm)?$/;
export const isCode = (file: string) => /\.([cm]?[jt]sx?|vue|svelte|html)$/.test(file);
export const loaderOf = (file: string) => (/\.[cm]?([jt]sx?)$/.exec(file)?.[1] ?? "js") as Loader;

export async function evidence(code: string, loader: Loader = "js"): Promise<Evidence> {
  if (!/WebG(PU|L)Renderer|three\/webgpu/.test(code)) return [];
  // Without comments and types, which may name a renderer that the game doesn't use.
  try { code = (await transform(code, { loader, jsx: "preserve", logLevel: "silent" })).code; } catch { /* read it as it is */ }
  const found = [
    ...code.matchAll(/\b(?:new|extends)\s+(?:[\w$]+\s*\.\s*)*(WebG(?:PU|L)Renderer)\b/g),
    ...code.matchAll(/\{[^{}]*\b(WebG(?:PU|L)Renderer)\b[^{}]*\}\s*(?:from\b|=(?!=))/g),
    ...code.matchAll(/["'](three\/webgpu)["']/g),
  ].map(m => m[1] as Evidence[number]);
  return [...new Set(found)];
}

/** A game with both, one as a fallback, has three/webgpu in its page either way. */
export function rendererOf(all: Evidence[]): Renderer {
  const found = new Set(all.flat());
  return found.has("WebGPURenderer") || (found.has("three/webgpu") && !found.has("WebGLRenderer")) ? "webgpu" : "webgl";
}

const LIBRARY = /^three(\.(module|core|cjs|webgpu|webgpu\.nodes|tsl|r?\d+))*(\.min)?\.c?js$/;
/** three.js itself and no game that has it inside: a library gives its REVISION away, a finished bundle doesn't. Games
 *  have scripts called three.js too. */
export const isThree = (file: string, code: string) => LIBRARY.test(basename(file)) && (basename(file) !== "three.js" || /\bREVISION\s*[:=]\s*["']/.test(code)) ||
  /__THREE(_DEVTOOLS)?__/.test(code) && /\bexport\s*\{[^}]*\bREVISION\b|[\w$]\.REVISION\s*=/.test(code);
export const isThreeURL = (url: string) => LIBRARY.test(basename(url.split(/(?:\/\+esm)?(?:[?#]|$)/, 1)[0])) || /\/three(@[^/?#]*)?(\/webgpu)?(\/\+esm|\/)?([?#]|$)/.test(url);

/** The version in a CDN address or in the text of a copy, whose REVISION is the middle number of the package's version. */
export function versionIn(url: string, code = ""): string | undefined {
  const named = /\bthree@v?(\d+\.\d+(?:\.\d+)?)/.exec(url)?.[1], revision = /three(?:\.js|js)\/(?:r|0\.)(\d+)/.exec(url)?.[1];
  if (named || revision) return named ?? `0.${revision}`;
  const plain = /\bREVISION\s*=\s*["'](\d+)/.exec(code)?.[1];
  if (plain) return `0.${plain}`;
  const name = /\brevision\s*:\s*([\w$]+)/.exec(code)?.[1];
  const value = name && new RegExp(`(?:^|[^\\w$])${name.replaceAll("$", "\\$")}\\s*=\\s*["'](\\d+)`).exec(code)?.[1];
  return value ? `0.${value}` : undefined;
}

/** The version of the package that a file belongs to. */
export function packageVersion(file: string): string | undefined {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const { name, version } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string };
    if (name === "three") return version;
    if (name) return;
  }
}

export const isScript = (file: string) => /^\.[cm]?[jt]sx?$/.test(extname(file));
