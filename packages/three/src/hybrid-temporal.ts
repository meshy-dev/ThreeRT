import { bounceHistoryWGSL } from "./hybrid-occlusion.ts";
import { reflectionSpatial, reflectionTemporal } from "./hybrid-reflection-filter.ts";
import { readReflectionDebug, type ReflectionDebugGrid, type ReflectionDebugView } from "./hybrid-reflection-debug.ts";
import { resizeHistory } from "./hybrid-regrid.ts";
import * as THREE from "three/webgpu";
import { classifyHistory, historyCoordinates, reflectionHistory } from "./hybrid-history.ts";
import { SkyHistory, skyMotionWGSL } from "./hybrid-sky-motion.ts";
import { directPlan, type FramePlan } from "./hybrid-frame-plan.ts";
import type { Handle, RenderGraph, Resources } from "./hybrid-graph.ts";
import type { Kernel } from "./hybrid-shader.ts";
import { LightRegions, regionWGSL } from "./hybrid-relight.ts";
import { LightHistory } from "./hybrid-light-history.ts";
import { MotionTable } from "./hybrid-motion.ts";
import { pixelsWGSL } from "./hybrid-pixels.ts";
import type { ViewProgram } from "./hybrid-variant.ts";
import type { ViewParams } from "./hybrid-view.ts";

