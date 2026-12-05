'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { Gate0TaskStore, defaultSearchKeyword, SCHEMA_VERSION } = require('./gate0-task-store');

const temporaryDirectory = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xunpin-monitor-task-'));

test('默认搜索词严格等于品牌工作室加最短商品名', () => {
  assert.equal(defaultSearchKeyword('怪人模型', '555'), '怪人模型555');
  const store = new Gate0TaskStore(temporaryDirectory());
  const task = store.saveTask({ brandOrStudio: '怪人模型', productKeyword: '555', standardProductName: '标准名' });
  assert.equal(task.searchKeyword, '怪人模型555');
  assert.equal(task.searchKeywordMode, 'SIMPLE_CONCAT');
});

test('用户手工填写的最终搜索词原样保存且不扩写', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const task = store.saveTask({
    brandOrStudio: '怪人模型', productKeyword: '555', searchKeyword: '怪人模型 555', standardProductName: '标准名',
  });
  assert.equal(task.searchKeyword, '怪人模型 555');
  assert.equal(task.searchKeywordMode, 'USER_EDITED');
});

test('商品等级随监控任务保存且旧任务迁移默认C级', () => {
  const directory = temporaryDirectory();
  const store = new Gate0TaskStore(directory);
  const task = store.saveTask({
    brandOrStudio: '脱敏品牌', productKeyword: '商品甲', standardProductName: '脱敏商品甲', watchLevel: 'A',
  });
  assert.equal(task.watchLevel, 'A');
  const raw = store.snapshot();
  raw.schemaVersion = 2;
  delete raw.tasks[0].watchLevel;
  fs.writeFileSync(store.statePath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  assert.equal(store.snapshot().schemaVersion, SCHEMA_VERSION);
  assert.equal(store.snapshot().tasks[0].watchLevel, 'C');
});

test('新建监控任务只写隔离的任务状态文件', () => {
  const directory = temporaryDirectory();
  const rightState = path.join(directory, 'state.json');
  fs.writeFileSync(rightState, '{"right":"sentinel"}\n', 'utf8');
  const before = fs.readFileSync(rightState, 'utf8');
  const store = new Gate0TaskStore(directory);
  store.saveTask({ brandOrStudio: '怪人模型', productKeyword: '555', standardProductName: '标准名' });
  assert.equal(fs.readFileSync(rightState, 'utf8'), before);
});

test('旧任务迁移与新任务都明确保留拼多多平台作用域', () => {
  const directory = temporaryDirectory();
  fs.writeFileSync(path.join(directory, 'gate0-monitor-tasks.json'), JSON.stringify({
    schemaVersion: 4,
    activeTaskId: null,
    tasks: [{
      id: 'legacy-platform-task', status: 'COMPLETED', enabled: true,
      brandOrStudio: '脱敏品牌', productKeyword: '脱敏商品', watchLevel: 'A',
      intervalSchedule: { enabled: false, intervalDays: 1 },
    }],
  }));
  const store = new Gate0TaskStore(directory);
  const migrated = store.snapshot();
  assert.equal(migrated.schemaVersion, SCHEMA_VERSION);
  assert.equal(migrated.tasks[0].platform, 'PINDUODUO');
  const created = store.saveTask({
    brandOrStudio: '脱敏品牌', productKeyword: '新商品', standardProductName: '新商品',
    platform: 'PINDUODUO',
  });
  assert.equal(created.platform, 'PINDUODUO');
  assert.throws(() => store.saveTask({ ...created, id: created.id, platform: 'TAOBAO' }), /不能直接更换平台/);
});

test('一项长期任务可以关联多次独立Gate0运行', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const task = store.saveTask({ brandOrStudio: '怪人模型', productKeyword: '555', standardProductName: '标准名' });
  store.begin(task.id);
  store.complete(task.id, { status: 'TOPK_FINISHED_NO_VALID_DETAIL', runId: 'run-1' });
  store.begin(task.id);
  const completed = store.complete(task.id, { status: 'PAUSED_AT_SKU_REVIEW', runId: 'run-2' });
  assert.deepEqual(completed.runIds, ['run-1', 'run-2']);
  assert.equal(completed.lastRunId, 'run-2');
});

