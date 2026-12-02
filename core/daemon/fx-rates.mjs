/**
 * core/daemon/fx-rates.mjs — Keyless USD->CNY Exchange Rate Sync & 24h Disk Cache
 *
 * Provider fallback chain (same architecture as antigravity-usage-monitor):
 * 1. Primary: Frankfurter (https://api.frankfurter.dev/v1/latest?base=USD) — ECB official reference rates
 * 2. Fallback: ExchangeRate-API Open Daily (https://open.er-api.com/v6/latest/USD)
 * 3. Offline resilience: atomic disk cache (user/fx-rates.json, 24h TTL) -> built-in reference rate (7.2)
 */
import fs from 'node:fs';
import path from 'node:path';

export const FRANKFURTER_USD_URL = 'https://api.frankfurter.dev/v1/latest?base=USD';
export const ER_API_USD_URL = 'https://open.er-api.com/v6/latest/USD';

export const DEFAULT_FX_TTL_MS = 24 * 60 * 60 * 1000;
export const FX_RETRY_COOLDOWN_MS = 60 * 1000;
export const DEFAULT_CNY_RATE = 7.2;

const FX_FETCH_TIMEOUT_MS = 6000;
const FX_MAX_REASONABLE_RATE = 1_000_000;
const ALLOWED_FX_HOSTS = new Set(['api.frankfurter.dev', 'open.er-api.com']);

function normalizeIsoDate(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed) && parsed > 0) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return '';
}

function sanitizePositiveRate(raw) {
  const val = Number(raw);
  if (!Number.isFinite(val) || val <= 0 || val >= FX_MAX_REASONABLE_RATE) {
    return null;
  }
  return Number(val.toFixed(6));
}

