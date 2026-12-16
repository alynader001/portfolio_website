/**
 * Thin TypeScript wrapper around the C kernel compiled to WebAssembly
 * (rtos-kernel/kernel.c, built into public/rtos/kernel.wasm).
 */

export type OpType = "run" | "lock" | "unlock";
export type Op = { type: OpType; arg: number };

export type TaskSpec = {
  name: string;
  priority: number;
  period: number;
  offset: number;
  script: string;
  color: string;
};

export const MUTEX_NAMES = ["A", "B", "C", "D"] as const;

export enum TaskState {
  Dormant = 0,
  Ready = 1,
  Running = 2,
  Blocked = 3,
}

export enum EventType {
  Release = 0,
  Complete = 1,
  Switch = 2,
  Block = 3,
  Lock = 4,
  Unlock = 5,
  Inherit = 6,
  Miss = 7,
}

export type KernelEvent = { tick: number; type: EventType; task: number; a: number; b: number };

type Exports = {
  memory: WebAssembly.Memory;
  k_reset(): void;
  k_set_inherit(on: number): void;
  k_add_task(prio: number, period: number, offset: number): number;
  k_add_op(id: number, type: number, arg: number): number;
  k_tick(): number;
  k_now(): number;
  k_switches(): number;
  k_busy_ticks(): number;
  k_task_state(id: number): number;
  k_task_eff_prio(id: number): number;
  k_task_misses(id: number): number;
  k_task_completions(id: number): number;
  k_task_max_response(id: number): number;
  k_task_blocked_on(id: number): number;
  k_mutex_owner(m: number): number;
  k_event_count(): number;
  k_event_buffer(): number;
  k_clear_events(): void;
};

const OP_CODES: Record<OpType, number> = { run: 0, lock: 1, unlock: 2 };

/**
 * Parse a task script like "run 2, lock A, run 3, unlock A".
 * Throws with a readable message on bad input.
 */
export function parseScript(script: string): Op[] {
  const parts = script
    .split(/[,;\n]/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) throw new Error("Script is empty");
  if (parts.length > 16) throw new Error("At most 16 steps");

  const ops = parts.map((part): Op => {
    const [word, value] = part.split(/\s+/);
    if (word === "run") {
      const ticks = Number(value);
      if (!Number.isInteger(ticks) || ticks < 1 || ticks > 99) throw new Error(`"${part}": run needs 1 to 99 ticks`);
      return { type: "run", arg: ticks };
    }
    if (word === "lock" || word === "unlock") {
      const index = MUTEX_NAMES.indexOf((value ?? "").toUpperCase() as (typeof MUTEX_NAMES)[number]);
      if (index < 0) throw new Error(`"${part}": use mutex A, B, C or D`);
      return { type: word, arg: index };
    }
    throw new Error(`"${part}": use run, lock or unlock`);
  });

  if (!ops.some((op) => op.type === "run")) throw new Error("Script needs at least one run step");
  return ops;
}

export class Kernel {
  private constructor(private readonly x: Exports) {}

  static async load(url = "/rtos/kernel.wasm"): Promise<Kernel> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load ${url}`);
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
    return new Kernel(instance.exports as unknown as Exports);
  }

  /** For tests in Node: build from raw bytes. */
  static async fromBytes(bytes: BufferSource): Promise<Kernel> {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return new Kernel(instance.exports as unknown as Exports);
  }

  configure(tasks: TaskSpec[], inherit: boolean) {
    this.x.k_reset();
    this.x.k_set_inherit(inherit ? 1 : 0);
    tasks.forEach((task) => {
      const id = this.x.k_add_task(task.priority, task.period, task.offset);
      if (id < 0) throw new Error("Too many tasks");
      parseScript(task.script).forEach((op) => this.x.k_add_op(id, OP_CODES[op.type], op.arg));
    });
  }

  /** Run one tick. Returns the task that held the CPU, or -1 for idle. */
  tick(): number {
    return this.x.k_tick();
  }

  drainEvents(): KernelEvent[] {
    const count = this.x.k_event_count();
    const view = new Int32Array(this.x.memory.buffer, this.x.k_event_buffer(), count * 5);
    const out: KernelEvent[] = [];
    for (let i = 0; i < count; i++) {
      out.push({ tick: view[i * 5], type: view[i * 5 + 1], task: view[i * 5 + 2], a: view[i * 5 + 3], b: view[i * 5 + 4] });
    }
    this.x.k_clear_events();
    return out;
  }

  get now() {
    return this.x.k_now();
  }
  get switches() {
    return this.x.k_switches();
  }
  get busyTicks() {
    return this.x.k_busy_ticks();
  }

  task(id: number) {
    return {
      state: this.x.k_task_state(id) as TaskState,
      effectivePriority: this.x.k_task_eff_prio(id),
      misses: this.x.k_task_misses(id),
      completions: this.x.k_task_completions(id),
      maxResponse: this.x.k_task_max_response(id),
      blockedOn: this.x.k_task_blocked_on(id),
    };
  }

  mutexOwner(m: number) {
    return this.x.k_mutex_owner(m);
  }
}
