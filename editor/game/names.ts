// The names that the builder replaces in a game's source, and what they mean where the game's clock is not.

/** Stand-ins for these are in clock.ts, as `game`. */
export const NAMES = ["performance", "Date", "setTimeout", "setInterval", "clearTimeout", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback"];

/** For the start of code that may run in a worker: there the names stand for the browser's own again. In the page, where
 *  the clock is, it does nothing. One line without its end, so that the lines after it keep their numbers. */
export const APART = `globalThis.__live??=(g=>{const o={random:Math.random};for(const n of ${JSON.stringify(NAMES)})o[n]=n==="performance"||n==="Date"?g[n]:g[n]?.bind(g);return o})(globalThis);`;
