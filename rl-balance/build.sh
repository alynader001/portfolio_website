#!/usr/bin/env bash
# Compile the simulator, PPO trainer and controllers to WebAssembly for the website.
# Needs clang and wasm-ld (LLVM 15 or newer). Output: public/rl/balance.wasm
# To refresh the pretrained policy first: see the top of train_native.c.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p ../public/rl
clang --target=wasm32 -O2 -nostdlib -ffreestanding -fno-builtin -Wall -Wextra -Werror -DHAVE_PRETRAINED \
  -Wl,--no-entry -Wl,--strip-all -Wl,-z,stack-size=65536 \
  -o ../public/rl/balance.wasm rl.c
echo "built public/rl/balance.wasm ($(wc -c < ../public/rl/balance.wasm) bytes)"
