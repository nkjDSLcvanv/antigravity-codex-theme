/**
 * core/daemon/pricing.mjs — OpenRouter Model Pricing Catalog, Matching & Cost Calculator
 */
import fs from 'node:fs';
import path from 'node:path';

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
export const DEFAULT_PRICING_TTL_MS = 6 * 60 * 60 * 1000;
const REFRESH_FAIL_BACKOFF_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 15 * 1000;

export const DEFAULT_FALLBACK_PRICES = Object.freeze({
  'google/gemini-4-neon': { input: 3, output: 15, cachedInput: 0.15, cacheWrite: 0.083333 },
  'google/gemini-4-hydrogen': { input: 1.5, output: 7.5, cachedInput: 0.075, cacheWrite: 0.083333 },
  'google/gemini-4-carbon': { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 0.1875 },
  'google/gemini-4-argon': { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 0.1875 },
  'google/gemini-3.8-flash': { input: 0.825, output: 4.125, cachedInput: 0.0825, cacheWrite: 0.041667 },
  'google/gemini-3.7-flash': { input: 0.75, output: 3.75, cachedInput: 0.075 },
  'google/gemini-3.6-flash': { input: 1.5, output: 7.5, cachedInput: 0.15 },
  'google/gemini-3.5-flash': { input: 1.5, output: 9, cachedInput: 0.15 },
  'google/gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cachedInput: 0.03 },
  'google/gemini-3.1-pro-preview': { input: 2, output: 12, cachedInput: 0.2 },
  'google/gemini-3-flash': { input: 0.5, output: 3, cachedInput: 0.05 },
  'google/gemini-2.5-pro': { input: 1.25, output: 10, cachedInput: 0.125 },
  'google/gemini-2.5-flash': { input: 0.3, output: 2.5, cachedInput: 0.03 },
  'anthropic/claude-opus-5.5': { input: 4, output: 20, cachedInput: 0.2, cacheWrite: 5 },
  'anthropic/claude-sonnet-5.5': { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 2.5 },
  'anthropic/claude-haiku-5.5': { input: 1, output: 5, cachedInput: 0.05, cacheWrite: 1.25 },
  'anthropic/claude-fable-5.2': { input: 8, output: 40, cachedInput: 0.2, cacheWrite: 10 },
  'anthropic/claude-opus-5': { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 },
  'anthropic/claude-sonnet-5': { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 },
  'anthropic/claude-opus-4.6': { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 },
  'anthropic/claude-sonnet-4.6': { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 },
  'anthropic/claude-opus-4.5': { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 },
  'anthropic/claude-sonnet-4.5': { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 },
  'openai/gpt-oss-120b': { input: 0.05, output: 0.25, cachedInput: 0.05 },
  'openai/gpt-5.4': { input: 2.5, output: 15, cachedInput: 0.25 },
  'openai/gpt-5.3-codex': { input: 1.75, output: 14, cachedInput: 0.175 },
  'openai/gpt-5.2': { input: 1.75, output: 14, cachedInput: 0.175 },
  'openai/gpt-5.1': { input: 1.07, output: 8.5, cachedInput: 0.107 },
  'openai/gpt-5': { input: 1.07, output: 8.5, cachedInput: 0.107 }
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VARIANT_SUFFIX_RE = /:(?:batch|free|nitro|floor|online|exacto|extended)$/i;
const ORCHESTRATOR_CODENAME_MAP = new Map([
  ['neon', 'gemini-4-neon'],
  ['carbon', 'gemini-4-carbon'],
  ['argon', 'gemini-4-argon'],
  ['hydrogen', 'gemini-4-hydrogen']
]);
const KNOWN_VENDORS = [
  'google',
  'anthropic',
  'openai',
  'deepseek',
  'x-ai',
  'moonshotai',
  'qwen',
  'z-ai',
  'minimax'
];

function parseRatePerMillion(value) {
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    (typeof value === 'string' && !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))
  ) {
    return undefined;
  }
  const n = Number(value);
  const scaled = n * 1e6;
  if (!Number.isFinite(scaled) || n < 0) return undefined;
  const rounded = Number(scaled.toFixed(6));
  return rounded === 0 && scaled > 0 ? Number(scaled.toPrecision(15)) : rounded;
}

