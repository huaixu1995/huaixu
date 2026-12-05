'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function smoke({ app, mainWindow, collectorView, researchView, toolbarView, gate0Controller, showCollectorPanel, backendUrl, output }) {
  fs.mkdirSync(output, { recursive: true });
  const ui = code => collectorView.webContents.executeJavaScript(code, true);
  const request = (action, payload) => ui(`collectorWorkbench.request(${JSON.stringify(action)}, ${JSON.stringify(payload)})`);
  const waitFor = async (fn, message) => {
    for (let i = 0; i < 80; i++) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
    throw new Error(message);
  };
  const results = [];
  let counter = 0;
  const task = gate0Controller.taskStore.snapshot().tasks[0];
  const newRound = (prices) => {
    const runId = `simple-run-${++counter}`;
    const candidates = prices.map((price, i) => ({ id: `${runId}-candidate-${i}`, goodsId: `99${counter}${i}`,
      url: `https://mobile.yangkeduo.com/goods.html?goods_id=99${counter}${i}`, title: `${task.brandOrStudio} ${task.productKeyword} 候选${i+1}` }));
    const run = { id: runId, monitorTaskId: task.id, platform: 'PINDUODUO', status: 'SKU_PROBED_REVIEW_REQUIRED',
      candidates, detailProbes: candidates.map((candidate,i) => ({ id: `${candidate.id}-detail`, candidateId: candidate.id, assessment: { pageDisplayedCouponPriceMinor: prices[i] } })),
      candidateDecisions: candidates.map(candidate => ({ candidateId: candidate.id, status: 'NEEDS_REVIEW' })), humanReviews: [] };
    const state = gate0Controller.store.load(); state.runs.push(run); gate0Controller.store.save(state);
    const queued = gate0Controller.queueStore.enqueueTasks([task], 'SINGLE').added[0];
    gate0Controller.queueStore.startNext();
    const finished = gate0Controller.queueStore.finish(queued.id, { status: 'AWAITING_REVIEW', runId,
      review: { candidateRefs: candidates.map(candidate => ({ runId, candidateId: candidate.id })) } });
    return finished.reviewId;
  };
  const open = async reviewId => {
    await ui(`refresh().then(() => { applyDesktopContext({taskId:${JSON.stringify(task.id)},tab:'review'}); return openReviewPanel(${JSON.stringify(reviewId)}); })`);
  };
  const clickDecision = async (decision, price = null) => {
    const before = await ui('activeReviewPanel.pendingCount');
    if (price !== null) await ui(`document.querySelector('#candidate-review-price').value=${JSON.stringify((price/100).toFixed(2))}`);
    await ui(`document.querySelector('[data-candidate-action="${decision}"]').click()`);
    await waitFor(() => ui(`(activeReviewPanel?.pendingCount ?? 0) < ${before}`), `${decision} 后候选未退出：` + await ui("document.querySelector('#message')?.textContent || ''"));
  };
  const capture = async (name, view = collectorView) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 300));
      try { fs.writeFileSync(path.join(output, `${name}.png`), (await view.webContents.capturePage()).toPNG()); return; }
      catch (error) { if (attempt === 2) throw error; }
    }
  };
  try {
    showCollectorPanel(true);
    mainWindow.setSize(1050, 680);
    await waitFor(() => ui("typeof openReviewPanel === 'function' && Boolean(state.gate0)"), '工作区未准备好');
    let reviewId = newRound([15000, 16000, 17000]);
    const queueState = gate0Controller.queueStore.load();
    const reviewQueueItem = queueState.items.find(item => item.reviewId === reviewId);
    for (let i = 0; i < 13; i++) queueState.items.push({ id: `entry-failed-${i}`, taskId: `failure-task-${i}`,
      standardProductName: `脱敏失败项${i}`, platform: 'PINDUODUO', status: 'FAILED',
      runId: i === 0 ? reviewQueueItem.runId : `missing-run-${i}`, reason: '无法在排序页重新定位候选卡片' });
    gate0Controller.queueStore.save(queueState);
    await ui("refresh().then(() => { applyDesktopContext({tab:'collection'}); document.querySelector('.queue-overview').open=true; })");
    assert.ok(await ui(`document.querySelector('[data-queue-review="${reviewQueueItem.id}"]') !== null`), '较早待审不应被12条截断');
    assert.ok(await ui("document.querySelector('[data-queue-item=entry-failed-0] [data-queue-open-source]') !== null"));
    assert.equal(await ui("document.querySelector('[data-queue-item=entry-failed-1] [data-queue-exclude]')"), null);
    assert.equal(await ui("document.querySelector('[data-queue-manual-price]')"), null, '主待办不应出现手工补录表单');
    await ui("document.querySelector('[data-queue-item=entry-failed-0] [data-queue-exclude]').click()");
    await waitFor(() => ui("document.querySelectorAll('[data-queue-item=entry-failed-0] [data-queue-exclude]').length === 2"), '排除链接未更新');
    const eventResponse = await fetch(`${backendUrl}/api/detection-events`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: 'dismiss-issue', runId: 'missing-run-2', monitorTaskId: 'failure-task-2', productName: '失败提醒测试',
        platform: 'PINDUODUO', completedAt: new Date().toISOString(), runResult: 'FAILED', pendingReview: false,
        priceChangeStatus: 'UNCOMPARABLE', exceptionReason: '定位失败', formalPriceWriteStatus: 'NOT_WRITTEN_OBSERVATION_ONLY' }) });
    assert.equal(eventResponse.ok, true);
    assert.ok((await (await fetch(`${backendUrl}/alerts`)).text()).includes('失败提醒测试'));
    await ui("document.querySelector('[data-queue-item=entry-failed-2] [data-queue-dismiss]').click()");
    await waitFor(() => ui("!document.querySelector('[data-queue-item=entry-failed-2]')"), '失败项未退出列表');
    assert.equal(gate0Controller.queueStore.snapshot().items.find(item => item.id === 'entry-failed-2').status, 'DISMISSED');
    assert.equal((await (await fetch(`${backendUrl}/alerts`)).text()).includes('失败提醒测试'), false, '移除失败项后提醒未收口');
    await capture('queue-entry-and-recovery');
    await ui(`document.querySelector('[data-queue-review="${reviewQueueItem.id}"]').click()`);
    await waitFor(() => ui(`activeReviewPanel?.reviewId === ${JSON.stringify(reviewId)}`), '队列入口未打开对应审核');
    assert.equal(await ui('activeReviewPanel.pendingCount'), 3);
    const actions = await ui("[...document.querySelectorAll('[data-candidate-action]')].map(e=>e.textContent)");
    assert.deepEqual(actions, ['通过', '不通过', '人工删除']);
    const candidateKey = await ui("document.querySelector('[data-candidate-key]').dataset.candidateKey");
    await ui("document.querySelector('[data-open-review-source]').click()");
    await new Promise(resolve => setTimeout(resolve, 300));
    await toolbarView.webContents.executeJavaScript("daogouWorkbench.action('return-review')");
    await waitFor(() => ui(`document.activeElement?.closest('[data-candidate-key]')?.dataset.candidateKey === ${JSON.stringify(candidateKey)}`), '返回未定位原候选');
    await capture('review-minimal-1050');
    await clickDecision('APPROVE', 15000);
    await clickDecision('REJECT');
    await clickDecision('DELETE');
    assert.equal(await ui('activeReviewPanel'), null, '完成审核应自动退出');
    assert.ok(await ui(`!document.querySelector('[data-queue-item="${reviewQueueItem.id}"]')`), '已完成队列项不应留在主页面');
    let panel = (await request('gate0-review-panel', { reviewId })).result;
    assert.equal(panel.pool.formal_price_cents, 15000);
    const exclusions = gate0Controller.queueStore.snapshot().candidateExclusions;
    assert.equal(exclusions.filter(entry => entry.sourceReviewId === reviewId).length, 2);
    for (const rule of exclusions.filter(entry => entry.sourceReviewId === reviewId)) assert.ok(gate0Controller.queueStore.candidateRule(task.id, { url: rule.stableUrl, goodsId: rule.goodsId }));
    results.push('通过、不通过、删除、永久排除、返回定位');
    for (const price of [16000, 17000, 14000, 18000, 14000]) {
      reviewId = newRound([price]); await open(reviewId); await clickDecision('APPROVE');
    }
    await open(reviewId);
    panel = (await request('gate0-review-panel', { reviewId })).result;
    assert.deepEqual(panel.pool.entries.map(entry => entry.price_cents), [14000, 15000, 16000]);
    assert.equal(panel.pool.formal_price_cents, 14000);
    await capture('pool-three-prices');
    await ui("document.querySelector('[data-pool-entry] input').value='190';document.querySelector('[data-pool-action=EDIT]').click()");
    await waitFor(() => ui('activeReviewPanel.pool.formal_price_cents === 15000'), '编辑后未重算');
    for (let left=2; left>=0; left--) {
      await ui("document.querySelector('[data-pool-action=DELETE]').click()");
      await waitFor(() => ui(`activeReviewPanel.pool.entries.length === ${left}`), '删除后未重算');
    }
    assert.equal(await ui('activeReviewPanel.pool.formal_price_cents'), null);
    assert.ok(await ui("document.querySelector('#review-price-pool').textContent.includes('暂无有效价格')"));
    await capture('pool-empty');
    reviewId = newRound([12300]);
    const replacement = newRound([12400]);
    assert.equal(gate0Controller.queueStore.snapshot().reviews.find(entry => entry.id === reviewId).status, 'SUPERSEDED');
    await open(replacement);
    await researchView.webContents.loadURL(`${backendUrl}/alerts`);
    assert.ok(await researchView.webContents.executeJavaScript("document.body.textContent.includes('进入审核')"));
    await capture('alerts-actions', researchView);
    assert.equal(await researchView.webContents.executeJavaScript('document.documentElement.scrollWidth > innerWidth + 1'), false, '提醒页横向溢出');
    await ui("applyDesktopContext({filter:'exception', runId:'missing-run-1'})");
    assert.equal(await ui("document.activeElement?.dataset.queueItem"), 'entry-failed-1', '异常跳转未定位该次运行');
    await ui('returnToReviewList()');
    await researchView.webContents.executeJavaScript(`document.querySelector('a[href*="reviewId=${replacement}"]').click()`);
    await waitFor(() => ui(`activeReviewPanel?.reviewId === ${JSON.stringify(replacement)}`), '提醒入口未打开对应审核');
    await ui("returnToReviewList();document.querySelector('#open-all-reviews').click()");
    assert.equal(await ui("document.querySelector('#review-product-filter').value"), '', '全部待审不应默认筛选商品');
    await open(replacement);
    results.push('当前待办分组、失败移除、链接排除、审核完成自动退出、提醒直达审核');
    const overflow = await ui('document.documentElement.scrollWidth > innerWidth + 1');
    assert.equal(overflow, false);
    await researchView.webContents.loadURL(`${backendUrl}/products?level=A`);
    const productView = await researchView.webContents.executeJavaScript("({ overflow:document.documentElement.scrollWidth > innerWidth + 1, empty:document.body.textContent.includes('暂无有效价格') })");
    assert.equal(productView.overflow, false); assert.equal(productView.empty, true);
    await capture('products-multiple', researchView);
    results.push('三价格上限、低替高、高价拒入、重复拒入、编辑删除重算、空池、新轮覆盖、多商品');
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ success: true, results }, null, 2));
    app.quit();
  } catch (error) {
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ success: false, error: error.stack, results }, null, 2));
    app.quit();
  }
};
