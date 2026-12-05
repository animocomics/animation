import { NextResponse } from "next/server";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { agentState, runAgentRound } from "@/lib/server/kb-agent";
import { backgroundState, startBackground, stopBackground } from "@/lib/server/kb-background";
import { readAgentLog, storeStats, topWords } from "@/lib/server/handwriting-kb";

export const runtime = "nodejs";
/** A round is one model call plus a store write; it must not be cut off halfway. */
export const maxDuration = 120;

/**
 * The model as researcher, one round per request.
 *
 * POST runs a round and answers with what the model proposed, which proposals passed the
 * checks, and what each refused one was refused for. GET answers the counters and the audit
 * log without spending anything.
 *
 * It is a POST because it costs tokens and writes to the base. A GET that spends money is
 * the kind of endpoint a link preview can trigger by accident.
 */
export async function POST(request: Request) {
  try {
    await requireWorkspaceUser();
    // "در پس‌زمینه یاد بگیرد" is a switch, not a promise: without a start command the loop only
    // ever ran when someone pressed a button, which is the opposite of a background job.
    let action = "";
    try {
      const body = await request.json() as { action?: unknown };
      action = String(body?.action || "").trim();
    } catch {
      // No body is the historical "run one round now" call, and it keeps working.
    }
    if (action === "start-loop") return NextResponse.json({ ...startBackground(), background: backgroundState() }, { headers: { "Cache-Control": "no-store" } });
    if (action === "stop-loop") return NextResponse.json({ ...stopBackground(), background: backgroundState() }, { headers: { "Cache-Control": "no-store" } });
    const result = await runAgentRound();
    return NextResponse.json({ ...result, audit: readAgentLog(10) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 400;
    const message = error instanceof Error ? error.message : "دور مدل انجام نشد.";
    return NextResponse.json({ error: message, state: agentState(), audit: readAgentLog(10) }, { status });
  }
}

export async function GET() {
  try {
    await requireWorkspaceUser();
    return NextResponse.json(
      { state: agentState(), audit: readAgentLog(20), stats: storeStats(), topWords: topWords(6), background: backgroundState() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "خواندن وضعیت مدل ناموفق بود." }, { status });
  }
}
