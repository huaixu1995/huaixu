'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { Gate0Controller } = require('./gate0-controller');
const { Gate0Store } = require('./gate0-store');
const {
  assessDetail,
  assessCandidateEntry,
  assessSearchCandidate,
  classifyStock,
  dedupeCandidates,
  findRelocatedCandidate,
  sanitizeCandidateUrl,
  selectTopKCandidates,
  selectCandidatePool,
} = require('./adapters/pinduoduo');
const {
  classifySkuVersion,
  skuVersionMatches,
  targetSkuCandidates,
} = require('./sku-version-semantics');

function temporaryDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xunpin-gate0-test-'));
}

function startRun(store) {
  return store.startRun({ keyword: '测试商品', productName: '测试商品标准版', targetSku: '标准版' });
}

test('定时到点与重开补采都只进入唯一串行队列', () => {
  const automaticDirectory = temporaryDirectory();
  const automatic = new Gate0Controller({
    dataDir: automaticDirectory, openedAt: '2026-09-01T00:00:00.000Z',
    getMarketView: () => null, navigate: async () => {}, onStateChanged: () => {},
  });
  const task = automatic.saveMonitorTask({
    brandOrStudio: '脱敏品牌', productKeyword: '自动周期商品', standardProductName: '自动周期商品',
  });
  automatic.taskStore.configureIntervalSchedule(task.id, { enabled: true, intervalDays: 1 }, '2026-09-01T00:00:00.000Z');
  const first = automatic.enqueueDueMonitorTasks('2026-09-02T00:00:01.000Z');
  assert.deepEqual(first.dueTaskIds, [task.id]);
  assert.equal(first.added.length, 1);
  assert.equal(first.added[0].requestedBy, 'SCHEDULED');
  const repeated = automatic.enqueueDueMonitorTasks('2026-09-02T00:00:02.000Z');
  assert.equal(repeated.dueTaskIds.length, 0);
  assert.equal(automatic.queueStore.snapshot().items.length, 1);

  const makeupDirectory = temporaryDirectory();
  const beforeClose = new Gate0Controller({
    dataDir: makeupDirectory, openedAt: '2026-09-01T00:00:00.000Z',
    getMarketView: () => null, navigate: async () => {}, onStateChanged: () => {},
  });
  const makeupTask = beforeClose.saveMonitorTask({
    brandOrStudio: '脱敏品牌', productKeyword: '补采周期商品', standardProductName: '补采周期商品',
  });
  beforeClose.taskStore.configureIntervalSchedule(makeupTask.id, { enabled: true, intervalDays: 1 }, '2026-09-01T00:00:00.000Z');
  const reopened = new Gate0Controller({
    dataDir: makeupDirectory, openedAt: '2026-09-02T01:00:00.000Z',
    getMarketView: () => null, navigate: async () => {}, onStateChanged: () => {},
  });
  assert.equal(reopened.taskStore.snapshot().tasks[0].intervalSchedule.overdue, true);
  assert.equal(reopened.queueStore.snapshot().items.length, 0);
  const makeup = reopened.enqueueOverdueMakeup(makeupTask.id, '2026-09-02T02:00:00.000Z');
  assert.equal(makeup.added.length, 1);
  assert.equal(makeup.added[0].requestedBy, 'MAKEUP');
  assert.equal(reopened.taskStore.snapshot().tasks[0].intervalSchedule.overdue, false);
  assert.throws(() => reopened.enqueueOverdueMakeup(makeupTask.id), /没有等待补采/);
  assert.equal(reopened.queueStore.snapshot().items.length, 1);
});

function validRaw(overrides = {}) {
  return {
    identitySignals: {
      productName: { matched: true }, brand: { matched: true }, model: { matched: true },
    },
    targetSkuFound: true,
    targetSkuSelected: true,
    targetContext: '测试商品 标准版 立即购买 预计发货48小时',
    actionTexts: ['立即购买'],
    purchaseActionAvailable: true,
    localizedExclusionSignals: [],
    pageText: '¥123 发起拼单',
    localizedPriceCandidates: [{ amountMinor: 12300, raw: '¥123', context: '券后¥123', preferred: true }],
    couponSnippets: ['店铺券10元'],
    deliveryEvidence: ['预计发货'],
    skuPanelEvidence: {
      panelOpen: true,
      panelFingerprint: { tag: 'DIV', role: 'dialog' },
      skuGroups: [{ groupName: '版本', options: [{ text: '标准版', selected: true, disabled: false }] }],
      skuOptions: [{ text: '标准版', selected: true, disabled: false }],
      singleSkuConfirmed: true,
      structureReliable: true,
      unresolvedReason: '',
    },
    ...overrides,
  };
}

function panelEvidence(options, overrides = {}) {
  return {
    panelOpen: true,
    panelFingerprint: { tag: 'DIV', role: 'dialog' },
    skuGroups: [{ groupName: '版本', options }],
    skuOptions: options,
    singleSkuConfirmed: options.length === 1,
    structureReliable: true,
    unresolvedReason: '',
    ...overrides,
  };
}

const identity = {
  productName: '测试商品标准版', brand: '', model: '', targetSku: '标准版',
  hasReferenceImage: false, referenceImageConfirmed: false,
  searchIdentity: { status: 'IDENTITY_CANDIDATE' },
};

test('多屏候选按链接去重合并并记录首次和最后屏数', () => {
  const store = new Gate0Store(temporaryDirectory());
  startRun(store);
  store.mergeCandidates([
    { url: 'https://mobile.yangkeduo.com/goods.html?goods_id=1', title: '商品1', cardDisplayPriceMinor: 2000 },
  ], 1);
  store.mergeCandidates([
    { url: 'https://mobile.yangkeduo.com/goods.html?goods_id=1', title: '商品1更新', cardDisplayPriceMinor: 1900 },
    { url: 'https://mobile.yangkeduo.com/goods.html?goods_id=2', title: '商品2', cardDisplayPriceMinor: 2500 },
  ], 2);
  const run = store.getActiveRun();
  assert.equal(run.candidates.length, 2);
  const first = run.candidates.find((item) => item.url.includes('goods_id=1'));
  assert.equal(first.firstSeenScreen, 1);
  assert.equal(first.lastSeenScreen, 2);
  assert.equal(first.seenCount, 2);
  assert.equal(first.cardDisplayPriceMinor, 1900);
});

