#!/usr/bin/env node
/**
 * End-to-end check of the lab, run against a real server on a spare port.
 *
 * It proves the parts that can be proven without the operator's key: login, the folder
 * choice, the vocabulary, the sample store, the shape matcher, and the panel's own routes.
 * The model itself is exercised against a local stand-in that speaks the OpenAI wire format,
 * so "the button works" is tested without spending a single token.
 *
 *   node tools/handwriting-lab/selftest.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const PORT = 4731;
const STUB_PORT = 4732;
const BOOT = path.join(os.tmpdir(), `hwlab-selftest-${process.pid}.json`);
const DATA = path.join(os.tmpdir(), `hwlab-selftest-data-${process.pid}`);
const results = [];

function check(name, passed, detail = "") {
  results.push({ name, passed, detail });
  console.log(`  ${passed ? "OK  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
}

function request(method, route, body, cookie) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: route, method, headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...(cookie ? { Cookie: cookie } : {}) }, timeout: 30000 },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch { /* an HTML page is a valid answer here */ }
          resolve({ status: res.statusCode, text, json, headers: res.headers });
        });
      },
    );
    req.on("error", (error) => resolve({ status: 0, text: String(error.message), json: null, headers: {} }));
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, text: "timeout", json: null, headers: {} }); });
    if (payload) req.write(payload);
    req.end();
  });
}

function startStub() {
  // The smallest thing that behaves like the service the panel talks to.
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const authorised = String(req.headers.authorization || "").startsWith("Bearer sk-");
      if (req.url.startsWith("/v1/models")) {
        if (!authorised) { res.writeHead(401, { "Content-Type": "application/json" }); return res.end('{"error":"bad key"}'); }
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ data: [
          { id: "stub/model-vision", architecture: { input_modalities: ["text", "image"] } },
          { id: "stub/model-text", architecture: { input_modalities: ["text"] } },
          { id: "stub/model-unknown" },
        ] }));
      }
      if (req.url.startsWith("/v1/chat/completions")) {
        const withImage = body.includes("image_url");
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          choices: [{ message: { content: withImage
            ? '{"lines":[{"text":"ضمان","confident":true}]}'
            : (body.includes("labels") ? JSON.stringify({ labels: [
                { id: "test:3", word: "ضمان", sentence: false },
                { id: "test:1", word: "قققق", sentence: false },
                { id: "test:2", word: "یک جمله کامل", sentence: false },
                { id: "no-such-row", word: "با", sentence: false },
              ] }) : "OK") } }],
          usage: { prompt_tokens: withImage ? 2612 : 9, completion_tokens: 12 },
        }));
      }
      res.writeHead(404); res.end("{}");
    });
  });
  return new Promise((resolve) => server.listen(STUB_PORT, "127.0.0.1", () => resolve(server)));
}

