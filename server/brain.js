'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { DatabaseSync } = require('node:sqlite');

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

class BrainEngine {
  /**
   * @param {{ rootDir: string, seedDefaults?: boolean }} options
   */
  constructor({ rootDir, seedDefaults = true }) {
    this.rootDir = path.resolve(rootDir);
    this.vaultDir = path.join(this.rootDir, 'vault');
    this.dataDir = path.join(this.rootDir, 'data');
    this.dbPath = path.join(this.dataDir, 'brain.sqlite');
    this.seedDefaults = seedDefaults;
    this.events = new EventEmitter();
    this.recentWriteHashes = new Map(); // relPath -> sha256
    this.watcher = null;
    this.watchTimer = null;
    this.pendingWatchPaths = new Set();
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
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._createSchema();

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

      CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project_slug);
      CREATE INDEX IF NOT EXISTS idx_convs_project ON conversations(project_slug);
      CREATE INDEX IF NOT EXISTS idx_convs_source ON conversations(source);
      CREATE INDEX IF NOT EXISTS idx_facts_status ON user_facts(status);
      CREATE INDEX IF NOT EXISTS idx_facts_cat_key ON user_facts(category, fact_key);
      CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_name);
      CREATE INDEX IF NOT EXISTS idx_code_files_project ON code_files(project_slug);
      CREATE INDEX IF NOT EXISTS idx_code_decisions_project ON code_decisions(project_slug, status);
      CREATE INDEX IF NOT EXISTS idx_code_checkpoints_project ON code_checkpoints(project_slug, created_at);
      CREATE INDEX IF NOT EXISTS idx_code_questions_project ON code_questions(project_slug, status);
    `);
  }

  _seedInitialBrain() {
    const now = new Date().toISOString();

    this._ensureProjectRow('genel', 'Genel', 'Projeye özel olmayan genel notlar, kişisel profil ve sohbetler.', ['genel', 'not']);
    this._ensureProjectRow('ortak-beyin-sistemi', 'Ortak Beyin Sistemi', 'ChatGPT Free, Gemini Pro ve Claude Pro için yerel Obsidian uyumlu ortak hafıza ve bilgi grafiği sistemi.', ['ortak-beyin', 'obsidian', 'chatgpt', 'gemini', 'claude', 'hafıza', 'lokal', 'mcp']);

    // Initial high-value facts from user profile
    const initialFacts = [
      { category: 'teknoloji', key: 'kullanilan-yapay-zekalar', value: 'ChatGPT (Free), Gemini (Pro), Claude (Pro)', confidence: 0.98, sourceAi: 'manual' },
      { category: 'kisit', key: 'maliyet-ve-abonelik', value: 'Obsidian veya ek bulut senkronizasyonuna ücret ödemek istemiyor; %100 ücretsiz ve lokal sistem istiyor', confidence: 0.98, sourceAi: 'manual' },
      { category: 'hedef', key: 'ortak-hafiza-mimarisi', value: 'Tüm yapay zekaların tek bir yerel beyne bağlanıp proje proje ayrılmış, sohbetleri birleştiren ve kendini güncelleyen yedek beyin kurması', confidence: 0.96, sourceAi: 'manual' },
      { category: 'tercih', key: 'veri-duzeni', value: 'Obsidian uyumlu yerel Markdown vault + proje klasörleri + birleşik sohbet arşivi', confidence: 0.95, sourceAi: 'manual' },
    ];
    for (const f of initialFacts) {
      this._insertFactDirect({
        ...f,
        sourceRef: 'Kurulum',
        projectSlug: 'ortak-beyin-sistemi',
        now,
      });
    }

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
    const hash = sha256(normalizedContent);
    this.recentWriteHashes.set(normalizedRel, hash);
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
      if (entry.name === '.obsidian' || entry.name.startsWith('.git')) continue;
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

    // Remove deleted files
    for (const oldPath of existingMap.keys()) {
      if (!diskSet.has(oldPath)) {
        this._removeNoteFromDb(oldPath);
      }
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

  _removeNoteFromDb(relPath) {
    const normalizedRel = normalizeRelPath(relPath);
    this.db.prepare('DELETE FROM notes WHERE path = ?').run(normalizedRel);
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
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(this.vaultDir, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        const rel = normalizeRelPath(String(filename));
        if (rel.startsWith('.obsidian') || !rel.toLowerCase().endsWith('.md')) return;
        this.pendingWatchPaths.add(rel);
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          this._flushWatchEvents();
        }, 300);
      });
    } catch {
      // Fallback safely if OS doesn't support recursive watch
    }
  }

  _flushWatchEvents() {
    const paths = Array.from(this.pendingWatchPaths);
    this.pendingWatchPaths.clear();
    let changed = false;

    for (const rel of paths) {
      const fullPath = path.join(this.vaultDir, rel);
      if (!fs.existsSync(fullPath)) {
        this._removeNoteFromDb(rel);
        changed = true;
        continue;
      }
      const raw = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
      const hash = sha256(raw);
      if (this.recentWriteHashes.get(rel) === hash) {
        continue; // Self-write ignored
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

    const exactMatch = activeRows.find((r) => toTurkishLower(r.fact_value) === toTurkishLower(cleanVal));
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
  ingestConversation({ source = 'manual', externalId = null, title = '', project = '', messages = [], createdAt = null, updatedAt = null, tags = [] }) {
    const cleanSource = ['chatgpt', 'gemini', 'claude', 'manual'].includes(slugify(source))
      ? slugify(source)
      : 'manual';

    const cleanMessages = (Array.isArray(messages) ? messages : [])
      .filter((m) => m && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({
        role: (m.role === 'user' || m.role === 'human') ? 'user' : 'assistant',
        content: m.content.trim(),
        timestamp: m.timestamp || null,
      }));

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
    const existingConv = this.db.prepare('SELECT note_path FROM conversations WHERE id = ?').get(convId);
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

    mdLines.push('## Sohbet Akışı', '');
    for (const m of cleanMessages) {
      const speaker = m.role === 'user' ? 'Sen' : (SOURCE_LABELS[cleanSource] || 'AI');
      const cleanedBody = m.content.replace(/<brain_update>[\s\S]*?<\/brain_update>/gi, '').trim();
      if (!cleanedBody) continue;
      mdLines.push(`### ${speaker}`, cleanedBody, '');
    }

    const mdFileContent = serializeFrontmatter({
      title: cleanTitle,
      type: 'conversation',
      source: cleanSource,
      project: projectSlug,
      tags: mergedTags,
      created: convCreated,
      updated: convUpdated,
    }, mdLines.join('\n'));

    // 7. Save conversation + messages to SQLite
    this.db.prepare(`
      INSERT INTO conversations (
        id, source, external_id, title, project_slug, summary,
        note_path, message_count, tags_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        project_slug = excluded.project_slug,
        summary = excluded.summary,
        note_path = excluded.note_path,
        message_count = excluded.message_count,
        tags_json = excluded.tags_json,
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
      toSqlVal(convCreated),
      toSqlVal(convUpdated)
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
    if (projectSlug !== 'genel') {
      this._refreshProjectIndexFile(projectSlug);
    }
    this._appendChatToDailyNote(datePrefix, cleanSource, cleanTitle, noteRelPath, projectSlug);
    this.refreshCoreBrainFiles();
    this._resolveAllLinkTargets();

    this.events.emit('change', {
      type: 'conversation',
      conversationId: convId,
      source: cleanSource,
      project: projectSlug,
      factsLearned: factResults.length,
      at: new Date().toISOString(),
    });

    return {
      conversation: this.getConversation(convId),
      classification,
      factsProcessed: factResults.length,
      brainUpdatesFound: brainUpdates.found,
    };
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

  deleteNote(relPath) {
    const norm = normalizeRelPath(relPath);
    const full = path.join(this.vaultDir, norm);
    if (!fs.existsSync(full)) return false;
    fs.unlinkSync(full);
    this._removeNoteFromDb(norm);
    this._resolveAllLinkTargets();
    this.events.emit('change', { type: 'note-deleted', path: norm, at: new Date().toISOString() });
    return true;
  }

  getOrCreateDailyNote(dateStr = null) {
    const targetDate = dateStr || formatLocalDate(new Date());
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
    parts.push('### 🧠 ORTAK BEYİN BAĞLAM PAKETİ (Lokal Hafıza)');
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
    const savedPct = rawTokens > budget ? Math.min(99, Math.round((1 - budget / rawTokens) * 100)) : 0;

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
      savedPctEstimate: savedPct,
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
    return {
      project: this.resolveCodeProject(slug),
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

  deleteCodeProject(slug) {
    const cleanSlug = slugify(slug);
    this.db.prepare('DELETE FROM code_files_fts WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_files WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_decisions WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_checkpoints WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_questions WHERE project_slug = ?').run(cleanSlug);
    this.db.prepare('DELETE FROM code_projects WHERE slug = ?').run(cleanSlug);
    this.events.emit('change', { type: 'code-project', project: cleanSlug, at: new Date().toISOString() });
    return { deleted: true, slug: cleanSlug };
  }

  indexCodeProject(slug) {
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
    this.events.emit('change', { type: 'code-index', project: cleanSlug, at: now });

    return {
      slug: cleanSlug,
      fileCount: totals.file_count || 0,
      symbolCount,
      rawTokensEstimate: totals.raw_tokens || 0,
      updatedCount: scan.updatedFiles.length,
      unchangedCount: scan.unchangedCount,
      removedCount,
      skippedCount: scan.skippedCount,
      stack: scan.stack,
    };
  }

  searchCodeFiles(slugOrCwd, query = '', limit = 12) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) return [];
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

  readCodeSlice(slugOrCwd, relPath, startLine = 1, endLine = 60) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) throw new Error(`Kod projesi bulunamadı: ${slugOrCwd}`);
    return readCodeFileSlice(proj.rootPath, relPath, startLine, endLine);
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
  buildCodeProjectBrief(slugOrCwd, { maxTokens, query = '', mode = 'session' } = {}) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) return null;

    const targetTokens = Math.max(220, Math.min(2400, Number(maxTokens) || proj.tokenBudget || 600));
    const maxChars = Math.floor(targetTokens * 3.7);
    const q = String(query || '').trim();
    const qTerms = (toTurkishLower(q).match(/[\p{L}\p{N}_-]+/gu) || []).filter((t) => t.length >= 2);

    const decisions = this.listCodeDecisions(proj.slug);
    const checkpoints = this.listCodeCheckpoints(proj.slug, 3);
    const answeredQs = this.listCodeQuestions(proj.slug).filter((item) => item.answer);
    const matchedFiles = this.searchCodeFiles(proj.slug, q, mode === 'compact' ? 5 : 8);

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
    const savedPct = rawRepoTokens > approxTokens ? Math.min(99, Math.round((1 - approxTokens / rawRepoTokens) * 100)) : 0;

    return {
      project: proj,
      mode,
      text,
      approxTokens,
      targetTokens,
      rawRepoTokens,
      savedPct,
      latestCheckpoint: checkpoints[0] || null,
      matchedDecisions: rankedDecisions.slice(0, 6),
      matchedQuestions: rankedQs,
      matchedFiles,
    };
  }

  analyzeCodeQuestion(slugOrCwd, question, { maxTokens = 550 } = {}) {
    const proj = this.resolveCodeProject(slugOrCwd);
    if (!proj) throw new Error(`Kod projesi bulunamadı: ${slugOrCwd}`);
    const cleanQ = String(question || '').trim();
    const brief = this.buildCodeProjectBrief(proj.slug, {
      maxTokens: Math.min(Number(maxTokens) || 550, Math.max(400, proj.tokenBudget)),
      query: cleanQ,
      mode: 'query',
    });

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
    const savedPct = proj.rawTokensEstimate > approxTokens
      ? Math.min(99, Math.round((1 - approxTokens / proj.rawTokensEstimate) * 100))
      : 0;

    return {
      project: proj,
      question: cleanQ,
      compactContext,
      approxTokens,
      rawRepoTokens: proj.rawTokensEstimate,
      savedPct,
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
   * Explicitly installs non-destructive Claude Code & Antigravity integration files into a registered code project.
   */
  installCodeProjectIntegration(slug, { includeMcp = true, includeClaudeHooks = true, includeAntigravitySkill = true } = {}) {
    const proj = this.resolveCodeProject(slug);
    if (!proj) throw new Error(`Kod projesi bulunamadı: ${slug}`);
    if (!fs.existsSync(proj.rootPath)) throw new Error(`Klasör bulunamadı: ${proj.rootPath}`);

    const mcpScript = path.resolve(this.rootDir, 'server', 'mcp-server.js');
    const hookScript = path.resolve(this.rootDir, 'claude-code-plugin', 'hooks', 'ortak-beyin-hook.js');
    const written = [];

    if (includeMcp) {
      const mcpPath = path.join(proj.rootPath, '.mcp.json');
      let existing = { mcpServers: {} };
      if (fs.existsSync(mcpPath)) {
        try { existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8')); } catch { existing = { mcpServers: {} }; }
      }
      if (!existing.mcpServers || typeof existing.mcpServers !== 'object') existing.mcpServers = {};
      existing.mcpServers['ortak-beyin'] = {
        command: 'node',
        args: ['--no-warnings', mcpScript],
      };
      fs.writeFileSync(mcpPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
      written.push(mcpPath);
    }

    if (includeClaudeHooks) {
      const claudeDir = path.join(proj.rootPath, '.claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      const settingsPath = path.join(claudeDir, 'settings.local.json');
      let cfg = {};
      if (fs.existsSync(settingsPath)) {
        try { cfg = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { cfg = {}; }
      }
      if (!cfg.hooks || typeof cfg.hooks !== 'object') cfg.hooks = {};

      const sessionCmd = `node --no-warnings "${hookScript}" session-start`;
      const compactCmd = `node --no-warnings "${hookScript}" pre-compact`;

      const ensureHookEntry = (eventName, matcher, command) => {
        const list = Array.isArray(cfg.hooks[eventName]) ? cfg.hooks[eventName] : [];
        const exists = list.some((entry) =>
          Array.isArray(entry.hooks) && entry.hooks.some((h) => String(h.command || '').includes('ortak-beyin-hook.js'))
        );
        if (!exists) {
          list.push({
            matcher,
            hooks: [{ type: 'command', command, timeout: 5 }],
          });
        }
        cfg.hooks[eventName] = list;
      };

      ensureHookEntry('SessionStart', 'startup|resume|compact', sessionCmd);
      ensureHookEntry('PreCompact', '', compactCmd);
      fs.writeFileSync(settingsPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      written.push(settingsPath);
    }

    if (includeAntigravitySkill) {
      const skillDir = path.join(proj.rootPath, '.agents', 'skills', 'ortak-beyin-code-memory');
      fs.mkdirSync(skillDir, { recursive: true });
      const skillPath = path.join(skillDir, 'SKILL.md');
      const skillSrc = path.resolve(this.rootDir, 'antigravity-plugin', 'ortak-beyin', 'skills', 'ortak-beyin-code-memory', 'SKILL.md');
      const content = fs.existsSync(skillSrc)
        ? fs.readFileSync(skillSrc, 'utf8')
        : `---\nname: ortak-beyin-code-memory\ndescription: Token-frugal local project memory shared with Claude Code via Ortak Beyin MCP.\n---\n\n# Ortak Beyin Kod Hafızası\n\n1. Görev başında tüm depoyu taramak yerine \`code_get_brief\` aracını çağır.\n2. Sembol ve satır numarası bulmak için \`code_search_symbols\`, sadece gerekli satırları okumak için \`code_read_slice\` kullan.\n3. Önemli mimari kararları \`code_log_decision\`, büyük ilerlemeleri \`code_save_checkpoint\` ile kaydet.\n4. Kullanıcıya sormadan önce \`code_ask_memory\` ile geçmiş kararları kontrol et.\n`;
      fs.writeFileSync(skillPath, content, 'utf8');
      written.push(skillPath);
    }

    return { slug: proj.slug, rootPath: proj.rootPath, written };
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
