// threert serve: a project in a folder, as ThreeRT for macOS plays it (macos/ThreeRT/Local.swift). The client starts
// this, reads what it prints and opens the package at the address it is told, again after every save.
//
// Each line for the client is a JSON object whose first key is "threert":
//
//   {"threert":"serving","url":"http://127.0.0.1:51234"}   the package is there once it is ready
//   {"threert":"ready","why":"Code changed"}               play it, or play it again
//   {"threert":"failed","error":"src/main.ts:3:9: …"}      it cannot be built. What was ready before stays
//
// What the project's own Vite prints comes between them. The end of stdin ends it, so it never outlives the client.
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { follow, serve, watchFile, type Site } from "./dev.ts";
import { loadManifest } from "./manifest.ts";

export type Said = { threert: "serving"; url: string } | { threert: "ready"; why: string } | { threert: "failed"; error: string };

/** Serves the project until the function it returns is called. */
export async function serveProject(project: string, say: (said: Said) => void): Promise<() => Promise<void>> {
  const out = mkdtempSync(join(tmpdir(), "threert-serve-"));
  const site: Site = { project, out, folders: [], without: [] };
  const server = await serve(site, 0);
  say({ threert: "serving", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });

  let stop: (() => Promise<void>) | undefined;
  const end = async () => { const running = stop; stop = undefined; await running?.(); };
  const start = async () => {
    await end();
    try { stop = await follow(site, loadManifest(project), true, (why, error) => say(error ? { threert: "failed", error } : { threert: "ready", why })); }
    catch (e) { say({ threert: "failed", error: (e as Error).message }); }
  };
  // A build takes what threert.json says at its start. Changes to it, and the end, wait for the one before them.
  let turn = start(), timer: NodeJS.Timeout | undefined;
  const manifest = watchFile(join(project, "threert.json"), () => {
    clearTimeout(timer);
    timer = setTimeout(() => { turn = turn.then(start); }, 120);
  });
  return async () => {
    clearTimeout(timer);
    manifest.close();
    await (turn = turn.then(end));
    server.closeAllConnections();
    server.close();
    rmSync(out, { recursive: true, force: true, maxRetries: 3 });
  };
}

/** The command: one line for each thing said, until stdin ends. */
export async function run(project: string) {
  const stop = await serveProject(project, said => console.log(JSON.stringify(said)));
  process.stdin.resume();
  await new Promise<void>(done => { process.stdin.once("end", done).once("error", () => done()); for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => done()); });
  await stop();
  process.exit(0);
}
