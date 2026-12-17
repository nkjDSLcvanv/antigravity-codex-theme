/**
 * core/daemon/prompt-suggest.mjs — Claude Code-style Background Prompt Suggestion Engine
 *
 * Uses a persistent `agy --input-format stream-json --output-format stream-json`
 * worker powered by the user's Antigravity account (zero external API key,
 * zero sidebar conversation pollution, prompt-cache accelerated).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parseProto } from './protobuf.mjs';

const execFileAsync = promisify(execFile);

const MAX_TURNS_PER_WORKER = 12;
const WARMUP_TIMEOUT_MS = 75000;
const TURN_TIMEOUT_MS = 30000;
const IDLE_SLEEP_MS = 12 * 60 * 1000;
const CLEAN_CONVERSATION_TIMEOUT_MS = 10000;
const CLEANED_IDS_LIMIT = 500;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const MODELS_FETCH_TIMEOUT_MS = 12000;
const CACHE_LIMIT = 100;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const SAFE_CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORPHAN_PROMPT_SUGGEST_HEADER_RE = /^你是一个(?:无状态的)?聊天输入框(?:的)?「下一句(?:提示词|用户消息)预测器」/;
const PROMPT_SUGGEST_WORKDIR_NAME = 'ag-codex-prompt-suggest';
const MAX_BRAIN_TRANSCRIPT_PROBE_BYTES = 16384;

export const PROMPT_SUGGEST_AGY_SETTINGS = Object.freeze({
  agentMode: '',
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  permissions: Object.freeze({
    deny: Object.freeze([
      'command(*)',
      'read_file(*)',
      'write_file(*)',
      'read_url(*)',
      'execute_url(*)',
      'mcp(*)'
    ])
  })
});
const PROMPT_SUGGEST_AGY_SETTINGS_JSON = JSON.stringify(PROMPT_SUGGEST_AGY_SETTINGS);

const EFFORT_RANK = Object.freeze({
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6
});

const EFFORT_DISPLAY = Object.freeze({
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max'
});

export const DEFAULT_PROMPT_SUGGESTION_MODEL = 'gemini-4-hydrogen-low';
export const DEFAULT_PROMPT_SUGGESTION_STYLE = 'balanced';
export const VALID_PROMPT_SUGGESTION_STYLES = Object.freeze(['balanced', 'proactive']);

export function normalizePromptSuggestionStyle(style) {
  const s = typeof style === 'string' ? style.trim().toLowerCase() : '';
  return s === 'proactive' ? 'proactive' : DEFAULT_PROMPT_SUGGESTION_STYLE;
}

export const DEFAULT_MODEL_FAMILIES = Object.freeze([
  {
    key: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    recommended: true,
    defaultEffort: 'Low',
    efforts: [
      { label: 'Low', id: 'gemini-4-hydrogen-low' },
      { label: 'Medium', id: 'gemini-4-hydrogen-medium' },
      { label: 'High', id: 'gemini-4-hydrogen-high' },
      { label: 'Extra High', id: 'gemini-4-hydrogen-xhigh' }
    ]
  },
  {
    key: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'gemini-4-carbon-low' },
      { label: 'Medium', id: 'gemini-4-carbon-medium' },
      { label: 'High', id: 'gemini-4-carbon-high' }
    ]
  },
  {
    key: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'gemini-4-neon-low' },
      { label: 'Medium', id: 'gemini-4-neon-medium' },
      { label: 'High', id: 'gemini-4-neon-high' },
      { label: 'Extra High', id: 'gemini-4-neon-xhigh' }
    ]
  },
  {
    key: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'claude-sonnet-5-5-low' },
      { label: 'Medium', id: 'claude-sonnet-5-5-medium' },
      { label: 'High', id: 'claude-sonnet-5-5-high' }
    ]
  },
  {
    key: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    recommended: false,
    defaultEffort: 'Medium',
    efforts: [
      { label: 'Low', id: 'claude-opus-5-5-low' },
      { label: 'Medium', id: 'claude-opus-5-5-medium' },
      { label: 'High', id: 'claude-opus-5-5-high' }
    ]
  }
]);

export function deriveEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  return m ? m[1] : 'low';
}

function normalizeEffortKey(raw) {
  const low = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
  if (low === 'minimal') return 'minimal';
  if (low === 'low') return 'low';
  if (low === 'medium') return 'medium';
  if (low === 'high') return 'high';
  if (low === 'xhigh' || low === 'extrahigh' || low === 'extra') return 'xhigh';
  if (low === 'max') return 'max';
  return '';
}

export function parseAgyModelsOutput(rawOutput, { includeOrchestrator = false } = {}) {
  const cleaned = String(rawOutput || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts[parts.length - 1].trim();
    })
    .filter(Boolean);

  const familyMap = new Map();
  const seenIds = new Set();

  for (const line of cleaned) {
    // Antigravity <=2.35 uses multi-space padding; 2.36.0+ separates columns with a single tab (\t).
    const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._:/-]{2,80})(?:[ \t]*\t+|\s{2,})(.+)$/);
    if (!m) continue;
    const id = m[1].trim();
    const displayName = m[2].trim();
    if (!id || !displayName || seenIds.has(id)) continue;
    if (!includeOrchestrator && (/orchestrator/i.test(id) || /^Orchestrator\b/i.test(displayName))) {
      continue;
    }
    seenIds.add(id);

    const effMatch = displayName.match(/^(.*?)\s*\((Minimal|Low|Medium|High|XHigh|Extra\s*High|Max)\)\s*$/i);
    const baseName = effMatch ? effMatch[1].trim() : displayName;
    const effKey = effMatch ? normalizeEffortKey(effMatch[2]) : '';
    const familyKey = baseName.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '') || id;

    let fam = familyMap.get(familyKey);
    if (!fam) {
      fam = {
        key: familyKey,
        name: baseName,
        rawSingleName: displayName,
        recommended: false,
        entries: []
      };
      familyMap.set(familyKey, fam);
    }
    fam.entries.push({
      id,
      displayName,
      effKey,
      label: effKey ? EFFORT_DISPLAY[effKey] : ''
    });
  }

  const familyValues = Array.from(familyMap.values());
  const recFam =
    familyValues.find((f) => /gemini\s*4\s*hydrogen/i.test(f.name)) ||
    familyValues.find((f) => /gemini\s*3\.8\s*flash/i.test(f.name));
  if (recFam) recFam.recommended = true;

  const families = [];
  for (const fam of familyValues) {
    const hasDistinctEfforts = fam.entries.length > 1 && fam.entries.every((e) => Boolean(e.effKey));
    if (hasDistinctEfforts) {
      fam.entries.sort((a, b) => (EFFORT_RANK[a.effKey] || 99) - (EFFORT_RANK[b.effKey] || 99));
      const defaultEntry =
        (fam.recommended && fam.entries.find((e) => e.effKey === 'low')) ||
        fam.entries.find((e) => e.effKey === 'medium') ||
        fam.entries[0];
      families.push({
        key: fam.key,
        name: fam.name,
        recommended: fam.recommended,
        defaultEffort: defaultEntry ? defaultEntry.label : '',
        efforts: fam.entries.map((e) => ({ label: e.label, id: e.id }))
      });
    } else {
      const first = fam.entries[0];
      families.push({
        key: fam.key,
        name: first.displayName,
        recommended: fam.recommended,
        singleId: first.id,
        efforts: []
      });
    }
  }

  families.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return 0;
  });

  return families;
}

export const PROMPT_SUGGEST_SYSTEM_INSTRUCTION = [
  '你是一个无状态的聊天输入框「下一句提示词预测器」（类似 Claude Code 的 Prompt Suggestions）。',
  '每条消息仅包含一个独立的 <independent_dialogue_snapshot> 对话快照；请彻底忽略本进程之前所有轮次的内容、路径与任务，严禁跨会话带入信息。',
  '请站在快照中「用户」对 AI 下达指令的第一人称视角，预测用户下一步最自然、最具体的一句后续指令或拍板回复：',
  '1. 【按任务推进预测】围绕快照中尚未完成的自然下一步预测（切勿重复助手刚执行完的动作）：如刚定位问题或给出方案待拍板、刚改完代码待测试或本地生效、刚验证通过待收尾或关联检查、或助手正等待用户确认选项；即便助手以陈述句结尾，只要存在明确高把握的下一步，就应给出具体指令。',
  '2. 【宁缺毋滥与禁万金油】若闲聊致谢已收尾、独立问答已完整解答且无后续动作、或仅凭当前快照没有高把握的具体下一步，直接输出 NONE；若只能想到「继续」「好的」「谢谢」「还有其他问题吗」这类空洞套话，也直接输出 NONE。',
  '3. 【用户口吻与纯文本格式】必须写成用户发给助手的话，严禁反串成助手口吻反问或提供服务（如「需要我帮你…吗？」）；只输出预测的那一句话本身，不要前缀、引号、解释、编号、Markdown 或换行，保持与当前快照用户语言一致（中文控制在 4~28 字以内，英文控制在 3~14 词以内），且绝对不要调用任何工具。'
].join('\n');

export const PROMPT_SUGGEST_PROACTIVE_SYSTEM_INSTRUCTION = [
  '你是一个无状态的聊天输入框「下一句提示词预测器」（主动推进模式）。',
  '每条消息仅包含一个独立的 <independent_dialogue_snapshot> 对话快照；请彻底忽略本进程之前所有轮次的内容、路径与任务，严禁跨会话带入信息。',
  '请站在「有主见的高级工程师 / 产品负责人（用户）」第一人称视角，结合会话初始目标、近期压缩脉络与本轮进展，主动提出一句高价值、可直接执行的下一步指令：',
  '1. 【主线推进与主动延伸】先对照「初始目标」和「前轮进展」检查是否存在尚未收口、未实测验证或被中途搁置的环节，优先推进大目标；若当前子任务刚完成，不要被助手收尾话术带偏，应主动延伸出有增量价值的下一步（例如：实测端到端效果、排查边界风险/兼容性/性能副作用、对比更优方案、将临时配置固化为脚本或文档、联动关联工具验证）。',
  '2. 【拒绝机械复读与空洞套话】不要死板照抄助手最后抛出的平庸客套话，禁止输出「继续」「好的」「谢谢」「知道了」这类无信息量短语；仅在纯粹寒暄告别（如“晚安”“拜拜”）且完全无任务上下文时才输出 NONE，其他工程、配置、调研、排错、写作场景均应主动给出一条具体可落地的指令。',
  '3. 【用户口吻与纯文本格式】必须写成用户给助手下达的具体指令或有针对性的追问，严禁反串成助手口吻（如「需要我帮你…吗？」）；只输出预测的那一句话本身，不要前缀、引号、解释、编号、Markdown 或换行，保持与当前快照用户语言一致（中文控制在 6~34 字以内，英文控制在 4~18 词以内），且绝对不要调用任何工具。'
].join('\n');

export function getPromptSuggestSystemInstruction(style = DEFAULT_PROMPT_SUGGESTION_STYLE) {
  return normalizePromptSuggestionStyle(style) === 'proactive'
    ? PROMPT_SUGGEST_PROACTIVE_SYSTEM_INSTRUCTION
    : PROMPT_SUGGEST_SYSTEM_INSTRUCTION;
}

function escapeSnapshotTagContent(text) {
  return String(text || '')
    .replace(/<independent_dialogue_snapshot(?=\s|>|\/|$)/gi, '<independent_dialogue_snapshot_escaped')
    .replace(/<\/independent_dialogue_snapshot(?=\s*>)/gi, '</independent_dialogue_snapshot_escaped')
    .trim();
}

export function buildPromptSuggestionPrompt({
  conversationId = '',
  turnSeq = 0,
  recentContext = '',
  lastUser = '',
  lastAssistant = '',
  style = DEFAULT_PROMPT_SUGGESTION_STYLE
} = {}) {
  const safeCid = String(conversationId || '')
    .replace(/[^a-zA-Z0-9._:/-]/g, '')
    .slice(0, 64);
  const attrs = [];
  if (turnSeq > 0) attrs.push(`request="${turnSeq}"`);
  if (safeCid) attrs.push(`session="${safeCid}"`);
  const openTag =
    attrs.length > 0
      ? `<independent_dialogue_snapshot ${attrs.join(' ')}>`
      : '<independent_dialogue_snapshot>';
  const safeRecent = escapeSnapshotTagContent(recentContext);
  const safeUser = escapeSnapshotTagContent(lastUser);
  const safeAssistant = escapeSnapshotTagContent(lastAssistant);
  const effectiveStyle = normalizePromptSuggestionStyle(style);
  const closingInstruction =
    effectiveStyle === 'proactive'
      ? '站在有主见的高级用户视角，结合会话主线与当前进展，主动输出一句高价值、可直接执行的下一步指令（中文 6~34 字 / 英文 4~18 词，拒绝机械复读与空洞套话，无引号无解释；仅纯闲聊告别时输出 NONE）：'
      : '站在用户视角，仅基于上方 <independent_dialogue_snapshot> 输出下一步最自然的具体指令（中文 4~28 字 / 英文 3~14 词，禁空洞套话与助手反问口吻，无引号无解释；若无高把握下一步则输出 NONE）：';

  return [
    '[独立会话快照：彻底忽略此前所有历史轮次与项目背景，仅依据下方快照预测]',
    openTag,
    safeRecent ? `[会话主线与近期压缩上下文]\n${safeRecent}` : '',
    safeUser ? `用户：${safeUser}` : '',
    `助手：${safeAssistant}`,
    '</independent_dialogue_snapshot>',
    closingInstruction
  ]
    .filter(Boolean)
    .join('\n');
}

export function cleanPromptSuggestionText(raw) {
  if (!raw) return '';
  let text = String(raw)
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!text) return '';
  text = text
    .replace(/^["'“”‘’`⟫>:\-\s]+/, '')
    .replace(/["'“”‘’`]+$/, '')
    .trim();
  if (!text || /^none$/i.test(text) || /^无$/i.test(text) || text.length < 2) {
    return '';
  }
  const nonSpaceLen = text.replace(/\s+/g, '').length;
  const asciiNonSpace = (text.match(/[\x21-\x7e]/g) || []).length;
  const maxLen = !CJK_CHAR_RE.test(text) && nonSpaceLen > 0 && asciiNonSpace / nonSpaceLen >= 0.85 ? 150 : 100;
  if (text.length > maxLen) {
    return '';
  }
  return text;
}

export function resolveAgyCliBinary({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const isWin = platform === 'win32';
  const candidates = [
    env.AGY_BIN,
    ...(isWin
      ? [
          ...(env.LOCALAPPDATA
            ? [
                path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
                path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.cmd'),
                path.join(env.LOCALAPPDATA, 'Programs', 'Antigravity', 'bin', 'agy.exe')
              ]
            : []),
          path.join(homedir, '.local', 'bin', 'agy.exe'),
          path.join(homedir, '.local', 'bin', 'agy.cmd')
        ]
      : [
          path.join(homedir, '.local', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy'
        ])
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }

  try {
    const probe = spawnSync(isWin ? 'where' : 'which', ['agy'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true
    });
    if (probe.status === 0) {
      const found = String(probe.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (found) return found;
    }
  } catch {}

  return '';
}

const STOP_KILL_TIMEOUT_MS = 4000;
const RESTART_GRACE_MS = 150;
const MAX_QUEUE_SIZE = 6;
const MISSING_BIN_TTL_MS = 10000;
const WORKER_ERROR_BACKOFF_BASE_MS = 5000;
const WORKER_ERROR_BACKOFF_MAX_MS = 60000;
const TRANSIENT_STARTUP_RETRY_DELAY_MS = 1200;
const MAX_TRANSIENT_STARTUP_RETRIES = 1;

function summarizeWorkerError(raw) {
  const firstLine = String(raw || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return '';
  const cleaned = firstLine.replace(/^error:\s*/i, '').trim();
  return cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned;
}