test('PoC一次只允许执行一个监控任务', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const first = store.saveTask({ brandOrStudio: '甲工作室', productKeyword: 'A', standardProductName: 'A' });
  const second = store.saveTask({ brandOrStudio: '乙工作室', productKeyword: 'B', standardProductName: 'B' });
  store.begin(first.id);
  assert.throws(() => store.begin(second.id), /不允许并发/);
});

test('一个平台失败只暂停当前任务且不覆盖其他平台历史', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const pdd = store.saveTask({
    platform: 'PINDUODUO', brandOrStudio: '脱敏品牌', productKeyword: '同名商品', standardProductName: '同名商品',
  });
  const taobao = store.saveTask({
    platform: 'TAOBAO', brandOrStudio: '脱敏品牌', productKeyword: '同名商品', standardProductName: '同名商品',
  });
  store.begin(pdd.id);
  store.complete(pdd.id, { status: 'COMPLETED', runId: 'pdd-history', lowestPriceMinor: 27000 });
  store.begin(taobao.id);
  store.fail(taobao.id, '淘宝隔离夹具模拟页面结构变化');
  const state = store.snapshot();
  const preserved = state.tasks.find((item) => item.id === pdd.id);
  const failed = state.tasks.find((item) => item.id === taobao.id);
  assert.equal(preserved.platform, 'PINDUODUO');
  assert.equal(preserved.status, 'COMPLETED');
  assert.deepEqual(preserved.runIds, ['pdd-history']);
  assert.equal(preserved.lastValidPriceMinor, 27000);
  assert.equal(failed.platform, 'TAOBAO');
  assert.equal(failed.status, 'NEEDS_REVIEW');
  assert.match(failed.lastResultReason, /页面结构变化/);
});

test('人工确认基础形态到基础版会生成有版本的商品级规则', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const task = store.saveTask({
    brandOrStudio: '怪人模型', productKeyword: '555', targetSku: '基础形态', standardProductName: '标准名',
  });
  const updated = store.confirmSkuAlias(task.id, '基础形态', '基础版', '用户确认普通版本命名');
  assert.equal(updated.skuAliases.length, 1);
  assert.equal(updated.skuAliases[0].ruleType, 'SKU_VERSION_SEMANTIC_ALIAS');
  assert.equal(updated.skuAliases[0].targetSemantic, 'NORMAL_VERSION');
  assert.deepEqual(updated.skuAliases[0].confirmedMapping, { targetSku: '基础形态', pageSku: '基础版' });
  assert.equal(updated.skuAliases[0].source, 'HUMAN_CONFIRMED');
  assert.equal(updated.skuAliases[0].scope.taskId, task.id);
  assert.equal(updated.skuAliases[0].ruleVersion, 'SKU_VERSION_SEMANTICS_V1');
});

test('独立商品保存自己的身份锚点且不继承上一任务SKU规则', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const first = store.saveTask({
    brandOrStudio: '怪人模型', productKeyword: '555', targetSku: '基础形态', standardProductName: '标准名',
  });
  store.confirmSkuAlias(first.id, '基础形态', '基础版', '旧商品规则');
  const second = store.saveTask({
    brandOrStudio: '魔契可动 Demoniacal Fit',
    brandAnchor: '魔契可动',
    brandSupplementAliases: ['Demoniacal Fit'],
    productKeyword: '魔契可动超四悟空',
    coreProductName: '超四悟空',
    coreNameAliases: ['超四孙悟空'],
    searchKeyword: '魔契可动超四悟空',
    standardProductName: '现货 魔契可动 Demoniacal Fit 狂野之力释放天性超四孙悟空',
    targetSku: '单版本、无多余规格',
    skuExpectation: 'SINGLE_NO_EXTRA_OPTIONS',
    conditionExpectation: 'NEW_UNOPENED',
  });
  assert.equal(second.searchKeyword, '魔契可动超四悟空');
  assert.equal(second.brandAnchor, '魔契可动');
  assert.deepEqual(second.brandSupplementAliases, ['Demoniacal Fit']);
  assert.equal(second.coreProductName, '超四悟空');
  assert.deepEqual(second.coreNameAliases, ['超四孙悟空']);
  assert.equal(second.skuExpectation, 'SINGLE_NO_EXTRA_OPTIONS');
  assert.equal(second.conditionExpectation, 'NEW_UNOPENED');
  assert.deepEqual(second.skuAliases, []);
  assert.equal(store.snapshot().tasks.find((item) => item.id === first.id).skuAliases.length, 1);
});

