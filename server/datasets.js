'use strict';

/**
 * OmniBase Dataset Hub (Hugging Face-style Structured Data Warehouse & Exporter)
 * Zero external npm dependencies.
 *
 * Features:
 *  - 6 live structured built-in datasets:
 *      conversations, qa_pairs, messages, facts, notes, code_knowledge
 *  - Custom user-stored datasets (filtered snapshots or imported CSV/JSON/JSONL)
 *  - Native zero-dependency exporters:
 *      - Real multi-sheet OpenXML Excel (.xlsx) with styled headers & autofilter
 *      - Excel-compatible UTF-8 BOM CSV (.csv) with formula-injection protection
 *      - SQL Dump (.sql) supporting SQLite, MySQL, and PostgreSQL dialects
 *      - Hugging Face JSONL (.jsonl) and structured JSON (.json)
 *  - Optional secret/token redaction (on by default)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { slugify } = require('./markdown');
const { toTurkishLower } = require('./intelligence');
const {
  semanticVectorsToSafetensors,
  datasetRowsToSafetensors,
  safetensorsToDatasetRows,
} = require('./huggingface');

// -----------------------------------------------------------------------------
// CRC-32 & Minimal Standards-Compliant ZIP Writer (for .xlsx OpenXML packages)
// -----------------------------------------------------------------------------
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const dosDate = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
    const deflated = zlib.deflateRawSync(rawData, { level: 6 });
    const useDeflate = deflated.length < rawData.length;
    const compData = useDeflate ? deflated : rawData;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawData);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compData);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compData.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

// -----------------------------------------------------------------------------
// Built-in Systematic Dataset Definitions
// -----------------------------------------------------------------------------
const BUILTIN_DATASETS = [
  {
    id: 'conversations',
    name: 'Sohbetler (ChatGPT · Claude · Gemini)',
    description: 'Tüm yapay zeka platformlarından çekilen sohbet başlıkları, özetleri, proje eşleşmeleri ve hesap bilgileri.',
    category: 'sohbet',
    sheetName: 'Sohbetler',
    tableName: 'omnibase_conversations',
    columns: [
      { name: 'id', type: 'TEXT' },
      { name: 'source', type: 'TEXT' },
      { name: 'account_email', type: 'TEXT' },
      { name: 'project_slug', type: 'TEXT' },
      { name: 'title', type: 'TEXT' },
      { name: 'message_count', type: 'INTEGER' },
      { name: 'summary', type: 'TEXT' },
      { name: 'tags', type: 'TEXT' },
      { name: 'external_id', type: 'TEXT' },
      { name: 'created_at', type: 'DATETIME' },
      { name: 'updated_at', type: 'DATETIME' },
    ],
  },
  {
    id: 'qa_pairs',
    name: 'Soru-Cevap Çiftleri (Instruct / SFT)',
    description: 'Sohbetlerden otomatik ayrıştırılmış Kullanıcı → AI soru-cevap çiftleri (Hugging Face fine-tuning & Excel analizi için hazır).',
    category: 'egitim',
    sheetName: 'Soru-Cevap',
    tableName: 'omnibase_qa_pairs',
    columns: [
      { name: 'conversation_id', type: 'TEXT' },
      { name: 'source', type: 'TEXT' },
      { name: 'account_email', type: 'TEXT' },
      { name: 'project_slug', type: 'TEXT' },
      { name: 'title', type: 'TEXT' },
      { name: 'turn_index', type: 'INTEGER' },
      { name: 'instruction', type: 'TEXT' },
      { name: 'response', type: 'TEXT' },
      { name: 'timestamp', type: 'DATETIME' },
    ],
  },
  {
    id: 'messages',
    name: 'Tüm Ham Mesajlar',
    description: 'Her sohbetin sırayla ayrıştırılmış tüm kullanıcı ve asistan mesaj kayıtları.',
    category: 'sohbet',
    sheetName: 'Mesajlar',
    tableName: 'omnibase_messages',
    columns: [
      { name: 'id', type: 'TEXT' },
      { name: 'conversation_id', type: 'TEXT' },
      { name: 'source', type: 'TEXT' },
      { name: 'project_slug', type: 'TEXT' },
      { name: 'seq', type: 'INTEGER' },
      { name: 'role', type: 'TEXT' },
      { name: 'content', type: 'TEXT' },
      { name: 'timestamp', type: 'DATETIME' },
    ],
  },
  {
    id: 'facts',
    name: 'Öğrenilen Kalıcı Hafıza',
    description: 'Tüm yapay zekalardan çıkarılan tercihler, kısıtlar, teknolojiler, hedefler ve kararlar.',
    category: 'hafiza',
    sheetName: 'Hafiza',
    tableName: 'omnibase_facts',
    columns: [
      { name: 'id', type: 'TEXT' },
      { name: 'category', type: 'TEXT' },
      { name: 'fact_key', type: 'TEXT' },
      { name: 'fact_value', type: 'TEXT' },
      { name: 'confidence', type: 'REAL' },
      { name: 'source_ai', type: 'TEXT' },
      { name: 'project_slug', type: 'TEXT' },
      { name: 'status', type: 'TEXT' },
      { name: 'created_at', type: 'DATETIME' },
      { name: 'updated_at', type: 'DATETIME' },
    ],
  },
  {
    id: 'notes',
    name: 'Obsidian Vault Notları',
    description: 'Vault klasöründeki tüm Markdown notları, etiketleri, kelime sayıları ve tam içerikleri.',
    category: 'notlar',
    sheetName: 'Notlar',
    tableName: 'omnibase_notes',
    columns: [
      { name: 'path', type: 'TEXT' },
      { name: 'title', type: 'TEXT' },
      { name: 'project_slug', type: 'TEXT' },
      { name: 'tags', type: 'TEXT' },
      { name: 'word_count', type: 'INTEGER' },
      { name: 'content', type: 'TEXT' },
      { name: 'created_at', type: 'DATETIME' },
      { name: 'updated_at', type: 'DATETIME' },
    ],
  },
  {
    id: 'code_knowledge',
    name: 'Kod Kararları & Checkpointler',
    description: 'Claude Code ve Antigravity oturumlarından kaydedilen mimari kararlar, kısıtlar ve checkpoint özetleri.',
    category: 'kod',
    sheetName: 'Kod-Bilgisi',
    tableName: 'omnibase_code_knowledge',
    columns: [
      { name: 'record_type', type: 'TEXT' },
      { name: 'id', type: 'TEXT' },
      { name: 'project_slug', type: 'TEXT' },
      { name: 'kind', type: 'TEXT' },
      { name: 'title', type: 'TEXT' },
      { name: 'details', type: 'TEXT' },
      { name: 'files', type: 'TEXT' },
      { name: 'source_tool', type: 'TEXT' },
      { name: 'status', type: 'TEXT' },
      { name: 'created_at', type: 'DATETIME' },
    ],
  },
  {
    id: 'tensors',
    name: 'Embedding Tensörleri (Safetensors / Vectors)',
    description: 'Anlam tabanlı aramadan üretilen Float32 embedding tensör vektörleri — Hugging Face Safetensors (.safetensors) olarak dışa aktarılabilir ve Hub ile senkronize edilebilir.',
    category: 'tensor',
    sheetName: 'Tensorler',
    tableName: 'omnibase_tensors',
    columns: [
      { name: 'item_type', type: 'TEXT' },
      { name: 'item_id', type: 'TEXT' },
      { name: 'chunk', type: 'INTEGER' },
      { name: 'model', type: 'TEXT' },
      { name: 'dim', type: 'INTEGER' },
      { name: 'l2_norm', type: 'REAL' },
      { name: 'vector_preview', type: 'TEXT' },
      { name: 'content_hash', type: 'TEXT' },
    ],
  },
];

const BUILTIN_MAP = new Map(BUILTIN_DATASETS.map((d) => [d.id, d]));

// -----------------------------------------------------------------------------
// Secret Masking & Safe Value Formatting
// -----------------------------------------------------------------------------
function redactSecrets(val) {
  if (typeof val !== 'string' || !val) return val;
  return val
    .replace(/\b(sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|hf_[a-zA-Z0-9]{16,}|ob_sync_[a-zA-Z0-9]{10,}|AIza[0-9A-Za-z_-]{25,})\b/g, '[GIZLI]')
    .replace(/(Bearer\s+)[a-zA-Z0-9._-]{16,}/gi, '$1[GIZLI]')
    .replace(/((?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|sync[_-]?token|password|parola|şifre|sifre)\s*[:=]\s*["']?)([^\s"',;\r\n]{6,})/gi, '$1[GIZLI]');
}

function maskRowSecrets(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === 'string' ? redactSecrets(v) : v;
  }
  return out;
}

function sanitizeTableIdentifier(raw, fallback = 'omnibase_dataset') {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 56);
  if (!clean) return fallback;
  return /^[0-9]/.test(clean) ? `ds_${clean}` : clean;
}

function sanitizeSheetName(raw, fallback = 'Veri') {
  const clean = String(raw || fallback)
    .replace(/[:\\/?*[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31);
  return clean || fallback;
}

function parseJsonArrayString(jsonStr) {
  try {
    const arr = JSON.parse(jsonStr || '[]');
    return Array.isArray(arr) ? arr.join(', ') : '';
  } catch {
    return '';
  }
}

// -----------------------------------------------------------------------------
// Data Extraction from BrainEngine
// -----------------------------------------------------------------------------
function extractBuiltinRows(brain, datasetId) {
  if (datasetId === 'conversations') {
    const rows = brain.db.prepare(`
      SELECT id, source, account_email, project_slug, title, message_count, summary, tags_json, external_id, created_at, updated_at
      FROM conversations
      ORDER BY updated_at DESC
    `).all();
    return rows.map((r) => ({
      id: r.id,
      source: r.source || '',
      account_email: r.account_email || '',
      project_slug: r.project_slug || 'genel',
      title: r.title || '',
      message_count: Number(r.message_count || 0),
      summary: r.summary || '',
      tags: parseJsonArrayString(r.tags_json),
      external_id: r.external_id || '',
      created_at: r.created_at || '',
      updated_at: r.updated_at || '',
    }));
  }

  if (datasetId === 'qa_pairs') {
    const convs = brain.db.prepare(`
      SELECT id, source, account_email, project_slug, title, created_at
      FROM conversations
      ORDER BY updated_at DESC
    `).all();
    const msgStmt = brain.db.prepare(`
      SELECT role, content, timestamp, seq
      FROM messages
      WHERE conversation_id = ?
      ORDER BY seq ASC
    `);
    const pairs = [];
    for (const c of convs) {
      const msgs = msgStmt.all(c.id);
      let turn = 0;
      let pendingUser = null;
      for (const m of msgs) {
        const cleanText = String(m.content || '').replace(/<brain_update>[\s\S]*?<\/brain_update>/gi, '').trim();
        if (!cleanText) continue;
        if (m.role === 'user') {
          pendingUser = { content: cleanText, timestamp: m.timestamp || c.created_at || '' };
        } else if (m.role === 'assistant' && pendingUser) {
          turn += 1;
          pairs.push({
            conversation_id: c.id,
            source: c.source || '',
            account_email: c.account_email || '',
            project_slug: c.project_slug || 'genel',
            title: c.title || '',
            turn_index: turn,
            instruction: pendingUser.content,
            response: cleanText,
            timestamp: m.timestamp || pendingUser.timestamp || c.created_at || '',
          });
          pendingUser = null;
        }
      }
    }
    return pairs;
  }

  if (datasetId === 'messages') {
    const rows = brain.db.prepare(`
      SELECT m.id, m.conversation_id, c.source, c.project_slug, m.seq, m.role, m.content, m.timestamp
      FROM messages m
      LEFT JOIN conversations c ON c.id = m.conversation_id
      ORDER BY c.updated_at DESC, m.seq ASC
    `).all();
    return rows.map((r) => ({
      id: r.id,
      conversation_id: r.conversation_id,
      source: r.source || '',
      project_slug: r.project_slug || 'genel',
      seq: Number(r.seq || 0),
      role: r.role || '',
      content: String(r.content || '').replace(/<brain_update>[\s\S]*?<\/brain_update>/gi, '').trim(),
      timestamp: r.timestamp || '',
    }));
  }

  if (datasetId === 'facts') {
    const rows = brain.db.prepare(`
      SELECT id, category, fact_key, fact_value, confidence, source_ai, project_slug, status, created_at, updated_at
      FROM user_facts
      ORDER BY status ASC, updated_at DESC
    `).all();
    return rows.map((r) => ({
      id: r.id,
      category: r.category || '',
      fact_key: r.fact_key || '',
      fact_value: r.fact_value || '',
      confidence: Number(r.confidence || 0),
      source_ai: r.source_ai || '',
      project_slug: r.project_slug || 'genel',
      status: r.status || 'active',
      created_at: r.created_at || '',
      updated_at: r.updated_at || '',
    }));
  }

  if (datasetId === 'notes') {
    const rows = brain.db.prepare(`
      SELECT path, title, project_slug, tags_json, word_count, created_at, updated_at
      FROM notes
      ORDER BY updated_at DESC
    `).all();
    return rows.map((r) => {
      const full = brain.readNote(r.path);
      return {
        path: r.path,
        title: r.title || '',
        project_slug: r.project_slug || 'genel',
        tags: parseJsonArrayString(r.tags_json),
        word_count: Number(r.word_count || 0),
        content: full ? (full.content || '') : '',
        created_at: r.created_at || '',
        updated_at: r.updated_at || '',
      };
    });
  }

  if (datasetId === 'code_knowledge') {
    const decisions = brain.db.prepare(`
      SELECT id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at
      FROM code_decisions
      ORDER BY created_at DESC
    `).all();
    const checkpoints = brain.db.prepare(`
      SELECT id, project_slug, trigger_kind, summary, changed_files_json, source_tool, created_at
      FROM code_checkpoints
      ORDER BY created_at DESC
    `).all();

    const combined = [
      ...decisions.map((d) => ({
        record_type: 'decision',
        id: d.id,
        project_slug: d.project_slug || '',
        kind: d.kind || 'karar',
        title: d.title || '',
        details: d.rationale || '',
        files: parseJsonArrayString(d.files_json),
        source_tool: d.source_tool || '',
        status: d.status || 'active',
        created_at: d.created_at || '',
      })),
      ...checkpoints.map((cp) => ({
        record_type: 'checkpoint',
        id: cp.id,
        project_slug: cp.project_slug || '',
        kind: cp.trigger_kind || 'manual',
        title: (cp.summary || '').slice(0, 120),
        details: cp.summary || '',
        files: parseJsonArrayString(cp.changed_files_json),
        source_tool: cp.source_tool || '',
        status: 'saved',
        created_at: cp.created_at || '',
      })),
    ];
    combined.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return combined;
  }

  if (datasetId === 'tensors') {
    const hasTable = brain.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='semantic_chunks'"
    ).get();
    if (!hasTable) return [];
    const rows = brain.db.prepare(`
      SELECT item_type, item_id, chunk, content_hash, model, vector
      FROM semantic_chunks
      ORDER BY item_type ASC, item_id ASC, chunk ASC
    `).all();
    return rows.map((r) => {
      const vecBuf = Buffer.from(r.vector || []);
      const dim = Math.floor(vecBuf.length / 4);
      const preview = [];
      let normSq = 0;
      for (let i = 0; i < dim; i++) {
        const v = vecBuf.readFloatLE(i * 4);
        normSq += v * v;
        if (i < 6) preview.push(Number(v.toFixed(5)));
      }
      return {
        item_type: r.item_type || '',
        item_id: r.item_id || '',
        chunk: Number(r.chunk || 0),
        model: r.model || '',
        dim,
        l2_norm: Number(Math.sqrt(normSq).toFixed(6)),
        vector_preview: JSON.stringify(preview),
        content_hash: r.content_hash || '',
      };
    });
  }

  return null;
}

function getCustomDatasetRecord(brain, idOrSlug) {
  return brain.db.prepare(
    'SELECT * FROM custom_datasets WHERE id = ? OR slug = ?'
  ).get(idOrSlug, idOrSlug) || null;
}

function loadDatasetBundle(brain, datasetId) {
  if (BUILTIN_MAP.has(datasetId)) {
    const def = BUILTIN_MAP.get(datasetId);
    const rows = extractBuiltinRows(brain, datasetId) || [];
    return {
      ...def,
      builtin: true,
      rowCount: rows.length,
      rows,
    };
  }

  const custom = getCustomDatasetRecord(brain, datasetId);
  if (!custom) return null;

  let columns = [];
  let tags = [];
  try { columns = JSON.parse(custom.columns_json || '[]'); } catch { columns = []; }
  try { tags = JSON.parse(custom.tags_json || '[]'); } catch { tags = []; }

  const rawRows = brain.db.prepare(
    'SELECT row_json FROM custom_dataset_rows WHERE dataset_id = ? ORDER BY row_index ASC'
  ).all(custom.id);
  const rows = [];
  for (const r of rawRows) {
    try {
      const parsed = JSON.parse(r.row_json);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch {
      // skip malformed row
    }
  }

  return {
    id: custom.id,
    slug: custom.slug,
    name: custom.name,
    description: custom.description || '',
    category: custom.source_kind || 'ozel',
    sheetName: sanitizeSheetName(custom.name, 'Ozel-Veri'),
    tableName: sanitizeTableIdentifier(`omnibase_${custom.slug}`, 'omnibase_custom'),
    columns,
    tags,
    builtin: false,
    rowCount: rows.length,
    createdAt: custom.created_at,
    updatedAt: custom.updated_at,
    rows,
  };
}

function filterDatasetRows(rows, { source = 'all', project = 'all', q = '', maskSecrets = true } = {}) {
  const srcFilter = source && source !== 'all' ? toTurkishLower(source) : '';
  const projFilter = project && project !== 'all' ? slugify(project) : '';
  const queryLower = q ? toTurkishLower(String(q).trim()) : '';

  const filtered = [];
  for (const raw of rows) {
    if (srcFilter) {
      const rowSrc = toTurkishLower(raw.source || raw.source_ai || raw.source_tool || '');
      if (rowSrc !== srcFilter) continue;
    }
    if (projFilter) {
      const rowProj = slugify(raw.project_slug || raw.project || '');
      if (rowProj !== projFilter) continue;
    }
    if (queryLower) {
      let hit = false;
      for (const val of Object.values(raw)) {
        if (val !== null && val !== undefined && toTurkishLower(String(val)).includes(queryLower)) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
    }
    filtered.push(maskSecrets ? maskRowSecrets(raw) : raw);
  }
  return filtered;
}

function listAllDatasets(brain) {
  const builtinSummaries = BUILTIN_DATASETS.map((def) => {
    let rowCount = 0;
    if (def.id === 'conversations') {
      rowCount = brain.db.prepare('SELECT COUNT(*) AS cnt FROM conversations').get().cnt;
    } else if (def.id === 'messages') {
      rowCount = brain.db.prepare('SELECT COUNT(*) AS cnt FROM messages').get().cnt;
    } else if (def.id === 'qa_pairs') {
      const rows = extractBuiltinRows(brain, 'qa_pairs') || [];
      rowCount = rows.length;
    } else if (def.id === 'facts') {
      rowCount = brain.db.prepare('SELECT COUNT(*) AS cnt FROM user_facts').get().cnt;
    } else if (def.id === 'notes') {
      rowCount = brain.db.prepare('SELECT COUNT(*) AS cnt FROM notes').get().cnt;
    } else if (def.id === 'code_knowledge') {
      const d = brain.db.prepare('SELECT COUNT(*) AS cnt FROM code_decisions').get().cnt;
      const c = brain.db.prepare('SELECT COUNT(*) AS cnt FROM code_checkpoints').get().cnt;
      rowCount = d + c;
    } else if (def.id === 'tensors') {
      const hasTable = brain.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='semantic_chunks'"
      ).get();
      rowCount = hasTable
        ? Number(brain.db.prepare('SELECT COUNT(*) AS cnt FROM semantic_chunks').get()?.cnt || 0)
        : 0;
    }
    return {
      id: def.id,
      slug: def.id,
      name: def.name,
      description: def.description,
      category: def.category,
      tableName: def.tableName,
      columns: def.columns,
      rowCount,
      builtin: true,
    };
  });

  const customRows = brain.db.prepare('SELECT * FROM custom_datasets ORDER BY updated_at DESC').all();
  const customSummaries = customRows.map((c) => {
    let columns = [];
    let tags = [];
    try { columns = JSON.parse(c.columns_json || '[]'); } catch { columns = []; }
    try { tags = JSON.parse(c.tags_json || '[]'); } catch { tags = []; }
    return {
      id: c.id,
      slug: c.slug,
      name: c.name,
      description: c.description || '',
      category: c.source_kind || 'ozel',
      tableName: sanitizeTableIdentifier(`omnibase_${c.slug}`, 'omnibase_custom'),
      columns,
      tags,
      rowCount: Number(c.row_count || 0),
      builtin: false,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    };
  });

  const sourceBreakdown = brain.db.prepare(
    'SELECT source, COUNT(*) AS cnt FROM conversations GROUP BY source'
  ).all();

  return {
    datasets: [...builtinSummaries, ...customSummaries],
    totalRecords: builtinSummaries.reduce((acc, d) => acc + d.rowCount, 0),
    sourceBreakdown,
  };
}

function queryDatasetRows(brain, datasetId, { source = 'all', project = 'all', q = '', limit = 50, offset = 0, maskSecrets = true } = {}) {
  const bundle = loadDatasetBundle(brain, datasetId);
  if (!bundle) return null;

  const filtered = filterDatasetRows(bundle.rows, { source, project, q, maskSecrets });
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const pageRows = filtered.slice(safeOffset, safeOffset + safeLimit);

  return {
    dataset: {
      id: bundle.id,
      slug: bundle.slug || bundle.id,
      name: bundle.name,
      description: bundle.description,
      category: bundle.category,
      tableName: bundle.tableName,
      columns: bundle.columns,
      builtin: bundle.builtin,
      totalRows: bundle.rows.length,
    },
    filteredCount: filtered.length,
    limit: safeLimit,
    offset: safeOffset,
    rows: pageRows,
  };
}

// -----------------------------------------------------------------------------
// Custom Dataset Creation & CSV / JSON / JSONL Parsers
// -----------------------------------------------------------------------------
function inferColumnsFromRows(rows) {
  const colNames = [];
  const seen = new Set();
  for (const r of rows.slice(0, 200)) {
    if (!r || typeof r !== 'object') continue;
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) {
        seen.add(k);
        colNames.push(k);
      }
    }
  }
  return colNames.map((name) => {
    let allInt = true;
    let allNum = true;
    let hasValue = false;
    for (const r of rows.slice(0, 100)) {
      const v = r[name];
      if (v === null || v === undefined || v === '') continue;
      hasValue = true;
      if (typeof v === 'number') {
        if (!Number.isInteger(v)) allInt = false;
      } else {
        allInt = false;
        allNum = false;
      }
    }
    const type = !hasValue ? 'TEXT' : (allInt ? 'INTEGER' : (allNum ? 'REAL' : 'TEXT'));
    return { name, type };
  });
}

function parseCsvText(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  const lines = [];
  let curRow = [];
  let curField = '';
  let inQuotes = false;

  // Auto-detect delimiter from first line (; vs ,)
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delim = (firstLine.split(';').length > firstLine.split(',').length) ? ';' : ',';

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          curField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        curField += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      curRow.push(curField);
      curField = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      curRow.push(curField);
      if (curRow.some((cell) => cell.trim() !== '')) {
        lines.push(curRow);
      }
      curRow = [];
      curField = '';
    } else {
      curField += ch;
    }
  }
  curRow.push(curField);
  if (curRow.some((cell) => cell.trim() !== '')) {
    lines.push(curRow);
  }
  if (lines.length < 2) return [];

  const headers = lines[0].map((h, idx) => h.trim() || `col_${idx + 1}`);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const obj = {};
    for (let j = 0; j < headers.length; j++) {
      obj[headers[j]] = lines[i][j] !== undefined ? lines[i][j] : '';
    }
    rows.push(obj);
  }
  return rows;
}

function parseImportedDataText(rawText, formatHint = '') {
  const text = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!text) return [];
  const fmt = String(formatHint || '').toLowerCase();

  if (fmt === 'csv' || (!fmt && !text.startsWith('{') && !text.startsWith('['))) {
    return parseCsvText(text);
  }

  if (fmt === 'json' || text.startsWith('[')) {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.filter((r) => r && typeof r === 'object');
    if (parsed && Array.isArray(parsed.rows)) return parsed.rows;
    if (parsed && Array.isArray(parsed.data)) return parsed.data;
    return [parsed];
  }

  // JSONL (one JSON object per line)
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') out.push(obj);
    } catch {
      // ignore invalid line
    }
  }
  return out;
}

function createCustomDataset(brain, {
  name,
  description = '',
  sourceDatasetId = '',
  source = 'all',
  project = 'all',
  q = '',
  maskSecrets = true,
  rawText = '',
  formatHint = '',
  safetensorsBase64 = '',
  rows: directRows = null,
  tags = [],
  sourceKind: explicitSourceKind = '',
} = {}) {
  const cleanName = String(name || '').trim().slice(0, 100);
  if (!cleanName) throw new Error('Veri seti adı gereklidir');

  let finalRows = [];
  let columns = [];
  let sourceKind = String(explicitSourceKind || '').trim() || 'import';

  if (Array.isArray(directRows) && directRows.length > 0) {
    finalRows = directRows.slice(0, 20000);
    columns = inferColumnsFromRows(finalRows);
  } else if (safetensorsBase64 && String(safetensorsBase64).trim()) {
    const rawBuf = Buffer.from(String(safetensorsBase64).trim(), 'base64');
    const decoded = safetensorsToDatasetRows(rawBuf, { maxRows: 20000 });
    finalRows = decoded.rows;
    if (finalRows.length === 0) {
      throw new Error('İçe aktarılacak geçerli tensör veya satır bulunamadı (.safetensors)');
    }
    columns = inferColumnsFromRows(finalRows);
    sourceKind = String(explicitSourceKind || '').trim() || 'safetensors';
  } else if (rawText && String(rawText).trim()) {
    finalRows = parseImportedDataText(rawText, formatHint).slice(0, 20000);
    if (finalRows.length === 0) {
      throw new Error('İçe aktarılacak geçerli satır bulunamadı (CSV, JSON, JSONL veya Safetensors bekleniyor)');
    }
    columns = inferColumnsFromRows(finalRows);
  } else if (sourceDatasetId) {
    const bundle = loadDatasetBundle(brain, sourceDatasetId);
    if (!bundle) throw new Error(`Kaynak veri seti bulunamadı: ${sourceDatasetId}`);
    finalRows = filterDatasetRows(bundle.rows, { source, project, q, maskSecrets }).slice(0, 20000);
    columns = bundle.columns && bundle.columns.length ? bundle.columns : inferColumnsFromRows(finalRows);
    sourceKind = String(explicitSourceKind || '').trim() || 'snapshot';
  } else {
    throw new Error('Kaynak veri seti veya içe aktarılacak veri gereklidir');
  }

  const now = new Date().toISOString();
  const baseSlug = slugify(cleanName) || 'veri-seti';
  const suffix = crypto.randomBytes(3).toString('hex');
  const slug = `${baseSlug}-${suffix}`;
  const id = `ds_${slug}`;
  const cleanTags = Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean) : [];

  brain.db.prepare(`
    INSERT INTO custom_datasets (id, slug, name, description, source_kind, columns_json, tags_json, row_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    slug,
    cleanName,
    String(description || '').trim().slice(0, 400),
    sourceKind,
    JSON.stringify(columns),
    JSON.stringify(cleanTags),
    finalRows.length,
    now,
    now
  );

  const insRow = brain.db.prepare(
    'INSERT INTO custom_dataset_rows (dataset_id, row_index, row_json) VALUES (?, ?, ?)'
  );
  brain.db.exec('BEGIN');
  try {
    finalRows.forEach((row, idx) => {
      insRow.run(id, idx, JSON.stringify(row));
    });
    brain.db.exec('COMMIT');
  } catch (err) {
    brain.db.exec('ROLLBACK');
    throw err;
  }

  return loadDatasetBundle(brain, id);
}

function deleteCustomDataset(brain, idOrSlug) {
  const rec = getCustomDatasetRecord(brain, idOrSlug);
  if (!rec) return false;
  brain.db.prepare('DELETE FROM custom_dataset_rows WHERE dataset_id = ?').run(rec.id);
  const res = brain.db.prepare('DELETE FROM custom_datasets WHERE id = ?').run(rec.id);
  return res.changes > 0;
}

// -----------------------------------------------------------------------------
// Exporters: CSV (Excel UTF-8 BOM), Real Excel (.xlsx), SQL (.sql), JSONL, JSON
// -----------------------------------------------------------------------------
function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  let s = typeof val === 'object' ? JSON.stringify(val) : String(val);
  // Prevent CSV formula injection when opened in Excel
  if (/^[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n;]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function exportCsv(columns, rows) {
  const header = columns.map((c) => escapeCsvCell(c.name)).join(',');
  const lines = [header];
  for (const r of rows) {
    lines.push(columns.map((c) => escapeCsvCell(r[c.name])).join(','));
  }
  // UTF-8 BOM ensures Microsoft Excel opens Turkish characters cleanly
  return Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
}

function escapeXml(str) {
  return String(str || '')
    // Strip XML 1.0 illegal control characters so Excel never complains
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colIndexToExcelLetter(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildWorksheetXml(columns, rows) {
  const colWidths = columns.map((c) => Math.max(12, Math.min(48, String(c.name).length + 4)));
  for (const r of rows.slice(0, 120)) {
    columns.forEach((c, ci) => {
      const raw = r[c.name];
      if (raw === null || raw === undefined) return;
      const len = String(raw).split('\n')[0].length;
      colWidths[ci] = Math.min(54, Math.max(colWidths[ci], Math.min(54, len + 3)));
    });
  }

  const colsXml = colWidths
    .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
    .join('');

  const rowXmlParts = [];
  // Row 1: Styled bold header
  const headerCells = columns.map((c, ci) => {
    const ref = `${colIndexToExcelLetter(ci)}1`;
    return `<c r="${ref}" t="inlineStr" s="1"><is><t xml:space="preserve">${escapeXml(c.name)}</t></is></c>`;
  }).join('');
  rowXmlParts.push(`<row r="1" ht="22" customHeight="1">${headerCells}</row>`);

  // Data rows
  rows.forEach((r, ri) => {
    const excelRow = ri + 2;
    const cells = [];
    columns.forEach((c, ci) => {
      const val = r[c.name];
      if (val === null || val === undefined || val === '') return;
      const ref = `${colIndexToExcelLetter(ci)}${excelRow}`;
      if (typeof val === 'number' && Number.isFinite(val)) {
        cells.push(`<c r="${ref}" t="n" s="0"><v>${val}</v></c>`);
      } else {
        let s = typeof val === 'object' ? JSON.stringify(val) : String(val);
        // Protect Excel against active formula strings starting with '='
        if (s.startsWith('=')) s = `'${s}`;
        if (s.length > 32000) s = `${s.slice(0, 32000)}…`;
        cells.push(`<c r="${ref}" t="inlineStr" s="2"><is><t xml:space="preserve">${escapeXml(s)}</t></is></c>`);
      }
    });
    rowXmlParts.push(`<row r="${excelRow}">${cells.join('')}</row>`);
  });

  const lastCol = colIndexToExcelLetter(Math.max(0, columns.length - 1));
  const lastRow = Math.max(1, rows.length + 1);
  const autoFilterXml = columns.length > 0 ? `<autoFilter ref="A1:${lastCol}${lastRow}"/>` : '';

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="A1:${lastCol}${lastRow}"/>` +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="18"/>' +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${rowXmlParts.join('')}</sheetData>` +
    autoFilterXml +
    '</worksheet>'
  );
}

/**
 * Generates a real multi-sheet OpenXML Excel (.xlsx) Buffer with zero external dependencies.
 * @param {Array<{ sheetName: string, columns: Array<{ name: string, type: string }>, rows: Array<object> }>} sheets
 * @returns {Buffer}
 */
