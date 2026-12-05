'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { createPlatformAdapter, normalizePlatform, registeredPlatforms } = require('./adapters/registry');
const { Gate0Store } = require('./gate0-store');
const { Gate0TaskStore } = require('./gate0-task-store');
const { Gate0RunQueueStore, exclusionMatches } = require('./gate0-run-queue');
const { planSkuMatrix } = require('./sku-matrix');
const { buildSelectCombinationOptionScript } = require('./gate0-page-scripts');

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const SCREENSHOT_RETRY_DELAYS = [0, 180, 420];
const SCREENSHOT_ATTEMPT_TIMEOUT_MS = 5000;
const STABILITY_MINIMUM_WAIT_MS = 1800;
const STABILITY_POLL_MS = 500;
const STABILITY_MAX_POLLS = 10;

function canonicalOpenedSource(urlText) {
  try {
    const parsed = new URL(String(urlText || ''));
    if (!/^https?:$/i.test(parsed.protocol)) return null;
    const idKeys = ['goods_id', 'item_id', 'id'];
    const idKey = idKeys.find((key) => parsed.searchParams.get(key));
    const goodsId = idKey ? String(parsed.searchParams.get(idKey) || '').trim() : '';
    const url = goodsId
      ? `${parsed.origin}${parsed.pathname}?${idKey}=${encodeURIComponent(goodsId)}`
      : `${parsed.origin}${parsed.pathname}`;
    return { url, goodsId };
  } catch (_) {
    return null;
  }
}

class Gate0Controller {
  constructor({ dataDir, getMarketView, navigate, onStateChanged, openedAt = new Date().toISOString(), screenshotAttemptTimeoutMs = SCREENSHOT_ATTEMPT_TIMEOUT_MS }) {
    this.store = new Gate0Store(dataDir);
    this.taskStore = new Gate0TaskStore(dataDir);
    this.queueStore = new Gate0RunQueueStore(dataDir);
    this.queueStore.normalizeReviewCandidateRefs(this.store.load());
    this.openedAt = String(openedAt);
    this.taskStore.markStartupOverdue(this.openedAt);
    this.getMarketView = getMarketView;
    this.navigate = navigate;
    this.onStateChanged = onStateChanged;
    this.screenshotAttemptTimeoutMs = Math.max(1, Number(screenshotAttemptTimeoutMs) || SCREENSHOT_ATTEMPT_TIMEOUT_MS);
    this.adapters = new Map(registeredPlatforms().map((platform) => [platform, createPlatformAdapter(platform)]));
    // 保留旧调用兼容；新流程必须根据任务或运行的平台选择适配器。
    this.adapter = this.adapters.get('PINDUODUO');
  }

  adapterFor(platform) {
    const normalized = normalizePlatform(platform);
    const adapter = this.adapters.get(normalized);
    if (!adapter) throw new Error(`平台 ${normalized} 尚未接入采集适配器`);
    return adapter;
  }

  activeAdapter() {
    const run = this.requireRun();
    return this.adapterFor(run.platform);
  }

  state() {
    const queue = this.queueStore.snapshot();
    const runs = new Map(this.store.load().runs.map(run => [run.id, run]));
    queue.items = queue.items.map(item => {
      const run = runs.get(item.runId);
      const sources = [...new Set((run?.candidates || []).filter(candidate => !(queue.candidateExclusions || []).some(rule => rule.active !== false && exclusionMatches(rule, item.taskId, candidate))).map(candidate => candidate.url).filter(url => {
        try { const parsed = new URL(url); return /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password; } catch (_) { return false; }
      }))].slice(0, 3);
      return { ...item, recoverySources: sources, capturedCandidateCount: run?.candidates?.length || 0 };
    });
    return {
      ...this.store.snapshot(),
      monitorTasks: this.taskStore.snapshot(),
      runQueue: queue,
    };
  }
  emitState() { this.onStateChanged?.(); }

  saveMonitorTask(payload) {
    const adapter = this.adapterFor(payload.platform || 'PINDUODUO');
    let referenceImagePath = payload.referenceImagePath || '';
    if (payload.referenceImage?.base64) referenceImagePath = this.store.saveReferenceImage(payload.referenceImage);
    const task = this.taskStore.saveTask({ ...payload, platform: adapter.platform, referenceImagePath });
    this.emitState();
    return task;
  }

  toggleMonitorTask(taskId) {
    const task = this.taskStore.togglePause(taskId);
    this.emitState();
    return task;
  }

  configureMonitorSchedule(taskId, payload = {}) {
    const task = this.taskStore.configureIntervalSchedule(taskId, payload);
    this.emitState();
    return task;
  }

