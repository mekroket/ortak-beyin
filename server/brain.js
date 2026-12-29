'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const {
  buildOmnibaseMcpServerEntry,
  readJsonConfig,
  registerAntigravityGlobalMcp,
  syncLocalPluginConfigs,
} = require('../desktop/setup-plugins');
const { installCodexProject } = require('./codex-setup');

const {
  slugify,
  parseFrontmatter,
  serializeFrontmatter,
  extractLinksAndTags,
  updateManagedSection,
} = require('./markdown');

const {
  toTurkishLower,
  tokenize,
  computeTfVector,
  cosineSimilarity,
  parseBrainUpdateBlocks,
  extractFactsFromConversation,
  classifyProject,
} = require('./intelligence');
const { topicWords, countHits, isRelevant, detectRecall } = require('./relevance');

const { extractDocumentText, DocumentError } = require('./documents');
const { SemanticIndex } = require('./semantic');
const { cleanChatMessage } = require('./chat-noise');

const {
  scanCodeRepository,
  readCodeFileSlice,
  estimateTokens,
} = require('./code-indexer');

const VAULT_FOLDERS = [
  '.obsidian',
  '00-Merkez-Beyin',
  '01-Gunluk-Notlar',
  '02-Projeler',
  '03-Sohbet-Arsivi',
  '04-Bilgi-Bankasi',
  '05-Sablonlar',
];

const SOURCE_LABELS = {
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  claude: 'Claude',
  manual: 'Manuel',
};

const CATEGORY_LABELS = {
  kimlik: 'Kimlik & Profil',
  teknoloji: 'Teknoloji & Yapay Zeka Araçları',
  tercih: 'Tercihler & Çalışma Tarzı',
  kisit: 'Kısıtlar & Kurallar',
  hedef: 'Hedefler & Vizyon',
  karar: 'Alınan Kararlar',
  genel: 'Genel Bilgiler',
};

/**
 * Sanitizes values before passing to node:sqlite DatabaseSync prepared statements.
 * @param {any} v
 * @returns {string|number|null|Uint8Array}
 */
