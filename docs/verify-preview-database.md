# Dedicated Neon staging identity check

Live verification is pending. This script targets only the dedicated agenticaso_staging database. The older agenticaso-test/neondb mapping cannot satisfy this check. Confirm the selected Neon project and branch independently before use.

## Private Preview process

Use Node 24 with the generated Prisma client. Keep credentials out of chat, source control and logs.

- Set VERCEL_ENV to preview. Supply EXPECTED_STAGING_DB_HOST from the direct Neon endpoint hostname and EXPECTED_STAGING_MIGRATION_ROLE from the approved staging role mapping. Do not derive these values from the URLs under test.
- Supply Preview-only DATABASE_URL for agenticaso_staging_app and DIRECT_URL for a separate migration login. Both must use sslmode=require and the same staging database. Only the runtime URL may use a pooled host.
- Run **node scripts/verify-preview-db.mjs**. On failure check the mapping and privileges privately. Do not change privileges or run migrations to make the check pass.

The script connects only as the runtime role. It checks session and effective identity in a read-only transaction, privileged attributes, role memberships, database and public schema CREATE access, public relation ownership and the presence of the configured migration login. The conservative membership check also rejects benign grants pending review.

A pass does not authenticate the migration URL, establish production isolation, verify every object grant, prove tenant separation or close INV-20. Review these independently before release. The offline suite uses synthetic URLs and mocked catalog responses.

## Public scan prerequisite

The rate limiter in lib/api/request-rate-limit.js uses INSERT ON CONFLICT with a counter and RETURNING. The verifier checks public schema usage and the required RequestRateBucket columns for INSERT, SELECT and UPDATE. Missing or unknown access blocks this check. This is a catalog inspection only. Row security policies, triggers, connection configuration and other feature permissions still require separate verification.

Do not use the owner role for the application. Keep schema migration privileges and access to the migration ledger separate from runtime permissions.
