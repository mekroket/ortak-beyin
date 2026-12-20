'use strict';

/**
 * Plain-text extraction for uploaded documents (PDF, DOCX, TXT, Markdown),
 * with no npm dependencies.
 *
 * - PDF: walks the page tree and reads text-showing operators from each page's
 *   content stream, decoding glyphs through the font's ToUnicode CMap (or a
 *   WinAnsi/Differences encoding for simple fonts). Handles compressed object
 *   streams (PDF 1.5+). Encrypted PDFs are refused; scanned PDFs have no text
 *   layer, so they come back empty with a warning (no OCR).
 * - DOCX: reads word/document.xml and turns headings, lists and tables into
 *   Markdown.
 * - TXT/MD: UTF-8, falling back to Windows-1254 (Turkish) for legacy files.
 */

const zlib = require('node:zlib');
const { extractZipEntries } = require('./intelligence');

const SUPPORTED_EXTENSIONS = ['.pdf', '.docx', '.txt', '.md', '.markdown'];

class DocumentError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// PDF object parser
// ---------------------------------------------------------------------------
const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

class PdfLexer {
  /** @param {Buffer} buf */
  constructor(buf, pos = 0) {
    this.buf = buf;
    this.pos = pos;
  }

  skipWs() {
    const b = this.buf;
    while (this.pos < b.length) {
      const c = b[this.pos];
      if (WS.has(c)) {
        this.pos++;
      } else if (c === 0x25) { // % comment
        while (this.pos < b.length && b[this.pos] !== 0x0a && b[this.pos] !== 0x0d) this.pos++;
      } else {
        break;
      }
    }
  }

  readRegular() {
    const start = this.pos;
    const b = this.buf;
    while (this.pos < b.length && !WS.has(b[this.pos]) && !DELIM.has(b[this.pos])) this.pos++;
    return b.toString('latin1', start, this.pos);
  }

  readName() {
    this.pos++; // '/'
    const raw = this.readRegular();
    return raw.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }

  readLiteralString() {
    const b = this.buf;
    this.pos++; // '('
    let depth = 1;
    const out = [];
    while (this.pos < b.length) {
      const c = b[this.pos++];
      if (c === 0x5c) { // backslash
        const n = b[this.pos++];
        if (n === 0x6e) out.push(0x0a);
        else if (n === 0x72) out.push(0x0d);
        else if (n === 0x74) out.push(0x09);
        else if (n === 0x62) out.push(0x08);
        else if (n === 0x66) out.push(0x0c);
        else if (n === 0x0d) { if (b[this.pos] === 0x0a) this.pos++; }
        else if (n === 0x0a) { /* line continuation */ }
        else if (n >= 0x30 && n <= 0x37) {
          let oct = n - 0x30;
          for (let i = 0; i < 2 && b[this.pos] >= 0x30 && b[this.pos] <= 0x37; i++) oct = oct * 8 + (b[this.pos++] - 0x30);
          out.push(oct & 0xff);
        } else if (n !== undefined) out.push(n);
      } else if (c === 0x28) {
        depth++;
        out.push(c);
      } else if (c === 0x29) {
        depth--;
        if (depth === 0) break;
        out.push(c);
      } else {
        out.push(c);
      }
    }
    return { str: Buffer.from(out) };
  }

  readHexString() {
    const b = this.buf;
    this.pos++; // '<'
    let hex = '';
    while (this.pos < b.length && b[this.pos] !== 0x3e) {
      const ch = String.fromCharCode(b[this.pos++]);
      if (/[0-9a-fA-F]/.test(ch)) hex += ch;
    }
    this.pos++; // '>'
    if (hex.length % 2) hex += '0';
    return { str: Buffer.from(hex, 'hex') };
  }

