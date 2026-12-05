'use strict';

const { StrictFixtureContractAdapter } = require('./fixture-contract');

class TaobaoAdapter extends StrictFixtureContractAdapter {
  constructor() {
    super('TAOBAO', {
      id: 'taobao',
      label: '淘宝',
      homeUrl: 'https://www.taobao.com/',
      browserMode: 'desktop',
      allowedHosts: ['taobao.com', 'tmall.com'],
      contractId: 'taobao-v1',
      contractVersion: 'TAOBAO_FIXTURE_CONTRACT_V1',
    });
  }

  searchUrl(keyword) {
    return `https://s.taobao.com/search?q=${encodeURIComponent(keyword)}`;
  }
}

module.exports = { TaobaoAdapter };
