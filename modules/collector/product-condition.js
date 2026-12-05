'use strict';

const CONDITION_STATUS = Object.freeze({
  NEW_UNOPENED: 'NEW_UNOPENED',
  OPENED_OR_USED: 'OPENED_OR_USED',
  CONFLICT: 'CONFLICT',
});

const OPENED_OR_USED_PATTERNS = [
  /二手/,
  /闲置/,
  /(?<!未)拆封/,
  /已拆/,
  /拆出/,
  /仅拆/,
  /瑕疵/,
  /残次/,
  /破损/,
  /盒损/,
];

const NEW_UNOPENED_PATTERNS = [
  /全新/,
  /未拆封/,
  /未拆/,
  /原封/,
];

function collectSignals(fields, patterns) {
  const matches = [];
  for (const field of fields) {
    for (const pattern of patterns) {
      if (pattern.test(field.text)) matches.push({ field: field.name, signal: pattern.source });
    }
  }
  return matches;
}

function classifyProductCondition(input = {}) {
  const fields = [
    { name: 'SEARCH_TITLE', text: String(input.searchTitle || '').trim() },
    ...(input.targetSkuTexts || []).map((text) => ({ name: 'TARGET_SKU', text: String(text || '').trim() })),
  ].filter((item) => item.text);
  const openedSignals = collectSignals(fields, OPENED_OR_USED_PATTERNS);
  const newSignals = collectSignals(fields, NEW_UNOPENED_PATTERNS);
  if (openedSignals.length && newSignals.length) {
    return {
      status: CONDITION_STATUS.CONFLICT,
      source: 'TITLE_TARGET_SKU_CONFLICT',
      signals: [...openedSignals, ...newSignals],
      reason: '搜索标题与目标SKU存在互相冲突的成色描述',
    };
  }
  if (openedSignals.length) {
    return {
      status: CONDITION_STATUS.OPENED_OR_USED,
      source: 'TITLE_OR_TARGET_SKU_EXPLICIT',
      signals: openedSignals,
      reason: '搜索标题或目标SKU明确包含拆封、二手或瑕疵信号',
    };
  }
  if (newSignals.length) {
    return {
      status: CONDITION_STATUS.NEW_UNOPENED,
      source: 'TITLE_OR_TARGET_SKU_EXPLICIT',
      signals: newSignals,
      reason: '搜索标题或目标SKU明确包含全新、未拆封信号',
    };
  }
  return {
    status: CONDITION_STATUS.NEW_UNOPENED,
    source: 'PINDUODUO_DEFAULT_NO_CONDITION_SIGNAL',
    signals: [],
    reason: '搜索标题与目标SKU均无成色描述，按拼多多正常商品默认全新',
  };
}

function conditionBlocker(expectation, assessment) {
  if (!expectation) return '';
  if (assessment.status === CONDITION_STATUS.CONFLICT) {
    return '商品标题与目标SKU的成色描述冲突，必须人工审核';
  }
  if (expectation === CONDITION_STATUS.NEW_UNOPENED && assessment.status === CONDITION_STATUS.OPENED_OR_USED) {
    return '商品成色不符合全新未拆口径：标题或目标SKU存在拆封、二手或瑕疵信号';
  }
  if (expectation === CONDITION_STATUS.OPENED_OR_USED && assessment.status === CONDITION_STATUS.NEW_UNOPENED) {
    return '商品成色不符合拆封／二手／瑕疵目标口径';
  }
  return '';
}

module.exports = {
  CONDITION_STATUS,
  classifyProductCondition,
  conditionBlocker,
};