function toSqlVal(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

/**
 * Formats an ISO date or current date as YYYY-MM-DD in local time.
 * @param {Date|string} [input]
 * @returns {string}
 */
function formatLocalDate(input) {
  const d = input ? new Date(input) : new Date();
  if (Number.isNaN(d.getTime())) return formatLocalDate(new Date());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Normalizes a relative vault path to forward slashes and validates against traversal.
 * @param {string} relPath
 * @returns {string}
 */
function normalizeRelPath(relPath) {
  const cleaned = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const parts = cleaned.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) {
    throw new Error('Geçersiz dosya yolu');
  }
  return parts.join('/');
}

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

/** The bare sentence of a fact, so copies are found despite case, punctuation or "Siz şunu dediniz:" */
function normalizeMemoryText(text) {
  return toTurkishLower(String(text || ''))
    .replace(/^\s*(?:(?:siz\s+)?şunu dediniz|you said)\s*:?\s*/u, '')
    .replace(/[^\p{L}\p{N}%+#]+/gu, ' ')
    .trim();
}

class BrainEngine {
  /**
   * @param {{ rootDir: string, dataRoot?: string, seedDefaults?: boolean }} options
   *   rootDir: where the app's code lives.
   *   dataRoot: where vault/ and data/ live. Defaults to OMNIBASE_DATA_HOME (set by the
   *   installed Windows/macOS app, e.g. ~/OmniBase) or else rootDir (zip/git checkouts).
   */
  constructor({ rootDir, dataRoot, seedDefaults = true }) {
    this.rootDir = path.resolve(rootDir);
    this.dataRoot = path.resolve(dataRoot || process.env.OMNIBASE_DATA_HOME || this.rootDir);
    this.vaultDir = path.join(this.dataRoot, 'vault');
    this.dataDir = path.join(this.dataRoot, 'data');
    this.dbPath = path.join(this.dataDir, 'brain.sqlite');
    this.seedDefaults = seedDefaults;
    this.events = new EventEmitter();
    this.watcher = null;
    this.watchTimer = null;
    this.pendingWatchPaths = new Set();
    this.watcherRunning = false;
    this.codeWatchers = new Map(); // slug -> { watcher, timer, rootPath }
    this.lastCodeRefreshAt = new Map(); // slug -> timestampMs
    this.db = null;
    this.initialized = false;
  }

  /**
   * Initializes directories, SQLite schema, default seed data, and indexes the Vault.
   */
  init() {
    if (this.initialized) return;

    fs.mkdirSync(this.vaultDir, { recursive: true });
    fs.mkdirSync(this.dataDir, { recursive: true });
    for (const folder of VAULT_FOLDERS) {
      fs.mkdirSync(path.join(this.vaultDir, folder), { recursive: true });
    }

    this._ensureObsidianConfig();

    this.db = new DatabaseSync(this.dbPath);
    // The app and each MCP server open the same file; wait for the other writer instead of failing.
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._createSchema();
    this._cleanupPrefixedDuplicates();

    const noteCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM notes').get();
    const factCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM user_facts').get();
    const diskMdCount = this._walkMarkdownFiles(this.vaultDir).length;
    const isFirstBoot = (noteCountRow.cnt === 0 && factCountRow.cnt === 0 && diskMdCount === 0);

    if (isFirstBoot && this.seedDefaults) {
      this._seedInitialBrain();
    } else {
      // Ensure core files exist even if partial vault
      this._ensureProjectRow('genel', 'Genel', 'Projeye atanmamış genel notlar ve sohbetler', ['genel']);
    }

    this.syncVaultFromDisk();
    this._cleanStoredUiNoiseOnce();
    if (this.mergeDuplicateMemory() > 0) this.refreshCoreBrainFiles();
    this.semantic = new SemanticIndex(this);
    this.initialized = true;
  }

  _ensureObsidianConfig() {
    const appJsonPath = path.join(this.vaultDir, '.obsidian', 'app.json');
    if (!fs.existsSync(appJsonPath)) {
      fs.writeFileSync(appJsonPath, JSON.stringify({
        alwaysUpdateLinks: true,
        newFileLocation: 'folder',
        newFileFolderPath: '04-Bilgi-Bankasi',
        attachmentFolderPath: '04-Bilgi-Bankasi',
        useMarkdownLinks: false,
      }, null, 2), 'utf8');
    }
    const graphJsonPath = path.join(this.vaultDir, '.obsidian', 'graph.json');
    if (!fs.existsSync(graphJsonPath)) {
      fs.writeFileSync(graphJsonPath, JSON.stringify({
        'collapse-filter': false,
        search: '',
        showTags: true,
        showAttachments: false,
        hideUnresolved: false,
        colorGroups: [
          { query: 'path:00-Merkez-Beyin', color: { a: 1, rgb: 10846975 } },
          { query: 'path:02-Projeler', color: { a: 1, rgb: 5752291 } },
          { query: 'path:03-Sohbet-Arsivi', color: { a: 1, rgb: 16155464 } },
        ],
      }, null, 2), 'utf8');
    }
  }

  _createSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        keywords_json TEXT DEFAULT '[]',
        color TEXT DEFAULT '#7c6af7',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notes (
        path TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        project_slug TEXT DEFAULT 'genel',
        tags_json TEXT DEFAULT '[]',
        links_json TEXT DEFAULT '[]',
        headings_json TEXT DEFAULT '[]',
        tasks_json TEXT DEFAULT '[]',
        frontmatter_json TEXT DEFAULT '{}',
        content_hash TEXT NOT NULL,
        word_count INTEGER DEFAULT 0,
        tfidf_json TEXT DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        path UNINDEXED,
        title,
        body,
        tags,
        tokenize='unicode61'
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        external_id TEXT,
        title TEXT NOT NULL,
        project_slug TEXT DEFAULT 'genel',
        summary TEXT DEFAULT '',
        note_path TEXT,
        message_count INTEGER DEFAULT 0,
        tags_json TEXT DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp TEXT,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        conversation_id UNINDEXED,
        role UNINDEXED,
        content,
        tokenize='unicode61'
      );

      CREATE TABLE IF NOT EXISTS user_facts (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        fact_key TEXT NOT NULL,
        fact_value TEXT NOT NULL,
        confidence REAL DEFAULT 0.85,
        source_ai TEXT DEFAULT 'manual',
        source_ref TEXT DEFAULT '',
        project_slug TEXT DEFAULT 'genel',
        status TEXT DEFAULT 'active',
        superseded_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS links (
        source_path TEXT NOT NULL,
        target_name TEXT NOT NULL,
        target_path TEXT,
        PRIMARY KEY (source_path, target_name)
      );

      CREATE TABLE IF NOT EXISTS code_projects (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        description TEXT DEFAULT '',
        stack_json TEXT DEFAULT '[]',
        active_focus TEXT DEFAULT '',
        token_budget INTEGER DEFAULT 600,
        preferred_tools_json TEXT DEFAULT '["claude-code","antigravity"]',
        file_count INTEGER DEFAULT 0,
        symbol_count INTEGER DEFAULT 0,
        raw_tokens_estimate INTEGER DEFAULT 0,
        last_indexed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS code_files (
        project_slug TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        lang TEXT DEFAULT '',
        line_count INTEGER DEFAULT 0,
        byte_size INTEGER DEFAULT 0,
        approx_tokens INTEGER DEFAULT 0,
        symbols_json TEXT DEFAULT '[]',
        imports_json TEXT DEFAULT '[]',
        summary TEXT DEFAULT '',
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_slug, rel_path)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS code_files_fts USING fts5(
        project_slug UNINDEXED,
        rel_path,
        symbols,
        summary,
        tokenize='unicode61'
      );

      CREATE TABLE IF NOT EXISTS code_decisions (
        id TEXT PRIMARY KEY,
        project_slug TEXT NOT NULL,
        kind TEXT DEFAULT 'karar',
        title TEXT NOT NULL,
        rationale TEXT DEFAULT '',
        files_json TEXT DEFAULT '[]',
        source_tool TEXT DEFAULT 'manual',
        status TEXT DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS code_checkpoints (
        id TEXT PRIMARY KEY,
        project_slug TEXT NOT NULL,
        trigger_kind TEXT DEFAULT 'manual',
        source_tool TEXT DEFAULT 'claude-code',
        summary TEXT NOT NULL,
        completed_json TEXT DEFAULT '[]',
        next_steps_json TEXT DEFAULT '[]',
        changed_files_json TEXT DEFAULT '[]',
        open_blockers_json TEXT DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS code_questions (
        id TEXT PRIMARY KEY,
        project_slug TEXT NOT NULL,
        source_tool TEXT DEFAULT 'claude-code',
        question TEXT NOT NULL,
        context_hint TEXT DEFAULT '',
        retrieved_context TEXT DEFAULT '',
        answer TEXT DEFAULT '',
        status TEXT DEFAULT 'open',
        token_estimate INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        answered_at TEXT
      );

      CREATE TABLE IF NOT EXISTS code_token_events (
        id TEXT PRIMARY KEY,
        project_slug TEXT NOT NULL,
        event_kind TEXT NOT NULL,
        source_tool TEXT DEFAULT 'mcp',
        delivered_tokens INTEGER NOT NULL DEFAULT 0,
        baseline_tokens INTEGER NOT NULL DEFAULT 0,
        saved_tokens INTEGER NOT NULL DEFAULT 0,
        detail TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_code_token_events_proj ON code_token_events(project_slug, created_at DESC);

      CREATE TABLE IF NOT EXISTS sync_sources (
        source TEXT PRIMARY KEY,
        account_email TEXT DEFAULT '',
        status TEXT DEFAULT 'idle',
        total_synced INTEGER DEFAULT 0,
        last_sync_at TEXT,
        last_batch_count INTEGER DEFAULT 0,
        last_error TEXT DEFAULT '',
        updated_at TEXT NOT NULL
      );

      -- What was deleted and when, so a cloud copy or another device does not bring it back
      CREATE TABLE IF NOT EXISTS sync_deletions (
        kind TEXT NOT NULL,
        item_id TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        PRIMARY KEY (kind, item_id)
      );

      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        due_at TEXT NOT NULL,
        repeat_kind TEXT NOT NULL DEFAULT 'none',
        repeat_day INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        fired_at TEXT,
        done_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, due_at);

      CREATE TABLE IF NOT EXISTS custom_datasets (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        source_kind TEXT DEFAULT 'snapshot',
        columns_json TEXT DEFAULT '[]',
        tags_json TEXT DEFAULT '[]',
        row_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS custom_dataset_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dataset_id TEXT NOT NULL,
        row_index INTEGER NOT NULL,
        row_json TEXT NOT NULL,
        FOREIGN KEY (dataset_id) REFERENCES custom_datasets(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS assistant_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        message_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS assistant_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        sources_json TEXT DEFAULT '[]',
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES assistant_sessions(id) ON DELETE CASCADE
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS assistant_messages_fts USING fts5(
        session_id UNINDEXED,
        role UNINDEXED,
        content,
        tokenize='unicode61'
      );

      CREATE TABLE IF NOT EXISTS assistant_usage_logs (
        id TEXT PRIMARY KEY,
        usage_date TEXT NOT NULL,
        session_id TEXT DEFAULT '',
        prompt_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0,
        total_tokens INTEGER DEFAULT 0,
        estimated_cost_usd REAL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dataset_downloads (
        id TEXT PRIMARY KEY,
        dataset_id TEXT NOT NULL,
        dataset_name TEXT NOT NULL,
        filename TEXT NOT NULL,
        format TEXT NOT NULL,
        dialect TEXT DEFAULT '',
        mime_type TEXT NOT NULL,
        byte_size INTEGER DEFAULT 0,
        row_count INTEGER DEFAULT 0,
        file_rel_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hf_sync_history (
        id TEXT PRIMARY KEY,
        direction TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        repo_type TEXT NOT NULL DEFAULT 'dataset',
        format TEXT DEFAULT '',
        file_path TEXT DEFAULT '',
        dataset_id TEXT DEFAULT '',
        row_count INTEGER DEFAULT 0,
        tensor_count INTEGER DEFAULT 0,
        byte_size INTEGER DEFAULT 0,
        commit_url TEXT DEFAULT '',
        status TEXT DEFAULT 'ok',
        error TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project_slug);
      CREATE INDEX IF NOT EXISTS idx_convs_project ON conversations(project_slug);
      CREATE INDEX IF NOT EXISTS idx_convs_source ON conversations(source);
      CREATE INDEX IF NOT EXISTS idx_convs_ext ON conversations(source, external_id);
      CREATE INDEX IF NOT EXISTS idx_facts_status ON user_facts(status);
      CREATE INDEX IF NOT EXISTS idx_facts_cat_key ON user_facts(category, fact_key);
      CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_name);
      CREATE INDEX IF NOT EXISTS idx_code_files_project ON code_files(project_slug);
      CREATE INDEX IF NOT EXISTS idx_code_decisions_project ON code_decisions(project_slug, status);
      CREATE INDEX IF NOT EXISTS idx_code_checkpoints_project ON code_checkpoints(project_slug, created_at);
      CREATE INDEX IF NOT EXISTS idx_code_questions_project ON code_questions(project_slug, status);
      CREATE INDEX IF NOT EXISTS idx_custom_ds_rows ON custom_dataset_rows(dataset_id, row_index);
      CREATE INDEX IF NOT EXISTS idx_assistant_msgs_session ON assistant_messages(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_assistant_usage_date ON assistant_usage_logs(usage_date);
      CREATE INDEX IF NOT EXISTS idx_dataset_downloads_created ON dataset_downloads(created_at);
      CREATE INDEX IF NOT EXISTS idx_hf_sync_history_created ON hf_sync_history(created_at);
    `);

    // Safe additive schema migrations for existing SQLite databases
    const convCols = this.db.prepare('PRAGMA table_info(conversations)').all();
    if (!convCols.some((c) => c.name === 'account_email')) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN account_email TEXT DEFAULT ''");
    }
    if (!convCols.some((c) => c.name === 'attachments_json')) {
      // Notes of documents the user attached in the chat (paths into the vault)
      this.db.exec("ALTER TABLE conversations ADD COLUMN attachments_json TEXT DEFAULT '[]'");
    }
    const addColumn = (table, column, type) => {
      if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    };
    addColumn('assistant_sessions', 'workspace_path', "TEXT DEFAULT ''");
    addColumn('assistant_messages', 'meta_json', "TEXT DEFAULT '{}'"); // steps, tokens, duration, files
    addColumn('assistant_usage_logs', 'provider', "TEXT DEFAULT ''");
    addColumn('assistant_usage_logs', 'model', "TEXT DEFAULT ''");
    addColumn('assistant_usage_logs', 'duration_ms', 'INTEGER DEFAULT 0');
  }

  /**
   * Cleans up any legacy cloud-sync duplicate rows whose IDs were recursively prefixed
   * with `usr_<hex>:` while preserving the canonical unprefixed record and messages.
   */
  _cleanupPrefixedDuplicates() {
    const stripPrefix = (id) => String(id || '').replace(/^(?:usr_[a-f0-9]+:)+/i, '');
    const prefixedConvs = this.db.prepare("SELECT * FROM conversations WHERE id LIKE 'usr_%:%'").all();
    if (prefixedConvs.length > 0) {
      for (const c of prefixedConvs) {
        const cleanId = stripPrefix(c.id);
        if (!cleanId) continue;
        const canonical = this.db.prepare('SELECT id, message_count FROM conversations WHERE id = ?').get(cleanId);
        if (!canonical) {
          const msgs = this.db.prepare('SELECT seq, role, content, timestamp FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(c.id);
          this.db.prepare(`
            INSERT OR IGNORE INTO conversations (id, source, external_id, title, project_slug, summary, note_path, message_count, tags_json, account_email, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            cleanId, c.source, c.external_id, c.title, c.project_slug, c.summary,
            c.note_path, msgs.length || c.message_count, c.tags_json, c.account_email || '',
            c.created_at, c.updated_at
          );
          const insM = this.db.prepare('INSERT OR IGNORE INTO messages (id, conversation_id, seq, role, content, timestamp) VALUES (?, ?, ?, ?, ?, ?)');
          const insF = this.db.prepare('INSERT INTO messages_fts (conversation_id, role, content) VALUES (?, ?, ?)');
          msgs.forEach((m, idx) => {
            insM.run(`${cleanId}_m${idx}`, cleanId, m.seq, m.role, m.content, m.timestamp);
            insF.run(cleanId, m.role, m.content);
          });
        }
        this.db.prepare('DELETE FROM messages_fts WHERE conversation_id = ?').run(c.id);
        this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(c.id);
        this.db.prepare('DELETE FROM conversations WHERE id = ?').run(c.id);
      }
    }

    const prefixedFacts = this.db.prepare("SELECT * FROM user_facts WHERE id LIKE 'usr_%:%'").all();
    if (prefixedFacts.length > 0) {
      for (const f of prefixedFacts) {
        const cleanId = stripPrefix(f.id);
        if (cleanId) {
          const canonical = this.db.prepare('SELECT id FROM user_facts WHERE id = ?').get(cleanId);
          if (!canonical) {
            this.db.prepare(`
              INSERT OR IGNORE INTO user_facts (id, category, fact_key, fact_value, confidence, source_ai, source_ref, project_slug, status, superseded_by, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              cleanId, f.category, f.fact_key, f.fact_value, f.confidence, f.source_ai,
              f.source_ref, f.project_slug, f.status, f.superseded_by, f.created_at, f.updated_at
            );
          }
        }
        this.db.prepare('DELETE FROM user_facts WHERE id = ?').run(f.id);
      }
    }

    const prefixedDecs = this.db.prepare("SELECT * FROM code_decisions WHERE id LIKE 'usr_%:%'").all();
    for (const d of prefixedDecs) {
      const cleanId = stripPrefix(d.id);
      if (cleanId && !this.db.prepare('SELECT id FROM code_decisions WHERE id = ?').get(cleanId)) {
        this.db.prepare(`
          INSERT OR IGNORE INTO code_decisions (id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(cleanId, d.project_slug, d.kind, d.title, d.rationale, d.files_json, d.source_tool, d.status, d.created_at, d.updated_at);
      }
      this.db.prepare('DELETE FROM code_decisions WHERE id = ?').run(d.id);
    }

    const prefixedCps = this.db.prepare("SELECT * FROM code_checkpoints WHERE id LIKE 'usr_%:%'").all();
    for (const cp of prefixedCps) {
      const cleanId = stripPrefix(cp.id);
      if (cleanId && !this.db.prepare('SELECT id FROM code_checkpoints WHERE id = ?').get(cleanId)) {
        this.db.prepare(`
          INSERT OR IGNORE INTO code_checkpoints (id, project_slug, trigger_kind, source_tool, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(cleanId, cp.project_slug, cp.trigger_kind, cp.source_tool, cp.summary, cp.completed_json, cp.next_steps_json, cp.changed_files_json, cp.open_blockers_json, cp.created_at);
      }
      this.db.prepare('DELETE FROM code_checkpoints WHERE id = ?').run(cp.id);
    }
  }

  _seedInitialBrain() {
    const now = new Date().toISOString();

    this._ensureProjectRow('genel', 'Genel', 'Projeye özel olmayan genel notlar, kişisel profil ve sohbetler.', ['genel', 'not']);
    this._ensureProjectRow('ortak-beyin-sistemi', 'Ortak Beyin Sistemi', 'ChatGPT Free, Gemini Pro ve Claude Pro için yerel Obsidian uyumlu ortak hafıza ve bilgi grafiği sistemi.', ['ortak-beyin', 'obsidian', 'chatgpt', 'gemini', 'claude', 'hafıza', 'lokal', 'mcp']);

    // No starter facts: what is stored about the user must come from the user

    // Templates
    this._writeVaultFile('05-Sablonlar/Proje-Sablonu.md', serializeFrontmatter({
      title: '{{Proje Adı}}',
      type: 'project-index',
      project: '{{proje-slug}}',
      tags: ['proje'],
      created: formatLocalDate(now),
    }, `# {{Proje Adı}}\n\n## Amaç ve Kapsam\n- \n\n## Mimari ve Kararlar\n- \n\n## Yapılacaklar\n- [ ] İlk adımı tanımla\n`), { skipEmit: true });

    this._writeVaultFile('05-Sablonlar/Karar-Kaydi-Sablonu.md', serializeFrontmatter({
      title: 'Karar Kaydı',
      type: 'decision',
      project: 'genel',
      tags: ['karar', 'mimari'],
      created: formatLocalDate(now),
    }, `# Karar: \n\n## Bağlam\n\n## Seçilen Yaklaşım\n\n## Alternatifler ve Nedenleri\n`), { skipEmit: true });

    // AI Connection Protocol Note
    this._writeVaultFile('00-Merkez-Beyin/AI-Baglanti-Protokolu.md', serializeFrontmatter({
      title: 'AI Bağlantı Protokolü',
      type: 'system',
      project: 'ortak-beyin-sistemi',
      tags: ['sistem', 'protokol', 'chatgpt', 'gemini', 'claude', 'mcp'],
      updated: now,
    }, `# AI Bağlantı Protokolü (ChatGPT Free + Gemini Pro + Claude Pro)

> [!TIP] Tek Beyin Nasıl Çalışır?
> Bu klasördeki Markdown dosyaları ile \`data/brain.sqlite\` veritabanı tüm yapay zekaların ortak hafızasıdır. İster **Tarayıcı Eklentisi**, ister **MCP Sunucusu**, ister **Bağlam Paketi Kopyala** yöntemini kullan; öğrendikleri her yeni bilgi otomatik olarak [[Benim-Profilim]] ve ilgili proje dizinine işlenir.

## 1. Otomatik Güncelleme Formatı (\`<brain_update>\`)
Yapay zekalar sohbet sırasında senin hakkında yeni bir bilgi, tercih, kısıt veya proje kararı öğrendiğinde yanıtının sonuna aşağıdaki gizli/yapılandırılmış JSON bloğunu ekler. Tarayıcı eklentisi veya sohbet aktarıcı bunu yakalayıp yerel beyni otomatik günceller:

\`\`\`xml
<brain_update>
{
  "project": "ortak-beyin-sistemi",
  "summary": "Kısa özet",
  "facts": [
    {"category": "tercih", "key": "kod-stili", "value": "Basit ve bağımlılıksız Node.js"}
  ],
  "decisions": ["Alınan mimari karar"],
  "tasks": ["Yapılacak iş"]
}
</brain_update>
\`\`\`

## 2. Bağlantı Kanalları
- **ChatGPT (Free), Gemini (Pro), Claude (Pro) Web**: \`extension/\` klasörünü Chrome/Edge'de yükle -> sağ alt köşeden tek tıkla **"Hafızayı Enjekte Et"** ve **"Otomatik Senkron"**.
- **Claude Desktop (Pro) & Gemini CLI (MCP)**: \`server/mcp-server.js\` doğrudan MCP tools (\`brain_get_context\`, \`brain_remember_fact\`, \`brain_search\`, \`brain_log_conversation\`) sunar.
- **Toplu Geçmiş Aktarımı**: ChatGPT/Claude/Gemini dışa aktarma (\`.json\` / \`.zip\`) dosyalarını Web Studio'daki İçe Aktarma alanına sürükle.
`), { skipEmit: true });

    // Project Index for initial project
    this._writeVaultFile('02-Projeler/ortak-beyin-sistemi/Ortak-Beyin-Sistemi-Index.md', serializeFrontmatter({
      title: 'Ortak Beyin Sistemi',
      type: 'project-index',
      project: 'ortak-beyin-sistemi',
      tags: ['proje', 'ortak-beyin', 'yapay-zeka'],
      created: formatLocalDate(now),
      updated: now,
    }, `# Ortak Beyin Sistemi

ChatGPT (Free), Gemini (Pro) ve Claude (Pro) modellerini tek bir yerel, Obsidian uyumlu hafızada birleştiren merkezi bilgi ve sohbet sistemi.

- Merkez Profil: [[Benim-Profilim]]
- Ortak Hafıza Özeti: [[Ortak-Hafiza-Ozeti]]
- Bağlantı Protokolü: [[AI-Baglanti-Protokolu]]
- Tüm Sohbetler: [[Tum-Sohbetler-Merkezi]]
`), { skipEmit: true });

    // Today's daily note
    this.getOrCreateDailyNote(formatLocalDate(now));

    // Core auto-regenerated files
    this.refreshCoreBrainFiles();
  }

  _ensureProjectRow(slug, name, description = '', keywords = []) {
    const cleanSlug = slugify(slug || name) || 'genel';
    const existing = this.db.prepare('SELECT * FROM projects WHERE slug = ?').get(cleanSlug);
    const now = new Date().toISOString();
    if (!existing) {
      const palette = ['#7c6af7', '#3fb950', '#58a6ff', '#d29922', '#f778ba', '#39c5cf'];
      const colorIdx = cleanSlug.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) % palette.length;
      this.db.prepare(`
        INSERT INTO projects (slug, name, description, keywords_json, color, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        toSqlVal(cleanSlug),
        toSqlVal(name || cleanSlug),
        toSqlVal(description || ''),
        toSqlVal(JSON.stringify(Array.isArray(keywords) ? keywords : [])),
        toSqlVal(palette[colorIdx]),
        toSqlVal(now),
        toSqlVal(now)
      );
      return this.db.prepare('SELECT * FROM projects WHERE slug = ?').get(cleanSlug);
    }
    return existing;
  }

  _writeVaultFile(relPath, content, options = {}) {
    const normalizedRel = normalizeRelPath(relPath);
    const fullPath = path.join(this.vaultDir, normalizedRel);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const normalizedContent = String(content || '').replace(/\r\n/g, '\n');
    fs.writeFileSync(fullPath, normalizedContent, 'utf8');
    this._indexNoteContent(normalizedRel, normalizedContent);
    if (!options.skipEmit) {
      this.events.emit('change', { type: 'note', path: normalizedRel, at: new Date().toISOString() });
    }
    return normalizedRel;
  }

  _walkMarkdownFiles(dir, base = dir) {
    if (!fs.existsSync(dir)) return [];
    const results = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue; // .obsidian, .trash, .git ...
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...this._walkMarkdownFiles(full, base));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const rel = normalizeRelPath(path.relative(base, full));
        results.push(rel);
      }
    }
    return results;
  }

  /**
   * Synchronizes all Markdown files on disk into SQLite notes, FTS5, TF-IDF, and link tables.
   */
  syncVaultFromDisk() {
    const diskFiles = this._walkMarkdownFiles(this.vaultDir);
    const diskSet = new Set(diskFiles);

    const existingRows = this.db.prepare('SELECT path, content_hash FROM notes').all();
    const existingMap = new Map(existingRows.map((r) => [r.path, r.content_hash]));

    // Remove deleted files. A few missing notes were deleted or renamed while the app was closed;
    // many at once more likely means the folder is not fully there, so the cloud copies are kept.
    const missing = [...existingMap.keys()].filter((oldPath) => !diskSet.has(oldPath));
    const looksIntentional = this._isPlausibleDeletion(missing.length, existingMap.size);
    for (const oldPath of missing) {
      this._removeNoteFromDb(oldPath, { recordDeletion: looksIntentional });
    }

    // Index new or changed files
    for (const relPath of diskFiles) {
      const fullPath = path.join(this.vaultDir, relPath);
      const raw = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
      const hash = sha256(raw);
      if (existingMap.get(relPath) !== hash) {
        this._indexNoteContent(relPath, raw, hash);
      }
    }

    this._resolveAllLinkTargets();
  }

  _indexNoteContent(relPath, rawContent, precomputedHash = null) {
    const normalizedRel = normalizeRelPath(relPath);
    const raw = String(rawContent || '').replace(/\r\n/g, '\n');
    const hash = precomputedHash || sha256(raw);
    const { frontmatter, body } = parseFrontmatter(raw);
    const { wikilinks, tags, headings, tasks } = extractLinksAndTags(body);

    const baseName = path.basename(normalizedRel, '.md');
    const title = (typeof frontmatter.title === 'string' && frontmatter.title.trim())
      ? frontmatter.title.trim()
      : (headings[0] ? headings[0].text : baseName);

    // Infer project from frontmatter or folder path (02-Projeler/<slug>/...)
    const isTemplate = normalizedRel.startsWith('05-Sablonlar/');
    let projectSlug = (!isTemplate && typeof frontmatter.project === 'string' && frontmatter.project.trim() && !frontmatter.project.includes('{{'))
      ? slugify(frontmatter.project)
      : '';
    if (!projectSlug && normalizedRel.startsWith('02-Projeler/')) {
      const parts = normalizedRel.split('/');
      if (parts[1]) projectSlug = slugify(parts[1]);
    }
    if (!projectSlug) projectSlug = 'genel';

    if (projectSlug !== 'genel' && !isTemplate) {
      const projName = typeof frontmatter.project_name === 'string'
        ? frontmatter.project_name
        : projectSlug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      this._ensureProjectRow(projectSlug, projName);
    }

    // Merge frontmatter tags + body inline tags
    const fmTags = Array.isArray(frontmatter.tags)
      ? frontmatter.tags.map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean)
      : (typeof frontmatter.tags === 'string' && frontmatter.tags.trim()
        ? frontmatter.tags.split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean)
        : []);
    const allTagsMap = new Map();
    for (const t of [...fmTags, ...tags]) {
      const key = toTurkishLower(t);
      if (!allTagsMap.has(key)) allTagsMap.set(key, t);
    }
    const mergedTags = Array.from(allTagsMap.values());

    const wordCount = (body.trim().match(/\S+/g) || []).length;
    const tfidf = computeTfVector(`${title}\n${mergedTags.join(' ')}\n${body}`);
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT created_at FROM notes WHERE path = ?').get(normalizedRel);
    const createdAt = existing ? existing.created_at : (typeof frontmatter.created === 'string' ? frontmatter.created : now);

    this.db.prepare(`
      INSERT INTO notes (
        path, title, project_slug, tags_json, links_json, headings_json,
        tasks_json, frontmatter_json, content_hash, word_count, tfidf_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        title = excluded.title,
        project_slug = excluded.project_slug,
        tags_json = excluded.tags_json,
        links_json = excluded.links_json,
        headings_json = excluded.headings_json,
        tasks_json = excluded.tasks_json,
        frontmatter_json = excluded.frontmatter_json,
        content_hash = excluded.content_hash,
        word_count = excluded.word_count,
        tfidf_json = excluded.tfidf_json,
        updated_at = excluded.updated_at
    `).run(
      toSqlVal(normalizedRel),
      toSqlVal(title),
      toSqlVal(projectSlug),
      toSqlVal(JSON.stringify(mergedTags)),
      toSqlVal(JSON.stringify(wikilinks)),
      toSqlVal(JSON.stringify(headings)),
      toSqlVal(JSON.stringify(tasks)),
      toSqlVal(JSON.stringify(frontmatter)),
      toSqlVal(hash),
      toSqlVal(wordCount),
      toSqlVal(JSON.stringify(tfidf)),
      toSqlVal(createdAt),
      toSqlVal(now)
    );

    // The note exists (again), so an earlier deletion of this path no longer counts
    this.db.prepare("DELETE FROM sync_deletions WHERE kind = 'note' AND item_id = ?").run(normalizedRel);

    // Update notes_fts
    this.db.prepare('DELETE FROM notes_fts WHERE path = ?').run(normalizedRel);
    this.db.prepare('INSERT INTO notes_fts (path, title, body, tags) VALUES (?, ?, ?, ?)').run(
      toSqlVal(normalizedRel),
      toSqlVal(title),
      toSqlVal(body),
      toSqlVal(mergedTags.join(' '))
    );

    // Update links table
    this.db.prepare('DELETE FROM links WHERE source_path = ?').run(normalizedRel);
    const insertLink = this.db.prepare('INSERT OR REPLACE INTO links (source_path, target_name, target_path) VALUES (?, ?, ?)');
    for (const wl of wikilinks) {
      const resolved = this._findNotePathByTarget(wl.target);
      insertLink.run(toSqlVal(normalizedRel), toSqlVal(wl.target), toSqlVal(resolved));
    }
  }

  _isPlausibleDeletion(missingCount, totalCount) {
    return missingCount <= Math.max(10, Math.floor(totalCount * 0.25));
  }

  /**
   * Remembers a deletion for cloud sync. Kinds: note, fact, codeDecision, codeCheckpoint.
   * @param {string} kind
   * @param {string} itemId
   * @param {string} [deletedAt]
   */
  recordDeletion(kind, itemId, deletedAt = new Date().toISOString()) {
    this.db.prepare(`
      INSERT INTO sync_deletions (kind, item_id, deleted_at) VALUES (?, ?, ?)
      ON CONFLICT(kind, item_id) DO UPDATE SET deleted_at = MAX(deleted_at, excluded.deleted_at)
    `).run(kind, itemId, deletedAt);
  }

  /** Used when another cloud account is connected: deletions belong to the account they were made for */
  clearDeletions() {
    this.db.prepare('DELETE FROM sync_deletions').run();
  }

  listDeletions() {
    return this.db.prepare('SELECT kind, item_id AS id, deleted_at FROM sync_deletions').all();
  }

  /** True when the item was deleted here at or after the given version of it. */
  wasDeletedAfter(kind, itemId, updatedAt) {
    const row = this.db.prepare('SELECT deleted_at FROM sync_deletions WHERE kind = ? AND item_id = ?').get(kind, itemId);
    return Boolean(row) && (Date.parse(row.deleted_at) || 0) >= (Date.parse(updatedAt || '') || 0);
  }

  /** Removes a note that was deleted on another device, keeping the file in the vault's .trash folder. */
  trashNote(relPath, deletedAt) {
    const norm = normalizeRelPath(relPath);
    const full = path.join(this.vaultDir, norm);
    if (fs.existsSync(full)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(this.vaultDir, '.trash', norm.replace(/\.md$/i, `.${stamp}.md`));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(full, target);
    }
    this._removeNoteFromDb(norm);
    this.recordDeletion('note', norm, deletedAt);
  }

  _removeNoteFromDb(relPath, { recordDeletion = false } = {}) {
    const normalizedRel = normalizeRelPath(relPath);
    const removed = this.db.prepare('DELETE FROM notes WHERE path = ?').run(normalizedRel);
    if (recordDeletion && removed.changes > 0) this.recordDeletion('note', normalizedRel);
    this.db.prepare('DELETE FROM notes_fts WHERE path = ?').run(normalizedRel);
    this.db.prepare('DELETE FROM links WHERE source_path = ?').run(normalizedRel);
    this.db.prepare('UPDATE links SET target_path = NULL WHERE target_path = ?').run(normalizedRel);
  }

  _findNotePathByTarget(target) {
    if (!target) return null;
    const clean = String(target).trim().replace(/\.md$/i, '');
    const cleanLower = toTurkishLower(clean);
    const cleanSlug = slugify(clean);
    const allNotes = this.db.prepare('SELECT path, title FROM notes').all();

    // 1. Exact relative path match
    for (const n of allNotes) {
      const noExt = n.path.replace(/\.md$/i, '');
      if (toTurkishLower(noExt) === cleanLower || toTurkishLower(n.path) === cleanLower) {
        return n.path;
      }
    }
    // 2. Basename or Title match
    for (const n of allNotes) {
      const base = path.basename(n.path, '.md');
      if (toTurkishLower(base) === cleanLower || toTurkishLower(n.title) === cleanLower) {
        return n.path;
      }
    }
    // 3. Slug match
    for (const n of allNotes) {
      const base = path.basename(n.path, '.md');
      if (slugify(base) === cleanSlug || slugify(n.title) === cleanSlug) {
        return n.path;
      }
    }
    return null;
  }

  _resolveAllLinkTargets() {
    const rows = this.db.prepare('SELECT source_path, target_name FROM links').all();
    const upd = this.db.prepare('UPDATE links SET target_path = ? WHERE source_path = ? AND target_name = ?');
    for (const r of rows) {
      const resolved = this._findNotePathByTarget(r.target_name);
      upd.run(toSqlVal(resolved), toSqlVal(r.source_path), toSqlVal(r.target_name));
    }
  }

  /**
   * Starts recursive file watcher on the Vault directory (ignores self-writes).
   */
  startWatcher() {
    if (this.watcherRunning) return;
    this.watcherRunning = true;
    try {
      this.watcher = fs.watch(this.vaultDir, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        const rel = normalizeRelPath(String(filename));
        if (rel.split('/').some((part) => part.startsWith('.')) || !rel.toLowerCase().endsWith('.md')) return;
        this.pendingWatchPaths.add(rel);
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          this._flushWatchEvents();
        }, 300);
      });
    } catch {
      // Fallback safely if OS doesn't support recursive watch
    }
    this._startAllCodeProjectWatchers();
  }

  _isIgnoredCodeWatchPath(filename) {
    const rel = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel) return true;
    const parts = rel.split('/');
    const ignoredDirs = new Set([
      '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', '.next', '.nuxt',
      'out', 'coverage', 'vendor', '.venv', 'venv', '__pycache__', 'target',
      '.cache', '.idea', '.vs', '.claude', '.agents', '.obsidian', 'vault', 'data',
      'tmp', 'temp', 'logs',
    ]);
    for (const part of parts.slice(0, -1)) {
      if (ignoredDirs.has(part)) return true;
    }
    const base = parts[parts.length - 1] || '';
    if (ignoredDirs.has(base)) return true;
    if (base === '.DS_Store' || base === 'Thumbs.db' || /\.(?:sqlite|sqlite-wal|sqlite-shm|db|log|tmp|swp)$/i.test(base)) {
      return true;
    }
    return false;
  }

  _startAllCodeProjectWatchers() {
    if (!this.db) return;
    const projects = this.listCodeProjects();
    for (const proj of projects) {
      this._watchCodeProject(proj);
    }
  }

  _watchCodeProject(proj) {
    if (!proj || !proj.slug || !proj.rootPath || !fs.existsSync(proj.rootPath)) return;
    const existing = this.codeWatchers.get(proj.slug);
    if (existing && existing.rootPath === proj.rootPath) return;
    if (existing) this._unwatchCodeProject(proj.slug);

    try {
      const state = { watcher: null, timer: null, rootPath: proj.rootPath };
      state.watcher = fs.watch(proj.rootPath, { recursive: true }, (_eventType, filename) => {
        if (filename && this._isIgnoredCodeWatchPath(filename)) return;
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(() => {
          state.timer = null;
          if (!this.db) return;
          try {
            this.indexCodeProject(proj.slug, { emitOnlyIfChanged: true });
          } catch {
            // ignore transient file lock or deletion errors
          }
        }, 850);
      });
      state.watcher.on('error', () => {
        this._unwatchCodeProject(proj.slug);
      });
      this.codeWatchers.set(proj.slug, state);
    } catch {
      // Ignore if OS doesn't support recursive fs.watch on this path
    }
  }

  _unwatchCodeProject(slug) {
    const cleanSlug = slugify(slug);
    const entry = this.codeWatchers.get(cleanSlug);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.watcher) {
      try { entry.watcher.close(); } catch { /* ignore */ }
    }
    this.codeWatchers.delete(cleanSlug);
  }

  _flushWatchEvents() {
    const paths = Array.from(this.pendingWatchPaths);
    this.pendingWatchPaths.clear();
    if (!this.db || !fs.existsSync(this.vaultDir)) return;
    let changed = false;
    const missingCount = paths.filter((rel) => !fs.existsSync(path.join(this.vaultDir, rel))).length;
    const looksIntentional = this._isPlausibleDeletion(
      missingCount,
      this.db.prepare('SELECT COUNT(*) AS cnt FROM notes').get().cnt
    );

    for (const rel of paths) {
      const fullPath = path.join(this.vaultDir, rel);
      if (!fs.existsSync(fullPath)) {
        this._removeNoteFromDb(rel, { recordDeletion: looksIntentional });
        changed = true;
        continue;
      }
      const raw = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
      const hash = sha256(raw);
      const indexed = this.db.prepare('SELECT content_hash FROM notes WHERE path = ?').get(rel);
      if (indexed && indexed.content_hash === hash) {
        continue; // Already indexed (our own write, or no real change)
      }
      this._indexNoteContent(rel, raw, hash);
      changed = true;
    }

    if (changed) {
      this._resolveAllLinkTargets();
      this.events.emit('change', { type: 'vault-sync', paths, at: new Date().toISOString() });
    }
  }

  stop() {
    if (this.semantic) this.semantic.stop();
    this.watcherRunning = false;
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
    for (const slug of Array.from(this.codeWatchers.keys())) {
      this._unwatchCodeProject(slug);
    }
    this.lastCodeRefreshAt.clear();
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
    this.initialized = false;
  }

  // ---------------------------------------------------------------------------
  // Memory & Facts (Self-Updating Brain)
  // ---------------------------------------------------------------------------

  _insertFactDirect({ category, key, value, confidence = 0.85, sourceAi = 'manual', sourceRef = '', projectSlug = 'genel', now }) {
    const id = `fact_${crypto.randomUUID().slice(0, 12)}`;
    const ts = now || new Date().toISOString();
    this.db.prepare(`
      INSERT INTO user_facts (
        id, category, fact_key, fact_value, confidence, source_ai,
        source_ref, project_slug, status, superseded_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)
    `).run(
      toSqlVal(id),
      toSqlVal(category),
      toSqlVal(key),
      toSqlVal(value),
      toSqlVal(confidence),
      toSqlVal(sourceAi),
      toSqlVal(sourceRef),
      toSqlVal(projectSlug),
      toSqlVal(ts),
      toSqlVal(ts)
    );
    return this.db.prepare('SELECT * FROM user_facts WHERE id = ?').get(id);
  }

  /**
   * Upserts a user fact with automatic conflict detection and historical superseding.
   * @param {{ category?: string, key?: string, value: string, confidence?: number, sourceAi?: string, sourceRef?: string, projectSlug?: string }} fact
   */
  upsertFact({ category = 'genel', key, value, confidence = 0.85, sourceAi = 'manual', sourceRef = '', projectSlug = 'genel' }) {
    const cleanVal = String(value || '').trim();
    if (!cleanVal) throw new Error('Bilgi değeri boş olamaz');

    const cleanCat = slugify(category) || 'genel';
    const cleanKey = slugify(key || cleanVal.slice(0, 40)) || 'bilgi';
    const cleanProj = slugify(projectSlug || 'genel') || 'genel';
    const cleanSource = ['chatgpt', 'gemini', 'claude', 'manual'].includes(slugify(sourceAi))
      ? slugify(sourceAi)
      : 'manual';
    const conf = typeof confidence === 'number' ? Math.max(0.1, Math.min(1, confidence)) : 0.85;
    const now = new Date().toISOString();

    const activeRows = this.db.prepare(`
      SELECT * FROM user_facts
      WHERE category = ? AND fact_key = ? AND status = 'active'
    `).all(cleanCat, cleanKey);

    // The same sentence under another key is the same fact too
    const sameText = normalizeMemoryText(cleanVal);
    const exactMatch = activeRows.find((r) => normalizeMemoryText(r.fact_value) === sameText)
      || this.db.prepare("SELECT * FROM user_facts WHERE category = ? AND status = 'active'").all(cleanCat)
        .find((r) => normalizeMemoryText(r.fact_value) === sameText);
    if (exactMatch) {
      const nextConf = Math.max(exactMatch.confidence || 0, conf);
      this.db.prepare(`
        UPDATE user_facts
        SET confidence = ?, source_ai = ?, source_ref = ?, updated_at = ?
        WHERE id = ?
      `).run(
        toSqlVal(nextConf),
        toSqlVal(cleanSource === 'manual' ? exactMatch.source_ai : cleanSource),
        toSqlVal(sourceRef || exactMatch.source_ref),
        toSqlVal(now),
        toSqlVal(exactMatch.id)
      );
      return { action: 'reinforced', fact: this.db.prepare('SELECT * FROM user_facts WHERE id = ?').get(exactMatch.id) };
    }

    // Different value for same category + key => supersede older active entries
    const inserted = this._insertFactDirect({
      category: cleanCat,
      key: cleanKey,
      value: cleanVal,
      confidence: conf,
      sourceAi: cleanSource,
      sourceRef,
      projectSlug: cleanProj,
      now,
    });

    if (activeRows.length > 0) {
      const markSuperseded = this.db.prepare(`
        UPDATE user_facts
        SET status = 'superseded', superseded_by = ?, updated_at = ?
        WHERE id = ?
      `);
      for (const oldRow of activeRows) {
        markSuperseded.run(toSqlVal(inserted.id), toSqlVal(now), toSqlVal(oldRow.id));
      }
    }

    return {
      action: activeRows.length > 0 ? 'superseded' : 'created',
      supersededCount: activeRows.length,
      fact: inserted,
    };
  }

  /**
   * Removes copies of the same active fact or code decision, which pile up when several
   * installations sync to one account. Every device keeps the same copy (cleanest text,
   * then oldest, then smallest id), so two devices cleaning up at once do not delete both.
   * The removals travel to the other devices through sync_deletions.
   * @returns {number} how many copies were removed
   */
  mergeDuplicateMemory() {
    let removed = 0;
    const mergeRows = (rows, { textOf, groupOf, table, kind }) => {
      const groups = new Map();
      for (const row of rows) {
        const text = normalizeMemoryText(textOf(row));
        if (!text) continue;
        const key = `${groupOf(row)}\n${text}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      }
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        group.sort((a, b) => textOf(a).length - textOf(b).length
          || String(a.created_at).localeCompare(String(b.created_at))
          || String(a.id).localeCompare(String(b.id)));
        for (const copy of group.slice(1)) {
          this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(copy.id);
          this.recordDeletion(kind, String(copy.id));
          removed += 1;
        }
      }
    };
    mergeRows(this.db.prepare("SELECT id, category, fact_value, created_at FROM user_facts WHERE status = 'active'").all(), {
      textOf: (r) => r.fact_value, groupOf: (r) => r.category, table: 'user_facts', kind: 'fact',
    });
    mergeRows(this.db.prepare("SELECT id, project_slug, kind, title, created_at FROM code_decisions WHERE status = 'active'").all(), {
      textOf: (r) => r.title, groupOf: (r) => `${r.project_slug}/${r.kind}`, table: 'code_decisions', kind: 'codeDecision',
    });
    return removed;
  }

  listFacts({ category, status = 'active', project } = {}) {
    let sql = 'SELECT * FROM user_facts WHERE 1=1';
    const params = [];
    if (status && status !== 'all') {
      sql += ' AND status = ?';
      params.push(status);
    }
    if (category && category !== 'all') {
      sql += ' AND category = ?';
      params.push(slugify(category));
    }
    if (project && project !== 'all') {
      sql += ' AND project_slug = ?';
      params.push(slugify(project));
    }
    sql += ' ORDER BY updated_at DESC, confidence DESC';
    return this.db.prepare(sql).all(...params);
  }

  deleteFact(factId) {
    const info = this.db.prepare('DELETE FROM user_facts WHERE id = ?').run(toSqlVal(factId));
    if (info.changes > 0) {
      this.recordDeletion('fact', String(factId));
      this.refreshCoreBrainFiles();
      this.events.emit('change', { type: 'facts', at: new Date().toISOString() });
    }
    return info.changes > 0;
  }

  /**
   * Regenerates auto-managed sections of Benim-Profilim.md, Ortak-Hafiza-Ozeti.md,
   * and Tum-Sohbetler-Merkezi.md while preserving any user manual text outside markers.
   */
  refreshCoreBrainFiles() {
    const now = new Date().toISOString();
    const activeFacts = this.listFacts({ status: 'active' });
    const projects = this.listProjects();
    const recentChats = this.db.prepare(`
      SELECT * FROM conversations ORDER BY updated_at DESC LIMIT 100
    `).all();

    // 1. Benim-Profilim.md
    const profilPath = '00-Merkez-Beyin/Benim-Profilim.md';
    const existingProfilFull = path.join(this.vaultDir, profilPath);
    let profilContent = fs.existsSync(existingProfilFull)
      ? fs.readFileSync(existingProfilFull, 'utf8')
      : serializeFrontmatter({
          title: 'Benim Profilim',
          type: 'profile',
          project: 'genel',
          tags: ['profil', 'hafıza', 'ortak-beyin'],
          updated: now,
        }, `# Benim Profilim & Ortak Beyin Kimliğim\n\nBu dosya **ChatGPT**, **Gemini** ve **Claude** sohbetlerinden öğrenilen kalıcı bilgilerin merkezi kaynağıdır. İşaretli otomatik blokların dışına yazdığın kişisel notlar her zaman korunur.\n`);

    const grouped = new Map();
    for (const f of activeFacts) {
      if (!grouped.has(f.category)) grouped.set(f.category, []);
      grouped.get(f.category).push(f);
    }

    const factLines = [`*Son güncelleme: ${now} — Toplam aktif bilgi: ${activeFacts.length}*\n`];
    for (const [cat, items] of grouped.entries()) {
      const catLabel = CATEGORY_LABELS[cat] || cat;
      factLines.push(`### ${catLabel}`);
      for (const item of items) {
        const aiBadge = SOURCE_LABELS[item.source_ai] || item.source_ai;
        const pct = Math.round((item.confidence || 0.85) * 100);
        factLines.push(`- **${item.fact_key}**: ${item.fact_value} \`[${aiBadge} · %${pct}]\``);
      }
      factLines.push('');
    }
    if (activeFacts.length === 0) {
      factLines.push('- Henüz kayıtlı profil bilgisi yok.');
    }
    profilContent = updateManagedSection(profilContent, 'USER_FACTS', factLines.join('\n'));
    this._writeVaultFile(profilPath, profilContent, { skipEmit: true });

    // 2. Ortak-Hafiza-Ozeti.md
    const summaryPath = '00-Merkez-Beyin/Ortak-Hafiza-Ozeti.md';
    const existingSummaryFull = path.join(this.vaultDir, summaryPath);
    let summaryContent = fs.existsSync(existingSummaryFull)
      ? fs.readFileSync(existingSummaryFull, 'utf8')
      : serializeFrontmatter({
          title: 'Ortak Hafıza Özeti',
          type: 'memory-summary',
          project: 'genel',
          tags: ['özet', 'ortak-beyin', 'senkron'],
          updated: now,
        }, `# Ortak Hafıza Özeti (Cross-AI Snapshot)\n\nHerhangi bir yapay zekaya geçerken bu özet otomatik olarak bağlam paketine dahil edilir. Bağlantı kuralları için [[AI-Baglanti-Protokolu]] notuna bakabilirsin.\n`);

    const summaryLines = [
      `## Aktif Projeler (${projects.length})`,
      ...projects.map((p) => {
        const idxTarget = p.slug === 'genel' ? 'Ortak-Hafiza-Ozeti' : `${this._projectIndexBaseName(p.name)}`;
        return `- [[${idxTarget}|${p.name}]] (\`${p.slug}\`) — ${p.noteCount} not, ${p.conversationCount} sohbet${p.description ? `: ${p.description}` : ''}`;
      }),
      '',
      `## Son Çapraz Yapay Zeka Sohbetleri (Son ${Math.min(10, recentChats.length)})`,
    ];
    if (recentChats.length === 0) {
      summaryLines.push('- Henüz aktarılmış sohbet yok. [[Tum-Sohbetler-Merkezi]] üzerinden takip edebilirsin.');
    } else {
      for (const c of recentChats.slice(0, 10)) {
        const ai = SOURCE_LABELS[c.source] || c.source;
        const noteBase = c.note_path ? path.basename(c.note_path, '.md') : '';
        const link = noteBase ? `[[${noteBase}|${c.title}]]` : c.title;
        summaryLines.push(`- **[${ai}]** ${link} — Proje: \`${c.project_slug}\` (${formatLocalDate(c.updated_at)})`);
      }
    }
    summaryContent = updateManagedSection(summaryContent, 'CROSS_AI_SUMMARY', summaryLines.join('\n'));
    this._writeVaultFile(summaryPath, summaryContent, { skipEmit: true });

    // 3. Tum-Sohbetler-Merkezi.md
    const hubPath = '03-Sohbet-Arsivi/Tum-Sohbetler-Merkezi.md';
    const existingHubFull = path.join(this.vaultDir, hubPath);
    let hubContent = fs.existsSync(existingHubFull)
      ? fs.readFileSync(existingHubFull, 'utf8')
      : serializeFrontmatter({
          title: 'Tüm Sohbetler Merkezi',
          type: 'chat-hub',
          project: 'genel',
          tags: ['sohbet-arşivi', 'chatgpt', 'gemini', 'claude'],
          updated: now,
        }, `# Tüm Sohbetler Merkezi (ChatGPT + Gemini + Claude)\n\nTüm yapay zekalarla yapılan konuşmalar projelere ayrılarak burada tek merkezde toplanır. Profil özeti için [[Benim-Profilim]] notuna bakabilirsin.\n`);

    const hubLines = [
      `*Toplam sohbet: ${recentChats.length}*\n`,
      '| Tarih | Yapay Zeka | Proje | Sohbet | Mesaj |',
      '| :--- | :--- | :--- | :--- | :---: |',
    ];
    if (recentChats.length === 0) {
      hubLines.push('| - | - | - | Henüz sohbet kaydedilmedi | 0 |');
    } else {
      for (const c of recentChats) {
        const dateStr = formatLocalDate(c.updated_at);
        const ai = SOURCE_LABELS[c.source] || c.source;
        const projObj = projects.find((p) => p.slug === c.project_slug);
        const projLink = c.project_slug === 'genel'
          ? 'Genel'
          : `[[${this._projectIndexBaseName(projObj ? projObj.name : c.project_slug)}|${projObj ? projObj.name : c.project_slug}]]`;
        const chatBase = c.note_path ? path.basename(c.note_path, '.md') : '';
        const safeTitle = String(c.title || 'Sohbet').replace(/\|/g, '-');
        const chatLink = chatBase ? `[[${chatBase}|${safeTitle}]]` : safeTitle;
        hubLines.push(`| ${dateStr} | ${ai} | ${projLink} | ${chatLink} | ${c.message_count} |`);
      }
    }
    hubContent = updateManagedSection(hubContent, 'UNIFIED_CHATS', hubLines.join('\n'));
    this._writeVaultFile(hubPath, hubContent, { skipEmit: true });
  }

  _projectIndexBaseName(name) {
    const clean = String(name || 'Proje')
      .trim()
      .replace(/[\\/:*?"<>|]/g, '')
      .replace(/\s+/g, '-');
    return `${clean}-Index`;
  }

  /**
   * Ensures a project exists and updates its Project Index markdown note.
   */
  ensureProject({ name, slug, description = '', keywords = [] }) {
    const cleanName = String(name || slug || 'Proje').trim();
    const cleanSlug = slugify(slug || cleanName) || 'genel';
    const row = this._ensureProjectRow(cleanSlug, cleanName, description, keywords);
    if (cleanSlug !== 'genel') {
      this._refreshProjectIndexFile(cleanSlug);
    }
    return this._formatProjectRow(row);
  }

  _refreshProjectIndexFile(projectSlug) {
    if (!projectSlug || projectSlug === 'genel') return;
    const proj = this.db.prepare('SELECT * FROM projects WHERE slug = ?').get(projectSlug);
    if (!proj) return;

    const indexBase = this._projectIndexBaseName(proj.name);
    const indexPath = `02-Projeler/${proj.slug}/${indexBase}.md`;
    const fullPath = path.join(this.vaultDir, indexPath);
    const now = new Date().toISOString();

    let content = fs.existsSync(fullPath)
      ? fs.readFileSync(fullPath, 'utf8')
      : serializeFrontmatter({
          title: proj.name,
          type: 'project-index',
          project: proj.slug,
          tags: ['proje', proj.slug],
          created: formatLocalDate(proj.created_at),
          updated: now,
        }, `# ${proj.name}\n\n${proj.description || 'Proje bilgi merkezi ve çapraz yapay zeka sohbet kayıtları.'}\n`);

    const projNotes = this.db.prepare(`
      SELECT path, title, updated_at FROM notes
      WHERE project_slug = ? AND path != ? AND path NOT LIKE '03-Sohbet-Arsivi/%'
      ORDER BY updated_at DESC
    `).all(proj.slug, indexPath);

    const projChats = this.db.prepare(`
      SELECT id, source, title, note_path, message_count, updated_at FROM conversations
      WHERE project_slug = ?
      ORDER BY updated_at DESC
    `).all(proj.slug);

    const projFacts = this.db.prepare(`
      SELECT category, fact_key, fact_value, source_ai FROM user_facts
      WHERE project_slug = ? AND status = 'active'
      ORDER BY updated_at DESC LIMIT 20
    `).all(proj.slug);

    const lines = [
      `## Proje Notları (${projNotes.length})`,
      ...(projNotes.length
        ? projNotes.map((n) => `- [[${path.basename(n.path, '.md')}|${n.title}]] (${formatLocalDate(n.updated_at)})`)
        : ['- Henüz proje notu eklenmedi.']),
      '',
      `## Bağlı AI Sohbetleri (${projChats.length})`,
      ...(projChats.length
        ? projChats.map((c) => {
            const ai = SOURCE_LABELS[c.source] || c.source;
            const chatLink = c.note_path ? `[[${path.basename(c.note_path, '.md')}|${c.title}]]` : c.title;
            return `- **[${ai}]** ${chatLink} (${c.message_count} mesaj, ${formatLocalDate(c.updated_at)})`;
          })
        : ['- Henüz bu projeye bağlı sohbet yok.']),
      '',
      `## Proje Hafızası & Kararlar (${projFacts.length})`,
      ...(projFacts.length
        ? projFacts.map((f) => `- **${f.category}/${f.fact_key}**: ${f.fact_value} \`[${SOURCE_LABELS[f.source_ai] || f.source_ai}]\``)
        : ['- Henüz proje bazlı çıkarılmış bilgi yok.']),
    ];

    content = updateManagedSection(content, 'PROJECT_HUB', lines.join('\n'));
    this._writeVaultFile(indexPath, content, { skipEmit: true });
  }

  _formatProjectRow(row) {
    if (!row) return null;
    const noteCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM notes WHERE project_slug = ? AND path NOT LIKE '03-Sohbet-Arsivi/%'").get(row.slug).cnt;
    const convCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM conversations WHERE project_slug = ?').get(row.slug).cnt;
    let keywords = [];
    try {
      keywords = JSON.parse(row.keywords_json || '[]');
    } catch {
      keywords = [];
    }
    return {
      slug: row.slug,
      name: row.name,
      description: row.description,
      keywords,
      color: row.color,
      noteCount,
      conversationCount: convCount,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listProjects() {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY CASE WHEN slug = \'genel\' THEN 1 ELSE 0 END, updated_at DESC').all();
    return rows.map((r) => this._formatProjectRow(r));
  }

  // ---------------------------------------------------------------------------
  // Conversation Ingestion & Cross-AI Autonomy
  // ---------------------------------------------------------------------------

  /**
   * Ingests a conversation from ChatGPT, Gemini, Claude, or manual paste.
   * Automatically extracts <brain_update> blocks + heuristic facts, classifies project,
   * writes a linked Markdown archive file, updates project index, daily note, and core profile.
   */
  ingestConversation({ source = 'manual', externalId = null, title = '', project = '', messages = [], createdAt = null, updatedAt = null, tags = [], accountEmail = '', attachments = [], deferRefresh = false }) {
    const cleanSource = ['chatgpt', 'gemini', 'claude', 'manual'].includes(slugify(source))
      ? slugify(source)
      : 'manual';
    const cleanAccountEmail = String(accountEmail || '').trim().slice(0, 160);

    const cleanMessages = (Array.isArray(messages) ? messages : [])
      .filter((m) => m && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({
        role: (m.role === 'user' || m.role === 'human') ? 'user' : 'assistant',
        // Captured pages carry button texts and layout code; keep only the message
        content: cleanSource === 'manual' ? m.content.trim() : cleanChatMessage(m.content, m.role),
        timestamp: m.timestamp || null,
      }))
      .filter((m) => m.content);

    if (cleanMessages.length === 0) {
      throw new Error('En az bir geçerli mesaj gereklidir');
    }

    const firstUser = cleanMessages.find((m) => m.role === 'user') || cleanMessages[0];
    const cleanTitle = (title && title.trim())
      ? title.trim().slice(0, 140)
      : firstUser.content.split('\n')[0].slice(0, 72) || `${SOURCE_LABELS[cleanSource]} Sohbeti`;

    const now = new Date().toISOString();
    const convCreated = createdAt || now;
    const convUpdated = updatedAt || now;

    // Deterministic ID for idempotent live syncing
    const convId = externalId
      ? `conv_${cleanSource}_${slugify(String(externalId)).slice(0, 48) || sha256(String(externalId)).slice(0, 16)}`
      : `conv_${cleanSource}_${sha256(`${cleanSource}::${cleanTitle}::${firstUser.content.slice(0, 200)}`).slice(0, 20)}`;

    // 1. Parse <brain_update> blocks across assistant (and any) messages
    const combinedRaw = cleanMessages.map((m) => m.content).join('\n\n');
    const brainUpdates = parseBrainUpdateBlocks(combinedRaw);

    // 2. Determine project
    const existingProjects = this.listProjects();
    const explicitProj = (project && project.trim()) || brainUpdates.project || '';
    const classification = classifyProject({
      title: cleanTitle,
      text: cleanMessages.map((m) => m.content).join('\n'),
      explicitProject: explicitProj,
      projects: existingProjects,
    });

    const projectSlug = classification.slug || 'genel';
    const projectName = classification.name || 'Genel';
    this._ensureProjectRow(projectSlug, projectName);

    // 3. Upsert facts from <brain_update> + heuristic Turkish/English NLP extractor
    const heuristicFacts = extractFactsFromConversation(cleanMessages, cleanSource);
    const factResults = [];

    for (const f of brainUpdates.facts) {
      factResults.push(this.upsertFact({
        category: f.category,
        key: f.key,
        value: f.value,
        confidence: f.confidence,
        sourceAi: cleanSource,
        sourceRef: cleanTitle,
        projectSlug,
      }));
    }
    for (const d of brainUpdates.decisions) {
      factResults.push(this.upsertFact({
        category: 'karar',
        key: `karar-${slugify(d.split(/\s+/).slice(0, 4).join(' '))}`,
        value: d,
        confidence: 0.92,
        sourceAi: cleanSource,
        sourceRef: cleanTitle,
        projectSlug,
      }));
    }
    for (const f of heuristicFacts) {
      factResults.push(this.upsertFact({
        category: f.category,
        key: f.key,
        value: f.value,
        confidence: f.confidence,
        sourceAi: cleanSource,
        sourceRef: cleanTitle,
        projectSlug,
      }));
    }

    // 4. Build summary
    const lastAssistant = [...cleanMessages].reverse().find((m) => m.role === 'assistant');
    const summaryText = brainUpdates.summary
      || (lastAssistant ? lastAssistant.content.replace(/<brain_update>[\s\S]*?<\/brain_update>/gi, '').trim().slice(0, 260) : firstUser.content.slice(0, 200));

    // 5. Merge tags
    const mergedTags = Array.from(new Set([
      'sohbet',
      cleanSource,
      ...(projectSlug !== 'genel' ? [projectSlug] : []),
      ...brainUpdates.tags,
      ...(Array.isArray(tags) ? tags : []),
    ].map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean)));

    // 6. Write Obsidian Markdown note in 03-Sohbet-Arsivi/
    const existingConv = this.db.prepare('SELECT note_path, attachments_json FROM conversations WHERE id = ?').get(convId);

    // Documents attached in this chat: kept across re-syncs, only notes that exist
    let storedAttachments = [];
    try { storedAttachments = JSON.parse((existingConv && existingConv.attachments_json) || '[]'); } catch { storedAttachments = []; }
    const attachmentPaths = Array.from(new Set([
      ...(Array.isArray(storedAttachments) ? storedAttachments : []),
      ...(Array.isArray(attachments) ? attachments : []).map((a) => (a && typeof a === 'object' ? a.path : a)),
    ].map((p) => {
      try { return normalizeRelPath(String(p || '')); } catch { return ''; } // bad paths are skipped, never fatal
    }).filter((p) => p && p.endsWith('.md'))))
      .filter((p) => this.db.prepare('SELECT 1 FROM notes WHERE path = ?').get(toSqlVal(p)))
      .slice(0, 50);
    const datePrefix = formatLocalDate(convCreated);
    const titleSlug = slugify(cleanTitle).slice(0, 48) || convId.slice(-8);
    const noteRelPath = (existingConv && existingConv.note_path)
      ? existingConv.note_path
      : `03-Sohbet-Arsivi/${datePrefix}_${cleanSource}_${titleSlug}.md`;

    const projectLink = projectSlug === 'genel'
      ? '[[Ortak-Hafiza-Ozeti|Genel]]'
      : `[[${this._projectIndexBaseName(projectName)}|${projectName}]]`;

    const mdLines = [
      `# ${cleanTitle}`,
      '',
      `- **Kaynak Yapay Zeka**: ${SOURCE_LABELS[cleanSource] || cleanSource}`,
      `- **Proje**: ${projectLink}`,
      `- **Tarih**: ${datePrefix}`,
      `- **Mesaj Sayısı**: ${cleanMessages.length}`,
      `- **Merkez**: [[Tum-Sohbetler-Merkezi]] · [[Benim-Profilim]]`,
      '',
      '## Özet',
      summaryText || 'Sohbet özeti henüz oluşturulmadı.',
      '',
    ];

    if (brainUpdates.decisions.length > 0) {
      mdLines.push('## Alınan Kararlar');
      for (const d of brainUpdates.decisions) mdLines.push(`- ${d}`);
      mdLines.push('');
    }
    if (brainUpdates.tasks.length > 0) {
      mdLines.push('## Görevler');
      for (const t of brainUpdates.tasks) mdLines.push(`- [ ] ${t}`);
      mdLines.push('');
    }

    if (attachmentPaths.length > 0) {
      mdLines.push('## Ekli Belgeler');
      for (const p of attachmentPaths) {
        const row = this.db.prepare('SELECT title FROM notes WHERE path = ?').get(toSqlVal(p));
        const label = String((row && row.title) || path.posix.basename(p, '.md')).replace(/[[\]|]/g, '');
        mdLines.push(`- [[${p.replace(/\.md$/i, '')}|${label}]]`);
      }
      mdLines.push('');
    }

    mdLines.push('## Sohbet Akışı', '');
    for (const m of cleanMessages) {
      const speaker = m.role === 'user' ? 'Sen' : (SOURCE_LABELS[cleanSource] || 'AI');
      const cleanedBody = m.content.replace(/<brain_update>[\s\S]*?<\/brain_update>/gi, '').trim();
      if (!cleanedBody) continue;
      mdLines.push(`### ${speaker}`, cleanedBody, '');
    }

    const fmObj = {
      title: cleanTitle,
      type: 'conversation',
      source: cleanSource,
      project: projectSlug,
      tags: mergedTags,
      created: convCreated,
      updated: convUpdated,
    };
    if (cleanAccountEmail) fmObj.account = cleanAccountEmail;
    const mdFileContent = serializeFrontmatter(fmObj, mdLines.join('\n'));

    // 7. Save conversation + messages to SQLite
    this.db.prepare(`
      INSERT INTO conversations (
        id, source, external_id, title, project_slug, summary,
        note_path, message_count, tags_json, account_email, created_at, updated_at, attachments_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        attachments_json = excluded.attachments_json,
        title = excluded.title,
        project_slug = excluded.project_slug,
        summary = excluded.summary,
        note_path = excluded.note_path,
        message_count = excluded.message_count,
        tags_json = excluded.tags_json,
        account_email = CASE WHEN excluded.account_email != '' THEN excluded.account_email ELSE conversations.account_email END,
        updated_at = excluded.updated_at
    `).run(
      toSqlVal(convId),
      toSqlVal(cleanSource),
      toSqlVal(externalId || null),
      toSqlVal(cleanTitle),
      toSqlVal(projectSlug),
      toSqlVal(summaryText),
      toSqlVal(noteRelPath),
      toSqlVal(cleanMessages.length),
      toSqlVal(JSON.stringify(mergedTags)),
      toSqlVal(cleanAccountEmail),
      toSqlVal(convCreated),
      toSqlVal(convUpdated),
      toSqlVal(JSON.stringify(attachmentPaths))
    );

    this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(convId);
    this.db.prepare('DELETE FROM messages_fts WHERE conversation_id = ?').run(convId);
    const insMsg = this.db.prepare('INSERT INTO messages (id, conversation_id, seq, role, content, timestamp) VALUES (?, ?, ?, ?, ?, ?)');
    const insMsgFts = this.db.prepare('INSERT INTO messages_fts (conversation_id, role, content) VALUES (?, ?, ?)');

    cleanMessages.forEach((m, idx) => {
      const msgId = `${convId}_m${idx}`;
      insMsg.run(toSqlVal(msgId), toSqlVal(convId), toSqlVal(idx), toSqlVal(m.role), toSqlVal(m.content), toSqlVal(m.timestamp));
      insMsgFts.run(toSqlVal(convId), toSqlVal(m.role), toSqlVal(m.content));
    });

    // Write conversation markdown + update project index + daily note + core files
    this._writeVaultFile(noteRelPath, mdFileContent, { skipEmit: true });
    if (!deferRefresh) {
      if (projectSlug !== 'genel') {
        this._refreshProjectIndexFile(projectSlug);
      }
      this._appendChatToDailyNote(datePrefix, cleanSource, cleanTitle, noteRelPath, projectSlug);
      this.refreshCoreBrainFiles();
      this._resolveAllLinkTargets();

      if (cleanSource !== 'manual') {
        this.reportSyncSource({
          source: cleanSource,
          accountEmail: cleanAccountEmail,
          status: 'synced',
          lastBatchCount: 1,
          markSynced: true,
        });
      }

      this.events.emit('change', {
        type: 'conversation',
        conversationId: convId,
        source: cleanSource,
        project: projectSlug,
        factsLearned: factResults.length,
        at: new Date().toISOString(),
      });
    }

    return {
      conversation: this.getConversation(convId),
      classification,
      factsProcessed: factResults.length,
      brainUpdatesFound: brainUpdates.found,
    };
  }

  /**
   * Returns a lightweight lookup table of already-synced conversations for incremental backfill.
   * @param {string} [source]
   */
  getKnownConversationIndex(source = '') {
    const cleanSource = source ? slugify(source) : '';
    const rows = cleanSource
      ? this.db.prepare('SELECT id, source, external_id, title, message_count, updated_at, account_email FROM conversations WHERE source = ?').all(cleanSource)
      : this.db.prepare('SELECT id, source, external_id, title, message_count, updated_at, account_email FROM conversations').all();
    const byExternalId = {};
    for (const r of rows) {
      if (r.external_id) {
        byExternalId[r.external_id] = {
          id: r.id,
          source: r.source,
          title: r.title,
          messageCount: r.message_count || 0,
          updatedAt: r.updated_at || null,
          accountEmail: r.account_email || '',
        };
      }
    }
    return {
      source: cleanSource || 'all',
      count: rows.length,
      byExternalId,
    };
  }

  /**
   * Batch-ingests multiple conversations with idempotent skip of unchanged items
   * and a single deferred vault/core index refresh at the end.
   */
  ingestConversationBatch({ items = [], source = '', accountEmail = '', project = '', force = false } = {}) {
    const list = Array.isArray(items) ? items.slice(0, 100) : [];
    const defaultSource = source ? slugify(source) : '';
    const defaultAccount = String(accountEmail || '').trim().slice(0, 160);
    const touchedProjects = new Set();
    const touchedSources = new Set();

    let ingestedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let factsProcessed = 0;
    const errors = [];

    for (const item of list) {
      try {
        if (!item || !Array.isArray(item.messages) || item.messages.length === 0) {
          skippedCount += 1;
          continue;
        }
        const itemSource = slugify(item.source || defaultSource || 'manual');
        const extId = item.externalId ? String(item.externalId).trim() : null;
        const itemMsgCount = item.messages.filter((m) => m && typeof m.content === 'string'
          && (itemSource === 'manual' ? m.content.trim() : cleanChatMessage(m.content, m.role))).length;
        if (itemMsgCount === 0) {
          skippedCount += 1;
          continue;
        }

        if (!force && extId) {
          const existing = this.db.prepare(
            'SELECT id, message_count, updated_at FROM conversations WHERE source = ? AND external_id = ?'
          ).get(itemSource, extId);
          if (existing) {
            const existingTime = Date.parse(existing.updated_at || '') || 0;
            const incomingTime = Date.parse(item.updatedAt || '') || 0;
            if (existing.message_count >= itemMsgCount && (incomingTime === 0 || incomingTime <= existingTime + 1000)) {
              skippedCount += 1;
              continue;
            }
          }
        }

        const res = this.ingestConversation({
          source: itemSource,
          externalId: extId,
          title: item.title || '',
          project: item.project || project || '',
          messages: item.messages,
          createdAt: item.createdAt || null,
          updatedAt: item.updatedAt || null,
          tags: item.tags || [],
          accountEmail: item.accountEmail || defaultAccount,
          deferRefresh: true,
        });
        ingestedCount += 1;
        factsProcessed += res.factsProcessed || 0;
        if (res.conversation && res.conversation.project_slug && res.conversation.project_slug !== 'genel') {
          touchedProjects.add(res.conversation.project_slug);
        }
        if (itemSource !== 'manual') touchedSources.add(itemSource);
      } catch (err) {
        failedCount += 1;
        errors.push(err && err.message ? err.message : String(err));
      }
    }

    if (ingestedCount > 0) {
      for (const projSlug of touchedProjects) {
        this._refreshProjectIndexFile(projSlug);
      }
      this.refreshCoreBrainFiles();
      this._resolveAllLinkTargets();
    }

    const sourcesToUpdate = touchedSources.size > 0 ? Array.from(touchedSources) : (defaultSource && defaultSource !== 'manual' ? [defaultSource] : []);
    for (const src of sourcesToUpdate) {
      this.reportSyncSource({
        source: src,
        accountEmail: defaultAccount,
        status: failedCount > 0 && ingestedCount === 0 ? 'error' : 'synced',
        lastBatchCount: ingestedCount,
        lastError: errors[0] || '',
        markSynced: true,
      });
    }

    if (ingestedCount > 0) {
      this.events.emit('change', {
        type: 'conversation-batch',
        source: defaultSource || sourcesToUpdate[0] || 'all',
        ingestedCount,
        skippedCount,
        factsProcessed,
        at: new Date().toISOString(),
      });
    }

    const totalForSource = defaultSource
      ? this.db.prepare('SELECT COUNT(*) AS cnt FROM conversations WHERE source = ?').get(defaultSource).cnt
      : this.db.prepare('SELECT COUNT(*) AS cnt FROM conversations').get().cnt;

    return {
      ok: true,
      ingestedCount,
      skippedCount,
      failedCount,
      factsProcessed,
      totalForSource,
      errors: errors.slice(0, 5),
    };
  }

  /**
   * Records live sync state for ChatGPT, Claude, or Gemini from the browser extension.
   */
  reportSyncSource({ source, accountEmail = '', status = 'idle', lastBatchCount = 0, lastError = '', markSynced = false } = {}) {
    const cleanSource = ['chatgpt', 'claude', 'gemini'].includes(slugify(source)) ? slugify(source) : null;
    if (!cleanSource) return null;

    const now = new Date().toISOString();
    const cleanEmail = String(accountEmail || '').trim().slice(0, 160);
    const totalSynced = this.db.prepare('SELECT COUNT(*) AS cnt FROM conversations WHERE source = ?').get(cleanSource).cnt;
    const existing = this.db.prepare('SELECT * FROM sync_sources WHERE source = ?').get(cleanSource);
    const finalEmail = cleanEmail || (existing && existing.account_email) || '';
    const finalLastSync = markSynced ? now : ((existing && existing.last_sync_at) || null);
    const finalBatch = Number.isFinite(Number(lastBatchCount)) ? Number(lastBatchCount) : ((existing && existing.last_batch_count) || 0);

    this.db.prepare(`
      INSERT INTO sync_sources (source, account_email, status, total_synced, last_sync_at, last_batch_count, last_error, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET
        account_email = excluded.account_email,
        status = excluded.status,
        total_synced = excluded.total_synced,
        last_sync_at = excluded.last_sync_at,
        last_batch_count = excluded.last_batch_count,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `).run(
      cleanSource,
      finalEmail,
      String(status || 'idle').slice(0, 40),
      totalSynced,
      finalLastSync,
      finalBatch,
      String(lastError || '').slice(0, 240),
      now
    );

    return this.db.prepare('SELECT * FROM sync_sources WHERE source = ?').get(cleanSource);
  }

  /**
   * Lists sync status and conversation counts for ChatGPT, Claude, and Gemini.
   */
  listSyncSources() {
    const known = ['chatgpt', 'claude', 'gemini'];
    const rows = this.db.prepare('SELECT * FROM sync_sources').all();
    const bySource = new Map(rows.map((r) => [r.source, r]));

    return known.map((src) => {
      const row = bySource.get(src);
      const liveStats = this.db.prepare(`
        SELECT COUNT(*) AS cnt, MAX(updated_at) AS last_conv_at,
               MAX(CASE WHEN account_email != '' THEN account_email ELSE NULL END) AS last_email
        FROM conversations WHERE source = ?
      `).get(src);
      return {
        source: src,
        label: SOURCE_LABELS[src] || src,
        accountEmail: (row && row.account_email) || liveStats.last_email || '',
        status: (row && row.status) || (liveStats.cnt > 0 ? 'synced' : 'idle'),
        totalSynced: liveStats.cnt || 0,
        lastSyncAt: (row && row.last_sync_at) || liveStats.last_conv_at || null,
        lastBatchCount: (row && row.last_batch_count) || 0,
        lastError: (row && row.last_error) || '',
        updatedAt: (row && row.updated_at) || liveStats.last_conv_at || null,
      };
    });
  }

  _appendChatToDailyNote(dateStr, source, title, noteRelPath, projectSlug) {
    const todayStr = formatLocalDate(new Date());
    if (dateStr !== todayStr) return; // Only auto-log today's live chats to today's daily note
    const dailyPath = `01-Gunluk-Notlar/${todayStr}.md`;
    const fullDaily = path.join(this.vaultDir, dailyPath);
    if (!fs.existsSync(fullDaily)) {
      this.getOrCreateDailyNote(todayStr);
    }
    const existing = fs.readFileSync(fullDaily, 'utf8');
    const todayConvs = this.db.prepare(`
      SELECT source, title, note_path, project_slug FROM conversations
      WHERE substr(updated_at, 1, 10) = ? OR substr(created_at, 1, 10) = ?
      ORDER BY updated_at DESC
    `).all(todayStr, todayStr);

    const lines = ['## Bugünkü AI Sohbetleri'];
    if (todayConvs.length === 0) {
      lines.push('- Henüz bugüne ait AI sohbeti yok.');
    } else {
      for (const c of todayConvs) {
        const ai = SOURCE_LABELS[c.source] || c.source;
        const base = c.note_path ? path.basename(c.note_path, '.md') : '';
        lines.push(`- **[${ai}]** ${base ? `[[${base}|${c.title}]]` : c.title} (\`${c.project_slug}\`)`);
      }
    }
    const updated = updateManagedSection(existing, 'DAILY_CHATS', lines.join('\n'));
    this._writeVaultFile(dailyPath, updated, { skipEmit: true });
  }

  /**
   * Moves an existing conversation to a different project and updates Markdown & index links.
   */
  moveConversationProject(convId, targetProject) {
    const conv = this.getConversation(convId);
    if (!conv) throw new Error('Sohbet bulunamadı');
    const projSlug = slugify(targetProject || 'genel') || 'genel';
    const projName = targetProject && targetProject.trim() ? targetProject.trim() : 'Genel';
    const oldSlug = conv.project_slug;

    this._ensureProjectRow(projSlug, projName);
    const now = new Date().toISOString();
    this.db.prepare('UPDATE conversations SET project_slug = ?, updated_at = ? WHERE id = ?').run(
      toSqlVal(projSlug),
      toSqlVal(now),
      toSqlVal(convId)
    );

    if (conv.note_path) {
      const fullPath = path.join(this.vaultDir, conv.note_path);
      if (fs.existsSync(fullPath)) {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const { frontmatter, body } = parseFrontmatter(raw);
        frontmatter.project = projSlug;
        frontmatter.updated = now;
        this._writeVaultFile(conv.note_path, serializeFrontmatter(frontmatter, body), { skipEmit: true });
      }
    }

    if (oldSlug && oldSlug !== 'genel') this._refreshProjectIndexFile(oldSlug);
    if (projSlug !== 'genel') this._refreshProjectIndexFile(projSlug);
    this.refreshCoreBrainFiles();
    this._resolveAllLinkTargets();
    this.events.emit('change', { type: 'conversation-moved', conversationId: convId, project: projSlug, at: now });
    return this.getConversation(convId);
  }

  /**
   * Extracts/re-extracts facts from an existing conversation on demand.
   */
  extractMemoryFromConversation(convId) {
    const conv = this.getConversation(convId);
    if (!conv) throw new Error('Sohbet bulunamadı');

    const rawText = conv.messages.map((m) => m.content).join('\n\n');
    const brainUpdates = parseBrainUpdateBlocks(rawText);
    const heuristicFacts = extractFactsFromConversation(conv.messages, conv.source);
    const results = [];

    for (const f of [...brainUpdates.facts, ...heuristicFacts]) {
      results.push(this.upsertFact({
        category: f.category,
        key: f.key,
        value: f.value,
        confidence: f.confidence,
        sourceAi: conv.source,
        sourceRef: conv.title,
        projectSlug: conv.project_slug,
      }));
    }
    for (const d of brainUpdates.decisions) {
      results.push(this.upsertFact({
        category: 'karar',
        key: `karar-${slugify(d.split(/\s+/).slice(0, 4).join(' '))}`,
        value: d,
        confidence: 0.92,
        sourceAi: conv.source,
        sourceRef: conv.title,
        projectSlug: conv.project_slug,
      }));
    }

    this.refreshCoreBrainFiles();
    if (conv.project_slug !== 'genel') this._refreshProjectIndexFile(conv.project_slug);
    this.events.emit('change', { type: 'facts', at: new Date().toISOString() });
    return { extractedCount: results.length, facts: results.map((r) => r.fact) };
  }

  listConversations({ source, project, search, limit = 100 } = {}) {
    let sql = 'SELECT * FROM conversations WHERE 1=1';
    const params = [];
    if (source && source !== 'all') {
      sql += ' AND source = ?';
      params.push(slugify(source));
    }
    if (project && project !== 'all') {
      sql += ' AND project_slug = ?';
      params.push(slugify(project));
    }
    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      sql += ' AND (title LIKE ? OR summary LIKE ?)';
      params.push(q, q);
    }
    sql += ' ORDER BY updated_at DESC LIMIT ?';
    params.push(Math.max(1, Math.min(500, Number(limit) || 100)));
    return this.db.prepare(sql).all(...params);
  }

  /**
   * One-time repair for chats captured before button texts and layout code were
   * filtered out: rewrites the stored ChatGPT/Gemini/Claude conversations that
   * still contain them. Runs once per vault and filter version (marker file in data/).
   * @returns {number} conversations rewritten
   */
  _cleanStoredUiNoiseOnce() {
    const marker = path.join(this.dataDir, 'ui-noise-clean-v2.done');
    if (fs.existsSync(marker)) return 0;
    let changed = 0;
    try {
      const rows = this.db.prepare(`
        SELECT id, source, external_id, title, project_slug, tags_json, account_email, created_at, updated_at
        FROM conversations WHERE source IN ('chatgpt', 'gemini', 'claude') AND external_id IS NOT NULL
      `).all();
      for (const row of rows) {
        const msgs = this.db.prepare('SELECT role, content, timestamp FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(row.id);
        const cleaned = msgs.map((m) => ({ role: m.role, content: cleanChatMessage(m.content, m.role), timestamp: m.timestamp }));
        if (!cleaned.some((m, i) => m.content !== String(msgs[i].content || '').trim())) continue;
        if (!cleaned.some((m) => m.content)) continue;
        const proj = row.project_slug && row.project_slug !== 'genel'
          ? this.db.prepare('SELECT name FROM projects WHERE slug = ?').get(row.project_slug)
          : null;
        this.ingestConversation({
          source: row.source,
          externalId: row.external_id,
          title: row.title,
          project: proj ? proj.name : '',
          messages: cleaned,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          tags: JSON.parse(row.tags_json || '[]'),
          accountEmail: row.account_email || '',
          deferRefresh: true,
        });
        changed += 1;
      }
      if (changed > 0) {
        this.refreshCoreBrainFiles();
        this._resolveAllLinkTargets();
      }
      fs.writeFileSync(marker, `${new Date().toISOString()} cleaned=${changed}\n`, 'utf8');
    } catch (err) {
      process.stderr.write(`UI text cleanup skipped: ${err.message}\n`);
    }
    return changed;
  }

  getConversation(convId) {
    const row = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(toSqlVal(convId));
    if (!row) return null;
    const messages = this.db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(toSqlVal(convId));
    return {
      ...row,
      tags: JSON.parse(row.tags_json || '[]'),
      messages,
    };
  }

  // ---------------------------------------------------------------------------
  // Notes CRUD, Daily Notes, Backlinks & Unlinked Mentions
  // ---------------------------------------------------------------------------

  getTree() {
    const notes = this.db.prepare('SELECT path, title, project_slug, tags_json, word_count, updated_at FROM notes ORDER BY path ASC').all();
    const tree = {};
    for (const folder of VAULT_FOLDERS) {
      if (folder !== '.obsidian') tree[folder] = [];
    }
    for (const n of notes) {
      const top = n.path.includes('/') ? n.path.split('/')[0] : 'Kök';
      if (!tree[top]) tree[top] = [];
      tree[top].push({
        path: n.path,
        title: n.title,
        projectSlug: n.project_slug,
        tags: JSON.parse(n.tags_json || '[]'),
        wordCount: n.word_count,
        updatedAt: n.updated_at,
      });
    }
    return { folders: tree, notes };
  }

  readNote(relPath) {
    const norm = normalizeRelPath(relPath);
    const full = path.join(this.vaultDir, norm);
    if (!fs.existsSync(full)) return null;
    const content = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    const row = this.db.prepare('SELECT * FROM notes WHERE path = ?').get(norm);
    return {
      path: norm,
      content,
      title: row ? row.title : path.basename(norm, '.md'),
      projectSlug: row ? row.project_slug : 'genel',
      tags: row ? JSON.parse(row.tags_json || '[]') : [],
      headings: row ? JSON.parse(row.headings_json || '[]') : [],
      tasks: row ? JSON.parse(row.tasks_json || '[]') : [],
      updatedAt: row ? row.updated_at : new Date().toISOString(),
    };
  }

  saveNote({ notePath, content, title, project, tags }) {
    let norm = notePath ? normalizeRelPath(notePath) : '';
    if (!norm) {
      const cleanTitle = (title || 'Yeni-Not').trim();
      const fileSlug = slugify(cleanTitle) || `not-${Date.now()}`;
      const projSlug = project ? slugify(project) : 'genel';
      norm = (projSlug && projSlug !== 'genel')
        ? `02-Projeler/${projSlug}/${fileSlug}.md`
        : `04-Bilgi-Bankasi/${fileSlug}.md`;
    }
    if (!norm.toLowerCase().endsWith('.md')) norm += '.md';

    let finalContent = typeof content === 'string' ? content : '';
    if (!finalContent.trim() && title) {
      finalContent = serializeFrontmatter({
        title: title.trim(),
        project: project ? slugify(project) : 'genel',
        tags: Array.isArray(tags) ? tags : [],
        created: formatLocalDate(new Date()),
        updated: new Date().toISOString(),
      }, `# ${title.trim()}\n\n`);
    }

    this._writeVaultFile(norm, finalContent);
    this._resolveAllLinkTargets();
    const saved = this.readNote(norm);
    if (saved && saved.projectSlug && saved.projectSlug !== 'genel' && !norm.endsWith('-Index.md')) {
      this._refreshProjectIndexFile(saved.projectSlug);
    }
    return saved;
  }

  /**
   * Imports a PDF, DOCX, TXT or Markdown file as a vault note with its full text.
   * The note lives in 04-Bilgi-Bankasi/Belgeler (or the project's Belgeler folder);
   * uploading the same file again is detected by its SHA-256 and changes nothing.
   * @param {{ filename: string, buffer: Buffer, project?: string }} input
   */
  importDocument({ filename, buffer, project, capturedFrom = '' }) {
    // capturedFrom: the AI site the file was attached on (set by the browser extension)
    const fromSite = ['chatgpt', 'gemini', 'claude'].includes(String(capturedFrom)) ? String(capturedFrom) : '';
    const sourceName = path.basename(String(filename || 'belge'));
    const extracted = extractDocumentText({ buffer, filename: sourceName });
    if (extracted.warnings.includes('no-text')) {
      throw new DocumentError('no-text', extracted.kind === 'pdf'
        ? 'Bu PDF\'te okunabilir metin yok (taranmış bir belge olabilir)'
        : 'Belgede metin bulunamadı');
    }

    const sha = crypto.createHash('sha256').update(buffer).digest('hex');
    const baseName = sourceName.replace(/\.[^.]+$/, '');
    const title = baseName.trim() || 'Belge';
    const projSlug = project ? slugify(project) : 'genel';
    // The file type is part of the note name, so report.pdf and report.docx stay separate notes.
    const fileSlug = `${slugify(baseName) || `belge-${Date.now()}`}-${extracted.kind}`;
    const folder = projSlug && projSlug !== 'genel' ? `02-Projeler/${projSlug}/Belgeler` : '04-Bilgi-Bankasi/Belgeler';
    const notePath = `${folder}/${fileSlug}.md`;

    const existing = this.readNote(notePath);
    if (existing) {
      const fm = parseFrontmatter(existing.content).frontmatter || {};
      if (fm.source_sha256 === sha) {
        return { duplicate: true, note: existing, kind: extracted.kind, pages: extracted.pages, chars: extracted.text.length };
      }
    }

    const kindLabel = { pdf: 'PDF', docx: 'Word', text: 'Metin', markdown: 'Markdown' }[extracted.kind] || extracted.kind;
    const meta = [`Kaynak dosya: ${sourceName}`, kindLabel];
    if (fromSite) meta.push(`${SOURCE_LABELS[fromSite] || fromSite} sohbetine eklendi`);
    if (extracted.pages) meta.push(`${extracted.pages} sayfa`);
    meta.push(`${extracted.text.length.toLocaleString('tr-TR')} karakter`);
    const content = serializeFrontmatter({
      title,
      type: 'document',
      source_file: sourceName,
      source_type: extracted.kind,
      pages: extracted.pages || undefined,
      source_sha256: sha,
      imported: new Date().toISOString(),
      project: projSlug || 'genel',
      captured_from: fromSite || undefined,
      tags: ['belge', extracted.kind, ...(fromSite ? [fromSite] : [])],
    }, `# ${title}\n\n> ${meta.join(' · ')}\n\n${extracted.text}\n`);

    const note = this.saveNote({ notePath, content, title, project: projSlug, tags: ['belge', extracted.kind, ...(fromSite ? [fromSite] : [])] });
    return { duplicate: false, note, kind: extracted.kind, pages: extracted.pages, chars: extracted.text.length };
  }

  deleteNote(relPath) {
    const norm = normalizeRelPath(relPath);
    if (!norm.toLowerCase().endsWith('.md')) throw new Error('Yalnızca .md notları silinebilir');
    const full = path.join(this.vaultDir, norm);
    if (!fs.existsSync(full)) return false;
    fs.unlinkSync(full);
    this._removeNoteFromDb(norm, { recordDeletion: true });
    this._resolveAllLinkTargets();
    this.events.emit('change', { type: 'note-deleted', path: norm, at: new Date().toISOString() });
    return true;
  }

  getOrCreateDailyNote(dateStr = null) {
    const targetDate = dateStr || formatLocalDate(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate) || Number.isNaN(Date.parse(targetDate))) {
      throw Object.assign(new Error('Tarih YYYY-AA-GG biçiminde olmalı'), { statusCode: 400 });
    }
    const relPath = `01-Gunluk-Notlar/${targetDate}.md`;
    const full = path.join(this.vaultDir, relPath);
    if (!fs.existsSync(full)) {
      const content = serializeFrontmatter({
        title: `Günlük Not - ${targetDate}`,
        type: 'daily',
        date: targetDate,
        project: 'genel',
        tags: ['günlük'],
      }, `# ${targetDate} — Günlük Çalışma & Düşünceler\n\n## Odak & Hedefler\n- [ ] \n\n## Notlar\n- \n`);
      this._writeVaultFile(relPath, content, { skipEmit: true });
    }
    return this.readNote(relPath);
  }

  getNoteMeta(relPath) {
    const norm = normalizeRelPath(relPath);
    const note = this.readNote(norm);
    if (!note) return null;

    const baseName = path.basename(norm, '.md');
    const titleLower = toTurkishLower(note.title);
    const baseLower = toTurkishLower(baseName);

    // Outgoing links
    const outgoingRows = this.db.prepare('SELECT target_name, target_path FROM links WHERE source_path = ?').all(norm);

    // Backlinks: notes pointing to this path or title/basename
    const allLinks = this.db.prepare('SELECT source_path, target_name, target_path FROM links WHERE source_path != ?').all(norm);
    const backlinkPaths = new Set();
    for (const l of allLinks) {
      const tLower = toTurkishLower(l.target_name);
      if (l.target_path === norm || tLower === titleLower || tLower === baseLower) {
        backlinkPaths.add(l.source_path);
      }
    }
    const backlinks = Array.from(backlinkPaths).map((p) => {
      const r = this.db.prepare('SELECT path, title, project_slug FROM notes WHERE path = ?').get(p);
      return r || { path: p, title: path.basename(p, '.md'), project_slug: 'genel' };
    });

    // Unlinked Mentions: other notes mentioning this note's title (>= 4 chars) without [[...]]
    const unlinkedMentions = [];
    const searchTerm = note.title.length >= 4 ? note.title : (baseName.length >= 4 ? baseName : '');
    if (searchTerm) {
      const otherNotes = this.db.prepare('SELECT path, title FROM notes WHERE path != ?').all(norm);
      const escaped = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mentionRe = new RegExp(`(?<!\\[\\[)\\b${escaped}\\b(?![^\\[]*\\]\\])`, 'i');
      for (const other of otherNotes) {
        if (backlinkPaths.has(other.path)) continue;
        const otherFull = path.join(this.vaultDir, other.path);
        if (!fs.existsSync(otherFull)) continue;
        const { body } = parseFrontmatter(fs.readFileSync(otherFull, 'utf8'));
        const m = mentionRe.exec(body);
        if (m) {
          const start = Math.max(0, m.index - 45);
          const end = Math.min(body.length, m.index + searchTerm.length + 45);
          unlinkedMentions.push({
            path: other.path,
            title: other.title,
            targetName: note.title,
            snippet: body.slice(start, end).replace(/\s+/g, ' ').trim(),
          });
        }
      }
    }

    const relatedConversations = this.listConversations({ project: note.projectSlug !== 'genel' ? note.projectSlug : 'all', limit: 8 });
    const relatedFacts = this.listFacts({ status: 'active', project: note.projectSlug !== 'genel' ? note.projectSlug : 'all' }).slice(0, 10);

    return {
      path: norm,
      title: note.title,
      projectSlug: note.projectSlug,
      headings: note.headings,
      tasks: note.tasks,
      outgoingLinks: outgoingRows,
      backlinks,
      unlinkedMentions,
      relatedConversations,
      relatedFacts,
    };
  }

  /**
   * Converts the first plain-text mention of targetTitle in sourcePath into a [[targetTitle]] wikilink.
   */
  linkUnlinkedMention(sourcePath, targetTitle) {
    const norm = normalizeRelPath(sourcePath);
    const full = path.join(this.vaultDir, norm);
    if (!fs.existsSync(full)) throw new Error('Kaynak not bulunamadı');
    const raw = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    const { frontmatter, body, hasFrontmatter } = parseFrontmatter(raw);
    const escaped = String(targetTitle || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escaped) throw new Error('Hedef başlık boş');

    const re = new RegExp(`(?<!\\[\\[)\\b(${escaped})\\b(?![^\\[]*\\]\\])`, 'i');
    if (!re.test(body)) return { linked: false, note: this.readNote(norm) };

    const updatedBody = body.replace(re, `[[${targetTitle.trim()}]]`);
    const nextRaw = hasFrontmatter ? serializeFrontmatter(frontmatter, updatedBody) : updatedBody;
    this._writeVaultFile(norm, nextRaw);
    this._resolveAllLinkTargets();
    return { linked: true, note: this.readNote(norm) };
  }

  // ---------------------------------------------------------------------------
  // Hybrid Search, Knowledge Graph & Context Pack
  // ---------------------------------------------------------------------------

  _buildFtsQuery(rawQuery) {
    const tokens = tokenize(rawQuery).filter((t) => !t.startsWith('~'));
    const fallback = (toTurkishLower(rawQuery).match(/[\p{L}\p{N}]+/gu) || []);
    const terms = (tokens.length > 0 ? tokens : fallback).slice(0, 8);
    if (terms.length === 0) return '';
    return terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
  }

  hybridSearch({ query, project = 'all', source = 'all', limit = 20 } = {}) {
    const q = String(query || '').trim();
    if (!q) return { notes: [], conversations: [], facts: [] };

    const qVec = computeTfVector(q);
    const ftsQuery = this._buildFtsQuery(q);
    const qLower = toTurkishLower(q);
    const projFilter = project && project !== 'all' ? slugify(project) : null;
    const srcFilter = source && source !== 'all' ? slugify(source) : null;

    // 1. Notes (FTS5 + TF-IDF cosine + backlink boost)
    const ftsNoteScores = new Map();
    if (ftsQuery) {
      try {
        const ftsRows = this.db.prepare(`
          SELECT path, bm25(notes_fts) AS rank FROM notes_fts
          WHERE notes_fts MATCH ? LIMIT 40
        `).all(ftsQuery);
        for (const r of ftsRows) {
          ftsNoteScores.set(r.path, 1 / (1 + Math.abs(r.rank || 1)));
        }
      } catch {
        // Ignore FTS syntax edge cases
      }
    }

    const allNotes = this.db.prepare('SELECT path, title, project_slug, tags_json, tfidf_json, updated_at FROM notes').all();
    const linkCounts = new Map();
    for (const l of this.db.prepare('SELECT target_path, COUNT(*) AS cnt FROM links WHERE target_path IS NOT NULL GROUP BY target_path').all()) {
      linkCounts.set(l.target_path, l.cnt);
    }

    const noteResults = [];
    for (const n of allNotes) {
      if (projFilter && n.project_slug !== projFilter) continue;
      let vec = {};
      try { vec = JSON.parse(n.tfidf_json || '{}'); } catch { vec = {}; }
      const cos = cosineSimilarity(qVec, vec);
      const fts = ftsNoteScores.get(n.path) || 0;
      const titleHit = toTurkishLower(n.title).includes(qLower) ? 0.35 : 0;
      const linkBoost = Math.min(0.15, (linkCounts.get(n.path) || 0) * 0.03);
      const score = fts * 0.5 + cos * 0.45 + titleHit + linkBoost;
      if (score > 0.05) {
        noteResults.push({
          type: 'note',
          path: n.path,
          title: n.title,
          projectSlug: n.project_slug,
          tags: JSON.parse(n.tags_json || '[]'),
          score: Number(score.toFixed(4)),
          updatedAt: n.updated_at,
        });
      }
    }
    noteResults.sort((a, b) => b.score - a.score);

    // 2. Conversations (messages_fts + title/summary TF-IDF)
    const ftsConvScores = new Map();
    if (ftsQuery) {
      try {
        const mRows = this.db.prepare(`
          SELECT conversation_id, bm25(messages_fts) AS rank FROM messages_fts
          WHERE messages_fts MATCH ? LIMIT 50
        `).all(ftsQuery);
        for (const r of mRows) {
          const s = 1 / (1 + Math.abs(r.rank || 1));
          ftsConvScores.set(r.conversation_id, Math.max(ftsConvScores.get(r.conversation_id) || 0, s));
        }
      } catch {
        // ignore
      }
    }

    const allConvs = this.db.prepare('SELECT * FROM conversations').all();
    const convResults = [];
    for (const c of allConvs) {
      if (projFilter && c.project_slug !== projFilter) continue;
      if (srcFilter && c.source !== srcFilter) continue;
      const vec = computeTfVector(`${c.title}\n${c.summary}`);
      const cos = cosineSimilarity(qVec, vec);
      const fts = ftsConvScores.get(c.id) || 0;
      const titleHit = toTurkishLower(c.title).includes(qLower) ? 0.35 : 0;
      const score = fts * 0.55 + cos * 0.35 + titleHit;
      if (score > 0.05) {
        convResults.push({
          type: 'conversation',
          id: c.id,
          source: c.source,
          title: c.title,
          summary: c.summary,
          projectSlug: c.project_slug,
          notePath: c.note_path,
          score: Number(score.toFixed(4)),
          updatedAt: c.updated_at,
        });
      }
    }
    convResults.sort((a, b) => b.score - a.score);

    // 3. Facts
    const activeFacts = this.listFacts({ status: 'active', project: projFilter || 'all' });
    const factResults = [];
    for (const f of activeFacts) {
      const txt = `${f.category} ${f.fact_key} ${f.fact_value}`;
      const cos = cosineSimilarity(qVec, computeTfVector(txt));
      const directHit = toTurkishLower(txt).includes(qLower) ? 0.45 : 0;
      const score = cos * 0.65 + directHit;
      if (score > 0.06) {
        factResults.push({
          ...f,
          score: Number(score.toFixed(4)),
        });
      }
    }
    factResults.sort((a, b) => b.score - a.score);

    const max = Math.max(1, Math.min(50, Number(limit) || 20));
    return {
      notes: noteResults.slice(0, max),
      conversations: convResults.slice(0, max),
      facts: factResults.slice(0, max),
    };
  }

  getGraphData({ project = 'all', includeChats = true } = {}) {
    const projFilter = project && project !== 'all' ? slugify(project) : null;
    const notes = this.db.prepare('SELECT path, title, project_slug, tags_json, word_count FROM notes').all();
    const convs = this.db.prepare('SELECT id, source, title, project_slug, note_path FROM conversations').all();
    const convByNotePath = new Map(convs.filter((c) => c.note_path).map((c) => [c.note_path, c]));

    const nodes = [];
    const nodeIds = new Set();

    for (const n of notes) {
      if (projFilter && n.project_slug !== projFilter && !n.path.startsWith('00-Merkez-Beyin/')) continue;
      const conv = convByNotePath.get(n.path);
      if (conv && !includeChats) continue;

      let kind = 'note';
      if (n.path.startsWith('00-Merkez-Beyin/')) kind = 'core';
      else if (n.path.endsWith('-Index.md')) kind = 'project';
      else if (conv) kind = `chat-${conv.source}`;
      else if (n.path.startsWith('01-Gunluk-Notlar/')) kind = 'daily';

      nodes.push({
        id: n.path,
        label: n.title,
        kind,
        source: conv ? conv.source : null,
        projectSlug: n.project_slug,
        wordCount: n.word_count,
        tags: JSON.parse(n.tags_json || '[]'),
      });
      nodeIds.add(n.path);
    }

    const linkRows = this.db.prepare('SELECT source_path, target_path FROM links WHERE target_path IS NOT NULL').all();
    const edges = [];
    const seenEdges = new Set();
    for (const l of linkRows) {
      if (!nodeIds.has(l.source_path) || !nodeIds.has(l.target_path)) continue;
      if (l.source_path === l.target_path) continue;
      const key = `${l.source_path}->${l.target_path}`;
      if (!seenEdges.has(key)) {
        seenEdges.add(key);
        edges.push({ source: l.source_path, target: l.target_path });
      }
    }

    return { nodes, edges };
  }

  /**
   * Checks whether a memory text likely contains credentials or private tokens
   * that should never be auto-appended into external AI chat prompts.
   * @param {string} text
   * @returns {boolean}
   */
  _isSensitiveMemoryText(text) {
    const s = String(text || '');
    return /\b(password|parola|şifre|sifre|api[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|sync[_-]?token)\b/i.test(s)
      || /\b(ghp_[a-zA-Z0-9]{20,}|sk-[a-zA-Z0-9]{16,}|ob_sync_[a-zA-Z0-9]{10,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/.test(s);
  }

  /**
   * Extracts a concise excerpt around the lines best matching prompt keywords.
   * @param {string} rawMarkdown
   * @param {string[]} keywords
   * @param {number} maxLen
   * @returns {string}
   */
  _extractMatchingSnippet(rawMarkdown, keywords, maxLen = 240) {
    const parsed = parseFrontmatter(rawMarkdown || '');
    const body = String(parsed.body || rawMarkdown || '')
      .replace(/<brain_update>[\s\S]*?<\/brain_update>/gi, '')
      .trim();
    if (!body) return '';

    const lines = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim())
      .filter((l) => l && !l.startsWith('---') && !l.startsWith('<!--'));

    let bestIdx = 0;
    let bestHits = -1;
    for (let i = 0; i < lines.length; i++) {
      const lower = toTurkishLower(lines[i]);
      let hits = 0;
      for (const kw of keywords) {
        if (lower.includes(kw)) hits += 1;
      }
      if (hits > bestHits) {
        bestHits = hits;
        bestIdx = i;
      }
    }

    const slice = lines.slice(bestIdx, bestIdx + 3).join(' · ');
    return slice.length > maxLen ? `${slice.slice(0, maxLen - 1).trim()}…` : slice;
  }

  /**
   * Strips Gemini/ChatGPT/Claude web UI chrome boilerplate from stored chat messages
   * so search and prompt recall deliver clean, signal-rich content.
   * @param {string} text
   * @returns {string}
   */
  _cleanAiUiNoise(text) {
    let s = String(text || '')
      .replace(/<brain_update>[\s\S]*?<\/brain_update>/gi, '')
      .replace(/\r\n/g, '\n')
      .trim();
    // Strip Gemini UI prefixes ("Şunu dediniz:", "Kodu göster", "Gemini şunu dedi:")
    s = s
      .replace(/^(?:Kodu göster\s*\n+)+/i, '')
      .replace(/^(?:Gemini şunu dedi:\s*\n*)+/i, '')
      .replace(/^(?:You said:\s*\n*)+/i, '')
      .replace(/^(?:Şunu dediniz:\s*)+/i, '')
      .trim();
    // Gemini user-query often repeats the user prompt twice separated by blank line
    const dupBlocks = s.split(/\n{2,}/);
    if (dupBlocks.length === 2 && dupBlocks[0].trim().length >= 12) {
      const a = dupBlocks[0].replace(/…$/, '').trim();
      const b = dupBlocks[1].trim();
      if (b.startsWith(a.slice(0, Math.min(40, a.length)))) {
        s = b;
      }
    }
    return s;
  }

  /**
   * Builds a clean, complete multi-turn transcript of a recalled conversation within maxChars.
   * Includes ALL messages in full when they fit within maxChars (no arbitrary per-turn chopping).
   * Only if a giant conversation exceeds maxChars does it keep the opening prompt + latest full turns.
   */
  _formatConversationForRecall(conv, maxChars = 55000) {
    const msgs = Array.isArray(conv && conv.messages) ? conv.messages : [];
    const cleaned = msgs
      .map((m) => ({
        role: m.role === 'user' ? 'Kullanıcı' : (SOURCE_LABELS[conv.source] || 'AI'),
        text: this._cleanAiUiNoise(m.content || ''),
      }))
      .filter((m) => m.text && !this._isSensitiveMemoryText(m.text));

    if (cleaned.length === 0) {
      return this._cleanAiUiNoise(conv.summary || '').slice(0, maxChars);
    }

    // Fast path: full chronological transcript without ANY truncation when it fits inside budget
    const fullEntries = cleaned.map((t, i) => `  [${i + 1}. ${t.role}]:\n${t.text}`);
    const fullJoined = fullEntries.join('\n\n');
    if (fullJoined.length <= maxChars) {
      return fullJoined;
    }

    // Large conversation fallback: always keep turn 0 (opening request) + as many latest complete turns as fit
    const selectedIndices = new Set([0]);
    let used = fullEntries[0].length + 2;
    for (let i = fullEntries.length - 1; i >= 1; i--) {
      if (used + fullEntries[i].length + 2 <= maxChars) {
        selectedIndices.add(i);
        used += fullEntries[i].length + 2;
      } else if (selectedIndices.size === 1) {
        // Ensure at least the latest turn is included even if single turn > budget
        selectedIndices.add(i);
        break;
      } else {
        break;
      }
    }

    const ordered = Array.from(selectedIndices).sort((a, b) => a - b);
    const out = [];
    let curLen = 0;
    for (let k = 0; k < ordered.length; k++) {
      const idx = ordered[k];
      if (k > 0 && idx > ordered[k - 1] + 1) {
        out.push(`  [... aradaki ${idx - ordered[k - 1] - 1} mesaj sığmadığı için atlandı ...]`);
      }
      const remaining = maxChars - curLen;
      if (remaining < 120) break;
      const piece = fullEntries[idx].length > remaining
        ? `${fullEntries[idx].slice(0, remaining - 1).trim()}…`
        : fullEntries[idx];
      out.push(piece);
      curLen += piece.length + 2;
    }
    return out.join('\n\n');
  }

  /**
   * Matches an outgoing user prompt against local memory (facts, projects, notes,
   * past conversations, and code decisions) and builds a compact or rich recall block
   * ONLY when genuinely relevant records exist in memory.
   */
  matchPromptMemory({ prompt = '', project = 'all', maxChars = 60000 } = {}) {
    const startedAt = Date.now();
    const rawPrompt = String(prompt || '').trim();

    if (rawPrompt.length < 6) {
      return { matched: false, matchCount: 0, items: [], appendixText: '', elapsedMs: Date.now() - startedAt };
    }
    if (
      rawPrompt.includes('[OmniBase Hafıza Bağlamı') ||
      rawPrompt.includes('### OMNIBASE BAĞLAM PAKETİ')
    ) {
      return { matched: false, alreadyEnriched: true, matchCount: 0, items: [], appendixText: '', elapsedMs: Date.now() - startedAt };
    }

    const lowerPrompt = toTurkishLower(rawPrompt);

    // 1. Full chats are added only when the user asks to bring one back
    const { isRecall: isRecallIntent, source: requestedSource } = detectRecall(rawPrompt);

    const reqBudget = Number(maxChars);
    const budget = isRecallIntent
      ? Math.max(4000, Math.min(80000, Number.isFinite(reqBudget) && reqBudget > 0 ? reqBudget : 60000))
      : Math.max(600, Math.min(8000, Number.isFinite(reqBudget) && reqBudget > 0 ? Math.min(reqBudget, 4000) : 3200));

    // 2. What the prompt is about; "main'e gönder" is about nothing we could look up
    const uniqueWords = topicWords(rawPrompt);
    if (uniqueWords.length === 0) {
      return { matched: false, matchCount: 0, items: [], appendixText: '', elapsedMs: Date.now() - startedAt };
    }
    const countWordHits = (text) => countHits(uniqueWords, text);

    const topicQuery = uniqueWords.join(' ');
    const qVec = computeTfVector(topicQuery || rawPrompt);
    const projFilter = project && project !== 'all' ? slugify(project) : 'all';
    const candidates = [];

    // 1. Registered projects explicitly referenced in prompt
    const allProjects = this.listProjects();
    for (const p of allProjects) {
      if (p.slug === 'genel') continue;
      const pNameLower = toTurkishLower(p.name);
      const pSlugLower = toTurkishLower(p.slug);
      const nameWords = topicWords(p.name);
      if (nameWords.length === 0) continue; // a project called just "Proje" is named in almost every prompt
      const directNameHit = (pNameLower.length >= 4 && lowerPrompt.includes(pNameLower))
        || (pSlugLower.length >= 4 && lowerPrompt.includes(pSlugLower));
      const kwHits = countHits(topicWords((Array.isArray(p.keywords) ? p.keywords : []).join(' ')), rawPrompt).exact;
      if (directNameHit || kwHits >= 2) {
        const desc = String(p.description || '').trim();
        if (desc && !this._isSensitiveMemoryText(desc)) {
          candidates.push({
            kind: 'project',
            label: `Proje · ${p.name}`,
            text: desc.slice(0, 220),
            score: directNameHit ? 0.9 : 0.6,
          });
        }
      }
    }

    // 2. Active user_facts
    const activeFacts = this.listFacts({ status: 'active', project: projFilter });
    for (const f of activeFacts) {
      const combined = `${f.fact_key} ${f.fact_value}`;
      if (this._isSensitiveMemoryText(combined)) continue;
      if (!isRelevant(uniqueWords, String(f.fact_key || '').replace(/-/g, ' '), f.fact_value)) continue;
      const hits = countWordHits(combined);
      const cos = cosineSimilarity(qVec, computeTfVector(combined));
      const keyHit = f.fact_key && f.fact_key.length >= 4 && lowerPrompt.includes(toTurkishLower(f.fact_key).replace(/-/g, ' '));
      const sourceBoost = (requestedSource !== 'all' && f.source_ai === requestedSource) ? 0.25 : 0;
      const score = cos * 0.5 + Math.min(0.45, hits.exact * 0.22 + hits.stem * 0.14) + (keyHit ? 0.35 : 0) + sourceBoost;
      if (score >= 0.24 || hits.exact >= 2 || keyHit) {
        const catLabel = CATEGORY_LABELS[f.category] || f.category || 'Hafıza';
        candidates.push({
          kind: 'fact',
          label: `Hafıza · ${catLabel}`,
          text: String(f.fact_value || '').trim().slice(0, 260),
          score: Number(score.toFixed(4)),
        });
      }
    }

    // 3. Conversations — Direct title + content + platform-aware scoring (no duplicate flooding!)
    const ftsConvScores = new Map();
    const ftsQuery = this._buildFtsQuery(topicQuery || rawPrompt);
    if (ftsQuery) {
      try {
        const mRows = this.db.prepare(`
          SELECT conversation_id, bm25(messages_fts) AS rank FROM messages_fts
          WHERE messages_fts MATCH ? LIMIT 80
        `).all(ftsQuery);
        for (const r of mRows) {
          const s = 1 / (1 + Math.abs(r.rank || 1));
          ftsConvScores.set(r.conversation_id, Math.max(ftsConvScores.get(r.conversation_id) || 0, s));
        }
      } catch {
        // ignore FTS syntax edge cases
      }
    }

    const allConvs = requestedSource !== 'all'
      ? this.db.prepare('SELECT * FROM conversations WHERE source = ? ORDER BY updated_at DESC').all(requestedSource)
      : this.db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC').all();
    const convPool = allConvs.length > 0
      ? allConvs
      : this.db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC').all();

    const scoredConvs = [];
    const seenConvKeys = new Set();
    for (const c of convPool) {
      if (projFilter !== 'all' && c.project_slug !== projFilter) continue;
      const dedupeKey = c.external_id ? `${c.source}:${c.external_id}` : c.id;
      if (seenConvKeys.has(dedupeKey)) continue;
      seenConvKeys.add(dedupeKey);

      const cleanTitle = String(c.title || '').replace(/\s*[-|]\s*(Google Gemini|ChatGPT|Claude).*$/i, '').trim();
      const titleHits = countWordHits(cleanTitle);
      const summaryHits = countWordHits(this._cleanAiUiNoise(c.summary || ''));
      const titleCoverage = uniqueWords.length > 0 ? titleHits.total / uniqueWords.length : 0;
      const fts = ftsConvScores.get(c.id) || 0;
      const cos = cosineSimilarity(qVec, computeTfVector(`${cleanTitle}\n${c.summary || ''}`));

      // Require real topic relevance BEFORE adding platform/length boosts (prevents unrelated chats leaking in)
      const topicScore =
        titleCoverage * 0.95 +
        Math.min(0.45, titleHits.exact * 0.18 + titleHits.stem * 0.1) +
        fts * 0.45 +
        cos * 0.3 +
        Math.min(0.25, summaryHits.total * 0.08);

      if (topicScore < 0.28) continue;
      if (!isRecallIntent && !isRelevant(uniqueWords, cleanTitle, this._cleanAiUiNoise(c.summary || ''))) {
        // The title says nothing, but one message may still be exactly about this
        if (!fts || uniqueWords.length < 2) continue;
        const inOneMessage = this.db.prepare('SELECT content FROM messages WHERE conversation_id = ?').all(c.id)
          .some((m) => countWordHits(m.content).distinct >= Math.max(2, Math.ceil(uniqueWords.length * 0.6)));
        if (!inOneMessage) continue;
      }

      const sourceMatchBoost = (requestedSource !== 'all' && c.source === requestedSource) ? 0.45 : 0;
      const richContentBoost = (c.message_count || 0) >= 4 ? 0.12 : 0;
      const score = topicScore + sourceMatchBoost + richContentBoost;

      scoredConvs.push({ conv: c, cleanTitle, titleCoverage, topicScore, score });
    }
    scoredConvs.sort((a, b) => b.score - a.score);

    // If top conversation is a direct title match, do not drag weak unrelated 2nd conversations along
    const topConv = scoredConvs[0];
    const selectedConvs = topConv
      ? scoredConvs.filter((entry, idx) => {
          if (idx === 0) return true;
          if (idx >= (isRecallIntent ? 2 : 3)) return false;
          if (topConv.titleCoverage >= 0.65 && entry.titleCoverage < 0.5 && entry.topicScore < topConv.topicScore * 0.7) {
            return false;
          }
          return true;
        })
      : [];

    for (const entry of selectedConvs) {
      const fullConv = this.getConversation(entry.conv.id);
      if (!fullConv || !Array.isArray(fullConv.messages) || fullConv.messages.length === 0) continue;

      const srcLabel = SOURCE_LABELS[fullConv.source] || fullConv.source;
      const dateStr = String(fullConv.updated_at || fullConv.created_at || '').slice(0, 10);

      if (isRecallIntent) {
        const recallCap = entry === scoredConvs[0]
          ? Math.floor(budget * 0.88)
          : Math.min(8000, Math.floor(budget * 0.25));
        const transcript = this._formatConversationForRecall(fullConv, recallCap);
        if (!transcript) continue;
        candidates.push({
          kind: 'conversation',
          isFullRecall: true,
          label: `Geçmiş Sohbet · ${srcLabel} · ${entry.cleanTitle} (${dateStr}, ${fullConv.messages.length} mesaj — TAM İÇERİK)`,
          text: `\n${transcript}`,
          score: Number((entry.score + 0.5).toFixed(4)),
        });
      } else {
        let bestMsg = '';
        let bestMsgHits = 0;
        for (const m of fullConv.messages) {
          const cleanM = this._cleanAiUiNoise(m.content || '');
          if (!cleanM || this._isSensitiveMemoryText(cleanM)) continue;
          const h = countWordHits(cleanM);
          if (h.total > bestMsgHits) {
            bestMsgHits = h.total;
            bestMsg = cleanM;
          }
        }
        const snippet = this._extractMatchingSnippet(bestMsg || this._cleanAiUiNoise(fullConv.summary || ''), uniqueWords, 700);
        if (!snippet || this._isSensitiveMemoryText(snippet)) continue;
        candidates.push({
          kind: 'conversation',
          label: `Geçmiş Sohbet · ${srcLabel} · ${entry.cleanTitle.slice(0, 56)}`,
          text: snippet,
          score: Number(entry.score.toFixed(4)),
        });
      }
    }

    // 4. Vault notes via hybridSearch
    const searchHits = this.hybridSearch({ query: topicQuery || rawPrompt, project: projFilter, limit: 6 });
    for (const n of (searchHits.notes || []).slice(0, 4)) {
      // Generated files repeat the titles of everything else, so they would match almost any topic
      if (/^(00-Merkez-Beyin|03-Sohbet-Arsivi|05-Sablonlar)\/|-Index\.md$/.test(n.path)) continue;
      const noteObj = this.readNote(n.path);
      if (!noteObj || !noteObj.content) continue;
      if (this._isSensitiveMemoryText(noteObj.content)) continue;
      if (!isRelevant(uniqueWords, n.title, noteObj.content.slice(0, 4000))) continue;
      const hits = countWordHits(`${n.title}\n${noteObj.content.slice(0, 4000)}`);
      const titleCov = uniqueWords.length > 0 ? countWordHits(n.title).total / uniqueWords.length : 0;
      const snippet = (isRecallIntent || titleCov >= 0.5)
        ? String(parseFrontmatter(noteObj.content).body || noteObj.content).trim().slice(0, 12000)
        : this._extractMatchingSnippet(noteObj.content, uniqueWords, 550);
      if (!snippet) continue;
      candidates.push({
        kind: 'note',
        label: `Not · ${n.title}`,
        text: snippet,
        score: Number((n.score + hits.exact * 0.08).toFixed(4)),
      });
    }

    // 5. Active Code Decisions
    const decisions = this.db.prepare("SELECT project_slug, kind, title, rationale FROM code_decisions WHERE status = 'active'").all();
    for (const d of decisions) {
      const combined = `${d.title} ${d.rationale || ''}`;
      if (this._isSensitiveMemoryText(combined)) continue;
      if (!isRelevant(uniqueWords, d.title, d.rationale)) continue;
      const hits = countWordHits(combined);
      const cos = cosineSimilarity(qVec, computeTfVector(combined));
      const score = cos * 0.55 + Math.min(0.45, hits.exact * 0.24 + hits.stem * 0.12);
      if (score >= 0.26 || hits.exact >= 2) {
        candidates.push({
          kind: 'decision',
          label: `Mimari Karar · ${d.project_slug}`,
          text: `${d.title}${d.rationale ? ` — ${d.rationale}` : ''}`.slice(0, 240),
          score: Number(score.toFixed(4)),
        });
      }
    }

    if (candidates.length === 0) {
      return { matched: false, matchCount: 0, items: [], appendixText: '', elapsedMs: Date.now() - startedAt };
    }

    candidates.sort((a, b) => b.score - a.score);
    const kindLimits = { project: 2, fact: 4, note: 2, conversation: 2, decision: 2 };
    const kindCounts = { project: 0, fact: 0, note: 0, conversation: 0, decision: 0 };
    const seenTexts = new Set();
    const selected = [];

    const header = isRecallIntent
      ? '[OmniBase Hafıza Bağlamı — Aşağıdaki kayıtlar kullanıcının OmniBase yerel hafızasından otomatik getirilmiştir. Kullanıcının isteğini doğrudan bu içeriklere dayanarak yanıtla.]'
      : '[OmniBase Hafıza Bağlamı — İlgili Kayıtlı Detaylar]';
    const lines = [header];
    let usedChars = header.length;

    for (const cand of candidates) {
      if (selected.length >= 6) break;
      if ((kindCounts[cand.kind] || 0) >= (kindLimits[cand.kind] || 2)) continue;
      const normKey = toTurkishLower(cand.label + '::' + cand.text).slice(0, 110);
      if (seenTexts.has(normKey)) continue;

      const line = `- [${cand.label}] ${cand.text}`;
      if (usedChars + line.length + 1 > budget) {
        if (selected.length > 0) break;
        const trimmed = line.slice(0, Math.max(200, budget - usedChars - 2)) + '…';
        lines.push(trimmed);
        usedChars += trimmed.length + 1;
        seenTexts.add(normKey);
        kindCounts[cand.kind] = (kindCounts[cand.kind] || 0) + 1;
        selected.push(cand);
        break;
      }

      lines.push(line);
      usedChars += line.length + 1;
      seenTexts.add(normKey);
      kindCounts[cand.kind] = (kindCounts[cand.kind] || 0) + 1;
      selected.push(cand);
    }

    if (selected.length === 0) {
      return { matched: false, matchCount: 0, items: [], appendixText: '', elapsedMs: Date.now() - startedAt };
    }

    return {
      matched: true,
      requestedSource,
      isRecallIntent,
      matchCount: selected.length,
      items: selected,
      appendixText: lines.join('\n'),
      elapsedMs: Date.now() - startedAt,
    };
  }

  /**
   * Builds a compact Turkish Context Pack ready to inject into ChatGPT Free, Gemini Pro, or Claude Pro,
   * including autonomous <brain_update> self-update instructions.
   */
  buildContextPack({ project = 'all', query = '', maxChars = 6000, includeProtocol = true } = {}) {
    const projSlug = project && project !== 'all' ? slugify(project) : 'all';
    const activeFacts = this.listFacts({ status: 'active' });
    const projects = this.listProjects();
    const recentConvs = this.listConversations({
      project: projSlug,
      limit: 6,
    });

    const parts = [];
    parts.push('### OMNIBASE BAĞLAM PAKETİ (Lokal Hafıza)');
    parts.push(`Tarih: ${formatLocalDate(new Date())} | Odak Proje: ${projSlug === 'all' ? 'Tüm Projeler' : projSlug}`);
    parts.push('');

    // Core User Facts
    parts.push('#### 1. Kullanıcı Hakkında Kalıcı Bilgiler');
    const prioritizedFacts = activeFacts
      .filter((f) => projSlug === 'all' || f.project_slug === projSlug || f.project_slug === 'genel' || f.project_slug === 'ortak-beyin-sistemi')
      .slice(0, 18);
    if (prioritizedFacts.length === 0) {
      parts.push('- Henüz kayıtlı profil bilgisi yok.');
    } else {
      for (const f of prioritizedFacts) {
        parts.push(`- [${f.category}/${f.fact_key}] ${f.fact_value}`);
      }
    }
    parts.push('');

    // Active Projects
    parts.push('#### 2. Aktif Projeler');
    for (const p of projects.slice(0, 8)) {
      parts.push(`- **${p.name}** (\`${p.slug}\`): ${p.description || `${p.noteCount} not, ${p.conversationCount} sohbet`}`);
    }
    parts.push('');

    // Recent Conversations
    if (recentConvs.length > 0) {
      parts.push('#### 3. İlgili Son AI Sohbetleri');
      for (const c of recentConvs) {
        const ai = SOURCE_LABELS[c.source] || c.source;
        parts.push(`- [${ai} · ${c.project_slug}] **${c.title}**: ${(c.summary || '').slice(0, 160)}`);
      }
      parts.push('');
    }

    // Topic-specific search hits if query given
    if (query && query.trim()) {
      const hits = this.hybridSearch({ query, project: projSlug, limit: 5 });
      if (hits.notes.length > 0) {
        parts.push(`#### 4. "${query.trim()}" Konusuyla İlgili Vault Notları`);
        for (const hit of hits.notes.slice(0, 4)) {
          const noteObj = this.readNote(hit.path);
          const snippet = noteObj ? parseFrontmatter(noteObj.content).body.replace(/\s+/g, ' ').slice(0, 260) : '';
          parts.push(`- **${hit.title}** (\`${hit.path}\`): ${snippet}`);
        }
        parts.push('');
      }
    }

    if (includeProtocol) {
      parts.push('#### Hafıza Senkronizasyon Kuralı (Otomatik Güncelleme)');
      parts.push('Bu sohbette kullanıcı hakkında yeni bir tercih, araç, kısıt, hedef veya proje kararı öğrenirsen yanıtının EN SONUNA şu JSON bloğunu ekle (öğrenilecek yeni bir şey yoksa ekleme):');
      parts.push('<brain_update>');
      parts.push(`{"project":"${projSlug === 'all' ? 'genel' : projSlug}","summary":"Tek cümlelik özet","facts":[{"category":"tercih|teknoloji|kisit|hedef|kimlik|karar","key":"kisa-anahtar","value":"Öğrenilen net bilgi"}],"decisions":[],"tasks":[]}`);
      parts.push('</brain_update>');
    }

    let text = parts.join('\n');
    if (text.length > maxChars) {
      text = text.slice(0, Math.max(400, maxChars - 40)) + '\n... [Bağlam sınırı nedeniyle kısaltıldı]';
    }
    return text;
  }

  // ---------------------------------------------------------------------------
  // Code Projects Memory (Claude Code & Antigravity Token-Budgeted Engine)
  // ---------------------------------------------------------------------------

  _normalizeFsPath(p) {
    return path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
  }

  _hydrateCodeProjectRow(row) {
    if (!row) return null;
    const slug = row.slug;
    const decisionsCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM code_decisions WHERE project_slug = ? AND status = 'active'").get(slug).cnt;
    const checkpointsCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM code_checkpoints WHERE project_slug = ?').get(slug).cnt;
    const openQuestionsCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM code_questions WHERE project_slug = ? AND status = 'open'").get(slug).cnt;
    const answeredQuestionsCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM code_questions WHERE project_slug = ? AND status != 'open'").get(slug).cnt;

    const rawTokens = Number(row.raw_tokens_estimate || 0);
    const budget = Number(row.token_budget || 600);
    const tokenTelemetry = this.getCodeTokenTelemetry(slug);

    return {
      slug: row.slug,
      name: row.name,
      rootPath: row.root_path,
      description: row.description || '',
      stack: JSON.parse(row.stack_json || '[]'),
      activeFocus: row.active_focus || '',
      tokenBudget: budget,
      preferredTools: JSON.parse(row.preferred_tools_json || '["claude-code","antigravity"]'),
      fileCount: Number(row.file_count || 0),
      symbolCount: Number(row.symbol_count || 0),
      rawTokensEstimate: rawTokens,
      savedPctEstimate: tokenTelemetry.measuredSavedPct,
      tokenTelemetry,
      lastIndexedAt: row.last_indexed_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      decisionsCount,
      checkpointsCount,
      openQuestionsCount,
      answeredQuestionsCount,
    };
  }

  listCodeProjects() {
    const rows = this.db.prepare('SELECT * FROM code_projects ORDER BY updated_at DESC').all();
    return rows.map((r) => this._hydrateCodeProjectRow(r));
  }

  resolveCodeProject(slugOrCwd) {
    const input = String(slugOrCwd || '').trim();
    if (!input) return null;

    // 1. Direct slug match
    const bySlug = this.db.prepare('SELECT * FROM code_projects WHERE slug = ?').get(slugify(input));
    if (bySlug) return this._hydrateCodeProjectRow(bySlug);

    // 2. Exact or parent directory match against root_path (so Claude Code cwd inside src/ auto-matches!)
    const normInput = this._normalizeFsPath(input);
    const rows = this.db.prepare('SELECT * FROM code_projects').all();
    let best = null;
    let bestLen = -1;
    for (const r of rows) {
      const normRoot = this._normalizeFsPath(r.root_path);
      if (normInput === normRoot || normInput.startsWith(normRoot + path.sep) || normInput.startsWith(`${normRoot}/`)) {
        if (normRoot.length > bestLen) {
          best = r;
          bestLen = normRoot.length;
        }
      }
    }
    return best ? this._hydrateCodeProjectRow(best) : null;
  }

  registerCodeProject({ name, rootPath, description = '', activeFocus = '', tokenBudget = 600, preferredTools = ['claude-code', 'antigravity'] } = {}) {
    const resolvedRoot = path.resolve(String(rootPath || '').trim());
    if (!resolvedRoot || !fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      throw new Error(`Geçerli bir yerel klasör yolu girin: ${rootPath || '(boş)'}`);
    }

    const cleanName = String(name || '').trim() || path.basename(resolvedRoot);
    const slug = slugify(cleanName);
    const budget = Math.max(250, Math.min(2400, Number(tokenBudget) || 600));
    const tools = Array.isArray(preferredTools) && preferredTools.length > 0 ? preferredTools : ['claude-code', 'antigravity'];
    const now = new Date().toISOString();

    this._ensureProjectRow(slug, cleanName, description || `Yerel kod projesi: ${resolvedRoot}`, [slug, 'kod', ...tools]);

    const existing = this.db.prepare('SELECT slug FROM code_projects WHERE slug = ?').get(slug);
    if (existing) {
      this.db.prepare(`
        UPDATE code_projects
        SET name = ?, root_path = ?, description = ?, active_focus = ?, token_budget = ?, preferred_tools_json = ?, updated_at = ?
        WHERE slug = ?
      `).run(
        toSqlVal(cleanName),
        toSqlVal(resolvedRoot),
        toSqlVal(description),
        toSqlVal(activeFocus),
        toSqlVal(budget),
        toSqlVal(JSON.stringify(tools)),
        toSqlVal(now),
        toSqlVal(slug)
      );
    } else {
      this.db.prepare(`
        INSERT INTO code_projects (slug, name, root_path, description, active_focus, token_budget, preferred_tools_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        toSqlVal(slug),
        toSqlVal(cleanName),
        toSqlVal(resolvedRoot),
        toSqlVal(description),
        toSqlVal(activeFocus),
        toSqlVal(budget),
        toSqlVal(JSON.stringify(tools)),
        toSqlVal(now),
        toSqlVal(now)
      );
    }

    const indexStats = this.indexCodeProject(slug);
    const hydrated = this.resolveCodeProject(slug);
    if (this.watcherRunning && hydrated) {
      this._watchCodeProject(hydrated);
    }
    return {
      project: hydrated,
      indexStats,
    };
  }

  updateCodeProject(slug, { name, description, activeFocus, tokenBudget, preferredTools } = {}) {
    const cleanSlug = slugify(slug);
    const row = this.db.prepare('SELECT * FROM code_projects WHERE slug = ?').get(cleanSlug);
    if (!row) throw new Error(`Kod projesi bulunamadı: ${slug}`);

    const nextName = name !== undefined ? String(name).trim() || row.name : row.name;
    const nextDesc = description !== undefined ? String(description).trim() : row.description;
    const nextFocus = activeFocus !== undefined ? String(activeFocus).trim() : row.active_focus;
    const nextBudget = tokenBudget !== undefined ? Math.max(250, Math.min(2400, Number(tokenBudget) || 600)) : row.token_budget;
    const nextTools = Array.isArray(preferredTools) ? JSON.stringify(preferredTools) : row.preferred_tools_json;
    const now = new Date().toISOString();

    this.db.prepare(`
      UPDATE code_projects
      SET name = ?, description = ?, active_focus = ?, token_budget = ?, preferred_tools_json = ?, updated_at = ?
      WHERE slug = ?
    `).run(
      toSqlVal(nextName),
      toSqlVal(nextDesc),
      toSqlVal(nextFocus),
      toSqlVal(nextBudget),
      toSqlVal(nextTools),
      toSqlVal(now),
      toSqlVal(cleanSlug)
    );

    this.syncCodeProjectVaultNote(cleanSlug);
    this.events.emit('change', { type: 'code-project', project: cleanSlug, at: now });
    return this.resolveCodeProject(cleanSlug);
  }

  recordCodeTokenEvent(projectSlug, { eventKind = 'slice', sourceTool = 'mcp', deliveredTokens = 0, baselineTokens = 0, detail = '' } = {}) {
    const slug = slugify(projectSlug);
    if (!slug) return null;
    const delivered = Math.max(0, Math.round(Number(deliveredTokens) || 0));
    const baseline = Math.max(delivered, Math.round(Number(baselineTokens) || 0));
    const saved = Math.max(0, baseline - delivered);
    const id = `tok_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    try {
      this.db.prepare(`
        INSERT INTO code_token_events (id, project_slug, event_kind, source_tool, delivered_tokens, baseline_tokens, saved_tokens, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        toSqlVal(id),
        toSqlVal(slug),
        toSqlVal(String(eventKind || 'slice')),
        toSqlVal(String(sourceTool || 'mcp')),
        delivered,
        baseline,
        saved,
        toSqlVal(String(detail || '').slice(0, 180)),
        toSqlVal(now),
      );
      // Keep recent 500 events per project so SQLite remains lightweight
      this.db.prepare(`
        DELETE FROM code_token_events
        WHERE project_slug = ? AND id NOT IN (
          SELECT id FROM code_token_events WHERE project_slug = ? ORDER BY created_at DESC LIMIT 500
        )
      `).run(slug, slug);
    } catch {
      return null;
    }
    return { id, projectSlug: slug, eventKind, sourceTool, deliveredTokens: delivered, baselineTokens: baseline, savedTokens: saved, detail, createdAt: now };
  }

  getCodeTokenTelemetry(slugOrCwd) {
    const slug = slugify(slugOrCwd);
    const empty = {
      totalCalls: 0,
      sliceCalls: 0,
      briefCalls: 0,
      deliveredTokens: 0,
      baselineTokens: 0,
      savedTokens: 0,
      measuredSavedPct: null,
      lastEventAt: null,
    };
    if (!slug) return empty;
    try {
      const agg = this.db.prepare(`
        SELECT
          COUNT(*) AS total_calls,
          SUM(CASE WHEN event_kind = 'slice' THEN 1 ELSE 0 END) AS slice_calls,
          SUM(CASE WHEN event_kind != 'slice' THEN 1 ELSE 0 END) AS brief_calls,
          COALESCE(SUM(delivered_tokens), 0) AS delivered_tokens,
          COALESCE(SUM(baseline_tokens), 0) AS baseline_tokens,
          COALESCE(SUM(saved_tokens), 0) AS saved_tokens,
          MAX(created_at) AS last_event_at
        FROM code_token_events
        WHERE project_slug = ?
      `).get(slug);
      const totalCalls = Number(agg && agg.total_calls) || 0;
      if (totalCalls === 0) return empty;
      const deliveredTokens = Number(agg.delivered_tokens) || 0;
      const baselineTokens = Number(agg.baseline_tokens) || 0;
      const savedTokens = Number(agg.saved_tokens) || 0;
      const measuredSavedPct = baselineTokens > 0
        ? Math.min(99, Math.max(0, Math.round((savedTokens / baselineTokens) * 100)))
        : 0;
      return {
        totalCalls,
        sliceCalls: Number(agg.slice_calls) || 0,
        briefCalls: Number(agg.brief_calls) || 0,
        deliveredTokens,
        baselineTokens,
        savedTokens,
        measuredSavedPct,
        lastEventAt: agg.last_event_at || null,
      };
    } catch {
      return empty;
    }
  }

  deleteCodeProject(slug) {
    const cleanSlug = slugify(slug);
    this._unwatchCodeProject(cleanSlug);
    this.lastCodeRefreshAt.delete(cleanSlug);
    this.db.prepare('DELETE FROM code_files_fts WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_files WHERE project_slug = ?').run(cleanSlug);
    for (const [kind, table] of [['codeDecision', 'code_decisions'], ['codeCheckpoint', 'code_checkpoints']]) {
      const rows = this.db.prepare(`SELECT id FROM ${table} WHERE project_slug = ?`).all(cleanSlug);
      for (const row of rows) this.recordDeletion(kind, row.id);
    }
    this.db.prepare('DELETE FROM code_decisions WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_checkpoints WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_questions WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_token_events WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_projects WHERE slug = ?').run(cleanSlug);
    this.events.emit('change', { type: 'code-project', project: cleanSlug, at: new Date().toISOString() });
    return { deleted: true, slug: cleanSlug };
  }

  indexCodeProject(slug, { emitOnlyIfChanged = false } = {}) {
    const cleanSlug = slugify(slug);
    const row = this.db.prepare('SELECT * FROM code_projects WHERE slug = ?').get(cleanSlug);
    if (!row) throw new Error(`Kod projesi bulunamadı: ${slug}`);

    const existingRows = this.db.prepare('SELECT rel_path, content_hash FROM code_files WHERE project_slug = ?').all(cleanSlug);
    const existingHashes = new Map(existingRows.map((r) => [r.rel_path, r.content_hash]));

    const scan = scanCodeRepository(row.root_path, existingHashes);
    const now = new Date().toISOString();

    // Remove deleted files
    const delFile = this.db.prepare('DELETE FROM code_files WHERE project_slug = ? AND rel_path = ?');
    const delFts = this.db.prepare('DELETE FROM code_files_fts WHERE project_slug = ? AND rel_path = ?');
    let removedCount = 0;
    for (const prev of existingRows) {
      if (!scan.discoveredPaths.has(prev.rel_path)) {
        delFile.run(cleanSlug, prev.rel_path);
        delFts.run(cleanSlug, prev.rel_path);
        removedCount++;
      }
    }

    const updatedCount = scan.updatedFiles.length;
    const hasChanges = updatedCount > 0 || removedCount > 0;
    this.lastCodeRefreshAt.set(cleanSlug, Date.now());

    if (emitOnlyIfChanged && !hasChanges) {
      return {
        slug: cleanSlug,
        fileCount: Number(row.file_count || 0),
        symbolCount: Number(row.symbol_count || 0),
        rawTokensEstimate: Number(row.raw_tokens_estimate || 0),
        updatedCount: 0,
        unchangedCount: scan.unchangedCount,
        removedCount: 0,
        skippedCount: scan.skippedCount,
        stack: JSON.parse(row.stack_json || '[]'),
        changed: false,
      };
    }

    // Upsert modified/new files
    const upsertFile = this.db.prepare(`
      INSERT INTO code_files (project_slug, rel_path, lang, line_count, byte_size, approx_tokens, symbols_json, imports_json, summary, content_hash, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_slug, rel_path) DO UPDATE SET
        lang = excluded.lang,
        line_count = excluded.line_count,
        byte_size = excluded.byte_size,
        approx_tokens = excluded.approx_tokens,
        symbols_json = excluded.symbols_json,
        imports_json = excluded.imports_json,
        summary = excluded.summary,
        content_hash = excluded.content_hash,
        updated_at = excluded.updated_at
    `);
    const insFts = this.db.prepare('INSERT INTO code_files_fts (project_slug, rel_path, symbols, summary) VALUES (?, ?, ?, ?)');

    for (const f of scan.updatedFiles) {
      const symText = f.symbols.map((s) => `${s.name} ${s.kind}`).join(' ');
      upsertFile.run(
        toSqlVal(cleanSlug),
        toSqlVal(f.relPath),
        toSqlVal(f.lang),
        toSqlVal(f.lineCount),
        toSqlVal(f.byteSize),
        toSqlVal(f.approxTokens),
        toSqlVal(JSON.stringify(f.symbols)),
        toSqlVal(JSON.stringify(f.imports)),
        toSqlVal(f.summary),
        toSqlVal(f.contentHash),
        toSqlVal(now)
      );
      delFts.run(cleanSlug, f.relPath);
      insFts.run(toSqlVal(cleanSlug), toSqlVal(f.relPath), toSqlVal(symText), toSqlVal(f.summary));
    }

    const totals = this.db.prepare(`
      SELECT COUNT(*) AS file_count, COALESCE(SUM(approx_tokens), 0) AS raw_tokens
      FROM code_files WHERE project_slug = ?
    `).get(cleanSlug);

    const allSymRows = this.db.prepare('SELECT symbols_json FROM code_files WHERE project_slug = ?').all(cleanSlug);
    let symbolCount = 0;
    for (const sr of allSymRows) {
      try { symbolCount += JSON.parse(sr.symbols_json || '[]').length; } catch { /* ignore */ }
    }

    this.db.prepare(`
      UPDATE code_projects
      SET stack_json = ?, file_count = ?, symbol_count = ?, raw_tokens_estimate = ?, last_indexed_at = ?, updated_at = ?
      WHERE slug = ?
    `).run(
      toSqlVal(JSON.stringify(scan.stack)),
      toSqlVal(totals.file_count || 0),
      toSqlVal(symbolCount),
      toSqlVal(totals.raw_tokens || 0),
      toSqlVal(now),
      toSqlVal(now),
      toSqlVal(cleanSlug)
    );

    this.syncCodeProjectVaultNote(cleanSlug);
    this.events.emit('change', {
      type: 'code-index',
      project: cleanSlug,
      updatedCount,
      removedCount,
      auto: emitOnlyIfChanged,
      at: now,
    });

    return {
      slug: cleanSlug,
      fileCount: totals.file_count || 0,
      symbolCount,
      rawTokensEstimate: totals.raw_tokens || 0,
      updatedCount,
      unchangedCount: scan.unchangedCount,
      removedCount,
      skippedCount: scan.skippedCount,
      stack: scan.stack,
      changed: hasChanges,
    };
  }

  /**
   * Performs a fast throttled delta re-index on a registered code project if enough time
   * has elapsed since the last check (or if `force: true`). Guarantees MCP tools and hooks
   * always reflect newly created, edited, or deleted code files without manual clicks.
   */
  refreshCodeProjectIfStale(slugOrCwd, { minIntervalMs = 3000, force = false } = {}) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj || !proj.rootPath || !fs.existsSync(proj.rootPath)) return null;
    const now = Date.now();
    const lastCheck = this.lastCodeRefreshAt.get(proj.slug) || 0;
    if (!force && minIntervalMs > 0 && (now - lastCheck) < minIntervalMs) {
      return { refreshed: false, changed: false, slug: proj.slug };
    }
    try {
      const stats = this.indexCodeProject(proj.slug, { emitOnlyIfChanged: true });
      return { refreshed: true, changed: Boolean(stats.changed), slug: proj.slug, stats };
    } catch {
      return { refreshed: false, changed: false, slug: proj.slug };
    }
  }

  searchCodeFiles(slugOrCwd, query = '', limit = 12, { autoRefresh = true, forceRefresh = false } = {}) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) return [];
    if (autoRefresh) {
      this.refreshCodeProjectIfStale(proj.slug, { force: forceRefresh });
    }
    const max = Math.max(1, Math.min(40, Number(limit) || 12));
    const q = String(query || '').trim();

    const formatRow = (r, score = 0) => ({
      relPath: r.rel_path,
      lang: r.lang,
      lineCount: r.line_count,
      approxTokens: r.approx_tokens,
      summary: r.summary,
      symbols: JSON.parse(r.symbols_json || '[]'),
      imports: JSON.parse(r.imports_json || '[]'),
      score,
    });

    if (!q) {
      const rows = this.db.prepare('SELECT * FROM code_files WHERE project_slug = ? ORDER BY line_count DESC LIMIT 80').all(proj.slug);
      return rows
        .map((r) => {
          const syms = JSON.parse(r.symbols_json || '[]');
          const lower = r.rel_path.toLowerCase();
          const entryBoost = /(?:index|server|main|app|brain|router|schema|config|readme)\./.test(lower) ? 12 : 0;
          return formatRow(r, syms.length + entryBoost);
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, max);
    }

    const ftsQuery = this._buildFtsQuery(q);
    const ftsScores = new Map();
    if (ftsQuery) {
      try {
        const ftsRows = this.db.prepare(`
          SELECT rel_path, bm25(code_files_fts) AS rank
          FROM code_files_fts
          WHERE project_slug = ? AND code_files_fts MATCH ?
          LIMIT 40
        `).all(proj.slug, ftsQuery);
        for (const fr of ftsRows) {
          ftsScores.set(fr.rel_path, 1 / (1 + Math.abs(fr.rank || 1)));
        }
      } catch {
        // ignore FTS syntax edge cases
      }
    }

    const qLower = toTurkishLower(q);
    const terms = (qLower.match(/[\p{L}\p{N}_-]+/gu) || []).filter((t) => t.length >= 2 && !['js', 'ts', 'py', 'md', 'json', 'css', 'html'].includes(t));
    const effectiveTerms = terms.length > 0 ? terms : (qLower.match(/[\p{L}\p{N}_-]+/gu) || []).filter((t) => t.length >= 2);
    const rows = this.db.prepare('SELECT * FROM code_files WHERE project_slug = ?').all(proj.slug);
    const scored = [];

    for (const r of rows) {
      const fts = ftsScores.get(r.rel_path) || 0;
      const pathLower = toTurkishLower(r.rel_path);
      const haystack = toTurkishLower(`${r.rel_path} ${r.symbols_json} ${r.summary}`);
      let termHits = 0;
      if (pathLower.includes(qLower)) termHits += 1.4;
      for (const t of effectiveTerms) {
        if (pathLower.includes(t)) termHits += 0.55;
        else if (haystack.includes(t)) termHits += 0.25;
      }
      const score = fts * 0.55 + termHits;
      if (score > 0.08) scored.push(formatRow(r, Number(score.toFixed(3))));
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, max);
  }

  readCodeSlice(slugOrCwd, relPath, startLine = 1, endLine = 60, { recordUsage = false, sourceTool = 'mcp' } = {}) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) throw new Error(`Kod projesi bulunamadı: ${slugOrCwd}`);
    const slice = readCodeFileSlice(proj.rootPath, relPath, startLine, endLine);
    if (recordUsage) {
      this.recordCodeTokenEvent(proj.slug, {
        eventKind: 'slice',
        sourceTool,
        deliveredTokens: slice.approxTokens,
        baselineTokens: slice.fullFileTokens,
        detail: `${slice.relPath}:L${slice.startLine}-L${slice.endLine}`,
      });
    }
    return slice;
  }

  listCodeDecisions(slugOrCwd) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) return [];
    const rows = this.db.prepare(`
      SELECT * FROM code_decisions
      WHERE project_slug = ? AND status = 'active'
      ORDER BY CASE kind WHEN 'kisit' THEN 0 WHEN 'mimari' THEN 1 WHEN 'karar' THEN 2 ELSE 3 END, updated_at DESC
    `).all(proj.slug);
    return rows.map((r) => ({
      id: r.id,
      projectSlug: r.project_slug,
      kind: r.kind,
      title: r.title,
      rationale: r.rationale || '',
      files: JSON.parse(r.files_json || '[]'),
      sourceTool: r.source_tool || 'manual',
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  addCodeDecision(slugOrCwd, { kind = 'karar', title, rationale = '', files = [], sourceTool = 'manual' } = {}) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) throw new Error(`Kod projesi bulunamadı: ${slugOrCwd}`);
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw new Error('Karar başlığı boş olamaz.');

    const cleanKind = ['karar', 'kisit', 'mimari', 'hata-cozumu'].includes(kind) ? kind : 'karar';
    const cleanFiles = Array.isArray(files) ? files.map((s) => String(s).trim()).filter(Boolean).slice(0, 8) : [];
    const now = new Date().toISOString();

    // Claude Code and Antigravity often log the same decision: refresh it instead of adding a copy
    const same = this.db.prepare("SELECT * FROM code_decisions WHERE project_slug = ? AND kind = ? AND status = 'active'")
      .all(proj.slug, cleanKind).find((r) => normalizeMemoryText(r.title) === normalizeMemoryText(cleanTitle));
    if (same) {
      this.db.prepare('UPDATE code_decisions SET rationale = ?, files_json = ?, updated_at = ? WHERE id = ?').run(
        String(rationale || '').trim() || same.rationale,
        cleanFiles.length > 0 ? JSON.stringify(cleanFiles) : same.files_json,
        now,
        same.id
      );
      this.syncCodeProjectVaultNote(proj.slug);
      this.events.emit('change', { type: 'code-decision', project: proj.slug, source: sourceTool, at: now });
      return this.listCodeDecisions(proj.slug).find((d) => d.id === same.id);
    }

    const id = `dec_${crypto.randomBytes(6).toString('hex')}`;

    this.db.prepare(`
      INSERT INTO code_decisions (id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(
      toSqlVal(id),
      toSqlVal(proj.slug),
      toSqlVal(cleanKind),
      toSqlVal(cleanTitle),
      toSqlVal(String(rationale || '').trim()),
      toSqlVal(JSON.stringify(cleanFiles)),
      toSqlVal(String(sourceTool || 'manual').trim()),
      toSqlVal(now),
      toSqlVal(now)
    );

    this.db.prepare('UPDATE code_projects SET updated_at = ? WHERE slug = ?').run(now, proj.slug);
    this.syncCodeProjectVaultNote(proj.slug);
    this.events.emit('change', { type: 'code-decision', project: proj.slug, source: sourceTool, at: now });
    return this.listCodeDecisions(proj.slug).find((d) => d.id === id);
  }

  deleteCodeDecision(id) {
    const row = this.db.prepare('SELECT project_slug FROM code_decisions WHERE id = ?').get(id);
    if (!row) return { deleted: false };
    this.db.prepare('DELETE FROM code_decisions WHERE id = ?').run(id);
    this.recordDeletion('codeDecision', String(id));
    this.syncCodeProjectVaultNote(row.project_slug);
    this.events.emit('change', { type: 'code-decision', project: row.project_slug, at: new Date().toISOString() });
    return { deleted: true, id };
  }

  listCodeCheckpoints(slugOrCwd, limit = 15) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) return [];
    const rows = this.db.prepare(`
      SELECT * FROM code_checkpoints
      WHERE project_slug = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(proj.slug, Math.max(1, Math.min(50, Number(limit) || 15)));
    return rows.map((r) => ({
      id: r.id,
      projectSlug: r.project_slug,
      triggerKind: r.trigger_kind,
      sourceTool: r.source_tool,
      summary: r.summary,
      completed: JSON.parse(r.completed_json || '[]'),
      nextSteps: JSON.parse(r.next_steps_json || '[]'),
      changedFiles: JSON.parse(r.changed_files_json || '[]'),
      openBlockers: JSON.parse(r.open_blockers_json || '[]'),
      createdAt: r.created_at,
    }));
  }

  addCodeCheckpoint(slugOrCwd, { triggerKind = 'manual', sourceTool = 'claude-code', summary, completed = [], nextSteps = [], changedFiles = [], openBlockers = [] } = {}) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) throw new Error(`Kod projesi bulunamadı: ${slugOrCwd}`);
    const cleanSummary = String(summary || '').trim();
    if (!cleanSummary) throw new Error('Durum özeti boş olamaz.');

    const cleanArr = (arr, max = 8) => (Array.isArray(arr) ? arr.map((x) => String(x).trim()).filter(Boolean).slice(0, max) : []);
    const id = `chk_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO code_checkpoints (id, project_slug, trigger_kind, source_tool, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      toSqlVal(id),
      toSqlVal(proj.slug),
      toSqlVal(String(triggerKind || 'manual')),
      toSqlVal(String(sourceTool || 'claude-code')),
      toSqlVal(cleanSummary),
      toSqlVal(JSON.stringify(cleanArr(completed))),
      toSqlVal(JSON.stringify(cleanArr(nextSteps))),
      toSqlVal(JSON.stringify(cleanArr(changedFiles, 12))),
      toSqlVal(JSON.stringify(cleanArr(openBlockers))),
      toSqlVal(now)
    );

    this.db.prepare('UPDATE code_projects SET updated_at = ? WHERE slug = ?').run(now, proj.slug);
    this.syncCodeProjectVaultNote(proj.slug);
    this.events.emit('change', { type: 'code-checkpoint', project: proj.slug, source: sourceTool, at: now });
    return this.listCodeCheckpoints(proj.slug, 1)[0];
  }

  listCodeQuestions(slugOrCwd, status = 'all') {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) return [];
    const sql = status && status !== 'all'
      ? 'SELECT * FROM code_questions WHERE project_slug = ? AND status = ? ORDER BY created_at DESC LIMIT 40'
      : 'SELECT * FROM code_questions WHERE project_slug = ? ORDER BY CASE status WHEN \'open\' THEN 0 ELSE 1 END, created_at DESC LIMIT 40';
    const rows = status && status !== 'all'
      ? this.db.prepare(sql).all(proj.slug, status)
      : this.db.prepare(sql).all(proj.slug);
    return rows.map((r) => ({
      id: r.id,
      projectSlug: r.project_slug,
      sourceTool: r.source_tool,
      question: r.question,
      contextHint: r.context_hint || '',
      retrievedContext: r.retrieved_context || '',
      answer: r.answer || '',
      status: r.status,
      tokenEstimate: Number(r.token_estimate || 0),
      createdAt: r.created_at,
      answeredAt: r.answered_at || null,
    }));
  }

  getCodeQuestion(id) {
    const r = this.db.prepare('SELECT * FROM code_questions WHERE id = ?').get(id);
    if (!r) return null;
    return {
      id: r.id,
      projectSlug: r.project_slug,
      sourceTool: r.source_tool,
      question: r.question,
      contextHint: r.context_hint || '',
      retrievedContext: r.retrieved_context || '',
      answer: r.answer || '',
      status: r.status,
      tokenEstimate: Number(r.token_estimate || 0),
      createdAt: r.created_at,
      answeredAt: r.answered_at || null,
    };
  }

  createCodeQuestion(slugOrCwd, { question, contextHint = '', sourceTool = 'claude-code' } = {}) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) throw new Error(`Kod projesi bulunamadı: ${slugOrCwd}`);
    const cleanQ = String(question || '').trim();
    if (!cleanQ) throw new Error('Soru metni boş olamaz.');

    const analysis = this.analyzeCodeQuestion(proj.slug, cleanQ, { maxTokens: Math.min(600, proj.tokenBudget) });
    const id = `q_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO code_questions (id, project_slug, source_tool, question, context_hint, retrieved_context, answer, status, token_estimate, created_at)
      VALUES (?, ?, ?, ?, ?, ?, '', 'open', ?, ?)
    `).run(
      toSqlVal(id),
      toSqlVal(proj.slug),
      toSqlVal(String(sourceTool || 'claude-code')),
      toSqlVal(cleanQ),
      toSqlVal(String(contextHint || '').trim()),
      toSqlVal(analysis.compactContext),
      toSqlVal(analysis.approxTokens),
      toSqlVal(now)
    );

    this.db.prepare('UPDATE code_projects SET updated_at = ? WHERE slug = ?').run(now, proj.slug);
    this.events.emit('change', { type: 'code-question', project: proj.slug, source: sourceTool, questionId: id, at: now });
    return this.getCodeQuestion(id);
  }

  answerCodeQuestion(id, { answer } = {}) {
    const q = this.getCodeQuestion(id);
    if (!q) throw new Error(`Soru bulunamadı: ${id}`);
    const cleanAnswer = String(answer || '').trim();
    if (!cleanAnswer) throw new Error('Yanıt boş olamaz.');
    const now = new Date().toISOString();

    this.db.prepare(`
      UPDATE code_questions
      SET answer = ?, status = 'answered', answered_at = ?
      WHERE id = ?
    `).run(toSqlVal(cleanAnswer), toSqlVal(now), toSqlVal(id));

    this.syncCodeProjectVaultNote(q.projectSlug);
    this.events.emit('change', { type: 'code-question-answered', project: q.projectSlug, questionId: id, at: now });
    return this.getCodeQuestion(id);
  }

  promoteCodeQuestionToDecision(id, { kind = 'karar' } = {}) {
    const q = this.getCodeQuestion(id);
    if (!q) throw new Error(`Soru bulunamadı: ${id}`);
    if (!q.answer) throw new Error('Önce soruya yanıt verilmelidir.');

    const decision = this.addCodeDecision(q.projectSlug, {
      kind,
      title: q.question.slice(0, 120),
      rationale: q.answer,
      sourceTool: q.sourceTool || 'manual',
    });
    this.db.prepare("UPDATE code_questions SET status = 'promoted' WHERE id = ?").run(id);
    this.events.emit('change', { type: 'code-decision', project: q.projectSlug, at: new Date().toISOString() });
    return { question: this.getCodeQuestion(id), decision };
  }

  /**
   * Builds a strictly token-budgeted Project Capsule for Claude Code / Antigravity.
   * Balances maximum clarity against minimal token expenditure (Tier 0 + Tier 1 pointers only).
   */
  buildCodeProjectBrief(slugOrCwd, { maxTokens, query = '', mode = 'session', refresh = false, autoRefresh = true, recordUsage = false, sourceTool = 'mcp' } = {}) {
    let proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) return null;

    let refreshInfo = null;
    if (autoRefresh) {
      refreshInfo = this.refreshCodeProjectIfStale(proj.slug, { force: Boolean(refresh) });
      if (refreshInfo && refreshInfo.changed) {
        proj = this.resolveCodeProject(proj.slug) || proj;
      }
    }

    const targetTokens = Math.max(220, Math.min(2400, Number(maxTokens) || proj.tokenBudget || 600));
    const maxChars = Math.floor(targetTokens * 3.7);
    const q = String(query || '').trim();
    const qTerms = (toTurkishLower(q).match(/[\p{L}\p{N}_-]+/gu) || []).filter((t) => t.length >= 2);

    const decisions = this.listCodeDecisions(proj.slug);
    const checkpoints = this.listCodeCheckpoints(proj.slug, 3);
    const answeredQs = this.listCodeQuestions(proj.slug).filter((item) => item.answer);
    const matchedFiles = this.searchCodeFiles(proj.slug, q, mode === 'compact' ? 5 : 8, { autoRefresh: false });

    const scoreByQuery = (text) => {
      if (qTerms.length === 0) return 0;
      const lower = toTurkishLower(text);
      let s = 0;
      for (const t of qTerms) if (lower.includes(t)) s += 1;
      return s;
    };

    // Prioritize hard constraints + query-relevant decisions
    const rankedDecisions = [...decisions].sort((a, b) => {
      const qa = scoreByQuery(`${a.title} ${a.rationale} ${a.files.join(' ')}`);
      const qb = scoreByQuery(`${b.title} ${b.rationale} ${b.files.join(' ')}`);
      if (qb !== qa) return qb - qa;
      const ka = a.kind === 'kisit' ? 2 : a.kind === 'mimari' ? 1 : 0;
      const kb = b.kind === 'kisit' ? 2 : b.kind === 'mimari' ? 1 : 0;
      return kb - ka;
    });

    const rankedQs = [...answeredQs]
      .map((item) => ({ ...item, _score: scoreByQuery(`${item.question} ${item.answer}`) }))
      .filter((item) => (qTerms.length === 0 ? true : item._score > 0))
      .sort((a, b) => b._score - a._score)
      .slice(0, 4);

    const lines = [];
    let usedChars = 0;
    const tryPush = (line) => {
      const len = line.length + 1;
      if (usedChars + len > maxChars) return false;
      lines.push(line);
      usedChars += len;
      return true;
    };

    tryPush(`## KOD PROJESİ HAFIZA KAPSÜLÜ: ${proj.name}`);
    tryPush(`Kök: \`${proj.rootPath}\` | Stack: ${proj.stack.join(', ') || 'Genel'} | İndeks: ${proj.fileCount} dosya, ${proj.symbolCount} sembol`);
    if (proj.activeFocus) tryPush(`Aktif Odak: ${proj.activeFocus}`);
    if (q) tryPush(`Sorgu Odağı: ${q}`);
    tryPush('');

    // 1. Latest Checkpoint (vital after compaction!)
    if (checkpoints.length > 0) {
      const latest = checkpoints[0];
      tryPush(`### Son Durum (${latest.triggerKind} · ${formatLocalDate(latest.createdAt)})`);
      tryPush(`- Özet: ${latest.summary}`);
      if (latest.nextSteps.length > 0) tryPush(`- Sonraki Adımlar: ${latest.nextSteps.slice(0, 4).join(' | ')}`);
      if (latest.openBlockers.length > 0) tryPush(`- Açık Engeller: ${latest.openBlockers.slice(0, 3).join(' | ')}`);
      if (latest.changedFiles.length > 0) tryPush(`- Son Değişen Dosyalar: ${latest.changedFiles.slice(0, 6).join(', ')}`);
      tryPush('');
    }

    // 2. Hard Constraints & Architectural Decisions
    if (rankedDecisions.length > 0) {
      tryPush('### Mimari Kararlar & Kısıtlar');
      for (const d of rankedDecisions.slice(0, 8)) {
        const fileNote = d.files.length ? ` [${d.files.slice(0, 2).join(', ')}]` : '';
        const rat = d.rationale ? ` — ${d.rationale.slice(0, 140)}` : '';
        if (!tryPush(`- [${d.kind.toUpperCase()}] ${d.title}${rat}${fileNote}`)) break;
      }
      tryPush('');
    }

    // 3. Past Answered Questions
    if (rankedQs.length > 0) {
      tryPush('### Önceki Soru & Yanıtlar');
      for (const item of rankedQs) {
        if (!tryPush(`- S: ${item.question.slice(0, 110)} -> C: ${item.answer.slice(0, 160)}`)) break;
      }
      tryPush('');
    }

    // 4. Precision Code Map (file:line pointers only, NEVER raw files)
    if (matchedFiles.length > 0) {
      tryPush('### İlgili Kod Haritası (Sembol & Satır İşaretçileri)');
      for (const f of matchedFiles) {
        const syms = f.symbols.slice(0, 5).map((s) => `${s.name}:L${s.line}`).join(', ');
        const detail = syms ? `${syms}` : f.summary.slice(0, 90);
        if (!tryPush(`- \`${f.relPath}\` (${f.lineCount}s): ${detail}`)) break;
      }
      tryPush('');
    }

    tryPush('Not: Tam dosya okumak yerine sadece gerekli satır aralığını (`code_read_slice`) oku; yeni kararları `code_log_decision` ile kaydet.');

    const text = lines.join('\n').trim();
    const approxTokens = estimateTokens(text.length);
    const rawRepoTokens = proj.rawTokensEstimate || 0;
    // Honest per-call baseline: only the matched files referenced by this brief (capped conservatively at 6k tokens/file),
    // NOT the entire repository (since AI never reads every file in a repo on a single turn).
    const matchedBaselineTokens = matchedFiles.reduce(
      (sum, f) => sum + Math.min(Number(f.approxTokens) || 0, 6000),
      0
    );
    const effectiveBaseline = Math.max(approxTokens, matchedBaselineTokens);
    const savedPct = effectiveBaseline > approxTokens
      ? Math.min(99, Math.round((1 - approxTokens / effectiveBaseline) * 100))
      : 0;

    if (recordUsage && matchedFiles.length > 0) {
      this.recordCodeTokenEvent(proj.slug, {
        eventKind: mode === 'query' ? 'query' : 'brief',
        sourceTool,
        deliveredTokens: approxTokens,
        baselineTokens: effectiveBaseline,
        detail: `${mode} (${matchedFiles.length} files)`,
      });
    }
    const tokenTelemetry = this.getCodeTokenTelemetry(proj.slug);

    return {
      project: { ...proj, tokenTelemetry, savedPctEstimate: tokenTelemetry.measuredSavedPct },
      mode,
      text,
      approxTokens,
      targetTokens,
      rawRepoTokens,
      matchedBaselineTokens: effectiveBaseline,
      savedPct,
      tokenTelemetry,
      latestCheckpoint: checkpoints[0] || null,
      matchedDecisions: rankedDecisions.slice(0, 6),
      matchedQuestions: rankedQs,
      matchedFiles,
      refreshed: Boolean(refreshInfo && refreshInfo.changed),
      refreshStats: (refreshInfo && refreshInfo.stats) || null,
    };
  }

  analyzeCodeQuestion(slugOrCwd, question, { maxTokens = 550, refresh = false, autoRefresh = true, recordUsage = false, sourceTool = 'ui' } = {}) {
    let proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) throw new Error(`Kod projesi bulunamadı: ${slugOrCwd}`);
    const cleanQ = String(question || '').trim();
    const brief = this.buildCodeProjectBrief(proj.slug, {
      maxTokens: Math.min(Number(maxTokens) || 550, Math.max(400, proj.tokenBudget)),
      query: cleanQ,
      mode: 'query',
      refresh,
      autoRefresh,
      recordUsage: false,
    });
    if (brief && brief.project) proj = brief.project;

    // Also check general vault facts & notes for cross-AI context
    const vaultHits = cleanQ ? this.hybridSearch({ query: cleanQ, project: proj.slug, limit: 3 }) : { notes: [], facts: [] };
    const extraLines = [];
    if (vaultHits.facts && vaultHits.facts.length > 0) {
      extraLines.push('### İlgili Kullanıcı Tercihleri');
      for (const f of vaultHits.facts.slice(0, 3)) {
        extraLines.push(`- [${f.category}] ${f.fact_value}`);
      }
    }

    const compactContext = extraLines.length > 0
      ? `${brief.text}\n\n${extraLines.join('\n')}`
      : brief.text;
    const approxTokens = estimateTokens(compactContext.length);
    const matchedBaselineTokens = Math.max(approxTokens, Number(brief.matchedBaselineTokens || 0));
    const savedPct = matchedBaselineTokens > approxTokens
      ? Math.min(99, Math.round((1 - approxTokens / matchedBaselineTokens) * 100))
      : 0;

    if (recordUsage && brief.matchedFiles.length > 0) {
      this.recordCodeTokenEvent(proj.slug, {
        eventKind: 'query',
        sourceTool,
        deliveredTokens: approxTokens,
        baselineTokens: matchedBaselineTokens,
        detail: cleanQ.slice(0, 80) || 'query',
      });
    }
    const tokenTelemetry = this.getCodeTokenTelemetry(proj.slug);

    return {
      project: { ...proj, tokenTelemetry, savedPctEstimate: tokenTelemetry.measuredSavedPct },
      question: cleanQ,
      compactContext,
      approxTokens,
      rawRepoTokens: proj.rawTokensEstimate,
      matchedBaselineTokens,
      savedPct,
      tokenTelemetry,
      matchedDecisions: brief.matchedDecisions,
      matchedQuestions: brief.matchedQuestions,
      matchedFiles: brief.matchedFiles,
      latestCheckpoint: brief.latestCheckpoint,
    };
  }

  syncCodeProjectVaultNote(slug) {
    const proj = this.resolveCodeProject(slug);
    if (!proj) return;
    const noteRel = `02-Projeler/${proj.slug}/Kod-Hafizasi.md`;
    const fullPath = path.join(this.vaultDir, noteRel);
    const decisions = this.listCodeDecisions(proj.slug);
    const checkpoints = this.listCodeCheckpoints(proj.slug, 6);
    const answeredQs = this.listCodeQuestions(proj.slug).filter((q) => q.answer).slice(0, 8);

    const autoLines = [
      `- **Yerel Klasör:** \`${proj.rootPath}\``,
      `- **Teknoloji Yığını:** ${proj.stack.join(', ') || 'Belirlenmedi'}`,
      `- **İndeks Özeti:** ${proj.fileCount} dosya · ${proj.symbolCount} sembol · Ham depo ~${proj.rawTokensEstimate} token (Kapsül bütçesi: ~${proj.tokenBudget} token)`,
      proj.activeFocus ? `- **Aktif Odak:** ${proj.activeFocus}` : '',
      '',
      '### Mimari Kararlar & Kısıtlar',
      ...(decisions.length
        ? decisions.map((d) => `- **[${d.kind.toUpperCase()}] ${d.title}**${d.rationale ? `: ${d.rationale}` : ''}`)
        : ['- Henüz kayıtlı mimari karar yok.']),
      '',
      '### Son Durum & Daralma Kayıtları (Checkpoints)',
      ...(checkpoints.length
        ? checkpoints.map((c) => `- **${formatLocalDate(c.createdAt)} (${c.triggerKind}/${c.sourceTool}):** ${c.summary}${c.nextSteps.length ? ` | Sonraki: ${c.nextSteps.join(', ')}` : ''}`)
        : ['- Henüz checkpoint yok.']),
      '',
      '### Yanıtlanan AI Soruları',
      ...(answeredQs.length
        ? answeredQs.map((q) => `- **S:** ${q.question} — **C:** ${q.answer}`)
        : ['- Henüz yanıtlanan soru yok.']),
    ].filter((l) => l !== undefined && l !== null);

    const managedBody = autoLines.join('\n');
    let nextRaw;
    if (fs.existsSync(fullPath)) {
      const existing = fs.readFileSync(fullPath, 'utf8');
      nextRaw = updateManagedSection(existing, 'CODE_MEMORY', managedBody);
    } else {
      const body = `# ${proj.name} — Kod Hafızası\n\nBağlı proje: [[${proj.name}]] · [[Ortak Hafıza Özeti]]\n\n<!-- AUTO:START:CODE_MEMORY -->\n${managedBody}\n<!-- AUTO:END:CODE_MEMORY -->\n\n## Manuel Geliştirici Notları\n- \n`;
      nextRaw = serializeFrontmatter({
        title: `${proj.name} — Kod Hafızası`,
        type: 'code-memory',
        project: proj.slug,
        tags: ['kod-projesi', 'hafiza', 'claude-code', 'antigravity'],
        updated: formatLocalDate(new Date()),
      }, body);
    }

    this._writeVaultFile(noteRel, nextRaw, { skipEmit: true });
    this._resolveAllLinkTargets();
  }

  /**
   * Explicitly installs non-destructive Claude Code, Antigravity & Codex integration files into a registered code project
   * AND registers the `omnibase` MCP server in Antigravity's global config (~/.gemini/config/mcp_config.json).
   */
  installCodeProjectIntegration(slug, {
    includeMcp = true,
    includeClaudeHooks = true,
    includeAntigravitySkill = true,
    includeAntigravityHooks = true,
    includeAntigravityRule = true,
    includeAntigravityGlobalMcp = true,
    includeCodex = true,
    antigravityMcpConfigPath = null,
  } = {}) {
    const proj = this.resolveCodeProject(slug);
    if (!proj) throw new Error(`Kod projesi bulunamadı: ${slug}`);
    if (!fs.existsSync(proj.rootPath)) throw new Error(`Klasör bulunamadı: ${proj.rootPath}`);

    const nodeBin = process.execPath || 'node';
    const port = String(process.env.OMNIBASE_PORT || process.env.PORT || 3847);
    const mcpEntry = buildOmnibaseMcpServerEntry({ rootDir: this.rootDir, port, nodePath: nodeBin });
    const claudeHookScript = path.resolve(this.rootDir, 'claude-code-plugin', 'hooks', 'omnibase-hook.js');
    const agyHookScript = path.resolve(this.rootDir, 'antigravity-plugin', 'omnibase', 'hooks', 'omnibase-agy-hook.js');
    const written = [];
    let globalMcpPath = null;
    let antigravityHooksPath = null;
    let agentsRulePath = null;
    let codex = null;

    if (includeMcp) {
      const mcpPath = path.join(proj.rootPath, '.mcp.json');
      let existing = { mcpServers: {} };
      if (fs.existsSync(mcpPath)) existing = readJsonConfig(mcpPath);
      if (!existing.mcpServers || typeof existing.mcpServers !== 'object') existing.mcpServers = {};
      existing.mcpServers.omnibase = mcpEntry;
      fs.writeFileSync(mcpPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
      written.push(mcpPath);
    }

    if (includeClaudeHooks) {
      const claudeDir = path.join(proj.rootPath, '.claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      const settingsPath = path.join(claudeDir, 'settings.local.json');
      let cfg = {};
      if (fs.existsSync(settingsPath)) cfg = readJsonConfig(settingsPath);
      if (!cfg.hooks || typeof cfg.hooks !== 'object') cfg.hooks = {};

      const sessionCmd = `"${nodeBin}" --no-warnings "${claudeHookScript}" session-start`;
      const compactCmd = `"${nodeBin}" --no-warnings "${claudeHookScript}" pre-compact`;
      const promptCmd = `"${nodeBin}" --no-warnings "${claudeHookScript}" user-prompt`;
      const postEditCmd = `"${nodeBin}" --no-warnings "${claudeHookScript}" post-edit`;

      const ensureHookEntry = (eventName, matcher, command, timeout = 6) => {
        const list = Array.isArray(cfg.hooks[eventName]) ? cfg.hooks[eventName] : [];
        const existingIdx = list.findIndex((entry) =>
          Array.isArray(entry.hooks) && entry.hooks.some((h) => String(h.command || '').includes('omnibase-hook.js'))
        );
        const nextEntry = {
          matcher,
          hooks: [{ type: 'command', command, timeout }],
        };
        if (existingIdx >= 0) {
          list[existingIdx] = nextEntry;
        } else {
          list.push(nextEntry);
        }
        cfg.hooks[eventName] = list;
      };

      ensureHookEntry('SessionStart', 'startup|resume|compact', sessionCmd, 6);
      ensureHookEntry('PreCompact', '', compactCmd, 6);
      ensureHookEntry('UserPromptSubmit', '', promptCmd, 4);
      ensureHookEntry('PostToolUse', 'Write|Edit|MultiEdit', postEditCmd, 6);
      fs.writeFileSync(settingsPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      written.push(settingsPath);
    }

    if (includeAntigravitySkill) {
      const skillDir = path.join(proj.rootPath, '.agents', 'skills', 'omnibase-code-memory');
      fs.mkdirSync(skillDir, { recursive: true });
      const skillPath = path.join(skillDir, 'SKILL.md');
      const skillSrc = path.resolve(this.rootDir, 'antigravity-plugin', 'omnibase', 'skills', 'omnibase-code-memory', 'SKILL.md');
      const content = fs.existsSync(skillSrc)
        ? fs.readFileSync(skillSrc, 'utf8')
        : `---\nname: omnibase-code-memory\ndescription: Token-frugal local project memory shared with Claude Code via OmniBase MCP.\n---\n\n# OmniBase Kod Hafızası\n\n1. Görev başında tüm depoyu taramak yerine \`code_get_brief\` aracını çağır.\n2. Sembol ve satır numarası bulmak için \`code_search_symbols\`, sadece gerekli satırları okumak için \`code_read_slice\` kullan.\n3. Önemli mimari kararları \`code_log_decision\`, büyük ilerlemeleri \`code_save_checkpoint\` ile kaydet.\n4. Kullanıcıya sormadan önce \`code_ask_memory\` ile geçmiş kararları kontrol et.\n`;
      fs.writeFileSync(skillPath, content, 'utf8');
      written.push(skillPath);
    }

    if (includeAntigravityHooks) {
      const agentsDir = path.join(proj.rootPath, '.agents');
      fs.mkdirSync(agentsDir, { recursive: true });
      const hooksPath = path.join(agentsDir, 'hooks.json');
      let hooksCfg = {};
      if (fs.existsSync(hooksPath)) hooksCfg = readJsonConfig(hooksPath);

      hooksCfg['omnibase-memory'] = {
        enabled: true,
        SessionStart: [
          {
            type: 'command',
            command: `"${nodeBin}" --no-warnings "${agyHookScript}" session-start`,
            timeout: 10,
          },
        ],
        PreInvocation: [
          {
            type: 'command',
            command: `"${nodeBin}" --no-warnings "${agyHookScript}" pre-invocation`,
            timeout: 8,
          },
        ],
        PostToolUse: [
          {
            matcher: 'edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|run_command',
            hooks: [
              {
                type: 'command',
                command: `"${nodeBin}" --no-warnings "${agyHookScript}" post-edit`,
                timeout: 10,
              },
            ],
          },
        ],
      };

      fs.writeFileSync(hooksPath, JSON.stringify(hooksCfg, null, 2) + '\n', 'utf8');
      written.push(hooksPath);
      antigravityHooksPath = hooksPath;
    }

    if (includeAntigravityRule) {
      const rulePath = path.join(proj.rootPath, 'AGENTS.md');
      const ruleSrc = path.resolve(this.rootDir, 'antigravity-plugin', 'omnibase', 'rules', 'AGENTS.md');
      const ruleCore = fs.existsSync(ruleSrc)
        ? fs.readFileSync(ruleSrc, 'utf8').trim()
        : '# OmniBase — Canlı Kod Hafızası\n\n1. Görev başında `code_get_brief` aracını çağır.\n2. Kod aramak için `code_search_symbols`, satır okumak için `code_read_slice` kullan.\n3. Mimari kararları `code_log_decision`, ilerlemeleri `code_save_checkpoint` ile kaydet.';
      const managedBlock = `<!-- OMNIBASE:START -->\n${ruleCore}\n<!-- OMNIBASE:END -->`;
      let nextRuleText = `${managedBlock}\n`;
      if (fs.existsSync(rulePath)) {
        const prev = fs.readFileSync(rulePath, 'utf8');
        if (/<!--\s*OMNIBASE:START\s*-->[\s\S]*?<!--\s*OMNIBASE:END\s*-->/.test(prev)) {
          nextRuleText = prev.replace(/<!--\s*OMNIBASE:START\s*-->[\s\S]*?<!--\s*OMNIBASE:END\s*-->/, managedBlock);
        } else {
          nextRuleText = `${prev.trimEnd()}\n\n${managedBlock}\n`;
        }
      }
      fs.writeFileSync(rulePath, nextRuleText, 'utf8');
      written.push(rulePath);
      agentsRulePath = rulePath;
    }

    if (includeAntigravityGlobalMcp) {
      try {
        const reg = registerAntigravityGlobalMcp({
          rootDir: this.rootDir,
          port,
          configPath: antigravityMcpConfigPath || undefined,
          nodePath: nodeBin,
        });
        if (reg && reg.configPath) {
          globalMcpPath = reg.configPath;
          written.push(reg.configPath);
        }
        if (!antigravityMcpConfigPath) {
          syncLocalPluginConfigs({ rootDir: this.rootDir });
        }
      } catch {
        // Don't fail project install if global ~/.gemini is read-only
      }
    }

    // Codex also reads AGENTS.md and .agents/skills, which are written above
    if (includeCodex) {
      codex = installCodexProject({
        projectRoot: proj.rootPath,
        mcpEntry,
        nodeBin,
        hookScript: claudeHookScript,
        dataRoot: this.dataRoot !== this.rootDir ? this.dataRoot : '',
        readJsonConfig,
      });
      written.push(...codex.written);
    }

    return {
      slug: proj.slug,
      rootPath: proj.rootPath,
      written,
      codexConfigPath: codex && !codex.configSkipped ? codex.configPath : null,
      codexConfigSkipped: Boolean(codex && codex.configSkipped),
      codexHooksPath: codex ? codex.hooksPath : null,
      globalMcpPath,
      antigravityHooksPath,
      agentsRulePath,
    };
  }

  // ---------------------------------------------------------------------------
  // Isolated Local Assistant Chat (Strictly Own Conversations Only, Local SQLite)
  // ---------------------------------------------------------------------------

  listAssistantSessions(limit = 50) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    return this.db.prepare(`
      SELECT id, title, message_count, workspace_path, created_at, updated_at
      FROM assistant_sessions
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(safeLimit);
  }

  createAssistantSession(title = '') {
    const now = new Date().toISOString();
    const id = `asst_${crypto.randomBytes(8).toString('hex')}`;
    const cleanTitle = String(title || '').trim().slice(0, 120) || 'Yeni Sohbet';
    this.db.prepare(`
      INSERT INTO assistant_sessions (id, title, message_count, created_at, updated_at)
      VALUES (?, ?, 0, ?, ?)
    `).run(id, cleanTitle, now, now);
    return {
      id,
      title: cleanTitle,
      message_count: 0,
      created_at: now,
      updated_at: now,
      messages: [],
    };
  }

  getAssistantSession(sessionId) {
    const row = this.db.prepare(`
      SELECT id, title, message_count, workspace_path, created_at, updated_at
      FROM assistant_sessions
      WHERE id = ?
    `).get(toSqlVal(sessionId));
    if (!row) return null;
    const messages = this.db.prepare(`
      SELECT id, session_id, seq, role, content, sources_json, meta_json, created_at
      FROM assistant_messages
      WHERE session_id = ?
      ORDER BY seq ASC
    `).all(toSqlVal(sessionId)).map((m) => ({
      id: m.id,
      session_id: m.session_id,
      seq: m.seq,
      role: m.role,
      content: m.content,
      sources: (() => {
        try { return JSON.parse(m.sources_json || '[]'); } catch { return []; }
      })(),
      meta: (() => {
        try { return JSON.parse(m.meta_json || '{}') || {}; } catch { return {}; }
      })(),
      created_at: m.created_at,
    }));
    return { ...row, messages };
  }

  setAssistantWorkspace(sessionId, workspacePath = '') {
    this.db.prepare('UPDATE assistant_sessions SET workspace_path = ? WHERE id = ?').run(String(workspacePath || ''), toSqlVal(sessionId));
    return this.getAssistantSession(sessionId);
  }

  appendAssistantMessage(sessionId, { role, content, sources = [], meta = {} } = {}) {
    const session = this.db.prepare('SELECT * FROM assistant_sessions WHERE id = ?').get(toSqlVal(sessionId));
    if (!session) throw new Error('Sohbet oturumu bulunamadı');
    const safeRole = role === 'assistant' ? 'assistant' : 'user';
    const cleanContent = String(content || '').trim();
    if (!cleanContent) throw new Error('Mesaj içeriği boş olamaz');

    const now = new Date().toISOString();
    const seqRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM assistant_messages WHERE session_id = ?').get(toSqlVal(sessionId));
    const seq = (seqRow ? Number(seqRow.max_seq) : 0) + 1;
    const msgId = `amsg_${crypto.randomBytes(8).toString('hex')}`;
    const safeSources = Array.isArray(sources) ? sources.slice(0, 8) : [];

    this.db.prepare(`
      INSERT INTO assistant_messages (id, session_id, seq, role, content, sources_json, meta_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(msgId, session.id, seq, safeRole, cleanContent, JSON.stringify(safeSources), JSON.stringify(meta || {}), now);

    this.db.prepare(`
      INSERT INTO assistant_messages_fts (session_id, role, content)
      VALUES (?, ?, ?)
    `).run(session.id, safeRole, cleanContent);

    let nextTitle = session.title;
    if (safeRole === 'user' && (session.message_count === 0 || session.title === 'Yeni Sohbet' || session.title === 'New Chat')) {
      const compact = cleanContent.replace(/\s+/g, ' ').trim();
      nextTitle = compact.length > 56 ? `${compact.slice(0, 55)}…` : compact;
    }

    const nextCount = Number(session.message_count || 0) + 1;
    this.db.prepare(`
      UPDATE assistant_sessions
      SET title = ?, message_count = ?, updated_at = ?
      WHERE id = ?
    `).run(nextTitle, nextCount, now, session.id);

    return {
      id: msgId,
      session_id: session.id,
      seq,
      role: safeRole,
      content: cleanContent,
      sources: safeSources,
      meta: meta || {},
      created_at: now,
      sessionTitle: nextTitle,
    };
  }

  deleteAssistantSession(sessionId) {
    const existing = this.db.prepare('SELECT id FROM assistant_sessions WHERE id = ?').get(toSqlVal(sessionId));
    if (!existing) return false;
    this.db.prepare('DELETE FROM assistant_messages_fts WHERE session_id = ?').run(toSqlVal(sessionId));
    this.db.prepare('DELETE FROM assistant_messages WHERE session_id = ?').run(toSqlVal(sessionId));
    this.db.prepare('DELETE FROM assistant_sessions WHERE id = ?').run(toSqlVal(sessionId));
    return true;
  }

  getAssistantDailyUsage(dateStr = formatLocalDate(new Date())) {
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS requests,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM assistant_usage_logs
      WHERE usage_date = ?
    `).get(toSqlVal(dateStr));
    return {
      date: dateStr,
      requests: Number(row?.requests || 0),
      promptTokens: Number(row?.prompt_tokens || 0),
      completionTokens: Number(row?.completion_tokens || 0),
      totalTokens: Number(row?.total_tokens || 0),
      estimatedCostUsd: Number((row?.estimated_cost_usd || 0).toFixed(6)),
    };
  }

  recordAssistantUsage({ sessionId = '', promptTokens = 0, completionTokens = 0, totalTokens = 0, estimatedCostUsd = 0, provider = '', model = '', durationMs = 0 } = {}) {
    const now = new Date();
    const id = `ausg_${crypto.randomBytes(8).toString('hex')}`;
    const pTok = Math.max(0, Math.round(Number(promptTokens) || 0));
    const cTok = Math.max(0, Math.round(Number(completionTokens) || 0));
    const tTok = Math.max(pTok + cTok, Math.round(Number(totalTokens) || 0));
    const cost = Math.max(0, Number(estimatedCostUsd) || 0);
    const usageDate = formatLocalDate(now);
    this.db.prepare(`
      INSERT INTO assistant_usage_logs (
        id, usage_date, session_id, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, created_at, provider, model, duration_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, usageDate, String(sessionId || ''), pTok, cTok, tTok, cost, now.toISOString(), String(provider || ''), String(model || ''), Math.max(0, Math.round(Number(durationMs) || 0)));
    return this.getAssistantDailyUsage(usageDate);
  }

  /**
   * STRICTLY isolated conversation-only retrieval for the built-in assistant.
   * Reads ONLY from `conversations` / `messages` / `messages_fts` and local
   * `assistant_sessions` / `assistant_messages` / `assistant_messages_fts`.
   * NEVER reads notes, vault files, user_facts, code_projects, datasets, or external sources.
   */
  searchOwnConversationsForAssistant(query, { excludeSessionId = '', maxConversations = 5, maxChars = 7200 } = {}) {
    const cleanQuery = String(query || '').trim();
    const tokens = tokenize(cleanQuery).filter((t) => t.length >= 2).slice(0, 12);
    const ftsQuery = tokens.length > 0
      ? tokens.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ')
      : '';

    const totalArchive = Number(this.db.prepare('SELECT COUNT(*) AS cnt FROM conversations').get()?.cnt || 0);
    const totalLocal = Number(
      this.db.prepare('SELECT COUNT(*) AS cnt FROM assistant_sessions WHERE id != ? AND message_count > 0')
        .get(toSqlVal(excludeSessionId || ''))?.cnt || 0
    );

    const scoreMap = new Map();
    const bump = (key, meta, score) => {
      const prev = scoreMap.get(key);
      if (prev) {
        prev.score += score;
      } else {
        scoreMap.set(key, { ...meta, score });
      }
    };

    // 1. Archive conversations via messages_fts
    if (ftsQuery) {
      try {
        const rows = this.db.prepare(`
          SELECT conversation_id, bm25(messages_fts) AS rank
          FROM messages_fts
          WHERE messages_fts MATCH ?
          LIMIT 40
        `).all(ftsQuery);
        for (const r of rows) {
          const conv = this.db.prepare('SELECT id, source, title, summary, message_count, updated_at FROM conversations WHERE id = ?').get(r.conversation_id);
          if (!conv) continue;
          const rankScore = Math.max(0.5, 10 - Math.abs(Number(r.rank) || 0));
          bump(`conv:${conv.id}`, {
            kind: 'conversation',
            id: conv.id,
            title: conv.title,
            source: conv.source,
            summary: conv.summary || '',
            updatedAt: conv.updated_at,
          }, rankScore);
        }
      } catch {
        // Ignore FTS syntax edge cases
      }

      // Title / summary LIKE fallback on conversations
      for (const tok of tokens.slice(0, 6)) {
        const like = `%${tok}%`;
        const rows = this.db.prepare(`
          SELECT id, source, title, summary, message_count, updated_at
          FROM conversations
          WHERE lower(title) LIKE ? OR lower(summary) LIKE ?
          ORDER BY updated_at DESC
          LIMIT 15
        `).all(like, like);
        for (const conv of rows) {
          bump(`conv:${conv.id}`, {
            kind: 'conversation',
            id: conv.id,
            title: conv.title,
            source: conv.source,
            summary: conv.summary || '',
            updatedAt: conv.updated_at,
          }, 4.0);
        }
      }

      // Past local assistant sessions via assistant_messages_fts (excluding active session)
      try {
        const aRows = this.db.prepare(`
          SELECT session_id, bm25(assistant_messages_fts) AS rank
          FROM assistant_messages_fts
          WHERE assistant_messages_fts MATCH ?
          LIMIT 30
        `).all(ftsQuery);
        for (const r of aRows) {
          if (excludeSessionId && r.session_id === excludeSessionId) continue;
          const sess = this.db.prepare('SELECT id, title, message_count, updated_at FROM assistant_sessions WHERE id = ? AND message_count > 0').get(r.session_id);
          if (!sess) continue;
          const rankScore = Math.max(0.5, 9 - Math.abs(Number(r.rank) || 0));
          bump(`asst:${sess.id}`, {
            kind: 'assistant',
            id: sess.id,
            title: sess.title,
            source: 'assistant',
            summary: '',
            updatedAt: sess.updated_at,
          }, rankScore);
        }
      } catch {
        // Ignore FTS edge cases
      }
    }

    // Recent conversations catalog (so meta-queries like "hangi sohbetlerim var" work accurately)
    const recentArchive = this.db.prepare(`
      SELECT id, source, title, summary, message_count, updated_at
      FROM conversations
      ORDER BY updated_at DESC
      LIMIT 12
    `).all();

    const recentLocal = this.db.prepare(`
      SELECT id, title, message_count, updated_at
      FROM assistant_sessions
      WHERE id != ? AND message_count > 0
      ORDER BY updated_at DESC
      LIMIT 6
    `).all(toSqlVal(excludeSessionId || ''));

    // If no keyword hit matched, fall back to the most recent conversations
    if (scoreMap.size === 0) {
      for (const conv of recentArchive.slice(0, maxConversations)) {
        bump(`conv:${conv.id}`, {
          kind: 'conversation',
          id: conv.id,
          title: conv.title,
          source: conv.source,
          summary: conv.summary || '',
          updatedAt: conv.updated_at,
        }, 1.0);
      }
      for (const sess of recentLocal.slice(0, 2)) {
        bump(`asst:${sess.id}`, {
          kind: 'assistant',
          id: sess.id,
          title: sess.title,
          source: 'assistant',
          summary: '',
          updatedAt: sess.updated_at,
        }, 0.8);
      }
    }

    const ranked = Array.from(scoreMap.values())
      .sort((a, b) => b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, maxConversations);

    const lines = [];
    const pushLine = (line) => {
      const nextLen = lines.join('\n').length + line.length + 1;
      if (nextLen > maxChars) return false;
      lines.push(line);
      return true;
    };

    pushLine(`Kullanıcının toplam kayıtlı sohbet sayısı: ${totalArchive + totalLocal} (Arşiv: ${totalArchive}, Yerel Sohbet: ${totalLocal}).`);

    if (recentArchive.length > 0 || recentLocal.length > 0) {
      pushLine('\n[Kayıtlı Son Sohbetler Listesi]');
      for (const c of recentArchive) {
        const datePart = String(c.updated_at || '').slice(0, 10);
        const srcLabel = SOURCE_LABELS[c.source] || c.source || 'Sohbet';
        if (!pushLine(`- (${datePart} · ${srcLabel}) ${c.title}`)) break;
      }
      for (const s of recentLocal) {
        const datePart = String(s.updated_at || '').slice(0, 10);
        if (!pushLine(`- (${datePart} · Yerel Sohbet) ${s.title}`)) break;
      }
    }

    const sources = [];
    if (ranked.length > 0) {
      pushLine('\n[Soruyla İlgili Sohbet İçerikleri]');
      for (const item of ranked) {
        const datePart = String(item.updatedAt || '').slice(0, 10);
        const srcLabel = item.kind === 'assistant' ? 'Yerel Sohbet' : (SOURCE_LABELS[item.source] || item.source || 'Sohbet');
        if (!pushLine(`\n### Sohbet: ${item.title} (${srcLabel} · ${datePart})`)) break;

        let msgs = [];
        if (item.kind === 'conversation') {
          msgs = this.db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY seq ASC LIMIT 16').all(item.id);
        } else {
          msgs = this.db.prepare('SELECT role, content FROM assistant_messages WHERE session_id = ? ORDER BY seq ASC LIMIT 16').all(item.id);
        }

        // Prioritize messages matching query tokens, keeping chronological order
        let picked = msgs;
        if (msgs.length > 8 && tokens.length > 0) {
          const scored = msgs.map((m, idx) => {
            const low = toTurkishLower(m.content || '');
            let hits = 0;
            for (const tok of tokens) {
              if (low.includes(tok)) hits += 1;
            }
            return { m, idx, hits };
          });
          const topIdx = new Set(
            scored
              .sort((a, b) => b.hits - a.hits || a.idx - b.idx)
              .slice(0, 8)
              .map((x) => x.idx)
          );
          picked = msgs.filter((_, idx) => topIdx.has(idx));
        }

        let addedAny = false;
        for (const m of picked) {
          const speaker = m.role === 'user' ? 'Kullanıcı' : 'Asistan';
          const snippet = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 650);
          if (!snippet) continue;
          if (!pushLine(`${speaker}: ${snippet}`)) break;
          addedAny = true;
        }
        if (addedAny || item.summary) {
          sources.push({
            id: item.id,
            kind: item.kind,
            title: item.title,
            source: item.source,
            updatedAt: item.updatedAt,
          });
        }
      }
    }

    return {
      contextText: lines.join('\n').trim(),
      sources,
      totalOwnConversations: totalArchive + totalLocal,
    };
  }

  /**
   * Saves a clipped web page (article, docs, blog) into 04-Bilgi-Bankasi/Web-Kayitlari/
   * as an Obsidian-compatible Markdown note with frontmatter and full FTS/project indexing.
   */
  clipWebPage({ url = '', title = '', text = '', markdown = '', project = '', tags = [], siteName = '' } = {}) {
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      throw new Error('Geçerli bir http/https sayfa adresi gerekli');
    }
    let parsedHost = '';
    try { parsedHost = new URL(cleanUrl).hostname.replace(/^www\./i, ''); } catch { parsedHost = ''; }

    const cleanTitle = String(title || parsedHost || 'Web Kaydı').replace(/\s+/g, ' ').trim().slice(0, 140);
    const bodyText = String(markdown || text || '').trim();
    if (!bodyText) {
      throw new Error('Sayfa içeriği boş');
    }

    const projectSlug = project && project !== 'auto'
      ? slugify(project)
      : classifyProject({ title: cleanTitle, text: bodyText.slice(0, 1000), projects: this.listProjects() }).slug;

    const safeSlug = slugify(cleanTitle).slice(0, 72) || `web-${Date.now()}`;
    let notePath = `04-Bilgi-Bankasi/Web-Kayitlari/${safeSlug}.md`;
    // Clipping the same page again updates its note; another page with the same title gets its own.
    const sameTitle = this.readNote(notePath);
    if (sameTitle && parseFrontmatter(sameTitle.content).frontmatter.source_url !== cleanUrl) {
      notePath = `04-Bilgi-Bankasi/Web-Kayitlari/${safeSlug}-${sha256(cleanUrl).slice(0, 8)}.md`;
    }
    const nowIso = new Date().toISOString();
    const cleanTags = Array.from(new Set([
      'web-clip',
      ...(parsedHost ? [slugify(parsedHost.split('.')[0])] : []),
      ...(Array.isArray(tags) ? tags.map((t) => slugify(String(t))) : []),
    ].filter(Boolean)));

    const fm = {
      title: cleanTitle,
      type: 'web-clip',
      source_url: cleanUrl,
      site: String(siteName || parsedHost || '').trim(),
      project: projectSlug || 'genel',
      tags: cleanTags,
      clipped_at: nowIso,
    };

    const clippedBody = [
      `# ${cleanTitle}`,
      '',
      `> **Kaynak:** [${cleanUrl}](${cleanUrl})`,
      `> **Kaydedilme:** ${formatLocalDate(nowIso)} · **Proje:** [[${projectSlug || 'genel'}]]`,
      '',
      bodyText.slice(0, 60000),
      '',
    ].join('\n');

    const fullContent = serializeFrontmatter(fm, clippedBody);
    const saved = this.saveNote({
      notePath,
      content: fullContent,
      title: cleanTitle,
      project: projectSlug || 'genel',
      tags: cleanTags,
    });
    this.events.emit('change', { type: 'web-clip', path: saved.path, title: cleanTitle, project: projectSlug || 'genel' });
    return {
      ok: true,
      path: saved.path,
      title: cleanTitle,
      project: projectSlug || 'genel',
      url: cleanUrl,
      tags: cleanTags,
    };
  }

  /**
   * Toggles a Markdown checkbox task (- [ ] <-> - [x]) inside a Vault note and re-indexes it.
   */
  toggleNoteTask(notePath, taskText, done) {
    const rel = normalizeRelPath(notePath);
    const existing = this.readNote(rel);
    if (!existing) throw new Error('Not bulunamadı');
    const targetText = String(taskText || '').trim();
    if (!targetText) throw new Error('Görev metni gerekli');

    const lines = String(existing.content || '').split(/\r?\n/);
    let matched = false;
    const nextMark = done ? 'x' : ' ';
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(\s*[-*]\s+)\[([ xX])\](\s+)(.*)$/);
      if (!m || m[4].trim() !== targetText) continue;
      matched = true;
      // The same text can appear twice: change the one that is not in the wanted state yet
      if ((m[2] !== ' ') === Boolean(done)) continue;
      lines[i] = `${m[1]}[${nextMark}]${m[3]}${m[4]}`;
      break;
    }
    if (!matched) throw new Error('Not içinde eşleşen görev bulunamadı');

    this.saveNote({ notePath: rel, content: lines.join('\n') });
    return { ok: true, path: rel, text: targetText, done: Boolean(done) };
  }

  /**
   * Builds a Daily Digest & Open Tasks Radar across notes, conversations, facts, and code decisions.
   */
  getDailyDigest({ days = 7, project = 'all' } = {}) {
    const safeDays = Math.max(1, Math.min(90, Number(days) || 7));
    const cutoffIso = new Date(Date.now() - safeDays * 86400 * 1000).toISOString();
    const filterProj = project && project !== 'all' ? slugify(project) : null;

    const noteRows = filterProj
      ? this.db.prepare('SELECT path, title, project_slug, tasks_json, updated_at FROM notes WHERE project_slug = ? ORDER BY updated_at DESC').all(filterProj)
      : this.db.prepare('SELECT path, title, project_slug, tasks_json, updated_at FROM notes ORDER BY updated_at DESC').all();

    const openTasks = [];
    let completedTasksCount = 0;
    const recentNotes = [];
    const pulseMap = new Map();
    const ensurePulse = (slug) => {
      const key = slug || 'genel';
      if (!pulseMap.has(key)) {
        pulseMap.set(key, { slug: key, notes: 0, recentChats: 0, openTasks: 0, lastActivity: '' });
      }
      return pulseMap.get(key);
    };

    for (const row of noteRows) {
      const p = ensurePulse(row.project_slug);
      p.notes += 1;
      if (row.updated_at > p.lastActivity) p.lastActivity = row.updated_at;
      if (row.updated_at >= cutoffIso && recentNotes.length < 15) {
        recentNotes.push({
          path: row.path,
          title: row.title,
          project: row.project_slug || 'genel',
          updatedAt: row.updated_at,
          isWebClip: row.path.startsWith('04-Bilgi-Bankasi/Web-Kayitlari/'),
        });
      }
      let tasks = [];
      try { tasks = JSON.parse(row.tasks_json || '[]'); } catch { tasks = []; }
      for (const t of tasks) {
        if (!t || !t.text) continue;
        if (t.done) {
          completedTasksCount += 1;
        } else {
          p.openTasks += 1;
          openTasks.push({
            path: row.path,
            noteTitle: row.title,
            project: row.project_slug || 'genel',
            text: String(t.text),
            done: false,
            updatedAt: row.updated_at,
          });
        }
      }
    }

    const recentConversations = (filterProj
      ? this.db.prepare('SELECT id, source, title, project_slug, summary, message_count, updated_at FROM conversations WHERE project_slug = ? AND updated_at >= ? ORDER BY updated_at DESC LIMIT 15').all(filterProj, cutoffIso)
      : this.db.prepare('SELECT id, source, title, project_slug, summary, message_count, updated_at FROM conversations WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 15').all(cutoffIso));

    for (const c of recentConversations) {
      const p = ensurePulse(c.project_slug);
      p.recentChats += 1;
      if (c.updated_at > p.lastActivity) p.lastActivity = c.updated_at;
    }

    const recentFacts = (filterProj
      ? this.db.prepare("SELECT id, category, fact_key, fact_value, source_ai, project_slug, updated_at FROM user_facts WHERE status = 'active' AND project_slug = ? AND updated_at >= ? ORDER BY updated_at DESC LIMIT 12").all(filterProj, cutoffIso)
      : this.db.prepare("SELECT id, category, fact_key, fact_value, source_ai, project_slug, updated_at FROM user_facts WHERE status = 'active' AND updated_at >= ? ORDER BY updated_at DESC LIMIT 12").all(cutoffIso));

    const recentDecisions = (filterProj
      ? this.db.prepare("SELECT id, project_slug, kind, title, rationale, source_tool, updated_at FROM code_decisions WHERE status = 'active' AND project_slug = ? ORDER BY updated_at DESC LIMIT 10").all(filterProj)
      : this.db.prepare("SELECT id, project_slug, kind, title, rationale, source_tool, updated_at FROM code_decisions WHERE status = 'active' ORDER BY updated_at DESC LIMIT 10").all());

    const projectNames = new Map(this.listProjects().map((pr) => [pr.slug, pr.name]));
    const projectPulse = Array.from(pulseMap.values())
      .map((item) => ({ ...item, name: projectNames.get(item.slug) || item.slug }))
      .sort((a, b) => (b.openTasks - a.openTasks) || (b.recentChats - a.recentChats) || b.lastActivity.localeCompare(a.lastActivity))
      .slice(0, 10);

    return {
      generatedAt: new Date().toISOString(),
      days: safeDays,
      project: filterProj || 'all',
      summary: {
        openTasksCount: openTasks.length,
        completedTasksCount,
        recentChatsCount: recentConversations.length,
        recentNotesCount: recentNotes.length,
        recentFactsCount: recentFacts.length,
        recentDecisionsCount: recentDecisions.length,
      },
      openTasks: openTasks.slice(0, 60),
      recentConversations,
      recentFacts,
      recentDecisions,
      recentNotes,
      projectPulse,
    };
  }

  getStats() {
    const notesCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM notes').get().cnt;
    const projectsCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM projects').get().cnt;
    const conversationsCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM conversations').get().cnt;
    const activeFactsCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM user_facts WHERE status = 'active'").get().cnt;
    const supersededFactsCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM user_facts WHERE status = 'superseded'").get().cnt;
    const linksCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM links').get().cnt;
    const codeProjectsCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM code_projects').get().cnt;
    const openCodeQuestionsCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM code_questions WHERE status = 'open'").get().cnt;

    const bySourceRows = this.db.prepare('SELECT source, COUNT(*) AS cnt FROM conversations GROUP BY source').all();
    const bySource = { chatgpt: 0, gemini: 0, claude: 0, manual: 0 };
    for (const r of bySourceRows) bySource[r.source] = r.cnt;

    return {
      notesCount,
      projectsCount,
      conversationsCount,
      activeFactsCount,
      supersededFactsCount,
      linksCount,
      codeProjectsCount,
      openCodeQuestionsCount,
      bySource,
      vaultDir: this.vaultDir,
      dbPath: this.dbPath,
    };
  }
}

module.exports = {
  BrainEngine,
  formatLocalDate,
  normalizeRelPath,
  SOURCE_LABELS,
  CATEGORY_LABELS,
};
