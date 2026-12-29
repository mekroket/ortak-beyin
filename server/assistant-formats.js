'use strict';

/**
 * File formats for the assistant, without npm packages.
 * Reads tables from Excel (.xlsx), SPSS (.sav, .zsav), CSV/TSV and JSON/JSONL; writes Word and HTML documents.
 */

const zlib = require('node:zlib');
const { extractZipEntries } = require('./intelligence');
const { createZipBuffer, parseImportedDataText } = require('./datasets');

const MAX_ROWS = 200000;

class FormatError extends Error {}

// ---------------------------------------------------------------------------
// Excel
// ---------------------------------------------------------------------------
const XML_ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function unescapeXml(s) {
  return String(s).replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (m, dec, hex, name) => {
    if (name) return XML_ENTITIES[name] ?? m;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

function xmlText(xml) {
  // Phonetic hints (rPh) repeat the text and are left out
  return [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)].map((m) => unescapeXml(m[1] || '')).join('');
}

function attr(tag, name) {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? unescapeXml(m[1]) : '';
}

function columnIndex(ref) {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

function excelDate(serial, date1904) {
  const ms = Math.round((serial - (date1904 ? 24107 : 25569)) * 86400000);
  const iso = new Date(ms).toISOString();
  return Number.isInteger(serial) ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
}

/** The first filled row becomes the header; empty or repeated names get a usable one */
function gridToRows(grid) {
  const start = grid.findIndex((r) => r && r.some((v) => v !== null && v !== undefined && v !== ''));
  if (start < 0) return [];
  const width = Math.max(...grid.slice(start, start + 1000).map((r) => (r ? r.length : 0)));
  const used = new Set();
  const names = Array.from({ length: width }, (_, i) => {
    const base = String(grid[start][i] ?? '').trim() || `Sütun ${i + 1}`;
    let name = base;
    for (let k = 2; used.has(name); k++) name = `${base} (${k})`;
    used.add(name);
    return name;
  });
  const rows = [];
  for (const line of grid.slice(start + 1)) {
    if (!line || line.every((v) => v === null || v === undefined || v === '')) continue;
    rows.push(Object.fromEntries(names.map((n, i) => [n, line[i] ?? null])));
    if (rows.length >= MAX_ROWS) break;
  }
  return rows;
}

function readXlsx(buffer, wantedSheet = '') {
  let entries;
  try { entries = extractZipEntries(buffer); } catch { throw new FormatError('Excel dosyası okunamadı: dosya bozuk veya eski .xls biçiminde. .xlsx olarak kaydedip tekrar dene.'); }
  const file = (name) => { const e = entries.find((x) => x.filename.replace(/^\//, '') === name); return e ? e.data.toString('utf8') : ''; };
  const workbook = file('xl/workbook.xml');
  if (!workbook) throw new FormatError('Bu dosya bir Excel çalışma kitabı değil.');
  const rels = Object.fromEntries([...file('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].map((m) => [attr(m[0], 'Id'), attr(m[0], 'Target')]));
  const sheets = [...workbook.matchAll(/<sheet\b[^>]*>/g)].map((m) => ({ name: attr(m[0], 'name'), target: rels[attr(m[0], 'r:id')] || '' }));
  if (!sheets.length) throw new FormatError('Excel dosyasında sayfa yok.');
  const sheet = wantedSheet ? sheets.find((s) => s.name.toLowerCase() === String(wantedSheet).toLowerCase()) : sheets[0];
  if (!sheet) throw new FormatError(`"${wantedSheet}" adlı sayfa yok. Sayfalar: ${sheets.map((s) => s.name).join(', ')}`);

  const shared = [...file('xl/sharedStrings.xml').matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map((m) => xmlText(m[1] || ''));
  const styles = file('xl/styles.xml');
  const custom = Object.fromEntries([...styles.matchAll(/<numFmt\b[^>]*>/g)].map((m) => [attr(m[0], 'numFmtId'), attr(m[0], 'formatCode')]));
  const cellXfs = (/<cellXfs\b[\s\S]*?<\/cellXfs>/.exec(styles) || [''])[0];
  const isDate = [...cellXfs.matchAll(/<xf\b[^>]*>/g)].map((m) => {
    const id = Number(attr(m[0], 'numFmtId'));
    if ((id >= 14 && id <= 17) || id === 22) return true;
    return /[dy]/i.test(String(custom[id] || '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));
  });
  const date1904 = /<workbookPr\b[^>]*date1904="(?:1|true)"/.test(workbook);

  const xml = file(sheet.target.startsWith('/') ? sheet.target.slice(1) : `xl/${sheet.target}`);
  const grid = [];
  for (const row of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const at = Number(attr(row[1], 'r')) - 1;
    const index = at >= 0 ? at : grid.length;
    if (index > MAX_ROWS) break;
    const line = [];
    for (const c of (row[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(c[1], 'r');
      const col = ref ? columnIndex(ref) : line.length;
      if (col > 16383 || c[2] === undefined) continue;
      const type = attr(c[1], 't');
      const raw = (/<v\b[^>]*>([\s\S]*?)<\/v>/.exec(c[2]) || [])[1];
      let value = null;
      if (type === 'inlineStr') value = xmlText(c[2]);
      else if (raw === undefined) value = null;
      else if (type === 's') value = shared[Number(raw)] ?? '';
      else if (type === 'str') value = unescapeXml(raw);
      else if (type === 'b') value = raw === '1';
      else if (type === 'e') value = null;
      else if (type === 'd') value = raw;
      else value = isDate[Number(attr(c[1], 's') || 0)] ? excelDate(Number(raw), date1904) : Number(raw);
      line[col] = value;
    }
    grid[index] = line;
  }
  return { rows: gridToRows(grid), sheet: sheet.name, sheets: sheets.map((s) => s.name) };
}

// ---------------------------------------------------------------------------
// SPSS
// ---------------------------------------------------------------------------
const SPSS_DATE_FORMATS = new Set([20, 22, 23, 24, 38, 39]);
const SPSS_EPOCH_MS = Date.UTC(1582, 9, 14);

function decoderFor(codepage, name) {
  const wanted = name || ({ 65001: 'utf-8', 1254: 'windows-1254', 1252: 'windows-1252', 1250: 'windows-1250', 1251: 'windows-1251', 28599: 'iso-8859-9', 28591: 'iso-8859-1' }[codepage] || 'windows-1254');
  try { return new TextDecoder(wanted); } catch { return new TextDecoder('windows-1254'); }
}

/** SPSS system file: values, variable labels, value labels and user-missing values */
function readSav(buffer) {
  const magic = buffer.toString('latin1', 0, 4);
  if (magic !== '$FL2' && magic !== '$FL3') throw new FormatError('Bu dosya bir SPSS veri dosyası (.sav) değil.');
  const layout = buffer.readInt32LE(64);
  const le = layout === 2 || layout === 3;
  const i32 = (o) => (le ? buffer.readInt32LE(o) : buffer.readInt32BE(o));
  const f64 = (b, o) => (le ? b.readDoubleLE(o) : b.readDoubleBE(o));
  const compression = i32(72);
  const caseCount = i32(80);
  const bias = f64(buffer, 84);
  const dict = []; // one entry per 8 bytes of a case
  const labelSets = [];
  let codepage = 0;
  let encoding = '';
  let longNames = '';
  let longStrings = '';
  let pos = 176;
  for (;;) {
    const type = i32(pos);
    pos += 4;
    if (type === 999) { pos += 4; break; }
    if (type === 2) {
      const width = i32(pos);
      const hasLabel = i32(pos + 4);
      const missing = i32(pos + 8);
      const format = i32(pos + 12);
      const v = { width, format: (format >> 16) & 0xff, name: buffer.subarray(pos + 20, pos + 28), label: null, missing: [], range: null, labels: null };
      pos += 28;
      if (hasLabel) {
        const len = i32(pos);
        v.label = buffer.subarray(pos + 4, pos + 4 + len);
        pos += 4 + Math.ceil(len / 4) * 4;
      }
      const count = Math.abs(missing);
      for (let i = 0; i < count; i++) {
        if (width === 0) v.missing.push(f64(buffer, pos)); else v.missing.push(buffer.toString('latin1', pos, pos + 8).trimEnd());
        pos += 8;
      }
      if (missing < 0) v.range = v.missing.splice(0, 2);
      dict.push(v);
    } else if (type === 3) {
      const count = i32(pos);
      pos += 4;
      const labels = [];
      for (let i = 0; i < count; i++) {
        const len = buffer[pos + 8];
        labels.push([buffer.subarray(pos, pos + 8), buffer.subarray(pos + 9, pos + 9 + len)]);
        pos += 8 + Math.ceil((len + 1) / 8) * 8;
      }
      const vars = i32(pos + 4);
      const targets = [];
      for (let i = 0; i < vars; i++) targets.push(i32(pos + 8 + i * 4) - 1);
      pos += 8 + vars * 4;
      labelSets.push({ labels, targets });
    } else if (type === 6) {
      pos += 4 + i32(pos) * 80;
    } else if (type === 7) {
      const subtype = i32(pos);
      const size = i32(pos + 4) * i32(pos + 8);
      const start = pos + 12;
      if (subtype === 3) codepage = i32(start + 28);
      if (subtype === 13) longNames = buffer.subarray(start, start + size);
      if (subtype === 14) longStrings = buffer.toString('latin1', start, start + size);
      if (subtype === 20) encoding = buffer.toString('latin1', start, start + size).trim();
      pos = start + size;
    } else {
      throw new FormatError('SPSS dosyasının yapısı okunamadı.');
    }
  }

  const decoder = decoderFor(codepage, encoding);
  const text = (b) => decoder.decode(b).replace(/\0+$/, '').trimEnd();
  const names = new Map((longNames ? text(longNames) : '').split('\t').filter((x) => x.includes('=')).map((x) => [x.slice(0, x.indexOf('=')).toUpperCase(), x.slice(x.indexOf('=') + 1)]));
  const widths = new Map(longStrings.split(/\0*\t/).filter((x) => x.includes('=')).map((x) => [x.slice(0, x.indexOf('=')).toUpperCase(), parseInt(x.slice(x.indexOf('=') + 1), 10)]));
  for (const { labels, targets } of labelSets) {
    for (const t of targets) {
      if (!dict[t]) continue;
      dict[t].labels = labels.map(([raw, label]) => [dict[t].width === 0 ? f64(raw, 0) : text(raw), text(label)]);
    }
  }

  // Variables: where each starts in a case and how many pieces a very long text has
  const variables = [];
  for (let i = 0; i < dict.length; i++) {
    const v = dict[i];
    if (v.width < 0) continue;
    const short = text(v.name).toUpperCase();
    const pieces = [{ at: i, width: v.width }];
    const total = widths.get(short);
    if (total > 255) {
      let j = i + Math.ceil(v.width / 8);
      for (let n = 1; n < Math.ceil(total / 252) && dict[j]; n++) {
        pieces.push({ at: j, width: dict[j].width });
        j += Math.ceil(dict[j].width / 8);
      }
      i = j - 1;
    }
    variables.push({ ...v, pieces, name: names.get(short) || text(v.name), label: v.label ? text(v.label) : '' });
  }

  // Data: a case is dict.length slots of 8 bytes
  let data = buffer.subarray(pos);
  if (compression === 2) {
    const trailer = Number(le ? buffer.readBigInt64LE(pos + 8) : buffer.readBigInt64BE(pos + 8));
    const blocks = i32(trailer + 20);
    const parts = [];
    for (let i = 0; i < blocks; i++) {
      const o = trailer + 24 + i * 24;
      const from = Number(le ? buffer.readBigInt64LE(o + 8) : buffer.readBigInt64BE(o + 8));
      parts.push(zlib.inflateSync(buffer.subarray(from, from + i32(o + 20)), { maxOutputLength: 512 * 1024 * 1024 }));
    }
    data = Buffer.concat(parts);
  }
  const rows = [];
  const slots = new Array(dict.length);
  let p = 0;
  let codes = null;
  let code = 8;
  const SPACES = Buffer.alloc(8, 0x20);
  const nextSlot = () => {
    if (compression === 0) {
      if (p + 8 > data.length) return undefined;
      p += 8;
      return data.subarray(p - 8, p);
    }
    for (;;) {
      if (code === 8) {
        if (p + 8 > data.length) return undefined;
        codes = data.subarray(p, p + 8);
        p += 8;
        code = 0;
      }
      const c = codes[code];
      code += 1;
      if (c === 0) continue;
      if (c === 252) return undefined;
      if (c === 253) { p += 8; return p <= data.length ? data.subarray(p - 8, p) : undefined; }
      if (c === 254) return SPACES;
      if (c === 255) return null;
      return c - bias;
    }
  };
  const limit = caseCount >= 0 ? Math.min(caseCount, MAX_ROWS) : MAX_ROWS;
  reading: while (rows.length < limit && dict.length) {
    for (let i = 0; i < dict.length; i++) {
      const s = nextSlot();
      if (s === undefined) break reading;
      slots[i] = s;
    }
    const row = {};
    for (const v of variables) {
      if (v.width === 0) {
        const s = slots[v.at ?? v.pieces[0].at];
        let n = s === null ? null : typeof s === 'number' ? s : f64(s, 0);
        if (n !== null && (n === -Number.MAX_VALUE || v.missing.includes(n) || (v.range && n >= v.range[0] && n <= v.range[1]))) n = null;
        if (n !== null && SPSS_DATE_FORMATS.has(v.format)) {
          const d = new Date(SPSS_EPOCH_MS + n * 1000);
          n = Number.isNaN(d.getTime()) ? null : v.format === 22 ? d.toISOString().slice(0, 19).replace('T', ' ') : d.toISOString().slice(0, 10);
        }
        row[v.name] = n;
      } else {
        const bytes = Buffer.concat(v.pieces.map((piece) => {
          const all = slots.slice(piece.at, piece.at + Math.ceil(piece.width / 8)).map((s) => (Buffer.isBuffer(s) ? s : SPACES));
          return Buffer.concat(all).subarray(0, piece.width);
        }));
        const s = text(bytes);
        row[v.name] = s === '' || v.missing.includes(s) ? null : s;
      }
    }
    rows.push(row);
  }
  return { rows, variables: variables.map((v) => ({ name: v.name, label: v.label, valueLabels: v.labels || [] })) };
}

// ---------------------------------------------------------------------------
// Any table
// ---------------------------------------------------------------------------
const TABLE_EXTENSIONS = ['.xlsx', '.xlsm', '.sav', '.zsav', '.csv', '.tsv', '.json', '.jsonl', '.ndjson'];

function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return new TextDecoder('windows-1254').decode(buffer); }
}

function readTable(buffer, filename, { sheet = '' } = {}) {
  const ext = (/\.[a-z0-9]+$/i.exec(filename) || [''])[0].toLowerCase();
  if (ext === '.xlsx' || ext === '.xlsm') return readXlsx(buffer, sheet);
  if (ext === '.sav' || ext === '.zsav') return readSav(buffer);
  if (ext === '.xls') throw new FormatError('Eski .xls biçimi okunamıyor. Dosyayı Excel\'de .xlsx olarak kaydedip tekrar yükle.');
  if (!TABLE_EXTENSIONS.includes(ext) && ext !== '.txt') throw new FormatError(`"${ext || filename}" bir tablo dosyası değil. Desteklenenler: ${TABLE_EXTENSIONS.join(', ')}`);
  const text = decodeText(buffer);
  let rows;
  try {
    rows = parseImportedDataText(ext === '.tsv' ? text.split('\n').map((l) => l.split('\t').map((c) => (/[",;\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\n') : text, ['.csv', '.tsv', '.txt'].includes(ext) ? 'csv' : ext === '.json' ? 'json' : '');
  } catch (err) {
    throw new FormatError(`Dosya okunamadı: ${err.message}`);
  }
  return { rows: rows.slice(0, MAX_ROWS) };
}

// ---------------------------------------------------------------------------
// Markdown -> document model -> HTML / Word
// ---------------------------------------------------------------------------
function parseMarkdown(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  const splitRow = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      const code = [];
      for (i += 1; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) code.push(lines[i]);
      blocks.push({ type: 'code', text: code.join('\n') });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) { blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].replace(/\s+#+$/, '') }); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { blocks.push({ type: 'rule' }); continue; }
    if (line.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] || '')) {
      const rows = [splitRow(line)];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(splitRow(lines[i]));
      i -= 1;
      blocks.push({ type: 'table', header: rows[0], rows: rows.slice(1) });
      continue;
    }
    const image = /^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/.exec(line);
    if (image) { blocks.push({ type: 'image', alt: image[1], src: image[2] }); continue; }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) { blocks.push({ type: 'item', ordered: /\d/.test(item[2]), marker: item[2], depth: Math.min(4, Math.floor(item[1].length / 2)), text: item[3] }); continue; }
    if (/^\s*>/.test(line)) { blocks.push({ type: 'quote', text: line.replace(/^\s*>\s?/, '') }); continue; }
    const para = [line.trim()];
    while (i + 1 < lines.length && lines[i + 1].trim() && !/^\s*([-*+]\s|\d+[.)]\s|#{1,6}\s|>|```|~~~|\||!\[)/.test(lines[i + 1])) para.push(lines[(i += 1)].trim());
    blocks.push({ type: 'paragraph', text: para.join(' ') });
  }
  return blocks;
}

/** **bold**, *italic*, `code` and [links](https://...) as runs */
function inlineRuns(text) {
  const runs = [];
  const re = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(?<![\p{L}\p{N}*])\*([^*\s][^*]*?)\*(?![\p{L}\p{N}])/gu;
  let last = 0;
  for (const m of String(text).matchAll(re)) {
    if (m.index > last) runs.push({ text: text.slice(last, m.index) });
    if (m[1]) runs.push({ text: m[1], bold: true });
    else if (m[2]) runs.push({ text: m[2], code: true });
    else if (m[3]) runs.push({ text: m[3], link: m[4] });
    else runs.push({ text: m[5], italic: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) runs.push({ text: text.slice(last) });
  return runs;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** @param {(src: string) => ({ mime: string, buffer: Buffer } | null)} getImage */
function markdownToHtml(markdown, title, getImage = () => null) {
  const inline = (t) => inlineRuns(t).map((r) => {
    const s = esc(r.text);
    if (r.bold) return `<strong>${s}</strong>`;
    if (r.italic) return `<em>${s}</em>`;
    if (r.code) return `<code>${s}</code>`;
    if (r.link) return `<a href="${esc(r.link)}">${s}</a>`;
    return s;
  }).join('');
  const body = parseMarkdown(markdown).map((b) => {
    if (b.type === 'heading') return `<h${b.level}>${inline(b.text)}</h${b.level}>`;
    if (b.type === 'code') return `<pre>${esc(b.text)}</pre>`;
    if (b.type === 'rule') return '<hr>';
    if (b.type === 'quote') return `<blockquote>${inline(b.text)}</blockquote>`;
    if (b.type === 'item') return `<p class="item" style="margin-left:${b.depth * 18 + 16}px"><span>${b.ordered ? esc(b.marker) : '•'}</span>${inline(b.text)}</p>`;
    if (b.type === 'table') return `<table><thead><tr>${b.header.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${b.rows.map((r) => `<tr>${b.header.map((_, i) => `<td>${inline(r[i] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    if (b.type === 'image') {
      const img = getImage(b.src);
      return img ? `<figure><img alt="${esc(b.alt)}" src="data:${img.mime};base64,${img.buffer.toString('base64')}"><figcaption>${esc(b.alt)}</figcaption></figure>` : `<p>[${esc(b.alt || b.src)}]</p>`;
    }
    return `<p>${inline(b.text)}</p>`;
  }).join('\n');
  return `<!DOCTYPE html>
<html lang="tr"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
@page{size:A4;margin:20mm 18mm}
body{font:11pt/1.55 -apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;color:#1a1a19;max-width:760px;margin:0 auto;padding:24px 0}
h1{font-size:20pt;line-height:1.25;margin:0 0 12pt}h2{font-size:15pt;margin:18pt 0 6pt}h3,h4,h5,h6{font-size:12pt;margin:14pt 0 4pt}
h1,h2,h3,h4{break-after:avoid}p{margin:0 0 8pt}.item{position:relative;margin-bottom:4pt;padding-left:10px}.item span{position:absolute;left:-12px}
table{border-collapse:collapse;width:100%;font-size:9.5pt;margin:6pt 0 12pt}th,td{border-bottom:1px solid #d8d7d2;padding:4pt 6pt;text-align:left;vertical-align:top}th{border-bottom:1.5px solid #55544f}tr{break-inside:avoid}
pre{background:#f5f4f0;padding:8pt;font-size:9pt;white-space:pre-wrap;overflow-wrap:anywhere}code{background:#f5f4f0;padding:0 3px;font-size:.92em}
blockquote{margin:0 0 8pt;padding-left:10pt;border-left:3px solid #d8d7d2;color:#55544f}figure{margin:10pt 0;break-inside:avoid}img{max-width:100%}figcaption{font-size:9pt;color:#55544f}a{color:#1c5cab}
</style></head><body>
${body}
</body></html>`;
}

function imageSize(buffer) {
  if (buffer.length > 24 && buffer.readUInt32BE(0) === 0x89504e47) return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    for (let i = 2; i + 9 < buffer.length;) {
      if (buffer[i] !== 0xff) { i += 1; continue; }
      const m = buffer[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7) };
      i += 2 + buffer.readUInt16BE(i + 2);
    }
  }
  return null;
}

/** A Word document; pictures must be PNG or JPEG */
function markdownToDocx(markdown, title, getImage = () => null) {
  const media = [];
  const links = [];
  const x = (s) => esc(String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ''));
  const run = (r, extra = '') => `<w:r><w:rPr>${r.bold ? '<w:b/>' : ''}${r.italic ? '<w:i/>' : ''}${r.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : ''}${r.link ? '<w:color w:val="1C5CAB"/><w:u w:val="single"/>' : ''}${extra}</w:rPr><w:t xml:space="preserve">${x(r.text)}</w:t></w:r>`;
  const inline = (t, extra) => inlineRuns(t).map((r) => {
    if (!r.link) return run(r, extra);
    links.push(r.link);
    return `<w:hyperlink r:id="lnk${links.length}">${run(r, extra)}</w:hyperlink>`;
  }).join('');
  const p = (content, props = '') => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${content}</w:p>`;
  const body = parseMarkdown(markdown).map((b) => {
    if (b.type === 'heading') return p(inline(b.text), `<w:pStyle w:val="Heading${Math.min(3, b.level)}"/>`);
    if (b.type === 'code') return b.text.split('\n').map((l) => p(run({ text: l, code: true }, '<w:sz w:val="18"/>'), '<w:spacing w:after="0"/>')).join('') + p('');
    if (b.type === 'rule') return p('', '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BBBAB5"/></w:pBdr>');
    if (b.type === 'quote') return p(inline(b.text), '<w:ind w:left="360"/>');
    if (b.type === 'item') return p(`${run({ text: `${b.ordered ? b.marker : '•'}` })}<w:r><w:tab/></w:r>${inline(b.text)}`, `<w:tabs><w:tab w:val="left" w:pos="${(b.depth + 1) * 360}"/></w:tabs><w:spacing w:after="60"/><w:ind w:left="${(b.depth + 1) * 360}" w:hanging="360"/>`);
    if (b.type === 'table') {
      const cell = (t, head) => `<w:tc><w:tcPr><w:tcW w:w="${Math.floor(9000 / b.header.length)}" w:type="dxa"/></w:tcPr>${p(inline(t || '', head ? '<w:b/><w:sz w:val="19"/>' : '<w:sz w:val="19"/>'), '<w:spacing w:after="0"/>')}</w:tc>`;
      const border = (n, s, c) => `<w:${n} w:val="single" w:sz="${s}" w:space="0" w:color="${c}"/>`;
      return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${border('top', 8, '55544F')}${border('bottom', 8, '55544F')}${border('insideH', 4, 'D8D7D2')}</w:tblBorders><w:tblCellMar><w:top w:w="50" w:type="dxa"/><w:left w:w="80" w:type="dxa"/><w:bottom w:w="50" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${b.header.map(() => `<w:gridCol w:w="${Math.floor(9000 / b.header.length)}"/>`).join('')}</w:tblGrid><w:tr><w:trPr><w:tblHeader/></w:trPr>${b.header.map((c) => cell(c, true)).join('')}</w:tr>${b.rows.map((r) => `<w:tr>${b.header.map((_, i) => cell(r[i], false)).join('')}</w:tr>`).join('')}</w:tbl>${p('')}`;
    }
    if (b.type === 'image') {
      const img = getImage(b.src);
      const size = img && imageSize(img.buffer);
      if (!size) return p(run({ text: `[${b.alt || b.src}]`, italic: true }));
      media.push(img);
      const n = media.length;
      const cx = Math.min(5600000, size.width * 9525);
      const cy = Math.round((cx * size.height) / size.width);
      return `${p(`<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="Görsel ${n}" descr="${x(b.alt)}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${n}" name="img${n}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="img${n}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`)}${b.alt ? p(run({ text: b.alt, italic: true }, '<w:sz w:val="18"/>')) : ''}`;
    }
    return p(inline(b.text));
  }).join('');
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const style = (id, name, size, before) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="100"/><w:outlineLvl w:val="${Number(id.slice(-1)) - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  const ext = (m) => (m.mime === 'image/png' ? 'png' : 'jpeg');
  return createZipBuffer([
    { name: '[Content_Types].xml', data: `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>` },
    { name: '_rels/.rels', data: `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${relNs}/officeDocument" Target="word/document.xml"/><Relationship Id="r2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>` },
    { name: 'docProps/core.xml', data: `${head}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${x(title)}</dc:title></cp:coreProperties>` },
    { name: 'word/_rels/document.xml.rels', data: `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="st" Type="${relNs}/styles" Target="styles.xml"/>${media.map((m, i) => `<Relationship Id="img${i + 1}" Type="${relNs}/image" Target="media/img${i + 1}.${ext(m)}"/>`).join('')}${links.map((l, i) => `<Relationship Id="lnk${i + 1}" Type="${relNs}/hyperlink" Target="${x(l)}" TargetMode="External"/>`).join('')}</Relationships>` },
    { name: 'word/styles.xml', data: `${head}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="tr-TR"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${style('Heading1', 'heading 1', 36, 0)}${style('Heading2', 'heading 2', 28, 300)}${style('Heading3', 'heading 3', 24, 220)}</w:styles>` },
    { name: 'word/document.xml', data: `${head}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${relNs}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1247" w:right="1247" w:bottom="1247" w:left="1247" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>` },
    ...media.map((m, i) => ({ name: `word/media/img${i + 1}.${ext(m)}`, data: m.buffer })),
  ]);
}

module.exports = { FormatError, TABLE_EXTENSIONS, readTable, readXlsx, readSav, decodeText, markdownToHtml, markdownToDocx, imageSize };
