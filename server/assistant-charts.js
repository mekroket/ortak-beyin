'use strict';

/**
 * Charts for the assistant as standalone SVG pictures (light background, readable in print and by
 * people with colour blindness). One y axis, at most eight series, colours in a fixed order.
 */

const { toNumber, isNumericColumn, columnNames, quantile, applyFilters, StatsError } = require('./statistics');

const W = 860;
const COLORS = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
const INK = '#1a1a19';
const MUTED = '#6b6a64';
const GRID = '#e8e7e2';
const FONT = 'font-family="-apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const fmt = (v) => (v === null || Number.isNaN(v) ? '–' : Math.abs(v) >= 1e6 ? new Intl.NumberFormat('tr-TR', { notation: 'compact', maximumFractionDigits: 1 }).format(v) : new Intl.NumberFormat('tr-TR', { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 }).format(v));
const text = (x, y, s, { size = 12, fill = MUTED, anchor = 'start', weight = 400, extra = '' } = {}) => `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}" fill="${fill}" text-anchor="${anchor}" font-weight="${weight}" ${extra}>${esc(s)}</text>`;
const natural = (a, b) => String(a).localeCompare(String(b), 'tr', { numeric: true });
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

function niceTicks(min, max, count = 5) {
  if (min === max) { max += Math.abs(max) || 1; if (min > 0) min = 0; }
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw * 0.999);
  const ticks = [];
  for (let v = Math.floor(min / step + 1e-9) * step; v < max + step * 0.999; v += step) ticks.push(Number(v.toPrecision(12)));
  return ticks;
}

/** A bar with a rounded end away from the baseline */
function barPath(x, y, w, h, up = true) {
  const r = Math.min(4, w / 2, h);
  return up
    ? `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
    : `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`;
}
function barPathRight(x, y, w, h) {
  const r = Math.min(4, h / 2, w);
  return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
}

function frame({ title, subtitle, names = [], height, body, xTitle = '', yTitle = '', left = 64, bottom = 56 }) {
  let legend = '';
  const top = 34 + (subtitle ? 20 : 0);
  if (names.length > 1) {
    let x = left;
    let y = top + 14;
    for (const [i, n] of names.entries()) {
      const label = cut(n, 24);
      const w = 26 + label.length * 7;
      if (x + w > W - 20) { x = left; y += 18; }
      legend += `<rect x="${x}" y="${y - 9}" width="10" height="10" rx="2" fill="${COLORS[i]}"/>${text(x + 15, y, label, { fill: INK })}`;
      x += w;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${height}" width="${W}" height="${height}" role="img" aria-label="${esc(title)}" ${FONT}><rect width="${W}" height="${height}" fill="#ffffff"/>${text(20, 30, cut(title, 90), { size: 17, fill: INK, weight: 600 })}${subtitle ? text(20, 50, subtitle, { size: 12 }) : ''}${legend}${body}${xTitle ? text((left + W - 24) / 2, height - 12, cut(xTitle, 80), { anchor: 'middle' }) : ''}${yTitle ? text(16, (height - bottom) / 2 + 30, cut(yTitle, 50), { anchor: 'middle', extra: `transform="rotate(-90 16 ${(height - bottom) / 2 + 30})"` }) : ''}</svg>`;
}

function column(rows, name, what) {
  const cols = columnNames(rows);
  const found = cols.find((c) => c === name) || cols.find((c) => c.toLowerCase() === String(name || '').toLowerCase());
  if (!found) throw new StatsError(`${what} için sütun gerekli${name ? `: "${name}" yok` : ''}. Sütunlar: ${cols.join(', ')}`);
  return found;
}
function numericColumn(rows, name, what) {
  const c = column(rows, name, what);
  if (!isNumericColumn(rows, c)) throw new StatsError(`"${c}" sayısal değil.`);
  return c;
}

const filled = (v) => v !== null && v !== undefined && String(v).trim() !== '';