export function parseOpenRouterModels(json) {
  const list = Array.isArray(json?.data) ? json.data : null;
  if (list === null) {
    throw new Error('Invalid OpenRouter models payload');
  }
  const models = Object.create(null);
  let count = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || FORBIDDEN_KEYS.has(id)) continue;
    const pricing = item.pricing;
    if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) continue;
    const input = parseRatePerMillion(pricing.prompt);
    const output = parseRatePerMillion(pricing.completion);
    if (input === undefined || output === undefined) continue;
    const entry = { input, output };
    const cachedInput = parseRatePerMillion(pricing.input_cache_read);
    if (cachedInput !== undefined) entry.cachedInput = cachedInput;
    const cacheWrite = parseRatePerMillion(pricing.input_cache_write);
    if (cacheWrite !== undefined) entry.cacheWrite = cacheWrite;
    const overrides = pricing.overrides;
    if (Array.isArray(overrides) && overrides.length === 1) {
      const ov = overrides[0];
      if (
        ov &&
        typeof ov === 'object' &&
        Number.isSafeInteger(ov.min_prompt_tokens) &&
        ov.min_prompt_tokens > 0 &&
        Object.keys(ov).every((k) =>
          ['min_prompt_tokens', 'prompt', 'completion', 'input_cache_read', 'input_cache_write'].includes(k)
        )
      ) {
        const higherInput = parseRatePerMillion(ov.prompt) ?? input;
        const higherOutput = parseRatePerMillion(ov.completion) ?? output;
        const higherRead = parseRatePerMillion(ov.input_cache_read) ?? cachedInput ?? higherInput;
        const higherWrite = parseRatePerMillion(ov.input_cache_write) ?? cacheWrite;
        entry.longContext = {
          aboveInputTokens: ov.min_prompt_tokens,
          input: higherInput,
          output: higherOutput,
          cachedInput: higherRead,
          ...(higherWrite !== undefined ? { cacheWrite: higherWrite } : {})
        };
      }
    }
    models[id] = entry;
    count++;
  }
  if (count === 0) {
    throw new Error('OpenRouter payload contained zero valid models');
  }
  return { models, count };
}

export function canonModelId(id) {
  return String(id || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s._\-\u2010-\u2015\u2212]+/gu, '');
}

function stripSnapshotSuffix(id) {
  const s = String(id || '').trim();
  const dateMatch = s.match(/[-_./:@](\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4})$/);
  if (dateMatch) {
    const digits = dateMatch[1].replace(/-/g, '');
    const year =
      digits.length === 4 ? 2000 : digits.length === 6 ? 2000 + Number(digits.slice(0, 2)) : Number(digits.slice(0, 4));
    const month = Number(digits.slice(-4, -2));
    const day = Number(digits.slice(-2));
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
      year >= 2000 &&
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
    ) {
      return s.slice(0, dateMatch.index);
    }
  }
  return s.replace(/[-_./:@]latest$/i, '');
}

export function normalizeAntigravityModelCandidates({ modelId = '', modelName = '' } = {}) {
  const out = [];
  const push = (val) => {
    const s = String(val || '').trim();
    if (s && !out.includes(s)) out.push(s);
  };

  const addFromRaw = (raw) => {
    const clean = String(raw || '').normalize('NFKC').trim();
    if (!clean) return;
    push(clean);

    const orchParen = clean.match(/^orchestrator\s*\(\s*([a-z0-9._-]+)\s*\)$/i);
    if (orchParen) {
      const mapped = ORCHESTRATOR_CODENAME_MAP.get(orchParen[1].toLowerCase());
      if (mapped) push(mapped);
    }
    const orchSlug = clean.match(/^gemini-pro-orchestrator-([a-z0-9._-]+)$/i);
    if (orchSlug) {
      const mapped = ORCHESTRATOR_CODENAME_MAP.get(orchSlug[1].toLowerCase());
      if (mapped) push(mapped);
    }

    const strippedParen = clean
      .replace(/\s*\((?:minimal|low|medium|high|extra\s+high|xhigh|max|orchestrator|thinking)\)\s*$/i, '')
      .trim();
    if (strippedParen && strippedParen !== clean) {
      push(strippedParen);
    }

    const strippedSlug = strippedParen
      .replace(/[-_\s]+(?:minimal|low|medium|high|extra[-_\s]*high|xhigh|max|orchestrator|thinking)$/i, '')
      .trim();
    if (strippedSlug && strippedSlug !== strippedParen) {
      push(strippedSlug);
    }
  };

  addFromRaw(modelId);
  addFromRaw(modelName);
  return out;
}

