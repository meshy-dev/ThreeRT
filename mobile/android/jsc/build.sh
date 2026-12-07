#!/usr/bin/env bash
# Builds a size-optimised JavaScriptCore (C API only) for Android arm64-v8a.
#
#   ./build.sh                 the default variant (small-nowasm) -> out/arm64-v8a/libjsc.so + out/include
#                              (+ its static archives in out/arm64-v8a/static)
#   ./build.sh small lean ...  named variants -> out/variants/<name>/libjsc.so
#   ./build.sh all             every variant, then out/sizes.md
#   ./build.sh sizes           only the size table
#
# Sources are pinned: WebKit by commit (sparse, blobless git fetch), ICU by release tarball sha256.
# Everything downloaded or built stays under out/ (gitignored). See README.md for the variants and how to link.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
OUT=${JSC_OUT:-$HERE/out}
SRC=$OUT/src
BUILD=$OUT/build
LOG=$OUT/logs

WEBKIT_REPO=https://github.com/WebKit/WebKit.git
WEBKIT_COMMIT=e8331e16cd575e8782226d1c3b55e900eb0f5177 # main, 2026-12-07
ICU_VERSION=79.1
ICU_SHA256=06fa63ecb521048f8082f12ad988f6b678d90cbd88aafce24cbc94902b191d99
ICU_DATA_SHA256=b3a430009bb5fab77b1a4b98fab85cc8f887e26d4e4166121724298ae14d7224 # icu4c-<v>-data.zip
ICU_MAJOR=${ICU_VERSION%%.*}

# Lowest Android API level the library runs on. 28 = Android 9; the build uses nothing newer.
ANDROID_API=${ANDROID_API:-28}
# NDK r30: current WebKit needs libc++ >= 19 (std::atomic_ref) and clang >= 19; r27 has 18 of both. The NDK is
# downloaded into out/ (sha1 from Google's SDK repository manifest) unless JSC_NDK points at an r29+ NDK.
NDK_VERSION=r30 # ndk;30.0.16248370
case "$(uname -s)" in
  Darwin) NDK_HOST=darwin-x86_64; NDK_ZIP=android-ndk-$NDK_VERSION-darwin.zip; NDK_SHA1=c060be96767eefbb8e0a27796d6f43115fc1a0c4
          JOBS=${JOBS:-$(sysctl -n hw.ncpu)} ;;
  Linux) NDK_HOST=linux-x86_64; NDK_ZIP=android-ndk-$NDK_VERSION-linux.zip; NDK_SHA1=5107f898313790e449e87eee2183d9a20602dee9
          JOBS=${JOBS:-$(nproc)} ;;
  *) echo "unsupported host $(uname -s)" >&2; exit 1 ;;
esac
NDK=${JSC_NDK:-$OUT/ndk/android-ndk-$NDK_VERSION}
TC=$NDK/toolchains/llvm/prebuilt/$NDK_HOST
TARGET=aarch64-linux-android$ANDROID_API
CC="$TC/bin/clang"
CXX="$TC/bin/clang++"
AR="$TC/bin/llvm-ar"
RANLIB="$TC/bin/llvm-ranlib"
STRIP="$TC/bin/llvm-strip"
RUBY=${RUBY:-$(command -v /opt/homebrew/opt/ruby/bin/ruby || command -v ruby)}

# Common target flags. -ffunction-sections/-fdata-sections let the final link drop everything the C API
# cannot reach; no unwind tables (WebKit builds with -fno-exceptions) saves ~8% of .text+.eh_frame.
TARGET_FLAGS="--target=$TARGET -march=armv8-a+crc -ffunction-sections -fdata-sections -fno-unwind-tables -fno-asynchronous-unwind-tables -fomit-frame-pointer -mno-omit-leaf-frame-pointer -fno-stack-protector -DU_DISABLE_RENAMING=1 -DU_STATIC_IMPLEMENTATION=1 -DU_HIDE_OBSOLETE_UTF_OLD_H=1"

mkdir -p "$OUT" "$SRC" "$BUILD" "$LOG" "$OUT/dl"

say() { printf '\n== %s\n' "$*"; }

# ---------------------------------------------------------------------------------------------------------------------
# Sources