test('候选可以由candidateId受控打开而不是复制固定链接', async () => {
  const directory = temporaryDirectory();
  let currentUrl = 'https://mobile.yangkeduo.com/search_result.html?search_key=test&sort_type=price&price_index=-1';
  let navigationCount = 0;
  const view = {
    webContents: {
      isDestroyed: () => false,
      getURL: () => currentUrl,
      getTitle: () => '测试详情',
      capturePage: async () => ({ toPNG: () => Buffer.from('png') }),
      executeJavaScript: async (script) => {
        if (script.includes('readyState: document.readyState')) {
          return { readyState: 'complete', href: currentUrl, title: '测试详情', height: 1200, textLength: 500 };
        }
        if (script.includes('pageType')) {
          return {
            pageUrl: currentUrl,
            candidates: [{
              url: '', platformCandidateKey: 'goods-8', domProbeId: 'probe-8',
              title: '候选', cardDisplayPriceMinor: 8800,
            }],
            sortEvidence: {
              ascendingPairRatio: 1,
              urlSortState: { sortType: 'price', priceIndex: '-1' },
            },
            blockState: { blocked: false, reason: '' },
          };
        }
        if (script.includes('productActionTexts')) {
          return currentUrl.includes('goods.html')
            ? { searchGridVisible: false, sortVisible: false, productActionTexts: ['立即购买'], utilityActions: ['收藏', '客服'], largeMedia: [{}], overlayLayers: [] }
            : { searchGridVisible: true, sortVisible: true, productActionTexts: [], utilityActions: [], largeMedia: [], overlayLayers: [] };
        }
        currentUrl = 'https://mobile.yangkeduo.com/goods.html?goods_id=8&refer_page_name=search_result&uin=private';
        return { clicked: true };
      },
    },
  };
  const controller = new Gate0Controller({
    dataDir: directory,
    getMarketView: () => view,
    navigate: async (url) => { navigationCount += 1; currentUrl = url; },
  });
  startRun(controller.store);
  controller.store.setSortState('VERIFIED', {}, currentUrl);
  controller.store.mergeCandidates([
    { url: '', platformCandidateKey: 'goods-8', domProbeId: 'probe-8', title: '候选', cardDisplayPriceMinor: 8800 },
  ], 1);
  const candidate = controller.store.getActiveRun().candidates[0];
  const opened = await controller.openCandidate(candidate.id);
  assert.equal(opened.result.candidateId, candidate.id);
  assert.match(opened.result.currentUrl, /goods_id=8/);
  assert.equal(opened.result.candidateUrl, 'https://mobile.yangkeduo.com/goods.html?goods_id=8');
  assert.equal(controller.store.getCandidate(candidate.id).url, 'https://mobile.yangkeduo.com/goods.html?goods_id=8');
  assert.equal(controller.store.getCandidate(candidate.id).goodsId, '8');
  assert.equal(controller.store.getActiveRun().activeCandidateId, candidate.id);
  assert.equal(navigationCount, 0, '当前排序DOM已有候选时不应重新导航或深度扫描');
});

test('页面稳定检查不可用时安全停止而不是继续猜测', async () => {
  const controller = new Gate0Controller({
    dataDir: temporaryDirectory(),
    getMarketView: () => ({
      webContents: {
        executeJavaScript: async () => { throw new Error('页面已关闭'); },
      },
    }),
    navigate: async () => {},
  });
  await assert.rejects(
    controller.waitForPageStability('详情页', 0),
    /详情页稳定检查不可用，已安全停止/,
  );
});

test('已验证价格升序地址与原始搜索地址分开保存', () => {
  const store = new Gate0Store(temporaryDirectory());
  startRun(store);
  const original = 'https://mobile.yangkeduo.com/search_result.html?search_key=test';
  const sorted = `${original}&sort_type=price&price_index=-1&list_id=stable`;
  store.setSearchProbe({ blockState: { blocked: false } }, original);
  store.setSortState('VERIFIED', { verified: true }, sorted);
  const run = store.getActiveRun();
  assert.equal(run.searchUrl, original);
  assert.equal(run.sortedSearchUrl, sorted);
});

test('URL未变但搜索网格进入商品overlay时判定打开成功', () => {
  const url = 'https://mobile.yangkeduo.com/search_result.html?search_key=test';
  const result = assessCandidateEntry(
    { searchGridVisible: true, sortVisible: true, productActionTexts: [], utilityActions: [], largeMedia: [], overlayLayers: [] },
    {
      searchGridVisible: false, sortVisible: false, productActionTexts: ['马上卖完 发起拼单'],
      utilityActions: ['更多', '收藏', '客服'], largeMedia: [{ rect: { width: 800, height: 600 } }], overlayLayers: [{}],
    },
    url, url,
  );
  assert.equal(result.opened, true);
  assert.equal(result.entryMode, 'IN_PAGE_OVERLAY');
});

test('URL未变且仍为搜索网格时判定打开失败', () => {
  const url = 'https://mobile.yangkeduo.com/search_result.html?search_key=test';
  const grid = { searchGridVisible: true, sortVisible: true, productActionTexts: [], utilityActions: [], largeMedia: [], overlayLayers: [] };
  const result = assessCandidateEntry(grid, grid, url, url);
  assert.equal(result.opened, false);
  assert.equal(result.entryMode, 'NONE');
});

test('商品详情URL带搜索来源参数时仍按详情页判定', () => {
  const beforeUrl = 'https://mobile.yangkeduo.com/search_result.html?search_key=test';
  const afterUrl = 'https://mobile.yangkeduo.com/goods.html?goods_id=123456789012&refer_page_name=search_result';
  const result = assessCandidateEntry(
    { searchGridVisible: true, sortVisible: true },
    { searchGridVisible: false, sortVisible: false, productActionTexts: ['去拼单'], utilityActions: ['收藏', '客服', '更多'] },
    beforeUrl,
    afterUrl,
  );
  assert.equal(result.opened, true);
  assert.equal(result.entryMode, 'URL_DETAIL');
});

test('只有在App打开浮层不能算商品overlay', () => {
  const url = 'https://mobile.yangkeduo.com/search_result.html?search_key=test';
  const result = assessCandidateEntry(
    { searchGridVisible: true, sortVisible: true },
    {
      searchGridVisible: false, sortVisible: false, productActionTexts: [], appOpenActionTexts: ['在App打开'],
      utilityActions: ['收藏', '客服'], largeMedia: [{}], overlayLayers: [{}],
    },
    url, url,
  );
  assert.equal(result.opened, false);
});

test('同标题同规范主图同卡片价的DOM镜像候选只占一个topK名额', () => {
  const candidates = dedupeCandidates([
    {
      title: '怪人模型555', imageUrl: 'https://img.example/item.png?imageView2/2/w/531/format/webp',
      cardDisplayPriceMinor: 29900, rect: { x: 10, y: 100, width: 380, height: 520 }, domProbeId: 'outer',
    },
    {
      title: '怪人模型555', imageUrl: 'https://img.example/item.png?imageView2/2/w/1300/format/webp',
      cardDisplayPriceMinor: 29900, rect: { x: 10, y: 420, width: 380, height: 160 }, domProbeId: 'inner',
    },
  ]);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].domProbeId, 'outer');
});

