import { NextResponse } from "next/server";

/**
 * One URL that answers "is the application the thing serving this domain?".
 *
 * A Plesk subdomain shows three very different failures with the same face — a default page or a
 * 404 — and telling them apart from the outside needs a request that only this application can
 * answer:
 *
 *   /health returns 200 with this JSON   → the Node app is serving; look elsewhere.
 *   a Plesk default page                      → nginx is serving the directory and the application
 *                                               was never started (startup file, application root,
 *                                               or the Node.js handler being off).
 *   a 404 or 502 from nginx                   → the application started but nginx cannot reach it
 *                                               (Passenger error), so read the app log.
 *
 * It is deliberately unauthenticated and says nothing about the installation beyond whether the
 * process is up: no version of the code, no paths, no configuration.
 */
export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json(
    { application: "nomreh", status: "ok" },
    { headers: { "Cache-Control": "no-store" } },
  );
}
