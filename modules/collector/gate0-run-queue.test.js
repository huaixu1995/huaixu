'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  Gate0RunQueueStore,
  QUEUE_STATUS,
  REVIEW_STATUS,
  compareFormalPrice,
  resolveFormalBaseline,
  buildRunOutcome,
  normalizePendingReviewCandidateRefs,
  deriveCandidateReviewResolution,
  stableCandidateIdentity,
} = require('./gate0-run-queue');

const temporaryDirectory = () => fs.mkdtempSync(path.join(os.tmpdir(), 'daogou-run-queue-'));

test('人工排除失败链接与移除失败待办区分作用且保留证据', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  store.enqueueTasks([task()], 'SINGLE');
  const active = store.startNext();
  assert.throws(() => store.resolveFailure(active.id), /只能处理/);
  store.finish(active.id, { status: 'FAILED', runId: 'failure-run', reason: '定位失败' });
  const candidate = { id: 'failed-candidate', goodsId: '123', url: 'https://mobile.yangkeduo.com/goods.html?goods_id=123' };
  assert.equal(store.resolveFailure(active.id, candidate).status, 'FAILED');
  store.resolveFailure(active.id, candidate);
  assert.equal(store.snapshot().candidateExclusions.length, 1);
  assert.ok(store.candidateRule('task-1', candidate));
  assert.equal(store.resolveFailure(active.id).status, 'DISMISSED');
  assert.equal(store.resolveFailure(active.id).manualResolution.originalReason, '定位失败');
  assert.throws(() => store.retry(active.id), /不需要重试/);
});
const task = (id = 'task-1') => ({
  id,
  enabled: true,
  standardProductName: `标准商品-${id}`,
  targetSku: '基础版',
  conditionExpectation: 'NEW_UNOPENED',
  runIds: ['formal-run'],
});

test('人工终止会取消未运行项且允许后续重新采集', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const first = task('manual-stop-1');
  const second = task('manual-stop-2');
  store.enqueueTasks([first, second], 'SELECTED');
  const running = store.startNext();
  assert.equal(store.requestStop().id, running.id);
  const cancelled = store.cancelQueued();
  assert.equal(cancelled.length, 1);
  store.finish(running.id, {
    status: QUEUE_STATUS.CANCELLED,
    runId: 'stopped-run',
    reason: '用户已终止本轮采集',
  });
  const state = store.snapshot();
  assert.equal(state.activeItemId, null);
  assert.deepEqual(state.items.map((item) => item.status), [QUEUE_STATUS.CANCELLED, QUEUE_STATUS.CANCELLED]);
  assert.equal(store.retry(running.id).status, QUEUE_STATUS.QUEUED);
});

function seedCandidateReview(candidates, formalPriceMinor = 27000) {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task('task-candidate-review');
  const runId = 'run-shared-review';
  const run = { id: runId, candidates: [], detailProbes: [] };
  const candidateRefs = [];
  for (const [index, source] of candidates.entries()) {
    const number = index + 1;
    const candidateId = `candidate-${number}`;
    const detailProbeId = `detail-${number}`;
    candidateRefs.push({ runId, candidateId, detailProbeId });
    run.candidates.push({
      id: candidateId, title: source.title || `脱敏候选${number}`,
      url: source.url ?? `https://example.invalid/goods/${number}`,
      goodsId: source.goodsId ?? `goods-${number}`,
      platformCandidateKey: source.platformCandidateKey || `image:https://example.invalid/image/${number}.jpg`,
    });
    run.detailProbes.push({
      id: detailProbeId, candidateId,
      assessment: { pageDisplayedCouponPriceMinor: source.priceMinor ?? null, stockStatus: 'IN_STOCK_CONFIRMED' },
    });
  }
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  store.finish(item.id, {
    status: QUEUE_STATUS.AWAITING_REVIEW,
    runId,
    lowestPriceMinor: null,
    comparison: { status: 'UNCOMPARABLE' },
    baseline: { matched: true, comparable: true, priceMinor: formalPriceMinor },
    reason: '脱敏候选待人工核对',
    review: { fingerprint: 'task-candidate-review|shared-review', ambiguity: true, candidateRefs },
  });
  return { store, review: store.snapshot().reviews[0], gate0: { runs: [run] } };
}

function decideSeeded(input, index, decision, options = {}) {
  const ref = input.review.candidateRefs[index];
  const result = input.store.decideCandidate(input.review.id, ref, decision, options, input.gate0);
  input.review = result;
  return result;
}

test('价格比较覆盖上涨下降持平首次有效价和无法比较', () => {
  assert.equal(compareFormalPrice(11000, { matched: true, comparable: true, priceMinor: 10000 }).status, 'UP');
  assert.equal(compareFormalPrice(9000, { matched: true, comparable: true, priceMinor: 10000 }).status, 'DOWN');
  assert.equal(compareFormalPrice(10000, { matched: true, comparable: true, priceMinor: 10000 }).status, 'SAME');
  assert.equal(compareFormalPrice(10000, { matched: false, comparable: true }).status, 'FIRST_VALID');
  assert.equal(compareFormalPrice(10000, { matched: true, comparable: false, priceMinor: 10000 }).status, 'UNCOMPARABLE');
});

test('正式价格只有在一次性入库审核与当前成色SKU作用域一致时可比较', () => {
  const monitor = task();
  const history = { matched: true, records: [{ id: 7, price_cents: 27000, record_kind: 'price', recorded_at: '2026-08-30' }] };
  const state = { runs: [{
    id: 'formal-run', productName: monitor.standardProductName, monitorTaskId: monitor.id,
    humanReviews: [{
      id: 'review-1', configuredTargetSku: '基础版', conditionStatus: 'NEW_UNOPENED',
      ingestStatus: 'INGESTED_MANUAL_ONCE', formalRecord: { recordId: 7, priceMinor: 27000 },
    }],
  }] };
  const comparable = resolveFormalBaseline(monitor, history, state);
  assert.equal(comparable.comparable, true);
  assert.equal(comparable.priceMinor, 27000);
  const mismatched = resolveFormalBaseline({ ...monitor, targetSku: '豪华版' }, history, state);
  assert.equal(mismatched.comparable, false);
});

