/*
 * A tiny fixed-priority preemptive RTOS kernel, simulated tick by tick.
 *
 * It is compiled to WebAssembly (see build.sh) and driven from the browser:
 * JavaScript plays the part of the SysTick interrupt and calls k_tick() once
 * per simulated millisecond. Nothing here touches real hardware, so instead of
 * saving registers on a context switch each task carries a small script of
 * operations (run for N ticks, lock a mutex, unlock a mutex) that stands in
 * for the code it would execute.
 *
 * Scheduling rules, close to FreeRTOS:
 *   - Higher number = higher priority. The highest-priority READY task runs.
 *   - A newly released higher-priority task preempts the running one.
 *   - Equal priorities: the running task keeps the CPU (no time slicing).
 *   - Mutex waiters are woken highest priority first and handed the mutex.
 *   - With priority inheritance on, a mutex owner runs at the priority of the
 *     highest task waiting on any mutex it holds.
 *
 * Freestanding C: no libc, no heap. All state lives in static arrays.
 */

#include <stdint.h>

#define EXPORT(name) __attribute__((export_name(#name)))

#define MAX_TASKS 8
#define MAX_OPS 16
#define MAX_MUTEXES 4
#define MAX_EVENTS 4096
#define NO_TASK (-1)

enum op_type { OP_RUN = 0, OP_LOCK = 1, OP_UNLOCK = 2 };

enum task_state {
    ST_DORMANT = 0, /* waiting for its next periodic release */
    ST_READY = 1,
    ST_RUNNING = 2,
    ST_BLOCKED = 3, /* waiting on a mutex */
};

enum event_type {
    EV_RELEASE = 0,  /* a = job number */
    EV_COMPLETE = 1, /* a = response time in ticks */
    EV_SWITCH = 2,   /* task = new task (or -1 for idle), a = previous task */
    EV_BLOCK = 3,    /* a = mutex */
    EV_LOCK = 4,     /* a = mutex */
    EV_UNLOCK = 5,   /* a = mutex */
    EV_INHERIT = 6,  /* a = old effective priority, b = new effective priority */
    EV_MISS = 7,     /* a = job number */
};

struct op {
    uint8_t type;
    uint8_t arg; /* ticks for RUN, mutex index for LOCK/UNLOCK */
};

struct task {
    int used;
    int base_prio;
    int eff_prio;
    int period;
    int offset;
    int state;
    struct op ops[MAX_OPS];
    int n_ops;

    /* current job */
    int pc;
    int run_left; /* ticks left in the current RUN op */
    int job;      /* job number, counting from 0 */
    int release_tick;
    int deadline_tick;
    int missed; /* current job already counted as a miss */
    int pending; /* releases that arrived while a job was still running */

    /* stats */
    int misses;
    int completions;
    int max_response;
    int blocked_on;
};

struct mutex {
    int owner;
};

struct event {
    int32_t tick;
    int32_t type;
    int32_t task;
    int32_t a;
    int32_t b;
};

static struct task tasks[MAX_TASKS];
static struct mutex mutexes[MAX_MUTEXES];
static struct event events[MAX_EVENTS];
static int n_events;
static int n_tasks;
static int now;
static int running = NO_TASK;
static int inherit_on;
static int switches;
static int busy_ticks;

static void log_event(int type, int task, int a, int b) {
    if (n_events >= MAX_EVENTS) return; /* JS drains the buffer every frame */
    events[n_events].tick = now;
    events[n_events].type = type;
    events[n_events].task = task;
    events[n_events].a = a;
    events[n_events].b = b;
    n_events++;
}

/* ---- setup, called from JS ------------------------------------------- */

EXPORT(k_reset) void k_reset(void) {
    for (int i = 0; i < MAX_TASKS; i++) tasks[i].used = 0;
    for (int m = 0; m < MAX_MUTEXES; m++) mutexes[m].owner = NO_TASK;
    n_tasks = 0;
    n_events = 0;
    now = 0;
    running = NO_TASK;
    switches = 0;
    busy_ticks = 0;
}

EXPORT(k_set_inherit) void k_set_inherit(int on) { inherit_on = on; }

/* Returns the new task id, or -1 when the table is full. */
EXPORT(k_add_task) int k_add_task(int prio, int period, int offset) {
    if (n_tasks >= MAX_TASKS || period <= 0) return NO_TASK;
    int id = n_tasks++;
    struct task *t = &tasks[id];
    t->used = 1;
    t->base_prio = prio;
    t->eff_prio = prio;
    t->period = period;
    t->offset = offset < 0 ? 0 : offset;
    t->state = ST_DORMANT;
    t->n_ops = 0;
    t->pc = 0;
    t->run_left = 0;
    t->job = -1;
    t->release_tick = 0;
    t->deadline_tick = 0;
    t->missed = 0;
    t->pending = 0;
    t->misses = 0;
    t->completions = 0;
    t->max_response = 0;
    t->blocked_on = -1;
    return id;
}

