'use strict';

const { PlatformAdapter } = require('./base');
const {
  assessSearchCandidate,
  dedupeCandidates,
  findRelocatedCandidate,
  selectCandidatePool,
} = require('./pinduoduo');
const { targetSkuCandidates } = require('../sku-version-semantics');
const { classifyProductCondition } = require('../product-condition');

function script(functionBody, argument) {
  return `(${functionBody.toString()})(${JSON.stringify(argument)})`;
}

function inspectSearchFixture(config) {
  const root = document.querySelector(`[data-daogou-contract="${config.contractId}"][data-page-kind="search"]`);
  const blocked = !root;
  const reason = blocked
    ? `${config.label}真实页面结构尚未验证；当前适配器只接受隔离夹具契约 ${config.contractVersion}`
    : String(root.dataset.blockReason || '');
  const cards = root ? [...root.querySelectorAll('[data-daogou-role="candidate"]')] : [];
  const candidates = cards.map((card, index) => {
    const link = card.matches('a') ? card : card.querySelector('a[data-daogou-role="candidate-link"]');
    const image = card.querySelector('[data-daogou-role="candidate-image"]');
    const titleNode = card.querySelector('[data-daogou-role="candidate-title"]');
    const amount = Number(card.dataset.priceMinor || 0);
    return {
      domProbeId: `${config.id}-fixture-${index}`,
      platformCandidateKey: String(card.dataset.productId || link?.href || ''),
      productId: String(card.dataset.productId || ''),
      goodsId: String(card.dataset.productId || ''),
      title: String(titleNode?.textContent || card.dataset.title || '').replace(/\s+/g, ' ').trim(),
      url: String(link?.href || card.dataset.url || ''),
      imageUrl: String(image?.src || card.dataset.imageUrl || ''),
      cardDisplayPriceMinor: Number.isInteger(amount) && amount > 0 ? amount : null,
      cardText: String(card.textContent || '').replace(/\s+/g, ' ').trim(),
      rect: (() => {
        const rect = card.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      })(),
      rawPlatformEvidence: {
        contractVersion: config.contractVersion,
        fixtureOnly: true,
        productId: String(card.dataset.productId || ''),
      },
    };
  });
  const prices = candidates.map((item) => item.cardDisplayPriceMinor).filter(Number.isInteger);
  let ascendingPairs = 0;
  for (let index = 1; index < prices.length; index += 1) {
    if (prices[index] >= prices[index - 1]) ascendingPairs += 1;
  }
  const sortControl = root?.querySelector('[data-daogou-role="price-sort"]') || null;
  const ascendingPairRatio = prices.length < 2 ? 0 : ascendingPairs / (prices.length - 1);
  return {
    platform: config.platform,
    contractVersion: config.contractVersion,
    fixtureOnly: true,
    keyword: config.keyword,
    pageUrl: location.href,
    pageTitle: document.title,
    candidates,
    blockState: { blocked: blocked || Boolean(reason), reason },
    sortControls: sortControl ? [{ className: String(sortControl.className || ''), text: String(sortControl.textContent || '').trim() }] : [],
    sortEvidence: {
      sampledPrices: prices,
      ascendingPairRatio,
      sortControlActive: sortControl?.dataset.sortDirection === 'ascending',
      urlSortState: { sortType: sortControl?.dataset.sortDirection === 'ascending' ? 'price' : '', priceIndex: sortControl?.dataset.sortDirection === 'ascending' ? '-1' : '' },
    },
    viewport: { height: window.innerHeight, documentHeight: document.documentElement.scrollHeight },
  };
}

function fingerprintFixture(config) {
  const root = document.querySelector(`[data-daogou-contract="${config.contractId}"]`);
  return {
    platform: config.platform,
    contractVersion: config.contractVersion,
    fixtureOnly: true,
    contractPresent: Boolean(root),
    pageKind: String(root?.dataset.pageKind || ''),
    candidateCount: root?.querySelectorAll('[data-daogou-role="candidate"]').length || 0,
    skuOptionCount: root?.querySelectorAll('[data-daogou-role="sku-option"]').length || 0,
    capturedAt: new Date().toISOString(),
  };
}