test('运行队列一次只启动一个商品并保持加入顺序', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  store.enqueueTasks([task('a'), task('b')], 'ALL');
  const first = store.startNext();
  assert.equal(first.taskId, 'a');
  assert.throws(() => store.startNext(), /串行执行/);
  store.finish(first.id, { status: QUEUE_STATUS.COMPLETED, reason: '完成', runId: 'run-a' });
  assert.equal(store.startNext().taskId, 'b');
});

test('多平台队列保留平台身份且单个平台失败不覆盖其他排队项', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const tasks = [
    { ...task('pdd'), platform: 'PINDUODUO' },
    { ...task('taobao'), platform: 'TAOBAO' },
    { ...task('douyin'), platform: 'DOUYIN' },
    { ...task('xiaohongshu'), platform: 'XIAOHONGSHU' },
  ];
  const queued = store.enqueueTasks(tasks, 'ALL').added;
  assert.deepEqual(queued.map((item) => item.platform), ['PINDUODUO', 'TAOBAO', 'DOUYIN', 'XIAOHONGSHU']);
  const running = store.startNext();
  store.finish(running.id, { status: QUEUE_STATUS.FAILED, runId: 'failed-pdd', reason: '当前平台失败' });
  const state = store.snapshot();
  assert.equal(state.items.find((item) => item.id === running.id).status, QUEUE_STATUS.FAILED);
  assert.deepEqual(state.items.filter((item) => item.status === QUEUE_STATUS.QUEUED).map((item) => item.platform), [
    'TAOBAO', 'DOUYIN', 'XIAOHONGSHU',
  ]);
  assert.equal(state.activeItemId, null);
  const taobaoRunning = store.startNext();
  store.finish(taobaoRunning.id, {
    status: QUEUE_STATUS.AWAITING_REVIEW,
    runId: 'taobao-review-run',
    reason: '只等待淘宝任务人工审核',
    review: { fingerprint: 'taobao-platform-review', ambiguity: true },
  });
  const reviewed = store.snapshot();
  assert.equal(reviewed.reviews[0].platform, 'TAOBAO');
  assert.deepEqual(reviewed.items.filter((item) => item.status === QUEUE_STATUS.QUEUED).map((item) => item.platform), [
    'DOUYIN', 'XIAOHONGSHU',
  ]);
});

test('同价且没有新歧义直接形成价格未变化终态', () => {
  const monitor = task();
  const outcome = buildRunOutcome({
    task: monitor,
    run: { id: 'run-2', detailProbes: [] },
    baseline: { matched: true, comparable: true, priceMinor: 27000 },
    result: {
      status: 'TOPK_REVIEW_READY', reviewRequired: [],
      lowest: { candidateId: 'candidate-1', assessment: { pageDisplayedCouponPriceMinor: 27000 } },
    },
  });
  assert.equal(outcome.status, QUEUE_STATUS.PRICE_UNCHANGED);
  assert.equal(outcome.comparison.status, 'SAME');
});

test('同价但有新歧义时审核引用歧义候选而不是有效最低价候选', () => {
  const monitor = task();
  const outcome = buildRunOutcome({
    task: monitor,
    run: {
      id: 'run-with-ambiguity',
      detailProbes: [
        { id: 'detail-valid', candidateId: 'candidate-valid' },
        { id: 'detail-ambiguous', candidateId: 'candidate-ambiguous' },
      ],
    },
    baseline: { matched: true, comparable: true, priceMinor: 27000 },
    result: {
      status: 'TOPK_REVIEW_READY',
      reviewRequired: [{ candidateId: 'candidate-ambiguous' }],
      lowest: { candidateId: 'candidate-valid', assessment: { pageDisplayedCouponPriceMinor: 27000 } },
    },
  });
  assert.equal(outcome.status, QUEUE_STATUS.AWAITING_REVIEW);
  assert.equal(outcome.comparison.status, 'SAME');
  assert.equal(outcome.review.candidateId, 'candidate-ambiguous');
  assert.equal(outcome.review.detailProbeId, 'detail-ambiguous');
});

test('不同采集轮次不再合并为同一人工审核任务', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const baseline = { matched: true, comparable: true, priceMinor: 27000 };
  const finishOne = (runId) => {
    const queued = store.enqueueTasks([monitor], 'SINGLE').added[0];
    store.startNext();
    const outcome = buildRunOutcome({
      task: monitor,
      run: { id: runId, detailProbes: [{ id: `detail-${runId}`, candidateId: 'candidate' }] },
      baseline,
      result: { status: 'TOPK_REVIEW_READY', reviewRequired: [], lowest: { candidateId: 'candidate', assessment: { pageDisplayedCouponPriceMinor: 26500 } } },
    });
    store.finish(queued.id, outcome);
  };
  finishOne('run-1');
  finishOne('run-2');
  const state = store.snapshot();
  assert.equal(state.reviews.length, 2);
  assert.deepEqual(state.reviews.map((review) => review.runIds), [['run-1'], ['run-2']]);
  assert.ok(state.reviews.every((review) => review.ingestAuthorized === false));
  assert.ok(state.reviews.every((review) => review.formalIngestStatus === 'NOT_AUTHORIZED'));
});

