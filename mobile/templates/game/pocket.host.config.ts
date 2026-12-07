// The app's interface is PocketJS (Solid components, compiled for ThreeRT's mobile host); the
// game is three.js. `threert dev` / `threert run` compile both into one bundle.
export default {
  hosts: [process.env.THREERT_POCKET_HOST ?? "./node_modules/@threert/cli/pocket/threert-mobile.host.json"],
  app: {
    id: "dev.threert.lanterns",
    title: "Lanterns",
    version: "1.0.0",
    entry: "src/app.tsx",
    output: "app",
    framework: "solid",
    viewport: { dynamic: { default: [402, 874], min: [320, 320], max: [4096, 4096] } },
    features: ["input.pointer", "input.text", "input.ime", "input.scroll", "display.viewport.live", "text.layout.native", "host.clipboard", "input.buttons"],
    // one three.js: its WebGPU build, for the app and the addons
    alias: { three: "three/webgpu" },
  },
};
