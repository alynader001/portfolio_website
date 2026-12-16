#!/usr/bin/env bash
# Compile the kernel to a freestanding WebAssembly module for the website.
# Needs clang and wasm-ld (LLVM 15 or newer). Output: public/rtos/kernel.wasm
set -euo pipefail
cd "$(dirname "$0")"
clang --target=wasm32 -O2 -nostdlib -ffreestanding -Wall -Wextra -Werror \
  -Wl,--no-entry -Wl,--strip-all -Wl,-z,stack-size=16384 \
  -o ../public/rtos/kernel.wasm kernel.c
echo "built public/rtos/kernel.wasm ($(wc -c < ../public/rtos/kernel.wasm) bytes)"
