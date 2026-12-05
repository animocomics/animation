/**
 * Application startup.
 *
 * There is deliberately nothing to resume here. The launcher used to start a
 * V2Ray client at boot so the AI route survived a restart; that client is gone,
 * so a restart now only has to start the web server.
 *
 * The handwriting base is the one exception, and it is opt-in: with
 * `NOMREH_KB_AUTO=1` the crawl starts with the server and resumes after a restart, which is
 * what "the base keeps expanding by itself" has to mean on a host nobody is watching. It is
 * off by default so a fresh install does not start making outbound requests on its own.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NOMREH_KB_AUTO !== "1") return;
  try {
    const { startCrawl, crawl } = await import("./lib/server/handwriting-kb");
    if (!crawl.running) await startCrawl({ pauseSeconds: 120 });
    /*
     * And the labelling loop, which is what turns fetched images into words. Starting only the crawl
     * was half the job: the crawl fills the store with unlabeled samples, and the loop that names
     * them then waits for someone to open a panel and press a button. On a host nobody is watching —
     * which is the whole point of this feature — that button is never pressed.
     */
    const { startBackground } = await import("./lib/server/kb-background");
    startBackground();
  } catch {
    // A base that cannot start is not a reason for the grading app to fail to boot.
  }
}
