#!/bin/sh
# Rebuilds the simulator from the RTL.
#   sh build.sh <path to ic-dv-portfolio/SoC>
# Needs: verilator 5, emscripten, g++, node, python3.
set -e
SOC=$(cd "$1" && pwd)
cd "$(dirname "$0")"
VARIANTS="base round_term pool_min cycles_m1 write_busy"
VI=$(verilator --getenv VERILATOR_ROOT)/include
INC="-I$VI -I$VI/vltstd -I$SOC/model -I$SOC/data/mnist"

rm -rf build && mkdir -p build/n build/w runs
python3 variants.py "$SOC" build/rtl
for v in $VARIANTS; do
  verilator --cc -O3 --x-assign fast --x-initial fast --no-timing -Wno-fatal -Wno-lint \
    --top-module nna --prefix V$v --Mdir build/v_$v public.vlt \
    build/rtl/$v/nna.sv build/rtl/$v/nna_regs.sv build/rtl/$v/nna_engine.sv
  INC="$INC -Ibuild/v_$v"
done
SRC="harness.cpp $VI/verilated.cpp $VI/verilated_threads.cpp $(ls build/v_*/*.cpp | grep -v __Dpi)"

# Native build, for the recorded run over 1,000 images.
gcc -O3 -march=native -c "$SOC/model/nna_ref.c" -o build/n/nna_ref.o
for f in $SRC native.cpp; do echo "$f"; done |
  xargs -P2 -I{} sh -c 'g++ -O3 -march=native -std=c++17 '"$INC"' -c "{}" -o build/n/$(basename "{}" .cpp).o'
g++ build/n/*.o -o build/native -lpthread -latomic

# WebAssembly build, for the page.
emcc -O3 -c "$SOC/model/nna_ref.c" -o build/w/nna_ref.o
for f in $SRC; do echo "$f"; done |
  xargs -P2 -I{} sh -c 'em++ -O3 -fno-exceptions -std=c++17 -DVL_IGNORE_UNKNOWN_ARCH '"$INC"' -c "{}" -o build/w/$(basename "{}" .cpp).o'
em++ -O3 build/w/*.o -o build/nna.wasm --no-entry -sSTANDALONE_WASM=1 \
  -sINITIAL_MEMORY=16777216 -sTOTAL_STACK=1048576 -sFILESYSTEM=0

node check_wasm.mjs "$SOC/data/mnist" 20
