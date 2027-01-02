# Lamplight

A ray traced three.js scene: a room at night and one lamp. Click or tap the floor to move it, drag to look around. It plays
in [ThreeRT for macOS](https://threert.dev/download/), and as an iPhone app of its own.

**On the Mac**, open this folder with **Open project**. Save a file and the game starts again with the change.

**On an iPhone:**

```sh
npm install                                     # editor types only; the runtime brings three.js
threert run ios --team <your Apple team's id>   # built, installed and opened on the connected iPhone
```

It needs a Mac with Xcode, `threert` ([set up](https://github.com/meshy-dev/ThreeRT/blob/main/cli/README.md#set-up)) and an iPhone;
`threert doctor` says what is missing. The first build takes a few minutes. With the id in `THREERT_TEAM`, `npm run ios`
is enough.

| | |
| --- | --- |
| `threert.json` | Name, id, version, icon, [ray tracing settings](https://github.com/meshy-dev/ThreeRT/blob/main/webgpu/HYBRID.md#quality-and-reconstruction) |
| `src/main.ts` | The room, the lamp, what a finger does, the switch for ray tracing |
| `page.html` | What lies over the picture: a hint and a button, in HTML and CSS |
| `assets/room.json` | Colours and the lamp's strength |
| `icon.png` | The app's icon, 1024 px |

## Make it yours

1. Set `name` and `id` in `threert.json`. The id is permanent once the app is on the App Store.
2. Replace the scene in `src/main.ts`. It is plain three.js: ThreeRT traces the shadows of its lights and what its surfaces
   mirror. Keep `castShadow` and the shadow map: they are what an iPhone without ray tracing draws.
3. Load models and textures from `assets/`, with `GLTFLoader` for instance. They are in the app; nothing is downloaded.
4. Look at it on the phone. The simulator cannot trace rays.

## Publish it

1. Raise `build` in `threert.json` (and `version` for a new release).
2. `npm run archive` makes `build/iphone/<Name>.xcarchive`. Open it: Xcode shows it in the Organizer.
3. **Distribute App** sends it to App Store Connect, for TestFlight and the App Store. The app has to exist there under the
   same id.

What the app is made of and what a compiled game cannot do:
[One game as its own app](https://github.com/meshy-dev/ThreeRT/blob/main/iphone/README.md#one-game-as-its-own-app).