// Read history only from the surface visible at the reprojected point.
// The integer guide preserves the previous device depth and identity exactly.
// motion.xy is current-to-previous displacement in render pixels (no jitter).
/** The motion of every pixel, and the light of the last frames at it. */
export function temporalWGSL(view: ViewProgram) {
  const { deformed, guide, filterIrradiance, reflectionDenoising: independent, interleavedAO, interleavedGI, probes } = view;
  const bounce = !!view.paths, adaptive = view.sampling === "adaptive";
  return /* wgsl */ `
${pixelsWGSL(view)}
@group(0) var raw: texture_2d<f32>;
@group(0) var visibility: texture_storage_2d<rgba8unorm, write>;
${bounce || interleavedGI ? `@group(0) var diffuseIn: texture_2d<f32>;
@group(0) var diffuseOut: texture_storage_2d<rgba16float, write>;` : ""}
${bounce ? `@group(0) var specularIn: texture_2d<f32>;
@group(0) var specularOut: texture_storage_2d<rgba16float, write>;` : ""}
${interleavedGI ? "@group(0) var wideIn: texture_2d<f32>;" : ""}
${historyCoordinates}
${skyMotionWGSL}
${deformed ? `@group(0) var vertexDelta: texture_2d<f32>;` : ""}
fn previousPose(p:vec2i, world:vec3f) -> vec4f {
  return vec4f(world${deformed ? " + textureLoad(vertexDelta,p,0).xyz" : ""},1);
}
${regionWGSL}
@group(0) var oldGuide: texture_2d<u32>;
@group(0) var newGuide: texture_storage_2d<rgba32uint, write>;
@group(0) var velocityOut: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8,8)
fn reproject(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(depth);
  if (any(gid.xy >= size)) { return; }
  let px = vec2i(gid.xy);
  let z = textureLoad(depth, px, 0);
  let attr = textureLoad(normals, px, 0);
  let row = movementAt(attr);
  ${guide ? `let surface = textureLoad(reflectionSurface,px,0);
  let tag = reflectionTag(surface);` : ""}
  let id = select(0u, u32(row.info.x), z < 1.0);
  ${adaptive ? "var flags = FULL_BUDGET;" : ""}
  var age = 1u;
  var relit = false;
  var velocity = vec2f(0);
  let hasMotion = params.hasPreviousView != 0u && id > 0u;
  if (hasMotion) {
    let w = vec4f(unproject(px, size, z).xyz, 1.0);
    // A light switch can affect both sides of a subpixel edge. Test its
    // region even where the old ray guide hit a different surface.
    let localLimit = localAge(w.xyz, 255u);
    relit = localLimit == 1u;
    let pose = previousPose(px,w.xyz);
    let prevWorld = vec4f(dot(row.x,pose), dot(row.y,pose), dot(row.z,pose), 1.0);
    let prevClip = params.previousClipFromWorld * prevWorld;
    let prevNdc = prevClip.xyz / max(0.000001,prevClip.w);
    let prevPixel = (prevNdc.xy * vec2f(0.5,-0.5) + 0.5) * vec2f(size);
    velocity = historyVelocity(prevPixel - (vec2f(px) + 0.5));
    if (params.hasHistory != 0u && prevClip.w > 0.0 && prevNdc.z >= 0.0 && prevNdc.z < 1.0 &&
        all(prevPixel >= vec2f(0)) && all(prevPixel < vec2f(size))) {
      let q = historyPixel(px,size,velocity);
      let prev = textureLoad(oldGuide, q, 0);
      let normal = decodeOct(unpack2x16snorm(prev.y));
      let uv = (vec2f(q) + 0.5) / vec2f(size);
      let prevVisible = worldFromDepth(params.previousWorldFromClip, uv, bitcast<f32>(prev.x));
      let delta = prevVisible.xyz / prevVisible.w - prevWorld.xyz;
      // Reject disocclusions in world units, measured along the old plane.
      let tolerance = max(0.0005, 1.75 * prevClip.w / f32(size.y));
      if (prev.z == id && dot(normal, decodeOct(attr.xy)) > 0.87 &&
          abs(dot(delta,normal)) < tolerance && length(delta) < tolerance * 10.0) {
        let previousAge = prev.w & 255u;
        age = min(localLimit, min(previousAge + 1u, params.historyLimit));
        ${adaptive ? `// Geometry may still match after a local lighting reset. Only trust the
        // old budget when the lighting accumulator can use the same history.
        if (age > 1u && all(px == sourcePixel(px/stride,size))) {
          let dir = normalize(params.eye-w.xyz*params.perspective);
          ${guide ? `let lobe = resolvedLobe(surface,vec4f(decodeOct(attr.xy),row.info.y));
          let info = vec4f(row.info.x,lobe.w,row.info.zw);
          flags = budgetFlags(q,length(velocity),info,dot(dir,lobe.xyz),select(-1.0,surface.w,surface.z >= 0.0),previousAge >= 2u);
          if (!sameReflection(tag,prev.w)) { flags |= FULL_REFLECTION | SECOND_REFLECTION; }` :
          "flags = budgetFlags(q, length(velocity), row.info, dot(dir,decodeOct(attr.xy)), -1.0, previousAge >= 2u);"}
        }` : ""}
      }
    }
  } else if (z == 1.0 && params.skyMoves != 0u) {
    // Only supply motion to reconstruction. Keep ID zero and age one
    // so the background cannot inherit a receiver's lighting or color.
    velocity = skyVelocity(px,size);
  }
  ${adaptive && bounce ? `// Diffuse rays light the widest lobe too. Without them it needs its own.
  if (params.diffuseRays > 0u && (row.skipReflection${guide ? " || (surface.z >= 0.0 && surface.w < 0.0)" : ""})) { flags |= SKIP_REFLECTION; }` : ""}
  textureStore(newGuide, px, vec4u(bitcast<u32>(z), pack2x16snorm(attr.xy), id, age${guide ? " | tag" : ""}));
  // Zero marks a hard shading change for native reconstruction. Like age
  // one it has no lighting history. Keep the new guide's actual age above.
  let lightingAge = select(f32(age), 0.0, relit);
  textureStore(velocityOut, px, vec4f(velocity, lightingAge, ${adaptive ? "f32(flags)" : "z"}));
}

@group(0) var previousMask: texture_2d<f32>;
${bounce ? `
@group(0) var previousDiffuse: texture_2d<f32>;
@group(0) var previousSpecular: texture_2d<f32>;` : interleavedGI ? "@group(0) var previousDiffuse: texture_2d<f32>;" : ""}

${adaptive ? classifyHistory(bounce) : ""}
${bounce ? reflectionHistory(guide,independent) : ""}
${independent ? reflectionTemporal : ""}
// Radiance and its validated history coordinate travel together. Only
// reflection returns acceptance in alpha. Preserve every other channel.
const MASK_SIGNAL = 0u;
const DIFFUSE_SIGNAL = 1u;
const REFLECTION_SIGNAL = 2u;
fn bounded(image: texture_2d<f32>, previous: texture_2d<f32>, p: vec2i, q: vec2i, filtered: vec4f,
    weight: f32, bias: f32, spread: f32, sharp: f32, incident: bool, signal: u32, signalStride: i32) -> vec4f {
  let masks = signal == MASK_SIGNAL;
  let value = textureLoad(image, p, 0);
  if (weight <= 0.0 && !incident) { return value; }${filterIrradiance ? `
  // Filter only this frame's incident diffuse estimate. Never diffuse
  // history, material colour, direct shadows or a view-dependent lobe.
  let size = textureDimensions(image);
  var center = vec3f(0);
  var face = vec3f(0);
  var tolerance = 0.0;
  var surfaceId = 0u;
  var irradiance = value.rgb;
  var support = 1.0;
  if (incident) {
    let z = textureLoad(depth,p,0);
    if (z>=1.0) { return value; }
    let attr = textureLoad(normals,p,0);
    surfaceId = rowId(attr);
    face = decodeOct(attr.xy);
    let world = unproject(p,size,z);
    center = world.xyz;
    // A third of a pixel in world units at the receiver.
    tolerance = max(1e-5,abs(world.w)*length(params.worldFromClip[1].xyz)*(2.0/3.0)/f32(size.y));
  }` : ""}
  let difference = value.rgb-filtered.rgb;
  let contrast = dot(difference,difference);
  let reactiveWeight = max(sharp, select(0.0, 1.0, params.lightChanged != 0u || params.regionCount > 0u));
  let reactive = reactiveWeight > 0.0 && (contrast > 1e-5 || (masks && value.a != filtered.a));
  var change = vec4f(0.0);${independent ? `
  var projectedSquare = 0.0;
  // Motion tightens the history bounds, but the current samples still
  // share a ray footprint. Estimate changes across it even during a pan.
  let lobe = select(0.0,1.0-sharp,signal == REFLECTION_SIGNAL);` : ""}
  var lo = value;
  var hi = value;
  let limit = vec2i(textureDimensions(image)) - 1;
  // Adjacent resolved pixels share nearly all the same rays. For broad
  // lobes use the radius of the spatial kernel to estimate the range of
  // current light. Reuse these taps for diffuse light just outside the
  // radius-two resolve, rejecting other surfaces and strong light edges.
  let jump = select(1 + i32(round(${independent ? "max(spread,lobe)" : "spread"} * f32(2 * signalStride - 1))),3*signalStride,incident);
  for (var i = 0; i < 4; i++) {
    let d = array<vec2i,4>(vec2i(0,1),vec2i(0,-1),vec2i(1,0),vec2i(-1,0))[i];
    let tap = clamp(p+d*jump,vec2i(0),limit);
    let c = textureLoad(image,tap,0);${filterIrradiance ? `
    if (incident) {
      let z = textureLoad(depth,tap,0);
      let attr = textureLoad(normals,tap,0);
      if (z<1.0 && surfaceId==rowId(attr)) {
        let n = decodeOct(attr.xy);
        let delta = unproject(tap,size,z).xyz-center;
        let error = max(abs(dot(delta,n)),abs(dot(delta,face)));
        if (dot(n,face)>0.955 && error<tolerance) {
          let contrastRatio = length(c.rgb-value.rgb)/(0.08+length(c.rgb+value.rgb));
          let w = 0.65*(1.0-smoothstep(0.5,0.96,contrastRatio));
          support += w;
          irradiance += c.rgb*w;
        }
      }
    }` : ""}
    if (reactive) {
      let delta = c-textureLoad(previous,clamp(q+d*jump,vec2i(0),limit),0);
      change += delta;${independent ? `
      if (lobe > 0.0) {
        let projection = dot(difference,delta.rgb);
        projectedSquare += projection*projection;
      }` : ""}
    }
    lo = min(lo,c);
    hi = max(hi,c);
  }
  // A sparse emitter can miss the whole local footprint. Only when it is
  // nearly black, check a wider ring before discarding a valid weak signal.
  if (jump > 1 && all(max(abs(lo.rgb),abs(hi.rgb)) <= vec3f(bias))) {
    for (var i = 0; i < 4; i++) {
      let d = array<vec2i,4>(vec2i(1,1),vec2i(1,-1),vec2i(-1,1),vec2i(-1,-1))[i];
      let c = textureLoad(image,clamp(p+d*(2*jump),vec2i(0),limit),0);
      lo = min(lo,c);
      hi = max(hi,c);
    }
  }
  // A rapidly changing light or reflection can move independently of the
  // receiving surface. Limit its old radiance to the current neighbourhood.
  // A black neighbourhood must remain black when a light goes out.
  // Bound the absolute tolerance by the observed signal in each channel.
  let magnitudeBound = max(abs(lo),abs(hi));
  let pad = (hi - lo) * mix(0.25,0.5,spread) + min(vec4f(bias),magnitudeBound) + magnitudeBound * (0.12 * spread);
  ${interleavedAO ? `// A frame has occlusion samples in a quarter of the cells. Their spread is noise, not the bounds of the signal.
  let slack = select(vec4f(0),vec4f(0,0,0,0.35),masks);
  let old = clamp(filtered,lo-pad-slack,hi+pad+slack);` : "let old = clamp(filtered,lo-pad,hi+pad);"}
  // These four channels are three unrelated lights and AO. Culling an
  // unlit source must not change a neighbouring source's history weight.
  // The one-dimensional counterpart of the RGB projection below is a
  // signed shift, with an independent footprint and scale per channel.
  if (masks) {
    // A reassigned channel has no history. AO and unchanged lights survive.
    let maskWeight = min(vec4f(weight),vec4f(params.shadowHistory,1.0));
    if (!reactive) { return mix(value,old,maskWeight); }
    let shift = max(vec4f(0),sign(value-filtered)*change*0.25);
    let magnitude = vec4f(0.05)+max(abs(value),abs(filtered))+select(0.20,0.48,signalStride==2)*(hi-lo);
    let threshold = vec4f(select(0.18,0.35,signalStride==2));
    let trust = vec4f(1)-reactiveWeight*smoothstep(threshold,threshold+vec4f(0.24),shift/magnitude);
    return mix(value,old,maskWeight*trust);
  }
  var radianceWeight = weight;
  var confidence = 1.0;
  if (reactive) {
    // A changing reflection can move independently of the reflector.
    // Opposing errors cancel under sampling noise. A coherent shift
    // across the same taps indicates stale radiance, even for equal
    // luminance color changes or transparent layers at a fixed depth.
    let shift = max(0.0,dot(difference,change.rgb*0.25))*inverseSqrt(contrast);${independent ? `
    let centerShift = sqrt(contrast);
    let signalShift = reflectionShift(shift,0.25*projectedSquare/contrast,centerShift,lobe);
    // A moving reflected feature can be far outside the receiver's
    // motion bounds. Shorten the radiance tail towards four observations
    // only when the centre and its neighbours agree on a relative shift.
    // The reprojection can still be valid, so keep the variance history.
    if (signal == REFLECTION_SIGNAL && weight > 0.75) {
      let meanLevel = 0.5*(length(value.rgb)+length(filtered.rgb))+bias;
      let lag = smoothstep(0.125,0.5,min(signalShift,centerShift)/meanLevel);
      radianceWeight = mix(weight,0.75,lag);
    }` : ""}
    // The rotating 2x2 grid needs a wider tolerance for stochastic
    // coverage. A broad reflection has already discounted that variation
    // using its observed scatter. Applying both allowances leaves trails.
    let coverage = select(0.0,${independent ? "1.0-lobe" : "1.0"},signalStride==2);
    let footprint = length(hi.rgb-lo.rgb);
    let magnitude = 0.05+max(length(value.rgb),length(filtered.rgb))+mix(0.20,0.48,coverage)*footprint;
    let threshold = mix(0.18,0.35,coverage);
    confidence -= reactiveWeight*smoothstep(threshold,threshold+0.24,${independent ? "signalShift" : "shift"}/magnitude);
  }
  let result = mix(${filterIrradiance ? "vec4f(irradiance/support,value.a)" : "value"},old,radianceWeight*confidence);
  return vec4f(result.rgb,select(result.w,confidence,signal == REFLECTION_SIGNAL));
}

@compute @workgroup_size(8,8)
fn accumulate(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(velocity);
  if (any(gid.xy >= size)) { return; }
  let p = vec2i(gid.xy);
  let v = textureLoad(velocity,p,0);
  let q = historyPixel(p,size,v.xy);
  let speed = length(v.xy);
  let weight = select(0.0, min(1.0 - 1.0/max(1.0,v.z), 0.94), params.accumulates != 0u);
  textureStore(visibility,p,bounded(raw,previousMask,p,q,textureLoad(previousMask,q,0),
    weight,0.025,0.0,0.0,false,MASK_SIGNAL,shadowStride));
  ${interleavedGI ? bounceHistoryWGSL : ""}
  ${bounce ? `
  // Keep the original tight bounds on fast motion and smooth mirrors.
  let stable = 1.0 - smoothstep(0.2,5.0,speed);
  ${probes ? `// Light from the probes is a plain average of ten frames. Without any, the history counts for more.
  let taken = textureLoad(diffuseIn,p,0);
  let frames = select(0.0, min(max(v.z,1.0)-1.0,10.0), params.accumulates != 0u);
  let part = 1.0/(1.0+frames*select(1.0,4.0,taken.r < 0.0));
  let diffuse = vec4f(mix(textureLoad(previousDiffuse,q,0).rgb,max(taken.rgb,vec3f(0)),part),taken.a);` : `let diffuse = bounded(diffuseIn,previousDiffuse,p,q,textureLoad(previousDiffuse,q,0),
    weight,0.015,stable,0.0,${filterIrradiance},DIFFUSE_SIGNAL,diffuseStride);`}
  let rough = textureLoad(diffuseIn,p,0).a;
  let broad = smoothstep(0.06,0.34,rough) * stable;
  let sharp = 1.0-smoothstep(MIRROR_WIDTH,0.17,rough);
  // In a half-rate view only one phase in four has a ray centred on
  // this pixel. Trust an established, stationary footprint longer. A
  // rejected guide always starts at age one with zero weight.
  let trust = select(0.0,0.5,reflectionStride==2)*stable*smoothstep(4.0,10.0,v.z);
  let mirror = mirrorHistory(p,q,size,weight+(1.0-weight)*trust,v.xy);
  ${independent ? `let history = reflectionSample(p,q,mirror,rough,v.z,v.xy);
  let specQ = history.pixel;
  let prior = history.color;
  let trustWeight = history.weight;` : `let specQ = vec2i(floor(mirror.xy+0.5));
  var prior = textureLoad(previousSpecular,specQ,0);
  if (sharp > 0.0 && mirror.z > 0.0) { prior = previousReflection(mirror.xy,specQ,prior); }
  let trustWeight = mirror.z;`}
  ${probes ? "var" : "let"} radiance = bounded(specularIn,previousSpecular,p,specQ,prior,
    trustWeight,0.006,broad,sharp,false,REFLECTION_SIGNAL,reflectionStride);
  ${probes ? `if (rough >= 0.4) {
    // A surface that was smooth has a history of rays, and shows a sharp image.
    let before = textureLoad(previousSpecular,q,0);
    radiance = vec4f(mix(before.rgb,textureLoad(specularIn,p,0).rgb,select(1.0,part,before.w < 0.0)),radiance.w);
  }` : ""}
  ${independent ? "let moments = updateReflection(p,history,v.z,select(0.0,radiance.w,trustWeight>0.0),rough);" : ""}
  ${adaptive ? `let residual = encodeResidual(p,q,specQ,v.z,${independent ? "reflectionRisk(moments)" : "0.0"});
  textureStore(diffuseOut,p,vec4f(diffuse.rgb,residual));` : "textureStore(diffuseOut,p,diffuse);"}
  // Reprojection needs the current hit distance, never a trail of old depths.
  textureStore(specularOut,p,vec4f(radiance.rgb,textureLoad(specularIn,p,0).w));` : ""}
}
${independent ? reflectionSpatial(guide, probes) : ""}
`;
}

