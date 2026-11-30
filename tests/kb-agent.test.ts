import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The model's proposals, judged.
 *
 * These tests exist because this is the one place a model writes into the knowledge base.
 * Every rule below is a refusal, and a refusal that stops working silently is how an
 * invented word ends up in a vocabulary of real ones.
 *
 * The module is imported dynamically and only after the data directory is set: an ES import
 * is hoisted, so a top-level import would read the suite's shared directory before this file
 * could point it somewhere private.
 */
async function loadAgent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-agent-"));
  process.env.NOMREH_DATA_DIR = dir;
  // The store caches its rows and its id set per process, and it reads the file on first use.
  // A fresh temp directory per test is therefore enough — as long as nothing creates the file
  // afterwards: an empty store is "no file", not "an empty file".
  const agent = await import("../lib/server/kb-agent");
  const kb = await import("../lib/server/handwriting-kb");
  return { agent, kb, dir };
}

const sample = (id: string, word = "") => ({
  id,
  corpus: "test",
  word,
  lines: word ? [word] : [],
  writer: "w1",
  hand: "Right",
  input: "Tablet",
  type: "WordGroup",
  strokes: 3,
  sig: [0, 0, 0.5, 0.5, 1, 1],
  aspect: 1,
  at: 1,
});

test("a proposal for a row that does not exist is refused", async () => {
  const { agent, kb } = await loadAgent();
  kb.appendSamples([sample("test:1")]);
  const known = new Map(kb.readSamples().map((entry) => [entry.id, entry]));
  const decision = agent.judgeLabel({ id: "test:404", word: "با" }, known);
  assert.equal(decision.accepted, false);
  assert.match(decision.reason, /شناسه/);
});

test("an invented word is refused, because it is not in the vocabulary", async () => {
  const { agent, kb } = await loadAgent();
  kb.appendSamples([sample("test:2")]);
  const known = new Map(kb.readSamples().map((entry) => [entry.id, entry]));
  const decision = agent.judgeLabel({ id: "test:2", word: "ژژژژژژ" }, known);
  assert.equal(decision.accepted, false);
  assert.match(decision.reason, /واژگان/);
});

test("a two-word phrase is refused: it is not a word, so it cannot label one shape", async () => {
  const { agent, kb } = await loadAgent();
  kb.appendSamples([sample("test:3")]);
  const known = new Map(kb.readSamples().map((entry) => [entry.id, entry]));
  const decision = agent.judgeLabel({ id: "test:3", word: "با حضور" }, known);
  assert.equal(decision.accepted, false);
  assert.match(decision.reason, /بیش از یک واژه/);
});

test("a row the model calls a sentence gets no word, even if it offers one", async () => {
  const { agent, kb } = await loadAgent();
  kb.appendSamples([sample("test:4")]);
  const known = new Map(kb.readSamples().map((entry) => [entry.id, entry]));
  const decision = agent.judgeLabel({ id: "test:4", word: "کتاب", sentence: true }, known);
  assert.equal(decision.accepted, false);
  assert.match(decision.reason, /جمله/);
});

test("a real word fills an empty row, and the word it replaces is recorded", async () => {
  const { agent, kb, dir } = await loadAgent();
  kb.appendSamples([sample("test:5", "بگیرم.")]);
  const known = new Map(kb.readSamples().map((entry) => [entry.id, entry]));
  const decision = agent.judgeLabel({ id: "test:5", word: "کتاب" }, known);
  assert.equal(decision.accepted, true);
  const { changed } = agent.applyDecisions([decision]);
  assert.equal(changed, 1);
  const stored = kb.readSamples().find((entry) => entry.id === "test:5")!;
  assert.equal(stored.word, "کتاب");
  assert.equal(stored.by, "model");
  // The audit line comes first, so a change can always be traced back to what it replaced.
  const log = fs.readFileSync(path.join(dir, "handwriting", "agent-log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(log.length, 1);
  assert.equal(log[0].from, "بگیرم.");
  assert.equal(log[0].to, "کتاب");
});

test("a word that is already right is not rewritten", async () => {
  const { agent, kb } = await loadAgent();
  kb.appendSamples([sample("test:6", "کتاب")]);
  const known = new Map(kb.readSamples().map((entry) => [entry.id, entry]));
  const decision = agent.judgeLabel({ id: "test:6", word: "کتاب" }, known);
  assert.equal(decision.accepted, false);
  assert.match(decision.reason, /از قبل/);
});

test("nothing is written when every proposal is refused", async () => {
  const { agent, kb, dir } = await loadAgent();
  kb.appendSamples([sample("test:7", "با")]);
  const before = fs.readFileSync(path.join(dir, "handwriting", "samples.jsonl"), "utf8");
  const { changed } = agent.applyDecisions([{ id: "test:7", accepted: false, word: "x", reason: "no" }]);
  assert.equal(changed, 0);
  assert.equal(fs.readFileSync(path.join(dir, "handwriting", "samples.jsonl"), "utf8"), before);
  assert.equal(fs.existsSync(path.join(dir, "handwriting", "agent-log.jsonl")), false);
});

test("the queue prefers rows with no word, because those are the honest gap", async () => {
  const { agent, kb } = await loadAgent();
  kb.appendSamples([sample("test:8", "با"), sample("test:9"), sample("test:10")]);
  const queue = agent.agentQueue(6);
  assert.equal(queue.length, 2);
  assert.ok(queue.every((entry) => !entry.word));
});
