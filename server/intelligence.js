'use strict';

const zlib = require('node:zlib');
const { slugify } = require('./markdown');

const STOPWORDS = new Set([
  // Turkish
  've', 'ile', 'ama', 'fakat', 'ancak', 'lakin', 'veya', 'ya', 'da', 'de',
  'ki', 'bu', 'şu', 'o', 'bir', 'iki', 'ben', 'sen', 'biz', 'siz', 'onlar',
  'benim', 'senin', 'bizim', 'sizin', 'onların', 'bana', 'sana', 'bize',
  'için', 'gibi', 'kadar', 'göre', 'daha', 'en', 'çok', 'az', 'hiç', 'hep',
  'her', 'bazı', 'tüm', 'bütün', 'şey', 'olarak', 'oldu', 'olan', 'olur',
  'olsun', 'değil', 'var', 'yok', 'mı', 'mi', 'mu', 'mü', 'ne', 'nasıl',
  'neden', 'niçin', 'kim', 'nerede', 'zaman', 'şimdi', 'sonra', 'önce',
  'üzere', 'karşı', 'doğru', 'kendi', 'hem', 'ise', 'diye', 'eğer', 'çünkü',
  // English
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'when',
  'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'to', 'with',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
  'do', 'does', 'did', 'will', 'would', 'should', 'can', 'could', 'may',
  'i', 'me', 'my', 'you', 'your', 'we', 'our', 'they', 'their', 'it', 'its',
  'this', 'that', 'these', 'those', 'as', 'not', 'no', 'yes', 'so', 'just',
]);

/**
 * Turkish-aware lowercasing.
 * @param {string} str
 * @returns {string}
 */
function toTurkishLower(str) {
  return String(str || '')
    .replace(/İ/g, 'i')
    .replace(/I/g, 'ı')
    .toLowerCase();
}

/**
 * Tokenizes bilingual (TR+EN) text into words and 4-char n-grams for morphological resilience.
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text) {
  const lower = toTurkishLower(text);
  const rawWords = lower.match(/[\p{L}\p{N}]+/gu) || [];
  const tokens = [];

  for (const word of rawWords) {
    if (word.length < 2 || STOPWORDS.has(word)) continue;
    tokens.push(word);
    // Add 4-char character n-grams for words >= 5 chars to handle Turkish agglutination
    if (word.length >= 5) {
      const limit = Math.min(word.length - 3, 6);
      for (let i = 0; i < limit; i++) {
        tokens.push(`~${word.slice(i, i + 4)}`);
      }
    }
  }
  return tokens;
}

/**
 * Computes a sparse L2-normalized term-frequency vector (top 64 features).
 * @param {string} text
 * @returns {Record<string, number>}
 */
function computeTfVector(text) {
  const tokens = tokenize(text);
  if (tokens.length === 0) return {};

  const counts = new Map();
  for (const tok of tokens) {
    const weight = tok.startsWith('~') ? 0.45 : 1.0;
    counts.set(tok, (counts.get(tok) || 0) + weight);
  }

  // Sublinear TF scaling: 1 + ln(tf)
  const scored = [];
  for (const [tok, tf] of counts.entries()) {
    scored.push([tok, 1 + Math.log(tf)]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  const top = scored.slice(0, 64);

  let normSq = 0;
  for (const [, val] of top) normSq += val * val;
  const norm = Math.sqrt(normSq) || 1;

  const vec = {};
  for (const [tok, val] of top) {
    vec[tok] = Number((val / norm).toFixed(5));
  }
  return vec;
}

/**
 * Computes cosine similarity between two sparse vectors.
 * @param {Record<string, number>} vecA
 * @param {Record<string, number>} vecB
 * @returns {number}
 */
function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB) return 0;
  const keysA = Object.keys(vecA);
  const keysB = Object.keys(vecB);
  if (keysA.length === 0 || keysB.length === 0) return 0;

  // Iterate over the smaller vector
  const [small, large] = keysA.length <= keysB.length ? [vecA, vecB] : [vecB, vecA];
  let dot = 0;
  for (const k of Object.keys(small)) {
    if (large[k] !== undefined) {
      dot += small[k] * large[k];
    }
  }
  return Math.max(0, Math.min(1, dot));
}

