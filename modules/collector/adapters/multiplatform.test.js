'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createPlatformAdapter, registeredPlatforms } = require('./registry');

test('四个平台适配器的身份、契约和首页互不复用', () => {
  const adapters = registeredPlatforms().map((platform) => createPlatformAdapter(platform));
  assert.equal(new Set(adapters.map((adapter) => adapter.platform)).size, 4);
  assert.equal(new Set(adapters.map((adapter) => adapter.id)).size, 4);
  assert.equal(new Set(adapters.map((adapter) => adapter.contractVersion)).size, 4);
  assert.equal(new Set(adapters.map((adapter) => adapter.homeUrl)).size, 4);
});

test('每个平台只接受自己的官方域名且夹具平台不冒充实网已验证', () => {
  const urls = {
    PINDUODUO: 'https://mobile.yangkeduo.com/goods.html?goods_id=1',
    TAOBAO: 'https://item.taobao.com/item.htm?id=1',
    DOUYIN: 'https://www.douyin.com/product/1',
    XIAOHONGSHU: 'https://www.xiaohongshu.com/explore/item/1',
  };
  for (const platform of registeredPlatforms()) {
    const adapter = createPlatformAdapter(platform);
    assert.equal(adapter.supports(urls[platform]), true, `${platform} 应接受自己的官方域名`);
    for (const [otherPlatform, url] of Object.entries(urls)) {
      if (otherPlatform !== platform) assert.equal(adapter.supports(url), false, `${platform} 不得接受 ${otherPlatform} 地址`);
    }
    if (platform !== 'PINDUODUO') {
      assert.equal(adapter.fixtureOnly, true);
      assert.equal(adapter.liveSelectorVerified, false);
    }
  }
});