fetch_webkit() {
  local dir=$SRC/WebKit
  if [ -d "$dir/.git" ] && [ "$(git -C "$dir" rev-parse HEAD 2>/dev/null)" = "$WEBKIT_COMMIT" ] && [ -f "$dir/.patched" ]; then
    return
  fi
  say "fetch WebKit $WEBKIT_COMMIT (sparse: JavaScriptCore, WTF, bmalloc, cmake)"
  rm -rf "$dir"
  git init -q "$dir"
  git -C "$dir" remote add origin "$WEBKIT_REPO"
  git -C "$dir" sparse-checkout set --cone Source/JavaScriptCore Source/WTF Source/bmalloc Source/cmake Source/WebGPU \
    Source/ThirdParty/unifdef Source/ThirdParty/gtest Source/ThirdParty/gmock Tools/Scripts
  git -C "$dir" fetch -q --depth 1 --filter=blob:none origin "$WEBKIT_COMMIT"
  git -C "$dir" checkout -q FETCH_HEAD
  for p in "$HERE"/patches/webkit-*.patch; do
    [ -e "$p" ] || continue
    echo "patch $(basename "$p")"
    git -C "$dir" apply "$p"
  done
  touch "$dir/.patched"
}

download() { # url sha256 dest
  local url=$1 sum=$2 dest=$3
  if [ -f "$dest" ] && [ "$(shasum -a 256 "$dest" | cut -d' ' -f1)" = "$sum" ]; then return; fi
  say "fetch $url"
  curl -fsSL -o "$dest.part" "$url"
  [ "$(shasum -a 256 "$dest.part" | cut -d' ' -f1)" = "$sum" ] || { echo "sha256 mismatch: $url" >&2; exit 1; }
  mv "$dest.part" "$dest"
}

fetch_ndk() {
  [ -x "$CC" ] && return
  [ -z "${JSC_NDK:-}" ] || { echo "no clang in JSC_NDK=$JSC_NDK" >&2; exit 1; }
  local zip=$OUT/dl/$NDK_ZIP
  if [ ! -f "$zip" ] || [ "$(shasum -a 1 "$zip" | cut -d' ' -f1)" != "$NDK_SHA1" ]; then
    say "fetch NDK $NDK_VERSION"
    curl -fsSL -o "$zip.part" "https://dl.google.com/android/repository/$NDK_ZIP"
    [ "$(shasum -a 1 "$zip.part" | cut -d' ' -f1)" = "$NDK_SHA1" ] || { echo "NDK sha1 mismatch" >&2; exit 1; }
    mv "$zip.part" "$zip"
  fi
  rm -rf "$OUT/ndk"; mkdir -p "$OUT/ndk"
  unzip -q "$zip" -d "$OUT/ndk"
}

fetch_icu() {
  local base=https://github.com/unicode-org/icu/releases/download/release-$ICU_VERSION
  download "$base/icu4c-$ICU_VERSION-sources.tgz" "$ICU_SHA256" "$OUT/dl/icu4c-$ICU_VERSION-sources.tgz"
  download "$base/icu4c-$ICU_VERSION-data.zip" "$ICU_DATA_SHA256" "$OUT/dl/icu4c-$ICU_VERSION-data.zip"
  if [ ! -f "$SRC/icu/.extracted-$ICU_VERSION" ]; then
    rm -rf "$SRC/icu"
    tar -xzf "$OUT/dl/icu4c-$ICU_VERSION-sources.tgz" -C "$SRC"
    touch "$SRC/icu/.extracted-$ICU_VERSION"
  fi
}

# ---------------------------------------------------------------------------------------------------------------------
# ICU: a host build (its tools run during the cross build and the data filtering), the filtered data, and a static,
# size-optimised cross build. ICU's own C API names stay unversioned (U_DISABLE_RENAMING) and all of ICU is hidden
# inside libjsc.so.

build_icu_host() {
  local dir=$BUILD/icu-host
  [ -x "$dir/bin/icupkg" ] && return
  say "ICU host tools"
  rm -rf "$dir"; mkdir -p "$dir"
  # A default (shared) build: the cross build runs these tools against their own data library.
  (cd "$dir" && CFLAGS=-O1 CXXFLAGS=-O1 "$SRC/icu/source/configure" \
     --disable-samples --disable-tests --disable-extras --disable-layoutex >"$LOG/icu-host.log" 2>&1 \
   && make -j"$JOBS" >>"$LOG/icu-host.log" 2>&1) || { tail -30 "$LOG/icu-host.log"; exit 1; }
}