  /** Reads one PDF object; returns undefined at end of input. */
  readValue() {
    this.skipWs();
    const b = this.buf;
    if (this.pos >= b.length) return undefined;
    const c = b[this.pos];
    if (c === 0x2f) return { name: this.readName() };
    if (c === 0x28) return this.readLiteralString();
    if (c === 0x3c) {
      if (b[this.pos + 1] === 0x3c) {
        this.pos += 2;
        const dict = {};
        for (;;) {
          this.skipWs();
          if (this.pos >= b.length) break;
          if (b[this.pos] === 0x3e && b[this.pos + 1] === 0x3e) { this.pos += 2; break; }
          const key = this.readValue();
          if (!key || key.name === undefined) { this.pos++; continue; }
          dict[key.name] = this.readValue();
        }
        return { dict };
      }
      return this.readHexString();
    }
    if (c === 0x5b) {
      this.pos++;
      const arr = [];
      for (;;) {
        this.skipWs();
        if (this.pos >= b.length) break;
        if (b[this.pos] === 0x5d) { this.pos++; break; }
        arr.push(this.readValue());
      }
      return { arr };
    }
    if (c === 0x5d || c === 0x3e || c === 0x29 || c === 0x7b || c === 0x7d) {
      this.pos++;
      return { op: String.fromCharCode(c) };
    }
    const word = this.readRegular();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      // "n g R" indirect reference
      if (/^\d+$/.test(word)) {
        const save = this.pos;
        this.skipWs();
        const gen = this.readRegular();
        if (/^\d+$/.test(gen)) {
          this.skipWs();
          if (b[this.pos] === 0x52 && (this.pos + 1 >= b.length || WS.has(b[this.pos + 1]) || DELIM.has(b[this.pos + 1]))) {
            this.pos++;
            return { ref: Number(word) };
          }
        }
        this.pos = save;
      }
      return { num: Number(word) };
    }
    if (word === 'true') return { bool: true };
    if (word === 'false') return { bool: false };
    if (word === 'null') return { nul: true };
    if (!word) { this.pos++; return { op: '' }; }
    return { op: word };
  }
}

class PdfDocument {
  /** @param {Buffer} buf */
  constructor(buf) {
    this.buf = buf;
    /** @type {Map<number, { value: any, stream?: Buffer }>} */
    this.objects = new Map();
    this._scanObjects();
    this._expandObjectStreams();
  }

  _scanObjects() {
    const src = this.buf.toString('latin1');
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    while ((m = re.exec(src))) {
      const num = Number(m[1]);
      const lex = new PdfLexer(this.buf, m.index + m[0].length);
      let value;
      try {
        value = lex.readValue();
      } catch {
        continue;
      }
      let stream;
      lex.skipWs();
      if (src.startsWith('stream', lex.pos)) {
        let start = lex.pos + 6;
        if (src[start] === '\r') start++;
        if (src[start] === '\n') start++;
        let len = value && value.dict && value.dict.Length;
        let end = -1;
        if (len && len.num !== undefined && start + len.num <= this.buf.length) {
          end = start + len.num;
          if (src.indexOf('endstream', end) - end > 4) end = -1; // length looks wrong
        }
        if (end === -1) {
          end = src.indexOf('endstream', start);
          if (end === -1) end = this.buf.length;
          while (end > start && (src[end - 1] === '\n' || src[end - 1] === '\r')) end--;
        }
        stream = this.buf.subarray(start, end);
        re.lastIndex = end;
      } else {
        re.lastIndex = lex.pos;
      }
      this.objects.set(num, { value, stream });
    }
  }

  _expandObjectStreams() {
    for (const obj of [...this.objects.values()]) {
      const d = obj.value && obj.value.dict;
      if (!d || !d.Type || d.Type.name !== 'ObjStm' || !obj.stream) continue;
      const data = this.decodeStream(obj);
      if (!data) continue;
      const n = this.num(d.N);
      const first = this.num(d.First);
      const head = new PdfLexer(data, 0);
      const pairs = [];
      for (let i = 0; i < n; i++) {
        const objNum = head.readValue();
        const offset = head.readValue();
        if (!objNum || !offset) break;
        pairs.push([objNum.num, offset.num]);
      }
      for (const [objNum, offset] of pairs) {
        if (this.objects.has(objNum)) continue;
        try {
          const value = new PdfLexer(data, first + offset).readValue();
          this.objects.set(objNum, { value });
        } catch {
          // skip broken entries
        }
      }
    }
  }

  resolve(v, depth = 0) {
    if (v && v.ref !== undefined && depth < 32) {
      const obj = this.objects.get(v.ref);
      return obj ? this.resolve(obj.value, depth + 1) : undefined;
    }
    return v;
  }

