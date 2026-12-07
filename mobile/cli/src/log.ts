// Terminal output: short, aligned, coloured when the terminal is a TTY.
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
export const dim = c(2), bold = c(1), red = c(31), green = c(32), yellow = c(33), cyan = c(36), magenta = c(35);

export function step(what: string, detail = "") {
  console.log(`${cyan("›")} ${what}${detail ? " " + dim(detail) : ""}`);
}
export function done(what: string, detail = "") {
  console.log(`${green("✓")} ${what}${detail ? " " + dim(detail) : ""}`);
}
export function warn(what: string) {
  console.log(`${yellow("!")} ${what}`);
}
export function fail(what: string): never {
  console.error(`${red("✗")} ${what}`);
  process.exit(1);
}
export const kib = (n: number) => (n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 / 1024).toFixed(2)} MiB`);
export const ms = (t: number) => `${t.toFixed(0)} ms`;
