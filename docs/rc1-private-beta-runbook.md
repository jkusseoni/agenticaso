# RC1 Private Beta runbook

Private Beta remains NO-GO until an owner explicitly authorizes cutover.
This runbook describes supported operations only. It does not add recovery
capabilities that the application does not implement.

Do not connect to production, Neon, or PostgreSQL on 5432 from a local
checkpoint. Do not send live provider calls or email until a named smoke is
approved.

## 1. Held capacity investigation

A visibility check that reached provider-start moves
`WebsiteCapacityReservation` from `reserved` to `held`. Held rows occupy a
website slot. They have no lease and are not listed by expired-reserved
recovery.

Investigate, in order:

1. Identify the workspace (Clerk user id → `Workspace.id`). Do not take a
   customer-supplied workspace id as proof of ownership.
2. Read `VisibilityUsageOperation` for that workspace: `status`,
   `providerStartedAt`, `auditId`, `requestFingerprint`, `idempotencyKey`.
3. Read the matching `WebsiteCapacityReservation` (`purpose = 'visibility'`).
   Confirm `status`, `domain`, `leaseExpiresAt` (must be null when held), and
   `websiteId` (must be null when held).
4. Classify:
   - `reserved` + no `providerStartedAt`: unstarted. Customer recovery may
     release usage and reserved capacity together after lease expiry.
   - `held` + `providerStartedAt` + no audit: provider-started, not persisted.
     Occupies the slot. **Do not release.**
   - `held` + `auditId`: persist may still need materialize/settle. Recovery
     may materialize from trusted evidence; it still must not release held
     capacity.
   - `materialized`: occupancy is the Website row.
   - `released`: does not occupy.
5. Record the operation id, reservation id, domain, and timestamps in the
   incident log. Do not print secrets, raw answers, or API keys.

Blocker string from recovery: `held_capacity_release_not_authorized`.

## 2. Authorized operator review and audit trail

Supported operator surfaces:

- Monitoring reconciliation: `POST /api/internal/monitoring/reconcile`.
  Clerk session is required before any lock. The body cannot choose the
  operator. The monitoring cron secret is not an authorization input.
  Visibility recovery grants do not authorize this route.
- Visibility recovery HOLD recording exists in library form
  (`recordVisibilityRecoveryHold` / session wrappers). Production Clerk RBAC
  for visibility recovery is **not activated**. Ordinary sign-in does not
  confer recovery-admin privilege.
- `inspectMonitoringExecution` is a library inspector. It must not return
  fences or secrets to a customer.

Append-only review rows (`MonitoringRecoveryReview`, visibility recovery
audit) are the audit trail. Do not update or delete historical review rows.

## 3. Terminal held-capacity release is not supported

**RC1 cannot terminal-release held website capacity.**

- Customer release of a provider-started visibility operation returns
  `under_review`. The capacity row stays `held`.
- Lease expiry never releases held rows.
- Operator HOLD reviews do not change occupancy.
- `releaseVisibilityCapacityReservation` updates `reserved` rows only.

Do not implement an ad-hoc SQL `UPDATE ... SET status = 'released'` for held
rows. That would drop occupancy without a product-authorized path and can
allow a second domain at the same plan limit.

## 4. No manual database deletion or unsafe reservation release

Forbidden without a separate owner-approved change:

- `DELETE` from `WebsiteCapacityReservation`, `VisibilityUsageOperation`,
  `MonitoringExecution`, `Website`, or `_prisma_migrations`
- Forcing `status = 'released'` on a held row
- Deleting a `Website` to free a slot (`ON DELETE RESTRICT` from durable
  children is intentional)
- Restoring an older application worker onto a database that already has
  schema-25 durable rows

Allowed: restore from a restorable backup taken **before** a failed
`migrate deploy` that did not finish a `_prisma_migrations` row. After a
finished row, roll forward.

## 5. Billing acknowledgment-loss handling

If a client or worker cannot tell whether a write committed:

- Treat billing as `unconfirmed` or `under_review`.
- Do not start another provider wave on the same idempotency key.
- Do not release reserved or held usage to “fix” the ambiguity.
- Do not tell the customer to retry as a new check.
- Replay of the same key must not double-charge. Settlement commits at most
  once from `reserved` to `committed`.

Customer copy: do not start another check for this result. Support must not
advise a second paid scan while the original key is unresolved.

## 6. Customer-support escalation

1. Confirm the Clerk account and the domain the customer named. Do not ask
   them for secrets, API keys, or raw model text.
2. Look up occupancy: Website count plus reserved/held domains.
3. If the complaint is “I cannot add another site”:
   - Occupied by a live Website: expected until a product removal API exists.
   - Occupied by `reserved` past lease: recovery may release unstarted
     visibility with usage; technical reserved recovery is the technical
     report path.
   - Occupied by `held`: escalate as held-capacity incident. Do not promise
     a slot will free. Do not instruct SQL.
