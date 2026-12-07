// The phone's own services for a page, on `ThreeRT`: the safe area, the system keyboard, haptics,
// opening a URL outside the app. Hosts without them (desktop, a browser) get no-ops.
import { safeArea, virtualKeyboard } from "./window.ts";

type Sys = { keyboard?(kind: string): void; haptic?(kind: string): void; openURL?(url: string): void };

export type KeyboardKind = "text" | "number" | "url" | "email" | "search";
export type HapticKind = "light" | "medium" | "heavy" | "selection" | "success" | "warning" | "error";

export interface DeviceAPI {
  /** CSS px the notch, the status area and the home indicator take on each edge (updated on resize) */
  readonly safeArea: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  /** the system keyboard: text arrives as `beforeinput` / `input` / composition / key events on the focused element */
  readonly keyboard: { show(kind?: KeyboardKind): void; hide(): void; readonly visible: boolean; /** CSS px the keyboard covers at the bottom (navigator.virtualKeyboard's `geometrychange` says when it changes) */ readonly height: number };
  haptic(kind?: HapticKind): void;
  /** open a URL outside the app (the browser, another app) */
  openURL(url: string): void;
}

export function createDevice(): DeviceAPI {
  const sys = (globalThis as any).__native?.sys as Sys | undefined;
  let visible = false;
  return {
    safeArea,
    keyboard: {
      show(kind: KeyboardKind = "text") { visible = true; sys?.keyboard?.(kind); },
      hide() { visible = false; sys?.keyboard?.("hide"); },
      get visible() { return visible; },
      get height() { return virtualKeyboard._height; },
    },
    haptic(kind: HapticKind = "light") { sys?.haptic?.(kind); },
    openURL(url: string) { sys?.openURL?.(String(url)); },
  };
}
