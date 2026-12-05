'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA_VERSION = 1;
const DEFAULT_CONDITION = 'NEW_UNOPENED';

const QUEUE_STATUS = Object.freeze({
  QUEUED: 'QUEUED',
  RUNNING: 'RUNNING',
  NEEDS_USER_AUTH: 'NEEDS_USER_AUTH',
  AWAITING_REVIEW: 'AWAITING_REVIEW',
  PRICE_UNCHANGED: 'PRICE_UNCHANGED',
  NO_VALID_CANDIDATE: 'NO_VALID_CANDIDATE',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
  SCARCE_MARKET_NO_MATCH: 'SCARCE_MARKET_NO_MATCH',
  SCARCE_MARKET_LIMITED_MATCHES: 'SCARCE_MARKET_LIMITED_MATCHES',
});

const COMPARISON_STATUS = Object.freeze({
  UP: 'UP',
  DOWN: 'DOWN',
  SAME: 'SAME',
  FIRST_VALID: 'FIRST_VALID',
  UNCOMPARABLE: 'UNCOMPARABLE',
});

const REVIEW_STATUS = Object.freeze({
  PENDING: 'PENDING_REVIEW',
  CONFIRMED: 'REVIEW_CONFIRMED_PENDING_AUTHORIZATION',
  INGESTED: 'REVIEW_AUTO_INGESTED',
  MANUAL_PRICE: 'REVIEW_MANUAL_PRICE_INGESTED',
  REJECTED: 'REJECTED',
  CLOSED_UNCHANGED: 'CLOSED_PRICE_UNCHANGED',
});

const AMBIGUOUS_CANDIDATE_STATUSES = new Set(['NEEDS_REVIEW', 'NEEDS_REVIEW_AT_SEARCH_IDENTITY']);
const CANDIDATE_REVIEW_DECISION = Object.freeze({
  APPROVE: 'APPROVE', REJECT: 'REJECT', DELETE: 'DELETE', DEFER: 'DEFER',
});
const REJECTION_REASONS = new Set([
  'ACCELERATED_VERSION', 'DELUXE_VERSION', 'LIMITED_VERSION', 'ACCESSORY_OR_BASE',
  'CONDITION_MISMATCH', 'TARGET_SKU_MISMATCH', 'PRODUCT_IDENTITY_MISMATCH', 'OTHER',
  'PRICE_OUTLIER',
]);

const nowIso = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
const normalize = (value) => String(value || '').trim().toLocaleLowerCase('zh-CN').replace(/\s+/g, '');

function replaceStateFile(temporary, target) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(temporary, target);
      return;
    } catch (error) {
      const transient = ['EPERM', 'EBUSY', 'EACCES'].includes(error.code);
      if (!transient || attempt === 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (2 ** attempt));
    }
  }
}

function initialState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    activeItemId: null,
    dailyPlan: { enabled: false, preferredTime: '' },
    items: [],
    reviews: [],
    candidateExclusions: [],
    productSemanticRules: [],
  };
}

function stableCandidateIdentity(candidate = {}) {
  const platform = String(candidate.platform || 'PINDUODUO').toUpperCase();
  const goodsId = String(candidate.goodsId || candidate.productId || '').trim();
  let stableUrl = '';
  try {
    const url = new URL(String(candidate.url || ''));
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) {
      url.hash = '';
      for (const key of [...url.searchParams.keys()]) if (!['goods_id', 'item_id', 'id'].includes(key)) url.searchParams.delete(key);
      stableUrl = url.href;
    }
  } catch (_) { /* 缺少地址时只保留候选身份，不虚构稳定链接。 */ }
  const candidateId = String(candidate.id || '').trim();
  const key = goodsId ? `goods:${goodsId}` : stableUrl ? `url:${stableUrl}` : `candidate:${candidateId}`;
  return { platform, goodsId, stableUrl, key };
}

function evidenceFingerprint(candidate = {}, detail = {}) {
  const identity = stableCandidateIdentity(candidate);
  const title = normalize(candidate.title);
  const sku = normalize(detail.assessment?.selectedSkuText || detail.raw?.selectedSkuText || candidate.skuText || '');
  const price = detail.assessment?.pageDisplayedCouponPriceMinor ?? candidate.cardDisplayPriceMinor ?? '';
  return crypto.createHash('sha256').update([identity.platform, identity.key, title, sku, price].join('|')).digest('hex');
}

function candidateEvidenceForReviewRef(ref = {}, gate0State = {}) {
  const run = (gate0State.runs || []).find((entry) => String(entry.id || '') === String(ref.runId || ''));
  const candidate = (run?.candidates || []).find((entry) => String(entry.id || '') === String(ref.candidateId || ''));
  const details = [...(run?.detailProbes || [])].reverse();
  const detail = details.find((entry) => String(entry.candidateId || '') === String(ref.candidateId || '')
    && (!ref.detailProbeId || String(entry.id || '') === String(ref.detailProbeId)))
    || details.find((entry) => String(entry.candidateId || '') === String(ref.candidateId || ''));
  const identity = stableCandidateIdentity(candidate || {});
  const priceMinor = detail?.assessment?.pageDisplayedCouponPriceMinor;
  return {
    runId: String(ref.runId || ''),
    candidateId: String(ref.candidateId || ''),
    detailProbeId: String(ref.detailProbeId || detail?.id || ''),
    priceMinor: Number.isInteger(priceMinor) && priceMinor > 0 ? priceMinor : null,
    sourceUrl: identity.stableUrl,
    goodsId: identity.goodsId,
    sourceAddressStatus: identity.stableUrl || identity.goodsId ? 'AVAILABLE' : 'NOT_CAPTURED',
    evidenceFingerprint: candidate ? evidenceFingerprint(candidate, detail || {}) : '',
    evidenceMissing: !run || !candidate || !detail,
  };
}

function activeCandidateRefs(review = {}) {
  if (review.status === 'SUPERSEDED') return [];
  return Array.isArray(review.activeCandidateRefs)
    ? review.activeCandidateRefs
    : Array.isArray(review.candidateRefs) ? review.candidateRefs.slice(-3) : [];
}

function activeAutoApprovedCandidateRefs(review = {}) {
  return Array.isArray(review.activeAutoApprovedCandidateRefs)
    ? review.activeAutoApprovedCandidateRefs
    : Array.isArray(review.autoApprovedCandidateRefs) ? review.autoApprovedCandidateRefs.slice(-3) : [];
}

function deriveCandidateReviewResolution(review = {}, gate0State = {}) {
  const refs = activeCandidateRefs(review);
  const autoApprovedRefs = review.manualOnlyRound ? [] : activeAutoApprovedCandidateRefs(review);
  const saved = new Map((review.candidateReviews || []).map((entry) => [
    `${entry.runId}|${entry.candidateId}`, entry,
  ]));
  const decisions = refs.map((ref) => ({
    ref,
    record: saved.get(`${ref.runId}|${ref.candidateId}`) || null,
  }));
  const missingCount = decisions.filter((entry) => !entry.record || entry.record.poolStatus === 'PENDING').length;
  const deferredCount = decisions.filter((entry) => entry.record?.decision === CANDIDATE_REVIEW_DECISION.DEFER).length;
  const approved = decisions.filter((entry) => entry.record?.decision === CANDIDATE_REVIEW_DECISION.APPROVE && entry.record.poolStatus !== 'PENDING');
  const rejectedCount = decisions.filter((entry) => entry.record?.decision === CANDIDATE_REVIEW_DECISION.REJECT).length;
  const approvedEvidence = [
    ...autoApprovedRefs.map((ref) => ({
      ...candidateEvidenceForReviewRef(ref, gate0State),
      approvalSource: 'SYSTEM_VERIFIED',
    })),
    ...approved.map((entry) => ({
      ...candidateEvidenceForReviewRef(entry.ref, gate0State),
      ...(Number.isInteger(entry.record.priceMinor) ? { priceMinor: entry.record.priceMinor } : {}),
      approvalSource: 'HUMAN_APPROVED',
    })),
  ];
  const unsafeApprovedCount = approvedEvidence.filter((entry) => (
    !Number.isInteger(entry.priceMinor)
    || !/^https?:\/\//i.test(String(entry.sourceUrl || ''))
  )).length;
  const handledCount = refs.length - missingCount - deferredCount;
  const pendingCount = missingCount + deferredCount;
  const summary = {
    totalCount: refs.length,
    handledCount,
    pendingCount,
    approvedCount: approved.length + autoApprovedRefs.length,
    systemApprovedCount: autoApprovedRefs.length,
    humanApprovedCount: approved.length,
    rejectedCount,
    deferredCount,
    missingCount,
    unsafeApprovedCount,
  };
  let status = REVIEW_STATUS.PENDING;
  let reason = '';
  let lowestApproved = null;
  let comparison = review.comparison || null;
  if (!refs.length && !autoApprovedRefs.length) {
    status = REVIEW_STATUS.CONFIRMED;
    reason = '本轮没有可逐条判断的有效商品链接；无需重复审核，请单独重采，仍失败再人工核价';
  } else if (missingCount) {
    reason = `还有 ${missingCount} 个候选尚未作出人工决定`;
  } else if (deferredCount) {
    reason = `有 ${deferredCount} 个候选选择了稍后审核`;
  } else if (!approvedEvidence.length) {
    status = REVIEW_STATUS.REJECTED;
    reason = '全部候选均已人工判定为非目标商品，本轮审核已收口';
  } else if (unsafeApprovedCount) {
    status = REVIEW_STATUS.CONFIRMED;
    reason = `有 ${unsafeApprovedCount} 个已通过候选缺少可验证的详情价格或稳定商品链接`;
  } else {
    lowestApproved = [...approvedEvidence].sort((left, right) => (
      left.priceMinor - right.priceMinor
      || `${left.runId}|${left.candidateId}`.localeCompare(`${right.runId}|${right.candidateId}`)
    ))[0];
    const baseline = Number.isInteger(review.formalPriceMinor) && review.formalPriceMinor > 0
      ? { matched: true, comparable: true, priceMinor: review.formalPriceMinor }
      : { matched: false, comparable: true, priceMinor: null };
    comparison = compareFormalPrice(lowestApproved.priceMinor, baseline);
    if (comparison.status === COMPARISON_STATUS.SAME) {
      status = REVIEW_STATUS.CLOSED_UNCHANGED;
      reason = `需要人工判断的候选已全部处理；${approvedEvidence.length} 个有效候选中的最低价与正式基线相同`;
    } else {
      status = REVIEW_STATUS.CONFIRMED;
      reason = `需要人工判断的候选已全部处理；${approvedEvidence.length} 个有效候选中的最低价可以自动入库`;
    }
  }
  return {
    status,
    reason,
    summary,
    approvedEvidence,
    lowestApproved,
    comparison,
    allHandled: missingCount === 0 && deferredCount === 0,
    recoveryRequired: missingCount === 0 && deferredCount === 0
      && (unsafeApprovedCount > 0 || (!refs.length && !autoApprovedRefs.length)),
  };
}

