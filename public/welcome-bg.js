'use strict';

/*
 * Backdrop of the welcome screen: small squares drift down like snow, and the pixel grid behind them lights up
 * where they pass. Drawn on one canvas and only while that canvas is on screen.
 */
(() => {
  const canvas = document.getElementById('welcome-bg');
  const ctx = canvas && canvas.getContext('2d');
  if (!ctx) return;

  const PITCH = 22; // distance between grid squares
  const CELL = 5; // size of a grid square
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  const pointer = { x: -1e4, y: -1e4 };
  let width = 0;
  let height = 0;
  let cols = 0;
  let cells = [];
  let flakes = [];
  let colors = { ink: '#eceae4', accent: '#d97757', strength: 1 };
  let frame = 0;
  let last = 0;
  let clock = 0;

  /** Quiet behind the greeting and the input, stronger towards the edges */
  function visibility(x, y) {
    const d = Math.hypot((x - width / 2) / (width * 0.5), (y - height / 2) / (height * 0.5));
    const t = Math.min(1, Math.max(0, (d - 0.35) / 0.65));
    return 0.16 + 0.84 * t * t * (3 - 2 * t);
  }

  function newFlake(anywhere) {
    const depth = Math.random(); // near ones are larger, faster and brighter
    return {
      x: Math.random() * width,
      y: anywhere ? Math.random() * height : -8,
      size: 1.6 + depth * 2,
      speed: 12 + depth * 20,
      sway: 5 + Math.random() * 9,
      phase: Math.random() * Math.PI * 2,
      alpha: 0.2 + depth * 0.35,
      accent: Math.random() < 0.16,
      push: 0,
    };
  }

  function readColors() {
    const css = getComputedStyle(document.documentElement);
    colors = {
      ink: css.getPropertyValue('--text').trim(),
      accent: css.getPropertyValue('--claude').trim(),
      strength: document.documentElement.getAttribute('data-theme') === 'light' ? 0.8 : 1,
    };
  }

  function resize() {
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    width = box.width;
    height = box.height;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    cols = Math.ceil(width / PITCH);
    const rows = Math.ceil(height / PITCH);
    cells = Array.from({ length: cols * rows }, (_, i) => {
      const x = (i % cols) * PITCH + (PITCH - CELL) / 2;
      const y = Math.floor(i / cols) * PITCH + (PITCH - CELL) / 2;
      return { x, y, seen: visibility(x, y), phase: Math.random() * Math.PI * 2, rate: 0.25 + Math.random() * 0.5, glow: 0, accent: false };
    });
    const wanted = Math.min(70, Math.round((width * height) / 15000));
    flakes = Array.from({ length: wanted }, () => newFlake(true));
    draw(0);
  }

  function draw(dt) {
    clock += dt;
    ctx.clearRect(0, 0, width, height);

    for (const f of flakes) {
      f.y += f.speed * dt;
      const dx = f.x + f.push - pointer.x;
      const near = Math.max(0, 1 - Math.hypot(dx, f.y - pointer.y) / 110);
      f.push += ((dx < 0 ? -1 : 1) * near * 34 - f.push) * Math.min(1, dt * 3);
      if (f.y > height + 8) Object.assign(f, newFlake(false));
      const x = f.x + f.push + Math.sin(clock * 0.6 + f.phase) * f.sway;
      const cell = cells[Math.floor(f.y / PITCH) * cols + Math.floor(x / PITCH)];
      if (cell && x >= 0 && x < width && f.y >= 0) {
        cell.glow = Math.min(1, cell.glow + dt * 2.2);
        cell.accent = f.accent;
      }
      ctx.globalAlpha = f.alpha * visibility(x, f.y) * colors.strength;
      ctx.fillStyle = f.accent ? colors.accent : colors.ink;
      ctx.fillRect(x - f.size / 2, f.y - f.size / 2, f.size, f.size);
    }

    for (const c of cells) {
      c.glow *= Math.exp(-dt * 0.9);
      const twinkle = Math.max(0, Math.sin(clock * c.rate + c.phase) - 0.55) * 0.13;
      const alpha = (0.025 + twinkle + c.glow * 0.3) * c.seen * colors.strength;
      if (alpha < 0.006) continue;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = c.accent && c.glow > 0.03 ? colors.accent : colors.ink;
      ctx.fillRect(c.x, c.y, CELL, CELL);
    }
    ctx.globalAlpha = 1;
  }

  function tick(now) {
    // After a busy moment the snow continues from where it was instead of jumping ahead
    draw(Math.min(0.034, (now - last) / 1000));
    last = now;
    frame = requestAnimationFrame(tick);
  }

  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
  }

  let visible = false;
  function update() {
    stop();
    if (!visible || document.hidden || !cells.length) return;
    if (still.matches) { draw(0); return; }
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }

  readColors();
  new ResizeObserver(() => { resize(); update(); }).observe(canvas);
  new IntersectionObserver((entries) => { visible = entries[entries.length - 1].isIntersecting; update(); }).observe(canvas);
  new MutationObserver(() => { readColors(); draw(0); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  document.addEventListener('visibilitychange', update);
  still.addEventListener('change', update);
  window.addEventListener('pointermove', (e) => {
    if (!frame) return;
    const box = canvas.getBoundingClientRect();
    pointer.x = e.clientX - box.left;
    pointer.y = e.clientY - box.top;
  }, { passive: true });
})();
