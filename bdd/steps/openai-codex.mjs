import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const script = path.join(root, "scripts", "get-models-openai-codex.sh");
const results = path.join(root, "test-results", "bdd", "openai-codex", randomUUID());
const secrets = {
  web: "fixture-management-key",
  access: "fixture-codex-access-token",
  refresh: "fixture-codex-refresh-token",
  rotated: "fixture-codex-rotated-token",
  other: "fixture-other-provider-key"
};
const existingProvider = { name: "Other", id: "other", api_key: secrets.other, models: ["other-v1"] };
const existingPlugin = { key: "other-plugin", enabled: true };
const codex = {
  id: "fixture-codex",
  kind: "codex",
  importable: true,
  name: "Fixture Codex",
  baseUrl: "https://codex.example/v1",
  protocol: "openai_responses"
};
const nonCodexCandidate = { id: "codex-api", kind: "claude-code", importable: true };
const calls = [];
const checks = [];
let available = true;
let catalogResponse = "upstream";
let models = ["codex-v1", "codex-v2"];
let config = { Providers: [existingProvider], providerPlugins: [existingPlugin], preferredProvider: "Other" };
const catalog = () => ({ models, modelMetadata: { "codex-v1": { contextWindow: 256000 } } });
const pluginTemplates = ["oauth", "oauth-internal"].map((suffix) => ({
  key: `ccr-local-agent-__CCR_PROVIDER_NAME_SLUG__-codex-${suffix}`,
  providerName: suffix === "oauth" ? "__CCR_PROVIDER_NAME__" : "__CCR_PROVIDER_INTERNAL_NAME__",
  codexOauth: { accessToken: secrets.access, refreshToken: secrets.refresh, required: true }
}));

const server = createServer(async (request, response) => {
  try {
    assert.equal(request.url, "/api/ccr/rpc");
    assert.equal(request.headers["x-ccr-web-auth"], secrets.web);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { method, args } = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(method);
    let value;
    switch (method) {
      case "getLocalAgentProviderCandidates":
        value = available ? [nonCodexCandidate, codex] : [nonCodexCandidate];
        break;
      case "probeLocalAgentProvider":
        assert.deepEqual(args, [{ id: codex.id, forceRefresh: calls.at(-2) === "getConfig" }]);
        value = { candidate: catalog(), catalogSource: catalogResponse === "legacy" ? undefined : catalogResponse };
        break;
      case "getConfig":
        value = config;
        break;
      case "importLocalAgentProvider":
        assert.deepEqual(args, [{ id: codex.id, providerNames: ["Other"], forceRefresh: true }]);
        value = {
          catalogSource: catalogResponse === "legacy" ? undefined : catalogResponse,
          provider: { ...catalog(), name: codex.name, baseUrl: codex.baseUrl, protocol: codex.protocol, apiKey: "ccr-local-agent-login" },
          providerPlugins: pluginTemplates
        };
        break;
      case "saveConfig":
        assert.deepEqual(args[1], { applyProfile: false });
        config = args[0];
        value = config;
        break;
      default:
        assert.fail(`Unexpected RPC ${method}`);
    }
    const failed = catalogResponse === "error" && args[0]?.forceRefresh;
    response.writeHead(failed ? 500 : 200, { "content-type": "application/json" });
    const result = failed
      ? { ok: false, error: { message: "Codex model probe returned HTTP 500." } }
      : { ok: true, value };
    response.end(JSON.stringify(result));
  } catch (error) {
    response.writeHead(500);
    response.end();
    console.error(error);
  }
});

async function check(requirement, run) {
  const started = performance.now();
  const receipt = { requirement, worker: "local-1", exitCode: 1 };
  console.log(`START ${requirement} worker=${receipt.worker}`);
  try {
    await run();
    receipt.exitCode = 0;
  } finally {
    receipt.durationMs = Math.round(performance.now() - started);
    checks.push(receipt);
    console.log(`END ${requirement} exit_code=${receipt.exitCode} duration_ms=${receipt.durationMs}`);
  }
}

function assertNoSecrets(result) {
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  for (const secret of Object.values(secrets)) assert.equal(output.includes(secret), false);
}

await mkdir(results, { recursive: true });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const run = (...args) => exec(script, args, { timeout: 5_000, env: {
  ...process.env, CCR_URL: `http://127.0.0.1:${server.address().port}`, CCR_WEB_AUTH_TOKEN: secrets.web
} });
const started = performance.now();
let exitCode = 1;

