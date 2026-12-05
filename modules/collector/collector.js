'use strict';

const api = window.collectorWorkbench;
const workspaceModel = window.CollectorWorkspaceModel;
const reviewPanelModel = window.CollectorReviewPanelModel;
let state = { tasks: [], pending: [], observations: [], currentPage: {}, gate0: { running: false, activeRun: null } };
let workspaceState = workspaceModel.initialWorkspaceState();
let descriptors = {};
let activePickField = '';
let monitorSearchEdited = false;
let selectedRunEvidence = null;
let formalHistory = { loading: false, matched: false, product: null, records: [] };
let loadedTaskContextKey = '';
let activeReviewPanel = null;
let pendingDesktopContext = null;

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char]));
const money = (cents) => Number.isInteger(cents) ? `¥${(cents / 100).toFixed(2)}` : '—';
const localTime = (value) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚未执行';

function showMessage(text, error = false) {
  const box = $('#message');
  box.textContent = text;
  box.classList.toggle('error', error);
  box.hidden = false;
  setTimeout(() => { box.hidden = true; }, 5000);
}

function monitorStatus(status) {
  return ({
    NOT_RUN: '待运行',
    RUNNING: '运行中',
    QUEUED: '排队中',
    NEEDS_REVIEW: '待人工审核',
    NEEDS_USER_AUTH: '需要登录/验证',
    PRICE_UNCHANGED: '价格未变化',
    NO_VALID_CANDIDATE: '无有效候选',
    FAILED: '运行失败', CANCELLED: '已人工终止',
    COMPLETED: '已完成',
    PAUSED: '已暂停',
  })[status]
    || status || '未执行';
}

function queueStatus(status) {
  return ({
    QUEUED: '排队中', RUNNING: '运行中', NEEDS_USER_AUTH: '需要人工登录/验证',
    AWAITING_REVIEW: '待人工审核', PRICE_UNCHANGED: '价格未变化／验证完成',
    NO_VALID_CANDIDATE: '无有效候选', FAILED: '运行失败', CANCELLED: '已人工终止', COMPLETED: '已完成',
    DISMISSED: '本次失败项已移除',
    SCARCE_MARKET_NO_MATCH: '没有找到精确在售链接／等待确认',
    SCARCE_MARKET_LIMITED_MATCHES: '仅找到少量精确链接／等待确认',
  })[status] || status || '待运行';
}

function comparisonStatus(comparison) {
  if (!comparison) return '尚未比较';
  const label = ({ UP: '上涨', DOWN: '下降', SAME: '持平', FIRST_VALID: '首次有效价', UNCOMPARABLE: '无法比较' })[comparison.status]
    || comparison.status;
  if (!Number.isInteger(comparison.deltaMinor)) return label;
  const sign = comparison.deltaMinor > 0 ? '+' : '';
  return `${label} ${sign}${money(comparison.deltaMinor)}${Number.isFinite(comparison.deltaPercent) ? `（${sign}${comparison.deltaPercent}%）` : ''}`;
}

function reviewStatus(status, formalIngestStatus = '') {
  if (formalIngestStatus === 'BLOCKED_MISSING_VERIFIABLE_SOURCE') return '审核完成，待补链接或价格';
  return ({
    PENDING_REVIEW: '待人工审核',
    REVIEW_CONFIRMED_PENDING_AUTHORIZATION: '审核完成，正在自动入库',
    REVIEW_AUTO_INGESTED: '审核完成并已自动入库',
    REVIEW_MANUAL_PRICE_INGESTED: '人工核价并已入库',
    REJECTED: '已排除',
    CLOSED_PRICE_UNCHANGED: '同价验证完成',
  })[status] || status || '待人工审核';
}

function queueExceptionGuide(item = {}) {
  const reason = String(item.reason || '没有记录到具体原因');
  if (item.status === 'AWAITING_REVIEW') return '核对本轮候选后选择通过、不通过或删除；处理完成后本项自动退出。';
  if (item.status === 'NEEDS_USER_AUTH') return `异常原因：${reason}。请先完成登录或验证码，再只重采这件商品。`;
  if (item.status === 'NO_VALID_CANDIDATE' || item.status === 'SCARCE_MARKET_NO_MATCH') return `未取得有效候选：${reason}。可重新采集或移除本次失败项。`;
  if (item.status === 'FAILED') return `采集未完成：${reason}。尚未取得已核实的有效价格，可先只重采这件商品。`;
  if (item.status === 'CANCELLED') return `停止原因：${reason}。旧证据保留，可从这件商品重新采集。`;
  return reason;
}

function conditionLabel(status) {
  return ({ NEW_UNOPENED: '全新未拆封', OPENED_OR_USED: '已拆或二手', UNKNOWN: '成色未知' })[status]
    || '成色需人工核对';
}

function decisionStatus(status) {
  const labels = {
    EXCLUDED: '已排除',
    EXCLUDED_CONDITION_MISMATCH: '商品匹配，成色不符合目标口径',
    NEEDS_REVIEW: '需人工复核',
    ELIGIBLE: '有效审核候选',
    ELIGIBLE_FOR_MANUAL_REVIEW: '有效审核候选',
    HUMAN_CONFIRMED_REVIEW_ONLY: '已人工确认，仅审核',
  };
  return labels[status] || status || '已记录';
}

function platformIdForTask(task = {}) {
  return String(task.platform || 'PINDUODUO').toLowerCase();
}

function currentPlatform() {
  return workspaceModel.platformById(workspaceState.platformId);
}

function tasksForCurrentPlatform() {
  const tasks = state.gate0?.monitorTasks?.tasks || [];
  return tasks.filter((task) => platformIdForTask(task) === workspaceState.platformId);
}

function selectedMonitorTask() {
  const tasks = tasksForCurrentPlatform();
  return tasks.find((item) => item.id === workspaceState.selectedTaskId) || null;
}

function renderPlatformTree() {
  $('#platform-tree-toggle').setAttribute('aria-expanded', String(workspaceState.platformTreeExpanded));
  $('#platform-tree').hidden = !workspaceState.platformTreeExpanded;
  $('#platform-tree').innerHTML = workspaceModel.PLATFORMS.map((platform) => `
    <button class="platform-node ${platform.enabled ? 'enabled' : ''} ${workspaceState.platformId === platform.id ? 'active' : ''}"
      type="button" data-workspace-platform="${platform.id}" aria-current="${workspaceState.platformId === platform.id ? 'page' : 'false'}"
      aria-disabled="${String(!platform.enabled)}">
      <span>${escapeHtml(platform.label)}</span><span class="platform-status">${escapeHtml(platform.status)}</span>
    </button>`).join('');
}

function renderMonitorTasks() {
  const tasks = tasksForCurrentPlatform();
  $('#monitor-count').textContent = tasks.length;
  const target = $('#monitor-task-list');
  const compactSelect = $('#compact-task-select');
  compactSelect.innerHTML = tasks.length
    ? tasks.map((task) => `<option value="${escapeHtml(task.id)}">${escapeHtml(task.standardProductName)}</option>`).join('')
    : '<option value="">尚无监控商品</option>';
  compactSelect.value = workspaceState.selectedTaskId || tasks[0]?.id || '';
  if (!tasks.length) {
    target.innerHTML = '<div class="empty compact">尚未创建监控商品</div>';
    $('#compact-run-all').disabled = true;
    return;
  }
  target.innerHTML = tasks.map((task) => `
    <div class="monitor-tree-row ${task.intervalSchedule?.overdue ? 'schedule-overdue' : ''}">
      <input type="checkbox" data-monitor-check="${escapeHtml(task.id)}" aria-label="选择 ${escapeHtml(task.standardProductName)}"
        ${workspaceState.checkedTaskIds.includes(task.id) ? 'checked' : ''} ${task.enabled === false || task.status === 'PAUSED' ? 'disabled' : ''}>
      <button class="monitor-tree-item ${workspaceState.selectedTaskId === task.id ? 'active' : ''}" type="button"
      data-monitor-select="${escapeHtml(task.id)}" aria-current="${workspaceState.selectedTaskId === task.id ? 'page' : 'false'}">
      <strong>${escapeHtml(task.standardProductName)}</strong>
      <span>${escapeHtml(monitorStatus(task.status))} · ${escapeHtml(money(task.lastValidPriceMinor))}${task.intervalSchedule?.overdue ? ' · 已到期' : ''}</span>
      </button>
    </div>`).join('');
  const enabled = tasks.filter((task) => task.enabled !== false && task.status !== 'PAUSED');
  $('#run-selected').disabled = workspaceModel.checkedEnabledTaskIds(workspaceState, tasks).length === 0;
  $('#run-all').disabled = enabled.length === 0;
  $('#compact-run-all').disabled = enabled.length === 0;
}

