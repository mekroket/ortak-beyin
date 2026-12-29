'use strict';

/**
 * Statistical tests for the assistant, in plain JavaScript (no Python, R or SPSS needed).
 * The numbers follow SPSS conventions: mean-centred Levene test, asymptotic rank tests without
 * continuity correction, adjusted skewness/kurtosis. tests/assistant.test.js compares them with SciPy.
 *
 * Every analysis returns { title, tables: [{ title, columns, rows }], notes: [], apa, spss }.
 */

class StatsError extends Error {}

// ---------------------------------------------------------------------------
// Distributions
// ---------------------------------------------------------------------------
function lgamma(x) {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lgamma(1 - x);
  const g = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  const z = x - 1;
  let sum = g[0];
  for (let i = 1; i < 9; i++) sum += g[i] / (z + i);
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** Regularised incomplete beta I_x(a, b) */
function betaInc(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  const fraction = (xx, p, q) => {
    let c = 1;
    let d = 1 - ((p + q) * xx) / (p + 1);
    if (Math.abs(d) < 1e-300) d = 1e-300;
    d = 1 / d;
    let h = d;
    for (let m = 1; m <= 500; m++) {
      const m2 = 2 * m;
      for (const num of [(m * (q - m) * xx) / ((p + m2 - 1) * (p + m2)), (-(p + m) * (p + q + m) * xx) / ((p + m2) * (p + m2 + 1))]) {
        d = 1 + num * d;
        if (Math.abs(d) < 1e-300) d = 1e-300;
        c = 1 + num / c;
        if (Math.abs(c) < 1e-300) c = 1e-300;
        d = 1 / d;
        h *= d * c;
      }
      if (Math.abs(d * c - 1) < 1e-15) break;
    }
    return h;
  };
  return x < (a + 1) / (a + b + 2) ? (front * fraction(x, a, b)) / a : 1 - (front * fraction(1 - x, b, a)) / b;
}

/** Upper regularised incomplete gamma Q(a, x) */
function gammaQ(a, x) {
  if (x <= 0) return 1;
  const front = Math.exp(-x + a * Math.log(x) - lgamma(a));
  if (x < a + 1) {
    let sum = 1 / a;
    let term = sum;
    for (let n = 1; n < 2000; n++) {
      term *= x / (a + n);
      sum += term;
      if (term < sum * 1e-16) break;
    }
    return 1 - sum * front;
  }
  let b = x + 1 - a;
  let c = 1e300;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 2000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c;
    if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    h *= d * c;
    if (Math.abs(d * c - 1) < 1e-15) break;
  }
  return front * h;
}

const normCdf = (z) => (z >= 0 ? 1 - gammaQ(0.5, (z * z) / 2) / 2 : gammaQ(0.5, (z * z) / 2) / 2);
const normSf2 = (z) => gammaQ(0.5, (z * z) / 2); // two-tailed
const chi2Sf = (x, df) => gammaQ(df / 2, x / 2);
const tSf2 = (t, df) => betaInc(df / (df + t * t), df / 2, 0.5); // two-tailed
const fSf = (f, d1, d2) => (f <= 0 ? 1 : betaInc(d2 / (d2 + d1 * f), d2 / 2, d1 / 2));

function invert(fn, lo, hi) {
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (fn(mid) > 0) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}
const normInv = (p) => invert((z) => normCdf(z) - p, -40, 40);
const tCrit = (df, alpha = 0.05) => invert((t) => alpha - tSf2(t, df), 0, 1e4);

/** Upper tail of the studentized range (Tukey HSD) for k means and df degrees of freedom */
function tukeySf(q, k, df) {
  if (q <= 0) return 1;
  const simpson = (f, a, b, n) => {
    const h = (b - a) / n;
    let s = f(a) + f(b);
    for (let i = 1; i < n; i++) s += f(a + i * h) * (i % 2 ? 4 : 2);
    return (s * h) / 3;
  };
  const phi = (z) => Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
  const rangeCdf = (w) => k * simpson((z) => phi(z) * (normCdf(z) - normCdf(z - w)) ** (k - 1), -8, 8, 160);
  if (df > 5000) return Math.max(0, 1 - rangeCdf(q));
  const logC = Math.log(2) + (df / 2) * Math.log(df / 2) - lgamma(df / 2);
  const density = (s) => (s <= 0 ? 0 : Math.exp(logC + (df - 1) * Math.log(s) - (df * s * s) / 2));
  const spread = 8 / Math.sqrt(2 * df);
  return Math.min(1, Math.max(0, 1 - simpson((s) => density(s) * rangeCdf(q * s), Math.max(0, 1 - spread), 1 + spread, 120)));
}

// ---------------------------------------------------------------------------
// Data access
// ---------------------------------------------------------------------------
const MISSING = new Set(['', '.', 'na', 'n/a', 'nan', 'null', 'none', '#n/a', '#null!']);

function isMissing(v) {
  return v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) || (typeof v === 'string' && MISSING.has(v.trim().toLowerCase()));
}

/** Numbers as people type them, with a Turkish decimal comma too; null when it is not a number */
function toNumber(v) {
  if (isMissing(v)) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  let s = String(v).trim().replace(/\s/g, '');
  if (/^[+-]?\d{1,3}(\.\d{3})+,\d+$/.test(s)) s = s.replace(/\./g, '');
  if (/^[+-]?\d*,\d+$/.test(s)) s = s.replace(',', '.');
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s) ? Number(s) : null;
}

function columnNames(rows) {
  const seen = new Set();
  for (const r of rows.slice(0, 500)) for (const k of Object.keys(r)) seen.add(k);
  return [...seen];
}

function resolveColumn(rows, name) {
  const cols = columnNames(rows);
  const wanted = String(name || '').trim();
  if (!wanted) throw new StatsError(`Değişken adı gerekli. Sütunlar: ${cols.join(', ')}`);
  const found = cols.find((c) => c === wanted) || cols.find((c) => c.toLowerCase() === wanted.toLowerCase());
  if (!found) throw new StatsError(`"${wanted}" adında bir sütun yok. Sütunlar: ${cols.join(', ')}`);
  return found;
}

function isNumericColumn(rows, col) {
  let filled = 0;
  let numeric = 0;
  for (const r of rows) {
    if (isMissing(r[col])) continue;
    filled += 1;
    if (toNumber(r[col]) !== null) numeric += 1;
  }
  return filled > 0 && numeric / filled >= 0.9;
}

function needNumeric(rows, name) {
  const col = resolveColumn(rows, name);
  if (!isNumericColumn(rows, col)) throw new StatsError(`"${col}" sayısal bir değişken değil.`);
  return col;
}

function numbers(rows, col) {
  return rows.map((r) => toNumber(r[col])).filter((v) => v !== null);
}

const label = (v) => String(v).trim();

function groupBy(rows, valueCol, groupCol) {
  const groups = new Map();
  for (const r of rows) {
    const v = toNumber(r[valueCol]);
    if (v === null || isMissing(r[groupCol])) continue;
    const g = label(r[groupCol]);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(v);
  }
  return [...groups].sort((a, b) => a[0].localeCompare(b[0], 'tr', { numeric: true })).map(([name, values]) => ({ name, values }));
}

// ---------------------------------------------------------------------------
// Basics
// ---------------------------------------------------------------------------
const sum = (a) => a.reduce((s, x) => s + x, 0);
const mean = (a) => sum(a) / a.length;
const ss = (a, m = mean(a)) => a.reduce((s, x) => s + (x - m) ** 2, 0);
const variance = (a) => (a.length > 1 ? ss(a) / (a.length - 1) : NaN);
const sd = (a) => Math.sqrt(variance(a));

function quantile(sorted, p) { // SPSS "HAVERAGE"
  const pos = p * (sorted.length + 1);
  if (pos <= 1) return sorted[0];
  if (pos >= sorted.length) return sorted[sorted.length - 1];
  const i = Math.floor(pos);
  return sorted[i - 1] + (pos - i) * (sorted[i] - sorted[i - 1]);
}

function ranks(values) {
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(values.length);
  let tieSum = 0; // sum of t^3 - t
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j < order.length && order[j][0] === order[i][0]) j += 1;
    for (let k = i; k < j; k++) out[order[k][1]] = (i + j + 1) / 2;
    const t = j - i;
    tieSum += t ** 3 - t;
    i = j;
  }
  return { ranks: out, tieSum };
}

function pearson(x, y) {
  const mx = mean(x);
  const my = mean(y);
  let sxy = 0;
  for (let i = 0; i < x.length; i++) sxy += (x[i] - mx) * (y[i] - my);
  return Math.max(-1, Math.min(1, sxy / Math.sqrt(ss(x, mx) * ss(y, my))));
}

