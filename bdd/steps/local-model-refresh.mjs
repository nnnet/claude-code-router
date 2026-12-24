import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";

const [root, scratch, scripts] = process.argv.slice(2);
const execute = promisify(execFile);
const refresh = join(root, "scripts", "refresh-free-models-claude-code-router.sh");
const input = join(scratch, "input.json");
const initial = join(scratch, "local-initial.json");
const refreshed = join(scratch, "local-refreshed.json");
const rejected = join(scratch, "local-rejected.json");
let ollamaAvailable = true;
let studioModel = "studio/chat";

const fixture = createServer(async (req, res) => {
  let payload;
  switch (req.url) {
    case "/ollama/api/tags":
      payload = { models: ollamaAvailable ? [
        { name: "local-chat:latest" },
        { name: "local-embed:latest" },
        { name: "cloud-chat:latest", remote_model: "actual-cloud" }
      ] : [] };
      break;
    case "/ollama/api/show": {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const { model } = JSON.parse(Buffer.concat(body));
      assert.ok(["local-chat:latest", "local-embed:latest"].includes(model));
      payload = { capabilities: [model === "local-chat:latest" ? "completion" : "embedding"] };
      break;
    }
    case "/studio/api/v1/models":
      payload = { models: [
        { type: "llm", key: studioModel, loaded_instances: [{ id: "studio-alias" }] },
        { type: "embedding", key: "studio/embed" },
        { type: "llm", key: "studio/not-exposed" }
      ] };
      break;
    case "/studio/v1/models":
      payload = { data: [studioModel, "studio-alias", "studio/embed"].map((id) => ({ id })) };
      break;
    default:
      res.writeHead(404).end();
      return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
});

for (const name of ["ollama", "lmstudio"]) {
  const command = `get-free-models-${name}.sh`;
  await symlink(join(root, "scripts", command), join(scripts, command));
}
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
const address = `http://127.0.0.1:${fixture.address().port}`;
const run = (source, output, ...args) => execute(refresh, args, {
  env: {
    ...process.env,
    CCR_CONFIG_INPUT: source,
    CCR_CONFIG_OUTPUT: output,
    CCR_FREE_MODELS_SCRIPT_DIR: scripts,
    CCR_BACKUP_DIR: join(scratch, "backups"),
    BDD_DISCOVERY_CALL_LOG: join(scratch, "local-cloud-calls.tsv"),
    CCR_SKIP_POOL: "1",
    OLLAMA_BASE_URL: `${address}/ollama`,
    LMSTUDIO_BASE_URL: `${address}/studio`,
    OLLAMA_CCR_BASE_URL: "http://router.local:11434",
    LMSTUDIO_CCR_BASE_URL: "http://router.local:1234/v1"
  },
  timeout: 10_000
});

try {
  await run(input, initial, "--platforms", "ollama,lmstudio");
  const providers = JSON.parse(await readFile(initial)).Providers;
  const ollama = providers.find(({ id }) => id === "ollama");
  const studio = providers.find(({ id }) => id === "lmstudio");
  assert.deepEqual(ollama.models, ["local-chat:latest"]);
  assert.deepEqual(studio.models, ["studio-alias", "studio/chat"]);
  assert.equal(ollama.api_base_url, "http://router.local:11434/v1");
  assert.equal(studio.api_base_url, "http://router.local:1234/v1");

  ollamaAvailable = false;
  studioModel = "studio/new";
  await run(initial, refreshed);
  const updated = JSON.parse(await readFile(refreshed)).Providers;
  assert.deepEqual(updated.find(({ id }) => id === "ollama"), ollama);
  assert.deepEqual(updated.find(({ id }) => id === "lmstudio").models, ["studio-alias", "studio/new"]);
  await assert.rejects(run(initial, rejected, "--platforms", "ollama"), { code: 1 });
  await assert.rejects(readFile(rejected), { code: "ENOENT" });
} finally {
  fixture.closeAllConnections();
  await new Promise((resolve) => fixture.close(resolve));
}
