/*
 * Learning to balance: a two-wheeled balancing robot, a PPO trainer, and
 * two classic controllers (LQR and cascaded PID) to compare against.
 *
 * Freestanding C (no libc, no heap) so it compiles straight to WebAssembly.
 * The browser calls k_train_unit() a few hundred times per animation frame;
 * each call does a small slice of work (some environment steps or one
 * minibatch update), so training never freezes the page.
 *
 * Robot model: the body is an inverted pendulum on a wheel base, simulated
 * with the classic cart-pole equations of motion. The policy outputs a
 * normalized wheel force u in [-1, 1], like a PWM duty cycle.
 */

#include <stdint.h>

#define EXPORT(name) __attribute__((export_name(#name)))

/* ---- the two libc functions the compiler expects --------------------- */

#ifdef __wasm__
void *memset(void *dst, int c, unsigned long n) {
    unsigned char *d = dst;
    while (n--) *d++ = (unsigned char)c;
    return dst;
}
void *memcpy(void *dst, const void *src, unsigned long n) {
    unsigned char *d = dst;
    const unsigned char *s = src;
    while (n--) *d++ = *s++;
    return dst;
}
#endif

/* ---- math (no libm in freestanding wasm) ----------------------------- */

#define PI 3.14159265358979323846
#define LN2 0.69314718055994530942

static double m_sqrt(double x) { return __builtin_sqrt(x); }
static double m_fabs(double x) { return __builtin_fabs(x); }

static double m_exp(double x) {
    if (x > 700) x = 700;
    if (x < -700) return 0;
    double kf = x / LN2;
    int k = (int)(kf + (kf >= 0 ? 0.5 : -0.5));
    double r = x - k * LN2;
    double term = 1, sum = 1;
    for (int i = 1; i < 14; i++) {
        term *= r / i;
        sum += term;
    }
    union { double d; uint64_t u; } s;
    s.u = (uint64_t)(k + 1023) << 52;
    return sum * s.d;
}

static double m_log(double x) {
    if (x <= 0) return -1e300;
    union { double d; uint64_t u; } v = {x};
    int e = (int)((v.u >> 52) & 0x7ff) - 1023;
    v.u = (v.u & 0x000fffffffffffffULL) | 0x3ff0000000000000ULL; /* mantissa in [1, 2) */
    double m = v.d;
    if (m > 1.41421356237309504880) {
        m *= 0.5;
        e++;
    }
    double f = (m - 1) / (m + 1), f2 = f * f, term = f, sum = 0;
    for (int i = 1; i < 30; i += 2) {
        sum += term / i;
        term *= f2;
    }
    return 2 * sum + e * LN2;
}

static double m_sin(double x) {
    while (x > PI) x -= 2 * PI;
    while (x < -PI) x += 2 * PI;
    double term = x, sum = x, x2 = x * x;
    for (int i = 1; i < 10; i++) {
        term *= -x2 / ((2 * i) * (2 * i + 1));
        sum += term;
    }
    return sum;
}

static double m_cos(double x) { return m_sin(x + PI / 2); }

static double m_tanh(double x) {
    if (x > 20) return 1;
    if (x < -20) return -1;
    double e = m_exp(2 * x);
    return (e - 1) / (e + 1);
}

static double clampd(double x, double lo, double hi) { return x < lo ? lo : x > hi ? hi : x; }

/* ---- random numbers -------------------------------------------------- */

static uint64_t rng_state = 0x9E3779B97F4A7C15ULL;

static uint64_t rng_next(void) {
    uint64_t x = rng_state;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    return rng_state = x;
}

static double rng_uniform(void) { return (rng_next() >> 11) * (1.0 / 9007199254740992.0); }

static double rng_normal(void) {
    double u1 = rng_uniform(), u2 = rng_uniform();
    if (u1 < 1e-12) u1 = 1e-12;
    return m_sqrt(-2 * m_log(u1)) * m_cos(2 * PI * u2);
}

