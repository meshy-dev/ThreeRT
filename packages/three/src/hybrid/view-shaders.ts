import { featureShaders } from "./features.ts";
import { interleavedHistoryWGSL, occlusionWGSL } from "./lighting/occlusion.ts";
import type { planSampling } from "./settings/options.ts";
import { glossHistoryWGSL, probeHistoryWGSL } from "./lighting/probes.ts";
import { resolveWGSL } from "./lighting/ray-resolve.ts";
import { diffuseHistoryWGSL, receiverRaysWGSL } from "./lighting/receiver-rays.ts";
import { reflectionFilterWGSL } from "./lighting/reflection-filter.ts";
import { lightSlotsWGSL } from "./lighting/shadow-slots.ts";
import { shadowHistoryWGSL, shadowsWGSL } from "./lighting/shadows.ts";
import { reprojectionWGSL } from "./lighting/temporal.ts";
import { type EffectShader, type Entry, hitEntries, passLabels, type ViewProgram } from "./view/program.ts";

/** Every effect of a view has a shader of its own, so that a driver compiles them side by side, and one that changes
 * leaves the others as they are. They share the pixels (view/pixels.ts) and the paths of the light (tracing/paths.ts). */
export function viewShaders(view: ViewProgram, plan: Pick<ReturnType<typeof planSampling>, "resolve" | "motion" | "accumulate">): EffectShader[] {
  const shaders: EffectShader[] = [];
  const add = (label: string, code: string, ...entries: Entry[]) => {
    shaders.push({ label, code, passes: Object.fromEntries(entries.map(name => [name, passLabels[name]])) });
  };
  if (view.lightSlots) add("light slots", lightSlotsWGSL(view), "pickLights");
  if (view.occlusion) add("occlusion", occlusionWGSL(view), "traceOcclusion");
  add("shadows", shadowsWGSL(view, view.cutoutPass ? "find" : undefined), "traceShadows");
  if (view.cutoutPass) add("cutouts", shadowsWGSL(view, "test"), "testCutouts");
  // A joint provider gets the rays as they are. The resolve then only looks up the light of the probes.
  if (plan.resolve && (!view.joint || view.screenProbes)) add("resolve", resolveWGSL(view), "resolve");
  if (plan.motion) add("reprojection", reprojectionWGSL(view), "reproject");
  if (plan.accumulate) {
    if (!view.joint) add("shadow history", shadowHistoryWGSL(view), "accumulateShadows");
    const diffuse = view.interleavedGI ? interleavedHistoryWGSL : view.screenProbes ? probeHistoryWGSL : diffuseHistoryWGSL;
    if (view.interleavedGI || view.screenProbes || (view.paths && !view.joint)) add("diffuse history", diffuse(view), "accumulateDiffuse");
    if (view.paths && (view.screenProbes || !view.joint)) add("reflection history", reflectionFilterWGSL(view),
      ...(view.joint ? [] : ["accumulateReflections"] as const),
      ...(view.reflectionDenoising ? ["filterReflections"] as const : view.screenProbes ? ["mixReflections"] as const : []));
    if (view.screenProbes) add("gloss history", glossHistoryWGSL(view), "accumulateGloss");
  }
  shaders.push(...featureShaders(view));
  // Queue the most expensive one last.
  if (view.paths) add("receiver rays", receiverRaysWGSL(view), ...(view.materialBinning ? hitEntries : []), "indirectLight");
  return shaders;
}
