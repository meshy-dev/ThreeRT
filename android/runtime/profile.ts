// Standard O(N+M) declarative quality profile and trial protocol exposed to guest
// titles as globalThis.threeRT. Games declare semantic GPU/CPU degradation steps
// and optional shader warmup without knowing specific phone or handheld models;
// the native FrameBudget closed loop drives levels from live cpu75/gpu75/thermal.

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
  apply: (state: ProfileState) => void;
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

export function installProfileBridge(host: any, post: (msg: unknown) => void) {
  let spec: GameProfileSpec | null = null;
  let state: ProfileState | null = null;
  let warmPromise: Promise<void> | null = null;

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
    spec?.apply(next);
    return next;
  };

  const api = Object.freeze({
    version: 1,
    get device() {
      const dev = host.__boot?.deviceProfile ?? {};
      const tier = resolveTier(host.__boot);
      return Object.freeze({
        tier,
        soc: typeof dev.soc === 'string' ? dev.soc : '',
        tileBandwidthConstrained: typeof dev.tileBandwidthConstrained === 'boolean'
          ? dev.tileBandwidthConstrained
          : tier === 'low',
        ramMb: typeof dev.ramMb === 'number' ? dev.ramMb : 0,
        maxRefreshHz: typeof dev.maxRefreshHz === 'number' ? dev.maxRefreshHz : 60,
        anisotropyCap: typeof dev.anisotropyCap === 'number' ? dev.anisotropyCap : 4,
      });
    },
    getState(): ProfileState | null {
      return state;
    },
    registerProfile(nextSpec: GameProfileSpec): ProfileState {
      if (!nextSpec || typeof nextSpec.apply !== 'function') {
        throw new TypeError('threeRT.registerProfile requires an apply(state) callback');
      }
      const gpuCount = clampInt(nextSpec.gpuLevels, 1, 17, 1);
      const cpuCount = clampInt(nextSpec.cpuLevels, 1, 17, 1);
      const maxGpuLevel = gpuCount - 1;
      const maxCpuLevel = cpuCount - 1;
      spec = nextSpec;
      warmPromise = null;
      const initial = buildInitialState(maxGpuLevel, maxCpuLevel);
      state = initial;
      spec.apply(initial);
      post({
        type: 'profile',
        maxGpuLevel,
        maxCpuLevel,
        gpuLevel: initial.gpuLevel,
        cpuLevel: initial.cpuLevel,
      });
      return initial;
    },
    warmup(force = false): Promise<void> {
      if (!spec?.warmup || !state) return Promise.resolve();
      if (!warmPromise || force) {
        const snapshot = state;
        warmPromise = Promise.resolve().then(() => spec!.warmup!(snapshot));
      }
      return warmPromise;
    },
    registerTrial(driver: GuestTrialDriver) {
      if (!driver || typeof driver.start !== 'function') {
        throw new TypeError('threeRT.registerTrial requires a start(status, pad) function');
      }
      host.__guestTrial = driver;
    },
  });

  host.threeRT = api;

  return {
    api,
    onBudgetEvent(event: any) {
      if (!state || !spec || !host.__boot?.adaptive) return;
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
