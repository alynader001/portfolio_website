"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FiPause, FiPlay, FiPlus, FiRotateCcw, FiSkipForward, FiTrash2 } from "react-icons/fi";
import { EventType, Kernel, KernelEvent, MUTEX_NAMES, parseScript, TaskSpec, TaskState } from "./kernel";
import { SCENARIOS, TASK_COLORS } from "./scenarios";

/** What one task was doing during one tick, for the timeline */
type Cell = {
  state: TaskState;
  holding: number; // bitmask of mutexes held
  boosted: boolean; // running above its base priority
  released: boolean;
  missed: boolean;
};

type TickRecord = { tick: number; ran: number; cells: Cell[] };

const HISTORY = 600;
const MAX_TASKS = 6;

export default function RtosScheduler() {
  const kernelRef = useRef<Kernel | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const [scenarioId, setScenarioId] = useState(SCENARIOS[0].id);
  const [tasks, setTasks] = useState<TaskSpec[]>(SCENARIOS[0].tasks);
  const [inherit, setInherit] = useState(SCENARIOS[0].inherit);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(8);

  const [history, setHistory] = useState<TickRecord[]>([]);
  const [log, setLog] = useState<KernelEvent[]>([]);
  const [, setVersion] = useState(0); // bump to re-read kernel stats

  const errors = useMemo(
    () =>
      tasks.map((task) => {
        try {
          parseScript(task.script);
          if (!(task.period >= 1)) return "Period must be at least 1";
          return null;
        } catch (error) {
          return (error as Error).message;
        }
      }),
    [tasks],
  );
  const valid = errors.every((error) => error === null) && tasks.length > 0;

  // Load the WebAssembly kernel once
  useEffect(() => {
    let cancelled = false;
    Kernel.load()
      .then((kernel) => {
        if (cancelled) return;
        kernelRef.current = kernel;
        setReady(true);
      })
      .catch((error: Error) => setLoadError(error.message));
    return () => {
      cancelled = true;
    };
  }, []);

  // Any change to the task set restarts the simulation from tick 0
  const reset = useCallback(() => {
    const kernel = kernelRef.current;
    setHistory([]);
    setLog([]);
    if (!kernel || !valid) return;
    kernel.configure(tasks, inherit);
    setVersion((v) => v + 1);
  }, [tasks, inherit, valid]);

  useEffect(() => {
    if (ready) reset();
  }, [ready, reset]);

  useEffect(() => {
    if (!valid) setPlaying(false);
  }, [valid]);

  const step = useCallback(
    (count: number) => {
      const kernel = kernelRef.current;
      if (!kernel || !valid) return;
      const records: TickRecord[] = [];
      const events: KernelEvent[] = [];
      for (let i = 0; i < count; i++) {
        const tick = kernel.now;
        const ran = kernel.tick();
        const tickEvents = kernel.drainEvents();
        events.push(...tickEvents);
        const cells = tasks.map((task, id): Cell => {
          const info = kernel.task(id);
          let holding = 0;
          MUTEX_NAMES.forEach((_, m) => {
            if (kernel.mutexOwner(m) === id) holding |= 1 << m;
          });
          // a task that unlocked at the end of its tick still held the mutex while running
          tickEvents.forEach((e) => {
            if (e.task === id && e.type === EventType.Unlock && ran === id) holding |= 1 << e.a;
          });
          return {
            state: ran === id ? TaskState.Running : info.state === TaskState.Running ? TaskState.Ready : info.state,
            holding,
            boosted: info.effectivePriority > task.priority,
            released: tickEvents.some((e) => e.task === id && e.type === EventType.Release && e.tick === tick),
            missed: tickEvents.some((e) => e.task === id && e.type === EventType.Miss),
          };
        });
        records.push({ tick, ran, cells });
      }
      setHistory((h) => [...h, ...records].slice(-HISTORY));
      setLog((l) => [...l, ...events.filter((e) => e.type !== EventType.Switch || e.task >= 0)].slice(-60));
      setVersion((v) => v + 1);
    },
    [tasks, valid],
  );

  // Play loop: a fixed number of ticks per second, like a SysTick at slow motion
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();
    let carry = 0;
    const loop = (time: number) => {
      carry += ((time - last) / 1000) * speed;
      last = time;
      const whole = Math.floor(carry);
      if (whole > 0) {
        carry -= whole;
        step(Math.min(whole, 30));
      }
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, step]);

  // Draw the timeline whenever history or size changes
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => drawTimeline(canvas, tasks, history);
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [history, tasks]);

  function loadScenario(id: string) {
    const scenario = SCENARIOS.find((s) => s.id === id);
    if (!scenario) return;
    setPlaying(false);
    setScenarioId(id);
    setTasks(scenario.tasks);
    setInherit(scenario.inherit);
  }

  function updateTask(index: number, patch: Partial<TaskSpec>) {
    setPlaying(false);
    setScenarioId("custom");
    setTasks((current) => current.map((task, i) => (i === index ? { ...task, ...patch } : task)));
  }

  function addTask() {
    if (tasks.length >= MAX_TASKS) return;
    setPlaying(false);
    setScenarioId("custom");
    const used = new Set(tasks.map((t) => t.color));
    setTasks((current) => [
      ...current,
      {
        name: `Task ${current.length + 1}`,
        priority: 1,
        period: 20,
        offset: 0,
        script: "run 2",
        color: TASK_COLORS.find((c) => !used.has(c)) ?? TASK_COLORS[current.length % TASK_COLORS.length],
      },
    ]);
  }

  function removeTask(index: number) {
    setPlaying(false);
    setScenarioId("custom");
    setTasks((current) => current.filter((_, i) => i !== index));
  }

  const kernel = kernelRef.current;
  const now = kernel && valid ? kernel.now : 0;
  const busy = kernel && valid ? kernel.busyTicks : 0;
  const stats = kernel && valid ? tasks.map((_, i) => kernel.task(i)) : [];
  const totalMisses = stats.reduce((sum, s) => sum + s.misses, 0);
  const utilization = tasks.reduce((sum, task) => {
    try {
      return sum + parseScript(task.script).reduce((t, op) => t + (op.type === "run" ? op.arg : 0), 0) / task.period;
    } catch {
      return sum;
    }
  }, 0);
  const scenario = SCENARIOS.find((s) => s.id === scenarioId);

  return (
    <main className="mx-auto grid w-full max-w-6xl gap-8">
      <section className="grid gap-4">
        <p className="text-sm uppercase tracking-[0.24em] text-cyan-200/80">Embedded · C compiled to WebAssembly</p>
        <h1 className="max-w-4xl text-4xl font-semibold text-white md:text-6xl">RTOS scheduler visualizer</h1>
        <p className="max-w-3xl text-base leading-7 text-slate-300">
          A small fixed-priority preemptive kernel written in C, running in your browser. Set up periodic tasks and
          shared mutexes, then watch preemption, blocking, priority inversion and deadline misses tick by tick.
        </p>
      </section>

      <section className="flex flex-wrap gap-2">
        {SCENARIOS.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => loadScenario(s.id)}
            className={`rounded-md border px-4 py-2 text-sm font-semibold transition ${
              s.id === scenarioId
                ? "border-cyan-300/70 bg-cyan-300/15 text-cyan-100"
                : "border-white/10 bg-white/5 text-slate-300 hover:border-white/30"
            }`}
          >
            {s.name}
          </button>
        ))}
        {scenarioId === "custom" && (
          <span className="rounded-md border border-dashed border-white/20 px-4 py-2 text-sm text-slate-400">Custom</span>
        )}
      </section>

      {scenario && <p className="-mt-4 max-w-3xl text-sm leading-6 text-slate-400">{scenario.blurb}</p>}

      <section className="grid gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => setPlaying((p) => !p)}
            disabled={!ready || !valid}
            className="flex items-center gap-2 rounded-md bg-white px-4 py-2 text-sm font-semibold text-slate-950 transition hover:bg-cyan-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {playing ? <FiPause aria-hidden="true" /> : <FiPlay aria-hidden="true" />}
            {playing ? "Pause" : "Run"}
          </button>
          <button
            type="button"
            onClick={() => step(1)}
            disabled={!ready || !valid || playing}
            className="flex items-center gap-2 rounded-md border border-white/10 bg-white/5 px-4 py-2 text-sm font-semibold text-slate-200 transition hover:border-white/30 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <FiSkipForward aria-hidden="true" /> Step
          </button>
          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              reset();
            }}
            disabled={!ready}
            className="flex items-center gap-2 rounded-md border border-white/10 bg-white/5 px-4 py-2 text-sm font-semibold text-slate-200 transition hover:border-white/30 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <FiRotateCcw aria-hidden="true" /> Reset
          </button>

          <label className="flex items-center gap-3 rounded-md border border-white/10 bg-white/5 px-4 py-2 text-sm text-slate-300">
            <input
              type="checkbox"
              checked={inherit}
              onChange={(event) => {
                setPlaying(false);
                setInherit(event.target.checked);
              }}
              className="h-4 w-4 accent-cyan-300"
            />
            Priority inheritance
          </label>

          <label className="flex items-center gap-3 text-sm text-slate-300">
            Speed
            <input
              type="range"
              min="1"
              max="30"
              value={speed}
              onChange={(event) => setSpeed(Number(event.target.value))}
              className="w-28 accent-cyan-300"
            />
            <span className="w-16 text-xs text-slate-500">{speed} ticks/s</span>
          </label>
        </div>

        <div className="overflow-hidden rounded-lg border border-white/10 bg-slate-950/70 p-3">
          {loadError ? (
            <p className="p-8 text-center text-sm text-red-300">Could not start the kernel: {loadError}</p>
          ) : (
            <canvas ref={canvasRef} className="block w-full" style={{ height: 40 + tasks.length * 40 }} />
          )}
          <Legend />
        </div>
      </section>

      <section className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric label="Tick" value={now.toString()} />
        <Metric label="CPU busy" value={now ? `${Math.round((busy / now) * 100)}%` : "0%"} hint={`${Math.round(utilization * 100)}% planned`} />
        <Metric label="Context switches" value={(kernel && valid ? kernel.switches : 0).toString()} />
        <Metric label="Deadline misses" value={totalMisses.toString()} alert={totalMisses > 0} />
      </section>

      <section className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="grid content-start gap-3">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold text-white">Tasks</h2>
            <button
              type="button"
              onClick={addTask}
              disabled={tasks.length >= MAX_TASKS}
              className="flex items-center gap-2 rounded-md border border-white/10 bg-white/5 px-3 py-1.5 text-sm text-slate-200 transition hover:border-white/30 disabled:opacity-40"
            >
              <FiPlus aria-hidden="true" /> Add task
            </button>
          </div>

          {tasks.map((task, i) => (
            <div key={i} className="rounded-lg border border-white/10 bg-slate-950/75 p-4">
              <div className="flex flex-wrap items-end gap-3">
                <span className="mb-2 h-3 w-3 shrink-0 rounded-full" style={{ background: task.color }} />
                <Field label="Name" className="w-28">
                  <input value={task.name} maxLength={12} onChange={(e) => updateTask(i, { name: e.target.value })} className={inputClass} />
                </Field>
                <Field label="Priority" className="w-20">
                  <input type="number" min={1} max={9} value={task.priority} onChange={(e) => updateTask(i, { priority: clamp(e.target.value, 1, 9) })} className={inputClass} />
                </Field>
                <Field label="Period" className="w-20">
                  <input type="number" min={1} max={99} value={task.period} onChange={(e) => updateTask(i, { period: clamp(e.target.value, 1, 99) })} className={inputClass} />
                </Field>
                <Field label="Offset" className="w-20">
                  <input type="number" min={0} max={99} value={task.offset} onChange={(e) => updateTask(i, { offset: clamp(e.target.value, 0, 99) })} className={inputClass} />
                </Field>
                <div className="ml-auto flex items-center gap-4 pb-2 text-xs text-slate-400">
                  <StateBadge state={stats[i]?.state} blockedOn={stats[i]?.blockedOn} />
                  <span>
                    worst <span className="text-slate-200">{stats[i]?.maxResponse ?? 0}</span>
                  </span>
                  <span className={stats[i]?.misses ? "text-red-300" : ""}>
                    missed <span className="font-semibold">{stats[i]?.misses ?? 0}</span>
                  </span>
                  <button type="button" onClick={() => removeTask(i)} aria-label={`Remove ${task.name}`} className="text-slate-500 hover:text-red-300">
                    <FiTrash2 />
                  </button>
                </div>
              </div>
              <Field label="Script" className="mt-3">
                <input
                  value={task.script}
                  onChange={(e) => updateTask(i, { script: e.target.value })}
                  spellCheck={false}
                  className={`${inputClass} font-mono ${errors[i] ? "border-red-400/70" : ""}`}
                />
              </Field>
              {errors[i] && <p className="mt-2 text-xs text-red-300">{errors[i]}</p>}
            </div>
          ))}
          <p className="text-xs leading-5 text-slate-500">
            Scripts are steps like <code className="text-slate-300">run 3</code>, <code className="text-slate-300">lock A</code> and{" "}
            <code className="text-slate-300">unlock A</code>, separated by commas. Each job runs the script once per period, and the
            deadline is the start of the next period. Higher number means higher priority.
          </p>
        </div>

        <aside className="grid content-start gap-3">
          <h2 className="text-lg font-semibold text-white">Kernel log</h2>
          <ol className="grid max-h-[28rem] gap-1 overflow-y-auto rounded-lg border border-white/10 bg-slate-950/75 p-3 font-mono text-xs">
            {log.length === 0 && <li className="text-slate-500">Press Run or Step to start.</li>}
            {[...log].reverse().map((event, i) => (
              <li key={`${event.tick}-${i}`} className={event.type === EventType.Miss ? "text-red-300" : "text-slate-300"}>
                <span className="text-slate-500">{String(event.tick).padStart(4, " ")}</span> {describe(event, tasks)}
              </li>
            ))}
          </ol>
        </aside>
      </section>

      <section className="grid gap-3 rounded-lg border border-white/10 bg-slate-950/75 p-5 text-sm leading-6 text-slate-300">
        <h2 className="text-lg font-semibold text-white">How it works</h2>
        <p>
          The kernel is about 400 lines of freestanding C with no libc and no heap: a task table, a priority scheduler, mutexes
          with optional priority inheritance, and deadline tracking. It is compiled with clang straight to a 5 KB WebAssembly
          module. The page calls its tick function the way a SysTick interrupt would, then reads the kernel&apos;s event buffer out
          of WebAssembly memory to draw the timeline.
        </p>
        <p>
          Since there is no real CPU to save registers from, each task carries a short script that stands in for its code. The
          scheduling decisions, the mutex hand-off and the inheritance logic are the real thing.
        </p>
        <p>
          <a
            href="https://github.com/alynader001/portfolio_website/blob/main/rtos-kernel/kernel.c"
            target="_blank"
            rel="noreferrer"
            className="font-semibold text-cyan-200 hover:text-cyan-100"
          >
            Read the kernel source
          </a>
        </p>
      </section>
    </main>
  );
}

