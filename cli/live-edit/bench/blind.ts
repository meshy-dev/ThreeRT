// Before-and-after pictures for a person to judge. The page does not say which setup made what; key.json does.
//   node cli/live-edit/bench/blind.ts unseen:final hard:base.3,sonnet-race.3,agent.2 [--kinds vague,both]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyPlan, evaluate } from "../../src/edit-plan.ts";
import { saveModel } from "../../src/edit-model.ts";
import { Preview } from "../../src/edit-preview.ts";
import { caseOf, OUT, readNotes } from "./cases.ts";
import type { Trial } from "./run.ts";

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { kinds: { type: "string" }, only: { type: "string" } } });
const dir = join(OUT, "blind"), order = (s: string) => createHash("sha256").update(s).digest("hex");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const p = new Preview(process.env.THREERT_HYBRID_HOST ?? resolve(import.meta.dirname, "../../../out/host/threert-hybrid"), resolve(OUT, "../preview"));
await p.start("560x420");
const escape = (s: string) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const shoot = async (glb: Uint8Array, name: string, up: number[] | undefined) => {
  const png = join(dir, name + ".png"), jpg = join(dir, name + ".jpg");
  await p.shoot(glb, png, { up, turn: 20 });
  execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "82", png, "--out", jpg], { stdio: "ignore" });
  rmSync(png);
  return name + ".jpg";
};
const key: Record<string, { note: string; setup: string; run: number }> = {}, blocks: string[] = [];
let count = 0;
for (const group of positionals) {
  const [set, setups] = group.split(":"), prefix = set === "tuning" ? "" : set + "-";
  for (const n of readNotes(set)) {
    if (n.kind === "refuse" || (o.kinds && !o.kinds.split(",").includes(n.kind)) || (o.only && !o.only.split(",").includes(n.id))) continue;
    const c = caseOf(n), { bytes, model } = c.store.source(c.key), { steps } = c.store.get(c.key), copy = c.clicked.copy, names = [...new Set(model.parts.map(x => x.name))];
    const glb = (list: typeof steps) => list.length ? saveModel(bytes, model, evaluate(model, list, copy).model, {}) : bytes;
    // One answer of every setup, picked by the note and not by how it came out.
    const mine = setups.split(",").flatMap(setup => {
      const file = join(OUT, `${prefix}${setup}.jsonl`), all = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(l => JSON.parse(l) as Trial).filter(t => t.note === n.id) : [];
      const t = all.sort((a, b) => order(n.id + setup + a.run).localeCompare(order(n.id + setup + b.run)))[0];
      return t ? [{ setup, t }] : [];
    }).sort((a, b) => order(n.id + a.setup).localeCompare(order(n.id + b.setup)));
    const before = await shoot(glb(steps), `${++count}-before`, c.place.up), after: string[] = [];
    for (const [i, { setup, t }] of mine.entries()) {
      const id = count + (mine.length > 1 ? "abcdef"[i] : "");
      key[id] = { note: n.id, setup, run: t.run };
      let shown = `<p>No answer: ${escape(t.error ?? "none")}</p>`;
      if (t.plan) try { shown = `<img src="${await shoot(glb(applyPlan(steps, t.plan, names, c.place)), id + "-after", c.place.up)}">`; } catch (e) { shown = `<p>${escape((e as Error).message)}</p>`; }
      after.push(`<figure>${shown}<figcaption>After${mine.length > 1 ? " " + "ABCDEF"[i] : ""}${t.plan?.cannot ? `<br><i>${escape(t.plan.cannot)}</i>` : ""}<br><label><input type="radio" name="${id}" value="right"> right</label> <label><input type="radio" name="${id}" value="wrong"> wrong</label></figcaption></figure>`);
    }
    blocks.push(`<section><h2>${count}. “${escape(n.note)}”</h2><div>${`<figure><img src="${before}"><figcaption>Before${n.click ? `, clicked at the ${n.click}` : ""}</figcaption></figure>`}${after.join("")}</div></section>`);
    console.log(count, mine.length);
  }
}
await p.close();
writeFileSync(join(dir, "key.json"), JSON.stringify(key, null, 1));
writeFileSync(join(dir, "index.html"), `<!doctype html><html lang="en"><meta charset="utf-8"><title>Did the note come out right?</title>
<style>body{font:16px/1.5 system-ui;margin:2rem auto;max-width:1240px;padding:0 1rem;color:#1c1d20;background:#f6f5f2}section{margin:0 0 2.5rem}h2{font-size:1.1rem}div{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;width:290px}img{width:100%;border-radius:6px;display:block}figcaption{font-size:.9rem;padding:.3rem 0}#out{position:sticky;top:0;background:#f6f5f2;padding:.6rem 0;z-index:1}</style>
<h1>Did the note come out right?</h1><p>Each row is one note, the object before it and what came out. Mark every result. Which setup made it is not on this page. The marks stay in this browser; the button copies them.</p>
<p id="out"><button>Copy my marks</button> <span></span></p>${blocks.join("\n")}
<script>const k="live-edit-marks",m=JSON.parse(localStorage[k]||"{}"),all=[...document.querySelectorAll("input")],show=()=>{document.querySelector("#out span").textContent=Object.keys(m).length+" of ${Object.keys(key).length} marked"};
for(const i of all){i.checked=m[i.name]===i.value;i.onchange=()=>{m[i.name]=i.value;localStorage[k]=JSON.stringify(m);show()}}show();document.querySelector("button").onclick=()=>navigator.clipboard.writeText(JSON.stringify(m))</script></html>`);
console.log(join(dir, "index.html"));
process.exit(0);
