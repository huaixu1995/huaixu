'use strict';

const { PlatformAdapter } = require('./base');
const { titleHasAnchor, planSkuMatrix } = require('../sku-matrix');
const { skuVersionMatches, targetSkuCandidates } = require('../sku-version-semantics');
const { classifyProductCondition, conditionBlocker } = require('../product-condition');
const {
  buildClickPriceSortScript,
  buildDetailInspectionScript,
  buildOpenSearchCandidateScript,
  buildOpenSkuSelectorScript,
  buildPageStateInspectionScript,
  buildScrollScript,
  buildSearchDomFingerprintScript,
  buildSearchInspectionScript,
  buildSelectSkuScript,
} = require('../gate0-page-scripts');

function classifyStock(signals) {
  const targetContext = String(signals.targetContext || '');
  const actionText = String(signals.actionText || '');
  if (/(定金|补款|尾款|意向金)/.test(targetContext)) return 'DEPOSIT_OR_BALANCE';
  const explicitPresale = /(预售商品|预售款|预定商品|接受预定|预售中|发售前预订)/.test(targetContext);
  const presaleCombination = /(预售|预定)/.test(targetContext) && /(预计发货|发货时间|批次)/.test(targetContext);
  const delayedShipping = targetContext.match(/(\d{2,3})\s*天内发货/);
  if (explicitPresale || presaleCombination || (delayedShipping && Number(delayedShipping[1]) >= 30)) return 'PRESALE';
  if (/(已售罄|无货|暂时缺货|商品已下架|已抢光)/.test(`${targetContext} ${actionText}`)) return 'OUT_OF_STOCK';
  if (signals.targetSkuFound && signals.targetSkuSelected && signals.targetSkuAvailable) {
    if (/(马上卖完|快要抢光|即将售罄|库存紧张|仅剩\s*\d+\s*件|最后\s*\d+\s*件)/.test(String(signals.targetStockLabel || ''))) return 'IN_STOCK_LOW';
    return 'IN_STOCK_CONFIRMED';
  }
  return 'UNKNOWN';
}

function isSellerConditionText(value) {
  return /(售后|开箱视频|瑕疵无售后|默认盒损|盒损|运输已拆|彩盒未拆)/.test(String(value || ''));
}

function extractPublicGroupPriceEvidence(value) {
  const source = String(value || '').replace(/(\d)\s*\.\s*(\d)/g, '$1.$2');
  const results = [];
  const push = (mode, amountText, raw) => {
    const amount = Number(amountText);
    if (!Number.isFinite(amount) || amount <= 0) return;
    const amountMinor = Math.round(amount * 100);
    if (!results.some((item) => item.mode === mode && item.amountMinor === amountMinor)) {
      results.push({ mode, amountMinor, raw });
    }
  };
  for (const match of source.matchAll(/[¥￥]\s*([0-9]{1,7}(?:\.[0-9]{1,2})?)\s*(发起拼单|拼单购买)/g)) {
    push(match[2], match[1], match[0]);
  }
  for (const match of source.matchAll(/(拼单价|发起拼单价|拼单购买价)\s*[:：]?\s*[¥￥]\s*([0-9]{1,7}(?:\.[0-9]{1,2})?)/g)) {
    push(match[1], match[2], match[0]);
  }
  for (const match of source.matchAll(/(发起拼单|拼单购买)\s*[¥￥]\s*([0-9]{1,7}(?:\.[0-9]{1,2})?)/g)) {
    push(match[1], match[2], match[0]);
  }
  return results;
}

function classifyCoupon(text) {
  const value = String(text || '');
  if (/(店铺券|商家券|商品券|商家优惠)/.test(value)) {
    return { couponType: 'SELLER_COUPON', scope: 'SELLER', included: true, excluded: false, unresolvedReason: '' };
  }
  if (/(百亿补贴|限时优惠|官方立减|满减|直降|营销优惠)/.test(value)) {
    return { couponType: 'PUBLIC_MARKETING', scope: 'PUBLIC', included: true, excluded: false, unresolvedReason: '' };
  }
  if (/(新客|新人|当前账号|个人专享|账号专享|仅限新用户|多多支付)/.test(value)) {
    return {
      couponType: 'ACCOUNT_SPECIFIC_PLATFORM', scope: 'ACCOUNT', included: false, excluded: true,
      unresolvedReason: '页面价格可能混入当前账号专属平台优惠',
    };
  }
  if (/平台券/.test(value)) {
    return {
      couponType: 'PLATFORM_COUPON_UNCLEAR', scope: 'UNKNOWN', included: false, excluded: false,
      unresolvedReason: '平台券适用范围无法确认',
    };
  }
  return { couponType: 'OTHER_VISIBLE_DISCOUNT', scope: 'UNKNOWN', included: true, excluded: false, unresolvedReason: '' };
}

