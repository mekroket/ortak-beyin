'use strict';

/**
 * Transliterates Turkish characters and formats text into a clean lowercase kebab-case slug.
 * @param {string} text
 * @returns {string}
 */
function slugify(text) {
  if (!text || typeof text !== 'string') return '';
  const map = {
    'ş': 's', 'Ş': 's',
    'ğ': 'g', 'Ğ': 'g',
    'ü': 'u', 'Ü': 'u',
    'ı': 'i', 'İ': 'i', 'I': 'i',
    'ö': 'o', 'Ö': 'o',
    'ç': 'c', 'Ç': 'c',
  };
  let out = '';
  for (const ch of text) {
    out += map[ch] !== undefined ? map[ch] : ch;
  }
  return out
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Parses a YAML scalar string into its JS primitive.
 * @param {string} rawVal
 * @returns {string|number|boolean|null|Array}
 */
function parseYamlScalar(rawVal) {
  const val = rawVal.trim();
  if (val === '' || val === 'null' || val === '~') return null;
  if (val === 'true') return true;
  if (val === 'false') return false;

  // Inline array: [a, b, "c"]
  if (val.startsWith('[') && val.endsWith(']')) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let current = '';
    let inQuote = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if ((ch === '"' || ch === "'") && inner[i - 1] !== '\\') {
        if (inQuote === ch) inQuote = null;
        else if (!inQuote) inQuote = ch;
        current += ch;
      } else if (ch === ',' && !inQuote) {
        items.push(parseYamlScalar(current));
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim() !== '') {
      items.push(parseYamlScalar(current));
    }
    return items;
  }

  // Quoted string
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    const inner = val.slice(1, -1);
    if (val.startsWith('"')) {
      return inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n');
    }
    return inner.replace(/''/g, "'");
  }

  // Number
  if (/^-?\d+(\.\d+)?$/.test(val)) {
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }

  return val;
}

/**
 * Parses YAML frontmatter at the top of a Markdown string.
 * @param {string} raw
 * @returns {{ frontmatter: Record<string, any>, body: string, hasFrontmatter: boolean }}
 */
function parseFrontmatter(raw) {
  if (typeof raw !== 'string') {
    return { frontmatter: {}, body: '', hasFrontmatter: false };
  }
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false };
  }

  const yamlBlock = match[1];
  const body = normalized.slice(match[0].length);
  const frontmatter = {};
  const lines = yamlBlock.split('\n');
  let activeArrayKey = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;

    // Multi-line array item: "  - item" or "- item"
    const arrayItemMatch = line.match(/^\s*-\s+(.*)$/);
    if (arrayItemMatch && activeArrayKey) {
      if (!Array.isArray(frontmatter[activeArrayKey])) {
        frontmatter[activeArrayKey] = [];
      }
      frontmatter[activeArrayKey].push(parseYamlScalar(arrayItemMatch[1]));
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kvMatch) {
      const key = kvMatch[1];
      const rawValue = kvMatch[2].trim();
      if (rawValue === '') {
        // Could be start of a multi-line array or empty scalar
        const nextLine = lines[i + 1];
        if (nextLine && /^\s*-\s+/.test(nextLine)) {
          frontmatter[key] = [];
          activeArrayKey = key;
        } else {
          frontmatter[key] = '';
          activeArrayKey = null;
        }
      } else {
        frontmatter[key] = parseYamlScalar(rawValue);
        activeArrayKey = null;
      }
    } else {
      activeArrayKey = null;
    }
  }

  return { frontmatter, body, hasFrontmatter: true };
}

/**
 * Formats a JS value as a safe YAML scalar.
 * @param {any} val
 * @returns {string}
 */
