/// <reference types="@webgpu/types" />
// Select camera receivers, off-screen casters and secondary surfaces once.
// Previews stop after selection. Only a live draw can advance instance and
// motion history or submit acceleration-structure inputs.
import * as THREE from "three/webgpu";
import { attributeBuffer, rendererTime, type RayScene } from "./three-compat.ts";
import type { TemporalFilter } from "./hybrid-temporal.ts";
import type { HybridStats } from "./hybrid-options.ts";
import type { ReflectionPass } from "./hybrid-reflections.ts";
import { type ParticlePass, particleDraw, type ParticleBatch } from "./hybrid-particles.ts";
import { effectSettings, type RayEffects } from "./hybrid-effects.ts";
import { meshPose } from "./hybrid-pose.ts";
import { type DeformationPass, deformationIssue, placedVertex } from "./hybrid-deform.ts";
import { drawInstances } from "./hybrid-attributes.ts";
import { decalSettings } from "./hybrid-decals.ts";
import {
  blendLayer,
  rayCutout,
  drawSections,
  geometryIssue,
  materialIssue,
  needsSections,
  sectionPacket,
  transmits,
  PositionGroups,
  type PositionGroup,
  type DrawSection,
  type Surface,
} from "./hybrid-sections.ts";
import { compositeOnly, problem, type HybridInspector, type HybridDraw } from "./hybrid-diagnostics.ts";
import { RayGeometry } from "./hybrid-geometry.ts";
import { CHANGED, InstanceTracker } from "./hybrid-instances.ts";
import { ShadowSet } from "./hybrid-shadow-set.ts";
import { isDirectLight, type DirectLight as Light } from "./hybrid-lights.ts";
import { reflectionInput, untracedEnvironment, usesShadowMask } from "./hybrid-receiver.ts";
import { type BounceMaterials, missingCoverage } from "./hybrid-bounce.ts";

type EffectObject = THREE.Sprite | THREE.Points | THREE.Mesh | THREE.Line;

type Part = DrawSection & {
  side: THREE.Side;
  diagnostic?: HybridDraw;
  program?: ReturnType<BounceMaterials["compileMaterial"]>;
  hit?: ReturnType<BounceMaterials["reserve"]>;
  vertex?: NonNullable<ReturnType<DeformationPass["displacement"]>>;
  history?: ReturnType<TemporalFilter["motion"]["register"]>;
};

interface SceneInput {
  renderer: THREE.WebGPURenderer;
  device: GPUDevice;
  rays: RayScene;
  deformations: DeformationPass;
  motion?: TemporalFilter["motion"];
  shadows: boolean;
  maxShadowLights: number;
  worldEffects: boolean;
  bounce: boolean;
  occlusion: boolean;
  reflections?: ReflectionPass;
  traceReflections?: boolean;
}

interface ScenePrograms {
  hits: BounceMaterials;
  effects: RayEffects;
  particles: ParticlePass;
}

export interface TraceEstimate {
  groups: boolean;
  slots: number;
}

export interface Preview extends ScenePrograms, TraceEstimate {
  vertices: Map<string, () => string>;
}

interface View extends ScenePrograms {
  stats: HybridStats;
  preview?: Preview;
  projections?: { mesh: THREE.Mesh; grouped: boolean }[];
  lights: Light[];
  params: Float32Array;
  inspector?: HybridInspector;
  origins: boolean;
  untracedEnvironment?: boolean;
  vertexMotion: boolean;
  pending?: ReadonlySet<number>;
}

export class SceneDraws {
  private readonly input: Readonly<SceneInput>;
  private readonly matrix = new THREE.Matrix4();
  private readonly local = new THREE.Matrix4();
  private readonly size = new THREE.Vector2();
  private readonly sectionState = {
    view: null as unknown as View,
    o: null as unknown as THREE.Mesh,
    effect: undefined as EffectObject | undefined,
    batch: undefined as ParticleBatch | undefined,
    shadowOnly: false,
    copies: 0,
    issue: undefined as ReturnType<typeof geometryIssue>,
    instanceMorph: false,
    pose: false,
    animated: false,
    colorMorph: false,
    parts: [] as Part[],
    glass: false,
    layers: false,
    tinted: false,
    opaque: false,
    masked: false,
    decals: false,
    triangles: 0,
  };
  private readonly receivers = new Map<THREE.Object3D, THREE.Material | Set<THREE.Material>>();
  readonly reflectionSurfaces = new Set<THREE.Material>();
  private readonly panes = new Map<THREE.Object3D, Set<THREE.Material>>();
  private readonly selection = new ShadowSet();
  // Preserve the candidate list only for oversubscribed views. The material
  // graph sees the candidates, while the ray passes keep the selected list.
  readonly shadowCandidates: Light[] = [];
  private readonly positionGroups = new PositionGroups();
  private readonly visible: {
    o: THREE.Mesh;
    geometry: THREE.BufferGeometry;
    mask: number;
    parts: Part[];
    sections?: Uint32Array;
    triangles: number;
    shadowOnly?: boolean;
    owner: { id: number };
    deformed?: ReturnType<DeformationPass["add"]>;
    batch?: ParticleBatch;
  }[] = [];
  private readonly geometry = new RayGeometry();
  private readonly instances = new InstanceTracker();
  private readonly sections = new WeakMap<object, Uint32Array>();
  private currentFrame = 0;
  get frame() {
    return this.currentFrame;
  }
  constructor(input: SceneInput) {
    this.input = input;
  }