// The lighting of the last frame, by the names in the shader.
const histories = ["previousMask", "previousDiffuse", "previousSpecular"];

interface Reprojection {
  velocity: Handle<GPUTexture>;
  /** The surfaces that the last frame showed, and those of this one. */
  last: Handle<GPUTexture>;
  surfaces: Handle<GPUTexture>;
}

// The stable output textures belong to Three's lighting context. A second
// pair of guides and one copy of each resolved signal retain the last frame.
export class TemporalFilter {
  readonly motion: MotionTable;
  private readonly previousJitter = new THREE.Vector2();
  // What made the light of the last prepared frame. Empty where a provider keeps it.
  private source = "";
  readonly accumulateLighting: boolean;
  private readonly vp = new THREE.Matrix4();
  private readonly worldFromClip = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly position = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly current = new THREE.Quaternion();
  private readonly guides: GPUTexture[] = [];
  private readonly history: GPUTexture[] = [];
  private readonly moments: GPUTexture[] = [];
  private signal?: GPUTexture;
  private readonly device: GPUDevice;
  private readonly limit: number;
  private camera?: THREE.Camera;
  private scene?: THREE.Scene;
  private target?: THREE.RenderTarget | null;
  readonly lighting = new LightHistory();
  readonly regions = new LightRegions();
  /** How many regions of the frame are of moving surfaces. */
  movingRegions = 0;
  private projectionScale = 1;
  private parity = 0;
  private frame = 0;
  private historyFrames = 0;
  private readonly shadowIds = [-1, -1, -1];
  private readonly shadowAges = [0, 0, 0];
  private readonly sky = new SkyHistory();
  velocity?: GPUTexture;

