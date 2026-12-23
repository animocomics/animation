/**
 * Cheap, cautious checks for words a handwriting model may have misread.
 *
 * A dictionary miss is not proof of an error: names, dialect, and specialist words are often
 * absent. This module therefore reports where an unfamiliar word occurred, but never changes a
 * transcript on vocabulary or language-model evidence alone. A replacement is only confirmable
 * when the actual ink in the source image was checked; the text-only review path has no such proof.
 */
import { candidateWords, identifyShape, type HandwritingSample } from "./handwriting-kb";
import { hasWord, loadLexicon, normaliseWord } from "./lexicon";
import { learnedWords } from "./vocabulary";

export type ReadingIssue = {
  word: string;
  /** First location in the reading, kept for older callers. */
  where: string;
  /** Every question containing this word, so no occurrence is silently left unflagged. */
  locations?: string[];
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

/** Every word the vocabulary does not know, with all question locations. */
export function findUnknownWords(reading: Array<{ id: string; text: string }>, options: { learned?: Set<string> } = {}): ReadingIssue[] {
  const lexicon = loadLexicon();
  if (!lexicon.words.size) return [];
  // A word this base learned from real sheets is known here even though the dictionary is not.
  const learned = options.learned ?? learnedWords();
  const known = (word: string) => hasWord(word) || learned.has(normaliseWord(word));
  const issues: ReadingIssue[] = [];
  const seen = new Map<string, ReadingIssue>();
  for (const part of reading) {
    // `candidateWords` defaults to a 40-word shortlist for shape checks; this free lexicon pass
    // must inspect the whole transcript so a later suspicious token is not silently missed.
    for (const raw of candidateWords(part.text, part.text.length)) {
      const word = normaliseWord(raw);
      if (!word || known(word)) continue;
      // A word ending in punctuation is the same word: «بیان.» is «بیان».
      const bare = word.replace(/[.,،؛:!؟?"'«»()\[\]]+$/g, "").replace(/^[.,،؛:!؟?"'«»()\[\]]+/g, "");
      if (bare && known(bare)) continue;
      const prior = seen.get(word);
      if (prior) {
        if (!prior.locations?.includes(part.id)) prior.locations = [...(prior.locations ?? [prior.where]), part.id];
        continue;
      }
      const issue: ReadingIssue = { word, where: part.id, locations: [part.id], candidates: [] };
      seen.set(word, issue);
      issues.push(issue);
    }
  }
  return issues;
}

/** Group unfamiliar words by question for teacher-visible, resolvable review flags. */
export function unknownWordsByQuestion(issues: ReadingIssue[]): Map<string, string[]> {
  const grouped = new Map<string, Set<string>>();
  for (const issue of issues) {
    for (const location of new Set(issue.locations?.length ? issue.locations : [issue.where])) {
      if (!location) continue;
      const words = grouped.get(location) ?? new Set<string>();
      words.add(issue.word);
      grouped.set(location, words);
    }
  }
  return new Map([...grouped].map(([location, words]) => [location, [...words]]));
}

export type ReviewableReadingQuestion = {
  questionId: string;
  transcript: string;
  extractedAnswer: string;
  needsReview: boolean;
  rationale: string;
  flags: string[];
  evidence: { page: number | null };
};

export type UnknownWordReviewFlag = { questionId: string; page?: number; message: string };

/**
 * Keep an unfamiliar token verbatim, without changing its score, and make the exact question
 * reviewable. A dictionary miss may be a valid name or specialist word; it is never an automatic
 * correction or a reason to grade the answer wrong.
 */
export function markUnknownWordsForReview<T extends ReviewableReadingQuestion>(
  questions: T[],
  issues: ReadingIssue[],
): { questions: T[]; flags: UnknownWordReviewFlag[] } {
  const byQuestion = unknownWordsByQuestion(issues);
  const flags: UnknownWordReviewFlag[] = [];
  const reviewed = questions.map((question) => {
    const words = byQuestion.get(question.questionId);
    if (!words?.length) return question;
    const visibleWords = words.slice(0, 5).map((word) => `«${word}»`).join("، ");
    const additional = words.length > 5 ? ` و ${words.length - 5} واژهٔ دیگر` : "";
    const message = `واژه‌های ${visibleWords}${additional} در واژه‌نامهٔ تنظیم‌شدهٔ فارسی پیدا نشدند. ممکن است نام خاص، اصطلاح یا صورت کم‌کاربرد باشند؛ از روی معنا اصلاح یا غلط اعلام نشدند. رونوشت حفظ شده است؛ شکل حروف را در تصویر اصلی بررسی کنید.`;
    flags.push({ questionId: question.questionId, page: question.evidence.page ?? undefined, message });
    return {
      ...question,
      needsReview: true,
      flags: [...new Set([...question.flags, "ambiguous"])],
      rationale: `${question.rationale} ${message}`.trim(),
    };
  });
  return { questions: reviewed, flags };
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
    // `confirmed` means a past pad is close to this unknown string, not that the current
    // image says the candidate. It is only a review hint and never authorizes replacement.
    for (const candidate of unique) {
      const sibling = words.find((entry) => entry.word === candidate.word);
      candidate.confirmed = Boolean(sibling && sibling.distance <= 0.1);
    }
    issue.evidence = {
      shapeMatches: verdict.siblings.filter((sibling) => sibling.distance <= 0.1).length,
      previousReading: false,
      otherJob: false,
      visualConfirmation: false,
    };
    issue.candidates = unique;
    suggested += unique.length;
  }
  return { unknown: issues, suggested };
}

/**
 * Instructions for any optional language-only analysis. It explicitly says the image is absent;
 * language context may not be used as proof of what the handwriting says.
 */
export function buildReviewPrompt(reading: Array<{ id: string; text: string }>, issues: ReadingIssue[]): string {
  return [
    "این مرحله فقط متن خوانده‌شده را می‌بیند و تصویر دست‌خط در اختیارش نیست.",
    "پس شکل حروف و نقطه‌ها را نمی‌تواند راستی‌آزمایی کند؛ از روی معنای جمله هم واژه را اصلاح نکن.",
    "واژه‌نامه کامل نیست و نام خاص، اصطلاح، گویش یا واژهٔ کم‌کاربرد ممکن است در آن نباشد.",
    "هیچ جایگزینی را به‌عنوان رونویسی درست پیشنهاد نده. اگر احتمال خطا هست، واژهٔ فعلی باید با تصویر اصلی توسط معلم بررسی شود.",
    'پاسخ فقط JSON معتبر و بدون اصلاح: {"fixes":[]}',
    JSON.stringify({
      unknown: issues.map((issue) => ({ word: issue.word, where: issue.where, locations: issue.locations ?? [issue.where] })),
      reading: reading.map((part) => ({ id: part.id, text: part.text })),
    }),
  ].join("\n");
}

/**
 * Evidence that can justify a replacement.
 *
 * Dictionary membership, a matching shape elsewhere in the base, and a teacher's earlier reading
 * can all help a person review a word, but none proves what this page's ink says. Only direct
 * confirmation against the source image can authorize an automatic replacement.
 */
export type Evidence = {
  /** Word-by-word match against the pads in the base: how many siblings were closer than 0.10. */
  shapeMatches: number;
  /** The same word was read in this submission's previous full reading. */
  previousReading: boolean;
  /** The same word sits in another paid job from the same teacher on the same exam. */
  otherJob: boolean;
  /** A reviewer inspected this occurrence in the source image and confirmed the target letters. */
  visualConfirmation?: boolean;
};

/** Past readings and dictionary hints cannot confirm this page; visible ink can. */
export function isConfirmable(evidence: Evidence): boolean {
  return evidence.visualConfirmation === true;
}

export type ReadingFix = { from: string; to: string; confidence: "sure" | "unsure" | "it_is_a_word" };

/**
 * Decide what may be applied.
 *
 * A dictionary-valid replacement and a model's confidence are not enough. The exact occurrence
 * must also have been checked against its source image. Shape samples and reading history may help
 * rank a teacher's review, but are deliberately insufficient for automatic rewriting.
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
    // A text-only model cannot certify that an unfamiliar token is a real word *as written*.
    // Keep it unchanged, but only count it as visually confirmed when this occurrence was checked.
    const evidence = options.evidence ? options.evidence(from) : issue.evidence;
    if (fix.confidence === "it_is_a_word") {
      if (!evidence || !isConfirmable(evidence)) {
        rejected.push({ ...fix, reason: "درستیِ شکل نوشتاری با تصویر تأیید نشد؛ خوانش نیازمند بازبینی است" });
        continue;
      }
      kept.push({ from, to: from, confidence: "it_is_a_word" });
      continue;
    }
    if (!to) { rejected.push({ ...fix, reason: "واژهٔ جایگزین خالی است" }); continue; }
    if (from === to) { rejected.push({ ...fix, reason: "تغییری نداده" }); continue; }
    if (!hasWord(to)) { rejected.push({ ...fix, reason: `«${to}» در واژگان نیست` }); continue; }
    if (fix.confidence !== "sure") { rejected.push({ ...fix, reason: "مدل خودش مطمئن نبود، پس خوانش دست‌نخورده ماند" }); continue; }
    // Confidence, a word-list hit, shape samples elsewhere, and past readings are not proof
    // of what the current image says.
    if (!evidence || !isConfirmable(evidence)) {
      rejected.push({ ...fix, reason: "تصویر همین واژه تأیید نشده بود؛ پیشنهاد معنایی اعمال نشد" });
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
