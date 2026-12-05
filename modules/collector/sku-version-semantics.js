'use strict';

const RULE_VERSION = 'SKU_VERSION_SEMANTICS_V1';
const NORMAL_ALIASES = ['基础', '基础版', '基础形态', '普通', '普通版', '标准', '标准版'];
const DELUXE_TERMS = ['豪华'];
const OTHER_TERMS = ['加速', '特典', '限定', '其他形态', '其他角色', '夜战', '最终形态', '强化形态'];

function normalizeSkuText(value) {
  return String(value || '').toLowerCase().replace(/[\s·•_\-—:：/\\|()[\]【】（）]/g, '');
}

function classifySkuVersion(value) {
  const normalized = normalizeSkuText(value);
  const normalHits = NORMAL_ALIASES.filter((term) => normalized.includes(normalizeSkuText(term)));
  const deluxeHits = DELUXE_TERMS.filter((term) => normalized.includes(normalizeSkuText(term)));
  const otherHits = OTHER_TERMS.filter((term) => normalized.includes(normalizeSkuText(term)));
  const families = [normalHits.length > 0, deluxeHits.length > 0, otherHits.length > 0].filter(Boolean).length;
  if (families > 1) return { semantic: 'AMBIGUOUS_VERSION', normalHits, deluxeHits, otherHits, ruleVersion: RULE_VERSION };
  if (otherHits.length) return { semantic: 'OTHER_VERSION', normalHits, deluxeHits, otherHits, ruleVersion: RULE_VERSION };
  if (deluxeHits.length) return { semantic: 'DELUXE_VERSION', normalHits, deluxeHits, otherHits, ruleVersion: RULE_VERSION };
  if (normalHits.length) return { semantic: 'NORMAL_VERSION', normalHits, deluxeHits, otherHits, ruleVersion: RULE_VERSION };
  return { semantic: 'UNKNOWN_VERSION', normalHits, deluxeHits, otherHits, ruleVersion: RULE_VERSION };
}

function confirmedMappingMatches(targetSku, pageSku, rules = []) {
  return rules.some((rule) => rule.ruleType === 'SKU_VERSION_SEMANTIC_ALIAS'
    && rule.source === 'HUMAN_CONFIRMED'
    && normalizeSkuText(rule.confirmedMapping?.targetSku) === normalizeSkuText(targetSku)
    && normalizeSkuText(rule.confirmedMapping?.pageSku) === normalizeSkuText(pageSku));
}

function skuVersionMatches(targetSku, pageSku, rules = []) {
  if (normalizeSkuText(targetSku) === normalizeSkuText(pageSku)) return true;
  if (confirmedMappingMatches(targetSku, pageSku, rules)) return true;
  const target = classifySkuVersion(targetSku);
  const page = classifySkuVersion(pageSku);
  if (target.semantic === 'UNKNOWN_VERSION' || target.semantic === 'AMBIGUOUS_VERSION') return false;
  if (page.semantic === 'UNKNOWN_VERSION' || page.semantic === 'AMBIGUOUS_VERSION') return false;
  return target.semantic === page.semantic;
}

function targetSkuCandidates(targetSku, rules = []) {
  const result = [String(targetSku || '').trim()].filter(Boolean);
  for (const rule of rules) {
    if (rule.ruleType === 'SKU_VERSION_SEMANTIC_ALIAS' && rule.source === 'HUMAN_CONFIRMED'
      && normalizeSkuText(rule.confirmedMapping?.targetSku) === normalizeSkuText(targetSku)) {
      result.push(String(rule.confirmedMapping?.pageSku || '').trim());
    }
  }
  const semantic = classifySkuVersion(targetSku).semantic;
  if (semantic === 'NORMAL_VERSION') result.push(...NORMAL_ALIASES);
  return [...new Set(result.filter(Boolean))];
}

module.exports = {
  DELUXE_TERMS,
  NORMAL_ALIASES,
  OTHER_TERMS,
  RULE_VERSION,
  classifySkuVersion,
  normalizeSkuText,
  skuVersionMatches,
  targetSkuCandidates,
};
