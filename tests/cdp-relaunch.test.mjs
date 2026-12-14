/**
 * tests/cdp-relaunch.test.mjs — Antigravity 2.33.0+ CDP Opt-In Detection, M2 Cold-Start Guards & BOM Safety Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  NON_HOST_CMD_RE,
  parsePosixEtimeSeconds,
  stripUtf8Bom
} from '../core/shared.mjs';
import {
  evaluateColdStartDecision,
  isActiveWalForProcess,
  createCdpRelaunchController
} from '../core/daemon/cdp-relaunch.mjs';
import { resolveCdpStatus, inspectLiveWindow } from '../core/installer/env.mjs';

test('parsePosixEtimeSeconds parses SS, MM:SS, HH:MM:SS, and D-HH:MM:SS accurately', () => {
  assert.equal(parsePosixEtimeSeconds('09'), 9);
  assert.equal(parsePosixEtimeSeconds('01:25'), 85);
  assert.equal(parsePosixEtimeSeconds('02:03:04'), 7384);
  assert.equal(parsePosixEtimeSeconds('1-00:01:05'), 86465);
  assert.equal(parsePosixEtimeSeconds(''), Infinity);
  assert.equal(parsePosixEtimeSeconds('bad'), Infinity);
});

test('NON_HOST_CMD_RE excludes renderer, utility, crashpad, and sidecar_sdk companion processes', () => {
  assert.equal(
    NON_HOST_CMD_RE.test('/Applications/Antigravity.app/Contents/MacOS/Antigravity'),
    false
  );
  assert.equal(
    NON_HOST_CMD_RE.test('/Applications/Antigravity.app/Contents/MacOS/Antigravity --remote-debugging-port=0'),
    false
  );
  assert.equal(
    NON_HOST_CMD_RE.test(
      '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --import=file:///Users/demo/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs'
    ),
    true
  );
  assert.equal(
    NON_HOST_CMD_RE.test('Antigravity.exe --type=renderer --user-data-dir=C:\\Users\\demo'),
    true
  );
  assert.equal(
    NON_HOST_CMD_RE.test('Antigravity.exe --ms-enable-electron-run-as-node main.js'),
    true
  );
});

test('stripUtf8Bom removes leading UTF-8 BOM without altering normal JSON strings', () => {
  const withBom = '\uFEFF{"enabled":true,"preset":"codex-pure-white"}';
  const parsed = JSON.parse(stripUtf8Bom(withBom));
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.preset, 'codex-pure-white');
  assert.equal(stripUtf8Bom('{"ok":1}'), '{"ok":1}');
});

test('evaluateColdStartDecision protects long-running sessions, active WAL writes, and cooldown windows', () => {
  const now = 1_700_000_100_000;

  assert.equal(
    evaluateColdStartDecision({
      proc: { pid: 100, elapsedSec: 3, hasCdpFlag: true, hasUpdatedFlag: false },
      nowMs: now
    }).action,
    'skip'
  );

  assert.equal(
    evaluateColdStartDecision({
      proc: { pid: 101, elapsedSec: 5, hasCdpFlag: false, hasUpdatedFlag: false },
      hasActivePort: true,
      nowMs: now
    }).action,
    'skip'
  );

  // Normal cold start <= 12s -> relaunch
  assert.deepEqual(
    evaluateColdStartDecision({
      proc: { pid: 102, elapsedSec: 6, hasCdpFlag: false, hasUpdatedFlag: false },
      guard: {},
      nowMs: now
    }),
    { action: 'relaunch', reason: 'cold-start-unflagged' }
  );

  // Already running > 12s -> exempt (never kill active user session)
  assert.equal(
    evaluateColdStartDecision({
      proc: { pid: 103, elapsedSec: 18, hasCdpFlag: false, hasUpdatedFlag: false },
      guard: {},
      nowMs: now
    }).action,
    'exempt'
  );

  // Post-update (--updated) allows up to 25s cold start window
  assert.deepEqual(
    evaluateColdStartDecision({
      proc: { pid: 104, elapsedSec: 18, hasCdpFlag: false, hasUpdatedFlag: true },
      guard: {},
      nowMs: now
    }),
    { action: 'relaunch', reason: 'cold-start-post-update' }
  );

  // Active WAL write within 15s -> exempt
  assert.equal(
    evaluateColdStartDecision({
      proc: { pid: 105, elapsedSec: 4, hasCdpFlag: false, hasUpdatedFlag: false },
      hasActiveWal: true,
      guard: {},
      nowMs: now
    }).reason,
    'active-wal-write'
  );

  // Guard cooldown (< 60s when previous relaunch never attached CDP) -> exempt
  assert.equal(
    evaluateColdStartDecision({
      proc: { pid: 106, elapsedSec: 4, hasCdpFlag: false, hasUpdatedFlag: false },
      guard: { lastRelaunchAtMs: now - 15000, handledPids: [] },
      nowMs: now
    }).reason,
    'cooldown-active'
  );

  // Consecutive user restart after previous relaunch succeeded (lastAttachedAtMs >= lastRelaunchAtMs) -> relaunch immediately after 3s debounce!
  assert.deepEqual(
    evaluateColdStartDecision({
      proc: { pid: 107, elapsedSec: 2, hasCdpFlag: false, hasUpdatedFlag: false },
      guard: { lastRelaunchAtMs: now - 15000, lastAttachedAtMs: now - 12000, handledPids: [106] },
      nowMs: now
    }),
    { action: 'relaunch', reason: 'cold-start-unflagged' }
  );

  // Tiny 3s debounce still guards against duplicate trigger on the same launch
  assert.equal(
    evaluateColdStartDecision({
      proc: { pid: 108, elapsedSec: 1, hasCdpFlag: false, hasUpdatedFlag: false },
      guard: { lastRelaunchAtMs: now - 1500, lastAttachedAtMs: now - 500, handledPids: [] },
      nowMs: now
    }).reason,
    'cooldown-active'
  );
});

test('isActiveWalForProcess ignores stale WAL flushed by previous closed session while protecting active generation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wal-guard-'));
  try {
    const walFile = path.join(tmpDir, '58b8db37-d172-4d42-b1dd-19915dba962e.db-wal');
    fs.writeFileSync(walFile, Buffer.alloc(8192, 1));
    const nowMs = Date.now();

    // Case 1: WAL was flushed 3s ago by previous Antigravity on Cmd+Q; new Antigravity started 2s ago -> NOT active!
    const prevQuitTime = new Date(nowMs - 3000);
    fs.utimesSync(walFile, prevQuitTime, prevQuitTime);
    assert.equal(
      isActiveWalForProcess(tmpDir, { windowSec: 15, procElapsedSec: 2, nowMs }),
      false
    );

    // Case 2: New Antigravity started 6s ago; WAL was flushed 8s ago (before boot) -> NOT active!
    const beforeBootTime = new Date(nowMs - 8000);
    fs.utimesSync(walFile, beforeBootTime, beforeBootTime);
    assert.equal(
      isActiveWalForProcess(tmpDir, { windowSec: 15, procElapsedSec: 6, nowMs }),
      false
    );

    // Case 3: Antigravity started 10s ago and WAL was actively written 1s ago (after boot + 2.5s) -> ACTIVE!
    const activeGenTime = new Date(nowMs - 1000);
    fs.utimesSync(walFile, activeGenTime, activeGenTime);
    assert.equal(
      isActiveWalForProcess(tmpDir, { windowSec: 15, procElapsedSec: 10, nowMs }),
      true
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveCdpStatus distinguishes ready, missing_opt_in_flag, stale_port_file, and app_not_running', () => {
  assert.equal(
    resolveCdpStatus({
      runningProcesses: [{ pid: 43177, channel: 'stable', hasCdpFlag: false }],
      channels: { stable: { portFileExists: false } },
      portFileExists: false
    }),
    'missing_opt_in_flag'
  );
  assert.equal(
    resolveCdpStatus({
      runningProcesses: [{ pid: 43177, channel: 'stable', hasCdpFlag: true }],
      channels: { stable: { portFileExists: false } },
      portFileExists: false
    }),
    'ready'
  );
  assert.equal(
    resolveCdpStatus({
      runningProcesses: [],
      channels: { stable: { portFileExists: true } },
      portFileExists: true
    }),
    'stale_port_file'
  );
  assert.equal(
    resolveCdpStatus({
      runningProcesses: [],
      channels: { stable: { portFileExists: false } },
      portFileExists: false
    }),
    'app_not_running'
  );
});

test('inspectLiveWindow rejects foreign apps occupying fallbackPort and falls through to real Antigravity port (Issue #21)', async () => {
  let foreignTargets = [];
  let realAgTargets = [];

  const foreignServer = http.createServer((req, res) => {
    if (req.url === '/json/list' || req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(foreignTargets));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const agServer = http.createServer((req, res) => {
    if (req.url === '/json/list' || req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(realAgTargets));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => foreignServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => agServer.listen(0, '127.0.0.1', r));
  const foreignPort = foreignServer.address().port;
  const agPort = agServer.address().port;

  const OrigWebSocket = globalThis.WebSocket;
  class MockInspectWs extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const msg = JSON.parse(String(raw));
      const isRealAg = String(this.url).includes('REAL_AG_TARGET');
      queueMicrotask(() => {
        this.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({
              id: msg.id,
              result: {
                result: {
                  value: isRealAg
                    ? { __isHost: true, hasStyle: true, version: '1.4.4-test' }
                    : { __isHost: false, hasStyle: false, version: null }
                }
              }
            })
          })
        );
      });
    }
    close() {}
  }
  globalThis.WebSocket = MockInspectWs;

  const missingFile = path.join(os.tmpdir(), `ag-missing-port-${Date.now()}`);
  try {
    // Case 1: Chrome on fallbackPort with 0 allowed-origin pages -> reachable MUST be false
    foreignTargets = [
      {
        id: 'CHROME_1',
        type: 'page',
        title: 'GitHub',
        url: 'https://github.com/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${foreignPort}/devtools/page/CHROME_1`
      }
    ];
    const resChrome = await inspectLiveWindow(missingFile, foreignPort);
    assert.equal(resChrome.reachable, false);
    assert.equal(resChrome.fallbackPortOccupied, true);
    assert.deepEqual(resChrome.occupiedPorts, [foreignPort]);

    // Case 2: Foreign local Electron app on fallbackPort (__isHost: false) -> reachable MUST be false
    foreignTargets = [
      {
        id: 'OTHER_ELECTRON',
        type: 'page',
        title: 'Other App',
        url: 'http://127.0.0.1:3000/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${foreignPort}/devtools/page/OTHER_ELECTRON`
      }
    ];
    const resForeign = await inspectLiveWindow(missingFile, foreignPort);
    assert.equal(resForeign.reachable, false);
    assert.equal(resForeign.fallbackPortOccupied, true);

    // Case 3: Stable fallbackPort occupied by foreign app while Insiders fallbackPort has genuine Antigravity -> continues and finds real host!
    realAgTargets = [
      {
        id: 'REAL_AG_TARGET',
        type: 'page',
        title: 'Antigravity - Insiders',
        url: `https://127.0.0.1:${agPort}/c/live`,
        webSocketDebuggerUrl: `ws://127.0.0.1:${agPort}/devtools/page/REAL_AG_TARGET`
      }
    ];
    const resMulti = await inspectLiveWindow({
      portFile: missingFile,
      channels: {
        stable: { appExists: true, portFile: missingFile, fallbackPort: foreignPort },
        insiders: { appExists: true, portFile: missingFile, fallbackPort: agPort }
      }
    });
    assert.equal(resMulti.reachable, true);
    assert.equal(resMulti.port, agPort);
    assert.equal(resMulti.targetId, 'REAL_AG_TARGET');
  } finally {
    globalThis.WebSocket = OrigWebSocket;
    foreignServer.close();
    agServer.close();
  }
});

test('createCdpRelaunchController short-circuits exempted & reachable channels on POSIX (darwin/linux) without spawning ps', async () => {
  for (const platform of ['darwin', 'linux']) {
    let psCalls = 0;
    const alivePids = new Set([4242]);
    const psLine =
      platform === 'darwin'
        ? '4242 01:30 /Applications/Antigravity.app/Contents/MacOS/Antigravity\n'
        : '4242 01:30 /usr/bin/antigravity\n';

    const ctrl = createCdpRelaunchController({
      platform,
      isPidAliveImpl: (pid) => alivePids.has(pid),
      readPortFromFileImpl: () => null,
      execFileAsyncImpl: async (bin) => {
        if (bin === 'ps') psCalls += 1;
        return { status: 0, stdout: psLine };
      }
    });

    const activeConfig = {
      enabled: true,
      channel: 'stable',
      modules: { cdpAutoRelaunch: true },
      endpoints: [{ channel: 'stable', portFile: '', channelInstalled: true, conversationsDir: '' }]
    };

    // 1. If channel is already reachable, must short-circuit with 0 ps calls
    await ctrl.maybeAutoRelaunchColdStartWithoutCdp({
      activeConfig,
      reachableChannels: new Set(['stable'])
    });
    assert.equal(psCalls, 0, `${platform} must not spawn ps when channel is already reachable`);

    // 2. First probe sees 90s uptime -> exempts PID 4242 for stable channel
    await ctrl.maybeAutoRelaunchColdStartWithoutCdp({
      activeConfig,
      reachableChannels: new Set()
    });
    assert.equal(psCalls, 1);

    // 3. Subsequent probes while PID 4242 is alive must short-circuit with 0 extra ps calls
    await ctrl.maybeAutoRelaunchColdStartWithoutCdp({
      activeConfig,
      reachableChannels: new Set()
    });
    await ctrl.maybeAutoRelaunchColdStartWithoutCdp({
      activeConfig,
      reachableChannels: new Set()
    });
    assert.equal(psCalls, 1, `${platform} must skip ps while channel host PID is exempted and alive`);
  }
});

test('createCdpRelaunchController throttles idle probes when idleWatchersActive, honors forceProbe, and caches transient win32 PIDs', async () => {
  let nowMs = 1_700_000_000_000;
  let tasklistCalls = 0;
  let psCimCalls = 0;
  const alivePids = new Set([7001, 7002]);

  const ctrl = createCdpRelaunchController({
    platform: 'win32',
    idleProbeIntervalMs: 8000,
    transientSkipTtlMs: 15000,
    nowMsImpl: () => nowMs,
    isPidAliveImpl: (pid) => alivePids.has(pid),
    readPortFromFileImpl: () => null,
    execFileAsyncImpl: async (bin) => {
      if (bin === 'tasklist') {
        tasklistCalls += 1;
        return {
          status: 0,
          stdout: '"Antigravity.exe","7001","Console","1","10,000 K"\r\n"Antigravity.exe","7002","Console","1","10,000 K"\r\n'
        };
      }
      if (bin === 'powershell') {
        psCimCalls += 1;
        return {
          status: 0,
          stdout: JSON.stringify({
            hosts: [
              // 7001 has empty exePath (e.g. UAC/restricted), 7002 already has --remote-debugging-port
              { pid: 7001, name: 'Antigravity.exe', exe: '', cmd: 'Antigravity.exe', elapsedSec: 3 },
              { pid: 7002, name: 'Antigravity.exe', exe: 'C:\\AG\\Antigravity.exe', cmd: 'Antigravity.exe --remote-debugging-port=0', elapsedSec: 3 }
            ],
            nonHostPids: []
          })
        };
      }
      return { status: 0, stdout: '' };
    }
  });

  const activeConfig = {
    enabled: true,
    channel: 'stable',
    modules: { cdpAutoRelaunch: true },
    endpoints: [{ channel: 'stable', portFile: '', channelInstalled: true, conversationsDir: '' }]
  };

  // First probe runs tasklist + PowerShell CIM once and caches both PIDs
  await ctrl.maybeAutoRelaunchColdStartWithoutCdp({
    activeConfig,
    reachableChannels: new Set(),
    idleWatchersActive: true,
    forceProbe: false
  });
  assert.equal(tasklistCalls, 1);
  assert.equal(psCimCalls, 1);

  // Within idleProbeIntervalMs (8s) with idleWatchersActive=true -> skipped completely
  nowMs += 2500;
  await ctrl.maybeAutoRelaunchColdStartWithoutCdp({
    activeConfig,
    reachableChannels: new Set(),
    idleWatchersActive: true,
    forceProbe: false
  });
  assert.equal(tasklistCalls, 1, 'Idle probe within interval must be throttled when idleWatchersActive');
  assert.equal(psCimCalls, 1);

  // forceProbe=true (from fs.watch cold-start trigger) runs tasklist immediately,
  // but skips PowerShell CIM because 7001 (empty exePath TTL) & 7002 (hasCdpFlag) are cached!
  await ctrl.maybeAutoRelaunchColdStartWithoutCdp({
    activeConfig,
    reachableChannels: new Set(),
    idleWatchersActive: true,
    forceProbe: true
  });
  assert.equal(tasklistCalls, 2, 'forceProbe=true must run immediately despite idle throttle');
  assert.equal(psCimCalls, 1, 'Cached empty-exePath and CDP-flagged PIDs must not re-invoke PowerShell CIM');
});

test('createCdpRelaunchController guards concurrent async probes with inFlight lock', async () => {
  let psCalls = 0;
  let releaseProbe;
  const ctrl = createCdpRelaunchController({
    platform: 'linux',
    isPidAliveImpl: () => false,
    readPortFromFileImpl: () => null,
    execFileAsyncImpl: () =>
      new Promise((resolve) => {
        psCalls += 1;
        releaseProbe = () => resolve({ status: 0, stdout: '' });
      })
  });

  const activeConfig = {
    enabled: true,
    channel: 'stable',
    modules: { cdpAutoRelaunch: true },
    endpoints: [{ channel: 'stable', portFile: '', channelInstalled: true, conversationsDir: '' }]
  };

  const p1 = ctrl.maybeAutoRelaunchColdStartWithoutCdp({ activeConfig, reachableChannels: new Set() });
  const p2 = ctrl.maybeAutoRelaunchColdStartWithoutCdp({ activeConfig, reachableChannels: new Set() });
  assert.equal(await p2, false, 'Overlapping call while probe is in-flight must short-circuit');
  assert.equal(psCalls, 1);
  releaseProbe();
  assert.equal(await p1, false);
});