EXPORT(k_seed) void k_seed(int seed) {
    rng_state = 0x9E3779B97F4A7C15ULL ^ ((uint64_t)(uint32_t)seed * 0xBF58476D1CE4E5B9ULL);
    if (rng_state == 0) rng_state = 1;
    for (int i = 0; i < 8; i++) rng_next();
}

/* ---- the robot ------------------------------------------------------- */

#define DT 0.01        /* 100 Hz control loop */
#define SUBSTEPS 4
#define GRAVITY 9.81
#define M_BASE 0.4     /* wheels, motors, battery low on the chassis (kg) */
#define M_BODY 1.2     /* body (kg) */
#define HALF_LEN 0.12  /* pivot to body centre of mass (m) */
#define F_MAX 8.0      /* force at full duty (N) */
#define FRICTION 0.1   /* rolling friction on the base */
#define FAIL_ANGLE 0.6 /* about 34 degrees: it has fallen */
#define FAIL_X 2.0     /* ran off the track (m) */
#define EP_STEPS 1000  /* 10 s per episode */

struct robot {
    double x, xd, th, thd; /* th = 0 is upright, positive leans right */
    double push;           /* external force on the base (N) */
    int steps;
};

static void robot_reset(struct robot *r, double spread) {
    r->x = (rng_uniform() * 2 - 1) * 0.2 * spread;
    r->xd = (rng_uniform() * 2 - 1) * 0.1 * spread;
    r->th = (rng_uniform() * 2 - 1) * 0.15 * spread;
    r->thd = (rng_uniform() * 2 - 1) * 0.1 * spread;
    r->push = 0;
    r->steps = 0;
}

static void robot_step(struct robot *r, double u) {
    double force = clampd(u, -1, 1) * F_MAX + r->push;
    double h = DT / SUBSTEPS, total = M_BASE + M_BODY;
    for (int s = 0; s < SUBSTEPS; s++) {
        double sn = m_sin(r->th), cs = m_cos(r->th);
        double temp = (force - FRICTION * r->xd + M_BODY * HALF_LEN * r->thd * r->thd * sn) / total;
        double thacc = (GRAVITY * sn - cs * temp) / (HALF_LEN * (4.0 / 3.0 - M_BODY * cs * cs / total));
        double xacc = temp - M_BODY * HALF_LEN * thacc * cs / total;
        /* semi-implicit Euler */
        r->xd += h * xacc;
        r->x += h * r->xd;
        r->thd += h * thacc;
        r->th += h * r->thd;
    }
    r->steps++;
}

static int robot_fallen(const struct robot *r) { return m_fabs(r->th) > FAIL_ANGLE || m_fabs(r->x) > FAIL_X; }

static void observe(const struct robot *r, double *o) {
    o[0] = r->x / 1.0;
    o[1] = r->xd / 1.5;
    o[2] = r->th / 0.3;
    o[3] = r->thd / 2.0;
}

static double reward(const struct robot *r, double u) {
    return 1.0 - 0.5 * r->th * r->th - 0.05 * r->x * r->x - 0.01 * u * u;
}

/* ---- a small neural network: 4 -> 32 -> 32 -> 1, tanh ---------------- */

#define NI 4
#define NH 32
#define NP (NI * NH + NH + NH * NH + NH + NH + 1) /* weights + biases */

struct mlp {
    double p[NP];  /* parameters */
    double g[NP];  /* gradient accumulator */
    double m[NP];  /* Adam first moment */
    double v[NP];  /* Adam second moment */
    int t;         /* Adam step */
};

/* parameter layout */
#define W1(n) ((n)->p)
#define B1(n) ((n)->p + NI * NH)
#define W2(n) ((n)->p + NI * NH + NH)
#define B2(n) ((n)->p + NI * NH + NH + NH * NH)
#define W3(n) ((n)->p + NI * NH + NH + NH * NH + NH)
#define B3(n) ((n)->p + NI * NH + NH + NH * NH + NH + NH)

