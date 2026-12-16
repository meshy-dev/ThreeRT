import type { TitleInput } from "./capabilities.ts";

// Bindings describe a controller, not an Android key layout. The Activity normalizes hardware first.
export type Button = "a" | "b" | "x" | "y" | "l1" | "r1" | "l2" | "r2" | "up" | "down" | "left" | "right" | "start" | "select";
export type Controls = Partial<Record<Button, string>> & {
  stick: "wasd" | "arrows" | "pointer";
  aim: "pointer" | "relative" | "arrows";
};

export type Profile = {
  shortTitle: string;
  hint: string;
  start: string;
  trial: "derby" | "snowball" | "anatomy" | "room" | "bull" | "drift" | "coast";
  controls: Controls;
  // How the title can be played and what each way needs (capabilities.ts, android/INPUT.md).
  // Review it with the controls: the gamepad needs follow from the bindings above.
  input: TitleInput;
  // A new upstream package may change the buttons or the requirements for starting a match.
  version: string;
};

const wasd = { up: "KeyW", down: "KeyS", left: "KeyA", right: "KeyD", stick: "wasd" } as const;
const arrows = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", stick: "arrows" } as const;
const drive = { ...wasd, aim: "pointer", a: "Space", b: "Escape", l2: "KeyS", r2: "KeyW", start: "Enter" } as const;
// The D-pad repeats the left stick's keys, so these titles need no stick.
const buttons: TitleInput["gamepad"] = { needs: ["input.buttons"] };
// The page shows its own touch controls on a coarse pointer.
const pageTouch: TitleInput["touch"] = { needs: ["input.touch"], controls: "page" };

export const profiles: Record<string, Profile> = {
  "demolition-derby-smash-sxn37j2dlhku": {
    version: "v1", trial: "derby", shortTitle: "Demolition Derby",
    hint: "A starts and boosts · Left stick steers · RT accelerates · LT brakes · B pauses",
    start: "Press A at the title and again with an unlocked car. LB and RB preview cars. Press B to pause and A to resume.",
    input: { gamepad: buttons, touch: pageTouch },
    controls: { ...drive, x: "KeyM", l1: "PrevCar", r1: "NextCar", y: "Mouse0" },
  },
  "snowball-showdown-aziya2emdfxl": {
    version: "v9", trial: "snowball", shortTitle: "Snowball Showdown",
    hint: "A starts · Left stick moves · Right stick aims · Hold RT to pack, release to throw",
    start: "Press A to start a solo round. Hold RT to pack a snowball, release to throw, and press Y to switch view.",
    // The right stick aims through the page's touch look zone and the throw button
    // (controls.ts), so the touch controls stay on with a controller too.
    input: { gamepad: { needs: ["input.buttons", "input.analog.right"], pointer: "coarse" }, touch: pageTouch },
    controls: {
      ...wasd, aim: "relative", a: "Space", b: "Escape", x: "KeyH", y: "KeyV",
      r2: "KeyJ", r1: "KeyJ", start: "Escape", l2: "Mouse0",
    },
  },
  "ent-neck-dissection-surgical-anatomy-xk34wvlnvxid": {
    version: "v1", trial: "anatomy", shortTitle: "ENT Anatomy",
    hint: "A plays · D-pad steps · X toggles labels · Hold RT and move right stick to orbit",
    start: "Wait for the anatomy model, then press A. Use LB and RB to zoom. Hold LT to pan.",
    // The D-pad steps and plays. Orbit and pan want the right stick but are not required.
    input: { gamepad: buttons, touch: pageTouch },
    controls: {
      ...arrows, aim: "pointer", a: "Space", x: "KeyL", start: "Space",
      y: "Mouse0", r2: "Mouse0", l2: "Mouse2", l1: "WheelDown", r1: "WheelUp",
    },
  },
  "neon-air-hockey-b5xlkztkiiwx": {
    version: "v1", trial: "room", shortTitle: "Neon Air Hockey",
    hint: "Two players required · Open a Meshy Land room · Left stick moves the paddle",
    start: "Open the official game page and join a room with a second player. There is no solo mode.",
    // Played in the system browser, which reads the controller through the Gamepad API.
    input: { gamepad: buttons, touch: pageTouch },
    controls: { ...wasd, aim: "pointer", a: "Mouse0", b: "Escape", start: "Enter" },
  },
  "8-seconds-s3ynx3jy3qcg": {
    version: "v5", trial: "bull", shortTitle: "8 Seconds",
    hint: "A opens the gate · Left stick balances · A closes the results, then A rides again",
    start: "Wait for the gate, then press A. After a ride, press A to close the results and A again to restart.",
    input: { gamepad: buttons, touch: pageTouch },
    controls: { ...wasd, aim: "pointer", a: "Space", b: "Escape", y: "KeyV", start: "Space", l1: "KeyQ", r1: "KeyE" },
  },
  "neon-coast-z2eikiyl4tnx": {
    version: "v2", trial: "coast", shortTitle: "Neon Coast",
    hint: "A starts · Left stick steers · RT accelerates · LT brakes · X drifts · Y boosts",
    start: "Press A to start a three-lap time attack. Steer with the left stick. Hold RT for gas, LT to brake, X to drift or Y for nitro.",
    input: { gamepad: buttons, touch: pageTouch },
    controls: {
      ...wasd, aim: "pointer", a: "Enter", start: "Enter", b: "Escape", x: "Space", y: "ShiftLeft",
      l1: "KeyQ", r1: "KeyE", l2: "KeyS", r2: "KeyW",
    },
  },
  "nocturna-5ekur3242sm7": {
    version: "v1", trial: "drift", shortTitle: "Nocturna",
    hint: "A starts and drifts · RT accelerates · LT brakes · Left stick steers · X restarts",
    start: "Press A to race. Hold A while steering to drift and straighten up to finish a combo.",
    input: { gamepad: buttons, touch: pageTouch },
    controls: { ...drive, x: "KeyR", y: "Mouse0" },
  },
};
