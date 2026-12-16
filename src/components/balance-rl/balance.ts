/**
 * TypeScript wrapper around the simulator, PPO trainer and controllers written
 * in C (rl-balance/rl.c) and compiled to public/rl/balance.wasm.
 */

export enum Controller {
  None = 0,
  Learned = 1,
  Lqr = 2,
  Pid = 3,
}

type Exports = {
  memory: WebAssembly.Memory;
  k_setup(seed: number): void;
  k_init(seed: number): void;
  k_train_unit(): number;
  k_iteration(): number;
  k_total_steps(): number;
  k_policy_std(): number;
  k_hist_count(): number;
  k_hist_len(i: number): number;
  k_ep_steps(): number;
  k_load_pretrained(): number;
  k_lqr_gain(i: number): number;
  k_demo_reset(which: number, th0: number): void;
  k_demo_set_controller(which: number, ctrl: number): void;
  k_demo_step(which: number, push: number): number;
  k_demo_x(which: number): number;
  k_demo_th(which: number): number;
  k_demo_u(which: number): number;
};

/** Control loop rate of the simulated robot */
export const CONTROL_HZ = 100;

export class Balance {
  private constructor(private readonly x: Exports) {}

  static async load(url = "/rl/balance.wasm"): Promise<Balance> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load ${url}`);
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
    const balance = new Balance(instance.exports as unknown as Exports);
    balance.x.k_setup(Math.floor(Math.random() * 1e9));
    return balance;
  }

  /** Throw away the network and start learning from scratch */
  restart() {
    this.x.k_init(Math.floor(Math.random() * 1e9));
  }

  loadPretrained() {
    return this.x.k_load_pretrained() === 1;
  }

  /** Do training work for up to `budgetMs`. Returns the number of finished iterations. */
  train(budgetMs: number) {
    const end = performance.now() + budgetMs;
    let finished = 0;
    while (performance.now() < end) {
      // 8 units between clock checks: each is 64 sim steps or one minibatch update
      for (let i = 0; i < 8; i++) finished += this.x.k_train_unit();
    }
    return finished;
  }

  get iteration() {
    return this.x.k_iteration();
  }
  get totalSteps() {
    return this.x.k_total_steps();
  }
  get policyStd() {
    return this.x.k_policy_std();
  }
  get episodeSteps() {
    return this.x.k_ep_steps();
  }

  /** Average seconds balanced per training episode, one entry per iteration */
  learningCurve(): number[] {
    const n = this.x.k_hist_count();
    const out = new Array<number>(n);
    for (let i = 0; i < n; i++) out[i] = this.x.k_hist_len(i) / CONTROL_HZ;
    return out;
  }

  lqrGains() {
    return [0, 1, 2, 3].map((i) => this.x.k_lqr_gain(i));
  }

  resetRobot(which: 0 | 1, tilt: number) {
    this.x.k_demo_reset(which, tilt);
  }

  setController(which: 0 | 1, controller: Controller) {
    this.x.k_demo_set_controller(which, controller);
  }

  /** One 10 ms control period with an external push in newtons. Returns true if it has fallen. */
  stepRobot(which: 0 | 1, push: number) {
    return this.x.k_demo_step(which, push) === 1;
  }

  robot(which: 0 | 1) {
    return { x: this.x.k_demo_x(which), angle: this.x.k_demo_th(which), command: this.x.k_demo_u(which) };
  }
}