  constructor(device: GPUDevice, limit: number, accumulateLighting = true, validateColor = false, packCopies = !validateColor) {
    this.device = device;
    this.motion = new MotionTable(validateColor, packCopies);
    this.limit = limit;
    this.accumulateLighting = accumulateLighting;
  }

  readDebug(view: ReflectionDebugView, grid: ReflectionDebugGrid) {
    const state = this.moments[this.parity];
    if (!this.signal || !this.source || !this.historyFrames || !this.velocity || !state) return null;
    return readReflectionDebug(this.device, view, [this.velocity, this.signal, this.history[2], state], this.limit, grid);
  }

  get reflectionBytes() {
    const image = this.moments[0];
    return image ? image.width * image.height * this.moments.length * 4 : 0;
  }

  // Motion guides may exist without a lighting history. A joint provider
  // takes ownership only for views where it actually runs.
  keepsLight(plan: FramePlan) {
    return this.accumulateLighting && !plan.joint;
  }

  // After prepare(), the view sequence includes the current frame.
  // A lighting cut can restart radiance without interrupting motion.
  get hasPreviousView() {
    return this.frame > 1;
  }

  reset() {
    this.frame = this.historyFrames = 0;
  }

  // A light edit invalidates old radiance. Preserve the sample sequence so
  // an animated light cannot pin a half-resolution pass to one subpixel.
  invalidateLighting() {
    this.historyFrames = 0;
  }

