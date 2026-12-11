# Shopify expiring offline tokens: reference migration

> **Need this shipped in your app before Jan 1 delisting?** [Shearpin](https://shearpin.dev/shopify-app-developers) delivers a dev-store-tested pull request in 5–7 business days at a fixed price ($950 Standard / $1,950 Complex). **Our first three clients pay nothing upfront — you pay after delivery.** [Book 15 minutes](https://cal.com/shearpin/15min) or email abhi@shearpin.dev.

Public Shopify apps still presenting **non-expiring offline access tokens** face three fixed dates ([Shopify changelog](https://shopify.dev/changelog/migrate-to-expiring-offline-access-tokens-before-january-2027), [migration guide](https://shopify.dev/docs/apps/build/authentication-authorization/migrate-to-expiring-offline-access-tokens)):

- **Jan 1, 2027:** Delisted from the Shopify App Store and blocked from new installs.
- **Jan 15, 2027:** Merchants see admin warnings.
- **Apr 1, 2027:** Admin API requests return `403 Forbidden` (`Non-expiring access tokens are no longer accepted for the Admin API`).

*(Pre-Dec 1, 2026 custom and merchant-created apps keep their existing tokens; new custom apps created on or after Dec 1, 2026 must use expiring offline tokens.)*

## Read the reference implementation: [Pull Request #1](https://github.com/kuppandi/shopify-expiring-token-reference/pull/1)

[**Open PR #1 →**](https://github.com/kuppandi/shopify-expiring-token-reference/pull/1) — 6 files and 4 offline tests covering what actually fails in production:

1. **Single-flight refresh:** 50 concurrent refresh calls in one process serialize into 1 HTTP call (60-minute access token, 90-day refresh token). *(Cross-worker Redis/Postgres locking is part of Shearpin's Complex sprint scope.)*
2. **Mid-refresh crash recovery:** Replay inside Shopify's 30-day refresh-token recovery window if the process dies before writing to the database.
3. **Dead refresh token (`401 invalid_request` / `invalid_grant`):** Marks `needs_reauth` once without retry loops.
4. **Staged non-session backfill (`expiring=1`):** Dry-run classification (0 writes), 1% → 100% cohorts, and 7-day idempotent replay if a token-exchange response drops.

## Quick diagnostic: find shops still sending legacy tokens

Shopify's delisting check inspects tokens presented on Admin API requests over the prior 14 days (including rejected requests). In **Dev Dashboard → Logs**:

```text
Type: GraphQL request   (run again for REST request)
Token type: Offline, non-expiring
# Each search covers 7 days; logs retain 30 days.
```

Server-side token exchange (no merchant session required; permanently invalidates the old token):

```bash
curl -X POST https://{shop}.myshopify.com/admin/oauth/access_token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=urn:ietf:params:oauth:grant-type:token-exchange" \
  -d "client_id={client_id}" -d "client_secret={client_secret}" \
  -d "subject_token={non_expiring_offline_token}" \
  -d "subject_token_type=urn:shopify:params:oauth:token-type:offline-access-token" \
  -d "requested_token_type=urn:shopify:params:oauth:token-type:offline-access-token" \
  -d "expiring=1"
```

---

MIT License · Built by Abhi at [Shearpin](https://shearpin.dev/shopify-app-developers).