test('同一卡片懒加载切换图片后仍可稳定重定位并去重', () => {
  const target = {
    title: '怪人模型555', cardText: '怪人模型555 即将售罄 ¥299 本店已拼100件',
    imageUrl: 'https://img.example/a.jpeg?width=531', cardDisplayPriceMinor: 29900,
  };
  const rerendered = {
    title: '怪人模型555', cardText: '怪人模型555 即将售罄 ¥299 本店已拼100件',
    imageUrl: 'https://img.example/b.jpeg?width=531', cardDisplayPriceMinor: 29900, domProbeId: 'new-probe',
  };
  assert.equal(dedupeCandidates([target, rerendered]).length, 1);
  assert.equal(findRelocatedCandidate(target, [rerendered]).domProbeId, 'new-probe');
});

test('普通预计发货说明不等于预售', () => {
  assert.equal(classifyStock({
    targetContext: '预计发货48小时', actionText: '立即购买',
    purchaseActionAvailable: true, targetSkuFound: true, targetSkuSelected: true, targetSkuAvailable: true,
  }), 'IN_STOCK_CONFIRMED');
});

test('推荐区域排除词不会污染目标购买区域', () => {
  const result = assessDetail(validRaw({ pageText: '¥123 发起拼单 推荐商品：预售配件和赠品' }), identity);
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
  assert.equal(result.stockStatus, 'IN_STOCK_CONFIRMED');
});

test('只采用目标SKU附近唯一页面券后价并计入商家券', () => {
  const result = assessDetail(validRaw(), identity);
  assert.equal(result.priceStatus, 'RESOLVED');
  assert.equal(result.pageDisplayedCouponPriceMinor, 12300);
  assert.equal(result.couponEvidence[0].couponType, 'SELLER_COUPON');
  assert.equal(result.couponEvidence[0].included, true);
});

test('账号平台专属券无法拆分时必须转人工', () => {
  const result = assessDetail(validRaw({ couponSnippets: ['新客专享平台券20元'] }), identity);
  assert.equal(result.priceStatus, 'UNRESOLVED');
  assert.equal(result.candidateStatus, 'NEEDS_REVIEW');
  assert.match(result.unresolvedReason, /账号专属平台优惠/);
});

test('未提供参考图片只记录状态，不再阻断SKU候选', () => {
  const result = assessDetail(validRaw(), identity);
  assert.equal(result.identity.referenceImageStatus, 'NOT_PROVIDED');
  assert.doesNotMatch(result.blockers.join('；'), /参考图片/);
});

test('详情页稀疏但搜索标题双锚点成立时不重复要求品牌和完整名称', () => {
  const searchIdentity = assessSearchCandidate(
    { title: '怪人模型 假面骑士555 加速形态' },
    { brand: '怪人模型', coreProductName: '假面骑士555', coreNameAliases: [] },
  );
  assert.equal(searchIdentity.status, 'IDENTITY_CANDIDATE');
  const raw = validRaw({
    identitySignals: { productName: { matched: false }, brand: { matched: false }, model: { matched: false }, scale: { matched: true } },
  });
  const result = assessDetail(raw, { ...identity, searchIdentity });
  assert.equal(result.identity.searchIdentityPassed, true);
  assert.doesNotMatch(result.blockers.join('；'), /品牌|标准商品名称/);
});

test('魔契商品必须命中中文品牌锚点且英文品牌只作补充证据', () => {
  const run = {
    brand: '魔契可动',
    brandCanonicalName: '魔契可动 Demoniacal Fit',
    brandSupplementAliases: ['Demoniacal Fit'],
    coreProductName: '超四悟空',
    coreNameAliases: ['超四孙悟空'],
  };
  const chineseOnly = assessSearchCandidate(
    { title: '现货 魔契可动 狂野之力释放天性超四孙悟空' }, run,
  );
  assert.equal(chineseOnly.status, 'IDENTITY_CANDIDATE');
  assert.equal(chineseOnly.brandMatched, true);
  assert.equal(chineseOnly.aliasMatched, true);
  assert.equal(chineseOnly.brandSupplementMatched, false);
  const withEnglish = assessSearchCandidate(
    { title: '魔契可动 Demoniacal Fit 超四悟空 可动人偶' }, run,
  );
  assert.equal(withEnglish.status, 'IDENTITY_CANDIDATE');
  assert.equal(withEnglish.brandSupplementMatched, true);
  const englishOnly = assessSearchCandidate(
    { title: 'Demoniacal Fit 超四孙悟空 可动人偶' }, run,
  );
  assert.equal(englishOnly.status, 'EXCLUDED');
  assert.match(englishOnly.reason, /缺少品牌/);
  const accessoryOnly = assessSearchCandidate(
    { title: '超四悟空地台魔契可动狂野之力全新拆出地台只有地台不包含人偶' }, run,
  );
  assert.equal(accessoryOnly.status, 'EXCLUDED');
  assert.match(accessoryOnly.reason, /配件|地台|不包含/);
  assert.ok(accessoryOnly.nonProductIdentitySignal);
});

test('魔契独立监控任务运行输入保留严格搜索与空SKU规则作用域', () => {
  const controller = new Gate0Controller({
    dataDir: temporaryDirectory(),
    getMarketView: () => null,
    navigate: async () => {},
  });
  const task = controller.saveMonitorTask({
    brandOrStudio: '魔契可动 Demoniacal Fit',
    brandAnchor: '魔契可动',
    brandSupplementAliases: ['Demoniacal Fit'],
    productKeyword: '魔契可动超四悟空',
    coreProductName: '超四悟空',
    coreNameAliases: ['超四孙悟空'],
    searchKeyword: '魔契可动超四悟空',
    standardProductName: '现货 魔契可动 Demoniacal Fit 狂野之力释放天性超四孙悟空',
    targetSku: '单版本、无多余规格',
    skuExpectation: 'SINGLE_NO_EXTRA_OPTIONS',
    conditionExpectation: 'NEW_UNOPENED',
  });
  const input = controller.monitorTaskInput(task.id);
  assert.equal(input.keyword, '魔契可动超四悟空');
  assert.equal(input.brand, '魔契可动');
  assert.equal(input.brandCanonicalName, '魔契可动 Demoniacal Fit');
  assert.deepEqual(input.brandSupplementAliases, ['Demoniacal Fit']);
  assert.equal(input.coreProductName, '超四悟空');
  assert.deepEqual(input.coreNameAliases, ['超四孙悟空']);
  assert.equal(input.skuExpectation, 'SINGLE_NO_EXTRA_OPTIONS');
  assert.equal(input.conditionExpectation, 'NEW_UNOPENED');
  assert.deepEqual(input.skuAliasRules, []);
  assert.equal(input.monitorTaskId, task.id);
});