function assignIfChanged(target, key, value) {
  if (JSON.stringify(target[key]) === JSON.stringify(value)) return false;
  target[key] = value;
  return true;
}

function applyCandidateReviewResolution(state, review, resolution) {
  let changed = false;
  changed = assignIfChanged(review, 'status', resolution.status) || changed;
  changed = assignIfChanged(review, 'ingestAuthorized', false) || changed;
  changed = assignIfChanged(review, 'formalIngestStatus', resolution.recoveryRequired
    ? 'BLOCKED_MISSING_VERIFIABLE_SOURCE'
    : 'NOT_AUTHORIZED') || changed;
  changed = assignIfChanged(review, 'candidateReviewSummary', resolution.summary) || changed;
  changed = assignIfChanged(review, 'reviewResolutionReason', resolution.reason) || changed;
  changed = assignIfChanged(review, 'approvedCandidateEvidence', resolution.approvedEvidence) || changed;
  changed = assignIfChanged(review, 'lowestApprovedCandidateRef', resolution.lowestApproved) || changed;
  if (resolution.lowestApproved) {
    changed = assignIfChanged(review, 'currentPriceMinor', resolution.lowestApproved.priceMinor) || changed;
    changed = assignIfChanged(review, 'comparison', resolution.comparison) || changed;
  } else if (resolution.status === REVIEW_STATUS.REJECTED) {
    changed = assignIfChanged(review, 'currentPriceMinor', null) || changed;
    changed = assignIfChanged(review, 'comparison', { status: COMPARISON_STATUS.UNCOMPARABLE }) || changed;
  }
  const queueStatus = resolution.status === REVIEW_STATUS.PENDING
    ? QUEUE_STATUS.AWAITING_REVIEW
    : resolution.status === REVIEW_STATUS.CLOSED_UNCHANGED ? QUEUE_STATUS.PRICE_UNCHANGED : QUEUE_STATUS.COMPLETED;
  for (const item of state.items.filter((entry) => (review.queueItemIds || []).includes(entry.id))) {
    if (!item.reviewSourceQueueStatus) changed = assignIfChanged(item, 'reviewSourceQueueStatus', item.status) || changed;
    const runApproved = resolution.approvedEvidence
      .filter((entry) => entry.runId === item.runId && Number.isInteger(entry.priceMinor))
      .sort((left, right) => left.priceMinor - right.priceMinor)[0] || null;
    changed = assignIfChanged(item, 'status', queueStatus) || changed;
    changed = assignIfChanged(item, 'reviewResolutionStatus', resolution.status) || changed;
    changed = assignIfChanged(item, 'reviewResolutionReason', resolution.reason) || changed;
    changed = assignIfChanged(item, 'reason', resolution.reason) || changed;
    if (runApproved) {
      const baseline = Number.isInteger(review.formalPriceMinor) && review.formalPriceMinor > 0
        ? { matched: true, comparable: true, priceMinor: review.formalPriceMinor }
        : { matched: false, comparable: true, priceMinor: null };
      changed = assignIfChanged(item, 'lowestPriceMinor', runApproved.priceMinor) || changed;
      changed = assignIfChanged(item, 'comparison', compareFormalPrice(runApproved.priceMinor, baseline)) || changed;
      changed = assignIfChanged(item, 'reviewApprovedCandidateRef', runApproved) || changed;
    } else if (resolution.status !== REVIEW_STATUS.PENDING) {
      changed = assignIfChanged(item, 'lowestPriceMinor', null) || changed;
      changed = assignIfChanged(item, 'comparison', { status: COMPARISON_STATUS.UNCOMPARABLE }) || changed;
      if (item.reviewApprovedCandidateRef) {
        delete item.reviewApprovedCandidateRef;
        changed = true;
      }
    }
  }
  return changed;
}

function scarcityEvidenceFingerprint(candidates = []) {
  const rows = candidates.map((candidate) => {
    const identity = stableCandidateIdentity(candidate);
    return [identity.key, normalize(candidate.title), candidate.cardDisplayPriceMinor ?? '', candidate.searchIdentity?.matchedBrandAnchor || '', candidate.searchIdentity?.matchedCoreAlias || candidate.searchIdentity?.coreMatched || ''].join('|');
  }).sort();
  return crypto.createHash('sha256').update(rows.join('\n') || 'NO_EXACT_MATCH').digest('hex');
}

function exclusionMatches(rule = {}, taskId, candidate = {}) {
  if (rule.active === false || String(rule.monitorTaskId) !== String(taskId)) return false;
  const identity = stableCandidateIdentity(candidate);
  if (String(rule.platform) !== identity.platform) return false;
  return (rule.goodsId && rule.goodsId === identity.goodsId)
    || (rule.stableUrl && rule.stableUrl === identity.stableUrl);
}

function taskScope(task) {
  const condition = String(task.conditionExpectation || DEFAULT_CONDITION).trim() || DEFAULT_CONDITION;
  return {
    taskId: String(task.id || ''),
    standardProductName: String(task.standardProductName || ''),
    targetSku: String(task.targetSku || ''),
    condition,
    key: [task.id, condition, normalize(task.targetSku)].join('|'),
  };
}

function resultFingerprint(task, priceMinor, ambiguityKey = '') {
  const scope = taskScope(task);
  const price = Number.isInteger(priceMinor) ? priceMinor : 'NO_PRICE';
  return `${scope.key}|${price}|${normalize(ambiguityKey)}`;
}

function compareFormalPrice(currentPriceMinor, baseline = {}) {
  if (!Number.isInteger(currentPriceMinor) || currentPriceMinor <= 0) {
    return { status: COMPARISON_STATUS.UNCOMPARABLE, deltaMinor: null, deltaPercent: null, reason: '本轮没有可比较的有效价格' };
  }
  if (!baseline.matched) {
    return { status: COMPARISON_STATUS.FIRST_VALID, deltaMinor: null, deltaPercent: null, reason: '该监控商品尚无正式价格' };
  }
  if (!baseline.comparable || !Number.isInteger(baseline.priceMinor) || baseline.priceMinor <= 0) {
    return { status: COMPARISON_STATUS.UNCOMPARABLE, deltaMinor: null, deltaPercent: null, reason: baseline.reason || '正式价格与当前成色或SKU作用域无法安全对应' };
  }
  const deltaMinor = currentPriceMinor - baseline.priceMinor;
  const deltaPercent = Number(((deltaMinor / baseline.priceMinor) * 100).toFixed(2));
  if (deltaMinor === 0) return { status: COMPARISON_STATUS.SAME, deltaMinor, deltaPercent: 0, reason: '与上一条正式价格相同' };
  return {
    status: deltaMinor > 0 ? COMPARISON_STATUS.UP : COMPARISON_STATUS.DOWN,
    deltaMinor,
    deltaPercent,
    reason: deltaMinor > 0 ? '较上一条正式价格上涨' : '较上一条正式价格下降',
  };
}