function normalizeIdentityText(value) {
  return String(value || '').toLowerCase()
    .replace(/假面骑仕/g, '假面骑士')
    .replace(/[\s·•_\-—:：/\\|()[\]【】（）]/g, '');
}

function sanitizeCandidateUrl(candidateUrl, searchUrl) {
  try {
    const candidate = new URL(candidateUrl || '');
    const search = new URL(searchUrl || '');
    if (candidate.href === search.href || /search_result/i.test(candidate.pathname)) return '';
    if (!/goods(?:\.html)?/i.test(candidate.pathname) && !candidate.searchParams.get('goods_id')) return '';
    return candidate.href;
  } catch (_) { return ''; }
}

function normalizeCandidateImageUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return `${url.origin}${url.pathname.replace(/\.slim(?=\.)/i, '')}`;
  } catch (_) { return String(value || '').split('?')[0]; }
}

function rectOverlapRatio(left = {}, right = {}) {
  const leftArea = Math.max(0, Number(left.width || 0)) * Math.max(0, Number(left.height || 0));
  const rightArea = Math.max(0, Number(right.width || 0)) * Math.max(0, Number(right.height || 0));
  if (!leftArea || !rightArea) return 0;
  const x1 = Math.max(Number(left.x || 0), Number(right.x || 0));
  const y1 = Math.max(Number(left.y || 0), Number(right.y || 0));
  const x2 = Math.min(Number(left.x || 0) + Number(left.width || 0), Number(right.x || 0) + Number(right.width || 0));
  const y2 = Math.min(Number(left.y || 0) + Number(left.height || 0), Number(right.y || 0) + Number(right.height || 0));
  const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return intersection / Math.min(leftArea, rightArea);
}

function dedupeCandidates(candidates) {
  const result = [];
  for (const candidate of candidates || []) {
    const title = normalizeIdentityText(candidate.title);
    const image = normalizeCandidateImageUrl(candidate.imageUrl);
    const price = candidate.cardDisplayPriceMinor;
    const duplicateIndex = result.findIndex((existing) => {
      if (normalizeIdentityText(existing.title) !== title || existing.cardDisplayPriceMinor !== price) return false;
      const existingImage = normalizeCandidateImageUrl(existing.imageUrl);
      const sameImage = Boolean(image && existingImage && image === existingImage);
      const sameCardText = Boolean(candidate.cardText && existing.cardText
        && normalizeIdentityText(candidate.cardText) === normalizeIdentityText(existing.cardText));
      const mirroredDom = rectOverlapRatio(existing.rect, candidate.rect) >= 0.85;
      return sameImage || sameCardText || mirroredDom;
    });
    if (duplicateIndex < 0) result.push(candidate);
    else {
      const existing = result[duplicateIndex];
      const existingArea = Number(existing.rect?.width || 0) * Number(existing.rect?.height || 0);
      const candidateArea = Number(candidate.rect?.width || 0) * Number(candidate.rect?.height || 0);
      if (candidateArea > existingArea) result[duplicateIndex] = candidate;
    }
  }
  return result;
}

function findRelocatedCandidate(target, candidates) {
  const targetTitle = normalizeIdentityText(target?.title);
  const targetCardText = normalizeIdentityText(target?.cardText);
  const targetImage = normalizeCandidateImageUrl(target?.imageUrl);
  const matches = (candidates || []).filter((candidate) =>
    normalizeIdentityText(candidate.title) === targetTitle
    && candidate.cardDisplayPriceMinor === target.cardDisplayPriceMinor);
  if (!matches.length) return null;
  return matches.find((candidate) => targetImage && normalizeCandidateImageUrl(candidate.imageUrl) === targetImage)
    || matches.find((candidate) => targetCardText && normalizeIdentityText(candidate.cardText) === targetCardText)
    || matches[0];
}

