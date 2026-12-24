import type { BounceMaterials } from "./hybrid-bounce.ts";
import { effectiveSampling, type HybridStats, type planSampling } from "./hybrid-options.ts";
import { supportsEmitterFeedback } from "./hybrid-emitter-feedback.ts";
import { hitEntries, type Entry } from "./hybrid-pipelines.ts";
import { probeBuffers, probeEntries } from "./hybrid-probes.ts";
import { radianceEntries } from "./hybrid-radiance.ts";
import type { RaySampling } from "./hybrid-sampling.ts";

/** The switches of the visibility shaders. Together they are the key of a view's program, the options that its text
 * is written with, and what decides its passes. What never changes within a renderer is not a switch. */
export interface VisibilityVariant {
  sampling: RaySampling;
  /** Traced surfaces share their light. */
  radianceCache: boolean;
  /** The diffuse light comes from probes. */
  probes: boolean;
  /** Without probes, the history blurs the new diffuse light over its neighbours. */
  filterIrradiance: boolean;
  /** Reflections have a history of their own. */
  reflectionDenoising: boolean;
  emitterFeedback: boolean;
  coverageRepair: boolean;
  /** Signals with a ray for each pixel also go through the spatial filter. */
  filterFull: boolean;
  /** The indirect light has a dispatch of its own. */
  split: boolean;
  /** The hits wait in a queue and are shaded by material. */
  materialBinning: boolean;
  /** Reflections follow the normal map and the roughness of each pixel. */
  guide: boolean;
  thinReflections: boolean;
  /** Fog lit by the shadow lights. */
  scattering: boolean;
  /** Shadows have layers for their color and for the lights after the third. */
  colored: boolean;
  /** Transparent surfaces tint the shadow rays. */
  tinted: boolean;
  extraShadows: boolean;
  /** Shadow rays start from a surface of their own. */
  origins: boolean;
  /** Vertices bring their own motion. */
  deformed: boolean;
  interleavedAO: boolean;
  /** The interleaved ray also brings light back. */
  interleavedGI: boolean;
  /** Cut-outs are tested in a second dispatch. */
  cutoutPass: boolean;
}

/** What a renderer has been set up with. */
export interface VariantSetup {
  limits: GPUSupportedLimits;
  plan: ReturnType<typeof planSampling>;
  bounce: boolean;
  diffuse: boolean;
  occlusion: boolean;
  reflectionDenoising: boolean;
  emitterFeedback: boolean;
  coverageRepair: boolean;
  cutouts: boolean;
  splitVisibility?: boolean;
}

/** What a view brings with it. */
export interface VariantView {
  hits: Pick<BounceMaterials, "code" | "coverage" | "separateCoverage" | "materialBinning" | "tintedShadows" |
    "sharesRadiance" | "usesProbes" | "media">;
  /** Storage buffers of the rays, before any of the optional ones. */
  buffers: number;
  /** A display provider denoises. */
  joint: boolean;
  /** The light of the last frame is kept here. */
  history: boolean;
  /** Rays that miss see the environment. */
  sky: boolean;
  lights: number;
  guide: boolean;
  thinReflections: boolean;
  origins: boolean;
  deformed: boolean;
}

/** Each switch with all that it needs. One that would make no difference stays off, so that equal programs share a key. */
export function visibilityVariant(setup: VariantSetup, view: VariantView): VisibilityVariant {
  const { limits, plan } = setup, { hits, history, lights } = view;
  const indirect = !!hits.code;
  const { materialBinning, sharesRadiance: radianceCache, usesProbes: probes, tintedShadows: tinted } = hits;
  const extraShadows = lights > 3, colored = extraShadows || (tinted && lights > 0);
  const buffers = view.buffers + Number(radianceCache) + probeBuffers * Number(probes);
  const coverageRepair = setup.coverageRepair && indirect && buffers < limits.maxStorageBuffersPerShaderStage;
  // The interleaved rays are worth a dispatch where only the shadows are traced besides.
  const interleavedGI = plan.interleavedGI && !indirect && history && view.sky;
  const interleavedAO = interleavedGI || (plan.interleavedAO && !indirect && history && setup.occlusion);
  return {
    sampling: effectiveSampling(plan.requested, history),
    radianceCache,
    probes,
    filterIrradiance: setup.diffuse && indirect && !probes && history,
    reflectionDenoising: setup.reflectionDenoising && indirect && history,
    // Observing a source needs the first hit and its sampler in the same invocation.
    emitterFeedback: setup.emitterFeedback && indirect && history && !materialBinning &&
      supportsEmitterFeedback(limits, buffers + Number(coverageRepair)),
    coverageRepair,
    // Whatever has full detail goes to a joint provider as it was traced.
    filterFull: plan.filter !== "off" && !(view.joint && plan.grid.mixed),
    split: indirect && (materialBinning || (setup.splitVisibility ?? hits.separateCoverage)),
    materialBinning,
    guide: view.guide && indirect,
    thinReflections: view.thinReflections && indirect,
    scattering: setup.bounce && hits.media.scattering && limits.maxStorageTexturesPerShaderStage >= 4 + Number(colored),
    colored,
    tinted,
    extraShadows,
    origins: view.origins,
    deformed: view.deformed,
    interleavedAO,
    interleavedGI,
    // The interleaved occlusion rays skip cut-outs. Rays of the direct pass would have to agree between its two halves.
    cutoutPass: setup.cutouts && !!hits.coverage && !indirect && !tinted && (interleavedAO || !setup.occlusion),
  };
}

export function variantKey(variant: VisibilityVariant) {
  return Object.values(variant).map(value => typeof value === "boolean" ? Number(value) : value).join("");
}

/** The entry points that a variant runs. */
export function visibilityEntries(variant: VisibilityVariant, { resolve, motion, accumulate }: VariantSetup["plan"]): Entry[] {
  const entries: Entry[] = ["main"];
  if (resolve) entries.push("resolve");
  if (motion) entries.push("reproject");
  if (accumulate) entries.push("accumulate");
  if (variant.radianceCache) entries.push(...radianceEntries);
  if (variant.probes) entries.push(...probeEntries);
  if (variant.interleavedAO) entries.push("occlude");
  if (variant.interleavedGI) entries.push("widenRows", "widenColumns");
  if (variant.reflectionDenoising) entries.push("filterReflections");
  if (variant.thinReflections && resolve) entries.push("thinHorizontal", "thinVertical");
  // Queue the expensive indirect entry last.
  if (variant.materialBinning) entries.push(...hitEntries);
  if (variant.split) entries.push("indirectLight");
  return entries;
}

/** The parts of a variant that say how its light is made. Light that was made in another way is no history for it. */
export function lightSource({ probes, reflectionDenoising, interleavedAO, interleavedGI }: VisibilityVariant, indirect: boolean) {
  return interleavedGI ? "sparse light" : interleavedAO ? "sparse occlusion"
    : !indirect ? "shadows" : (probes ? "probes" : "rays") + (reflectionDenoising ? ", filtered reflections" : "");
}

/** Tells the application what became of the options that it has set. */
export function reportVariant(stats: HybridStats, variant: VisibilityVariant) {
  stats.raySampling = variant.sampling;
  stats.radianceCache = variant.radianceCache;
  stats.screenProbes = variant.probes;
  stats.materialBinning = variant.materialBinning;
  stats.fogScattering = variant.scattering;
  stats.coloredShadows = variant.tinted && stats.lights > 0;
  stats.interleavedAO = variant.interleavedAO;
  stats.interleavedGI = variant.interleavedGI;
  stats.cutoutPass = variant.cutoutPass;
}
