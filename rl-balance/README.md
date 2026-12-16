# Learning to balance (WebAssembly)

The C code behind the `/learning-to-balance` page: robot simulator, PPO trainer, LQR and PID.

- `rl.c`: everything, freestanding C. `build.sh` compiles it to `public/rl/balance.wasm`, which is committed so Vercel doesn't need a C toolchain.
- `train_native.c`: builds the same code natively to check that PPO learns, compare controllers, and write `pretrained.h` (the Skip ahead policy).
- The TypeScript wrapper is `src/components/balance-rl/balance.ts`.

After changing `rl.c`, run `./rl-balance/build.sh` and commit the new `.wasm` too.
