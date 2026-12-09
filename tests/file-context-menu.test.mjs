/**
 * tests/file-context-menu.test.mjs — Cross-platform File Context Menu & OS Action Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeLocalPath,
  buildPlatformCommand,
  createFileActionHandler
} from '../core/daemon/file-actions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('normalizeLocalPath handles file:// URLs, line anchors, and rejects HTTP URLs', () => {
  assert.equal(normalizeLocalPath('https://example.com/a.txt', 'win32'), '');
  assert.equal(normalizeLocalPath('http://127.0.0.1:8080/test', 'darwin'), '');
  assert.equal(normalizeLocalPath('', 'win32'), '');

  assert.equal(
    normalizeLocalPath('file:///D:/project/notes.md#L10-L20', 'win32'),
    'D:\\project\\notes.md'
  );
  assert.equal(
    normalizeLocalPath('D:\\project\\app.mjs:42:5', 'win32'),
    'D:\\project\\app.mjs'
  );
  assert.equal(
    normalizeLocalPath('file:///Users/alice/docs/readme.md#L5', 'darwin'),
    '/Users/alice/docs/readme.md'
  );
});

test('buildPlatformCommand produces accurate OS commands for win32, darwin, and linux', () => {
  // win32
  assert.deepEqual(
    buildPlatformCommand({ action: 'open', targetPath: 'D:\\docs\\a.txt', isDir: false }, 'win32'),
    { exe: 'cmd.exe', args: ['/c', 'start', '', 'D:\\docs\\a.txt'] }
  );
  assert.deepEqual(
    buildPlatformCommand({ action: 'reveal', targetPath: 'D:\\docs\\a.txt', isDir: false }, 'win32'),
    { exe: 'explorer.exe', args: ['/select,"D:\\docs\\a.txt"'], windowsVerbatimArguments: true }
  );
  assert.deepEqual(
    buildPlatformCommand(
      { action: 'openWith', targetPath: 'D:\\docs\\a.txt', appId: 'system-dialog' },
      'win32'
    ),
    { exe: 'rundll32.exe', args: ['shell32.dll,OpenAs_RunDLL', 'D:\\docs\\a.txt'] }
  );
  assert.deepEqual(
    buildPlatformCommand(
      {
        action: 'openWith',
        targetPath: 'D:\\docs\\a.txt',
        appId: 'vscode',
        app: { id: 'vscode', label: 'VS Code', execPath: 'C:\\VSCode\\code.cmd' }
      },
      'win32'
    ),
    { exe: 'cmd.exe', args: ['/c', 'C:\\VSCode\\code.cmd', 'D:\\docs\\a.txt'] }
  );

  // darwin
  assert.deepEqual(
    buildPlatformCommand({ action: 'open', targetPath: '/Users/a/test.md', isDir: false }, 'darwin'),
    { exe: 'open', args: ['/Users/a/test.md'] }
  );
  assert.deepEqual(
    buildPlatformCommand({ action: 'reveal', targetPath: '/Users/a/test.md', isDir: false }, 'darwin'),
    { exe: 'open', args: ['-R', '/Users/a/test.md'] }
  );
  assert.deepEqual(
    buildPlatformCommand(
      {
        action: 'openWith',
        targetPath: '/Users/a/test.md',
        appId: 'vscode',
        app: { id: 'vscode', label: 'VS Code', execPath: 'Visual Studio Code' }
      },
      'darwin'
    ),
    { exe: 'open', args: ['-a', 'Visual Studio Code', '/Users/a/test.md'] }
  );

  // linux
  assert.deepEqual(
    buildPlatformCommand({ action: 'open', targetPath: '/home/a/test.md', isDir: false }, 'linux'),
    { exe: 'xdg-open', args: ['/home/a/test.md'] }
  );
  assert.deepEqual(
    buildPlatformCommand({ action: 'reveal', targetPath: '/home/a/test.md', isDir: false }, 'linux'),
    { exe: 'xdg-open', args: ['/home/a'] }
  );
});

test('createFileActionHandler validates existence and dispatches spawnFn cleanly', () => {
  const calls = [];
  const handler = createFileActionHandler({
    platform: 'darwin',
    existsFn: (p) => p === '/Applications/Visual Studio Code.app' || p === '/tmp/demo.txt',
    statFn: () => ({ isDirectory: () => false }),
    spawnFn: (exe, args) => calls.push({ exe, args })
  });

  const listRes = handler.handleFileAction({ action: 'listApps' });
  assert.equal(listRes.ok, true);
  assert.ok(listRes.apps.some((a) => a.id === 'vscode'));

  const missingRes = handler.handleFileAction({ action: 'open', path: '/tmp/nope.txt' });
  assert.equal(missingRes.ok, false);

  const openRes = handler.handleFileAction({ action: 'open', path: 'file:///tmp/demo.txt#L12' });
  assert.equal(openRes.ok, true);
  assert.deepEqual(calls[0], { exe: 'open', args: ['/tmp/demo.txt'] });

  const revealRes = handler.handleFileAction({ action: 'reveal', path: '/tmp/demo.txt' });
  assert.equal(revealRes.ok, true);
  assert.deepEqual(calls[1], { exe: 'open', args: ['-R', '/tmp/demo.txt'] });
});

test('runtime 72-file-context-menu.js executes cleanly in assembled bundle, opens menu & submenu, and cleans up', async () => {
  const vm = await import('node:vm');
  const head = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/00-head.js'), 'utf8');
  const mod = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/72-file-context-menu.js'), 'utf8');
  const tail = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/90-tail.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT_DIR, 'core/styles/43-file-context-menu.css'), 'utf8');
  assert.match(css, /#ag-file-ctx-menu/);
  assert.match(css, /#ag-file-ctx-submenu/);

  const docListeners = new Map();
  const winListeners = new Map();
  const appendedNodes = [];
  const bindingCalls = [];

  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; }
      },
      children: [],
      attrs: {},
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      _listeners: new Map(),
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatchEvent(ev) {
        for (const fn of this._listeners.get(ev.type) || []) fn(ev);
      },
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      insertAdjacentHTML() {},
      remove() {
        const idx = appendedNodes.indexOf(this);
        if (idx >= 0) appendedNodes.splice(idx, 1);
      },
      contains(other) {
        if (other === this) return true;
        return this.children.some((c) => c.contains?.(other));
      },
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      getBoundingClientRect() { return { left: 100, top: 100, right: 260, bottom: 220, width: 160, height: 120 }; },
      closest() { return null; }
    };
    return el;
  }

  const headEl = makeEl('head');
  const bodyEl = makeEl('body');
  bodyEl.appendChild = (child) => {
    appendedNodes.push(child);
    bodyEl.children.push(child);
    return child;
  };
  const docEl = makeEl('html');

  const mockDocument = {
    documentElement: docEl,
    head: headEl,
    body: bodyEl,
    readyState: 'complete',
    createElement: makeEl,
    getElementById: (id) => appendedNodes.find((n) => n.id === id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const arr = docListeners.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    execCommand: () => true
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Map,
    Set,
    WeakMap,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Math,
    Date,
    RegExp,
    Error,
    decodeURIComponent,
    document: mockDocument,
    navigator: { clipboard: { writeText: async () => {} } },
    MutationObserver: class { observe() {} disconnect() {} },
    innerWidth: 1280,
    innerHeight: 800,
    location: { protocol: 'https:', hostname: '127.0.0.1', href: 'https://127.0.0.1:10195/' },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const arr = winListeners.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    __agFileContextAction: (raw) => {
      const req = JSON.parse(raw);
      bindingCalls.push(req);
      if (req.action === 'listApps' && typeof sandbox.__ag_on_file_context_result === 'function') {
        sandbox.__ag_on_file_context_result(req.reqId, { ok: true, apps: [{ id: 'vscode', label: 'VS Code' }] });
      } else if (typeof sandbox.__ag_on_file_context_result === 'function') {
        sandbox.__ag_on_file_context_result(req.reqId, { ok: true });
      }
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.self = sandbox;

  const bootPayload = {
    version: '1.5.8-test',
    platform: 'win32',
    enabled: true,
    modules: {
      theme: false,
      i18n: true,
      metrics: false,
      quota: false,
      quotaSidebar: false,
      activityView: false,
      usageAnalytics: false,
      fileContextMenu: true,
      promptSuggestions: false,
      deadlockHealer: false,
      zoomShortcuts: false,
      customCss: false,
      customJs: false
    }
  };

  const script = `${head}\n${mod}\n${tail}`.replace(
    '})(__AG_BOOT_PAYLOAD__);',
    `})(${JSON.stringify(bootPayload)});`
  );
  vm.runInNewContext(script, sandbox);

  assert.ok(bindingCalls.some((c) => c.action === 'listApps'));
  assert.ok(Array.isArray(sandbox.__ag_cleanup_fns) && sandbox.__ag_cleanup_fns.length >= 1);

  const pill = makeEl('button');
  pill.setAttribute('title', 'D:\\project\\demo.txt');
  pill.closest = (sel) => (sel.includes('inline-pill') ? pill : null);

  let prevented = false;
  for (const fn of docListeners.get('contextmenu') || []) {
    fn({ target: pill, clientX: 120, clientY: 140, preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
  }
  assert.equal(prevented, true);

  const menu = mockDocument.getElementById('ag-file-ctx-menu');
  assert.ok(menu, 'Context menu should mount');
  assert.equal(menu.children.length, 5); // Open File, Open With, Sep, Copy Path, Reveal

  // Trigger Reveal in Explorer click
  const revealBtn = menu.children[4];
  revealBtn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  assert.ok(bindingCalls.some((c) => c.action === 'reveal' && c.path === 'D:\\project\\demo.txt'));

  // Run cleanup
  for (const fn of sandbox.__ag_cleanup_fns) fn();
  assert.equal((docListeners.get('contextmenu') || []).length, 0);
});