function assertAllowedFxUrl(rawUrl) {
  const parsed = new URL(String(rawUrl || ''));
  if (parsed.protocol !== 'https:' || !ALLOWED_FX_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Disallowed FX provider URL: ${rawUrl}`);
  }
  return parsed.toString();
}

async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs = FX_FETCH_TIMEOUT_MS) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch unavailable');
  }
  const safeUrl = assertAllowedFxUrl(url);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(new Error('Exchange rate fetch timed out')), timeoutMs) : null;
  timer?.unref?.();
  try {
    const res = await fetchImpl(safeUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'user-agent': 'antigravity-codex-theme'
      },
      ...(controller ? { signal: controller.signal } : {})
    });
    if (!res || !res.ok) {
      throw new Error(`HTTP ${res ? res.status : 'unknown'}`);
    }
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function parseFrankfurterCnyResponse(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('Invalid Frankfurter response');
  }
  const rate = sanitizePositiveRate(json.rates?.CNY);
  if (rate === null) {
    throw new Error('Missing CNY rate in Frankfurter response');
  }
  return {
    source: 'frankfurter',
    date: normalizeIsoDate(json.date),
    rate
  };
}

export function parseErApiCnyResponse(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('Invalid ExchangeRate-API response');
  }
  if (json.result && json.result !== 'success') {
    throw new Error(`ExchangeRate-API error: ${json.result}`);
  }
  const rate = sanitizePositiveRate(json.rates?.CNY);
  if (rate === null) {
    throw new Error('Missing CNY rate in ExchangeRate-API response');
  }
  const unixSec = Number(json.time_last_update_unix);
  const date =
    normalizeIsoDate(json.time_last_update_utc) ||
    (Number.isFinite(unixSec) && unixSec > 0 ? new Date(unixSec * 1000).toISOString().slice(0, 10) : '');
  return {
    source: 'er-api',
    date,
    rate
  };
}

export function createFxRatesService({
  userDir,
  fetchImpl = globalThis.fetch,
  ttlMs = DEFAULT_FX_TTL_MS,
  retryCooldownMs = FX_RETRY_COOLDOWN_MS,
  fallbackRate = DEFAULT_CNY_RATE,
  primaryUrl = FRANKFURTER_USD_URL,
  fallbackUrl = ER_API_USD_URL,
  now = Date.now
} = {}) {
  const safeFallbackRate = sanitizePositiveRate(fallbackRate) ?? DEFAULT_CNY_RATE;
  const cachePath = userDir ? path.join(userDir, 'fx-rates.json') : '';

  let source = 'builtin'; // 'builtin' | 'frankfurter' | 'er-api'
  let rate = safeFallbackRate;
  let date = '';
  let fetchedAt = '';
  let fetchedAtMs = 0;
  let lastError = '';
  let refreshing = false;
  let lastAttemptAt = -Infinity;
  let version = 1;
  let inFlight = null;

  if (cachePath) {
    try {
      if (fs.existsSync(cachePath)) {
        const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        const cachedRate = sanitizePositiveRate(cached?.rates?.CNY ?? cached?.rate);
        if (cachedRate !== null) {
          rate = cachedRate;
          const rawSrc = String(cached.source || '').trim();
          source = rawSrc === 'er-api' ? 'er-api' : 'frankfurter';
          date = normalizeIsoDate(cached.date);
          if (typeof cached.fetchedAt === 'string') {
            fetchedAt = cached.fetchedAt;
            const parsedMs = Date.parse(cached.fetchedAt);
            if (Number.isFinite(parsedMs) && parsedMs > 0) fetchedAtMs = parsedMs;
          } else if (Number.isFinite(Number(cached.fetchedAtMs)) && Number(cached.fetchedAtMs) > 0) {
            fetchedAtMs = Number(cached.fetchedAtMs);
            fetchedAt = new Date(fetchedAtMs).toISOString();
          }
        }
      }
    } catch {}
  }

  const getRate = (configFallbackRate) => {
    if (source !== 'builtin' && sanitizePositiveRate(rate) !== null) {
      return rate;
    }
    return sanitizePositiveRate(configFallbackRate) ?? safeFallbackRate;
  };

  const getStatus = () => ({
    source,
    rate,
    date,
    fetchedAt,
    fetchedAtMs,
    refreshing,
    lastError,
    version
  });

  const persistCache = (nextSource, nextRate, nextDate, isoTs, nextFetchedAtMs) => {
    if (!cachePath) return;
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        base: 'USD',
        source: nextSource,
        date: nextDate,
        fetchedAt: isoTs,
        fetchedAtMs: nextFetchedAtMs,
        rate: nextRate,
        rates: { CNY: nextRate }
      });
      const tmpPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, payload, 'utf8');
      try {
        fs.renameSync(tmpPath, cachePath);
      } catch {
        fs.writeFileSync(cachePath, payload, 'utf8');
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
    } catch {}
  };

  const refresh = async ({ force = false } = {}) => {
    if (inFlight) return inFlight;
    const currentMs = now();
    if (!force) {
      if (fetchedAtMs > 0 && currentMs - fetchedAtMs < ttlMs) {
        return { ok: true, updated: false, skipped: true, status: getStatus() };
      }
      if (currentMs - lastAttemptAt < retryCooldownMs) {
        return { ok: false, updated: false, skipped: true, error: lastError, status: getStatus() };
      }
    }
    if (typeof fetchImpl !== 'function') {
      lastError = 'fetch unavailable';
      return { ok: false, updated: false, error: lastError, status: getStatus() };
    }

    refreshing = true;
    lastAttemptAt = currentMs;
    inFlight = (async () => {
      let primaryErr = null;
      let fallbackErr = null;
      let resolved = null;

      try {
        const json = await fetchJsonWithTimeout(primaryUrl, fetchImpl);
        resolved = parseFrankfurterCnyResponse(json);
      } catch (err) {
        primaryErr = err;
      }

      if (!resolved) {
        try {
          const json = await fetchJsonWithTimeout(fallbackUrl, fetchImpl);
          resolved = parseErApiCnyResponse(json);
        } catch (err) {
          fallbackErr = err;
        }
      }

      try {
        if (resolved) {
          const nowMs = now();
          const isoTs = new Date(nowMs).toISOString();
          source = resolved.source;
          rate = resolved.rate;
          date = resolved.date || isoTs.slice(0, 10);
          fetchedAt = isoTs;
          fetchedAtMs = nowMs;
          lastError = '';
          version += 1;
          persistCache(source, rate, date, isoTs, nowMs);
          return { ok: true, updated: true, status: getStatus() };
        }
        lastError = primaryErr?.message || fallbackErr?.message || 'Failed to sync exchange rate';
        return { ok: false, updated: false, error: lastError, status: getStatus() };
      } finally {
        refreshing = false;
        inFlight = null;
      }
    })();

    return inFlight;
  };

  return {
    refresh,
    refreshIfStale: () => refresh({ force: false }),
    getRate,
    getStatus,
    getVersion: () => version
  };
}
