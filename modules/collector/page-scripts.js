'use strict';

function visualPicker(field) {
  const FIELD = field;
  return new Promise((resolve) => {
    const previous = document.querySelector('#xunpin-collector-picker-style');
    if (previous) previous.remove();
    const style = document.createElement('style');
    style.id = 'xunpin-collector-picker-style';
    style.textContent = `
      .xunpin-collector-hover { outline: 3px solid #ff6a3d !important; outline-offset: 2px !important; cursor: crosshair !important; }
      #xunpin-collector-tip { position: fixed; z-index: 2147483647; left: 18px; bottom: 18px; max-width: 420px;
        padding: 12px 16px; border-radius: 10px; background: #1f1f1d; color: #fff; font: 14px/1.5 system-ui;
        box-shadow: 0 8px 32px rgba(0,0,0,.4); pointer-events: none; }
    `;
    (document.head || document.documentElement).appendChild(style);
    const tip = document.createElement('div');
    tip.id = 'xunpin-collector-tip';
    tip.textContent = `正在点选${FIELD}：移动鼠标预览，单击确认，按 Esc 取消`;
    document.documentElement.appendChild(tip);
    let hovered = null;

    const cleanText = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    const stableValue = (value) => {
      const text = String(value || '');
      return text.length >= 2 && text.length <= 100 && !/[a-f0-9]{16,}/i.test(text);
    };
    const escapeCss = (value) => CSS.escape(String(value));
    const unique = (selector) => {
      try { return document.querySelectorAll(selector).length === 1; } catch (_) { return false; }
    };
    const selectorFor = (element) => {
      if (element.id && stableValue(element.id)) {
        const selector = `#${escapeCss(element.id)}`;
        if (unique(selector)) return selector;
      }
      for (const name of ['data-testid', 'data-sku-id', 'data-item-id', 'data-id', 'name', 'aria-label']) {
        const value = element.getAttribute(name);
        if (stableValue(value)) {
          const selector = `${element.tagName.toLowerCase()}[${name}="${escapeCss(value)}"]`;
          if (unique(selector)) return selector;
        }
      }
      const parts = [];
      let current = element;
      for (let depth = 0; current && current !== document.documentElement && depth < 7; depth += 1) {
        let part = current.tagName.toLowerCase();
        const classes = [...current.classList]
          .filter((name) => stableValue(name) && !/^(active|selected|hover|focus)$/i.test(name))
          .slice(0, 2);
        if (classes.length) part += classes.map((name) => `.${escapeCss(name)}`).join('');
        const parent = current.parentElement;
        if (parent) {
          const same = [...parent.children].filter((item) => item.tagName === current.tagName);
          if (same.length > 1) part += `:nth-of-type(${same.indexOf(current) + 1})`;
        }
        parts.unshift(part);
        const selector = parts.join(' > ');
        if (unique(selector)) return selector;
        current = parent;
      }
      return parts.join(' > ');
    };
    const describe = (element) => {
      const attributes = {};
      for (const name of ['data-testid', 'data-sku-id', 'data-item-id', 'data-id', 'name', 'aria-label', 'alt', 'title']) {
        const value = element.getAttribute?.(name);
        if (stableValue(value)) attributes[name] = value;
      }
      const context = element.closest('[data-sku-id], li, article, section, [role="listitem"], [role="option"]')
        || element.parentElement;
      const selectionNode = [element, element.parentElement, element.parentElement?.parentElement]
        .find((node) => node && (
          node.getAttribute?.('aria-selected') === 'true'
          || node.getAttribute?.('data-selected') === 'true'
          || node.checked === true
          || /(^|[-_\s])(selected|active|checked|current)([-_\s]|$)/i.test(String(node.className || ''))
        ));
      return {
        field: FIELD,
        selector: selectorFor(element),
        tagName: element.tagName.toLowerCase(),
        text: cleanText(element.innerText || element.textContent || element.getAttribute?.('alt')),
        attributes,
        imageUrl: element.currentSrc || element.src || '',
        contextText: cleanText(context?.innerText || context?.textContent),
        selectionActive: Boolean(selectionNode),
        selectionEvidence: selectionNode
          ? cleanText(`${selectionNode.getAttribute?.('aria-selected') || ''} ${selectionNode.getAttribute?.('data-selected') || ''} ${selectionNode.className || ''}`)
          : '',
        pageUrl: location.href,
        pageTitle: document.title,
      };
    };
    const cleanup = () => {
      hovered?.classList.remove('xunpin-collector-hover');
      style.remove();
      tip.remove();
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
    };
    const onMove = (event) => {
      if (hovered === event.target) return;
      hovered?.classList.remove('xunpin-collector-hover');
      hovered = event.target;
      hovered?.classList.add('xunpin-collector-hover');
    };
    const onClick = (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const result = describe(event.target);
      cleanup();
      resolve({ ok: true, descriptor: result });
    };
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      cleanup();
      resolve({ ok: false, cancelled: true });
    };
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
  });
}