function ensureTaskSelection() {
  const tasks = tasksForCurrentPlatform();
  const known = new Set(tasks.map((task) => task.id));
  workspaceState.checkedTaskIds = workspaceState.checkedTaskIds.filter((taskId) => known.has(taskId));
  if (!currentPlatform().enabled || workspaceState.mode === 'form') return;
  const selectedExists = tasks.some((item) => item.id === workspaceState.selectedTaskId);
  if (!selectedExists && tasks.length) {
    workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, {
      type: 'SELECT_TASK', taskId: tasks[0].id, platformId: platformIdForTask(tasks[0]),
    });
  } else if (!selectedExists) {
    workspaceState = { ...workspaceState, selectedTaskId: '', mode: 'empty' };
  }
}

function comparisonRows(run) {
  if (!run) return [];
  const seen = new Set();
  const rows = [];
  for (const decision of run.candidateDecisions || []) {
    if (seen.has(decision.candidateId) || String(decision.status || '').startsWith('HUMAN_')) continue;
    const candidate = (run.candidates || []).find((item) => item.id === decision.candidateId);
    if (!candidate) continue;
    const detail = [...(run.detailProbes || [])].reverse().find((item) => item.candidateId === candidate.id);
    rows.push({ candidate, decision, assessment: detail?.assessment || null });
    seen.add(candidate.id);
    if (rows.length >= 3) break;
  }
  return rows;
}

function latestQueueItem(taskId) {
  return [...(state.gate0?.runQueue?.items || [])].reverse().find((item) => item.taskId === taskId) || null;
}

function renderCandidateComparison() {
  const run = selectedRunEvidence;
  const rows = comparisonRows(run);
  const queueItem = latestQueueItem(workspaceState.selectedTaskId);
  $('#collection-status').textContent = run
    ? `${run.status} · ${run.manualAction || '等待人工核对'}${queueItem?.comparison ? ` · ${comparisonStatus(queueItem.comparison)}` : ''}`
    : '该商品尚无可显示的运行证据';
  if (!rows.length) {
    $('#candidate-comparison').innerHTML = '<div class="empty">尚无候选比价结果</div>';
    return;
  }
  $('#candidate-comparison').innerHTML = rows.map(({ candidate, decision, assessment }, index) => {
    const finalPrice = assessment?.pageDisplayedCouponPriceMinor;
    const reason = decision.reason || assessment?.blockers?.join('；') || assessment?.conditionAssessment?.reason || '通过自动规则，等待人工审核';
    const condition = assessment?.conditionAssessment?.status || candidate.searchIdentity?.conditionAssessment?.status || '—';
    const stock = assessment?.stockStatus || '—';
    const good = ['ELIGIBLE', 'ELIGIBLE_FOR_MANUAL_REVIEW'].includes(decision.status);
    return `<article class="candidate-row">
      <header><h4><span class="candidate-rank">${index + 1}</span>${escapeHtml(candidate.title || '未识别标题')}</h4>
      <strong class="price">${escapeHtml(money(finalPrice ?? candidate.cardDisplayPriceMinor))}</strong></header>
      <p><span class="status-text ${good ? 'ok' : decision.status === 'NEEDS_REVIEW' ? 'warn' : 'muted'}">${escapeHtml(decisionStatus(decision.status))}</span> · 成色 ${escapeHtml(condition)} · 库存 ${escapeHtml(stock)}</p>
      <p>${escapeHtml(reason)}</p>
    </article>`;
  }).join('');
}

function renderHumanReviews() {
  const run = selectedRunEvidence;
  const reviews = run?.humanReviews || [];
  if (!run) {
    $('#human-review-list').innerHTML = '<div class="empty">该商品尚无可显示的运行证据</div>';
    return;
  }
  if (!reviews.length) {
    $('#human-review-list').innerHTML = `<div class="empty">运行 ${escapeHtml(run.id)} 尚无人工审核记录</div>`;
    return;
  }
  $('#human-review-list').innerHTML = `<div class="review-list">${reviews.map((review) => `
    <article class="review-row">
      <h4>${escapeHtml(money(review.pageDisplayedCouponPriceMinor))} · ${escapeHtml(review.stockStatus || '库存待核对')}</h4>
      <p>${escapeHtml(review.pageSku || review.configuredTargetSku || 'SKU 待核对')}</p>
      <p>成色：${escapeHtml(review.conditionStatus || '—')} · ${escapeHtml(review.conditionSource || '—')}</p>
      <p><span class="status-text ${review.ingestAuthorized || review.ingestStatus === 'NOT_REQUIRED_PRICE_UNCHANGED' ? 'ok' : 'warn'}">${review.ingestAuthorized ? '已获一次性入库授权' : review.ingestStatus === 'NOT_REQUIRED_PRICE_UNCHANGED' ? '同价验证完成，无需入库' : '仅人工审核，未授权入库'}</span></p>
      <p>${escapeHtml(review.note || review.decision || '')}</p>
    </article>`).join('')}</div>`;
}

function renderFormalHistory() {
  const target = $('#formal-price-history');
  if (formalHistory.loading) {
    target.innerHTML = '<div class="empty">正在读取正式价格历史…</div>';
    return;
  }
  if (!formalHistory.matched) {
    target.innerHTML = '<div class="empty">商品记录中没有找到关联的正式商品档案；不会把采集结果当成正式价格。</div>';
    return;
  }
  if (!formalHistory.records.length) {
    target.innerHTML = '<div class="empty">商品档案已存在，尚无正式价格记录。</div>';
    return;
  }
  target.innerHTML = `<div class="formal-history-list">${[...formalHistory.records].reverse().map((record) => `
    <article class="history-row"><div><strong>${escapeHtml(money(record.price_cents))}</strong><p>${escapeHtml(record.source_platform || '未标注平台')} · ${escapeHtml(record.market_status || '未标注状态')}</p></div><time>${escapeHtml(localTime(record.recorded_at))}</time></article>`).join('')}</div>`;
}