function classifyPageState(raw = {}) {
  const productActions = (raw.productActionTexts || []).filter((text) => !/(在App打开|打开拼多多)/i.test(text));
  const hasProductActions = productActions.length > 0;
  const hasLargeMedia = (raw.largeMedia || []).length > 0;
  const hasUtilities = (raw.utilityActions || []).length >= 2;
  const productLayerDominant = !raw.searchGridVisible || (raw.overlayLayers || []).length > 0;
  if (hasProductActions && hasLargeMedia && hasUtilities && productLayerDominant) return 'PRODUCT_OVERLAY';
  if (raw.searchGridVisible || raw.sortVisible) return 'SEARCH_GRID';
  return 'UNKNOWN';
}

function assessCandidateEntry(beforeRaw, afterRaw, beforeUrl, afterUrl) {
  const beforeState = classifyPageState(beforeRaw);
  const afterState = classifyPageState(afterRaw);
  let afterPath = '';
  let hasGoodsId = false;
  try {
    const parsed = new URL(afterUrl, 'https://mobile.yangkeduo.com');
    afterPath = parsed.pathname;
    hasGoodsId = parsed.searchParams.has('goods_id');
  } catch (_) {
    afterPath = String(afterUrl || '').split('?')[0];
  }
  const urlReachedDetail = beforeUrl !== afterUrl
    && (/goods|detail/i.test(afterPath) || hasGoodsId);
  const overlayReached = afterState === 'PRODUCT_OVERLAY' && beforeState !== 'PRODUCT_OVERLAY';
  return {
    opened: Boolean(urlReachedDetail || overlayReached),
    entryMode: urlReachedDetail ? 'URL_DETAIL' : overlayReached ? 'IN_PAGE_OVERLAY' : 'NONE',
    beforeState,
    afterState,
    reason: urlReachedDetail || overlayReached ? '' : '页面仍为搜索结果网格，未识别到商品展示层',
  };
}

function assessSearchCandidate(candidate, run) {
  const title = String(candidate.title || '');
  const normalizedTitle = normalizeIdentityText(title);
  const conditionAssessment = classifyProductCondition({ searchTitle: title });
  const brand = normalizeIdentityText(run.brandAnchor || run.brand);
  const brandSupplements = (run.brandSupplementAliases || []).map((item) => ({
    raw: String(item || '').trim(), normalized: normalizeIdentityText(item),
  })).filter((item) => item.normalized);
  const core = normalizeIdentityText(run.coreProductName);
  const aliases = (run.coreNameAliases || []).map((item) => ({
    raw: String(item || '').trim(), normalized: normalizeIdentityText(item),
  })).filter((item) => item.normalized);
  const brandMatched = Boolean(brand && normalizedTitle.includes(brand));
  const coreMatched = Boolean(core && normalizedTitle.includes(core));
  const aliasMatched = aliases.find((alias) => normalizedTitle.includes(alias.normalized)) || null;
  const supplementMatched = brandSupplements.find((alias) => normalizedTitle.includes(alias.normalized)) || null;
  const nonProductIdentitySignal = [
    /不包含(?:人偶|本体)/,
    /只有(?:地台|底座|配件|头雕|手型)/,
    /仅(?:地台|底座|配件|头雕|手型)/,
    /(?:地台|底座|配件|头雕|手型).{0,4}(?:单出|单卖|拆出)/,
    /(?:单出|单卖|拆出).{0,4}(?:地台|底座|配件|头雕|手型)/,
  ].find((pattern) => pattern.test(normalizedTitle));
  const weakFaizMatched = /555/.test(normalizedTitle) && /faiz/.test(normalizedTitle);
  let status = 'EXCLUDED';
  let reason = '';
  if (!brandMatched) reason = '搜索标题缺少品牌/厂家/工作室锚点';
  else if (nonProductIdentitySignal) reason = '搜索标题明确为配件/地台或不包含目标人偶';
  else if (coreMatched || aliasMatched) status = 'IDENTITY_CANDIDATE';
  else if (weakFaizMatched) {
    status = 'NEEDS_REVIEW';
    reason = '品牌锚点成立，但核心名称仅出现555/faiz弱匹配';
  } else reason = '搜索标题缺少核心商品名锚点';
  return {
    status, reason, title, brandMatched, coreMatched,
    matchedBrandAnchor: brandMatched ? String(run.brandAnchor || run.brand || '') : '',
    brandSupplementMatched: Boolean(supplementMatched),
    matchedBrandSupplement: supplementMatched?.raw || '',
    aliasMatched: Boolean(aliasMatched), matchedCoreAlias: aliasMatched?.raw || '', weakFaizMatched,
    nonProductIdentitySignal: nonProductIdentitySignal ? nonProductIdentitySignal.source : '',
    conditionAssessment,
    versionSignal: /加速形态/.test(title) ? '加速形态' : /基础形态/.test(title) ? '基础形态' : '',
    stockWarning: /(预售|预定|定金|补款|尾款)|(?:\d{2,3})\s*天内发货/.test(title) ? 'NON_STOCK_SIGNAL' : '',
  };
}

