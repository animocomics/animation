import { NextResponse } from "next/server";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { agentState, runAgentRound } from "@/lib/server/kb-agent";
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
export async function POST() {
  try {
    await requireWorkspaceUser();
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
      { state: agentState(), audit: readAgentLog(20), stats: storeStats(), topWords: topWords(6) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "خواندن وضعیت مدل ناموفق بود." }, { status });
  }
}
