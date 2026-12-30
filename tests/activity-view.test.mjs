/**
 * tests/activity-view.test.mjs — Activity View Data Layer, Priority/Recent Grouping, Shortcut, Config & Runtime Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  stripMarkdownToPreview,
  extractAssistantTextFromStepPayload,
  extractLatestMessagePreviewFromDb,
  createActivityPreviewReader
} from '../core/daemon/activity-previews.mjs';
import { createCdpManager } from '../core/daemon/cdp-bridge.mjs';
import { sanitizeConfigPatch, normalizeActivityViewConfig, createBundleController } from '../core/daemon/paths.mjs';
import { loadActivityPureHelpers, createActivityViewHarness } from './helpers/activity-dom-harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function encodeVarint(num) {
  const bytes = [];
  let v = num >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNum, payloadBuf) {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(payloadBuf.length);
  return Buffer.concat([tag, len, payloadBuf]);
}

function makePlannerStepPayload({ response = '', modifiedResponse = '', thought = '' } = {}) {
  const inner = [];
  if (response) inner.push(encodeLengthDelimited(1, Buffer.from(response, 'utf8')));
  if (thought) inner.push(encodeLengthDelimited(3, Buffer.from(thought, 'utf8')));
  if (modifiedResponse) inner.push(encodeLengthDelimited(8, Buffer.from(modifiedResponse, 'utf8')));
  return encodeLengthDelimited(20, Buffer.concat(inner));
}



test('stripMarkdownToPreview cleans markdown formatting while preserving identifiers and CJK', () => {
  const md = [
    '### 一、清理结果总览',
    '',
    '- 已完成 `/nfs100/caixiang/claude_code` 下所有 **H3 / Flex** 清理，详情见 [report.md](file:///tmp/report.md)。',
    '```bash',
    'rm -rf /tmp/unused',
    '```',
    '> 下一步建议验证 `claude_code` 工作区。'
  ].join('\n');
  const out = stripMarkdownToPreview(md, 200);
  assert.ok(out.includes('一、清理结果总览'));
  assert.ok(out.includes('claude_code'), 'snake_case identifier underscores must be preserved');
  assert.ok(out.includes('report.md'));
  assert.ok(!out.includes('file:///tmp/report.md'), 'markdown link URLs should be stripped');
  assert.ok(!out.includes('**'), 'bold markers should be stripped');
  assert.ok(!out.includes('```'), 'fenced code blocks should be omitted when prose exists');

  // Code-only reply falls back to showing inner code snippet
  const codeOnly = '```js\nconsole.log("hello world");\n```';
  assert.equal(stripMarkdownToPreview(codeOnly, 100), 'console.log("hello world");');

  // Truncation with ellipsis
  const longText = '测试字符'.repeat(80);
  const clipped = stripMarkdownToPreview(longText, 20);
  assert.equal(Array.from(clipped).length, 21);
  assert.ok(clipped.endsWith('…'));

  assert.equal(stripMarkdownToPreview('   \n\t  '), '');
});

test('extractAssistantTextFromStepPayload prefers field 8 over field 1 and ignores thinking field 3', () => {
  const thoughtOnly = makePlannerStepPayload({ thought: 'internal chain of thought only' });
  assert.equal(extractAssistantTextFromStepPayload(thoughtOnly), '');

  const both = makePlannerStepPayload({
    response: 'raw response text',
    modifiedResponse: 'final modified text',
    thought: 'secret thinking'
  });
  assert.equal(extractAssistantTextFromStepPayload(both), 'final modified text');

  const responseOnly = makePlannerStepPayload({ response: 'plain response text' });
  assert.equal(extractAssistantTextFromStepPayload(responseOnly), 'plain response text');

  assert.equal(extractAssistantTextFromStepPayload(Buffer.alloc(0)), '');
  assert.equal(extractAssistantTextFromStepPayload(null), '');
});

test('extractLatestMessagePreviewFromDb and createActivityPreviewReader read real SQLite DBs with caching and UUID validation', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-av-preview-'));
  const cid1 = '11111111-2222-3333-4444-555555555555';
  const cid2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  try {
    const db1Path = path.join(tmpDir, `${cid1}.db`);
    const db1 = new DatabaseSync(db1Path);
    db1.exec(
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB);'
    );
    const ins = db1.prepare(
      'INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)'
    );
    ins.run(0, 14, 3, null, Buffer.from('user prompt'));
    ins.run(1, 15, 3, null, makePlannerStepPayload({ modifiedResponse: 'Latest **assistant** answer in `claude_code`.' }));
    // Later step 2 is a thought/tool-only planner step; extractor must walk back to step 1!
    ins.run(2, 15, 3, null, makePlannerStepPayload({ thought: 'calling a tool...' }));
    // Step 3 is a real terminal error step
    ins.run(3, 17, 7, Buffer.from('Upstream model timeout'), null);

    const direct = extractLatestMessagePreviewFromDb(db1);
    assert.equal(direct.text, 'Latest assistant answer in claude_code.');
    assert.equal(direct.hasError, true);
    db1.close();

    // DB2 ends with user cancellation -> hasError must stay false and empty assistant text triggers fallback
    const db2Path = path.join(tmpDir, `${cid2}.db`);
    const db2 = new DatabaseSync(db2Path);
    db2.exec(
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB);'
    );
    db2
      .prepare('INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)')
      .run(0, 17, 7, Buffer.from('Request cancelled by user'), null);
    db2.close();

    const reader = createActivityPreviewReader({ getDatabaseSync: () => DatabaseSync });
    const batch = reader.getActivityPreviews(
      [cid1, cid2, '../etc/passwd', 'not-a-uuid', '99999999-9999-9999-9999-999999999999'],
      tmpDir
    );
    assert.equal(batch.ok, true);
    assert.equal(batch.previews[cid1].text, 'Latest assistant answer in claude_code.');
    assert.equal(batch.previews[cid1].hasError, true);
    assert.equal(batch.previews[cid2].text, '');
    assert.equal(batch.previews[cid2].hasError, false);
    assert.equal(batch.previews['../etc/passwd'], undefined, 'non-UUID path traversal must be rejected');
    assert.equal(batch.previews['99999999-9999-9999-9999-999999999999'].text, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Activity view pure helpers enforce Codex 4-tier priority sorting, 7-day grouping, held-read clearing, and macOS Opt+Cmd+U dead-key shortcut', () => {
  const h = loadActivityPureHelpers();

  // Shortcut matching (including macOS dead-key ¨ for Option+U)
  assert.equal(h.isToggleActivityShortcut({ metaKey: true, altKey: true, ctrlKey: false, shiftKey: false, code: 'KeyU', key: '¨' }, 'darwin'), true);
  assert.equal(h.isToggleActivityShortcut({ metaKey: true, altKey: true, ctrlKey: false, shiftKey: false, code: 'KeyU', key: 'u' }, 'MacIntel'), true);
  assert.equal(h.isToggleActivityShortcut({ metaKey: true, altKey: true, ctrlKey: false, shiftKey: true, code: 'KeyU', key: 'u' }, 'darwin'), false);
  assert.equal(h.isToggleActivityShortcut({ metaKey: false, altKey: true, ctrlKey: true, shiftKey: false, code: 'KeyU', key: 'u' }, 'darwin'), false);
  assert.equal(h.isToggleActivityShortcut({ metaKey: false, altKey: true, ctrlKey: true, shiftKey: false, code: 'KeyU', key: 'u' }, 'win32'), true);
  assert.equal(h.isToggleActivityShortcut({ metaKey: true, altKey: true, ctrlKey: false, shiftKey: false, code: 'KeyU', key: 'u' }, 'linux'), false);

  // Timestamp parsing
  assert.equal(h.parseActivityTimestampMs({ seconds: '1795710868', nanos: 250000000 }), 1795710868250);
  assert.equal(h.parseActivityTimestampMs({ seconds: 1795710868n, nanos: 0 }), 1795710868000);
  assert.equal(h.parseActivityTimestampMs(1795710868), 1795710868000);
  assert.equal(h.parseActivityTimestampMs(null), 0);

  // Workspace label resolution
  assert.equal(
    h.extractActivityWorkspaceLabel(
      { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/edy/aiXcoder/claude_code' }] },
      {},
      false
    ),
    'claude_code'
  );
  assert.equal(
    h.extractActivityWorkspaceLabel({ trajectoryMetadata: { projectId: 'outside-of-project' } }, {}, true),
    '项目外'
  );
  assert.equal(
    h.extractActivityWorkspaceLabel({ trajectoryMetadata: { projectId: 'p1' } }, { p1: 'swarm/board' }, false),
    'swarm/board'
  );

  // Priority sorting & section grouping
  const now = new Date(2026, 10, 27, 15, 0, 0).getTime(); // Nov 27, 2026 15:00 local
  const oneHour = 3600 * 1000;
  const oneDay = 24 * oneHour;

  const items = [
    { id: 'c-active', title: 'Active chat', isActive: true, recencyMs: now - 1000 },
    { id: 'c-unread', title: 'Unread chat', isUnread: true, recencyMs: now - 5000 },
    { id: 'c-waiting', title: 'Waiting approval', waitingCount: 1, recencyMs: now - 10000 },
    { id: 'c-held-read', title: 'Clicked in session', recencyMs: now - 2000 },
    { id: 'c-pinned', title: 'Pinned idle', isPinned: true, recencyMs: now - 3 * oneHour },
    { id: 'c-scheduled', title: 'Scheduled run', isScheduled: true, isUnread: true, recencyMs: now - 2000 },
    { id: 'c-archived', title: 'Archived unread', isArchived: true, isUnread: true, recencyMs: now },
    { id: 'c-today', title: 'Today read', recencyMs: now - 2 * oneHour },
    { id: 'c-yesterday', title: 'Yesterday read', recencyMs: now - oneDay },
    { id: 'c-old', title: '10 days ago', recencyMs: now - 10 * oneDay }
  ];

  const held = new Set(['c-held-read', 'c-unread']);
  const g1 = h.groupActivitySections({
    items,
    heldPriorityIds: held,
    clearedReadIds: new Set(),
    prefs: { showPriority: true, showPinned: false, showScheduled: false, unreadOnly: false },
    nowMs: now,
    visibleLimit: 20
  });

  // Priority order: waiting (0) -> unread (1) -> active (2) -> held-read idle (3); archived & scheduled excluded
  const prioSec = g1.sections.find((s) => s.kind === 'priority');
  assert.ok(prioSec);
  assert.deepEqual(
    Array.from(prioSec.items, (x) => x.id),
    ['c-waiting', 'c-unread', 'c-active', 'c-held-read']
  );
  assert.equal(g1.hasHeldReadInPriority, true);
  assert.equal(g1.unreadPriorityCount, 1);
  assert.equal(g1.hasAnyAttention, true);

  // Recent sections: Today (c-today, c-pinned), Yesterday (c-yesterday), Earlier (c-old)
  const recents = Array.from(g1.sections).filter((s) => s.kind === 'recent');
  assert.deepEqual(
    recents.map((r) => [r.relativeDay, Array.from(r.items, (x) => x.id)]),
    [
      ['today', ['c-today', 'c-pinned']],
      ['yesterday', ['c-yesterday']],
      ['earlier', ['c-old']]
    ]
  );

  // Clearing read chats removes c-held-read from Priority and flips hasHeldReadInPriority to false
  const gCleared = h.groupActivitySections({
    items,
    heldPriorityIds: held,
    clearedReadIds: new Set(['c-held-read']),
    prefs: { showPriority: true, showPinned: false, showScheduled: false, unreadOnly: false },
    nowMs: now,
    visibleLimit: 20
  });
  assert.deepEqual(
    Array.from(gCleared.sections[0].items, (x) => x.id),
    ['c-waiting', 'c-unread', 'c-active']
  );
  assert.equal(gCleared.hasHeldReadInPriority, false);

  // Enabling showPinned & showScheduled surfaces Pinned section and includes scheduled unread in Priority
  const gOpts = h.groupActivitySections({
    items,
    heldPriorityIds: new Set(),
    clearedReadIds: new Set(),
    prefs: { showPriority: true, showPinned: true, showScheduled: true, unreadOnly: false },
    nowMs: now,
    visibleLimit: 20
  });
  assert.ok(Array.from(gOpts.sections).find((s) => s.kind === 'pinned')?.items.some((x) => x.id === 'c-pinned'));
  assert.ok(Array.from(gOpts.sections).find((s) => s.kind === 'priority')?.items.some((x) => x.id === 'c-scheduled'));

  // Unread-only filter drops active-only and read items
  const gUnread = h.groupActivitySections({
    items,
    heldPriorityIds: held,
    clearedReadIds: new Set(),
    prefs: { showPriority: true, showPinned: false, showScheduled: false, unreadOnly: true },
    nowMs: now,
    visibleLimit: 20
  });
  assert.deepEqual(
    Array.from(gUnread.sections).flatMap((s) => Array.from(s.items, (x) => x.id)),
    ['c-waiting', 'c-unread']
  );
});

test('sanitizeConfigPatch validates modules.activityView and activityView prefs while preserving other config', () => {
  const base = {
    enabled: true,
    preset: 'codex-dark',
    modules: { theme: true, quotaSidebar: true, activityView: true },
    activityView: normalizeActivityViewConfig({})
  };
  const next = sanitizeConfigPatch(base, {
    modules: { activityView: false, unknownMod: true },
    activityView: { showPriority: false, showPinned: true, unreadOnly: true, showScheduled: 'yes', badKey: true }
  });
  assert.equal(next.preset, 'codex-dark');
  assert.equal(next.modules.theme, true);
  assert.equal(next.modules.activityView, false);
  assert.equal(next.modules.unknownMod, undefined);
  assert.deepEqual(next.activityView, {
    showPriority: false,
    showPinned: true,
    showScheduled: false,
    unreadOnly: true
  });
});

test('Assembled activity-view runtime mounts toggle button, handles Opt+Cmd+U, renders previews & fallback, navigates, and cleans up', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const cidUnread = '11111111-1111-1111-1111-111111111111';
  const cidToday = '22222222-2222-2222-2222-222222222222';
  const h = createActivityViewHarness({
    version: '1.4.2-test',
    nowSec,
    activeCascadeId: cidToday,
    localLastViewedTimes: { [cidUnread]: nowSec - 600, [cidToday]: nowSec },
    projects: [{ id: 'p-1', name: 'claude_code' }],
    indexes: { topLevel: { [cidUnread]: true, [cidToday]: true } },
    summaries: {
      [cidUnread]: {
        summary: '排查 Antigravity Prompt 提议功能',
        status: 1,
        notFullyIdle: false,
        hasActivity: false,
        lastModifiedTime: { seconds: String(nowSec - 60), nanos: 0 },
        annotations: { lastUserViewTime: { seconds: String(nowSec - 600), nanos: 0 } },
        trajectoryMetadata: { projectId: 'p-1', workspaceUris: [] }
      },
      [cidToday]: {
        summary: '排查 W&B 链接问题',
        status: 1,
        notFullyIdle: false,
        hasActivity: false,
        lastModifiedTime: { seconds: String(nowSec - 120), nanos: 0 },
        annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } },
        trajectoryMetadata: { projectId: 'p-1', workspaceUris: [] }
      }
    },
    defaultRect: { left: 100, top: 10, right: 128, bottom: 38, width: 28, height: 28 },
    boot: { cssText: '/* test */' }
  });
  const { sandbox, elementsById, docAttrs, winListeners, storageMap, searchBtn, sidebarEl, navigated, previewRequests, settingsPatches, observedTargets, intervals } = h;

  // 1. Toggle button mounted immediately before sidebar-search-button with attention dot; zero poll timer while closed; observer scoped to sidebar
  const toggleBtn = h.getToggleBtn();
  assert.ok(toggleBtn, 'Activity View toggle button should be mounted');
  assert.equal(toggleBtn.nextElementSibling, searchBtn, 'Toggle button must be placed immediately left of search button');
  assert.equal(toggleBtn.getAttribute('data-active'), 'false');
  assert.ok(toggleBtn.innerHTML.includes('ag-av-toggle-dot'), 'Unread item should light up header attention dot');
  assert.equal(intervals.size, 0, 'Closed Activity View must not run background poll intervals');
  assert.deepEqual(observedTargets, [sidebarEl], 'MutationObserver must scope to sidebar root instead of document.body');

  // 2. Press macOS Opt+Cmd+U (with dead-key ¨) to open Activity View
  const keyListeners = winListeners.get('keydown') || [];
  let prevented = false;
  for (const fn of keyListeners) {
    fn({
      metaKey: true,
      altKey: true,
      ctrlKey: false,
      shiftKey: false,
      code: 'KeyU',
      key: '¨',
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {}
    });
  }
  assert.equal(prevented, true);
  assert.equal(docAttrs.get('data-ag-activity-open'), 'true');
  assert.equal(toggleBtn.getAttribute('data-active'), 'true');
  assert.equal(intervals.size, 1, 'Opening Activity View should start preview refresh interval');

  const panel = h.getPanel();
  assert.ok(panel, 'Activity View panel should be mounted in conversation list parent');
  assert.ok(panel.innerHTML.includes('Priority'), 'Priority section header must render');
  assert.ok(panel.innerHTML.includes('排查 Antigravity Prompt 提议功能'));
  assert.ok(panel.innerHTML.includes('ag-av-fallback'), 'Cards without previews yet should show workspace folder fallback');
  assert.ok(panel.innerHTML.includes('claude_code'));
  assert.equal(previewRequests.length, 1, 'Opening Activity View should request previews from daemon');

  // 3. Deliver daemon SQLite preview for cidUnread -> card updates to 2-line preview while cidToday stays on folder fallback
  sandbox.__ag_on_activity_previews(previewRequests[0].reqId, {
    ok: true,
    previews: {
      [cidUnread]: { text: '用 Computer Use 实测后，agy not found 已经消失。', hasError: false, sig: '1:1' },
      [cidToday]: { text: '', hasError: false, sig: '1:1' }
    }
  });
  assert.ok(panel.innerHTML.includes('用 Computer Use 实测后，agy not found 已经消失。'));
  assert.ok(panel.innerHTML.includes('ag-av-preview'));
  assert.ok(panel.innerHTML.includes('ag-av-fallback'));

  // 4. Clicking cidUnread navigates via TanStack Router, marks read, holds card in Priority, and surfaces Clear read chats icon
  panel.dispatch('click', {
    target: {
      closest(sel) {
        if (sel === '.ag-av-card[data-cascade-id]') {
          return {
            getAttribute: (k) => (k === 'data-cascade-id' ? cidUnread : k === 'data-mod-sec' ? String(nowSec - 60) : null)
          };
        }
        return null;
      }
    }
  });
  assert.equal(navigated.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(navigated[0])), { to: '/c/$cascadeId', params: { cascadeId: cidUnread } });
  assert.ok(
    panel.innerHTML.includes('ag-activity-clear-read-btn'),
    'Reading a Priority card should keep it held in Priority and reveal the Clear read chats button'
  );

  // 5. Clicking Clear read chats removes the held read card from Priority
  panel.dispatch('click', {
    target: {
      closest: (sel) => (sel === '#ag-activity-clear-read-btn' ? { id: 'ag-activity-clear-read-btn' } : null)
    }
  });
  assert.ok(!panel.innerHTML.includes('ag-activity-clear-read-btn'), 'Clear read chats should flush read items from Priority');
  assert.ok(panel.innerHTML.includes('Nothing needs attention'), 'Empty Priority should show Codex empty state');

  // 6. Options menu toggles persist prefs via localStorage and __agUpdateSettings, and restore-defaults resets cleanly
  panel.dispatch('click', {
    target: {
      closest: (sel) => (sel === '#ag-activity-options-btn' ? h.makeEl('button', 'ag-activity-options-btn') : null)
    }
  });
  const optMenu = h.getOptionsMenu();
  assert.ok(optMenu && optMenu.hidden === false, 'Options menu should open on sliders click');
  assert.ok(optMenu.innerHTML.includes('Priority section'));
  assert.ok(optMenu.innerHTML.includes('Unread only'));

  optMenu.dispatch('click', {
    target: {
      closest: (sel) =>
        sel === 'button[data-av-act]'
          ? { disabled: false, getAttribute: (k) => (k === 'data-av-act' ? 'toggle-unreadOnly' : null) }
          : null
    }
  });
  assert.equal(sandbox.__ag_get_activity_view_state().prefs.unreadOnly, true);
  assert.equal(JSON.parse(storageMap.get('ag-activity-view-prefs-v1')).unreadOnly, true);
  assert.ok(settingsPatches.some((p) => p.patch?.activityView?.unreadOnly === true));

  optMenu.dispatch('click', {
    target: {
      closest: (sel) =>
        sel === 'button[data-av-act]'
          ? { disabled: false, getAttribute: (k) => (k === 'data-av-act' ? 'restore-defaults' : null) }
          : null
    }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.__ag_get_activity_view_state().prefs)), {
    showPriority: true,
    showPinned: false,
    showScheduled: false,
    unreadOnly: false
  });

  // 6b. Closing Activity View stops poll interval cleanly
  sandbox.__ag_set_activity_view_open(false);
  assert.equal(intervals.size, 0, 'Closing Activity View should stop background poll interval');
  sandbox.__ag_set_activity_view_open(true);
  assert.equal(intervals.size, 1);

  // 7. Cleanup functions cleanly remove DOM nodes, listeners, and intervals
  h.cleanup();
  assert.equal(elementsById.get('ag-activity-toggle-btn'), undefined);
  assert.equal(elementsById.get('ag-activity-view'), undefined);
  assert.equal(elementsById.get('ag-activity-options-menu'), undefined);
  assert.equal(docAttrs.get('data-ag-activity-open'), undefined);
  assert.equal(intervals.size, 0);
});