export function buildCatalogIndex(modelsMap = DEFAULT_FALLBACK_PRICES) {
  const exactMap = new Map();
  const bareCanonMap = new Map();

  const entries = modelsMap && typeof modelsMap === 'object' ? Object.entries(modelsMap) : [];
  for (const [id, entry] of entries) {
    if (!id || FORBIDDEN_KEYS.has(id) || !entry || typeof entry !== 'object') continue;
    exactMap.set(id, { matchedId: id, entry });
  }

  const registerBare = (id, entry, allowAlias) => {
    if (VARIANT_SUFFIX_RE.test(id)) return;
    const isAlias = id.startsWith('~');
    if (isAlias && !allowAlias) return;
    const cleanId = isAlias ? id.slice(1) : id;
    const slash = cleanId.indexOf('/');
    const bare = slash >= 0 ? cleanId.slice(slash + 1) : cleanId;
    const canon = canonModelId(bare);
    if (!canon) return;
    if (!bareCanonMap.has(canon)) {
      bareCanonMap.set(canon, { matchedId: id, entry });
    }
  };

  for (const [id, { entry }] of exactMap.entries()) {
    registerBare(id, entry, false);
  }
  for (const [id, { entry }] of exactMap.entries()) {
    registerBare(id, entry, true);
  }

  return { exactMap, bareCanonMap };
}

export function resolveModelPrice(input, catalogIndex) {
  if (!catalogIndex) return null;
  const req = typeof input === 'string' ? { modelId: input, modelName: input } : input || {};
  const candidates = normalizeAntigravityModelCandidates(req);
  if (candidates.length === 0) return null;

  for (const cand of candidates) {
    const exact = catalogIndex.exactMap.get(cand) || catalogIndex.exactMap.get(cand.toLowerCase());
    if (exact) return exact;
  }

  for (const cand of candidates) {
    const lowerSlug = cand.toLowerCase().replace(/\s+/g, '-');
    for (const vendor of KNOWN_VENDORS) {
      const prefixed = `${vendor}/${lowerSlug}`;
      const hit = catalogIndex.exactMap.get(prefixed);
      if (hit) return hit;
    }
  }

  for (const cand of candidates) {
    const slash = cand.indexOf('/');
    const bare = slash >= 0 ? cand.slice(slash + 1) : cand;
    const canon = canonModelId(bare);
    if (canon && catalogIndex.bareCanonMap.has(canon)) {
      return catalogIndex.bareCanonMap.get(canon);
    }
  }

  for (const cand of candidates) {
    const slash = cand.indexOf('/');
    const bare = slash >= 0 ? cand.slice(slash + 1) : cand;
    const stripped = stripSnapshotSuffix(bare);
    const canon = canonModelId(stripped);
    if (canon && catalogIndex.bareCanonMap.has(canon)) {
      return catalogIndex.bareCanonMap.get(canon);
    }
  }

  return null;
}

