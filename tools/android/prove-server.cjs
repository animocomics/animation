#!/usr/bin/env node
"use strict";

/**
 * Exercise the actual production server that will be copied into the APK.
 *
 * This is deliberately separate from a page-only smoke test: it boots .next/standalone/server.js,
 * opens SQLite in a temporary app-data directory, logs in as admin and teacher, verifies the admin
 * model-chat and PDF/image picker, sends a real PNG plus a rendered one-page PDF through the chat to
 * a local mock provider, calls workspace/provider APIs, uploads and reads a stored image, and fetches
 * the generated stylesheet. No API key or request to a paid provider is used.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { File } = require("node:buffer");
const { PDFDocument, StandardFonts } = require("pdf-lib");

const ROOT = path.resolve(__dirname, "../..");
const APP = path.join(ROOT, ".next", "standalone");
const PORT = Number(process.env.PROVE_ANDROID_SERVER_PORT || 49373);
const BASE = `http://127.0.0.1:${PORT}`;
const failures = [];
const checks = [];

function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(`${name}${detail ? ` (${detail})` : ""}`);
}

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { timeout: 15_000, ...options }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    if (options.body) req.write(options.body);
    req.end();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForServer(child, limitMs = 120_000) {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false;
    try {
      const response = await request(`${BASE}/health`, { timeout: 1500 });
      if (response.status === 200) return true;
    } catch {
      // The production server has not bound its loopback port yet.
    }
    await sleep(400);
  }
  return false;
}

async function login(username, password) {
  const response = await request(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  let payload = null;
  try { payload = JSON.parse(response.body.toString("utf8")); } catch { /* described by the role check */ }
  const setCookie = response.headers["set-cookie"];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie || "").split(";")[0];
  return { response, payload, cookie };
}

