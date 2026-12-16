# RTOS kernel (WebAssembly)

The C kernel behind the `/rtos-scheduler` page. `build.sh` compiles `kernel.c` with clang to
`public/rtos/kernel.wasm`, which is committed so Vercel doesn't need a C toolchain.

After changing `kernel.c`, run `./rtos-kernel/build.sh` and commit the new `.wasm` too.
The TypeScript wrapper is `src/components/rtos-scheduler/kernel.ts`.
