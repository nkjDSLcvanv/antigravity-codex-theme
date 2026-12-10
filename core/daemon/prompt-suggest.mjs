/**
 * core/daemon/prompt-suggest.mjs — Claude Code-style Background Prompt Suggestion Engine
 *
 * Uses a persistent `agy --input-format stream-json --output-format stream-json`
 * worker powered by the user's Antigravity account, or a configured stateless
 * chat/completions endpoint. Both consume the same bounded conversation snapshot.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { compactHeadTail, normalizePromptSuggestionEndpoint } from './paths.mjs';

export { compactHeadTail };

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
const SAFE_CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

const CONTEXT_CACHE_LIMIT = 64;
const MAX_DIALOGUE_ROW_BYTES = 256 * 1024;
const MAX_DIALOGUE_TOTAL_BYTES = 1536 * 1024;
const MAX_TOOL_ROW_BYTES = 128 * 1024;
const MAX_TOOL_HIGHLIGHT_PAYLOAD_BYTES = 32 * 1024;
const MAX_TOOL_TOTAL_BYTES = 512 * 1024;
const DEFAULT_MIN_CONFIDENCE = 0.6;
const CANCEL_TEXT_RE = /\b(cancel(?:led|ed)?|aborted|user\s+cancel|stop\s+requested)\b|用户已取消|已取消/i;
const ORPHAN_WORKER_HEADER_RE = /^你是一个(?:无状态的)?聊天输入框(?:的)?「下一句(?:提示词|用户消息)预测器」/;
const NOISY_META_TOOLS = new Set(['update_focus', 'update_steps', 'manage_task', 'schedule']);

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

function parseProtoMulti(buf) {
  const out = new Map();
  if (!buf || typeof buf.length !== 'number') return out;
  let i = 0;
  const len = buf.length;
  while (i < len) {
    let tag = 0;
    let shift = 0;
    while (i < len) {
      const b = buf[i++];
      tag |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
      if (shift > 35) return out;
    }
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn <= 0 || fn > 10000) break;
    const pushVal = (v) => {
      let arr = out.get(fn);
      if (!arr) {
        arr = [];
        out.set(fn, arr);
      }
      arr.push(v);
    };
    if (wt === 0) {
      let val = 0;
      let s = 0;
      while (i < len) {
        const b = buf[i++];
        val += (b & 0x7f) * Math.pow(2, s);
        if (!(b & 0x80)) break;
        s += 7;
        if (s > 63) return out;
      }
      pushVal(val);
    } else if (wt === 2) {
      let blen = 0;
      let s = 0;
      while (i < len) {
        const b = buf[i++];
        blen |= (b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7;
        if (s > 35) return out;
      }
      if (blen < 0 || i + blen > len) break;
      pushVal(buf.subarray(i, i + blen));
      i += blen;
    } else if (wt === 1) {
      if (i + 8 > len) break;
      pushVal(buf.subarray(i, i + 8));
      i += 8;
    } else if (wt === 5) {
      if (i + 4 > len) break;
      pushVal(buf.subarray(i, i + 4));
      i += 4;
    } else {
      break;
    }
  }
  return out;
}

function getLastProtoField(map, fieldNum) {
  const arr = map.get(fieldNum);
  return arr && arr.length > 0 ? arr[arr.length - 1] : undefined;
}

function decodeUtf8IfPrintable(buf) {
  if (!(buf instanceof Uint8Array) || buf.length === 0) return '';
  try {
    const str = Buffer.from(buf).toString('utf8').trim();
    if (!str || str.includes('\ufffd')) return '';
    // Reject binary blobs masquerading as UTF-8 strings
    let ctrlCount = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ctrlCount++;
    }
    if (ctrlCount > Math.max(2, str.length * 0.05)) return '';
    return str;
  } catch {
    return '';
  }
}

function summarizeToolMetadata(metaBuf, status) {
  if (!(metaBuf instanceof Uint8Array) || metaBuf.length === 0) return '';
  const meta = parseProtoMulti(metaBuf);
  const f4 = getLastProtoField(meta, 4);
  if (!(f4 instanceof Uint8Array)) return '';
  const call = parseProtoMulti(f4);
  const nameBuf = getLastProtoField(call, 2);
  const toolName = nameBuf instanceof Uint8Array ? Buffer.from(nameBuf).toString('utf8').trim() : '';
  if (!toolName || NOISY_META_TOOLS.has(toolName)) return '';

  let detail = '';
  const argsBuf = getLastProtoField(call, 3);
  if (argsBuf instanceof Uint8Array && argsBuf.length > 0) {
    try {
      const parsed = JSON.parse(Buffer.from(argsBuf).toString('utf8'));
      const rawPath = parsed.Path || parsed.path || parsed.TargetFile || parsed.AbsolutePath || '';
      if (typeof rawPath === 'string' && rawPath.trim()) {
        detail = path.basename(rawPath.trim()).slice(0, 48);
      } else if (typeof parsed.toolSummary === 'string' && parsed.toolSummary.trim()) {
        detail = parsed.toolSummary.trim().slice(0, 48);
      } else if (typeof parsed.CommandLine === 'string' && parsed.CommandLine.trim()) {
        detail = parsed.CommandLine.trim().split(/\r?\n/)[0].slice(0, 48);
      } else if (typeof parsed.ToolName === 'string' && parsed.ToolName.trim()) {
        detail = parsed.ToolName.trim().slice(0, 48);
      }
    } catch {}
  }

  const failed = Number(status) === 7;
  const base = detail ? `${toolName}(${detail})` : toolName;
  return failed ? `${base}[failed]` : base;
}

function summarizeToolStep(rowOrPayload, statusArg) {
  if (!rowOrPayload) return '';
  if (Buffer.isBuffer(rowOrPayload) || rowOrPayload instanceof Uint8Array) {
    const top = parseProtoMulti(Buffer.isBuffer(rowOrPayload) ? rowOrPayload : Buffer.from(rowOrPayload));
    const f5 = getLastProtoField(top, 5);
    return f5 instanceof Uint8Array ? summarizeToolMetadata(f5, statusArg) : '';
  }
  const status = rowOrPayload.status !== undefined ? rowOrPayload.status : statusArg;
  if (rowOrPayload.metadata && typeof rowOrPayload.metadata.length === 'number' && rowOrPayload.metadata.length > 0) {
    const metaBuf = Buffer.isBuffer(rowOrPayload.metadata)
      ? rowOrPayload.metadata
      : Buffer.from(rowOrPayload.metadata);
    const fromMeta = summarizeToolMetadata(metaBuf, status);
    if (fromMeta) return fromMeta;
  }
  if (
    rowOrPayload.step_payload &&
    typeof rowOrPayload.step_payload.length === 'number' &&
    rowOrPayload.step_payload.length > 0
  ) {
    const buf = Buffer.isBuffer(rowOrPayload.step_payload)
      ? rowOrPayload.step_payload
      : Buffer.from(rowOrPayload.step_payload);
    const top = parseProtoMulti(buf);
    const f5 = getLastProtoField(top, 5);
    if (f5 instanceof Uint8Array) return summarizeToolMetadata(f5, status);
  }
  return '';
}

function extractScopeItemSummary(scopeBuf) {
  if (!(scopeBuf instanceof Uint8Array) || scopeBuf.length === 0) return '';
  const scope = parseProtoMulti(scopeBuf);
  // Field 11: Quoted conversation snippet (f1 = quoted text, f3 = "Quote")
  const f11 = getLastProtoField(scope, 11);
  if (f11 instanceof Uint8Array && f11.length > 0) {
    const quoteMsg = parseProtoMulti(f11);
    const qText = decodeUtf8IfPrintable(getLastProtoField(quoteMsg, 1));
    if (qText) {
      return `[引用：${compactHeadTail(qText, 220)}]`;
    }
  }
  // Field 1 / 2 / 3: File or directory scope item
  for (const fn of [1, 2, 3]) {
    const item = getLastProtoField(scope, fn);
    if (!(item instanceof Uint8Array) || item.length === 0) continue;
    const directStr = decodeUtf8IfPrintable(item);
    if (directStr && (directStr.includes('/') || directStr.includes('\\') || directStr.startsWith('file://'))) {
      const cleaned = directStr.replace(/^file:\/\//i, '');
      const base = path.basename(cleaned).slice(0, 64);
      if (base) return `@${base}`;
    }
    const sub = parseProtoMulti(item);
    const subStr = decodeUtf8IfPrintable(getLastProtoField(sub, 1)) || decodeUtf8IfPrintable(getLastProtoField(sub, 2));
    if (subStr && (subStr.includes('/') || subStr.includes('\\') || subStr.startsWith('file://'))) {
      const cleaned = subStr.replace(/^file:\/\//i, '');
      const base = path.basename(cleaned).slice(0, 64);
      if (base) return `@${base}`;
    }
  }
  return '';
}

function extractUserStepText(stepPayload) {
  if (!stepPayload || typeof stepPayload.length !== 'number' || stepPayload.length === 0) return '';
  const buf = Buffer.isBuffer(stepPayload) ? stepPayload : Buffer.from(stepPayload);
  const top = parseProtoMulti(buf);
  const f19 = getLastProtoField(top, 19);
  if (!(f19 instanceof Uint8Array) || f19.length === 0) return '';
  const userMsg = parseProtoMulti(f19);

  const directBuf = getLastProtoField(userMsg, 2);
  const directText = directBuf instanceof Uint8Array && directBuf.length > 0
    ? Buffer.from(directBuf).toString('utf8').trim()
    : '';

  // Field 3 is repeated TextOrScopeItem: f1 = text chunk, f2 = ContextScopeItem (e.g. @[Quote] or @file)
  const items = userMsg.get(3);
  let multipartText = '';
  if (Array.isArray(items) && items.length > 0) {
    const parts = [];
    for (const itemBuf of items) {
      if (!(itemBuf instanceof Uint8Array) || itemBuf.length === 0) continue;
      const inner = parseProtoMulti(itemBuf);
      const txtBuf = getLastProtoField(inner, 1);
      if (txtBuf instanceof Uint8Array && txtBuf.length > 0) {
        const chunk = Buffer.from(txtBuf).toString('utf8');
        if (chunk) parts.push(chunk);
        continue;
      }
      const scopeBuf = getLastProtoField(inner, 2);
      if (scopeBuf instanceof Uint8Array && scopeBuf.length > 0) {
        const scopeSummary = extractScopeItemSummary(scopeBuf);
        if (scopeSummary) parts.push(scopeSummary);
      }
    }
    multipartText = parts.join('').trim();
  }

  if (multipartText && (!directText || /@\[Quote\]/i.test(directText) || (directText.includes('@[') && multipartText.length > directText.length))) {
    return multipartText;
  }
  return directText || multipartText;
}

function extractAssistantStepText(stepPayload) {
  if (!stepPayload || typeof stepPayload.length !== 'number' || stepPayload.length === 0) return '';
  const buf = Buffer.isBuffer(stepPayload) ? stepPayload : Buffer.from(stepPayload);
  const top = parseProtoMulti(buf);
  const f20 = getLastProtoField(top, 20);
  if (!(f20 instanceof Uint8Array) || f20.length === 0) return '';
  const planner = parseProtoMulti(f20);
  // Field 8 = modifiedResponse (final displayed reply), Field 1 = response; skip Field 3 (thinking)
  const preferred = getLastProtoField(planner, 8);
  if (preferred instanceof Uint8Array && preferred.length > 0) {
    const txt = Buffer.from(preferred).toString('utf8').trim();
    if (txt) return txt;
  }
  const fallback = getLastProtoField(planner, 1);
  if (fallback instanceof Uint8Array && fallback.length > 0) {
    const txt = Buffer.from(fallback).toString('utf8').trim();
    if (txt) return txt;
  }
  return '';
}

function sanitizeErrorSummary(raw) {
  const s = String(raw || '').trim();
  if (!s || CANCEL_TEXT_RE.test(s)) return '';
  return s
    .replace(/[^\x20-\x7e\u4e00-\u9fff\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function extractErrorDetailsText(errorDetailsBuf) {
  if (!errorDetailsBuf || typeof errorDetailsBuf.length !== 'number' || errorDetailsBuf.length === 0) return '';
  const buf = Buffer.isBuffer(errorDetailsBuf) ? errorDetailsBuf : Buffer.from(errorDetailsBuf);
  const parsed = parseProtoMulti(buf);
  // Antigravity ErrorDetails protobuf stores short/full diagnostic message in field 2 and field 3
  for (const fn of [2, 3, 1]) {
    const fieldBuf = getLastProtoField(parsed, fn);
    const decoded = decodeUtf8IfPrintable(fieldBuf);
    if (decoded) {
      const clean = sanitizeErrorSummary(decoded);
      if (clean) return clean;
    }
  }
  // Fallback for plain UTF-8 error_details (e.g. older builds or test fixtures)
  const plain = decodeUtf8IfPrintable(buf);
  return plain ? sanitizeErrorSummary(plain) : '';
}

function extractToolHighlight(row, toolSummary) {
  if (!row || !toolSummary) return '';
  const statusFailed = Number(row.status) === 7;
  // 1) Explicit tool error_details (highest signal, zero payload bloat)
  const errFromDetails = extractErrorDetailsText(row.error_details);
  if (errFromDetails) {
    return `${toolSummary}: ${errFromDetails}`.slice(0, 240);
  }
  if (!row.step_payload || typeof row.step_payload.length !== 'number' || row.step_payload.length === 0) {
    return '';
  }
  const buf = Buffer.isBuffer(row.step_payload) ? row.step_payload : Buffer.from(row.step_payload);
  const top = parseProtoMulti(buf);
  const f140 = getLastProtoField(top, 140);
  if (!(f140 instanceof Uint8Array) || f140.length === 0) return '';
  const genTool = parseProtoMulti(f140);
  const f2 = getLastProtoField(genTool, 2);
  if (!(f2 instanceof Uint8Array) || f2.length === 0) return '';
  const resp = parseProtoMulti(f2);
  const outputText = decodeUtf8IfPrintable(getLastProtoField(resp, 1));

  // Detect RunCommand non-zero exit code from f6.f2 (RunCommand proto field 1) or output banner
  let exitCode = 0;
  const f6 = getLastProtoField(resp, 6);
  if (f6 instanceof Uint8Array && f6.length > 0) {
    const anyMsg = parseProtoMulti(f6);
    const typeUrl = decodeUtf8IfPrintable(getLastProtoField(anyMsg, 1));
    const valBuf = getLastProtoField(anyMsg, 2);
    if (typeUrl.includes('RunCommand') && valBuf instanceof Uint8Array && valBuf.length > 0) {
      const rc = parseProtoMulti(valBuf);
      const rcExit = getLastProtoField(rc, 1);
      if (typeof rcExit === 'number' && Number.isFinite(rcExit) && rcExit > 0) {
        exitCode = rcExit;
      }
    }
  }
  if (!exitCode && outputText) {
    const mExit = outputText.match(/Command exited with code\s+(\d+)/i);
    if (mExit && Number(mExit[1]) > 0) exitCode = Number(mExit[1]);
  }

  const isEditTool = /^(?:edit_file|write_file|replace_file_content|multi_replace_file_content)\b/i.test(toolSummary);
  if (isEditTool && outputText && !statusFailed) {
    const lines = outputText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^Created At:|^Completed At:/i.test(l));
    const diffLine = lines.find((l) => /\(\+\d+\/-\d+\s+lines?\)|Applied\s+\d+|Made\s+\d+|Wrote\s+/i.test(l)) || lines[0] || '';
    if (diffLine) {
      return `${toolSummary}: ${diffLine.replace(/\s+/g, ' ').slice(0, 160)}`.slice(0, 240);
    }
    return '';
  }

  if ((statusFailed || exitCode > 0) && outputText) {
    const cleanedLines = outputText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^Created At:|^Completed At:|^Command exited with code|^Command output:$/i.test(l));
    const tail = cleanedLines.slice(-6).join(' | ').replace(/\s+/g, ' ').trim();
    if (tail && !CANCEL_TEXT_RE.test(tail)) {
      const tag = exitCode > 0 ? `[exit ${exitCode}]` : '[failed]';
      const baseSummary = toolSummary.replace(/\[failed\]$/, '');
      return `${baseSummary}${tag}: ${tail.slice(-180)}`.slice(0, 240);
    }
  }
  return '';
}

function extractErrorStep17Summary(row) {
  if (!row) return '';
  const fromDetails = extractErrorDetailsText(row.error_details);
  if (fromDetails) return fromDetails;
  if (!row.step_payload || typeof row.step_payload.length !== 'number' || row.step_payload.length === 0) return '';
  const buf = Buffer.isBuffer(row.step_payload) ? row.step_payload : Buffer.from(row.step_payload);
  const top = parseProtoMulti(buf);
  // Antigravity ERROR_MESSAGE (step_type=17) stores ErrorMessage in field 24 -> f3 (ErrorProto) -> f2/f3/f1
  const f24 = getLastProtoField(top, 24);
  if (f24 instanceof Uint8Array && f24.length > 0) {
    const errMsg = parseProtoMulti(f24);
    const nested = getLastProtoField(errMsg, 3);
    if (nested instanceof Uint8Array && nested.length > 0) {
      const inner = parseProtoMulti(nested);
      for (const fn of [2, 3, 1]) {
        const decoded = decodeUtf8IfPrintable(getLastProtoField(inner, fn));
        if (decoded) {
          const clean = sanitizeErrorSummary(decoded);
          if (clean) return clean;
        }
      }
    }
    for (const fn of [2, 1]) {
      const decoded = decodeUtf8IfPrintable(getLastProtoField(errMsg, fn));
      if (decoded) {
        const clean = sanitizeErrorSummary(decoded);
        if (clean) return clean;
      }
    }
  }
  return '';
}

/**
 * Extract rich multi-turn conversation context + recent tool actions from an Antigravity SQLite DB.
 * Uses two-stage covering-index ID selection + strict byte budgets BEFORE materializing BLOBs
 * so giant tool/media payloads never block the daemon event loop.
 */
