'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const e2e = require('./e2e');
const { cleanChatMessage } = require('./chat-noise');

const MIN_PASSPHRASE_LENGTH = 10;

function syncError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function stripCloudUserPrefix(id) {
  return String(id || '').replace(/^(?:usr_[a-f0-9]+:)+/i, '');
}

/**
 * Bidirectional HTTPS Cloud Backup & Sync Client for OmniBase.
 * Local BrainEngine remains the fast, offline-first primary brain;
 * this client backs up to and pulls mobile edits from the user's PHP+MySQL hosting (e.g. omnibase.com.tr).
 */
/** Profile pictures are only fetched from Google's image host, over HTTPS. */
function isAllowedAvatarUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return u.protocol === 'https:' && (u.hostname === 'googleusercontent.com' || u.hostname.endsWith('.googleusercontent.com'));
  } catch {
    return false;
  }
}

function sniffImageType(buf) {
  if (!buf || buf.length < 12) return 'application/octet-stream';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return 'application/octet-stream';
}

function isLocalAddress(hostname) {
  const name = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return name === 'localhost' || name === '::1' || /^127\./.test(name);
}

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
    this.accountProvider = ''; // 'google' | 'email' | '' (unknown)
    this.accountAvatarUrl = '';
    this.accountCheckedAt = null;
    this.accountValid = null; // false when the cloud no longer accepts the token
    this.avatarPath = path.join(path.dirname(this.configPath), 'account-avatar.img');
    this.autoSync = true;
    this.lastPushAt = null;
    this.lastPullAt = null;
    this.lastError = null;
    this.lastErrorCode = null;
    this.e2eKey = '';
    this.e2eSalt = '';
    this.syncing = false;
    this.debounceTimer = null;
    this.onBrainChange = null;

    this._loadConfig();
  }

  /** The sync token and every note travel to this address, so anything but this computer is reached over HTTPS. */
  _normalizeApiUrl(raw) {
    let trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (!trimmed) return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) trimmed = `https://${trimmed}`;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return '';
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (parsed.protocol === 'http:' && !isLocalAddress(parsed.hostname) && this.env.OMNIBASE_ALLOW_INSECURE_SYNC !== '1') {
      trimmed = trimmed.replace(/^http:/i, 'https:');
    }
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
    this.accountProvider = String(saved.accountProvider || '');
    this.accountAvatarUrl = String(saved.accountAvatarUrl || '');
    this.accountCheckedAt = saved.accountCheckedAt || null;
    this.accountValid = typeof saved.accountValid === 'boolean' ? saved.accountValid : null;
    this.autoSync = saved.autoSync !== undefined
      ? Boolean(saved.autoSync)
      : String(this.env.CLOUD_SYNC_AUTO || 'true').toLowerCase() !== 'false';
    this.lastPushAt = saved.lastPushAt || null;
    this.lastPullAt = saved.lastPullAt || null;
    this.e2eKey = String(saved.e2eKey || '');
    this.e2eSalt = String(saved.e2eSalt || '');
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
          accountProvider: this.accountProvider || undefined,
          accountAvatarUrl: this.accountAvatarUrl || undefined,
          accountCheckedAt: this.accountCheckedAt || undefined,
          accountValid: typeof this.accountValid === 'boolean' ? this.accountValid : undefined,
          autoSync: this.autoSync,
          lastPushAt: this.lastPushAt,
          lastPullAt: this.lastPullAt,
          // Encryption key derived from the passphrase; the passphrase itself is never stored.
          e2eKey: this.e2eKey || undefined,
          e2eSalt: this.e2eSalt || undefined,
        },
        null,
        2
      ),
      { encoding: 'utf8', mode: 0o600 }
    );
    // The file holds the sync token and the encryption key; "mode" only applies to a new file.
    try { fs.chmodSync(this.configPath, 0o600); } catch { /* not supported here */ }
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
      accountProvider: this.accountProvider || null,
      accountAvatar: this.hasAvatar(),
      accountCheckedAt: this.accountCheckedAt,
      accountValid: this.accountValid,
      autoSync: this.autoSync,
      syncing: this.syncing,
      lastPushAt: this.lastPushAt,
      lastPullAt: this.lastPullAt,
      lastError: this.lastError,
      lastErrorCode: this.lastErrorCode,
      encryption: Boolean(this.e2eKey),
    };
  }

  configure({ url, token, autoSync, accountEmail, accountName }) {
    const previousEmail = this.accountEmail.toLowerCase();
    if (url !== undefined) this.url = this._normalizeApiUrl(url);
    if (token !== undefined && String(token).trim() !== '' && String(token).trim() !== this.token) {
      this.token = String(token).trim();
      // A different token may belong to a different account: forget the old profile
      this._clearProfile();
    }
    if (accountEmail !== undefined) this.accountEmail = String(accountEmail || '').trim();
    if (previousEmail && this.accountEmail && this.accountEmail.toLowerCase() !== previousEmail) {
      // Another person's vault or another vault of the same person: its key, its deletions and its
      // backup times do not apply there. What was deleted for one account must not be deleted in the other.
      this.e2eKey = null;
      this.e2eSalt = '';
      this.lastPushAt = null;
      this.lastPullAt = null;
      this.lastError = null;
      this.lastErrorCode = null;
      this.brain.clearDeletions();
    }
    if (accountName !== undefined) this.accountName = String(accountName || '').trim();
    if (autoSync !== undefined) this.autoSync = Boolean(autoSync);
    this._saveConfig();
    return this.getStatus();
  }

  hasAvatar() {
    try {
      return fs.statSync(this.avatarPath).size > 0;
    } catch {
      return false;
    }
  }

  /** @returns {{ data: Buffer, type: string } | null} */
  readAvatar() {
    try {
      const data = fs.readFileSync(this.avatarPath);
      return { data, type: sniffImageType(data) };
    } catch {
      return null;
    }
  }

  _clearProfile() {
    this.accountEmail = '';
    this.accountName = '';
    this.accountProvider = '';
    this.accountAvatarUrl = '';
    this.accountCheckedAt = null;
    this.accountValid = null;
    try { fs.unlinkSync(this.avatarPath); } catch { /* none */ }
  }

  /**
   * Asks the cloud who this token belongs to (name, email, Google link and
   * picture) and keeps a local copy of the picture, so the app can show the
   * signed-in account offline and without loading images from Google.
   */
  async refreshProfile() {
    if (!this.isConfigured()) return this.getStatus();
    let data;
    try {
      const res = await this.fetchImpl(`${this.url}?route=auth/status`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      data = await res.json();
    } catch {
      return this.getStatus(); // offline: keep what we know
    }
    if (!data || data.ok === false) return this.getStatus();
    if (!data.authenticated || !data.user) {
      this.accountValid = false;
      this.accountCheckedAt = new Date().toISOString();
      this._saveConfig();
      return this.getStatus();
    }
    const u = data.user;
    this.accountValid = true;
    this.accountCheckedAt = new Date().toISOString();
    if (u.email) this.accountEmail = String(u.email).trim();
    if (u.name) this.accountName = String(u.name).trim();
    if (u.provider === 'google' || u.provider === 'email') this.accountProvider = u.provider;
    const avatarUrl = isAllowedAvatarUrl(u.avatar_url) ? String(u.avatar_url) : '';
    if (!avatarUrl) {
      this.accountAvatarUrl = '';
      try { fs.unlinkSync(this.avatarPath); } catch { /* none */ }
    } else if (avatarUrl !== this.accountAvatarUrl || !this.hasAvatar()) {
      try {
        const img = await this.fetchImpl(avatarUrl);
        const buf = Buffer.from(await img.arrayBuffer());
        if (img.ok && buf.length > 0 && buf.length <= 1024 * 1024 && sniffImageType(buf) !== 'application/octet-stream') {
          fs.mkdirSync(path.dirname(this.avatarPath), { recursive: true });
          fs.writeFileSync(this.avatarPath, buf);
          this.accountAvatarUrl = avatarUrl;
        }
      } catch {
        // picture is optional; try again next time
      }
    }
    this._saveConfig();
    return this.getStatus();
  }

  start() {
    if (this.onBrainChange) return;
    // Who is signed in (name, picture) - refreshed in the background
    if (this.isConfigured()) {
      this.refreshProfile().catch(() => {});
    }
    this.onBrainChange = (evt) => {
      if (evt && evt.type === 'cloud-pull') return; // came from the cloud, nothing new to send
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

    // Periodic background pull/sync every 10 minutes so Google account cloud edits stay fresh
    if (!this.periodicTimer) {
      this.periodicTimer = setInterval(() => {
        if (this.autoSync && this.isConfigured() && !this.syncing) {
          this.syncNow().catch(() => {});
        }
        // Pick up a changed Google name or picture a few times a day
        const checked = this.accountCheckedAt ? Date.parse(this.accountCheckedAt) : 0;
        if (this.isConfigured() && Date.now() - checked > 6 * 60 * 60 * 1000) {
          this.refreshProfile().catch(() => {});
        }
      }, 10 * 60 * 1000);
      if (typeof this.periodicTimer.unref === 'function') {
        this.periodicTimer.unref();
      }
    }
  }

  stop() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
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
      if (this.syncing) {
        this.schedulePush(delayMs); // a sync is running and may have missed this change
        return;
      }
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

    const factsRaw = this.brain.db
      .prepare('SELECT id, category, fact_key, fact_value AS value, project_slug, source_ai, confidence, status, created_at, updated_at FROM user_facts')
      .all();
    const factsSeen = new Set();
    const facts = [];
    for (const f of factsRaw) {
      const cleanId = stripCloudUserPrefix(f.id);
      if (!cleanId || factsSeen.has(cleanId)) continue;
      factsSeen.add(cleanId);
      facts.push({ ...f, id: cleanId });
    }

    const convRows = this.brain.db
      .prepare('SELECT id, external_id, source AS source_ai, title, project_slug, summary, created_at, updated_at FROM conversations ORDER BY updated_at DESC')
      .all();
    const convSeen = new Set();
    const conversations = [];
    for (const c of convRows) {
      const cleanId = stripCloudUserPrefix(c.id);
      const dedupeKey = c.external_id ? `${c.source_ai}:${c.external_id}` : cleanId;
      if (!cleanId || convSeen.has(dedupeKey)) continue;
      convSeen.add(dedupeKey);
      const messages = this.brain.db
        .prepare('SELECT role, content, timestamp AS created_at FROM messages WHERE conversation_id = ? ORDER BY seq ASC')
        .all(c.id);
      conversations.push({ ...c, id: cleanId, messages });
    }

    const codeDecisions = this.brain.db
      .prepare('SELECT id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at FROM code_decisions')
      .all()
      .map((d) => ({ ...d, id: stripCloudUserPrefix(d.id) }));

    const codeCheckpoints = this.brain.db
      .prepare('SELECT id, project_slug, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, source_tool, trigger_kind, created_at FROM code_checkpoints')
      .all()
      .map((cp) => ({ ...cp, id: stripCloudUserPrefix(cp.id) }));

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      projects,
      notes,
      facts,
      conversations,
      codeDecisions,
      codeCheckpoints,
      deletions: this.brain.listDeletions(),
    };
  }

  /** Applies deletions made on other devices, unless the local copy was changed after them. */
  _applyDeletions(deletions) {
    let count = 0;
    for (const d of Array.isArray(deletions) ? deletions : []) {
      if (!d || !d.id || !Date.parse(d.deleted_at || '')) continue;
      const id = d.kind === 'note' ? String(d.id) : stripCloudUserPrefix(d.id);
      const table = {
        note: ['notes', 'path', 'updated_at'],
        fact: ['user_facts', 'id', 'updated_at'],
        codeDecision: ['code_decisions', 'id', 'updated_at'],
        codeCheckpoint: ['code_checkpoints', 'id', 'created_at'],
      }[d.kind];
      if (!table) continue;
      const row = this.brain.db.prepare(`SELECT ${table[2]} AS updated_at FROM ${table[0]} WHERE ${table[1]} = ?`).get(id);
      if (!row || (Date.parse(row.updated_at || '') || 0) > Date.parse(d.deleted_at)) continue;
      if (d.kind === 'note') {
        this.brain.trashNote(id, d.deleted_at);
      } else {
        this.brain.db.prepare(`DELETE FROM ${table[0]} WHERE ${table[1]} = ?`).run(id);
        this.brain.recordDeletion(d.kind, id, d.deleted_at);
      }
      count += 1;
    }
    return count;
  }

  /**
   * Merges a pulled cloud snapshot into the local BrainEngine (newer-timestamp wins, non-destructive).
   * @param {any} data
   */
  importSnapshot(data) {
    const applied = { projects: 0, notes: 0, facts: 0, conversations: 0, codeDecisions: 0, codeCheckpoints: 0, deleted: 0 };
    if (!data || typeof data !== 'object') return applied;

    applied.deleted = this._applyDeletions(data.deletions);

    // 1. Projects
    for (const p of data.projects || []) {
      if (!p.slug || !p.name) continue;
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
        applied.projects += 1;
      }
    }

    // 2. Notes (write if missing locally OR cloud updated_at is strictly newer than local)
    for (const n of data.notes || []) {
      const relPath = n.rel_path || n.path;
      if (!relPath || typeof n.content !== 'string') continue;
      if (this.brain.wasDeletedAfter('note', relPath, n.updated_at)) continue;
      const localRow = this.brain.db.prepare('SELECT updated_at, content_hash FROM notes WHERE path = ?').get(relPath);
      const cloudTime = Date.parse(n.updated_at || '') || 0;
      const localTime = localRow ? (Date.parse(localRow.updated_at || '') || 0) : 0;
      if (!localRow || (cloudTime > localTime + 1000 && n.content_hash !== localRow.content_hash)) {
        try {
          this.brain.saveNote({
            notePath: relPath,
            content: n.content,
            title: n.title || undefined,
            project: n.project_slug || undefined,
          });
          applied.notes += 1;
        } catch {
          // one note with an unusable path must not stop the rest of the restore
        }
      }
    }

    // 3. Facts (user_facts — normalize cloud user_id prefix to prevent duplicates)
    for (const f of data.facts || []) {
      const cleanFactId = stripCloudUserPrefix(f.id);
      if (!cleanFactId || !f.fact_key) continue;
      if (this.brain.wasDeletedAfter('fact', cleanFactId, f.updated_at)) continue;
      const existing = this.brain.db.prepare('SELECT updated_at FROM user_facts WHERE id = ?').get(cleanFactId);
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
          cleanFactId,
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

    // 4. Conversations (SQLite + FTS5 + Obsidian Markdown archive; deduplicate by clean ID or external_id)
    for (const c of data.conversations || []) {
      const cleanConvId = stripCloudUserPrefix(c.id);
      if (!cleanConvId) continue;
      const cleanSource = c.source_ai || c.source || 'manual';
      // Cloud copies made before the filters existed still carry "content_copy", layout code etc.
      const msgs = (Array.isArray(c.messages) ? c.messages : [])
        .map((m) => (cleanSource === 'manual' || !m || typeof m.content !== 'string'
          ? m
          : { ...m, content: cleanChatMessage(m.content, m.role) }))
        .filter((m) => m && (typeof m.content !== 'string' || m.content));
      let existing = this.brain.db.prepare('SELECT id, message_count, updated_at, note_path FROM conversations WHERE id = ?').get(cleanConvId);
      if (!existing && c.external_id) {
        existing = this.brain.db.prepare('SELECT id, message_count, updated_at, note_path FROM conversations WHERE source = ? AND external_id = ?').get(cleanSource, c.external_id);
      }
      const targetId = existing ? existing.id : cleanConvId;
      const cloudTime = Date.parse(c.updated_at || '') || 0;
      const localTime = existing ? (Date.parse(existing.updated_at || '') || 0) : 0;
      const shouldApply = !existing || msgs.length > (existing.message_count || 0) || cloudTime > localTime + 1000;

      if (shouldApply) {
        const cleanTitle = c.title || 'Sohbet';
        const projSlug = c.project_slug || 'genel';
        const createdAt = c.created_at || new Date().toISOString();
        const updatedAt = c.updated_at || createdAt;
        const datePrefix = String(createdAt).slice(0, 10) || new Date().toISOString().slice(0, 10);
        const safeSlug = String(cleanTitle).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || targetId.slice(-8);
        const noteRelPath = (existing && existing.note_path) || c.note_path || `03-Sohbet-Arsivi/${datePrefix}_${cleanSource}_${safeSlug}.md`;
        const acctEmail = this.accountEmail || c.account_email || '';

        this.brain.db.prepare(`
          INSERT INTO conversations (id, external_id, source, title, project_slug, summary, note_path, message_count, account_email, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            project_slug = excluded.project_slug,
            summary = excluded.summary,
            note_path = excluded.note_path,
            message_count = excluded.message_count,
            account_email = CASE WHEN excluded.account_email != '' THEN excluded.account_email ELSE conversations.account_email END,
            updated_at = excluded.updated_at
        `).run(
          targetId,
          c.external_id || null,
          cleanSource,
          cleanTitle,
          projSlug,
          c.summary || '',
          noteRelPath,
          msgs.length,
          acctEmail,
          createdAt,
          updatedAt
        );

        this.brain.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(targetId);
        this.brain.db.prepare('DELETE FROM messages_fts WHERE conversation_id = ?').run(targetId);
        const insMsg = this.brain.db.prepare(`
          INSERT OR IGNORE INTO messages (id, conversation_id, seq, role, content, timestamp)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        const insFts = this.brain.db.prepare('INSERT INTO messages_fts (conversation_id, role, content) VALUES (?, ?, ?)');
        msgs.forEach((m, idx) => {
          const role = m.role || 'user';
          const content = m.content || '';
          insMsg.run(`${targetId}-${idx}`, targetId, idx, role, content, m.created_at || m.timestamp || createdAt);
          insFts.run(targetId, role, content);
        });

        // Write Obsidian archive markdown if missing locally so cloud chats show up in Vault & Search
        if (!this.brain.readNote(noteRelPath) && msgs.length > 0) {
          const bodyLines = [
            `# ${cleanTitle}`,
            '',
            `- **Kaynak Yapay Zeka**: ${cleanSource}`,
            `- **Tarih**: ${datePrefix}`,
            `- **Mesaj Sayısı**: ${msgs.length}`,
            '',
            '## Sohbet Akışı',
            '',
          ];
          for (const m of msgs) {
            bodyLines.push(`### ${m.role === 'user' ? 'Sen' : cleanSource}`, String(m.content || '').trim(), '');
          }
          try {
            this.brain.saveNote({
              notePath: noteRelPath,
              title: cleanTitle,
              project: projSlug,
              content: bodyLines.join('\n'),
              tags: ['sohbet', cleanSource],
            });
          } catch {
            // non-fatal if vault note already indexed
          }
        }
        applied.conversations += 1;
      }
    }

    // 5. Code Decisions
    for (const d of data.codeDecisions || []) {
      const cleanDecId = stripCloudUserPrefix(d.id);
      if (!cleanDecId || !d.project_slug) continue;
      if (this.brain.wasDeletedAfter('codeDecision', cleanDecId, d.updated_at)) continue;
      const existing = this.brain.db.prepare('SELECT id FROM code_decisions WHERE id = ?').get(cleanDecId);
      if (!existing) {
        this.brain.db.prepare(`
          INSERT OR IGNORE INTO code_decisions (id, project_slug, kind, title, rationale, files_json, source_tool, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          cleanDecId,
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

    // 6. Code Checkpoints
    for (const cp of data.codeCheckpoints || []) {
      const cleanCpId = stripCloudUserPrefix(cp.id);
      if (!cleanCpId || !cp.project_slug) continue;
      if (this.brain.wasDeletedAfter('codeCheckpoint', cleanCpId, cp.created_at)) continue;
      const existing = this.brain.db.prepare('SELECT id FROM code_checkpoints WHERE id = ?').get(cleanCpId);
      if (!existing) {
        this.brain.db.prepare(`
          INSERT OR IGNORE INTO code_checkpoints (id, project_slug, trigger_kind, source_tool, summary, completed_json, next_steps_json, changed_files_json, open_blockers_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          cleanCpId,
          cp.project_slug,
          cp.trigger_kind || 'manual',
          cp.source_tool || 'claude-code',
          cp.summary || '',
          cp.completed_json || '[]',
          cp.next_steps_json || '[]',
          cp.changed_files_json || '[]',
          cp.open_blockers_json || '[]',
          cp.created_at || new Date().toISOString()
        );
        applied.codeCheckpoints += 1;
      }
    }

    // Another installation may have stored the same facts under its own ids
    if (applied.facts > 0 || applied.codeDecisions > 0) this.brain.mergeDuplicateMemory();

    if (
      applied.deleted > 0 ||
      applied.notes > 0 ||
      applied.facts > 0 ||
      applied.conversations > 0 ||
      applied.projects > 0 ||
      applied.codeDecisions > 0 ||
      applied.codeCheckpoints > 0
    ) {
      if (typeof this.brain.refreshCoreBrainFiles === 'function') {
        try {
          this.brain.refreshCoreBrainFiles();
          this.brain._resolveAllLinkTargets();
        } catch {
          // ignore
        }
      }
      this.brain.events.emit('change', { type: 'cloud-pull', applied });
    }
    return applied;
  }

  _rememberError(err) {
    const code = err && err.cause && err.cause.code ? err.cause.code : '';
    this.lastError = code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'SELF_SIGNED_CERT_IN_CHAIN'
      ? `SSL sertifikası doğrulanamadı (${code}). cPanel → SSL/TLS Status → Run AutoSSL çalıştırın.`
      : (err && err.message ? err.message : String(err));
    this.lastErrorCode = err && err.code && /^e2e-/.test(err.code) ? err.code : null;
    return syncError(this.lastErrorCode || 'sync-failed', this.lastError);
  }

  async _request(route, { method = 'GET', body } = {}) {
    const res = await this.fetchImpl(`${this.url}?route=${route}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${this.token}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try { data = await res.json(); } catch { data = {}; }
    if (!res.ok || data.ok === false) {
      throw syncError(data.code || (res.status === 404 ? 'not-found' : 'http'), data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  /** Stops with a clear message when this device and the cloud disagree about encryption. */
  _checkEncryptionMeta(meta) {
    if (meta && !this.e2eKey) {
      throw syncError('e2e-locked', 'Bulut yedeği şifreli. Açmak için şifreleme parolanı gir.');
    }
    if (!meta && this.e2eKey) {
      throw syncError('e2e-mismatch', 'Şifreleme bu cihazda açık ama bulut kasasında kapalı. Web sitesini (api.php) güncelle ya da burada şifrelemeyi kapat.');
    }
    if (meta && this.e2eKey && meta.salt !== this.e2eSalt) {
      throw syncError('e2e-locked', 'Şifreleme parolası başka bir cihazda değiştirildi. Yeni parolayla kilidi aç.');
    }
  }

  /** @param {{ rewrite?: boolean }} [options] rewrite: replace every cloud copy (used when encryption is turned on or off) */
  async pushBackup({ rewrite = false } = {}) {
    if (!this.isConfigured()) {
      throw new Error('Bulut yedekleme URL ve Sync Token ayarlanmamış');
    }
    if (this.syncing) return { ok: false, skipped: true };
    this.syncing = true;
    try {
      let snapshot = this.exportSnapshot();
      if (this.e2eKey) snapshot = await e2e.encryptSnapshot(this.e2eKey, snapshot);
      if (rewrite) snapshot.rewrite = true;
      const data = await this._request('sync/push', { method: 'POST', body: snapshot });
      this.lastPushAt = new Date().toISOString();
      this.lastError = null;
      this.lastErrorCode = null;
      this._saveConfig();
      return { ok: true, pushed: data.counts || {}, lastPushAt: this.lastPushAt, encrypted: Boolean(this.e2eKey) };
    } catch (err) {
      throw this._rememberError(err);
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
      let data = await this._request('sync/pull');
      this._checkEncryptionMeta(data.e2e || null);
      if (!this.e2eKey) data = this._dropUnreadable(data);
      if (this.e2eKey) {
        data = await e2e.decryptDeep(this.e2eKey, data);
        // The cloud keeps keyed hashes; compare against the plain hash this device uses.
        for (const n of data.notes || []) {
          if (typeof n.content === 'string') n.content_hash = crypto.createHash('sha256').update(n.content, 'utf8').digest('hex');
        }
      }
      const applied = this.importSnapshot(data);
      this.lastPullAt = new Date().toISOString();
      this.lastError = null;
      this.lastErrorCode = null;
      this._saveConfig();
      return { ok: true, applied, lastPullAt: this.lastPullAt };
    } catch (err) {
      throw this._rememberError(err);
    } finally {
      this.syncing = false;
    }
  }

  /** Without a key, encrypted items cannot be read: leave them out instead of importing ciphertext. */
  _dropUnreadable(data) {
    const hasCipher = (item) => Object.values(item || {}).some((v) => (
      e2e.isEncrypted(v) || (Array.isArray(v) && v.some((m) => m && e2e.isEncrypted(m.content)))
    ));
    const out = { ...data };
    for (const key of ['projects', 'notes', 'facts', 'conversations', 'codeDecisions', 'codeCheckpoints']) {
      if (Array.isArray(data[key])) out[key] = data[key].filter((item) => !hasCipher(item));
    }
    return out;
  }

  async _getEncryptionMeta() {
    try {
      const data = await this._request('sync/e2e');
      return data.e2e || null;
    } catch (err) {
      if (err.code === 'not-found') {
        throw syncError('e2e-unsupported', 'Web sitesindeki api.php şifrelemeyi desteklemiyor. Önce siteyi güncelle.');
      }
      throw err;
    }
  }

  /**
   * Turns on end-to-end encryption for this account's cloud backup and re-uploads
   * everything encrypted. Fails if another device already set a passphrase.
   */
  async enableEncryption(passphrase) {
    if (!this.isConfigured()) throw syncError('not-configured', 'Önce bulut yedeğini bağla');
    if (String(passphrase || '').length < MIN_PASSPHRASE_LENGTH) {
      throw syncError('e2e-weak', `Parola en az ${MIN_PASSPHRASE_LENGTH} karakter olmalı`);
    }
    const existing = await this._getEncryptionMeta();
    if (existing) {
      throw syncError('e2e-exists', 'Bulut yedeği zaten şifreli. Mevcut parolayla kilidi aç.');
    }
    // Bring cloud-only changes down first, while both sides are still readable.
    await this.pullBackup();
    const salt = e2e.newSalt();
    const key = await e2e.deriveKey(passphrase, salt, e2e.DEFAULT_ITERATIONS);
    const check = await e2e.makeCheck(key);
    await this._request('sync/e2e', { method: 'POST', body: { salt, iterations: e2e.DEFAULT_ITERATIONS, check } });
    this.e2eKey = key;
    this.e2eSalt = salt;
    this._saveConfig();
    const pushed = await this._pushWhenIdle({ rewrite: true });
    return { ok: true, pushed: pushed.pushed, status: this.getStatus() };
  }

  /** Unlocks an encrypted cloud backup on this device with the existing passphrase. */
  async unlockEncryption(passphrase) {
    if (!this.isConfigured()) throw syncError('not-configured', 'Önce bulut yedeğini bağla');
    const meta = await this._getEncryptionMeta();
    let key;
    try {
      key = await e2e.unlock(passphrase, meta);
    } catch (err) {
      throw syncError(err.code, err.code === 'e2e-wrong-passphrase' ? 'Şifreleme parolası yanlış' : 'Bu bulut yedeği şifreli değil');
    }
    this.e2eKey = key;
    this.e2eSalt = meta.salt;
    this.lastError = null;
    this.lastErrorCode = null;
    this._saveConfig();
    const result = await this.syncNow();
    return { ...result, status: this.getStatus() };
  }

  /** Waits for a background sync to finish, so a rewrite push is never skipped. */
  async _pushWhenIdle(options) {
    for (let i = 0; i < 120 && this.syncing; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return this.pushBackup(options);
  }

  /** Turns encryption off: the cloud copy is uploaded again as readable text. */
  async disableEncryption() {
    if (!this.isConfigured()) throw syncError('not-configured', 'Önce bulut yedeğini bağla');
    if (!this.e2eKey) throw syncError('e2e-locked', 'Şifrelemeyi kapatmak için önce kilidi aç');
    await this.pullBackup();
    await this._request('sync/e2e', { method: 'DELETE' });
    this.e2eKey = '';
    this.e2eSalt = '';
    this._saveConfig();
    const pushed = await this._pushWhenIdle({ rewrite: true });
    return { ok: true, pushed: pushed.pushed, status: this.getStatus() };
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
