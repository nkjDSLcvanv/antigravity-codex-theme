/**
 * tests/pricing-dock.test.mjs — OpenRouter Pricing, DSH Dock Bar & All-Stats Cost Integration Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_FALLBACK_PRICES,
  parseOpenRouterModels,
  buildCatalogIndex,
  resolveModelPrice,
  computeGenerationCost,
  formatCost,
  createPricingService,
  createCostContext,
  summarizeUsageWindow,
  writeJsonAtomic
} from '../core/daemon/pricing.mjs';
import {
  DEFAULT_CNY_RATE,
  FRANKFURTER_USD_URL,
  ER_API_USD_URL,
  parseFrankfurterCnyResponse,
  parseErApiCnyResponse,
  createFxRatesService
} from '../core/daemon/fx-rates.mjs';
import { createMetricsReader } from '../core/daemon/sqlite-metrics.mjs';
import { createUsageAnalyticsReader } from '../core/daemon/usage-analytics.mjs';
import {
  fmtTokUpper,
  buildInlineTelemetryHtml,
  buildMetricsTooltipHtml,
  buildTurnSummaries
} from '../core/daemon/telemetry-renderer.mjs';
import { sanitizeConfigPatch } from '../core/daemon/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('parseOpenRouterModels converts per-token strings to USD/MTok, handles overrides, and skips negative/unsafe entries', () => {
  const payload = {
    data: [
      {
        id: 'openrouter/auto',
        pricing: { prompt: '-1', completion: '-1' }
      },
      {
        id: '__proto__',
        pricing: { prompt: '0.000001', completion: '0.000002' }
      },
      {
        id: 'google/gemini-4-neon',
        pricing: {
          prompt: '0.000003',
          completion: '0.000015',
          input_cache_read: '0.00000015',
          input_cache_write: '0.0000000833333333333333'
        }
      },
      {
        id: 'openai/gpt-6-astra',
        pricing: {
          prompt: '0.00001',
          completion: '0.00005',
          input_cache_read: '0.000001',
          overrides: [
            {
              min_prompt_tokens: 272000,
              prompt: '0.00002',
              completion: '0.000075',
              input_cache_read: '0.000002'
            }
          ]
        }
      }
    ]
  };

  const { models, count } = parseOpenRouterModels(payload);
  assert.equal(count, 2);
  assert.equal(models['openrouter/auto'], undefined);
  assert.equal(Object.hasOwn(models, '__proto__'), false);
  assert.deepEqual(models['google/gemini-4-neon'], {
    input: 3,
    output: 15,
    cachedInput: 0.15,
    cacheWrite: 0.083333
  });
  assert.deepEqual(models['openai/gpt-6-astra'].longContext, {
    aboveInputTokens: 272000,
    input: 20,
    output: 75,
    cachedInput: 2
  });
  assert.throws(() => parseOpenRouterModels({ data: null }), /Invalid OpenRouter/);
});

test('resolveModelPrice matches Antigravity model IDs, display names, and Orchestrator aliases while skipping :batch/:free', () => {
  const index = buildCatalogIndex({
    'google/gemini-4-neon:batch': { input: 1.5, output: 7.5 },
    'google/gemini-4-neon': { input: 3, output: 15, cachedInput: 0.15 },
    'google/gemini-4-hydrogen': { input: 1.5, output: 7.5, cachedInput: 0.075 },
    'anthropic/claude-sonnet-5.5': { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 2.5 },
    'openai/gpt-5.3-codex': { input: 1.75, output: 14, cachedInput: 0.175 }
  });

  assert.equal(resolveModelPrice('gemini-4-neon', index)?.matchedId, 'google/gemini-4-neon');
  assert.equal(
    resolveModelPrice({ modelId: 'gemini-4-neon', modelName: 'Gemini 4 Neon (High)' }, index)?.matchedId,
    'google/gemini-4-neon'
  );
  assert.equal(
    resolveModelPrice({ modelId: '', modelName: 'Orchestrator (Neon)' }, index)?.matchedId,
    'google/gemini-4-neon'
  );
  assert.equal(
    resolveModelPrice({ modelId: 'gemini-pro-orchestrator-hydrogen', modelName: 'Gemini 4 Hydrogen (Orchestrator)' }, index)?.matchedId,
    'google/gemini-4-hydrogen'
  );
  assert.equal(
    resolveModelPrice({ modelId: 'claude-sonnet-5-5-medium', modelName: 'Claude Sonnet 5.5 (Medium)' }, index)?.matchedId,
    'anthropic/claude-sonnet-5.5'
  );
  assert.equal(resolveModelPrice('gpt-5.3-codex-2026-08-17', index)?.matchedId, 'openai/gpt-5.3-codex');
  assert.equal(resolveModelPrice('unknown-model-xyz', index), null);
});

test('computeGenerationCost and formatCost calculate token bucket costs, cache savings, longContext tiers, USD & CNY', () => {
  const entry = {
    input: 3,
    output: 15,
    cachedInput: 0.15,
    cacheWrite: 0.5,
    longContext: {
      aboveInputTokens: 200000,
      input: 6,
      output: 30,
      cachedInput: 0.3,
      cacheWrite: 1
    }
  };
  const normal = computeGenerationCost(
    { inTok: 10000, cacheRead: 100000, cacheWrite: 20000, outTok: 2000 },
    entry
  );
  assert.equal(normal.priced, true);
  // 0.03 + 0.015 + 0.01 + 0.03 = 0.085
  assert.ok(Math.abs(normal.totalUsd - 0.085) < 1e-9);
  // cacheSaved = 100k * (3 - 0.15) / 1M = 0.285
  assert.ok(Math.abs(normal.cacheSavedUsd - 0.285) < 1e-9);

  const longCtx = computeGenerationCost(
    { inTok: 150000, cacheRead: 100000, cacheWrite: 0, outTok: 1000 },
    entry
  );
  // 150k*6 + 100k*0.3 + 1k*30 = (900k + 30k + 30k)/1M = 0.96
  assert.ok(Math.abs(longCtx.totalUsd - 0.96) < 1e-9);

  const unpriced = computeGenerationCost({ inTok: 100, outTok: 50 }, null);
  assert.equal(unpriced.priced, false);
  assert.equal(unpriced.totalUsd, 0);

  assert.equal(formatCost(0.085, { currency: 'USD', priced: true }), '$0.09');
  assert.equal(formatCost(0.0032, { currency: 'USD', priced: true }), '$0.0032');
  assert.equal(formatCost(0, { currency: 'CNY', exchangeRate: 7.2, priced: true }), '¥0');
  assert.equal(formatCost(1, { currency: 'CNY', exchangeRate: 7.2, priced: true }), '¥7.2');
  assert.equal(formatCost(0.5, { currency: 'USD', priced: false }), '—');
});

test('createPricingService fetches OpenRouter catalog, persists to disk, reloads cache, and handles errors safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pricing-test-'));
  let nowMs = 1_700_000_000_000;
  let callCount = 0;
  const mockFetch = async () => {
    callCount++;
    if (callCount === 2) {
      return { ok: false, status: 503 };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            id: 'google/gemini-4-neon',
            pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' }
          },
          {
            id: 'custom/new-model',
            pricing: { prompt: '0.000001', completion: '0.000002' }
          }
        ]
      })
    };
  };

  try {
    const svc = createPricingService({ userDir: tmpDir, fetchImpl: mockFetch, now: () => nowMs });
    assert.equal(svc.getStatus().source, 'fallback');
    assert.equal(svc.resolve('gemini-4-neon')?.entry.input, DEFAULT_FALLBACK_PRICES['google/gemini-4-neon'].input);

    const r1 = await svc.refresh({ force: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.updated, true);
    assert.equal(svc.getStatus().source, 'openrouter');
    assert.equal(svc.getStatus().openrouterCount, 2);
    assert.equal(svc.getVersion(), 2);
    assert.equal(svc.resolve('gemini-4-neon')?.entry.input, 4);
    assert.equal(svc.resolve('custom/new-model')?.entry.output, 2);

    // Stale check within TTL skips fetch
    const rSkip = await svc.refreshIfStale();
    assert.equal(rSkip.skipped, true);
    assert.equal(callCount, 1);

    // Failed force refresh preserves existing OpenRouter catalog and records lastError
    const rFail = await svc.refresh({ force: true });
    assert.equal(rFail.ok, false);
    assert.equal(rFail.updated, false);
    assert.match(svc.getStatus().lastError, /503/);
    assert.equal(svc.resolve('custom/new-model')?.entry.output, 2);

    // New service instance loads persisted cache from user/openrouter-prices.json
    const svc2 = createPricingService({ userDir: tmpDir, fetchImpl: mockFetch, now: () => nowMs });
    assert.equal(svc2.getStatus().source, 'openrouter');
    assert.equal(svc2.resolve('custom/new-model')?.entry.output, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildInlineTelemetryHtml renders dsh-cost-meter dock style and appends prices to compact/detailed/tooltip/turns', () => {
  const dot = '<span class="ag-ctx-pending-dot ag-dot-idle"></span>';
  assert.equal(fmtTokUpper(610400), '610K');
  assert.equal(fmtTokUpper(3200000), '3.2M');
  assert.equal(fmtTokUpper(3900000), '3.9M');
  assert.equal(fmtTokUpper(109000), '109K');

  const dockHtml = buildInlineTelemetryHtml({
    telemetryLayout: 'dock',
    statusDotHtml: dot,
    displayTps: 41,
    ctxClass: 'ag-ctx-ok',
    ctxPct: 22,
    compactedPending: false,
    sessionCacheRate: '84.0',
    userStepsCount: 1,
    validCount: 25,
    totalIn: 610000,
    totalCacheWrite: 200000,
    totalCache: 3000000,
    totalOut: 109000,
    totalTokens: 3919000,
    sessionCostStr: '¥0',
    sessionCostPriced: true
  });
  assert.ok(dockHtml.includes('1 轮 25 步'));
  assert.ok(dockHtml.includes('41 tok/s'));
  assert.ok(dockHtml.includes('3.9M tok'));
  assert.ok(dockHtml.includes('缓存命中 84%'));
  assert.ok(dockHtml.includes('本会话 ¥0'));
  assert.ok(!dockHtml.includes('命中 84.0%'));
  assert.ok(dockHtml.includes('输入 610K'));
  assert.ok(dockHtml.includes('缓存 3.2M'));
  assert.ok(dockHtml.includes('输出 109K'));
  assert.ok(dockHtml.includes('22%'));
  assert.ok(dockHtml.includes('ag-dock-ring'));

  const compactWithCost = buildInlineTelemetryHtml({
    telemetryLayout: 'compact',
    statusDotHtml: dot,
    displayTps: 88,
    ctxClass: 'ag-ctx-ok',
    ctxPct: 30,
    lastCacheRate: '80.0',
    sessionCacheRate: '82.0',
    sessionCostStr: '$0.42',
    sessionCostPriced: true
  });
  assert.ok(compactWithCost.includes('$0.42'));

  const index = buildCatalogIndex(DEFAULT_FALLBACK_PRICES);
  const turns = buildTurnSummaries(
    [
      {
        idx: 0,
        inTok: 100000,
        outTok: 10000,
        cacheWrite: 0,
        cacheRead: 900000,
        ctx: 1000000,
        maxCtx: 1000000,
        maxStepIdx: 3,
        modelId: 'gemini-4-neon',
        modelName: 'Gemini 4 Neon (High)',
        thinkTok: 2000,
        respTok: 8000,
        ttft: 0.8,
        stream: 12.5,
        totDur: 13.3
      }
    ],
    [1],
    0,
    256000,
    {
      resolvePrice: (g) => resolveModelPrice(g, index),
      currencyCfg: { currency: 'USD', exchangeRate: 7.2 }
    }
  );
  assert.equal(turns.length, 1);
  assert.equal(turns[0].priced, true);
  // 0.3 + 0.135 + 0.15 = 0.5849999999999999 -> $0.58
  assert.equal(turns[0].costStr, '$0.58');
  assert.equal(turns[0].inStr, '100k');
  assert.equal(turns[0].cacheStr, '900k');
  assert.ok(turns[0].badgeText.includes('$0.58 · 输入 100k · 缓存 900k (90.0%) · 输出 10k · 800 tok/s'));
  assert.ok(turns[0].badgeHtml.includes('ag-turn-cost'));
  assert.ok(turns[0].badgeHtml.includes('输入 100k'));
  assert.ok(turns[0].badgeHtml.includes('缓存 900k (90.0%)'));
  assert.ok(turns[0].badgeHtml.includes('输出 10k'));

  const ttHtml = buildMetricsTooltipHtml({
    genIdx: 1,
    streamTps: 100,
    e2eTps: 80,
    streamTpsValid: true,
    last: { inTok: 100000, outTok: 10000, cacheWrite: 0, cacheRead: 900000, ctx: 1000000, thinkTok: 2000, respTok: 8000, ttft: 0.8, stream: 12.5, totDur: 13.3 },
    lastCacheRate: '90.0',
    ctxPct: 50,
    contextLimitTokens: 2000000,
    limitKStr: '2M',
    remainCtx: 1000000,
    compactedPending: false,
    compactSummaryKb: 0,
    compactingNow: false,
    generatingPending: false,
    pendingRetrying: false,
    lastErrorMsg: '',
    turnSteps: 2,
    turnOut: 10000,
    turnThink: 2000,
    turnResp: 8000,
    turnDur: 5.8,
    userStepsCount: 1,
    validCount: 1,
    totalIn: 100000,
    totalCacheWrite: 0,
    totalCache: 900000,
    totalPrompt: 1000000,
    sessionCacheRate: '90.0',
    totalOut: 10000,
    totalThink: 2000,
    totalResp: 8000,
    lastCost: { totalUsd: 0.585, priced: true },
    turnCost: { totalUsd: 0.585, priced: true },
    sessionCost: { totalUsd: 0.585, inputUsd: 0.3, cacheReadUsd: 0.135, cacheWriteUsd: 0, outputUsd: 0.15, cacheSavedUsd: 2.565, priced: true },
    byModelCosts: [{ model: 'Gemini 4 Neon (High)', calls: 1, totalUsd: 0.585, priced: true }],
    currencyCfg: { currency: 'USD', exchangeRate: 7.2 },
    pricingSource: 'openrouter'
  });
  assert.ok(ttHtml.includes('会话花费'));
  assert.ok(ttHtml.includes('$0.58'));
  assert.ok(ttHtml.includes('累计费用拆分'));
  assert.ok(ttHtml.includes('OpenRouter'));
  assert.ok(ttHtml.includes('Gemini 4 Neon (High)'));
});

test('50-telemetry-ui mounts dock pill below composer card inside inputBox', () => {
  const nodes = [];
  class FakeEl {
    constructor(tag, opts = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.id = opts.id || '';
      this.className = opts.className || '';
      this.attrs = new Map(Object.entries(opts.attrs || {}));
      if (this.id) this.attrs.set('id', this.id);
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.style = { display: '' };
      this._innerHTML = '';
      this.textContent = opts.textContent || '';
      this.classList = {
        contains: (c) => String(this.className || '').split(/\s+/).includes(c),
        add: () => {},
        remove: () => {}
      };
      nodes.push(this);
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur._isRoot) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get nextSibling() { return this.nextElementSibling; }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 && i + 1 < this.parentElement.children.length ? this.parentElement.children[i + 1] : null;
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(h) {
      this._innerHTML = String(h || '');
      if (this.classList.contains('ag-live-metrics-pill') && this._innerHTML.includes('ag-live-metrics-text')) {
        if (!this.children.some((c) => c.classList.contains('ag-live-metrics-text'))) {
          this.appendChild(new FakeEl('SPAN', { id: 'ag-live-metrics-text', className: 'ag-live-metrics-text' }));
        }
      }
    }
    appendChild(c) {
      if (c.parentElement) c.parentElement.removeChild(c);
      c.parentElement = this;
      c.parentNode = this;
      this.children.push(c);
      return c;
    }
    insertBefore(c, ref) {
      if (c.parentElement) c.parentElement.removeChild(c);
      c.parentElement = this;
      c.parentNode = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i === -1) this.children.push(c);
      else this.children.splice(i, 0, c);
      return c;
    }
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i !== -1) this.children.splice(i, 1);
      c.parentElement = null;
      c.parentNode = null;
      return c;
    }
    remove() { if (this.parentElement) this.parentElement.removeChild(this); }
    contains(t) {
      let cur = t;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener() {}
    removeEventListener() {}
    getBoundingClientRect() { return { width: 760, height: 28, top: 600, bottom: 628, left: 0, right: 760 }; }
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).some((s) => {
        if (s.startsWith('.')) return this.classList.contains(s.slice(1));
        if (s.startsWith('#')) return this.id === s.slice(1).replace(/\\/g, '');
        if (s.startsWith('[') && s.endsWith(']')) {
          const inner = s.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq === -1) return this.hasAttribute(inner);
          return this.getAttribute(inner.slice(0, eq).trim()) === inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        }
        return false;
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentElement; }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => { for (const ch of n.children) { if (ch.matches(sel)) out.push(ch); walk(ch); } };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const cid = '58b8db37-d172-4d42-b1dd-19915dba962e';
  const body = new FakeEl('BODY');
  body._isRoot = true;
  const convView = new FakeEl('DIV', { attrs: { 'data-testid': 'conversation-view', 'data-cascade-id': cid } });
  const inputBox = new FakeEl('DIV', { id: 'antigravity.agentSidePanelInputBox', className: 'surface-composer' });
  const card = new FakeEl('DIV', { className: 'surface-composer-card' });
  const footer = new FakeEl('DIV', { className: 'agy-composer-footer', attrs: { 'data-agent-composer-root': '' } });
  const leftGroup = new FakeEl('DIV');
  const modelTrigger = new FakeEl('BUTTON', { attrs: { 'data-testid': 'model-selector-trigger' }, textContent: 'Gemini 4 Neon High' });
  const rightGroup = new FakeEl('DIV');
  body.appendChild(convView);
  convView.appendChild(inputBox);
  inputBox.appendChild(card);
  card.appendChild(footer);
  footer.appendChild(leftGroup);
  leftGroup.appendChild(modelTrigger);
  footer.appendChild(rightGroup);

  const head = new FakeEl('HEAD');
  head._isRoot = true;
  const fakeDoc = {
    head,
    body,
    hidden: false,
    documentElement: new FakeEl('HTML'),
    getElementById: (id) => body.querySelector('#' + id) || head.querySelector('#' + id),
    createElement: (tag) => new FakeEl(tag),
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    addEventListener() {},
    removeEventListener() {}
  };
  const boot = {
    version: 'test',
    modules: { theme: false, i18n: false, metrics: true, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false },
    telemetryLayout: 'dock',
    css: '',
    i18n: { exact: {}, prefix: [], substring: [] }
  };
  const fakeWin = {
    document: fakeDoc,
    location: { pathname: '/c/' + cid },
    navigator: { onLine: true },
    history: { pushState() {}, replaceState() {} },
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row' }),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} },
    __agRequestMetrics() {},
    __ag_boot: boot
  };
  fakeWin.top = fakeWin;
  const sandbox = {
    __AG_BOOT_PAYLOAD__: boot,
    window: fakeWin,
    document: fakeDoc,
    location: fakeWin.location,
    navigator: fakeWin.navigator,
    history: fakeWin.history,
    getComputedStyle: fakeWin.getComputedStyle,
    requestAnimationFrame: fakeWin.requestAnimationFrame,
    cancelAnimationFrame: fakeWin.cancelAnimationFrame,
    ResizeObserver: fakeWin.ResizeObserver,
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    console
  };
  const code = ['00-head.js', '30-antigravity-probe.js', '40-status-machine.js', '50-telemetry-ui.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');
  vm.runInNewContext(code, sandbox);
  fakeWin.__ag_on_route_change();

  const pill = fakeDoc.getElementById('ag-live-metrics-pill');
  assert.ok(pill);
  assert.equal(pill.getAttribute('data-ag-row-mode'), 'dock');
  assert.equal(footer.getAttribute('data-ag-row-mode'), 'dock');
  assert.equal(pill.parentElement, inputBox, 'dock pill must mount inside inputBox directly below card');
  assert.equal(card.nextElementSibling, pill);
});

test('sanitizeConfigPatch validates dock layout and pricing preferences', () => {
  const next = sanitizeConfigPatch(
    { telemetryLayout: 'compact', pricingCurrency: 'USD', pricingExchangeRate: 7.2, pricingAutoRefresh: true },
    { telemetryLayout: 'dock', pricingCurrency: 'CNY', pricingExchangeRate: 7.15, pricingAutoRefresh: false }
  );
  assert.equal(next.telemetryLayout, 'dock');
  assert.equal(next.pricingCurrency, 'CNY');
  assert.equal(next.pricingExchangeRate, 7.15);
  assert.equal(next.pricingAutoRefresh, false);

  const rejected = sanitizeConfigPatch(next, {
    telemetryLayout: 'invalid',
    pricingCurrency: 'EUR',
    pricingExchangeRate: -5,
    pricingAutoRefresh: 'yes'
  });
  assert.equal(rejected.telemetryLayout, 'dock');
  assert.equal(rejected.pricingCurrency, 'CNY');
  assert.equal(rejected.pricingExchangeRate, 7.15);
  assert.equal(rejected.pricingAutoRefresh, false);
});

test('getUsageSummary aggregates rolling 24h and 7d tokens & costs across conversation DBs', () => {
  const encodeVarint = (num) => {
    const bytes = [];
    let n = BigInt(num);
    while (n >= 0x80n) {
      bytes.push(Number((n & 0x7fn) | 0x80n));
      n >>= 7n;
    }
    bytes.push(Number(n));
    return Buffer.from(bytes);
  };
  const fieldVarint = (fn, val) => Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
  const fieldBytes = (fn, bufOrStr) => {
    const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
    return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(buf.length), buf]);
  };
  const makeStepMeta = (tsMs) => {
    const sec = Math.floor(tsMs / 1000);
    return fieldBytes(1, fieldVarint(1, sec));
  };
  const makeGenBlob = ({ stepIdx, modelId, inTok, outTok, cacheRead }) => {
    const usage = Buffer.concat([fieldVarint(2, inTok), fieldVarint(3, outTok), fieldVarint(5, cacheRead)]);
    const chat = Buffer.concat([fieldBytes(4, usage), fieldBytes(19, modelId)]);
    return Buffer.concat([fieldBytes(1, chat), fieldBytes(2, encodeVarint(stepIdx))]);
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-usage-summary-'));
  const nowMs = Date.UTC(2026, 10, 27, 12, 0, 0);
  try {
    const createDb = (name, rows) => {
      const dbPath = path.join(tmpDir, name);
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);');
      const insStep = db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)');
      const insGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)');
      for (let i = 0; i < rows.length; i++) {
        insStep.run(i + 1, makeStepMeta(rows[i].tsMs));
        insGen.run(i, makeGenBlob({ stepIdx: i + 1, ...rows[i] }));
      }
      db.close();
      return dbPath;
    };

    // DB1: 2h ago (in both 24h and 7d) + 3d ago (in 7d only)
    createDb('conv-a.db', [
      { tsMs: nowMs - 2 * 3600000, modelId: 'gemini-4-neon', inTok: 100000, outTok: 10000, cacheRead: 900000 },
      { tsMs: nowMs - 3 * 86400000, modelId: 'gemini-4-neon', inTok: 200000, outTok: 20000, cacheRead: 800000 }
    ]);
    // DB2: 10d ago (excluded from both 24h and 7d)
    const oldPath = createDb('conv-old.db', [
      { tsMs: nowMs - 10 * 86400000, modelId: 'gemini-4-neon', inTok: 500000, outTok: 50000, cacheRead: 0 }
    ]);
    const oldSec = (nowMs - 10 * 86400000) / 1000;
    fs.utimesSync(oldPath, oldSec, oldSec);

    let currency = 'USD';
    const reader = createMetricsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => ({ pricingCurrency: currency, pricingExchangeRate: 7.2, modules: { pricing: true } })
    });

    const usd = reader.getUsageSummary(tmpDir, { nowMs, force: true });
    assert.ok(usd);
    assert.equal(usd.h24.calls, 1);
    assert.equal(usd.h24.totalTokens, 1010000);
    assert.equal(usd.h24.totalTokensStr, '1M');
    // gemini-4-neon: 0.1*3 + 0.01*15 + 0.9*0.15 = 0.585 -> $0.58
    assert.equal(usd.h24.costStr, '$0.58');

    assert.equal(usd.d7.calls, 2);
    assert.equal(usd.d7.totalTokens, 2030000);
    assert.equal(usd.d7.totalTokensStr, '2M');
    // 3d ago: 0.2*3 + 0.02*15 + 0.8*0.15 = 1.02; total = 1.605 -> $1.6
    assert.equal(usd.d7.costStr, '$1.6');

    // Switching currency to CNY recomputes immediately without ignoring cache
    currency = 'CNY';
    const cny = reader.getUsageSummary(tmpDir, { nowMs, force: false });
    assert.equal(cny.currency, 'CNY');
    assert.match(cny.h24.costStr, /^¥/);
    assert.match(cny.d7.costStr, /^¥/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('55-quota-ui renders 24h and 7d usage totals below sidebar quota pools', async () => {
  const code = ['00-head.js', '30-antigravity-probe.js', '55-quota-ui.js', '90-tail.js']
    .map((p) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', p), 'utf8'))
    .join('\n');

  class FakeQuotaEl {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.id = attrs.id || '';
      this.className = attrs.className || '';
      this.attrs = new Map(Object.entries(attrs));
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.style = {};
      this.innerHTML = '';
      this.textContent = attrs.textContent || '';
      this.innerText = attrs.textContent || '';
      this.classList = {
        contains: (c) => String(this.className || '').split(/\s+/).includes(c),
        add: () => {},
        remove: () => {}
      };
    }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur._isRoot) return true; cur = cur.parentElement; }
      return false;
    }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 && i + 1 < this.parentElement.children.length ? this.parentElement.children[i + 1] : null;
    }
    appendChild(c) {
      if (c.parentElement) c.parentElement.removeChild(c);
      c.parentElement = this;
      c.parentNode = this;
      this.children.push(c);
      return c;
    }
    insertBefore(c, ref) {
      if (c.parentElement) c.parentElement.removeChild(c);
      c.parentElement = this;
      c.parentNode = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i === -1) this.children.push(c);
      else this.children.splice(i, 0, c);
      return c;
    }
    remove() { if (this.parentElement) this.parentElement.removeChild(this); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v); }
    getAttribute(k) { return k === 'id' ? (this.id || null) : k === 'class' ? (this.className || null) : (this.attrs.get(k) ?? null); }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener() {}
    removeEventListener() {}
    getBoundingClientRect() { return { width: 240, height: 74, left: 8, top: 760, right: 248, bottom: 834 }; }
    matches(sel) {
      if (sel === 'body *') return true;
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      const m = sel.match(/^\[([^=\]]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
      if (m) return m[2] === undefined ? this.hasAttribute(m[1]) : this.getAttribute(m[1]) === m[2];
      return false;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => { for (const ch of n.children) { if (ch.matches(sel)) out.push(ch); walk(ch); } };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const body = new FakeQuotaEl('BODY');
  body._isRoot = true;
  const head = new FakeQuotaEl('HEAD');
  head._isRoot = true;
  const sidebarBottom = new FakeQuotaEl('DIV');
  const settingsBtn = new FakeQuotaEl('BUTTON', { 'data-testid': 'settings-button' });
  sidebarBottom.appendChild(settingsBtn);
  body.appendChild(sidebarBottom);
  sidebarBottom.__reactFiber$test = {
    memoizedProps: {
      value: {
        core: {
          cloudCodeService: {
            retrieveUserQuotaSummary: async () => ({
              response: {
                groups: [
                  {
                    displayName: 'Gemini Models',
                    description: 'Models within this group: Gemini 4 Neon',
                    buckets: [
                      { window: '5h', remaining: { case: 'remainingFraction', value: 0.99 } },
                      { window: 'weekly', remaining: { case: 'remainingFraction', value: 0.99 } }
                    ]
                  }
                ]
              }
            })
          }
        }
      }
    },
    return: null
  };

  const fakeDoc = {
    head,
    body,
    hidden: false,
    documentElement: new FakeQuotaEl('HTML'),
    getElementById: (id) => head.querySelector('#' + id) || body.querySelector('#' + id),
    createElement: (tag) => new FakeQuotaEl(tag),
    getElementsByTagName: (t) => (t === 'head' ? [head] : []),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {}
  };
  const sandbox = {
    __AG_BOOT_PAYLOAD__: {
      version: '1.4.2-test',
      platform: 'darwin',
      enabled: true,
      cssText: '',
      customCss: '',
      themeVars: {},
      i18nDict: {},
      modules: { theme: false, i18n: true, metrics: true, pricing: true, quota: true, quotaSidebar: true, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false },
      selectors: {},
      userConfig: { modules: { i18n: true, quota: true, metrics: true, pricing: true } },
      customJs: ''
    },
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    innerWidth: 1280,
    innerHeight: 900,
    document: fakeDoc,
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout(fn) { fn(); return 1; },
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    MutationObserver: class { observe() {} disconnect() {} },
    console
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);
  await new Promise((r) => setImmediate(r));

  sandbox.__ag_render_usage_summary({
    h24: { calls: 12, totalTokensStr: '25M', costStr: '¥38.5' },
    d7: { calls: 84, totalTokensStr: '131.1M', costStr: '¥214.2' }
  });

  const quotaEl = fakeDoc.getElementById('ag-quota');
  assert.ok(quotaEl);
  assert.equal(quotaEl.nextElementSibling, settingsBtn);
  assert.ok(quotaEl.innerHTML.includes('ag-quota-usage'));
  assert.ok(quotaEl.innerHTML.includes('用量统计'));
  assert.ok(quotaEl.innerHTML.includes('>24h<'));
  assert.ok(quotaEl.innerHTML.includes('>7d<'));
  assert.ok(quotaEl.innerHTML.includes('¥38.5'));
  assert.ok(quotaEl.innerHTML.includes('25M tok'));
  assert.ok(quotaEl.innerHTML.includes('¥214.2'));
  assert.ok(quotaEl.innerHTML.includes('131.1M tok'));
});

test('parseFrankfurterCnyResponse and parseErApiCnyResponse validate API payloads cleanly', () => {
  const ff = parseFrankfurterCnyResponse({
    amount: 1,
    base: 'USD',
    date: '2026-11-30',
    rates: { CNY: 7.2456 }
  });
  assert.equal(ff.source, 'frankfurter');
  assert.equal(ff.date, '2026-11-30');
  assert.equal(ff.rate, 7.2456);

  const er = parseErApiCnyResponse({
    result: 'success',
    time_last_update_utc: 'Mon, 30 Nov 2026 00:02:31 +0000',
    rates: { CNY: 7.251 }
  });
  assert.equal(er.source, 'er-api');
  assert.equal(er.date, '2026-11-30');
  assert.equal(er.rate, 7.251);

  assert.throws(() => parseFrankfurterCnyResponse({ rates: {} }), /Missing CNY/);
  assert.throws(() => parseErApiCnyResponse({ result: 'error', rates: { CNY: 7.2 } }), /ExchangeRate-API error/);
  assert.throws(() => parseErApiCnyResponse({ result: 'success', rates: { CNY: -1 } }), /Missing CNY/);
});

test('createFxRatesService syncs Frankfurter, caches to disk, falls back to ER-API, and handles offline retry backoff', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-fx-test-'));
  try {
    let nowMs = Date.parse('2026-11-30T06:00:00.000Z');
    const calls = [];
    const svc = createFxRatesService({
      userDir: tmpDir,
      now: () => nowMs,
      fetchImpl: async (url) => {
        calls.push(url);
        if (url === FRANKFURTER_USD_URL) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ date: '2026-11-30', rates: { CNY: 7.2412 } })
          };
        }
        throw new Error('unexpected fallback call');
      }
    });

    assert.equal(svc.getStatus().source, 'builtin');
    assert.equal(svc.getRate(), DEFAULT_CNY_RATE);

    const r1 = await svc.refreshIfStale();
    assert.equal(r1.ok, true);
    assert.equal(r1.updated, true);
    assert.equal(svc.getStatus().source, 'frankfurter');
    assert.equal(svc.getStatus().date, '2026-11-30');
    assert.equal(svc.getRate(), 7.2412);
    assert.deepEqual(calls, [FRANKFURTER_USD_URL]);

    // Within 24h TTL: refreshIfStale skips network
    nowMs += 60 * 60 * 1000;
    const r2 = await svc.refreshIfStale();
    assert.equal(r2.ok, true);
    assert.equal(r2.skipped, true);
    assert.equal(calls.length, 1);

    // Reload from disk cache in a fresh instance
    const reloaded = createFxRatesService({
      userDir: tmpDir,
      now: () => nowMs,
      fetchImpl: async () => {
        throw new Error('offline');
      }
    });
    assert.equal(reloaded.getStatus().source, 'frankfurter');
    assert.equal(reloaded.getRate(), 7.2412);

    // Primary fails -> falls back to ExchangeRate-API
    const fallbackCalls = [];
    const fallbackSvc = createFxRatesService({
      userDir: path.join(tmpDir, 'fb'),
      now: () => nowMs,
      fetchImpl: async (url) => {
        fallbackCalls.push(url);
        if (url === FRANKFURTER_USD_URL) {
          return { ok: false, status: 503 };
        }
        if (url === ER_API_USD_URL) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              result: 'success',
              time_last_update_unix: Math.floor(nowMs / 1000),
              rates: { CNY: 7.2688 }
            })
          };
        }
        throw new Error('unexpected url');
      }
    });
    const fbRes = await fallbackSvc.refresh({ force: true });
    assert.equal(fbRes.ok, true);
    assert.equal(fallbackSvc.getStatus().source, 'er-api');
    assert.equal(fallbackSvc.getRate(), 7.2688);
    assert.deepEqual(fallbackCalls, [FRANKFURTER_USD_URL, ER_API_USD_URL]);

    // Both fail -> preserves rate, enforces 60s cooldown, force bypasses cooldown
    let failCount = 0;
    const offlineSvc = createFxRatesService({
      userDir: path.join(tmpDir, 'offline'),
      now: () => nowMs,
      fetchImpl: async () => {
        failCount++;
        throw new Error('network down');
      }
    });
    const fail1 = await offlineSvc.refreshIfStale();
    assert.equal(fail1.ok, false);
    assert.equal(offlineSvc.getRate(), DEFAULT_CNY_RATE);
    assert.equal(failCount, 2);

    const failSkipped = await offlineSvc.refreshIfStale();
    assert.equal(failSkipped.skipped, true);
    assert.equal(failCount, 2);

    const failForced = await offlineSvc.refresh({ force: true });
    assert.equal(failForced.ok, false);
    assert.equal(failCount, 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createMetricsReader uses live fxService rate and invalidates cache after FX refresh', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-fx-metrics-'));
  try {
    const nowMs = Date.parse('2026-11-30T08:00:00.000Z');
    const cid = '11111111-2222-3333-4444-555555555555';
    const dbPath = path.join(tmpDir, `${cid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, error_details BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);
    `);

    const encVarint = (n) => {
      const out = [];
      let v = BigInt(n);
      while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
      }
      out.push(Number(v));
      return Buffer.from(out);
    };
    const encFieldVarint = (field, val) => Buffer.concat([encVarint((field << 3) | 0), encVarint(val)]);
    const encFieldBytes = (field, bufOrStr) => {
      const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
      return Buffer.concat([encVarint((field << 3) | 2), encVarint(buf.length), buf]);
    };

    const stepMeta = encFieldBytes(1, encFieldVarint(1, Math.floor(nowMs / 1000)));
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(0, 14, 3, stepMeta);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(1, 15, 3, stepMeta);

    // gen_metadata: 1M input tokens of google/gemini-4-neon ($3/MTok => $3.00 USD)
    const usageBuf = Buffer.concat([encFieldVarint(2, 1_000_000), encFieldVarint(3, 0), encFieldVarint(5, 0)]);
    const chatBuf = Buffer.concat([encFieldBytes(4, usageBuf), encFieldBytes(19, 'google/gemini-4-neon')]);
    const genRow = Buffer.concat([encFieldBytes(1, chatBuf), encFieldBytes(2, encVarint(1))]);
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)').run(0, genRow);
    db.close();

    let apiRate = 7.0;
    const fxService = createFxRatesService({
      userDir: path.join(tmpDir, 'fx'),
      now: () => nowMs,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ date: '2026-11-30', rates: { CNY: apiRate } })
      })
    });
    const reader = createMetricsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => ({ pricingCurrency: 'CNY', pricingExchangeRate: 7.2, telemetryLayout: 'dock', modules: { pricing: true } }),
      fxService
    });

    // Before sync: built-in 7.2 => $3 * 7.2 = ¥21.6
    const before = reader.parseConversationMetrics(cid, tmpDir);
    assert.equal(before.stats.costStr, '¥21.6');
    const summaryBefore = reader.getUsageSummary(tmpDir, { nowMs, force: true });
    assert.equal(summaryBefore.h24.costStr, '¥21.6');

    // Sync FX to 7.0 => $3 * 7.0 = ¥21
    await fxService.refresh({ force: true });
    const after1 = reader.parseConversationMetrics(cid, tmpDir);
    assert.equal(after1.stats.costStr, '¥21');
    const summaryAfter1 = reader.getUsageSummary(tmpDir, { nowMs });
    assert.equal(summaryAfter1.h24.costStr, '¥21');

    // Refresh FX to 7.5 => $3 * 7.5 = ¥22.5
    apiRate = 7.5;
    await fxService.refresh({ force: true });
    const after2 = reader.parseConversationMetrics(cid, tmpDir);
    assert.equal(after2.stats.costStr, '¥22.5');
    const summaryAfter2 = reader.getUsageSummary(tmpDir, { nowMs });
    assert.equal(summaryAfter2.h24.costStr, '¥22.5');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('75-settings-ui renders API FX rate status and refresh button in CNY mode', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/75-settings-ui.js'), 'utf8');
  assert.ok(src.includes('__agRefreshExchangeRate'));
  assert.ok(src.includes('ag-s-refresh-fx'));
  assert.ok(src.includes('Frankfurter (ECB)'));
  assert.ok(src.includes('ExchangeRate-API'));
  assert.ok(!src.includes('id="ag-s-exchange-rate"'));
});

test('createUsageAnalyticsReader computes USD/CNY costs, cache savings, distributions, and log cost fields', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ua-cost-'));
  try {
    const nowMs = Date.parse('2026-11-30T10:00:00.000Z');
    const prevMs = nowMs - 2 * 86400000;
    const cid = '22222222-3333-4444-5555-666666666666';
    const dbPath = path.join(tmpDir, `${cid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, error_details BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);
      CREATE TABLE trajectory_metadata_blob (data BLOB);
    `);

    const encVarint = (n) => {
      const out = [];
      let v = BigInt(n);
      while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
      }
      out.push(Number(v));
      return Buffer.from(out);
    };
    const encFieldVarint = (field, val) => Buffer.concat([encVarint((field << 3) | 0), encVarint(val)]);
    const encFieldBytes = (field, bufOrStr) => {
      const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
      return Buffer.concat([encVarint((field << 3) | 2), encVarint(buf.length), buf]);
    };

    const metaNow = encFieldBytes(1, encFieldVarint(1, Math.floor(nowMs / 1000)));
    const metaPrev = encFieldBytes(1, encFieldVarint(1, Math.floor(prevMs / 1000)));
    db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(
      encFieldBytes(2, encFieldVarint(1, Math.floor(prevMs / 1000)))
    );
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(0, 14, 3, metaPrev);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(1, 15, 3, metaPrev);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(2, 14, 3, metaNow);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(3, 15, 3, metaNow);

    // gen 0 (prev day): 1M input tokens of google/gemini-4-neon ($3/MTok => $3.00)
    const usage0 = Buffer.concat([encFieldVarint(2, 1_000_000), encFieldVarint(3, 0), encFieldVarint(5, 0)]);
    const chat0 = Buffer.concat([encFieldBytes(4, usage0), encFieldBytes(19, 'google/gemini-4-neon')]);
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)').run(
      0,
      Buffer.concat([encFieldBytes(1, chat0), encFieldBytes(2, encVarint(1))])
    );

    // gen 1 (today): 100k in ($0.30) + 900k cacheRead ($0.135, saved $2.565) + 10k out ($0.15) = $0.585
    const usage1 = Buffer.concat([
      encFieldVarint(2, 100_000),
      encFieldVarint(3, 10_000),
      encFieldVarint(5, 900_000)
    ]);
    const chat1 = Buffer.concat([encFieldBytes(4, usage1), encFieldBytes(19, 'google/gemini-4-neon')]);
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)').run(
      1,
      Buffer.concat([encFieldBytes(1, chat1), encFieldBytes(2, encVarint(3))])
    );
    db.close();

    const fxService = createFxRatesService({
      userDir: path.join(tmpDir, 'fx'),
      now: () => nowMs,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ date: '2026-11-30', rates: { CNY: 7.5 } })
      })
    });
    await fxService.refresh({ force: true });
    const pricingService = createPricingService({ userDir: path.join(tmpDir, 'pricing') });

    const reader = createUsageAnalyticsReader({
      getDatabaseSync: () => DatabaseSync,
      pricingService,
      fxService,
      getConfig: () => ({ pricingCurrency: 'CNY', pricingExchangeRate: 7.2, modules: { pricing: true } })
    });

    const resToday = await reader.getUsageAnalytics(tmpDir, { range: 'today', nowMs });
    assert.equal(resToday.pricing.currency, 'CNY');
    assert.equal(resToday.pricing.exchangeRate, 7.5);
    assert.equal(resToday.kpis.totalCostUsd, 0.585);
    assert.equal(resToday.kpis.cacheSavedUsd, 2.565);
    assert.equal(resToday.kpis.pricedCalls, 1);
    assert.equal(resToday.logs.items.length, 1);
    assert.equal(resToday.logs.items[0].priced, true);
    assert.equal(resToday.logs.items[0].costUsd, 0.585);
    assert.equal(resToday.distributions.model[0].costUsd, 0.585);
    assert.equal(resToday.distributions.model[0].shareCost, 100);

    const res7d = await reader.getUsageAnalytics(tmpDir, { days: 7, nowMs });
    assert.equal(res7d.kpis.totalCostUsd, 3.585);
    assert.equal(res7d.kpis.cacheSavedUsd, 2.565);
    assert.equal(res7d.kpis.pricedCalls, 2);

    // Unified getWindowSummary matches getUsageAnalytics 24h & 7d cost/tokens
    const winSummary = await reader.getWindowSummary(tmpDir, { nowMs, force: true });
    assert.equal(winSummary.currency, 'CNY');
    assert.equal(winSummary.h24.calls, 1);
    assert.equal(winSummary.h24.costUsd, 0.585);
    assert.equal(winSummary.d7.calls, 2);
    assert.equal(winSummary.d7.costUsd, 3.585);
    assert.equal(winSummary.d7.totalTokens, res7d.kpis.totalTok);

    // Shared createCostContext computes identical currency, FX rate & cost
    const ctx = createCostContext({ pricingService, fxService, getConfig: () => ({ pricingCurrency: 'CNY', modules: { pricing: true } }) });
    assert.equal(ctx.currency, 'CNY');
    assert.equal(ctx.exchangeRate, 7.5);
    const c = ctx.computeCost({ modelName: 'google/gemini-4-neon', inTok: 1_000_000, outTok: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(c.totalUsd, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('68-usage-analytics renders Est. Cost KPI, Cost trend, Cost donut mode, and log cost breakdown', async () => {
  const code = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/68-usage-analytics.js'), 'utf8');
  const noopEl = () => ({
    tagName: 'DIV',
    nodeType: 1,
    children: [],
    attrs: new Map(),
    listeners: [],
    style: { removeProperty() {}, setProperty() {} },
    dataset: {},
    classList: { contains: () => false, toggle() {}, add() {}, remove() {} },
    appendChild(c) { this.children.push(c); c.parentNode = c.parentElement = this; return c; },
    insertBefore(c) { return this.appendChild(c); },
    remove() {},
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); },
    getAttribute(k) { return k === 'id' ? this.id : this.attrs.get(k) ?? null; },
    removeAttribute(k) { this.attrs.delete(k); },
    hasAttribute(k) { return this.attrs.has(k); },
    matches: () => false,
    closest: () => null,
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener(type, fn) { this.listeners.push({ type, fn }); },
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((l) => l.type !== type || l.fn !== fn); }
  });
  const root = noopEl();
  const docListeners = new Map();
  const sandbox = {
    ENABLED: true,
    IS_SWARM_PLUGIN_FRAME: false,
    MODULES: { i18n: true, usageAnalytics: true, pricing: true },
    window: { __ag_cleanup_fns: [] },
    document: {
      createElement: () => noopEl(),
      addEventListener: (t, fn) => {
        if (!docListeners.has(t)) docListeners.set(t, []);
        docListeners.get(t).push(fn);
      },
      removeEventListener: (t, fn) => {
        docListeners.set(t, (docListeners.get(t) || []).filter((f) => f !== fn));
      }
    },
    CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Promise
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nthis.__createPane = createUsageAnalyticsPane;', sandbox);

  let reqCount = 0;
  const payload = {
    ok: true,
    sqliteAvailable: true,
    generatedAtMs: Date.parse('2026-11-30T10:00:00.000Z'),
    range: '7d',
    isHourly: false,
    pricing: { enabled: true, currency: 'CNY', exchangeRate: 7.2, pricingSource: 'openrouter', fxSource: 'frankfurter' },
    window: { dayKeys: ['2026-11-29', '2026-11-30'] },
    kpis: {
      totalTok: 1010000, inTok: 100000, outTok: 10000, thinkTok: 2000, respTok: 8000,
      cacheRead: 900000, cacheWrite: 0, effectiveTok: 110000, calls: 1, activeChats: 1,
      cacheHitRate: 90, avgTps: 100, avgTtftSec: 0.8,
      totalCostUsd: 0.585, cacheSavedUsd: 2.565, pricedCalls: 1, unpricedCalls: 0, prevPeriodCostUsd: 0.5
    },
    filterOptions: { models: ['Gemini 4 Neon'], projects: [], efforts: ['high'] },
    history: {
      days: [
        { date: '2026-11-29', detail: { inTok: 0, cacheRead: 0, cacheWrite: 0, outTok: 0, calls: 0, costUsd: 0, cacheSavedUsd: 0 } },
        { date: '2026-11-30', detail: { inTok: 100000, cacheRead: 900000, cacheWrite: 0, outTok: 10000, calls: 1, costUsd: 0.585, cacheSavedUsd: 2.565 } }
      ],
      hours: [],
      series: []
    },
    heatmap: { hourly: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tok: 0, calls: 0, costUsd: 0 }))), calendar: { days: [], activeDays: 1, currentStreak: 1 } },
    distributions: {
      model: [{ key: 'Gemini 4 Neon', label: 'Gemini 4 Neon', totalTok: 1010000, calls: 1, costUsd: 0.585, shareTok: 100, shareCalls: 100, shareCost: 100 }],
      project: [],
      effort: [],
      tokenType: [{ key: 'cacheRead', label: 'cacheRead', totalTok: 900000, calls: 0, costUsd: 0.135, shareTok: 89.1, shareCalls: 0, shareCost: 23.1 }],
      source: []
    },
    logs: {
      items: [{
        id: 'c1:0', chatId: '11111111-2222-3333-4444-555555555555', projectId: 'Unassigned', fallbackTitle: 'Cost check',
        isSubagent: false, ms: Date.parse('2026-11-30T10:00:00.000Z'), day: '2026-11-30', step: 1,
        model: 'Gemini 4 Neon', fullModel: 'Gemini 4 Neon (High)', effort: 'high',
        inTok: 100000, cacheRead: 900000, cacheWrite: 0, outTok: 10000, thinkTok: 2000, respTok: 8000,
        ctx: 1000000, maxCtx: 1000000, ctxPct: 100, cacheHitRate: 90, ttft: 0.8, stream: 12.5, durSec: 13.3, tps: 800,
        errCode: 0, errMsg: '', priced: true, costUsd: 0.585, inputUsd: 0.3, cacheReadUsd: 0.135, cacheWriteUsd: 0, outputUsd: 0.15, cacheSavedUsd: 2.565
      }],
      totalMatched: 1, totalAll: 1, errorCount: 0, slowCount: 0, page: 1, pageSize: 20, totalPages: 1
    }
  };

  let currencyCalls = [];
  const pane = sandbox.__createPane({
    root,
    request: async () => { reqCount++; return payload; },
    isZhUi: () => true,
    openChat: async () => true,
    setCurrency: (next) => currencyCalls.push(next)
  });
  await pane.show();

  // 0.585 * 7.2 = 4.212 -> ¥4.21; saved 2.565 * 7.2 = 18.468 -> ¥18.47
  assert.ok(root.innerHTML.includes('预估费用'));
  assert.ok(root.innerHTML.includes('¥4.21'));
  assert.ok(root.innerHTML.includes('缓存省 ¥18.47'));
  assert.ok(root.innerHTML.includes('data-ua-action="trend-metric" data-ua-value="cost"'));
  assert.ok(root.innerHTML.includes('ag-ua-ch-legend ag-ua-ch-legend--sub'));
  assert.ok(root.innerHTML.includes('data-ua-action="donut-mode" data-ua-value="model:cost"'));
  assert.ok(root.innerHTML.includes('data-ua-action="currency" data-ua-value="CNY" aria-pressed="true"'));

  const clickHandler = root.listeners.find((l) => l.type === 'click').fn;
  clickHandler({ target: { closest: () => ({ disabled: false, getAttribute: (k) => k === 'data-ua-action' ? 'trend-metric' : 'cost' }) } });
  assert.ok(root.innerHTML.includes('data-ua-value="cost" aria-pressed="true"'));

  clickHandler({ target: { closest: () => ({ disabled: false, getAttribute: (k) => k === 'data-ua-action' ? 'donut-mode' : 'model:cost' }) } });
  assert.ok(root.innerHTML.includes('data-ua-value="model:cost" aria-pressed="true"'));

  clickHandler({ target: { closest: () => ({ disabled: false, getAttribute: (k) => k === 'data-ua-action' ? 'expand-log' : 'c1:0' }) } });
  assert.ok(root.innerHTML.includes('ag-ua-cost-strip'));
  assert.ok(root.innerHTML.includes('缓存节省 ¥18.47'));

  // Currency toggle in Usage & Analytics updates display immediately and calls setCurrency
  clickHandler({ target: { closest: () => ({ disabled: false, getAttribute: (k) => k === 'data-ua-action' ? 'currency' : 'USD' }) } });
  assert.deepEqual(currencyCalls, ['USD']);
  assert.ok(root.innerHTML.includes('$0.58'));
  assert.ok(root.innerHTML.includes('data-ua-action="currency" data-ua-value="USD" aria-pressed="true"'));

  // ag-pricing-updated triggers refresh
  for (const fn of docListeners.get('ag-pricing-updated') || []) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(reqCount, 2);

  pane.destroy();
  assert.equal((docListeners.get('ag-pricing-updated') || []).length, 0);
});

test('75-settings-ui places Model Pricing & Cost right below Group 2 with master switch and sublist', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/75-settings-ui.js'), 'utf8');
  const idxGroup2 = src.indexOf('// Group 2: Quota & Usage Analytics');
  const idxPricing = src.indexOf('// Model Pricing & Cost');
  const idxGroup3 = src.indexOf('// Group 3: Live Status & Telemetry');
  assert.ok(idxGroup2 > 0 && idxPricing > idxGroup2 && idxGroup3 > idxPricing);
  assert.ok(src.includes("cfg.telemetryLayout === 'dock' ? ' hidden' : ''"));
  assert.ok(src.includes('id="ag-s-sw-pricing"'));
  assert.ok(src.includes('data-bind-mod="pricing"'));
  assert.ok(src.includes("pricingOn ? '' : ' hidden'"));
});

test('modules.pricing = false hides all cost UI in metrics, dock, tooltip, turns, sidebar summary, and Usage Analytics', async () => {
  const base = { modules: { theme: true, metrics: true, pricing: true } };
  const patched = sanitizeConfigPatch(base, { modules: { pricing: false } });
  assert.equal(patched.modules.pricing, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pricing-off-'));
  try {
    const nowMs = Date.parse('2026-11-30T08:00:00.000Z');
    const cid = '33333333-4444-5555-6666-777777777777';
    const dbPath = path.join(tmpDir, `${cid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, error_details BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);
      CREATE TABLE trajectory_metadata_blob (data BLOB);
    `);

    const encVarint = (n) => {
      const out = [];
      let v = BigInt(n);
      while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
      }
      out.push(Number(v));
      return Buffer.from(out);
    };
    const encFieldVarint = (field, val) => Buffer.concat([encVarint((field << 3) | 0), encVarint(val)]);
    const encFieldBytes = (field, bufOrStr) => {
      const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
      return Buffer.concat([encVarint((field << 3) | 2), encVarint(buf.length), buf]);
    };

    const stepMeta = encFieldBytes(1, encFieldVarint(1, Math.floor(nowMs / 1000)));
    db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(
      encFieldBytes(2, encFieldVarint(1, Math.floor(nowMs / 1000)))
    );
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(0, 14, 3, stepMeta);
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(1, 15, 3, stepMeta);
    const usageBuf = Buffer.concat([encFieldVarint(2, 100_000), encFieldVarint(3, 10_000), encFieldVarint(5, 900_000)]);
    const chatBuf = Buffer.concat([encFieldBytes(4, usageBuf), encFieldBytes(19, 'google/gemini-4-neon')]);
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)').run(
      0,
      Buffer.concat([encFieldBytes(1, chatBuf), encFieldBytes(2, encVarint(1))])
    );
    db.close();

    let pricingEnabled = false;
    const reader = createMetricsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => ({ pricingCurrency: 'CNY', telemetryLayout: 'dock', modules: { pricing: pricingEnabled } })
    });
    const offMetrics = reader.parseConversationMetrics(cid, tmpDir);
    assert.equal(offMetrics.stats.priced, false);
    assert.equal(offMetrics.stats.costStr, '');
    assert.ok(!offMetrics.inlineHtml.includes('本会话'));
    assert.ok(offMetrics.inlineHtml.includes('输入 100K'));
    assert.ok(!offMetrics.tooltipHtml.includes('ag-tt-bento-4'));
    assert.ok(!offMetrics.tooltipHtml.includes('会话花费'));
    assert.ok(!offMetrics.tooltipHtml.includes('累计费用拆分'));
    assert.equal(offMetrics.turns[0].priced, false);
    assert.ok(!offMetrics.turns[0].badgeHtml.includes('ag-turn-cost'));
    assert.equal(reader.getUsageSummary(tmpDir, { nowMs, force: true }), null);

    // Toggle back on -> cache invalidates cleanly and restores cost UI
    pricingEnabled = true;
    const onMetrics = reader.parseConversationMetrics(cid, tmpDir);
    assert.equal(onMetrics.stats.priced, true);
    assert.ok(onMetrics.inlineHtml.includes('本会话'));
    assert.ok(onMetrics.tooltipHtml.includes('ag-tt-bento-4'));
    assert.ok(onMetrics.turns[0].badgeHtml.includes('ag-turn-cost'));
    assert.ok(reader.getUsageSummary(tmpDir, { nowMs, force: true }) !== null);

    const uaReader = createUsageAnalyticsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => ({ pricingCurrency: 'CNY', modules: { pricing: false } })
    });
    const uaOff = await uaReader.getUsageAnalytics(tmpDir, { range: 'today', nowMs });
    assert.equal(uaOff.pricing.enabled, false);
    assert.equal(uaOff.kpis.totalCostUsd, 0);
    assert.equal(uaOff.kpis.pricedCalls, 0);
    assert.equal(await uaReader.getWindowSummary(tmpDir, { nowMs, force: true }), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Usage Analytics UI with pricing disabled renders 5 KPIs, 8 log cols, and zero cost controls
  const code = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/68-usage-analytics.js'), 'utf8');
  const noopEl = () => ({
    tagName: 'DIV',
    nodeType: 1,
    children: [],
    attrs: new Map(),
    listeners: [],
    style: { removeProperty() {}, setProperty() {} },
    dataset: {},
    classList: { contains: () => false, toggle() {}, add() {}, remove() {} },
    appendChild(c) { this.children.push(c); c.parentNode = c.parentElement = this; return c; },
    insertBefore(c) { return this.appendChild(c); },
    remove() {},
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    removeAttribute(k) { this.attrs.delete(k); },
    hasAttribute(k) { return this.attrs.has(k); },
    matches: () => false,
    closest: () => null,
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener(type, fn) { this.listeners.push({ type, fn }); },
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((l) => l.type !== type || l.fn !== fn); }
  });
  const root = noopEl();
  const sandbox = {
    ENABLED: true,
    IS_SWARM_PLUGIN_FRAME: false,
    MODULES: { i18n: true, usageAnalytics: true, pricing: false },
    window: { __ag_cleanup_fns: [] },
    document: { createElement: () => noopEl(), addEventListener() {}, removeEventListener() {} },
    setTimeout, clearTimeout, requestAnimationFrame: (cb) => setTimeout(cb, 0), cancelAnimationFrame: clearTimeout,
    Date, Math, Number, String, Array, Object, Map, Set, Promise
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nthis.__createPane = createUsageAnalyticsPane;', sandbox);
  const pane = sandbox.__createPane({
    root,
    request: async () => ({
      ok: true,
      sqliteAvailable: true,
      generatedAtMs: Date.now(),
      range: '7d',
      isHourly: false,
      pricing: { enabled: false, currency: 'CNY', exchangeRate: 7.2 },
      window: { dayKeys: ['2026-11-30'] },
      kpis: { totalTok: 100, inTok: 50, outTok: 50, thinkTok: 0, respTok: 50, cacheRead: 0, cacheWrite: 0, effectiveTok: 100, calls: 1, activeChats: 1, cacheHitRate: 0, avgTps: 50, avgTtftSec: 0.5, totalCostUsd: 0 },
      filterOptions: { models: [], projects: [], efforts: [] },
      history: { days: [], hours: [], series: [] },
      heatmap: { hourly: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tok: 0, calls: 0 }))), calendar: { days: [], activeDays: 0, currentStreak: 0 } },
      distributions: { model: [], project: [], effort: [], tokenType: [], source: [] },
      logs: { items: [{ id: 'c1:0', chatId: '11111111-2222-3333-4444-555555555555', projectId: 'Unassigned', fallbackTitle: 'No cost', isSubagent: false, ms: Date.now(), day: '2026-11-30', step: 1, model: 'Gemini', effort: 'standard', inTok: 50, cacheRead: 0, cacheWrite: 0, outTok: 50, thinkTok: 0, respTok: 50, ctx: 50, maxCtx: 1000, ctxPct: 5, cacheHitRate: 0, ttft: 0.5, stream: 1, durSec: 1.5, tps: 50, errCode: 0, errMsg: '', priced: false, costUsd: 0 }], totalMatched: 1, totalAll: 1, errorCount: 0, slowCount: 0, page: 1, pageSize: 20, totalPages: 1 }
    }),
    isZhUi: () => true,
    openChat: async () => true
  });
  await pane.show();
  assert.ok(root.innerHTML.includes('ag-ua-kpi-row--5'));
  assert.ok(root.innerHTML.includes('ag-ua-log-card--nocost'));
  assert.ok(!root.innerHTML.includes('预估费用'));
  assert.ok(!root.innerHTML.includes('data-ua-action="currency"'));
  assert.ok(!root.innerHTML.includes('data-ua-action="trend-metric" data-ua-value="cost"'));
  assert.ok(!root.innerHTML.includes('data-ua-action="donut-mode" data-ua-value="model:cost"'));
  pane.destroy();

  // 55-quota-ui suppresses usage summary when MODULES.pricing is false and supports analytics-only + pricing
  const quotaCode = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/55-quota-ui.js'), 'utf8');
  assert.ok(quotaCode.includes('(MODULES.metrics !== false || MODULES.usageAnalytics) && MODULES.pricing && lastUsageSummary'));
  assert.ok(quotaCode.includes('if (!MODULES.pricing) {\n        window.__ag_last_usage_summary = null;'));
});

test('pricing defaults are opt-in, summarizeUsageWindow aggregates windows, and writeJsonAtomic secures 0o600 cache', () => {
  const defaultCfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'user/config.json'), 'utf8'));
  assert.equal(defaultCfg.telemetryLayout, 'compact');
  assert.equal(defaultCfg.modules.pricing, false);

  const offCtx = createCostContext({});
  assert.equal(offCtx.enabled, false);
  assert.equal(offCtx.computeCost({ modelName: 'google/gemini-4-neon', inTok: 1_000_000 }).priced, false);

  const onCtx = createCostContext({ getConfig: () => ({ pricingCurrency: 'USD', modules: { pricing: true } }) });
  const nowMs = Date.parse('2026-12-02T12:00:00.000Z');
  const win = summarizeUsageWindow(
    [
      { ms: nowMs - 3600_000, modelName: 'google/gemini-4-neon', inTok: 100_000, outTok: 10_000, cacheRead: 900_000, cacheWrite: 0 },
      { ms: nowMs - 3 * 86400_000, modelName: 'google/gemini-4-neon', inTok: 200_000, outTok: 20_000, cacheRead: 800_000, cacheWrite: 0 },
      { ms: nowMs - 10 * 86400_000, modelName: 'google/gemini-4-neon', inTok: 500_000, outTok: 0, cacheRead: 0, cacheWrite: 0 }
    ],
    onCtx,
    { nowMs }
  );
  assert.equal(win.h24.calls, 1);
  assert.equal(win.h24.costStr, '$0.58');
  assert.equal(win.d7.calls, 2);
  assert.equal(win.d7.costStr, '$1.6');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-atomic-'));
  try {
    const target = path.join(tmpDir, 'cache.json');
    writeJsonAtomic(target, { ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('68-usage-analytics shows Built-in subtitle on fallback pricing and renders sub-legend when pricing is enabled', async () => {
  const code = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/68-usage-analytics.js'), 'utf8');
  const noopEl = () => ({
    tagName: 'DIV',
    nodeType: 1,
    children: [],
    attrs: new Map(),
    listeners: [],
    style: { removeProperty() {}, setProperty() {} },
    dataset: {},
    classList: { contains: () => false, toggle() {}, add() {}, remove() {} },
    appendChild(c) { this.children.push(c); c.parentNode = c.parentElement = this; return c; },
    insertBefore(c) { return this.appendChild(c); },
    remove() {},
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    removeAttribute(k) { this.attrs.delete(k); },
    hasAttribute(k) { return this.attrs.has(k); },
    matches: () => false,
    closest: () => null,
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener(type, fn) { this.listeners.push({ type, fn }); },
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((l) => l.type !== type || l.fn !== fn); }
  });
  const root = noopEl();
  const sandbox = {
    ENABLED: true,
    IS_SWARM_PLUGIN_FRAME: false,
    MODULES: { i18n: true, usageAnalytics: true, pricing: true },
    window: { __ag_cleanup_fns: [] },
    document: { createElement: () => noopEl(), addEventListener() {}, removeEventListener() {} },
    setTimeout, clearTimeout, requestAnimationFrame: (cb) => setTimeout(cb, 0), cancelAnimationFrame: clearTimeout,
    Date, Math, Number, String, Array, Object, Map, Set, Promise
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nthis.__createPane = createUsageAnalyticsPane;', sandbox);
  const pane = sandbox.__createPane({
    root,
    request: async () => ({
      ok: true,
      sqliteAvailable: true,
      generatedAtMs: Date.now(),
      range: '7d',
      isHourly: false,
      pricing: { enabled: true, currency: 'CNY', exchangeRate: 7.2, pricingSource: 'fallback', fxSource: 'builtin' },
      window: { dayKeys: ['2026-12-01'] },
      kpis: { totalTok: 100, inTok: 100, outTok: 0, thinkTok: 0, respTok: 0, cacheRead: 0, cacheWrite: 0, effectiveTok: 100, calls: 1, activeChats: 1, cacheHitRate: 0, avgTps: 50, avgTtftSec: 0.5, totalCostUsd: 0.001, cacheSavedUsd: 0, pricedCalls: 1, unpricedCalls: 0 },
      filterOptions: { models: [], projects: [], efforts: [] },
      history: { days: [{ date: '2026-12-01', detail: { inTok: 100, cacheRead: 0, cacheWrite: 0, outTok: 0, calls: 1, costUsd: 0.001, cacheSavedUsd: 0 } }], hours: [], series: [] },
      heatmap: { hourly: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tok: 0, calls: 0 }))), calendar: { days: [], activeDays: 0, currentStreak: 0 } },
      distributions: { model: [], project: [], effort: [], tokenType: [], source: [] },
      logs: { items: [], totalMatched: 0, totalAll: 0, errorCount: 0, slowCount: 0, page: 1, pageSize: 20, totalPages: 1 }
    }),
    isZhUi: () => true,
    openChat: async () => true
  });
  await pane.show();
  assert.ok(root.innerHTML.includes('CNY · 内置价目'));
  assert.ok(root.innerHTML.includes('ag-ua-ch-legend--sub'));
  assert.ok(root.innerHTML.includes('ag-ua-ch--has-sub'));
  pane.destroy();
});
