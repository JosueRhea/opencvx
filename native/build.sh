#!/bin/sh
# Builds native/build/libjsx: the V8, libcurl and OpenSSL shim that blod links.
#   macOS: brew install v8 openssl@3     Linux: apt install libnode-dev libcurl4-openssl-dev libssl-dev zlib1g-dev
# Without static destructors, because the watchdog and event threads run until the process is gone.
set -eu
cd "$(dirname "$0")"
mkdir -p build
case "$(uname -s)" in
Darwin)
  v8=${V8_PREFIX:-$(brew --prefix v8)}
  ssl=${OPENSSL_PREFIX:-$(brew --prefix openssl@3)}
  clang++ -std=c++20 -O2 -Wall -Wno-c23-extensions -fno-rtti -fno-c++-static-destructors -DV8_CPPGC_MICROTASK_QUEUE ${V8_DEFINES:--DV8_COMPRESS_POINTERS -DV8_COMPRESS_POINTERS_IN_SHARED_CAGE -DV8_31BIT_SMIS_ON_64BIT_ARCH} \
    -mmacosx-version-min=15.0 -I"$v8/include" -I"$ssl/include" -DICU_DATA="\"$v8/libexec/icudtl.dat\"" jsx.cpp -dynamiclib \
    -install_name "${JSX_INSTALL_DIR:-$PWD/build}/libjsx.dylib" -o build/libjsx.dylib \
    -L"$v8/lib" -Wl,-w -Wl,-rpath,"$v8/libexec" -Wl,-rpath,"$v8/lib" -lv8 -lv8_libplatform "$ssl/lib/libcrypto.a" -lcurl -lz -liconv
  ;;
Linux)
  inc=${V8_INCLUDE:-/usr/include/node}
  ${CXX:-clang++} -std=c++20 -O2 -Wall -Wno-c23-extensions -fno-rtti -fno-c++-static-destructors -fPIC -I"$inc" jsx.cpp -shared -o build/libjsx.so -lnode -lcrypto -lcurl -lz -lpthread
  ;;
esac
