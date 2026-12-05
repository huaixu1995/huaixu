// 工作台页面使用独立的返回入口，并在往返时保留商品展开位置与滚动位置。
const workbenchRoute = window.location.pathname + window.location.search + window.location.hash;
const workbenchViewStateKey = 'daogou-view-state:' + workbenchRoute;

const saveWorkbenchViewState = () => {
  try {
    const openProducts = [...document.querySelectorAll('details[data-product-id][open]')]
      .map((item) => item.dataset.productId);
    const workbenchMain = document.querySelector('.workbench-main');
    window.sessionStorage.setItem(workbenchViewStateKey, JSON.stringify({
      scrollTop: workbenchMain ? workbenchMain.scrollTop : window.scrollY,
      openProducts,
    }));
  } catch (_) {
    // 页面状态保存失败时不影响正常导航。
  }
};

const restoreWorkbenchViewState = () => {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(workbenchViewStateKey) || 'null');
    if (!saved) return;
    for (const productId of saved.openProducts || []) {
      const row = [...document.querySelectorAll('details[data-product-id]')]
        .find((item) => item.dataset.productId === String(productId));
      if (row) row.open = true;
    }
    window.requestAnimationFrame(() => {
      const workbenchMain = document.querySelector('.workbench-main');
      if (workbenchMain) workbenchMain.scrollTop = Number(saved.scrollTop || 0);
      else window.scrollTo({ top: Number(saved.scrollTop || 0), behavior: 'auto' });
    });
  } catch (_) {
    // 页面状态恢复失败时保持默认位置。
  }
};

const fallbackWorkbenchRoute = () => {
  if (window.location.pathname.startsWith('/products/')) return '/products';
  if (window.location.pathname.startsWith('/selections/')) return '/selections';
  if (window.location.pathname.startsWith('/purchases/')) return '/purchases';
  if (window.location.pathname === '/products' && new URLSearchParams(window.location.search).get('workspace')) {
    const level = new URLSearchParams(window.location.search).get('level') || 'A';
    return '/products?level=' + encodeURIComponent(level);
  }
  return '/home';
};

const globalWorkbenchNav = document.querySelector('[data-global-workbench-nav]');
const globalWorkbenchBack = document.querySelector('[data-workbench-back]');
const mainWorkbenchPaths = new Set(['/', '/home', '/products', '/alerts', '/selections', '/purchases', '/account']);
if (globalWorkbenchNav) globalWorkbenchNav.hidden = mainWorkbenchPaths.has(window.location.pathname);
if (globalWorkbenchBack) {
  globalWorkbenchBack.addEventListener('click', () => {
    saveWorkbenchViewState();
    let sameOriginReferrer = false;
    try {
      sameOriginReferrer = Boolean(document.referrer) && new URL(document.referrer).origin === window.location.origin;
    } catch (_) {
      sameOriginReferrer = false;
    }
    if (sameOriginReferrer && window.history.length > 1) window.history.back();
    else window.location.assign(fallbackWorkbenchRoute());
  });
}
document.addEventListener('click', (event) => {
  const link = event.target.closest('a[href]');
  if (!link) return;
  try {
    if (new URL(link.href).origin === window.location.origin) saveWorkbenchViewState();
  } catch (_) {
    // 非标准链接不参与工作台位置记忆。
  }
});
window.addEventListener('pagehide', saveWorkbenchViewState);
restoreWorkbenchViewState();

document.querySelectorAll('details[name="monitor-product"]').forEach((row) => {
  row.addEventListener('toggle', () => {
    if (!row.open) return;
    document.querySelectorAll('details[name="monitor-product"][open]').forEach((other) => {
      if (other !== row) other.open = false;
    });
  });
});

document.querySelectorAll('.monitor-product-row summary a').forEach((link) => {
  link.addEventListener('click', (event) => event.stopPropagation());
});

document.addEventListener('submit', (event) => {
  const message = event.target.dataset.confirm;
  if (message && !window.confirm(message)) event.preventDefault();
});