struct acts {
    double in[NI], h1[NH], h2[NH], out;
};

static void mlp_init(struct mlp *n, double out_scale) {
    for (int i = 0; i < NP; i++) n->p[i] = n->g[i] = n->m[i] = n->v[i] = 0;
    n->t = 0;
    for (int i = 0; i < NI * NH; i++) W1(n)[i] = rng_normal() * m_sqrt(1.0 / NI);
    for (int i = 0; i < NH * NH; i++) W2(n)[i] = rng_normal() * m_sqrt(1.0 / NH);
    for (int i = 0; i < NH; i++) W3(n)[i] = rng_normal() * m_sqrt(1.0 / NH) * out_scale;
}

static double mlp_forward(const struct mlp *n, const double *x, struct acts *a) {
    for (int i = 0; i < NI; i++) a->in[i] = x[i];
    for (int j = 0; j < NH; j++) {
        double s = B1(n)[j];
        for (int i = 0; i < NI; i++) s += W1(n)[j * NI + i] * x[i];
        a->h1[j] = m_tanh(s);
    }
    for (int j = 0; j < NH; j++) {
        double s = B2(n)[j];
        for (int i = 0; i < NH; i++) s += W2(n)[j * NH + i] * a->h1[i];
        a->h2[j] = m_tanh(s);
    }
    double s = B3(n)[0];
    for (int i = 0; i < NH; i++) s += W3(n)[i] * a->h2[i];
    a->out = s;
    return s;
}

/* Accumulate d(loss)/d(params) given d(loss)/d(out). */
static void mlp_backward(struct mlp *n, const struct acts *a, double dout) {
    double *g = n->g;
    double *gW1 = g, *gB1 = g + NI * NH, *gW2 = gB1 + NH, *gB2 = gW2 + NH * NH, *gW3 = gB2 + NH, *gB3 = gW3 + NH;
    double d2[NH], d1[NH];
    gB3[0] += dout;
    for (int i = 0; i < NH; i++) {
        gW3[i] += dout * a->h2[i];
        d2[i] = dout * W3(n)[i] * (1 - a->h2[i] * a->h2[i]);
    }
    for (int i = 0; i < NH; i++) d1[i] = 0;
    for (int j = 0; j < NH; j++) {
        gB2[j] += d2[j];
        for (int i = 0; i < NH; i++) {
            gW2[j * NH + i] += d2[j] * a->h1[i];
            d1[i] += d2[j] * W2(n)[j * NH + i];
        }
    }
    for (int j = 0; j < NH; j++) {
        double d = d1[j] * (1 - a->h1[j] * a->h1[j]);
        gB1[j] += d;
        for (int i = 0; i < NI; i++) gW1[j * NI + i] += d * a->in[i];
    }
}

static void adam_step(struct mlp *n, double lr, double scale) {
    const double b1 = 0.9, b2 = 0.999, eps = 1e-8;
    /* clip the gradient norm at 0.5, as most PPO implementations do */
    double norm = 0;
    for (int i = 0; i < NP; i++) {
        n->g[i] *= scale;
        norm += n->g[i] * n->g[i];
    }
    norm = m_sqrt(norm);
    double clip = norm > 0.5 ? 0.5 / norm : 1.0;
    n->t++;
    double c1 = 1 - m_exp(n->t * m_log(b1)), c2 = 1 - m_exp(n->t * m_log(b2));
    for (int i = 0; i < NP; i++) {
        double gi = n->g[i] * clip;
        n->m[i] = b1 * n->m[i] + (1 - b1) * gi;
        n->v[i] = b2 * n->v[i] + (1 - b2) * gi * gi;
        n->p[i] -= lr * (n->m[i] / c1) / (m_sqrt(n->v[i] / c2) + eps);
        n->g[i] = 0;
    }
}

/* ---- PPO ------------------------------------------------------------- */

