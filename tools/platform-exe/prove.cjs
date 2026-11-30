"use strict";
/**
 * Prove the executable is the platform.
 *
 * A .exe that merely starts proves nothing: the failure this guards against is a file that
 * launches, shows a page, and has no grading, no knowledge base, no styles. So it logs in as
 * the seeded teacher *and* the admin, opens the pages behind the login, reads the knowledge
 * base API, and checks the stylesheet the page asks for actually exists.
 *
 * Usage: node prove.cjs [path-to-exe]
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const exe = process.argv[2] || path.join(__dirname, "dist", "nomreh-platform.exe");
const port = Number(process.env.PROVE_PORT || 4873);
const base = `http://127.0.0.1:${port}`;
const failures = [];
const checks = [];

function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  if (!ok) failures.push(name + (detail ? " — " + detail : ""));
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
}

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { timeout: 20000, ...options }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    if (options.body) req.write(options.body);
    req.end();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntilUp(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const res = await request(`${base}/login`);
      if (res.status < 500) return true;
    } catch {
      // not listening yet
    }
    await sleep(500);
  }
  return false;
}

async function login(username, password) {
  const res = await request(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const cookie = (res.headers["set-cookie"] || []).map((entry) => entry.split(";")[0]).join("; ");
  return { res, cookie };
}

async function main() {
  if (!fs.existsSync(exe)) throw new Error("no executable at " + exe);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-proof-"));
  const child = spawn(exe, [], {
    env: { ...process.env, NOMREH_HOME: home, NOMREH_PORT: String(port), NOMREH_NO_BROWSER: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  try {
    check("starts and answers", await waitUntilUp(180000), `port ${port}`);

    const teacher = await login("knowledge", "123456789");
    check("teacher logs in", teacher.res.status === 200, `HTTP ${teacher.res.status}`);

    const home_ = await request(`${base}/`, { headers: { cookie: teacher.cookie } });
    check("dashboard renders", home_.status === 200 && home_.body.includes("نمره"), `HTTP ${home_.status}, ${home_.body.length} bytes`);

    const knowledge = await request(`${base}/knowledge`, { headers: { cookie: teacher.cookie } });
    check("knowledge page renders", knowledge.status === 200 && knowledge.body.includes("پایگاه دانش دستخط"), `HTTP ${knowledge.status}`);

    const css = (knowledge.body.match(/\/_next\/static\/css\/[a-z0-9]+\.css/) || [])[0];
    const asset = css ? await request(`${base}${css}`) : { status: 0, body: "" };
    check("stylesheets shipped", asset.status === 200 && asset.body.length > 1000, `${css} → HTTP ${asset.status}, ${asset.body.length} bytes`);

    const status = await request(`${base}/api/kb/status`, { headers: { cookie: teacher.cookie } });
    let parsed = null;
    try { parsed = JSON.parse(status.body); } catch { /* reported below */ }
    check("knowledge base API answers", status.status === 200 && parsed && typeof parsed.stats === "object", `HTTP ${status.status}`);

    // The vocabulary travels inside the file; if it did not, every reading would be reported
    // as unknown. «ضمان» is the operator's own ground-truth word, so it is the word asked for.
    const evidence = await request(`${base}/api/kb/evidence?word=${encodeURIComponent("ضمان")}`, { headers: { cookie: teacher.cookie } });
    let evidenceJson = null;
    try { evidenceJson = JSON.parse(evidence.body); } catch { /* reported below */ }
    check(
      "the 100,807-word vocabulary shipped inside the file",
      evidence.status === 200 && evidenceJson?.inLexicon === true && Number(evidenceJson?.lexiconSize) > 100000,
      `inLexicon=${evidenceJson?.inLexicon}, lexiconSize=${evidenceJson?.lexiconSize}`,
    );

    // The review pass is the point of this release: prove the running file has it, not a build
    // that predates it.
    check(
      "the base's learned vocabulary is present",
      status.status === 200 && parsed?.vocabulary !== undefined && typeof parsed.vocabulary.sheetsNeeded === "number",
      `vocabulary=${JSON.stringify(parsed?.vocabulary ?? null).slice(0, 80)}`,
    );

    const agent = await request(`${base}/api/kb/agent`, { headers: { cookie: teacher.cookie } });
    check("research agent is present", agent.status === 200 && agent.body.includes("rounds"), `HTTP ${agent.status}`);

    const examNew = await request(`${base}/exams/new`, { headers: { cookie: teacher.cookie } });
    check("new exam page renders", examNew.status === 200, `HTTP ${examNew.status}`);

    const admin = await login("admin", "Admin@1405");
    const adminPage = await request(`${base}/admin`, { headers: { cookie: admin.cookie } });
    check("admin logs in and opens /admin", admin.res.status === 200 && adminPage.status === 200, `HTTP ${admin.res.status}/${adminPage.status}`);

    const upload = await request(`${base}/api/grade`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: teacher.cookie },
      body: JSON.stringify({}),
    });
    check("grading endpoint is wired", upload.status === 400 || upload.status === 422, `HTTP ${upload.status} for an empty body`);
  } finally {
    child.kill("SIGKILL");
    await sleep(300);
    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log(`\n  ${checks.length - failures.length}/${checks.length} checks passed`);
  if (failures.length) {
    console.error("  failed: " + failures.join(" | "));
    const tail = output.split("\n").slice(-20).join("\n");
    console.error("  last output:\n" + tail);
    process.exit(1);
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