test('人工审核确认与正式入库继续是两个动作', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  store.finish(item.id, {
    status: QUEUE_STATUS.AWAITING_REVIEW,
    runId: 'run-1', lowestPriceMinor: 26000,
    comparison: { status: 'DOWN', deltaMinor: -1000, deltaPercent: -3.7 },
    baseline: { matched: true, comparable: true, priceMinor: 27000 },
    reason: '价格下降', review: { fingerprint: `${monitor.id}|review`, candidateId: 'candidate-1' },
  });
  const review = store.snapshot().reviews[0];
  const formalEvidenceBefore = {
    formalPriceMinor: review.formalPriceMinor,
    currentPriceMinor: review.currentPriceMinor,
    comparison: structuredClone(review.comparison),
  };
  const decided = store.decideReview(review.id, 'CONFIRM');
  assert.equal(decided.status, REVIEW_STATUS.CONFIRMED);
  assert.equal(decided.ingestAuthorized, false);
  assert.equal(decided.formalIngestStatus, 'NOT_AUTHORIZED');
  assert.equal(store.snapshot().items[0].status, QUEUE_STATUS.COMPLETED);
  assert.deepEqual({
    formalPriceMinor: decided.formalPriceMinor,
    currentPriceMinor: decided.currentPriceMinor,
    comparison: decided.comparison,
  }, formalEvidenceBefore);
});

test('排除候选不会改变正式价格证据或获得入库授权', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  store.finish(item.id, {
    status: QUEUE_STATUS.AWAITING_REVIEW,
    runId: 'run-reject', lowestPriceMinor: 31500,
    comparison: { status: 'UP', deltaMinor: 4500, deltaPercent: 16.67 },
    baseline: { matched: true, comparable: true, priceMinor: 27000 },
    reason: '库存与目标规格需人工核对', review: { fingerprint: `${monitor.id}|reject`, candidateId: 'candidate-315' },
  });
  const review = store.snapshot().reviews[0];
  const before = { formalPriceMinor: review.formalPriceMinor, currentPriceMinor: review.currentPriceMinor };
  const decided = store.decideReview(review.id, 'REJECT');
  assert.equal(decided.status, REVIEW_STATUS.REJECTED);
  assert.equal(decided.ingestAuthorized, false);
  assert.equal(decided.formalIngestStatus, 'NOT_REQUIRED');
  assert.deepEqual({ formalPriceMinor: decided.formalPriceMinor, currentPriceMinor: decided.currentPriceMinor }, before);
});

test('正式价格已经相同时关闭旧统一审核项且不生成待入库状态', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  store.finish(item.id, {
    status: QUEUE_STATUS.AWAITING_REVIEW,
    runId: 'run-1', lowestPriceMinor: 27000,
    comparison: { status: 'UNCOMPARABLE' },
    baseline: { matched: true, comparable: false, priceMinor: 27000 },
    reason: '旧作用域待核对', review: { fingerprint: `${monitor.id}|27000`, candidateId: 'candidate-1' },
  });
  const closed = store.reconcileBaseline(monitor, { matched: true, comparable: true, priceMinor: 27000 });
  assert.equal(closed.length, 1);
  const state = store.snapshot();
  assert.equal(state.reviews[0].status, REVIEW_STATUS.CLOSED_UNCHANGED);
  assert.equal(state.reviews[0].formalIngestStatus, 'NOT_REQUIRED_PRICE_UNCHANGED');
  assert.equal(state.items[0].status, QUEUE_STATUS.PRICE_UNCHANGED);
});

test('正式价格相同也不得在启动核对时关闭新的SKU歧义', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  store.finish(item.id, {
    status: QUEUE_STATUS.AWAITING_REVIEW,
    runId: 'run-new-ambiguity', lowestPriceMinor: 27000,
    comparison: { status: 'SAME', deltaMinor: 0, deltaPercent: 0 },
    baseline: { matched: true, comparable: true, priceMinor: 27000 },
    reason: '同一Top5另有候选无法确认目标SKU',
    review: {
      fingerprint: `${monitor.id}|27000|sku-ambiguity`,
      candidateId: 'candidate-ambiguous',
      ambiguity: true,
    },
  });
  const closed = store.reconcileBaseline(monitor, { matched: true, comparable: true, priceMinor: 27000 });
  assert.deepEqual(closed, []);
  const state = store.snapshot();
  assert.equal(state.reviews[0].status, REVIEW_STATUS.PENDING);
  assert.equal(state.reviews[0].ingestAuthorized, false);
  assert.equal(state.items[0].status, QUEUE_STATUS.AWAITING_REVIEW);
});

test('后续同价成功运行会关闭已被消解的无价格歧义审核', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const ambiguousItem = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  store.finish(ambiguousItem.id, {
    status: QUEUE_STATUS.AWAITING_REVIEW,
    runId: 'run-ambiguous', lowestPriceMinor: null,
    comparison: { status: 'UNCOMPARABLE' },
    baseline: { matched: true, comparable: true, priceMinor: 27000 },
    reason: '页面价格结构待复核',
    review: { fingerprint: `${monitor.id}|NO_PRICE`, candidateId: 'candidate-1', ambiguity: true },
  });
  const verifiedItem = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  store.finish(verifiedItem.id, {
    status: QUEUE_STATUS.PRICE_UNCHANGED,
    runId: 'run-verified', lowestPriceMinor: 27000,
    comparison: { status: 'SAME', deltaMinor: 0, deltaPercent: 0 },
    baseline: { matched: true, comparable: true, priceMinor: 27000 },
    reason: '价格未变化',
  });
  const state = store.snapshot();
  assert.equal(state.reviews[0].status, 'SUPERSEDED');
  assert.deepEqual(state.reviews[0].activeCandidateRefs, []);
  assert.equal(state.items[0].status, QUEUE_STATUS.COMPLETED);
});

const migrationFixture = ({ candidateRefs, decisions }) => ({
  queue: {
    reviews: [{
      id: 'review-pending', status: REVIEW_STATUS.PENDING, ambiguity: true,
      runIds: ['run-1'], candidateRefs, ingestAuthorized: false,
      formalIngestStatus: 'NOT_AUTHORIZED',
    }],
  },
  gate0: {
    runs: [{
      id: 'run-1',
      candidateDecisions: decisions,
      detailProbes: decisions.map((decision) => ({ id: `detail-${decision.candidateId}`, candidateId: decision.candidateId })),
    }],
  },
});