  hasView(scene: THREE.Scene, camera: THREE.Camera) {
    return this.scene === scene && this.camera === camera;
  }

  prepare(params: ViewParams, scene: THREE.Scene, camera: THREE.Camera, target: THREE.RenderTarget | null, lights: THREE.Light[], sceneLights?: readonly THREE.Light[], emission = false, sky?: THREE.Texture, plan = directPlan, source = "rays") {
    // Local light regions feed the motion guides even when a provider
    // owns the denoised image.
    const { regions } = this;
    const overflow = regions.update(params,sceneLights ?? lights,this.lighting.writer,emission);
    const cut = this.lighting.update(params, scene, lights, sceneLights, regions) || overflow;
    this.movingRegions = this.motion.bounds.append(params);
    camera.getWorldPosition(this.position);
    camera.getWorldQuaternion(this.current);
    const scale = camera.projectionMatrix.elements[5]!;
    // A camera cut discards screen-space history. A recent, unchanged
    // world surface can still be valid when the camera turns back.
    // The signals are filtered together, so they are valid together: all of them come from the last frame and were
    // made the same way. A provider that gives up has kept no light here to go on from.
    const made = this.keepsLight(plan) ? source : "";
    if (made !== this.source) this.releaseLight();
    if (cut || this.scene !== scene || made !== this.source) this.invalidateLighting();
    this.source = made;
    if (this.motion.renewed || this.scene !== scene || this.camera !== camera || this.target !== target) this.reset();
    else if (Math.abs(this.rotation.dot(this.current)) < 0.94 || this.eye.distanceToSquared(this.position) > 16 ||
        Math.abs(1 - scale / this.projectionScale) > 0.18) this.reset();
    for (let i = 0; i < this.shadowIds.length; i++) {
      const id = lights[i]?.id ?? -1;
      const kept = this.historyFrames > 0 && id >= 0 && this.shadowIds[i] === id;
      // A receiver can be older than its lamp's place in this channel. Cap
      // the weight at a plain average of the frames the lamp has been here.
      // After a full reset the receiver's own age already does the same.
      const age = this.shadowAges[i] = kept ? Math.min(this.shadowAges[i]! + 1, this.limit)
        : this.historyFrames > 0 ? 0 : this.limit;
      params.shadowHistory[i] = !kept ? 0 : age < this.limit ? age / (age + 1) : 1;
      this.shadowIds[i] = id;
    }
    // A radiance change doesn't invalidate geometric motion.
    const frame = this.frame++;
    params.hasPreviousView = Number(this.hasPreviousView);
    const stableSky = this.sky.update(scene, this.motion.hasBundle ? undefined : sky);
    params.skyMoves = Number(this.hasPreviousView && stableSky && !this.rotation.equals(this.current));
    this.camera = camera;
    this.target = target;
    this.scene = scene;
    this.eye.copy(this.position);
    this.rotation.copy(this.current);
    this.projectionScale = scale;
    this.vp.toArray(params.previousClipFromWorld);
    this.worldFromClip.toArray(params.previousWorldFromClip);
    this.vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.worldFromClip.fromArray(params.worldFromClip);
    // Rotate samples and visit all four half-resolution sub-pixels.
    params.frame = this.accumulateLighting ? frame % 65536 : 0;
    params.hasHistory = Number(this.historyFrames > 0);
    params.historyLimit = this.limit;
    params.accumulates = Number(!!made);
    params.jitter.set(plan.jitter);
    this.previousJitter.toArray(params.previousJitter);
    this.previousJitter.set(...plan.jitter);
    params.phase = this.accumulateLighting ? [0, 3, 1, 2][frame % 4]! : 0;
    this.historyFrames = Math.min(this.historyFrames + 1, this.limit);
    return this.historyFrames;
  }

