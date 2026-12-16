// What the ThreeRT shells give a game besides three.js (android/examples/README.md).
// The logical screen is 960 × 540 on every device: the canvas, the HUD and
// touch positions share it, and the shell scales it to the display.

interface PocketControl {
  remove(): void;
}
interface PocketPanel extends PocketControl {
  setFill(rgb: number, opacity?: number): void;
  /** Moves the top left corner; the size stays. */
  moveTo(x: number, y: number): void;
}
interface PocketText extends PocketControl {
  setText(text: string): void;
}
interface PocketLabel extends PocketText {
  moveTo(x: number, y: number): void;
}

type PocketInput =
  | { type: "axis"; lx: number; ly: number; rx: number; ry: number }
  | { type: "button"; code: string; down: boolean }
  | { type: "touch"; id: number; phase: "down" | "move" | "up" | "cancel"; x: number; y: number }
  | { type: "suspend" };

interface PocketHooks {
  /** A retained rectangle. Colors are 0xRRGGBB. */
  panel(x: number, y: number, width: number, height: number, rgb: number, radius?: number, opacity?: number): PocketPanel;
  /** One line of text. Slots 0–7 are 13, 14, 16, 18, 21, 26, 32 and 12 px. */
  label(x: number, y: number, width: number, height: number, text: string, slot?: number, rgb?: number, center?: boolean): PocketLabel;
  /** 52 px high. Pressed by a tap or by its controller key ("a", "b", "x", "y"…). */
  button(x: number, y: number, width: number, key: string, text: string, activate: () => void, accent?: number): PocketText;
  /** Input no control claimed: sticks, buttons, touches, and "suspend" when the app goes to the background. */
  onInput(handler: (event: PocketInput) => void): void;
}

interface ThreeRTQualityState {
  gpuLevel: number;
  cpuLevel: number;
  maxGpuLevel: number;
  maxCpuLevel: number;
  renderHeight: number;
  targetFps: number;
  qualityMode: "auto" | "quality" | "performance" | "fixed";
  deviceTier: "low" | "mid" | "high";
  tileBandwidthConstrained: boolean;
  reason: string;
}

interface ThreeRTQualitySpec {
  gpuLevels?: number;
  cpuLevels?: number;
  apply?: (state: ThreeRTQualityState) => void;
  warmup?: (state: ThreeRTQualityState) => Promise<void> | void;
}

interface ThreeRTTrialDriver {
  start: (status: any, pad?: any) => any;
  stop?: (reason: string, status?: any, pad?: any) => void;
}

type ThreeRTRenderer = import("three/webgpu").WebGPURenderer;

declare const ThreeRT: {
  readonly version: 1;
  readonly device: {
    readonly tier: "low" | "mid" | "high";
    readonly tileBandwidthConstrained: boolean;
    readonly capabilities: readonly string[];
    readonly inputScheme: "touch" | "gamepad";
  };
  createRenderer(
    options: { prefer: ("raster")[]; fallback: "throw" },
    settings?: { antialias?: boolean },
  ): Promise<ThreeRTRenderer>;
  extensions: { get(name: "pocket"): { hooks: PocketHooks } | undefined };
  quality: {
    getState(): ThreeRTQualityState;
    register(spec: ThreeRTQualitySpec): ThreeRTQualityState;
    onChange(listener: (state: ThreeRTQualityState) => void): () => void;
    onWarmup(handler: (state: ThreeRTQualityState) => Promise<void> | void): void;
    warmup(): Promise<void>;
  };
  trial: {
    register(driver: ThreeRTTrialDriver): void;
  };
};

/** What the shell knows at launch. `input.scheme` is how this device plays the game: "touch" or "gamepad". */
declare const __boot: { input?: { scheme?: "touch" | "gamepad"; mode?: "touch" | "gamepad" } } | undefined;