EXPORT(k_add_op) int k_add_op(int id, int type, int arg) {
    if (id < 0 || id >= n_tasks) return 0;
    struct task *t = &tasks[id];
    if (t->n_ops >= MAX_OPS) return 0;
    if (type == OP_RUN && arg <= 0) return 0;
    if ((type == OP_LOCK || type == OP_UNLOCK) && (arg < 0 || arg >= MAX_MUTEXES)) return 0;
    t->ops[t->n_ops].type = (uint8_t)type;
    t->ops[t->n_ops].arg = (uint8_t)arg;
    t->n_ops++;
    return 1;
}

/* ---- priority inheritance -------------------------------------------- */

/* Effective priority = base priority raised to the highest waiter on any
 * mutex this task holds (only when inheritance is on). */
static void update_eff_prio(int id) {
    struct task *t = &tasks[id];
    int p = t->base_prio;
    if (inherit_on) {
        for (int m = 0; m < MAX_MUTEXES; m++) {
            if (mutexes[m].owner != id) continue;
            for (int w = 0; w < n_tasks; w++) {
                if (tasks[w].state == ST_BLOCKED && tasks[w].blocked_on == m && tasks[w].eff_prio > p)
                    p = tasks[w].eff_prio;
            }
        }
    }
    if (p != t->eff_prio) {
        log_event(EV_INHERIT, id, t->eff_prio, p);
        t->eff_prio = p;
        /* chained inheritance: if this task is itself blocked, push it on */
        if (t->state == ST_BLOCKED) {
            int owner = mutexes[t->blocked_on].owner;
            if (owner != NO_TASK && owner != id) update_eff_prio(owner);
        }
    }
}

/* ---- job lifecycle --------------------------------------------------- */

static void start_job(int id, int release_tick) {
    struct task *t = &tasks[id];
    t->job++;
    t->pc = 0;
    t->run_left = 0;
    t->release_tick = release_tick;
    t->deadline_tick = release_tick + t->period;
    t->missed = 0;
    t->state = ST_READY;
}

static int finish_end; /* tick at which the finishing work ended */

static void finish_job(int id) {
    struct task *t = &tasks[id];
    int response = finish_end - t->release_tick;
    if (response > t->max_response) t->max_response = response;
    t->completions++;
    log_event(EV_COMPLETE, id, response, 0);

    /* A job that ends holding a mutex would deadlock everyone else: drop it. */
    for (int m = 0; m < MAX_MUTEXES; m++) {
        if (mutexes[m].owner == id) mutexes[m].owner = NO_TASK;
    }

    if (t->pending > 0) {
        t->pending--;
        /* the late release keeps its original release time */
        int rel = t->release_tick + t->period;
        start_job(id, rel);
        log_event(EV_RELEASE, id, t->job, 0);
    } else {
        t->state = ST_DORMANT;
    }
}

static int pick_next(void) {
    int best = NO_TASK;
    for (int i = 0; i < n_tasks; i++) {
        struct task *t = &tasks[i];
        if (t->state != ST_READY && t->state != ST_RUNNING) continue;
        if (best == NO_TASK || t->eff_prio > tasks[best].eff_prio) {
            best = i;
        } else if (t->eff_prio == tasks[best].eff_prio && i == running) {
            best = i; /* no time slicing: the running task keeps the CPU */
        }
    }
    return best;
}

static void dispatch(int next) {
    if (next == running) {
        if (next != NO_TASK) tasks[next].state = ST_RUNNING;
        return;
    }
    if (running != NO_TASK && tasks[running].state == ST_RUNNING) tasks[running].state = ST_READY;
    log_event(EV_SWITCH, next, running, 0);
    switches++;
    running = next;
    if (next != NO_TASK) tasks[next].state = ST_RUNNING;
}

/* Execute the zero-time ops (LOCK, UNLOCK) at the head of the running task's
 * script. Returns 1 if the task can now spend a tick in a RUN op, or 0 if it
 * blocked or finished and the scheduler has to pick again. */
