// ThreeRT Go: the dev client's home screen. Open a project served by `threert dev` on a computer
// (typed, or from the projects opened before; a QR code from the terminal opens it directly), and
// it replaces this screen until the dev menu (shake, or a three-finger long press) brings you back.
//
// A PocketJS app on the mobile host's interface layer: text comes from the system keyboard as the
// runtime's input events (ThreeRT.keyboard), the list is kept in localStorage.
import { createSignal, For, Show } from "solid-js";
import { mount } from "@pocketjs/framework";
import { Focusable, Text, View } from "@pocketjs/framework/components";

interface Recent {
  url: string;
  name: string;
  at: number;
}

const g = globalThis as any;
const threert = g.ThreeRT ?? {};

function loadRecent(): Recent[] {
  try {
    return JSON.parse(g.localStorage?.getItem("recent") ?? "[]");
  } catch {
    return [];
  }
}

/** `192.168.1.5:8081`, `http://…`, `threert://…` → `http://host:port/` */
function normalize(text: string): string | null {
  let t = text.trim();
  if (!t) return null;
  t = t.replace(/^threert:\/\//, "http://").replace(/^exp:\/\//, "http://");
  if (!/^https?:\/\//.test(t)) t = "http://" + t;
  try {
    const u = new g.URL(t);
    if (!u.port && u.protocol === "http:") u.port = "8081";
    return `${u.protocol}//${u.host}/`;
  } catch {
    return null;
  }
}

function App() {
  // the safe area changes with rotation (and arrives with the first layout)
  const area = () => ({ ...(threert.safeArea ?? { top: 0, bottom: 0, left: 0, right: 0 }) });
  const [safe, setSafe] = createSignal(area());
  g.addEventListener("resize", () => setSafe(area()));
  const [recent, setRecent] = createSignal<Recent[]>(loadRecent());
  const [draft, setDraft] = createSignal("");
  const [editing, setEditing] = createSignal(false);
  const [status, setStatus] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  const remember = (r: Recent) => {
    const list = [r, ...recent().filter((x) => x.url !== r.url)].slice(0, 8);
    setRecent(list);
    g.localStorage?.setItem("recent", JSON.stringify(list));
  };

  const open = async (raw: string) => {
    const url = normalize(raw);
    if (!url) { setStatus("That is not an address: try 192.168.1.5:8081"); return; }
    stopEditing();
    setBusy(true);
    setStatus(`Connecting to ${url.slice(7, -1)}…`);
    try {
      const r = await g.fetch(url + "__threert/manifest.json", { cache: "no-store" });
      const m = r.ok ? await r.json() : {};
      remember({ url, name: String(m.name ?? url.slice(7, -1)), at: Date.now() });
      g.__native.sys.navigate(url);
    } catch {
      setStatus(`No ThreeRT dev server at ${url.slice(7, -1)}. Is \`threert dev\` running, on the same Wi-Fi?`);
    } finally {
      setBusy(false);
    }
  };

  // the address field: the system keyboard's text as the runtime's input events
  const stopEditing = () => { setEditing(false); threert.keyboard?.hide(); };
  g.addEventListener("beforeinput", (e: any) => {
    if (!editing()) return;
    if (e.inputType === "insertText" && e.data) setDraft(draft() + e.data);
    else if (e.inputType === "deleteContentBackward") setDraft(draft().slice(0, -1));
  });
  g.addEventListener("keydown", (e: any) => {
    if (editing() && e.key === "Enter") void open(draft());
  });

  return (
    <View class="w-full h-full flex-col bg-[#0d1117]" style={{ paddingT: safe().top + 16, paddingB: safe().bottom + 12 }}>
      <View class="flex-col px-6 gap-1">
        <Text class="text-4xl text-white font-bold">ThreeRT Go</Text>
        <Text class="text-sm text-[#8b949e]">three.js, native on this phone</Text>
      </View>

      <View class="flex-col px-6 pt-8 gap-3">
        <Text class="text-xs text-[#8b949e] font-bold">DEV SERVER</Text>
        <Focusable
          class={editing() ? "flex-row items-center px-4 py-3 rounded-xl bg-[#161b22] border-2 border-[#ff6a3d]" : "flex-row items-center px-4 py-3 rounded-xl bg-[#161b22] border-2 border-[#30363d]"}
          onPress={() => { setEditing(true); setStatus(""); threert.keyboard?.show("url"); }}
        >
          <Show when={draft() || editing()} fallback={<Text class="text-base text-[#6e7681]">192.168.1.5:8081</Text>}>
            <Text class="text-base text-white">{draft()}</Text>
            <Show when={editing()}>
              <View class="w-[2px] h-5 bg-[#ff6a3d]" />
            </Show>
          </Show>
        </Focusable>
        <Focusable class={busy() ? "flex-row justify-center items-center py-3 rounded-xl bg-[#8a3a22]" : "flex-row justify-center items-center py-3 rounded-xl bg-[#ff6a3d] active:bg-[#ff8a5d]"} onPress={() => void open(draft())}>
          <Text class="text-base text-white font-bold">{busy() ? "Connecting…" : "Open"}</Text>
        </Focusable>
        <Show when={status()}>
          <Text class="text-sm text-[#f0b8a8]">{status()}</Text>
        </Show>
      </View>

      <View class="flex-col px-6 pt-8 gap-2">
        <Text class="text-xs text-[#8b949e] font-bold">RECENT</Text>
        <Show when={recent().length} fallback={<Text class="text-sm text-[#6e7681]">Projects you open appear here.</Text>}>
          <For each={recent()}>
            {(r) => (
              <Focusable class="flex-row items-center justify-between px-4 py-3 rounded-xl bg-[#161b22] active:bg-[#1f262e]" onPress={() => void open(r.url)}>
                <View class="flex-col gap-1">
                  <Text class="text-base text-white font-bold">{r.name}</Text>
                  <Text class="text-xs text-[#8b949e]">{r.url.slice(7, -1)}</Text>
                </View>
                <Text class="text-base text-[#ff6a3d]">Open</Text>
              </Focusable>
            )}
          </For>
        </Show>
      </View>

      <View class="grow" />
      <View class="flex-col mx-6 p-4 gap-2 rounded-xl bg-[#11161d] border border-[#21262d]">
        <Text class="text-sm text-white font-bold">Connect a project</Text>
        <Text class="text-sm text-[#8b949e]">1. On your computer, in the project: npx threert dev</Text>
        <Text class="text-sm text-[#8b949e]">2. Scan its QR code with the Camera app</Text>
        <Text class="text-xs text-[#6e7681]">Same Wi-Fi network. Shake the phone for the dev menu.</Text>
      </View>
    </View>
  );
}

mount(() => <App />);