test('搜索结果页URL不得当作候选商品URL', () => {
  const searchUrl = 'https://mobile.yangkeduo.com/search_result.html?search_key=test';
  assert.equal(sanitizeCandidateUrl(searchUrl, searchUrl), '');
  assert.equal(sanitizeCandidateUrl(`${searchUrl}&sort_type=price`, searchUrl), '');
  assert.match(sanitizeCandidateUrl('https://mobile.yangkeduo.com/goods.html?goods_id=9', searchUrl), /goods_id=9/);
});

test('搜索卡片价只决定检查顺序，不得覆盖目标SKU最终价', () => {
  const result = assessDetail(validRaw({ cardDisplayPriceMinor: 4200 }), identity);
  assert.equal(result.pageDisplayedCouponPriceMinor, 12300);
  assert.notEqual(result.pageDisplayedCouponPriceMinor, 4200);
});

test('动态候选池只返回双锚点通过且按卡片价排序的最多3条', () => {
  const candidates = [900, 100, 500, 300, 700, 200, 400].map((price, index) => ({ id: index, cardDisplayPriceMinor: price, searchIdentity: { status: 'IDENTITY_CANDIDATE' } }));
  const selected = selectTopKCandidates(candidates, 5);
  assert.deepEqual(selected.map((item) => item.cardDisplayPriceMinor), [100, 200, 300]);
});

test('仅1条或2条精确链接时保留实际数量且不补数', () => {
  const exact = (count) => Array.from({ length: count }, (_, index) => ({ id: index, cardDisplayPriceMinor: (index + 1) * 100, searchIdentity: { status: 'IDENTITY_CANDIDATE' } }));
  assert.equal(selectTopKCandidates(exact(1), 5).length, 1);
  assert.equal(selectTopKCandidates(exact(2), 5).length, 2);
});

test('缺品牌或商品名锚点不进入候选池，超过上限列为未纳入', () => {
  const candidates = Array.from({ length: 5 }, (_, index) => ({ id: index, cardDisplayPriceMinor: (index + 1) * 100, searchIdentity: { status: index === 0 ? 'EXCLUDED' : 'IDENTITY_CANDIDATE', reason: '缺少品牌锚点' } }));
  const pool = selectCandidatePool(candidates, 3);
  assert.deepEqual(pool.selected.map((item) => item.id), [1, 2, 3]);
  assert.equal(pool.notIncluded.find((item) => item.id === 0).notIncludedReason, 'IDENTITY_ANCHORS_NOT_MATCHED');
  assert.equal(pool.notIncluded.find((item) => item.id === 4).notIncludedReason, 'CANDIDATE_POOL_LIMIT');
});

test('30条结果也只保留最多3个精确候选', () => {
  const candidates = Array.from({ length: 30 }, (_, index) => ({ id: index, cardDisplayPriceMinor: (index + 1) * 100, searchIdentity: { status: 'IDENTITY_CANDIDATE' } }));
  const selected = selectTopKCandidates(candidates, 5);
  assert.equal(selected.length, 3);
  assert.deepEqual(selected.map((item) => item.id), [0, 1, 2]);
});

test('200天内发货属于明确非现货信号', () => {
  assert.equal(classifyStock({
    targetContext: '该版本200天内发货', actionText: '立即购买',
    purchaseActionAvailable: true, targetSkuSelected: true,
  }), 'PRESALE');
});

test('A 标题双锚点加单SKU可售时进入审核候选', () => {
  const result = assessDetail(validRaw({
    skuPanelEvidence: panelEvidence([{ text: '商品默认规格', selected: false, disabled: false }]),
  }), { ...identity, targetSku: '基础形态' });
  assert.equal(result.skuMode, 'SINGLE');
  assert.equal(result.targetSkuAvailable, true);
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
});

test('严格单版本允许固定售后条件但要求每个规格组都没有其他选项', () => {
  const sellerCondition = {
    groupName: '款式',
    options: [{ text: '售后需开箱视频', selected: true, disabled: false }],
  };
  const version = {
    groupName: '型号',
    options: [{ text: '狂野之力释放天性超四孙悟空', selected: true, disabled: false }],
  };
  const result = assessDetail(validRaw({
    promotionEvidence: ['2件9.9折'],
    sellerConditionWarning: '售后需开箱视频',
    skuPanelEvidence: {
      panelOpen: true,
      skuGroups: [sellerCondition, version],
      skuOptions: [
        { ...sellerCondition.options[0], groupName: '款式' },
        { ...version.options[0], groupName: '型号' },
      ],
      versionGroupNames: ['型号'],
      singleSkuConfirmed: false,
      structureReliable: true,
      unresolvedReason: '',
    },
  }), { ...identity, targetSku: '单版本、无多余规格', skuExpectation: 'SINGLE_NO_EXTRA_OPTIONS' });
  assert.equal(result.skuMode, 'SINGLE');
  assert.equal(result.skuStructure.strictSingleConfirmed, true);
  assert.equal(result.selectedSkuName, '狂野之力释放天性超四孙悟空');
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
  assert.deepEqual(result.promotionEvidence, ['2件9.9折']);
  assert.match(result.sellerConditionWarning, /售后/);
});

test('严格单版本发现任何规格组有多个实际选项时转人工审核', () => {
  const options = [
    { text: '普通版', selected: true, disabled: false, groupName: '型号' },
    { text: '豪华版', selected: false, disabled: false, groupName: '型号' },
  ];
  const result = assessDetail(validRaw({
    skuPanelEvidence: {
      panelOpen: true,
      skuGroups: [{ groupName: '型号', options }],
      skuOptions: options,
      versionGroupNames: ['型号'],
      singleSkuConfirmed: false,
      structureReliable: true,
      unresolvedReason: '',
    },
  }), { ...identity, targetSku: '单版本、无多余规格', skuExpectation: 'SINGLE_NO_EXTRA_OPTIONS' });
  assert.equal(result.skuMode, 'MULTIPLE');
  assert.equal(result.skuStructure.strictSingleConfirmed, false);
  assert.equal(result.candidateStatus, 'NEEDS_REVIEW');
  assert.match(result.blockers.join('；'), /存在多个可选项/);
});

