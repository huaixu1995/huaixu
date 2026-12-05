'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { assessExtraction } = require('./evaluator');

function rule(overrides = {}) {
  return {
    productName: 'INART Batman 1/6',
    targetSku: '标准版',
    singleSku: true,
    exclusions: [],
    optionalPriceRange: { minCents: null, maxCents: null },
    learnedRules: [],
    ...overrides,
  };
}

function extraction(prices, overrides = {}) {
  return {
    verificationRequired: false,
    fields: {
      productName: { found: true, text: 'INART Batman 1/6 收藏手办' },
      sku: { found: true, text: '标准版' },
      price: { found: true, text: '¥699' },
    },
    priceCandidates: prices,
    ...overrides,
  };
}

test('明确的人工点选单价可以自动确认', () => {
  const result = assessExtraction(rule(), extraction([
    { amountCents: 69900, raw: '¥699', source: 'selected', context: '标准版 ¥699' },
  ]));
  assert.equal(result.status, 'auto');
  assert.equal(result.priceCents, 69900);
});

test('定金候选不得自动写入', () => {
  const result = assessExtraction(rule(), extraction([
    { amountCents: 9900, raw: '¥99', source: 'selected', context: '标准版 定金 ¥99' },
  ]));
  assert.equal(result.status, 'pending');
  assert.equal(result.priceCents, null);
});

test('点选区域存在多个价格时必须人工确认', () => {
  const result = assessExtraction(rule(), extraction([
    { amountCents: 9900, raw: '¥99', source: 'selected', context: '¥99 - ¥699' },
    { amountCents: 69900, raw: '¥699', source: 'selected', context: '¥99 - ¥699' },
  ]));
  assert.equal(result.status, 'pending');
  assert.match(result.blockers.join(''), /多个不同价格/);
});

test('SKU不匹配时必须人工确认', () => {
  const result = assessExtraction(rule(), extraction([
    { amountCents: 69900, raw: '¥699', source: 'selected', context: '豪华版 ¥699' },
  ], { fields: {
    productName: { found: true, text: 'INART Batman 1/6 收藏手办' },
    sku: { found: true, text: '豪华版' },
    price: { found: true, text: '¥699' },
  } }));
  assert.equal(result.status, 'pending');
});

test('异常涨跌必须人工确认', () => {
  const result = assessExtraction(rule(), extraction([
    { amountCents: 30000, raw: '¥300', source: 'selected', context: '标准版 ¥300' },
  ]), { priceCents: 69900 });
  assert.equal(result.status, 'pending');
  assert.match(result.blockers.join(''), /相对上次/);
});

test('正常价格范围是可选项', () => {
  const withoutRange = assessExtraction(rule(), extraction([
    { amountCents: 69900, raw: '¥699', source: 'selected', context: '标准版 ¥699' },
  ]));
  assert.equal(withoutRange.status, 'auto');
  const withRange = assessExtraction(rule({ optionalPriceRange: { minCents: 70000, maxCents: 90000 } }), extraction([
    { amountCents: 69900, raw: '¥699', source: 'selected', context: '标准版 ¥699' },
  ]));
  assert.equal(withRange.status, 'pending');
});

test('多SKU页面必须确认目标SKU处于选中状态', () => {
  const pending = assessExtraction(rule({ singleSku: false }), extraction([
    { amountCents: 69900, raw: '¥699', source: 'selected', context: '标准版 ¥699' },
  ]));
  assert.equal(pending.status, 'pending');
  const clear = assessExtraction(rule({ singleSku: false }), extraction([
    { amountCents: 69900, raw: '¥699', source: 'selected', context: '标准版 ¥699' },
  ], { fields: {
    productName: { found: true, text: 'INART Batman 1/6 收藏手办' },
    sku: { found: true, text: '标准版', selectionActive: true },
    price: { found: true, text: '¥699' },
  } }));
  assert.equal(clear.status, 'auto');
});
