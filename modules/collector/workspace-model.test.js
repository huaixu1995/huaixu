'use strict';

require('node:test')('当前待处理仅保留每商品最新未完成项，完成不会翻出旧失败', () => {
  const { currentQueueItems } = require('./workspace-model');
  const actual = currentQueueItems([
    { id: 'old', taskId: 'a', status: 'FAILED' },
    { id: 'done', taskId: 'a', status: 'COMPLETED' },
    { id: 'same', taskId: 'b', status: 'PRICE_UNCHANGED' },
    { id: 'dismissed', taskId: 'c', status: 'DISMISSED' },
    { id: 'review', taskId: 'd', status: 'AWAITING_REVIEW' },
    { id: 'failed', taskId: 'e', status: 'FAILED' },
  ]);
  require('node:assert/strict').deepEqual(actual.map(item => item.id), ['failed', 'review']);
});

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  PLATFORMS,
  initialWorkspaceState,
  reduceWorkspaceState,
  canStartCollection,
  checkedEnabledTaskIds,
} = require('./workspace-model');

test('平台树启用四个平台且后三个平台保持隔离夹具模式', () => {
  assert.deepEqual(PLATFORMS.map((item) => item.label), ['拼多多', '淘宝', '抖音', '小红书']);
  assert.deepEqual(PLATFORMS.filter((item) => item.enabled).map((item) => item.id), ['pinduoduo', 'taobao', 'douyin', 'xiaohongshu']);
  assert.deepEqual(PLATFORMS.filter((item) => item.fixtureOnly).map((item) => item.id), ['taobao', 'douyin', 'xiaohongshu']);
});

test('平台树可展开收起且小红书夹具任务保持独立平台', () => {
  const initial = initialWorkspaceState();
  const collapsed = reduceWorkspaceState(initial, { type: 'TOGGLE_PLATFORM_TREE' });
  const selectedPlatform = reduceWorkspaceState(collapsed, { type: 'SELECT_PLATFORM', platformId: 'xiaohongshu' });
  assert.equal(collapsed.platformTreeExpanded, false);
  assert.equal(selectedPlatform.mode, 'empty');
  assert.equal(canStartCollection(selectedPlatform), false);
  const selectedTask = reduceWorkspaceState(selectedPlatform, {
    type: 'SELECT_TASK', taskId: 'xiaohongshu-monitor-1', platformId: 'xiaohongshu',
  });
  assert.equal(selectedTask.platformId, 'xiaohongshu');
  assert.equal(canStartCollection(selectedTask), true);
});

test('新增入口与选择监控商品是两个独立状态', () => {
  const initial = initialWorkspaceState();
  const adding = reduceWorkspaceState(initial, { type: 'ADD_MONITOR' });
  assert.equal(adding.mode, 'form');
  assert.equal(adding.selectedTaskId, '');
  assert.equal(canStartCollection(adding), false);
  const selected = reduceWorkspaceState(adding, { type: 'SELECT_TASK', taskId: 'monitor-1' });
  assert.equal(selected.mode, 'selected');
  assert.equal(selected.selectedTaskId, 'monitor-1');
  assert.equal(canStartCollection(selected), true);
});

test('淘宝任务保持独立平台身份且切换平台会清理跨平台选择', () => {
  let state = reduceWorkspaceState(initialWorkspaceState(), { type: 'SELECT_PLATFORM', platformId: 'taobao' });
  state = reduceWorkspaceState(state, { type: 'ADD_MONITOR' });
  state = reduceWorkspaceState(state, { type: 'SELECT_TASK', taskId: 'taobao-monitor-1' });
  assert.equal(state.platformId, 'taobao');
  assert.equal(canStartCollection(state), true);
  state = reduceWorkspaceState(state, { type: 'SELECT_PLATFORM', platformId: 'pinduoduo' });
  assert.equal(state.selectedTaskId, '');
  assert.equal(state.mode, 'empty');
});

test('选中商品后可切换采集、人工审核和价格历史', () => {
  let state = reduceWorkspaceState(initialWorkspaceState(), { type: 'SELECT_TASK', taskId: 'monitor-1' });
  for (const tab of ['collection', 'review', 'history']) {
    state = reduceWorkspaceState(state, { type: 'SET_TAB', tab });
    assert.equal(state.tab, tab);
  }
});

test('运行所选只返回当前平台勾选且已启用的监控商品', () => {
  let state = initialWorkspaceState();
  state = reduceWorkspaceState(state, { type: 'TOGGLE_TASK_CHECK', taskId: 'monitor-1' });
  state = reduceWorkspaceState(state, { type: 'TOGGLE_TASK_CHECK', taskId: 'monitor-2' });
  const tasks = [
    { id: 'monitor-1', platform: 'PINDUODUO', enabled: true, status: 'COMPLETED' },
    { id: 'monitor-2', platform: 'TAOBAO', enabled: true, status: 'COMPLETED' },
  ];
  assert.deepEqual(checkedEnabledTaskIds(state, tasks), ['monitor-1']);
});
