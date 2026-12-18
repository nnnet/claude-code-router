import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const host = "127.0.0.1";
const home = await mkdtemp(path.join(tmpdir(), "ccr-sse-bdd-"));
const results = path.join(root, "test-results", "bdd", "upstream-sse-fallback", randomUUID());
await mkdir(results, { recursive: true });
const token = `test-${randomUUID()}`;
const primary = "sse-primary";
const backup = "sse-backup";
const keepalive = ': keepalive\n\nevent: ping\ndata: {"type":"ping"}\n\n';
const calls = [];
const receipts = [];
let sendDelayedFrame;
let primaryResponse = "delayed";

function chatStream(model, marker) {
  const chunk = {
    id: "chatcmpl-fixture", model, object: "chat.completion.chunk", created: 1,
    choices: [{ index: 0, delta: { role: "assistant", content: marker }, finish_reason: null }]
  };
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
}

const provider = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const { model } = JSON.parse(Buffer.concat(chunks).toString());
  calls.push(model);
  response.writeHead(200, { "content-type": "text/event-stream" });
  if (model === backup) {
    response.end(chatStream(backup, "fallback-answer"));
  } else if (primaryResponse === "delayed") {
    sendDelayedFrame = () => response.end(chatStream(primary, "delayed-answer"));
    response.write(keepalive);
  } else if (primaryResponse === "error") {
    response.write('event: error\rdata: {"type":"error","message":"fixture-primary-error"}\r');
    await sleep(20);
    response.write("\r");
  } else {
    response.end(keepalive);
  }
});

async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function reservePorts(count) {
  const sockets = Array.from({ length: count }, () => createServer());
  try {
    return await Promise.all(sockets.map(listen));
  } finally {
    await Promise.all(sockets.map((socket) => new Promise((resolve) => socket.close(resolve))));
  }
}

async function check(requirement, scenario) {
  const started = performance.now();
  const receipt = { requirement, worker: "local-1", exitCode: 1 };
  console.log(`START ${requirement} worker=${receipt.worker}`);
  try {
    await scenario();
    receipt.exitCode = 0;
  } finally {
    receipt.durationMs = Math.round(performance.now() - started);
    receipts.push(receipt);
    console.log(`END ${requirement} result=${receipt.exitCode === 0 ? "PASS" : "FAIL"} duration_ms=${receipt.durationMs} exit_code=${receipt.exitCode}`);
  }
}

let router;
let gatewayLog;
let exitCode = 1;
const started = performance.now();
try {
  const fixturePort = await listen(provider);
  const [webPort, gatewayPort, corePort] = await reservePorts(3);
  const fixtureUrl = `http://${host}:${fixturePort}/v1`;
  const gatewayUrl = `http://${host}:${gatewayPort}`;
  const settings = path.join(home, ".claude-code-router");
  await mkdir(settings);
  await writeFile(path.join(settings, "config.json"), JSON.stringify({
    APIKEY: token,
    HOST: host,
    PORT: gatewayPort,
    autoStart: true,
    gateway: { coreHost: host, corePort, host, port: gatewayPort },
    preferredProvider: "Primary",
    Providers: [
      { api_base_url: fixtureUrl, api_key: "fixture-primary-key", id: "primary", models: [primary], name: "Primary", type: "openai_chat_completions" },
      { api_base_url: fixtureUrl, api_key: "fixture-backup-key", id: "backup", models: [backup], name: "Backup", type: "openai_chat_completions" }
    ],
    Router: { fallback: { mode: "model-chain", models: [`Backup/${backup}`], retryCount: 0 }, rules: [] }
  }));

  gatewayLog = await open(path.join(results, "gateway.log"), "w");
  router = spawn(process.execPath, ["packages/core/dist/main/server.js", "--host", host, "--port", String(webPort)], {
    cwd: root,
    env: { ...process.env, CCR_WEB_AUTH_TOKEN: token, CCR_INTERNAL_HOME_DIR: home, CCR_INTERNAL_APP_DATA_DIR: home, CCR_INTERNAL_USER_DATA_DIR: path.join(home, "data") },
    stdio: ["ignore", gatewayLog.fd, gatewayLog.fd]
  });
  const startup = AbortSignal.timeout(15_000);
  while (true) {
    assert.equal(router.exitCode, null, "CCR завершился во время запуска");
    const addresses = [`${gatewayUrl}/health`, `http://${host}:${corePort}/health`];
    const ready = await Promise.all(addresses.map(async (address) => {
      const health = await fetch(address, { signal: startup }).catch(() => undefined);
      await health?.body?.cancel();
      return health?.ok;
    }));
    if (ready.every(Boolean)) {
      break;
    }
    await sleep(50, undefined, { signal: startup });
  }

  const request = () => fetch(`${gatewayUrl}/v1/chat/completions`, {
    body: JSON.stringify({ model: primary, messages: [{ role: "user", content: "hello" }], stream: true }),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    method: "POST",
    signal: AbortSignal.timeout(6_000)
  });

  await check("REQ-SSE-001", async () => {
    const response = await request();
    if (response.status !== 200) {
      assert.fail(`HTTP ${response.status}: ${await response.text()}`);
    }
    const reader = response.body.getReader();
    const prefix = [];
    let bytes = 0;
    // The fixture only releases the answer after CCR has forwarded the keepalive.
    while (bytes < Buffer.byteLength(keepalive)) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      prefix.push(value);
      bytes += value.byteLength;
    }
    assert.equal(Buffer.concat(prefix).toString(), keepalive, `Вызванные модели: ${calls.join(", ")}`);
    sendDelayedFrame();
    const remainder = [];
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      remainder.push(item.value);
    }
    assert.match(Buffer.concat(remainder).toString(), /delayed-answer/);
    assert.deepEqual(calls, [primary]);
  });

  await check("REQ-SSE-002", async () => {
    primaryResponse = "keepalive";
    calls.length = 0;
    const response = await request();
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /fallback-answer/);
    assert.doesNotMatch(body, /keepalive/);
    assert.deepEqual(calls, [primary, backup]);
  });

  await check("REQ-SSE-003", async () => {
    primaryResponse = "error";
    calls.length = 0;
    const response = await request();
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /fallback-answer/);
    assert.doesNotMatch(body, /fixture-primary-error/);
    assert.deepEqual(calls, [primary, backup]);
  });
  exitCode = 0;
} finally {
  if (router && router.exitCode === null && router.signalCode === null) {
    const exited = once(router, "exit");
    router.kill("SIGTERM");
    const forceStop = setTimeout(() => router.kill("SIGKILL"), 4_000);
    try {
      await exited;
    } finally {
      clearTimeout(forceStop);
    }
  }
  provider.closeAllConnections();
  await new Promise((resolve) => provider.close(resolve));
  await gatewayLog?.close();
  await rm(home, { recursive: true, force: true });
  const durationMs = Math.round(performance.now() - started);
  const receiptFile = path.join(results, "receipt.json");
  await writeFile(receiptFile, JSON.stringify({ exitCode, durationMs, scenarios: receipts }, null, 2));
  console.log(`BDD SSE result=${exitCode === 0 ? "PASS" : "FAIL"} duration_ms=${durationMs} exit_code=${exitCode} receipt=${receiptFile}`);
}