test('严格单版本将固定盒损和售后说明作为条件证据而不是SKU名称', () => {
  const options = [
    { text: '运输已拆 彩盒未拆 默认盒损', selected: true, disabled: false, groupName: '款式' },
    { text: '售后需一镜到底开箱视频', selected: true, disabled: false, groupName: '型号' },
  ];
  const result = assessDetail(validRaw({
    skuPanelEvidence: {
      panelOpen: true,
      skuGroups: [
        { groupName: '款式', options: [options[0]] },
        { groupName: '型号', options: [options[1]] },
      ],
      skuOptions: options,
      versionGroupNames: ['型号'],
      singleSkuConfirmed: false,
      structureReliable: true,
      unresolvedReason: '',
    },
  }), { ...identity, targetSku: '单版本、无多余规格', skuExpectation: 'SINGLE_NO_EXTRA_OPTIONS' });
  assert.equal(result.skuMode, 'SINGLE');
  assert.equal(result.selectedSkuName, '单版本（页面无其他商品规格选项）');
  assert.equal(result.skuStructure.productOptionCount, 0);
  assert.equal(result.skuStructure.fixedConditionEvidence.length, 2);
  assert.match(result.sellerConditionWarning, /盒损/);
  assert.match(result.sellerConditionWarning, /开箱视频/);
});

test('拆封或近似二手候选不得覆盖全新未拆价格口径', () => {
  const result = assessDetail(validRaw({
    sellerConditionWarning: '运输已拆 彩盒未拆 默认盒损',
  }), {
    ...identity,
    conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '仅拆运输 魔契可动 超四悟空' },
  });
  assert.equal(result.identity.matched, true);
  assert.equal(result.conditionAssessment.status, 'OPENED_OR_USED');
  assert.equal(result.conditionMismatch, true);
  assert.equal(result.candidateStatus, 'NEEDS_REVIEW');
  assert.match(result.blockers.join('；'), /不符合全新未拆口径/);
});

test('标题与目标SKU无成色词时按拼多多正常商品默认全新', () => {
  const result = assessDetail(validRaw(), {
    ...identity,
    conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '现货 魔契可动 超四悟空' },
  });
  assert.equal(result.conditionAssessment.status, 'NEW_UNOPENED');
  assert.equal(result.conditionMismatch, false);
  assert.equal(result.conditionAssessment.source, 'PINDUODUO_DEFAULT_NO_CONDITION_SIGNAL');
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
});

test('页面其他位置的售后和瑕疵条款不得污染商品成色', () => {
  const result = assessDetail(validRaw({
    sellerConditionWarning: '瑕疵无售后；运输已拆；售后需开箱视频',
  }), {
    ...identity,
    conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '现货 魔契可动 超四悟空' },
  });
  assert.equal(result.conditionAssessment.status, 'NEW_UNOPENED');
  assert.equal(result.conditionAssessment.source, 'PINDUODUO_DEFAULT_NO_CONDITION_SIGNAL');
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
});

test('目标SKU明确瑕疵时归为非全新', () => {
  const result = assessDetail(validRaw({
    skuPanelEvidence: panelEvidence([{ text: '瑕疵版', selected: true, disabled: false }]),
  }), {
    ...identity,
    targetSku: '瑕疵版',
    conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '现货 魔契可动 超四悟空' },
  });
  assert.equal(result.conditionAssessment.status, 'OPENED_OR_USED');
  assert.equal(result.candidateStatus, 'NEEDS_REVIEW');
});

test('标题与目标SKU成色描述冲突时进入人工审核', () => {
  const result = assessDetail(validRaw({
    skuPanelEvidence: panelEvidence([{ text: '拆封版', selected: true, disabled: false }]),
  }), {
    ...identity,
    targetSku: '拆封版',
    conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '全新 魔契可动 超四悟空' },
  });
  assert.equal(result.conditionAssessment.status, 'CONFLICT');
  assert.equal(result.conditionMismatch, false);
  assert.equal(result.candidateStatus, 'NEEDS_REVIEW');
  assert.match(result.blockers.join('；'), /成色描述冲突/);
});

test('目标为拆封二手时无成色词默认全新的候选属于确定性条件不匹配', () => {
  const result = assessDetail(validRaw(), {
    ...identity,
    conditionExpectation: 'OPENED_OR_USED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '现货 魔契可动 超四悟空' },
  });
  assert.equal(result.conditionAssessment.status, 'NEW_UNOPENED');
  assert.equal(result.conditionMismatch, true);
  assert.match(result.blockers.join('；'), /不符合拆封/);
});

test('页面明确全新未拆时可通过成色门禁', () => {
  const result = assessDetail(validRaw(), {
    ...identity,
    conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '全新未拆 魔契可动 超四悟空' },
  });
  assert.equal(result.conditionAssessment.status, 'NEW_UNOPENED');
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
});

test('全新未拆封不会被“拆封”子串误判为已拆', () => {
  const result = assessDetail(validRaw(), {
    ...identity,
    conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '全新未拆封 魔契可动 超四悟空' },
  });
  assert.equal(result.conditionAssessment.status, 'NEW_UNOPENED');
  assert.equal(result.candidateStatus, 'ELIGIBLE_FOR_MANUAL_REVIEW');
});

test('单独购买价与拼单价并存时只采用公开单件拼单价', () => {
  const result = assessDetail(validRaw({
    pageText: '¥218.9 单独购买 ¥160 发起拼单',
    localizedPriceCandidates: [{ amountMinor: 21890, raw: '¥218.9', context: '¥218.9 已选默认规格', preferred: true }],
  }), identity);
  assert.equal(result.priceStatus, 'RESOLVED');
  assert.equal(result.pageDisplayedCouponPriceMinor, 16000);
  assert.equal(result.publicGroupPriceEvidence.length, 1);
  assert.equal(result.publicGroupPriceEvidence[0].mode, '发起拼单');
  assert.equal(result.selectedPriceEvidence.source, 'PUBLIC_SINGLE_ITEM_GROUP_PRICE');
});

test('购买模式在价格前时仍可识别公开单件发起拼单价', () => {
  const result = assessDetail(validRaw({
    pageText: '客服 ¥270 快要抢光 发起拼单 ¥270 2件9.9折',
    localizedPriceCandidates: [{ amountMinor: 27000, raw: '¥270', context: '¥270 2件9.9折 已选基础版' }],
  }), identity);
  assert.equal(result.pageDisplayedCouponPriceMinor, 27000);
  assert.equal(result.selectedPriceEvidence.mode, '发起拼单');
  assert.equal(result.selectedPriceEvidence.source, 'PUBLIC_SINGLE_ITEM_GROUP_PRICE');
});

test('多件优惠只作证据且不覆盖公开单件拼单价', () => {
  const result = assessDetail(validRaw({
    pageText: '¥198 单独购买 首件¥165 发起拼单',
    promotionEvidence: ['2件9.9折'],
    localizedPriceCandidates: [{ amountMinor: 16500, raw: '¥165', context: '首件¥165 2件9.9折 已选默认规格', preferred: true }],
  }), identity);
  assert.equal(result.priceStatus, 'RESOLVED');
  assert.equal(result.pageDisplayedCouponPriceMinor, 16500);
  assert.equal(result.publicGroupPriceEvidence.length, 1);
  assert.deepEqual(result.promotionEvidence, ['2件9.9折']);
});