test('旧版监控对象迁移后保留运行和商品级规则并默认全新', () => {
  const directory = temporaryDirectory();
  fs.writeFileSync(path.join(directory, 'gate0-monitor-tasks.json'), `${JSON.stringify({
    schemaVersion: 1,
    activeTaskId: null,
    tasks: [{
      id: 'monitor-old', platform: 'PINDUODUO', status: 'COMPLETED', runIds: ['run-1'],
      brandOrStudio: '怪人模型', productKeyword: '555', searchKeyword: '怪人模型555',
      standardProductName: '怪人模型 555', targetSku: '基础形态',
      skuAliases: [{ source: 'HUMAN_CONFIRMED', confirmedMapping: { targetSku: '基础形态', pageSku: '基础版' } }],
    }],
  }, null, 2)}\n`, 'utf8');
  const state = new Gate0TaskStore(directory).snapshot();
  assert.equal(state.schemaVersion, SCHEMA_VERSION);
  assert.deepEqual(state.tasks[0].runIds, ['run-1']);
  assert.equal(state.tasks[0].skuAliases.length, 1);
  assert.equal(state.tasks[0].conditionExpectation, 'NEW_UNOPENED');
  assert.equal(state.tasks[0].enabled, true);
  assert.deepEqual(state.tasks[0].dailyPlan, { enabled: false, preferredTime: '' });
});

test('审核收口同步任务状态并重复协调保持幂等', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const task = store.saveTask({ brandOrStudio: '脱敏品牌', productKeyword: '商品', standardProductName: '脱敏商品' });
  store.begin(task.id);
  store.complete(task.id, { status: 'NEEDS_REVIEW', queueStatus: 'AWAITING_REVIEW', runId: 'run-review' });
  const review = {
    id: 'review-1', taskId: task.id, runIds: ['run-review'],
    status: 'REVIEW_CONFIRMED_PENDING_AUTHORIZATION', currentPriceMinor: 31500,
    comparison: { status: 'UP', deltaMinor: 4500 }, reviewResolutionReason: '审核完成，等待正式入库授权',
  };
  const first = store.reconcileReviewOutcome(review);
  const afterFirst = fs.readFileSync(store.statePath, 'utf8');
  const second = store.reconcileReviewOutcome(review);
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.equal(fs.readFileSync(store.statePath, 'utf8'), afterFirst);
  assert.equal(store.snapshot().tasks[0].status, 'COMPLETED');
  assert.equal(store.snapshot().tasks[0].queueStatus, 'COMPLETED');
});

test('旧审核不得覆盖已有更新运行的任务状态', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const task = store.saveTask({ brandOrStudio: '脱敏品牌', productKeyword: '商品', standardProductName: '脱敏商品' });
  store.begin(task.id);
  store.complete(task.id, { status: 'COMPLETED', queueStatus: 'COMPLETED', runId: 'run-new' });
  const result = store.reconcileReviewOutcome({
    id: 'review-old', taskId: task.id, runIds: ['run-old'], status: 'PENDING_REVIEW',
  });
  assert.equal(result.changed, false);
  assert.match(result.reason, /不覆盖最新状态/);
  assert.equal(store.snapshot().tasks[0].status, 'COMPLETED');
});

