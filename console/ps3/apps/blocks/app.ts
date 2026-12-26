// The smallest native app: blocks on a floor, one sun, one lamp, an orbiting
// camera. It exercises every renderer channel and is the first thing to run
// after a change to the host.
import * as host from 'node:wasi'
const names = ['p_fog', 'p_ambient', 'p_sun', 'p_lamp', 'p_lens']
const text = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)))
host.submit(0, text(names.join('\0') + '\0\0'), 0)
host.submit(6, text('spinner\0\0'), 0)
const view = new Float32Array(32), params = new Float32Array(names.length * 4)
const nodes = new Float32Array(8 * 32), lights = new Float32Array(8), quads = new Float32Array(12)
params.set([0.012, 0.35, 0.42, 0.5, 0.3, 0.36, 0.45, 0, 1.6, 1.3, 1.0, 0, 1, 0.7, 0.4, 0, 0.05, 0.12, 0.85, 7])
// The light of what rays hit: sky from above and below, the sun, fog.
const baked = new Float32Array(44)
baked.set([0.42, 0.5, 0.6, 0, 0.084, 0.1, 0.12])
baked.set([1.6, 1.3, 1.0, 0, 0.35, 0.42, 0.5, -0.0002, 1], 32)
let time = 0, angle = 0, frames = 0
host.frame((dt, buttons, lx, ly, rx) => {
  time += dt
  angle += dt * (0.25 + rx * 2)
  const c = Math.cos(angle), s = Math.sin(angle), d = 13, tilt = 0.32
  const forward = [-c * Math.cos(tilt), -s * Math.cos(tilt), -Math.sin(tilt)], right = [-s, c, 0]
  const up = [right[1]! * forward[2]!, -right[0]! * forward[2]!, right[0]! * forward[1]! - right[1]! * forward[0]!]
  view.set([...right, ...up, ...forward, c * d, s * d, 5.2, 49, 0.1, 300, 1, 0.45, 0.35, 0.82, 1, 14, 60, 80, 1, 0, 0, 1, 0, 1, 1, 1, 15])
  for (let i = 0; i < 8; i++) {
    const a = time * 0.7 + i, u = Math.cos(a), v = Math.sin(a), x = (i - 3.5) * 1.6
    nodes.set([0, -1, 0, 0, u, -v, 0, x, v, u, 0, 5 * Math.sin(i), 0, 0, 1, 1 + 0.3 * Math.sin(a), 0.5 + 0.5 * u, 0.5, 0.5 - 0.5 * u, 1], i * 32)
  }
  lights.set([2, 0, 2.2, 9, 6 * (buttons & 0x4000 ? 0 : 1), 0, 0, 0])
  quads.set([40, 640, 220, 40, 0, 0, 1, 1, 1, 1, 1, 0.8])
  host.submit(1, view, 1)
  host.submit(2, params, names.length)
  host.submit(3, lights, 1)
  host.submit(4, nodes, 8)
  host.submit(5, quads, 1)
  host.submit(8, baked, 1)
  if (++frames === 60) host.log('sixty frames, ' + time.toFixed(3) + ' s')
})
