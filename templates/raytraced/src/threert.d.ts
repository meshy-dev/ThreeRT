// What ThreeRT adds to three.js's renderer in a project with "renderer": "hybrid".
import "three/webgpu";

declare module "three/webgpu" {
  interface WebGPURenderer {
    /** Missing in a browser. `available` is false on a GPU without ray queries: the scene is drawn by three.js alone. */
    rayTracing?: { enabled: boolean; readonly available: boolean };
  }
}
