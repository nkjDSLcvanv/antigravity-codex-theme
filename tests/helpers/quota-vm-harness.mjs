/**
 * tests/helpers/quota-vm-harness.mjs — Shared VM + FakeElement harness for Quota UI tests
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '../..');
const RUNTIME_DIR = path.join(ROOT_DIR, 'core', 'runtime');

const PROBE_SRC = fs.readFileSync(path.join(RUNTIME_DIR, '30-antigravity-probe.js'), 'utf8');
const QUOTA_SRC = fs.readFileSync(path.join(RUNTIME_DIR, '55-quota-ui.js'), 'utf8');
const ASSEMBLED_QUOTA_CODE = ['00-head.js', '30-antigravity-probe.js', '55-quota-ui.js', '90-tail.js']
  .map((p) => fs.readFileSync(path.join(RUNTIME_DIR, p), 'utf8'))
  .join('\n');

export const SAMPLE_QUOTA_RESPONSE = {
  response: {
    groups: [
      {
        displayName: 'Gemini Models',
        description:
          'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Orchestrator (Neon), Gemini 3.8 Flash',
        buckets: [
          {
            bucketId: 'gemini-weekly',
            window: 'weekly',
            remaining: { case: 'remainingFraction', value: 0.8827 },
            resetTime: { seconds: '1796089143', nanos: 0 },
            disabled: false
          },
          {
            bucketId: 'gemini-5h',
            window: '5h',
            remaining: { case: 'remainingFraction', value: 1 },
            resetTime: { seconds: '1795631635' }
          }
        ]
      },
      {
        displayName: 'Claude and GPT models',
        description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B',
        buckets: [
          {
            bucketId: '3p-weekly',
            window: 'weekly',
            remaining: { case: 'remainingFraction', value: 0.51 },
            resetTime: { seconds: '1796014353', nanos: 0 },
            disabled: false
          },
          {
            bucketId: '3p-5h',
            window: '5h',
            remaining: { case: 'remainingFraction', value: 0.9 },
            resetTime: { seconds: '1795631013', nanos: 0 },
            disabled: false
          }
        ]
      }
    ]
  }
};

const QUOTA_HELPER_EXPORTS = [
  'parseQuotaResetMs',
  'parseQuotaSummary',
  'formatShortPoolLabel',
  'formatPoolTitle',
  'stripQuotaEffortSuffix',
  'matchActiveQuotaGroupIndex',
  'classifyQuotaLevel',
  'computeQuotaSegments',
  'computeQuotaDotLevels',
  'normalizeQuotaStyle',
  'normalizeQuotaOtherStyle',
  'formatQuotaCountdownLabel',
  'formatQuotaModelShort',
  'formatQuotaCountdown',
  'formatQuotaResetDetail',
  'hasExpiredQuotaBucket'
].join(', ');

/**
 * Evaluate 30-antigravity-probe.js + 55-quota-ui.js in a minimal VM to access pure quota helpers.
 */
export function loadQuotaHelpers() {
  const sandbox = { console, Date, Math, Number, String, Array, Object, Boolean };
  vm.createContext(sandbox);
  vm.runInContext(`${PROBE_SRC}\n${QUOTA_SRC}\nglobalThis.__exports = { ${QUOTA_HELPER_EXPORTS} };`, sandbox);
  return sandbox.__exports;
}

