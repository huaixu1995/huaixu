const { app, BaseWindow, WebContentsView, ipcMain, dialog, session, Notification } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const { CollectorStore } = require('../modules/collector/store');
const { CollectorController } = require('../modules/collector/controller');
const { Gate0Controller } = require('../modules/collector/gate0-controller');
const { createPlatformAdapter } = require('../modules/collector/adapters/registry');
const {
  buildRunOutcome,
  resolveFormalBaseline,
  QUEUE_STATUS,
} = require('../modules/collector/gate0-run-queue');
const { assessExtraction } = require('../modules/collector/evaluator');
const { buildExtractionScript } = require('../modules/collector/page-scripts');
const { calculateViewLayout, nextZoomScale } = require('./view-layout');
const { buildReviewPanelModel } = require('../modules/collector/review-panel-model');
const { TERMINAL_QUEUE_STATUSES, buildObservationEvent } = require('../modules/collector/observation-event');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PROFILE_DIR = path.join(PROJECT_ROOT, 'browser-profile');
const COLLECTOR_SMOKE_MODE = process.argv.includes('--smoke-collector');
// 桌面验收默认使用随进程变化的独立端口，避免误连正在运行的正式服务。
const DEFAULT_SMOKE_BACKEND_PORT = 18000 + (process.pid % 10000);
const BACKEND_PORT = Number(process.env.DAOGOU_BACKEND_PORT || (COLLECTOR_SMOKE_MODE ? DEFAULT_SMOKE_BACKEND_PORT : 8765));
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;
const TOOLBAR_HEIGHT = 48;
const MOBILE_USER_AGENT = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;
const ZOOM_STEP = 0.1;
const RECOVERY_FIXES_SMOKE_MODE = process.argv.includes('--smoke-recovery-fixes');
const REAL_COLLECTOR_DATA_DIR = path.join(PROJECT_ROOT, 'data', 'collector');
const ISOLATED_SMOKE_DATA_DIR = COLLECTOR_SMOKE_MODE && process.env.DAOGOU_SMOKE_COLLECTOR_DATA_DIR
  ? path.resolve(process.env.DAOGOU_SMOKE_COLLECTOR_DATA_DIR)
  : '';
const ISOLATED_SMOKE_DATABASE_PATH = COLLECTOR_SMOKE_MODE && process.env.DAOGOU_SMOKE_DATABASE_PATH
  ? path.resolve(process.env.DAOGOU_SMOKE_DATABASE_PATH)
  : '';
if (COLLECTOR_SMOKE_MODE && (!ISOLATED_SMOKE_DATA_DIR || !ISOLATED_SMOKE_DATABASE_PATH
  || ISOLATED_SMOKE_DATA_DIR.toLowerCase() === REAL_COLLECTOR_DATA_DIR.toLowerCase()
  || ISOLATED_SMOKE_DATABASE_PATH.toLowerCase() === path.join(PROJECT_ROOT, 'data', 'daogou.sqlite3').toLowerCase())) {
  throw new Error('桌面验收必须明确指定隔离数据库和隔离采集目录');
}
const COLLECTOR_DATA_DIR = COLLECTOR_SMOKE_MODE
  ? (ISOLATED_SMOKE_DATA_DIR || path.join(PROFILE_DIR, 'collector-smoke-data'))
  : REAL_COLLECTOR_DATA_DIR;
const REVIEW_ONLY_MODE = process.argv.includes('--review-only');
const OPEN_REVIEW_ARGUMENT = process.argv.find((item) => item.startsWith('--open-review='))?.slice('--open-review='.length) || '';
const GATE0_PROBE_FILE = process.env.DAOGOU_GATE0_PROBE_FILE
  || process.argv.find((item) => item.startsWith('--gate0-probe-file='))?.slice('--gate0-probe-file='.length)
  || '';
const MONITOR_BATCH_ARGUMENT = process.argv.find((item) => item.startsWith('--monitor-batch='))?.slice('--monitor-batch='.length) || '';
const EXIT_AFTER_MONITOR_BATCH = process.argv.includes('--exit-after-monitor-batch');
if (COLLECTOR_SMOKE_MODE) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
}

const PLATFORM_URLS = {
  taobao: 'https://www.taobao.com/',
  pinduoduo: 'https://mobile.yangkeduo.com/',
  jd: 'https://www.jd.com/',
  douyin: 'https://www.douyin.com/search/',
  xiaohongshu: 'https://www.xiaohongshu.com/explore',
};

fs.mkdirSync(PROFILE_DIR, { recursive: true });
if (COLLECTOR_SMOKE_MODE) {
  fs.mkdirSync(COLLECTOR_DATA_DIR, { recursive: true });
  if (!ISOLATED_SMOKE_DATA_DIR) {
    for (const name of ['state.json', 'gate0-state.json', 'gate0-monitor-tasks.json', 'gate0-run-queue.json']) {
      const source = path.join(REAL_COLLECTOR_DATA_DIR, name);
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(COLLECTOR_DATA_DIR, name));
    }
  }
}
app.setPath('userData', COLLECTOR_SMOKE_MODE
  ? path.resolve(process.env.DAOGOU_SMOKE_USER_DATA_DIR || path.join(PROFILE_DIR, 'collector-smoke'))
  : PROFILE_DIR);
app.commandLine.appendSwitch('lang', 'zh-CN');
const hasSingleInstanceLock = app.requestSingleInstanceLock();

let mainWindow = null;
let toolbarView = null;
let marketView = null;
let researchView = null;
let startupSmokeStage = 'NOT_STARTED';
let collectorView = null;
let backendProcess = null;
let desktopUserAgent = '';
let marketPageScale = 1;
let marketPanelOpen = false;
let collectorPanelOpen = false;
let pendingCollectorContext = { productName: '', mode: '', tab: '', filter: '' };
let collectorController = null;
let gate0Controller = null;
let collectorPollTimer = null;
let gate0QueueProcessing = false;
let gate0StopRequested = false;
let gate0OpenedAt = '';
let reviewReturnContext = null;

function markStartupSmokeStage(stage) {
  startupSmokeStage = stage;
  if (!COLLECTOR_SMOKE_MODE || !ISOLATED_SMOKE_DATA_DIR) return;
  fs.writeFileSync(path.join(ISOLATED_SMOKE_DATA_DIR, 'smoke-progress.json'), `${JSON.stringify({
    stage: startupSmokeStage,
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8');
}

function detectPlatform(urlText) {
  try {
    const hostname = new URL(urlText).hostname;
    if (hostname.includes('taobao.com') || hostname.includes('tmall.com')) return '淘宝';
    if (hostname.includes('yangkeduo.com') || hostname.includes('pinduoduo.com')) return '拼多多';
    if (hostname.includes('jd.com')) return '京东';
    if (hostname.includes('douyin.com')) return '抖音';
    if (hostname.includes('xiaohongshu.com')) return '小红书';
  } catch (_) {
    return '市场';
  }
  return '市场';
}

async function backendIsReady() {
  try {
    const response = await fetch(`${BACKEND_URL}/health`, { signal: AbortSignal.timeout(800) });
    if (!response.ok) return false;
    if (COLLECTOR_SMOKE_MODE) {
      const health = await response.json();
      return path.resolve(health.databasePath || '').toLowerCase() === ISOLATED_SMOKE_DATABASE_PATH.toLowerCase()
        && path.resolve(health.collectorDataDir || '').toLowerCase() === ISOLATED_SMOKE_DATA_DIR.toLowerCase();
    }
    return true;
  } catch (_) {
    return false;
  }
}

function findPython() {
  const candidates = [];
  if (process.env.DAOGOU_PYTHON) candidates.push({ command: process.env.DAOGOU_PYTHON, prefix: [] });
  candidates.push({ command: 'python', prefix: [] });
  candidates.push({ command: 'py', prefix: ['-3'] });
  candidates.push({
    command: path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python', 'python.exe'),
    prefix: [],
  });

  for (const candidate of candidates) {
    const check = spawnSync(candidate.command, [...candidate.prefix, '--version'], {
      windowsHide: true,
      encoding: 'utf8',
    });
    if (check.status === 0) return candidate;
  }
  return null;
}

async function ensureBackend() {
  if (await backendIsReady()) return;
  const python = findPython();
  if (!python) throw new Error('未找到Python运行环境，无法启动本地研究数据库。');

  const backendArguments = [...python.prefix, 'run.py', '--no-browser', '--port', String(BACKEND_PORT)];
  if (ISOLATED_SMOKE_DATABASE_PATH) backendArguments.push('--database', ISOLATED_SMOKE_DATABASE_PATH);
  if (ISOLATED_SMOKE_DATA_DIR) backendArguments.push('--collector-data-dir', ISOLATED_SMOKE_DATA_DIR);
  backendProcess = spawn(
    python.command,
    backendArguments,
    { cwd: PROJECT_ROOT, windowsHide: true, stdio: 'ignore' },
  );

  for (let index = 0; index < 40; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (await backendIsReady()) return;
    if (backendProcess.exitCode !== null) break;
  }
  throw new Error('本地研究服务启动失败，请检查8765端口或运行环境。');
}

function navigationState() {
  if (!marketView || marketView.webContents.isDestroyed()) return {};
  const history = marketView.webContents.navigationHistory;
  return {
    url: marketView.webContents.getURL(),
    title: marketView.webContents.getTitle(),
    canGoBack: history.canGoBack(),
    canGoForward: history.canGoForward(),
    loading: marketView.webContents.isLoading(),
    platform: COLLECTOR_SMOKE_MODE && marketPanelOpen
      ? '拼多多'
      : detectPlatform(marketView.webContents.getURL()),
    zoomPercent: Math.round(marketPageScale * 100),
    marketOpen: marketPanelOpen,
    collectorOpen: collectorPanelOpen,
    reviewReturnAvailable: Boolean(reviewReturnContext),
  };
}

function sendNavigationState() {
  const state = navigationState();
  if (toolbarView && !toolbarView.webContents.isDestroyed()) {
    toolbarView.webContents.send('market-state', state);
  }
  if (researchView && !researchView.webContents.isDestroyed()) {
    researchView.webContents.executeJavaScript(
      `window.dispatchEvent(new CustomEvent('daogou-market-state', { detail: ${JSON.stringify(state)} }))`,
    ).catch(() => {});
  }
  sendCollectorState();
}

function layoutViews() {
  if (!mainWindow) return;
  const bounds = mainWindow.getContentBounds();
  const layout = calculateViewLayout(bounds.width, bounds.height, {
    toolbarHeight: TOOLBAR_HEIGHT,
    collectorOpen: collectorPanelOpen,
    marketOpen: marketPanelOpen,
    menuWidth: 248,
  });
  toolbarView.setBounds(layout.toolbar);
  const { visible: marketVisible, ...marketBounds } = layout.market;
  marketView.setBounds(marketBounds);
  marketView.setVisible(marketVisible);
  researchView.setBounds(layout.research);
  if (collectorView) {
    const { visible, ...collectorBounds } = layout.collector;
    collectorView.setBounds(collectorBounds);
    collectorView.setVisible(visible);
  }
}

function sendCollectorState() {
  if (!collectorController || !collectorView || collectorView.webContents.isDestroyed()) return;
  collectorView.webContents.send('collector-state', {
    ...collectorController.state(),
    gate0: gate0Controller?.state() || { running: false, run: null },
  });
}

function showCollectorPanel(open = true) {
  if (open) marketPanelOpen = false;
  collectorPanelOpen = open;
  layoutViews();
  sendNavigationState();
}

function showMarketPanel(open = true) {
  if (open) collectorPanelOpen = false;
  marketPanelOpen = open;
  layoutViews();
  sendNavigationState();
}

function sendCollectorContext() {
  if (!collectorView || collectorView.webContents.isDestroyed()) return;
  const tasks = gate0Controller?.state()?.monitorTasks?.tasks || [];
  const task = pendingCollectorContext.productName
    ? tasks.find((item) => item.standardProductName === pendingCollectorContext.productName)
    : null;
  collectorView.webContents.send('collector-context', {
    ...pendingCollectorContext,
    taskId: task?.id || '',
  });
}

function syncResearchWorkspace(target = researchView?.webContents.getURL() || '') {
  try {
    const parsed = new URL(target);
    if (!target.startsWith(BACKEND_URL)) return;
    if (parsed.pathname === '/products' && parsed.searchParams.get('workspace') === 'collector') {
      pendingCollectorContext = {
        taskId: parsed.searchParams.get('taskId') || '',
        reviewId: parsed.searchParams.get('reviewId') || '',
        runId: parsed.searchParams.get('runId') || '',
        productName: parsed.searchParams.get('product') || '',
        mode: parsed.searchParams.get('mode') || '',
        tab: parsed.searchParams.get('tab') || '',
        filter: parsed.searchParams.get('filter') || '',
      };
      showCollectorPanel(true);
      showMarketPanel(false);
      sendCollectorContext();
    } else if (parsed.pathname === '/'
      || parsed.pathname === '/home'
      || parsed.pathname === '/products'
      || parsed.pathname.startsWith('/products/')
      || parsed.pathname === '/selections'
      || parsed.pathname.startsWith('/selections/')
      || parsed.pathname === '/alerts'
      || parsed.pathname === '/ledger'
      || parsed.pathname === '/purchases'
      || parsed.pathname.startsWith('/purchases/')
      || parsed.pathname === '/account') {
      pendingCollectorContext = { productName: '', mode: '', tab: '', filter: '' };
      showCollectorPanel(false);
      showMarketPanel(false);
    }
  } catch (_) {
    // 非本地工作台地址不参与主从布局切换。
  }
}

function sendCollectorMessage(text, error = false) {
  if (collectorView && !collectorView.webContents.isDestroyed()) {
    collectorView.webContents.send('collector-message', { text, error });
  }
}

async function readFormalPriceHistory(standardProductName, monitorTaskId = '') {
  const name = String(standardProductName || '').trim();
  const taskId = String(monitorTaskId || '').trim();
  if (!name && !taskId) throw new Error('缺少商品身份');
  const response = await fetch(`${BACKEND_URL}/api/product-history?name=${encodeURIComponent(name)}&monitor_task_id=${encodeURIComponent(taskId)}`);
  if (!response.ok) throw new Error('正式价格历史读取失败');
  return response.json();
}

async function writeObservationEvent(event) {
  if (!event) return null;
  const response = await fetch(`${BACKEND_URL}/api/detection-events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event),
  });
  if (!response.ok) throw new Error(`右侧检测事件写入失败（${response.status}）`);
  return response.json();
}

function showCollectionNotification(title, body) {
  if (COLLECTOR_SMOKE_MODE || !Notification.isSupported()) return false;
  const notification = new Notification({ title, body, silent: false });
  notification.on('click', () => {
    mainWindow?.show();
    mainWindow?.focus();
    showCollectorPanel(true);
  });
  notification.show();
  return true;
}

