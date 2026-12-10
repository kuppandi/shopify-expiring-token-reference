import { parseArgs } from 'node:util';
import { SEVEN_DAYS_MS } from './token-manager.js';

/**
 * Probes an installed shop's Admin GraphQL endpoint to verify token liveness.
 */
export async function probeShopToken({ shop, accessToken, shopifyBaseUrl, fetchImpl = fetch }) {
  const url = shopifyBaseUrl
    ? `${shopifyBaseUrl.replace(/\/$/, '')}/admin/api/2026-10/graphql.json`
    : `https://${shop}/admin/api/2026-10/graphql.json`;

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': accessToken
    },
    body: JSON.stringify({ query: '{ shop { id } }' })
  });

  if (res.status === 200) {
    const body = await res.json();
    if (body?.data?.shop?.id) return { status: 'ok', shopGid: body.data.shop.id };
  }
  if (res.status === 401) return { status: 'uninstalled_or_revoked' };
  if (res.status === 402 || res.status === 404 || res.status === 423) {
    return { status: 'deferred_unavailable', httpStatus: res.status };
  }
  return { status: 'error', httpStatus: res.status };
}

/**
 * Executes a dry-run inventory or staged (1% -> 10% -> 100%) token-exchange backfill.
 */
export async function runBackfillStage({
  store,
  manager,
  shopifyBaseUrl,
  stage = 'dry-run',
  maxFailureRate = 0.02,
  minBatchBeforeHalt = 10,
  delayBetweenMs = 0,
  fetchImpl = fetch,
  now = () => Date.now()
}) {
  const rows = store.list();
  const counts = {
    already_expiring: 0,
    legacy_candidate: 0,
    exchanged: 0,
    deferred_unavailable: 0,
    uninstalled: 0,
    needs_reauth: 0,
    error: 0,
    halted: false,
    haltReason: null
  };

  if (stage === 'dry-run') {
    for (const row of rows) {
      if (row.state === 'expiring') {
        counts.already_expiring += 1;
        continue;
      }
      if (row.state === 'uninstalled') {
        counts.uninstalled += 1;
        continue;
      }
      if (row.state === 'deferred_unavailable') {
        counts.deferred_unavailable += 1;
        continue;
      }
      if (!row.accessToken || row.state === 'needs_reauth') {
        counts.needs_reauth += 1;
        continue;
      }
      const probe = await probeShopToken({ shop: row.shop, accessToken: row.accessToken, shopifyBaseUrl, fetchImpl });
      if (probe.status === 'ok') counts.legacy_candidate += 1;
      else if (probe.status === 'deferred_unavailable') counts.deferred_unavailable += 1;
      else if (probe.status === 'uninstalled_or_revoked') counts.uninstalled += 1;
      else counts.error += 1;
    }
    return counts;
  }

  const pct = Number(stage);
  if (![1, 10, 100].includes(pct)) {
    throw new Error(`Invalid backfill stage "${stage}". Expected "dry-run", 1, 10, or 100.`);
  }

  const legacyRows = rows.filter((r) => r.state === 'legacy' && r.accessToken);
  const targetCount = pct === 100 ? legacyRows.length : Math.max(1, Math.ceil((legacyRows.length * pct) / 100));
  const batch = legacyRows.slice(0, targetCount);

  let processed = 0;
  let failures = 0;

  for (const row of batch) {
    if (delayBetweenMs > 0) {
      const jitter = Math.round(delayBetweenMs * (0.8 + Math.random() * 0.4));
      await new Promise((r) => setTimeout(r, jitter));
    }

    const claimed = store.claimLegacyForMigration(row.shop, now());
    if (!claimed) continue;

    processed += 1;
    const outcome = await _exchangeSingleShop({ store, manager, shop: row.shop, subjectToken: claimed.accessToken, shopifyBaseUrl, fetchImpl, now });
    if (outcome === 'exchanged') counts.exchanged += 1;
    else if (outcome === 'deferred_unavailable') counts.deferred_unavailable += 1;
    else if (outcome === 'needs_reauth') {
      counts.needs_reauth += 1;
      failures += 1;
    } else {
      counts.error += 1;
      failures += 1;
    }

    const effectiveDenominator = Math.max(processed, minBatchBeforeHalt);
    if (processed >= minBatchBeforeHalt && failures / processed > maxFailureRate) {
      counts.halted = true;
      counts.haltReason = `Failure rate ${(failures / processed * 100).toFixed(1)}% exceeded ${(maxFailureRate * 100).toFixed(1)}% limit`;
      break;
    }
    if (batch.length < minBatchBeforeHalt && failures / effectiveDenominator > maxFailureRate && failures >= 2) {
      counts.halted = true;
      counts.haltReason = `Multiple failures (${failures}/${processed}) triggered early safety halt`;
      break;
    }
  }

  return counts;
}