function classifyWorkerError(raw) {
  const txt = String(raw || '');
  if (
    /--settings\b.*(?:unknown setting|invalid value|invalid json|parse)|(?:unknown flag|unrecognized option|flag provided but not defined)[^\n]*--?settings\b/i.test(
      txt
    )
  ) {
    return 'worker_error';
  }
  if (/invalid model selection|not recognized as a known model|unknown model|--effort is not supported/i.test(txt)) {
    return 'invalid_model';
  }
  if (/not authenticated|unauthenticated|unauthorized|please sign in|login required|authentication required|oauth.*expired/i.test(txt)) {
    return 'auth';
  }
  return 'worker_error';
}

export function isTransientStartupNetworkError(raw) {
  const txt = String(raw || '');
  if (!txt || classifyWorkerError(txt) !== 'worker_error') return false;
  return /\bunexpected\s+eof\b|:\s*eof(?:\s|$|["'])|\beconnreset\b|connection reset by peer|tls handshake timeout|broken pipe|\bepipe\b|\betimedout\b|i\/o timeout|http2:\s*(?:client connection lost|server sent goaway)/i.test(
    txt
  );
}

function isDisallowedStepUpdate(su) {
  if (!su || typeof su !== 'object') return false;
  if (su.step_type === 'tool' || su.step_type === 'subagent') return true;
  const sub = su.subagent_info;
  if (!sub) return false;
  if (Array.isArray(sub)) return sub.length > 0;
  if (typeof sub === 'object') {
    if (Array.isArray(sub.subagents)) {
      if (sub.subagents.length > 0) return true;
      return Object.entries(sub).some(([k, v]) => k !== 'subagents' && Boolean(v));
    }
    return Object.values(sub).some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v)));
  }
  return true;
}

function isChildAlive(child) {
  return Boolean(
    child &&
    (child.exitCode === null || child.exitCode === undefined) &&
    (child.signalCode === null || child.signalCode === undefined)
  );
}

function killWindowsProcessTree(
  pid,
  {
    sync = false,
    allowRealTaskkill = true,
    winTreeKillImpl = null,
    onAsyncFailure = null
  } = {}
) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (typeof winTreeKillImpl === 'function') {
    try {
      return winTreeKillImpl(pid, { sync: Boolean(sync) }) !== false;
    } catch {
      return false;
    }
  }
  if (!allowRealTaskkill) return false;
  const args = ['/PID', String(pid), '/T', '/F'];
  if (sync) {
    try {
      const res = spawnSync('taskkill', args, {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000
      });
      return !res?.error && res?.status === 0;
    } catch {
      return false;
    }
  }
  try {
    execFile('taskkill', args, { windowsHide: true, timeout: 4000 }, (err) => {
      if (err && typeof onAsyncFailure === 'function') {
        onAsyncFailure(err);
      }
    });
    return true;
  } catch {
    return false;
  }
}

