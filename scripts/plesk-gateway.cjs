"use strict";

/**
 * The Passenger entry point that actually works on a Node 17 subscription.
 *
 * The problem, stated plainly: Next.js 16 cannot run on Node 17. Passenger starts the startup file
 * with the subscription's Node — 17.9.1 here — and the only way to reach Node 22 is the runtime this
 * bundle installs itself. So the process Passenger talks to must be something Node 17 can run, and
 * that something must own the socket Passenger gave it and forward to a real server.
 *
 * This file is that something, and it is deliberately tiny:
 *
 *   - it does the first-run unpacking by calling the bootstrap (which is Node 17 code);
 *   - it starts the prebuilt Next server on the bundled Node 22, on loopback, on a free port;
 *   - it listens on the port and socket Passenger handed it, and pipes bytes both ways, untouched.
 *
 * Why an HTTP proxy and not a child process that "just listens": Passenger replaces
 * `http.Server.listen` inside the process it started, and the replacement is what performs the
 * startup handshake. A child inherits none of it — Passenger waits, nginx times out, and the panel
 * shows "Starting" forever while a perfectly healthy server runs invisibly on another port.
 *
 * No http-proxy package and no `ws` dependency: on Node 17, an `upgrade` listener can hand its
 * socket to a child's socket directly. That keeps the proxy ~60 lines and free of a dependency the
 * bundle would have to carry.
 *
 * Node 17-compatible. No `node:sqlite`, no `structuredClone`, no `?=`.
 */
const fs = require("node:fs");
const net = require("node:net");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");

const APP_ROOT = path.resolve(__dirname, "..");
const BOOTSTRAP = path.join(APP_ROOT, "scripts", "plesk-bootstrap.cjs");
const HOST = "127.0.0.1"; // the child is only ever reached from this process

function log(message) {
  console.log(`[nomreh-gateway ${new Date().toISOString()}] ${message}`);
}

function childEnvironment(port) {
  return {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(port),
    HOSTNAME: HOST,
    NOMREH_HOST: HOST,
    NOMREH_NODE22_DELEGATED: "1",
    NOMREH_GATEWAY_CHILD: "1",
  };
}

/**
 * Wait until a child is accepting connections on the given port.
 *
 * Passenger cannot be told "the application is not ready, ask again later" — as far as it knows the
 * listen() already happened. So the listener is only created once a backend exists to forward to,
 * and while waiting requests are refused rather than answered with a partial page.
 */
function waitForBackend(port, timeoutMs, isDead) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (isDead()) return reject(new Error("the Node 22 server exited before it accepted a connection"));
      const socket = net.connect({ host: HOST, port });
      socket.setTimeout(1000);
      socket.once("connect", () => { socket.destroy(); resolve(); });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) return reject(new Error(`the Node 22 server did not accept a connection on ${HOST}:${port} within ${timeoutMs / 1000}s`));
        setTimeout(attempt, 300);
      });
      socket.once("timeout", () => { socket.destroy(); });
    };
    attempt();
  });
}

function forwardWebSocket(request, clientSocket, head, port) {
  const headers = Object.keys(request.headers).map((key) => `${key}: ${request.headers[key]}`).join("\r\n");
  const upstream = net.connect({ host: HOST, port }, () => {
    upstream.write(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n${headers}\r\n\r\n`);
    if (head && head.length) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });
  const close = () => { clientSocket.destroy(); upstream.destroy(); };
  clientSocket.on("error", close);
  upstream.on("error", close);
}

async function start() {
  if (!fs.existsSync(BOOTSTRAP)) {
    throw new Error("scripts/plesk-bootstrap.cjs is missing; this is not a Nomreh deployment");
  }

  // First-run work: unpack the application and the runtime. Same code the direct path uses.
  const bootstrap = require(BOOTSTRAP);
  bootstrap.removePlaceholderIndex();
  bootstrap.ensureApplication();
  // The gateway is the path Passenger actually takes, so the freshness report belongs here too:
  // otherwise a host that deploys through the panel never learns its build is older than its source.
  if (typeof bootstrap.reportPayloadFreshness === "function") bootstrap.reportPayloadFreshness();
  const nodeBinary = bootstrap.ensureRuntime();
  const dataDirectory = bootstrap.refreshDataDirectory();
  log(`using ${nodeBinary}, data in ${dataDirectory}`);

  // A free port, taken at the moment of use: two subscriptions on one host must not collide.
  const backendPort = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, HOST, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

  let dead = false;
  let exitedWith = "";
  const child = spawn(nodeBinary, [path.join(APP_ROOT, "scripts", "next-server.cjs")], {
    cwd: APP_ROOT,
    env: childEnvironment(backendPort),
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.on("exit", (code, signal) => {
    dead = true;
    exitedWith = signal || `code ${code}`;
    log(`the Node 22 server exited (${exitedWith})`);
    // Passenger's own supervision decides what happens next; exiting makes the restart visible
    // instead of leaving a proxy forwarding to nothing.
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 100);
  });

  await waitForBackend(backendPort, 120000, () => dead);
  log(`the Node 22 server is up on ${HOST}:${backendPort}`);

  const server = http.createServer((request, response) => {
    const proxy = http.request(
      {
        host: HOST,
        port: backendPort,
        method: request.method,
        path: request.url,
        headers: { ...request.headers, "x-forwarded-host": request.headers.host || "", "x-forwarded-proto": "https" },
      },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );
    proxy.on("error", (error) => {
      if (!response.headersSent) response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(`Nomreh could not reach its Node 22 server: ${error.message}`);
    });
    request.pipe(proxy);
  });
  server.on("upgrade", (request, socket, head) => forwardWebSocket(request, socket, head, backendPort));

  // Passenger's patched listen: the arguments it passes are its own socket or port.
  server.listen(process.env.PORT ? Number(process.env.PORT) : 3000, () => {
    log("the gateway is listening on Passenger's port and forwarding to the Node 22 server");
  });
  const shutdown = () => {
    log("shutting down");
    child.kill("SIGTERM");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

start().catch((error) => {
  console.error(`Nomreh gateway failed: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