#define BUF 2048
#define EPOCHS 8
#define MINIBATCH 128
#define GAMMA 0.99
#define LAMBDA 0.95
#define CLIP_EPS 0.2
#define LR 1e-3
#define MAX_HIST 1000

static struct mlp actor, critic;
static double log_std, log_std_g, log_std_m, log_std_v;

static double b_obs[BUF][NI], b_act[BUF], b_logp[BUF], b_rew[BUF], b_val[BUF], b_adv[BUF], b_ret[BUF];
static uint8_t b_term[BUF];  /* episode ended by falling: no bootstrap */
static uint8_t b_trunc[BUF]; /* episode ended by the time limit: bootstrap */
static double b_next_val[BUF];
static int b_len;
static int perm[BUF];

enum { PH_COLLECT = 0, PH_UPDATE = 1 };
static int phase;
static int epoch, mb_pos;
static struct robot train_bot;
static double ep_ret;
static int train_push_left;
static int iteration;
static long total_steps;

/* per-iteration stats for the learning curve */
static double it_ret_sum, it_len_sum;
static int it_eps;
static float hist_len[MAX_HIST], hist_ret[MAX_HIST];
static int hist_n;

static double policy_logp(double a, double mu, double ls) {
    double sd = m_exp(ls), z = (a - mu) / sd;
    return -0.5 * z * z - ls - 0.9189385332046727;
}

EXPORT(k_init) void k_init(int seed) {
    k_seed(seed);
    mlp_init(&actor, 0.01);
    mlp_init(&critic, 1.0);
    log_std = -0.5;
    log_std_g = log_std_m = log_std_v = 0;
    phase = PH_COLLECT;
    b_len = 0;
    iteration = 0;
    total_steps = 0;
    hist_n = 0;
    it_ret_sum = it_len_sum = 0;
    it_eps = 0;
    robot_reset(&train_bot, 1);
    ep_ret = 0;
}

static void finish_episode(void) {
    it_ret_sum += ep_ret;
    it_len_sum += train_bot.steps;
    it_eps++;
    robot_reset(&train_bot, 1);
    ep_ret = 0;
}

static void collect_steps(int n) {
    struct acts a;
    double o[NI];
    for (int k = 0; k < n && b_len < BUF; k++) {
        observe(&train_bot, o);
        double mu = mlp_forward(&actor, o, &a);
        double v = mlp_forward(&critic, o, &a);
        double act = mu + m_exp(log_std) * rng_normal();
        int i = b_len++;
        for (int j = 0; j < NI; j++) b_obs[i][j] = o[j];
        b_act[i] = act;
        b_logp[i] = policy_logp(act, mu, log_std);
        b_val[i] = v;

        /* random shoves during training, so the policy learns to recover */
        if (train_push_left > 0) {
            train_push_left--;
        } else if (rng_uniform() < 0.004) {
            train_bot.push = (rng_uniform() * 2 - 1) * 8.0;
            train_push_left = 10;
        } else {
            train_bot.push = 0;
        }
        robot_step(&train_bot, act);
        double r = reward(&train_bot, clampd(act, -1, 1));
        int fell = robot_fallen(&train_bot);
        int timeout = !fell && train_bot.steps >= EP_STEPS;
        if (fell) r = -1.0;
        b_rew[i] = r;
        ep_ret += r;
        total_steps++;
        b_term[i] = (uint8_t)fell;
        b_trunc[i] = (uint8_t)timeout;
        b_next_val[i] = 0;
        if (timeout || (b_len == BUF && !fell)) {
            observe(&train_bot, o);
            b_next_val[i] = mlp_forward(&critic, o, &a);
            if (b_len == BUF && !timeout) b_trunc[i] = 1; /* cut by the buffer end */
        }
        if (fell || timeout) finish_episode();
    }
}