function selectCandidatePool(candidates, limit = 3) {
  const maximum = Math.min(3, Math.max(1, Number(limit) || 3));
  const sorted = [...(candidates || [])]
    .sort((left, right) => (left.cardDisplayPriceMinor ?? Number.MAX_SAFE_INTEGER) - (right.cardDisplayPriceMinor ?? Number.MAX_SAFE_INTEGER));
  const identityMatched = sorted.filter((item) => item.searchIdentity?.status === 'IDENTITY_CANDIDATE' && !item.ruleExcluded);
  const selected = identityMatched.slice(0, maximum);
  const selectedIds = new Set(selected.map((item) => item.id));
  const notIncluded = sorted.filter((item) => !selectedIds.has(item.id)).map((item) => ({
    ...item,
    notIncludedReason: item.ruleExcluded ? 'RULE_EXCLUDED'
      : item.searchIdentity?.status !== 'IDENTITY_CANDIDATE' ? 'IDENTITY_ANCHORS_NOT_MATCHED'
        : 'CANDIDATE_POOL_LIMIT',
  }));
  return { selected, notIncluded, limit: maximum };
}

function selectTopKCandidates(candidates, topK = 3) {
  return selectCandidatePool(candidates, topK).selected;
}

function identityAssessment(raw, identity) {
  const blockers = [];
  const searchIdentityPassed = identity.searchIdentity?.status === 'IDENTITY_CANDIDATE';
  if (!searchIdentityPassed) blockers.push('SEARCH_TITLE_IDENTITY未通过双锚点');
  return {
    matched: blockers.length === 0,
    blockers,
    searchIdentityPassed,
    referenceImageStatus: identity.hasReferenceImage ? 'PROVIDED' : 'NOT_PROVIDED',
    detailIdentitySignals: 'INFORMATIONAL_ONLY_NOT_EVALUATED',
  };
}

