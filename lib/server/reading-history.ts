/**
 * Previous readings, as evidence.
 *
 * The review pass has one difficult decision: a word that is not in the vocabulary is either a
 * misreading or a real word the list never learned. Shape alone cannot tell — Persian joins its
 * letters, so «ضمان» and «بیان» are the same blob — and a model asked to judge its own reading
 * with nothing else to go on will simply agree with itself.
 *
 * A previous reading is a different kind of witness. If this teacher's earlier sheet for this
 * exam, read in full, contains «ضمان» at the same question, then «ضمان» is a word this teacher
 * writes. That is evidence, and it is the kind a person would use.
 *
 * Scope is deliberately narrow: **the same teacher only**. A word seen in someone else's sheet
 * proves nothing about this one, and a form that borrowed it would be inventing readings from
 * another classroom. Both the SQL and the in-memory filter say so.
 */
import { normaliseWord } from "./lexicon";

export type ReadingRecord = {
  id: string;
  userId: string;
  jobId: string;
  submissionId: string | null;
  examId: string | null;
  words: string[];
  createdAt: string;
};

type Row = {
  id: string;
  user_id: string;
  job_id: string;
  submission_id: string | null;
  exam_id: string | null;
  words_json: string;
  created_at: string;
};

function toRecord(row: Row): ReadingRecord {
  let words: string[] = [];
  try {
    const parsed = JSON.parse(row.words_json) as unknown;
    if (Array.isArray(parsed)) words = parsed.map((word) => String(word)).filter(Boolean);
  } catch {
    words = [];
  }
  return {
    id: row.id,
    userId: row.user_id,
    jobId: row.job_id,
    submissionId: row.submission_id,
    examId: row.exam_id,
    words,
    createdAt: row.created_at,
  };
}

/** Distinct words, normalised, without empty entries. */
export function wordsOf(text: string): string[] {
  return Array.from(new Set(text.split(/[^\p{L}\p{N}]+/u).map(normaliseWord).filter(Boolean)));
}

export async function saveReading(input: {
  id: string;
  userId: string;
  jobId: string;
  submissionId?: string | null;
  examId?: string | null;
  words: string[];
  now?: Date;
}): Promise<void> {
  const db = (await import("./db")).getDb();
  db.prepare(
    "INSERT OR REPLACE INTO reading_history (id, user_id, job_id, submission_id, exam_id, words_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    input.id,
    input.userId,
    input.jobId,
    input.submissionId ?? null,
    input.examId ?? null,
    JSON.stringify(input.words.slice(0, 2000)),
    (input.now ?? new Date()).toISOString(),
  );
}

/** The newest readings from this user, most recent first. */
export async function recentReadings(userId: string, limit = 200): Promise<ReadingRecord[]> {
  const db = (await import("./db")).getDb();
  const rows = db
    .prepare("SELECT * FROM reading_history WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(userId, limit) as Row[];
  // Belt and braces: a query that changed must not leak another teacher's sheet into a review.
  return rows.map(toRecord).filter((record) => record.userId === userId);
}

/**
 * What the history says about these words.
 *
 * `previousReading` — this exact sheet (same submission) was read before, in full, and that
 * reading contains the word. The strongest form: the same pages, read twice, agreeing.
 *
 * `otherJob` — the same teacher wrote the word in another reading of the same exam. Weaker,
 * and reported as weaker, because two sheets are two pieces of paper.
 */
export async function historyEvidence(userId: string, submissionId: string | null, examId: string | null, words: string[]): Promise<Map<string, { previousReading: boolean; otherJob: boolean }>> {
  const wanted = new Set(words.map(normaliseWord));
  const out = new Map<string, { previousReading: boolean; otherJob: boolean }>();
  if (!wanted.size) return out;
  let readings: ReadingRecord[] = [];
  try {
    readings = await recentReadings(userId);
  } catch {
    // No storage yet is not an error: the review simply has no history to lean on.
    return out;
  }
  for (const record of readings) {
    if (record.userId !== userId) continue;
    const sameSubmission = Boolean(submissionId) && record.submissionId === submissionId;
    const sameExam = Boolean(examId) && record.examId === examId;
    if (!sameSubmission && !sameExam) continue;
    for (const word of record.words) {
      const key = normaliseWord(word);
      if (!wanted.has(key)) continue;
      const current = out.get(key) ?? { previousReading: false, otherJob: false };
      if (sameSubmission) current.previousReading = true;
      else current.otherJob = true;
      out.set(key, current);
    }
  }
  return out;
}