  getObject(v) {
    return v && v.ref !== undefined ? this.objects.get(v.ref) : null;
  }

  dict(v) {
    const r = this.resolve(v);
    return r && r.dict ? r.dict : null;
  }

  num(v) {
    const r = this.resolve(v);
    return r && r.num !== undefined ? r.num : 0;
  }

  decodeStream(obj) {
    if (!obj || !obj.stream) return null;
    const d = (obj.value && obj.value.dict) || {};
    const f = this.resolve(d.Filter);
    const filters = !f ? [] : f.arr ? f.arr.map((x) => this.resolve(x).name) : [f.name];
    let data = obj.stream;
    for (const name of filters) {
      if (name === 'FlateDecode' || name === 'Fl') {
        try {
          data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
        } catch {
          try {
            data = zlib.inflateRawSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
          } catch {
            return null;
          }
        }
      } else if (name === 'ASCIIHexDecode' || name === 'AHx') {
        const hex = data.toString('latin1').replace(/[^0-9a-fA-F]/g, '');
        data = Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex');
      } else {
        return null; // images and other filters carry no text
      }
    }
    return data;
  }

  isEncrypted() {
    for (const obj of this.objects.values()) {
      const d = obj.value && obj.value.dict;
      if (d && d.Type && d.Type.name === 'XRef' && d.Encrypt) return true;
    }
    return /trailer\s*<<[\s\S]{0,2000}?\/Encrypt\b/.test(this.buf.toString('latin1'));
  }

  catalog() {
    for (const obj of this.objects.values()) {
      const d = obj.value && obj.value.dict;
      if (d && d.Type && d.Type.name === 'XRef' && d.Root) return this.dict(d.Root);
    }
    const src = this.buf.toString('latin1');
    const tm = /trailer\s*<<[\s\S]*?\/Root\s+(\d+)\s+\d+\s+R/g;
    let last = null;
    let m;
    while ((m = tm.exec(src))) last = Number(m[1]);
    if (last !== null) {
      const d = this.dict({ ref: last });
      if (d) return d;
    }
    for (const obj of this.objects.values()) {
      const d = obj.value && obj.value.dict;
      if (d && d.Type && d.Type.name === 'Catalog') return d;
    }
    return null;
  }

  /** Pages in reading order, each with inherited resources. */
  pages() {
    const out = [];
    const cat = this.catalog();
    const visit = (nodeRef, inheritedRes, depth) => {
      const node = this.dict(nodeRef);
      if (!node || depth > 64) return;
      const res = node.Resources ? this.dict(node.Resources) : inheritedRes;
      const kids = this.resolve(node.Kids);
      if (kids && kids.arr) {
        for (const k of kids.arr) visit(k, res, depth + 1);
      } else if (!node.Type || node.Type.name === 'Page' || node.Contents) {
        out.push({ node, resources: res || {} });
      }
    };
    if (cat && cat.Pages) visit(cat.Pages, null, 0);
    return out;
  }

  pageContent(page) {
    const c = page.node.Contents;
    if (!c) return Buffer.alloc(0);
    const parts = [];
    const refs = this.resolve(c) && this.resolve(c).arr ? this.resolve(c).arr : [c];
    for (const r of refs) {
      const data = this.decodeStream(this.getObject(r));
      if (data) parts.push(data, Buffer.from('\n'));
    }
    return Buffer.concat(parts);
  }
}

// ---------------------------------------------------------------------------
// Font decoding
// ---------------------------------------------------------------------------
const WIN_ANSI_EXTRA = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰',
  0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•',
  0x96: '–', 0x97: '—', 0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
};