test('加载时把错误审核引用安全纠正为唯一歧义候选', () => {
  const fixture = migrationFixture({
    candidateRefs: [{ runId: 'run-1', candidateId: 'candidate-valid', detailProbeId: 'detail-valid' }],
    decisions: [
      { candidateId: 'candidate-valid', status: 'ELIGIBLE_FOR_MANUAL_REVIEW' },
      { candidateId: 'candidate-ambiguous', status: 'NEEDS_REVIEW' },
    ],
  });
  const result = normalizePendingReviewCandidateRefs(fixture.queue, fixture.gate0);
  assert.equal(result.changed, true);
  assert.deepEqual(fixture.queue.reviews[0].candidateRefs, [{
    runId: 'run-1', candidateId: 'candidate-ambiguous', detailProbeId: 'detail-candidate-ambiguous',
  }]);
  assert.equal(fixture.queue.reviews[0].ingestAuthorized, false);
});

test('已经正确的审核引用只补当前轮标记且第二次保持不变', () => {
  const correct = [{ runId: 'run-1', candidateId: 'candidate-ambiguous', detailProbeId: 'detail-candidate-ambiguous' }];
  const fixture = migrationFixture({
    candidateRefs: structuredClone(correct),
    decisions: [{ candidateId: 'candidate-ambiguous', status: 'NEEDS_REVIEW' }],
  });
  const before = JSON.stringify(fixture.queue);
  const result = normalizePendingReviewCandidateRefs(fixture.queue, fixture.gate0);
  assert.equal(result.changed, true);
  assert.notEqual(JSON.stringify(fixture.queue), before);
  assert.deepEqual(fixture.queue.reviews[0].activeCandidateRefs, correct);
  assert.equal(normalizePendingReviewCandidateRefs(fixture.queue, fixture.gate0).changed, false);
});

test('多个歧义候选时展开为逐候选审核引用而不猜整条结论', () => {
  const original = [{ runId: 'run-1', candidateId: 'candidate-old', detailProbeId: 'detail-old' }];
  const fixture = migrationFixture({
    candidateRefs: structuredClone(original),
    decisions: [
      { candidateId: 'candidate-a', status: 'NEEDS_REVIEW' },
      { candidateId: 'candidate-b', status: 'NEEDS_REVIEW' },
    ],
  });
  const result = normalizePendingReviewCandidateRefs(fixture.queue, fixture.gate0);
  assert.equal(result.changed, true);
  assert.deepEqual(fixture.queue.reviews[0].candidateRefs.map((item) => item.candidateId), ['candidate-a', 'candidate-b']);
  assert.equal(fixture.queue.reviews[0].candidateRefMigration, undefined);
  assert.equal(fixture.queue.reviews[0].ingestAuthorized, false);
});

test('旧多轮审核只让最近一轮最多三条阻塞，旧引用保留为底层证据', () => {
  const queue = { reviews: [{
    id: 'legacy-many', status: REVIEW_STATUS.PENDING,
    runIds: ['run-old', 'run-latest'], candidateRefs: [], candidateReviews: [],
  }] };
  const makeRun = (id, count) => ({
    id,
    candidateDecisions: Array.from({ length: count }, (_, index) => ({ candidateId: `${id}-candidate-${index + 1}`, status: 'NEEDS_REVIEW' })),
    detailProbes: Array.from({ length: count }, (_, index) => ({ id: `${id}-detail-${index + 1}`, candidateId: `${id}-candidate-${index + 1}` })),
  });
  const gate0 = { runs: [makeRun('run-old', 3), makeRun('run-latest', 4)] };
  const first = normalizePendingReviewCandidateRefs(queue, gate0);
  assert.equal(first.changed, true);
  assert.equal(queue.reviews[0].candidateRefs.length, 7);
  assert.equal(queue.reviews[0].activeCandidateRefs.length, 3);
  assert.ok(queue.reviews[0].activeCandidateRefs.every((entry) => entry.runId === 'run-latest'));
  assert.equal(queue.reviews[0].archivedCandidateRefCount, 4);
  assert.equal(deriveCandidateReviewResolution(queue.reviews[0], gate0).summary.pendingCount, 3);
  assert.equal(normalizePendingReviewCandidateRefs(queue, gate0).changed, false);
});

test('旧任务没有可审核链接时转异常恢复而不继续冒充待人工审核', () => {
  const review = { candidateRefs: [], activeCandidateRefs: [], candidateReviews: [] };
  const resolution = deriveCandidateReviewResolution(review, { runs: [] });
  assert.equal(resolution.status, REVIEW_STATUS.CONFIRMED);
  assert.equal(resolution.summary.pendingCount, 0);
  assert.equal(resolution.recoveryRequired, true);
  assert.match(resolution.reason, /无需重复审核/);
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const state = store.snapshot();
  state.reviews.push({ id: 'legacy-empty', status: REVIEW_STATUS.PENDING, candidateRefs: [], candidateReviews: [], queueItemIds: [] });
  store.save(state);
  store.reconcileCandidateReviews({ runs: [] }, 'legacy-empty');
  const saved = store.snapshot().reviews[0];
  assert.equal(saved.status, REVIEW_STATUS.CONFIRMED);
  assert.equal(saved.formalIngestStatus, 'BLOCKED_MISSING_VERIFIABLE_SOURCE');
});