const recordParent = document.querySelector('[data-record-parent]');
const recordLevels = [...document.querySelectorAll('[data-record-level]')];
const recordLevelHint = document.querySelector('[data-record-current-level]');
const storedLevel = window.localStorage.getItem('daogou-record-level');
const currentLevel = recordLevels.find((item) => item.getAttribute('aria-current') === 'page')?.dataset.recordLevel;
const rememberedLevel = ['A', 'B', 'C'].includes(currentLevel)
  ? currentLevel
  : ['A', 'B', 'C'].includes(storedLevel) ? storedLevel : recordParent?.dataset.defaultLevel || 'A';

if (recordParent) recordParent.href = `/products?level=${rememberedLevel}`;
if (recordLevelHint) recordLevelHint.textContent = `${rememberedLevel}级`;
if (currentLevel) window.localStorage.setItem('daogou-record-level', currentLevel);
recordLevels.forEach((item) => item.addEventListener('click', () => {
  window.localStorage.setItem('daogou-record-level', item.dataset.recordLevel);
}));

const recordToggle = document.querySelector('.menu-expand-toggle');
const recordLevelMenu = document.querySelector('#record-level-menu');
const recordMenuStateKey = 'daogou-record-menu-expanded';
const setRecordMenuExpanded = (expanded, persist = true) => {
  if (!recordToggle || !recordLevelMenu) return;
  recordToggle.setAttribute('aria-expanded', String(expanded));
  recordToggle.setAttribute('aria-label', expanded ? '收起商品等级' : '展开商品等级');
  recordToggle.title = expanded ? '收起商品等级' : '展开商品等级';
  recordLevelMenu.hidden = !expanded;
  if (!persist) return;
  try {
    window.localStorage.setItem(recordMenuStateKey, String(expanded));
  } catch (_) {
    // 本机存储不可用时仍允许本页正常展开和收起。
  }
};

if (recordToggle && recordLevelMenu) {
  let storedExpanded = false;
  try {
    storedExpanded = window.localStorage.getItem(recordMenuStateKey) === 'true';
  } catch (_) {
    storedExpanded = false;
  }
  setRecordMenuExpanded(storedExpanded, false);
  const toggleRecordMenu = () => {
    setRecordMenuExpanded(recordToggle.getAttribute('aria-expanded') !== 'true');
  };
  recordToggle.addEventListener('click', toggleRecordMenu);
  recordToggle.addEventListener('keydown', (event) => {
    if (!['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    toggleRecordMenu();
  });
}

const platformEntries = [...document.querySelectorAll('[data-platform-open]')];
const platformMenu = document.querySelector('.platform-menu');
const platformMenuSummary = platformMenu?.querySelector(':scope > summary');
const platformMenuStateKey = 'daogou-platform-menu-expanded';

if (platformMenu && platformMenuSummary) {
  let storedExpanded = false;
  try {
    storedExpanded = window.localStorage.getItem(platformMenuStateKey) === 'true';
  } catch (_) {
    storedExpanded = false;
  }
  platformMenu.open = storedExpanded;
  platformMenuSummary.setAttribute('aria-expanded', String(storedExpanded));
  platformMenu.addEventListener('toggle', () => {
    platformMenuSummary.setAttribute('aria-expanded', String(platformMenu.open));
    try {
      window.localStorage.setItem(platformMenuStateKey, String(platformMenu.open));
    } catch (_) {
      // 本机存储不可用时，仍允许用户在当前页面手动展开和收起。
    }
  });
}

const setPlatformState = (state = {}) => {
  for (const entry of platformEntries) {
    const isOpen = Boolean(state.marketOpen) && state.platform === entry.dataset.platformLabel;
    entry.dataset.platformActive = String(isOpen);
    entry.setAttribute('aria-pressed', String(isOpen));
    const label = entry.querySelector('[data-platform-status]');
    if (label) label.textContent = isOpen ? '已打开' : (label.dataset.platformIdle || '当前可用');
  }
};

window.addEventListener('daogou-market-state', (event) => setPlatformState(event.detail));

// 审核后局部刷新栏目，下一张商品接替当前位置，避免整页返回顶部。
let selectionReviewBusy = false;
document.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !form.matches('.selection-actions form[action$="/status"]')) return;
  event.preventDefault();
  if (selectionReviewBusy) return;
  selectionReviewBusy = true;
  const card = form.closest('.selection-card');
  const main = card.closest('.workbench-main');
  const nextId = card.nextElementSibling?.dataset.selectionId;
  const cardTop = card.getBoundingClientRect().top;
  const scrollTop = main.scrollTop;
  const buttons = [...document.querySelectorAll('.selection-actions button')];
  const disabledStates = buttons.map((button) => button.disabled);
  const data = new URLSearchParams(new FormData(form));
  buttons.forEach((button) => { button.disabled = true; });
  let notice = document.querySelector('[data-selection-feedback]');
  if (!notice) {
    notice = document.createElement('div');
    notice.dataset.selectionFeedback = '';
    notice.setAttribute('role', 'status');
    notice.style.cssText = 'position:fixed;bottom:24px;right:24px;z-index:100;padding:12px 18px;background:#263f56;color:white;border-radius:10px;max-width:380px';
    document.body.append(notice);
  }
  notice.textContent = '正在归档…';
  try {
    const response = await fetch(form.action, { method: 'POST', body: data });
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (!response.ok || !page.querySelector('.selection-list')) throw new Error('保存未确认');
    for (const selector of ['.selection-list', '.selection-overview', '.selection-tabs', '.selection-result-line']) {
      document.querySelector(selector).replaceWith(page.querySelector(selector));
    }
    const nav = document.querySelector('.side-menu-main[href="/selections"]');
    const updatedNav = page.querySelector('.side-menu-main[href="/selections"]');
    if (nav && updatedNav) nav.replaceWith(updatedNav);
    main.scrollTop = scrollTop;
    const remaining = [...document.querySelectorAll('.selection-card')];
    const sameCard = remaining.find((item) => item.dataset.selectionId === card.dataset.selectionId);
    const nextCard = remaining.find((item) => item.dataset.selectionId === nextId);
    const anchor = sameCard || nextCard;
    if (anchor) main.scrollTop += anchor.getBoundingClientRect().top - cardTop;
    const labels = { RESEARCH: '待研究', KEEP: '保留', FOCUS: '重点', REJECT: '淘汰' };
    notice.textContent = `已移入「${labels[data.get('status')]}」${remaining.length ? '，可继续审核' : '，当前栏目已处理完'}`;
  } catch (_) {
    notice.textContent = '暂未确认归档结果，请刷新核对后再操作。';
  } finally {
    buttons.forEach((button, index) => { button.disabled = disabledStates[index]; });
    selectionReviewBusy = false;
  }
});

