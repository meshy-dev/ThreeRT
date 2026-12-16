// Unified O(N+M) declarative quality profile and trial protocol exposed on
// globalThis.ThreeRT (with a legacy globalThis.threeRT alias).
//
// Works identically for:
// 1. Declarative threert.json manifests (`__boot.game.quality.gpu` / `cpu`) on
//    unmodified external games, automatically driving live DrawLimits, object
//    omission, shadow modes and meshopt LOD levels as FrameBudget steps.
// 2. First-party / ported games subscribing via `ThreeRT.quality.onChange(...)`
//    or `ThreeRT.quality.register(...)` to adapt internal game-engine workloads.
import { defaults, type DrawLimits } from './budget.ts';
import type { RenderPolicy } from './policy.ts';
import type { GpuQualityStep, QualityLadderSpec } from '../catalog/manifest.ts';

export type DeviceTierName = 'low' | 'mid' | 'high';
export type QualityModeName = 'auto' | 'quality' | 'performance' | 'fixed';

export type ProfileState = {
  gpuLevel: number;
  cpuLevel: number;
  maxGpuLevel: number;
  maxCpuLevel: number;
  renderHeight: number;
  targetFps: number;
  qualityMode: QualityModeName;
  deviceTier: DeviceTierName;
  tileBandwidthConstrained: boolean;
  reason: string;
};

export type GameProfileSpec = {
  gpuLevels?: number;
  cpuLevels?: number;
  apply?: (state: ProfileState) => void;
  warmup?: (state: ProfileState) => Promise<void> | void;
};

