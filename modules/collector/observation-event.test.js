'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildObservationEvent } = require('./observation-event');

function make(status, itemOverrides = {}) {
  return buildObservationEvent({
    item: {
      id: `queue-${status}`, taskId: 'task-a', standardProductName: '脱敏商品甲', runId: `run-${status}`,
      status, finishedAt: '2026-09-01T08:00:00.000Z', lowestPriceMinor: 27000,
      baseline: { priceMinor: 27000 }, comparison: { status: 'SAME', deltaMinor: 0, deltaPercent: 0 },
      reason: '脱敏状态原因', ...itemOverrides,
    },
    task: { id: 'task-a', standardProductName: '脱敏商品甲' },
    run: {
      id: itemOverrides.runId || `run-${status}`,
      candidates: [{ id: 'candidate-a', url: 'https://example.invalid/goods/a' }],
      detailProbes: [{ id: 'detail-a', candidateId: 'candidate-a', assessment: { pageDisplayedCouponPriceMinor: 27000, stockStatus: 'IN_STOCK_LOW' } }],
    },
    review: {},
  });
}

test('全部终态生成检测事件，运行中不生成', () => {
  for (const status of ['NEEDS_USER_AUTH', 'AWAITING_REVIEW', 'PRICE_UNCHANGED', 'NO_VALID_CANDIDATE', 'FAILED', 'COMPLETED', 'SCARCE_MARKET_NO_MATCH', 'SCARCE_MARKET_LIMITED_MATCHES']) {
    assert.equal(make(status).runResult, status);
  }
  assert.equal(make('RUNNING'), null);
});

test('检测事件使用运行或任务的平台而不是写死拼多多', () => {
  const event = buildObservationEvent({
    item: { id: 'queue-platform', taskId: 'task-platform', runId: 'run-platform', status: 'FAILED', reason: '脱敏失败' },
    task: { id: 'task-platform', standardProductName: '脱敏商品', platform: 'TAOBAO' },
    run: { id: 'run-platform', platform: 'TAOBAO', candidates: [], detailProbes: [] },
  });
  assert.equal(event.platform, 'TAOBAO');
  assert.equal(event.formalPriceWriteStatus, 'NOT_WRITTEN_OBSERVATION_ONLY');
});

test('同一runId事件ID稳定，不同任务和商品隔离', () => {
  assert.equal(make('PRICE_UNCHANGED').eventId, make('PRICE_UNCHANGED').eventId);
  const other = make('PRICE_UNCHANGED', { runId: 'run-other', taskId: 'task-b', standardProductName: '脱敏商品乙' });
  assert.notEqual(make('PRICE_UNCHANGED').eventId, other.eventId);
  assert.equal(other.monitorTaskId, 'task-b');
  assert.equal(other.productName, '脱敏商品乙');
});

test('最低安全价关联库存和链接，持平不写正式价格', () => {
  const event = make('PRICE_UNCHANGED');
  assert.equal(event.lowestSafePriceCents, 27000);
  assert.equal(event.lowestSafeCandidateUrl, 'https://example.invalid/goods/a');
  assert.equal(event.stockStatus, 'IN_STOCK_LOW');
  assert.equal(event.priceChangeStatus, 'SAME');
  assert.equal(event.formalPriceWriteStatus, 'NOT_REQUIRED_PRICE_UNCHANGED');
});

test('待审、缺价、登录和失败只留状态，不伪装有效价', () => {
  for (const status of ['AWAITING_REVIEW', 'FAILED', 'NO_VALID_CANDIDATE', 'NEEDS_USER_AUTH']) {
    const event = make(status, { lowestPriceMinor: null, baseline: null, comparison: null });
    assert.equal(event.lowestSafePriceCents, null);
    assert.equal(event.lowestSafeCandidateUrl, '');
    assert.notEqual(event.formalPriceWriteStatus, 'WRITTEN');
  }
});

test('上涨提醒按runId只产出一个开放待办状态', () => {
  const event = make('COMPLETED', { comparison: { status: 'UP', deltaMinor: 4500, deltaPercent: 16.67 } });
  assert.equal(event.alertStatus, 'OPEN');
  assert.equal(event.priceChangeCents, 4500);
});

test('审核收口事件清除待审但保留原运行终态且不授权正式入库', () => {
  const event = buildObservationEvent({
    item: {
      id: 'queue-reviewed', taskId: 'task-a', standardProductName: '脱敏商品甲', runId: 'run-reviewed',
      status: 'COMPLETED', reviewSourceQueueStatus: 'AWAITING_REVIEW', finishedAt: '2026-09-01T08:00:00.000Z',
      lowestPriceMinor: 31500, baseline: { priceMinor: 27000 },
      comparison: { status: 'UP', deltaMinor: 4500, deltaPercent: 16.67 },
      reason: '审核完成，等待正式入库授权',
      reviewApprovedCandidateRef: { candidateId: 'candidate-a', detailProbeId: 'detail-a' },
      reviewResolutionStatus: 'REVIEW_CONFIRMED_PENDING_AUTHORIZATION', reviewId: 'review-a',
    },
    task: { id: 'task-a', standardProductName: '脱敏商品甲' },
    run: {
      id: 'run-reviewed', candidates: [{ id: 'candidate-a', url: '', goodsId: '' }],
      detailProbes: [{ id: 'detail-a', candidateId: 'candidate-a', assessment: { pageDisplayedCouponPriceMinor: 31500 } }],
    },
    review: { id: 'review-a', formalIngestStatus: 'NOT_AUTHORIZED', candidateRefs: [], approvedCandidateEvidence: [] },
  });
  assert.equal(event.runResult, 'AWAITING_REVIEW');
  assert.equal(event.pendingReview, false);
  assert.equal(event.lowestSafePriceCents, 31500);
  assert.equal(event.lowestSafeCandidateUrl, '');
  assert.equal(event.formalPriceWriteStatus, 'NOT_AUTHORIZED');
  assert.equal(JSON.parse(event.evidenceReference).sourceAddressStatus, 'NOT_CAPTURED');
});
