'use strict';

(function exposeWorkspaceModel(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CollectorWorkspaceModel = api;
}(typeof globalThis === 'object' ? globalThis : this, () => {
  const PLATFORMS = Object.freeze([
    Object.freeze({ id: 'pinduoduo', label: '拼多多', status: '当前启用', enabled: true }),
    Object.freeze({ id: 'taobao', label: '淘宝', status: '夹具可用·实网待验', enabled: true, fixtureOnly: true }),
    Object.freeze({ id: 'douyin', label: '抖音', status: '夹具可用·实网待验', enabled: true, fixtureOnly: true }),
    Object.freeze({ id: 'xiaohongshu', label: '小红书', status: '夹具可用·实网待验', enabled: true, fixtureOnly: true }),
  ]);

  const WORKSPACE_TABS = Object.freeze(['collection', 'review', 'history']);

  function platformById(platformId) {
    return PLATFORMS.find((item) => item.id === platformId) || PLATFORMS[0];
  }

  function initialWorkspaceState() {
    return {
      platformId: 'pinduoduo',
      platformTreeExpanded: true,
      selectedTaskId: '',
      checkedTaskIds: [],
      mode: 'empty',
      tab: 'collection',
    };
  }

  function reduceWorkspaceState(current, action = {}) {
    const state = { ...current };
    if (action.type === 'TOGGLE_PLATFORM_TREE') {
      state.platformTreeExpanded = !state.platformTreeExpanded;
    } else if (action.type === 'SELECT_PLATFORM') {
      const platform = platformById(action.platformId);
      state.platformId = platform.id;
      state.selectedTaskId = '';
      state.checkedTaskIds = [];
      state.mode = platform.enabled ? 'empty' : 'platform-placeholder';
    } else if (action.type === 'ADD_MONITOR') {
      state.platformId = platformById(action.platformId || state.platformId).id;
      state.selectedTaskId = '';
      state.mode = 'form';
      state.tab = 'collection';
    } else if (action.type === 'SELECT_TASK') {
      state.platformId = platformById(action.platformId || state.platformId).id;
      state.selectedTaskId = String(action.taskId || '');
      state.mode = state.selectedTaskId ? 'selected' : 'empty';
      state.tab = WORKSPACE_TABS.includes(action.tab) ? action.tab : 'collection';
    } else if (action.type === 'EDIT_TASK') {
      state.platformId = platformById(action.platformId || state.platformId).id;
      state.selectedTaskId = String(action.taskId || state.selectedTaskId || '');
      state.mode = 'form';
    } else if (action.type === 'SET_TAB' && WORKSPACE_TABS.includes(action.tab)) {
      state.tab = action.tab;
    } else if (action.type === 'TOGGLE_TASK_CHECK') {
      const taskId = String(action.taskId || '');
      const selected = new Set(state.checkedTaskIds || []);
      if (selected.has(taskId)) selected.delete(taskId);
      else if (taskId) selected.add(taskId);
      state.checkedTaskIds = [...selected];
    } else if (action.type === 'CHECK_TASKS') {
      state.checkedTaskIds = [...new Set((action.taskIds || []).map((item) => String(item)).filter(Boolean))];
    } else if (action.type === 'CLEAR_TASK_CHECKS') {
      state.checkedTaskIds = [];
    } else if (action.type === 'CANCEL_FORM') {
      state.mode = state.selectedTaskId ? 'selected' : 'empty';
    }
    return state;
  }

  function canStartCollection(state) {
    return platformById(state.platformId).enabled && state.mode === 'selected' && Boolean(state.selectedTaskId);
  }

  function checkedEnabledTaskIds(state, tasks = []) {
    const platform = String(state.platformId || '').toUpperCase();
    const enabled = new Set(tasks.filter((task) => (
      String(task.platform || 'PINDUODUO').toUpperCase() === platform
      && task.enabled !== false && task.status !== 'PAUSED'
    )).map((task) => task.id));
    return (state.checkedTaskIds || []).filter((taskId) => enabled.has(taskId));
  }

  function currentQueueItems(items = []) {
    const latest = new Map();
    for (const item of items) {
      const key = `${item.platform || 'PINDUODUO'}|${item.taskId || item.id}`;
      const previous = latest.get(key);
      const time = value => Date.parse(value.startedAt || value.enqueuedAt || '') || 0;
      if (!previous || time(item) >= time(previous)) latest.set(key, item);
    }
    const actionable = new Set(['QUEUED', 'RUNNING', 'NEEDS_USER_AUTH', 'AWAITING_REVIEW', 'FAILED', 'CANCELLED', 'NO_VALID_CANDIDATE', 'SCARCE_MARKET_NO_MATCH', 'SCARCE_MARKET_LIMITED_MATCHES']);
    return [...latest.values()].filter(item => actionable.has(item.status)).reverse();
  }

  return {
    currentQueueItems,
    PLATFORMS,
    WORKSPACE_TABS,
    initialWorkspaceState,
    reduceWorkspaceState,
    platformById,
    canStartCollection,
    checkedEnabledTaskIds,
  };
}));
