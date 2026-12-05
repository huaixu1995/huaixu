'use strict';

function searchDomFingerprint() {
  const clean = (value, limit = 180) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 20 && rect.height > 20 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const safeImageSource = (value) => {
    try {
      const url = new URL(value, location.href);
      return `${url.origin}${url.pathname}`.slice(0, 260);
    } catch (_) { return clean(value, 260); }
  };
  const nodeSummary = (element) => {
    const rect = element.getBoundingClientRect();
    const dataAttributes = {};
    for (const attribute of [...element.attributes]) {
      if (!attribute.name.startsWith('data-')) continue;
      if (!/(goods|item|product|spu|sku|index|type|role|id)/i.test(attribute.name)) continue;
      dataAttributes[attribute.name] = clean(attribute.value, 120);
      if (Object.keys(dataAttributes).length >= 8) break;
    }
    return {
      tag: element.tagName.toLowerCase(),
      classSummary: clean(element.className, 140),
      textSummary: clean(element.innerText || element.textContent, 220),
      role: clean(element.getAttribute('role'), 40),
      hasOnClick: element.hasAttribute('onclick') || typeof element.onclick === 'function',
      dataAttributes,
      rect: {
        x: Math.round(rect.x), y: Math.round(rect.y),
        width: Math.round(rect.width), height: Math.round(rect.height),
      },
    };
  };
  const imageRecords = [];
  for (const image of [...document.querySelectorAll('img')].filter(visible).slice(0, 30)) {
    const ancestry = [];
    let current = image;
    for (let depth = 0; current && depth < 6; depth += 1, current = current.parentElement) {
      ancestry.push(nodeSummary(current));
    }
    imageRecords.push({
      imageSrcSummary: safeImageSource(image.currentSrc || image.src || ''),
      imageAlt: clean(image.alt || image.title, 160),
      ancestry,
    });
  }
  const priceControls = [...document.querySelectorAll('button, a, [role="button"], div, span')]
    .filter(visible)
    .filter((element) => /^价格(?:升序|降序)?$/.test(clean(element.innerText || element.textContent, 20).replace(/\s/g, '')))
    .slice(0, 10).map(nodeSummary);
  return {
    pageUrl: location.href,
    pageTitle: document.title,
    collectedAt: new Date().toISOString(),
    privacy: '不含Cookie、账号资料和整页HTML',
    viewport: { width: window.innerWidth, height: window.innerHeight, scrollY: window.scrollY },
    imageRecords,
    priceControls,
  };
}

