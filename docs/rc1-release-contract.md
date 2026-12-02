# RC1 release contract

This file names configuration and release steps. It does not contain live secrets.
Private Beta remains NO-GO. This contract does not claim production readiness.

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

Migration 24, `20261201120000_technical_report_persistence`, is written and was applied on the isolated verification database only. It has not been applied to production or Neon. SHA-256 of the applied SQL is `078ba6ce78ac63ba8c7a45187ab7f9977fafba3bedf25105b2725a1a17a1b650`. File size is 4634 bytes. Do not edit it. Do not create migration 25.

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

Migration 23 SHA-256 remains `87c99739219335e8b01ef6c6e8a71d53e377989ba5022de1ddf86a4d08215c70`.

The catalog safety gate maps PostgreSQL `pg_get_constraintdef` rewrites (`BETWEEN` as `>=`/`<=`, `IN` as `= ANY (ARRAY[...])`, jsonpath spacing, `::jsonpath`) back to the source predicates. That comparison does not weaken CHECK text. Prisma 6.19.3 sends each migration file as one simple query. Migration files contain no `BEGIN`/`COMMIT`. A failed apply leaves `_prisma_migrations` without a finished row for that directory. Roll forward after a finished row. Do not resolve a failed migration as rolled back without restoring from backup.

Website-slot lock contention was exercised on the isolated database with a real `Workspace` `FOR UPDATE` wait (`waitForBlocked`), not a fake lock table.

## Website allocation limitations

These are existing product limitations. Entitlement numbers and billing settlement are unchanged.

1. A failed technical or visibility scan can leave an allocated `Website` row that consumes a slot. The current product has no authenticated customer website-removal API. `Website` deletion is blocked by `ON DELETE RESTRICT` from `MonitoringExecution`, `VisibilityUsageOperation`, and `MonitoringRecoveryReview`. `TechnicalReport` and `Audit` cascade. Refund copy states that cancellation does not delete websites. Classification: requires explicit product-owner decision. Unsafe cascading deletion is out of scope.
2. Entitlement limits are read from the current subscription snapshot before the workspace row lock. Website counts are re-read under that lock. A concurrent paid-to-free downgrade during an in-flight allocation can still authorize a website against the earlier higher snapshot. A concurrent upgrade in the same window fails closed. Classification: acceptable documented limitation for RC1.

## Dependency advisories

`npm audit --omit=dev` findings below are pending explicit risk acceptance or remediation. This record is not an owner acceptance. Dependency versions are unchanged. Prisma 7 is not approved. No dependency override is approved. Do not run `npm audit fix --force`.

Recorded Prisma CLI path (four high findings named for owner decision):

- `deepmerge-ts` 7.1.5, GHSA-ggr8-5vv4-36mx / CVE-2026-40345, stack exhaustion on recursive object graphs. Path: `@prisma/client` → `prisma@6.19.3` → `@prisma/config@6.19.3` → `deepmerge-ts@7.1.5`. Exposure: Prisma CLI and config merge, not application JSON parsers. npm remediation: Prisma 7.10.1 (semver major). Release impact: blocked without an approved Prisma 7 migration.
- `effect` 3.21.0, GHSA-7589-6fvf-x4pw / CVE-2026-121707, ReDoS in `Schema.TemplateLiteral`. Same Prisma config path. npm remediation: Prisma 7.10.1. Direct `effect@3.22.1` is not reachable without changing Prisma.
- `@prisma/config` 6.19.3, high through the two advisories above. Range `>=6.13.0-dev.1`. Path: `prisma@6.19.3`.
- `prisma` 6.19.3, high through `@prisma/config`. npm fixAvailable `prisma@7.10.1`.

Additional `npm audit --omit=dev` findings on this tree, also pending:

- `ws` 8.21.3, high, GHSA-37g9-w4hg-h9qr / CVE-2026-140009, unbounded automatic pong buffering. Path: `@google/genai@2.16.0` → `ws`. Exposure: Gemini SDK websocket peers. Patched `ws@8.23.0` is available; not applied.
- `cross-spawn` 7.0.6, critical, GHSA-ghv9-86vm-4v8m / CVE-2026-137199, Windows command injection when spawning batch files. Path: `@modelcontextprotocol/sdk@1.32.2` → `cross-spawn`. Exposure: MCP SDK process spawn on Windows. Patched `cross-spawn@7.1.0` is available; not applied.

Status: PENDING EXPLICIT RISK ACCEPTANCE OR REMEDIATION.

## CI database target

GitHub Actions application tests use `RC1_CI_DATABASE_URL` only when `CI=true` and `GITHUB_ACTIONS=true`. The local guard remains `127.0.0.1:55432`, database `agenticaso_rc1_verification`, role `agenticaso_test_admin`. The CI URL is `127.0.0.1:5432`, database `agenticaso_ci`, role `ci`. Bootstrap credentials stay in the workflow step that creates the role and applies migrations. Application tests do not receive that URL.

The disposable PostgreSQL 18 service applies the full 24-file history, including migration 24. Catalog verification runs after grant. PostgreSQL suites run sequentially. The technical report suite runs with `RC1_RUN_TECHNICAL_REPORT_POSTGRES=1`. Mocked providers and empty email keys remain enforced. The Next.js route test loader refuses `NODE_ENV=production` and `VERCEL_ENV=production`.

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
