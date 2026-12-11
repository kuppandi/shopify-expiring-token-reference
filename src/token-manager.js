import { InMemoryShopLock } from './locks.js';

export const PROACTIVE_REFRESH_BUFFER_MS = 10 * 60 * 1000;
export const DEFAULT_RECOVERY_WINDOW_DAYS = 30;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Reference durable token store matching `shop_token` schema with generation CAS.
 */
export class ShopTokenStore {
  constructor(initialRows = []) {
    this.rows = new Map();
    for (const row of initialRows) {
      this.rows.set(row.shop, {
        generation: 0,
        inflightRefreshToken: null,
        inflightStartedAt: null,
        lastError: null,
        ...row
      });
    }
  }

  get(shop) {
    const row = this.rows.get(shop);
    return row ? { ...row } : null;
  }

  list() {
    return Array.from(this.rows.values()).map((r) => ({ ...r }));
  }

  upsert(row) {
    const existing = this.rows.get(row.shop);
    const next = {
      generation: existing ? existing.generation + 1 : 0,
      inflightRefreshToken: null,
      inflightStartedAt: null,
      lastError: null,
      ...existing,
      ...row
    };
    this.rows.set(row.shop, next);
    return { ...next };
  }

  recordRefreshInflight(shop, nowMs) {
    const row = this.rows.get(shop);
    if (!row) throw new Error(`Unknown shop: ${shop}`);
    if (!row.refreshToken) throw new Error(`Shop ${shop} has no refreshToken to journal`);
    const next = {
      ...row,
      inflightRefreshToken: row.refreshToken,
      inflightStartedAt: nowMs
    };
    this.rows.set(shop, next);
    return { ...next };
  }

  commitRefreshCas(shop, expectedGeneration, patch) {
    const row = this.rows.get(shop);
    if (!row || row.generation !== expectedGeneration) {
      return { updated: false, row: row ? { ...row } : null };
    }
    const next = {
      ...row,
      ...patch,
      generation: row.generation + 1,
      inflightRefreshToken: null,
      inflightStartedAt: null,
      lastError: null
    };
    this.rows.set(shop, next);
    return { updated: true, row: { ...next } };
  }

  claimLegacyForMigration(shop, nowMs) {
    const row = this.rows.get(shop);
    if (!row || row.state !== 'legacy') {
      return null;
    }
    const next = {
      ...row,
      state: 'migrating',
      inflightRefreshToken: row.accessToken,
      inflightStartedAt: nowMs
    };
    this.rows.set(shop, next);
    return { ...next };
  }

  setState(shop, state, lastError = null) {
    const row = this.rows.get(shop);
    if (!row) return null;
    const next = {
      ...row,
      state,
      lastError,
      ...(state === 'needs_reauth' || state === 'deferred_unavailable' || state === 'uninstalled'
        ? { inflightRefreshToken: null, inflightStartedAt: null }
        : {})
    };
    this.rows.set(shop, next);
    return { ...next };
  }
}

export class NeedsReauthError extends Error {
  constructor(shop, reason) {
    super(`Shop ${shop} requires merchant re-authorization: ${reason}`);
    this.name = 'NeedsReauthError';
    this.shop = shop;
    this.reason = reason;
  }
}

/**
 * Manages expiring offline Shopify access tokens safely across concurrent workers.
 */
export class ShopifyTokenManager {
  constructor({
    store,
    clientId,
    clientSecret,
    lock = new InMemoryShopLock(),
    shopifyBaseUrl,
    now = () => Date.now(),
    onAlert = () => {},
    fetchImpl = fetch,
    simulateCrashAfterHttp = null
  }) {
    this.store = store;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.lock = lock;
    this.shopifyBaseUrl = shopifyBaseUrl?.replace(/\/$/, '');
    this.now = now;
    this.onAlert = onAlert;
    this.fetchImpl = fetchImpl;
    this.simulateCrashAfterHttp = simulateCrashAfterHttp;
    this.inFlightLocal = new Map();
    this.metrics = { refreshHttpCalls: 0, exchangeHttpCalls: 0, reactiveRetries: 0 };
  }

