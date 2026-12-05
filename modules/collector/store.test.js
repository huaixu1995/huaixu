'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CollectorStore } = require('./store');

function descriptor(text) {
  return { selector: '#field', tagName: 'div', text, attributes: {}, contextText: text };
}

function makeStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xunpin-collector-test-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    if (resolved.startsWith(path.resolve(os.tmpdir()))) fs.rmSync(resolved, { recursive: true, force: true });
  });
  return new CollectorStore(directory);
}

test('检查频率和正常价格范围均为任务参数', (t) => {
  const store = makeStore(t);
  const task = store.saveTask({
    productName: '测试商品',
    platform: 'pinduoduo',
    url: 'https://mobile.yangkeduo.com/goods.html?goods_id=1',
    targetSku: '标准版',
    singleSku: true,
    intervalHours: 36,
    optionalPriceRange: { minCents: null, maxCents: null },
    descriptors: {
      productName: descriptor('测试商品'),
      sku: descriptor('标准版'),
      price: descriptor('¥699'),
    },
  });
  assert.equal(task.intervalHours, 36);
  assert.equal(task.singleSku, true);
  assert.equal(task.optionalPriceRange.minCents, null);
  assert.equal(task.optionalPriceRange.maxCents, null);
});

test('人工确认会沉淀商品级规则版本', (t) => {
  const store = makeStore(t);
  const task = store.saveTask({
    productName: '测试商品', platform: 'pinduoduo',
    url: 'https://mobile.yangkeduo.com/goods.html?goods_id=2', targetSku: '标准版',
    descriptors: { productName: descriptor('测试商品'), sku: descriptor('标准版'), price: descriptor('¥699') },
  });
  store.learnFromConfirmation(task.id, {
    scope: 'product', type: 'approved-price-context', contextSignature: '标准版699',
  }, '人工确认');
  const snapshot = store.snapshot();
  assert.equal(snapshot.tasks[0].learnedRules.length, 1);
  assert.equal(snapshot.ruleRevisions.some((item) => item.scope === 'product'), true);
});

test('待确认结果不会自动进入价格历史', (t) => {
  const store = makeStore(t);
  store.addPending({ taskId: 'task_1', productName: '测试商品', status: 'pending' });
  const snapshot = store.snapshot();
  assert.equal(snapshot.pending.length, 1);
  assert.equal(snapshot.observations.length, 0);
});
