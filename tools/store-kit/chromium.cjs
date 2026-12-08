/**
 * Finds a Chromium that this machine can actually start, and starts it.
 *
 * Playwright's own browser download is not available everywhere (mirrors get blocked, containers
 * ship without the shared libraries a browser needs), so this tries them in order and reports what
 * it found instead of failing with a stack trace:
 *
 *   1. `playwright-core` / `playwright` — the normal case, uses whatever browser they installed
 *   2. `@sparticuz/chromium` — a Chromium build that unpacks itself from an npm package
 *
 * `CHROME_LIB_PATH` is passed through to the browser's own environment. On a stripped-down Linux box
 * the browser cannot see missing NSS/NSPR libraries unless that path is set *inside* the launch
 * options, not only in the shell.
 */
const path = require("node:path");

const LIB_PATH = process.env.CHROME_LIB_PATH || "";


async function launch() {
  const env = LIB_PATH ? { ...process.env, LD_LIBRARY_PATH: LIB_PATH } : process.env;
  const candidates = [];

  for (const name of ["playwright-core", "playwright"]) {
    try {
      const { chromium } = require(name);
      candidates.push({ name, chromium, sparticuz: false });
    } catch {}
  }

  let sparticuz = null;
  try {
    sparticuz = require("@sparticuz/chromium").default;
  } catch {}

  const attempt = [];
  for (const candidate of candidates) {
    try {
      attempt.push({ label: candidate.name, path: candidate.chromium.executablePath() });
    } catch (error) {
      attempt.push({ label: candidate.name, error: error.message.split("\n")[0] });
    }
  }

  for (const entry of attempt) {
    const candidate = candidates.find((item) => item.name === entry.label);
    if (!entry.path) continue;
    try {
      return { instance: await candidate.chromium.launch({ executablePath: entry.path, headless: true, env }), label: candidate.name };
    } catch (error) {
      console.warn(`! ${entry.label} could not start: ${error.message.split("\n")[0]}`);
    }
  }

  if (sparticuz) {
    const executablePath = await sparticuz.executablePath();
    try {
      const { chromium } = require("playwright-core");
      return { instance: await chromium.launch({ executablePath, args: sparticuz.args, headless: true, env }), label: "@sparticuz/chromium" };
    } catch (error) {
      console.warn(`! @sparticuz/chromium could not start: ${error.message.split("\n")[0]}`);
    }
  }

  throw new Error(
    [
      "No usable Chromium.",
      ...attempt.map((entry) => `  ${entry.label}: ${entry.path || entry.error}`),
      "Fix it with one of:",
      "  npx playwright install chromium      # downloads a browser, needs no npm package",
      "  npm i --no-save playwright",
    ].join("\n"),
  );
}

module.exports = { launch };
