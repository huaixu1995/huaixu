'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const collectorHtml = fs.readFileSync(path.join(__dirname, 'collector.html'), 'utf8');
const collectorCss = fs.readFileSync(path.join(__dirname, 'collector.css'), 'utf8');
const collectorJs = fs.readFileSync(path.join(__dirname, 'collector.js'), 'utf8');
const toolbarHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'desktop', 'toolbar.html'), 'utf8');
const desktopMain = fs.readFileSync(path.join(__dirname, '..', '..', 'desktop', 'main.js'), 'utf8');
const webSource = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'web.py'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'static', 'app.js'), 'utf8');

test('采集与审核主区保留单一新增入口、商品选择和安全审核内容', () => {
  for (const required of [
    'id="compact-task-select"',
    'id="compact-monitor-new"',
    '新增监控商品',
    'id="monitor-task-list"',
    'data-workspace-tab="collection"',
    'data-workspace-tab="review"',
    'data-workspace-tab="history"',
    'id="formal-price-history"',
    'id="run-selected"',
    'id="run-all"',
    'id="run-queue-list"',
    'id="unified-review-list"',
    'id="review-product-filter"',


  ]) assert.ok(collectorHtml.includes(required), `缺少界面结构：${required}`);
});

test('新增监控商品包含目标成色且每商品1至10天定时默认关闭', () => {
  assert.ok(collectorHtml.includes('id="monitor-watch-level"'));
  assert.ok(collectorHtml.includes('id="monitor-condition"'));
  assert.ok(collectorHtml.includes('value="NEW_UNOPENED" selected'));
  assert.ok(collectorHtml.includes('每日计划：仅预留，当前未启用'));
  for (const required of [
    'id="monitor-schedule-enabled"', 'id="monitor-interval-days"',
    'min="1" max="10"', '1天严格等于24小时',
    'id="monitor-schedule-form"', 'id="selected-schedule-makeup"',
    '已到期，点击补采',
  ]) assert.ok(collectorHtml.includes(required), `缺少定时监控结构：${required}`);
  assert.ok(collectorJs.includes("api.request('gate0-monitor-schedule'"));
  assert.ok(collectorJs.includes("api.request('gate0-monitor-makeup'"));
  assert.ok(collectorJs.includes('手动采集不改变定时周期') || collectorHtml.includes('手动采集不改变定时周期'));
  assert.ok(desktopMain.includes('enqueueDueMonitorTasks'));
  assert.ok(desktopMain.includes('enqueueOverdueMakeup'));
  assert.ok(collectorJs.includes('人工审核'));
});

test('运行校准提供终止、释放异常占用和重新采集且不覆盖旧证据', () => {
  for (const required of [
    'id="terminate-current-run"', 'id="repair-run-occupancy"', 'id="retry-failed-batch"',
    "api.request('gate0-terminate-run'", "api.request('gate0-repair-occupancy'",
    "api.request('gate0-retry-last-failed-batch'", '旧证据保留',
  ]) assert.ok(collectorHtml.includes(required) || collectorJs.includes(required) || desktopMain.includes(required), `缺少运行校准能力：${required}`);
  assert.ok(desktopMain.includes('reconcileStaleGate0Run'));
  assert.ok(desktopMain.includes("String(item.reason || '').includes('上次程序在运行中退出')"));
  assert.ok(desktopMain.includes('shouldPauseRepeatedFailure'));
  assert.ok(desktopMain.includes('相同系统错误已连续出现，剩余任务已安全暂停'));
  assert.ok(desktopMain.includes('const stopPending = Boolean(activeItem && gate0QueueProcessing)'));
  assert.ok(collectorJs.includes('当前步骤安全结束后会开放重新采集'));
  assert.ok(desktopMain.includes('runRecoveryFixesSmokeTest'));
  assert.ok(desktopMain.includes('stage5-recovery-smoke-results.json'));
  assert.ok(desktopMain.includes("closeGate0Run(run, manuallyStopped ? 'CANCELLED_BY_USER' : 'FAILED_SAFE'"));
  for (const id of ['terminate-current-run', 'repair-run-occupancy', 'retry-failed-batch']) {
    assert.equal((collectorHtml.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, `${id} 应只有一个`);
  }
});

test('采集完成提醒、隔离端口和人工填价重试都按稳定性口径收口', () => {
  assert.ok(desktopMain.includes("const { app, BaseWindow, WebContentsView, ipcMain, dialog, session, Notification }"));
  assert.ok(desktopMain.includes("showCollectionNotification(title, body)"));
  assert.ok(desktopMain.includes("倒狗采集完成：有事项需要处理"));
  assert.ok(desktopMain.includes("倒狗采集已完成"));
  assert.ok(desktopMain.includes("COLLECTOR_SMOKE_MODE ? DEFAULT_SMOKE_BACKEND_PORT : 8765"));
  assert.ok(desktopMain.includes("manual-exception:${manualTarget}"));
  assert.ok(desktopMain.includes("manual-adjustment:${manualTarget}"));
  assert.ok(desktopMain.includes("observationSyncError"));
  assert.ok(collectorJs.includes("result.warning"));
});

test('所有本地工作页提供统一返回导航并区分观察价与正式价', () => {
  const baseHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'templates', 'base.html'), 'utf8');
  assert.ok(baseHtml.includes('data-global-workbench-nav'));
  assert.ok(baseHtml.includes('data-workbench-back'));
  assert.ok(appJs.includes('fallbackWorkbenchRoute'));
  assert.ok(appJs.includes('saveWorkbenchViewState'));
  assert.ok(webSource.includes('待审观察价'));
  assert.ok(webSource.includes('正式基准'));
  assert.ok(webSource.includes('当前正式价：'));
});

