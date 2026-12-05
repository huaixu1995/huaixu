'use strict';

const fs = require('node:fs');
const path = require('node:path');

const outputDir = path.resolve(process.argv[2] || '');
if (!process.argv[2]) throw new Error('请提供隔离夹具输出目录');
fs.mkdirSync(outputDir, { recursive: true });

const taskId = 'monitor_1788082094523_a8622581';
const runId = 'fixture-run-1';
const legacyTaskId = 'fixture-task-legacy-review';
const tasks = [
  { id: taskId, status: 'ACTIVE', enabled: true, standardProductName: '脱敏商品甲', searchKeyword: '脱敏品牌 商品甲', brandOrStudio: '脱敏品牌', brandAnchor: '脱敏品牌', productKeyword: '商品甲', coreProductName: '商品甲', targetSku: '基础版', conditionExpectation: 'NEW_UNOPENED', watchLevel: 'A', topK: 3, dailyPlan: { enabled: false }, intervalSchedule: { enabled: true, intervalDays: 1, nextDueAt: '2026-09-03T00:00:00.000Z', overdue: true, overdueSince: '2026-09-03T00:00:00.000Z', lastQueuedDueAt: '', lastQueueMode: '' } },
  { id: 'fixture-task-2', status: 'ACTIVE', enabled: true, standardProductName: '脱敏商品乙', searchKeyword: '脱敏品牌 商品乙', brandOrStudio: '脱敏品牌', brandAnchor: '脱敏品牌', productKeyword: '商品乙', coreProductName: '商品乙', targetSku: '标准版', conditionExpectation: 'NEW_UNOPENED', watchLevel: 'B', topK: 3, dailyPlan: { enabled: false } },
  { id: legacyTaskId, status: 'NEEDS_REVIEW', queueStatus: 'AWAITING_REVIEW', lastRunId: 'fixture-legacy-run-3', runIds: ['fixture-legacy-run-1', 'fixture-legacy-run-2', 'fixture-legacy-run-3'], enabled: true, standardProductName: '脱敏三候选旧审核', searchKeyword: '脱敏品牌 三候选', brandOrStudio: '脱敏品牌', brandAnchor: '脱敏品牌', productKeyword: '三候选', coreProductName: '三候选', targetSku: '基础版', conditionExpectation: 'NEW_UNOPENED', topK: 3, dailyPlan: { enabled: false } },
];
const candidates = [
  { id: 'fixture-candidate-315', goodsId: 'fixture-101', url: 'https://example.invalid/goods/fixture-101', title: '脱敏候选甲 基础版待核对', cardDisplayPriceMinor: 31500, searchIdentity: { brandMatched: true, coreMatched: true } },
  { id: 'fixture-candidate-335', goodsId: 'fixture-102', url: 'https://example.invalid/goods/fixture-102', title: '脱敏候选乙 加速版待核对', cardDisplayPriceMinor: 33500, searchIdentity: { brandMatched: true, coreMatched: true } },
];
const detailProbes = [
  { id: 'fixture-detail-315', candidateId: candidates[0].id, assessment: { pageDisplayedCouponPriceMinor: 31500, selectedSkuText: '基础版待核对', versionText: '待核对', stockStatus: 'UNKNOWN' } },
  { id: 'fixture-detail-335', candidateId: candidates[1].id, assessment: { pageDisplayedCouponPriceMinor: 33500, selectedSkuText: '加速版待核对', versionText: '加速版', stockStatus: 'IN_STOCK_CONFIRMED' } },
];
const run = { id: runId, monitorTaskId: taskId, status: 'SKU_PROBED_REVIEW_REQUIRED', candidates, detailProbes, candidateDecisions: candidates.map((candidate) => ({ candidateId: candidate.id, status: 'NEEDS_REVIEW', reason: '脱敏自动不确定原因' })), humanReviews: [], limits: { topK: 3 } };
function safeRun(id, priceMinor, stockStatus) {
  const candidateId = `${id}-candidate`;
  return {
    id, monitorTaskId: taskId, status: 'TOPK_REVIEW_READY',
    candidates: [{ id: candidateId, goodsId: `${id}-goods`, url: `https://example.invalid/goods/${id}`, title: `脱敏安全候选 ${id}` }],
    detailProbes: [{ id: `${id}-detail`, candidateId, assessment: { pageDisplayedCouponPriceMinor: priceMinor, stockStatus } }],
    candidateDecisions: [{ candidateId, status: 'ELIGIBLE' }], humanReviews: [], limits: { topK: 3 },
  };
}
const historicalRuns = [
  safeRun('fixture-run-same', 27000, 'IN_STOCK_CONFIRMED'),
  safeRun('fixture-run-down', 25000, 'IN_STOCK_LOW'),
  safeRun('fixture-run-up', 28000, 'IN_STOCK_CONFIRMED'),
];
const legacyRuns = [31500, 31500, 33500].map((priceMinor, index) => {
  const number = index + 1;
  return {
    id: `fixture-legacy-run-${number}`, monitorTaskId: legacyTaskId, status: 'SKU_PROBED_REVIEW_REQUIRED',
    candidates: [{ id: `fixture-legacy-candidate-${number}`, title: `脱敏旧候选${number}`, url: `https://example.invalid/legacy-goods/${number}`, goodsId: `legacy-goods-${number}`, platformCandidateKey: `image:https://example.invalid/legacy-${number}.jpg` }],
    detailProbes: [{ id: `fixture-legacy-detail-${number}`, candidateId: `fixture-legacy-candidate-${number}`, assessment: { pageDisplayedCouponPriceMinor: priceMinor, stockStatus: 'IN_STOCK_CONFIRMED' } }],
    candidateDecisions: [{ candidateId: `fixture-legacy-candidate-${number}`, status: 'NEEDS_REVIEW', reason: '脱敏旧审核待协调' }],
    humanReviews: [], limits: { topK: 3 },
  };
});
const review = { id: 'fixture-review-1', taskId, status: 'PENDING_REVIEW', standardProductName: '脱敏商品甲', targetSku: '基础版', conditionExpectation: 'NEW_UNOPENED', formalPriceMinor: 27000, currentPriceMinor: 31500, runIds: [runId], queueItemIds: ['fixture-queue-1'], candidateRefs: detailProbes.map((detail) => ({ runId, candidateId: detail.candidateId, detailProbeId: detail.id })), candidateReviews: [], ingestAuthorized: false, formalIngestStatus: 'NOT_AUTHORIZED', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' };
const legacyReview = {
  id: 'fixture-review-legacy-3-of-3', taskId: legacyTaskId, status: 'PENDING_REVIEW',
  standardProductName: '脱敏三候选旧审核', targetSku: '基础版', conditionExpectation: 'NEW_UNOPENED',
  formalPriceMinor: 27000, currentPriceMinor: 27000, comparison: { status: 'SAME', deltaMinor: 0, deltaPercent: 0 },
  runIds: legacyRuns.map((item) => item.id), queueItemIds: legacyRuns.map((item, index) => `fixture-legacy-queue-${index + 1}`),
  candidateRefs: legacyRuns.map((item, index) => ({ runId: item.id, candidateId: item.candidates[0].id, detailProbeId: item.detailProbes[0].id })),
  candidateReviews: legacyRuns.map((item, index) => ({
    runId: item.id, candidateId: item.candidates[0].id, detailProbeId: item.detailProbes[0].id,
    decision: index < 2 ? 'APPROVE' : 'REJECT', reason: index < 2 ? '' : 'ACCELERATED_VERSION',
    note: index < 2 ? '脱敏人工确认目标商品' : '脱敏人工排除', operator: 'HUMAN',
    decidedAt: `2026-09-01T00:0${index}:00.000Z`, frozen: false,
  })),
  ingestAuthorized: false, formalIngestStatus: 'NOT_AUTHORIZED',
  createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:02:00.000Z',
};
const files = {
  'state.json': { schemaVersion: 1, settings: { enabledPlatform: 'pinduoduo', platformPriority: ['pinduoduo'], schedulerPollSeconds: 60, automaticDueChecks: false }, tasks: [], pending: [], observations: [], ruleRevisions: [] },
  'gate0-state.json': { schemaVersion: 1, activeRunId: null, runs: [run, ...historicalRuns, ...legacyRuns] },
  'gate0-monitor-tasks.json': { schemaVersion: 2, activeTaskId: null, tasks },
  'gate0-run-queue.json': { schemaVersion: 1, activeItemId: null, dailyPlan: { enabled: false, preferredTime: '' }, items: [
    { id: 'fixture-queue-1', taskId, standardProductName: review.standardProductName, status: 'AWAITING_REVIEW', runId, reason: '脱敏多候选待审', createdAt: review.createdAt, finishedAt: '2026-09-01T00:00:00.000Z', updatedAt: review.updatedAt },
    { id: 'fixture-queue-same', taskId, standardProductName: review.standardProductName, status: 'PRICE_UNCHANGED', runId: 'fixture-run-same', reason: '脱敏持平', lowestPriceMinor: 27000, baseline: { priceMinor: 27000 }, comparison: { status: 'SAME', deltaMinor: 0, deltaPercent: 0 }, finishedAt: '2026-08-30T08:00:00.000Z' },
    { id: 'fixture-queue-down', taskId, standardProductName: review.standardProductName, status: 'COMPLETED', runId: 'fixture-run-down', reason: '脱敏下降', lowestPriceMinor: 25000, baseline: { priceMinor: 27000 }, comparison: { status: 'DOWN', deltaMinor: -2000, deltaPercent: -7.41 }, finishedAt: '2026-08-31T08:00:00.000Z' },
    { id: 'fixture-queue-up', taskId, standardProductName: review.standardProductName, status: 'COMPLETED', runId: 'fixture-run-up', reason: '脱敏上涨', lowestPriceMinor: 28000, baseline: { priceMinor: 27000 }, comparison: { status: 'UP', deltaMinor: 1000, deltaPercent: 3.7 }, finishedAt: '2026-09-01T08:00:00.000Z' },
    ...legacyRuns.map((legacyRun, index) => ({
      id: `fixture-legacy-queue-${index + 1}`, taskId: legacyTaskId,
      standardProductName: legacyReview.standardProductName, status: 'AWAITING_REVIEW',
      runId: legacyRun.id, reviewId: legacyReview.id, lowestPriceMinor: 27000,
      baseline: { matched: true, comparable: true, priceMinor: 27000 },
      comparison: { status: 'SAME', deltaMinor: 0, deltaPercent: 0 },
      reason: '脱敏旧审核仍待协调', createdAt: '2026-09-01T00:00:00.000Z', finishedAt: '2026-09-01T00:02:00.000Z',
    })),
  ], reviews: [review, legacyReview], candidateExclusions: [], productSemanticRules: [] },
};
for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(outputDir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