export function extractConversationContextFromDb(db, { maxRecentTurns = 3, maxTools = 6 } = {}) {
  if (!db || typeof db.prepare !== 'function') return null;
  const recentTurnCount = Math.max(1, Number(maxRecentTurns) || 3);
  const toolLimit = Math.max(1, Number(maxTools) || 6);

  let hasMetadataCol = false;
  try {
    const cols = db.prepare('PRAGMA table_info(steps)').all();
    hasMetadataCol = Array.isArray(cols) && cols.some((c) => c && c.name === 'metadata');
  } catch {}

  // Stage 1a: Locate recent user-turn boundaries & candidate dialogue/error step IDs without reading BLOBs.
  let userIdxs = [];
  const candidateIdxSet = new Set();
  const userBoundarySet = new Set();
  try {
    const uRows = db
      .prepare('SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT ?')
      .all(recentTurnCount + 2);
    if (Array.isArray(uRows)) {
      userIdxs = uRows.map((r) => Number(r.idx)).filter((n) => Number.isFinite(n));
    }
    for (const uid of userIdxs) {
      candidateIdxSet.add(uid);
      userBoundarySet.add(uid);
    }

    if (userIdxs.length > 0) {
      // Latest user turn's assistant replies
      const latestARows = db
        .prepare('SELECT idx FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx DESC LIMIT 12')
        .all(userIdxs[0]);
      for (const r of latestARows || []) candidateIdxSet.add(Number(r.idx));

      // Each prior user-turn segment's assistant replies (survives tool-heavy latest turns)
      const segStmt = db.prepare(
        'SELECT idx FROM steps WHERE step_type = 15 AND idx > ? AND idx < ? ORDER BY idx DESC LIMIT 6'
      );
      for (let i = 1; i < userIdxs.length; i++) {
        const segRows = segStmt.all(userIdxs[i], userIdxs[i - 1]);
        for (const r of segRows || []) candidateIdxSet.add(Number(r.idx));
      }

      if (userIdxs.length < recentTurnCount + 1) {
        const preRows = db
          .prepare('SELECT idx FROM steps WHERE step_type = 15 AND idx < ? ORDER BY idx DESC LIMIT 4')
          .all(userIdxs[userIdxs.length - 1]);
        for (const r of preRows || []) candidateIdxSet.add(Number(r.idx));
      }

      const windowStartIdx = userIdxs[userIdxs.length - 1];
      const errRows = db
        .prepare('SELECT idx FROM steps WHERE step_type = 17 AND idx >= ? ORDER BY idx DESC LIMIT 12')
        .all(windowStartIdx);
      for (const r of errRows || []) candidateIdxSet.add(Number(r.idx));
    } else {
      const aRows = db.prepare('SELECT idx FROM steps WHERE step_type = 15 ORDER BY idx DESC LIMIT 12').all();
      for (const r of aRows || []) candidateIdxSet.add(Number(r.idx));
      const errRows = db.prepare('SELECT idx FROM steps WHERE step_type = 17 ORDER BY idx DESC LIMIT 8').all();
      for (const r of errRows || []) candidateIdxSet.add(Number(r.idx));
    }
  } catch {
    return null;
  }

  const candidateIdxs = [...candidateIdxSet].filter((n) => Number.isFinite(n));
  if (candidateIdxs.length === 0) return null;

  // Stage 1b: Read ONLY byte lengths first and apply strict per-row & cumulative budgets (newest first).
  let metaRows;
  try {
    const placeholders = candidateIdxs.map(() => '?').join(',');
    metaRows = db
      .prepare(
        `SELECT idx, step_type, status, COALESCE(length(step_payload), 0) AS plen, COALESCE(length(error_details), 0) AS elen FROM steps WHERE idx IN (${placeholders}) ORDER BY idx DESC`
      )
      .all(...candidateIdxs);
  } catch {
    return null;
  }
  if (!Array.isArray(metaRows) || metaRows.length === 0) return null;

  const selectedDialogueIdxs = [];
  let dialogueBytesUsed = 0;
  for (const r of metaRows) {
    const st = Number(r.step_type);
    const status = Number(r.status);
    const plen = Number(r.plen) || 0;
    const elen = Number(r.elen) || 0;
    let cost = 0;
    if (st === 15 && status === 7) {
      // Failed planner step: ONLY read error_details, NEVER step_payload (prevents private thinking leakage)
      cost = elen;
    } else if (st === 17) {
      cost = elen + plen;
    } else {
      cost = plen;
    }
    if (cost > MAX_DIALOGUE_ROW_BYTES) continue;
    if (dialogueBytesUsed + cost > MAX_DIALOGUE_TOTAL_BYTES) continue;
    dialogueBytesUsed += cost;
    selectedDialogueIdxs.push(Number(r.idx));
  }

  // Stage 1c: Materialize ONLY budgeted dialogue/error rows (explicitly nulling failed planner step_payload).
  let loadedRows = [];
  if (selectedDialogueIdxs.length > 0) {
    try {
      const placeholders = selectedDialogueIdxs.map(() => '?').join(',');
      loadedRows = db
        .prepare(
          `SELECT idx, step_type, status, CASE WHEN step_type = 17 OR (step_type = 15 AND status = 7) THEN error_details END AS error_details, CASE WHEN step_type = 15 AND status = 7 THEN NULL ELSE step_payload END AS step_payload FROM steps WHERE idx IN (${placeholders}) ORDER BY idx ASC`
        )
        .all(...selectedDialogueIdxs);
    } catch {
      return null;
    }
  }

  // Merge any size-skipped user boundaries back into the ascending stream so turn boundaries are never lost.
  const loadedByIdx = new Map();
  for (const row of loadedRows) loadedByIdx.set(Number(row.idx), row);
  const mergedRows = [...loadedRows];
  for (const uid of userBoundarySet) {
    if (!loadedByIdx.has(uid)) {
      mergedRows.push({ idx: uid, step_type: 14, status: 3, error_details: null, step_payload: null });
    }
  }
  mergedRows.sort((a, b) => Number(a.idx) - Number(b.idx));

  const timeline = [];
  const errorEvents = [];

  for (const row of mergedRows) {
    const st = Number(row.step_type);
    const idx = Number(row.idx);
    if (st === 14) {
      // Always record a user turn boundary even if text is empty (e.g. image-only or oversized step)
      const text = extractUserStepText(row.step_payload);
      timeline.push({ role: 'user', text, idx });
    } else if (st === 15) {
      if (Number(row.status) === 7) {
        // Strictly decode error_details only; never read step_payload on a failed planner step
        const errTxt = extractErrorDetailsText(row.error_details);
        if (errTxt) errorEvents.push({ idx, text: errTxt });
      } else {
        const text = extractAssistantStepText(row.step_payload);
        if (text) {
          if (timeline.length > 0 && timeline[timeline.length - 1].role === 'assistant') {
            timeline[timeline.length - 1] = { role: 'assistant', text, idx };
          } else {
            timeline.push({ role: 'assistant', text, idx });
          }
        }
      }
    } else if (st === 17) {
      const errTxt = extractErrorStep17Summary(row);
      if (errTxt) errorEvents.push({ idx, text: errTxt });
    }
  }

  if (timeline.length === 0) return null;

  let lastAssistantIdx = -1;
  for (let i = timeline.length - 1; i >= 0; i--) {
    if (timeline[i].role === 'assistant' && timeline[i].text) {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx < 0) return null;

  const lastAssistantEntry = timeline[lastAssistantIdx];
  const lastAssistant = compactHeadTail(lastAssistantEntry.text, 3200, 0.25);

  let lastUserIdx = -1;
  for (let i = lastAssistantIdx - 1; i >= 0; i--) {
    if (timeline[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const lastUserEntry = lastUserIdx >= 0 ? timeline[lastUserIdx] : null;
  const lastUser = lastUserEntry && lastUserEntry.text ? compactHeadTail(lastUserEntry.text, 1200) : '';

  const activeTurnStartIdx = lastUserEntry ? lastUserEntry.idx : -1;
  let activeTurnEndIdx = Number.MAX_SAFE_INTEGER;
  for (let i = lastAssistantIdx + 1; i < timeline.length; i++) {
    if (timeline[i].role === 'user') {
      activeTurnEndIdx = timeline[i].idx;
      break;
    }
  }

  // Only keep an unrecovered error that happened AFTER the final successful assistant reply in this turn
  // (a subsequent successful assistant reply clears earlier failed planner/API errors).
  let tailError = '';
  for (let i = errorEvents.length - 1; i >= 0; i--) {
    const ev = errorEvents[i];
    if (ev.idx > lastAssistantEntry.idx && ev.idx < activeTurnEndIdx) {
      tailError = ev.text;
      break;
    }
  }

  const cutoff = lastUserIdx >= 0 ? lastUserIdx : lastAssistantIdx;
  const maxEntries = recentTurnCount * 2;
  const priorSlice = timeline
    .slice(0, cutoff)
    .filter((entry) => Boolean(entry && entry.text))
    .slice(-maxEntries);
  const recentTurns = priorSlice.map((entry) => ({
    role: entry.role,
    text: compactHeadTail(entry.text, entry.role === 'user' ? 420 : 520)
  }));

  // Stage 2: Bounded tool extraction strictly within the active turn window (prefers lightweight `metadata` column,
  // plus bounded `error_details` and <=32KB `step_payload` on up to 4 recent tools for stderr/diff highlights).
  const currentTurnTools = [];
  const toolHighlights = [];
  try {
    const toolMetaRows = hasMetadataCol
      ? db
          .prepare(
            'SELECT idx, status, COALESCE(length(metadata), 0) AS mlen, COALESCE(length(step_payload), 0) AS plen, COALESCE(length(error_details), 0) AS elen FROM steps WHERE idx > ? AND idx < ? AND step_type NOT IN (14, 15, 17, 23, 101) ORDER BY idx DESC LIMIT 24'
          )
          .all(activeTurnStartIdx, activeTurnEndIdx)
      : db
          .prepare(
            'SELECT idx, status, 0 AS mlen, COALESCE(length(step_payload), 0) AS plen, COALESCE(length(error_details), 0) AS elen FROM steps WHERE idx > ? AND idx < ? AND step_type NOT IN (14, 15, 17, 23, 101) ORDER BY idx DESC LIMIT 24'
          )
          .all(activeTurnStartIdx, activeTurnEndIdx);

    const selectedToolIdxs = [];
    const highlightPayloadIdxSet = new Set();
    let toolBytesUsed = 0;
    for (const r of toolMetaRows || []) {
      const idxNum = Number(r.idx);
      const mlen = Number(r.mlen) || 0;
      const plen = Number(r.plen) || 0;
      const elen = Number(r.elen) <= 8192 ? Number(r.elen) || 0 : 0;
      const useMeta = hasMetadataCol && mlen > 0 && mlen <= MAX_TOOL_ROW_BYTES;
      if (!useMeta && plen > MAX_TOOL_ROW_BYTES) continue;
      let wantHighlightPayload = false;
      let cost = (useMeta ? mlen : plen) + elen;
      if (
        useMeta &&
        highlightPayloadIdxSet.size < 4 &&
        plen > 0 &&
        plen <= MAX_TOOL_HIGHLIGHT_PAYLOAD_BYTES &&
        toolBytesUsed + cost + plen <= MAX_TOOL_TOTAL_BYTES
      ) {
        wantHighlightPayload = true;
        cost += plen;
      }
      if (cost <= 0 || cost > MAX_TOOL_ROW_BYTES + MAX_TOOL_HIGHLIGHT_PAYLOAD_BYTES + 8192) continue;
      if (toolBytesUsed + cost > MAX_TOOL_TOTAL_BYTES) continue;
      toolBytesUsed += cost;
      selectedToolIdxs.push(idxNum);
      if (wantHighlightPayload) highlightPayloadIdxSet.add(idxNum);
    }

    if (selectedToolIdxs.length > 0) {
      const placeholders = selectedToolIdxs.map(() => '?').join(',');
      const hlCond =
        highlightPayloadIdxSet.size > 0
          ? `idx IN (${[...highlightPayloadIdxSet].join(',')})`
          : '0';
      const toolSql = hasMetadataCol
        ? `SELECT idx, status, CASE WHEN COALESCE(length(error_details), 0) <= 8192 THEN error_details ELSE NULL END AS error_details, CASE WHEN COALESCE(length(metadata), 0) > 0 AND length(metadata) <= ${MAX_TOOL_ROW_BYTES} THEN metadata ELSE NULL END AS metadata, CASE WHEN (${hlCond} OR COALESCE(length(metadata), 0) = 0 OR length(metadata) > ${MAX_TOOL_ROW_BYTES}) AND COALESCE(length(step_payload), 0) <= ${MAX_TOOL_ROW_BYTES} THEN step_payload ELSE NULL END AS step_payload FROM steps WHERE idx IN (${placeholders}) ORDER BY idx ASC`
        : `SELECT idx, status, CASE WHEN COALESCE(length(error_details), 0) <= 8192 THEN error_details ELSE NULL END AS error_details, NULL AS metadata, step_payload FROM steps WHERE idx IN (${placeholders}) ORDER BY idx ASC`;
      const toolRows = db.prepare(toolSql).all(...selectedToolIdxs);
      for (const tr of toolRows || []) {
        const summary = summarizeToolStep(tr);
        if (summary) {
          if (currentTurnTools[currentTurnTools.length - 1] !== summary) {
            currentTurnTools.push(summary);
          }
          const hl = extractToolHighlight(tr, summary);
          if (hl && toolHighlights[toolHighlights.length - 1] !== hl) {
            toolHighlights.push(hl);
          }
        }
      }
    }
  } catch {}

  const recentTools = currentTurnTools.slice(-toolLimit);
  const recentToolHighlights = toolHighlights.slice(-3);

  return {
    recentTurns,
    lastUser,
    lastAssistant,
    lastAssistantStepIdx: lastAssistantEntry.idx,
    recentTools,
    toolHighlights: recentToolHighlights,
    tailError
  };
}

function getConversationDbSig(cascadeId, conversationsDir) {
  if (!cascadeId || !SAFE_CONVERSATION_ID_RE.test(cascadeId) || !conversationsDir) return null;
  try {
    const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walSig = wst ? `${wst.mtimeMs}:${wst.size}` : '0:0';
    return `${st.mtimeMs}:${st.size}|${walSig}`;
  } catch {
    return null;
  }
}

export const PROMPT_SUGGEST_SYSTEM_INSTRUCTION = [
  '你是一个无状态的聊天输入框「下一句用户消息预测器」（对齐 Codex Composer Predictions 体验）。',
  '本工作进程会按顺序接收来自完全不同项目、完全不同独立会话的预测请求，每条用户消息都只包含一个独立的 <independent_dialogue_snapshot> 对话快照。',
  '请站在当前快照中「用户」的真实视角，完整预测用户下一步最可能直接发出的那一条具体、可直接发送的消息。',
  '',
  '核心判断优先级（按顺序）：',
  '1. 【回应明确提议或待确认方案】如果助手在回复末尾提出了具体方案、可选方向、待决问题或下一步计划，直接站在用户视角做出明确拍板，并自然带出关键要求、边界约束或顺带的验证动作（而不是只回干巴巴的半句话）。',
  '2. 【推进未闭环工程/分析步骤】结合 <recent_turns> 多轮目标与 <recent_tools> 本轮工具操作，若代码刚改完未测、刚测完未提交/部署、刚分析完根因未动手改、或刚整理完要点待输出成稿，预测用户紧接着最可能下达的完整执行指令。',
  '3. 【针对报错或阻塞排障】若出现明确报错或工具失败，预测用户最直接的排查、定位或修复指令，可顺带写出具体的复现或回归验证要求。',
  '4. 【高度克制（宁缺毋滥）】如果当前快照中的对话已经彻底闭环、助手已完全交付且无明显后续意图，直接输出 {"suggestion":null,"confidence":0.2} 或 NONE（严禁借用之前轮次的上下文硬编，严禁编造「谢谢」「好的」「继续优化一下」「帮我检查一下」等空泛客套或万能水话）。',
  '',
  '严格遵守以下硬性规则：',
  '1. 【严格跨会话隔离】每条用户消息都是彼此完全隔离的独立快照。你必须彻底忽略本工作进程中之前所有轮次的对话内容、项目背景、文件路径、任务和预测结果，严禁将之前任何会话的内容带入当前预测。',
  '2. 【长度与详略自适应（禁止人为压短，也禁止凑字数）】观察 <recent_turns> 中用户历史消息的表达风格、详细程度与当前任务复杂度：',
  '   - 如果下一步只是简单确认或用户一贯极简，可给 6~25 字的干脆短句；',
  '   - 如果上下文涉及多点需求、具体修改细节、参数/文件/验收要求，或用户平时习惯写完整长句/分点指令，请直接写出完整、充实、按 Tab 就能直接发送的长补全（常见 30~160 个中文字符或 15~70 个英文词，最多 2~4 句，必要时可用 \\n 分 2~3 条要点，让用户无需再手动补全后半句）。',
  '3. 【还原用户口吻】完全匹配当前快照用户的语言（中文/英文/中英混用）、简称习惯与语气；必须使用用户口吻，绝不用助手口吻。',
  '4. 【输出格式】仅输出一行合法 JSON（suggestion 最长 420 个字符、最多 6 行；不要 Markdown 代码块、不要多余解释；如需换行请在字符串内使用 \\n）：{"suggestion":"预测的用户下一条完整消息","confidence":0.85}；若无高把握下一步（confidence < 0.6），输出 {"suggestion":null,"confidence":0.2} 或 NONE。',
  '5. 【零工具调用】绝对不要调用任何工具，直接输出文本。'
].join('\n');

function escapeSnapshotTagContent(text) {
  return String(text || '')
    .replace(
      /<(\/?)(independent_dialogue_snapshot|recent_turns|recent_tools|tool_highlights|tail_error)(?=[\s>/]|$)/gi,
      (_, slash, tag) => `<${slash}${tag.toLowerCase()}_escaped`
    )
    .trim();
}

export function buildPromptSuggestionPrompt({
  conversationId = '',
  turnSeq = 0,
  lastUser = '',
  lastAssistant = '',
  recentTurns = [],
  recentTools = [],
  toolHighlights = [],
  tailError = ''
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
  const safeUser = escapeSnapshotTagContent(lastUser);
  const safeAssistant = escapeSnapshotTagContent(lastAssistant);

  const historyLines = [];
  if (Array.isArray(recentTurns) && recentTurns.length > 0) {
    for (const item of recentTurns.slice(-6)) {
      if (!item || typeof item.text !== 'string') continue;
      const t = escapeSnapshotTagContent(item.text);
      if (!t) continue;
      const prefix = item.role === 'user' ? '用户：' : '助手：';
      historyLines.push(`${prefix}${t}`);
    }
  }

  const toolsLine =
    Array.isArray(recentTools) && recentTools.length > 0
      ? recentTools
          .map((t) => escapeSnapshotTagContent(t))
          .filter(Boolean)
          .slice(-6)
          .join(', ')
      : '';

  const highlightLines =
    Array.isArray(toolHighlights) && toolHighlights.length > 0
      ? toolHighlights
          .map((t) => escapeSnapshotTagContent(t))
          .filter(Boolean)
          .slice(-3)
      : [];

  const safeError = escapeSnapshotTagContent(tailError);

  return [
    '[新独立会话快照：彻底忽略本工作进程之前的所有历史轮次、项目与预测，严禁跨会话复用任何信息；仅依据下方快照预测，若当前快照已结束或无明确下一步，直接输出 {"suggestion":null,"confidence":0.2} 或 NONE]',
    openTag,
    historyLines.length > 0 ? `<recent_turns>\n${historyLines.join('\n')}\n</recent_turns>` : '',
    safeUser ? `用户：${safeUser}` : '',
    toolsLine ? `<recent_tools>${toolsLine}</recent_tools>` : '',
    highlightLines.length > 0 ? `<tool_highlights>\n${highlightLines.join('\n')}\n</tool_highlights>` : '',
    `助手：${safeAssistant}`,
    safeError ? `<tail_error>${safeError}</tail_error>` : '',
    '</independent_dialogue_snapshot>',
    '仅基于上方 <independent_dialogue_snapshot> 输出一行合法 JSON（{"suggestion": string|null, "confidence": 0..1}；长度与详略请贴合当前用户习惯与任务需要，可写完整多句或用 \\n 分点；若无高把握下一步请输出 {"suggestion":null,"confidence":0.2} 或 NONE）：'
  ]
    .filter(Boolean)
    .join('\n');
}

const GENERIC_PLEASANTRY_RE =
  /^(?:谢谢(?:你|啦|了)?|非常感谢|多谢|好的(?:谢谢|没问题|收到)?|好滴|收到|明白(?:了)?|知道(?:了)?|太棒了|辛苦(?:了)?|不错|可以的|ok(?:ay)?|thanks?(?:\s+a\s+lot|\s+you)?|thank\s+you(?:\s+so\s+much)?|got\s+it|sounds\s+good|great|awesome|perfect|cool|nice)[.!。！~～]*$/i;

const ASSISTANT_VOICE_RE =
  /^(?:请问(?:还有什么|需要我)|如果你需要|我可以帮你|还有什么可以帮|需要我帮你|let\s+me\s+know\s+if|would\s+you\s+like\s+me\s+to|how\s+can\s+i\s+help|i\s+can\s+help\s+you|here\s+is\s+(?:the|a|your))/i;

function stripMatchingOuterQuotes(text) {
  let s = String(text || '').trim();
  const pairs = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['‘', '’'],
    ['`', '`']
  ];
  let changed = true;
  while (changed && s.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (s.startsWith(open) && s.endsWith(close)) {
        const inner = s.slice(open.length, s.length - close.length).trim();
        if (inner) {
          s = inner;
          changed = true;
          break;
        }
      }
    }
  }
  return s;
}

function sanitizeSuggestionCandidate(rawText, { fromJson = false } = {}) {
  let text = '';
  if (fromJson) {
    // Preserve intentional multi-line / numbered prompts inside validated JSON strings (Codex-style long completions).
    const lines = String(rawText || '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((s) => s.replace(/[ \t]+$/g, ''));
    while (lines.length > 0 && !lines[0].trim()) lines.shift();
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
    if (!lines.length || lines.length > 6) return '';
    text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  } else {
    text =
      String(rawText || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || '';
  }
  if (!text) return '';
  text = text.replace(/^(?:用户|User|Suggestion|预测|下一句)\s*[:：]\s*/i, '').trim();
  if (!fromJson) {
    text = text.replace(/^[⟫>:\-\s]+/, '').trim();
  }
  text = stripMatchingOuterQuotes(text);
  const maxLen = fromJson ? 420 : 320;
  if (
    !text ||
    /^none$/i.test(text) ||
    /^null$/i.test(text) ||
    /^无$/i.test(text) ||
    text.length < 2 ||
    text.length > maxLen ||
    GENERIC_PLEASANTRY_RE.test(text) ||
    ASSISTANT_VOICE_RE.test(text)
  ) {
    return '';
  }
  return text;
}

function parseConfidenceField(rawVal) {
  if (rawVal === undefined || rawVal === null || rawVal === '') {
    return { valid: true, value: null };
  }
  let num = NaN;
  if (typeof rawVal === 'number') {
    num = rawVal;
  } else if (typeof rawVal === 'string') {
    const trimmed = rawVal.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      num = Number(trimmed);
    }
  }
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    return { valid: false, value: null };
  }
  return { valid: true, value: num > 1 ? num / 100 : num };
}

function tryParseJsonSuggestion(rawStr) {
  const s = String(rawStr || '').trim();
  if (!s) return null;
  const candidates = [s];
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) candidates.push(fenced[1].trim());
  const firstBrace = s.indexOf('{');
  const lastBrace = s.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(s.slice(firstBrace, lastBrace + 1));
  }
  for (const cand of candidates) {
    if (!cand.startsWith('{') || !cand.endsWith('}')) continue;
    try {
      const obj = JSON.parse(cand);
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && Object.prototype.hasOwnProperty.call(obj, 'suggestion')) {
        return obj;
      }
    } catch {}
  }
  return null;
}

