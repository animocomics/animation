/**
 * The model as the researcher.
 *
 * The crawler in `handwriting-kb.ts` is arithmetic and costs nothing: it fetches real ink,
 * reads each row's word from the corpus' own ground truth, and stores a shape signature.
 * This is the part arithmetic cannot do — reading ink that has no ground truth, and catching
 * a row whose word was attached to the wrong shape.
 *
 * The division is enforced, not described:
 *   • the model proposes what it thinks a shape says, or which row looks mislabelled;
 *   • the code checks every proposal before anything is written — the word must be exactly
 *     one word, it must exist in the 101,043-term default vocabulary, and the id must name a row that
 *     exists;
 *   • a refused proposal changes nothing and is reported with its reason, because a model
 *     that is silently ignored cannot be told apart from a model that never ran;
 *   • an accepted relabel is written to `agent-log.jsonl` with the word it replaced *before*
 *     the store is touched, so every change can be undone and checked.
 *
 * It spends tokens — one request per round, on the operator's own provider and key. That is
 * exactly why the zero-token path stays the source of data, and why this one is opt-in from
 * the page rather than a background job nobody asked for.
 */
import fs from "node:fs";
import path from "node:path";
import { callProvider, ProviderError } from "./providers";
import { getProviderConfig } from "./provider-config";
import { hasWord } from "./lexicon";
import { appendAgentLog, readSamples, storeFile, storeStats, type HandwritingSample } from "./handwriting-kb";

export type AgentLogEntry = { at: number; kind: "accept" | "reject" | "same" | "round" | "error"; text: string };

export type AgentState = {
  rounds: number;
  accepted: number;
  rejected: number;
  inputTokens: number;
  outputTokens: number;
  lastError: string;
  log: AgentLogEntry[];
};

/**
 * Live agent state.
 *
 * In memory on purpose: a server restart must not leave a half-finished loop that the page
 * still shows as running. The durable record of what was accepted is the store and the log,
 * not this object.
 */
const state: AgentState = { rounds: 0, accepted: 0, rejected: 0, inputTokens: 0, outputTokens: 0, lastError: "", log: [] };

export function agentState(): AgentState {
  return { ...state, log: state.log.slice(0, 20) };
}

function note(kind: AgentLogEntry["kind"], text: string) {
  state.log.unshift({ at: Date.now(), kind, text });
  state.log = state.log.slice(0, 60);
}

/** Rows with no word are the honest gap, and choosing them is arithmetic, not opinion. */
export function agentQueue(limit = 6): HandwritingSample[] {
  const samples = readSamples().filter((sample) => Array.isArray(sample.sig) && sample.sig.length);
  if (!samples.length) return [];
  const wordless = samples.filter((sample) => !sample.word);
  return (wordless.length ? wordless : samples).slice(0, limit);
}

/** What the model is asked. Kept short: it sees ids and text, never the signature. */
export function buildAgentPrompt(queue: HandwritingSample[]): string {
  return [
    "این سطرها از یک پایگاه دست‌نویس فارسی‌اند. واژهٔ بعضی‌شان خالی است.",
    "برای هر سطر بگو متنش یک واژهٔ فارسی است یا یک جمله، و اگر یک واژه بود همان واژه را بده.",
    "فقط واژه‌ای را بگو که مطمئنی. هیچ واژه‌ای را نساز.",
    'پاسخ فقط JSON: {"labels":[{"id":"...","word":"...","sentence":false}]}',
    JSON.stringify(queue.map((sample) => ({ id: sample.id, text: (sample.lines || []).join(" "), word: sample.word || null }))),
  ].join("\n");
}

export type AgentDecision = { id: string; accepted: boolean; word: string; reason: string };

/**
 * Check one proposal. Pure: it decides, it does not write.
 *
 * Every branch answers with a reason, including the accepted one — the page shows why a
 * proposal survived, not just that it did.
 */