  /** Where the surfaces were in the last frame. */
  reproject(graph: RenderGraph, kernel: Kernel, shared: Resources, outputs: readonly Handle<GPUTexture>[]): Reprojection {
    const image = outputs[0].resource!, storage = GPUTextureUsage.STORAGE_BINDING;
    this.velocity ??= this.texture(image, "rgba16float", storage);
    this.guides[0] ??= this.texture(image, "rgba32uint", storage);
    this.guides[1] ??= this.texture(image, "rgba32uint", storage);
    const velocity = graph.import("velocity", this.velocity);
    const last = graph.import("last surfaces", this.guides[this.parity]), surfaces = graph.import("surfaces", this.guides[1 - this.parity]);
    const table: Resources = { ...shared, oldGuide: last, newGuide: surfaces, velocityOut: velocity };
    // Adaptive sampling also looks at what the last frame had there.
    for (const { name } of kernel.bindings) {
      const i = histories.indexOf(name);
      if (i >= 0) table[name] = graph.import(name, this.last(outputs, i));
    }
    graph.addDispatch(kernel, table, Math.ceil(image.width / 8), Math.ceil(image.height / 8));
    this.parity = 1 - this.parity;
    return { velocity, last, surfaces };
  }

  /** The diffuse light of the last frame. Without any the shader does not read this. */
  previousDiffuse(graph: RenderGraph, { velocity }: Reprojection) {
    return this.history[1] ? graph.import("last diffuse light", this.history[1]) : velocity;
  }