export function computeGenerationCost(gen, priceEntry) {
  if (!priceEntry || typeof priceEntry !== 'object') {
    return {
      totalUsd: 0,
      inputUsd: 0,
      cacheReadUsd: 0,
      cacheWriteUsd: 0,
      outputUsd: 0,
      cacheSavedUsd: 0,
      priced: false
    };
  }
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const inTok = num(gen?.inTok ?? gen?.input);
  const outTok = num(gen?.outTok ?? gen?.output);
  const cacheRead = num(gen?.cacheRead);
  const cacheWrite = num(gen?.cacheWrite);

  let rate = priceEntry;
  if (
    priceEntry.longContext &&
    Number(priceEntry.longContext.aboveInputTokens) > 0 &&
    inTok + cacheRead + cacheWrite > Number(priceEntry.longContext.aboveInputTokens)
  ) {
    rate = priceEntry.longContext;
  }

  const inputRate = num(rate.input);
  const outputRate = num(rate.output);
  const cacheReadRate = rate.cachedInput !== undefined ? num(rate.cachedInput) : inputRate;
  const cacheWriteRate = rate.cacheWrite !== undefined ? num(rate.cacheWrite) : inputRate;

  const inputUsd = (inTok * inputRate) / 1e6;
  const cacheReadUsd = (cacheRead * cacheReadRate) / 1e6;
  const cacheWriteUsd = (cacheWrite * cacheWriteRate) / 1e6;
  const outputUsd = (outTok * outputRate) / 1e6;
  const totalUsd = inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd;
  const cacheSavedUsd = (cacheRead * Math.max(0, inputRate - cacheReadRate)) / 1e6;

  return {
    totalUsd: Number.isFinite(totalUsd) && totalUsd > 0 ? totalUsd : 0,
    inputUsd: Number.isFinite(inputUsd) && inputUsd > 0 ? inputUsd : 0,
    cacheReadUsd: Number.isFinite(cacheReadUsd) && cacheReadUsd > 0 ? cacheReadUsd : 0,
    cacheWriteUsd: Number.isFinite(cacheWriteUsd) && cacheWriteUsd > 0 ? cacheWriteUsd : 0,
    outputUsd: Number.isFinite(outputUsd) && outputUsd > 0 ? outputUsd : 0,
    cacheSavedUsd: Number.isFinite(cacheSavedUsd) && cacheSavedUsd > 0 ? cacheSavedUsd : 0,
    priced: true
  };
}

export function formatCost(usd, { currency = 'USD', exchangeRate = 7.2, priced = true } = {}) {
  if (!priced) return '—';
  const isCny = currency === 'CNY';
  const symbol = isCny ? '¥' : '$';
  const rate = isCny && Number.isFinite(Number(exchangeRate)) && Number(exchangeRate) > 0 ? Number(exchangeRate) : 1;
  const raw = Math.max(0, Number(usd) || 0) * rate;
  if (raw === 0) return `${symbol}0`;
  let decimals = 2;
  if (raw < 0.0001) decimals = 6;
  else if (raw < 0.01) decimals = 4;
  const fixed = raw.toFixed(decimals);
  const trimmed = fixed.includes('.') ? fixed.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1') : fixed;
  return `${symbol}${trimmed}`;
}

export function writeJsonAtomic(filePath, data) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  } catch {}
}

