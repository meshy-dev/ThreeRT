#!/bin/bash
# Build a standalone, locally signed OpenXR demonstration. The game and
# ThreeRT platform runtime are embedded in the Rust cdylib at build time.
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_HOME:?}" "${ANDROID_NDK_HOME:?}" "${THREERT_JSC_LIB_DIR:?}" "${OPENXR_LOADER_AAR:?}"
case "$(uname)" in Darwin) host=darwin-x86_64;; Linux) host=linux-x86_64;; *) exit 2;; esac
tools="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/$host"
export PATH="$tools/bin:$ANDROID_HOME/build-tools/${BUILD_TOOLS:-35.0.1}:$PATH"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=aarch64-linux-android29-clang
export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="--cfg pocket_guest_jsc_linux"
export CC_aarch64_linux_android=aarch64-linux-android29-clang
export CXX_aarch64_linux_android=aarch64-linux-android29-clang++
export AR_aarch64_linux_android=llvm-ar
lib=out/package/lib/arm64-v8a
mkdir -p "$lib" out/classes
node examples/orbit-breaker/bake.mjs
for entry in runtime game; do
  source=../../webgpu/js/index.ts
  if [ "$entry" = game ]; then source=examples/orbit-breaker/main.js; fi
  "${ESBUILD:-../../node_modules/.bin/esbuild}" "$source" --bundle --format=iife --target=es2022 --outfile="out/$entry.js"
done
replay=()
if [ "${THREERT_XR_THREADED:-0}" = 1 ]; then replay=(--features threaded-replay); fi
cargo build --locked ${replay[@]+"${replay[@]}"} --example orbit_breaker --release --target aarch64-linux-android -j "${JOBS:-6}"
cp "${CARGO_TARGET_DIR:-target}/aarch64-linux-android/release/examples/liborbit_breaker.so" "$lib/libthreert_openxr.so"
cp "$THREERT_JSC_LIB_DIR/libjsc.so" "$lib/"
cp "$tools/sysroot/usr/lib/aarch64-linux-android/libc++_shared.so" "$lib/"
unzip -p "$OPENXR_LOADER_AAR" prefab/modules/openxr_loader/libs/android.arm64-v8a/libopenxr_loader.so > "$lib/libopenxr_loader.so"
jar="$ANDROID_HOME/platforms/android-35/android.jar"
javac --release 11 -classpath "$jar" -d out/classes src/HandTracking.java examples/orbit-breaker/Orbit.java
d8 --lib "$jar" --min-api 29 --output out/package out/classes/dev/threert/openxr/HandTracking.class out/classes/dev/threert/orbitxr/*.class
aapt2 link --manifest examples/orbit-breaker/AndroidManifest.xml -I "$jar" -o out/orbit.apk
(cd out/package; zip -qr ../orbit.apk classes.dex lib)
zipalign -f -P 16 4 out/orbit.apk out/aligned.apk
key="${DEBUG_KEY:-out/debug.jks}"
if [ ! -f "$key" ]; then
  keytool -genkeypair -alias orbit -keyalg RSA -keysize 2048 -validity 3650 -keystore "$key" -storepass android -keypass android -dname "CN=Orbit local test"
fi
apksigner sign --ks "$key" --ks-pass pass:android --out out/OrbitNative.apk out/aligned.apk
apksigner verify --verbose out/OrbitNative.apk