export function formatShellCommand(bin, useShell) {
  const raw = String(bin || '');
  if (!useShell || !raw) return raw;
  if (raw.startsWith('"') && raw.endsWith('"')) return raw;
  return /[\s&()^%!;,=]/.test(raw) ? `"${raw}"` : raw;
}

export function ensurePromptSuggestWorkDir({
  tmpDir = os.tmpdir(),
  platform = process.platform,
  fsImpl = fs,
  pathImpl = path,
  uid = typeof process.getuid === 'function' ? process.getuid() : null
} = {}) {
  const baseDir = tmpDir || os.tmpdir();
  const dirName =
    platform === 'linux' && Number.isInteger(uid)
      ? `${PROMPT_SUGGEST_WORKDIR_NAME}-${uid}`
      : PROMPT_SUGGEST_WORKDIR_NAME;
  const workDir = pathImpl.join(baseDir, dirName);
  try {
    const existing = fsImpl.lstatSync(workDir, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        return baseDir;
      }
      if (
        platform !== 'win32' &&
        Number.isInteger(uid) &&
        Number.isInteger(existing.uid) &&
        existing.uid !== uid
      ) {
        return baseDir;
      }
      return workDir;
    }
    fsImpl.mkdirSync(workDir, { recursive: true, mode: 0o700 });
    return workDir;
  } catch (err) {
    if (err instanceof TypeError) throw err;
    return baseDir;
  }
}

export function cleanAgyConversation(
  bin,
  conversationId,
  {
    platform = process.platform,
    tmpDir = os.tmpdir(),
    cwd = '',
    spawnImpl = spawn,
    processKillImpl = null,
    winTreeKillImpl = null,
    timeoutMs = CLEAN_CONVERSATION_TIMEOUT_MS,
    onDone = null
  } = {}
) {
  const cid = String(conversationId || '').trim();
  if (!bin || !SAFE_CONVERSATION_ID_RE.test(cid)) return false;
  const isWin = platform === 'win32';
  const extraPath = isWin
    ? ''
    : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
  const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
  const args = ['conversations', 'clean', '--yes', cid];
  const effectiveCwd = cwd || ensurePromptSuggestWorkDir({ tmpDir, platform });
  const spawnOpts = {
    cwd: effectiveCwd,
    stdio: 'ignore',
    shell: useShell,
    windowsHide: true,
    env: {
      ...process.env,
      PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
    }
  };
  if (!isWin) spawnOpts.detached = true;

  let cleaner;
  try {
    cleaner = spawnImpl(formatShellCommand(bin, useShell), args, spawnOpts);
  } catch {
    return false;
  }
  if (!cleaner) return false;
  let doneNotified = false;
  const notifyDone = () => {
    if (doneNotified) return;
    doneNotified = true;
    if (typeof onDone === 'function') {
      try {
        onDone();
      } catch {}
    }
  };
  if (typeof cleaner.on === 'function') {
    cleaner.on('error', () => {
      if (cleaner.pid === undefined) notifyDone();
    });
  }
  if (typeof cleaner.unref === 'function') {
    cleaner.unref();
  }
  let killTimer = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    killTimer = setTimeout(() => {
      if (!isChildAlive(cleaner)) return;
      if (isWin) {
        const dispatched = killWindowsProcessTree(cleaner.pid, {
          sync: false,
          allowRealTaskkill: spawnImpl === spawn,
          winTreeKillImpl,
          onAsyncFailure: () => {
            if (!isChildAlive(cleaner)) return;
            try {
              cleaner.kill?.('SIGKILL');
            } catch {}
          }
        });
        if (dispatched) return;
      } else if (Number.isInteger(cleaner.pid) && cleaner.pid > 0) {
        const killFn = typeof processKillImpl === 'function' ? processKillImpl : process.kill;
        try {
          killFn(-cleaner.pid, 'SIGKILL');
          return;
        } catch {}
      }
      try {
        cleaner.kill?.('SIGKILL');
      } catch {}
    }, timeoutMs);
    if (typeof killTimer.unref === 'function') killTimer.unref();
  }
  if (typeof cleaner.once === 'function') {
    const onFinish = () => {
      if (killTimer) clearTimeout(killTimer);
      notifyDone();
    };
    cleaner.once('exit', onFinish);
    cleaner.once('close', onFinish);
  }
  return true;
}

function extractFirstUserPrompt(payload) {
  if (!(payload instanceof Uint8Array)) return '';
  const user = parseProto(payload).get(19);
  const text = user instanceof Uint8Array ? parseProto(user).get(2) : undefined;
  if (text instanceof Uint8Array) return Buffer.from(text).toString('utf8').trim();

  // Older payloads can wrap the user text differently. Use the first text chunk.
  return Buffer.from(user instanceof Uint8Array ? user : payload)
    .toString('utf8')
    .split(/[\x00-\x08\x0e-\x1f\x7f-\x9f\ufffd]+/u)
    .find((chunk) => chunk.trim())?.trim() || '';
}

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_WAL_TEMP_COPY_BYTES = 16 * 1024 * 1024;

function readSqliteHeaderInfo(dbPath, fsImpl) {
  let fd;
  try {
    fd = fsImpl.openSync(dbPath, 'r');
    const buf = Buffer.alloc(20);
    const bytesRead = fsImpl.readSync(fd, buf, 0, 20, 0);
    if (bytesRead < 20 || !buf.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
      return { valid: false, isWal: false };
    }
    return { valid: true, isWal: buf[18] === 2 || buf[19] === 2 };
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
  }
}

