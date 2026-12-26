// Whether a game's colours are turned into those of a screen on their way there, by the renderer or by a shader of its own.
// Where nothing does it, as in many games with an older three.js, a colour is shown as the numbers that it is.
import * as THREE from "three/webgpu";

/** Whether a renderer turns the numbers of its colours into those of a screen. Before r152 it did when it was told to. From
 *  then on the old name only prints a warning. `target`: a texture that it draws into. Older ones could ask for it too. */
export const converts = (renderer: object, target?: THREE.RenderTarget | null): boolean => {
  if (target) return Number.parseInt(THREE.REVISION) < 137 && ((target.texture as { encoding?: number }).encoding ?? 3000) !== 3000;
  const r = renderer as Record<string, unknown>;
  return r.outputColorSpace === undefined ? r.outputEncoding !== 3000 : r.outputColorSpace !== "srgb-linear";
};

/** What a shader calls that turns colours into those of a screen, and what takes them back. */
const TURNS = /linear_?to_?(s?rgb|gamma)|sRGBTransferOETF/i, BACK = /(s?rgb|gamma)_?to_?linear|sRGBTransferEOTF/i;
/** The exponents of all pow() in a shader, as they are written. */
const exponents = (text: string) => [...text.matchAll(/\bpow\s*\(/g)].map(m => {
  let from = m.index + m[0].length, depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && !depth--) return text.slice(from, i);
    else if (text[i] === "," && !depth) from = i + 1;
  }
  return "";
});
/** Whether a shader of the game's own turns colours into those of a screen. One that makes them linear first, as the last
 *  step of SMAA does, leaves them as they were. */
export function turnsBy({ fragmentShader, uniforms, defines }: { fragmentShader: string; uniforms?: Record<string, { value: any }>; defines?: Record<string, unknown> }): boolean {
  const all = fragmentShader.replace(/\/\/.*|\/\*[^]*?\*\//g, "");
  // OutputPass says in its defines what the renderer is set to.
  const text = all.replace(/#ifdef\s+(\w+)([^#]*)#endif/g, (_, name, body) => name in (defines ?? {}) || new RegExp(`#define\\s+${name}\\b`).test(all) ? body : "");
  // A name stands for a uniform, a define or a constant.
  const number = (written: string, deep = 0): number => {
    const [a, by] = written.replace(/\b(vec[34]|float|max)\b|[\s()]/g, "").split(",")[0].split("/");
    if (by) return number(a, deep) / number(by, deep);
    if (!/^[a-z_]\w*$/i.test(a) || deep > 3) return Number.parseFloat(a);
    const value = uniforms?.[a]?.value ?? defines?.[a];
    return value === undefined ? number(text.match(new RegExp(`(?:#define\\s+${a}\\s|\\b${a}\\s*=)([^;\\n]+)`))?.[1] ?? "", deep + 1) : Number(value?.x ?? value);
  };
  // Screens have about 2.2. A bare number is for one number, such as the edge of a vignette.
  const powers = exponents(text).filter(e => !/^[\s\d.]+$/.test(e)).map(e => number(e)), gamma = (v: number) => v > 1.7 && v < 2.9;
  return (TURNS.test(text) || powers.some(p => gamma(1 / p))) && !BACK.test(text) && !powers.some(gamma);
}
