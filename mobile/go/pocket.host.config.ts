// ThreeRT Go: the dev client's own screen (a PocketJS app on the mobile host's UI layer).
export default {
  hosts: ["../cli/pocket/threert-mobile.host.json"],
  app: {
    id: "dev.threert.go",
    title: "ThreeRT Go",
    version: "0.1.0",
    entry: "src/app.tsx",
    output: "go",
    framework: "solid",
    viewport: { dynamic: { default: [402, 874], min: [320, 320], max: [4096, 4096] } },
    features: ["input.pointer", "input.text", "input.ime", "input.scroll", "display.viewport.live", "text.layout.native", "host.clipboard", "input.buttons"],
  },
};
