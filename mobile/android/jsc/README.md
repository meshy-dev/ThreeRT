# JavaScriptCore for Android (arm64-v8a)

ThreeRT runs three.js r187 in a JavaScriptCore realm with Rust host modules bound through the JavaScriptCore C API
(`pocket-guest-jsc`, re-exported as `threert-jsc`). Apple platforms use the system's JavaScriptCore; Android has none
that apps may link, so the Android shell ships its own. This directory builds it: upstream WebKit (`PORT=JSCOnly`)
plus ICU, cross-compiled with the NDK and trimmed for size, as one `libjsc.so` that exports the C API and nothing else.

```sh
./build.sh                 # the default (small-nowasm) -> out/arm64-v8a/libjsc.so, out/include/JavaScriptCore/*.h
./build.sh small lean ...  # other variants -> out/variants/<name>/libjsc.so
./build.sh all && ./build.sh sizes   # every variant, then the size table (out/sizes.md)
smoke/run.sh small-nowasm  # build the smoke test, push it to the device or emulator adb sees, run it
                           # (bundles three from the repo's node_modules, or THREERT_NODE_MODULES=<dir>)
smoke/bench.sh 9 default small-nowasm small lean   # interleaved timing of several variants
```

A clean build on an M3 Max takes about 5 minutes (downloads: 1 GB NDK, 50 MB ICU, a sparse 120 MB WebKit checkout),
then about 2 minutes per variant. Logs go to `out/logs/`. Everything downloaded or built stays in `out/` (gitignored).

## Pinned inputs

| input | pin |
|---|---|
| WebKit | `e8331e16cd575e8782226d1c3b55e900eb0f5177` (main, 2026-12-07), sparse blobless fetch of `Source/{JavaScriptCore,WTF,bmalloc,cmake,WebGPU,ThirdParty/{unifdef,gtest,gmock}}`, `Tools/Scripts` |
| WebKit patches | `patches/webkit-000{1..5}-*.patch`, applied in order (below) |
| ICU | 79.1: `icu4c-79.1-sources.tgz` sha256 `06fa63ec…191d99`, `icu4c-79.1-data.zip` sha256 `b3a43000…7224` |
| NDK | r30 (30.0.16248370), sha1 from Google's SDK manifest; or `JSC_NDK=<r29+ NDK>` |

r27 (what the SDK on this Mac has) cannot build current WebKit: its libc++ has no `std::atomic_ref` and its clang
(18) rejects `[[gsl::suppress]]` on functions. Host tools: cmake, ninja, ruby, perl, python3, node (for the smoke
bundle), git, curl, unzip.

The patches, all small:

1. `0001` JSCOnly lists Linux WTF sources for Android; use the generic memory-pressure handler there as the WPE port does.
2. `0002` `WasmAddressType` used B3 types without B3 (WebAssembly without the optimizing tiers did not compile).
3. `0003` WTF's default language on Android comes from `LANG` (bionic's `setlocale` only knows `C`/`C.UTF-8`, which
   made the default locale `en-US-u-va-posix` and gave `localeCompare` POSIX collation).
4. `0004` a missing `#include "CCallHelpers.h"` (JIT without WebAssembly did not compile).
5. `0005` the BBQ WebAssembly JIT without the FTL: B3's helpers are built for BBQ, and `Options` turns off tiers that
   are compiled out (BBQ used to tier up into the missing OMG and crash).

0002 and 0004 fix upstream build breaks in configurations nobody builds, 0001 and 0005 make two configurations
possible; all four are worth sending upstream. 0003 is Android policy.

## Recommendation

**`small-nowasm` is the default: 12,765,320 bytes (12.17 MiB), 5.02 MiB in a zip -9**, against 18.97 / 7.17 MiB
for the jsc-android reference. It is the smallest build that passes the smoke test: JSC from December 2026 (the smoke test
checks ES2022 and newer: private fields, static blocks, `Set` methods, iterator helpers, RegExp `v` flag, ...),
LLInt + Baseline JIT + DFG JIT, ICU with English and Simplified Chinese, no WebAssembly. Built with `-Oz`, WebKit's
`ALWAYS_INLINE` not forced, no ARM64 disassembler, bmalloc/libpas.