try {
  await check("REQ-CODEX-001", async () => {
    const formats = {
      table: "MODEL\tCONTEXT\ncodex-v1\t256000\ncodex-v2\t-",
      ids: models.join("\n"),
      "json-ids": models,
      json: { ...catalog(), modelDisplayNames: {} },
      sizes: { "codex-v1": { ctx: 256000 } }
    };
    for (const [format, expected] of Object.entries(formats)) {
      const result = await run("--format", format);
      assertNoSecrets(result);
      assert.deepEqual(typeof expected === "string" ? result.stdout.trim() : JSON.parse(result.stdout), expected);
    }
    assert.equal(calls.every((method) => ["getLocalAgentProviderCandidates", "probeLocalAgentProvider"].includes(method)), true);
  });

  await check("REQ-CODEX-002", async () => {
    calls.length = 0;
    assertNoSecrets(await run("--apply"));
    assert.deepEqual(config.Providers[0], existingProvider);
    assert.deepEqual(config.Providers[1].models, models);
    assert.equal(config.Providers[1].type, codex.protocol);
    assert.equal(config.Providers[1].id, codex.id);
    assert.equal(config.Providers[1].api_base_url, codex.baseUrl);
    assert.equal(config.preferredProvider, "Other");
    assert.equal(config.providerPlugins[1].providerName, codex.name);
    assert.equal(config.providerPlugins[2].providerName, `${codex.id}::${codex.protocol}`);
    const savedPlugins = config.providerPlugins;
    savedPlugins[2].codexOauth.accessToken = secrets.rotated;
    models = ["codex-v1", "codex-v3"];
    assertNoSecrets(await run("--apply"));
    assert.deepEqual(config.Providers.map((provider) => provider.id), ["other", codex.id]);
    assert.deepEqual(config.Providers[1].models, models);
    assert.deepEqual(config.providerPlugins, savedPlugins);
    assertNoSecrets(await run("--apply"));
    assert.equal(calls.filter((method) => method === "importLocalAgentProvider").length, 1);
    assert.equal(calls.filter((method) => method === "saveConfig").length, 2);

    const updated = config;
    config = structuredClone(updated);
    Object.assign(config.Providers[1], {
      id: "legacy-oauth", name: "Legacy provider", api_base_url: "https://legacy.example/v1"
    });
    config.providerPlugins[1].providerName = config.Providers[1].name;
    config.providerPlugins[2].providerName = `${config.Providers[1].id}::${config.Providers[1].type}`;
    const legacy = structuredClone(config);
    calls.length = 0;
    await assert.rejects(run("--apply"), (error) => {
      assertNoSecrets(error);
      assert.match(error.stderr, /Требуется миграция/);
      return true;
    });
    assert.deepEqual(calls, ["getLocalAgentProviderCandidates", "getConfig"]);
    assert.deepEqual(config, legacy);
    config = updated;
  });

  await check("REQ-CODEX-003", async () => {
    calls.length = 0;
    available = false;
    await assert.rejects(run("--apply"), (error) => {
      assertNoSecrets(error);
      assert.equal(error.code, 1);
      assert.match(error.stderr, /CCR не вернул единственного авторизованного кандидата Codex/);
      return true;
    });
    assert.deepEqual(calls, ["getLocalAgentProviderCandidates"]);
  });

  await check("REQ-CODEX-004", async () => {
    available = true;
    const savedConfig = config;
    const beforeImport = { ...config, Providers: [existingProvider], providerPlugins: [existingPlugin] };
    for (const [before, method, result] of [
      [savedConfig, "probeLocalAgentProvider", "error"],
      [beforeImport, "importLocalAgentProvider", "error"],
      [savedConfig, "probeLocalAgentProvider", "local"],
      [beforeImport, "importLocalAgentProvider", "legacy"]
    ]) {
      config = structuredClone(before);
      catalogResponse = result;
      calls.length = 0;
      await assert.rejects(run("--apply"), (error) => {
        assertNoSecrets(error);
        assert.equal(error.code, 1);
        assert.ok(error.stderr.includes(result === "error" ? method : "CCR не подтвердил получение каталога напрямую от Codex"));
        return true;
      });
      assert.deepEqual(calls, ["getLocalAgentProviderCandidates", "getConfig", method]);
      assert.deepEqual(config, before);
    }
  });
  exitCode = 0;
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  const receipt = path.join(results, "receipt.json");
  await writeFile(receipt, JSON.stringify({ exitCode, durationMs: Math.round(performance.now() - started), checks }, null, 2));
  console.log(`Receipt ${receipt}`);
}
