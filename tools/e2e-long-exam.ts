/**
 * Gives one seeded exam a long question set, so the split planner can be exercised end to end.
 *
 * It goes through `saveWorkspace`, the same writer the product uses, so the server sees a workspace
 * it would accept from the teacher's own screen. Only used against a throwaway data directory.
 *
 *   NOMREH_DATA_DIR=/tmp/nomreh-e2e npx tsx tools/e2e-long-exam.ts [questionCount]
 */
import { DatabaseSync } from "node:sqlite";
import { saveWorkspace } from "../lib/server/workspace-store";

async function main() {
  const count = Number(process.argv[2] || 9);
  const dir = process.env.NOMREH_DATA_DIR || "";
  if (!dir || !dir.startsWith("/tmp")) throw new Error("NOMREH_DATA_DIR must point at a throwaway /tmp directory.");
  const db = new DatabaseSync(`${dir}/nomreh.db`);
  const row = db.prepare("select user_id, data_json from workspaces").get() as { user_id: string; data_json: string } | undefined;
  if (!row) throw new Error("no workspace in that data directory; run tools/demo-data.ts first");
  const data = JSON.parse(row.data_json);
  const exam = data.exams.find((item: { id: string }) => item.id === "exam-mid-10a");
  if (!exam) throw new Error("exam-mid-10a not found");
  exam.title = `آزمون جامع ${count} سؤالی`;
  exam.questions = Array.from({ length: count }, (_, index) => ({
    id: `bq${index + 1}`,
    number: index + 1,
    type: "short_answer",
    prompt: `پرسش ${index + 1}: پاسخ کوتاه بنویسید.`,
    maxScore: index % 3 === 0 ? 2 : 1,
    answer: "",
    options: [],
    acceptedAnswers: [],
    partialCredit: false,
    errorCarriedForward: false,
    rubric: [{ id: `bc${index + 1}`, label: "درستی", description: "", points: index % 3 === 0 ? 2 : 1 }],
  }));
  exam.questionsNeedReview = false;
  exam.passScore = 0;
  exam.settings.reviewThreshold = 0.5;
  await saveWorkspace(row.user_id, data);
  console.log(`exam-mid-10a now has ${count} questions`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
