// Preserve a parallel dry mix on hosts without a convolution kernel. An
// unprocessed copy on the wet bus would double the direct signal. Never
// override an implementation supplied by the host or the browser.
function param(v = 0) {
  return {
    value: v,
    setValueAtTime(x: number) { this.value = x; return this; },
    linearRampToValueAtTime(x: number) { this.value = x; return this; },
    exponentialRampToValueAtTime(x: number) { this.value = x; return this; },
    setTargetAtTime(x: number) { this.value = x; return this; },
    cancelScheduledValues() { return this; },
  };
}

function ensureListener(listener: any) {
  if (!listener || listener.__trtSpatial) return listener;
  Object.assign(listener, {
    __trtSpatial: true,
    positionX: listener.positionX ?? param(0),
    positionY: listener.positionY ?? param(0),
    positionZ: listener.positionZ ?? param(0),
    forwardX: listener.forwardX ?? param(0),
    forwardY: listener.forwardY ?? param(0),
    forwardZ: listener.forwardZ ?? param(-1),
    upX: listener.upX ?? param(0),
    upY: listener.upY ?? param(1),
    upZ: listener.upZ ?? param(0),
    setPosition(x: number, y: number, z: number) {
      this.positionX.value = x; this.positionY.value = y; this.positionZ.value = z;
    },
    setOrientation(fx: number, fy: number, fz: number, ux: number, uy: number, uz: number) {
      this.forwardX.value = fx; this.forwardY.value = fy; this.forwardZ.value = fz;
      this.upX.value = ux; this.upY.value = uy; this.upZ.value = uz;
    },
  });
  return listener;
}

export function installConvolverFallback(context = globalThis.AudioContext) {
  const proto = context?.prototype as any;
  if (!proto || typeof proto.createGain !== 'function') return;
  if (typeof proto.createConvolver !== 'function') {
    let reported = false;
    Object.defineProperty(proto, 'createConvolver', {
      configurable: true, writable: true,
      value(this: BaseAudioContext) {
        if (!reported) {
          reported = true;
          console.warn('ThreeRT: convolution unavailable, wet audio muted');
        }
        const node = this.createGain();
        node.gain.value = 0;
        return Object.assign(node, { buffer: null, normalize: true });
      }
    });
  }
  if (typeof proto.createPanner !== 'function') {
    Object.defineProperty(proto, 'createPanner', {
      configurable: true, writable: true,
      value(this: any) {
        ensureListener(this.listener);
        const node = this.createGain();
        return Object.assign(node, {
          panningModel: 'equalpower', distanceModel: 'inverse',
          refDistance: 1, maxDistance: 10000, rolloffFactor: 1,
          coneInnerAngle: 360, coneOuterAngle: 360, coneOuterGain: 0,
          positionX: param(0), positionY: param(0), positionZ: param(0),
          orientationX: param(1), orientationY: param(0), orientationZ: param(0),
          setPosition(x: number, y: number, z: number) {
            this.positionX.value = x; this.positionY.value = y; this.positionZ.value = z;
          },
          setOrientation(x: number, y: number, z: number) {
            this.orientationX.value = x; this.orientationY.value = y; this.orientationZ.value = z;
          },
        });
      }
    });
  }
  const createGain = proto.createGain;
  if (!createGain.__trtListener) {
    const wrapped = function (this: any, ...args: any[]) {
      ensureListener(this.listener);
      return createGain.apply(this, args);
    };
    (wrapped as any).__trtListener = true;
    Object.defineProperty(proto, 'createGain', { configurable: true, writable: true, value: wrapped });
  }
}
