/**
 * Captures a store run on a machine that can reach the site but has nobody sitting at it.
 *
 * This is the variant that runs on a GitHub Actions runner (see
 * `.github/workflows/tasko-store-shots.yml`). It logs in with credentials from the environment,
 * walks a list of routes with a phone viewport and writes the same `run.json` that
 * `capture.cjs` writes, so `build.cjs` does not know or care which of the two produced the folder.
 *
 *   SHOT_USER=… SHOT_PASSWORD=… BASE=https://example.com \
 *     node tools/store-kit/capture-runner.cjs --profile tools/store-kit/profiles/tasko.json --out store-run
 *
 *   # the demo entry point needs no account at all:
 *   DEMO_PATH=/demo BASE=https://example.com \
 *     node tools/store-kit/capture-runner.cjs --profile tools/store-kit/profiles/tasko.json --out store-run
 *
 * Environment
 *   BASE             site root                      (default https://tasko.arounidea.com)
 *   SHOT_USER        username or e-mail            (empty → only public pages)
 *   SHOT_PASSWORD    password
 *   SHOT_LOGIN_PATH  path of the login form        (default /login)
 *   SHOT_ROUTES      comma-separated paths to photograph, in order
 *                    (default: a guess at a typical app; every route that fails is logged and skipped)
 *   SHOT_USER_FIELD  selector for the username     (default: first of e-mail/username/text inputs)
 *   SHOT_PASS_FIELD  selector for the password     (default input[type="password"])
 *   SHOT_SUBMIT      selector for the submit button
 *
 *   DEMO_PATH        a path that opens the product with sample data and no login (e.g. /demo).
 *                    When set, the run never signs anybody in: it opens DEMO_PATH, and then walks
 *                    the route list from inside the demo session — no credentials, no account.
 *   DEMO_LABEL       text of the button/link to press on the demo landing page (e.g. "ورود با داده
 *                    نمونه"); optional, most demo pages drop you straight into the data.
 *   DEMO_WAIT        extra settle time in ms after entering the demo (default 1200)
 *   DEMO_AUTO=1      the path is unknown: read the site's home page, look for a link that says
 *                    demo / دمو / نمایشی / مهمان / guest / try, and use the first one that opens.
 *                    Every candidate is printed, so the run reports what the site actually offers.
 *
 * Nothing here guesses a password and nothing here retries a login forever: a login that does not
 * leave the login page is reported once, with the page title it landed on, and the run continues
 * with the public pages.
 */
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./chromium.cjs");

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? fallback : argv[at + 1];
};

const BASE = (process.env.BASE || flag("url", "https://tasko.arounidea.com")).replace(/\/$/, "");
const OUT = path.resolve(flag("out", "store-run"));
const PROFILE_PATH = flag("profile", path.join(__dirname, "profiles", "tasko.json"));
const PROFILE = fs.existsSync(PROFILE_PATH) ? JSON.parse(fs.readFileSync(PROFILE_PATH, "utf8")) : {};
const TITLES = PROFILE.titles || [];

/* A profile may map paths to titles directly (`routes`). That is better than positional titles for
 * an unattended run, where the number of screens depends on what the site actually has. */
const ROUTE_TITLES = new Map((PROFILE.routes || []).map((entry) => [entry.path, entry]));

const DEMO_PATH = (process.env.DEMO_PATH || "").trim();
const DEMO_LABEL = (process.env.DEMO_LABEL || "").trim();
const DEMO_WAIT = Number(process.env.DEMO_WAIT || 1200);
const DEMO_AUTO = process.env.DEMO_AUTO === "1";

/* Words a site uses for "look around without an account". Persian first, because that is what the
 * target site speaks; the English ones are there for a mixed-language link. */
const DEMO_WORD = /(demo|دمو|نمایشی|مهمان|guest|try|experiment)/i;

const USER = process.env.SHOT_USER || "";
const PASSWORD = process.env.SHOT_PASSWORD || "";
const LOGIN_PATH = process.env.SHOT_LOGIN_PATH || "/login";
const USER_FIELD = process.env.SHOT_USER_FIELD || 'input[type="email"], input[name="email"], input[name="username"], input[type="text"]';
const PASS_FIELD = process.env.SHOT_PASS_FIELD || 'input[type="password"]';
const SUBMIT = process.env.SHOT_SUBMIT || 'button[type="submit"], button.login-submit';

/* Without a route list, try the pages almost every workspace app has. A 404 or a redirect back to
 * the login form costs one line in the log and nothing else. */
const DEFAULT_ROUTES = ["/", "/dashboard", "/requests", "/services", "/notifications", "/profile", "/settings"];

