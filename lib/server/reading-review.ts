/**
 * The base, telling the model where it went wrong.
 *
 * The model reads a sheet and produces words. Some of those words are not Persian words at all
 * — they are misreadings — and the 101,043-term default vocabulary knows that without a second model
 * call. What it cannot do is say what the word *should* have been: a shape index is not a
 * reader.
 *
 * So the work is split where each side is actually strong:
 *
 *   1. the vocabulary finds every word in the reading that is not a word (free, arithmetic);
 *   2. each of those is matched by shape against the real handwriting already in the base, and
 *      up to three candidates are proposed — labelled as candidates, never as answers;
 *   3. the same model is shown its own reading plus those specific words and candidates, and
 *      asked one question it is good at: look at the ink again and decide.
 *
 * The result is never applied silently. Only a word the vocabulary accepts *and* the model
 * confirms replaces a word that was not a word; everything else is added to the review queue
 * with what was suggested and what the model said. Scores are never touched here.
 */
import { candidateWords, identifyShape, type HandwritingSample } from "./handwriting-kb";
import { hasWord, loadLexicon, normaliseWord } from "./lexicon";
import { learnedWords } from "./vocabulary";

export type ReadingIssue = {
  word: string;
  /** Where in the reading it came from, so the teacher can find it. */
  where: string;
  /** Shapes from the base that are closest, with their distances. Candidates, not readings. */
  candidates: Array<{ word: string; distance: number; confirmed: boolean }>;
  /** What supports a replacement, if anything does. */
  evidence?: Evidence;
};

export type ReadingReview = {
  /** Words in the reading that the vocabulary does not know. */
  unknown: ReadingIssue[];
  /** What the base could offer for each, before any model call. */
  suggested: number;
};