function assessDetail(raw, identityInput) {
  const identity = typeof identityInput === 'string' ? { targetSku: identityInput } : identityInput;
  if (raw.matrixSelection) {
    const plan = planSkuMatrix(raw.skuPanelEvidence);
    const choices = raw.matrixSelection;
    const selected = plan.mode !== 'UNKNOWN' && choices.length === plan.groups.length
      && choices.every((choice) => plan.groups[choice.groupIndex]?.options.some((option) => option.text === choice.text
        && (plan.mode === 'SINGLE' || option.selected)));
    const text = choices.map((choice) => choice.text).join(' / ');
    const option = { text, selected, disabled: !selected };
    const result = assessDetail({ ...raw, matrixSelection: null,
      pageText: raw.selectedPanelText || '', localizedPriceCandidates: [],
      skuPanelEvidence: { panelOpen: selected, structureReliable: selected, singleSkuConfirmed: selected,
        skuGroups: [{ groupName: '规格', options: [option] }], skuOptions: [option], versionGroupNames: ['规格'] },
    }, { ...identity, skuExpectation: '' });
    if (!titleHasAnchor(raw.productTitle, identity.brandAnchor || identity.brand)
      || !titleHasAnchor(raw.productTitle, identity.coreProductName)) result.blockers.push('详情标题未同时严格匹配品牌与商品名');
    if (!selected || raw.blockState?.blocked) result.blockers.push(raw.blockState?.reason || '规格选择失败或加载状态不明确');
    const versionChoices = choices.filter((choice) => /型号|版本|款式/.test(choice.groupName));
    const targetChoices = choices.length === 1 ? choices : versionChoices;
    if (plan.mode === 'MULTIPLE' && (targetChoices.length !== 1
      || !skuVersionMatches(identity.targetSku, targetChoices[0].text, identity.skuAliasRules || []))) {
      result.blockers.push('组合未明确匹配目标商品规格，需人工核对');
    }
    if (new Set(result.publicGroupPriceEvidence.map((item) => item.amountMinor)).size !== 1) result.blockers.push('当前组合公开拼单价不唯一或缺失');
    result.skuMode = plan.mode;
    result.skuPanelEvidence = raw.skuPanelEvidence;
    result.combination = choices;
    result.selectedSkuName = text;
    if (result.blockers.length) {
      result.gate = 'REVIEW'; result.candidateStatus = 'NEEDS_REVIEW';
      result.priceStatus = 'UNRESOLVED'; result.pageDisplayedCouponPriceMinor = null;
      result.unresolvedReason = result.blockers.join('；');
    }
    return result;
  }
  const skuPanelEvidence = raw.skuPanelEvidence || {
    panelOpen: false, skuGroups: [], skuOptions: [], singleSkuConfirmed: false,
    structureReliable: false, unresolvedReason: '缺少规格面板证据',
  };
  const skuOptions = skuPanelEvidence.skuOptions || [];
  const skuGroups = skuPanelEvidence.skuGroups || [];
  const strictSingleExpected = identity.skuExpectation === 'SINGLE_NO_EXTRA_OPTIONS';
  const groupsWithAlternatives = skuGroups.filter((group) => (group.options || []).length !== 1);
  const strictSingleConfirmed = strictSingleExpected
    && skuPanelEvidence.panelOpen === true
    && skuPanelEvidence.structureReliable === true
    && skuGroups.length > 0
    && groupsWithAlternatives.length === 0;
  const singleSku = strictSingleExpected
    ? strictSingleConfirmed
    : skuPanelEvidence.panelOpen === true && skuPanelEvidence.singleSkuConfirmed === true;
  const versionGroupNames = skuPanelEvidence.versionGroupNames || [];
  const targetSearchSpace = skuGroups.length > 1
    ? skuOptions.filter((item) => versionGroupNames.includes(item.groupName)) : skuOptions;
  const fixedConditionOptions = skuOptions.filter((item) => isSellerConditionText(item.text));
  const productSkuOptions = skuOptions.filter((item) => !isSellerConditionText(item.text));
  const strictSingleCandidates = versionGroupNames.length === 1
    ? productSkuOptions.filter((item) => versionGroupNames.includes(item.groupName))
    : productSkuOptions;
  const syntheticSingleSku = strictSingleConfirmed && !strictSingleCandidates.length
    ? {
      text: '单版本（页面无其他商品规格选项）',
      rawText: '',
      stockLabel: skuOptions.map((item) => item.stockLabel).filter(Boolean).join('；'),
      selected: true,
      disabled: false,
    } : null;
  const matchedSku = singleSku
    ? (strictSingleCandidates[0] || productSkuOptions[0] || syntheticSingleSku)
    : targetSearchSpace.find((item) =>
    skuVersionMatches(identity.targetSku, item.text, identity.skuAliasRules || []));
  const conditionAssessment = classifyProductCondition({
    searchTitle: identity.searchIdentity?.title || '',
    targetSkuTexts: matchedSku ? [matchedSku.text] : [],
  });
  const productConditionBlocker = conditionBlocker(identity.conditionExpectation, conditionAssessment);
  const conditionMismatch = Boolean(identity.conditionExpectation
    && conditionAssessment.status !== 'CONFLICT'
    && conditionAssessment.status !== identity.conditionExpectation);
  const targetSkuFound = Boolean(matchedSku);
  const targetSkuSelected = singleSku
    ? Boolean(matchedSku && !matchedSku.disabled)
    : Boolean((matchedSku?.selected && !matchedSku.disabled) || raw.targetSkuSelected);
  const targetSkuAvailable = matchedSku ? !matchedSku.disabled : Boolean(raw.targetSkuAvailable ?? raw.purchaseActionAvailable);
  const stockStatus = classifyStock({
    targetContext: raw.targetContext,
    actionText: (raw.actionTexts || []).join(' '),
    purchaseActionAvailable: raw.purchaseActionAvailable,
    targetSkuFound,
    targetSkuSelected: targetSkuSelected && targetSkuAvailable,
    targetSkuAvailable,
    targetStockLabel: [matchedSku?.text, matchedSku?.stockLabel].filter(Boolean).join(' '),
  });
  const identityResult = identityAssessment(raw, identity);
  const couponEvidence = (raw.couponSnippets || []).map((text) => ({ text, ...classifyCoupon(text) }));
  const couponBlocking = couponEvidence.filter((item) => item.excluded || item.unresolvedReason);
  const publicGroupPriceEvidence = extractPublicGroupPriceEvidence([
    raw.pageText,
    ...(raw.localizedPriceCandidates || []).map((item) => item.context),
  ].join('\u0000'));
  const lowestPublicGroupPrice = publicGroupPriceEvidence.reduce((lowest, item) => (
    !lowest || item.amountMinor < lowest.amountMinor ? item : lowest
  ), null);
  const selectedPrice = lowestPublicGroupPrice ? {
    ...lowestPublicGroupPrice,
    context: lowestPublicGroupPrice.raw,
    preferred: true,
    source: 'PUBLIC_SINGLE_ITEM_GROUP_PRICE',
  } : null;
  const blockers = [...identityResult.blockers];
  if (!skuPanelEvidence.panelOpen) blockers.push('SKU_OPTIONS规格面板未打开');
  if (skuPanelEvidence.panelOpen && !skuPanelEvidence.structureReliable) {
    blockers.push(skuPanelEvidence.unresolvedReason || 'SKU_OPTIONS规格结构无法可靠解析');
  }
  if (!targetSkuFound) blockers.push('SKU_OPTIONS中未找到目标SKU');
  const nonVersionGroups = skuGroups.filter((group) => !versionGroupNames.includes(group.groupName));
  const ambiguousNonVersion = nonVersionGroups.filter((group) => group.options.length !== 1
    || group.options[0].disabled);
  if (strictSingleExpected && skuPanelEvidence.panelOpen && skuPanelEvidence.structureReliable && !strictSingleConfirmed) {
    const names = groupsWithAlternatives.map((group) => `${group.groupName}(${(group.options || []).length}项)`).join('、');
    blockers.push(names
      ? `单版本无多余规格门禁失败：存在多个可选项 ${names}`
      : '单版本无多余规格门禁失败：无法确认页面只有唯一商品配置');
  }
  if (!strictSingleExpected && skuGroups.length > 1 && versionGroupNames.length !== 1) {
    blockers.push('无法唯一识别型号/版本规格组');
  }
  if (!strictSingleExpected && ambiguousNonVersion.length) blockers.push('非目标规格组不能安全保留唯一可售选项');
  if (productConditionBlocker) blockers.push(productConditionBlocker);
  if (targetSkuFound && !targetSkuAvailable) blockers.push('TARGET_SKU_STOCK为无库存或不可选');
  if (targetSkuFound && !targetSkuSelected) blockers.push('目标SKU未实际选中');
  if (!['IN_STOCK_CONFIRMED', 'IN_STOCK_LOW'].includes(stockStatus)) blockers.push(`现货状态为${stockStatus}`);
  if (raw.localizedExclusionSignals?.length) blockers.push(`目标购买区域存在排除信号：${raw.localizedExclusionSignals.join('、')}`);
  if (!selectedPrice) blockers.push('页面公开单件拼单价无法解析');
  if (couponBlocking.length) blockers.push(couponBlocking.map((item) => item.unresolvedReason).filter(Boolean).join('；'));
  const priceResolved = Boolean(selectedPrice && couponBlocking.length === 0);
  return {
    gate: blockers.length ? 'REVIEW' : 'TARGET_SKU_PRICE_PASSED',
    gateSequence: ['SEARCH_TITLE_IDENTITY', 'SKU_OPTIONS', 'TARGET_SKU_STOCK', 'TARGET_SKU_PRICE', 'REVIEW'],
    candidateStatus: blockers.length ? 'NEEDS_REVIEW' : 'ELIGIBLE_FOR_MANUAL_REVIEW',
    targetSku: identity.targetSku,
    identity: identityResult,
    skuMode: singleSku ? 'SINGLE' : 'MULTIPLE',
    skuExpectation: identity.skuExpectation || '',
    conditionExpectation: identity.conditionExpectation || '',
    conditionAssessment,
    conditionMismatch,
    skuStructure: {
      groupCount: skuGroups.length,
      optionCount: skuOptions.length,
      strictSingleExpected,
      strictSingleConfirmed,
      productOptionCount: productSkuOptions.length,
      fixedConditionEvidence: fixedConditionOptions.map((item) => item.text),
      groupsWithAlternatives: groupsWithAlternatives.map((group) => ({
        groupName: group.groupName, optionCount: (group.options || []).length,
      })),
    },
    skuPanelEvidence,
    skuOptions,
    selectedSkuName: matchedSku?.text || raw.targetSkuText || '',
    targetSkuFound,
    targetSkuSelected,
    targetSkuAvailable,
    stockStatus,
    deliveryEvidence: raw.deliveryEvidence || [],
    promotionEvidence: raw.promotionEvidence || [],
    sellerConditionWarning: raw.sellerConditionWarning || fixedConditionOptions.map((item) => item.text).join('；'),
    panelConfirmAvailable: Boolean(raw.panelConfirmAvailable ?? skuPanelEvidence.panelConfirmAvailable),
    couponEvidence,
    publicGroupPriceEvidence,
    pageDisplayedCouponPriceMinor: priceResolved ? selectedPrice.amountMinor : null,
    selectedPriceEvidence: selectedPrice,
    priceStatus: priceResolved ? 'RESOLVED' : 'UNRESOLVED',
    unresolvedReason: priceResolved ? '' : blockers.join('；'),
    blockers: blockers.filter(Boolean),
  };
}

