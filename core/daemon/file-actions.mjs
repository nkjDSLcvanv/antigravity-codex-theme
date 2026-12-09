/**
 * core/daemon/file-actions.mjs — Cross-platform OS file actions for the File Context Menu
 *
 * Handles `listApps`, `open`, `reveal`, and `openWith` requests forwarded from
 * the renderer via the `__agFileContextAction` CDP binding.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Normalize a `file://` URL or local path string into a clean local path,
 * stripping optional `#L12-L34` or `:line:col` suffixes.
 */
export function normalizeLocalPath(input, platform = process.platform) {
  if (!input || typeof input !== 'string') return '';
  let raw = input.trim();
  if (!raw || /^https?:\/\//i.test(raw)) return '';

  if (raw.startsWith('file://')) {
    try {
      raw = fileURLToPath(raw);
    } catch {
      raw = raw.replace(/^file:\/\/\/?/, '');
      try {
        raw = decodeURIComponent(raw);
      } catch {
        // Keep raw if malformed percent encoding
      }
      if (platform !== 'win32' && !raw.startsWith('/')) {
        raw = '/' + raw;
      }
    }
  }

  raw = raw.replace(/#L\d+(?:-L\d+)?$/i, '');
  raw = raw.replace(/:(\d+)(?::(\d+))?$/, '');
  if (platform === 'win32' && /^\/[A-Za-z]:\//.test(raw)) {
    raw = raw.slice(1);
  }
  return platform === 'win32' ? path.win32.normalize(raw) : path.posix.normalize(raw);
}

function findCommand(cmd, platform = process.platform) {
  try {
    const tool = platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(tool, [cmd], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const first = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

/**
 * Detect common editors / browsers installed on the current OS for "Open With".
 */
export function detectInstalledApps(platform = process.platform, env = process.env, existsFn = fs.existsSync) {
  const apps = [];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || '';
    const candidates = [
      {
        id: 'vscode',
        label: 'VS Code',
        cmds: ['code.cmd', 'code'],
        paths: [
          path.win32.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'),
          'C:\\Program Files\\Microsoft VS Code\\Code.exe',
          'D:\\Software\\Microsoft VS Code\\Code.exe'
        ]
      },
      {
        id: 'cursor',
        label: 'Cursor',
        cmds: ['cursor.cmd', 'cursor'],
        paths: [path.win32.join(localAppData, 'Programs', 'cursor', 'Cursor.exe')]
      },
      {
        id: 'notepadpp',
        label: 'Notepad++',
        cmds: ['notepad++'],
        paths: ['C:\\Program Files\\Notepad++\\notepad++.exe', 'C:\\Program Files (x86)\\Notepad++\\notepad++.exe']
      },
      {
        id: 'notepad',
        label: '记事本 (Notepad)',
        cmds: ['notepad.exe'],
        paths: ['C:\\Windows\\System32\\notepad.exe']
      },
      {
        id: 'edge',
        label: 'Microsoft Edge',
        cmds: [],
        paths: [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
        ]
      },
      {
        id: 'chrome',
        label: 'Google Chrome',
        cmds: [],
        paths: [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')
        ]
      }
    ];
    for (const c of candidates) {
      let resolved = c.paths.find((p) => p && existsFn(p)) || null;
      if (!resolved) {
        for (const cmd of c.cmds) {
          resolved = findCommand(cmd, platform);
          if (resolved) break;
        }
      }
      if (resolved) apps.push({ id: c.id, label: c.label, execPath: resolved });
    }
    return apps;
  }

  if (platform === 'darwin') {
    const candidates = [
      { id: 'vscode', label: 'VS Code', appName: 'Visual Studio Code', paths: ['/Applications/Visual Studio Code.app'] },
      { id: 'cursor', label: 'Cursor', appName: 'Cursor', paths: ['/Applications/Cursor.app'] },
      { id: 'zed', label: 'Zed', appName: 'Zed', paths: ['/Applications/Zed.app'] },
      { id: 'sublime', label: 'Sublime Text', appName: 'Sublime Text', paths: ['/Applications/Sublime Text.app'] },
      { id: 'textedit', label: 'TextEdit', appName: 'TextEdit', paths: ['/System/Applications/TextEdit.app'] }
    ];
    for (const c of candidates) {
      const resolved = c.paths.find((p) => existsFn(p)) || null;
      if (resolved) apps.push({ id: c.id, label: c.label, execPath: c.appName });
    }
    return apps;
  }

  // Linux
  const linuxCandidates = [
    { id: 'vscode', label: 'VS Code', cmds: ['code'] },
    { id: 'cursor', label: 'Cursor', cmds: ['cursor'] },
    { id: 'zed', label: 'Zed', cmds: ['zed', 'zeditor'] },
    { id: 'gedit', label: 'Text Editor (gedit)', cmds: ['gedit'] },
    { id: 'kate', label: 'Kate', cmds: ['kate'] }
  ];
  for (const c of linuxCandidates) {
    for (const cmd of c.cmds) {
      const resolved = findCommand(cmd, platform);
      if (resolved) {
        apps.push({ id: c.id, label: c.label, execPath: resolved });
        break;
      }
    }
  }
  return apps;
}

/**
 * Build the OS command `{ exe, args }` for a validated local path and action.
 * Exported as a pure function for deterministic cross-platform unit testing.
 */
export function buildPlatformCommand({ action, targetPath, isDir = false, app = null, appId = '' }, platform = process.platform) {
  if (platform === 'win32') {
    if (action === 'open') {
      return isDir
        ? { exe: 'explorer.exe', args: [targetPath] }
        : { exe: 'cmd.exe', args: ['/c', 'start', '', targetPath] };
    }
    if (action === 'reveal') {
      const safePath = targetPath.replace(/"/g, '');
      return isDir
        ? { exe: 'explorer.exe', args: [`"${safePath}"`], windowsVerbatimArguments: true }
        : { exe: 'explorer.exe', args: [`/select,"${safePath}"`], windowsVerbatimArguments: true };
    }
    if (action === 'openWith') {
      if (appId === 'default') {
        return isDir
          ? { exe: 'explorer.exe', args: [targetPath] }
          : { exe: 'cmd.exe', args: ['/c', 'start', '', targetPath] };
      }
      if (appId === 'system-dialog') {
        return { exe: 'rundll32.exe', args: ['shell32.dll,OpenAs_RunDLL', targetPath] };
      }
      if (!app?.execPath) return null;
      if (/\.(?:cmd|bat)$/i.test(app.execPath)) {
        return { exe: 'cmd.exe', args: ['/c', app.execPath, targetPath] };
      }
      return { exe: app.execPath, args: [targetPath] };
    }
    return null;
  }

  if (platform === 'darwin') {
    if (action === 'open') return { exe: 'open', args: [targetPath] };
    if (action === 'reveal') return { exe: 'open', args: ['-R', targetPath] };
    if (action === 'openWith') {
      if (appId === 'default') return { exe: 'open', args: [targetPath] };
      if (appId === 'system-dialog') return { exe: 'open', args: ['-R', targetPath] };
      if (!app?.execPath) return null;
      return { exe: 'open', args: ['-a', app.execPath, targetPath] };
    }
    return null;
  }

  // Linux / POSIX
  if (action === 'open') return { exe: 'xdg-open', args: [targetPath] };
  if (action === 'reveal') {
    const dir = isDir ? targetPath : path.posix.dirname(targetPath);
    return { exe: 'xdg-open', args: [dir] };
  }
  if (action === 'openWith') {
    if (appId === 'default') return { exe: 'xdg-open', args: [targetPath] };
    if (!app?.execPath) return null;
    return { exe: app.execPath, args: [targetPath] };
  }
  return null;
}

function defaultSpawnDetached(exe, args, options = {}) {
  const isConsoleWrapper = /(?:^|[\\/])cmd\.exe$/i.test(exe);
  const child = spawn(exe, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: isConsoleWrapper,
    ...options
  });
  child.unref();
}

export function createFileActionHandler({
  platform = process.platform,
  existsFn = fs.existsSync,
  statFn = fs.statSync,
  spawnFn = defaultSpawnDetached
} = {}) {
  let cachedApps = null;
  const getApps = () => {
    if (!cachedApps) cachedApps = detectInstalledApps(platform, process.env, existsFn);
    return cachedApps;
  };

  function handleFileAction(req = {}) {
    const action = String(req.action || '').trim();
    if (action === 'listApps') {
      return {
        ok: true,
        platform,
        apps: getApps().map(({ id, label }) => ({ id, label }))
      };
    }

    const targetPath = normalizeLocalPath(req.path, platform);
    if (!targetPath) {
      return { ok: false, error: 'Invalid file path' };
    }
    if (!existsFn(targetPath)) {
      return { ok: false, error: `File or directory not found: ${targetPath}` };
    }

    let isDir = false;
    try {
      isDir = Boolean(statFn(targetPath)?.isDirectory?.());
    } catch {
      isDir = false;
    }

    const appId = String(req.appId || '').trim();
    const app = appId && appId !== 'default' && appId !== 'system-dialog' ? getApps().find((a) => a.id === appId) || null : null;
    const cmd = buildPlatformCommand({ action, targetPath, isDir, app, appId }, platform);
    if (!cmd) {
      return { ok: false, error: `Unsupported action or app: ${action}${appId ? ` (${appId})` : ''}` };
    }

    try {
      spawnFn(cmd.exe, cmd.args, cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : undefined);
      return { ok: true, path: targetPath, action, appId: appId || undefined };
    } catch (err) {
      return { ok: false, error: err?.message || 'Failed to launch process' };
    }
  }

  return {
    getApps,
    handleFileAction
  };
}
