'use strict';

/**
 * ChatGPT stores its answers with instructions for its own page: stock photos (<AsyncImage query=…/>),
 * boxes and forms (<box>, {#each …}), source marks (\ue200cite…\ue201) and whole messages that only
 * call a tool ({"path": "/Google Calendar/…"}). Nobody but that page can read them, so only the text
 * that a person saw is kept. Code blocks and `inline code` are never touched.
 */

const MAX_TAG = 4000;
// Broken text could make every "<" search far ahead; after this many dead ends the rest is kept as it is
const MAX_DEAD_ENDS = 50;

// Decoration, or things that only work on the page
const DROP = new Set(['AsyncImage', 'AsyncImageGroup', 'Cite', 'MemoryCite', 'SuggestAutomation']);
const DROP_PATTERN = /^MapWidget/;
// Everything between the tags goes too (a submit button is not part of the answer)
const DROP_WITH_CONTENT = new Set(['button']);
const UNWRAP = new Set(['WritingBlock']);
// Ordinary HTML names among these are only touched in a message that really uses the page layout
const LAYOUT = new Set([
  'badge', 'box', 'button', 'caption', 'col', 'divider', 'form', 'grid', 'grid-item', 'icon', 'input', 'label',
  'list', 'list-item', 'radio', 'radio-group', 'row', 'select', 'option', 'checkbox', 'spacer', 'text', 'textarea', 'title',
]);
const IS_LAYOUT = /<(?:box|row|grid|grid-item|badge|divider|radio-group|list-item)(?=[\s/>])|<(?:text|title|icon) (?:color|size|weight|name)=|\{(?:@body|#each|#if)\s/;

/** Index just after the closing `close`, skipping nested braces and strings; -1 when it never closes */
function endOf(text, start, close) {
  let depth = 0;
  for (let i = start; i < text.length && i - start < MAX_TAG; i += 1) {
    const c = text[i];
    if (c === close && depth === 0) return i + 1;
    if (c === '"' || c === '`' || (c === "'" && depth > 0)) {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) return -1;
      i = j;
    } else if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
  }
  return -1;
}

function attribute(tag, name) {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? m[1].trim() : '';
}

function link(title, url) {
  if (!/^https?:\/\/[^\s<>]+$/i.test(url || '')) return title || '';
  return title ? `[${title.replace(/[[\]]/g, '')}](${url.replace(/\)/g, '%29')})` : url;
}

/** \ue200type\ue202part\ue202part\ue201 */
function sourceMark(body) {
  const [type, ...parts] = body.split('\ue202');
  if (type === 'url') return link((parts[0] || '').trim(), parts[1]);
  if (type === 'entity') {
    try {
      return String(JSON.parse(parts.join('\ue202'))[1] || '');
    } catch {
      return '';
    }
  }
  return ''; // cite, filecite, image_group, …
}

/** A choice list written as a loop: {#each ["A","B"] as v}<radio value={v}>{v}</radio>{/each} */
function expandLoops(text) {
  let out = '';
  let from = 0;
  for (;;) {
    const start = text.indexOf('{#each', from);
    const close = start < 0 ? -1 : text.indexOf('{/each}', start);
    if (close < 0) return out + text.slice(from);
    const headEnd = text.indexOf('}', start);
    const head = /^\{#each\s+(\[.*\])\s+as\s+(\w+)$/.exec(text.slice(start, Math.min(headEnd, start + MAX_TAG)));
    let items = null;
    try {
      items = head && JSON.parse(head[1]);
    } catch {
      // not a plain list: only the loop marks are removed later
    }
    if (items && items.every((v) => typeof v === 'string' || typeof v === 'number')) {
      const body = text.slice(headEnd + 1, close);
      out += text.slice(from, start) + items.map((v) => body.split(`{${head[2]}}`).join(String(v)).trim()).join('\n');
    } else {
      out += text.slice(from, close + 7);
    }
    from = close + 7;
  }
}

function cleanLayout(source) {
  const layout = IS_LAYOUT.test(source);
  const text = layout ? expandLoops(source) : source;
  let out = '';
  let depth = 0; // open layout blocks: their two-space indentation would turn text into code blocks
  let deadEnds = 0;
  let i = 0;
  while (i < text.length) {
    if (deadEnds > MAX_DEAD_ENDS) return out + text.slice(i);
    if (layout && depth > 0 && (i === 0 || text[i - 1] === '\n')) {
      let skip = 0;
      while (skip < depth * 2 && text[i + skip] === ' ') skip += 1;
      i += skip;
      if (i >= text.length) break;
    }
    const c = text[i];
    if (c === '<') {
      const m = /^<(\/?)([A-Za-z][\w-]*)(?=[\s/>])/.exec(text.slice(i, i + 40));
      const name = m && m[2];
      const drop = m && (DROP.has(name) || DROP_PATTERN.test(name));
      const isLayoutTag = m && layout && LAYOUT.has(name);
      if (m && (drop || isLayoutTag || UNWRAP.has(name) || name === 'Entity' || name === 'Link')) {
        const end = endOf(text, i + m[0].length, '>');
        if (end > 0) {
          const tag = text.slice(i, end);
          const closing = m[1] === '/';
          const single = tag.endsWith('/>');
          i = end;
          const newline = text[end] === '\n' ? '' : '\n';
          if (name === 'Entity') out += attribute(tag, 'value');
          else if (name === 'Link') out += link(attribute(tag, 'title'), attribute(tag, 'url'));
          else if (DROP_WITH_CONTENT.has(name) && !closing && !single) {
            const close = text.indexOf(`</${name}>`, end);
            if (close >= 0) i = close + name.length + 3;
          } else if (isLayoutTag && !single) {
            if (name === 'radio' || name === 'option') out += closing ? newline : '- ';
            else if (name === 'title') out += closing ? newline : '### ';
            else if (name === 'badge' || name === 'label') out += closing ? newline : '';
            if (/^(?:box|row|col|grid|grid-item|list|list-item|form|radio-group|select)$/.test(name)) {
              depth = Math.max(0, depth + (closing ? -1 : 1));
              out += newline;
            }
          }
          if (drop && out.endsWith(' ')) out = out.slice(0, -1);
          continue;
        }
        deadEnds += 1;
      }
    } else if (c === '{' && layout) {
      const m = /^\{([@#:/])(?:body|const|each|if|else|await|key)\b/.exec(text.slice(i, i + 12));
      const end = m ? endOf(text, i + 1, '}') : -1;
      if (end > 0) {
        if (m[1] === '#') depth += 1;
        if (m[1] === '/') depth = Math.max(0, depth - 1);
        i = end;
        continue;
      }
      if (m) deadEnds += 1;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** <CodeBlock language="html">…</CodeBlock> is code: written as a normal ``` block */
function fenceCodeBlocks(text) {
  if (!text.includes('</CodeBlock>')) return text;
  return text.replace(/<CodeBlock(?:\s+language="([\w+#-]*)")?[^>\n]*>\n?([\s\S]*?)\n?<\/CodeBlock>/g, (_m, lang, body) => (
    body.includes('```') ? body : `\n\`\`\`${lang || ''}\n${body}\n\`\`\`\n`
  ));
}

/**
 * @param {string} text an assistant message
 * @returns {string}
 */
function stripChatMarkup(text) {
  const source = String(text || '');
  if (!/[<\ue000-\uf8fe]/.test(source)) return source;
  const cleaned = fenceCodeBlocks(source)
    // Even entries are prose, odd ones code
    .split(/((?:^|\n)[ \t]*```[\s\S]*?(?:\n[ \t]*```[^\n]*|$)|`[^`\n]+`)/)
    .map((part, index) => (index % 2 ? part : part.replace(/\ue200([^\ue200\ue201]*)\ue201/g, (_m, body) => sourceMark(body))));
  // Layout can go around a code block, so it is cleaned with the code set aside
  const code = [];
  const joined = cleaned.map((part, index) => (index % 2 ? `\ue000${code.push(part) - 1}\ue001` : part.replace(/[\ue000-\uf8fe]/g, ''))).join('');
  const result = cleanLayout(joined);
  if (result === source) return source;
  return result
    .replace(/(?<![ \t])[ \t]+$/gm, (spaces) => (spaces === '  ' ? spaces : ''))
    .replace(/^[ \t]+$/gm, '')
    .replace(/(?<! ) +([.,;:!?])(?=\s|$)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\ue000(\d+)\ue001/g, (_m, n) => code[Number(n)])
    .trim();
}

/** For a message that is nothing but a tool call: what to keep of it; null for every other message */
function toolCallText(text) {
  const t = String(text || '').trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return null;
  let call;
  try {
    call = JSON.parse(t);
  } catch {
    return null;
  }
  const keys = Object.keys(call);
  const only = (...allowed) => keys.length > 0 && keys.every((k) => allowed.includes(k));
  if ('prompt' in call && 'size' in call && 'n' in call) return '[Görsel oluşturuldu]';
  if (only('path', 'args') && 'path' in call && 'args' in call) return '';
  if (only('prompt', 'reason') && keys.length === 2) return '';
  if (only('query') && /^The user\b/.test(String(call.query))) return '';
  if (only('skipped_mainline')) return '';
  return null;
}

module.exports = { stripChatMarkup, toolCallText };