test('Activity view degrades cleanly with zero DOM or timers when modules.activityView is false', () => {
  let appendedToggle = false;
  const h = createActivityViewHarness({
    version: '1.4.2-disabled-av',
    mountSidebar: false,
    modules: { activityView: false },
    onCreateElement: (tag) => {
      if (tag === 'button') appendedToggle = true;
    }
  });
  assert.equal(h.intervals.size, 0);
  assert.equal(appendedToggle, false);
});

test('Updating activityView filter prefs preserves cachedPatchVersion (zero-reinjection) while updating boot script, and activityView defaults to false (Opt-in)', () => {
  const tmpUserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-av-cfg-'));
  try {
    // 0. Default Opt-in: omitting modules.activityView keeps it false
    fs.writeFileSync(
      path.join(tmpUserDir, 'config.json'),
      JSON.stringify({ enabled: true, preset: 'codex-dark', modules: { theme: true } }, null, 2),
      'utf8'
    );
    const defaultCtrl = createBundleController({
      cliOpts: { cliChannel: 'stable', safeMode: false },
      hasSqlite: true,
      userDir: tmpUserDir
    });
    defaultCtrl.rebuildBundleIfNeeded(true);
    assert.equal(defaultCtrl.getState().activeConfig.modules.activityView, false);

    fs.writeFileSync(
      path.join(tmpUserDir, 'config.json'),
      JSON.stringify({ enabled: true, preset: 'codex-dark', modules: { theme: true, activityView: true } }, null, 2),
      'utf8'
    );
    const ctrl = createBundleController({
      cliOpts: { cliChannel: 'stable', safeMode: false },
      hasSqlite: true,
      userDir: tmpUserDir
    });
    ctrl.rebuildBundleIfNeeded(true);
    const before = ctrl.getState();

    const res1 = ctrl.updateUserConfig({
      activityView: { showPriority: true, showPinned: true, showScheduled: false, unreadOnly: true }
    });
    assert.equal(res1.ok, true);
    const afterPref = ctrl.getState();
    assert.equal(afterPref.cachedPatchVersion, before.cachedPatchVersion);
    assert.equal(afterPref.activeConfig.activityView.unreadOnly, true);
    assert.equal(afterPref.activeConfig.activityView.showPinned, true);
    assert.ok(afterPref.cachedInjectScript.includes('"unreadOnly":true'));

    // Toggling modules.activityView MUST change cachedPatchVersion so live pages re-inject/cleanup
    const res2 = ctrl.updateUserConfig({ modules: { activityView: false } });
    assert.equal(res2.ok, true);
    const afterMod = ctrl.getState();
    assert.notEqual(afterMod.cachedPatchVersion, before.cachedPatchVersion);
    assert.equal(afterMod.activeConfig.modules.activityView, false);
    assert.equal(afterPref.activeConfig.activityViewConfigured, true);
  } finally {
    fs.rmSync(tmpUserDir, { recursive: true, force: true });
  }
});

test('extractLatestMessagePreviewFromDb handles >12 consecutive tool-only planner steps and unescapes markdown punctuation', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-av-deep-'));
  try {
    const dbPath = path.join(tmpDir, 'deep.db');
    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB);'
    );
    const ins = db.prepare(
      'INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)'
    );
    ins.run(0, 15, 3, null, makePlannerStepPayload({ modifiedResponse: '每月赠送 \\$100 API 额度，详见 **docs**。' }));
    // Insert 20 consecutive thought/tool-only planner steps after idx=0 (previously missed by LIMIT 12)
    for (let i = 1; i <= 20; i++) {
      ins.run(i, 15, 3, null, makePlannerStepPayload({ thought: `tool step ${i}` }));
    }
    const res = extractLatestMessagePreviewFromDb(db);
    assert.equal(res.text, '每月赠送 $100 API 额度，详见 docs。');
    assert.equal(res.hasError, false);
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: serverUnread mark-as-read, showPriority=false mark-all-read, config precedence, collapsed re-expand, modSec preview refresh, tooltip child hover, and disposed globals', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const cidServerUnread = '33333333-3333-3333-3333-333333333333';
  const cidSelected = '44444444-4444-4444-4444-444444444444';
  // Seed stale localStorage with showPriority: true, showPinned: true to verify boot.activityViewConfigured overrides it!
  const h = createActivityViewHarness({
    version: '1.4.2-reg',
    nowSec,
    withSidebarToggle: true,
    activeCascadeId: cidSelected,
    localLastViewedTimes: { [cidSelected]: nowSec },
    indexes: {
      topLevel: { [cidServerUnread]: true, [cidSelected]: true },
      serverUnread: { [cidServerUnread]: true }
    },
    summaries: {
      [cidServerUnread]: {
        summary: 'Server Unread Chat',
        status: 1,
        lastModifiedTime: { seconds: String(nowSec - 30), nanos: 0 },
        annotations: {},
        trajectoryMetadata: { projectId: 'outside-of-project' }
      },
      [cidSelected]: {
        summary: 'Active Selected Chat',
        status: 1,
        lastModifiedTime: { seconds: String(nowSec - 10), nanos: 0 },
        annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } },
        trajectoryMetadata: { projectId: 'outside-of-project' }
      }
    },
    localStorage: {
      'ag-activity-view-prefs-v1': JSON.stringify({ showPriority: true, showPinned: true, showScheduled: false, unreadOnly: false })
    },
    modules: { i18n: true, activityView: true },
    activityView: { showPriority: false, showPinned: false, showScheduled: false, unreadOnly: false },
    activityViewConfigured: true,
    defaultRect: { left: 0, top: 173, right: 400, bottom: 900, width: 400, height: 727 }
  });
  const { sandbox, elementsById, docAttrs, storeState, previewRequests } = h;

  // 1. Authoritative boot.activityView (showPriority: false, showPinned: false) overrode stale localStorage!
  assert.equal(sandbox.__ag_get_activity_view_state().prefs.showPriority, false);
  assert.equal(sandbox.__ag_get_activity_view_state().prefs.showPinned, false);

  // Open Activity View -> verify Chinese UI labels (i18n: true)
  sandbox.__ag_set_activity_view_open(true);
  const panel = h.getPanel();
  assert.ok(panel.innerHTML.includes('今天'), 'Chinese Today heading should render when modules.i18n is true');
  assert.ok(panel.innerHTML.includes('项目外'), 'Chinese Outside of Project label should render');
  assert.ok(panel.innerHTML.includes('data-unread="true"'), 'serverUnread chat should render as unread');

  // 2. With showPriority: false, Mark all as read must STILL be enabled and clear serverUnread!
  panel.dispatch('click', {
    target: { closest: (sel) => (sel === '#ag-activity-options-btn' ? h.makeEl('button', 'ag-activity-options-btn') : null) }
  });
  const optMenu = h.getOptionsMenu();
  assert.ok(optMenu.innerHTML.includes('全部标为已读'));
  assert.ok(!optMenu.innerHTML.includes('data-av-act="mark-all-read" disabled'), 'Mark all as read must not be disabled when eligible unread chats exist');

  optMenu.dispatch('click', {
    target: {
      closest: (sel) =>
        sel === 'button[data-av-act]'
          ? { disabled: false, getAttribute: (k) => (k === 'data-av-act' ? 'mark-all-read' : null) }
          : null
    }
  });
  assert.ok(!panel.innerHTML.includes('data-unread="true"'), 'Mark all as read must suppress serverUnread locally');

  // 3. If a brand-new message arrives later (lastModifiedTime advances past localReadTimes), serverUnread re-activates!
  storeState.trajectorySummaries = {
    ...storeState.trajectorySummaries,
    summaries: {
      ...storeState.trajectorySummaries.summaries,
      [cidServerUnread]: {
        ...storeState.trajectorySummaries.summaries[cidServerUnread],
        lastModifiedTime: { seconds: String(nowSec + 60), nanos: 0 }
      }
    }
  };
  h.notifyStore();
  assert.ok(panel.innerHTML.includes('data-unread="true"'), 'New message advancing modSec must re-activate unread state');

  // 4. Instant preview re-fetch when modSec advances on already-cached conversation (including mid-flight updates)!
  assert.equal(previewRequests.length, 1);
  sandbox.__ag_on_activity_previews(previewRequests[0].reqId, {
    ok: true,
    sqliteAvailable: true,
    previews: {
      [cidServerUnread]: { text: 'Old reply', hasError: false, sig: '1:1' },
      [cidSelected]: { text: 'Selected reply', hasError: false, sig: '1:1' }
    }
  });
  // Because cidServerUnread advanced while request 0 was in-flight, request 1 immediately re-fetches cidServerUnread
  assert.equal(previewRequests.length, 2, 'Mid-flight modSec advance on cidServerUnread should immediately re-fetch');
  assert.deepEqual(Array.from(previewRequests[1].cascadeIds), [cidServerUnread]);

  storeState.trajectorySummaries = {
    ...storeState.trajectorySummaries,
    summaries: {
      ...storeState.trajectorySummaries.summaries,
      [cidSelected]: {
        ...storeState.trajectorySummaries.summaries[cidSelected],
        lastModifiedTime: { seconds: String(nowSec + 120), nanos: 0 }
      }
    }
  };
  h.notifyStore();
  assert.equal(previewRequests.length, 3, 'Advancing modSec on cached cidSelected should trigger immediate preview refresh');
  assert.ok(previewRequests[2].cascadeIds.includes(cidSelected));

  // 5. Tooltip mouseout into a child element of the button must NOT hide the tooltip
  const fakeOptBtn = h.makeEl('button', 'ag-activity-options-btn');
  fakeOptBtn.setAttribute('data-av-tip', '活动视图选项');
  const fakeSvgChild = h.makeEl('svg');
  fakeOptBtn.appendChild(fakeSvgChild);
  panel.dispatch('mouseover', {
    target: { closest: (sel) => (sel.includes('#ag-activity-options-btn') ? fakeOptBtn : null) }
  });
  assert.equal(elementsById.get('ag-activity-tooltip')?.getAttribute('data-open'), 'true');
  panel.dispatch('mouseout', {
    target: { closest: (sel) => (sel.includes('#ag-activity-options-btn') ? fakeOptBtn : null) },
    relatedTarget: fakeSvgChild
  });
  assert.equal(elementsById.get('ag-activity-tooltip')?.getAttribute('data-open'), 'true', 'Moving pointer onto child SVG must keep tooltip open');
  panel.dispatch('mouseout', {
    target: { closest: (sel) => (sel.includes('#ag-activity-options-btn') ? fakeOptBtn : null) },
    relatedTarget: panel
  });
  assert.equal(elementsById.get('ag-activity-tooltip')?.getAttribute('data-open'), null, 'Leaving button must hide tooltip');

  // 6. Collapsing sidebar while Activity View is open: toggling expands sidebar instead of closing hidden view
  storeState.sideBar.isOpen = false;
  sandbox.__ag_toggle_activity_view();
  assert.equal(h.sidebarToggleClicks, 1, 'Toggling while open & collapsed must expand sidebar');
  assert.equal(storeState.sideBar.isOpen, true);
  assert.equal(docAttrs.get('data-ag-activity-open'), 'true');

  // 7. Cleanup removes window globals AND makes old captured closure references strict no-ops
  const staleToggle = sandbox.__ag_toggle_activity_view;
  const staleSetOpen = sandbox.__ag_set_activity_view_open;
  h.cleanup();
  assert.equal(sandbox.__ag_toggle_activity_view, undefined);
  assert.equal(sandbox.__ag_set_activity_view_open, undefined);
  assert.equal(sandbox.__ag_on_activity_previews, undefined);
  assert.equal(sandbox.__ag_on_activity_prefs_sync, undefined);
  assert.equal(sandbox.__ag_get_activity_view_state, undefined);
  staleToggle();
  staleSetOpen(true);
  assert.equal(docAttrs.get('data-ag-activity-open'), undefined, 'Disposed closure must not mutate documentElement');
});

test('Running sessions (agent working / background tasks) render neutral running indicators instead of blue unread dot until finished', () => {
  const pure = loadActivityPureHelpers();

  // Active/working takes precedence over unread
  assert.equal(pure.classifyConversationAttention({ isActive: true, isUnread: true }), 'active');
  assert.equal(pure.classifyConversationAttention({ isActive: false, isUnread: true }), 'unread');
  assert.equal(pure.classifyConversationAttention({ hasWaiting: true, isActive: true }), 'waiting');
  assert.equal(pure.classifyConversationAttention({ hasError: true, isActive: true }), 'error');

  // Mount runtime with a background-task-running session (status=1, backgroundTaskCount=2, also has newer modSec)
  // and an agent-working session (status=2)
  const nowSec = Math.floor(Date.now() / 1000);
  const cidTasks = '55555555-5555-5555-5555-555555555555';
  const cidWorking = '66666666-6666-6666-6666-666666666666';
  const h = createActivityViewHarness({
    version: '1.4.2-running-ind',
    nowSec,
    indexes: {
      topLevel: { [cidTasks]: true, [cidWorking]: true },
      active: { [cidTasks]: true, [cidWorking]: true },
      serverUnread: { [cidTasks]: true }
    },
    summaries: {
      [cidTasks]: {
        summary: 'Codex Session Solution Consultation',
        status: 1,
        notFullyIdle: true,
        hasActivity: true,
        backgroundTaskCount: 2,
        lastModifiedTime: { seconds: String(nowSec - 10), nanos: 0 },
        annotations: { lastUserViewTime: { seconds: String(nowSec - 600), nanos: 0 } },
        trajectoryMetadata: { projectId: 'outside-of-project' }
      },
      [cidWorking]: {
        summary: 'Streaming Agent Session',
        status: 2,
        notFullyIdle: true,
        hasActivity: true,
        backgroundTaskCount: 0,
        lastModifiedTime: { seconds: String(nowSec - 5), nanos: 0 },
        annotations: {},
        trajectoryMetadata: { projectId: 'outside-of-project' }
      }
    }
  });
  const { sandbox, storeState } = h;

  sandbox.__ag_set_activity_view_open(true);
  const panel = h.getPanel();
  // Neither running session should render a blue dot (.ag-av-dot) or data-unread="true"
  assert.ok(!panel.innerHTML.includes('ag-av-dot'), 'Running sessions must never render a blue unread dot');
  assert.ok(!panel.innerHTML.includes('data-unread="true"'), 'Running sessions must not be marked data-unread="true"');
  assert.ok(panel.innerHTML.includes('ag-av-indicator-task'), 'Background-task session should render task-running >_ icon');
  assert.ok(panel.innerHTML.includes('2 tasks running'), 'Background-task tooltip should report running task count');
  assert.ok(panel.innerHTML.includes('ag-av-indicator-working'), 'Agent-running session should render neutral working spinner');

  // Once the 2 background tasks finish, the unread session transitions to the blue unread dot!
  storeState.trajectorySummaries = {
    ...storeState.trajectorySummaries,
    indexes: {
      ...storeState.trajectorySummaries.indexes,
      active: { ...storeState.trajectorySummaries.indexes.active, [cidTasks]: false }
    },
    summaries: {
      ...storeState.trajectorySummaries.summaries,
      [cidTasks]: {
        ...storeState.trajectorySummaries.summaries[cidTasks],
        notFullyIdle: false,
        hasActivity: false,
        backgroundTaskCount: 0
      }
    }
  };
  h.notifyStore();
  assert.ok(panel.innerHTML.includes('ag-av-dot" data-state="unread"'), 'Finished unread session must transition to blue unread dot');
  assert.ok(panel.innerHTML.includes('data-unread="true"'));

  h.cleanup();
});

