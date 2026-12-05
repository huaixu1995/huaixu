'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { calculateViewLayout, nextZoomScale } = require('./view-layout');

test('最小窗口中采集审核占主工作区且保留左侧导航', () => {
  const layout = calculateViewLayout(1050, 680, { collectorOpen: true, marketOpen: false });
  assert.equal(layout.collector.visible, true);
  assert.equal(layout.collector.x, 220);
  assert.equal(layout.collector.width, 830);
  assert.equal(layout.market.visible, false);
  assert.equal(layout.research.x, 0);
  assert.equal(layout.research.width, 1050);
  assert.equal(layout.menu.width, 220);
  assert.equal(layout.menu.x + layout.menu.width, layout.collector.x);
  assert.equal(layout.collector.x + layout.collector.width, 1050);
  assert.ok(layout.collector.height >= 632);
});

test('电商网页展开后左导航固定且商城只覆盖中央主区', () => {
  const open = calculateViewLayout(1500, 920, { collectorOpen: true, marketOpen: true });
  const closed = calculateViewLayout(1500, 920, { collectorOpen: true, marketOpen: false });
  assert.equal(open.market.visible, true);
  assert.equal(open.research.x, 0);
  assert.equal(open.research.width, 1500);
  assert.equal(open.menu.x, 0);
  assert.equal(open.menu.width, 248);
  assert.equal(open.market.x, open.menu.width);
  assert.equal(open.market.width, 1500 - open.menu.width);
  assert.equal(open.collector.x, open.menu.width);
  assert.equal(open.collector.width, open.market.width);
  assert.equal(open.menu.x + open.menu.width, open.collector.x);
  assert.equal(open.collector.x + open.collector.width, 1500);
  assert.equal(open.market.x + open.market.width, 1500);
  assert.equal(closed.market.visible, false);
  assert.equal(closed.research.x, 0);
  assert.equal(closed.research.width, 1500);
  assert.equal(closed.collector.x, closed.menu.width);
});

test('商品记录模式在市场开关时都不发生视图覆盖', () => {
  const closed = calculateViewLayout(1500, 920, { collectorOpen: false, marketOpen: false });
  const open = calculateViewLayout(1500, 920, { collectorOpen: false, marketOpen: true });
  assert.equal(closed.collector.visible, false);
  assert.equal(closed.research.x, 0);
  assert.equal(closed.research.width, 1500);
  assert.equal(open.collector.visible, false);
  assert.equal(open.research.x, 0);
  assert.equal(open.market.x, open.menu.width);
  assert.equal(open.market.x + open.market.width, 1500);
});

test('1050窗口四种市场和审核组合都保留响应式菜单且互不覆盖', () => {
  for (const marketOpen of [false, true]) {
    for (const collectorOpen of [false, true]) {
      const layout = calculateViewLayout(1050, 680, { collectorOpen, marketOpen, menuWidth: 248 });
      assert.equal(layout.research.x + layout.research.width, 1050);
      assert.equal(layout.research.x, 0);
      assert.equal(layout.menu.x, 0);
      assert.equal(layout.menu.width, 220);
      assert.equal(layout.menu.x + layout.menu.width, layout.collector.x);
      assert.equal(layout.collector.width, 1050 - layout.menu.width);
      assert.equal(layout.collector.x + layout.collector.width, 1050);
      assert.equal(layout.collector.visible, collectorOpen);
      assert.equal(layout.market.visible, marketOpen);
      assert.equal(layout.market.x, layout.menu.width);
      assert.equal(layout.market.width, 1050 - layout.menu.width);
      assert.equal(layout.market.x + layout.market.width, 1050);
    }
  }
});

test('网页缩小放大恢复比例保留边界行为', () => {
  assert.equal(nextZoomScale(1, 'out'), 0.9);
  assert.equal(nextZoomScale(0.5, 'out'), 0.5);
  assert.equal(nextZoomScale(1.9, 'in'), 2);
  assert.equal(nextZoomScale(2, 'in'), 2);
  assert.equal(nextZoomScale(1.4, 'reset'), 1);
});