class PinduoduoAdapter extends PlatformAdapter {
  constructor() {
    super('PINDUODUO', {
      id: 'pinduoduo', label: '拼多多', homeUrl: 'https://mobile.yangkeduo.com/',
      browserMode: 'mobile', allowedHosts: ['yangkeduo.com', 'pinduoduo.com'],
      contractVersion: 'PINDUODUO_GATE0_V1',
    });
  }

  searchUrl(keyword) {
    return `https://mobile.yangkeduo.com/search_result.html?search_key=${encodeURIComponent(keyword)}`;
  }

  supports(urlText) {
    return super.supports(urlText);
  }

  normalizeCandidate(candidate = {}) {
    return super.normalizeCandidate(candidate);
  }

  buildSearchInspectionScript(keyword) { return buildSearchInspectionScript(keyword); }
  buildSearchDomFingerprintScript() { return buildSearchDomFingerprintScript(); }
  buildClickPriceSortScript() { return buildClickPriceSortScript(); }
  buildScrollScript(screens) { return buildScrollScript(screens); }
  buildOpenSearchCandidateScript(probeId) { return buildOpenSearchCandidateScript(probeId); }
  buildPageStateInspectionScript() { return buildPageStateInspectionScript(); }
  buildOpenSkuSelectorScript() { return buildOpenSkuSelectorScript(); }
  buildDetailInspectionScript(identity) { return buildDetailInspectionScript(identity); }
  buildSelectSkuScript(targetSku) { return buildSelectSkuScript(targetSku); }
  targetSkuCandidates(targetSku, rules) { return targetSkuCandidates(targetSku, rules); }
  assessDetail(raw, identity) { return assessDetail(raw, identity); }
  assessSearchCandidate(candidate, run) { return assessSearchCandidate(candidate, run); }
  sanitizeCandidateUrl(candidateUrl, searchUrl) { return sanitizeCandidateUrl(candidateUrl, searchUrl); }
  selectTopKCandidates(candidates, topK) { return selectTopKCandidates(candidates, topK); }
  selectCandidatePool(candidates, limit) { return selectCandidatePool(candidates, limit); }
  dedupeCandidates(candidates) { return dedupeCandidates(candidates); }
  findRelocatedCandidate(target, candidates) { return findRelocatedCandidate(target, candidates); }
  assessCandidateEntry(beforeRaw, afterRaw, beforeUrl, afterUrl) {
    return assessCandidateEntry(beforeRaw, afterRaw, beforeUrl, afterUrl);
  }
}

module.exports = {
  PinduoduoAdapter,
  assessDetail,
  assessSearchCandidate,
  assessCandidateEntry,
  classifyPageState,
  classifyCoupon,
  classifyStock,
  identityAssessment,
  dedupeCandidates,
  findRelocatedCandidate,
  normalizeCandidateImageUrl,
  normalizeIdentityText,
  sanitizeCandidateUrl,
  selectTopKCandidates,
  selectCandidatePool,
};