async function _exchangeSingleShop({ store, manager, shop, subjectToken, shopifyBaseUrl, fetchImpl, now }) {
  return manager.lock.withLock(shop, async () => {
    const endpoint = shopifyBaseUrl
      ? `${shopifyBaseUrl.replace(/\/$/, '')}/admin/oauth/access_token`
      : `https://${shop}/admin/oauth/access_token`;

    manager.metrics.exchangeHttpCalls += 1;
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: manager.clientId,
        client_secret: manager.clientSecret,
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: subjectToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        requested_token_type: 'urn:shopify:params:oauth:token-type:offline-access-token',
        expiring: 1
      })
    });

    if (res.status === 402 || res.status === 404 || res.status === 423) {
      store.setState(shop, 'deferred_unavailable', `http_${res.status}`);
      return 'deferred_unavailable';
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token || !data.refresh_token) {
      const errCode = data.error || `http_${res.status}`;
      if (errCode === 'invalid_subject_token' || res.status === 401) {
        store.setState(shop, 'needs_reauth', errCode);
        manager.onAlert({ type: 'needs_reauth', shop, reason: errCode });
        return 'needs_reauth';
      }
      // Keep state='migrating' with journaled legacy token for <=7-day retry sweeper.
      return 'error';
    }

    const t = now();
    const expiresAt = t + Number(data.expires_in) * 1000;
    const refreshExpiresAt = t + Number(data.refresh_token_expires_in) * 1000;
    const current = store.get(shop);
    store.commitRefreshCas(shop, current.generation, {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt,
      refreshExpiresAt,
      state: 'expiring'
    });

    const verify = await probeShopToken({ shop, accessToken: data.access_token, shopifyBaseUrl, fetchImpl });
    if (verify.status === 'ok') {
      return 'exchanged';
    }
    if (verify.status === 'uninstalled_or_revoked' && data.refresh_token) {
      // Idempotent 7-day exchange replay >1h after original exchange returns the original
      // 60-minute access_token alongside its still-valid 90-day refresh_token. Refresh once.
      const resRefresh = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: manager.clientId,
          client_secret: manager.clientSecret,
          grant_type: 'refresh_token',
          refresh_token: data.refresh_token
        })
      });
      const refreshed = await resRefresh.json().catch(() => ({}));
      if (resRefresh.ok && refreshed.access_token && refreshed.refresh_token) {
        const rt = now();
        const latest = store.get(shop);
        store.commitRefreshCas(shop, latest.generation, {
          accessToken: refreshed.access_token,
          refreshToken: refreshed.refresh_token,
          expiresAt: rt + Number(refreshed.expires_in) * 1000,
          refreshExpiresAt: rt + Number(refreshed.refresh_token_expires_in) * 1000,
          state: 'expiring'
        });
        const reVerify = await probeShopToken({ shop, accessToken: refreshed.access_token, shopifyBaseUrl, fetchImpl });
        return reVerify.status === 'ok' ? 'exchanged' : 'error';
      }
    }
    return 'error';
  });
}

/**
 * Sweeps stuck `migrating` rows using the 7-day idempotent legacy-token retry window.
 */
export async function recoverStuckMigrations({ store, manager, shopifyBaseUrl, staleAfterMs = 2 * 60 * 1000, fetchImpl = fetch, now = () => Date.now() }) {
  const nowMs = now();
  const outcomes = [];
  for (const row of store.list()) {
    if (row.state !== 'migrating' || !row.inflightRefreshToken) continue;
    if (row.inflightStartedAt && nowMs - row.inflightStartedAt < staleAfterMs) continue;

    if (row.inflightStartedAt && nowMs - row.inflightStartedAt > SEVEN_DAYS_MS) {
      store.setState(row.shop, 'needs_reauth', 'exchange_7d_window_expired');
      manager.onAlert({ type: 'needs_reauth', shop: row.shop, reason: 'exchange_7d_window_expired' });
      outcomes.push({ shop: row.shop, status: 'needs_reauth' });
      continue;
    }

    const res = await _exchangeSingleShop({
      store,
      manager,
      shop: row.shop,
      subjectToken: row.inflightRefreshToken,
      shopifyBaseUrl,
      fetchImpl,
      now
    });
    outcomes.push({ shop: row.shop, status: res });
  }
  return outcomes;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: { stage: { type: 'string', default: 'dry-run' } },
    allowPositionals: true
  });
  console.log(`Backfill CLI initialized (stage=${values.stage}). Import runBackfillStage() against your ShopTokenStore.`);
}