function extractionRunner(rule) {
  const RULE = rule;
  const cleanText = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
  const resolveDescriptor = (descriptor) => {
    if (!descriptor) return null;
    try {
      const direct = document.querySelector(descriptor.selector);
      if (direct) return direct;
    } catch (_) {
      // 继续使用语义回退。
    }
    const candidates = [...document.querySelectorAll(descriptor.tagName || '*')].slice(0, 5000);
    const attrEntries = Object.entries(descriptor.attributes || {});
    const byAttribute = candidates.find((element) => attrEntries.length
      && attrEntries.every(([name, value]) => element.getAttribute(name) === value));
    if (byAttribute) return byAttribute;
    const wanted = cleanText(descriptor.text).slice(0, 180);
    if (!wanted) return null;
    return candidates.find((element) => cleanText(element.innerText || element.textContent || element.getAttribute?.('alt')).includes(wanted)) || null;
  };
  const describeField = (descriptor) => {
    const element = resolveDescriptor(descriptor);
    if (!element) return { found: false, text: '', selector: descriptor?.selector || '' };
    const selectionNode = [element, element.parentElement, element.parentElement?.parentElement]
      .find((node) => node && (
        node.getAttribute?.('aria-selected') === 'true'
        || node.getAttribute?.('data-selected') === 'true'
        || node.checked === true
        || /(^|[-_\s])(selected|active|checked|current)([-_\s]|$)/i.test(String(node.className || ''))
      ));
    return {
      found: true,
      text: cleanText(element.innerText || element.textContent || element.getAttribute?.('alt')),
      selector: descriptor.selector,
      imageUrl: element.currentSrc || element.src || '',
      selectionActive: Boolean(selectionNode),
      selectionEvidence: selectionNode
        ? cleanText(`${selectionNode.getAttribute?.('aria-selected') || ''} ${selectionNode.getAttribute?.('data-selected') || ''} ${selectionNode.className || ''}`)
        : '',
    };
  };
  const parsePrices = (text, source, context) => {
    const results = [];
    const regex = /(?:¥|￥|RMB|CNY)?\s*([0-9]{1,7}(?:\.[0-9]{1,2})?)/gi;
    let match;
    while ((match = regex.exec(String(text || ''))) !== null) {
      const amount = Number(match[1]);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) continue;
      results.push({
        amountCents: Math.round(amount * 100),
        raw: match[0].trim(),
        source,
        context: cleanText(context),
      });
    }
    return results;
  };

  const fields = {
    productName: describeField(RULE.descriptors?.productName),
    sku: describeField(RULE.descriptors?.sku),
    image: describeField(RULE.descriptors?.image),
    price: describeField(RULE.descriptors?.price),
  };
  const priceElement = resolveDescriptor(RULE.descriptors?.price);
  const priceCandidates = [];
  if (priceElement) {
    priceCandidates.push(...parsePrices(
      priceElement.innerText || priceElement.textContent,
      'selected',
      priceElement.parentElement?.innerText || priceElement.textContent,
    ));
    let current = priceElement.parentElement;
    for (let depth = 0; current && depth < 3; depth += 1) {
      priceCandidates.push(...parsePrices(current.innerText || current.textContent, `nearby-${depth + 1}`, current.innerText));
      current = current.parentElement;
    }
  }
  const deduped = [];
  const seen = new Set();
  for (const item of priceCandidates) {
    const key = `${item.amountCents}|${item.source}|${item.context.slice(0, 120)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  const bodyText = cleanText(document.body?.innerText).slice(0, 5000);
  const verificationTerms = ['安全验证', '请完成验证', '访问过于频繁', '验证码', '账号存在风险'];
  const essentialMissing = !fields.productName.found || !fields.sku.found || !fields.price.found;
  const verificationRequired = essentialMissing && (
    verificationTerms.some((term) => bodyText.includes(term))
      || /login|passport|verify|captcha/i.test(location.href)
  );
  return {
    pageUrl: location.href,
    pageTitle: document.title,
    collectedAt: new Date().toISOString(),
    fields,
    priceCandidates: deduped,
    verificationRequired,
  };
}

function buildPickerScript(field) {
  return `(${visualPicker.toString()})(${JSON.stringify(field)})`;
}

function buildExtractionScript(rule) {
  return `(${extractionRunner.toString()})(${JSON.stringify(rule)})`;
}

module.exports = { buildExtractionScript, buildPickerScript };