export function parsePromptSuggestionResponse(raw, { minConfidence = DEFAULT_MIN_CONFIDENCE } = {}) {
  if (!raw) return { suggestion: '', confidence: null, abstained: true };
  const trimmed = String(raw).trim();
  if (!trimmed) return { suggestion: '', confidence: null, abstained: true };

  const jsonObj = tryParseJsonSuggestion(trimmed);
  if (jsonObj) {
    const rawConfVal =
      jsonObj.confidence !== undefined
        ? jsonObj.confidence
        : jsonObj.confidence_score !== undefined
        ? jsonObj.confidence_score
        : undefined;
    const parsedConf = parseConfidenceField(rawConfVal);
    if (!parsedConf.valid) {
      return { suggestion: '', confidence: null, abstained: true };
    }
    const conf = parsedConf.value;
    if (jsonObj.suggestion === null || jsonObj.suggestion === undefined || typeof jsonObj.suggestion !== 'string') {
      return { suggestion: '', confidence: conf, abstained: true };
    }
    if (conf === null || conf < minConfidence) {
      return { suggestion: '', confidence: conf, abstained: true };
    }
    const cleaned = sanitizeSuggestionCandidate(jsonObj.suggestion, { fromJson: true });
    return { suggestion: cleaned, confidence: conf, abstained: !cleaned };
  }

  // Reject malformed or truncated structured JSON outputs instead of leaking raw JSON syntax as ghost text.
  if (/^\{/.test(trimmed) || /^```(?:json)?\s*\{/i.test(trimmed) || /^```json\b/i.test(trimmed)) {
    return { suggestion: '', confidence: null, abstained: true };
  }

  const withoutFences = trimmed.replace(/```[\s\S]*?```/g, '');
  if (withoutFences.length > 420 || withoutFences.split(/\r?\n/).length > 6) {
    return { suggestion: '', confidence: null, abstained: true };
  }
  const cleaned = sanitizeSuggestionCandidate(withoutFences, { fromJson: false });
  return { suggestion: cleaned, confidence: null, abstained: !cleaned };
}

export function cleanPromptSuggestionText(raw, opts = {}) {
  return parsePromptSuggestionResponse(raw, opts).suggestion;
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

export function cleanAgyConversation(
  bin,
  conversationId,
  {
    platform = process.platform,
    spawnImpl = spawn,
    processKillImpl = null,
    winTreeKillImpl = null,
    timeoutMs = CLEAN_CONVERSATION_TIMEOUT_MS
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
  const spawnOpts = {
    cwd: os.tmpdir(),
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
    cleaner = spawnImpl(bin, args, spawnOpts);
  } catch {
    return false;
  }
  if (!cleaner) return false;
  if (typeof cleaner.on === 'function') {
    cleaner.on('error', () => {});
  }
  if (typeof cleaner.unref === 'function') {
    cleaner.unref();
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    const killTimer = setTimeout(() => {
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
    if (typeof cleaner.once === 'function') {
      const clearTimer = () => clearTimeout(killTimer);
      cleaner.once('exit', clearTimer);
      cleaner.once('close', clearTimer);
    }
  }
  return true;
}

function extractExplicitEffortFromModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase().match(/-(low|medium|high|xhigh|max)$/);
  return m ? m[1] : '';
}

/**
 * Safely reclaim orphaned `agy` CLI conversation DBs created by previous prompt-suggest workers.
 * Reads ONLY the first user step of each `.db` in `conversationsDir` and deletes ONLY conversations
 * whose prompt header matches `ORPHAN_WORKER_HEADER_RE` and are not in `keepIds`.
 */
export async function cleanOrphanedPromptSuggestDbs({
  conversationsDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations'),
  platform = process.platform,
  agyBin = '',
  execFileImpl = execFileAsync,
  getDatabaseSync = null,
  keepIds = new Set(),
  minAgeMs = 60 * 1000,
  now = Date.now
} = {}) {
  const DatabaseSync = typeof getDatabaseSync === 'function' ? getDatabaseSync() : null;
  if (!DatabaseSync || !agyBin || !conversationsDir) return { scanned: 0, deleted: 0 };
  let entries;
  try {
    entries = await fs.promises.readdir(conversationsDir);
  } catch {
    return { scanned: 0, deleted: 0 };
  }

  const curNow = now();
  const matchedIds = [];
  let scanned = 0;

  for (const name of entries) {
    if (!name.endsWith('.db')) continue;
    const cid = name.slice(0, -3);
    if (!SAFE_CONVERSATION_ID_RE.test(cid) || (keepIds && keepIds.has(cid))) continue;
    const fullPath = path.join(conversationsDir, name);
    try {
      const st = await fs.promises.lstat(fullPath);
      if (!st?.isFile()) continue;
      const wal = fs.statSync(fullPath + '-wal', { throwIfNoEntry: false });
      if (curNow - Math.max(st.mtimeMs, wal?.mtimeMs || 0) < minAgeMs) continue;
    } catch {
      continue;
    }
    scanned += 1;
    let db = null;
    try {
      db = new DatabaseSync(fullPath, { readOnly: true, timeout: 80 });
      const firstUser = db
        .prepare('SELECT CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 1')
        .get(MAX_DIALOGUE_ROW_BYTES);
      if (firstUser && firstUser.step_payload) {
        const text = extractUserStepText(firstUser.step_payload);
        if (text && ORPHAN_WORKER_HEADER_RE.test(text)) {
          matchedIds.push(cid);
        }
      }
    } catch {
      // Ignore locked or malformed DBs
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  if (matchedIds.length === 0) return { scanned, deleted: 0 };

  const isWin = platform === 'win32';
  const extraPath = isWin
    ? ''
    : `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:`;
  const useShell = isWin && /\.(cmd|bat)$/i.test(agyBin);
  let deleted = 0;
  const CHUNK_SIZE = 40;
  for (let i = 0; i < matchedIds.length; i += CHUNK_SIZE) {
    const chunk = matchedIds.slice(i, i + CHUNK_SIZE);
    try {
      await execFileImpl(agyBin, ['conversations', 'clean', '--yes', ...chunk], {
        cwd: os.tmpdir(),
        timeout: 15000,
        maxBuffer: 512 * 1024,
        shell: useShell,
        windowsHide: true,
        env: {
          ...process.env,
          PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
        }
      });
      deleted += chunk.length;
    } catch {}
  }
  return { scanned, deleted };
}

export function createPromptSuggestionEngine({
  getConfig,
  getDatabaseSync = null,
  fetchImpl = globalThis.fetch,
  runOnce = false,
  platform = process.platform,
  tmpDir = os.tmpdir(),
  resolveBin = resolveAgyCliBinary,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
  processKillImpl = null,
  winTreeKillImpl = null,
  cleanConversationImpl = null,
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
  let ready = false;
  let warmed = false;
  let turns = 0;
  let lastError = '';
  let errorCode = '';
  let blockedModel = '';
  let consecutiveFailures = 0;
  let transientStartupRetries = 0;
  let nextRetryAt = 0;
  let endpointTurns = 0;
  const endpointAbortByScope = new Map();
  let activeEndpointConfig = '';
  let requestSeq = 0;
  let pending = null;
  let starting = false;
  let pendingStart = false;
  let pendingStartDelayMs = null;
  let restartTimer = null;
  let idleTimer = null;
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

  const contextCache = new Map();

  function setContextCache(key, value) {
    if (contextCache.has(key)) contextCache.delete(key);
    contextCache.set(key, value);
    if (contextCache.size > CONTEXT_CACHE_LIMIT) {
      const oldest = contextCache.keys().next().value;
      if (oldest !== undefined) contextCache.delete(oldest);
    }
  }

  function readDbContext(conversationId, conversationsDir) {
    if (!conversationId || !conversationsDir || !SAFE_CONVERSATION_ID_RE.test(conversationId)) return null;
    const DatabaseSync = typeof getDatabaseSync === 'function' ? getDatabaseSync() : null;
    if (!DatabaseSync) return null;
    const sig = getConversationDbSig(conversationId, conversationsDir);
    if (!sig) return null;
    const key = `${conversationsDir}/${conversationId}`;
    const cached = contextCache.get(key);
    if (cached && cached.sig === sig) return cached.data;

    let db = null;
    try {
      const dbPath = path.join(conversationsDir, `${conversationId}.db`);
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 150 });
      // Keep size selection and BLOB materialization on the same WAL snapshot.
      db.exec('BEGIN');
      const data = extractConversationContextFromDb(db);
      db.exec('COMMIT');
      setContextCache(key, { sig, data });
      return data;
    } catch {
      return cached ? cached.data : null;
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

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

  function getCustomEndpoint() {
    const raw = getConfig?.()?.promptSuggestionEndpoint;
    const endpoint = raw?.enabled === true ? normalizePromptSuggestionEndpoint(raw) : null;
    const signature = endpoint ? JSON.stringify(endpoint) : '';
    if (signature !== activeEndpointConfig) {
      for (const controller of endpointAbortByScope.values()) controller.abort();
      endpointAbortByScope.clear();
      activeEndpointConfig = signature;
    }
    return endpoint;
  }

  function retireWorkerForEndpoint() {
    if (proc || pendingStart || restartTimer) stop();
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

  function getTargetModel() {
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    const m = cfg && typeof cfg.promptSuggestionModel === 'string' ? cfg.promptSuggestionModel.trim() : '';
    return m && !m.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(m) ? m : DEFAULT_PROMPT_SUGGESTION_MODEL;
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
        Promise.resolve(cleanConversationImpl(cid, { bin, args })).catch(() => {});
      } catch {}
      return;
    }
    // Never shell out to real `agy` when a test injected a mock spawnImpl without cleanConversationImpl.
    if (spawnImpl !== spawn || !bin) return;
    cleanAgyConversation(bin, cid, {
      platform,
      processKillImpl,
      winTreeKillImpl,
      timeoutMs: cleanConversationTimeoutMs
    });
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
    for (const controller of endpointAbortByScope.values()) controller.abort();
    endpointAbortByScope.clear();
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
    const warmupPrompt = `${PROMPT_SUGGEST_SYSTEM_INSTRUCTION}\n\n收到以上规则请只回复：OK`;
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
    while (queue.length && queue[0].targetModel === runModel && cache.has(queue[0].cacheKey)) {
      const hitKey = queue[0].cacheKey;
      const hit = queue.shift();
      hit.resolve({ completed: true, text: cache.get(hitKey), model: runModel, fromCache: true });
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
    if (!isEnabled() || getCustomEndpoint()) return false;
    const model = getTargetModel();
    if (resetError || refreshBin || (blockedModel && blockedModel !== model)) {
      clearWorkerError();
    }
    if (restartTimer) {
      if (!resetError && !refreshBin && activeModel === model) {
        return true;
      }
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (proc && !proc.killed && proc.exitCode === null) {
      if (activeModel === model) return true;
      // Model changed: retire old worker and wait for exit before spawning the replacement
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
        cwd: os.tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: useShell,
        windowsHide: true,
        env: {
          ...process.env,
          PATH: extraPath ? `${extraPath}${process.env.PATH || ''}` : process.env.PATH
        }
      };
      if (!isWin) spawnOpts.detached = true;
      child = spawnImpl(bin, spawnArgs, spawnOpts);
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
      childBuf += chunk.toString('utf8');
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
            // Only the terminal result confirms success. A DONE delta can still precede an error.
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
              cur.resolve({ completed: !hasErr, text: hasErr ? '' : raw, model: cur.model || activeModel });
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
    if (getCustomEndpoint()) {
      retireWorkerForEndpoint();
      return false;
    }
    const ok = ensureStarted();
    if (ok && warmed && !pending) {
      resetIdleTimer();
    }
    return ok;
  }

  function syncState({ refreshBin = false, resetError = false, eagerStart } = {}) {
    if (!isEnabled()) {
      clearWorkerError();
      stop();
      return;
    }
    if (getCustomEndpoint()) {
      retireWorkerForEndpoint();
      return;
    }
    const model = getTargetModel();
    if (resetError || refreshBin || (blockedModel && blockedModel !== model)) {
      clearWorkerError();
    }
    const wantEager = eagerStart === undefined ? Boolean(resetError) : Boolean(eagerStart);
    if (proc && !proc.killed && proc.exitCode === null) {
      if (activeModel !== model) {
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
    if (restartTimer && activeModel && activeModel !== model) {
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

  function extractChatCompletionText(payload) {
    const msg = payload && payload.choices && payload.choices[0] && payload.choices[0].message;
    if (!msg) return '';
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
        .join('');
    }
    return '';
  }

  async function callCustomEndpoint(endpoint, scopeKey, promptText) {
    if (typeof fetchImpl !== 'function') {
      return { completed: false, text: '' };
    }
    const ctrl = new AbortController();
    endpointAbortByScope.set(scopeKey, ctrl);
    const timeout = setTimeout(() => ctrl.abort(), endpoint.timeoutMs);
    if (typeof timeout.unref === 'function') timeout.unref();

    const url = new URL(endpoint.baseUrl);
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = basePath.endsWith('/chat/completions') ? basePath : basePath + '/chat/completions';
    const headers = { 'Content-Type': 'application/json' };
    if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;
    const baseBody = {
      model: endpoint.model,
      messages: [
        { role: 'system', content: PROMPT_SUGGEST_SYSTEM_INSTRUCTION },
        { role: 'user', content: promptText }
      ],
      temperature: 0.2,
      max_tokens: 768
    };
    const enhancedBody = {
      ...baseBody,
      response_format: { type: 'json_object' },
      ...(endpoint.disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {})
    };

    try {
      let res = await fetchImpl(url.href, {
        method: 'POST',
        headers,
        body: JSON.stringify(enhancedBody),
        signal: ctrl.signal
      });
      if (res && res.status === 400 && !ctrl.signal.aborted) {
        // Retry once with standard minimal OpenAI payload in case server rejects chat_template_kwargs/response_format.
        res = await fetchImpl(url.href, {
          method: 'POST',
          headers,
          body: JSON.stringify(baseBody),
          signal: ctrl.signal
        });
      }
      if (!res || !res.ok) {
        return { completed: false, text: '' };
      }
      const data = await res.json();
      const text = extractChatCompletionText(data).trim();
      if (ctrl.signal.aborted) return { completed: false, text: '' };
      endpointTurns += 1;
      return { completed: true, text };
    } catch {
      return { completed: false, text: '' };
    } finally {
      clearTimeout(timeout);
      if (endpointAbortByScope.get(scopeKey) === ctrl) {
        endpointAbortByScope.delete(scopeKey);
      }
    }
  }

  function normalizeForTurnMatch(raw) {
    return String(raw || '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/[`*_~>]/g, '')
      .replace(/\s+/g, '')
      .toLowerCase();
  }

  function matchDbAndDomTurns(domAssistant, domUser, dbAssistant, dbUser) {
    const nDomA = normalizeForTurnMatch(domAssistant);
    const nDbA = normalizeForTurnMatch(dbAssistant);
    if (!nDomA || !nDbA) return { matched: false, userMatches: false };

    const aLen = Math.min(40, nDomA.length, nDbA.length);
    const aMatched =
      nDbA.includes(nDomA.slice(-aLen)) ||
      nDomA.includes(nDbA.slice(-aLen));
    if (!aMatched) return { matched: false, userMatches: false };

    const nDomU = normalizeForTurnMatch(domUser);
    const nDbU = normalizeForTurnMatch(dbUser);
    let userMatches = false;
    if (!nDomU && !nDbU) {
      userMatches = true;
    } else if (nDomU && nDbU) {
      if (/@\[Quote\]/i.test(String(domUser || ''))) {
        const domUserTail = normalizeForTurnMatch(String(domUser || '').replace(/@\[Quote\]/gi, ''));
        userMatches = !domUserTail || nDbU.endsWith(domUserTail) || nDbU.includes(domUserTail);
      } else {
        const uLen = Math.min(30, nDomU.length, nDbU.length);
        userMatches =
          Math.min(nDomU.length, nDbU.length) < 12
            ? nDomU === nDbU
            : nDbU.includes(nDomU.slice(-uLen)) || nDomU.includes(nDbU.slice(-uLen));
      }
    }

    // Short assistant replies like "Done" or "OK" are ambiguous across turns — require the user side to match too.
    if (Math.min(nDomA.length, nDbA.length) < 24) {
      return { matched: nDomA === nDbA && userMatches, userMatches };
    }
    return { matched: !nDomU || !nDbU || userMatches, userMatches };
  }

  async function suggestWithMeta({
    fingerprint = '',
    conversationId = '',
    scopeId = '',
    conversationsDir = '',
    trigger = 'catch_up',
    lastUser = '',
    lastAssistant = '',
    recentTurns = [],
    recentTools = [],
    toolHighlights = [],
    tailError = ''
  } = {}) {
    if (!isEnabled() || !lastAssistant) {
      return { completed: false, suggestion: '' };
    }
    const customEndpoint = getCustomEndpoint();
    if (customEndpoint) {
      retireWorkerForEndpoint();
      if (!customEndpoint.baseUrl || !customEndpoint.model) return { completed: false, suggestion: '' };
    }
    const targetModel = customEndpoint ? customEndpoint.model : getTargetModel();
    const backendTag = customEndpoint
      ? `ep:${customEndpoint.baseUrl}|${customEndpoint.model}`
      : `agy:${targetModel}`;
    const effectiveScope = String(scopeId || conversationId || '').trim();
    const endpointScope = JSON.stringify([conversationsDir, effectiveScope]);
    if (customEndpoint) endpointAbortByScope.get(endpointScope)?.abort();

    // Enrich with full multi-turn + tool-action + stderr/diff highlights from local Antigravity SQLite DB when available.
    const dbCtx = readDbContext(conversationId, conversationsDir);
    let effectiveRecentTurns = Array.isArray(recentTurns) ? recentTurns : [];
    let effectiveRecentTools = Array.isArray(recentTools) ? recentTools : [];
    let effectiveToolHighlights = Array.isArray(toolHighlights) ? toolHighlights : [];
    let effectiveTailError = String(tailError || '');
    let effectiveLastUser = compactHeadTail(lastUser, 1200);
    let effectiveLastAssistant = compactHeadTail(lastAssistant, 3200);
    let matchedDbStepIdx = -1;

    if (dbCtx) {
      // Check whether SQLite already flushed the live DOM turn (Markdown-normalized), or if DOM is 1 turn ahead of WAL.
      const match = matchDbAndDomTurns(effectiveLastAssistant, effectiveLastUser, dbCtx.lastAssistant, dbCtx.lastUser);
      if (match.matched) {
        if (Number.isFinite(dbCtx.lastAssistantStepIdx)) {
          matchedDbStepIdx = dbCtx.lastAssistantStepIdx;
        }
        if (dbCtx.recentTurns && dbCtx.recentTurns.length > 0) {
          effectiveRecentTurns = dbCtx.recentTurns;
        }
        if (dbCtx.recentTools && dbCtx.recentTools.length > 0) {
          effectiveRecentTools = dbCtx.recentTools;
        }
        if (dbCtx.toolHighlights && dbCtx.toolHighlights.length > 0) {
          effectiveToolHighlights = dbCtx.toolHighlights;
        }
        if (!effectiveTailError && dbCtx.tailError) {
          effectiveTailError = dbCtx.tailError;
        }
        if (dbCtx.lastAssistant.length > effectiveLastAssistant.length) {
          effectiveLastAssistant = dbCtx.lastAssistant;
        }
        if (
          dbCtx.lastUser &&
          (!effectiveLastUser ||
            /@\[Quote\]/i.test(effectiveLastUser) ||
            (match.userMatches && dbCtx.lastUser.length > effectiveLastUser.length))
        ) {
          effectiveLastUser = dbCtx.lastUser;
        }
      } else {
        // DOM is ahead of SQLite WAL (or ambiguous short reply): use DB history as prior turns without attaching stale tools/errors.
        const combinedPrior = Array.isArray(dbCtx.recentTurns) ? [...dbCtx.recentTurns] : [];
        if (dbCtx.lastUser) {
          combinedPrior.push({ role: 'user', text: compactHeadTail(dbCtx.lastUser, 420) });
        }
        if (dbCtx.lastAssistant) {
          combinedPrior.push({ role: 'assistant', text: compactHeadTail(dbCtx.lastAssistant, 520) });
        }
        if (combinedPrior.length > 0) {
          effectiveRecentTurns = combinedPrior.slice(-6);
        }
      }
    }

    // Build a semantic cache key immune to background `-wal` mtime jitter and DOM virtual-scroll ordinal shifts.
    const semanticInputs = [
      conversationsDir, effectiveScope || fingerprint, matchedDbStepIdx,
      normalizeForTurnMatch(effectiveLastUser), normalizeForTurnMatch(effectiveLastAssistant),
      effectiveTailError, effectiveRecentTools, effectiveToolHighlights,
      matchedDbStepIdx < 0 ? effectiveRecentTurns : null
    ];
    const semHash = crypto.createHash('sha256').update(JSON.stringify(semanticInputs)).digest('hex');
    const cacheKey = (effectiveScope || fingerprint) ? `sem:${backendTag}|${semHash}` : '';
    if (cacheKey && cache.has(cacheKey)) {
      return { completed: true, suggestion: cache.get(cacheKey) };
    }

    requestSeq += 1;
    const normTrigger = trigger === 'live' ? 'live' : 'catch_up';
    const promptText = buildPromptSuggestionPrompt({
      conversationId,
      turnSeq: requestSeq,
      lastUser: effectiveLastUser,
      lastAssistant: effectiveLastAssistant,
      recentTurns: effectiveRecentTurns,
      recentTools: effectiveRecentTools,
      toolHighlights: effectiveToolHighlights,
      tailError: effectiveTailError
    });

    let outcome;
    if (customEndpoint) {
      outcome = await callCustomEndpoint(customEndpoint, endpointScope, promptText);
    } else {
      outcome = await new Promise((resolve) => {
        if (!ensureStarted()) {
          resolve({ completed: false, text: '' });
          return;
        }
        // Supersede older queued requests ONLY for the same conversation/scope so split-screen panes do not drop each other.
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i].scopeKey === effectiveScope) {
            if (normTrigger !== 'live' && queue[i].trigger === 'live') {
              resolve({ completed: false, text: '' });
              return;
            }
            const [dropped] = queue.splice(i, 1);
            dropped.resolve({ completed: false, text: '' });
          }
        }
        const cap = Math.max(1, Number(maxQueueSize) || MAX_QUEUE_SIZE);
        while (queue.length >= cap) {
          // Prefer evicting oldest catch_up entry before dropping a live completion request.
          let evictIdx = queue.findIndex((q) => q.trigger !== 'live');
          if (evictIdx < 0 && normTrigger !== 'live') {
            resolve({ completed: false, text: '' });
            return;
          }
          if (evictIdx < 0) evictIdx = 0;
          const [evicted] = queue.splice(evictIdx, 1);
          evicted.resolve({ completed: false, text: '' });
        }
        const entry = { scopeKey: effectiveScope, targetModel, cacheKey, trigger: normTrigger, promptText, resolve };
        if (normTrigger === 'live') {
          const firstCatchUpIdx = queue.findIndex((q) => q.trigger !== 'live');
          if (firstCatchUpIdx >= 0) {
            queue.splice(firstCatchUpIdx, 0, entry);
          } else {
            queue.push(entry);
          }
        } else {
          queue.push(entry);
        }
        if (warmed) drain();
      });
    }

    if (outcome && outcome.fromCache) {
      return {
        completed: true,
        suggestion: typeof outcome.text === 'string' ? outcome.text : ''
      };
    }
    const completed = Boolean(outcome && outcome.completed);
    const raw = outcome && typeof outcome.text === 'string' ? outcome.text : '';
    const suggestion = completed ? cleanPromptSuggestionText(raw) : '';
    if (completed && cacheKey && (!outcome.model || outcome.model === targetModel)) {
      if (cache.size >= CACHE_LIMIT) {
        const oldestKey = cache.keys().next().value;
        cache.delete(oldestKey);
      }
      cache.set(cacheKey, suggestion);
    }
    return { completed, suggestion };
  }

  async function suggest(params = {}) {
    const res = await suggestWithMeta(params);
    return res.suggestion;
  }

  async function listModels({ force = false } = {}) {
    if (getCustomEndpoint()) return { available: true, fetched: false, families: modelsCache || DEFAULT_MODEL_FAMILIES };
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
        const { stdout } = await execFileImpl(bin, ['models'], {
          cwd: os.tmpdir(),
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
      const endpoint = getCustomEndpoint();
      if (endpoint) {
        const configured = Boolean(endpoint.baseUrl && endpoint.model);
        return {
          mode: 'endpoint', enabled: isEnabled(), available: configured, running: false, starting: false,
          ready: configured, warmed: configured, standby: false, stoppingCount: stoppingProcs.size,
          activeModel: endpoint.model, turns: endpointTurns, cacheSize: cache.size
        };
      }
      const available = Boolean(getAgyBin({ refresh }));
      const enabled = isEnabled();
      const running = Boolean(proc && !proc.killed && proc.exitCode === null);
      const isStarting = Boolean(starting || (stoppingProcs.size > 0 && pendingStart) || restartTimer);
      const hasError = Boolean(errorCode || lastError);
      const standby = Boolean(enabled && available && !running && !isStarting && !ready && !warmed && !hasError);
      return {
        mode: 'agy',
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
