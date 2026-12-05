'use strict';

(function exposeReviewPanelModel(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CollectorReviewPanelModel = api;
}(typeof globalThis === 'object' ? globalThis : this, () => {
  const ACTIONS = Object.freeze({ APPROVE: 'APPROVE', REJECT: 'REJECT', DELETE: 'DELETE', DEFER: 'DEFER', RECHECK: 'RECHECK' });
  const REJECTION_REASONS = Object.freeze([
    ['ACCELERATED_VERSION', '加速版'], ['DELUXE_VERSION', '豪华版'], ['LIMITED_VERSION', '限定版'],
    ['ACCESSORY_OR_BASE', '配件/地台'], ['CONDITION_MISMATCH', '成色不符'], ['TARGET_SKU_MISMATCH', '目标 SKU 不符'],
    ['PRODUCT_IDENTITY_MISMATCH', '商品身份不符'], ['PRICE_OUTLIER', '价格偏高'], ['OTHER', '其他'],
  ]);
  const CONDITION_LABELS = { NEW_UNOPENED: '全新未拆封', OPENED_OR_USED: '已拆或二手', UNKNOWN: '成色未知' };
  const STOCK_LABELS = { IN_STOCK_CONFIRMED: '有现货', IN_STOCK_LOW: '有现货，库存较少', OUT_OF_STOCK: '已售罄', UNKNOWN: '库存未知' };
  const humanText = (value) => String(value || '').replace(/库存\s*UNKNOWN/g, '库存未知').replace(/UNKNOWN/g, '未知');
  const integerPrice = (value) => Number.isInteger(value) && value > 0;
  const validSourceUrl = (value) => /^https?:\/\//i.test(String(value || ''));

  function latestFormalPrice(history = {}) {
    if (history.pricePool?.managed) return history.pricePool.formal_price_cents;
    const records = Array.isArray(history.records) ? history.records : [];
    const prices = records.filter((record) => (record.record_kind || 'price') === 'price');
    const candidates = prices.length ? prices : records;
    return candidates.length ? Number(candidates[candidates.length - 1].price_cents) : null;
  }

  function buildReviewPanelModel({ review = {}, runs = [], history = {}, exclusions = [] } = {}) {
    const problems = [];
    const availableRuns = Array.isArray(runs) ? runs.filter(Boolean) : [];
    const refs = Array.isArray(review.activeCandidateRefs)
      ? review.activeCandidateRefs
      : Array.isArray(review.candidateRefs) ? review.candidateRefs.slice(-3) : [];
    const savedReviews = new Map((review.candidateReviews || []).map((entry) => [`${entry.runId}|${entry.candidateId}`, entry]));
    const candidateCards = refs.map((ref) => {
      const run = availableRuns.find((entry) => String(entry.id) === String(ref.runId));
      const candidate = (run?.candidates || []).find((entry) => entry.id === ref.candidateId);
      const detail = [...(run?.detailProbes || [])].reverse().find((entry) => entry.candidateId === ref.candidateId && (!ref.detailProbeId || entry.id === ref.detailProbeId));
      const automatic = (run?.candidateDecisions || []).find((entry) => entry.candidateId === ref.candidateId);
      const saved = savedReviews.get(`${ref.runId}|${ref.candidateId}`) || null;
      const sourceUrl = String(candidate?.url || '');
      const goodsId = String(candidate?.goodsId || candidate?.productId || '');
      const activeExclusion = exclusions.find((entry) => entry.active !== false && entry.monitorTaskId === review.taskId
        && ((entry.goodsId && entry.goodsId === candidate?.goodsId) || (entry.stableUrl && entry.stableUrl === candidate?.url)));
      return {
        ref: { runId: String(ref.runId || ''), candidateId: String(ref.candidateId || ''), detailProbeId: String(ref.detailProbeId || detail?.id || '') },
        title: String(candidate?.title || '候选标题缺失'),
        cardPriceMinor: integerPrice(candidate?.cardDisplayPriceMinor) ? candidate.cardDisplayPriceMinor : null,
        finalPriceMinor: integerPrice(detail?.assessment?.pageDisplayedCouponPriceMinor) ? detail.assessment.pageDisplayedCouponPriceMinor : null,
        skuText: String(detail?.assessment?.selectedSkuText || detail?.raw?.selectedSkuText || candidate?.skuText || '未识别'),
        versionText: String(detail?.assessment?.versionText || candidate?.versionText || automatic?.versionText || '未识别'),
        stockLabel: STOCK_LABELS[detail?.assessment?.stockStatus || 'UNKNOWN'] || '库存需人工核对',
        automaticReason: humanText(automatic?.reason || review.reason || '候选需要人工核对'),
        priceCaptureReason: humanText(detail?.assessment?.reason || automatic?.reason || (detail ? '详情证据未提供可确认的有效单价' : '本轮没有取得该候选的详情价格证据')),
        brandEvidence: String(candidate?.searchIdentity?.matchedBrandAnchor || (candidate?.searchIdentity?.brandMatched ? '品牌锚点已命中' : '品牌锚点未命中')),
        productEvidence: String(candidate?.searchIdentity?.matchedCoreAlias || (candidate?.searchIdentity?.coreMatched ? '目标商品名已命中' : '目标商品名未命中')),
        evidence: {
          run: String(ref.runId || ''), candidate: String(ref.candidateId || ''), detail: String(ref.detailProbeId || detail?.id || ''),
          sourceUrl, goodsId,
          sourceAddressStatus: sourceUrl || goodsId ? 'AVAILABLE' : 'NOT_CAPTURED',
          sourceAddressText: sourceUrl ? '已保留稳定商品链接' : goodsId ? `已保留商品ID：${goodsId}` : '本轮未保留稳定商品地址',
        },
        savedReview: saved,
        frozen: saved?.decision === ACTIONS.DEFER && saved?.frozen !== false,
        ruleExclusion: activeExclusion ? { id: activeExclusion.id, reason: activeExclusion.reason, reusedAt: activeExclusion.createdAt } : null,
        missingEvidence: !run || !candidate,
      };
    });
    const notIncluded = availableRuns.flatMap((run) => (run.candidateDecisions || [])
      .filter((entry) => ['NOT_INCLUDED', 'RULE_EXCLUDED'].includes(entry.status))
      .map((entry) => {
        const candidate = (run.candidates || []).find((item) => item.id === entry.candidateId) || {};
        return { runId: run.id, candidateId: entry.candidateId, title: candidate.title || '标题缺失', url: candidate.url || '', cardPriceMinor: candidate.cardDisplayPriceMinor ?? null, reason: entry.reason };
      }));
    if (!candidateCards.length) problems.push('没有可逐条审核的候选引用');
    if (candidateCards.some((card) => card.missingEvidence)) problems.push('部分候选的运行或详情证据缺失');
    const alreadyIngested = String(review.formalIngestStatus || '').startsWith('INGESTED');
    if (review.status === 'PENDING_REVIEW' && (review.ingestAuthorized === true || alreadyIngested)) problems.push('待审状态与正式入库状态冲突');
    const formalFromHistory = latestFormalPrice(history);
    const formalPriceMinor = integerPrice(review.formalPriceMinor) ? review.formalPriceMinor : formalFromHistory;
    if (history.matched !== true || !integerPrice(formalFromHistory)) problems.push('未找到唯一正式价格历史');
    if (integerPrice(review.formalPriceMinor) && integerPrice(formalFromHistory) && review.formalPriceMinor !== formalFromHistory) problems.push('审核基线与正式价格历史冲突');
    const unresolved = review.status === 'SUPERSEDED' ? [] : candidateCards.filter((card) => !card.savedReview || card.savedReview.decision === ACTIONS.DEFER || card.savedReview.poolStatus === 'PENDING');
    const approved = candidateCards.filter((card) => card.savedReview?.decision === ACTIONS.APPROVE);
    const handledCount = candidateCards.length - unresolved.length;
    const unsafeApproved = approved.filter((card) => !integerPrice(card.finalPriceMinor) || !validSourceUrl(card.evidence.sourceUrl));
    if (unsafeApproved.length) problems.push(`${unsafeApproved.length} 个已通过候选缺少可验证的详情价格或稳定商品链接`);
    return {
      reviewId: String(review.id || ''), taskId: String(review.taskId || ''), queueItemId: String((review.queueItemIds || []).slice(-1)[0] || ''), productName: String(review.standardProductName || '未识别商品'), targetSku: String(review.targetSku || '未指定 SKU'),
      conditionLabel: CONDITION_LABELS[review.conditionExpectation] || '成色需人工核对', formalPriceMinor: integerPrice(formalPriceMinor) ? formalPriceMinor : null,
      candidateCards, activeCandidate: unresolved[0] || null,
      completedCandidateCards: candidateCards.filter((card) => card.savedReview && card.savedReview.decision !== ACTIONS.DEFER),
      problems: [...new Set(problems)], pendingCount: unresolved.length, handledCount, approvedCount: approved.length,
      archivedCandidateRefCount: Number(review.archivedCandidateRefCount || 0),
      notIncluded,
      status: String(review.status || ''), ingestAuthorized: review.ingestAuthorized === true, formalIngestStatus: String(review.formalIngestStatus || 'NOT_AUTHORIZED'),
      ingestedPriceMinor: integerPrice(review.formalRecord?.priceMinor) ? review.formalRecord.priceMinor : null,
      hasUnsafeApprovedPrice: unsafeApproved.length > 0,
      restorationNotice: review.restorationReason ? `已恢复待审：${review.restorationReason}` : '',
      stopReason: String(review.stopReason || ''), blockedQuestion: String(review.blockedQuestion || ''),
      attemptCount: Number(review.attemptCount || 0), lastEvidenceFingerprint: String(review.lastEvidenceFingerprint || ''),
      waitingForUserSince: String(review.waitingForUserSince || ''), scarcity: Boolean(review.scarcity),
      resolutionReason: String(review.reviewResolutionReason || ''),
      knowledgeNotice: review.taskId === 'monitor_1788082094523_a8622581' ? '用户知识提示：¥315 与 ¥335 候选属于“加速版”，在本商品中是豪华/非基础款。请你逐条亲自选择，系统不会代填。' : '',
      canFinalize: unresolved.length === 0 && approved.length >= 1 && unsafeApproved.length === 0 && problems.length === 0,
    };
  }

  function decisionForAction(action, card = {}, fields = {}) {
    if (!Object.values(ACTIONS).includes(action)) return { error: '未知候选审核动作' };
    if (card.missingEvidence && action === ACTIONS.APPROVE) return { error: '候选来源证据缺失，不能保存决定' };
    const reason = action === ACTIONS.REJECT ? (fields.reason || 'OTHER') : '';
    if (action === ACTIONS.REJECT && !REJECTION_REASONS.some(([code]) => code === reason)) return { error: '不通过状态无效' };
    return { decision: action, reason, note: fields.note || '', stopCollecting: [ACTIONS.REJECT, ACTIONS.DELETE].includes(action) || fields.stopCollecting === true };
  }

  return { ACTIONS, REJECTION_REASONS, buildReviewPanelModel, decisionForAction };
}));