function seriesNames(rows, col, max) {
  if (!col) return [''];
  const names = [...new Set(rows.filter((r) => filled(r[col])).map((r) => String(r[col])))].sort(natural);
  if (names.length > max) throw new StatsError(`"${col}" içinde ${names.length} seri var; bu grafikte en fazla ${max} seri okunur. Filtrele veya başka sütun seç.`);
  return names;
}

function categoryChart(rows, spec, line) {
  const x = column(rows, spec.x, 'x');
  const y = spec.y ? numericColumn(rows, spec.y, 'y') : null;
  const s = spec.series ? column(rows, spec.series, 'series') : null;
  const names = seriesNames(rows, s, 8);
  const agg = y ? (['sum', 'mean', 'median', 'min', 'max', 'count'].includes(spec.agg) ? spec.agg : 'mean') : 'count';
  const groups = new Map();
  for (const r of rows) {
    if (!filled(r[x]) || (s && !filled(r[s]))) continue;
    const v = y ? toNumber(r[y]) : 1;
    if (v === null) continue;
    const k = String(r[x]);
    if (!groups.has(k)) groups.set(k, new Map());
    const g = groups.get(k);
    const n = s ? String(r[s]) : '';
    if (!g.has(n)) g.set(n, []);
    g.get(n).push(v);
  }
  if (!groups.size) throw new StatsError('Grafik için dolu veri yok.');
  const reduce = { sum: (a) => a.reduce((p, v) => p + v, 0), mean, median: (a) => quantile(a.slice().sort((p, q) => p - q), 0.5), min: (a) => a.reduce((p, v) => Math.min(p, v), Infinity), max: (a) => a.reduce((p, v) => Math.max(p, v), -Infinity), count: (a) => a.length }[agg];
  const value = (k, n) => { const a = groups.get(k).get(n); return a ? reduce(a) : null; };
  let keys = [...groups.keys()].sort(natural);
  let note = '';
  const limit = line ? 400 : 30;
  if (!line && spec.sort !== 'label' && names.length === 1 && !keys.every((k) => toNumber(k) !== null)) keys.sort((a, b) => value(b, names[0]) - value(a, names[0]));
  if (keys.length > limit) { note = ` · ilk ${limit} / ${keys.length} değer`; keys = keys.slice(0, limit); }
  const aggName = { sum: 'toplam', mean: 'ortalama', median: 'medyan', min: 'en küçük', max: 'en büyük', count: 'adet' }[agg];
  const subtitle = `${y ? `${y}, ${aggName}` : 'Satır sayısı'}${s ? ` · ${s} serileri` : ''}${note}`;
  const all = keys.flatMap((k) => names.map((n) => value(k, n))).filter((v) => v !== null);

  if (!line && names.length === 1 && (keys.length > 10 || keys.some((k) => k.length > 12))) { // long names read better on horizontal bars
    const left = Math.min(260, 30 + Math.max(...keys.map((k) => Math.min(34, k.length))) * 7);
    const height = 92 + keys.length * 26;
    const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all));
    const px = (v) => left + ((v - ticks[0]) / (ticks[ticks.length - 1] - ticks[0])) * (W - left - 80);
    let body = ticks.map((t) => `<line x1="${px(t)}" x2="${px(t)}" y1="66" y2="${height - 26}" stroke="${GRID}"/>`).join('');
    keys.forEach((k, i) => {
      const v = value(k, names[0]);
      const yy = 70 + i * 26;
      const from = px(Math.min(0, v));
      body += `${text(left - 8, yy + 14, cut(k, 34), { anchor: 'end', fill: INK })}<path d="${barPathRight(from, yy, Math.max(1, px(Math.max(0, v)) - from), 18)}" fill="${COLORS[0]}"><title>${esc(k)}: ${fmt(v)}</title></path>${text(px(Math.max(0, v)) + 6, yy + 14, fmt(v))}`;
    });
    return { svg: frame({ title: spec.title || (y ? `${y} / ${x}` : x), subtitle, height, body, left }), height };
  }

  const height = 460;
  const top = names.length > 1 ? 100 : 72;
  const bottom = height - 58;
  const left = 70;
  const right = W - 24;
  const lo = line ? Math.min(...all) : Math.min(0, ...all);
  const ticks = niceTicks(line && lo > 0 && lo < Math.max(...all) * 0.5 ? 0 : lo, Math.max(line ? -Infinity : 0, ...all));
  const py = (v) => bottom - ((v - ticks[0]) / (ticks[ticks.length - 1] - ticks[0])) * (bottom - top);
  let body = ticks.map((t) => `<line x1="${left}" x2="${right}" y1="${py(t)}" y2="${py(t)}" stroke="${GRID}"/>${text(left - 8, py(t) + 4, fmt(t), { anchor: 'end' })}`).join('');
  const numericX = line && keys.every((k) => toNumber(k) !== null);
  const xs = numericX ? keys.map(toNumber) : keys.map((_, i) => i);
  const px = (i) => (line ? left + 10 + ((xs[i] - xs[0]) / ((xs[xs.length - 1] - xs[0]) || 1)) * (right - left - 20) : left + ((i + 0.5) * (right - left)) / keys.length);
  const every = Math.ceil(keys.length / 10);
  keys.forEach((k, i) => { if (i % every === 0) body += text(px(i), bottom + 20, cut(k, 14), { anchor: 'middle' }); });
  if (line) {
    names.forEach((n, si) => {
      const pts = keys.map((k, i) => [px(i), value(k, n)]).filter((p) => p[1] !== null).map(([a, v]) => [a, py(v), v]);
      body += `<path d="M${pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('L')}" fill="none" stroke="${COLORS[si]}" stroke-width="2" stroke-linejoin="round"/>`;
      if (pts.length <= 40) body += pts.map((p) => `<circle cx="${p[0]}" cy="${p[1]}" r="4" fill="${COLORS[si]}" stroke="#fff" stroke-width="2"><title>${esc(n)} ${fmt(p[2])}</title></circle>`).join('');
    });
  } else {
    const slot = (right - left) / keys.length;
    const bw = Math.min(56, (slot * 0.72 - 2 * (names.length - 1)) / names.length);
    const total = bw * names.length + 2 * (names.length - 1);
    keys.forEach((k, i) => names.forEach((n, si) => {
      const v = value(k, n);
      if (v === null) return;
      const xx = px(i) - total / 2 + si * (bw + 2);
      const y0 = py(Math.max(0, v));
      const h = Math.max(1, Math.abs(py(v) - py(0)));
      body += `<path d="${barPath(xx, y0, bw, h, v >= 0)}" fill="${COLORS[si]}"><title>${esc(k)} ${esc(n)}: ${fmt(v)}</title></path>`;
      if (bw >= 26) body += text(xx + bw / 2, v >= 0 ? y0 - 6 : y0 + h + 14, fmt(v), { anchor: 'middle', size: 11 });
    }));
    body += `<line x1="${left}" x2="${right}" y1="${py(0)}" y2="${py(0)}" stroke="${MUTED}"/>`;
  }
  return { svg: frame({ title: spec.title || (y ? `${y} / ${x}` : x), subtitle, names, height, body, xTitle: x, left }), height };
}

