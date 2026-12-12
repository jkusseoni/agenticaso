# Deferred Phase 7.1 assertions

These files are **not executed coverage**. They are **not** listed in the 13-file `npm test` script in `package.json`.

## Original locations

- `lib/billing/__tests__/phase71-monitoring.test.js`
- `lib/billing/__tests__/phase71-safe-error.test.js`

## New locations

- `lib/billing/deferred-tests/phase71-monitoring.deferred.js`
- `lib/billing/deferred-tests/phase71-safe-error.deferred.js`

Relative imports are unchanged (`../../monitoring/run.js`, `../../api/safe-error.js`) because `deferred-tests/` is a sibling of `__tests__/`.

## Missing implementations

| File | Import |
|------|--------|
| `phase71-monitoring.deferred.js` | `lib/monitoring/run.js` (`claimMonitoringExecution`) |
| `phase71-safe-error.deferred.js` | `lib/api/safe-error.js` (`sanitizeErrorMessage`) |

Neither module exists on this PR9 tree or the compared production main snapshot used for this work.

## Original assertion purpose

- **Monitoring:** `claimMonitoringExecution` must claim the first run and refuse a second concurrent claim with `already_running`, with a single `updateMany`.
- **Safe error:** `sanitizeErrorMessage` must replace secret-like strings with `Request failed.` and leave the existing rate-limit user message unchanged.

## Why they are unavailable

The tests import production modules that are not present. Implementing stubs would fake RC1 behavior. They were already excluded from the `npm test` file list; they remain excluded here.

## Automatic discovery (Node.js 24.16.0)

Installed Node.js v24.16.0 documents default `--test` discovery as files matching:

- `**/*.test.{cjs,mjs,js}`
- `**/*-test.{cjs,mjs,js}`
- `**/*_test.{cjs,mjs,js}`
- `**/test-*.{cjs,mjs,js}`
- `**/test.{cjs,mjs,js}`
- `**/test/**/*.{cjs,mjs,js}`

plus TypeScript variants unless `--no-strip-types` is supplied.

These deferred files use the `.deferred.js` suffix under `deferred-tests/` (not a directory named `test`). That combination is outside those patterns. Evidence: Node.js v24.x test runner documentation (“Running tests from the command line”), not a live `node --test` discovery run.

If Node’s default patterns change, re-check before relying on path exclusion alone.

## Restoring when RC1 supplies implementations

1. Confirm `lib/monitoring/run.js` and `lib/api/safe-error.js` exist and match the imported APIs.
2. Move the files back to `lib/billing/__tests__/` with `*.test.js` names (or add explicit paths).
3. Add those paths to the `package.json` `test` script only after a dedicated review.
4. Run the existing 13-file `npm test` plus the restored files in a credential-isolated child environment.
5. Do not treat a successful restore as Private Beta or production go.
