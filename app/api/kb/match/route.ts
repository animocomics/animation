import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthError, requireWorkspaceUser } from "@/lib/server/auth";
import { matchSignature, readSamples, SIGNATURE_SIZE } from "@/lib/server/handwriting-kb";

export const runtime = "nodejs";

const schema = z.object({
  /** Either an id already in the base, or a signature computed by the caller. */
  id: z.string().trim().max(200).optional(),
  sig: z.array(z.number()).length(SIGNATURE_SIZE * 2).optional(),
  aspect: z.number().positive().max(1000).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

/**
 * Search the whole base for the nearest shapes.
 *
 * This is arithmetic over stored numbers, so it costs nothing and can run on every request.
 * It answers "which real pads look like this", and it also reports whether the nearest one
 * came from the same writer — the honest self-check, because a matcher that cannot do that
 * on its own data is decoration.
 */
export async function POST(request: Request) {
  try {
    await requireWorkspaceUser();
    const input = schema.parse(await request.json());
    const samples = readSamples();
    if (!samples.length) return NextResponse.json({ error: "پایگاه هنوز خالی است؛ اول «تکمیل پایگاه» را بزنید." }, { status: 400 });

    let target = input.sig;
    let aspect = input.aspect ?? 1;
    let query = { word: "", writer: "", id: "" };
    if (!target && input.id) {
      const source = samples.find((sample) => sample.id === input.id);
      if (!source) return NextResponse.json({ error: "آن نمونه در پایگاه نیست." }, { status: 404 });
      target = source.sig;
      aspect = source.aspect;
      query = { word: source.word, writer: source.writer, id: source.id };
    }
    if (!target || !target.length) return NextResponse.json({ error: "شناسه یا امضای نمونه لازم است." }, { status: 400 });

    const result = matchSignature(target, aspect, { limit: input.limit ?? 10, excludeId: query.id || undefined });
    const nearest = result.matches[0] ?? null;
    return NextResponse.json({
      ...result,
      query,
      nearestSameWriter: query.writer && nearest ? nearest.writer === query.writer : null,
      sameWordCount: query.word ? result.matches.filter((match) => match.word === query.word).length : null,
      matches: result.matches.map((match) => ({ ...match, sameWriter: query.writer ? match.writer === query.writer : null })),
    });
  } catch (error) {
    if (error instanceof z.ZodError) return NextResponse.json({ error: "امضا معتبر نیست." }, { status: 400 });
    const status = error instanceof AuthError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : "تطبیق ناموفق بود." }, { status });
  }
}