/** Every word in the reading that is not in the vocabulary, with its location. */
export function findUnknownWords(reading: Array<{ id: string; text: string }>, options: { learned?: Set<string> } = {}): ReadingIssue[] {
  const lexicon = loadLexicon();
  if (!lexicon.words.size) return [];
  // A word this base learned from real sheets is known here even though the dictionary is not.
  const learned = options.learned ?? learnedWords();
  const known = (word: string) => hasWord(word) || learned.has(normaliseWord(word));
  const issues: ReadingIssue[] = [];
  const seen = new Set<string>();
  for (const part of reading) {
    for (const raw of candidateWords(part.text)) {
      const word = normaliseWord(raw);
      if (!word || known(word) || seen.has(word)) continue;
      // A word ending in punctuation is the same word: «بیان.» is «بیان».
      const bare = word.replace(/[.,،؛:!؟?"'«»()\[\]]+$/g, "").replace(/^[.,،؛:!؟?"'«»()\[\]]+/g, "");
      if (bare && known(bare)) continue;
      seen.add(word);
      issues.push({ word, where: part.id, candidates: [] });
    }
  }
  return issues;
}

/**
 * Ask the base what each unknown word's shape looks like.
 *
 * Only words that have a pad in the base can be suggested — the index can compare a shape to
 * shapes, and has nothing to say about a word it has never seen written. Those are left empty
 * on purpose: an empty list is the truth, and a fabricated candidate would be worse than none.
 */
export function suggestFor(issues: ReadingIssue[], base: HandwritingSample[], limit = 3): ReadingReview {
  let suggested = 0;
  for (const issue of issues) {
    const sample = base.find((entry) => normaliseWord(entry.word) === issue.word);
    if (!sample) continue;
    const verdict = identifyShape(sample.sig, sample.aspect, { strokes: sample.strokes, excludeId: sample.id, limit: 6 });
    const words = (verdict.verdict === "none" ? verdict.siblings : [])
      .concat(verdict.verdict === "none" ? [] : verdict.siblings)
      .filter((sibling) => sibling.word && hasWord(sibling.word) && sibling.word !== issue.word);
    const unique: Array<{ word: string; distance: number; confirmed: boolean }> = [];
    for (const sibling of words) {
      if (unique.some((entry) => entry.word === sibling.word)) continue;
      unique.push({ word: sibling.word, distance: sibling.distance, confirmed: false });
      if (unique.length >= limit) break;
    }
    // `confirmed` means the pad is close enough that the base itself calls this a match, not
    // a neighbour. It is reported, and it is also one of the two things that can make a
    // replacement legitimate.
    for (const candidate of unique) {
      const sibling = words.find((entry) => entry.word === candidate.word);
      candidate.confirmed = Boolean(sibling && sibling.distance <= 0.1);
    }
    issue.evidence = {
      shapeMatches: verdict.siblings.filter((sibling) => sibling.distance <= 0.1).length,
      previousReading: false,
      otherJob: false,
    };
    issue.candidates = unique;
    suggested += unique.length;
  }
  return { unknown: issues, suggested };
}

/** The words the model is asked to look at again, with what the base suggests for each. */
export function buildReviewPrompt(reading: Array<{ id: string; text: string }>, issues: ReadingIssue[]): string {
  return [
    "خوانش تو از این برگه چند واژه دارد که در فهرست واژگان فارسی نیست.",
    "به تصویر برگه دوباره نگاه کن و فقط دربارهٔ همین واژه‌ها تصمیم بگیر.",
    "برای هر واژه یکی از این دو را بگو:",
    "- اگر شکل روی برگه واقعاً همین واژه است، همان را با confirmed: true برگردان (واژهٔ تخصصی یا نام خاص هم ممکن است).",
    "- اگر اشتباه خوانده‌ای، واژهٔ درست را با confirmed: false نگذار؛ به‌جایش واژه‌ای بده که در فهرست واژگان است، یا هیچ.",
    " هیچ واژه‌ای نساز و حدس را به‌عنوان تصمیم جا نزن. اگر مطمئن نیستی، برای آن واژه جوابی نده.",
    'پاسخ فقط JSON: {"fixes":[{"from":"...","to":"...","confidence":"sure"|"unsure"}]}',
    JSON.stringify({
      unknown: issues.map((issue) => ({ word: issue.word, where: issue.where, candidates: issue.candidates.map((candidate) => candidate.word) })),
      reading: reading.map((part) => ({ id: part.id, text: part.text })),
    }),
  ].join("\n");
}

/**
 * What one piece of evidence is worth.
 *
 * A word's shape alone is ambiguous — Persian joins letters, so «ضمان» and «بیان» are the same
 * kind of blob (round, short, two humps). Matching the ink against pads in the base measures
 * exactly that ambiguity, and the recall it supports is 21.5% alone. A whole previous reading
 * from the same writer is a far stronger witness: it says which words this teacher puts in
 * these questions at all. Neither is proof on its own, which is why the model is asked last.
 */
export type Evidence = {
  /** Word-by-word match against the pads in the base: how many siblings were closer than 0.10. */
  shapeMatches: number;
  /** The same word was read in this submission's previous full reading. */
  previousReading: boolean;
  /** The same word sits in another paid job from the same teacher on the same exam. */
  otherJob: boolean;
};

/** Nothing is confirmed by a shape that several words share, or by nothing at all. */
export function isConfirmable(evidence: Evidence): boolean {
  return evidence.shapeMatches >= 1 || evidence.previousReading || evidence.otherJob;
}

export type ReadingFix = { from: string; to: string; confidence: "sure" | "unsure" | "it_is_a_word" };

/**
 * Decide what may be applied.
 *
 * Both sides must agree: the model's replacement has to be a word the vocabulary knows, and it
 * has to be different from what was there. A "sure" fix is applied and recorded; an "unsure"
 * one is reported to the teacher and left in the reading, because a form that silently rewrites
 * what a student wrote is not a grader.
 */
export function judgeFixes(
  fixes: ReadingFix[],
  issues: ReadingIssue[],
  options: { evidence?: (word: string) => Evidence } = {},
): { applied: ReadingFix[]; rejected: Array<ReadingFix & { reason: string }>; kept: ReadingFix[] } {
  const asked = new Map(issues.map((issue) => [normaliseWord(issue.word), issue]));
  const applied: ReadingFix[] = [];
  const rejected: Array<ReadingFix & { reason: string }> = [];
  const kept: ReadingFix[] = [];
  for (const fix of fixes) {
    const from = normaliseWord(String(fix.from ?? ""));
    const to = normaliseWord(String(fix.to ?? ""));
    const issue = asked.get(from);
    if (!issue) { rejected.push({ ...fix, reason: "این واژه در فهرست پرسش‌ها نبود" }); continue; }
    // The model may say the reading was right and the word is simply rare, or a name. That is
    // a real answer, and it is recorded as one — not as a correction.
    if (fix.confidence === "it_is_a_word") { kept.push({ from, to: from, confidence: "it_is_a_word" }); continue; }
    if (!to) { rejected.push({ ...fix, reason: "واژهٔ جایگزین خالی است" }); continue; }
    if (from === to) { rejected.push({ ...fix, reason: "تغییری نداده" }); continue; }
    if (!hasWord(to)) { rejected.push({ ...fix, reason: `«${to}» در واژگان نیست` }); continue; }
    if (fix.confidence !== "sure") { rejected.push({ ...fix, reason: "مدل خودش مطمئن نبود، پس خوانش دست‌نخورده ماند" }); continue; }
    // Conviction is not evidence. The base or another reading must also support it.
    const evidence = options.evidence ? options.evidence(from) : { shapeMatches: issue.evidence?.shapeMatches ?? 0, previousReading: issue.evidence?.previousReading ?? false, otherJob: issue.evidence?.otherJob ?? false };
    if (!isConfirmable({ ...evidence, shapeMatches: Math.max(evidence.shapeMatches, issue.evidence?.shapeMatches ?? 0) })) {
      rejected.push({ ...fix, reason: "شکل در پایگاه دانش تأییدکننده نداشت؛ فقط یک پیشنهاد بود" });
      continue;
    }
    applied.push({ from, to, confidence: "sure" });
  }
  return { applied, rejected, kept };
}

/** Replace whole words only — a substring replace would rewrite part of another word. */
export function applyFixes(text: string, fixes: ReadingFix[]): string {
  let out = text;
  for (const fix of fixes) {
    // The punctuation that followed the word stays where it was.
    out = out.replace(new RegExp(`(^|[\\s،؛:!؟?"'«»()\\[\\]])${fix.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s،؛:!؟?"'«»()\\[\\].])`, "g"), (_match, before: string) => `${before}${fix.to}`);
  }
  return out;
}
