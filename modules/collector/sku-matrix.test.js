'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { planSkuMatrix, titleHasAnchor } = require('./sku-matrix');
const { assessDetail } = require('./adapters/pinduoduo');
const panel = (sizes) => ({ panelOpen: true, structureReliable: true, skuGroups: sizes.map((size, index) => ({
  groupName: `规格${index}`, options: Array.from({ length: size }, (_, i) => ({ text: `选项${i}`, selected: i === 0 })),
})) });
for (const sizes of [[1], [3], [1, 1], [1, 3], [3, 1], [2, 3]]) {
  test(`真实规格矩阵 ${sizes.join('×')} 完整枚举且不跨栏去重`, () => {
    const result = planSkuMatrix(panel(sizes));
    const count = sizes.reduce((a, b) => a * b, 1);
    assert.equal(result.mode, count === 1 ? 'SINGLE' : 'MULTIPLE');
    assert.equal(result.combinations.length, count);
    assert.equal(new Set(result.combinations.map(JSON.stringify)).size, count);
    assert.equal(result.combinations[0].length, sizes.length);
  });
}
test('禁用隐藏装饰重复均不计为真实多规格', () => {
  const input = panel([1, 1]);
  input.skuGroups[0].options.push({ text: '选项0' }, { text: '缺货', disabled: true }, { text: '隐藏', hidden: true },
    { text: '说明', decorative: true }, { text: '不可选', selectable: false });
  assert.equal(planSkuMatrix(input).mode, 'SINGLE');
});
test('空栏未加载和结构不明都不得猜价格', () => {
  for (const input of [panel([0]), panel([1, 0]), { ...panel([1]), loading: true }, { ...panel([1]), structureReliable: false }]) {
    assert.equal(planSkuMatrix(input).mode, 'UNKNOWN');
    assert.deepEqual(planSkuMatrix(input).combinations, []);
  }
});
test('标题规范化支持全角和大小写但不把数字或英文子串当身份', () => {
  assert.equal(titleHasAnchor('品牌 ＡＢＣ－１２ 全新', 'abc12'), true);
  assert.equal(titleHasAnchor('BANDAI SHF 全新', 'bandai'), true);
  assert.equal(titleHasAnchor('品牌ABC123全新', 'abc12'), false);
  assert.equal(titleHasAnchor('XABC模型', 'ABC'), false);
  assert.equal(titleHasAnchor('假面骑仕模型', '假面骑士'), false);
  assert.equal(titleHasAnchor('任意标题', ''), false);
});
test('单规格必须核对详情品牌和商品名，失败不返回推测价格', () => {
  const skuPanelEvidence = panel([1, 1]);
  const raw = { skuPanelEvidence, matrixSelection: planSkuMatrix(skuPanelEvidence).combinations[0],
    productTitle: '品牌商品全新', selectedPanelText: '拼单价 ¥123', targetContext: '全新现货', actionTexts: [], couponSnippets: [] };
  const identity = { brand: '品牌', coreProductName: '商品', searchIdentity: { status: 'IDENTITY_CANDIDATE' } };
  assert.equal(assessDetail(raw, identity).pageDisplayedCouponPriceMinor, 12300);
  assert.equal(assessDetail({ ...raw, productTitle: '另一个品牌别的货' }, identity).pageDisplayedCouponPriceMinor, null);
  assert.equal(assessDetail({ ...raw, blockState: { blocked: true, reason: '验证码' } }, identity).pageDisplayedCouponPriceMinor, null);
});
