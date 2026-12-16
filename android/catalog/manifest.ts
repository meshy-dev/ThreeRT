// Unified threert.json contract shared by standalone packaged apps (cli/),
// hosted catalog sidecars (android/catalog/games/*/threert.json), UI, and runtime.
// Pure TypeScript with no Node fs imports so both build tools and JSC guests share it.
import { validateInput, type TitleInput } from "./capabilities.ts";

export const RESOLUTIONS = [540, 720, 900, 1080] as const;
export type ResolutionHeight = typeof RESOLUTIONS[number];

export const COVER_MOTIFS = [
  "racing", "coast", "snow", "anatomy", "arena", "tactical", "siege", "arcade", "minimal",
] as const;
export type CoverMotif = typeof COVER_MOTIFS[number];

export interface CoverSpec {
  motif: CoverMotif;
  accent?: string;
}

export interface OriginSpec {
  mode?: "native" | "external-lobby";
  slug: string;
  upstreamVersion?: string;
  playUrl?: string;
  pageUrl?: string;
  entrySha256?: string;
  renderer?: "webgpu" | "webgl";
  pinnedAssets?: string[];
  rank?: number;
  players?: number;
  multiplayer?: boolean;
}

export interface LimitsSpec {
  minMemoryMB?: number;
  requires?: ("float16-filterable" | "web-audio")[];
}

export const GAMEPAD_BUTTONS = [
  "a", "b", "x", "y", "l1", "r1", "l2", "r2",
  "up", "down", "left", "right", "start", "select",
] as const;
export type GamepadButton = typeof GAMEPAD_BUTTONS[number];

export type ControlTarget =
  | string
  | { click: string | string[]; label?: string }
  | { touch: string; fallback?: [number, number]; label?: string };

export type AimSpec =
  | "pointer"
  | "relative"
  | "arrows"
  | {
      mode: "touch-zone";
      selector: string;
      origin?: [number, number];
      bounds?: [number, number, number, number];
    };

export interface ControlsSpec {
  stick?: "wasd" | "arrows" | "pointer";
  aim?: AimSpec;
  menuConfirm?: string[];
  bindings?: Partial<Record<GamepadButton, ControlTarget>>;
}

export interface GuideSpec {
  hint: string;
  start?: string;
  rows?: [string, string][];
}

export interface CompanionSpec {
  defaultTab?: "touchpad" | "deck" | "controls" | "perf";
  deck?: { label: string; action: ControlTarget }[];
}

export interface GeometryLodSpec {
  ratio: number;
  tolerance: number;
  minIndices?: number;
  unindexedOnly?: boolean;
  preserveAttributes?: string[];
}

export interface GpuQualityStep {
  label?: string;
  post?: "full" | "inline-tonemap";
  exposure?: number;
  shadows?: "full" | "stable" | "off";
  rasterQuality?: "standard" | "performance";
  localLights?: number;
  reflectionHz?: number;
  probeHz?: number;
  detailPixels?: number;
  instancePixels?: number;
  particleLayers?: number;
  omitObjects?: string[];
  geometryLod?: GeometryLodSpec;
  staticBatching?: boolean;
  shaderFastMath?: boolean;
}

export interface CpuQualityStep {
  label?: string;
  animDecimation?: number;
  audioVoices?: number;
  deferBackgroundPreload?: boolean;
}

export interface QualityLadderSpec {
  maxResolution?: ResolutionHeight;
  gpu?: GpuQualityStep[];
  cpu?: CpuQualityStep[];
}

export interface TrialMatchSpec {
  selector: string;
  pattern?: string;
  nonZeroNumber?: boolean;
  hidden?: boolean;
}

export interface TrialBootStep {
  label?: string;
  whenExists?: string;
  whenVisible?: string;
  whenHidden?: string;
  whenText?: { selector?: string; pattern: string; negate?: boolean };
  click?: string | string[];
  press?: ControlTarget | ControlTarget[];
  release?: string | string[];
  move?: [number, number];
  requireTouchControls?: string[];
  recordWidthOf?: string;
  activeWhenWidthDecreased?: string;
  activeWhen?: TrialMatchSpec | TrialMatchSpec[];
  waitMs?: number;
  retryAfterMs?: number;
  timeoutMs?: number;
}

export interface TrialRetryRule {
  whenVisible?: string;
  whenHidden?: string;
  whenText?: { selector: string; pattern: string };
  click?: string;
  tapKey?: string;
  delayMs?: number;
  cooldownMs?: number;
  countRound?: boolean;
}

