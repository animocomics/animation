import { NextResponse } from "next/server";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { crawl, measureAccuracy, storeStats, topWords } from "@/lib/server/handwriting-kb";
import { backgroundState } from "@/lib/server/kb-background";
import { listLearned, SHEETS_TO_LEARN } from "@/lib/server/vocabulary";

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
        /*
         * The base's own vocabulary: words that are not in any dictionary but have been read
         * from real sheets. Counted separately from the dictionary on purpose — a teacher can
         * see what the base learned, and how much of it is still waiting for a second sheet.
         */
        vocabulary: (() => {
          const entries = listLearned();
          return {
            learned: entries.filter((entry) => entry.sheets >= SHEETS_TO_LEARN).length,
            waiting: entries.filter((entry) => entry.sheets < SHEETS_TO_LEARN).length,
            sheetsNeeded: SHEETS_TO_LEARN,
            recent: entries.filter((entry) => entry.sheets >= SHEETS_TO_LEARN).slice(0, 6).map((entry) => entry.word),
          };
        })(),
        topWords: topWords(8),
        // The loop that keeps learning on its own: rounds done, words accepted, and why it is idle
        // when it is. A page that shows learned words but not whether the loop is running invites
        // the reader to assume it is.
        background: backgroundState(),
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
