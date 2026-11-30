import { NextResponse } from "next/server";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { wordEvidence } from "@/lib/server/handwriting-kb";
import { loadLexicon, normaliseWord } from "@/lib/server/lexicon";

export const runtime = "nodejs";

/**
 * What the base holds for one word: how many real writers wrote it, which pads, and whether
 * the word exists in the 100,907-word Persian list at all.
 *
 * This is the "show me what it actually did" request. Every example names a real corpus pad;
 * nothing here is generated, and an unknown word is reported as unknown rather than guessed.
 */
export async function GET(request: Request) {
  try {
    await requireWorkspaceUser();
    const raw = new URL(request.url).searchParams.get("word")?.trim() || "";
    if (!raw) return NextResponse.json({ error: "واژه را وارد کنید." }, { status: 400 });
    const word = normaliseWord(raw);
    const lexicon = loadLexicon();
    return NextResponse.json(
      {
        ...wordEvidence(word),
        query: raw,
        normalised: word,
        inLexicon: lexicon.words.has(word),
        lexiconSize: lexicon.words.size,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "خواندن نمونه‌ها ناموفق بود." }, { status });
  }
}