  /** For the light of this frame alone, before `accumulate` puts it into the outputs. */
  targets(graph: RenderGraph, outputs: readonly Handle<GPUTexture>[], denoised: boolean) {
    if (!denoised) {
      this.signal?.destroy();
      this.signal = undefined;
    }
    return outputs.map(({ name, resource }, i) => {
      const { width, height, format } = resource!;
      // A diagnostic reads the roughness in here after the frame.
      return denoised && i === 1
        ? graph.import("new " + name, this.signal ??= this.texture(resource!, format, GPUTextureUsage.STORAGE_BINDING))
        : graph.createTexture({ name: "new " + name, width, height, format });
    });
  }

  accumulate(graph: RenderGraph, kernel: Kernel, spatial: Kernel | undefined, resources: Resources,
    { last, surfaces, velocity }: Reprojection, targets: readonly Handle<GPUTexture>[], outputs: readonly Handle<GPUTexture>[]) {
    const image = outputs[0].resource!, x = Math.ceil(image.width / 8), y = Math.ceil(image.height / 8);
    const before = outputs.map(({ name }, i) => graph.import("last " + name, this.last(outputs, i)));
    const table: Resources = {
      ...resources, velocity, oldGuide: last,
      raw: targets[0], diffuseIn: targets[1], specularIn: targets[2],
      visibility: outputs[0], diffuseOut: outputs[1], specularOut: outputs[2],
      previousMask: before[0], previousDiffuse: before[1], previousSpecular: before[2],
    };
    if (spatial) {
      const storage = GPUTextureUsage.STORAGE_BINDING;
      this.moments[0] ??= this.texture(image, "r32uint", storage);
      this.moments[1] ??= this.texture(image, "r32uint", storage);
      table.oldMoments = graph.import("last reflection moments", this.moments[1 - this.parity]);
      table.newMoments = graph.import("reflection moments", this.moments[this.parity]);
    }
    graph.addDispatch(kernel, table, x, y);
    for (const [i, output] of outputs.entries()) graph.addTextureCopy(output, before[i]);
    if (spatial) graph.addDispatch(spatial, { ...table, oldGuide: surfaces, oldMoments: table.newMoments }, x, y);
  }

