import test from 'node:test';
import assert from 'node:assert/strict';
import { installProfileBridge, initialGpuPrior, initialCpuPrior, type ProfileState } from '../runtime/profile.ts';
import { findUniform } from '../../raster/js/tone.ts';

test('initial priors map device tier and quality mode without device hardcoding', () => {
  assert.equal(initialGpuPrior('high', 'auto', 3), 0);
  assert.equal(initialGpuPrior('high', 'quality', 3), 0);
  assert.equal(initialGpuPrior('high', 'performance', 3), 1);
  assert.equal(initialCpuPrior('high', 'auto', 2), 0);

  assert.equal(initialGpuPrior('low', 'auto', 3), 2);
  assert.equal(initialGpuPrior('low', 'quality', 3), 2);
  assert.equal(initialGpuPrior('low', 'performance', 3), 3);
  assert.equal(initialCpuPrior('low', 'auto', 2), 2);
  assert.equal(initialCpuPrior('low', 'quality', 2), 1);
});

test('ThreeRT.quality.register posts initial handshake, uses calibration and dispatches budget steps', async () => {
  const posted: any[] = [];
  const applied: ProfileState[] = [];
  let warmups = 0;

  const host: any = {
    __boot: {
      adaptive: true,
      quality: 'auto',
      initialHeight: 360,
      resolution: 720,
      targetFps: 30,
      deviceProfile: {
        tier: 'low',
        soc: 'SM6125',
        tileBandwidthConstrained: true,
        ramMb: 3772,
        maxRefreshHz: 60,
        anisotropyCap: 2,
      },
      input: { capabilities: ['input.buttons', 'input.touch'], scheme: 'gamepad' },
      calibration: { height: 414, gpuLevel: 3, cpuLevel: 2 },
    },
  };

  const bridge = installProfileBridge(host, msg => posted.push(msg));
  assert.equal(host.ThreeRT.version, 1);
  assert.equal(host.ThreeRT.device.tier, 'low');
  assert.equal(host.ThreeRT.device.tileBandwidthConstrained, true);
  assert.equal(host.ThreeRT.device.inputScheme, 'gamepad');

  const initial = host.ThreeRT.quality.register({
    gpuLevels: 4,
    cpuLevels: 3,
    apply(s: ProfileState) {
      applied.push(s);
    },
    async warmup() {
      warmups++;
    },
  });

  assert.equal(initial.gpuLevel, 3);
  assert.equal(initial.cpuLevel, 2);
  assert.equal(initial.reason, 'calibrated');
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0], {
    type: 'profile',
    maxGpuLevel: 3,
    maxCpuLevel: 2,
    gpuLevel: 3,
    cpuLevel: 2,
  });

  bridge.onBudgetEvent({ type: 'budget', height: 414, targetFps: 60, gpuLevel: 2, cpuLevel: 1 });
  assert.equal(applied.length, 2);
  assert.equal(applied[1].gpuLevel, 2);
  assert.equal(applied[1].cpuLevel, 1);
  assert.equal(applied[1].targetFps, 60);

  // Duplicate event does not re-fire apply
  bridge.onBudgetEvent({ type: 'budget', height: 414, targetFps: 60, gpuLevel: 2, cpuLevel: 1 });
  assert.equal(applied.length, 2);

  await host.ThreeRT.quality.warmup();
  await host.ThreeRT.quality.warmup();
  assert.equal(warmups, 1);
});

test('declarative threert.json quality ladder auto-registers with FrameBudget and updates DrawLimits live', () => {
  const posted: any[] = [];
  const host: any = {
    __boot: {
      adaptive: true,
      quality: 'auto',
      initialHeight: 810,
      resolution: 1080,
      targetFps: 60,
      deviceProfile: { tier: 'high', tileBandwidthConstrained: false },
      game: {
        quality: {
          gpu: [
            { label: 'ultra', localLights: 8, detailPixels: 4, omitObjects: [] },
            { label: 'high', localLights: 4, detailPixels: 8, omitObjects: ['coat layer 1'] },
            { label: 'medium', localLights: 2, detailPixels: 12, omitObjects: ['coat layer *'],
              geometryLod: { ratio: 0.35, tolerance: 0.006, preserveAttributes: ['coatColour'] } },
          ],
          cpu: [{ label: 'full' }, { label: 'lean' }],
        },
      },
    },
  };

  const bridge = installProfileBridge(host, msg => posted.push(msg));
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0], {
    type: 'profile',
    maxGpuLevel: 2,
    maxCpuLevel: 1,
    gpuLevel: 0,
    cpuLevel: 0,
  });

  const limits = host.__boot.renderPolicy.drawLimits;
  assert.equal(limits.localLights, 8);
  assert.equal(limits.detailPixels, 4);
  assert.deepEqual(limits.omitDecorations, []);
  assert.equal(host.__boot.renderPolicy.geometry.budget({}, { attributes: {} }), undefined);

  // FrameBudget steps down to gpuLevel 2 on thermal/load pressure:
  bridge.onBudgetEvent({ type: 'budget', height: 720, targetFps: 60, gpuLevel: 2, cpuLevel: 1 });
  assert.equal(limits.localLights, 2);
  assert.equal(limits.detailPixels, 12);
  assert.deepEqual(limits.omitDecorations, ['coat layer *']);
  assert.deepEqual(host.__boot.renderPolicy.geometry.indexedAttributes, ['coatColour']);
  assert.deepEqual(host.__boot.renderPolicy.geometry.budget({}, { attributes: {} }), {
    ratio: 0.35,
    tolerance: 0.006,
  });
});

test('findUniform resolves base UniformNode instead of TextureNode subclass', () => {
  class FakeUniformNode {
    static get type() { return 'UniformNode'; }
    isUniformNode = true;
    value: any;
    constructor(v: any) { this.value = v; }
  }
  class FakeTextureNode extends FakeUniformNode {
    static get type() { return 'TextureNode'; }
    isTextureNode = true;
    constructor(v: any) {
      if (!v || !v.isTexture) throw new Error('expected THREE.Texture');
      super(v);
    }
  }
  const tex = new FakeTextureNode({ isTexture: true });
  const root = { getChildren: () => [tex] };
  const Ctor = findUniform(root);
  assert.equal(Ctor, FakeUniformNode);
  const exposure = new Ctor(1.1);
  assert.equal(exposure.value, 1.1);
});
