const api = window.daogouWorkbench;
const urlInput = document.querySelector('#market-url');
const status = document.querySelector('#market-status');
const back = document.querySelector('#back');
const forward = document.querySelector('#forward');
const zoomLevel = document.querySelector('#zoom-reset');
const selectionControls = document.querySelector('#selection-add-controls');
const quickAddStatus = document.querySelector('#quick-add-status');

document.querySelector('#reload').addEventListener('click', () => api.action('reload'));
document.querySelector('#zoom-out').addEventListener('click', () => api.action('zoom-out'));
document.querySelector('#zoom-in').addEventListener('click', () => api.action('zoom-in'));
zoomLevel.addEventListener('click', () => api.action('zoom-reset'));
document.querySelector('#hide-prompts').addEventListener('click', () => api.action('hide-app-prompts'));
document.querySelector('#close-market').addEventListener('click', () => api.action('close-market'));
document.querySelector('#return-review').addEventListener('click', () => api.action('return-review'));
back.addEventListener('click', () => api.action('back'));
forward.addEventListener('click', () => api.action('forward'));

document.querySelectorAll('[data-selection-status]').forEach((button) => {
  button.addEventListener('click', async () => {
    const buttons = [...document.querySelectorAll('[data-selection-status]')];
    buttons.forEach((item) => { item.disabled = true; });
    quickAddStatus.textContent = '正在保存…';
    try {
      const result = await api.quickAddSelection(button.dataset.selectionStatus);
      quickAddStatus.textContent = result.ok
        ? (result.created ? '已加入' : '已更新栏目')
        : (result.error || '保存失败');
    } catch (_) {
      quickAddStatus.textContent = '保存失败，请重启工作台';
    } finally {
      buttons.forEach((item) => { item.disabled = false; });
    }
  });
});

urlInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  let target = urlInput.value.trim();
  if (!/^https?:\/\//i.test(target)) target = `https://${target}`;
  api.action('navigate', target);
});

api.onMarketState((state) => {
  document.querySelector('#market-tools').hidden = !state.marketOpen;
  if (document.activeElement !== urlInput) urlInput.value = state.url || '';
  status.textContent = state.loading ? `正在打开${state.platform || '市场'}…` : `${state.platform || '市场'}浏览`;
  back.disabled = !state.canGoBack;
  forward.disabled = !state.canGoForward;
  zoomLevel.textContent = `${state.zoomPercent || 100}%`;
  selectionControls.hidden = state.platform !== '拼多多';
  document.querySelector('#return-review').hidden = !state.reviewReturnAvailable;
  document.querySelector('#close-market').hidden = Boolean(state.reviewReturnAvailable);
  if (state.platform !== '拼多多') quickAddStatus.textContent = '加入选品';
});
