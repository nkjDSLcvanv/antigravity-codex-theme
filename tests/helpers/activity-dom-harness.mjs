/**
 * tests/helpers/activity-dom-harness.mjs — Shared VM + DOM harness for Activity View tests
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const RUNTIME_DIR = path.join(ROOT_DIR, 'core', 'runtime');

const ACTIVITY_SOURCE = fs.readFileSync(path.join(RUNTIME_DIR, '65-activity-view.js'), 'utf8');
const ASSEMBLED_ACTIVITY_CODE = ['00-head.js', '65-activity-view.js', '90-tail.js']
  .map((f) => fs.readFileSync(path.join(RUNTIME_DIR, f), 'utf8'))
  .join('\n');

const PURE_HELPER_EXPORTS = [
  'AG_ACTIVITY_ATTENTION_RANK',
  'normalizeActivityPrefs',
  'isDefaultActivityPrefs',
  'parseActivityTimestampMs',
  'isToggleActivityShortcut',
  'extractActivityWorkspaceLabel',
  'classifyConversationAttention',
  'sortActivityPriorityItems',
  'getActivitySectionKey',
  'applyActivitySectionOrder',
  'reorderActivitySectionIds',
  'createPriorityDismissalRecord',
  'normalizeDismissedPriorityMap',
  'evaluatePriorityDismissal',
  'groupActivitySections',
  'formatActivityDayLabel'
].join(', ');

/**
 * Evaluate core/runtime/65-activity-view.js in a lightweight VM to access pure helpers.
 */
export function loadActivityPureHelpers() {
  const sandbox = {
    IS_SWARM_PLUGIN_FRAME: false,
    ENABLED: true,
    MODULES: { activityView: true, i18n: false },
    boot: { platform: 'darwin', userConfig: {} },
    Intl
  };
  vm.createContext(sandbox);
  vm.runInContext(`${ACTIVITY_SOURCE}\nthis.__exports = { ${PURE_HELPER_EXPORTS} };`, sandbox);
  return sandbox.__exports;
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    Object.assign(this, init);
  }
}

/**
 * Create a self-contained Activity View VM + fake DOM harness.
 */
