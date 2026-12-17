'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Bidirectional HTTPS Cloud Backup & Sync Client for OmniBase.
 * Local BrainEngine remains the fast, offline-first primary brain;
 * this client backs up to and pulls mobile edits from the user's PHP+MySQL hosting (e.g. omnibase.com.tr).
 */
class CloudSyncClient {
  /**
   * @param {import('./brain').BrainEngine} brain
   * @param {{ env?: NodeJS.ProcessEnv, configPath?: string, fetchImpl?: typeof fetch }} [options]
   */
  constructor(brain, options = {}) {
    this.brain = brain;
    this.env = options.env || process.env;
    this.configPath = options.configPath || path.join(brain.dataDir, 'cloud-sync.json');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;

    this.url = '';
    this.token = '';
    this.accountEmail = '';
    this.accountName = '';
    this.autoSync = true;
    this.lastPushAt = null;
    this.lastPullAt = null;
    this.lastError = null;
    this.syncing = false;
    this.debounceTimer = null;
    this.onBrainChange = null;

    this._loadConfig();
  }

  _normalizeApiUrl(raw) {
    const trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (!trimmed) return '';
    if (trimmed.endsWith('api.php')) return trimmed;
    return `${trimmed}/api.php`;
  }

  _loadConfig() {
    let saved = {};
    try {
      if (fs.existsSync(this.configPath)) {
        saved = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      }
    } catch {
      saved = {};
    }

    this.url = this._normalizeApiUrl(saved.url || this.env.CLOUD_SYNC_URL || '');
    this.token = String(saved.token || this.env.CLOUD_SYNC_TOKEN || '').trim();
    this.accountEmail = String(saved.accountEmail || '').trim();
    this.accountName = String(saved.accountName || '').trim();
    this.autoSync = saved.autoSync !== undefined
      ? Boolean(saved.autoSync)
      : String(this.env.CLOUD_SYNC_AUTO || 'true').toLowerCase() !== 'false';
    this.lastPushAt = saved.lastPushAt || null;
    this.lastPullAt = saved.lastPullAt || null;
  }

  _saveConfig() {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    fs.writeFileSync(
      this.configPath,
      JSON.stringify(
        {
          url: this.url,
          token: this.token,
          accountEmail: this.accountEmail,
          accountName: this.accountName,
          autoSync: this.autoSync,
          lastPushAt: this.lastPushAt,
          lastPullAt: this.lastPullAt,
        },
        null,
        2
      ),
      'utf8'
    );
  }

  isConfigured() {
    return Boolean(this.url && this.token);
  }

  getStatus() {
    return {
      configured: this.isConfigured(),
      url: this.url,
      hasToken: Boolean(this.token),
      accountEmail: this.accountEmail || null,
      accountName: this.accountName || null,
      autoSync: this.autoSync,
      syncing: this.syncing,
      lastPushAt: this.lastPushAt,
      lastPullAt: this.lastPullAt,
      lastError: this.lastError,
    };
  }

  configure({ url, token, autoSync, accountEmail, accountName }) {
    if (url !== undefined) this.url = this._normalizeApiUrl(url);
    if (token !== undefined && String(token).trim() !== '') {
      this.token = String(token).trim();
    }
    if (accountEmail !== undefined) this.accountEmail = String(accountEmail || '').trim();
    if (accountName !== undefined) this.accountName = String(accountName || '').trim();
    if (autoSync !== undefined) this.autoSync = Boolean(autoSync);
    this._saveConfig();
    return this.getStatus();
  }

