import { NextResponse } from "next/server";
import { AuthError, requireUser } from "@/lib/server/auth";
import { canReadImportJob, describeImportJob, getImportJob } from "@/lib/server/import-jobs";
import { isAdminRole } from "@/lib/server/teacher-safe-error";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * "How is the reading going?"
 *
 * This is the request the browser makes while the model works. It answers from memory
 * in microseconds, so the proxy in front of the app cannot time it out however long
 * the model takes. If the teacher's connection drops mid-poll, the next poll asks the
 * same question — the job kept running, because it was never tied to a connection.
 *
 * A missing job is not an error to hide: it means the process that owned it restarted
 * (or the id is wrong), and only a fresh read can produce a draft.
 */
export async function GET(_request: Request, context: { params: Promise<{ jobId: string }> }) {
  try {
    const user = await requireUser();
    // Teachers poll jobs from their workspace UI; administrators may retrieve the
    // scrubbed upstream diagnostic to investigate a failed import. The knowledge-only
    // account is not allowed to inspect workspace jobs.
    if (user.role !== "teacher" && !isAdminRole(user.role)) {
      throw new AuthError("این حساب به وضعیت خواندن برگه دسترسی ندارد.", 403);
    }
    const { jobId } = await context.params;
    const job = getImportJob(jobId);
    if (!job || !canReadImportJob(job, user.id, isAdminRole(user.role))) {
      // Use the same response for a missing or differently-owned ID so the endpoint does not
      // disclose whether another workspace has an active or completed grading result.
      return NextResponse.json(
        { error: "این خواندن روی سرور پیدا نشد؛ معمولاً یعنی سرور در این فاصله راه‌اندازی مجدد شده است. یک بار دیگر برگه را بفرستید.", code: "import-job-missing" },
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      describeImportJob(job, Date.now(), { includeDiagnostic: isAdminRole(user.role) }),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "وضعیت خواندن برگه معلوم نشد." }, { status });
  }
}
