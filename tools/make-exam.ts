/**
 * Adds a draft exam to a teacher's workspace, for the pipeline tools.
 *
 * The importer resolves the exam inside the signed-in user's workspace, and a workspace that has
 * never been saved is an empty object that the API rightly refuses. The pipeline tools therefore need
 * one real exam, created through the product's own storage (`saveWorkspace`) rather than by POSTing
 * a hand-built JSON — which is how a tool ends up testing its own fixture instead of the product.
 *
 *   NOMREH_DATA_DIR=/tmp/nomreh-e2e npx tsx tools/make-exam.ts --user teacher --id exam-abc
 */
import { getDb } from "../lib/server/db";
import { loadWorkspace, saveWorkspace } from "../lib/server/workspace-store";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

async function main() {
  const dir = process.env.NOMREH_DATA_DIR || "";
  if (!dir.startsWith("/tmp")) throw new Error("NOMREH_DATA_DIR must be a throwaway /tmp directory.");
  const username = flag("user", "teacher");
  const id = flag("id", `exam-${Date.now().toString(36)}`);
  const user = getDb().prepare("SELECT id FROM users WHERE username = ?").get(username) as { id: string } | undefined;
  if (!user) throw new Error(`no account named ${username}; run tools/demo-data.ts first`);
  const stored = await loadWorkspace(user.id);
  /* A workspace that has never been saved is `null`, not an empty object — the first version of this
   * tool crashed on it. The defaults below are the same ones the client starts from; they are the
   * shape the schema requires, not invented content. */
  const data = stored.data ?? {
    exams: [],
    classes: [],
    settings: { provider: "openai", model: "", gradingMode: "balanced", reviewThreshold: 0.75, anonymize: false, requireApproval: true },
  };
  if ((data.exams || []).some((exam) => exam.id === id)) {
    console.log(id);
    return;
  }
  data.exams = [
    ...(data.exams || []),
    {
      id,
      title: "آزمون خوانده‌شده از برگه",
      subject: "فیزیک",
      classId: (data.classes?.[0] || {}).id,
      className: (data.classes?.[0] as { name?: string } | undefined)?.name || "گروه نمونه",
      date: new Date().toISOString().slice(0, 10),
      passScore: 10,
      duration: 90,
      status: "draft",
      questions: [],
      settings: { gradingMode: "balanced", reviewThreshold: 0.75, anonymize: false, requireApproval: true, instructions: "" },
      submissions: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ];
  await saveWorkspace(user.id, data, stored.revision);
  console.log(id);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