test('Right-clicking Activity View cards delegates to native conversation context menu, syncs native Mark Unread, and falls back for unmounted rows', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const cidMounted = '77777777-7777-7777-7777-777777777777';
  const cidUnmounted = '88888888-8888-8888-8888-888888888888';
  const h = createActivityViewHarness({
    version: '1.4.3-ctx',
    nowSec,
    localLastViewedTimes: { [cidMounted]: nowSec },
    indexes: { topLevel: { [cidMounted]: true, [cidUnmounted]: true } },
    summaries: {
      [cidMounted]: {
        summary: 'Mounted Conversation',
        status: 1,
        lastModifiedTime: { seconds: String(nowSec - 20), nanos: 0 },
        annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } },
        trajectoryMetadata: { projectId: 'outside-of-project' }
      },
      [cidUnmounted]: {
        summary: 'Older Unmounted Chat',
        status: 1,
        lastModifiedTime: { seconds: String(nowSec - 120), nanos: 0 },
        annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } },
        trajectoryMetadata: { projectId: 'outside-of-project' }
      }
    },
    localStorage: { 'ag-activity-read-times-v1': JSON.stringify({ [cidMounted]: nowSec + 10 }) },
    defaultRect: { left: 10, top: 10, right: 200, bottom: 50, width: 190, height: 40 }
  });
  const nativeRow = h.addNativeRow(cidMounted);
  const { sandbox, storeState } = h;

  sandbox.__ag_set_activity_view_open(true);
  const panel = h.getPanel();

  // 1. Right-click mounted conversation -> forwards MouseEvent('contextmenu') with cursor coords to nativeRow
  let prevented = false;
  const fakeMountedCard = {
    getAttribute: (k) => (k === 'data-cascade-id' ? cidMounted : k === 'data-mod-sec' ? String(nowSec - 20) : null),
    querySelector: () => ({ textContent: 'Mounted Conversation' })
  };
  panel.dispatch('contextmenu', {
    clientX: 140,
    clientY: 220,
    screenX: 540,
    screenY: 320,
    preventDefault() { prevented = true; },
    stopPropagation() {},
    target: { closest: (sel) => (sel === '.ag-av-card[data-cascade-id]' ? fakeMountedCard : null) }
  });
  assert.equal(prevented, true);
  assert.equal(nativeRow.dispatchedEvents.length, 1);
  assert.equal(nativeRow.dispatchedEvents[0].type, 'contextmenu');
  assert.equal(nativeRow.dispatchedEvents[0].bubbles, true);
  assert.equal(nativeRow.dispatchedEvents[0].clientX, 140);
  assert.equal(nativeRow.dispatchedEvents[0].clientY, 220);

  // 2. Selecting native "Mark Unread" (serverUnread flips false -> true) clears localReadTimes and activates blue unread dot
  storeState.trajectorySummaries = {
    ...storeState.trajectorySummaries,
    indexes: {
      ...storeState.trajectorySummaries.indexes,
      serverUnread: { ...storeState.trajectorySummaries.indexes.serverUnread, [cidMounted]: true }
    }
  };
  h.notifyStore();
  assert.ok(panel.innerHTML.includes('ag-av-dot" data-state="unread"'), 'Native Mark Unread must clear localReadTimes suppression');

  // 3. Right-clicking an unmounted conversation opens fallback context menu with Copy Name / Copy ID / Open / Mark Unread
  const fakeUnmountedCard = {
    getAttribute: (k) => (k === 'data-cascade-id' ? cidUnmounted : k === 'data-mod-sec' ? String(nowSec - 120) : k === 'data-unread' ? 'false' : 'idle'),
    querySelector: () => ({ textContent: 'Older Unmounted Chat' })
  };
  panel.dispatch('contextmenu', {
    clientX: 160,
    clientY: 280,
    preventDefault() {},
    stopPropagation() {},
    target: { closest: (sel) => (sel === '.ag-av-card[data-cascade-id]' ? fakeUnmountedCard : null) }
  });
  const fallbackMenu = h.getOptionsMenu();
  assert.ok(fallbackMenu && fallbackMenu.hidden === false, 'Fallback context menu should open for unmounted cards');
  assert.ok(fallbackMenu.innerHTML.includes('Copy Conversation Name'));
  assert.ok(fallbackMenu.innerHTML.includes('Copy Conversation ID'));

  // 3b. Cross-window prefs sync while fallback context menu is open MUST NOT overwrite the card context menu!
  sandbox.__ag_on_activity_prefs_sync({ showPriority: true, showPinned: true, showScheduled: false, unreadOnly: false });
  assert.equal(sandbox.__ag_get_activity_view_state().prefs.showPinned, true);
  assert.ok(fallbackMenu.innerHTML.includes('Copy Conversation Name'), 'Fallback context menu must not be overwritten by prefs sync');
  assert.ok(!fallbackMenu.innerHTML.includes('Priority section'), 'Options menu must not replace open card context menu');

  h.cleanup();
});

function createSidebarRevealFixture(t) {
  const cidMounted = '77777777-7777-7777-7777-777777777777';
  const cid = '88888888-8888-8888-8888-888888888888';
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
  const h = createActivityViewHarness({
    indexes: { topLevel: { [cid]: true } },
    summaries: {
      [cid]: {
        summary: 'Older Conversation',
        status: 1,
        lastModifiedTime: { seconds: String(Math.floor(Date.now() / 1000) - 120), nanos: 0 },
        annotations: {}
      }
    }
  });
  const { sandbox, document, listEl, activeRafs } = h;
  Object.assign(sandbox, { Date, setInterval, clearInterval, setTimeout, clearTimeout });

  const overlays = new Set();
  const querySelector = document.querySelector;
  document.querySelector = (sel) => {
    const selectors = sel.split(', ');
    const menu = h.getOptionsMenu();
    if (selectors.includes('[role="menu"]') && menu?.getAttribute('role') === 'menu') return menu;
    if (selectors.some((part) => overlays.has(part))) return {};
    return querySelector(sel);
  };

  const nativeRow = h.addNativeRow(cidMounted);
  const mountedRows = [];
  sandbox.__ag_set_activity_view_open(true);
  const panel = h.getPanel();
  h.autoFlushRaf = false;

  const provider = listEl.__reactFiber$test;
  listEl.scrollTop = 173;
  function commit(props, hookState) {
    // React supplies fresh list props and hook state after a sidebar toggle.
    listEl.__reactFiber$test = {
      return: {
        memoizedProps: props,
        memoizedState: { next: { memoizedState: hookState } },
        return: provider
      }
    };
  }
  function mount(id = cid) {
    const row = h.addNativeRow(id);
    mountedRows.push(row);
    return row;
  }
  function click(id = cid, label = 'Outside of Project') {
    const card = h.makeEl('div');
    card.setAttribute('data-cascade-id', id);
    card.querySelector = (sel) => (sel === '.ag-av-workspace' ? { textContent: label } : null);
    const actions = [];
    panel.dispatch('contextmenu', {
      target: { closest: (sel) => (sel === '.ag-av-card[data-cascade-id]' ? card : null) },
      clientX: 127, clientY: 319, screenX: 721, screenY: 913,
      preventDefault() { actions.push('prevent'); },
      stopPropagation() { actions.push('stop'); }
    });
    assert.deepEqual(actions, ['prevent', 'stop']);
    return card;
  }
  function frame(count = 1) {
    for (let i = 0; i < count; i++) {
      for (const [id, fn] of [...activeRafs]) {
        if (activeRafs.delete(id)) fn();
      }
    }
  }
  function tick(ms) {
    // Give the restore interval each 250 ms clock reading across longer waits.
    for (let elapsed = 0; elapsed < ms; elapsed += 250) t.mock.timers.tick(250);
  }
  const cleanup = () => {
    h.cleanup();
    sandbox.__ag_cleanup_fns.length = 0;
  };
  t.after(cleanup);
  return {
    sandbox, panel, listEl, activeRafs, nativeRow, cidMounted, cid, overlays,
    storeState: h.storeState, observers: h.observers, docAttrs: h.docAttrs,
    makeEl: h.makeEl, getOptionsMenu: h.getOptionsMenu,
    commit, mount, click, frame, tick, cleanup,
    get events() {
      return mountedRows.flatMap((row) => row.dispatchedEvents);
    }
  };
}

test('Virtualized row forwards native contextmenu at the original pointer and restores scroll after dismissal', t => {
  const f = createSidebarRevealFixture(t);
  const items = Array.from({ length: 41 }, (_, i) => ({ type: 'row', cascadeId: i === 40 ? f.cid : String(i) }));
  // Exercise the activity popover first. Its hidden DOM must not prolong a native menu.
  f.click();
  assert.equal(f.getOptionsMenu().hidden, false);
  const scrollCalls = [];
  f.commit({ items }, { current: {
    getVirtualItems: () => [],
    scrollToIndex(index, { align }) {
      scrollCalls.push([index, align]);
      f.listEl.scrollTop = 1450;
    }
  } });
  const currentList = f.listEl.__reactFiber$test.return;
  const currentRoot = { stateNode: {} };
  currentRoot.stateNode.current = currentRoot;
  currentList.return = currentRoot;
  f.listEl.__reactFiber$test.return = {
    memoizedProps: { items: [] }, alternate: currentList,
    return: { alternate: currentRoot, stateNode: currentRoot.stateNode }
  };
  f.click();
  assert.deepEqual(scrollCalls, [[40, 'center']]);
  assert.equal(f.listEl.scrollTop, 1450);
  f.frame(3);
  assert.equal(f.events.length, 0);
  f.mount();
  f.overlays.add('[role="menu"]');
  f.frame();
  assert.equal(f.events.length, 1);
  const [ev] = f.events;
  assert.ok(ev instanceof f.sandbox.MouseEvent);
  assert.deepEqual([ev.type, ev.button, ev.bubbles, ev.clientX, ev.clientY, ev.screenX, ev.screenY],
    ['contextmenu', 2, true, 127, 319, 721, 913]);
  f.tick(1500);
  assert.equal(f.listEl.scrollTop, 1450);
  f.overlays.clear();
  f.tick(500);
  assert.equal(f.listEl.scrollTop, 1450);
  f.tick(250);
  assert.equal(f.listEl.scrollTop, 173);
});

test('Workspace URI reveals a collapsed, paginated project and holds it open through a menu, dialog, and inline Rename', t => {
  const f = createSidebarRevealFixture(t);
  const gid = 'self-media';
  const summary = f.storeState.trajectorySummaries.summaries[f.cid];
  summary.workspaces = [{ workspaceFolderAbsoluteUri: 'file:///Projects/self%20media/' }];
  f.storeState.sidebarProjects.projects = [{ id: gid, name: 'Media', folderUris: ['file:///Projects/self media'] }];
  let collapsed = true;
  let paged = true;
  let row;
  const calls = [];
  function commit() {
    const items = [{ type: 'header', id: 'header-' + gid, isCollapsed: collapsed }];
    if (!collapsed) items.push(paged ? { type: 'show-more', groupId: gid } : { type: 'row', cascadeId: f.cid });
    items.unshift({ type: 'show-more', groupId: 'another-project' });
    f.commit({
      items,
      onToggleCollapseSection(key) { calls.push(['header', key]); collapsed = !collapsed; commit(); },
      onTogglePagination(key) { calls.push(['page', key]); paged = !paged; commit(); }
    }, [{
      getVirtualItems: () => [],
      scrollToIndex(i, { align }) { calls.push(['scroll', i, align]); f.listEl.scrollTop = 900; row = f.mount(); }
    }]);
  }
  commit();
  const card = f.click();
  f.frame(5);
  const reveal = [['header', gid], ['page', gid], ['scroll', 2, 'center']];
  assert.deepEqual(calls, reveal);
  assert.equal(f.events.length, 1);
  for (const overlay of ['[role="menu"]', '[role="dialog"]']) {
    f.overlays.clear();
    f.overlays.add(overlay);
    f.tick(21000);
    assert.deepEqual(calls, reveal);
  }
  f.overlays.clear();
  const title = f.makeEl('span');
  card.appendChild(title);
  card.querySelector = sel => sel === '.ag-av-title' ? title : null;
  f.panel.querySelectorAll = () => [card];
  const observer = f.observers.find(o => o.target === row);
  const input = f.makeEl('input');
  row.renameInput = input;
  observer.cb();
  assert.equal(card.getAttribute('data-renaming'), 'true');
  f.frame();
  f.tick(2000);
  assert.deepEqual(calls, reveal);
  assert.equal(f.listEl.scrollTop, 900);
  row.renameInput = null;
  observer.cb();
  f.tick(500);
  assert.deepEqual(calls, reveal);
  f.tick(250);
  assert.deepEqual(calls, [...reveal, ['page', gid], ['header', gid]]);
  assert.ok(collapsed && paged);
  assert.equal(f.listEl.scrollTop, 173);
});

for (const [key, id] of [
  ['standalone', 'section-standalone'], ['main-section-header', 'main-section-header'], ['pinned', 'section-pinned']
]) {
  test('Reveals and restores the matching collapsed native section ' + key, t => {
    const f = createSidebarRevealFixture(t);
    const summary = f.storeState.trajectorySummaries.summaries[f.cid];
    if (key === 'pinned') summary.annotations.pinned = true;
    if (key === 'main-section-header') summary.annotations.projectId = 'self-media';
    let collapsed = true;
    const toggles = [];
    function commit() {
      const items = [
        { type: 'section-header', id, collapseId: key, isCollapsed: collapsed },
        { type: 'section-header', collapseId: key === 'standalone' ? 'pinned' : 'standalone', isCollapsed: true }
      ];
      if (!collapsed) items.push({ type: 'row', cascadeId: f.cid });
      f.commit({ items, onToggleSectionHeader(k) { toggles.push(k); collapsed = !collapsed; commit(); } });
    }
    commit();
    f.click();
    assert.deepEqual(toggles, [key]);
    f.frame(2);
    assert.equal(f.listEl.scrollTop, 0, 'estimate scroll position without a virtualizer');
    f.mount();
    f.frame();
    assert.equal(f.events.length, 1);
    f.tick(1000);
    assert.deepEqual(toggles, [key, key]);
    assert.equal(f.listEl.scrollTop, 173);
  });
}

test('Rapid clicks supersede an uncommitted reveal, share its original scroll, and re-arm restore on a mounted row', t => {
  const f = createSidebarRevealFixture(t);
  const second = '99999999-9999-9999-9999-999999999999';
  let toggles = 0;
  function commit(collapsed) {
    const items = [{ type: 'section-header', collapseId: 'standalone', isCollapsed: collapsed }];
    if (!collapsed) items.push({ type: 'row', cascadeId: second });
    f.commit({ items, onToggleSectionHeader() { toggles++; } });
  }
  commit(true);
  f.click();
  f.listEl.scrollTop = 400;
  f.click(second);
  assert.equal(toggles, 1, 'both clicks precede the React commit');
  commit(false);
  const firstRow = f.mount(f.cid);
  f.frame(2);
  const secondRow = f.mount(second);
  f.frame();
  assert.equal(f.events.length, 1);
  assert.equal(firstRow.dispatchedEvents.length, 0);
  assert.equal(secondRow.dispatchedEvents.length, 1);
  assert.ok(f.observers.some(o => o.target === secondRow));
  f.tick(750);
  f.click(f.cidMounted);
  assert.equal(f.nativeRow.dispatchedEvents.length, 1, 'mounted fast path is synchronous');
  f.tick(500);
  assert.equal(toggles, 1, 'mounted click restarted the grace period');
  f.tick(500);
  assert.equal(toggles, 2);
  assert.equal(f.listEl.scrollTop, 173);
});

test('An unfindable row immediately restores temporary pagination and opens the fallback menu', t => {
  const f = createSidebarRevealFixture(t);
  const toggles = [];
  function commit(paged) {
    f.commit({
      items: paged ? [{ type: 'show-more', groupId: 'unknown' }] : [],
      onTogglePagination(gid) { toggles.push(gid); f.listEl.scrollTop = 20; commit(!paged); }
    });
  }
  commit(true);
  f.click();
  f.frame(2);
  assert.deepEqual(toggles, ['unknown', 'unknown']);
  assert.equal(f.events.length, 0);
  const fallback = f.getOptionsMenu();
  assert.equal(fallback.hidden, false);
  assert.match(fallback.innerHTML, /Copy Conversation ID/);
  assert.equal(f.listEl.scrollTop, 173);
});

for (const action of ['four-frame timeout', 'close', 'teardown']) {
  test('Pending row mount releases scroll and frame callbacks on ' + action, t => {
    const f = createSidebarRevealFixture(t);
    const items = Array.from({ length: 41 }, (_, i) => ({ type: 'row', cascadeId: i === 40 ? f.cid : String(i) }));
    f.commit({ items }, { getVirtualItems: () => [], scrollToIndex() {} });
    f.click();
    assert.equal(f.listEl.scrollTop, 40 * 36 - 200);
    f.frame(3);
    assert.ok(f.activeRafs.size > 0);
    if (action === 'teardown') f.cleanup();
    else if (action === 'close') f.sandbox.__ag_set_activity_view_open(false);
    else {
      f.frame();
      assert.match(f.getOptionsMenu().innerHTML, /Copy Conversation ID/);
    }
    assert.equal(f.activeRafs.size, 0);
    assert.equal(f.listEl.scrollTop, 173);
    assert.equal(f.events.length, 0);
  });
}

test('Native Rename keeps the revealed row while Activity View is temporarily closed', t => {
  const f = createSidebarRevealFixture(t);
  f.commit({ items: [{ type: 'row', cascadeId: f.cid }], onTogglePagination() {} });
  f.click();
  const row = f.mount();
  f.frame();
  const observer = f.observers.find(o => o.target === row);
  const input = f.makeEl('input');
  row.renameInput = input;
  observer.cb();
  assert.equal(f.docAttrs.has('data-ag-activity-open'), false);
  f.tick(2000);
  assert.equal(f.listEl.scrollTop, 0);
  row.renameInput = null;
  observer.cb();
  assert.equal(f.docAttrs.get('data-ag-activity-open'), 'true');
  f.tick(750);
  assert.equal(f.listEl.scrollTop, 173);
});

test('A persistent native overlay releases the revealed sidebar at the two-minute deadline', t => {
  const f = createSidebarRevealFixture(t);
  f.commit({ items: [{ type: 'row', cascadeId: f.cid }], onTogglePagination() {} });
  f.click();
  f.mount();
  f.frame();
  f.overlays.add('[data-child-overlay-open]');
  f.tick(119750);
  assert.equal(f.listEl.scrollTop, 0);
  f.tick(250);
  assert.equal(f.listEl.scrollTop, 173);
});

