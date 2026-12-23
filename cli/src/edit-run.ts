// The parts of threert edit that start the desktop host: playing with the editor, and pictures.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Args } from "../threert.ts";
import { REPO } from "./bundle.ts";
import { buildLive, ensureHost } from "./edit-build.ts";
import { noteWriter } from "./edit-llm.ts";
import { Session, type Timing } from "./edit-play.ts";
import { Preview } from "./edit-preview.ts";

/** A host that has been built already: the project's own, or the one in this repository. */
const hostOf = (project: string) => [process.env.THREERT_HYBRID_HOST, join(project, ".threert/desktop/threert-hybrid"), join(REPO, "out/host/threert-hybrid")].find(p => p && existsSync(p));

export async function playGame(args: Args, project: string) {
  const str = (key: string) => { const v = args.flags.get(key); return typeof v === "string" ? v : undefined; };
  const out = str("out") && resolve(str("out")!);
  const build = await buildLive({ project, out, entry: str("entry"), html: str("html"), assets: str("assets"), binary: out ? undefined : hostOf(project) });
  await ensureHost(build, project);
  const writer = noteWriter({ model: str("model"), effort: str("effort") }), session = new Session(build, writer);
  session.on("timing", (t: Timing) => console.log(`“${t.note}” on screen after ${(t.frame / 1000).toFixed(1)} s (model ${((t.reply - (t.described ?? 0)) / 1000).toFixed(1)} s${t.repaired ? ", asked twice" : ""})`));
  session.on("noted", (n: { error?: string }) => { if (n.error) console.log("Note failed: " + n.error); });
  await session.start(["--window"], { echo: true });
  console.log("Press ` (or click “Pause and edit”), click an object, write a note. Edits are kept in " + session.store.folder);
  const code = await session.exit;
  writer.close();
  if (code) throw new Error(`The game ended with code ${code}`);
}

export async function preview(project: string, glb: Uint8Array, png: string, up: number[] | undefined, turn: number) {
  const host = hostOf(project);
  if (!host) throw new Error("A preview needs the native desktop host. Run threert edit play once to build it.");
  const p = new Preview(host, join(project, ".threert", "edit", "preview"));
  await p.start("800x600");
  try { await p.shoot(glb, png, { up, turn }); } finally { await p.close(); }
}