function formalRecords(history = {}) {
  const records = Array.isArray(history.records) ? history.records : [];
  const prices = records.filter((item) => (item.record_kind || 'price') === 'price');
  return prices.length ? prices : records;
}

function resolveFormalBaseline(task, history = {}, gate0State = {}) {
  if (history.pricePool?.managed) return { matched: true, comparable: Number.isInteger(history.pricePool.formal_price_cents),
    priceMinor: history.pricePool.formal_price_cents, reason: history.pricePool.entries.length ? '当前价格池最低有效价' : '价格池为空，暂无正式价格' };
  const records = formalRecords(history);
  if (!history.matched || !records.length) {
    return { matched: false, comparable: true, priceMinor: null, recordId: null, reason: '尚无正式价格' };
  }
  const record = records[records.length - 1];
  const scope = taskScope(task);
  const relatedRuns = (gate0State.runs || []).filter((run) => (
    run.monitorTaskId === task.id
    || (task.runIds || []).includes(run.id)
    || run.productName === task.standardProductName
  ));
  const matchingReview = relatedRuns.flatMap((run) => (run.humanReviews || []).map((review) => ({ run, review })))
    .find(({ review }) => {
      const formal = review.formalRecord || {};
      const sameRecord = Number(formal.recordId) === Number(record.id);
      const samePrice = Number(formal.priceMinor ?? review.pageDisplayedCouponPriceMinor) === Number(record.price_cents);
      const sameSku = normalize(review.configuredTargetSku) === normalize(scope.targetSku);
      const reviewCondition = String(review.conditionStatus || '');
      const sameCondition = reviewCondition === scope.condition
        || (!reviewCondition && scope.condition === DEFAULT_CONDITION);
      return review.ingestStatus === 'INGESTED_MANUAL_ONCE' && sameRecord && samePrice && sameSku && sameCondition;
    });
  const matchingQueueReview = (gate0State.queueReviews || []).find((review) => (
    review.taskId === task.id
    && Number(review.formalRecord?.recordId) === Number(record.id)
    && Number(review.formalRecord?.priceMinor) === Number(record.price_cents)
    && normalize(review.targetSku) === normalize(scope.targetSku)
    && String(review.conditionExpectation || DEFAULT_CONDITION) === scope.condition
    && String(review.formalIngestStatus || '').startsWith('INGESTED')
  ));
  const matchingQueueItem = (gate0State.queueItems || []).find((item) => (
    item.taskId === task.id
    && Number(item.manualPriceRecord?.recordId) === Number(record.id)
    && Number(item.manualPriceRecord?.priceMinor) === Number(record.price_cents)
    && normalize(item.targetSku) === normalize(scope.targetSku)
    && String(item.conditionExpectation || DEFAULT_CONDITION) === scope.condition
    && item.formalPriceWriteStatus === 'INGESTED_MANUAL_EXCEPTION'
  ));
  if (!matchingReview && !matchingQueueReview && !matchingQueueItem) {
    return {
      matched: true,
      comparable: false,
      priceMinor: Number(record.price_cents),
      recordId: Number(record.id),
      recordedAt: record.recorded_at,
      reason: '未找到能证明正式价格与当前成色、SKU作用域一致的一次性入库审核',
    };
  }
  return {
    matched: true,
    comparable: true,
    priceMinor: Number(record.price_cents),
    recordId: Number(record.id),
    recordedAt: record.recorded_at,
    sourceRunId: matchingReview?.run.id || matchingQueueReview?.lowestApprovedCandidateRef?.runId || matchingQueueItem?.runId || '',
    sourceReviewId: matchingReview?.review.id || matchingQueueReview?.id || '',
    scope,
    reason: matchingQueueItem ? '由异常处理中人工核对的正式价格记录确认作用域' : matchingQueueReview
      ? '由人工审核完成后的自动入库记录确认作用域'
      : matchingReview.review.conditionStatus ? '由一次性正式入库审核确认作用域' : '由旧版一次性入库审核及拼多多默认全新规则兼容确认作用域',
  };
}

function lowestValidResult(result = {}) {
  if (result.lowest?.assessment && Number.isInteger(result.lowest.assessment.pageDisplayedCouponPriceMinor)) return result.lowest;
  const valid = Array.isArray(result.valid) ? result.valid : [];
  return valid.filter((item) => Number.isInteger(item.assessment?.pageDisplayedCouponPriceMinor))
    .sort((left, right) => left.assessment.pageDisplayedCouponPriceMinor - right.assessment.pageDisplayedCouponPriceMinor)[0] || null;
}

function normalizePendingReviewCandidateRefs(state = {}, gate0State = {}) {
  const runs = new Map((gate0State.runs || []).map((run) => [String(run.id || ''), run]));
  const results = [];
  let changed = false;
  for (const review of state.reviews || []) {
    if (review.status !== REVIEW_STATUS.PENDING) continue;
    const runIds = [...new Set([
      ...(review.runIds || []),
      ...(review.candidateRefs || []).map((entry) => entry.runId),
    ].map((value) => String(value || '')).filter(Boolean))];
    const candidates = [];
    for (const runId of runIds) {
      const run = runs.get(runId);
      if (!run) continue;
      for (const decision of run.candidateDecisions || []) {
        if (!AMBIGUOUS_CANDIDATE_STATUSES.has(String(decision.status || ''))) continue;
        const candidateId = String(decision.candidateId || '');
        if (!candidateId || candidates.some((entry) => entry.runId === runId && entry.candidateId === candidateId)) continue;
        const detail = [...(run.detailProbes || [])].reverse().find((entry) => entry.candidateId === candidateId);
        candidates.push({ runId, candidateId, detailProbeId: String(detail?.id || '') });
      }
    }
    for (const manualRef of review.manualIncludedCandidateRefs || []) {
      if (!manualRef.runId || !manualRef.candidateId || candidates.some((entry) => entry.runId === manualRef.runId && entry.candidateId === manualRef.candidateId)) continue;
      candidates.push({ runId: manualRef.runId, candidateId: manualRef.candidateId, detailProbeId: String(manualRef.detailProbeId || '') });
    }
    if (candidates.length === 0) {
      const marker = {
        status: 'NEEDS_MANUAL_MIGRATION',
        reason: '关联运行未找到待审候选，禁止自动猜测',
        candidateIds: candidates.map((entry) => entry.candidateId).sort(),
      };
      if (JSON.stringify(review.candidateRefMigration || null) !== JSON.stringify(marker)) {
        review.candidateRefMigration = marker;
        changed = true;
      }
      results.push({ reviewId: review.id, status: marker.status, candidateIds: marker.candidateIds });
      continue;
    }
    const normalizedCandidates = candidates.sort((left, right) => {
      const leftRun = runIds.indexOf(left.runId);
      const rightRun = runIds.indexOf(right.runId);
      return leftRun - rightRun || `${left.runId}|${left.candidateId}`.localeCompare(`${right.runId}|${right.candidateId}`);
    });
    const latestRunId = [...runIds].reverse().find((runId) => normalizedCandidates.some((entry) => entry.runId === runId));
    const currentCycleCandidates = normalizedCandidates.filter((entry) => entry.runId === latestRunId).slice(0, 3);
    const current = Array.isArray(review.candidateRefs) ? review.candidateRefs : [];
    if (JSON.stringify(current) !== JSON.stringify(normalizedCandidates)) {
      review.candidateRefs = normalizedCandidates;
      changed = true;
    }
    if (JSON.stringify(review.activeCandidateRefs || []) !== JSON.stringify(currentCycleCandidates)) {
      review.activeCandidateRefs = currentCycleCandidates;
      changed = true;
    }
    const activeAutoApproved = (review.autoApprovedCandidateRefs || [])
      .filter((entry) => String(entry.runId || '') === String(latestRunId || ''));
    if (JSON.stringify(review.activeAutoApprovedCandidateRefs || []) !== JSON.stringify(activeAutoApproved)) {
      review.activeAutoApprovedCandidateRefs = activeAutoApproved;
      changed = true;
    }
    const archivedCount = Math.max(0, normalizedCandidates.length - currentCycleCandidates.length);
    if (Number(review.archivedCandidateRefCount || 0) !== archivedCount) {
      review.archivedCandidateRefCount = archivedCount;
      changed = true;
    }
    if (review.candidateRefMigration) {
      delete review.candidateRefMigration;
      changed = true;
    }
    results.push({
      reviewId: review.id,
      status: archivedCount ? 'LATEST_CYCLE_SELECTED' : 'CURRENT_CYCLE_READY',
      candidateRefs: normalizedCandidates,
      activeCandidateRefs: currentCycleCandidates,
      archivedCandidateRefCount: archivedCount,
    });
  }
  return { changed, results };
}