test('macOS Electron native OS context menu session (endMenuSession child fiber) holds revealed row open until closed', t => {
  const f = createSidebarRevealFixture(t);
  f.storeState.trajectorySummaries.summaries[f.cid].annotations.projectId = 'proj-native';
  let collapsed = true;
  const sessionChild = { memoizedProps: { endMenuSession() {}, resolveOpenItems() {} }, sibling: null };
  const fgFiber = { memoizedProps: { items: () => [] }, child: { memoizedProps: {}, sibling: sessionChild }, return: null };
  const sync = () => {
    f.commit(
      {
        items: collapsed
          ? [{ type: 'header', id: 'header-proj-native', label: 'self-media', isCollapsed: true }]
          : [
              { type: 'header', id: 'header-proj-native', label: 'self-media', isCollapsed: false },
              { type: 'row', cascadeId: f.cid }
            ],
        onToggleCollapseSection(key) {
          if (key === 'proj-native') {
            collapsed = !collapsed;
            sync();
          }
        }
      },
      [
        {
          getVirtualItems: () => [],
          scrollToIndex() {
            f.listEl.scrollTop = 420;
            const row = f.mount();
            // Electron exposes the menu session as a child fiber of the context menu wrapper.
            row.__reactFiber$native = { memoizedProps: {}, return: fgFiber };
          }
        }
      ]
    );
  };
  sync();
  f.click();
  assert.equal(collapsed, false);
  f.frame(3);
  assert.equal(f.events.length, 1);

  // The OS menu stays open for five seconds without a DOM menu.
  f.tick(5000);
  assert.equal(collapsed, false);
  assert.equal(f.listEl.scrollTop, 420);

  // Dismiss the OS menu by unmounting its session child.
  fgFiber.child.sibling = null;
  f.tick(500);
  assert.equal(collapsed, false);
  f.tick(500);
  assert.equal(collapsed, true);
  assert.equal(f.listEl.scrollTop, 173);
});


test('PR #20 review fixes: Redux slice O(1) skip & closed fast scan, sqliteAvailable=false stop-loop, pending timer/rAF cleanup & safe cid navigation', () => {
  // A. activity-previews returns sqliteAvailable: false when DatabaseSync is unavailable (Node < 22.13)
  const noSqliteReader = createActivityPreviewReader({ getDatabaseSync: () => null });
  const noSqlRes = noSqliteReader.getActivityPreviews(['11111111-1111-1111-1111-111111111111'], os.tmpdir());
  assert.deepEqual(noSqlRes, { ok: true, sqliteAvailable: false, previews: {} });

  // B. Runtime checks: slice skip, closed fast scan, sqliteAvailable=false stop-loop, timer/rAF cleanup, safe cid selector
  const nowSec = Math.floor(Date.now() / 1000);
  const cid1 = '11111111-1111-1111-1111-111111111111';
  const cidOdd = 'custom"]unsafe-id';
  const summaries = {
    [cid1]: {
      summary: 'Held Priority Chat',
      status: 1,
      lastModifiedTime: { seconds: String(nowSec - 10), nanos: 0 },
      annotations: { lastUserViewTime: { seconds: String(nowSec - 300), nanos: 0 } },
      trajectoryMetadata: { projectId: 'outside-of-project' }
    }
  };
  const topLevel = { [cid1]: true };
  for (let i = 0; i < 12; i++) {
    const id = `22222222-2222-2222-2222-${String(i).padStart(12, '0')}`;
    topLevel[id] = true;
    summaries[id] = {
      summary: `Recent Chat ${i}`,
      status: 1,
      lastModifiedTime: { seconds: String(nowSec - 100 - i * 10), nanos: 0 },
      annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } },
      trajectoryMetadata: { projectId: 'outside-of-project' }
    };
  }
  const h = createActivityViewHarness({
    version: '1.4.4-pr20',
    nowSec,
    withRouter: false,
    storeState: {
      inputDrafts: { text: '' },
      sideBar: { isOpen: true },
      conversation: { convoState: { cascadeId: '' }, localLastViewedTimes: {} },
      sidebarProjects: { projects: [] },
      trajectorySummaries: {
        indexes: { topLevel, active: {}, pinned: {}, archived: {}, serverUnread: { [cid1]: true }, hasWaitingSteps: {} },
        summaries
      }
    },
    onQuerySelector: (sel) => {
      if (sel.includes('unsafe-id')) throw new Error('DOMException: invalid selector');
      return undefined;
    },
    defaultRect: { left: 10, top: 10, right: 200, bottom: 50, width: 190, height: 40 }
  });
  h.addNativeRow(cid1);
  const nativeRowOdd = h.addNativeRow(cidOdd, { hasLink: true });
  const { sandbox, storeState, previewRequests, activeTimeouts, activeRafs } = h;

  // 1. Closed fast scan sets attention dot WITHOUT creating #ag-activity-view panel
  const toggleBtn = h.getToggleBtn();
  assert.ok(toggleBtn && toggleBtn.innerHTML.includes('ag-av-toggle-dot'));
  assert.equal(h.getPanel(), undefined, 'Closed fast scan should not mount panel DOM');

  // 2. Unrelated Redux dispatches (e.g. typing in inputDrafts) skip scheduleRender in O(1)
  const rafBefore = h.rafScheduleCount;
  for (let i = 0; i < 20; i++) {
    storeState.inputDrafts = { text: 'typing ' + i };
    h.notifyStore();
  }
  assert.equal(h.rafScheduleCount, rafBefore, 'Unrelated Redux slices must not schedule any render');

  // 3. Open Activity View, deliver sqliteAvailable: false -> stops ALL future preview RPC requests!
  sandbox.__ag_set_activity_view_open(true);
  const panel = h.getPanel();
  assert.equal(previewRequests.length, 1);

  sandbox.__ag_on_activity_previews(previewRequests[0].reqId, { ok: true, sqliteAvailable: false, previews: {} });
  panel.dispatch('click', { target: { closest: (s) => (s === '.ag-av-more-btn' ? {} : null) } });
  assert.equal(sandbox.__ag_get_activity_view_state().visibleLimit, 20);
  assert.equal(previewRequests.length, 1, 'No further preview RPCs may fire after sqliteAvailable === false');

  // 4. Safe non-UUID cid navigation does not throw invalid selector error and clicks matching native row link
  panel.dispatch('click', {
    target: {
      closest: (s) =>
        s === '.ag-av-card[data-cascade-id]'
          ? { getAttribute: (k) => (k === 'data-cascade-id' ? cidOdd : k === 'data-mod-sec' ? '0' : null) }
          : null
    }
  });
  assert.equal(nativeRowOdd.linkClicked, true, 'Non-UUID cid navigation must safely traverse rows instead of interpolating raw selector');

  // 5. Cleanup cancels pending rAF cleanly
  h.autoFlushRaf = false;
  storeState.trajectorySummaries = { ...storeState.trajectorySummaries };
  h.notifyStore();
  assert.equal(activeRafs.size, 1, 'Pending rAF should be queued before cleanup');
  h.cleanup();
  assert.equal(activeRafs.size, 0, 'Cleanup must cancel pending requestAnimationFrame');
  assert.equal(activeTimeouts.size, 0, 'Cleanup must clear all pending timeouts');

  // 6. Cleanup also explicitly clears active 6s preview request timeouts while in-flight
  const h2 = createActivityViewHarness({
    version: '1.4.4-pr20-inflight',
    nowSec,
    storeState
  });
  h2.sandbox.__ag_set_activity_view_open(true);
  assert.ok(
    Array.from(h2.activeTimeouts.values()).some((t) => t.delay === 6000),
    'Opening Activity View must register a 6000ms pending preview timeout while RPC is in-flight'
  );
  h2.cleanup();
  assert.equal(h2.activeTimeouts.size, 0, 'Cleanup must clear every pending 6000ms preview timeout');
});

test('Unmounted-card fallback to native sidebar inline rename scrolls/focuses/selects input, restores panel, and preserves session state', () => {
  // When the target card is NOT mounted in the Activity View DOM (panel.querySelectorAll returns no matching card),
  // Rename falls back to the native sidebar row input: temporarily hiding Activity View with { preserveSessionState: true },
  // scrolling/focusing/selecting the native input, and restoring Activity View with pagination & held-read state intact.
  const nowSec = Math.floor(Date.now() / 1000);
  const cid1 = '11111111-1111-1111-1111-111111111111';
  const summaries = {
    [cid1]: {
      summary: 'Held Priority Chat',
      status: 1,
      lastModifiedTime: { seconds: String(nowSec - 10), nanos: 0 },
      annotations: { lastUserViewTime: { seconds: String(nowSec - 300), nanos: 0 } },
      trajectoryMetadata: { projectId: 'outside-of-project' }
    }
  };
  const topLevel = { [cid1]: true };
  for (let i = 0; i < 12; i++) {
    const id = `22222222-2222-2222-2222-${String(i).padStart(12, '0')}`;
    topLevel[id] = true;
    summaries[id] = {
      summary: `Recent Chat ${i}`,
      status: 1,
      lastModifiedTime: { seconds: String(nowSec - 100 - i * 10), nanos: 0 },
      annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } },
      trajectoryMetadata: { projectId: 'outside-of-project' }
    };
  }
  const h = createActivityViewHarness({
    version: '1.5.2-fallback-rename',
    nowSec,
    indexes: { topLevel, serverUnread: { [cid1]: true } },
    summaries,
    defaultRect: { left: 10, top: 10, right: 200, bottom: 50, width: 190, height: 40 }
  });
  const nativeRow = h.addNativeRow(cid1);
  const { sandbox, docAttrs, observers } = h;

  sandbox.__ag_set_activity_view_open(true);
  const panel = h.getPanel();

  // Expand pagination (visibleLimit -> 20) and click cid1 so it is held read in Priority (revealing Clear read chats)
  panel.dispatch('click', { target: { closest: (s) => (s === '.ag-av-more-btn' ? {} : null) } });
  assert.equal(sandbox.__ag_get_activity_view_state().visibleLimit, 20);
  panel.dispatch('click', {
    target: {
      closest: (s) =>
        s === '.ag-av-card[data-cascade-id]'
          ? { getAttribute: (k) => (k === 'data-cascade-id' ? cid1 : k === 'data-mod-sec' ? String(nowSec - 10) : null) }
          : null
    }
  });
  assert.ok(panel.innerHTML.includes('ag-activity-clear-read-btn'));

  // Trigger right-click on unmounted card -> Rename mounts <input> in nativeRow -> falls back to native sidebar rename
  panel.dispatch('contextmenu', {
    clientX: 100,
    clientY: 200,
    target: { closest: (s) => (s === '.ag-av-card[data-cascade-id]' ? { getAttribute: (k) => (k === 'data-cascade-id' ? cid1 : null) } : null) }
  });
  const rowObs = observers.find((o) => o.target === nativeRow);
  assert.ok(rowObs, 'Rename watcher observer must attach to nativeRow');

  let focusedRename = false;
  let selectedRename = false;
  nativeRow.renameInput = {
    focus() { focusedRename = true; },
    select() { selectedRename = true; }
  };
  rowObs.cb();
  assert.equal(docAttrs.get('data-ag-activity-open'), undefined, 'Unmounted-card fallback should temporarily close Activity View to expose native Rename input');
  assert.equal(nativeRow.scrolledIntoView, true);
  assert.equal(focusedRename, true);
  assert.equal(selectedRename, true);

  // Finish native rename -> automatically restores Activity View with preserveSessionState: true
  nativeRow.renameInput = null;
  rowObs.cb();
  assert.equal(docAttrs.get('data-ag-activity-open'), 'true', 'Activity View should automatically restore after native fallback Rename finishes');
  assert.equal(sandbox.__ag_get_activity_view_state().visibleLimit, 20, 'Fallback Rename must preserve visibleLimit pagination');
  assert.ok(panel.innerHTML.includes('ag-activity-clear-read-btn'), 'Fallback Rename must preserve held-read Priority state');

  h.cleanup();
});

test('cdp-bridge __agRequestActivityPreviews guard replies immediately when reader missing or module disabled, and forwards sqliteAvailable=false', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cdp-av-guard-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  let targetList = [];

  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(targetList));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  fs.writeFileSync(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

  const socketsByUrl = new Map();
  const OrigWebSocket = globalThis.WebSocket;

  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.listeners = new Map();
      this.evalExpressions = [];
      socketsByUrl.set(url, this);
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    _emit(type, evt) {
      const fns = this.listeners.get(type);
      if (!fns) return;
      for (const fn of [...fns]) fn(evt);
    }
    emitCdpEvent(payload) {
      this._emit('message', { data: JSON.stringify(payload) });
    }
    send(raw) {
      const req = JSON.parse(raw);
      if (req.method === 'Runtime.evaluate') {
        this.evalExpressions.push(String(req.params?.expression || ''));
      }
      queueMicrotask(() => {
        if (this.readyState !== FakeWebSocket.OPEN) return;
        let result = {};
        if (req.method === 'Runtime.evaluate') {
          const expr = String(req.params?.expression || '');
          if (expr.includes('window.__APP_CONFIG__')) result = { result: { value: true } };
          else if (expr.includes('data-ag-theme-mode')) result = { result: { value: 'dark' } };
          else result = { result: { value: true } };
        } else if (req.method === 'Page.addScriptToEvaluateOnNewDocument') {
          result = { identifier: `doc-${req.id}` };
        }
        this._emit('message', { data: JSON.stringify({ id: req.id, result }) });
      });
    }
    close() {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      this._emit('close', {});
    }
  }

  const waitUntil = async (pred, timeoutMs = 1500) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
  };

  let manager1 = null;
  let manager2 = null;
  try {
    globalThis.WebSocket = FakeWebSocket;
    const hostWsUrl = `ws://127.0.0.1:${port}/devtools/page/HOST_AV_1`;
    targetList = [
      {
        id: 'HOST_AV_1',
        type: 'page',
        title: 'Antigravity',
        url: `https://127.0.0.1:${port}/c/conv-1`,
        webSocketDebuggerUrl: hostWsUrl
      }
    ];

    let activityViewEnabled = false;
    const makeBundleCtrl = () => ({
      rebuildBundleIfNeeded: () => false,
      getState: () => ({
        cachedInjectScript: 'window.__ag_test = 1;',
        cachedPatchVersion: '1.4.4-test',
        activeConfig: {
          enabled: true,
          allowedOrigins: ['http://127.0.0.1', 'https://127.0.0.1'],
          modules: { metrics: false, sshRemote: false, promptSuggestions: false, activityView: activityViewEnabled },
          endpoints: [
            {
              channel: 'stable',
              portFile,
              fallbackPort: null,
              channelInstalled: true,
              conversationsDir: tmpDir,
              lsLogFile: ''
            }
          ]
        }
      })
    });

    // 1. No activityPreviewReader -> immediate guard reply with ok:false, sqliteAvailable:false
    manager1 = createCdpManager({
      bundleCtrl: makeBundleCtrl(),
      metricsReader: { parseConversationMetrics: () => null },
      activityPreviewReader: null,
      hasSqlite: () => false,
      runOnce: false,
      safeMode: true
    });
    await manager1.sync();
    const ws1 = socketsByUrl.get(hostWsUrl);
    assert.ok(ws1);
    ws1.emitCdpEvent({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agRequestActivityPreviews',
        payload: JSON.stringify({ reqId: 'req-no-reader', cascadeIds: ['11111111-1111-1111-1111-111111111111'] })
      }
    });
    await waitUntil(() => ws1.evalExpressions.some((e) => e.includes('"req-no-reader"')));
    const reply1 = ws1.evalExpressions.find((e) => e.includes('"req-no-reader"'));
    assert.ok(reply1.includes('"ok":false'));
    assert.ok(reply1.includes('"sqliteAvailable":false'));
    assert.ok(reply1.includes('"previews":{}'));
    manager1.closeAll();
    manager1 = null;

    // 2. Reader present (Node < 22.13, getDatabaseSync -> null):
    //    (a) when module disabled -> guard replies ok:false, sqliteAvailable:true
    //    (b) when module enabled -> reader replies ok:true, sqliteAvailable:false
    socketsByUrl.clear();
    const noSqliteReader = createActivityPreviewReader({ getDatabaseSync: () => null });
    manager2 = createCdpManager({
      bundleCtrl: makeBundleCtrl(),
      metricsReader: { parseConversationMetrics: () => null },
      activityPreviewReader: noSqliteReader,
      hasSqlite: () => false,
      runOnce: false,
      safeMode: true
    });
    await manager2.sync();
    const ws2 = socketsByUrl.get(hostWsUrl);
    assert.ok(ws2);

    ws2.emitCdpEvent({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agRequestActivityPreviews',
        payload: JSON.stringify({ reqId: 'req-disabled', cascadeIds: ['11111111-1111-1111-1111-111111111111'] })
      }
    });
    await waitUntil(() => ws2.evalExpressions.some((e) => e.includes('"req-disabled"')));
    const replyDisabled = ws2.evalExpressions.find((e) => e.includes('"req-disabled"'));
    assert.ok(replyDisabled.includes('"ok":false'));
    assert.ok(replyDisabled.includes('"previews":{}'));

    activityViewEnabled = true;
    ws2.emitCdpEvent({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agRequestActivityPreviews',
        payload: JSON.stringify({ reqId: 'req-no-sqlite', cascadeIds: ['11111111-1111-1111-1111-111111111111'] })
      }
    });
    await waitUntil(() => ws2.evalExpressions.some((e) => e.includes('"req-no-sqlite"')));
    const replyNoSqlite = ws2.evalExpressions.find((e) => e.includes('"req-no-sqlite"'));
    assert.ok(replyNoSqlite.includes('"ok":true'));
    assert.ok(replyNoSqlite.includes('"sqliteAvailable":false'));
    assert.ok(replyNoSqlite.includes('"previews":{}'));
  } finally {
    if (manager1) manager1.closeAll();
    if (manager2) manager2.closeAll();
    globalThis.WebSocket = OrigWebSocket;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Intra-section drag-and-drop reordering: pure helpers, same-section reorder, cross-section guard, persistence, and reset', () => {
  const h = loadActivityPureHelpers();

  // 1. Pure helpers
  assert.equal(h.getActivitySectionKey({ kind: 'priority' }), 'priority');
  assert.equal(h.getActivitySectionKey({ kind: 'pinned' }), 'pinned');
  assert.equal(h.getActivitySectionKey({ kind: 'recent', relativeDay: 'earlier', dayStart: null }), 'recent:earlier');
  const dayKey = h.getActivitySectionKey({ kind: 'recent', relativeDay: 'today', dayStart: new Date(2026, 11, 4, 0, 0, 0).getTime() });
  assert.equal(dayKey, 'recent:day:2026-12-04');

  // Reorder before / after & no-op
  assert.deepEqual(Array.from(h.reorderActivitySectionIds(['a', 'b', 'c'], 'c', 'a', 'before')), ['c', 'a', 'b']);
  assert.deepEqual(Array.from(h.reorderActivitySectionIds(['a', 'b', 'c'], 'a', 'c', 'after')), ['b', 'c', 'a']);
  assert.equal(h.reorderActivitySectionIds(['a', 'b', 'c'], 'a', 'b', 'before'), null);
  assert.equal(h.reorderActivitySectionIds(['a', 'b', 'c'], 'a', 'a', 'before'), null);

  // New items not yet in saved order stay at top in natural order, saved items preserve relative custom order
  const applied = h.applyActivitySectionOrder(
    [{ id: 'new1' }, { id: 'a' }, { id: 'b' }, { id: 'c' }],
    ['c', 'a', 'b']
  );
  assert.deepEqual(Array.from(applied).map((x) => x.id), ['new1', 'c', 'a', 'b']);

  // 2. Runtime VM drag-and-drop test
  const nowSec = Math.floor(Date.now() / 1000);
  const pinA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1';
  const pinB = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2';
  const pinC = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3';
  const todayX = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1';

  const harness = createActivityViewHarness({
    version: '1.5.2-dnd',
    nowSec,
    localLastViewedTimes: { [pinA]: nowSec, [pinB]: nowSec, [pinC]: nowSec, [todayX]: nowSec },
    indexes: {
      topLevel: { [pinA]: true, [pinB]: true, [pinC]: true, [todayX]: true },
      pinned: { [pinA]: true, [pinB]: true, [pinC]: true }
    },
    summaries: {
      [pinA]: { summary: 'Pinned A', status: 1, lastModifiedTime: { seconds: String(nowSec - 10), nanos: 0 }, annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } }, trajectoryMetadata: { projectId: 'outside-of-project' } },
      [pinB]: { summary: 'Pinned B', status: 1, lastModifiedTime: { seconds: String(nowSec - 20), nanos: 0 }, annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } }, trajectoryMetadata: { projectId: 'outside-of-project' } },
      [pinC]: { summary: 'Pinned C', status: 1, lastModifiedTime: { seconds: String(nowSec - 30), nanos: 0 }, annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } }, trajectoryMetadata: { projectId: 'outside-of-project' } },
      [todayX]: { summary: 'Today X', status: 1, lastModifiedTime: { seconds: String(nowSec - 40), nanos: 0 }, annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } }, trajectoryMetadata: { projectId: 'outside-of-project' } }
    },
    activityView: { showPriority: true, showPinned: true, showScheduled: false, unreadOnly: false }
  });
  const { sandbox, storageMap } = harness;

  sandbox.__ag_set_activity_view_open(true);
  const panel = harness.getPanel();
  assert.ok(panel.innerHTML.includes('draggable="true"'));
  assert.ok(panel.innerHTML.indexOf('Pinned A') < panel.innerHTML.indexOf('Pinned B'));
  assert.ok(panel.innerHTML.indexOf('Pinned B') < panel.innerHTML.indexOf('Pinned C'));

  const mkCardStub = (cid, sectionKey, top = 100) => {
    const attrs = new Map([['data-cascade-id', cid], ['data-section-key', sectionKey]]);
    return {
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      getBoundingClientRect: () => ({ left: 0, top, right: 260, bottom: top + 60, width: 260, height: 60 }),
      closest(sel) {
        if (sel === '.ag-av-card[data-cascade-id]' || sel === '.ag-av-card[data-drop-pos]') return this;
        return null;
      }
    };
  };

  // Drag Pinned C before Pinned A (within 'pinned' section)
  const cardC = mkCardStub(pinC, 'pinned', 220);
  const cardA = mkCardStub(pinA, 'pinned', 100);
  panel.dispatch('dragstart', { target: cardC, dataTransfer: { effectAllowed: '', setData() {} } });
  assert.equal(panel.getAttribute('data-dragging'), 'true');
  let dragOverAllowed = false;
  panel.dispatch('dragover', {
    target: cardA,
    clientY: 110,
    preventDefault() { dragOverAllowed = true; },
    dataTransfer: { dropEffect: '' }
  });
  assert.equal(dragOverAllowed, true);
  assert.equal(cardA.getAttribute('data-drop-pos'), 'before');
  panel.dispatch('drop', { target: cardA, clientY: 110 });
  panel.dispatch('dragend', { target: cardC });

  assert.deepEqual(Array.from(sandbox.__ag_get_activity_view_state().sectionOrder.pinned), [pinC, pinA, pinB]);
  assert.deepEqual(JSON.parse(storageMap.get('ag-activity-section-order-v1')).pinned, [pinC, pinA, pinB]);
  assert.ok(panel.innerHTML.indexOf('Pinned C') < panel.innerHTML.indexOf('Pinned A'));
  assert.ok(panel.innerHTML.indexOf('Pinned A') < panel.innerHTML.indexOf('Pinned B'));

  // Cross-section drag (Pinned C -> Today X) must be rejected
  const todayKey = h.getActivitySectionKey({ kind: 'recent', relativeDay: 'today', dayStart: Date.now() });
  const cardToday = mkCardStub(todayX, todayKey, 300);
  panel.dispatch('dragstart', { target: cardC, dataTransfer: { effectAllowed: '', setData() {} } });
  let crossAllowed = false;
  panel.dispatch('dragover', {
    target: cardToday,
    clientY: 310,
    preventDefault() { crossAllowed = true; },
    dataTransfer: { dropEffect: '' }
  });
  assert.equal(crossAllowed, false, 'Cross-section drop must not be allowed');
  panel.dispatch('drop', { target: cardToday, clientY: 310 });
  panel.dispatch('dragend', { target: cardC });
  assert.deepEqual(Array.from(sandbox.__ag_get_activity_view_state().sectionOrder.pinned), [pinC, pinA, pinB]);

  // Options menu surfaces Reset custom order and clears custom order cleanly
  panel.dispatch('click', {
    target: { closest: (sel) => (sel === '#ag-activity-options-btn' ? harness.makeEl('button', 'ag-activity-options-btn') : null) }
  });
  const optMenu = harness.getOptionsMenu();
  assert.ok(optMenu.innerHTML.includes('Reset custom order'));
  optMenu.dispatch('click', {
    target: {
      closest: (sel) =>
        sel === 'button[data-av-act]'
          ? { disabled: false, getAttribute: (k) => (k === 'data-av-act' ? 'reset-order' : null) }
          : null
    }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.__ag_get_activity_view_state().sectionOrder)), {});
  assert.ok(panel.innerHTML.indexOf('Pinned A') < panel.innerHTML.indexOf('Pinned B'));
  assert.ok(panel.innerHTML.indexOf('Pinned B') < panel.innerHTML.indexOf('Pinned C'));

  harness.cleanup();
});

