'use strict';

const DEFAULT_EXCLUSIONS = [
  '定金', '补款', '尾款', '配件', '补件', '空盒', '瑕疵', '单抽', '零件', '运费', '意向金', '预付款',
];

function normalize(value) {
  return String(value || '').toLowerCase().replace(/[\s·•_\-—:：/\\|()[\]【】（）]/g, '');
}

function textMatches(expected, actual) {
  const left = normalize(expected);
  const right = normalize(actual);
  if (!left) return true;
  if (!right) return false;
  return right.includes(left) || left.includes(right);
}

function contextSignature(text) {
  return normalize(text).slice(0, 120);
}

function candidateExcluded(candidate, exclusions) {
  const context = normalize(`${candidate.raw || ''} ${candidate.context || ''}`);
  return exclusions.some((term) => context.includes(normalize(term)));
}

function learnedPreferenceScore(candidate, learnedRules) {
  const signature = contextSignature(candidate.context);
  return (learnedRules || []).reduce((score, rule) => {
    if (rule.type !== 'approved-price-context') return score;
    if (rule.contextSignature && signature.includes(rule.contextSignature)) return score + 20;
    return score;
  }, 0);
}

function assessExtraction(rule, extraction, previousAccepted = null) {
  const blockers = [];
  const reasons = [];
  const exclusions = Array.from(new Set([...DEFAULT_EXCLUSIONS, ...(rule.exclusions || [])]));

  if (extraction.verificationRequired) blockers.push('页面要求登录或安全验证');
  if (!extraction.fields?.productName?.found) blockers.push('找不到商品名称字段');
  if (!extraction.fields?.sku?.found) blockers.push('找不到目标SKU字段');
  if (!extraction.fields?.price?.found) blockers.push('找不到价格字段');

  const configuredNameText = rule.descriptors?.productName?.text || rule.productName;
  const configuredSkuText = rule.descriptors?.sku?.text || rule.targetSku;
  if (extraction.fields?.productName?.found
      && !textMatches(configuredNameText, extraction.fields.productName.text)) {
    blockers.push('商品名称与配置不一致');
  } else if (extraction.fields?.productName?.found) {
    reasons.push('商品名称匹配');
  }

  if (extraction.fields?.sku?.found
      && (!textMatches(configuredSkuText, extraction.fields.sku.text)
        || !textMatches(rule.targetSku, extraction.fields.sku.text))) {
    blockers.push('当前SKU与目标SKU不一致');
  } else if (extraction.fields?.sku?.found) {
    reasons.push('目标SKU匹配');
    if (!rule.singleSku && extraction.fields.sku.selectionActive !== true) {
      blockers.push('多SKU页面无法确认目标SKU处于选中状态');
    } else if (!rule.singleSku) {
      reasons.push('目标SKU选中状态匹配');
    }
  }

  const candidates = (extraction.priceCandidates || [])
    .filter((item) => Number.isInteger(item.amountCents) && item.amountCents > 0)
    .map((item, index) => ({
      ...item,
      index,
      excluded: candidateExcluded(item, exclusions),
      preferenceScore: (item.source === 'selected' ? 100 : 0)
        + learnedPreferenceScore(item, rule.learnedRules),
    }))
    .sort((a, b) => b.preferenceScore - a.preferenceScore || a.amountCents - b.amountCents);

  const eligible = candidates.filter((item) => !item.excluded);
  const selectedEligible = eligible.filter((item) => item.source === 'selected');
  const selectedPrices = [...new Set(selectedEligible.map((item) => item.amountCents))];
  let chosen = null;

  if (!eligible.length) {
    blockers.push(candidates.length ? '候选价格均命中排除规则' : '没有识别到有效价格候选');
  } else if (selectedPrices.length === 1) {
    chosen = selectedEligible.find((item) => item.amountCents === selectedPrices[0]);
    reasons.push('价格来自人工点选的价格区域');
  } else if (selectedPrices.length > 1) {
    blockers.push('人工点选区域存在多个不同价格');
  } else {
    blockers.push('价格不在已确认的点选区域内');
  }

  if (chosen) {
    const minCents = rule.optionalPriceRange?.minCents;
    const maxCents = rule.optionalPriceRange?.maxCents;
    if (Number.isFinite(minCents) && chosen.amountCents < minCents) blockers.push('价格低于可选安全范围');
    if (Number.isFinite(maxCents) && chosen.amountCents > maxCents) blockers.push('价格高于可选安全范围');

    if (previousAccepted?.priceCents > 0) {
      const ratio = Math.abs(chosen.amountCents - previousAccepted.priceCents) / previousAccepted.priceCents;
      if (ratio > 0.4) blockers.push(`相对上次有效价格变化${(ratio * 100).toFixed(1)}%，需要人工确认`);
    }
  }

  const confidence = Math.max(0, Math.min(100,
    30
      + (reasons.includes('商品名称匹配') ? 20 : 0)
      + (reasons.includes('目标SKU匹配') ? 25 : 0)
      + (chosen ? 25 : 0)
      - blockers.length * 25,
  ));

  return {
    status: blockers.length === 0 && chosen ? 'auto' : 'pending',
    priceCents: chosen?.amountCents || null,
    chosenCandidateIndex: chosen?.index ?? null,
    confidence,
    reasons,
    blockers,
    candidates,
  };
}

module.exports = {
  DEFAULT_EXCLUSIONS,
  assessExtraction,
  contextSignature,
  normalize,
  textMatches,
};
