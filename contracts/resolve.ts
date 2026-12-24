// Can this project run in that host, and as what? A pure function of the two
// documents, so the CLI, a host and a test reach the same answer before
// anything runs (docs/HOSTS.md). The answer is a plan, or every reason why not.
//
// Of a title's ways to be played (`input`) one has to be possible there. Which
// one a player gets is asked again on the device, with what is connected to it
// then (android/catalog/capabilities.ts, admit).
import { unknownCapabilities, type CapabilityId } from "./capabilities.ts";
import { fits, type Form, type HostContract, type HostRenderer, type Size } from "./host.ts";
import type { HostFields } from "./project.ts";
import { checkSchema, sentence, type JsonSchema } from "./schema.ts";

export type Code =
  | "host.unlisted" | "renderer.unavailable" | "viewport.unhosted"
  | "capability.unknown" | "capability.unavailable" | "capability.varies" | "capability.missing"
  | "input.unavailable" | "input.varies"
  | "section.missing" | "section.invalid";

export interface Diagnostic {
  code: Code;
  /** An error stops it; a note says what it will be without. */
  level: "error" | "note";
  /** JSON pointer into threert.json. */
  path: string;
  message: string;
}

export interface Plan {
  host: { id: string; platform: string; form: Form };
  renderer: HostRenderer;
  viewport: { size: Size; fixed: boolean; min: Size; max: Size };
  /** Everything the page has there for certain. */
  capabilities: CapabilityId[];
  /** Of what it asks for: depends on the device or the person. */
  varies: CapabilityId[];
  /** Of `enhances`: not there. */
  without: CapabilityId[];
  notes: Diagnostic[];
}
export type Resolution = { ok: true; plan: Plan } | { ok: false; diagnostics: Diagnostic[] };

export interface Resolvable extends HostFields { renderer?: unknown; input?: unknown }