function formatYamlScalar(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  const str = String(val);
  if (str === '') return '""';
  // Quote if contains YAML special chars or leading/trailing whitespace
  if (/[:#\[\]{}&*!|>'"%@`,?]/.test(str) || /^\s|\s$/.test(str) || /^(true|false|null|\d+(\.\d+)?)$/i.test(str)) {
    return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
  }
  return str;
}

/**
 * Serializes frontmatter object and markdown body back to Markdown text.
 * @param {Record<string, any>} frontmatter
 * @param {string} body
 * @returns {string}
 */
function serializeFrontmatter(frontmatter, body) {
  const entries = Object.entries(frontmatter || {}).filter(([, v]) => v !== undefined);
  const cleanBody = (body || '').replace(/\r\n/g, '\n').replace(/^\n+/, '');
  if (entries.length === 0) return cleanBody;

  const lines = ['---'];
  for (const [key, val] of entries) {
    if (Array.isArray(val)) {
      const rendered = val.map((item) => formatYamlScalar(item)).join(', ');
      lines.push(`${key}: [${rendered}]`);
    } else {
      lines.push(`${key}: ${formatYamlScalar(val)}`);
    }
  }
  lines.push('---', '');
  return lines.join('\n') + cleanBody;
}

/**
 * Strips fenced code blocks and inline code spans to avoid false link/tag matches.
 * @param {string} text
 * @returns {string}
 */
function stripCodeBlocks(text) {
  return (text || '')
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/~~~[\s\S]*?~~~/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
}

/**
 * Extracts wikilinks, tags, heading outline, and tasks from Markdown body.
 * @param {string} body
 * @returns {{
 *   wikilinks: Array<{ target: string, heading: string|null, alias: string|null, raw: string }>,
 *   tags: string[],
 *   headings: Array<{ level: number, text: string }>,
 *   tasks: Array<{ done: boolean, text: string, line: number }>
 * }}
 */
function extractLinksAndTags(body) {
  const normalized = (body || '').replace(/\r\n/g, '\n');
  const codeStripped = stripCodeBlocks(normalized);

  // 1. Wikilinks: [[Target#Heading|Alias]]
  const wikilinks = [];
  const seenTargets = new Set();
  const wikiRegex = /\[\[([^\[\]\n]+?)\]\]/g;
  let match;
  while ((match = wikiRegex.exec(codeStripped)) !== null) {
    const rawInner = match[1].trim();
    if (!rawInner) continue;
    const pipeIdx = rawInner.indexOf('|');
    const targetPart = (pipeIdx >= 0 ? rawInner.slice(0, pipeIdx) : rawInner).trim();
    const alias = pipeIdx >= 0 ? rawInner.slice(pipeIdx + 1).trim() : null;
    const hashIdx = targetPart.indexOf('#');
    const target = (hashIdx >= 0 ? targetPart.slice(0, hashIdx) : targetPart).trim();
    const heading = hashIdx >= 0 ? targetPart.slice(hashIdx + 1).trim() : null;
    if (!target) continue;
    const dedupKey = `${target.toLowerCase()}#${heading || ''}`;
    if (!seenTargets.has(dedupKey)) {
      seenTargets.add(dedupKey);
      wikilinks.push({ target, heading: heading || null, alias: alias || null, raw: match[0] });
    }
  }

  // 2. Tags: #etiket or #proje/alt-etiket (supporting Turkish letters, ignoring markdown headings & URL fragments)
  const tags = [];
  const seenTags = new Set();
  const tagRegex = /(?:^|[\s,(])#([\p{L}\p{N}_\-/]+)/gu;
  while ((match = tagRegex.exec(codeStripped)) !== null) {
    const tag = match[1].replace(/\/+$/, '');
    // Ignore pure numeric anchors (#123) or hex colors (#fff, #1a2b3c)
    if (/^\d+$/.test(tag)) continue;
    if (/^[0-9a-fA-F]{3,8}$/.test(tag)) continue;
    const lower = tag.replace(/İ/g, 'i').replace(/I/g, 'ı').toLowerCase();
    if (!seenTags.has(lower)) {
      seenTags.add(lower);
      tags.push(tag);
    }
  }

  // 3. Headings & Tasks line-by-line
  const headings = [];
  const tasks = [];
  const lines = codeStripped.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const hMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/);
    if (hMatch) {
      headings.push({ level: hMatch[1].length, text: hMatch[2].trim() });
      continue;
    }
    const tMatch = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (tMatch) {
      tasks.push({
        done: tMatch[1].toLowerCase() === 'x',
        text: tMatch[2].trim(),
        line: idx + 1,
      });
    }
  }

  return { wikilinks, tags, headings, tasks };
}

/**
 * Replaces content between <!-- AUTO:START:<sectionKey> --> and <!-- AUTO:END:<sectionKey> -->,
 * or appends the managed section at the end if absent. Preserves all manual text outside markers.
 * @param {string} markdownContent
 * @param {string} sectionKey
 * @param {string} newBlockContent
 * @returns {string}
 */
function updateManagedSection(markdownContent, sectionKey, newBlockContent) {
  const startMarker = `<!-- AUTO:START:${sectionKey} -->`;
  const endMarker = `<!-- AUTO:END:${sectionKey} -->`;
  const cleanInner = (newBlockContent || '').replace(/\r\n/g, '\n').trim();
  const replacement = `${startMarker}\n${cleanInner}\n${endMarker}`;

  const normalized = (markdownContent || '').replace(/\r\n/g, '\n');
  const startIdx = normalized.indexOf(startMarker);
  const endIdx = normalized.indexOf(endMarker);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = normalized.slice(0, startIdx);
    const after = normalized.slice(endIdx + endMarker.length);
    return before + replacement + after;
  }

  const trimmed = normalized.replace(/\s+$/, '');
  if (!trimmed) return replacement + '\n';
  return `${trimmed}\n\n${replacement}\n`;
}

module.exports = {
  slugify,
  parseFrontmatter,
  serializeFrontmatter,
  extractLinksAndTags,
  updateManagedSection,
};
