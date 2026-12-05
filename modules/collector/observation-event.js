'use strict';

const crypto = require('node:crypto');

const TERMINAL_QUEUE_STATUSES = new Set([
  'NEEDS_USER_AUTH', 'AWAITING_REVIEW', 'PRICE_UNCHANGED', 'NO_VALID_CANDIDATE',
  'FAILED', 'COMPLETED', 'SCARCE_MARKET_NO_MATCH', 'SCARCE_MARKET_LIMITED_MATCHES',
]);

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function safeCandidateEvidence(run = {}, priceCents = null, preferredRef = null) {
  if (!priceCents) return { stockStatus: '', candidateUrl: '', goodsId: '', candidateId: '', detailProbeId: '', sourceAddressStatus: 'NOT_CAPTURED' };
  const detail = [...(run.detailProbes || [])].reverse().find((entry) => (
    preferredRef?.candidateId
      ? entry.candidateId === preferredRef.candidateId
        && (!preferredRef.detailProbeId || entry.id === preferredRef.detailProbeId)
      : entry.assessment?.pageDisplayedCouponPriceMinor === priceCents
  ));
  const candidate = (run.candidates || []).find((entry) => entry.id === detail?.candidateId);
  const candidateUrl = String(candidate?.url || '');
  const goodsId = String(candidate?.goodsId || candidate?.productId || '');
  return {
    stockStatus: String(detail?.assessment?.stockStatus || ''),
    candidateUrl,
    goodsId,
    candidateId: String(candidate?.id || ''),
    detailProbeId: String(detail?.id || ''),
    sourceAddressStatus: candidateUrl || goodsId ? 'AVAILABLE' : 'NOT_CAPTURED',
  };
}

function buildObservationEvent({ item = {}, task = {}, run = {}, review = {} }) {
  const runId = String(item.runId || run.id || '').trim();
  const status = String(item.status || '');
  if (!runId || !TERMINAL_QUEUE_STATUSES.has(status)) return null;
  const lowestSafePriceCents = positiveInteger(item.lowestPriceMinor);
  const baselinePriceCents = positiveInteger(item.baseline?.priceMinor);
  const comparison = item.comparison || {};
  const safeEvidence = safeCandidateEvidence(run, lowestSafePriceCents, item.reviewApprovedCandidateRef || null);
  const eventDigest = crypto.createHash('sha256').update(runId).digest('hex').slice(0, 20);
  const pendingReview = status === 'AWAITING_REVIEW' || status.startsWith('SCARCE_MARKET_');
  const formalPriceWriteStatus = review.id
    ? String(review.formalIngestStatus || 'NOT_AUTHORIZED')
    : status === 'PRICE_UNCHANGED' ? 'NOT_REQUIRED_PRICE_UNCHANGED' : 'NOT_WRITTEN_OBSERVATION_ONLY';
  return {
    eventId: `monitor_detection_${eventDigest}`,
    runId,
    monitorTaskId: String(item.taskId || task.id || run.monitorTaskId || ''),
    productName: String(item.standardProductName || task.standardProductName || run.productName || ''),
    platform: String(run.platform || task.platform || item.platform || 'PINDUODUO').toUpperCase(),
    completedAt: String(item.finishedAt || run.updatedAt || run.createdAt || new Date().toISOString()),
    runResult: String(item.reviewSourceQueueStatus || status),
    lowestSafePriceCents,
    lowestSafeCandidateUrl: safeEvidence.candidateUrl,
    formalBaselinePriceCents: baselinePriceCents,
    priceChangeStatus: String(comparison.status || 'UNCOMPARABLE'),
    priceChangeCents: Number.isInteger(comparison.deltaMinor) ? comparison.deltaMinor : null,
    priceChangePercent: Number.isFinite(comparison.deltaPercent) ? comparison.deltaPercent : null,
    stockStatus: safeEvidence.stockStatus,
    pendingReview,
    exceptionReason: String(item.reason || item.stopReason || ''),
    evidenceReference: JSON.stringify({
      queueItemId: String(item.id || ''), runId, reviewId: String(item.reviewId || review.id || ''),
      candidateId: safeEvidence.candidateId, detailProbeId: safeEvidence.detailProbeId,
      candidateRefs: Array.isArray(review.candidateRefs) ? review.candidateRefs : [],
      sourceAddressStatus: safeEvidence.sourceAddressStatus,
      goodsId: safeEvidence.goodsId,
      reviewResolutionStatus: String(item.reviewResolutionStatus || review.status || ''),
      approvedCandidateEvidence: Array.isArray(review.approvedCandidateEvidence) ? review.approvedCandidateEvidence : [],
    }),
    formalPriceWriteStatus,
    alertStatus: comparison.status === 'UP' ? 'OPEN' : 'NOT_APPLICABLE',
  };
}

module.exports = { TERMINAL_QUEUE_STATUSES, buildObservationEvent };
