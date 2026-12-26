// What hud.ts uses of PocketJS's runtime for the web, which has no types of its own.
declare module "pocketjs-web/wasm-ops.js" {
  export interface Contact { surface: number; id: number; x: number; y: number; cancelled: boolean }
  export interface Facts { buttons: number; contacts?: Contact[] }
  export interface WasmUi {
    readonly ops: {
      /** The topmost node with paint at a point, or 0. */
      hitTest(x: number, y: number): number;
    };
    boot(source: string, options: { host: string; tickHz: number; pak: ArrayBuffer; evaluate(source: string): unknown }): unknown;
    advance(facts: Facts, ticks: number): void;
    resizeViewport(width: number, height: number): void;
    drawHash(): number | bigint;
    renderPremultiplied(scale: number): Uint8Array;
  }
  export function createWasmUi(wasm: ArrayBuffer, options: { width: number; height: number; rasterDensity: number; host: string }): Promise<WasmUi>;
}
declare module "pocketjs-web/ui-layer.js" {
  export function createUiLayer(canvas: HTMLCanvasElement, instance: { readonly viewport: [number, number]; drawHash(): number | bigint; renderPremultiplied(scale: number): Uint8Array }): { present(scale: number): boolean };
}
