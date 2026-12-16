import { pagePointer } from "./capabilities.ts";
import { runPlayer } from "../runtime/player.ts";

const host = globalThis as any;
const boot = host.__boot;
if (boot.diagnostic) {
  const hasLadder = !!boot.game?.quality?.gpu?.length && !boot.generic;
  host.__androidPost(JSON.stringify({
    type: "diagnostic",
    graphics: boot.quality,
    tuning: hasLadder ? "manifest" : "generic",
    preset: boot.preset,
  }));
}
const { revision } = boot.game;
const scheme = boot.input?.scheme ?? (boot.input?.mode === "gamepad" ? "gamepad" : "touch");
runPlayer(revision.modules, pagePointer(boot.game.input, scheme) === "coarse");