function axes(xt, yt, left, right, top, bottom) {
  const px = (v) => left + ((v - xt[0]) / (xt[xt.length - 1] - xt[0])) * (right - left);
  const py = (v) => bottom - ((v - yt[0]) / (yt[yt.length - 1] - yt[0])) * (bottom - top);
  const grid = yt.map((t) => `<line x1="${left}" x2="${right}" y1="${py(t)}" y2="${py(t)}" stroke="${GRID}"/>${text(left - 8, py(t) + 4, fmt(t), { anchor: 'end' })}`).join('') + xt.map((t) => text(px(t), bottom + 20, fmt(t), { anchor: 'middle' })).join('');
  return { px, py, grid };
}

function scatter(rows, spec) {
  const x = numericColumn(rows, spec.x, 'x');
  const y = numericColumn(rows, spec.y, 'y');
  const s = spec.series ? column(rows, spec.series, 'series') : null;
  const names = seriesNames(rows, s, 3);
  let pts = rows.map((r) => [toNumber(r[x]), toNumber(r[y]), s ? String(r[s] ?? '') : '']).filter((p) => p[0] !== null && p[1] !== null && (!s || p[2]));
  if (pts.length < 2) throw new StatsError('Grafik için yeterli sayı çifti yok.');
  const n = pts.length;
  const mx = mean(pts.map((p) => p[0]));
  const my = mean(pts.map((p) => p[1]));
  let sxy = 0; let sxx = 0; let syy = 0;
  for (const p of pts) { sxy += (p[0] - mx) * (p[1] - my); sxx += (p[0] - mx) ** 2; syy += (p[1] - my) ** 2; }
  const minMax = (i) => pts.reduce((a, p) => [Math.min(a[0], p[i]), Math.max(a[1], p[i])], [Infinity, -Infinity]);
  const [x0, x1] = minMax(0);
  const height = 480;
  const top = names.length > 1 ? 100 : 72;
  const { px, py, grid } = axes(niceTicks(x0, x1), niceTicks(...minMax(1)), 76, W - 24, top, height - 58);
  const step = Math.ceil(n / 2000);
  if (step > 1) pts = pts.filter((_, i) => i % step === 0);
  let body = grid + pts.map((p) => `<circle cx="${px(p[0]).toFixed(1)}" cy="${py(p[1]).toFixed(1)}" r="4" fill="${COLORS[names.indexOf(p[2])]}" fill-opacity="${n > 300 ? 0.45 : 0.8}" stroke="#fff" stroke-width="1"><title>${fmt(p[0])}; ${fmt(p[1])}${p[2] ? ` (${esc(p[2])})` : ''}</title></circle>`).join('');
  if (names.length === 1 && sxx && syy) {
    const b = sxy / sxx;
    body += `<line x1="${px(x0)}" y1="${py(my + b * (x0 - mx))}" x2="${px(x1)}" y2="${py(my + b * (x1 - mx))}" stroke="${INK}" stroke-width="2" stroke-dasharray="6 4"/>`;
  }
  const r = sxx && syy ? sxy / Math.sqrt(sxx * syy) : NaN;
  return { svg: frame({ title: spec.title || `${y} / ${x}`, subtitle: `N = ${n}, r = ${fmt(r)}${step > 1 ? ` · ${pts.length} nokta gösteriliyor` : ''}`, names, height, body, xTitle: x, yTitle: y, left: 76 }), height };
}