// Glyph names that commonly appear in /Differences arrays (Turkish letters included).
const GLYPHS = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&',
  quotesingle: "'", quoteright: '’', quoteleft: '‘', parenleft: '(', parenright: ')', asterisk: '*', plus: '+',
  comma: ',', hyphen: '-', minus: '−', period: '.', slash: '/', colon: ':', semicolon: ';', less: '<',
  equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[', backslash: '\\', bracketright: ']',
  underscore: '_', braceleft: '{', bar: '|', braceright: '}', bullet: '•', endash: '–', emdash: '—',
  quotedblleft: '“', quotedblright: '”', ellipsis: '…', fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl',
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  gbreve: 'ğ', Gbreve: 'Ğ', scedilla: 'ş', Scedilla: 'Ş', dotlessi: 'ı', Idotaccent: 'İ', Idot: 'İ',
  odieresis: 'ö', Odieresis: 'Ö', udieresis: 'ü', Udieresis: 'Ü', ccedilla: 'ç', Ccedilla: 'Ç',
  adieresis: 'ä', Adieresis: 'Ä', eacute: 'é', Eacute: 'É', egrave: 'è', agrave: 'à', acircumflex: 'â',
  icircumflex: 'î', ucircumflex: 'û', ocircumflex: 'ô', ecircumflex: 'ê', germandbls: 'ß', degree: '°',
  copyright: '©', registered: '®', trademark: '™', section: '§', paragraph: '¶', periodcentered: '·',
};

function glyphToChar(name) {
  if (GLYPHS[name]) return GLYPHS[name];
  if (/^[A-Za-z]$/.test(name)) return name;
  let m = /^uni([0-9A-Fa-f]{4,})$/.exec(name);
  if (m) return String.fromCodePoint(parseInt(m[1].slice(0, 4), 16));
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (m) return String.fromCodePoint(parseInt(m[1], 16));
  return '';
}

function utf16beToString(buf) {
  let s = '';
  for (let i = 0; i + 1 < buf.length; i += 2) s += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
  return s;
}

/** Parses a ToUnicode CMap into { map: Map<code, string>, widths: number[] }. */
function parseToUnicode(data) {
  const text = data.toString('latin1');
  const map = new Map();
  const widths = new Set();
  const hexToBuf = (h) => Buffer.from(h.length % 2 ? `${h}0` : h, 'hex');

  for (const block of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) widths.add(m[1].length / 2);
  }
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) {
      map.set(parseInt(m[1], 16), utf16beToString(hexToBuf(m[2])));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1];
    const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]*)>|\[([^\]]*)\])/g;
    let m;
    while ((m = re.exec(body))) {
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      if (hi - lo > 65535) continue;
      if (m[3] !== undefined) {
        const base = hexToBuf(m[3]);
        for (let code = lo; code <= hi; code++) {
          const dst = Buffer.from(base);
          let add = code - lo;
          for (let i = dst.length - 1; i >= 0 && add > 0; i--) {
            const v = dst[i] + add;
            dst[i] = v & 0xff;
            add = v >> 8;
          }
          map.set(code, utf16beToString(dst));
        }
      } else {
        const items = [...m[4].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => utf16beToString(hexToBuf(x[1])));
        items.forEach((s, i) => { if (lo + i <= hi) map.set(lo + i, s); });
      }
    }
  }
  return { map, widths: [...widths].sort((a, b) => b - a) };
}

