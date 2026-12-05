'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { RULE_VERSION, classifySkuVersion } = require('./sku-version-semantics');

const SCHEMA_VERSION = 5;
const DEFAULT_CONDITION = 'NEW_UNOPENED';
const KNOWN_PLATFORMS = new Set(['PINDUODUO', 'TAOBAO', 'DOUYIN', 'XIAOHONGSHU']);
const nowIso = () => new Date().toISOString();
const newId = () => `monitor_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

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
  return { schemaVersion: SCHEMA_VERSION, activeTaskId: null, tasks: [] };
}

function normalizeTaskPlatform(value) {
  const platform = String(value || 'PINDUODUO').trim().toUpperCase();
  if (!KNOWN_PLATFORMS.has(platform)) throw new Error(`不支持的监控平台：${platform}`);
  return platform;
}

function defaultIntervalSchedule() {
  return {
    enabled: false, intervalDays: 1, nextDueAt: '', overdue: false,
    overdueSince: '', lastQueuedDueAt: '', lastQueueMode: '',
  };
}

function normalizedIntervalDays(value) {
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 10) throw new Error('定时监控周期只能设置为1至10天');
  return days;
}

function addInterval(anchor, intervalDays) {
  const date = new Date(anchor);
  if (Number.isNaN(date.getTime())) throw new Error('定时监控时间无效');
  return new Date(date.getTime() + normalizedIntervalDays(intervalDays) * 24 * 60 * 60 * 1000).toISOString();
}

function normalizeSchedule(input) {
  const fallback = defaultIntervalSchedule();
  const source = input && typeof input === 'object' ? input : {};
  let intervalDays = Number(source.intervalDays || 1);
  if (!Number.isInteger(intervalDays) || intervalDays < 1 || intervalDays > 10) intervalDays = 1;
  return {
    enabled: source.enabled === true,
    intervalDays,
    nextDueAt: String(source.nextDueAt || ''),
    overdue: source.overdue === true,
    overdueSince: String(source.overdueSince || ''),
    lastQueuedDueAt: String(source.lastQueuedDueAt || ''),
    lastQueueMode: String(source.lastQueueMode || ''),
    ...Object.fromEntries(Object.keys(fallback).filter((key) => source[key] === undefined).map((key) => [key, fallback[key]])),
  };
}

function migrateState(input) {
  const state = input && typeof input === 'object' ? input : initialState();
  if (state.schemaVersion === SCHEMA_VERSION) return { state, changed: false };
  if (![1, 2, 3, 4].includes(state.schemaVersion)) throw new Error('监控任务数据版本不兼容');
  state.tasks = Array.isArray(state.tasks) ? state.tasks : [];
  for (const task of state.tasks) {
    if (state.schemaVersion === 1) {
      task.enabled = task.status !== 'PAUSED';
      task.conditionExpectation = String(task.conditionExpectation || DEFAULT_CONDITION);
      task.dailyPlan = { enabled: false, preferredTime: '' };
      task.queueStatus = task.status === 'RUNNING' ? 'RUNNING' : 'IDLE';
      task.lastPriceComparison ||= null;
    }
    task.watchLevel = ['A', 'B', 'C'].includes(task.watchLevel) ? task.watchLevel : 'C';
    task.platform = normalizeTaskPlatform(task.platform);
    task.intervalSchedule = normalizeSchedule(task.intervalSchedule);
  }
  state.schemaVersion = SCHEMA_VERSION;
  return { state, changed: true };
}

function defaultSearchKeyword(brandOrStudio, productKeyword) {
  return `${String(brandOrStudio || '').trim()}${String(productKeyword || '').trim()}`;
}

function cleanStringArray(value, fallback = []) {
  if (!Array.isArray(value)) return Array.isArray(fallback) ? fallback : [];
  return value.map((item) => String(item || '').trim()).filter(Boolean);
}

class Gate0TaskStore {
  constructor(dataDir) {
    this.statePath = path.join(path.resolve(dataDir), 'gate0-monitor-tasks.json');
    if (!fs.existsSync(this.statePath)) this.save(initialState());
  }

  load() {
    const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
    const migrated = migrateState(parsed);
    if (migrated.changed) this.save(migrated.state);
    return migrated.state;
  }

  save(state) {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    const temporary = `${this.statePath}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    replaceStateFile(temporary, this.statePath);
  }

  snapshot() { return this.load(); }

  saveTask(input) {
    const state = this.load();
    const brandOrStudio = String(input.brandOrStudio || '').trim();
    const productKeyword = String(input.productKeyword || '').trim();
    if (!brandOrStudio || !productKeyword) throw new Error('品牌/厂家/工作室名和最短商品名不能为空');
    const manualSearchKeyword = String(input.searchKeyword || '').trim();
    const timestamp = nowIso();
    const existing = input.id ? state.tasks.find((item) => item.id === input.id) : null;
    const platform = normalizeTaskPlatform(existing?.platform || input.platform);
    if (existing && input.platform && normalizeTaskPlatform(input.platform) !== platform) {
      throw new Error('已建监控商品不能直接更换平台，请新建独立平台任务');
    }
    const task = existing || {
      id: newId(), platform, createdAt: timestamp, runIds: [],
      status: 'NOT_RUN', lastRunAt: '', lastRunId: '', lastValidPriceMinor: null, lastResultReason: '',
      skuAliases: [], enabled: true, queueStatus: 'IDLE', lastPriceComparison: null,
      dailyPlan: { enabled: false, preferredTime: '' },
      intervalSchedule: defaultIntervalSchedule(),
    };
    Object.assign(task, {
      platform,
      brandOrStudio,
      brandAnchor: String(input.brandAnchor || task.brandAnchor || brandOrStudio).trim(),
      brandSupplementAliases: cleanStringArray(input.brandSupplementAliases, task.brandSupplementAliases),
      productKeyword,
      coreProductName: String(input.coreProductName || task.coreProductName || productKeyword).trim(),
      coreNameAliases: cleanStringArray(input.coreNameAliases, task.coreNameAliases),
      searchKeyword: manualSearchKeyword || defaultSearchKeyword(brandOrStudio, productKeyword),
      searchKeywordMode: manualSearchKeyword ? 'USER_EDITED' : 'SIMPLE_CONCAT',
      standardProductName: String(input.standardProductName || '').trim() || defaultSearchKeyword(brandOrStudio, productKeyword),
      targetSku: String(input.targetSku || '').trim(),
      skuExpectation: String(input.skuExpectation || task.skuExpectation || '').trim(),
      conditionExpectation: String(input.conditionExpectation || task.conditionExpectation || DEFAULT_CONDITION).trim(),
      watchLevel: ['A', 'B', 'C'].includes(String(input.watchLevel || '').toUpperCase())
        ? String(input.watchLevel).toUpperCase() : (task.watchLevel || 'C'),
      enabled: input.enabled === undefined ? task.enabled !== false : Boolean(input.enabled),
      dailyPlan: { enabled: false, preferredTime: '' },
      referenceImagePath: String(input.referenceImagePath || task.referenceImagePath || ''),
      topK: 3,
      updatedAt: timestamp,
    });
    const currentSchedule = normalizeSchedule(task.intervalSchedule);
    const requestedEnabled = input.scheduleEnabled === undefined
      ? currentSchedule.enabled : input.scheduleEnabled === true;
    const requestedDays = input.intervalDays === undefined
      ? currentSchedule.intervalDays : normalizedIntervalDays(input.intervalDays);
    const scheduleChanged = requestedEnabled !== currentSchedule.enabled
      || requestedDays !== currentSchedule.intervalDays;
    if (!requestedEnabled) {
      task.intervalSchedule = { ...currentSchedule, enabled: false, intervalDays: requestedDays, nextDueAt: '', overdue: false, overdueSince: '' };
    } else if (scheduleChanged || !currentSchedule.nextDueAt) {
      task.intervalSchedule = {
        ...currentSchedule, enabled: true, intervalDays: requestedDays,
        nextDueAt: addInterval(timestamp, requestedDays), overdue: false, overdueSince: '',
      };
    } else task.intervalSchedule = currentSchedule;
    if (!existing) state.tasks.push(task);
    this.save(state);
    return task;
  }

  begin(taskId) {
    const state = this.load();
    if (state.activeTaskId && state.activeTaskId !== taskId) throw new Error('已有监控任务正在执行，PoC暂不允许并发');
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error('监控任务不存在');
    if (task.enabled === false || task.status === 'PAUSED') throw new Error('该监控任务已暂停，请先继续任务');
    state.activeTaskId = taskId;
    task.status = 'RUNNING';
    task.queueStatus = 'RUNNING';
    task.updatedAt = nowIso();
    this.save(state);
    return task;
  }

  complete(taskId, result = {}) {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error('监控任务不存在');
    const status = String(result.status || '');
    const queueStatus = String(result.queueStatus || '');
    if (queueStatus === 'AWAITING_REVIEW') task.status = 'NEEDS_REVIEW';
    else if (queueStatus === 'NEEDS_USER_AUTH') task.status = 'NEEDS_USER_AUTH';
    else if (queueStatus === 'FAILED') task.status = 'FAILED';
    else if (queueStatus === 'NO_VALID_CANDIDATE') task.status = 'NO_VALID_CANDIDATE';
    else if (queueStatus === 'PRICE_UNCHANGED') task.status = 'PRICE_UNCHANGED';
    else task.status = status.includes('PAUSED') || status.includes('REVIEW') ? 'NEEDS_REVIEW' : 'COMPLETED';
    task.queueStatus = queueStatus || 'COMPLETED';
    task.lastRunAt = nowIso();
    task.lastRunId = String(result.runId || '');
    if (task.lastRunId && !task.runIds.includes(task.lastRunId)) task.runIds.push(task.lastRunId);
    task.lastValidPriceMinor = Number.isInteger(result.lowestPriceMinor) ? result.lowestPriceMinor : null;
    task.lastResultReason = String(result.reason || status || '本轮结束');
    task.lastPriceComparison = result.priceComparison || null;
    task.updatedAt = nowIso();
    if (state.activeTaskId === taskId) state.activeTaskId = null;
    this.save(state);
    return task;
  }

  fail(taskId, reason) {
    return this.complete(taskId, { status: 'PAUSED_WITH_ERROR', reason });
  }

  reconcileUnchanged(taskId, baseline) {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error('监控任务不存在');
    task.status = 'PRICE_UNCHANGED';
    task.queueStatus = 'PRICE_UNCHANGED';
    task.lastValidPriceMinor = baseline.priceMinor;
    task.lastPriceComparison = {
      status: 'SAME', deltaMinor: 0, deltaPercent: 0,
      reason: '旧版同价待授权记录已兼容收口',
    };
    task.lastResultReason = '同商品、同成色、同SKU、同正式价格；验证完成且无需入库';
    task.updatedAt = nowIso();
    if (state.activeTaskId === taskId) state.activeTaskId = null;
    this.save(state);
    return task;
  }

  reconcileReviewOutcome(review = {}) {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === review.taskId);
    if (!task) return { changed: false, task: null, reason: '监控任务不存在' };
    const relatedRunIds = new Set((review.runIds || []).map((item) => String(item || '')));
    if (task.lastRunId && relatedRunIds.size && !relatedRunIds.has(String(task.lastRunId))) {
      return { changed: false, task, reason: '任务已有更新运行，不覆盖最新状态' };
    }
    const mapping = {
      PENDING_REVIEW: ['NEEDS_REVIEW', 'AWAITING_REVIEW'],
      REVIEW_CONFIRMED_PENDING_AUTHORIZATION: ['COMPLETED', 'COMPLETED'],
      REVIEW_AUTO_INGESTED: ['COMPLETED', 'COMPLETED'],
      REVIEW_MANUAL_PRICE_INGESTED: ['COMPLETED', 'COMPLETED'],
      CLOSED_PRICE_UNCHANGED: ['PRICE_UNCHANGED', 'PRICE_UNCHANGED'],
      REJECTED: ['COMPLETED', 'COMPLETED'],
    };
    const next = mapping[review.status];
    if (!next) return { changed: false, task, reason: '审核状态无需同步' };
    const fields = {
      status: next[0],
      queueStatus: next[1],
      lastResultReason: String(review.reviewResolutionReason || review.reason || ''),
    };
    if (Number.isInteger(review.currentPriceMinor) && review.currentPriceMinor > 0
      && review.status !== 'REJECTED') fields.lastValidPriceMinor = review.currentPriceMinor;
    if (review.comparison && review.status !== 'REJECTED') fields.lastPriceComparison = review.comparison;
    let changed = false;
    for (const [key, value] of Object.entries(fields)) {
      if (JSON.stringify(task[key]) === JSON.stringify(value)) continue;
      task[key] = value;
      changed = true;
    }
    if (changed) {
      task.reviewResolutionStatus = review.status;
      task.reviewResolutionReviewId = review.id;
      task.updatedAt = nowIso();
      if (state.activeTaskId === task.id) state.activeTaskId = null;
      this.save(state);
    }
    return { changed, task, reason: changed ? '审核派生状态已同步' : '状态已经一致' };
  }

  togglePause(taskId) {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error('监控任务不存在');
    if (task.status === 'RUNNING') throw new Error('执行中的任务不能暂停');
    task.enabled = task.status === 'PAUSED' || task.enabled === false;
    task.status = task.enabled ? 'NOT_RUN' : 'PAUSED';
    task.queueStatus = task.enabled ? 'IDLE' : 'PAUSED';
    task.updatedAt = nowIso();
    this.save(state);
    return task;
  }

  configureIntervalSchedule(taskId, input = {}, referenceTime = nowIso()) {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error('监控任务不存在');
    const current = normalizeSchedule(task.intervalSchedule);
    const enabled = input.enabled === true;
    const intervalDays = normalizedIntervalDays(input.intervalDays === undefined ? current.intervalDays : input.intervalDays);
    task.intervalSchedule = enabled
      ? {
        ...current, enabled: true, intervalDays,
        nextDueAt: addInterval(referenceTime, intervalDays), overdue: false, overdueSince: '',
      }
      : { ...current, enabled: false, intervalDays, nextDueAt: '', overdue: false, overdueSince: '' };
    task.updatedAt = String(referenceTime);
    this.save(state);
    return task;
  }

  markStartupOverdue(openedAt = nowIso()) {
    const state = this.load();
    const openedTime = new Date(openedAt).getTime();
    if (Number.isNaN(openedTime)) throw new Error('软件启动时间无效');
    const overdue = [];
    let changed = false;
    for (const task of state.tasks) {
      const schedule = normalizeSchedule(task.intervalSchedule);
      task.intervalSchedule = schedule;
      if (!schedule.enabled || !schedule.nextDueAt) continue;
      const dueTime = new Date(schedule.nextDueAt).getTime();
      if (!Number.isNaN(dueTime) && dueTime <= openedTime && !schedule.overdue) {
        schedule.overdue = true;
        schedule.overdueSince = schedule.nextDueAt;
        task.updatedAt = String(openedAt);
        changed = true;
      }
      if (schedule.overdue) overdue.push(task);
    }
    if (changed) this.save(state);
    return overdue;
  }

  dueWhileOpen(openedAt, referenceTime = nowIso()) {
    const openedTime = new Date(openedAt).getTime();
    const reference = new Date(referenceTime).getTime();
    if (Number.isNaN(openedTime) || Number.isNaN(reference)) throw new Error('定时监控检查时间无效');
    return this.load().tasks.filter((task) => {
      const schedule = normalizeSchedule(task.intervalSchedule);
      if (!schedule.enabled || schedule.overdue || !schedule.nextDueAt
        || task.enabled === false || task.status === 'PAUSED') return false;
      const dueTime = new Date(schedule.nextDueAt).getTime();
      return !Number.isNaN(dueTime) && dueTime > openedTime && dueTime <= reference;
    });
  }

  markIntervalQueued(taskId, mode, referenceTime = nowIso()) {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error('监控任务不存在');
    const schedule = normalizeSchedule(task.intervalSchedule);
    if (!schedule.enabled) throw new Error('该商品没有启用定时监控');
    const anchor = mode === 'MAKEUP' ? referenceTime : (schedule.nextDueAt || referenceTime);
    let nextDueAt = addInterval(anchor, schedule.intervalDays);
    while (new Date(nextDueAt).getTime() <= new Date(referenceTime).getTime()) {
      nextDueAt = addInterval(nextDueAt, schedule.intervalDays);
    }
    task.intervalSchedule = {
      ...schedule, nextDueAt, overdue: false, overdueSince: '',
      lastQueuedDueAt: String(referenceTime), lastQueueMode: mode === 'MAKEUP' ? 'MAKEUP' : 'AUTO',
    };
    task.updatedAt = String(referenceTime);
    this.save(state);
    return task;
  }

  confirmSkuAlias(taskId, targetSku, pageSku, note = '') {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error('监控任务不存在');
    const target = String(targetSku || '').trim();
    const alias = String(pageSku || '').trim();
    if (!target || !alias) throw new Error('目标SKU和页面SKU别名不能为空');
    task.skuAliases ||= [];
    if (!task.skuAliases.some((item) => item.confirmedMapping?.targetSku === target && item.confirmedMapping?.pageSku === alias)) {
      task.skuAliases.push({
        ruleType: 'SKU_VERSION_SEMANTIC_ALIAS',
        targetSemantic: classifySkuVersion(target).semantic,
        confirmedMapping: { targetSku: target, pageSku: alias },
        source: 'HUMAN_CONFIRMED',
        scope: { type: 'MONITOR_TASK', taskId },
        ruleVersion: RULE_VERSION,
        note: String(note || ''),
        confirmedAt: nowIso(),
      });
    }
    task.updatedAt = nowIso();
    this.save(state);
    return task;
  }
}

module.exports = {
  Gate0TaskStore,
  defaultSearchKeyword,
  initialState,
  migrateState,
  SCHEMA_VERSION,
  DEFAULT_CONDITION,
  defaultIntervalSchedule,
  normalizedIntervalDays,
  addInterval,
  normalizeSchedule,
  normalizeTaskPlatform,
};