  enqueueDueMonitorTasks(referenceTime = new Date().toISOString()) {
    const tasks = this.taskStore.dueWhileOpen(this.openedAt, referenceTime);
    if (!tasks.length) return { dueTaskIds: [], added: [], skipped: [] };
    const queued = this.queueStore.enqueueTasks(tasks, 'SCHEDULED');
    const accepted = new Set([
      ...queued.added.map((item) => item.taskId),
      ...queued.skipped.map((item) => item.taskId),
    ]);
    for (const task of tasks) {
      if (accepted.has(task.id)) this.taskStore.markIntervalQueued(task.id, 'AUTO', referenceTime);
    }
    this.emitState();
    return { dueTaskIds: tasks.map((task) => task.id), ...queued };
  }

  enqueueOverdueMakeup(taskId, referenceTime = new Date().toISOString()) {
    const task = this.taskStore.snapshot().tasks.find((item) => item.id === taskId);
    if (!task) throw new Error('监控任务不存在');
    if (!task.intervalSchedule?.enabled || !task.intervalSchedule?.overdue) {
      throw new Error('该商品当前没有等待补采的到期任务');
    }
    const queued = this.queueStore.enqueueTasks([task], 'MAKEUP');
    if (queued.added.length || queued.skipped.length) {
      this.taskStore.markIntervalQueued(task.id, 'MAKEUP', referenceTime);
    }
    this.emitState();
    return queued;
  }

  enqueueMonitorTasks(taskIds, requestedBy = 'SELECTED') {
    const wanted = new Set((taskIds || []).map((item) => String(item)));
    const tasks = this.taskStore.snapshot().tasks.filter((task) => wanted.has(task.id));
    if (tasks.length !== wanted.size) throw new Error('部分监控商品不存在，请刷新后重试');
    const queued = this.queueStore.enqueueTasks(tasks, requestedBy);
    this.emitState();
    return queued;
  }

  retryQueueItem(queueItemId) {
    const item = this.queueStore.retry(queueItemId);
    this.emitState();
    return item;
  }

  decideQueueReview(reviewId, decision, note = '') {
    const review = this.queueStore.decideReview(reviewId, decision, note);
    this.emitState();
    return review;
  }

  decideQueueCandidate(reviewId, candidateRef, decision, options = {}) {
    const review = this.queueStore.decideCandidate(reviewId, candidateRef, decision, options, this.store.load());
    this.taskStore.reconcileReviewOutcome(review);
    this.emitState();
    return review;
  }

  reconcileCandidateReviews(reviewId = '') {
    this.queueStore.normalizeReviewCandidateRefs(this.store.load());
    const result = this.queueStore.reconcileCandidateReviews(this.store.load(), reviewId);
    const queueState = this.queueStore.snapshot();
    const taskResults = [];
    for (const entry of result.results) {
      if (entry.skipped) continue;
      const review = queueState.reviews.find((item) => item.id === entry.reviewId);
      if (review) taskResults.push({ reviewId: review.id, ...this.taskStore.reconcileReviewOutcome(review) });
    }
    if (result.changed || taskResults.some((entry) => entry.changed)) this.emitState();
    return { ...result, taskResults };
  }

  restoreCandidateExclusion(ruleId) {
    const rule = this.queueStore.restoreCandidateExclusion(ruleId);
    this.emitState();
    return rule;
  }

  requestCandidateRecheck(reviewId, candidateRef) {
    const record = this.queueStore.requestCandidateRecheck(reviewId, candidateRef, this.store.load());
    this.emitState();
    return record;
  }

  recordScarcityResponse(reviewId, payload) {
    const review = this.queueStore.recordScarcityResponse(reviewId, payload);
    this.emitState();
    return review;
  }

  includeCandidateForManualReview(reviewId, candidateRef) {
    const review = this.queueStore.includeCandidateForManualReview(reviewId, candidateRef, this.store.load());
    this.emitState(); return review;
  }

  monitorTaskInput(taskId) {
    const task = this.taskStore.begin(taskId);
    this.emitState();
    return {
      keyword: task.searchKeyword,
      searchKeywordPolicy: 'USER_PROVIDED_EXACT',
      productName: task.standardProductName,
      brand: task.brandAnchor || task.brandOrStudio,
      brandCanonicalName: task.brandOrStudio,
      brandSupplementAliases: task.brandSupplementAliases || [],
      coreProductName: task.coreProductName || task.productKeyword,
      coreNameAliases: task.coreNameAliases || [],
      targetSku: task.targetSku,
      skuExpectation: task.skuExpectation || '',
      conditionExpectation: task.conditionExpectation || '',
      skuAliasRules: task.skuAliases || [],
      referenceImagePath: task.referenceImagePath,
      limits: { topK: task.topK },
      monitorTaskId: task.id,
      platform: task.platform,
    };
  }