test('保存监控商品会幂等关联商品记录且不提供加入旧入口', () => {
  assert.ok(desktopMain.includes('ensureMonitorProduct(task)'));
  assert.ok(desktopMain.includes('/api/monitor-products/ensure'));
  assert.ok(collectorJs.includes('已自动进入商品记录'));
  assert.ok(!toolbarHtml.includes('id="add-current"'));
  assert.ok(!desktopMain.includes("action === 'add-current'"));
});

test('审核主界面仅保留必要字段、三动作和可编辑价格池', () => {
  for (const id of ['review-detail-view', 'review-detail-back', 'review-candidate-cards', 'review-price-pool']) assert.ok(collectorHtml.includes(`id="${id}"`));
  for (const removed of ['review-manual-price-panel', 'review-not-included-section', 'review-retry-ingest', 'review-status-filter']) assert.equal(collectorHtml.includes(`id="${removed}"`), false);
  for (const action of ["['APPROVE','通过']", "['REJECT','不通过']", "['DELETE','人工删除']"]) assert.ok(collectorJs.includes(action));
  assert.ok(collectorJs.includes('candidate-review-price'));
  assert.ok(collectorJs.includes("api.request('gate0-price-pool-action'"));
  assert.equal(collectorJs.includes('data-restore-rule'), false);
});

test('当前审核只显示未完成轮次且保留返回定位', () => {
  assert.ok(collectorJs.includes("filter(review => review.status === 'PENDING_REVIEW')"));
  assert.ok(collectorJs.includes('model.activeCandidate'));
  assert.ok(collectorJs.includes('candidateKey: event.target.dataset.candidateKey'));
  assert.ok(desktopMain.includes('reviewReturnContext'));
});

test('旧平台树和顶栏平台快捷继续隐藏', () => {
  assert.ok(collectorHtml.includes('workspace-model.js'));
  assert.equal(toolbarHtml.includes('data-platform='), false);
  assert.ok(toolbarHtml.includes('监控工作台'));
  assert.ok(!toolbarHtml.includes('监控工作区'));
  assert.ok(!toolbarHtml.includes(['加入', '观察池'].join('')));
});

