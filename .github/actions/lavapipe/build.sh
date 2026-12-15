#!/bin/bash
# Mesa's software Vulkan driver alone (no window system, no OpenGL), from the release archive, into <prefix>.
#   build.sh <prefix>
set -euo pipefail
prefix=$1
MESA=26.2.8
# (docs.mesa3d.org/relnotes/26.2.8.html)
SHA256=58878dbad3a4bf7ec29639f5db8e2905631a52169729282a2f2614adf3cecbcf
# The LLVM the driver compiles shaders with: linked in, so the built driver needs no LLVM package where it runs.
LLVM=22

sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends \
  meson ninja-build pkg-config python3-mako python3-yaml python3-packaging glslang-tools bison flex \
  llvm-$LLVM-dev libpolly-$LLVM-dev libelf-dev zlib1g-dev libzstd-dev libexpat1-dev libdrm-dev

src=$(mktemp -d)
curl -fsSL --retry 3 -o "$src/mesa.tar.xz" "https://archive.mesa3d.org/mesa-$MESA.tar.xz"
echo "$SHA256  $src/mesa.tar.xz" | sha256sum -c -
tar -xf "$src/mesa.tar.xz" -C "$src"
printf "[binaries]\nllvm-config = '/usr/bin/llvm-config-%s'\n" "$LLVM" > "$src/native.ini"
meson setup "$src/build" "$src/mesa-$MESA" --native-file "$src/native.ini" \
  -Dprefix="$prefix" -Dbuildtype=release -Dstrip=true \
  -Dvulkan-drivers=swrast -Dgallium-drivers=llvmpipe -Dllvm=enabled -Dshared-llvm=disabled \
  -Dplatforms= -Dglx=disabled -Degl=disabled -Dgbm=disabled -Dopengl=false -Dgles1=disabled -Dgles2=disabled \
  -Dvideo-codecs= -Dvalgrind=disabled -Dlibunwind=disabled -Dxmlconfig=disabled -Dzstd=enabled
ninja -C "$src/build" install
echo "Mesa $MESA, LLVM $(llvm-config-$LLVM --version)" > "$prefix/VERSION"
rm -rf "$src"
du -sh "$prefix"
