/**
 * Phase 7.1 sanitized error coverage.
 * Requires lib/api/safe-error.js, which is absent on PR9 and compared main.
 * Not included in npm test until that module exists. Do not treat as skipped coverage.
 * Do not replace with a dummy implementation.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sanitizeErrorMessage } from "../../api/safe-error.js";

describe("sanitized production errors", () => {
  it("strips secrets and stack-like messages", () => {
    assert.equal(sanitizeErrorMessage("postgresql://user:password@host/db"), "Request failed.");
    assert.equal(sanitizeErrorMessage("key sk-abc123 leaked"), "Request failed.");
    assert.equal(sanitizeErrorMessage("Rate limit hit — try later."), "Rate limit hit — try later.");
  });
});