static void compute_advantages(void) {
    double gae = 0;
    for (int i = BUF - 1; i >= 0; i--) {
        double next_v;
        if (b_term[i]) {
            next_v = 0;
            gae = 0;
        } else if (b_trunc[i]) {
            next_v = b_next_val[i];
            gae = 0;
        } else {
            next_v = b_val[i + 1];
        }
        double delta = b_rew[i] + GAMMA * next_v - b_val[i];
        gae = delta + GAMMA * LAMBDA * (b_term[i] ? 0 : gae);
        b_adv[i] = gae;
        b_ret[i] = gae + b_val[i];
    }
    double mean = 0, var = 0;
    for (int i = 0; i < BUF; i++) mean += b_adv[i];
    mean /= BUF;
    for (int i = 0; i < BUF; i++) var += (b_adv[i] - mean) * (b_adv[i] - mean);
    double sd = m_sqrt(var / BUF) + 1e-8;
    for (int i = 0; i < BUF; i++) b_adv[i] = (b_adv[i] - mean) / sd;
}

static void shuffle(void) {
    for (int i = 0; i < BUF; i++) perm[i] = i;
    for (int i = BUF - 1; i > 0; i--) {
        int j = (int)(rng_uniform() * (i + 1));
        int t = perm[i];
        perm[i] = perm[j];
        perm[j] = t;
    }
}

static void update_minibatch(void) {
    struct acts a;
    for (int k = 0; k < MINIBATCH; k++) {
        int i = perm[mb_pos + k];
        /* actor: clipped surrogate objective */
        double mu = mlp_forward(&actor, b_obs[i], &a);
        double lp = policy_logp(b_act[i], mu, log_std);
        double ratio = m_exp(lp - b_logp[i]);
        double adv = b_adv[i];
        int clipped = (adv > 0 && ratio > 1 + CLIP_EPS) || (adv < 0 && ratio < 1 - CLIP_EPS);
        if (!clipped) {
            double dlp = -ratio * adv; /* d(loss)/d(logp) */
            double sd2 = m_exp(2 * log_std), diff = b_act[i] - mu;
            mlp_backward(&actor, &a, dlp * diff / sd2);
            log_std_g += dlp * (diff * diff / sd2 - 1);
        }
        /* critic: squared error to the GAE return */
        double v = mlp_forward(&critic, b_obs[i], &a);
        mlp_backward(&critic, &a, v - b_ret[i]);
    }
    double scale = 1.0 / MINIBATCH;
    adam_step(&actor, LR * 0.5, scale);
    adam_step(&critic, LR, scale);
    /* Adam for the single log-std parameter */
    {
        double g = log_std_g * scale;
        log_std_m = 0.9 * log_std_m + 0.1 * g;
        log_std_v = 0.999 * log_std_v + 0.001 * g * g;
        int t = actor.t;
        double c1 = 1 - m_exp(t * m_log(0.9)), c2 = 1 - m_exp(t * m_log(0.999));
        log_std -= LR * 0.5 * (log_std_m / c1) / (m_sqrt(log_std_v / c2) + 1e-8);
        log_std = clampd(log_std, -3.0, 0.5);
        log_std_g = 0;
    }
}

/* One slice of training work. Returns 1 when an iteration just finished. */
EXPORT(k_train_unit) int k_train_unit(void) {
    if (phase == PH_COLLECT) {
        collect_steps(64);
        if (b_len == BUF) {
            compute_advantages();
            phase = PH_UPDATE;
            epoch = 0;
            mb_pos = 0;
            shuffle();
        }
        return 0;
    }
    update_minibatch();
    mb_pos += MINIBATCH;
    if (mb_pos >= BUF) {
        mb_pos = 0;
        epoch++;
        shuffle();
    }
    if (epoch < EPOCHS) return 0;

    /* iteration done */
    if (hist_n < MAX_HIST) {
        hist_len[hist_n] = it_eps ? (float)(it_len_sum / it_eps) : (float)train_bot.steps;
        hist_ret[hist_n] = it_eps ? (float)(it_ret_sum / it_eps) : (float)ep_ret;
        hist_n++;
    }
    it_ret_sum = it_len_sum = 0;
    it_eps = 0;
    iteration++;
    phase = PH_COLLECT;
    b_len = 0;
    return 1;
}