const PROFILE_ROUTES = (PROFILE.routes || []).map((entry) => entry.path);
const ROUTES = (process.env.SHOT_ROUTES || (PROFILE_ROUTES.length ? PROFILE_ROUTES : DEFAULT_ROUTES).join(","))
  .split(",")
  .map((route) => route.trim())
  .filter(Boolean);

const VIEWPORT = { width: 412, height: 915 };
const SCALE = 2;

function titleFor(index, route) {
  const named = ROUTE_TITLES.get(route);
  if (named && named.title) return { title: named.title, body: named.body || "", route };
  const pair = TITLES[index] || [`صفحهٔ ${index + 1}`, ""];
  return { title: pair[0], body: pair[1], route };
}

/* Reads the home page and returns the links that look like a demo entrance. Reading the page is the
 * whole point: guessing a path ("/demo") fails on most products, reading the site never does. */
async function findDemoLinks(page, base) {
  await page.goto(base, { waitUntil: "networkidle", timeout: 60000 }).catch(() => {});
  return page
    .evaluate((pattern) => {
      const re = new RegExp(pattern, "i");
      return [...document.querySelectorAll("a[href], button")]
        .map((node) => {
          const text = (node.innerText || node.getAttribute("aria-label") || "").trim();
          const href = node.getAttribute("href") || "";
          return { text, href: href ? new URL(href, location.href).href : "" };
        })
        .filter((item) => (item.href && re.test(item.href)) || (item.text && re.test(item.text)))
        .slice(0, 8);
    }, DEMO_WORD.source)
    .catch(() => []);
}