const inputClass =
  "w-full rounded-md border border-white/10 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-cyan-300/70";

function clamp(value: string, min: number, max: number) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function Field({ label, className = "", children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <label className={`grid gap-1 text-xs text-slate-400 ${className}`}>
      {label}
      {children}
    </label>
  );
}

function Metric({ label, value, hint, alert }: { label: string; value: string; hint?: string; alert?: boolean }) {
  return (
    <div className="rounded-lg border border-white/10 bg-slate-950/75 p-4">
      <p className="text-xs text-slate-500">{label}</p>
      <p className={`mt-1 text-2xl font-semibold ${alert ? "text-red-300" : "text-white"}`}>{value}</p>
      {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

function StateBadge({ state, blockedOn }: { state?: TaskState; blockedOn?: number }) {
  if (state === undefined) return null;
  const styles: Record<TaskState, [string, string]> = {
    [TaskState.Dormant]: ["Waiting", "bg-white/5 text-slate-400"],
    [TaskState.Ready]: ["Ready", "bg-yellow-300/10 text-yellow-200"],
    [TaskState.Running]: ["Running", "bg-cyan-300/15 text-cyan-100"],
    [TaskState.Blocked]: [`Blocked on ${MUTEX_NAMES[blockedOn ?? 0] ?? "?"}`, "bg-red-400/15 text-red-200"],
  };
  const [text, cls] = styles[state];
  return <span className={`rounded px-2 py-0.5 ${cls}`}>{text}</span>;
}

function Legend() {
  return (
    <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 px-1 text-xs text-slate-400">
      <span className="flex items-center gap-2">
        <span className="h-3 w-5 rounded-sm bg-cyan-400" /> Running
      </span>
      <span className="flex items-center gap-2">
        <span
          className="h-3 w-5 rounded-sm"
          style={{ background: "repeating-linear-gradient(135deg,#22d3ee 0 3px,#0e7490 3px 6px)" }}
        />{" "}
        Running, holding a mutex
      </span>
      <span className="flex items-center gap-2">
        <span className="h-0.5 w-5 bg-yellow-300/80" /> Ready, waiting for the CPU
      </span>
      <span className="flex items-center gap-2">
        <span className="h-0.5 w-5 border-t-2 border-dashed border-red-400" /> Blocked on a mutex
      </span>
      <span className="flex items-center gap-2">
        <span className="h-3 w-5 rounded-sm border-y-[3px] border-orange-400 bg-cyan-400" /> Running at an inherited priority
      </span>
      <span className="flex items-center gap-2">
        <span className="text-slate-200">↑</span> Release
      </span>
      <span className="flex items-center gap-2">
        <span className="font-bold text-red-400">✕</span> Deadline missed
      </span>
    </div>
  );
}

function describe(event: KernelEvent, tasks: TaskSpec[]) {
  const name = (id: number) => (id >= 0 ? tasks[id]?.name ?? `T${id}` : "idle");
  const t = name(event.task);
  switch (event.type) {
    case EventType.Release:
      return `${t} released (job ${event.a})`;
    case EventType.Complete:
      return `${t} done in ${event.a} ticks`;
    case EventType.Switch:
      return `switch ${name(event.a)} → ${t}`;
    case EventType.Block:
      return `${t} blocked on ${MUTEX_NAMES[event.a]}`;
    case EventType.Lock:
      return `${t} took ${MUTEX_NAMES[event.a]}`;
    case EventType.Unlock:
      return `${t} gave ${MUTEX_NAMES[event.a]}`;
    case EventType.Inherit:
      return event.b > event.a ? `${t} priority ${event.a} → ${event.b} (inherited)` : `${t} priority back to ${event.b}`;
    case EventType.Miss:
      return `${t} MISSED deadline (job ${event.a})`;
    default:
      return "";
  }
}

function drawTimeline(canvas: HTMLCanvasElement, tasks: TaskSpec[], history: TickRecord[]) {
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width === 0) return;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const labelW = width < 500 ? 64 : 90;
  const rowH = 40;
  const axisH = 28;
  const cellW = width < 500 ? 9 : 14;
  const visible = Math.max(10, Math.floor((width - labelW) / cellW));
  const view = history.slice(-visible);
  const firstTick = view.length ? view[0].tick : 0;

  ctx.font = "12px ui-sans-serif, system-ui, sans-serif";
  ctx.textBaseline = "middle";

  // row labels and guide lines
  tasks.forEach((task, i) => {
    const y = i * rowH;
    ctx.fillStyle = task.color;
    ctx.fillRect(0, y + rowH / 2 - 4, 8, 8);
    ctx.fillStyle = "#cbd5e1";
    ctx.fillText(task.name.slice(0, width < 500 ? 6 : 10), 14, y + rowH / 2);
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.beginPath();
    ctx.moveTo(labelW, y + rowH - 0.5);
    ctx.lineTo(width, y + rowH - 0.5);
    ctx.stroke();
  });

  // tick axis
  const axisY = tasks.length * rowH;
  ctx.fillStyle = "#64748b";
  for (let k = 0; k < visible; k++) {
    const tick = firstTick + k;
    if (tick % 5 !== 0) continue;
    const x = labelW + k * cellW;
    ctx.strokeStyle = tick % 10 === 0 ? "rgba(255,255,255,0.10)" : "rgba(255,255,255,0.04)";
    ctx.beginPath();
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, axisY);
    ctx.stroke();
    if (tick % 10 === 0) ctx.fillText(String(tick), x - 4, axisY + axisH / 2);
  }

  view.forEach((record, k) => {
    const x = labelW + k * cellW;
    record.cells.forEach((cell, i) => {
      const task = tasks[i];
      if (!task) return;
      const y = i * rowH;
      const mid = y + rowH / 2;

      if (cell.state === TaskState.Running) {
        const top = y + 8;
        const h = rowH - 16;
        ctx.fillStyle = task.color;
        ctx.fillRect(x, top, cellW, h);
        if (cell.holding) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x, top, cellW, h);
          ctx.clip();
          ctx.strokeStyle = "rgba(2,6,23,0.55)";
          ctx.lineWidth = 2;
          for (let s = -h; s < cellW + h; s += 6) {
            ctx.beginPath();
            ctx.moveTo(x + s, top + h);
            ctx.lineTo(x + s + h, top);
            ctx.stroke();
          }
          ctx.restore();
        }
        if (cell.boosted) {
          ctx.fillStyle = "#fb923c";
          ctx.fillRect(x, top - 3, cellW, 3);
          ctx.fillRect(x, top + h, cellW, 3);
        }
      } else if (cell.state === TaskState.Ready) {
        ctx.fillStyle = "rgba(253,224,71,0.8)";
        ctx.fillRect(x, mid - 1, cellW, 2);
      } else if (cell.state === TaskState.Blocked) {
        ctx.fillStyle = "#f87171";
        ctx.fillRect(x, mid - 1, cellW / 2, 2);
      }

      if (cell.released) {
        ctx.fillStyle = "#e2e8f0";
        ctx.beginPath();
        ctx.moveTo(x, y + 2);
        ctx.lineTo(x + 4, y + 8);
        ctx.lineTo(x - 4, y + 8);
        ctx.closePath();
        ctx.fill();
      }
      if (cell.missed) {
        ctx.strokeStyle = "#ef4444";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x - 4, y + 2);
        ctx.lineTo(x + 4, y + 10);
        ctx.moveTo(x + 4, y + 2);
        ctx.lineTo(x - 4, y + 10);
        ctx.stroke();
      }
    });
  });

  if (history.length === 0) {
    ctx.fillStyle = "#64748b";
    ctx.fillText("Press Run to start the scheduler", labelW + 8, axisY / 2);
  }
}