# $1 = data set, a filter for ICU's data build tool (icu/<set>.json):
#   min   en + zh_Hans locales, root collation with code-point Han order + zh pinyin, no break dictionaries
#   en    as min without zh
#   full  all locales; only converters, transliteration and other things JSC never asks for are left out
# ICU's code is always -Os: three.js does not spend its time in ICU.
build_icu() {
  local set=$1; local dir=$BUILD/icu-$set
  [ -f "$dir/lib/libicui18n.a" ] && [ -f "$dir/lib/libicudata.a" ] && return
  say "ICU $ICU_VERSION target build, data: $set"
  rm -rf "$dir"; mkdir -p "$dir"
  cp -R "$SRC/icu/source" "$dir/src"
  # The data sources (icu4c-*-data.zip) replace the prebuilt .dat so the filter applies.
  rm -rf "$dir/src/data"
  unzip -q "$OUT/dl/icu4c-$ICU_VERSION-data.zip" -d "$dir/src"
  local flags="$TARGET_FLAGS -Os -fvisibility=hidden -DUCONFIG_NO_LEGACY_CONVERSION=1 -DUCONFIG_NO_TRANSLITERATION=1 -DUCONFIG_NO_REGULAR_EXPRESSIONS=1 -DUCONFIG_NO_FILE_IO=1 -DUCONFIG_NO_SERVICE=1 -DU_CHARSET_IS_UTF8=1"
  (cd "$dir" && ICU_DATA_FILTER_FILE="$HERE/icu/$set.json" CC="$CC" CXX="$CXX" AR="$AR" RANLIB="$RANLIB" \
     CFLAGS="$flags" CXXFLAGS="$flags -std=c++17 -fno-exceptions -fvisibility-inlines-hidden" \
     LDFLAGS="--target=$TARGET" \
     "$dir/src/configure" --host=aarch64-linux-android --with-cross-build="$BUILD/icu-host" \
       --enable-static --disable-shared --with-data-packaging=static --disable-renaming \
       --disable-samples --disable-tests --disable-extras --disable-icuio --disable-layoutex --disable-tools \
       --disable-debug --enable-release >"$LOG/icu-$set.log" 2>&1 \
   && make -j"$JOBS" >>"$LOG/icu-$set.log" 2>&1) || { tail -40 "$LOG/icu-$set.log"; exit 1; }
  mkdir -p "$dir/include/unicode"
  cp "$dir/src/common/unicode/"*.h "$dir/src/i18n/unicode/"*.h "$dir/include/unicode/"
  ls -l "$dir/lib/"*.a | awk '{print $5, $NF}'
}

# ---------------------------------------------------------------------------------------------------------------------
# Variants. Compile-time knobs (each a separate WebKit build) and link-time knobs (ICU data set, exports).

