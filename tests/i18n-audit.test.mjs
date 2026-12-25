/**
 * tests/i18n-audit.test.mjs — P0 + P1 Localization Engine, Hygiene, Anti-Mistranslation & Swarm Board Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createBundleController } from '../core/daemon/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const I18N_DICT = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'i18n.json'), 'utf8'));
const RUNTIME_CODE = ['00-head.js', '60-i18n-engine.js', '90-tail.js']
  .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
  .join('\n');

function mkEl({ tagName = 'SPAN', attrs = {}, closestMatchers = [], textContent = '', parentElement = null } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const matchList = Array.isArray(closestMatchers) ? closestMatchers : [closestMatchers];
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    textContent,
    parentElement,
    parentNode: parentElement,
    isConnected: true,
    closest(sel) {
      const s = String(sel || '');
      for (const m of matchList) {
        if (typeof m === 'function' && m(s, el)) return el;
        if (typeof m === 'string' && s.includes(m)) return el;
      }
      return parentElement && parentElement.closest ? parentElement.closest(sel) : null;
    },
    matches(sel) {
      const s = String(sel || '');
      for (const m of matchList) {
        if (typeof m === 'function' && m(s, el)) return true;
      }
      return false;
    },
    getAttribute(k) {
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    setAttribute(k, v) {
      attrMap.set(k, String(v));
    },
    removeAttribute(k) {
      attrMap.delete(k);
    },
    hasAttribute(k) {
      return attrMap.has(k);
    },
    querySelectorAll() {
      return [];
    }
  };
  return el;
}

function runI18nHarness({
  nodes = [],
  attrEls = [],
  swarmFrame = false,
  bodyInitiallyNull = false,
  uiLanguage = '',
  hasUserI18nOverride = false,
  modules = { theme: false, i18n: true, metrics: false, promptSuggestions: false, deadlockHealer: false, zoomShortcuts: false }
} = {}) {
  const allNodes = [...attrEls, ...nodes];
  let treeWalkerCalls = 0;
  let observeCalls = 0;
  let disconnectCalls = 0;
  const observerInstances = [];
  const headChildren = [];
  const headEl = {
    appendChild(el) {
      el.parentNode = headEl;
      headChildren.push(el);
    }
  };
  const bodyEl = {
    nodeType: 1,
    tagName: 'BODY',
    isConnected: true,
    classList: { contains: () => false },
    style: { removeProperty() {} },
    closest: () => null,
    matches: () => false,
    hasAttribute: () => false,
    getAttribute: () => null,
    querySelectorAll: () => attrEls
  };

  let nextRafId = 1;
  const pendingRafs = new Map();
  const canceledRafs = [];
  let nextTimerId = 1;
  const pendingTimers = new Map();
  const clearedTimers = [];
  const winListeners = new Map();

  const fakeDoc = {
    head: headEl,
    body: bodyInitiallyNull ? null : bodyEl,
    hidden: false,
    documentElement: {
      style: { removeProperty() {} },
      setAttribute() {},
      getAttribute: () => null,
      removeAttribute() {}
    },
    getElementById: (id) => headChildren.find((e) => e.id === id) || null,
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      style: {},
      setAttribute() {},
      removeAttribute() {},
      remove() {}
    }),
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: () => null,
    querySelectorAll: () => [],
    createTreeWalker: (root, whatToShow, filter) => {
      treeWalkerCalls += 1;
      const walkList = root === bodyEl ? allNodes : [root];
      let idx = -1;
      return {
        currentNode: null,
        nextNode() {
          while (idx + 1 < walkList.length) {
            idx += 1;
            const n = walkList[idx];
            if (whatToShow === 4 && n.nodeType !== 3) continue;
            const verdict = filter && filter.acceptNode ? filter.acceptNode(n) : 1;
            if (verdict === 1) {
              this.currentNode = n;
              return true;
            }
          }
          return false;
        }
      };
    },
    addEventListener() {},
    removeEventListener() {}
  };

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observerInstances.push(this);
    }
    observe() {
      observeCalls += 1;
    }
    disconnect() {
      this.disconnected = true;
      disconnectCalls += 1;
    }
    trigger(mutations) {
      this.cb(mutations);
    }
  }

  const sandbox = {
    location: swarmFrame
      ? { protocol: 'plugin:', hostname: 'swarm--swarm_board-123', pathname: '/', href: 'plugin://swarm--swarm_board-123/', search: '' }
      : { protocol: 'http:', hostname: '127.0.0.1', pathname: '/', href: 'http://127.0.0.1/', search: '' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      pendingTimers.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      if (pendingTimers.has(id)) {
        clearedTimers.push(id);
        pendingTimers.delete(id);
      }
    },
    requestAnimationFrame(fn) {
      const id = nextRafId++;
      pendingRafs.set(id, { id, fn });
      return id;
    },
    cancelAnimationFrame(id) {
      if (pendingRafs.has(id)) {
        canceledRafs.push(id);
        pendingRafs.delete(id);
      }
    },
    document: fakeDoc,
    ...(uiLanguage ? { chrome: { i18n: { getUILanguage: () => uiLanguage } } } : {}),
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    MutationObserver: MockMutationObserver,
    __AG_BOOT_PAYLOAD__: {
      version: '1.4.2-audit',
      platform: 'darwin',
      enabled: true,
      cssText: '',
      customCss: '',
      themeVars: {},
      i18nDict: I18N_DICT,
      hasUserI18nOverride,
      modules,
      selectors: {},
      userConfig: { modules },
      customJs: ''
    }
  };
  sandbox.window = sandbox;
  sandbox.top = swarmFrame ? {} : sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`(() => { const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${RUNTIME_CODE}\n})();`, sandbox);

  return {
    sandbox,
    bodyEl,
    fakeDoc,
    observerInstances,
    pendingRafs,
    canceledRafs,
    pendingTimers,
    clearedTimers,
    winListeners,
    getTreeWalkerCalls: () => treeWalkerCalls,
    getObserveCalls: () => observeCalls,
    getDisconnectCalls: () => disconnectCalls,
    reinject(overrideBoot) {
      sandbox.__AG_BOOT_PAYLOAD__ = Object.assign({}, sandbox.__AG_BOOT_PAYLOAD__, overrideBoot);
      vm.runInContext(`(() => { const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${RUNTIME_CODE}\n})();`, sandbox);
    },
    cleanup() {
      const fns = (sandbox.__ag_cleanup_fns || []).splice(0);
      for (const fn of fns) fn();
    }
  };
}

test('core/i18n.json has zero case-insensitive duplicates, zero identity keys, and unified terminology', () => {
  const keys = Object.keys(I18N_DICT);
  assert.ok(keys.length >= 800, `Expected >= 800 i18n entries, found ${keys.length}`);

  const lowerSeen = new Map();
  const lowerCollisions = [];
  const identityKeys = [];
  for (const k of keys) {
    const low = k.toLowerCase();
    if (lowerSeen.has(low)) {
      lowerCollisions.push([lowerSeen.get(low), k]);
    } else {
      lowerSeen.set(low, k);
    }
    if (I18N_DICT[k] === k) {
      identityKeys.push(k);
    }
  }
  assert.deepEqual(lowerCollisions, [], `Case-insensitive duplicate keys found: ${JSON.stringify(lowerCollisions)}`);
  assert.deepEqual(identityKeys, [], `Identity key-value entries found: ${JSON.stringify(identityKeys)}`);
  assert.equal(Object.prototype.hasOwnProperty.call(I18N_DICT, 'Worktree'), false);

  const scopedShortWords = [
    'Manage',
    'Agents',
    'People',
    'Free',
    'Trust',
    'Untrust',
    'Trusted',
    'Approve',
    'Action',
    'App',
    'Key',
    'Value',
    'Scope',
    'Replace',
    'Queued',
    'Accurate',
    'Skip',
    'Add',
    'Name',
    'Tomorrow',
    'Status',
    'Repo',
    'Update',
    'Rewind',
    'Before',
    'After',
    'Admin',
    'Member',
    'Accept',
    'Decline',
    'Yes',
    'Apps',
    'Table',
    'Reorder',
    'Details',
    'Arguments',
    'Runs',
    'Sources',
    'Continue',
    'Automatic',
    'Preferences',
    'Agent',
    'System',
    'Import',
    'Language',
    'Dictation',
    'Updated',
    'Added',
    'Removed',
    'In',
    'Control',
    'Send',
    'Purchase',
    'File',
    'Enable',
    'Unpair',
    'Zoom',
    'Desktop',
    'Turn',
    'Subagent',
    'Devices',
    'Memory',
    'subagent',
    'Enabled',
    'Amber',
    'Red',
    'Subtle',
    'Disconnected',
    'Revert',
    'Authorize',
    'Deprecated',
    'Experimental',
    'Unavailable',
    'Enterprise',
    'Policy',
    'Synced',
    'Remove'
  ];
  for (const w of scopedShortWords) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(I18N_DICT, w),
      false,
      `Container-scoped short word "${w}" must not appear in core/i18n.json`
    );
    assert.equal(
      lowerSeen.has(w.toLowerCase()),
      false,
      `Container-scoped short word "${w}" must not match case-insensitively in core/i18n.json (found "${lowerSeen.get(w.toLowerCase())}")`
    );
  }

  // Reconciled duplicate & punctuation conflicts
  assert.equal(I18N_DICT['Enable Sandbox Mode'], '启用沙盒模式');
  assert.equal(I18N_DICT['Custom Context Menus'], '自定义右键菜单');
  assert.equal(I18N_DICT['Delete All Remote Agents Data'], '删除所有远程智能体数据');
  assert.equal(I18N_DICT['Delete All Remote Agents Data?'], '删除所有远程智能体数据？');
  assert.equal(I18N_DICT['Your Plan'], '当前套餐');
  assert.equal(I18N_DICT['Your Plan:'], '当前套餐：');
  assert.equal(I18N_DICT['Side Question'], '旁路提问');
  assert.equal(I18N_DICT['Side Question:'], '旁路提问：');
  assert.equal(I18N_DICT['Worktree Name'], 'Worktree 名称');
  assert.equal(I18N_DICT['AI Credits Used to Generate Response'], '生成此回复消耗的 AI 点数');

  // Terminology uniformity checks across all values
  for (const [k, v] of Object.entries(I18N_DICT)) {
    assert.equal(v.includes('支线提问'), false, `Legacy term 支线提问 in "${k}": "${v}"`);
    assert.equal(v.includes('沙箱'), false, `Legacy term 沙箱 in "${k}": "${v}"`);
    assert.equal(v.includes('工作树'), false, `Legacy term 工作树 in "${k}": "${v}"`);
    assert.equal(v.includes('子代理'), false, `Legacy term 子代理 in "${k}": "${v}"`);
    assert.equal(/子\s*Agent/i.test(v), false, `Legacy term 子 Agent in "${k}": "${v}"`);
    assert.equal(/AI\s*(?:积分|额度)/i.test(v), false, `Legacy AI Credits term in "${k}": "${v}"`);
    assert.equal(/\bArtifact\b/i.test(v), false, `Untranslated Artifact in "${k}": "${v}"`);
  }
});

test('60-i18n-engine translates all dynamic regexes reliably with leading and trailing whitespace', () => {
  const cases = [
    ['  50% left  ', '  50% 剩余  '],
    ['\n 3 updates \n', '\n 3 条进展 \n'],
    ['  2/5 steps  ', '  2/5 步  '],
    ['  7 days ', '  7 天 '],
    [' 15 seconds  ', ' 15 秒  '],
    ['  4 files changed ', '  4 个文件变更 '],
    ['  12 tools  ', '  12 个工具  '],
    ['  2 demoted ', '  2 项已降级 '],
    ['  3 excluded ', '  3 项已排除 '],
    ['  4 tools excluded ', '  4 个工具已排除 '],
    ['  5 active conversations  ', '  5 个进行中的会话  '],
    ['  6 projects ', '  6 个项目 '],
    ['  3 calls · 1.2 MB  ', '  3 次通话 · 1.2 MB  '],
    ['  See all (9) ', '  查看全部 (9) '],
    ['  Show 4 breakdowns  ', '  展开明细 (4 项)  '],
    ['  Show 2 more subagents  ', '  显示另外 2 个子智能体  '],
    ['  Search Google for "antigravity $1"  ', '  使用 Google 搜索“antigravity $1”  '],
    ['  Permanently delete demo including 2 active conversations.  ', '  永久删除 demo 及 2 个进行中的会话。  '],
    ['  Worked for 2m · 3 updates  ', '  已工作 2m · 3 条进展  '],
    ['  Worked for 5s  ', '  已工作 5s  '],
    ['  Thought for 3s  ', '  已思考 3s  '],
    ['  Thinking for 4s  ', '  正在思考 4s  '],
    [
      "  This deletes 2 call recordings (1.5 MB) from your machine. You can't undo this.  ",
      '  这将从您的设备中删除 2 条通话录音（1.5 MB），此操作无法撤销。  '
    ],
    ['  Running for 10s  ', '  已运行 10s  '],
    ['  Running npm test  ', '  正在运行 npm test  '],
    ['  Deleted 3 recordings (2.1 MB)  ', '  已删除 3 条录音 (2.1 MB)  '],
    ['  Zipping src...  ', '  正在打包 src…  '],
    ['  Available AI Credits: 250  ', '  可用 AI 点数：250  '],
    [
      '  You can upgrade to a Google AI Pro plan to receive higher rate limits.  ',
      '  您可以升级到 Google AI Pro 方案以获得更高的配额速率限制。  '
    ],
    [
      '  You have used some of your weekly limit, it will fully refresh in 2 days.  ',
      '  您已消耗部分每周额度，将在 2 天 后完全重置。  '
    ],
    [
      '  You have not used any of your daily limit.  ',
      '  您尚未消耗任何每日额度。  '
    ],
    ['  Side Panel (default)  ', '  右侧边栏（默认）  '],
    ['  Side Panel (Default)  ', '  右侧边栏（默认）  '],
    ['  Beta Mode (Experimental)  ', '  Beta Mode（实验性）  '],
    ['  Beta Mode (experimental)  ', '  Beta Mode（实验性）  ']
  ];

  const nodes = cases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));
  const h = runI18nHarness({ nodes });
  try {
    for (let i = 0; i < cases.length; i++) {
      assert.equal(nodes[i].nodeValue, cases[i][1], `Whitespace regex mismatch for input ${JSON.stringify(cases[i][0])}`);
    }
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine cancels pending rAF and fallbackTimer on disable/hot-reload and ignores stale flushes', () => {
  const initialNode = { nodeType: 3, nodeValue: 'Settings', parentElement: mkEl() };
  const h = runI18nHarness({ nodes: [initialNode] });
  assert.equal(initialNode.nodeValue, '系统设置');

  // Queue a dirty mutation via MutationObserver
  const dynamicNode = { nodeType: 3, nodeValue: 'New Conversation', isConnected: true, parentNode: h.bodyEl, parentElement: mkEl() };
  assert.equal(h.observerInstances.length, 1);
  h.observerInstances[0].trigger([{ type: 'childList', target: h.bodyEl, addedNodes: [dynamicNode] }]);

  assert.equal(h.pendingRafs.size, 1, 'Mutation must schedule requestAnimationFrame');
  assert.equal(h.pendingTimers.size, 1, 'Mutation must schedule fallback setTimeout');
  const staleRafCb = Array.from(h.pendingRafs.values())[0].fn;
  const staleTimerCb = Array.from(h.pendingTimers.values())[0].fn;

  // Disable plugin (runs cleanup_fns + restoreAllTranslations)
  h.reinject({ enabled: false });
  assert.equal(initialNode.nodeValue, 'Settings', 'Disabling must restore original English text');
  assert.equal(h.pendingRafs.size, 0, 'Cleanup must cancel pending rAF');
  assert.equal(h.canceledRafs.length, 1, 'cancelAnimationFrame must be called');
  assert.equal(h.pendingTimers.size, 0, 'Cleanup must clear pending fallbackTimer');
  assert.equal(h.clearedTimers.length, 1, 'clearTimeout must be called');
  assert.equal(h.observerInstances[0].disconnected, true, 'Cleanup must disconnect observer');

  // Even if stale callbacks still fire after disposal, they must be no-ops
  staleRafCb();
  staleTimerCb();
  assert.equal(initialNode.nodeValue, 'Settings', 'Stale rAF/timer callback must not re-translate restored node');
  assert.equal(dynamicNode.nodeValue, 'New Conversation', 'Stale rAF/timer callback must not translate queued dirty node');
});

test('60-i18n-engine translates dual-count ephemeral summaries and guards RE_EPHEMERAL_ACTIVE against half-translated prose', () => {
  const cases = [
    ['Explored 3 files, edited 2 files and 1 artifact', '已探索 3 个文件、已编辑 2 个文件和 1 个交付工件'],
    ['  Explored 2 files and 3 artifacts, ran 1 command  ', '  已探索 2 个文件和 3 个交付工件、已运行 1 条命令  '],
    ['Edited 1 file and 1 artifact', '已编辑 1 个文件和 1 个交付工件'],
    ['Editing src/app.tsx', '正在编辑 src/app.tsx'],
    ['Reading package.json', '正在读取 package.json'],
    ['Listing core/runtime/', '正在列出 core/runtime/'],
    ['Searching handleAuth', '正在搜索 handleAuth'],
    ['Searching "quota limit"', '正在搜索 "quota limit"'],
    ['Reading files', '正在读取文件'],
    // Arbitrary English UI phrases must NOT be half-translated by RE_EPHEMERAL_ACTIVE
    ['Reading high-level overview', 'Reading high-level overview'],
    ['Searching available workspaces', 'Searching available workspaces'],
    ['Editing permission rules for team.', 'Editing permission rules for team.'],
    ['Listing active connections', 'Listing active connections']
  ];

  const nodes = cases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));
  const h = runI18nHarness({ nodes });
  try {
    for (let i = 0; i < cases.length; i++) {
      assert.equal(nodes[i].nodeValue, cases[i][1], `Ephemeral mismatch for ${JSON.stringify(cases[i][0])}`);
    }
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine applies contextual guards to withoutDot and multi-word project/group/breadcrumb names', () => {
  const projHeaderEl = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="project-header"]:not([data-project-icon="archived"])'] });
  const projTitleSpan = mkEl({ tagName: 'SPAN', parentElement: projHeaderEl, textContent: 'New Project', attrs: { title: 'New Project' } });
  const projNewConvBtn = mkEl({ tagName: 'BUTTON', parentElement: projHeaderEl, attrs: { 'aria-label': 'New conversation' } });
  const archivedHeaderEl = mkEl({
    tagName: 'DIV',
    closestMatchers: [(s) => s.includes('project-header') && !s.includes(':not([data-project-icon="archived"])')]
  });
  const groupHeaderEl = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="conversation-group-header"]'] });
  const groupBtn = mkEl({ tagName: 'BUTTON', parentElement: groupHeaderEl, attrs: { 'aria-label': 'Rename' } });
  const spanBreadcrumbEl = mkEl({ tagName: 'SPAN', closestMatchers: ['span[data-testid="breadcrumb-segment"]'] });
  const linkProjectBreadcrumbEl = mkEl({ tagName: 'A', closestMatchers: ['a[data-testid="breadcrumb-segment"][href*="project="]'] });
  const branchPillEl = mkEl({ tagName: 'BUTTON', closestMatchers: ['[data-testid="branch-pill-trigger"]'] });
  const dialogEl = mkEl({ tagName: 'DIV', closestMatchers: ['[role="dialog"]'] });

  const nodes = [
    // withoutDot context guard
    { nodeType: 3, nodeValue: 'Active.', parentElement: branchPillEl },
    { nodeType: 3, nodeValue: 'Plan.', parentElement: dialogEl },
    { nodeType: 3, nodeValue: 'Settings.', parentElement: mkEl() },
    // project-header multi-word protection + built-in exemptions
    { nodeType: 3, nodeValue: 'New Project', parentElement: projTitleSpan },
    { nodeType: 3, nodeValue: 'Running app', parentElement: projTitleSpan },
    { nodeType: 3, nodeValue: 'Standalone', parentElement: projHeaderEl },
    { nodeType: 3, nodeValue: 'Archived', parentElement: archivedHeaderEl },
    // conversation-group-header custom group names
    { nodeType: 3, nodeValue: 'New Project', parentElement: groupHeaderEl },
    { nodeType: 3, nodeValue: 'Active', parentElement: groupHeaderEl },
    // non-link span[data-testid="breadcrumb-segment"] & project link breadcrumb
    { nodeType: 3, nodeValue: 'New Project', parentElement: spanBreadcrumbEl },
    { nodeType: 3, nodeValue: 'Share', parentElement: spanBreadcrumbEl },
    { nodeType: 3, nodeValue: 'Standalone', parentElement: spanBreadcrumbEl },
    { nodeType: 3, nodeValue: 'Code Review', parentElement: linkProjectBreadcrumbEl }
  ];

  const attrEls = [projTitleSpan, projNewConvBtn, groupBtn];
  const h = runI18nHarness({ nodes, attrEls });
  try {
    assert.equal(nodes[0].nodeValue, 'Active.', 'Active. in branch pill must not bypass contextual guard via withoutDot');
    assert.equal(nodes[1].nodeValue, '方案套餐。', 'Plan. inside dialog must use dialog contextual translation');
    assert.equal(nodes[2].nodeValue, '系统设置。', 'Settings. in regular DOM should translate via withoutDot');

    assert.equal(nodes[3].nodeValue, 'New Project', 'Multi-word custom project name inside project-header must stay untranslated');
    assert.equal(nodes[4].nodeValue, 'Running app', 'Dynamic-like custom project name inside project-header must stay untranslated');
    assert.equal(nodes[5].nodeValue, '独立会话', 'Built-in Standalone inside project-header must still translate');
    assert.equal(nodes[6].nodeValue, '已归档', 'Built-in Archived inside archived project-header must still translate');
    assert.equal(projTitleSpan.getAttribute('title'), 'New Project', 'Truncated project title tooltip must not be mistranslated');
    assert.equal(projNewConvBtn.getAttribute('aria-label'), '新建对话', 'Action button aria-label inside project-header must still translate');

    assert.equal(nodes[7].nodeValue, 'New Project', 'Multi-word custom group name must stay untranslated');
    assert.equal(nodes[8].nodeValue, 'Active', 'Single-word custom group name must stay untranslated');
    assert.equal(groupBtn.getAttribute('aria-label'), '重命名', 'Action button aria-label inside group-header must still translate');

    assert.equal(nodes[9].nodeValue, 'New Project', 'Multi-word name in span breadcrumb must stay untranslated');
    assert.equal(nodes[10].nodeValue, 'Share', 'Single-word name in span breadcrumb must stay untranslated');
    assert.equal(nodes[11].nodeValue, '独立会话', 'Built-in Standalone in span breadcrumb must still translate');
    assert.equal(nodes[12].nodeValue, 'Code Review', 'Multi-word project name in project link breadcrumb must stay untranslated');
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine guards core terminology and translates Worktree/Media native context menus', () => {
  const terminologyGuards = [
    ['Artifacts', '交付工件'],
    ['Enable Sandbox Mode', '启用沙盒模式'],
    ['Subagents', '子智能体'],
    ['Side Question', '旁路提问'],
    ['AI Credits Used to Generate Response', '生成此回复消耗的 AI 点数'],
    ['Pin Worktree', '置顶 Worktree'],
    ['Worktree Settings', 'Worktree 设置']
  ];

  const nodes = terminologyGuards.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));
  const h = runI18nHarness({ nodes });
  try {
    for (let i = 0; i < terminologyGuards.length; i++) {
      assert.equal(nodes[i].nodeValue, terminologyGuards[i][1], `Terminology guard mismatch for ${terminologyGuards[i][0]}`);
    }

    // Native Electron context menu translation for PR #11 Worktree & Media items
    const menuRes = vm.runInContext(
      `[
        { id: 'pin-wt', label: 'Pin Worktree', accelerator: '', checked: false, disabled: false },
        { id: 'save-img', label: 'Save Image', accelerator: '', checked: false, disabled: false },
        { id: 'worktree-user1', label: 'Active', accelerator: '', checked: true, disabled: false }
      ].map((x) => Object.assign({}, x))`,
      h.sandbox
    );
    assert.equal(menuRes[0].label, '置顶 Worktree');
    assert.equal(menuRes[1].label, '保存图片');
    assert.equal(menuRes[2].label, 'Active', 'User worktree entry in submenu must stay untranslated');
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine translates Swarm Board dynamic templates and guards From/To outside Swarm frames', () => {
  const swarmCases = [
    // Dynamic Swarm Board patterns (including leading/trailing whitespace)
    ['  From coordinator  ', '  来自 coordinator  '],
    ['To qa-verifier', '发给 qa-verifier'],
    ['From @i18n-audit', '来自 @i18n-audit'],
    ['To @qa-verifier', '发给 @qa-verifier'],
    [' 3 of 5 done ', ' 已完成 3 / 5 '],
    [' 4 of 7 tasks done ', ' 已完成 4 / 7 项任务 '],
    [' 2 threads open ', ' 2 个进行中的话题 '],
    ['Waiting on @i18n-audit', '等待 @i18n-audit'],
    ['Working for @coordinator', '正在为 @coordinator 工作'],
    ['Up next · qa-verifier', '接下来 · qa-verifier'],
    ['Exporting 42%', '正在导出 42%'],
    ['Rendering swarm-replay.gif…', '正在渲染 swarm-replay.gif…'],
    ['Download swarm-replay.gif', '下载 swarm-replay.gif'],
    ['Show 10 earlier posts (25 older)', '显示更早的 10 条发言（还有 25 条更早）'],
    ['Loading earlier posts… (25 older)', '正在加载更早的发言…（还有 25 条更早）'],
    ['Open @qa-verifier', '打开 @qa-verifier'],
    ['Go to #16 on the Board', '跳转到看板中的 #16'],
    // Prose starting with From/To inside Swarm frame must stay untouched
    ['From the board history', 'From the board history'],
    ['To continue working on this', 'To continue working on this']
  ];

  const swarmNodes = swarmCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));
  const hSwarm = runI18nHarness({ nodes: swarmNodes, swarmFrame: true });
  try {
    for (let i = 0; i < swarmCases.length; i++) {
      assert.equal(swarmNodes[i].nodeValue, swarmCases[i][1], `Swarm frame mismatch for ${JSON.stringify(swarmCases[i][0])}`);
    }
  } finally {
    hSwarm.cleanup();
  }

  // Outside Swarm iframe: bare From/To without @ and non-filename Download must NOT break main UI prose
  const mainCases = [
    ['From GitHub', 'From GitHub'],
    ['To clipboard', 'To clipboard'],
    ['Download updates', 'Download updates'],
    ['From @i18n-audit', '来自 @i18n-audit'],
    ['To @qa-verifier', '发给 @qa-verifier']
  ];
  const mainNodes = mainCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));
  const hMain = runI18nHarness({ nodes: mainNodes, swarmFrame: false });
  try {
    for (let i = 0; i < mainCases.length; i++) {
      assert.equal(mainNodes[i].nodeValue, mainCases[i][1], `Main frame guard mismatch for ${JSON.stringify(mainCases[i][0])}`);
    }
  } finally {
    hMain.cleanup();
  }
});

test('startup performs a single synchronous scan when document.body exists and defers cleanly when document.body is null', () => {
  const n1 = { nodeType: 3, nodeValue: 'Settings', parentElement: mkEl() };
  const hReady = runI18nHarness({ nodes: [n1], bodyInitiallyNull: false });
  try {
    assert.equal(n1.nodeValue, '系统设置');
    assert.equal(hReady.getTreeWalkerCalls(), 1, 'Startup must scan document.body exactly once (no redundant second scan in 90-tail.js)');
    assert.equal(hReady.getObserveCalls(), 1, 'Startup must observe document.body once');
  } finally {
    hReady.cleanup();
  }

  const n2 = { nodeType: 3, nodeValue: 'Settings', parentElement: mkEl() };
  const hDeferred = runI18nHarness({ nodes: [n2], bodyInitiallyNull: true });
  try {
    assert.equal(hDeferred.getTreeWalkerCalls(), 0, 'Must not scan before document.body exists');
    assert.equal(n2.nodeValue, 'Settings');
    hDeferred.fakeDoc.body = hDeferred.bodyEl;
    const dclFns = hDeferred.winListeners.get('DOMContentLoaded') || [];
    assert.equal(dclFns.length, 1, 'Must register DOMContentLoaded listener when document.body is null');
    dclFns[0]();
    assert.equal(n2.nodeValue, '系统设置', 'Deferred DOMContentLoaded must scan and translate document.body');
    assert.equal(hDeferred.getTreeWalkerCalls(), 1, 'Deferred startup must scan document.body exactly once');
    assert.equal(hDeferred.getObserveCalls(), 1, 'Deferred startup must observe document.body once');
  } finally {
    hDeferred.cleanup();
  }
});

test('60-i18n-engine translates Antigravity 2.36.0 LOWER_DICT labels, native menu items, and period-separated model aria-label notes', () => {
  const uiCases = [
    ['Download location', '下载位置'],
    ['Context and quota indicator', '上下文与配额指示器'],
    ['Queued messages', '排队消息'],
    ['Conversation steps', '对话执行步骤']
  ];

  const modelBtnBtw = mkEl({
    tagName: 'BUTTON',
    attrs: {
      'data-testid': 'model-selector-trigger',
      'data-model-label': 'Gemini 4 Neon Extra High',
      'aria-label': 'Select model, current: Gemini 4 Neon Extra High. Applies to /btw and messages sent after this turn'
    }
  });
  const modelBtnAfter = mkEl({
    tagName: 'BUTTON',
    attrs: {
      'data-testid': 'model-selector-trigger',
      'data-model-label': 'Gemini 3.8 Flash',
      'aria-label': 'Select model, current: Gemini 3.8 Flash. Applies to messages sent after this turn.'
    }
  });
  const modelBtnLocked = mkEl({
    tagName: 'BUTTON',
    attrs: {
      'data-testid': 'model-selector-trigger',
      'data-model-label': 'Gemini 4 Carbon Medium',
      'aria-label': 'Model: Gemini 4 Carbon Medium. Model cannot be changed while the agent is running'
    }
  });

  const nodes = uiCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));
  const attrEls = [modelBtnBtw, modelBtnAfter, modelBtnLocked];
  const h = runI18nHarness({ nodes, attrEls });
  try {
    for (let i = 0; i < uiCases.length; i++) {
      assert.equal(nodes[i].nodeValue, uiCases[i][1], `2.36.0 UI translation mismatch for ${uiCases[i][0]}`);
    }
    assert.equal(
      modelBtnBtw.getAttribute('aria-label'),
      '模型，当前：Gemini 4 Neon Extra High（适用于 /btw 及本轮之后发送的消息）'
    );
    assert.equal(
      modelBtnAfter.getAttribute('aria-label'),
      '模型，当前：Gemini 3.8 Flash（适用于本轮之后发送的消息）'
    );
    assert.equal(
      modelBtnLocked.getAttribute('aria-label'),
      '模型，当前：Gemini 4 Carbon Medium（智能体运行期间无法切换模型）'
    );

    const menuRes = vm.runInContext(
      `[
        { id: 'hide-sidebar', label: 'Hide from Sidebar', accelerator: '', checked: false, disabled: false },
        { id: 'reply-thread', label: 'Reply in Thread', accelerator: '', checked: false, disabled: false }
      ].map((x) => Object.assign({}, x))`,
      h.sandbox
    );
    assert.equal(menuRes[0].label, '从侧边栏隐藏');
    assert.equal(menuRes[1].label, '在话题中回复');
  } finally {
    h.cleanup();
  }
});

test('Antigravity 2.37.0: localizes connectors popover, remote automation chat card, shared session strings, and scopes short words safely', () => {
  const staticAndDynamicCases = [
    ['Sign in', '登录'],
    [' on for this conversation', ' 个已在此对话启用'],
    ['3 tools · sign in for more', '3 个工具 · 登录以启用更多'],
    ['1 tool · sign in for more', '1 个工具 · 登录以启用更多'],
    ['No connectors match “github”', '没有匹配“github”的连接器'],
    ['Accept All', '全部接受'],
    ['Reject All', '全部拒绝'],
    ['Thinking for 12s…', '正在思考 12s…'],
    ['Thinking for 4s', '正在思考 4s']
  ];

  const nodes = staticAndDynamicCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));

  // Scoped 2.37.0 single words & split sign-in nodes must translate ONLY inside their target containers
  const manageBtn = mkEl({
    tagName: 'BUTTON',
    attrs: { 'data-testid': 'composer-connectors-manage' },
    closestMatchers: ['[data-testid="composer-connectors-manage"]']
  });
  const manageNode = { nodeType: 3, nodeValue: 'Manage', parentElement: manageBtn };

  const mentionHdr = mkEl({
    tagName: 'DIV',
    attrs: { 'data-testid': 'chat-mention-section-header' },
    closestMatchers: ['[data-testid="chat-mention-section-header"]']
  });
  const agentsNode = { nodeType: 3, nodeValue: 'Agents', parentElement: mentionHdr };
  const peopleNode = { nodeType: 3, nodeValue: 'People', parentElement: mentionHdr };

  const signInBox = mkEl({
    tagName: 'DIV',
    attrs: { 'data-testid': 'composer-connector-sign-in' },
    closestMatchers: ['[data-testid="composer-connector-sign-in"]']
  });
  const signInPre = { nodeType: 3, nodeValue: 'Finish signing in to ', parentElement: signInBox };
  const signInPost = { nodeType: 3, nodeValue: ' in your browser.', parentElement: signInBox };

  // Unscoped generic nodes must NOT be translated to prevent false positives on repo/folder/branch labels
  const plainManage = { nodeType: 3, nodeValue: 'Manage', parentElement: mkEl() };
  const plainAgents = { nodeType: 3, nodeValue: 'Agents', parentElement: mkEl() };
  const plainPeople = { nodeType: 3, nodeValue: 'People', parentElement: mkEl() };

  const h = runI18nHarness({
    nodes: [...nodes, manageNode, agentsNode, peopleNode, signInPre, signInPost, plainManage, plainAgents, plainPeople]
  });
  try {
    for (let i = 0; i < staticAndDynamicCases.length; i++) {
      assert.equal(
        nodes[i].nodeValue,
        staticAndDynamicCases[i][1],
        `2.37.0 translation mismatch for ${staticAndDynamicCases[i][0]}`
      );
    }
    assert.equal(manageNode.nodeValue, '管理');
    assert.equal(agentsNode.nodeValue, '智能体');
    assert.equal(peopleNode.nodeValue, '成员');
    assert.equal(signInPre.nodeValue, '请在浏览器中完成 ');
    assert.equal(signInPost.nodeValue, ' 的登录。');
    assert.equal(plainManage.nodeValue, 'Manage', 'Unscoped Manage must stay untranslated');
    assert.equal(plainAgents.nodeValue, 'Agents', 'Unscoped Agents must stay untranslated');
    assert.equal(plainPeople.nodeValue, 'People', 'Unscoped People must stay untranslated');
  } finally {
    h.cleanup();
  }
});

test('Antigravity 2.38.0: localizes context indicator, model selector effort header/API key, banked resets, trust, computer use & live browser while preserving effort tiers', () => {
  const staticAndDynamicCases = [
    ['Context window 31% full', '上下文窗口已占用 31%'],
    [
      'Context window about 82% full, compacted since the last response',
      '上下文窗口约已占用 82%，上次回复后已压缩'
    ],
    ['31% of the context window used', '上下文窗口已占用 31%'],
    [
      'No server is listening on port 3000 inside the cloud workspace. Start it, or ask the agent to, then retry.',
      '云端工作区内的 3000 端口当前没有服务在监听。请先启动服务（或让智能体启动），然后重试。'
    ],
    ['Cloud Project (main)', '云端项目 (main)'],
    ['Sign in to GitHub (Cloud)', '登录 GitHub（云端）'],
    ['Replace secret: GITHUB_TOKEN', '替换密钥：GITHUB_TOKEN'],
    ['Add environment variable: NODE_ENV', '添加环境变量：NODE_ENV'],
    ['2 banked resets available', '2 次可用'],
    ['Use banked reset (2 left)', '使用储存重置（剩余 2 次）'],
    [' · Expires Mar 12 (5d left)', ' · 过期时间：Mar 12（剩余 5 天）'],
    ['Changes take effect after restarting Antigravity.', '重启 Antigravity 后生效。'],
    ['Saved Gemini API key ending in ABCD', '已保存尾号为 ABCD 的 Gemini API 密钥'],
    ['Could not import cookies for github.com.', '无法导入 github.com 的 Cookie。'],
    ['Trust folders in antigravity-codex-theme?', '信任 antigravity-codex-theme 中的文件夹？'],
    ['Trusted through /Users/dev', '通过 /Users/dev 继承信任'],
    ['Always allow Safari (still asks before deleting or sending)', '始终允许 Safari（删除或发送前仍会询问）'],
    ['Manage Safari app settings.', '管理 Safari 的应用设置。'],
    ['Upload all local (4)', '上传全部本地技能 (4)'],
    ['Show 200 more (540 remaining)', '再显示 200 项（剩余 540 项）'],
    ['Show 12 more', '再显示 12 项'],
    ['Enter your domain to continue to OAuth sign-in.', '请输入您的 domain 以继续 OAuth 登录。'],
    ['Fork in New Git Worktree', '在新建 Git Worktree 中分叉'],
    ["Cannot continue a subagent's side question as a new conversation", '无法将子智能体的旁路提问继续为新对话'],
    // Model effort tiers & badges must remain untouched English
    ['Low', 'Low'],
    ['Medium', 'Medium'],
    ['High', 'High'],
    ['Extra High', 'Extra High'],
    ['Max', 'Max'],
    ['New', 'New']
  ];

  const nodes = staticAndDynamicCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));

  // Container-scoped 2.38.0 short words & split JSX nodes
  const ctxPanel = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="context-usage-panel"]'] });
  const ctxPctUsed = { nodeType: 3, nodeValue: '% used', parentElement: ctxPanel };
  const ctxOf = { nodeType: 3, nodeValue: ' of', parentElement: ctxPanel };
  const ctxFree = { nodeType: 3, nodeValue: 'Free', parentElement: ctxPanel };

  const bankedCount = mkEl({ tagName: 'SPAN', closestMatchers: ['[data-testid="banked-resets-count"]'] });
  const bankedAvail = { nodeType: 3, nodeValue: ' available', parentElement: bankedCount };

  const bankedSec = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="banked-resets-section"]'] });
  const bankedLeft = { nodeType: 3, nodeValue: '3 left', parentElement: bankedSec };

  const apiSec = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="api-keys-section"]'] });
  const apiAdd = { nodeType: 3, nodeValue: 'Add ', parentElement: apiSec };
  const apiSuffix = { nodeType: 3, nodeValue: ' to use Gemini models at API pricing for chats on this computer.', parentElement: apiSec };

  const trustCtrl = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="folder-trust-control"]'] });
  const trustBtn = { nodeType: 3, nodeValue: 'Trust', parentElement: trustCtrl };
  const untrustBtn = { nodeType: 3, nodeValue: 'Untrust', parentElement: trustCtrl };
  const trustedBadge = { nodeType: 3, nodeValue: 'Trusted', parentElement: trustCtrl };

  const compCard = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="computer-confirmation-card"]'] });
  const compApprove = { nodeType: 3, nodeValue: 'Approve', parentElement: compCard };
  const compAction = { nodeType: 3, nodeValue: 'Action', parentElement: compCard };
  const compApp = { nodeType: 3, nodeValue: 'App', parentElement: compCard };
  const compVerifiedBy = { nodeType: 3, nodeValue: 'Verified by Antigravity', parentElement: compCard };

  const liveStatus = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="live-browser-status"]'] });
  const liveWord = { nodeType: 3, nodeValue: 'Live', parentElement: liveStatus };
  const idleWord = { nodeType: 3, nodeValue: 'Idle', parentElement: liveStatus };

  const replaceModal = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="replace-skill-modal"]'] });
  const replaceBtn = { nodeType: 3, nodeValue: 'Replace', parentElement: replaceModal };

  const deliveryChip = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="session-delivery-chip"]'] });
  const queuedWord = { nodeType: 3, nodeValue: 'Queued', parentElement: deliveryChip };

  const voiceFb = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="voice-call-feedback"]'] });
  const accurateWord = { nodeType: 3, nodeValue: 'Accurate', parentElement: voiceFb };
  const skipWord = { nodeType: 3, nodeValue: 'Skip', parentElement: voiceFb };

  const ctxIndBtn = mkEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Context window 31% full' }
  });
  const settingsSearchInput = mkEl({
    tagName: 'INPUT',
    attrs: { placeholder: 'Search settings', 'aria-label': 'Search settings' }
  });
  const cloudLocBtn = mkEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Where the agent runs, current: Cloud' }
  });
  const cloudProjHdr = mkEl({
    tagName: 'DIV',
    closestMatchers: ['[data-testid="project-header"]:not([data-project-icon="archived"])']
  });
  const cloudProjectName = { nodeType: 3, nodeValue: 'Cloud', parentElement: cloudProjHdr };
  const groupByRepoEl = mkEl({ tagName: 'SPAN', closestMatchers: ['[data-testid="customize-group-by-option-repo"]'] });
  const groupByRepo = { nodeType: 3, nodeValue: 'Repo', parentElement: groupByRepoEl };
  const unscopedRepo = { nodeType: 3, nodeValue: 'Repo', parentElement: mkEl() };
  const credModal = mkEl({ tagName: 'DIV', closestMatchers: ['[data-testid="credential-modal"]'] });
  const credKey = { nodeType: 3, nodeValue: 'Key', parentElement: credModal };
  const credVal = { nodeType: 3, nodeValue: 'Value', parentElement: credModal };
  const credScope = { nodeType: 3, nodeValue: 'Scope', parentElement: credModal };
  const pluginPill = mkEl({ tagName: 'SPAN', closestMatchers: ['[data-testid="credential-plugin-pill"]'] });
  const pluginPillTxt = { nodeType: 3, nodeValue: 'Plugin: github', parentElement: pluginPill };

  // Unscoped bare single words must stay untranslated outside their containers
  const unscopedWords = [
    'Free',
    'Trust',
    'Untrust',
    'Trusted',
    'Approve',
    'Action',
    'App',
    'Replace',
    'Queued',
    'Accurate',
    'Skip',
    'Add',
    'Key',
    'Value',
    'Scope'
  ];
  const unscopedBare = unscopedWords.map((w) => ({ nodeType: 3, nodeValue: w, parentElement: mkEl() }));

  const h = runI18nHarness({
    nodes: [
      ...nodes,
      ctxPctUsed,
      ctxOf,
      ctxFree,
      bankedAvail,
      bankedLeft,
      apiAdd,
      apiSuffix,
      trustBtn,
      untrustBtn,
      trustedBadge,
      compApprove,
      compAction,
      compApp,
      compVerifiedBy,
      liveWord,
      idleWord,
      replaceBtn,
      queuedWord,
      accurateWord,
      skipWord,
      credKey,
      credVal,
      credScope,
      pluginPillTxt,
      cloudProjectName,
      groupByRepo,
      unscopedRepo,
      ...unscopedBare
    ],
    attrEls: [ctxIndBtn, settingsSearchInput, cloudLocBtn]
  });
  try {
    for (let i = 0; i < staticAndDynamicCases.length; i++) {
      assert.equal(
        nodes[i].nodeValue,
        staticAndDynamicCases[i][1],
        `2.38.0 translation mismatch for ${staticAndDynamicCases[i][0]}`
      );
    }
    assert.equal(ctxIndBtn.getAttribute('aria-label'), '上下文窗口已占用 31%');
    assert.equal(settingsSearchInput.getAttribute('placeholder'), '搜索设置');
    assert.equal(settingsSearchInput.getAttribute('aria-label'), '搜索设置');
    assert.equal(cloudLocBtn.getAttribute('aria-label'), '智能体运行位置，当前：云端');
    assert.equal(cloudProjectName.nodeValue, 'Cloud', 'Project named Cloud must stay untranslated');
    assert.equal(groupByRepo.nodeValue, '仓库');
    assert.equal(unscopedRepo.nodeValue, 'Repo', 'Unscoped Repo must stay untranslated');
    assert.equal(credKey.nodeValue, '键名');
    assert.equal(credVal.nodeValue, '值');
    assert.equal(credScope.nodeValue, '作用域');
    assert.equal(pluginPillTxt.nodeValue, '插件：github');
    assert.equal(ctxPctUsed.nodeValue, '% 已用');
    assert.equal(ctxOf.nodeValue, ' /');
    assert.equal(ctxFree.nodeValue, '可用');
    assert.equal(bankedAvail.nodeValue, ' 次可用');
    assert.equal(bankedLeft.nodeValue, '剩余 3 次');
    assert.equal(apiAdd.nodeValue, '添加');
    assert.equal(apiSuffix.nodeValue, ' 即可在本机对话中按 API 定价使用 Gemini 模型。');
    assert.equal(trustBtn.nodeValue, '信任');
    assert.equal(untrustBtn.nodeValue, '取消信任');
    assert.equal(trustedBadge.nodeValue, '已信任');
    assert.equal(compApprove.nodeValue, '批准');
    assert.equal(compAction.nodeValue, '操作');
    assert.equal(compApp.nodeValue, '应用');
    assert.equal(compVerifiedBy.nodeValue, '已由 Antigravity 核验');
    assert.equal(liveWord.nodeValue, '实时');
    assert.equal(idleWord.nodeValue, '空闲');
    assert.equal(replaceBtn.nodeValue, '替换');
    assert.equal(queuedWord.nodeValue, '排队中');
    assert.equal(accurateWord.nodeValue, '内容准确');
    assert.equal(skipWord.nodeValue, '跳过');
    for (let i = 0; i < unscopedWords.length; i++) {
      assert.equal(unscopedBare[i].nodeValue, unscopedWords[i], `Unscoped ${unscopedWords[i]} must stay untranslated`);
    }
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine excludes code/diff containers (.code-line, .code-block, .cm-editor, etc.) from translation', () => {
  const codeContainers = [
    '.code-line',
    '.line-content',
    '.code-block',
    '[class*="language-"]',
    '.cm-editor',
    '.cm-content',
    '.cm-line',
    '[data-testid="code-gutter-diff"]'
  ];
  const uiNoneNode = {
    nodeType: 3,
    nodeValue: 'None',
    parentElement: mkEl()
  };

  const h = runI18nHarness({ nodes: [uiNoneNode] });
  try {
    assert.equal(uiNoneNode.nodeValue, '无', 'Normal UI "None" outside code/diff containers should still translate to "无"');

    const codeNodes = codeContainers.map((sel) => ({
      nodeType: 3,
      nodeValue: 'None',
      isConnected: true,
      parentElement: mkEl({ closestMatchers: [sel] })
    }));
    const obs = h.observerInstances[0];
    obs.trigger(codeNodes.map((n) => ({ type: 'characterData', target: n })));
    assert.equal(h.pendingRafs.size, 0, 'characterData inside excluded code/diff containers must not schedule translation');

    // Also verify childList addition of a code/diff container element is rejected by scanAndTranslate
    const containerEls = codeContainers.map((sel) =>
      mkEl({
        closestMatchers: [sel, (s) => s.includes(sel)]
      })
    );
    obs.trigger(containerEls.map((el) => ({ type: 'childList', target: h.bodyEl, addedNodes: [el] })));
    for (const entry of Array.from(h.pendingRafs.values())) {
      entry.fn();
    }

    for (let i = 0; i < codeContainers.length; i++) {
      assert.equal(
        codeNodes[i].nodeValue,
        'None',
        `Code/diff container ${codeContainers[i]} must keep "None" untranslated`
      );
    }
  } finally {
    h.cleanup();
  }
});

test('Antigravity 2.39.0: localizes Agent Access, guided model selection, MCP form, snooze, message actions, computer live states & relaunch copy while scoping short words safely', () => {
  const staticAndDynamicCases = [
    ['Model Selection', '模型选择'],
    ['Add MCP server', '添加 MCP 服务器'],
    ['Changes take effect after relaunching Antigravity.', '重启 Antigravity 后生效。'],
    ['Changes take effect after restarting Antigravity.', '重启 Antigravity 后生效。'],
    ['Until Tomorrow, 9:00 AM.', '推迟至明天 9:00 AM。'],
    [' · Offline', ' · 离线'],
    ['copy link', '复制链接'],
    ['Projects (Archived)', '项目管理（已归档）'],
    ['Workspaces (Archived)', '工作区（已归档）'],
    ['Conversations (Archived)', '对话管理（已归档）'],
    ['Restore Conversation', '恢复会话'],
    ['Move Conversation', '移动会话']
  ];

  const nodes = staticAndDynamicCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));

  const searchInputDots = mkEl({
    tagName: 'INPUT',
    attrs: { placeholder: 'Search settings...' }
  });

  const mcpForm = mkEl({
    tagName: 'FORM',
    attrs: { 'data-testid': 'add-user-mcp-server-form' },
    closestMatchers: ['[data-testid="add-user-mcp-server-form"]']
  });
  const mcpName = { nodeType: 3, nodeValue: 'Name', parentElement: mcpForm };
  const mcpAdd = { nodeType: 3, nodeValue: 'Add', parentElement: mcpForm };

  const snoozeTomorrowEl = mkEl({
    tagName: 'DIV',
    attrs: { 'data-testid': 'conversation-snooze-preset-tomorrow' },
    closestMatchers: ['[data-testid="conversation-snooze-preset-tomorrow"]']
  });
  const snoozeTomorrow = { nodeType: 3, nodeValue: 'Tomorrow', parentElement: snoozeTomorrowEl };

  const minimizedEl = mkEl({
    tagName: 'DIV',
    attrs: { 'data-testid': 'computer-live-state-minimized' },
    closestMatchers: ['[data-testid="computer-live-state-minimized"]']
  });
  const minimizedNode = { nodeType: 3, nodeValue: 'Safari is minimized', parentElement: minimizedEl };

  const groupByTriggerStatus = {
    nodeType: 3,
    nodeValue: 'Status',
    parentElement: mkEl({ tagName: 'SPAN', closestMatchers: ['[data-testid="customize-group-by"]'] })
  };
  const groupByOptionStatus = {
    nodeType: 3,
    nodeValue: 'Status',
    parentElement: mkEl({ tagName: 'SPAN', closestMatchers: ['[data-testid="customize-group-by-option-status"]'] })
  };
  const legacyGroupByStatus = {
    nodeType: 3,
    nodeValue: 'Status',
    parentElement: mkEl({ tagName: 'SPAN', closestMatchers: ['[data-testid="group-by-option-status"]'] })
  };
  const legacyGroupByRepo = {
    nodeType: 3,
    nodeValue: 'Repo',
    parentElement: mkEl({ tagName: 'SPAN', closestMatchers: ['[data-testid="group-by-option-repo"]'] })
  };
  const startedLabel = { nodeType: 3, nodeValue: 'Started', parentElement: mkEl({ tagName: 'SPAN' }) };
  const startedSubagentsGroup = { nodeType: 3, nodeValue: 'Started 3 subagents', parentElement: mkEl({ tagName: 'SPAN' }) };
  const startingSubagentsGroup = { nodeType: 3, nodeValue: 'Starting 2 subagents', parentElement: mkEl({ tagName: 'SPAN' }) };
  const openSubagentTip = {
    nodeType: 3,
    nodeValue: 'Open Subagent: Cartoon Image Generator (image-generator)',
    parentElement: mkEl({ tagName: 'DIV' })
  };
  const openSubagentBtn = mkEl({
    tagName: 'DIV',
    attrs: { 'aria-label': 'Open Subagent: Cartoon Image Generator (image-generator)' }
  });

  // Unscoped bare words, brand badges, and effort tiers must stay untranslated
  const preservedInputs = [
    'Name',
    'Add',
    'Tomorrow',
    'Status',
    'Safari is minimized',
    'New',
    'Minimal',
    'Low',
    'Medium',
    'High',
    'Extra High',
    'XHigh',
    'Max',
    'Neon Banana',
    'Nano Banana'
  ];
  const preservedNodes = preservedInputs.map((w) => ({ nodeType: 3, nodeValue: w, parentElement: mkEl() }));

  const h = runI18nHarness({
    nodes: [
      ...nodes,
      mcpName,
      mcpAdd,
      snoozeTomorrow,
      minimizedNode,
      groupByTriggerStatus,
      groupByOptionStatus,
      legacyGroupByStatus,
      legacyGroupByRepo,
      startedLabel,
      startedSubagentsGroup,
      startingSubagentsGroup,
      openSubagentTip,
      ...preservedNodes
    ],
    attrEls: [searchInputDots, openSubagentBtn]
  });
  try {
    for (let i = 0; i < staticAndDynamicCases.length; i++) {
      assert.equal(
        nodes[i].nodeValue,
        staticAndDynamicCases[i][1],
        `2.39.0 translation mismatch for ${JSON.stringify(staticAndDynamicCases[i][0])}`
      );
    }
    assert.equal(searchInputDots.getAttribute('placeholder'), '搜索设置...');
    assert.equal(mcpName.nodeValue, '名称');
    assert.equal(mcpAdd.nodeValue, '添加');
    assert.equal(snoozeTomorrow.nodeValue, '明天');
    assert.equal(minimizedNode.nodeValue, 'Safari 已最小化');
    assert.equal(groupByTriggerStatus.nodeValue, '状态');
    assert.equal(groupByOptionStatus.nodeValue, '状态');
    assert.equal(legacyGroupByStatus.nodeValue, '状态');
    assert.equal(legacyGroupByRepo.nodeValue, '仓库');
    assert.equal(startedLabel.nodeValue, '已启动');
    assert.equal(startedSubagentsGroup.nodeValue, '已启动 3 个子智能体');
    assert.equal(startingSubagentsGroup.nodeValue, '正在启动 2 个子智能体');
    assert.equal(openSubagentTip.nodeValue, '打开子智能体：Cartoon Image Generator (image-generator)');
    assert.equal(
      openSubagentBtn.getAttribute('aria-label'),
      '打开子智能体：Cartoon Image Generator (image-generator)'
    );
    for (let i = 0; i < preservedInputs.length; i++) {
      assert.equal(
        preservedNodes[i].nodeValue,
        preservedInputs[i],
        `Preserved/unscoped string must stay untranslated: ${preservedInputs[i]}`
      );
    }
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine translates dynamic quota-exhausted banners preserving model names, sentence-case labels, Your plan, and permission/model aria-labels', () => {
  const dynamicAndLowerCases = [
    [
      "Your plan's baseline quota will refresh on 11/23/2026, 3:00:00 PM. To continue using this model now, enable AI Credit overages.",
      '当前方案的基础配额将于 11/23/2026, 3:00:00 PM 刷新。如需立即继续使用该模型，请开启 AI 点数超额抵扣。'
    ],
    [
      "You need at least 50 AI Credits to send messages. To continue using Gemini 4 Neon now, purchase more AI Credits. Your plan's baseline quota will refresh on 23.11.2026, 15:00:00.",
      '发送消息需要至少 50 AI 点数。如需立即继续使用 Gemini 4 Neon，请购买更多 AI 点数。当前方案的基础配额将于 23.11.2026, 15:00:00 刷新。'
    ],
    [
      'Your quota for Gemini 4 Neon will reset on 11/23/2026, 3:00:00 PM. Switch to another available model to continue.',
      'Gemini 4 Neon 的配额将于 11/23/2026, 3:00:00 PM 重置。请切换至其他可用模型继续。'
    ],
    [
      'Your quota for this model has been reached. Switch to another available model to continue.',
      '该模型的配额已用尽。请切换至其他可用模型继续。'
    ],
    ['See plans', '查看套餐'],
    ['Prevent sleep', '防止电脑休眠'],
    ['Keep in menu bar', '保持在系统菜单栏'],
    ['Enable notifications for agent', '启用智能体系统通知'],
    ['Enable AI credit overages', '启用 AI 点数超额抵扣'],
    ['Open links in', '默认打开链接方式'],
    ['Delete all Remote Agents data', '删除所有远程智能体数据'],
    ['This computer', '本机'],
    ['Your plan: Google AI Ultra', '当前套餐：Google AI Ultra']
  ];

  const nodes = dynamicAndLowerCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));
  const attrEls = [
    mkEl({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Model, current: Gemini 4 Neon Extra High, Model cannot be changed while the agent is running' }
    }),
    mkEl({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Permission mode: Turbo (Permissions cannot be changed while the agent is running)' }
    }),
    mkEl({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Permission mode: Turbo (Agent decides when to ask)' }
    }),
    mkEl({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Where the agent runs, current: This computer' }
    }),
    mkEl({
      tagName: 'INPUT',
      attrs: { placeholder: 'Search shortcuts...' }
    })
  ];

  const h = runI18nHarness({ nodes, attrEls });
  try {
    for (let i = 0; i < dynamicAndLowerCases.length; i++) {
      assert.equal(
        nodes[i].nodeValue,
        dynamicAndLowerCases[i][1],
        `Quota/sentence-case mismatch for ${JSON.stringify(dynamicAndLowerCases[i][0])}`
      );
    }
    assert.equal(
      attrEls[0].getAttribute('aria-label'),
      '模型，当前：Gemini 4 Neon Extra High（智能体运行期间无法切换模型）'
    );
    assert.equal(
      attrEls[1].getAttribute('aria-label'),
      '权限模式：全自动放行 (Turbo)（智能体运行期间无法更改权限）'
    );
    assert.equal(
      attrEls[2].getAttribute('aria-label'),
      '权限模式：全自动放行 (Turbo)（Agent decides when to ask）'
    );
    assert.equal(attrEls[3].getAttribute('aria-label'), '智能体运行位置，当前：本机');
    assert.equal(attrEls[4].getAttribute('placeholder'), '搜索快捷键...');
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine preserves Array.prototype.map intrinsics, handles CustomModel/Object.freeze/Symbol.species safely, and restores on ENABLED: false', () => {
  const textNode = { nodeType: 3, nodeValue: 'Settings', parentElement: mkEl() };
  const permBtn = mkEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Permission mode: Turbo (Agent decides when to ask)' }
  });
  const h = runI18nHarness({ nodes: [textNode], attrEls: [permBtn] });
  try {
    assert.equal(textNode.nodeValue, '系统设置');
    assert.equal(permBtn.getAttribute('aria-label'), '权限模式：全自动放行 (Turbo)（Agent decides when to ask）');

    const desc = vm.runInContext('Object.getOwnPropertyDescriptor(Array.prototype, "map")', h.sandbox);
    assert.equal(desc.enumerable, false, 'Array.prototype.map must stay non-enumerable');
    assert.equal(vm.runInContext('Array.prototype.map.length', h.sandbox), 1, 'Array.prototype.map.length must stay 1 per ECMAScript spec');

    const nativeMenuResult = vm.runInContext(
      `(() => {
        function ogb(items, mapObj, prefix = 'cmi') {
          return items.map((d, idx) => {
            const id = d.id || prefix + '-' + idx;
            if (d.onClick) mapObj.set(id, d.onClick);
            const out = {
              id,
              label: d.label,
              type: d.type && d.type !== 'item' && d.type !== 'label' ? d.type : 'normal',
              checked: d.checked,
              disabled: d.type === 'label' ? true : d.disabled,
              accelerator: d.accelerator
            };
            if (d.items && d.items.length > 0) out.submenu = ogb(d.items, mapObj, id + '-sub');
            return out;
          });
        }
        const handlers = new Map();
        return ogb([
          { id: 'rename', label: 'Rename', onClick: () => {} },
          { id: 'pin', label: 'Pin', accelerator: 'Alt+Shift+P', onClick: () => {} },
          { id: 'mark-read', label: 'Mark Unread', onClick: () => {} },
          { type: 'separator' },
          {
            id: 'copy',
            type: 'submenu',
            label: 'Copy',
            items: [
              { id: 'copy-0', label: 'Conversation Name', onClick: () => {} },
              { id: 'copy-1', label: 'Workspace Name', onClick: () => {} }
            ]
          },
          {
            id: 'split',
            type: 'submenu',
            label: 'Split',
            items: [
              { id: 'split-0', label: 'Split Right', onClick: () => {} },
              { id: 'split-1', label: 'Split Down', onClick: () => {} }
            ]
          },
          {
            id: 'move-to-project',
            type: 'submenu',
            label: 'Move to Project',
            items: [
              { id: 'project-user123', label: 'Code', type: 'checkbox', checked: true, onClick: () => {} },
              { id: 'workspace-user456', label: 'Active', type: 'checkbox', checked: false, onClick: () => {} },
              { id: 'project-new', label: 'New Project...', onClick: () => {} },
              { id: 'project-remove', label: 'Remove from Project', onClick: () => {} }
            ]
          },
          { type: 'separator' },
          { id: 'archive', label: 'Archive', accelerator: 'Alt+Ctrl+A', onClick: () => {} },
          { id: 'delete', label: 'Delete', onClick: () => {} },
          { id: 'open-def', label: 'Side Panel (Default)', onClick: () => {} }
        ], handlers);
      })()`,
      h.sandbox
    );

    assert.equal(nativeMenuResult[0].label, '重命名');
    assert.equal(nativeMenuResult[1].label, '置顶');
    assert.equal(nativeMenuResult[1].accelerator, 'Alt+Shift+P');
    assert.equal(nativeMenuResult[2].label, '标为未读');
    assert.equal(nativeMenuResult[4].label, '复制');
    assert.equal(nativeMenuResult[4].submenu[0].label, '对话名称');
    assert.equal(nativeMenuResult[4].submenu[1].label, '工作区名称');
    assert.equal(nativeMenuResult[5].label, '分屏');
    assert.equal(nativeMenuResult[5].submenu[0].label, '向右分屏');
    assert.equal(nativeMenuResult[5].submenu[1].label, '向下分屏');
    assert.equal(nativeMenuResult[6].label, '移至项目');
    assert.equal(nativeMenuResult[6].submenu[0].label, 'Code', 'User project names must never be translated');
    assert.equal(nativeMenuResult[6].submenu[1].label, 'Active', 'User workspace names must never be translated');
    assert.equal(nativeMenuResult[6].submenu[2].label, '新建项目...');
    assert.equal(nativeMenuResult[6].submenu[3].label, '从项目移除');
    assert.equal(nativeMenuResult[8].label, '归档');
    assert.equal(nativeMenuResult[9].label, '删除');
    assert.equal(nativeMenuResult[10].label, '右侧边栏（默认）');

    const edgeCases = vm.runInContext(
      `(() => {
        class CustomModel {
          constructor() {
            this.label = 'Rename';
            this.accelerator = '';
            this.checked = false;
            this.disabled = false;
          }
        }
        const clsMapped = [1].map(() => new CustomModel());
        const frozenMapped = [1].map(() => Object.freeze({ id: 'rename', label: 'Rename', accelerator: '', checked: false, disabled: false }));
        class NonArraySpecies extends Array {
          static get [Symbol.species]() {
            return function () { return { custom: true }; };
          }
        }
        const sp = new NonArraySpecies(1);
        sp[0] = { label: 'Rename', accelerator: '', checked: false, disabled: false };
        const spMapped = sp.map((x) => x);
        return { clsLabel: clsMapped[0].label, frozenLabel: frozenMapped[0].label, spCustom: spMapped.custom === true };
      })()`,
      h.sandbox
    );
    assert.equal(edgeCases.clsLabel, 'Rename', 'Class instances must bypass native menu translation');
    assert.equal(edgeCases.frozenLabel, 'Rename', 'Frozen matching entries must not throw inside patchedArrayMap');
    assert.equal(edgeCases.spCustom, true, 'Custom Symbol.species returning non-Array must not throw');

    h.reinject({ enabled: false });
    assert.equal(textNode.nodeValue, 'Settings', 'ENABLED: false must restore translated text nodes');
    assert.equal(
      permBtn.getAttribute('aria-label'),
      'Permission mode: Turbo (Agent decides when to ask)',
      'ENABLED: false must restore translated aria-label attributes'
    );
    assert.equal(
      vm.runInContext('Boolean(Array.prototype.map.__agPatchedArrayMap)', h.sandbox),
      false,
      'ENABLED: false must restore original native Array.prototype.map'
    );
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine handles Antigravity 2.40.0 dynamic templates, split comment plural nodes, and data-testid-scoped labels without leaking into unscoped text', () => {
  const dynamicCases = [
    ['Gemini 5h & 7d · Expires Dec 31 (5d left)', 'Gemini 5h & 7d · 过期时间：Dec 31（剩余 5 天）'],
    ['Gemini limits · Expires Dec 31 (5 days left)', 'Gemini 额度 · 过期时间：Dec 31（剩余 5 天）'],
    ['· Expires Apr 20 (5d left)', '· 过期时间：Apr 20（剩余 5 天）'],
    ['Redeemed Gemini quota reset! Gemini limits are back to 100%.', '已兑换 Gemini 额度重置！Gemini 额度 已恢复至 100%。'],
    ['Redeemed Weekly reset! Gemini 5-hour limit is back to 100%.', '已兑换 Weekly reset！Gemini 5-hour limit 已恢复至 100%。'],
    ['Choose model for Fast', '为 快速 选择模型'],
    ['Models for Fast', '快速 可选模型'],
    ['Back to modes, choose model for Thinking', '返回模式列表，为 思考 选择模型'],
    ['Change Fast model, currently Gemini 4 Neon', '更改 快速 模型，当前：Gemini 4 Neon'],
    [
      'Change Thinking model, currently Gemini 4 Neon. Your quota for this model is running low.',
      '更改 思考 模型，当前：Gemini 4 Neon（该模型的可用配额即将耗尽）'
    ],
    [
      'Change Fast model, currently Gemini 4 Neon. Your quota for this model has been reached.',
      '更改 快速 模型，当前：Gemini 4 Neon（该模型的配额已用尽）'
    ],
    ['Thinking effort for Gemini 4 Neon', 'Gemini 4 Neon 的思考力度'],
    ['Review 3 comments', '查看 3 条评论'],
    ['Proceed with implementation plan and 1 comment', '继续执行实施计划并附带 1 条评论'],
    ['Proceed with implementation plan and 3 comments', '继续执行实施计划并附带 3 条评论'],
    [
      'You have 2 conversations in progress. Updating will interrupt them, and they will automatically resume once the update completes.',
      '您有 2 个进行中的会话。更新会将其暂停，更新完成后将自动恢复。'
    ],
    [
      "You have 3 conversations in progress. Updating will cancel them and you'll need to manually restart them.",
      '您有 3 个进行中的会话。更新会将其取消，之后需要您手动重新启动。'
    ],
    ['1 invite', '1 个邀请'],
    ['3 invites', '3 个邀请'],
    ['1 project invitation', '1 个项目邀请'],
    ['4 project invitations', '4 个项目邀请'],
    ['2 invites, review project invitations', '2 个邀请，查看项目邀请'],
    ['Accept invitation to Team Alpha', '接受对 Team Alpha 的邀请'],
    ['Decline invitation to Team Alpha', '拒绝对 Team Alpha 的邀请'],
    ['Declined invite to Team Alpha', '已拒绝对 Team Alpha 的邀请'],
    ['Blocked or slow to embed. Open it in Workspace instead.', '内嵌加载受阻或较慢，请改在 工作区 中打开。'],
    ['⌘⏎ Sends immediately', '⌘⏎ 立即发送'],
    ['⌥⏎ Queues after the turn', '⌥⏎ 当前轮次结束后排队发送'],
    ['⌥⏎ On empty prompt, sends next in queue', '⌥⏎ 输入框为空时发送队列中的下一条'],
    ['Ctrl+Enter Sends immediately', 'Ctrl+Enter 立即发送'],
    ['Enter Queues after the turn', 'Enter 当前轮次结束后排队发送'],
    ['Alt+Enter On empty prompt, sends next in queue', 'Alt+Enter 输入框为空时发送队列中的下一条']
  ];

  const dynamicNodes = dynamicCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));

  // Scoped containers
  const updateConfirmBtn = mkEl({ tagName: 'BUTTON', closestMatchers: ['update-confirm-modal-confirm'] });
  const updateConfirmNode = { nodeType: 3, nodeValue: 'Update', parentElement: updateConfirmBtn };

  const rewindContainer = mkEl({ tagName: 'DIV', closestMatchers: ['rewind-request-step'] });
  const rewindBubble = mkEl({
    tagName: 'DIV',
    parentElement: rewindContainer,
    closestMatchers: [(sel) => sel.includes('agy-user-bubble') && !sel.includes('rewind-request-step')]
  });
  const rewindLabelSpan = mkEl({ tagName: 'SPAN', parentElement: rewindBubble });
  const rewindLabelBefore = { nodeType: 3, nodeValue: 'Rewind to before', parentElement: rewindLabelSpan };
  const rewindLabelBare = { nodeType: 3, nodeValue: 'Rewind', parentElement: rewindLabelSpan };
  const rewindPromptSpan = mkEl({
    tagName: 'SPAN',
    parentElement: rewindBubble,
    textContent: 'Settings',
    attrs: { title: 'Settings' }
  });
  const rewindPromptSettings = { nodeType: 3, nodeValue: 'Settings', parentElement: rewindPromptSpan };
  const rewindPromptDynamic = { nodeType: 3, nodeValue: 'Worked for 5s', parentElement: rewindPromptSpan };
  const rewindPromptRewindSpan = mkEl({
    tagName: 'SPAN',
    parentElement: rewindBubble,
    textContent: 'Rewind',
    attrs: { title: 'Rewind' }
  });
  const rewindPromptRewind = { nodeType: 3, nodeValue: 'Rewind', parentElement: rewindPromptRewindSpan };

  const imageDiffEl = mkEl({ tagName: 'DIV', closestMatchers: ['image-diff-view'] });
  const diffBeforeNode = { nodeType: 3, nodeValue: 'Before', parentElement: imageDiffEl };
  const diffAfterNode = { nodeType: 3, nodeValue: 'After', parentElement: imageDiffEl };

  const invitesPopoverEl = mkEl({ tagName: 'DIV', closestMatchers: ['project-invites-popover'] });
  const inviteAdminNode = { nodeType: 3, nodeValue: 'Admin', parentElement: invitesPopoverEl };
  const inviteMemberNode = { nodeType: 3, nodeValue: 'Member', parentElement: invitesPopoverEl };
  const inviteAcceptNode = { nodeType: 3, nodeValue: 'Accept', parentElement: invitesPopoverEl };
  const inviteDeclineNode = { nodeType: 3, nodeValue: 'Decline', parentElement: invitesPopoverEl };

  const artifactReviewTrigger = mkEl({ tagName: 'BUTTON', closestMatchers: ['artifact-review-trigger'] });
  const artifactReviewTriggerNode = { nodeType: 3, nodeValue: 'Review', parentElement: artifactReviewTrigger };
  const defaultReviewNode = { nodeType: 3, nodeValue: 'Review', parentElement: mkEl() };

  const modeRowEl = mkEl({ tagName: 'DIV', closestMatchers: ['model-selector-mode-row'] });
  const modeThinkingNode = { nodeType: 3, nodeValue: 'Thinking', parentElement: modeRowEl };
  const defaultThinkingNode = { nodeType: 3, nodeValue: 'Thinking', parentElement: mkEl() };

  const previewSwitchBtn = mkEl({ tagName: 'BUTTON', closestMatchers: ['preview-banner-switch-to-workspace'] });
  const previewOpenWsNode = { nodeType: 3, nodeValue: 'Open in Workspace', parentElement: previewSwitchBtn };

  // React split text nodes inside artifact-review-popup
  const artifactPopup = mkEl({ tagName: 'DIV', closestMatchers: ['artifact-review-popup'] });
  const splitSubmitH2 = mkEl({ tagName: 'H2', parentElement: artifactPopup, textContent: 'Submit comments' });
  const splitSubmitBase = { nodeType: 3, nodeValue: 'Submit comment', parentElement: splitSubmitH2 };
  const splitSubmitPlural = { nodeType: 3, nodeValue: 's', parentElement: splitSubmitH2 };
  const splitReviewSpan = mkEl({ tagName: 'SPAN', parentElement: artifactPopup, textContent: 'Review 3 comments' });
  const splitReviewLead = { nodeType: 3, nodeValue: 'Review ', parentElement: splitReviewSpan };
  const splitReviewCount = { nodeType: 3, nodeValue: '3', parentElement: splitReviewSpan };
  const splitReviewNoun = { nodeType: 3, nodeValue: ' comment', parentElement: splitReviewSpan };
  const splitReviewPlural = { nodeType: 3, nodeValue: 's', parentElement: splitReviewSpan };

  // Attributes on 2.40.0 triggers
  const modePillBtn = mkEl({
    tagName: 'BUTTON',
    attrs: {
      'aria-label': 'Change Fast model, currently Gemini 4 Neon. Your quota for this model is running low.'
    }
  });
  const modeBackBtn = mkEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Back to modes, choose model for Fast' }
  });
  const invitesTriggerBtn = mkEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': '2 invites, review project invitations' }
  });
  const inviteDeclineBtn = mkEl({
    tagName: 'BUTTON',
    attrs: { 'aria-label': 'Decline invitation to Team Alpha' }
  });

  const preservedInputs = ['Update', 'Rewind', 'Before', 'After', 'Admin', 'Member', 'Accept', 'Decline', 'Open in Workspace', 's'];
  const preservedNodes = preservedInputs.map((input) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));

  const h = runI18nHarness({
    nodes: [
      ...dynamicNodes,
      updateConfirmNode,
      rewindLabelBefore,
      rewindLabelBare,
      rewindPromptSettings,
      rewindPromptDynamic,
      rewindPromptRewind,
      diffBeforeNode,
      diffAfterNode,
      inviteAdminNode,
      inviteMemberNode,
      inviteAcceptNode,
      inviteDeclineNode,
      artifactReviewTriggerNode,
      defaultReviewNode,
      modeThinkingNode,
      defaultThinkingNode,
      previewOpenWsNode,
      splitSubmitBase,
      splitSubmitPlural,
      splitReviewLead,
      splitReviewCount,
      splitReviewNoun,
      splitReviewPlural,
      ...preservedNodes
    ],
    attrEls: [modePillBtn, modeBackBtn, invitesTriggerBtn, inviteDeclineBtn, rewindPromptSpan, rewindPromptRewindSpan]
  });
  try {
    for (let i = 0; i < dynamicCases.length; i++) {
      assert.equal(
        dynamicNodes[i].nodeValue,
        dynamicCases[i][1],
        `2.40.0 dynamic mismatch for ${JSON.stringify(dynamicCases[i][0])}`
      );
    }
    assert.equal(updateConfirmNode.nodeValue, '更新');
    assert.equal(rewindLabelBefore.nodeValue, '回退至此之前');
    assert.equal(rewindLabelBare.nodeValue, '回退');
    assert.equal(rewindPromptSettings.nodeValue, 'Settings', 'User prompt inside rewind-request-step must stay untranslated');
    assert.equal(rewindPromptDynamic.nodeValue, 'Worked for 5s', 'Dynamic-like user prompt inside rewind-request-step must stay untranslated');
    assert.equal(rewindPromptRewind.nodeValue, 'Rewind', 'User prompt span with title inside rewind-request-step must stay untranslated');
    assert.equal(rewindPromptSpan.getAttribute('title'), 'Settings', 'User prompt title attribute inside rewind-request-step must stay untranslated');
    assert.equal(rewindPromptRewindSpan.getAttribute('title'), 'Rewind');

    assert.equal(diffBeforeNode.nodeValue, '修改前');
    assert.equal(diffAfterNode.nodeValue, '修改后');
    assert.equal(inviteAdminNode.nodeValue, '管理员');
    assert.equal(inviteMemberNode.nodeValue, '成员');
    assert.equal(inviteAcceptNode.nodeValue, '接受');
    assert.equal(inviteDeclineNode.nodeValue, '拒绝');
    assert.equal(artifactReviewTriggerNode.nodeValue, '审阅');
    assert.equal(defaultReviewNode.nodeValue, '代码审查');
    assert.equal(modeThinkingNode.nodeValue, '思考');
    assert.equal(defaultThinkingNode.nodeValue, '正在思考');
    assert.equal(previewOpenWsNode.nodeValue, '在 工作区 中打开');

    assert.equal(splitSubmitBase.nodeValue + splitSubmitPlural.nodeValue, '提交评论');
    assert.equal(
      splitReviewLead.nodeValue + splitReviewCount.nodeValue + splitReviewNoun.nodeValue + splitReviewPlural.nodeValue,
      '查看 3 条评论'
    );

    assert.equal(
      modePillBtn.getAttribute('aria-label'),
      '更改 快速 模型，当前：Gemini 4 Neon（该模型的可用配额即将耗尽）'
    );
    assert.equal(modeBackBtn.getAttribute('aria-label'), '返回模式列表，为 快速 选择模型');
    assert.equal(invitesTriggerBtn.getAttribute('aria-label'), '2 个邀请，查看项目邀请');
    assert.equal(inviteDeclineBtn.getAttribute('aria-label'), '拒绝对 Team Alpha 的邀请');

    for (let i = 0; i < preservedInputs.length; i++) {
      assert.equal(
        preservedNodes[i].nodeValue,
        preservedInputs[i],
        `Unscoped 2.40.0 word must stay untranslated: ${preservedInputs[i]}`
      );
    }

    h.reinject({ enabled: false });
    assert.equal(splitSubmitBase.nodeValue, 'Submit comment');
    assert.equal(splitSubmitPlural.nodeValue, 's', 'Empty-translated plural "s" node must restore on ENABLED: false');
    assert.equal(splitReviewPlural.nodeValue, 's');
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine handles Antigravity 2.41.1 dynamic templates and data-testid-scoped labels without leaking into unscoped text', () => {
  const dynamicCases = [
    ['You can attach up to 1 file per message.', '每条消息最多可附加 1 个文件。'],
    ['You can attach up to 10 files per message.', '每条消息最多可附加 10 个文件。'],
    ['This file exceeds the 25 MB upload limit.', '此文件超出 25 MB 上传限制。'],
    ["Combined attachments can't exceed 50 MB per message.", '单条消息的附件总大小不能超过 50 MB。'],
    ['The folder "assets" exceeds the 20 file upload limit.', '文件夹“assets”超出 20 个文件的上传上限。'],
    ['The folder "assets" exceeds the 50 MB upload limit.', '文件夹“assets”超出 50 MB 上传限制。'],
    ['The folder "deep" is nested deeper than 5 levels.', '文件夹“deep”的嵌套层级超过 5 层。'],
    [
      'Direct upload limits: up to 10 files and 50 MB per message, or 20 files per folder.',
      '直接上传限制：每条消息最多 10 个文件且总计 50 MB，或每个文件夹最多 20 个文件。'
    ],
    ['Found Claude Code, Cursor on this computer.', '在本机检测到 Claude Code, Cursor。'],
    ['1 rule item from selected apps', '来自所选应用的 1 条规则'],
    ['4 rule items from selected apps', '来自所选应用的 4 条规则'],
    ['1 skill, MCP server, or tool from selected apps', '来自所选应用的 1 项技能、MCP 服务器与工具'],
    ['6 skills, MCP servers, and tools from selected apps', '来自所选应用的 6 项技能、MCP 服务器与工具'],
    ['3 recent local sessions from the last 30 days', '过去 30 天内的 3 个本地会话'],
    ['5 items selected', '已选择 5 项'],
    ['Imported 5 items into Antigravity.', '已将 5 项内容导入 Antigravity。'],
    ['2 chats were already imported and were skipped.', '已有 2 个会话导入过，已自动跳过。'],
    ['1 chat was already imported and was skipped.', '已有 1 个会话导入过，已自动跳过。'],
    ['~/.cursor · 3 items ready to import', '~/.cursor · 3 项可导入'],
    ['Plugins environment: This computer', '插件运行环境：本机'],
    ['Plugins environment: dev-box (Offline)', '插件运行环境：dev-box（离线）'],
    ['Take control of Chrome', '接管控制：Chrome'],
    ['GitHub MCP blocked by organization policy', 'GitHub MCP 已被组织策略阻止'],
    ['Reorder: Fix login bug', '调整顺序：Fix login bug'],
    ['Sign in from the Account panel.', '请从 Account 面板登录。'],
    ['Sign in to use Antigravity!', '登录后即可使用 Antigravity！']
  ];

  const dynamicNodes = dynamicCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));

  const migrateYesBtn = mkEl({ tagName: 'BUTTON', closestMatchers: ['home-migrate-card-yes'] });
  const migrateYesNode = { nodeType: 3, nodeValue: 'Yes', parentElement: migrateYesBtn };

  const importSectionEl = mkEl({ tagName: 'DIV', closestMatchers: ['settings-import-section'] });
  const importAppsNode = { nodeType: 3, nodeValue: 'Apps', parentElement: importSectionEl };

  const mdTableModal = mkEl({ tagName: 'DIV', closestMatchers: ['markdown-table-modal'] });
  const mdTableNode = { nodeType: 3, nodeValue: 'Table', parentElement: mdTableModal };

  const queuedListEl = mkEl({ tagName: 'DIV', closestMatchers: ['queued-messages-list'] });
  const queuedReorderNode = { nodeType: 3, nodeValue: 'Reorder', parentElement: queuedListEl };

  const permSummaryEl = mkEl({ tagName: 'DIV', closestMatchers: ['permission-tool-summary'] });
  const permDetailsNode = { nodeType: 3, nodeValue: 'Details', parentElement: permSummaryEl };

  const permDetailsToggle = mkEl({ tagName: 'BUTTON', closestMatchers: ['permission-details-toggle'] });
  const permCmdNode = { nodeType: 3, nodeValue: 'Command: npm test', parentElement: permDetailsToggle };

  const rawArgsEl = mkEl({ tagName: 'DIV', closestMatchers: ['automation-raw-args'] });
  const rawArgsNode = { nodeType: 3, nodeValue: 'Arguments', parentElement: rawArgsEl };
  const rawRunsNode = { nodeType: 3, nodeValue: 'Runs', parentElement: rawArgsEl };

  const thinkingContentEl = mkEl({ tagName: 'DIV', closestMatchers: ['thinking-collapsible-content'] });
  const thinkingSourcesNode = { nodeType: 3, nodeValue: 'Sources', parentElement: thinkingContentEl };

  const threadBadgeEl = mkEl({ tagName: 'SPAN', closestMatchers: ['sidebar-agent-thread-mention-badge'] });
  const threadQueuedNode = { nodeType: 3, nodeValue: 'Queued', parentElement: threadBadgeEl };

  const custOfflineEl = mkEl({ tagName: 'DIV', closestMatchers: ['customizations-offline-state'] });
  const envOfflineNode = { nodeType: 3, nodeValue: 'dev-box is offline.', parentElement: custOfflineEl };
  const envUnavailNode = { nodeType: 3, nodeValue: 'dev-box is unavailable.', parentElement: custOfflineEl };

  const custSwitchBtn = mkEl({ tagName: 'BUTTON', closestMatchers: ['customizations-offline-switch-button'] });
  const switchEnvNode = { nodeType: 3, nodeValue: 'Switch to Local', parentElement: custSwitchBtn };

  const hooksBadgeEl = mkEl({ tagName: 'DIV', closestMatchers: ['customization-hooks-badge'] });
  const hooksToolsNode = { nodeType: 3, nodeValue: 'Tools: Bash, Edit', parentElement: hooksBadgeEl };

  const settingsTitleBar = mkEl({ tagName: 'SPAN', closestMatchers: ['settings-title-bar-text'] });
  const settingsBarNode = { nodeType: 3, nodeValue: 'Settings - Appearance', parentElement: settingsTitleBar };

  const openPanelBtn = mkEl({ tagName: 'BUTTON', closestMatchers: ['button'] });
  const openPanelNode = { nodeType: 3, nodeValue: 'Open Account panel', parentElement: openPanelBtn };

  const browserManageBtn = mkEl({ tagName: 'BUTTON', closestMatchers: ['browser-site-data-manage-button'] });
  const browserManageNode = { nodeType: 3, nodeValue: 'Manage', parentElement: browserManageBtn };

  const preservedInputs = [
    'Yes',
    'Apps',
    'Table',
    'Reorder',
    'Details',
    'Arguments',
    'Runs',
    'Sources',
    'Queued',
    'dev-box is offline.',
    'Switch to Local',
    'Tools: Bash, Edit',
    'Command: npm test',
    'Settings - Appearance',
    'Open Account panel'
  ];
  const preservedNodes = preservedInputs.map((input) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));

  const h = runI18nHarness({
    nodes: [
      ...dynamicNodes,
      migrateYesNode,
      importAppsNode,
      mdTableNode,
      queuedReorderNode,
      permDetailsNode,
      permCmdNode,
      rawArgsNode,
      rawRunsNode,
      thinkingSourcesNode,
      threadQueuedNode,
      envOfflineNode,
      envUnavailNode,
      switchEnvNode,
      hooksToolsNode,
      settingsBarNode,
      openPanelNode,
      browserManageNode,
      ...preservedNodes
    ]
  });
  try {
    for (let i = 0; i < dynamicCases.length; i++) {
      assert.equal(
        dynamicNodes[i].nodeValue,
        dynamicCases[i][1],
        `2.41.1 dynamic mismatch for ${JSON.stringify(dynamicCases[i][0])}`
      );
    }
    assert.equal(migrateYesNode.nodeValue, '是');
    assert.equal(importAppsNode.nodeValue, '应用');
    assert.equal(mdTableNode.nodeValue, '表格');
    assert.equal(queuedReorderNode.nodeValue, '调整顺序');
    assert.equal(permDetailsNode.nodeValue, '详情');
    assert.equal(permCmdNode.nodeValue, '命令：npm test');
    assert.equal(rawArgsNode.nodeValue, '参数');
    assert.equal(rawRunsNode.nodeValue, '运行记录');
    assert.equal(thinkingSourcesNode.nodeValue, '参考来源');
    assert.equal(threadQueuedNode.nodeValue, '排队中');
    assert.equal(envOfflineNode.nodeValue, 'dev-box 已离线。');
    assert.equal(envUnavailNode.nodeValue, 'dev-box 不可用。');
    assert.equal(switchEnvNode.nodeValue, '切换到 Local');
    assert.equal(hooksToolsNode.nodeValue, '工具：Bash, Edit');
    assert.equal(settingsBarNode.nodeValue, '系统设置 - 外观界面');
    assert.equal(openPanelNode.nodeValue, '打开 Account 面板');
    assert.equal(browserManageNode.nodeValue, '管理');

    for (let i = 0; i < preservedInputs.length; i++) {
      assert.equal(
        preservedNodes[i].nodeValue,
        preservedInputs[i],
        `Unscoped 2.41.1 text must stay untranslated: ${preservedInputs[i]}`
      );
    }
  } finally {
    h.cleanup();
  }
});

test('60-i18n-engine perf: short-circuits non-alpha & contextual closest() lookups, skips self-triggered MO loops, caches attr misses & immutable containers', () => {
  let closestCalls = 0;
  const makeCountedEl = (opts = {}) => {
    const el = mkEl(opts);
    const origClosest = el.closest.bind(el);
    el.closest = (sel) => {
      closestCalls += 1;
      return origClosest(sel);
    };
    return el;
  };

  const numEl = makeCountedEl();
  const cjkEl = makeCountedEl();
  const asciiEl = makeCountedEl();
  const dotEl = makeCountedEl();
  const translatableEl = makeCountedEl();
  const attrEl = makeCountedEl({
    tagName: 'BUTTON',
    attrs: { title: 'Settings', 'aria-label': 'untranslatable-file.ts', placeholder: 'Search' }
  });
  const proseContainer = makeCountedEl({ closestMatchers: ['.prose'] });
  const quotaContainer = makeCountedEl({ closestMatchers: ['#ag-quota'] });
  const analyticsContainer = makeCountedEl({ closestMatchers: ['#ag-analytics-pane'] });

  const numText = { nodeType: 3, nodeValue: '12:34', parentElement: numEl, isConnected: true };
  const cjkText = { nodeType: 3, nodeValue: '已完成', parentElement: cjkEl, isConnected: true };
  const asciiText = { nodeType: 3, nodeValue: 'Claude Opus 4.6', parentElement: asciiEl, isConnected: true };
  const dotText = { nodeType: 3, nodeValue: 'package.json.', parentElement: dotEl, isConnected: true };
  const settingsText = { nodeType: 3, nodeValue: 'Settings', parentElement: translatableEl, isConnected: true };

  const h = runI18nHarness({
    nodes: [numText, cjkText, asciiText, dotText, settingsText],
    attrEls: [attrEl]
  });
  try {
    assert.equal(settingsText.nodeValue, '系统设置');
    assert.equal(attrEl.getAttribute('title'), '系统设置');
    assert.equal(attrEl.getAttribute('aria-label'), 'untranslatable-file.ts');
    assert.equal(attrEl.getAttribute('placeholder'), '搜索');
    assert.ok(closestCalls <= 12, `Expected <= 12 total closest() calls, got ${closestCalls}`);

    const obs = h.observerInstances[h.observerInstances.length - 1];
    assert.ok(obs, 'i18n MutationObserver should be registered');

    // 1. Self-triggered characterData skips isExcludedElement and flush scheduling
    closestCalls = 0;
    obs.trigger([{ type: 'characterData', target: settingsText }]);
    assert.equal(closestCalls, 0);
    assert.equal(h.pendingRafs.size, 0);
    assert.equal(h.pendingTimers.size, 0);

    // 2. Self-triggered attribute mutation short-circuits before canTranslateElementAttrs
    closestCalls = 0;
    obs.trigger([{ type: 'attributes', target: attrEl, attributeName: 'title' }]);
    assert.equal(closestCalls, 0);

    // 3. Cached untranslatable aria-label miss avoids re-running contextual closest() and unrelated attrs
    let attrGetCalls = 0;
    const origGetAttr = attrEl.getAttribute.bind(attrEl);
    attrEl.getAttribute = (k) => {
      attrGetCalls += 1;
      return origGetAttr(k);
    };
    closestCalls = 0;
    obs.trigger([{ type: 'attributes', target: attrEl, attributeName: 'aria-label' }]);
    assert.equal(closestCalls, 2);
    assert.ok(attrGetCalls <= 6);

    // 4. .prose, #ag-quota, and #ag-analytics-pane cache in immutableTextExclCache
    closestCalls = 0;
    obs.trigger([
      { type: 'childList', target: proseContainer, addedNodes: [{ nodeType: 3, nodeValue: 'hello' }] },
      { type: 'childList', target: quotaContainer, addedNodes: [{ nodeType: 3, nodeValue: '90%' }] },
      { type: 'childList', target: analyticsContainer, addedNodes: [{ nodeType: 3, nodeValue: '42k' }] }
    ]);
    assert.equal(closestCalls, 3);
    assert.equal(h.pendingRafs.size, 0);

    closestCalls = 0;
    obs.trigger([
      { type: 'childList', target: proseContainer, addedNodes: [{ nodeType: 3, nodeValue: 'world' }] },
      { type: 'childList', target: quotaContainer, addedNodes: [{ nodeType: 3, nodeValue: '85%' }] },
      { type: 'childList', target: analyticsContainer, addedNodes: [{ nodeType: 3, nodeValue: '43k' }] }
    ]);
    assert.equal(closestCalls, 0);
  } finally {
    h.cleanup();
  }
});

test('Antigravity 2.42.0: localizes custom MCP form, grouped Settings, plugin updates, remote control, computer use, cost popover & Chrome cookie imports while scoping short words safely', () => {
  const dynamicCases = [
    ['3 auto-updated · 1 needs setup', '3 个已自动更新 · 1 个需要设置'],
    ['2 auto-updated', '2 个已自动更新'],
    ['1 auto-updated plugin needs setup', '1 个自动更新的插件需要设置'],
    ['2 plugins auto-updated', '2 个插件已自动更新'],
    ['1 plugin update available', '有 1 项插件更新可用'],
    ['3 updates available', '有 3 项可用更新'],
    ['2 updates failed: timeout', '2 项更新失败：timeout'],
    ['2 plugins. All plugins in this bundle are blocked by organization policy.', '2 个插件。此组合包中的所有插件均已被组织策略阻止。'],
    ['1 plugin. Remaining plugins are blocked by organization policy.', '1 个插件。其余插件已被组织策略阻止。'],
    ['2 plugins blocked by organization policy are skipped.', '已跳过 2 个被组织策略阻止的插件。'],
    ['3 plugins.', '3 个插件。'],
    ['2 removed', '已移除 2 项'],
    ['2 remote devices connected to this computer.', '已有 2 台远程设备连接到此计算机。'],
    ['4 cookies', '4 条 Cookie'],
    ['3 apps', '3 个应用'],
    ['+1 added · 2 removed', '+1 新增 · 2 移除'],
    ['+3 added', '+3 新增'],
    ['Add bundle installs 2 plugins; the ones you already have stay as they are.', '添加组合包将安装 2 个插件；您已安装的插件将保持不变。'],
    ['Added my-mcp, but it failed to start', '已添加“my-mcp”，但未能启动'],
    ['Added with update in Core Bundle', '已随组合包 Core Bundle 更新添加'],
    ['All plugins in this bundle are blocked by organization policy: restricted', '此组合包中的所有插件均已被组织策略阻止：restricted'],
    ['Allow for 15 minutes', '允许 15 分钟'],
    ['Allow for 2 hours', '允许 2 小时'],
    ['Also saved in demo-project', '也已保存在 demo-project'],
    ["Always isn't offered for helper: it runs as a standalone executable without an app bundle.", '无法为 helper 提供“始终允许”：它以独立可执行文件运行，不包含应用包。'],
    ['An MCP server with this URL is already configured: my-mcp.', '已存在使用此 URL 的 MCP 服务器：my-mcp。'],
    ['Automatically create new Git and Worktree workspaces when the conversation starts, and reuse node_modules', '开始对话时自动创建新的 Git 和 Worktree 工作区，并复用 node_modules'],
    ['Automatically create a new Worktree workspace when the conversation starts', '开始对话时自动创建新的 Worktree 工作区'],
    ["Always allow 'git status'", "始终允许 'git status'"],
    ['Bring rules, skills, MCP servers, and recent local chats from other coding apps into Antigravity Insiders.', '将其他编程应用中的规则、技能、MCP 服务器及近期本地会话导入 Antigravity Insiders。'],
    ['Input: $3.00 / 1M tokens', '输入：$3.00 / 1M tokens'],
    ['Output: $15.00 / 1M tokens', '输出：$15.00 / 1M tokens'],
    ['Cache: $0.30 / 1M tokens', '缓存：$0.30 / 1M tokens'],
    ['Configure remote control, network secrets, environment variables, and runtime settings for your local and Cloud environments.', '配置本地和 云端 环境的远程控制、网络密钥、环境变量与运行时设置。'],
    ['Confirm action in Slack', '确认 Slack 中的操作'],
    ['Connected 5 mins ago', '5 分钟前连接'],
    ['Connected 1 hr ago', '1 小时前连接'],
    ['abc123 · Connected just now', 'abc123 · 刚刚连接'],
    ['abc123 · Connected 5 mins ago', 'abc123 · 5 分钟前连接'],
    ['Conversation: Fix auth', '所属对话：Fix auth'],
    ['Cost summary: Turn: 12k/3k $0.01', '费用摘要：Turn: 12k/3k $0.01'],
    ["Couldn't import cookies for 2 sites. Try again.", '无法导入 2 个网站的 Cookie，请重试。'],
    ["Couldn't import cookies for github.com. Try again.", '无法导入 github.com 的 Cookie，请重试。'],
    ['Delete in Mail', '在 Mail 中删除'],
    ['Expires in 4:32', '将于 4:32 后过期'],
    ['Expires in 5 minutes', '将于 5 分钟后过期'],
    ['Foreground action in Finder', 'Finder 中的前台操作'],
    ['Header 1 name', '标头 1 名称'],
    ['Header 2 value', '标头 2 值'],
    ['Include Linear in bundle', '在组合包中包含 Linear'],
    ['Imported 3 cookies for github.com from Chrome Work. No cookies found for gitlab.com in Chrome.', '已从 Chrome（Work）为 github.com 导入 3 条 Cookie；未在 Chrome 中找到 gitlab.com 的 Cookie。'],
    ["Imported 2 cookies for 1 site; couldn't import jira.com.", '已为 1 个网站导入 2 条 Cookie；无法导入 jira.com。'],
    ['Imported 1 cookie from Chrome and reloaded github.com.', '已从 Chrome 导入 1 条 Cookie 并重新加载 github.com。'],
    ['Imported 4 cookies from Chrome Default.', '已从 Chrome（Default）导入 4 条 Cookie。'],
    ['Imported 2 cookies.', '已导入 2 条 Cookie。'],
    ['Maximum 5 attachments reached', '已达到 5 个附件上限'],
    ['New version 2.1.0', '新版本 2.1.0'],
    ['Open Daily Digest automation details', '打开自动化任务“Daily Digest”详情'],
    ['Purchase in App Store', '在 App Store 中购买'],
    ['Remote active (2)', '远程设备活跃 (2)'],
    ['Remaining plugins in this bundle are blocked by organization policy: blocked', '此组合包中的其余插件均已被组织策略阻止：blocked'],
    ['Remove header 2', '移除标头 2'],
    ['Removed with update in Core Bundle', '已随组合包 Core Bundle 更新移除'],
    ['Resuming environment to load report.pdf', '正在恢复环境以加载 report.pdf'],
    ['Resume environment to load report.pdf', '恢复环境以加载 report.pdf'],
    ['Retry loading image.png', '重试加载 image.png'],
    ['Retry updating Linear', '重试更新“Linear”'],
    ['Review setup for Linear', '检查“Linear”的设置'],
    ['Searching docs.github.com for "actions"', '正在 docs.github.com 中搜索“actions”'],
    ['Searched docs.github.com for "actions"', '已在 docs.github.com 中搜索“actions”'],
    ['Send in Slack', '在 Slack 中发送'],
    ['Share in Messages', '在 Messages 中分享'],
    ['Sign in to Linear', '登录 Linear'],
    ['Setup required to finish updating 2 plugins', '需要完成设置以完成 2 个插件的更新'],
    ['Setup required to finish updating Linear', '需要完成设置以完成“Linear”的更新'],
    ['Turn: 12.3k/4.5k $0.0123', '本轮：12.3k/4.5k $0.0123'],
    ['Tot: 80k/12k', '总计：80k/12k'],
    ['Turn ($0.0123)', '本轮（$0.0123）'],
    ['Subagent ($0.0050)', '子智能体（$0.0050）'],
    ['Grand Total ($0.0200)', '总计（$0.0200）'],
    ['Cumulative Total ($0.0173)', '累计总计（$0.0173）'],
    ['Unable to load image: decode error', '无法加载图片：decode error'],
    ['Unpair iPhone 16 (abc123)', '取消配对 iPhone 16 (abc123)'],
    ['Update all 3 plugins', '更新全部 3 个插件'],
    ['Updated 2 of 3, 1 failed: network error', '已更新 2 / 3 个，1 个失败：network error'],
    ['Updated 2 plugins; 1 paused to review changes', '已更新 2 个插件；1 个已暂停待审查更改'],
    ['Updated 1 plugin', '已更新 1 个插件'],
    ['Updated 2 sites. No cookies found for gitlab.com in Chrome.', '已更新 2 个网站；未在 Chrome 中找到 gitlab.com 的 Cookie。'],
    ["Updated 1 site; couldn't import jira.com.", '已更新 1 个网站；无法导入 jira.com。'],
    ['Updated 2 sites.', '已更新 2 个网站。'],
    ['Updated Linear; paused to review changes', '已更新“Linear”；已暂停待审查更改'],
    ['Updated Linear to 2.1.0', '已将“Linear”更新至 2.1.0'],
    ['Updated in Core Bundle', '已在组合包 Core Bundle 中更新'],
    ['Updated with Core Bundle', '已随组合包 Core Bundle 一同更新'],
    ['Using computer · Finder · Thinking (12s)…', '正在操控桌面 · Finder · 思考中 (12s)…'],
    ['Using computer · Thinking (5s)…', '正在操控桌面 · 思考中 (5s)…'],
    ['Using computer · Finder · Click Send (8s)', '正在操控桌面 · Finder · Click Send (8s)'],
    ['Using computer · Finder (4s)', '正在操控桌面 · Finder (4s)'],
    ['Using computer (9s)', '正在操控桌面 (9s)'],
    ["Your network's proxy blocked voice dictation. Ask your admin to allow connections to speech.googleapis.com.", '当前网络代理拦截了语音听写服务。请联系管理员放行至 speech.googleapis.com 的连接。'],
    ['Your network blocked voice dictation. Ask your admin to allow HTTP/2 to speech.googleapis.com and exempt it from TLS inspection.', '当前网络拦截了语音听写服务。请联系管理员放行至 speech.googleapis.com 的 HTTP/2 连接，并将其排除在 TLS 检查之外。'],
    ['Your network blocked voice dictation. Ask your admin to allow HTTP/2 to speech.googleapis.com.', '当前网络拦截了语音听写服务。请联系管理员放行至 speech.googleapis.com 的 HTTP/2 连接。'],
    ['Your network blocked voice dictation. Ask your admin to exempt speech.googleapis.com from TLS inspection.', '当前网络拦截了语音听写服务。请联系管理员将 speech.googleapis.com 排除在 TLS 检查之外。'],
    ['Zoom 150%, reset to fit', '缩放 150%，重置为适应窗口'],
    ["Google Chrome can't be controlled by Computer Use. Set up Browser Use in Browser Settings to handle web pages.", 'Google Chrome 无法由桌面操控控制。请在“浏览器设置”中配置浏览器操作以处理网页。'],
    ['iPhone 16 connected to this computer.', 'iPhone 16 已连接到此计算机。'],
    ['my-app (archived)', 'my-app（已归档）']
  ];

  const dynamicNodes = dynamicCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));

  // Container-scoped short words & scoped dynamic templates
  const customMcpEl = mkEl({ closestMatchers: ['[data-testid="custom-mcp-server-form"]'] });
  const mcpNodes = ['Name', 'Add', 'Value', 'Continue', 'Automatic'].map((v) => ({
    nodeType: 3,
    nodeValue: v,
    parentElement: customMcpEl
  }));

  const sidebarEl = mkEl({ closestMatchers: ['[data-testid="settings-sidebar"]'] });
  const sidebarNodes = ['Preferences', 'Agent', 'System', 'Voice', 'Import'].map((v) => ({
    nodeType: 3,
    nodeValue: v,
    parentElement: sidebarEl
  }));

  const modalVoiceH1 = { nodeType: 3, nodeValue: 'Voice', parentElement: mkEl({ tagName: 'H1', closestMatchers: ['.settings-modal-container'] }) };
  const modalVoiceSelect = { nodeType: 3, nodeValue: 'Voice', parentElement: mkEl({ tagName: 'SPAN', closestMatchers: ['.settings-modal-container'] }) };
  const modalLang = { nodeType: 3, nodeValue: 'Language', parentElement: mkEl({ closestMatchers: ['.settings-modal-container'] }) };
  const modalDictation = { nodeType: 3, nodeValue: 'Dictation', parentElement: mkEl({ closestMatchers: ['.settings-modal-container'] }) };

  const titleBarVoice = { nodeType: 3, nodeValue: 'Settings - Voice', parentElement: mkEl({ closestMatchers: ['[data-testid="settings-title-bar-text"]'] }) };
  const titleBarImport = { nodeType: 3, nodeValue: 'Settings - Import', parentElement: mkEl({ closestMatchers: ['[data-testid="settings-title-bar-text"]'] }) };

  const plugPopEl = mkEl({ closestMatchers: ['[data-testid="plugin-updates-popover"]'] });
  const plugRowEl = mkEl({ closestMatchers: ['[data-testid="plugin-updates-row"]'] });
  const plugNodes = [
    { nodeType: 3, nodeValue: 'Update', parentElement: plugPopEl },
    { nodeType: 3, nodeValue: 'Updated', parentElement: plugPopEl },
    { nodeType: 3, nodeValue: 'Added', parentElement: plugPopEl },
    { nodeType: 3, nodeValue: 'Removed', parentElement: plugPopEl },
    { nodeType: 3, nodeValue: 'In Core Bundle', parentElement: plugRowEl },
    { nodeType: 3, nodeValue: 'Adds Linear · Removes Jira', parentElement: plugRowEl },
    { nodeType: 3, nodeValue: 'Update Linear', parentElement: plugRowEl },
    { nodeType: 3, nodeValue: 'Updating Linear', parentElement: plugRowEl }
  ];

  const cuCardEl = mkEl({ closestMatchers: ['[data-testid="computer-confirmation-card"]'] });
  const cuNodes = ['In', 'Control', 'Send', 'Purchase'].map((v) => ({ nodeType: 3, nodeValue: v, parentElement: cuCardEl }));

  const uploadEl = mkEl({ closestMatchers: ['[data-testid="permission-upload-details"]'] });
  const uploadNodes = ['File', 'To'].map((v) => ({ nodeType: 3, nodeValue: v, parentElement: uploadEl }));

  const cautionEl = mkEl({ closestMatchers: ['[data-testid="plugin-source-caution-modal"]'] });
  const cautionNodes = ['Enable', 'Continue'].map((v) => ({ nodeType: 3, nodeValue: v, parentElement: cautionEl }));

  const autoCardEl = mkEl({ closestMatchers: ['[data-testid="chat-automation-card-enable"]'] });
  const autoNodes = [
    { nodeType: 3, nodeValue: 'Enable', parentElement: autoCardEl },
    { nodeType: 3, nodeValue: 'Enable Daily Digest', parentElement: autoCardEl }
  ];

  const rcRowEl = mkEl({ closestMatchers: ['[data-testid^="rc-device-row-"]'] });
  const rcUnpairNode = { nodeType: 3, nodeValue: 'Unpair', parentElement: rcRowEl };
  const zoomNode = { nodeType: 3, nodeValue: 'Zoom', parentElement: mkEl({ closestMatchers: ['[data-testid="zoomable-media-viewport"]'] }) };
  const desktopNode = { nodeType: 3, nodeValue: 'Desktop', parentElement: mkEl({ closestMatchers: ['[data-testid="computer-subagent-app-group"]'] }) };
  const tabEl = mkEl({ closestMatchers: ['[data-testid="computer-live-window-tab"]'] });
  const tabNodes = [
    { nodeType: 3, nodeValue: 'Dismiss Finder', parentElement: tabEl },
    { nodeType: 3, nodeValue: 'Finder, live', parentElement: tabEl },
    { nodeType: 3, nodeValue: 'Finder, completed', parentElement: tabEl }
  ];
  const signerNode = { nodeType: 3, nodeValue: 'Signed by Apple Inc.', parentElement: mkEl({ closestMatchers: ['[data-testid="computer-app-policy-signer"]'] }) };

  const costPopEl = mkEl({
    closestMatchers: ['[role="dialog"]'],
    textContent: 'Turn ($0.01) Input: Cache: Pricing is based on public API pricing'
  });
  const costNodes = ['Input:', 'Cache:', 'Output:', 'Thinking:', 'Generations:', 'Turn', 'Subagent'].map((v) => ({
    nodeType: 3,
    nodeValue: v,
    parentElement: costPopEl
  }));

  const goToEl = mkEl({ parentElement: { textContent: 'Go to Workspace > Restore to Snapshot in the top menu.' } });
  const goToNode = { nodeType: 3, nodeValue: 'Go to', parentElement: goToEl };

  const preservedInputs = [
    'Preferences', 'Agent', 'System', 'Import', 'Language', 'Dictation',
    'Update', 'Updated', 'Added', 'Removed', 'In', 'Control', 'Send', 'Purchase',
    'File', 'To', 'Enable', 'Continue', 'Automatic', 'Unpair', 'Zoom', 'Desktop',
    'Turn', 'Subagent', 'Input:', 'Output:', 'Cache:', 'Go to', 'OAuth',
    'Update README', 'In Core Bundle', 'Enable debug', 'Dismiss warning', 'Signed by me',
    'Sign in to your account to continue.'
  ];
  const preservedNodes = preservedInputs.map((v) => ({ nodeType: 3, nodeValue: v, parentElement: mkEl() }));

  const h = runI18nHarness({
    nodes: [
      ...dynamicNodes,
      ...mcpNodes,
      ...sidebarNodes,
      modalVoiceH1,
      modalVoiceSelect,
      modalLang,
      modalDictation,
      titleBarVoice,
      titleBarImport,
      ...plugNodes,
      ...cuNodes,
      ...uploadNodes,
      ...cautionNodes,
      ...autoNodes,
      rcUnpairNode,
      zoomNode,
      desktopNode,
      ...tabNodes,
      signerNode,
      ...costNodes,
      goToNode,
      ...preservedNodes
    ]
  });
  try {
    for (let i = 0; i < dynamicCases.length; i++) {
      assert.equal(
        dynamicNodes[i].nodeValue,
        dynamicCases[i][1],
        `2.42.0 dynamic mismatch for ${JSON.stringify(dynamicCases[i][0])}`
      );
    }
    assert.deepEqual(mcpNodes.map((n) => n.nodeValue), ['名称', '添加', '值', '继续', '自动']);
    assert.deepEqual(sidebarNodes.map((n) => n.nodeValue), ['偏好设置', '智能体', '系统', '语音', '导入']);
    assert.equal(modalVoiceH1.nodeValue, '语音');
    assert.equal(modalVoiceSelect.nodeValue, '音色');
    assert.equal(modalLang.nodeValue, '语言');
    assert.equal(modalDictation.nodeValue, '语音听写');
    assert.equal(titleBarVoice.nodeValue, '系统设置 - 语音');
    assert.equal(titleBarImport.nodeValue, '系统设置 - 导入');
    assert.deepEqual(plugNodes.map((n) => n.nodeValue), [
      '更新', '已更新', '已添加', '已移除', '包含于 Core Bundle', '添加 Linear · 移除 Jira', '更新“Linear”', '正在更新“Linear”'
    ]);
    assert.deepEqual(cuNodes.map((n) => n.nodeValue), ['位于', '控件', '发送', '购买']);
    assert.deepEqual(uploadNodes.map((n) => n.nodeValue), ['文件', '目标']);
    assert.deepEqual(cautionNodes.map((n) => n.nodeValue), ['启用', '继续']);
    assert.deepEqual(autoNodes.map((n) => n.nodeValue), ['启用', '启用 Daily Digest']);
    assert.equal(rcUnpairNode.nodeValue, '取消配对');
    assert.equal(zoomNode.nodeValue, '缩放');
    assert.equal(desktopNode.nodeValue, '桌面');
    assert.deepEqual(tabNodes.map((n) => n.nodeValue), ['关闭 Finder', 'Finder，运行中', 'Finder，已完成']);
    assert.equal(signerNode.nodeValue, '签名机构：Apple Inc.');
    assert.deepEqual(costNodes.map((n) => n.nodeValue), ['输入：', '缓存：', '输出：', '思考：', '生成次数：', '本轮', '子智能体']);
    assert.equal(goToNode.nodeValue, '前往');

    for (let i = 0; i < preservedInputs.length; i++) {
      assert.equal(
        preservedNodes[i].nodeValue,
        preservedInputs[i],
        `Unscoped 2.42.0 text must stay untranslated: ${preservedInputs[i]}`
      );
    }
  } finally {
    h.cleanup();
  }
});

test('Antigravity 2.43.0: localizes permission-trigger-command, Devices & Memory settings, custom marketplaces, split-send, quota limits & media controls while scoping short words safely', () => {
  const dynamicCases = [
    ['3 running', '3 项运行中'],
    ['2 selected', '已选择 2 项'],
    ['15 minutes', '15 分钟'],
    ['2 hours', '2 小时'],
    ['2 days, 3 hours', '2 天 3 小时'],
    ['1 hour, 15 minutes', '1 小时 15 分钟'],
    ['3 comments on plan.md. Open', '针对“plan.md”的 3 条评论，点击打开'],
    ['Comment on plan.md', '针对“plan.md”的评论'],
    ['Comment on plan', '评论计划'],
    ['12 plugins · Synced 5m ago', '12 个插件 · 上次同步：5 分钟前'],
    ['12 plugins · Maintained by Google', '12 个插件 · 由 Google 维护'],
    ['Not synced yet · Maintained by Acme', '尚未同步 · 由 Acme 维护'],
    ['Synced · Maintained by Acme', '已同步 · 由 Acme 维护'],
    ['Acme Store has not synced yet. Its plugins show up here once it has.', 'Acme Store 尚未同步，同步后其中的插件会显示在此处。'],
    ['Mac Studio permissions are unavailable', '“Mac Studio”的权限不可用'],
    ['Agent note (unverified): looks good', '智能体备注（未验证）：looks good'],
    ['Allowed host "api.example.com" must be an exact DNS hostname (for example, api.example.com).', '允许的主机“api.example.com”必须是确切的 DNS 主机名（例如 api.example.com）。'],
    ['Audio: "demo clip"', '音频：“demo clip”'],
    ['Video: "demo clip"', '视频：“demo clip”'],
    ['Image: "demo clip"', '图片：“demo clip”'],
    ['Authorize in Slack', '在 Slack 中授权'],
    ['Available to your cloud conversations as My MacBook', '可供您的云端对话使用（显示为“My MacBook”）'],
    ['Billing is not enabled for your organization. Please ask your administrator to review billing in the Gemini Admin Console at https://admin.google.com.', '您所在组织尚未启用结算功能，请联系管理员前往 Gemini 管理控制台（https://admin.google.com）检查结算设置。'],
    ['Change permissions on Mac Studio', '在“Mac Studio”上更改权限'],
    ['Chat sessions (4)', '聊天会话（4）'],
    ['Commands (3)', '命令（3）'],
    ['MCP servers (2)', 'MCP 服务器（2）'],
    ['Plugins (8)', '插件（8）'],
    ['Prompts (5)', '提示词（5）'],
    ['Rules (6)', '规则（6）'],
    ['Skills (7)', '技能（7）'],
    ['Subagents (2)', '子智能体（2）'],
    ['Tools & setup (10)', '工具与配置（10）'],
    ["Choose what to bring over from Cursor. Your existing setup won't be affected.", '请选择要从 Cursor 导入的内容，您现有的配置不会受到影响。'],
    ['Click to load audio from example.com', '点击从 example.com 加载音频'],
    ['Click to load video from example.com', '点击从 example.com 加载视频'],
    ['Click to load from example.com', '点击从 example.com 加载'],
    ['Could not add marketplace: 404', '无法添加插件市场：404'],
    ['Detected setup that can be added to Antigravity', '检测到可添加到 Antigravity 的配置'],
    ['Display language was automatically set to English based on your system settings.', '已根据您的系统设置将显示语言自动设为“English”。'],
    ['Environment: env-123', '环境：env-123'],
    ['Import from Cursor', '从 Cursor 导入'],
    ['Imported 3 items.', '已导入 3 项内容。'],
    ['Loaded image from example.com', '已从 example.com 加载图片'],
    ['Loaded video from example.com', '已从 example.com 加载视频'],
    ['Loaded audio from example.com', '已从 example.com 加载音频'],
    ['Loading Mac Studio permissions…', '正在加载“Mac Studio”的权限…'],
    ['Marketplace: Acme Store', '插件市场：Acme Store'],
    ['Models within this group: Gemini Neon, Gemini Carbon', '此分组中的模型：Gemini Neon, Gemini Carbon'],
    ['New Cloud Workspace', '新建云端工作区'],
    ['New Remote Workspace', '新建远程工作区'],
    ['Open https://example.com?\n\nTerminal hyperlinks can point to a different address than the displayed text.', '要打开 https://example.com 吗？\n\n终端超链接可能会指向与显示文本不同的地址。'],
    ['Permanently delete demo-repo.', '永久删除“demo-repo”。'],
    ['Playback speed 1.5x', '播放速度 1.5x'],
    ['Point at a marketplace.json on any HTTPS server, or at a git remote that contains one.', '指定任意 HTTPS 服务器上的 marketplace.json 文件，或包含该文件的 Git 远程仓库。'],
    ['Run of "Daily Sync" failed.', '“Daily Sync”运行失败。'],
    ['Select workspace, current: My MacBook (Remote)', '选择工作区，当前：My MacBook（远程）'],
    ['Select workspace, current: My MacBook', '选择工作区，当前：My MacBook'],
    ['Stop all 3 items', '停止全部 3 项'],
    ['Subagent: Researcher', '子智能体：Researcher'],
    ['Synced 5m ago', '上次同步：5 分钟前'],
    ['This workspace is managed by the Daily Sync automation and can only be deleted by deleting that automation.', '此工作区由自动化任务“Daily Sync”管理，只能通过删除该自动化任务来删除。'],
    ['This project is managed by the Daily Sync automation and can only be deleted by deleting that automation.', '此项目由自动化任务“Daily Sync”管理，只能通过删除该自动化任务来删除。'],
    ['Up to 100 characters (for example, Dutch (Nederlands) or concise Formal Japanese).', '最多 100 个字符（例如，荷兰语 (Nederlands) 或简洁的正式日语）。'],
    ['View 1 comment', '查看 1 条评论'],
    ['View all 5 comments', '查看全部 5 条评论'],
    ['Wildcard host "*.example.com" is not supported. Enter exact DNS hostnames (for example, api.example.com).', '不支持通配符主机“*.example.com”。请输入确切的 DNS 主机名（例如 api.example.com）。'],
    ['Your daily limit refreshes in less than a minute.', '您的每日限额将在 不到 1 分钟后刷新。'],
    ['You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh in 2 days, 3 hours.', '您已达到每周限额，当前不适用 5 小时限额。您的每周限额将在 2 天 3 小时后完全刷新。'],
    ['You have hit your 5-hour limit, so the weekly limit does not currently apply. Your 5-hour limit will refresh in 1 hour, 15 minutes.', '您已达到 5 小时限额，当前不适用每周限额。您的 5 小时限额将在 1 小时 15 分钟后刷新。'],
    ['You have hit your weekly limit, it refreshes in 2 days. If on a supported paid plan, you can use AI credits in the interim or upgrade to a higher tier.', '您已达到每周限额，将在 2 天后刷新。若使用受支持的付费方案，期间可使用 AI 点数或升级至更高级别方案。'],
    ['You have hit your 5-hour limit, it will refresh in 30 minutes. Contact your administrator for pay-as-you-go overages.', '您已达到 5 小时限额，将在 30 分钟后刷新。如需随用随付超额用量，请联系管理员。']
  ];

  const dynamicNodes = dynamicCases.map(([input]) => ({ nodeType: 3, nodeValue: input, parentElement: mkEl() }));

  // Container-scoped short words & 2.43.0 scoped dynamic rules
  const permTrigEl = mkEl({ closestMatchers: ['[data-testid="permission-trigger-command"]'] });
  const permTrigSplit = { nodeType: 3, nodeValue: 'Command: ', parentElement: permTrigEl };
  const permTrigFull = { nodeType: 3, nodeValue: 'Command: npm test', parentElement: permTrigEl };
  const inlinePermDetails = { nodeType: 3, nodeValue: 'Details', parentElement: mkEl({ closestMatchers: ['[data-testid="inline-permission-card"]'] }) };

  const sidebarDevices = { nodeType: 3, nodeValue: 'Devices', parentElement: mkEl({ closestMatchers: ['[data-testid="settings-sidebar"]'] }) };
  const titleBarDevices = { nodeType: 3, nodeValue: 'Settings - Devices', parentElement: mkEl({ closestMatchers: ['[data-testid="settings-title-bar-text"]'] }) };
  const modalDevicesH1 = { nodeType: 3, nodeValue: 'Devices', parentElement: mkEl({ tagName: 'H1', closestMatchers: ['.settings-modal-container'] }) };
  const memToggle = { nodeType: 3, nodeValue: 'Memory', parentElement: mkEl({ closestMatchers: ['[data-testid="settings-memory-toggle-row"]'] }) };
  const memManage = { nodeType: 3, nodeValue: 'Manage', parentElement: mkEl({ closestMatchers: ['[data-testid="settings-memory-manage-button"]'] }) };
  const respLang = { nodeType: 3, nodeValue: 'Language', parentElement: mkEl({ closestMatchers: ['[data-testid="response-language-section"]'] }) };
  const subagentGroup = { nodeType: 3, nodeValue: 'subagent', parentElement: mkEl({ closestMatchers: ['[data-testid="running-subagent-group"]'] }) };

  const badgeRowEl = mkEl({ closestMatchers: ['[data-testid="sidebar-notification-badge-color-setting-row"]'] });
  const badgeNodes = ['Amber', 'Red', 'Subtle'].map((v) => ({ nodeType: 3, nodeValue: v, parentElement: badgeRowEl }));

  const bridgeStatus = { nodeType: 3, nodeValue: 'Disconnected', parentElement: mkEl({ closestMatchers: ['[data-testid="local-machine-bridge-status-text"]'] }) };
  const butterRevert = { nodeType: 3, nodeValue: 'Revert', parentElement: mkEl({ closestMatchers: ['[data-testid="auto-locale-butter-bar-revert"]'] }) };
  const cuAuth = { nodeType: 3, nodeValue: 'Authorize', parentElement: mkEl({ closestMatchers: ['[data-testid="computer-confirmation-card"]'] }) };

  const autoCardEl = mkEl({ closestMatchers: ['[data-testid="chat-automation-card-enabled"]'] });
  const autoEnabledNodes = [
    { nodeType: 3, nodeValue: 'Enabled', parentElement: autoCardEl },
    { nodeType: 3, nodeValue: 'Daily Sync enabled', parentElement: autoCardEl }
  ];

  const modelPanelEl = mkEl({ closestMatchers: ['[data-testid="model-selector-panel"]'] });
  const modelTagNodes = ['Deprecated', 'Experimental', 'Unavailable', 'Enterprise', 'Policy'].map((v) => ({
    nodeType: 3,
    nodeValue: v,
    parentElement: modelPanelEl
  }));

  const mktRowEl = mkEl({ closestMatchers: ['[data-testid^="manage-marketplace-row"]'] });
  const mktNodes = [
    { nodeType: 3, nodeValue: 'Synced', parentElement: mktRowEl },
    { nodeType: 3, nodeValue: 'Remove', parentElement: mktRowEl },
    { nodeType: 3, nodeValue: 'Remove Acme', parentElement: mktRowEl }
  ];

  const audioTime = { nodeType: 3, nodeValue: '0:12 of 1:45', parentElement: mkEl({ closestMatchers: ['[data-testid="inline-audio-time"]'] }) };
  const liveEl = mkEl({ closestMatchers: ['[aria-live]'] });
  const liveNodes = [
    { nodeType: 3, nodeValue: 'Memory settings loaded', parentElement: liveEl },
    { nodeType: 3, nodeValue: 'Memory failed to load', parentElement: liveEl },
    { nodeType: 3, nodeValue: 'Loading Memory', parentElement: liveEl }
  ];

  const permMenuEl = mkEl({ closestMatchers: ['[data-testid="permissions-menu"]'] });
  const machNodes = [
    { nodeType: 3, nodeValue: 'Mac Studio setting', parentElement: permMenuEl },
    { nodeType: 3, nodeValue: 'Mac Studio Permissions', parentElement: permMenuEl }
  ];

  const delDlgEl = mkEl({
    closestMatchers: ['[role="dialog"]'],
    textContent: 'Permanently delete this workspace including 2 active conversations.'
  });
  const delNodes = ['Permanently delete', 'this workspace', 'this project', 'including'].map((v) => ({
    nodeType: 3,
    nodeValue: v,
    parentElement: delDlgEl
  }));

  const preservedInputs = [
    'Extra High', 'New', 'Ctrl', 'Shift', 'Alt', 'Esc', 'Beta',
    'Devices', 'Memory', 'subagent', 'Enabled', 'Amber', 'Red', 'Subtle',
    'Disconnected', 'Revert', 'Authorize', 'Deprecated', 'Experimental',
    'Unavailable', 'Enterprise', 'Policy', 'Synced', 'Remove',
    'Remove Acme', 'Daily Sync enabled', '0:12 of 1:45', 'Server stopped',
    'Mac Studio setting', 'Mac Studio Permissions', 'Command: npm test'
  ];
  const preservedNodes = preservedInputs.map((v) => ({ nodeType: 3, nodeValue: v, parentElement: mkEl() }));

  const h = runI18nHarness({
    nodes: [
      ...dynamicNodes,
      permTrigSplit,
      permTrigFull,
      inlinePermDetails,
      sidebarDevices,
      titleBarDevices,
      modalDevicesH1,
      memToggle,
      memManage,
      respLang,
      subagentGroup,
      ...badgeNodes,
      bridgeStatus,
      butterRevert,
      cuAuth,
      ...autoEnabledNodes,
      ...modelTagNodes,
      ...mktNodes,
      audioTime,
      ...liveNodes,
      ...machNodes,
      ...delNodes,
      ...preservedNodes
    ]
  });
  try {
    for (let i = 0; i < dynamicCases.length; i++) {
      assert.equal(
        dynamicNodes[i].nodeValue,
        dynamicCases[i][1],
        `2.43.0 dynamic mismatch for ${JSON.stringify(dynamicCases[i][0])}`
      );
    }
    assert.equal(permTrigSplit.nodeValue, '命令： ');
    assert.equal(permTrigFull.nodeValue, '命令：npm test');
    assert.equal(inlinePermDetails.nodeValue, '详情');
    assert.equal(sidebarDevices.nodeValue, '设备');
    assert.equal(titleBarDevices.nodeValue, '系统设置 - 设备');
    assert.equal(modalDevicesH1.nodeValue, '设备');
    assert.equal(memToggle.nodeValue, '记忆');
    assert.equal(memManage.nodeValue, '管理');
    assert.equal(respLang.nodeValue, '语言');
    assert.equal(subagentGroup.nodeValue, '子智能体');
    assert.deepEqual(badgeNodes.map((n) => n.nodeValue), ['琥珀色', '红色', '柔和']);
    assert.equal(bridgeStatus.nodeValue, '已断开连接');
    assert.equal(butterRevert.nodeValue, '还原');
    assert.equal(cuAuth.nodeValue, '授权');
    assert.deepEqual(autoEnabledNodes.map((n) => n.nodeValue), ['已启用', '“Daily Sync”已启用']);
    assert.deepEqual(modelTagNodes.map((n) => n.nodeValue), ['已弃用', '实验性', '不可用', '企业', '策略']);
    assert.deepEqual(mktNodes.map((n) => n.nodeValue), ['已同步', '移除', '移除 Acme']);
    assert.equal(audioTime.nodeValue, '已播放 0:12，共 1:45');
    assert.deepEqual(liveNodes.map((n) => n.nodeValue), ['“Memory”设置已加载', '“Memory”加载失败', '正在加载“Memory”']);
    assert.deepEqual(machNodes.map((n) => n.nodeValue), ['“Mac Studio”的设置', '“Mac Studio”的权限']);
    assert.deepEqual(delNodes.map((n) => n.nodeValue), ['永久删除', '此工作区', '此项目', '及']);

    for (let i = 0; i < preservedInputs.length; i++) {
      assert.equal(
        preservedNodes[i].nodeValue,
        preservedInputs[i],
        `Unscoped 2.43.0 text must stay untranslated: ${preservedInputs[i]}`
      );
    }
  } finally {
    h.cleanup();
  }
});

test('2.43.1 official zh-CN auto-yields main-window DOM i18n with zero overhead while retaining Swarm, overrides, and scoped effort labels', () => {
  // 1. Official zh-CN main window without user overrides: zero TreeWalker, zero MutationObserver, unpatched Array.prototype.map
  const mainNode = { nodeType: 3, nodeValue: 'Settings', parentElement: mkEl() };
  const hYield = runI18nHarness({ nodes: [mainNode], uiLanguage: 'zh-CN', hasUserI18nOverride: false });
  try {
    assert.equal(mainNode.nodeValue, 'Settings');
    assert.equal(hYield.getTreeWalkerCalls(), 0);
    assert.equal(hYield.getObserveCalls(), 0);
    assert.equal(hYield.sandbox.__ag_i18n_observer ?? null, null);
    assert.equal(hYield.sandbox.__ag_i18n_dom_active, false);
    assert.equal(vm.runInContext('Boolean(Array.prototype.map.__agPatchedArrayMap)', hYield.sandbox), false);
  } finally {
    hYield.cleanup();
  }

  // 1b. Same zero-overhead yield when injected before document.body exists (across DOMContentLoaded)
  const lateNode = { nodeType: 3, nodeValue: 'Settings', parentElement: mkEl() };
  const hLate = runI18nHarness({
    nodes: [lateNode],
    uiLanguage: 'zh-CN',
    hasUserI18nOverride: false,
    bodyInitiallyNull: true
  });
  try {
    hLate.fakeDoc.body = hLate.bodyEl;
    for (const fn of hLate.winListeners.get('DOMContentLoaded') || []) fn();
    assert.equal(lateNode.nodeValue, 'Settings');
    assert.equal(hLate.getTreeWalkerCalls(), 0);
    assert.equal(hLate.getObserveCalls(), 0);
  } finally {
    hLate.cleanup();
  }

  // 2. Swarm plugin iframe still activates DOM localization under official zh-CN
  const swarmNode = { nodeType: 3, nodeValue: 'Settings', parentElement: mkEl() };
  const hSwarm = runI18nHarness({
    nodes: [swarmNode],
    uiLanguage: 'zh-CN',
    swarmFrame: true,
    hasUserI18nOverride: false
  });
  try {
    assert.equal(swarmNode.nodeValue, '系统设置');
    assert.equal(hSwarm.getObserveCalls(), 1);
    assert.equal(hSwarm.sandbox.__ag_i18n_dom_active, true);
  } finally {
    hSwarm.cleanup();
  }

  // 3. Main window with real user override activates DOM i18n, and hot-reloading back to no override restores DOM
  const ovNode = { nodeType: 3, nodeValue: 'Settings', parentElement: mkEl() };
  const hOv = runI18nHarness({
    nodes: [ovNode],
    uiLanguage: 'zh-CN',
    hasUserI18nOverride: true
  });
  try {
    assert.equal(ovNode.nodeValue, '系统设置');
    assert.equal(hOv.getObserveCalls(), 1);
    assert.equal(hOv.sandbox.__ag_i18n_dom_active, true);

    hOv.reinject({ version: '1.6.5-yield-back', hasUserI18nOverride: false });
    assert.equal(ovNode.nodeValue, 'Settings');
    assert.equal(hOv.sandbox.__ag_i18n_observer, null);
    assert.equal(hOv.sandbox.__ag_i18n_dom_active, false);
    assert.equal(vm.runInContext('Boolean(Array.prototype.map.__agPatchedArrayMap)', hOv.sandbox), false);
  } finally {
    hOv.cleanup();
  }

  // 4. Scoped model-selector-* containers translate official effort tiers; bare words outside remain English
  const selectorEl = mkEl({ closestMatchers: ['[data-testid="model-selector-panel"]'] });
  const triggerEl = mkEl({ closestMatchers: ['[data-testid="model-selector-trigger"]'] });
  const scopedCases = [
    ['Minimal', '最低', selectorEl],
    ['Low', '低', selectorEl],
    ['Medium', '中', triggerEl],
    ['High', '高', selectorEl],
    ['Extra', '极高', selectorEl],
    ['Extra High', '极高', triggerEl],
    ['XHigh', '极高', selectorEl],
    ['Max', '最大', selectorEl],
    ['Thinking effort', '思考力度', selectorEl]
  ];
  const bareWords = ['Minimal', 'Low', 'Medium', 'High', 'Extra', 'Extra High', 'XHigh', 'Max'];
  const scopedNodes = scopedCases.map(([v, , el]) => ({ nodeType: 3, nodeValue: v, parentElement: el }));
  const bareNodes = bareWords.map((v) => ({ nodeType: 3, nodeValue: v, parentElement: mkEl() }));
  const hScoped = runI18nHarness({ nodes: [...scopedNodes, ...bareNodes] });
  try {
    for (let i = 0; i < scopedCases.length; i++) {
      assert.equal(scopedNodes[i].nodeValue, scopedCases[i][1], `Scoped effort mismatch for ${scopedCases[i][0]}`);
    }
    for (let i = 0; i < bareWords.length; i++) {
      assert.equal(bareNodes[i].nodeValue, bareWords[i], `Bare effort word outside model-selector must stay English: ${bareWords[i]}`);
    }
  } finally {
    hScoped.cleanup();
  }

  // 5. paths.mjs createBundleController ignores legacy identity overrides and flags genuine overrides
  const tmpUserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-i18n-override-'));
  try {
    const hasOverrideFlag = (expected) => {
      const ctrl = createBundleController({ userDir: tmpUserDir, safeMode: false });
      ctrl.rebuildBundleIfNeeded(true);
      const { cachedInjectScript } = ctrl.getState();
      return (
        cachedInjectScript.includes(`"hasUserI18nOverride":${expected}`) &&
        !cachedInjectScript.includes(`"hasUserI18nOverride":${!expected}`)
      );
    };

    // Empty override -> false
    fs.writeFileSync(path.join(tmpUserDir, 'i18n.override.json'), JSON.stringify({ _comment: 'empty' }));
    assert.equal(hasOverrideFlag(false), true);

    // Legacy identity-only template -> false
    fs.writeFileSync(
      path.join(tmpUserDir, 'i18n.override.json'),
      JSON.stringify({ Minimal: 'Minimal', Low: 'Low', Medium: 'Medium', High: 'High', XHigh: 'XHigh', Max: 'Max' })
    );
    assert.equal(hasOverrideFlag(false), true);

    // Custom translation -> true
    fs.writeFileSync(path.join(tmpUserDir, 'i18n.override.json'), JSON.stringify({ 'Custom Label': '自定义标签' }));
    assert.equal(hasOverrideFlag(true), true);

    // Explicit override of existing core/i18n.json entry back to English -> true
    fs.writeFileSync(path.join(tmpUserDir, 'i18n.override.json'), JSON.stringify({ Settings: 'Settings' }));
    assert.equal(hasOverrideFlag(true), true);
  } finally {
    fs.rmSync(tmpUserDir, { recursive: true, force: true });
  }
});
