// Judges plans in a worker thread: { note, plan or steps } in, { ok, text } out.
import { parentPort } from "node:worker_threads";
import { caseOf, judge, readNotes, type Case } from "./cases.ts";
const notes = new Map(["tuning", "hard", "unseen"].flatMap(readNotes).map(n => [n.id, n]));
const cases = new Map<string, Case>();
parentPort!.on("message", ({ id, note, plan, steps }) => {
  let v;
  try { if (!cases.has(note)) cases.set(note, caseOf(notes.get(note)!)); v = judge(cases.get(note)!, plan, steps); } catch (e) { v = { ok: false, own: false, text: "judging failed: " + (e as Error).stack }; }
  parentPort!.postMessage({ id, ...v }); });