variant_config() {
  # Sets: JIT_FLAGS (WebKit cmake), OPT, MALLOC (bmalloc | system), ICU_SET, EXPORTS, EXTRA_CXX, DESC.
  # Every variant but stock builds -Os without the ARM64 disassembler and without forced inlining; see README.md.
  local v=$1
  local base="-DENABLE_JIT=ON -DENABLE_DFG_JIT=ON -DENABLE_FTL_JIT=OFF"
  local ipint="$base -DENABLE_WEBASSEMBLY=ON -DENABLE_WEBASSEMBLY_BBQJIT=OFF -DENABLE_WEBASSEMBLY_OMGJIT=OFF"
  local bbq="$base -DENABLE_WEBASSEMBLY=ON -DENABLE_WEBASSEMBLY_BBQJIT=ON -DENABLE_WEBASSEMBLY_OMGJIT=OFF"
  local nowasm="$base -DENABLE_WEBASSEMBLY=OFF -DENABLE_WEBASSEMBLY_BBQJIT=OFF -DENABLE_WEBASSEMBLY_OMGJIT=OFF"
  local all="-DENABLE_JIT=ON -DENABLE_DFG_JIT=ON -DENABLE_FTL_JIT=ON -DENABLE_WEBASSEMBLY=ON -DENABLE_WEBASSEMBLY_BBQJIT=ON -DENABLE_WEBASSEMBLY_OMGJIT=ON"
  # The ARM64 disassembler (1 MB) only serves JSC_dumpDisassembly and friends.
  local nodis="-DENABLE_ARM64_DISASSEMBLER=0"
  # WebKit's ALWAYS_INLINE (2600 uses in JSC) left to the compiler's judgement: -2.6 MB, no measurable cost.
  local noinline="-DALWAYS_INLINE=inline -DALWAYS_INLINE_LAMBDA= -DALWAYS_INLINE_CALLEE="
  JIT_FLAGS=$bbq; OPT=-Os; MALLOC=bmalloc; ICU_SET=min; EXPORTS=capi; EXTRA_CXX="$nodis $noinline"
  case "$v" in
    lean) # recommended
      DESC="LLInt+Baseline+DFG, Wasm IPInt+BBQ, no FTL; bmalloc; -Os, no forced inlining, no disassembler; ICU en+zh" ;;
    lean-ipint)
      JIT_FLAGS=$ipint
      DESC="as lean, Wasm in the interpreter only (no BBQ)" ;;
    nowasm)
      JIT_FLAGS=$nowasm
      DESC="as lean, no WebAssembly" ;;
    ftl) # + FTL (B3/Air) and Wasm OMG
      JIT_FLAGS=$all
      DESC="as lean, + FTL and Wasm OMG (all tiers)" ;;
    outline) # + AArch64's machine outliner (which -Oz turns on)
      EXTRA_CXX="$nodis $noinline -mllvm -enable-machine-outliner=always"
      DESC="as lean, + machine outliner" ;;
    small)
      OPT=-Oz
      DESC="as lean, -Oz" ;;
    small-ipint)
      OPT=-Oz; JIT_FLAGS=$ipint
      DESC="as lean, -Oz, Wasm in the interpreter only (no BBQ)" ;;
    small-nowasm) # the default: the smallest build that passes the smoke test
      OPT=-Oz; JIT_FLAGS=$nowasm
      DESC="as lean, -Oz, no WebAssembly" ;;
    lean-O2)
      OPT=-O2
      DESC="as lean, -O2" ;;
    lean-inline) # WebKit's forced inlining kept
      EXTRA_CXX=$nodis
      DESC="as lean, ALWAYS_INLINE forced (WebKit default)" ;;
    lean-unwind) # what crash reports with full native stacks cost
      EXTRA_CXX="$nodis $noinline -funwind-tables -fasynchronous-unwind-tables"
      DESC="as lean, with unwind tables (.eh_frame) for native crash stacks" ;;
    lean-sysmalloc)
      MALLOC=system
      DESC="as lean, system malloc (needs heap pointer tagging off)" ;;
    lean-icuen)
      ICU_SET=en
      DESC="as lean, ICU data English only" ;;
    lean-icufull)
      ICU_SET=full
      DESC="as lean, ICU data for all locales" ;;
    lean-threert)
      EXPORTS=threert
      DESC="as lean, exporting only the 52 functions the Rust bindings use (what static linking would keep)" ;;
    stock) # a default JSCOnly release build, for reference: all tiers, -O2, forced inlining, disassembler, all ICU data
      JIT_FLAGS=$all; OPT=-O2; ICU_SET=full; EXTRA_CXX=""
      DESC="all tiers, bmalloc, -O2, WebKit defaults (forced inlining, disassembler), ICU data for all locales" ;;
    *) echo "unknown variant $v" >&2; exit 1 ;;
  esac
}

# The build directory depends only on the compile-time knobs.
build_key() { echo "jsc-$(echo "$JIT_FLAGS $EXTRA_CXX" | shasum | cut -c1-8)$OPT-$MALLOC"; }