test('0条精确链接停止并给恢复路径，1至2条不因数量少而臆造异常阈值', () => {
  const monitor = task();
  const noMatch = buildRunOutcome({ task: monitor, run: { id: 'run-0', candidates: [] }, result: {}, baseline: {} });
  assert.equal(noMatch.status, QUEUE_STATUS.SCARCE_MARKET_NO_MATCH);
  assert.match(noMatch.blockedQuestion, /重采本商品/);
  const limitedCandidates = [1, 2].map((id) => ({ id: `c-${id}`, title: `精确候选${id}`, url: `https://example.invalid/goods/${id}`, cardDisplayPriceMinor: id * 10000, searchIdentity: { status: 'IDENTITY_CANDIDATE', matchedBrandAnchor: '品牌', coreMatched: true } }));
  const limited = buildRunOutcome({
    task: monitor,
    run: { id: 'run-2', candidates: limitedCandidates },
    result: { status: 'TOPK_REVIEW_REQUIRED', reviewRequired: limitedCandidates.map((candidate) => ({ candidateId: candidate.id })) },
    baseline: {},
  });
  assert.equal(limited.status, QUEUE_STATUS.AWAITING_REVIEW);
  assert.equal(limited.review.candidateRefs.length, 2);
  assert.equal(limited.review.autoApprovedCandidateRefs.length, 0);
  assert.equal(limited.attemptCount, undefined);
});

test('稀缺市场同任务等待用户时连续入队不会生成新队列项', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  store.finish(item.id, {
    status: QUEUE_STATUS.SCARCE_MARKET_NO_MATCH, runId: 'run-0', reason: '系统已经停下，正在等你的确认',
    stopReason: '没有精确链接', blockedQuestion: '是否确认平台没有链接', attemptCount: 1,
    lastEvidenceFingerprint: 'fingerprint-1', waitingForUserSince: new Date().toISOString(),
    review: { fingerprint: 'scarce-1', ambiguity: true, scarcity: true, candidateRefs: [] },
  });
  const second = store.enqueueTasks([monitor], 'SINGLE');
  assert.equal(second.added.length, 0);
  assert.equal(store.snapshot().items.length, 1);
});

test('候选级拒绝保存原因备注人工操作者及任务范围排除并可恢复', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task('task-a');
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  store.finish(item.id, { status: QUEUE_STATUS.AWAITING_REVIEW, runId: 'run-a', reason: '待审', baseline: { priceMinor: 27000 }, review: { fingerprint: 'review-a', ambiguity: true, candidateRefs: [{ runId: 'run-a', candidateId: 'candidate-a', detailProbeId: 'detail-a' }] } });
  const state = store.snapshot();
  const review = state.reviews[0];
  const gate0 = { runs: [{ id: 'run-a', candidates: [{ id: 'candidate-a', title: '脱敏加速版', goodsId: 'goods-a', url: 'https://example.invalid/goods-a' }], detailProbes: [{ id: 'detail-a', candidateId: 'candidate-a', assessment: { pageDisplayedCouponPriceMinor: 31500 } }] }] };
  store.decideCandidate(review.id, { runId: 'run-a', candidateId: 'candidate-a' }, 'REJECT', { reason: 'ACCELERATED_VERSION', note: '脱敏备注', stopCollecting: true }, gate0);
  const after = store.snapshot();
  assert.equal(after.reviews[0].candidateReviews[0].operator, 'HUMAN');
  assert.equal(after.reviews[0].candidateReviews[0].reason, 'ACCELERATED_VERSION');
  assert.equal(after.candidateExclusions[0].monitorTaskId, 'task-a');
  assert.equal(store.candidateRule('task-b', gate0.runs[0].candidates[0]), null);
  store.restoreCandidateExclusion(after.candidateExclusions[0].id);
  assert.equal(store.snapshot().candidateExclusions[0].active, false);
});

test('旧候选没有稳定链接时不通过仍会保存并收口但不伪造排除规则', () => {
  const input = seedCandidateReview([{ priceMinor: 31500, url: '', goodsId: '' }]);
  const review = decideSeeded(input, 0, 'REJECT');
  assert.equal(review.status, REVIEW_STATUS.REJECTED);
  assert.match(review.candidateReviews[0].exclusionNotCreatedReason, /拒绝决定已保存/);
  assert.equal(input.store.snapshot().candidateExclusions.length, 0);
});

test('稍后审核冻结候选，主动重新核验才解冻', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0]; store.startNext();
  store.finish(item.id, { status: QUEUE_STATUS.AWAITING_REVIEW, runId: 'run-d', reason: '待审', review: { fingerprint: 'review-d', ambiguity: true, candidateRefs: [{ runId: 'run-d', candidateId: 'candidate-d', detailProbeId: 'detail-d' }] } });
  const review = store.snapshot().reviews[0];
  const gate0 = { runs: [{ id: 'run-d', candidates: [{ id: 'candidate-d', title: '脱敏候选', url: 'https://example.invalid/d' }], detailProbes: [{ id: 'detail-d', candidateId: 'candidate-d' }] }] };
  store.decideCandidate(review.id, { runId: 'run-d', candidateId: 'candidate-d' }, 'DEFER', {}, gate0);
  assert.equal(store.snapshot().reviews[0].candidateReviews[0].frozen, true);
  store.requestCandidateRecheck(review.id, { runId: 'run-d', candidateId: 'candidate-d' }, gate0);
  assert.equal(store.snapshot().reviews[0].candidateReviews[0].frozen, false);
});

