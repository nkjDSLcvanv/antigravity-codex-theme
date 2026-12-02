/**
 * core/daemon/telemetry-renderer.mjs — Codex Inline Pill, DSH Dock Bar, Bento Tooltip & Per-Turn Formatters
 */
import { computeGenerationCost, formatCost, fmtTokUpper } from './pricing.mjs';

export { fmtTokUpper };

export function fmtTok(n) {
  if (!n || n <= 0) return '0';
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
  if (n >= 10000) return Math.round(n / 1000) + 'k';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

export function fmtNum(n) {
  return (n || 0).toLocaleString('en-US');
}

export function formatContextLimitLabel(tokens) {
  if (!tokens || tokens <= 0) return '0k';
  if (tokens >= 1000000) {
    if (tokens === 1000000 || tokens === 1048576) return '1M';
    return (tokens / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M';
  }
  return Math.round(tokens / 1000) + 'k';
}

export function computeSegPcts(values, targetTotalPct = 100, minVisiblePct = 1.6) {
  const sum = values.reduce((acc, v) => acc + (v > 0 ? v : 0), 0);
  const clampedTotal = Math.max(0, Math.min(100, targetTotalPct));
  if (sum <= 0 || clampedTotal <= 0) {
    return values.map(() => 0);
  }
  const raw = values.map((v) => (v > 0 ? (v / sum) * clampedTotal : 0));
  const nonZeroIdxs = [];
  for (let i = 0; i < values.length; i++) {
    if (values[i] > 0) nonZeroIdxs.push(i);
  }
  if (nonZeroIdxs.length > 1 && clampedTotal > minVisiblePct * nonZeroIdxs.length) {
    let deficit = 0;
    let flexibleSum = 0;
    for (const idx of nonZeroIdxs) {
      if (raw[idx] < minVisiblePct) {
        deficit += minVisiblePct - raw[idx];
        raw[idx] = minVisiblePct;
      } else {
        flexibleSum += raw[idx] - minVisiblePct;
      }
    }
    if (deficit > 0 && flexibleSum > 0) {
      const ratio = Math.min(1, deficit / flexibleSum);
      for (const idx of nonZeroIdxs) {
        if (raw[idx] > minVisiblePct) {
          raw[idx] -= (raw[idx] - minVisiblePct) * ratio;
        }
      }
    }
  }
  return raw.map((pct) => Number(pct.toFixed(1)));
}

export function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildInlineTelemetryHtml({
  telemetryLayout = 'compact',
  telemetryCacheMode = 'session',
  statusDotHtml,
  displayTps,
  ttft,
  lastCtx,
  limitKStr,
  ctxClass,
  ctxPct,
  compactedPending,
  outTok,
  lastCacheRate,
  sessionCacheRate,
  userStepsCount = 0,
  validCount = 0,
  totalIn = 0,
  totalCacheWrite = 0,
  totalCache = 0,
  totalPrompt = 0,
  totalOut = 0,
  totalTokens = 0,
  pricingEnabled = true,
  sessionCostStr = '',
  sessionCostPriced = false
}) {
  if (telemetryLayout === 'dock') {
    const displayTurns = userStepsCount > 0 ? userStepsCount : validCount > 0 ? 1 : 0;
    const resolvedTotalTokens = totalTokens > 0 ? totalTokens : (totalPrompt || 0) + (totalOut || 0);
    const cacheIntPct = Math.round(parseFloat(sessionCacheRate) || 0);
    const cacheCombined = (totalCache || 0) + (totalCacheWrite || 0);
    const clampedPct = Math.max(0, Math.min(100, Number(ctxPct) || 0));
    const ringCirc = 35.186;
    const ringOffset = Number((ringCirc * (1 - clampedPct / 100)).toFixed(2));
    const ringFillCls = compactedPending
      ? 'ag-dock-ring-fill ag-ctx-compacted'
      : `ag-dock-ring-fill ${ctxClass || 'ag-ctx-ok'}`;
    const ctxRightLabel = compactedPending
      ? '<span class="ag-ctx-compacted">已压缩</span>'
      : `<span class="${ctxClass || 'ag-ctx-ok'}">${clampedPct}%</span>`;

    const speedIcon =
      '<svg class="ag-dock-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 8l2.6-2.6"/><path d="M5 10.6h6"/></svg>';
    const dbIcon =
      '<svg class="ag-dock-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="8" cy="4.2" rx="4.8" ry="1.8"/><path d="M3.2 4.2v7.6c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8V4.2"/><path d="M3.2 8c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8"/></svg>';
    const ringSvg = `<svg class="ag-dock-ring" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle class="ag-dock-ring-track" cx="8" cy="8" r="5.6" fill="none" stroke-width="2"/><circle class="${ringFillCls}" cx="8" cy="8" r="5.6" fill="none" stroke-width="2" stroke-dasharray="${ringCirc}" stroke-dashoffset="${ringOffset}" stroke-linecap="round" transform="rotate(-90 8 8)"/></svg>`;

    const costText = sessionCostStr || '—';
    const dockCostPrefix = pricingEnabled
      ? `<span>本会话 ${escapeHtml(costText)}</span><span class="ag-dock-sep">·</span>`
      : '';
    return (
      `<span class="ag-dock-left">` +
      statusDotHtml +
      `<span class="ag-dock-group ag-dock-speed">${speedIcon}<span>${displayTurns} 轮 ${validCount} 步</span><span class="ag-dock-sep">·</span><span>${Math.round(displayTps)} tok/s</span></span>` +
      `<span class="ag-dock-group ag-dock-tokens">${dbIcon}<span>${fmtTokUpper(resolvedTotalTokens)} tok</span><span class="ag-dock-sep">·</span><span>缓存命中 ${cacheIntPct}%</span></span>` +
      `<span class="ag-dock-group ag-dock-cost">${dockCostPrefix}<span>输入 ${fmtTokUpper(totalIn)}</span><span class="ag-dock-sep">·</span><span>缓存 ${fmtTokUpper(cacheCombined)}</span><span class="ag-dock-sep">·</span><span>输出 ${fmtTokUpper(totalOut)}</span></span>` +
      `</span>` +
      `<span class="ag-dock-right">${ringSvg}${ctxRightLabel}</span>`
    );
  }

  const costSeg =
    pricingEnabled && sessionCostPriced && sessionCostStr
      ? `<span class="ag-sep">·</span><span class="ag-inline-cost">${escapeHtml(sessionCostStr)}</span>`
      : '';

  if (telemetryLayout === 'detailed') {
    const inlineCtxHtml = compactedPending
      ? '<span class="ag-ctx-compacted">Ctx 已压缩</span>'
      : `<span>Ctx ${fmtTok(lastCtx)}/${limitKStr} <span class="${ctxClass}">(${ctxPct}%)</span></span>`;
    return (
      statusDotHtml +
      [
        `<span>${Math.round(displayTps)} tok/s</span>`,
        '<span class="ag-sep">·</span>',
        `<span>TTFT ${Number(ttft || 0).toFixed(1)}s</span>`,
        '<span class="ag-sep">·</span>',
        inlineCtxHtml,
        '<span class="ag-sep">·</span>',
        `<span>Out ${fmtTok(outTok)}</span>`
      ].join('') +
      costSeg
    );
  }

  const cacheVal = telemetryCacheMode === 'step' ? lastCacheRate : sessionCacheRate;
  const compactCtxHtml = compactedPending
    ? '<span class="ag-ctx-compacted">Ctx 已压缩</span>'
    : `<span>Ctx <span class="${ctxClass}">${ctxPct}%</span></span>`;

  return (
    statusDotHtml +
    [
      `<span>${Math.round(displayTps)} tok/s</span>`,
      '<span class="ag-sep">·</span>',
      compactCtxHtml,
      '<span class="ag-sep">·</span>',
      `<span>Cache ${cacheVal}%</span>`
    ].join('') +
    costSeg
  );
}

export function buildMetricsTooltipHtml({
  genIdx,
  streamTps,
  e2eTps,
  streamTpsValid,
  last,
  lastCacheRate,
  ctxPct,
  contextLimitTokens,
  limitKStr,
  remainCtx,
  compactedPending,
  compactSummaryKb,
  compactingNow,
  generatingPending,
  pendingRetrying,
  lastErrorMsg,
  turnSteps,
  turnOut,
  turnThink,
  turnResp,
  turnDur,
  userStepsCount,
  validCount,
  totalIn,
  totalCacheWrite,
  totalCache,
  totalPrompt,
  sessionCacheRate,
  totalOut,
  totalThink,
  totalResp,
  pricingEnabled = true,
  lastCost = null,
  turnCost = null,
  sessionCost = null,
  byModelCosts = null,
  currencyCfg = null,
  pricingSource = 'fallback'
}) {
  const showCostUi = Boolean(pricingEnabled && sessionCost);
  const fmtMoney = (usd, priced = true) => formatCost(usd, Object.assign({}, currencyCfg || {}, { priced }));
  const hasSessionCost = Boolean(showCostUi && sessionCost.priced);
  const sessionCostStr = showCostUi ? fmtMoney(sessionCost.totalUsd, hasSessionCost) : '';
  const lastCostStr = showCostUi && lastCost && lastCost.priced ? fmtMoney(lastCost.totalUsd, true) : '';
  const turnCostStr = showCostUi && turnCost && turnCost.priced ? fmtMoney(turnCost.totalUsd, true) : '';
  const savedStr = hasSessionCost && sessionCost.cacheSavedUsd > 0 ? fmtMoney(sessionCost.cacheSavedUsd, true) : '';

  const ctxLevelClass = compactedPending
    ? 'ag-tt-compacted'
    : ctxPct >= 90
    ? 'ag-tt-crit'
    : ctxPct >= 75
    ? 'ag-tt-warn'
    : 'ag-tt-ok';
  const mainTpsVal = streamTpsValid ? streamTps : e2eTps;
  const speedSub = streamTpsValid ? `端到端 ${e2eTps.toFixed(1)}` : '端到端均值';
  const hasSessionCache = parseFloat(sessionCacheRate) > 0;
  const liveChipClass =
    lastErrorMsg && !compactingNow && !generatingPending && !pendingRetrying
      ? ' is-error'
      : pendingRetrying
      ? ' is-slow'
      : '';
  const liveChipText =
    lastErrorMsg && !compactingNow && !generatingPending && !pendingRetrying
      ? '执行报错'
      : pendingRetrying
      ? '重试连接中…'
      : compactingNow
      ? '压缩中…'
      : generatingPending
      ? '新步执行中…'
      : '';
  const liveChipHtml = `<span class="ag-tt-live-chip${liveChipClass}">${liveChipText}</span>`;
  const ctxBentoValHtml = compactedPending
    ? '<span class="ag-tt-pill ag-tt-compacted-val">已压缩</span>'
    : `<span class="ag-tt-pill">${ctxPct}%</span>`;
  const ctxBentoSubText = compactedPending
    ? generatingPending
      ? '新步落盘后刷新'
      : '下次调用后刷新'
    : `余 ${fmtTok(remainCtx)} / ${limitKStr}`;

  const ctxUsedTargetPct = contextLimitTokens > 0 ? Math.min(100, (last.ctx / contextLimitTokens) * 100) : 0;
  const hasStepWrite = last.cacheWrite > 0;
  const ctxPcts = hasStepWrite
    ? computeSegPcts([last.inTok, last.cacheWrite, last.cacheRead], ctxUsedTargetPct, 1.5)
    : computeSegPcts([last.inTok, last.cacheRead], ctxUsedTargetPct, 1.6);
  const ctxSegsHtml = compactedPending
    ? '<div class="ag-tt-seg ag-tt-c-emerald" style="width:8%"></div>'
    : hasStepWrite
    ? `<div class="ag-tt-seg ag-tt-c-ctx-new" style="width:${ctxPcts[0]}%"></div><div class="ag-tt-seg ag-tt-c-slate" style="width:${ctxPcts[1]}%"></div><div class="ag-tt-seg ag-tt-c-ctx-cache" style="width:${ctxPcts[2]}%"></div>`
    : `<div class="ag-tt-seg ag-tt-c-ctx-new" style="width:${ctxPcts[0]}%"></div><div class="ag-tt-seg ag-tt-c-ctx-cache" style="width:${ctxPcts[1]}%"></div>`;
  const ctxWriteLeg = hasStepWrite
    ? `<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>写缓存 ${fmtNum(last.cacheWrite)}</span>`
    : '';
  const ctxBarTopMetaHtml = compactedPending
    ? `<strong>已完成压缩</strong>${compactSummaryKb > 0 ? ` · 摘要 ${compactSummaryKb} KB` : ''}`
    : `<strong>${fmtNum(last.ctx)}</strong> / ${limitKStr}`;
  const ctxBarLegendHtml = compactedPending
    ? `<span class="ag-tt-legend-left"><span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>压缩前 ${fmtNum(last.ctx)} (${ctxPct}%) · 下轮落盘更新精确占比</span></span>`
    : `<span class="ag-tt-legend-left">
          <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-ctx-new"></span>新增 ${fmtNum(last.inTok)}</span>
          ${ctxWriteLeg}
          <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-ctx-cache"></span>缓存 ${fmtNum(last.cacheRead)} (${lastCacheRate}%)</span>
        </span>
        <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-dot-outline"></span>余 ${fmtTok(remainCtx)}</span>`;

  const durPcts = computeSegPcts([last.ttft, last.stream], 100, 3);
  const stepOutPcts = computeSegPcts([last.thinkTok, last.respTok], 100, 3);
  const turnPcts = turnSteps > 1 ? computeSegPcts([turnThink, turnResp], 100, 3) : null;
  const hasTotalWrite = totalCacheWrite > 0;
  const totalInPcts = hasTotalWrite
    ? computeSegPcts([totalIn, totalCacheWrite, totalCache], 100, 2)
    : computeSegPcts([totalIn, totalCache], 100, 2);
  const totalOutPcts = computeSegPcts([totalThink, totalResp], 100, 2);

  const turnBarHtml =
    turnSteps > 1
      ? `<div class="ag-tt-bar-blk ag-tt-none">
          <div class="ag-tt-bar-top">
            <span class="ag-tt-bar-name">本轮合计（${turnSteps}步 · 耗时 ${turnDur.toFixed(1)}s）</span>
            <span class="ag-tt-bar-meta">输出 <strong>${fmtNum(turnOut)}</strong>${turnCostStr ? ` · ${escapeHtml(turnCostStr)}` : ''}</span>
          </div>
          <div class="ag-tt-track">
            <div class="ag-tt-seg ag-tt-c-indigo" style="width:${turnPcts[0]}%"></div>
            <div class="ag-tt-seg ag-tt-c-brand" style="width:${turnPcts[1]}%"></div>
          </div>
          <div class="ag-tt-legend">
            <span class="ag-tt-legend-left">
              <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-indigo"></span>思考 ${fmtNum(turnThink)}</span>
              <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>响应 ${fmtNum(turnResp)}</span>
            </span>
          </div>
        </div>`
      : '';

  const totalInSegsHtml = hasTotalWrite
    ? `<div class="ag-tt-seg ag-tt-c-mist" style="width:${totalInPcts[0]}%"></div><div class="ag-tt-seg ag-tt-c-slate" style="width:${totalInPcts[1]}%"></div><div class="ag-tt-seg ag-tt-c-emerald" style="width:${totalInPcts[2]}%"></div>`
    : `<div class="ag-tt-seg ag-tt-c-mist" style="width:${totalInPcts[0]}%"></div><div class="ag-tt-seg ag-tt-c-emerald" style="width:${totalInPcts[1]}%"></div>`;
  const totalWriteLeg = hasTotalWrite
    ? `<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>写缓存 ${fmtTok(totalCacheWrite)}</span>`
    : '';

  const costBentoSub = [lastCostStr ? `本步 ${lastCostStr}` : '本步 —', savedStr ? `省 ${savedStr}` : '']
    .filter(Boolean)
    .join(' · ');

  let costBreakdownHtml = '';
  if (showCostUi) {
    const hasCostWrite = sessionCost.cacheWriteUsd > 0;
    const costPcts = hasCostWrite
      ? computeSegPcts(
          [sessionCost.inputUsd, sessionCost.cacheWriteUsd, sessionCost.cacheReadUsd, sessionCost.outputUsd],
          100,
          2
        )
      : computeSegPcts([sessionCost.inputUsd, sessionCost.cacheReadUsd, sessionCost.outputUsd], 100, 2);
    const costSegsHtml = hasCostWrite
      ? `<div class="ag-tt-seg ag-tt-c-mist" style="width:${costPcts[0]}%"></div><div class="ag-tt-seg ag-tt-c-slate" style="width:${costPcts[1]}%"></div><div class="ag-tt-seg ag-tt-c-emerald" style="width:${costPcts[2]}%"></div><div class="ag-tt-seg ag-tt-c-brand" style="width:${costPcts[3]}%"></div>`
      : `<div class="ag-tt-seg ag-tt-c-mist" style="width:${costPcts[0]}%"></div><div class="ag-tt-seg ag-tt-c-emerald" style="width:${costPcts[1]}%"></div><div class="ag-tt-seg ag-tt-c-brand" style="width:${costPcts[2]}%"></div>`;
    const costWriteLeg = hasCostWrite
      ? `<span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>写缓存 ${escapeHtml(fmtMoney(sessionCost.cacheWriteUsd, hasSessionCost))}</span>`
      : '';
    const srcTag = pricingSource === 'openrouter' ? 'OpenRouter' : '内置参考价';
    const modelRowsHtml =
      Array.isArray(byModelCosts) && byModelCosts.length > 0
        ? `<div class="ag-tt-cost-models">${byModelCosts
            .slice(0, 5)
            .map(
              (m) =>
                `<div class="ag-tt-cost-model-row"><span class="ag-tt-cost-model-name">${escapeHtml(m.model)} <span class="ag-tt-cost-model-calls">×${m.calls}</span></span><span class="ag-tt-cost-model-val">${escapeHtml(fmtMoney(m.totalUsd, m.priced))}</span></div>`
            )
            .join('')}</div>`
        : '';

    costBreakdownHtml = `<div class="ag-tt-bar-blk ag-tt-none ag-tt-cost-blk">
        <div class="ag-tt-bar-top">
          <span class="ag-tt-bar-name">累计费用拆分</span>
          <span class="ag-tt-bar-meta">总计 <strong>${escapeHtml(sessionCostStr)}</strong>${savedStr ? ` · 缓存省 ${escapeHtml(savedStr)}` : ''}</span>
        </div>
        <div class="ag-tt-track">${costSegsHtml}</div>
        <div class="ag-tt-legend">
          <span class="ag-tt-legend-left">
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-mist"></span>输入 ${escapeHtml(fmtMoney(sessionCost.inputUsd, hasSessionCost))}</span>
            ${costWriteLeg}
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>缓存 ${escapeHtml(fmtMoney(sessionCost.cacheReadUsd, hasSessionCost))}</span>
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>输出 ${escapeHtml(fmtMoney(sessionCost.outputUsd, hasSessionCost))}</span>
          </span>
          <span class="ag-tt-src-tag">${srcTag}</span>
        </div>
        ${modelRowsHtml}
      </div>`;
  }

  return `<div class="ag-tt-wrap ${ctxLevelClass}">
    <div class="ag-tt-hdr">
      <span class="ag-tt-hdr-left">本轮最新调用</span>
      <span class="ag-tt-hdr-right">${liveChipHtml}<span class="ag-tt-gen-chip">Gen #${genIdx}</span></span>
    </div>
    <div class="ag-tt-wait-note" id="ag-tt-wait-note"></div>
    <div class="ag-tt-bento${showCostUi ? ' ag-tt-bento-4' : ''}">
      <div class="ag-tt-bento-cell">
        <div class="ag-tt-bento-lbl">生成速度</div>
        <div class="ag-tt-bento-val-row">
          <span class="ag-tt-bento-val">${mainTpsVal.toFixed(1)}</span>
          <span class="ag-tt-bento-unit">t/s</span>
        </div>
        <div class="ag-tt-bento-sub">${speedSub}</div>
      </div>
      <div class="ag-tt-bento-cell">
        <div class="ag-tt-bento-lbl">上下文窗口</div>
        <div class="ag-tt-bento-val-row">${ctxBentoValHtml}</div>
        <div class="ag-tt-bento-sub">${ctxBentoSubText}</div>
      </div>
      <div class="ag-tt-bento-cell">
        <div class="ag-tt-bento-lbl">累计缓存命中</div>
        <div class="ag-tt-bento-val-row">
          <span class="ag-tt-bento-val${hasSessionCache ? ' ag-tt-val-good' : ''}">${sessionCacheRate}%</span>
        </div>
        <div class="ag-tt-bento-sub">本步 ${lastCacheRate}%</div>
      </div>
      ${
        showCostUi
          ? `<div class="ag-tt-bento-cell">
        <div class="ag-tt-bento-lbl">会话花费</div>
        <div class="ag-tt-bento-val-row">
          <span class="ag-tt-bento-val">${escapeHtml(sessionCostStr)}</span>
        </div>
        <div class="ag-tt-bento-sub">${escapeHtml(costBentoSub)}</div>
      </div>`
          : ''
      }
    </div>
    <div class="ag-tt-bar-blk ag-tt-none">
      <div class="ag-tt-bar-top">
        <span class="ag-tt-bar-name">当前上下文</span>
        <span class="ag-tt-bar-meta">${ctxBarTopMetaHtml}</span>
      </div>
      <div class="ag-tt-track">${ctxSegsHtml}</div>
      <div class="ag-tt-legend">${ctxBarLegendHtml}</div>
    </div>
    <div class="ag-tt-l2">
      <div class="ag-tt-grid-2">
        <div class="ag-tt-grid-2-col">
          <div class="ag-tt-bar-top">
            <span class="ag-tt-bar-name">响应耗时</span>
            <span class="ag-tt-bar-meta"><strong>${last.totDur.toFixed(2)}s</strong></span>
          </div>
          <div class="ag-tt-track">
            <div class="ag-tt-seg ag-tt-c-slate" style="width:${durPcts[0]}%"></div>
            <div class="ag-tt-seg ag-tt-c-brand" style="width:${durPcts[1]}%"></div>
          </div>
          <div class="ag-tt-legend">
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-slate"></span>TTFT ${last.ttft.toFixed(2)}s</span>
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>流式 ${last.stream.toFixed(2)}s</span>
          </div>
        </div>
        <div class="ag-tt-grid-2-col">
          <div class="ag-tt-bar-top">
            <span class="ag-tt-bar-name">本步输出</span>
            <span class="ag-tt-bar-meta"><strong>${fmtNum(last.outTok)}</strong>${lastCostStr ? ` · ${escapeHtml(lastCostStr)}` : ''}</span>
          </div>
          <div class="ag-tt-track">
            <div class="ag-tt-seg ag-tt-c-indigo" style="width:${stepOutPcts[0]}%"></div>
            <div class="ag-tt-seg ag-tt-c-brand" style="width:${stepOutPcts[1]}%"></div>
          </div>
          <div class="ag-tt-legend">
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-indigo"></span>思考 ${fmtNum(last.thinkTok)}</span>
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>正文 ${fmtNum(last.respTok)}</span>
          </div>
        </div>
      </div>
      ${turnBarHtml}
      <div class="ag-tt-sec-hdr">
        <span>当前会话累计</span>
        <span class="ag-tt-badge-inline">${userStepsCount} 轮提问 / ${validCount} 次有效调用${hasSessionCost ? ` · ${escapeHtml(sessionCostStr)}` : ''}</span>
      </div>
      <div class="ag-tt-bar-blk">
        <div class="ag-tt-bar-top">
          <span class="ag-tt-bar-name">累计输入量</span>
          <span class="ag-tt-bar-meta">总 <strong>${fmtTok(totalPrompt)}</strong> · 命中率 ${sessionCacheRate}%</span>
        </div>
        <div class="ag-tt-track">${totalInSegsHtml}</div>
        <div class="ag-tt-legend">
          <span class="ag-tt-legend-left">
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-mist"></span>新增 ${fmtTok(totalIn)}</span>
            ${totalWriteLeg}
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-emerald"></span>缓存读取 ${fmtTok(totalCache)}</span>
          </span>
        </div>
      </div>
      <div class="ag-tt-bar-blk${costBreakdownHtml ? '' : ' ag-tt-none'}">
        <div class="ag-tt-bar-top">
          <span class="ag-tt-bar-name">累计输出量</span>
          <span class="ag-tt-bar-meta">总计 <strong>${fmtTok(totalOut)}</strong></span>
        </div>
        <div class="ag-tt-track">
          <div class="ag-tt-seg ag-tt-c-indigo" style="width:${totalOutPcts[0]}%"></div>
          <div class="ag-tt-seg ag-tt-c-brand" style="width:${totalOutPcts[1]}%"></div>
        </div>
        <div class="ag-tt-legend">
          <span class="ag-tt-legend-left">
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-indigo"></span>思考链 ${fmtTok(totalThink)}</span>
            <span class="ag-tt-leg"><span class="ag-tt-dot ag-tt-c-brand"></span>正文/工具 ${fmtTok(totalResp)}</span>
          </span>
        </div>
      </div>
      ${costBreakdownHtml}
    </div>
    <div class="ag-tt-footer">
      <span class="ag-tt-footer-summary">${userStepsCount} 轮 · ${validCount} 次${hasSessionCost ? ` · ${escapeHtml(sessionCostStr)}` : ''} · 耗时 ${last.totDur.toFixed(2)}s</span>
      <button type="button" class="ag-tt-btn-toggle" data-ag-tt-toggle="1">
        <span>展开明细</span>
        <svg class="ag-tt-chevron" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>
      </button>
    </div>
  </div>`;
}

export function formatTurnModelName(gens) {
  const models = [];
  for (let i = 0; i < gens.length; i++) {
    const m = gens[i].modelName;
    if (m && !models.includes(m)) {
      models.push(m);
    }
  }
  if (models.length === 0) return '';
  if (models.length === 1) return models[0];
  const first = models[0];
  let last = models[models.length - 1];
  if (/^Orchestrator\b/i.test(first)) {
    last = last.replace(/\s*\(Orchestrator\)\s*$/i, '').trim();
  }
  return last && last !== first ? `${first} → ${last}` : first;
}

export function buildTurnSummaries(valid, userStepIdxs, manualLim, fallbackLim, pricingOpts = null) {
  if (!valid || valid.length === 0 || !valid.some((it) => it.maxStepIdx >= 0)) {
    return [];
  }
  const bucketMap = new Map();
  for (let i = 0; i < valid.length; i++) {
    const item = valid[i];
    const si = item.maxStepIdx;
    if (si < 0) continue;
    let lo = 0;
    let hi = userStepIdxs.length - 1;
    let foundIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (userStepIdxs[mid] <= si) {
        foundIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const key = foundIdx >= 0 ? foundIdx : -1;
    let arr = bucketMap.get(key);
    if (!arr) {
      arr = [];
      bucketMap.set(key, arr);
    }
    arr.push(item);
  }

  const keys = Array.from(bucketMap.keys()).sort((a, b) => a - b);
  const MIN_STREAM_DUR_SEC = 0.5;
  const MAX_SANITY_STREAM_TPS = 1000;
  const resolvePrice = pricingOpts && typeof pricingOpts.resolvePrice === 'function' ? pricingOpts.resolvePrice : null;
  const currencyCfg = pricingOpts && pricingOpts.currencyCfg ? pricingOpts.currencyCfg : {};
  const turns = [];

  for (let ki = 0; ki < keys.length; ki++) {
    const k = keys[ki];
    const gens = bucketMap.get(k);
    if (!gens || gens.length === 0) continue;

    const startStepIdx = k >= 0 ? userStepIdxs[k] : -1;
    const nextUserStep = k + 1 < userStepIdxs.length ? userStepIdxs[k + 1] : Infinity;
    const endStepIdx = Number.isFinite(nextUserStep) ? nextUserStep - 1 : -1;

    let inTokSum = 0;
    let cacheWriteSum = 0;
    let cacheReadSum = 0;
    let outTokSum = 0;
    let thinkTokSum = 0;
    let respTokSum = 0;
    let streamSum = 0;
    let totDurSum = 0;
    let validStreamOutSum = 0;
    let validStreamDurSum = 0;
    let nativeMaxCtx = 0;
    let costUsd = 0;
    let inputUsd = 0;
    let cacheReadUsd = 0;
    let cacheWriteUsd = 0;
    let outputUsd = 0;
    let cacheSavedUsd = 0;
    let pricedCount = 0;

    for (let j = 0; j < gens.length; j++) {
      const g = gens[j];
      inTokSum += g.inTok;
      cacheWriteSum += g.cacheWrite;
      cacheReadSum += g.cacheRead;
      outTokSum += g.outTok;
      thinkTokSum += g.thinkTok;
      respTokSum += g.respTok;
      streamSum += g.stream;
      totDurSum += g.totDur;
      if (g.stream >= MIN_STREAM_DUR_SEC && g.outTok > 0 && g.outTok / g.stream <= MAX_SANITY_STREAM_TPS) {
        validStreamOutSum += g.outTok;
        validStreamDurSum += g.stream;
      }
      if (g.maxCtx > 0) nativeMaxCtx = g.maxCtx;
      if (resolvePrice) {
        const hit = resolvePrice(g);
        const c = computeGenerationCost(g, hit ? hit.entry : null);
        if (c.priced) {
          costUsd += c.totalUsd;
          inputUsd += c.inputUsd;
          cacheReadUsd += c.cacheReadUsd;
          cacheWriteUsd += c.cacheWriteUsd;
          outputUsd += c.outputUsd;
          cacheSavedUsd += c.cacheSavedUsd;
          pricedCount += 1;
        }
      }
    }

    const firstG = gens[0];
    const lastG = gens[gens.length - 1];
    const lastCtx = lastG.ctx;
    const contextLimit = manualLim > 0 ? manualLim : nativeMaxCtx > 0 ? nativeMaxCtx : fallbackLim;
    const streamTps = validStreamDurSum >= MIN_STREAM_DUR_SEC ? validStreamOutSum / validStreamDurSum : 0;
    const e2eTps = totDurSum > 0 ? outTokSum / totDurSum : 0;
    const tps = Math.round(streamTps > 0 && streamTps <= MAX_SANITY_STREAM_TPS ? streamTps : e2eTps);
    const totalPromptTurn = inTokSum + cacheWriteSum + cacheReadSum;
    const model = formatTurnModelName(gens);
    const cacheRate = totalPromptTurn > 0 ? ((cacheReadSum / totalPromptTurn) * 100).toFixed(1) + '%' : '0.0%';
    const ctxStr = fmtTok(lastCtx);
    const inStr = fmtTok(inTokSum);
    const cacheStr = fmtTok(cacheReadSum + cacheWriteSum);
    const outStr = fmtTok(outTokSum);
    const limitStr = formatContextLimitLabel(contextLimit);
    const ctxPct = Math.round((lastCtx / contextLimit) * 100);

    const priced = pricedCount > 0;
    const costStr = priced ? formatCost(costUsd, { ...currencyCfg, priced: true }) : '';
    const inputCostStr = priced ? formatCost(inputUsd, { ...currencyCfg, priced: true }) : '';
    const cacheCostStr = priced ? formatCost(cacheReadUsd + cacheWriteUsd, { ...currencyCfg, priced: true }) : '';
    const outputCostStr = priced ? formatCost(outputUsd, { ...currencyCfg, priced: true }) : '';
    const cacheSavedStr =
      priced && cacheSavedUsd > 0 ? formatCost(cacheSavedUsd, { ...currencyCfg, priced: true }) : '';

    const badgeParts = [];
    if (model) badgeParts.push(model);
    if (priced && costStr) badgeParts.push(costStr);
    if (totalPromptTurn > 0) {
      badgeParts.push(`输入 ${inStr}`);
      badgeParts.push(`缓存 ${cacheStr} (${cacheRate})`);
    }
    if (outTokSum > 0) badgeParts.push(`输出 ${outStr}`);
    if (tps > 0) badgeParts.push(`${tps} tok/s`);
    const badgeText = badgeParts.join(' · ');

    const htmlParts = [];
    if (model) htmlParts.push(`<span class="ag-turn-model">${escapeHtml(model)}</span>`);
    if (priced && costStr) htmlParts.push(`<span class="ag-turn-cost">${escapeHtml(costStr)}</span>`);
    if (totalPromptTurn > 0) {
      htmlParts.push(`<span>输入 ${escapeHtml(inStr)}</span>`);
      htmlParts.push(`<span>缓存 ${escapeHtml(cacheStr)} (${escapeHtml(cacheRate)})</span>`);
    }
    if (outTokSum > 0) htmlParts.push(`<span>输出 ${escapeHtml(outStr)}</span>`);
    if (tps > 0) htmlParts.push(`<span>${tps} tok/s</span>`);
    const badgeHtml = htmlParts.join('<span class="ag-sep">·</span>');

    const badgeTitle = `Ctx ${ctxStr}/${limitStr} (${ctxPct}%) · ${gens.length} 步${priced && costStr ? ` · ${costStr}` : ''} · 耗时 ${totDurSum.toFixed(1)}s`;

    turns.push({
      turnIndex: k >= 0 ? k + 1 : 0,
      startStepIdx,
      endStepIdx,
      minGenIdx: firstG.idx,
      maxGenIdx: lastG.idx,
      steps: gens.length,
      model,
      lastCtx,
      ctxStr,
      promptTok: totalPromptTurn,
      promptStr: fmtTok(totalPromptTurn),
      inStr,
      cacheStr,
      outTok: outTokSum,
      outStr,
      inTok: inTokSum,
      cacheWrite: cacheWriteSum,
      cacheRead: cacheReadSum,
      thinkTok: thinkTokSum,
      respTok: respTokSum,
      streamDur: Number(streamSum.toFixed(1)),
      totDur: Number(totDurSum.toFixed(1)),
      tps,
      e2eTps: Number(e2eTps.toFixed(1)),
      contextLimit,
      limitStr,
      ctxPct,
      cacheRate,
      costUsd: Number(costUsd.toFixed(6)),
      costStr,
      priced,
      inputCostStr,
      cacheCostStr,
      outputCostStr,
      cacheSavedStr,
      badgeText,
      badgeHtml,
      badgeTitle
    });
  }

  return turns;
}