async function writeReviewPriceAction(payload) {
  const response = await fetch(`${BACKEND_URL}/api/review-price-actions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`正式价格写入失败（${response.status}）：${detail.slice(0, 180)}`);
  }
  const result = await response.json();
  return result.action;
}

async function syncReviewObservationEvents(reviewId) {
  const queueState = gate0Controller.queueStore.snapshot();
  const review = queueState.reviews.find((entry) => entry.id === reviewId);
  if (!review) return [];
  const tasks = new Map(gate0Controller.taskStore.snapshot().tasks.map((task) => [task.id, task]));
  const synced = [];
  const errors = [];
  for (const item of queueState.items.filter((entry) => (review.queueItemIds || []).includes(entry.id) && entry.runId)) {
    const task = tasks.get(item.taskId) || { id: item.taskId, standardProductName: item.standardProductName };
    const run = gate0Controller.store.getRun(item.runId) || { id: item.runId, monitorTaskId: item.taskId };
    try {
      if (await trySyncQueueItemObservation(item, task, run, queueState)) synced.push(item.runId);
    } catch (error) {
      errors.push({ runId: item.runId, error: error.message });
    }
  }
  return { synced, errors };
}

async function poolRequest(data) {
  const response = await fetch(`${BACKEND_URL}/api/price-pool`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  if (!response.ok) throw new Error(`价格池保存失败：${await response.text()}`);
  return response.json();
}

async function syncDismissedDetectionIssues() {
  const items = gate0Controller?.queueStore.snapshot().items || [];
  const runIds = [...new Set(items.filter(item => item.status === 'DISMISSED' && item.runId)
    .map(item => item.runId))];
  const failures = [];
  for (const runId of runIds) {
    try {
      const response = await fetch(`${BACKEND_URL}/api/detection-issues/handle`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ run_id: runId, confirmed_by_user: true }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (_) { failures.push(runId); }
  }
  return failures;
}

async function tryAutoIngestReview(reviewId, manualCandidate = null) {
  // 只有本次明确人工点击通过才触发；采集结束和启动协调不能写池。
  if (!manualCandidate) return { ingested: false };
  const review = gate0Controller.queueStore.snapshot().reviews.find(entry => entry.id === reviewId);
  if (!review || review.status === 'SUPERSEDED') throw new Error('该审核轮次已退出');
  const saved = (review.candidateReviews || []).find(entry => entry.runId === manualCandidate.runId
    && entry.candidateId === manualCandidate.candidateId && entry.decision === 'APPROVE');
  if (!saved) throw new Error('尚无本候选的人工通过记录');
  const task = gate0Controller.taskStore.snapshot().tasks.find(entry => entry.id === review.taskId);
  const product = (await ensureMonitorProduct(task)).product;
  const run = gate0Controller.store.getRun(saved.runId);
  const candidate = run?.candidates.find(entry => entry.id === saved.candidateId);
  const pool = await poolRequest({ action: 'APPROVE', confirmed_by_user: true,
    action_key: `approve:${review.id}:${saved.runId}:${saved.candidateId}`, product_id: product.id,
    review_id: review.id, price_cents: saved.priceMinor, source_url: candidate?.url,
    source_platform: review.platform,
  });
  gate0Controller.queueStore.markPoolApplied(review.id, manualCandidate, pool, gate0Controller.store.load());
  return { ingested: true, pool };
}

async function ensureMonitorProduct(task) {
  if (!task) throw new Error('监控商品不存在');
  const response = await fetch(`${BACKEND_URL}/api/monitor-products/ensure`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      monitorTaskId: task.id,
      standardProductName: task.standardProductName,
      brandOrStudio: task.brandOrStudio,
      watchLevel: task.watchLevel || 'C',
      platform: task.platform || 'PINDUODUO',
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`商品记录自动关联失败（${response.status}）：${detail.slice(0, 160)}`);
  }
  return response.json();
}

async function syncMonitorProducts() {
  const tasks = gate0Controller?.state()?.monitorTasks?.tasks || [];
  for (const task of tasks) await ensureMonitorProduct(task);
}

async function syncQueueItemObservation(item, task, run, queueState = null) {
  if (!item?.runId || !TERMINAL_QUEUE_STATUSES.has(item.status)) return null;
  const state = queueState || gate0Controller.queueStore.snapshot();
  const review = state.reviews.find((entry) => entry.id === item.reviewId) || {};
  return writeObservationEvent(buildObservationEvent({ item, task, run, review }));
}

async function trySyncQueueItemObservation(item, task, run, queueState = null) {
  try {
    return await syncQueueItemObservation(item, task, run, queueState);
  } catch (error) {
    sendCollectorMessage(`本次采集状态已保留，右侧检测记录稍后重试：${error.message}`, true);
    return null;
  }
}

async function syncTerminalObservationEvents() {
  if (!gate0Controller) return [];
  const queueState = gate0Controller.queueStore.snapshot();
  const tasks = new Map(gate0Controller.taskStore.snapshot().tasks.map((task) => [task.id, task]));
  const synced = [];
  const errors = [];
  for (const item of queueState.items.filter((entry) => entry.runId && TERMINAL_QUEUE_STATUSES.has(entry.status))) {
    const task = tasks.get(item.taskId) || { id: item.taskId, standardProductName: item.standardProductName };
    const run = gate0Controller.store.getRun(item.runId) || { id: item.runId, monitorTaskId: item.taskId };
    try {
      if (await trySyncQueueItemObservation(item, task, run, queueState)) synced.push(item.runId);
    } catch (error) {
      errors.push({ runId: item.runId, error: error.message });
    }
  }
  return { synced, errors };
}

async function reconcileCandidateReviewState(reviewId = '', forceEventSync = false) {
  if (!gate0Controller) return { changed: false, results: [], syncedRunIds: [] };
  const result = gate0Controller.reconcileCandidateReviews(reviewId);
  const queueState = gate0Controller.queueStore.snapshot();
  const tasks = new Map(gate0Controller.taskStore.snapshot().tasks.map((task) => [task.id, task]));
  const taskChangedReviewIds = new Set(result.taskResults.filter((entry) => entry.changed).map((entry) => entry.reviewId));
  const wantedReviewIds = new Set(result.results.filter((entry) => (
    !entry.skipped && (forceEventSync || entry.changed || taskChangedReviewIds.has(entry.reviewId))
  )).map((entry) => entry.reviewId));
  const syncedRunIds = [];
  for (const item of queueState.items.filter((entry) => wantedReviewIds.has(entry.reviewId) && entry.runId)) {
    const task = tasks.get(item.taskId) || { id: item.taskId, standardProductName: item.standardProductName };
    const run = gate0Controller.store.getRun(item.runId) || { id: item.runId, monitorTaskId: item.taskId };
    try {
      if (await trySyncQueueItemObservation(item, task, run, queueState)) syncedRunIds.push(item.runId);
    } catch (error) {
      syncedRunIds.push(`ERROR:${item.runId}:${error.message}`);
    }
  }
  return { ...result, syncedRunIds };
}

async function buildQueueReviewPanel(reviewId) {

  await reconcileCandidateReviewState(reviewId);
  const queueState = gate0Controller?.queueStore.snapshot();
  const review = queueState?.reviews.find((entry) => entry.id === reviewId);
  if (!review) throw new Error('统一审核项不存在');
  const refs = Array.isArray(review.candidateRefs) ? review.candidateRefs : [];
  const runs = [...new Set([...(review.runIds || []), ...refs.map((entry) => entry.runId)])]
    .map((runId) => gate0Controller.store.getRun(runId))
    .filter(Boolean);
  const history = await readFormalPriceHistory(review.standardProductName);
  const task = gate0Controller.taskStore.snapshot().tasks.find(entry => entry.id === review.taskId);
  const product = (await ensureMonitorProduct(task)).product;
  const poolResponse = await fetch(`${BACKEND_URL}/api/price-pool?product_id=${product.id}`);
  if (!poolResponse.ok) throw new Error('读取价格池失败');
  const pool = await poolResponse.json();
  return { ...buildReviewPanelModel({ review, runs, history, exclusions: queueState.candidateExclusions || [] }),
    productId: product.id, pool, brand: task.brandOrStudio || task.brandAnchor || '', coreProductName: task.coreProductName || task.productKeyword || task.standardProductName };
}

async function reconcileFormalMonitoringState() {
  if (!gate0Controller) return [];
  const tasks = gate0Controller.taskStore.snapshot().tasks;
  const reconciled = [];
  for (const task of tasks) {
    const history = await readFormalPriceHistory(task.standardProductName);
    const baseline = resolveFormalBaseline(task, history, {
      ...gate0Controller.store.load(),
      queueReviews: gate0Controller.queueStore.snapshot().reviews,
      queueItems: gate0Controller.queueStore.snapshot().items,
    });
    const legacyClosed = gate0Controller.store.closePendingReviewsForUnchangedPrice(task, baseline);
    const queueClosed = gate0Controller.queueStore.reconcileBaseline(task, baseline);
    if (legacyClosed.length || queueClosed.length) {
      gate0Controller.taskStore.reconcileUnchanged(task.id, baseline);
      reconciled.push({ taskId: task.id, baseline, legacyClosed, queueClosed });
    }
  }
  if (reconciled.length) gate0Controller.emitState();
  return reconciled;
}

function activeGate0RunNeedsBrowser() {
  const run = gate0Controller?.store.getActiveRun();
  if (!run) return null;
  const exclusiveStatuses = new Set([
    'RUNNING', 'SEARCH_READY_FOR_PROBE', 'PAUSED', 'PAUSED_FOR_USER',
    'SKU_PROBED_REVIEW_REQUIRED', 'CANDIDATE_REVIEW_RECORDED_CONTINUING_TOPK',
  ]);
  return exclusiveStatuses.has(run.status) ? run : null;
}

function closeGate0Run(run, status, reason) {
  if (!run?.id) return null;
  return gate0Controller.store.closeRun(run.id, status, reason);
}

function reconcileStaleGate0Run() {
  const run = gate0Controller?.store.getActiveRun();
  if (!run) return null;
  const queue = gate0Controller.queueStore.snapshot();
  const linkedByRunId = [...queue.items].reverse().find((item) => item.runId === run.id);
  const recoveredInterruptedItem = [...queue.items].reverse().find((item) => (
    run.monitorTaskId
    && item.taskId === run.monitorTaskId
    && item.status === QUEUE_STATUS.FAILED
    && String(item.reason || '').includes('上次程序在运行中退出')
  ));
  const linked = linkedByRunId || recoveredInterruptedItem;
  const isLive = linked?.status === QUEUE_STATUS.RUNNING && queue.activeItemId === linked.id;
  if (isLive || !linked || ![QUEUE_STATUS.FAILED, QUEUE_STATUS.CANCELLED].includes(linked.status)) return null;
  return closeGate0Run(run, 'RECOVERED_AFTER_INTERRUPTION', `检测到对应队列已${linked.status === QUEUE_STATUS.CANCELLED ? '取消' : '失败'}，启动时已自动释放异常占用；旧证据保留，未写入正式价格`);
}

function assertGate0RunNotStopped() {
  if (!gate0StopRequested) return;
  const error = new Error('用户已终止本轮采集；旧证据保留，未写入正式价格');
  error.code = 'GATE0_MANUAL_STOP';
  throw error;
}

async function processGate0RunQueue() {
  if (gate0QueueProcessing) throw new Error('串行运行队列正在执行，请等待当前商品完成');
  if (collectorController?.running) throw new Error('旧版采集任务正在占用当前浏览器，请等待其完成');
  gate0QueueProcessing = true;
  const processed = [];
  let pausedForUser = null;
  let repeatedFailure = { reason: '', count: 0 };
  const shouldPauseRepeatedFailure = (outcome) => {
    if (outcome.status !== QUEUE_STATUS.FAILED) {
      repeatedFailure = { reason: '', count: 0 };
      return false;
    }
    const reason = String(outcome.reason || '未知系统错误');
    repeatedFailure = repeatedFailure.reason === reason
      ? { reason, count: repeatedFailure.count + 1 }
      : { reason, count: 1 };
    return repeatedFailure.count >= 2;
  };
  try {
    while (true) {
      const item = gate0Controller.queueStore.startNext();
      if (!item) break;
      gate0Controller.emitState();
      const task = gate0Controller.taskStore.snapshot().tasks.find((entry) => entry.id === item.taskId);
      if (!task) {
        const outcome = { status: QUEUE_STATUS.FAILED, reason: '监控商品已不存在', runId: '' };
        gate0Controller.queueStore.finish(item.id, outcome);
        processed.push({ queueItemId: item.id, outcome });
        continue;
      }
      try {
        assertGate0RunNotStopped();
        const history = await readFormalPriceHistory(task.standardProductName);
        const baseline = resolveFormalBaseline(task, history, {
          ...gate0Controller.store.load(),
          queueReviews: gate0Controller.queueStore.snapshot().reviews,
          queueItems: gate0Controller.queueStore.snapshot().items,
        });
        gate0Controller.store.closePendingReviewsForUnchangedPrice(task, baseline);
        gate0Controller.queueStore.reconcileBaseline(task, baseline);
        const input = gate0Controller.monitorTaskInput(task.id);
        const result = await runVisibleGate0Probe(input);
        assertGate0RunNotStopped();
        const run = gate0Controller.store.getActiveRun();
        const outcome = buildRunOutcome({ task, run, result, baseline });
        let finished = gate0Controller.queueStore.finish(item.id, outcome);
        if (finished.reviewId) {
          await reconcileCandidateReviewState(finished.reviewId);
          await tryAutoIngestReview(finished.reviewId);
          finished = gate0Controller.queueStore.snapshot().items.find((entry) => entry.id === item.id) || finished;
        }
        gate0Controller.taskStore.complete(task.id, {
          status: String(finished.formalPriceWriteStatus || '').startsWith('INGESTED') ? 'AUTO_INGESTED_AFTER_REVIEW' : (result?.status || finished.status),
          queueStatus: finished.status,
          runId: run?.id || '',
          lowestPriceMinor: finished.lowestPriceMinor,
          priceComparison: finished.comparison || null,
          reason: finished.reason,
        });
        try {
          await trySyncQueueItemObservation(finished, task, run || { id: finished.runId, monitorTaskId: task.id });
        } catch (syncError) {
          sendCollectorMessage(`采集结果已保存，但左侧提醒同步失败：${syncError.message}。可稍后重开软件自动重试。`, true);
        }
        processed.push({ queueItemId: item.id, outcome });
        if (outcome.status !== QUEUE_STATUS.NEEDS_USER_AUTH) closeGate0Run(run, `CLOSED_${finished.status}`, `${finished.reason}；本轮运行锁已释放`);
        gate0Controller.emitState();
        if (shouldPauseRepeatedFailure(outcome)) {
          gate0Controller.queueStore.cancelQueued(`相同系统错误已连续出现，剩余任务已安全暂停：${outcome.reason}`);
          pausedForUser = {
            queueItemId: item.id, taskId: task.id, runId: run?.id || '',
            reason: `相同系统错误连续出现，已暂停剩余批次：${outcome.reason}`,
          };
          gate0Controller.emitState();
          break;
        }
        if (outcome.status === QUEUE_STATUS.NEEDS_USER_AUTH) {
          pausedForUser = { queueItemId: item.id, taskId: task.id, runId: run?.id || '', reason: outcome.reason };
          break;
        }
      } catch (error) {
        const run = gate0Controller.store.getActiveRun();
        const manuallyStopped = gate0StopRequested || error.code === 'GATE0_MANUAL_STOP';
        const outcome = {
          status: manuallyStopped ? QUEUE_STATUS.CANCELLED : QUEUE_STATUS.FAILED,
          reason: manuallyStopped ? '用户已终止本轮采集；可重新采集，旧证据保留' : error.message,
          runId: run?.id || item.runId || '',
        };
        const finished = gate0Controller.queueStore.finish(item.id, outcome);
        gate0Controller.taskStore.complete(task.id, {
          status: manuallyStopped ? 'CANCELLED' : 'FAILED', queueStatus: outcome.status,
          runId: outcome.runId, reason: outcome.reason,
        });
        closeGate0Run(run, manuallyStopped ? 'CANCELLED_BY_USER' : 'FAILED_SAFE', `${outcome.reason}；运行锁已释放`);
        if (!manuallyStopped) {
          try {
            await trySyncQueueItemObservation(finished, task, run || { id: finished.runId, monitorTaskId: task.id });
          } catch (syncError) {
            sendCollectorMessage(`失败证据已保留，但左侧提醒同步失败：${syncError.message}`, true);
          }
        }
        processed.push({ queueItemId: item.id, outcome });
        gate0Controller.emitState();
        if (manuallyStopped) break;
        if (shouldPauseRepeatedFailure(outcome)) {
          gate0Controller.queueStore.cancelQueued(`相同系统错误已连续出现，剩余任务已安全暂停：${outcome.reason}`);
          pausedForUser = {
            queueItemId: item.id, taskId: task.id, runId: outcome.runId,
            reason: `相同系统错误连续出现，已暂停剩余批次：${outcome.reason}`,
          };
          gate0Controller.emitState();
          break;
        }
      }
    }
    const finalQueue = gate0Controller.queueStore.snapshot();
    const finalItems = processed.map((entry) => finalQueue.items.find((item) => item.id === entry.queueItemId)).filter(Boolean);
    const failedCount = finalItems.filter((item) => [QUEUE_STATUS.FAILED, QUEUE_STATUS.NEEDS_USER_AUTH, QUEUE_STATUS.CANCELLED].includes(item.status)).length;
    const exceptionCount = finalItems.filter((item) => [QUEUE_STATUS.NO_VALID_CANDIDATE, QUEUE_STATUS.SCARCE_MARKET_NO_MATCH, QUEUE_STATUS.SCARCE_MARKET_LIMITED_MATCHES, QUEUE_STATUS.AWAITING_REVIEW].includes(item.status)).length;
    const ingestedCount = finalItems.filter((item) => String(item.formalPriceWriteStatus || '').startsWith('INGESTED')).length;
    if (processed.length) {
      const attention = failedCount + exceptionCount;
      const title = attention ? '倒狗采集完成：有事项需要处理' : '倒狗采集已完成';
      const body = `共 ${processed.length} 件；已入库 ${ingestedCount} 件；${attention ? `待处理 ${attention} 件` : '没有待处理异常'}`;
      showCollectionNotification(title, body);
      sendCollectorMessage(`${title}。${body}`, attention > 0);
    }
    return { processed, pausedForUser, remainingQueued: finalQueue.items.filter((item) => item.status === QUEUE_STATUS.QUEUED).length, summary: { failedCount, exceptionCount, ingestedCount } };
  } finally {
    gate0QueueProcessing = false;
    gate0StopRequested = false;
  }
}

async function runControlledMonitorBatch(argument) {
  const exclusiveRun = activeGate0RunNeedsBrowser();
  if (exclusiveRun) {
    const linkedFailure = gate0Controller.queueStore.snapshot().items.find((item) => (
      item.runId === exclusiveRun.id && item.status === QUEUE_STATUS.FAILED
    ));
    if (!linkedFailure) throw new Error(`运行 ${exclusiveRun.id} 正在占用当前浏览器`);
    gate0Controller.store.releaseActiveRun(exclusiveRun.id);
  }
  const tasks = gate0Controller.taskStore.snapshot().tasks;
  const enabled = tasks.filter((task) => task.enabled !== false && task.status !== 'PAUSED');
  const requestedIds = argument === 'all'
    ? enabled.map((task) => task.id)
    : String(argument || '').split(',').map((item) => item.trim()).filter(Boolean);
  if (!requestedIds.length) throw new Error('受控批量运行没有指定可执行监控商品');
  showCollectorPanel(true);
  await new Promise((resolve) => setTimeout(resolve, 900));
  const queued = gate0Controller.enqueueMonitorTasks(requestedIds, argument === 'all' ? 'ALL' : 'SELECTED');
  const execution = await processGate0RunQueue();
  const result = { testedAt: new Date().toISOString(), requestedIds, queued, execution };
  fs.writeFileSync(path.join(COLLECTOR_DATA_DIR, 'gate0-batch-result.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  if (execution.pausedForUser) {
    sendCollectorMessage(`批量队列已停在人工现场：${execution.pausedForUser.reason}`, true);
  } else {
    const ingested = Number(execution.summary?.ingestedCount || 0);
    sendCollectorMessage(`批量队列完成：共处理 ${execution.processed.length} 个商品；已入库 ${ingested} 个，其余结果按审核或异常状态保留。`);
    if (EXIT_AFTER_MONITOR_BATCH) setTimeout(() => app.quit(), 1200);
  }
  return result;
}

async function runVisibleGate0Probe(filePath) {
  let input;
  if (typeof filePath === 'string') {
    const resolved = path.resolve(filePath);
    const allowedRoot = `${path.resolve(COLLECTOR_DATA_DIR)}${path.sep}`;
    if (!resolved.startsWith(allowedRoot)) throw new Error('Gate 0测试文件必须位于本项目data/collector目录');
    input = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } else {
    input = { ...(filePath || {}), exitAfterProbe: false };
  }
  const finish = (result) => {
    if (input.exitAfterProbe) setTimeout(() => app.quit(), 1800);
    return result;
  };
  showCollectorPanel(true);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  sendCollectorMessage(`开始真实Gate 0：${input.productName}`);
  try {
    const search = await gate0Controller.start(input);
    let run = gate0Controller.state().activeRun;
    if (run?.searchProbe?.blockState?.blocked || !run?.candidates?.length) {
      sendCollectorMessage(`搜索暂停：${run?.manualAction || '未读取到候选，请检查登录、验证或APP跳转'}`, true);
      return finish({ status: 'PAUSED_AT_SEARCH', search });
    }
    if (input.stopAfterSearch) {
      sendCollectorMessage(`A-C通过：已识别${run.candidates.length}个候选并保存证据，本轮按门禁停止。`);
      return finish({ status: 'SEARCH_GATE_PASSED', search, candidateCount: run.candidates.length });
    }
    const sort = await gate0Controller.tryPriceSort();
    if (!sort.decision.verified) {
      sendCollectorMessage('无法自动严格确认价格升序。请在左侧人工确认排序，再使用Gate 0按钮继续。', true);
      return finish({ status: 'PAUSED_AT_SORT', search, sort });
    }
    // 候选池动态为 1–3 条；不为凑数引入身份不匹配链接。
    const topK = Math.min(3, Math.max(1, Number(run.limits?.topK || 3)));
    const viewportHeight = Number(run.searchProbe?.viewport?.height || 0);
    const belowFirstScreen = run.candidates.filter((item) => Number(item.rect?.y || 0) >= viewportHeight);
    if (belowFirstScreen.length) {
      await gate0Controller.saveEvidence('non-first-screen-coverage', {
        viewportHeight,
        belowFirstScreenCount: belowFirstScreen.length,
        sampledCandidates: belowFirstScreen.slice(0, 8).map((item) => ({
          candidateId: item.id, title: item.title, cardDisplayPriceMinor: item.cardDisplayPriceMinor, rect: item.rect,
        })),
      });
    } else if (!run.scanState?.stopReason && run.loadedScreens < Math.min(2, run.limits.maxScreens)) {
      await gate0Controller.scrollAndInspect(1);
    }
    while (gate0Controller.state().activeRun.candidates.length < topK) {
      run = gate0Controller.state().activeRun;
      if (run.loadedScreens >= run.limits.maxScreens || run.scanState?.stopReason) break;
      await gate0Controller.scrollAndInspect(1);
    }
    run = gate0Controller.state().activeRun;
    const candidatePool = gate0Controller.adapterFor(run.platform).selectCandidatePool(run.candidates, topK);
    const candidates = candidatePool.selected;
    for (const candidate of candidatePool.notIncluded) {
      gate0Controller.store.addCandidateDecision(candidate.id, {
        status: candidate.notIncludedReason === 'RULE_EXCLUDED' ? 'RULE_EXCLUDED' : 'NOT_INCLUDED',
        reason: candidate.notIncludedReason === 'CANDIDATE_POOL_LIMIT'
          ? '身份匹配，但按卡片价排序超过最多3条候选池上限'
          : candidate.ruleExcluded ? '已由当前监控商品的人工规则排除，不进入详情采集'
            : candidate.searchIdentity?.reason || '品牌锚点或目标商品名锚点未同时满足',
        ruleReuseEvidence: candidate.ruleReuseEvidence || null,
        searchCardPriceMinor: candidate.cardDisplayPriceMinor,
      });
    }
    if (!candidates.length) {
      sendCollectorMessage('没有同时满足品牌与目标商品名锚点的候选；不会扩词或用近似商品补数。', true);
      return finish({ status: 'PAUSED_NO_CANDIDATE' });
    }
    const skuReviewResults = [];
    for (const candidate of candidates) {
      if (candidate.ruleExcluded) {
        gate0Controller.store.addCandidateDecision(candidate.id, {
          status: 'RULE_EXCLUDED', reason: '已由当前监控商品的人工排除规则跳过详情采集',
          ruleReuseEvidence: candidate.ruleReuseEvidence || null,
          searchCardPriceMinor: candidate.cardDisplayPriceMinor,
        });
        continue;
      }
      const searchIdentity = candidate.searchIdentity || {};
      if (searchIdentity.status === 'EXCLUDED') {
        gate0Controller.store.addCandidateDecision(candidate.id, {
          status: 'EXCLUDED_AT_SEARCH_IDENTITY', reason: searchIdentity.reason,
          searchCardPriceMinor: candidate.cardDisplayPriceMinor,
        });
        continue;
      }
      if (searchIdentity.status === 'NEEDS_REVIEW') {
        gate0Controller.store.addCandidateDecision(candidate.id, {
          status: 'NEEDS_REVIEW_AT_SEARCH_IDENTITY', reason: searchIdentity.reason,
          searchCardPriceMinor: candidate.cardDisplayPriceMinor,
        });
        sendCollectorMessage(`候选“${candidate.title}”只有弱身份匹配，已进入人工审核并继续检查最多3条候选。`, true);
        continue;
      }
      if (searchIdentity.stockWarning) {
        gate0Controller.store.addCandidateDecision(candidate.id, {
          status: 'EXCLUDED_NON_STOCK_SIGNAL', reason: '搜索标题存在预售/长周期发货信号',
          searchCardPriceMinor: candidate.cardDisplayPriceMinor,
        });
        continue;
      }
      await gate0Controller.openCandidate(candidate.id);
      const skuReview = await gate0Controller.trySelectSku({ referenceImageConfirmed: false });
      const assessment = skuReview.detail?.result?.assessment;
      if (assessment?.conditionMismatch) {
        gate0Controller.store.addCandidateDecision(candidate.id, {
          status: 'EXCLUDED_CONDITION_MISMATCH',
          reason: assessment.conditionAssessment?.reason || '商品成色与目标口径不匹配',
          searchCardPriceMinor: candidate.cardDisplayPriceMinor,
          finalSkuPriceMinor: assessment.pageDisplayedCouponPriceMinor || null,
        });
        sendCollectorMessage(`候选“${candidate.title}”商品身份成立，但成色不符合目标口径，已保留为条件不匹配证据。`);
        await gate0Controller.returnToSearch();
        continue;
      }
      gate0Controller.store.addCandidateDecision(candidate.id, {
        status: assessment?.candidateStatus || 'NEEDS_REVIEW',
        reason: assessment?.blockers?.join('；') || '目标SKU核验完成',
        searchCardPriceMinor: candidate.cardDisplayPriceMinor,
        finalSkuPriceMinor: assessment?.pageDisplayedCouponPriceMinor || null,
      });
      skuReviewResults.push({ candidateId: candidate.id, title: candidate.title, assessment });
      if (!assessment || assessment.candidateStatus === 'NEEDS_REVIEW') {
        if (skuReview.detail?.result?.raw?.blockState?.blocked) {
          sendCollectorMessage('页面出现登录、验证码或风控，已保留现场等待人工处理。', true);
          return finish({ status: 'PAUSED_AT_VERIFICATION', candidate, skuReview });
        }
        gate0Controller.store.setRunStatus(
          'CANDIDATE_REVIEW_RECORDED_CONTINUING_TOPK',
          '当前候选已进入人工审核；继续检查价格升序最多3条候选',
        );
        sendCollectorMessage('当前候选存在不确定项，已记录人工审核并继续检查最多3条候选。', true);
        await gate0Controller.returnToSearch();
        continue;
      }
      await gate0Controller.returnToSearch();
    }
    const valid = skuReviewResults.filter((item) =>
      item.assessment?.candidateStatus === 'ELIGIBLE_FOR_MANUAL_REVIEW'
      && Number.isFinite(item.assessment?.pageDisplayedCouponPriceMinor));
    const reviewRequired = skuReviewResults.filter((item) =>
      !item.assessment || item.assessment.candidateStatus === 'NEEDS_REVIEW');
    if (valid.length) {
      const lowest = valid.reduce((best, item) => (
        item.assessment.pageDisplayedCouponPriceMinor < best.assessment.pageDisplayedCouponPriceMinor ? item : best
      ));
      gate0Controller.store.setRunStatus(
        'TOPK_REVIEW_READY',
        `最多3条候选检查完成：${valid.length}条自动验证有效，${reviewRequired.length}条候选待人工复核`,
      );
      sendCollectorMessage(`候选核验完成：${valid.length}条已自动进入候选池；如无待审项将自动取最低有效价。`);
      return finish({ status: 'TOPK_REVIEW_READY', checked: candidates.length, valid, reviewRequired, lowest });
    }
    if (reviewRequired.length) {
      gate0Controller.store.setRunStatus(
        'TOPK_REVIEW_REQUIRED',
        `最多3条候选检查完成：${reviewRequired.length}条候选需要人工复核`,
      );
      sendCollectorMessage(`候选核验完成：${reviewRequired.length}条SKU或身份不确定，等待人工通过或不通过。`, true);
      return finish({ status: 'TOPK_REVIEW_REQUIRED', checked: candidates.length, reviewRequired });
    }
    gate0Controller.store.setRunStatus('TOPK_FINISHED_NO_VALID_DETAIL', '最多3条候选均已排除，未写入正式价格');
    sendCollectorMessage(`本轮${candidates.length}个候选均被搜索标题身份或非现货信号排除。`);
    return finish({ status: 'TOPK_FINISHED_NO_VALID_DETAIL', checked: candidates.length });
  } catch (error) {
    sendCollectorMessage(`Gate 0已安全暂停：${error.message}`, true);
    return finish({ status: 'PAUSED_WITH_ERROR', error: error.message });
  }
}

function scheduleCollectorPoll() {
  if (collectorPollTimer) clearTimeout(collectorPollTimer);
  if (!collectorController) return;
  const seconds = Math.max(30, Number(collectorController.store.snapshot().settings.schedulerPollSeconds || 60));
  collectorPollTimer = setTimeout(async () => {
    try {
      if (gate0Controller) {
        const scheduled = gate0Controller.enqueueDueMonitorTasks(new Date().toISOString());
        if (scheduled.dueTaskIds.length && !gate0QueueProcessing) {
          showMarketPanel(true);
          await processGate0RunQueue();
        }
      }
      if (!gate0QueueProcessing) await collectorController.runDue({ automaticOnly: true });
    } catch (error) {
      console.error('采集器到期检查失败：', error.message);
    } finally {
      scheduleCollectorPoll();
    }
  }, seconds * 1000);
}

function isAllowedNavigation(target) {
  try {
    const protocol = new URL(target).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch (_) {
    return false;
  }
}

function applyPlatformBrowserMode(target) {
  if (!marketView || marketView.webContents.isDestroyed()) return;
  try {
    const hostname = new URL(target).hostname;
    const mobileMode = hostname.includes('yangkeduo.com')
      || hostname.includes('pinduoduo.com');
    marketView.webContents.setUserAgent(mobileMode ? MOBILE_USER_AGENT : desktopUserAgent);
  } catch (_) {
    marketView.webContents.setUserAgent(desktopUserAgent);
  }
}

function openInMarketPane(target, postBody = null) {
  if (!isAllowedNavigation(target) || !marketView || marketView.webContents.isDestroyed()) return;
  if (COLLECTOR_SMOKE_MODE) target = 'data:text/html;charset=utf-8,' + encodeURIComponent('<meta charset="utf-8"><title>隔离商城核价</title><h1>本地商城核价夹具</h1>');
  showMarketPanel(true);
  applyPlatformBrowserMode(target);
  const options = {};
  if (postBody?.data?.length) {
    options.postData = postBody.data;
    let contentType = postBody.contentType;
    if (postBody.boundary) contentType += `; boundary=${postBody.boundary}`;
    options.extraHeaders = `Content-Type: ${contentType}`;
  }
  setImmediate(() => {
    if (!marketView || marketView.webContents.isDestroyed()) return;
    marketView.webContents.loadURL(target, options).catch((error) => {
      if (error.code !== 'ERR_ABORTED') console.error('左侧页面打开失败：', error.message);
    });
    sendNavigationState();
  });
}

function openPlatform(platformId) {
  if (!marketView || marketView.webContents.isDestroyed()) return;
  const target = PLATFORM_URLS[platformId];
  if (!target || !['pinduoduo', 'taobao', 'douyin', 'xiaohongshu'].includes(platformId)) return;
  showMarketPanel(true);
  if (REVIEW_ONLY_MODE || COLLECTOR_SMOKE_MODE) {
    marketView.webContents.focus();
    return;
  }
  const expected = ({ pinduoduo: '拼多多', taobao: '淘宝', douyin: '抖音', xiaohongshu: '小红书' })[platformId];
  if (detectPlatform(marketView.webContents.getURL()) === expected) {
    marketView.webContents.focus();
    return;
  }
  openInMarketPane(target);
}

async function hideTaobaoAppPrompts() {
  if (!marketView || marketView.webContents.isDestroyed()) return 0;
  if (detectPlatform(marketView.webContents.getURL()) !== '淘宝') return 0;
  try {
    return await marketView.webContents.executeJavaScript(`(() => {
      const labels = ['打开淘宝App', '打开淘宝APP', '打开淘宝'];
      const normalize = (value) => String(value || '').replace(/\\s+/g, '');
      const candidates = [...document.querySelectorAll('a, button, [role="button"], div, span')]
        .filter((element) => {
          const text = normalize(element.textContent);
          return text.length <= 18 && labels.some((label) => text === normalize(label));
        });
      const hidden = new Set();
      for (const element of candidates) {
        let target = element.closest('a, button, [role="button"]') || element;
        let current = target;
        for (let depth = 0; depth < 5 && current && current !== document.body; depth += 1) {
          const style = getComputedStyle(current);
          const rect = current.getBoundingClientRect();
          if ((style.position === 'fixed' || style.position === 'sticky')
              && rect.width < window.innerWidth * 0.96
              && rect.height < window.innerHeight * 0.65) {
            target = current;
            break;
          }
          current = current.parentElement;
        }
        target.style.setProperty('display', 'none', 'important');
        hidden.add(target);
      }
      return hidden.size;
    })()`, true);
  } catch (_) {
    return 0;
  }
}

async function installTaobaoAccountLinkBridge() {
  if (!marketView || marketView.webContents.isDestroyed()) return false;
  if (detectPlatform(marketView.webContents.getURL()) !== '淘宝') return false;
  try {
    return await marketView.webContents.executeJavaScript(`(() => {
      if (window.__xunpinTaobaoAccountLinkBridge) return true;
      window.__xunpinTaobaoAccountLinkBridge = true;
      const labels = ['收藏', '订阅', '关注', '足迹'];
      const normalize = (value) => String(value || '').replace(/\\s+/g, '');
      document.addEventListener('click', (event) => {
        const link = event.target.closest?.('[data-callapp]');
        if (!link) return;
        const text = normalize(link.textContent);
        if (!labels.some((label) => text.includes(label))) return;
        try {
          const data = JSON.parse(link.getAttribute('data-callapp') || '{}');
          const target = new URL(data.targetUrl || '', location.href);
          const allowedHost = target.hostname === 'taobao.com'
            || target.hostname.endsWith('.taobao.com')
            || target.hostname === 'tmall.com'
            || target.hostname.endsWith('.tmall.com');
          if (!allowedHost || !['http:', 'https:'].includes(target.protocol)) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          location.assign(target.href);
        } catch (_) {
          // 数据格式变化时保留淘宝原有行为。
        }
      }, true);
      return true;
    })()`);
  } catch (_) {
    return false;
  }
}

async function applyMarketPageScale() {
  if (!marketView || marketView.webContents.isDestroyed()) return null;
  try {
    const scale = Number(marketPageScale.toFixed(2));
    return await marketView.webContents.executeJavaScript(`(() => {
      const scale = ${scale};
      document.documentElement.style.setProperty('zoom', String(scale), 'important');
      return {
        inlineZoom: document.documentElement.style.zoom,
        computedZoom: getComputedStyle(document.documentElement).zoom,
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
      };
    })()`);
  } catch (_) {
    return null;
  }
}

async function applyDesktopHorizontalScroll() {
  if (!marketView || marketView.webContents.isDestroyed()) return null;
  const platform = detectPlatform(marketView.webContents.getURL());
  if (!['淘宝', '京东'].includes(platform)) return null;
  try {
    return await marketView.webContents.executeJavaScript(`(() => {
      let style = document.querySelector('#xunpin-desktop-horizontal-scroll');
      if (!style) {
        style = document.createElement('style');
        style.id = 'xunpin-desktop-horizontal-scroll';
        (document.head || document.documentElement).appendChild(style);
      }
      style.textContent = 'html, body { min-width: 1280px !important; overflow-x: auto !important; }';
      document.documentElement.style.setProperty('overflow-x', 'auto', 'important');
      if (document.body) document.body.style.setProperty('overflow-x', 'auto', 'important');
      return {
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        hasHorizontalScroll: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    })()`);
  } catch (_) {
    return null;
  }
}

function schedulePageCleanup() {
  for (const delay of [0, 600, 1800]) {
    setTimeout(() => {
      hideTaobaoAppPrompts();
      installTaobaoAccountLinkBridge();
      applyMarketPageScale();
      applyDesktopHorizontalScroll();
    }, delay);
  }
}

function changeMarketZoom(direction) {
  if (!marketView || marketView.webContents.isDestroyed()) return;
  marketPageScale = nextZoomScale(marketPageScale, direction, {
    minimum: ZOOM_MIN,
    maximum: ZOOM_MAX,
    step: ZOOM_STEP,
  });
  marketView.webContents.setZoomFactor(1);
  applyMarketPageScale();
  applyDesktopHorizontalScroll();
  sendNavigationState();
}

function createWorkbench() {
  mainWindow = new BaseWindow({
    width: 1500,
    height: 920,
    minWidth: 1050,
    minHeight: 680,
    title: '选品工作台',
    icon: path.join(__dirname, '..', 'assets', 'dog-avatar.png'),
    backgroundColor: '#20201d',
  });

  toolbarView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  marketView = new WebContentsView({
    webPreferences: {
      partition: 'persist:daogou-market',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });
  researchView = new WebContentsView({
    webPreferences: {
      partition: 'persist:daogou-research',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  collectorView = new WebContentsView({
    webPreferences: {
      preload: path.join(PROJECT_ROOT, 'modules', 'collector', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  desktopUserAgent = marketView.webContents.getUserAgent();
  if (!REVIEW_ONLY_MODE && !COLLECTOR_SMOKE_MODE) applyPlatformBrowserMode(PLATFORM_URLS.pinduoduo);

  mainWindow.contentView.addChildView(researchView);
  mainWindow.contentView.addChildView(marketView);
  mainWindow.contentView.addChildView(collectorView);
  mainWindow.contentView.addChildView(toolbarView);
  layoutViews();
  mainWindow.on('resize', layoutViews);

  toolbarView.webContents.loadFile(path.join(__dirname, 'toolbar.html'));
  const reviewMarketHtml = '<!doctype html><meta charset="utf-8"><title>人工审核模式</title><style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#f5f7fa;color:#17233a;font-family:"Microsoft YaHei UI",system-ui}main{padding:26px;border:1px solid #e1e7ef;border-left:3px solid #2563eb;border-radius:10px;background:#fff;box-shadow:0 8px 28px rgba(30,55,90,.07)}h1{margin:0 0 8px;font-size:20px}p{margin:0;color:#68778c;font-size:12px}</style><main><h1>人工审核模式</h1><p>未打开任何电商平台，也不会启动采集。</p></main>';
  const smokeMarketHtml = '<!doctype html><meta charset="utf-8"><title>隔离拼多多商城视图</title><style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#f5f7fa;color:#17233a;font-family:"Microsoft YaHei UI",system-ui}main{padding:26px;border:1px solid #e1e7ef;border-left:3px solid #2563eb;border-radius:10px;background:#fff;box-shadow:0 8px 28px rgba(30,55,90,.07)}span{font-size:10px;color:#6880a0}h1{margin:6px 0;font-size:20px}p{margin:0;color:#68778c;font-size:12px}</style><body data-smoke-market="pinduoduo-market-fixture"><main><span>本地脱敏安全夹具</span><h1>拼多多商城视图</h1><p>左侧区域属于 marketView；未访问真实平台。</p></main>';
  const safeMarketHtml = COLLECTOR_SMOKE_MODE ? smokeMarketHtml : reviewMarketHtml;
  marketView.webContents.loadURL(REVIEW_ONLY_MODE || COLLECTOR_SMOKE_MODE
    ? `data:text/html;charset=utf-8,${encodeURIComponent(safeMarketHtml)}`
    : PLATFORM_URLS.pinduoduo);
  researchView.webContents.loadURL(`${BACKEND_URL}/home`);
  collectorView.webContents.on('did-finish-load', () => {
    sendCollectorState();
    sendCollectorContext();
  });
  if (COLLECTOR_SMOKE_MODE && ISOLATED_SMOKE_DATA_DIR) {
    collectorView.webContents.on('render-process-gone', (_event, details) => {
      fs.writeFileSync(path.join(ISOLATED_SMOKE_DATA_DIR, 'smoke-renderer-error.json'), `${JSON.stringify({
        view: 'collector', details, startupSmokeStage, detectedAt: new Date().toISOString(),
      }, null, 2)}\n`, 'utf8');
    });
  }
  collectorView.webContents.loadFile(path.join(PROJECT_ROOT, 'modules', 'collector', 'collector.html'));

  const collectorStore = new CollectorStore(COLLECTOR_DATA_DIR);
  collectorController = new CollectorController({
    store: collectorStore,
    getMarketView: () => marketView,
    navigate: async (target) => {
      showMarketPanel(true);
      applyPlatformBrowserMode(target);
      await marketView.webContents.loadURL(target);
    },
    onStateChanged: sendCollectorState,
    onPending: () => {
      showCollectorPanel(true);
      showMarketPanel(true);
      if (collectorView && !collectorView.webContents.isDestroyed()) {
        collectorView.webContents.send('collector-message', {
          text: '采集结果需要人工确认，未写入价格历史。',
          error: false,
        });
      }
    },
  });
  gate0OpenedAt = new Date().toISOString();
  gate0Controller = new Gate0Controller({
    dataDir: COLLECTOR_DATA_DIR,
    openedAt: gate0OpenedAt,
    getMarketView: () => marketView,
    navigate: async (target) => {
      showMarketPanel(true);
      applyPlatformBrowserMode(target);
      await marketView.webContents.loadURL(target);
    },
    onStateChanged: sendCollectorState,
  });
  const recoveredRun = reconcileStaleGate0Run();
  if (recoveredRun) {
    gate0Controller.emitState();
    sendCollectorMessage(`已自动修复上次异常占用：${recoveredRun.id}。可以重新采集，旧证据和正式价格均未改动。`, true);
  }
  syncMonitorProducts().catch((error) => sendCollectorMessage(`商品记录关联未完成：${error.message}`, true));
  syncDismissedDetectionIssues().then((failures) => {
    if (failures.length) sendCollectorMessage(`仍有 ${failures.length} 条已移除失败项的提醒未同步，重开工作台会继续重试。`, true);
  }).catch((error) => sendCollectorMessage(`失败提醒同步未完成：${error.message}`, true));
  scheduleCollectorPoll();

  marketView.webContents.on('did-start-loading', sendNavigationState);
  marketView.webContents.on('did-stop-loading', sendNavigationState);
  marketView.webContents.on('did-navigate', sendNavigationState);
  marketView.webContents.on('did-navigate-in-page', sendNavigationState);
  marketView.webContents.on('page-title-updated', sendNavigationState);
  marketView.webContents.on('did-finish-load', schedulePageCleanup);

  marketView.webContents.on('will-navigate', (event, target) => {
    if (!isAllowedNavigation(target)) event.preventDefault();
  });
  marketView.webContents.setWindowOpenHandler(({ url, postBody }) => {
    if (!isAllowedNavigation(url)) return { action: 'deny' };
    openInMarketPane(url, postBody);
    return { action: 'deny' };
  });

  researchView.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedNavigation(url) && !url.startsWith(BACKEND_URL)) {
      openInMarketPane(url);
      return { action: 'deny' };
    }
    return { action: 'deny' };
  });
  researchView.webContents.on('will-navigate', (event, target) => {
    try {
      const parsed = new URL(target);
      if (target.startsWith(BACKEND_URL) && parsed.pathname === '/desktop-action/open-platform') {
        event.preventDefault();
        openPlatform(parsed.searchParams.get('platform'));
        return;
      }
      if (target.startsWith(BACKEND_URL) && parsed.pathname === '/desktop-action/clear-session') {
        event.preventDefault();
        clearMarketSession();
      }
    } catch (_) {
      // 普通本地导航继续交给页面处理。
    }
  });
  researchView.webContents.on('did-navigate', (_event, target) => syncResearchWorkspace(target));
  researchView.webContents.on('did-navigate-in-page', (_event, target) => syncResearchWorkspace(target));

  const marketSession = session.fromPartition('persist:daogou-market');
  marketSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));

  mainWindow.on('closed', () => {
    if (collectorPollTimer) clearTimeout(collectorPollTimer);
    for (const view of [toolbarView, marketView, researchView, collectorView]) {
      if (view && !view.webContents.isDestroyed()) view.webContents.close();
    }
    mainWindow = null;
  });
}

async function runPlatformSmokeTest() {
  const results = [];
  for (const [platform, target] of Object.entries(PLATFORM_URLS)) {
    try {
      applyPlatformBrowserMode(target);
      await Promise.race([
        marketView.webContents.loadURL(target),
        new Promise((_, reject) => setTimeout(() => reject(new Error('20秒内未完成加载')), 20000)),
      ]);
      const horizontalScroll = await applyDesktopHorizontalScroll();
      results.push({
        platform,
        success: true,
        finalUrl: marketView.webContents.getURL(),
        title: marketView.webContents.getTitle(),
        horizontalScroll,
      });
    } catch (error) {
      results.push({ platform, success: false, target, error: error.message });
    }
  }
  const output = path.join(__dirname, 'smoke-results.json');
  fs.writeFileSync(output, JSON.stringify({ testedAt: new Date().toISOString(), results }, null, 2), 'utf8');
  app.quit();
}

async function runZoomSmokeTest() {
  applyPlatformBrowserMode(PLATFORM_URLS.taobao);
  await marketView.webContents.loadURL(PLATFORM_URLS.taobao);
  marketPageScale = 0.7;
  const reduced = await applyMarketPageScale();
  marketPageScale = 1.3;
  const enlarged = await applyMarketPageScale();
  const output = path.join(__dirname, 'zoom-smoke-results.json');
  fs.writeFileSync(
    output,
    JSON.stringify({ testedAt: new Date().toISOString(), reduced, enlarged }, null, 2),
    'utf8',
  );
  app.quit();
}

async function runTaobaoAccountLinkSmokeTest() {
  applyPlatformBrowserMode(PLATFORM_URLS.taobao);
  await marketView.webContents.loadURL(PLATFORM_URLS.taobao);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const myTaobaoFound = await marketView.webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, '');
    const element = [...document.querySelectorAll('a, button, [role="button"], div, span')]
      .find((node) => normalize(node.textContent) === '我的淘宝');
    if (!element) return false;
    (element.closest('a, button, [role="button"], [onclick]') || element).click();
    return true;
  })()`, true);
  await new Promise((resolve) => setTimeout(resolve, 4000));
  await installTaobaoAccountLinkBridge();
  const favoriteFound = await marketView.webContents.executeJavaScript(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, '');
    const link = [...document.querySelectorAll('[data-callapp]')]
      .find((element) => normalize(element.textContent).includes('收藏'));
    if (!link) return false;
    link.click();
    return true;
  })()`, true);
  await new Promise((resolve) => setTimeout(resolve, 4000));
  const finalUrl = marketView.webContents.getURL();
  const result = {
    testedAt: new Date().toISOString(),
    myTaobaoFound,
    favoriteFound,
    finalUrl,
    success: favoriteFound && finalUrl.includes('message-social-front/itao-favor'),
  };
  fs.writeFileSync(
    path.join(__dirname, 'taobao-account-link-smoke-results.json'),
    JSON.stringify(result, null, 2),
    'utf8',
  );
  app.quit();
}

async function runPlatformContractSmokeTest(platformId) {
  const smokeCases = {
    taobao: { label: '淘宝', expectedPrices: [12800, 26800, 29800], expectedDetailPrice: 26800 },
    douyin: { label: '抖音', expectedPrices: [9900, 25900, 28900], expectedDetailPrice: 25900 },
    xiaohongshu: { label: '小红书', expectedPrices: [8900, 24900, 27900], expectedDetailPrice: 24900 },
  };
  const smokeCase = smokeCases[platformId];
  if (!smokeCase) throw new Error(`没有 ${platformId} 的隔离契约验收配置`);
  const adapter = createPlatformAdapter(platformId);
  const outputDir = path.resolve(process.env.DAOGOU_SMOKE_OUTPUT_DIR || COLLECTOR_DATA_DIR);
  fs.mkdirSync(outputDir, { recursive: true });
  await researchView.webContents.loadURL(`${BACKEND_URL}/home`);
  const menu = await researchView.webContents.executeJavaScript(`(() => {
    const menu = document.querySelector('.platform-menu');
    if (menu) menu.open = true;
    return {
      open: menu?.open === true,
      platforms: [...document.querySelectorAll('[data-platform-open]')].map((entry) => entry.dataset.platformOpen),
    };
  })()`, true);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const menuImage = await researchView.webContents.capturePage();
  fs.writeFileSync(path.join(outputDir, `${platformId}-menu-smoke.png`), menuImage.toPNG());

  await marketView.webContents.loadFile(path.join(PROJECT_ROOT, 'tests', 'fixtures', `${platformId}-contract-search.html`));
  showCollectorPanel(true);
  const workspace = await collectorView.webContents.executeJavaScript(`(() => {
    document.querySelector('[data-workspace-platform="${platformId}"]')?.click();
    document.querySelector('#compact-monitor-new')?.click();
    return {
      platformLabel: document.querySelector('#monitor-form-platform')?.textContent || '',
      safety: document.querySelector('#monitor-platform-safety')?.textContent || '',
      formVisible: document.querySelector('#monitor-form-panel')?.hidden === false,
      footer: document.querySelector('footer')?.textContent || '',
    };
  })()`, true);
  const workspaceImage = await collectorView.webContents.capturePage();
  fs.writeFileSync(path.join(outputDir, `${platformId}-workspace-smoke.png`), workspaceImage.toPNG());

  showMarketPanel(true);
  const fingerprint = await marketView.webContents.executeJavaScript(adapter.buildSearchDomFingerprintScript(), true);
  const searchBefore = await marketView.webContents.executeJavaScript(adapter.buildSearchInspectionScript('脱敏品牌目标商品'), true);
  const sort = await marketView.webContents.executeJavaScript(adapter.buildClickPriceSortScript(), true);
  const searchAfter = await marketView.webContents.executeJavaScript(adapter.buildSearchInspectionScript('脱敏品牌目标商品'), true);
  const searchImage = await marketView.webContents.capturePage();
  fs.writeFileSync(path.join(outputDir, `${platformId}-contract-search-smoke.png`), searchImage.toPNG());

  await marketView.webContents.loadFile(path.join(PROJECT_ROOT, 'tests', 'fixtures', `${platformId}-contract-detail.html`));
  const skuPanel = await marketView.webContents.executeJavaScript(adapter.buildOpenSkuSelectorScript(), true);
  const skuSelection = await marketView.webContents.executeJavaScript(adapter.buildSelectSkuScript(['基础形态']), true);
  const detailRaw = await marketView.webContents.executeJavaScript(adapter.buildDetailInspectionScript(), true);
  const assessment = adapter.assessDetail(detailRaw, {
    targetSku: '基础形态',
    conditionExpectation: 'NEW_UNOPENED',
    searchIdentity: { status: 'IDENTITY_CANDIDATE', title: '脱敏品牌 目标商品 基础形态 全新未拆' },
  });
  const detailImage = await marketView.webContents.capturePage();
  fs.writeFileSync(path.join(outputDir, `${platformId}-contract-detail-smoke.png`), detailImage.toPNG());

  await marketView.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent('<!doctype html><meta charset="utf-8"><title>非契约页面</title><p>不含任何采集契约</p>')}`);
  const nonContract = await marketView.webContents.executeJavaScript(adapter.buildSearchInspectionScript('脱敏商品'), true);
  const result = {
    testedAt: new Date().toISOString(),
    adapter: {
      platform: adapter.platform,
      contractVersion: adapter.contractVersion,
      fixtureOnly: adapter.fixtureOnly,
      liveSelectorVerified: adapter.liveSelectorVerified,
    },
    menu,
    fingerprint,
    workspace,
    searchBefore,
    sort,
    searchAfter,
    skuPanel,
    skuSelection,
    detailRaw,
    assessment,
    nonContract,
  };
  result.success = fingerprint.contractPresent === true
    && menu.open === true
    && menu.platforms.includes(platformId)
    && workspace.platformLabel === smokeCase.label
    && workspace.formVisible === true
    && workspace.safety.includes('真实页面结构尚未验证')
    && searchBefore.candidates.length === 3
    && sort.clicked === true
    && searchAfter.sortEvidence.sortControlActive === true
    && JSON.stringify(searchAfter.sortEvidence.sampledPrices) === JSON.stringify(smokeCase.expectedPrices)
    && skuPanel.opened === true
    && skuSelection.clicked === true
    && assessment.candidateStatus === 'ELIGIBLE_FOR_MANUAL_REVIEW'
    && assessment.pageDisplayedCouponPriceMinor === smokeCase.expectedDetailPrice
    && assessment.liveSelectorVerified === false
    && nonContract.blockState.blocked === true;
  fs.writeFileSync(path.join(outputDir, `${platformId}-contract-smoke-results.json`), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  app.quit();
}