test('Renaming a conversation in Activity View stays in Activity View via inline rename input and forwards commit/cancel to native input', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const cid = '99999999-9999-9999-9999-999999999991';
  const h = createActivityViewHarness({
    version: '1.5.2-inline-rename',
    nowSec,
    localLastViewedTimes: { [cid]: nowSec },
    indexes: { topLevel: { [cid]: true } },
    summaries: {
      [cid]: {
        summary: 'Original Chat Title',
        status: 1,
        lastModifiedTime: { seconds: String(nowSec - 15), nanos: 0 },
        annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } },
        trajectoryMetadata: { projectId: 'outside-of-project' }
      }
    }
  });
  const nativeRow = h.addNativeRow(cid);
  const { sandbox, docAttrs, observers } = h;
  const nativeEvents = [];

  sandbox.__ag_set_activity_view_open(true);
  const panel = h.getPanel();
  // Simulate a real mounted Activity View card with .ag-av-title
  const cardTop = h.makeEl('div');
  const titleEl = h.makeEl('span');
  titleEl.textContent = 'Original Chat Title';
  cardTop.appendChild(titleEl);
  const liveCard = h.makeEl('div');
  liveCard.setAttribute('data-cascade-id', cid);
  liveCard.setAttribute('draggable', 'true');
  liveCard.appendChild(cardTop);
  liveCard.querySelector = (sel) => (sel === '.ag-av-title' ? titleEl : null);
  panel.querySelectorAll = (sel) => (sel === '.ag-av-card[data-cascade-id]' ? [liveCard] : []);

  // Right-click card -> forwards contextmenu -> Antigravity mounts native rename input
  panel.dispatch('contextmenu', {
    clientX: 120,
    clientY: 200,
    target: { closest: (sel) => (sel === '.ag-av-card[data-cascade-id]' ? liveCard : null) }
  });
  nativeRow.renameInput = {
    value: 'Original Chat Title',
    dispatchEvent(ev) {
      nativeEvents.push({ type: ev.type, key: ev.key, value: this.value });
      return true;
    }
  };
  const rowObs = observers.find((o) => o.target === nativeRow);
  assert.ok(rowObs);
  rowObs.cb();

  // Activity View MUST stay open! Inline proxy input must be mounted & focused inside cardTop!
  assert.equal(docAttrs.get('data-ag-activity-open'), 'true', 'Activity View must stay open during Rename');
  assert.equal(liveCard.getAttribute('data-renaming'), 'true');
  assert.equal(liveCard.getAttribute('draggable'), 'false');
  assert.equal(titleEl.style.display, 'none');
  const proxyInput = cardTop.children.find((c) => c.tagName === 'INPUT');
  assert.ok(proxyInput, 'Inline rename proxy input should be mounted inside the Activity View card');
  assert.equal(proxyInput.value, 'Original Chat Title');
  assert.equal(proxyInput.focused, true);
  assert.equal(proxyInput.selected, true);

  // Typing & pressing Enter syncs value and dispatches input + Enter keydown to native input, keeping Activity View open
  proxyInput.value = 'Renamed Title';
  proxyInput.dispatch('input');
  proxyInput.dispatch('keydown', { key: 'Enter', code: 'Enter', isComposing: false });
  assert.equal(nativeRow.renameInput.value, 'Renamed Title');
  assert.ok(nativeEvents.some((e) => e.type === 'input' && e.value === 'Renamed Title'));
  assert.ok(nativeEvents.some((e) => e.type === 'keydown' && e.key === 'Enter'));
  assert.equal(docAttrs.get('data-ag-activity-open'), 'true', 'Activity View must remain open after Rename commits');
  assert.equal(liveCard.getAttribute('data-renaming'), null);
  assert.equal(titleEl.style.display, '');

  h.cleanup();
});

test('PR #34 review fixes: capture keydown ignores rename input, IME Escape/Enter guarded, interrupted rename & close reset activeInlineRename, single-card section not draggable', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const cidA = 'aaaaaaaa-1111-1111-1111-111111111111';
  const cidB = 'bbbbbbbb-2222-2222-2222-222222222222';
  const h = createActivityViewHarness({
    version: '1.5.2-pr34-review',
    nowSec,
    flatFiber: true,
    localLastViewedTimes: { [cidA]: nowSec, [cidB]: nowSec },
    indexes: { topLevel: { [cidA]: true, [cidB]: true }, pinned: { [cidA]: true } },
    summaries: {
      [cidA]: { summary: 'Solo Pinned A', status: 1, lastModifiedTime: { seconds: String(nowSec - 10), nanos: 0 }, annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } }, trajectoryMetadata: { projectId: 'outside-of-project' } },
      [cidB]: { summary: 'Solo Today B', status: 1, lastModifiedTime: { seconds: String(nowSec - 20), nanos: 0 }, annotations: { lastUserViewTime: { seconds: String(nowSec), nanos: 0 } }, trajectoryMetadata: { projectId: 'outside-of-project' } }
    },
    activityView: { showPriority: true, showPinned: true, showScheduled: false, unreadOnly: false }
  });
  const nativeRowA = h.addNativeRow(cidA);
  h.addNativeRow(cidB);
  const { sandbox, winListeners, observers, navigated, activeTimeouts: timers, storeState } = h;
  const nativeEventsA = [];

  sandbox.__ag_set_activity_view_open(true);
  const panel = h.getPanel();

  // 1. Single-card sections (1 pinned card, 1 today card) MUST NOT render draggable="true"
  assert.ok(!panel.innerHTML.includes('draggable="true"'), 'Single-card sections must not be draggable');

  // Mount live card A for inline rename tests
  const cardTopA = h.makeEl('div');
  const titleElA = h.makeEl('span');
  titleElA.textContent = 'Solo Pinned A';
  cardTopA.appendChild(titleElA);
  const liveCardA = h.makeEl('div');
  liveCardA.setAttribute('data-cascade-id', cidA);
  liveCardA.setAttribute('data-section-key', 'pinned');
  liveCardA.appendChild(cardTopA);
  liveCardA.closest = (sel) => (sel === '.ag-av-card[data-cascade-id]' ? liveCardA : null);
  liveCardA.querySelector = (sel) => (sel === '.ag-av-title' ? titleElA : null);

  const liveCardB = h.makeEl('div');
  liveCardB.setAttribute('data-cascade-id', cidB);
  liveCardB.closest = (sel) => (sel === '.ag-av-card[data-cascade-id]' ? liveCardB : null);
  panel.querySelectorAll = (sel) => (sel === '.ag-av-card[data-cascade-id]' ? [liveCardA, liveCardB] : []);

  // Dragstart on single-card section must be blocked
  let dragPrevented = false;
  panel.dispatch('dragstart', {
    target: liveCardA,
    preventDefault() { dragPrevented = true; },
    dataTransfer: { effectAllowed: '', setData() {} }
  });
  assert.equal(dragPrevented, true, 'Single-card section dragstart must be prevented');
  assert.equal(panel.getAttribute('data-dragging'), null);

  // Enter inline rename on Card A
  panel.dispatch('contextmenu', { clientX: 100, clientY: 120, target: liveCardA });
  nativeRowA.renameInput = {
    value: 'Solo Pinned A',
    dispatchEvent(ev) { nativeEventsA.push({ type: ev.type, key: ev.key, value: this.value }); return true; }
  };
  observers.find((o) => o.target === nativeRowA).cb();
  const proxyInput = cardTopA.children.find((c) => c.tagName === 'INPUT');
  assert.ok(proxyInput, 'Proxy input should mount inside Card A');

  // 2. Capture-phase window keydown (Space & Enter) on proxyInput MUST NOT preventDefault or navigate!
  const keyFns = winListeners.get('keydown') || [];
  let spacePrevented = false;
  let enterPrevented = false;
  for (const fn of keyFns) {
    fn({ key: ' ', code: 'Space', target: proxyInput, preventDefault() { spacePrevented = true; }, stopPropagation() {} });
    fn({ key: 'Enter', code: 'Enter', target: proxyInput, preventDefault() { enterPrevented = true; }, stopPropagation() {} });
  }
  assert.equal(spacePrevented, false, 'Capture keydown must not intercept Space inside rename input');
  assert.equal(enterPrevented, false, 'Capture keydown must not intercept Enter inside rename input');
  assert.equal(navigated.length, 0, 'Capture keydown must not navigate while renaming');

  // 3. Chinese IME composition (isComposing / keyCode 229) on Escape & Enter MUST NOT exit rename!
  proxyInput.dispatch('keydown', { key: 'Escape', code: 'Escape', isComposing: true });
  proxyInput.dispatch('keydown', { key: 'Escape', code: 'Escape', keyCode: 229 });
  proxyInput.dispatch('keydown', { key: 'Enter', code: 'Enter', keyCode: 229 });
  assert.equal(liveCardA.getAttribute('data-renaming'), 'true', 'IME Escape/Enter must not exit inline rename');

  // 4. Interrupting Card A rename by right-clicking Card B MUST reset activeInlineRename so renderNow() is NOT locked!
  panel.dispatch('contextmenu', { clientX: 100, clientY: 220, target: liveCardB });
  assert.equal(liveCardA.getAttribute('data-renaming'), null, 'Interrupted rename must clean up Card A');
  assert.ok(nativeEventsA.some((e) => e.type === 'keydown' && e.key === 'Escape'), 'Interrupted rename must cancel hidden native input');
  storeState.trajectorySummaries = {
    ...storeState.trajectorySummaries,
    summaries: {
      ...storeState.trajectorySummaries.summaries,
      [cidB]: { ...storeState.trajectorySummaries.summaries[cidB], summary: 'Updated After Interrupt' }
    }
  };
  h.notifyStore();
  assert.ok(panel.innerHTML.includes('Updated After Interrupt'), 'renderNow() must NOT be locked after interrupted rename');

  // 5. Closing Activity View via setActivityOpen(false) while renaming MUST clean up rename state cleanly
  panel.dispatch('contextmenu', { clientX: 100, clientY: 120, target: liveCardA });
  observers.findLast((o) => o.target === nativeRowA).cb();
  assert.equal(liveCardA.getAttribute('data-renaming'), 'true');
  sandbox.__ag_set_activity_view_open(false);
  assert.equal(liveCardA.getAttribute('data-renaming'), null, 'Closing Activity View must clean up inline rename');
  sandbox.__ag_set_activity_view_open(true);
  storeState.trajectorySummaries = {
    ...storeState.trajectorySummaries,
    summaries: {
      ...storeState.trajectorySummaries.summaries,
      [cidB]: { ...storeState.trajectorySummaries.summaries[cidB], summary: 'Updated After Reopen' }
    }
  };
  h.notifyStore();
  assert.ok(panel.innerHTML.includes('Updated After Reopen'), 'renderNow() must work normally after closing during rename');

  // 6. finishRename() must NOT prematurely cancel the 60ms verifyNativeTimer unmount fallback
  nativeEventsA.length = 0;
  timers.clear();
  panel.dispatch('contextmenu', { clientX: 100, clientY: 120, target: liveCardA });
  observers.findLast((o) => o.target === nativeRowA).cb();
  const proxyInput2 = cardTopA.children.find((c) => c.tagName === 'INPUT');
  assert.ok(proxyInput2, 'Second rename proxy input should mount');
  proxyInput2.value = 'Checked Title';
  proxyInput2.dispatch('input');
  proxyInput2.dispatch('keydown', { key: 'Enter', code: 'Enter', isComposing: false });
  const verifyEntry = Array.from(timers.values()).find((t) => t.delay === 60);
  assert.ok(verifyEntry, '60ms native unmount check timer must survive finishRename()');
  assert.equal(nativeEventsA.some((e) => e.type === 'blur'), false, 'Fallback blur should wait for 60ms check');
  verifyEntry.fn();
  assert.ok(nativeEventsA.some((e) => e.type === 'blur'), '60ms check must dispatch fallback blur if native input is still mounted');

  h.cleanup();
});

function revealProjectRow(t) {
  const f = createSidebarRevealFixture(t);
  const summary = f.storeState.trajectorySummaries.summaries[f.cid];
  summary.trajectoryMetadata = { workspaceUris: ['file:///Projects/my%20app/'] };
  f.storeState.sidebarProjects.projects = [{ id: 'app', folderUris: ['file:///Projects/my app'] }];
  const toggles = [];
  let row;
  function commit(collapsed) {
    const items = [{ type: 'header', id: 'header-app', isCollapsed: collapsed }];
    if (!collapsed) items.push({ type: 'row', cascadeId: f.cid });
    f.commit({
      items,
      onToggleCollapseSection(key) { toggles.push(key); commit(!collapsed); }
    }, {
      getVirtualItems: () => [],
      scrollToIndex() { f.listEl.scrollTop = 420; row = f.mount(); }
    });
  }
  commit(true);
  f.click();
  f.frame(3);
  assert.deepEqual(toggles, ['app'], 'trajectoryMetadata.workspaceUris identifies the collapsed project');
  assert.equal(f.events.length, 1);
  assert.equal(f.listEl.scrollTop, 420);
  return { f, row, toggles };
}

