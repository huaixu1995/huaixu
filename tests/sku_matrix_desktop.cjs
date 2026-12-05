'use strict';
// 独立 Electron 入口：只有本地脱敏页面，不导入真实数据服务或用户资料。
const { app, BrowserWindow, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { buildDetailInspectionScript, buildSelectCombinationOptionScript } = require('../modules/collector/gate0-page-scripts');
const { planSkuMatrix } = require('../modules/collector/sku-matrix');
const { assessDetail } = require('../modules/collector/adapters/pinduoduo');
const { PinduoduoAdapter } = require('../modules/collector/adapters/pinduoduo');
const { Gate0Controller } = require('../modules/collector/gate0-controller');
const output = path.resolve(__dirname, '../browser-profile/node1-sku-matrix');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
const identity = { brand: '夹具品牌', coreProductName: '夹具商品', targetSku: '基础版', searchIdentity: { status: 'IDENTITY_CANDIDATE' } };
function fixture(sizes, broken = false, loading = false) {
  return `<!doctype html><meta charset="utf-8"><title>夹具品牌夹具商品</title><style>body{font:18px sans-serif;background:#f5f7fa}section{background:white;padding:24px;margin:16px;width:500px}button{padding:12px;margin:8px;border:1px solid #777}.selected{border:2px solid red}</style><h1>夹具品牌夹具商品全新</h1><section role="dialog" aria-busy="${loading}"><h2>选择规格</h2>${sizes.map((n,g) => `<div data-sku-group><h3>${g === 0 ? '版本' : '颜色'}</h3>${Array.from({length:n},(_,i)=>`<button data-sku-id="${g}-${i}" data-g="${g}" data-i="${i}" onclick="${broken ? '' : `this.parentElement.querySelectorAll('[data-i]').forEach(e=>e.className='');this.className='selected';updatePrice()`}">${i === 0 ? '基础版' : `扩展${i}`}</button>`).join('')}${g === 0 ? '<button disabled>缺货款</button><button style="display:none">隐藏款</button><button data-decoration>装饰节点</button><button data-sku-id="duplicate" onclick="this.previousElementSibling.click()">基础版</button>' : ''}</div>`).join('')}<p id="price">拼单价 ¥100</p></section><script>function updatePrice(){let price=100;document.querySelectorAll('button.selected').forEach(e=>price+=Number(e.dataset.i||0)*(Number(e.dataset.g)+1)*10);document.getElementById('price').textContent='拼单价 ¥'+price}</script>`;
}
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: /^https?:/.test(details.url) }));
  const win = new BrowserWindow({ width: 1050, height: 680, show: false, webPreferences: { nodeIntegration: false, contextIsolation: true } });
    const results = [];
  try {
    for (const sizes of [[1], [3], [1,1], [1,3], [3,1], [2,3]]) {
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fixture(sizes))}`);
      let raw = await win.webContents.executeJavaScript(buildDetailInspectionScript(identity));
      const plan = planSkuMatrix(raw.skuPanelEvidence);
      assert.equal(plan.combinations.length, sizes.reduce((a,b)=>a*b,1), JSON.stringify(raw.skuPanelEvidence));
      const prices = [];
      for (const combination of plan.combinations) {
        for (const choice of combination) assert.equal((await win.webContents.executeJavaScript(buildSelectCombinationOptionScript(choice))).ok, true);
        raw = await win.webContents.executeJavaScript(buildDetailInspectionScript(identity));
        raw.matrixSelection = combination;
        assert.ok(combination.every(choice => raw.skuPanelEvidence.skuGroups[choice.groupIndex].options.some(option => option.text === choice.text && option.selected)));
        const result = assessDetail(raw, identity);
        if (combination[0].text === '基础版') {
          assert.equal(result.priceStatus, 'RESOLVED', JSON.stringify(result.blockers));
          const expected = 100 + combination.reduce((sum, choice) => sum + (choice.text === '基础版' ? 0 : Number(choice.text.replace('扩展', '')) * (choice.groupIndex + 1) * 10), 0);
          assert.equal(result.pageDisplayedCouponPriceMinor, expected * 100);
        } else assert.equal(result.pageDisplayedCouponPriceMinor, null);
        prices.push({ combination, price: result.pageDisplayedCouponPriceMinor });
      }
      fs.writeFileSync(path.join(output, `matrix-${sizes.join('x')}.png`), (await win.webContents.capturePage()).toPNG());
      results.push({ sizes, prices });
    }
    // 通过生产控制器验证实际串行遍历与最低目标组合，而非仅验证规划函数。
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fixture([2,3]))}`);
    const stored = [];
    const controller = {
      requireRun: () => ({ ...identity, platform: 'PINDUODUO', activeCandidateId: 'fixture' }),
      adapterFor: () => new PinduoduoAdapter(), view: () => win,
      store: { getCandidate: () => ({ searchIdentity: identity.searchIdentity }), addDetailProbe: value => stored.push(value), setRunStatus: () => {} },
      saveEvidence: async () => {}, waitForPageStability: async () => {}, emitState: () => {}, state: () => ({}),
    };
    const collected = await Gate0Controller.prototype.inspectSkuMatrix.call(controller);
    assert.equal(collected.detail.result.assessment.matrixEvidence.checkedCount, 6);
    assert.equal(collected.detail.result.assessment.pageDisplayedCouponPriceMinor, 10000);
    assert.equal(stored.length, 1);
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fixture([2,2], true))}`);
    const failed = await Gate0Controller.prototype.inspectSkuMatrix.call(controller);
    assert.equal(failed.detail.result.assessment.pageDisplayedCouponPriceMinor, null);
    assert.equal(failed.detail.result.assessment.matrixEvidence.checkedCount, 1);
    let raw = await win.webContents.executeJavaScript(buildDetailInspectionScript(identity));
    const combination = planSkuMatrix(raw.skuPanelEvidence).combinations[0];
    for (const choice of combination) await win.webContents.executeJavaScript(buildSelectCombinationOptionScript(choice));
    raw = await win.webContents.executeJavaScript(buildDetailInspectionScript(identity));
    assert.equal(assessDetail({ ...raw, matrixSelection: combination }, identity).pageDisplayedCouponPriceMinor, null);
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fixture([1,1], false, true))}`);
    raw = await win.webContents.executeJavaScript(buildDetailInspectionScript(identity));
    assert.equal(planSkuMatrix(raw.skuPanelEvidence).mode, 'UNKNOWN');
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ success: true, results }, null, 2));
    app.exit(0);
  } catch (error) {
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ success: false, error: error.stack, results }, null, 2));
    app.exit(1);
  }
});