function searchInspection(keyword) {
  const KEYWORD = keyword;
  const clean = (value, limit = 1000) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 3 && rect.height > 3 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const moneyCandidates = (text) => {
    const results = [];
    const patterns = [
      /[¥￥]\s*([0-9]{1,7}(?:\.[0-9]{1,2})?)/g,
      /(?:券后|到手|拼单价|单买价|价格)\D{0,8}([0-9]{1,7}(?:\.[0-9]{1,2})?)/g,
    ];
    for (const pattern of patterns) {
      let match;
      while ((match = pattern.exec(String(text || ''))) !== null) {
        const amount = Number(match[1]);
        if (Number.isFinite(amount) && amount > 0 && amount < 10_000_000) {
          results.push({ raw: match[0], amountMinor: Math.round(amount * 100) });
        }
      }
    }
    return results;
  };
  const absoluteUrl = (value) => {
    try { return new URL(value, location.href).href; } catch (_) { return ''; }
  };
  const anchors = [...document.querySelectorAll('a[href]')]
    .filter((anchor) => visible(anchor) && /goods|goods_id/i.test(anchor.getAttribute('href') || ''));
  const sourceCards = [...anchors];
  for (const image of [...document.querySelectorAll('img')].filter(visible)) {
    let current = image;
    for (let depth = 0; current?.parentElement && depth < 8; depth += 1) {
      current = current.parentElement;
      const rect = current.getBoundingClientRect();
      const text = clean(current.innerText || current.textContent, 1400);
      const cardSized = rect.width >= window.innerWidth * 0.25 && rect.width <= window.innerWidth * 0.75
        && rect.height >= 140 && rect.height <= 1000;
      if (cardSized && text.length >= 8 && moneyCandidates(text).length) {
        sourceCards.push(current);
        break;
      }
    }
  }
  const candidates = [];
  const seen = new Set();
  for (const source of sourceCards) {
    let card = source;
    if (source.matches('a[href]')) {
      for (let depth = 0; card.parentElement && depth < 4; depth += 1) {
        const parentText = clean(card.parentElement.innerText || card.parentElement.textContent, 1200);
        if (parentText.length > 20 && moneyCandidates(parentText).length) card = card.parentElement;
        else break;
      }
    }
    const rawCardText = String(card.innerText || card.textContent || '');
    const cardText = clean(rawCardText, 1200);
    const prices = moneyCandidates(cardText);
    if (!prices.length) continue;
    const image = card.querySelector('img') || (card.matches('img') ? card : null);
    const possibleLinks = [card.closest('a[href]'), ...card.querySelectorAll('a[href]')].filter(Boolean);
    const link = possibleLinks.find((element) => /goods(?:\.html)?|goods_id/i.test(element.getAttribute('href') || '')) || null;
    const extractedUrl = absoluteUrl(link?.getAttribute('href') || '');
    const url = extractedUrl && extractedUrl !== location.href && !/search_result/i.test(extractedUrl) ? extractedUrl : '';
    const idElement = [card, ...card.querySelectorAll('[data-goods-id], [data-goodsid], [data-item-id]')]
      .find((element) => element.getAttribute?.('data-goods-id') || element.getAttribute?.('data-goodsid') || element.getAttribute?.('data-item-id'));
    const goodsId = idElement?.getAttribute('data-goods-id') || idElement?.getAttribute('data-goodsid') || idElement?.getAttribute('data-item-id') || '';
    const imageText = clean(image?.getAttribute('alt') || image?.getAttribute('title'), 240);
    const lines = rawCardText.split(/\n+/).map((item) => clean(item, 240)).filter(Boolean);
    const title = imageText || lines.find((line) => !/[¥￥]/.test(line) && !/^\d+(?:\.\d+)?$/.test(line) && !/已拼|付款|退货/.test(line)) || clean(document.title, 240);
    const rect = card.getBoundingClientRect();
    const price = prices.sort((left, right) => left.amountMinor - right.amountMinor)[0];
    const platformCandidateKey = url || goodsId || `${title}|${image?.currentSrc || image?.src || ''}|${price.amountMinor}`;
    if (!platformCandidateKey || seen.has(platformCandidateKey)) continue;
    seen.add(platformCandidateKey);
    const probeId = `xunpin-${candidates.length}-${Math.abs([...platformCandidateKey].reduce((hash, character) => ((hash << 5) - hash) + character.charCodeAt(0), 0))}`;
    card.setAttribute('data-xunpin-gate0-id', probeId);
    candidates.push({
      url,
      goodsId,
      platformCandidateKey,
      domProbeId: probeId,
      title,
      imageUrl: image?.currentSrc || image?.src || '',
      cardText,
      cardDisplayPriceRaw: price.raw,
      cardDisplayPriceMinor: price.amountMinor,
      rect: {
        x: Math.max(0, Math.round(rect.x)), y: Math.max(0, Math.round(rect.y)),
        width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)),
      },
    });
  }
  const controls = [...document.querySelectorAll('button, a, [role="button"], [aria-pressed], [aria-selected], div, span')]
    .filter((element) => {
      if (!visible(element)) return false;
      const text = clean(element.innerText || element.textContent, 30).replace(/\s/g, '');
      if (!/^价格(?:升序|降序)?$/.test(text)) return false;
      const rect = element.getBoundingClientRect();
      return rect.width < window.innerWidth * 0.8 && rect.height < 120;
    })
    .slice(0, 12)
    .map((element) => ({
      text: clean(element.innerText || element.textContent, 30),
      tagName: element.tagName.toLowerCase(),
      className: clean(element.className, 200),
      ariaPressed: element.getAttribute('aria-pressed'),
      ariaSelected: element.getAttribute('aria-selected'),
    }));
  const priceSequence = candidates.map((item) => item.cardDisplayPriceMinor).filter(Number.isInteger);
  let ascendingPairs = 0;
  for (let index = 1; index < priceSequence.length; index += 1) {
    if (priceSequence[index] >= priceSequence[index - 1]) ascendingPairs += 1;
  }
  const ascendingPairRatio = priceSequence.length > 1 ? ascendingPairs / (priceSequence.length - 1) : 0;
  const sortControlActive = controls.some((control) =>
    control.ariaPressed === 'true' || control.ariaSelected === 'true'
      || /(^|[-_\s])(active|selected|current|asc)([-_\s]|$)/i.test(control.className)
      || /升序/.test(control.text));
  const currentUrl = new URL(location.href);
  const urlSortState = {
    sortType: currentUrl.searchParams.get('sort_type') || '',
    priceIndex: currentUrl.searchParams.get('price_index') || '',
  };
  const bodyText = clean(document.body?.innerText, 6000);
  const blockingTerm = ['安全验证', '请完成验证', '访问过于频繁', '验证码', '账号存在风险']
    .find((term) => bodyText.includes(term));
  const appJump = /打开拼多多APP|打开拼多多App|前往APP/.test(bodyText) && candidates.length === 0;
  const loginPage = /login|passport|verify|captcha/i.test(location.href);
  return {
    platform: 'PINDUODUO',
    pageType: /search_result/i.test(location.href) ? 'SEARCH' : 'UNKNOWN',
    pageUrl: location.href,
    pageTitle: document.title,
    keyword: KEYWORD,
    searchInputs: [...document.querySelectorAll('input')].filter(visible).slice(0, 12).map((input) => clean(input.value || input.placeholder, 160)),
    sortControls: controls,
    sortEvidence: { sortControlActive, ascendingPairRatio, sampledPrices: priceSequence.slice(0, 30), urlSortState },
    candidates,
    viewport: { width: window.innerWidth, height: window.innerHeight, scrollY: window.scrollY, documentHeight: document.documentElement.scrollHeight },
    blockState: {
      blocked: Boolean(blockingTerm || loginPage || appJump),
      reason: blockingTerm || (loginPage ? '登录或验证页面' : appJump ? '页面要求跳转APP' : ''),
    },
  };
}