test('来源标题SKU或价格指纹变化会解冻稍后审核', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0]; store.startNext();
  store.finish(item.id, { status: QUEUE_STATUS.AWAITING_REVIEW, runId: 'run-change', reason: '待审', review: { fingerprint: 'review-change', ambiguity: true, candidateRefs: [{ runId: 'run-change', candidateId: 'candidate-change', detailProbeId: 'detail-change' }] } });
  const review = store.snapshot().reviews[0];
  const gate0 = { runs: [{ id: 'run-change', candidates: [{ id: 'candidate-change', title: '标题甲', url: 'https://example.invalid/change', cardDisplayPriceMinor: 10000 }], detailProbes: [{ id: 'detail-change', candidateId: 'candidate-change', assessment: { selectedSkuText: 'SKU甲', pageDisplayedCouponPriceMinor: 10000 } }] }] };
  store.decideCandidate(review.id, { runId: 'run-change', candidateId: 'candidate-change' }, 'DEFER', {}, gate0);
  gate0.runs[0].detailProbes[0].assessment.selectedSkuText = 'SKU乙';
  assert.deepEqual(store.refreshDeferredEvidence(review.id, gate0), ['candidate-change']);
  assert.equal(store.snapshot().reviews[0].candidateReviews[0].frozen, false);
});

test('加速版商品语义规则仅在当前监控任务复用且优先于详情采集', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task('task-version');
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0]; store.startNext();
  store.finish(item.id, { status: QUEUE_STATUS.AWAITING_REVIEW, runId: 'run-version', reason: '待审', review: { fingerprint: 'review-version', ambiguity: true, candidateRefs: [{ runId: 'run-version', candidateId: 'candidate-version', detailProbeId: 'detail-version' }] } });
  const review = store.snapshot().reviews[0];
  const gate0 = { runs: [{ id: 'run-version', candidates: [{ id: 'candidate-version', title: '脱敏加速版', url: 'https://example.invalid/version' }], detailProbes: [{ id: 'detail-version', candidateId: 'candidate-version' }] }] };
  store.decideCandidate(review.id, { runId: 'run-version', candidateId: 'candidate-version' }, 'REJECT', { reason: 'ACCELERATED_VERSION' }, gate0);
  const candidate = { id: 'new-link', title: '同商品 加速版', url: 'https://example.invalid/new-link' };
  assert.equal(store.applyCandidateRules('task-version', [candidate])[0].decisionStatus, 'RULE_EXCLUDED');
  assert.equal(store.applyCandidateRules('monitor-moqi', [candidate])[0].ruleExcluded, undefined);
});

test('唯一候选审核通过且与正式基线同价时关闭为价格未变化且不授权入库', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task();
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0]; store.startNext();
  store.finish(item.id, { status: QUEUE_STATUS.AWAITING_REVIEW, runId: 'run-same', reason: '待审', baseline: { priceMinor: 27000 }, review: { fingerprint: 'review-same', ambiguity: true, candidateRefs: [{ runId: 'run-same', candidateId: 'candidate-same', detailProbeId: 'detail-same' }] } });
  const review = store.snapshot().reviews[0];
  const gate0 = { runs: [{ id: 'run-same', candidates: [{ id: 'candidate-same', title: '基础款', url: 'https://example.invalid/same' }], detailProbes: [{ id: 'detail-same', candidateId: 'candidate-same', assessment: { pageDisplayedCouponPriceMinor: 27000 } }] }] };
  store.decideCandidate(review.id, { runId: 'run-same', candidateId: 'candidate-same' }, 'APPROVE', {}, gate0);
  const after = store.snapshot().reviews[0];
  assert.equal(after.status, REVIEW_STATUS.CLOSED_UNCHANGED);
  assert.equal(after.formalIngestStatus, 'NOT_AUTHORIZED');
  assert.equal(after.ingestAuthorized, false);
});

test('多条同价通过与一条拒绝可正常收口并保留全部通过证据', () => {
  const input = seedCandidateReview([{ priceMinor: 31500 }, { priceMinor: 31500 }, { priceMinor: 33500 }]);
  decideSeeded(input, 0, 'APPROVE');
  decideSeeded(input, 1, 'APPROVE');
  const review = decideSeeded(input, 2, 'REJECT', { reason: 'ACCELERATED_VERSION', note: '脱敏原因' });
  assert.equal(review.status, REVIEW_STATUS.CONFIRMED);
  assert.equal(review.currentPriceMinor, 31500);
  assert.equal(review.candidateReviewSummary.handledCount, 3);
  assert.equal(review.candidateReviewSummary.pendingCount, 0);
  assert.equal(review.approvedCandidateEvidence.length, 2);
  assert.equal(review.ingestAuthorized, false);
  assert.equal(review.formalIngestStatus, 'NOT_AUTHORIZED');
  assert.deepEqual(input.store.snapshot().items.map((item) => item.status), [QUEUE_STATUS.COMPLETED]);
});

test('多个不同价格的通过候选取最低安全详情价且不自动入库', () => {
  const input = seedCandidateReview([{ priceMinor: 32500 }, { priceMinor: 29900 }]);
  decideSeeded(input, 0, 'APPROVE');
  const review = decideSeeded(input, 1, 'APPROVE');
  assert.equal(review.status, REVIEW_STATUS.CONFIRMED);
  assert.equal(review.currentPriceMinor, 29900);
  assert.equal(review.lowestApprovedCandidateRef.candidateId, 'candidate-2');
  assert.equal(review.approvedCandidateEvidence.length, 2);
  assert.equal(review.ingestAuthorized, false);
});