export interface TrialPulseTrack {
  kind: "key";
  target: ControlTarget;
  /** Hold forever if periodSec is omitted; otherwise active when (t % periodSec) is in [startSec, endSec). */
  periodSec?: number;
  startSec?: number;
  endSec?: number;
}

export interface TrialOrbitTrack {
  kind: "pointer-orbit";
  centerX: number;
  centerY: number;
  ampX: number;
  ampY: number;
  freqX: number;
  freqY: number;
  useCosY?: boolean;
}

export type TrialTrack = TrialPulseTrack | TrialOrbitTrack;

export interface TrialTelemetrySpec {
  clockSelector?: string;
  speedSelector?: string;
}

export interface TrialSpec {
  waitHidden?: string;
  waitBodyNotMatching?: string;
  boot: TrialBootStep[];
  retry?: TrialRetryRule[];
  loop?: TrialTrack[];
  telemetry?: TrialTelemetrySpec;
}

export interface ThreeRTManifest {
  $schema?: string;
  schemaVersion?: 1;
  id: string;
  aliases?: string[];
  name: string;
  shortName?: string;
  author?: string;
  genre?: string;
  badge?: string;
  version: string;
  build?: number;
  entry?: string;
  assets?: string;
  icon?: string;
  cover?: string | CoverSpec;
  resolution?: ResolutionHeight;
  origin?: OriginSpec;
  input: TitleInput;
  limits?: LimitsSpec;
  controls?: ControlsSpec;
  guide?: GuideSpec;
  companion?: CompanionSpec;
  quality?: QualityLadderSpec;
  trial?: TrialSpec | "guest";
  pgo?: string;
}