function histogram(rows, spec) {
  const c = numericColumn(rows, spec.y || spec.x || (spec.variables || [])[0], 'x');
  const v = rows.map((r) => toNumber(r[c])).filter((n) => n !== null).sort((a, b) => a - b);
  const [lo, hi] = [v[0], v[v.length - 1]];
  const iqr = quantile(v, 0.75) - quantile(v, 0.25);
  const wanted = Math.max(5, Math.min(40, Number(spec.bins) || Math.ceil((hi - lo) / ((2 * iqr) / Math.cbrt(v.length) || (hi - lo) / 10 || 1))));
  const edges = niceTicks(lo, hi, wanted);
  if (edges[edges.length - 1] <= hi) edges.push(edges[edges.length - 1] + (edges[1] - edges[0]));
  const counts = new Array(edges.length - 1).fill(0);
  for (const n of v) counts[Math.min(counts.length - 1, Math.floor((n - edges[0]) / (edges[1] - edges[0]) + 1e-9))] += 1;
  const height = 440;
  const { px, py, grid } = axes([edges[0], edges[edges.length - 1]], niceTicks(0, Math.max(...counts)), 64, W - 24, 72, height - 58);
  const every = Math.ceil(edges.length / 10);
  const body = grid.replace(/<text[^>]*text-anchor="middle"[\s\S]*?<\/text>/g, '') + edges.filter((_, i) => i % every === 0).map((e) => text(px(e), height - 38, fmt(e), { anchor: 'middle' })).join('')
    + counts.map((n, i) => (n ? `<path d="${barPath(px(edges[i]) + 1, py(n), px(edges[i + 1]) - px(edges[i]) - 2, py(0) - py(n))}" fill="${COLORS[0]}"><title>${fmt(edges[i])} – ${fmt(edges[i + 1])}: ${n}</title></path>` : '')).join('');
  const m = mean(v);
  const sd = Math.sqrt(v.reduce((s, n) => s + (n - m) ** 2, 0) / Math.max(1, v.length - 1));
  return { svg: frame({ title: spec.title || `${c} dağılımı`, subtitle: `N = ${v.length}, ortalama = ${fmt(m)}, SS = ${fmt(sd)}`, height, body, xTitle: c, yTitle: 'Adet' }), height };
}

