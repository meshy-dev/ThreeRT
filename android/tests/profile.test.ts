import test from 'node:test';
import assert from 'node:assert/strict';
import { installProfileBridge, initialGpuPrior, initialCpuPrior, type ProfileState } from '../runtime/profile.ts';

test('deterministic device priors map high/mid/low tiers without game coupling', () => {
  assert.equal(initialGpuPrior('high', 'auto', 3), 0);
  assert.equal(initialGpuPrior('high', 'performance', 3), 1);
  assert.equal(initialCpuPrior('high', 'performance', 2), 0);

  assert.equal(initialGpuPrior('mid', 'auto', 3), 1);
  assert.equal(initialCpuPrior('mid', 'auto', 2), 1);

  assert.equal(initialGpuPrior('low', 'auto', 3), 2);
  assert.equal(initialGpuPrior('low', 'performance', 3), 3);
  assert.equal(initialCpuPrior('low', 'auto', 2), 2);
  assert.equal(initialCpuPrior('low', 'quality', 2), 1);
});

test('registerProfile applies cold-start prior, respects saved calibration, and forwards host budget events', async () => {
  const posted: any[] = [];
  const seen: ProfileState[] = [];
  let warmed = 0;

  const host: any = {
    __boot: {
      adaptive: true,
      quality: 'auto',
      resolution: 720,
      initialHeight: 414,
      targetFps: 0,
      deviceProfile: {
        tier: 'low',
        soc: 'SM6125',
        tileBandwidthConstrained: true,
        ramMb: 3814,
        maxRefreshHz: 60,
        anisotropyCap: 2,
      },
    },
  };

  const bridge = installProfileBridge(host, msg => posted.push(msg));
  assert.equal(host.threeRT.device.tier, 'low');
  assert.equal(host.threeRT.device.tileBandwidthConstrained, true);

  const initial = host.threeRT.registerProfile({
    gpuLevels: 4,
    cpuLevels: 3,
    apply(state: ProfileState) {
      seen.push(state);
    },
    async warmup() {
      warmed++;
    },
  });

  assert.equal(initial.gpuLevel, 2);
  assert.equal(initial.cpuLevel, 2);
  assert.equal(initial.maxGpuLevel, 3);
  assert.equal(initial.maxCpuLevel, 2);
  assert.equal(initial.renderHeight, 414);
  assert.equal(initial.targetFps, 30);
  assert.equal(seen.length, 1);
  assert.deepEqual(posted[0], {
    type: 'profile',
    maxGpuLevel: 3,
    maxCpuLevel: 2,
    gpuLevel: 2,
    cpuLevel: 2,
  });

  // Duplicate budget event is coalesced (idempotent).
  bridge.onBudgetEvent({ height: 414, targetFps: 30, gpuLevel: 2, cpuLevel: 2, reason: 'steady' });
  assert.equal(seen.length, 1);

  // Host closed-loop steps GPU level to 3 and promotes targetFps to 60.
  bridge.onBudgetEvent({ height: 360, targetFps: 60, gpuLevel: 3, cpuLevel: 2, reason: 'headroom' });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].gpuLevel, 3);
  assert.equal(seen[1].targetFps, 60);
  assert.equal(seen[1].renderHeight, 360);
  assert.equal(seen[1].reason, 'headroom');

  // Warmup executes once by default.
  await host.threeRT.warmup();
  await host.threeRT.warmup();
  assert.equal(warmed, 1);

  // Saved local calibration overrides cold-start prior within valid bounds.
  host.__boot.calibration = { height: 468, gpuLevel: 1, cpuLevel: 2 };
  host.__boot.initialHeight = 468;
  const calibrated = host.threeRT.registerProfile({
    gpuLevels: 4,
    cpuLevels: 3,
    apply(state: ProfileState) {
      seen.push(state);
    },
  });
  assert.equal(calibrated.gpuLevel, 1);
  assert.equal(calibrated.cpuLevel, 2);
  assert.equal(calibrated.renderHeight, 468);
  assert.equal(calibrated.reason, 'calibrated');
});