test('每商品定时监控默认关闭且1至10天按24小时计算', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const task = store.saveTask({ brandOrStudio: '脱敏品牌', productKeyword: '周期商品', standardProductName: '周期商品' });
  assert.equal(task.intervalSchedule.enabled, false);
  assert.equal(task.intervalSchedule.intervalDays, 1);
  assert.equal(task.intervalSchedule.nextDueAt, '');
  assert.throws(() => store.configureIntervalSchedule(task.id, { enabled: true, intervalDays: 0 }), /1至10天/);
  assert.throws(() => store.configureIntervalSchedule(task.id, { enabled: true, intervalDays: 11 }), /1至10天/);

  const openedAt = '2026-09-04T00:00:00.000Z';
  const configured = store.configureIntervalSchedule(task.id, { enabled: true, intervalDays: 1 }, openedAt);
  assert.equal(configured.intervalSchedule.nextDueAt, '2026-09-05T00:00:00.000Z');
  assert.equal(store.dueWhileOpen(openedAt, '2026-09-04T23:59:59.999Z').length, 0);
  assert.deepEqual(store.dueWhileOpen(openedAt, '2026-09-05T00:00:00.000Z').map((item) => item.id), [task.id]);
});

test('手动采集不改周期，开机前到期只标红，补采后从点击时刻重排', () => {
  const directory = temporaryDirectory();
  const store = new Gate0TaskStore(directory);
  const task = store.saveTask({ brandOrStudio: '脱敏品牌', productKeyword: '补采商品', standardProductName: '补采商品' });
  store.configureIntervalSchedule(task.id, { enabled: true, intervalDays: 2 }, '2026-09-01T00:00:00.000Z');
  const dueBeforeManual = store.snapshot().tasks[0].intervalSchedule.nextDueAt;
  store.begin(task.id);
  store.complete(task.id, { status: 'COMPLETED', runId: 'manual-run' });
  assert.equal(store.snapshot().tasks[0].intervalSchedule.nextDueAt, dueBeforeManual);

  const reopened = new Gate0TaskStore(directory);
  const overdue = reopened.markStartupOverdue('2026-09-03T01:00:00.000Z');
  assert.deepEqual(overdue.map((item) => item.id), [task.id]);
  assert.equal(reopened.snapshot().tasks[0].intervalSchedule.overdue, true);
  assert.equal(reopened.dueWhileOpen('2026-09-03T01:00:00.000Z', '2026-09-10T00:00:00.000Z').length, 0);
  const makeup = reopened.markIntervalQueued(task.id, 'MAKEUP', '2026-09-03T02:00:00.000Z');
  assert.equal(makeup.intervalSchedule.overdue, false);
  assert.equal(makeup.intervalSchedule.lastQueueMode, 'MAKEUP');
  assert.equal(makeup.intervalSchedule.nextDueAt, '2026-09-05T02:00:00.000Z');
});

test('软件开着跨过到期点只领取一次并推进到下一周期', () => {
  const store = new Gate0TaskStore(temporaryDirectory());
  const task = store.saveTask({ brandOrStudio: '脱敏品牌', productKeyword: '自动商品', standardProductName: '自动商品' });
  const openedAt = '2026-09-01T00:00:00.000Z';
  store.configureIntervalSchedule(task.id, { enabled: true, intervalDays: 1 }, openedAt);
  const due = store.dueWhileOpen(openedAt, '2026-09-02T00:00:01.000Z');
  assert.equal(due.length, 1);
  const queued = store.markIntervalQueued(task.id, 'AUTO', '2026-09-02T00:00:01.000Z');
  assert.equal(queued.intervalSchedule.lastQueueMode, 'AUTO');
  assert.equal(queued.intervalSchedule.nextDueAt, '2026-09-03T00:00:00.000Z');
  assert.equal(store.dueWhileOpen(openedAt, '2026-09-02T12:00:00.000Z').length, 0);
});