function openSearchCandidate(probeId) {
  const element = document.querySelector(`[data-xunpin-gate0-id="${String(probeId || '').replace(/"/g, '\\"')}"]`);
  if (!element) return { clicked: false, reason: '候选卡片已重绘，请返回搜索页重新检查候选' };
  element.scrollIntoView({ block: 'center', behavior: 'auto' });
  const clickable = element.closest('a[href], button, [role="button"]')
    || element.querySelector('a[href], button, [role="button"]') || element;
  const beforeUrl = location.href;
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    clickable.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  }
  return { clicked: true, beforeUrl, tagName: clickable.tagName.toLowerCase(), probeId };
}

function pageStateInspection() {
  const clean = (value, limit = 160) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 3 && rect.height > 3 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const rectOf = (element) => {
    const rect = element.getBoundingClientRect();
    return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
  };
  const nodes = [...document.querySelectorAll('button, a, [role="button"], div, span')]
    .filter(visible)
    .map((element) => ({ element, text: clean(element.innerText || element.textContent, 80) }))
    .filter((item) => item.text && item.text.length <= 80);
  const productActions = nodes.filter((item) =>
    /(发起拼单|单独购买|立即购买|去拼单)/.test(item.text) && !/(在App打开|打开拼多多)/i.test(item.text));
  const appOpenActions = nodes.filter((item) => /(在App打开|打开拼多多)/i.test(item.text));
  const utilityActions = ['收藏', '客服', '更多'].filter((name) =>
    nodes.some((item) => item.text === name || (item.text.length <= 12 && item.text.includes(name))));
  const largeMedia = [...document.querySelectorAll('img, video')].filter(visible).map((element) => ({
    element,
    rect: element.getBoundingClientRect(),
    srcSummary: clean(element.currentSrc || element.src || '', 220).split('?')[0],
  })).filter((item) => item.rect.width >= window.innerWidth * 0.55 && item.rect.height >= window.innerHeight * 0.38)
    .sort((left, right) => (right.rect.width * right.rect.height) - (left.rect.width * left.rect.height));
  const overlayLayers = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], section, aside, div')]
    .filter(visible).filter((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return (style.position === 'fixed' || element.getAttribute('aria-modal') === 'true')
        && rect.width >= window.innerWidth * 0.75 && rect.height >= window.innerHeight * 0.65;
    }).slice(0, 8);
  const sortVisible = nodes.some((item) => /^价格(?:升序|降序)?$/.test(item.text.replace(/\s/g, '')));
  const searchGridVisible = sortVisible && [...document.querySelectorAll('img')].filter(visible).length >= 4;
  return {
    pageUrl: location.href,
    pageTitle: document.title,
    collectedAt: new Date().toISOString(),
    searchGridVisible,
    sortVisible,
    productActionTexts: [...new Set(productActions.map((item) => item.text))].slice(0, 12),
    appOpenActionTexts: [...new Set(appOpenActions.map((item) => item.text))].slice(0, 8),
    utilityActions,
    largeMedia: largeMedia.slice(0, 5).map((item) => ({ rect: rectOf(item.element), srcSummary: item.srcSummary })),
    overlayLayers: overlayLayers.map((element) => ({
      tag: element.tagName, className: clean(element.className, 120), role: element.getAttribute('role') || '', rect: rectOf(element),
    })),
  };
}

function clickPriceSort() {
  const clean = (value) => String(value || '').replace(/\s+/g, '').trim();
  const visible = (element) => {
    const rect = element?.getBoundingClientRect?.();
    return rect && rect.width > 3 && rect.height > 3 && getComputedStyle(element).visibility !== 'hidden';
  };
  const candidates = [...document.querySelectorAll('button, a, [role="button"], div, span')]
    .filter((element) => visible(element) && /^价格(?:升序|降序)?$/.test(clean(element.innerText || element.textContent)))
    .map((element) => element.closest('button, a, [role="button"]') || element)
    .filter((element, index, all) => all.indexOf(element) === index)
    .sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return (leftRect.width * leftRect.height) - (rightRect.width * rightRect.height);
    });
  const target = candidates[0];
  if (!target) return { clicked: false, reason: '未找到可点击的价格排序控件' };
  const before = {
    text: clean(target.innerText || target.textContent),
    className: String(target.className || ''),
    ariaPressed: target.getAttribute('aria-pressed'),
    ariaSelected: target.getAttribute('aria-selected'),
  };
  target.click();
  return { clicked: true, before };
}

