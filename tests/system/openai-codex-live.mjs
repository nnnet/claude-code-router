import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const project = fileURLToPath(new URL("../..", import.meta.url));
const host = "127.0.0.1";
const workspace = await mkdtemp(path.join(tmpdir(), "ccr-codex-live-"));
const results = path.join(project, "test-results", "codex-live", randomUUID());
const webToken = randomUUID();
const clientKey = `ccr-test-${randomUUID()}`;
const startedAt = performance.now();
const checks = [];
let exitCode = 1;

async function localPorts() {
  const sockets = Array.from({ length: 3 }, () => createServer());
  try {
    return await Promise.all(sockets.map(async (socket) => {
      socket.listen(0, host);
      await once(socket, "listening");
      return socket.address().port;
    }));
  } finally {
    await Promise.all(sockets.map((socket) => new Promise((resolve) => socket.close(resolve))));
  }
}

async function waitFor(url, options = {}) {
  const signal = AbortSignal.timeout(20_000);
  for (;;) {
    const response = await fetch(url, { ...options, signal }).catch(() => undefined);
    await response?.body?.cancel();
    if (response?.ok) return;
    assert.equal(server.exitCode, null, "изолированный CCR завершился во время запуска");
    await sleep(100, undefined, { signal });
  }
}

async function check(name, run) {
  const started = performance.now();
  const result = { name, worker: "local-1", exitCode: 1 };
  try {
    const value = await run();
    result.exitCode = 0;
    return value;
  } finally {
    result.durationMs = Math.round(performance.now() - started);
    checks.push(result);
    console.log(`${name} worker=${result.worker} exit_code=${result.exitCode} duration_ms=${result.durationMs}`);
  }
}

