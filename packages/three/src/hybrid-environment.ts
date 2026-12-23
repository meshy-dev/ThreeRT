import type * as T from "three/webgpu";
import { regionFloats, regionStart } from "./hybrid-relight.ts";

/** Optional world-space colour profile of a single HDR environment. The
 * environment map itself can rotate without rotating this atmospheric
 * profile. All colour values are linear. No clocks or ephemerides here. */
export interface EnvironmentGradient {
  horizon: T.Color;
  falloff: number;
  forward?: T.Color;
  direction?: T.Vector3;
  exponent?: number;
}

export const gradientStart = regionStart + regionFloats;
export const gradientFloats = 12;
// The camera background is independent of the light environment. Reuse
// the padding after the direction without changing the uniform layout.
export const skyMotionControl = gradientStart + 11;
export const gradientFields = /* wgsl */ `
  horizon: vec4f, forwardTint: vec4f, forwardDirection: vec3f, skyMotion: f32,
`;

function validColor(c?: T.Color) {
  return c?.isColor && Math.min(c.r,c.g,c.b)>=0 &&
    Number.isFinite(Math.fround(Math.max(c.r,c.g,c.b)));
}

export function writeGradient(params: Float32Array, scene: T.Scene, traced: boolean) {
  const a=gradientStart;
  if (params.length < a+gradientFloats) return;
  params.fill(0,a,a+gradientFloats);
  const g=scene.userData.threeRTEnvironmentGradient as EnvironmentGradient | undefined;
  if (!traced || !g || !validColor(g.horizon) || !Number.isFinite(Math.fround(g.falloff)) || !(g.falloff>0)) return;
  g.horizon.toArray(params,a);
  params[a+3]=g.falloff;
  const d=g.direction;
  const e=g.exponent ?? 8;
  if (!g.forward || !validColor(g.forward) || !d?.isVector3 || !(e>0) || !Number.isFinite(Math.fround(e))) return;
  const len=d.length();
  if (!Number.isFinite(len) || len<1e-9) return;
  g.forward.toArray(params,a+4);
  params[a+7]=e;
  params[a+8]=d.x/len; params[a+9]=d.y/len; params[a+10]=d.z/len;
}

export const gradientWGSL = /* wgsl */ `
fn skyMultiplier(d:vec3f) -> vec3f {
  let base = vec3f(params.envBasis[0].w,params.envBasis[1].w,params.envBasis[2].w);
  if (params.horizon.w<=0.0) { return base; }
  let sky = mix(base,params.horizon.rgb,exp(-abs(d.y)*params.horizon.w));
  if (params.forwardTint.w<=0.0) { return sky; }
  let angle=saturate(dot(d,params.forwardDirection.xyz));
  return sky+params.forwardTint.rgb*pow(angle,params.forwardTint.w);
}
`;

export const ambientWGSL = /* wgsl */ `
// The share of a GGX lobe above the horizon of a hemisphere light, as Three
// filters it. Zero roughness is a ray and full roughness the cosine lobe.
fn upperShare(cosine: f32, roughness: f32) -> f32 {
  let a = roughness*roughness;
  let t = 2.0*a/(a+1.0);
  return saturate(0.5 + 0.5*cosine/max(1e-4,sqrt(cosine*cosine + t*t*(1.0-cosine*cosine))));
}
fn sceneAmbient(d: vec3f, roughness: f32) -> vec3f {
  return mix(params.ground.rgb,params.sky.rgb,upperShare(dot(d,params.up.xyz),roughness)) / PI;
}
`;
