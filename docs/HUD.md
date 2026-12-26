# A HUD on every host

A HUD is what a game lays over its scene: sticks, cards, a title, readouts, menus. ThreeRT has no HUD components of its
own and knows no kind of game. **A project names the file of its HUD, and the file's kind says what draws it.**

| File | Capability | What it is |
| --- | --- | --- |
| `.html` | `ui.html` | A page: elements over the canvas, laid out by a browser's engine |
| `.tsx`, `.jsx` | `ui.components` | An app of [PocketJS](https://github.com/pocket-nexus/pocketjs): a tree of components, for hosts with a document and without one |

There are two more cases, and neither has a file:

- An app that embeds the engine draws the HUD. The game describes it with `hud.set(...)` of
  [`@threert/gameplay`](../packages/gameplay/README.md).
- The game draws it in its own scene. `"hud": []` says so, and then nothing is asked of a host. The console renderers
  ([console/](../console/README.md)) draw one picture per frame with a perspective camera: **a second `render()` in a
  frame replaces the first**, so a HUD scene under an orthographic camera shows alone. `threert check` does not find this.

## In threert.json

```json
{ "entry": "main.ts", "hud": "hud.tsx" }
```

Several files are several HUDs, the one the game likes best first. **The first whose needs the host has is the one that
runs.** `needs` is for what a HUD asks beside what draws it:

```json
{
  "hud": [
    { "entry": "two-screens.html", "needs": ["display.auxiliary"] },
    "hud.tsx",
    "hud.html"
  ]
}
```

Without `hud`, a project's `html` is its HUD. `threert check --host <id>` says before a build whether the host draws one:

| Code | |
| --- | --- |
| `hud.unavailable` | the host draws none of the files (an error) |
| `hud.varies` | what a file needs is there on some devices only (a note) |
| `hud.undeclared` | the project says nothing of a HUD, and the host draws no HTML (a note) |

## A HUD of components

[`examples/cards`](../examples/cards) is a battle of cards with no stick in it: a hand of cards that are pulled out to be
played, bars, a button.

```text
examples/cards/
  threert.json   "entry": "main.ts", "hud": "hud.tsx"
  battle.ts      the battle: the boss, the hand, what a card does
  scene.ts       the golem on its field. Reads battle.ts.
  main.ts        starts scene.ts in a browser
  hud.tsx        the HUD. Reads battle.ts and plays cards in it.
```

```tsx
import { mount } from "@pocketjs/framework";
import { Text, View } from "@pocketjs/framework/components";
import { createGesture } from "@pocketjs/framework/gesture";
import { battle, type Card } from "./battle";

function CardView(props: { card: Card; x: number; y: number }) {
  let node: NodeMirror | undefined;
  createGesture({
    region: { node: () => node },
    onUp: c => { if (c.dy < -48) battle.play(props.card); },
  });
  return (
    <View ref={n => (node = n)} class="absolute rounded-[9px] bg-[#171329]" style={{ insetL: props.x, insetT: props.y, width: 80, height: 108 }}>
      <Text class="text-xs font-bold text-[#fff3d8]">{props.card.name}</Text>
    </View>
  );
}
```

Components, layout, gestures, focus and animation are PocketJS's. A game keeps what it draws in a file of its own, or
takes components from a package.

### The game and its HUD

**The HUD imports the game's modules, and they are the same objects the game has.** `battle` above is one battle. The HUD
is a script of its own, and what both scripts import is shared between them, packages such as `three` included. What only
the HUD imports belongs to it alone.

- State goes from the game to the HUD by reading. PocketJS calls `onFrame` once per frame, and a signal that is set there
  redraws the nodes that use it.
- Actions go from the HUD to the game by calling its functions.
- The game imports nothing of the HUD, so it runs the same without one.

PocketJS bakes the letters that a HUD uses. It finds them in the texts of the HUD's files and of the game's modules behind
it. A text that arrives at run time, from a server or a player, shows the letters found there and no others.

### Fingers

**What the HUD painted takes the finger that comes down on it, until that finger lifts. The scene gets all the others.**
A thumb on a stick and a thumb that turns the camera work at the same time, and the scene's code does not know of the HUD:
a page gets the pointer events of the fingers that are its own, `__v3d3d.frame(seconds, touches)` only those contacts.

A node with a background, a border, a picture or letters counts as painted. `style={{ hitPass: 1 }}` lets fingers
through a node that is only to be seen, such as a bar or a title. It holds for that node alone, so its `Text` has one too.

### Size

A HUD is laid out for the size it gets, and `useViewport()` says which: a screen that lies, one that stands, a foldable
that has opened. In a browser the short side has 360 to 719 logical pixels, and fewer in a smaller window or where the
long side would pass 1023. `videocore` has 640 × 360.

### Hosts

| Host | |
| --- | --- |
| `browser` | `threert run web` compiles the HUD and serves the page; `threert build web` leaves it in `.threert/web` ([hosts/browser](../hosts/browser/hud.ts)) |
| `videocore` | threert-vc4 on a Raspberry Pi CM0; `bun console/vc4/tools/build.ts main.ts --hud=hud.tsx` ([console/vc4](../console/vc4/README.md)) |
| `macos-window`, `windows-window`, `macos-widget`, `android`, `ios` | Not yet: `threert check` says `hud.unavailable`. A game for them has a page in its list as well. |

A build needs [Bun](https://bun.sh), which runs PocketJS's compiler. Mistakes in types are reported by file and line, in
the HUD's own files.

## For a new host

`compileHud()` of [`cli/src/hud.ts`](../cli/src/hud.ts) takes the game's script, the HUD's file and the
`pocket.host.json` of the host's PocketJS runtime. It gives `hud.js`, `hud.pak` with letters, styles and pictures, and the
list of what both scripts share. `shareSource()` makes the line of that list for the game's script, which runs first.

The host then has three things to do: run `hud.js` in the game's realm, draw PocketJS's output last in a frame, and give a
new finger to the HUD where PocketJS's `hitTest(x, y)` finds a node. Its contract gets `ui.components`.