test('只有单独购买价而无公开拼单价时不得记录', () => {
  const result = assessDetail(validRaw({
    pageText: '¥218.9 单独购买',
  }), identity);
  assert.equal(result.priceStatus, 'UNRESOLVED');
  assert.equal(result.pageDisplayedCouponPriceMinor, null);
  assert.match(result.blockers.join('；'), /公开单件拼单价无法解析/);
});

test('B 多SKU只采用已选基础形态价格', () => {
  const options = [
    { text: '豪华版', selected: false, disabled: false },
    { text: '基础形态', selected: true, disabled: false },
  ];
  const result = assessDetail(validRaw({
    skuPanelEvidence: panelEvidence(options),
    pageText: '¥299 发起拼单',
    localizedPriceCandidates: [{ amountMinor: 29900, raw: '¥299', context: '基础形态 券后¥299', preferred: true }],
  }), { ...identity, targetSku: '基础形态' });
  assert.equal(result.selectedSkuName, '基础形态');
  assert.equal(result.pageDisplayedCouponPriceMinor, 29900);
});

test('C 基础形态无库存时其他SKU有库存也不得记录', () => {
  const options = [
    { text: '豪华版', selected: true, disabled: false },
    { text: '基础形态', selected: false, disabled: true },
  ];
  const result = assessDetail(validRaw({
    skuPanelEvidence: panelEvidence(options),
  }), { ...identity, targetSku: '基础形态' });
  assert.equal(result.candidateStatus, 'NEEDS_REVIEW');
  assert.match(result.blockers.join('；'), /无库存或不可选/);
});

test('D 多SKU只有豪华版或其他商品时不得记录', () => {
  const options = [
    { text: '豪华版', selected: true, disabled: false },
    { text: '同品牌其他产品', selected: false, disabled: false },
  ];
  const result = assessDetail(validRaw({
    skuPanelEvidence: panelEvidence(options),
  }), { ...identity, targetSku: '基础形态' });
  assert.equal(result.candidateStatus, 'NEEDS_REVIEW');
  assert.match(result.blockers.join('；'), /未找到目标SKU/);
});

test('规格面板内只有两个版本时不会混入全页购买客服评价按钮', () => {
  const options = [
    { text: '基础形态', selected: true, disabled: false },
    { text: '豪华版', selected: false, disabled: false },
  ];
  const result = assessDetail(validRaw({
    skuPanelEvidence: panelEvidence(options),
    outsidePageControls: ['立即购买', '客服', '评价'],
  }), { ...identity, targetSku: '基础形态' });
  assert.deepEqual(result.skuOptions.map((item) => item.text), ['基础形态', '豪华版']);
});

test('规格面板未打开时不得推断唯一单SKU', () => {
  const result = assessDetail(validRaw({
    skuPanelEvidence: {
      panelOpen: false, panelFingerprint: null, skuGroups: [], skuOptions: [],
      singleSkuConfirmed: false, structureReliable: false, unresolvedReason: '规格面板未打开',
    },
    targetSkuFound: true,
    targetSkuSelected: true,
  }), identity);
  assert.equal(result.skuMode, 'MULTIPLE');
  assert.equal(result.targetSkuFound, false);
  assert.equal(result.candidateStatus, 'NEEDS_REVIEW');
  assert.match(result.blockers.join('；'), /规格面板未打开/);
});

test('普通版本语义别名可匹配且冲突版本不会误匹配', () => {
  for (const alias of ['基础', '基础版', '基础形态', '普通', '普通版', '标准', '标准版']) {
    assert.equal(classifySkuVersion(alias).semantic, 'NORMAL_VERSION');
    assert.equal(skuVersionMatches('基础形态', alias), true);
  }
  assert.equal(skuVersionMatches('基础形态', '加速版带特典'), false);
  assert.equal(skuVersionMatches('基础形态', '豪华版'), false);
  assert.equal(skuVersionMatches('豪华版', '豪华典藏版'), true);
  assert.equal(skuVersionMatches('豪华版', '普通版'), false);
  assert.equal(classifySkuVersion('基础版带特典').semantic, 'AMBIGUOUS_VERSION');
  assert.equal(skuVersionMatches('基础形态', '基础版带特典'), false);
});

test('人工确认规则会成为下一轮可复用的SKU候选', () => {
  const rules = [{
    ruleType: 'SKU_VERSION_SEMANTIC_ALIAS', targetSemantic: 'NORMAL_VERSION',
    confirmedMapping: { targetSku: '基础形态', pageSku: '基础版' },
    source: 'HUMAN_CONFIRMED', ruleVersion: 'SKU_VERSION_SEMANTICS_V1',
  }];
  assert.equal(skuVersionMatches('基础形态', '基础版', rules), true);
  assert.ok(targetSkuCandidates('基础形态', rules).includes('基础版'));
});

test('只有确定按钮时目标SKU自身证据足以判定低库存现货', () => {
  assert.equal(classifyStock({
    targetSkuFound: true,
    targetSkuSelected: true,
    targetSkuAvailable: true,
    purchaseActionAvailable: false,
    targetStockLabel: '马上卖完',
    targetContext: '基础版 马上卖完',
  }), 'IN_STOCK_LOW');
  assert.equal(classifyStock({
    targetSkuFound: true,
    targetSkuSelected: true,
    targetSkuAvailable: true,
    targetStockLabel: '最后5件',
    targetContext: '现货 最后5件',
  }), 'IN_STOCK_LOW');
  assert.equal(classifyStock({
    targetSkuFound: true,
    targetSkuSelected: true,
    targetSkuAvailable: true,
    targetStockLabel: '基础版 快要抢光',
    targetContext: '基础版 快要抢光',
  }), 'IN_STOCK_LOW');
});

test('目标SKU选项文字中的快要抢光绑定为低库存', () => {
  const result = assessDetail(validRaw({
    skuPanelEvidence: panelEvidence([{ text: '基础版 快要抢光', selected: true, disabled: false }]),
    targetContext: '款式 默认 型号 基础版 快要抢光 加速版',
  }), {
    ...identity,
    targetSku: '基础形态',
    skuAliasRules: [{
      ruleType: 'SKU_VERSION_SEMANTIC_ALIAS',
      confirmedMapping: { targetSku: '基础形态', pageSku: '基础版' },
      source: 'HUMAN_CONFIRMED',
    }],
  });
  assert.equal(result.selectedSkuName, '基础版 快要抢光');
  assert.equal(result.stockStatus, 'IN_STOCK_LOW');
});

