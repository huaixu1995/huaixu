'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { XiaohongshuAdapter } = require('./xiaohongshu');

test('小红书适配器只接受小红书官方域名并声明实网未验证', () => {
  const adapter = new XiaohongshuAdapter();
  assert.equal(adapter.platform, 'XIAOHONGSHU');
  assert.equal(adapter.contractVersion, 'XIAOHONGSHU_FIXTURE_CONTRACT_V1');
  assert.equal(adapter.fixtureOnly, true);
  assert.equal(adapter.liveSelectorVerified, false);
  assert.equal(adapter.supports('https://www.xiaohongshu.com/explore/item/1'), true);
  assert.equal(adapter.supports('https://xiaohongshu.com.example.invalid/item/1'), false);
  assert.match(adapter.buildSearchInspectionScript('脱敏商品'), /xiaohongshu-v1/);
});

test('小红书夹具公开价只能进入人工审核候选', () => {
  const adapter = new XiaohongshuAdapter();
  const raw = {
    contractVersion: adapter.contractVersion, fixtureOnly: true,
    blockState: { blocked: false, reason: '' },
    productTitle: '脱敏品牌 目标商品 基础形态 全新未拆', conditionText: '全新未拆封',
    skuPanelEvidence: { panelOpen: true, structureReliable: true, singleSkuConfirmed: false },
    selectedSkuText: '基础形态', selectedSkuAvailable: true,
    priceEvidence: [{ amountMinor: 24900, scope: 'PUBLIC', kind: 'public-payable', text: '公开价' }],
    deliveryEvidence: ['现货'], purchaseActionAvailable: true,
  };
  const result = adapter.assessDetail(raw, {
    targetSku: '基础形态', conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '脱敏品牌 目标商品 全新未拆' },
  });
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
  assert.equal(result.pageDisplayedCouponPriceMinor, 24900);
  assert.equal('ingestAuthorized' in result, false);
});