function buildFontDecoder(pdf, fontRef) {
  const font = pdf.dict(fontRef) || {};
  const subtype = font.Subtype && font.Subtype.name;
  const isType0 = subtype === 'Type0';
  let toUni = null;
  if (font.ToUnicode) {
    const data = pdf.decodeStream(pdf.getObject(font.ToUnicode));
    if (data) toUni = parseToUnicode(data);
  }

  // Glyph widths (1/1000 text-space units), used to tell word gaps from run breaks.
  const widths = new Map();
  let defaultWidth = 500;
  if (isType0) {
    const desc = pdf.resolve(font.DescendantFonts);
    const cid = desc && desc.arr ? pdf.dict(desc.arr[0]) : null;
    if (cid) {
      defaultWidth = pdf.num(cid.DW) || 1000;
      const w = pdf.resolve(cid.W);
      const items = w && w.arr ? w.arr.map((x) => pdf.resolve(x)) : [];
      for (let i = 0; i < items.length;) {
        const first = items[i] && items[i].num;
        const next = items[i + 1];
        if (first === undefined || !next) break;
        if (next.arr) {
          next.arr.forEach((x, k) => widths.set(first + k, pdf.num(x)));
          i += 2;
        } else {
          const last = next.num;
          const width = items[i + 2] ? items[i + 2].num : defaultWidth;
          for (let c = first; c <= last && c - first < 65536; c++) widths.set(c, width);
          i += 3;
        }
      }
    }
  } else {
    const firstChar = pdf.num(font.FirstChar);
    const w = pdf.resolve(font.Widths);
    if (w && w.arr) w.arr.forEach((x, k) => widths.set(firstChar + k, pdf.num(x)));
    const desc = pdf.dict(font.FontDescriptor);
    if (desc && desc.MissingWidth) defaultWidth = pdf.num(desc.MissingWidth) || defaultWidth;
  }
  const widthOf = (code) => (widths.has(code) ? widths.get(code) : defaultWidth);

  const simpleMap = new Map();
  if (!isType0) {
    const enc = pdf.resolve(font.Encoding);
    const encDict = enc && enc.dict;
    const diffs = encDict && pdf.resolve(encDict.Differences);
    if (diffs && diffs.arr) {
      let code = 0;
      for (const item of diffs.arr) {
        const v = pdf.resolve(item);
        if (v.num !== undefined) code = v.num;
        else if (v.name !== undefined) {
          const ch = glyphToChar(v.name);
          if (ch) simpleMap.set(code, ch);
          code++;
        }
      }
    }
  }

  const byteWidths = toUni && toUni.widths.length ? toUni.widths : [isType0 ? 2 : 1];

  /** @returns {{ text: string, width: number }} width in 1/1000 units */
  return (strBuf) => {
    let text = '';
    let width = 0;
    let i = 0;
    while (i < strBuf.length) {
      let matched = false;
      if (toUni) {
        for (const w of byteWidths) {
          if (i + w > strBuf.length) continue;
          let code = 0;
          for (let k = 0; k < w; k++) code = (code << 8) | strBuf[i + k];
          const s = toUni.map.get(code);
          if (s !== undefined) {
            text += s;
            width += widthOf(code);
            i += w;
            matched = true;
            break;
          }
        }
      }
      if (matched) continue;
      if (isType0) {
        // CID without a ToUnicode entry: no readable text, but it still takes space
        if (i + 1 < strBuf.length) width += widthOf((strBuf[i] << 8) | strBuf[i + 1]);
        i += 2;
        continue;
      }
      const code = strBuf[i++];
      width += widthOf(code);
      if (simpleMap.has(code)) text += simpleMap.get(code);
      else if (WIN_ANSI_EXTRA[code]) text += WIN_ANSI_EXTRA[code];
      else if (code >= 0x20) text += String.fromCharCode(code);
    }
    return { text, width };
  };
}

// ---------------------------------------------------------------------------
// Content stream → text
// ---------------------------------------------------------------------------
const latin1Decoder = (b) => ({ text: b.toString('latin1'), width: b.length * 500 });

