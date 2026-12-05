'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { PlatformAdapter } = require('./base');
const {
  createPlatformAdapter,
  normalizePlatform,
  registeredPlatforms,
} = require('./registry');

test('通用平台适配接口声明域名、浏览模式与证据契约', () => {
  const adapter = createPlatformAdapter('pinduoduo');
  assert.equal(adapter.platform, 'PINDUODUO');
  assert.equal(adapter.id, 'pinduoduo');
  assert.equal(adapter.label, '拼多多');
  assert.equal(adapter.browserMode, 'mobile');
  assert.equal(adapter.contractVersion, 'PINDUODUO_GATE0_V1');
  assert.equal(adapter.supports('https://mobile.yangkeduo.com/search_result.html'), true);
  assert.equal(adapter.supports('https://pinduoduo.com.example.invalid/'), false);
  assert.equal(adapter.supports('file:///tmp/fixture.html'), false);
  assert.equal(adapter.normalizeCandidate({ title: '脱敏候选' }).platform, 'PINDUODUO');
});

test('适配器注册表统一平台标识并拒绝未接入平台', () => {
  assert.equal(normalizePlatform('pinduoduo'), 'PINDUODUO');
  assert.equal(normalizePlatform('taobao'), 'TAOBAO');
  assert.equal(normalizePlatform('douyin'), 'DOUYIN');
  assert.equal(normalizePlatform('xiaohongshu'), 'XIAOHONGSHU');
  assert.deepEqual(registeredPlatforms(), ['PINDUODUO', 'TAOBAO', 'DOUYIN', 'XIAOHONGSHU']);
  assert.equal(createPlatformAdapter('taobao').contractVersion, 'TAOBAO_FIXTURE_CONTRACT_V1');
  assert.equal(createPlatformAdapter('douyin').contractVersion, 'DOUYIN_FIXTURE_CONTRACT_V1');
  assert.equal(createPlatformAdapter('xiaohongshu').contractVersion, 'XIAOHONGSHU_FIXTURE_CONTRACT_V1');
  assert.throws(() => createPlatformAdapter('jd'), /尚未接入采集适配器/);
  assert.throws(() => new PlatformAdapter('INVALID'), /不能直接实例化/);
});
