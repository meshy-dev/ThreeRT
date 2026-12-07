// Lanterns: a three.js scene under a PocketJS interface, in one bundle.
//
// The scene (scene.ts) is plain three.js. The interface is Solid on PocketJS: a counter, a Clear
// button and a wish field. ThreeRT draws the interface over the scene every frame; a touch that
// starts on a control is the interface's, any other reaches the canvas (a tap on the water).
// The field takes the system keyboard, IME included (ThreeRT.keyboard + input events).
import { createSignal, Show } from "solid-js";
import { mount } from "@pocketjs/framework";
import { Focusable, Text, View } from "@pocketjs/framework/components";
import { createLake } from "./scene.ts";

const g = globalThis as any;
const threert = g.ThreeRT ?? {};

function App() {
  const lake = createLake();
  const [count, setCount] = createSignal(0);
  lake.onCount(setCount);
  const [wish, setWish] = createSignal("");
  const [preedit, setPreedit] = createSignal("");
  const [editing, setEditing] = createSignal(false);
  const area = () => ({ ...(threert.safeArea ?? { top: 0, bottom: 0 }) });
  const [safe, setSafe] = createSignal(area());
  g.addEventListener("resize", () => setSafe(area()));

  // a tap on the water releases a lantern with the wish
  g.document.body.addEventListener("click", (e: MouseEvent) => {
    if (editing()) { setEditing(false); threert.keyboard?.hide(); return; }
    if (lake.release(e.clientX, e.clientY, wish())) threert.haptic?.("light");
  });
  // the keyboard's text
  g.addEventListener("beforeinput", (e: any) => {
    if (!editing()) return;
    if (e.inputType === "insertText" && e.data) setWish((wish() + e.data).slice(0, 24));
    else if (e.inputType === "deleteContentBackward") setWish([...wish()].slice(0, -1).join(""));
  });
  g.addEventListener("compositionupdate", (e: any) => editing() && setPreedit(e.data ?? ""));
  g.addEventListener("compositionend", () => setPreedit(""));
  g.addEventListener("keydown", (e: any) => {
    if (editing() && e.key === "Enter") { setEditing(false); threert.keyboard?.hide(); }
  });

  return (
    <View class="w-full h-full flex-col justify-between" style={{ paddingT: safe().top + 8, paddingB: safe().bottom + 12 }}>
      <View class="flex-row justify-between items-center px-4">
        <View class="px-4 py-2 rounded-xl bg-[#0b1024cc]">
          <Text class="text-base text-[#ffd27a] font-bold">{count() === 1 ? "1 lantern" : `${count()} lanterns`}</Text>
        </View>
        <Focusable class="px-4 py-2 rounded-xl bg-[#0b1024cc] active:bg-[#232b52]" onPress={() => lake.clear()}>
          <Text class="text-base text-white">Clear</Text>
        </Focusable>
      </View>
      <View class="flex-col px-4 gap-2">
        <Text class="text-sm text-[#aab3d9]">Tap the water to release a lantern</Text>
        <Focusable
          class={editing() ? "flex-row items-center px-4 py-3 rounded-xl bg-[#0b1024ee] border-2 border-[#ffb35a]" : "flex-row items-center px-4 py-3 rounded-xl bg-[#0b1024cc] border-2 border-[#2a3360]"}
          onPress={() => { setEditing(true); threert.keyboard?.show("text"); }}
        >
          <Show when={wish() || preedit() || editing()} fallback={<Text class="text-base text-[#7480b0]">Write a wish</Text>}>
            <Text class="text-base text-white">{wish()}</Text>
            <Text class="text-base text-[#ffb35a]">{preedit()}</Text>
            <Show when={editing()}>
              <View class="w-[2px] h-5 bg-[#ffb35a]" />
            </Show>
          </Show>
        </Focusable>
      </View>
    </View>
  );
}

mount(() => <App />);
