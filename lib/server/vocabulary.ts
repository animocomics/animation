/**
 * Words the base learned that the dictionary never had.
 *
 * The 101,043-term default vocabulary is a dictionary, and a dictionary is finished. Classroom Persian is
 * not: «لنگرودی» is somebody's name, «کاملا» is written without its tanvin every day, and
 * every year brings words no list contains. Treating each of those as a suspicion forever is
 * how a review pass becomes noise a teacher learns to ignore.
 *
 * So the base keeps its own word list, and a word enters it only the way a word enters a
 * dictionary — after it has been read, on a real sheet, with something other than the model's
 * opinion supporting it:
 *
 *   1. the model looked at the ink again and said the reading is right (`it_is_a_word`), and
 *      the shape is one the base itself can vouch for, or this teacher's own earlier reading
 *      of the same sheet contains it;
 *   3. the same word has now turned up in readings from at least two different sheets.
 *
 * Rule 3 exists because a single misreading that happens twice in one sheet is still a single
 * misreading. Two sheets is a pattern. Nothing enters on the model's word alone.
 *
 * Storage is one JSON file per data directory, written whole: a few thousand short strings,
 * small enough that an append log and its recovery rules would be more code than the problem
 * deserves.
 */
import fs from "node:fs";
import path from "node:path";
import { normaliseWord } from "./lexicon";

export type LearnedWord = {
  word: string;
  /** How many different sheets it has been read in. */
  sheets: number;
  /** The last job that read it, so a teacher can find the evidence. */
  lastJob: string;
  /** Why it is here, in the teacher's language. */
  why: string;
  firstSeenAt: string;
  lastSeenAt: string;
};

type Store = { version: 1; words: LearnedWord[] };

/** How many different sheets a word must appear in before it counts as a word here. */
export const SHEETS_TO_LEARN = 2;

const cache = { dir: "", store: null as Store | null, mtime: 0 };

function fileFor(directory: string): string {
  return path.join(directory, "vocabulary", "learned.json");
}

function dataDir(): string {
  return process.env.NOMREH_DATA_DIR || path.join(process.cwd(), "data");
}

function load(): Store {
  const dir = dataDir();
  const file = fileFor(dir);
  if (cache.store && cache.dir === dir && cache.mtime === mtimeOf(file)) return cache.store;
  let store: Store = { version: 1, words: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Store;
    if (parsed && Array.isArray(parsed.words)) store = { version: 1, words: parsed.words.filter((entry) => entry && typeof entry.word === "string") };
  } catch {
    // No file yet, or a damaged one: an empty base is the honest starting point.
  }
  cache.dir = dir;
  cache.store = store;
  cache.mtime = mtimeOf(file);
  return store;
}

function mtimeOf(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function save(store: Store): void {
  const file = fileFor(dataDir());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(store, null, 1), "utf8");
  fs.renameSync(temp, file);
  cache.dir = dataDir();
  cache.store = store;
  cache.mtime = mtimeOf(file);
}

/**
 * Every word that has earned its place, normalised.
 *
 * Words seen on a single sheet are stored but not returned: they are a suspicion, not a
 * vocabulary entry, and treating them as known would silence the review exactly where it is
 * most needed.
 */
export function learnedWords(): Set<string> {
  return new Set(load().words.filter((entry) => entry.sheets >= SHEETS_TO_LEARN).map((entry) => normaliseWord(entry.word)));
}

export function isLearned(word: string): boolean {
  const key = normaliseWord(word);
  return load().words.some((entry) => entry.sheets >= SHEETS_TO_LEARN && normaliseWord(entry.word) === key);
}

export function listLearned(): LearnedWord[] {
  return load().words.slice().sort((a, b) => b.sheets - a.sheets || a.word.localeCompare(b.word, "fa"));
}

/**
 * Record that a sheet contained this word.
 *
 * `sheetKey` is what "a different sheet" means — the submission id where there is one, and the
 * job id otherwise. Counting the same sheet twice would defeat the whole rule.
 */
export function learnWord(input: { word: string; sheetKey: string; jobId: string; why: string; now?: Date; sheetsNeeded?: number }): { learned: boolean; entry: LearnedWord } {
  const key = normaliseWord(input.word);
  const nowIso = (input.now ?? new Date()).toISOString();
  const store = load();
  const existing = store.words.find((entry) => normaliseWord(entry.word) === key);
  if (existing) {
    // A sheet counted once: the last job is remembered, the count moves only on a new sheet.
    const lastSheet = existing.lastJob;
    if (lastSheet !== input.sheetKey) {
      existing.sheets += 1;
      existing.lastJob = input.sheetKey;
      existing.lastSeenAt = nowIso;
      existing.why = input.why || existing.why;
      save(store);
    }
    return { learned: existing.sheets >= (input.sheetsNeeded ?? SHEETS_TO_LEARN), entry: existing };
  }
  const entry: LearnedWord = {
    word: key,
    sheets: 1,
    lastJob: input.sheetKey,
    why: input.why,
    firstSeenAt: nowIso,
    lastSeenAt: nowIso,
  };
  store.words.push(entry);
  save(store);
  return { learned: entry.sheets >= (input.sheetsNeeded ?? SHEETS_TO_LEARN), entry };
}

/** Used by tests and by an operator who wants to start the vocabulary over. */
export function resetLearned(): void {
  save({ version: 1, words: [] });
}