EXPORT(k_iteration) int k_iteration(void) { return iteration; }
EXPORT(k_total_steps) int k_total_steps(void) { return (int)total_steps; }
EXPORT(k_policy_std) double k_policy_std(void) { return m_exp(log_std); }
EXPORT(k_hist_count) int k_hist_count(void) { return hist_n; }
EXPORT(k_hist_len) double k_hist_len(int i) { return hist_len[i]; }
EXPORT(k_hist_ret) double k_hist_ret(int i) { return hist_ret[i]; }
EXPORT(k_ep_steps) int k_ep_steps(void) { return EP_STEPS; }

/* ---- pretrained policy ----------------------------------------------- */

#ifdef HAVE_PRETRAINED
#include "pretrained.h" /* static const double pretrained_actor[NP]; generated by train_native */
EXPORT(k_load_pretrained) int k_load_pretrained(void) {
    for (int i = 0; i < NP; i++) actor.p[i] = pretrained_actor[i];
    log_std = pretrained_log_std;
    return 1;
}
#else
EXPORT(k_load_pretrained) int k_load_pretrained(void) { return 0; }
#endif

/* ---- classic controllers --------------------------------------------- */

static double lqr_k[4];

/* Discrete-time LQR from a numerical linearization of robot_step(). */
static void lqr_design(void) {
    double A[4][4], B[4], eps = 1e-5;
    struct robot r0 = {0}, r;
    for (int j = 0; j < 4; j++) {
        r = r0;
        double *s = &r.x;
        s[j] += eps;
        robot_step(&r, 0);
        /* the upright state is an equilibrium, so f(0) = 0 and this is (f(eps) - f(0)) / eps */
        for (int i = 0; i < 4; i++) A[i][j] = (&r.x)[i] / eps;
    }
    r = r0;
    robot_step(&r, eps);
    for (int i = 0; i < 4; i++) B[i] = (&r.x)[i] / eps;

    double Q[4] = {2.0, 0.2, 20.0, 0.5}, R = 1.0;
    double P[4][4] = {{0}};
    for (int i = 0; i < 4; i++) P[i][i] = Q[i];
    for (int it = 0; it < 5000; it++) {
        double PB[4], PA[4][4], BPB = 0, BPA[4];
        for (int i = 0; i < 4; i++) {
            PB[i] = 0;
            for (int k = 0; k < 4; k++) PB[i] += P[i][k] * B[k];
        }
        for (int i = 0; i < 4; i++) BPB += B[i] * PB[i];
        for (int i = 0; i < 4; i++)
            for (int j = 0; j < 4; j++) {
                PA[i][j] = 0;
                for (int k = 0; k < 4; k++) PA[i][j] += P[i][k] * A[k][j];
            }
        for (int j = 0; j < 4; j++) {
            BPA[j] = 0;
            for (int i = 0; i < 4; i++) BPA[j] += B[i] * PA[i][j];
        }
        double inv = 1.0 / (R + BPB);
        for (int j = 0; j < 4; j++) lqr_k[j] = inv * BPA[j];
        double Pn[4][4];
        for (int i = 0; i < 4; i++)
            for (int j = 0; j < 4; j++) {
                double s = (i == j ? Q[i] : 0);
                for (int k = 0; k < 4; k++) s += A[k][i] * PA[k][j];
                s -= BPA[i] * BPA[j] * inv;
                Pn[i][j] = s;
            }
        for (int i = 0; i < 4; i++)
            for (int j = 0; j < 4; j++) P[i][j] = 0.5 * (Pn[i][j] + Pn[j][i]);
    }
}

EXPORT(k_lqr_gain) double k_lqr_gain(int i) { return lqr_k[i]; }

/* Cascaded PID: an outer PD loop on position picks the lean angle, an inner
 * PID loop on angle drives the wheels. The way most hobby balancing robots,
 * including mine, are tuned. */
