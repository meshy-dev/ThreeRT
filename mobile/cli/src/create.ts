// threert create <dir> [--template default|game]: a new project from a template.
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { bold, cyan, done, fail } from "./log.ts";
import { cli, repo } from "./paths.ts";

export function create(dir: string, template = "default") {
  const src = [repo ? join(repo, "mobile", "templates", template) : "", join(cli, "templates", template)].find((d) => d && existsSync(d));
  if (!src) fail(`no template "${template}" (default, game)`);
  const dest = resolve(dir);
  if (existsSync(dest)) fail(`${dest} exists`);
  // (relative to the template: an installed CLI itself lives under node_modules)
  cpSync(src, dest, { recursive: true, filter: (p) => !/(^|[/\\])(node_modules|build)([/\\]|$)/.test(relative(src, p)) });
  const name = basename(dest);
  const id = `com.example.${name.toLowerCase().replace(/[^a-z0-9]+/g, "")}`;
  const cfg = JSON.parse(readFileSync(join(dest, "threert.json"), "utf8"));
  writeFileSync(join(dest, "threert.json"), JSON.stringify({ ...cfg, name, id }, null, 2) + "\n");
  const pkg = JSON.parse(readFileSync(join(dest, "package.json"), "utf8"));
  writeFileSync(join(dest, "package.json"), JSON.stringify({ ...pkg, name }, null, 2) + "\n");
  done(`${bold(name)} created`, dest);
  console.log(`\n  cd ${dir}\n  npm install\n  ${cyan("npx threert dev")}        scan the QR code with your phone\n  ${cyan("npx threert run ios")}    or android\n`);
}