function renderRunQueue() {
  const queue = state.gate0?.runQueue || { items: [], activeItemId: null };
  const items = workspaceModel.currentQueueItems(queue.items || []);
  const activeRun = state.gate0?.activeRun || null;
  const hasActiveQueue = Boolean(queue.activeItemId);
  const waitingForUser = Boolean(activeRun && (queue.items || []).some((item) => (
    item.runId === activeRun.id && item.status === 'NEEDS_USER_AUTH'
  )));
  const hasStaleOccupancy = Boolean(activeRun && !hasActiveQueue && !waitingForUser);
  const retryableStatuses = ['NEEDS_USER_AUTH', 'FAILED', 'CANCELLED', 'NO_VALID_CANDIDATE', 'SCARCE_MARKET_NO_MATCH', 'SCARCE_MARKET_LIMITED_MATCHES'];
  const hasRetryable = items.some((item) => retryableStatuses.includes(item.status));
  $('#terminate-current-run').hidden = !hasActiveQueue;
  $('#repair-run-occupancy').hidden = !hasStaleOccupancy;
  $('#retry-failed-batch').hidden = hasActiveQueue || hasStaleOccupancy || !hasRetryable;
  document.querySelector('.run-recovery-actions').hidden = !hasActiveQueue && !hasStaleOccupancy && !waitingForUser;
  $('#run-recovery-status').textContent = hasActiveQueue
    ? '正在运行；如长时间无进度可终止本轮'
    : waitingForUser ? '正在等待人工登录或验证，请从对应队列项继续'
      : hasStaleOccupancy ? '检测到异常占用，可人工校准释放' : '状态正常';
  $('#queue-count').textContent = items.length;
  if (!items.length) {
    $('#run-queue-list').innerHTML = '<div class="empty compact">当前没有需要处理的任务</div>';
    return;
  }
  const groupTitle = item => item.status === 'AWAITING_REVIEW' ? '待审核' : ['QUEUED', 'RUNNING'].includes(item.status) ? '采集中' : '采集异常 · 待你处理';
  const ordered = ['待审核', '采集异常 · 待你处理', '采集中'].flatMap(title => items.filter(item => groupTitle(item) === title));
  $('#run-queue-list').innerHTML = `<div class="queue-list">${ordered.map((item, index) => `
    ${index === 0 || groupTitle(item) !== groupTitle(ordered[index - 1]) ? `<h3 class="queue-group-title">${groupTitle(item)}</h3>` : ''}
    <article class="queue-row" data-queue-item="${escapeHtml(item.id)}" tabindex="-1">
      <strong>${escapeHtml(item.standardProductName)}</strong>
      <span class="status-text ${item.status === 'FAILED' || item.status === 'NEEDS_USER_AUTH' ? 'warn' : item.status === 'PRICE_UNCHANGED' || item.status === 'COMPLETED' ? 'ok' : ''}">${escapeHtml(queueStatus(item.status))}</span>
      <p>${escapeHtml(queueExceptionGuide(item))}${item.comparison ? ` · ${escapeHtml(comparisonStatus(item.comparison))}` : ''}</p>
      ${item.status === 'AWAITING_REVIEW' ? `<button class="primary" data-queue-review="${escapeHtml(item.id)}">进入审核</button>` : ''}
      ${retryableStatuses.includes(item.status) ? `<div class="queue-exception-actions"><div class="queue-main-actions"><button type="button" class="primary" data-queue-retry="${escapeHtml(item.id)}">重新采集</button>${item.status !== 'NEEDS_USER_AUTH' ? `<button type="button" data-queue-dismiss="${escapeHtml(item.id)}">移除本次失败项</button>` : ''}</div>${item.recoverySources?.length ? `<details class="queue-sources"><summary>已采到的链接（${item.recoverySources.length}）</summary>${item.recoverySources.map((url, index) => `<div class="queue-source-row"><span>候选 ${index + 1}</span><button type="button" data-queue-open-source="${escapeHtml(url)}">打开核对</button>${item.status !== 'NEEDS_USER_AUTH' ? `<button type="button" data-queue-exclude="${escapeHtml(url)}">排除此链接</button>` : ''}</div>`).join('')}<p>排除后不再采集该链接；移除失败项只结束本次待办。</p></details>` : '<p>本次没有取得有效链接，可重采或移除本次失败项。</p>'}</div>` : ''}
    </article>`).join('')}</div>`;
}

function filteredReviews() {
  const reviews = (state.gate0?.runQueue?.reviews || []).filter(review => review.status === 'PENDING_REVIEW');
  const product = $('#review-product-filter')?.value || '';
  const status = $('#review-status-filter')?.value || '';
  const days = $('#review-time-filter')?.value || 'all';
  const since = days === 'all' ? 0 : Date.now() - Number(days) * 24 * 60 * 60 * 1000;
  return reviews.filter((review) => (!product || review.taskId === product)
    && (status === 'ALL'
      || status === 'PRICE_RECOVERY' && review.formalIngestStatus === 'BLOCKED_MISSING_VERIFIABLE_SOURCE'
      || status && status !== 'PRICE_RECOVERY' && review.status === status
      || !status && (review.status === 'PENDING_REVIEW' || review.formalIngestStatus === 'BLOCKED_MISSING_VERIFIABLE_SOURCE'))
    && (!since || new Date(review.updatedAt || review.createdAt).getTime() >= since));
}

function reviewProgress(review = {}) {
  const refs = Array.isArray(review.activeCandidateRefs) ? review.activeCandidateRefs : (review.candidateRefs || []).slice(-3);
  const saved = new Map((review.candidateReviews || []).map((entry) => [`${entry.runId}|${entry.candidateId}`, entry]));
  const pending = refs.filter((ref) => {
    const record = saved.get(`${ref.runId}|${ref.candidateId}`);
    return !record || record.decision === 'DEFER' || record.poolStatus === 'PENDING';
  }).length;
  return { total: refs.length, handled: refs.length - pending, pending };
}

function renderUnifiedReviews() {
  const tasks = state.gate0?.monitorTasks?.tasks || [];
  const filter = $('#review-product-filter');
  if (!filter) return;
  const selected = filter.value;
  filter.innerHTML = `<option value="">全部商品</option>${tasks.map(task => `<option value="${escapeHtml(task.id)}">${escapeHtml(task.standardProductName)}</option>`).join('')}`;
  filter.value = tasks.some(task => task.id === selected) ? selected : '';
  const reviews = filteredReviews();
  $('#unified-review-list').innerHTML = reviews.length ? reviews.map(review => `<article class="unified-review-row" data-review-id="${escapeHtml(review.id)}"><h3>${escapeHtml(review.standardProductName)}</h3><p>待处理 ${reviewProgress(review).pending} 条</p><button class="primary" data-review-open="${escapeHtml(review.id)}">开始审核</button></article>`).join('') : '<p>当前没有待审核候选</p>';
}

function renderTaskWorkspace() {
  const task = selectedMonitorTask();
  const isPlaceholder = workspaceState.mode === 'platform-placeholder';
  $('#platform-placeholder').hidden = !isPlaceholder;
  $('#pdd-workspace').hidden = isPlaceholder;
  $('#pdd-sidebar').hidden = !currentPlatform().enabled;
  if (isPlaceholder) {
    const platform = workspaceModel.platformById(workspaceState.platformId);
    $('#platform-placeholder-title').textContent = `${platform.label}尚未启用`;
    $('#platform-placeholder-description').textContent = '这里只预留入口与接口位置，不会打开平台页面，也不会启动真实采集。';
    return;
  }

  $('#monitor-form-panel').hidden = workspaceState.mode !== 'form';
  $('#workspace-empty').hidden = workspaceState.mode !== 'empty';
  $('#task-workspace').hidden = workspaceState.mode !== 'selected' || !task;
  if (workspaceState.mode === 'form') {
    const platform = currentPlatform();
    $('#monitor-form-platform').textContent = platform.label;
    $('#monitor-platform-safety').textContent = platform.fixtureOnly
      ? `${platform.label}当前只通过隔离夹具契约验收；真实页面结构尚未验证。创建任务不会启动采集，实网运行遇到非契约页面会安全暂停。`
      : '监控对象是商品，不是固定链接。搜索词默认只做“品牌/工作室＋最短商品名”的简单拼接。';
    $('#monitor-form-title').textContent = $('#monitor-task-id').value ? '编辑监控商品' : '新增监控商品';
    return;
  }
  if (!task) return;

  $('#selected-platform-label').textContent = `${currentPlatform().label}监控商品${currentPlatform().fixtureOnly ? ' · 实网待验' : ''}`;
  $('#selected-product-name').textContent = task.standardProductName;
  $('#selected-product-meta').textContent = `搜索：${task.searchKeyword} · 目标 SKU：${task.targetSku || '单 SKU 自动确认；多 SKU 需人工'} · 成色：${conditionLabel(task.conditionExpectation)}`;
  $('#selected-toggle').textContent = task.status === 'PAUSED' ? '继续' : '暂停';
  $('#selected-run').disabled = task.status === 'RUNNING' || task.status === 'PAUSED' || task.enabled === false;
  const schedule = task.intervalSchedule || { enabled: false, intervalDays: 1, nextDueAt: '', overdue: false };
  $('#selected-schedule-enabled').checked = schedule.enabled === true;
  $('#selected-interval-days').value = Number(schedule.intervalDays || 1);
  $('#selected-schedule-status').textContent = !schedule.enabled
    ? '关闭；软件不会后台启动'
    : schedule.overdue
      ? `已到期（${localTime(schedule.overdueSince || schedule.nextDueAt)}）；请人工点击补采`
      : `下次到期：${localTime(schedule.nextDueAt)}；软件开着才会自动排队`;
  $('#selected-schedule-status').classList.toggle('overdue', schedule.overdue === true);
  $('#selected-schedule-makeup').hidden = schedule.overdue !== true;
  const latestQueue = latestQueueItem(task.id);
  $('#summary-status').textContent = latestQueue ? queueStatus(latestQueue.status) : monitorStatus(task.status);
  $('#summary-last-run').textContent = localTime(task.lastRunAt);
  $('#summary-lowest').textContent = money(task.lastValidPriceMinor);
  document.querySelectorAll('[data-workspace-tab]').forEach((button) => button.classList.toggle('active', button.dataset.workspaceTab === workspaceState.tab));
  document.querySelectorAll('.workspace-pane').forEach((pane) => pane.classList.toggle('active', pane.id === `workspace-tab-${workspaceState.tab}`));
  renderCandidateComparison();
  renderUnifiedReviews();
  renderHumanReviews();
  renderFormalHistory();
}

