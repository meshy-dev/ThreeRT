import type * as THREE from "three/webgpu";
import type { Input, Layout } from "./layout.ts";

/** A scene that `tools/neural/teach.ts` can teach a network for, as the default export of a module. */
export interface Lesson {
  /** Called once, with the renderer that draws the network's inputs. */
  load(renderer: THREE.WebGPURenderer): Promise<Lessons> | Lessons;
  /** Where the network's inputs differ from `layoutFor`'s. */
  inputs?: Input[];
  /** The middle of what is seen, in metres: positions are counted from here. */
  origin?: [number, number, number];
  traced?: boolean;
}
export interface Lessons {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** Puts camera, lights and things where the application may have them. `random` gives numbers from 0 to 1. */
  view(random: () => number): void;
  /** What moves, in numbers of about -1 to 1. The application gives `enableNeuralShading` the same. */
  conditions?(): ArrayLike<number>;
}

/** What the network for a scene gets to see: enough for most. */
export function layoutFor(lesson: Lesson, conditions: number): Layout {
  const inputs: Input[] = lesson.inputs ?? [
    { from: "luminance", scale: 1 }, { from: "color", scale: 2 }, { from: "albedo", scale: 2 }, { from: "normal", scale: 2 }, { from: "guide", scale: 2 },
    { from: "roughness", scale: 2 }, { from: "metalness", scale: 4 }, { from: "position", scale: 4 }, { from: "view", scale: 4 },
    ...conditions ? [{ from: "conditions", scale: 4, count: conditions } as Input] : [],
  ];
  return { origin: lesson.origin ?? [0, 0, 0], inputs, ...lesson.traced ? { traced: true } : {} };
}
