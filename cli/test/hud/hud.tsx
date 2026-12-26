import { mount } from "@pocketjs/framework";
import { Text, View } from "@pocketjs/framework/components";
import { createGesture } from "@pocketjs/framework/gesture";
import { onFrame } from "@pocketjs/framework/lifecycle";
import type { NodeMirror } from "@pocketjs/framework/renderer";
import { createSignal } from "solid-js";
import { place } from "./place.ts";
import { next, state, turn } from "./state.ts";

mount(() => {
  let node: NodeMirror | undefined;
  const [name, setName] = createSignal(state.name), [turns, setTurns] = createSignal(turn);
  onFrame(() => { setName(state.name); setTurns(turn); });
  createGesture({ region: { node: () => node }, onTap: () => { state.taps++; next(); }, onUp: c => { state.dragged = c.dx; } });
  return (
    <>
      <View ref={n => (node = n)} class="absolute bg-[#ff0000]" style={{ insetL: place[0], insetT: place[1], width: 100, height: 40 }} />
      <View class="absolute bg-[#00ff00]" style={{ hitPass: 1, insetL: 200, insetT: 20, width: 100, height: 40 }} />
      <View class="absolute bg-[#0000ff]" style={{ hitPass: 1, insetL: 200, insetT: 80, width: turns() * 10, height: 40 }} />
      <View class="absolute" style={{ insetL: 20, insetT: 120, width: 200, height: 20 }}><Text class="text-base text-[#ffffff]">{name()}</Text></View>
    </>
  );
});