test('系统已确认候选仍须逐条人工点击通过且写入幂等', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task('task-auto');
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  const run = {
    id: 'run-auto', monitorTaskId: monitor.id,
    candidates: [{ id: 'candidate-auto', title: '脱敏全新基础款', url: 'https://example.invalid/auto', searchIdentity: { status: 'IDENTITY_CANDIDATE' } }],
    detailProbes: [{ id: 'detail-auto', candidateId: 'candidate-auto', assessment: { pageDisplayedCouponPriceMinor: 18800 } }],
  };
  const result = { valid: [{ candidateId: 'candidate-auto', assessment: { pageDisplayedCouponPriceMinor: 18800 } }] };
  const outcome = buildRunOutcome({ task: monitor, run, result, baseline: { matched: true, comparable: true, priceMinor: 20000 } });
  const finished = store.finish(item.id, outcome);
  store.reconcileCandidateReviews({ runs: [run] }, finished.reviewId);
  const ready = store.snapshot().reviews[0];
  assert.equal(ready.status, REVIEW_STATUS.PENDING);
  assert.equal(ready.candidateReviewSummary.systemApprovedCount, 0);
  assert.equal(ready.candidateReviewSummary.humanApprovedCount, 0);
  store.decideCandidate(ready.id, { runId: run.id, candidateId: 'candidate-auto' }, 'APPROVE', {}, { runs: [run] });
  const ingested = store.markFormalPriceIngested(ready.id, { recordId: 10, priceMinor: 18800, sourceUrl: 'https://example.invalid/auto' });
  const repeated = store.markFormalPriceIngested(ready.id, { recordId: 11, priceMinor: 17700, sourceUrl: 'https://example.invalid/retry' });
  assert.equal(ingested.formalRecord.recordId, 10);
  assert.equal(repeated.formalRecord.recordId, 10);
  const adjusted = store.markFormalPriceIngested(ready.id, { recordId: 12, priceMinor: 18600, sourceUrl: 'https://example.invalid/adjust' }, 'MANUAL_ADJUSTMENT');
  assert.equal(adjusted.formalRecord.recordId, 12);
  assert.equal(adjusted.formalRecordHistory[0].recordId, 10);
});

test('系统候选与人工通过候选合并比较并取最低详情价', () => {
  const store = new Gate0RunQueueStore(temporaryDirectory());
  const monitor = task('task-mixed');
  const item = store.enqueueTasks([monitor], 'SINGLE').added[0];
  store.startNext();
  const run = {
    id: 'run-mixed', monitorTaskId: monitor.id,
    candidates: [
      { id: 'candidate-system', title: '系统确认候选', url: 'https://example.invalid/system', searchIdentity: { status: 'IDENTITY_CANDIDATE' } },
      { id: 'candidate-human', title: 'SKU待人工确认', url: 'https://example.invalid/human', searchIdentity: { status: 'IDENTITY_CANDIDATE' } },
    ],
    detailProbes: [
      { id: 'detail-system', candidateId: 'candidate-system', assessment: { pageDisplayedCouponPriceMinor: 22000 } },
      { id: 'detail-human', candidateId: 'candidate-human', assessment: { pageDisplayedCouponPriceMinor: 19900 } },
    ],
  };
  const result = {
    status: 'TOPK_REVIEW_REQUIRED',
    valid: [{ candidateId: 'candidate-system', assessment: { pageDisplayedCouponPriceMinor: 22000 } }],
    reviewRequired: [{ candidateId: 'candidate-human' }],
  };
  const outcome = buildRunOutcome({ task: monitor, run, result, baseline: { matched: true, comparable: true, priceMinor: 21000 } });
  const finished = store.finish(item.id, outcome);
  const review = store.snapshot().reviews[0];
  const resolved = store.decideCandidate(review.id, review.candidateRefs[0], 'APPROVE', {}, { runs: [run] });
  assert.equal(review.status, REVIEW_STATUS.PENDING);
  assert.equal(resolved.candidateReviewSummary.systemApprovedCount, 0);
});

test('候选全拒绝时审核收口且清除待审价格', () => {
  const input = seedCandidateReview([{ priceMinor: 31500 }, { priceMinor: 33500 }]);
  decideSeeded(input, 0, 'REJECT', { reason: 'PRODUCT_IDENTITY_MISMATCH' });
  const review = decideSeeded(input, 1, 'REJECT', { reason: 'ACCELERATED_VERSION' });
  assert.equal(review.status, REVIEW_STATUS.REJECTED);
  assert.equal(review.currentPriceMinor, null);
  assert.equal(review.formalIngestStatus, 'NOT_AUTHORIZED');
  assert.ok(input.store.snapshot().items.every((item) => item.lowestPriceMinor === null));
});

test('稍后和缺决定保持待审，已通过但缺安全详情价转为审核后异常恢复', () => {
  const deferred = seedCandidateReview([{ priceMinor: 31500 }, { priceMinor: 33500 }]);
  decideSeeded(deferred, 0, 'APPROVE');
  let review = decideSeeded(deferred, 1, 'DEFER');
  assert.equal(review.status, REVIEW_STATUS.PENDING);
  assert.match(review.reviewResolutionReason, /稍后审核/);
  const missing = seedCandidateReview([{ priceMinor: 31500 }, { priceMinor: 33500 }]);
  review = decideSeeded(missing, 0, 'APPROVE');
  assert.equal(review.status, REVIEW_STATUS.PENDING);
  assert.match(review.reviewResolutionReason, /尚未作出人工决定/);
  const unsafe = seedCandidateReview([{ priceMinor: null }]);
  assert.throws(() => decideSeeded(unsafe, 0, 'APPROVE'), /有效价格/);
});

test('候选同动作幂等且禁止已审核候选重复改判', () => {
  const input = seedCandidateReview([{ priceMinor: 31500 }, { priceMinor: 33500 }]);
  const first = decideSeeded(input, 0, 'APPROVE');
  assert.deepEqual(decideSeeded(input, 0, 'APPROVE').candidateReviews, first.candidateReviews);
  assert.throws(() => decideSeeded(input, 0, 'REJECT'), /不能重复改判/);
});

