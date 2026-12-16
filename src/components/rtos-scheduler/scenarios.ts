import type { TaskSpec } from "./kernel";

export const TASK_COLORS = ["#22d3ee", "#a78bfa", "#f472b6", "#facc15", "#4ade80", "#fb923c"];

export type Scenario = {
  id: string;
  name: string;
  blurb: string;
  inherit: boolean;
  tasks: TaskSpec[];
};

export const SCENARIOS: Scenario[] = [
  {
    id: "inversion",
    name: "Priority inversion",
    blurb:
      "The bug that reset the Mars Pathfinder lander in 1997. Low takes mutex A, High blocks on it, and Medium, which never touches A, preempts Low and keeps High waiting past its deadline. Turn on priority inheritance and Low borrows High's priority until it gives A back.",
    inherit: false,
    tasks: [
      { name: "High", priority: 3, period: 20, offset: 2, script: "run 1, lock A, run 2, unlock A", color: TASK_COLORS[0] },
      { name: "Medium", priority: 2, period: 40, offset: 4, script: "run 14", color: TASK_COLORS[1] },
      { name: "Low", priority: 1, period: 40, offset: 0, script: "lock A, run 6, unlock A", color: TASK_COLORS[2] },
    ],
  },
  {
    id: "rate-monotonic",
    name: "Rate monotonic",
    blurb:
      "Three periodic tasks with priorities set by rate: the shortest period gets the highest priority. Total CPU use is 65%, under the Liu and Layland bound of 78% for three tasks, so every deadline is met.",
    inherit: true,
    tasks: [
      { name: "Sensor", priority: 3, period: 5, offset: 0, script: "run 1", color: TASK_COLORS[0] },
      { name: "Control", priority: 2, period: 10, offset: 0, script: "run 3", color: TASK_COLORS[3] },
      { name: "Telemetry", priority: 1, period: 20, offset: 0, script: "run 3", color: TASK_COLORS[4] },
    ],
  },
  {
    id: "overload",
    name: "Overload",
    blurb:
      "Same tasks, but Control now needs 6 ticks and Telemetry 5. Total CPU use goes over 100%, so the lowest-priority task starves and starts missing deadlines while the higher ones stay on time.",
    inherit: true,
    tasks: [
      { name: "Sensor", priority: 3, period: 5, offset: 0, script: "run 1", color: TASK_COLORS[0] },
      { name: "Control", priority: 2, period: 10, offset: 0, script: "run 6", color: TASK_COLORS[3] },
      { name: "Telemetry", priority: 1, period: 20, offset: 0, script: "run 5", color: TASK_COLORS[4] },
    ],
  },
  {
    id: "shared-bus",
    name: "Shared bus",
    blurb:
      "An IMU driver and a logger share an SPI bus guarded by mutex A, and a motor control loop runs above both. Short critical sections keep the blocking time small, which is the usual fix in real firmware.",
    inherit: true,
    tasks: [
      { name: "Motor", priority: 4, period: 4, offset: 0, script: "run 1", color: TASK_COLORS[5] },
      { name: "IMU", priority: 3, period: 8, offset: 1, script: "lock A, run 1, unlock A, run 1", color: TASK_COLORS[0] },
      { name: "Logger", priority: 1, period: 16, offset: 0, script: "run 2, lock A, run 2, unlock A", color: TASK_COLORS[1] },
    ],
  },
];
