"use client";

import { useEffect, useRef, useState } from "react";
import { FiArrowLeft, FiArrowRight, FiDownload, FiPause, FiPlay, FiRefreshCw } from "react-icons/fi";
import { Balance, CONTROL_HZ, Controller } from "./balance";

const TRACE_LEN = 6 * CONTROL_HZ; // 6 s of angle history
const PUSH_STEPS = 10; // a shove lasts 0.1 s
const RESTART_DELAY = 1.0; // seconds a fallen robot lies down before it resets
const COLORS = { learned: "#22d3ee", classic: "#facc15" };

type RobotView = { fallenAt: number | null; trace: Float32Array; head: number };

const CLASSIC_LABELS: Record<number, string> = {
  [Controller.Lqr]: "LQR",
  [Controller.Pid]: "Cascaded PID",
  [Controller.None]: "No controller",
};

export default function BalanceRL() {
  const balanceRef = useRef<Balance | null>(null);
  const stageRef = useRef<HTMLCanvasElement>(null);
  const traceRef = useRef<HTMLCanvasElement>(null);
  const curveRef = useRef<HTMLCanvasElement>(null);
  const robotsRef = useRef<RobotView[]>([newView(), newView()]);
  const pushRef = useRef({ steps: 0, force: 0 });
  const trainingRef = useRef(false);

  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [training, setTraining] = useState(false);
  const [classic, setClassic] = useState<Controller>(Controller.Lqr);
  const [pushForce, setPushForce] = useState(6);
  const [stats, setStats] = useState({ iteration: 0, steps: 0, balance: 0, std: 0, curve: [] as number[] });
  const [falls, setFalls] = useState([0, 0]);

  useEffect(() => {
    trainingRef.current = training;
  }, [training]);

  // Load the WebAssembly module once
  useEffect(() => {
    let cancelled = false;
    Balance.load()
      .then((balance) => {
        if (cancelled) return;
        balanceRef.current = balance;
        balance.setController(0, Controller.Learned);
        balance.setController(1, Controller.Lqr);
        balance.resetRobot(0, 0.08);
        balance.resetRobot(1, 0.08);
        setReady(true);
      })
      .catch((error: Error) => setLoadError(error.message));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    balanceRef.current?.setController(1, classic);
    if (balanceRef.current) restartRobot(1);
  }, [classic]);

  function restartRobot(which: 0 | 1) {
    const balance = balanceRef.current;
    if (!balance) return;
    const tilt = (Math.random() < 0.5 ? -1 : 1) * (0.05 + Math.random() * 0.07);
    balance.resetRobot(which, tilt);
    robotsRef.current[which].fallenAt = null;
  }

  // Main loop: real-time robots, training in the leftover frame time, drawing
  useEffect(() => {
    if (!ready) return;
    let frame = 0;
    let last = performance.now();
    let carry = 0;
    let lastStats = 0;

    const loop = (now: number) => {
      const balance = balanceRef.current;
      if (!balance) return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;

      // 1. robots run in real time at the 100 Hz control rate
      carry += dt * CONTROL_HZ;
      const steps = Math.floor(carry);
      carry -= steps;
      for (let s = 0; s < steps; s++) {
        const push = pushRef.current.steps > 0 ? pushRef.current.force : 0;
        if (pushRef.current.steps > 0) pushRef.current.steps--;
        ([0, 1] as const).forEach((which) => {
          const view = robotsRef.current[which];
          if (view.fallenAt === null) {
            if (balance.stepRobot(which, push)) {
              view.fallenAt = now / 1000;
              setFalls((f) => f.map((n, i) => (i === which ? n + 1 : n)));
            }
          } else if (now / 1000 - view.fallenAt > RESTART_DELAY) {
            restartRobot(which);
          }
          view.trace[view.head] = balance.robot(which).angle;
          view.head = (view.head + 1) % TRACE_LEN;
        });
      }

      // 2. PPO gets about 10 ms of every frame while training
      if (trainingRef.current) balance.train(10);

      // 3. draw
      if (stageRef.current) drawStage(stageRef.current, balance, robotsRef.current, classic, pushRef.current);
      if (traceRef.current) drawTrace(traceRef.current, robotsRef.current);

      if (now - lastStats > 250) {
        lastStats = now;
        const curve = balance.learningCurve();
        setStats({
          iteration: balance.iteration,
          steps: balance.totalSteps,
          balance: curve.length ? curve[curve.length - 1] : 0,
          std: balance.policyStd,
          curve,
        });
      }
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [ready, classic]);

  useEffect(() => {
    if (curveRef.current) drawCurve(curveRef.current, stats.curve, balanceRef.current?.episodeSteps ?? 1000);
  }, [stats.curve]);

  function shove(direction: -1 | 1) {
    pushRef.current = { steps: PUSH_STEPS, force: direction * pushForce };
  }

  function startOver() {
    balanceRef.current?.restart();
    restartRobot(0);
    setFalls([0, falls[1]]);
  }

  function loadPretrained() {
    setTraining(false);
    balanceRef.current?.loadPretrained();
    restartRobot(0);
  }

  const balancedPct = Math.round((stats.balance / ((balanceRef.current?.episodeSteps ?? 1000) / CONTROL_HZ)) * 100);

  return (
    <main className="mx-auto grid w-full max-w-6xl gap-8">
      <section className="grid gap-4">
        <p className="text-sm uppercase tracking-[0.24em] text-cyan-200/80">Reinforcement learning · C compiled to WebAssembly</p>
        <h1 className="max-w-4xl text-4xl font-semibold text-white md:text-6xl">Learning to balance</h1>
        <p className="max-w-3xl text-base leading-7 text-slate-300">
          A two-wheeled balancing robot that teaches itself to stand up, trained live in your browser with PPO. Press Train
          and watch the left robot go from falling over instantly to shrugging off shoves, then race it against a classic
          controller on the right.
        </p>
      </section>

      <section className="grid gap-4">
        <div className="overflow-hidden rounded-lg border border-white/10 bg-slate-950/70">
          {loadError ? (
            <p className="p-8 text-center text-sm text-red-300">Could not start the simulator: {loadError}</p>
          ) : (
            <canvas ref={stageRef} className="block h-[260px] w-full md:h-[320px]" />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => shove(-1)}
            disabled={!ready}
            className="flex items-center gap-2 rounded-md border border-white/10 bg-white/5 px-4 py-2 text-sm font-semibold text-slate-200 transition hover:border-white/30 disabled:opacity-40"
          >
            <FiArrowLeft aria-hidden="true" /> Shove left
          </button>
          <button
            type="button"
            onClick={() => shove(1)}
            disabled={!ready}
            className="flex items-center gap-2 rounded-md border border-white/10 bg-white/5 px-4 py-2 text-sm font-semibold text-slate-200 transition hover:border-white/30 disabled:opacity-40"
          >
            Shove right <FiArrowRight aria-hidden="true" />
          </button>
          <label className="flex items-center gap-3 text-sm text-slate-300">
            Strength
            <input
              type="range"
              min="2"
              max="12"
              step="1"
              value={pushForce}
              onChange={(event) => setPushForce(Number(event.target.value))}
              className="w-28 accent-cyan-300"
            />
            <span className="w-10 text-xs text-slate-500">{pushForce} N</span>
          </label>
          <label className="ml-auto flex items-center gap-3 text-sm text-slate-300">
            Right robot
            <select
              value={classic}
              onChange={(event) => setClassic(Number(event.target.value) as Controller)}
              className="rounded-md border border-white/10 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-cyan-300/70"
            >
              <option value={Controller.Lqr}>LQR</option>
              <option value={Controller.Pid}>Cascaded PID</option>
              <option value={Controller.None}>No controller</option>
            </select>
          </label>
        </div>

        <div className="rounded-lg border border-white/10 bg-slate-950/70 p-3">
          <div className="mb-2 flex flex-wrap gap-x-5 gap-y-1 px-1 text-xs text-slate-400">
            <span>Body angle, last 6 seconds</span>
            <span className="flex items-center gap-2">
              <span className="h-0.5 w-5" style={{ background: COLORS.learned }} /> Learned policy · {falls[0]} falls
            </span>
            <span className="flex items-center gap-2">
              <span className="h-0.5 w-5" style={{ background: COLORS.classic }} /> {CLASSIC_LABELS[classic]} · {falls[1]} falls
            </span>
          </div>
          <canvas ref={traceRef} className="block h-[120px] w-full" />
        </div>
      </section>

      <section className="grid gap-6 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <div className="grid content-start gap-3 rounded-lg border border-white/10 bg-slate-950/75 p-5">
          <h2 className="text-lg font-semibold text-white">Training</h2>
          <button
            type="button"
            onClick={() => setTraining((t) => !t)}
            disabled={!ready}
            className="flex items-center justify-center gap-2 rounded-md bg-white px-4 py-3 text-sm font-semibold text-slate-950 transition hover:bg-cyan-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {training ? <FiPause aria-hidden="true" /> : <FiPlay aria-hidden="true" />}
            {training ? "Pause training" : stats.iteration ? "Keep training" : "Train"}
          </button>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={startOver}
              disabled={!ready}
              className="flex items-center justify-center gap-2 rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm text-slate-200 transition hover:border-white/30 disabled:opacity-40"
            >
              <FiRefreshCw aria-hidden="true" /> Start over
            </button>
            <button
              type="button"
              onClick={loadPretrained}
              disabled={!ready}
              className="flex items-center justify-center gap-2 rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm text-slate-200 transition hover:border-white/30 disabled:opacity-40"
            >
              <FiDownload aria-hidden="true" /> Skip ahead
            </button>
          </div>
          <p className="text-xs leading-5 text-slate-500">
            Skip ahead loads a policy trained offline with the same code. Start over throws the network away.
          </p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <Metric label="Iteration" value={stats.iteration.toString()} />
            <Metric label="Steps simulated" value={formatSteps(stats.steps)} />
            <Metric label="Balanced" value={`${Number.isFinite(balancedPct) ? balancedPct : 0}%`} hint={`${stats.balance.toFixed(1)} s of 10 s`} />
            <Metric label="Exploration" value={stats.std.toFixed(2)} hint="policy noise σ" />
          </div>
        </div>

        <div className="grid content-start gap-3 rounded-lg border border-white/10 bg-slate-950/75 p-5">
          <h2 className="text-lg font-semibold text-white">Learning curve</h2>
          <p className="text-xs text-slate-500">Average time each training episode stayed up, per PPO iteration (2,048 steps).</p>
          <canvas ref={curveRef} className="block h-[220px] w-full" />
        </div>
      </section>

      <section className="grid gap-3 rounded-lg border border-white/10 bg-slate-950/75 p-5 text-sm leading-6 text-slate-300">
        <h2 className="text-lg font-semibold text-white">How it works</h2>
        <p>
          <span className="font-semibold text-white">The robot.</span> The body is an inverted pendulum on a wheel base, 1.6 kg
          in total with its centre of mass 12 cm above the axle, simulated at 400 Hz. The controller runs at 100 Hz like the
          firmware on my real robot and outputs a wheel command between -1 and 1, like a PWM duty cycle.
        </p>
        <p>
          <span className="font-semibold text-white">The learner.</span> Proximal Policy Optimization with two small neural
          networks (4 → 32 → 32 → 1): an actor that outputs a Gaussian over wheel commands and a critic that estimates how
          good each state is. Each iteration collects 2,048 steps, computes advantages with GAE, and runs 8 epochs of clipped
          policy updates with Adam. The reward is +1 for every step upright, minus small penalties for leaning, drifting and
          effort. Random shoves during training teach it to recover.
        </p>
        <p>
          <span className="font-semibold text-white">The baselines.</span> LQR gains come from solving the discrete Riccati
          equation on a numerical linearization of the same simulator. The PID baseline is a cascade: an outer loop on position
          picks a lean angle and an inner PID loop on angle drives the wheels, the way most hobby balancing robots are tuned.
        </p>
        <p>
          <span className="font-semibold text-white">In the browser.</span> The simulator, both networks, backpropagation, the
          optimizer and the controllers are under 700 lines of freestanding C (no libc, no libraries) compiled with clang to a
          25 KB WebAssembly module. The page gives the trainer about 10 ms of every frame, so the robots keep running in real
          time while it learns.
        </p>
        <p>
          <a
            href="https://github.com/alynader001/portfolio_website/blob/main/rl-balance/rl.c"
            target="_blank"
            rel="noreferrer"
            className="font-semibold text-cyan-200 hover:text-cyan-100"
          >
            Read the source
          </a>
        </p>
      </section>
    </main>
  );
}

function newView(): RobotView {
  return { fallenAt: null, trace: new Float32Array(TRACE_LEN), head: 0 };
}

function formatSteps(n: number) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return n.toString();
}

function Metric({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-md bg-white/5 p-3">
      <p className="text-xs text-slate-500">{label}</p>
      <p className="mt-1 text-xl font-semibold text-white">{value}</p>
      {hint && <p className="mt-0.5 text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

function setupCanvas(canvas: HTMLCanvasElement) {
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

function drawStage(
  canvas: HTMLCanvasElement,
  balance: Balance,
  views: RobotView[],
  classic: Controller,
  push: { steps: number; force: number },
) {
  const setup = setupCanvas(canvas);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const laneW = width / 2;
  const groundY = height - 46;
  const scale = Math.min(laneW / 4.4, 150); // pixels per metre; the track is 4 m wide
  const labels = ["Learned policy (PPO)", CLASSIC_LABELS[classic]];
  const colors = [COLORS.learned, COLORS.classic];

  ([0, 1] as const).forEach((which) => {
    const cx = laneW * which + laneW / 2;
    const { x, angle, command } = balance.robot(which);
    const fallen = views[which].fallenAt !== null;

    // lane divider, ground and track ends
    if (which === 1) {
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      ctx.beginPath();
      ctx.moveTo(laneW + 0.5, 12);
      ctx.lineTo(laneW + 0.5, height - 12);
      ctx.stroke();
    }
    ctx.strokeStyle = "rgba(255,255,255,0.25)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - 2 * scale, groundY + 0.5);
    ctx.lineTo(cx + 2 * scale, groundY + 0.5);
    ctx.stroke();
    ctx.fillStyle = "rgba(255,255,255,0.25)";
    for (let m = -2; m <= 2; m++) ctx.fillRect(cx + m * scale - 0.5, groundY, 1, m === 0 ? 8 : 4);

    ctx.font = "13px ui-sans-serif, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillStyle = colors[which];
    ctx.fillText(labels[which], cx, 24);

    // the robot: body hinged on the axle, drawn bigger than life so it reads
    const wheelR = 0.055 * scale * 1.6;
    const bodyLen = 0.3 * scale * 1.6;
    const bodyW = 0.09 * scale * 1.6;
    const ax = cx + Math.max(-2, Math.min(2, x)) * scale;
    const ay = groundY - wheelR;

    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(angle);
    ctx.fillStyle = fallen ? "#475569" : "#1e293b";
    ctx.strokeStyle = fallen ? "#64748b" : colors[which];
    ctx.lineWidth = 2;
    roundRect(ctx, -bodyW / 2, -bodyLen, bodyW, bodyLen, 4);
    ctx.fill();
    ctx.stroke();
    // battery and board, for a bit of character
    ctx.fillStyle = fallen ? "#64748b" : colors[which];
    ctx.globalAlpha = 0.35;
    ctx.fillRect(-bodyW / 2 + 4, -bodyLen + 6, bodyW - 8, bodyLen * 0.22);
    ctx.globalAlpha = 1;
    ctx.restore();

    // wheel, with a spoke so you can see it roll
    ctx.fillStyle = "#0f172a";
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(ax, ay, wheelR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    const roll = (x * scale) / wheelR;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(ax + Math.cos(roll) * wheelR, ay + Math.sin(roll) * wheelR);
    ctx.stroke();

    // motor command bar
    if (!fallen) {
      const barW = Math.min(90, laneW * 0.3);
      ctx.fillStyle = "rgba(255,255,255,0.08)";
      ctx.fillRect(cx - barW, height - 22, barW * 2, 6);
      ctx.fillStyle = colors[which];
      const w = command * barW;
      ctx.fillRect(w < 0 ? cx + w : cx, height - 22, Math.abs(w), 6);
      ctx.fillStyle = "#64748b";
      ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
      ctx.fillText("motor command", cx, height - 30);
    } else {
      ctx.fillStyle = "#f87171";
      ctx.fillText("Fell over · restarting", cx, 46);
    }

    // shove arrow
    if (push.steps > 0 && !fallen) {
      const dir = Math.sign(push.force);
      ctx.strokeStyle = "#f472b6";
      ctx.fillStyle = "#f472b6";
      ctx.lineWidth = 3;
      const sx = ax - dir * (wheelR + 34);
      ctx.beginPath();
      ctx.moveTo(sx, ay);
      ctx.lineTo(ax - dir * (wheelR + 6), ay);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(ax - dir * (wheelR + 2), ay);
      ctx.lineTo(ax - dir * (wheelR + 12), ay - 6);
      ctx.lineTo(ax - dir * (wheelR + 12), ay + 6);
      ctx.closePath();
      ctx.fill();
    }
  });
  ctx.textAlign = "start";
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawTrace(canvas: HTMLCanvasElement, views: RobotView[]) {
  const setup = setupCanvas(canvas);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const maxDeg = 35;
  const mid = height / 2;
  const yOf = (rad: number) => mid - Math.max(-1, Math.min(1, (rad * 180) / Math.PI / maxDeg)) * (height / 2 - 6);

  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.lineWidth = 1;
  [-30, -15, 0, 15, 30].forEach((deg) => {
    const y = Math.round(yOf((deg * Math.PI) / 180)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(34, y);
    ctx.lineTo(width, y);
    ctx.stroke();
    ctx.fillStyle = "#64748b";
    ctx.font = "10px ui-sans-serif, system-ui, sans-serif";
    ctx.fillText(`${deg}°`, 0, y + 3);
  });

  [COLORS.learned, COLORS.classic].forEach((color, which) => {
    const view = views[which];
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < TRACE_LEN; i++) {
      const v = view.trace[(view.head + i) % TRACE_LEN];
      const px = 34 + (i / (TRACE_LEN - 1)) * (width - 34);
      if (i === 0) ctx.moveTo(px, yOf(v));
      else ctx.lineTo(px, yOf(v));
    }
    ctx.stroke();
  });
}

function drawCurve(canvas: HTMLCanvasElement, curve: number[], episodeSteps: number) {
  const setup = setupCanvas(canvas);
  if (!setup) return;
  const { ctx, width, height } = setup;
  const maxS = episodeSteps / CONTROL_HZ;
  const left = 34;
  const bottom = height - 20;
  const n = Math.max(curve.length, 40);

  ctx.font = "10px ui-sans-serif, system-ui, sans-serif";
  [0, 2.5, 5, 7.5, 10].forEach((s) => {
    const y = Math.round(bottom - (s / maxS) * (bottom - 8)) + 0.5;
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(width, y);
    ctx.stroke();
    ctx.fillStyle = "#64748b";
    ctx.fillText(`${s}s`, 0, y + 3);
  });
  ctx.fillText("iteration", width - 48, height - 4);

  if (curve.length === 0) {
    ctx.fillStyle = "#64748b";
    ctx.font = "12px ui-sans-serif, system-ui, sans-serif";
    ctx.fillText("Press Train to start learning", left + 10, bottom / 2);
    return;
  }

  ctx.strokeStyle = COLORS.learned;
  ctx.lineWidth = 2;
  ctx.beginPath();
  curve.forEach((s, i) => {
    const px = left + (i / (n - 1)) * (width - left - 4);
    const py = bottom - (Math.min(s, maxS) / maxS) * (bottom - 8);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.stroke();
}
