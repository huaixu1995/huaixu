'use strict';

const { PinduoduoAdapter } = require('./pinduoduo');
const { TaobaoAdapter } = require('./taobao');
const { DouyinAdapter } = require('./douyin');
const { XiaohongshuAdapter } = require('./xiaohongshu');

const PLATFORM_ALIASES = Object.freeze({
  PINDUODUO: 'PINDUODUO',
  pinduoduo: 'PINDUODUO',
  TAOBAO: 'TAOBAO',
  taobao: 'TAOBAO',
  DOUYIN: 'DOUYIN',
  douyin: 'DOUYIN',
  XIAOHONGSHU: 'XIAOHONGSHU',
  xiaohongshu: 'XIAOHONGSHU',
});

const ADAPTER_FACTORIES = new Map([
  ['PINDUODUO', () => new PinduoduoAdapter()],
  ['TAOBAO', () => new TaobaoAdapter()],
  ['DOUYIN', () => new DouyinAdapter()],
  ['XIAOHONGSHU', () => new XiaohongshuAdapter()],
]);

function normalizePlatform(value, fallback = 'PINDUODUO') {
  const raw = String(value || fallback).trim();
  return PLATFORM_ALIASES[raw] || PLATFORM_ALIASES[raw.toUpperCase()] || raw.toUpperCase();
}

function createPlatformAdapter(value) {
  const platform = normalizePlatform(value);
  const factory = ADAPTER_FACTORIES.get(platform);
  if (!factory) throw new Error(`平台 ${platform} 尚未接入采集适配器`);
  return factory();
}

function registeredPlatforms() {
  return [...ADAPTER_FACTORIES.keys()];
}

module.exports = {
  PLATFORM_ALIASES,
  normalizePlatform,
  createPlatformAdapter,
  registeredPlatforms,
};