function renderWorkspace() {
  ensureTaskSelection();
  renderPlatformTree();
  renderMonitorTasks();
  renderRunQueue();
  renderTaskWorkspace();
  const task = selectedMonitorTask();
  if (workspaceState.mode === 'selected' && task) {
    const contextKey = `${task.id}|${task.lastRunId || ''}`;
    if (contextKey !== loadedTaskContextKey) {
      loadedTaskContextKey = contextKey;
      setTimeout(() => loadTaskContext(task), 0);
    }
  }
}

async function loadTaskContext(task, force = false) {
  if (!task) return;
  if (force) loadedTaskContextKey = `${task.id}|${task.lastRunId || ''}`;
  selectedRunEvidence = null;
  formalHistory = { loading: true, matched: false, product: null, records: [] };
  renderTaskWorkspace();
  const evidenceRequest = task.lastRunId
    ? api.request('gate0-monitor-evidence', { runId: task.lastRunId })
    : Promise.resolve({ ok: true, result: null });
  const historyRequest = api.request('formal-price-history', { standardProductName: task.standardProductName, monitorTaskId: task.id });
  const [evidenceResult, historyResult] = await Promise.all([evidenceRequest, historyRequest]);
  if (workspaceState.selectedTaskId !== task.id) return;
  selectedRunEvidence = evidenceResult.ok ? evidenceResult.result : null;
  formalHistory = historyResult.ok
    ? { loading: false, ...historyResult.result }
    : { loading: false, matched: false, product: null, records: [], error: historyResult.error };
  if (!evidenceResult.ok) showMessage(evidenceResult.error, true);
  if (!historyResult.ok) showMessage(historyResult.error, true);
  renderTaskWorkspace();
}

function resetMonitorForm() {
  $('#monitor-task-form').reset();
  $('#monitor-task-id').value = '';
  $('#monitor-top-k').value = 3;
  $('#monitor-watch-level').value = 'C';
  $('#monitor-condition').value = 'NEW_UNOPENED';
  $('#monitor-enabled').checked = true;
  $('#monitor-schedule-enabled').checked = false;
  $('#monitor-interval-days').value = 1;
  monitorSearchEdited = false;
}

function editMonitorTask(task) {
  $('#monitor-task-id').value = task.id;
  $('#monitor-brand').value = task.brandOrStudio;
  $('#monitor-product-keyword').value = task.productKeyword;
  $('#monitor-search-keyword').value = task.searchKeyword;
  $('#monitor-standard-name').value = task.standardProductName;
  $('#monitor-target-sku').value = task.targetSku || '';
  $('#monitor-condition').value = task.conditionExpectation || 'NEW_UNOPENED';
  $('#monitor-watch-level').value = task.watchLevel || 'C';
  $('#monitor-enabled').checked = task.enabled !== false;
  $('#monitor-schedule-enabled').checked = task.intervalSchedule?.enabled === true;
  $('#monitor-interval-days').value = Number(task.intervalSchedule?.intervalDays || 1);
  $('#monitor-top-k').value = task.topK;
  monitorSearchEdited = task.searchKeywordMode === 'USER_EDITED';
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, {
    type: 'EDIT_TASK', taskId: task.id, platformId: platformIdForTask(task),
  });
  renderWorkspace();
}

function setLegacyTab(name) {
  document.querySelectorAll('[data-legacy-tab]').forEach((button) => button.classList.toggle('active', button.dataset.legacyTab === name));
  document.querySelectorAll('.legacy-tab').forEach((tab) => tab.classList.toggle('active', tab.id === `legacy-tab-${name}`));
}

function descriptorLabel(descriptor) {
  if (!descriptor) return '未点选';
  return descriptor.text || descriptor.imageUrl || descriptor.selector || '已点选';
}

function renderDescriptors() {
  for (const field of ['productName', 'sku', 'price', 'image']) {
    const label = $(`#picked-${field}`);
    label.textContent = descriptorLabel(descriptors[field]);
    label.parentElement.classList.toggle('ready', Boolean(descriptors[field]));
  }
}

function resetForm() {
  $('#task-form').reset();
  $('#task-id').value = '';
  $('#interval-hours').value = 72;
  $('#exclusions').value = '定金,补款,尾款,配件,补件,空盒,瑕疵';
  $('#task-url').value = state.currentPage?.url || '';
  $('#product-name').value = state.currentPage?.title || '';
  descriptors = {};
  renderDescriptors();
}

function editTask(task) {
  $('#task-id').value = task.id;
  $('#product-name').value = task.productName;
  $('#brand').value = task.brand || '';
  $('#target-sku').value = task.targetSku;
  $('#task-url').value = task.url;
  $('#exclusions').value = (task.exclusions || []).join(',');
  $('#interval-hours').value = task.intervalHours;
  $('#auto-run').checked = Boolean(task.autoRun);
  $('#single-sku').checked = Boolean(task.singleSku);
  $('#min-price').value = Number.isInteger(task.optionalPriceRange?.minCents) ? task.optionalPriceRange.minCents / 100 : '';
  $('#max-price').value = Number.isInteger(task.optionalPriceRange?.maxCents) ? task.optionalPriceRange.maxCents / 100 : '';
  descriptors = structuredClone(task.descriptors || {});
  renderDescriptors();
  setLegacyTab('configure');
}

function renderLegacyTasks() {
  $('#task-count').textContent = state.tasks.length;
  $('#tasks').innerHTML = state.tasks.length ? state.tasks.map((task) => `
    <article><h3>${escapeHtml(task.productName)}</h3><p>SKU：${escapeHtml(task.targetSku)}</p>
    <div class="card-actions"><button data-edit="${task.id}">编辑</button><button data-run="${task.id}" class="primary">立即检查</button><button data-archive="${task.id}" class="danger">停止</button></div></article>`).join('') : '<div class="empty">尚无旧任务</div>';
}

function renderPending() {
  $('#pending-count').textContent = state.pending.length;
  $('#pending').innerHTML = state.pending.length ? state.pending.map((item) => {
    const candidates = (item.assessment?.candidates || []).map((candidate) => `<label class="candidate ${candidate.excluded ? 'excluded' : ''}"><input type="radio" name="candidate-${item.id}" value="${candidate.index}" ${candidate.excluded ? 'disabled' : ''}><span>${escapeHtml(money(candidate.amountCents))} ${candidate.excluded ? '（已排除）' : ''}</span></label>`).join('');
    return `<article data-pending-card="${item.id}"><h3>${escapeHtml(item.productName)}</h3><p>${escapeHtml((item.assessment?.blockers || []).join('；'))}</p>${candidates}<label>人工确认价格<input data-confirm-price type="number" min="0" step="0.01"></label><label>确认备注<input data-confirm-note></label><div class="card-actions"><button data-reselect="${item.id}">重新点选</button><button data-skip="${item.id}">跳过</button><button data-confirm="${item.id}" class="primary">确认并沉淀</button></div></article>`;
  }).join('') : '<div class="empty">当前没有待人工确认结果</div>';
}

function renderHistory() {
  $('#history').innerHTML = state.observations.length ? state.observations.map((item) => `<article><h3>${escapeHtml(item.productName)}</h3><p>${escapeHtml(money(item.priceCents))} · ${escapeHtml(item.targetSku)}</p><small>${escapeHtml(localTime(item.collectedAt))}</small></article>`).join('') : '<div class="empty">尚无旧采集器价格记录</div>';
}

function renderGate0Candidates(run) {
  const candidates = run?.candidates || [];
  $('#gate0-candidates').innerHTML = candidates.length ? candidates.map((candidate, index) => `<article class="candidate-row"><h4>${index + 1}. ${escapeHtml(candidate.title || '未识别标题')}</h4><p>卡片显示价：${escapeHtml(money(candidate.cardDisplayPriceMinor))}</p><div class="card-actions"><button data-gate0-open="${escapeHtml(candidate.id)}" class="primary">打开并核验</button></div></article>`).join('') : '<div class="empty">尚未发现候选</div>';
}