function assertProjectRestoresAfterGrace(f, toggles, holdMs = 500) {
  f.tick(holdMs);
  assert.deepEqual(toggles, ['app']);
  assert.equal(f.listEl.scrollTop, 420);
  f.tick(250);
  assert.deepEqual(toggles, ['app', 'app']);
  assert.equal(f.listEl.scrollTop, 173);
}

for (const layout of ['same HostRoot', 'shared bailout child', 'crossed returns']) {
  test('Electron menu resolves the live wrapper through ' + layout, t => {
    const { f, row, toggles } = revealProjectRow(t);
    const root = { tag: 3, stateNode: {} };
    root.stateNode.current = root;
    const oldRoot = { tag: 3, stateNode: root.stateNode, alternate: root };
    root.alternate = oldRoot;
    const p = root.child = { return: root };
    const oldP = oldRoot.child = { return: layout === 'same HostRoot' ? root : oldRoot, alternate: p };
    p.alternate = oldP;
    const crossed = layout !== 'same HostRoot';
    const w = p.child = { return: crossed ? oldP : p, memoizedProps: { items: [] } };
    const oldW = { return: crossed ? p : oldP, memoizedProps: { items: [] }, alternate: w };
    w.alternate = oldW;
    oldP.child = layout === 'shared bailout child' ? w : oldW;
    const host = w.child = { return: w };
    const oldHost = oldW.child = { return: oldW, alternate: host };
    host.alternate = oldHost;
    row.__reactFiber$native = oldHost;
    host.sibling = { memoizedProps: { endMenuSession() {} } };
    f.tick(2000);
    assert.deepEqual(toggles, ['app']);
    // Once dismissed, a stale session on the alternate must not hold the row open past the handoff window.
    oldHost.sibling = host.sibling;
    host.sibling = null;
    assertProjectRestoresAfterGrace(f, toggles, 750);
  });
}

for (const signal of [
  '[role="dialog"]', '[data-modal-shell]:not([data-closed])', '[data-testid="confirm-delete-conversation"]',
  'endMenuSession', 'resolveOpenItems', 'deletingCascadeCounts'
]) {
  test('Revealed project survives 125 seconds of ' + signal + ' and restores after idle', t => {
    const { f, row, toggles } = revealProjectRow(t);
    const counts = f.storeState.conversation.deletingCascadeCounts = {};
    const host = row.__reactFiber$native = {};
    const isElectronMenu = signal === 'endMenuSession' || signal === 'resolveOpenItems';
    if (signal.startsWith('[')) {
      f.overlays.add(signal);
    } else if (signal === 'deletingCascadeCounts') {
      counts[f.cid] = 1;
    } else {
      host.return = { memoizedProps: { items: [] }, child: host };
      host.sibling = { tag: 7, child: { memoizedProps: { [signal]() {} } } };
    }
    f.tick(125000);
    assert.deepEqual(toggles, ['app']);
    assert.equal(f.listEl.scrollTop, 420);
    f.overlays.clear();
    host.sibling = null;
    counts[f.cid] = 0;
    counts[f.cidMounted] = 1;
    assertProjectRestoresAfterGrace(f, toggles, isElectronMenu ? 1500 : 500);
  });
}

test('Electron menu closing off-poll after 125s holds revealed project through a 1s delayed Delete dialog mount', t => {
  const { f, row, toggles } = revealProjectRow(t);
  const host = row.__reactFiber$native = {};
  host.return = { memoizedProps: { items: [] }, child: host };
  host.sibling = { memoizedProps: { endMenuSession() {} } };
  f.tick(125000);
  assert.deepEqual(toggles, ['app']);
  // Menu actually closes 200ms after the last open poll, and Delete dialog mounts 1000ms after actual close.
  t.mock.timers.tick(200);
  host.sibling = null;
  t.mock.timers.tick(1000);
  assert.deepEqual(toggles, ['app'], 'Must stay open for a full 1s delayed Delete modal after off-poll close');
  assert.equal(f.listEl.scrollTop, 420);
  f.overlays.add('[role="dialog"]');
  f.tick(5000);
  assert.deepEqual(toggles, ['app'], 'Delayed Delete dialog must keep project revealed');
  assert.equal(f.listEl.scrollTop, 420);
  f.overlays.clear();
  assertProjectRestoresAfterGrace(f, toggles, 500);
});

for (const index of [11, 19]) {
  test('Mounted row at virtualizer index ' + index + ' recenters after a list shift during Delete', t => {
    const f = createSidebarRevealFixture(t);
    const items = Array.from({ length: 40 }, (_, i) => ({ type: 'row', cascadeId: i === index ? f.cidMounted : String(i) }));
    const calls = [];
    let first = 10;
    f.commit({ items }, {
      getVirtualItems: () => Array.from({ length: 11 }, (_, i) => ({ index: first + i })),
      scrollToIndex(i, { align }) {
        calls.push([i, align]);
        first = i - 5;
        f.listEl.scrollTop = first * 36;
      }
    });
    f.click(f.cidMounted);
    assert.equal(f.nativeRow.dispatchedEvents.length, 1);
    assert.deepEqual(calls, [[index, 'center']]);
    f.overlays.add('[role="dialog"]');
    f.tick(500);
    items.unshift(...Array.from({ length: 4 }, () => ({ type: 'header' })));
    f.tick(500);
    assert.deepEqual(calls, [[index, 'center'], [index + 4, 'center']]);
    assert.equal(f.listEl.scrollTop, (index - 1) * 36);
    f.overlays.clear();
    f.tick(750);
    assert.equal(f.listEl.scrollTop, 173);
  });
}

test('Pinned pagination takes precedence over unrelated project pages', t => {
  const f = createSidebarRevealFixture(t);
  f.storeState.trajectorySummaries.indexes.pinned[f.cid] = true;
  const calls = [];
  function commit(paged) {
    f.commit({
      items: [
        { type: 'show-more', groupId: 'unrelated' },
        paged ? { type: 'show-more', groupId: 'pinned' } : { type: 'row', cascadeId: f.cid }
      ],
      onTogglePagination(key) { calls.push(key); commit(!paged); }
    });
  }
  commit(true);
  f.click();
  assert.deepEqual(calls, ['pinned']);
  f.frame(2);
  f.mount();
  f.frame();
  assert.equal(f.events.length, 1);
  f.tick(1000);
  assert.deepEqual(calls, ['pinned', 'pinned']);
  assert.equal(f.listEl.scrollTop, 173);
});

test('An unfindable second right-click cannot restore a project under a Delete dialog', t => {
  const { f, toggles } = revealProjectRow(t);
  f.overlays.add('[role="dialog"]');
  f.click('99999999-9999-9999-9999-999999999999');
  assert.match(f.getOptionsMenu().innerHTML, /Copy Conversation ID/);
  f.tick(2000);
  assert.deepEqual(toggles, ['app']);
  assert.equal(f.listEl.scrollTop, 420);
  f.sandbox.__ag_set_activity_view_open(false);
  f.overlays.clear();
  assertProjectRestoresAfterGrace(f, toggles);
});

const activityBundle = ['00-head.js', '65-activity-view.js', '90-tail.js']
  .map(name => fs.readFileSync(path.join(ROOT_DIR, 'core/runtime', name), 'utf8')).join('\n');

for (const interaction of ['Delete dialog', 'Electron menu']) {
  test('Hot re-injection adopts pending reveal restoration during ' + interaction, t => {
    const { f, row, toggles } = revealProjectRow(t);
    const host = row.__reactFiber$native = {};
    if (interaction === 'Delete dialog') f.overlays.add('[data-testid="confirm-delete-conversation"]');
    else {
      host.return = { memoizedProps: { items: [] }, child: host };
      host.sibling = { memoizedProps: { endMenuSession() {} } };
    }
    f.cleanup();
    assert.equal(f.sandbox.__ag_pending_reveal_restore.revealedContextCid, f.cid);
    assert.deepEqual(toggles, ['app']);
    assert.equal(f.listEl.scrollTop, 420);
    vm.runInContext(activityBundle, f.sandbox);
    assert.equal(f.sandbox.__ag_pending_reveal_restore, undefined);
    assert.equal(f.sandbox.__ag_get_activity_view_state().open, true);
    f.tick(2000);
    assert.deepEqual(toggles, ['app']);
    f.overlays.clear();
    host.sibling = null;
    assertProjectRestoresAfterGrace(f, toggles, interaction === 'Electron menu' ? 750 : 500);
  });
}

test('Hot re-injection preserves active inline Rename draft without dispatching Escape', t => {
  const { f, row, toggles } = revealProjectRow(t);
  const nativeEvents = [];
  const inp = f.makeEl('input');
  inp.value = 'Older Conversation';
  inp.dispatchEvent = ev => { nativeEvents.push({ type: ev.type, key: ev.key, value: inp.value }); return true; };
  row.renameInput = inp;

  const makeLiveCard = () => {
    const top = f.makeEl('div');
    const title = top.appendChild(f.makeEl('span'));
    title.textContent = 'Older Conversation';
    const card = f.makeEl('div');
    card.setAttribute('data-cascade-id', f.cid);
    card.appendChild(top);
    card.querySelector = sel => (sel === '.ag-av-title' ? title : null);
    return { card, top, title };
  };
  let live = makeLiveCard();
  f.panel.querySelectorAll = sel => (sel === '.ag-av-card[data-cascade-id]' ? [live.card] : []);
  f.observers.find(o => o.target === row).cb();
  const proxy1 = live.top.children.find(c => c.tagName === 'INPUT');
  assert.ok(proxy1, 'Inline rename proxy should mount before re-injection');
  proxy1.value = 'Unsaved Draft Title';
  proxy1.selectionStart = proxy1.value.length;
  proxy1.selectionEnd = proxy1.value.length;
  proxy1.dispatch('input');

  // Hot re-injection cleanup must hand off both reveal state and rename state without sending Escape.
  f.cleanup();
  assert.equal(nativeEvents.some(e => e.type === 'keydown' && e.key === 'Escape'), false);
  assert.equal(f.sandbox.__ag_pending_rename_handoff.value, 'Unsaved Draft Title');
  assert.equal(f.sandbox.__ag_pending_rename_handoff.selectionStart, 19);
  assert.equal(f.sandbox.__ag_pending_rename_handoff.selectionEnd, 19);
  assert.equal(f.sandbox.__ag_pending_reveal_restore.revealedContextCid, f.cid);
  assert.deepEqual(toggles, ['app']);

  // Mount new Activity View instance with fresh DOM card lookup.
  live = makeLiveCard();
  const origGetById = f.sandbox.document.getElementById;
  f.sandbox.document.getElementById = id => {
    const el = origGetById(id);
    if (id === 'ag-activity-view' && el) {
      el.querySelectorAll = sel => (sel === '.ag-av-card[data-cascade-id]' ? [live.card] : []);
    }
    return el;
  };
  vm.runInContext(activityBundle, f.sandbox);
  assert.equal(f.sandbox.__ag_pending_rename_handoff, undefined);
  const proxy2 = live.top.children.find(c => c.tagName === 'INPUT');
  assert.ok(proxy2, 'New runtime instance must resume inline rename proxy');
  assert.equal(proxy2.value, 'Unsaved Draft Title');
  // Flush focusProxy rAF: must preserve caret at end of draft instead of selecting all text!
  f.frame();
  assert.equal(proxy2.focused, true);
  assert.equal(proxy2.selected, false, 'Resumed rename proxy must not select-all and overwrite draft on next keystroke');
  assert.equal(proxy2.selectionStart, 19);
  assert.equal(proxy2.selectionEnd, 19);
  // Simulate typing one more character at the restored caret position.
  proxy2.value =
    proxy2.value.slice(0, proxy2.selectionStart) + '!' + proxy2.value.slice(proxy2.selectionEnd);
  proxy2.dispatch('input');
  assert.equal(inp.value, 'Unsaved Draft Title!');
  f.tick(2000);
  assert.deepEqual(toggles, ['app'], 'Revealed project must remain open while resumed rename is active');
  row.renameInput = null;
  proxy2.dispatch('keydown', { key: 'Enter', code: 'Enter', isComposing: false });
  assertProjectRestoresAfterGrace(f, toggles, 500);
});

test('Disabling the theme deletes pending reveal and rename handoffs without restoring on later re-enable', t => {
  const { f, row, toggles } = revealProjectRow(t);
  const inp = f.makeEl('input');
  inp.value = 'Draft';
  inp.dispatchEvent = () => true;
  row.renameInput = inp;
  f.overlays.add('[data-testid="confirm-delete-conversation"]');
  f.sandbox.__ag_pending_rename_handoff = {
    bootSeq: f.sandbox.__ag_bundle_boot_seq,
    savedAt: Date.now(),
    cid: f.cid,
    nativeRow: row,
    value: 'Draft'
  };
  f.sandbox.__AG_BOOT_PAYLOAD__.enabled = false;
  vm.runInContext(activityBundle, f.sandbox);
  assert.equal(f.sandbox.__ag_pending_reveal_restore, undefined);
  assert.equal(f.sandbox.__ag_pending_rename_handoff, undefined);
  // Re-enabling later must NOT adopt any stale reveal restore.
  f.overlays.clear();
  f.sandbox.__AG_BOOT_PAYLOAD__.enabled = true;
  vm.runInContext(activityBundle, f.sandbox);
  f.tick(2000);
  assert.deepEqual(toggles, ['app']);
  assert.equal(f.listEl.scrollTop, 420);
});

for (const reason of ['mismatched bootSeq', 'expired TTL']) {
  test('Pending reveal and rename handoffs with ' + reason + ' are discarded on mount', t => {
    const { f, row, toggles } = revealProjectRow(t);
    const inp = f.makeEl('input');
    inp.value = 'Stale Draft';
    inp.dispatchEvent = () => true;
    row.renameInput = inp;
    f.overlays.add('[data-testid="confirm-delete-conversation"]');
    f.cleanup();
    assert.ok(f.sandbox.__ag_pending_reveal_restore);
    f.sandbox.__ag_pending_rename_handoff = {
      bootSeq: f.sandbox.__ag_pending_reveal_restore.bootSeq,
      savedAt: f.sandbox.__ag_pending_reveal_restore.savedAt,
      cid: f.cid,
      nativeRow: row,
      value: 'Stale Draft'
    };
    if (reason === 'mismatched bootSeq') {
      f.sandbox.__ag_bundle_boot_seq += 1;
    } else {
      f.tick(15000);
    }
    const top = f.makeEl('div');
    const title = top.appendChild(f.makeEl('span'));
    title.textContent = 'Older Conversation';
    const card = f.makeEl('div');
    card.setAttribute('data-cascade-id', f.cid);
    card.appendChild(top);
    card.querySelector = sel => (sel === '.ag-av-title' ? title : null);
    const origGetById = f.sandbox.document.getElementById;
    f.sandbox.document.getElementById = id => {
      const el = origGetById(id);
      if (id === 'ag-activity-view' && el) {
        el.querySelectorAll = sel => (sel === '.ag-av-card[data-cascade-id]' ? [card] : []);
      }
      return el;
    };
    f.overlays.clear();
    vm.runInContext(activityBundle, f.sandbox);
    assert.equal(f.sandbox.__ag_pending_reveal_restore, undefined);
    assert.equal(f.sandbox.__ag_pending_rename_handoff, undefined);
    assert.equal(top.children.find(c => c.tagName === 'INPUT'), undefined, 'Stale rename handoff must not mount proxy input');
    f.tick(2000);
    assert.deepEqual(toggles, ['app'], 'Stale handoff (' + reason + ') must not restore old collapsed state');
    assert.equal(f.listEl.scrollTop, 420);
  });
}

for (const settingsMenuId of ['ag-settings-font-menu', 'ag-settings-model-menu', 'ag-settings-effort-menu']) {
  for (const popoverOpen of [false, true]) {
    test(
      'Settings popover container #' +
        settingsMenuId +
        ' (popover="auto", open=' +
        popoverOpen +
        ', flex child) does not delay restoration',
      t => {
        const { f, toggles } = revealProjectRow(t);
        const menu = f.makeEl('div', settingsMenuId);
        menu.setAttribute('popover', 'auto');
        menu.matches = sel => (sel === ':popover-open' ? popoverOpen : false);
        const list = menu.appendChild(f.makeEl('div'));
        list.className = 'ag-s-menu-list';
        list.setAttribute('role', 'menu');
        list.nodeType = 1;
        f.sandbox.getComputedStyle = el =>
          el === list ? { display: 'flex', visibility: 'visible' } : { display: 'none', visibility: 'visible' };
        const doc = f.sandbox.document;
        const queryAll = doc.querySelectorAll;
        doc.querySelectorAll = sel => (sel.includes('[role="menu"]') ? [list] : queryAll(sel));
        f.tick(1000);
        assert.deepEqual(toggles, ['app', 'app']);
        assert.equal(f.listEl.scrollTop, 173);
      }
    );
  }
}

test('Generic [popover="auto"] ancestor ignores closed popovers and holds open popovers until closed', t => {
  const { f, toggles } = revealProjectRow(t);
  let popoverOpen = false;
  const pop = f.makeEl('div', 'host-popover-menu');
  pop.setAttribute('popover', 'auto');
  pop.matches = sel => (sel === ':popover-open' ? popoverOpen : false);
  const innerMenu = pop.appendChild(f.makeEl('div'));
  innerMenu.setAttribute('role', 'menu');
  innerMenu.nodeType = 1;
  f.sandbox.getComputedStyle = el => (el === innerMenu ? { display: 'flex', visibility: 'visible' } : { display: 'none', visibility: 'visible' });
  const doc = f.sandbox.document;
  const queryAll = doc.querySelectorAll;
  doc.querySelectorAll = sel => (sel.includes('[role="menu"]') ? [innerMenu] : queryAll(sel));

  // Open generic popover keeps revealed row open until it closes.
  popoverOpen = true;
  f.tick(2000);
  assert.deepEqual(toggles, ['app']);
  assert.equal(f.listEl.scrollTop, 420);

  // Closing the popover (without setting hidden, while inner [role="menu"] stays display: flex) lets restoration finish.
  popoverOpen = false;
  assertProjectRestoresAfterGrace(f, toggles, 500);
});