/**
 * Parses all <brain_update>...</brain_update> blocks from AI output text.
 * @param {string} text
 * @returns {{
 *   found: boolean,
 *   facts: Array<{ category: string, key: string, value: string, confidence: number }>,
 *   project: string|null,
 *   summary: string|null,
 *   decisions: string[],
 *   tasks: string[],
 *   tags: string[]
 * }}
 */
function parseBrainUpdateBlocks(text) {
  const result = {
    found: false,
    facts: [],
    project: null,
    summary: null,
    decisions: [],
    tasks: [],
    tags: [],
  };
  if (!text || typeof text !== 'string') return result;

  const regex = /<brain_update>([\s\S]*?)<\/brain_update>/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    let rawJson = match[1].trim();
    // Tolerate markdown code fences inside the tag
    rawJson = rawJson.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    if (!rawJson) continue;

    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      // Attempt extracting first JSON object substring
      const braceStart = rawJson.indexOf('{');
      const braceEnd = rawJson.lastIndexOf('}');
      if (braceStart >= 0 && braceEnd > braceStart) {
        try {
          parsed = JSON.parse(rawJson.slice(braceStart, braceEnd + 1));
        } catch {
          continue;
        }
      } else {
        continue;
      }
    }

    if (!parsed || typeof parsed !== 'object') continue;
    result.found = true;

    if (typeof parsed.project === 'string' && parsed.project.trim()) {
      result.project = parsed.project.trim();
    }
    if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
      result.summary = parsed.summary.trim();
    }
    if (Array.isArray(parsed.facts)) {
      for (const f of parsed.facts) {
        if (!f || typeof f !== 'object') continue;
        const val = String(f.value || '').trim();
        if (!val) continue;
        const category = slugify(f.category || 'genel') || 'genel';
        const key = slugify(f.key || val.slice(0, 40)) || 'bilgi';
        const conf = typeof f.confidence === 'number' ? Math.max(0.1, Math.min(1, f.confidence)) : 0.9;
        result.facts.push({ category, key, value: val.slice(0, 300), confidence: conf });
      }
    }
    if (Array.isArray(parsed.decisions)) {
      for (const d of parsed.decisions) {
        if (typeof d === 'string' && d.trim()) result.decisions.push(d.trim());
      }
    }
    if (Array.isArray(parsed.tasks)) {
      for (const t of parsed.tasks) {
        if (typeof t === 'string' && t.trim()) result.tasks.push(t.trim());
      }
    }
    if (Array.isArray(parsed.tags)) {
      for (const tag of parsed.tags) {
        if (typeof tag === 'string' && tag.trim()) {
          result.tags.push(tag.trim().replace(/^#/, ''));
        }
      }
    }
  }

  return result;
}

/**
 * Normalizes and truncates an extracted clause.
 * @param {string} str
 * @returns {string}
 */
function cleanClause(str) {
  return String(str || '')
    .replace(/\s+/g, ' ')
    .replace(/^[,;:\-–\s]+|[,;:\-–.\s]+$/g, '')
    .trim()
    .slice(0, 180);
}

/**
 * Heuristically extracts high-signal user facts, preferences, tools, constraints, goals, and decisions.
 * @param {Array<{ role: string, content: string }>} messages
 * @param {string} sourceAi
 * @returns {Array<{ category: string, key: string, value: string, confidence: number, sourceAi: string }>}
 */
