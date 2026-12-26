// The showcase's HUD: the scene's title and four buttons. It imports main.ts, which has the scenes.
import { mount } from "@pocketjs/framework";
import { Text, useViewport, View } from "@pocketjs/framework/components";
import { createGesture } from "@pocketjs/framework/gesture";
import { onFrame } from "@pocketjs/framework/lifecycle";
import type { NodeMirror } from "@pocketjs/framework/renderer";
import { createSignal, For } from "solid-js";
import { showcase } from "./main.ts";

showcase.taps = false;

/** What the showcase says now, read once per frame. */
function watch<T>(read: () => T): () => T {
  const [value, set] = createSignal(read());
  onFrame(() => { set(() => read()); });
  return value;
}
function Button(props: { label: string; run: () => void; on?: () => boolean }) {
  let node: NodeMirror | undefined;
  const [held, setHeld] = createSignal(false), on = watch(() => !!props.on?.()), lit = () => held() || on();
  createGesture({ region: { node: () => node }, tapSlop: 24, onDown: () => setHeld(true), onUp: () => setHeld(false), onCancel: () => setHeld(false), onTap: () => props.run() });
  return (
    <View
      ref={n => (node = n)}
      class={lit() ? "flex-row items-center justify-center rounded-[22px] border border-[#ffd297] bg-[#ffd297]" : "flex-row items-center justify-center rounded-[22px] border border-[#ffffff40] bg-[#0e1319bd]"}
      style={{ width: 84, height: 44 }}
    >
      <Text class={lit() ? "text-xs font-bold text-[#1d2025]" : "text-xs font-bold text-[#fff8ec]"}>{props.label}</Text>
    </View>
  );
}
const BUTTONS = [
  { label: "Back", run: () => showcase.step(-1) },
  { label: "Turn", run: () => { showcase.turning = !showcase.turning; }, on: () => showcase.turning },
  { label: "Glow", run: () => { showcase.glow = !showcase.glow; }, on: () => showcase.glow },
  { label: "Next", run: () => showcase.step(1) },
];
mount(() => {
  const size = useViewport(), title = watch(() => showcase.title());
  // Around the words a finger turns the view, as everywhere beside the buttons.
  return (
    <>
      <View class="absolute" style={{ hitPass: 1, insetL: 16.5, insetT: 15, width: 300, height: 24 }}><Text class="text-base font-bold text-[#101319c0]" style={{ hitPass: 1 }}>{title()}</Text></View>
      <View class="absolute" style={{ hitPass: 1, insetL: 16, insetT: 14, width: 300, height: 24 }}><Text class="text-base font-bold text-[#fff8ec]" style={{ hitPass: 1 }}>{title()}</Text></View>
      <View class="absolute flex-row justify-center gap-[6px]" style={{ insetL: 0, insetT: size().h - 64, width: size().w }}><For each={BUTTONS}>{b => <Button {...b} />}</For></View>
    </>
  );
});
