// The parts of threert edit that start the desktop host: playing with the editor, and pictures.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Args } from "../threert.ts";
import { REPO } from "./bundle.ts";
import { buildLive, buildLivePage, ensureHost, needsPage } from "./edit-build.ts";
import { noteWriter } from "./edit-llm.ts";
import { Session, type Timing } from "./edit-play.ts";
import { Preview } from "./edit-preview.ts";

/** A host that has been built already: the project's own, or the one in this repository. */
const hostOf = (project: string) => [process.env.THREERT_HYBRID_HOST, join(project, ".threert/desktop/threert-hybrid"), join(REPO, "out/host/threert-hybrid")].find(p => p && existsSync(p));

export async function playGame(args: Args, project: string) {
  const str = (key: string) => { const v = args.flags.get(key); return typeof v === "string" ? v : undefined; };
  const out = str("out") && resolve(str("out")!), web = args.flags.has("web") || !str("entry") && (!existsSync(join(project, "threert.json")) || await needsPage(project));
  if (web) return playPage(args, project);
  const build = await buildLive({ project, out, entry: str("entry"), html: str("html"), assets: str("assets"), binary: out ? undefined : hostOf(project) });
  await ensureHost(build, project);
  const writer = noteWriter({ model: str("model"), effort: str("effort") }), session = new Session(build, writer);
  report(session);
  await session.start(["--window"], { echo: true });
  console.log("Press ` (or click “Pause and edit”), click an object, write a note. Edits are kept in " + session.store.folder);
  const code = await session.exit;
  writer.close();
  if (code) throw new Error(`The game ended with code ${code}`);
}

function report(session: Session) {
  session.on("timing", (t: Timing) => console.log(`“${t.note}” on screen after ${(t.frame / 1000).toFixed(1)} s (model ${((t.reply - (t.described ?? 0)) / 1000).toFixed(1)} s${t.repaired ? ", asked twice" : ""})`));
  session.on("noted", (n: { error?: string }) => { if (n.error) console.log("Note failed: " + n.error); });
}

/** Plays the game in a browser's page: one with WebGLRenderer or Vite, or any game that has no threert.json. */
async function playPage(args: Args, project: string) {
  const str = (key: string) => { const v = args.flags.get(key); return typeof v === "string" ? v : undefined; };
  const build = await buildLivePage({ project, out: str("out") && resolve(str("out")!), entry: str("entry"), html: str("html"), assets: str("assets") });
  const writer = noteWriter({ model: str("model"), effort: str("effort") }), session = new Session(build, writer), port = str("port");
  report(session);
  const url = await session.serve({ port: port ? Number(port) : undefined });
  console.log(`The game is at ${url}\nPress \` (or click “Pause and edit”), click an object, write a note. Edits are kept in ${session.store.folder}. Ctrl-C ends this.`);
  if (!args.flags.has("no-open")) {
    const [command, ...before] = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
    spawn(command, [...before, url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }
  await new Promise<void>(done => { for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, done); });
  session.stop();
  writer.close();
}

export async function preview(project: string, glb: Uint8Array, png: string, up: number[] | undefined, turn: number) {
  const host = hostOf(project);
  if (!host) throw new Error("A preview needs the native desktop host. Run threert edit play once to build it.");
  const p = new Preview(host, join(project, ".threert", "edit", "preview"));
  await p.start("800x600");
  try { await p.shoot(glb, png, { up, turn }); } finally { await p.close(); }
}
