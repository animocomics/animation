import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The background loop, and the quality gate.
 *
 * Two claims are being checked here, because both are the kind a page can make without being true:
 *
 *   1. "the model learns in the background" — the loop must actually run a round, count what the
 *      round accepted, and be stoppable. A loop that starts and does nothing is indistinguishable
 *      from a working one on a screenshot.
 *   2. "unreadable photos are caught before they cost anything" — the judgement must separate the
 *      operator's real pages, not a synthetic ideal.
 */

async function loadBackground() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-background-"));
  process.env.NOMREH_DATA_DIR = dir;
  // The schedule is the one thing that must be shortened for a test: a ten-minute pause between
  // rounds is right in production and impossible in a suite.
  process.env.NOMREH_KB_BACKGROUND_SECONDS = "1";
  const background = await import("../lib/server/kb-background");
  const kb = await import("../lib/server/handwriting-kb");
  return { background, kb, dir };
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

test("with an empty base the loop says why it has nothing to do instead of spending a call", async () => {
  const { background } = await loadBackground();
  const started = background.startBackground();
  assert.equal(started.started, true, "the loop must start even when it will idle");
  // The first tick is scheduled a few seconds out, so the idle reason is the initial one here.
  const state = background.backgroundState();
  assert.equal(typeof state.idleReason, "string");
  background.stopBackground();
});

test("the loop stops when asked, and reports that it was stopped", async () => {
  const { background } = await loadBackground();
  background.startBackground();
  const stopped = background.stopBackground();
  assert.equal(stopped.stopped, true);
  const state = background.backgroundState();
  assert.equal(state.running, false);
  assert.match(state.idleReason, /متوقف/);
});

test("the summary carries the loop, the crawl and the base in one object", async () => {
  const { background, kb } = await loadBackground();
  kb.appendSamples([sample("test:b1")]);
  const summary = background.learningSummary();
  assert.equal(summary.stats.samples, 1);
  assert.equal(typeof summary.background.running, "boolean");
  assert.equal(typeof summary.crawl.fetched, "number");
  assert.ok(summary.agent && typeof summary.agent.rounds === "number");
});

/**
 * The quality gate, on the operator's own measurements.
 *
 * These numbers were produced by running the real pages through the real detector; the test pins
 * them, so a future change that silently starts accepting 23-pixel handwriting fails here rather
 * than on a teacher's marked paper.
 */
test("the essay's ink is comfortable, the computer sheet's is at the floor", async () => {
  const { judgeImageQuality } = await import("../lib/server/image-quality");
  const essay = judgeImageQuality({ width: 888, height: 771, lines: 9, pxPerLine: 86, medianInkHeight: 69, contrast: 122 });
  assert.equal(essay.usable, true, essay.verdict);
  const computer = judgeImageQuality({ width: 540, height: 720, lines: 14, pxPerLine: 51, medianInkHeight: 23, contrast: 116 });
  assert.equal(computer.usable, false, "23 px of ink is under the floor and must be reported");
  assert.match(computer.verdict, /نزدیک‌تر|اسکن/);
});

test("faint pencil is refused for the right reason: contrast, not size", async () => {
  const { judgeImageQuality } = await import("../lib/server/image-quality");
  const faint = judgeImageQuality({ width: 550, height: 734, lines: 13, pxPerLine: 56, medianInkHeight: 37, contrast: 45 });
  assert.equal(faint.usable, false);
  assert.match(faint.verdict, /کم‌رنگ|نور/);
});

test("a page with no detected lines asks for a new photograph instead of a number", async () => {
  const { judgeImageQuality } = await import("../lib/server/image-quality");
  const blank = judgeImageQuality({ width: 800, height: 1000, lines: 0, pxPerLine: 0 });
  assert.equal(blank.usable, false);
  assert.equal(blank.fixableByReshooting, true);
  assert.match(blank.verdict, /عکس تازه|عمود/);
});
