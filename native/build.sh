#!/bin/sh
# Builds native/build/libjsx: the V8, libcurl and OpenSSL shim that opencvx links.
#   macOS: brew install v8 openssl@3     Linux: deploy/toolchain.sh, and see deploy/Dockerfile for the packages
#   Linux from a Mac: scripts/ship.sh does it. JSX_V8 is where V8 will be there, if it is not beside this library.
# Without static destructors, because the watchdog and event threads run until the process is gone.
set -eu
cd "$(dirname "$0")"
mkdir -p build
case "${JSX_FOR:-$(uname -s)}" in
Darwin)
  v8=${V8_PREFIX:-$(brew --prefix v8)}
  ssl=${OPENSSL_PREFIX:-$(brew --prefix openssl@3)}
  clang++ -std=c++20 -O2 -Wall -Wno-c23-extensions -fno-rtti -fno-c++-static-destructors -DV8_CPPGC_MICROTASK_QUEUE ${V8_DEFINES:--DV8_COMPRESS_POINTERS -DV8_COMPRESS_POINTERS_IN_SHARED_CAGE -DV8_31BIT_SMIS_ON_64BIT_ARCH} \
    -mmacosx-version-min=15.0 -I"$v8/include" -I"$ssl/include" -DICU_DATA="\"$v8/libexec/icudtl.dat\"" jsx.cpp -dynamiclib \
    -install_name "${JSX_INSTALL_DIR:-$PWD/build}/libjsx.dylib" -o build/libjsx.dylib \
    -L"$v8/lib" -Wl,-w -Wl,-rpath,"$v8/libexec" -Wl,-rpath,"$v8/lib" -lv8 -lv8_libplatform "$ssl/lib/libcrypto.a" -lcurl -lz -liconv -lresolv
  ;;
Linux)
  # A name with slashes in it is where the loader looks, as with the install name on macOS. In a release it begins with
  # $ORIGIN, the directory of the program, and V8 is beside this library.
  v8=${V8_PREFIX:-/opt/v8}
  ${CXX:-clang++} -std=c++20 -O2 -Wall -Wno-c23-extensions -fno-rtti -fno-c++-static-destructors -fPIC -DV8_CPPGC_MICROTASK_QUEUE ${V8_DEFINES:--DV8_COMPRESS_POINTERS -DV8_COMPRESS_POINTERS_IN_SHARED_CAGE -DV8_31BIT_SMIS_ON_64BIT_ARCH} \
    -I"$v8/include" -DICU_DATA="\"${JSX_V8:-$v8}/icudtl.dat\"" jsx.cpp -shared -o build/libjsx.so \
    -Wl,-soname,"${JSX_INSTALL_DIR:-$PWD/build}/libjsx.so" \
    -L"$v8/lib" -Wl,-rpath,'$ORIGIN' -Wl,-rpath,"${JSX_V8:-$v8}/lib" -Wl,-rpath-link,"$v8/lib" -Wl,-z,defs -lv8 -lv8_libplatform -lcrypto -lcurl -lz -lpthread -ldl -lresolv
  ;;
esac
