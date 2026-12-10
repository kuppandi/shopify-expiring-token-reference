import http from 'node:http';
import { randomBytes } from 'node:crypto';

/**
 * Starts a local HTTP mock reproducing Shopify's expiring offline token behavior:
 * - Access tokens last 3600s (`expires_in: 3600`).
 * - Refresh tokens last 90d (`refresh_token_expires_in: 7776000`).
 * - Recovery window: old refresh token stays usable until the newly issued replacement refresh token is presented,
 *   up to 30 days after first use and never past original 90-day expiry.
 * - Token exchange permanently invalidates the old non-expiring token while returning idempotent pair for 7 days.
 */
export function createMockShopifyServer({ now = () => Date.now() } = {}) {
  let seq = 0;
  const accessTokens = new Map(); // token -> { shop, expiring, expiresAt }
  const refreshTokens = new Map(); // token -> { shop, expiresAt, replacedBy, firstUsedAt, invalidAfterUsed }
  const legacyTokens = new Map(); // legacyToken -> { shop, status: 'active'|'frozen'|'uninstalled', exchangedAt, exchangedPair }
  const issuedPairsLog = [];

  const mintPair = (shop, nowMs) => {
    seq += 1;
    const access_token = `shpat_exp_${seq}_${randomBytes(4).toString('hex')}`;
    const refresh_token = `shprt_${seq}_${randomBytes(4).toString('hex')}`;
    const expires_in = 3600;
    const refresh_token_expires_in = 7776000;
    accessTokens.set(access_token, { shop, expiring: true, expiresAt: nowMs + expires_in * 1000 });
    refreshTokens.set(refresh_token, {
      shop,
      expiresAt: nowMs + refresh_token_expires_in * 1000,
      replacedBy: null,
      firstUsedAt: null,
      replacementUsed: false
    });
    const pair = { access_token, refresh_token, expires_in, refresh_token_expires_in, scope: 'read_orders' };
    issuedPairsLog.push({ shop, seq, ...pair });
    return pair;
  };

  const markDescendantsUsed = (token) => {
    for (const [, rec] of refreshTokens.entries()) {
      if (rec.replacedBy === token) {
        rec.replacementUsed = true;
      }
    }
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }

      const nowMs = now();
      const send = (code, payload) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (req.url === '/admin/oauth/access_token' && req.method === 'POST') {
        if (body.grant_type === 'refresh_token') {
          const rec = refreshTokens.get(body.refresh_token);
          if (!rec) return send(400, { error: 'invalid_grant' });
          if (nowMs >= rec.expiresAt) return send(400, { error: 'invalid_grant' });
          if (rec.replacementUsed) return send(400, { error: 'invalid_grant' });
          if (rec.firstUsedAt && nowMs > rec.firstUsedAt + 30 * 24 * 60 * 60 * 1000) {
            return send(400, { error: 'invalid_grant' });
          }

          if (!rec.firstUsedAt) rec.firstUsedAt = nowMs;
          markDescendantsUsed(body.refresh_token);

          const nextPair = mintPair(rec.shop, nowMs);
          rec.replacedBy = nextPair.refresh_token;
          return send(200, nextPair);
        }

        if (body.grant_type === 'urn:ietf:params:oauth:grant-type:token-exchange') {
          const legacy = legacyTokens.get(body.subject_token);
          if (!legacy) return send(400, { error: 'invalid_subject_token' });
          if (legacy.status === 'frozen') return send(423, { error: 'shop_frozen' });
          if (legacy.status === 'uninstalled') return send(401, { error: 'unauthorized' });

          if (legacy.exchangedAt !== null) {
            if (nowMs - legacy.exchangedAt <= 7 * 24 * 60 * 60 * 1000) {
              return send(200, legacy.exchangedPair);
            }
            return send(400, { error: 'invalid_subject_token' });
          }

          if (!body.expiring) return send(400, { error: 'expiring_required' });
          const pair = mintPair(legacy.shop, nowMs);
          legacy.exchangedAt = nowMs;
          legacy.exchangedPair = pair;
          accessTokens.delete(body.subject_token); // legacy non-expiring token permanently invalidated
          return send(200, pair);
        }

        if (body.code) {
          const shop = body.shop || 'demo-store.myshopify.com';
          return send(200, mintPair(shop, nowMs));
        }

        return send(400, { error: 'unsupported_grant_type' });
      }

      if (req.url === '/admin/api/2026-10/graphql.json' && req.method === 'POST') {
        const token = req.headers['x-shopify-access-token'];
        const legacy = legacyTokens.get(token);
        if (legacy) {
          if (legacy.status === 'frozen') return send(423, { errors: 'Shop frozen' });
          if (legacy.status === 'uninstalled') return send(401, { errors: 'Unauthorized' });
          return send(200, { data: { shop: { id: `gid://shopify/Shop/${legacy.shop}` } } });
        }
        const active = accessTokens.get(token);
        if (!active || (active.expiresAt && nowMs >= active.expiresAt)) {
          return send(401, { errors: 'Invalid or expired access token' });
        }
        return send(200, { data: { shop: { id: `gid://shopify/Shop/${active.shop}` } } });
      }

      send(404, { error: 'not_found' });
    });
  });

  return {
    server,
    seedExpiringShop(shop, { expiresInMs = 3600 * 1000, refreshExpiresInMs = 7776000 * 1000 } = {}) {
      const nowMs = now();
      seq += 1;
      const accessToken = `shpat_seed_${seq}`;
      const refreshToken = `shprt_seed_${seq}`;
      accessTokens.set(accessToken, { shop, expiring: true, expiresAt: nowMs + expiresInMs });
      refreshTokens.set(refreshToken, {
        shop,
        expiresAt: nowMs + refreshExpiresInMs,
        replacedBy: null,
        firstUsedAt: null,
        replacementUsed: false
      });
      return { shop, accessToken, refreshToken, expiresAt: nowMs + expiresInMs, refreshExpiresAt: nowMs + refreshExpiresInMs, state: 'expiring' };
    },
    seedLegacyShop(shop, status = 'active') {
      seq += 1;
      const accessToken = `shpat_legacy_${seq}`;
      legacyTokens.set(accessToken, { shop, status, exchangedAt: null, exchangedPair: null });
      return { shop, accessToken, refreshToken: null, expiresAt: null, refreshExpiresAt: null, state: 'legacy' };
    },
    getIssuedPairsLog() {
      return issuedPairsLog;
    }
  };
}