function exportXlsxWorkbook(sheets) {
  const usedNames = new Set();
  const normalizedSheets = sheets.map((s, idx) => {
    let base = sanitizeSheetName(s.sheetName, `Sayfa${idx + 1}`);
    let unique = base;
    let n = 2;
    while (usedNames.has(unique.toLowerCase())) {
      const suf = `_${n++}`;
      unique = `${base.slice(0, 31 - suf.length)}${suf}`;
    }
    usedNames.add(unique.toLowerCase());
    return { ...s, sheetName: unique, sheetNum: idx + 1 };
  });

  const contentTypesOverrides = normalizedSheets
    .map((s) => `<Override PartName="/xl/worksheets/sheet${s.sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('');

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    contentTypesOverrides +
    '</Types>';

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const sheetsListXml = normalizedSheets
    .map((s) => `<sheet name="${escapeXml(s.sheetName)}" sheetId="${s.sheetNum}" r:id="rId${s.sheetNum}"/>`)
    .join('');

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${sheetsListXml}</sheets>` +
    '</workbook>';

  const stylesRelId = `rId${normalizedSheets.length + 1}`;
  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    normalizedSheets
      .map((s) => `<Relationship Id="rId${s.sheetNum}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s.sheetNum}.xml"/>`)
      .join('') +
    `<Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>';

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FF1F2937"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="2">' +
    '<border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>' +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="3">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
    '</cellXfs>' +
    '</styleSheet>';

  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRelsXml, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
  ];

  for (const s of normalizedSheets) {
    const wsXml = buildWorksheetXml(s.columns, s.rows);
    entries.push({
      name: `xl/worksheets/sheet${s.sheetNum}.xml`,
      data: Buffer.from(wsXml, 'utf8'),
    });
  }

  return createZipBuffer(entries);
}

function sqlQuoteIdent(name, dialect) {
  const safe = sanitizeTableIdentifier(name, 'col');
  return dialect === 'mysql' ? `\`${safe}\`` : `"${safe}"`;
}

function sqlTypeForDialect(colType, dialect) {
  const t = String(colType || 'TEXT').toUpperCase();
  if (dialect === 'mysql') {
    if (t === 'INTEGER') return 'BIGINT';
    if (t === 'REAL') return 'DOUBLE';
    if (t === 'DATETIME') return 'VARCHAR(64)';
    return 'LONGTEXT';
  }
  if (dialect === 'postgres') {
    if (t === 'INTEGER') return 'BIGINT';
    if (t === 'REAL') return 'DOUBLE PRECISION';
    if (t === 'DATETIME') return 'TEXT';
    return 'TEXT';
  }
  // sqlite
  if (t === 'INTEGER') return 'INTEGER';
  if (t === 'REAL') return 'REAL';
  return 'TEXT';
}

function sqlLiteral(val, dialect) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val === 'boolean') return val ? '1' : '0';
  let s = (typeof val === 'object' ? JSON.stringify(val) : String(val)).replace(/\x00/g, '');
  if (dialect === 'mysql') {
    s = s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n');
    return `'${s}'`;
  }
  return `'${s.replace(/'/g, "''")}'`;
}