function clickFixturePriceSort(config) {
  const root = document.querySelector(`[data-daogou-contract="${config.contractId}"][data-page-kind="search"]`);
  const control = root?.querySelector('[data-daogou-role="price-sort"]');
  const list = root?.querySelector('[data-daogou-role="candidate-list"]');
  if (!control || !list) return { clicked: false, reason: '隔离夹具缺少明确的价格排序契约控件' };
  const cards = [...list.querySelectorAll(':scope > [data-daogou-role="candidate"]')];
  cards.sort((left, right) => Number(left.dataset.priceMinor || 0) - Number(right.dataset.priceMinor || 0));
  for (const card of cards) list.appendChild(card);
  control.dataset.sortDirection = 'ascending';
  control.classList.add('is-ascending');
  return { clicked: true, fixtureOnly: true, direction: 'ascending', contractVersion: config.contractVersion };
}

function scrollFixture(screens) {
  const amount = Math.max(0.5, Math.min(3, Number(screens) || 1)) * window.innerHeight;
  window.scrollBy({ top: amount, behavior: 'instant' });
  return { scrolled: true, amount, scrollY: window.scrollY, fixtureOnly: true };
}

function openFixtureCandidate(config) {
  const root = document.querySelector(`[data-daogou-contract="${config.contractId}"][data-page-kind="search"]`);
  const cards = root ? [...root.querySelectorAll('[data-daogou-role="candidate"]')] : [];
  const index = Number(String(config.probeId || '').split('-').pop());
  const card = Number.isInteger(index) ? cards[index] : null;
  const link = card?.matches('a') ? card : card?.querySelector('a[data-daogou-role="candidate-link"]');
  if (!link) return { clicked: false, reason: '隔离夹具候选已变化，无法按契约编号定位' };
  link.click();
  return { clicked: true, fixtureOnly: true };
}

function inspectFixturePageState(config) {
  const root = document.querySelector(`[data-daogou-contract="${config.contractId}"]`);
  const pageKind = String(root?.dataset.pageKind || '');
  return {
    platform: config.platform,
    fixtureOnly: true,
    contractPresent: Boolean(root),
    pageKind,
    searchGridVisible: pageKind === 'search',
    sortVisible: Boolean(root?.querySelector('[data-daogou-role="price-sort"]')),
    productActionTexts: [...(root?.querySelectorAll('[data-daogou-role="purchase-action"]') || [])].map((item) => String(item.textContent || '').trim()),
    largeMedia: [...(root?.querySelectorAll('[data-daogou-role="detail-image"]') || [])].map((item) => String(item.getAttribute('src') || '')),
    utilityActions: [],
    overlayLayers: [],
  };
}

function openFixtureSku(config) {
  const root = document.querySelector(`[data-daogou-contract="${config.contractId}"][data-page-kind="detail"]`);
  const panel = root?.querySelector('[data-daogou-role="sku-panel"]');
  if (!panel) return { opened: false, reason: '隔离夹具缺少规格面板契约' };
  panel.dataset.open = 'true';
  return { opened: true, fixtureOnly: true, optionCount: panel.querySelectorAll('[data-daogou-role="sku-option"]').length };
}