static int run_instant_ops(int id) {
    struct task *t = &tasks[id];
    while (t->pc < t->n_ops) {
        struct op *o = &t->ops[t->pc];
        if (o->type == OP_RUN) {
            if (t->run_left == 0) t->run_left = o->arg;
            return 1;
        }
        int m = o->arg;
        if (o->type == OP_LOCK) {
            if (mutexes[m].owner == NO_TASK || mutexes[m].owner == id) {
                mutexes[m].owner = id;
                log_event(EV_LOCK, id, m, 0);
                t->pc++;
            } else {
                t->state = ST_BLOCKED;
                t->blocked_on = m;
                log_event(EV_BLOCK, id, m, 0);
                update_eff_prio(mutexes[m].owner);
                return 0;
            }
        } else { /* OP_UNLOCK */
            t->pc++;
            if (mutexes[m].owner != id) continue; /* unlocking a mutex it doesn't hold: ignore */
            log_event(EV_UNLOCK, id, m, 0);
            mutexes[m].owner = NO_TASK;
            /* hand the mutex to the highest-priority waiter */
            int w = NO_TASK;
            for (int i = 0; i < n_tasks; i++) {
                if (tasks[i].state == ST_BLOCKED && tasks[i].blocked_on == m &&
                    (w == NO_TASK || tasks[i].eff_prio > tasks[w].eff_prio))
                    w = i;
            }
            if (w != NO_TASK) {
                mutexes[m].owner = w;
                tasks[w].state = ST_READY;
                tasks[w].blocked_on = -1;
                tasks[w].pc++; /* its LOCK op is now done */
                log_event(EV_LOCK, w, m, 0);
                update_eff_prio(w);
            }
            update_eff_prio(id);
            /* The woken task may outrank us: let the scheduler decide. If our
             * script has no more work, finish the job first so we don't sit
             * in the ready queue with nothing left to do. */
            if (w != NO_TASK && tasks[w].eff_prio > t->eff_prio) {
                int more_run = 0;
                for (int k = t->pc; k < t->n_ops; k++) {
                    if (t->ops[k].type == OP_RUN) { more_run = 1; break; }
                }
                if (more_run) return 0;
            }
        }
    }
    finish_job(id);
    return 0;
}

/* ---- the tick: what SysTick_Handler would do ------------------------- */

/* Advance one tick. Returns the task that ran during it, or -1 for idle. */
EXPORT(k_tick) int k_tick(void) {
    /* 1. deadlines and periodic releases */
    for (int i = 0; i < n_tasks; i++) {
        struct task *t = &tasks[i];
        if (t->job >= 0 && t->state != ST_DORMANT && !t->missed && now >= t->deadline_tick) {
            t->missed = 1;
            t->misses++;
            log_event(EV_MISS, i, t->job, 0);
        }
        if (now >= t->offset && (now - t->offset) % t->period == 0) {
            if (t->state == ST_DORMANT) {
                start_job(i, now);
                log_event(EV_RELEASE, i, t->job, 0);
            } else {
                t->pending++;
            }
        }
    }

    /* 2. schedule, letting LOCK/UNLOCK ops settle (they take no time) */
    int ran = NO_TASK;
    for (int guard = 0; guard < 4 * MAX_TASKS * MAX_OPS; guard++) {
        int next = pick_next();
        dispatch(next);
        if (next == NO_TASK) break;
        finish_end = now;
        if (run_instant_ops(next)) {
            ran = next;
            break;
        }
    }

    /* 3. burn one tick of the running task's RUN op */
    if (ran != NO_TASK) {
        struct task *t = &tasks[ran];
        busy_ticks++;
        t->run_left--;
        if (t->run_left == 0) {
            t->pc++;
            /* if the script ends here (or with unlocks), finish this tick */
            int more_run = 0;
            for (int k = t->pc; k < t->n_ops; k++) {
                if (t->ops[k].type == OP_RUN) { more_run = 1; break; }
            }
            if (!more_run) {
                finish_end = now + 1; /* this tick's work counts */
                run_instant_ops(ran);
            }
        }
    }

    now++;
    return ran;
}

/* ---- read-out for the UI --------------------------------------------- */

EXPORT(k_now) int k_now(void) { return now; }
EXPORT(k_running) int k_running(void) { return running; }
EXPORT(k_switches) int k_switches(void) { return switches; }
EXPORT(k_busy_ticks) int k_busy_ticks(void) { return busy_ticks; }
EXPORT(k_task_state) int k_task_state(int id) { return tasks[id].state; }
EXPORT(k_task_eff_prio) int k_task_eff_prio(int id) { return tasks[id].eff_prio; }
EXPORT(k_task_misses) int k_task_misses(int id) { return tasks[id].misses; }
EXPORT(k_task_completions) int k_task_completions(int id) { return tasks[id].completions; }
EXPORT(k_task_max_response) int k_task_max_response(int id) { return tasks[id].max_response; }
EXPORT(k_task_blocked_on) int k_task_blocked_on(int id) { return tasks[id].blocked_on; }
EXPORT(k_mutex_owner) int k_mutex_owner(int m) { return mutexes[m].owner; }

/* Events since the last k_clear_events(), read straight from wasm memory. */
EXPORT(k_event_count) int k_event_count(void) { return n_events; }
EXPORT(k_event_buffer) struct event *k_event_buffer(void) { return events; }
EXPORT(k_clear_events) void k_clear_events(void) { n_events = 0; }