let server;
let gatewayLog;
try {
  await mkdir(results, { recursive: true });
  const source = process.env.CODEX_HOME || path.join(homedir(), ".codex");
  const auth = JSON.parse(await readFile(path.join(source, "auth.json"), "utf8"));
  const tokenPayload = auth.tokens?.access_token?.split(".")[1];
  const expires = tokenPayload && JSON.parse(Buffer.from(tokenPayload, "base64url").toString()).exp;
  assert.ok(expires > Date.now() / 1000 + 300, "для теста нужен действующий вход Codex через ChatGPT");
  // Use only the current access token so the smoke test cannot rotate the host login.
  const authPath = path.join(workspace, ".codex");
  await mkdir(authPath, { mode: 0o700 });
  await writeFile(path.join(authPath, "auth.json"), JSON.stringify({ tokens: {
    access_token: auth.tokens.access_token,
    id_token: auth.tokens.id_token,
    account_id: auth.tokens.account_id
  } }), { mode: 0o600 });
  try {
    await copyFile(path.join(source, "models_cache.json"), path.join(authPath, "models_cache.json"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const [webPort, gatewayPort, corePort] = await localPorts();
  const settings = path.join(workspace, ".claude-code-router");
  await mkdir(settings);
  await writeFile(path.join(settings, "config.json"), JSON.stringify({ APIKEY: clientKey, HOST: host, PORT: gatewayPort,
    gateway: { host, port: gatewayPort, coreHost: host, corePort }, Providers: [] }), { mode: 0o600 });
  gatewayLog = await open(path.join(results, "gateway.log"), "w", 0o600);
  server = spawn(process.execPath, ["packages/core/dist/main/server.js", "--host", host, "--port", String(webPort), "--no-gateway"], {
    cwd: project,
    env: { ...process.env, CCR_WEB_AUTH_TOKEN: webToken, CCR_INTERNAL_HOME_DIR: workspace,
      CCR_INTERNAL_APP_DATA_DIR: workspace, CCR_INTERNAL_USER_DATA_DIR: path.join(workspace, "data") },
    stdio: ["ignore", gatewayLog.fd, gatewayLog.fd]
  });
  const managementUrl = `http://${host}:${webPort}`;
  const gatewayUrl = `http://${host}:${gatewayPort}`;
  const rpcHeaders = { "content-type": "application/json", "x-ccr-web-auth": webToken };
  await waitFor(`${managementUrl}/api/ccr/rpc`, {
    body: JSON.stringify({ method: "getAppInfo", args: [] }), headers: rpcHeaders, method: "POST"
  });

  const models = await check("codex-catalog-and-import", async () => {
    const result = await exec(path.join(project, "scripts", "get-models-openai-codex.sh"), ["--apply", "--format", "json-ids"], {
      env: { ...process.env, CCR_URL: managementUrl, CCR_WEB_AUTH_TOKEN: webToken }, timeout: 90_000
    });
    const catalog = JSON.parse(result.stdout);
    assert.ok(Array.isArray(catalog) && catalog.length > 0);
    return catalog;
  });

  const response = await fetch(`${managementUrl}/api/ccr/rpc`, {
    body: JSON.stringify({ method: "startGateway", args: [] }),
    headers: rpcHeaders, method: "POST",
    signal: AbortSignal.timeout(30_000)
  });
  assert.equal((await response.json()).ok, true, "не удалось запустить тестовый шлюз CCR");
  await waitFor(`${gatewayUrl}/health`);

  const selectedModel = process.env.CCR_CODEX_TEST_MODEL || models[0];
  assert.ok(models.includes(selectedModel), "запрошенной тестовой модели нет в каталоге Codex");
  const selector = `Codex API/${selectedModel}`;
  console.log(`Codex models=${models.length} model=${selectedModel}`);

  const marker = "CCR_CODEX_OK";
  const prompt = `Respond exactly with ${marker}. No other text.`;
  await check("anthropic-messages-via-codex", async () => {
    const response = await fetch(`${gatewayUrl}/v1/messages`, {
      body: JSON.stringify({ model: selector, max_tokens: 64, stream: true, messages: [{ role: "user", content: prompt }] }),
      headers: { "content-type": "application/json", "x-api-key": clientKey, "anthropic-version": "2023-06-01" },
      method: "POST",
      signal: AbortSignal.timeout(45_000)
    });
    const payload = await response.text();
    await writeFile(path.join(results, "messages.log"), `HTTP ${response.status}\n${payload}`, { mode: 0o600 });
    assert.equal(response.status, 200);
    assert.match(payload, /event: message_stop/);
    const text = payload.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)))
      .map((event) => event.delta?.text || event.content_block?.text || "").join("");
    assert.equal(text.trim(), marker);
  });

  await check("claude-code-via-codex", async () => {
    const clientEnv = { ...process.env, CLAUDE_CONFIG_DIR: path.join(workspace, "claude"),
      ANTHROPIC_BASE_URL: gatewayUrl, ANTHROPIC_AUTH_TOKEN: clientKey };
    for (const key of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
      delete clientEnv[key];
    }
    const result = await exec("claude", ["--bare", "-p", "--tools", "", "--model", selector,
      "--output-format", "json", "--no-session-persistence", prompt],
    { cwd: workspace, env: clientEnv, timeout: 90_000 });
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.is_error, false);
    assert.equal(reply.result.trim(), marker);
  });
  exitCode = 0;
} catch (error) {
  await writeFile(path.join(results, "client-error.log"), `${error.message}\n${error.stderr || ""}\n${error.stdout || ""}`, { mode: 0o600 });
  console.error(`Не прошёл живой тест Codex. Подробности в ${results}`);
  process.exitCode = 1;
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    const deadline = setTimeout(() => server.kill("SIGKILL"), 4_000);
    try { await exited; } finally { clearTimeout(deadline); }
  }
  await gatewayLog?.close();
  await rm(workspace, { recursive: true, force: true });
  const receipt = path.join(results, "receipt.json");
  await writeFile(receipt, JSON.stringify({ exitCode, durationMs: Math.round(performance.now() - startedAt), checks }, null, 2));
  console.log(`Receipt ${receipt}`);
}
