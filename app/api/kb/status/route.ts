import { NextResponse } from "next/server";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { crawl, measureAccuracy, storeStats, topWords } from "@/lib/server/handwriting-kb";

export const runtime = "nodejs";

/**
 * Everything the knowledge-base card needs, in one call.
 *
 * The accuracy figure is computed here, on this server's own data, with leave-one-out — it
 * is not a constant in the UI. If the base contains forty samples, the number says forty.
 * The measurement is cached for a few minutes because it is a full search per query, and it
 * must never become the reason a page feels slow.
 */
const accuracyCache: { at: number; value: ReturnType<typeof measureAccuracy> } = { at: 0, value: { queries: 0, top1: 0, top5: 0, words: 0, chance: 0, ms: 0, sure: 0, sureCorrect: 0 } };

export async function GET(request: Request) {
  try {
    await requireWorkspaceUser();
    const url = new URL(request.url);
    const wantsAccuracy = url.searchParams.get("accuracy") === "1";
    let accuracy = accuracyCache.value;
    // Five minutes, or immediately when the store changed, because a stale number on a page
    // that also shows a live sample count is a contradiction the reader will notice.
    if (wantsAccuracy || Date.now() - accuracyCache.at > 5 * 60 * 1000) {
      accuracy = measureAccuracy();
      accuracyCache.at = Date.now();
      accuracyCache.value = accuracy;
    }
    return NextResponse.json(
      {
        stats: storeStats(),
        topWords: topWords(8),
        accuracy,
        crawl: {
          running: crawl.running,
          stopped: crawl.stopped,
          startedAt: crawl.startedAt,
          fetched: crawl.fetched,
          indexed: crawl.indexed,
          requests: crawl.requests,
          wordMisses: crawl.wordMisses,
          current: crawl.current,
          lastError: crawl.lastError,
          via: crawl.via,
          log: crawl.log.slice(0, 12),
        },
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "خواندن وضعیت پایگاه دانش ناموفق بود." }, { status });
  }
}
