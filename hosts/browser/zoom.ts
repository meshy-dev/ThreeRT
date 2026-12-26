// How large a HUD of components is in a window.
/** The short side of a window has at least this many of the HUD's pixels, as every screen a HUD is made for, and no side has more than PocketJS can place a finger on. */
const SHORT = 360, LONG = 1023;

/** Screen pixels to one of the HUD's: a whole number, so that its edges are sharp. */
export function hudZoom(width: number, height: number, ratio: number): number {
  const sides = [width * ratio, height * ratio];
  return Math.max(1, Math.floor(Math.min(...sides) / SHORT), Math.ceil(Math.max(...sides) / LONG));
}