build_jsc() {
  local v=$1; variant_config "$v"
  local key; key=$(build_key)
  local dir=$BUILD/$key
  build_icu min # headers only; every ICU build has the same headers
  if [ -f "$dir/lib/libJavaScriptCore.a" ] && [ -f "$dir/.done" ]; then return; fi
  say "WebKit JSCOnly: $v ($key)"
  mkdir -p "$dir"
  local icu=$BUILD/icu-min
  local cflags="$TARGET_FLAGS $OPT -fno-c++-static-destructors -ffile-prefix-map=$SRC/WebKit/=webkit/ -ffile-prefix-map=$dir/=build/ -isystem $icu/include $EXTRA_CXX"
  local malloc_flag=ON; [ "$MALLOC" = bmalloc ] && malloc_flag=OFF
  # CMAKE_SYSTEM_NAME=Linux (not Android): WebKit's Linux paths (ELF offlineasm, /proc memory footprint) are the
  # right ones for Android; the sources see __ANDROID__ through --target.
  cmake -S "$SRC/WebKit" -B "$dir" -G Ninja \
    -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=aarch64 -DANDROID=ON \
    -DCMAKE_SYSROOT="$TC/sysroot" \
    -DCMAKE_C_COMPILER="$CC" -DCMAKE_CXX_COMPILER="$CXX" -DCMAKE_AR="$AR" -DCMAKE_RANLIB="$RANLIB" \
    -DCMAKE_C_COMPILER_TARGET="$TARGET" -DCMAKE_CXX_COMPILER_TARGET="$TARGET" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS_RELEASE="-DNDEBUG" -DCMAKE_CXX_FLAGS_RELEASE="-DNDEBUG" \
    -DCMAKE_C_FLAGS="$cflags" -DCMAKE_CXX_FLAGS="$cflags" \
    -DCMAKE_EXE_LINKER_FLAGS="--target=$TARGET -static-libstdc++" \
    -DCMAKE_SHARED_LINKER_FLAGS="--target=$TARGET -static-libstdc++" \
    -DPORT=JSCOnly -DENABLE_STATIC_JSC=ON -DUSE_THIN_ARCHIVES=OFF -DDEVELOPER_MODE=OFF \
    -DENABLE_API_TESTS=OFF -DENABLE_TOOLS=OFF -DENABLE_REMOTE_INSPECTOR=OFF -DENABLE_SAMPLING_PROFILER=OFF -DENABLE_RESOURCE_USAGE=OFF \
    -DUSE_SYSTEM_MALLOC=$malloc_flag $JIT_FLAGS \
    -DICU_ROOT="$icu" -DICU_INCLUDE_DIR="$icu/include" \
    -DICU_UC_LIBRARY_RELEASE="$icu/lib/libicuuc.a" -DICU_I18N_LIBRARY_RELEASE="$icu/lib/libicui18n.a" \
    -DICU_DATA_LIBRARY_RELEASE="$icu/lib/libicudata.a" \
    -DRuby_EXECUTABLE="$RUBY" \
    -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=BOTH -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=BOTH -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=BOTH \
    >"$LOG/$key.configure.log" 2>&1 || { tail -40 "$LOG/$key.configure.log"; exit 1; }
  echo "$v: $DESC" >"$dir/variant.txt"
  echo "building (log: $LOG/$key.build.log)"
  # With precompiled headers, the jit/dfg/ftl/bytecode/llint sources are an OBJECT subtarget (JavaScriptCoreJIT) that
  # static consumers link directly; fold its objects into one archive with the rest of JavaScriptCore.
  cmake --build "$dir" --target JavaScriptCore JavaScriptCoreJIT -j "$JOBS" >"$LOG/$key.build.log" 2>&1 || { grep -E 'error:|FAILED' "$LOG/$key.build.log" | head -30; exit 1; }
  cp "$dir/lib/libJavaScriptCore.a" "$dir/lib/libJavaScriptCoreAll.a"
  find "$dir/Source/JavaScriptCore/CMakeFiles/JavaScriptCoreJIT.dir" -name '*.o' -print0 | xargs -0 "$AR" qS "$dir/lib/libJavaScriptCoreAll.a"
  "$RANLIB" "$dir/lib/libJavaScriptCoreAll.a"
  touch "$dir/.done"
}

# ---------------------------------------------------------------------------------------------------------------------
# The shared library: the static archives linked whole, then garbage-collected down to what the exported C API
# reaches. libc++ is linked statically and hidden, so the .so needs nothing but libc/libm/libdl/liblog.

