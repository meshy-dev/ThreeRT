#!/usr/bin/env node
// The published CLI is bundled (dist/threert.js); in a ThreeRT checkout the TypeScript runs as is.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
const dist = fileURLToPath(new URL("../dist/threert.js", import.meta.url));
await import(existsSync(dist) ? dist : "../src/main.ts");