async function main() {
  if (!fs.existsSync(path.join(APP, "server.js")) || !fs.existsSync(path.join(APP, "node_modules", "next", "package.json"))) {
    throw new Error("The production standalone Next server is missing; build it before running this proof.");
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nomreh-android-server-proof-"));
  const data = path.join(home, "data");
  const environment = {
    ...process.env,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    HOSTNAME: "127.0.0.1",
    NOMREH_HOST: "127.0.0.1",
    NOMREH_COOKIE_SECURE: "0",
    NOMREH_DATA_DIR: data,
    PORT: String(PORT),
    NOMREH_ADMIN_USERNAME: "admin",
    NOMREH_ADMIN_PASSWORD: "123456789",
    NOMREH_TEACHER_USERNAME: "teacher",
    NOMREH_TEACHER_PASSWORD: "123456789",
    NOMREH_KNOWLEDGE_USERNAME: "knowledge",
    NOMREH_KNOWLEDGE_PASSWORD: "123456789",
    NOMREH_OUTBOUND_WINDOW_LIMIT: "100000",
  };
  delete environment.NOMREH_SECRET_KEY;
  const providerProofPath = path.join(home, "mock-provider-request.json");
  const providerMockPath = path.join(home, "mock-provider-fetch.cjs");
  fs.writeFileSync(providerMockPath, `
"use strict";
const fs = require("node:fs");
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (resource, options = {}) => {
  const url = typeof resource === "string" ? resource : resource && resource.url;
  if (url === "https://api.openai.com/v1/responses") {
    const body = JSON.parse(typeof options.body === "string" ? options.body : "{}");
    const content = (body.input || []).flatMap((item) => Array.isArray(item.content) ? item.content : []);
    const imageParts = content.filter((part) => part && part.type === "input_image");
    const imageDataUrls = imageParts.map((part) => typeof part.image_url === "string" ? part.image_url : "");
    const attachmentLabels = content
      .filter((part) => part && part.type === "input_text" && typeof part.text === "string")
      .map((part) => part.text)
      .filter((text) => text.startsWith("فایل "));
    fs.writeFileSync(process.env.NOMREH_ANDROID_PROVIDER_PROOF_LOG, JSON.stringify({
      model: body.model,
      imageCount: imageParts.length,
      imageDataUrlsValid: imageDataUrls.length > 0 && imageDataUrls.every((value) =>
        ["data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,"].some((prefix) => value.startsWith(prefix))
        && /^[A-Za-z0-9+/=]+$/.test(value.slice(value.indexOf(",") + 1)),
      ),
      attachmentLabels,
    }));
    return new Response(JSON.stringify({
      output_text: "Android test provider received the attached image and PDF page.",
      usage: { input_tokens: 23, output_tokens: 9 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(resource, options);
};
`);
  environment.NOMREH_ANDROID_PROVIDER_PROOF_LOG = providerProofPath;
  environment.NODE_OPTIONS = [environment.NODE_OPTIONS, `--require=${providerMockPath}`].filter(Boolean).join(" ");
  const child = spawn(process.execPath, ["server.js"], {
    cwd: APP,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  try {
    const up = await waitForServer(child);
    check("production server boots and answers /health", up, `127.0.0.1:${PORT}`);
    if (!up) throw new Error("production server did not start");

    const health = await request(`${BASE}/health`);
    const healthJson = JSON.parse(health.body.toString("utf8"));
    check("health identifies the real Nomreh application", healthJson.application === "nomreh" && healthJson.status === "ok");

    const loginPage = await request(`${BASE}/login`);
    check("the complete login page renders", loginPage.status === 200 && loginPage.body.toString("utf8").includes("نمره"), `HTTP ${loginPage.status}`);

    const admin = await login("admin", "123456789");
    check("the seeded administrator can authenticate", admin.response.status === 200 && admin.payload?.user?.role === "admin" && Boolean(admin.cookie), `HTTP ${admin.response.status}`);
    const adminPage = await request(`${BASE}/admin`, { headers: { cookie: admin.cookie } });
    const adminHtml = adminPage.body.toString("utf8");
    check("the admin console renders", adminPage.status === 200, `HTTP ${adminPage.status}`);
    check(
      "the admin console includes the active-model test chat",
      adminPage.status === 200 && adminHtml.includes("چت آزمایشی مدل فعال") && adminHtml.includes("همان ارائه‌دهنده و همان مدلی"),
      `HTTP ${adminPage.status}`,
    );
    const acceptedChatFiles = /<input[^>]*type="file"[^>]*accept="([^"]+)"/.exec(adminHtml)?.[1] || "";
    check(
      "the admin chat picker accepts PDF and common image formats",
      [".jpg", ".jpeg", ".png", ".webp", ".pdf"].every((extension) => acceptedChatFiles.split(",").includes(extension)),
      acceptedChatFiles || "file picker not found",
    );
    const adminUsers = await request(`${BASE}/api/admin/users`, { headers: { cookie: admin.cookie } });
    check("administrator user-management API is active", adminUsers.status === 200, `HTTP ${adminUsers.status}`);
    const provider = await request(`${BASE}/api/provider`, { headers: { cookie: admin.cookie } });
    check("the local provider-settings API is active", provider.status === 200, `HTTP ${provider.status}`);

    const proofKey = "android-local-api-key-proof-value";
    const saveProvider = await request(`${BASE}/api/provider`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai", model: "gpt-4o-mini", apiKey: proofKey }),
    });
    let savedProvider = null;
    try { savedProvider = JSON.parse(saveProvider.body.toString("utf8")); } catch { /* described by the save check */ }
    check("an administrator can save a local AI key without contacting a provider", saveProvider.status === 200 && savedProvider?.status?.configured === true, `HTTP ${saveProvider.status}`);
    check("the raw API key is not returned in the save response", !saveProvider.body.toString("utf8").includes(proofKey));
    const providerAfterSave = await request(`${BASE}/api/provider`, { headers: { cookie: admin.cookie } });
    let providerStatus = null;
    try { providerStatus = JSON.parse(providerAfterSave.body.toString("utf8")); } catch { /* described by the persistence check */ }
    check("the encrypted provider setting survives a fresh API read", providerAfterSave.status === 200 && providerStatus?.status?.configured === true && providerStatus?.status?.provider === "openai", `HTTP ${providerAfterSave.status}`);
    const localEncryptionKey = path.join(data, ".provider-secret");
    const localEncryptionKeyIsPrivate = fs.existsSync(localEncryptionKey) && /^[a-f0-9]{64}\s*$/i.test(fs.readFileSync(localEncryptionKey, "utf8"));
    check("the encryption key is persisted under the private local data directory", localEncryptionKeyIsPrivate, localEncryptionKey);

    const chatPdf = await PDFDocument.create();
    const chatPdfPage = chatPdf.addPage([360, 240]);
    const chatPdfFont = await chatPdf.embedFont(StandardFonts.Helvetica);
    chatPdfPage.drawText("Nomreh Android chat PDF probe", { x: 24, y: 112, size: 18, font: chatPdfFont });
    const chatPdfBytes = Buffer.from(await chatPdf.save());
    const chatPngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nm04AAAAASUVORK5CYII=", "base64");
    const chatForm = new FormData();
    chatForm.set("message", "Read the attached image and one-page PDF.");
    chatForm.set("history", "[]");
    chatForm.append("files", new File([chatPngBytes], "android-chat-image.png", { type: "image/png" }));
    chatForm.append("files", new File([chatPdfBytes], "android-chat-pdf.pdf", { type: "application/pdf" }));
    const chatResponse = await fetch(`${BASE}/api/admin/provider-chat`, {
      method: "POST",
      headers: { cookie: admin.cookie },
      body: chatForm,
    });
    const chatPayload = await chatResponse.json().catch(() => null);
    let mockProviderRequest = null;
    try { mockProviderRequest = JSON.parse(fs.readFileSync(providerProofPath, "utf8")); } catch { /* described by the attachment check */ }
    const mockLabels = Array.isArray(mockProviderRequest?.attachmentLabels) ? mockProviderRequest.attachmentLabels : [];
    check(
      "admin test chat sends a real image and a rendered PDF page to the local provider mock",
      chatResponse.status === 200 && chatPayload?.ok === true
        && chatPayload.response === "Android test provider received the attached image and PDF page."
        && chatPayload.attachments?.includes("android-chat-image.png")
        && chatPayload.attachments?.includes("android-chat-pdf.pdf")
        && chatPayload.imageParts >= 2
        && mockProviderRequest?.imageCount >= 2
        && mockProviderRequest?.imageDataUrlsValid === true
        && mockLabels.some((label) => label.includes("android-chat-image"))
        && mockLabels.some((label) => label.includes("android-chat-pdf")),
      `HTTP ${chatResponse.status}, imageParts=${chatPayload?.imageParts ?? "none"}`,
    );

    const teacher = await login("teacher", "123456789");
    check("the seeded teacher can authenticate independently", teacher.response.status === 200 && teacher.payload?.user?.role === "teacher" && Boolean(teacher.cookie), `HTTP ${teacher.response.status}`);
    const workspace = await request(`${BASE}/api/workspace`, { headers: { cookie: teacher.cookie } });
    check("teacher workspace API returns local workspace data", workspace.status === 200, `HTTP ${workspace.status}`);
    const classesPage = await request(`${BASE}/classes`, { headers: { cookie: teacher.cookie } });
    check("the product's class-management page renders", classesPage.status === 200, `HTTP ${classesPage.status}`);
    const deniedAdmin = await request(`${BASE}/api/admin/users`, { headers: { cookie: teacher.cookie } });
    check("teacher credentials cannot access admin APIs", deniedAdmin.status === 403, `HTTP ${deniedAdmin.status}`);
    const deniedChat = await request(`${BASE}/api/admin/provider-chat`, {
      method: "POST",
      headers: { cookie: teacher.cookie, "content-type": "application/json" },
      body: "{}",
    });
    check("teacher credentials cannot use the administrator's model-test chat", deniedChat.status === 403, `HTTP ${deniedChat.status}`);

    const fileId = "android-proof-image";
    const form = new FormData();
    form.append("id", fileId);
    form.append("file", new File([Buffer.from("nomreh-local-upload-proof")], "proof.png", { type: "image/png" }));
    const upload = await fetch(`${BASE}/api/files`, { method: "POST", headers: { cookie: teacher.cookie }, body: form });
    check("a teacher can upload an image through the local file API", upload.status === 201, `HTTP ${upload.status}`);
    const stored = await request(`${BASE}/api/files/${fileId}`, { headers: { cookie: teacher.cookie } });
    check("uploaded bytes can be read back from the app-private store", stored.status === 200 && stored.body.toString("utf8") === "nomreh-local-upload-proof", `HTTP ${stored.status}`);
    const removed = await request(`${BASE}/api/files/${fileId}`, { method: "DELETE", headers: { cookie: teacher.cookie } });
    check("the stored test file can be removed", removed.status === 200, `HTTP ${removed.status}`);

    const cssPath = (loginPage.body.toString("utf8").match(/\/_next\/static\/css\/[a-z0-9]+\.css/) || [])[0];
    const css = cssPath ? await request(`${BASE}${cssPath}`) : { status: 0, body: Buffer.alloc(0) };
    check("production stylesheets are carried with the server", css.status === 200 && css.body.length > 1000, `HTTP ${css.status}, ${css.body.length} bytes`);

    check("SQLite data directory was created inside the selected local data root", fs.existsSync(path.join(data, "nomreh.db")), data);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(5000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log(`\n${checks.filter((item) => item.ok).length}/${checks.length} production-server checks passed`);
  if (failures.length) {
    console.error(`Failed: ${failures.join(" | ")}`);
    console.error("Last server output:\n" + output.split("\n").slice(-40).join("\n"));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