test('Priority dismissal records preserve concurrent signals and normalize persisted fields', () => {
  const { createPriorityDismissalRecord, normalizeDismissedPriorityMap } = loadActivityPureHelpers();
  const rec = createPriorityDismissalRecord({
    modSec: 42.125, waitingCount: 1, openCardCount: 2, interrupted: true,
    isActive: true, isUnread: true, previewLoaded: false
  }, 1234.5);
  assert.deepEqual({ ...rec }, {
    dismissedAt: 1234, modSec: 42.125, waitingSig: 3, hasError: true,
    wasActive: true, wasUnread: true, previewLoaded: false, attentionState: 'waiting'
  });
  const map = normalizeDismissedPriorityMap({
    ' chat ': rec,
    ' ': rec,
    invalid: null,
    settledLoaded: createPriorityDismissalRecord({ previewLoaded: true }, 999),
    settledPending: createPriorityDismissalRecord({ previewLoaded: false }, 998),
    legacy: { dismissedAt: '17.9', modSec: -1, waitingSig: '2.7' }
  });
  assert.deepEqual(Object.keys(map), ['chat', 'settledPending', 'legacy']);
  assert.deepEqual(map.chat, rec);
  assert.equal(map.settledLoaded, undefined, 'Settled idle records with loaded preview must be dropped on normalize');
  assert.deepEqual({ ...map.legacy }, {
    dismissedAt: 17, modSec: 0, waitingSig: 2, hasError: false,
    wasActive: false, wasUnread: false, previewLoaded: true, attentionState: 'idle'
  });
});

test('The 300-dismissal cap evicts settled pending-preview chats first, then the oldest remaining dismissal', () => {
  const { createPriorityDismissalRecord, normalizeDismissedPriorityMap } = loadActivityPureHelpers();
  const raw = { idlePending: createPriorityDismissalRecord({ previewLoaded: false }, 500) };
  for (let i = 1; i <= 300; i++) raw[i] = createPriorityDismissalRecord({ isActive: true }, i);
  const capped = normalizeDismissedPriorityMap(raw);
  assert.equal(Object.keys(capped).length, 300);
  assert.equal(capped.idlePending, undefined);
  assert.deepEqual(capped[1], raw[1]);
  raw.waiting = createPriorityDismissalRecord({ hasWaiting: true }, 501);
  const next = normalizeDismissedPriorityMap(raw);
  assert.equal(Object.keys(next).length, 300);
  assert.equal(next[1], undefined);
  assert.equal(next.waiting.waitingSig, 1);
});

test('New errors, runs and unread completions resurface even under higher-ranked attention states', () => {
  const { createPriorityDismissalRecord, evaluatePriorityDismissal } = loadActivityPureHelpers();
  for (const [before, change] of [
    [{ waitingCount: 1 }, { hasError: true }],
    [{ waitingCount: 1 }, { isActive: true }],
    [{ hasError: true }, { isActive: true }],
    [{ waitingCount: 1, isActive: true }, { isActive: false, isUnread: true }]
  ]) {
    const item = { modSec: 100, ...before };
    const result = evaluatePriorityDismissal({ ...item, ...change }, createPriorityDismissalRecord(item, 500));
    assert.deepEqual({ ...result }, { status: 'resurface', record: null }, JSON.stringify([before, change]));
  }
});

test('Partial drops lower dismissal baselines so recurring waiting, error and active signals resurface', () => {
  const { createPriorityDismissalRecord, evaluatePriorityDismissal } = loadActivityPureHelpers();
  for (const [field, before, after, baseline] of [
    ['waitingCount', 1, 0, 'waitingSig'],
    ['waitingCount', 2, 1, 'waitingSig'],
    ['hasError', true, false, 'hasError'],
    ['isActive', true, false, 'wasActive']
  ]) {
    const item = { modSec: 100, isUnread: true, previewLoaded: true, [field]: before };
    const rec = createPriorityDismissalRecord(item, 500);
    const drop = evaluatePriorityDismissal({ ...item, [field]: after }, rec);
    assert.equal(drop.status, 'update', field);
    assert.equal(drop.record[baseline], after);
    assert.equal(drop.record.wasUnread, true);
    assert.equal(evaluatePriorityDismissal(item, drop.record).status, 'resurface', field);
  }
});

test('Unread timestamps retain millisecond precision while streaming stays dismissed until viewed completion', () => {
  const { createPriorityDismissalRecord, evaluatePriorityDismissal } = loadActivityPureHelpers();
  const item = { modSec: 100, isUnread: true };
  const unread = createPriorityDismissalRecord(item, 500);
  const same = evaluatePriorityDismissal(item, unread);
  assert.equal(same.status, 'dismissed');
  assert.deepEqual(same.record, unread);
  for (const delta of [0.002, 1]) {
    assert.equal(evaluatePriorityDismissal({ ...item, modSec: 100 + delta }, unread).status, 'resurface');
  }
  const running = createPriorityDismissalRecord({ ...item, isActive: true }, 500);
  const stream = evaluatePriorityDismissal({ ...item, isActive: true, modSec: 900 }, running);
  assert.equal(stream.status, 'dismissed');
  assert.equal(stream.record.modSec, 100);
  const viewed = { isActive: false, isUnread: false, modSec: 901, previewLoaded: true };
  const done = evaluatePriorityDismissal(viewed, stream.record);
  assert.deepEqual({ ...done }, { status: 'clear', record: null });
  // When preview has not loaded yet, settling to idle lowers baseline until preview confirms no error.
  const pendingRunning = createPriorityDismissalRecord({ ...item, isActive: true, previewLoaded: false }, 500);
  const pendingDone = evaluatePriorityDismissal({ isActive: false, isUnread: false, modSec: 901, previewLoaded: false }, pendingRunning);
  assert.equal(pendingDone.status, 'update');
  assert.equal(pendingDone.record.attentionState, 'idle');
  assert.equal(pendingDone.record.previewLoaded, false);
  const confirmedIdle = evaluatePriorityDismissal(viewed, pendingDone.record);
  assert.deepEqual({ ...confirmedIdle }, { status: 'clear', record: null });
});

test('Lazy previews retain known errors and absorb only historical errors on first load', () => {
  const { createPriorityDismissalRecord, evaluatePriorityDismissal } = loadActivityPureHelpers();
  const pending = { modSec: 100, previewLoaded: false };
  const loaded = { modSec: 100, previewLoaded: true, hasError: true };
  const known = createPriorityDismissalRecord(loaded, 500);
  const reload = evaluatePriorityDismissal(pending, known);
  assert.equal(reload.status, 'dismissed');
  assert.equal(reload.record.hasError, true);
  assert.equal(reload.record.attentionState, 'error');
  assert.notEqual(evaluatePriorityDismissal(loaded, reload.record).status, 'resurface');
  const rec = createPriorityDismissalRecord(pending, 500);
  const historical = evaluatePriorityDismissal(loaded, rec);
  assert.equal(historical.status, 'update');
  assert.deepEqual(historical.record, known);
  assert.equal(evaluatePriorityDismissal(loaded, historical.record).status, 'dismissed');
  assert.equal(evaluatePriorityDismissal({ ...loaded, interrupted: true }, rec).status, 'resurface');
  assert.equal(evaluatePriorityDismissal({ ...loaded, modSec: 101 }, rec).status, 'resurface');
});

const DISMISS_KEY = 'ag-activity-dismissed-priority-v1';
const READ_KEY = 'ag-activity-read-times-v1';
const MANUAL_UNREAD_KEY = 'ag-activity-manual-unread-v1';
const chatA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const chatB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const priorityNow = new Date(2026, 11, 4, 12).getTime();
const modSec = priorityNow / 1000 - 60;

function openPriorityView(t, summaries, opts = {}) {
  const h = createActivityViewHarness({
    ...opts,
    indexes: { topLevel: Object.fromEntries(Object.keys(summaries).map(id => [id, true])), ...opts.indexes },
    summaries: Object.fromEntries(Object.entries(summaries).map(([id, fields]) => [
      id, { summary: id, lastModifiedTime: modSec, ...fields }
    ]))
  });
  t.after(h.cleanup);
  h.sandbox.Date = class extends Date { static now() { return priorityNow; } };
  h.sandbox.__ag_set_activity_view_open(true);
  return h;
}

// The harness stores innerHTML without parsing it. Read each action from its own rendered card.
function cardHtml(h, id) {
  const cards = h.getPanel().innerHTML.split('<div class="ag-av-card"').slice(1)
    .filter(html => html.includes('data-cascade-id="' + id + '"'));
  assert.equal(cards.length, 1, 'one card for ' + id);
  return cards[0].split('<div class="ag-av-secondary">')[0];
}

function clickRenderedButton(h, container, html, selector, attribute, evInit = {}) {
  const button = html.match(/<button [^>]+>/g)?.find(tag => tag.includes(attribute));
  assert.ok(button, attribute);
  const target = h.makeEl('button');
  for (const [, key, value] of button.matchAll(/(data-av-[\w-]+)="([^"]*)"/g)) target.setAttribute(key, value);
  target.closest = sel => sel === selector ? target : null;
  container.dispatch('click', { target, ...evInit });
}

function clickCardAction(h, id, action = 'dismiss-priority', evInit = {}) {
  const attr = 'data-av-' + action;
  clickRenderedButton(h, h.getPanel(), cardHtml(h, id), '[' + attr + ']', attr + '="' + id + '"', evInit);
}

function openPriorityOptions(h) {
  h.getPanel().dispatch('click', { target: h.makeEl('button', 'ag-activity-options-btn') });
  const menu = h.getOptionsMenu();
  assert.equal(menu.hidden, false);
  return menu;
}

function clickMenuAction(h, action, evInit = {}) {
  const menu = h.getOptionsMenu();
  clickRenderedButton(h, menu, menu.innerHTML, 'button[data-av-act]', 'data-av-act="' + action + '"', evInit);
}

for (const [state, fields] of [
  ['active', { status: 2 }], ['waiting', { waitingSteps: [{}] }], ['error', { interrupted: true }],
  ['unread', {}]
]) {
  test('Dismissing live ' + state + ' moves only the Priority card and survives reopen and reload', t => {
    const summaries = { [chatA]: fields };
    const indexes = { serverUnread: { [chatA]: state === 'unread' } };
    const h = openPriorityView(t, summaries, { indexes });
    const before = cardHtml(h, chatA);
    assert.match(before, /data-section-key="priority"/);
    assert.ok(before.includes('data-attention="' + state + '"'));
    assert.equal(before.includes('data-av-toggle-unread='), state !== 'active');
    assert.equal(before.match(/<button /g).length, state === 'active' ? 1 : 2);
    const readTimes = h.storageMap.get(READ_KEY);
    clickCardAction(h, chatA, 'dismiss-priority', { detail: 1 });
    assert.deepEqual(h.navigated, []);
    assert.equal(h.storageMap.get(READ_KEY), readTimes);
    assert.equal(h.storageMap.has(MANUAL_UNREAD_KEY), false);
    const saved = JSON.parse(h.storageMap.get(DISMISS_KEY));
    assert.equal(saved[chatA].attentionState, state);
    const checkMoved = view => {
      const card = cardHtml(view, chatA);
      assert.match(card, /data-section-key="recent:day:2026-12-04"/);
      assert.doesNotMatch(card, /data-av-dismiss-priority/);
      assert.ok(card.includes('data-attention="' + state + '"'));
      assert.deepEqual(JSON.parse(view.storageMap.get(DISMISS_KEY)), saved);
    };
    checkMoved(h);
    h.sandbox.__ag_set_activity_view_open(false);
    assert.doesNotMatch(h.getToggleBtn().innerHTML, /ag-av-toggle-dot/);
    h.sandbox.__ag_set_activity_view_open(true);
    checkMoved(h);
    checkMoved(openPriorityView(t, summaries, { indexes, localStorage: h.storageMap }));
  });
}

test('Dismissing held-read stays session-only without persisting dead idle records across reopen or reload', t => {
  const summaries = { [chatA]: {} };
  const indexes = { serverUnread: { [chatA]: true } };
  const h = openPriorityView(t, summaries, { indexes });
  clickCardAction(h, chatA, 'toggle-unread');
  const before = cardHtml(h, chatA);
  assert.match(before, /data-section-key="priority"/);
  assert.match(before, /data-attention="idle"/);
  const readTimes = h.storageMap.get(READ_KEY);
  clickCardAction(h, chatA, 'dismiss-priority', { detail: 1 });
  assert.deepEqual(h.navigated, []);
  assert.equal(h.storageMap.get(READ_KEY), readTimes);
  assert.equal(h.storageMap.has(DISMISS_KEY), false, 'held-read dismissal must not persist to localStorage');
  assert.equal(h.storageMap.has('ag-activity-dismissed-sync-meta-v1'), false);
  assert.match(cardHtml(h, chatA), /data-section-key="recent:day:2026-12-04"/);

  // Same open session offers Restore dismissed priority and recovers the held-read card.
  const menu = openPriorityOptions(h);
  assert.match(menu.innerHTML, /data-av-act="restore-dismissed-priority"/);
  assert.match(menu.innerHTML, /data-av-act="restore-defaults"/);
  clickMenuAction(h, 'restore-dismissed-priority');
  assert.match(cardHtml(h, chatA), /data-section-key="priority"/);

  // Dismiss again, then close & reopen (and reload): no dead restore item or reset icon remains.
  clickCardAction(h, chatA, 'dismiss-priority', { detail: 1 });
  h.sandbox.__ag_set_activity_view_open(false);
  h.sandbox.__ag_set_activity_view_open(true);
  assert.match(cardHtml(h, chatA), /data-section-key="recent:day:2026-12-04"/);
  const reopenedMenu = openPriorityOptions(h);
  assert.doesNotMatch(reopenedMenu.innerHTML, /restore-dismissed-priority/);
  assert.doesNotMatch(reopenedMenu.innerHTML, /restore-defaults/);

  const reloaded = openPriorityView(t, summaries, { indexes, localStorage: h.storageMap });
  assert.match(cardHtml(reloaded, chatA), /data-section-key="recent:day:2026-12-04"/);
  const reloadedMenu = openPriorityOptions(reloaded);
  assert.doesNotMatch(reloadedMenu.innerHTML, /restore-dismissed-priority/);
  assert.doesNotMatch(reloadedMenu.innerHTML, /restore-defaults/);
});

test('Priority dismiss focuses next Priority card with preventScroll only on keyboard trigger and never focuses moved card', t => {
  const h = openPriorityView(t, { [chatA]: { status: 2 }, [chatB]: { interrupted: true } });
  const panel = h.getPanel();
  const cardA = h.makeEl('div');
  cardA.setAttribute('data-cascade-id', chatA);
  const cardB = h.makeEl('div');
  cardB.setAttribute('data-cascade-id', chatB);
  panel.querySelectorAll = sel => (sel === '.ag-av-card[data-cascade-id]' ? [cardA, cardB] : []);
  const activeBtn = panel.appendChild(h.makeEl('button'));
  activeBtn.matches = () => false;
  h.document.activeElement = activeBtn;

  // 1. Mouse click (detail: 1) must NOT focus remaining Priority card (avoids stuck :focus-within actions).
  clickCardAction(h, chatA, 'dismiss-priority', { detail: 1 });
  assert.equal(cardB.focused, false);
  assert.equal(cardA.focused, false);

  // Restore both cards so Priority has [chatB (error), chatA (active)].
  openPriorityOptions(h);
  clickMenuAction(h, 'restore-dismissed-priority');
  cardA.focused = false;
  cardB.focused = false;
  cardA.focusOptions = null;
  cardB.focusOptions = null;

  // 2. Keyboard activation (detail: 0) moves focus to the remaining Priority card with preventScroll: true.
  clickCardAction(h, chatB, 'dismiss-priority', { detail: 0 });
  assert.equal(cardA.focused, true);
  assert.deepEqual({ ...cardA.focusOptions }, { preventScroll: true });

  // 3. Keyboard activation on the LAST Priority card must NOT fall back to focusing the moved card in Today.
  cardA.focused = false;
  cardB.focused = false;
  clickCardAction(h, chatA, 'dismiss-priority', { detail: 0 });
  assert.equal(cardA.focused, false);
  assert.equal(cardB.focused, false);

  // 4. :focus-visible fallback without detail also focuses the remaining Priority card with preventScroll: true.
  openPriorityOptions(h);
  clickMenuAction(h, 'restore-dismissed-priority');
  cardA.focused = false;
  cardA.focusOptions = null;
  activeBtn.matches = sel => sel === ':focus-visible';
  clickCardAction(h, chatB, 'dismiss-priority');
  assert.equal(cardA.focused, true);
  assert.deepEqual({ ...cardA.focusOptions }, { preventScroll: true });
});

test('Settling a dismissed live chat to idle prunes localStorage once preview loads and hides dead restore menu items', t => {
  const h = openPriorityView(t, { [chatA]: { status: 2 } });
  clickCardAction(h, chatA, 'dismiss-priority', { detail: 1 });
  const menu = openPriorityOptions(h);
  assert.match(menu.innerHTML, /restore-dismissed-priority/);
  assert.match(menu.innerHTML, /restore-defaults/);

  // Chat finishes & is already read while preview has not loaded yet: menu must not show a dead restore item.
  const ts = h.storeState.trajectorySummaries;
  h.storeState.trajectorySummaries = {
    ...ts,
    summaries: { [chatA]: { ...ts.summaries[chatA], status: 1 } }
  };
  h.notifyStore();
  assert.doesNotMatch(menu.innerHTML, /restore-dismissed-priority/);
  assert.doesNotMatch(menu.innerHTML, /restore-defaults/);

  // Once daemon preview loads with no error, the settled idle record is deleted from localStorage.
  assert.ok(h.previewRequests.length >= 1);
  h.sandbox.__ag_on_activity_previews(h.previewRequests[0].reqId, {
    ok: true,
    previews: { [chatA]: { text: 'All done', hasError: false, sig: 'done-1' } }
  });
  assert.deepEqual(JSON.parse(h.storageMap.get(DISMISS_KEY)), {});
  assert.match(cardHtml(h, chatA), /data-section-key="recent:day:2026-12-04"/);
});

test('hasDismissedPriority hides restore action when prefs make dismissed chats non-restorable to Priority', t => {
  const h = openPriorityView(t, { [chatA]: { status: 2, annotations: { pinned: true } } });
  clickCardAction(h, chatA, 'dismiss-priority', { detail: 1 });
  const menu = openPriorityOptions(h);
  assert.match(menu.innerHTML, /restore-dismissed-priority/);

  // Enabling showPinned puts chatA into Pinned -> restoring would not move any card to Priority.
  h.sandbox.__ag_on_activity_prefs_sync({ showPriority: true, showPinned: true });
  assert.doesNotMatch(menu.innerHTML, /restore-dismissed-priority/);

  // Enabling unreadOnly with showPinned=false hides active chatA from Priority -> still not restorable.
  h.sandbox.__ag_on_activity_prefs_sync({ showPriority: true, showPinned: false, unreadOnly: true });
  assert.doesNotMatch(menu.innerHTML, /restore-dismissed-priority/);

  // Returning to default prefs makes active chatA restorable again.
  h.sandbox.__ag_on_activity_prefs_sync({ showPriority: true, showPinned: false, unreadOnly: false });
  assert.match(menu.innerHTML, /restore-dismissed-priority/);
});

