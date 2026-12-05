'use strict';

const { StrictFixtureContractAdapter } = require('./fixture-contract');

class DouyinAdapter extends StrictFixtureContractAdapter {
  constructor() {
    super('DOUYIN', {
      id: 'douyin',
      label: '抖音',
      homeUrl: 'https://www.douyin.com/search/',
      browserMode: 'desktop',
      allowedHosts: ['douyin.com'],
      contractId: 'douyin-v1',
      contractVersion: 'DOUYIN_FIXTURE_CONTRACT_V1',
    });
  }

  searchUrl(keyword) {
    return `https://www.douyin.com/search/${encodeURIComponent(keyword)}`;
  }
}

module.exports = { DouyinAdapter };