struct pid_state {
    double integ;
};

static double pid_control(const struct robot *r, struct pid_state *p) {
    double th_ref = -clampd(0.08 * r->x + 0.12 * r->xd, -0.15, 0.15);
    double err = r->th - th_ref;
    p->integ = clampd(p->integ + err * DT, -0.5, 0.5);
    return 6.0 * err + 0.6 * r->thd + 2.0 * p->integ;
}

/* ---- demo robots shown on the page ----------------------------------- */

enum { CTRL_NONE = 0, CTRL_RL = 1, CTRL_LQR = 2, CTRL_PID = 3 };

static struct robot demo[2];
static struct pid_state demo_pid[2];
static int demo_ctrl[2] = {CTRL_RL, CTRL_LQR};
static double demo_u[2];

EXPORT(k_demo_reset) void k_demo_reset(int which, double th0) {
    struct robot *r = &demo[which];
    r->x = 0;
    r->xd = 0;
    r->th = th0;
    r->thd = 0;
    r->push = 0;
    r->steps = 0;
    demo_pid[which].integ = 0;
    demo_u[which] = 0;
}

EXPORT(k_demo_set_controller) void k_demo_set_controller(int which, int ctrl) { demo_ctrl[which] = ctrl; }

static double controller_output(int which) {
    struct robot *r = &demo[which];
    switch (demo_ctrl[which]) {
    case CTRL_RL: {
        double o[NI];
        struct acts a;
        observe(r, o);
        return mlp_forward(&actor, o, &a); /* the mean action, no exploration noise */
    }
    case CTRL_LQR:
        return -(lqr_k[0] * r->x + lqr_k[1] * r->xd + lqr_k[2] * r->th + lqr_k[3] * r->thd);
    case CTRL_PID:
        return pid_control(r, &demo_pid[which]);
    default:
        return 0;
    }
}

/* Step one demo robot by one control period with an external push (N).
 * Returns 1 if it has fallen. */
EXPORT(k_demo_step) int k_demo_step(int which, double push) {
    struct robot *r = &demo[which];
    if (robot_fallen(r)) return 1;
    double u = clampd(controller_output(which), -1, 1);
    demo_u[which] = u;
    r->push = push;
    robot_step(r, u);
    return robot_fallen(r);
}

EXPORT(k_demo_x) double k_demo_x(int which) { return demo[which].x; }
EXPORT(k_demo_th) double k_demo_th(int which) { return demo[which].th; }
EXPORT(k_demo_u) double k_demo_u(int which) { return demo_u[which]; }

/* Evaluate a controller over n episodes from random starts with a push
 * halfway through. Returns the mean time balanced in steps. Used by the
 * native test and the page's "score" readout. */
EXPORT(k_evaluate) double k_evaluate(int ctrl, int episodes, double push) {
    struct robot saved = demo[1];
    int saved_ctrl = demo_ctrl[1];
    struct pid_state saved_pid = demo_pid[1];
    demo_ctrl[1] = ctrl;
    double total = 0;
    for (int e = 0; e < episodes; e++) {
        robot_reset(&demo[1], 1);
        demo_pid[1].integ = 0;
        int k = 0;
        for (; k < EP_STEPS; k++) {
            double p = (k >= 300 && k < 310) ? (e % 2 ? push : -push) : 0;
            if (k_demo_step(1, p)) break;
        }
        total += k;
    }
    demo[1] = saved;
    demo_ctrl[1] = saved_ctrl;
    demo_pid[1] = saved_pid;
    return total / episodes;
}

/* Raw actor parameters, for dumping a pretrained policy. */
EXPORT(k_actor_param) double k_actor_param(int i) { return actor.p[i]; }
EXPORT(k_actor_param_count) int k_actor_param_count(void) { return NP; }
EXPORT(k_log_std) double k_log_std(void) { return log_std; }

EXPORT(k_setup) void k_setup(int seed) {
    lqr_design();
    k_init(seed);
}