function inspectDetailFixture(config) {
  const root = document.querySelector(`[data-daogou-contract="${config.contractId}"][data-page-kind="detail"]`);
  if (!root) {
    return {
      platform: config.platform,
      contractVersion: config.contractVersion,
      fixtureOnly: true,
      blockState: { blocked: true, reason: `${config.label}真实详情结构尚未验证；当前只接受隔离夹具契约` },
    };
  }
  const explicitBlock = String(root.dataset.blockReason || '');
  const panel = root.querySelector('[data-daogou-role="sku-panel"]');
  const options = panel ? [...panel.querySelectorAll('[data-daogou-role="sku-option"]')].map((item) => ({
    text: String(item.textContent || item.dataset.value || '').replace(/\s+/g, ' ').trim(),
    selected: item.dataset.selected === 'true',
    available: item.dataset.available !== 'false',
  })) : [];
  const prices = [...root.querySelectorAll('[data-daogou-role="price"]')].map((item) => ({
    amountMinor: Number(item.dataset.amountMinor || 0),
    scope: String(item.dataset.scope || 'UNKNOWN').toUpperCase(),
    kind: String(item.dataset.kind || ''),
    text: String(item.textContent || '').replace(/\s+/g, ' ').trim(),
  })).filter((item) => Number.isInteger(item.amountMinor) && item.amountMinor > 0);
  const selected = options.find((item) => item.selected) || null;
  return {
    platform: config.platform,
    contractVersion: config.contractVersion,
    fixtureOnly: true,
    blockState: { blocked: Boolean(explicitBlock), reason: explicitBlock },
    pageTitle: document.title,
    pageUrl: location.href,
    productTitle: String(root.querySelector('[data-daogou-role="detail-title"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
    conditionText: String(root.querySelector('[data-daogou-role="condition"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
    skuPanelEvidence: {
      panelOpen: panel?.dataset.open === 'true',
      structureReliable: Boolean(panel),
      singleSkuConfirmed: options.length === 1,
      skuGroups: panel ? [{ groupName: String(panel.dataset.groupName || '规格'), options }] : [],
      skuOptions: options,
      unresolvedReason: panel ? '' : '隔离夹具缺少规格面板契约',
    },
    selectedSkuText: selected?.text || '',
    selectedSkuAvailable: selected?.available === true,
    priceEvidence: prices,
    deliveryEvidence: [...root.querySelectorAll('[data-daogou-role="delivery"]')].map((item) => String(item.textContent || '').trim()),
    purchaseActionAvailable: Boolean(root.querySelector('[data-daogou-role="purchase-action"]:not([disabled])')),
  };
}

function selectFixtureSku(config) {
  const root = document.querySelector(`[data-daogou-contract="${config.contractId}"][data-page-kind="detail"]`);
  const options = root ? [...root.querySelectorAll('[data-daogou-role="sku-option"]')] : [];
  const normalizedTargets = config.targets.map((item) => String(item || '').replace(/\s+/g, '').toLowerCase());
  const match = options.find((item) => normalizedTargets.includes(String(item.textContent || item.dataset.value || '').replace(/\s+/g, '').toLowerCase()));
  if (!match) return { clicked: false, reason: '隔离夹具中没有与目标规格完全一致的选项' };
  for (const option of options) option.dataset.selected = 'false';
  match.dataset.selected = 'true';
  return { clicked: true, fixtureOnly: true, selectedText: String(match.textContent || '').trim(), available: match.dataset.available !== 'false' };
}

function sanitizePlatformCandidateUrl(candidateUrl, searchUrl, adapter) {
  try {
    const candidate = new URL(candidateUrl || '');
    const search = new URL(searchUrl || '');
    if (candidate.href === search.href || !adapter.supports(candidate.href)) return '';
    if (!candidate.searchParams.get('id') && !/(item|detail|product)/i.test(candidate.pathname)) return '';
    return candidate.href;
  } catch (_) { return ''; }
}

function assessContractDetail(raw = {}, identity = {}, adapter) {
  const blockers = [];
  if (raw.blockState?.blocked) blockers.push(raw.blockState.reason || '页面被阻断');
  if (raw.fixtureOnly !== true || raw.contractVersion !== adapter.contractVersion) blockers.push('证据不是当前隔离契约产物');
  if (identity.searchIdentity?.status !== 'IDENTITY_CANDIDATE') blockers.push('搜索标题身份双锚点未通过');
  const targets = adapter.targetSkuCandidates(identity.targetSku, identity.skuAliasRules || []);
  const normalize = (value) => String(value || '').replace(/\s+/g, '').toLowerCase();
  const selected = String(raw.selectedSkuText || '');
  const targetSkuFound = targets.length === 0
    ? raw.skuPanelEvidence?.singleSkuConfirmed === true
    : targets.some((item) => normalize(item) === normalize(selected));
  if (!raw.skuPanelEvidence?.panelOpen || !raw.skuPanelEvidence?.structureReliable) blockers.push('规格面板契约证据不完整');
  if (!targetSkuFound) blockers.push('目标SKU未被精确选中');
  if (raw.selectedSkuAvailable !== true) blockers.push('目标SKU库存未确认');
  const publicPrices = (raw.priceEvidence || []).filter((item) => item.scope === 'PUBLIC' && item.kind === 'public-payable');
  const accountPrices = (raw.priceEvidence || []).filter((item) => item.scope === 'ACCOUNT');
  if (publicPrices.length !== 1) blockers.push('公开可支付价不是唯一明确值');
  if (accountPrices.length) blockers.push('页面含账号专享价格，不能混入公开价');
  const conditionAssessment = classifyProductCondition({
    searchTitle: identity.searchIdentity?.title || '',
    detailTitle: raw.productTitle || '',
    sellerConditionWarning: raw.conditionText || '',
  });
  const expectedCondition = String(identity.conditionExpectation || 'NEW_UNOPENED');
  const conditionMismatch = conditionAssessment.status !== 'UNKNOWN' && conditionAssessment.status !== expectedCondition;
  if (conditionAssessment.status === 'UNKNOWN') blockers.push('商品成色缺少明确契约证据');
  if (conditionMismatch) blockers.push('商品成色与目标口径不一致');
  const eligible = blockers.length === 0;
  const selectedPrice = eligible ? publicPrices[0] : null;
  return {
    platform: adapter.platform,
    contractVersion: adapter.contractVersion,
    fixtureOnly: true,
    liveSelectorVerified: false,
    candidateStatus: eligible ? 'ELIGIBLE_FOR_MANUAL_REVIEW' : 'NEEDS_REVIEW',
    identityMatched: identity.searchIdentity?.status === 'IDENTITY_CANDIDATE',
    targetSkuFound,
    targetSkuSelected: targetSkuFound,
    targetSkuAvailable: raw.selectedSkuAvailable === true,
    selectedSkuName: selected,
    selectedSkuText: selected,
    stockStatus: raw.selectedSkuAvailable === true ? 'IN_STOCK_CONFIRMED' : 'UNKNOWN',
    conditionAssessment,
    conditionMismatch,
    couponEvidence: raw.priceEvidence || [],
    deliveryEvidence: raw.deliveryEvidence || [],
    panelConfirmAvailable: raw.purchaseActionAvailable === true,
    pageDisplayedCouponPriceMinor: selectedPrice?.amountMinor || null,
    selectedPriceEvidence: selectedPrice,
    priceStatus: selectedPrice ? 'RESOLVED' : 'UNRESOLVED',
    unresolvedReason: blockers.join('；'),
    blockers,
  };
}

class StrictFixtureContractAdapter extends PlatformAdapter {
  constructor(platform, options = {}) {
    super(platform, options);
    this.contractId = String(options.contractId || '');
    this.fixtureOnly = true;
    this.liveSelectorVerified = false;
    if (!this.contractId) throw new Error('隔离契约适配器必须声明contractId');
  }

  config(extra = {}) {
    return {
      platform: this.platform,
      id: this.id,
      label: this.label,
      contractId: this.contractId,
      contractVersion: this.contractVersion,
      ...extra,
    };
  }

  normalizeCandidate(candidate = {}) {
    return super.normalizeCandidate({
      ...candidate,
      rawPlatformEvidence: {
        ...(candidate.rawPlatformEvidence || {}),
        contractVersion: this.contractVersion,
        fixtureOnly: true,
        liveSelectorVerified: false,
      },
    });
  }

  buildSearchInspectionScript(keyword) { return script(inspectSearchFixture, this.config({ keyword })); }
  buildSearchDomFingerprintScript() { return script(fingerprintFixture, this.config()); }
  buildClickPriceSortScript() { return script(clickFixturePriceSort, this.config()); }
  buildScrollScript(screens) { return script(scrollFixture, screens); }
  buildOpenSearchCandidateScript(probeId) { return script(openFixtureCandidate, this.config({ probeId })); }
  buildPageStateInspectionScript() { return script(inspectFixturePageState, this.config()); }
  buildOpenSkuSelectorScript() { return script(openFixtureSku, this.config()); }
  buildDetailInspectionScript() { return script(inspectDetailFixture, this.config()); }
  buildSelectSkuScript(targets) { return script(selectFixtureSku, this.config({ targets: Array.isArray(targets) ? targets : [targets] })); }
  targetSkuCandidates(targetSku, rules) { return targetSkuCandidates(targetSku, rules); }
  assessDetail(raw, identity) { return assessContractDetail(raw, identity, this); }
  assessSearchCandidate(candidate, run) { return assessSearchCandidate(candidate, run); }
  sanitizeCandidateUrl(candidateUrl, searchUrl) { return sanitizePlatformCandidateUrl(candidateUrl, searchUrl, this); }
  selectCandidatePool(candidates, limit) { return selectCandidatePool(candidates, limit); }
  dedupeCandidates(candidates) { return dedupeCandidates(candidates); }
  findRelocatedCandidate(target, candidates) { return findRelocatedCandidate(target, candidates); }
  assessCandidateEntry(beforeRaw, afterRaw, beforeUrl, afterUrl) {
    const beforeKind = String(beforeRaw?.pageKind || '');
    const afterKind = String(afterRaw?.pageKind || '');
    const opened = afterKind === 'detail' && beforeKind !== 'detail';
    return {
      opened,
      entryMode: opened && beforeUrl !== afterUrl ? 'URL_DETAIL' : opened ? 'IN_PAGE_DETAIL' : 'NONE',
      beforeState: beforeKind || 'UNKNOWN',
      afterState: afterKind || 'UNKNOWN',
      reason: opened ? '' : '未识别到符合隔离契约的商品详情页',
    };
  }
}

module.exports = {
  StrictFixtureContractAdapter,
  assessContractDetail,
  sanitizePlatformCandidateUrl,
};
