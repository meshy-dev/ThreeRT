// Judges plans in a worker thread: { note, plan or steps } in, { ok, text } out.
import { parentPort } from "node:worker_threads";
import { caseOf, judge, readNotes } from "./cases.ts";
const notes = new Map(["tuning", "hard", "unseen"].flatMap(readNotes).map(n => [n.id, n]));
parentPort!.on("message", ({ id, note, plan, steps }) => { let v; try { v = judge(caseOf(notes.get(note)!), plan, steps); } catch (e) { v = { ok: false, text: "judging failed: " + (e as Error).stack }; } parentPort!.postMessage({ id, ...v }); });
