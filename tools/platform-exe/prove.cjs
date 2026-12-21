"use strict";
/**
 * Prove the executable is the platform.
 *
 * A .exe that merely starts proves nothing: the failure this guards against is a file that
 * launches, shows a page, and has no grading, no knowledge base, no styles. So it logs in as
 * each of the three seeded roles, uploads a two-page typed/image-only PDF, proves both authenticated
 * page previews are real rendered JPEGs, opens only permitted pages/APIs, verifies the no-JavaScript
 * form redirects, and checks that the stylesheet the knowledge page asks for actually exists.
 *
 * Usage: node prove.cjs [path-to-exe]
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");
const { PDFDocument, StandardFonts } = require("pdf-lib");
const { createCanvas, loadImage } = require("@napi-rs/canvas");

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
      res.on("end", () => {
        const buffer = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body: buffer.toString("utf8"), buffer });
      });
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
  let user = null;
  try { user = JSON.parse(res.body).user || null; } catch { /* reported by the role check */ }
  return { res, cookie, user };
}

async function loginForm(username, password) {
  return request(`${base}/api/auth/login/form`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password, next: "/classes" }).toString(),
  });
}

function multipart(fields, boundary) {
  const body = fields.map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
  ).join("") + `--${boundary}--\r\n`;
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function multipartPdf(id, pdf, boundary) {
  const chunks = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="id"\r\n\r\n${id}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="pdf-proof.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    pdf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function makePdfProof() {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  const typedPage = document.addPage([612, 792]);
  typedPage.drawText("PDF typed page proof", { x: 72, y: 700, size: 24, font });

  // A true image-only page exercises the same raster path used for scanned exam sheets.
  const canvas = createCanvas(900, 420);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#111";
  context.font = "bold 34px sans-serif";
  context.fillText("Scanned PDF image page", 42, 105);
  context.fillRect(42, 150, 760, 7);
  const image = await document.embedJpg(canvas.toBuffer("image/jpeg", 90));
  const scanPage = document.addPage([612, 792]);
  scanPage.drawImage(image, { x: 60, y: 390, width: 500, height: 233 });
  return Buffer.from(await document.save());
}

