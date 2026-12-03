import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("a technical report is stored separately from a visibility audit", () => {
  const schema = readFileSync("prisma/schema.prisma", "utf8");
  const persist = readFileSync("lib/db/persist.js", "utf8");
  const model = schema.slice(schema.indexOf("model TechnicalReport"), schema.indexOf("model ReportEmailLead"));
  assert.match(model, /model TechnicalReport/);
  assert.equal(model.includes("mentionShare"), false);
  assert.equal(model.includes("model AiTest"), false);
  assert.match(schema, /model Audit/);
  assert.match(schema, /mentionShare\s+Float\?/);
  assert.match(schema, /No relation to Workspace or Website/);
  assert.match(persist, /v2Payload\?\.byQuestion/);
  assert.match(model, /onDelete: Cascade/);
  assert.match(model, /TechnicalReport_workspace_key/);
  assert.match(model, /websiteId\s+String\?/);
  assert.match(schema, /model WebsiteCapacityReservation/);
  assert.match(schema, /WebsiteCapacityReservation_workspace_purpose_key/);
  assert.match(schema, /TechnicalReport_website_required_when_completed/);
});
