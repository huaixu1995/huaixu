'use strict';

// 只做规范化，不纠错、不做相似度推断；英文数字锚点必须有边界。
function normalizeTitle(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/[\s·•_\-—:：/\\|()[\]【】（）]/g, '');
}

function titleHasAnchor(title, anchor) {
  const text = String(title || '').normalize('NFKC').toLowerCase().replace(/[·•_\-—:：/\\|()[\]【】（）]/g, ' ');
  const key = normalizeTitle(anchor);
  if (!key) return false;
  const pattern = [...key].map((character) => character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
  return new RegExp(`${/[a-z0-9]/.test(key[0]) ? '(?<![a-z0-9])' : ''}${pattern}${/[a-z0-9]/.test(key.at(-1)) ? '(?![a-z0-9])' : ''}`).test(text);
}

function planSkuMatrix(panel = {}) {
  const fail = (reason) => ({ mode: 'UNKNOWN', groups: [], combinations: [], reason });
  if (!panel.panelOpen || !panel.structureReliable || panel.loading) return fail('规格面板未完整加载或结构不明确');
  const groups = (panel.skuGroups || []).map((group, index) => {
    const seen = new Set();
    const options = (group.options || []).filter((option) => {
      if (option.disabled || option.soldOut || option.hidden || option.decorative || option.selectable === false) return false;
      const key = normalizeTitle(option.text);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { ...group, groupIndex: index, options };
  });
  if (!groups.length || groups.some((group) => !group.options.length)) return fail('至少一栏没有真实可选规格，不能核价');
  const count = groups.reduce((total, group) => total * group.options.length, 1);
  if (count > 100) return fail('规格组合超过本轮安全检查上限，需人工处理');
  const combinations = groups.reduce((rows, group) => rows.flatMap((row) => group.options.map((option) => [
    ...row, { groupIndex: group.groupIndex, groupName: group.groupName, text: option.text },
  ])), [[]]);
  return { mode: count === 1 ? 'SINGLE' : 'MULTIPLE', groups, combinations, reason: '' };
}

module.exports = { normalizeTitle, titleHasAnchor, planSkuMatrix };