  view() {
    const view = this.getMarketView();
    if (!view || view.webContents.isDestroyed()) throw new Error('左侧市场浏览器不可用');
    return view;
  }

  ensurePlatform(adapter = this.activeAdapter()) {
    const url = this.view().webContents.getURL();
    return adapter.assertSupported(url);
  }

  requireRun() {
    const run = this.store.getActiveRun();
    if (!run) throw new Error('请先填写商品信息并开始 Gate 0');
    return run;
  }

  prepareCandidates(items, run, searchUrl, adapter = this.adapterFor(run.platform)) {
    const prepared = (items || []).map((item) => {
      const sanitizedUrl = adapter.sanitizeCandidateUrl(item.url, searchUrl);
      const imageKey = String(item.imageUrl || '').split('?')[0];
      const stableCardText = String(item.cardText || '').replace(/\s+/g, ' ').trim();
      const fallbackKey = stableCardText
        ? `${stableCardText}|${item.cardDisplayPriceMinor || ''}`
        : `${item.title || ''}|${imageKey}|${item.cardDisplayPriceMinor || ''}`;
      const rawKeyIsSearchPage = !item.platformCandidateKey
        || item.platformCandidateKey === searchUrl
        || /search_result/i.test(item.platformCandidateKey);
      const candidate = {
        ...item,
        platform: adapter.platform,
        url: sanitizedUrl,
        platformCandidateKey: sanitizedUrl || item.goodsId || (rawKeyIsSearchPage ? fallbackKey : item.platformCandidateKey),
      };
      candidate.searchIdentity = adapter.assessSearchCandidate(candidate, run);
      return adapter.normalizeCandidate(candidate);
    });
    return this.queueStore.applyCandidateRules(run.monitorTaskId, adapter.dedupeCandidates(prepared));
  }

