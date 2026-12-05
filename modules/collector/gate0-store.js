'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CONDITION_STATUS, classifyProductCondition } = require('./product-condition');

const GATE0_SCHEMA_VERSION = 1;

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function normalizeText(value) {
  return String(value || '').trim().toLocaleLowerCase('zh-CN').replace(/\s+/g, '');
}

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
  return { schemaVersion: GATE0_SCHEMA_VERSION, activeRunId: null, runs: [] };
}

class Gate0Store {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.statePath = path.join(this.dataDir, 'gate0-state.json');
    this.evidenceDir = path.join(this.dataDir, 'gate0-evidence');
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    if (!fs.existsSync(this.statePath)) this.save(initialState());
  }

  load() {
    const state = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
    if (state.schemaVersion !== GATE0_SCHEMA_VERSION) throw new Error('Gate 0数据版本不兼容');
    return state;
  }

  save(state) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const temporary = `${this.statePath}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    replaceStateFile(temporary, this.statePath);
  }

  snapshot() {
    const state = this.load();
    const activeRun = state.runs.find((item) => item.id === state.activeRunId) || null;
    return {
      activeRun,
      recentRuns: state.runs.slice(-10).reverse().map((run) => ({
        id: run.id,
      keyword: run.keyword,
        productName: run.productName,
        targetSku: run.targetSku,
        status: run.status,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        candidateCount: run.candidates.length,
        detailProbeCount: run.detailProbes.length,
      })),
    };
  }

  startRun(input) {
    const state = this.load();
    const timestamp = nowIso();
    const limits = {
      safetyMarginCandidates: Math.max(0, Number(input.limits?.safetyMarginCandidates ?? 3)),
      maxCandidates: Math.max(1, Number(input.limits?.maxCandidates ?? 30)),
      maxScreens: Math.max(1, Number(input.limits?.maxScreens ?? 5)),
      maxRuntimeSeconds: Math.max(30, Number(input.limits?.maxRuntimeSeconds ?? 600)),
      sortAscendingMinRatio: Math.max(0, Math.min(1, Number(input.limits?.sortAscendingMinRatio ?? 0.6))),
      evidenceCandidateLimit: Math.max(1, Number(input.limits?.evidenceCandidateLimit ?? 12)),
      topK: 3,
    };
    const run = {
      id: newId('gate0'),
      platform: String(input.platform || 'PINDUODUO').trim().toUpperCase(),
      keyword: String(input.keyword || '').trim(),
      searchKeywordPolicy: String(input.searchKeywordPolicy || 'USER_PROVIDED_EXACT'),
      productName: String(input.productName || '').trim(),
      targetSku: String(input.targetSku || '').trim(),
      skuAliases: Array.isArray(input.skuAliases) ? input.skuAliases.map((item) => String(item).trim()).filter(Boolean) : [],
      skuAliasRules: Array.isArray(input.skuAliasRules) ? input.skuAliasRules : [],
      brand: String(input.brand || '').trim(),
      brandCanonicalName: String(input.brandCanonicalName || input.brand || '').trim(),
      brandSupplementAliases: Array.isArray(input.brandSupplementAliases)
        ? input.brandSupplementAliases.map((item) => String(item).trim()).filter(Boolean) : [],
      coreProductName: String(input.coreProductName || '').trim(),
      coreNameAliases: Array.isArray(input.coreNameAliases) ? input.coreNameAliases.map((item) => String(item).trim()).filter(Boolean) : [],
      scale: String(input.scale || '').trim(),
      targetVersion: String(input.targetVersion || '').trim(),
      model: String(input.model || '').trim(),
      skuExpectation: String(input.skuExpectation || '').trim(),
      conditionExpectation: String(input.conditionExpectation || '').trim(),
      monitorTaskId: String(input.monitorTaskId || '').trim(),
      referenceImagePath: String(input.referenceImagePath || ''),
      limits,
      status: 'RUNNING',
      createdAt: timestamp,
      updatedAt: timestamp,
      searchUrl: '',
      sortedSearchUrl: '',
      sortState: { status: 'NOT_CHECKED', evidence: null },
      loadedScreens: 0,
      candidates: [],
      activeCandidateId: null,
      detailProbes: [],
      evidence: [],
      pauses: [],
      scanState: {
        stopReason: '',
        reachedMaxCandidates: false,
        reachedMaxScreens: false,
        reachedMaxRuntime: false,
      },
      candidateDecisions: [],
    };
    if (!run.keyword || !run.productName) {
      throw new Error('商品关键词和标准名称不能为空');
    }
    state.runs.push(run);
    state.activeRunId = run.id;
    this.save(state);
    return run;
  }

  getActiveRun() {
    const state = this.load();
    return state.runs.find((item) => item.id === state.activeRunId) || null;
  }

  getRun(runId) {
    return this.load().runs.find((item) => item.id === runId) || null;
  }

  releaseActiveRun(runId) {
    const state = this.load();
    if (!runId || state.activeRunId !== runId) return false;
    state.activeRunId = null;
    this.save(state);
    return true;
  }

  closeRun(runId, status, manualAction = '') {
    const state = this.load();
    const run = state.runs.find((item) => item.id === runId);
    if (!run) return null;
    const closedAt = nowIso();
    run.status = String(status || 'FAILED_SAFE');
    run.manualAction = String(manualAction || '本轮已安全结束；未写入正式价格');
    run.closedAt = closedAt;
    run.updatedAt = closedAt;
    if (state.activeRunId === runId) state.activeRunId = null;
    this.save(state);
    return run;
  }

  mutateActive(mutator) {
    const state = this.load();
    const run = state.runs.find((item) => item.id === state.activeRunId);
    if (!run) throw new Error('尚未开始Gate 0运行');
    mutator(run);
    run.updatedAt = nowIso();
    this.save(state);
    return run;
  }

  setSearchProbe(probe, searchUrl) {
    return this.mutateActive((run) => {
      if (searchUrl && !run.searchUrl) run.searchUrl = searchUrl;
      if (searchUrl && /(?:[?&])sort_type=price(?:&|$)/.test(searchUrl)
        && /(?:[?&])price_index=-1(?:&|$)/.test(searchUrl)) run.sortedSearchUrl = searchUrl;
      run.searchProbe = probe;
      if (probe.blockState?.blocked) {
        run.status = 'PAUSED';
        run.pauses.push({ at: nowIso(), reason: probe.blockState.reason });
      }
    });
  }

  setSortState(status, evidence, sortedSearchUrl = '') {
    return this.mutateActive((run) => {
      run.sortState = { status, evidence, checkedAt: nowIso() };
      if (status === 'VERIFIED' && sortedSearchUrl) run.sortedSearchUrl = sortedSearchUrl;
      if (status === 'BLOCKED') run.status = 'PAUSED';
    });
  }

  resetCandidatesForSortedScan() {
    return this.mutateActive((run) => {
      run.candidates = [];
      run.activeCandidateId = null;
      run.loadedScreens = 1;
      run.scanState = {
        stopReason: '', reachedMaxCandidates: false,
        reachedMaxScreens: false, reachedMaxRuntime: false,
      };
    });
  }

  mergeCandidates(items, loadedScreens) {
    return this.mutateActive((run) => {
      const candidateKey = (item) => item.url || item.platformCandidateKey || item.goodsId || '';
      const byKey = new Map(run.candidates.map((item) => [candidateKey(item), item]));
      for (const item of items) {
        const key = candidateKey(item);
        if (!key) continue;
        const existing = byKey.get(key);
        if (existing) Object.assign(existing, item, {
          lastSeenAt: nowIso(),
          lastSeenScreen: loadedScreens,
          seenCount: Number(existing.seenCount || 1) + 1,
        });
        else {
          const candidate = {
            id: newId('candidate'),
            platform: run.platform,
            ...item,
            firstSeenAt: nowIso(),
            lastSeenAt: nowIso(),
            firstSeenScreen: loadedScreens,
            lastSeenScreen: loadedScreens,
            seenCount: 1,
            detailStatus: 'NOT_PROBED',
          };
          run.candidates.push(candidate);
          byKey.set(key, candidate);
        }
      }
      run.loadedScreens = Math.max(run.loadedScreens, loadedScreens);
      run.candidates.sort((left, right) => {
        const a = Number.isInteger(left.cardDisplayPriceMinor) ? left.cardDisplayPriceMinor : Number.MAX_SAFE_INTEGER;
        const b = Number.isInteger(right.cardDisplayPriceMinor) ? right.cardDisplayPriceMinor : Number.MAX_SAFE_INTEGER;
        return a - b;
      });
      if (run.candidates.length >= run.limits.maxCandidates) {
        run.scanState.reachedMaxCandidates = true;
        run.scanState.stopReason ||= '达到最大候选数';
      }
      if (run.loadedScreens >= run.limits.maxScreens) {
        run.scanState.reachedMaxScreens = true;
        run.scanState.stopReason ||= '达到最大加载屏数';
      }
      if (run.candidates.length > run.limits.maxCandidates) run.candidates.length = run.limits.maxCandidates;
    });
  }

  getCandidate(candidateId) {
    const run = this.getActiveRun();
    return run?.candidates.find((item) => item.id === candidateId) || null;
  }

  setActiveCandidate(candidateId) {
    return this.mutateActive((run) => {
      if (!run.candidates.some((item) => item.id === candidateId)) throw new Error('候选商品不存在');
      run.activeCandidateId = candidateId;
    });
  }

  updateCandidateSource(candidateId, source = {}) {
    return this.mutateActive((run) => {
      const candidate = run.candidates.find((item) => item.id === candidateId);
      if (!candidate) throw new Error('候选商品不存在');
      const url = String(source.url || '').trim();
      const goodsId = String(source.goodsId || '').trim();
      if (url) candidate.url = url;
      if (goodsId) candidate.goodsId = goodsId;
      candidate.sourceCapturedAt = nowIso();
    });
  }

  addDetailProbe(probe) {
    return this.mutateActive((run) => {
      const candidate = run.candidates.find((item) => item.id === run.activeCandidateId);
      if (!candidate) throw new Error('当前没有打开的候选商品');
      const result = { id: newId('detail'), candidateId: candidate.id, ...probe, probedAt: nowIso() };
      run.detailProbes.push(result);
      candidate.detailStatus = result.candidateStatus || 'NEEDS_REVIEW';
      candidate.lastDetailProbeId = result.id;
    });
  }

  setRunStatus(status, manualAction = '') {
    return this.mutateActive((run) => {
      run.status = status;
      run.manualAction = manualAction;
      if (status === 'PAUSED_FOR_USER' && manualAction) {
        run.pauses.push({ at: nowIso(), reason: manualAction });
      }
    });
  }

  addCandidateDecision(candidateId, decision) {
    return this.mutateActive((run) => {
      run.candidateDecisions.push({ candidateId, ...decision, recordedAt: nowIso() });
      const candidate = run.candidates.find((item) => item.id === candidateId);
      if (candidate) candidate.lastDecision = decision.status || 'RECORDED';
    });
  }

  confirmHumanReview(runId, input) {
    const state = this.load();
    const run = state.runs.find((item) => item.id === runId);
    if (!run) throw new Error('Gate 0运行不存在');
    const detail = [...(run.detailProbes || [])].reverse().find((item) =>
      !input.candidateId || item.candidateId === input.candidateId);
    if (!detail?.assessment) throw new Error('缺少可供人工审核的SKU证据');
    const assessment = detail.assessment;
    const expectedPriceMinor = Number(input.pageDisplayedCouponPriceMinor);
    if (!Number.isInteger(expectedPriceMinor) || expectedPriceMinor <= 0) throw new Error('人工确认价格无效');
    if (assessment.pageDisplayedCouponPriceMinor !== expectedPriceMinor) throw new Error('人工确认价格与本轮页面证据不一致');
    if (String(assessment.selectedSkuName || '') !== String(input.pageSku || '')) throw new Error('人工确认SKU与本轮页面证据不一致');
    if (String(assessment.stockStatus || '') !== String(input.stockStatus || '')) throw new Error('人工确认库存状态与本轮页面证据不一致');
    if (input.conditionStatus && assessment.conditionAssessment?.status !== input.conditionStatus) {
      throw new Error('人工确认成色与本轮标题及目标SKU证据不一致');
    }
    run.humanReviews ||= [];
    const decisionKey = `${detail.candidateId}|${input.configuredTargetSku}|${input.pageSku}|${expectedPriceMinor}`;
    const existing = run.humanReviews.find((item) => item.decisionKey === decisionKey);
    if (existing) return existing;
    const recordedAt = nowIso();
    const review = {
      id: newId('human_review'),
      decisionKey,
      source: 'HUMAN_CONFIRMED',
      decision: 'REVIEW_CONFIRMED_PENDING_INGEST',
      runId: run.id,
      candidateId: detail.candidateId,
      detailProbeId: detail.id,
      monitorTaskId: String(input.monitorTaskId || ''),
      standardProductName: String(input.standardProductName || run.productName || ''),
      configuredTargetSku: String(input.configuredTargetSku || run.targetSku || ''),
      pageSku: String(input.pageSku || ''),
      skuSemantic: String(input.skuSemantic || ''),
      pageDisplayedCouponPriceMinor: expectedPriceMinor,
      stockStatus: String(input.stockStatus || ''),
      conditionStatus: String(input.conditionStatus || assessment.conditionAssessment?.status || ''),
      conditionSource: String(input.conditionSource || assessment.conditionAssessment?.source || ''),
      conditionSignals: Array.isArray(assessment.conditionAssessment?.signals)
        ? assessment.conditionAssessment.signals : [],
      promotionEvidence: Array.isArray(input.promotionEvidence) ? input.promotionEvidence : [],
      sellerConditionWarning: String(input.sellerConditionWarning || ''),
      ingestAuthorized: false,
      ingestStatus: 'PENDING_SEPARATE_USER_AUTHORIZATION',
      note: String(input.note || ''),
      recordedAt,
    };
    const safeTime = recordedAt.replace(/[:.]/g, '-');
    const evidencePath = path.join(this.evidenceDir, `${run.id}_human-review_${safeTime}.json`);
    fs.writeFileSync(evidencePath, `${JSON.stringify(review, null, 2)}\n`, 'utf8');
    run.humanReviews.push(review);
    run.candidateDecisions.push({
      candidateId: detail.candidateId,
      status: 'HUMAN_CONFIRMED_REVIEW_ONLY',
      reason: '用户确认本轮SKU、库存与单件页面显示价；未授权正式入库',
      finalSkuPriceMinor: expectedPriceMinor,
      recordedAt,
    });
    run.evidence.push({
      id: newId('evidence'), stage: 'human-review', filePath: evidencePath,
      metadata: { reviewId: review.id, ingestAuthorized: false }, createdAt: recordedAt,
    });
    run.status = 'HUMAN_REVIEW_CONFIRMED_PENDING_INGEST';
    run.manualAction = '本轮审核已人工确认；等待独立的正式入库授权，当前未写入价格历史';
    run.updatedAt = recordedAt;
    this.save(state);
    return review;
  }

  validateHumanReviewForIngest(runId, reviewId, input = {}) {
    const state = this.load();
    const run = state.runs.find((item) => item.id === runId);
    if (!run) throw new Error('Gate 0运行不存在');
    const review = (run.humanReviews || []).find((item) => item.id === reviewId);
    if (!review || review.source !== 'HUMAN_CONFIRMED') throw new Error('缺少已人工确认的审核记录');
    if (!['PENDING_SEPARATE_USER_AUTHORIZATION', 'INGESTED_MANUAL_ONCE'].includes(review.ingestStatus)) {
      throw new Error('人工审核记录不处于可入库状态');
    }
    const priceMinor = Number(input.priceMinor);
    if (priceMinor !== review.pageDisplayedCouponPriceMinor) throw new Error('正式入库价格与人工审核价格不一致');
    if (String(input.standardProductName || '') !== review.standardProductName) throw new Error('正式入库商品名称与人工审核不一致');
    if (String(input.configuredTargetSku || '') !== review.configuredTargetSku) throw new Error('正式入库目标SKU与人工审核不一致');
    if (String(input.pageSku || '') !== review.pageSku) throw new Error('正式入库页面SKU与人工审核不一致');
    if (String(input.skuSemantic || '') !== review.skuSemantic) throw new Error('正式入库SKU语义与人工审核不一致');
    if (String(input.stockStatus || '') !== review.stockStatus) throw new Error('正式入库库存与人工审核不一致');
    if (input.conditionStatus !== CONDITION_STATUS.NEW_UNOPENED) throw new Error('正式入库仅允许全新未拆口径');
    if (input.conditionSource !== 'USER_EXPLICIT_CORRECTION') throw new Error('全新未拆成色必须有本轮用户明确确认');
    const detail = (run.detailProbes || []).find((item) => item.id === review.detailProbeId);
    const candidate = (run.candidates || []).find((item) => item.id === review.candidateId);
    if (!detail?.assessment || !candidate) throw new Error('审核记录缺少对应候选或详情证据');
    const assessment = detail.assessment;
    if (assessment.pageDisplayedCouponPriceMinor !== priceMinor) throw new Error('页面价格证据与正式入库价格不一致');
    if (assessment.stockStatus !== review.stockStatus) throw new Error('页面库存证据与人工审核不一致');
    if (review.skuSemantic === 'SINGLE_NO_EXTRA_OPTIONS') {
      if (candidate.searchIdentity?.status !== 'IDENTITY_CANDIDATE' || assessment.identity?.matched !== true) {
        throw new Error('商品身份没有通过搜索标题与详情证据门禁');
      }
      if (assessment.skuStructure?.strictSingleConfirmed !== true) throw new Error('页面未确认单版本无多余规格');
    }
    const inferredCondition = classifyProductCondition({
      searchTitle: candidate.title,
      targetSkuTexts: [review.pageSku],
    });
    if (inferredCondition.status === CONDITION_STATUS.OPENED_OR_USED) {
      throw new Error('候选存在拆封、二手或近似二手证据，不得写入全新价格历史');
    }
    return {
      runId: run.id,
      reviewId: review.id,
      candidateId: candidate.id,
      detailProbeId: detail.id,
      priceMinor,
      stockStatus: review.stockStatus,
      conditionStatus: CONDITION_STATUS.NEW_UNOPENED,
      conditionSource: input.conditionSource,
      inferredPageCondition: inferredCondition.status,
    };
  }

  markHumanReviewIngested(runId, reviewId, formalRecord) {
    const state = this.load();
    const run = state.runs.find((item) => item.id === runId);
    if (!run) throw new Error('Gate 0运行不存在');
    const review = (run.humanReviews || []).find((item) => item.id === reviewId);
    if (!review || review.source !== 'HUMAN_CONFIRMED') throw new Error('缺少已人工确认的审核记录');
    if (review.ingestStatus === 'INGESTED_MANUAL_ONCE') return review;
    const validation = this.validateHumanReviewForIngest(runId, reviewId, formalRecord);
    const productId = Number(formalRecord.productId);
    const recordId = Number(formalRecord.recordId);
    const priceMinor = Number(formalRecord.priceMinor);
    if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(recordId) || recordId <= 0) {
      throw new Error('正式价格记录标识无效');
    }
    if (priceMinor !== review.pageDisplayedCouponPriceMinor) throw new Error('正式入库价格与人工审核价格不一致');
    const recordedAt = nowIso();
    review.decision = 'FORMAL_PRICE_RECORDED_MANUAL_ONCE';
    review.ingestAuthorized = true;
    review.ingestStatus = 'INGESTED_MANUAL_ONCE';
    review.ingestAuthorizationScope = 'THIS_REVIEW_ONLY';
    review.futureAutoIngestEnabled = false;
    review.conditionStatus = validation.conditionStatus;
    review.conditionSource = validation.conditionSource;
    review.formalRecord = {
      productId, recordId, priceMinor,
      database: String(formalRecord.database || 'data/daogou.sqlite3'),
      recordedAt: String(formalRecord.recordedAt || recordedAt),
      conditionStatus: validation.conditionStatus,
    };
    review.ingestedAt = recordedAt;
    const safeTime = recordedAt.replace(/[:.]/g, '-');
    const evidencePath = path.join(this.evidenceDir, `${run.id}_human-ingest_${safeTime}.json`);
    fs.writeFileSync(evidencePath, `${JSON.stringify({
      reviewId: review.id,
      source: 'USER_EXPLICIT_ONE_TIME',
      ingestStatus: review.ingestStatus,
      ingestAuthorizationScope: review.ingestAuthorizationScope,
      futureAutoIngestEnabled: false,
      formalRecord: review.formalRecord,
    }, null, 2)}\n`, 'utf8');
    run.evidence.push({
      id: newId('evidence'), stage: 'human-ingest', filePath: evidencePath,
      metadata: { reviewId: review.id, recordId, futureAutoIngestEnabled: false }, createdAt: recordedAt,
    });
    run.status = 'HUMAN_REVIEW_INGESTED_MANUAL_ONCE';
    const displayPrice = (priceMinor / 100).toFixed(2).replace(/\.00$/, '');
    run.manualAction = `本轮¥${displayPrice}已按单次人工授权写入正式价格记录；未来自动入库仍关闭`;
    run.updatedAt = recordedAt;
    this.save(state);
    return review;
  }

  closePendingReviewsForUnchangedPrice(task, baseline) {
    if (!baseline?.comparable || !Number.isInteger(baseline.priceMinor)) return [];
    const state = this.load();
    const closed = [];
    const taskRunIds = Array.isArray(task.runIds) ? task.runIds : [];
    for (const run of state.runs) {
      const related = run.monitorTaskId === task.id
        || taskRunIds.includes(run.id)
        || run.productName === task.standardProductName;
      if (!related) continue;
      for (const review of run.humanReviews || []) {
        const condition = String(review.conditionStatus || 'NEW_UNOPENED');
        const sameScope = normalizeText(review.configuredTargetSku) === normalizeText(task.targetSku)
          && condition === String(task.conditionExpectation || 'NEW_UNOPENED');
        const isPending = review.ingestAuthorized !== true
          && review.ingestStatus === 'PENDING_SEPARATE_USER_AUTHORIZATION';
        if (!sameScope || !isPending || review.pageDisplayedCouponPriceMinor !== baseline.priceMinor) continue;
        const closedAt = nowIso();
        review.decision = 'PRICE_UNCHANGED_VERIFIED_CLOSED';
        review.ingestStatus = 'NOT_REQUIRED_PRICE_UNCHANGED';
        review.ingestAuthorized = false;
        review.futureAutoIngestEnabled = false;
        review.closedAt = closedAt;
        review.closeReason = '同商品、同成色、同SKU、同正式价格；验证完成，不生成待入库记录';
        run.status = 'PRICE_UNCHANGED_VERIFIED';
        run.manualAction = review.closeReason;
        run.updatedAt = closedAt;
        if (state.activeRunId === run.id) state.activeRunId = null;
        closed.push({ runId: run.id, reviewId: review.id });
      }
    }
    if (closed.length) this.save(state);
    return closed;
  }

  addEvidence(stage, filePath, metadata = {}) {
    return this.mutateActive((run) => {
      run.evidence.push({ id: newId('evidence'), stage, filePath, metadata, createdAt: nowIso() });
    });
  }

  pause(reason) {
    return this.mutateActive((run) => {
      run.status = 'PAUSED';
      run.pauses.push({ at: nowIso(), reason });
    });
  }

  saveReferenceImage(file) {
    const allowed = new Map([
      ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif'],
    ]);
    const extension = allowed.get(file.mimeType);
    if (!extension) throw new Error('参考图片仅支持PNG、JPG、WEBP或GIF');
    const buffer = Buffer.from(String(file.base64 || ''), 'base64');
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('参考图片必须小于5MB');
    const target = path.join(this.evidenceDir, `reference_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${extension}`);
    fs.writeFileSync(target, buffer);
    return target;
  }
}

module.exports = { Gate0Store, initialState };