test('Dismissed active chat stays dismissed when serverUnread flips true mid-run and resurfaces on completion', t => {
  // 1. Open Activity View (collectConversations)
  {
    const h = openPriorityView(t, { [chatA]: { status: 2 } }, { indexes: { serverUnread: { [chatA]: false } } });
    clickCardAction(h, chatA, 'dismiss-priority', { detail: 1 });
    assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/);

    // Host flips serverUnread=true while status=2 is still running: must NOT bounce back mid-run.
    const ts = h.storeState.trajectorySummaries;
    h.storeState.trajectorySummaries = {
      ...ts,
      indexes: { ...ts.indexes, serverUnread: { [chatA]: true } },
      summaries: { [chatA]: { ...ts.summaries[chatA], status: 2, lastModifiedTime: modSec + 5 } }
    };
    h.notifyStore();
    assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/, 'Active dismissed chat must stay dismissed mid-run');
    assert.equal(Object.keys(JSON.parse(h.storageMap.get(DISMISS_KEY))).includes(chatA), true);

    // Once the run completes (status=1) with serverUnread still true, Rule 5 resurfaces it to Priority.
    h.storeState.trajectorySummaries = {
      ...h.storeState.trajectorySummaries,
      summaries: { [chatA]: { ...h.storeState.trajectorySummaries.summaries[chatA], status: 1 } }
    };
    h.notifyStore();
    assert.match(cardHtml(h, chatA), /data-section-key="priority"/);
    assert.match(cardHtml(h, chatA), /data-attention="unread"/);
    assert.deepEqual(JSON.parse(h.storageMap.get(DISMISS_KEY)), {});
  }

  // 2. Closed Activity View (computeClosedAttentionFast)
  {
    const h = openPriorityView(t, { [chatA]: { status: 2 } }, { indexes: { serverUnread: { [chatA]: false } } });
    clickCardAction(h, chatA, 'dismiss-priority', { detail: 1 });
    h.sandbox.__ag_set_activity_view_open(false);
    assert.doesNotMatch(h.getToggleBtn().innerHTML, /ag-av-toggle-dot/);

    const ts = h.storeState.trajectorySummaries;
    h.storeState.trajectorySummaries = {
      ...ts,
      indexes: { ...ts.indexes, serverUnread: { [chatA]: true } },
      summaries: { [chatA]: { ...ts.summaries[chatA], status: 2, lastModifiedTime: modSec + 5 } }
    };
    h.notifyStore();
    assert.doesNotMatch(h.getToggleBtn().innerHTML, /ag-av-toggle-dot/, 'Mid-run serverUnread must not trigger toggle dot');
    assert.equal(Object.keys(JSON.parse(h.storageMap.get(DISMISS_KEY))).includes(chatA), true);

    h.storeState.trajectorySummaries = {
      ...h.storeState.trajectorySummaries,
      summaries: { [chatA]: { ...h.storeState.trajectorySummaries.summaries[chatA], status: 1 } }
    };
    h.notifyStore();
    assert.match(h.getToggleBtn().innerHTML, /ag-av-toggle-dot/, 'Finished unread reply must resurface toggle dot');
    assert.deepEqual(JSON.parse(h.storageMap.get(DISMISS_KEY)), {});
    h.sandbox.__ag_set_activity_view_open(true);
    assert.match(cardHtml(h, chatA), /data-section-key="priority"/);
  }
});

test('A dismissed pinned chat moves from its date to Pinned when showPinned is enabled', t => {
  const h = openPriorityView(t, { [chatA]: { interrupted: true, annotations: { pinned: true } } });
  clickCardAction(h, chatA);
  assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/);
  h.sandbox.__ag_on_activity_prefs_sync({ showPriority: true, showPinned: true });
  assert.match(cardHtml(h, chatA), /data-section-key="pinned"/);
  assert.doesNotMatch(cardHtml(h, chatA), /data-av-dismiss-priority/);
});

test('A new unread reply resurfaces and removes the last restore action from the open options menu', t => {
  const h = openPriorityView(t, { [chatA]: {} }, { indexes: { serverUnread: { [chatA]: true } } });
  clickCardAction(h, chatA);
  const menu = openPriorityOptions(h);
  assert.match(menu.innerHTML, /Restore dismissed priority/);
  const ts = h.storeState.trajectorySummaries;
  h.storeState.trajectorySummaries = { ...ts, summaries: { [chatA]: { lastModifiedTime: modSec + 1 } } };
  h.notifyStore();
  assert.match(cardHtml(h, chatA), /data-section-key="priority"/);
  assert.deepEqual(JSON.parse(h.storageMap.get(DISMISS_KEY)), {});
  assert.equal(menu.hidden, false);
  assert.doesNotMatch(menu.innerHTML, /restore-dismissed-priority/);
});

for (const source of ['manual', 'native']) {
  test(source + ' Mark Unread overrides both persisted and session-only dismissals without a timestamp change', t => {
    // 1. Persisted dismissal (dismissed error chat -> Mark Unread resurfaces and clears DISMISS_KEY)
    {
      const h = openPriorityView(t, { [chatA]: { interrupted: true } }, { indexes: { serverUnread: { [chatA]: false } } });
      const ts = h.storeState.trajectorySummaries;
      clickCardAction(h, chatA);
      assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/);
      assert.equal(Object.keys(JSON.parse(h.storageMap.get(DISMISS_KEY))).includes(chatA), true);
      if (source === 'manual') clickCardAction(h, chatA, 'toggle-unread');
      else {
        h.storeState.trajectorySummaries = { ...ts, indexes: { ...ts.indexes, serverUnread: { [chatA]: true } } };
        h.notifyStore();
      }
      assert.match(cardHtml(h, chatA), /data-section-key="priority"/);
      assert.deepEqual(JSON.parse(h.storageMap.get(DISMISS_KEY)), {});
    }
    // 2. Session-only held-read dismissal -> Mark Unread resurfaces as unread without touching DISMISS_KEY
    {
      const h = openPriorityView(t, { [chatA]: {} }, { indexes: { serverUnread: { [chatA]: true } } });
      clickCardAction(h, chatA, 'toggle-unread');
      const ts = h.storeState.trajectorySummaries;
      h.storeState.trajectorySummaries = { ...ts, indexes: { ...ts.indexes, serverUnread: { [chatA]: false } } };
      h.notifyStore();
      clickCardAction(h, chatA);
      assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/);
      assert.equal(h.storageMap.has(DISMISS_KEY), false);
      if (source === 'manual') clickCardAction(h, chatA, 'toggle-unread');
      else {
        h.storeState.trajectorySummaries = { ...ts, indexes: { ...ts.indexes, serverUnread: { [chatA]: true } } };
        h.notifyStore();
      }
      assert.match(cardHtml(h, chatA), /data-section-key="priority"/);
      assert.match(cardHtml(h, chatA), /data-unread="true"/);
      assert.equal(h.storageMap.has(DISMISS_KEY), false);
      const menu = openPriorityOptions(h);
      assert.doesNotMatch(menu.innerHTML, /restore-dismissed-priority/);
    }
  });
}

for (const [i18n, label] of [[false, 'Restore dismissed priority'], [true, '恢复已移出的优先对话']]) {
  test(label + ' restores live and same-session held-read cards together', t => {
    const error = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const unread = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const held = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const summaries = {
      [chatA]: { status: 2 }, [chatB]: { openCardCount: 1 }, [error]: { interrupted: true },
      [unread]: {}, [held]: {}
    };
    const h = openPriorityView(t, summaries, {
      modules: { i18n }, indexes: { serverUnread: { [unread]: true, [held]: true } }
    });
    clickCardAction(h, held, 'toggle-unread');
    for (const id of Object.keys(summaries)) clickCardAction(h, id);
    for (const id of Object.keys(summaries)) assert.match(cardHtml(h, id), /data-section-key="recent:day:/);
    assert.ok(openPriorityOptions(h).innerHTML.includes(label));
    clickMenuAction(h, 'restore-dismissed-priority');
    assert.deepEqual(JSON.parse(h.storageMap.get(DISMISS_KEY)), {});
    for (const id of Object.keys(summaries)) assert.match(cardHtml(h, id), /data-section-key="priority"/);
    assert.match(cardHtml(h, held), /data-attention="idle"/);
  });
}

test('Restore defaults clears dismissals even when preferences are already at defaults', t => {
  const h = openPriorityView(t, { [chatA]: { status: 2 } });
  clickCardAction(h, chatA);
  const menu = openPriorityOptions(h);
  clickMenuAction(h, 'restore-defaults');
  assert.deepEqual(JSON.parse(h.storageMap.get(DISMISS_KEY)), {});
  assert.match(cardHtml(h, chatA), /data-section-key="priority"/);
  assert.doesNotMatch(menu.innerHTML, /restore-dismissed-priority/);
});

test('Fallback context menu offers dismiss only while the card is in Priority', t => {
  const h = openPriorityView(t, { [chatA]: { interrupted: true } });
  function rightClick() {
    const card = h.makeEl('div');
    const tag = cardHtml(h, chatA).split('>')[0];
    for (const [, key, value] of tag.matchAll(/(data-[\w-]+)="([^"]*)"/g)) card.setAttribute(key, value);
    card.closest = sel => sel === '.ag-av-card[data-cascade-id]' ? card : null;
    h.getPanel().dispatch('contextmenu', { target: card });
    assert.equal(h.getOptionsMenu().hidden, false);
    return h.getOptionsMenu().innerHTML;
  }
  assert.match(rightClick(), /data-av-act="ctx-dismiss-priority"/);
  clickMenuAction(h, 'ctx-dismiss-priority');
  assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/);
  assert.doesNotMatch(rightClick(), /ctx-dismiss-priority/);
});

test('Closed attention scan tracks a dismissed second chat through idle and restart after an unread first chat', t => {
  const h = openPriorityView(t, { [chatA]: {}, [chatB]: { status: 2 } }, {
    indexes: { serverUnread: { [chatA]: true } }
  });
  clickCardAction(h, chatB);
  h.sandbox.__ag_set_activity_view_open(false);
  assert.match(h.getToggleBtn().innerHTML, /ag-av-toggle-dot/);
  function setStatus(status) {
    const ts = h.storeState.trajectorySummaries;
    const summaries = { ...ts.summaries, [chatB]: { ...ts.summaries[chatB], status } };
    h.storeState.trajectorySummaries = { ...ts, summaries };
    h.notifyStore();
  }
  setStatus(1);
  const idle = JSON.parse(h.storageMap.get(DISMISS_KEY))[chatB];
  assert.equal(idle.wasActive, false);
  assert.equal(idle.attentionState, 'idle');
  setStatus(2);
  assert.deepEqual(JSON.parse(h.storageMap.get(DISMISS_KEY)), {});
  h.sandbox.__ag_set_activity_view_open(true);
  assert.match(cardHtml(h, chatB), /data-section-key="priority"/);
  assert.match(cardHtml(h, chatB), /data-attention="active"/);
});

test('Empty and partially loaded indexes preserve dismissals for missing chats', t => {
  const h = openPriorityView(t, { [chatA]: { status: 2 }, [chatB]: {} });
  clickCardAction(h, chatA);
  const saved = h.storageMap.get(DISMISS_KEY);
  const ts = h.storeState.trajectorySummaries;
  for (const [hasLoadedInitialSummaries, topLevel] of [[true, {}], [false, { [chatB]: true }]]) {
    h.storeState.trajectorySummaries = { ...ts, hasLoadedInitialSummaries, indexes: { ...ts.indexes, topLevel } };
    h.notifyStore();
    assert.ok(!h.getPanel().innerHTML.includes(chatA));
    assert.equal(h.storageMap.get(DISMISS_KEY), saved);
  }
  h.storeState.trajectorySummaries = ts;
  h.notifyStore();
  assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/);
});

test('Hydrating store (hasLoadedInitialSummaries=false) freezes dismissed baselines in both open and closed scans', t => {
  const h = openPriorityView(t, { [chatA]: { status: 2 } });
  clickCardAction(h, chatA);
  const saved = h.storageMap.get(DISMISS_KEY);
  const ts = h.storeState.trajectorySummaries;

  // Open scan while hydrating with chatA present as status=1 must NOT lower wasActive to false.
  h.storeState.trajectorySummaries = {
    ...ts,
    hasLoadedInitialSummaries: false,
    summaries: { [chatA]: { ...ts.summaries[chatA], status: 1 } }
  };
  h.notifyStore();
  assert.equal(h.storageMap.get(DISMISS_KEY), saved);
  assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/);

  // Closed scan while hydrating must also freeze wasActive=true.
  h.sandbox.__ag_set_activity_view_open(false);
  h.notifyStore();
  assert.equal(h.storageMap.get(DISMISS_KEY), saved);

  // Once initial summaries finish loading with status=2 still running, chatA stays dismissed.
  h.storeState.trajectorySummaries = { ...ts, hasLoadedInitialSummaries: true };
  h.notifyStore();
  h.sandbox.__ag_set_activity_view_open(true);
  assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/);
});

test('Cross-window preview mismatch does not loop localStorage writes on storage sync', t => {
  const summaries = { [chatA]: {} };
  const a = openPriorityView(t, summaries);
  const b = openPriorityView(t, summaries);
  let writeCount = 0;
  const sharedStorage = {
    getItem: k => a.storageMap.get(k) ?? null,
    setItem: (k, v) => {
      if (k === DISMISS_KEY) writeCount += 1;
      a.storageMap.set(k, String(v));
    }
  };
  a.sandbox.localStorage = sharedStorage;
  b.sandbox.localStorage = sharedStorage;

  // Window A receives SQLite preview error; Window B has empty previewCache and is closed.
  assert.ok(a.previewRequests.length >= 1);
  a.sandbox.__ag_on_activity_previews(a.previewRequests[0].reqId, {
    ok: true,
    previews: { [chatA]: { text: 'Error details', hasError: true, sig: 'err-1' } }
  });
  b.sandbox.__ag_set_activity_view_open(false);

  writeCount = 0;
  clickCardAction(a, chatA);
  assert.equal(writeCount, 1);
  assert.equal(JSON.parse(a.storageMap.get(DISMISS_KEY))[chatA].attentionState, 'error');

  // Bidirectional storage events between A (loaded preview) and B (unloaded preview) must trigger 0 extra writes.
  for (const fn of b.winListeners.get('storage')) fn({ key: DISMISS_KEY, newValue: a.storageMap.get(DISMISS_KEY) });
  for (const fn of a.winListeners.get('storage')) fn({ key: DISMISS_KEY, newValue: a.storageMap.get(DISMISS_KEY) });
  assert.equal(writeCount, 1, 'Peer window without loaded preview must not rewrite dismissal record');
  assert.equal(JSON.parse(a.storageMap.get(DISMISS_KEY))[chatA].attentionState, 'error');
});

test('Cross-window restore recovers persisted live dismissals without syncing session-only held-read across windows', t => {
  const summaries = { [chatA]: {}, [chatB]: { status: 2 } };
  const indexes = { serverUnread: { [chatA]: true } };
  const a = openPriorityView(t, summaries, { indexes });
  const b = openPriorityView(t, summaries, { indexes });
  b.sandbox.localStorage = a.sandbox.localStorage;

  // Window A dismisses live chatB (persisted) and held-read chatA (session-only).
  clickCardAction(a, chatA, 'toggle-unread');
  clickCardAction(a, chatA);
  clickCardAction(a, chatB);
  assert.deepEqual(Object.keys(JSON.parse(a.storageMap.get(DISMISS_KEY))), [chatB]);
  assert.equal(a.storageMap.has('ag-activity-dismissed-sync-meta-v1'), false);

  // Sync Window B, then Window B clicks Restore dismissed priority -> chatB restores in both windows,
  // while Window A's local session-only held-read chatA stays untouched by cross-window storage sync.
  for (const fn of b.winListeners.get('storage')) fn({ key: DISMISS_KEY, newValue: a.storageMap.get(DISMISS_KEY) });
  openPriorityOptions(b);
  clickMenuAction(b, 'restore-dismissed-priority');
  for (const fn of a.winListeners.get('storage')) fn({ key: DISMISS_KEY, newValue: a.storageMap.get(DISMISS_KEY) });
  assert.match(cardHtml(b, chatB), /data-section-key="priority"/);
  assert.match(cardHtml(a, chatB), /data-section-key="priority"/);
  assert.match(cardHtml(a, chatA), /data-section-key="recent:day:/);
});

test('Without a store, dismissed manual unread stays quiet and synthetic DOM timestamps cannot change records', t => {
  const { createPriorityDismissalRecord } = loadActivityPureHelpers();
  const saved = JSON.stringify({
    [chatA]: createPriorityDismissalRecord({ modSec: 100, isUnread: true }, 500),
    [chatB]: createPriorityDismissalRecord({ modSec: 200, isActive: true }, 600)
  });
  const h = createActivityViewHarness({
    execute: false, nativeRows: [{ cid: chatA }],
    localStorage: { [DISMISS_KEY]: saved, [MANUAL_UNREAD_KEY]: JSON.stringify({ [chatA]: 400 }) }
  });
  delete h.listEl.__reactFiber$test;
  vm.runInNewContext(activityBundle, h.sandbox);
  t.after(h.cleanup);
  assert.doesNotMatch(h.getToggleBtn().innerHTML, /ag-av-toggle-dot/);
  h.sandbox.__ag_set_activity_view_open(true);
  assert.match(cardHtml(h, chatA), /data-unread="true"/);
  assert.match(cardHtml(h, chatA), /data-section-key="recent:day:/);
  assert.equal(h.storageMap.get(DISMISS_KEY), saved);
  h.sandbox.__ag_set_activity_view_open(false);
  assert.doesNotMatch(h.getToggleBtn().innerHTML, /ag-av-toggle-dot/);
});

test('Concurrent windows merge independent dismissals before storage events and refresh the peer on sync', t => {
  const summaries = { [chatA]: { status: 2 }, [chatB]: { interrupted: true } };
  const a = openPriorityView(t, summaries);
  const b = openPriorityView(t, summaries);
  // The harness copies Map inputs, so share the actual localStorage methods backed by A's Map.
  b.sandbox.localStorage = a.sandbox.localStorage;
  clickCardAction(a, chatA);
  assert.match(cardHtml(b, chatA), /data-section-key="priority"/);
  clickCardAction(b, chatB);
  assert.deepEqual(Object.keys(JSON.parse(a.storageMap.get(DISMISS_KEY))).sort(), [chatA, chatB]);
  assert.match(cardHtml(a, chatB), /data-section-key="priority"/);
  for (const fn of a.winListeners.get('storage')) fn({ key: DISMISS_KEY, newValue: a.storageMap.get(DISMISS_KEY) });
  for (const view of [a, b]) {
    for (const id of [chatA, chatB]) assert.match(cardHtml(view, id), /data-section-key="recent:day:/);
  }
});
