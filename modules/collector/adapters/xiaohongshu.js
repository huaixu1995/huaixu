'use strict';

const { StrictFixtureContractAdapter } = require('./fixture-contract');

class XiaohongshuAdapter extends StrictFixtureContractAdapter {
  constructor() {
    super('XIAOHONGSHU', {
      id: 'xiaohongshu',
      label: '小红书',
      homeUrl: 'https://www.xiaohongshu.com/explore',
      browserMode: 'desktop',
      allowedHosts: ['xiaohongshu.com'],
      contractId: 'xiaohongshu-v1',
      contractVersion: 'XIAOHONGSHU_FIXTURE_CONTRACT_V1',
    });
  }

  searchUrl(keyword) {
    return `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(keyword)}`;
  }
}

module.exports = { XiaohongshuAdapter };