  private releaseLight() {
    this.signal?.destroy();
    this.signal = undefined;
    for (const list of [this.history, this.moments]) {
      for (const t of list) t.destroy();
      list.length = 0;
    }
  }

  private last(outputs: readonly Handle<GPUTexture>[], i: number) {
    const image = outputs[i].resource!;
    return this.history[i] ??= this.texture(image, image.format, GPUTextureUsage.COPY_DST);
  }

  private texture({ width, height }: GPUTexture, format: GPUTextureFormat, usage: GPUTextureUsageFlags) {
    return this.device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.TEXTURE_BINDING | usage });
  }

  /** With `keep`, what the last frame left is resampled to the new size. */
  resize(width = 0, height = 0, keep = false) {
    const old = this.guides[this.parity];
    let transferred: GPUTexture[] | undefined;
    let state: GPUTexture | undefined;
    if (width && height && keep && old &&
        this.historyFrames && (!this.source || this.history.length)) {
      // A compatible size step still needs the previous surface IDs,
      // depth and phase when the provider owns all radiance history.
      const sources = [old, ...this.history];
      transferred = resizeHistory(this.device, sources, width, height);
      // A second dispatch keeps the transfer within four storage textures.
      if (this.moments[this.parity])
        [state] = resizeHistory(this.device, [this.moments[this.parity]], width, height);
      this.previousJitter.x *= width / old.width;
      this.previousJitter.y *= height / old.height;
    } else this.reset();
    this.releaseLight();
    this.velocity?.destroy();
    this.velocity = undefined;
    for (const t of this.guides) t.destroy();
    this.guides.length = 0;
    if (transferred) {
      this.parity = 0;
      this.guides.push(transferred[0]);
      if (state) this.moments.push(state);
      this.history.push(...transferred.slice(1));
    }
  }

  dispose() {
    this.resize();
    this.motion.dispose();
    this.camera = this.scene = this.target = undefined;
  }
}
