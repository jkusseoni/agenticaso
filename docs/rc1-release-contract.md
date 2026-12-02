# RC1 release contract

This file names configuration and release steps. It does not contain live secrets.
Private Beta remains NO-GO. This contract does not claim production readiness.

## Verified local results (Phase 5B.3)

Recorded on worktree `C:\Users\LL\agenticaso-rc1`, branch `integration/rc1-security-upgrade`, checkpoint HEAD `af8e6d350b820c72836b267a4eacbd9ccffe2238`. This phase did not start PostgreSQL, did not contact production/Neon/Vercel, and did not commit.

- Targeted lockfile-only remediation: `cross-spawn` `7.0.6` → `7.1.0`, `ws` `8.21.3` → `8.23.0`. `package.json` dependency declarations are unchanged. No overrides. No Prisma, MCP SDK, Google GenAI, Next.js, React, Clerk, or Paddle upgrade.
- Fresh `npm audit --omit=dev --json`: 0 critical, 4 high, 0 moderate. The four highs are the Prisma 6.19.3 CLI/`@prisma/config` chain. `ws` and `cross-spawn` are absent from this report.
- Fresh `npm audit --json`: 0 critical, 4 high, 7 moderate. The seven moderates are the `typescript-eslint` / `minimatch` dev chain.
- Custom migration checksum guards now accept the verified LF and CRLF representations of the same approved SQL. Applied migration files were not edited. `core.autocrlf` and `.gitattributes` were not changed.
- Isolated PostgreSQL 18.6 on `127.0.0.1:55432` was started for Phase 5B.4 only. Installed Prisma 6.19.3 schema-engine `c2990dca591cba766e3b7ef5d9e8a84796e47ab7` reported 24 migrations and “Database schema is up to date” for both the Windows CRLF working-tree inventory and a temporary LF Git-blob inventory outside the repository. Live-database vs schema diffs reported no difference. Stored `_prisma_migrations.checksum` values remained the 24 CRLF hashes. No migrate deploy, no shadow database, no row mutation.
- Offline `npm test`: 579/579 across 57 named files. Exported HTTP route-handler tests: 6/6. MCP, durable rate-limit, Gemini mocked provider, provider timeout/retry, budget, and checksum portability extras: 67/67. Production build passed. GitHub CI and browser staging acceptance remain pending. Website-slot recovery remains a product-owner decision.

## Verified local results (Phase 5A.3 and 5B)

Recorded on worktree `C:\Users\LL\agenticaso-rc1`, branch `integration/rc1-security-upgrade`, parent `ebffc05c7a4c14093195a9fccd32ed36f4e4717b`.

- Offline tests: 571/571 (`npm test`, 56 named files). This includes the production-loader refusal added during local commit review. Do not add the 153 PostgreSQL tests or the 6 exported route tests into that number.
- Exported HTTP route-handler tests: 6/6.
- Isolated PostgreSQL integration tests: 153/153, sequential, `--test-concurrency=1`.
- Invalid TechnicalReport row rejection: 44/44 (SQLSTATE `23514`, `23503`, `23505`).
- Migration history on the isolated verification database: 24 finished, zero failed.
- `npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --exit-code`: empty.
- Production build: passed. `npm run build` is `prisma generate && next build`. It does not apply migrations.
- Isolated PostgreSQL 18.6 on `127.0.0.1:55432` was stopped after verification. Port 55432 remains closed for this review. Do not start it for local commit review.
- Recovery backup remains outside the repository: `C:\Users\LL\rc1-phase5a3-evidence\agenticaso_rc1_verification-opening.dump`.
- Phase 5A.3 evidence logs remain outside the repository.

## Trusted browser origin

Session-authenticated mutations accept a browser request only when:

- `Content-Type` is `application/json` and the body is at most 32 KB.
- `Sec-Fetch-Site` is absent or `same-origin`. `cross-site` and `same-site` are rejected.
- In production, `NEXT_PUBLIC_SITE_URL` is a valid https origin and the `Origin` header matches it exactly.
- `x-forwarded-host` is not used.

