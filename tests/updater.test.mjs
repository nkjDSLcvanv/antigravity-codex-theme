/**
 * tests/updater.test.mjs — Updater Pool Cancellation, Atomic Swap & Rollback Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { applyPluginUpdate, defaultFetchBuffer, defaultFetchJson } from '../core/daemon/updater.mjs';

function makeFixtureCore(tmpDir, version = '1.5.11', content = '// old core\n') {
  const coreDir = path.join(tmpDir, 'core');
  const userDir = path.join(tmpDir, 'user');
  fs.mkdirSync(coreDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  const buf = Buffer.from(content, 'utf8');
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(path.join(coreDir, 'daemon.mjs'), buf);
  fs.writeFileSync(
    path.join(coreDir, 'manifest.json'),
    JSON.stringify({
      version,
      files: {
        'daemon.mjs': { sha256: sha, bytes: buf.length },
        'styles/10-light-codex.css': { sha256: sha, bytes: buf.length },
        'i18n.json': { sha256: sha, bytes: buf.length },
        'runtime/50-telemetry-ui.js': { sha256: sha, bytes: buf.length }
      }
    })
  );
  fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'antigravity-codex-theme', version }));
  fs.writeFileSync(path.join(userDir, 'config.json'), JSON.stringify({ preset: 'codex-dark', keepMe: true }));
  return { coreDir };
}

test('applyPluginUpdate aborts remaining pool workers on failure and leaves no orphan .update-stage-* dir', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-updater-abort-'));
  try {
    makeFixtureCore(tmpDir);
    const validBuf = Buffer.from('// ok\n', 'utf8');
    const validSha = crypto.createHash('sha256').update(validBuf).digest('hex');
    const files = {};
    for (let i = 0; i < 20; i += 1) files[`part-${i}.mjs`] = { sha256: validSha, bytes: validBuf.length };

    let fetchCalls = 0;
    let sawAborted = false;
    const res = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'main',
      scheduleRestart: false,
      fetchJson: async () => ({ version: '1.5.13', files }),
      fetchBuffer: async (url, opts = {}) => {
        fetchCalls += 1;
        if (url.endsWith('part-0.mjs')) throw new Error('simulated 404 on part-0');
        await new Promise((r) => setTimeout(r, 30));
        if (opts.signal?.aborted) sawAborted = true;
        return validBuf;
      }
    });

    assert.equal(res.ok, false);
    assert.equal(sawAborted, true);
    assert.ok(fetchCalls <= 8, `expected early abort, got ${fetchCalls} fetches`);
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(fs.readdirSync(tmpDir).filter((n) => n.startsWith('.update-stage-')), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('applyPluginUpdate rolls back core/ from core.prev/ on swap failure and retries transient EBUSY', async () => {
  // 1. Non-retryable EIO on final swap -> rolls back core/ automatically
  const tmpRollback = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-updater-rb-'));
  try {
    const { coreDir } = makeFixtureCore(tmpRollback, '1.5.11', '// original core\n');
    const newBuf = Buffer.from('// new v1.5.13\n', 'utf8');
    const newSha = crypto.createHash('sha256').update(newBuf).digest('hex');
    const targetPrev = path.join(tmpRollback, 'core.prev');
    let failedSwap = false;
    const res = await applyPluginUpdate({
      targetDir: tmpRollback,
      ref: 'main',
      scheduleRestart: false,
      fsImpl: {
        ...fs,
        renameSync(src, dest) {
          if (dest === coreDir && src !== targetPrev && !failedSwap) {
            failedSwap = true;
            const err = new Error('simulated EIO');
            err.code = 'EIO';
            throw err;
          }
          return fs.renameSync(src, dest);
        }
      },
      fetchJson: async () => ({ version: '1.5.13', files: { 'daemon.mjs': { sha256: newSha, bytes: newBuf.length } } }),
      fetchBuffer: async (url) => {
        if (url.endsWith('core/daemon.mjs')) return newBuf;
        throw new Error('optional omitted');
      }
    });
    assert.equal(res.ok, false);
    assert.equal(failedSwap, true);
    assert.equal(fs.readFileSync(path.join(coreDir, 'daemon.mjs'), 'utf8'), '// original core\n');
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpRollback, 'user', 'config.json'), 'utf8')).keepMe, true);
  } finally {
    fs.rmSync(tmpRollback, { recursive: true, force: true });
  }

  // 2. Transient EBUSY on Windows retries and succeeds atomically
  const tmpBusy = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-updater-ebusy-'));
  try {
    const { coreDir } = makeFixtureCore(tmpBusy, '1.5.11', '// old v1.5.11\n');
    const newBuf = Buffer.from('// new v1.5.13\n', 'utf8');
    const newSha = crypto.createHash('sha256').update(newBuf).digest('hex');
    let busyCount = 0;
    const res = await applyPluginUpdate({
      targetDir: tmpBusy,
      ref: 'main',
      scheduleRestart: false,
      fsImpl: {
        ...fs,
        renameSync(src, dest) {
          if (dest === coreDir && busyCount < 2) {
            busyCount += 1;
            const err = new Error('transient EBUSY');
            err.code = 'EBUSY';
            throw err;
          }
          return fs.renameSync(src, dest);
        }
      },
      fetchJson: async () => ({ version: '1.5.13', files: { 'daemon.mjs': { sha256: newSha, bytes: newBuf.length } } }),
      fetchBuffer: async (url) => {
        if (url.endsWith('core/daemon.mjs')) return newBuf;
        if (url.endsWith('package.json')) return Buffer.from(JSON.stringify({ name: 'antigravity-codex-theme', version: '1.5.13' }));
        throw new Error('optional omitted');
      }
    });
    assert.equal(res.ok, true);
    assert.equal(busyCount, 2);
    assert.equal(fs.readFileSync(path.join(coreDir, 'daemon.mjs'), 'utf8'), '// new v1.5.13\n');
    assert.equal(fs.readFileSync(path.join(tmpBusy, 'core.prev', 'daemon.mjs'), 'utf8'), '// old v1.5.11\n');
  } finally {
    fs.rmSync(tmpBusy, { recursive: true, force: true });
  }
});

test('defaultFetchJson and defaultFetchBuffer retry transient timeout/5xx with backoff, skip 4xx, and stop on abort (Issue #55)', async () => {
  // 1. Retries TimeoutError and HTTP 502 with linear backoff, then succeeds
  const jsonDelays = [];
  let jsonCalls = 0;
  const jsonResult = await defaultFetchJson('https://raw.githubusercontent.com/example/manifest.json', {
    maxRetries: 2,
    retryDelayMs: 10,
    sleepImpl: async (ms) => {
      jsonDelays.push(ms);
    },
    fetchImpl: async () => {
      jsonCalls += 1;
      if (jsonCalls === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      if (jsonCalls === 2) return { ok: false, status: 502 };
      return { ok: true, status: 200, json: async () => ({ version: '1.6.5' }) };
    }
  });
  assert.deepEqual(jsonResult, { version: '1.6.5' });
  assert.equal(jsonCalls, 3);
  assert.deepEqual(jsonDelays, [10, 20]);

  // 2. Does not retry non-retryable HTTP 404
  let notFoundCalls = 0;
  const notFoundDelays = [];
  await assert.rejects(
    () =>
      defaultFetchJson('https://raw.githubusercontent.com/example/missing.json', {
        maxRetries: 2,
        retryDelayMs: 10,
        sleepImpl: async (ms) => {
          notFoundDelays.push(ms);
        },
        fetchImpl: async () => {
          notFoundCalls += 1;
          return { ok: false, status: 404 };
        }
      }),
    /HTTP 404/
  );
  assert.equal(notFoundCalls, 1);
  assert.deepEqual(notFoundDelays, []);

  // 3. Buffer fetch retries transient network error, and enriches cause.code when exhausted
  let bufCalls = 0;
  const okBuf = await defaultFetchBuffer('https://raw.githubusercontent.com/example/core.js', {
    maxRetries: 2,
    retryDelayMs: 5,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      bufCalls += 1;
      if (bufCalls === 1) {
        const netErr = new TypeError('fetch failed');
        netErr.cause = { code: 'ECONNRESET' };
        throw netErr;
      }
      const bytes = Buffer.from('// recovered\n', 'utf8');
      return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    }
  });
  assert.equal(okBuf.toString('utf8'), '// recovered\n');
  assert.equal(bufCalls, 2);

  await assert.rejects(
    () =>
      defaultFetchBuffer('https://raw.githubusercontent.com/example/core.js', {
        maxRetries: 1,
        retryDelayMs: 5,
        sleepImpl: async () => {},
        fetchImpl: async () => {
          const netErr = new TypeError('fetch failed');
          netErr.cause = { code: 'ETIMEDOUT' };
          throw netErr;
        }
      }),
    /fetch failed \(ETIMEDOUT\)/
  );

  // 4. External AbortController cancels during retry backoff immediately without another fetch
  const ac = new AbortController();
  let abortCalls = 0;
  const pending = defaultFetchBuffer('https://raw.githubusercontent.com/example/slow.js', {
    maxRetries: 2,
    retryDelayMs: 5000,
    signal: ac.signal,
    fetchImpl: async () => {
      abortCalls += 1;
      setTimeout(() => ac.abort(new DOMException('Pool cancelled', 'AbortError')), 15);
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
  });
  await assert.rejects(() => pending, /Pool cancelled|Aborted/);
  assert.equal(abortCalls, 1);
});
