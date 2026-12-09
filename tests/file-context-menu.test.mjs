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

test('runtime 72-file-context-menu.js and styles 43-file-context-menu.css exist and wire cleanup', () => {
  const js = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/72-file-context-menu.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT_DIR, 'core/styles/43-file-context-menu.css'), 'utf8');
  assert.match(js, /MODULES\.fileContextMenu !== false/);
  assert.match(js, /__agFileContextAction/);
  assert.match(js, /registerCleanup\(/);
  assert.match(css, /#ag-file-ctx-menu/);
  assert.match(css, /#ag-file-ctx-submenu/);
});