Public `POST /api/scan`, signed Paddle webhooks, MCP bearer calls, and `POST /api/internal/monitoring/run` keep their own authentication. They do not use this browser check.

## Scheduler

Automatic monitoring is not active until an operator configures it.

- Method: `POST` only. `GET` returns 405.
- Path: `/api/internal/monitoring/run`
- Authorization: `Authorization: Bearer <CRON_SECRET>`
- Missing or blank `CRON_SECRET`: 503, and no database work.
- Success body: `ok`, `processed`, `completed`, `skipped`, `failed`, and `rateLimitCleanup`.
- Each invocation processes at most one due monitor. The route `maxDuration` is 300 seconds.
- A failed item is logged without the secret and counted as failed. The scheduler may retry the same schedule key; the durable claim prevents a second charge for the same attempt.
- Do not register this path as a Vercel Cron job. Vercel Cron sends `GET`.
- Customer copy says a saved schedule runs automatically only after this scheduler is activated. Run Now remains a dashboard action.

## Deployment order

`npm run build` generates the Prisma client and builds Next.js. It does not migrate. `npm run db:deploy` is the only approved migration command: it reviews migration SQL, runs `prisma migrate deploy`, then checks the live catalog.

1. Review the commit and the required CI checks.
2. Confirm the target database host, name, and migration history.
3. Take a restorable backup before the migration.
4. Record unresolved visibility and monitoring reservations. Do not release them as part of deploy.
5. Pause the monitoring scheduler so no worker is inside a claim.
6. Run `npm run db:deploy` against that target.
7. Confirm the catalog safety check printed by that command.
8. Deploy the application build that matches the reviewed commit.
9. Smoke-test sign-in, a public scan, a saved audit read, and checkout availability. Do not send a live provider call until the provider smoke is explicitly approved.
10. Roll forward if a migration has been applied. Do not return an older worker to a database that already has durable execution rows the old worker cannot read.

## Technical report persistence

Migration 24, `20261201120000_technical_report_persistence`, is written and was applied on the isolated verification database only. It has not been applied to production or Neon. Approved SHA-256 values are CRLF `078ba6ce78ac63ba8c7a45187ab7f9977fafba3bedf25105b2725a1a17a1b650` (4634 bytes, Windows working tree) and LF `5b73b630bbffc409d4aa814a5c822edb3132029310a2f816bee51dd70bf30db5` (4516 bytes, git blob). Do not edit it. Do not create migration 25.

It adds `TechnicalReport`, owned by both `Workspace` and `Website` through a composite website foreign key. Deleting a website or workspace deletes its technical reports. The idempotency key is unique inside the workspace. Completed rows require each score to be non-null and between 0 and 100, JSON findings and issues arrays, an evidence object, and a non-empty verdict and scan scope. Pending rows keep an execution fence and lease. Completed and failed rows clear both. Pending and failed rows cannot carry scan results.

`Audit` remains the AI visibility and monitoring record. A technical save does not create `AiTest` rows, usage reservations, provider spend, or paid audit counters. Isolated PostgreSQL verification showed that accounting isolation. `persistCompletedAudit` still requires `v2Payload.byQuestion` and is not the technical writer.

The homepage keeps the public scan in the browser. Saving is a signed-in action and runs a fresh server-side technical scan. Dashboard history keeps AI visibility and monitoring audits in their existing list and shows saved technical reports in a separate Technical Readiness section.

## Migration integrity

Launch base directories: 17. RC1 adds seven additive migrations and does not rewrite 1–23:

1. `20261120110000_ai_provider_budget`
2. `20261129190000_report_email_verification`
3. `20261129203000_request_rate_bucket`
4. `20261129220000_monitoring_execution`
5. `20261130093000_monitoring_recovery_review`
6. `20261130153000_visibility_durable_settlement`
7. `20261201120000_technical_report_persistence`