async function main() {
  if (!fs.existsSync(exe)) throw new Error("no executable at " + exe);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-proof-"));
  // Simulate an EXE update where the old app was already unpacked under the same semantic
  // version. The previous launcher trusted `.complete` and silently ran this stale server.js.
  // The new launcher must select the embedded-payload fingerprint and leave this trap unused.
  const staleApp = path.join(home, "app-1.0.2");
  fs.mkdirSync(staleApp, { recursive: true });
  fs.writeFileSync(path.join(staleApp, ".complete"), new Date(0).toISOString());
  fs.writeFileSync(path.join(staleApp, "server.js"), 'throw new Error("stale same-version app was reused");\n');
  const child = spawn(exe, [], {
    env: { ...process.env, NOMREH_HOME: home, NOMREH_PORT: String(port), NOMREH_NO_BROWSER: "1", NOMREH_PDF_RENDER_ENGINE: "pdfium" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  try {
    check("starts and answers", await waitUntilUp(180000), `port ${port}`);
    const extracted = fs.readdirSync(home).filter((name) => /^app-1\.0\.2-[a-f0-9]{16}$/.test(name));
    let embeddedFingerprint = "";
    if (extracted.length === 1) {
      try { embeddedFingerprint = fs.readFileSync(path.join(home, extracted[0], ".complete"), "utf8").trim(); } catch { /* reported by the check */ }
    }
    const freshAppPath = extracted.length === 1 ? path.join(home, extracted[0]) : "";
    check(
      "runs the new embedded build instead of a stale same-version extraction",
      extracted.length === 1 &&
        /^[a-f0-9]{64}$/.test(embeddedFingerprint) &&
        extracted[0].endsWith(`-${embeddedFingerprint.slice(0, 16)}`) &&
        fs.existsSync(path.join(freshAppPath, "server.js")) &&
        fs.existsSync(path.join(staleApp, "server.js")),
      extracted[0] || "no content-addressed app directory",
    );
    const pdfjs = path.join(freshAppPath, "node_modules", "pdfjs-dist");
    const pdfRuntimeFiles = [
      path.join(pdfjs, "legacy", "build", "pdf.worker.mjs"),
      path.join(pdfjs, "cmaps", "Adobe-GB1-UCS2.bcmap"),
      path.join(pdfjs, "standard_fonts", "LiberationSans-Regular.ttf"),
      path.join(pdfjs, "wasm", "jbig2.wasm"),
      path.join(pdfjs, "wasm", "openjpeg.wasm"),
    ];
    const missingPdfAssets = pdfRuntimeFiles.filter((file) => !fs.existsSync(file)).map((file) => path.relative(pdfjs, file));
    check(
      "PDF.js worker, Unicode CMaps, standard fonts and text-reader WASM codecs are embedded",
      extracted.length === 1 && missingPdfAssets.length === 0,
      missingPdfAssets.length ? `missing ${missingPdfAssets.join(", ")}` : `${pdfRuntimeFiles.length} runtime assets present`,
    );
    const clawpdf = path.join(freshAppPath, "node_modules", "clawpdf");
    const pdfiumWasm = path.join(clawpdf, "dist", "vendor", "pdfium.esm.wasm");
    const pdfiumPackageFiles = [
      path.join(clawpdf, "package.json"),
      path.join(clawpdf, "dist", "index.js"),
      path.join(clawpdf, "dist", "engine.js"),
      path.join(clawpdf, "dist", "vendor", "pdfium.esm.js"),
      pdfiumWasm,
      path.join(clawpdf, "LICENSE"),
      path.join(clawpdf, "THIRD_PARTY_NOTICES.md"),
    ];
    const missingPdfiumFiles = pdfiumPackageFiles.filter((file) => !fs.existsSync(file));
    check(
      "ClawPDF's PDFium renderer, WASM binary and upstream license notices are embedded",
      extracted.length === 1 && missingPdfiumFiles.length === 0 && fs.statSync(pdfiumWasm).size > 1_000_000,
      missingPdfiumFiles.length ? `missing ${missingPdfiumFiles.map((file) => path.relative(clawpdf, file)).join(", ")}` : `${pdfiumPackageFiles.length} package files present`,
    );

    const teacher = await login("teacher", "123456789");
    check("teacher has an independent teacher-role login", teacher.res.status === 200 && teacher.user?.role === "teacher", `HTTP ${teacher.res.status}, role=${teacher.user?.role}`);
    const teacherForm = await loginForm("teacher", "123456789");
    check("teacher can log in without JavaScript", teacherForm.status === 303 && teacherForm.headers.location === "/classes", `HTTP ${teacherForm.status}, ${teacherForm.headers.location}`);
    const home_ = await request(`${base}/`, { headers: { cookie: teacher.cookie } });
    check("teacher dashboard renders", home_.status === 200 && home_.body.includes("نمره"), `HTTP ${home_.status}, ${home_.body.length} bytes`);
    check("teacher navigation stays in the workspace", home_.body.includes('href="/classes"') && !home_.body.includes('href="/knowledge"'));
    const teacherKnowledgePage = await request(`${base}/knowledge`, { headers: { cookie: teacher.cookie } });
    check("teacher cannot open the knowledge-only page", teacherKnowledgePage.status === 307, `HTTP ${teacherKnowledgePage.status}`);
    const teacherAdminPage = await request(`${base}/admin`, { headers: { cookie: teacher.cookie } });
    check("teacher cannot open the administrator page", teacherAdminPage.status === 307, `HTTP ${teacherAdminPage.status}`);
    const teacherWorkspace = await request(`${base}/api/workspace`, { headers: { cookie: teacher.cookie } });
    check("teacher can open only their own workspace API", teacherWorkspace.status === 200, `HTTP ${teacherWorkspace.status}`);
    const teacherKb = await request(`${base}/api/kb/status`, { headers: { cookie: teacher.cookie } });
    check("teacher is denied the knowledge-base API", teacherKb.status === 403, `HTTP ${teacherKb.status}`);
    const teacherAdminApi = await request(`${base}/api/admin/users`, { headers: { cookie: teacher.cookie } });
    check("teacher is denied administrator APIs", teacherAdminApi.status === 403, `HTTP ${teacherAdminApi.status}`);
    const teacherChatBody = multipart([["message", "سلام"], ["history", "[]"]], "----nomreh-teacher-chat");
    const teacherChat = await request(`${base}/api/admin/provider-chat`, {
      method: "POST",
      headers: { cookie: teacher.cookie, "content-type": teacherChatBody.contentType },
      body: teacherChatBody.body,
    });
    check("teacher is denied the admin model-chat endpoint", teacherChat.status === 403, `HTTP ${teacherChat.status}`);
    const examNew = await request(`${base}/exams/new`, { headers: { cookie: teacher.cookie } });
    check("teacher can open a new exam", examNew.status === 200, `HTTP ${examNew.status}`);

    const pdfId = "platform-pdf-proof";
    const pdfUpload = multipartPdf(pdfId, await makePdfProof(), "----nomreh-pdf-proof");
    const uploadedPdf = await request(`${base}/api/files`, {
      method: "POST",
      headers: {
        cookie: teacher.cookie,
        "content-type": pdfUpload.contentType,
        "content-length": String(pdfUpload.body.length),
      },
      body: pdfUpload.body,
    });
    check("teacher can store a PDF for the import workflow", uploadedPdf.status === 201, `HTTP ${uploadedPdf.status}`);
    if (uploadedPdf.status === 201) {
      for (const [page, label] of [[1, "typed"], [2, "image-only scan"]]) {
        const preview = await request(`${base}/api/files/${encodeURIComponent(pdfId)}/preview?page=${page}`, { headers: { cookie: teacher.cookie } });
        const jpeg = preview.buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
        const renderedImage = jpeg ? await loadImage(preview.buffer).catch(() => null) : null;
        const highResolution = Boolean(renderedImage && renderedImage.width >= 2500 && renderedImage.height >= 3200);
        const withinSafetyCaps = Boolean(renderedImage && renderedImage.width <= 4000 && renderedImage.height <= 4000 && renderedImage.width * renderedImage.height <= 20_000_000);
        check(
          `the packaged PDF route renders a ${label} page to a high-resolution JPEG inside the safety caps`,
          preview.status === 200 && preview.headers["content-type"] === "image/jpeg" && jpeg && preview.buffer.length > 2_000 && highResolution && withinSafetyCaps,
          `HTTP ${preview.status}, ${preview.headers["content-type"]}, ${renderedImage?.width ?? 0}x${renderedImage?.height ?? 0}, ${preview.buffer.length} bytes`,
        );
      }
      const removedPdf = await request(`${base}/api/files/${encodeURIComponent(pdfId)}`, { method: "DELETE", headers: { cookie: teacher.cookie } });
      check("PDF proof upload is removed after the smoke test", removedPdf.status === 200, `HTTP ${removedPdf.status}`);
    }

    const knowledgeAccount = await login("knowledge", "123456789");
    check("knowledge has an independent knowledge-role login", knowledgeAccount.res.status === 200 && knowledgeAccount.user?.role === "knowledge", `HTTP ${knowledgeAccount.res.status}, role=${knowledgeAccount.user?.role}`);
    const knowledgeForm = await loginForm("knowledge", "123456789");
    check("knowledge can log in without JavaScript", knowledgeForm.status === 303 && knowledgeForm.headers.location === "/knowledge", `HTTP ${knowledgeForm.status}, ${knowledgeForm.headers.location}`);
    check("teacher and knowledge are separate users", Boolean(teacher.user?.id && knowledgeAccount.user?.id && teacher.user.id !== knowledgeAccount.user.id));
    const knowledgeWorkspace = await request(`${base}/api/workspace`, { headers: { cookie: knowledgeAccount.cookie } });
    check("knowledge account cannot enter teacher workspaces", knowledgeWorkspace.status === 403, `HTTP ${knowledgeWorkspace.status}`);
    const knowledgeWorkspacePage = await request(`${base}/`, { headers: { cookie: knowledgeAccount.cookie } });
    check("knowledge account is redirected away from the teacher workspace", knowledgeWorkspacePage.status === 307, `HTTP ${knowledgeWorkspacePage.status}`);
    const knowledgeAdminPage = await request(`${base}/admin`, { headers: { cookie: knowledgeAccount.cookie } });
    check("knowledge account cannot open administrator page", knowledgeAdminPage.status === 307, `HTTP ${knowledgeAdminPage.status}`);
    const knowledgeAdminApi = await request(`${base}/api/admin/users`, { headers: { cookie: knowledgeAccount.cookie } });
    check("knowledge account cannot call administrator APIs", knowledgeAdminApi.status === 403, `HTTP ${knowledgeAdminApi.status}`);
    const knowledgePage = await request(`${base}/knowledge`, { headers: { cookie: knowledgeAccount.cookie } });
    check("knowledge-only account opens its dedicated page", knowledgePage.status === 200 && knowledgePage.body.includes("پایگاه دانش دستخط"), `HTTP ${knowledgePage.status}`);
    check("knowledge navigation exposes no teacher or admin destinations", knowledgePage.body.includes('href="/knowledge"') && !knowledgePage.body.includes('href="/classes"') && !knowledgePage.body.includes('href="/admin"'));

    const css = (knowledgePage.body.match(/\/_next\/static\/css\/[a-z0-9]+\.css/) || [])[0];
    const asset = css ? await request(`${base}${css}`) : { status: 0, body: "" };
    check("stylesheets shipped", asset.status === 200 && asset.body.length > 1000, `${css} → HTTP ${asset.status}, ${asset.body.length} bytes`);

    const status = await request(`${base}/api/kb/status`, { headers: { cookie: knowledgeAccount.cookie } });
    let parsed = null;
    try { parsed = JSON.parse(status.body); } catch { /* reported below */ }
    check("knowledge account can read the handwriting knowledge base", status.status === 200 && parsed && typeof parsed.stats === "object", `HTTP ${status.status}`);

    // The vocabulary travels inside the file; if it did not, every reading would be reported
    // as unknown. «ضمان» is the operator's own ground-truth word, so the word is checked here.
    const evidence = await request(`${base}/api/kb/evidence?word=${encodeURIComponent("ضمان")}`, { headers: { cookie: knowledgeAccount.cookie } });
    let evidenceJson = null;
    try { evidenceJson = JSON.parse(evidence.body); } catch { /* reported below */ }
    check(
      "the default vocabulary shipped inside the file",
      evidence.status === 200 && evidenceJson?.inLexicon === true && Number(evidenceJson?.lexiconSize) > 100000,
      `inLexicon=${evidenceJson?.inLexicon}, lexiconSize=${evidenceJson?.lexiconSize}`,
    );
    const dastkhatEvidence = await request(`${base}/api/kb/evidence?word=${encodeURIComponent("میتواند")}`, { headers: { cookie: knowledgeAccount.cookie } });
    let dastkhatEvidenceJson = null;
    try { dastkhatEvidenceJson = JSON.parse(dastkhatEvidence.body); } catch { /* reported below */ }
    check(
      "DastKhat ground-truth vocabulary ships inside the executable",
      dastkhatEvidence.status === 200 && dastkhatEvidenceJson?.inLexicon === true && Number(dastkhatEvidenceJson?.lexiconSize) > 101000,
      `inLexicon=${dastkhatEvidenceJson?.inLexicon}, lexiconSize=${dastkhatEvidenceJson?.lexiconSize}`,
    );

    check(
      "the knowledge base's learned vocabulary is present",
      status.status === 200 && parsed?.vocabulary !== undefined && typeof parsed.vocabulary.sheetsNeeded === "number",
      `vocabulary=${JSON.stringify(parsed?.vocabulary ?? null).slice(0, 80)}`,
    );
    const agent = await request(`${base}/api/kb/agent`, { headers: { cookie: knowledgeAccount.cookie } });
    check("knowledge account can read the research-agent state", agent.status === 200 && agent.body.includes("rounds"), `HTTP ${agent.status}`);
    const stopAgent = await request(`${base}/api/kb/agent`, {
      method: "POST", headers: { "content-type": "application/json", cookie: knowledgeAccount.cookie }, body: JSON.stringify({ action: "stop-loop" }),
    });
    check("knowledge account can manage its knowledge-base agent", stopAgent.status === 200, `HTTP ${stopAgent.status}`);
    const knowledgeMatch = await request(`${base}/api/kb/match`, {
      method: "POST", headers: { "content-type": "application/json", cookie: knowledgeAccount.cookie }, body: JSON.stringify({}),
    });
    check("knowledge account can call the knowledge-base matcher", knowledgeMatch.status === 400, `HTTP ${knowledgeMatch.status} after authorization`);
    const stopCrawl = await request(`${base}/api/kb/crawl`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: knowledgeAccount.cookie },
      body: JSON.stringify({ action: "stop" }),
    });
    check("knowledge account can manage only its knowledge-base crawler", stopCrawl.status === 200, `HTTP ${stopCrawl.status}`);

    const admin = await login("admin", "123456789");
    check("admin has its independent administrator-role login", admin.res.status === 200 && admin.user?.role === "admin", `HTTP ${admin.res.status}, role=${admin.user?.role}`);
    const adminForm = await loginForm("admin", "123456789");
    check("admin can log in without JavaScript", adminForm.status === 303 && adminForm.headers.location === "/admin", `HTTP ${adminForm.status}, ${adminForm.headers.location}`);
    check("all three seeded users have different ids", new Set([teacher.user?.id, knowledgeAccount.user?.id, admin.user?.id]).size === 3);
    const adminPage = await request(`${base}/admin`, { headers: { cookie: admin.cookie } });
    check("admin opens /admin", adminPage.status === 200, `HTTP ${adminPage.status}`);
    check(
      "admin page renders the model chat and file picker",
      adminPage.status === 200 && adminPage.body.includes("چت آزمایشی مدل فعال") && adminPage.body.includes("افزودن فایل"),
      `HTTP ${adminPage.status}`,
    );
    const adminPageScriptPath = (adminPage.body.match(/src="([^"]*\/_next\/static\/chunks\/app\/admin\/page-[^\"]+\.js)"/) || [])[1];
    const adminPageScript = adminPageScriptPath ? await request(`${base}${adminPageScriptPath}`) : { status: 0, body: "" };
    check(
      "admin client bundle includes the detailed provider-error panel",
      adminPageScript.status === 200 && adminPageScript.body.includes("جزئیات دقیق خطا برای مدیر"),
      `${adminPageScriptPath || "admin page script not found"} → HTTP ${adminPageScript.status}`,
    );
    const adminChatBody = multipart([["message", "سلام"], ["history", "[]"]], "----nomreh-admin-chat");
    const adminChat = await request(`${base}/api/admin/provider-chat`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": adminChatBody.contentType },
      body: adminChatBody.body,
    });
    let adminChatJson = null;
    try { adminChatJson = JSON.parse(adminChat.body); } catch { /* reported by the check */ }
    check(
      "admin chat endpoint returns a structured setup error when no provider is configured",
      adminChat.status === 400 && adminChatJson?.ok === false && typeof adminChatJson?.requestId === "string" && /پیکربندی نشده/.test(adminChatJson?.error || ""),
      `HTTP ${adminChat.status}`,
    );
    const adminUsers = await request(`${base}/api/admin/users`, { headers: { cookie: admin.cookie } });
    check("admin retains access to administrator APIs", adminUsers.status === 200, `HTTP ${adminUsers.status}`);
    const adminKnowledgePage = await request(`${base}/knowledge`, { headers: { cookie: admin.cookie } });
    check("admin can open the same knowledge base", adminKnowledgePage.status === 200 && adminKnowledgePage.body.includes("پایگاه دانش دستخط"), `HTTP ${adminKnowledgePage.status}`);
    check("admin navigation links to the knowledge base", adminKnowledgePage.body.includes('href="/knowledge"') && adminKnowledgePage.body.includes('href="/admin"'));
    const adminKnowledgeApi = await request(`${base}/api/kb/status`, { headers: { cookie: admin.cookie } });
    check("admin can read the knowledge-base API", adminKnowledgeApi.status === 200, `HTTP ${adminKnowledgeApi.status}`);
    const adminAgent = await request(`${base}/api/kb/agent`, { headers: { cookie: admin.cookie } });
    check("admin can read the knowledge-base agent API", adminAgent.status === 200, `HTTP ${adminAgent.status}`);
    const adminEvidence = await request(`${base}/api/kb/evidence?word=${encodeURIComponent("ضمان")}`, { headers: { cookie: admin.cookie } });
    check("admin can read the knowledge-base evidence API", adminEvidence.status === 200, `HTTP ${adminEvidence.status}`);
    const adminMatch = await request(`${base}/api/kb/match`, {
      method: "POST", headers: { "content-type": "application/json", cookie: admin.cookie }, body: JSON.stringify({}),
    });
    check("admin can call the knowledge-base match API", adminMatch.status === 400, `HTTP ${adminMatch.status} after authorization`);
    const adminCrawl = await request(`${base}/api/kb/crawl`, {
      method: "POST", headers: { "content-type": "application/json", cookie: admin.cookie }, body: JSON.stringify({ action: "stop" }),
    });
    check("admin can manage the knowledge-base crawler API", adminCrawl.status === 200, `HTTP ${adminCrawl.status}`);
    const adminWorkspace = await request(`${base}/api/workspace`, { headers: { cookie: admin.cookie } });
    check("admin cannot enter a teacher workspace", adminWorkspace.status === 403, `HTTP ${adminWorkspace.status}`);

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