function render(nextState) {
  state = nextState;
  $('#page-title').textContent = state.currentPage?.title || '尚未打开网页';
  $('#page-url').textContent = state.currentPage?.url || '';
  const queueRunning = Boolean(state.gate0?.runQueue?.activeItemId);
  const staleRun = Boolean(state.gate0?.activeRun && !queueRunning);
  $('#running-state').textContent = state.running || queueRunning
    ? '正在串行可视化检查；如长时间无进度可打开运行队列终止'
    : staleRun ? '检测到异常占用，请打开运行队列执行校准' : '当前没有任务执行';
  const gate0Run = state.gate0?.activeRun;
  $('#gate0-status').textContent = gate0Run ? `${gate0Run.status}｜${gate0Run.keyword}｜${gate0Run.manualAction || '等待下一步实测'}` : '尚未开始。本页不会自动写入正式价格。';
  if (!$('#task-id').value && !$('#task-url').value.trim() && state.currentPage?.platform === 'pinduoduo') $('#task-url').value = state.currentPage.url || '';
  if (!$('#task-id').value && !$('#product-name').value.trim() && state.currentPage?.platform === 'pinduoduo') $('#product-name').value = state.currentPage.title || '';
  renderLegacyTasks();
  renderPending();
  renderHistory();
  renderGate0Candidates(gate0Run);
  renderWorkspace();
  if (pendingDesktopContext) setTimeout(() => applyDesktopContext(pendingDesktopContext), 0);
}

function applyDesktopContext(context) {
  if (!context) return;
  const tasks = state.gate0?.monitorTasks?.tasks || [];
  if (context.mode === 'new') {
    pendingDesktopContext = null;
    resetMonitorForm();
    workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, {
      type: 'ADD_MONITOR', platformId: context.platformId || workspaceState.platformId,
    });
    renderWorkspace();
    return;
  }
  const targetReview = (state.gate0?.runQueue?.reviews || []).find(item => item.id === context.reviewId);
  const targetQueue = (state.gate0?.runQueue?.items || []).find(item => item.runId === context.runId);
  const task = tasks.find(item => item.id === (targetReview?.taskId || targetQueue?.taskId)) || (context.filter === 'overdue' ? tasks.find((item) => item.intervalSchedule?.overdue) : null)
    || tasks.find((item) => item.id === context.taskId)
    || tasks.find((item) => item.standardProductName === context.productName)
    || tasks[0];
  if (!task) return;
  pendingDesktopContext = null;
  returnToReviewList();
  loadedTaskContextKey = '';
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, {
    type: 'SELECT_TASK', taskId: task.id, platformId: platformIdForTask(task),
  });
  if (context.tab === 'review') {
    workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, { type: 'SET_TAB', tab: 'review' });
  }
  else workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, { type: 'SET_TAB', tab: 'collection' });
  if (context.mode === 'edit') editMonitorTask(task);
  else renderWorkspace();
  if (context.tab === 'review') {
    $('#review-product-filter').value = context.taskId || context.productName || targetReview ? task.id : '';
    renderUnifiedReviews();
    if (targetReview?.status === 'PENDING_REVIEW') openReviewPanel(targetReview.id);
  }
  if (context.filter === 'exception' || context.runId) {
    document.querySelector('.queue-overview').open = true;
    const row = [...document.querySelectorAll('[data-queue-item]')].find(row => row.dataset.queueItem === targetQueue?.id);
    row?.scrollIntoView({ block: 'center' }); row?.focus();
  }
}

function showGate0Result(result) {
  $('#gate0-result').textContent = JSON.stringify(result, null, 2);
}

async function runGate0Action(action, payload = {}) {
  showMessage(`正在执行可见探针，请观察${currentPlatform().label}页面`);
  const result = await api.request(action, payload);
  if (!result.ok) {
    showMessage(result.error, true);
    showGate0Result({ status: '失败或需要人工接管', reason: result.error });
    return;
  }
  showGate0Result(result.result);
  showMessage('本步探针完成，结果已保存');
  await refresh();
}

function filePayload(file) {
  if (!file) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('参考图片读取失败'));
    reader.onload = () => resolve({ mimeType: file.type, base64: String(reader.result || '').split(',')[1] || '' });
    reader.readAsDataURL(file);
  });
}

async function refresh() {
  const result = await api.request('get-state');
  if (!result.ok) return showMessage(result.error, true);
  render(result.state);
}

$('#platform-tree-toggle').addEventListener('click', () => {
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, { type: 'TOGGLE_PLATFORM_TREE' });
  renderWorkspace();
});
$('#platform-tree').addEventListener('click', (event) => {
  const button = event.target.closest('[data-workspace-platform]');
  if (!button) return;
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, { type: 'SELECT_PLATFORM', platformId: button.dataset.workspacePlatform });
  renderWorkspace();
});
$('#monitor-new').addEventListener('click', () => {
  resetMonitorForm();
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, { type: 'ADD_MONITOR', platformId: workspaceState.platformId });
  renderWorkspace();
});
$('#compact-monitor-new').addEventListener('click', () => {
  resetMonitorForm();
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, { type: 'ADD_MONITOR', platformId: workspaceState.platformId });
  renderWorkspace();
});
$('#compact-task-select').addEventListener('change', (event) => {
  if (!event.target.value) return;
  loadedTaskContextKey = '';
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, {
    type: 'SELECT_TASK', taskId: event.target.value, platformId: platformIdForTask(tasksForCurrentPlatform().find((task) => task.id === event.target.value)),
  });
  renderWorkspace();
});
$('#monitor-cancel').addEventListener('click', () => {
  resetMonitorForm();
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, { type: 'CANCEL_FORM' });
  renderWorkspace();
});
$('#monitor-task-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-monitor-select]');
  if (!button) return;
  loadedTaskContextKey = '';
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, {
    type: 'SELECT_TASK', taskId: button.dataset.monitorSelect,
    platformId: platformIdForTask(tasksForCurrentPlatform().find((task) => task.id === button.dataset.monitorSelect)),
  });
  renderWorkspace();
});
$('#monitor-task-list').addEventListener('change', (event) => {
  const checkbox = event.target.closest('[data-monitor-check]');
  if (!checkbox) return;
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, { type: 'TOGGLE_TASK_CHECK', taskId: checkbox.dataset.monitorCheck });
  renderMonitorTasks();
});
document.querySelectorAll('[data-workspace-tab]').forEach((button) => button.addEventListener('click', () => {
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, { type: 'SET_TAB', tab: button.dataset.workspaceTab });
  renderTaskWorkspace();
}));

function updateSimpleSearchKeyword() {
  if (monitorSearchEdited) return;
  $('#monitor-search-keyword').value = `${$('#monitor-brand').value.trim()}${$('#monitor-product-keyword').value.trim()}`;
}
$('#monitor-brand').addEventListener('input', updateSimpleSearchKeyword);
$('#monitor-product-keyword').addEventListener('input', updateSimpleSearchKeyword);
$('#monitor-search-keyword').addEventListener('input', () => { monitorSearchEdited = true; });
$('#monitor-task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  let referenceImage = null;
  try { referenceImage = await filePayload($('#monitor-reference-image').files[0]); } catch (error) { return showMessage(error.message, true); }
  const result = await api.request('gate0-monitor-save', {
    id: $('#monitor-task-id').value || null,
    platform: workspaceState.platformId.toUpperCase(),
    brandOrStudio: $('#monitor-brand').value.trim(),
    productKeyword: $('#monitor-product-keyword').value.trim(),
    searchKeyword: monitorSearchEdited ? $('#monitor-search-keyword').value.trim() : '',
    standardProductName: $('#monitor-standard-name').value.trim(),
    targetSku: $('#monitor-target-sku').value.trim(),
    conditionExpectation: $('#monitor-condition').value,
    watchLevel: $('#monitor-watch-level').value,
    enabled: $('#monitor-enabled').checked,
    scheduleEnabled: $('#monitor-schedule-enabled').checked,
    intervalDays: Number($('#monitor-interval-days').value || 1),
    topK: 3,
    referenceImage,
  });
  if (!result.ok) return showMessage(result.error, true);
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, {
    type: 'SELECT_TASK', taskId: result.result.id, platformId: platformIdForTask(result.result),
  });
  loadedTaskContextKey = '';
  resetMonitorForm();
  showMessage('监控商品已保存，并已自动进入商品记录；尚未启动采集');
  await refresh();
});