function extractFactsFromConversation(messages, sourceAi = 'manual') {
  const extracted = [];
  const seen = new Set();

  function addFact(category, keyHint, value, confidence) {
    const cleanVal = cleanClause(value);
    if (cleanVal.length < 4) return;
    const key = (slugify(keyHint) || slugify(cleanVal.slice(0, 36)) || 'not').slice(0, 60);
    const dedup = `${category}::${key}::${toTurkishLower(cleanVal)}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    extracted.push({
      category,
      key,
      value: cleanVal,
      confidence,
      sourceAi: sourceAi || 'manual',
    });
  }

  const userPatterns = [
    // Identity (kimlik)
    { category: 'kimlik', key: 'meslek-rol', conf: 0.85, re: /\b(?:ben\s+bir|mesleğim|unvanım|alanım)\s+([^.!?\n,;]{3,90})/gi },
    { category: 'kimlik', key: 'isim', conf: 0.88, re: /\b(?:adım|ismim|benim\s+adım)\s+([A-ZÇĞİÖŞÜa-zçğıöşü\s]{2,40})/gi },
    { category: 'kimlik', key: 'role', conf: 0.85, re: /\b(?:i\s+am\s+a|my\s+role\s+is|i\s+work\s+as)\s+([^.!?\n,;]{3,90})/gi },

    // Technology / AI Stack (teknoloji)
    { category: 'teknoloji', key: 'aktif-araclar', conf: 0.86, re: /\b(?:şuan|şu\s*an|aktif\s+olarak|genelde)\s+(?:ben\s+)?([^.!?\n]{4,110}?\bkullanıyorum)\b/gi },
    { category: 'teknoloji', key: 'abonelik-plani', conf: 0.88, re: /\b([^.!?\n,;]{3,90}?\b(?:pro\s+versiyonundayım|versiyonundayım|free\s+kullanıyorum|ücretsiz\s+kullanıyorum))\b/gi },
    { category: 'teknoloji', key: 'tech-stack', conf: 0.82, re: /\b(?:stack(?:'|’)im|kullandığım\s+(?:dil|teknoloji|araçlar))\s*(?::|ise)?\s*([^.!?\n]{3,110})/gi },
    { category: 'teknoloji', key: 'tools-used', conf: 0.82, re: /\b(?:i\s+use|my\s+stack\s+is|currently\s+using)\s+([^.!?\n,;]{3,100})/gi },

    // Constraints (kisit)
    { category: 'kisit', key: 'maliyet-kisiti', conf: 0.9, re: /\b([^.!?\n,;]{3,100}?\bpara\s+vermek\s+istemiyorum)\b/gi },
    { category: 'kisit', key: 'yerel-calisma', conf: 0.9, re: /\b([^.!?\n,;]{3,100}?\blokalde\s+çalışsın)\b/gi },
    { category: 'kisit', key: 'kesin-kisit', conf: 0.84, re: /\b(?:asla|kesinlikle)\s+([^.!?\n]{4,100}?(?:olmasın|istemiyorum|kullanma))/gi },
    { category: 'kisit', key: 'local-constraint', conf: 0.86, re: /\b(?:must\s+run\s+locally|no\s+paid\s+subscription|zero\s+cost)\b[^.!?\n]{0,80}/gi },

    // Preferences (tercih)
    { category: 'tercih', key: 'genel-tercih', conf: 0.82, re: /\b(?:tercihim|tercih\s+ediyorum|sevdiğim\s+yaklaşım)\s*(?::|ise)?\s*([^.!?\n]{4,110})/gi },
    { category: 'tercih', key: 'calisma-sekli', conf: 0.8, re: /\b([^.!?\n,;]{5,110}?\bolsun\s+istiyorum)\b/gi },
    { category: 'tercih', key: 'preference', conf: 0.82, re: /\b(?:i\s+prefer|always\s+use|please\s+keep)\s+([^.!?\n,;]{4,100})/gi },

    // Goals (hedef)
    { category: 'hedef', key: 'ana-hedef', conf: 0.84, re: /\b(?:hedefim|amacım|vizyonum)\s*(?::|ise)?\s*([^.!?\n]{4,120})/gi },
    { category: 'hedef', key: 'hedef-sistem', conf: 0.8, re: /\b([^.!?\n,;]{5,110}?\b(?:kurmak|yapmak|geliştirmek)\s+istiyorum)\b/gi },
    { category: 'hedef', key: 'goal', conf: 0.82, re: /\b(?:my\s+goal\s+is|i\s+want\s+to\s+build)\s+([^.!?\n,;]{4,110})/gi },

    // Decisions (karar)
    { category: 'karar', key: 'karar-kaydi', conf: 0.88, re: /\b(?:karar|mimari\s+seçim|decision)\s*:\s*([^.!?\n]{4,140})/gi },
  ];

  for (const msg of messages || []) {
    if (!msg || typeof msg.content !== 'string') continue;
    // Strip <brain_update> blocks before heuristic pass so we don't duplicate
    const text = msg.content.replace(/<brain_update>[\s\S]*?<\/brain_update>/gi, ' ').trim();
    if (!text) continue;

    if (msg.role === 'user') {
      for (const pat of userPatterns) {
        pat.re.lastIndex = 0;
        let m;
        while ((m = pat.re.exec(text)) !== null) {
          const val = m[1] || m[0];
          // Use a compact key derived from matched phrase to avoid collisions across different facts in same category
          const subKey = `${pat.key}-${slugify(val.split(/\s+/).slice(0, 4).join(' '))}`;
          addFact(pat.category, subKey, val, pat.conf);
        }
      }
    } else if (msg.role === 'assistant') {
      // Only capture explicit decision declarations in assistant messages
      const decRe = /(?:^|\n)\s*(?:[-*]|\*\*|)?\s*(?:Karar|Mimari\s+Karar|Decision)\s*:\s*([^\n]{5,150})/gi;
      let m;
      while ((m = decRe.exec(text)) !== null) {
        const val = m[1].replace(/\*\*/g, '').trim();
        addFact('karar', `karar-${slugify(val.split(/\s+/).slice(0, 4).join(' '))}`, val, 0.84);
      }
    }
  }

  return extracted;
}

/**
 * Classifies a conversation or note into an existing project or creates/routes to 'genel'.
 * @param {{ title?: string, text?: string, explicitProject?: string, projects?: Array<{ slug: string, name: string, description?: string, keywords?: string[] }> }} params
 * @returns {{ slug: string, name: string, score: number, reason: string }}
 */
function classifyProject({ title = '', text = '', explicitProject = '', projects = [] }) {
  if (explicitProject && explicitProject.trim()) {
    const clean = explicitProject.trim();
    const s = slugify(clean) || 'genel';
    const existing = projects.find((p) => p.slug === s || toTurkishLower(p.name) === toTurkishLower(clean));
    return {
      slug: existing ? existing.slug : s,
      name: existing ? existing.name : clean,
      score: 1.0,
      reason: 'explicit',
    };
  }

  const combined = `${title}\n${text}`;
  // Inline declaration: "proje: X" or "project: X"
  const inlineMatch = combined.match(/(?:^|\n)\s*(?:proje|project)\s*:\s*([^\n,;]{2,50})/i);
  if (inlineMatch) {
    const clean = inlineMatch[1].trim();
    const s = slugify(clean);
    if (s && s !== 'genel') {
      const existing = projects.find((p) => p.slug === s || toTurkishLower(p.name) === toTurkishLower(clean));
      return {
        slug: existing ? existing.slug : s,
        name: existing ? existing.name : clean,
        score: 0.95,
        reason: 'inline-declaration',
      };
    }
  }

  // Named "<X> projesi"
  const projesiMatch = combined.match(/\b([A-ZÇĞİÖŞÜa-zçğıöşü0-9_-]{3,32})\s+projesi(?:nde|ni|ne|yle)?\b/i);
  if (projesiMatch) {
    const candidate = projesiMatch[1].trim();
    const candLower = toTurkishLower(candidate);
    if (!STOPWORDS.has(candLower) && !['bu', 'şu', 'yeni', 'bir', 'mevcut', 'ana'].includes(candLower)) {
      const s = slugify(candidate);
      const existing = projects.find((p) => p.slug === s);
      if (existing) {
        return { slug: existing.slug, name: existing.name, score: 0.85, reason: 'named-project' };
      }
    }
  }

  // TF-IDF + keyword match against existing projects (excluding 'genel')
  const candidates = (projects || []).filter((p) => p.slug && p.slug !== 'genel');
  if (candidates.length === 0) {
    return { slug: 'genel', name: 'Genel', score: 0, reason: 'default' };
  }

  const docVec = computeTfVector(combined);
  const lowerCombined = toTurkishLower(combined);
  let best = { slug: 'genel', name: 'Genel', score: 0, reason: 'default' };

  for (const proj of candidates) {
    const projKeywords = Array.isArray(proj.keywords) ? proj.keywords : [];
    const projProfileText = [proj.name, proj.slug.replace(/-/g, ' '), proj.description || '', ...projKeywords].join(' ');
    const projVec = computeTfVector(projProfileText);
    let score = cosineSimilarity(docVec, projVec);

    // Direct name/keyword boost
    const nameLower = toTurkishLower(proj.name);
    if (nameLower.length >= 3 && lowerCombined.includes(nameLower)) {
      score += 0.35;
    }
    for (const kw of projKeywords) {
      const kwLower = toTurkishLower(kw);
      if (kwLower.length >= 3 && lowerCombined.includes(kwLower)) {
        score += 0.14;
      }
    }

    score = Math.min(1, score);
    if (score > best.score) {
      best = { slug: proj.slug, name: proj.name, score: Number(score.toFixed(3)), reason: 'tfidf-match' };
    }
  }

  if (best.score >= 0.18) {
    return best;
  }
  return { slug: 'genel', name: 'Genel', score: 0, reason: 'default' };
}

/**
 * Pure-JS ZIP extractor using node:zlib. Extracts matching entry buffers by filename.
 * @param {Buffer} buf
 * @returns {Array<{ filename: string, data: Buffer }>}
 */
const MAX_ZIP_ENTRY_BYTES = 1024 * 1024 * 1024; // a tiny archive must not be able to fill the memory

function extractZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Geçersiz ZIP arşivi');
  }

  // Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('ZIP End of Central Directory bulunamadı');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let ptr = cdOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const fnameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const filename = buf.slice(ptr + 46, ptr + 46 + fnameLen).toString('utf8');

    ptr += 46 + fnameLen + extraLen + commentLen;

    if (filename.endsWith('/')) continue;
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }
    const localFnameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localFnameLen + localExtraLen;
    const compressedSlice = buf.slice(dataStart, dataStart + compressedSize);

    let data;
    if (compressionMethod === 0) {
      data = compressedSlice;
    } else if (compressionMethod === 8) {
      data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } else {
      continue;
    }
    entries.push({ filename, data });
  }

  return entries;
}

/**
 * Extracts linear message list from a ChatGPT conversation mapping DAG.
 * @param {Record<string, any>} conv
 * @returns {Array<{ role: string, content: string, timestamp: string|null }>}
 */
function parseChatGptMapping(conv) {
  const mapping = conv && conv.mapping;
  if (!mapping || typeof mapping !== 'object') return [];

  const chain = [];
  if (conv.current_node && mapping[conv.current_node]) {
    let cursor = conv.current_node;
    const guard = new Set();
    while (cursor && mapping[cursor] && !guard.has(cursor)) {
      guard.add(cursor);
      chain.push(mapping[cursor]);
      cursor = mapping[cursor].parent;
    }
    chain.reverse();
  } else {
    // Fallback: root-to-leaf DFS taking first child path
    const roots = Object.values(mapping).filter((n) => !n.parent || !mapping[n.parent]);
    const visited = new Set();
    const walk = (node) => {
      if (!node || visited.has(node.id)) return;
      visited.add(node.id);
      chain.push(node);
      if (Array.isArray(node.children)) {
        for (const childId of node.children) {
          walk(mapping[childId]);
        }
      }
    };
    for (const r of roots) walk(r);
  }

  const messages = [];
  for (const node of chain) {
    const msg = node && node.message;
    if (!msg || !msg.author) continue;
    const role = msg.author.role;
    if (role !== 'user' && role !== 'assistant') continue;

    let content = '';
    if (msg.content && Array.isArray(msg.content.parts)) {
      content = msg.content.parts
        .map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : '')))
        .filter(Boolean)
        .join('\n')
        .trim();
    } else if (msg.content && typeof msg.content.text === 'string') {
      content = msg.content.text.trim();
    }
    if (!content) continue;

    const ts = msg.create_time ? new Date(msg.create_time * 1000).toISOString() : null;
    messages.push({ role, content, timestamp: ts });
  }
  return messages;
}

/**
 * Strips basic HTML tags from Gemini Google Takeout snippets.
 * @param {string} html
 * @returns {string}
 */
function stripHtml(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim();
}

/**
 * Parses ChatGPT (.zip or conversations.json), Claude (conversations.json),
 * Gemini Takeout/JSON, or raw pasted transcript text into normalized conversation objects.
 * @param {{ buffer?: Buffer, text?: string, filename?: string, sourceHint?: string }} params
 * @returns {Array<{ source: string, externalId: string|null, title: string, createdAt: string, updatedAt: string, messages: Array<{ role: string, content: string, timestamp: string|null }> }>}
 */
function parseExportPayload({ buffer, text, filename = '', sourceHint = '' }) {
  let rawText = typeof text === 'string' ? text : '';
  const lowerFilename = String(filename || '').toLowerCase();

  // Handle ZIP archive (e.g. ChatGPT data export zip)
  if (buffer && (lowerFilename.endsWith('.zip') || (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b))) {
    const entries = extractZipEntries(buffer);
    const target =
      entries.find((e) => /(?:^|\/)conversations\.json$/i.test(e.filename)) ||
      entries.find((e) => e.filename.toLowerCase().endsWith('.json'));
    if (!target) {
      throw new Error('ZIP içinde conversations.json veya JSON dosyası bulunamadı');
    }
    rawText = target.data.toString('utf8');
  } else if (buffer && !rawText) {
    rawText = buffer.toString('utf8');
  }

  rawText = rawText.replace(/^\uFEFF/, '').trim();
  if (!rawText) return [];

  // Attempt JSON parsing first
  if (rawText.startsWith('{') || rawText.startsWith('[')) {
    try {
      const json = JSON.parse(rawText);
      const items = Array.isArray(json)
        ? json
        : Array.isArray(json.conversations)
          ? json.conversations
          : [json];

      const conversations = [];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;

        // 1. ChatGPT format: has `mapping`
        if (item.mapping && typeof item.mapping === 'object') {
          const messages = parseChatGptMapping(item);
          if (messages.length === 0) continue;
          const createdAt = item.create_time
            ? new Date(item.create_time * 1000).toISOString()
            : (messages[0].timestamp || new Date().toISOString());
          const updatedAt = item.update_time
            ? new Date(item.update_time * 1000).toISOString()
            : createdAt;
          conversations.push({
            source: 'chatgpt',
            externalId: item.id || item.conversation_id || null,
            title: item.title || 'ChatGPT Sohbeti',
            createdAt,
            updatedAt,
            messages,
          });
          continue;
        }

        // 2. Claude format: has `chat_messages`
        if (Array.isArray(item.chat_messages)) {
          const messages = [];
          for (const cm of item.chat_messages) {
            if (!cm) continue;
            const role = cm.sender === 'human' || cm.role === 'user' ? 'user' : 'assistant';
            let content = typeof cm.text === 'string' ? cm.text.trim() : '';
            if (!content && Array.isArray(cm.content)) {
              content = cm.content
                .map((part) => (typeof part === 'string' ? part : (part && part.text ? part.text : '')))
                .filter(Boolean)
                .join('\n')
                .trim();
            }
            if (!content) continue;
            messages.push({
              role,
              content,
              timestamp: cm.created_at || cm.updated_at || null,
            });
          }
          if (messages.length === 0) continue;
          conversations.push({
            source: 'claude',
            externalId: item.uuid || item.id || null,
            title: item.name || item.title || 'Claude Sohbeti',
            createdAt: item.created_at || new Date().toISOString(),
            updatedAt: item.updated_at || item.created_at || new Date().toISOString(),
            messages,
          });
          continue;
        }

        // 3. Gemini Google Takeout My Activity format
        if (item.header === 'Gemini Apps' || Array.isArray(item.safeHtmlItem) || (item.title && item.time && !item.messages)) {
          const promptText = String(item.title || '')
            .replace(/^(?:Prompted|Asked)\s+/i, '')
            .trim();
          const htmlAnswer = Array.isArray(item.safeHtmlItem)
            ? item.safeHtmlItem.map((h) => stripHtml(h.html || '')).filter(Boolean).join('\n\n')
            : '';
          const messages = [];
          if (promptText) messages.push({ role: 'user', content: promptText, timestamp: item.time || null });
          if (htmlAnswer) messages.push({ role: 'assistant', content: htmlAnswer, timestamp: item.time || null });
          if (messages.length === 0) continue;
          conversations.push({
            source: 'gemini',
            externalId: item.id || null,
            title: promptText.slice(0, 70) || 'Gemini Aktivitesi',
            createdAt: item.time || new Date().toISOString(),
            updatedAt: item.time || new Date().toISOString(),
            messages,
          });
          continue;
        }

        // 4. Generic normalized conversation object { title, source, messages }
        if (Array.isArray(item.messages)) {
          const messages = item.messages
            .filter((m) => m && typeof m.content === 'string' && m.content.trim())
            .map((m) => ({
              role: m.role === 'user' || m.role === 'human' ? 'user' : 'assistant',
              content: m.content.trim(),
              timestamp: m.timestamp || null,
            }));
          if (messages.length === 0) continue;
          const src = slugify(item.source || sourceHint || 'gemini') || 'gemini';
          conversations.push({
            source: ['chatgpt', 'gemini', 'claude'].includes(src) ? src : 'manual',
            externalId: item.externalId || item.id || null,
            title: item.title || 'İçe Aktarılan Sohbet',
            createdAt: item.createdAt || new Date().toISOString(),
            updatedAt: item.updatedAt || item.createdAt || new Date().toISOString(),
            messages,
          });
        }
      }

      if (conversations.length > 0) return conversations;
    } catch {
      // Fall through to raw transcript parser
    }
  }

  // Raw pasted transcript parser
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const turnRegex = /^(User|Sen|Kullanıcı|Ben|Human|You|ChatGPT|GPT|Claude|Gemini|Assistant|Asistan)\s*:\s*(.*)$/i;
  const messages = [];
  let detectedSource = ['chatgpt', 'gemini', 'claude'].includes(sourceHint) ? sourceHint : 'manual';
  let current = null;

  for (const line of lines) {
    const m = line.match(turnRegex);
    if (m) {
      if (current && current.content.trim()) {
        messages.push({ role: current.role, content: current.content.trim(), timestamp: null });
      }
      const speaker = toTurkishLower(m[1]);
      const isUser = ['user', 'sen', 'kullanıcı', 'ben', 'human', 'you'].includes(speaker);
      if (!isUser && detectedSource === 'manual') {
        if (speaker.includes('gpt')) detectedSource = 'chatgpt';
        else if (speaker.includes('claude')) detectedSource = 'claude';
        else if (speaker.includes('gemini')) detectedSource = 'gemini';
      }
      current = { role: isUser ? 'user' : 'assistant', content: m[2] || '' };
    } else if (current) {
      current.content += (current.content ? '\n' : '') + line;
    } else {
      current = { role: 'user', content: line };
    }
  }
  if (current && current.content.trim()) {
    messages.push({ role: current.role, content: current.content.trim(), timestamp: null });
  }

  if (messages.length === 0) return [];
  const firstUserMsg = messages.find((m) => m.role === 'user') || messages[0];
  const title = firstUserMsg.content.split('\n')[0].slice(0, 72) || 'Yapıştırılan Sohbet';
  const now = new Date().toISOString();
  return [{
    source: detectedSource,
    externalId: null,
    title,
    createdAt: now,
    updatedAt: now,
    messages,
  }];
}

module.exports = {
  toTurkishLower,
  tokenize,
  computeTfVector,
  cosineSimilarity,
  parseBrainUpdateBlocks,
  extractFactsFromConversation,
  classifyProject,
  extractZipEntries,
  parseExportPayload,
};
