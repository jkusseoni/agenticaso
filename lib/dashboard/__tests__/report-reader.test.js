import test from "node:test";
import assert from "node:assert/strict";
import { readDashboardReports } from "../report-reader.js";

test("technical history needs no AI audit or billing response", async () => {
  const result = await readDashboardReports({ request: async (path, options) => {
    assert.equal(path, "/api/technical-reports?limit=20");
    assert.equal(options.cache, "no-store");
    return Response.json({ reports: [{ id: "a", status: "completed", overallScore: 0, privateField: "hidden" }] });
  } });
  assert.equal(result.reports[0].overallScore, 0);
  assert.equal(result.reports[0].privateField, undefined);
});
test("only a successful empty list shows empty history", async () => {
  const read = response => readDashboardReports({ request: async () => response });
  assert.deepEqual(await read(Response.json({ reports: [] })), { status: "ready", reports: [] });
  assert.equal((await read(Response.json({}))).status, "unavailable");
  assert.equal((await read(new Response("bad"))).status, "unavailable");
  assert.equal((await read(new Response("", { status: 401 }))).status, "expired");
  assert.equal((await read(new Response("", { status: 503 }))).status, "unavailable");
});
test("detail preserves cancellation, checks the id and maps the report", async () => {
  const signal = new AbortController().signal;
  const read = id => readDashboardReports({ id: "a/b", signal, request: async (path, options) => {
    assert.equal(path, "/api/technical-reports/a%2Fb");
    assert.equal(options.signal, signal);
    return Response.json({ report: { id, status: "completed", overallScore: 41 } });
  } });
  assert.equal((await read("wrong")).status, "unavailable");
  assert.equal((await read("a/b")).reports[0].overallScore, 41);
});