  receives(object: THREE.Object3D, material: THREE.Material) {
    const selection = this.receivers.get(object);
    return selection instanceof Set ? selection.has(material) : selection === material;
  }

  thinReceiver(object: THREE.Object3D, material: THREE.Material) {
    return this.panes.get(object)?.has(material) === true;
  }

  collect(scene: THREE.Scene, camera: THREE.Camera, view: View) {
    const { renderer, rays, motion } = this.input;
    const { hits, effects, particles, lights, params, inspector, stats, preview } = view;
    if (!preview) {
      lights.length = 0;
      this.receivers.clear();
      this.reflectionSurfaces.clear();
      this.panes.clear();
      this.visible.length = 0;
      motion?.begin();
      this.geometry.begin();
      rays.begin();
      this.currentFrame++;
    }
    const clock = rendererTime(renderer);
    const target = renderer.getRenderTarget();
    const size = target ?? renderer.getDrawingBufferSize(this.size);
    effects.begin(camera, size.height);
    particles.begin(scene, camera, clock, size.width, size.height);
    if (!preview) this.input.deformations.begin(scene, camera, clock);
    hits.begin(scene, camera, params, clock);
    view.untracedEnvironment = untracedEnvironment(scene, !!params[96]);
    // A shadow proxy is often on a layer the main camera never draws.
    // Defer only those meshes until we know the lights, in either scene order.
    let proxies: THREE.Mesh[] | undefined;
    params[95] = 0;
    params.fill(0, 52, 64);
    if (!preview && scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    const addMesh = (o: THREE.Mesh, shadowOnly = false) => {
      const groups = this.positionGroups.split(o);
      if (!groups) this.addGroup(view, o, undefined, undefined, undefined, shadowOnly);
      else {
        const skipped = stats.skippedMeshes;
        for (const group of groups.values()) this.addGroup(view, o, undefined, undefined, group, shadowOnly);
        stats.skippedMeshes = skipped + Number(stats.skippedMeshes - skipped === groups.size);
      }
    };
    scene.traverseVisible(o => {
      if (!o.layers.test(camera.layers)) {
        if (
          (this.input.shadows || this.input.bounce) &&
          o.castShadow &&
          o instanceof THREE.Mesh &&
          !(o.material instanceof THREE.VolumeNodeMaterial) &&
          (Array.isArray(o.material) || !particleDraw(o, o.material))
        ) {
          (proxies ??= []).push(o);
          return;
        }
        if (
          inspector &&
          (o.userData.threeRTComposite === true ||
            o instanceof THREE.Points ||
            o instanceof THREE.Sprite ||
            o instanceof THREE.Line)
        )
          inspector.other(o, "camera-layers");
        return;
      }
      if (this.input.bounce && o.userData.threeRTVolume) hits.media.add(o, o.userData.threeRTVolume, params);
      if (this.input.bounce && o instanceof THREE.Light) hits.sceneLight(o);
      if (
        (this.input.shadows || this.input.bounce) &&
        o.castShadow &&
        isDirectLight(o) &&
        !o.shadow.shadowNode
      ) {
        lights.push(o);
      }
      if (o instanceof THREE.Mesh && o.material instanceof THREE.VolumeNodeMaterial) {
        const m = o.material;
        if (!m.visible) return;
        if (
          !this.input.bounce ||
          compositeOnly(o, m) ||
          !effectSettings(o, m, this.input.worldEffects) ||
          o.userData.threeRTVolume
        ) {
          inspector?.other(o, !this.input.bounce ? "effect-visibility" : "overlay");
          return;
        }
        const count = o.geometry.index?.count ?? o.geometry.getAttribute("position")?.count ?? 0;
        hits.volume(o, m, params, inspector?.record(o, m, -1, 0, count));
        return;
      }
      if (o instanceof THREE.Mesh && (Array.isArray(o.material) || !particleDraw(o, o.material))) {
        addMesh(o);
      } else if (
        o instanceof THREE.Points ||
        o instanceof THREE.Sprite ||
        o instanceof THREE.Mesh ||
        o instanceof THREE.Line
      ) {
        const m = o.material;
        if (Array.isArray(m) || !m.visible || compositeOnly(o, m)) {
          inspector?.other(o);
          return;
        }
        const settings = effectSettings(o, m, this.input.worldEffects);
        if (!settings) {
          inspector?.other(o);
          return;
        }
        if (
          this.input.bounce &&
          blendLayer(o, m, true) &&
          (particleDraw(o, m) || (o instanceof THREE.Points && (settings.batch ?? this.input.worldEffects)))
        ) {
          const batch = particles.add(o, m, settings);
          if ("reason" in batch) {
            const row = inspector?.record(
              o,
              m,
              -1,
              0,
              o.geometry.index?.count ?? o.geometry.getAttribute("position")?.count ?? 0,
              batch.reason
            );
            if (row) {
              row.issues[0].slot = batch.slot;
              row.issues[0].needs = batch.needs;
            }
            stats.skippedMeshes++;
          } else this.addGroup(view, batch.mesh, o, batch);
          return;
        }
        const effect = !this.input.bounce
          ? "effect-visibility"
          : !blendLayer(o, m, true) || o instanceof THREE.Mesh || o instanceof THREE.Line
            ? "effect-blend"
            : effects.add(o, m as THREE.SpriteMaterial | THREE.PointsMaterial, settings);
        if (typeof effect === "string") {
          inspector?.other(o, effect);
          stats.skippedMeshes++;
        } else this.addGroup(view, effect, o);
      } else inspector?.other(o);
    });

    // Secondary hits can use the compact uniform for at most three
    // lights. A fourth light already selects the full scene list.
    if (!preview) {
      const pool = this.shadowCandidates;
      pool.length = 0;
      if (this.input.shadows && lights.length > this.input.maxShadowLights) {
        for (const light of lights) pool.push(light);
        pool.sort((a, b) => a.id - b.id);
      }
    }
    this.selection.select(lights, camera, this.input.maxShadowLights, !!preview);
    for (const [i,light] of lights.entries()) {
      if (light.constructor !== THREE.DirectionalLight && light.constructor !== THREE.PointLight &&
          light.constructor !== THREE.SpotLight) params[59] = 1;
      // Defer registration until the selected set is stable. Geometry masks
      // are assigned later at submission, including off-camera proxies.
      const mask = hits.shadowLayers.light(light);
      if (i < 3) params[95] |= mask << (i * 8);
    }
    if (this.input.bounce) hits.finishLights(lights.length > 3 ? lights.slice(0, 3) : lights, params);
    if (proxies) for (const proxy of proxies) if (hits.shadowLayers.caster(proxy)) addMesh(proxy, true);
    // A light can follow its caster in traversal order. Only count
    // projected shadows that survive the same layer test as submission.
    if (preview && view.projections) {
      for (const { mesh, grouped } of view.projections) {
        if (!hits.shadowLayers.caster(mesh)) continue;
        preview.slots++;
        preview.groups ||= grouped;
      }
    }
    stats.lights = this.input.shadows ? lights.length : 0;
    const s = this.sectionState;
    s.view = null as unknown as View;
    s.o = null as unknown as THREE.Mesh;
    s.effect = undefined;
    s.batch = undefined;
    s.parts = [];

    return view;
  }

  private readonly visitSection: Parameters<typeof drawSections>[1] = (material, group, start, count) => {
    const s = this.sectionState;
    const { renderer, rays } = this.input;
    const { view, o, effect, batch, shadowOnly, copies, issue, animated, colorMorph, parts } = s;
    const { hits, params, inspector, stats } = view;
    if (batch) count = batch.vertices;
    const decal = batch ? undefined : decalSettings(o, material);
    const m = material as Surface;
    const layer = decal ? undefined : blendLayer(o, m, !!effect, this.input.worldEffects);
    // A TSL Fn can discard inside an otherwise opaque color. Compile
    // once per layout before choosing opaque versus candidate sections.
    const surface =
      !batch && !issue && (m.positionNode || m.colorNode || m.opacityNode || m.fragmentNode || m.alphaTestNode)
        ? hits.compileMaterial(m, o.geometry, copies)
        : undefined;
    const program = m.positionNode ? surface : undefined;
    const discards = !!surface?.fn?.discards;
    const vertex = program
      ? program.result?.vertex
      : !issue && (m.displacementMap || animated)
        ? this.input.deformations.displacement(m, animated)
        : undefined;
    const reason = compositeOnly(o, material)
      ? "overlay"
      : (issue ??
        (vertex && placedVertex(o, vertex) && !rays.supportsSections ? "native-sections" : undefined) ??
        (program || m.displacementMap || animated ? deformationIssue(o, material, vertex) : undefined) ??
        materialIssue(material, this.input.bounce, decal, !!vertex || !!batch, layer, !!batch) ??
        (layer && !this.input.bounce && !(layer !== "additive" && o.castShadow && this.input.shadows)
          ? "transparent"
          : undefined) ??
        (layer && !rays.supportsSections ? "native-sections" : undefined) ??
        (!Number.isInteger(start) ? "draw-range" : undefined) ??
        (!rays.supportsSections && (discards || group >= 0 || needsSections(o.geometry, start, count, material))
          ? "native-sections"
          : undefined) ??
        hits.alphaIssue(material, o.geometry, layer, copies, batch, discards, colorMorph, surface));
    const diagnostic = inspector?.record(effect ?? o, material, group, start, count, reason);
    if (!shadowOnly && !reason && o.receiveShadow && this.input.shadows && !layer && !decal && !transmits(m)) {
      // A shadow catcher or a custom node can read a shadow mask even
      // where the standard BRDF multiplies it by zero. The unused
      // ground.w lane disables light culling for those views.
      if (usesShadowMask(material, o)) params[59] = 1;
      if (typeof m.receivedShadowNode === "function") diagnostic?.compiled.push("receivedShadowNode");
      if (m.receivedShadowPositionNode) {
        if (view.origins || !this.input.reflections?.reuse || hits.textures.reserveOrigin()) {
          view.origins = true;
          diagnostic?.compiled.push("receivedShadowPositionNode");
        } else if (diagnostic) {
          diagnostic.coverage = "partial";
          diagnostic.issues.push(problem("texture", "receivedShadowPositionNode", ["shadow origin texture budget"]));
        }
      }
    }
    if (diagnostic && !reason && o.castShadow && m.castShadowNode && !renderer.shadowMap.transmitted) {
      diagnostic.coverage = "partial";
      diagnostic.issues.push(problem("shadow-transmission", "castShadowNode"));
    }
    if (diagnostic && effect) {
      diagnostic.instances = batch?.count ?? (o as THREE.InstancedMesh).count;
      if (batch && !reason)
        diagnostic.compiled.push(
          ...batch.plan.program.used.filter(slot =>
            ["positionNode", "scaleNode", "rotationNode", "sizeNode", "vertexNode"].includes(slot)
          )
        );
    }
    if (diagnostic && reason === "custom-alpha" && !batch) {
      const entry = surface ?? hits.compileMaterial(m, o.geometry, copies);
      const failed = missingCoverage(entry.result);
      diagnostic.issues[0].slot = failed?.slot;
      diagnostic.issues[0].needs = failed?.needs ?? [entry.failure ?? "camera-only coverage"];
    }
    if (diagnostic && program && reason === "positionNode") {
      diagnostic.issues[0].slot = "positionNode";
      diagnostic.issues[0].needs = program.result?.dropped.find(d => d.slot === "positionNode")?.needs ?? [
        program.failure ?? "unknown vertex input",
      ];
    }
    if (reason) return;
    // Transmissive surfaces participate in secondary paths only.
    if (decal) {
      if (diagnostic) diagnostic.role = "decal";
      params[99] = Math.max(params[99], decal.depth);
      hits.decals = s.decals = true;
      stats.decalGroups++;
    } else if (layer) {
      s.layers = true;
      s.tinted ||= layer !== "additive" && o.castShadow;
      stats.transparentGroups++;
      if (diagnostic) {
        diagnostic.role = effect ? "effect" : "blend";
        diagnostic.coverage = "partial";
        diagnostic.issues.push(problem(effect ? "effect" : "blend"));
        if (effect && m.alphaToCoverage) diagnostic.issues.push(problem("effect-coverage", "alphaToCoverage"));
      }
    } else if (transmits(m)) s.glass = true;
    else s.opaque = true;
    if (m.castShadowNode && o.castShadow && renderer.shadowMap.transmitted) s.tinted = true;
    if (diagnostic) {
      for (const slot of ["alphaHash", "alphaToCoverage", "wireframe"] as const) {
        if (!m[slot] || (effect && slot === "alphaToCoverage")) continue;
        diagnostic.coverage = "partial";
        diagnostic.issues.push(problem("ray-coverage", slot));
      }
      if (layer === "custom") diagnostic.issues.push(problem("blend-rgb", "blending"));
    }
    if (discards) hits.discards.add(material);
    if (discards || rayCutout(material)) {
      s.masked = true;
      stats.maskedGroups++;
    }
    if (group >= 0) stats.materialGroups++;
    s.triangles += count / 3;
    // The screen-facing quad is generated geometry. An observer on the
    // opposite side of the camera still sees the front of a billboard.
    // Preserve the side of real meshes and explicit back-face draws.
    const side = effect && material.side === THREE.FrontSide ? THREE.DoubleSide : material.side;
    if (diagnostic && shadowOnly) diagnostic.role = "shadow";
    parts.push({
      material,
      group,
      start,
      count,
      diagnostic,
      program: surface,
      decal,
      layer,
      side,
      discards,
      vertex: vertex ?? undefined,
    });
  };

  // Classify sections first. A failed material must not turn the other
  // sections of the same mesh into opaque occluders.
  private selectSections(
    view: View,
    o: THREE.Mesh,
    effect?: EffectObject,
    batch?: ParticleBatch,
    split?: PositionGroup,
    shadowOnly = false
  ) {
    const copies = drawInstances(o);
    // Three emits no draw for an empty instance range. Skip it before
    // compiling a material or retaining the previous frame's geometry.
    if (!copies) return;
    const issue = geometryIssue(o);
    const instanceMorph = o instanceof THREE.InstancedMesh && !!o.morphTexture;
    const pose = !issue && !batch && meshPose(o, this.input.device.limits);
    const animated = instanceMorph || pose;
    const colorMorph = animated && !!o.geometry.morphAttributes.color?.length;
    const s = this.sectionState;
    s.view = view;
    s.o = o;
    s.effect = effect;
    s.batch = batch;
    s.shadowOnly = shadowOnly;
    s.copies = copies;
    s.issue = issue;
    s.instanceMorph = instanceMorph;
    s.pose = pose;
    s.animated = animated;
    s.colorMorph = colorMorph;
    s.parts = [];
    s.glass = s.layers = s.tinted = s.opaque = s.masked = s.decals = false;
    s.triangles = 0;
    if (split) for (const d of split.draws) this.visitSection(d.material, d.group, d.start, d.count);
    else drawSections(o, this.visitSection);
    if (!s.parts.length) {
      view.stats.skippedMeshes++;
      return;
    }
    return s;
  }

  private addGroup(
    view: View,
    o: THREE.Mesh,
    effect?: EffectObject,
    batch?: ParticleBatch,
    split?: PositionGroup,
    shadowOnly = false
  ) {
    const { rays, motion } = this.input;
    const { hits, inspector, stats, preview } = view;
    const { visible, receivers: meshes } = this;
    const owner = split?.owner ?? o;
    const selection = this.selectSections(view, o, effect, batch, split, shadowOnly);
    if (!selection) return;
    const {
      parts,
      copies,
      instanceMorph,
      pose,
      animated,
      colorMorph,
      glass,
      layers,
      tinted,
      opaque,
      masked,
      decals,
      triangles,
    } = selection;
    // The camera still composites the original transparent draw. Only
    // collect rigid, alpha-blended standard materials with an unmodified
    // lighting graph. Physical transmission has its own optical path.
    if (layers && this.input.traceReflections && !shadowOnly && !animated && !effect && !batch) {
      for (const {layer, material} of parts) {
        const m = material as Surface;
        if (layer !== "normal" || material.userData.threeRTThinReflection !== true ||
            !(material as THREE.MeshStandardMaterial).isMeshStandardMaterial || m.positionNode || m.displacementMap || m.lightsNode ||
            m.envMap || m.envNode || m.opacity <= 0) continue;
        stats.thinReflections = true;
        if (!preview) {
          let selected = this.panes.get(o);
          if (!selected) this.panes.set(o, selected = new Set());
          selected.add(material);
        }
      }
    }
    if (!preview && opaque && !shadowOnly) {
      if (!split && parts.length === 1) meshes.set(o, parts[0].material);
      else {
        const previous = meshes.get(o);
        const receivers = previous instanceof Set ? previous : new Set<THREE.Material>();
        for (const part of parts)
          if (!part.layer && !part.decal && !transmits(part.material)) receivers.add(part.material);
        meshes.set(o, receivers);
      }
    }
    // Bit 2 identifies solid occluders for both AO and a soft particle's
    // depth query. It must work with AO disabled and omit other emitters.
    let mask =
      (((opaque && o.castShadow) || tinted) && (this.input.shadows || this.input.bounce) ? 1 : 0) |
      (opaque && (this.input.occlusion || this.input.bounce) ? 2 : 0) |
      ((opaque || glass || layers) && this.input.bounce ? 4 : 0) |
      (decals ? 8 : 0);
    // Pre-filter whole instances after either path budget runs out.
    // Both exhausted selects the existing solid mask. Only mixed draws
    // still need to reject individual candidate sections.
    if (this.input.bounce && (opaque || layers)) mask |= 16;
    if (this.input.bounce && (opaque || glass)) mask |= 32;
    if (shadowOnly) {
      mask &= 1;
      if (!mask) return;
    }
    // A receiver-only mesh still needs its deformed positions in the prepass.
    if (!mask && !motion && !parts[0].vertex) return;
    const track = !shadowOnly && !!motion && opaque && !!parts[0].vertex;
    const source =
      preview || batch ? o.geometry : this.geometry.align(owner, animated ? o.geometry : this.geometry.get(o), parts);
    const previous = this.sections.get(owner);
    const sections = preview ? undefined : sectionPacket(source, parts, glass && (opaque || layers || tinted), previous);
    if (sections && sections !== previous) this.sections.set(owner, sections);
    let geometry = source;
    let deformed: ReturnType<DeformationPass["add"]>;
    const first = parts[0].material as Surface;
    if (!preview && parts[0].vertex) {
      deformed = this.input.deformations.add(
        o,
        geometry,
        first,
        parts[0].vertex,
        false,
        sections,
        owner,
        pose,
        track
      );
      if (!deformed) {
        stats.skippedMeshes++;
        const receivers = meshes.get(o);
        if (receivers instanceof Set) receivers.delete(first);
        else meshes.delete(o);
        for (const part of parts) if (part.diagnostic) inspector?.reject(part.diagnostic, "position-data");
        return;
      }
      geometry = deformed.geometry;
      for (const part of parts) {
        if (first.displacementMap) part.diagnostic?.compiled.push("displacementMap");
        if (first.positionNode) part.diagnostic?.compiled.push("positionNode");
        if (instanceMorph) part.diagnostic?.compiled.push("morphTexture");
        if (pose && o instanceof THREE.SkinnedMesh) part.diagnostic?.compiled.push("skinning");
        if (pose && o.morphTargetInfluences?.length) part.diagnostic?.compiled.push("morphTargetInfluences");
        if (colorMorph && part.material.vertexColors) part.diagnostic?.compiled.push("morphColor");
      }
    }
    if (preview ? track : deformed?.track) view.vertexMotion = true;
    const participates = mask !== 0;
    // A shadow projection replaces positionNode in local space. It must
    // neither move the camera mesh nor be intersected by AO and mirrors.
    let shadowVertex: Part["vertex"];
    let hasCastShadowPos = !!first.castShadowPositionNode;
    if (!hasCastShadowPos && parts.length > 1) {
      for (let i = 1; i < parts.length; i++) {
        if ((parts[i].material as Surface).castShadowPositionNode) { hasCastShadowPos = true; break; }
      }
    }
    if (mask & 1 && hasCastShadowPos) {
      const same = first.castShadowPositionNode && first.castShadowPositionNode === first.positionNode;
      const compiled = hits.compileMaterial(first, o.geometry, copies).result;
      const projection = compiled?.shadowVertex;
      const issue = deformationIssue(o, first, projection);
      const placed = !!projection && placedVertex(o, projection);
      if (!same && !issue && projection && (!placed || rays.supportsSections)) {
        shadowVertex = projection;
        if (preview) {
          (view.projections ??= []).push({ mesh: o, grouped: placed || parts.length > 1 });
          mask &= ~1;
        }
      }
      const caster = !preview && shadowVertex
        ? this.input.deformations.add(o, source, first, shadowVertex, true, sections, owner, pose)
        : undefined;
      for (const part of parts) {
        const row = part.diagnostic;
        const slot = "castShadowPositionNode";
        if (!row || !(part.material as Surface)[slot]) continue;
        if ((same || caster) && part.material === first) row.compiled.push(slot);
        else {
          row.coverage = "partial";
          const needs = compiled?.dropped.find(d => d.slot === slot)?.needs;
          row.issues.push(problem("node", slot, needs ?? [issue ?? "shadow position data"]));
        }
      }
      if (caster) {
        const projected = parts.map(part => {
          const hit = hits.reserve(
            part.material,
            caster.geometry,
            o,
            part,
            undefined,
            caster.instances?.count,
            colorMorph
          );
          caster.register(hit);
          return { ...part, diagnostic: undefined, hit };
        });
        visible.push({
          o,
          owner,
          geometry: caster.geometry,
          mask: 1,
          parts: projected,
          sections,
          triangles,
          deformed: caster,
          shadowOnly: true,
        });
        mask &= ~1;
      }
    }
    if (layers) hits.layers = true;
    if (tinted) hits.tintedShadows = true;
    if (participates && (layers || masked || (glass && opaque) || (decals && (glass || opaque))))
      hits.candidates = true;
    if (participates && opaque && (layers || masked || glass || decals)) hits.solidCandidates = true;
    if (participates && (this.input.bounce || masked || layers)) {
      for (const part of parts) {
        part.hit = hits.reserve(
          part.material,
          geometry,
          o,
          part,
          batch,
          deformed?.instances?.count,
          colorMorph,
          source
        );
        if (batch && batch.plan.program.surface && !part.hit.info.fn) {
          stats.skippedMeshes++;
          if (part.diagnostic) inspector?.reject(part.diagnostic, "effect-input");
          batch.block = undefined;
          return;
        }
        deformed?.register(part.hit);
      }
    }
    // A compiled Fn can reveal camera callbacks hidden by a closure.
    // Decide once per draw and use the same selection for the prepass.
    if (this.input.traceReflections && opaque && !shadowOnly) {
      for (const part of parts) {
        if (part.layer || part.decal || transmits(part.material)) continue;
        let input = reflectionInput(part.material, view.untracedEnvironment, o);
        if (input === "surface" && part.hit?.info.entry.result?.cameraUpdates) input = "fallback";
        if (part.diagnostic) part.diagnostic.reflectionInput = input;
        if (input === "surface") {
          stats.reflectionGuide = true;
          if (!preview) this.reflectionSurfaces.add(part.material);
        }
      }
    }
    if (preview) {
      // Placed geometry shares a slot across all copies. Rigid instances
      // each need a transform in the secondary hit queue.
      const placed = !!parts[0].vertex && placedVertex(o, parts[0].vertex);
      if (mask) preview.slots += !placed && o instanceof THREE.InstancedMesh ? copies : 1;
      for (const vertex of [parts[0].vertex, shadowVertex]) {
        if (vertex)
          this.input.deformations.preview(
            preview.vertices,
            o,
            vertex,
            parts.map(part => part.hit),
            pose,
            track && vertex === parts[0].vertex
          );
      }
      if (mask) preview.groups ||= (parts.length > 1 || placed) && !!parts[0].hit;
      return;
    }
    if (effect) stats.effectInstances += batch?.count ?? (o as THREE.InstancedMesh).count;
    if (batch) stats.particleBatches++;
    visible.push({ o, owner, geometry, mask, parts, sections, triangles, deformed, batch, shadowOnly });
  }

  // Estimate the full scene before excluding pending materials. Submission
  // still checks transforms, shadow layers and the actual (possibly sparse) slots.
  pendingLayout(hits: BounceMaterials): TraceEstimate {
    let groups = false, slots = 0;
    for (const { o, parts, deformed, mask } of this.visible) {
      if (!mask || (mask === 1 && !hits.shadowLayers.caster(o))) continue;
      groups ||= !!parts[0].hit && (parts.length > 1 || !!deformed?.instances);
      slots += !deformed?.instances && o instanceof THREE.InstancedMesh ? drawInstances(o) : 1;
    }
    return { groups, slots };
  }

  submit(camera: THREE.Camera, view: View) {
    const { renderer, rays, motion } = this.input;
    const { matrix, local, visible } = this;
    const { hits, inspector, stats, particles, pending } = view;
    const waiting = pending && new Set<THREE.Mesh>();
    for (const {
      o,
      owner,
      geometry,
      mask: categories,
      parts,
      sections,
      triangles,
      deformed,
      shadowOnly,
      batch: particle,
    } of visible) {
      // Filter just the shadow bit. A camera-visible mesh can still be hit
      // by AO and reflection rays when a light excludes its layer.
      let mask = categories & 1 ? (categories & ~1) | hits.shadowLayers.caster(o) : categories;
      // A cutout with no compiled case must not block rays as a solid.
      // Preserve its camera draw, animation and history. Exclude the entire
      // instance when any of its material sections needs the new switch.
      if (mask && pending && parts.some(p => p.hit && pending.has(p.hit.values[7]))) {
        mask = 0;
        waiting?.add(o);
        for (const part of parts) if (part.diagnostic) inspector?.reject(part.diagnostic, "surface-compiling");
      }
      if (inspector)
        for (const part of parts) {
          if (part.diagnostic && part.hit)
            hits.describe(inspector, part.diagnostic, part.material, geometry, part.hit.info);
        }
      const p = geometry.getAttribute("position") as THREE.BufferAttribute;
      const placed = deformed?.instances;
      // A standard pose or a bounded position program preserves active
      // triangles. The native side separately checks topology and indices.
      const deforming =
        !!deformed &&
        !shadowOnly &&
        !particle &&
        (deformed.refittable ||
          ((!!deformed.pose || !!(o instanceof THREE.InstancedMesh && o.morphTexture)) &&
            !parts.some(({ material }) => (material as Surface).positionNode || (material as Surface).displacementMap)));
      const idx = particle ? null : (placed?.index ?? geometry.index);
      const positions = mask ? (particle?.buffer ?? deformed?.buffer ?? attributeBuffer(renderer, p, 1)) : null;
      const indices = mask && idx ? attributeBuffer(renderer, idx, 2) : null;
      const instances = o instanceof THREE.InstancedMesh ? o : null;
      const tint = instances?.instanceColor;
      const count = placed?.count ?? (instances ? drawInstances(instances) : 1);
      const array = Array.isArray(o.material);
      const first = parts[0];
      // A material used by several groups shares a single motion identity.
      const tracks = array && motion ? new Map<THREE.Material, NonNullable<Part["history"]>>() : undefined;
      if (motion && !shadowOnly)
        for (const part of parts) {
          if (part.decal || part.layer || transmits(part.material)) continue;
          part.history = tracks?.get(part.material) ?? motion.register(o, count, array ? part.material : undefined, !!placed);
          tracks?.set(part.material, part.history);
        }
      const history = first.history;
      // DynamicDrawUsage re-uploads even if the attribute version did not change.
      const pv =
        particle?.revision ?? deformed?.revision ?? (p.usage === THREE.DynamicDrawUsage ? this.frame : p.version);
      const iv = idx?.usage === THREE.DynamicDrawUsage ? this.frame : (idx?.version ?? 0);
      // A rigid object already moving in the previous frame has its last
      // world matrix in the motion table. While it keeps moving the full
      // update is mandatory, so avoid maintaining a second snapshot.
      const prior = !instances && !deformed && history?.instances[0];
      const moving = prior && prior.moved && !prior.matrix.equals(o.matrixWorld);
      const batch =
        !moving && !deformed && !particle && owner === o && o.count === count && positions && rays.retain
          ? this.instances.begin(o, this.frame, geometry, positions, indices, mask, history, sections, tracks)
          : undefined;
      const reuse = this.input.reflections?.mode === "hit-reuse";
      const start = stats.instances;
      // Object3D.id is independent of traversal order. Reserve 20 bits for the instance.
      // A separate projection gets the last key in this object's range,
      // leaving the low keys available for ordinary instanced placement.
      const base = owner.id * 0x100000 + (shadowOnly && o.layers.test(camera.layers) ? 0xfffff : 0);
      if (placed) {
        // The compute pass already applied the instance matrices. A shared
        // BLAS can use a single section for consecutive complete copies.
        const world = o.matrixWorld,
          det = world.determinant();
        if (!Number.isFinite(det) || det === 0) continue;
        const range = geometry.index?.count ?? p.count;
        const packet = placed.packet(range, sections);
        const slot = positions
          ? rays.add(
              base,
              positions,
              deformed.total,
              pv,
              indices,
              placed.indexCount,
              idx?.array.BYTES_PER_ELEMENT ?? 0,
              iv,
              mask,
              world.elements,
              packet.sections,
              deforming
            )
          : -1;
        if (tracks) {
          for (const [material, track] of tracks)
            for (let i = 0; i < track.instances.length; i++)
              motion!.add(o, track, i, world, geometry, material, deformed.historyRevision);
        } else if (history) {
          for (let i = 0; i < history.instances.length; i++)
            motion!.add(o, history, i, world, geometry, undefined, deformed.historyRevision);
        }
        if (slot >= 0 && first.hit) {
          const shared = !!packet.trianglesPerCopy && !reuse && (!tint || !!first.hit.attr?.morphed);
          hits.startGroup(slot, packet.trianglesPerCopy, shared);
          for (let i = 0; i < (shared ? 1 : count); i++) {
            for (const part of parts) {
              const data = hits.surface(part.hit!, part.start / 3, part.decal, part.side, part.layer, (i * range) / 3);
              const id = reuse ? part.history?.instances[i]?.id : undefined;
              hits.add(data, slot, part.hit!.attr?.morphed ? undefined : (tint ?? undefined), i, id, true);
            }
          }
        }
        if (slot >= 0) {
          stats.instances++;
          stats.triangles += triangles * count;
        }
        continue;
      }
      const surface = first.hit && parts.length === 1
        ? hits.surface(first.hit, first.start / 3, first.decal, first.side, first.layer)
        : undefined;
      // Compare the shared surface before applying a per-instance tint.
      // Group rows, unlike ordinary hit rows, are packed in traversal order.
      const sameSurface = surface && batch?.sameSurface(surface) && !(history?.recolored && reuse);
      // Short pools cost less to visit directly than to scan for runs.
      const runs = count >= 32 && !tracks && (!first.hit || sameSurface) && rays.retainRange
        ? batch?.slots : undefined;
      for (let i = 0; i < count; i++) {
        let slot = batch ? batch.slots[i] : CHANGED;
        const retained = slot !== CHANGED;
        if (retained) {
          if (slot < 0) continue;
          if (runs && i + 1 < count && runs[i + 1] >= 0) {
            // Split at edited copies and singular transforms. Retained slot
            // IDs may still be sparse after removals or a pool resize.
            let end = i + 2;
            while (end < count && runs[end] >= 0) end++;
            const highest = rays.retainRange!(runs, i, end);
            if (history) motion!.retainRange(history, i, end);
            if (first.hit) hits.retain(highest);
            stats.reusedInstances += end - i;
            stats.instances += end - i;
            i = end - 1;
            continue;
          }
          rays.retain!(slot);
          if (tracks) {
            for (const track of tracks.values()) motion!.retain(track, i);
          } else if (history) motion!.retain(history, i);
          stats.reusedInstances++;
        } else {
          if (instances) {
            instances.getMatrixAt(i, local);
            matrix.multiplyMatrices(o.matrixWorld, local);
          }
          const world = instances ? matrix : o.matrixWorld;
          const det = world.determinant();
          if (!Number.isFinite(det) || det === 0) {
            if (batch) batch.slots[i] = -1;
            continue;
          }
          if (tracks) {
            for (const [material, track] of tracks)
              motion!.add(o, track, i, world, geometry, material, deformed?.historyRevision);
          } else if (history) motion!.add(o, history, i, world, geometry, undefined, deformed?.historyRevision);
          if (!positions) continue;
          slot = rays.add(
            base + i,
            positions,
            particle ? particle.vertices : p.count,
            pv,
            indices,
            idx?.count ?? 0,
            idx?.array.BYTES_PER_ELEMENT ?? 0,
            iv,
            mask,
            world.elements,
            sections,
            deforming
          );
          if (batch) batch.slots[i] = slot;
        }
        if (first.hit) {
          if (!surface) {
            hits.startGroup(slot);
            for (const part of parts) {
              const data = hits.surface(part.hit!, part.start / 3, part.decal, part.side, part.layer);
              hits.add(data, slot, tint ?? undefined, i, reuse ? part.history?.instances[i]?.id : undefined, true);
            }
          } else if (retained && sameSurface) hits.retain(slot);
          else hits.add(surface, slot, tint ?? undefined, i, reuse ? history?.instances[i]?.id : undefined);
        }
        stats.instances++;
      }
      stats.triangles += triangles * (stats.instances - start);
    }
    stats.pendingMeshes = waiting?.size ?? 0;
    visible.length = 0;
    this.input.deformations.end();
    particles.end();
    this.geometry.end();
    stats.preparedVertexBytes = this.geometry.preparedBytes;
  }

  commit() {
    this.instances.commit(this.frame);
  }
  dispose() {
    this.instances.clear();
    this.geometry.dispose();
    this.receivers.clear();
    this.reflectionSurfaces.clear();
    this.shadowCandidates.length = 0;
    this.visible.length = 0;
    const s = this.sectionState;
    s.view = null as unknown as View;
    s.o = null as unknown as THREE.Mesh;
    s.effect = undefined;
    s.batch = undefined;
    s.parts = [];
  }
}