**WebAssembly costs more than 1 MB** on top of it, so it is a separate decision:

| add to small-nowasm | libjsc.so | zip -9 | wasm loop (below) |
|---|---:|---:|---:|
| WebAssembly, in-place interpreter only (`small-ipint`) | +0.84 MB | +0.30 MiB | 436 ms |
| WebAssembly with the BBQ JIT (`small`) | +1.25 MB | +0.48 MiB | 58 ms |
| BBQ + OMG needs the FTL as well (`ftl`, at -Os) | +2.88 MB over `lean` | +1.20 MiB | 41 ms |

The interpreter alone is 7.5x slower than BBQ, which matters for Rapier; BBQ without the FTL is what patch 0005 makes
possible (upstream ties BBQ to the FTL). If physics in Wasm is wanted, `small` is the build to ship.

**What -Oz costs.** JIT-compiled JavaScript runs the same in every variant (the `numeric`, `three_math`, `js_loop`
columns). The C++ of the engine does not: against `lean` (-Os, 16.24 MiB) the three.js bundle parses and evaluates in
58 instead of 37 ms on the emulator and allocation-heavy code (`objects_strings`: maps, strings, small objects) takes
70 instead of 29 ms. -Oz saves 2.7 MiB (0.8 MiB compressed: `nowasm` 14.86 / 5.83 MiB against `small-nowasm`); the
-Os builds (`nowasm`, or `lean` with Wasm) are the ones to take if that is worth ~20 ms of first frame on this
emulator (more on a phone) and 2x faster allocation-heavy runtime paths. Not worth it in any case: the FTL (+2.88 MB for 15-20% on hot loops), `-O2` (+3.3 MB for
8% faster parsing), the machine outliner at -Os (-1.1 MB but compresses worse than without it, and slower).

## Sizes

`out/sizes.md`, from `./build.sh sizes` (the reference row needs jsc-android's library in `out/ref/`, see
`tools/sizes.sh`). zip -9 is the deflated size inside a zip, the order of what an APK download
of the library costs. The file size moves in 16 KB steps (segments are 16 KB-aligned), so for differences under
~50 KB compare the zip column.

| variant | libjsc.so bytes | MiB | zip -9 MiB | what is in it |
|---|---:|---:|---:|---|
| jsc-android 294992.0.0 (intl, npm) | 19896032 | 18.97 | 7.17 | reference: JSC from 2022, ICU with its full data |
| small-nowasm | 12765320 | 12.17 | 5.02 | as lean, -Oz, no WebAssembly |
| small-ipint | 13600904 | 12.97 | 5.32 | as lean, -Oz, Wasm in the interpreter only (no BBQ) |
| small | 14010504 | 13.36 | 5.50 | as lean, -Oz |
| lean | 17025160 | 16.24 | 6.37 | LLInt+Baseline+DFG, Wasm IPInt+BBQ, no FTL; bmalloc; -Os, no forced inlining, no disassembler; ICU en+zh |
| lean-ipint | 16550024 | 15.78 | 6.18 | as lean, Wasm in the interpreter only (no BBQ) |
| nowasm | 15583368 | 14.86 | 5.83 | as lean, no WebAssembly |
| ftl | 19908744 | 18.99 | 7.57 | as lean, + FTL and Wasm OMG (all tiers) |
| outline | 15878280 | 15.14 | 6.55 | as lean, + machine outliner |
| lean-O2 | 20334728 | 19.39 | 7.56 | as lean, -O2 |
| lean-inline | 19662984 | 18.75 | 7.28 | as lean, ALWAYS_INLINE forced (WebKit default) |
| lean-unwind | 18598024 | 17.74 | 6.81 | as lean, with unwind tables (.eh_frame) for native crash stacks |
| lean-sysmalloc | 16992392 | 16.21 | 6.36 | as lean, system malloc (needs heap pointer tagging off) |
| lean-icuen | 16697480 | 15.92 | 6.21 | as lean, ICU data English only |
| lean-icufull | 41797768 | 39.86 | 14.77 | as lean, ICU data for all locales |
| lean-threert | 16992392 | 16.21 | 6.36 | as lean, exporting only the 52 functions the Rust bindings use (what static linking would keep); exports threert |
| stock | 52807816 | 50.36 | 18.75 | all tiers, bmalloc, -O2, WebKit defaults (forced inlining, disassembler), ICU data for all locales |

