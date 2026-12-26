import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { RequestLogStore } from "@ccr/core/observability/request-log-store.ts";

function record(store, id) {
  return store.record({
    completedAt: new Date().toISOString(),
    durationMs: 42, method: "POST", path: "/v1/messages", providerName: "test-provider",
    requestBody: Buffer.from(JSON.stringify({ model: "fixture-model", messages: [{ role: "user", content: "x".repeat(220000) }] })),
    requestHeaders: { "content-type": "application/json" }, requestId: id,
    responseBodyText: JSON.stringify({ model: "fixture-model", content: "answer" }),
    responseHeaders: { "content-type": "application/json" },
    startedAt: new Date().toISOString(), statusCode: 200, url: "http://127.0.0.1/v1/messages",
    captureBody: true,
  });
}
function restoreEnv(value) {
  if (value === undefined) delete process.env.CCR_REQUEST_LOG_RETENTION_DAYS;
  else process.env.CCR_REQUEST_LOG_RETENTION_DAYS = value;
}
const scratch = path.join(process.cwd(), ".tmp");
mkdirSync(scratch, { recursive: true });

test("explicit persistent retention survives local day rollover and reopening, including external bodies", async t => {
  const previous = process.env.CCR_REQUEST_LOG_RETENTION_DAYS;
  const dir = mkdtempSync(path.join(scratch, "ccr-retention-test-"));
  const file = path.join(dir, "request-logs.sqlite");
  let store;
  try {
    process.env.CCR_REQUEST_LOG_RETENTION_DAYS = "0";
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-11T12:00:00Z") });
    store = new RequestLogStore(file);
    await record(store, "fixture-original");
    let page = await store.list();
    assert.equal(page.items.length, 1);
    const item = page.items[0];
    const ref = item.requestBody.bodyRef;
    assert.ok(ref);
    const body = path.join(dir, "request-log-bodies", ref.slice(0, 2), ref);
    assert.ok(existsSync(body));
    t.mock.timers.setTime(Date.parse("2026-01-12T12:00:00Z"));
    await record(store, "fixture-next-day");
    page = await store.list();
    assert.equal(page.items.length, 2);
    await store.close(); store = undefined;
    t.mock.timers.setTime(Date.parse("2026-04-12T12:00:00Z"));
    store = new RequestLogStore(file);
    page = await store.list();
    assert.equal(page.items.length, 2);
    const detail = await store.getDetail({ id: item.id });
    assert.ok(detail);
    assert.equal(detail.requestBody.bodyRef, ref);
    assert.ok(existsSync(body));
  } finally {
    await store?.close();
    restoreEnv(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});
test("default retains today's records and positive retention days keep prior days", async t => {
  const previous = process.env.CCR_REQUEST_LOG_RETENTION_DAYS;
  const dir = mkdtempSync(path.join(scratch, "ccr-retention-window-test-"));
  let store;
  try {
    process.env.CCR_REQUEST_LOG_RETENTION_DAYS = "3";
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-11T12:00:00Z") });
    store = new RequestLogStore(path.join(dir, "request-logs.sqlite"));
    await record(store, "first-day");
    t.mock.timers.setTime(Date.parse("2026-01-12T12:00:00Z"));
    await record(store, "second-day");
    assert.equal((await store.list()).items.length, 2);
    t.mock.timers.setTime(Date.parse("2026-01-13T12:00:00Z"));
    await record(store, "third-day");
    assert.equal((await store.list()).items.length, 3);
    t.mock.timers.setTime(Date.parse("2026-01-14T12:00:00Z"));
    assert.equal((await store.list()).items.length, 2);
    await store.close(); store = undefined;
    delete process.env.CCR_REQUEST_LOG_RETENTION_DAYS;
    store = new RequestLogStore(path.join(dir, "request-logs.sqlite"));
    assert.equal((await store.list()).items.length, 0);
  } finally {
    await store?.close();
    restoreEnv(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});