function extractPageText(pdf, page) {
  const content = pdf.pageContent(page);
  if (!content.length) return '';
  const fontsDict = pdf.dict(page.resources.Font) || {};
  const decoders = new Map();
  const decoderFor = (name) => {
    if (!decoders.has(name)) decoders.set(name, fontsDict[name] ? buildFontDecoder(pdf, fontsDict[name]) : latin1Decoder);
    return decoders.get(name);
  };

  const lex = new PdfLexer(content);
  const lines = [];
  let line = '';
  let decode = latin1Decoder;
  let tfSize = 10;
  // Text position, in text space of the current text matrix:
  let tmA = 1; // horizontal scale of the text matrix
  let tmE = 0; // x origin of the text matrix
  let lineX = 0; // start of the current text line (moved by Td)
  let curX = 0; // end of the last shown glyph
  let lastY = null;
  let operands = [];

  const newLine = () => {
    lines.push(line);
    line = '';
  };
  const softSpace = () => {
    if (line && !/\s$/.test(line)) line += ' ';
  };
  // A gap wider than a fifth of the font size reads as a word break.
  const gapIsSpace = (gap) => gap > tfSize * 0.2 || gap < -tfSize * 2;
  const show = (strBuf) => {
    const r = decode(strBuf);
    line += r.text;
    curX += (r.width / 1000) * tfSize;
  };

  for (;;) {
    const tok = lex.readValue();
    if (tok === undefined) break;
    if (tok.op === undefined) {
      operands.push(tok);
      continue;
    }
    const op = tok.op;
    switch (op) {
      case 'Tf':
        if (operands[0] && operands[0].name !== undefined) decode = decoderFor(operands[0].name);
        if (operands[1] && operands[1].num !== undefined) tfSize = Math.abs(operands[1].num) || tfSize;
        break;
      case 'Td':
      case 'TD': {
        const tx = operands[0] ? operands[0].num || 0 : 0;
        const ty = operands[1] ? operands[1].num || 0 : 0;
        if (Math.abs(ty) > 0.01) {
          newLine();
          lastY = (lastY || 0) + ty;
          lineX += tx;
          curX = lineX;
        } else {
          const newX = lineX + tx;
          if (gapIsSpace(newX - curX)) softSpace();
          lineX = newX;
          curX = newX;
        }
        break;
      }
      case 'Tm':
        if (operands.length >= 6) {
          const a = Math.abs(operands[0].num || 0) || Math.abs(operands[3].num || 0) || 1;
          const e = operands[4].num || 0;
          const y = operands[5].num || 0;
          const prevEnd = tmE + curX * tmA;
          if (lastY === null || Math.abs(y - lastY) > Math.max(1, tfSize * a * 0.3)) {
            if (lastY !== null) newLine();
          } else if (gapIsSpace((e - prevEnd) / a)) {
            softSpace();
          }
          lastY = y;
          tmA = a;
          tmE = e;
          lineX = 0;
          curX = 0;
        }
        break;
      case 'T*':
        newLine();
        curX = lineX;
        break;
      case 'Tj':
        if (operands[0] && operands[0].str) show(operands[0].str);
        break;
      case "'":
      case '"': {
        newLine();
        curX = lineX;
        const s = operands[operands.length - 1];
        if (s && s.str) show(s.str);
        break;
      }
      case 'TJ': {
        const arr = operands[0] && operands[0].arr;
        if (arr) {
          for (const el of arr) {
            if (el.str) show(el.str);
            else if (el.num !== undefined) {
              if (el.num < -180) softSpace();
              curX -= (el.num / 1000) * tfSize;
            }
          }
        }
        break;
      }
      case 'BI': {
        // Inline image: skip binary data up to "EI"
        const idx = content.indexOf('ID', lex.pos);
        const end = idx === -1 ? -1 : content.indexOf('EI', idx + 2);
        lex.pos = end === -1 ? content.length : end + 2;
        break;
      }
      default:
        break;
    }
    operands = [];
  }
  newLine();
  return lines
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractPdf(buffer) {
  if (buffer.subarray(0, 1024).toString('latin1').indexOf('%PDF') === -1) {
    throw new DocumentError('invalid', 'Dosya geçerli bir PDF değil');
  }
  const pdf = new PdfDocument(buffer);
  if (pdf.isEncrypted()) {
    throw new DocumentError('encrypted', 'Şifreli (parola korumalı) PDF dosyaları desteklenmiyor');
  }
  const pages = pdf.pages();
  const texts = pages.map((p) => {
    try {
      return extractPageText(pdf, p);
    } catch {
      return '';
    }
  });
  const warnings = [];
  const text = texts
    .map((t, i) => (pages.length > 1 && t ? `<!-- page ${i + 1} -->\n${t}` : t))
    .filter(Boolean)
    .join('\n\n');
  if (!text.replace(/<!-- page \d+ -->/g, '').trim()) {
    warnings.push('no-text');
  }
  return { text, pages: pages.length, warnings };
}

// ---------------------------------------------------------------------------
// DOCX → Markdown
// ---------------------------------------------------------------------------
function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}

function docxParagraphText(xml) {
  let out = '';
  for (const m of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:(?:br|cr)(?:\s[^>]*)?\/>/g)) {
    if (m[1] !== undefined) out += decodeXml(m[1]);
    else if (m[0].startsWith('<w:tab')) out += '\t';
    else out += '\n';
  }
  return out;
}