$('#selected-edit').addEventListener('click', () => { const task = selectedMonitorTask(); if (task) editMonitorTask(task); });
$('#monitor-schedule-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const task = selectedMonitorTask();
  if (!task) return;
  const result = await api.request('gate0-monitor-schedule', {
    taskId: task.id,
    enabled: $('#selected-schedule-enabled').checked,
    intervalDays: Number($('#selected-interval-days').value || 1),
  });
  if (!result.ok) showMessage(result.error, true);
  else showMessage(result.result.intervalSchedule.enabled
    ? `定时监控已设置为每 ${result.result.intervalSchedule.intervalDays} 天；保存不会立即采集`
    : '定时监控已关闭；软件不会后台启动');
  await refresh();
});
$('#selected-schedule-makeup').addEventListener('click', async () => {
  const task = selectedMonitorTask();
  if (!task?.intervalSchedule?.overdue) return;
  if (!confirm(`“${task.standardProductName}”已到期。点击确定后只补入唯一串行队列，并开始一次可见采集；不确定候选仍需你判断。`)) return;
  showMessage('已加入补采队列；核验完成后会明确通知结果');
  const result = await api.request('gate0-monitor-makeup', { taskId: task.id });
  if (!result.ok) showMessage(result.error, true);
  else if (result.result.execution?.pausedForUser) showMessage(`补采停在人工登录／验证现场：${result.result.execution.pausedForUser.reason}`, true);
  else showMessage('补采队列已完成本轮串行处理');
  loadedTaskContextKey = '';
  await refresh();
});
$('#selected-toggle').addEventListener('click', async () => {
  const task = selectedMonitorTask();
  if (!task) return;
  const result = await api.request('gate0-monitor-toggle', { taskId: task.id });
  if (!result.ok) showMessage(result.error, true);
  await refresh();
});
$('#selected-evidence').addEventListener('click', async () => {
  const task = selectedMonitorTask();
  if (task) await loadTaskContext(task, true);
});
$('#selected-run').addEventListener('click', async () => {
  const task = selectedMonitorTask();
  if (!task || !workspaceModel.canStartCollection(workspaceState)) return;
  if (!confirm(`将对“${task.standardProductName}”执行一次可见真实采集。继续吗？`)) return;
  showMessage(`正在执行“${task.standardProductName}”；系统会串行慢速核验，不会替你批准不确定候选`);
  const result = await api.request('gate0-monitor-run', { taskId: task.id });
  if (!result.ok) showMessage(result.error, true);
  else showGate0Result(result.result);
  loadedTaskContextKey = '';
  await refresh();
});

async function runTaskBatch(taskIds, requestedBy) {
  const tasks = state.gate0?.monitorTasks?.tasks || [];
  const names = tasks.filter((task) => taskIds.includes(task.id)).map((task) => task.standardProductName);
  if (!names.length) return showMessage('没有可运行的已启用监控商品', true);
  if (!confirm(`将严格串行运行 ${names.length} 个${currentPlatform().label}监控商品，并复用同一浏览器档案。继续吗？`)) return;
  showMessage(`已加入 ${names.length} 个商品，开始串行稳定采集；每件完成后会给出明确结果`);
  const result = await api.request('gate0-monitor-run-batch', { taskIds, requestedBy });
  if (!result.ok) showMessage(result.error, true);
  else if (result.result.execution?.pausedForUser) {
    showMessage(`队列已停在需要人工登录/验证的现场：${result.result.execution.pausedForUser.reason}`, true);
  } else {
    showMessage(`串行运行结束：已处理 ${result.result.execution?.processed?.length || 0} 项`);
  }
  showGate0Result(result.ok ? result.result : { status: '失败', reason: result.error });
  loadedTaskContextKey = '';
  await refresh();
}

$('#run-selected').addEventListener('click', () => {
  const tasks = state.gate0?.monitorTasks?.tasks || [];
  runTaskBatch(workspaceModel.checkedEnabledTaskIds(workspaceState, tasks), 'SELECTED');
});
$('#run-all').addEventListener('click', () => {
  const taskIds = tasksForCurrentPlatform()
    .filter((task) => task.enabled !== false && task.status !== 'PAUSED')
    .map((task) => task.id);
  runTaskBatch(taskIds, 'ALL');
});
$('#compact-run-all').addEventListener('click', () => $('#run-all').click());

$('#open-all-reviews').addEventListener('click', () => applyDesktopContext({ tab: 'review' }));
$('#run-queue-list').addEventListener('click', async (event) => {
  const row = event.target.closest('[data-queue-item]');
  if (!row) return;
  if (event.target.dataset.queueReview) {
    const item = (state.gate0?.runQueue?.items || []).find(item => item.id === row.dataset.queueItem);
    const review = (state.gate0?.runQueue?.reviews || []).find(review => review.id === item?.reviewId && review.status === 'PENDING_REVIEW')
      || [...(state.gate0?.runQueue?.reviews || [])].reverse().find(review => review.taskId === item?.taskId && review.status === 'PENDING_REVIEW');
    applyDesktopContext({ taskId: item?.taskId, tab: 'review' });
    if (review) return openReviewPanel(review.id);
    return showMessage('该轮没有可审核候选，请查看最新审核列表或重新采集。', true);
  }
  if (event.target.dataset.queueOpenSource) {
    const opened = await api.request('gate0-open-review-source', { url: event.target.dataset.queueOpenSource, queueItemId: row.dataset.queueItem });
    if (!opened.ok) showMessage(opened.error, true);
    return;
  }
  if (event.target.dataset.queueDismiss || event.target.dataset.queueExclude) {
    const result = await api.request('gate0-resolve-failure', { queueItemId: row.dataset.queueItem, sourceUrl: event.target.dataset.queueExclude || '' });
    if (!result.ok) return showMessage(result.error, true);
    await refresh();
    return showMessage(result.warning || (result.result.status === 'DISMISSED' ? '已处理，本项已从列表移除' : '该链接已排除，剩余链接仍可处理'));
  }
  const queueItemId = event.target.dataset.queueRetry;
  if (!queueItemId) return;
  const item = (state.gate0?.runQueue?.items || []).find((entry) => entry.id === queueItemId);
  if (item?.status === 'NEEDS_USER_AUTH' && !confirm('请确认你已完成登录或验证码，再重新采集这件商品。')) return;
  const result = await api.request('gate0-queue-retry', { queueItemId });
  if (!result.ok) showMessage(result.error, true);
  else if (result.result.pausedForUser) showMessage(`仍需人工处理：${result.result.pausedForUser.reason}`, true);
  else showMessage('这件商品已完成重新采集');
  await refresh();
});

$('#terminate-current-run').addEventListener('click', async () => {
  if (!confirm('确定终止本轮吗？尚未运行的队列项也会取消；旧证据保留，不会写入正式价格。')) return;
  const result = await api.request('gate0-terminate-run');
  showMessage(result.ok
    ? result.result.stopPending
      ? '终止请求已收到；当前步骤安全结束后会开放重新采集'
      : '本轮已终止；现在可以重新采集失败项'
    : result.error, !result.ok);
  await refresh();
});

$('#repair-run-occupancy').addEventListener('click', async () => {
  if (!confirm('仅在页面已经没有实际采集动作时使用。继续将释放异常占用，旧证据和正式价格不会改变。')) return;
  const result = await api.request('gate0-repair-occupancy');
  showMessage(result.ok ? (result.result.repaired ? '异常占用已修复，可以重新采集' : result.result.reason) : result.error, !result.ok);
  await refresh();
});

$('#retry-failed-batch').addEventListener('click', async () => {
  if (!confirm('将为最近一批失败或已取消商品创建全新的采集运行。旧记录不会覆盖，继续吗？')) return;
  showMessage('正在重新采集最近一批失败项；不会自动写入正式价格');
  const result = await api.request('gate0-retry-last-failed-batch');
  showMessage(result.ok ? '失败项重新采集已经收口，请查看各商品状态' : result.error, !result.ok);
  await refresh();
});

