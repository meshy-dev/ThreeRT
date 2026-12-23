// Judges plans in a worker thread: { note, plan } in, { ok, text } out.
import { parentPort } from "node:worker_threads";
import { caseOf, judge, readNotes } from "./cases.ts";
const notes = new Map([...readNotes("tuning"), ...readNotes("unseen")].map(n => [n.id, n]));
parentPort!.on("message", ({ id, note, plan }) => { let v; try { v = judge(caseOf(notes.get(note)!), plan); } catch (e) { v = { ok: false, text: "judging failed: " + (e as Error).stack }; } parentPort!.postMessage({ id, ...v }); });