Where the 12.2 MiB of `small-nowasm` go (`tools/breakdown.py`, `tools/bydir.py` on the link map): JSC runtime,
parser, bytecode compiler, GC and API 5.4 MiB; ICU 3.3 MiB (data 1.8, code 1.6); DFG 1.0 MiB; Yarr (RegExp) 0.5 MiB;
Baseline JIT and assembler 0.4 MiB; WTF 0.4 MiB; bmalloc 0.35 MiB; merged string literals 0.35 MiB; libc++ 0.1 MiB.

What each step of trimming bought, measured on the way (all `-Os`, bmalloc, ICU en+zh unless noted):

| step | libjsc.so bytes | change |
|---|---:|---:|
| first build: -Os, otherwise WebKit's defaults (forced inlining, ARM64 disassembler), system malloc, no FTL, Wasm interpreter | 20,400,264 | |
| no ARM64 disassembler (`-DENABLE_ARM64_DISASSEMBLER=0`) | 19,286,152 | -1.11 MB |
| bmalloc/libpas instead of system malloc (no tagged-pointer problem, faster) | 19,318,920 | +33 KB |
| `ALWAYS_INLINE` not forced | 16,697,480 | -2.62 MB |
| libc++abi demangler stubbed, build paths mapped out (`lean-ipint`) | 16,550,024 | -147 KB |
| + Wasm BBQ JIT (`lean`) | 17,025,160 | +475 KB |
| -Oz (`small`) | 14,010,504 | -3.01 MB |
| no WebAssembly (`small-nowasm`) | 12,765,320 | -1.25 MB |

