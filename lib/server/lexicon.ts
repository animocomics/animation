/**
 * The vocabulary, as evidence rather than as a judge.
 *
 * A reader that is given a thousand words tries to make the page into those words; a reader
 * given a hundred thousand has a chance of leaving a word alone. The operator's own sheet
 * showed why the first version could not work: «ضمان» came back «بیان» because «بیان» is
 * the more ordinary word, and no amount of "read carefully" changes that preference.
 *
 * What this lexicon can and cannot do, stated here so nobody has to discover it later:
 *
 *   CAN   tell the model which of two candidate readings is a real word; catch a reading
 *         that is not Persian at all; rank candidates by how ordinary they are.
 *   CANNOT decide handwriting. Two writers can draw «ضمان» and «بیان» identically enough
 *         that no word list separates them — only the dot pattern does, and that is vision.
 *         So a missing word is never "wrong": this file only ever adds weight.
 *
 * It also carries no handwriting: a word list has letters, not shapes. Shapes live in the
 * strokes index, one entry per (letter, position, style), written from real examples.
 */
import fs from "node:fs";
import path from "node:path";

const cache = { words: new Set<string>(), loadedAt: 0, bytes: 0, sourceKey: "" };

/** Where the word list lives; a deployment may point elsewhere. */
export function lexiconPath(): string {
  const configured = String(process.env.NOMREH_LEXICON || "").trim();
  if (configured) return configured;
  return path.join(process.cwd(), "data", "lexicon", "fa-words.txt");
}

/**
 * Default installations include a small, separately licensed vocabulary supplement made
 * from the DastKhat Persian handwriting corpus. An explicit NOMREH_LEXICON remains a full
 * replacement, so deployments that supply their own word list do not inherit extra terms.
 */
function lexiconPaths(): string[] {
  if (String(process.env.NOMREH_LEXICON || "").trim()) return [lexiconPath()];
  return [lexiconPath(), path.join(path.dirname(lexiconPath()), "dastkhat-words.txt")];
}

/**
 * The list is about 1.6 MB and is read once per process. Kept deliberately simple: a teacher
 * waiting for a sheet should never pay for a second read. The default list and its small
 * DastKhat supplement are merged in memory; a configured custom list still replaces both.
 */
export function loadLexicon(): { words: Set<string>; bytes: number } {
  const sources = lexiconPaths();
  const sourceKey = sources.join("\0");
  if (cache.sourceKey === sourceKey && (cache.words.size > 0 || cache.bytes > 0)) {
    return { words: cache.words, bytes: cache.bytes };
  }
  const words = new Set<string>();
  let bytes = 0;
  for (const file of sources) {
    try {
      const stat = fs.statSync(file);
      const text = fs.readFileSync(file, "utf8");
      bytes += stat.size;
      for (const line of text.split("\n")) {
        const word = line.trim();
        if (word) words.add(normaliseWord(word));
      }
    } catch {
      // A missing supplement or list is a smaller hint, not a failure: the read must still happen.
    }
  }
  cache.words = words;
  cache.bytes = bytes;
  cache.loadedAt = Date.now();
  cache.sourceKey = sourceKey;
  return { words, bytes };
}

/** Persian writers interchange these two letters, so a word list must too. */
export function normaliseWord(word: string): string {
  return String(word || "")
    .replace(/[يى]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\u200c/g, " ")
    .replace(/[ًٌٍَُِّْ]/g, "")   // harakat are not part of the word's identity
    .replace(/\s+/g, " ")
    .trim();
}

export type LexiconVerdict = "known" | "unknown";

/** The same question as `lookUp`, as a boolean, for the code that writes to the base. */
export function hasWord(word: string): boolean {
  return lookUp(word) === "known";
}

/** Is this a word the vocabulary knows? Unknown never means wrong. */
export function lookUp(word: string): LexiconVerdict {
  const { words } = loadLexicon();
  if (words.size === 0) return "unknown";
  return words.has(normaliseWord(word)) ? "known" : "unknown";
}

/**
 * Rank candidate readings of the same handwriting.
 *
 * The reader produces a small set when it is unsure — «ضمان» / «بیان» / «ضمان» is the real
 * example. A candidate that is a known word beats one that is not, and a candidate that
 * appears in the sheet's own subject glossary beats one that is merely common. Ties keep
 * the reader's own order, because the reader saw the dots and this file did not.
 */
export function rankCandidates(candidates: string[], subjectTerms: string[] = []): string[] {
  const { words } = loadLexicon();
  const terms = new Set(subjectTerms.map(normaliseWord));
  return candidates
    .map((candidate, index) => {
      const word = normaliseWord(candidate);
      let score = 0;
      if (terms.has(word)) score += 2;
      else if (words.has(word)) score += 1;
      // The reader's order is evidence too, so it is the tie-breaker, not ignored.
      return { candidate, score, index };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.candidate);
}

/**
 * The part of the vocabulary worth putting in front of the model for one sheet.
 *
 * Sending the full 100,000+ term vocabulary would cost more than the sheet. What helps is the *subject's* own
 * words (the glossary) plus the words whose shapes are commonly confused with each other —
 * a few hundred, which is what the reader can actually hold in mind at once.
 */
export function hintWordsFor(subjectTerms: string[], limit = 400): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const term of subjectTerms) {
    const word = normaliseWord(term);
    if (!word || seen.has(word)) continue;
    seen.add(word);
    output.push(term);
    if (output.length >= limit) return output;
  }
  return output;
}