/** `sections`: the host's schemas, read (a contract may name them by path). */
export function resolve(m: Resolvable, h: HostContract, sections: Record<string, JsonSchema> = {}): Resolution {
  const all: Diagnostic[] = [];
  const say = (level: "error" | "note", code: Code, path: string, message: string) => { all.push({ code, level, path, message }); };

  if (m.hosts && !m.hosts.includes(h.id)) say("error", "host.unlisted", "/hosts", `is made for ${m.hosts.join(", ")}, not for ${h.id}`);

  const wanted = m.renderer === "hybrid" ? "hybrid" : "webgpu";
  // "hybrid" is WebGPURenderer with ray tracing where the GPU has it: a host without it draws the same scene in raster.
  if (!h.renderers.includes(wanted) && !(wanted === "hybrid" && h.renderers.includes("webgpu"))) {
    say("error", "renderer.unavailable", "/renderer", `${h.id} has ${h.renderers.join(", ")}, not ${wanted}`);
  }

  const requires = m.requires ?? [], enhances = m.enhances ?? [];
  const here = new Set<string>(h.capabilities), some = new Set<string>(h.varies ?? []);
  const strange = new Set(unknownCapabilities([...requires, ...enhances], [...here, ...some]));
  requires.forEach((id, i) => {
    const at = `/requires/${i}`;
    if (here.has(id)) return;
    if (some.has(id)) say("note", "capability.varies", at, `${id} depends on the device or the person`);
    else if (strange.has(id)) say("error", "capability.unknown", at, `${id} is known neither to ThreeRT nor to ${h.id}`);
    else say("error", "capability.unavailable", at, `${h.id} has no ${id}`);
  });
  enhances.forEach((id, i) => {
    const at = `/enhances/${i}`;
    if (here.has(id) || some.has(id)) return;
    say("note", "capability.missing", at, strange.has(id) ? `${id} is known neither to ThreeRT nor to ${h.id}` : `${h.id} has no ${id}`);
  });

  const ways = Object.entries((m.input ?? {}) as Record<string, { needs?: string[] } | undefined>).flatMap(([scheme, way]) => Array.isArray(way?.needs) ? [{ scheme, needs: way.needs }] : []);
  if (ways.length && !ways.some(w => w.needs.every(id => here.has(id)))) {
    const later = ways.filter(w => w.needs.every(id => here.has(id) || some.has(id)));
    if (later.length) say("note", "input.varies", "/input", `is played with ${later.map(w => w.scheme).join(" or ")}, which depends on the device or the person`);
    else say("error", "input.unavailable", "/input", `${h.id} has none of its ways to be played (${ways.map(w => `${w.scheme} needs ${w.needs.filter(id => !here.has(id) && !some.has(id)).join(" and ")}`).join("; ")})`);
  }

  const v = m.viewport, first = h.display.logicalViewports[0], range = h.display.dynamicViewport;
  let size: Size = first, min: Size = range?.min ?? first, max: Size = range?.max ?? first;
  if (v && "fixed" in v) {
    size = min = max = v.fixed;
    if (!fits(size, h)) say("error", "viewport.unhosted", "/viewport/fixed", `${h.id} cannot show ${size.join(" × ")}`);
  } else if (v) {
    const d = v.dynamic, low = d.min ?? d.initial, high = d.max ?? d.initial, clip = (s: Size): Size => range ? [Math.min(Math.max(s[0], range.min[0]), range.max[0]), Math.min(Math.max(s[1], range.min[1]), range.max[1])] : s;
    // It takes any size of its range: the nearest one the host has.
    size = fits(d.initial, h) ? d.initial : range ? clip(d.initial) : h.display.logicalViewports.find(s => s.every((n, i) => n >= low[i] && n <= high[i])) ?? d.initial;
    if (!fits(size, h) || size.some((n, i) => n < low[i] || n > high[i])) say("error", "viewport.unhosted", "/viewport/dynamic", `${h.id} has no size from ${low.join(" × ")} to ${high.join(" × ")}`);
    min = range ? [Math.max(low[0], range.min[0]), Math.max(low[1], range.min[1])] : size;
    max = range ? [Math.min(high[0], range.max[0]), Math.min(high[1], range.max[1])] : size;
  }

  const mine = Object.entries(h.sections ?? {}).filter(([, s]) => (s.in ?? "project") === "project").map(([name]) => name);
  const has = mine.filter(name => (m as Record<string, unknown>)[name] !== undefined);
  if (mine.length && !has.length) say("error", "section.missing", "", `${h.id} needs ${mine.join(" or ")} in threert.json`);
  for (const p of checkSections(m as Record<string, unknown>, h, sections, "project")) say("error", "section.invalid", p.path, p.message);

  const errors = all.filter(d => d.level === "error");
  if (errors.length) return { ok: false, diagnostics: all };
  return {
    ok: true,
    plan: {
      host: { id: h.id, platform: h.platform, form: h.form },
      renderer: h.renderers.includes(wanted) ? wanted : "webgpu",
      viewport: { size, fixed: !v || "fixed" in v || (min[0] === max[0] && min[1] === max[1]), min, max },
      capabilities: [...h.capabilities],
      varies: [...requires, ...enhances].filter(id => some.has(id)),
      without: enhances.filter(id => !here.has(id) && !some.has(id)),
      notes: all,
    },
  };
}

/** The host's own parts of a file against their schemas. */
export function checkSections(m: Record<string, unknown>, h: HostContract, sections: Record<string, JsonSchema>, where: "project" | "collection") {
  return Object.entries(h.sections ?? {}).flatMap(([name, s]) => {
    if ((s.in ?? "project") !== where || m[name] === undefined) return [];
    const schema = typeof s.schema === "string" ? sections[name] : s.schema;
    if (!schema) throw new Error(`The schema of ${h.id}'s ${name} was not read`);
    return checkSchema(m[name], schema, "/" + name);
  });
}

/** "requires[0]: macos-widget has no input.touch" */
export const explain = (d: Diagnostic) => d.code === "section.invalid" ? sentence(d) : `${d.path ? d.path.slice(1).replace(/\/(\d+)/g, "[$1]").replace(/\//g, ".") + ": " : ""}${d.message}`;