Migration 23 approved SHA-256 values remain CRLF `87c99739219335e8b01ef6c6e8a71d53e377989ba5022de1ddf86a4d08215c70` and LF `d3edf271a0070f30f77ee7e7c1e2caed344c7fb9cc22aabcd2e4d04e2d999ebd`. All 24 committed migration blobs are LF; the Windows working tree is the CRLF representation of those blobs. Custom verification accepts only those two hashes per directory. It does not accept arbitrary stored checksums and does not derive the trusted hash from the file under test.

The catalog safety gate maps PostgreSQL `pg_get_constraintdef` rewrites (`BETWEEN` as `>=`/`<=`, `IN` as `= ANY (ARRAY[...])`, jsonpath spacing, `::jsonpath`) back to the source predicates. That comparison does not weaken CHECK text. Prisma 6.19.3 sends each migration file as one simple query. Migration files contain no `BEGIN`/`COMMIT`. A failed apply leaves `_prisma_migrations` without a finished row for that directory. Roll forward after a finished row. Do not resolve a failed migration as rolled back without restoring from backup.

Website-slot lock contention was exercised on the isolated database with a real `Workspace` `FOR UPDATE` wait (`waitForBlocked`), not a fake lock table.

## Website allocation limitations

These are existing product limitations. Entitlement numbers and billing settlement are unchanged.

1. A failed technical or visibility scan can leave an allocated `Website` row that consumes a slot. The current product has no authenticated customer website-removal API. `Website` deletion is blocked by `ON DELETE RESTRICT` from `MonitoringExecution`, `VisibilityUsageOperation`, and `MonitoringRecoveryReview`. `TechnicalReport` and `Audit` cascade. Refund copy states that cancellation does not delete websites. Classification: requires explicit product-owner decision. Unsafe cascading deletion is out of scope.
2. Entitlement limits are read from the current subscription snapshot before the workspace row lock. Website counts are re-read under that lock. A concurrent paid-to-free downgrade during an in-flight allocation can still authorize a website against the earlier higher snapshot. A concurrent upgrade in the same window fails closed. Classification: acceptable documented limitation for RC1.

## Dependency advisories

Prisma 6.19.3 is unchanged. Prisma 7 is not approved. No dependency override is approved. Do not run `npm audit fix --force`. Remaining findings below are recorded, not accepted.

Phase 5B.3 compatible lockfile patches, confirmed by `npm ci` plus `npm ls` / `npm explain`:

- `ws` `8.23.0` via `@google/genai@2.16.0`. GHSA-37g9-w4hg-h9qr is absent from the fresh production and full audits.
- `cross-spawn` `7.1.0` via `@modelcontextprotocol/sdk@1.32.2` and `eslint@9.39.5` (deduped). GHSA-ghv9-86vm-4v8m is absent from the fresh production and full audits.

Fresh `npm audit --omit=dev --json`: 0 critical, 4 high, total 4. Fresh `npm audit --json`: 0 critical, 4 high, 7 moderate, total 11.

Remaining production highs, Prisma CLI/build/migration exposure only:

- `deepmerge-ts` 7.1.5, GHSA-ggr8-5vv4-36mx / CVE-2026-40345, stack exhaustion on recursive object graphs. Path: `prisma@6.19.3` → `@prisma/config@6.19.3` → `deepmerge-ts@7.1.5`. Not an application JSON parser.
- `effect` 3.21.0, GHSA-7589-6fvf-x4pw / CVE-2026-121707, ReDoS in `Schema.TemplateLiteral`. Same Prisma config path.
- `@prisma/config` 6.19.3, high through the two advisories above. Range `>=6.13.0-dev.1`.
- `prisma` 6.19.3, high through `@prisma/config`. npm `fixAvailable` is `prisma@7.10.1` (semver major).