  async navigateVisible(target, timeoutMilliseconds = 12000) {
    let navigationError = null;
    const navigation = Promise.resolve(this.navigate(target)).catch((error) => {
      navigationError = error;
      return null;
    });
    let timeoutId;
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve('TIMEOUT'), timeoutMilliseconds);
    });
    const outcome = await Promise.race([
      navigation.then(() => 'LOAD_EVENT'),
      timeout,
    ]);
    clearTimeout(timeoutId);
    const stability = await this.waitForPageStability('页面跳转');
    return {
      outcome,
      navigationError: navigationError?.message || '',
      currentUrl: this.view().webContents.getURL(),
      currentTitle: this.view().webContents.getTitle(),
      stability,
    };
  }

  async waitForPageStability(stage = '页面操作', minimumWaitMs = STABILITY_MINIMUM_WAIT_MS) {
    await wait(Math.max(0, Number(minimumWaitMs) || 0));
    let previous = '';
    let stableCount = 0;
    let last = null;
    for (let attempt = 1; attempt <= STABILITY_MAX_POLLS; attempt += 1) {
      try {
        last = await this.view().webContents.executeJavaScript(`(() => ({
          readyState: document.readyState,
          href: location.href,
          title: document.title,
          height: Math.round(document.documentElement?.scrollHeight || 0),
          textLength: Math.round((document.body?.innerText || '').length / 100) * 100,
        }))()`, true);
      } catch (error) {
        throw new Error(`${stage}稳定检查不可用，已安全停止：${error.message}`);
      }
      const fingerprint = JSON.stringify(last);
      const ready = ['interactive', 'complete'].includes(last?.readyState);
      stableCount = ready && fingerprint === previous ? stableCount + 1 : 0;
      if (stableCount >= 2) return { stage, stable: true, attempts: attempt, snapshot: last };
      previous = fingerprint;
      if (attempt < STABILITY_MAX_POLLS) await wait(STABILITY_POLL_MS);
    }
    throw new Error(`${stage}仍在持续变化，已安全停止；请稍后只重采这件商品`);
  }

  async saveEvidence(stage, payload) {
    const run = this.requireRun();
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const prefix = `${run.id}_${stage}_${timestamp}`;
    const screenshotPath = path.join(this.store.evidenceDir, `${prefix}.png`);
    const jsonPath = path.join(this.store.evidenceDir, `${prefix}.json`);
    let image = null;
    let screenshotError = '';
    const usableImage = (candidate) => Boolean(candidate)
      && (typeof candidate.isEmpty !== 'function' || !candidate.isEmpty());
    for (let attempt = 0; attempt < SCREENSHOT_RETRY_DELAYS.length; attempt += 1) {
      if (SCREENSHOT_RETRY_DELAYS[attempt]) await wait(SCREENSHOT_RETRY_DELAYS[attempt]);
      let timeoutId;
      try {
        image = await Promise.race([
          this.view().webContents.capturePage(),
          new Promise((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error('SCREENSHOT_TIMEOUT')), this.screenshotAttemptTimeoutMs);
          }),
        ]);
        if (usableImage(image)) break;
        screenshotError = 'EMPTY_SCREENSHOT';
      } catch (error) {
        screenshotError = String(error?.message || error || 'SCREENSHOT_FAILED');
        if (!['UnknownVizError', 'SCREENSHOT_TIMEOUT'].includes(screenshotError)) break;
      } finally {
        clearTimeout(timeoutId);
      }
    }
    if (usableImage(image)) fs.writeFileSync(screenshotPath, image.toPNG());
    const evidencePayload = screenshotError && !usableImage(image)
      ? { ...payload, evidenceWarning: { kind: 'SCREENSHOT_UNAVAILABLE', reason: screenshotError } }
      : payload;
    fs.writeFileSync(jsonPath, `${JSON.stringify(evidencePayload, null, 2)}\n`, 'utf8');
    const savedScreenshotPath = usableImage(image) ? screenshotPath : '';
    this.store.addEvidence(stage, savedScreenshotPath, {
      jsonPath,
      pageUrl: this.view().webContents.getURL(),
      screenshotStatus: savedScreenshotPath ? 'CAPTURED' : 'UNAVAILABLE',
      screenshotError,
    });
    return { screenshotPath: savedScreenshotPath, jsonPath, screenshotError };
  }

  async inspectSearch({ saveEvidence = true } = {}) {
    const run = this.requireRun();
    const adapter = this.adapterFor(run.platform);
    this.ensurePlatform(adapter);
    const hasFingerprint = run.evidence.some((item) => item.stage === 'search-dom-fingerprint');
    if (!hasFingerprint) {
      const fingerprint = await this.view().webContents.executeJavaScript(
        adapter.buildSearchDomFingerprintScript(), true,
      );
      await this.saveEvidence('search-dom-fingerprint', fingerprint);
    }
    const result = await this.view().webContents.executeJavaScript(
      adapter.buildSearchInspectionScript(run.keyword), true,
    );
    result.rawDomCandidateCount = result.candidates.length;
    result.candidates = this.prepareCandidates(result.candidates, run, result.pageUrl, adapter);
    result.uniqueCandidateCount = result.candidates.length;
    this.store.setSearchProbe(result, result.pageUrl);
    this.store.mergeCandidates(result.candidates, Math.max(1, Number(run.loadedScreens || 1)));
    if (result.blockState?.blocked) this.store.setRunStatus('PAUSED_FOR_USER', result.blockState.reason);
    if (saveEvidence) await this.saveEvidence('search', result);
    this.emitState();
    return { inspection: result, state: this.state() };
  }

  async start(payload) {
    const adapter = this.adapterFor(payload.platform || 'PINDUODUO');
    let referenceImagePath = String(payload.referenceImagePath || '');
    if (payload.referenceImage?.base64) referenceImagePath = this.store.saveReferenceImage(payload.referenceImage);
    const run = this.store.startRun({
      keyword: payload.keyword,
      searchKeywordPolicy: payload.searchKeywordPolicy,
      productName: payload.productName,
      brand: payload.brand,
      brandCanonicalName: payload.brandCanonicalName,
      brandSupplementAliases: payload.brandSupplementAliases,
      coreProductName: payload.coreProductName,
      coreNameAliases: payload.coreNameAliases,
      scale: payload.scale,
      targetVersion: payload.targetVersion,
      model: payload.model,
      targetSku: payload.targetSku,
      skuExpectation: payload.skuExpectation,
      conditionExpectation: payload.conditionExpectation,
      skuAliases: payload.skuAliases,
      skuAliasRules: payload.skuAliasRules,
      monitorTaskId: payload.monitorTaskId,
      referenceImagePath,
      limits: payload.limits,
      platform: adapter.platform,
    });
    const navigation = await this.navigateVisible(adapter.searchUrl(run.keyword));
    this.store.setRunStatus('SEARCH_READY_FOR_PROBE');
    const search = await this.inspectSearch();
    return { navigation, ...search };
  }

  async tryPriceSort() {
    const run = this.requireRun();
    const adapter = this.adapterFor(run.platform);
    this.ensurePlatform(adapter);
    const before = await this.view().webContents.executeJavaScript(
      adapter.buildSearchInspectionScript(run.keyword), true,
    );
    const click = await this.view().webContents.executeJavaScript(adapter.buildClickPriceSortScript(), true);
    await this.waitForPageStability('价格排序', 2200);
    const after = await this.view().webContents.executeJavaScript(
      adapter.buildSearchInspectionScript(run.keyword), true,
    );
    after.rawDomCandidateCount = after.candidates.length;
    const beforePrices = before.sortEvidence?.sampledPrices || [];
    const afterPrices = after.sortEvidence?.sampledPrices || [];
    const sequenceChanged = JSON.stringify(beforePrices) !== JSON.stringify(afterPrices);
    const controlActive = Boolean(after.sortEvidence?.sortControlActive);
    const stronglyAscending = Number(after.sortEvidence?.ascendingPairRatio || 0) >= 0.8;
    const beforeControlClass = before.sortControls?.[0]?.className || '';
    const afterControlClass = after.sortControls?.[0]?.className || '';
    const controlStateChanged = beforeControlClass !== afterControlClass;
    const urlAscending = after.sortEvidence?.urlSortState?.sortType === 'price'
      && after.sortEvidence?.urlSortState?.priceIndex === '-1';
    const firstSampleMovedLower = beforePrices.length > 0 && afterPrices.length > 0
      && afterPrices[0] <= beforePrices[0];
    const verifiedBySequence = controlActive && stronglyAscending && sequenceChanged;
    const verifiedByPlatformState = urlAscending && controlStateChanged && sequenceChanged && firstSampleMovedLower;
    const verified = Boolean(click.clicked && (verifiedBySequence || verifiedByPlatformState));
    const decision = {
      status: verified ? 'VERIFIED' : 'NEEDS_USER_CONFIRMATION', verified, click, sequenceChanged,
      controlStateChanged, urlAscending, firstSampleMovedLower,
      verifiedBySequence, verifiedByPlatformState,
      before: before.sortEvidence, after: after.sortEvidence, checkedAt: new Date().toISOString(),
    };
    after.candidates = this.prepareCandidates(after.candidates, run, after.pageUrl, adapter);
    after.uniqueCandidateCount = after.candidates.length;
    this.store.setSearchProbe(after, after.pageUrl);
    if (verified) this.store.resetCandidatesForSortedScan();
    this.store.mergeCandidates(after.candidates, 1);
    this.store.setSortState(decision.status, decision, verified ? after.pageUrl : '');
    if (!verified) {
      this.store.setRunStatus(
        'PAUSED_FOR_USER',
        click.clicked ? '无法严格证明价格升序，请人工核对排序状态' : '未找到价格排序控件，请人工点击后重新检查',
      );
    }
    await this.saveEvidence('sort-before-after', { before, click, after, decision });
    this.emitState();
    return { decision, state: this.state() };
  }

  async scrollAndInspect(screens = 1) {
    const run = this.requireRun();
    const adapter = this.adapterFor(run.platform);
    this.ensurePlatform(adapter);
    if (run.scanState?.stopReason) throw new Error(`扫描已停止：${run.scanState.stopReason}`);
    const requested = Math.max(0.5, Math.min(3, Number(screens) || 1));
    const beforeCount = run.candidates.length;
    const beforeHeight = run.searchProbe?.viewport?.documentHeight || 0;
    const scroll = await this.view().webContents.executeJavaScript(adapter.buildScrollScript(requested), true);
    await this.waitForPageStability('加载更多候选', 2400);
    const inspection = await this.view().webContents.executeJavaScript(
      adapter.buildSearchInspectionScript(run.keyword), true,
    );
    const nextScreen = Number(run.loadedScreens || 0) + requested;
    inspection.candidates = this.prepareCandidates(inspection.candidates, run, inspection.pageUrl, adapter);
    this.store.setSearchProbe(inspection, inspection.pageUrl);
    const merged = this.store.mergeCandidates(inspection.candidates, nextScreen);
    const result = {
      scroll, requestedScreens: requested, beforeCount, afterCount: merged.candidates.length,
      newlyDiscovered: Math.max(0, merged.candidates.length - beforeCount),
      documentHeightChanged: Number(inspection.viewport?.documentHeight || 0) !== Number(beforeHeight),
      scanState: merged.scanState, viewport: inspection.viewport,
    };
    await this.saveEvidence('scroll-merge', { result, inspection, mergedCandidates: merged.candidates });
    this.emitState();
    return { result, state: this.state() };
  }

  async relocateCandidate(candidateId) {
    let target = this.store.getCandidate(candidateId);
    if (!target) return null;
    const run = this.requireRun();
    const adapter = this.adapterFor(run.platform);
    const targetKey = target.url || target.platformCandidateKey || target.goodsId;
    const inspectAndMatch = async (screen) => {
      const inspection = await this.view().webContents.executeJavaScript(
        adapter.buildSearchInspectionScript(run.keyword), true,
      );
      inspection.rawDomCandidateCount = inspection.candidates.length;
      inspection.candidates = this.prepareCandidates(inspection.candidates, run, inspection.pageUrl, adapter);
      inspection.uniqueCandidateCount = inspection.candidates.length;
      const sorted = inspection.sortEvidence?.urlSortState?.sortType === 'price'
        && inspection.sortEvidence?.urlSortState?.priceIndex === '-1'
        && Number(inspection.sortEvidence?.ascendingPairRatio || 0) >= 0.8;
      this.store.setSearchProbe(inspection, inspection.pageUrl);
      this.store.mergeCandidates(inspection.candidates, screen);
      const match = inspection.candidates.find((item) =>
        (item.url || item.platformCandidateKey || item.goodsId) === targetKey)
        || adapter.findRelocatedCandidate(target, inspection.candidates);
      return { inspection, sorted, match };
    };

    if (/search_result/i.test(this.view().webContents.getURL())) {
      const current = await inspectAndMatch(Math.max(1, Number(run.loadedScreens || 1)));
      if (current.sorted && current.match) {
        target = { ...this.store.getCandidate(candidateId), ...current.match, id: candidateId };
        await this.saveEvidence('candidate-relocated-current-dom', { candidateId, candidate: target });
        return target;
      }
    }

    await this.navigateVisible(run.sortedSearchUrl || run.searchUrl || adapter.searchUrl(run.keyword));
    let first = await inspectAndMatch(1);
    if (!first.sorted) {
      const click = await this.view().webContents.executeJavaScript(adapter.buildClickPriceSortScript(), true);
      await this.waitForPageStability('恢复价格排序', 2200);
      first = await inspectAndMatch(1);
      if (!click.clicked || !first.sorted) {
        this.store.setSortState('NEEDS_USER_CONFIRMATION', {
          reason: '重定位时价格升序状态丢失且无法重新验证', click, after: first.inspection.sortEvidence,
        });
        this.store.setRunStatus('PAUSED_FOR_USER', '价格升序状态丢失，请人工确认排序后继续');
        throw new Error('重定位前无法重新验证价格升序');
      }
      this.store.setSortState('VERIFIED', {
        reason: '重定位时已重新点击并验证价格升序', click, after: first.inspection.sortEvidence,
      }, first.inspection.pageUrl);
    }
    if (first.match) {
      target = { ...this.store.getCandidate(candidateId), ...first.match, id: candidateId };
      await this.saveEvidence('candidate-relocated', { candidateId, screen: 1, candidate: target });
      return target;
    }
    for (let screen = 1; screen <= run.limits.maxScreens; screen += 1) {
      if (screen > 1) {
        await this.view().webContents.executeJavaScript(adapter.buildScrollScript(1), true);
        await this.waitForPageStability('重定位候选', 2200);
      }
      const current = screen === 1 ? first : await inspectAndMatch(screen);
      if (!current.sorted) throw new Error('渐进加载期间价格升序状态丢失');
      if (current.match) {
        target = { ...this.store.getCandidate(candidateId), ...current.match, id: candidateId };
        await this.saveEvidence('candidate-relocated', { candidateId, screen, candidate: target });
        return target;
      }
    }
    return null;
  }

  async openCandidate(candidateId) {
    let candidate = this.store.getCandidate(candidateId);
    if (!candidate) throw new Error('候选商品不存在或已过期');
    this.store.setActiveCandidate(candidate.id);
    const adapter = this.activeAdapter();
    if (!candidate.url) {
      candidate = await this.relocateCandidate(candidate.id);
      if (!candidate) {
        this.store.addCandidateDecision(candidateId, {
          status: 'OPEN_FAILED', reason: '排序页多屏内无法重新定位候选卡片',
        });
        this.store.setRunStatus('PAUSED_FOR_USER', '候选卡片已重绘且无法按指纹重新定位');
        throw new Error('无法在排序页重新定位候选卡片');
      }
    }
    const beforeUrl = this.view().webContents.getURL();
    const beforePageState = await this.view().webContents.executeJavaScript(
      adapter.buildPageStateInspectionScript(), true,
    );
    let navigation;
    if (candidate.url) {
      navigation = await this.navigateVisible(candidate.url);
    } else {
      const click = await this.view().webContents.executeJavaScript(
        adapter.buildOpenSearchCandidateScript(candidate.domProbeId), true,
      );
      await this.waitForPageStability('打开候选详情', 2400);
      navigation = {
        outcome: click.clicked ? 'CARD_CLICK' : 'CARD_CLICK_FAILED',
        click,
        currentUrl: this.view().webContents.getURL(),
        currentTitle: this.view().webContents.getTitle(),
      };
      if (!click.clicked) {
        this.store.addCandidateDecision(candidate.id, {
          status: 'OPEN_FAILED', reason: click.reason || '候选卡片无法打开',
          searchCardPriceMinor: candidate.cardDisplayPriceMinor,
        });
        this.store.setRunStatus('PAUSED_FOR_USER', click.reason || '候选卡片无法打开');
        throw new Error(click.reason || '候选卡片无法打开');
      }
    }
    const afterPageState = await this.view().webContents.executeJavaScript(
      adapter.buildPageStateInspectionScript(), true,
    );
    const entry = adapter.assessCandidateEntry(
      beforePageState, afterPageState, beforeUrl, this.view().webContents.getURL(),
    );
    if (entry.opened) {
      const stableSource = canonicalOpenedSource(this.view().webContents.getURL());
      if (stableSource) {
        this.store.updateCandidateSource(candidate.id, stableSource);
        candidate = { ...candidate, ...stableSource };
      }
    }
    const result = {
      candidateId: candidate.id, candidateUrl: candidate.url,
      currentUrl: this.view().webContents.getURL(), currentTitle: this.view().webContents.getTitle(),
      navigation, entryMode: entry.entryMode, beforePageState, afterPageState, entry,
      candidateTitle: candidate.title, searchCardPriceMinor: candidate.cardDisplayPriceMinor,
    };
    await this.saveEvidence('candidate-opened', result);
    if (!entry.opened) {
      this.store.addCandidateDecision(candidate.id, {
        status: 'OPEN_FAILED', reason: entry.reason,
        searchCardPriceMinor: candidate.cardDisplayPriceMinor,
      });
      this.store.setRunStatus('PAUSED_FOR_USER', '未识别到商品详情URL或站内商品展示层，请人工点击该卡片后继续');
      this.emitState();
      throw new Error('候选卡片受控打开失败：页面仍为搜索结果网格');
    }
    this.emitState();
    return { result, state: this.state() };
  }

  async returnToSearch() {
    const run = this.requireRun();
    const adapter = this.adapterFor(run.platform);
    await this.navigateVisible(run.sortedSearchUrl || run.searchUrl || adapter.searchUrl(run.keyword));
    return this.inspectSearch();
  }

  async inspectDetail(payload = {}) {
    const run = this.requireRun();
    const adapter = this.adapterFor(run.platform);
    this.ensurePlatform(adapter);
    if (!run.activeCandidateId) throw new Error('请先从候选列表打开一个商品详情');
    if (run.platform === 'PINDUODUO') return (await this.inspectSkuMatrix(payload)).detail;
    const identity = {
      productName: run.productName, brand: run.brand, model: run.model, scale: run.scale,
      brandAnchor: run.brandAnchor, coreProductName: run.coreProductName,
      targetVersion: run.targetVersion, targetSku: run.targetSku,
      skuExpectation: run.skuExpectation,
      conditionExpectation: run.conditionExpectation,
      skuAliases: adapter.targetSkuCandidates(run.targetSku, run.skuAliasRules || []),
      skuAliasRules: run.skuAliasRules || [],
      searchIdentity: this.store.getCandidate(run.activeCandidateId)?.searchIdentity || null,
      hasReferenceImage: Boolean(run.referenceImagePath),
      referenceImageConfirmed: Boolean(payload.referenceImageConfirmed),
    };
    const raw = await this.view().webContents.executeJavaScript(
      adapter.buildDetailInspectionScript(identity), true,
    );
    const assessment = adapter.assessDetail(raw, identity);
    const result = { raw, assessment };
    this.store.addDetailProbe(result);
    if (raw.blockState?.blocked || assessment.candidateStatus === 'NEEDS_REVIEW') {
      this.store.setRunStatus('PAUSED_FOR_USER', raw.blockState?.reason || assessment.blockers.join('；'));
    } else {
      this.store.setRunStatus('SKU_PROBED_REVIEW_REQUIRED', '请核对SKU、库存与价格证据；Gate 0 不自动写入价格');
    }
    await this.saveEvidence('sku-review', result);
    await this.saveEvidence('target-sku-price', {
      couponEvidence: assessment.couponEvidence,
      priceStatus: assessment.priceStatus,
      pageDisplayedCouponPriceMinor: assessment.pageDisplayedCouponPriceMinor,
      unresolvedReason: assessment.unresolvedReason,
    });
    await this.saveEvidence('target-sku-stock', {
      stockStatus: assessment.stockStatus,
      deliveryEvidence: assessment.deliveryEvidence,
      targetSkuSelected: assessment.targetSkuSelected,
      targetSkuAvailable: assessment.targetSkuAvailable,
      panelConfirmAvailable: assessment.panelConfirmAvailable,
      purchaseActionAvailable: raw.purchaseActionAvailable,
    });
    this.emitState();
    return { result, state: this.state() };
  }

  async trySelectSku(payload = {}) {
    const run = this.requireRun();
    const adapter = this.adapterFor(run.platform);
    this.ensurePlatform(adapter);
    const selectorOpen = await this.view().webContents.executeJavaScript(
      adapter.buildOpenSkuSelectorScript(), true,
    );
    await this.waitForPageStability('打开SKU选项', 1400);
    await this.saveEvidence('sku-options', selectorOpen);
    if (run.platform === 'PINDUODUO') return this.inspectSkuMatrix(payload);
    const click = await this.view().webContents.executeJavaScript(
      adapter.buildSelectSkuScript(adapter.targetSkuCandidates(run.targetSku, run.skuAliasRules || [])), true,
    );
    await this.waitForPageStability('选择目标SKU', 1600);
    await this.saveEvidence('sku', click);
    const detail = await this.inspectDetail(payload);
    return { click, detail };
  }

  async inspectSkuMatrix(payload = {}) {
    const run = this.requireRun();
    const adapter = this.adapterFor(run.platform);
    const identity = { ...run, searchIdentity: this.store.getCandidate(run.activeCandidateId)?.searchIdentity || null };
    const inspect = () => this.view().webContents.executeJavaScript(adapter.buildDetailInspectionScript(identity), true);
    const initial = await inspect();
    let lastRaw = initial;
    const plan = planSkuMatrix(initial.skuPanelEvidence);
    const probes = [];
    let failure = initial.blockState?.blocked ? initial.blockState.reason : plan.reason;
    for (const combination of failure ? [] : plan.combinations) {
      // 全程沿已有唯一串行队列；每一步重新定位，禁止缓存失效 DOM。
      for (const choice of combination) {
        const before = await inspect();
        lastRaw = before;
        if (before.blockState?.blocked) { failure = before.blockState.reason; break; }
        const click = await this.view().webContents.executeJavaScript(buildSelectCombinationOptionScript(choice), true);
        if (!click.ok) { failure = click.reason; break; }
        if (click.clicked) await this.waitForPageStability('核对规格组合', 1600);
      }
      if (failure) break;
      const raw = { ...await inspect(), matrixSelection: combination };
      lastRaw = raw;
      const assessment = adapter.assessDetail(raw, identity);
      const probe = { raw, assessment };
      probes.push(probe);
      await this.saveEvidence('sku-combination', probe);
      if (raw.blockState?.blocked || !raw.skuPanelEvidence.structureReliable
        || (plan.mode === 'MULTIPLE' && !combination.every((choice) => raw.skuPanelEvidence.skuGroups[choice.groupIndex]?.options.some((option) => option.text === choice.text && option.selected)))) {
        failure = raw.blockState?.reason || '规格选择失败或结构发生变化'; break;
      }
    }
    const valid = probes.filter((probe) => probe.assessment.candidateStatus === 'ELIGIBLE_FOR_MANUAL_REVIEW')
      .sort((a, b) => a.assessment.pageDisplayedCouponPriceMinor - b.assessment.pageDisplayedCouponPriceMinor);
    let result = valid[0] || probes[0] || { raw: initial, assessment: adapter.assessDetail(initial, identity) };
    if (failure || !probes.length) {
      result = { raw: lastRaw, assessment: { ...result.assessment, gate: 'REVIEW', candidateStatus: 'NEEDS_REVIEW',
        pageDisplayedCouponPriceMinor: null, priceStatus: 'UNRESOLVED', blockers: [failure || '规格无法确认'], unresolvedReason: failure || '规格无法确认' } };
    }
    result.assessment.matrixEvidence = { mode: plan.mode, expectedCount: plan.combinations.length, checkedCount: probes.length,
      failure: failure || '', combinations: probes.map((probe) => ({ combination: probe.assessment.combination,
        priceMinor: probe.assessment.pageDisplayedCouponPriceMinor, blockers: probe.assessment.blockers })) };
    this.store.addDetailProbe(result);
    this.store.setRunStatus(result.assessment.candidateStatus === 'NEEDS_REVIEW' ? 'PAUSED_FOR_USER' : 'SKU_PROBED_REVIEW_REQUIRED',
      result.assessment.blockers.join('；') || '规格组合核价完成，等待人工审核');
    await this.saveEvidence('sku-review', result);
    this.emitState();
    return { click: { matrix: true }, detail: { result, state: this.state() } };
  }
}

module.exports = { Gate0Controller };
