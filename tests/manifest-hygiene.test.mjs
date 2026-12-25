/**
 * tests/manifest-hygiene.test.mjs — Core Manifest Integrity, i18n Dictionary & Runtime Layout Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyCoreIntegrity } from '../core/installer/manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('core/manifest.json matches every file under core/ with zero drift', () => {
  const res = verifyCoreIntegrity(ROOT_DIR);
  assert.equal(res.ok, true, `Core manifest drift detected: ${JSON.stringify(res.modified)}`);
});

test('core/i18n.json is valid JSON with substantial localization coverage', () => {
  const dictPath = path.join(ROOT_DIR, 'core', 'i18n.json');
  const raw = fs.readFileSync(dictPath, 'utf8');
  const dict = JSON.parse(raw);
  const keys = Object.keys(dict);
  assert.ok(keys.length >= 800, `Expected >= 800 i18n entries, found ${keys.length}`);
  for (const keepEn of ['Minimal', 'Low', 'Medium', 'High', 'Extra', 'Extra High', 'XHigh', 'Max', 'Orchestrator', 'Orchestrator (Carbon)', 'Orchestrator (Argon)', 'Orchestrator (Neon)']) {
    assert.equal(Object.prototype.hasOwnProperty.call(dict, keepEn), false, `Model/effort label "${keepEn}" must not enter global core/i18n.json`);
  }
});

test('Plugin version stays synchronized across package.json, daemon, runtime, launcher, manifest, and README', () => {
  const readUtf8 = (rel) => fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
  const pkgVersion = JSON.parse(readUtf8('package.json')).version;
  assert.match(pkgVersion, /^\d+\.\d+\.\d+/);

  const pathsSrc = readUtf8('core/daemon/paths.mjs');
  const baseVersion = pathsSrc.match(/export\s+const\s+BASE_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1];
  assert.equal(baseVersion, pkgVersion, 'core/daemon/paths.mjs BASE_VERSION must match package.json');

  const headSrc = readUtf8('core/runtime/00-head.js');
  const patchVersion = headSrc.match(/const\s+PATCH_VERSION\s*=\s*boot\.version\s*\|\|\s*['"]([^'"]+)['"]/)?.[1];
  assert.equal(patchVersion, pkgVersion, 'core/runtime/00-head.js PATCH_VERSION fallback must match package.json');

  const launchSrc = readUtf8('core/installer/cdp-launch.mjs');
  const plistVersion = launchSrc.match(
    /<key>CFBundleShortVersionString<\/key>[^]*?<string>(\d+\.\d+\.\d+[^<]*)<\/string>/
  )?.[1];
  assert.equal(plistVersion, pkgVersion, 'core/installer/cdp-launch.mjs CFBundleShortVersionString must match package.json');

  const manifestVersion = JSON.parse(readUtf8('core/manifest.json')).version;
  assert.equal(manifestVersion, pkgVersion, 'core/manifest.json version must match package.json');

  const readme = readUtf8('README.md');
  const versionBadge = readme.match(/label=version&message=v([0-9]+\.[0-9]+\.[0-9]+[^&\s"]*)/)?.[1];
  const versionAlt = readme.match(/alt="version v([0-9]+\.[0-9]+\.[0-9]+[^"]*)"/)?.[1];
  const cliInstallBadge = readme.match(/label=CLI%20INSTALL&message=v([0-9]+\.[0-9]+\.[0-9]+[^&\s"]*)/)?.[1];
  assert.equal(versionBadge, pkgVersion, 'README.md version badge must match package.json');
  assert.equal(versionAlt, pkgVersion, 'README.md version badge alt must match package.json');
  assert.equal(cliInstallBadge, pkgVersion, 'README.md CLI INSTALL badge must match package.json');
});

test('README.md test counts stay synchronized across all 5 references', () => {
  const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
  const countSpecs = [
    ['hero summary', /覆盖\s+\d+\s+个独立模块与\s+(\d+)\s+项单元测试/],
    ['ops command table', /运行\s+(\d+)\s+项\s+`node:test`\s+单元测试/],
    ['module structure summary', /core\/\s+\d+\s+模块与\s+(\d+)\s+项单元测试/],
    ['tests directory tree', /tests\/\s+#\s+(\d+)\s+项\s+node:test\s+单元测试/],
    ['English Overview', /Built as\s+\d+\s+modules with\s+(\d+)\s+`node:test`\s+unit tests/]
  ];
  const counts = countSpecs.map(([label, re]) => {
    const m = readme.match(re);
    assert.ok(m, `README.md must include ${label} test count`);
    const value = Number(m[1]);
    assert.ok(Number.isInteger(value) && value >= 200, `README.md ${label} test count (${m[1]}) must be >= 200`);
    return { label, value };
  });
  for (const { label, value } of counts) {
    assert.equal(value, counts[0].value, `README.md ${label} (${value}) must match ${counts[0].label} (${counts[0].value})`);
  }
});

test('Assembled runtime JS and CSS parts pass syntax validation and define Codex presets', () => {
  const stylesDir = path.join(ROOT_DIR, 'core', 'styles');
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const css = fs
    .readdirSync(stylesDir)
    .filter((f) => f.endsWith('.css'))
    .sort()
    .map((f) => fs.readFileSync(path.join(stylesDir, f), 'utf8'))
    .join('\n');
  const js = fs
    .readdirSync(runtimeDir)
    .filter((f) => f.endsWith('.js'))
    .sort()
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  assert.ok(
    /\[data-testid="cascade-system-message-toolbar"\]\s*>\s*div:last-child[\s\S]*?justify-content:\s*flex-end/i.test(css),
    'Turn toolbar action buttons must stay right-aligned'
  );
  assert.ok(
    /\.ag-turn-metrics\s*\{[^}]*margin-right:\s*auto/i.test(css),
    'Per-turn metrics badge must push native copy/thumbs/time controls to the right edge'
  );
  assert.ok(
    /div\[data-ag-row-mode\]\s*>\s*div:first-child\s*\{[^}]*overflow:\s*visible/i.test(css),
    'Composer footer left group must keep overflow: visible so model selector focus rings are not clipped (Issue #10)'
  );
  assert.ok(
    css.includes(':not(.agy-split-send *)') &&
      /\.agy-split-send[\s\S]*?--ag-send-btn-bg/.test(css) &&
      /\.agy-split-send\s+button\s*\{[^}]*background-color:\s*transparent\s*!important;[^}]*border:\s*none\s*!important/i.test(css),
    '00-base.css must style 2.43.0 .agy-split-send as a unified pill without darkening its chevron icon or adding an inner border seam'
  );

  // Enforce concentric composer tray & inner card corner geometry (outerRadius = innerRadius + outerPadding + outerBorder)
  for (const styleFile of ['00-base.css', '20-dark-codex.css']) {
    const styleSrc = fs.readFileSync(path.join(stylesDir, styleFile), 'utf8');
    const trayBlock = styleSrc.match(
      /:is\(#antigravity\\\.agentSidePanelInputBox[^)]+\)\s*\{([^}]+)\}/
    );
    const cardBlock = styleSrc.match(
      /\.surface-composer-card\.bg-card[\s\S]*?\{([^}]+)\}/
    );
    assert.ok(trayBlock, `${styleFile} must define composer outer tray block`);
    assert.ok(cardBlock, `${styleFile} must define composer inner card block`);
    const outerRadius = Number(trayBlock[1].match(/border-radius:\s*(\d+)px/)?.[1]);
    const outerPadding = Number(trayBlock[1].match(/padding:\s*(\d+)(?:px)?/)?.[1]);
    const outerBorder = Number(trayBlock[1].match(/border:\s*(\d+)(?:px)?/)?.[1]);
    const innerRadius = Number(cardBlock[1].match(/border-radius:\s*(\d+)px/)?.[1]);
    assert.equal(
      outerRadius,
      innerRadius + outerPadding + outerBorder,
      `${styleFile} composer tray corners must stay concentric (outer=${outerRadius}, inner=${innerRadius}, pad=${outerPadding}, border=${outerBorder})`
    );
  }
  assert.ok(js.includes('codex-pure-white'));
  assert.ok(js.includes('codex-dark'));
  assert.ok(js.includes('cascade-system-message-toolbar'));
  assert.ok(js.includes('#ag-codex-theme') || js.includes("'ag-codex-theme'"));

  execFileSync(process.execPath, ['--input-type=commonjs', '--check'], {
    input: 'const __AG_BOOT_PAYLOAD__ = {};\n' + js,
    stdio: ['pipe', 'pipe', 'pipe']
  });
});