Prisma 7.10.1 is not a complete remediation according to current registry metadata: `@prisma/config@7.10.1` pins `deepmerge-ts@8.0.2` (outside GHSA-ggr8 `<8.0.0`) and `effect@3.20.0` (still inside GHSA-7589 `<=3.22.0`). The first patched `effect` on the 3.x line is `3.22.1`. Reaching that still requires a Prisma major-version migration or an override, neither of which is approved.

Additional full-audit (dev) findings, not in `--omit=dev`:

- `minimatch` 7.0.0–11.0.7 through `@typescript-eslint/typescript-estree`, GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4, plus the wrapping `typescript-eslint` packages. ESLint/dev only.

Next.js `16.4.6` still vendors unversioned `next/dist/compiled/cross-spawn` and `next/dist/compiled/ws`. Those copies are outside the npm advisory graph and were not changed.

Status: compatible `ws` and `cross-spawn` patches applied. Remaining Prisma CLI highs and the ESLint/dev moderates are recorded, not accepted. Private Beta remains NO-GO.

## CI database target

GitHub Actions application tests use `RC1_CI_DATABASE_URL` only when `CI=true` and `GITHUB_ACTIONS=true`. The local guard remains `127.0.0.1:55432`, database `agenticaso_rc1_verification`, role `agenticaso_test_admin`. The CI URL is `127.0.0.1:5432`, database `agenticaso_ci`, role `ci`. Bootstrap credentials stay in the workflow step that creates the role and applies migrations. Application tests do not receive that URL.

The disposable PostgreSQL 18 service applies the full 24-file history, including migration 24. Catalog verification runs after grant. PostgreSQL suites run sequentially. The technical report suite runs with `RC1_RUN_TECHNICAL_REPORT_POSTGRES=1`. Mocked providers and empty email keys remain enforced. The Next.js route test loader refuses `NODE_ENV=production` and `VERCEL_ENV=production`. Custom CI checksum comparison accepts the approved LF or CRLF stored hash for each of the 24 names.

Installed Prisma 6.19.3 schema-engine commit `c2990dca591cba766e3b7ef5d9e8a84796e47ab7` includes `script_matches_checksum`: it hashes the script as read, then also hashes CRLF→LF and LF→CRLF. Phase 5B.4 proved that against the existing isolated database: CRLF inventory and LF blob inventory both reported 24 applied migrations and no pending work. `--from-migrations` diffs require a shadow database URL and were not used. Live `--from-url` vs schema diffs reported no difference. Stored checksums were unchanged.

## Staging acceptance

Do not run these against production during the source phase. GitHub Actions has not been triggered for this local checkpoint. Live CI execution and browser staging acceptance remain pending.

- Next server with mocked Clerk: signed-out visibility POST is 401; same-origin Pro POST forwards the server workspace and the original idempotency key.
- Browser, desktop and mobile: technical scan, sign-in return URL, one attempt key, duplicate click ignored, reload keeps the key, dashboard opens the saved audit.
- Cross-workspace audit, fix, export, and alert calls return 404.
- Paddle sandbox checkout and a signed webhook. Resend uses a test recipient.
- One bounded Gemini `gemini-3.6-flash` call and one gateway call each for `openai/gpt-4o-mini` and `perplexity/sonar`, with the kill switch ready. Live provider availability is unverified.
- MCP with `MCP_ENABLED=true` and a test pepper.
- One authenticated scheduler POST with a test `CRON_SECRET`, then stop it.

## Forward recovery

After migration 24 exists on a target:

- Keep unresolved visibility and monitoring reservations. Do not auto-release them during deploy.
- Restore from the restorable backup if apply fails before a finished `_prisma_migrations` row.
- Roll forward if the finished row exists. An older application worker must not run against durable execution rows it cannot read.
- Refresh remote-tracking refs before push or pull request creation. Proposed PR base is `integration/agenticaso-launch-20261103`, not `main`. Local `origin/integration/agenticaso-launch-20261103` previously matched `ebffc05` and may be stale relative to GitHub.