export class FakeElement {
  constructor(tag, attrs = {}) {
    this.nodeType = 1;
    this.tagName = String(tag || 'DIV').toUpperCase();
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
    this._listeners = new Map();
    this.classList = {
      add: (c) => {
        const s = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
        s.add(c);
        this.className = Array.from(s).join(' ');
      },
      remove: (c) => {
        this.className = String(this.className || '')
          .split(/\s+/)
          .filter((x) => x && x !== c)
          .join(' ');
      },
      contains: (c) =>
        String(this.className || '')
          .split(/\s+/)
          .includes(c)
    };
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur._isRoot) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length ? this.parentElement.children[idx + 1] : null;
  }
  appendChild(ch) {
    if (ch.parentElement) ch.parentElement.removeChild(ch);
    ch.parentElement = this;
    ch.parentNode = this;
    this.children.push(ch);
    return ch;
  }
  insertBefore(ch, ref) {
    if (ch.parentElement) ch.parentElement.removeChild(ch);
    ch.parentElement = this;
    ch.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx === -1) this.children.push(ch);
    else this.children.splice(idx, 0, ch);
    return ch;
  }
  removeChild(ch) {
    const idx = this.children.indexOf(ch);
    if (idx !== -1) this.children.splice(idx, 1);
    ch.parentElement = null;
    ch.parentNode = null;
    return ch;
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
  }
  setAttribute(k, v) {
    const val = String(v);
    this.attrs.set(k, val);
    if (k === 'id') this.id = val;
    if (k === 'class') this.className = val;
  }
  getAttribute(k) {
    if (k === 'id') return this.id || null;
    if (k === 'class') return this.className || null;
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this.getAttribute(k) !== null;
  }
  removeAttribute(k) {
    this.attrs.delete(k);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this._listeners.get(type);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i !== -1) arr.splice(i, 1);
  }
  dispatch(type) {
    for (const fn of this._listeners.get(type) || []) fn();
  }
  getBoundingClientRect() {
    return { width: 240, height: 74, left: 8, top: 760, right: 248, bottom: 834 };
  }
  matches(sel) {
    if (sel === 'body *') return true;
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
    const m = sel.match(/^\[([^=\]]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
    if (m) {
      return m[2] === undefined ? this.hasAttribute(m[1]) : this.getAttribute(m[1]) === m[2];
    }
    return false;
  }
  querySelectorAll(sel) {
    const out = [];
    const visit = (node) => {
      for (const ch of node.children) {
        if (ch.matches(sel)) out.push(ch);
        visit(ch);
      }
    };
    visit(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
}

/**
 * Mount the assembled Quota UI runtime in a fake DOM + VM sandbox.
 */
export async function createQuotaUiHarness(opts = {}) {
  const body = new FakeElement('BODY');
  body._isRoot = true;
  const head = new FakeElement('HEAD');
  head._isRoot = true;

  let sidebar = null;
  let sidebarRoot = null;
  let footer = null;
  let settingsRow = null;
  let settingsBtn = null;
  let wslLabel = null;
  let insertBeforeCalls = 0;

  const fetchCalls = [];
  const origRetrieve =
    opts.retrieveQuota ||
    async function (forceRefresh) {
      fetchCalls.push(Boolean(forceRefresh));
      return SAMPLE_QUOTA_RESPONSE;
    };
  const fakeService = { retrieveUserQuotaSummary: origRetrieve };

  if (opts.withSidebar !== false) {
    settingsBtn = new FakeElement('BUTTON', {
      'data-testid': 'settings-button',
      textContent: opts.settingsText || 'Settings'
    });
    if (opts.wrapSettingsRow) {
      sidebarRoot = new FakeElement('DIV', { className: 'h-full w-full flex flex-col pb-2 bg-sidebar' });
      footer = new FakeElement('DIV', { className: 'flex flex-col gap-px pt-2 px-2' });
      settingsRow = new FakeElement('DIV', { className: 'flex items-center min-w-0' });
      settingsRow.appendChild(settingsBtn);
      if (opts.withWslLabel) {
        wslLabel = new FakeElement('SPAN', { 'data-testid': 'sidebar-wsl-label', textContent: 'WSL: Ubuntu' });
        settingsRow.appendChild(wslLabel);
      }
      footer.appendChild(settingsRow);
      sidebarRoot.appendChild(footer);
      body.appendChild(sidebarRoot);
      sidebar = footer;
      const fiberTarget = opts.fiberOn === 'root' ? sidebarRoot : footer;
      fiberTarget.__reactFiber$test = { memoizedProps: { value: { core: { cloudCodeService: fakeService } } }, return: null };
    } else {
      sidebar = new FakeElement('DIV', { className: 'flex flex-col gap-px pt-2 px-2' });
      sidebar.appendChild(settingsBtn);
      body.appendChild(sidebar);
      sidebar.__reactFiber$test = { memoizedProps: { value: { core: { cloudCodeService: fakeService } } }, return: null };
    }

    const origInsertBefore = sidebar.insertBefore.bind(sidebar);
    sidebar.insertBefore = (node, ref) => {
      insertBeforeCalls++;
      return origInsertBefore(node, ref);
    };
  }

  if (opts.staleQuota) {
    body.appendChild(new FakeElement('DIV', { id: 'ag-quota' }));
    body.appendChild(new FakeElement('DIV', { className: 'ag-quota-tt' }));
  }

  let modelTrigger = null;
  if (opts.modelLabel) {
    modelTrigger = new FakeElement('BUTTON', {
      'data-testid': 'model-selector-trigger',
      'aria-label': `Model: ${opts.modelLabel}`,
      textContent: opts.modelLabel
    });
    body.appendChild(modelTrigger);
  }

  if (opts.inputBoxModel) {
    const inputBox = new FakeElement('DIV', { id: 'antigravity.agentSidePanelInputBox' });
    inputBox.appendChild(new FakeElement('BUTTON', { textContent: opts.inputBoxModel }));
    body.appendChild(inputBox);
  }

  let metricsTt = null;
  if (opts.withMetricsTooltip) {
    metricsTt = new FakeElement('DIV', { id: 'ag-live-metrics-tooltip' });
    if (opts.staleMetricsFoot) {
      metricsTt.appendChild(new FakeElement('DIV', { className: 'ag-quota-tt' }));
    }
    body.appendChild(metricsTt);
  }

  const intervals = new Map();
  let nextTimerId = 1;
  let observerCb = null;
  const docListeners = new Map();
  const winListeners = new Map();
  const addL = (map, t, fn) => {
    if (!map.has(t)) map.set(t, []);
    map.get(t).push(fn);
  };
  const remL = (map, t, fn) => {
    const arr = map.get(t);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i !== -1) arr.splice(i, 1);
  };
  const fire = (map, t) => {
    for (const fn of [...(map.get(t) || [])]) fn();
  };

  const fakeDoc = {
    head,
    body,
    hidden: false,
    documentElement: new FakeElement('HTML'),
    getElementById: (id) => head.querySelector('#' + id) || body.querySelector('#' + id),
    createElement: (tag) => new FakeElement(tag),
    getElementsByTagName: (t) => (t === 'head' ? [head] : []),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (t, fn) => addL(docListeners, t, fn),
    removeEventListener: (t, fn) => remL(docListeners, t, fn)
  };

  const getNowFn = typeof opts.getNow === 'function' ? opts.getNow : typeof opts.now === 'number' ? () => opts.now : null;
  const DateImpl = getNowFn
    ? class extends Date {
        constructor(...args) {
          super(...(args.length === 0 ? [getNowFn()] : args));
        }
        static now() {
          return getNowFn();
        }
      }
    : Date;

  const platform = opts.platform || 'darwin';
  const modules = {
    theme: false,
    i18n: true,
    metrics: true,
    quota: true,
    quotaSidebar: true,
    promptSuggestions: false,
    deadlockHealer: false,
    zoomShortcuts: false,
    ...(opts.modules || {})
  };
  const userConfig = opts.userConfig || {
    ...(opts.quotaStyle ? { quotaStyle: opts.quotaStyle } : {}),
    ...(opts.quotaOtherStyle ? { quotaOtherStyle: opts.quotaOtherStyle } : {}),
    modules: {
      ...(modules.i18n ? { i18n: true } : {}),
      quota: modules.quota,
      quotaSidebar: modules.quotaSidebar
    }
  };

  const sandbox = {
    Date: DateImpl,
    __AG_BOOT_PAYLOAD__: {
      version: opts.version || '1.4.0-test',
      platform,
      enabled: true,
      cssText: '',
      customCss: '',
      themeVars: {},
      i18nDict: {},
      ...(opts.quotaStyle ? { quotaStyle: opts.quotaStyle } : {}),
      ...(opts.quotaOtherStyle ? { quotaOtherStyle: opts.quotaOtherStyle } : {}),
      modules,
      selectors: {},
      userConfig,
      customJs: '',
      ...(opts.boot || {})
    },
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '' },
    navigator: { platform: opts.navigatorPlatform || (platform === 'win32' ? 'Win32' : 'MacIntel'), onLine: true },
    history: { pushState() {}, replaceState() {} },
    innerWidth: 1280,
    innerHeight: 900,
    document: fakeDoc,
    addEventListener: (t, fn) => addL(winListeners, t, fn),
    removeEventListener: (t, fn) => remL(winListeners, t, fn),
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    setTimeout: opts.deferTimeouts
      ? () => nextTimerId++
      : (fn) => {
          fn();
          return nextTimerId++;
        },
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    MutationObserver: class {
      constructor(cb) {
        observerCb = cb;
      }
      observe() {}
      disconnect() {}
    },
    console
  };
  if (typeof opts.getComputedStyle === 'function') {
    const domRefs = { head, body, sidebar, sidebarRoot, footer, settingsRow, settingsBtn, wslLabel };
    sandbox.getComputedStyle = (el) => opts.getComputedStyle(el, domRefs);
  }
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${ASSEMBLED_QUOTA_CODE}`, sandbox);
  if (opts.settle !== false) {
    await new Promise((r) => setImmediate(r));
  }

  return {
    sandbox,
    document: fakeDoc,
    head,
    body,
    sidebar,
    sidebarRoot,
    footer,
    settingsRow,
    settingsBtn,
    wslLabel,
    modelTrigger,
    metricsTt,
    fakeService,
    origRetrieve,
    fetchCalls,
    intervals,
    docListeners,
    winListeners,
    fireWin: (t) => fire(winListeners, t),
    fireDoc: (t) => fire(docListeners, t),
    triggerObserver: () => {
      if (observerCb) observerCb();
    },
    getInsertBeforeCalls: () => insertBeforeCalls,
    getQuotaEl: () => fakeDoc.getElementById('ag-quota'),
    settle: () => new Promise((r) => setImmediate(r)),
    cleanup() {
      for (const fn of sandbox.__ag_cleanup_fns || []) fn();
    }
  };
}
