import { names } from "./names.ts";
export const state = { taps: 0, name: names[0]!, dragged: 0 };
export let turn = 0;
export const next = () => { turn++; };