function skewKurt(a) {
  const n = a.length;
  const m = mean(a);
  const s = sd(a);
  if (n < 4 || !s) return { skew: NaN, seSkew: NaN, kurt: NaN, seKurt: NaN };
  const z3 = a.reduce((t, x) => t + ((x - m) / s) ** 3, 0);
  const z4 = a.reduce((t, x) => t + ((x - m) / s) ** 4, 0);
  const seSkew = Math.sqrt((6 * n * (n - 1)) / ((n - 2) * (n + 1) * (n + 3)));
  return {
    skew: (n / ((n - 1) * (n - 2))) * z3,
    seSkew,
    kurt: ((n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3))) * z4 - (3 * (n - 1) ** 2) / ((n - 2) * (n - 3)),
    seKurt: Math.sqrt((4 * (n * n - 1) * seSkew ** 2) / ((n - 3) * (n + 5))),
  };
}

/** Shapiro-Wilk W and p (Royston 1995), for 3 to 5000 values */
function shapiroWilk(values) {
  const x = values.slice().sort((a, b) => a - b);
  const n = x.length;
  if (n < 3 || n > 5000 || x[0] === x[n - 1]) return null;
  const m = x.map((_, i) => normInv((i + 1 - 0.375) / (n + 0.25)));
  const mm = sum(m.map((v) => v * v));
  const u = 1 / Math.sqrt(n);
  const poly = (c) => c.reduceRight((acc, k) => acc * u + k, 0);
  const a = new Array(n);
  if (n === 3) {
    a[0] = -Math.SQRT1_2; a[1] = 0; a[2] = Math.SQRT1_2;
  } else {
    const an = poly([m[n - 1] / Math.sqrt(mm), 0.221157, -0.147981, -2.07119, 4.434685, -2.706056]);
    const an1 = poly([m[n - 2] / Math.sqrt(mm), 0.042981, -0.293762, -1.752461, 5.682633, -3.582633]);
    const wide = n > 5;
    const phi = wide
      ? (mm - 2 * m[n - 1] ** 2 - 2 * m[n - 2] ** 2) / (1 - 2 * an ** 2 - 2 * an1 ** 2)
      : (mm - 2 * m[n - 1] ** 2) / (1 - 2 * an ** 2);
    for (let i = 0; i < n; i++) a[i] = m[i] / Math.sqrt(phi);
    a[n - 1] = an; a[0] = -an;
    if (wide) { a[n - 2] = an1; a[1] = -an1; }
  }
  const w = Math.min(1, x.reduce((s, v, i) => s + a[i] * v, 0) ** 2 / ss(x));
  let p;
  if (n === 3) {
    p = (6 / Math.PI) * (Math.asin(Math.sqrt(w)) - Math.asin(Math.sqrt(0.75)));
  } else {
    let y = Math.log(1 - w);
    let mu;
    let sigma;
    if (n <= 11) {
      y = -Math.log(0.459 * n - 2.273 - y);
      mu = 0.544 - 0.39978 * n + 0.025054 * n ** 2 - 0.0006714 * n ** 3;
      sigma = Math.exp(1.3822 - 0.77857 * n + 0.062767 * n ** 2 - 0.0020322 * n ** 3);
    } else {
      const l = Math.log(n);
      mu = -1.5861 - 0.31082 * l - 0.083751 * l ** 2 + 0.0038915 * l ** 3;
      sigma = Math.exp(-0.4803 - 0.082676 * l + 0.0030302 * l ** 2);
    }
    p = 1 - normCdf((y - mu) / sigma);
  }
  return { w, p: Math.max(0, Math.min(1, p)) };
}

function levene(groups) {
  const dev = groups.map((g) => { const m = mean(g.values); return { values: g.values.map((v) => Math.abs(v - m)) }; });
  return oneWay(dev);
}

function oneWay(groups) {
  const all = groups.flatMap((g) => g.values);
  const grand = mean(all);
  const between = sum(groups.map((g) => g.values.length * (mean(g.values) - grand) ** 2));
  const within = sum(groups.map((g) => ss(g.values)));
  const df1 = groups.length - 1;
  const df2 = all.length - groups.length;
  const f = between / df1 / (within / df2);
  return { between, within, df1, df2, f, p: fSf(f, df1, df2), msw: within / df2 };
}

