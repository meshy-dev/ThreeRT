// The other way to do it: an agent that works with the command line, looks at what it did and tries again.
import { spawn } from "node:child_process";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LimitError } from "../../src/edit-claude.ts";
import { describe } from "../../src/edit-describe.ts";
import type { Style } from "../../src/edit-llm.ts";
import { writeStep } from "../../src/edit-describe.ts";
import type { Plan, Step } from "../../src/edit-plan.ts";
import { project, type Case } from "./cases.ts";

const REPO = resolve(import.meta.dirname, "../../.."), SCHEMA = { type: "object", properties: { said: { type: "string" }, cannot: { type: "string" } }, required: ["said"], additionalProperties: false };

const system = (flags: string, name: string, eyes: boolean) => `A player has paused a game, clicked an object and written a note about it. Change that object's 3D model the way the note asks, with the command ./threert edit, which you run with Bash from the current folder. Run nothing else.

  ./threert edit ops                       all operations with their values and ranges
  ./threert edit show ${name}              the object's parts, sizes, materials and edits
  ./threert edit apply ${name} --step '{"op":"flatten","where":"top","amount":0.9}' ${flags}
  ./threert edit apply ${name} --plan - ${flags} <<< '{"add":[...],"change":[{"step":"cover1","amount":0.4}],"remove":["flatten1"]}'
  ./threert edit undo ${name}
${eyes ? `  ./threert edit preview ${name} --out look.png    a picture; look at it with Read before you finish
` : ""}
Always pass those flags to apply: they name the clicked copy and spot. "where":"click" is the clicked spot.
The player waits, so be quick. Change nothing the note does not ask for, and never ask back. When the note asks for something these operations can't do (how the game behaves, movement, sound, animation, text, new objects), do the rest of it, change nothing for that, and say in "cannot" what you could not do, in one short sentence. Otherwise leave "cannot" out.`;

export async function askAgent(c: Case, kind: "cli" | "cli-eyes", style: Style): Promise<{ plan?: Plan; steps?: Step[]; error?: string; ms: number; first?: number; output?: number; input?: number; refused?: string }> {
  const store = project(c.note.given ?? ""), dir = store.project, name = c.key.replace(/^.*\/|\.glb$/g, ""), v = (a?: number[]) => a!.join(","), before = store.get(c.key);
  writeFileSync(join(dir, "threert"), `#!/bin/sh\nexec "${process.execPath}" "${join(REPO, "cli/threert.ts")}" "$@"\n`, { mode: 0o755 });
  const flags = `--copy '${c.clicked.copy}' --at=${v(c.place.at)} --facing=${v(c.place.facing)}`, eyes = kind === "cli-eyes";
  const args = ["-p", "--model", style.model, "--effort", style.effort, "--output-format", "stream-json", "--verbose", "--json-schema", JSON.stringify(SCHEMA), "--system-prompt", system(flags, name, eyes),
    "--tools", eyes ? "Bash,Read" : "Bash", "--allowedTools", "Bash(./threert edit:*)", ...(eyes ? ["Read"] : []), "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--input-format", "stream-json"];
  const child = spawn("claude", args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, THREERT_HYBRID_HOST: join(REPO, "out/host/threert-hybrid") } });
  await new Promise(r => setTimeout(r, 2500));
  const text = describe({ name, source: store.source(c.key).model, steps: before.steps, place: c.place, clicked: c.clicked }), from = Date.now(), file = store.file(c.key), old = existsSync(file) ? statSync(file).mtimeMs : 0;
  child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: `${text}\nNote: ${c.note.note}` } }) + "\n");
  let first: number | undefined, rest = "", resets: number | undefined, tries = 0;
  const look = setInterval(() => { if (first === undefined && existsSync(file) && statSync(file).mtimeMs !== old) first = Date.now() - from; }, 50);
  const result = await new Promise<any>(done => {
    const timer = setTimeout(() => done({ is_error: true, result: "no answer within 180 seconds" }), 180000);
    const end = (r: any) => { clearTimeout(timer); done(r); };
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      const lines = (rest + d).split("\n");
      rest = lines.pop()!;
      for (const l of lines) if (l.trim()) {
        const m = JSON.parse(l);
        if (m.type === "rate_limit_event" && m.rate_limit_info?.status === "rejected") resets = m.rate_limit_info.resetsAt;
        if (m.type === "assistant") tries += m.message.content.filter((b: any) => b.type === "tool_use" && b.name === "Bash").length;
        if (m.type === "result") end(m);
      }
    });
    child.stderr.resume();
    child.on("exit", () => end({ is_error: true, result: "the agent stopped" }));
  });
  clearInterval(look);
  child.kill();
  const ms = Date.now() - from, now = store.get(c.key).steps;
  try {
    if (result.is_error && (resets || /limit/i.test(String(result.result)))) throw new LimitError(String(result.result), resets);
    if (result.is_error) return { error: String(result.result), ms, first };
    // The way from the old list to the new one, as a plan, so that it is judged like any other.
    const was = new Map(before.steps.map(s => [s.id, s])), is = new Set(now.map(s => s.id));
    const plan: Plan = {
      add: now.filter(s => !was.has(s.id)).map(s => { const { step, ...w } = writeStep(s); void step; return w as { op: string }; }),
      change: now.filter(s => was.has(s.id) && JSON.stringify(s) !== JSON.stringify(was.get(s.id))).map(s => { const { op, ...w } = writeStep(s); void op; return w as { step: string }; }),
      remove: before.steps.filter(s => !is.has(s.id)).map(s => s.id), ...(result.structured_output?.cannot ? { cannot: result.structured_output.cannot } : {}),
    };
    return { plan, steps: now, ms, first, output: result.usage?.output_tokens, input: tries };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
