/**
 * core/daemon/paths.mjs — Cross-Platform Channel Discovery & Dynamic Bundle Builder
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ALLOWED_ORIGINS, extractJsoncNumberProperty, stripUtf8Bom } from '../shared.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '../..');
export const CORE_DIR = path.join(ROOT_DIR, 'core');
export const STYLES_DIR = path.join(CORE_DIR, 'styles');
export const RUNTIME_DIR = path.join(CORE_DIR, 'runtime');
export const USER_DIR = path.join(ROOT_DIR, 'user');
export const BASE_VERSION = '1.5.12';
export const DAEMON_BOOT_ID = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;

export function parseDaemonCliArgs(argv = process.argv.slice(2)) {
  const hasFlag = (f) => argv.some((a) => a === f || a.startsWith(f + '='));
  const getArg = (flag, fallback = null) => {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
      if (argv[i].startsWith(flag + '=')) return argv[i].slice(flag.length + 1);
    }
    return fallback;
  };
  return {
    safeMode: hasFlag('--safe-mode'),
    runOnce: hasFlag('--once'),
    cliChannel: getArg('--channel', null),
    portFile: getArg('--port-file', ''),
    conversationsDir: getArg('--conversations-dir', '')
  };
}

export function readJsonSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return fallback;
  }
}

export function readTextSafe(filePath, fallback = '') {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return fallback;
  }
}

export function getFileMtimeSig(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : '0:0';
  } catch {
    return '0:0';
  }
}

export function listSortedFiles(dirPath, ext) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs
      .readdirSync(dirPath)
      .filter((name) => name.endsWith(ext))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => path.join(dirPath, name));
  } catch {
    return [];
  }
}

export function normalizeOverrideDict(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return {};
  const source = rawObj.exact && typeof rawObj.exact === 'object' ? rawObj.exact : rawObj;
  const clean = {};
  for (const [k, v] of Object.entries(source)) {
    if (k.startsWith('_')) continue;
    if (typeof v === 'string') {
      clean[k] = v;
    }
  }
  return clean;
}

export function resolveChannelPaths(singleChannel = 'stable', userCfg = {}, cliOpts = {}) {
  const home = os.homedir();
  const isInsiders = singleChannel === 'insiders';
  const appDirName = isInsiders ? 'Antigravity - Insiders' : 'Antigravity';
  const geminiSubDir = isInsiders ? '.gemini/antigravity-insiders' : '.gemini/antigravity';

  let defaultPortFile;
  if (process.platform === 'darwin') {
    defaultPortFile = path.join(home, 'Library', 'Application Support', appDirName, 'DevToolsActivePort');
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    defaultPortFile = path.join(appData, appDirName, 'DevToolsActivePort');
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    defaultPortFile = path.join(xdgConfig, appDirName, 'DevToolsActivePort');
  }

  const defaultConvDir = path.join(home, geminiSubDir, 'conversations');
  const dotDir = path.join(home, isInsiders ? '.antigravity-insiders' : '.antigravity');
  const argvPath = path.join(dotDir, 'argv.json');
  let fallbackPort = isInsiders ? 9223 : 9222;
  try {
    if (fs.existsSync(argvPath)) {
      const parsedPort = extractJsoncNumberProperty(fs.readFileSync(argvPath, 'utf8'), 'remote-debugging-port');
      if (parsedPort && parsedPort > 0) fallbackPort = parsedPort;
    }
  } catch {}

  const portFile = cliOpts.portFile || userCfg.portFile || defaultPortFile;
  const lsLogFile =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Logs', appDirName, 'language_server.log')
      : path.join(path.dirname(defaultPortFile), 'logs', 'language_server.log');
  const channelInstalled =
    fs.existsSync(portFile) || fs.existsSync(path.dirname(defaultPortFile)) || fs.existsSync(dotDir);

  return {
    channel: singleChannel,
    portFile,
    lsLogFile,
    fallbackPort: Number(userCfg.fallbackPort) > 0 ? Number(userCfg.fallbackPort) : fallbackPort,
    channelInstalled,
    conversationsDir: cliOpts.conversationsDir || userCfg.conversationsDir || defaultConvDir
  };
}

export function resolveActiveChannelEndpoints(channelMode = 'auto', userCfg = {}, cliOpts = {}) {
  const explicitPortFile = cliOpts.portFile || userCfg.portFile || '';
  if (explicitPortFile) {
    const ch = channelMode === 'insiders' ? 'insiders' : 'stable';
    return [resolveChannelPaths(ch, userCfg, cliOpts)];
  }
  if (channelMode === 'stable' || channelMode === 'insiders') {
    return [resolveChannelPaths(channelMode, userCfg, cliOpts)];
  }
  return [
    resolveChannelPaths('stable', userCfg, cliOpts),
    resolveChannelPaths('insiders', userCfg, cliOpts)
  ];
}

const EDITABLE_MODULE_KEYS = new Set([
  'theme',
  'i18n',
  'metrics',
  'quota',
  'quotaSidebar',
  'activityView',
  'usageAnalytics',
  'promptSuggestions',
  'sshRemote',
  'deadlockHealer',
  'zoomShortcuts',
  'cdpAutoRelaunch',
  'customCss',
  'customJs'
]);
const VALID_QUOTA_STYLES = new Set(['segments', 'bar', 'rings', 'gauge', 'dots', 'compact']);
const VALID_QUOTA_OTHER_STYLES = new Set(['lines', 'text', 'segments', 'rings', 'rows', 'hidden']);
const VALID_FONT_MODES = new Set(['global', 'split']);
const VALID_SSH_HOST_RE = /^[a-zA-Z0-9_@][a-zA-Z0-9._:@-]{0,127}$/;
const VALID_SUGGEST_MODEL_RE = /^[a-zA-Z0-9._:/-]{2,80}$/;

function sanitizeFontField(raw) {
  let s = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[;{}<>@\\]/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .trim();
  if (!s || /(?:url\s*\(|expression\s*\(|import\b)/i.test(s)) return '';
  if (s.length > 240) s = s.slice(0, 240).trim();
  return s;
}

export function normalizeFontsConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    mode: VALID_FONT_MODES.has(src.mode) ? src.mode : 'global',
    global: sanitizeFontField(src.global),
    ui: sanitizeFontField(src.ui),
    chat: sanitizeFontField(src.chat),
    code: sanitizeFontField(src.code)
  };
}

export function normalizeActivityViewConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    showPriority: src.showPriority !== false,
    showPinned: Boolean(src.showPinned),
    showScheduled: Boolean(src.showScheduled),
    unreadOnly: Boolean(src.unreadOnly)
  };
}

export function sanitizeConfigPatch(currentCfg, patch) {
  const base = currentCfg && typeof currentCfg === 'object' ? JSON.parse(JSON.stringify(currentCfg)) : {};
  if (!patch || typeof patch !== 'object') return base;

  if (patch.modules && typeof patch.modules === 'object') {
    const nextModules = base.modules && typeof base.modules === 'object' ? { ...base.modules } : {};
    for (const [k, v] of Object.entries(patch.modules)) {
      if (EDITABLE_MODULE_KEYS.has(k) && typeof v === 'boolean') {
        nextModules[k] = v;
      }
    }
    base.modules = nextModules;
  }

  if (patch.telemetryLayout === 'compact' || patch.telemetryLayout === 'detailed') {
    base.telemetryLayout = patch.telemetryLayout;
  }
  if (patch.telemetryCacheMode === 'session' || patch.telemetryCacheMode === 'step') {
    base.telemetryCacheMode = patch.telemetryCacheMode;
  }
  if (VALID_QUOTA_STYLES.has(patch.quotaStyle)) {
    base.quotaStyle = patch.quotaStyle;
  }
  if (VALID_QUOTA_OTHER_STYLES.has(patch.quotaOtherStyle)) {
    base.quotaOtherStyle = patch.quotaOtherStyle;
  }
  if (patch.fonts && typeof patch.fonts === 'object') {
    const prev = normalizeFontsConfig(base.fonts);
    const next = { ...prev };
    if (VALID_FONT_MODES.has(patch.fonts.mode)) {
      next.mode = patch.fonts.mode;
    }
    for (const k of ['global', 'ui', 'chat', 'code']) {
      if (typeof patch.fonts[k] === 'string') {
        next[k] = sanitizeFontField(patch.fonts[k]);
      }
    }
    base.fonts = next;
  }
  if (typeof patch.promptSuggestionModel === 'string') {
    const m = patch.promptSuggestionModel.trim();
    if (m && !m.startsWith('-') && VALID_SUGGEST_MODEL_RE.test(m)) {
      base.promptSuggestionModel = m;
    }
  }
  if (Array.isArray(patch.sshHosts)) {
    const out = [];
    const seen = new Set();
    for (const raw of patch.sshHosts) {
      const h = String(raw || '').trim();
      if (!h || h.startsWith('-') || !VALID_SSH_HOST_RE.test(h) || seen.has(h)) continue;
      seen.add(h);
      out.push(h);
      if (out.length >= 32) break;
    }
    base.sshHosts = out;
  }

  if (patch.activityView && typeof patch.activityView === 'object') {
    const prevAv = normalizeActivityViewConfig(base.activityView);
    const nextAv = { ...prevAv };
    for (const k of ['showPriority', 'showPinned', 'showScheduled', 'unreadOnly']) {
      if (typeof patch.activityView[k] === 'boolean') {
        nextAv[k] = patch.activityView[k];
      }
    }
    base.activityView = nextAv;
  }

  return base;
}

export function createBundleController({
  safeMode = false,
  cliChannel = null,
  hasSqlite = false,
  cliOpts = {},
  daemonBootId = DAEMON_BOOT_ID,
  userDir = USER_DIR,
  coreStatIntervalMs = 15000,
  nowMsImpl = () => Date.now()
} = {}) {
  const effectiveUserDir = userDir || USER_DIR;
  const effectiveCoreStatIntervalMs =
    Number.isFinite(coreStatIntervalMs) && coreStatIntervalMs >= 0 ? coreStatIntervalMs : 15000;
  const userFiles = safeMode
    ? []
    : [
        path.join(effectiveUserDir, 'config.json'),
        path.join(effectiveUserDir, 'custom.css'),
        path.join(effectiveUserDir, 'i18n.override.json'),
        path.join(effectiveUserDir, 'custom.js')
      ];
  const manifestPath = path.join(CORE_DIR, 'manifest.json');
  const coreI18nPath = path.join(CORE_DIR, 'i18n.json');

  let cachedBundleSig = '';
  let cachedInjectScript = '';
  let cachedPatchVersion = '';
  let cachedCoreHash = '';

  let lastCoreStatAtMs = 0;
  let cachedCoreFilesSig = '';
  let cachedStyleFiles = [];
  let cachedRuntimeFiles = [];
  let cachedFeatureFlags = null;

  let cachedCoreContentSig = '';
  let cachedRuntimeTemplate = '';
  let cachedRuntimePrefix = '';
  let cachedRuntimeSuffix = '';
  let cachedRuntimeHasMarker = false;
  let cachedManifestText = null;
  let cachedBaseI18nText = null;
  let cachedBaseI18nDict = null;
  let cachedBaseI18nJson = null;
  const cachedStyleTextMap = new Map();

  let activeConfig = {
    enabled: true,
    channel: 'auto',
    preset: 'codex-pure-white',
    telemetryLayout: 'compact',
    telemetryCacheMode: 'session',
    quotaStyle: 'segments',
    quotaOtherStyle: 'lines',
    activityView: normalizeActivityViewConfig({}),
    fonts: { mode: 'global', global: '', ui: '', chat: '', code: '' },
    contextLimit: 'auto',
    manualContextLimit: 0,
    fallbackContextLimit: 256000,
    promptSuggestionModel: 'gemini-4-hydrogen-low',
    modules: {
      theme: true,
      i18n: true,
      metrics: Boolean(hasSqlite),
      quota: true,
      quotaSidebar: true,
      activityView: false,
      usageAnalytics: true,
      sshRemote: false,
      promptSuggestions: false,
      deadlockHealer: true,
      zoomShortcuts: true,
      cdpAutoRelaunch: true,
      customCss: true,
      customJs: true
    },
    sshHosts: [],
    themeVars: {},
    selectors: {},
    allowedOrigins: DEFAULT_ALLOWED_ORIGINS,
    endpoints: []
  };

  function refreshCoreMetadata(nowMs) {
    const styleFiles = listSortedFiles(STYLES_DIR, '.css');
    const runtimeFiles = listSortedFiles(RUNTIME_DIR, '.js');
    const coreFiles = [...styleFiles, coreI18nPath, manifestPath, ...runtimeFiles];
    const coreFilesSig = coreFiles.map(getFileMtimeSig).join('|');
    const styleBases = new Set(styleFiles.map((f) => path.basename(f)));
    const runtimeBases = new Set(runtimeFiles.map((f) => path.basename(f)));

    cachedStyleFiles = styleFiles;
    cachedRuntimeFiles = runtimeFiles;
    cachedCoreFilesSig = coreFilesSig;
    lastCoreStatAtMs = nowMs;
    cachedFeatureFlags = {
      hasThemeFiles: styleBases.has('10-light-codex.css') || styleBases.has('00-base.css'),
      hasI18nFiles: fs.existsSync(coreI18nPath) && runtimeBases.has('60-i18n-engine.js'),
      hasMetricsFiles:
        runtimeBases.has('50-telemetry-ui.js') && fs.existsSync(path.join(CORE_DIR, 'daemon', 'sqlite-metrics.mjs')),
      hasQuotaFiles: runtimeBases.has('55-quota-ui.js'),
      hasActivityViewFiles: runtimeBases.has('65-activity-view.js'),
      hasUsageAnalyticsFiles:
        runtimeBases.has('68-usage-analytics.js') &&
        styleBases.has('42-usage-analytics.css') &&
        fs.existsSync(path.join(CORE_DIR, 'daemon', 'usage-analytics.mjs')) &&
        fs.existsSync(path.join(CORE_DIR, 'daemon', 'protobuf.mjs')),
      hasPromptSuggestFiles:
        runtimeBases.has('70-prompt-suggestions.js') &&
        fs.existsSync(path.join(CORE_DIR, 'daemon', 'prompt-suggest.mjs')),
      hasGuardsFile: runtimeBases.has('10-guards.js')
    };

    if (coreFilesSig !== cachedCoreContentSig) {
      cachedCoreContentSig = coreFilesSig;
      cachedRuntimeTemplate = '';
      cachedRuntimePrefix = '';
      cachedRuntimeSuffix = '';
      cachedRuntimeHasMarker = false;
      cachedManifestText = null;
      cachedCoreHash = '';
      cachedBaseI18nText = null;
      cachedBaseI18nDict = null;
      cachedBaseI18nJson = null;
      cachedStyleTextMap.clear();
    }
  }

  function getCachedStyleText(filePath) {
    if (cachedStyleTextMap.has(filePath)) return cachedStyleTextMap.get(filePath);
    const txt = readTextSafe(filePath, '');
    cachedStyleTextMap.set(filePath, txt);
    return txt;
  }

  function getCachedManifestText() {
    if (cachedManifestText === null) {
      cachedManifestText = readTextSafe(manifestPath, '');
    }
    return cachedManifestText;
  }

  function getCachedRuntimeTemplate() {
    if (!cachedRuntimeTemplate && cachedRuntimeFiles.length > 0) {
      cachedRuntimeTemplate = cachedRuntimeFiles.map((f) => readTextSafe(f, '')).join('\n');
      const marker = '})(__AG_BOOT_PAYLOAD__);';
      const idx = cachedRuntimeTemplate.indexOf(marker);
      if (idx !== -1) {
        cachedRuntimeHasMarker = true;
        cachedRuntimePrefix = cachedRuntimeTemplate.slice(0, idx);
        cachedRuntimeSuffix = cachedRuntimeTemplate.slice(idx + marker.length);
      } else {
        cachedRuntimeHasMarker = false;
        cachedRuntimePrefix = '';
        cachedRuntimeSuffix = '';
      }
    }
    return cachedRuntimeTemplate;
  }

  function getCachedBaseI18nText() {
    if (cachedBaseI18nText === null) {
      cachedBaseI18nText = readTextSafe(coreI18nPath, '');
    }
    return cachedBaseI18nText;
  }

  function getCachedBaseI18nParsed() {
    if (cachedBaseI18nDict === null) {
      const rawI18nText = getCachedBaseI18nText();
      let parsed = {};
      if (rawI18nText) {
        try {
          parsed = JSON.parse(stripUtf8Bom(rawI18nText));
        } catch {
          parsed = {};
        }
      }
      cachedBaseI18nDict = parsed;
      cachedBaseI18nJson = JSON.stringify(parsed);
    }
    return { dict: cachedBaseI18nDict, json: cachedBaseI18nJson };
  }

  function rebuildBundleIfNeeded(force = false) {
    const nowMs = nowMsImpl();
    if (force || !cachedCoreFilesSig || nowMs - lastCoreStatAtMs >= effectiveCoreStatIntervalMs) {
      refreshCoreMetadata(nowMs);
    }

    const userSig = safeMode ? '' : userFiles.map(getFileMtimeSig).join('|');
    const sig = `${cachedCoreFilesSig}|${userSig}|safe:${safeMode}|cli:${cliChannel || ''}|sqlite:${hasSqlite}`;

    if (!force && sig === cachedBundleSig && cachedInjectScript) {
      return false;
    }

    const userCfg = safeMode ? {} : readJsonSafe(path.join(effectiveUserDir, 'config.json'), {});
    const enabled = safeMode ? true : userCfg.enabled !== false;
    const channel = cliChannel || userCfg.channel || 'auto';
    const presetRaw = String(userCfg.preset || 'codex-pure-white').trim();
    const preset = presetRaw === 'codex-dark' || presetRaw === 'onyx-dark' ? 'codex-dark' : 'codex-pure-white';
    const telemetryLayout = userCfg.telemetryLayout === 'detailed' ? 'detailed' : 'compact';
    const telemetryCacheMode = userCfg.telemetryCacheMode === 'step' ? 'step' : 'session';
    const quotaStyle = VALID_QUOTA_STYLES.has(userCfg.quotaStyle) ? userCfg.quotaStyle : 'segments';
    const quotaOtherStyle = VALID_QUOTA_OTHER_STYLES.has(userCfg.quotaOtherStyle) ? userCfg.quotaOtherStyle : 'lines';
    const activityViewConfigured = Boolean(
      !safeMode && userCfg && userCfg.activityView && typeof userCfg.activityView === 'object'
    );
    const activityView = normalizeActivityViewConfig(activityViewConfigured ? userCfg.activityView : {});
    const fonts = normalizeFontsConfig(safeMode ? {} : userCfg.fonts);

    const rawContextLimit = userCfg.contextLimit;
    const isAutoLimit =
      rawContextLimit === undefined ||
      rawContextLimit === null ||
      String(rawContextLimit).trim() === '' ||
      String(rawContextLimit).trim().toLowerCase() === 'auto';
    const manualContextLimit = !isAutoLimit && Number(rawContextLimit) > 0 ? Number(rawContextLimit) : 0;
    const fallbackContextLimit =
      Number(userCfg.fallbackContextLimit) > 0 ? Number(userCfg.fallbackContextLimit) : 256000;
    const contextLimit = manualContextLimit > 0 ? manualContextLimit : 'auto';

    const rawModules = Object.assign({}, userCfg.features || {}, userCfg.modules || {});
    if (typeof rawModules.metricsCapsule === 'boolean' && typeof rawModules.metrics !== 'boolean') {
      rawModules.metrics = rawModules.metricsCapsule;
    }
    const modules = Object.assign(
      {
        theme: true,
        i18n: true,
        metrics: true,
        quota: true,
        quotaSidebar: true,
        activityView: false,
        usageAnalytics: true,
        sshRemote: false,
        promptSuggestions: false,
        deadlockHealer: true,
        zoomShortcuts: true,
        cdpAutoRelaunch: true,
        customCss: true,
        customJs: true
      },
      rawModules
    );
    const {
      hasThemeFiles,
      hasI18nFiles,
      hasMetricsFiles,
      hasQuotaFiles,
      hasActivityViewFiles,
      hasUsageAnalyticsFiles,
      hasPromptSuggestFiles,
      hasGuardsFile
    } = cachedFeatureFlags;
    if (!hasThemeFiles) modules.theme = false;
    if (!hasI18nFiles) modules.i18n = false;
    if (!hasSqlite || !hasMetricsFiles) {
      modules.metrics = false;
      modules.sshRemote = false;
    }
    if (!hasQuotaFiles) {
      modules.quota = false;
      modules.quotaSidebar = false;
    }
    if (!hasActivityViewFiles) modules.activityView = false;
    if (!hasUsageAnalyticsFiles) modules.usageAnalytics = false;
    if (!hasPromptSuggestFiles) modules.promptSuggestions = false;
    if (!hasGuardsFile) {
      modules.deadlockHealer = false;
      modules.zoomShortcuts = false;
    }

    const themeVars = !safeMode && userCfg.themeVars && typeof userCfg.themeVars === 'object' ? userCfg.themeVars : {};
    const endpoints = resolveActiveChannelEndpoints(channel, userCfg, cliOpts);

    const normalizedSelectors = Object.assign({}, userCfg.selectors || {});
    if (
      normalizedSelectors.branchPillInBox &&
      !String(normalizedSelectors.branchPillInBox).includes('project-branch-picker')
    ) {
      delete normalizedSelectors.branchPillInBox;
    }
    if (normalizedSelectors.homeGreeting && !String(normalizedSelectors.homeGreeting).includes('home-splash-content')) {
      delete normalizedSelectors.homeGreeting;
    }
    if (
      typeof normalizedSelectors.excludeI18n === 'string' &&
      normalizedSelectors.excludeI18n.trim() &&
      !normalizedSelectors.excludeI18n.includes('.monaco-editor')
    ) {
      normalizedSelectors.excludeI18n +=
        ', .monaco-editor, .monaco-diff-editor, .xterm, [data-markdown-root], [data-testid="user-message-content"], .agy-user-bubble, [class*="onyx-key"]';
    }

    const rawPromptModel = typeof userCfg.promptSuggestionModel === 'string' ? userCfg.promptSuggestionModel.trim() : '';
    const promptSuggestionModel =
      rawPromptModel && !rawPromptModel.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(rawPromptModel)
        ? rawPromptModel
        : 'gemini-4-hydrogen-low';

    activeConfig = {
      enabled,
      channel,
      preset,
      telemetryLayout,
      telemetryCacheMode,
      quotaStyle,
      quotaOtherStyle,
      activityView,
      activityViewConfigured,
      fonts,
      contextLimit,
      manualContextLimit,
      fallbackContextLimit,
      promptSuggestionModel,
      modules,
      sshHosts: Array.isArray(userCfg.sshHosts) ? userCfg.sshHosts : [],
      themeVars,
      selectors: normalizedSelectors,
      allowedOrigins: Array.isArray(userCfg.allowedOrigins) ? userCfg.allowedOrigins : DEFAULT_ALLOWED_ORIGINS,
      endpoints
    };

    const manifestText = getCachedManifestText();
    const activeStyleFiles = cachedStyleFiles.filter((filePath) => {
      const base = path.basename(filePath);
      if (base === '30-telemetry.css') return Boolean(modules.metrics);
      if (base === '35-quota.css') return Boolean(modules.quota || modules.quotaSidebar);
      if (base === '38-activity-view.css') return Boolean(modules.activityView);
      if (base === '40-prompt-suggestions.css') return Boolean(modules.promptSuggestions);
      if (base === '42-usage-analytics.css') return Boolean(modules.usageAnalytics);
      if (base === '45-settings-ui.css') return Boolean(enabled);
      return modules.theme !== false;
    });
    const baseCss = activeStyleFiles.map((filePath) => getCachedStyleText(filePath)).join('\n\n');
    const customCss = !safeMode && modules.customCss ? readTextSafe(path.join(effectiveUserDir, 'custom.css'), '') : '';

    let mergedDict = {};
    let mergedDictJson = '{}';
    if (modules.i18n) {
      const baseParsed = getCachedBaseI18nParsed();
      const rawOverrideDict = !safeMode ? readJsonSafe(path.join(effectiveUserDir, 'i18n.override.json'), {}) : {};
      const cleanOverride = normalizeOverrideDict(rawOverrideDict);
      if (Object.keys(cleanOverride).length === 0) {
        mergedDict = baseParsed.dict;
        mergedDictJson = baseParsed.json;
      } else {
        mergedDict = Object.assign({}, baseParsed.dict, cleanOverride);
        mergedDictJson = JSON.stringify(mergedDict);
      }
    }

    const customJs = !safeMode && modules.customJs ? readTextSafe(path.join(effectiveUserDir, 'custom.js'), '') : '';
    const runtimeTemplate = getCachedRuntimeTemplate();

    if (!cachedCoreHash) {
      const coreHasher = crypto.createHash('sha256').update(BASE_VERSION);
      if (manifestText) {
        coreHasher.update('\n---manifest---\n').update(manifestText);
      } else {
        coreHasher
          .update('\n---runtime---\n')
          .update(runtimeTemplate)
          .update('\n---styles---\n')
          .update(cachedStyleFiles.map((filePath) => `${path.basename(filePath)}\n${getCachedStyleText(filePath)}`).join('\n\n'))
          .update('\n---i18n---\n')
          .update(getCachedBaseI18nText());
      }
      cachedCoreHash = coreHasher.digest('hex').slice(0, 12);
    }

    const hash = crypto
      .createHash('sha256')
      .update(String(enabled))
      .update(cachedCoreHash)
      .update(runtimeTemplate)
      .update(baseCss)
      .update(customCss)
      .update(mergedDictJson)
      .update(customJs)
      .update(
        JSON.stringify({
          preset,
          telemetryLayout,
          telemetryCacheMode,
          quotaStyle,
          quotaOtherStyle,
          fonts,
          promptSuggestionModel,
          sshHosts: activeConfig.sshHosts,
          modules,
          themeVars,
          selectors: activeConfig.selectors
        })
      )
      .digest('hex')
      .slice(0, 8);

    const channelTag = channel === 'insiders' ? 'insiders' : 'stable';
    cachedPatchVersion = `${BASE_VERSION}-${channelTag}-${hash}`;

    const i18nPlaceholder = `__AG_I18N_DICT_PLACEHOLDER_${daemonBootId}__`;
    const canSpliceI18n =
      !baseCss.includes(i18nPlaceholder) &&
      !customCss.includes(i18nPlaceholder) &&
      !customJs.includes(i18nPlaceholder);
    const bootPayload = {
      version: cachedPatchVersion,
      coreHash: cachedCoreHash,
      daemonBootId,
      platform: process.platform,
      enabled,
      preset,
      telemetryLayout,
      telemetryCacheMode,
      quotaStyle,
      quotaOtherStyle,
      activityView,
      activityViewConfigured,
      fonts,
      cssText: baseCss,
      customCss,
      themeVars,
      i18nDict: canSpliceI18n ? i18nPlaceholder : mergedDict,
      modules,
      selectors: activeConfig.selectors,
      userConfig: {
        enabled,
        channel,
        preset,
        telemetryLayout,
        telemetryCacheMode,
        quotaStyle,
        quotaOtherStyle,
        activityView,
        fonts,
        contextLimit,
        promptSuggestionModel,
        sshHosts: activeConfig.sshHosts,
        modules,
        themeVars
      },
      customJs
    };

    let serializedBootPayload = JSON.stringify(bootPayload);
    if (canSpliceI18n) {
      const quotedToken = JSON.stringify(i18nPlaceholder);
      const tokenIdx = serializedBootPayload.indexOf(quotedToken);
      if (tokenIdx !== -1) {
        serializedBootPayload =
          serializedBootPayload.slice(0, tokenIdx) +
          mergedDictJson +
          serializedBootPayload.slice(tokenIdx + quotedToken.length);
      } else {
        bootPayload.i18nDict = mergedDict;
        serializedBootPayload = JSON.stringify(bootPayload);
      }
    }

    cachedInjectScript = cachedRuntimeHasMarker
      ? `${cachedRuntimePrefix}})(${serializedBootPayload});${cachedRuntimeSuffix}`
      : runtimeTemplate;
    cachedBundleSig = sig;
    return true;
  }

  function updateUserConfig(patch) {
    if (safeMode) return { ok: false, error: 'safeMode enabled' };
    const cfgPath = path.join(effectiveUserDir, 'config.json');
    try {
      fs.mkdirSync(effectiveUserDir, { recursive: true });
      const current = readJsonSafe(cfgPath, {});
      const next = sanitizeConfigPatch(current, patch);
      const serialized = JSON.stringify(next, null, 2) + '\n';
      const tmpPath = `${cfgPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      try {
        fs.renameSync(tmpPath, cfgPath);
      } catch {
        fs.writeFileSync(cfgPath, serialized, 'utf8');
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
      cachedBundleSig = '';
      rebuildBundleIfNeeded();
      return { ok: true, config: activeConfig };
    } catch (err) {
      return { ok: false, error: err?.message || String(err || 'write failed') };
    }
  }

  return {
    rebuildBundleIfNeeded,
    updateUserConfig,
    getState: () => ({
      activeConfig,
      cachedInjectScript,
      cachedPatchVersion,
      cachedCoreHash,
      daemonBootId
    })
  };
}

function parseSfntNameTable(nb) {
  if (!nb || nb.length < 6) return '';
  const count = nb.readUInt16BE(2);
  const strOff = nb.readUInt16BE(4);
  let prefEn = '';
  let famEn = '';
  let prefAny = '';
  let famAny = '';
  for (let i = 0; i < count; i++) {
    const r = 6 + i * 12;
    if (r + 12 > nb.length) break;
    const plat = nb.readUInt16BE(r);
    const enc = nb.readUInt16BE(r + 2);
    const lang = nb.readUInt16BE(r + 4);
    const nameId = nb.readUInt16BE(r + 6);
    if (nameId !== 1 && nameId !== 16) continue;
    const len = nb.readUInt16BE(r + 8);
    const off = strOff + nb.readUInt16BE(r + 10);
    if (off + len > nb.length || len === 0 || len > 256) continue;
    let val = '';
    if (plat === 3 || plat === 0) {
      for (let p = 0; p + 1 < len; p += 2) val += String.fromCharCode(nb.readUInt16BE(off + p));
    } else if (plat === 1 && enc === 0) {
      val = nb.toString('latin1', off, off + len);
    }
    val = val.replace(/\0/g, '').trim();
    if (!val || val.startsWith('.')) continue;
    const isEn = (plat === 3 && lang === 0x0409) || (plat === 1 && lang === 0) || plat === 0;
    if (nameId === 16) {
      if (isEn && !prefEn) prefEn = val;
      else if (!prefAny) prefAny = val;
    } else {
      if (isEn && !famEn) famEn = val;
      else if (!famAny) famAny = val;
    }
  }
  return prefEn || famEn || prefAny || famAny;
}

function findSfntTables(tblBuf, numTables) {
  let nameTbl = null;
  let postTbl = null;
  for (let i = 0; i < numTables; i++) {
    const t = tblBuf.toString('ascii', i * 16, i * 16 + 4);
    const off = tblBuf.readUInt32BE(i * 16 + 8);
    const len = tblBuf.readUInt32BE(i * 16 + 12);
    if (t === 'name') nameTbl = { off, len };
    else if (t === 'post') postTbl = { off, len };
  }
  return { nameTbl, postTbl };
}

export function readSfntFontMeta(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return [];
  }
  try {
    const hdr = Buffer.alloc(16);
    if (fs.readSync(fd, hdr, 0, 16, 0) < 12) return [];
    const tag0 = hdr.toString('ascii', 0, 4);
    const offsets = [];
    if (tag0 === 'ttcf') {
      const count = Math.min(hdr.readUInt32BE(8), 16);
      const offBuf = Buffer.alloc(count * 4);
      if (fs.readSync(fd, offBuf, 0, offBuf.length, 12) < offBuf.length) return [];
      for (let i = 0; i < count; i++) offsets.push(offBuf.readUInt32BE(i * 4));
    } else if (tag0 === 'OTTO' || tag0 === 'true' || hdr.readUInt32BE(0) === 0x00010000) {
      offsets.push(0);
    } else {
      return [];
    }

    const results = [];
    for (const sfntOff of offsets) {
      const sh = Buffer.alloc(12);
      if (fs.readSync(fd, sh, 0, 12, sfntOff) < 12) continue;
      const numTables = Math.min(sh.readUInt16BE(4), 128);
      const tblBuf = Buffer.alloc(numTables * 16);
      if (fs.readSync(fd, tblBuf, 0, tblBuf.length, sfntOff + 12) < tblBuf.length) continue;

      const { nameTbl, postTbl } = findSfntTables(tblBuf, numTables);
      if (!nameTbl || nameTbl.len < 6 || nameTbl.len > 524288) continue;

      let isMono = false;
      if (postTbl && postTbl.len >= 16) {
        const pb = Buffer.alloc(16);
        if (fs.readSync(fd, pb, 0, 16, postTbl.off) >= 16) {
          isMono = pb.readUInt32BE(12) !== 0;
        }
      }

      const nb = Buffer.alloc(nameTbl.len);
      if (fs.readSync(fd, nb, 0, nameTbl.len, nameTbl.off) < 6) continue;
      const family = parseSfntNameTable(nb);
      if (family) results.push({ family, isMono });
    }
    return results;
  } catch {
    return [];
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

export async function readSfntFontMetaAsync(filePath) {
  let fh;
  try {
    fh = await fs.promises.open(filePath, 'r');
  } catch {
    return [];
  }
  try {
    const hdr = Buffer.alloc(16);
    const hdrRes = await fh.read(hdr, 0, 16, 0);
    if (hdrRes.bytesRead < 12) return [];
    const tag0 = hdr.toString('ascii', 0, 4);
    const offsets = [];
    if (tag0 === 'ttcf') {
      const count = Math.min(hdr.readUInt32BE(8), 16);
      const offBuf = Buffer.alloc(count * 4);
      const offRes = await fh.read(offBuf, 0, offBuf.length, 12);
      if (offRes.bytesRead < offBuf.length) return [];
      for (let i = 0; i < count; i++) offsets.push(offBuf.readUInt32BE(i * 4));
    } else if (tag0 === 'OTTO' || tag0 === 'true' || hdr.readUInt32BE(0) === 0x00010000) {
      offsets.push(0);
    } else {
      return [];
    }

    const results = [];
    for (const sfntOff of offsets) {
      const sh = Buffer.alloc(12);
      if ((await fh.read(sh, 0, 12, sfntOff)).bytesRead < 12) continue;
      const numTables = Math.min(sh.readUInt16BE(4), 128);
      const tblBuf = Buffer.alloc(numTables * 16);
      if ((await fh.read(tblBuf, 0, tblBuf.length, sfntOff + 12)).bytesRead < tblBuf.length) continue;

      const { nameTbl, postTbl } = findSfntTables(tblBuf, numTables);
      if (!nameTbl || nameTbl.len < 6 || nameTbl.len > 524288) continue;

      let isMono = false;
      if (postTbl && postTbl.len >= 16) {
        const pb = Buffer.alloc(16);
        if ((await fh.read(pb, 0, 16, postTbl.off)).bytesRead >= 16) {
          isMono = pb.readUInt32BE(12) !== 0;
        }
      }

      const nb = Buffer.alloc(nameTbl.len);
      if ((await fh.read(nb, 0, nameTbl.len, nameTbl.off)).bytesRead < 6) continue;
      const family = parseSfntNameTable(nb);
      if (family) results.push({ family, isMono });
    }
    return results;
  } catch {
    return [];
  } finally {
    try {
      await fh.close();
    } catch {}
  }
}

const FONT_FILE_RE = /\.(ttf|otf|ttc|otc)$/i;
const FONT_SCAN_MAX_FILES = 400;
const FONT_CACHE_MAX_ENTRIES = 16;
const fontScanCache = new Map();
const inFlightFontScans = new Map();

function resolveFontScanDirs(dirs) {
  if (Array.isArray(dirs)) return dirs.filter(Boolean);
  const home = os.homedir();
  return process.platform === 'darwin'
    ? [path.join(home, 'Library', 'Fonts'), '/Library/Fonts']
    : process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Microsoft', 'Windows', 'Fonts')]
    : [path.join(home, '.local', 'share', 'fonts'), path.join(home, '.fonts')];
}

function getFontDirsMtimeSigSync(dirs) {
  return dirs
    .map((d) => {
      try {
        const st = fs.statSync(d, { throwIfNoEntry: false });
        return st ? `${d}:${st.mtimeMs}` : `${d}:0`;
      } catch {
        return `${d}:0`;
      }
    })
    .join('|');
}

async function getFontDirsMtimeSigAsync(dirs) {
  const parts = await Promise.all(
    dirs.map(async (d) => {
      try {
        const st = await fs.promises.stat(d);
        return `${d}:${st.mtimeMs}`;
      } catch {
        return `${d}:0`;
      }
    })
  );
  return parts.join('|');
}

function collectFontMetaIntoMaps(metas, sansMap, monoMap) {
  for (const m of metas) {
    const clean = sanitizeFontField(m.family);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (m.isMono || /\bmono\b|\bcode\b|\bnerd\b|\bterm\b/i.test(clean)) {
      if (!monoMap.has(key)) monoMap.set(key, clean);
    } else {
      if (!sansMap.has(key)) sansMap.set(key, clean);
    }
  }
}

function setFontScanCache(cacheKey, entry) {
  if (fontScanCache.has(cacheKey)) fontScanCache.delete(cacheKey);
  fontScanCache.set(cacheKey, entry);
  if (fontScanCache.size > FONT_CACHE_MAX_ENTRIES) {
    const oldestKey = fontScanCache.keys().next().value;
    if (oldestKey !== undefined) fontScanCache.delete(oldestKey);
  }
}

export function scanUserInstalledFonts({ dirs = null, force = false } = {}) {
  const scanDirs = resolveFontScanDirs(dirs);
  const cacheKey = Array.isArray(dirs) ? `custom:${scanDirs.join('|')}` : 'default';
  const cached = fontScanCache.get(cacheKey);
  if (!force && cached) {
    const currentSig = getFontDirsMtimeSigSync(cached.watchedDirs);
    if (currentSig === cached.dirSig) {
      return cached.result;
    }
  }

  const sansMap = new Map();
  const monoMap = new Map();
  const watchedDirs = [];
  const watchedSet = new Set();
  const trackDir = (d) => {
    if (d && !watchedSet.has(d)) {
      watchedSet.add(d);
      watchedDirs.push(d);
    }
  };
  let scannedFiles = 0;

  const walk = (dirPath, depth) => {
    if (depth > 2 || scannedFiles >= FONT_SCAN_MAX_FILES) return;
    trackDir(dirPath);
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scannedFiles >= FONT_SCAN_MAX_FILES) break;
      if (!entry.name || entry.name.startsWith('.')) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (FONT_FILE_RE.test(entry.name)) {
        scannedFiles += 1;
        collectFontMetaIntoMaps(readSfntFontMeta(full), sansMap, monoMap);
      }
    }
  };

  for (const d of scanDirs) {
    if (d) walk(d, 0);
  }

  const result = {
    sans: Array.from(sansMap.values()).sort((a, b) => a.localeCompare(b)),
    mono: Array.from(monoMap.values()).sort((a, b) => a.localeCompare(b))
  };

  setFontScanCache(cacheKey, {
    result,
    watchedDirs,
    dirSig: getFontDirsMtimeSigSync(watchedDirs)
  });
  return result;
}

export async function scanUserInstalledFontsAsync({ dirs = null, force = false } = {}) {
  const scanDirs = resolveFontScanDirs(dirs);
  const cacheKey = Array.isArray(dirs) ? `custom:${scanDirs.join('|')}` : 'default';
  const cached = fontScanCache.get(cacheKey);
  if (!force && cached) {
    const currentSig = await getFontDirsMtimeSigAsync(cached.watchedDirs);
    if (currentSig === cached.dirSig) {
      return cached.result;
    }
  }

  if (!force && inFlightFontScans.has(cacheKey)) {
    return await inFlightFontScans.get(cacheKey);
  }

  const runPromise = (async () => {
    const sansMap = new Map();
    const monoMap = new Map();
    const watchedDirs = [];
    const watchedSet = new Set();
    const trackDir = (d) => {
      if (d && !watchedSet.has(d)) {
        watchedSet.add(d);
        watchedDirs.push(d);
      }
    };
    const fontFiles = [];

    const walkAsync = async (dirPath, depth) => {
      if (depth > 2 || fontFiles.length >= FONT_SCAN_MAX_FILES) return;
      trackDir(dirPath);
      let entries;
      try {
        entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (fontFiles.length >= FONT_SCAN_MAX_FILES) break;
        if (!entry.name || entry.name.startsWith('.')) continue;
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          await walkAsync(full, depth + 1);
        } else if (FONT_FILE_RE.test(entry.name)) {
          fontFiles.push(full);
        }
      }
    };

    for (const d of scanDirs) {
      if (d) await walkAsync(d, 0);
    }

    const CONCURRENCY = 8;
    let idx = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, fontFiles.length) }, async () => {
      while (idx < fontFiles.length) {
        const file = fontFiles[idx++];
        const metas = await readSfntFontMetaAsync(file);
        collectFontMetaIntoMaps(metas, sansMap, monoMap);
      }
    });
    await Promise.all(workers);

    const result = {
      sans: Array.from(sansMap.values()).sort((a, b) => a.localeCompare(b)),
      mono: Array.from(monoMap.values()).sort((a, b) => a.localeCompare(b))
    };

    setFontScanCache(cacheKey, {
      result,
      watchedDirs,
      dirSig: await getFontDirsMtimeSigAsync(watchedDirs)
    });
    return result;
  })();

  inFlightFontScans.set(cacheKey, runPromise);
  try {
    return await runPromise;
  } finally {
    if (inFlightFontScans.get(cacheKey) === runPromise) {
      inFlightFontScans.delete(cacheKey);
    }
  }
}