  endpointFor(shop) {
    return this.shopifyBaseUrl
      ? `${this.shopifyBaseUrl}/admin/oauth/access_token`
      : `https://${shop}/admin/oauth/access_token`;
  }

  /**
   * Authorization code exchange requesting an expiring offline token (`expiring=1`).
   */
  async exchangeAuthCode(shop, code) {
    const body = {
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code,
      expiring: 1
    };
    const res = await this.fetchImpl(this.endpointFor(shop), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok || !data.access_token || !data.refresh_token) {
      throw new Error(`Auth code exchange failed (${res.status}): ${data.error || 'unknown'}`);
    }
    const nowMs = this.now();
    // Always parse expires_in and refresh_token_expires_in from Shopify's response; never hardcode 60m.
    const expiresAt = nowMs + Number(data.expires_in) * 1000;
    const refreshExpiresAt = nowMs + Number(data.refresh_token_expires_in) * 1000;
    return this.store.upsert({
      shop,
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt,
      refreshExpiresAt,
      state: 'expiring'
    });
  }

  /**
   * Returns a valid access token, deduplicating concurrent refreshes per shop in-process and across workers.
   */
  async getValidToken(shop, { forceRefresh = false } = {}) {
    const row = this.store.get(shop);
    if (!row) throw new Error(`Unknown shop: ${shop}`);
    if (row.state === 'needs_reauth') {
      throw new NeedsReauthError(shop, row.lastError || 'needs_reauth');
    }

    const nowMs = this.now();
    if (
      !forceRefresh &&
      row.state === 'expiring' &&
      row.expiresAt &&
      row.expiresAt > nowMs + PROACTIVE_REFRESH_BUFFER_MS
    ) {
      return row.accessToken;
    }

    // In-process single-flight coalescing before distributed lock acquisition.
    const key = `${shop}:${forceRefresh ? 'force' : 'proactive'}`;
    if (this.inFlightLocal.has(key)) {
      return this.inFlightLocal.get(key);
    }

    const promise = this._refreshUnderLock(shop, { forceRefresh }).finally(() => {
      if (this.inFlightLocal.get(key) === promise) {
        this.inFlightLocal.delete(key);
      }
    });
    this.inFlightLocal.set(key, promise);
    return promise;
  }

  async _refreshUnderLock(shop, { forceRefresh = false, useJournaledToken = false } = {}) {
    return this.lock.withLock(shop, async () => {
      const current = this.store.get(shop);
      if (!current) throw new Error(`Unknown shop: ${shop}`);
      if (current.state === 'needs_reauth') {
        throw new NeedsReauthError(shop, current.lastError || 'needs_reauth');
      }

      const nowMs = this.now();
      // Double-check after acquiring lock: another worker likely refreshed while we waited.
      if (
        !useJournaledToken &&
        !forceRefresh &&
        current.state === 'expiring' &&
        current.expiresAt &&
        current.expiresAt > nowMs + PROACTIVE_REFRESH_BUFFER_MS
      ) {
        return current.accessToken;
      }
      if (!useJournaledToken && forceRefresh && current.expiresAt && current.expiresAt > nowMs + PROACTIVE_REFRESH_BUFFER_MS) {
        // Still allow explicit forceRefresh if reactive 401 happened before expiresAt drift,
        // unless another worker just bumped generation cleanly within the last 5 seconds.
        if (current._lastRefreshedAt && nowMs - current._lastRefreshedAt < 5000) {
          return current.accessToken;
        }
      }

      const tokenToUse = useJournaledToken ? current.inflightRefreshToken : current.refreshToken;
      if (!tokenToUse) {
        this.store.setState(shop, 'needs_reauth', 'missing_refresh_token');
        this.onAlert({ type: 'needs_reauth', shop, reason: 'missing_refresh_token' });
        throw new NeedsReauthError(shop, 'missing_refresh_token');
      }

      if (current.refreshExpiresAt && nowMs >= current.refreshExpiresAt && !useJournaledToken) {
        this.store.setState(shop, 'needs_reauth', 'refresh_token_expired_local');
        this.onAlert({ type: 'needs_reauth', shop, reason: 'refresh_token_expired_local' });
        throw new NeedsReauthError(shop, 'refresh_token_expired_local');
      }

      const journaled = useJournaledToken ? current : this.store.recordRefreshInflight(shop, nowMs);
      const genRead = journaled.generation;

      this.metrics.refreshHttpCalls += 1;
      const res = await this.fetchImpl(this.endpointFor(shop), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: this.clientId,
          client_secret: this.clientSecret,
          grant_type: 'refresh_token',
          refresh_token: tokenToUse
        })
      });
      const data = await res.json();