function box(rows, spec) {
  const y = numericColumn(rows, spec.y || (spec.variables || [])[0], 'y');
  const g = spec.x ? column(rows, spec.x, 'x') : null;
  const names = g ? [...new Set(rows.filter((r) => filled(r[g])).map((r) => String(r[g])))].sort(natural) : [y];
  if (names.length > 16) throw new StatsError(`Kutu grafiği için çok fazla grup var (${names.length}; en fazla 16).`);
  const sets = names.map((n) => ({ n, v: rows.filter((r) => !g || String(r[g]) === n).map((r) => toNumber(r[y])).filter((v) => v !== null).sort((a, b) => a - b) })).filter((s) => s.v.length);
  if (!sets.length) throw new StatsError('Grafik için dolu veri yok.');
  const height = 460;
  const { py, grid } = axes([0, 1], niceTicks(Math.min(...sets.map((s) => s.v[0])), Math.max(...sets.map((s) => s.v[s.v.length - 1]))), 70, W - 24, 72, height - 58);
  let body = grid.replace(/<text[^>]*text-anchor="middle"[\s\S]*?<\/text>/g, '');
  const slot = (W - 94) / sets.length;
  const bw = Math.min(70, slot * 0.6);
  sets.forEach((s, i) => {
    const cx = 70 + (i + 0.5) * slot;
    const [q1, q2, q3] = [0.25, 0.5, 0.75].map((p) => quantile(s.v, p));
    const inside = s.v.filter((v) => v >= q1 - 1.5 * (q3 - q1) && v <= q3 + 1.5 * (q3 - q1));
    const [lo, hi] = [Math.min(q1, inside[0] ?? q1), Math.max(q3, inside[inside.length - 1] ?? q3)];
    const outliers = s.v.filter((v) => v < lo || v > hi).slice(0, 100);
    body += `<line x1="${cx}" x2="${cx}" y1="${py(lo)}" y2="${py(q1)}" stroke="${INK}"/><line x1="${cx}" x2="${cx}" y1="${py(q3)}" y2="${py(hi)}" stroke="${INK}"/><rect x="${cx - bw / 2}" y="${py(q3)}" width="${bw}" height="${Math.max(1, py(q1) - py(q3))}" rx="3" fill="${COLORS[0]}" fill-opacity=".3" stroke="${COLORS[0]}" stroke-width="1.5"><title>${esc(s.n)}: medyan ${fmt(q2)}, Ç1 ${fmt(q1)}, Ç3 ${fmt(q3)}, N ${s.v.length}</title></rect><line x1="${cx - bw / 2}" x2="${cx + bw / 2}" y1="${py(q2)}" y2="${py(q2)}" stroke="${INK}" stroke-width="2"/>${outliers.map((v) => `<circle cx="${cx}" cy="${py(v)}" r="4" fill="#fff" stroke="${COLORS[0]}" stroke-width="1.5"/>`).join('')}${text(cx, height - 38, cut(s.n, Math.max(4, Math.floor(slot / 8))), { anchor: 'middle', fill: INK })}`;
  });
  return { svg: frame({ title: spec.title || (g ? `${y} / ${g}` : y), subtitle: 'Kutu: Ç1–Ç3, çizgi: medyan, daire: uç değer', height, body, xTitle: g || '', yTitle: y, left: 70 }), height };
}

