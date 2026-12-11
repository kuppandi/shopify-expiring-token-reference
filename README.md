# Shopify expiring offline tokens: reference migration

Reference architecture and offline test harness for migrating Shopify apps from non-expiring offline tokens (`Jan 1, 2027` App Store delist · `Jan 15` merchant admin warnings · `Apr 1` HTTP `403` on Admin API; new custom apps after `Dec 1, 2026` require expiring tokens).

## Concurrency & Recovery Architecture

```
  Worker A (50x race) ─┐
  Worker B ────────────┼─▶ In-process single-flight ─▶ Per-shop Lock (Postgres / Redis)
  Worker C ────────────┘                                     │
                                                             ▼
                                                1. Double-check expires_at > now + 10m
                                                2. Durable journal: inflight_refresh_token
                                                3. Commit tx BEFORE HTTP call
                                                4. POST /admin/oauth/access_token (refresh_token)
                                                5. Commit CAS: WHERE shop=$1 AND generation=$gen
                                                             │
     Crash recovery sweeper (<30d recovery / <=90d expiry) ─┘
```

### Design Invariants
1. **Dynamic Expiry Parsing:** `expires_at` and `refresh_expires_at` are computed from Shopify's returned `expires_in` and `refresh_token_expires_in` (`src/token-manager.js`), never hardcoded to 60 minutes.
2. **No Long DB Locks Across Network I/O:** The Postgres advisory lock + `inflight_refresh_token` journal commit before the outbound HTTP call (`src/locks.js`), and the rotated pair commits with a `generation` compare-and-set (`WHERE shop = $1 AND generation = $6`).
3. **30-Day Recovery Window & Terminal `needs_reauth`:** Crashed refreshes replay `inflightRefreshToken` within Shopify's recovery window (old refresh token valid until replacement is used, capped at 30 days / original 90-day expiry). A dead refresh token (Shopify documents `401` with `invalid_request`; the code treats any `400` or `401` from the refresh call the same way) transitions immediately to `needs_reauth` with an alert and **zero retry loops**.
4. **Idempotent Staged Backfill (`src/backfill.js`):** Supports `--stage dry-run | 1 | 10 | 100`, verifies every exchanged token with a `{ shop { id } }` Admin GraphQL probe before releasing the shop lock, recovers lost exchange responses inside Shopify's 7-day idempotent retry window, and auto-halts if batch failure rate exceeds `2%`.

## Verify Locally

```bash
node --test tests/*.test.js
```

All 4 reference tests run offline against `src/mock-shopify-server.js`:
1. 50 concurrent workers racing near-expiry refresh serialize to 1 refresh HTTP call and 1 shared `generation`.
2. Crash recovery between HTTP 200 and DB commit inside the 30-day window + `needs_reauth` transition past window.
3. A rejected refresh token (the mock returns `400 invalid_grant`; Shopify documents `401 invalid_request`) marks `needs_reauth`, fires alert, and stops retrying.
4. Dry-run classification (0 writes, 0 token exchanges) + staged backfill + 7-day lost exchange recovery.

## Dev-store verification checklist

To verify whether apps created in Shopify Dev Dashboard **after Dec 1, 2026** can still mint non-expiring offline tokens for live exchange testing:
1. Create a test app in a Shopify Partner dev store and install it without `expiring=1` (`future.expiringOfflineAccessTokens = false`).
2. Inspect the `/admin/oauth/access_token` JSON response for `expires_in` and `refresh_token`.
3. If `expires_in` is always returned (`3600`), non-expiring tokens can no longer be minted on new dev apps; prove token-exchange mechanics via this mock test suite and validate the first live legacy-to-expiring exchange during the client's staged `1%` rollout.

Built by [Shearpin](https://shearpin.dev): fixed-price help with Shopify and NetSuite API cutoffs.