      if (this.simulateCrashAfterHttp && this.simulateCrashAfterHttp(shop, data)) {
        throw new Error(`Simulated worker crash after HTTP response for ${shop}`);
      }

      if (!res.ok) {
        const errCode = data.error || `http_${res.status}`;
        if (res.status === 400 || res.status === 401 || errCode === 'invalid_grant') {
          this.store.setState(shop, 'needs_reauth', errCode);
          this.onAlert({ type: 'needs_reauth', shop, reason: errCode });
          throw new NeedsReauthError(shop, errCode);
        }
        throw new Error(`Transient Shopify refresh error (${res.status}): ${errCode}`);
      }

      const commitTime = this.now();
      const expiresAt = commitTime + Number(data.expires_in) * 1000;
      const refreshExpiresAt = commitTime + Number(data.refresh_token_expires_in) * 1000;
      const cas = this.store.commitRefreshCas(shop, genRead, {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt,
        refreshExpiresAt,
        state: 'expiring',
        _lastRefreshedAt: commitTime
      });

      if (!cas.updated) {
        // Concurrent writer won CAS; re-read durable row.
        const latest = this.store.get(shop);
        if (!latest || latest.state === 'needs_reauth') {
          throw new NeedsReauthError(shop, 'cas_lost_to_reauth');
        }
        return latest.accessToken;
      }

      return cas.row.accessToken;
    });
  }

  /**
   * Executes an Admin API operation and performs at most one locked refresh retry on 401.
   */
  async executeWithToken(shop, fn) {
    const token = await this.getValidToken(shop);
    try {
      return await fn(token);
    } catch (err) {
      if (err && err.status === 401) {
        this.metrics.reactiveRetries += 1;
        const freshToken = await this.getValidToken(shop, { forceRefresh: true });
        return fn(freshToken);
      }
      throw err;
    }
  }

  /**
   * Sweeper recovering crashed worker refreshes via the journaled `inflightRefreshToken`.
   * Shopify preserves the presented refresh token until the replacement is used,
   * up to 30 days after first use (never past its original 90-day expiry).
   */
  async recoverStuckRefreshes({ staleAfterMs = 2 * 60 * 1000 } = {}) {
    const nowMs = this.now();
    const results = [];
    for (const row of this.store.list()) {
      if (!row.inflightRefreshToken || row.state === 'migrating' || row.state === 'needs_reauth') continue;
      if (row.inflightStartedAt && nowMs - row.inflightStartedAt < staleAfterMs) continue;

      const recoveryDeadline = Math.min(
        row.refreshExpiresAt || Number.MAX_SAFE_INTEGER,
        row.inflightStartedAt + DEFAULT_RECOVERY_WINDOW_DAYS * 24 * 60 * 60 * 1000
      );
      if (nowMs > recoveryDeadline) {
        this.store.setState(row.shop, 'needs_reauth', 'recovery_window_expired');
        this.onAlert({ type: 'needs_reauth', shop: row.shop, reason: 'recovery_window_expired' });
        results.push({ shop: row.shop, status: 'needs_reauth' });
        continue;
      }

      try {
        await this._refreshUnderLock(row.shop, { useJournaledToken: true });
        results.push({ shop: row.shop, status: 'recovered' });
      } catch (err) {
        results.push({ shop: row.shop, status: err instanceof NeedsReauthError ? 'needs_reauth' : 'error', error: err.message });
      }
    }
    return results;
  }
}
