'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { DouyinAdapter } = require('./douyin');

test('抖音适配器只接受抖音官方域名并声明实网未验证', () => {
  const adapter = new DouyinAdapter();
  assert.equal(adapter.platform, 'DOUYIN');
  assert.equal(adapter.contractVersion, 'DOUYIN_FIXTURE_CONTRACT_V1');
  assert.equal(adapter.fixtureOnly, true);
  assert.equal(adapter.liveSelectorVerified, false);
  assert.equal(adapter.supports('https://www.douyin.com/search/test'), true);
  assert.equal(adapter.supports('https://douyin.com.example.invalid/product/1'), false);
  assert.match(adapter.buildDetailInspectionScript(), /douyin-v1/);
});

test('抖音夹具公开价只能进入人工审核候选', () => {
  const adapter = new DouyinAdapter();
  const raw = {
    contractVersion: adapter.contractVersion, fixtureOnly: true,
    blockState: { blocked: false, reason: '' },
    productTitle: '脱敏品牌 目标商品 基础形态 全新未拆', conditionText: '全新未拆封',
    skuPanelEvidence: { panelOpen: true, structureReliable: true, singleSkuConfirmed: false },
    selectedSkuText: '基础形态', selectedSkuAvailable: true,
    priceEvidence: [{ amountMinor: 25900, scope: 'PUBLIC', kind: 'public-payable', text: '公开价' }],
    deliveryEvidence: ['现货'], purchaseActionAvailable: true,
  };
  const result = adapter.assessDetail(raw, {
    targetSku: '基础形态', conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '脱敏品牌 目标商品 全新未拆' },
  });
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
  assert.equal(result.pageDisplayedCouponPriceMinor, 25900);
  assert.equal('ingestAuthorized' in result, false);
});