4. If the complaint is double charge or missing result: follow
   acknowledgment-loss handling. Collect operation/attempt timestamps only.
5. If the complaint is a missing email report: confirm `RESEND_API_KEY` was
   intentionally unset. Do not send a live email to debug.

## 7. Provider kill-switch procedure

Immediate stop (no deploy required if env can be changed):

1. Set `AI_PROVIDER_KILL_SWITCH=on` (also accepts `true` or `1`).
2. Confirm `AI_PROVIDER_EXECUTION` is not `enabled`, or leave the kill
   switch on even if it is.
3. Do not remove provider API keys from the process as the only control;
   the kill switch is read on every outbound attempt.

To resume, an owner must explicitly set `AI_PROVIDER_KILL_SWITCH` off/unset
and `AI_PROVIDER_EXECUTION=enabled`. Private Beta default is both unset
(providers disabled).

## 8. Required environment configuration

Staging and Private Beta:

| Variable | Required value |
|---|---|
| `STORE_RAW_ANSWERS` | `false` |
| `AI_PROVIDER_EXECUTION` | unset / not `enabled` until a named smoke |
| `AI_PROVIDER_KILL_SWITCH` | unset, or `on` during an incident |
| `RESEND_API_KEY` | unset until a named test recipient |
| `MCP_ENABLED` | `false` unless a named MCP staging test |
| `CRON_SECRET` | set only if the scheduler is intentionally on |

Database URLs, Clerk, and Paddle secrets stay server-only. Never
`NEXT_PUBLIC_*` for secrets. `npm run build` must use inert
`DATABASE_URL`/`DIRECT_URL` placeholders, not production.

Code default for `STORE_RAW_ANSWERS` is store-when-unset. Staging and
Private Beta **must** set the string `false`. Do not rely on the code
default.

## 9. Staging smoke-test checklist

Do not run against production.

- [ ] `STORE_RAW_ANSWERS=false`
- [ ] Providers disabled; no live Gemini/OpenAI/Perplexity call
- [ ] Signed-out visibility POST is 401
- [ ] Signed-in same-origin visibility POST forwards the server workspace and original idempotency key
- [ ] Duplicate click / reload keeps the attempt key; a second key stays blocked while unresolved
- [ ] Saved audit GET omits raw answers (`hasAnswer` only)
- [ ] Cross-workspace audit/fix/export/alert is 404
- [ ] Technical scan save occupies capacity; a second new domain at Free limit is 402
- [ ] Dashboard production build has no Prisma or `dns/promises` in client chunks
- [ ] Scheduler remains off unless a single authenticated POST is part of the named plan, then stop it

## 10. Rollback and incident escalation

- Migration apply failed with no finished `_prisma_migrations` row: restore
  the pre-deploy backup. Do not mark the migration rolled back by hand.
- Migration finished: roll **forward** with a matching application build.
  Do not run a pre-schema-25 worker against schema-25 rows.
- Application-only incident (providers, email, dashboard): use the kill
  switch and unset email keys. Do not reverse migration 25.
- Escalation path: pause new onboarding (section 11) → kill switch → freeze
  scheduler → preserve held/reserved rows → owner decision. Do not page a
  requirement to “just delete the reservation.”

## 11. Conditions requiring suspension of new Beta onboarding

Stop inviting or activating new Private Beta workspaces when any of these
is true:

- Production build or client-import boundary is red
- Disposable PostgreSQL CI or exported HTTP tests are red
- Held-capacity occupancy is exhausting Free/Pro slots faster than persist
  can materialize, with no owner-approved customer message
- Acknowledgment-loss volume suggests duplicate provider risk (should not
  charge twice; still stop onboarding until classified)
- `STORE_RAW_ANSWERS` is not `false` in the live Private Beta environment
- Provider execution is enabled outside a named, time-bounded smoke
- An operator has used or proposed manual SQL to free slots

Resume only after owner written acceptance.

## Deferred defense-in-depth (owner approval required)

`persistCompletedAudit` still has an unlinked `else` that calls
`allocateOwnedWebsite` without entitlements. Production HTTP, MCP,
monitoring, technical reports, admin, and the closed legacy visibility
route do not use that branch. Direct library calls (including some unit
tests) can still create a Website without a slot check.

Smallest later fix, not authorized in RC1: fail closed unless
`allocatedWebsite`, `executionLink`, or a held/historical `operationLink`
is present, and pass entitlements on the historical allocate path. Do not
implement this without owner approval. Do not treat it as a current
production bypass.

## Related documents

- `docs/rc1-release-contract.md` — checksums, CI gates, deploy order
- `docs/visibility-recovery-clerk-rbac.md` — visibility HOLD RBAC is design-only / not activated
