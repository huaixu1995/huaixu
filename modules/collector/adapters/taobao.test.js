'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { TaobaoAdapter } = require('./taobao');

function eligibleRaw() {
  return {
    contractVersion: 'TAOBAO_FIXTURE_CONTRACT_V1',
    fixtureOnly: true,
    blockState: { blocked: false, reason: '' },
    productTitle: '怪人模型 555 基础形态 全新未拆',
    conditionText: '全新未拆封',
    skuPanelEvidence: { panelOpen: true, structureReliable: true, singleSkuConfirmed: false },
    selectedSkuText: '基础形态',
    selectedSkuAvailable: true,
    priceEvidence: [{ amountMinor: 26800, scope: 'PUBLIC', kind: 'public-payable', text: '公开价 ¥268' }],
    deliveryEvidence: ['现货'],
    purchaseActionAvailable: true,
  };
}

const identity = {
  targetSku: '基础形态',
  conditionExpectation: 'NEW_UNOPENED',
  searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '怪人模型 555 基础形态' },
};

test('淘宝适配器只接受官方域名并明确声明夹具契约', () => {
  const adapter = new TaobaoAdapter();
  assert.equal(adapter.platform, 'TAOBAO');
  assert.equal(adapter.browserMode, 'desktop');
  assert.equal(adapter.fixtureOnly, true);
  assert.equal(adapter.liveSelectorVerified, false);
  assert.equal(adapter.supports('https://s.taobao.com/search?q=test'), true);
  assert.equal(adapter.supports('https://item.taobao.com/item.htm?id=123'), true);
  assert.equal(adapter.supports('https://taobao.com.example.invalid/item.htm?id=123'), false);
  assert.match(adapter.buildSearchInspectionScript('脱敏商品'), /data-daogou-contract/);
  assert.match(adapter.buildSearchInspectionScript('脱敏商品'), /TAOBAO_FIXTURE_CONTRACT_V1/);
});

test('淘宝隔离契约可形成待人工审核候选但绝不形成正式入库授权', () => {
  const adapter = new TaobaoAdapter();
  const result = adapter.assessDetail(eligibleRaw(), identity);
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
  assert.equal(result.pageDisplayedCouponPriceMinor, 26800);
  assert.equal(result.liveSelectorVerified, false);
  assert.equal('ingestAuthorized' in result, false);
});

test('淘宝账号价、缺少契约或SKU不一致都会安全停在人工复核', () => {
  const adapter = new TaobaoAdapter();
  const accountPrice = eligibleRaw();
  accountPrice.priceEvidence.push({ amountMinor: 25800, scope: 'ACCOUNT', kind: 'account-only', text: '账号价' });
  assert.equal(adapter.assessDetail(accountPrice, identity).candidateStatus, 'NEEDS_REVIEW');
  assert.match(adapter.assessDetail(accountPrice, identity).unresolvedReason, /账号专享/);
  const missingContract = eligibleRaw();
  missingContract.fixtureOnly = false;
  assert.equal(adapter.assessDetail(missingContract, identity).priceStatus, 'UNRESOLVED');
  const wrongSku = eligibleRaw();
  wrongSku.selectedSkuText = '加速形态';
  assert.equal(adapter.assessDetail(wrongSku, identity).candidateStatus, 'NEEDS_REVIEW');
});

test('淘宝候选地址只保留官方商品详情页', () => {
  const adapter = new TaobaoAdapter();
  const search = adapter.searchUrl('脱敏商品');
  assert.match(adapter.sanitizeCandidateUrl('https://item.taobao.com/item.htm?id=123', search), /^https:\/\/item\.taobao\.com/);
  assert.equal(adapter.sanitizeCandidateUrl(search, search), '');
  assert.equal(adapter.sanitizeCandidateUrl('https://evil.example/item?id=123', search), '');
});