export function judgeLabel(
  label: { id?: unknown; word?: unknown; sentence?: unknown },
  known: Map<string, HandwritingSample>,
): AgentDecision {
  const id = String(label?.id ?? "");
  const sample = known.get(id);
  if (!sample) return { id, accepted: false, word: "", reason: "شناسهٔ سطر در پایگاه نیست" };
  if (label.sentence === true) return { id, accepted: false, word: "", reason: "مدل گفت جمله است، پس واژه‌ای ثبت نمی‌شود" };
  const word = String(label.word ?? "").trim();
  if (!word) return { id, accepted: false, word: "", reason: "واژهٔ خالی" };
  if (word.split(/\s+/).filter(Boolean).length !== 1) return { id, accepted: false, word, reason: "بیش از یک واژه است" };
  if (!hasWord(word)) return { id, accepted: false, word, reason: "در واژگان پیش‌فرض ۱۰۱٬۰۴۳‌واژه‌ای نیست" };
  if (sample.word === word) return { id, accepted: false, word, reason: "از قبل همین بود" };
  return { id, accepted: true, word, reason: sample.word ? `جای «${sample.word}» نوشته می‌شود` : "واژهٔ خالی پر می‌شود" };
}

/**
 * Apply accepted decisions.
 *
 * The audit line is written before the store, and both before the caller is told it worked:
 * a change nobody can trace is worse than no change, and a crash between the two steps must
 * leave a record of intent rather than a silent edit.
 */
export function applyDecisions(decisions: AgentDecision[]): { changed: number } {
  const accepted = decisions.filter((decision) => decision.accepted);
  if (!accepted.length) return { changed: 0 };
  const samples = readSamples();
  const byId = new Map(samples.map((sample) => [sample.id, sample]));
  const lines: Array<{ id: string; from: string; to: string; by: "model"; at: number }> = [];
  for (const decision of accepted) {
    const sample = byId.get(decision.id);
    if (!sample) continue;
    lines.push({ id: sample.id, from: sample.word || "", to: decision.word, by: "model", at: Date.now() });
    sample.word = decision.word;
    sample.by = "model";
  }
  if (!lines.length) return { changed: 0 };
  appendAgentLog(lines);
  fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
  fs.writeFileSync(storeFile(), samples.map((sample) => JSON.stringify(sample)).join("\n") + "\n", "utf8");
  return { changed: lines.length };
}

/**
 * One round against the configured provider.
 *
 * No key, no model, or an empty base stops before a request is sent and says which — a
 * round that silently spends nothing and reports success is a lie about the work done.
 */
export async function runAgentRound(): Promise<{ decisions: AgentDecision[]; accepted: number; rejected: number; inputTokens: number; outputTokens: number; log: AgentLogEntry[]; stats: ReturnType<typeof storeStats> }> {
  const queue = agentQueue();
  if (!queue.length) throw new Error("پایگاه خالی است؛ اول ریسرچ بی‌توکن را اجرا کنید تا نمونهٔ واقعی بیاید.");
  const config = await getProviderConfig();
  state.rounds += 1;
  const known = new Map(readSamples().map((sample) => [sample.id, sample]));
  let answer: { labels?: unknown };
  try {
    const call = await callProvider({ ...config, prompt: buildAgentPrompt(queue), files: [], task: "kb-research" });
    answer = call.result as unknown as { labels?: unknown };
    state.inputTokens += call.usage.inputTokens;
    state.outputTokens += call.usage.outputTokens;
  } catch (error) {
    const message = error instanceof ProviderError ? error.message : error instanceof Error ? error.message : String(error);
    state.lastError = message;
    note("error", message.slice(0, 200));
    throw error;
  }
  const labels = Array.isArray(answer.labels) ? (answer.labels as Array<{ id?: unknown; word?: unknown; sentence?: unknown }>) : [];
  if (!labels.length) {
    state.rejected += 1;
    note("round", "مدل هیچ برچسبی نداد؛ چیزی تغییر نکرد.");
  }
  const decisions = labels.map((label) => judgeLabel(label, known));
  for (const decision of decisions) {
    if (decision.accepted) note("accept", `${decision.id}: «${decision.word}» — ${decision.reason}`);
    else if (decision.reason === "از قبل همین بود") note("same", `${decision.id}: «${decision.word}» از قبل درست بود.`);
    else { state.rejected += 1; note("reject", `${decision.id}: ${decision.reason}`); }
  }
  const { changed } = applyDecisions(decisions);
  state.accepted += changed;
  return {
    decisions,
    accepted: changed,
    rejected: state.rejected,
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    log: state.log.slice(0, 12),
    stats: storeStats(),
  };
}
