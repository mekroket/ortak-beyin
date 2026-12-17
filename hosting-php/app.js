'use strict';

(() => {
  const state = {
    tab: 'notes',
    theme: localStorage.getItem('ob_cloud_theme') || 'dark',
    project: 'all',
    query: '',
    data: {
      lastSyncAt: null,
      projects: [],
      notes: [],
      facts: [],
      conversations: [],
      codeDecisions: [],
      codeCheckpoints: [],
    },
    editingPath: '',
  };

  function el(id) {
    return document.getElementById(id);
  }

  function toast(msg) {
    const t = el('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add('hidden'), 2600);
  }

  async function api(route, opts = {}) {
    const url = `/api.php?route=${encodeURIComponent(route)}${opts.qs ? '&' + opts.qs : ''}`;
    const res = await fetch(url, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json();
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function fmtDate(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleString('tr-TR', { dateStyle: 'short', timeStyle: 'short' });
    } catch {
      return iso;
    }
  }

  function matchesFilter(item, textFields) {
    if (state.project !== 'all' && (item.project_slug || 'genel') !== state.project) {
      return false;
    }
    if (!state.query) return true;
    const q = state.query.toLowerCase();
    return textFields.some((f) => String(f || '').toLowerCase().includes(q));
  }

  function renderProjects() {
    const sel = el('project-filter');
    const prev = state.project;
    sel.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = 'all';
    allOpt.textContent = 'Tüm Projeler';
    sel.appendChild(allOpt);
    for (const p of state.data.projects) {
      const o = document.createElement('option');
      o.value = p.slug;
      o.textContent = p.name;
      sel.appendChild(o);
    }
    sel.value = prev;
  }

  function renderNotes() {
    const list = el('notes-list');
    const items = state.data.notes.filter((n) => matchesFilter(n, [n.title, n.rel_path, n.project_slug]));
    el('count-notes').textContent = String(items.length);
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<div class="empty-state">Henüz not yok veya eşleşen sonuç bulunamadı.</div>';
      return;
    }
    for (const n of items) {
      const card = document.createElement('div');
      card.className = 'card';
      const title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = n.title || n.rel_path;
      const meta = document.createElement('div');
      meta.className = 'card-meta';
      meta.textContent = `${n.project_slug || 'genel'} · ${n.rel_path} · ${fmtDate(n.updated_at)}`;
      card.appendChild(title);
      card.appendChild(meta);
      card.onclick = () => openNote(n.rel_path);
      list.appendChild(card);
    }
  }

  async function openNote(relPath) {
    try {
      const res = await api('note', { qs: `path=${encodeURIComponent(relPath)}` });
      const n = res.note;
      state.editingPath = n.rel_path;
      el('note-title-input').value = n.title || '';
      el('note-path-meta').textContent = n.rel_path;
      el('note-content-input').value = n.content || '';
      el('notes-list').classList.add('hidden');
      el('note-editor-panel').classList.remove('hidden');
    } catch (err) {
      toast(err.message);
    }
  }

  function renderChats() {
    const list = el('chats-list');
    const items = state.data.conversations.filter((c) => matchesFilter(c, [c.title, c.summary, c.source_ai]));
    el('count-chats').textContent = String(items.length);
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<div class="empty-state">Yedeklenmiş sohbet bulunamadı.</div>';
      return;
    }
    for (const c of items) {
      const card = document.createElement('div');
      card.className = 'card';
      const title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = c.title || 'Sohbet';
      const meta = document.createElement('div');
      meta.className = 'card-meta';
      meta.textContent = `${c.source_ai || 'ai'} · ${c.project_slug || 'genel'} · ${fmtDate(c.updated_at)}`;
      card.appendChild(title);
      card.appendChild(meta);
      card.onclick = () => openChat(c.id);
      list.appendChild(card);
    }
  }

  async function openChat(id) {
    try {
      const res = await api('conversation', { qs: `id=${encodeURIComponent(id)}` });
      const c = res.conversation;
      el('chat-detail-title').textContent = c.title || 'Sohbet';
      const box = el('chat-messages');
      box.innerHTML = '';
      for (const m of c.messages || []) {
        const div = document.createElement('div');
        div.className = 'msg';
        const role = document.createElement('div');
        role.className = 'msg-role';
        role.textContent = m.role || 'user';
        const txt = document.createElement('div');
        txt.className = 'msg-text';
        txt.textContent = m.content || '';
        div.appendChild(role);
        div.appendChild(txt);
        box.appendChild(div);
      }
      el('chats-list').classList.add('hidden');
      el('chat-detail-panel').classList.remove('hidden');
    } catch (err) {
      toast(err.message);
    }
  }

  function renderFacts() {
    const list = el('facts-list');
    const items = state.data.facts.filter((f) => matchesFilter(f, [f.category, f.fact_key, f.value]));
    el('count-facts').textContent = String(items.length);
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<div class="empty-state">Henüz hafıza kaydı yok.</div>';
      return;
    }
    for (const f of items) {
      const card = document.createElement('div');
      card.className = 'card';
      const meta = document.createElement('div');
      meta.className = 'card-meta';
      meta.textContent = `${f.category} · ${f.project_slug || 'genel'} · ${f.source_ai || 'manual'}`;
      const body = document.createElement('div');
      body.className = 'card-body';
      body.textContent = f.value;
      card.appendChild(meta);
      card.appendChild(body);
      list.appendChild(card);
    }
  }

  function renderCode() {
    const list = el('code-list');
    const decisions = state.data.codeDecisions.filter((d) => matchesFilter(d, [d.title, d.rationale, d.project_slug]));
    const checkpoints = state.data.codeCheckpoints.filter((c) => matchesFilter(c, [c.summary, c.project_slug]));
    el('count-code').textContent = String(decisions.length + checkpoints.length);
    list.innerHTML = '';
    if (!decisions.length && !checkpoints.length) {
      list.innerHTML = '<div class="empty-state">Yedeklenmiş kod kararı veya checkpoint yok.</div>';
      return;
    }
    for (const d of decisions) {
      const card = document.createElement('div');
      card.className = 'card';
      const title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = `[${d.kind}] ${d.title}`;
      const meta = document.createElement('div');
      meta.className = 'card-meta';
      meta.textContent = `${d.project_slug} · ${d.source_tool || 'manual'} · ${fmtDate(d.updated_at)}`;
      const body = document.createElement('div');
      body.className = 'card-body';
      body.textContent = d.rationale || '';
      card.appendChild(title);
      card.appendChild(meta);
      card.appendChild(body);
      list.appendChild(card);
    }
    for (const cp of checkpoints) {
      const card = document.createElement('div');
      card.className = 'card';
      const title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = `Checkpoint (${cp.project_slug})`;
      const meta = document.createElement('div');
      meta.className = 'card-meta';
      meta.textContent = `${cp.source_tool || 'manual'} · ${fmtDate(cp.created_at)}`;
      const body = document.createElement('div');
      body.className = 'card-body';
      body.textContent = cp.summary || '';
      card.appendChild(title);
      card.appendChild(meta);
      card.appendChild(body);
      list.appendChild(card);
    }
  }

  function renderAll() {
    renderProjects();
    renderNotes();
    renderChats();
    renderFacts();
    renderCode();
    const pill = el('sync-status-pill');
    pill.textContent = state.data.lastSyncAt ? `Son yedek: ${fmtDate(state.data.lastSyncAt)}` : 'Bulut Yedek';
  }

  async function loadData() {
    const res = await api('bootstrap');
    state.data = res;
    renderAll();
  }

  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab}`));
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    el('note-editor-panel').classList.add('hidden');
    el('notes-list').classList.remove('hidden');
    el('chat-detail-panel').classList.add('hidden');
    el('chats-list').classList.remove('hidden');
  }

  function applyTheme(t) {
    state.theme = t;
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem('ob_cloud_theme', t);
  }

  async function ensureLogin() {
    const status = await api('auth/status');
    if (status.authenticated) {
      el('btn-logout').classList.remove('hidden');
      return true;
    }
    el('auth-overlay').classList.remove('hidden');
    return new Promise((resolve) => {
      el('auth-form').onsubmit = async (e) => {
        e.preventDefault();
        el('auth-error').classList.add('hidden');
        try {
          await api('auth/login', { method: 'POST', body: { password: el('auth-password').value } });
          el('auth-overlay').classList.add('hidden');
          el('btn-logout').classList.remove('hidden');
          resolve(true);
        } catch (err) {
          el('auth-error').textContent = err.message;
          el('auth-error').classList.remove('hidden');
        }
      };
    });
  }

  function wire() {
    document.querySelectorAll('.nav-btn').forEach((b) => {
      b.onclick = () => switchTab(b.dataset.tab);
    });
    el('search-input').oninput = (e) => { state.query = e.target.value.trim(); renderAll(); };
    el('project-filter').onchange = (e) => { state.project = e.target.value; renderAll(); };
    el('btn-refresh').onclick = () => loadData().then(() => toast('Güncellendi')).catch((e) => toast(e.message));
    el('btn-theme').onclick = () => applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    el('btn-logout').onclick = async () => {
      await api('auth/logout', { method: 'POST' });
      location.reload();
    };
    el('btn-new-note').onclick = () => {
      state.editingPath = '';
      el('note-title-input').value = '';
      el('note-path-meta').textContent = 'Yeni mobil not (bilgisayara otomatik çekilir)';
      el('note-content-input').value = '';
      el('notes-list').classList.add('hidden');
      el('note-editor-panel').classList.remove('hidden');
    };
    el('btn-note-back').onclick = () => {
      el('note-editor-panel').classList.add('hidden');
      el('notes-list').classList.remove('hidden');
    };
    el('btn-note-save').onclick = async () => {
      try {
        await api('note', {
          method: 'POST',
          body: {
            rel_path: state.editingPath,
            title: el('note-title-input').value.trim(),
            content: el('note-content-input').value,
            project_slug: state.project === 'all' ? '' : state.project,
          },
        });
        toast('Not buluta kaydedildi');
        el('note-editor-panel').classList.add('hidden');
        el('notes-list').classList.remove('hidden');
        await loadData();
      } catch (err) {
        toast(err.message);
      }
    };
    el('btn-chat-back').onclick = () => {
      el('chat-detail-panel').classList.add('hidden');
      el('chats-list').classList.remove('hidden');
    };
    el('btn-new-fact').onclick = () => el('fact-form').classList.toggle('hidden');
    el('fact-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('fact', {
          method: 'POST',
          body: {
            category: el('fact-category').value,
            value: el('fact-value').value.trim(),
            project_slug: state.project === 'all' ? '' : state.project,
          },
        });
        el('fact-value').value = '';
        el('fact-form').classList.add('hidden');
        toast('Bilgi buluta eklendi');
        await loadData();
      } catch (err) {
        toast(err.message);
      }
    };
  }

  async function boot() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    applyTheme(state.theme);
    wire();
    await ensureLogin();
    await loadData();
  }

  boot().catch((err) => toast(err.message));
})();