function heatmap(rows, spec) {
  const cols = (Array.isArray(spec.variables) && spec.variables.length ? spec.variables.map((v) => numericColumn(rows, v, 'variables')) : columnNames(rows).filter((c) => isNumericColumn(rows, c))).slice(0, 14);
  if (cols.length < 2) throw new StatsError('Korelasyon haritası için en az iki sayısal değişken gerekli.');
  const left = 170;
  const cell = Math.min(80, (W - left - 30) / cols.length);
  const h = Math.min(cell, 46);
  const height = 110 + cols.length * h + 20;
  const mix = (r) => { // blue (−) – grey – red (+)
    const [a, b] = [[240, 239, 236], r < 0 ? [37, 125, 224] : [236, 70, 71]];
    return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * Math.min(1, Math.abs(r)))).join(',')})`;
  };
  let body = '';
  cols.forEach((a, i) => {
    body += text(left - 8, 104 + i * h + h / 2 + 4, cut(a, 22), { anchor: 'end', fill: INK }) + text(left + i * cell + cell / 2, 92, cut(a, Math.max(4, Math.floor(cell / 7.5))), { anchor: 'middle', fill: INK, size: 11 });
    cols.forEach((b, j) => {
      const p = rows.map((r) => [toNumber(r[a]), toNumber(r[b])]).filter((q) => q[0] !== null && q[1] !== null);
      const ma = mean(p.map((q) => q[0])); const mb = mean(p.map((q) => q[1]));
      const r = p.reduce((s, q) => s + (q[0] - ma) * (q[1] - mb), 0) / Math.sqrt(p.reduce((s, q) => s + (q[0] - ma) ** 2, 0) * p.reduce((s, q) => s + (q[1] - mb) ** 2, 0));
      body += `<rect x="${left + j * cell + 1}" y="${104 + i * h + 1}" width="${cell - 2}" height="${h - 2}" rx="3" fill="${Number.isNaN(r) ? '#fff' : mix(r)}"/>${text(left + j * cell + cell / 2, 104 + i * h + h / 2 + 4, Number.isNaN(r) ? '–' : r.toFixed(2), { anchor: 'middle', fill: INK, size: 12 })}`;
    });
  });
  return { svg: frame({ title: spec.title || 'Korelasyon haritası', subtitle: 'Pearson r: mavi negatif, gri sıfır, kırmızı pozitif', height, body, left }), height };
}

const CHART_TYPES = ['bar', 'line', 'scatter', 'histogram', 'box', 'correlation'];

/** @returns {{ svg: string, width: number, height: number }} */
function makeChart(allRows, spec = {}) {
  const rows = applyFilters(allRows, spec.filters);
  if (!rows.length) throw new StatsError('Grafik için veri yok.');
  const draw = { bar: () => categoryChart(rows, spec, false), line: () => categoryChart(rows, spec, true), scatter: () => scatter(rows, spec), histogram: () => histogram(rows, spec), box: () => box(rows, spec), correlation: () => heatmap(rows, spec) }[spec.type];
  if (!draw) throw new StatsError(`Bilinmeyen grafik türü. Seçenekler: ${CHART_TYPES.join(', ')}`);
  return { width: W, ...draw() };
}

module.exports = { makeChart, CHART_TYPES };