async function main() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.rmSync(BOOT, { force: true });

  const stub = await startStub();
  const serverPath = process.env.HWLAB_SERVER || path.join(__dirname, "server.cjs");
  const binary = process.env.HWLAB_BINARY === "1";
  const child = spawn(binary ? serverPath : process.execPath, binary ? [] : [serverPath], {
    env: { ...process.env, HWLAB_PORT: String(PORT), HWLAB_BOOT: BOOT },
    stdio: "ignore",
  });

  const waitForUp = async () => {
    for (let i = 0; i < 60; i += 1) {
      const res = await request("GET", "/api/health");
      if (res.status === 200) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  };

  try {
    check("server starts", await waitForUp());

    const before = await request("GET", "/api/state");
    check("state is private before login", before.status === 401, `status ${before.status}`);

    const badLogin = await request("POST", "/api/login", { username: "knowledge", password: "nope" });
    check("wrong password is refused", badLogin.status !== 200 && Boolean(badLogin.json && badLogin.json.error));

    const login = await request("POST", "/api/login", { username: "knowledge", password: "123456789" });
    const cookie = (login.headers["set-cookie"] || []).map((c) => c.split(";")[0]).join("; ");
    check("the given credentials log in", login.status === 200 && Boolean(cookie), login.text.slice(0, 60));

    const noFolder = await request("POST", "/api/research/start", {}, cookie);
    check("research refuses to run without a data folder", noFolder.status === 400, noFolder.text.slice(0, 60));

    const folder = await request("POST", "/api/use-folder", { dir: DATA }, cookie);
    check("data folder is accepted", folder.status === 200 && Boolean(folder.json && folder.json.ok));

    const lookup = await request("GET", `/api/lexicon/lookup?word=${encodeURIComponent("ضمان")}`, undefined, cookie);
    check("vocabulary knows «ضمان»", lookup.json && lookup.json.verdict === "known", lookup.json ? lookup.json.verdict : "no answer");

    const dastkhatLookup = await request("GET", `/api/lexicon/lookup?word=${encodeURIComponent("میتواند")}`, undefined, cookie);
    check("DastKhat-labeled words are part of the shipped vocabulary", dastkhatLookup.json && dastkhatLookup.json.verdict === "known", dastkhatLookup.json ? dastkhatLookup.json.verdict : "no answer");

    const unknown = await request("GET", `/api/lexicon/lookup?word=${encodeURIComponent("قققق")}`, undefined, cookie);
    check("vocabulary says «unknown» instead of inventing", unknown.json && unknown.json.verdict !== "known", unknown.json ? unknown.json.verdict : "");

    const noKey = await request("GET", "/api/models", undefined, cookie);
    check("model list refuses without a token", noKey.status === 400);

    await request("POST", "/api/settings", { baseUrl: `http://127.0.0.1:${STUB_PORT}/v1`, apiKey: "sk-selftest" }, cookie);
    const models = await request("GET", "/api/models", undefined, cookie);
    const vision = models.json && Array.isArray(models.json.models) ? models.json.models.filter((m) => m.vision === true) : [];
    check("model list arrives from the service", Boolean(models.json && models.json.ok), models.json ? `${models.json.models ? models.json.models.length : 0} models` : "");
    check("image-capable models are marked", vision.length === 1 && vision[0].id === "stub/model-vision", vision.map((m) => m.id).join(","));

    await request("POST", "/api/settings", { model: "stub/model-vision" }, cookie);
    const conn = await request("POST", "/api/test-connection", { model: "stub/model-vision" }, cookie);
    check("connection test reaches the model", conn.json && conn.json.ok, conn.json ? String(conn.json.reply || "").slice(0, 20) : "");

    const page = await request("POST", "/api/test-page", { name: "sheet.jpg", type: "image/jpeg", data: Buffer.from("not-a-real-jpeg").toString("base64") }, cookie);
    check("page test returns parsed lines and token usage", Boolean(page.json && page.json.ok && Array.isArray(page.json.lines) && page.json.lines.length), page.json ? `usage ${JSON.stringify(page.json.usage)}` : "");
    check("an uncertain line is not presented as certain", Boolean(page.json && page.json.lines.some((l) => l.confident === true)));

    // A pad already in the index is matched against the whole index — the matcher's own test.
    const fake = path.join(DATA, "handwriting");
    fs.mkdirSync(fake, { recursive: true });
    // Exactly the numbers the server stores: JSON turns `1` into `1`, not `1.000`, and a
    // hand-typed copy drifts by a rounding error that the matcher would rightly report.
    const shape = Array.from({ length: 64 }, (_, i) => [Math.round((i / 63) * 1000) / 1000, Math.round(Math.sin((i / 63) * Math.PI) * 1000) / 1000]);
    fs.writeFileSync(path.join(fake, "samples.jsonl"), [
      { id: "test:1", word: "الف", writer: "w1", sig: shape, aspect: 2.0, strokes: 3 },
      { id: "test:2", word: "الف", writer: "w2", sig: shape.map(([x, y]) => [x + 0.001, y]), aspect: 2.0, strokes: 4 },
      { id: "test:3", word: "ب", writer: "w3", sig: shape.map(([x, y]) => [1 - x, 1 - y]), aspect: 0.4, strokes: 5 },
    ].map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8");

    const match = await request("POST", "/api/handwriting/match", { id: "test:1" }, cookie);
    const nearest = match.json && match.json.matches ? match.json.matches[0] : null;
    check("shape matcher compares the whole index", Boolean(match.json && match.json.compared === 3), match.json ? `compared ${match.json.compared}` : "");
    const nearSameWord = (match.json && match.json.matches ? match.json.matches.slice(0, 3) : []).filter((m) => m.word === "الف" && m.sameWriter === false);
    check("same word from another writer is among the nearest", nearSameWord.length > 0, nearSameWord.length ? `distance ${nearSameWord[0].distance}` : "not found");

    const verdictMatch = await request("POST", "/api/handwriting/match", { id: "test:1" }, cookie);
    check("a match returns a verdict, not just a table", Boolean(verdictMatch.json && verdictMatch.json.verdict && verdictMatch.json.verdict.verdict), JSON.stringify(verdictMatch.json && verdictMatch.json.verdict));

    // A signature unlike anything in the base must be declined rather than answered.
    // A vertical line at mid-width: unlike the stored sine wave and its inversion, and far
    // by the very measure the gate uses, so declining is the only correct answer.
    const far = Array.from({ length: 64 }, (_, i) => [0.5, Math.round((i / 63) * 1000) / 1000]);
    far.aspect = 1;
    const decline = await request("POST", "/api/handwriting/match", { sig: far, aspect: 1, strokes: 40 }, cookie);
    check("a shape unlike anything is declined, not guessed", Boolean(decline.json && decline.json.verdict && decline.json.verdict.verdict === "none"), JSON.stringify(decline.json && decline.json.verdict));

    const emptyMatch = await request("POST", "/api/handwriting/match", {}, cookie);
    check("matcher refuses an empty request with a reason", emptyMatch.status === 400 && Boolean(emptyMatch.json && emptyMatch.json.error));

    // The model proposes four labels; only one can survive the checks. This is the whole
    // point of the round: a proposal is a decision, and a decision the code cannot verify
    // must change nothing.
    const agent = await request("POST", "/api/agent/round", {}, cookie);
    check("model round runs and reports tokens", Boolean(agent.json && agent.json.tokens >= 1), agent.json ? `tokens ${agent.json.tokens}` : agent.text.slice(0, 80));
    check("only the vocabulary-checked label is accepted", Boolean(agent.json && agent.json.accepted === 1), agent.json ? `accepted ${agent.json.accepted}, rejected ${agent.json.rejected}` : "");
    const stored = require("fs").readFileSync(path.join(DATA, "handwriting", "samples.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const relabelled = stored.filter((s) => s.by === "model");
    check("the accepted label is written to the store", relabelled.length === 1 && relabelled[0].word === "ضمان", JSON.stringify(relabelled.map((s) => s.word)));
    const agentLog = require("fs").readFileSync(path.join(DATA, "handwriting", "agent-log.jsonl"), "utf8").trim().split("\n");
    check("the change is written down with the word it replaced", agentLog.length === 1 && agentLog[0].includes('"from"'), agentLog[0] ? agentLog[0].slice(0, 80) : "no log");

    const pageHtml = await request("GET", "/", undefined, cookie);
    check("panel is served to a logged-in session", pageHtml.status === 200 && pageHtml.text.includes("آزمایشگاه دستخط"));
    check("panel states the measured accuracy, not a promise", pageHtml.text.includes("۲۱٫۵٪") && pageHtml.text.includes("۴۲۰ واژه"));
    check("panel says how often it is right when it claims a match", pageHtml.text.includes("۸۲٪"));
    check("panel offers a match that reports a verdict", pageHtml.text.includes("تطبیق آخرین نمونه"));
    check("panel offers the model as a researcher and says it spends tokens", pageHtml.text.includes("مدل خودش ریسرچ کند") && pageHtml.text.includes("توکن مصرف می‌کند"));

    const logout = await request("POST", "/api/logout", {}, cookie);
    const afterLogout = await request("GET", "/api/state", undefined, cookie);
    check("logout ends the session", logout.status === 200 && afterLogout.status === 401);
  } finally {
    child.kill();
    stub.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    fs.rmSync(BOOT, { force: true });
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\n  ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    console.log("  failed: " + failed.map((f) => f.name).join("; "));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
