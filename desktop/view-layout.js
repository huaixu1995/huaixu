'use strict';

const DEFAULT_TOOLBAR_HEIGHT = 48;

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function calculateViewLayout(width, height, options = {}) {
  const toolbarHeight = Number(options.toolbarHeight || DEFAULT_TOOLBAR_HEIGHT);
  const collectorOpen = Boolean(options.collectorOpen);
  const marketOpen = Boolean(options.marketOpen);
  const menuWidth = clamp(Number(options.menuWidth || 248), 190, 280);
  const bodyHeight = Math.max(200, height - toolbarHeight);
  const effectiveMenuWidth = width <= 1100 ? Math.min(menuWidth, 220) : menuWidth;
  const mainWidth = Math.max(320, width - effectiveMenuWidth);

  return {
    toolbar: { x: 0, y: 0, width, height: toolbarHeight },
    market: {
      x: effectiveMenuWidth,
      y: toolbarHeight,
      width: mainWidth,
      height: bodyHeight,
      visible: marketOpen,
    },
    research: { x: 0, y: toolbarHeight, width, height: bodyHeight },
    collector: {
      x: effectiveMenuWidth,
      y: toolbarHeight,
      width: mainWidth,
      height: bodyHeight,
      visible: collectorOpen,
    },
    menu: {
      x: 0,
      y: toolbarHeight,
      width: effectiveMenuWidth,
      height: bodyHeight,
    },
  };
}

function nextZoomScale(current, direction, options = {}) {
  const minimum = Number(options.minimum ?? 0.5);
  const maximum = Number(options.maximum ?? 2);
  const step = Number(options.step ?? 0.1);
  if (direction === 'reset') return 1;
  const delta = direction === 'in' ? step : -step;
  return Number(clamp(Number(current) + delta, minimum, maximum).toFixed(2));
}

module.exports = { calculateViewLayout, nextZoomScale };