async function runResearchUISmokeTest() {
  const captures = [
    ['products', `${BACKEND_URL}/products`],
    ['ledger', `${BACKEND_URL}/ledger`],
    ['import', `${BACKEND_URL}/imports/prices`],
  ];
  for (const [name, target] of captures) {
    await researchView.webContents.loadURL(target);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const image = await researchView.webContents.capturePage();
    fs.writeFileSync(path.join(__dirname, `research-${name}-smoke.png`), image.toPNG());
  }
  app.quit();
}

async function openRequestedReviewPanel(reviewId) {
  if (!reviewId) return false;
  showCollectorPanel(true);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const opened = await collectorView.webContents.executeJavaScript(`(() => {
      const wanted = ${JSON.stringify(reviewId)};
      const button = [...document.querySelectorAll('[data-review-open]')]
        .find((entry) => entry.dataset.reviewOpen === wanted);
      if (!button) return false;
      button.click();
      return true;
    })()`);
    if (opened) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('未能在统一审核队列中找到指定待审项');
}

async function runRecoveryFixesSmokeTest() {
  const outputDir = path.resolve(process.env.DAOGOU_SMOKE_OUTPUT_DIR || COLLECTOR_DATA_DIR);
  fs.mkdirSync(outputDir, { recursive: true });
  const waitForSelector = async (webContents, selector) => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const found = await webContents.executeJavaScript(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        if (found) return;
      } catch (_) {
        // 视图仍在载入时继续等待。
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`隔离桌面验收未找到界面元素：${selector}`);
  };
  const captureWithRetry = async (webContents, filename) => {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const image = await webContents.capturePage();
        const target = path.join(outputDir, filename);
        fs.writeFileSync(target, image.toPNG());
        return { filename, target, captured: !image.isEmpty(), size: image.getSize() };
      } catch (error) {
        lastError = error;
        if (error.message !== 'UnknownVizError' || attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 180 * (attempt + 1)));
      }
    }
    throw lastError;
  };

  await waitForSelector(collectorView.webContents, '#run-recovery-status');
  showCollectorPanel(true);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const recovery = await collectorView.webContents.executeJavaScript(`(() => {
    const overview = document.querySelector('.queue-overview');
    if (overview) overview.open = true;
    overview?.scrollIntoView({ block: 'start' });
    const state = (id) => {
      const node = document.querySelector('#' + id);
      return { count: document.querySelectorAll('#' + id).length, hidden: Boolean(node?.hidden), text: node?.textContent?.trim() || '' };
    };
    return {
      status: document.querySelector('#run-recovery-status')?.textContent?.trim() || '',
      terminate: state('terminate-current-run'),
      repair: state('repair-run-occupancy'),
      retry: state('retry-failed-batch'),
      queueRows: document.querySelectorAll('[data-queue-item]').length,
      noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    };
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const recoveryScreenshot = await captureWithRetry(collectorView.webContents, 'stage5-recovery-controls-smoke.png');
  const gate0AfterStartup = {
    activeRun: gate0Controller.store.getActiveRun(),
    runQueue: gate0Controller.queueStore.snapshot(),
  };

  showCollectorPanel(false);
  await syncMonitorProducts();
  let chosenLevel = '';
  let priceRows = [];
  for (const level of ['A', 'B', 'C']) {
    await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=${level}`);
    await waitForSelector(researchView.webContents, '[data-global-workbench-nav]');
    priceRows = await researchView.webContents.executeJavaScript(`(() => [...document.querySelectorAll('.monitor-product-row')].map((row) => ({
      productId: row.dataset.productId || '',
      product: row.querySelector('.row-product strong')?.textContent?.trim() || '',
      displayed: row.querySelector('.row-price strong')?.textContent?.trim() || '',
      caption: row.querySelector('.row-price small')?.textContent?.trim() || '',
      detail: row.querySelector('.formal-history-compact p')?.textContent?.trim() || '',
    })))()`);
    if (priceRows.length) {
      chosenLevel = level;
      break;
    }
  }
  if (!chosenLevel) throw new Error('隔离副本中没有可用于价格与返回验收的商品记录');
  const pendingRow = priceRows.find((row) => row.caption.includes('待审')) || priceRows[0];
  await researchView.webContents.executeJavaScript(`(() => {
    const row = [...document.querySelectorAll('.monitor-product-row')]
      .find((item) => item.dataset.productId === ${JSON.stringify(pendingRow.productId)});
    if (row) {
      row.open = true;
      row.scrollIntoView({ block: 'start' });
    }
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const priceScreenshot = await captureWithRetry(researchView.webContents, 'stage5-price-separation-smoke.png');

  await researchView.webContents.loadURL(`${BACKEND_URL}/products?workspace=image&level=${chosenLevel}`);
  await waitForSelector(researchView.webContents, '[data-workbench-back]');
  const planningNavigation = await researchView.webContents.executeJavaScript(`(() => ({
    title: document.querySelector('h1')?.textContent?.trim() || '',
    navHidden: Boolean(document.querySelector('[data-global-workbench-nav]')?.hidden),
    backText: document.querySelector('[data-workbench-back]')?.textContent?.trim() || '',
    homeHref: document.querySelector('[data-global-workbench-nav] a')?.getAttribute('href') || '',
    noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
  }))()`);
  const navigationScreenshot = await captureWithRetry(researchView.webContents, 'stage5-global-back-smoke.png');
  await researchView.webContents.executeJavaScript(`document.querySelector('[data-workbench-back]').click()`);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (new URL(researchView.webContents.getURL()).pathname === '/products'
      && !new URL(researchView.webContents.getURL()).searchParams.get('workspace')) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const returned = await researchView.webContents.executeJavaScript(`(() => ({
    path: location.pathname + location.search,
    openProductIds: [...document.querySelectorAll('.monitor-product-row[open]')].map((row) => row.dataset.productId),
    navHidden: Boolean(document.querySelector('[data-global-workbench-nav]')?.hidden),
  }))()`);

  const retryableItems = gate0AfterStartup.runQueue.items.filter((item) => ['FAILED', 'CANCELLED'].includes(item.status));
  const result = {
    testedAt: new Date().toISOString(),
    success: !gate0AfterStartup.activeRun
      && retryableItems.length > 0
      && recovery.terminate.count === 1 && recovery.repair.count === 1 && recovery.retry.count === 1
      && recovery.terminate.hidden && recovery.repair.hidden && !recovery.retry.hidden
      && recovery.status === '状态正常'
      && recovery.noHorizontalOverflow
      && priceRows.some((row) => row.caption.includes('待审'))
      && pendingRow.caption.includes('正式')
      && pendingRow.detail.includes('待审观察价不会自动写入正式价格')
      && planningNavigation.title === '图片生成'
      && !planningNavigation.navHidden
      && planningNavigation.backText.includes('返回上一页')
      && planningNavigation.homeHref === '/home'
      && planningNavigation.noHorizontalOverflow
      && returned.path === `/products?level=${chosenLevel}`
      && returned.openProductIds.includes(pendingRow.productId)
      && recoveryScreenshot.captured && priceScreenshot.captured && navigationScreenshot.captured,
    recovery,
    startupRecovery: {
      activeRunReleased: !gate0AfterStartup.activeRun,
      retryableCount: retryableItems.length,
    },
    priceSeparation: { chosenLevel, rows: priceRows, selected: pendingRow },
    planningNavigation,
    returned,
    screenshots: [recoveryScreenshot, priceScreenshot, navigationScreenshot],
    safety: {
      isolatedDataDir: COLLECTOR_DATA_DIR,
      isolatedDatabase: ISOLATED_SMOKE_DATABASE_PATH,
      realPlatformOpened: false,
      formalPriceWriteAuthorized: false,
    },
  };
  fs.writeFileSync(path.join(outputDir, 'stage5-recovery-smoke-results.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  app.quit();
}

async function runCollectorSmokeTest() {
  const markSmokeStage = (stage) => {
    markStartupSmokeStage(`RUN_COLLECTOR_SMOKE:${stage}`);
  };
  const capturePageWithRetry = async (webContents, stage) => {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await webContents.capturePage();
      } catch (error) {
        lastError = error;
        if (error.message !== 'UnknownVizError' || attempt === 3) throw error;
        markSmokeStage(`${stage}_SCREENSHOT_RETRY_${attempt}`);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    throw lastError;
  };
  const saveVisualScreenshot = async (webContents, filename, stage) => {
    const image = await capturePageWithRetry(webContents, stage);
    fs.writeFileSync(path.join(__dirname, filename), image.toPNG());
    return { captured: !image.isEmpty(), size: image.getSize(), filename };
  };
  const viewLayerSnapshot = async (mode) => {
    const market = marketView.getBounds();
    const research = researchView.getBounds();
    const collector = collectorView.getBounds();
    const menuRect = await researchView.webContents.executeJavaScript(`(() => {
      const rect = document.querySelector('.workbench-side-menu')?.getBoundingClientRect();
      return rect ? { left: Math.round(rect.left), width: Math.round(rect.width) } : null;
    })()`);
    const marketContent = await marketView.webContents.executeJavaScript(`(() => ({
      marker: document.body?.dataset?.smokeMarket || '',
      title: document.title,
      heading: document.querySelector('h1')?.textContent || '',
    }))()`);
    const researchContent = await researchView.webContents.executeJavaScript(`(() => ({
      collectorPlaceholder: Boolean(document.querySelector('.collector-host')),
      workspace: new URL(location.href).searchParams.get('workspace') || 'records',
    }))()`);
    const menuScreenLeft = menuRect ? research.x + menuRect.left : -1;
    const menuScreenRight = menuRect ? menuScreenLeft + menuRect.width : -1;
    const marketRight = market.x + market.width;
    const collectorRight = collector.x + collector.width;
    return {
      mode,
      marketOpen: navigationState().marketOpen === true,
      collectorOpen: navigationState().collectorOpen === true,
      market,
      research,
      collector,
      menuRect,
      menuScreenLeft,
      menuScreenRight,
      marketContent,
      researchContent,
      menuFixedAtLeft: menuScreenLeft === 0 && research.x === 0,
      marketStartsAfterMenu: !navigationState().marketOpen || market.x === menuScreenRight,
      marketFillsResearchMain: !navigationState().marketOpen || marketRight === research.x + research.width,
      menuAlignedWithResearch: menuScreenLeft === research.x,
      collectorStartsAfterMenu: !navigationState().collectorOpen || collector.x === menuScreenRight,
      collectorFillsResearchMain: !navigationState().collectorOpen || collectorRight === research.x + research.width,
      researchEndsAtWindow: research.x + research.width === mainWindow.getContentBounds().width,
      centralVisibleIsMarket: !navigationState().marketOpen
        || (marketContent.marker === 'pinduoduo-market-fixture'
          && market.x === menuScreenRight && marketRight === research.x + research.width),
      duplicateCollectorPlaceholderHidden: !navigationState().collectorOpen
        || (researchContent.collectorPlaceholder && collector.x === menuScreenRight
          && collectorRight === research.x + research.width),
    };
  };
  markSmokeStage('COLLECTOR_OVERVIEW');
  showCollectorPanel(true);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const ui = await collectorView.webContents.executeJavaScript(`(() => ({
    title: document.title,
    heading: document.querySelector('.collector-control-bar h1')?.textContent || '',
    pickButtons: document.querySelectorAll('[data-pick]').length,
    workspaceTabs: document.querySelectorAll('[data-workspace-tab]:not([hidden])').length,
    newMonitorButton: document.querySelector('#compact-monitor-new')?.textContent.trim() || '',
    compactTaskSelect: Boolean(document.querySelector('#compact-task-select')),
    compactBatch: Boolean(document.querySelector('#compact-run-all')),
    oldSidebarHidden: document.querySelector('.workspace-sidebar')?.hidden === true,
    platformPlaceholderHidden: document.querySelector('#platform-placeholder')?.hidden === true,
    advancedHidden: document.querySelector('.advanced-tools')?.hidden === true,
    legacyHidden: document.querySelector('.legacy-tools')?.hidden === true,
    monitorForm: Boolean(document.querySelector('#monitor-task-form')),
    monitorTaskList: Boolean(document.querySelector('#monitor-task-list')),
    runSelected: Boolean(document.querySelector('#run-selected')),
    runAll: Boolean(document.querySelector('#run-all')),
    runQueue: Boolean(document.querySelector('#run-queue-list')),
    reviewFilters: ['#review-product-filter', '#review-status-filter', '#review-time-filter']
      .every((selector) => Boolean(document.querySelector(selector))),
    aiReserveHidden: document.querySelector('.workspace-sidebar')?.hidden === true,
    monitorFields: ['#monitor-brand', '#monitor-product-keyword', '#monitor-search-keyword', '#monitor-standard-name', '#monitor-target-sku', '#monitor-watch-level', '#monitor-condition', '#monitor-enabled', '#monitor-top-k', '#monitor-schedule-enabled', '#monitor-interval-days']
      .every((selector) => Boolean(document.querySelector(selector))),
    scheduleForm: Boolean(document.querySelector('#monitor-schedule-form')),
    scheduleMakeup: Boolean(document.querySelector('#selected-schedule-makeup')),
  }))()`);

  markSmokeStage('COLLECTOR_WORKSPACE');
  const workspaceInteractions = await collectorView.webContents.executeJavaScript(`(() => {
    document.querySelector('#compact-monitor-new').click();
    const addFormVisible = !document.querySelector('#monitor-form-panel').hidden
      && document.querySelector('#monitor-form-title').textContent.includes('新增监控商品');
    const watchLevels = [...document.querySelectorAll('#monitor-watch-level option')].map((item) => item.value);
    return { addFormVisible, watchLevels };
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const addImage = await capturePageWithRetry(collectorView.webContents, 'COLLECTOR_WORKSPACE');
  fs.writeFileSync(path.join(__dirname, 'collector-ui-add-monitor-smoke.png'), addImage.toPNG());
  await collectorView.webContents.executeJavaScript(`document.querySelector('#monitor-cancel').click()`);
  await new Promise((resolve) => setTimeout(resolve, 180));
  const dailyWorkspaceInteractions = await collectorView.webContents.executeJavaScript(`(() => {
    const taskSelect = document.querySelector('#compact-task-select');
    if (taskSelect?.options.length) {
      taskSelect.selectedIndex = 0;
      taskSelect.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const reviewTab = document.querySelector('[data-workspace-tab="review"]');
    if (reviewTab) reviewTab.click();
    const reviewProductFilter = document.querySelector('#review-product-filter');
    if (reviewProductFilter) {
      reviewProductFilter.value = '';
      reviewProductFilter.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return {
      monitorChecks: document.querySelectorAll('[data-monitor-check]').length,
      runButtonsReady: Boolean(document.querySelector('#run-selected') && document.querySelector('#run-all')),
      queueVisible: Boolean(document.querySelector('#run-queue-list')),
      reviewQueueVisible: Boolean(document.querySelector('#unified-review-list')),
      reviewFiltersReady: ['#review-product-filter', '#review-status-filter', '#review-time-filter']
        .every((selector) => Boolean(document.querySelector(selector))),
      scheduleEnabled: document.querySelector('#selected-schedule-enabled')?.checked === true,
      scheduleIntervalDays: document.querySelector('#selected-interval-days')?.value || '',
      scheduleOverdue: document.querySelector('#selected-schedule-status')?.textContent.includes('已到期') === true,
      scheduleMakeupVisible: document.querySelector('#selected-schedule-makeup')?.hidden === false,
      overdueRows: document.querySelectorAll('.monitor-tree-row.schedule-overdue').length,
    };
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 180));
  const reviewImage = await capturePageWithRetry(collectorView.webContents, 'REVIEW_QUEUE');
  fs.writeFileSync(path.join(__dirname, 'collector-ui-review-queue-smoke.png'), reviewImage.toPNG());
  markSmokeStage('REVIEW_QUEUE');
  const reviewsBefore = gate0Controller.queueStore.snapshot().reviews;
  const reviewRecordBefore = reviewsBefore.find((entry) => entry.status === 'PENDING_REVIEW')
    || reviewsBefore.find((entry) => entry.id === 'queue_review_1788182111671_0aeb733b')
    || reviewsBefore[0];
  const expectedReviewPanel = reviewRecordBefore ? await buildQueueReviewPanel(reviewRecordBefore.id) : null;
  const reviewPanel = reviewRecordBefore ? await collectorView.webContents.executeJavaScript(`(async () => {
    const button = [...document.querySelectorAll('[data-review-open]')]
      .find((entry) => entry.dataset.reviewOpen === ${JSON.stringify(reviewRecordBefore.id)});
    if (!button) return { found: false };
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const panel = document.querySelector('#review-detail-view');
    const snapshot = {
      found: true,
      inline: !panel.hidden && document.querySelector('#review-list-view').hidden,
      noDialog: !document.querySelector('dialog'),
      product: document.querySelector('#review-detail-product').textContent,
      sku: document.querySelector('#review-detail-sku').textContent,
      formalPrice: document.querySelector('#review-detail-formal-price').textContent,
      progress: document.querySelector('#review-detail-progress').textContent,
      candidateCards: document.querySelectorAll('.review-candidate-card').length,
      currentCandidateCards: document.querySelectorAll('.review-candidate-current').length,
      approveActions: document.querySelectorAll('[data-candidate-action="APPROVE"]').length,
      rejectActions: document.querySelectorAll('[data-candidate-action="REJECT"]').length,
      deferActions: document.querySelectorAll('[data-candidate-action="DEFER"]').length,
      knowledgeNotice: document.querySelector('#review-knowledge-notice').textContent,
      originWarning: document.querySelector('#review-detail-origin-warning').textContent,
      evidenceRefs: document.querySelectorAll('.review-candidate-card .evidence-reference code').length,
      sourceButtons: document.querySelectorAll('.review-candidate-card [data-open-review-source]').length,
      hasReasonFields: Boolean(document.querySelector('[data-candidate-reason]')),
      hasNoteFields: Boolean(document.querySelector('[data-candidate-note]')),
      hasStopControls: Boolean(document.querySelector('[data-candidate-stop]')),
      hasSecondStep: Boolean(document.querySelector('#review-inline-confirmation')),
      focusMode: document.body.classList.contains('review-focus-mode'),
      currentPrompt: document.querySelector('#review-current-prompt').textContent,
    };
    snapshot.directActionCount = document.querySelectorAll('[data-candidate-action]').length;
    document.querySelector('#review-detail-back').click();
    snapshot.returnedToList = !document.querySelector('#review-list-view').hidden;
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 250));
    document.querySelector('#review-detail-keep').click();
    snapshot.keepReturnedToList = !document.querySelector('#review-list-view').hidden;
    return snapshot;
  })()`) : { found: false };
  const legacyReviewSeed = gate0Controller.queueStore.snapshot().reviews
    .find((entry) => entry.id === 'fixture-review-legacy-3-of-3');
  const legacyPanelModel = legacyReviewSeed ? await buildQueueReviewPanel(legacyReviewSeed.id) : null;
  const legacyReview = legacyReviewSeed
    ? gate0Controller.queueStore.snapshot().reviews.find((entry) => entry.id === legacyReviewSeed.id)
    : null;
  const legacyQueueItems = legacyReview
    ? gate0Controller.queueStore.snapshot().items.filter((entry) => legacyReview.queueItemIds.includes(entry.id))
    : [];
  const legacyTask = legacyReview
    ? gate0Controller.taskStore.snapshot().tasks.find((entry) => entry.id === legacyReview.taskId)
    : null;
  if (legacyReview) {
    await collectorView.webContents.executeJavaScript(`(() => {
      const select = document.querySelector('#compact-task-select');
      select.value = ${JSON.stringify(legacyReview.taskId)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('[data-workspace-tab="review"]')?.click();
      const reviewFilter = document.querySelector('#review-product-filter');
      reviewFilter.value = ${JSON.stringify(legacyReview.taskId)};
      reviewFilter.dispatchEvent(new Event('change', { bubbles: true }));
      if (!document.querySelector('#review-detail-view')?.hidden) document.querySelector('#review-detail-back')?.click();
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  const legacyOuterText = legacyReview ? await collectorView.webContents.executeJavaScript(`(() => (
    document.querySelector('[data-review-id="${legacyReview.id}"]')?.textContent || ''
  ))()`) : '';
  const legacyScreenshot = legacyReview
    ? await saveVisualScreenshot(collectorView.webContents, 'collector-ui-review-coordinated-smoke.png', 'REVIEW_COORDINATED')
    : { captured: false };
  if (reviewRecordBefore) {
    await collectorView.webContents.executeJavaScript(`(() => {
      const select = document.querySelector('#compact-task-select');
      select.value = ${JSON.stringify(reviewRecordBefore.taskId)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('[data-workspace-tab="review"]')?.click();
      const reviewFilter = document.querySelector('#review-product-filter');
      reviewFilter.value = ${JSON.stringify(reviewRecordBefore.taskId)};
      reviewFilter.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  const legacyHomeHtml = await (await fetch(`${BACKEND_URL}/home`)).text();
  const legacyPendingMatch = legacyHomeHtml.match(/<span>待审核<\/span><strong>(\d+)<\/strong>/);
  const legacyReviewCoordination = {
    found: Boolean(legacyReview),
    status: legacyReview?.status || '',
    currentPriceMinor: legacyReview?.currentPriceMinor ?? null,
    summary: legacyReview?.candidateReviewSummary || null,
    decisions: (legacyReview?.candidateReviews || []).map((entry) => ({
      runId: entry.runId, candidateId: entry.candidateId, decision: entry.decision, reason: entry.reason,
    })),
    approvedEvidenceCount: legacyReview?.approvedCandidateEvidence?.length || 0,
    ingestAuthorized: legacyReview?.ingestAuthorized === true,
    formalIngestStatus: legacyReview?.formalIngestStatus || '',
    queueStatuses: legacyQueueItems.map((entry) => entry.status),
    queuePrices: legacyQueueItems.map((entry) => entry.lowestPriceMinor ?? null),
    taskStatus: legacyTask?.status || '',
    taskQueueStatus: legacyTask?.queueStatus || '',
    detailProgress: legacyPanelModel ? `${legacyPanelModel.handledCount}/${legacyPanelModel.candidateCards.length}` : '',
    sourceAddressTexts: legacyPanelModel?.candidateCards.map((entry) => entry.evidence.sourceAddressText) || [],
    sourceUrls: legacyPanelModel?.candidateCards.map((entry) => entry.evidence.sourceUrl) || [],
    outerText: legacyOuterText.replace(/\s+/g, ' ').trim(),
    homePendingCount: legacyPendingMatch ? Number(legacyPendingMatch[1]) : null,
    screenshotCaptured: legacyScreenshot.captured === true,
    activeCandidateCount: legacyReview?.activeCandidateRefs?.length ?? null,
    archivedCandidateCount: legacyReview?.archivedCandidateRefCount ?? null,
    historicalCandidateCount: legacyReview?.candidateRefs?.length ?? null,
    hiddenFromCurrentList: legacyOuterText.trim() === '',
  };
  if (reviewRecordBefore) {
    await collectorView.webContents.executeJavaScript(`document.querySelector('[data-review-open="${reviewRecordBefore.id}"]').click()`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const panelImage = await capturePageWithRetry(collectorView.webContents, 'REVIEW_PANEL');
    fs.writeFileSync(path.join(__dirname, 'collector-ui-review-panel-smoke.png'), panelImage.toPNG());
    await collectorView.webContents.executeJavaScript(`document.querySelector('#review-detail-back').click()`);
  }
  const reviewRecordAfter = reviewRecordBefore
    ? gate0Controller.queueStore.snapshot().reviews.find((entry) => entry.id === reviewRecordBefore.id)
    : null;
  const reviewUnchanged = reviewRecordBefore && reviewRecordAfter
    ? JSON.stringify(reviewRecordBefore) === JSON.stringify(reviewRecordAfter)
    : false;
  markSmokeStage('ISOLATED_REVIEW_RULE');
  let isolatedRuleInteraction = { exercised: false };
  if (ISOLATED_SMOKE_DATA_DIR && reviewRecordBefore) {
    isolatedRuleInteraction = await collectorView.webContents.executeJavaScript(`(async () => {
      const button = document.querySelector('[data-review-open="${reviewRecordBefore.id}"]');
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 250));
       const firstCard = document.querySelector('[data-candidate-key*="fixture-candidate-315"]');
       firstCard.querySelector('[data-candidate-action="APPROVE"]').click();
       await new Promise((resolve) => setTimeout(resolve, 550));
       const secondCard = document.querySelector('[data-candidate-key*="fixture-candidate-335"]');
       secondCard.querySelector('[data-candidate-action="REJECT"]').click();
       await new Promise((resolve) => setTimeout(resolve, 900));
       const savedStatus = [...document.querySelectorAll('.candidate-review-status')].map((entry) => entry.textContent).join('；');
      const restore = document.querySelector('[data-restore-rule]');
      const restoreVisible = Boolean(restore);
      if (restore) restore.click();
      await new Promise((resolve) => setTimeout(resolve, 350));
      const restored = !document.querySelector('[data-restore-rule]');
      document.querySelector('#review-detail-back').click();
      return { exercised: true, savedStatus, restoreVisible, restored };
    })()`);
    const isolatedQueue = gate0Controller.queueStore.snapshot();
    const isolatedReview = isolatedQueue.reviews.find((entry) => entry.id === reviewRecordBefore.id);
    const savedDecisions = isolatedReview?.candidateReviews || [];
    const exclusion = isolatedQueue.candidateExclusions.find((entry) => entry.monitorTaskId === reviewRecordBefore.taskId);
    isolatedRuleInteraction.persisted = savedDecisions.some((entry) => entry.candidateId === 'fixture-candidate-315' && entry.decision === 'APPROVE')
      && savedDecisions.some((entry) => entry.candidateId === 'fixture-candidate-335' && entry.decision === 'REJECT' && entry.reason === 'OTHER');
    isolatedRuleInteraction.autoIngested = isolatedReview?.status === 'REVIEW_AUTO_INGESTED'
      && isolatedReview?.formalIngestStatus === 'INGESTED_AUTO_AFTER_REVIEW'
      && isolatedReview?.formalRecord?.priceMinor === 31500;
    isolatedRuleInteraction.exclusionRestored = exclusion?.active === false;
    isolatedRuleInteraction.defaultReasonUsed = savedDecisions.find((entry) => entry.decision === 'REJECT')?.reason === 'OTHER';
  }
  const image = await capturePageWithRetry(collectorView.webContents, 'COLLECTOR_OVERVIEW');
  fs.writeFileSync(path.join(__dirname, 'collector-ui-smoke.png'), image.toPNG());

  markSmokeStage('SMALL_LAYOUT');
  const originalBounds = mainWindow.getBounds();
  mainWindow.setBounds({ ...originalBounds, width: 1050, height: 680 });
  layoutViews();
  await new Promise((resolve) => setTimeout(resolve, 350));
  const smallPanel = reviewRecordBefore ? await collectorView.webContents.executeJavaScript(`(async () => {
    const statusFilter = document.querySelector('#review-status-filter');
    statusFilter.value = 'ALL';
    statusFilter.dispatchEvent(new Event('change', { bubbles: true }));
    const button = [...document.querySelectorAll('[data-review-open]')]
      .find((entry) => entry.dataset.reviewOpen === ${JSON.stringify(reviewRecordBefore.id)});
    if (!button) return { inline: false, noHorizontalOverflow: false, verticalScrollAvailable: false };
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const panel = document.querySelector('#review-detail-view');
    const rect = panel.getBoundingClientRect();
    return {
      inline: !panel.hidden,
      noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth,
      verticalScrollAvailable: document.documentElement.scrollHeight >= document.documentElement.clientHeight,
      viewport: { width: innerWidth, height: innerHeight },
      rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
    };
  })()`) : { fits: false };
  const smallImage = await capturePageWithRetry(collectorView.webContents, 'SMALL_LAYOUT');
  fs.writeFileSync(path.join(__dirname, 'collector-ui-small-smoke.png'), smallImage.toPNG());
  if (reviewRecordBefore) await collectorView.webContents.executeJavaScript(`document.querySelector('#review-detail-back').click()`);
  const smallLayout = calculateViewLayout(1050, 680, {
    toolbarHeight: TOOLBAR_HEIGHT, collectorOpen: true, marketOpen: false,
  });
  mainWindow.setBounds(originalBounds);
  layoutViews();

  markSmokeStage('TOOLBAR');
  showMarketPanel(true);
  sendNavigationState();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const toolbarControls = await toolbarView.webContents.executeJavaScript(`(() => ({
    zoomOut: Boolean(document.querySelector('#zoom-out')),
    zoomReset: Boolean(document.querySelector('#zoom-reset')),
    zoomIn: Boolean(document.querySelector('#zoom-in')),
    marketToolsVisible: !document.querySelector('#market-tools')?.hidden,
    closeMarket: Boolean(document.querySelector('#close-market')),
    oldCollectorButtonMissing: !document.querySelector('#collector'),
    oldAddButtonMissing: !document.querySelector('#add-current'),
  }))()`);
  changeMarketZoom('out');
  const zoomAfterOut = navigationState().zoomPercent;
  changeMarketZoom('reset');
  const zoomAfterReset = navigationState().zoomPercent;
  showMarketPanel(false);
  const marketCollapsed = navigationState().marketOpen === false;
  showCollectorPanel(false);
  const collectorCollapsed = navigationState().collectorOpen === false;

  const visualScreenshots = {};
  mainWindow.setBounds({ ...originalBounds, width: 1050, height: 680 });
  layoutViews();
  await new Promise((resolve) => setTimeout(resolve, 120));
  markSmokeStage('HOME_WORKBENCH_LOAD');
  await researchView.webContents.loadURL(`${BACKEND_URL}/home`);
  const homeWorkbench = await researchView.webContents.executeJavaScript(`(() => ({
    title: document.querySelector('.dashboard-heading h1')?.textContent || '',
    metricCount: document.querySelectorAll('.dashboard-metrics > a').length,
    metrics: [...document.querySelectorAll('.dashboard-metrics > a')].map((item) => item.textContent.trim()),
    hasOverdueMetric: [...document.querySelectorAll('.dashboard-metrics > a')]
      .some((item) => item.textContent.includes('定时到期') && item.textContent.includes('需人工点击补采')),
    hasFalseDueCountdown: document.body.textContent.includes('今天到期'),
    hasCandidateClaim: document.body.textContent.includes('新增候选商品'),
    purchaseManualOnly: document.body.textContent.includes('不会自动下单'),
    localMode: document.body.textContent.includes('本机模式'),
    currentMainText: document.querySelector('.side-menu-main[aria-current="page"]')?.textContent || '',
    currentMainItems: document.querySelectorAll('.side-menu-main[aria-current="page"]').length,
    noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    visiblePageTitles: [...document.querySelectorAll('h1')].filter((item) => item.getBoundingClientRect().height > 0).length,
  }))()`);
  visualScreenshots.home = await saveVisualScreenshot(
    researchView.webContents, 'visual-home-smoke.png', 'VISUAL_HOME',
  );

  markSmokeStage('SELECTION_WORKBENCH_LOAD');
  await researchView.webContents.loadURL(`${BACKEND_URL}/selections`);
  const selectionWorkbench = await researchView.webContents.executeJavaScript(`(() => ({
    title: document.querySelector('.selection-title h1')?.textContent || '',
    cards: document.querySelectorAll('.selection-card').length,
    presetVisible: document.body.textContent.includes('3D打印机喷嘴'),
    allResearch: [...document.querySelectorAll('.selection-status')].every((item) => item.textContent.includes('待研究')),
    filterForm: Boolean(document.querySelector('.selection-filters')),
    poolTab: Boolean(document.querySelector('a[href="/selections?view=pool"]')),
    currentMainText: document.querySelector('.side-menu-main[aria-current="page"]')?.textContent || '',
    currentMainItems: document.querySelectorAll('.side-menu-main[aria-current="page"]').length,
    noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    visiblePageTitles: [...document.querySelectorAll('h1')].filter((item) => item.getBoundingClientRect().height > 0).length,
  }))()`);
  visualScreenshots.selection = await saveVisualScreenshot(
    researchView.webContents, 'visual-selection-smoke.png', 'VISUAL_SELECTION',
  );

  markSmokeStage('PURCHASE_WORKBENCH_LOAD');
  await researchView.webContents.loadURL(`${BACKEND_URL}/purchases/new`);
  const purchaseWorkbench = await researchView.webContents.executeJavaScript(`(() => ({
    title: document.querySelector('.page-title-row h1')?.textContent || '',
    form: Boolean(document.querySelector('.purchase-form[action="/purchases"]')),
    fields: [...document.querySelectorAll('.purchase-form [name]')].map((item) => item.name),
    manualOnly: document.body.textContent.includes('不会自动下单') || document.body.textContent.includes('不会自动填目标价或触发采购'),
    noOrderControls: ![...document.querySelectorAll('button,a,input')].some((item) => /下单|支付|购物车/.test(item.textContent || item.value || '')),
    currentMainText: document.querySelector('.side-menu-main[aria-current="page"]')?.textContent || '',
    currentMainItems: document.querySelectorAll('.side-menu-main[aria-current="page"]').length,
    noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    visiblePageTitles: [...document.querySelectorAll('h1')].filter((item) => item.getBoundingClientRect().height > 0).length,
  }))()`);
  visualScreenshots.purchase = await saveVisualScreenshot(
    researchView.webContents, 'visual-purchase-new-smoke.png', 'VISUAL_PURCHASE',
  );

  markSmokeStage('ACCOUNT_WORKBENCH_LOAD');
  await researchView.webContents.loadURL(`${BACKEND_URL}/account`);
  const accountWorkbench = await researchView.webContents.executeJavaScript(`(() => ({
    title: document.querySelector('.page-title-row h1')?.textContent || '',
    cloudDisabled: Boolean([...document.querySelectorAll('button')].find((item) => item.textContent.includes('云端登录'))?.disabled),
    noLoginForm: !document.querySelector('input[type="password"], form[action*="login"], form[action*="cloud"]'),
    localOnly: document.body.textContent.includes('数据只保存在这台电脑'),
    currentMainText: document.querySelector('.side-menu-main[aria-current="page"]')?.textContent || '',
    currentMainItems: document.querySelectorAll('.side-menu-main[aria-current="page"]').length,
    noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    visiblePageTitles: [...document.querySelectorAll('h1')].filter((item) => item.getBoundingClientRect().height > 0).length,
  }))()`);
  visualScreenshots.account = await saveVisualScreenshot(
    researchView.webContents, 'visual-account-smoke.png', 'VISUAL_ACCOUNT',
  );

  markSmokeStage('MONITOR_WORKBENCH_LOAD');
  mainWindow.setBounds({ ...originalBounds, width: 1050, height: 680 });
  layoutViews();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=A`);
  await researchView.webContents.executeJavaScript(`window.localStorage.removeItem('daogou-record-menu-expanded')`);
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=A`);
  const recordMenuPersistence = {};
  recordMenuPersistence.defaultState = await researchView.webContents.executeJavaScript(`(() => ({
    expanded: document.querySelector('.menu-expand-toggle')?.getAttribute('aria-expanded') || '',
    hidden: Boolean(document.querySelector('#record-level-menu')?.hidden),
    currentLevel: document.querySelector('[data-record-current-level]')?.textContent || '',
    globalAlert: document.querySelector('.record-menu-parent b')?.textContent || '',
    stored: window.localStorage.getItem('daogou-record-menu-expanded'),
  }))()`);
  await researchView.webContents.executeJavaScript(`document.querySelector('.menu-expand-toggle').click()`);
  recordMenuPersistence.mouseExpanded = await researchView.webContents.executeJavaScript(`(() => ({
    expanded: document.querySelector('.menu-expand-toggle')?.getAttribute('aria-expanded') || '',
    hidden: Boolean(document.querySelector('#record-level-menu')?.hidden),
    stored: window.localStorage.getItem('daogou-record-menu-expanded'),
  }))()`);
  const levelReloaded = new Promise((resolve) => researchView.webContents.once('did-finish-load', resolve));
  await researchView.webContents.executeJavaScript(`document.querySelector('[data-record-level="A"]').click()`);
  await levelReloaded;
  recordMenuPersistence.afterLevelClick = await researchView.webContents.executeJavaScript(`(() => ({
    title: document.querySelector('.workbench-title h1')?.textContent || '',
    expanded: document.querySelector('.menu-expand-toggle')?.getAttribute('aria-expanded') || '',
    hidden: Boolean(document.querySelector('#record-level-menu')?.hidden),
    stored: window.localStorage.getItem('daogou-record-menu-expanded'),
  }))()`);
  await researchView.webContents.executeJavaScript(`(() => {
    const toggle = document.querySelector('.menu-expand-toggle');
    toggle.focus();
    return toggle.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 80));
  recordMenuPersistence.keyboardCollapsed = await researchView.webContents.executeJavaScript(`(() => ({
    title: document.querySelector('.workbench-title h1')?.textContent || '',
    expanded: document.querySelector('.menu-expand-toggle')?.getAttribute('aria-expanded') || '',
    hidden: Boolean(document.querySelector('#record-level-menu')?.hidden),
    focused: document.activeElement === document.querySelector('.menu-expand-toggle'),
    currentLevel: document.querySelector('[data-record-current-level]')?.textContent || '',
    stored: window.localStorage.getItem('daogou-record-menu-expanded'),
  }))()`);
  await researchView.webContents.loadURL(`${BACKEND_URL}/home`);
  recordMenuPersistence.otherMenuState = await researchView.webContents.executeJavaScript(`(() => ({
    expanded: document.querySelector('.menu-expand-toggle')?.getAttribute('aria-expanded') || '',
    hidden: Boolean(document.querySelector('#record-level-menu')?.hidden),
    parentPath: document.querySelector('[data-record-parent]')?.getAttribute('href') || '',
    currentLevel: document.querySelector('[data-record-current-level]')?.textContent || '',
  }))()`);
  const parentReloaded = new Promise((resolve) => researchView.webContents.once('did-finish-load', resolve));
  await researchView.webContents.executeJavaScript(`document.querySelector('[data-record-parent]').click()`);
  await parentReloaded;
  recordMenuPersistence.returnedState = await researchView.webContents.executeJavaScript(`(() => ({
    title: document.querySelector('.workbench-title h1')?.textContent || '',
    expanded: document.querySelector('.menu-expand-toggle')?.getAttribute('aria-expanded') || '',
    hidden: Boolean(document.querySelector('#record-level-menu')?.hidden),
    currentLevel: document.querySelector('[data-record-current-level]')?.textContent || '',
  }))()`);
  const refreshed = new Promise((resolve) => researchView.webContents.once('did-finish-load', resolve));
  researchView.webContents.reload();
  await refreshed;
  recordMenuPersistence.refreshedState = await researchView.webContents.executeJavaScript(`(() => ({
    expanded: document.querySelector('.menu-expand-toggle')?.getAttribute('aria-expanded') || '',
    hidden: Boolean(document.querySelector('#record-level-menu')?.hidden),
    stored: window.localStorage.getItem('daogou-record-menu-expanded'),
  }))()`);
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=B&search=${encodeURIComponent('脱敏商品甲')}`);
  recordMenuPersistence.searchState = await researchView.webContents.executeJavaScript(`(() => ({
    title: document.querySelector('.workbench-title h1')?.textContent || '',
    expanded: document.querySelector('.menu-expand-toggle')?.getAttribute('aria-expanded') || '',
    hidden: Boolean(document.querySelector('#record-level-menu')?.hidden),
    currentLevel: document.querySelector('[data-record-current-level]')?.textContent || '',
    stored: window.localStorage.getItem('daogou-record-menu-expanded'),
  }))()`);

  const platformMenuPersistence = {};
  await researchView.webContents.executeJavaScript(`window.localStorage.removeItem('daogou-platform-menu-expanded')`);
  await researchView.webContents.loadURL(`${BACKEND_URL}/home`);
  platformMenuPersistence.defaultState = await researchView.webContents.executeJavaScript(`(() => ({
    open: Boolean(document.querySelector('.platform-menu')?.open),
    expanded: document.querySelector('.platform-menu > summary')?.getAttribute('aria-expanded') || '',
    stored: window.localStorage.getItem('daogou-platform-menu-expanded'),
  }))()`);
  await researchView.webContents.executeJavaScript(`document.querySelector('.platform-menu > summary').click()`);
  await new Promise((resolve) => setTimeout(resolve, 40));
  platformMenuPersistence.mouseExpanded = await researchView.webContents.executeJavaScript(`(() => ({
    open: Boolean(document.querySelector('.platform-menu')?.open),
    expanded: document.querySelector('.platform-menu > summary')?.getAttribute('aria-expanded') || '',
    stored: window.localStorage.getItem('daogou-platform-menu-expanded'),
  }))()`);
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=A`);
  platformMenuPersistence.afterNavigation = await researchView.webContents.executeJavaScript(`(() => ({
    open: Boolean(document.querySelector('.platform-menu')?.open),
    expanded: document.querySelector('.platform-menu > summary')?.getAttribute('aria-expanded') || '',
    stored: window.localStorage.getItem('daogou-platform-menu-expanded'),
  }))()`);
  await researchView.webContents.executeJavaScript(`document.querySelector('.platform-menu > summary').click()`);
  await new Promise((resolve) => setTimeout(resolve, 40));
  platformMenuPersistence.mouseCollapsed = await researchView.webContents.executeJavaScript(`(() => ({
    open: Boolean(document.querySelector('.platform-menu')?.open),
    expanded: document.querySelector('.platform-menu > summary')?.getAttribute('aria-expanded') || '',
    stored: window.localStorage.getItem('daogou-platform-menu-expanded'),
  }))()`);
  const platformReloaded = new Promise((resolve) => researchView.webContents.once('did-finish-load', resolve));
  researchView.webContents.reload();
  await platformReloaded;
  platformMenuPersistence.afterReload = await researchView.webContents.executeJavaScript(`(() => ({
    open: Boolean(document.querySelector('.platform-menu')?.open),
    expanded: document.querySelector('.platform-menu > summary')?.getAttribute('aria-expanded') || '',
    stored: window.localStorage.getItem('daogou-platform-menu-expanded'),
  }))()`);
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=A`);
  markSmokeStage('MONITOR_WORKBENCH_INSPECT');
  const monitorWorkbench = await researchView.webContents.executeJavaScript(`(() => {
    const recorded = [...document.querySelectorAll('.calendar-cell:not(.blank)')];
    const firstRecorded = recorded[0];
    if (firstRecorded) firstRecorded.querySelector('summary').click();
    const products = [...document.querySelectorAll('.monitor-product-row')];
    products[0]?.querySelector(':scope > summary').click();
    const firstOpened = Boolean(products[0]?.open);
    products[1]?.querySelector(':scope > summary').click();
    const exclusiveDetails = products.length === 1
      ? firstOpened
      : firstOpened && !products[0]?.open && Boolean(products[1]?.open);
    products[0]?.querySelector(':scope > summary').click();
    products[0]?.scrollIntoView({ block: 'start' });
    return {
      title: document.querySelector('.workbench-title h1')?.textContent || '',
      searchOnly: document.querySelector('.workbench-search')?.children.length === 3,
      sideMenu: Boolean(document.querySelector('.workbench-side-menu')),
      noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      viewportWidth: document.documentElement.clientWidth,
      platformMenu: Boolean(document.querySelector('.platform-menu')),
      pinduoduoEntry: document.querySelector('[data-platform-open="pinduoduo"]')?.textContent || '',
      enabledPlatforms: [...document.querySelectorAll('[data-platform-open]')].map((entry) => entry.dataset.platformOpen),
      fixturePlatformStatuses: ['taobao', 'douyin', 'xiaohongshu'].map((platform) => (
        document.querySelector('[data-platform-open="' + platform + '"] [data-platform-status]')?.textContent || ''
      )),
      imageEntry: document.querySelector('a[href*="workspace=image"]')?.textContent || '',
      videoEntry: document.querySelector('a[href*="workspace=video"]')?.textContent || '',
      levelMenuItems: document.querySelectorAll('.level-menu-item').length,
      activeLevel: document.querySelector('.level-menu-item.active span')?.textContent || '',
      recordParentCurrent: document.querySelector('[data-record-parent]')?.getAttribute('aria-current') || '',
      currentMainItems: document.querySelectorAll('.side-menu-main[aria-current="page"]').length,
      currentLevelItems: document.querySelectorAll('.level-menu-item[aria-current="page"]').length,
      recordToggleExpanded: document.querySelector('.menu-expand-toggle')?.getAttribute('aria-expanded') || '',
      rows: products.length,
      productVisible: products[0]?.querySelector('.row-product')?.textContent || '',
      currentPrice: products[0]?.querySelector('.row-price')?.textContent || '',
      changeText: products[0]?.querySelector(':scope > summary .change-indicator')?.textContent || '',
      safeLink: products[0]?.querySelector('.compact-link')?.getAttribute('href') || '',
      calendarCells: document.querySelectorAll('#monitor-workbench .calendar-cell').length,
      calendarSummaryCells: document.querySelectorAll('#monitor-workbench .calendar-summary-cell').length,
      recordedCells: recorded.length,
      hasUp: Boolean(document.querySelector('#monitor-workbench .calendar-cell.up')),
      hasDown: Boolean(document.querySelector('#monitor-workbench .calendar-cell.down')),
      hasSame: Boolean(document.querySelector('#monitor-workbench .calendar-cell.same')),
      detailOpened: Boolean(firstRecorded?.open && firstRecorded.querySelector('.calendar-popover')),
      alertAction: Boolean(document.querySelector('#monitor-workbench form[action*="/detections/"]')),
      globalAlert: document.querySelector('.record-menu-parent b')?.textContent || '',
      levelAlert: [...document.querySelectorAll('.level-menu-item')]
        .find((item) => item.querySelector('span')?.textContent === 'A级')?.querySelector('b')?.textContent || '',
      exclusiveDetails,
      singleLevelOnly: !document.querySelector('#monitor-workbench .monitor-level-group'),
      noProductCards: document.querySelectorAll('#monitor-workbench .product-card, #monitor-workbench .watch-group').length === 0,
    };
  })()`);
  monitorWorkbench.windowBounds = mainWindow.getBounds();
  visualScreenshots.recordsA = await saveVisualScreenshot(
    researchView.webContents, 'visual-records-a-smoke.png', 'VISUAL_RECORDS_A',
  );
  monitorWorkbench.visualTheme = await researchView.webContents.executeJavaScript(`(() => ({
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    menuBackground: getComputedStyle(document.querySelector('.workbench-side-menu')).backgroundColor,
    menuWidth: Math.round(document.querySelector('.workbench-side-menu').getBoundingClientRect().width),
    noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    visiblePageTitles: [...document.querySelectorAll('h1')].filter((item) => item.getBoundingClientRect().height > 0).length,
  }))()`);
  monitorWorkbench.recordLevelLayouts = {};
  markSmokeStage('MONITOR_WORKBENCH_PLATFORM_ENTRY');
  await researchView.webContents.executeJavaScript(`document.querySelector('[data-platform-open="pinduoduo"]').click()`);
  await new Promise((resolve) => setTimeout(resolve, 120));
  monitorWorkbench.recordLevelLayouts.A = await viewLayerSnapshot('records-A-market-open');
  monitorWorkbench.platformConcurrentState = await researchView.webContents.executeJavaScript(`(() => ({
    platformActive: document.querySelector('[data-platform-open="pinduoduo"]')?.dataset.platformActive || '',
    platformPressed: document.querySelector('[data-platform-open="pinduoduo"]')?.getAttribute('aria-pressed') || '',
    platformStatus: document.querySelector('[data-platform-status]')?.textContent || '',
    recordParentCurrent: document.querySelector('[data-record-parent]')?.getAttribute('aria-current') || '',
    levelCurrent: document.querySelector('.level-menu-item[aria-current="page"] span')?.textContent || '',
  }))()`);
  visualScreenshots.marketLeft = await saveVisualScreenshot(
    marketView.webContents, 'visual-market-left-smoke.png', 'VISUAL_MARKET_LEFT',
  );
  monitorWorkbench.platformFirstOpen = monitorWorkbench.recordLevelLayouts.A.marketOpen;
  showMarketPanel(false);
  monitorWorkbench.platformCollapsed = navigationState().marketOpen === false;
  await new Promise((resolve) => setTimeout(resolve, 40));
  monitorWorkbench.platformClosedState = await researchView.webContents.executeJavaScript(`(() => ({
    platformActive: document.querySelector('[data-platform-open="pinduoduo"]')?.dataset.platformActive || '',
    platformStatus: document.querySelector('[data-platform-status]')?.textContent || '',
  }))()`);
  monitorWorkbench.collapsedLayout = await viewLayerSnapshot('records-A-market-closed');
  await researchView.webContents.executeJavaScript(`document.querySelector('[data-platform-open="pinduoduo"]').click()`);
  await new Promise((resolve) => setTimeout(resolve, 120));
  monitorWorkbench.reopenedLayout = await viewLayerSnapshot('records-A-market-reopened');
  monitorWorkbench.platformReopened = monitorWorkbench.reopenedLayout.marketOpen;
  showMarketPanel(false);
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=B`);
  monitorWorkbench.levelSwitch = await researchView.webContents.executeJavaScript(`(() => ({
    activeLevel: document.querySelector('.level-menu-item.active span')?.textContent || '',
    title: document.querySelector('.workbench-title h1')?.textContent || '',
    products: [...document.querySelectorAll('.row-product strong')].map((item) => item.textContent),
    parentPath: document.querySelector('[data-record-parent]')?.getAttribute('href') || '',
    recordParentCurrent: document.querySelector('[data-record-parent]')?.getAttribute('aria-current') || '',
    currentMainItems: document.querySelectorAll('.side-menu-main[aria-current="page"]').length,
    currentLevelItems: document.querySelectorAll('.level-menu-item[aria-current="page"]').length,
  }))()`);
  await researchView.webContents.executeJavaScript(`document.querySelector('[data-platform-open="pinduoduo"]').click()`);
  await new Promise((resolve) => setTimeout(resolve, 120));
  monitorWorkbench.recordLevelLayouts.B = await viewLayerSnapshot('records-B-market-open');
  showMarketPanel(false);
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=C`);
  await researchView.webContents.executeJavaScript(`document.querySelector('[data-platform-open="pinduoduo"]').click()`);
  await new Promise((resolve) => setTimeout(resolve, 120));
  monitorWorkbench.recordLevelLayouts.C = await viewLayerSnapshot('records-C-market-open');
  showMarketPanel(false);
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=B&search=${encodeURIComponent('脱敏商品甲')}`);
  monitorWorkbench.crossLevelSearch = await researchView.webContents.executeJavaScript(`(() => ({
    activeLevel: document.querySelector('.level-menu-item.active span')?.textContent || '',
    title: document.querySelector('.workbench-title h1')?.textContent || '',
    products: [...document.querySelectorAll('.row-product strong')].map((item) => item.textContent),
    highlighted: document.querySelectorAll('.monitor-product-row.search-hit').length,
  }))()`);
  markSmokeStage('GENERATION_PLANNING_PAGES');
  const generationPlanning = {};
  for (const workspace of ['api', 'ai', 'copy', 'image', 'video']) {
    await researchView.webContents.loadURL(`${BACKEND_URL}/products?workspace=${workspace}&level=A`);
    generationPlanning[workspace] = await researchView.webContents.executeJavaScript(`(() => {
      const page = document.querySelector('.generation-planning-page');
      return {
        title: page?.querySelector('h1')?.textContent || '',
        status: page?.querySelector('p')?.textContent || '',
        returnPath: page?.querySelector('a')?.getAttribute('href') || '',
        executableControls: page?.querySelectorAll('button, input, textarea, select, form').length ?? -1,
        sideMenuVisible: Boolean(document.querySelector('.workbench-side-menu')),
        bodyBackground: getComputedStyle(document.body).backgroundColor,
        currentMainText: document.querySelector('.side-menu-main[aria-current="page"]')?.textContent || '',
        currentMainItems: document.querySelectorAll('.side-menu-main[aria-current="page"]').length,
        currentLevelItems: document.querySelectorAll('.level-menu-item[aria-current="page"]').length,
        visiblePageTitles: [...document.querySelectorAll('h1')].filter((item) => item.getBoundingClientRect().height > 0).length,
        noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      };
    })()`);
    if (workspace === 'image') {
      visualScreenshots.planning = await saveVisualScreenshot(
        researchView.webContents, 'visual-planning-image-smoke.png', 'VISUAL_PLANNING',
      );
    }
    await researchView.webContents.executeJavaScript(`document.querySelector('[data-platform-open="pinduoduo"]').click()`);
    await new Promise((resolve) => setTimeout(resolve, 120));
    generationPlanning[workspace].marketLayout = await viewLayerSnapshot(`${workspace}-market-open`);
    showMarketPanel(false);
  }
  markSmokeStage('COLLECTOR_MARKET_LAYOUT');
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?workspace=collector&level=A`);
  await new Promise((resolve) => setTimeout(resolve, 120));
  await collectorView.webContents.executeJavaScript(`document.querySelector('#message').hidden = true`);
  visualScreenshots.collector = await saveVisualScreenshot(
    collectorView.webContents, 'visual-collector-review-smoke.png', 'VISUAL_COLLECTOR',
  );
  const collectorVisualTheme = await collectorView.webContents.executeJavaScript(`(() => ({
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    controlBackground: getComputedStyle(document.querySelector('.collector-control-bar')).backgroundColor,
    noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    visiblePageTitles: [...document.querySelectorAll('h1')].filter((item) => item.getBoundingClientRect().height > 0).length,
  }))()`);
  monitorWorkbench.collectorMenuState = await researchView.webContents.executeJavaScript(`(() => ({
    currentMainText: document.querySelector('.side-menu-main[aria-current="page"]')?.textContent || '',
    currentMainItems: document.querySelectorAll('.side-menu-main[aria-current="page"]').length,
    recordParentCurrent: document.querySelector('[data-record-parent]')?.getAttribute('aria-current') || '',
    currentLevelItems: document.querySelectorAll('.level-menu-item[aria-current="page"]').length,
  }))()`);
  await researchView.webContents.executeJavaScript(`document.querySelector('[data-platform-open="pinduoduo"]').click()`);
  await new Promise((resolve) => setTimeout(resolve, 120));
  monitorWorkbench.collectorPlatformConcurrentState = await researchView.webContents.executeJavaScript(`(() => ({
    platformActive: document.querySelector('[data-platform-open="pinduoduo"]')?.dataset.platformActive || '',
    platformStatus: document.querySelector('[data-platform-status]')?.textContent || '',
    currentMainText: document.querySelector('.side-menu-main[aria-current="page"]')?.textContent || '',
    currentMainItems: document.querySelectorAll('.side-menu-main[aria-current="page"]').length,
  }))()`);
  monitorWorkbench.collectorMarketLayout = await viewLayerSnapshot('collector-market-open');
  const marketLayerImage = await capturePageWithRetry(marketView.webContents, 'MARKET_LAYER');
  fs.writeFileSync(path.join(__dirname, 'market-view-layer-smoke.png'), marketLayerImage.toPNG());
  monitorWorkbench.marketScreenshotCaptured = !marketLayerImage.isEmpty();
  showMarketPanel(false);
  await researchView.webContents.loadURL(`${BACKEND_URL}/products?level=B&search=${encodeURIComponent('脱敏商品甲')}`);
  markSmokeStage('MONITOR_WORKBENCH_CAPTURE');
  markSmokeStage('MONITOR_WORKBENCH_ALERT_API');
  const alertCountResponse = await fetch(`${BACKEND_URL}/api/detection-alerts/count`);
  monitorWorkbench.openAlertCount = (await alertCountResponse.json()).count;
  markSmokeStage('MONITOR_WORKBENCH_SCREENSHOT');
  let workbenchImage;
  try {
    workbenchImage = await researchView.webContents.capturePage();
  } catch (error) {
    if (error.message !== 'UnknownVizError') throw error;
    markSmokeStage('MONITOR_WORKBENCH_SCREENSHOT_RETRY');
    await researchView.webContents.executeJavaScript(`document.querySelectorAll('.calendar-cell[open]').forEach((item) => { item.open = false; })`);
    await new Promise((resolve) => setTimeout(resolve, 120));
    workbenchImage = await researchView.webContents.capturePage();
  }
  fs.writeFileSync(path.join(__dirname, 'research-monitor-workbench-smoke.png'), workbenchImage.toPNG());
  monitorWorkbench.screenshotCaptured = !workbenchImage.isEmpty();
  monitorWorkbench.screenshotSize = workbenchImage.getSize();
  markSmokeStage('MONITOR_WORKBENCH_SCREENSHOT_DONE');
  mainWindow.setBounds(originalBounds);
  layoutViews();
  await new Promise((resolve) => setTimeout(resolve, 120));
  await researchView.webContents.loadURL(`${BACKEND_URL}/home`);
  visualScreenshots.homeWide = await saveVisualScreenshot(
    researchView.webContents, 'visual-home-wide-smoke.png', 'VISUAL_HOME_WIDE',
  );
  const wideVisualCheck = await researchView.webContents.executeJavaScript(`(() => ({
    viewportWidth: document.documentElement.clientWidth,
    noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    menuWidth: Math.round(document.querySelector('.workbench-side-menu').getBoundingClientRect().width),
  }))()`);

  markSmokeStage('EXTRACTION');
  const html = `<!doctype html><meta charset="utf-8"><title>拼多多测试商品</title>
    <main><h1 id="product-name">INART Batman 1/6 收藏手办</h1>
    <button id="sku">标准版</button><div id="price">¥699</div><img id="image" alt="商品主图"></main>`;
  await marketView.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  const rule = {
    productName: 'INART Batman 1/6', targetSku: '标准版', singleSku: true, exclusions: [], learnedRules: [],
    optionalPriceRange: { minCents: null, maxCents: null },
    descriptors: {
      productName: { selector: '#product-name', tagName: 'h1', text: 'INART Batman 1/6 收藏手办' },
      sku: { selector: '#sku', tagName: 'button', text: '标准版' },
      price: { selector: '#price', tagName: 'div', text: '¥699' },
      image: { selector: '#image', tagName: 'img', text: '商品主图' },
    },
  };
  const extraction = await marketView.webContents.executeJavaScript(buildExtractionScript(rule));
  const clearPriceAssessment = assessExtraction(rule, extraction, null);
  await marketView.webContents.executeJavaScript(`document.querySelector('#price').textContent = '定金 ¥99'`);
  const depositExtraction = await marketView.webContents.executeJavaScript(buildExtractionScript(rule));
  const depositAssessment = assessExtraction(rule, depositExtraction, null);
  markSmokeStage('ASSERTIONS');
  const openMarketLayouts = [
    ...Object.values(monitorWorkbench.recordLevelLayouts),
    monitorWorkbench.reopenedLayout,
    ...Object.values(generationPlanning).map((item) => item.marketLayout),
    monitorWorkbench.collectorMarketLayout,
  ];
  const viewLayoutValidation = {
    openModeCount: openMarketLayouts.length,
    allOpenModesSeparated: openMarketLayouts.every((item) => item.marketOpen
      && item.menuFixedAtLeft
      && item.marketStartsAfterMenu
      && item.marketFillsResearchMain
      && item.menuAlignedWithResearch
      && item.collectorStartsAfterMenu
      && item.collectorFillsResearchMain
      && item.researchEndsAtWindow
      && item.centralVisibleIsMarket
      && item.marketContent.title === '隔离拼多多商城视图'),
    recordsCovered: ['A', 'B', 'C'].every((level) => (
      monitorWorkbench.recordLevelLayouts[level].researchContent.workspace === 'records'
      && !monitorWorkbench.recordLevelLayouts[level].collectorOpen
    )),
    generationCovered: ['api', 'ai', 'copy', 'image', 'video'].every((workspace) => (
      generationPlanning[workspace].marketLayout.researchContent.workspace === workspace
      && !generationPlanning[workspace].marketLayout.collectorOpen
    )),
    collectorCovered: !monitorWorkbench.collectorMarketLayout.collectorOpen
      && monitorWorkbench.collectorMarketLayout.marketOpen
      && monitorWorkbench.collectorMarketLayout.researchContent.workspace === 'collector'
      && monitorWorkbench.collectorMarketLayout.duplicateCollectorPlaceholderHidden,
    collapsedRestored: !monitorWorkbench.collapsedLayout.marketOpen
      && monitorWorkbench.collapsedLayout.research.x === 0
      && monitorWorkbench.collapsedLayout.researchEndsAtWindow
      && monitorWorkbench.collapsedLayout.collector.x === monitorWorkbench.collapsedLayout.menuRect.width,
  };
  const visualValidation = {
    screenshotCount: Object.values(visualScreenshots).filter((item) => item.captured).length,
    unifiedLightTheme: monitorWorkbench.visualTheme.bodyBackground === 'rgb(243, 246, 249)'
      && collectorVisualTheme.bodyBackground === 'rgb(245, 247, 250)'
      && generationPlanning.image.bodyBackground === 'rgb(243, 246, 249)'
      && homeWorkbench.bodyBackground === 'rgb(243, 246, 249)'
      && purchaseWorkbench.bodyBackground === 'rgb(243, 246, 249)'
      && accountWorkbench.bodyBackground === 'rgb(243, 246, 249)'
      && selectionWorkbench.bodyBackground === 'rgb(243, 246, 249)',
    menuSelectionClear: monitorWorkbench.recordParentCurrent === 'page'
      && monitorWorkbench.currentMainItems === 1
      && monitorWorkbench.currentLevelItems === 1
      && monitorWorkbench.recordToggleExpanded === 'false'
      && monitorWorkbench.levelSwitch.parentPath === '/products?level=B'
      && monitorWorkbench.levelSwitch.recordParentCurrent === 'page'
      && monitorWorkbench.levelSwitch.currentMainItems === 1
      && monitorWorkbench.levelSwitch.currentLevelItems === 1
      && generationPlanning.image.currentMainText.includes('图片生成')
      && generationPlanning.image.currentMainItems === 1
      && generationPlanning.image.currentLevelItems === 0
      && generationPlanning.video.currentMainText.includes('视频生成')
      && generationPlanning.video.currentMainItems === 1
      && generationPlanning.video.currentLevelItems === 0
      && generationPlanning.api.currentMainText.includes('API接口')
      && generationPlanning.api.currentMainItems === 1
      && generationPlanning.ai.currentMainText.includes('AI助手')
      && generationPlanning.ai.currentMainItems === 1
      && generationPlanning.copy.currentMainText.includes('文案生成')
      && generationPlanning.copy.currentMainItems === 1
      && monitorWorkbench.collectorMenuState.currentMainText.includes('采集监控')
      && monitorWorkbench.collectorMenuState.currentMainItems === 1
      && monitorWorkbench.collectorMenuState.recordParentCurrent === ''
      && monitorWorkbench.collectorMenuState.currentLevelItems === 0
      && homeWorkbench.currentMainText.includes('首页')
      && homeWorkbench.currentMainItems === 1
      && purchaseWorkbench.currentMainText.includes('货品采购')
      && purchaseWorkbench.currentMainItems === 1
      && accountWorkbench.currentMainText.includes('账户')
      && accountWorkbench.currentMainItems === 1
      && selectionWorkbench.currentMainText.includes('选品中心')
      && selectionWorkbench.currentMainItems === 1,
    recordMenuPersistence: recordMenuPersistence.defaultState.expanded === 'false'
      && recordMenuPersistence.defaultState.hidden
      && recordMenuPersistence.defaultState.currentLevel === 'A级'
      && recordMenuPersistence.defaultState.globalAlert === '1'
      && recordMenuPersistence.defaultState.stored === null
      && recordMenuPersistence.mouseExpanded.expanded === 'true'
      && !recordMenuPersistence.mouseExpanded.hidden
      && recordMenuPersistence.mouseExpanded.stored === 'true'
      && recordMenuPersistence.afterLevelClick.title.includes('商品记录 · A级')
      && recordMenuPersistence.afterLevelClick.expanded === 'true'
      && !recordMenuPersistence.afterLevelClick.hidden
      && recordMenuPersistence.afterLevelClick.stored === 'true'
      && recordMenuPersistence.keyboardCollapsed.title.includes('商品记录 · A级')
      && recordMenuPersistence.keyboardCollapsed.expanded === 'false'
      && recordMenuPersistence.keyboardCollapsed.hidden
      && recordMenuPersistence.keyboardCollapsed.focused
      && recordMenuPersistence.keyboardCollapsed.currentLevel === 'A级'
      && recordMenuPersistence.keyboardCollapsed.stored === 'false'
      && recordMenuPersistence.otherMenuState.expanded === 'false'
      && recordMenuPersistence.otherMenuState.hidden
      && recordMenuPersistence.otherMenuState.parentPath === '/products?level=A'
      && recordMenuPersistence.otherMenuState.currentLevel === 'A级'
      && recordMenuPersistence.returnedState.title.includes('商品记录 · A级')
      && recordMenuPersistence.returnedState.expanded === 'false'
      && recordMenuPersistence.returnedState.hidden
      && recordMenuPersistence.returnedState.currentLevel === 'A级'
      && recordMenuPersistence.refreshedState.expanded === 'false'
      && recordMenuPersistence.refreshedState.hidden
      && recordMenuPersistence.refreshedState.stored === 'false'
      && recordMenuPersistence.searchState.title.includes('商品记录 · A级')
      && recordMenuPersistence.searchState.expanded === 'false'
      && recordMenuPersistence.searchState.hidden
      && recordMenuPersistence.searchState.currentLevel === 'A级'
      && recordMenuPersistence.searchState.stored === 'false',
    platformMenuPersistence: !platformMenuPersistence.defaultState.open
      && platformMenuPersistence.defaultState.expanded === 'false'
      && platformMenuPersistence.defaultState.stored === null
      && platformMenuPersistence.mouseExpanded.open
      && platformMenuPersistence.mouseExpanded.expanded === 'true'
      && platformMenuPersistence.mouseExpanded.stored === 'true'
      && platformMenuPersistence.afterNavigation.open
      && platformMenuPersistence.afterNavigation.expanded === 'true'
      && platformMenuPersistence.afterNavigation.stored === 'true'
      && !platformMenuPersistence.mouseCollapsed.open
      && platformMenuPersistence.mouseCollapsed.expanded === 'false'
      && platformMenuPersistence.mouseCollapsed.stored === 'false'
      && !platformMenuPersistence.afterReload.open
      && platformMenuPersistence.afterReload.expanded === 'false'
      && platformMenuPersistence.afterReload.stored === 'false',
    platformStateIndependent: monitorWorkbench.platformConcurrentState.platformActive === 'true'
      && monitorWorkbench.platformConcurrentState.platformPressed === 'true'
      && monitorWorkbench.platformConcurrentState.platformStatus === '已打开'
      && monitorWorkbench.platformConcurrentState.recordParentCurrent === 'page'
      && monitorWorkbench.platformConcurrentState.levelCurrent === 'A级'
      && monitorWorkbench.platformClosedState.platformActive === 'false'
      && monitorWorkbench.platformClosedState.platformStatus === '当前可用'
      && monitorWorkbench.collectorPlatformConcurrentState.platformActive === 'true'
      && monitorWorkbench.collectorPlatformConcurrentState.platformStatus === '已打开'
      && monitorWorkbench.collectorPlatformConcurrentState.currentMainText.includes('采集监控')
      && monitorWorkbench.collectorPlatformConcurrentState.currentMainItems === 1,
    singleTitlePerMode: monitorWorkbench.visualTheme.visiblePageTitles === 1
      && collectorVisualTheme.visiblePageTitles === 1
      && generationPlanning.image.visiblePageTitles === 1
      && generationPlanning.video.visiblePageTitles === 1
      && generationPlanning.api.visiblePageTitles === 1
      && generationPlanning.ai.visiblePageTitles === 1
      && generationPlanning.copy.visiblePageTitles === 1
      && homeWorkbench.visiblePageTitles === 1
      && purchaseWorkbench.visiblePageTitles === 1
      && accountWorkbench.visiblePageTitles === 1
      && selectionWorkbench.visiblePageTitles === 1,
    noHorizontalOverflow: monitorWorkbench.visualTheme.noHorizontalOverflow
      && collectorVisualTheme.noHorizontalOverflow
      && generationPlanning.image.noHorizontalOverflow
      && generationPlanning.video.noHorizontalOverflow
      && generationPlanning.api.noHorizontalOverflow
      && generationPlanning.ai.noHorizontalOverflow
      && generationPlanning.copy.noHorizontalOverflow
      && homeWorkbench.noHorizontalOverflow
      && purchaseWorkbench.noHorizontalOverflow
      && accountWorkbench.noHorizontalOverflow
      && selectionWorkbench.noHorizontalOverflow,
    compactMenu: monitorWorkbench.visualTheme.menuWidth === 220,
    wideWindowStable: wideVisualCheck.viewportWidth > 1050
      && wideVisualCheck.noHorizontalOverflow
      && wideVisualCheck.menuWidth === 248,
  };
  const result = {
    testedAt: new Date().toISOString(),
    ui,
    homeWorkbench,
    selectionWorkbench,
    purchaseWorkbench,
    accountWorkbench,
    clearPrice: {
      decision: clearPriceAssessment.status,
      priceCents: clearPriceAssessment.priceCents,
      confidence: clearPriceAssessment.confidence,
    },
    deposit: {
      decision: depositAssessment.status,
      priceCents: depositAssessment.priceCents,
      blockers: depositAssessment.blockers,
    },
    success: ui.pickButtons === 4
      && ui.heading === '采集与审核'
      && ui.workspaceTabs === 2
      && ui.newMonitorButton.includes('新增监控商品')
      && ui.compactTaskSelect
      && ui.compactBatch
      && ui.oldSidebarHidden
      && ui.platformPlaceholderHidden
      && ui.advancedHidden
      && ui.legacyHidden
      && ui.monitorForm
      && ui.monitorTaskList
      && ui.runSelected
      && ui.runAll
      && ui.runQueue
      && ui.reviewFilters
      && ui.aiReserveHidden
      && ui.monitorFields
      && ui.scheduleForm
      && ui.scheduleMakeup
      && workspaceInteractions.addFormVisible
      && workspaceInteractions.watchLevels.join(',') === 'A,B,C'
      && dailyWorkspaceInteractions.monitorChecks >= 2
      && dailyWorkspaceInteractions.runButtonsReady
      && dailyWorkspaceInteractions.queueVisible
      && dailyWorkspaceInteractions.reviewQueueVisible
      && dailyWorkspaceInteractions.reviewFiltersReady
      && dailyWorkspaceInteractions.scheduleEnabled
      && dailyWorkspaceInteractions.scheduleIntervalDays === '1'
      && dailyWorkspaceInteractions.scheduleOverdue
      && dailyWorkspaceInteractions.scheduleMakeupVisible
      && dailyWorkspaceInteractions.overdueRows >= 1
      && reviewPanel.found
      && reviewPanel.inline
      && reviewPanel.noDialog
      && reviewPanel.formalPrice === '¥270.00'
      && expectedReviewPanel?.candidateCards?.length === 2
      && reviewPanel.candidateCards === 1
      && reviewPanel.currentCandidateCards === 1
      && reviewPanel.approveActions === 1
      && reviewPanel.rejectActions === 1
      && reviewPanel.deferActions === 0
      && reviewPanel.evidenceRefs >= 3
      && reviewPanel.sourceButtons === 1
      && !reviewPanel.hasReasonFields
      && !reviewPanel.hasNoteFields
      && !reviewPanel.hasStopControls
      && !reviewPanel.hasSecondStep
      && reviewPanel.knowledgeNotice.includes('¥315 与 ¥335')
      && reviewPanel.originWarning === (expectedReviewPanel?.statusWarning || expectedReviewPanel?.restorationNotice || '')
      && reviewPanel.directActionCount === 2
      && reviewPanel.focusMode
      && reviewPanel.currentPrompt.includes('当前只需判断这一条')
      && reviewPanel.returnedToList
      && reviewPanel.keepReturnedToList
      && legacyReviewCoordination.found
      && legacyReviewCoordination.status === 'REJECTED'
      && legacyReviewCoordination.currentPriceMinor === null
      && legacyReviewCoordination.summary?.totalCount === 1
      && legacyReviewCoordination.summary?.handledCount === 1
      && legacyReviewCoordination.summary?.pendingCount === 0
      && legacyReviewCoordination.summary?.rejectedCount === 1
      && legacyReviewCoordination.approvedEvidenceCount === 0
      && legacyReviewCoordination.decisions.filter((entry) => entry.decision === 'APPROVE').length === 2
      && legacyReviewCoordination.decisions.filter((entry) => entry.decision === 'REJECT').length === 1
      && legacyReviewCoordination.queueStatuses.every((status) => status === 'COMPLETED')
      && legacyReviewCoordination.queuePrices.every((price) => price === null)
      && legacyReviewCoordination.taskStatus === 'COMPLETED'
      && legacyReviewCoordination.taskQueueStatus === 'COMPLETED'
      && legacyReviewCoordination.detailProgress === '1/1'
      && legacyReviewCoordination.activeCandidateCount === 1
      && legacyReviewCoordination.archivedCandidateCount === 2
      && legacyReviewCoordination.historicalCandidateCount === 3
      && legacyReviewCoordination.sourceAddressTexts.length === 1
      && legacyReviewCoordination.sourceAddressTexts[0] === '已保留稳定商品链接'
      && legacyReviewCoordination.sourceUrls[0] === 'https://example.invalid/legacy-goods/3'
      && legacyReviewCoordination.hiddenFromCurrentList
      && legacyReviewCoordination.homePendingCount === 1
      && legacyReviewCoordination.screenshotCaptured
      && !legacyReviewCoordination.ingestAuthorized
      && legacyReviewCoordination.formalIngestStatus === 'NOT_AUTHORIZED'
      && (ISOLATED_SMOKE_DATA_DIR
        ? isolatedRuleInteraction.exercised && isolatedRuleInteraction.persisted
          && isolatedRuleInteraction.restoreVisible && isolatedRuleInteraction.restored
          && isolatedRuleInteraction.exclusionRestored && isolatedRuleInteraction.defaultReasonUsed
          && isolatedRuleInteraction.autoIngested
        : reviewUnchanged)
      && smallPanel.inline
      && smallPanel.noHorizontalOverflow
      && smallPanel.verticalScrollAvailable
      && smallLayout.collector.width === 830
      && smallLayout.collector.x === 220
      && smallLayout.market.visible === false
      && toolbarControls.zoomOut
      && toolbarControls.zoomReset
      && toolbarControls.zoomIn
      && toolbarControls.marketToolsVisible
      && toolbarControls.closeMarket
      && toolbarControls.oldCollectorButtonMissing
      && toolbarControls.oldAddButtonMissing
      && zoomAfterOut === 90
      && zoomAfterReset === 100
      && marketCollapsed
      && collectorCollapsed
      && monitorWorkbench.title.includes('商品记录 · A级')
      && monitorWorkbench.searchOnly
      && monitorWorkbench.sideMenu
      && monitorWorkbench.noHorizontalOverflow
      && monitorWorkbench.windowBounds.width >= 1050
      && monitorWorkbench.windowBounds.width <= 1054
      && monitorWorkbench.windowBounds.height === 680
      && monitorWorkbench.platformMenu
      && monitorWorkbench.pinduoduoEntry.includes('拼多多')
      && monitorWorkbench.pinduoduoEntry.includes('当前可用')
      && JSON.stringify(monitorWorkbench.enabledPlatforms) === JSON.stringify(['pinduoduo', 'taobao', 'douyin', 'xiaohongshu'])
      && monitorWorkbench.fixturePlatformStatuses.every((status) => status.includes('夹具可用·实网待验'))
      && monitorWorkbench.imageEntry.includes('图片生成')
      && monitorWorkbench.videoEntry.includes('视频生成')
      && monitorWorkbench.platformFirstOpen
      && monitorWorkbench.platformCollapsed
      && monitorWorkbench.platformReopened
      && viewLayoutValidation.openModeCount === 10
      && viewLayoutValidation.allOpenModesSeparated
      && viewLayoutValidation.recordsCovered
      && viewLayoutValidation.generationCovered
      && viewLayoutValidation.collectorCovered
      && viewLayoutValidation.collapsedRestored
      && monitorWorkbench.marketScreenshotCaptured
      && homeWorkbench.title === '今日工作台'
      && homeWorkbench.metricCount === 6
      && homeWorkbench.hasOverdueMetric
      && !homeWorkbench.hasFalseDueCountdown
      && !homeWorkbench.hasCandidateClaim
      && homeWorkbench.purchaseManualOnly
      && homeWorkbench.localMode
      && selectionWorkbench.title === '闲鱼选品工作台'
      && selectionWorkbench.cards >= 80
      && selectionWorkbench.presetVisible
      && selectionWorkbench.allResearch
      && selectionWorkbench.filterForm
      && selectionWorkbench.poolTab
      && purchaseWorkbench.title === '新增采购待办'
      && purchaseWorkbench.form
      && ['csrf_token', 'product_id', 'item_name', 'target_price', 'planned_date', 'note'].every((name) => purchaseWorkbench.fields.includes(name))
      && purchaseWorkbench.manualOnly
      && purchaseWorkbench.noOrderControls
      && accountWorkbench.title === '本机模式'
      && accountWorkbench.cloudDisabled
      && accountWorkbench.noLoginForm
      && accountWorkbench.localOnly
      && visualValidation.screenshotCount === 9
      && visualValidation.unifiedLightTheme
      && visualValidation.menuSelectionClear
      && visualValidation.recordMenuPersistence
      && visualValidation.platformStateIndependent
      && visualValidation.singleTitlePerMode
      && visualValidation.noHorizontalOverflow
      && visualValidation.compactMenu
      && visualValidation.wideWindowStable
      && monitorWorkbench.levelMenuItems === 3
      && monitorWorkbench.activeLevel === 'A级'
      && monitorWorkbench.rows >= 2
      && monitorWorkbench.productVisible.includes('脱敏品牌')
      && monitorWorkbench.productVisible.includes('脱敏商品甲')
      && monitorWorkbench.currentPrice.includes('¥280.00')
      && monitorWorkbench.changeText.includes('上涨')
      && monitorWorkbench.safeLink.includes('fixture-run-up')
      && monitorWorkbench.calendarCells === monitorWorkbench.rows * 30
      && monitorWorkbench.calendarSummaryCells === monitorWorkbench.rows * 30
      && monitorWorkbench.recordedCells >= 3
      && monitorWorkbench.hasUp && monitorWorkbench.hasDown && monitorWorkbench.hasSame
      && monitorWorkbench.detailOpened && monitorWorkbench.alertAction
      && monitorWorkbench.openAlertCount === 1
      && monitorWorkbench.globalAlert === '1' && monitorWorkbench.levelAlert === '1'
      && monitorWorkbench.exclusiveDetails
      && monitorWorkbench.singleLevelOnly
      && monitorWorkbench.noProductCards
      && monitorWorkbench.levelSwitch.activeLevel === 'B级'
      && monitorWorkbench.levelSwitch.title.includes('商品记录 · B级')
      && monitorWorkbench.levelSwitch.products.length === 1
      && monitorWorkbench.levelSwitch.products[0] === '脱敏商品乙'
      && monitorWorkbench.crossLevelSearch.activeLevel === 'A级'
      && monitorWorkbench.crossLevelSearch.title.includes('商品记录 · A级')
      && monitorWorkbench.crossLevelSearch.products.length === 1
      && monitorWorkbench.crossLevelSearch.products[0] === '脱敏商品甲'
      && monitorWorkbench.crossLevelSearch.highlighted === 1
      && monitorWorkbench.screenshotCaptured
      && monitorWorkbench.screenshotSize.width >= monitorWorkbench.viewportWidth
      && generationPlanning.image.title === '图片生成'
      && generationPlanning.video.title === '视频生成'
      && generationPlanning.image.status.includes('规划中，尚未启用')
      && generationPlanning.video.status.includes('规划中，尚未启用')
      && generationPlanning.image.returnPath === '/products?level=A'
      && generationPlanning.video.returnPath === '/products?level=A'
      && generationPlanning.image.executableControls === 0
      && generationPlanning.video.executableControls === 0
      && generationPlanning.api.title === 'API接口'
      && generationPlanning.api.status.includes('尚未接入')
      && generationPlanning.api.executableControls === 0
      && generationPlanning.ai.title === 'AI助手'
      && generationPlanning.ai.status.includes('规划中，尚未启用')
      && generationPlanning.ai.executableControls === 0
      && generationPlanning.copy.title === '文案生成'
      && generationPlanning.copy.status.includes('规划中，尚未启用')
      && generationPlanning.copy.executableControls === 0
      && generationPlanning.image.sideMenuVisible
      && generationPlanning.video.sideMenuVisible
      && generationPlanning.api.sideMenuVisible
      && generationPlanning.ai.sideMenuVisible
      && generationPlanning.copy.sideMenuVisible
      && clearPriceAssessment.status === 'auto'
      && clearPriceAssessment.priceCents === 69900
      && depositAssessment.status === 'pending'
      && depositAssessment.priceCents === null,
    smallLayout,
    toolbarControls,
    workspaceInteractions,
    dailyWorkspaceInteractions,
    reviewPanel,
    expectedReviewPanel,
    reviewUnchanged,
    legacyReviewCoordination,
    isolatedRuleInteraction,
    smallPanel,
    zoomAfterOut,
    zoomAfterReset,
    marketCollapsed,
    collectorCollapsed,
    recordMenuPersistence,
    monitorWorkbench,
    generationPlanning,
    viewLayoutValidation,
    visualScreenshots,
    collectorVisualTheme,
    wideVisualCheck,
    visualValidation,
  };
  fs.writeFileSync(path.join(__dirname, 'collector-core-smoke-results.json'), JSON.stringify(result, null, 2), 'utf8');
  app.quit();
}

async function clearMarketSession() {
  const result = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['取消', '清除本机浏览器登录数据'],
    defaultId: 0,
    cancelId: 0,
    title: '清除浏览器数据',
    message: '这会清除拼多多在“倒狗的日常”中的本机登录状态。',
    detail: '不会删除商品记录、检测事件或正式价格记录。',
  });
  if (result.response === 1) {
    const marketSession = session.fromPartition('persist:daogou-market');
    await marketSession.clearStorageData();
    await marketSession.clearCache();
    showMarketPanel(false);
  }
}

ipcMain.on('market-action', async (event, action, value) => {
  if (!toolbarView || event.sender.id !== toolbarView.webContents.id || !marketView) return;
  const history = marketView.webContents.navigationHistory;
  if (action === 'back' && history.canGoBack()) history.goBack();
  if (action === 'forward' && history.canGoForward()) history.goForward();
  if (action === 'reload') marketView.webContents.reload();
  if (action === 'zoom-in') changeMarketZoom('in');
  if (action === 'zoom-out') changeMarketZoom('out');
  if (action === 'zoom-reset') changeMarketZoom('reset');
  if (action === 'hide-app-prompts') hideTaobaoAppPrompts();
  if (action === 'close-market' || action === 'return-review') {
    if (reviewReturnContext) {
      const returnContext = reviewReturnContext;
      showCollectorPanel(true);
      reviewReturnContext = null;
      collectorView?.webContents.send('collector-return-review', returnContext);
    } else showMarketPanel(false);
  }
  if (action === 'platform' && PLATFORM_URLS[value]) openInMarketPane(PLATFORM_URLS[value]);
  if (action === 'navigate' && isAllowedNavigation(value)) openInMarketPane(value);
  sendNavigationState();
});

ipcMain.handle('selection-quick-add', async (event, status) => {
  if (!toolbarView || event.sender.id !== toolbarView.webContents.id || !marketView) {
    return { ok: false, error: '选品请求来源无效' };
  }
  const currentUrl = marketView.webContents.getURL();
  if (detectPlatform(currentUrl) !== '拼多多') {
    return { ok: false, error: '当前不是拼多多页面' };
  }
  try {
    const response = await fetch(`${BACKEND_URL}/api/selections/quick-add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: marketView.webContents.getTitle(),
        pdd_url: currentUrl,
        status,
      }),
    });
    if (!response.ok) throw new Error(`本地选品服务返回 ${response.status}`);
    const result = await response.json();
    const view = status === 'RESEARCH' ? 'research' : status === 'KEEP' ? 'keep' : 'focus';
    if (researchView && !researchView.webContents.isDestroyed()) {
      await researchView.webContents.loadURL(`${BACKEND_URL}/selections?view=${view}#${result.candidate.id}`);
      showMarketPanel(false);
      showCollectorPanel(false);
    }
    return { ok: true, created: result.created, candidateId: result.candidate.id };
  } catch (error) {
    return { ok: false, error: `保存失败：${error.message}` };
  }
});

