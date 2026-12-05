'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ACTIONS, buildReviewPanelModel, decisionForAction } = require('./review-panel-model');

function fixture() {
  const review = {
    id: 'review-1', taskId: 'monitor_1788082094523_a8622581', status: 'PENDING_REVIEW', standardProductName: '脱敏商品',
    targetSku: '基础形态', conditionExpectation: 'NEW_UNOPENED', formalPriceMinor: 27000,
    runIds: ['run-1'], candidateRefs: [
      { runId: 'run-1', candidateId: 'candidate-315', detailProbeId: 'detail-315' },
      { runId: 'run-1', candidateId: 'candidate-335', detailProbeId: 'detail-335' },
    ], ingestAuthorized: false, formalIngestStatus: 'NOT_AUTHORIZED', candidateReviews: [],
  };
  const run = {
    id: 'run-1', monitorTaskId: review.taskId,
    candidates: [
      { id: 'candidate-315', title: '脱敏候选甲', url: 'https://mobile.yangkeduo.com/goods.html?goods_id=101', cardDisplayPriceMinor: 31500 },
      { id: 'candidate-335', title: '脱敏候选乙', url: 'https://mobile.yangkeduo.com/goods.html?goods_id=102', cardDisplayPriceMinor: 33500 },
    ],
    candidateDecisions: [
      { candidateId: 'candidate-315', status: 'NEEDS_REVIEW', reason: '目标版本不稳定' },
      { candidateId: 'candidate-335', status: 'NEEDS_REVIEW', reason: 'SKU 文本不足' },
    ],
    detailProbes: [
      { id: 'detail-315', candidateId: 'candidate-315', assessment: { pageDisplayedCouponPriceMinor: 31500, selectedSkuText: '待核对', stockStatus: 'UNKNOWN' } },
      { id: 'detail-335', candidateId: 'candidate-335', assessment: { pageDisplayedCouponPriceMinor: 33500, selectedSkuText: '待核对', stockStatus: 'IN_STOCK_CONFIRMED' } },
    ],
  };
  return { review, runs: [run], history: { matched: true, records: [{ price_cents: 27000, record_kind: 'price' }] }, exclusions: [] };
}

test('按 candidateRefs 展示多个候选卡片及各自价格SKU库存版本和证据', () => {
  const model = buildReviewPanelModel(fixture());
  assert.equal(model.candidateCards.length, 2);
  assert.equal(model.candidateCards[0].finalPriceMinor, 31500);
  assert.equal(model.candidateCards[1].stockLabel, '有现货');
  assert.equal(model.pendingCount, 2);
  assert.match(model.knowledgeNotice, /¥315 与 ¥335/);
});

test('卡片价只展示为排序证据，详情价缺失时不成为最终价', () => {
  const input = fixture();
  input.runs[0].detailProbes[0].assessment.pageDisplayedCouponPriceMinor = null;
  const card = buildReviewPanelModel(input).candidateCards[0];
  assert.equal(card.cardPriceMinor, 31500);
  assert.equal(card.finalPriceMinor, null);
});

test('逐候选通过和不通过使用独立语义且不通过默认排除该链接', () => {
  const card = buildReviewPanelModel(fixture()).candidateCards[0];
  assert.equal(decisionForAction(ACTIONS.APPROVE, card).decision, 'APPROVE');
  assert.equal(decisionForAction(ACTIONS.DEFER, card).decision, 'DEFER');
  assert.equal(decisionForAction(ACTIONS.REJECT, card, { reason: 'ACCELERATED_VERSION', note: '脱敏备注', stopCollecting: true }).reason, 'ACCELERATED_VERSION');
  assert.equal(decisionForAction(ACTIONS.REJECT, card, {}).reason, 'OTHER');
  assert.equal(decisionForAction(ACTIONS.REJECT, card, {}).stopCollecting, true);
});

test('稍后审核记录显示冻结且审核继续待处理', () => {
  const input = fixture();
  input.review.candidateReviews.push({ runId: 'run-1', candidateId: 'candidate-315', decision: 'DEFER', frozen: true });
  const model = buildReviewPanelModel(input);
  assert.equal(model.candidateCards[0].frozen, true);
  assert.equal(model.pendingCount, 2);
  assert.equal(model.canFinalize, false);
});

test('任务作用域内排除规则展示复用证据且其他任务不串用', () => {
  const input = fixture();
  input.exclusions.push({ id: 'rule-1', active: true, monitorTaskId: input.review.taskId, stableUrl: input.runs[0].candidates[0].url, reason: 'ACCELERATED_VERSION' });
  assert.equal(buildReviewPanelModel(input).candidateCards[0].ruleExclusion.id, 'rule-1');
  input.exclusions[0].monitorTaskId = 'monitor-other';
  assert.equal(buildReviewPanelModel(input).candidateCards[0].ruleExclusion, null);
});

test('全部处理且至少一个安全通过候选时允许整条收口', () => {
  const input = fixture();
  input.review.candidateReviews = [
    { runId: 'run-1', candidateId: 'candidate-315', decision: 'APPROVE' },
    { runId: 'run-1', candidateId: 'candidate-335', decision: 'REJECT', reason: 'ACCELERATED_VERSION' },
  ];
  const model = buildReviewPanelModel(input);
  assert.equal(model.pendingCount, 0);
  assert.equal(model.approvedCount, 1);
  assert.equal(model.canFinalize, true);
  assert.equal(model.ingestAuthorized, false);
});

test('多条安全通过候选可以收口且已处理进度准确', () => {
  const input = fixture();
  input.review.candidateReviews = [
    { runId: 'run-1', candidateId: 'candidate-315', decision: 'APPROVE' },
    { runId: 'run-1', candidateId: 'candidate-335', decision: 'APPROVE' },
  ];
  const model = buildReviewPanelModel(input);
  assert.equal(model.handledCount, 2);
  assert.equal(model.pendingCount, 0);
  assert.equal(model.approvedCount, 2);
  assert.equal(model.canFinalize, true);
});

test('缺失稳定地址时明确提示且不把图片或候选键当链接', () => {
  const input = fixture();
  input.runs[0].candidates[0].url = '';
  input.runs[0].candidates[0].goodsId = '';
  input.runs[0].candidates[0].platformCandidateKey = 'https://example.invalid/image.jpg';
  const evidence = buildReviewPanelModel(input).candidateCards[0].evidence;
  assert.equal(evidence.sourceUrl, '');
  assert.equal(evidence.goodsId, '');
  assert.equal(evidence.sourceAddressStatus, 'NOT_CAPTURED');
  assert.equal(evidence.sourceAddressText, '本轮未保留稳定商品地址');
});

test('界面只展示当前轮最多三条并把第一条待处理设为当前卡片', () => {
  const input = fixture();
  input.review.candidateRefs.unshift({ runId: 'run-old', candidateId: 'old', detailProbeId: 'old-detail' });
  input.review.activeCandidateRefs = input.review.candidateRefs.slice(1);
  input.review.archivedCandidateRefCount = 1;
  input.review.candidateReviews = [{ runId: 'run-1', candidateId: 'candidate-315', decision: 'APPROVE' }];
  const model = buildReviewPanelModel(input);
  assert.equal(model.candidateCards.length, 2);
  assert.equal(model.activeCandidate.ref.candidateId, 'candidate-335');
  assert.equal(model.completedCandidateCards.length, 1);
  assert.equal(model.archivedCandidateRefCount, 1);
});