link_jsc() {
  local v=$1; variant_config "$v"
  local exports=${2:-$EXPORTS} name=${3:-$v}
  local dir=$BUILD/$(build_key) icu=$BUILD/icu-$ICU_SET
  build_icu "$ICU_SET"
  local dest=$OUT/variants/$name
  mkdir -p "$dest"
  local relocs=android
  [ "$ANDROID_API" -ge 30 ] && relocs=relr
  # libc++abi's demangler (120 KB) only prettifies crash backtraces that nobody sees on Android: stub it.
  "$CC" --target="$TARGET" -Os -ffunction-sections -c "$HERE/src/no_demangle.c" -o "$dir/no_demangle.o"
  local malloc_libs="$dir/no_demangle.o $dir/lib/libbmalloc.a"
  if [ "$MALLOC" = system ]; then
    # JSC then takes its GC blocks from malloc(), and scudo's tagged pointers (top byte != 0) are not valid JSValue
    # cells: turn heap pointer tagging off when the library loads (see README).
    "$CC" --target="$TARGET" -Os -c "$HERE/src/heap_tagging_off.c" -o "$dir/heap_tagging_off.o"
    malloc_libs="$malloc_libs $dir/heap_tagging_off.o"
  fi
  local lto=""
  case "$EXTRA_CXX" in *-flto*) lto="-flto=thin -Wl,--thinlto-jobs=$JOBS $OPT" ;; esac
  "$CXX" --target="$TARGET" -shared -o "$dest/libjsc.so" -Wl,-soname,libjsc.so $lto \
    -Wl,--whole-archive "$dir/lib/libJavaScriptCoreAll.a" -Wl,--no-whole-archive \
    "$dir/lib/libWTF.a" $malloc_libs \
    "$icu/lib/libicui18n.a" "$icu/lib/libicuuc.a" "$icu/lib/libicudata.a" \
    -static-libstdc++ \
    -Wl,--version-script="$HERE/exports/$exports.map" \
    -Wl,--gc-sections -Wl,--icf=all -Wl,-O2 -Wl,--as-needed \
    -Wl,-z,max-page-size=16384 -Wl,-z,relro -Wl,-z,now -Wl,--hash-style=gnu -Wl,--build-id=sha1 \
    -Wl,--pack-dyn-relocs=$relocs \
    -Wl,-Map="$dest/libjsc.map" \
    -llog -ldl -lm
  cp "$dest/libjsc.so" "$dest/libjsc.unstripped.so"
  "$STRIP" --strip-all "$dest/libjsc.so"
  echo "$name: $DESC; exports $exports" >"$dest/variant.txt"
  printf '%s: %s bytes\n' "$name" "$(wc -c <"$dest/libjsc.so" | tr -d ' ')"
}

headers() {
  local dir=$OUT/include/JavaScriptCore
  mkdir -p "$dir"
  for h in JavaScript.h JSBase.h JSContextRef.h JSObjectRef.h JSStringRef.h JSTypedArray.h JSValueRef.h WebKitAvailability.h; do
    cp "$SRC/WebKit/Source/JavaScriptCore/API/$h" "$dir/"
  done
}

sizes() {
  "$HERE/tools/sizes.sh" "$OUT" "${JSC_REFERENCE_SO:-}" $ALL_VARIANTS >"$OUT/sizes.md"
  cat "$OUT/sizes.md"
}

# ---------------------------------------------------------------------------------------------------------------------

ALL_VARIANTS="small-nowasm small-ipint small lean lean-ipint nowasm ftl outline lean-O2 lean-inline lean-unwind lean-sysmalloc lean-icuen lean-icufull lean-threert stock"
RECOMMENDED=small-nowasm

main() {
  local args=("$@")
  [ ${#args[@]} -eq 0 ] && args=("$RECOMMENDED")
  [ "${args[0]}" = all ] && args=($ALL_VARIANTS)
  if [ "${args[0]}" = sizes ]; then sizes; return; fi
  if [ "${args[0]}" = stage ]; then "${args[@]:1}"; return; fi # ./build.sh stage <function> [args]: one step
  fetch_ndk; fetch_webkit; fetch_icu; build_icu_host; headers
  for v in "${args[@]}"; do
    build_jsc "$v"
    link_jsc "$v"
  done
  if printf '%s\n' "${args[@]}" | grep -qx "$RECOMMENDED"; then
    mkdir -p "$OUT/arm64-v8a/static"
    cp "$OUT/variants/$RECOMMENDED/libjsc.so" "$OUT/arm64-v8a/libjsc.so"
    # The same code as archives, for linking into the host's cdylib instead (README.md: it saves ~50 KB).
    variant_config "$RECOMMENDED"
    local dir=$BUILD/$(build_key) icu=$BUILD/icu-$ICU_SET
    cp "$dir/lib/libJavaScriptCoreAll.a" "$dir/lib/libWTF.a" "$dir/lib/libbmalloc.a" \
       "$icu/lib/libicui18n.a" "$icu/lib/libicuuc.a" "$icu/lib/libicudata.a" "$OUT/arm64-v8a/static/"
    say "out/arm64-v8a/libjsc.so: $(wc -c <"$OUT/arm64-v8a/libjsc.so" | tr -d ' ') bytes"
  fi
}

main "$@"
