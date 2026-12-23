'use strict';

(() => {
  const { icon } = window.CVIcons;
  const i18n = window.OBI18n;
  const t = i18n.t;

  const VIEW_NAMES = ['editor', 'chats', 'memory', 'code', 'security'];

  const state = {
    view: 'editor',
    editorMode: 'preview',
    theme: localStorage.getItem('ob_cloud_theme') || 'dark',
    csrfToken: null,
    activeProject: 'all',
    chatSourceFilter: 'all',
    chatQuery: '',
    factQuery: '',
    selectedChatId: null,
    currentNotePath: '',
    dirty: false,
    data: {
      lastSyncAt: null,
      projects: [],
      notes: [],
      facts: [],
      conversations: [],
      codeDecisions: [],
      codeCheckpoints: [],
    },
    security: {
      totpEnabled: false,
      passwordHashed: false,
      sessions: [],
      auditLogs: [],
    },
  };

  function el(id) {
    return document.getElementById(id);
  }

  function hydrateIcons() {
    document.querySelectorAll('[data-icon]').forEach((node) => {
      const name = node.getAttribute('data-icon');
      const size = Number(node.getAttribute('data-size') || 15);
      node.innerHTML = icon(name, size);
    });
  }

  function showToast(msg) {
    const t = el('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => t.classList.add('hidden'), 2800);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtDate(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleString(i18n.locale, { dateStyle: 'short', timeStyle: 'short' });
    } catch {
      return iso;
    }
  }

  // ---------------------------------------------------------------------------
  // End-to-end encryption: the key lives only in this tab (sessionStorage).
  // ---------------------------------------------------------------------------
  const E2E_STORAGE_KEY = 'omnibase-e2e';
  const E2E_BODY_FIELDS = { note: ['title', 'content'], fact: ['value'] };

  function loadStoredE2EKey() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(E2E_STORAGE_KEY) || 'null');
      if (saved && saved.key && saved.salt) {
        state.e2eKey = saved.key;
        state.e2eSalt = saved.salt;
      }
    } catch {
      // ignore
    }
  }

  function forgetE2EKey() {
    state.e2eKey = null;
    state.e2eSalt = null;
    try { sessionStorage.removeItem(E2E_STORAGE_KEY); } catch { /* ignore */ }
  }

  /** Shows the passphrase screen and resolves with the key once it is right. */
  function askE2EPassphrase(meta) {
    return new Promise((resolve) => {
      el('app-shell').classList.add('hidden');
      el('mobile-bottom-nav').classList.add('hidden');
      el('e2e-gate').classList.remove('hidden');
      const input = el('e2e-passphrase');
      const errEl = el('e2e-error');
      const btn = el('e2e-submit-btn');
      setTimeout(() => input.focus(), 60);
      el('e2e-form').onsubmit = async (e) => {
        e.preventDefault();
        errEl.classList.add('hidden');
        if (!window.OmniE2E || !(window.crypto && window.crypto.subtle)) {
          errEl.textContent = t('e2eUnsupported');
          errEl.classList.remove('hidden');
          return;
        }
        btn.disabled = true;
        const label = btn.textContent;
        btn.textContent = t('e2eUnlocking');
        try {
          const key = await window.OmniE2E.unlock(input.value, meta);
          state.e2eKey = key;
          state.e2eSalt = meta.salt;
          try { sessionStorage.setItem(E2E_STORAGE_KEY, JSON.stringify({ key, salt: meta.salt })); } catch { /* ignore */ }
          input.value = '';
          el('e2e-gate').classList.add('hidden');
          showAppShell();
          resolve(key);
        } catch (err) {
          errEl.textContent = err.code === 'e2e-wrong-passphrase' ? t('e2eWrong') : err.message;
          errEl.classList.remove('hidden');
        } finally {
          btn.disabled = false;
          btn.textContent = label;
        }
      };
    });
  }

  async function encryptBody(route, body) {
    const fields = E2E_BODY_FIELDS[route];
    if (!state.e2eKey || !fields || !body) return body;
    const out = { ...body };
    for (const f of fields) {
      if (typeof out[f] === 'string' && out[f] !== '') out[f] = await window.OmniE2E.encryptString(state.e2eKey, out[f]);
    }
    return out;
  }

  async function api(route, opts = {}) {
    const method = opts.method || 'GET';
    const headers = {};
    if (opts.body) headers['Content-Type'] = 'application/json';
    if (opts.body && method === 'POST') opts = { ...opts, body: await encryptBody(route, opts.body) };
    if (state.csrfToken && method !== 'GET') {
      headers['X-CSRF-Token'] = state.csrfToken;
    }
    const url = `/api.php?route=${encodeURIComponent(route)}${opts.qs ? '&' + opts.qs : ''}`;
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json();
    if (res.status === 401 && route !== 'auth/login' && route !== 'auth/status') {
      showAuthGate();
      throw new Error(t('sessionExpired'));
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (state.e2eKey && !opts.raw) return window.OmniE2E.decryptDeep(state.e2eKey, data);
    return data;
  }

  // XSS-safe lightweight Markdown renderer
  function renderMarkdown(md) {
    const raw = String(md || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
    const codeBlocks = [];
    let safe = raw.replace(/```([\w-]*)\r?\n([\s\S]*?)```/g, (_, _lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre><code>${escapeHtml(code.trimEnd())}</code></pre>`);
      return `@@CODEBLOCK_${idx}@@`;
    });

    const lines = safe.split(/\r?\n/);
    const out = [];
    let inList = false;

    const inlineFmt = (txt) => {
      let s = escapeHtml(txt);
      s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      s = s.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, label) => {
        return `<span class="wikilink" data-wikilink="${target}">${label || target}</span>`; // already escaped above
      });
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      return s;
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^@@CODEBLOCK_\d+@@$/.test(trimmed)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push(trimmed);
        continue;
      }
      if (/^###\s+/.test(trimmed)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push(`<h3>${inlineFmt(trimmed.replace(/^###\s+/, ''))}</h3>`);
      } else if (/^##\s+/.test(trimmed)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push(`<h2>${inlineFmt(trimmed.replace(/^##\s+/, ''))}</h2>`);
      } else if (/^#\s+/.test(trimmed)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push(`<h1>${inlineFmt(trimmed.replace(/^#\s+/, ''))}</h1>`);
      } else if (/^>\s?/.test(trimmed)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push(`<blockquote>${inlineFmt(trimmed.replace(/^>\s?/, ''))}</blockquote>`);
      } else if (/^[-*]\s+/.test(trimmed)) {
        if (!inList) { out.push('<ul>'); inList = true; }
        out.push(`<li>${inlineFmt(trimmed.replace(/^[-*]\s+/, ''))}</li>`);
      } else if (trimmed === '') {
        if (inList) { out.push('</ul>'); inList = false; }
      } else {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push(`<p>${inlineFmt(line)}</p>`);
      }
    }
    if (inList) out.push('</ul>');

    let html = out.join('\n');
    codeBlocks.forEach((block, idx) => {
      html = html.replace(`@@CODEBLOCK_${idx}@@`, () => block);
    });
    return html || `<p class="muted-xs">${escapeHtml(t('noteEmpty'))}</p>`;
  }

  function setMobileDrawer(open) {
    const shell = el('app-shell');
    const backdrop = el('mobile-backdrop');
    shell.classList.toggle('mobile-drawer-open', Boolean(open));
    backdrop.classList.toggle('hidden', !open);
  }

  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('ob_cloud_theme', theme);
    const btn = el('btn-theme-toggle');
    if (btn) btn.innerHTML = icon(theme === 'dark' ? 'sun' : 'moon', 14);
  }

  function switchView(viewName) {
    state.view = viewName;
    setMobileDrawer(false);
    el('app-shell').setAttribute('data-view', viewName);
    document.querySelectorAll('button[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === viewName);
    });
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('active', v.id === `view-${viewName}`);
    });
    el('view-title').textContent = VIEW_NAMES.includes(viewName) ? t(`view.${viewName}`) : 'OmniBase';
    el('topbar-editor-actions').classList.toggle('hidden', viewName !== 'editor');
    if (viewName === 'security') loadSecurityOverview();
  }

  function setEditorMode(mode) {
    state.editorMode = mode;
    const body = el('editor-body');
    body.classList.remove('mode-preview', 'mode-split', 'mode-edit');
    body.classList.add(`mode-${mode}`);
    document.querySelectorAll('[data-editor-mode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.editorMode === mode);
    });
  }

  function matchesProject(item) {
    if (state.activeProject === 'all') return true;
    return (item.project_slug || 'genel') === state.activeProject;
  }

  function renderSidebar() {
    el('nav-badge-notes').textContent = String(state.data.notes.length);
    el('nav-badge-chats').textContent = String(state.data.conversations.length);
    el('nav-badge-facts').textContent = String(state.data.facts.length);
    el('nav-badge-code').textContent = String(state.data.codeDecisions.length + state.data.codeCheckpoints.length);

    el('sync-status-text').textContent = state.data.lastSyncAt
      ? t('backupAt', { date: fmtDate(state.data.lastSyncAt) })
      : t('cloudBackup');

    // Projects list
    const projBox = el('projects-list');
    projBox.innerHTML = '';
    const allBtn = document.createElement('button');
    allBtn.className = `tree-item${state.activeProject === 'all' ? ' active' : ''}`;
    allBtn.innerHTML = `${icon('folder', 13)}<span>${escapeHtml(t('allProjects'))}</span>`;
    allBtn.onclick = () => { state.activeProject = 'all'; renderAllViews(); };
    projBox.appendChild(allBtn);

    for (const p of state.data.projects) {
      const btn = document.createElement('button');
      btn.className = `tree-item${state.activeProject === p.slug ? ' active' : ''}`;
      btn.innerHTML = `${icon('folder', 13)}<span>${escapeHtml(p.name)}</span>`;
      btn.onclick = () => { state.activeProject = p.slug; renderAllViews(); };
      projBox.appendChild(btn);
    }

    // Folder tree for notes
    const treeBox = el('file-tree');
    treeBox.innerHTML = '';
    const notes = state.data.notes.filter(matchesProject);
    const folders = new Map();
    for (const n of notes) {
      const parts = String(n.rel_path || '').split('/');
      const folder = parts.length > 1 ? parts[0] : t('rootFolder');
      if (!folders.has(folder)) folders.set(folder, []);
      folders.get(folder).push(n);
    }

    for (const [folderName, list] of folders.entries()) {
      const fBtn = document.createElement('div');
      fBtn.className = 'tree-folder-btn';
      fBtn.innerHTML = `${icon('folder-open', 13)}<span>${escapeHtml(folderName)}</span>`;
      treeBox.appendChild(fBtn);

      const childWrap = document.createElement('div');
      childWrap.className = 'tree-children';
      for (const n of list) {
        const item = document.createElement('button');
        item.className = `tree-item${state.currentNotePath === n.rel_path ? ' active' : ''}`;
        item.innerHTML = `${icon('file-text', 12)}<span>${escapeHtml(n.title || n.rel_path)}</span>`;
        item.onclick = () => {
          switchView('editor');
          openNote(n.rel_path);
        };
        childWrap.appendChild(item);
      }
      treeBox.appendChild(childWrap);
    }
  }

  async function openNote(relPath) {
    try {
      const res = await api('note', { qs: `path=${encodeURIComponent(relPath)}` });
      const n = res.note;
      state.currentNotePath = n.rel_path;
      state.dirty = false;
      el('note-title-input').value = n.title || '';
      el('note-path-label').textContent = n.rel_path;
      el('md-editor').value = n.content || '';
      el('md-preview').innerHTML = renderMarkdown(n.content || '');
      el('note-dirty-indicator').classList.add('hidden');
      renderSidebar();
    } catch (err) {
      showToast(err.message);
    }
  }

  function startNewNote() {
    switchView('editor');
    setEditorMode('edit');
    state.currentNotePath = '';
    state.dirty = true;
    el('note-title-input').value = '';
    el('note-path-label').textContent = t('newNotePath');
    el('md-editor').value = '';
    el('md-preview').innerHTML = '';
    el('note-dirty-indicator').classList.remove('hidden');
    el('note-title-input').focus();
  }

  // With encryption on, the server only sees the sealed title, so a new note's file name is made here.
  // If a note with that name exists, the server picks a free one (is_new) and returns it.
  function newNotePathFromTitle(title) {
    const map = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', Ç: 'C', Ğ: 'G', İ: 'I', Ö: 'O', Ş: 'S', Ü: 'U' };
    const slug = String(title || '').replace(/[çğıöşüÇĞİÖŞÜ]/g, (ch) => map[ch])
      .replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
    return `04-Bilgi-Bankasi/${slug || `not-${Date.now()}`}.md`;
  }

  async function saveCurrentNote() {
    try {
      const title = el('note-title-input').value.trim();
      const content = el('md-editor').value;
      const isNew = !state.currentNotePath;
      const relPath = state.currentNotePath || newNotePathFromTitle(title);
      const res = await api('note', {
        method: 'POST',
        body: {
          rel_path: relPath,
          is_new: isNew,
          title,
          content,
          project_slug: state.activeProject === 'all' ? '' : state.activeProject,
        },
      });
      state.currentNotePath = res.rel_path;
      state.dirty = false;
      el('note-path-label').textContent = res.rel_path;
      el('note-dirty-indicator').classList.add('hidden');
      el('md-preview').innerHTML = renderMarkdown(content);
      showToast(t('noteSaved'));
      await loadBootstrap();
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderChats() {
    const box = el('chats-list');
    const q = state.chatQuery.toLowerCase();
    const items = state.data.conversations.filter((c) => {
      if (!matchesProject(c)) return false;
      if (state.chatSourceFilter !== 'all' && (c.source_ai || '') !== state.chatSourceFilter) return false;
      if (q && !`${c.title} ${c.summary}`.toLowerCase().includes(q)) return false;
      return true;
    });
    box.innerHTML = '';
    if (!items.length) {
      box.innerHTML = `<div class="empty-state">${escapeHtml(t('noChats'))}</div>`;
      return;
    }
    for (const c of items) {
      const row = document.createElement('div');
      row.className = `chat-row${state.selectedChatId === c.id ? ' active' : ''}`;
      const src = ['chatgpt', 'gemini', 'claude'].includes(c.source_ai) ? c.source_ai : 'manual';
      row.innerHTML = `
        <div class="chat-row-title">${escapeHtml(c.title || t('chatFallback'))}</div>
        <div class="chat-row-meta">
          <span class="ai-dot ${src}"></span>
          <span>${escapeHtml(src)}</span>
          <span>·</span>
          <span>${escapeHtml(fmtDate(c.updated_at))}</span>
        </div>
      `;
      row.onclick = () => openChat(c.id);
      box.appendChild(row);
    }
  }

  async function openChat(id) {
    try {
      state.selectedChatId = id;
      renderChats();
      const res = await api('conversation', { qs: `id=${encodeURIComponent(id)}` });
      const c = res.conversation;
      el('chat-detail-empty').classList.add('hidden');
      el('chat-detail-view').classList.remove('hidden');
      el('view-chats').querySelector('.split-layout').classList.add('chat-open');
      el('chat-detail-title').textContent = c.title || t('chatFallback');
      el('chat-detail-meta').textContent = `${c.source_ai || 'ai'} · ${c.project_slug || 'genel'} · ${fmtDate(c.updated_at)}`;
      const msgBox = el('chat-detail-messages');
      msgBox.innerHTML = '';
      for (const m of c.messages || []) {
        const div = document.createElement('div');
        div.className = `chat-msg role-${m.role === 'user' ? 'user' : 'assistant'}`;
        div.innerHTML = `
          <div class="chat-msg-role">${escapeHtml(m.role || 'user')}</div>
          <div class="chat-msg-body">${escapeHtml(m.content || '')}</div>
        `;
        msgBox.appendChild(div);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderFacts() {
    const box = el('facts-container');
    const q = state.factQuery.toLowerCase();
    const items = state.data.facts.filter((f) => {
      if (!matchesProject(f)) return false;
      if (q && !`${f.category} ${f.fact_key} ${f.value}`.toLowerCase().includes(q)) return false;
      return true;
    });
    box.innerHTML = '';
    if (!items.length) {
      box.innerHTML = `<div class="empty-state">${escapeHtml(t('noFacts'))}</div>`;
      return;
    }
    for (const f of items) {
      const card = document.createElement('div');
      card.className = 'fact-card';
      card.innerHTML = `
        <div class="fact-meta">
          <span class="cat-tag">${escapeHtml(f.category)}</span>
          <span>${escapeHtml(f.source_ai || 'manual')} · ${escapeHtml(fmtDate(f.updated_at))}</span>
        </div>
        <div class="fact-val">${escapeHtml(f.value)}</div>
      `;
      box.appendChild(card);
    }
  }

  function renderCode() {
    const decBox = el('code-decisions-list');
    const cpBox = el('code-checkpoints-list');
    const decs = state.data.codeDecisions.filter(matchesProject);
    const cps = state.data.codeCheckpoints.filter(matchesProject);

    decBox.innerHTML = decs.length ? '' : `<div class="empty-state">${escapeHtml(t('noDecisions'))}</div>`;
    for (const d of decs) {
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = `
        <div class="fact-meta">
          <span class="cat-tag">${escapeHtml(d.kind)}</span>
          <span>${escapeHtml(d.project_slug)} · ${escapeHtml(fmtDate(d.updated_at))}</span>
        </div>
        <div class="card-heading">${escapeHtml(d.title)}</div>
        <div class="muted-xs">${escapeHtml(d.rationale || '')}</div>
      `;
      decBox.appendChild(card);
    }

    cpBox.innerHTML = cps.length ? '' : `<div class="empty-state">${escapeHtml(t('noCheckpoints'))}</div>`;
    for (const cp of cps) {
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = `
        <div class="fact-meta">
          <span class="cat-tag">${escapeHtml(cp.project_slug)}</span>
          <span>${escapeHtml(cp.source_tool || 'manual')} · ${escapeHtml(fmtDate(cp.created_at))}</span>
        </div>
        <div class="card-sub-body">${escapeHtml(cp.summary || '')}</div>
      `;
      cpBox.appendChild(card);
    }
  }

  async function loadSecurityOverview() {
    try {
      const sec = await api('security/overview');
      state.security = sec;
      el('nav-badge-sessions').textContent = String((sec.sessions || []).length);

      el('security-badges').innerHTML = `
        <div class="sec-badge">
          <div class="sec-badge-title">${escapeHtml(t('passwordStorage'))}</div>
          <div class="sec-badge-val ${sec.passwordHashed ? '' : 'warn'}">${sec.passwordHashed ? 'Bcrypt / Argon2 Hash' : escapeHtml(t('hashRecommended'))}</div>
        </div>
        <div class="sec-badge">
          <div class="sec-badge-title">${escapeHtml(t('sessionProtection'))}</div>
          <div class="sec-badge-val">HttpOnly + SameSite=Strict</div>
        </div>
        <div class="sec-badge">
          <div class="sec-badge-title">CSRF &amp; Brute-Force</div>
          <div class="sec-badge-val">${escapeHtml(t('bruteActive'))}</div>
        </div>
        <div class="sec-badge">
          <div class="sec-badge-title">Google OAuth</div>
          <div class="sec-badge-val ${sec.googleEnabled ? '' : 'warn'}">${escapeHtml(sec.googleEnabled ? t('active') : t('configurable'))}</div>
        </div>
      `;

      const urlEl = el('sec-sync-url');
      const tokEl = el('sec-sync-token');
      if (urlEl) urlEl.textContent = sec.syncUrl || 'https://omnibase.com.tr/api.php';
      if (tokEl) tokEl.textContent = sec.syncToken || '';

      const sessBox = el('sessions-list');
      sessBox.innerHTML = '';
      for (const s of sec.sessions || []) {
        const row = document.createElement('div');
        row.className = 'card';
        row.innerHTML = `
          <div class="fact-meta">
            <span class="cat-tag">${escapeHtml(s.current ? t('thisDevice') : t('otherDevice'))}</span>
            <span>${escapeHtml(t('sessionMeta', { ip: s.ip, date: fmtDate(s.lastSeenAt) }))}</span>
          </div>
          <div class="muted-xs mt-6">${escapeHtml(s.ua)}</div>
        `;
        sessBox.appendChild(row);
      }

      const logBox = el('audit-log-list');
      logBox.innerHTML = '';
      for (const l of sec.auditLogs || []) {
        const row = document.createElement('div');
        row.className = 'card';
        row.innerHTML = `
          <div class="fact-meta">
            <span class="cat-tag">${escapeHtml(l.event_type)}</span>
            <span>IP: ${escapeHtml(l.ip_masked)} · ${escapeHtml(fmtDate(l.created_at))}</span>
          </div>
          <div class="muted-xs mt-4">${escapeHtml(l.detail || '')}</div>
        `;
        logBox.appendChild(row);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderAllViews() {
    renderSidebar();
    renderChats();
    renderFacts();
    renderCode();
  }

  async function loadBootstrap() {
    let res = await api('bootstrap', { raw: true });
    const meta = res.e2e || null;
    if (meta) {
      if (!state.e2eKey || state.e2eSalt !== meta.salt) {
        forgetE2EKey();
        await askE2EPassphrase(meta);
      }
      try {
        res = { ...(await window.OmniE2E.decryptDeep(state.e2eKey, { ...res, e2e: null })), e2e: meta };
      } catch {
        forgetE2EKey();
        showToast(t('e2eDamaged'));
        return loadBootstrap();
      }
    } else if (state.e2eKey) {
      // Encryption was turned off from the desktop app.
      forgetE2EKey();
    }
    state.data = res;
    renderAllViews();
    if (!state.currentNotePath && state.data.notes.length > 0) {
      await openNote(state.data.notes[0].rel_path);
    }
  }

  function openPalette() {
    el('palette-modal').classList.remove('hidden');
    el('palette-input').value = '';
    renderPaletteResults('');
    setTimeout(() => el('palette-input').focus(), 40);
  }

  function renderPaletteResults(q) {
    const query = q.trim().toLowerCase();
    const box = el('palette-results');
    box.innerHTML = '';
    const hits = [];
    for (const n of state.data.notes) {
      if (!query || `${n.title} ${n.rel_path}`.toLowerCase().includes(query)) {
        hits.push({ type: t('paletteNote'), label: n.title || n.rel_path, sub: n.rel_path, onClick: () => { switchView('editor'); openNote(n.rel_path); } });
      }
    }
    for (const c of state.data.conversations) {
      if (!query || `${c.title} ${c.summary}`.toLowerCase().includes(query)) {
        hits.push({ type: t('paletteChat'), label: c.title || t('chatFallback'), sub: c.source_ai || '', onClick: () => { switchView('chats'); openChat(c.id); } });
      }
    }
    for (const item of hits.slice(0, 20)) {
      const div = document.createElement('div');
      div.className = 'palette-item';
      div.innerHTML = `<span>${escapeHtml(item.label)}</span><span class="cat-tag">${escapeHtml(item.type)}</span>`;
      div.onclick = () => {
        el('palette-modal').classList.add('hidden');
        item.onClick();
      };
      box.appendChild(div);
    }
  }

  function showAuthGate(totpRequired = false) {
    el('app-shell').classList.add('hidden');
    el('mobile-bottom-nav').classList.add('hidden');
    el('auth-gate').classList.remove('hidden');
    el('auth-totp-wrap').classList.toggle('hidden', !totpRequired);
    setTimeout(() => el('auth-password').focus(), 60);
  }

  function showAppShell() {
    el('auth-gate').classList.add('hidden');
    el('app-shell').classList.remove('hidden');
    el('mobile-bottom-nav').classList.remove('hidden');
  }

  function wireEvents() {
    document.querySelectorAll('button[data-view]').forEach((b) => {
      b.onclick = () => switchView(b.dataset.view);
    });
    document.querySelectorAll('[data-editor-mode]').forEach((b) => {
      b.onclick = () => setEditorMode(b.dataset.editorMode);
    });
    el('btn-toggle-left').onclick = () => {
      const shell = el('app-shell');
      if (window.innerWidth <= 820) {
        setMobileDrawer(!shell.classList.contains('mobile-drawer-open'));
      } else {
        shell.classList.toggle('left-collapsed');
      }
    };
    el('mobile-backdrop').onclick = () => setMobileDrawer(false);
    el('btn-theme-toggle').onclick = () => applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    el('btn-refresh').onclick = () => loadBootstrap().then(() => showToast(t('backupRefreshed'))).catch((e) => showToast(e.message));
    el('btn-new-note').onclick = startNewNote;
    el('btn-lang').onclick = () => {
      if (state.dirty && !confirm(t('confirmLangDirty'))) return;
      i18n.toggle();
    };
    el('btn-save-note').onclick = saveCurrentNote;
    el('btn-palette').onclick = openPalette;

    el('md-editor').oninput = () => {
      state.dirty = true;
      el('note-dirty-indicator').classList.remove('hidden');
      el('md-preview').innerHTML = renderMarkdown(el('md-editor').value);
    };
    el('note-title-input').oninput = () => {
      state.dirty = true;
      el('note-dirty-indicator').classList.remove('hidden');
    };

    el('chat-search-input').oninput = (e) => { state.chatQuery = e.target.value; renderChats(); };
    document.querySelectorAll('[data-chat-source]').forEach((b) => {
      b.onclick = () => {
        state.chatSourceFilter = b.dataset.chatSource;
        document.querySelectorAll('[data-chat-source]').forEach((x) => x.classList.toggle('active', x === b));
        renderChats();
      };
    });
    el('btn-chat-back').onclick = () => {
      el('view-chats').querySelector('.split-layout').classList.remove('chat-open');
    };

    el('fact-search-input').oninput = (e) => { state.factQuery = e.target.value; renderFacts(); };
    el('btn-toggle-fact-form').onclick = () => el('fact-form').classList.toggle('hidden');
    el('fact-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('fact', {
          method: 'POST',
          body: {
            category: el('fact-category').value,
            value: el('fact-value-input').value.trim(),
            project_slug: state.activeProject === 'all' ? '' : state.activeProject,
          },
        });
        el('fact-value-input').value = '';
        el('fact-form').classList.add('hidden');
        showToast(t('factAdded'));
        await loadBootstrap();
      } catch (err) {
        showToast(err.message);
      }
    };

    el('btn-logout').onclick = async () => {
      try { await api('auth/logout', { method: 'POST' }); } catch { /* ignore */ }
      forgetE2EKey();
      state.csrfToken = null;
      window.location.href = '/';
    };

    el('btn-logout-all').onclick = async () => {
      if (!confirm(t('confirmLogoutAll'))) return;
      try {
        await api('auth/logout-all', { method: 'POST' });
        forgetE2EKey();
        state.csrfToken = null;
        window.location.href = '/';
      } catch (err) {
        showToast(err.message);
      }
    };

    const copyTokBtn = el('btn-copy-sync-token');
    if (copyTokBtn) {
      copyTokBtn.onclick = async () => {
        const tok = el('sec-sync-token').textContent.trim();
        if (!tok) return;
        await navigator.clipboard.writeText(tok);
        showToast(t('tokenCopied'));
      };
    }

    const rotateTokBtn = el('btn-rotate-sync-token');
    if (rotateTokBtn) {
      rotateTokBtn.onclick = async () => {
        if (!confirm(t('confirmRotate'))) return;
        try {
          const res = await api('auth/rotate-token', { method: 'POST' });
          el('sec-sync-token').textContent = res.syncToken;
          showToast(t('tokenRotated'));
        } catch (err) {
          showToast(err.message);
        }
      };
    }

    el('palette-modal').onclick = (e) => {
      if (e.target === el('palette-modal')) el('palette-modal').classList.add('hidden');
    };
    el('palette-input').oninput = (e) => renderPaletteResults(e.target.value);

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openPalette();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && state.view === 'editor') {
        e.preventDefault();
        saveCurrentNote();
      } else if (e.key === 'Escape') {
        el('palette-modal').classList.add('hidden');
      }
    });

    el('auth-form').onsubmit = async (e) => {
      e.preventDefault();
      const errEl = el('auth-error');
      const btn = el('auth-submit-btn');
      errEl.classList.add('hidden');
      btn.disabled = true;
      try {
        const res = await api('auth/login', {
          method: 'POST',
          body: {
            password: el('auth-password').value,
            totp: el('auth-totp').value.trim(),
          },
        });
        state.csrfToken = res.csrfToken;
        el('auth-password').value = '';
        el('auth-totp').value = '';
        showAppShell();
        await Promise.all([loadBootstrap(), loadSecurityOverview()]);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    };
  }

  async function boot() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    hydrateIcons();
    const langBtn = el('btn-lang');
    langBtn.textContent = t('langToggle');
    langBtn.title = t('langToggleTitle');
    langBtn.setAttribute('aria-label', t('langToggleTitle'));
    applyTheme(state.theme);
    wireEvents();
    loadStoredE2EKey();

    const status = await api('auth/status');
    if (status.authenticated && status.user.adminOnly) {
      window.location.replace('/admin');
    } else if (status.authenticated) {
      state.csrfToken = status.csrfToken;
      el('nav-admin').classList.toggle('hidden', !status.user.isAdmin);
      el('announcement').textContent = status.announcement || '';
      el('announcement').classList.toggle('hidden', !status.announcement);
      showAppShell();
      await Promise.all([loadBootstrap(), loadSecurityOverview()]);
    } else {
      window.location.href = '/';
    }
  }

  boot().catch((err) => {
    showAuthGate();
    showToast(err.message);
  });
})();
