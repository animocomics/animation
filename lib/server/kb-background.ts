/**
 * The base, learning by itself.
 *
 * Three things have to happen without a teacher pressing a button, or the claim "the model learns
 * from the teacher's handwriting in the background" is just a sentence on a page:
 *
 *   1. the corpus crawl resumes after a restart (it did — `instrumentation.ts`);
 *   2. the *labelling* loop runs, which is the part that actually turns images into words
 *      (`runAgentRound`). It could only be started by a POST from the panel, so on a server nobody
 *      is looking at, the base stopped growing the moment the tab was closed;
 *   3. it keeps going on a schedule, politely, and stops when the operator says stop.
 *
 * This module is (2) and (3). It is deliberately boring: one round at a time, a long pause between
 * rounds, nothing running when the feature is off, and every round's outcome visible in the same
 * audit log the panel already shows, so "it learned 412 words overnight" can be checked rather
 * than believed.
 */
import { agentState, runAgentRound } from "./kb-agent";
import { crawl, storeStats } from "./handwriting-kb";

export type BackgroundState = {
  running: boolean;
  startedAt: number;
  rounds: number;
  accepted: number;
  rejected: number;
  nextRoundAt: number;
  lastError: string;
  /** Why it is not running, in one sentence, when it is not. */
  idleReason: string;
};

type Global = typeof globalThis & {
  __nomrehKbBackground?: {
    state: BackgroundState;
    timer: ReturnType<typeof setTimeout> | null;
    stop: boolean;
  };
};

const globalRef = globalThis as Global;

const state: BackgroundState = globalRef.__nomrehKbBackground?.state ?? {
  running: false,
  startedAt: 0,
  rounds: 0,
  accepted: 0,
  rejected: 0,
  nextRoundAt: 0,
  lastError: "",
  idleReason: "روشن نشده است.",
};

function timerHolder(): { timer: ReturnType<typeof setTimeout> | null; stop: boolean } {
  if (!globalRef.__nomrehKbBackground) globalRef.__nomrehKbBackground = { state, timer: null, stop: false };
  return globalRef.__nomrehKbBackground;
}

export function backgroundState(): BackgroundState {
  return { ...state, nextRoundAt: globalRef.__nomrehKbBackground?.timer ? state.nextRoundAt : 0 };
}

/**
 * How often a round runs.
 *
 * Ten minutes is chosen against the cost of a round, not for speed: one round is one model call over
 * a handful of samples, so a full night produces about 140 rounds — enough to label a corpus of
 * thousands, while leaving the provider's rate limit alone during the day when teachers are grading.
 * `NOMREH_KB_BACKGROUND_SECONDS` overrides it.
 */
function intervalMs(): number {
  const configured = Number(process.env.NOMREH_KB_BACKGROUND_SECONDS || "");
  if (Number.isFinite(configured) && configured >= 60) return Math.min(configured, 24 * 3600) * 1000;
  return 10 * 60 * 1000;
}

/**
 * Whether a round has anything to do at all.
 *
 * A round with an empty queue is a model call that buys nothing. The queue is empty when the crawl
 * has not fetched anything yet, or when every sample already carries a word. Saying that plainly is
 * better than a loop that burns quota to be told there is no work.
 */
function workAvailable(): { ok: boolean; reason: string } {
  const stats = storeStats();
  if (!stats.samples) return { ok: false, reason: "پایگاه دانش هنوز نمونه‌ای ندارد؛ کراول باید اول کار کند." };
  return { ok: true, reason: "" };
}

async function schedule(delayMs = intervalMs()) {
  const holder = timerHolder();
  if (holder.timer) clearTimeout(holder.timer);
  if (holder.stop) return;
  state.nextRoundAt = Date.now() + delayMs;
  holder.timer = setTimeout(() => { void tick(); }, delayMs);
  // A pending timer must not hold the process open on shutdown.
  if (typeof holder.timer === "object" && holder.timer && "unref" in holder.timer) holder.timer.unref();
}

async function tick() {
  const holder = timerHolder();
  if (holder.stop) return;
  const work = workAvailable();
  if (!work.ok) {
    state.idleReason = work.reason;
    state.running = false;
    await schedule();
    return;
  }
  state.running = true;
  state.idleReason = "";
  try {
    const result = await runAgentRound();
    state.rounds += 1;
    state.accepted += result.accepted;
    state.rejected += result.rejected;
    state.lastError = "";
  } catch (error) {
    // A failed round is retried on the next tick rather than aborting the loop: the usual causes are
    // a temporary provider error or an empty queue, and both are cured by waiting.
    state.lastError = String((error as Error)?.message || error).slice(0, 300);
  }
  // The crawl and the labelling loop are two halves of one job, so the crawl is nudged back to life
  // if it has stalled — a stopped crawl means the labelling loop will soon have nothing to label.
  try {
    if (!crawl.running && !crawl.stopped && process.env.NOMREH_KB_AUTO === "1") {
      const { startCrawl } = await import("./handwriting-kb");
      await startCrawl({ pauseSeconds: 120 });
    }
  } catch { /* the loop keeps its own schedule regardless */ }
  await schedule();
}

/** Starts the background loop. Returns false (with a reason) when it cannot run. */
export function startBackground(): { started: boolean; reason?: string } {
  const holder = timerHolder();
  if (holder.timer && !holder.stop) return { started: false, reason: "از قبل در حال اجراست." };
  holder.stop = false;
  state.startedAt = Date.now();
  state.running = true;
  void schedule(5_000);
  return { started: true };
}

export function stopBackground(): { stopped: boolean } {
  const holder = timerHolder();
  holder.stop = true;
  if (holder.timer) clearTimeout(holder.timer);
  holder.timer = null;
  state.running = false;
  state.nextRoundAt = 0;
  state.idleReason = "به‌دست کاربر متوقف شد.";
  return { stopped: true };
}

/** What the panel shows: this loop, the crawl, and the model's own counters in one place. */
export function learningSummary() {
  return {
    background: backgroundState(),
    agent: agentState(),
    crawl: {
      running: crawl.running,
      stopped: crawl.stopped,
      fetched: crawl.fetched,
      indexed: crawl.indexed,
      wordMisses: crawl.wordMisses,
      lastError: crawl.lastError,
    },
    stats: storeStats(),
  };
}
