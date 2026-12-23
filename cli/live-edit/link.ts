// The line between the game and the tool that started it. This host has no network: the game talks through its log,
// and the tool answers with small numbered files that the game looks for on every frame.
import type { ToGame, ToTool } from "./messages.ts";

interface Host { readAsset?(id: string): ArrayBuffer | Uint8Array | string }
const host = () => (globalThis as unknown as { __native?: { sys?: Host } }).__native?.sys;

/** File names are 64 hexadecimal digits, like every asset's: a prefix no hash will have, and the number. */
export const messageFile = (n: number) => "11fe".repeat(12) + n.toString(16).padStart(16, "0");

export class Link {
  onMessage: (m: ToGame) => void = () => {};
  private next = 0;

  send(m: ToTool) { console.log("@live " + JSON.stringify(m)); }

  /** Takes every message that has arrived. */
  poll() {
    for (;;) {
      let data: ArrayBuffer | Uint8Array | string | undefined;
      try { data = host()?.readAsset?.(messageFile(this.next)); } catch { return; }
      if (data === undefined) return;
      this.next++;
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      this.onMessage(JSON.parse(text) as ToGame);
    }
  }
}
