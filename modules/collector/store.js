'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = 1;

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function emptyState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    settings: {
      enabledPlatform: 'pinduoduo',
      platformPriority: ['pinduoduo', 'taobao', 'douyin'],
      schedulerPollSeconds: 60,
      automaticDueChecks: false,
    },
    tasks: [],
    pending: [],
    observations: [],
    ruleRevisions: [],
  };
}

class CollectorStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.statePath = path.join(this.dataDir, 'state.json');
    this.evidenceDir = path.join(this.dataDir, 'evidence');
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    if (!fs.existsSync(this.statePath)) this.save(emptyState());
  }

  load() {
    try {
      const state = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (state.schemaVersion !== SCHEMA_VERSION) {
        throw new Error(`不支持的采集数据版本：${state.schemaVersion}`);
      }
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') {
        const state = emptyState();
        this.save(state);
        return state;
      }
      throw error;
    }
  }

  save(state) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tempPath = `${this.statePath}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tempPath, this.statePath);
  }

  snapshot() {
    const state = this.load();
    return {
      settings: state.settings,
      tasks: state.tasks.filter((item) => !item.archivedAt),
      pending: state.pending.filter((item) => item.status === 'pending'),
      observations: state.observations.slice(-50).reverse(),
      ruleRevisions: state.ruleRevisions.slice(-30).reverse(),
    };
  }

  updateSettings(patch) {
    const state = this.load();
    state.settings = { ...state.settings, ...patch };
    this.save(state);
    return state.settings;
  }

  saveTask(input) {
    const state = this.load();
    const timestamp = nowIso();
    const intervalHours = Math.max(1, Number(input.intervalHours || 72));
    const task = input.id
      ? state.tasks.find((item) => item.id === input.id && !item.archivedAt)
      : null;

    const values = {
      productName: String(input.productName || '').trim(),
      platform: String(input.platform || 'pinduoduo'),
      url: String(input.url || '').trim(),
      targetSku: String(input.targetSku || '').trim(),
      singleSku: Boolean(input.singleSku),
      brand: String(input.brand || '').trim(),
      exclusions: Array.from(new Set((input.exclusions || []).map((item) => String(item).trim()).filter(Boolean))),
      intervalHours,
      autoRun: Boolean(input.autoRun),
      optionalPriceRange: {
        minCents: input.optionalPriceRange?.minCents !== null
          && input.optionalPriceRange?.minCents !== ''
          && Number.isFinite(Number(input.optionalPriceRange?.minCents))
          ? Number(input.optionalPriceRange.minCents)
          : null,
        maxCents: input.optionalPriceRange?.maxCents !== null
          && input.optionalPriceRange?.maxCents !== ''
          && Number.isFinite(Number(input.optionalPriceRange?.maxCents))
          ? Number(input.optionalPriceRange.maxCents)
          : null,
      },
      descriptors: input.descriptors || {},
      learnedRules: input.learnedRules || task?.learnedRules || [],
      updatedAt: timestamp,
    };

    if (!values.productName || !values.url || !values.targetSku) {
      throw new Error('商品名称、固定链接和目标SKU不能为空');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(values.url);
    } catch (_) {
      throw new Error('固定商品链接格式不正确');
    }
    const pinduoduoHost = parsedUrl.hostname === 'yangkeduo.com'
      || parsedUrl.hostname.endsWith('.yangkeduo.com')
      || parsedUrl.hostname === 'pinduoduo.com'
      || parsedUrl.hostname.endsWith('.pinduoduo.com');
    if (values.platform === 'pinduoduo' && (parsedUrl.protocol !== 'https:' || !pinduoduoHost)) {
      throw new Error('当前PoC只能保存HTTPS拼多多商品链接');
    }
    if (!values.descriptors.productName || !values.descriptors.sku || !values.descriptors.price) {
      throw new Error('必须完成商品名称、SKU和价格点选');
    }

    if (task) {
      Object.assign(task, values);
      this.addRuleRevisionToState(state, task.id, 'page', '用户更新可视化采集配置', values.descriptors);
    } else {
      const created = {
        id: newId('task'),
        ...values,
        createdAt: timestamp,
        lastRunAt: null,
        nextRunAt: timestamp,
        lastDecision: '尚未检查',
        lastError: '',
        archivedAt: null,
      };
      state.tasks.push(created);
      this.addRuleRevisionToState(state, created.id, 'page', '首次可视化配置', values.descriptors);
    }
    this.save(state);
    return task || state.tasks[state.tasks.length - 1];
  }

  getTask(taskId) {
    return this.load().tasks.find((item) => item.id === taskId && !item.archivedAt) || null;
  }

  archiveTask(taskId) {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId && !item.archivedAt);
    if (!task) throw new Error('监控任务不存在');
    task.archivedAt = nowIso();
    task.autoRun = false;
    task.updatedAt = task.archivedAt;
    this.save(state);
  }

  addRuleRevisionToState(state, taskId, scope, reason, rule) {
    state.ruleRevisions.push({
      id: newId('rule'),
      taskId,
      scope,
      reason,
      rule,
      createdAt: nowIso(),
    });
  }

  updatePriceDescriptor(taskId, descriptor, reason = '人工重新点选价格') {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId && !item.archivedAt);
    if (!task) throw new Error('监控任务不存在');
    task.descriptors.price = descriptor;
    task.updatedAt = nowIso();
    this.addRuleRevisionToState(state, taskId, 'page', reason, { price: descriptor });
    this.save(state);
    return task;
  }

  learnFromConfirmation(taskId, learnedRule, reason) {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId && !item.archivedAt);
    if (!task) throw new Error('监控任务不存在');
    task.learnedRules = task.learnedRules || [];
    const enriched = { id: newId('learned'), ...learnedRule, createdAt: nowIso() };
    task.learnedRules.push(enriched);
    task.updatedAt = enriched.createdAt;
    this.addRuleRevisionToState(state, taskId, learnedRule.scope || 'product', reason, enriched);
    this.save(state);
    return enriched;
  }

  markRun(taskId, decision, errorText = '') {
    const state = this.load();
    const task = state.tasks.find((item) => item.id === taskId && !item.archivedAt);
    if (!task) return;
    const timestamp = nowIso();
    task.lastRunAt = timestamp;
    task.nextRunAt = new Date(Date.now() + task.intervalHours * 3600_000).toISOString();
    task.lastDecision = decision;
    task.lastError = errorText;
    task.updatedAt = timestamp;
    this.save(state);
  }

  dueTasks({ automaticOnly = false } = {}) {
    const now = Date.now();
    return this.load().tasks.filter((task) => {
      if (task.archivedAt) return false;
      if (automaticOnly && !task.autoRun) return false;
      return !task.nextRunAt || Date.parse(task.nextRunAt) <= now;
    });
  }

  latestAccepted(taskId) {
    const items = this.load().observations.filter(
      (item) => item.taskId === taskId && ['auto', 'human_confirmed', 'human_corrected'].includes(item.decision),
    );
    return items.length ? items[items.length - 1] : null;
  }

  addObservation(input) {
    const state = this.load();
    const duplicate = state.observations.find(
      (item) => item.taskId === input.taskId
        && item.collectedAt === input.collectedAt
        && item.priceCents === input.priceCents,
    );
    if (duplicate) return duplicate;
    const observation = {
      id: newId('observation'),
      ...input,
      recordedAt: nowIso(),
    };
    state.observations.push(observation);
    this.save(state);
    return observation;
  }

  addPending(input) {
    const state = this.load();
    const existing = state.pending.find(
      (item) => item.taskId === input.taskId && item.status === 'pending',
    );
    if (existing) {
      Object.assign(existing, input, { updatedAt: nowIso() });
      this.save(state);
      return existing;
    }
    const pending = {
      id: newId('pending'),
      status: 'pending',
      ...input,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    state.pending.push(pending);
    this.save(state);
    return pending;
  }

  resolvePending(pendingId, resolution) {
    const state = this.load();
    const pending = state.pending.find((item) => item.id === pendingId && item.status === 'pending');
    if (!pending) throw new Error('待确认记录不存在或已处理');
    pending.status = resolution.status || 'resolved';
    pending.resolution = resolution;
    pending.resolvedAt = nowIso();
    pending.updatedAt = pending.resolvedAt;
    this.save(state);
    return pending;
  }
}

module.exports = { CollectorStore, emptyState };
