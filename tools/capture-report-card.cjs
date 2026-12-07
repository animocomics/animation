/**
 * Captures the report card the app itself prints.
 *
 * The "چاپ کارنامه" button opens a new window whose whole document is built by
 * `printStudentReport` in `lib/export.ts`. That window counts as output of the product, not as
 * presentation markup, so it belongs in the deck next to the screens — and the only honest way to
 * photograph it is to open the app, click the button and photograph the window it produced.
 *
 *   BASE=http://127.0.0.1:3000 node tools/capture-report-card.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { chromium: browser } = require("playwright-core");
const { default: chromium } = require("@sparticuz/chromium");

const BASE = process.env.BASE || "http://127.0.0.1:6501";
const ACCOUNT = { username: process.env.SHOT_USER || "teacher", password: process.env.SHOT_PASSWORD || "123456789" };
const LIB_PATH = process.env.CHROME_LIB_PATH || "";
const OUT = path.join(__dirname, "..", "presentation", "screenshots");

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const instance = await browser.launch({
    executablePath: await chromium.executablePath(),
    args: chromium.args,
    headless: true,
    env: LIB_PATH ? { ...process.env, LD_LIBRARY_PATH: LIB_PATH } : process.env,
  });
  const context = await instance.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: "fa-IR", timezoneId: "Asia/Tehran" });
  const login = await context.request.post(`${BASE}/api/auth/login`, { data: ACCOUNT });
  if (!login.ok()) throw new Error(`login failed: ${login.status()}`);

  const page = await context.newPage();
  /* An approved sheet, so the card shows a final grade rather than a provisional one. */
  await page.goto(`${BASE}/review?exam=exam-mid-10a&submission=sub-4011206`, { waitUntil: "networkidle", timeout: 120000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1200);

  const [card] = await Promise.all([
    context.waitForEvent("page", { timeout: 60000 }),
    page.getByRole("button", { name: /چاپ کارنامه/ }).click(),
  ]);
  await card.waitForLoadState("load");
  await card.setViewportSize({ width: 900, height: 1200 });
  await card.evaluate(() => document.fonts.ready);
  await card.waitForTimeout(800);
  /* The printed document is shorter than the window; trim to its own height so the card does not
   * carry half a page of white below it. */
  const height = await card.evaluate(() => Math.ceil(document.body.scrollHeight + 24));
  await card.setViewportSize({ width: 900, height });
  /* The card prints itself on load; the headless print dialog is a no-op, but keep the frame stable. */
  const file = path.join(OUT, "12-report-card.png");
  await card.screenshot({ path: file });
  console.log(`12-report-card.png  ${Math.round(fs.statSync(file).size / 1024)} KB  ${await card.title()}`);

  await instance.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