export function createPricingService({
  userDir,
  fetchImpl = globalThis.fetch,
  ttlMs = DEFAULT_PRICING_TTL_MS,
  now = Date.now
} = {}) {
  const cachePath = userDir ? path.join(userDir, 'openrouter-prices.json') : '';
  let mergedModels = { ...DEFAULT_FALLBACK_PRICES };
  let catalogIndex = buildCatalogIndex(mergedModels);
  let source = 'fallback';
  let openrouterCount = 0;
  let fetchedAt = '';
  let fetchedAtMs = 0;
  let lastError = '';
  let refreshing = false;
  let lastAttemptAt = -Infinity;
  let version = 1;
  let inFlight = null;

  const rebuildCatalog = (openrouterModels) => {
    const next = Object.create(null);
    for (const [k, v] of Object.entries(DEFAULT_FALLBACK_PRICES)) {
      next[k] = v;
    }
    let orCount = 0;
    if (openrouterModels && typeof openrouterModels === 'object') {
      for (const [k, v] of Object.entries(openrouterModels)) {
        if (!k || FORBIDDEN_KEYS.has(k) || !v || typeof v !== 'object') continue;
        next[k] = v;
        orCount++;
      }
    }
    mergedModels = next;
    catalogIndex = buildCatalogIndex(mergedModels);
    openrouterCount = orCount;
    source = orCount > 0 ? 'openrouter' : 'fallback';
  };

  if (cachePath) {
    try {
      if (fs.existsSync(cachePath)) {
        const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (cached && typeof cached === 'object' && cached.models && typeof cached.models === 'object') {
          rebuildCatalog(cached.models);
          if (typeof cached.fetchedAt === 'string') {
            fetchedAt = cached.fetchedAt;
            const parsedMs = Date.parse(cached.fetchedAt);
            if (Number.isFinite(parsedMs)) fetchedAtMs = parsedMs;
          }
        }
      }
    } catch {}
  }

  const getStatus = () => ({
    source,
    openrouterCount,
    totalModelCount: Object.keys(mergedModels).length,
    fetchedAt,
    refreshing,
    lastError,
    version
  });

  const persistCache = (models, isoTs) => {
    writeJsonAtomic(cachePath, { fetchedAt: isoTs, source: 'openrouter', models });
  };

  const refresh = async ({ force = false } = {}) => {
    if (inFlight) return inFlight;
    const currentMs = now();
    if (!force) {
      if (fetchedAtMs > 0 && currentMs - fetchedAtMs < ttlMs) {
        return { ok: true, updated: false, skipped: true, status: getStatus() };
      }
      if (currentMs - lastAttemptAt < REFRESH_FAIL_BACKOFF_MS) {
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
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('OpenRouter price fetch timed out')), FETCH_TIMEOUT_MS);
      timer.unref?.();
      try {
        const res = await fetchImpl(OPENROUTER_MODELS_URL, {
          method: 'GET',
          headers: { 'user-agent': 'antigravity-codex-theme' },
          signal: controller.signal
        });
        if (!res || !res.ok) {
          throw new Error(`HTTP ${res ? res.status : 'unknown'}`);
        }
        const json = await res.json();
        const { models } = parseOpenRouterModels(json);
        const nowMs = now();
        const isoTs = new Date(nowMs).toISOString();
        rebuildCatalog(models);
        fetchedAt = isoTs;
        fetchedAtMs = nowMs;
        lastError = '';
        version += 1;
        persistCache(models, isoTs);
        return { ok: true, updated: true, status: getStatus() };
      } catch (err) {
        lastError = err?.message || String(err || 'Refresh failed');
        return { ok: false, updated: false, error: lastError, status: getStatus() };
      } finally {
        clearTimeout(timer);
        refreshing = false;
        inFlight = null;
      }
    })();

    return inFlight;
  };

  return {
    refresh,
    refreshIfStale: () => refresh({ force: false }),
    resolve: (input) => resolveModelPrice(input, catalogIndex),
    getStatus,
    getVersion: () => version
  };
}

let sharedFallbackCatalogIndex = null;
function getSharedFallbackCatalogIndex() {
  if (!sharedFallbackCatalogIndex) {
    sharedFallbackCatalogIndex = buildCatalogIndex(DEFAULT_FALLBACK_PRICES);
  }
  return sharedFallbackCatalogIndex;
}