(async () => {
  fs.mkdirSync(path.join(OUT, "raw"), { recursive: true });
  const { instance, label } = await launch();
  console.log(`browser: ${label}`);
  console.log(`site:    ${BASE}`);

  const context = await instance.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: SCALE,
    locale: "fa-IR",
    timezoneId: "Asia/Tehran",
    colorScheme: "light",
    isMobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  });
  const page = await context.newPage();

  const shots = [];
  async function capture(name, meta) {
    await page.evaluate(() => document.fonts.ready).catch(() => {});
    await page.waitForTimeout(700);
    const file = path.join(OUT, "raw", `${String(shots.length).padStart(2, "0")}-${name}.png`);
    await page.screenshot({ path: file });
    shots.push({
      file: `raw/${path.basename(file)}`,
      url: page.url(),
      route: meta.route,
      title: meta.title,
      body: meta.body,
      viewport: VIEWPORT,
      scale: SCALE,
    });
    console.log(`  ${path.basename(file)}  ${meta.title}  ${page.url()}`);
  }

  /* 0 — the demo entrance. A demo route drops you into the product with sample data and no account,
   * which is the cleanest way to photograph it: nothing in the pictures depends on a real person's
   * data, and nobody has to hand over a password. */
  let demoReady = false;
  let demoPath = DEMO_PATH;
  let demoCandidates = [];

  if (!demoPath && DEMO_AUTO) {
    await page.goto(BASE, { waitUntil: "networkidle", timeout: 60000 }).catch(() => {});
    demoCandidates = await findDemoLinks(page, BASE);
    console.log(`demo: ${demoCandidates.length} candidate link(s) on the home page`);
    for (const candidate of demoCandidates) console.log(`  · “${candidate.text}” → ${candidate.href || "(button)"}`);
    const first = demoCandidates.find((candidate) => candidate.href);
    if (first) {
      const url = new URL(first.href);
      demoPath = url.origin === new URL(BASE).origin ? url.pathname : first.href;
      /* The entry may be a button on the page rather than a link; keep its text so the demo block
       * knows what to press. */
      if (!DEMO_LABEL) process.env.DEMO_PRESS = first.text;
      console.log(`demo: using ${demoPath}`);
    } else {
      console.log("demo: no demo link found — falling back to the login form");
    }
  }

  if (demoPath) {
    const demoUrl = demoPath.startsWith("http") ? demoPath : `${BASE}${demoPath}`;
    const response = await page.goto(demoUrl, { waitUntil: "networkidle", timeout: 60000 }).catch(() => null);
    const status = response ? response.status() : 0;
    if (!response || status >= 400) {
      console.log(`demo: ${demoPath} did not load (${status || "no response"}) — falling back to the login form`);
    } else {
      await page.evaluate(() => document.fonts.ready).catch(() => {});
      const label = DEMO_LABEL || process.env.DEMO_PRESS || "";
      if (label) {
        const pressed = await page
          .getByRole("button", { name: DEMO_LABEL })
          .or(page.getByRole("link", { name: DEMO_LABEL }))
          .first()
          .click({ timeout: 15000 })
          .then(() => true)
          .catch(() => false);
        console.log(`demo: entry button “${label}” ${pressed ? "pressed" : "not found"}`);
        if (pressed) await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
      }
      await page.waitForTimeout(DEMO_WAIT);
      demoReady = !new URL(page.url()).pathname.startsWith(LOGIN_PATH);
      console.log(`demo: ${demoReady ? "opened" : "bounced to the login form"} — ${page.url()} · title “${await page.title()}”`);
    }
  }

  /* 1 — the login form. With a demo there is nothing to log in to, so the first picture is whatever
   * the demo opened on; otherwise it is the login screen itself, which needs no credentials. */
  if (!demoReady) {
    const loginUrl = `${BASE}${LOGIN_PATH}`;
    const loginResponse = await page.goto(loginUrl, { waitUntil: "networkidle", timeout: 60000 }).catch(() => null);
    const loginOk = Boolean(loginResponse && loginResponse.status() < 400);
    if (loginOk) {
      await capture("login", titleFor(0, LOGIN_PATH));
    } else {
      console.log(`- ${LOGIN_PATH} did not load (${loginResponse ? loginResponse.status() : "no response"})`);
    }
  }

  /* 2 — sign in, if credentials were supplied and there is no demo. */
  let signedIn = demoReady;
  if (!demoReady && USER && PASSWORD) {
    const loginUrl = `${BASE}${LOGIN_PATH}`;
    await page.goto(loginUrl, { waitUntil: "networkidle", timeout: 60000 }).catch(() => {});
    const filledUser = await page.fill(USER_FIELD, USER).then(() => true).catch(() => false);
    const filledPass = await page.fill(PASS_FIELD, PASSWORD).then(() => true).catch(() => false);
    console.log(`login: username field ${filledUser ? "found" : "NOT found"}, password field ${filledPass ? "found" : "NOT found"}`);
    if (filledUser && filledPass) {
      /* Wait for the navigation the click causes, not for "network idle" — that fires immediately
       * on a form that has not started loading its next page yet, and the run would then think the
       * login failed while the browser is still signing in. */
      await Promise.all([
        page.waitForURL((url) => !url.pathname.startsWith(LOGIN_PATH), { timeout: 30000 }).catch(() => {}),
        page.click(SUBMIT).catch(() => {}),
      ]);
      await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
      signedIn = !new URL(page.url()).pathname.startsWith(LOGIN_PATH);
      console.log(`login: ${signedIn ? "ok" : `stayed on ${new URL(page.url()).pathname}`} — page title “${await page.title()}”`);
    }
  } else if (!demoReady && (!USER || !PASSWORD)) {
    console.log("login: no credentials in SHOT_USER / SHOT_PASSWORD — capturing public pages only");
  }

  /* 3 — the app. Routes are only worth walking when the session exists; otherwise they all bounce
   * back to the form and produce identical pictures. */
  if (signedIn) {
    /* A demo run starts from the demo entrance, so the root is one of the routes rather than a
     * fixed first stop; a signed-in run always starts at the root. */
    const order = demoReady ? ROUTES : ["/", ...ROUTES.filter((route) => route !== "/" && route !== LOGIN_PATH)];
    const seen = new Set();
    if (demoReady) seen.add(new URL(page.url()).pathname);
    for (const route of order) {
      const response = await page.goto(`${BASE}${route}`, { waitUntil: "networkidle", timeout: 60000 }).catch(() => null);
      const status = response ? response.status() : 0;
      const landed = new URL(page.url()).pathname;
      if (!response || status >= 400 || landed.startsWith(LOGIN_PATH) || seen.has(landed)) {
        if (response && status < 400) console.log(`- ${route} skipped (lands on ${landed})`);
        else console.log(`- ${route} skipped (${status || "no response"})`);
        continue;
      }
      seen.add(landed);
      const name = landed === "/" ? "home" : landed.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
      await capture(name || "page", titleFor(shots.length, landed));
    }
  }

  fs.writeFileSync(
    path.join(OUT, "run.json"),
    JSON.stringify(
      {
        app: new URL(BASE).host,
        capturedAt: new Date().toISOString(),
        viewport: VIEWPORT,
        scale: SCALE,
        demo: demoReady ? demoPath : null,
        demoCandidates,
        signedIn,
        shots,
      },
      null,
      2,
    ),
  );
  console.log(`\n${shots.length} capture(s) + run.json in ${OUT}`);

  await context.close();
  await instance.close();
  if (!shots.length) {
    console.error("nothing was captured — the site answered nothing, or every page needed a session");
    process.exit(2);
  }
})().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