export type GuestTrialDriver = {
  start: (status: any, pad?: any) => any;
  stop?: (reason: string, status?: any, pad?: any) => void;
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? Math.trunc(value) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function initialGpuPrior(tier: DeviceTierName, mode: QualityModeName, maxLevel: number): number {
  if (maxLevel <= 0) return 0;
  let wanted = 0;
  if (tier === 'high') {
    wanted = mode === 'performance' ? 1 : 0;
  } else if (tier === 'mid') {
    wanted = mode === 'quality' ? 0 : mode === 'auto' ? 1 : 2;
  } else {
    wanted = mode === 'performance' ? maxLevel
      : mode === 'quality' ? (maxLevel >= 3 ? 2 : 1) : 2;
  }
  return clampInt(wanted, 0, maxLevel, 0);
}

export function initialCpuPrior(tier: DeviceTierName, mode: QualityModeName, maxLevel: number): number {
  if (maxLevel <= 0) return 0;
  let wanted = 0;
  if (tier === 'high') {
    wanted = 0;
  } else if (tier === 'mid') {
    wanted = mode === 'quality' ? 0 : 1;
  } else {
    wanted = mode === 'quality' ? 1 : mode === 'auto' ? Math.min(2, maxLevel) : maxLevel;
  }
  return clampInt(wanted, 0, maxLevel, 0);
}

function resolveMode(boot: any): QualityModeName {
  if (!boot?.adaptive) return 'fixed';
  const q = boot?.quality;
  if (q === 'quality' || q === 'performance') return q;
  return 'auto';
}

function resolveTier(boot: any): DeviceTierName {
  const t = boot?.deviceProfile?.tier;
  if (t === 'high' || t === 'mid' || t === 'low') return t;
  return 'mid';
}

function applyDeclarativeGpuStep(target: DrawLimits, step: GpuQualityStep | undefined) {
  target.detailPixels = typeof step?.detailPixels === 'number' ? step.detailPixels : defaults.detailPixels;
  target.instancePixels = typeof step?.instancePixels === 'number' ? step.instancePixels : defaults.instancePixels;
  target.reflectionHz = typeof step?.reflectionHz === 'number' ? step.reflectionHz : defaults.reflectionHz;
  target.probeHz = typeof step?.probeHz === 'number' ? step.probeHz : defaults.probeHz;
  target.localLights = typeof step?.localLights === 'number' ? step.localLights : defaults.localLights;
  target.particleLayers = typeof step?.particleLayers === 'number' ? step.particleLayers : defaults.particleLayers;
  target.omitDecorations = step?.omitObjects ?? [];
}

function createDeclarativePolicy(
  steps: GpuQualityStep[],
  getGpuLevel: () => number,
  isTileConstrained: () => boolean,
): {
  policy: RenderPolicy;
  sync: (level: number) => void;
} {
  const liveLimits: DrawLimits = { ...defaults };
  const preserved = [...new Set(steps.flatMap(s => s.geometryLod?.preserveAttributes ?? []))];
  const sync = (level: number) => {
    const step = steps[clampInt(level, 0, steps.length - 1, 0)];
    applyDeclarativeGpuStep(liveLimits, step);
  };
  sync(getGpuLevel());
  const current = () => steps[clampInt(getGpuLevel(), 0, steps.length - 1, 0)];
  const lowUsesInline = steps[steps.length - 1]?.post === 'inline-tonemap';
  const hasAnyLod = steps.some(s => !!s.geometryLod);
  const hasAnyBatching = steps.some(s => !!s.staticBatching);
  const hasStableShadows = steps.some(s => s.shadows === 'stable');
  const policy: RenderPolicy = {
    drawLimits: liveLimits,
    get directColor() {
      const s = current();
      return s?.post === 'inline-tonemap' || (lowUsesInline && isTileConstrained() && getGpuLevel() >= 2);
    },
    get exposure() { return current()?.exposure; },
    get shadowsOff() { return current()?.shadows === 'off'; },
    get stableShadows() {
      const s = current();
      return hasStableShadows && s?.shadows !== 'full' && s?.shadows !== 'off';
    },
    get discardSamples() { return current()?.rasterQuality === 'performance'; },
    get rasterQuality() { return current()?.rasterQuality; },
    get shaderFastMath() { return !!current()?.shaderFastMath; },
    get staticBatching() { return !!current()?.staticBatching; },
    ...(hasAnyLod || preserved.length || hasAnyBatching ? {
      geometry: {
        ...(hasAnyBatching ? {
          exclude: (g: any) => !!g?.__threeRTBatch,
        } : {}),
        ...(preserved.length ? {
          indexedAttributes: preserved,
          stableTopology: (g: any) => preserved.some(attr => !!g?.attributes?.[attr]),
        } : {}),
        budget(object: any, g: any) {
          const lod = current()?.geometryLod;
          if (!lod) return undefined;
          if (lod.unindexedOnly) {
            const { position, normal, uv, skinWeight, color } = g.attributes ?? {};
            if (g.index || object?.isInstancedMesh || uv || skinWeight || color || !normal) return undefined;
            if (lod.minIndices && (position?.count ?? 0) < lod.minIndices) return undefined;
            return { ratio: lod.ratio, tolerance: lod.tolerance };
          }
          return {
            ratio: lod.ratio,
            tolerance: lod.tolerance,
            ...(lod.minIndices ? { minimumIndices: lod.minIndices } : {}),
          };
        },
      },
    } : {}),
  };
  return { policy, sync };
}

export function installProfileBridge(host: any, post: (msg: unknown) => void) {
  let state: ProfileState | null = null;
  let warmHandler: ((s: ProfileState) => Promise<void> | void) | null = null;
  let warmPromise: Promise<void> | null = null;
  let syncDeclarative: ((gpuLevel: number) => void) | null = null;
  const listeners = new Set<(s: ProfileState) => void>();

  const buildInitialState = (maxGpuLevel: number, maxCpuLevel: number): ProfileState => {
    const boot = host.__boot ?? {};
    const dev = boot.deviceProfile ?? {};
    const deviceTier = resolveTier(boot);
    const qualityMode = resolveMode(boot);
    const tileBandwidthConstrained = typeof dev.tileBandwidthConstrained === 'boolean'
      ? dev.tileBandwidthConstrained
      : deviceTier === 'low';
    const renderHeight = clampInt(
      boot.adaptive ? boot.initialHeight : boot.resolution,
      270, 2160, 720,
    );
    const rawTarget = clampInt(boot.targetFps, 0, 240, 0);
    const targetFps = rawTarget > 0 ? rawTarget : (deviceTier === 'high' || qualityMode === 'performance' ? 60 : 30);

    let gpuLevel = qualityMode === 'fixed' ? 0 : initialGpuPrior(deviceTier, qualityMode, maxGpuLevel);
    let cpuLevel = qualityMode === 'fixed' ? 0 : initialCpuPrior(deviceTier, qualityMode, maxCpuLevel);
    let reason = 'prior';

    const cal = boot.calibration;
    if (boot.adaptive && cal && typeof cal === 'object') {
      if (Number.isInteger(cal.gpuLevel)) {
        gpuLevel = clampInt(cal.gpuLevel, 0, maxGpuLevel, gpuLevel);
        reason = 'calibrated';
      }
      if (Number.isInteger(cal.cpuLevel)) {
        cpuLevel = clampInt(cal.cpuLevel, 0, maxCpuLevel, cpuLevel);
        reason = 'calibrated';
      }
    }

    return Object.freeze({
      gpuLevel,
      cpuLevel,
      maxGpuLevel,
      maxCpuLevel,
      renderHeight,
      targetFps,
      qualityMode,
      deviceTier,
      tileBandwidthConstrained,
      reason,
    });
  };

  const notifyAll = (next: ProfileState) => {
    syncDeclarative?.(next.gpuLevel);
    for (const fn of listeners) fn(next);
  };

  const applyIfChanged = (next: ProfileState) => {
    const prev = state;
    if (
      prev &&
      prev.gpuLevel === next.gpuLevel &&
      prev.cpuLevel === next.cpuLevel &&
      prev.renderHeight === next.renderHeight &&
      prev.targetFps === next.targetFps
    ) {
      return prev;
    }
    state = next;
    notifyAll(next);
    return next;
  };

  const activateLevels = (gpuCount: number, cpuCount: number) => {
    const maxGpuLevel = clampInt(gpuCount, 1, 17, 1) - 1;
    const maxCpuLevel = clampInt(cpuCount, 1, 17, 1) - 1;
    warmPromise = null;
    const initial = buildInitialState(maxGpuLevel, maxCpuLevel);
    state = initial;
    syncDeclarative?.(initial.gpuLevel);
    post({
      type: 'profile',
      maxGpuLevel,
      maxCpuLevel,
      gpuLevel: initial.gpuLevel,
      cpuLevel: initial.cpuLevel,
    });
    return initial;
  };

  // Auto-install declarative quality ladder from threert.json (`__boot.game.quality`) if present.
  const manifestQuality: QualityLadderSpec | undefined =
    !host.__boot?.generic ? host.__boot?.game?.quality : undefined;
  if (manifestQuality && (manifestQuality.gpu?.length || manifestQuality.cpu?.length)) {
    const gpuSteps = manifestQuality.gpu ?? [{}];
    const cpuSteps = manifestQuality.cpu ?? [{}];
    const decl = createDeclarativePolicy(
      gpuSteps,
      () => state?.gpuLevel ?? 0,
      () => state?.tileBandwidthConstrained ?? (resolveTier(host.__boot) === 'low'),
    );
    syncDeclarative = decl.sync;
    if (host.__boot) host.__boot.renderPolicy = decl.policy;
    activateLevels(gpuSteps.length, cpuSteps.length);
  }

  const getDevice = () => {
    const boot = host.__boot ?? {};
    const dev = boot.deviceProfile ?? {};
    const tier = resolveTier(boot);
    const caps: readonly string[] = Array.isArray(boot.input?.capabilities) ? boot.input.capabilities : [];
    const inputScheme: 'touch' | 'gamepad' = boot.input?.scheme === 'touch' ? 'touch' : 'gamepad';
    return Object.freeze({
      tier,
      soc: typeof dev.soc === 'string' ? dev.soc : '',
      tileBandwidthConstrained: typeof dev.tileBandwidthConstrained === 'boolean'
        ? dev.tileBandwidthConstrained
        : tier === 'low',
      ramMb: typeof dev.ramMb === 'number' ? dev.ramMb : 0,
      maxRefreshHz: typeof dev.maxRefreshHz === 'number' ? dev.maxRefreshHz : 60,
      anisotropyCap: typeof dev.anisotropyCap === 'number' ? dev.anisotropyCap : 4,
      capabilities: Object.freeze([...caps]),
      inputScheme,
    });
  };

  const registerQuality = (nextSpec: GameProfileSpec): ProfileState => {
    if (!nextSpec || (nextSpec.apply !== undefined && typeof nextSpec.apply !== 'function')) {
      throw new TypeError('ThreeRT.quality.register requires a valid spec object');
    }
    const manifestGpu = manifestQuality?.gpu?.length ?? 1;
    const manifestCpu = manifestQuality?.cpu?.length ?? 1;
    const gpuCount = clampInt(nextSpec.gpuLevels ?? manifestGpu, 1, 17, manifestGpu);
    const cpuCount = clampInt(nextSpec.cpuLevels ?? manifestCpu, 1, 17, manifestCpu);
    if (nextSpec.apply) {
      host.__hasGuestQuality = true;
      listeners.add(nextSpec.apply);
    }
    if (nextSpec.warmup) warmHandler = nextSpec.warmup;
    const initial = activateLevels(gpuCount, cpuCount);
    notifyAll(initial);
    return initial;
  };

  const runWarmup = (force = false): Promise<void> => {
    if (!warmHandler || !state) return Promise.resolve();
    if (!warmPromise || force) {
      const snapshot = state;
      warmPromise = Promise.resolve().then(() => warmHandler!(snapshot));
    }
    return warmPromise;
  };

  const registerTrial = (driver: GuestTrialDriver) => {
    if (!driver || typeof driver.start !== 'function') {
      throw new TypeError('ThreeRT.trial.register requires a start(status, pad) function');
    }
    host.__guestTrial = driver;
  };

  const qualityApi = Object.freeze({
    getState(): ProfileState | null {
      return state;
    },
    register: registerQuality,
    onChange(listener: (s: ProfileState) => void): () => void {
      if (typeof listener !== 'function') throw new TypeError('ThreeRT.quality.onChange requires a function');
      host.__hasGuestQuality = true;
      listeners.add(listener);
      if (state) listener(state);
      return () => { listeners.delete(listener); };
    },
    onWarmup(handler: (s: ProfileState) => Promise<void> | void) {
      if (typeof handler !== 'function') throw new TypeError('ThreeRT.quality.onWarmup requires a function');
      warmHandler = handler;
    },
    warmup: runWarmup,
  });

  const trialApi = Object.freeze({
    register: registerTrial,
  });

  const rt = host.ThreeRT ?? (host.ThreeRT = {});
  Object.defineProperties(rt, {
    version: { value: 1, configurable: true, enumerable: true },
    device: { get: getDevice, configurable: true, enumerable: true },
    quality: { value: qualityApi, configurable: true, enumerable: true },
    trial: { value: trialApi, configurable: true, enumerable: true },
  });

  // Backwards-compatible alias for earlier drafts and unit tests.
  const legacyApi = Object.freeze({
    version: 1,
    get device() { return getDevice(); },
    getState: () => state,
    registerProfile(nextSpec: GameProfileSpec): ProfileState {
      if (!nextSpec || typeof nextSpec.apply !== 'function') {
        throw new TypeError('ThreeRT.quality.register requires an apply(state) callback');
      }
      return registerQuality(nextSpec);
    },
    warmup: runWarmup,
    registerTrial,
  });
  host.threeRT = legacyApi;

  return {
    api: rt,
    legacyApi,
    onBudgetEvent(event: any) {
      if (!state || !host.__boot?.adaptive) return;
      const nextGpu = Number.isInteger(event.gpuLevel)
        ? clampInt(event.gpuLevel, 0, state.maxGpuLevel, state.gpuLevel)
        : state.gpuLevel;
      const nextCpu = Number.isInteger(event.cpuLevel)
        ? clampInt(event.cpuLevel, 0, state.maxCpuLevel, state.cpuLevel)
        : state.cpuLevel;
      const nextHeight = Number.isInteger(event.height) && event.height >= 270
        ? event.height
        : state.renderHeight;
      const nextFps = Number.isInteger(event.targetFps) && event.targetFps > 0
        ? event.targetFps
        : state.targetFps;
      const nextReason = typeof event.reason === 'string' && event.reason ? event.reason : 'budget';
      applyIfChanged(Object.freeze({
        ...state,
        gpuLevel: nextGpu,
        cpuLevel: nextCpu,
        renderHeight: nextHeight,
        targetFps: nextFps,
        reason: nextReason,
      }));
    },
  };
}