test('固定左侧平台总栏启用四个平台并在中央主区打开', () => {
  assert.ok(webSource.includes('class="platform-menu"'));
  assert.ok(webSource.includes('data-platform-open="pinduoduo"'));
  assert.ok(webSource.includes('/desktop-action/open-platform?platform=pinduoduo'));
  assert.ok(webSource.includes('data-platform-open="taobao"'));
  assert.ok(webSource.includes('/desktop-action/open-platform?platform=taobao'));
  assert.ok(webSource.includes('data-platform-open="douyin"'));
  assert.ok(webSource.includes('/desktop-action/open-platform?platform=douyin'));
  assert.ok(webSource.includes('data-platform-open="xiaohongshu"'));
  assert.ok(webSource.includes('/desktop-action/open-platform?platform=xiaohongshu'));
  assert.ok(webSource.includes('夹具可用·实网待验'));
  assert.equal((webSource.match(/class="platform-menu-item" type="button" disabled/g) || []).length, 0);
  for (const label of ['拼多多', '淘宝', '抖音', '小红书']) assert.ok(webSource.includes(label));
  assert.ok(desktopMain.includes('function openPlatform(platformId)'));
  assert.ok(desktopMain.includes("parsed.pathname === '/desktop-action/open-platform'"));
  assert.ok(desktopMain.includes("openPlatform(parsed.searchParams.get('platform'))"));
  assert.ok(desktopMain.includes('showMarketPanel(true)'));
  assert.ok(desktopMain.includes('if (open) collectorPanelOpen = false'));
  assert.ok(desktopMain.indexOf('addChildView(researchView)') < desktopMain.indexOf('addChildView(marketView)'));
  assert.ok(desktopMain.includes('REVIEW_ONLY_MODE || COLLECTOR_SMOKE_MODE'));
});

test('商品记录等级菜单默认收起并由独立按钮持久化控制', () => {
  assert.ok(webSource.includes('aria-expanded="false" aria-controls="record-level-menu"'));
  assert.ok(webSource.includes('id="record-level-menu" hidden'));
  assert.ok(webSource.includes('data-record-current-level'));
  assert.ok(appJs.includes("const recordMenuStateKey = 'daogou-record-menu-expanded'"));
  assert.ok(appJs.includes('setRecordMenuExpanded(storedExpanded, false)'));
  assert.ok(appJs.includes('recordLevelMenu.hidden = !expanded'));
  assert.ok(appJs.includes("expanded ? '收起商品等级' : '展开商品等级'"));
  assert.ok(appJs.includes("recordToggle.addEventListener('keydown'"));
  assert.ok(appJs.includes("['Enter', ' '].includes(event.key)"));
  assert.ok(appJs.includes('event.preventDefault()'));
});

test('五个未来能力只提供无副作用规划页与返回路径', () => {
  assert.ok(webSource.includes('workspace not in {"records", "collector", "api", "ai", "copy", "image", "video"}'));
  assert.ok(webSource.includes('data-planning-workspace'));
  assert.ok(webSource.includes('规划中，尚未启用'));
  for (const label of ['API接口', 'AI助手', '文案生成', '图片生成', '视频生成']) assert.ok(webSource.includes(label));
  for (const forbidden of ['API Key', 'Token', '模型调用', '不会生成文案']) assert.ok(webSource.includes(forbidden));
  assert.ok(webSource.includes('返回商品记录'));
  assert.ok(desktopMain.includes("for (const workspace of ['api', 'ai', 'copy', 'image', 'video'])"));
});

test('电商网页缩放与主动收起控件只在浏览场景保留', () => {
  for (const control of ['id="zoom-out"', 'id="zoom-reset"', 'id="zoom-in"', 'id="close-market"']) {
    assert.ok(toolbarHtml.includes(control), `缺少顶栏控件：${control}`);
  }
  assert.ok(toolbarHtml.includes('id="market-tools"'));
  assert.ok(toolbarHtml.includes('返回工作台'));
  assert.ok(toolbarHtml.includes('toolbar-brand-zone'));
  assert.ok(!toolbarHtml.includes('id="collector"'));
});

test('小窗口使用单主区且冻结平台、AI与调试工具均对用户隐藏', () => {
  assert.match(collectorCss, /@media\s*\(max-width:\s*760px\)/);
  assert.ok(collectorHtml.includes('class="workspace-sidebar" aria-label="平台与监控商品" hidden'));
  assert.ok(collectorHtml.includes('class="advanced-tools" hidden'));
  assert.ok(collectorHtml.includes('class="legacy-tools" hidden'));
  assert.ok(collectorHtml.includes('<details class="ai-reserve">'));
});