function buildRunOutcome({ task, run = {}, result = {}, baseline = {} }) {
  const status = String(result.status || run.status || '');
  const blocked = Boolean(run.searchProbe?.blockState?.blocked)
    || status === 'PAUSED_AT_VERIFICATION';
  if (blocked) {
    return { status: QUEUE_STATUS.NEEDS_USER_AUTH, reason: run.manualAction || '页面需要人工登录或验证', runId: run.id || '' };
  }
  if (status === 'PAUSED_WITH_ERROR') {
    return { status: QUEUE_STATUS.FAILED, reason: result.error || run.manualAction || '真实采集运行失败', runId: run.id || '' };
  }
  const exactMatches = (run.candidates || []).filter((candidate) => candidate.searchIdentity?.status === 'IDENTITY_CANDIDATE' && !candidate.ruleExcluded)
    .sort((left, right) => (left.cardDisplayPriceMinor ?? Number.MAX_SAFE_INTEGER) - (right.cardDisplayPriceMinor ?? Number.MAX_SAFE_INTEGER));
  if (Array.isArray(run.candidates) && exactMatches.length === 0) {
    const fingerprint = scarcityEvidenceFingerprint(exactMatches);
    return {
      status: QUEUE_STATUS.SCARCE_MARKET_NO_MATCH,
      reason: '没有找到精确在售链接；系统已停止并说明原因',
      runId: run.id || '', lowestPriceMinor: null, comparison: compareFormalPrice(null, baseline), baseline,
      stopReason: '没有找到同时命中品牌与目标商品名的在售链接',
      blockedQuestion: '建议先只重采本商品；仍失败时可打开替代链接人工核对并填价',
      attemptCount: 1, lastEvidenceFingerprint: fingerprint, waitingForUserSince: nowIso(),
      review: { fingerprint: `${taskScope(task).key}|SCARCE|${fingerprint}`, ambiguity: true, scarcity: true,
        candidateRefs: [] },
    };
  }
  const lowest = lowestValidResult(result);
  const priceMinor = lowest?.assessment?.pageDisplayedCouponPriceMinor ?? null;
  const comparison = compareFormalPrice(priceMinor, baseline);
  const reviewRequired = Array.isArray(result.reviewRequired) ? result.reviewRequired : [];
  const autoApprovedRefs = (Array.isArray(result.valid) ? result.valid : []).map((entry) => {
    const detail = [...(run.detailProbes || [])].reverse().find((item) => item.candidateId === entry.candidateId);
    return { runId: run.id || '', candidateId: entry.candidateId, detailProbeId: detail?.id || '' };
  });
  const hasAmbiguity = reviewRequired.length > 0
    || ['TOPK_REVIEW_REQUIRED', 'PAUSED_AT_SORT'].includes(status)
    || (status.startsWith('PAUSED_') && status !== 'PAUSED_NO_CANDIDATE');
  if (Number.isInteger(priceMinor) && comparison.status === COMPARISON_STATUS.SAME && !hasAmbiguity) {
    return {
      status: QUEUE_STATUS.PRICE_UNCHANGED,
      reason: '身份、SKU、成色和公开单件拼单价均验证通过，价格未变化，不生成待入库记录',
      runId: run.id || '',
      lowestPriceMinor: priceMinor,
      comparison,
      baseline,
    };
  }
  if (Number.isInteger(priceMinor) || hasAmbiguity) {
    const candidateId = hasAmbiguity
      ? (reviewRequired[0]?.candidateId || lowest?.candidateId || '')
      : (lowest?.candidateId || '');
    const detail = [...(run.detailProbes || [])].reverse().find((item) => item.candidateId === candidateId);
    const ambiguityKey = hasAmbiguity ? 'AMBIGUOUS_REVIEW_REQUIRED' : '';
    return {
      status: QUEUE_STATUS.AWAITING_REVIEW,
      reason: hasAmbiguity ? '候选存在新的身份、SKU、成色、库存、排序或价格歧义，进入统一人工审核' : comparison.reason,
      runId: run.id || '',
      lowestPriceMinor: priceMinor,
      comparison,
      baseline,
      review: {
        fingerprint: resultFingerprint(task, priceMinor, ambiguityKey),
        candidateId,
        detailProbeId: detail?.id || '',
        ambiguity: hasAmbiguity,
        ambiguityCount: reviewRequired.length,
        candidateRefs: reviewRequired.map((entry) => {
          const candidateDetail = [...(run.detailProbes || [])].reverse().find((item) => item.candidateId === entry.candidateId);
          return { runId: run.id || '', candidateId: entry.candidateId, detailProbeId: candidateDetail?.id || '' };
        }),
        autoApprovedCandidateRefs: autoApprovedRefs,
      },
    };
  }
  if (['TOPK_FINISHED_NO_VALID_DETAIL', 'PAUSED_NO_CANDIDATE', 'PAUSED_AT_SEARCH'].includes(status)) {
    return { status: QUEUE_STATUS.NO_VALID_CANDIDATE, reason: run.manualAction || '本轮没有有效候选', runId: run.id || '', comparison };
  }
  return { status: QUEUE_STATUS.COMPLETED, reason: run.manualAction || status || '本轮运行已完成', runId: run.id || '', comparison };
}

class Gate0RunQueueStore {
  constructor(dataDir) {
    this.statePath = path.join(path.resolve(dataDir), 'gate0-run-queue.json');
    if (!fs.existsSync(this.statePath)) this.save(initialState());
    this.recoverInterruptedRun();
  }

  load() {
    const state = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
    if (state.schemaVersion !== SCHEMA_VERSION) throw new Error('日常监控队列数据版本不兼容');
    state.items ||= [];
    state.reviews ||= [];
    for (const item of state.items) item.platform = String(item.platform || 'PINDUODUO').toUpperCase();
    for (const review of state.reviews) review.platform = String(review.platform || 'PINDUODUO').toUpperCase();
    const latest = new Map();
    for (const review of state.reviews) {
      const key = `${review.taskId}|${review.platform}`;
      const previous = latest.get(key);
      if (!previous || String(review.createdAt || '') >= String(previous.createdAt || '')) latest.set(key, review);
    }
    for (const review of state.reviews) {
      review.manualOnlyRound = true;
      const newest = latest.get(`${review.taskId}|${review.platform}`);
      if (newest !== review && ['PENDING_REVIEW', 'REVIEW_CONFIRMED_PENDING_AUTHORIZATION'].includes(review.status)) {
        review.status = 'SUPERSEDED'; review.supersededBy = newest.id;
        review.activeCandidateRefs = []; review.activeAutoApprovedCandidateRefs = [];
      } else if (review.status !== 'SUPERSEDED') {
        const refs = [...activeCandidateRefs(review), ...activeAutoApprovedCandidateRefs(review)];
        review.activeCandidateRefs = refs.filter((ref, index) => refs.findIndex((other) => other.runId === ref.runId && other.candidateId === ref.candidateId) === index).slice(0, 3);
        review.activeAutoApprovedCandidateRefs = [];
      }
    }
    for (const item of state.items) {
      const retired = state.reviews.find(review => review.status === 'SUPERSEDED'
        && ((review.queueItemIds || []).includes(item.id) || item.reviewId === review.id));
      if (retired && item.status === QUEUE_STATUS.AWAITING_REVIEW) {
        item.status = QUEUE_STATUS.COMPLETED; item.reviewResolutionStatus = 'SUPERSEDED';
        item.reason = '旧轮次已退出当前审核，证据保留';
      }
    }
    state.candidateExclusions ||= [];
    state.productSemanticRules ||= [];
    state.dailyPlan = { enabled: false, preferredTime: '' };
    return state;
  }

