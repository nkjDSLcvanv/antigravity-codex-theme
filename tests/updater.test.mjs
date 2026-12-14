/**
 * tests/updater.test.mjs — Updater Concurrency Cancellation, Atomic Swap & Rollback Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { applyPluginUpdate } from '../core/daemon/updater.mjs';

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
  return { coreDir, userDir, buf, sha };
}

test('applyPluginUpdate aborts remaining pool downloads on first failure and leaves no orphan .update-stage-* dir', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-updater-abort-'));
  try {
    makeFixtureCore(tmpDir);
    const validBuf = Buffer.from('// ok file\n', 'utf8');
    const validSha = crypto.createHash('sha256').update(validBuf).digest('hex');
    const files = {};
    for (let i = 0; i < 24; i += 1) {
      files[`part-${i}.mjs`] = { sha256: validSha, bytes: validBuf.length };
    }

    let fetchCalls = 0;
    let sawAbortedSignal = false;
    const res = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'main',
      scheduleRestart: false,
      fetchJson: async () => ({ version: '1.5.13', files }),
      fetchBuffer: async (url, opts = {}) => {
        fetchCalls += 1;
        if (url.endsWith('part-0.mjs')) {
          throw new Error('simulated 404 on part-0');
        }
        await new Promise((resolve) => setTimeout(resolve, 35));
        if (opts.signal?.aborted) {
          sawAbortedSignal = true;
        }
        return validBuf;
      }
    });

    assert.equal(res.ok, false);
    assert.match(res.error, /part-0/);
    assert.equal(sawAbortedSignal, true, 'In-flight workers must receive aborted signal after first failure');
    assert.ok(fetchCalls <= 8, `Pool must stop scheduling remaining items after failure (got ${fetchCalls} fetches)`);

    // Wait beyond in-flight delay to verify no late worker recreates .update-stage-*
    await new Promise((resolve) => setTimeout(resolve, 80));
    const leftovers = fs.readdirSync(tmpDir).filter((name) => name.startsWith('.update-stage-'));
    assert.deepEqual(leftovers, [], 'No orphan .update-stage-* directory may remain after aborted update');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'core', 'daemon.mjs'), 'utf8'), '// old core\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('applyPluginUpdate rolls back core/ from core.prev/ automatically when final atomic rename fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-updater-rollback-'));
  try {
    const { coreDir } = makeFixtureCore(tmpDir, '1.5.11', '// original working core\n');
    const newBuf = Buffer.from('// new core v1.5.13\n', 'utf8');
    const newSha = crypto.createHash('sha256').update(newBuf).digest('hex');
    const remoteManifest = {
      version: '1.5.13',
      files: { 'daemon.mjs': { sha256: newSha, bytes: newBuf.length } }
    };

    const targetPrev = path.join(tmpDir, 'core.prev');
    let failedSwapOnce = false;
    const failingFs = {
      ...fs,
      renameSync(src, dest) {
        // Allow core -> core.prev, then fail stageCore -> core with non-retryable EIO
        if (dest === coreDir && src !== targetPrev && !failedSwapOnce) {
          failedSwapOnce = true;
          const err = new Error('simulated swap EIO');
          err.code = 'EIO';
          throw err;
        }
        return fs.renameSync(src, dest);
      }
    };

    const res = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'main',
      scheduleRestart: false,
      fsImpl: failingFs,
      fetchJson: async () => remoteManifest,
      fetchBuffer: async (url) => {
        if (url.endsWith('core/daemon.mjs')) return newBuf;
        throw new Error('optional doc omitted');
      }
    });

    assert.equal(res.ok, false);
    assert.equal(failedSwapOnce, true);
    assert.equal(
      fs.readFileSync(path.join(coreDir, 'daemon.mjs'), 'utf8'),
      '// original working core\n',
      'core/ must be automatically restored from core.prev/ on swap failure'
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(tmpDir, 'user', 'config.json'), 'utf8')).keepMe,
      true,
      'user/config.json must stay untouched'
    );
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((n) => n.startsWith('.update-stage-')),
      [],
      'Staging directory must be cleaned up after rollback'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('applyPluginUpdate retries transient EBUSY rename errors on Windows and succeeds atomically', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-updater-ebusy-'));
  try {
    const { coreDir } = makeFixtureCore(tmpDir, '1.5.11', '// old v1.5.11\n');
    const newBuf = Buffer.from('// new v1.5.13\n', 'utf8');
    const newSha = crypto.createHash('sha256').update(newBuf).digest('hex');
    const remoteManifest = {
      version: '1.5.13',
      files: { 'daemon.mjs': { sha256: newSha, bytes: newBuf.length } }
    };

    let busyAttempts = 0;
    const flakyFs = {
      ...fs,
      renameSync(src, dest) {
        if (dest === coreDir && busyAttempts < 2) {
          busyAttempts += 1;
          const err = new Error('transient antivirus lock');
          err.code = 'EBUSY';
          throw err;
        }
        return fs.renameSync(src, dest);
      }
    };

    const res = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'main',
      scheduleRestart: false,
      fsImpl: flakyFs,
      fetchJson: async () => remoteManifest,
      fetchBuffer: async (url) => {
        if (url.endsWith('core/daemon.mjs')) return newBuf;
        if (url.endsWith('package.json')) return Buffer.from(JSON.stringify({ name: 'antigravity-codex-theme', version: '1.5.13' }));
        throw new Error('optional doc omitted');
      }
    });

    assert.equal(res.ok, true);
    assert.equal(busyAttempts, 2);
    assert.equal(fs.readFileSync(path.join(coreDir, 'daemon.mjs'), 'utf8'), '// new v1.5.13\n');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'core.prev', 'daemon.mjs'), 'utf8'), '// old v1.5.11\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