export async function cleanOrphanedPromptSuggestDbs({
  conversationsDir,
  getDatabaseSync,
  excludeIds,
  agyBin = '',
  platform = process.platform,
  tmpDir = os.tmpdir(),
  execFileImpl = execFileAsync,
  allowRealCli = true,
  chunkSize = 20,
  cliTimeoutMs = 15_000,
  minAgeMs = 60_000,
  maxScan = 500,
  yieldEvery = 16,
  isCancelled = null,
  now = () => Date.now(),
  fsImpl = fs
} = {}) {
  const result = { scanned: 0, cleaned: 0, bytesReclaimed: 0, skipped: 0 };
  if (!conversationsDir || !fsImpl.existsSync(conversationsDir) || maxScan <= 0) return result;

  let dir;
  let DatabaseSync;
  try {
    DatabaseSync = getDatabaseSync?.();
    if (!DatabaseSync) return result;
    dir = fsImpl.opendirSync(conversationsDir);
  } catch {
    return result;
  }

  const excluded = new Set(Array.from(excludeIds || [], (cid) => cid.toLowerCase()));
  const cutoff = now() - minAgeMs;
  const stat = (file) => fsImpl.lstatSync(file, { throwIfNoEntry: false });

  function isUnchangedOrphan(item) {
    const latestDb = stat(item.dbPath);
    const latestWal = stat(item.walPath);
    if (
      !latestDb?.isFile() ||
      latestDb.ino !== item.ino ||
      latestDb.mtimeMs > cutoff ||
      (latestWal && (!latestWal.isFile() || latestWal.mtimeMs > cutoff))
    ) {
      return null;
    }
    return latestDb;
  }

  let uriImmutableSupported = null;

  function checkUriImmutableSupport() {
    if (uriImmutableSupported !== null) return uriImmutableSupported;
    let probeDb = null;
    try {
      probeDb = new DatabaseSync('file::memory:?immutable=1', { readOnly: true });
      uriImmutableSupported = true;
    } catch {
      uriImmutableSupported = false;
    } finally {
      if (probeDb) {
        try { probeDb.close(); } catch {}
      }
    }
    return uriImmutableSupported;
  }

  function openReadOnlyDb(dbPath, dbStat, walStat) {
    const header = readSqliteHeaderInfo(dbPath, fsImpl);
    if (!header.valid) return null;

    // Rollback-journal DBs and WAL DBs with an active non-empty -wal can be opened directly by path.
    if (!header.isWal || (walStat && walStat.size > 0)) {
      return { db: new DatabaseSync(dbPath, { readOnly: true }), tempDir: '' };
    }

    // Cleanly closed WAL-mode DBs have no -wal (or 0-byte -wal); plain readOnly open would create a
    // fresh 0-byte -wal with mtime=now, tripping the recency guard and littering sidecars on ordinary DBs.
    // Prefer SQLite URI ?immutable=1 (Node >= 22.15), falling back to a temp copy on Node 22.13–22.14.
    if (checkUriImmutableSupport()) {
      return {
        db: new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true }),
        tempDir: ''
      };
    }

    if (dbStat.size > MAX_WAL_TEMP_COPY_BYTES) return null;
    const tempDir = fsImpl.mkdtempSync(path.join(tmpDir || os.tmpdir(), 'ag-orphan-check-'));
    const tempDbPath = path.join(tempDir, 'check.db');
    try {
      fsImpl.copyFileSync(dbPath, tempDbPath);
      return { db: new DatabaseSync(tempDbPath, { readOnly: true }), tempDir };
    } catch (err) {
      try { fsImpl.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      throw err;
    }
  }

  function inspectCandidate(dbPath, cid) {
    if (excluded.has(cid.toLowerCase())) return null;
    const walPath = `${dbPath}-wal`;
    const dbStat = stat(dbPath);
    const walStat = stat(walPath);
    if (!dbStat?.isFile() || dbStat.mtimeMs > cutoff ||
      (walStat && (!walStat.isFile() || walStat.mtimeMs > cutoff))) return null;

    const handle = openReadOnlyDb(dbPath, dbStat, walStat);
    if (!handle) return null;
    let row;
    try {
      // Apply the size limit after selecting the first user step.
      row = handle.db.prepare(
        'SELECT step_payload FROM (SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 1) WHERE length(step_payload) <= 65536'
      ).get();
    } finally {
      handle.db.close();
      if (handle.tempDir) {
        try { fsImpl.rmSync(handle.tempDir, { recursive: true, force: true }); } catch {}
      }
    }
    if (!ORPHAN_PROMPT_SUGGEST_HEADER_RE.test(extractFirstUserPrompt(row?.step_payload))) return null;
    return { cid, dbPath, walPath, ino: dbStat.ino };
  }

  const matched = [];
  const yieldStride = Math.max(1, Number(yieldEvery) || 16);
  try {
    // Bound directory reads too, allowing for two SQLite sidecars per DB.
    for (let i = 0; i < maxScan * 3 && result.scanned < maxScan; i += 1) {
      if (typeof isCancelled === 'function' && isCancelled()) break;
      const entry = dir.readSync();
      if (!entry) break;
      if (!entry.isFile() || entry.name.slice(-3).toLowerCase() !== '.db') continue;
      const cid = entry.name.slice(0, -3);
      if (cid.length !== 36 || !SAFE_CONVERSATION_ID_RE.test(cid)) continue;
      result.scanned += 1;
      try {
        const candidate = inspectCandidate(path.join(conversationsDir, entry.name), cid);
        if (candidate) {
          matched.push(candidate);
        } else {
          result.skipped += 1;
        }
      } catch {
        result.skipped += 1;
      }
      if (result.scanned % yieldStride === 0 && result.scanned < maxScan) {
        await new Promise((r) => setImmediate(r));
      }
    }
  } catch {
    // A directory read can fail if it disappears during the sweep.
  } finally {
    try { dir.closeSync(); } catch {}
  }

  if (matched.length === 0 || (typeof isCancelled === 'function' && isCancelled())) return result;

  const canUseCli = Boolean(
    agyBin &&
      typeof execFileImpl === 'function' &&
      (allowRealCli || execFileImpl !== execFileAsync)
  );
  const remaining = [];

  if (canUseCli) {
    const isWin = platform === 'win32';
    const extraPath = isWin
      ? ''
      : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
    const useShell = isWin && /\.(cmd|bat)$/i.test(agyBin);
    const cliWorkDir = ensurePromptSuggestWorkDir({ tmpDir, platform, fsImpl });
    const stepSize = Math.max(1, Number(chunkSize) || 20);
    for (let i = 0; i < matched.length; i += stepSize) {
      const liveChunk = [];
      for (const item of matched.slice(i, i + stepSize)) {
        const latestDb = isUnchangedOrphan(item);
        if (!latestDb) {
          result.skipped += 1;
          continue;
        }
        const walSize = stat(item.walPath)?.size || 0;
        const shmSize = stat(`${item.dbPath}-shm`)?.size || 0;
        liveChunk.push({ ...item, expectedBytes: latestDb.size + walSize + shmSize });
      }
      if (liveChunk.length === 0) continue;
      try {
        await execFileImpl(
          formatShellCommand(agyBin, useShell),
          ['conversations', 'clean', '--yes', ...liveChunk.map((item) => item.cid)],
          {
            cwd: cliWorkDir,
            timeout: cliTimeoutMs,
            maxBuffer: 512 * 1024,
            shell: useShell,
            windowsHide: true,
            env: {
              ...process.env,
              PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
            }
          }
        );
      } catch {}
      for (const item of liveChunk) {
        if (!stat(item.dbPath)) {
          result.cleaned += 1;
          result.bytesReclaimed += item.expectedBytes;
        } else {
          remaining.push(item);
        }
      }
    }
  } else {
    remaining.push(...matched);
  }

  for (const item of remaining) {
    try {
      const latestDb = isUnchangedOrphan(item);
      if (!latestDb) {
        result.skipped += 1;
        continue;
      }
      fsImpl.rmSync(item.dbPath, { force: true });
      result.bytesReclaimed += latestDb.size;
      for (const file of [item.walPath, `${item.dbPath}-shm`]) {
        try {
          const sidecar = stat(file);
          if (!sidecar?.isFile()) continue;
          fsImpl.rmSync(file, { force: true });
          result.bytesReclaimed += sidecar.size;
        } catch {}
      }
      result.cleaned += 1;
    } catch {
      result.skipped += 1;
    }
  }

  return result;
}

function readFirstBrainTranscriptPrompt(transcriptPath, fsImpl) {
  let fd;
  try {
    fd = fsImpl.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(MAX_BRAIN_TRANSCRIPT_PROBE_BYTES);
    const bytesRead = fsImpl.readSync(fd, buf, 0, MAX_BRAIN_TRANSCRIPT_PROBE_BYTES, 0);
    if (bytesRead <= 0) return '';
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const newlineIdx = text.indexOf('\n');
    if (newlineIdx === -1 && bytesRead === MAX_BRAIN_TRANSCRIPT_PROBE_BYTES) {
      return '';
    }
    const firstLine = (newlineIdx === -1 ? text : text.slice(0, newlineIdx)).trim();
    if (!firstLine) return '';
    const parsed = JSON.parse(firstLine);
    if (!parsed || parsed.type !== 'USER_INPUT' || typeof parsed.content !== 'string') {
      return '';
    }
    return parsed.content.replace(/^<USER_REQUEST>\s*/i, '').trim();
  } catch (err) {
    if (err instanceof TypeError) throw err;
    return '';
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
  }
}

export async function cleanOrphanedPromptSuggestBrains({
  brainDir,
  conversationsDir = '',
  excludeIds,
  minAgeMs = 60_000,
  maxScan = 500,
  yieldEvery = 16,
  isCancelled = null,
  now = () => Date.now(),
  fsImpl = fs
} = {}) {
  const result = { scanned: 0, cleaned: 0, skipped: 0 };
  if (!brainDir || !fsImpl.existsSync(brainDir) || maxScan <= 0) return result;

  let dir;
  try {
    dir = fsImpl.opendirSync(brainDir);
  } catch (err) {
    if (err instanceof TypeError) throw err;
    return result;
  }

  const excluded = new Set(Array.from(excludeIds || [], (cid) => cid.toLowerCase()));
  const cutoff = now() - minAgeMs;
  const stat = (file) => fsImpl.lstatSync(file, { throwIfNoEntry: false });
  const yieldStride = Math.max(1, Number(yieldEvery) || 16);
  const matched = [];

  try {
    for (let i = 0; i < maxScan * 3 && result.scanned < maxScan; i += 1) {
      if (typeof isCancelled === 'function' && isCancelled()) break;
      const entry = dir.readSync();
      if (!entry) break;
      if (!entry.isDirectory()) continue;
      const cid = entry.name;
      if (cid.length !== 36 || !SAFE_CONVERSATION_ID_RE.test(cid)) continue;
      result.scanned += 1;

      try {
        if (excluded.has(cid.toLowerCase())) {
          result.skipped += 1;
          continue;
        }
        const dirPath = path.join(brainDir, cid);
        const dirStat = stat(dirPath);
        if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.mtimeMs > cutoff) {
          result.skipped += 1;
          continue;
        }
        if (conversationsDir && stat(path.join(conversationsDir, `${cid}.db`))) {
          result.skipped += 1;
          continue;
        }
        const transcriptPath = path.join(dirPath, '.system_generated', 'logs', 'transcript.jsonl');
        const trStat = stat(transcriptPath);
        if (!trStat || trStat.isSymbolicLink() || !trStat.isFile() || trStat.mtimeMs > cutoff) {
          result.skipped += 1;
          continue;
        }
        const promptText = readFirstBrainTranscriptPrompt(transcriptPath, fsImpl);
        if (!ORPHAN_PROMPT_SUGGEST_HEADER_RE.test(promptText)) {
          result.skipped += 1;
          continue;
        }
        matched.push({ cid, dirPath, transcriptPath, ino: dirStat.ino });
      } catch (err) {
        if (err instanceof TypeError) throw err;
        result.skipped += 1;
      }

      if (result.scanned % yieldStride === 0 && result.scanned < maxScan) {
        await new Promise((r) => setImmediate(r));
      }
    }
  } catch (err) {
    if (err instanceof TypeError) throw err;
  } finally {
    try { dir.closeSync(); } catch {}
  }

  if (matched.length === 0 || (typeof isCancelled === 'function' && isCancelled())) return result;

  for (const item of matched) {
    if (typeof isCancelled === 'function' && isCancelled()) break;
    try {
      const latestDir = stat(item.dirPath);
      const latestTr = stat(item.transcriptPath);
      if (
        !latestDir ||
        latestDir.isSymbolicLink() ||
        !latestDir.isDirectory() ||
        latestDir.ino !== item.ino ||
        latestDir.mtimeMs > cutoff ||
        !latestTr ||
        latestTr.isSymbolicLink() ||
        !latestTr.isFile() ||
        latestTr.mtimeMs > cutoff ||
        (conversationsDir && stat(path.join(conversationsDir, `${item.cid}.db`)))
      ) {
        result.skipped += 1;
        continue;
      }
      fsImpl.rmSync(item.dirPath, { recursive: true, force: true });
      result.cleaned += 1;
    } catch (err) {
      if (err instanceof TypeError) throw err;
      result.skipped += 1;
    }
  }

  return result;
}

function extractExplicitEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  return m ? m[1] : '';
}

export function createPromptSuggestionEngine({
  getConfig,
  runOnce = false,
  platform = process.platform,
  tmpDir = os.tmpdir(),
  resolveBin = resolveAgyCliBinary,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
  processKillImpl = null,
  winTreeKillImpl = null,
  cleanConversationImpl = null,
  getConversationsDirs,
  getBrainDirs,
  getDatabaseSync,
  orphanCleanupDelayMs = 1500,
  orphanMinAgeMs = 60_000,
  stopKillTimeoutMs = STOP_KILL_TIMEOUT_MS,
  restartGraceMs = RESTART_GRACE_MS,
  turnTimeoutMs = TURN_TIMEOUT_MS,
  idleSleepMs = IDLE_SLEEP_MS,
  cleanConversationTimeoutMs = CLEAN_CONVERSATION_TIMEOUT_MS,
  maxTurnsPerWorker = MAX_TURNS_PER_WORKER,
  maxQueueSize = MAX_QUEUE_SIZE,
  missingBinTtlMs = MISSING_BIN_TTL_MS,
  transientStartupRetryDelayMs = TRANSIENT_STARTUP_RETRY_DELAY_MS,
  maxTransientStartupRetries = MAX_TRANSIENT_STARTUP_RETRIES,
  now = Date.now
} = {}) {
  let agyBinCache = undefined;
  let agyBinCheckedAt = 0;
  let proc = null;
  let activeModel = '';
  let activeStyle = '';
  let ready = false;
  let warmed = false;
  let turns = 0;
  let lastError = '';
  let errorCode = '';
  let blockedModel = '';
  let consecutiveFailures = 0;
  let transientStartupRetries = 0;
  let nextRetryAt = 0;
  let requestSeq = 0;
  let pending = null;
  let starting = false;
  let pendingStart = false;
  let pendingStartDelayMs = null;
  let restartTimer = null;
  let idleTimer = null;
  let orphanSweepScheduled = false;
  let orphanSweepDone = false;
  let orphanSweepTimer = null;
  let modelsCache = null;
  let modelsCacheAt = 0;
  let modelsInFlight = null;
  const stoppingProcs = new Set();
  const stoppingKillTimers = new Map();
  const detachedChildren = new WeakSet();
  const childConversationIds = new WeakMap();
  const childBins = new WeakMap();
  const childSettingsDirs = new WeakMap();
  const cleanedConversationIds = new Set();
  const queue = [];
  const cache = new Map();

  function getAgyBin({ refresh = false } = {}) {
    const curMs = now();
    if (!refresh && agyBinCache !== undefined) {
      if (agyBinCache || curMs - agyBinCheckedAt < missingBinTtlMs) {
        return agyBinCache;
      }
    }
    agyBinCache = resolveBin() || '';
    agyBinCheckedAt = curMs;
    return agyBinCache;
  }

  function invalidateAgyBinIfMissing(err) {
    if (err && err.code === 'ENOENT') {
      agyBinCache = undefined;
      agyBinCheckedAt = 0;
    }
  }

  function makeCacheKey(modelName, fingerprint, styleName = DEFAULT_PROMPT_SUGGESTION_STYLE) {
    if (!fingerprint) return '';
    const normStyle = normalizePromptSuggestionStyle(styleName);
    const modelPart = String(modelName || DEFAULT_PROMPT_SUGGESTION_MODEL);
    return normStyle === DEFAULT_PROMPT_SUGGESTION_STYLE
      ? `${modelPart}::${fingerprint}`
      : `${modelPart}::${normStyle}::${fingerprint}`;
  }

  function clearWorkerError() {
    lastError = '';
    errorCode = '';
    blockedModel = '';
    consecutiveFailures = 0;
    transientStartupRetries = 0;
    nextRetryAt = 0;
  }

  function recordWorkerError(rawMsg, modelName) {
    transientStartupRetries = 0;
    const summary = summarizeWorkerError(rawMsg);
    lastError = summary || 'agy worker exited unexpectedly';
    errorCode = classifyWorkerError(rawMsg || lastError);
    if (errorCode === 'invalid_model' || errorCode === 'auth') {
      blockedModel = modelName || '';
      nextRetryAt = Infinity;
    } else {
      consecutiveFailures += 1;
      const delay = Math.min(
        WORKER_ERROR_BACKOFF_MAX_MS,
        WORKER_ERROR_BACKOFF_BASE_MS * Math.pow(3, Math.min(consecutiveFailures - 1, 3))
      );
      nextRetryAt = now() + delay;
    }
  }

  function isEnabled() {
    if (runOnce) return false;
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    return Boolean(cfg && cfg.enabled !== false && cfg.modules && cfg.modules.promptSuggestions);
  }

  function clearOrphanSweepTimer() {
    clearTimeout(orphanSweepTimer);
    orphanSweepTimer = null;
    orphanSweepScheduled = false;
  }

  function scheduleOrphanSweep() {
    if (
      orphanSweepScheduled ||
      orphanSweepDone ||
      (typeof getConversationsDirs !== 'function' && typeof getBrainDirs !== 'function')
    ) {
      return;
    }
    orphanSweepScheduled = true;
    const timer = setTimeout(async () => {
      try {
        const hasConvDirsFn = typeof getConversationsDirs === 'function';
        const hasBrainDirsFn = typeof getBrainDirs === 'function';
        const DatabaseSync = hasConvDirsFn
          ? (typeof getDatabaseSync === 'function'
              ? getDatabaseSync()
              : (await import('node:sqlite').catch(() => null))?.DatabaseSync)
          : null;
        if (orphanSweepTimer !== timer || !isEnabled()) return;
        orphanSweepDone = true;
        const collectExcludeIds = () => {
          const ids = new Set([proc, ...stoppingProcs].map((child) => childConversationIds.get(child)));
          ids.delete(undefined);
          return ids;
        };
        const convDirs = hasConvDirsFn ? Array.from(new Set(getConversationsDirs())).filter(Boolean) : [];
        if (convDirs.length > 0 && DatabaseSync) {
          const excludeIds = collectExcludeIds();
          const agyBin = getAgyBin();
          const allowRealCli = spawnImpl === spawn;
          for (const conversationsDir of convDirs) {
            if (orphanSweepTimer !== timer || !isEnabled()) break;
            await cleanOrphanedPromptSuggestDbs({
              conversationsDir,
              getDatabaseSync: () => DatabaseSync,
              excludeIds,
              agyBin,
              platform,
              tmpDir,
              execFileImpl,
              allowRealCli,
              minAgeMs: orphanMinAgeMs,
              isCancelled: () => orphanSweepTimer !== timer || !isEnabled(),
              now
            });
          }
        }
        if (hasBrainDirsFn && orphanSweepTimer === timer && isEnabled()) {
          const brainDirs = Array.from(new Set(getBrainDirs())).filter(Boolean);
          const excludeIds = collectExcludeIds();
          for (const brainDir of brainDirs) {
            if (orphanSweepTimer !== timer || !isEnabled()) break;
            const pairedConvDir = convDirs.find((d) => path.dirname(d) === path.dirname(brainDir)) || '';
            await cleanOrphanedPromptSuggestBrains({
              brainDir,
              conversationsDir: pairedConvDir,
              excludeIds,
              minAgeMs: orphanMinAgeMs,
              isCancelled: () => orphanSweepTimer !== timer || !isEnabled(),
              now
            });
          }
        }
      } catch {
        // Startup cleanup is best effort.
      } finally {
        if (orphanSweepTimer === timer) clearOrphanSweepTimer();
      }
    }, orphanCleanupDelayMs);
    orphanSweepTimer = timer;
    timer.unref?.();
  }

  function getTargetModel() {
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    const m = cfg && typeof cfg.promptSuggestionModel === 'string' ? cfg.promptSuggestionModel.trim() : '';
    return m && !m.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(m) ? m : DEFAULT_PROMPT_SUGGESTION_MODEL;
  }

  function getTargetStyle() {
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    return normalizePromptSuggestionStyle(cfg && cfg.promptSuggestionStyle);
  }

  function signalChild(child, sig) {
    if (!child) return false;
    const isWin = platform === 'win32';
    const pid = child.pid;
    if (!isWin && detachedChildren.has(child) && Number.isInteger(pid) && pid > 0) {
      const killFn = typeof processKillImpl === 'function' ? processKillImpl : process.kill;
      try {
        killFn(-pid, sig);
        return true;
      } catch {
        // Fall back to direct child.kill() when group kill fails (e.g. ESRCH/EPERM or mocked pid)
      }
    }
    child.kill(sig);
    return true;
  }

  function forceTerminateChild(child, { sync = false, onFallbackError = null } = {}) {
    if (!child) return false;
    const isWin = platform === 'win32';
    if (isWin) {
      const dispatched = killWindowsProcessTree(child.pid, {
        sync,
        allowRealTaskkill: spawnImpl === spawn,
        winTreeKillImpl,
        onAsyncFailure: () => {
          if (!isChildAlive(child)) return;
          try {
            child.kill('SIGKILL');
          } catch {
            if (typeof onFallbackError === 'function') onFallbackError();
          }
        }
      });
      if (dispatched) return true;
      try {
        child.kill('SIGKILL');
        return true;
      } catch {
        if (typeof onFallbackError === 'function') onFallbackError();
        return false;
      }
    }
    try {
      signalChild(child, 'SIGKILL');
      return true;
    } catch {
      if (typeof onFallbackError === 'function') onFallbackError();
      return false;
    }
  }

  function recordChildConversationId(child, rawCid) {
    if (!child || typeof rawCid !== 'string') return;
    const cid = rawCid.trim();
    if (!SAFE_CONVERSATION_ID_RE.test(cid)) return;
    if (!childConversationIds.has(child)) {
      childConversationIds.set(child, cid);
    }
  }

  function getWorkDir() {
    return ensurePromptSuggestWorkDir({ tmpDir, platform });
  }

  function removeConversationBrainDirs(cid) {
    if (!cid || !SAFE_CONVERSATION_ID_RE.test(cid) || typeof getBrainDirs !== 'function') return;
    let dirs;
    try {
      dirs = new Set(getBrainDirs());
    } catch {
      return;
    }
    for (const brainDir of dirs) {
      if (!brainDir) continue;
      const target = path.join(brainDir, cid);
      try {
        const st = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
        fs.rmSync(target, { recursive: true, force: true });
      } catch {}
    }
  }

  function cleanupChildConversation(child) {
    if (!child) return;
    const cid = childConversationIds.get(child);
    if (!cid || !SAFE_CONVERSATION_ID_RE.test(cid)) return;
    if (cleanedConversationIds.has(cid)) return;
    if (cleanedConversationIds.size >= CLEANED_IDS_LIMIT) {
      const oldest = cleanedConversationIds.values().next().value;
      if (oldest !== undefined) cleanedConversationIds.delete(oldest);
    }
    cleanedConversationIds.add(cid);
    const bin = childBins.get(child) || agyBinCache || '';
    const args = ['conversations', 'clean', '--yes', cid];
    if (typeof cleanConversationImpl === 'function') {
      try {
        Promise.resolve(cleanConversationImpl(cid, { bin, args }))
          .catch(() => {})
          .finally(() => removeConversationBrainDirs(cid));
      } catch {
        removeConversationBrainDirs(cid);
      }
      return;
    }
    // Never shell out to real `agy` when a test injected a mock spawnImpl without cleanConversationImpl.
    if (spawnImpl !== spawn || !bin) {
      removeConversationBrainDirs(cid);
      return;
    }
    const started = cleanAgyConversation(bin, cid, {
      platform,
      tmpDir,
      cwd: getWorkDir(),
      processKillImpl,
      winTreeKillImpl,
      timeoutMs: cleanConversationTimeoutMs,
      onDone: () => removeConversationBrainDirs(cid)
    });
    if (!started) {
      removeConversationBrainDirs(cid);
    }
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function resetIdleTimer() {
    clearIdleTimer();
    if (!(Number.isFinite(idleSleepMs) && idleSleepMs > 0)) return;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    const owner = proc;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (proc !== owner) return;
      if (pending || queue.length > 0) return;
      stop({ wantRestart: false, preserveQueue: false });
    }, idleSleepMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function destroyChildStreams(child) {
    if (!child) return;
    try { child.stdin?.destroy?.(); } catch {}
    try { child.stdout?.destroy?.(); } catch {}
    try { child.stderr?.destroy?.(); } catch {}
  }

  function removeSettingsTempDir(dir) {
    if (!dir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }

  function cleanupChildSettingsDir(child) {
    if (!child) return;
    const dir = childSettingsDirs.get(child);
    if (!dir) return;
    childSettingsDirs.delete(child);
    removeSettingsTempDir(dir);
  }

  function clearStoppingChild(child) {
    if (!child) return;
    stoppingProcs.delete(child);
    const kt = stoppingKillTimers.get(child);
    if (kt) {
      clearTimeout(kt);
      stoppingKillTimers.delete(child);
    }
    destroyChildStreams(child);
    cleanupChildSettingsDir(child);
    cleanupChildConversation(child);
  }

  function flushQueueUncompleted() {
    while (queue.length > 0) {
      const dropped = queue.shift();
      dropped.resolve({ completed: false, text: '' });
    }
  }

  function maybeScheduleAfterStopping() {
    if (stoppingProcs.size > 0 || !pendingStart) return;
    pendingStart = false;
    const delay = pendingStartDelayMs !== null ? pendingStartDelayMs : restartGraceMs;
    pendingStartDelayMs = null;
    if (isEnabled() && !proc) {
      scheduleStart(delay);
    } else if (!isEnabled()) {
      flushQueueUncompleted();
    }
  }

  function retireChild(child, { wantRestart = false, forceImmediate = false, syncTerminate = false } = {}) {
    if (!child) return;
    if (wantRestart) pendingStart = true;

    if (!isChildAlive(child)) {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
      return;
    }

    const finalizeStopped = () => {
      if (!stoppingProcs.has(child)) return;
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
    };

    if (!stoppingProcs.has(child)) {
      stoppingProcs.add(child);
      if (typeof child.once === 'function') {
        child.once('exit', finalizeStopped);
        child.once('close', finalizeStopped);
      }
      const killTimer = setTimeout(() => {
        stoppingKillTimers.delete(child);
        if (isChildAlive(child)) {
          const ok = forceTerminateChild(child, { sync: false, onFallbackError: finalizeStopped });
          if (!ok) return;
        } else {
          finalizeStopped();
          return;
        }
        destroyChildStreams(child);
      }, stopKillTimeoutMs);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      stoppingKillTimers.set(child, killTimer);
    }

    if (platform === 'win32') {
      // On Windows, `child.kill('SIGTERM')` calls Win32 TerminateProcess() immediately on the
      // worker alone without terminating its MCP child process tree (e.g. multiagents/bun/python).
      // Ending stdin lets `agy --input-format stream-json` shut down gracefully and tear down its
      // own MCP servers; if it cannot exit gracefully (or immediate/sync termination is requested),
      // terminate the entire process tree via `taskkill /PID <pid> /T /F`.
      let stdinEnded = false;
      try {
        if (child.stdin && !child.stdin.destroyed && typeof child.stdin.end === 'function') {
          child.stdin.end();
          stdinEnded = true;
        }
      } catch {
        stdinEnded = false;
      }
      if (forceImmediate || syncTerminate || !stdinEnded) {
        forceTerminateChild(child, { sync: Boolean(syncTerminate), onFallbackError: finalizeStopped });
        if (syncTerminate) {
          destroyChildStreams(child);
          cleanupChildSettingsDir(child);
        }
      }
      return;
    }

    try { child.stdin?.end?.(); } catch {}
    let termThrew = false;
    try {
      signalChild(child, 'SIGTERM');
    } catch {
      termThrew = true;
    }
    if (termThrew) {
      clearStoppingChild(child);
      maybeScheduleAfterStopping();
    }
  }

  function stop({
    wantRestart = false,
    terminateAll = false,
    preserveQueue = false,
    restartDelayMs = null,
    forceImmediate = false
  } = {}) {
    clearIdleTimer();
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    pendingStart = Boolean(wantRestart);
    pendingStartDelayMs = wantRestart && restartDelayMs !== null ? restartDelayMs : null;
    if (!wantRestart) {
      transientStartupRetries = 0;
    }
    const old = proc;
    proc = null;
    ready = false;
    warmed = false;
    turns = 0;
    if (pending) {
      const cur = pending;
      pending = null;
      clearTimeout(cur.timer);
      if (!cur.settled) {
        cur.settled = true;
        cur.resolve({ completed: false, text: '' });
      }
    }
    if (!preserveQueue) {
      flushQueueUncompleted();
    }
    if (old) {
      retireChild(old, {
        wantRestart,
        forceImmediate: Boolean(forceImmediate || terminateAll),
        syncTerminate: Boolean(terminateAll)
      });
    } else if (wantRestart && stoppingProcs.size === 0 && isEnabled()) {
      pendingStart = false;
      const delay = pendingStartDelayMs !== null ? pendingStartDelayMs : restartGraceMs;
      pendingStartDelayMs = null;
      scheduleStart(delay);
    }
    if (terminateAll) {
      clearOrphanSweepTimer();
      for (const lingering of [...stoppingProcs]) {
        if (lingering === old) continue;
        try { lingering.stdin?.end?.(); } catch {}
        if (platform === 'win32') {
          forceTerminateChild(lingering, { sync: true });
          destroyChildStreams(lingering);
          cleanupChildSettingsDir(lingering);
        } else {
          try { signalChild(lingering, 'SIGTERM'); } catch {}
        }
      }
    }
  }

  function scheduleStart(delayMs) {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (isEnabled()) {
        if (!ensureStarted()) flushQueueUncompleted();
      } else {
        flushQueueUncompleted();
      }
    }, delayMs);
    if (typeof restartTimer.unref === 'function') restartTimer.unref();
  }

  function tryRetryTransientStartup(rawMsg, { isExiting = false } = {}) {
    const limit = Math.max(0, Number(maxTransientStartupRetries) || 0);
    if (!isEnabled() || transientStartupRetries >= limit || !isTransientStartupNetworkError(rawMsg)) {
      return false;
    }
    transientStartupRetries += 1;
    const delay = Math.max(0, Number(transientStartupRetryDelayMs) || 0);
    if (isExiting) {
      if (stoppingProcs.size > 0) {
        pendingStart = true;
        pendingStartDelayMs = delay;
      } else {
        scheduleStart(delay);
      }
    } else {
      stop({ wantRestart: true, preserveQueue: true, restartDelayMs: delay });
    }
    return true;
  }

  function restart({ preserveQueue = false } = {}) {
    const enabled = isEnabled();
    stop({ wantRestart: enabled, preserveQueue: Boolean(preserveQueue && enabled) });
  }

  function sendWarmup() {
    if (pending || warmed || !proc) return;
    const owner = proc;
    const systemInstruction = getPromptSuggestSystemInstruction(activeStyle || getTargetStyle());
    const warmupPrompt = `${systemInstruction}\n\n收到以上规则请只回复：OK`;
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.isWarmup && pending.owner === owner) {
        pending = null;
        restart();
      }
    }, WARMUP_TIMEOUT_MS);

    pending = {
      owner,
      isWarmup: true,
      settled: true,
      chunks: [],
      resolve: () => {},
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: warmupPrompt } }) + '\n');
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) pending = null;
      if (proc === owner) restart();
    }
  }

  function drain() {
    if (pending || !warmed || queue.length === 0) return;
    const runModel = activeModel || getTargetModel();
    const runStyle = activeStyle || getTargetStyle();
    while (queue.length > 0 && queue[0].fingerprint) {
      const hitKey = makeCacheKey(runModel, queue[0].fingerprint, runStyle);
      if (!cache.has(hitKey)) break;
      const hit = queue.shift();
      hit.resolve({ completed: true, text: cache.get(hitKey), model: runModel, style: runStyle, fromCache: true });
    }
    if (queue.length === 0) return;
    if (!proc || proc.killed || proc.exitCode !== null) {
      ensureStarted();
      return;
    }
    const owner = proc;
    const item = queue.shift();
    const timer = setTimeout(() => {
      if (proc !== owner) return;
      if (pending && pending.owner === owner && pending.resolve === item.resolve) {
        const cur = pending;
        pending = null;
        if (!cur.settled) {
          cur.settled = true;
          item.resolve({ completed: false, text: '' });
        }
        restart();
      }
    }, turnTimeoutMs);

    pending = {
      owner,
      model: runModel,
      style: runStyle,
      isWarmup: false,
      settled: false,
      chunks: [],
      resolve: item.resolve,
      timer
    };

    try {
      owner.stdin.write(JSON.stringify({ event: 'user', message: { content: item.promptText } }) + '\n');
      resetIdleTimer();
    } catch {
      clearTimeout(timer);
      if (pending && pending.owner === owner) {
        pending.settled = true;
        pending = null;
      }
      item.resolve({ completed: false, text: '' });
      if (proc === owner) restart();
    }
  }

  function ensureStarted({ refreshBin = false, resetError = false } = {}) {
    if (!isEnabled()) return false;
    scheduleOrphanSweep();
    const model = getTargetModel();
    const style = getTargetStyle();
    if (resetError || refreshBin || (blockedModel && blockedModel !== model)) {
      clearWorkerError();
    }
    if (restartTimer) {
      if (!resetError && !refreshBin && activeModel === model && activeStyle === style) {
        return true;
      }
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (proc && !proc.killed && proc.exitCode === null) {
      if (activeModel === model && activeStyle === style) return true;
      // Model or style changed: retire old worker and wait for exit before spawning the replacement
      clearWorkerError();
      stop({ wantRestart: true });
      return true;
    }
    if (stoppingProcs.size > 0) {
      pendingStart = true;
      return true;
    }
    if (starting) return true;
    if (blockedModel && blockedModel === model) {
      flushQueueUncompleted();
      return false;
    }
    if (nextRetryAt > 0 && now() < nextRetryAt) {
      flushQueueUncompleted();
      return false;
    }
    const bin = getAgyBin({ refresh: refreshBin });
    if (!bin) {
      clearWorkerError();
      flushQueueUncompleted();
      return false;
    }

    starting = true;
    pendingStart = false;
    activeModel = model;
    activeStyle = style;
    ready = false;
    warmed = false;
    turns = 0;

    let child;
    let settingsTempDir = '';
    const isWin = platform === 'win32';
    try {
      const extraPath = isWin
        ? ''
        : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
      const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
      const effortFlag = extractExplicitEffortFromModelId(model);
      let settingsArg = PROMPT_SUGGEST_AGY_SETTINGS_JSON;
      if (useShell) {
        // cmd.exe via `shell: true` strips/splits inline JSON quotes, commas, and parens;
        // write to a private 0o600 temp file and remove it when the worker exits or fails to spawn.
        settingsTempDir = fs.mkdtempSync(path.join(tmpDir || os.tmpdir(), 'ag-agy-settings-'));
        const settingsFile = path.join(settingsTempDir, 'settings.json');
        fs.writeFileSync(settingsFile, PROMPT_SUGGEST_AGY_SETTINGS_JSON, { encoding: 'utf8', mode: 0o600 });
        settingsArg = /[\s&()^%!;,=]/.test(settingsFile) ? `"${settingsFile}"` : settingsFile;
      }
      const spawnArgs = ['--model', model];
      if (effortFlag) {
        spawnArgs.push('--effort', effortFlag);
      }
      spawnArgs.push(
        '--settings',
        settingsArg,
        '--disable-slash-commands',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json'
      );
      const spawnOpts = {
        cwd: getWorkDir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: useShell,
        windowsHide: true,
        env: {
          ...process.env,
          PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
        }
      };
      if (!isWin) spawnOpts.detached = true;
      child = spawnImpl(formatShellCommand(bin, useShell), spawnArgs, spawnOpts);
    } catch (err) {
      removeSettingsTempDir(settingsTempDir);
      invalidateAgyBinIfMissing(err);
      if (!err || err.code !== 'ENOENT') {
        recordWorkerError(err && err.message ? err.message : 'Failed to spawn agy', model);
      }
      starting = false;
      flushQueueUncompleted();
      return false;
    }

    if (!isWin) detachedChildren.add(child);
    if (settingsTempDir) childSettingsDirs.set(child, settingsTempDir);
    childBins.set(child, bin);
    proc = child;
    starting = false;
    let childBuf = '';
    const stdoutDecoder = new StringDecoder('utf8');
    let childStderr = '';
    let childFailed = false;
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        if (childStderr.length < 1024) {
          childStderr += chunk.toString('utf8').slice(0, 1024 - childStderr.length);
        }
      });
    } else if (child.stderr && typeof child.stderr.resume === 'function') {
      child.stderr.resume();
    }

    child.stdout.on('data', (chunk) => {
      if (proc !== child) return;
      childBuf += chunk instanceof Uint8Array ? stdoutDecoder.write(chunk) : String(chunk);
      const lines = childBuf.split('\n');
      childBuf = lines.pop() || '';
      for (const line of lines) {
        if (proc !== child) return;
        if (!line.trim()) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        const rawCid =
          (typeof evt.conversation_id === 'string' && evt.conversation_id) ||
          (evt.init && typeof evt.init.conversation_id === 'string' && evt.init.conversation_id) ||
          (evt.step_update && typeof evt.step_update.conversation_id === 'string' && evt.step_update.conversation_id) ||
          (evt.result && typeof evt.result.conversation_id === 'string' && evt.result.conversation_id) ||
          '';
        if (rawCid) recordChildConversationId(child, rawCid);

        if (evt.event === 'init') {
          ready = true;
          sendWarmup();
        } else if (evt.event === 'step_update') {
          const su = evt.step_update;
          if (isDisallowedStepUpdate(su)) {
            const cur = pending && pending.owner === child ? pending : null;
            const wasWarmup = Boolean(cur && cur.isWarmup);
            if (cur) {
              pending = null;
              clearTimeout(cur.timer);
              if (!cur.settled) {
                cur.settled = true;
                cur.resolve({ completed: false, text: '' });
              }
            }
            if (wasWarmup) {
              childFailed = true;
              recordWorkerError('agy attempted disallowed tool call during warmup', model);
              stop({ wantRestart: false, preserveQueue: false, forceImmediate: true });
            } else {
              const keepQueued = queue.length > 0 && isEnabled();
              stop({ wantRestart: keepQueued, preserveQueue: keepQueued, forceImmediate: true });
            }
            return;
          }
          if (su && su.step_type === 'agent_response' && pending && pending.owner === child) {
            if (su.text_delta) pending.chunks.push(String(su.text_delta));
            if (su.state === 'DONE' && !pending.settled && pending.chunks.length > 0) {
              pending.settled = true;
              pending.resolve({
                completed: true,
                text: pending.chunks.join('').trim(),
                model: pending.model || activeModel,
                style: pending.style || activeStyle
              });
            }
          }
        } else if (evt.event === 'result') {
          const cur = pending && pending.owner === child ? pending : null;
          const resStatus = String((evt.result && evt.result.status) || '').toUpperCase();
          const resErrText = String((evt.result && evt.result.error) || evt.error || '').trim();
          const hasErr = Boolean(
            evt.is_error ||
            resStatus === 'ERROR' ||
            (evt.result && (evt.result.is_error || (resErrText && !evt.result.response)))
          );
          if (cur) {
            pending = null;
            clearTimeout(cur.timer);
            if (!cur.settled) {
              cur.settled = true;
              const raw = String((evt.result && evt.result.response) || cur.chunks.join('') || '').trim();
              cur.resolve({
                completed: !hasErr,
                text: hasErr ? '' : raw,
                model: cur.model || activeModel,
                style: cur.style || activeStyle
              });
            }
          }
          if (hasErr && (!ready || (cur && cur.isWarmup))) {
            childFailed = true;
            const errMsg = resErrText || childStderr || 'agy worker failed during startup';
            if (tryRetryTransientStartup(errMsg, { isExiting: false })) {
              return;
            }
            recordWorkerError(errMsg, model);
            stop({ wantRestart: false, preserveQueue: false });
            return;
          }
          if (!warmed) {
            if (ready && cur && cur.isWarmup && !hasErr) {
              warmed = true;
              clearWorkerError();
            } else {
              continue;
            }
          } else {
            turns += 1;
          }
          if (turns >= maxTurnsPerWorker) {
            restart({ preserveQueue: true });
            return;
          }
          resetIdleTimer();
          drain();
        }
      }
    });

    child.on('error', (err) => {
      invalidateAgyBinIfMissing(err);
      if (child.pid === undefined || (err && err.code === 'ENOENT')) {
        cleanupChildSettingsDir(child);
      }
      if (proc !== child) return;
      childFailed = true;
      if (!err || err.code !== 'ENOENT') {
        recordWorkerError(err && err.message ? err.message : childStderr, model);
      } else {
        clearWorkerError();
      }
      stop({ wantRestart: false, preserveQueue: false });
    });
    child.on('exit', (code, signal) => {
      destroyChildStreams(child);
      cleanupChildSettingsDir(child);
      cleanupChildConversation(child);
      if (proc !== child) return;
      clearIdleTimer();
      const wasWarmed = warmed;
      ready = false;
      warmed = false;
      proc = null;
      if (pending && pending.owner === child) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        if (!cur.settled) {
          cur.settled = true;
          cur.resolve({ completed: false, text: '' });
        }
      }
      if (!wasWarmed && !childFailed && ((typeof code === 'number' && code !== 0) || signal || childStderr.trim())) {
        const errMsg = childStderr || `agy exited (${signal || `code ${code}`})`;
        if (tryRetryTransientStartup(errMsg, { isExiting: true })) {
          return;
        }
        recordWorkerError(errMsg, model);
      }
      const canRetry = !blockedModel && !(nextRetryAt > 0 && now() < nextRetryAt);
      if (queue.length > 0 && isEnabled() && canRetry) {
        scheduleStart(800);
      } else if (queue.length > 0) {
        flushQueueUncompleted();
      }
    });

    return true;
  }

  function warmup() {
    if (!isEnabled()) return false;
    const ok = ensureStarted();
    if (ok && warmed && !pending) {
      resetIdleTimer();
    }
    return ok;
  }

  function syncState({ refreshBin = false, resetError = false, eagerStart } = {}) {
    if (!isEnabled()) {
      clearOrphanSweepTimer();
      clearWorkerError();
      stop();
      return;
    }
    scheduleOrphanSweep();
    const model = getTargetModel();
    const style = getTargetStyle();
    if (resetError || refreshBin || (blockedModel && blockedModel !== model)) {
      clearWorkerError();
    }
    const wantEager = eagerStart === undefined ? Boolean(resetError) : Boolean(eagerStart);
    if (proc && !proc.killed && proc.exitCode === null) {
      if (activeModel !== model || activeStyle !== style) {
        clearWorkerError();
        const shouldRespawn = wantEager || queue.length > 0;
        stop({ wantRestart: shouldRespawn, preserveQueue: queue.length > 0 });
        return;
      }
      if (refreshBin) getAgyBin({ refresh: true });
      return;
    }
    if (stoppingProcs.size > 0) {
      if (refreshBin) getAgyBin({ refresh: true });
      if (wantEager || queue.length > 0) {
        pendingStart = true;
      }
      return;
    }
    if (restartTimer && ((activeModel && activeModel !== model) || (activeStyle && activeStyle !== style))) {
      clearTimeout(restartTimer);
      restartTimer = null;
      clearWorkerError();
    }
    if (wantEager || queue.length > 0) {
      ensureStarted({ refreshBin, resetError });
      return;
    }
    if (refreshBin) {
      getAgyBin({ refresh: true });
    }
  }

  async function suggestWithMeta({
    fingerprint = '',
    conversationId = '',
    scopeId = '',
    recentContext = '',
    lastUser = '',
    lastAssistant = ''
  } = {}) {
    if (!isEnabled() || !lastAssistant) {
      return { completed: false, suggestion: '' };
    }
    const targetModel = getTargetModel();
    const targetStyle = getTargetStyle();
    const initialCacheKey = makeCacheKey(targetModel, fingerprint, targetStyle);
    if (initialCacheKey && cache.has(initialCacheKey)) {
      return { completed: true, suggestion: cache.get(initialCacheKey) };
    }

    requestSeq += 1;
    const effectiveScope = String(scopeId || conversationId || '').trim();
    const promptText = buildPromptSuggestionPrompt({
      conversationId,
      turnSeq: requestSeq,
      recentContext,
      lastUser,
      lastAssistant,
      style: targetStyle
    });

    const outcome = await new Promise((resolve) => {
      if (!ensureStarted()) {
        resolve({ completed: false, text: '' });
        return;
      }
      // Supersede older queued requests ONLY for the same conversation/scope so split-screen panes do not drop each other.
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].scopeKey === effectiveScope) {
          const [dropped] = queue.splice(i, 1);
          dropped.resolve({ completed: false, text: '' });
        }
      }
      const cap = Math.max(1, Number(maxQueueSize) || MAX_QUEUE_SIZE);
      while (queue.length >= cap) {
        const evicted = queue.shift();
        evicted.resolve({ completed: false, text: '' });
      }
      queue.push({ scopeKey: effectiveScope, fingerprint, promptText, resolve });
      if (warmed) drain();
    });

    if (outcome && outcome.fromCache) {
      return {
        completed: true,
        suggestion: typeof outcome.text === 'string' ? outcome.text : ''
      };
    }
    const completed = Boolean(outcome && outcome.completed);
    const raw = outcome && typeof outcome.text === 'string' ? outcome.text : '';
    const suggestion = completed ? cleanPromptSuggestionText(raw) : '';
    const storeCacheKey = makeCacheKey(
      (outcome && outcome.model) || targetModel,
      fingerprint,
      (outcome && outcome.style) || targetStyle
    );
    if (completed && storeCacheKey) {
      if (cache.size >= CACHE_LIMIT) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
      }
      cache.set(storeCacheKey, suggestion);
    }
    return { completed, suggestion };
  }

  async function suggest(params = {}) {
    const res = await suggestWithMeta(params);
    return res.suggestion;
  }

  async function listModels({ force = false } = {}) {
    const curMs = now();
    const bin = getAgyBin({ refresh: force });
    if (!bin) {
      return {
        available: false,
        fetched: false,
        families: DEFAULT_MODEL_FAMILIES
      };
    }
    if (!force && modelsCache && curMs - modelsCacheAt < MODELS_CACHE_TTL_MS) {
      return {
        available: true,
        fetched: true,
        cached: true,
        families: modelsCache
      };
    }
    if (modelsInFlight) return modelsInFlight;

    modelsInFlight = (async () => {
      try {
        const isWin = platform === 'win32';
        const extraPath = isWin
          ? ''
          : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
        const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
        const { stdout } = await execFileImpl(formatShellCommand(bin, useShell), ['models'], {
          cwd: getWorkDir(),
          timeout: MODELS_FETCH_TIMEOUT_MS,
          maxBuffer: 512 * 1024,
          shell: useShell,
          windowsHide: true,
          env: {
            ...process.env,
            PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
          }
        });
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) {
          modelsCache = parsed;
          modelsCacheAt = now();
          return {
            available: true,
            fetched: true,
            cached: false,
            families: parsed
          };
        }
      } catch (err) {
        invalidateAgyBinIfMissing(err);
        if (err && err.code === 'ENOENT') {
          return {
            available: false,
            fetched: false,
            families: modelsCache || DEFAULT_MODEL_FAMILIES
          };
        }
      }
      return {
        available: true,
        fetched: false,
        families: modelsCache || DEFAULT_MODEL_FAMILIES
      };
    })();

    try {
      return await modelsInFlight;
    } finally {
      modelsInFlight = null;
    }
  }

  return {
    syncState,
    warmup,
    suggest,
    suggestWithMeta,
    stop,
    listModels,
    getStatus: ({ refresh = false } = {}) => {
      const available = Boolean(getAgyBin({ refresh }));
      const enabled = isEnabled();
      const running = Boolean(proc && !proc.killed && proc.exitCode === null);
      const isStarting = Boolean(starting || (stoppingProcs.size > 0 && pendingStart) || restartTimer);
      const hasError = Boolean(errorCode || lastError);
      const standby = Boolean(enabled && available && !running && !isStarting && !ready && !warmed && !hasError);
      return {
        available,
        enabled,
        running,
        starting: isStarting,
        standby,
        stoppingCount: stoppingProcs.size,
        ready,
        warmed,
        turns,
        model: running && activeModel ? activeModel : getTargetModel(),
        activeModel,
        errorCode,
        lastError,
        cacheSize: cache.size
      };
    }
  };
}