function extractDocx(buffer) {
  let entries;
  try {
    entries = extractZipEntries(buffer);
  } catch {
    throw new DocumentError('invalid', 'Dosya geçerli bir Word (.docx) belgesi değil');
  }
  const get = (name) => {
    const e = entries.find((x) => x.filename === name);
    return e ? e.data.toString('utf8') : '';
  };
  const docXml = get('word/document.xml');
  if (!docXml) throw new DocumentError('invalid', 'Dosya geçerli bir Word (.docx) belgesi değil');

  // Built-in style names are stored in English in styles.xml even in localized Word.
  const styleNames = new Map();
  for (const m of get('word/styles.xml').matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const nm = /<w:name w:val="([^"]+)"/.exec(m[2]);
    if (nm) styleNames.set(m[1], nm[1].toLowerCase());
  }

  const body = (/<w:body>([\s\S]*)<\/w:body>/.exec(docXml) || [null, docXml])[1];
  const blocks = [];
  for (const m of body.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)) {
    const xml = m[0];
    if (xml.startsWith('<w:tbl>')) {
      const rows = [];
      for (const r of xml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
        const cells = [];
        for (const c of r[1].matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
          const paras = [...c[1].matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)].map((p) => docxParagraphText(p[1]).trim());
          cells.push(paras.filter(Boolean).join(' ').replace(/\|/g, '\\|').replace(/\s+/g, ' '));
        }
        if (cells.length) rows.push(cells);
      }
      if (rows.length) {
        const width = Math.max(...rows.map((r) => r.length));
        const fmt = (r) => `| ${Array.from({ length: width }, (_, i) => r[i] || '').join(' | ')} |`;
        blocks.push([fmt(rows[0]), `| ${Array(width).fill('---').join(' | ')} |`, ...rows.slice(1).map(fmt)].join('\n'));
      }
      continue;
    }
    const text = docxParagraphText(xml).trim();
    if (!text) continue;
    const styleId = (/<w:pStyle w:val="([^"]+)"/.exec(xml) || [])[1] || '';
    const styleName = styleNames.get(styleId) || styleId.toLowerCase();
    const heading = /^heading (\d)$/.exec(styleName);
    if (styleName === 'title') blocks.push(`# ${text}`);
    else if (heading) blocks.push(`${'#'.repeat(Math.min(6, Number(heading[1]) + 1))} ${text}`);
    else if (/<w:numPr>/.test(xml) || styleName === 'list paragraph') blocks.push(`- ${text}`);
    else blocks.push(text);
  }

  // Keep consecutive list items together
  const md = blocks.reduce((acc, b, i) => {
    if (i === 0) return b;
    const tight = b.startsWith('- ') && blocks[i - 1].startsWith('- ');
    return acc + (tight ? '\n' : '\n\n') + b;
  }, '');
  return { text: md.trim(), pages: null, warnings: md.trim() ? [] : ['no-text'] };
}

// ---------------------------------------------------------------------------
// Plain text
// ---------------------------------------------------------------------------
function extractPlainText(buffer) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      text = new TextDecoder('windows-1254').decode(buffer);
    } catch {
      text = buffer.toString('latin1');
    }
  }
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  return { text: text.trim(), pages: null, warnings: text.trim() ? [] : ['no-text'] };
}

/**
 * @param {{ buffer: Buffer, filename: string }} input
 * @returns {{ text: string, kind: 'pdf'|'docx'|'text'|'markdown', pages: number|null, warnings: string[] }}
 */
function extractDocumentText({ buffer, filename }) {
  const ext = (/\.[^.]+$/.exec(String(filename || '').toLowerCase()) || [''])[0];
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    throw new DocumentError('unsupported', 'Desteklenmeyen dosya türü. PDF, DOCX, TXT veya MD yükleyin.');
  }
  if (!buffer || !buffer.length) throw new DocumentError('empty', 'Dosya boş');
  if (ext === '.pdf') return { kind: 'pdf', ...extractPdf(buffer) };
  if (ext === '.docx') return { kind: 'docx', ...extractDocx(buffer) };
  return { kind: ext === '.txt' ? 'text' : 'markdown', ...extractPlainText(buffer) };
}

module.exports = {
  SUPPORTED_EXTENSIONS,
  DocumentError,
  extractDocumentText,
  parseToUnicode,
};
