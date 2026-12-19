// Page assets outside the module graph. A declared classic script is only
// eligible for a classic script element. It is never a module import.
import { createHash } from "node:crypto";
import { parse } from "acorn";
import { simple } from "acorn-walk";
import { validPageFile, type PageFile, type PageFileKind } from "../catalog/manifest.ts";

export type PageFiles = Record<string, { kind: PageFileKind; sha256: string }>;

export async function pinPageFiles(base: URL, paths: PageFile[] | undefined,
    read: (url: string) => Promise<Uint8Array>): Promise<PageFiles | undefined> {
  if (!paths?.length) return;
  if (paths.length > 32 || new Set(paths.map(f => f.path)).size !== paths.length) throw Error("Invalid page file list");
  const files: PageFiles = Object.create(null);
  let total = 0;
  for (let i = 0; i < paths.length; i += 4) {
    const entries = await Promise.all(paths.slice(i, i + 4).map(async file => {
      const { path, kind } = file;
      if (!validPageFile(file) || new URL(path, base).href !== base.href + path) throw Error("Invalid page file " + path);
      const bytes = await read(new URL(path, base).href);
      if ((total += bytes.byteLength) > 16 << 20) throw Error("Page files too large");
      if (kind === "script" || kind === "worker") {
        const ast = parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
          ecmaVersion: "latest", sourceType: kind === "worker" ? "module" : "script",
        });
        const detached = () => { throw Error("Bundle the imports of " + path); };
        simple(ast, {
          ImportDeclaration: detached, ImportExpression: detached,
          ExportAllDeclaration: detached, ExportNamedDeclaration(n) { if (n.source) detached(); },
          Identifier(n) { if (n.name === "importScripts") detached(); },
        });
      }
      return { path, kind, sha256: createHash("sha256").update(bytes).digest("hex") };
    }));
    for (const {path, kind, sha256} of entries) files[path] = {kind, sha256};
  }
  return files;
}