  start() {
    if (this.onBrainChange) return;
    this.onBrainChange = () => {
      if (this.autoSync && this.isConfigured()) {
        this.schedulePush();
      }
    };
    this.brain.events.on('change', this.onBrainChange);

    // Run an initial non-blocking sync shortly after startup so existing local data & mobile edits stay in sync
    if (this.autoSync && this.isConfigured()) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        this.syncNow().catch(() => {});
      }, 3000);
    }
  }

  stop() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.onBrainChange) {
      this.brain.events.removeListener('change', this.onBrainChange);
      this.onBrainChange = null;
    }
  }

  schedulePush(delayMs = 4500) {
    if (!this.isConfigured()) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.pushBackup().catch(() => {});
    }, delayMs);
  }

  /**
   * Collects a complete JSON snapshot of the local OmniBase brain for backup.
   */
  exportSnapshot() {
    const projects = this.brain.db
      .prepare('SELECT slug, name, description, keywords_json, created_at, updated_at FROM projects')
      .all()
      .map((p) => ({ ...p, status: 'active' }));

    const noteRows = this.brain.db
      .prepare('SELECT path, title, project_slug, updated_at, content_hash FROM notes')
      .all();
    const notes = [];
    for (const row of noteRows) {
      const full = this.brain.readNote(row.path);
      if (!full) continue;
      notes.push({
        rel_path: row.path,
        title: row.title || row.path,
        project_slug: row.project_slug || null,
        content: full.content || '',
        updated_at: row.updated_at || new Date().toISOString(),
        content_hash: row.content_hash || '',
      });
    }

    const facts = this.brain.db
      .prepare('SELECT id, category, fact_key, fact_value AS value, project_slug, source_ai, confidence, status, created_at, updated_at FROM user_facts')
      .all();

    const convRows = this.brain.db
      .prepare('SELECT id, external_id, source AS source_ai, title, project_slug, summary, created_at, updated_at FROM conversations')
      .all();
    const conversations = convRows.map((c) => {
      const messages = this.brain.db
        .prepare('SELECT role, content, timestamp AS created_at FROM messages WHERE conversation_id = ? ORDER BY seq ASC')
        .all(c.id);
      return { ...c, messages };
    });

    const codeDecisions = this.brain.db
      .prepare('SELECT id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at FROM code_decisions')
      .all();

    const codeCheckpoints = this.brain.db
      .prepare('SELECT id, project_slug, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, source_tool, trigger_kind, created_at FROM code_checkpoints')
      .all();

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      projects,
      notes,
      facts,
      conversations,
      codeDecisions,
      codeCheckpoints,
    };
  }

  /**
   * Merges a pulled cloud snapshot into the local BrainEngine (newer-timestamp wins, non-destructive).
   * @param {any} data
   */
  importSnapshot(data) {
    let applied = { projects: 0, notes: 0, facts: 0, conversations: 0, codeDecisions: 0 };
    if (!data || typeof data !== 'object') return applied;

    // 1. Projects
    for (const p of data.projects || []) {
      if (!p.slug || !p.name) continue;
      const existing = this.brain.db.prepare('SELECT slug FROM projects WHERE slug = ?').get(p.slug);
      if (!existing) {
        let keywords = [];
        try { keywords = JSON.parse(p.keywords_json || '[]'); } catch { keywords = []; }
        this.brain.ensureProject(p.name, {
          slug: p.slug,
          description: p.description || '',
          keywords,
        });
        applied.projects += 1;
      }
    }

    // 2. Notes (write if missing locally OR cloud updated_at is strictly newer than local)
    for (const n of data.notes || []) {
      const relPath = n.rel_path || n.path;
      if (!relPath || typeof n.content !== 'string') continue;
      const localRow = this.brain.db.prepare('SELECT updated_at, content_hash FROM notes WHERE path = ?').get(relPath);
      const cloudTime = Date.parse(n.updated_at || '') || 0;
      const localTime = localRow ? (Date.parse(localRow.updated_at || '') || 0) : 0;
      if (!localRow || (cloudTime > localTime + 1000 && n.content_hash !== localRow.content_hash)) {
        this.brain.saveNote({
          notePath: relPath,
          content: n.content,
          title: n.title || undefined,
          project: n.project_slug || undefined,
        });
        applied.notes += 1;
      }
    }

    // 3. Facts (user_facts)
    for (const f of data.facts || []) {
      if (!f.id || !f.fact_key) continue;
      const existing = this.brain.db.prepare('SELECT updated_at FROM user_facts WHERE id = ?').get(f.id);
      const cloudTime = Date.parse(f.updated_at || '') || 0;
      const localTime = existing ? (Date.parse(existing.updated_at || '') || 0) : 0;
      if (!existing || cloudTime > localTime + 1000) {
        this.brain.db.prepare(`
          INSERT INTO user_facts (id, category, fact_key, fact_value, project_slug, source_ai, confidence, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            category = excluded.category,
            fact_key = excluded.fact_key,
            fact_value = excluded.fact_value,
            project_slug = excluded.project_slug,
            status = excluded.status,
            updated_at = excluded.updated_at
        `).run(
          f.id,
          f.category || 'genel',
          f.fact_key,
          f.value !== undefined ? f.value : (f.fact_value || ''),
          f.project_slug || 'genel',
          f.source_ai || 'manual',
          Number(f.confidence || 0.85),
          f.status || 'active',
          f.created_at || new Date().toISOString(),
          f.updated_at || new Date().toISOString()
        );
        applied.facts += 1;
      }
    }

    // 4. Conversations
    for (const c of data.conversations || []) {
      if (!c.id) continue;
      const existing = this.brain.db.prepare('SELECT id FROM conversations WHERE id = ?').get(c.id);
      if (!existing) {
        const msgs = Array.isArray(c.messages) ? c.messages : [];
        this.brain.db.prepare(`
          INSERT OR IGNORE INTO conversations (id, external_id, source, title, project_slug, summary, message_count, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          c.id,
          c.external_id || null,
          c.source_ai || c.source || 'manual',
          c.title || 'Sohbet',
          c.project_slug || 'genel',
          c.summary || '',
          msgs.length,
          c.created_at || new Date().toISOString(),
          c.updated_at || new Date().toISOString()
        );
        const insMsg = this.brain.db.prepare(`
          INSERT OR IGNORE INTO messages (id, conversation_id, seq, role, content, timestamp)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        msgs.forEach((m, idx) => {
          insMsg.run(`${c.id}-${idx}`, c.id, idx, m.role || 'user', m.content || '', m.created_at || m.timestamp || c.created_at || new Date().toISOString());
        });
        applied.conversations += 1;
      }
    }

    // 5. Code Decisions
    for (const d of data.codeDecisions || []) {
      if (!d.id || !d.project_slug) continue;
      const existing = this.brain.db.prepare('SELECT id FROM code_decisions WHERE id = ?').get(d.id);
      if (!existing) {
        this.brain.db.prepare(`
          INSERT OR IGNORE INTO code_decisions (id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          d.id,
          d.project_slug,
          d.kind || 'karar',
          d.title || 'Karar',
          d.rationale || '',
          d.files_json || '[]',
          d.source_tool || 'manual',
          d.status || 'active',
          d.created_at || new Date().toISOString(),
          d.updated_at || new Date().toISOString()
        );
        applied.codeDecisions += 1;
      }
    }

    if (applied.notes > 0 || applied.facts > 0 || applied.conversations > 0 || applied.projects > 0) {
      this.brain.events.emit('change', { type: 'cloud-pull', applied });
    }
    return applied;
  }

  async pushBackup() {
    if (!this.isConfigured()) {
      throw new Error('Bulut yedekleme URL ve Sync Token ayarlanmamış');
    }
    if (this.syncing) return { ok: false, skipped: true };
    this.syncing = true;
    try {
      const snapshot = this.exportSnapshot();
      const targetUrl = `${this.url}?route=sync/push`;
      const res = await this.fetchImpl(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify(snapshot),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      this.lastPushAt = new Date().toISOString();
      this.lastError = null;
      this._saveConfig();
      return { ok: true, pushed: data.counts || {}, lastPushAt: this.lastPushAt };
    } catch (err) {
      const code = err && err.cause && err.cause.code ? err.cause.code : '';
      this.lastError = code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'SELF_SIGNED_CERT_IN_CHAIN'
        ? `SSL sertifikası doğrulanamadı (${code}). cPanel → SSL/TLS Status → Run AutoSSL çalıştırın.`
        : (err && err.message ? err.message : String(err));
      throw new Error(this.lastError);
    } finally {
      this.syncing = false;
    }
  }

  async pullBackup() {
    if (!this.isConfigured()) {
      throw new Error('Bulut yedekleme URL ve Sync Token ayarlanmamış');
    }
    if (this.syncing) return { ok: false, skipped: true };
    this.syncing = true;
    try {
      const targetUrl = `${this.url}?route=sync/pull`;
      const res = await this.fetchImpl(targetUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.token}`,
        },
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const applied = this.importSnapshot(data);
      this.lastPullAt = new Date().toISOString();
      this.lastError = null;
      this._saveConfig();
      return { ok: true, applied, lastPullAt: this.lastPullAt };
    } catch (err) {
      const code = err && err.cause && err.cause.code ? err.cause.code : '';
      this.lastError = code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'SELF_SIGNED_CERT_IN_CHAIN'
        ? `SSL sertifikası doğrulanamadı (${code}). cPanel → SSL/TLS Status → Run AutoSSL çalıştırın.`
        : (err && err.message ? err.message : String(err));
      throw new Error(this.lastError);
    } finally {
      this.syncing = false;
    }
  }

  async syncNow() {
    const pulled = await this.pullBackup();
    const pushed = await this.pushBackup();
    return {
      ok: true,
      pulled: pulled.applied || {},
      pushed: pushed.pushed || {},
      status: this.getStatus(),
    };
  }
}

module.exports = { CloudSyncClient };
