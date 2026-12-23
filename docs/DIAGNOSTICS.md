# Compatibility reports

Every title you open in a ThreeRT client gets a **compatibility report**: what the project asks for, what this client
and this device give it, and what went wrong. It answers "does this app work with this runtime here, and if not, why",
and it is what to ask for when someone reports a problem.

Nothing is sent. A report is a file on the device. It leaves the device only when the person copies, shares or saves it.

## Find a report

| Client | While a title is open | Afterwards |
| --- | --- | --- |
| macOS | The checklist button in the player's bar, or **Game › Compatibility Report** (⌘I) | **Settings › Reports** |
| Windows | The checklist button in the player's bar, or Ctrl+Shift+I | **Settings › Reports** |
| iPhone | The checklist button beside the picture, with **Settings › Diagnostics** on | **Settings › Reports** |
| Android | **Report** in the game menu | **Settings › Reports** in the library's menu |

When a title stops with an error, its card has a **Report** button on every client (**X** on a controller, on Android).
The clients keep the last eight sessions, and **Clear Reports** removes them.

## Ask someone for a report

> Open the title again until it goes wrong. Then open **Settings › Reports**, choose the title at the top, press
> **Copy** (or **Share** or **Save**) and paste it here.

**Copy** gives the readable text. A saved file (and what the iPhone shares) also has everything as JSON after the line
`--- data (JSON) ---`.

## Read a report

The first lines are the verdict and its reasons.

| Verdict | Level | Meaning |
| --- | --- | --- |
| Starting, Checking | `checking` | The game has no GPU device yet, or something is still unknown, such as ray tracing pipelines being built |
| Compatible | `ok` | Everything the project asks for is here. Errors the game logged are counted, but not blamed on compatibility |
| Runs with limits | `limited` | It runs with less than it asked for: no ray tracing on this GPU, lighter settings on a handheld, another upscaler, no graphics card, or GPU errors while it ran |
| Not compatible | `blocked` | A need is not met: package format, renderer, a required feature, WebGPU device features or limits, controls |
| Stopped by an error, Could not start | `failed` | Every need is met, and it failed anyway. The reason is the error |
| Ended unexpectedly | `failed` | The app went away during the session. Android adds what the system recorded: a native crash, no memory, no answer |

Then one line per fact. `[ok]` matches, `[note]` is worth knowing, `[!]` runs differently here, `[no]` cannot run,
`[?]` is not known yet. Lines without a mark only state a fact.

| Section | What it has |
| --- | --- |
| Project and client | The match itself: package format, renderer, each of `rendererRequirements`, the WebGPU device the game asked for, a missing graphics card, GPU errors such as running out of memory, ray tracing and why a view is not traced, its settings against what this device applied, three.js, controls |
| Runtime | The renderers installed and their features, compute, extensions, missing web APIs, the page runtime's commit |
| GPU | Name and backend, ray queries, optional WebGPU features, limits below WebGPU's defaults |
| Session | Project, version, package digest and address, client, device, system, drawn size, frame rate |
| Messages | The page's warnings and errors, each once with a count |

A frame rate is one second of frames, measured 12 seconds after the start and when someone opens the report.

## What a report leaves out

`scrubText` in [compatibility.ts](../android/runtime/compatibility.ts) replaces home folders, app containers, email
addresses, and the user name and query of a URL. The clients do the same for errors of their own. A game's messages
are quoted, so read a report before you post it in public.

## How it works

The page writes the report, so all four clients say the same things. A shell shows it and keeps it. The "Published
package" row comes from the library's last check with the publisher ([content updates](CONTENT-UPDATES.md)).

| Part | File |
| --- | --- |
| Facts to report. Pure, no page globals | [android/runtime/compatibility.ts](../android/runtime/compatibility.ts) |
| Collects the facts in the page and posts | [android/runtime/report.ts](../android/runtime/report.ts) |
| macOS and iPhone | [Report.swift](../macos/ThreeRT/Report.swift) (model), [Reports.swift](../macos/ThreeRT/Reports.swift) (store and views) |
| Windows | [Reports.cs](../windows/app/Reports.cs) (model and store), [ReportView.cs](../windows/app/ReportView.cs) |
| Android | [Reports.java](../android/app/src/dev/threert/play/Reports.java), [ReportVerdict.java](../android/app/src/dev/threert/play/ReportVerdict.java), [ReportPage.java](../android/app/src/dev/threert/play/menu/ReportPage.java) |

A shell turns it on by booting the page with these two:

```js
boot.client  = {name, version, build?, os, device, arch, memoryMb}
boot.package = {source, files, digest, format, version, build, rendererRequirements, builtWith, hybrid, hybridV2}
```

`boot.package` is what the package says about itself, before the device changes anything (Android's `HybridProfile`
replaces a project's ray tracing settings). A page without `boot.client` reports nothing: the library, benchmarks'
timing and a packaged app (`threert build`) are untouched.

```js
// page → shell: at the start, when something changes, before {type:"error"}, and when asked
{type:"compatibility", asked, schema: 1, verdict: {level, title, reasons},
 sections: [{title, rows: [{label, value, level?, detail?}]}], text, data}
// shell → page
{type:"compatibility"}
```

A shell draws `verdict` and `sections` as they are and copies `text`. `data` has the raw facts. Readers ignore fields
they do not know. `schema` changes only if an existing field changes its meaning.

The page watches what already goes through the runtime: `ThreeRT.resolveRenderer`, `GPUAdapter.requestDevice`,
the device's `uncapturederror`, `console.warn` and `console.error`, and the error that ends a session. It adds no work to a frame. The one exception
is the one-second frame count above.

The shell adds what only it knows: a failure outside the page, a project it could not download or read, and a session
it never closed. A client that leaves the screen on a phone or a handheld marks the session closed first, so being
stopped in the background is not taken for a crash.

`builtWith` (`{sdk, three}`) in `files.json` comes from `threert package`. It is for the report only. A client must not
refuse a package because of it.

## Test it

```sh
node --test android/tests/compatibility.test.ts      # the words, and the page with a real package
bash android/tests/jvm.sh                             # Android's verdict rules
dotnet run --project windows/tests -- android/catalog/test/admission.tsv
```

The Mac and iPhone builds run [macos/tests/reports.swift](../macos/tests/reports.swift). For a running client, the test
hook `THREERT_DRIVE='[[2000,{"type":"compatibilityReport"}]]'` opens the report on macOS, Windows and iPhone, and
`THREERT_STATE` has it as `report`.