function exportSqlDump(tables, dialect = 'sqlite') {
  const cleanDialect = ['sqlite', 'mysql', 'postgres'].includes(String(dialect || '').toLowerCase())
    ? String(dialect).toLowerCase()
    : 'sqlite';

  const lines = [
    `-- OmniBase Structured Dataset SQL Export (${cleanDialect.toUpperCase()})`,
    `-- Generated at: ${new Date().toISOString()}`,
    '',
  ];

  if (cleanDialect === 'mysql') {
    lines.push('SET NAMES utf8mb4;', 'START TRANSACTION;', '');
  } else if (cleanDialect === 'postgres') {
    lines.push('BEGIN;', '');
  } else {
    lines.push('BEGIN TRANSACTION;', '');
  }

  for (const tbl of tables) {
    const tblIdent = sqlQuoteIdent(tbl.tableName, cleanDialect);
    const cols = tbl.columns && tbl.columns.length ? tbl.columns : inferColumnsFromRows(tbl.rows);
    const colDefs = cols.map((c) => `  ${sqlQuoteIdent(c.name, cleanDialect)} ${sqlTypeForDialect(c.type, cleanDialect)}`);
    const suffix = cleanDialect === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;' : ';';
    lines.push(`-- Dataset: ${tbl.name} (${tbl.rows.length} rows)`);
    lines.push(`CREATE TABLE IF NOT EXISTS ${tblIdent} (\n${colDefs.join(',\n')}\n)${suffix}`);

    if (cols.length > 0 && tbl.rows.length > 0) {
      const colList = cols.map((c) => sqlQuoteIdent(c.name, cleanDialect)).join(', ');
      for (const r of tbl.rows) {
        const vals = cols.map((c) => sqlLiteral(r[c.name], cleanDialect)).join(', ');
        lines.push(`INSERT INTO ${tblIdent} (${colList}) VALUES (${vals});`);
      }
    }
    lines.push('');
  }

  lines.push('COMMIT;', '');
  return Buffer.from(lines.join('\n'), 'utf8');
}