// ---------------------------------------------------------------------------
// Linear algebra
// ---------------------------------------------------------------------------
function inverse(matrix) {
  const n = matrix.length;
  const a = matrix.map((r, i) => [...r, ...r.map((_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    if (Math.abs(a[p][c]) < 1e-10) return null;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    for (let j = 0; j < 2 * n; j++) a[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r][c];
      if (f) for (let j = 0; j < 2 * n; j++) a[r][j] -= f * a[c][j];
    }
  }
  return a.map((r) => r.slice(n));
}

/** Eigenvalues and vectors of a symmetric matrix (Jacobi), largest first */
function eigenSymmetric(matrix) {
  const n = matrix.length;
  const a = matrix.map((r) => r.slice());
  const v = matrix.map((r, i) => r.map((_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += a[i][j] ** 2;
    if (off < 1e-22) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (Math.abs(a[p][q]) < 1e-300) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) { const x = a[k][p]; const y = a[k][q]; a[k][p] = c * x - s * y; a[k][q] = s * x + c * y; }
        for (let k = 0; k < n; k++) { const x = a[p][k]; const y = a[q][k]; a[p][k] = c * x - s * y; a[q][k] = s * x + c * y; }
        for (let k = 0; k < n; k++) { const x = v[k][p]; const y = v[k][q]; v[k][p] = c * x - s * y; v[k][q] = s * x + c * y; }
      }
    }
  }
  return a.map((_, i) => ({ value: a[i][i], vector: v.map((r) => r[i]) })).sort((x, y) => y.value - x.value);
}

function varimax(loadings) {
  const p = loadings.length;
  const k = loadings[0].length;
  const h = loadings.map((r) => Math.sqrt(sum(r.map((x) => x * x))) || 1);
  const l = loadings.map((r, i) => r.map((x) => x / h[i]));
  for (let iter = 0; iter < 200; iter++) {
    let turned = 0;
    for (let a = 0; a < k; a++) {
      for (let b = a + 1; b < k; b++) {
        let A = 0; let B = 0; let C = 0; let D = 0;
        for (let i = 0; i < p; i++) {
          const u = l[i][a] ** 2 - l[i][b] ** 2;
          const w = 2 * l[i][a] * l[i][b];
          A += u; B += w; C += u * u - w * w; D += 2 * u * w;
        }
        const angle = Math.atan2(D - (2 * A * B) / p, C - (A * A - B * B) / p) / 4;
        if (Math.abs(angle) < 1e-8) continue;
        turned += 1;
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        for (let i = 0; i < p; i++) { const x = l[i][a]; const y = l[i][b]; l[i][a] = c * x + s * y; l[i][b] = -s * x + c * y; }
      }
    }
    if (!turned) break;
  }
  return l.map((r, i) => r.map((x) => x * h[i]));
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------
function num(v, digits = 3) {
  if (v === null || v === undefined || Number.isNaN(v)) return '–';
  if (!Number.isFinite(v)) return '∞';
  if (Number.isInteger(v)) return String(v);
  return Math.abs(v) >= 1e6 || (Math.abs(v) < 10 ** -digits && v !== 0) ? v.toExponential(2) : v.toFixed(digits);
}
const pText = (p) => (Number.isNaN(p) ? '–' : p < 0.001 ? '<.001' : p.toFixed(3).replace(/^0/, ''));
const pApa = (p) => (p < 0.001 ? 'p < .001' : `p = ${p.toFixed(3).replace(/^0/, '')}`);
const significant = (p) => (p < 0.05 ? 'istatistiksel olarak anlamlı' : 'istatistiksel olarak anlamlı değil');
/** Text values are quoted in SPSS syntax, numbers are not */
const spssValue = (v) => (toNumber(v) === null ? `'${String(v).replace(/'/g, "''")}'` : String(toNumber(v)));
const spssName = (c) => (/^[\p{L}@#$][\p{L}\p{N}_.@#$]*$/u.test(c) ? c : c.replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^(?=\d)/, 'v'));

// ---------------------------------------------------------------------------
// Analyses
// ---------------------------------------------------------------------------
function listOf(params, keys) {
  for (const k of keys) {
    const v = params[k];
    if (Array.isArray(v) && v.length) return v.map(String);
    if (typeof v === 'string' && v.trim()) return v.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function describe(rows, params) {
  let cols = listOf(params, ['variables', 'dependent']).map((c) => needNumeric(rows, c));
  if (!cols.length) cols = columnNames(rows).filter((c) => isNumericColumn(rows, c)).slice(0, 40);
  if (!cols.length) throw new StatsError('Sayısal sütun bulunamadı.');
  const groupCol = params.group ? resolveColumn(rows, params.group) : null;
  const out = [];
  for (const col of cols) {
    const sets = groupCol ? groupBy(rows, col, groupCol) : [{ name: '', values: numbers(rows, col) }];
    for (const g of sets) {
      const s = g.values.slice().sort((a, b) => a - b);
      if (!s.length) continue;
      const sk = skewKurt(s);
      out.push([col, ...(groupCol ? [g.name] : []), s.length, (groupCol ? 0 : rows.length - s.length), num(mean(s)), num(sd(s)), num(quantile(s, 0.5)), num(s[0]), num(s[s.length - 1]), num(quantile(s, 0.25)), num(quantile(s, 0.75)), num(sk.skew), num(sk.kurt)]);
    }
  }
  return {
    title: 'Betimsel istatistikler',
    tables: [{ title: 'Betimsel istatistikler', columns: ['Değişken', ...(groupCol ? [groupCol] : []), 'N', 'Eksik', 'Ort.', 'SS', 'Medyan', 'Min', 'Maks', 'Ç1', 'Ç3', 'Çarpıklık', 'Basıklık'], rows: out }],
    notes: [],
    apa: '',
    spss: groupCol
      ? `EXAMINE VARIABLES=${cols.map(spssName).join(' ')} BY ${spssName(groupCol)}\n  /PLOT=NONE /STATISTICS=DESCRIPTIVES.`
      : `DESCRIPTIVES VARIABLES=${cols.map(spssName).join(' ')}\n  /STATISTICS=MEAN STDDEV MIN MAX KURTOSIS SKEWNESS.`,
  };
}

function frequencies(rows, params) {
  const cols = listOf(params, ['variables', 'dependent', 'group']).map((c) => resolveColumn(rows, c));
  if (!cols.length) throw new StatsError('En az bir değişken gerekli (variables).');
  const tables = cols.map((col) => {
    const counts = new Map();
    let missing = 0;
    for (const r of rows) {
      if (isMissing(r[col])) { missing += 1; continue; }
      const k = label(r[col]);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const valid = rows.length - missing;
    const sorted = [...counts].sort((a, b) => (counts.size > 25 ? b[1] - a[1] : a[0].localeCompare(b[0], 'tr', { numeric: true })));
    let cum = 0;
    const body = sorted.slice(0, 40).map(([k, n]) => { cum += n; return [k, n, num((100 * n) / rows.length, 1), num((100 * n) / valid, 1), num((100 * cum) / valid, 1)]; });
    if (missing) body.push(['(eksik)', missing, num((100 * missing) / rows.length, 1), '', '']);
    return { title: sorted.length > 40 ? `${col} (ilk 40 / ${sorted.length})` : col, columns: ['Değer', 'n', '%', 'Geçerli %', 'Birikimli %'], rows: body };
  });
  return { title: 'Frekans tabloları', tables, notes: [], apa: '', spss: `FREQUENCIES VARIABLES=${cols.map(spssName).join(' ')}.` };
}

function crosstab(rows, params) {
  const names = [params.row || listOf(params, ['variables'])[0], params.column || listOf(params, ['variables'])[1] || params.group];
  const a = resolveColumn(rows, names[0]);
  const b = resolveColumn(rows, names[1]);
  const pairs = rows.filter((r) => !isMissing(r[a]) && !isMissing(r[b])).map((r) => [label(r[a]), label(r[b])]);
  const order = (i) => [...new Set(pairs.map((p) => p[i]))].sort((x, y) => x.localeCompare(y, 'tr', { numeric: true }));
  const rs = order(0);
  const cs = order(1);
  if (rs.length < 2 || cs.length < 2) throw new StatsError('Her iki değişkende de en az iki kategori olmalı.');
  if (rs.length > 30 || cs.length > 30) throw new StatsError('Çapraz tablo için çok fazla kategori var (en fazla 30).');
  const obs = rs.map((r) => cs.map((c) => pairs.filter((p) => p[0] === r && p[1] === c).length));
  const n = pairs.length;
  const rt = obs.map(sum);
  const ct = cs.map((_, j) => sum(obs.map((r) => r[j])));
  let chi = 0;
  let low = 0;
  let minExp = Infinity;
  obs.forEach((r, i) => r.forEach((o, j) => {
    const e = (rt[i] * ct[j]) / n;
    chi += (o - e) ** 2 / e;
    if (e < 5) low += 1;
    minExp = Math.min(minExp, e);
  }));
  const df = (rs.length - 1) * (cs.length - 1);
  const p = chi2Sf(chi, df);
  const v = Math.sqrt(chi / (n * Math.min(rs.length - 1, cs.length - 1)));
  const tests = [['Pearson ki-kare', num(chi), df, pText(p)]];
  let pMain = p;
  if (rs.length === 2 && cs.length === 2) {
    const yates = (n * Math.max(0, Math.abs(obs[0][0] * obs[1][1] - obs[0][1] * obs[1][0]) - n / 2) ** 2) / (rt[0] * rt[1] * ct[0] * ct[1]);
    tests.push(['Süreklilik düzeltmesi (Yates)', num(yates), 1, pText(chi2Sf(yates, 1))]);
    const lc = (x, y) => lgamma(x + 1) - lgamma(y + 1) - lgamma(x - y + 1);
    const prob = (k) => Math.exp(lc(rt[0], k) + lc(rt[1], ct[0] - k) - lc(n, ct[0]));
    const p0 = prob(obs[0][0]);
    let fisher = 0;
    for (let k = Math.max(0, ct[0] - rt[1]); k <= Math.min(rt[0], ct[0]); k++) if (prob(k) <= p0 * (1 + 1e-7)) fisher += prob(k);
    fisher = Math.min(1, fisher);
    tests.push(['Fisher kesin testi (2 yönlü)', '', '', pText(fisher)]);
    if (minExp < 5) pMain = fisher;
  }
  const notes = [`Beklenen değeri 5'ten küçük hücre: ${low} (%${num((100 * low) / (rs.length * cs.length), 1)}); en küçük beklenen değer ${num(minExp, 2)}.`];
  if (low / (rs.length * cs.length) > 0.2) notes.push('Hücrelerin %20\'sinden fazlasında beklenen değer 5\'ten küçük: Pearson ki-kare güvenilir değil; Fisher kesin testi kullan veya kategorileri birleştir.');
  return {
    title: `${a} × ${b} çapraz tablosu`,
    tables: [
      { title: 'Gözlenen sayı (satır %)', columns: [`${a} \\ ${b}`, ...cs, 'Toplam'], rows: [...rs.map((r, i) => [r, ...obs[i].map((o) => `${o} (%${num((100 * o) / rt[i], 1)})`), rt[i]]), ['Toplam', ...ct, n]] },
      { title: 'Ki-kare testleri', columns: ['Test', 'Değer', 'sd', 'p'], rows: tests },
      { title: 'Etki büyüklüğü', columns: ['Ölçü', 'Değer'], rows: [["Cramér's V", num(v)]] },
    ],
    notes,
    apa: `${a} ile ${b} arasındaki ilişki ${significant(pMain)}, χ²(${df}, N = ${n}) = ${num(chi, 2)}, ${pApa(p)}, V = ${num(v, 2)}.`,
    spss: `CROSSTABS\n  /TABLES=${spssName(a)} BY ${spssName(b)}\n  /STATISTICS=CHISQ PHI\n  /CELLS=COUNT ROW EXPECTED.`,
  };
}

function normality(rows, params) {
  const cols = listOf(params, ['variables', 'dependent']).map((c) => needNumeric(rows, c));
  if (!cols.length) throw new StatsError('En az bir sayısal değişken gerekli (variables).');
  const groupCol = params.group ? resolveColumn(rows, params.group) : null;
  const notes = [];
  const body = [];
  for (const col of cols) {
    for (const g of groupCol ? groupBy(rows, col, groupCol) : [{ name: '', values: numbers(rows, col) }]) {
      const w = shapiroWilk(g.values);
      const sk = skewKurt(g.values);
      const inRange = Math.abs(sk.skew) <= 1.5 && Math.abs(sk.kurt) <= 1.5;
      if (!w) notes.push(`${col}${g.name ? ` / ${g.name}` : ''}: Shapiro-Wilk hesaplanamadı (N 3–5000 arası ve değerler değişken olmalı).`);
      body.push([col, ...(groupCol ? [g.name] : []), g.values.length, w ? num(w.w) : '–', w ? pText(w.p) : '–', `${num(sk.skew)} (${num(sk.seSkew)})`, `${num(sk.kurt)} (${num(sk.seKurt)})`, w ? (w.p >= 0.05 ? 'normal' : inRange ? 'p<.05; çarpıklık/basıklık ±1.5 içinde' : 'normal değil') : '–']);
    }
  }
  return {
    title: 'Normallik testi',
    tables: [{ title: 'Shapiro-Wilk', columns: ['Değişken', ...(groupCol ? [groupCol] : []), 'N', 'W', 'p', 'Çarpıklık (SH)', 'Basıklık (SH)', 'Değerlendirme'], rows: body }],
    notes: [...notes, 'Büyük örneklemlerde Shapiro-Wilk küçük sapmaları da anlamlı bulur; grafik ve çarpıklık/basıklıkla birlikte değerlendir.'],
    apa: '',
    spss: `EXAMINE VARIABLES=${cols.map(spssName).join(' ')}${groupCol ? ` BY ${spssName(groupCol)}` : ''}\n  /PLOT NPPLOT HISTOGRAM /STATISTICS DESCRIPTIVES.`,
  };
}

const groupTable = (groups, extra = () => []) => groups.map((g) => [g.name, g.values.length, num(mean(g.values)), num(sd(g.values)), ...extra(g)]);

function twoGroups(rows, params) {
  const y = needNumeric(rows, params.dependent || listOf(params, ['variables'])[0]);
  const g = resolveColumn(rows, params.group);
  const groups = groupBy(rows, y, g).filter((x) => x.values.length > 0);
  if (groups.length !== 2) throw new StatsError(`"${g}" tam iki gruplu olmalı; ${groups.length} grup bulundu${groups.length > 2 ? ` (${groups.map((x) => x.name).slice(0, 10).join(', ')}). İkiden fazla grup için anova veya kruskal_wallis kullan` : ''}.`);
  return { y, g, groups };
}

function tTestIndependent(rows, params) {
  const { y, g, groups } = twoGroups(rows, params);
  const [a, b] = groups.map((x) => x.values);
  if (a.length < 2 || b.length < 2) throw new StatsError('Her grupta en az iki değer olmalı.');
  const lev = levene(groups);
  const diff = mean(a) - mean(b);
  const [va, vb] = [variance(a) / a.length, variance(b) / b.length];
  const dfS = a.length + b.length - 2;
  const pooled = Math.sqrt((ss(a) + ss(b)) / dfS);
  const seS = pooled * Math.sqrt(1 / a.length + 1 / b.length);
  const seW = Math.sqrt(va + vb);
  if (!seW) throw new StatsError('Gruplarda değişim yok; t değeri hesaplanamaz.');
  const dfW = (va + vb) ** 2 / (va ** 2 / (a.length - 1) + vb ** 2 / (b.length - 1));
  const line = (name, se, df) => {
    const t = diff / se;
    const c = tCrit(df) * se;
    return { t, df, p: tSf2(t, df), row: [name, num(t), num(df, 2), pText(tSf2(t, df)), num(diff), num(se), `[${num(diff - c)}, ${num(diff + c)}]`] };
  };
  const student = line('Varyanslar eşit (Student)', seS, dfS);
  const welch = line('Varyanslar eşit değil (Welch)', seW, dfW);
  const use = lev.p < 0.05 ? welch : student;
  const d = diff / pooled;
  return {
    title: `Bağımsız örneklem t-testi: ${y} / ${g}`,
    tables: [
      { title: 'Grup istatistikleri', columns: [g, 'N', 'Ort.', 'SS'], rows: groupTable(groups) },
      { title: "Levene varyans eşitliği testi", columns: ['F', 'sd1', 'sd2', 'p'], rows: [[num(lev.f), lev.df1, lev.df2, pText(lev.p)]] },
      { title: 't-testi', columns: ['Satır', 't', 'sd', 'p (2 yönlü)', 'Ort. farkı', 'SH', '%95 GA'], rows: [student.row, welch.row] },
      { title: 'Etki büyüklüğü', columns: ['Ölçü', 'Değer'], rows: [["Cohen's d", num(d)]] },
    ],
    notes: [`Levene ${pApa(lev.p)}: ${lev.p < 0.05 ? 'varyanslar eşit değil, Welch satırını' : 'varyanslar eşit sayılabilir, Student satırını'} raporla.`],
    apa: `${groups[0].name} (Ort. = ${num(mean(a), 2)}, SS = ${num(sd(a), 2)}) ile ${groups[1].name} (Ort. = ${num(mean(b), 2)}, SS = ${num(sd(b), 2)}) grupları arasındaki fark ${significant(use.p)}, t(${num(use.df, 2)}) = ${num(use.t, 2)}, ${pApa(use.p)}, d = ${num(d, 2)}.`,
    spss: `T-TEST GROUPS=${spssName(g)}(${spssValue(groups[0].name)} ${spssValue(groups[1].name)})\n  /VARIABLES=${spssName(y)}\n  /CRITERIA=CI(.95).`,
  };
}

function pairedColumns(rows, params) {
  const vars = listOf(params, ['variables']);
  if (vars.length !== 2) throw new StatsError('Tam iki sayısal değişken gerekli (variables).');
  const [a, b] = vars.map((c) => needNumeric(rows, c));
  const pairs = rows.map((r) => [toNumber(r[a]), toNumber(r[b])]).filter((p) => p[0] !== null && p[1] !== null);
  if (pairs.length < 3) throw new StatsError('En az üç tam çift gerekli.');
  return { a, b, x: pairs.map((p) => p[0]), y: pairs.map((p) => p[1]) };
}

function tTestPaired(rows, params) {
  const { a, b, x, y } = pairedColumns(rows, params);
  const d = x.map((v, i) => v - y[i]);
  const n = d.length;
  const se = sd(d) / Math.sqrt(n);
  if (!se) throw new StatsError('Farklarda değişim yok; t değeri hesaplanamaz.');
  const t = mean(d) / se;
  const p = tSf2(t, n - 1);
  const c = tCrit(n - 1) * se;
  return {
    title: `Eşleştirilmiş örneklem t-testi: ${a} – ${b}`,
    tables: [
      { title: 'Eşleştirilmiş istatistikler', columns: ['Değişken', 'N', 'Ort.', 'SS'], rows: groupTable([{ name: a, values: x }, { name: b, values: y }]) },
      { title: 't-testi', columns: ['Ort. fark', 'SS fark', 'SH', '%95 GA', 't', 'sd', 'p (2 yönlü)', 'r', "Cohen's d"], rows: [[num(mean(d)), num(sd(d)), num(se), `[${num(mean(d) - c)}, ${num(mean(d) + c)}]`, num(t), n - 1, pText(p), num(pearson(x, y)), num(mean(d) / sd(d))]] },
    ],
    notes: ['Varsayım: farklar normal dağılmalı. Dağılmıyorsa wilcoxon kullan.'],
    apa: `${a} (Ort. = ${num(mean(x), 2)}) ile ${b} (Ort. = ${num(mean(y), 2)}) arasındaki fark ${significant(p)}, t(${n - 1}) = ${num(t, 2)}, ${pApa(p)}, d = ${num(mean(d) / sd(d), 2)}.`,
    spss: `T-TEST PAIRS=${spssName(a)} WITH ${spssName(b)} (PAIRED)\n  /CRITERIA=CI(.95).`,
  };
}

function tTestOne(rows, params) {
  const col = needNumeric(rows, params.dependent || listOf(params, ['variables'])[0]);
  const mu = Number(params.test_value || 0);
  const x = numbers(rows, col);
  if (x.length < 2 || !sd(x)) throw new StatsError('En az iki farklı değer gerekli.');
  const se = sd(x) / Math.sqrt(x.length);
  const t = (mean(x) - mu) / se;
  const p = tSf2(t, x.length - 1);
  const c = tCrit(x.length - 1) * se;
  return {
    title: `Tek örneklem t-testi: ${col} (test değeri ${mu})`,
    tables: [{ title: 't-testi', columns: ['N', 'Ort.', 'SS', 't', 'sd', 'p (2 yönlü)', 'Ort. farkı', '%95 GA', "Cohen's d"], rows: [[x.length, num(mean(x)), num(sd(x)), num(t), x.length - 1, pText(p), num(mean(x) - mu), `[${num(mean(x) - mu - c)}, ${num(mean(x) - mu + c)}]`, num((mean(x) - mu) / sd(x))]] }],
    notes: [],
    apa: `${col} ortalaması (Ort. = ${num(mean(x), 2)}, SS = ${num(sd(x), 2)}) ile ${mu} arasındaki fark ${significant(p)}, t(${x.length - 1}) = ${num(t, 2)}, ${pApa(p)}.`,
    spss: `T-TEST /TESTVAL=${mu} /VARIABLES=${spssName(col)} /CRITERIA=CI(.95).`,
  };
}

function manyGroups(rows, params) {
  const y = needNumeric(rows, params.dependent || listOf(params, ['variables'])[0]);
  const g = resolveColumn(rows, params.group);
  const groups = groupBy(rows, y, g);
  if (groups.length < 2) throw new StatsError('En az iki grup gerekli.');
  if (groups.length > 30) throw new StatsError(`"${g}" içinde ${groups.length} grup var; en fazla 30 grup desteklenir.`);
  if (groups.some((x) => x.values.length < 2)) throw new StatsError(`Her grupta en az iki değer olmalı: ${groups.filter((x) => x.values.length < 2).map((x) => x.name).join(', ')}`);
  return { y, g, groups };
}

function anova(rows, params) {
  const { y, g, groups } = manyGroups(rows, params);
  const r = oneWay(groups);
  if (!r.msw) throw new StatsError('Gruplar içinde değişim yok; F değeri hesaplanamaz.');
  const lev = levene(groups);
  const total = r.between + r.within;
  const eta = r.between / total;
  const omega = Math.max(0, (r.between - r.df1 * r.msw) / (total + r.msw));
  // Welch
  const w = groups.map((x) => x.values.length / variance(x.values));
  const W = sum(w);
  const gm = sum(groups.map((x, i) => w[i] * mean(x.values))) / W;
  const k = groups.length;
  const lambda = sum(groups.map((x, i) => (1 - w[i] / W) ** 2 / (x.values.length - 1)));
  const fw = (sum(groups.map((x, i) => w[i] * (mean(x.values) - gm) ** 2)) / (k - 1)) / (1 + ((2 * (k - 2)) / (k * k - 1)) * lambda);
  const dfw = (k * k - 1) / (3 * lambda);
  const post = [];
  if (k > 2) {
    for (let i = 0; i < k; i++) {
      for (let j = i + 1; j < k; j++) {
        const [a, b] = [groups[i], groups[j]];
        const diff = mean(a.values) - mean(b.values);
        const se = Math.sqrt(r.msw * (1 / a.values.length + 1 / b.values.length));
        const pb = Math.min(1, (tSf2(diff / se, r.df2) * k * (k - 1)) / 2);
        post.push([`${a.name} – ${b.name}`, num(diff), num(se), pText(tukeySf((Math.abs(diff) / se) * Math.SQRT2, k, r.df2)), pText(pb)]);
      }
    }
  }
  return {
    title: `Tek yönlü ANOVA: ${y} / ${g}`,
    tables: [
      { title: 'Grup istatistikleri', columns: [g, 'N', 'Ort.', 'SS'], rows: groupTable(groups) },
      { title: 'Levene varyans homojenliği', columns: ['F', 'sd1', 'sd2', 'p'], rows: [[num(lev.f), lev.df1, lev.df2, pText(lev.p)]] },
      { title: 'ANOVA', columns: ['Kaynak', 'KT', 'sd', 'KO', 'F', 'p'], rows: [['Gruplar arası', num(r.between), r.df1, num(r.between / r.df1), num(r.f), pText(r.p)], ['Gruplar içi', num(r.within), r.df2, num(r.msw), '', ''], ['Toplam', num(total), r.df1 + r.df2, '', '', '']] },
      { title: 'Welch testi', columns: ['F', 'sd1', 'sd2', 'p'], rows: [[num(fw), k - 1, num(dfw, 2), pText(fSf(fw, k - 1, dfw))]] },
      { title: 'Etki büyüklüğü', columns: ['Ölçü', 'Değer'], rows: [['η²', num(eta)], ['ω²', num(omega)]] },
      ...(post.length ? [{ title: 'Çoklu karşılaştırmalar', columns: ['Çift', 'Ort. farkı', 'SH', 'p (Tukey HSD)', 'p (Bonferroni)'], rows: post }] : []),
    ],
    notes: [lev.p < 0.05 ? 'Levene anlamlı: varyanslar homojen değil. Welch satırını raporla; Tukey yerine SPSS\'te Games-Howell uygundur.' : 'Levene anlamlı değil: varyanslar homojen sayılabilir.', ...(r.p >= 0.05 && post.length ? ['F testi anlamlı değil; çoklu karşılaştırmaları yorumlama.'] : [])],
    apa: `${y} ortalamaları ${g} gruplarına göre karşılaştırıldığında fark ${significant(r.p)}, F(${r.df1}, ${r.df2}) = ${num(r.f, 2)}, ${pApa(r.p)}, η² = ${num(eta, 2)}.`,
    spss: `ONEWAY ${spssName(y)} BY ${spssName(g)}\n  /STATISTICS DESCRIPTIVES HOMOGENEITY WELCH\n  /POSTHOC=TUKEY BONFERRONI GH ALPHA(0.05).`,
  };
}

function mannWhitney(rows, params) {
  const { y, g, groups } = twoGroups(rows, params);
  const [a, b] = groups.map((x) => x.values);
  const all = [...a, ...b];
  const n = all.length;
  const { ranks: rk, tieSum } = ranks(all);
  const ra = sum(rk.slice(0, a.length));
  const ua = ra - (a.length * (a.length + 1)) / 2;
  const u = Math.min(ua, a.length * b.length - ua);
  const sigma = Math.sqrt(((a.length * b.length) / 12) * (n + 1 - tieSum / (n * (n - 1))));
  if (!sigma) throw new StatsError('Bütün değerler aynı; test hesaplanamaz.');
  const z = (u - (a.length * b.length) / 2) / sigma;
  const p = normSf2(z);
  const med = (v) => quantile(v.slice().sort((x, w) => x - w), 0.5);
  return {
    title: `Mann-Whitney U testi: ${y} / ${g}`,
    tables: [
      { title: 'Sıralar', columns: [g, 'N', 'Medyan', 'Sıra ort.', 'Sıra top.'], rows: [[groups[0].name, a.length, num(med(a)), num(ra / a.length, 2), num(ra, 1)], [groups[1].name, b.length, num(med(b)), num((sum(rk) - ra) / b.length, 2), num(sum(rk) - ra, 1)]] },
      { title: 'Test', columns: ['U', 'Z', 'p (asimptotik, 2 yönlü)', 'r'], rows: [[num(u, 1), num(z), pText(p), num(Math.abs(z) / Math.sqrt(n))]] },
    ],
    notes: n < 20 ? ['Örneklem küçük: SPSS\'teki kesin (exact) p değeri biraz farklı olabilir.'] : [],
    apa: `${groups[0].name} (Mdn = ${num(med(a), 2)}) ile ${groups[1].name} (Mdn = ${num(med(b), 2)}) arasındaki fark ${significant(p)}, U = ${num(u, 1)}, Z = ${num(z, 2)}, ${pApa(p)}, r = ${num(Math.abs(z) / Math.sqrt(n), 2)}.`,
    spss: `NPAR TESTS /M-W=${spssName(y)} BY ${spssName(g)}(${spssValue(groups[0].name)} ${spssValue(groups[1].name)}).`,
  };
}

function wilcoxon(rows, params) {
  const { a, b, x, y } = pairedColumns(rows, params);
  const d = y.map((v, i) => v - x[i]).filter((v) => v !== 0);
  const n = d.length;
  if (n < 1) throw new StatsError('Bütün farklar sıfır; test hesaplanamaz.');
  const { ranks: rk, tieSum } = ranks(d.map(Math.abs));
  const plus = sum(rk.filter((_, i) => d[i] > 0));
  const minus = (n * (n + 1)) / 2 - plus;
  const z = (Math.min(plus, minus) - (n * (n + 1)) / 4) / Math.sqrt((n * (n + 1) * (2 * n + 1)) / 24 - tieSum / 48);
  const p = normSf2(z);
  return {
    title: `Wilcoxon işaretli sıralar testi: ${b} – ${a}`,
    tables: [
      { title: 'Sıralar', columns: ['', 'N', 'Sıra top.'], rows: [[`Negatif (${b} < ${a})`, d.filter((v) => v < 0).length, num(minus, 1)], [`Pozitif (${b} > ${a})`, d.filter((v) => v > 0).length, num(plus, 1)], ['Eşit', x.length - n, '']] },
      { title: 'Test', columns: ['Z', 'p (asimptotik, 2 yönlü)', 'r'], rows: [[num(z), pText(p), num(Math.abs(z) / Math.sqrt(x.length))]] },
    ],
    notes: [],
    apa: `${a} ile ${b} ölçümleri arasındaki fark ${significant(p)}, Z = ${num(z, 2)}, ${pApa(p)}.`,
    spss: `NPAR TESTS /WILCOXON=${spssName(a)} WITH ${spssName(b)} (PAIRED).`,
  };
}

function kruskalWallis(rows, params) {
  const { y, g, groups } = manyGroups(rows, params);
  const all = groups.flatMap((x) => x.values);
  const n = all.length;
  const { ranks: rk, tieSum } = ranks(all);
  let at = 0;
  const sets = groups.map((x) => { const r = rk.slice(at, at + x.values.length); at += x.values.length; return { ...x, rankSum: sum(r) }; });
  const correction = 1 - tieSum / (n ** 3 - n);
  if (!correction) throw new StatsError('Bütün değerler aynı; test hesaplanamaz.');
  const h = ((12 / (n * (n + 1))) * sum(sets.map((s) => s.rankSum ** 2 / s.values.length)) - 3 * (n + 1)) / correction;
  const df = groups.length - 1;
  const p = chi2Sf(h, df);
  const post = [];
  const m = (groups.length * df) / 2;
  if (groups.length > 2) {
    for (let i = 0; i < sets.length; i++) {
      for (let j = i + 1; j < sets.length; j++) {
        const [a, b] = [sets[i], sets[j]];
        const diff = a.rankSum / a.values.length - b.rankSum / b.values.length;
        const z = diff / Math.sqrt(((n * (n + 1)) / 12 - tieSum / (12 * (n - 1))) * (1 / a.values.length + 1 / b.values.length));
        post.push([`${a.name} – ${b.name}`, num(diff, 2), num(z), pText(normSf2(z)), pText(Math.min(1, normSf2(z) * m))]);
      }
    }
  }
  return {
    title: `Kruskal-Wallis testi: ${y} / ${g}`,
    tables: [
      { title: 'Sıralar', columns: [g, 'N', 'Medyan', 'Sıra ort.'], rows: sets.map((s) => [s.name, s.values.length, num(quantile(s.values.slice().sort((a, b) => a - b), 0.5)), num(s.rankSum / s.values.length, 2)]) },
      { title: 'Test', columns: ['H', 'sd', 'p', 'ε²'], rows: [[num(h), df, pText(p), num(h / (n - 1))]] },
      ...(post.length ? [{ title: 'İkili karşılaştırmalar (Dunn)', columns: ['Çift', 'Sıra ort. farkı', 'Z', 'p', 'p (Bonferroni)'], rows: post }] : []),
    ],
    notes: p >= 0.05 && post.length ? ['Genel test anlamlı değil; ikili karşılaştırmaları yorumlama.'] : [],
    apa: `${y} dağılımları ${g} gruplarına göre karşılaştırıldığında fark ${significant(p)}, H(${df}) = ${num(h, 2)}, ${pApa(p)}.`,
    spss: `NPTESTS /INDEPENDENT TEST (${spssName(y)}) GROUP (${spssName(g)}) KRUSKAL_WALLIS(COMPARE=PAIRWISE).`,
  };
}

function correlation(rows, params) {
  let cols = listOf(params, ['variables']).map((c) => needNumeric(rows, c));
  if (!cols.length) cols = columnNames(rows).filter((c) => isNumericColumn(rows, c)).slice(0, 12);
  if (cols.length < 2) throw new StatsError('En az iki sayısal değişken gerekli.');
  const spearman = /spear/i.test(params.method || '');
  const body = [];
  const cells = cols.map(() => cols.map(() => '1'));
  let tests = [];
  for (let i = 0; i < cols.length; i++) {
    for (let j = i + 1; j < cols.length; j++) {
      const pairs = rows.map((r) => [toNumber(r[cols[i]]), toNumber(r[cols[j]])]).filter((p) => p[0] !== null && p[1] !== null);
      let x = pairs.map((p) => p[0]);
      let y = pairs.map((p) => p[1]);
      if (spearman) { x = ranks(x).ranks; y = ranks(y).ranks; }
      const r = pairs.length > 2 ? pearson(x, y) : NaN;
      const df = pairs.length - 2;
      const p = Number.isNaN(r) ? NaN : Math.abs(r) === 1 ? 0 : tSf2(r * Math.sqrt(df / (1 - r * r)), df);
      const text = `${num(r)}${p < 0.01 ? '**' : p < 0.05 ? '*' : ''}`;
      cells[i][j] = text;
      cells[j][i] = text;
      tests.push({ i, j, r, p, n: pairs.length });
      body.push([`${cols[i]} – ${cols[j]}`, num(r), pText(p), pairs.length]);
    }
  }
  tests = tests.filter((t) => !Number.isNaN(t.r)).sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
  const top = tests[0];
  const symbol = spearman ? 'rs' : 'r';
  return {
    title: spearman ? 'Spearman sıra korelasyonu' : 'Pearson korelasyonu',
    tables: [
      { title: 'Korelasyon matrisi', columns: ['', ...cols], rows: cols.map((c, i) => [c, ...cells[i]]) },
      { title: 'Çiftler', columns: ['Çift', symbol, 'p (2 yönlü)', 'N'], rows: body.slice(0, 66) },
    ],
    notes: ['* p < .05, ** p < .01. Korelasyon nedensellik göstermez.'],
    apa: top ? `En güçlü ilişki ${cols[top.i]} ile ${cols[top.j]} arasındadır ve ${significant(top.p)}, ${symbol}(${top.n - 2}) = ${num(top.r, 2)}, ${pApa(top.p)}.` : '',
    spss: spearman ? `NONPAR CORR /VARIABLES=${cols.map(spssName).join(' ')} /PRINT=SPEARMAN TWOTAIL NOSIG.` : `CORRELATIONS /VARIABLES=${cols.map(spssName).join(' ')} /PRINT=TWOTAIL NOSIG.`,
  };
}

/** Turns predictors into numeric columns; a text column becomes 0/1 columns against its first category */
function designMatrix(rows, predictors) {
  const parts = predictors.map((name) => {
    const col = resolveColumn(rows, name);
    if (isNumericColumn(rows, col)) return { col, terms: [{ name: col, get: (r) => toNumber(r[col]) }] };
    const cats = [...new Set(rows.filter((r) => !isMissing(r[col])).map((r) => label(r[col])))].sort((a, b) => a.localeCompare(b, 'tr', { numeric: true }));
    if (cats.length < 2 || cats.length > 12) throw new StatsError(`"${col}" kategorik yordayıcı olarak 2–12 kategori içermeli (${cats.length} bulundu).`);
    return { col, reference: cats[0], terms: cats.slice(1).map((c) => ({ name: `${col}=${c}`, get: (r) => (isMissing(r[col]) ? null : Number(label(r[col]) === c)) })) };
  });
  return { terms: parts.flatMap((p) => p.terms), notes: parts.filter((p) => p.reference !== undefined).map((p) => `${p.col}: referans kategori "${p.reference}".`), cols: parts.map((p) => p.col) };
}

function regression(rows, params) {
  const yCol = needNumeric(rows, params.dependent);
  const predictors = listOf(params, ['predictors', 'variables']).filter((c) => c !== yCol);
  if (!predictors.length) throw new StatsError('En az bir yordayıcı gerekli (predictors).');
  const { terms, notes, cols } = designMatrix(rows, predictors);
  const data = rows.map((r) => ({ y: toNumber(r[yCol]), x: terms.map((t) => t.get(r)) })).filter((d) => d.y !== null && d.x.every((v) => v !== null));
  const n = data.length;
  const k = terms.length;
  if (n <= k + 1) throw new StatsError(`Tam gözlem sayısı (${n}) yordayıcı sayısına göre yetersiz.`);
  const y = data.map((d) => d.y);
  const xs = terms.map((_, j) => data.map((d) => d.x[j]));
  const flat = terms.filter((_, j) => !ss(xs[j]));
  if (flat.length || !ss(y)) throw new StatsError(`Sabit değişken var: ${flat.map((t) => t.name).join(', ') || yCol}`);
  const inv = inverse(xs.map((a) => xs.map((b) => pearson(a, b))));
  if (!inv) throw new StatsError('Yordayıcılar arasında tam çoklu doğrusal bağlantı var; birini çıkar.');
  const ry = xs.map((a) => pearson(a, y));
  const beta = inv.map((r) => sum(r.map((v, j) => v * ry[j])));
  const r2 = Math.max(0, Math.min(1, sum(beta.map((b, j) => b * ry[j]))));
  const sst = ss(y);
  const dfE = n - k - 1;
  const mse = ((1 - r2) * sst) / dfE;
  const f = r2 / k / ((1 - r2) / dfE);
  const pF = fSf(f, k, dfE);
  const b = beta.map((v, j) => v * Math.sqrt(sst / ss(xs[j])));
  const se = beta.map((_, j) => Math.sqrt((mse * inv[j][j]) / ss(xs[j])));
  const means = xs.map((x) => mean(x));
  const b0 = mean(y) - sum(b.map((v, j) => v * means[j]));
  let q = 1 / n;
  for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) q += (means[i] * means[j] * inv[i][j]) / Math.sqrt(ss(xs[i]) * ss(xs[j]));
  const se0 = Math.sqrt(mse * q);
  const crit = tCrit(dfE);
  const line = (name, coef, err, std, vif) => {
    const t = coef / err;
    return [name, num(coef), num(err), std, num(t), pText(tSf2(t, dfE)), `[${num(coef - crit * err)}, ${num(coef + crit * err)}]`, vif];
  };
  const residuals = data.map((d) => d.y - b0 - sum(b.map((v, j) => v * d.x[j])));
  const dw = sum(residuals.slice(1).map((e, i) => (e - residuals[i]) ** 2)) / sum(residuals.map((e) => e * e));
  const sw = shapiroWilk(residuals);
  const maxVif = Math.max(...inv.map((r, j) => r[j]));
  return {
    title: `Doğrusal regresyon: ${yCol}`,
    tables: [
      { title: 'Model özeti', columns: ['N', 'R', 'R²', 'Düz. R²', 'Tahminin SH', 'Durbin-Watson'], rows: [[n, num(Math.sqrt(r2)), num(r2), num(1 - ((1 - r2) * (n - 1)) / dfE), num(Math.sqrt(mse)), num(dw)]] },
      { title: 'ANOVA', columns: ['F', 'sd1', 'sd2', 'p'], rows: [[num(f), k, dfE, pText(pF)]] },
      { title: 'Katsayılar', columns: ['Terim', 'B', 'SH', 'β', 't', 'p', '%95 GA', 'VIF'], rows: [line('(Sabit)', b0, se0, '', ''), ...terms.map((t, j) => line(t.name, b[j], se[j], num(beta[j]), num(inv[j][j], 2)))] },
    ],
    notes: [...notes, ...(rows.length > n ? [`${rows.length - n} satır eksik değer nedeniyle dışarıda kaldı.`] : []), ...(maxVif > 10 ? ['VIF 10\'un üzerinde: çoklu bağlantı sorunu var.'] : []), ...(sw ? [`Artıkların normalliği: Shapiro-Wilk W = ${num(sw.w)}, ${pApa(sw.p)}.`] : [])],
    apa: `Model ${significant(pF)}, F(${k}, ${dfE}) = ${num(f, 2)}, ${pApa(pF)}, R² = ${num(r2, 2)}, düzeltilmiş R² = ${num(1 - ((1 - r2) * (n - 1)) / dfE, 2)}.`,
    spss: `REGRESSION\n  /STATISTICS COEFF OUTS CI(95) R ANOVA COLLIN TOL\n  /DEPENDENT ${spssName(yCol)}\n  /METHOD=ENTER ${cols.map(spssName).join(' ')}\n  /RESIDUALS DURBIN.`,
  };
}

function logistic(rows, params) {
  const yCol = resolveColumn(rows, params.dependent);
  const cats = [...new Set(rows.filter((r) => !isMissing(r[yCol])).map((r) => label(r[yCol])))].sort((a, b) => a.localeCompare(b, 'tr', { numeric: true }));
  if (cats.length !== 2) throw new StatsError(`"${yCol}" tam iki kategorili olmalı (${cats.length} bulundu).`);
  const predictors = listOf(params, ['predictors', 'variables']).filter((c) => c !== yCol);
  if (!predictors.length) throw new StatsError('En az bir yordayıcı gerekli (predictors).');
  const { terms, notes, cols } = designMatrix(rows, predictors);
  const raw = rows.filter((r) => !isMissing(r[yCol])).map((r) => ({ y: Number(label(r[yCol]) === cats[1]), x: terms.map((t) => t.get(r)) })).filter((d) => d.x.every((v) => v !== null));
  const n = raw.length;
  const k = terms.length + 1;
  if (n <= k) throw new StatsError('Tam gözlem sayısı yetersiz.');
  // Fitted on standardised predictors for stability, then converted back
  const ms = terms.map((_, j) => mean(raw.map((d) => d.x[j])));
  const sds = terms.map((_, j) => sd(raw.map((d) => d.x[j])));
  if (sds.some((s) => !s)) throw new StatsError(`Sabit değişken var: ${terms.filter((_, j) => !sds[j]).map((t) => t.name).join(', ')}`);
  const X = raw.map((d) => [1, ...d.x.map((v, j) => (v - ms[j]) / sds[j])]);
  let b = new Array(k).fill(0);
  let cov = null;
  let converged = false;
  const prob = (x) => 1 / (1 + Math.exp(-sum(x.map((v, j) => v * b[j]))));
  for (let iter = 0; iter < 60 && !converged; iter++) {
    const H = b.map(() => new Array(k).fill(0));
    const grad = new Array(k).fill(0);
    X.forEach((x, i) => {
      const p = prob(x);
      const w = p * (1 - p);
      for (let r = 0; r < k; r++) {
        grad[r] += x[r] * (raw[i].y - p);
        for (let c = 0; c < k; c++) H[r][c] += w * x[r] * x[c];
      }
    });
    cov = inverse(H);
    if (!cov) break;
    const step = cov.map((r) => sum(r.map((v, j) => v * grad[j])));
    b = b.map((v, j) => v + step[j]);
    converged = Math.max(...step.map(Math.abs)) < 1e-9;
  }
  if (!converged || b.some((v) => Math.abs(v) > 30)) throw new StatsError('Model yakınsamadı: yordayıcılar iki grubu tam ayırıyor (perfect separation) ya da birbirine çok bağlı.');
  const ll = sum(X.map((x, i) => { const p = Math.min(1 - 1e-15, Math.max(1e-15, prob(x))); return raw[i].y ? Math.log(p) : Math.log(1 - p); }));
  const ones = sum(raw.map((d) => d.y));
  const ll0 = ones * Math.log(ones / n) + (n - ones) * Math.log(1 - ones / n);
  const chi = 2 * (ll - ll0);
  const pModel = chi2Sf(chi, k - 1);
  const cox = 1 - Math.exp((2 * (ll0 - ll)) / n);
  const nagel = cox / (1 - Math.exp((2 * ll0) / n));
  const coef = [b[0] - sum(terms.map((_, j) => (b[j + 1] * ms[j]) / sds[j])), ...terms.map((_, j) => b[j + 1] / sds[j])];
  const grad0 = [1, ...terms.map((_, j) => -ms[j] / sds[j])];
  const se = [Math.sqrt(sum(grad0.map((g, i) => sum(grad0.map((h, j) => g * h * cov[i][j]))))), ...terms.map((_, j) => Math.sqrt(cov[j + 1][j + 1]) / sds[j])];
  const hit = [[0, 0], [0, 0]];
  X.forEach((x, i) => { hit[raw[i].y][Number(prob(x) >= 0.5)] += 1; });
  return {
    title: `İkili lojistik regresyon: ${yCol} (olay: ${cats[1]})`,
    tables: [
      { title: 'Model', columns: ['N', '−2LL', 'χ²', 'sd', 'p', 'Cox-Snell R²', 'Nagelkerke R²'], rows: [[n, num(-2 * ll), num(chi), k - 1, pText(pModel), num(cox), num(nagel)]] },
      { title: 'Katsayılar', columns: ['Terim', 'B', 'SH', 'Wald', 'p', 'Exp(B)', '%95 GA Exp(B)'], rows: ['(Sabit)', ...terms.map((t) => t.name)].map((name, j) => [name, num(coef[j]), num(se[j]), num((coef[j] / se[j]) ** 2), pText(normSf2(coef[j] / se[j])), num(Math.exp(coef[j])), j ? `[${num(Math.exp(coef[j] - 1.959964 * se[j]))}, ${num(Math.exp(coef[j] + 1.959964 * se[j]))}]` : '']) },
      { title: 'Sınıflama (kesme .50)', columns: ['Gözlenen', `Tahmin ${cats[0]}`, `Tahmin ${cats[1]}`, 'Doğru %'], rows: [0, 1].map((g) => [cats[g], hit[g][0], hit[g][1], num((100 * hit[g][g]) / (hit[g][0] + hit[g][1]), 1)]).concat([['Toplam', '', '', num((100 * (hit[0][0] + hit[1][1])) / n, 1)]]) },
    ],
    notes,
    apa: `Lojistik regresyon modeli ${significant(pModel)}, χ²(${k - 1}, N = ${n}) = ${num(chi, 2)}, ${pApa(pModel)}, Nagelkerke R² = ${num(nagel, 2)}.`,
    spss: `LOGISTIC REGRESSION VARIABLES ${spssName(yCol)}\n  /METHOD=ENTER ${cols.map(spssName).join(' ')}\n  /PRINT=CI(95) GOODFIT.`,
  };
}

function completeMatrix(rows, params, min) {
  const cols = listOf(params, ['variables']).map((c) => needNumeric(rows, c));
  if (cols.length < min) throw new StatsError(`En az ${min} sayısal madde gerekli (variables).`);
  const data = rows.map((r) => cols.map((c) => toNumber(r[c]))).filter((r) => r.every((v) => v !== null));
  if (data.length < 3) throw new StatsError('Eksiksiz satır sayısı yetersiz.');
  const items = cols.map((_, j) => data.map((r) => r[j]));
  const flat = cols.filter((_, j) => !ss(items[j]));
  if (flat.length) throw new StatsError(`Sabit madde var: ${flat.join(', ')}`);
  return { cols, data, items };
}

function reliability(rows, params) {
  const { cols, data, items } = completeMatrix(rows, params, 2);
  const alphaOf = (idx) => {
    const totals = data.map((r) => sum(idx.map((j) => r[j])));
    return (idx.length / (idx.length - 1)) * (1 - sum(idx.map((j) => variance(items[j]))) / variance(totals));
  };
  const allIdx = cols.map((_, j) => j);
  const alpha = alphaOf(allIdx);
  const body = cols.map((c, j) => {
    const rest = allIdx.filter((i) => i !== j);
    return [c, num(mean(items[j])), num(sd(items[j])), num(pearson(items[j], data.map((r) => sum(rest.map((i) => r[i]))))), rest.length > 1 ? num(alphaOf(rest)) : '–'];
  });
  const grade = alpha >= 0.9 ? 'mükemmel' : alpha >= 0.8 ? 'iyi' : alpha >= 0.7 ? 'kabul edilebilir' : alpha >= 0.6 ? 'sorgulanabilir' : 'düşük';
  return {
    title: 'Güvenirlik analizi (Cronbach alfa)',
    tables: [
      { title: 'Güvenirlik', columns: ["Cronbach's α", 'Madde', 'N'], rows: [[num(alpha), cols.length, data.length]] },
      { title: 'Madde istatistikleri', columns: ['Madde', 'Ort.', 'SS', 'Düz. madde-toplam r', 'Madde silinirse α'], rows: body },
    ],
    notes: body.some((r) => Number(r[3]) < 0) ? ['Negatif madde-toplam korelasyonu var: ters kodlanması gereken madde olabilir.'] : [],
    apa: `Ölçeğin iç tutarlılığı ${grade} düzeydedir (${cols.length} madde, α = ${num(alpha, 2)}).`,
    spss: `RELIABILITY /VARIABLES=${cols.map(spssName).join(' ')}\n  /SCALE('Ölçek') ALL /MODEL=ALPHA\n  /STATISTICS=DESCRIPTIVE SCALE /SUMMARY=TOTAL.`,
  };
}

function factor(rows, params) {
  const { cols, data, items } = completeMatrix(rows, params, 3);
  const p = cols.length;
  const n = data.length;
  const R = items.map((a) => items.map((b) => pearson(a, b)));
  const eig = eigenSymmetric(R);
  const inv = inverse(R);
  const notes = [];
  const tables = [];
  if (inv) {
    let r2 = 0;
    let q2 = 0;
    for (let i = 0; i < p; i++) for (let j = 0; j < p; j++) if (i !== j) { r2 += R[i][j] ** 2; q2 += (inv[i][j] / Math.sqrt(inv[i][i] * inv[j][j])) ** 2; }
    const kmo = r2 / (r2 + q2);
    const logDet = sum(eig.map((e) => Math.log(Math.max(1e-300, e.value))));
    const chi = -(n - 1 - (2 * p + 5) / 6) * logDet;
    const df = (p * (p - 1)) / 2;
    tables.push({ title: 'KMO ve Bartlett', columns: ['KMO', 'Bartlett χ²', 'sd', 'p'], rows: [[num(kmo), num(chi), df, pText(chi2Sf(chi, df))]] });
    if (kmo < 0.6) notes.push('KMO .60\'ın altında: veri faktör analizine pek uygun değil.');
  } else {
    notes.push('Korelasyon matrisi tekil; KMO ve Bartlett hesaplanamadı.');
  }
  const wanted = Number(params.factors) || 0;
  const k = Math.max(1, Math.min(p, wanted || eig.filter((e) => e.value > 1).length));
  let cum = 0;
  tables.push({ title: 'Açıklanan toplam varyans', columns: ['Bileşen', 'Özdeğer', '% varyans', 'Birikimli %'], rows: eig.map((e, i) => { cum += (100 * e.value) / p; return [i + 1, num(e.value), num((100 * e.value) / p, 2), num(cum, 2)]; }) });
  let loadings = cols.map((_, i) => eig.slice(0, k).map((e) => e.vector[i] * Math.sqrt(Math.max(0, e.value))));
  if (k > 1) loadings = varimax(loadings);
  // Each component points in the direction of most of its loadings, strongest component first
  const order = loadings[0].map((_, f) => ({ f, size: sum(loadings.map((r) => r[f] ** 2)), sign: sum(loadings.map((r) => r[f])) < 0 ? -1 : 1 })).sort((a, b) => b.size - a.size);
  loadings = loadings.map((r) => order.map((o) => o.sign * r[o.f]));
  tables.push({ title: k > 1 ? 'Döndürülmüş bileşen matrisi (Varimax)' : 'Bileşen matrisi', columns: ['Madde', ...order.map((_, i) => `B${i + 1}`), 'Ortak varyans'], rows: cols.map((c, i) => [c, ...loadings[i].map((v) => num(v)), num(sum(loadings[i].map((v) => v * v)))]) });
  if (n < p * 5) notes.push(`Gözlem/madde oranı düşük (${n}/${p}); en az 5–10 kat gözlem önerilir.`);
  return {
    title: 'Açımlayıcı faktör analizi (temel bileşenler)',
    tables,
    notes: [...notes, wanted ? '' : 'Bileşen sayısı özdeğer > 1 ölçütüyle seçildi.'].filter(Boolean),
    apa: `${p} madde ${k} bileşende toplandı ve toplam varyansın %${num((100 * sum(eig.slice(0, k).map((e) => e.value))) / p, 1)}'ini açıkladı.`,
    spss: `FACTOR /VARIABLES ${cols.map(spssName).join(' ')}\n  /PRINT INITIAL KMO EXTRACTION ROTATION\n  /CRITERIA ${wanted ? `FACTORS(${k})` : 'MINEIGEN(1)'} ITERATE(25)\n  /EXTRACTION PC /ROTATION VARIMAX.`,
  };
}

const ANALYSES = {
  describe,
  frequencies,
  crosstab,
  normality,
  t_test_one: tTestOne,
  t_test_independent: tTestIndependent,
  t_test_paired: tTestPaired,
  anova,
  mann_whitney: mannWhitney,
  wilcoxon,
  kruskal_wallis: kruskalWallis,
  correlation,
  regression,
  logistic_regression: logistic,
  reliability,
  factor,
};

/** Column list with type, fill and distinct values: what an analyst looks at first */
function profileRows(rows) {
  return columnNames(rows).slice(0, 80).map((c) => {
    const filled = rows.filter((r) => !isMissing(r[c]));
    const distinct = new Set(filled.slice(0, 20000).map((r) => label(r[c])));
    const numeric = isNumericColumn(rows, c);
    return { name: c, type: numeric ? 'sayısal' : 'metin', missing: rows.length - filled.length, distinct: distinct.size, sample: [...distinct].slice(0, 4).map((s) => s.slice(0, 30)) };
  });
}

function matches(row, filter) {
  const v = row[filter.column];
  const num1 = toNumber(v);
  const num2 = toNumber(filter.value);
  const both = num1 !== null && num2 !== null;
  switch (filter.op) {
    case '=': return both ? num1 === num2 : label(v ?? '') === label(filter.value ?? '');
    case '!=': return both ? num1 !== num2 : label(v ?? '') !== label(filter.value ?? '');
    case '>': return both && num1 > num2;
    case '>=': return both && num1 >= num2;
    case '<': return both && num1 < num2;
    case '<=': return both && num1 <= num2;
    default: throw new StatsError(`Bilinmeyen filtre işlemi: ${filter.op}`);
  }
}

function applyFilters(rows, filters) {
  if (!Array.isArray(filters) || !filters.length) return rows;
  const clean = filters.map((f) => ({ column: resolveColumn(rows, f.column), op: String(f.op || '='), value: f.value }));
  return rows.filter((r) => clean.every((f) => matches(r, f)));
}

function analyze(allRows, params = {}) {
  if (!Array.isArray(allRows) || !allRows.length) throw new StatsError('Veri boş.');
  const fn = Object.prototype.hasOwnProperty.call(ANALYSES, params.analysis) ? ANALYSES[params.analysis] : null;
  if (!fn) throw new StatsError(`Bilinmeyen analiz: ${params.analysis}. Seçenekler: ${Object.keys(ANALYSES).join(', ')}`);
  const rows = applyFilters(allRows, params.filters);
  if (!rows.length) throw new StatsError('Filtreden sonra satır kalmadı.');
  const result = fn(rows, params);
  if (rows.length !== allRows.length) result.notes.unshift(`Filtre uygulandı: ${allRows.length} satırın ${rows.length} tanesi kullanıldı.`);
  return result;
}

function toMarkdown(result) {
  const cell = (v) => String(v).replace(/\|/g, '/');
  const parts = [`### ${result.title}`];
  for (const t of result.tables) {
    parts.push(`**${t.title}**\n| ${t.columns.map(cell).join(' | ')} |\n|${t.columns.map(() => '---').join('|')}|\n${t.rows.map((r) => `| ${r.map(cell).join(' | ')} |`).join('\n')}`);
  }
  if (result.notes.length) parts.push(`Notlar: ${result.notes.join(' ')}`);
  if (result.apa) parts.push(`APA: ${result.apa}`);
  if (result.spss) parts.push(`SPSS sözdizimi:\n\`\`\`\n${result.spss}\n\`\`\``);
  return parts.join('\n\n');
}

module.exports = {
  ANALYSIS_NAMES: Object.keys(ANALYSES),
  StatsError,
  analyze,
  profileRows,
  applyFilters,
  toMarkdown,
  toNumber,
  isNumericColumn,
  columnNames,
  quantile,
  _dist: { tSf2, fSf, chi2Sf, normCdf, tukeySf, shapiroWilk, tCrit },
};