test('真实两规格组只取基础版单件价且售后瑕疵说明仅作警告', () => {
  const sellerCondition = {
    groupName: '款式',
    options: [{ text: '售后需开箱视频/漆面瑕疵无售后', selected: true, disabled: false }],
  };
  const versionGroup = {
    groupName: '型号',
    options: [
      { text: '基础版', selected: true, disabled: false, stockLabel: '马上卖完' },
      { text: '加速版带特典', selected: false, disabled: false, stockLabel: '马上卖完' },
    ],
  };
  const result = assessDetail(validRaw({
    purchaseActionAvailable: false,
    panelConfirmAvailable: true,
    sellerConditionWarning: sellerCondition.options[0].text,
    localizedExclusionSignals: [],
    promotionEvidence: ['2件9.9折'],
    pageText: '¥270 发起拼单',
    localizedPriceCandidates: [{ amountMinor: 27000, raw: '¥270', context: '基础版 ¥270', preferred: true }],
    skuPanelEvidence: {
      panelOpen: true,
      panelFingerprint: { tag: 'DIV', role: 'dialog' },
      skuGroups: [sellerCondition, versionGroup],
      skuOptions: [...sellerCondition.options.map((item) => ({ ...item, groupName: '款式' })),
        ...versionGroup.options.map((item) => ({ ...item, groupName: '型号' }))],
      selectedSummary: '已选：款式 售后需开箱视频/漆面瑕疵无售后；型号 基础版',
      versionGroupNames: ['型号'],
      panelConfirmAvailable: true,
      singleSkuConfirmed: false,
      structureReliable: true,
      unresolvedReason: '',
    },
  }), {
    ...identity,
    targetSku: '基础形态',
    skuAliasRules: [{
      ruleType: 'SKU_VERSION_SEMANTIC_ALIAS',
      confirmedMapping: { targetSku: '基础形态', pageSku: '基础版' },
      source: 'HUMAN_CONFIRMED',
    }],
  });
  assert.equal(result.selectedSkuName, '基础版');
  assert.equal(result.stockStatus, 'IN_STOCK_LOW');
  assert.equal(result.pageDisplayedCouponPriceMinor, 27000);
  assert.deepEqual(result.promotionEvidence, ['2件9.9折']);
  assert.match(result.sellerConditionWarning, /漆面瑕疵无售后/);
  assert.equal(result.panelConfirmAvailable, true);
  assert.doesNotMatch(result.blockers.join('；'), /瑕疵/);
});

test('人工确认本轮结果与正式价格入库保持为两个动作', () => {
  const directory = temporaryDirectory();
  const store = new Gate0Store(directory);
  store.startRun({ keyword: '怪人模型555', productName: '标准商品', targetSku: '基础形态' });
  store.mergeCandidates([{ platformCandidateKey: 'candidate-1', title: '怪人模型555', cardDisplayPriceMinor: 27000 }], 1);
  const candidate = store.getActiveRun().candidates[0];
  store.setActiveCandidate(candidate.id);
  store.addDetailProbe({
    raw: {},
    assessment: {
      candidateStatus: 'ELIGIBLE_FOR_MANUAL_REVIEW', selectedSkuName: '基础版',
      stockStatus: 'IN_STOCK_LOW', pageDisplayedCouponPriceMinor: 27000,
      conditionAssessment: { status: 'NEW_UNOPENED', source: 'PINDUODUO_DEFAULT_NO_CONDITION_SIGNAL', signals: [] },
    },
  });
  const runId = store.getActiveRun().id;
  const review = store.confirmHumanReview(runId, {
    candidateId: candidate.id,
    configuredTargetSku: '基础形态', pageSku: '基础版', skuSemantic: 'NORMAL_VERSION',
    pageDisplayedCouponPriceMinor: 27000, stockStatus: 'IN_STOCK_LOW', conditionStatus: 'NEW_UNOPENED',
    promotionEvidence: ['2件9.9折'],
  });
  const run = store.getRun(runId);
  assert.equal(review.source, 'HUMAN_CONFIRMED');
  assert.equal(review.decision, 'REVIEW_CONFIRMED_PENDING_INGEST');
  assert.equal(review.ingestAuthorized, false);
  assert.equal(review.conditionStatus, 'NEW_UNOPENED');
  assert.equal(review.conditionSource, 'PINDUODUO_DEFAULT_NO_CONDITION_SIGNAL');
  assert.equal(run.status, 'HUMAN_REVIEW_CONFIRMED_PENDING_INGEST');
  assert.equal(run.humanReviews.length, 1);
  assert.equal(run.priceHistory, undefined);
  assert.ok(fs.existsSync(run.evidence.find((item) => item.stage === 'human-review').filePath));
});

test('单次人工授权入库不会开启未来自动入库', () => {
  const directory = temporaryDirectory();
  const store = new Gate0Store(directory);
  store.startRun({ keyword: '怪人模型555', productName: '标准商品', targetSku: '基础形态' });
  store.mergeCandidates([{ platformCandidateKey: 'candidate-1', title: '怪人模型555', cardDisplayPriceMinor: 27000 }], 1);
  const candidate = store.getActiveRun().candidates[0];
  store.setActiveCandidate(candidate.id);
  store.addDetailProbe({ raw: {}, assessment: {
    candidateStatus: 'ELIGIBLE_FOR_MANUAL_REVIEW', selectedSkuName: '基础版',
    stockStatus: 'IN_STOCK_LOW', pageDisplayedCouponPriceMinor: 27000,
  } });
  const runId = store.getActiveRun().id;
  const review = store.confirmHumanReview(runId, {
    candidateId: candidate.id, configuredTargetSku: '基础形态', pageSku: '基础版',
    skuSemantic: 'NORMAL_VERSION', pageDisplayedCouponPriceMinor: 27000, stockStatus: 'IN_STOCK_LOW',
  });
  const ingested = store.markHumanReviewIngested(runId, review.id, {
    productId: 7, recordId: 9, priceMinor: 27000, database: 'data/daogou.sqlite3',
    standardProductName: '标准商品', configuredTargetSku: '基础形态', pageSku: '基础版',
    skuSemantic: 'NORMAL_VERSION', stockStatus: 'IN_STOCK_LOW',
    conditionStatus: 'NEW_UNOPENED', conditionSource: 'USER_EXPLICIT_CORRECTION',
  });
  assert.equal(ingested.ingestStatus, 'INGESTED_MANUAL_ONCE');
  assert.equal(ingested.ingestAuthorizationScope, 'THIS_REVIEW_ONLY');
  assert.equal(ingested.futureAutoIngestEnabled, false);
  assert.equal(store.getRun(runId).status, 'HUMAN_REVIEW_INGESTED_MANUAL_ONCE');
  assert.ok(fs.existsSync(store.getRun(runId).evidence.find((item) => item.stage === 'human-ingest').filePath));
});