ipcMain.handle('collector-request', async (event, action, payload = {}) => {
  if (!collectorView || event.sender.id !== collectorView.webContents.id || !collectorController) {
    return { ok: false, error: '采集器请求来源无效' };
  }
  try {
    if (action === 'get-state') {
      return {
        ok: true,
        state: {
          ...collectorController.state(),
          gate0: gate0Controller?.state() || { running: false, run: null },
        },
      };
    }
    if (action === 'gate0-start') {
      showMarketPanel(true);
      if (gate0QueueProcessing) throw new Error('串行运行队列正在占用当前浏览器');
      const exclusiveRun = activeGate0RunNeedsBrowser();
      if (exclusiveRun) throw new Error(`运行 ${exclusiveRun.id} 正在占用当前浏览器，请先完成该运行`);
      return { ok: true, result: await gate0Controller.start(payload) };
    }
    if (action === 'gate0-monitor-save') {
      const task = gate0Controller.saveMonitorTask(payload);
      const product = await ensureMonitorProduct(task);
      researchView.webContents.loadURL(`${BACKEND_URL}/products?level=${encodeURIComponent(task.watchLevel || 'C')}&search=${encodeURIComponent(task.standardProductName)}`);
      return { ok: true, result: task, product: product.product };
    }
    if (action === 'gate0-monitor-toggle') return { ok: true, result: gate0Controller.toggleMonitorTask(payload.taskId) };
    if (action === 'gate0-monitor-schedule') {
      return { ok: true, result: gate0Controller.configureMonitorSchedule(payload.taskId, payload) };
    }
    if (action === 'gate0-monitor-makeup') {
      showMarketPanel(true);
      const queued = gate0Controller.enqueueOverdueMakeup(payload.taskId);
      return { ok: true, result: { queued, execution: await processGate0RunQueue() } };
    }
    if (action === 'gate0-monitor-evidence') {
      const run = gate0Controller.store.getRun(payload.runId);
      if (!run) throw new Error('该任务尚无可查看的运行证据');
      return { ok: true, result: run };
    }
    if (action === 'formal-price-history') {
      return { ok: true, result: await readFormalPriceHistory(payload.standardProductName, payload.monitorTaskId) };
    }
    if (action === 'open-formal-price-history') {
      const standardProductName = String(payload.standardProductName || '').trim();
      const history = await readFormalPriceHistory(standardProductName, payload.monitorTaskId);
      const target = history.matched && history.product?.id
        ? `${BACKEND_URL}/products/${history.product.id}`
        : `${BACKEND_URL}/products?search=${encodeURIComponent(standardProductName)}`;
      await researchView.webContents.loadURL(target);
      showCollectorPanel(false);
      return { ok: true };
    }
    if (action === 'gate0-monitor-run') {
      showMarketPanel(true);
      const exclusiveRun = activeGate0RunNeedsBrowser();
      if (exclusiveRun) throw new Error(`运行 ${exclusiveRun.id} 正在占用当前浏览器，请先完成或关闭该运行`);
      const queued = gate0Controller.enqueueMonitorTasks([payload.taskId], 'SINGLE');
      return { ok: true, result: { queued, execution: await processGate0RunQueue() } };
    }
    if (action === 'gate0-monitor-run-batch') {
      showMarketPanel(true);
      const exclusiveRun = activeGate0RunNeedsBrowser();
      if (exclusiveRun) throw new Error(`运行 ${exclusiveRun.id} 正在占用当前浏览器，请先完成或关闭该运行`);
      const requestedBy = payload.requestedBy === 'ALL' ? 'ALL' : 'SELECTED';
      const queued = gate0Controller.enqueueMonitorTasks(payload.taskIds, requestedBy);
      return { ok: true, result: { queued, execution: await processGate0RunQueue() } };
    }
    if (action === 'gate0-terminate-run') {
      const queue = gate0Controller.queueStore.snapshot();
      const activeItem = queue.items.find((item) => item.id === queue.activeItemId) || null;
      const activeRun = gate0Controller.store.getActiveRun();
      const stopPending = Boolean(activeItem && gate0QueueProcessing);
      gate0StopRequested = true;
      gate0Controller.queueStore.requestStop('用户正在终止本轮采集');
      const cancelledQueueIds = gate0Controller.queueStore.cancelQueued('用户终止本轮，尚未运行的任务已取消；可重新采集');
      if (activeItem && !stopPending) {
        gate0Controller.queueStore.finish(activeItem.id, {
          status: QUEUE_STATUS.CANCELLED,
          runId: activeRun?.id || activeItem.runId || '',
          reason: '用户已终止本轮采集；可重新采集，旧证据保留',
        });
        const task = gate0Controller.taskStore.snapshot().tasks.find((item) => item.id === activeItem.taskId);
        if (task) gate0Controller.taskStore.complete(task.id, {
          status: 'CANCELLED', queueStatus: QUEUE_STATUS.CANCELLED,
          runId: activeRun?.id || activeItem.runId || '', reason: '用户已终止本轮采集',
        });
      }
      if (!stopPending) {
        closeGate0Run(activeRun, 'CANCELLED_BY_USER', '用户已终止本轮采集；旧证据保留，未写入正式价格');
        gate0StopRequested = false;
      }
      gate0Controller.emitState();
      return { ok: true, result: { stoppedRunId: activeRun?.id || '', cancelledQueueIds, stopPending } };
    }
    if (action === 'gate0-repair-occupancy') {
      if (gate0QueueProcessing || gate0Controller.queueStore.snapshot().activeItemId) {
        throw new Error('当前队列仍在运行，请先点击“终止本轮”并等待状态结束');
      }
      const activeRun = gate0Controller.store.getActiveRun();
      if (!activeRun) return { ok: true, result: { repaired: false, reason: '当前没有异常占用' } };
      closeGate0Run(activeRun, 'RECOVERED_BY_USER', '用户执行运行校准，已释放异常占用；旧证据保留，未写入正式价格');
      gate0Controller.emitState();
      return { ok: true, result: { repaired: true, runId: activeRun.id } };
    }
    if (action === 'gate0-retry-last-failed-batch') {
      showMarketPanel(true);
      const exclusiveRun = activeGate0RunNeedsBrowser();
      if (exclusiveRun) throw new Error('仍有浏览器占用，请先执行“修复异常占用”');
      const items = gate0Controller.queueStore.snapshot().items;
      const lastFailed = [...items].reverse().find((item) => [QUEUE_STATUS.FAILED, QUEUE_STATUS.CANCELLED].includes(item.status));
      if (!lastFailed) throw new Error('最近没有可重新采集的失败或已取消任务');
      const taskIds = [...new Set(items.filter((item) => item.batchId === lastFailed.batchId
        && [QUEUE_STATUS.FAILED, QUEUE_STATUS.CANCELLED].includes(item.status)).map((item) => item.taskId))];
      const queued = gate0Controller.enqueueMonitorTasks(taskIds, 'RETRY_FAILED_BATCH');
      return { ok: true, result: { queued, execution: await processGate0RunQueue() } };
    }
    if (action === 'gate0-resolve-failure') {
      const item = gate0Controller.queueStore.snapshot().items.find(item => item.id === payload.queueItemId);
      if (!item) throw new Error('失败项不存在');
      let candidate = null;
      if (payload.sourceUrl) {
        candidate = gate0Controller.store.getRun(item.runId)?.candidates?.find(candidate => candidate.url === payload.sourceUrl);
        if (!candidate) throw new Error('只能排除本次采集已保存的商品链接');
      }
      let result = gate0Controller.queueStore.resolveFailure(item.id, candidate);
      if (candidate && (gate0Controller.store.getRun(item.runId)?.candidates || []).filter(entry => entry.url).every(entry => gate0Controller.queueStore.candidateRule(item.taskId, entry))) {
        result = gate0Controller.queueStore.resolveFailure(item.id);
      }
      let warning = '';
      if (result.status === 'DISMISSED' && item.runId) {
        try {
          const response = await fetch(`${BACKEND_URL}/api/detection-issues/handle`, { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run_id: item.runId, confirmed_by_user: true }) });
          if (!response.ok) throw new Error('提醒同步失败');
        } catch (_) { warning = '本次失败项已移除，提醒尚未同步；重开工作台会自动重试。'; }
      }
      gate0Controller.emitState();
      return { ok: true, result, warning };
    }
    if (action === 'gate0-queue-retry') {
      showMarketPanel(true);
      const queueItem = gate0Controller.queueStore.snapshot().items.find((item) => item.id === payload.queueItemId);
      if (queueItem?.runId) gate0Controller.store.releaseActiveRun(queueItem.runId);
      gate0Controller.retryQueueItem(payload.queueItemId);
      return { ok: true, result: await processGate0RunQueue() };
    }
    if (action === 'gate0-price-pool-action') {
      if (!['EDIT', 'DELETE'].includes(payload.action)) throw new Error('价格池动作无效');
      return { ok: true, result: await poolRequest({ ...payload, confirmed_by_user: true }) };
    }
    if (action === 'gate0-review-panel') {
      return { ok: true, result: await buildQueueReviewPanel(payload.reviewId) };
    }
    if (action === 'gate0-review-decision') {
      if (payload.decision === 'CONFIRM') {
        const reviewPanel = await buildQueueReviewPanel(payload.reviewId);
        if (!reviewPanel.safeToConfirm) throw new Error('候选证据未唯一对应，不能确认价格有效');
      }
      return {
        ok: true,
        result: gate0Controller.decideQueueReview(payload.reviewId, payload.decision, payload.note),
      };
    }
    if (action === 'gate0-candidate-review-decision') {
      gate0Controller.decideQueueCandidate(
        payload.reviewId, payload.candidateRef, payload.decision,
        { reason: payload.reason, note: payload.note, priceMinor: payload.priceMinor, requirePool: true, stopCollecting: payload.stopCollecting === true },
      );
      const reconciliation = await reconcileCandidateReviewState(payload.reviewId, true);
      let autoIngest;
      try {
        autoIngest = payload.decision === 'APPROVE' ? await tryAutoIngestReview(payload.reviewId, payload.candidateRef) : { ingested: false };
      } catch (error) {
        autoIngest = { ingested: false, error: error.message, reason: `审核决定已保存，但自动入库失败：${error.message}` };
      }
      const review = gate0Controller.queueStore.snapshot().reviews.find((entry) => entry.id === payload.reviewId);
      return { ok: true, result: { review, reconciliation, autoIngest } };
    }
    if (action === 'gate0-retry-auto-ingest') {
      return { ok: true, result: await tryAutoIngestReview(payload.reviewId) };
    }
    if (action === 'gate0-open-review-source') {
      const target = String(payload.url || '').trim();
      if (!isAllowedNavigation(target) || detectPlatform(target) === '市场') throw new Error('该候选不是受支持的电商商品地址');
      reviewReturnContext = { reviewId: String(payload.reviewId || ''), candidateKey: String(payload.candidateKey || '') };
      await openInMarketPane(target);
      showMarketPanel(true);
      sendNavigationState();
      return { ok: true };
    }
    if (action === 'gate0-manual-price') {
      const queueState = gate0Controller.queueStore.snapshot();
      const review = payload.reviewId ? queueState.reviews.find((entry) => entry.id === payload.reviewId) : null;
      const queueItem = payload.queueItemId ? queueState.items.find((entry) => entry.id === payload.queueItemId) : null;
      if (!review && !queueItem) throw new Error('需要处理的审核或异常项不存在');
      const taskId = review?.taskId || queueItem.taskId;
      const task = gate0Controller.taskStore.snapshot().tasks.find((entry) => entry.id === taskId);
      if (!task) throw new Error('监控商品不存在');
      await ensureMonitorProduct(task);
      const manualTarget = review?.id || queueItem.id;
      const manualActionType = payload.adjustment === true ? 'MANUAL_ADJUSTMENT' : 'MANUAL_EXCEPTION';
      const actionKey = manualActionType === 'MANUAL_EXCEPTION'
        ? `manual-exception:${manualTarget}`
        : `manual-adjustment:${manualTarget}:${Number(payload.priceMinor)}:${String(payload.sourceUrl || '').trim()}`;
      const actionRecord = await writeReviewPriceAction({
        action_key: actionKey,
        action_type: manualActionType,
        review_id: review?.id || '', queue_item_id: queueItem?.id || '', monitor_task_id: task.id,
        price_cents: Number(payload.priceMinor), source_platform: task.platform || 'PINDUODUO',
        source_url: String(payload.sourceUrl || ''), note: String(payload.note || ''),
        source_run_id: review?.lowestApprovedCandidateRef?.runId || queueItem?.runId || '',
        source_candidate_id: review?.lowestApprovedCandidateRef?.candidateId || '',
        confirmed_by_user: payload.confirmedByUser === true,
      });
      const formalRecord = {
        recordId: actionRecord.price_record_id, priceMinor: actionRecord.price_cents,
        sourceUrl: actionRecord.source_url, actionKey: actionRecord.action_key,
      };
      if (review) {
        const savedReview = gate0Controller.queueStore.markFormalPriceIngested(
          review.id, formalRecord, payload.adjustment === true ? 'MANUAL_ADJUSTMENT' : 'MANUAL_EXCEPTION',
        );
        gate0Controller.taskStore.reconcileReviewOutcome(savedReview);
      } else {
        gate0Controller.queueStore.markQueueManualPrice(queueItem.id, formalRecord);
        gate0Controller.taskStore.complete(task.id, {
          status: 'COMPLETED', queueStatus: QUEUE_STATUS.COMPLETED,
          runId: queueItem.runId || '', lowestPriceMinor: formalRecord.priceMinor,
          reason: '异常价格已由人工核对并写入；原失败证据保留',
        });
      }
      const resolvedItem = queueItem || gate0Controller.queueStore.snapshot().items.find((entry) => (review.queueItemIds || []).includes(entry.id));
      let observationSyncError = '';
      if (resolvedItem?.runId) {
        const run = gate0Controller.store.getRun(resolvedItem.runId) || { id: resolvedItem.runId, monitorTaskId: task.id };
        try {
          await trySyncQueueItemObservation(resolvedItem, task, run);
        } catch (error) {
          observationSyncError = error.message;
        }
      }
      gate0Controller.emitState();
      showCollectionNotification('人工价格已保存', `${task.standardProductName}：${(actionRecord.price_cents / 100).toFixed(2)} 元`);
      return { ok: true, result: { action: actionRecord, observationSyncError } };
    }
    if (action === 'gate0-reconcile-formal') {
      return { ok: true, result: await reconcileFormalMonitoringState() };
    }
    if (action === 'gate0-inspect-search') return { ok: true, result: await gate0Controller.inspectSearch() };
    if (action === 'gate0-sort') return { ok: true, result: await gate0Controller.tryPriceSort() };
    if (action === 'gate0-scroll') return { ok: true, result: await gate0Controller.scrollAndInspect(payload.screens) };
    if (action === 'gate0-open-candidate') return { ok: true, result: await gate0Controller.openCandidate(payload.candidateId) };
    if (action === 'gate0-return-search') return { ok: true, result: await gate0Controller.returnToSearch() };
    if (action === 'gate0-inspect-detail') return { ok: true, result: await gate0Controller.inspectDetail(payload) };
    if (action === 'gate0-select-sku') return { ok: true, result: await gate0Controller.trySelectSku(payload) };
    if (action === 'pick') {
      const result = await collectorController.pick(payload.field);
      collectorView.webContents.send('collector-pick-result', result);
      return { ok: true, result };
    }
    if (action === 'save-task') {
      collectorController.saveTask(payload);
      return { ok: true };
    }
    if (action === 'run-task') {
      if (gate0QueueProcessing || activeGate0RunNeedsBrowser()) throw new Error('拼多多监控队列正在占用当前浏览器');
      await collectorController.runTask(payload.taskId);
      return { ok: true };
    }
    if (action === 'run-due') {
      if (gate0QueueProcessing || activeGate0RunNeedsBrowser()) throw new Error('拼多多监控队列正在占用当前浏览器');
      await collectorController.runDue({ automaticOnly: false });
      return { ok: true };
    }
    if (action === 'resolve-pending') {
      collectorController.resolvePending(payload);
      return { ok: true };
    }
    if (action === 'skip-pending') {
      collectorController.skipPending(payload.pendingId);
      return { ok: true };
    }
    if (action === 'reselect-price') {
      await collectorController.reselectPrice(payload.pendingId);
      return { ok: true };
    }
    if (action === 'archive-task') {
      collectorController.store.archiveTask(payload.taskId);
      collectorController.emitState();
      return { ok: true };
    }
    throw new Error(`不支持的采集器操作：${action}`);
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) mainWindow.focus();
  });
  app.whenReady().then(async () => {
    try {
      markStartupSmokeStage('ENSURE_BACKEND');
      await ensureBackend();
      markStartupSmokeStage('CREATE_WORKBENCH');
      createWorkbench();
      markStartupSmokeStage('SYNC_OBSERVATIONS');
      await syncTerminalObservationEvents();
      markStartupSmokeStage('RECONCILE_CANDIDATE_REVIEWS');
      await reconcileCandidateReviewState();
      markStartupSmokeStage('RECONCILE');
      if (!COLLECTOR_SMOKE_MODE && !REVIEW_ONLY_MODE) await reconcileFormalMonitoringState();
      if (MONITOR_BATCH_ARGUMENT) await runControlledMonitorBatch(MONITOR_BATCH_ARGUMENT);
      if (GATE0_PROBE_FILE) {
        await runVisibleGate0Probe(GATE0_PROBE_FILE);
      }
      if (process.argv.includes('--smoke-platforms')) await runPlatformSmokeTest();
      if (process.argv.includes('--smoke-zoom')) await runZoomSmokeTest();
      if (process.argv.includes('--smoke-taobao-account')) await runTaobaoAccountLinkSmokeTest();
      if (process.argv.includes('--smoke-research-ui')) await runResearchUISmokeTest();
      if (process.argv.includes('--smoke-taobao-contract')) {
        startupSmokeStage = 'RUN_TAOBAO_CONTRACT_SMOKE';
        await runPlatformContractSmokeTest('taobao');
        return;
      }
      if (process.argv.includes('--smoke-douyin-contract')) {
        startupSmokeStage = 'RUN_DOUYIN_CONTRACT_SMOKE';
        await runPlatformContractSmokeTest('douyin');
        return;
      }
      if (process.argv.includes('--smoke-xiaohongshu-contract')) {
        startupSmokeStage = 'RUN_XIAOHONGSHU_CONTRACT_SMOKE';
        await runPlatformContractSmokeTest('xiaohongshu');
        return;
      }
      if (COLLECTOR_SMOKE_MODE) {
        markStartupSmokeStage('RUN_COLLECTOR_SMOKE');
        if (process.argv.includes('--smoke-simple-review')) {
          await require('../tests/simple_review_smoke.cjs')({ app, mainWindow, collectorView, researchView, toolbarView,
            gate0Controller, showCollectorPanel, backendUrl: BACKEND_URL,
            output: path.resolve(process.env.DAOGOU_SMOKE_OUTPUT_DIR || COLLECTOR_DATA_DIR) });
          return;
        }
        if (RECOVERY_FIXES_SMOKE_MODE) await runRecoveryFixesSmokeTest();
        else await runCollectorSmokeTest();
      }
      if (REVIEW_ONLY_MODE && OPEN_REVIEW_ARGUMENT) await openRequestedReviewPanel(OPEN_REVIEW_ARGUMENT);
    } catch (error) {
      if (COLLECTOR_SMOKE_MODE) {
        fs.writeFileSync(path.join(__dirname, 'collector-core-smoke-results.json'), JSON.stringify({
          testedAt: new Date().toISOString(), success: false, error: error.message,
          errorName: error.name || '', stack: error.stack || '', startupSmokeStage,
        }, null, 2), 'utf8');
      }
      dialog.showErrorBox('倒狗的日常启动失败', error.message);
      app.quit();
    }
  });
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  if (backendProcess && backendProcess.exitCode === null) backendProcess.kill();
});