const ID_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const VERSION_RE = /^\d+(\.\d+){0,2}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const KNOWN_FIELDS = new Set([
  "$schema", "schemaVersion", "id", "aliases", "name", "shortName", "author", "genre", "badge",
  "version", "build", "entry", "assets", "icon", "cover", "resolution", "origin",
  "input", "limits", "controls", "guide", "companion", "quality", "trial", "pgo",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function validateControlTarget(target: unknown, where: string): string[] {
  if (typeof target === "string") {
    return target.trim().length > 0 ? [] : [`${where} must not be empty`];
  }
  if (!isRecord(target)) return [`${where} must be a key/action string or {click}/{touch} object`];
  const hasClick = "click" in target;
  const hasTouch = "touch" in target;
  if (hasClick === hasTouch) return [`${where} must specify either click or touch`];
  if (hasClick) {
    const c = target.click;
    const ok = (typeof c === "string" && c.trim().length > 0) ||
      (Array.isArray(c) && c.length > 0 && c.every(s => typeof s === "string" && s.trim().length > 0));
    if (!ok) return [`${where}.click must be a non-empty selector or list of selectors`];
  }
  if (hasTouch) {
    if (typeof target.touch !== "string" || !target.touch.trim()) {
      return [`${where}.touch must be a non-empty CSS selector`];
    }
    if (target.fallback !== undefined) {
      const f = target.fallback;
      if (!Array.isArray(f) || f.length !== 2 || !f.every(n => typeof n === "number" && n >= 0 && n <= 1)) {
        return [`${where}.fallback must be [x, y] in 0..1`];
      }
    }
  }
  return [];
}

/** Pure schema validation (no filesystem checks). */
export function validateManifestSchema(raw: unknown, opts: { requireBuild?: boolean } = {}): string[] {
  if (!isRecord(raw)) return ["threert.json must be an object"];
  const m = raw;
  const problems: string[] = [];

  for (const key of Object.keys(m)) {
    if (!KNOWN_FIELDS.has(key)) problems.push(`unknown field ${key}`);
  }
  if (m.schemaVersion !== undefined && m.schemaVersion !== 1) {
    problems.push("schemaVersion must be 1");
  }
  const maxName = m.origin ? 60 : 40;
  if (typeof m.name !== "string" || !m.name.trim() || m.name.length > maxName) {
    problems.push(`name must be 1 to ${maxName} characters`);
  }
  if (m.shortName !== undefined && (typeof m.shortName !== "string" || !m.shortName.trim() || m.shortName.length > 30)) {
    problems.push("shortName must be 1 to 30 characters");
  }
  if (typeof m.id !== "string" || !ID_RE.test(m.id) || m.id.length > 150) {
    problems.push("id must be a lowercase reverse-DNS name such as com.example.mygame (letters, digits and _; each part starts with a letter)");
  } else if (m.id.startsWith("dev.threert.")) {
    problems.push("id dev.threert.* belongs to ThreeRT's own apps; use your own domain");
  }
  if (m.aliases !== undefined) {
    if (!Array.isArray(m.aliases) || !m.aliases.every(a => typeof a === "string" && SLUG_RE.test(a))) {
      problems.push("aliases must be lowercase kebab-case identifiers");
    }
  }
  if (typeof m.version !== "string" || !VERSION_RE.test(m.version)) {
    problems.push("version must look like 1, 1.2 or 1.2.3");
  }

  const isHosted = m.origin !== undefined;
  const needBuild = opts.requireBuild ?? !isHosted;
  if (needBuild || m.build !== undefined) {
    if (!Number.isInteger(m.build) || (m.build as number) < 1 || (m.build as number) > 2100000000) {
      problems.push("build must be a whole number from 1");
    }
  }

  if (m.resolution !== undefined && !RESOLUTIONS.includes(m.resolution as ResolutionHeight)) {
    problems.push(`resolution must be one of ${RESOLUTIONS.join(", ")}`);
  }

  let externalLobby = false;
  if (isHosted) {
    if (!isRecord(m.origin)) {
      problems.push("origin must be an object");
    } else {
      const o = m.origin;
      if (o.mode !== undefined && o.mode !== "native" && o.mode !== "external-lobby") {
        problems.push('origin.mode must be "native" or "external-lobby"');
      }
      externalLobby = o.mode === "external-lobby";
      if (typeof o.slug !== "string" || !SLUG_RE.test(o.slug)) {
        problems.push("origin.slug must be a lowercase slug");
      }
      if (!externalLobby) {
        if (typeof o.playUrl !== "string" || !o.playUrl.startsWith("https://")) {
          problems.push("origin.playUrl must be an https:// URL");
        }
        if (typeof o.entrySha256 !== "string" || !SHA256_RE.test(o.entrySha256)) {
          problems.push("origin.entrySha256 must be a 64-character lowercase hex SHA-256 digest");
        }
        if (o.renderer !== "webgpu" && o.renderer !== "webgl") {
          problems.push('origin.renderer must be "webgpu" or "webgl"');
        }
      } else if (typeof o.pageUrl !== "string" || !o.pageUrl.startsWith("https://")) {
        problems.push("origin.pageUrl must be an https:// URL for external-lobby titles");
      }
      if (o.pinnedAssets !== undefined) {
        if (!Array.isArray(o.pinnedAssets) || !o.pinnedAssets.every(p => typeof p === "string" && p.length > 0 && !p.startsWith("/"))) {
          problems.push("origin.pinnedAssets must be relative asset paths");
        }
      }
    }
  }

  if (!externalLobby) {
    if (typeof m.entry !== "string" || !m.entry.trim()) {
      problems.push("entry must be a path inside the project");
    }
  }

  if (m.cover !== undefined) {
    if (typeof m.cover === "string") {
      if (!m.cover.trim()) problems.push("cover path must not be empty");
    } else if (isRecord(m.cover)) {
      if (!COVER_MOTIFS.includes(m.cover.motif as CoverMotif)) {
        problems.push(`cover.motif must be one of ${COVER_MOTIFS.join(", ")}`);
      }
    } else {
      problems.push("cover must be a path or { motif } object");
    }
  }

  problems.push(...validateInput(m.input, "input"));

  if (m.controls !== undefined) {
    if (!isRecord(m.controls)) {
      problems.push("controls must be an object");
    } else {
      const c = m.controls;
      if (c.stick !== undefined && !["wasd", "arrows", "pointer"].includes(c.stick as string)) {
        problems.push('controls.stick must be "wasd", "arrows" or "pointer"');
      }
      if (c.aim !== undefined) {
        if (typeof c.aim === "string") {
          if (!["pointer", "relative", "arrows"].includes(c.aim)) {
            problems.push('controls.aim must be "pointer", "relative", "arrows" or a touch-zone object');
          }
        } else if (isRecord(c.aim)) {
          if (c.aim.mode !== "touch-zone" || typeof c.aim.selector !== "string" || !c.aim.selector.trim()) {
            problems.push('controls.aim object must have mode: "touch-zone" and a non-empty selector');
          }
        } else {
          problems.push("controls.aim is invalid");
        }
      }
      if (c.menuConfirm !== undefined) {
        if (!Array.isArray(c.menuConfirm) || !c.menuConfirm.every(s => typeof s === "string" && s.trim().length > 0)) {
          problems.push("controls.menuConfirm must be an array of CSS selectors");
        }
      }
      if (c.bindings !== undefined) {
        if (!isRecord(c.bindings)) {
          problems.push("controls.bindings must be an object");
        } else {
          const validButtons = new Set<string>(GAMEPAD_BUTTONS);
          for (const [btn, target] of Object.entries(c.bindings)) {
            if (!validButtons.has(btn)) {
              problems.push(`controls.bindings has unknown button ${btn}`);
            } else {
              problems.push(...validateControlTarget(target, `controls.bindings.${btn}`));
            }
          }
        }
      }
    }
  }

  if (m.guide !== undefined) {
    if (!isRecord(m.guide) || typeof m.guide.hint !== "string" || !m.guide.hint.trim()) {
      problems.push("guide must be an object with a non-empty hint");
    } else if (m.guide.rows !== undefined) {
      if (!Array.isArray(m.guide.rows) || !m.guide.rows.every(r =>
        Array.isArray(r) && r.length === 2 && typeof r[0] === "string" && typeof r[1] === "string")) {
        problems.push("guide.rows must be [input, action] string pairs");
      }
    }
  }

  if (m.companion !== undefined) {
    if (!isRecord(m.companion)) {
      problems.push("companion must be an object");
    } else if (m.companion.deck !== undefined) {
      if (!Array.isArray(m.companion.deck)) {
        problems.push("companion.deck must be an array");
      } else {
        m.companion.deck.forEach((item, idx) => {
          if (!isRecord(item) || typeof item.label !== "string" || !item.label.trim()) {
            problems.push(`companion.deck[${idx}] needs a non-empty label`);
          } else {
            problems.push(...validateControlTarget(item.action, `companion.deck[${idx}].action`));
          }
        });
      }
    }
  }

  if (m.quality !== undefined) {
    if (!isRecord(m.quality)) {
      problems.push("quality must be an object");
    } else {
      const q = m.quality;
      if (q.maxResolution !== undefined && !RESOLUTIONS.includes(q.maxResolution as ResolutionHeight)) {
        problems.push(`quality.maxResolution must be one of ${RESOLUTIONS.join(", ")}`);
      }
      if (q.gpu !== undefined) {
        if (!Array.isArray(q.gpu) || q.gpu.length < 1 || q.gpu.length > 8) {
          problems.push("quality.gpu must be an array of 1 to 8 steps");
        } else {
          q.gpu.forEach((step, idx) => {
            if (!isRecord(step)) {
              problems.push(`quality.gpu[${idx}] must be an object`);
              return;
            }
            if (step.post !== undefined && step.post !== "full" && step.post !== "inline-tonemap") {
              problems.push(`quality.gpu[${idx}].post must be "full" or "inline-tonemap"`);
            }
            if (step.exposure !== undefined && (typeof step.exposure !== "number" || !Number.isFinite(step.exposure) || step.exposure < 0.1 || step.exposure > 8)) {
              problems.push(`quality.gpu[${idx}].exposure must be a finite number between 0.1 and 8`);
            }
            if (step.shadows !== undefined && !["full", "stable", "off"].includes(step.shadows as string)) {
              problems.push(`quality.gpu[${idx}].shadows must be "full", "stable" or "off"`);
            }
            if (step.rasterQuality !== undefined && !["standard", "performance"].includes(step.rasterQuality as string)) {
              problems.push(`quality.gpu[${idx}].rasterQuality must be "standard" or "performance"`);
            }
            if (step.omitObjects !== undefined && (!Array.isArray(step.omitObjects) || !step.omitObjects.every(s => typeof s === "string"))) {
              problems.push(`quality.gpu[${idx}].omitObjects must be an array of strings`);
            }
            if (step.geometryLod !== undefined) {
              const lod = step.geometryLod;
              if (!isRecord(lod) || typeof lod.ratio !== "number" || lod.ratio <= 0 || lod.ratio > 1 ||
                  typeof lod.tolerance !== "number" || lod.tolerance <= 0) {
                problems.push(`quality.gpu[${idx}].geometryLod requires ratio in (0,1] and tolerance > 0`);
              }
            }
          });
        }
      }
      if (q.cpu !== undefined) {
        if (!Array.isArray(q.cpu) || q.cpu.length < 1 || q.cpu.length > 8 || !q.cpu.every(isRecord)) {
          problems.push("quality.cpu must be an array of 1 to 8 step objects");
        }
      }
    }
  }

  if (m.trial !== undefined && m.trial !== "guest") {
    if (!isRecord(m.trial) || !Array.isArray(m.trial.boot) || m.trial.boot.length === 0) {
      problems.push('trial must be "guest" or an object with a non-empty boot step array');
    }
  }

  if (m.pgo !== undefined && (typeof m.pgo !== "string" || !m.pgo.trim())) {
    problems.push("pgo must be a relative path string");
  }

  return problems;
}

/** Flatten string-explainable bindings for native Android Legend / KeyDeck display. */
export function flatControlsSummary(controls?: ControlsSpec): Record<string, string> | undefined {
  if (!controls) return undefined;
  const out: Record<string, string> = {};
  if (controls.stick) out.stick = controls.stick;
  if (typeof controls.aim === "string") out.aim = controls.aim;
  else if (controls.aim?.mode === "touch-zone") out.aim = "relative";
  if (controls.bindings) {
    for (const [btn, target] of Object.entries(controls.bindings)) {
      if (typeof target === "string") out[btn] = target;
      else if (target && "label" in target && target.label) out[btn] = target.label;
      else if (target && "touch" in target) out[btn] = "Touch action";
      else if (target && "click" in target) out[btn] = "Action";
    }
  }
  return out;
}

function deriveGraphicsPresets(quality?: QualityLadderSpec) {
  const gpu = quality?.gpu;
  if (!gpu?.length) return undefined;
  const low = gpu[gpu.length - 1];
  const perf = low?.rasterQuality === "performance" ? "rapid" : "mobile";
  return { auto: perf, quality: "mobile", performance: perf };
}

/** Normalizes a validated ThreeRTManifest into the runtime catalog game record consumed by Android/UI/Player. */
export function manifestToCatalogGame(m: ThreeRTManifest, sourceId: string, slugOverride?: string) {
  const externalLobby = m.origin?.mode === "external-lobby";
  const slug = slugOverride ?? m.origin?.slug ?? m.id;
  const resolution = m.resolution ?? m.quality?.maxResolution ?? 720;
  return {
    id: m.id,
    slug,
    ...(m.aliases?.length ? { aliases: m.aliases } : {}),
    title: m.name,
    ...(m.shortName ? { shortTitle: m.shortName } : {}),
    ...(m.author ? { author: m.author } : {}),
    ...(m.genre ? { genre: m.genre } : {}),
    ...(m.badge ? { badge: m.badge } : externalLobby ? { badge: "Room required" } : {}),
    source: sourceId,
    version: m.origin?.upstreamVersion ?? m.version,
    manifestVersion: m.version,
    resolution,
    ...(externalLobby ? { roomRequired: true } : {}),
    ...(m.origin?.multiplayer !== undefined ? { multiplayer: m.origin.multiplayer } : {}),
    ...(m.origin?.rank !== undefined ? { rank: m.origin.rank } : {}),
    ...(m.origin?.players !== undefined ? { players: m.origin.players } : {}),
    ...(m.origin?.pageUrl ? { pageUrl: m.origin.pageUrl } : {}),
    ...(m.origin?.playUrl ? { playUrl: m.origin.playUrl } : {}),
    ...(m.origin?.renderer ? { renderer: m.origin.renderer } : {}),
    ...(!externalLobby && m.entry ? { entry: m.entry } : {}),
    ...(m.origin?.entrySha256 ? { entrySha256: m.origin.entrySha256 } : {}),
    ...(m.origin?.pinnedAssets?.length ? { pinnedAssets: m.origin.pinnedAssets } : {}),
    ...(typeof m.cover === "object" && m.cover ? { coverMotif: m.cover.motif, ...(m.cover.accent ? { coverAccent: m.cover.accent } : {}) } : {}),
    input: m.input,
    ...(m.limits ? { limits: m.limits } : {}),
    ...(m.guide?.hint ? { hint: m.guide.hint } : {}),
    ...(m.guide?.start ? { start: m.guide.start } : {}),
    ...(m.guide ? { guide: m.guide } : {}),
    ...(m.controls ? {
      controls: flatControlsSummary(m.controls),
      controlSpec: m.controls,
    } : {}),
    ...(m.companion ? { companion: m.companion } : {}),
    ...(m.quality ? { quality: m.quality, graphics: deriveGraphicsPresets(m.quality) } : {}),
    ...(m.trial === "guest" ? { hasTrial: true, guestTrial: true } : m.trial ? { trialSpec: m.trial, hasTrial: true } : {}),
  };
}