function exportJsonl(rows) {
  const content = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  return Buffer.from(content, 'utf8');
}

/**
 * Exports either a single dataset or ALL built-in datasets ('all') in the requested format.
 */
function exportDataset(brain, datasetId, {
  format = 'xlsx',
  dialect = 'sqlite',
  source = 'all',
  project = 'all',
  q = '',
  maskSecrets = true,
} = {}) {
  const cleanFormat = ['xlsx', 'csv', 'sql', 'jsonl', 'json', 'safetensors'].includes(String(format || '').toLowerCase())
    ? String(format).toLowerCase()
    : 'xlsx';
  const dateTag = new Date().toISOString().slice(0, 10);

  if (datasetId === 'all') {
    const bundles = BUILTIN_DATASETS.map((def) => {
      const b = loadDatasetBundle(brain, def.id);
      return {
        ...b,
        rows: filterDatasetRows(b.rows, { source, project, q, maskSecrets }),
      };
    });
    const totalRowCount = bundles.reduce((sum, b) => sum + b.rows.length, 0);

    if (cleanFormat === 'safetensors') {
      const tagged = [];
      for (const b of bundles) {
        for (const r of b.rows) tagged.push({ _dataset: b.id, ...r });
      }
      const cols = inferColumnsFromRows(tagged);
      const packed = datasetRowsToSafetensors(tagged, cols, { dataset_id: 'all', dataset_name: 'Tüm Veri Setleri' });
      return {
        filename: `OmniBase-Tum-Veriler-${dateTag}.safetensors`,
        mimeType: 'application/octet-stream',
        buffer: packed.buffer,
        datasetName: 'Tüm Veri Setleri',
        rowCount: packed.rowCount,
        tensorCount: packed.tensorCount,
        columns: cols,
        format: 'safetensors',
        dialect: '',
      };
    }

    if (cleanFormat === 'xlsx') {
      return {
        filename: `OmniBase-Tum-Veriler-${dateTag}.xlsx`,
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: exportXlsxWorkbook(bundles),
        datasetName: 'Tüm Veri Setleri',
        rowCount: totalRowCount,
        format: 'xlsx',
        dialect: '',
      };
    }
    if (cleanFormat === 'sql') {
      return {
        filename: `OmniBase-Tum-Veriler-${dialect}-${dateTag}.sql`,
        mimeType: 'application/sql; charset=utf-8',
        buffer: exportSqlDump(bundles, dialect),
        datasetName: 'Tüm Veri Setleri',
        rowCount: totalRowCount,
        format: 'sql',
        dialect,
      };
    }
    if (cleanFormat === 'jsonl') {
      const tagged = [];
      for (const b of bundles) {
        for (const r of b.rows) tagged.push({ _dataset: b.id, ...r });
      }
      return {
        filename: `OmniBase-Tum-Veriler-${dateTag}.jsonl`,
        mimeType: 'application/x-ndjson; charset=utf-8',
        buffer: exportJsonl(tagged),
        datasetName: 'Tüm Veri Setleri',
        rowCount: totalRowCount,
        format: 'jsonl',
        dialect: '',
      };
    }
    return {
      filename: `OmniBase-Tum-Veriler-${dateTag}.json`,
      mimeType: 'application/json; charset=utf-8',
      buffer: Buffer.from(JSON.stringify({
        exportedAt: new Date().toISOString(),
        datasets: bundles.map((b) => ({
          id: b.id,
          name: b.name,
          rowCount: b.rows.length,
          columns: b.columns,
          rows: b.rows,
        })),
      }, null, 2), 'utf8'),
      datasetName: 'Tüm Veri Setleri',
      rowCount: totalRowCount,
      format: 'json',
      dialect: '',
    };
  }

  const bundle = loadDatasetBundle(brain, datasetId);
  if (!bundle) return null;

  const filteredRows = filterDatasetRows(bundle.rows, { source, project, q, maskSecrets });
  const columns = bundle.columns && bundle.columns.length ? bundle.columns : inferColumnsFromRows(filteredRows);
  const fileBase = `OmniBase-${slugify(bundle.slug || bundle.id)}-${dateTag}`;

  if (cleanFormat === 'xlsx') {
    return {
      filename: `${fileBase}.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: exportXlsxWorkbook([{ sheetName: bundle.sheetName, columns, rows: filteredRows }]),
      datasetName: bundle.name,
      rowCount: filteredRows.length,
      format: 'xlsx',
      dialect: '',
    };
  }
  if (cleanFormat === 'csv') {
    return {
      filename: `${fileBase}.csv`,
      mimeType: 'text/csv; charset=utf-8',
      buffer: exportCsv(columns, filteredRows),
      datasetName: bundle.name,
      rowCount: filteredRows.length,
      format: 'csv',
      dialect: '',
    };
  }
  if (cleanFormat === 'sql') {
    return {
      filename: `${fileBase}-${dialect}.sql`,
      mimeType: 'application/sql; charset=utf-8',
      buffer: exportSqlDump([{ name: bundle.name, tableName: bundle.tableName, columns, rows: filteredRows }], dialect),
      datasetName: bundle.name,
      rowCount: filteredRows.length,
      format: 'sql',
      dialect,
    };
  }
  if (cleanFormat === 'safetensors') {
    if (datasetId === 'tensors' && source === 'all' && project === 'all' && !q) {
      const packed = semanticVectorsToSafetensors(brain);
      return {
        filename: `${fileBase}.safetensors`,
        mimeType: 'application/octet-stream',
        buffer: packed.buffer,
        datasetName: bundle.name,
        description: bundle.description || '',
        rowCount: packed.rowCount,
        tensorCount: packed.tensorCount,
        columns,
        format: 'safetensors',
        dialect: '',
      };
    }
    const packed = datasetRowsToSafetensors(filteredRows, columns, {
      dataset_id: bundle.id,
      dataset_name: bundle.name,
    });
    return {
      filename: `${fileBase}.safetensors`,
      mimeType: 'application/octet-stream',
      buffer: packed.buffer,
      datasetName: bundle.name,
      description: bundle.description || '',
      rowCount: packed.rowCount,
      tensorCount: packed.tensorCount,
      columns,
      format: 'safetensors',
      dialect: '',
    };
  }

  if (cleanFormat === 'jsonl') {
    return {
      filename: `${fileBase}.jsonl`,
      mimeType: 'application/x-ndjson; charset=utf-8',
      buffer: exportJsonl(filteredRows),
      datasetName: bundle.name,
      rowCount: filteredRows.length,
      format: 'jsonl',
      dialect: '',
    };
  }

  return {
    filename: `${fileBase}.json`,
    mimeType: 'application/json; charset=utf-8',
    buffer: Buffer.from(JSON.stringify({
      datasetCard: {
        id: bundle.id,
        name: bundle.name,
        description: bundle.description,
        exportedAt: new Date().toISOString(),
        rowCount: filteredRows.length,
        columns,
      },
      rows: filteredRows,
    }, null, 2), 'utf8'),
    datasetName: bundle.name,
    rowCount: filteredRows.length,
    format: 'json',
    dialect: '',
  };
}

// -----------------------------------------------------------------------------
// Stored Dataset Downloads Archive (data/exports/ + dataset_downloads table)
// -----------------------------------------------------------------------------
const MAX_STORED_DOWNLOADS = 100;

function getExportsDir(brain) {
  const dir = path.join(brain.dataDir, 'exports');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveSafeExportPath(exportsDir, fileRelPath) {
  const cleanName = path.basename(String(fileRelPath || ''));
  if (!cleanName || cleanName === '.' || cleanName === '..') return null;
  const abs = path.resolve(exportsDir, cleanName);
  const rootPrefix = exportsDir.endsWith(path.sep) ? exportsDir : `${exportsDir}${path.sep}`;
  if (!abs.startsWith(rootPrefix)) return null;
  return abs;
}

function saveDatasetDownload(brain, exported, { datasetId = '', format = '', dialect = '' } = {}) {
  if (!exported || !Buffer.isBuffer(exported.buffer)) return null;
  const exportsDir = getExportsDir(brain);
  const id = `dl_${crypto.randomBytes(8).toString('hex')}`;
  const now = new Date().toISOString();
  const safeDisplayName = path.basename(String(exported.filename || `${id}.bin`)).replace(/[^\w.\-]/g, '_');
  const storedName = `${id}_${safeDisplayName}`;
  const absPath = resolveSafeExportPath(exportsDir, storedName);
  if (!absPath) return null;

  fs.writeFileSync(absPath, exported.buffer);

  const cleanFormat = String(exported.format || format || path.extname(safeDisplayName).slice(1) || 'bin').toLowerCase();
  const cleanDialect = cleanFormat === 'sql' ? String(exported.dialect || dialect || 'sqlite').toLowerCase() : '';
  const dsName = String(exported.datasetName || datasetId || 'Dataset').trim();
  const rowCount = Math.max(0, Number(exported.rowCount || 0));

  brain.db.prepare(`
    INSERT INTO dataset_downloads (
      id, dataset_id, dataset_name, filename, format, dialect, mime_type, byte_size, row_count, file_rel_path, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(datasetId || ''),
    dsName,
    safeDisplayName,
    cleanFormat,
    cleanDialect,
    String(exported.mimeType || 'application/octet-stream'),
    exported.buffer.length,
    rowCount,
    storedName,
    now
  );

  // Enforce retention cap so disk usage stays bounded
  const excess = brain.db.prepare(`
    SELECT id, file_rel_path FROM dataset_downloads
    ORDER BY created_at DESC
    LIMIT -1 OFFSET ?
  `).all(MAX_STORED_DOWNLOADS);
  for (const old of excess) {
    const oldAbs = resolveSafeExportPath(exportsDir, old.file_rel_path);
    if (oldAbs && fs.existsSync(oldAbs)) {
      try { fs.unlinkSync(oldAbs); } catch { /* ignore */ }
    }
    brain.db.prepare('DELETE FROM dataset_downloads WHERE id = ?').run(old.id);
  }

  return {
    id,
    datasetId: String(datasetId || ''),
    datasetName: dsName,
    filename: safeDisplayName,
    format: cleanFormat,
    dialect: cleanDialect,
    mimeType: String(exported.mimeType || 'application/octet-stream'),
    byteSize: exported.buffer.length,
    rowCount,
    exists: true,
    createdAt: now,
  };
}

function listDatasetDownloads(brain, { format = 'all', q = '', limit = 100 } = {}) {
  const exportsDir = getExportsDir(brain);
  let sql = 'SELECT * FROM dataset_downloads WHERE 1=1';
  const params = [];

  if (format && format !== 'all') {
    sql += ' AND format = ?';
    params.push(String(format).toLowerCase());
  }
  if (q && String(q).trim()) {
    const like = `%${String(q).trim().toLowerCase()}%`;
    sql += ' AND (lower(filename) LIKE ? OR lower(dataset_name) LIKE ?)';
    params.push(like, like);
  }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(Math.max(1, Math.min(200, Number(limit) || 100)));

  const rows = brain.db.prepare(sql).all(...params);
  let totalBytes = 0;
  const downloads = rows.map((r) => {
    const abs = resolveSafeExportPath(exportsDir, r.file_rel_path);
    const exists = Boolean(abs && fs.existsSync(abs));
    const byteSize = Number(r.byte_size || 0);
    if (exists) totalBytes += byteSize;
    return {
      id: r.id,
      datasetId: r.dataset_id,
      datasetName: r.dataset_name,
      filename: r.filename,
      format: r.format,
      dialect: r.dialect || '',
      mimeType: r.mime_type,
      byteSize,
      rowCount: Number(r.row_count || 0),
      exists,
      createdAt: r.created_at,
    };
  });

  const totalCount = Number(brain.db.prepare('SELECT COUNT(*) AS cnt FROM dataset_downloads').get()?.cnt || 0);
  return { downloads, totalCount, totalBytes };
}

function getDatasetDownloadFile(brain, downloadId) {
  const row = brain.db.prepare('SELECT * FROM dataset_downloads WHERE id = ?').get(String(downloadId || ''));
  if (!row) return null;
  const exportsDir = getExportsDir(brain);
  const abs = resolveSafeExportPath(exportsDir, row.file_rel_path);
  if (!abs || !fs.existsSync(abs)) return null;
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    format: row.format,
    buffer: fs.readFileSync(abs),
  };
}

function deleteDatasetDownload(brain, downloadId) {
  const row = brain.db.prepare('SELECT id, file_rel_path FROM dataset_downloads WHERE id = ?').get(String(downloadId || ''));
  if (!row) return false;
  const exportsDir = getExportsDir(brain);
  const abs = resolveSafeExportPath(exportsDir, row.file_rel_path);
  if (abs && fs.existsSync(abs)) {
    try { fs.unlinkSync(abs); } catch { /* ignore */ }
  }
  brain.db.prepare('DELETE FROM dataset_downloads WHERE id = ?').run(row.id);
  return true;
}

module.exports = {
  BUILTIN_DATASETS,
  redactSecrets,
  createZipBuffer,
  parseCsvText,
  parseImportedDataText,
  listAllDatasets,
  loadDatasetBundle,
  filterDatasetRows,
  queryDatasetRows,
  createCustomDataset,
  deleteCustomDataset,
  exportCsv,
  exportXlsxWorkbook,
  exportSqlDump,
  exportJsonl,
  exportDataset,
  saveDatasetDownload,
  listDatasetDownloads,
  getDatasetDownloadFile,
  deleteDatasetDownload,
};