  save(state) {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    const temporary = `${this.statePath}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    replaceStateFile(temporary, this.statePath);
  }

  snapshot() { return this.load(); }

  candidateRule(taskId, candidate) {
    const state = this.load();
    return [...state.candidateExclusions].reverse().find((rule) => exclusionMatches(rule, taskId, candidate)) || null;
  }

  applyCandidateRules(taskId, candidates = []) {
    return candidates.map((candidate) => {
      const rule = this.candidateRule(taskId, candidate);
      const state = this.load();
      const semanticRule = state.productSemanticRules.find((entry) => entry.active !== false && entry.monitorTaskId === taskId
        && entry.ruleType === 'ACCELERATED_VERSION_NON_TARGET' && /(加速版|加速形态|加速版带特典)/.test(String(candidate.title || '')));
      const matchedRule = rule || semanticRule;
      return matchedRule ? {
        ...candidate,
        ruleExcluded: true,
        decisionStatus: 'RULE_EXCLUDED',
        ruleReuseEvidence: { ruleId: matchedRule.id, excludedAt: matchedRule.createdAt, reason: matchedRule.reason, scope: matchedRule.monitorTaskId },
      } : candidate;
    });
  }

  normalizeReviewCandidateRefs(gate0State) {
    const state = this.load();
    const result = normalizePendingReviewCandidateRefs(state, gate0State);
    const reviewed = new Map();
    for (const review of state.reviews) for (const decision of review.candidateReviews || []) {
      if (!['APPROVE', 'REJECT', 'DELETE'].includes(decision.decision)) continue;
      const run = (gate0State.runs || []).find(entry => entry.id === decision.runId);
      const candidate = run?.candidates?.find(entry => entry.id === decision.candidateId);
      if (!candidate) continue;
      const identity = stableCandidateIdentity({ ...candidate, platform: review.platform });
      if (identity.stableUrl || identity.goodsId) reviewed.set(`${review.taskId}|${identity.platform}|${identity.key}`, { reviewId: review.id, decision });
    }
    for (const review of state.reviews.filter(entry => entry.status === REVIEW_STATUS.PENDING)) {
      const seen = new Set();
      const refs = [...activeCandidateRefs(review), ...activeAutoApprovedCandidateRefs(review)];
      const filtered = refs.filter(ref => {
        const run = (gate0State.runs || []).find(entry => entry.id === ref.runId);
        const candidate = run?.candidates?.find(entry => entry.id === ref.candidateId);
        const identity = stableCandidateIdentity({ ...candidate, id: ref.candidateId, platform: review.platform });
        const key = `${review.taskId}|${identity.platform}|${identity.key}`;
        const prior = reviewed.get(key);
        if (seen.has(key) || (prior && (prior.reviewId !== review.id || prior.decision.candidateId !== ref.candidateId))) return false;
        seen.add(key); return true;
      }).slice(0, 3);
      result.changed = assignIfChanged(review, 'activeCandidateRefs', filtered) || result.changed;
      result.changed = assignIfChanged(review, 'activeAutoApprovedCandidateRefs', []) || result.changed;
    }
    if (result.changed) this.save(state);
    return result;
  }

  recoverInterruptedRun() {
    const state = this.load();
    const interrupted = state.items.find((item) => item.id === state.activeItemId && item.status === QUEUE_STATUS.RUNNING);
    if (!interrupted) return;
    interrupted.status = QUEUE_STATUS.FAILED;
    interrupted.reason = '上次程序在运行中退出，已安全终止；可人工重试';
    interrupted.finishedAt = nowIso();
    state.activeItemId = null;
    this.save(state);
  }

  enqueueTasks(tasks, requestedBy = 'SELECTED') {
    const state = this.load();
    const eligible = (tasks || []).filter((task) => task && task.enabled !== false && task.status !== 'PAUSED');
    if (!eligible.length) throw new Error('没有可加入队列的已启用监控商品');
    const batchId = newId('batch');
    const added = [];
    const skipped = [];
    for (const task of eligible) {
      const duplicate = state.items.find((item) => item.taskId === task.id
        && ([QUEUE_STATUS.QUEUED, QUEUE_STATUS.RUNNING, QUEUE_STATUS.NEEDS_USER_AUTH].includes(item.status)
          || (item.waitingForUserSince && item.userRecheckAuthorized !== true)));
      if (duplicate) {
        skipped.push({ taskId: task.id, queueItemId: duplicate.id, reason: '该商品已经排队或等待人工验证' });
        continue;
      }
      const item = {
        id: newId('queue'),
        batchId,
        requestedBy,
        taskId: task.id,
        platform: String(task.platform || 'PINDUODUO').toUpperCase(),
        standardProductName: task.standardProductName,
        targetSku: task.targetSku || '',
        conditionExpectation: task.conditionExpectation || DEFAULT_CONDITION,
        status: QUEUE_STATUS.QUEUED,
        enqueuedAt: nowIso(),
        startedAt: '',
        finishedAt: '',
        runId: '',
        reviewId: '',
        reason: '等待串行执行',
        attempts: 0,
      };
      state.items.push(item);
      added.push(item);
    }
    this.save(state);
    return { batchId, added, skipped };
  }

  startNext() {
    const state = this.load();
    if (state.activeItemId) throw new Error('已有真实采集正在串行执行');
    const item = state.items.find((entry) => entry.status === QUEUE_STATUS.QUEUED);
    if (!item) return null;
    for (const review of state.reviews.filter((entry) => entry.taskId === item.taskId && entry.platform === item.platform)) {
      if (['PENDING_REVIEW', 'REVIEW_CONFIRMED_PENDING_AUTHORIZATION'].includes(review.status)) {
        review.status = 'SUPERSEDED'; review.supersededByQueueItem = item.id;
        review.activeCandidateRefs = []; review.activeAutoApprovedCandidateRefs = [];
      }
    }
    item.status = QUEUE_STATUS.RUNNING;
    item.startedAt = nowIso();
    item.attempts = Number(item.attempts || 0) + 1;
    item.reason = '正在使用同一浏览器档案进行可见采集';
    state.activeItemId = item.id;
    this.save(state);
    return item;
  }

  finish(itemId, outcome) {
    const state = this.load();
    const item = state.items.find((entry) => entry.id === itemId);
    if (!item) throw new Error('运行队列项不存在');
    item.status = outcome.status;
    item.runId = String(outcome.runId || item.runId || '');
    item.lowestPriceMinor = Number.isInteger(outcome.lowestPriceMinor) ? outcome.lowestPriceMinor : null;
    item.comparison = outcome.comparison || null;
    item.baseline = outcome.baseline || null;
    item.reason = String(outcome.reason || outcome.status);
    item.stopReason = String(outcome.stopReason || '');
    item.blockedQuestion = String(outcome.blockedQuestion || '');
    item.attemptCount = Number(outcome.attemptCount || item.attempts || 1);
    item.lastEvidenceFingerprint = String(outcome.lastEvidenceFingerprint || '');
    item.waitingForUserSince = String(outcome.waitingForUserSince || '');
    item.finishedAt = nowIso();
    if ([QUEUE_STATUS.AWAITING_REVIEW, QUEUE_STATUS.SCARCE_MARKET_NO_MATCH, QUEUE_STATUS.SCARCE_MARKET_LIMITED_MATCHES].includes(outcome.status)) {
      const fingerprint = outcome.review?.fingerprint || resultFingerprint(item, item.lowestPriceMinor, item.reason);
      let review = state.reviews.find((entry) => entry.fingerprint === fingerprint
        && entry.status === REVIEW_STATUS.PENDING
        && (entry.runIds || []).includes(item.runId));
      if (!review) {
        review = {
          id: newId('queue_review'),
          fingerprint,
          taskId: item.taskId,
          platform: item.platform,
          standardProductName: item.standardProductName,
          targetSku: item.targetSku,
          conditionExpectation: item.conditionExpectation,
          status: REVIEW_STATUS.PENDING,
          currentPriceMinor: item.lowestPriceMinor,
          formalPriceMinor: Number.isInteger(outcome.baseline?.priceMinor) ? outcome.baseline.priceMinor : null,
          comparison: outcome.comparison || null,
          reason: item.reason,
          ambiguity: Boolean(outcome.review?.ambiguity),
          runIds: [],
          queueItemIds: [],
          candidateRefs: [],
          activeCandidateRefs: [],
          activeAutoApprovedCandidateRefs: [],
          ingestAuthorized: false,
          formalIngestStatus: 'NOT_AUTHORIZED',
          createdAt: nowIso(),
          updatedAt: nowIso(),
          stopReason: String(outcome.stopReason || ''), blockedQuestion: String(outcome.blockedQuestion || ''),
          attemptCount: Number(outcome.attemptCount || 1), lastEvidenceFingerprint: String(outcome.lastEvidenceFingerprint || ''),
          waitingForUserSince: String(outcome.waitingForUserSince || ''), scarcity: Boolean(outcome.review?.scarcity),
        };
        state.reviews.push(review);
      }
      if (item.runId && !review.runIds.includes(item.runId)) review.runIds.push(item.runId);
      if (!review.queueItemIds.includes(item.id)) review.queueItemIds.push(item.id);
      const outcomeRefs = outcome.review?.candidateRefs || [{ runId: item.runId, candidateId: String(outcome.review?.candidateId || ''), detailProbeId: String(outcome.review?.detailProbeId || '') }];
      for (const candidateRef of outcomeRefs.filter((entry) => entry.candidateId)) {
        if (!review.candidateRefs.some((entry) => entry.runId === candidateRef.runId && entry.candidateId === candidateRef.candidateId)) review.candidateRefs.push(candidateRef);
      }
      review.activeCandidateRefs = outcomeRefs.filter((entry) => entry.candidateId).slice(0, 3);
      review.autoApprovedCandidateRefs ||= [];
      for (const candidateRef of (outcome.review?.autoApprovedCandidateRefs || []).filter((entry) => entry.candidateId)) {
        if (!review.autoApprovedCandidateRefs.some((entry) => entry.runId === candidateRef.runId && entry.candidateId === candidateRef.candidateId)) review.autoApprovedCandidateRefs.push(candidateRef);
      }
      review.activeAutoApprovedCandidateRefs = (outcome.review?.autoApprovedCandidateRefs || []).filter((entry) => entry.candidateId);
      review.archivedCandidateRefCount = Math.max(0, review.candidateRefs.length - review.activeCandidateRefs.length);
      review.updatedAt = nowIso();
      item.reviewId = review.id;
    }
    if (outcome.status === QUEUE_STATUS.PRICE_UNCHANGED) {
      for (const review of state.reviews) {
        const sameScope = review.taskId === item.taskId
          && normalize(review.targetSku) === normalize(item.targetSku)
          && review.conditionExpectation === item.conditionExpectation;
        const unresolvedAmbiguity = review.ambiguity === true || !Number.isInteger(review.currentPriceMinor);
        if (!sameScope || !unresolvedAmbiguity
          || ![REVIEW_STATUS.PENDING, REVIEW_STATUS.CONFIRMED].includes(review.status)) continue;
        review.status = REVIEW_STATUS.CLOSED_UNCHANGED;
        review.ingestAuthorized = false;
        review.formalIngestStatus = 'NOT_REQUIRED_PRICE_UNCHANGED';
        review.decisionNote = `后续运行 ${item.runId || '已验证运行'} 已消除原歧义，正式价格保持不变`;
        review.updatedAt = nowIso();
        for (const previous of state.items.filter((entry) => review.queueItemIds.includes(entry.id))) {
          previous.status = QUEUE_STATUS.PRICE_UNCHANGED;
          previous.reason = review.decisionNote;
          previous.lowestPriceMinor = item.lowestPriceMinor;
          previous.comparison = outcome.comparison;
          previous.baseline = outcome.baseline;
          previous.supersededByRunId = item.runId;
        }
      }
    }
    if (state.activeItemId === item.id) state.activeItemId = null;
    this.save(state);
    return item;
  }

  resolveFailure(itemId, candidate = null) {
    const state = this.load();
    const item = state.items.find(entry => entry.id === itemId);
    if (!item) throw new Error('失败项不存在');
    if (item.status === 'DISMISSED') return item;
    if (state.activeItemId === item.id || !['FAILED', 'CANCELLED', 'NO_VALID_CANDIDATE', 'SCARCE_MARKET_NO_MATCH', 'SCARCE_MARKET_LIMITED_MATCHES'].includes(item.status)) throw new Error('只能处理已停止的失败项');
    if (candidate) {
      const identity = stableCandidateIdentity({ ...candidate, platform: item.platform });
      if (!identity.stableUrl) throw new Error('没有可排除的稳定商品链接');
      if (!state.candidateExclusions.some(rule => rule.active !== false && exclusionMatches(rule, item.taskId, candidate))) {
        state.candidateExclusions.push({ id: newId('candidate_exclusion'), monitorTaskId: item.taskId,
          platform: identity.platform, goodsId: identity.goodsId, stableUrl: identity.stableUrl,
          reason: 'HUMAN_EXCLUDED_FAILED_LINK', operator: 'HUMAN', createdAt: nowIso(), active: true,
          sourceRunId: item.runId, sourceCandidateId: candidate.id, sourceQueueItemId: item.id });
      }
    } else {
      item.status = 'DISMISSED';
      item.manualResolution = { action: 'DISMISS_FAILURE', operator: 'HUMAN', at: nowIso(), originalReason: item.reason };
    }
    this.save(state);
    return item;
  }

  retry(itemId) {
    const state = this.load();
    const item = state.items.find((entry) => entry.id === itemId);
    if (!item) throw new Error('运行队列项不存在');
    if (![QUEUE_STATUS.NEEDS_USER_AUTH, QUEUE_STATUS.FAILED, QUEUE_STATUS.CANCELLED, QUEUE_STATUS.NO_VALID_CANDIDATE, QUEUE_STATUS.SCARCE_MARKET_NO_MATCH, QUEUE_STATUS.SCARCE_MARKET_LIMITED_MATCHES].includes(item.status)) throw new Error('该队列项当前不需要重试');
    item.status = QUEUE_STATUS.QUEUED;
    item.reason = '已人工处理现场，等待重新串行验证';
    item.startedAt = '';
    item.finishedAt = '';
    this.save(state);
    return item;
  }

  requestStop(reason = '用户要求终止本轮采集') {
    const state = this.load();
    const active = state.items.find((item) => item.id === state.activeItemId && item.status === QUEUE_STATUS.RUNNING);
    if (!active) return null;
    active.stopRequestedAt = nowIso();
    active.reason = String(reason);
    this.save(state);
    return active;
  }

  cancelQueued(reason = '用户终止本轮，尚未运行的任务已取消') {
    const state = this.load();
    const cancelled = [];
    for (const item of state.items) {
      if (item.status !== QUEUE_STATUS.QUEUED) continue;
      item.status = QUEUE_STATUS.CANCELLED;
      item.reason = String(reason);
      item.finishedAt = nowIso();
      cancelled.push(item.id);
    }
    if (cancelled.length) this.save(state);
    return cancelled;
  }

  decideReview(reviewId, decision, note = '') {
    const state = this.load();
    const review = state.reviews.find((entry) => entry.id === reviewId);
    if (!review) throw new Error('统一审核项不存在');
    if (review.status === 'SUPERSEDED') throw new Error('旧轮次已退出当前审核');
    if (review.status !== REVIEW_STATUS.PENDING) throw new Error('该审核项已处理');
    if (decision === 'CONFIRM') {
      review.status = REVIEW_STATUS.CONFIRMED;
      review.formalIngestStatus = 'NOT_AUTHORIZED';
      review.ingestAuthorized = false;
      review.decisionNote = String(note || '人工确认审核结果；尚未授权正式入库');
    } else if (decision === 'REJECT') {
      review.status = REVIEW_STATUS.REJECTED;
      review.formalIngestStatus = 'NOT_REQUIRED';
      review.ingestAuthorized = false;
      review.decisionNote = String(note || '人工排除本轮候选');
    } else {
      throw new Error('人工审核动作无效');
    }
    review.decidedAt = nowIso();
    review.updatedAt = review.decidedAt;
    for (const item of state.items.filter((entry) => review.queueItemIds.includes(entry.id))) {
      item.status = QUEUE_STATUS.COMPLETED;
      item.reason = decision === 'CONFIRM' ? '人工审核已完成；正式入库仍需逐条明确授权' : '人工审核已排除本轮候选';
    }
    this.save(state);
    return review;
  }

  decideCandidate(reviewId, candidateRef, decision, options = {}, gate0State = {}) {
    if (!Object.values(CANDIDATE_REVIEW_DECISION).includes(decision)) throw new Error('候选人工审核动作无效');
    if (decision === CANDIDATE_REVIEW_DECISION.REJECT && !REJECTION_REASONS.has(options.reason || 'OTHER')) throw new Error('不通过原因无效');
    const state = this.load();
    const review = state.reviews.find((entry) => entry.id === reviewId);
    if (!review) throw new Error('统一审核项不存在');
    if (review.status === 'SUPERSEDED') throw new Error('旧轮次已退出当前审核');
    const previousDecision = (review.candidateReviews || []).find((entry) => entry.runId === candidateRef.runId && entry.candidateId === candidateRef.candidateId);
    if (previousDecision && ['APPROVE', 'REJECT', 'DELETE'].includes(previousDecision.decision)) {
      if (previousDecision.decision === decision) return review;
      throw new Error('该候选已经审核，不能重复改判');
    }
    if (review.ingestAuthorized === true || String(review.formalIngestStatus || '').startsWith('INGESTED')) {
      throw new Error('该审核已经正式入库，不能修改候选决定');
    }
    const ref = activeCandidateRefs(review).find((entry) => entry.runId === candidateRef.runId && entry.candidateId === candidateRef.candidateId);
    if (!ref) throw new Error('候选不属于该审核项');
    const run = (gate0State.runs || []).find((entry) => entry.id === ref.runId);
    const candidate = (run?.candidates || []).find((entry) => entry.id === ref.candidateId)
      || (decision === 'DELETE' ? { id: ref.candidateId, platform: review.platform } : null);
    const detail = [...(run?.detailProbes || [])].reverse().find((entry) => entry.candidateId === ref.candidateId) || {};
    if (!candidate) throw new Error('候选来源证据缺失');
    const identity = stableCandidateIdentity(candidate);
    state.reviewedLinks ||= [];
    const priorLink = state.reviewedLinks.find((entry) => entry.taskId === review.taskId && entry.platform === identity.platform && entry.key === identity.key);
    if (identity.key && priorLink) throw new Error('该稳定链接已经审核');
    if (decision === 'APPROVE' && (!Number.isInteger(options.priceMinor ?? detail.assessment?.pageDisplayedCouponPriceMinor)
      || (options.priceMinor ?? detail.assessment?.pageDisplayedCouponPriceMinor) <= 0 || !identity.stableUrl)) throw new Error('通过前必须填写有效价格并保留稳定链接');
    const fingerprint = evidenceFingerprint(candidate, detail);
    review.candidateReviews ||= [];
    const record = {
      runId: ref.runId, candidateId: ref.candidateId, detailProbeId: ref.detailProbeId || detail.id || '',
      decision, reason: decision === CANDIDATE_REVIEW_DECISION.REJECT ? (options.reason || 'OTHER') : '',
      priceMinor: options.priceMinor ?? detail.assessment?.pageDisplayedCouponPriceMinor ?? null,
      poolStatus: decision === 'APPROVE' && options.requirePool === true ? 'PENDING' : '',
      note: String(options.note || ''), operator: 'HUMAN', decidedAt: nowIso(), sourceEvidenceFingerprint: fingerprint,
      frozen: decision === CANDIDATE_REVIEW_DECISION.DEFER,
    };
    const priorIndex = review.candidateReviews.findIndex((entry) => entry.runId === ref.runId && entry.candidateId === ref.candidateId);
    if (priorIndex >= 0) {
      review.candidateReviewHistory ||= [];
      review.candidateReviewHistory.push({
        ...review.candidateReviews[priorIndex],
        supersededAt: record.decidedAt,
        supersededByDecision: decision,
      });
      review.candidateReviews[priorIndex] = record;
    } else review.candidateReviews.push(record);
    if (['REJECT', 'DELETE'].includes(decision)) {
      if (!identity.goodsId && !identity.stableUrl) {
        record.exclusionNotCreatedReason = '本轮未保留稳定链接或商品ID；拒绝决定已保存，但无法建立跨轮链接排除';
      } else {
        const existing = state.candidateExclusions.find((rule) => rule.active !== false && exclusionMatches(rule, review.taskId, candidate));
        if (!existing) state.candidateExclusions.push({
          id: newId('candidate_exclusion'), monitorTaskId: review.taskId, platform: identity.platform,
          goodsId: identity.goodsId, stableUrl: identity.stableUrl, targetSku: review.targetSku || '',
          reason: options.reason || 'OTHER', note: String(options.note || ''), operator: 'HUMAN', createdAt: nowIso(), active: true,
          sourceReviewId: review.id, sourceRunId: ref.runId, sourceCandidateId: ref.candidateId,
        });
      }
    }
    if (identity.key && ['APPROVE', 'REJECT', 'DELETE'].includes(decision)) state.reviewedLinks.push({
      taskId: review.taskId, platform: identity.platform, key: identity.key, decision, reviewId, decidedAt: record.decidedAt,
    });
    if (decision === CANDIDATE_REVIEW_DECISION.REJECT && options.reason === 'ACCELERATED_VERSION') {
      state.productSemanticRules ||= [];
      if (!state.productSemanticRules.some((rule) => rule.active !== false && rule.monitorTaskId === review.taskId && rule.ruleType === 'ACCELERATED_VERSION_NON_TARGET')) {
        state.productSemanticRules.push({ id: newId('product_semantic_rule'), monitorTaskId: review.taskId, platform: identity.platform, ruleType: 'ACCELERATED_VERSION_NON_TARGET', sourceText: '加速版/加速形态', targetMeaning: 'NON_TARGET_BASE_VERSION_DELUXE_BRANCH', reason: '加速版属于豪华/非目标基础款', operator: 'HUMAN', createdAt: nowIso(), active: true, sourceReviewId: review.id, sourceRunId: ref.runId, sourceCandidateId: ref.candidateId });
      }
    }
    if (priorIndex >= 0 && decision !== CANDIDATE_REVIEW_DECISION.REJECT) {
      for (const rule of [...state.candidateExclusions, ...state.productSemanticRules]) {
        if (rule.active === false || rule.sourceReviewId !== review.id
          || rule.sourceRunId !== ref.runId || rule.sourceCandidateId !== ref.candidateId) continue;
        rule.active = false;
        rule.restoredAt = record.decidedAt;
        rule.restoredBy = 'HUMAN_DECISION_CHANGE';
      }
    }
    const resolution = deriveCandidateReviewResolution(review, gate0State);
    applyCandidateReviewResolution(state, review, resolution);
    review.decidedAt = record.decidedAt;
    review.reviewCoordinatedAt = record.decidedAt;
    review.updatedAt = record.decidedAt;
    this.save(state);
    return review;
  }

  reconcileCandidateReviews(gate0State = {}, reviewId = '') {
    const state = this.load();
    const results = [];
    let changed = false;
    for (const review of state.reviews) {
      if (reviewId && review.id !== reviewId) continue;
      if (review.status === 'SUPERSEDED' || review.status === 'REVIEW_COMPLETE') continue;
      const hasCandidateEvidence = (review.candidateRefs || []).length || (review.autoApprovedCandidateRefs || []).length;
      if (!hasCandidateEvidence && review.status !== REVIEW_STATUS.PENDING) continue;
      if (review.ingestAuthorized === true || String(review.formalIngestStatus || '').startsWith('INGESTED')) {
        results.push({ reviewId: review.id, changed: false, skipped: 'ALREADY_INGESTED' });
        continue;
      }
      const resolution = deriveCandidateReviewResolution(review, gate0State);
      const reviewChanged = applyCandidateReviewResolution(state, review, resolution);
      if (reviewChanged) {
        const timestamp = nowIso();
        review.reviewCoordinatedAt = timestamp;
        review.updatedAt = timestamp;
        changed = true;
      }
      results.push({
        reviewId: review.id,
        changed: reviewChanged,
        status: resolution.status,
        reason: resolution.reason,
        summary: resolution.summary,
      });
    }
    if (changed) this.save(state);
    return { changed, results };
  }

  markPoolApplied(reviewId, ref, pool, gate0State) {
    const state = this.load();
    const review = state.reviews.find(entry => entry.id === reviewId);
    const record = review?.candidateReviews?.find(entry => entry.runId === ref.runId && entry.candidateId === ref.candidateId);
    if (!record || record.decision !== 'APPROVE') throw new Error('人工通过记录不存在');
    record.poolStatus = 'APPLIED'; record.poolActionKey = pool.action_key; record.poolOutcome = pool.outcome;
    applyCandidateReviewResolution(state, review, deriveCandidateReviewResolution(review, gate0State));
    if (review.candidateReviewSummary?.pendingCount === 0) review.status = 'REVIEW_COMPLETE';
    this.save(state);
    return review;
  }

  markFormalPriceIngested(reviewId, formalRecord = {}, mode = 'AUTO_AFTER_REVIEW') {
    const state = this.load();
    const review = state.reviews.find((entry) => entry.id === reviewId);
    if (!review) throw new Error('统一审核项不存在');
    if (String(review.formalIngestStatus || '').startsWith('INGESTED') && mode !== 'MANUAL_ADJUSTMENT') return review;
    if (!Number.isInteger(formalRecord.priceMinor) || formalRecord.priceMinor <= 0) throw new Error('正式入库价格无效');
    if (mode === 'MANUAL_ADJUSTMENT' && review.formalRecord) {
      review.formalRecordHistory ||= [];
      review.formalRecordHistory.push({ ...review.formalRecord, supersededAt: nowIso(), supersededBy: formalRecord.recordId });
    }
    review.status = ['MANUAL_EXCEPTION', 'MANUAL_ADJUSTMENT'].includes(mode) ? REVIEW_STATUS.MANUAL_PRICE : REVIEW_STATUS.INGESTED;
    review.ingestAuthorized = true;
    review.formalIngestStatus = mode === 'MANUAL_ADJUSTMENT' ? 'INGESTED_MANUAL_ADJUSTMENT'
      : mode === 'MANUAL_EXCEPTION' ? 'INGESTED_MANUAL_EXCEPTION' : 'INGESTED_AUTO_AFTER_REVIEW';
    review.formalRecord = { ...formalRecord };
    review.currentPriceMinor = formalRecord.priceMinor;
    review.ingestedAt = nowIso();
    review.updatedAt = review.ingestedAt;
    review.reviewResolutionReason = mode === 'MANUAL_ADJUSTMENT'
      ? '正式价格已由人工追加调整；原价格记录和审核证据保留'
      : mode === 'MANUAL_EXCEPTION' ? '异常价格已由人工核对并写入；原异常证据保留'
      : '人工待审项已全部处理，系统已取有效候选最低价写入正式价格';
    for (const item of state.items.filter((entry) => (review.queueItemIds || []).includes(entry.id))) {
      item.status = QUEUE_STATUS.COMPLETED;
      item.lowestPriceMinor = formalRecord.priceMinor;
      item.reason = review.reviewResolutionReason;
      item.formalPriceWriteStatus = review.formalIngestStatus;
    }
    this.save(state);
    return review;
  }

  markQueueManualPrice(queueItemId, formalRecord = {}) {
    const state = this.load();
    const item = state.items.find((entry) => entry.id === queueItemId);
    if (!item) throw new Error('运行队列项不存在');
    if (!Number.isInteger(formalRecord.priceMinor) || formalRecord.priceMinor <= 0) throw new Error('人工价格无效');
    item.status = QUEUE_STATUS.COMPLETED;
    item.lowestPriceMinor = formalRecord.priceMinor;
    item.formalPriceWriteStatus = 'INGESTED_MANUAL_EXCEPTION';
    item.manualPriceRecord = { ...formalRecord };
    item.reason = '异常价格已由人工核对并写入；原失败原因与证据保留';
    item.finishedAt = nowIso();
    this.save(state);
    return item;
  }

  restoreCandidateExclusion(ruleId) {
    const state = this.load();
    const rule = state.candidateExclusions.find((entry) => entry.id === ruleId);
    if (!rule) throw new Error('排除规则不存在');
    rule.active = false; rule.restoredAt = nowIso(); rule.restoredBy = 'HUMAN';
    this.save(state);
    return rule;
  }

  requestCandidateRecheck(reviewId, candidateRef, gate0State = {}) {
    const state = this.load();
    const review = state.reviews.find((entry) => entry.id === reviewId);
    const record = review?.candidateReviews?.find((entry) => entry.runId === candidateRef.runId && entry.candidateId === candidateRef.candidateId);
    if (!record || record.decision !== CANDIDATE_REVIEW_DECISION.DEFER) throw new Error('该候选未处于稍后审核状态');
    record.frozen = false; record.recheckRequestedAt = nowIso(); record.recheckRequestedBy = 'HUMAN';
    review.updatedAt = nowIso(); this.save(state); return record;
  }

  refreshDeferredEvidence(reviewId, gate0State = {}) {
    const state = this.load();
    const review = state.reviews.find((entry) => entry.id === reviewId);
    if (!review) return [];
    const changed = [];
    for (const record of review.candidateReviews || []) {
      if (record.decision !== CANDIDATE_REVIEW_DECISION.DEFER || record.frozen === false) continue;
      const run = (gate0State.runs || []).find((entry) => entry.id === record.runId);
      const candidate = (run?.candidates || []).find((entry) => entry.id === record.candidateId);
      const detail = [...(run?.detailProbes || [])].reverse().find((entry) => entry.candidateId === record.candidateId) || {};
      if (!candidate) continue;
      const current = evidenceFingerprint(candidate, detail);
      if (record.sourceEvidenceFingerprint && current !== record.sourceEvidenceFingerprint) {
        record.frozen = false; record.evidenceChangedAt = nowIso(); record.changedEvidenceFingerprint = current;
        changed.push(record.candidateId);
      }
    }
    if (changed.length) { review.updatedAt = nowIso(); this.save(state); }
    return changed;
  }

  recordScarcityResponse(reviewId, { referenceUrl = '', note = '', confirmLimitedMarket = false } = {}) {
    const state = this.load();
    const review = state.reviews.find((entry) => entry.id === reviewId);
    if (!review || !review.scarcity || review.status !== REVIEW_STATUS.PENDING) throw new Error('该审核不是待确认的稀缺市场结果');
    if (!String(referenceUrl).trim() && !confirmLimitedMarket) throw new Error('请补充参考链接，或确认平台确实只有这些');
    review.scarcityResponse = { referenceUrl: String(referenceUrl).trim(), note: String(note || ''), confirmLimitedMarket: Boolean(confirmLimitedMarket), operator: 'HUMAN', recordedAt: nowIso() };
    review.updatedAt = nowIso();
    this.save(state);
    return review;
  }

  includeCandidateForManualReview(reviewId, candidateRef, gate0State = {}) {
    const state = this.load();
    const review = state.reviews.find((entry) => entry.id === reviewId);
    if (!review || review.status !== REVIEW_STATUS.PENDING) throw new Error('该审核项当前不能增加候选');
    const run = (gate0State.runs || []).find((entry) => entry.id === candidateRef.runId);
    const candidate = (run?.candidates || []).find((entry) => entry.id === candidateRef.candidateId);
    if (!candidate) throw new Error('未纳入候选来源证据缺失');
    const activeRefs = activeCandidateRefs(review);
    const alreadyActive = activeRefs.some((entry) => entry.runId === candidateRef.runId && entry.candidateId === candidateRef.candidateId);
    if (!alreadyActive && activeRefs.length >= 3) throw new Error('本轮最多审核3条链接，请先完成当前候选');
    const includedRef = { runId: candidateRef.runId, candidateId: candidateRef.candidateId, detailProbeId: '' };
    if (!(review.candidateRefs || []).some((entry) => entry.runId === candidateRef.runId && entry.candidateId === candidateRef.candidateId)) {
      review.candidateRefs.push(includedRef);
    }
    if (!alreadyActive) review.activeCandidateRefs = [...activeRefs, includedRef];
    review.manualIncludedCandidateRefs ||= [];
    if (!review.manualIncludedCandidateRefs.some((entry) => entry.runId === candidateRef.runId && entry.candidateId === candidateRef.candidateId)) review.manualIncludedCandidateRefs.push({ runId: candidateRef.runId, candidateId: candidateRef.candidateId, detailProbeId: '' });
    review.updatedAt = nowIso(); this.save(state); return review;
  }

  reconcileBaseline(task, baseline) {
    if (!baseline?.comparable || !Number.isInteger(baseline.priceMinor)) return [];
    const state = this.load();
    const scope = taskScope(task);
    const closed = [];
    let changed = false;
    for (const review of state.reviews) {
      const sameScope = review.taskId === task.id
        && normalize(review.targetSku) === normalize(scope.targetSku)
        && review.conditionExpectation === scope.condition;
      if (sameScope && review.status === REVIEW_STATUS.CLOSED_UNCHANGED) {
        for (const item of state.items.filter((entry) => review.queueItemIds.includes(entry.id))) {
          item.status = QUEUE_STATUS.PRICE_UNCHANGED;
          item.lowestPriceMinor = baseline.priceMinor;
          item.comparison = { status: COMPARISON_STATUS.SAME, deltaMinor: 0, deltaPercent: 0, reason: '后续验证确认正式价格未变化' };
          item.baseline = baseline;
          changed = true;
        }
      }
      if (review.taskId !== task.id || normalize(review.targetSku) !== normalize(scope.targetSku)
        || review.conditionExpectation !== scope.condition || review.currentPriceMinor !== baseline.priceMinor
        || review.ambiguity === true
        || ![REVIEW_STATUS.PENDING, REVIEW_STATUS.CONFIRMED].includes(review.status)) continue;
      review.status = REVIEW_STATUS.CLOSED_UNCHANGED;
      review.ingestAuthorized = false;
      review.formalIngestStatus = 'NOT_REQUIRED_PRICE_UNCHANGED';
      review.decisionNote = '正式价格已经相同，验证完成且不再等待入库';
      review.updatedAt = nowIso();
      for (const item of state.items.filter((entry) => review.queueItemIds.includes(entry.id))) {
        item.status = QUEUE_STATUS.PRICE_UNCHANGED;
        item.reason = review.decisionNote;
      }
      closed.push(review.id);
      changed = true;
    }
    if (changed) this.save(state);
    return closed;
  }
}

module.exports = {
  Gate0RunQueueStore,
  QUEUE_STATUS,
  COMPARISON_STATUS,
  REVIEW_STATUS,
  initialState,
  taskScope,
  resultFingerprint,
  compareFormalPrice,
  resolveFormalBaseline,
  buildRunOutcome,
  normalizePendingReviewCandidateRefs,
  CANDIDATE_REVIEW_DECISION,
  REJECTION_REASONS,
  stableCandidateIdentity,
  evidenceFingerprint,
  candidateEvidenceForReviewRef,
  deriveCandidateReviewResolution,
  applyCandidateReviewResolution,
  scarcityEvidenceFingerprint,
  exclusionMatches,
};
