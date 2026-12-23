'use strict';

/**
 * Optional MySQL / MariaDB persistence & sync layer for hosted deployments (e.g. cPanel).
 *
 * Modes (via DB_MODE env var):
 *   - "sqlite" (default): Local SQLite + Vault only. Zero network calls.
 *   - "mysql": Connects to MySQL, creates tables, hydrates local Vault/SQLite if empty,
 *              and mirrors every change to MySQL.
 *   - "auto": Tries MySQL when MYSQL_DATABASE & MYSQL_USER are set; gracefully falls back
 *             to local SQLite if MySQL is unreachable (ideal for local dev + hosting parity).
 */
class MySqlSyncStore {
  /**
   * @param {import('./brain').BrainEngine} brain
   * @param {NodeJS.ProcessEnv} [env]
   */
  constructor(brain, env = process.env) {
    this.brain = brain;
    this.env = env;
    this.mode = String(env.DB_MODE || 'sqlite').trim().toLowerCase();
    this.host = String(env.MYSQL_HOST || '127.0.0.1').trim();
    this.port = Number(env.MYSQL_PORT || 3306);
    this.database = String(env.MYSQL_DATABASE || '').trim();
    this.user = String(env.MYSQL_USER || '').trim();
    this.password = String(env.MYSQL_PASSWORD || '');
    this.pool = null;
    this.connected = false;
    this.lastSyncAt = null;
    this.lastError = null;
    this.syncTimer = null;
    this.syncing = false;
    this.onBrainChange = null;
  }

  shouldEnable() {
    if (this.mode === 'sqlite' || this.mode === 'off' || this.mode === 'false') return false;
    if (this.mode === 'mysql' || this.mode === 'auto') {
      return Boolean(this.database && this.user);
    }
    return false;
  }

  getStatus() {
    return {
      mode: this.mode,
      configured: Boolean(this.database && this.user),
      connected: this.connected,
      host: this.connected ? this.host : null,
      database: this.database || null,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
    };
  }

  async init() {
    if (!this.shouldEnable()) {
      return { enabled: false, reason: `DB_MODE=${this.mode}` };
    }

    let mysql;
    try {
      mysql = require('mysql2/promise');
    } catch {
      this.lastError = 'mysql2 paketi kurulu değil (hosting üzerinde "npm install" çalıştırın)';
      if (this.mode === 'mysql') {
        console.warn(`[OmniBase MySQL] ${this.lastError}`);
      }
      return { enabled: false, reason: this.lastError };
    }

    try {
      this.pool = mysql.createPool({
        host: this.host,
        port: this.port,
        database: this.database,
        user: this.user,
        password: this.password,
        charset: 'utf8mb4',
        waitForConnections: true,
        connectionLimit: 5,
        queueLimit: 0,
        connectTimeout: 8000,
      });

      await this.pool.query('SELECT 1');
      await this._ensureSchema();
      this.connected = true;
      this.lastError = null;

      await this.hydrateFromMySql();
      await this.pushToMySql();

      this.onBrainChange = () => this.scheduleSync();
      this.brain.events.on('change', this.onBrainChange);

      console.log(`[OmniBase MySQL] Bağlandı: ${this.user}@${this.host}:${this.port}/${this.database}`);
      return { enabled: true, connected: true };
    } catch (err) {
      this.connected = false;
      this.lastError = err && err.message ? err.message : String(err);
      if (this.pool) {
        try { await this.pool.end(); } catch { /* ignore */ }
        this.pool = null;
      }
      console.warn(`[OmniBase MySQL] Bağlantı kurulamadı, yerel SQLite ile devam ediliyor: ${this.lastError}`);
      return { enabled: false, connected: false, error: this.lastError };
    }
  }

