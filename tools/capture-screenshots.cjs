/**
 * Takes real screenshots of a running Nomreh instance.
 *
 * "Real" is the point: this drives a headless Chromium against the actual application, logged in as
 * the sample teacher, so every pixel in the output was rendered by the product's own components with
 * the sample data seeded by `tools/demo-data.ts`. Nothing here draws a card or writes a number.
 *
 *   node tools/capture-screenshots.cjs            # expects http://127.0.0.1:6501
 *   BASE=http://127.0.0.1:6501 node tools/capture-screenshots.cjs
 *
 * Chromium comes from @sparticuz/chromium, because Playwright's own download is blocked in this
 * sandbox; both are dev-only tools and are not part of the application's dependencies.
 *
 * This sandbox also lacks the NSS/NSPR system libraries Chromium links against. `tools/nss-stub`
 * builds three tiny stand-ins that satisfy the loader, and `CHROME_LIB_PATH` points the browser at
 * them. Neither is needed on a normal desktop — pass nothing and the browser uses its own.
 */
const fs = require("node:fs");
const path = require("node:path");
const { chromium: browser } = require("playwright-core");
const { default: chromium } = require("@sparticuz/chromium");

const BASE = process.env.BASE || "http://127.0.0.1:6501";
const OUT = path.join(__dirname, "..", "presentation", "screenshots");
const ACCOUNT = { username: process.env.SHOT_USER || "teacher", password: process.env.SHOT_PASSWORD || "123456789" };
const LIB_PATH = process.env.CHROME_LIB_PATH || "";
const browserEnv = LIB_PATH ? { ...process.env, LD_LIBRARY_PATH: LIB_PATH } : process.env;

/* The login button carries no explicit type: it is a submit button by form position only, so
 * `button[type="submit"]` matches nothing. Target the class the component actually renders. */
const SUBMIT = "button.login-submit";

/* 1440×900 at 2× reads well on a projector and in a printed deck. */
const VIEWPORT = { width: 1440, height: 900 };

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const executablePath = await chromium.executablePath();
  const instance = await browser.launch({
    executablePath,
    args: [...chromium.args, "--font-render-hinting=none"],
    headless: true,
    env: browserEnv,
  });

  const context = await instance.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 2,
    locale: "fa-IR",
    timezoneId: "Asia/Tehran",
    colorScheme: "light",
  });

  const page = await context.newPage();
  const problems = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text().slice(0, 200)}`);
  });
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message.slice(0, 200)}`));

  async function shot(name, { url, waitFor, fullPage = false, scrollTo = 0 }) {
    await page.goto(`${BASE}${url}`, { waitUntil: "networkidle", timeout: 120000 });
    if (waitFor) await page.waitForSelector(waitFor, { timeout: 60000 }).catch(() => {});
    // Let web fonts finish and any layout shift settle before the frame is taken.
    await page.evaluate(() => document.fonts.ready);
    /* The workspace shell scrolls its own content pane rather than the window, so a page that
     * remounted after navigation could otherwise be photographed part-way down. */
    await page.evaluate((top) => {
      document.querySelector(".page-content")?.scrollTo({ top });
      window.scrollTo({ top });
    }, scrollTo);
    await page.waitForTimeout(900);
    const file = path.join(OUT, `${name}.png`);
    await page.screenshot({ path: file, fullPage });
    const { width, height } = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }));
    console.log(`${name}.png  ${Math.round(fs.statSync(file).size / 1024)} KB  (page ${width}×${height})`);
    return file;
  }

  /* Login first: every other page requires the session. The form itself is the first frame of the
   * story, so it is photographed before the credentials are typed. */
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
  const loginFile = path.join(OUT, "00-login.png");
  await page.screenshot({ path: loginFile });
  console.log(`00-login.png  ${Math.round(fs.statSync(loginFile).size / 1024)} KB`);
  await page.fill('input[name="username"]', ACCOUNT.username);
  await page.fill('input[name="password"]', ACCOUNT.password);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 60000 }),
    page.click(SUBMIT),
  ]);
  await page.waitForLoadState("networkidle");
  console.log(`logged in as ${ACCOUNT.username} → ${page.url()}`);

  await shot("01-dashboard", { url: "/", waitFor: "main" });
  await shot("02-exams", { url: "/exams", waitFor: "main" });
  await shot("03-exam-detail", { url: "/exams/exam-mid-10a", waitFor: "main" });
  await shot("04-review", { url: "/review", waitFor: "main" });
  await shot("05-reports", { url: "/reports", waitFor: "main" });

  /* The grading wizard, as a teacher meets it: step one of four. */
  await shot("06-grading-wizard", { url: "/grading", waitFor: "form, main" });

  /*
   * The rest of the wizard is where the work actually happens — the rubric, the paper upload and
   * the run that turns papers into drafts. Opening the seeded exam at a given step is the same
   * route the app itself uses when a teacher comes back to finish an exam.
   */
  await shot("09-wizard-questions", { url: "/grading?exam=exam-mid-10a&step=2", waitFor: "main" });
  await shot("10-wizard-upload", { url: "/grading?exam=exam-mid-10a&step=3", waitFor: "main" });
  /* The same step, scrolled to the list of papers, so the deck also shows what a filled upload
   * looks like: one card per student, with file name, size and the pages attached. */
  await shot("10b-upload-list", { url: "/grading?exam=exam-mid-10a&step=3", waitFor: "main", scrollTo: 330 });
  await shot("11-wizard-run", { url: "/grading?exam=exam-mid-10a&step=4", waitFor: "main" });

  /* Classes, which is where a presentation usually begins. */
  await shot("07-classes", { url: "/classes", waitFor: "main" });

  /* The remaining sections of the workspace, so the deck can cover all of them. */
  await shot("13-knowledge", { url: "/knowledge", waitFor: "main" });
  await shot("14-settings", { url: "/settings", waitFor: "main" });

  /*
   * The admin panel needs an admin session. It is captured in its own context so the teacher's session
   * is not replaced halfway through the set.
   */
  const adminContext = await context.browser().newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 2,
    locale: "fa-IR",
    timezoneId: "Asia/Tehran",
    colorScheme: "light",
  });
  const adminPage = await adminContext.newPage();
  await adminPage.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await adminPage.fill('input[name="username"]', process.env.SHOT_ADMIN || "admin");
  await adminPage.fill('input[name="password"]', process.env.SHOT_ADMIN_PASSWORD || ACCOUNT.password);
  await Promise.all([
    adminPage.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 60000 }),
    adminPage.click(SUBMIT),
  ]);
  await adminPage.waitForLoadState("networkidle");
  await adminPage.goto(`${BASE}/admin`, { waitUntil: "networkidle", timeout: 120000 });
  await adminPage.evaluate(() => document.fonts.ready);
  await adminPage.waitForTimeout(700);
  const adminFile = path.join(OUT, "08-admin.png");
  await adminPage.screenshot({ path: adminFile });
  console.log(`08-admin.png  ${Math.round(fs.statSync(adminFile).size / 1024)} KB`);

  if (problems.length) {
    console.log(`\n${problems.length} browser error(s):`);
    for (const problem of [...new Set(problems)].slice(0, 12)) console.log(`  ${problem}`);
  }

  await instance.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
