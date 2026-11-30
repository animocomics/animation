import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { startCrawl, stopCrawl } from "@/lib/server/handwriting-kb";

export const runtime = "nodejs";
export const maxDuration = 300;

const schema = z.object({
  action: z.enum(["start", "stop"]),
  /**
   * Optional. Without it GitHub allows 60 requests an hour; with a free token, 5000. The
   * token is used for this crawl only and never written to the database or the workspace.
   */
  githubToken: z.string().trim().max(200).optional(),
  perFolder: z.number().int().min(5).max(60).optional(),
});

export async function POST(request: Request) {
  try {
    const user = await requireWorkspaceUser();
    if (user.role === "reviewer") return NextResponse.json({ error: "افزودن نمونه فقط از حساب معلم انجام می‌شود." }, { status: 403 });
    const input = schema.parse(await request.json());
    if (input.action === "stop") {
      stopCrawl();
      return NextResponse.json({ ok: true, running: false });
    }
    const result = await startCrawl({
      githubToken: input.githubToken || undefined,
      perFolder: input.perFolder,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof z.ZodError) return NextResponse.json({ error: "درخواست معتبر نیست." }, { status: 400 });
    const status = error instanceof AuthError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "شروع ریسرچ ناموفق بود." }, { status });
  }
}
