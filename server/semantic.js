'use strict';

/**
 * Optional meaning-based (semantic) search.
 *
 * Notes and active memory facts are split into chunks and turned into embedding
 * vectors by a local Ollama server (default model: bge-m3, which handles Turkish
 * and English). Vectors live in the same SQLite database as everything else.
 * Search embeds the query, finds the closest chunks and blends them with the
 * existing keyword search, so "which database did we pick?" can find a note that
 * only says "SQLite seçildi".
 *
 * Nothing leaves the machine: Ollama runs locally. When it is off or missing,
 * every caller falls back to keyword search.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseFrontmatter, slugify } = require('./markdown');

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  url: 'http://127.0.0.1:11434',
  model: 'bge-m3',
  // Cosine similarity a chunk needs before it counts as a match. Depends on the model.
  minScore: 0.5,
});

const CHUNK_CHARS = 1200;
const CHUNK_OVERLAP = 150;
const MAX_CHUNKS_PER_ITEM = 80;
const EMBED_BATCH = 16;
const INDEX_DEBOUNCE_MS = 4000;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** Splits text into overlapping chunks, preferring paragraph and sentence breaks. */
function chunkText(text) {
  const clean = String(text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return [];
  if (clean.length <= CHUNK_CHARS) return [clean];
  const chunks = [];
  let start = 0;
  while (start < clean.length && chunks.length < MAX_CHUNKS_PER_ITEM) {
    let end = Math.min(clean.length, start + CHUNK_CHARS);
    if (end < clean.length) {
      const windowText = clean.slice(start + CHUNK_CHARS * 0.5, end);
      const breakAt = Math.max(windowText.lastIndexOf('\n\n'), windowText.lastIndexOf('. '), windowText.lastIndexOf('\n'));
      if (breakAt > 0) end = start + Math.floor(CHUNK_CHARS * 0.5) + breakAt + 1;
    }
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(end - CHUNK_OVERLAP, start + 1);
  }
  return chunks.filter(Boolean);
}

function normalizeVector(values) {
  const vec = Float32Array.from(values);
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  return vec;
}

function dot(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

class SemanticIndex {
  /**
   * @param {import('./brain').BrainEngine} brain
   * @param {{ fetchImpl?: typeof fetch }} [options]
   */
  constructor(brain, options = {}) {
    this.brain = brain;
    this.fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
    this.configPath = path.join(brain.dataDir, 'semantic.json');
    this.config = this._loadConfig();
    this.indexing = false;
    this.rerunRequested = false;
    this.progress = { done: 0, total: 0 };
    this.lastError = '';
    this.lastIndexedAt = null;
    this.timer = null;
    this.cache = null;
    this.onChange = null;

    brain.db.exec(`
      CREATE TABLE IF NOT EXISTS semantic_chunks (
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        chunk INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        vector BLOB NOT NULL,
        PRIMARY KEY (item_type, item_id, chunk)
      );
    `);
  }

  _loadConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      return { ...DEFAULT_CONFIG, ...raw };
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }

  configure({ enabled, url, model, minScore } = {}) {
    const next = { ...this.config };
    if (typeof enabled === 'boolean') next.enabled = enabled;
    if (typeof url === 'string' && url.trim()) {
      const u = new URL(url.trim());
      if (!/^https?:$/.test(u.protocol)) throw new Error('Ollama URL must start with http:// or https://');
      next.url = u.origin;
    }
    if (typeof model === 'string' && model.trim()) next.model = model.trim();
    if (minScore !== undefined && Number.isFinite(Number(minScore))) {
      next.minScore = Math.min(0.95, Math.max(0.05, Number(minScore)));
    }
    const modelChanged = next.model !== this.config.model;
    this.config = next;
    fs.writeFileSync(this.configPath, JSON.stringify(next, null, 2));
    this.lastError = '';
    if (modelChanged) {
      // Vectors from different models cannot be compared.
      this.brain.db.prepare('DELETE FROM semantic_chunks').run();
      this.cache = null;
    }
    if (next.enabled && this.timer !== null) this.scheduleIndex(0);
    return this.getStatus();
  }

  /** Starts background indexing: once now, then after every change to notes or facts. */
  start() {
    if (this.onChange) return;
    this.onChange = () => this.scheduleIndex();
    this.brain.events.on('change', this.onChange);
    this.timer = 0;
    this.scheduleIndex(1500);
  }

  stop() {
    if (this.onChange) this.brain.events.removeListener('change', this.onChange);
    this.onChange = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  scheduleIndex(delay = INDEX_DEBOUNCE_MS) {
    if (!this.config.enabled) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = 0;
      this.indexPending().catch(() => { /* error kept in lastError */ });
    }, delay);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  countIndexed() {
    const row = this.brain.db.prepare(`
      SELECT COUNT(DISTINCT item_type || ':' || item_id) AS items, COUNT(*) AS chunks
      FROM semantic_chunks WHERE model = ?
    `).get(this.config.model);
    return { items: row.items || 0, chunks: row.chunks || 0 };
  }

  isReady() {
    return Boolean(this.config.enabled) && this.countIndexed().chunks > 0;
  }

  getStatus() {
    const counts = this.countIndexed();
    const totalItems = this._collectItems().length;
    return {
      enabled: Boolean(this.config.enabled),
      url: this.config.url,
      model: this.config.model,
      minScore: this.config.minScore,
      indexing: this.indexing,
      progress: { ...this.progress },
      indexedItems: counts.items,
      indexedChunks: counts.chunks,
      totalItems,
      ready: Boolean(this.config.enabled) && counts.chunks > 0,
      lastError: this.lastError,
      lastIndexedAt: this.lastIndexedAt,
    };
  }

  async embed(texts, { timeoutMs = 120000 } = {}) {
    let res;
    try {
      res = await this.fetchImpl(`${this.config.url}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.config.model, input: texts }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = new Error(`Ollama is not reachable at ${this.config.url}. Is it installed and running?`);
      e.code = 'unreachable';
      e.cause = err;
      throw e;
    }
    let data = {};
    try { data = await res.json(); } catch { data = {}; }
    if (!res.ok) {
      const msg = String(data.error || `HTTP ${res.status}`);
      const e = new Error(/not found|pull/i.test(msg)
        ? `Model "${this.config.model}" is not installed. Run: ollama pull ${this.config.model}`
        : `Ollama error: ${msg}`);
      e.code = /not found|pull/i.test(msg) ? 'model-missing' : 'ollama-error';
      throw e;
    }
    if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
      throw new Error('Ollama returned an unexpected embedding response');
    }
    return data.embeddings.map(normalizeVector);
  }

  /** Every note and active fact, with the text that gets embedded. */
  _collectItems() {
    const items = [];
    for (const n of this.brain.db.prepare('SELECT path, title, content_hash FROM notes').all()) {
      items.push({ type: 'note', id: n.path, title: n.title, hash: n.content_hash });
    }
    for (const f of this.brain.db.prepare("SELECT id, category, fact_key, fact_value FROM user_facts WHERE status = 'active'").all()) {
      const text = `${f.fact_key}: ${f.fact_value} (${f.category})`;
      items.push({ type: 'fact', id: f.id, text, hash: sha256(text) });
    }
    return items;
  }

  _itemText(item) {
    if (item.type === 'fact') return item.text;
    const note = this.brain.readNote(item.id);
    if (!note) return '';
    const body = parseFrontmatter(note.content).body || '';
    return `${item.title}\n\n${body}`;
  }

  /** Embeds notes and facts that are new or changed since the last run; drops removed ones. */
  async indexPending() {
    if (!this.config.enabled) return this.getStatus();
    if (this.indexing) {
      this.rerunRequested = true;
      return this.getStatus();
    }
    this.indexing = true;
    this.lastError = '';
    const db = this.brain.db;
    try {
      const items = this._collectItems();
      const known = new Map();
      for (const r of db.prepare('SELECT item_type, item_id, content_hash, model FROM semantic_chunks WHERE chunk = 0').all()) {
        known.set(`${r.item_type}:${r.item_id}`, r);
      }
      const wanted = new Set(items.map((i) => `${i.type}:${i.id}`));
      const del = db.prepare('DELETE FROM semantic_chunks WHERE item_type = ? AND item_id = ?');
      for (const key of known.keys()) {
        if (!wanted.has(key)) {
          const [type, ...rest] = key.split(':');
          del.run(type, rest.join(':'));
        }
      }

      const stale = items.filter((i) => {
        const k = known.get(`${i.type}:${i.id}`);
        return !k || k.content_hash !== i.hash || k.model !== this.config.model;
      });
      this.progress = { done: 0, total: stale.length };
      const insert = db.prepare(`
        INSERT INTO semantic_chunks (item_type, item_id, chunk, content_hash, model, vector)
        VALUES (?, ?, ?, ?, ?, ?)
      `);

      for (const item of stale) {
        const chunks = chunkText(this._itemText(item));
        const vectors = [];
        for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
          vectors.push(...await this.embed(chunks.slice(i, i + EMBED_BATCH)));
        }
        db.exec('BEGIN');
        try {
          del.run(item.type, item.id);
          vectors.forEach((v, idx) => {
            insert.run(item.type, item.id, idx, item.hash, this.config.model, Buffer.from(v.buffer, v.byteOffset, v.byteLength));
          });
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
        this.progress.done += 1;
        this.cache = null;
      }
      this.lastIndexedAt = new Date().toISOString();
    } catch (err) {
      this.lastError = err && err.message ? err.message : String(err);
      throw err;
    } finally {
      this.indexing = false;
      this.cache = null;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.scheduleIndex(500);
      }
    }
    return this.getStatus();
  }

  _loadVectors() {
    if (this.cache && this.cache.model === this.config.model) return this.cache.rows;
    const rows = this.brain.db.prepare('SELECT item_type, item_id, chunk, vector FROM semantic_chunks WHERE model = ?')
      .all(this.config.model)
      .map((r) => {
        const buf = Buffer.from(r.vector);
        const copy = new Uint8Array(buf.length);
        copy.set(buf);
        return { type: r.item_type, id: r.item_id, chunk: r.chunk, vec: new Float32Array(copy.buffer) };
      });
    this.cache = { model: this.config.model, rows };
    return rows;
  }

  /**
   * Closest notes and facts to the query by meaning.
   * @returns {Promise<Array<{ type: 'note'|'fact', id: string, similarity: number }>>}
   */
  async search(query, { limit = 20 } = {}) {
    const [qVec] = await this.embed([String(query)], { timeoutMs: 15000 });
    const best = new Map();
    for (const row of this._loadVectors()) {
      const sim = dot(qVec, row.vec);
      const key = `${row.type}:${row.id}`;
      const prev = best.get(key);
      if (!prev || sim > prev.similarity) best.set(key, { type: row.type, id: row.id, similarity: sim });
    }
    return [...best.values()]
      .filter((h) => h.similarity >= this.config.minScore)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);
  }

  /**
   * Keyword search blended with meaning-based matches. Same shape as brain.hybridSearch,
   * plus `semantic` (whether meaning-based matching took part) and `matchedBy` on notes/facts.
   */
  async searchHybrid({ query, project = 'all', source = 'all', limit = 20 } = {}) {
    const max = Math.max(1, Math.min(50, Number(limit) || 20));
    const lexical = this.brain.hybridSearch({ query, project, source, limit: Math.min(50, max * 2) });
    const q = String(query || '').trim();
    const trim = (r, semantic, semanticError) => ({
      notes: r.notes.slice(0, max),
      conversations: r.conversations.slice(0, max),
      facts: r.facts.slice(0, max),
      semantic,
      ...(semanticError ? { semanticError } : {}),
    });
    if (!q || !this.isReady()) return trim(lexical, false);

    let hits;
    try {
      hits = await this.search(q, { limit: max * 2 });
    } catch (err) {
      this.lastError = err.message;
      return trim(lexical, false, err.message);
    }

    // Similarity above minScore adds up to 0.6 to the keyword score.
    const boost = (sim) => {
      const span = Math.max(0.05, 1 - this.config.minScore);
      return Math.min(1, (sim - this.config.minScore) / span) * 0.6;
    };
    const projFilter = project && project !== 'all' ? slugify(project) : null;

    const notes = new Map(lexical.notes.map((n) => [n.path, { ...n, matchedBy: 'keyword' }]));
    const facts = new Map(lexical.facts.map((f) => [f.id, { ...f, matchedBy: 'keyword' }]));
    const noteRow = this.brain.db.prepare('SELECT path, title, project_slug, tags_json, updated_at FROM notes WHERE path = ?');
    const factRow = this.brain.db.prepare("SELECT * FROM user_facts WHERE id = ? AND status = 'active'");

    for (const h of hits) {
      const add = boost(h.similarity);
      if (h.type === 'note') {
        const existing = notes.get(h.id);
        if (existing) {
          existing.score = Number((existing.score + add).toFixed(4));
          existing.matchedBy = 'both';
          existing.similarity = Number(h.similarity.toFixed(4));
          continue;
        }
        const n = noteRow.get(h.id);
        if (!n || (projFilter && n.project_slug !== projFilter)) continue;
        notes.set(h.id, {
          type: 'note',
          path: n.path,
          title: n.title,
          projectSlug: n.project_slug,
          tags: JSON.parse(n.tags_json || '[]'),
          score: Number((add + 0.05).toFixed(4)),
          updatedAt: n.updated_at,
          matchedBy: 'meaning',
          similarity: Number(h.similarity.toFixed(4)),
        });
      } else {
        const existing = facts.get(h.id);
        if (existing) {
          existing.score = Number((existing.score + add).toFixed(4));
          existing.matchedBy = 'both';
          continue;
        }
        const f = factRow.get(h.id);
        if (!f || (projFilter && f.project_slug !== projFilter)) continue;
        facts.set(h.id, { ...f, score: Number((add + 0.05).toFixed(4)), matchedBy: 'meaning' });
      }
    }

    const byScore = (a, b) => b.score - a.score;
    return trim({
      notes: [...notes.values()].sort(byScore),
      conversations: lexical.conversations,
      facts: [...facts.values()].sort(byScore),
    }, true);
  }
}

module.exports = { SemanticIndex, chunkText, DEFAULT_CONFIG };
