// The battle's HUD: an ordinary PocketJS app over the scene. What it paints takes the fingers, except where a node says
// `hitPass`; the rest of the screen turns the camera. The scene knows nothing of it.
import { mount } from "@pocketjs/framework";
import { Text, useViewport, View } from "@pocketjs/framework/components";
import { createGesture } from "@pocketjs/framework/gesture";
import { onFrame } from "@pocketjs/framework/lifecycle";
import type { NodeMirror } from "@pocketjs/framework/renderer";
import { createSignal, For, Show } from "solid-js";
import { battle, type Card } from "./battle";

/** The part of the game that is shown, taken once per frame. */
function watch<T>(read: () => T): () => T {
  const [value, set] = createSignal(read());
  onFrame(() => { set(() => read()); });
  return value;
}

const CARD = { w: 80, h: 108, gap: 8 };

function Bar(props: { x: number; y: number; w: number; share: number; from: string; label: string }) {
  return (
    // The bar covers a strip of the scene, and a finger on it goes to the scene.
    <View class="absolute rounded-[9px] border border-[#ffffff30] bg-[#0b0d14c0]" style={{ hitPass: 1, insetL: props.x, insetT: props.y, width: props.w, height: 18 }}>
      <View class="absolute rounded-[7px]" style={{ hitPass: 1, insetL: 1, insetT: 1, width: Math.max(0, (props.w - 4) * props.share), height: 14, bgColor: props.from }} />
      <View class="absolute flex-row items-center justify-center" style={{ hitPass: 1, insetL: 0, insetT: 0, width: props.w - 2, height: 16 }}>
        <Text class="text-xs font-bold text-[#ffffff]" style={{ hitPass: 1 }}>{props.label}</Text>
      </View>
    </View>
  );
}

function CardView(props: { card: Card; x: number; y: number }) {
  let node: NodeMirror | undefined;
  const [lift, setLift] = createSignal(0), can = watch(() => battle.can(props.card));
  createGesture({
    region: { node: () => node },
    axis: "y",
    onDown: () => setLift(-10),
    onMove: c => setLift(Math.min(0, c.dy) - 10),
    // Pulled out of the hand, it is played. A short pull puts it back.
    onUp: c => { setLift(0); if (c.dy < -48) battle.play(props.card); },
    onCancel: () => setLift(0),
  });
  return (
    <View
      ref={n => (node = n)}
      class="absolute rounded-[9px] border border-[#ffe2a8] bg-gradient-to-b from-[#3b2f55] to-[#171329]"
      style={{ insetL: props.x, insetT: props.y, width: CARD.w, height: CARD.h, translateY: lift(), opacity: can() ? 1 : 0.55 }}
    >
      <View class="absolute rounded-[6px]" style={{ insetL: 6, insetT: 26, width: CARD.w - 14, height: 38, bgColor: props.card.tint, opacity: 0.85 }} />
      <View class="absolute" style={{ insetL: 7, insetT: 6, width: 48, height: 16 }}><Text class="text-xs font-bold text-[#fff3d8]">{props.card.name}</Text></View>
      <View class="absolute flex-row items-center justify-center rounded-[8px] bg-[#4fa3ff]" style={{ insetL: CARD.w - 25, insetT: 5, width: 17, height: 17 }}><Text class="text-xs font-bold text-[#ffffff]">{props.card.cost}</Text></View>
      <View class="absolute" style={{ insetL: 7, insetT: 72, width: CARD.w - 14, height: 28 }}><Text class="text-xs text-[#d9d2ee]">{props.card.text}</Text></View>
    </View>
  );
}

function Button(props: { x: number; y: number; w: number; label: string; run: () => void }) {
  let node: NodeMirror | undefined;
  const [down, setDown] = createSignal(false);
  createGesture({ region: { node: () => node }, onDown: () => setDown(true), onUp: () => setDown(false), onCancel: () => setDown(false), onTap: () => props.run() });
  return (
    <View ref={n => (node = n)} class="absolute flex-row items-center justify-center rounded-[15px] border border-[#ffe2a8]" style={{ insetL: props.x, insetT: props.y, width: props.w, height: 30, bgColor: down() ? "#ffe2a8" : "#0b0d14c0" }}>
      <Text class={down() ? "text-xs font-bold text-[#171329]" : "text-xs font-bold text-[#ffe2a8]"}>{props.label}</Text>
    </View>
  );
}

function Hud() {
  const size = useViewport();
  const boss = watch(() => battle.boss.hp), hp = watch(() => battle.you.hp), energy = watch(() => battle.you.energy), hand = watch(() => battle.hand), over = watch(() => battle.over);
  // On a screen that stands there is no room beside the hand, so the button lies over it.
  const tall = () => size().h > size().w, step = () => Math.min(CARD.w + CARD.gap, (size().w - CARD.w - 16) / Math.max(1, hand().length - 1));
  const left = (n: number) => (size().w - CARD.w - step() * (hand().length - 1)) / 2 + step() * n, top = () => size().h - CARD.h + 6;
  const wide = () => Math.min(300, size().w - 32);
  return (
    <>
      <Bar x={(size().w - wide()) / 2} y={14} w={wide()} share={boss() / battle.boss.max} from="#e2523a" label={`${battle.boss.name}  ${boss()} / ${battle.boss.max}`} />
      <Bar x={tall() ? 16 : 12} y={tall() ? top() - 36 : size().h - 30} w={tall() ? 130 : 86} share={hp() / battle.you.max} from="#3f9d57" label={`You  ${hp()} / ${battle.you.max}`} />
      <Bar x={tall() ? 16 : 12} y={tall() ? top() - 60 : size().h - 54} w={tall() ? 130 : 86} share={energy() / 3} from="#3f7fd0" label={`Energy  ${energy()}`} />
      <For each={hand()}>{(card, n) => <CardView card={card} x={left(n())} y={top()} />}</For>
      <Button x={size().w - (tall() ? 108 : 98)} y={tall() ? top() - 48 : size().h - 42} w={tall() ? 92 : 86} label={over() ? "Again" : "End turn"} run={() => battle.endTurn()} />
      <Show when={over()}>
        <View class="absolute flex-row items-center justify-center bg-[#000000a0]" style={{ hitPass: 1, insetL: 0, insetT: size().h / 2 - 40, width: size().w, height: 56 }}>
          <Text class="text-2xl font-bold text-[#ffe2a8]" style={{ hitPass: 1 }}>{over() === "won" ? "Victory" : "Defeat"}</Text>
        </View>
      </Show>
    </>
  );
}
mount(() => <Hud />);