async function openReviewEvidence(review) {
  const task = (state.gate0?.monitorTasks?.tasks || []).find((item) => item.id === review.taskId);
  const runId = [...(review.runIds || [])].reverse()[0];
  if (!task || !runId) return showMessage('该审核项缺少可回看的运行引用', true);
  workspaceState = workspaceModel.reduceWorkspaceState(workspaceState, {
    type: 'SELECT_TASK', taskId: task.id, tab: 'collection', platformId: platformIdForTask(task),
  });
  loadedTaskContextKey = `${task.id}|${task.lastRunId || ''}`;
  formalHistory = { loading: true, matched: false, product: null, records: [] };
  renderWorkspace();
  const [evidenceResult, historyResult] = await Promise.all([
    api.request('gate0-monitor-evidence', { runId }),
    api.request('formal-price-history', { standardProductName: task.standardProductName, monitorTaskId: task.id }),
  ]);
  selectedRunEvidence = evidenceResult.ok ? evidenceResult.result : null;
  formalHistory = historyResult.ok
    ? { loading: false, ...historyResult.result }
    : { loading: false, matched: false, product: null, records: [], error: historyResult.error };
  if (!evidenceResult.ok) showMessage(evidenceResult.error, true);
  renderWorkspace();
}

function returnToReviewList() {
  activeReviewPanel = null;
  document.body.classList.remove('review-focus-mode');
  $('#task-workspace').classList.remove('review-focus');
  $('#review-list-view').hidden = false;
  $('#review-detail-view').hidden = true;
}

function reviewCandidateMarkup(card) {
  const key = `${card.ref.runId}|${card.ref.candidateId}`;
  return `<article class="review-candidate-card review-candidate-current" data-candidate-key="${escapeHtml(key)}">
    <h3>${escapeHtml(card.title)}</h3><p>品牌：${escapeHtml(activeReviewPanel.brand)}　商品名：${escapeHtml(activeReviewPanel.coreProductName)}</p>
    ${!Number.isInteger(card.finalPriceMinor) ? `<p>尚未取得有效价格：${escapeHtml(card.priceCaptureReason)}。${card.evidence.sourceUrl ? '链接已保留，请打开核对后填写价格。' : '本轮未保留商品链接，可拒绝或删除该候选后重新采集。'}</p>` : '<p>已采集到候选价格，请核对商品、规格和价格后决定。</p>'}
    <label>候选价格（元）<input id="candidate-review-price" type="number" min="0.01" step="0.01" value="${Number.isInteger(card.savedReview?.priceMinor ?? card.finalPriceMinor) ? ((card.savedReview?.priceMinor ?? card.finalPriceMinor)/100).toFixed(2) : ''}"></label>
    ${card.evidence.sourceUrl ? `<button class="review-open-source" data-open-review-source="${escapeHtml(card.evidence.sourceUrl)}" data-candidate-key="${escapeHtml(key)}">打开商城核价</button>` : '<p>缺少稳定商品链接</p>'}
    <div class="candidate-review-actions">${[['APPROVE','通过'],['REJECT','不通过'],['DELETE','人工删除']].map(([action,label]) => `<button class="${action === 'APPROVE' ? 'primary' : 'danger'}" data-candidate-action="${action}" data-run-id="${escapeHtml(card.ref.runId)}" data-candidate-id="${escapeHtml(card.ref.candidateId)}">${label}</button>`).join('')}</div>
  </article>`;
}

function renderReviewPanel(model) {
  activeReviewPanel = model;
  document.body.classList.add('review-focus-mode');
  $('#task-workspace').classList.add('review-focus');
  $('#review-list-view').hidden = true;
  $('#review-detail-view').hidden = false;
  $('#review-detail-product').textContent = model.productName;
  $('#review-detail-progress').textContent = `剩余 ${model.pendingCount} 条`;
  $('#review-candidate-cards').innerHTML = model.activeCandidate ? reviewCandidateMarkup(model.activeCandidate) : '<p class="review-finished-message">本轮已处理完成</p>';
  const pool = model.pool || { entries: [] };
  $('#review-price-pool').innerHTML = `<h3>有效价格池（最多3价）</h3><p>当前正式价：${pool.entries.length ? money(pool.formal_price_cents) : '暂无有效价格'}</p>${pool.entries.map(entry => `<div class="price-pool-row" data-pool-entry="${escapeHtml(entry.id)}"><span>${escapeHtml(({PINDUODUO:'拼多多',TAOBAO:'淘宝',DOUYIN:'抖音',XIAOHONGSHU:'小红书'})[entry.source_platform] || entry.source_platform)}</span><input aria-label="价格（元）" type="number" min="0.01" step="0.01" value="${(entry.price_cents/100).toFixed(2)}"><button data-pool-action="EDIT">编辑价格</button><button data-pool-action="DELETE">删除价格</button></div>`).join('')}`;
}

async function openReviewPanel(reviewId) {
  const response = await api.request('gate0-review-panel', { reviewId });
  if (!response.ok) return showMessage(response.error, true);
  renderReviewPanel(response.result);
  const nextAction = $('#review-candidate-cards [data-candidate-action="APPROVE"]');
  (nextAction || $('#review-detail-back')).focus();
}

async function prepareReviewDecision(action, ref) {
  if (!activeReviewPanel) return;
  const card = activeReviewPanel.candidateCards.find((item) => item.ref.runId === ref.runId && item.ref.candidateId === ref.candidateId);
  const request = reviewPanelModel.decisionForAction(action, card, { reason: 'OTHER', stopCollecting: ['REJECT', 'DELETE'].includes(action) });
  if (action === 'APPROVE') {
    const value = $('#candidate-review-price').value;
    if (!/^\d+(?:\.\d{1,2})?$/.test(value) || Number(value) <= 0) return showMessage('请输入有效价格，最多两位小数', true);
    request.priceMinor = Math.round(Number(value) * 100);
  }
  if (request.error) return showMessage(request.error, true);
  return completeReviewDecision(action, { ...ref, ...request });
}

async function completeReviewDecision(completedAction, candidateRequest) {
  if (!activeReviewPanel || !completedAction || !candidateRequest) return;
  const result = await api.request('gate0-candidate-review-decision', {
    reviewId: activeReviewPanel.reviewId,
    candidateRef: { runId: candidateRequest.runId, candidateId: candidateRequest.candidateId },
    decision: candidateRequest.decision, reason: candidateRequest.reason, priceMinor: candidateRequest.priceMinor,
    note: candidateRequest.note, stopCollecting: candidateRequest.stopCollecting,
  });
  if (!result.ok) {
    const reviewId = activeReviewPanel.reviewId;
    await openReviewPanel(reviewId);
    return showMessage(result.error, true);
  }
  const reviewId = activeReviewPanel.reviewId;
  await refresh();
  await openReviewPanel(reviewId);
  const savedReview = result.result.review;
  if (activeReviewPanel.pendingCount === 0) {
    returnToReviewList();
    renderUnifiedReviews();
    return showMessage('本项已处理完成，已返回待审核列表');
  }
  if (result.result.autoIngest?.ingested) showMessage('已通过，价格池已更新');
  else if (String(savedReview.formalIngestStatus || '').startsWith('INGESTED')) showMessage(`审核已收口，最低有效价 ${money(savedReview.currentPriceMinor)} 已自动入库`);
  else if (savedReview.formalIngestStatus === 'BLOCKED_MISSING_VERIFIABLE_SOURCE') showMessage('审核已经完成，不需要重复判断；当前候选缺少有效链接或详情价，请单独重采，仍失败再人工核价。', true);
  else if (result.result.autoIngest?.error) showMessage(`审核决定已保存；${result.result.autoIngest.reason}`, true);
  else showMessage(`已保存：${completedAction === 'APPROVE' ? '通过' : '不通过'}；还剩 ${activeReviewPanel.pendingCount} 条待处理`);
}