function scrollPage(screens) {
  const SCREENS = Math.max(0.5, Number(screens || 1));
  const before = { scrollY: window.scrollY, documentHeight: document.documentElement.scrollHeight };
  window.scrollBy({ top: Math.round(window.innerHeight * SCREENS), behavior: 'smooth' });
  return { before, requestedScreens: SCREENS };
}

function inspectSkuPanel(targetSku) {
  const TARGET_SKUS = (Array.isArray(targetSku) ? targetSku : [targetSku]).map((item) => String(item || '').trim()).filter(Boolean);
  const clean = (value, limit = 1000) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const normalize = (value) => clean(value, 200).toLowerCase().replace(/[\s·•_\-—:：/\\|()[\]【】（）]/g, '');
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 3 && rect.height > 3 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const rectOf = (element) => {
    const rect = element.getBoundingClientRect();
    return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
  };
  const modalSelectors = '[role="dialog"], [aria-modal="true"], dialog, [class*="modal" i], [class*="popup" i], [class*="drawer" i], [class*="sheet" i]';
  const semanticPattern = /(选择规格|请选择|已选|规格|款式|型号|版本)/;
  const possiblePanels = [...document.querySelectorAll(modalSelectors)]
    .filter(visible)
    .filter((element) => semanticPattern.test(clean(element.innerText || element.textContent, 1200)));
  for (const element of [...document.querySelectorAll('section, aside, div')].filter(visible).slice(0, 1500)) {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    const text = clean(element.innerText || element.textContent, 1200);
    if ((style.position === 'fixed' || style.position === 'sticky')
      && rect.width >= Math.min(260, window.innerWidth * 0.6) && rect.height >= 120
      && semanticPattern.test(text)) possiblePanels.push(element);
  }
  const panels = [...new Set(possiblePanels)].sort((left, right) => {
    const a = left.getBoundingClientRect();
    const b = right.getBoundingClientRect();
    return (a.width * a.height) - (b.width * b.height);
  });
  const panel = panels[0] || null;
  if (!panel) {
    return {
      panel: null,
      optionEntries: [],
      evidence: {
        panelOpen: false,
        panelFingerprint: null,
        skuGroups: [],
        skuOptions: [],
        singleSkuConfirmed: false,
        structureReliable: false,
        unresolvedReason: '规格选择面板未打开或边界无法确认',
      },
    };
  }
  const selectedEvidence = (element, optionText, selectedSummary) => {
    const evidence = [];
    for (const node of [element]) {
      if (node.getAttribute?.('aria-selected') === 'true') evidence.push('aria-selected=true');
      if (node.getAttribute?.('data-selected') === 'true') evidence.push('data-selected=true');
      if (node.checked === true) evidence.push('checked=true');
      if (/(^|[-_\s])(selected|active|checked|current)([-_\s]|$)/i.test(String(node.className || ''))) evidence.push('selected-class');
      const style = getComputedStyle(node);
      const colors = [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor];
      if (colors.some((color) => {
        const rgb = String(color).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
        return rgb && Number(rgb[1]) >= 180 && Number(rgb[1]) > Number(rgb[2]) * 1.35 && Number(rgb[1]) > Number(rgb[3]) * 1.35;
      })) evidence.push('red-border');
    }
    return [...new Set(evidence)];
  };
  const disabled = (element) => [element].some((node) => node && (
    node.disabled === true
    || node.getAttribute?.('aria-disabled') === 'true'
    || /(^|[-_\s])(disabled|soldout|unavailable|disable)([-_\s]|$)/i.test(String(node.className || ''))
    || /(已售罄|无库存|缺货|售罄)/.test(clean(node.innerText || node.textContent, 80))
  ));
  const ignoredOption = /^(立即购买|单独购买|发起拼单|去拼单|购买|确认|确定|取消|关闭|客服|评价|分享|收藏|在App打开|打开拼多多)$/;
  const selectedSummary = [...panel.querySelectorAll('div, span, p')].filter(visible)
    .map((element) => clean(element.innerText || element.textContent, 300))
    .find((text) => /^已选[：:]/.test(text)) || '';
  const panelConfirmNodes = [...panel.querySelectorAll('button, [role="button"], div')]
    .filter(visible)
    .map((element) => ({
      element,
      text: clean(element.innerText || element.textContent, 30),
      disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
    }))
    .filter((item) => /^(确定|确认)$/.test(item.text));
  const panelConfirmAvailable = panelConfirmNodes.some((item) => !item.disabled);
  const splitOptionText = (rawText) => {
    const stockPattern = /马上卖完|即将售罄|库存紧张|仅剩\s*\d+\s*件|最后\s*\d+\s*件/g;
    const stockLabels = rawText.match(stockPattern) || [];
    const text = clean(rawText.replace(stockPattern, ' '), 100);
    return { text, stockLabel: stockLabels.join('；'), stockStatus: stockLabels.length ? 'IN_STOCK_LOW' : '' };
  };
  const optionSelector = '[data-sku-id], [data-spec-id], [data-vid], [class*="sku-item" i], [class*="spec-item" i], button, [role="button"], label, li';
  const rawOptions = [...panel.querySelectorAll(optionSelector)]
    .filter(visible)
    .filter((element) => !element.closest('[aria-hidden="true"], [role="presentation"], [data-decoration]')
      && getComputedStyle(element).pointerEvents !== 'none')
    .map((element) => ({ element, rawText: clean(element.innerText || element.textContent, 100) }))
    .filter((item) => item.rawText && item.rawText.length <= 80 && !ignoredOption.test(item.rawText))
    .filter((item) => !/^(请选择|已选|规格|款式|型号|版本|数量|价格)$/.test(item.rawText))
    .map((item) => ({ ...item, ...splitOptionText(item.rawText) }))
    .filter((item) => item.text)
    .sort((left, right) => {
      const a = left.element.getBoundingClientRect();
      const b = right.element.getBoundingClientRect();
      return (a.width * a.height) - (b.width * b.height);
    });
  const optionEntries = [];
  for (const item of rawOptions) {
    const key = normalize(item.text);
    // 仅合并同一 DOM 控件的嵌套镜像；不同栏同名规格必须分别保留。
    if (!key || optionEntries.some((other) => normalize(other.text) === key
      && (other.element.contains(item.element) || item.element.contains(other.element)))) continue;
    const evidence = selectedEvidence(item.element, item.text, selectedSummary);
    optionEntries.push({ ...item, selected: evidence.length > 0, selectedEvidence: evidence, disabled: disabled(item.element) });
  }
  const semanticHeadings = [...panel.querySelectorAll('h1, h2, h3, h4, dt, legend, div, span, p')]
    .filter(visible)
    .map((element) => ({ element, text: clean(element.innerText || element.textContent, 20), rect: element.getBoundingClientRect() }))
    .filter((item) => /^(款式|型号|版本|规格|颜色|尺寸)$/.test(item.text))
    .filter((item, index, all) => all.findIndex((other) => other.text === item.text && Math.abs(other.rect.top - item.rect.top) < 4) === index)
    .sort((left, right) => left.rect.top - right.rect.top);
  const explicitGroups = [...panel.querySelectorAll('[data-sku-group], [data-spec-group], [class*="sku-group" i], [class*="spec-group" i]')]
    .filter(visible)
    .filter((group) => optionEntries.some((item) => group.contains(item.element)))
    .filter((group, index, all) => !all.some((other, otherIndex) => otherIndex !== index && group.contains(other)
      && optionEntries.some((item) => other.contains(item.element))));
  let groups = semanticHeadings.map((heading, index) => {
    const nextTop = semanticHeadings[index + 1]?.rect.top ?? Number.POSITIVE_INFINITY;
    const options = optionEntries.filter((item) => {
      const rect = item.element.getBoundingClientRect();
      const center = rect.top + rect.height / 2;
      return center > heading.rect.bottom && center < nextTop;
    });
    for (const option of options) { option.groupName = heading.text; option.groupIndex = index; }
    return {
      groupName: heading.text,
      options: options.map((item) => ({
        text: item.text, rawText: item.rawText, stockLabel: item.stockLabel, stockStatus: item.stockStatus,
        selected: item.selected, selectedEvidence: item.selectedEvidence, disabled: item.disabled, soldOut: item.disabled,
      })),
    };
  });
  if (!groups.length) groups = (explicitGroups.length ? explicitGroups : [panel]).map((group, index) => {
    const options = optionEntries.filter((item) => group.contains(item.element));
    const heading = [...group.querySelectorAll('h1, h2, h3, h4, dt, legend, [class*="title" i], [class*="label" i]')]
      .filter(visible).map((element) => clean(element.innerText || element.textContent, 60))
      .find((text) => text && !options.some((option) => normalize(option.text) === normalize(text))) || '';
    for (const option of options) { option.groupName = heading || `规格组${index + 1}`; option.groupIndex = index; }
    return {
      groupName: heading || `规格组${index + 1}`,
      options: options.map((item) => ({
        text: item.text, rawText: item.rawText, stockLabel: item.stockLabel, stockStatus: item.stockStatus,
        selected: item.selected, selectedEvidence: item.selectedEvidence, disabled: item.disabled, soldOut: item.disabled,
      })),
    };
  });
  // 在栏内去重并剔除不可选项，不把缺货或装饰项计为多规格。
  groups.forEach((group, groupIndex) => {
    const seen = new Set();
    group.options.sort((a, b) => Number(b.selected) - Number(a.selected));
    group.options = group.options.filter((option) => {
      const key = normalize(option.text);
      if (option.disabled || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    group.groupIndex = groupIndex;
  });
  const loading = panel.getAttribute('aria-busy') === 'true'
    || [...panel.querySelectorAll('[aria-busy="true"], [class*="loading" i]')].some(visible);
  const structureReliable = !loading && groups.length > 0 && groups.every((group) => group.options.length > 0)
    && optionEntries.filter((item) => !item.disabled).every((item) => groups.some((group) => group.options.some((option) => option.text === item.text)));
  const versionGroupNames = groups.filter((group) => /型号|版本|规格/.test(group.groupName)).map((group) => group.groupName);
  const versionOptions = optionEntries.filter((item) => versionGroupNames.includes(item.groupName));
  const targetSearchSpace = groups.length > 1 ? versionOptions : optionEntries;
  const target = optionEntries.length === 1 && structureReliable
    ? optionEntries[0]
    : targetSearchSpace.find((item) => TARGET_SKUS.some((name) => normalize(item.text) === normalize(name)))
      || targetSearchSpace.find((item) => TARGET_SKUS.some((name) => normalize(item.text).includes(normalize(name)))) || null;
  return {
    panel,
    optionEntries,
    target,
    evidence: {
      panelOpen: true,
      panelFingerprint: {
        tag: panel.tagName,
        className: clean(panel.className, 120),
        role: panel.getAttribute('role') || '',
        ariaModal: panel.getAttribute('aria-modal') || '',
        rect: rectOf(panel),
        textSummary: clean(panel.innerText || panel.textContent, 240),
      },
      skuGroups: groups,
      skuOptions: optionEntries.map((item) => ({
        groupIndex: item.groupIndex, groupName: item.groupName || '', text: item.text, rawText: item.rawText, stockLabel: item.stockLabel,
        stockStatus: item.stockStatus, selected: item.selected, selectedEvidence: item.selectedEvidence,
        disabled: item.disabled, soldOut: item.disabled,
      })),
      selectedSummary,
      panelConfirmAvailable,
      versionGroupNames,
      singleSkuConfirmed: structureReliable && groups.every((group) => group.options.length === 1),
      loading,
      structureReliable,
      unresolvedReason: structureReliable ? '' : '规格组或组合关系无法可靠解析，需要人工审核',
    },
  };
}

function detailInspection(identity, inspectPanel) {
  const IDENTITY = identity || {};
  const TARGET_SKU = IDENTITY.targetSku || '';
  const TARGET_SKUS = [TARGET_SKU, ...(IDENTITY.skuAliases || [])].filter(Boolean);
  const clean = (value, limit = 1000) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 3 && rect.height > 3 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const panelSnapshot = inspectPanel(TARGET_SKUS);
  const skuNodes = panelSnapshot.optionEntries;
  const targetSkuNode = panelSnapshot.target || null;
  const actionRoot = panelSnapshot.panel || document.createElement('div');
  const actionNodes = [...actionRoot.querySelectorAll('button, a, [role="button"], div')]
    .filter(visible)
    .map((element) => ({
      element,
      text: clean(element.innerText || element.textContent, 80),
      disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
    }))
    .filter((item) => /立即购买|单独购买|发起拼单|去拼单|购买/.test(item.text) && item.text.length <= 80)
    .slice(0, 20);
  const targetAreaNodes = [];
  if (targetSkuNode) {
    let current = targetSkuNode.element;
    for (let depth = 0; current && depth < 4; depth += 1, current = current.parentElement) targetAreaNodes.push(current);
  }
  for (const action of actionNodes.slice(0, 3)) {
    targetAreaNodes.push(action.element, action.element.parentElement, action.element.parentElement?.parentElement);
  }
  const targetContext = [...new Set(targetAreaNodes.filter(Boolean)
    .map((element) => clean(element.innerText || element.textContent, 2200)).filter(Boolean))].join(' | ').slice(0, 6000);
  const referenceRects = [targetSkuNode?.element, ...actionNodes.slice(0, 3).map((item) => item.element)]
    .filter(Boolean).map((element) => element.getBoundingClientRect());
  const priceNodes = [...document.querySelectorAll('[class*="price" i], [class*="coupon" i], [class*="discount" i], [data-price], span, div')]
    .filter(visible).filter((element) => /[¥￥]\s*[0-9]/.test(clean(element.innerText || element.textContent, 500)))
    .slice(0, 500);
  const localizedPriceCandidates = [];
  const seenPrices = new Set();
  for (const element of priceNodes) {
    const text = clean(element.innerText || element.textContent, 500);
    if (text.length > 500) continue;
    const rect = element.getBoundingClientRect();
    const distance = referenceRects.length
      ? Math.min(...referenceRects.map((reference) => Math.abs(rect.top - reference.top)))
      : Number.MAX_SAFE_INTEGER;
    const localized = distance <= 800 || targetContext.includes(text);
    if (!localized) continue;
    const regex = /[¥￥]\s*([0-9]{1,7}(?:\.[0-9]{1,2})?)/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const amount = Number(match[1]);
      const key = `${amount}`;
      if (!Number.isFinite(amount) || amount <= 0) continue;
      const candidate = {
        amountMinor: Math.round(amount * 100), raw: match[0], context: text, distance: Math.round(distance),
        preferred: (/(券后|到手价|优惠后|拼单价|页面价)/.test(text)
          || (panelSnapshot.panel?.contains(element) && !/(原价|划线价)/.test(text))) && !/(原价|划线价)/.test(text),
      };
      if (seenPrices.has(key)) {
        const existing = localizedPriceCandidates.find((item) => item.amountMinor === candidate.amountMinor);
        if (existing && candidate.preferred && !existing.preferred) Object.assign(existing, candidate);
        continue;
      }
      seenPrices.add(key);
      localizedPriceCandidates.push(candidate);
    }
  }
  const couponTerms = ['券', '优惠', '补贴', '到手价', '新客', '专享', '多多支付'];
  const couponSnippets = [...document.querySelectorAll('div, span, p, li')]
    .filter(visible)
    .filter((element) => {
      const rect = element.getBoundingClientRect();
      const distance = referenceRects.length
        ? Math.min(...referenceRects.map((reference) => Math.abs(rect.top - reference.top)))
        : Number.MAX_SAFE_INTEGER;
      return distance <= 800;
    })
    .map((element) => clean(element.innerText || element.textContent, 240))
    .filter((text) => text.length > 0 && text.length <= 240 && couponTerms.some((term) => text.includes(term)))
    .filter((text, index, all) => all.indexOf(text) === index)
    .slice(0, 40);
  const pageText = clean(document.body?.innerText, 8000);
  const promotionEvidence = [...new Set((clean(panelSnapshot.panel?.innerText || panelSnapshot.panel?.textContent, 1600)
    .match(/\d+\s*件\s*\d+(?:\.\d+)?\s*折/g) || []))];
  const strongExclusionTerms = ['定金', '补款', '尾款', '预售', '预价', '空盒', '配件', '补件', '赠品'];
  const localizedExclusionSignals = strongExclusionTerms.filter((term) => targetContext.includes(term));
  if (/(瑕疵款|残次品)/.test(targetSkuNode?.rawText || targetSkuNode?.text || '')) {
    localizedExclusionSignals.push('目标SKU明确为瑕疵款/残次品');
  }
  const sellerConditionWarning = (panelSnapshot.evidence.skuGroups || [])
    .filter((group) => !/型号|版本|规格/.test(group.groupName))
    .flatMap((group) => group.options || [])
    .map((item) => item.text)
    .find((text) => /(漆面瑕疵无售后|开箱视频|售后)/.test(text)) || '';
  const deliveryEvidence = ['预计发货', '发货时间', '现货', '预售', '预定']
    .filter((term) => targetContext.includes(term));
  const primaryImageUrls = [...document.querySelectorAll('img')].filter(visible).filter((image) => {
    const rect = image.getBoundingClientRect();
    return rect.width >= 100 && rect.height >= 100;
  }).slice(0, 12).map((image) => image.currentSrc || image.src || '').filter(Boolean);
  const blockingTerm = ['安全验证', '请完成验证', '访问过于频繁', '验证码', '账号存在风险']
    .find((term) => pageText.includes(term));
  const rect = targetSkuNode?.element.getBoundingClientRect();
  return {
    platform: 'PINDUODUO',
    pageType: /goods/i.test(location.href) ? 'DETAIL' : 'UNKNOWN',
    pageUrl: location.href,
    pageTitle: document.title,
    productTitle: clean(document.querySelector('[data-product-title], h1, [class*="goods-name" i], [class*="goods-title" i]')?.textContent || document.title, 500),
    selectedPanelText: clean(panelSnapshot.panel?.innerText, 6000),
    pageText,
    targetSku: TARGET_SKU,
    targetSkuFound: Boolean(targetSkuNode),
    targetSkuSelected: Boolean(targetSkuNode && (targetSkuNode.selected || (panelSnapshot.evidence.singleSkuConfirmed && !targetSkuNode.disabled))),
    targetSkuAvailable: Boolean(targetSkuNode && !targetSkuNode.disabled),
    targetSkuText: targetSkuNode?.text || '',
    targetSkuRect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null,
    skuOptions: panelSnapshot.evidence.skuOptions,
    skuGroups: panelSnapshot.evidence.skuGroups,
    skuPanelEvidence: panelSnapshot.evidence,
    informationalOnly: { primaryImageUrls, referenceImageProvided: Boolean(IDENTITY.hasReferenceImage) },
    targetContext,
    localizedPriceCandidates,
    couponSnippets,
    promotionEvidence,
    sellerConditionWarning,
    localizedExclusionSignals,
    deliveryEvidence,
    actionTexts: actionNodes.map((item) => item.text),
    purchaseActionAvailable: actionNodes.some((item) => !item.disabled),
    panelConfirmAvailable: Boolean(panelSnapshot.evidence.panelConfirmAvailable),
    blockState: {
      blocked: Boolean(blockingTerm || /login|passport|verify|captcha/i.test(location.href)),
      reason: blockingTerm || (/login|passport|verify|captcha/i.test(location.href) ? '登录或验证页面' : ''),
    },
  };
}

function openSkuSelector(inspectPanel) {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const visible = (element) => {
    const rect = element?.getBoundingClientRect?.();
    return rect && rect.width > 3 && rect.height > 3 && getComputedStyle(element).visibility !== 'hidden';
  };
  const existing = inspectPanel('');
  if (existing.evidence.panelOpen) return { clicked: false, alreadyOpen: true, skuPanelEvidence: existing.evidence };
  const actions = [...document.querySelectorAll('button, [role="button"], div')]
    .filter(visible)
    .map((element) => ({ element, text: clean(element.innerText || element.textContent) }))
    .filter((item) => item.text.length <= 50 && /(选择规格|立即购买|单独购买|发起拼单|去拼单)/.test(item.text))
    .filter((item) => !/(在App打开|打开拼多多)/i.test(item.text))
    .sort((left, right) => left.text.length - right.text.length);
  const target = actions[0];
  if (!target) return { clicked: false, alreadyOpen: false, reason: '未找到规格选择或购买入口' };
  target.element.click();
  return { clicked: true, alreadyOpen: false, text: target.text };
}

function selectSku(targetSku, inspectPanel) {
  const TARGET_SKU = targetSku;
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const snapshot = inspectPanel(TARGET_SKU);
  if (!snapshot.evidence.panelOpen) return { clicked: false, reason: '规格面板未打开', skuPanelEvidence: snapshot.evidence };
  if (!snapshot.evidence.structureReliable) return { clicked: false, reason: snapshot.evidence.unresolvedReason, skuPanelEvidence: snapshot.evidence };
  const target = snapshot.target;
  if (!target) return { clicked: false, reason: '规格面板内未找到目标SKU控件', skuPanelEvidence: snapshot.evidence };
  if (target.disabled) return { clicked: false, reason: '目标SKU无库存或不可选', text: target.text, skuPanelEvidence: snapshot.evidence };
  if (target.selected) {
    return { clicked: false, alreadySelected: true, text: target.text, skuPanelEvidence: snapshot.evidence };
  }
  const clickable = target.element.closest('button, [role="button"], label, li, [data-sku-id]') || target.element;
  clickable.scrollIntoView({ block: 'center', behavior: 'auto' });
  clickable.click();
  return { clicked: true, text: target.text, skuPanelEvidence: snapshot.evidence };
}

function buildSearchInspectionScript(keyword) {
  return `(${searchInspection.toString()})(${JSON.stringify(keyword)})`;
}

function buildSearchDomFingerprintScript() {
  return `(${searchDomFingerprint.toString()})()`;
}

function buildClickPriceSortScript() {
  return `(${clickPriceSort.toString()})()`;
}

function buildScrollScript(screens) {
  return `(${scrollPage.toString()})(${JSON.stringify(screens)})`;
}

function buildOpenSearchCandidateScript(probeId) {
  return `(${openSearchCandidate.toString()})(${JSON.stringify(probeId)})`;
}

function buildPageStateInspectionScript() {
  return `(${pageStateInspection.toString()})()`;
}

function buildDetailInspectionScript(identity) {
  return `(() => { const inspectPanel = ${inspectSkuPanel.toString()}; return (${detailInspection.toString()})(${JSON.stringify(identity)}, inspectPanel); })()`;
}

function buildOpenSkuSelectorScript() {
  return `(() => { const inspectPanel = ${inspectSkuPanel.toString()}; return (${openSkuSelector.toString()})(inspectPanel); })()`;
}

function buildSelectSkuScript(targetSku) {
  return `(() => { const inspectPanel = ${inspectSkuPanel.toString()}; return (${selectSku.toString()})(${JSON.stringify(targetSku)}, inspectPanel); })()`;
}

function selectCombinationOption(choice, inspectPanel) {
  const snapshot = inspectPanel('');
  if (!snapshot.evidence.structureReliable) return { ok: false, reason: '规格尚未完整加载' };
  const entry = snapshot.optionEntries.find((item) => item.groupIndex === choice.groupIndex && item.text === choice.text && !item.disabled);
  if (!entry) return { ok: false, reason: '规格选项变化或无法选择' };
  if (!entry.selected) entry.element.click();
  return { ok: true, clicked: !entry.selected };
}

function buildSelectCombinationOptionScript(choice) {
  return `(() => { const inspectPanel = ${inspectSkuPanel.toString()}; return (${selectCombinationOption.toString()})(${JSON.stringify(choice)}, inspectPanel); })()`;
}

module.exports = {
  buildSelectCombinationOptionScript,
  buildClickPriceSortScript,
  buildDetailInspectionScript,
  buildOpenSearchCandidateScript,
  buildPageStateInspectionScript,
  buildOpenSkuSelectorScript,
  buildScrollScript,
  buildSearchInspectionScript,
  buildSearchDomFingerprintScript,
  buildSelectSkuScript,
};