test('用户即使误选全新，拆封候选也不得写入全新价格历史', () => {
  const directory = temporaryDirectory();
  const store = new Gate0Store(directory);
  store.startRun({ keyword: '魔契可动超四悟空', productName: '标准商品', targetSku: '单版本、无多余规格' });
  store.mergeCandidates([{ platformCandidateKey: 'opened', title: '仅拆运输 魔契可动 超四悟空', cardDisplayPriceMinor: 16000 }], 1);
  const candidate = store.getActiveRun().candidates[0];
  store.setActiveCandidate(candidate.id);
  store.addDetailProbe({ raw: {}, assessment: {
    candidateStatus: 'NEEDS_REVIEW', selectedSkuName: '单版本（页面无其他商品规格选项）',
    stockStatus: 'IN_STOCK_CONFIRMED', pageDisplayedCouponPriceMinor: 16000,
    sellerConditionWarning: '运输已拆 彩盒未拆 默认盒损',
  } });
  const runId = store.getActiveRun().id;
  const review = store.confirmHumanReview(runId, {
    candidateId: candidate.id, configuredTargetSku: '单版本、无多余规格',
    pageSku: '单版本（页面无其他商品规格选项）', skuSemantic: 'CONDITION_TEST',
    pageDisplayedCouponPriceMinor: 16000, stockStatus: 'IN_STOCK_CONFIRMED',
  });
  assert.throws(() => store.validateHumanReviewForIngest(runId, review.id, {
    priceMinor: 16000, standardProductName: '标准商品', configuredTargetSku: '单版本、无多余规格',
    pageSku: '单版本（页面无其他商品规格选项）', skuSemantic: 'CONDITION_TEST',
    stockStatus: 'IN_STOCK_CONFIRMED', conditionStatus: 'NEW_UNOPENED',
    conditionSource: 'USER_EXPLICIT_CORRECTION',
  }), /不得写入全新价格历史/);
});

test('旧版同价待授权审核可安全关闭且不再处于可入库状态', () => {
  const directory = temporaryDirectory();
  const store = new Gate0Store(directory);
  const started = store.startRun({
    keyword: '怪人模型555', productName: '标准商品', targetSku: '基础形态',
    monitorTaskId: 'monitor-1', conditionExpectation: 'NEW_UNOPENED',
  });
  store.mergeCandidates([{ platformCandidateKey: 'candidate-1', title: '怪人模型555', cardDisplayPriceMinor: 27000 }], 1);
  const candidate = store.getActiveRun().candidates[0];
  store.setActiveCandidate(candidate.id);
  store.addDetailProbe({ raw: {}, assessment: {
    candidateStatus: 'ELIGIBLE_FOR_MANUAL_REVIEW', selectedSkuName: '基础版',
    stockStatus: 'IN_STOCK_LOW', pageDisplayedCouponPriceMinor: 27000,
    conditionAssessment: { status: 'NEW_UNOPENED', source: 'PINDUODUO_DEFAULT_NO_CONDITION_SIGNAL', signals: [] },
  } });
  const review = store.confirmHumanReview(started.id, {
    candidateId: candidate.id, monitorTaskId: 'monitor-1', configuredTargetSku: '基础形态',
    pageSku: '基础版', pageDisplayedCouponPriceMinor: 27000, stockStatus: 'IN_STOCK_LOW',
    conditionStatus: 'NEW_UNOPENED',
  });
  const closed = store.closePendingReviewsForUnchangedPrice({
    id: 'monitor-1', runIds: [started.id], standardProductName: '标准商品',
    targetSku: '基础形态', conditionExpectation: 'NEW_UNOPENED',
  }, { comparable: true, priceMinor: 27000 });
  assert.deepEqual(closed, [{ runId: started.id, reviewId: review.id }]);
  const run = store.getRun(started.id);
  assert.equal(run.status, 'PRICE_UNCHANGED_VERIFIED');
  assert.equal(run.humanReviews[0].ingestAuthorized, false);
  assert.equal(run.humanReviews[0].ingestStatus, 'NOT_REQUIRED_PRICE_UNCHANGED');
  assert.equal(store.getActiveRun(), null);
  assert.throws(() => store.validateHumanReviewForIngest(started.id, review.id, {
    priceMinor: 27000,
  }), /不处于可入库状态/);
});

test('截图组件短暂失败会重试且不会中断证据保存', async () => {
  const directory = temporaryDirectory();
  let attempts = 0;
  const controller = new Gate0Controller({
    dataDir: directory,
    getMarketView: () => ({ webContents: {
      isDestroyed: () => false,
      getURL: () => 'https://mobile.yangkeduo.com/search_result.html',
      capturePage: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('UnknownVizError');
        return { isEmpty: () => false, toPNG: () => Buffer.from('safe-image') };
      },
    } }),
    navigate: async () => {},
    onStateChanged: () => {},
  });
  controller.store.startRun({ keyword: '脱敏商品', productName: '脱敏商品', targetSku: '标准版' });
  const saved = await controller.saveEvidence('retry-test', { ok: true });
  assert.equal(attempts, 3);
  assert.ok(fs.existsSync(saved.screenshotPath));
  assert.ok(fs.existsSync(saved.jsonPath));
});

test('截图组件无响应会超时降级保存JSON证据而不是永久卡住', async () => {
  const directory = temporaryDirectory();
  let attempts = 0;
  const controller = new Gate0Controller({
    dataDir: directory,
    screenshotAttemptTimeoutMs: 2,
    getMarketView: () => ({ webContents: {
      isDestroyed: () => false,
      getURL: () => 'https://mobile.yangkeduo.com/search_result.html',
      capturePage: () => {
        attempts += 1;
        return new Promise(() => {});
      },
    } }),
    navigate: async () => {},
    onStateChanged: () => {},
  });
  controller.store.startRun({ keyword: '脱敏商品', productName: '脱敏商品', targetSku: '标准版' });
  const saved = await controller.saveEvidence('timeout-test', { ok: true });
  const evidence = JSON.parse(fs.readFileSync(saved.jsonPath, 'utf8'));
  assert.equal(attempts, 3);
  assert.equal(saved.screenshotPath, '');
  assert.equal(saved.screenshotError, 'SCREENSHOT_TIMEOUT');
  assert.equal(evidence.evidenceWarning.kind, 'SCREENSHOT_UNAVAILABLE');
});

test('关闭运行会保留历史并释放活动运行锁', () => {
  const store = new Gate0Store(temporaryDirectory());
  const run = startRun(store);
  const closed = store.closeRun(run.id, 'FAILED_SAFE', '故障已安全收口');
  assert.equal(closed.status, 'FAILED_SAFE');
  assert.equal(store.getActiveRun(), null);
  assert.equal(store.getRun(run.id).manualAction, '故障已安全收口');
});
