# Build ThreeRT for Android

The build produces an ARM64 APK for Android 10 (API 29) and later. The target SDK is 35. The commands below run from the repository root. They use the Android command line tools directly. Android Studio, Gradle and a connected handheld are optional.

## Prepare the host

Use macOS on Apple Silicon or Intel, or Linux x86-64. Have Bash, a host C compiler and linker, Node.js 24 with npm, rustup with its Cargo proxy, curl, tar, unzip, zip, OpenSSL and either `shasum` or `sha256sum` available. The macOS command line tools supply the host compiler and linker. Allow several GiB of free space for archives, SDK tools and Rust builds.

If you already have Android tools, set the [paths below](#existing-installations) first. Run `bash android/tools/setup.sh` to prepare missing dependencies. For a machine that needs to download Android tools, review the [Android SDK License Agreement](https://developer.android.com/studio/terms) and use the following command only after you have accepted it.

```sh
bash android/tools/setup.sh --sdk-license-accepted
bash android/tools/setup.sh --check
npm --prefix android test
CARGO_NET_OFFLINE=true node android/build.ts
```

The APK is `out/android/ThreeRT.apk`. The build checks the signature. Pass `--release` to `node android/build.ts` for the release optimization profile. Both profiles use the signing identity configured below.

For a parallel installation, run `node android/build.ts --preview` and install `out/android/ThreeRT-Preview.apk`. This builds **ThreeRT Preview** as `dev.threert.preview` with its own data directory and the same signing configuration.

Setup uses local caches and the current user's rustup installation. It leaves system packages, shell profiles, SDK license files and existing signing identities alone. The license switch confirms prior acceptance for that invocation. Setup never runs an SDK license acceptance command.

## Distribution build

The published app (threert.dev's Android download) is **ThreeRT** with the application id `dev.threert.android`. Its releases 0.4.0–0.5.3 were signed with the release keystore `~/.config/threert-platform/android-release.jks` (alias `threert`, certificate SHA-256 `b212b803…6766811`); its passwords sit beside it in `android-release.properties` (`storePassword`, `keyAlias`, `keyPassword`). Keep both out of the repository and backed up: an APK signed with any other key cannot update an installed copy.

```sh
node android/build.ts --distribution --version 0.6.0
```

writes `out/android/ThreeRT-0.6.0-android-arm64.apk`: the release profile, id `dev.threert.android`, version name `0.6.0` and version code `6000` (major × 100000 + minor × 1000 + patch, as 0.5.3 was 5003; `--build N` overrides it, and it must stay above 5003). `THREERT_ANDROID_KEYSTORE` and `THREERT_ANDROID_KEYSTORE_PROPERTIES` point at another keystore and properties file. The passwords reach `apksigner` through its environment, never its command line. Check the result with `apksigner verify --print-certs`.

## Build offline

Prepare the host once while connected. To validate a disconnected build, keep the checkout, user toolchains and caches in place, then run the following commands.

```sh
bash android/tools/setup.sh --offline
bash android/tools/setup.sh --check
CARGO_NET_OFFLINE=true RUSTUP_AUTO_INSTALL=0 node android/build.ts
```

- `--check` checks installed tools, locked Cargo metadata, npm package versions, the JSC binary, catalog plans and the signing pair. It never installs packages, downloads archives or generates a key.
- `--offline` can unpack locally cached tools, run npm in offline mode, relink JSC and generate a missing development identity. It needs the pinned Rust toolchain, targets and Cargo dependencies already present.
- The checkout includes catalog metadata and [plan hashes](catalog/plans.sha256). Online setup fills missing plans in `$THREERT_ANDROID_HOME/plans` (default `~/.cache/threert-android/plans`). To refresh just this cache after installing Node dependencies, run `node android/tools/prepare.ts`. The planner fetches versioned publisher inputs in memory and stores only digests, dependencies and structural edits. The build verifies the cache offline. Keep the matching plan files when transferring the cache to a disconnected host. Playing a hosted project for the first time still needs a connection.

A fresh checkout on a prepared host needs the root and Android package lockfiles, the npm cache for the same OS and CPU, and Cargo's registry and Git caches including PocketJS. Keep these caches available to the same user. Avoid copying user configuration, credentials or signing keys. Setup reads [the repository Rust pin](../rust-toolchain.toml) and installs the Android target and the repository's WebAssembly target on an online host. It uses [the native lockfile](native/Cargo.lock) and checks that target-specific dependencies resolve offline. Leave `RUSTUP_TOOLCHAIN` unset so the build follows the same pin.

## Existing installations

Keep the same absolute paths exported for setup and for [build.ts](build.ts). The default cache is `$HOME/.cache/threert-android`, overridden by `THREERT_ANDROID_HOME`. The following table uses `$cache` as shorthand for that directory.

| Setting | Default or effect |
| --- | --- |
| `ANDROID_HOME` | Selects an installed Android SDK with `platforms/android-35/android.jar` and `build-tools/35.0.0`. The NDK path is independent. |
| `ANDROID_JAR` | Platform JAR override. Without an SDK root the default is `$cache/platform/android-35/android.jar`. |
| `ANDROID_BUILD_TOOLS` | Build Tools directory override. Without an SDK root the default is `$cache/build-tools/android-15`. |
| `ANDROID_NDK_HOME` | NDK r27c (27.2.12479018), default `$cache/ndk`. |
| `JAVA_HOME` | JDK 17, default `$cache/jdk/Contents/Home` on both supported host OSes. |
| `THREERT_JSC_LIB_DIR` | Directory containing the pinned `libjsc.so`, default `$cache/modern/oven-groups`. |
| `THREERT_ANDROID_KEY` | Unencrypted PKCS#8 DER key, default `$cache/dev-key.pk8`. |
| `THREERT_ANDROID_CERT` | Matching X.509 PEM certificate, default `$cache/dev-cert.pem`. |

For example, point at an SDK managed by Android Studio on macOS with the platform, tools and side-by-side NDK installed.

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/27.2.12479018"
export JAVA_HOME="$(/usr/libexec/java_home -v 17)"
bash android/tools/setup.sh
```

Setup checks explicitly configured SDK and JDK locations. If a path is incomplete, repair that installation or unset the override to use the private cache. If an existing `node_modules` tree is stale, move it aside before retrying. Setup uses `npm ci` only for a missing tree and disables install scripts.

## Cache inputs

[setup.sh](tools/setup.sh) pins the SHA-256 digests for each host. It validates each archive before extraction. Use the corresponding files below to repopulate a private cache on an already licensed host. Archives containing host tools must match the host OS and CPU.

| File relative to the cache | Upstream |
| --- | --- |
| `platform.zip` | [Android SDK Platform 35 revision 2](https://dl.google.com/android/repository/platform-35_r02.zip) |
| `build-tools.zip` | Android SDK Build Tools 35.0.0 for [macOS](https://dl.google.com/android/repository/build-tools_r35_macosx.zip) or [Linux](https://dl.google.com/android/repository/build-tools_r35_linux.zip) |
| `ndk.zip` | [Android NDK r27c](https://github.com/android/ndk/wiki/Unsupported-Downloads#r27c), `android-ndk-r27c-darwin.zip` or `android-ndk-r27c-linux.zip` |
| `jdk.tar.gz` | [Eclipse Temurin JDK 17.0.21.1+2](https://github.com/adoptium/temurin17-binaries/releases/tag/jdk-17.0.21.1%2B2), HotSpot tarball for the host |
| `modern/oven-groups/bun-webkit-linux-arm64-android.tar.gz` | [JavaScriptCore build inputs and notices](JSC.md). A custom JSC directory also moves the archive there. |

On a checksum mismatch, confirm the host, revision and file size first. Move a damaged archive aside and retry online. The JSC build verifies the archive, linked library digest, 63 exported functions and ARM64 segment alignment. See [JSC.md](JSC.md) for modified builds and source distribution requirements.

## Development signing

When both default signing files are absent, setup creates a private RSA development key and a self-signed certificate outside the repository. It checks the pair on each run. An incomplete pair, an existing standalone `dev-key.pem` or missing custom files will stop setup. Restore the matching pair to preserve the identity of existing installs. Keep private keys out of source control and shared archives. Use your own protected signing procedure for distribution.
