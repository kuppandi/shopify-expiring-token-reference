import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockShopifyServer } from '../src/mock-shopify-server.js';
import { ShopTokenStore, ShopifyTokenManager, NeedsReauthError, DEFAULT_RECOVERY_WINDOW_DAYS } from '../src/token-manager.js';
import { runBackfillStage, recoverStuckMigrations } from '../src/backfill.js';

async function withMockServer(fn) {
  let fakeNow = Date.UTC(2026, 11, 10, 12, 0, 0);
  const mock = createMockShopifyServer({ now: () => fakeNow });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const { port } = mock.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({
      mock,
      baseUrl,
      now: () => fakeNow,
      advanceMs: (ms) => {
        fakeNow += ms;
      }
    });
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

test('1. 50 concurrent workers racing near-expiry refresh serialize into 1 HTTP call and same generation', async () => {
  await withMockServer(async ({ mock, baseUrl, now }) => {
    const shop = 'race-50-workers.myshopify.com';
    // Expires in 2 minutes (inside the 10-minute proactive refresh buffer)
    const seeded = mock.seedExpiringShop(shop, { expiresInMs: 2 * 60 * 1000 });
    const store = new ShopTokenStore([seeded]);
    const manager = new ShopifyTokenManager({
      store,
      clientId: 'cli_id',
      clientSecret: 'cli_secret',
      shopifyBaseUrl: baseUrl,
      now
    });

    const tokens = await Promise.all(Array.from({ length: 50 }, () => manager.getValidToken(shop)));

    assert.equal(manager.metrics.refreshHttpCalls, 1, 'must execute exactly 1 refresh HTTP request across 50 concurrent workers');
    assert.equal(new Set(tokens).size, 1, 'every worker must receive the exact same refreshed access token');
    assert.notEqual(tokens[0], seeded.accessToken);
    const saved = store.get(shop);
    assert.equal(saved.generation, 1);
    assert.equal(saved.inflightRefreshToken, null);
    assert.equal(saved.state, 'expiring');
  });
});

test('2. Crash between HTTP response and DB write recovers within 30d window and marks needs_reauth past window', async () => {
  await withMockServer(async ({ mock, baseUrl, now, advanceMs }) => {
    const shopRecover = 'crash-recover.myshopify.com';
    const shopExpiredWindow = 'crash-too-late.myshopify.com';
    const s1 = mock.seedExpiringShop(shopRecover, { expiresInMs: 60 * 1000 });
    const s2 = mock.seedExpiringShop(shopExpiredWindow, { expiresInMs: 60 * 1000 });

    const store = new ShopTokenStore([s1, s2]);
    const alerts = [];
    let shouldCrash = true;

    const manager = new ShopifyTokenManager({
      store,
      clientId: 'cli_id',
      clientSecret: 'cli_secret',
      shopifyBaseUrl: baseUrl,
      now,
      onAlert: (ev) => alerts.push(ev),
      simulateCrashAfterHttp: () => shouldCrash
    });

    await assert.rejects(() => manager.getValidToken(shopRecover), /Simulated worker crash/);
    await assert.rejects(() => manager.getValidToken(shopExpiredWindow), /Simulated worker crash/);

    shouldCrash = false;
    // Both rows must still hold their durable `inflightRefreshToken`
    assert.equal(store.get(shopRecover).inflightRefreshToken, s1.refreshToken);
    assert.equal(store.get(shopExpiredWindow).inflightRefreshToken, s2.refreshToken);

    // Advance 5 minutes: shopRecover is inside the 30-day recovery window, while shopExpiredWindow
    // is tested by artificially pushing its inflightStartedAt > 30 days ago.
    advanceMs(5 * 60 * 1000);
    const oldRow = store.rows.get(shopExpiredWindow);
    oldRow.inflightStartedAt = now() - (DEFAULT_RECOVERY_WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000;

    const recovered = await manager.recoverStuckRefreshes({ staleAfterMs: 2 * 60 * 1000 });
    assert.deepEqual(
      recovered.sort((a, b) => a.shop.localeCompare(b.shop)),
      [
        { shop: shopRecover, status: 'recovered' },
        { shop: shopExpiredWindow, status: 'needs_reauth' }
      ]
    );

    assert.equal(store.get(shopRecover).state, 'expiring');
    assert.equal(store.get(shopRecover).inflightRefreshToken, null);
    assert.equal(store.get(shopExpiredWindow).state, 'needs_reauth');
    assert.ok(alerts.some((a) => a.shop === shopExpiredWindow && a.type === 'needs_reauth'));
  });
});

test('3. Expired refresh token returns invalid_grant, marks needs_reauth, alerts once, and avoids retry loop', async () => {
  await withMockServer(async ({ mock, baseUrl, now, advanceMs }) => {
    const shop = 'expired-refresh.myshopify.com';
    const seeded = mock.seedExpiringShop(shop, {
      expiresInMs: 60 * 1000,
      refreshExpiresInMs: 24 * 60 * 60 * 1000
    });
    const store = new ShopTokenStore([seeded]);
    const alerts = [];
    const manager = new ShopifyTokenManager({
      store,
      clientId: 'cli_id',
      clientSecret: 'cli_secret',
      shopifyBaseUrl: baseUrl,
      now,
      onAlert: (a) => alerts.push(a)
    });

    // Advance clock past refresh_expires_at on Shopify's side while testing HTTP invalid_grant path
    store.rows.get(shop).refreshExpiresAt = now() + 365 * 24 * 60 * 60 * 1000; // keep local optimistic so server rejects invalid_grant
    advanceMs(48 * 60 * 60 * 1000);

    await assert.rejects(() => manager.getValidToken(shop), NeedsReauthError);
    assert.equal(manager.metrics.refreshHttpCalls, 1);
    assert.equal(store.get(shop).state, 'needs_reauth');
    assert.equal(alerts.length, 1);

    // Subsequent calls fail immediately without hitting Shopify HTTP endpoint again (zero retry loop)
    await assert.rejects(() => manager.getValidToken(shop), NeedsReauthError);
    assert.equal(manager.metrics.refreshHttpCalls, 1);
  });
});

test('4. Dry-run classifies with 0 writes/exchanges; staged 1%->100% backfill migrates & recovers 7d lost exchange', async () => {
  await withMockServer(async ({ mock, baseUrl, now, advanceMs }) => {
    const shops = [
      mock.seedLegacyShop('active-1.myshopify.com', 'active'),
      mock.seedLegacyShop('active-2.myshopify.com', 'active'),
      mock.seedLegacyShop('frozen-1.myshopify.com', 'frozen'),
      mock.seedLegacyShop('uninstalled-1.myshopify.com', 'uninstalled'),
      mock.seedExpiringShop('already-expiring.myshopify.com', { expiresInMs: 3600 * 1000 })
    ];
    const store = new ShopTokenStore(shops);
    const manager = new ShopifyTokenManager({
      store,
      clientId: 'cli_id',
      clientSecret: 'cli_secret',
      shopifyBaseUrl: baseUrl,
      now
    });

    const dry = await runBackfillStage({ store, manager, shopifyBaseUrl: baseUrl, stage: 'dry-run', now });
    assert.equal(manager.metrics.exchangeHttpCalls, 0, 'dry-run must execute 0 token-exchange requests');
    assert.equal(dry.already_expiring, 1);
    assert.equal(dry.legacy_candidate, 2);
    assert.equal(dry.deferred_unavailable, 1);
    assert.equal(dry.uninstalled, 1);

    // 1% stage claims and exchanges 1 legacy shop
    const stage1 = await runBackfillStage({ store, manager, shopifyBaseUrl: baseUrl, stage: 1, now });
    assert.equal(stage1.exchanged, 1);
    assert.equal(store.get('active-1.myshopify.com').state, 'expiring');
    assert.equal(store.get('active-2.myshopify.com').state, 'legacy');

    // Simulate a lost response during migration on active-2 within Shopify's 7-day idempotent retry window
    const claimed2 = store.claimLegacyForMigration('active-2.myshopify.com', now());
    const endpoint = `${baseUrl}/admin/oauth/access_token`;
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'cli_id',
        client_secret: 'cli_secret',
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: claimed2.accessToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        requested_token_type: 'urn:shopify:params:oauth:token-type:offline-access-token',
        expiring: 1
      })
    });
    // Advance 3 days (<7d window) and run sweeper; also verify >2% failure auto-halt on a failing batch
    advanceMs(3 * 24 * 60 * 60 * 1000);
    const recovered = await recoverStuckMigrations({ store, manager, shopifyBaseUrl: baseUrl, now });
    assert.deepEqual(recovered, [{ shop: 'active-2.myshopify.com', status: 'exchanged' }]);
    assert.equal(store.get('active-2.myshopify.com').state, 'expiring');

    // Verify >2% batch failure auto-halt rule
    const badBatchStore = new ShopTokenStore([
      { shop: 'bad-1.myshopify.com', accessToken: 'invalid_tok_1', state: 'legacy' },
      { shop: 'bad-2.myshopify.com', accessToken: 'invalid_tok_2', state: 'legacy' },
      mock.seedLegacyShop('good-unreached.myshopify.com', 'active')
    ]);
    const badManager = new ShopifyTokenManager({
      store: badBatchStore,
      clientId: 'cli_id',
      clientSecret: 'cli_secret',
      shopifyBaseUrl: baseUrl,
      now
    });
    const haltedRun = await runBackfillStage({ store: badBatchStore, manager: badManager, shopifyBaseUrl: baseUrl, stage: 100, now });
    assert.equal(haltedRun.halted, true);
    assert.equal(badBatchStore.get('good-unreached.myshopify.com').state, 'legacy', 'auto-halt must stop before remaining shops');
  });
});