for (const selector of ['#review-product-filter', '#review-status-filter', '#review-time-filter']) {
  $(selector)?.addEventListener('change', renderUnifiedReviews);
}
$('#unified-review-list').addEventListener('click', async (event) => {
  const reviewId = event.target.dataset.reviewEvidence || event.target.dataset.reviewOpen;
  if (!reviewId) return;
  const review = (state.gate0?.runQueue?.reviews || []).find((item) => item.id === reviewId);
  if (!review) return showMessage('审核项已变化，请刷新后重试', true);
  if (event.target.dataset.reviewEvidence) return openReviewEvidence(review);
  return openReviewPanel(reviewId);
});
$('#review-detail-back').addEventListener('click', returnToReviewList);
$('#review-detail-keep')?.addEventListener('click', returnToReviewList);
// 当前候选与折叠的已处理候选共用同一事件入口，人工恢复排除规则时不因卡片移位失效。
$('#review-detail-view').addEventListener('click', async (event) => {
  const action = event.target.dataset.candidateAction;
  if (action) {
    event.target.closest('.candidate-review-actions').querySelectorAll('button').forEach((button) => { button.disabled = true; });
    try { return await prepareReviewDecision(action, { runId: event.target.dataset.runId, candidateId: event.target.dataset.candidateId }); } finally { event.target.closest('.candidate-review-actions')?.querySelectorAll('button').forEach(button => { button.disabled = false; }); }
  }
  if (event.target.dataset.openReviewSource) {
    const result = await api.request('gate0-open-review-source', { reviewId: activeReviewPanel.reviewId, candidateKey: event.target.dataset.candidateKey, url: event.target.dataset.openReviewSource });
    if (!result.ok) showMessage(result.error, true);
    return;
  }
  if (event.target.dataset.poolAction) {
    const row = event.target.closest('[data-pool-entry]');
    const value = row.querySelector('input').value;
    if (event.target.dataset.poolAction === 'EDIT' && (!/^\d+(?:\.\d{1,2})?$/.test(value) || Number(value) <= 0)) return showMessage('请输入有效价格', true);
    const result = await api.request('gate0-price-pool-action', { product_id: activeReviewPanel.productId,
      action: event.target.dataset.poolAction, entry_id: row.dataset.poolEntry,
      action_key: crypto.randomUUID(), price_cents: Math.round(Number(value) * 100) });
    if (!result.ok) return showMessage(result.error, true);
    await openReviewPanel(activeReviewPanel.reviewId);
  }
});
$('#open-formal-history').addEventListener('click', async () => {
  const task = selectedMonitorTask();
  if (!task) return;
  const result = await api.request('open-formal-price-history', { standardProductName: task.standardProductName, monitorTaskId: task.id });
  if (!result.ok) showMessage(result.error, true);
});

document.querySelectorAll('[data-legacy-tab]').forEach((button) => button.addEventListener('click', () => setLegacyTab(button.dataset.legacyTab)));
document.querySelectorAll('[data-pick]').forEach((button) => button.addEventListener('click', async () => {
  activePickField = button.dataset.pick;
  showMessage(`请到网页中点选${button.querySelector('span').textContent.replace('*', '')}`);
  const result = await api.request('pick', { field: activePickField });
  if (!result.ok) showMessage(result.error, true);
}));
api.onPickResult((result) => {
  if (!result?.ok || !activePickField) return;
  descriptors[activePickField] = result.descriptor;
  if (activePickField === 'productName' && !$('#product-name').value.trim()) $('#product-name').value = result.descriptor.text;
  if (activePickField === 'sku' && !$('#target-sku').value.trim()) $('#target-sku').value = result.descriptor.text;
  renderDescriptors();
  activePickField = '';
});
api.onState(render);
api.onMessage((message) => showMessage(message.text, message.error));
api.onReturnReview?.((context) => {
  const key = String(context?.candidateKey || '');
  const card = [...document.querySelectorAll('[data-candidate-key]')].find((entry) => entry.dataset.candidateKey === key);
  if (card) {
    card.scrollIntoView({ block: 'center' });
    card.querySelector('[data-candidate-action]')?.focus();
  } else $('#review-detail-back').focus();
  showMessage('已返回刚才的审核位置');
});
api.onContext((context) => {
  pendingDesktopContext = context;
  applyDesktopContext(context);
});

$('#task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const minPrice = $('#min-price').value.trim();
  const maxPrice = $('#max-price').value.trim();
  const result = await api.request('save-task', {
    id: $('#task-id').value || null, productName: $('#product-name').value.trim(), brand: $('#brand').value.trim(),
    targetSku: $('#target-sku').value.trim(), url: $('#task-url').value.trim(), platform: 'pinduoduo',
    exclusions: $('#exclusions').value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean),
    intervalHours: Number($('#interval-hours').value), autoRun: $('#auto-run').checked, singleSku: $('#single-sku').checked,
    optionalPriceRange: { minCents: minPrice ? Math.round(Number(minPrice) * 100) : null, maxCents: maxPrice ? Math.round(Number(maxPrice) * 100) : null }, descriptors,
  });
  if (!result.ok) return showMessage(result.error, true);
  resetForm();
  setLegacyTab('tasks');
});
$('#new-task').addEventListener('click', resetForm);
$('#run-due').addEventListener('click', async () => { const result = await api.request('run-due'); if (!result.ok) showMessage(result.error, true); });
$('#tasks').addEventListener('click', async (event) => {
  const editId = event.target.dataset.edit;
  if (editId) return editTask(state.tasks.find((item) => item.id === editId));
  const runId = event.target.dataset.run;
  if (runId) { const result = await api.request('run-task', { taskId: runId }); if (!result.ok) showMessage(result.error, true); return; }
  const archiveId = event.target.dataset.archive;
  if (archiveId && confirm('停止后任务不会继续检查，历史记录仍会保留。确定停止吗？')) {
    const result = await api.request('archive-task', { taskId: archiveId }); if (!result.ok) showMessage(result.error, true);
  }
});
$('#pending').addEventListener('click', async (event) => {
  const pendingId = event.target.dataset.confirm || event.target.dataset.skip || event.target.dataset.reselect;
  if (!pendingId) return;
  if (event.target.dataset.skip) return api.request('skip-pending', { pendingId });
  if (event.target.dataset.reselect) return api.request('reselect-price', { pendingId });
  const card = document.querySelector(`[data-pending-card="${pendingId}"]`);
  const selected = card.querySelector(`input[name="candidate-${pendingId}"]:checked`);
  const priceText = card.querySelector('[data-confirm-price]').value.trim();
  const note = card.querySelector('[data-confirm-note]').value.trim();
  if (!selected && !priceText) return showMessage('请选择候选价格或填写人工纠正价格', true);
  const result = await api.request('resolve-pending', { pendingId, candidateIndex: selected ? Number(selected.value) : null, priceCents: priceText ? Math.round(Number(priceText) * 100) : null, note });
  if (!result.ok) showMessage(result.error, true); else showMessage('已记录价格，并保存本次人工确认规则');
});

$('#gate0-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  let referenceImage = null;
  try { referenceImage = await filePayload($('#gate0-reference-image').files[0]); } catch (error) { return showMessage(error.message, true); }
  await runGate0Action('gate0-start', { platform: workspaceState.platformId.toUpperCase(), keyword: $('#gate0-keyword').value.trim(), productName: $('#gate0-product-name').value.trim(), brand: $('#gate0-brand').value.trim(), model: $('#gate0-model').value.trim(), targetSku: $('#gate0-target-sku').value.trim(), referenceImage });
});
$('#gate0-inspect-search').addEventListener('click', () => runGate0Action('gate0-inspect-search'));
$('#gate0-sort').addEventListener('click', () => runGate0Action('gate0-sort'));
$('#gate0-scroll').addEventListener('click', () => runGate0Action('gate0-scroll', { screens: 1 }));
$('#gate0-return-search').addEventListener('click', () => runGate0Action('gate0-return-search'));
$('#gate0-select-sku').addEventListener('click', () => runGate0Action('gate0-select-sku', { referenceImageConfirmed: $('#gate0-reference-confirmed').checked }));
$('#gate0-inspect-detail').addEventListener('click', () => runGate0Action('gate0-inspect-detail', { referenceImageConfirmed: $('#gate0-reference-confirmed').checked }));
$('#gate0-candidates').addEventListener('click', (event) => { const id = event.target.dataset.gate0Open; if (id) runGate0Action('gate0-open-candidate', { candidateId: id }); });
$('#refresh').addEventListener('click', refresh);

resetForm();
renderPlatformTree();
refresh();