export function createActivityViewHarness(opts = {}) {
  const elementsById = new Map();
  const docAttrs = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const navigated = [];
  const previewRequests = [];
  const settingsPatches = [];
  const observers = [];
  const observedTargets = [];
  const intervals = new Map();
  const activeTimeouts = new Map();
  const activeRafs = new Map();
  const storageMap = new Map(
    opts.localStorage instanceof Map
      ? opts.localStorage
      : Object.entries(opts.localStorage || {})
  );
  const nativeRowsMap = new Map();

  let nextIntervalId = 1;
  let nextTimerId = 1;
  let nextRafId = 1;
  let rafScheduleCount = 0;
  let autoFlushRaf = opts.autoFlushRaf !== false;
  let sidebarToggleClicks = 0;

  const defaultRect = opts.defaultRect || { left: 0, top: 100, right: 260, bottom: 160, width: 260, height: 60 };

  function makeEl(tag, id = '') {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      get id() {
        return attrs.get('id') || '';
      },
      set id(v) {
        const prev = attrs.get('id');
        if (prev && elementsById.get(prev) === el) elementsById.delete(prev);
        attrs.set('id', String(v));
        if (v) elementsById.set(String(v), el);
      },
      type: '',
      value: '',
      className: '',
      hidden: false,
      disabled: false,
      scrollTop: 0,
      innerHTML: '',
      textContent: '',
      style: {},
      classList: { contains: () => false },
      parentElement: null,
      parentNode: null,
      children,
      focused: false,
      focusOptions: null,
      selected: false,
      focus(focusOpts) {
        this.focused = true;
        this.focusOptions = focusOpts || null;
      },
      select() {
        this.selected = true;
      },
      get nextElementSibling() {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 && idx + 1 < this.parentElement.children.length ? this.parentElement.children[idx + 1] : null;
      },
      contains(other) {
        if (other === this) return true;
        for (const c of children) {
          if (c === other || (typeof c.contains === 'function' && c.contains(other))) return true;
        }
        return false;
      },
      setAttribute(k, v) {
        if (k === 'id') {
          this.id = v;
          return;
        }
        if (k === 'class') this.className = String(v);
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        if (child.parentElement) child.remove();
        child.parentElement = el;
        child.parentNode = el;
        children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentElement) child.remove();
        child.parentElement = el;
        child.parentNode = el;
        const idx = children.indexOf(ref);
        if (idx === -1) children.push(child);
        else children.splice(idx, 0, child);
        return child;
      },
      remove() {
        if (this.parentElement) {
          const idx = this.parentElement.children.indexOf(this);
          if (idx !== -1) this.parentElement.children.splice(idx, 1);
          this.parentElement = null;
          this.parentNode = null;
        }
        if (this.id && elementsById.get(this.id) === this) elementsById.delete(this.id);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      },
      dispatch(type, ev = {}) {
        const list = listeners.get(type) || [];
        const fullEv = Object.assign({ preventDefault() {}, stopPropagation() {}, target: el }, ev);
        for (const fn of list) fn(fullEv);
        return fullEv;
      },
      click() {
        this.dispatch('click');
      },
      getBoundingClientRect: () => ({ ...defaultRect }),
      querySelector: () => null,
      querySelectorAll: () => [],
      closest(sel) {
        const parts = String(sel || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        for (const part of parts) {
          if (this.id && part === `#${this.id}`) return this;
          if (part === '[popover]' && this.hasAttribute('popover')) return this;
          if (part === '[hidden]' && (this.hidden === true || this.hasAttribute('hidden'))) return this;
          if (part === '[aria-hidden="true"]' && this.getAttribute('aria-hidden') === 'true') return this;
          if (part === '[data-closed]' && this.hasAttribute('data-closed')) return this;
          if (this.tagName === 'INPUT' && part.includes('input')) return this;
          if (
            (part.includes('aside') || part.includes('.bg-sidebar')) &&
            (this.tagName === 'ASIDE' ||
              String(this.className || '').includes('bg-sidebar') ||
              String(attrs.get('class') || '').includes('bg-sidebar'))
          ) {
            return this;
          }
        }
        if (this.parentElement && typeof this.parentElement.closest === 'function') {
          return this.parentElement.closest(sel);
        }
        return null;
      }
    };
    if (id) el.id = id;
    return el;
  }

  const headEl = makeEl('head');
  const bodyEl = makeEl('body');
  const sidebarEl = makeEl('aside');
  sidebarEl.setAttribute('class', 'bg-sidebar');
  const topHeaderRow = makeEl('div');
  const sidebarToggleBtn = opts.withSidebarToggle ? makeEl('button') : null;
  if (sidebarToggleBtn) {
    sidebarToggleBtn.setAttribute('data-testid', 'sidebar-toggle');
    sidebarToggleBtn.addEventListener('click', () => {
      sidebarToggleClicks += 1;
      storeState.sideBar.isOpen = !storeState.sideBar.isOpen;
    });
    topHeaderRow.appendChild(sidebarToggleBtn);
  }
  const searchBtn = makeEl('button');
  searchBtn.setAttribute('data-testid', 'sidebar-search-button');
  topHeaderRow.appendChild(searchBtn);
  sidebarEl.appendChild(topHeaderRow);

  const listParent = makeEl('div');
  const listEl = makeEl('div');
  listEl.setAttribute('data-testid', 'conversation-list-sidebar');
  listParent.appendChild(listEl);
  sidebarEl.appendChild(listParent);

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const storeState =
    typeof opts.storeState === 'function'
      ? opts.storeState(nowSec)
      : opts.storeState || {
          sideBar: { isOpen: true },
          conversation: {
            convoState: { cascadeId: opts.activeCascadeId || '' },
            localLastViewedTimes: opts.localLastViewedTimes || {}
          },
          sidebarProjects: { projects: opts.projects || [] },
          trajectorySummaries: {
            indexes: {
              topLevel: {},
              active: {},
              pinned: {},
              archived: {},
              serverUnread: {},
              hasWaitingSteps: {},
              ...(opts.indexes || {})
            },
            summaries: opts.summaries || {}
          }
        };

  const subscribers = [];
  const fakeStore = {
    getState: () => storeState,
    subscribe: (fn) => {
      subscribers.push(fn);
      return () => {
        const i = subscribers.indexOf(fn);
        if (i !== -1) subscribers.splice(i, 1);
      };
    }
  };
  const fakeRouter = {
    routesByPath: { '/c/$cascadeId': {} },
    navigate(navOpts) {
      navigated.push(navOpts);
      if (opts.updateCascadeOnNavigate !== false && navOpts?.params?.cascadeId) {
        storeState.conversation.convoState.cascadeId = navOpts.params.cascadeId;
      }
    }
  };
  const withRouter = opts.withRouter !== false;
  listEl.__reactFiber$test = opts.flatFiber
    ? {
        memoizedProps: {
          value: {
            store: fakeStore,
            ...(withRouter ? { navigate: fakeRouter.navigate, routesByPath: fakeRouter.routesByPath } : {})
          }
        },
        return: null
      }
    : {
        memoizedProps: { value: { store: fakeStore } },
        return: withRouter ? { memoizedProps: { value: fakeRouter }, return: null } : null
      };

  function addNativeRow(cid, rowOpts = {}) {
    const row = makeEl('div');
    row.setAttribute('data-testid', 'conversation-row-sidebar');
    row.setAttribute('data-cascade-id', cid);
    row.dispatchedEvents = [];
    row.scrolledIntoView = false;
    row.renameInput = rowOpts.renameInput || null;
    row.linkClicked = false;
    row.dispatchEvent = (ev) => {
      row.dispatchedEvents.push(ev);
      return true;
    };
    row.scrollIntoView = () => {
      row.scrolledIntoView = true;
    };
    row.querySelector = (sel) => {
      if (sel === 'input') return row.renameInput;
      if (sel === 'a[href]' && rowOpts.hasLink) {
        return {
          click() {
            row.linkClicked = true;
          }
        };
      }
      return null;
    };
    nativeRowsMap.set(cid, row);
    return row;
  }

  for (const rowSpec of opts.nativeRows || []) {
    addNativeRow(rowSpec.cid, rowSpec);
  }

  const mountSidebar = opts.mountSidebar !== false;
  const fakeDocument = {
    head: headEl,
    body: bodyEl,
    hidden: false,
    documentElement: {
      style: { removeProperty() {} },
      setAttribute: (k, v) => docAttrs.set(k, String(v)),
      getAttribute: (k) => docAttrs.get(k) ?? null,
      removeAttribute: (k) => docAttrs.delete(k)
    },
    getElementById: (id) => elementsById.get(id) || null,
    createElement: (tag) => {
      const el = makeEl(tag);
      if (typeof opts.onCreateElement === 'function') opts.onCreateElement(tag, el);
      return el;
    },
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector(sel) {
      if (typeof opts.onQuerySelector === 'function') {
        const custom = opts.onQuerySelector(sel);
        if (custom !== undefined) return custom;
      }
      if (mountSidebar) {
        if (sel === '[data-testid="sidebar-search-button"]') return searchBtn;
        if (sidebarToggleBtn && sel === '[data-testid="sidebar-toggle"]') return sidebarToggleBtn;
        if (sel === '[data-testid="conversation-list-sidebar"]') return listEl;
      }
      for (const [cid, row] of nativeRowsMap) {
        if (sel === `[data-testid="conversation-row-sidebar"][data-cascade-id="${cid}"]`) return row;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-testid="conversation-row-sidebar"]') return Array.from(nativeRowsMap.values());
      return [];
    },
    createTreeWalker: () => ({ nextNode: () => false }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (list) {
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      }
    }
  };

  const modules = {
    theme: false,
    i18n: false,
    metrics: false,
    quota: false,
    quotaSidebar: false,
    activityView: true,
    ...(opts.modules || {})
  };
  const activityView = {
    showPriority: true,
    showPinned: false,
    showScheduled: false,
    unreadOnly: false,
    ...(opts.activityView || {})
  };
  const pathname = opts.pathname || (opts.activeCascadeId ? `/c/${opts.activeCascadeId}` : '/');
  const bootPayload = {
    version: opts.version || '1.4.2-test',
    platform: opts.platform || 'darwin',
    enabled: true,
    preset: 'codex-dark',
    cssText: '',
    customCss: '',
    themeVars: {},
    i18nDict: {},
    modules,
    activityView,
    ...(opts.activityViewConfigured !== undefined ? { activityViewConfigured: opts.activityViewConfigured } : {}),
    selectors: {},
    userConfig: opts.userConfig || {
      modules: {
        activityView: modules.activityView,
        ...(modules.i18n ? { i18n: true } : {})
      }
    },
    customJs: '',
    ...(opts.boot || {})
  };

  const sandbox = {
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    FocusEvent: FakeEvent,
    location: { pathname, href: `https://127.0.0.1${pathname}`, search: '' },
    navigator: { platform: opts.navigatorPlatform || 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    document: fakeDocument,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v))
    },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    MutationObserver: class {
      constructor(cb) {
        this.cb = cb;
        this.target = null;
        observers.push(this);
      }
      observe(target) {
        this.target = target;
        observedTargets.push(target);
      }
      disconnect() {
        this.target = null;
      }
    },
    Intl,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      activeTimeouts.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      activeTimeouts.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    requestAnimationFrame(fn) {
      rafScheduleCount += 1;
      const id = nextRafId++;
      activeRafs.set(id, fn);
      if (autoFlushRaf) {
        activeRafs.delete(id);
        fn();
      }
      return id;
    },
    cancelAnimationFrame(id) {
      activeRafs.delete(id);
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (list) {
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      }
    },
    __agRequestActivityPreviews(raw) {
      previewRequests.push(JSON.parse(raw));
    },
    __agUpdateSettings(raw) {
      settingsPatches.push(JSON.parse(raw));
    },
    __AG_BOOT_PAYLOAD__: bootPayload
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  if (opts.execute !== false) {
    vm.createContext(sandbox);
    vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${ASSEMBLED_ACTIVITY_CODE}`, sandbox);
  }

  return {
    sandbox,
    document: fakeDocument,
    elementsById,
    docAttrs,
    winListeners,
    docListeners,
    storageMap,
    headEl,
    bodyEl,
    sidebarEl,
    topHeaderRow,
    searchBtn,
    sidebarToggleBtn,
    listParent,
    listEl,
    nowSec,
    storeState,
    subscribers,
    navigated,
    previewRequests,
    settingsPatches,
    observers,
    observedTargets,
    intervals,
    activeTimeouts,
    activeRafs,
    makeEl,
    addNativeRow,
    notifyStore() {
      for (const sub of subscribers) sub();
    },
    getPanel() {
      return elementsById.get('ag-activity-view');
    },
    getToggleBtn() {
      return elementsById.get('ag-activity-toggle-btn');
    },
    getOptionsMenu() {
      return elementsById.get('ag-activity-options-menu');
    },
    get rafScheduleCount() {
      return rafScheduleCount;
    },
    get autoFlushRaf() {
      return autoFlushRaf;
    },
    set autoFlushRaf(v) {
      autoFlushRaf = Boolean(v);
    },
    get sidebarToggleClicks() {
      return sidebarToggleClicks;
    },
    cleanup() {
      for (const fn of sandbox.__ag_cleanup_fns || []) fn();
    }
  };
}