  async _ensureSchema() {
    const ddl = [
      `CREATE TABLE IF NOT EXISTS ob_notes (
        rel_path VARCHAR(512) NOT NULL PRIMARY KEY,
        title VARCHAR(512) NOT NULL,
        project_slug VARCHAR(191) NULL,
        content LONGTEXT NOT NULL,
        updated_at VARCHAR(64) NOT NULL,
        content_hash VARCHAR(64) NOT NULL,
        INDEX idx_ob_notes_project (project_slug)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS ob_projects (
        slug VARCHAR(191) NOT NULL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        description TEXT NULL,
        keywords_json TEXT NULL,
        status VARCHAR(64) NOT NULL DEFAULT 'active',
        created_at VARCHAR(64) NOT NULL,
        updated_at VARCHAR(64) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS ob_facts (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        category VARCHAR(128) NOT NULL,
        fact_key VARCHAR(255) NOT NULL,
        value TEXT NOT NULL,
        project_slug VARCHAR(191) NULL,
        source_ai VARCHAR(64) NOT NULL,
        confidence DOUBLE NOT NULL DEFAULT 0.85,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at VARCHAR(64) NOT NULL,
        updated_at VARCHAR(64) NOT NULL,
        INDEX idx_ob_facts_status (status),
        INDEX idx_ob_facts_project (project_slug)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS ob_conversations (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        external_id VARCHAR(255) NULL,
        source_ai VARCHAR(64) NOT NULL,
        title VARCHAR(512) NOT NULL,
        project_slug VARCHAR(191) NULL,
        summary TEXT NULL,
        messages_json LONGTEXT NOT NULL,
        created_at VARCHAR(64) NOT NULL,
        updated_at VARCHAR(64) NOT NULL,
        INDEX idx_ob_conv_project (project_slug),
        INDEX idx_ob_conv_source (source_ai)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS ob_code_decisions (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        project_slug VARCHAR(191) NOT NULL,
        kind VARCHAR(64) NOT NULL,
        title VARCHAR(512) NOT NULL,
        rationale TEXT NOT NULL,
        files_json TEXT NULL,
        source_tool VARCHAR(64) NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at VARCHAR(64) NOT NULL,
        updated_at VARCHAR(64) NOT NULL,
        INDEX idx_ob_cd_proj (project_slug)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

      `CREATE TABLE IF NOT EXISTS ob_code_checkpoints (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        project_slug VARCHAR(191) NOT NULL,
        summary TEXT NOT NULL,
        completed_json TEXT NULL,
        next_steps_json TEXT NULL,
        changed_files_json TEXT NULL,
        open_blockers_json TEXT NULL,
        source_tool VARCHAR(64) NULL,
        trigger_kind VARCHAR(64) NULL,
        created_at VARCHAR(64) NOT NULL,
        INDEX idx_ob_cc_proj (project_slug)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ];

    for (const sql of ddl) {
      await this.pool.query(sql);
    }
  }

  /**
   * Pulls notes/projects/facts from MySQL into local Vault & SQLite when local records are missing.
   */
  async hydrateFromMySql() {
    if (!this.pool || !this.connected) return { hydrated: 0 };
    let hydrated = 0;

    // 1. Projects
    const [projects] = await this.pool.query('SELECT * FROM ob_projects');
    for (const p of projects) {
      const existing = this.brain.db.prepare('SELECT slug FROM projects WHERE slug = ?').get(p.slug);
      if (!existing) {
        let keywords = [];
        try { keywords = JSON.parse(p.keywords_json || '[]'); } catch { keywords = []; }
        this.brain.ensureProject({
          name: p.name,
          slug: p.slug,
          description: p.description || '',
          keywords,
        });
        hydrated += 1;
      }
    }

    // 2. Notes (write missing or newer notes to vault)
    const [notes] = await this.pool.query('SELECT rel_path, content, updated_at FROM ob_notes');
    for (const n of notes) {
      const local = this.brain.readNote(n.rel_path);
      if (!local && !this.brain.wasDeletedAfter('note', n.rel_path, n.updated_at)) {
        this.brain.saveNote({ notePath: n.rel_path, content: n.content });
        hydrated += 1;
      }
    }

    // 3. Facts (user_facts)
    const [facts] = await this.pool.query('SELECT * FROM ob_facts WHERE status = ?', ['active']);
    for (const f of facts) {
      const existing = this.brain.db.prepare('SELECT id FROM user_facts WHERE id = ?').get(f.id);
      if (!existing && !this.brain.wasDeletedAfter('fact', f.id, f.updated_at)) {
        this.brain.db.prepare(`
          INSERT OR IGNORE INTO user_facts (id, category, fact_key, fact_value, project_slug, source_ai, confidence, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          f.id, f.category, f.fact_key, f.value, f.project_slug || 'genel',
          f.source_ai || 'manual', Number(f.confidence || 0.85), f.status || 'active',
          f.created_at, f.updated_at
        );
        hydrated += 1;
      }
    }

    // 4. Conversations
    const [convs] = await this.pool.query('SELECT * FROM ob_conversations');
    for (const c of convs) {
      const existing = this.brain.db.prepare('SELECT id FROM conversations WHERE id = ?').get(c.id);
      if (!existing) {
        this.brain.db.prepare(`
          INSERT OR IGNORE INTO conversations (id, external_id, source, title, project_slug, summary, message_count, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          c.id, c.external_id || null, c.source_ai || 'manual', c.title || 'Sohbet',
          c.project_slug || 'genel', c.summary || '', 0, c.created_at, c.updated_at
        );
        let msgs = [];
        try { msgs = JSON.parse(c.messages_json || '[]'); } catch { msgs = []; }
        const insMsg = this.brain.db.prepare(`
          INSERT OR IGNORE INTO messages (id, conversation_id, seq, role, content, timestamp)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        msgs.forEach((m, idx) => {
          insMsg.run(`${c.id}-${idx}`, c.id, idx, m.role || 'user', m.content || '', m.created_at || c.created_at);
        });
        this.brain.db.prepare('UPDATE conversations SET message_count = ? WHERE id = ?').run(msgs.length, c.id);
        hydrated += 1;
      }
    }

    // Rows from another installation may repeat facts that are already here
    if (hydrated > 0) this.brain.mergeDuplicateMemory();
    return { hydrated };
  }

  /**
   * Mirrors local Vault notes, projects, facts, conversations, and code memory into MySQL.
   */
  async pushToMySql() {
    if (!this.pool || !this.connected || this.syncing) return { synced: false };
    this.syncing = true;
    try {
      // This database mirrors one brain, so what was deleted there is deleted here too
      const mirrorTables = { note: ['ob_notes', 'rel_path'], fact: ['ob_facts', 'id'], codeDecision: ['ob_code_decisions', 'id'], codeCheckpoint: ['ob_code_checkpoints', 'id'] };
      for (const d of this.brain.listDeletions()) {
        const target = mirrorTables[d.kind];
        if (target) await this.pool.query(`DELETE FROM ${target[0]} WHERE ${target[1]} = ?`, [d.id]);
      }

      const notes = this.brain.db.prepare('SELECT path, title, project_slug, updated_at, content_hash FROM notes').all();
      for (const n of notes) {
        const full = this.brain.readNote(n.path);
        if (!full) continue;
        await this.pool.query(
          `INSERT INTO ob_notes (rel_path, title, project_slug, content, updated_at, content_hash)
           VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE title = VALUES(title), project_slug = VALUES(project_slug),
             content = VALUES(content), updated_at = VALUES(updated_at), content_hash = VALUES(content_hash)`,
          [n.path, n.title || n.path, n.project_slug || null, full.content || '', n.updated_at || new Date().toISOString(), n.content_hash || '']
        );
      }

      const projects = this.brain.db.prepare('SELECT slug, name, description, keywords_json, created_at, updated_at FROM projects').all();
      for (const p of projects) {
        await this.pool.query(
          `INSERT INTO ob_projects (slug, name, description, keywords_json, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE name = VALUES(name), description = VALUES(description),
             keywords_json = VALUES(keywords_json), status = VALUES(status), updated_at = VALUES(updated_at)`,
          [p.slug, p.name, p.description || '', p.keywords_json || '[]', 'active', p.created_at, p.updated_at]
        );
      }

      const facts = this.brain.db.prepare('SELECT id, category, fact_key, fact_value AS value, project_slug, source_ai, confidence, status, created_at, updated_at FROM user_facts').all();
      for (const f of facts) {
        await this.pool.query(
          `INSERT INTO ob_facts (id, category, fact_key, value, project_slug, source_ai, confidence, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE category = VALUES(category), fact_key = VALUES(fact_key), value = VALUES(value),
             project_slug = VALUES(project_slug), source_ai = VALUES(source_ai), confidence = VALUES(confidence),
             status = VALUES(status), updated_at = VALUES(updated_at)`,
          [f.id, f.category, f.fact_key, f.value, f.project_slug || null, f.source_ai || 'manual', Number(f.confidence || 0.85), f.status || 'active', f.created_at, f.updated_at]
        );
      }

      const convs = this.brain.db.prepare('SELECT id, external_id, source AS source_ai, title, project_slug, summary, created_at, updated_at FROM conversations').all();
      for (const c of convs) {
        const msgs = this.brain.db.prepare('SELECT role, content, timestamp AS created_at FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(c.id);
        await this.pool.query(
          `INSERT INTO ob_conversations (id, external_id, source_ai, title, project_slug, summary, messages_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE title = VALUES(title), project_slug = VALUES(project_slug),
             summary = VALUES(summary), messages_json = VALUES(messages_json), updated_at = VALUES(updated_at)`,
          [c.id, c.external_id || null, c.source_ai || 'manual', c.title || 'Sohbet', c.project_slug || null, c.summary || '', JSON.stringify(msgs), c.created_at, c.updated_at]
        );
      }

      const decisions = this.brain.db.prepare('SELECT id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at FROM code_decisions').all();
      for (const d of decisions) {
        await this.pool.query(
          `INSERT INTO ob_code_decisions (id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE kind = VALUES(kind), title = VALUES(title), rationale = VALUES(rationale),
             files_json = VALUES(files_json), status = VALUES(status), updated_at = VALUES(updated_at)`,
          [d.id, d.project_slug, d.kind, d.title, d.rationale, d.files_json || '[]', d.source_tool || 'manual', d.status || 'active', d.created_at, d.updated_at]
        );
      }

      const checkpoints = this.brain.db.prepare('SELECT id, project_slug, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, source_tool, trigger_kind, created_at FROM code_checkpoints').all();
      for (const cp of checkpoints) {
        await this.pool.query(
          `INSERT INTO ob_code_checkpoints (id, project_slug, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, source_tool, trigger_kind, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE summary = VALUES(summary), completed_json = VALUES(completed_json),
             next_steps_json = VALUES(next_steps_json), changed_files_json = VALUES(changed_files_json),
             open_blockers_json = VALUES(open_blockers_json)`,
          [cp.id, cp.project_slug, cp.summary, cp.completed_json || '[]', cp.next_steps_json || '[]', cp.changed_files_json || '[]', cp.open_blockers_json || '[]', cp.source_tool || 'manual', cp.trigger_kind || 'manual', cp.created_at]
        );
      }

      this.lastSyncAt = new Date().toISOString();
      this.lastError = null;
      return { synced: true, lastSyncAt: this.lastSyncAt };
    } catch (err) {
      this.lastError = err && err.message ? err.message : String(err);
      console.warn(`[OmniBase MySQL] Senkronizasyon uyarısı: ${this.lastError}`);
      return { synced: false, error: this.lastError };
    } finally {
      this.syncing = false;
    }
  }

  scheduleSync() {
    if (!this.connected) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.pushToMySql();
    }, 900);
  }

  async stop() {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.onBrainChange) {
      this.brain.events.removeListener('change', this.onBrainChange);
      this.onBrainChange = null;
    }
    if (this.connected) {
      await this.pushToMySql();
    }
    if (this.pool) {
      try { await this.pool.end(); } catch { /* ignore */ }
      this.pool = null;
    }
    this.connected = false;
  }
}

module.exports = { MySqlSyncStore };