const profitForm = document.querySelector('[data-profit-form]');
if (profitForm) {
  const purchase = profitForm.querySelector('[data-profit-purchase]');
  const sale = profitForm.querySelector('[data-profit-sale]');
  const shipping = profitForm.querySelector('[data-profit-shipping]');
  const output = profitForm.querySelector('[data-profit-output]');
  const preview = output?.closest('.profit-preview');
  const updateProfit = () => {
    const purchaseValue = Number.parseFloat(purchase?.value || '');
    const saleValue = Number.parseFloat(sale?.value || '');
    const shippingValue = Number.parseFloat(shipping?.value || '0') || 0;
    if (!Number.isFinite(purchaseValue) || !Number.isFinite(saleValue)) {
      output.textContent = '待填写采购价与拟售价';
      preview?.classList.remove('negative');
      return;
    }
    const profit = saleValue - purchaseValue - shippingValue;
    output.textContent = `${profit < 0 ? '-' : ''}¥${Math.abs(profit).toFixed(2)}`;
    preview?.classList.toggle('negative', profit < 0);
  };
  [purchase, sale, shipping].forEach((input) => input?.addEventListener('input', updateProfit));
  updateProfit();
}

document.querySelectorAll('[data-copy-source]').forEach((button) => {
  button.addEventListener('click', async () => {
    const value = button.dataset.copySource || '';
    const status = button.parentElement?.querySelector('.copy-source-status');
    try {
      await navigator.clipboard.writeText(value);
      if (status) status.textContent = '已复制，请粘贴到微信打开';
    } catch (_) {
      const helper = document.createElement('textarea');
      helper.value = value;
      helper.style.position = 'fixed';
      helper.style.opacity = '0';
      document.body.appendChild(helper);
      helper.select();
      const copied = document.execCommand('copy');
      helper.remove();
      if (status) status.textContent = copied ? '已复制，请粘贴到微信打开' : '复制失败，请进入编辑页手动复制';
    }
  });
});