test('旧审核记录协调两次保持幂等且不改人工决定', () => {
  const input = seedCandidateReview([{ priceMinor: 31500 }, { priceMinor: 31500 }, { priceMinor: 33500 }]);
  decideSeeded(input, 0, 'APPROVE');
  decideSeeded(input, 1, 'APPROVE');
  decideSeeded(input, 2, 'REJECT', { reason: 'ACCELERATED_VERSION' });
  const legacy = input.store.snapshot();
  legacy.reviews[0].status = REVIEW_STATUS.PENDING;
  legacy.reviews[0].currentPriceMinor = 27000;
  delete legacy.reviews[0].candidateReviewSummary;
  for (const item of legacy.items) item.status = QUEUE_STATUS.AWAITING_REVIEW;
  fs.writeFileSync(input.store.statePath, `${JSON.stringify(legacy, null, 2)}\n`, 'utf8');
  const decisionsBefore = structuredClone(legacy.reviews[0].candidateReviews);
  const first = input.store.reconcileCandidateReviews(input.gate0);
  const afterFirst = fs.readFileSync(input.store.statePath, 'utf8');
  const second = input.store.reconcileCandidateReviews(input.gate0);
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.equal(fs.readFileSync(input.store.statePath, 'utf8'), afterFirst);
  assert.deepEqual(input.store.snapshot().reviews[0].candidateReviews, decisionsBefore);
});

test('缺失商品链接和商品ID时不把图片键冒充稳定地址或合并身份', () => {
  const input = seedCandidateReview([
    { priceMinor: 31500, url: '', goodsId: '', platformCandidateKey: 'https://example.invalid/image/a.jpg' },
    { priceMinor: 31500, url: '', goodsId: '', platformCandidateKey: 'https://example.invalid/image/b.jpg' },
  ]);
  assert.throws(() => decideSeeded(input, 0, 'APPROVE'), /稳定链接/);
  const review = decideSeeded(input, 1, 'DELETE');
  assert.deepEqual(stableCandidateIdentity(input.gate0.runs[0].candidates[0]), {
    platform: 'PINDUODUO', goodsId: '', stableUrl: '', key: 'candidate:candidate-1',
  });
  assert.equal(review.approvedCandidateEvidence.length, 0);
  assert.ok(review.approvedCandidateEvidence.every((item) => item.sourceUrl === '' && item.sourceAddressStatus === 'NOT_CAPTURED'));
});

test('没有可确认的歧义候选时保留原引用并标记人工迁移', () => {
  const original = [{ runId: 'run-1', candidateId: 'candidate-old', detailProbeId: 'detail-old' }];
  const fixture = migrationFixture({
    candidateRefs: structuredClone(original),
    decisions: [{ candidateId: 'candidate-valid', status: 'ELIGIBLE_FOR_MANUAL_REVIEW' }],
  });
  const result = normalizePendingReviewCandidateRefs(fixture.queue, fixture.gate0);
  assert.equal(result.changed, true);
  assert.deepEqual(fixture.queue.reviews[0].candidateRefs, original);
  assert.equal(fixture.queue.reviews[0].candidateRefMigration.status, 'NEEDS_MANUAL_MIGRATION');
  assert.deepEqual(fixture.queue.reviews[0].candidateRefMigration.candidateIds, []);
  assert.equal(fixture.queue.reviews[0].ingestAuthorized, false);
});

test('候选引用归一化重复加载保持幂等且不授予入库权限', () => {
  const fixture = migrationFixture({
    candidateRefs: [{ runId: 'run-1', candidateId: 'candidate-wrong', detailProbeId: '' }],
    decisions: [{ candidateId: 'candidate-ambiguous', status: 'NEEDS_REVIEW' }],
  });
  const first = normalizePendingReviewCandidateRefs(fixture.queue, fixture.gate0);
  const afterFirst = JSON.stringify(fixture.queue);
  const second = normalizePendingReviewCandidateRefs(fixture.queue, fixture.gate0);
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.equal(JSON.stringify(fixture.queue), afterFirst);
  assert.equal(fixture.queue.reviews[0].ingestAuthorized, false);
  assert.equal(fixture.queue.reviews[0].formalIngestStatus, 'NOT_AUTHORIZED');
});


test('新轮开始使同商品旧审核退出且候选最多三条', () => {
  const input = seedCandidateReview([{priceMinor:10000},{priceMinor:11000},{priceMinor:12000},{priceMinor:13000}]);
  assert.equal(input.store.snapshot().reviews[0].activeCandidateRefs.length, 3);
  input.store.enqueueTasks([task('task-candidate-review')], 'SINGLE');
  input.store.startNext();
  assert.equal(input.store.snapshot().reviews[0].status, 'SUPERSEDED');
  assert.throws(() => decideSeeded(input,0,'APPROVE'), /旧轮次/);
});

test('人工删除永久排除链接且重复删除不重复记录', () => {
  const input = seedCandidateReview([{priceMinor:10000}]);
  decideSeeded(input,0,'DELETE');
  decideSeeded(input,0,'DELETE');
  assert.equal(input.store.snapshot().candidateExclusions.length, 1);
  assert.ok(input.store.candidateRule('task-candidate-review', input.gate0.runs[0].candidates[0]));
});

test('同一稳定链接的重复候选只进入一次当前审核', () => {
  const input = seedCandidateReview([{priceMinor:10000,url:'https://example.invalid/goods?id=1',goodsId:'same'},
    {priceMinor:11000,url:'https://example.invalid/goods?id=1&tracking=x',goodsId:'same'}]);
  input.store.normalizeReviewCandidateRefs(input.gate0);
  assert.equal(input.store.snapshot().reviews[0].activeCandidateRefs.length, 1);
});

test('通过保存失败保留当前候选，重试入池幂等后退出', () => {
  const input = seedCandidateReview([{priceMinor:null}]);
  const waiting = decideSeeded(input,0,'APPROVE',{priceMinor:10000,requirePool:true});
  assert.equal(waiting.candidateReviewSummary.pendingCount,1);
  assert.equal(waiting.candidateReviews[0].poolStatus,'PENDING');
  const done = input.store.markPoolApplied(input.review.id,input.review.candidateRefs[0],{action_key:'fixture',outcome:'ADDED'},input.gate0);
  assert.equal(done.status,'REVIEW_COMPLETE');
  assert.equal(done.candidateReviewSummary.pendingCount,0);
});