Against `lean`, the other knobs: ThinLTO +0.52 MB (tried at -Os with forced inlining: 19,843,208), `-O2` +3.31 MB,
forced inlining +2.64 MB, the FTL +2.88 MB, the machine outliner at -Os -1.15 MB (but +0.18 MiB compressed),
unwind tables +1.57 MB (`lean-unwind`), system malloc -32 KB. Static linking (`lean-threert`: export only the 52
functions the bindings use) saves 32 KB (19 KB compressed). English-only ICU data saves 0.33 MB (`lean-icuen`; it
then fails the smoke test's three Chinese checks, as it should). All locales: +24.8 MB.

## Smoke test results

`smoke/run.sh <variant>` builds `smoke/smoke.c` (a native executable that uses only the 52 C API functions the
Rust bindings declare), pushes it with the library, an esbuild IIFE of `three/webgpu` (three 0.187.0, 1,647,786 bytes,
ES2023 target, syntax and whitespace minified as ThreeRT's own bundles) and `smoke/smoke.js`, and runs it through
`adb shell` four times: default, `JSC_useFTLJIT=0`, `JSC_useDFGJIT=0` (LLInt + Baseline), `JSC_useJIT=0` (LLInt only).
It creates a context, registers native functions as the bindings do (a class with `callAsFunction`), evaluates the
three.js bundle, builds a scene of 200 meshes with a TSL node material and serialises it, checks 21 language features
(private fields, static blocks, optional chaining, Proxy, BigInt, async/await, Set methods, iterator helpers, RegExp
`v` flag, ...) and 20 ICU behaviours (case mapping incl. `ß`/`İ`/Turkish/final sigma, NFC/NFD/NFKC/NFKD, collation incl.
zh pinyin, Intl number/date/plural/relative/list/segmenter/display names in en and zh, Date local time), runs three
CPU benchmarks and a WebAssembly module (sync compile, an `add` and a 50M-iteration f64 loop, compared with the same
loop in JS).

Every variant in the size table passes all checks in all four modes on the android-35 arm64 emulator (Pixel 6 AVD,
4 cores, Android 15, 4 KB pages), except `lean-icuen`'s three Chinese-locale checks. `small-nowasm`, `small` and
`lean` also pass on the 16 KB-page image (`system-images;android-35;google_apis_ps16k;arm64-v8a`). The output of the
last run of each is in `out/smoke/<variant>.txt`.

Timings, ms, on the emulator; minimum of 9-11 runs interleaved across variants (`smoke/bench.sh`; the host was
shared with other jobs, the medians are 5-30% higher). `three eval` = `JSEvaluateScript` of the 1.6 MB three.js
bundle (parse + top-level evaluation) in a fresh VM; `construct` = the 200-mesh scene plus `toJSON`. (Measured on
builds that differ from the final ones only in embedded source-file names, which a last rebuild shortened.)

| variant | context create | three eval | construct | numeric | three_math | objects_strings | js_loop | wasm_loop |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| small-nowasm | 3.1 | 57.9 | 17.9 | 20.7 | 39.2 | 69.6 | - | - |
| small-ipint | 3.2 | 60.8 | 15.3 | 20.2 | 39.7 | 67.4 | 51.3 | 436.4 |
| small | 3.1 | 59.1 | 17.4 | 20.6 | 39.2 | 66.3 | 54.3 | 58.5 |
| lean | 2.8 | 37.3 | 10.8 | 19.2 | 38.1 | 28.6 | 49.8 | 57.3 |
| outline | 2.9 | 43.2 | 13.8 | 20.0 | 38.1 | 35.8 | 50.0 | 58.0 |
| lean-O2 | 2.7 | 34.5 | 9.8 | 19.8 | 37.9 | 27.2 | 49.6 | 57.7 |
| lean-inline | 2.8 | 35.7 | 11.7 | 20.3 | 36.4 | 26.2 | 50.3 | 57.8 |
| lean-sysmalloc | 3.0 | 40.7 | 14.6 | 19.3 | 38.0 | 39.2 | 51.1 | 56.6 |
| ftl | 2.7 | 36.8 | 12.2 | 15.4 | 30.7 | 26.3 | 42.1 | 40.8 |
| stock | 2.9 | 34.1 | 11.5 | 15.5 | 29.8 | 26.7 | 41.8 | 40.1 |

The JIT works; the tiers, same units:

| variant, mode | numeric | three_math | objects_strings | js_loop | wasm_loop |
|---|---:|---:|---:|---:|---:|
| small-nowasm, default (DFG) | 20.7 | 39.2 | 69.6 | - | - |
| small-nowasm, `JSC_useDFGJIT=0` (Baseline) | 147.7 | 632.2 | 67.3 | - | - |
| small-nowasm, `JSC_useJIT=0` (LLInt) | 1804.6 | 859.0 | 120.5 | - | - |
| lean, default | 19.2 | 38.1 | 28.6 | 49.8 | 57.3 (BBQ) |
| lean, `JSC_useDFGJIT=0` | 134.6 | 369.5 | 30.3 | 282.3 | 57.6 (BBQ) |
| lean, `JSC_useJIT=0` | 1431.6 | 628.8 | 58.3 | 507.8 | 439.2 (IPInt) |
| ftl, default (FTL) | 15.4 | 30.7 | 26.3 | 42.1 | 40.8 (OMG) |
| ftl, `JSC_useFTLJIT=0` | 20.1 | 37.5 | 27.7 | 51.0 | 41.5 (OMG) |

`numeric` is a 20M-iteration arithmetic loop, `three_math` 400k Matrix4/Quaternion/Vector3 operations, `objects_strings`
300k Map lookups, string concatenations and small-object allocations, `js_loop`/`wasm_loop` the same 50M-iteration f64
loop in JS and in Wasm. Context creation, the first in the process, includes VM start-up.

## Linking it from the Rust host

`pocket-guest-jsc` only emits link lines on `target_os = "linux"`; on Android the host crate links the library and
sets the cfg that enables the bindings.

`.cargo/config.toml` (or `RUSTFLAGS`):

```toml
[target.aarch64-linux-android]
rustflags = ["--cfg", "pocket_guest_jsc_linux"]
```

The host crate's `build.rs`:

```rust
if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
    // out/arm64-v8a holds libjsc.so; copy it to the app's jniLibs/arm64-v8a as well.
    println!("cargo:rustc-link-search=native={}", jsc_dir.display());
    println!("cargo:rustc-link-lib=dylib=jsc");
}
```

`System.loadLibrary("<host cdylib>")` then loads `libjsc.so` as a `DT_NEEDED` dependency from the APK's native library
directory; no separate `loadLibrary("jsc")` is needed (API 23+).

- **Shared, not static.** Linking the archives into the cdylib instead would keep only what the 52 functions the
  bindings declare reach. Measured with an export list of exactly those 52 (`lean-threert`): 32 KB smaller (19 KB
  compressed). Not worth
  a 125 MB archive set and C++ runtime flags in the Rust link. If that changes, the default variant's archives are
  in `out/arm64-v8a/static/`, and the link (not tried from cargo) would be:

  ```rust
  println!("cargo:rustc-link-search=native={}", static_dir.display());
  println!("cargo:rustc-link-lib=static:+whole-archive=JavaScriptCoreAll"); // as libjsc.so is linked; --gc-sections trims it
  for lib in ["WTF", "bmalloc", "icui18n", "icuuc", "icudata"] {
      println!("cargo:rustc-link-lib=static={lib}");
  }
  println!("cargo:rustc-link-lib=c++_static"); // from the NDK sysroot
  println!("cargo:rustc-link-lib=c++abi");
  ```
- **libc++ is static and hidden** inside `libjsc.so` (about 100 KB with libc++abi and the unwinder). The library
  needs only `libc.so`, `libm.so`, `libdl.so` and `liblog.so`; the app does not ship `libc++_shared.so` for it, and
  other C++ in the app can use either STL without clashing (nothing C++ crosses the C API).
- **Exports:** the whole C API (`JS*`, `kJSClassDefinitionEmpty`), nothing else. Headers: `out/include/JavaScriptCore/`
  (`JavaScript.h` and the six headers it includes).
- **Minimum API level 28** (Android 9; `ANDROID_API=…` to change). Relocations are packed in Android's format
  (`--pack-dyn-relocs=android`); at `ANDROID_API>=30` the script switches to RELR.
- **16 KB pages:** linked with `-z max-page-size=16384`; WTF's page-size ceiling on Linux arm64 is 16 KB and libpas
  uses 16 KB granules. `small-nowasm`, `small` and `lean` pass the smoke test on the android-35 16 KB-page emulator
  image (Google Play requires 16 KB support).

## Runtime requirements

- **JIT memory.** JSC reserves 512 MB of address space for JIT code once per process and maps it read-write-execute
  (`[anon:JSJITCode]`, seen with `SMOKE_MAPS=1`; SELinux `execmem`), which Android allows for apps.
  `JSC_jitMemoryReservationSize` shrinks the reservation. If the mapping fails JSC falls back to the interpreters on
  its own; the smoke test's `JSC_useJIT=0` numbers show what that costs.
- **Heap pointer tagging.** On Android 11+ scudo returns heap pointers with a tag in the top byte. JSC's cells must
  have a zero top byte. The recommended variants use bmalloc/libpas, which gets its memory from `mmap` (untagged),
  so nothing is needed. With `USE_SYSTEM_MALLOC` (`lean-sysmalloc`) JSC takes GC blocks from `malloc` and the first
  context crashes; that variant turns tagging off for the whole process when it loads (`src/heap_tagging_off.c`,
  same effect as `android:allowNativeHeapPointerTagging="false"`). It saves only 32 KB and is slower, so it is not
  recommended.
- **Signals.** WTF suspends threads for conservative GC stack scanning with `SIGUSR1` (unblocking it in every thread
  that uses JSC); WebAssembly bounds checks and VM traps use `SIGSEGV`/`SIGBUS` handlers, which coexist with ART's
  through its signal chain (`libsigchain`). ART itself uses `SIGUSR1` in its signal-catcher thread, so set
  `JSC_SIGNAL_FOR_GC` to an otherwise unused real-time signal before the first context, e.g.
  `setenv("JSC_SIGNAL_FOR_GC", "<SIGRTMIN+4 as a number>", 1)` (JSC's option parser then prints a harmless
  "invalid option: JSC_SIGNAL_FOR_GC" to stderr; WTF reads the variable itself). Checked by hand with the smoke test:
  GC works with `SIGQUIT`, `SIGUSR1` and `SIGPIPE` blocked as ART blocks them (`SMOKE_BLOCK_SIGUSR1=1`), with and
  without `JSC_SIGNAL_FOR_GC=45`.
- **Thread stack.** JSC uses the real stack of the thread it runs on (`pthread_getattr_np`), capped at 5 MB
  (`JSC_maxPerThreadStackUsage`), minus 192 KB of reserved zones. Java threads get about 1 MB; run JS on a native
  thread with a larger stack (`std::thread::Builder::stack_size(4 << 20)` or more) so deep recursion in user code
  does not hit `RangeError: Maximum call stack size exceeded` early.
- **Locale and time zone.** Set `LANG` (e.g. `zh-CN` from `Locale.getDefault().toLanguageTag()`) before the first
  `JSGlobalContextCreate`; unset it means `en-US` (patch 0003). ICU on Android takes the time zone from the system property `persist.sys.timezone`
  (the smoke test sees `Asia/Shanghai` on the emulator), not from `TZ`.
- **Options** are read from `JSC_*` environment variables once, at the first `JSGlobalContextCreate` (e.g.
  `JSC_useJIT=0`, `JSC_useDFGJIT=0`, `JSC_useConcurrentJIT=0`). The C API has no other way to set them.
- **Microtasks** (promise jobs) run when the outermost C API call returns (`JSEvaluateScript`,
  `JSObjectCallAsFunction`), as on Apple platforms. `queueMicrotask`, timers and the rest of the web APIs are the
  host's to provide.

## ICU

JSC needs ICU for case mapping, normalisation, collation, `Intl`, and for `Date` (local time and time zone names
come from `ucal_*`). ICU 79.1 is built as static libraries with `-Os`, legacy converters, transliteration, regular
expressions, file I/O and services compiled out, its C API unversioned (`U_DISABLE_RENAMING`) and everything hidden in
`libjsc.so`. The data goes through ICU's data build tool with a filter (`icu/<set>.json`):

- `min` (default): locales `en`, `en_US`, `zh`, `zh_Hans`, `zh_Hans_CN` (plus root); root collation with code-point
  Han order and only the `pinyin` tailoring of `zh`; no break-iterator dictionaries, line-break rules, converters,
  names, confusables, transliteration; no pool bundles. 33.5 MB of ICU data -> 1.86 MB (0.73 MB gzipped).
- `en`: as `min` without Chinese.
- `full`: all locales (converters and the like still out), 26 MB.

To add a locale, add it to `includelist` in `icu/min.json`; the build rebuilds ICU (half a minute).

**Android's own ICU (`libicu.so`, API 31+) cannot replace it.** The NDK exposes 270-306 functions: `u_*` string and
character functions, `ubrk`, `ucol`, `unorm2`, `uloc`, `uldn`, `utext`, `ubidi`, `uscript`, `utrans`. JSC also calls
`ucal_*` (49 functions; `Date` needs them), `udat_*`, `udatpg_*`, `unum_*`, `unumf_*`, `unumrf_*`, `uplrules_*`,
`ulistfmt_*`, `ureldatefmt_*`, `udtitvfmt_*`, `ucurr_*`, `unumsys_*` and more, none of which the NDK has, and its own
ICU build would bring back the common library they depend on. Using the system ICU would mean writing a `Date`
back end and stubbing `Intl` formatting (it would throw), to save the 1.6 MB of ICU code and 1.8 MB of data (0.73 MB of it
gzipped data; the compressed total is an estimate of 1.3 MB), and raising the minimum to Android 12. Not done.

## Gotchas

- Crash backtraces stop at the first frame: the library has no unwind tables (`-fno-asynchronous-unwind-tables`;
  `lean-unwind` shows they cost 1.57 MB) and no frame pointers. `out/variants/<v>/libjsc.unstripped.so`
  symbolizes the top frame (`llvm-symbolizer --obj=…`). For a debuggable build add `-funwind-tables -fno-omit-frame-pointer -g1` to
  `TARGET_FLAGS` (or build `lean-unwind` for production crash stacks).
- JSC writes diagnostics (`dataLog`, `WTFLogAlways`, crash reasons) to stderr, which Android discards. Redirect
  stderr to logcat in the host if you need them.
- libc++abi's demangler is stubbed out (`src/no_demangle.c`, -131 KB): the few crash-time backtraces JSC prints show
  mangled names.
- The ICU data build drops break-iterator dictionaries, so `Intl.Segmenter` with `granularity: "word"` splits
  Chinese and Thai per character, and line-break rules (JSC does not use them; WebCore would).
- `ALWAYS_INLINE` is not forced (`-DALWAYS_INLINE=inline`, also `ALWAYS_INLINE_LAMBDA`/`_CALLEE`). Nothing in JSC
  relied on it in the smoke tests; if an upstream change does, `lean-inline` is the comparison build.
- `-Oz` turns on AArch64's machine outliner; outlined code compresses less well, which is why `outline` (the
  outliner at -Os) is smaller than `lean` uncompressed but larger in a zip.
- `build.sh` builds the `JavaScriptCore` target plus the `JavaScriptCoreJIT` object subtarget (jit, dfg, ftl, bytecode,
  llint sources: WebKit splits them out when precompiled headers are on and only static *consumers* link them) and
  merges both into `libJavaScriptCoreAll.a`.
- The emulator (`sdk_gphone64_arm64`, Android 15) runs on an M3 Max under the Hypervisor framework; its timings are
  not a phone's. The host was busy with other work during the measurements, hence min-of-N interleaved runs.

## Not verified

- **Real hardware.** Everything ran on the arm64 emulator on an M3 Max (Hypervisor framework), a much faster CPU
  than a phone's; expect parse and C++-heavy numbers to scale by the CPU gap. Nothing ran on Android older than 15.
- **An app process.** The smoke test runs as `shell` through `adb`, not in an `untrusted_app` process with ART. An
  interim `lean` build has run inside the ThreeRT Android shell on an android-35 emulator (three.js renders, first
  frame 180 ms after process start); `small-nowasm` has not been run in the app.
- `JSC_SIGNAL_FOR_GC` with ART: only simulated (blocked signal mask); which real-time signal is free in the shell's
  process is not checked.
- Static linking into the Rust cdylib: not linked; the 32 KB figure is the same link with the 52-symbol export list.
- WebAssembly beyond a tiny hand-written module: Rapier itself was not run. Wasm memory/`fast memory` signal
  handling under ART not exercised.
- Memory footprint, GC under pressure, long-running stability, multi-threaded use of one VM: not measured.
- The same three.js bundle in an Android WebView, for the comparison the size goal is about: not measured.
- Bun's prebuilt Android JSC (`oven-sh/WebKit` `bun-webkit-linux-arm64-android*.tar.gz`): not linked. It is built
  with the FTL, the remote inspector, Bun's additions (`USE_BUN_JSC_ADDITIONS`, `Bun__*`/`WTFTimer__*` hooks),
  external mimalloc and ICU data that only Bun's zstd decompression hook can read, at -O3; none of that can be
  removed from a prebuilt archive, so it would land above `stock` minus ICU data. The LTO tarball's bitcode is
  clang 23 and cannot be read by the NDK's clang 21.
- Other ABIs (armeabi-v7a, x86_64) and Linux build hosts: not built (the script has the Linux NDK pin but was only
  run on macOS).
