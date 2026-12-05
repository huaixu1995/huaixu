'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { assessExtraction, contextSignature } = require('./evaluator');
const { buildExtractionScript, buildPickerScript } = require('./page-scripts');

class CollectorController {
  constructor({ store, getMarketView, navigate, onStateChanged, onPending }) {
    this.store = store;
    this.getMarketView = getMarketView;
    this.navigate = navigate;
    this.onStateChanged = onStateChanged;
    this.onPending = onPending;
    this.running = false;
  }

  currentPage() {
    const view = this.getMarketView();
    if (!view || view.webContents.isDestroyed()) return { url: '', title: '', platform: 'market' };
    const url = view.webContents.getURL();
    return {
      url,
      title: view.webContents.getTitle(),
      platform: /yangkeduo|pinduoduo/i.test(url) ? 'pinduoduo'
        : /taobao|tmall/i.test(url) ? 'taobao'
          : /douyin/i.test(url) ? 'douyin'
            : /xiaohongshu/i.test(url) ? 'xiaohongshu' : 'market',
    };
  }

  state() {
    return { ...this.store.snapshot(), currentPage: this.currentPage(), running: this.running };
  }

  emitState() {
    this.onStateChanged?.(this.state());
  }

  async pick(field) {
    const view = this.getMarketView();
    if (!view || view.webContents.isDestroyed()) throw new Error('左侧市场浏览器不可用');
    const page = this.currentPage();
    if (page.platform !== 'pinduoduo') throw new Error('当前PoC只启用拼多多，请先打开拼多多商品页');
    return view.webContents.executeJavaScript(buildPickerScript(field), true);
  }

  saveTask(payload) {
    if (payload.platform !== 'pinduoduo') throw new Error('当前PoC只允许保存拼多多任务');
    const task = this.store.saveTask(payload);
    this.emitState();
    return task;
  }

  async captureEvidence(taskId) {
    const view = this.getMarketView();
    const filename = `${taskId}_${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
    const evidencePath = path.join(this.store.evidenceDir, filename);
    const image = await view.webContents.capturePage();
    fs.writeFileSync(evidencePath, image.toPNG());
    return evidencePath;
  }

  async runTask(taskId, { automatic = false } = {}) {
    if (this.running) throw new Error('已有采集任务正在执行');
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('监控任务不存在');
    if (automatic && !task.autoRun) return null;
    this.running = true;
    this.emitState();
    try {
      await this.navigate(task.url);
      await new Promise((resolve) => setTimeout(resolve, 1800));
      const view = this.getMarketView();
      const extraction = await view.webContents.executeJavaScript(buildExtractionScript(task));
      const evidencePath = await this.captureEvidence(task.id);
      const previous = this.store.latestAccepted(task.id);
      const assessment = assessExtraction(task, extraction, previous);
      const common = {
        taskId: task.id,
        productName: task.productName,
        targetSku: task.targetSku,
        platform: task.platform,
        url: extraction.pageUrl,
        collectedAt: extraction.collectedAt,
        confidence: assessment.confidence,
        evidencePath,
        extraction,
        assessment,
      };
      if (assessment.status === 'auto') {
        this.store.addObservation({
          ...common,
          priceCents: assessment.priceCents,
          decision: 'auto',
          confirmationSource: '规则自动确认',
        });
        this.store.markRun(task.id, '自动记录');
      } else {
        const pending = this.store.addPending(common);
        this.store.markRun(task.id, '待人工确认', assessment.blockers.join('；'));
        this.onPending?.(pending);
      }
      return { extraction, assessment };
    } catch (error) {
      this.store.addPending({
        taskId: task.id,
        productName: task.productName,
        targetSku: task.targetSku,
        platform: task.platform,
        url: task.url,
        collectedAt: new Date().toISOString(),
        confidence: 0,
        extraction: null,
        assessment: { status: 'pending', candidates: [], blockers: [error.message], reasons: [] },
        evidencePath: '',
      });
      this.store.markRun(task.id, '执行失败，待人工确认', error.message);
      this.onPending?.();
      throw error;
    } finally {
      this.running = false;
      this.emitState();
    }
  }

  async runDue({ automaticOnly = false } = {}) {
    const tasks = this.store.dueTasks({ automaticOnly });
    const results = [];
    for (const task of tasks) {
      try {
        results.push(await this.runTask(task.id, { automatic: automaticOnly }));
      } catch (error) {
        results.push({ error: error.message, taskId: task.id });
      }
    }
    return results;
  }

  resolvePending(payload) {
    const state = this.store.load();
    const pending = state.pending.find((item) => item.id === payload.pendingId && item.status === 'pending');
    if (!pending) throw new Error('待确认记录不存在');
    const task = state.tasks.find((item) => item.id === pending.taskId && !item.archivedAt);
    if (!task) throw new Error('对应监控任务不存在');
    const candidate = Number.isInteger(payload.candidateIndex)
      ? pending.assessment.candidates.find((item) => item.index === payload.candidateIndex)
      : null;
    const enteredPrice = Number(payload.priceCents);
    const priceCents = Number.isInteger(enteredPrice) && enteredPrice > 0
      ? enteredPrice
      : candidate?.amountCents;
    if (!Number.isInteger(priceCents) || priceCents <= 0) throw new Error('请输入有效确认价格');
    const corrected = !candidate || candidate.amountCents !== priceCents;
    const decision = corrected ? 'human_corrected' : 'human_confirmed';
    this.store.addObservation({
      taskId: task.id,
      productName: task.productName,
      targetSku: task.targetSku,
      platform: task.platform,
      url: pending.url,
      priceCents,
      collectedAt: pending.collectedAt,
      confidence: 100,
      decision,
      confirmationSource: corrected ? '人工纠正' : '人工确认候选',
      evidencePath: pending.evidencePath,
      assessment: pending.assessment,
      note: String(payload.note || '').trim(),
    });
    if (candidate) {
      this.store.learnFromConfirmation(task.id, {
        scope: 'product',
        type: 'approved-price-context',
        contextSignature: contextSignature(candidate.context),
        candidateSource: candidate.source,
      }, '人工确认候选价格，沉淀商品级价格上下文');
    } else {
      this.store.learnFromConfirmation(task.id, {
        scope: 'product',
        type: 'correction-sample',
        correctedPriceCents: priceCents,
        originalCandidates: pending.assessment.candidates.map((item) => item.amountCents),
      }, '人工纠正价格，保存确认样本；后续建议重新点选价格规则');
    }
    this.store.resolvePending(pending.id, { status: 'resolved', decision, priceCents, note: payload.note || '' });
    this.emitState();
  }

  skipPending(pendingId) {
    this.store.resolvePending(pendingId, { status: 'skipped', decision: '人工跳过' });
    this.emitState();
  }

  async reselectPrice(pendingId) {
    const state = this.store.load();
    const pending = state.pending.find((item) => item.id === pendingId && item.status === 'pending');
    if (!pending) throw new Error('待确认记录不存在');
    const result = await this.pick('价格');
    if (!result?.ok) return result;
    this.store.updatePriceDescriptor(pending.taskId, result.descriptor, '人工处理待确认记录时重新点选价格');
    this.store.resolvePending(pendingId, { status: 'rule_updated', decision: '更新页面级价格规则' });
    this.emitState();
    return result;
  }
}

module.exports = { CollectorController };