export function createCostContext({ pricingService = null, fxService = null, getConfig = null } = {}) {
  const cfg = (typeof getConfig === 'function' ? getConfig() : getConfig) || {};
  const enabled = Boolean(cfg.modules?.pricing);
  const currency = cfg.pricingCurrency === 'CNY' ? 'CNY' : 'USD';
  const rawRate =
    fxService && typeof fxService.getRate === 'function'
      ? fxService.getRate(cfg.pricingExchangeRate)
      : Number(cfg.pricingExchangeRate);
  const exchangeRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 7.2;
  const pricingVersion = pricingService && typeof pricingService.getVersion === 'function' ? pricingService.getVersion() : 0;
  const fxVersion = fxService && typeof fxService.getVersion === 'function' ? fxService.getVersion() : 0;
  const pricingStatus = pricingService && typeof pricingService.getStatus === 'function' ? pricingService.getStatus() : null;
  const fxStatus = fxService && typeof fxService.getStatus === 'function' ? fxService.getStatus() : null;
  const pricingSource = pricingStatus?.source || 'fallback';
  const fxSource = fxStatus?.source || 'builtin';
  const priceSig = `${enabled ? 1 : 0}:${pricingVersion}:${fxVersion}:${currency}:${exchangeRate}:${pricingSource}`;
  const currencyCfg = { currency, exchangeRate };
  const lookupCache = new Map();

  const resolvePrice = (input) => {
    if (!enabled || !input) return null;
    const query =
      typeof input === 'string'
        ? { modelName: input }
        : { modelId: input.modelId || '', modelName: input.modelName || input.model || '' };
    const cacheKey = `${query.modelId || ''}\u0000${query.modelName || ''}`;
    if (lookupCache.has(cacheKey)) return lookupCache.get(cacheKey);
    const hit = pricingService
      ? pricingService.resolve(query)
      : resolveModelPrice(query, getSharedFallbackCatalogIndex());
    lookupCache.set(cacheKey, hit);
    return hit;
  };

  const computeCost = (gen) => {
    if (!enabled) {
      return {
        totalUsd: 0,
        inputUsd: 0,
        cacheReadUsd: 0,
        cacheWriteUsd: 0,
        outputUsd: 0,
        cacheSavedUsd: 0,
        priced: false
      };
    }
    const hit = resolvePrice(gen);
    return computeGenerationCost(gen, hit && hit.entry ? hit.entry : null);
  };

  return {
    cfg,
    enabled,
    currency,
    exchangeRate,
    currencyCfg,
    pricingVersion,
    fxVersion,
    pricingSource,
    fxSource,
    priceSig,
    resolvePrice,
    computeCost
  };
}

export function fmtTokUpper(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v === 0) return '0';
  const scaled = (x) => (x >= 100 ? String(Math.round(x)) : String(Math.round(x * 10) / 10));
  if (v < 1000) return String(Math.round(v));
  if (v >= 999500) return scaled(v / 1000000) + 'M';
  return scaled(v / 1000) + 'K';
}

export function summarizeUsageWindow(entries, costCtx, { nowMs = Date.now(), getTimestampMs = (e) => e?.tsMs ?? e?.ms ?? 0 } = {}) {
  const cutoff7d = nowMs - 7 * 86400000;
  const cutoff24h = nowMs - 86400000;
  const mkAcc = () => ({
    calls: 0,
    inTok: 0,
    cacheTok: 0,
    outTok: 0,
    totalTokens: 0,
    costUsd: 0,
    pricedCount: 0
  });
  const h24Acc = mkAcc();
  const d7Acc = mkAcc();

  const addTo = (acc, item, cost) => {
    const inTok = item.inTok || 0;
    const cacheTok = (item.cacheRead || 0) + (item.cacheWrite || 0);
    const outTok = item.outTok || 0;
    acc.calls += 1;
    acc.inTok += inTok;
    acc.cacheTok += cacheTok;
    acc.outTok += outTok;
    acc.totalTokens += inTok + cacheTok + outTok;
    if (cost.priced) {
      acc.costUsd += cost.totalUsd;
      acc.pricedCount += 1;
    }
  };

  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    const ts = getTimestampMs(item);
    if (ts < cutoff7d) continue;
    const cost = costCtx.computeCost(item);
    addTo(d7Acc, item, cost);
    if (ts >= cutoff24h) {
      addTo(h24Acc, item, cost);
    }
  }

  const finalize = (acc) => {
    const priced = acc.calls === 0 || acc.pricedCount > 0;
    return {
      calls: acc.calls,
      inTok: acc.inTok,
      cacheTok: acc.cacheTok,
      outTok: acc.outTok,
      totalTokens: acc.totalTokens,
      totalTokensStr: fmtTokUpper(acc.totalTokens),
      costUsd: Number(acc.costUsd.toFixed(6)),
      costStr: formatCost(acc.costUsd, { ...costCtx.currencyCfg, priced }),
      priced
    };
  };

  const h24 = finalize(h24Acc);
  const d7 = finalize(d7Acc);
  const sig = `${costCtx.priceSig}|24:${h24.calls}:${h24.totalTokens}:${h24.costStr}|7d:${d7.calls}:${d7.totalTokens}:${d7.costStr}`;
  return {
    sig,
    currency: costCtx.currency,
    pricingSource: costCtx.pricingSource,
    h24,
    d7
  };
}
