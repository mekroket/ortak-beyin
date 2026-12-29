'use strict';

(() => {
  const { icon } = window.CVIcons;
  const i18n = window.OBI18n;
  const T = i18n.t;

  const VIEW_TITLES = {
    assistant: T('Assistant Chat'),
    flow: T('Memory Flow'),
    editor: T('Notes'),
    digest: T('Summary & Reminders'),
    chats: T('Chats'),
    memory: T('Learned Memory'),
    graph: T('Knowledge Graph'),
    code: T('Code Projects'),
    datasets: T('Datasets (Dataset Hub)'),
    downloads: T('Downloads'),
    connect: T('Settings'),
  };

  const CATEGORY_TITLES = {
    kimlik: T('Identity & Profile'),
    teknoloji: T('Technology & AI'),
    tercih: T('Preferences'),
    kisit: T('Constraints & Rules'),
    hedef: T('Goals'),
    karar: T('Decisions Made'),
    genel: T('General'),
  };

  const state = {
    view: 'assistant',
    editorMode: 'preview',
    theme: localStorage.getItem('cv_theme') || 'dark',
    activeProject: 'all',
    collapsedFolders: new Set(),
    currentNotePath: '00-Merkez-Beyin/Ortak-Hafiza-Ozeti.md',
    currentNoteRaw: '',
    openTabs: [],
    dirty: false,
    projects: [],
    notes: [],
    treeFolders: {},
    conversations: [],
    chatSourceFilter: 'all',
    selectedChatId: null,
    assistantSessions: [],
    assistantActiveSessionId: null,
    assistantActiveSession: null,
    assistantStatus: null,
    assistantSending: false,
    accountFirstName: '',
    facts: [],
    factStatusFilter: 'active',
    paletteIndex: 0,
    graphData: { nodes: [], edges: [] },
    graphSimNodes: [],
    graphEdges: [],
    graphTransform: { x: 0, y: 0, k: 1 },
    graphTargetTransform: null,
    graphHoveredId: null,
    graphSelectedNode: null,
    graphFilterKind: null,
    graphSettingsOpen: false,
    graphAlpha: 0,
    graphAnimId: null,
    graphSettings: {
      showChats: true,
      showOrphans: true,
      showTemplates: false,
      showArrows: true,
      repulsion: 5600,
      linkDist: 230,
    },
    codeProjects: [],
    selectedCodeSlug: null,
    codeSubTab: 'overview',
    codeDetail: null,
    codeSelectedBudget: 700,
    setupInfoCache: null,
    flowData: null,
    flowSelectedNode: 'vault',
    deferredPwaPrompt: null,
    autostartSupported: false,
    autostartEnabled: false,
    datasets: [],
    selectedDatasetId: 'conversations',
    dsOffset: 0,
    dsLimit: 50,
    dsCurrentResult: null,
    hfConfig: null,
  };

  // ---------------------------------------------------------------------------
  // API & Utilities
  // ---------------------------------------------------------------------------
  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      if (data.code) err.code = data.code;
      throw err;
    }
    return data;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function hydrateIcons() {
    document.querySelectorAll('[data-icon]').forEach((el) => {
      const name = el.getAttribute('data-icon');
      const size = Number(el.getAttribute('data-size') || 15);
      el.innerHTML = icon(name, size);
    });
    document.querySelectorAll('[data-nodi]').forEach((el) => { el.innerHTML = nodiSpot('idle', Number(el.dataset.nodi)); });
  }

  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    localStorage.setItem('cv_theme', state.theme);
    const themeBtn = document.getElementById('btn-theme-toggle');
    if (themeBtn) {
      const label = state.theme === 'dark' ? T('Switch to Light') : T('Switch to Dark');
      themeBtn.innerHTML = `${icon(state.theme === 'dark' ? 'sun' : 'moon', 14)}<span>${escapeHtml(label)}</span>`;
    }
    if (state.view === 'graph') {
      drawGraph();
      scheduleGraphFrame();
    }
  }

  let toastTimer = null;
  /** Nodi pops up in the corner and says `msg`; `mood` is one of the moods in nodi.js */
  function showToast(msg, mood = 'talk', durationMs = mood === 'oops' ? 5500 : 3600) {
    const el = document.getElementById('toast');
    el.innerHTML = `
      <div class="nodi-bubble"><span class="toast-name">Nodi</span>${escapeHtml(msg)}</div>
      <button type="button" class="nodi-btn" title="${escapeHtml(T('Meet Nodi'))}" aria-label="${escapeHtml(T('Meet Nodi'))}">${window.nodi(mood, 3)}</button>
    `;
    el.querySelector('.nodi-btn').onclick = openNodiDialog;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), durationMs);
  }

  // ---------------------------------------------------------------------------
  // Nodi, the mascot: a click makes it react and tell something about itself
  // ---------------------------------------------------------------------------
  const NODI_TRICKS = ['wave', 'love', 'wink', 'party', 'ask'];
  const NODI_LINES = [
    "Hi, I'm Nodi! I look after your memory: your chats, notes and decisions, all in one place.",
    'Look at the OmniBase logo: its three nodes are my head and my two feet.',
    'When a light walks between my nodes, I am thinking.',
    'When something is saved to your memory, I jump for joy.',
    'If I am asleep, OmniBase is closed. Open the app and I wake up.',
    'The messages in the bottom right corner come from me too.',
  ];
  let nodiClicks = 0;
  let nodiLastClick = 0;

  function nodiSpot(mood, pixel) {
    return `<span class="nodi-spot" data-mood="${mood}" data-pixel="${pixel}"><button type="button" class="nodi-btn" title="Nodi" aria-label="Nodi">${window.nodi(mood, pixel)}</button><span class="nodi-say" aria-live="polite"></span></span>`;
  }

  function nodiSay(spot, mood, line) {
    const btn = spot.querySelector('.nodi-btn');
    const say = spot.querySelector('.nodi-say');
    const { pixel } = spot.dataset;
    btn.innerHTML = window.nodi(mood, pixel);
    say.innerHTML = `<div class="nodi-bubble">${escapeHtml(line)}<button type="button">${escapeHtml(T('Meet Nodi'))}</button></div>`;
    say.querySelector('button').onclick = openNodiDialog;
    clearTimeout(spot.nodiMoodTimer);
    clearTimeout(spot.nodiSayTimer);
    spot.nodiMoodTimer = setTimeout(() => { btn.innerHTML = window.nodi(spot.dataset.mood, pixel); }, 2800);
    const hush = () => {
      if (say.matches(':hover, :focus-within')) spot.nodiSayTimer = setTimeout(hush, 1500);
      else say.innerHTML = '';
    };
    spot.nodiSayTimer = setTimeout(hush, 7000);
  }

  function onNodiClick(spot) {
    const now = Date.now();
    nodiClicks = now - nodiLastClick < 700 ? nodiClicks + 1 : 1;
    nodiLastClick = now;
    if (document.body.classList.contains('is-offline')) return nodiSay(spot, spot.dataset.mood, T('Zzz... OmniBase is closed. Open the app and I wake up.'));
    if (nodiClicks >= 5) return nodiSay(spot, 'dizzy', T('Whoa, slow down, I am getting dizzy!'));
    const turn = Number(localStorage.getItem('cv_nodi_turn')) || 0;
    localStorage.setItem('cv_nodi_turn', String(turn + 1));
    nodiSay(spot, NODI_TRICKS[turn % NODI_TRICKS.length], T(NODI_LINES[turn % NODI_LINES.length]));
  }

  /** The very first time, Nodi introduces itself without being asked */
  function introduceNodiOnce() {
    if (localStorage.getItem('cv_nodi_turn')) return;
    setTimeout(() => {
      const spot = document.querySelector('.ob-welcome-hero .nodi-spot');
      if (spot && spot.offsetParent && !localStorage.getItem('cv_nodi_turn')) onNodiClick(spot);
    }, 1500);
  }

  function openNodiDialog() {
    const moods = [
      ['idle', 'Waiting', 'Nothing to do right now. It blinks and looks around.'],
      ['think', 'Thinking', 'The assistant is preparing your answer.'],
      ['saved', 'Saved', 'Something new is in your memory.'],
      ['talk', 'Has news', 'It tells you what just happened.'],
      ['wink', 'Copied', 'The text is on your clipboard.'],
      ['search', 'Searching', 'Nothing matched your search or filter.'],
      ['ask', 'Needs you', 'A reminder is due, or a question is waiting.'],
      ['oops', 'Problem', 'Something went wrong. It tells you what.'],
      ['party', 'Celebrating', 'OmniBase was updated.'],
      ['sleep', 'Asleep', 'OmniBase is closed. It wakes up when you open the app.'],
    ];
    document.getElementById('nodi-modal-body').innerHTML = `
      <div class="nodi-intro">
        ${window.nodi('wave', 7)}
        <div>
          <p>${escapeHtml(T('Nodi is the memory keeper of OmniBase. It gathers your ChatGPT, Gemini and Claude chats, your notes and your decisions in one place.'))}</p>
          <p>${escapeHtml(T('Its name comes from "node": its head and two feet are the three nodes of the logo.'))}</p>
          <p class="muted">${escapeHtml(T('Click it wherever you see it. It has a few more tricks.'))}</p>
        </div>
      </div>
      <div class="nodi-moods">
        ${moods.map(([mood, name, text]) => `<div class="nodi-mood">${window.nodi(mood, 3)}<div><strong>${escapeHtml(T(name))}</strong><span>${escapeHtml(T(text))}</span></div></div>`).join('')}
      </div>
    `;
    document.getElementById('nodi-modal').classList.remove('hidden');
    document.getElementById('nodi-modal-close').focus();
  }

  function closeNodiDialog() {
    document.getElementById('nodi-modal').classList.add('hidden');
    document.getElementById('nodi-modal-body').innerHTML = '';
  }

  function sourceTagHtml(source) {
    const src = ['chatgpt', 'gemini', 'claude'].includes(source) ? source : 'manual';
    const label = src === 'chatgpt' ? 'ChatGPT' : src === 'gemini' ? 'Gemini' : src === 'claude' ? 'Claude' : T('Manual');
    return `<span class="source-tag"><span class="source-dot src-${src}"></span><span>${label}</span></span>`;
  }

  function parseClientFrontmatter(raw) {
    const norm = String(raw || '').replace(/\r\n/g, '\n');
    const m = norm.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
    if (!m) return { props: {}, body: norm };
    const props = {};
    for (const line of m[1].split('\n')) {
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (kv) props[kv[1]] = kv[2].trim();
    }
    return { props, body: norm.slice(m[0].length) };
  }

  // ---------------------------------------------------------------------------
  // Markdown Renderer (Strips AUTO markers visually only; preserves raw text)
  // ---------------------------------------------------------------------------
  function renderMarkdown(raw, options = {}) {
    const { body } = parseClientFrontmatter(raw);
    const cleanedBody = body
      .replace(/<!--\s*AUTO:(?:START|END):[A-Za-z0-9_-]+\s*-->\n?/g, '')
      .replace(/<brain_update>([\s\S]*?)<\/brain_update>/gi, '');

    const lines = cleanedBody.split('\n');
    const out = [];
    let inCode = false;
    let codeBuf = [];
    let inList = false;
    let inTable = false;
    let tableRows = [];
    let headingIdx = 0;

    const flushList = () => {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
    };

    const flushTable = () => {
      if (!inTable || tableRows.length === 0) {
        inTable = false;
        tableRows = [];
        return;
      }
      let html = '<table><thead><tr>';
      tableRows[0].forEach((h) => { html += `<th>${inlineFormat(h)}</th>`; });
      html += '</tr></thead><tbody>';
      for (let i = 1; i < tableRows.length; i++) {
        if (tableRows[i].every((c) => /^:?-+:?$/.test(c.trim()))) continue;
        html += '<tr>';
        tableRows[i].forEach((c) => { html += `<td>${inlineFormat(c)}</td>`; });
        html += '</tr>';
      }
      html += '</tbody></table>';
      out.push(html);
      inTable = false;
      tableRows = [];
    };

    function inlineFormat(text) {
      let s = escapeHtml(text);
      s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      s = s.replace(/\[\[([^\[\]]+)\]\]/g, (_m, inner) => {
        const [targetPart, alias] = inner.split('|');
        const target = targetPart.split('#')[0].trim();
        const label = (alias || targetPart).trim();
        return `<a class="wikilink" data-target="${target}">${label}</a>`; // already escaped above
      });
      s = s.replace(/(^|\s)#([\p{L}\p{N}_\-/]+)/gu, '$1<span class="tag-inline">#$2</span>');
      return s;
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.trim().startsWith('```')) {
        flushList();
        flushTable();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          out.push(`<div class="code-block-wrap"><button class="code-copy-inline" type="button">${T('Copy')}</button><pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre></div>`);
          inCode = false;
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }

      if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
        flushList();
        inTable = true;
        tableRows.push(line.trim().slice(1, -1).split('|').map((c) => c.trim()));
        continue;
      } else {
        flushTable();
      }

      const calloutM = line.match(/^>\s*\[!([A-Z]+)\]\s*(.*)$/i);
      if (calloutM) {
        flushList();
        const title = calloutM[2] || calloutM[1];
        const bodyLines = [];
        while (i + 1 < lines.length && lines[i + 1].startsWith('>')) {
          i++;
          bodyLines.push(lines[i].replace(/^>\s?/, ''));
        }
        out.push(`<div class="callout"><div class="callout-title">${escapeHtml(title)}</div><div>${inlineFormat(bodyLines.join(' '))}</div></div>`);
        continue;
      }

      const hM = line.match(/^(#{1,6})\s+(.+)$/);
      if (hM) {
        flushList();
        const idAttr = options.addHeadingIds ? ` data-hidx="${headingIdx++}"` : '';
        out.push(`<h${hM[1].length}${idAttr}>${inlineFormat(hM[2])}</h${hM[1].length}>`);
        continue;
      }

      const taskM = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/);
      if (taskM) {
        if (!inList) { out.push('<ul>'); inList = true; }
        const checked = taskM[1].toLowerCase() === 'x' ? 'checked' : '';
        const disabled = options.readOnlyTasks ? 'disabled' : '';
        out.push(`<li class="task-row"><input type="checkbox" class="task-chk" data-line="${i}" ${checked} ${disabled} /><span>${inlineFormat(taskM[2])}</span></li>`);
        continue;
      }

      const liM = line.match(/^\s*[-*]\s+(.*)$/);
      if (liM) {
        if (!inList) { out.push('<ul>'); inList = true; }
        out.push(`<li>${inlineFormat(liM[1])}</li>`);
        continue;
      }

      flushList();
      if (line.trim() !== '') {
        out.push(`<p>${inlineFormat(line)}</p>`);
      }
    }

    flushList();
    flushTable();
    return out.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Navigation & Sidebar
  // ---------------------------------------------------------------------------
  function setMobileDrawer(open) {
    const shell = document.getElementById('app-shell');
    const backdrop = document.getElementById('mobile-backdrop');
    if (!shell || !backdrop) return;
    shell.classList.toggle('mobile-drawer-open', Boolean(open));
    backdrop.classList.toggle('hidden', !open);
  }

  function switchView(viewName) {
    state.view = viewName;
    setMobileDrawer(false);
    document.getElementById('app-shell').setAttribute('data-view', viewName);
    document.querySelectorAll('button[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === viewName);
    });
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('active', v.id === `view-${viewName}`);
    });

    const isEditor = viewName === 'editor';
    document.getElementById('open-tabs-bar').classList.toggle('hidden', !isEditor);
    document.getElementById('view-title').classList.toggle('hidden', isEditor);
    document.getElementById('topbar-editor-actions').classList.toggle('hidden', !isEditor);
    document.getElementById('topbar-other-actions').classList.toggle('hidden', isEditor);
    document.getElementById('view-title').textContent = VIEW_TITLES[viewName] || '';

    if (viewName === 'graph') {
      loadAndRenderGraph();
    } else if (state.graphAnimId) {
      cancelAnimationFrame(state.graphAnimId);
      state.graphAnimId = null;
    }
    if (viewName === 'assistant') loadAssistantView();
    if (viewName === 'flow') loadMemoryFlowView();
    if (viewName === 'editor' && !state.currentNoteRaw && state.currentNotePath) {
      openNote(state.currentNotePath).catch(() => {});
    }
    if (viewName === 'digest') loadDigestView();
    if (viewName === 'chats') loadChats();
    if (viewName === 'memory') loadFacts();
    if (viewName === 'code') loadCodeProjects();
    if (viewName === 'datasets') loadDatasetsHub();
    if (viewName === 'downloads') loadDownloadsView();
    if (viewName === 'connect') loadConnectTab();
  }

  async function refreshAllSidebarData() {
    const [projRes, treeRes, statsRes] = await Promise.all([
      api('/api/projects'),
      api('/api/tree'),
      api('/api/stats'),
    ]);
    state.projects = projRes.projects || [];
    state.treeFolders = treeRes.folders || {};
    state.notes = treeRes.notes || [];

    document.getElementById('nav-badge-notes').textContent = statsRes.notesCount || 0;
    const tasksBadge = document.getElementById('nav-badge-tasks');
    if (tasksBadge) tasksBadge.textContent = statsRes.openTasksCount || 0;
    document.getElementById('nav-badge-chats').textContent = statsRes.conversationsCount || 0;
    document.getElementById('nav-badge-facts').textContent = statsRes.activeFactsCount || 0;
    const codeBadge = document.getElementById('nav-badge-code');
    if (codeBadge) {
      const openQ = statsRes.openCodeQuestionsCount || 0;
      const cnt = statsRes.codeProjectsCount || 0;
      codeBadge.textContent = openQ > 0 ? `${cnt} · ${openQ}?` : `${cnt}`;
      codeBadge.classList.toggle('has-alert', openQ > 0);
      codeBadge.title = openQ > 0 ? T('{n} open AI questions awaiting an answer', { n: openQ }) : T('{n} code projects', { n: cnt });
    }
    document.getElementById('stats-mini').textContent = `${statsRes.notesCount}`;

    renderSidebarProjects();
    renderVaultTree();
    populateProjectSelects();
    refreshDownloadsBadge();
  }

  function renderSidebarProjects() {
    const list = document.getElementById('sidebar-projects');
    list.innerHTML = '';

    const allRow = document.createElement('button');
    allRow.className = `proj-row ${state.activeProject === 'all' ? 'active' : ''}`;
    allRow.innerHTML = `<span class="proj-dot" style="background:var(--text-muted)"></span><span class="proj-row-name">${T('All Projects')}</span>`;
    allRow.onclick = () => selectActiveProject('all');
    list.appendChild(allRow);

    for (const p of state.projects) {
      const row = document.createElement('button');
      row.className = `proj-row ${state.activeProject === p.slug ? 'active' : ''}`;
      const total = p.noteCount + p.conversationCount;
      row.innerHTML = `
        <span class="proj-dot" style="background:${escapeHtml(p.color || '#9a968e')}"></span>
        <span class="proj-row-name">${escapeHtml(p.name)}</span>
        <span class="nav-count">${total}</span>
      `;
      row.onclick = () => selectActiveProject(p.slug);
      list.appendChild(row);
    }
  }

  function selectActiveProject(slug) {
    state.activeProject = slug;
    renderSidebarProjects();
    renderVaultTree();
    if (state.view === 'chats') loadChats();
    if (state.view === 'memory') loadFacts();
    if (state.view === 'graph') loadAndRenderGraph();
  }

  function populateProjectSelects() {
    const selects = [
      document.getElementById('ctx-project-select'),
      document.getElementById('import-project-select'),
      document.getElementById('doc-project-select'),
    ];
    for (const sel of selects) {
      if (!sel) continue;
      const prev = sel.value;
      const isImport = sel.id === 'import-project-select';
      const isDoc = sel.id === 'doc-project-select';
      // Documents go to the General project unless another one is picked.
      if (isDoc) sel.innerHTML = '';
      else sel.innerHTML = `<option value="${isImport ? '' : 'all'}">${isImport ? T('Pick project automatically') : T('All Projects')}</option>`;
      for (const p of state.projects) {
        const opt = document.createElement('option');
        opt.value = p.slug;
        opt.textContent = p.name;
        sel.appendChild(opt);
      }
      if (prev) sel.value = prev;
      else if (isDoc) sel.value = 'genel';
    }
  }

  function renderVaultTree() {
    const container = document.getElementById('vault-tree');
    container.innerHTML = '';

    const folderLabels = {
      '00-Merkez-Beyin': T('Central Brain'),
      '01-Gunluk-Notlar': T('Daily Notes'),
      '02-Projeler': T('Projects'),
      '03-Sohbet-Arsivi': T('Chat Archive'),
      '04-Bilgi-Bankasi': T('Knowledge Base'),
      '05-Sablonlar': T('Templates'),
    };

    for (const [folder, items] of Object.entries(state.treeFolders)) {
      const filtered = state.activeProject === 'all'
        ? items
        : items.filter((n) => n.projectSlug === state.activeProject || folder === '00-Merkez-Beyin');

      if (filtered.length === 0 && state.activeProject !== 'all') continue;

      const collapsed = state.collapsedFolders.has(folder);
      const grp = document.createElement('div');
      grp.className = 'folder-group';
      const titleEl = document.createElement('div');
      titleEl.className = 'folder-title';
      titleEl.innerHTML = `
        ${icon(collapsed ? 'chevron-right' : 'chevron-down', 12)}
        <span class="folder-title-name">${escapeHtml(folderLabels[folder] || folder)}</span>
        <span class="muted-xs">${filtered.length}</span>
      `;
      const listEl = document.createElement('div');
      if (collapsed) listEl.classList.add('hidden');

      titleEl.onclick = () => {
        if (state.collapsedFolders.has(folder)) state.collapsedFolders.delete(folder);
        else state.collapsedFolders.add(folder);
        renderVaultTree();
      };

      for (const n of filtered) {
        const item = document.createElement('div');
        item.className = `tree-item ${n.path === state.currentNotePath ? 'active' : ''}`;
        item.innerHTML = `${icon('file-text', 12)}<span>${escapeHtml(n.title || n.path.split('/').pop())}</span>`;
        item.title = n.path;
        item.onclick = () => openNote(n.path);
        listEl.appendChild(item);
      }
      grp.append(titleEl, listEl);
      container.appendChild(grp);
    }
  }

  // ---------------------------------------------------------------------------
  // Notes View: Open Tabs, Clean Reading & Writing, Inspector
  // ---------------------------------------------------------------------------
  function renderOpenTabs() {
    const bar = document.getElementById('open-tabs-bar');
    bar.innerHTML = state.openTabs.map((t) => `
      <div class="note-tab ${t.path === state.currentNotePath ? 'active' : ''}" data-path="${escapeHtml(t.path)}">
        <span class="note-tab-title">${escapeHtml(t.title)}</span>
        ${state.openTabs.length > 1 ? `<button class="note-tab-close" data-close="${escapeHtml(t.path)}" title="${T('Close')}">${icon('close', 11)}</button>` : ''}
      </div>
    `).join('');

    bar.querySelectorAll('.note-tab').forEach((tab) => {
      tab.onclick = (e) => {
        if (e.target.closest('.note-tab-close')) return;
        openNote(tab.dataset.path);
      };
    });
    bar.querySelectorAll('.note-tab-close').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const closePath = btn.dataset.close;
        state.openTabs = state.openTabs.filter((t) => t.path !== closePath);
        if (state.currentNotePath === closePath && state.openTabs.length > 0) {
          openNote(state.openTabs[state.openTabs.length - 1].path);
        } else {
          renderOpenTabs();
        }
      };
    });
  }

  function setEditorMode(mode) {
    state.editorMode = mode;
    document.getElementById('editor-panes').className = `mode-${mode}`;
    document.getElementById('md-format-bar').classList.toggle('hidden', mode === 'preview');
    document.getElementById('btn-toggle-edit-label').textContent = mode === 'preview' ? T('Edit') : T('Read');
    document.getElementById('btn-toggle-edit').classList.toggle('active', mode === 'edit');
    document.getElementById('btn-split-mode').classList.toggle('active', mode === 'split');
    if (mode !== 'preview') {
      document.getElementById('md-editor').focus();
    }
  }

  async function openNote(relPath) {
    if (state.dirty && state.currentNotePath) {
      await saveCurrentNote(true);
    }
    const note = await api(`/api/notes?path=${encodeURIComponent(relPath)}`);
    state.currentNotePath = note.path;
    state.currentNoteRaw = note.content;
    state.dirty = false;

    if (!state.openTabs.some((t) => t.path === note.path)) {
      state.openTabs.push({ path: note.path, title: note.title });
      if (state.openTabs.length > 7) state.openTabs.shift();
    } else {
      const tab = state.openTabs.find((t) => t.path === note.path);
      if (tab) tab.title = note.title;
    }

    const saveBadge = document.getElementById('editor-save-state');
    saveBadge.textContent = '';
    saveBadge.classList.remove('dirty');
    document.getElementById('md-editor').value = note.content;

    renderOpenTabs();
    renderPreviewAndMeta(note);
    renderVaultTree();
    switchView('editor');
    await loadInspector(note.path);
  }

  function renderPreviewAndMeta(note) {
    const raw = document.getElementById('md-editor').value;
    document.getElementById('md-preview').innerHTML = renderMarkdown(raw, { addHeadingIds: true });

    const { props, body } = parseClientFrontmatter(raw);
    const propsRow = document.getElementById('doc-props-row');
    const parts = [];
    const projSlug = note?.projectSlug || props.project || 'genel';
    parts.push(`<span>${escapeHtml(state.currentNotePath)}</span>`);
    parts.push(`<span>${T('Project')}: <b>${escapeHtml(projSlug)}</b></span>`);
    for (const t of (note?.tags || [])) {
      parts.push(`<span class="tag-inline">#${escapeHtml(t)}</span>`);
    }
    propsRow.innerHTML = parts.join('<span>·</span>');

    const words = (body.trim().match(/\S+/g) || []).length;
    document.getElementById('status-words').textContent = T('{n} words', { n: words });
  }

  async function loadInspector(relPath) {
    try {
      const meta = await api(`/api/notes/meta?path=${encodeURIComponent(relPath)}`);
      const linkTotal = (meta.backlinks?.length || 0) + (meta.unlinkedMentions?.length || 0);
      document.getElementById('btn-right-label').textContent = linkTotal > 0 ? T('Links · {n}', { n: linkTotal }) : T('Links');

      const blEl = document.getElementById('inspector-backlinks');
      blEl.innerHTML = meta.backlinks.length
        ? meta.backlinks.map((b) => `<div class="insp-item" data-path="${escapeHtml(b.path)}">${icon('link', 12)}<span>${escapeHtml(b.title)}</span></div>`).join('')
        : '<div class="muted-xs">' + escapeHtml(T('No backlinks')) + '</div>';

      const unEl = document.getElementById('inspector-unlinked');
      unEl.innerHTML = meta.unlinkedMentions.length
        ? meta.unlinkedMentions.map((u) => `
            <div class="insp-mention">
              <div><b>${escapeHtml(u.title)}</b></div>
              <div class="muted-xs">...${escapeHtml(u.snippet)}...</div>
              <button class="btn btn-sm link-mention-btn" data-src="${escapeHtml(u.path)}" data-target="${escapeHtml(u.targetName)}">${T('Link')}</button>
            </div>`).join('')
        : '<div class="muted-xs">' + escapeHtml(T('No mentions')) + '</div>';

      const outEl = document.getElementById('inspector-outline');
      outEl.innerHTML = meta.headings.length
        ? meta.headings.map((h, idx) => `<div class="insp-item outline-jump" data-hidx="${idx}" style="padding-left:${6 + (h.level - 1) * 10}px">${escapeHtml(h.text)}</div>`).join('')
        : '<div class="muted-xs">' + escapeHtml(T('No headings')) + '</div>';

      const relEl = document.getElementById('inspector-related');
      const relParts = [];
      for (const c of (meta.relatedConversations || []).slice(0, 5)) {
        relParts.push(`<div class="insp-item open-chat-insp" data-id="${escapeHtml(c.id)}">${sourceTagHtml(c.source)}<span>${escapeHtml(c.title)}</span></div>`);
      }
      for (const f of (meta.relatedFacts || []).slice(0, 5)) {
        relParts.push(`<div class="insp-mention"><b>${escapeHtml(f.fact_key)}</b><span class="muted-xs">${escapeHtml(f.fact_value)}</span></div>`);
      }
      relEl.innerHTML = relParts.length ? relParts.join('') : '<div class="muted-xs">' + escapeHtml(T('No related items')) + '</div>';
    } catch {
      // ignore
    }
  }

  async function saveCurrentNote(silent = false) {
    if (!state.currentNotePath) return;
    const content = document.getElementById('md-editor').value;
    const saved = await api('/api/notes', {
      method: 'POST',
      body: { path: state.currentNotePath, content },
    });
    state.dirty = false;
    state.currentNoteRaw = saved.content;
    const saveBadge = document.getElementById('editor-save-state');
    saveBadge.textContent = T('Saved');
    saveBadge.classList.remove('dirty');
    setTimeout(() => { if (!state.dirty) saveBadge.textContent = ''; }, 1800);
    renderPreviewAndMeta(saved);
    await refreshAllSidebarData();
    await loadInspector(saved.path);
    if (!silent) showToast(T('Note saved'), 'saved');
  }

  async function navigateWikilink(targetName) {
    const lower = targetName.toLowerCase();
    const hit = state.notes.find((n) =>
      n.title.toLowerCase() === lower ||
      n.path.replace(/\.md$/i, '').toLowerCase() === lower ||
      n.path.split('/').pop().replace(/\.md$/i, '').toLowerCase() === lower
    );
    if (hit) {
      await openNote(hit.path);
      return;
    }
    const created = await api('/api/notes', {
      method: 'POST',
      body: { title: targetName, project: state.activeProject === 'all' ? 'genel' : state.activeProject },
    });
    await refreshAllSidebarData();
    await openNote(created.path);
    showToast(T('Note created: {title}', { title: created.title }), 'saved');
  }

  function insertFormatting(fmt) {
    const ed = document.getElementById('md-editor');
    const start = ed.selectionStart;
    const end = ed.selectionEnd;
    const sel = ed.value.slice(start, end);
    let rep = sel;

    if (fmt === 'bold') rep = `**${sel || T('bold text')}**`;
    else if (fmt === 'italic') rep = `*${sel || T('italic text')}*`;
    else if (fmt === 'h2') rep = `\n## ${sel || T('Subheading')}\n`;
    else if (fmt === 'wikilink') rep = `[[${sel || T('Note Name')}]]`;
    else if (fmt === 'task') rep = `\n- [ ] ${sel || T('Task')}`;
    else if (fmt === 'code') rep = `\`${sel || T('code')}\``;
    else if (fmt === 'table') rep = `\n| ${T('Column')} 1 | ${T('Column')} 2 |\n| :--- | :--- |\n| ${T('Value')} 1 | ${T('Value')} 2 |\n`;

    ed.value = ed.value.slice(0, start) + rep + ed.value.slice(end);
    ed.focus();
    ed.dispatchEvent(new Event('input'));
  }

  // ---------------------------------------------------------------------------
  // Assistant Chat View (Default Home): jobs with tools, or a private chat only
  // ---------------------------------------------------------------------------
  const stored = (key, allowed) => { const v = localStorage.getItem(key); return allowed.includes(v) ? v : allowed[0]; };
  const agent = {
    mode: stored('cv_assistant_mode', ['ask', 'auto', 'private']),
    config: null,
    folder: '',
    attachments: [],
    uploading: 0,
    runs: new Map(), // sessionId -> the job as the window has seen it so far
    timer: null,
  };

  const agentOn = () => agent.mode !== 'private' && Boolean(state.assistantStatus && state.assistantStatus.agentAvailable);
  const currentRun = () => (state.assistantActiveSessionId ? agent.runs.get(state.assistantActiveSessionId) : null) || null;
  const fileUrl = (f) => `/api/assistant/files/${encodeURIComponent(f.id)}`;
  const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
  const formatCount = (n) => Number(n || 0).toLocaleString(i18n.locale);

  function formatDuration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    if (total < 60) return T('{s} sec', { s: total });
    if (total < 3600) return T('{m} min {s} sec', { m: Math.floor(total / 60), s: total % 60 });
    return T('{h} h {m} min', { h: Math.floor(total / 3600), m: Math.floor((total % 3600) / 60) });
  }

  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / 1024 / 1024).toLocaleString(i18n.locale, { maximumFractionDigits: 1 })} MB`;
  }

  async function loadAssistantView() {
    try {
      const [statusRes, sessRes, cfgRes] = await Promise.all([
        api('/api/assistant/status'),
        api('/api/assistant/sessions'),
        api('/api/assistant/config').catch(() => null),
      ]);
      state.assistantStatus = statusRes;
      state.assistantSessions = sessRes.sessions || [];
      if (cfgRes && cfgRes.config) agent.config = cfgRes.config;

      const badge = document.getElementById('nav-badge-assistant');
      if (badge) badge.textContent = state.assistantSessions.length;

      renderAssistantStatus();
      renderAssistantSessions();

      if (state.assistantActiveSessionId) {
        const exists = state.assistantSessions.some((s) => s.id === state.assistantActiveSessionId);
        if (exists) {
          await openAssistantSession(state.assistantActiveSessionId);
          return;
        }
        state.assistantActiveSessionId = null;
        state.assistantActiveSession = null;
      }
      renderAssistantMessages();
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    }
  }

  function openAiSettings() {
    switchView('connect');
    if (state.switchSettingsTab) state.switchSettingsTab('developer');
  }

  function renderAssistantStatus() {
    const st = state.assistantStatus;
    const quotaEl = document.getElementById('assistant-quota-text');
    const pillEl = document.getElementById('assistant-scope-pill');
    const hintEl = document.getElementById('assistant-status-hint');
    renderComposer();
    if (!st) return;

    const usage = st.usage || {};
    const limits = st.limits || {};
    if (quotaEl) quotaEl.textContent = T('Today: {tokens} / {limit} tokens', { tokens: formatCount(usage.totalTokens), limit: formatCount(limits.dailyTokens) });
    if (pillEl) pillEl.textContent = T('Today {tokens} tokens · {requests} jobs', { tokens: formatCount(usage.totalTokens), requests: formatCount(usage.requests) });
    if (hintEl) {
      if (!st.configured) {
        hintEl.innerHTML = `${escapeHtml(T('Assistant service is not configured yet.'))} <button type="button" class="hint-link-btn" data-open-ai-settings="1">${escapeHtml(T('Add API Key'))}</button>`;
        hintEl.querySelector('[data-open-ai-settings]').onclick = openAiSettings;
      } else if (!agentOn()) {
        hintEl.textContent = T('Chat only: reads your own conversation history and uses no tools or websites.');
      } else {
        hintEl.textContent = agent.mode === 'auto'
          ? T('Files and notes are changed without asking. Commands, deletions and publishing still ask.')
          : T('Asks before it changes a file or note, runs a command, deletes or publishes.');
      }
    }
  }

  // --- Message box ------------------------------------------------------------
  function renderComposer() {
    const available = Boolean(state.assistantStatus && state.assistantStatus.agentAvailable);
    const on = agentOn();
    const run = currentRun();
    const input = document.getElementById('assistant-input');
    const cfg = agent.config;
    document.getElementById('assistant-tools-row').classList.toggle('hidden', !available);
    document.getElementById('btn-assistant-attach').classList.toggle('hidden', !on);
    document.getElementById('assistant-folder').classList.toggle('hidden', !on);
    document.getElementById('assistant-mode').value = agent.mode;
    document.getElementById('assistant-effort').value = (cfg && cfg.effort) || 'medium';
    document.getElementById('assistant-effort').disabled = !cfg || cfg.source !== 'local';
    input.placeholder = on ? T('Write what you want done...') : T('Ask about your own chats...');

    document.getElementById('assistant-folder-name').textContent = agent.folder ? baseName(agent.folder) : T('Choose folder');
    document.getElementById('btn-assistant-folder').title = agent.folder || T('Work inside a folder on this computer');
    document.getElementById('assistant-folder').classList.toggle('is-set', Boolean(agent.folder));
    document.getElementById('btn-assistant-folder-clear').classList.toggle('hidden', !agent.folder);
    document.getElementById('assistant-model-name').textContent = cfg && cfg.configured ? cfg.model || cfg.label : T('Choose model');

    const list = document.getElementById('assistant-attachments');
    list.classList.toggle('hidden', !on || (!agent.attachments.length && !agent.uploading));
    list.innerHTML = agent.attachments.map((f, i) => `
      <span class="assistant-attachment">
        ${f.mime.startsWith('image/') ? `<img src="${fileUrl(f)}" alt="" />` : icon('file-text', 14)}
        <span class="assistant-attachment-name">${escapeHtml(f.name)}</span>
        <button type="button" class="icon-btn-xs" data-remove="${i}" title="${escapeHtml(T('Remove file'))}" aria-label="${escapeHtml(T('Remove file'))}">${icon('close', 11)}</button>
      </span>`).join('') + (agent.uploading ? `<span class="muted-xs">${escapeHtml(T('Uploading...'))}</span>` : '');
    list.querySelectorAll('[data-remove]').forEach((btn) => {
      btn.onclick = () => {
        const [removed] = agent.attachments.splice(Number(btn.dataset.remove), 1);
        api(fileUrl(removed), { method: 'DELETE' }).catch(() => {});
        renderComposer();
      };
    });

    const send = document.getElementById('btn-assistant-send');
    const label = run ? T('Stop') : T('Send');
    send.classList.toggle('is-stop', Boolean(run));
    send.innerHTML = run ? '<span class="assistant-stop-mark"></span>' : icon('arrow-up', 17);
    send.title = label;
    send.setAttribute('aria-label', label);
    send.disabled = run ? false : Boolean(state.assistantSending || agent.uploading || (!input.value.trim() && !(on && agent.attachments.length)));
  }

  async function addAssistantFiles(files) {
    if (!agentOn()) return;
    const room = 10 - agent.attachments.length - agent.uploading;
    const list = [...files];
    if (list.length > room) showToast(T('Up to 10 files can be added to one message'), 'oops');
    const chosen = list.slice(0, Math.max(0, room));
    agent.uploading += chosen.length;
    renderComposer();
    for (const file of chosen) {
      try {
        if (file.size > 45 * 1024 * 1024) throw new Error(T('{name} is larger than 45 MB', { name: file.name }));
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        const res = await api('/api/assistant/files', { method: 'POST', body: { name: file.name, base64 } });
        agent.attachments.push(res.file);
      } catch (err) {
        showToast(T('Error: {error}', { error: err.message }), 'oops');
      }
      agent.uploading -= 1;
      renderComposer();
    }
  }

  async function pickAssistantFolder() {
    const btn = document.getElementById('btn-assistant-folder');
    btn.disabled = true;
    try {
      const picked = await api('/api/system/pick-folder', { method: 'POST' });
      if (picked && !picked.cancelled && picked.path) {
        agent.folder = (await api('/api/assistant/folder', { method: 'POST', body: { path: picked.path } })).path;
      }
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    } finally {
      btn.disabled = false;
      renderComposer();
    }
  }

  async function selectAssistantModel(choice) {
    try {
      const res = await api('/api/assistant/select', { method: 'POST', body: choice });
      agent.config = { ...agent.config, ...res.config };
      if (state.assistantStatus) state.assistantStatus.configured = res.config.configured;
      renderAssistantStatus();
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
      renderComposer();
    }
  }

  /** The services saved in the settings, and every model the chosen one offers */
  async function openModelPicker() {
    const pop = document.getElementById('assistant-model-popover');
    const providerEl = document.getElementById('assistant-model-provider');
    const filterEl = document.getElementById('assistant-model-filter');
    const listEl = document.getElementById('assistant-model-list');
    const cfg = agent.config;
    if (!cfg || !cfg.providers || !cfg.providers.length) { openAiSettings(); return; }
    let models = [];
    let note = '';
    const provider = () => cfg.providers.find((p) => p.id === providerEl.value) || cfg.providers[0];
    const render = () => {
      const typed = filterEl.value.trim();
      const current = provider();
      const all = [...new Set([current.model, ...models].filter(Boolean))];
      const shown = all.filter((m) => m.toLowerCase().includes(typed.toLowerCase())).slice(0, 200);
      const extra = typed && !all.includes(typed) ? [typed] : [];
      listEl.innerHTML = [...shown, ...extra].map((m) => `
        <button type="button" class="assistant-model-item" data-model="${escapeHtml(m)}">
          <span>${escapeHtml(extra.includes(m) ? T('Use "{model}"', { model: m }) : m)}</span>
          ${current.active && m === current.model ? icon('check', 13) : ''}
        </button>`).join('') + (note ? `<p class="muted-xs">${escapeHtml(note)}</p>` : '');
      listEl.querySelectorAll('[data-model]').forEach((btn) => {
        btn.onclick = () => { pop.classList.add('hidden'); selectAssistantModel({ provider: current.id, model: btn.dataset.model }); };
      });
    };
    const load = async () => {
      const id = providerEl.value;
      models = [];
      note = T('Loading models...');
      render();
      try {
        const res = await api('/api/assistant/models', { method: 'POST', body: { provider: id } });
        if (id !== providerEl.value) return;
        models = res.models || [];
        note = models.length ? '' : T('This service gave no model list. Type the model name above.');
      } catch (err) {
        if (id !== providerEl.value) return;
        note = `${err.message} ${T('You can also type the model name above.')}`;
      }
      render();
    };
    providerEl.innerHTML = cfg.providers.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`).join('');
    providerEl.value = cfg.provider;
    providerEl.onchange = load;
    filterEl.value = '';
    filterEl.oninput = render;
    filterEl.onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = listEl.querySelector('[data-model]');
      if (first) first.click();
    };
    pop.classList.remove('hidden');
    filterEl.focus();
    await load();
  }

  function renderAssistantSessions() {
    const listEl = document.getElementById('assistant-session-list');
    if (!listEl) return;
    if (state.assistantSessions.length === 0) {
      listEl.innerHTML = `<div class="empty-state"><span class="muted-xs">${escapeHtml(T('No local chat sessions yet'))}</span></div>`;
      return;
    }

    listEl.innerHTML = state.assistantSessions.map((s) => `
      <div class="assistant-session-item ${s.id === state.assistantActiveSessionId ? 'active' : ''}" data-session-id="${escapeHtml(s.id)}">
        <div class="assistant-session-meta">
          <div class="assistant-session-name">${escapeHtml(s.title)}</div>
          <div class="assistant-session-sub">${escapeHtml(T('{n} messages', { n: s.message_count || 0 }))}</div>
        </div>
        <button class="icon-btn-xs danger-hover assistant-session-del" type="button" data-del-id="${escapeHtml(s.id)}" title="${escapeHtml(T('Delete Chat'))}">${icon('trash', 12)}</button>
      </div>
    `).join('');

    listEl.querySelectorAll('.assistant-session-item').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest('.assistant-session-del')) return;
        openAssistantSession(row.dataset.sessionId);
      };
    });

    listEl.querySelectorAll('.assistant-session-del').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        deleteAssistantSession(btn.dataset.delId);
      };
    });
  }

  async function openAssistantSession(sessionId) {
    try {
      const res = await api(`/api/assistant/sessions/${encodeURIComponent(sessionId)}`);
      state.assistantActiveSessionId = res.session.id;
      state.assistantActiveSession = res.session;
      agent.folder = res.session.workspace_path || '';
      const pop = document.getElementById('assistant-history-popover');
      if (pop) pop.classList.add('hidden');
      renderAssistantSessions();
      renderAssistantStatus();
      renderAssistantMessages();
      await reattachRun(res.session.id);
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    }
  }

  function startNewAssistantChat() {
    state.assistantActiveSessionId = null;
    state.assistantActiveSession = null;
    const pop = document.getElementById('assistant-history-popover');
    if (pop) pop.classList.add('hidden');
    renderAssistantSessions();
    renderAssistantStatus();
    renderAssistantMessages();
    const input = document.getElementById('assistant-input');
    if (input) input.focus();
  }

  async function deleteAssistantSession(sessionId) {
    if (!sessionId) return;
    try {
      await api(`/api/assistant/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
      if (state.assistantActiveSessionId === sessionId) {
        state.assistantActiveSessionId = null;
        state.assistantActiveSession = null;
      }
      showToast(T('Chat deleted'));
      await loadAssistantView();
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    }
  }

  function getTimeGreeting() {
    const hour = new Date().getHours();
    let firstName = String(state.accountFirstName || '').trim();
    if (!firstName) {
      const chip = document.getElementById('sidebar-account');
      const isConnected = Boolean(chip && chip.classList.contains('is-connected'));
      const rawName = (document.getElementById('sidebar-account-name')?.textContent || '').trim();
      if (isConnected && rawName && !rawName.includes('@') && rawName !== T('Connected') && rawName !== T('Not connected')) {
        firstName = rawName.split(/\s+/)[0];
      }
    }
    const isTr = i18n.lang === 'tr';
    if (isTr) {
      const base = hour < 12 ? 'Günaydın' : hour < 18 ? 'İyi günler' : 'İyi akşamlar';
      return firstName ? `${base}, ${firstName}` : base;
    }
    const base = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    return firstName ? `${base}, ${firstName}` : base;
  }

  /** Nodi sleeps while the app's own server does not answer, and the welcome text says why */
  function setOffline(offline) {
    if (document.body.classList.contains('is-offline') === offline) return;
    document.body.classList.toggle('is-offline', offline);
    renderWelcomeTexts();
  }

  function renderWelcomeTexts() {
    const hero = document.querySelector('.ob-welcome-hero');
    if (!hero) return;
    hero.querySelector('.ob-welcome-greeting').textContent = getTimeGreeting();
    hero.querySelector('.ob-welcome-sub').textContent = document.body.classList.contains('is-offline')
      ? T('OmniBase is not running. Open the app again; this page reconnects by itself.')
      : agentOn()
        ? T('Write the job and I do it: your notes, files, data analysis, the web, GitHub, Kaggle and more.')
        : T('Ask anything about your saved conversations. Only your own chats are used — external access is off.');
  }

  // --- Messages -----------------------------------------------------------------
  function assistantFilesHtml(files) {
    if (!files || !files.length) return '';
    return `<div class="assistant-files">${files.map((f) => (String(f.mime).startsWith('image/')
      ? `<a class="assistant-image" href="${fileUrl(f)}?download=1" download="${escapeHtml(f.name)}" title="${escapeHtml(T('Download {name}', { name: f.name }))}"><img src="${fileUrl(f)}" alt="${escapeHtml(f.name)}" loading="lazy" /></a>`
      : `<a class="assistant-file" href="${fileUrl(f)}?download=1" download="${escapeHtml(f.name)}">${icon('download', 14)}<span>${escapeHtml(f.name)}</span><span class="muted-xs">${escapeHtml(formatBytes(f.size))}</span></a>`)).join('')}</div>`;
  }

  function stepHtml(step) {
    const mark = step.ok === undefined ? '<span class="assistant-step-dot"></span>' : icon(step.ok ? 'check' : 'alert-triangle', 13);
    return `
      <li class="assistant-step ${step.ok === undefined ? 'is-running' : step.ok ? '' : 'is-failed'}">
        <span class="assistant-step-mark">${mark}</span>
        <span class="assistant-step-text">${escapeHtml(step.label)}${step.error ? `<span class="assistant-step-error">${escapeHtml(step.error)}</span>` : ''}</span>
        ${step.ms >= 1000 ? `<span class="muted-xs">${escapeHtml(formatDuration(step.ms))}</span>` : ''}
      </li>`;
  }

  function usageText(usage) {
    if (!usage || !(usage.input + usage.output)) return '';
    return T('{total} tokens ({input} in, {output} out)', { total: formatCount(usage.input + usage.output), input: formatCount(usage.input), output: formatCount(usage.output) });
  }

  /** What an answer cost: steps, time, tokens, model */
  function assistantMetaHtml(meta) {
    if (!meta || !meta.usage) return '';
    const steps = meta.steps || [];
    const line = [steps.length ? T('{n} steps', { n: steps.length }) : '', formatDuration(meta.durationMs), usageText(meta.usage), meta.model]
      .filter(Boolean).map(escapeHtml).join(' · ');
    const cached = meta.usage.cached ? `<p class="muted-xs">${escapeHtml(T('{n} of the input tokens came from the cache and cost less.', { n: formatCount(meta.usage.cached) }))}</p>` : '';
    if (!steps.length && !cached) return `<span class="assistant-meta">${line}</span>`;
    return `<details class="assistant-sources assistant-meta"><summary>${line}${icon('chevron-down', 12)}</summary><ol class="assistant-steps">${steps.map(stepHtml).join('')}</ol>${cached}</details>`;
  }

  function runElapsed(run) {
    return (run.pausedAt || Date.now()) - run.startedAt - run.waited;
  }

  function runHtml(run) {
    const parts = run.items.map((item) => {
      if (item.kind === 'text') return `<div class="markdown-body">${renderMarkdown(item.text, { readOnlyTasks: true })}</div>`;
      if (item.kind === 'file') return assistantFilesHtml([item.file]);
      if (item.kind === 'step') return `<ol class="assistant-steps">${stepHtml(item)}</ol>`;
      return `
        <div class="assistant-approval" role="group" aria-label="${escapeHtml(item.title)}">
          <div class="assistant-approval-title">${icon('shield', 15)}<strong>${escapeHtml(item.title)}</strong></div>
          ${item.detail ? `<pre>${escapeHtml(item.detail)}</pre>` : ''}
          <div class="inline-row">
            <button type="button" class="btn btn-primary btn-sm" data-decision="allow" data-approval="${escapeHtml(item.id)}">${escapeHtml(T('Approve'))}</button>
            ${item.canAllowAll ? `<button type="button" class="btn btn-sm" data-decision="allow_all" data-approval="${escapeHtml(item.id)}">${escapeHtml(T('Always for this job'))}</button>` : ''}
            <button type="button" class="btn btn-sm" data-decision="deny" data-approval="${escapeHtml(item.id)}">${escapeHtml(T('Deny'))}</button>
          </div>
        </div>`;
    });
    const status = run.pausedAt ? T('Waiting for your approval') : run.stopping ? T('Stopping...') : T('Working...');
    return `${parts.join('')}
      <div class="assistant-run-status assistant-thinking">${window.nodi('think', 2)}<span class="muted"><span>${escapeHtml(status)}</span> · <span data-run-time>${escapeHtml(formatDuration(runElapsed(run)))}</span>${usageText(run.usage) ? ` · ${escapeHtml(usageText(run.usage))}` : ''}${run.model ? ` · ${escapeHtml(run.model)}` : ''}</span></div>`;
  }

  /** Redraws only the job at the end of the chat, and follows it down unless the reader scrolled up */
  function renderRun(run) {
    if (run !== currentRun()) return;
    const box = document.getElementById('assistant-live-run');
    if (!box) { renderAssistantMessages(); return; }
    const feed = document.getElementById('assistant-messages');
    const follow = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
    box.innerHTML = runHtml(run);
    box.querySelectorAll('[data-decision]').forEach((btn) => {
      btn.onclick = async () => {
        box.querySelectorAll('[data-decision]').forEach((b) => { b.disabled = true; });
        try {
          await api(`/api/assistant/runs/${run.id}/approve`, { method: 'POST', body: { approvalId: btn.dataset.approval, decision: btn.dataset.decision } });
        } catch (err) {
          showToast(T('Error: {error}', { error: err.message }), 'oops');
          renderRun(run);
        }
      };
    });
    if (!follow) return;
    const toEnd = () => { feed.scrollTop = feed.scrollHeight; };
    box.querySelectorAll('img').forEach((img) => { if (!img.complete) img.addEventListener('load', toEnd, { once: true }); });
    toEnd();
  }

  function renderAssistantMessages(pendingUserText = '') {
    const feed = document.getElementById('assistant-messages');
    const mainCol = document.getElementById('assistant-main-col');
    const startersWrap = document.getElementById('assistant-welcome-starters');
    const titleEl = document.getElementById('assistant-session-title');
    const delBtn = document.getElementById('btn-assistant-delete-session');
    if (!feed) return;

    const sess = state.assistantActiveSession;
    const run = currentRun();
    const msgs = sess && Array.isArray(sess.messages) ? sess.messages.slice() : [];
    const isWelcome = msgs.length === 0 && !pendingUserText && !run;
    if (mainCol) mainCol.classList.toggle('is-welcome', isWelcome);
    if (titleEl) titleEl.textContent = sess ? sess.title : T('New Chat');
    if (delBtn) delBtn.classList.toggle('hidden', !sess);

    if (isWelcome) {
      const starters = agentOn()
        ? [
          T('Summarize my week and list my open tasks'),
          T('Find a small open dataset on Kaggle, download it and chart it'),
          T('Analyse the file I attach like an SPSS expert and write a Word report'),
          T('Search GitHub for the most used projects on a topic and compare them'),
        ]
        : [
          T('Summarize my recent conversations'),
          T('What topics have I discussed so far?'),
          T('Find key points from my previous chats'),
        ];
      // Runs again while the app loads its data; only the texts change then, so Nodi does not start over
      if (!feed.querySelector('.ob-welcome-hero')) {
        feed.innerHTML = `
          <div class="ob-welcome-hero">
            ${nodiSpot('idle', 6)}
            <h3 class="ob-welcome-greeting"></h3>
            <p class="ob-welcome-sub"></p>
          </div>
        `;
        introduceNodiOnce();
      }
      renderWelcomeTexts();
      if (startersWrap) {
        startersWrap.innerHTML = starters
          .map((q) => `<button type="button" class="assistant-starter-btn" data-starter="${escapeHtml(q)}">${escapeHtml(q)}</button>`)
          .join('');
        startersWrap.querySelectorAll('.assistant-starter-btn').forEach((btn) => {
          btn.onclick = () => {
            const inp = document.getElementById('assistant-input');
            inp.value = btn.dataset.starter || '';
            inp.dispatchEvent(new Event('input'));
            // A job may need a file or a topic first, so it waits in the box; a question is sent at once
            if (agentOn()) inp.focus();
            else sendAssistantMessage();
          };
        });
      }
      return;
    }

    if (startersWrap) startersWrap.innerHTML = '';

    const userHtml = (text, files) => `
      <div class="assistant-msg user">
        <span class="sr-only">${escapeHtml(T('You'))}</span>
        <div class="assistant-bubble">${escapeHtml(text)}</div>
        ${assistantFilesHtml(files)}
      </div>
    `;

    const parts = msgs.map((m, i) => {
      const meta = m.meta || {};
      if (m.role === 'user') return userHtml(m.content, meta.files);
      const sources = Array.isArray(m.sources) ? m.sources : [];
      const sourcesHtml = sources.length > 0
        ? `
          <details class="assistant-sources">
            <summary>${escapeHtml(sources.length === 1 ? T('1 referenced chat') : T('{n} referenced chats', { n: sources.length }))}${icon('chevron-down', 12)}</summary>
            <div class="assistant-source-list">
              ${sources.map((src) => `
                <button type="button" class="assistant-source-chip" data-src-kind="${escapeHtml(src.kind || 'conversation')}" data-src-id="${escapeHtml(src.id)}">
                  ${icon('messages', 13)}
                  <span>${escapeHtml(src.title)}</span>
                </button>
              `).join('')}
            </div>
          </details>
        `
        : '';

      return `
        <div class="assistant-msg assistant">
          <span class="sr-only">${escapeHtml(T('Assistant'))}</span>
          <div class="markdown-body">${renderMarkdown(m.content, { readOnlyTasks: true })}</div>
          ${assistantFilesHtml(meta.files)}
          <div class="assistant-msg-foot">
            <button type="button" class="icon-btn assistant-copy" data-msg="${i}" title="${escapeHtml(T('Copy'))}" aria-label="${escapeHtml(T('Copy'))}">${icon('copy', 14)}</button>
            ${assistantMetaHtml(meta)}
            ${sourcesHtml}
          </div>
        </div>
      `;
    });

    if (pendingUserText) {
      parts.push(userHtml(pendingUserText), `
        <div class="assistant-msg assistant assistant-thinking">${window.nodi('think', 2)}<span class="muted">${escapeHtml(T('Thinking...'))}</span></div>
      `);
    } else if (run) {
      parts.push('<div id="assistant-live-run" class="assistant-msg assistant assistant-run"></div>');
    } else {
      parts.push(`<section class="assistant-rest">${nodiSpot('idle', 2)}</section>`);
    }

    feed.innerHTML = parts.join('');
    if (run && !pendingUserText) renderRun(run);
    feed.querySelectorAll('.assistant-copy').forEach((btn) => {
      btn.onclick = async () => {
        await navigator.clipboard.writeText(msgs[Number(btn.dataset.msg)].content);
        showToast(T('Copied to clipboard'), 'wink');
      };
    });
    feed.querySelectorAll('.assistant-source-chip').forEach((btn) => {
      btn.onclick = async () => {
        const kind = btn.dataset.srcKind;
        const id = btn.dataset.srcId;
        if (!id) return;
        if (kind === 'assistant') {
          await openAssistantSession(id);
        } else {
          switchView('chats');
          await openChatDetail(id);
        }
      };
    });
    const toEnd = () => { feed.scrollTop = feed.scrollHeight; };
    feed.querySelectorAll('.assistant-image img').forEach((img) => img.addEventListener('load', toEnd, { once: true }));
    toEnd();
  }

  // --- Jobs -----------------------------------------------------------------------
  async function refreshAssistantSessionList() {
    const sessRes = await api('/api/assistant/sessions');
    state.assistantSessions = sessRes.sessions || [];
    const badge = document.getElementById('nav-badge-assistant');
    if (badge) badge.textContent = state.assistantSessions.length;
    renderAssistantSessions();
  }

  function applyRunEvent(run, event) {
    run.seq = event.seq;
    // Past events arrive together after a reload, so the earliest estimate is the right one
    run.startedAt = Math.min(run.startedAt, Date.now() - event.at);
    const active = state.assistantActiveSession && state.assistantActiveSession.id === run.sessionId;
    if (event.type === 'start') {
      run.model = event.model;
      if (active && event.userMessage && !state.assistantActiveSession.messages.some((m) => m.id === event.userMessage.id)) {
        state.assistantActiveSession.messages.push(event.userMessage);
        if (event.title) state.assistantActiveSession.title = event.title;
        renderAssistantMessages();
      }
    } else if (event.type === 'text') run.items.push({ kind: 'text', text: event.text });
    else if (event.type === 'usage') run.usage = event;
    else if (event.type === 'file') run.items.push({ kind: 'file', file: event.file });
    else if (event.type === 'tool_start') run.items.push({ kind: 'step', index: event.index, label: event.label });
    else if (event.type === 'tool_end') {
      const step = run.items.find((i) => i.kind === 'step' && i.index === event.index);
      if (step) Object.assign(step, { ok: event.ok, ms: event.ms, error: event.error });
    } else if (event.type === 'approval') {
      run.items.push({ kind: 'approval', id: event.id, title: event.title, detail: event.detail, canAllowAll: event.canAllowAll });
      run.approvalAt = event.at;
      run.pausedAt = run.startedAt + event.at;
      if (state.view !== 'assistant' || !active) showToast(T('The assistant is waiting for your approval'));
    } else if (event.type === 'approval_end') {
      run.items = run.items.filter((i) => i.id !== event.id);
      run.waited += event.at - run.approvalAt;
      run.pausedAt = 0;
    } else if (event.type === 'ui') {
      // Not again for past events after a reload
      if (event.view && !run.reattached) switchView(event.view);
      if (event.refresh === 'datasets' && state.view === 'datasets') loadDatasetsHub();
    }
    renderRun(run);
  }

  /** Follows a job until it ends; a dropped connection picks up at the last event */
  async function followRun(run) {
    if (!agent.timer) {
      agent.timer = setInterval(() => {
        const shown = currentRun();
        const el = document.querySelector('[data-run-time]');
        if (shown && el) el.textContent = formatDuration(runElapsed(shown));
      }, 1000);
    }
    let done = null;
    for (let failures = 0; !done && failures < 30;) {
      try {
        const res = await fetch(`/api/assistant/runs/${run.id}/stream?after=${run.seq}`);
        if (res.status === 404) break;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          failures = 0;
          buffer += chunk.value;
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            const event = JSON.parse(line);
            if (event.type === 'done') done = event;
            else applyRunEvent(run, event);
          }
        }
      } catch { /* tried again below */ }
      if (!done) { failures += 1; await new Promise((resolve) => setTimeout(resolve, 1000)); }
    }

    agent.runs.delete(run.sessionId);
    if (!agent.runs.size) { clearInterval(agent.timer); agent.timer = null; }
    if (done && done.usage && state.assistantStatus) { state.assistantStatus.usage = done.usage; state.assistantStatus.limits = done.limits; }
    const sess = state.assistantActiveSession;
    if (sess && sess.id === run.sessionId) {
      if (done && done.message) {
        if (!sess.messages.some((m) => m.id === done.message.id)) sess.messages.push(done.message);
        renderAssistantMessages();
      } else await openAssistantSession(run.sessionId);
    }
    renderAssistantStatus();
    if (!done) showToast(T('The connection to the job was lost. Open the chat again to see its result.'), 'oops');
    else if (done.status === 'error') showToast((done.message && done.message.content) || done.error, 'oops');
    else if (state.view !== 'assistant' && done.status === 'done') showToast(T('The assistant finished the job'), 'saved');
    refreshAssistantSessionList().catch(() => {});
  }

  function trackRun(id, sessionId, reattached = false) {
    const run = { id, sessionId, reattached, seq: 0, startedAt: Date.now(), waited: 0, pausedAt: 0, items: [], usage: null, model: '' };
    agent.runs.set(sessionId, run);
    followRun(run);
    return run;
  }

  /** After a reload the job may still be running in the server */
  async function reattachRun(sessionId) {
    if (!state.assistantStatus || !state.assistantStatus.agentAvailable || agent.runs.has(sessionId)) return;
    const res = await api(`/api/assistant/runs?sessionId=${encodeURIComponent(sessionId)}`).catch(() => null);
    if (!res || !res.runId || agent.runs.has(sessionId)) return;
    trackRun(res.runId, sessionId, true);
    renderComposer();
    renderAssistantMessages();
  }

  async function stopAssistantRun() {
    const run = currentRun();
    if (!run) return;
    run.stopping = true;
    renderRun(run);
    await api(`/api/assistant/runs/${run.id}/cancel`, { method: 'POST' }).catch(() => {});
  }

  async function sendAssistantMessage() {
    if (state.assistantSending || agent.uploading || currentRun()) return;
    const input = document.getElementById('assistant-input');
    if (!input) return;
    const text = input.value.trim();
    const useTools = agentOn();
    const files = useTools ? agent.attachments : [];
    if (!text && !files.length) return;

    const sessionId = state.assistantActiveSessionId || '';
    state.assistantSending = true;
    input.value = '';
    input.style.height = 'auto';
    if (useTools) agent.attachments = [];
    renderComposer();
    renderAssistantMessages(text || files.map((f) => f.name).join(', '));

    try {
      if (useTools) {
        const res = await api('/api/assistant/runs', {
          method: 'POST',
          body: { sessionId, message: text, attachments: files.map((f) => f.id), autonomy: agent.mode, workspace: agent.folder },
        });
        // Another chat may have been opened meanwhile; the job goes on in its own
        if ((state.assistantActiveSessionId || '') === sessionId) {
          state.assistantActiveSessionId = res.sessionId;
          if (!sessionId) state.assistantActiveSession = { id: res.sessionId, title: T('New Chat'), messages: [] };
        }
        trackRun(res.runId, res.sessionId);
        renderAssistantMessages();
      } else {
        const res = await api('/api/assistant/chat', { method: 'POST', body: { sessionId, message: text } });
        state.assistantActiveSessionId = res.session.id;
        state.assistantActiveSession = res.session;
        if (state.assistantStatus) {
          state.assistantStatus.usage = res.usage;
          state.assistantStatus.limits = res.limits;
        }
        renderAssistantMessages();
        if (res.reminder) showToast(T('I will remind you: {when}', { when: reminderWhen(res.reminder.dueAt) }), 'saved');
        await refreshAssistantSessionList();
      }
    } catch (err) {
      input.value = text;
      if (useTools) agent.attachments = files;
      renderAssistantMessages();
      showToast(err.message || T('Error: {error}', { error: 'Chat error' }), 'oops');
    } finally {
      state.assistantSending = false;
      renderAssistantStatus();
      input.focus();
    }
  }

  // ---------------------------------------------------------------------------
  // Conversations View
  // ---------------------------------------------------------------------------
  async function loadChats() {
    const q = document.getElementById('chat-search-input').value.trim();
    const res = await api(`/api/conversations?source=${encodeURIComponent(state.chatSourceFilter)}&project=${encodeURIComponent(state.activeProject)}&q=${encodeURIComponent(q)}`);
    state.conversations = res.conversations || [];
    renderChatList();
    if (!state.selectedChatId && state.conversations.length > 0) {
      openChatDetail(state.conversations[0].id);
    } else if (state.conversations.length === 0) {
      renderEmptyChatDetail();
    }
  }

  function renderEmptyChatDetail() {
    document.getElementById('chat-detail').innerHTML = `
      <div class="empty-state">
        ${nodiSpot('idle', 4)}
        <div><b>${T('No chats yet')}</b></div>
        <div class="muted" style="max-width:380px">${T('You can import ChatGPT, Gemini and Claude chats automatically with the browser extension, paste the text, or upload an export file.')}</div>
        <div class="inline-row" style="margin-top:8px;">
          <button class="btn btn-primary btn-sm" id="empty-paste-chat">${T('Paste Chat')}</button>
          <button class="btn btn-sm" id="empty-go-connect">${T('Upload Archive / Install Extension')}</button>
        </div>
      </div>
    `;
    const pBtn = document.getElementById('empty-paste-chat');
    if (pBtn) pBtn.onclick = openPasteChatDialog;
    const cBtn = document.getElementById('empty-go-connect');
    if (cBtn) cBtn.onclick = () => switchView('connect');
  }

  function renderChatList() {
    const el = document.getElementById('chat-list');
    if (state.conversations.length === 0) {
      // Without a search the empty chat view next to the list already shows Nodi
      const searching = document.getElementById('chat-search-input').value.trim();
      el.innerHTML = '<div class="empty-state">' + (searching ? nodiSpot('search', 3) : '') + '<span class="muted">' + escapeHtml(T('No chats found')) + '</span></div>';
      return;
    }
    el.innerHTML = state.conversations.map((c) => `
      <div class="chat-row ${c.id === state.selectedChatId ? 'active' : ''}" data-id="${escapeHtml(c.id)}">
        <div class="chat-row-meta">
          ${sourceTagHtml(c.source)}
          <span class="muted-xs">${escapeHtml(c.project_slug)} · ${c.message_count}</span>
        </div>
        <div class="chat-row-title">${escapeHtml(c.title)}</div>
        <div class="muted-xs">${escapeHtml((c.summary || '').slice(0, 78))}</div>
      </div>
    `).join('');

    el.querySelectorAll('.chat-row').forEach((row) => {
      row.onclick = () => openChatDetail(row.dataset.id);
    });
  }

  async function openChatDetail(convId) {
    state.selectedChatId = convId;
    renderChatList();
    const conv = await api(`/api/conversations/${encodeURIComponent(convId)}`);
    const detail = document.getElementById('chat-detail');

    const projOptions = state.projects.map((p) =>
      `<option value="${escapeHtml(p.slug)}" ${p.slug === conv.project_slug ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
    ).join('');

    const msgsHtml = conv.messages.map((m) => {
      const hasBrainUpdate = /<brain_update>[\s\S]*?<\/brain_update>/i.test(m.content);
      const renderedBody = renderMarkdown(m.content, { readOnlyTasks: true });
      const roleLabel = m.role === 'user' ? T('You') : (conv.source === 'chatgpt' ? 'ChatGPT' : conv.source === 'gemini' ? 'Gemini' : conv.source === 'claude' ? 'Claude' : T('Assistant'));
      return `
        <div class="chat-turn ${escapeHtml(m.role)}">
          <div class="chat-turn-role">${escapeHtml(roleLabel)}</div>
          <div class="markdown-body">${renderedBody}</div>
          ${hasBrainUpdate ? `<div class="brain-update-note">${icon('check', 12)}<span>${T('Facts were saved to memory automatically')}</span></div>` : ''}
        </div>
      `;
    }).join('');

    detail.innerHTML = `
      <div class="chat-detail-inner">
        <div class="chat-detail-header">
          <div>
            ${sourceTagHtml(conv.source)}
            <h2>${escapeHtml(conv.title)}</h2>
            <div class="muted-xs">${escapeHtml(conv.updated_at)} · ${T('{n} messages', { n: conv.message_count })}</div>
          </div>
          <div class="inline-row">
            <select id="move-chat-proj" class="styled-select">${projOptions}</select>
            <button class="btn btn-sm" id="btn-move-chat">${T('Move')}</button>
            <button class="btn btn-sm" id="btn-extract-chat">${T('Extract Facts')}</button>
            ${conv.note_path ? `<button class="btn btn-sm" id="btn-open-chat-md">${T('Open Note')}</button>` : ''}
          </div>
        </div>
        ${msgsHtml}
      </div>
    `;

    document.getElementById('btn-move-chat').onclick = async () => {
      const targetProj = document.getElementById('move-chat-proj').value;
      await api(`/api/conversations/${encodeURIComponent(conv.id)}/project`, {
        method: 'PATCH',
        body: { project: targetProj },
      });
      await refreshAllSidebarData();
      await loadChats();
      await openChatDetail(conv.id);
      showToast(T('Chat moved to the project'));
    };

    document.getElementById('btn-extract-chat').onclick = async () => {
      const res = await api(`/api/conversations/${encodeURIComponent(conv.id)}/extract`, { method: 'POST' });
      showToast(T('{n} facts saved to memory', { n: res.extractedCount }), 'saved');
      await refreshAllSidebarData();
    };

    const mdBtn = document.getElementById('btn-open-chat-md');
    if (mdBtn) mdBtn.onclick = () => openNote(conv.note_path);
  }

  // ---------------------------------------------------------------------------
  // Learned Memory View (Inline Add + Clean Rows)
  // ---------------------------------------------------------------------------
  async function loadFacts() {
    const cat = document.getElementById('fact-cat-select').value || 'all';
    const res = await api(`/api/facts?status=${encodeURIComponent(state.factStatusFilter)}&category=${encodeURIComponent(cat)}&project=${encodeURIComponent(state.activeProject)}`);
    state.facts = res.facts || [];
    renderFacts();
  }

  function renderFacts() {
    const wrap = document.getElementById('facts-container');
    const q = (document.getElementById('fact-search-input').value || '').trim().toLowerCase();
    const visible = q
      ? state.facts.filter((f) => f.fact_key.toLowerCase().includes(q) || f.fact_value.toLowerCase().includes(q))
      : state.facts;

    if (visible.length === 0) {
      wrap.innerHTML = '<div class="empty-state">' + nodiSpot('search', 4) + '<span class="muted">' + escapeHtml(T('No saved facts for this filter.')) + '</span></div>';
      return;
    }

    const groups = new Map();
    for (const f of visible) {
      if (!groups.has(f.category)) groups.set(f.category, []);
      groups.get(f.category).push(f);
    }

    wrap.innerHTML = '';
    for (const [cat, items] of groups.entries()) {
      const sec = document.createElement('div');
      sec.className = 'fact-section';
      sec.innerHTML = `<h3 class="fact-section-title">${escapeHtml(CATEGORY_TITLES[cat] || cat)} (${items.length})</h3>`;

      for (const item of items) {
        const row = document.createElement('div');
        row.className = `fact-row ${item.status === 'superseded' ? 'superseded' : ''}`;
        row.innerHTML = `
          <div class="fact-row-main">
            <div class="fact-row-val">${escapeHtml(item.fact_value)}</div>
            <div class="fact-row-sub">
              <span>${escapeHtml(item.fact_key)}</span>
              <span>·</span>
              ${sourceTagHtml(item.source_ai)}
              <span>·</span>
              <span>${escapeHtml(item.project_slug)}</span>
            </div>
          </div>
          <button class="icon-btn danger-hover del-fact" title="${T('Delete')}">${icon('trash', 13)}</button>
        `;
        row.querySelector('.del-fact').onclick = async () => {
          await api(`/api/facts/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
          await refreshAllSidebarData();
          await loadFacts();
          showToast(T('Fact deleted'));
        };
        sec.appendChild(row);
      }
      wrap.appendChild(sec);
    }
  }

  // ---------------------------------------------------------------------------
  // Knowledge Graph (World-Space Physics, Architectural Dot Grid, Curved Edges)
  // ---------------------------------------------------------------------------
  function canonicalGraphKind(kind) {
    if (kind === 'daily') return 'note';
    return kind || 'note';
  }

  function graphKindLabel(kind) {
    const map = {
      core: T('Central Brain'),
      project: T('Project'),
      daily: T('Daily Note'),
      note: T('Note'),
      'chat-chatgpt': T('ChatGPT Chat'),
      'chat-gemini': T('Gemini Chat'),
      'chat-claude': T('Claude Chat'),
    };
    return map[kind] || T('Note');
  }

  function graphDotClass(kind) {
    if (kind === 'core') return 'dot-core';
    if (kind === 'project') return 'dot-project';
    if (kind === 'chat-chatgpt') return 'dot-chatgpt';
    if (kind === 'chat-gemini') return 'dot-gemini';
    if (kind === 'chat-claude') return 'dot-claude';
    return 'dot-note';
  }

  function graphNodeColor(n) {
    if (n.kind === 'core') return state.theme === 'light' ? '#1c1b19' : '#eceae4';
    if (n.kind === 'project') return state.theme === 'light' ? '#1d8f4b' : '#45b36b';
    if (n.kind === 'chat-chatgpt') return '#10a37f';
    if (n.kind === 'chat-gemini') return '#4c8bf5';
    if (n.kind === 'chat-claude') return '#d97757';
    return state.theme === 'light' ? '#7a766d' : '#959188';
  }

  function graphNodeRadius(n) {
    const deg = n.degree || 0;
    if (n.kind === 'core') return Math.min(13, 8.5 + Math.sqrt(deg) * 1.35);
    if (n.kind === 'project') return Math.min(12, 7.5 + Math.sqrt(deg) * 1.25);
    return Math.min(10.5, 5.5 + Math.sqrt(deg) * 1.2);
  }

  function getGraphCanvasMetrics() {
    const canvas = document.getElementById('graph-canvas');
    const dpr = window.devicePixelRatio || 1;
    if (!canvas || !canvas.width) return { width: 800, height: 600, dpr };
    return { width: canvas.width / dpr, height: canvas.height / dpr, dpr };
  }

  function resizeGraphCanvas() {
    const canvas = document.getElementById('graph-canvas');
    const wrap = canvas && canvas.parentElement;
    if (!canvas || !wrap) return { width: 800, height: 600 };
    const rect = wrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(400, Math.floor(rect.width));
    const height = Math.max(300, Math.floor(rect.height));
    const nextW = Math.floor(width * dpr);
    const nextH = Math.floor(height * dpr);
    if (canvas.width !== nextW || canvas.height !== nextH) {
      canvas.width = nextW;
      canvas.height = nextH;
      canvas.style.width = '100%';
      canvas.style.height = '100%';
    }
    if (state.view === 'graph' && state.graphSimNodes.length > 0) {
      drawGraph();
    }
    return { width, height };
  }

  function setGraphSettingsOpen(open) {
    state.graphSettingsOpen = Boolean(open);
    const panel = document.getElementById('graph-settings-panel');
    const btn = document.getElementById('btn-graph-settings');
    if (panel) panel.classList.toggle('hidden', !state.graphSettingsOpen);
    if (btn) {
      btn.classList.toggle('active', state.graphSettingsOpen);
      btn.setAttribute('aria-expanded', state.graphSettingsOpen ? 'true' : 'false');
    }
  }

  function compactGraphLabel(label, maxLen = 24) {
    const clean = String(label || '')
      .replace(/\s*[-–—]\s*(?:Google Gemini|ChatGPT|Claude)\s*$/i, '')
      .trim() || String(label || '');
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  }

  function getGraphNeighbors(nodeId) {
    const out = [];
    const seen = new Set([nodeId]);
    for (const e of state.graphEdges) {
      if (e.a.id === nodeId && !seen.has(e.b.id)) {
        seen.add(e.b.id);
        out.push(e.b);
      } else if (e.b.id === nodeId && !seen.has(e.a.id)) {
        seen.add(e.a.id);
        out.push(e.a);
      }
    }
    return out;
  }

  function syncGraphSettingsFromControls() {
    state.graphSettings.showChats = document.getElementById('graph-show-chats').checked;
    state.graphSettings.showOrphans = document.getElementById('graph-show-orphans').checked;
    state.graphSettings.showTemplates = document.getElementById('graph-show-templates').checked;
    state.graphSettings.showArrows = document.getElementById('graph-show-arrows').checked;
    state.graphSettings.repulsion = Number(document.getElementById('graph-repulsion').value) || 5600;
    state.graphSettings.linkDist = Number(document.getElementById('graph-link-dist').value) || 230;
  }

  function rebuildGraphSimulation({ preservePositions = false, autoFit = true } = {}) {
    syncGraphSettingsFromControls();
    const prevPos = new Map();
    if (preservePositions) {
      for (const n of state.graphSimNodes) prevPos.set(n.id, { x: n.x, y: n.y });
    }

    const rawNodes = (state.graphData.nodes || []).filter((n) => {
      if (!state.graphSettings.showTemplates && n.id.startsWith('05-Sablonlar/')) return false;
      return true;
    });
    const allowedIds = new Set(rawNodes.map((n) => n.id));
    const rawEdges = (state.graphData.edges || []).filter((e) => allowedIds.has(e.source) && allowedIds.has(e.target));

    const degreeMap = new Map();
    for (const e of rawEdges) {
      degreeMap.set(e.source, (degreeMap.get(e.source) || 0) + 1);
      degreeMap.set(e.target, (degreeMap.get(e.target) || 0) + 1);
    }

    const visibleNodes = rawNodes.filter((n) => {
      const deg = degreeMap.get(n.id) || 0;
      if (!state.graphSettings.showOrphans && deg === 0) return false;
      return true;
    });
    const visibleIds = new Set(visibleNodes.map((n) => n.id));
    const visibleEdges = rawEdges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));

    const connectedNodes = visibleNodes.filter((n) => (degreeMap.get(n.id) || 0) > 0);
    const orphanNodes = visibleNodes.filter((n) => (degreeMap.get(n.id) || 0) === 0);
    const goldenAngle = 2.399963229728653;
    const orphanRadius = Math.max(195, Math.min(310, 155 + connectedNodes.length * 14));

    // Order connected hubs near the center for fast, clean convergence
    const orderedConnected = [...connectedNodes].sort((a, b) => {
      const rank = (k) => (k === 'core' ? 0 : k === 'project' ? 1 : 2);
      const rDiff = rank(a.kind) - rank(b.kind);
      if (rDiff !== 0) return rDiff;
      return (degreeMap.get(b.id) || 0) - (degreeMap.get(a.id) || 0);
    });

    const simNodes = [];
    orderedConnected.forEach((n, idx) => {
      const saved = prevPos.get(n.id);
      const r = idx === 0 ? 18 : 115 + Math.sqrt(idx) * 96;
      const theta = idx * goldenAngle;
      simNodes.push({
        ...n,
        degree: degreeMap.get(n.id) || 0,
        x: saved ? saved.x : Math.cos(theta) * r * 1.25,
        y: saved ? saved.y : Math.sin(theta) * r,
        vx: 0,
        vy: 0,
      });
    });

    orphanNodes.forEach((n, idx) => {
      const saved = prevPos.get(n.id);
      const theta = -Math.PI * 0.72 + (idx / Math.max(1, orphanNodes.length)) * Math.PI * 2;
      simNodes.push({
        ...n,
        degree: 0,
        x: saved ? saved.x : Math.cos(theta) * orphanRadius * 1.25,
        y: saved ? saved.y : Math.sin(theta) * orphanRadius,
        vx: 0,
        vy: 0,
      });
    });

    const nodeMap = new Map(simNodes.map((n) => [n.id, n]));
    const dirSet = new Set(visibleEdges.map((e) => `${e.source}->${e.target}`));
    state.graphSimNodes = simNodes;
    state.graphEdges = visibleEdges
      .map((e) => {
        const a = nodeMap.get(e.source);
        const b = nodeMap.get(e.target);
        if (!a || !b) return null;
        const bidirectional = dirSet.has(`${e.target}->${e.source}`);
        return { a, b, curve: bidirectional ? 22 : 0 };
      })
      .filter(Boolean);

    const statsEl = document.getElementById('graph-stats-pill');
    if (statsEl) {
      statsEl.textContent = T('{nodes} nodes · {links} links', { nodes: state.graphSimNodes.length, links: state.graphEdges.length });
    }

    if (state.graphSelectedNode) {
      const refreshed = nodeMap.get(state.graphSelectedNode.id) || null;
      showGraphNodeCard(refreshed);
    }

    // Pre-warm layout synchronously so first paint is calm, balanced, and zero-overlap
    state.graphAlpha = 1.0;
    const preWarmTicks = preservePositions ? 55 : 200;
    for (let t = 0; t < preWarmTicks; t++) {
      stepGraphPhysics();
    }

    if (autoFit) fitGraphToView(false);
    drawGraph();
    scheduleGraphFrame();
  }

  function stepGraphPhysics() {
    const nodes = state.graphSimNodes;
    const edges = state.graphEdges;
    const alpha = state.graphAlpha;
    if (nodes.length === 0) return;

    const repulsion = state.graphSettings.repulsion;
    const linkDist = state.graphSettings.linkDist;
    const connectedCount = nodes.reduce((acc, n) => acc + (n.degree > 0 ? 1 : 0), 0);
    const orphanOrbit = Math.max(240, Math.min(380, 190 + connectedCount * 16));

    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      if (a.degree > 0 || connectedCount === 0) {
        // Gentle widescreen aspect gravity keeps hubs central and spacious horizontally
        const gx = (a.kind === 'core' || a.kind === 'project') ? 0.014 : 0.009;
        const gy = (a.kind === 'core' || a.kind === 'project') ? 0.020 : 0.014;
        a.vx += (0 - a.x) * gx * alpha;
        a.vy += (0 - a.y) * gy * alpha;
      } else {
        // Keep orphan nodes on a calm peripheral ellipse
        const d = Math.hypot(a.x / 1.2, a.y) || 1;
        const diff = orphanOrbit - d;
        a.vx += (a.x / d) * diff * 0.036 * alpha;
        a.vy += (a.y / d) * diff * 0.036 * alpha;
      }

      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let distSq = dx * dx + dy * dy;
        if (distSq < 0.01) {
          dx = (i % 2 ? 1 : -1) * 0.5;
          dy = (j % 2 ? 1 : -1) * 0.5;
          distSq = dx * dx + dy * dy;
        }
        const dist = Math.sqrt(distSq);
        const rep = Math.min(30, (repulsion / (distSq + 180)) * alpha);
        const rx = (dx / dist) * rep;
        const ry = (dy / dist) * rep;
        a.vx += rx;
        a.vy += ry;
        b.vx -= rx;
        b.vy -= ry;

        // Anisotropic label-box separation guarantees legible non-overlapping below-node titles
        const ox = 168 - Math.abs(dx);
        const oy = 68 - Math.abs(dy);
        if (ox > 0 && oy > 0 && !a.dragging && !b.dragging) {
          if (oy * 1.5 < ox) {
            const s = dy >= 0 ? 1 : -1;
            const p = oy * 0.18;
            a.y += s * p;
            b.y -= s * p;
          } else {
            const s = dx >= 0 ? 1 : -1;
            const p = ox * 0.15;
            a.x += s * p;
            b.x -= s * p;
          }
        }
      }
    }

    for (const e of edges) {
      const dx = e.b.x - e.a.x;
      const dy = e.b.y - e.a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      // Normalize spring stiffness by endpoint degrees so high-degree hubs stay airy
      const strength = 0.042 / Math.sqrt(Math.max(1, (e.a.degree + e.b.degree) * 0.5));
      const force = (dist - linkDist) * strength * alpha;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      e.a.vx += fx;
      e.a.vy += fy;
      e.b.vx -= fx;
      e.b.vy -= fy;
    }

    let anyDragging = false;
    for (const n of nodes) {
      if (n.dragging) {
        anyDragging = true;
        n.vx = 0;
        n.vy = 0;
        continue;
      }
      n.vx *= 0.74;
      n.vy *= 0.74;
      const stepX = Math.max(-28, Math.min(28, n.vx));
      const stepY = Math.max(-28, Math.min(28, n.vy));
      n.x += stepX;
      n.y += stepY;
    }

    state.graphAlpha = anyDragging ? Math.max(alpha * 0.96, 0.16) : alpha * 0.974;
    if (!anyDragging && state.graphAlpha < 0.002) {
      state.graphAlpha = 0;
    }
  }

  function fitGraphToView(animate = true) {
    const { width, height } = getGraphCanvasMetrics();
    const nodes = state.graphSimNodes;
    if (!nodes.length) {
      const target = { x: width / 2, y: height / 2, k: 1 };
      state.graphTransform = target;
      state.graphTargetTransform = null;
      drawGraph();
      return;
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }

    const padX = 88;
    const padTop = 74;
    const padBottom = 78;
    const availW = Math.max(180, width - padX * 2);
    const availH = Math.max(160, height - padTop - padBottom);
    const spanW = Math.max(180, maxX - minX + 160);
    const spanH = Math.max(140, maxY - minY + 95);
    const k = Math.max(0.45, Math.min(1.25, Math.min(availW / spanW, availH / spanH)));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const target = {
      x: padX + availW / 2 - cx * k,
      y: padTop + availH / 2 - cy * k,
      k,
    };

    if (animate) {
      state.graphTargetTransform = target;
      scheduleGraphFrame();
    } else {
      state.graphTransform = target;
      state.graphTargetTransform = null;
      drawGraph();
    }
  }

  function zoomGraphAround(sx, sy, factor) {
    state.graphTargetTransform = null;
    const prevK = state.graphTransform.k;
    const nextK = Math.max(0.28, Math.min(3.2, prevK * factor));
    const ratio = nextK / prevK;
    state.graphTransform.x = sx - (sx - state.graphTransform.x) * ratio;
    state.graphTransform.y = sy - (sy - state.graphTransform.y) * ratio;
    state.graphTransform.k = nextK;
    scheduleGraphFrame();
  }

  function focusGraphNode(node) {
    if (!node) return;
    showGraphNodeCard(node);
    const { width, height } = getGraphCanvasMetrics();
    const k = Math.max(state.graphTransform.k, 1.05);
    state.graphTargetTransform = {
      x: width * 0.46 - node.x * k,
      y: height * 0.48 - node.y * k,
      k,
    };
    scheduleGraphFrame();
  }

  function drawGraphDotGrid(ctx, width, height) {
    const { x, y, k } = state.graphTransform;
    const baseStep = k < 0.55 ? 64 : 32;
    const worldLeft = -x / k;
    const worldTop = -y / k;
    const worldRight = (width - x) / k;
    const worldBottom = (height - y) / k;

    const startX = Math.floor(worldLeft / baseStep) * baseStep;
    const startY = Math.floor(worldTop / baseStep) * baseStep;
    const dotSize = Math.max(1.4, 1.8 / Math.max(0.65, k));

    ctx.fillStyle = state.theme === 'light'
      ? 'rgba(28, 27, 25, 0.14)'
      : 'rgba(236, 234, 228, 0.12)';

    for (let gx = startX; gx <= worldRight; gx += baseStep) {
      for (let gy = startY; gy <= worldBottom; gy += baseStep) {
        ctx.fillRect(gx - dotSize * 0.5, gy - dotSize * 0.5, dotSize, dotSize);
      }
    }
  }

  function drawGraph() {
    const canvas = document.getElementById('graph-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const { width, height, dpr } = getGraphCanvasMetrics();
    const nodes = state.graphSimNodes;
    const edges = state.graphEdges;
    const q = (document.getElementById('graph-search').value || '').trim().toLowerCase();
    const filterKind = state.graphFilterKind;
    const focusId = state.graphHoveredId || (state.graphSelectedNode ? state.graphSelectedNode.id : null);

    const neighbors = new Set();
    if (focusId) {
      neighbors.add(focusId);
      for (const e of edges) {
        if (e.a.id === focusId) neighbors.add(e.b.id);
        if (e.b.id === focusId) neighbors.add(e.a.id);
      }
    }

    const isLight = state.theme === 'light';
    const strokeBg = isLight ? '#faf9f5' : '#1c1c1a';
    const fgPrimary = isLight ? '#1c1b19' : '#eceae4';
    const labelColor = isLight ? '#2b2926' : '#dcd8d0';
    const k = state.graphTransform.k;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    ctx.save();
    ctx.translate(state.graphTransform.x, state.graphTransform.y);
    ctx.scale(k, k);

    drawGraphDotGrid(ctx, width, height);

    // 1. Edges (crisp lines or gently separated quadratic arcs + optional directional arrows)
    const showArrows = state.graphSettings.showArrows;
    for (const e of edges) {
      const aHit = (!q || e.a.label.toLowerCase().includes(q)) && (!filterKind || canonicalGraphKind(e.a.kind) === filterKind);
      const bHit = (!q || e.b.label.toLowerCase().includes(q)) && (!filterKind || canonicalGraphKind(e.b.kind) === filterKind);
      const focusEdge = focusId && (e.a.id === focusId || e.b.id === focusId);
      const filterActive = Boolean(q || filterKind);

      let edgeAlpha = isLight ? 0.18 : 0.16;
      if (focusId) edgeAlpha = focusEdge ? 0.78 : 0.045;
      else if (filterActive) edgeAlpha = (aHit && bHit) ? 0.48 : (aHit || bHit) ? 0.14 : 0.04;

      const dx = e.b.x - e.a.x;
      const dy = e.b.y - e.a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const rA = graphNodeRadius(e.a) + 2.5;
      const rB = graphNodeRadius(e.b) + 3.5;
      if (dist <= rA + rB + 2) continue;

      const ux = dx / dist;
      const uy = dy / dist;
      const nx = -uy;
      const ny = ux;

      const sx = e.a.x + ux * rA;
      const sy = e.a.y + uy * rA;
      const tx = e.b.x - ux * rB;
      const ty = e.b.y - uy * rB;

      ctx.strokeStyle = isLight
        ? `rgba(28, 27, 25, ${edgeAlpha})`
        : `rgba(220, 216, 208, ${edgeAlpha})`;
      ctx.lineWidth = (focusEdge ? 1.55 : 1.0) / Math.max(0.75, Math.min(1.4, k));

      let endAngle = Math.atan2(ty - sy, tx - sx);
      let arrowTipX = tx;
      let arrowTipY = ty;

      ctx.beginPath();
      ctx.moveTo(sx, sy);
      if (e.curve) {
        const cx = (sx + tx) / 2 + nx * e.curve;
        const cy = (sy + ty) / 2 + ny * e.curve;
        ctx.quadraticCurveTo(cx, cy, tx, ty);
        endAngle = Math.atan2(ty - cy, tx - cx);
      } else {
        ctx.lineTo(tx, ty);
      }
      ctx.stroke();

      if (showArrows && edgeAlpha >= 0.12) {
        const arrowLen = focusEdge ? 7 : 5.5;
        const arrowHalf = focusEdge ? 2.9 : 2.2;
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        ctx.moveTo(arrowTipX, arrowTipY);
        ctx.lineTo(
          arrowTipX - Math.cos(endAngle) * arrowLen + Math.sin(endAngle) * arrowHalf,
          arrowTipY - Math.sin(endAngle) * arrowLen - Math.cos(endAngle) * arrowHalf
        );
        ctx.lineTo(
          arrowTipX - Math.cos(endAngle) * arrowLen - Math.sin(endAngle) * arrowHalf,
          arrowTipY - Math.sin(endAngle) * arrowLen + Math.cos(endAngle) * arrowHalf
        );
        ctx.closePath();
        ctx.fill();
      }
    }

    // 2. Nodes
    for (const n of nodes) {
      const searchHit = !q || n.label.toLowerCase().includes(q) || (n.projectSlug || '').toLowerCase().includes(q);
      const kindHit = !filterKind || canonicalGraphKind(n.kind) === filterKind;
      const spotlightHit = !focusId || neighbors.has(n.id);
      const isFocused = n.id === state.graphHoveredId || (state.graphSelectedNode && n.id === state.graphSelectedNode.id);
      const active = searchHit && kindHit && spotlightHit;
      const r = graphNodeRadius(n);
      const col = graphNodeColor(n);

      ctx.globalAlpha = active ? 1 : 0.16;

      // Subtle architectural outer ring for core/project hubs
      if (n.kind === 'core' || n.kind === 'project') {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 3.4, 0, Math.PI * 2);
        ctx.strokeStyle = col;
        ctx.globalAlpha = active ? 0.34 : 0.08;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.globalAlpha = active ? 1 : 0.16;
      }

      // Crisp focus ring on hover / selection
      if (isFocused) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 4.8, 0, Math.PI * 2);
        ctx.strokeStyle = fgPrimary;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }

      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = strokeBg;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // 3. Centered Below-Node Labels with Background Halo (always drawn above nodes/edges)
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    for (const n of nodes) {
      const searchHit = !q || n.label.toLowerCase().includes(q) || (n.projectSlug || '').toLowerCase().includes(q);
      const kindHit = !filterKind || canonicalGraphKind(n.kind) === filterKind;
      const spotlightHit = !focusId || neighbors.has(n.id);
      const isFocused = n.id === state.graphHoveredId || (state.graphSelectedNode && n.id === state.graphSelectedNode.id);
      const isHub = n.kind === 'core' || n.kind === 'project';
      const active = searchHit && kindHit && spotlightHit;

      if (k < 0.52 && !isFocused && !isHub && !(q && searchHit)) continue;

      const r = graphNodeRadius(n);
      const text = isFocused ? n.label : compactGraphLabel(n.label, 24);

      ctx.globalAlpha = active ? (isFocused ? 1 : 0.92) : 0.14;
      ctx.font = isFocused || isHub
        ? '600 11.5px "Segoe UI Variable Text", "Segoe UI", sans-serif'
        : '400 11px "Segoe UI Variable Text", "Segoe UI", sans-serif';

      const ly = n.y + r + 6.5;
      ctx.strokeStyle = strokeBg;
      ctx.lineWidth = 3.6 / Math.max(0.6, k);
      ctx.strokeText(text, n.x, ly);

      ctx.fillStyle = isFocused ? fgPrimary : labelColor;
      ctx.fillText(text, n.x, ly);
    }

    ctx.globalAlpha = 1;
    ctx.restore();
  }

  function scheduleGraphFrame() {
    if (state.view !== 'graph') return;
    if (state.graphAnimId) return;
    state.graphAnimId = requestAnimationFrame(graphFrameTick);
  }

  function graphFrameTick() {
    state.graphAnimId = null;
    if (state.view !== 'graph') return;

    let keepGoing = false;
    if (state.graphAlpha > 0) {
      stepGraphPhysics();
      if (state.graphAlpha > 0) keepGoing = true;
    }

    if (state.graphTargetTransform) {
      const t = state.graphTransform;
      const g = state.graphTargetTransform;
      const ease = 0.22;
      t.x += (g.x - t.x) * ease;
      t.y += (g.y - t.y) * ease;
      t.k += (g.k - t.k) * ease;
      if (Math.abs(g.x - t.x) < 0.4 && Math.abs(g.y - t.y) < 0.4 && Math.abs(g.k - t.k) < 0.003) {
        state.graphTransform = { ...g };
        state.graphTargetTransform = null;
      } else {
        keepGoing = true;
      }
    }

    drawGraph();
    if (keepGoing) scheduleGraphFrame();
  }

  async function loadAndRenderGraph() {
    syncGraphSettingsFromControls();
    const includeChats = state.graphSettings.showChats;
    const data = await api(`/api/graph?project=${encodeURIComponent(state.activeProject)}&includeChats=${includeChats}`);
    state.graphData = data;

    // Wait until flex layout has finalized full width/height
    await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => requestAnimationFrame(r));
    resizeGraphCanvas();
    rebuildGraphSimulation({ preservePositions: false, autoFit: true });
  }

  function showGraphNodeCard(node) {
    state.graphSelectedNode = node;
    const card = document.getElementById('graph-node-card');
    if (!node) {
      card.classList.add('hidden');
      if (state.view === 'graph') drawGraph();
      return;
    }
    document.getElementById('graph-node-title').textContent = node.label;
    const metaParts = [graphKindLabel(node.kind), node.projectSlug, T('{n} links', { n: node.degree })];
    if (node.wordCount) metaParts.push(T('{n} words', { n: node.wordCount }));
    document.getElementById('graph-node-meta').textContent = metaParts.join(' · ');

    const neighborsWrap = document.getElementById('graph-node-neighbors');
    neighborsWrap.innerHTML = '';
    const linked = getGraphNeighbors(node.id);
    if (linked.length > 0) {
      const lbl = document.createElement('div');
      lbl.className = 'node-neighbors-label';
      lbl.textContent = T('Linked Nodes ({n})', { n: linked.length });
      neighborsWrap.appendChild(lbl);
      for (const nb of linked.slice(0, 10)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'neighbor-chip';
        chip.title = nb.label;
        chip.innerHTML = `<i class="dot ${graphDotClass(nb.kind)}"></i><span>${escapeHtml(nb.label)}</span>`;
        chip.onclick = () => focusGraphNode(nb);
        neighborsWrap.appendChild(chip);
      }
    }

    card.classList.remove('hidden');
    if (state.view === 'graph') drawGraph();
  }

  // ---------------------------------------------------------------------------
  // Code Projects View (Claude Code, Antigravity & Codex Shared Memory Hub)
  // ---------------------------------------------------------------------------
  function formatTokenCount(n) {
    const v = Number(n || 0);
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return String(v);
  }

  function toolLabel(tool) {
    if (tool === 'claude-code' || tool === 'claude') return 'Claude Code';
    if (tool === 'antigravity') return 'Antigravity';
    if (tool === 'codex') return 'Codex';
    return T('Manual');
  }

  function decisionKindLabel(kind) {
    const map = {
      kisit: T('Constraint'),
      mimari: T('Architecture'),
      karar: T('Decision'),
      'hata-cozumu': T('Bug Fix'),
    };
    return map[kind] || T('Decision');
  }

  async function ensureSetupInfo() {
    if (!state.setupInfoCache) {
      state.setupInfoCache = await api('/api/setup-info');
    }
    return state.setupInfoCache;
  }

  function setCodeSubTab(tabName) {
    state.codeSubTab = tabName;
    document.querySelectorAll('#code-subtabs .u-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.ctab === tabName);
    });
    document.querySelectorAll('#view-code .code-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `code-panel-${tabName}`);
    });
  }

  async function loadCodeProjects(preferSlug = null) {
    const res = await api('/api/code-projects');
    state.codeProjects = res.projects || [];
    renderCodeProjectsList();

    const targetSlug = preferSlug || state.selectedCodeSlug;
    const stillExists = targetSlug && state.codeProjects.some((p) => p.slug === targetSlug);
    if (stillExists) {
      await openCodeProjectDetail(targetSlug);
    } else if (state.codeProjects.length > 0) {
      await openCodeProjectDetail(state.codeProjects[0].slug);
    } else {
      state.selectedCodeSlug = null;
      state.codeDetail = null;
      document.getElementById('code-empty-state').classList.remove('hidden');
      document.getElementById('code-detail-wrap').classList.add('hidden');
    }
  }

  function renderCodeProjectsList() {
    const list = document.getElementById('code-projects-list');
    const q = (document.getElementById('code-proj-search').value || '').trim().toLowerCase();
    const filtered = state.codeProjects.filter((p) => {
      if (!q) return true;
      return `${p.name} ${p.rootPath} ${(p.stack || []).join(' ')}`.toLowerCase().includes(q);
    });

    list.innerHTML = '';
    if (filtered.length === 0) {
      list.innerHTML = '<div class="muted-xs" style="padding:12px;">' + escapeHtml(T('No code projects yet.')) + '</div>';
      return;
    }

    for (const p of filtered) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `code-proj-item ${state.selectedCodeSlug === p.slug ? 'active' : ''}`;
      const stackText = (p.stack || []).slice(0, 2).join(' · ') || T('Code');
      const qBadge = p.openQuestionsCount > 0
        ? `<span class="code-q-dot">${T('{n} questions', { n: p.openQuestionsCount })}</span>`
        : '';
      const telemetry = p.tokenTelemetry || {};
      const thirdMeta = telemetry.totalCalls > 0
        ? T('{pct}% measured', { pct: telemetry.measuredSavedPct || 0 })
        : T('{n} symbols', { n: p.symbolCount || 0 });
      btn.innerHTML = `
        <div class="code-proj-item-top">
          <span class="code-proj-item-name">${escapeHtml(p.name)}</span>
          ${qBadge}
        </div>
        <div class="code-proj-item-meta">
          <span>${escapeHtml(stackText)}</span>
          <span>${T('{n} files', { n: p.fileCount })}</span>
          <span>${escapeHtml(thirdMeta)}</span>
        </div>
      `;
      btn.onclick = () => openCodeProjectDetail(p.slug);
      list.appendChild(btn);
    }
  }

  async function openCodeProjectDetail(slug, { preserveUi = false } = {}) {
    const switchingProject = state.selectedCodeSlug !== slug;
    state.selectedCodeSlug = slug;
    renderCodeProjectsList();
    const [detail, setupInfo] = await Promise.all([
      api(`/api/code-projects/${encodeURIComponent(slug)}`),
      ensureSetupInfo(),
    ]);
    state.codeDetail = detail;
    const p = detail.project;

    document.getElementById('code-empty-state').classList.add('hidden');
    document.getElementById('code-detail-wrap').classList.remove('hidden');

    document.getElementById('code-detail-title').textContent = p.name;
    document.getElementById('code-detail-path').textContent = p.rootPath;
    document.getElementById('code-detail-stack').innerHTML = (p.stack || [])
      .map((s) => `<span class="stack-chip">${escapeHtml(s)}</span>`)
      .join('');

    const openQBadge = document.getElementById('code-tab-q-badge');
    const openCount = (detail.questions || []).filter((item) => item.status === 'open').length;
    openQBadge.textContent = String(openCount);
    openQBadge.classList.toggle('hidden', openCount === 0);

    // Overview metrics & brief
    renderCodeBriefPanel(detail.brief, p);
    document.getElementById('code-focus-input').value = p.activeFocus || '';
    state.codeSelectedBudget = p.tokenBudget || 700;
    updateCodeBudgetPills();

    renderCodeCheckpoints(detail.checkpoints || []);
    renderCodeQuestions(detail.questions || []);
    renderCodeDecisions(detail.decisions || []);

    const activeFileQuery = (document.getElementById('code-files-search').value || '').trim();
    if (!preserveUi || !activeFileQuery) {
      renderCodeFiles(detail.files || []);
    }
    if (switchingProject || !preserveUi) {
      document.getElementById('code-slice-preview').classList.add('hidden');
      document.getElementById('code-install-status').textContent = '';
    }

    // Setup tab snippets
    document.getElementById('code-claude-mkt-add').textContent = setupInfo.claudeMarketplaceAddCmd || '';
    document.getElementById('code-claude-mkt-install').textContent = setupInfo.claudeMarketplaceInstallCmd || '';
    document.getElementById('code-claude-plugin-cmd').textContent = setupInfo.claudePluginCmd;
    document.getElementById('code-claude-mcp-cmd').textContent = setupInfo.claudeMcpAddCmd;
    document.getElementById('code-agy-plugin-path').textContent = setupInfo.antigravityPluginDir;
    document.getElementById('code-agy-mcp-json').textContent = JSON.stringify(setupInfo.geminiMcpConfig, null, 2);
    document.getElementById('code-codex-toml').textContent = setupInfo.codexMcpToml || '';
  }

  function updateCodeBudgetPills() {
    const pills = document.querySelectorAll('#code-budget-pills .budget-pill');
    let closest = null;
    let bestDiff = Infinity;
    pills.forEach((btn) => {
      const v = Number(btn.dataset.budget);
      const diff = Math.abs(v - state.codeSelectedBudget);
      if (diff < bestDiff) {
        bestDiff = diff;
        closest = btn;
      }
    });
    pills.forEach((btn) => btn.classList.toggle('active', btn === closest));
  }

  function renderCodeBriefPanel(brief, project) {
    const b = brief || { approxTokens: 0, rawRepoTokens: project.rawTokensEstimate || 0, savedPct: 0, text: '' };
    const telemetry = (b && b.tokenTelemetry) || (project && project.tokenTelemetry) || { totalCalls: 0, savedTokens: 0, measuredSavedPct: null };
    document.getElementById('code-m-capsule').textContent = `~${formatTokenCount(b.approxTokens)} token`;
    document.getElementById('code-m-raw').textContent = `~${formatTokenCount(b.rawRepoTokens)} token`;

    const savedValEl = document.getElementById('code-m-saved');
    const savedSubEl = document.getElementById('code-m-saved-sub');
    if (telemetry.totalCalls > 0 && telemetry.measuredSavedPct != null) {
      savedValEl.textContent = T('{pct}%', { pct: telemetry.measuredSavedPct });
      savedValEl.classList.add('accent-green');
      savedSubEl.textContent = T('{saved} tokens saved · {calls} calls', {
        saved: formatTokenCount(telemetry.savedTokens || 0),
        calls: telemetry.totalCalls,
      });
    } else {
      savedValEl.textContent = '—';
      savedValEl.classList.remove('accent-green');
      savedSubEl.textContent = T('Measured from real MCP / hook calls');
    }

    document.getElementById('code-m-index').textContent = T('{files} files · {symbols} symbols', { files: project.fileCount, symbols: project.symbolCount });
    document.getElementById('code-brief-badge').textContent = T('~{tokens} tokens · {chars} characters', { tokens: b.approxTokens, chars: (b.text || '').length });
    document.getElementById('code-brief-output').value = b.text || '';
  }

  function renderCodeCheckpoints(checkpoints) {
    const wrap = document.getElementById('code-checkpoints-list');
    wrap.innerHTML = '';
    if (checkpoints.length === 0) {
      wrap.innerHTML = '<div class="muted-xs">' + escapeHtml(T('No compaction (PreCompact) or manual checkpoints yet.')) + '</div>';
      return;
    }
    for (const c of checkpoints) {
      const card = document.createElement('div');
      card.className = 'code-card-row';
      const dateStr = (c.createdAt || '').replace('T', ' ').slice(0, 16);
      const nextHtml = c.nextSteps && c.nextSteps.length
        ? `<div class="code-card-body">${T('Next')}: ${escapeHtml(c.nextSteps.join(' · '))}</div>`
        : '';
      const filesHtml = c.changedFiles && c.changedFiles.length
        ? `<div class="code-card-meta"><span>${T('Files')}: ${escapeHtml(c.changedFiles.slice(0, 5).join(', '))}</span></div>`
        : '';
      card.innerHTML = `
        <div class="code-card-top">
          <div class="code-card-title">${escapeHtml(c.summary)}</div>
          <span class="kind-pill">${escapeHtml(c.triggerKind)}</span>
        </div>
        ${nextHtml}
        ${filesHtml}
        <div class="code-card-meta">
          <span>${escapeHtml(toolLabel(c.sourceTool))}</span>
          <span>${escapeHtml(dateStr)}</span>
        </div>
      `;
      wrap.appendChild(card);
    }
  }

  function renderCodeQuestions(questions) {
    const wrap = document.getElementById('code-questions-list');
    wrap.innerHTML = '';
    if (questions.length === 0) {
      wrap.innerHTML = '<div class="muted-xs">' + escapeHtml(T('No AI questions yet. Questions show up here when Claude Code, Antigravity or Codex uses the `code_ask_user` tool.')) + '</div>';
      return;
    }

    for (const q of questions) {
      const isOpen = q.status === 'open';
      const card = document.createElement('div');
      card.className = `code-card-row ${isOpen ? 'open-question' : ''}`;
      const dateStr = (q.createdAt || '').replace('T', ' ').slice(0, 16);
      const statusLabel = isOpen ? T('Awaiting Answer') : (q.status === 'promoted' ? T('Pinned as Decision') : T('Answered'));

      card.innerHTML = `
        <div class="code-card-top">
          <div class="code-card-title">${escapeHtml(q.question)}</div>
          <span class="kind-pill ${isOpen ? 'kind-kisit' : 'kind-hata-cozumu'}">${escapeHtml(statusLabel)}</span>
        </div>
        ${q.contextHint ? `<div class="code-card-body">${escapeHtml(q.contextHint)}</div>` : ''}
        ${q.retrievedContext ? `
          <details class="code-q-context-details">
            <summary>${T('Auto-retrieved low-token project context (~{n} tokens)', { n: q.tokenEstimate })}</summary>
            <pre>${escapeHtml(q.retrievedContext)}</pre>
          </details>
        ` : ''}
        ${isOpen ? `
          <form class="code-q-answer-form">
            <input type="text" class="code-q-ans-inp" placeholder="${escapeHtml(T('Write a short, clear answer (Claude Code / Antigravity / Codex can read it directly)...'))}" required />
            <button type="submit" class="btn btn-primary btn-sm">${T('Answer')}</button>
          </form>
        ` : `
          <div class="code-card-body"><strong>${T('Reply')}:</strong> ${escapeHtml(q.answer)}</div>
          <div class="inline-row">
            <button type="button" class="btn btn-sm btn-copy-q-ans">${icon('copy', 12)}<span>${T('Copy Answer + Context')}</span></button>
            ${q.status !== 'promoted' ? `<button type="button" class="btn btn-sm btn-promote-q">${icon('check', 12)}<span>${T('Pin as Decision')}</span></button>` : ''}
          </div>
        `}
        <div class="code-card-meta">
          <span>${escapeHtml(toolLabel(q.sourceTool))}</span>
          <span>${escapeHtml(dateStr)}</span>
          <span class="mono-xs">${escapeHtml(q.id)}</span>
        </div>
      `;

      const ansForm = card.querySelector('.code-q-answer-form');
      if (ansForm) {
        ansForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const val = ansForm.querySelector('.code-q-ans-inp').value.trim();
          if (!val) return;
          await api(`/api/code-projects/questions/${encodeURIComponent(q.id)}/answer`, {
            method: 'POST',
            body: { answer: val },
          });
          await refreshAllSidebarData();
          await openCodeProjectDetail(state.selectedCodeSlug);
          showToast(T('Question answered and saved to memory'), 'saved');
        });
      }

      const copyBtn = card.querySelector('.btn-copy-q-ans');
      if (copyBtn) {
        copyBtn.onclick = async () => {
          const payload = `${T('Question')}: ${q.question}\n${T('My answer')}: ${q.answer}\n\n${q.retrievedContext || ''}`.trim();
          await navigator.clipboard.writeText(payload);
          showToast(T('Answer and compact context copied'), 'wink');
        };
      }

      const promoteBtn = card.querySelector('.btn-promote-q');
      if (promoteBtn) {
        promoteBtn.onclick = async () => {
          await api(`/api/code-projects/questions/${encodeURIComponent(q.id)}/promote`, {
            method: 'POST',
            body: { kind: 'karar' },
          });
          await openCodeProjectDetail(state.selectedCodeSlug);
          showToast(T('Pinned as a permanent architecture decision'), 'saved');
        };
      }

      wrap.appendChild(card);
    }
  }

  function renderCodeDecisions(decisions) {
    const wrap = document.getElementById('code-decisions-list');
    wrap.innerHTML = '';
    if (decisions.length === 0) {
      wrap.innerHTML = '<div class="muted-xs">' + escapeHtml(T('No architecture decisions or constraints yet.')) + '</div>';
      return;
    }

    for (const d of decisions) {
      const card = document.createElement('div');
      card.className = 'code-card-row';
      const filesStr = (d.files || []).length ? `${T('Files')}: ${d.files.join(', ')}` : '';
      card.innerHTML = `
        <div class="code-card-top">
          <div class="inline-row">
            <span class="kind-pill kind-${escapeHtml(d.kind)}">${escapeHtml(decisionKindLabel(d.kind))}</span>
            <span class="code-card-title">${escapeHtml(d.title)}</span>
          </div>
          <button type="button" class="icon-btn danger-hover btn-del-dec" title="${T('Delete')}">${icon('trash', 13)}</button>
        </div>
        ${d.rationale ? `<div class="code-card-body">${escapeHtml(d.rationale)}</div>` : ''}
        <div class="code-card-meta">
          <span>${escapeHtml(toolLabel(d.sourceTool))}</span>
          ${filesStr ? `<span class="mono-xs">${escapeHtml(filesStr)}</span>` : ''}
        </div>
      `;
      card.querySelector('.btn-del-dec').onclick = async () => {
        await api(`/api/code-projects/decisions/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
        await openCodeProjectDetail(state.selectedCodeSlug);
        showToast(T('Decision deleted'));
      };
      wrap.appendChild(card);
    }
  }

  function renderCodeFiles(files) {
    const wrap = document.getElementById('code-files-list');
    document.getElementById('code-files-count').textContent = T('Showing {n} files', { n: files.length });
    wrap.innerHTML = '';
    if (files.length === 0) {
      wrap.innerHTML = '<div class="muted-xs">' + escapeHtml(T('No matching indexed files found.')) + '</div>';
      return;
    }

    for (const f of files) {
      const row = document.createElement('div');
      row.className = 'code-file-row';
      const symsHtml = (f.symbols || []).slice(0, 10).map((s) => (
        `<button type="button" class="symbol-chip" data-slice-path="${escapeHtml(f.relPath)}" data-slice-line="${s.line}">${escapeHtml(s.name)}:L${s.line}</button>`
      )).join('');

      row.innerHTML = `
        <div class="code-file-top">
          <button type="button" class="code-file-path" data-slice-path="${escapeHtml(f.relPath)}" data-slice-line="1">${escapeHtml(f.relPath)}</button>
          <span class="muted-xs code-file-stats">${T('{n} lines', { n: f.lineCount })} · ~${formatTokenCount(f.approxTokens)}t</span>
        </div>
        <div class="muted-xs">${escapeHtml(f.summary)}</div>
        ${symsHtml ? `<div class="code-file-symbols">${symsHtml}</div>` : ''}
      `;
      wrap.appendChild(row);
    }
  }

  async function previewCodeSlice(relPath, startLine) {
    if (!state.selectedCodeSlug) return;
    const s = Math.max(1, startLine - 3);
    const e = s + 42;
    try {
      const slice = await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/slice`, {
        method: 'POST',
        body: { relPath, startLine: s, endLine: e },
      });
      document.getElementById('code-slice-title').textContent = `${slice.relPath} · L${slice.startLine}–L${slice.endLine} / ${T('{n} lines', { n: slice.totalLines })} (~${slice.approxTokens} token)`;
      document.getElementById('code-slice-body').textContent = slice.content;
      const box = document.getElementById('code-slice-preview');
      box.classList.remove('hidden');
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      showToast(T('Could not open the file slice: {error}', { error: err.message }), 'oops');
    }
  }

  function openAddCodeProjectDialog(prefillPath = '', prefillName = '') {
    openDialog(T('Add Code Project'), `
      <div style="display:flex;flex-direction:column;gap:10px;">
        <input id="cp-name" type="text" placeholder="${escapeHtml(T('Project name (e.g. SaaS Backend)'))}" value="${escapeHtml(prefillName)}" />
        <div style="display:flex;gap:8px;align-items:center;">
          <button type="button" class="btn" id="cp-pick-folder" style="flex-shrink:0;display:inline-flex;align-items:center;gap:6px;">
            ${icon('folder-open', 14)}
            <span>${T('Choose Folder')}</span>
          </button>
          <input id="cp-path" type="text" placeholder="${escapeHtml(T('The selected project folder appears here...'))}" value="${escapeHtml(prefillPath)}" style="flex:1;min-width:0;" />
        </div>
        <input id="cp-focus" type="text" placeholder="${escapeHtml(T('Active focus / milestone (optional)'))}" />
        <select id="cp-budget" class="styled-select">
          <option value="400">${T('Tight Token Budget (~400 tokens)')}</option>
          <option value="700" selected>${T('Balanced Token Budget (~700 tokens)')}</option>
          <option value="1300">${T('Detailed Token Budget (~1300 tokens)')}</option>
        </select>
        <button type="button" class="btn btn-primary" id="cp-submit">${T('Index and Add')}</button>
      </div>
    `, (body) => {
      const pathInp = body.querySelector('#cp-path');
      const nameInp = body.querySelector('#cp-name');
      const pickBtn = body.querySelector('#cp-pick-folder');
      (prefillPath ? nameInp : pickBtn).focus();

      pickBtn.onclick = async () => {
        pickBtn.disabled = true;
        try {
          const res = await api('/api/system/pick-folder', { method: 'POST' });
          if (res && !res.cancelled && res.path) {
            pathInp.value = res.path;
            if (!nameInp.value.trim() && res.name) {
              nameInp.value = res.name;
            }
          }
        } catch (err) {
          showToast(T('Could not open the folder picker: {error}', { error: err.message }), 'oops');
        } finally {
          pickBtn.disabled = false;
        }
      };

      body.querySelector('#cp-submit').onclick = async () => {
        const rootPath = pathInp.value.trim();
        if (!rootPath) {
          showToast(T('Please pick a project folder with the Choose Folder button'), 'ask');
          return;
        }
        const name = nameInp.value.trim();
        const activeFocus = body.querySelector('#cp-focus').value.trim();
        const tokenBudget = Number(body.querySelector('#cp-budget').value) || 700;
        try {
          const res = await api('/api/code-projects', {
            method: 'POST',
            body: { name, rootPath, activeFocus, tokenBudget },
          });
          closeDialog();
          await refreshAllSidebarData();
          await loadCodeProjects(res.project.slug);
          showToast(T('{name} indexed ({n} files)', { name: res.project.name, n: res.indexStats.fileCount }));
        } catch (err) {
          showToast(T('Error: {error}', { error: err.message }), 'oops');
        }
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Structured Dataset Hub (Hugging Face-style Data Warehouse & Exporter)
  // ---------------------------------------------------------------------------
  function getDatasetFilterParams() {
    const sourceEl = document.getElementById('ds-filter-source');
    const projEl = document.getElementById('ds-filter-project');
    const qEl = document.getElementById('ds-search');
    const maskEl = document.getElementById('ds-mask-secrets');
    const dialectEl = document.getElementById('ds-sql-dialect');
    return {
      source: sourceEl ? sourceEl.value : 'all',
      project: projEl ? projEl.value : 'all',
      q: qEl ? qEl.value.trim() : '',
      maskSecrets: maskEl ? (maskEl.checked ? '1' : '0') : '1',
      dialect: dialectEl ? dialectEl.value : 'sqlite',
    };
  }

  function populateDatasetProjectFilter() {
    const sel = document.getElementById('ds-filter-project');
    if (!sel) return;
    const prev = sel.value || 'all';
    sel.innerHTML = '<option value="all">' + escapeHtml(T('All Projects')) + '</option>' +
      (state.projects || []).map((p) => `<option value="${escapeHtml(p.slug)}">${escapeHtml(p.name)}</option>`).join('');
    sel.value = prev;
  }

  function renderDatasetsCatalog() {
    const listEl = document.getElementById('datasets-catalog-list');
    if (!listEl) return;
    const items = state.datasets || [];
    const badge = document.getElementById('nav-badge-datasets');
    if (badge) badge.textContent = String(items.length);

    if (items.length === 0) {
      listEl.innerHTML = '<div class="muted-xs" style="padding:12px;">' + escapeHtml(T('No datasets yet.')) + '</div>';
      return;
    }

    listEl.innerHTML = items.map((ds) => {
      const active = ds.id === state.selectedDatasetId ? ' active' : '';
      const kindTag = ds.builtin
        ? (ds.category === 'tensor' ? T('Tensor Data') : T('Automatic'))
        : (ds.category === 'huggingface'
          ? T('Hugging Face')
          : (ds.category === 'safetensors'
            ? T('Tensor Data')
            : (ds.category === 'snapshot' ? T('Saved Filter') : T('Custom Data'))));
      const colCnt = Array.isArray(ds.columns) ? ds.columns.length : 0;
      return `
        <button type="button" class="ds-card${active}" data-ds-id="${escapeHtml(ds.id)}">
          <div class="ds-card-top">
            <span class="ds-card-name">${escapeHtml(ds.name)}</span>
            <span class="ds-card-count">${Number(ds.rowCount || 0)}</span>
          </div>
          <div class="ds-card-meta">
            <span>${escapeHtml(kindTag)}</span>
            <span>·</span>
            <span>${T('{n} columns', { n: colCnt })}</span>
          </div>
        </button>
      `;
    }).join('');

    listEl.querySelectorAll('.ds-card').forEach((btn) => {
      btn.onclick = () => {
        state.selectedDatasetId = btn.dataset.dsId;
        state.dsOffset = 0;
        renderDatasetsCatalog();
        loadSelectedDatasetRows();
      };
    });
  }

  function openDatasetRowDetail(row, columns) {
    const keys = (columns && columns.length ? columns.map((c) => c.name) : Object.keys(row || {}));
    const html = `<div class="ds-row-detail-grid">${keys.map((k) => {
      const v = row[k];
      const display = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v));
      return `
        <div class="ds-row-detail-item">
          <div class="ds-row-detail-key">${escapeHtml(k)}</div>
          <div class="ds-row-detail-val">${escapeHtml(display || '—')}</div>
        </div>
      `;
    }).join('')}</div>`;
    openDialog(T('Row Details'), html);
  }

  function renderDatasetTable(result) {
    const ds = result.dataset;
    const cols = ds.columns || [];
    const rows = result.rows || [];

    document.getElementById('ds-title').textContent = ds.name;
    document.getElementById('ds-desc').textContent = ds.description || '';
    document.getElementById('ds-meta-badges').innerHTML = `
      <span class="ds-badge">${T('{shown} / {total} rows', { shown: result.filteredCount, total: ds.totalRows })}</span>
      <span class="ds-badge">${T('{n} columns', { n: cols.length })}</span>
      <span class="ds-badge">${escapeHtml(ds.tableName || ds.id)}</span>
    `;
    document.getElementById('btn-ds-delete').classList.toggle('hidden', Boolean(ds.builtin));

    document.getElementById('ds-schema-pills').innerHTML = cols.map((c) => `
      <span class="ds-col-pill">
        <span>${escapeHtml(c.name)}</span>
        <span class="ds-col-type">${escapeHtml(c.type || 'TEXT')}</span>
      </span>
    `).join('');

    const thead = document.getElementById('ds-table-head');
    const tbody = document.getElementById('ds-table-body');
    thead.innerHTML = `<tr><th>#</th>${cols.map((c) => `<th>${escapeHtml(c.name)}</th>`).join('')}</tr>`;

    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${cols.length + 1}" class="muted" style="text-align:center;padding:24px;">${T('No rows match the selected filters.')}</td></tr>`;
    } else {
      tbody.innerHTML = rows.map((row, idx) => {
        const rowNum = result.offset + idx + 1;
        const tds = cols.map((c) => {
          const val = row[c.name];
          const text = val === null || val === undefined ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val));
          const compact = text.replace(/\s+/g, ' ').trim();
          const shown = compact.length > 140 ? `${compact.slice(0, 140)}…` : compact;
          return `<td title="${escapeHtml(compact.slice(0, 400))}">${escapeHtml(shown)}</td>`;
        }).join('');
        return `<tr data-row-idx="${idx}"><td class="ds-row-num">${rowNum}</td>${tds}</tr>`;
      }).join('');

      tbody.querySelectorAll('tr[data-row-idx]').forEach((tr) => {
        tr.onclick = () => {
          const rIdx = Number(tr.dataset.rowIdx);
          if (rows[rIdx]) openDatasetRowDetail(rows[rIdx], cols);
        };
      });
    }

    const startNum = result.filteredCount === 0 ? 0 : result.offset + 1;
    const endNum = Math.min(result.filteredCount, result.offset + rows.length);
    document.getElementById('ds-page-info').textContent = T('{start}–{end} of {total} records', { start: startNum, end: endNum, total: result.filteredCount });
    document.getElementById('btn-ds-prev').disabled = result.offset <= 0;
    document.getElementById('btn-ds-next').disabled = (result.offset + rows.length) >= result.filteredCount;
  }

  async function loadSelectedDatasetRows() {
    const dsId = state.selectedDatasetId || 'conversations';
    const f = getDatasetFilterParams();
    const qs = new URLSearchParams({
      source: f.source,
      project: f.project,
      q: f.q,
      maskSecrets: f.maskSecrets,
      limit: String(state.dsLimit || 50),
      offset: String(state.dsOffset || 0),
    });
    try {
      const res = await api(`/api/datasets/${encodeURIComponent(dsId)}/rows?${qs.toString()}`);
      state.dsCurrentResult = res;
      renderDatasetTable(res);
    } catch (err) {
      showToast(T('Could not load the dataset: {error}', { error: err.message }), 'oops');
    }
  }

  async function loadDatasetsHub() {
    populateDatasetProjectFilter();
    loadHuggingFaceConfig();
    try {
      const res = await api('/api/datasets');
      state.datasets = res.datasets || [];
      if (!state.datasets.some((d) => d.id === state.selectedDatasetId)) {
        state.selectedDatasetId = state.datasets[0] ? state.datasets[0].id : 'conversations';
      }
      renderDatasetsCatalog();
      await loadSelectedDatasetRows();
    } catch (err) {
      showToast(T('Could not load the data hub: {error}', { error: err.message }), 'oops');
    }
  }

  function triggerDatasetExport(datasetId, format) {
    const f = getDatasetFilterParams();
    const qs = new URLSearchParams({
      format,
      dialect: f.dialect,
      source: f.source,
      project: f.project,
      q: f.q,
      maskSecrets: f.maskSecrets,
    });
    const url = `/api/datasets/${encodeURIComponent(datasetId)}/export?${qs.toString()}`;
    const a = document.createElement('a');
    a.href = url;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast(T('{format} download started', { format: format.toUpperCase() }));
    setTimeout(() => refreshDownloadsBadge(), 600);
  }

  // ---------------------------------------------------------------------------
  // Downloaded Dataset Files View
  // ---------------------------------------------------------------------------
  function formatBytesShort(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function refreshDownloadsBadge() {
    const badge = document.getElementById('nav-badge-downloads');
    if (!badge) return;
    try {
      const res = await api('/api/datasets/downloads?limit=1');
      badge.textContent = Number(res.totalCount || 0);
    } catch {
      // ignore
    }
  }

  async function loadDownloadsView() {
    const listEl = document.getElementById('dl-list');
    const summaryEl = document.getElementById('dl-summary-badge');
    const q = (document.getElementById('dl-search')?.value || '').trim();
    const format = document.getElementById('dl-format-filter')?.value || 'all';
    if (!listEl) return;

    try {
      const qs = new URLSearchParams({ format, q, limit: '100' });
      const res = await api(`/api/datasets/downloads?${qs.toString()}`);
      const items = res.downloads || [];
      const badge = document.getElementById('nav-badge-downloads');
      if (badge) badge.textContent = Number(res.totalCount || 0);
      if (summaryEl) {
        summaryEl.textContent = T('{count} files · {size}', {
          count: Number(res.totalCount || 0),
          size: formatBytesShort(res.totalBytes || 0),
        });
      }

      if (items.length === 0) {
        listEl.innerHTML = `
          <div class="empty-state">
            ${icon('download', 26)}
            <div><b>${escapeHtml(T('No downloaded files yet'))}</b></div>
            <div class="muted" style="max-width:400px">${escapeHtml(T('Files you export from Datasets (Excel, SQL, CSV, JSONL, JSON) will appear here automatically.'))}</div>
          </div>
        `;
        return;
      }

      listEl.innerHTML = items.map((item) => {
        const fmtTag = item.format === 'sql' && item.dialect
          ? `SQL · ${item.dialect.toUpperCase()}`
          : String(item.format || '').toUpperCase();
        const dt = item.createdAt ? new Date(item.createdAt).toLocaleString(i18n.locale) : '';
        const missingTag = item.exists ? '' : `<span class="muted-xs">(${escapeHtml(T('File missing on disk'))})</span>`;
        return `
          <div class="dl-row" data-dl-id="${escapeHtml(item.id)}">
            <div class="dl-row-main">
              <span class="dl-format-pill">${escapeHtml(fmtTag)}</span>
              <div class="dl-row-info">
                <div class="dl-filename" title="${escapeHtml(item.filename)}">${escapeHtml(item.filename)}</div>
                <div class="dl-meta">
                  <span>${escapeHtml(item.datasetName)}</span>
                  <span>·</span>
                  <span>${escapeHtml(T('{n} rows', { n: Number(item.rowCount || 0) }))}</span>
                  <span>·</span>
                  <span>${escapeHtml(formatBytesShort(item.byteSize))}</span>
                  <span>·</span>
                  <span>${escapeHtml(dt)}</span>
                  ${missingTag}
                </div>
              </div>
            </div>
            <div class="dl-row-actions">
              <button type="button" class="btn btn-sm dl-btn-redownload" data-dl-id="${escapeHtml(item.id)}" ${item.exists ? '' : 'disabled'}>
                ${icon('download', 13)}
                <span>${escapeHtml(T('Download Again'))}</span>
              </button>
              <button type="button" class="icon-btn danger-hover dl-btn-delete" data-dl-id="${escapeHtml(item.id)}" title="${escapeHtml(T('Delete'))}">
                ${icon('trash', 14)}
              </button>
            </div>
          </div>
        `;
      }).join('');

      listEl.querySelectorAll('.dl-btn-redownload').forEach((btn) => {
        btn.onclick = () => {
          const id = btn.dataset.dlId;
          if (!id) return;
          const a = document.createElement('a');
          a.href = `/api/datasets/downloads/${encodeURIComponent(id)}/file`;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          a.remove();
        };
      });

      listEl.querySelectorAll('.dl-btn-delete').forEach((btn) => {
        btn.onclick = async () => {
          const id = btn.dataset.dlId;
          if (!id) return;
          try {
            await api(`/api/datasets/downloads/${encodeURIComponent(id)}`, { method: 'DELETE' });
            showToast(T('File deleted'));
            await loadDownloadsView();
          } catch (err) {
            showToast(T('Could not delete: {error}', { error: err.message }), 'oops');
          }
        };
      });
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    }
  }

  function openCreateDatasetDialog(prefillFromCurrent = false) {
    const curDs = (state.datasets || []).find((d) => d.id === state.selectedDatasetId);
    const defaultName = prefillFromCurrent && curDs ? `${curDs.name} (${T('Filtered')})` : '';
    openDialog(prefillFromCurrent ? T('Save Filtered Dataset') : T('Create / Import a New Dataset'), `
      <div style="display:flex;flex-direction:column;gap:10px;">
        <input id="ds-new-name" type="text" placeholder="${escapeHtml(T('Dataset name (e.g. Claude project Q&A)'))}" value="${escapeHtml(defaultName)}" />
        <input id="ds-new-desc" type="text" placeholder="${escapeHtml(T('Description (optional)'))}" />
        <select id="ds-new-mode" class="styled-select">
          <option value="snapshot"${prefillFromCurrent ? ' selected' : ''}>${T('Create a snapshot from the active dataset + filters')}</option>
          <option value="import"${prefillFromCurrent ? '' : ' selected'}>${T('Upload or paste a CSV / JSON / JSONL / Safetensors file')}</option>
        </select>
        <div id="ds-import-wrap" class="${prefillFromCurrent ? 'hidden' : ''}" style="display:flex;flex-direction:column;gap:8px;">
          <input id="ds-new-file" type="file" accept=".csv,.json,.jsonl,.ndjson,.safetensors,.txt" />
          <textarea id="ds-new-raw" rows="6" placeholder="${escapeHtml(T('Paste CSV, a JSON array or JSONL lines here...'))}"></textarea>
        </div>
        <button type="button" class="btn btn-primary" id="ds-new-submit">${T('Store Dataset')}</button>
      </div>
    `, (body) => {
      const modeSel = body.querySelector('#ds-new-mode');
      const importWrap = body.querySelector('#ds-import-wrap');
      const fileInp = body.querySelector('#ds-new-file');
      const rawInp = body.querySelector('#ds-new-raw');
      let fileFormatHint = '';
      let safetensorsBase64 = '';

      modeSel.onchange = () => {
        importWrap.classList.toggle('hidden', modeSel.value !== 'import');
      };
      fileInp.onchange = async () => {
        const f = fileInp.files && fileInp.files[0];
        if (!f) return;
        const ext = (f.name.split('.').pop() || '').toLowerCase();
        safetensorsBase64 = '';
        if (ext === 'safetensors') {
          fileFormatHint = 'safetensors';
          const buf = await f.arrayBuffer();
          safetensorsBase64 = fileToBase64(buf);
          rawInp.value = `[Safetensors binary: ${f.name} (${formatBytesShort(f.size)})]`;
        } else {
          fileFormatHint = ['csv', 'json', 'jsonl'].includes(ext) ? ext : '';
          rawInp.value = await f.text();
        }
        if (!body.querySelector('#ds-new-name').value.trim()) {
          body.querySelector('#ds-new-name').value = f.name.replace(/\.[^.]+$/, '');
        }
      };

      body.querySelector('#ds-new-submit').onclick = async () => {
        const name = body.querySelector('#ds-new-name').value.trim();
        const description = body.querySelector('#ds-new-desc').value.trim();
        if (!name) {
          showToast(T('Please enter a dataset name'), 'ask');
          return;
        }
        try {
          let payload;
          if (modeSel.value === 'snapshot') {
            const filters = getDatasetFilterParams();
            payload = {
              name,
              description,
              sourceDatasetId: state.selectedDatasetId || 'conversations',
              source: filters.source,
              project: filters.project,
              q: filters.q,
              maskSecrets: filters.maskSecrets !== '0',
            };
          } else if (safetensorsBase64) {
            payload = {
              name,
              description,
              safetensorsBase64,
              formatHint: 'safetensors',
            };
          } else {
            payload = {
              name,
              description,
              rawText: rawInp.value,
              formatHint: fileFormatHint,
            };
          }
          const res = await api('/api/datasets', { method: 'POST', body: payload });
          closeDialog();
          state.selectedDatasetId = res.dataset.id;
          state.dsOffset = 0;
          await loadDatasetsHub();
          showToast(T('Dataset stored ({n} rows)', { n: res.dataset.rowCount }), 'saved');
        } catch (err) {
          showToast(T('Could not save: {error}', { error: err.message }), 'oops');
        }
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Hugging Face Hub & Safetensors Integration (Pull & Push)
  // ---------------------------------------------------------------------------
  function renderHuggingFaceConfig(cfg) {
    state.hfConfig = cfg || null;
    const badge = document.getElementById('hf-cfg-badge');
    const dsPill = document.getElementById('ds-hf-status-pill');
    const clearBtn = document.getElementById('btn-hf-cfg-clear');
    const nsEl = document.getElementById('hf-cfg-namespace');
    const urlEl = document.getElementById('hf-cfg-url');
    const tokEl = document.getElementById('hf-cfg-token');
    const histEl = document.getElementById('hf-history-list');

    if (nsEl && document.activeElement !== nsEl) nsEl.value = (cfg && cfg.defaultNamespace) || '';
    if (urlEl && document.activeElement !== urlEl) urlEl.value = (cfg && cfg.hubUrl) || 'https://huggingface.co';
    if (tokEl) tokEl.value = '';

    const connected = Boolean(cfg && cfg.configured);
    const label = connected
      ? (cfg.username ? `@${cfg.username}` : (cfg.maskedToken || T('Connected')))
      : T('Not set up');

    if (badge) badge.textContent = label;
    if (dsPill) {
      dsPill.textContent = label;
      dsPill.classList.toggle('is-connected', connected);
    }
    if (clearBtn) clearBtn.classList.toggle('hidden', !(cfg && cfg.source === 'local'));

    if (histEl) {
      const history = (cfg && Array.isArray(cfg.history)) ? cfg.history : [];
      if (history.length === 0) {
        histEl.innerHTML = '';
      } else {
        histEl.innerHTML = `
          <div class="muted-xs" style="margin-top:4px;">${escapeHtml(T('Recent Hugging Face Transfers'))}</div>
          ${history.slice(0, 8).map((item) => {
            const dt = item.createdAt ? new Date(item.createdAt).toLocaleString(i18n.locale) : '';
            const dirLabel = item.direction === 'push' ? 'PUSH' : 'PULL';
            const linkHtml = item.commitUrl
              ? `<a href="${escapeHtml(item.commitUrl)}" target="_blank" rel="noopener noreferrer" class="muted-xs">${escapeHtml(T('Open on Hugging Face'))}</a>`
              : '';
            return `
              <div class="hf-history-row">
                <div class="hf-history-main">
                  <span class="hf-dir-pill">${escapeHtml(dirLabel)}</span>
                  <span class="hf-history-repo" title="${escapeHtml(item.repoId)}">${escapeHtml(item.repoId)}</span>
                  <span class="muted-xs">${escapeHtml(item.format || '')}</span>
                </div>
                <div class="hf-history-meta">
                  <span>${escapeHtml(T('{n} rows', { n: Number(item.rowCount || 0) }))}</span>
                  <span>·</span>
                  <span>${escapeHtml(formatBytesShort(item.byteSize))}</span>
                  <span>·</span>
                  <span>${escapeHtml(dt)}</span>
                  ${linkHtml ? `<span>·</span> ${linkHtml}` : ''}
                </div>
              </div>
            `;
          }).join('')}
        `;
      }
    }
  }

  async function loadHuggingFaceConfig() {
    try {
      const res = await api('/api/huggingface/config');
      if (res && res.config) renderHuggingFaceConfig(res.config);
    } catch {
      // non-fatal
    }
  }

  async function saveHuggingFaceConfig() {
    const saveBtn = document.getElementById('btn-hf-cfg-save');
    const statusEl = document.getElementById('hf-cfg-status');
    const token = document.getElementById('hf-cfg-token').value.trim();
    const defaultNamespace = document.getElementById('hf-cfg-namespace').value.trim();
    const hubUrl = document.getElementById('hf-cfg-url').value.trim();

    if (saveBtn) saveBtn.disabled = true;
    if (statusEl) statusEl.textContent = '';
    try {
      const res = await api('/api/huggingface/config', {
        method: 'POST',
        body: { token, defaultNamespace, hubUrl },
      });
      if (res && res.config) renderHuggingFaceConfig(res.config);
      if (statusEl) statusEl.textContent = T('Hugging Face settings saved');
      showToast(T('Hugging Face settings saved'), 'saved');
    } catch (err) {
      if (statusEl) statusEl.textContent = err.message;
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function testHuggingFaceConfig() {
    const testBtn = document.getElementById('btn-hf-cfg-test');
    const statusEl = document.getElementById('hf-cfg-status');
    const token = document.getElementById('hf-cfg-token').value.trim();

    if (testBtn) testBtn.disabled = true;
    if (statusEl) statusEl.textContent = T('Testing connection...');
    try {
      const res = await api('/api/huggingface/test', {
        method: 'POST',
        body: { token },
      });
      if (res && res.config) renderHuggingFaceConfig(res.config);
      const msg = T('Hugging Face connected (@{user})', { user: res.username || 'ok' });
      if (statusEl) statusEl.textContent = msg;
      showToast(msg, 'saved');
    } catch (err) {
      if (statusEl) statusEl.textContent = err.message;
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    } finally {
      if (testBtn) testBtn.disabled = false;
    }
  }

  async function clearHuggingFaceConfig() {
    const statusEl = document.getElementById('hf-cfg-status');
    try {
      const res = await api('/api/huggingface/config', { method: 'DELETE' });
      if (res && res.config) renderHuggingFaceConfig(res.config);
      if (statusEl) statusEl.textContent = T('Hugging Face token cleared');
      showToast(T('Hugging Face token cleared'));
    } catch (err) {
      if (statusEl) statusEl.textContent = err.message;
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    }
  }

  function openHfPullDialog() {
    openDialog(T('Pull from Hugging Face Hub'), `
      <div class="hf-dialog-stack">
        <div class="hf-dialog-row">
          <input id="hf-pull-search-q" type="search" style="flex:1;" placeholder="${escapeHtml(T('Search Hugging Face Hub (e.g. turkish, embeddings, qa)...'))}" />
          <select id="hf-pull-type" class="styled-select">
            <option value="dataset">${escapeHtml(T('Dataset'))}</option>
            <option value="model">${escapeHtml(T('Model (Safetensors)'))}</option>
          </select>
          <button type="button" class="btn btn-sm" id="hf-pull-search-btn">${escapeHtml(T('Search Hub'))}</button>
        </div>
        <div id="hf-pull-search-results" class="hf-search-results hidden"></div>

        <div class="hf-dialog-row">
          <label class="hf-dialog-field" style="flex:1;">
            <span class="muted-xs">${escapeHtml(T('Repository ID (owner/name)'))}</span>
            <input id="hf-pull-repo" type="text" placeholder="owner/repo-name" />
          </label>
          <button type="button" class="btn btn-sm" id="hf-pull-inspect-btn" style="margin-top:16px;">${escapeHtml(T('Inspect Repo'))}</button>
        </div>
        <div id="hf-pull-inspect-box" class="hf-inspect-box hidden"></div>

        <div class="hf-dialog-grid">
          <label class="hf-dialog-field">
            <span class="muted-xs">${escapeHtml(T('Pull Mode'))}</span>
            <select id="hf-pull-mode" class="styled-select">
              <option value="auto">${escapeHtml(T('Auto (Safetensors or Rows)'))}</option>
              <option value="safetensors">${escapeHtml(T('Safetensors (.safetensors)'))}</option>
              <option value="rows">${escapeHtml(T('Dataset Rows (Hub Viewer)'))}</option>
              <option value="file">${escapeHtml(T('Raw File (JSONL / JSON / CSV)'))}</option>
            </select>
          </label>
          <label class="hf-dialog-field">
            <span class="muted-xs">${escapeHtml(T('Max Rows'))}</span>
            <input id="hf-pull-length" type="number" min="1" max="1000" value="100" />
          </label>
        </div>

        <div class="hf-dialog-grid">
          <label class="hf-dialog-field">
            <span class="muted-xs">${escapeHtml(T('File Path or Split'))}</span>
            <input id="hf-pull-file" type="text" placeholder="data/tensors.safetensors / train" />
          </label>
          <label class="hf-dialog-field">
            <span class="muted-xs">${escapeHtml(T('Local Dataset Name (optional)'))}</span>
            <input id="hf-pull-name" type="text" placeholder="HF Tensor Dataset" />
          </label>
        </div>

        <label class="inline-check">
          <input id="hf-pull-import-semantic" type="checkbox" checked />
          <span>${escapeHtml(T('Import compatible embedding vectors into Semantic Search'))}</span>
        </label>

        <div id="hf-pull-status" class="status-text"></div>
        <button type="button" class="btn btn-primary" id="hf-pull-submit">${escapeHtml(T('Pull Data / Tensors'))}</button>
      </div>
    `, (body) => {
      const qInp = body.querySelector('#hf-pull-search-q');
      const typeSel = body.querySelector('#hf-pull-type');
      const searchBtn = body.querySelector('#hf-pull-search-btn');
      const resultsEl = body.querySelector('#hf-pull-search-results');
      const repoInp = body.querySelector('#hf-pull-repo');
      const inspectBtn = body.querySelector('#hf-pull-inspect-btn');
      const inspectBox = body.querySelector('#hf-pull-inspect-box');
      const modeSel = body.querySelector('#hf-pull-mode');
      const fileInp = body.querySelector('#hf-pull-file');
      const lenInp = body.querySelector('#hf-pull-length');
      const nameInp = body.querySelector('#hf-pull-name');
      const semCheck = body.querySelector('#hf-pull-import-semantic');
      const statusEl = body.querySelector('#hf-pull-status');
      const submitBtn = body.querySelector('#hf-pull-submit');
      let inspectedSplit = { config: '', split: '' };

      async function runInspect(repoId) {
        const clean = String(repoId || repoInp.value || '').trim();
        if (!clean) {
          showToast(T('Please enter a repository ID'), 'ask');
          return;
        }
        inspectBox.classList.remove('hidden');
        inspectBox.textContent = T('Inspecting repository...');
        try {
          const qs = new URLSearchParams({ repoId: clean, repoType: typeSel.value });
          const res = await api(`/api/huggingface/inspect?${qs.toString()}`);
          const stFiles = res.safetensorFiles || [];
          const splits = res.splits || [];
          const otherFiles = (res.files || []).filter((f) => f.ext !== '.safetensors');
          if (splits[0]) inspectedSplit = splits[0];
          if (stFiles[0] && (typeSel.value === 'model' || splits.length === 0)) {
            fileInp.value = stFiles[0].path;
            modeSel.value = 'safetensors';
          } else if (splits[0]) {
            fileInp.value = `${splits[0].config}/${splits[0].split}`;
            modeSel.value = 'rows';
          } else if (otherFiles[0]) {
            fileInp.value = otherFiles[0].path;
            modeSel.value = 'file';
          }
          const chips = [
            ...stFiles.slice(0, 6).map((f) => `<button type="button" class="btn btn-sm hf-pick-file" data-mode="safetensors" data-val="${escapeHtml(f.path)}">${escapeHtml(f.path)} (${escapeHtml(formatBytesShort(f.size))})</button>`),
            ...splits.slice(0, 4).map((s) => `<button type="button" class="btn btn-sm hf-pick-split" data-cfg="${escapeHtml(s.config)}" data-split="${escapeHtml(s.split)}">${escapeHtml(s.config)}/${escapeHtml(s.split)}</button>`),
            ...otherFiles.slice(0, 4).map((f) => `<button type="button" class="btn btn-sm hf-pick-file" data-mode="file" data-val="${escapeHtml(f.path)}">${escapeHtml(f.path)}</button>`),
          ];
          inspectBox.innerHTML = `
            <div><b>${escapeHtml(res.repoId)}</b> · ${escapeHtml(T('{n} safetensors · {s} splits', { n: stFiles.length, s: splits.length }))}</div>
            <div class="hf-dialog-row">${chips.join('')}</div>
          `;
          inspectBox.querySelectorAll('.hf-pick-file').forEach((btn) => {
            btn.onclick = () => {
              modeSel.value = btn.dataset.mode;
              fileInp.value = btn.dataset.val;
            };
          });
          inspectBox.querySelectorAll('.hf-pick-split').forEach((btn) => {
            btn.onclick = () => {
              modeSel.value = 'rows';
              inspectedSplit = { config: btn.dataset.cfg, split: btn.dataset.split };
              fileInp.value = `${btn.dataset.cfg}/${btn.dataset.split}`;
            };
          });
        } catch (err) {
          inspectBox.textContent = err.message;
        }
      }

      searchBtn.onclick = async () => {
        resultsEl.classList.remove('hidden');
        resultsEl.innerHTML = `<div class="muted-xs">${escapeHtml(T('Searching Hugging Face Hub...'))}</div>`;
        try {
          const qs = new URLSearchParams({ q: qInp.value.trim(), repoType: typeSel.value, limit: '10' });
          const res = await api(`/api/huggingface/search?${qs.toString()}`);
          const items = res.items || [];
          if (items.length === 0) {
            resultsEl.innerHTML = `<div class="muted-xs">${escapeHtml(T('No matching repositories found'))}</div>`;
            return;
          }
          resultsEl.innerHTML = items.map((it) => `
            <button type="button" class="hf-search-item" data-repo="${escapeHtml(it.id)}">
              <span>${escapeHtml(it.id)}</span>
              <span class="muted-xs">${Number(it.downloads || 0).toLocaleString(i18n.locale)} ↓</span>
            </button>
          `).join('');
          resultsEl.querySelectorAll('.hf-search-item').forEach((btn) => {
            btn.onclick = () => {
              repoInp.value = btn.dataset.repo;
              runInspect(btn.dataset.repo);
            };
          });
        } catch (err) {
          resultsEl.innerHTML = `<div class="muted-xs">${escapeHtml(err.message)}</div>`;
        }
      };

      inspectBtn.onclick = () => runInspect(repoInp.value);

      submitBtn.onclick = async () => {
        const repoId = repoInp.value.trim();
        if (!repoId) {
          showToast(T('Please enter a repository ID'), 'ask');
          return;
        }
        submitBtn.disabled = true;
        statusEl.textContent = T('Pulling from Hugging Face...');
        try {
          const mode = modeSel.value;
          const fileOrSplit = fileInp.value.trim();
          let filePath = '';
          let config = inspectedSplit.config || '';
          let split = inspectedSplit.split || '';
          if (mode === 'rows' && fileOrSplit) {
            if (fileOrSplit.includes('/')) {
              const [c, s] = fileOrSplit.split('/');
              config = c;
              split = s;
            } else {
              split = fileOrSplit;
            }
          } else if (fileOrSplit) {
            filePath = fileOrSplit;
          }

          const res = await api('/api/huggingface/pull', {
            method: 'POST',
            body: {
              repoId,
              repoType: typeSel.value,
              mode,
              filePath,
              config,
              split,
              length: Number(lenInp.value) || 100,
              datasetName: nameInp.value.trim(),
              importIntoSemantic: Boolean(semCheck.checked),
            },
          });
          closeDialog();
          state.selectedDatasetId = res.dataset.id;
          state.dsOffset = 0;
          await loadDatasetsHub();
          const msg = res.tensorCount > 0
            ? T('Pulled {n} rows & {t} tensors from {repo}', { n: res.rowCount, t: res.tensorCount, repo: res.repoId })
            : T('Pulled {n} rows from {repo}', { n: res.rowCount, repo: res.repoId });
          showToast(msg, 'saved');
        } catch (err) {
          statusEl.textContent = err.message;
          showToast(T('Error: {error}', { error: err.message }), 'oops');
        } finally {
          submitBtn.disabled = false;
        }
      };
    });
  }

  function openHfPushDialog() {
    const dsId = state.selectedDatasetId || 'tensors';
    const curDs = (state.datasets || []).find((d) => d.id === dsId);
    const cfg = state.hfConfig || {};
    const ns = cfg.defaultNamespace || cfg.username || '';
    const defaultRepoSlug = `omnibase-${String(dsId).replace(/[^a-z0-9_-]+/gi, '-').toLowerCase()}`;
    const defaultRepoId = ns ? `${ns}/${defaultRepoSlug}` : defaultRepoSlug;
    const tokenHint = cfg.configured
      ? ''
      : `<div class="hf-inspect-box">
           <span>${escapeHtml(T('No token saved yet. Configure your HF token in Settings → AI & Developer to push data.'))}</span>
           <div><button type="button" class="btn btn-sm" id="hf-push-open-settings">${escapeHtml(T('Configure HF Token'))}</button></div>
         </div>`;

    openDialog(T('Push to Hugging Face Hub'), `
      <div class="hf-dialog-stack">
        ${tokenHint}
        <div class="hf-inspect-box">
          <div><b>${escapeHtml(curDs ? curDs.name : dsId)}</b></div>
          <div class="muted-xs">${escapeHtml(dsId)} · ${escapeHtml(T('{n} rows', { n: Number(curDs ? curDs.rowCount : 0) }))}</div>
        </div>

        <label class="hf-dialog-field">
          <span class="muted-xs">${escapeHtml(T('Target Repository ID (owner/name)'))}</span>
          <input id="hf-push-repo" type="text" value="${escapeHtml(defaultRepoId)}" placeholder="username/omnibase-tensors" />
        </label>

        <div class="hf-dialog-grid">
          <label class="hf-dialog-field">
            <span class="muted-xs">${escapeHtml(T('Repo Type'))}</span>
            <select id="hf-push-type" class="styled-select">
              <option value="dataset" selected>${escapeHtml(T('Dataset'))}</option>
              <option value="model">${escapeHtml(T('Model (Safetensors)'))}</option>
            </select>
          </label>
          <label class="hf-dialog-field">
            <span class="muted-xs">${escapeHtml(T('Export Format'))}</span>
            <select id="hf-push-format" class="styled-select">
              <option value="both" selected>${escapeHtml(T('Safetensors + JSONL (Recommended)'))}</option>
              <option value="safetensors">${escapeHtml(T('Safetensors (.safetensors)'))}</option>
              <option value="jsonl">JSONL (.jsonl)</option>
              <option value="csv">CSV (.csv)</option>
              <option value="json">JSON (.json)</option>
            </select>
          </label>
        </div>

        <label class="hf-dialog-field">
          <span class="muted-xs">${escapeHtml(T('Commit Message'))}</span>
          <input id="hf-push-msg" type="text" value="${escapeHtml(`Sync ${dsId} from OmniBase`)}" />
        </label>

        <div class="hf-dialog-row">
          <label class="inline-check">
            <input id="hf-push-private" type="checkbox" checked />
            <span>${escapeHtml(T('Private repository'))}</span>
          </label>
          <label class="inline-check">
            <input id="hf-push-create" type="checkbox" checked />
            <span>${escapeHtml(T('Create repository if missing'))}</span>
          </label>
        </div>

        <div id="hf-push-status" class="status-text"></div>
        <button type="button" class="btn btn-primary" id="hf-push-submit">${escapeHtml(T('Push to Hub'))}</button>
      </div>
    `, (body) => {
      const cfgBtn = body.querySelector('#hf-push-open-settings');
      if (cfgBtn) {
        cfgBtn.onclick = () => {
          closeDialog();
          switchView('connect');
          if (state.switchSettingsTab) state.switchSettingsTab('developer');
        };
      }
      const submitBtn = body.querySelector('#hf-push-submit');
      const statusEl = body.querySelector('#hf-push-status');
      submitBtn.onclick = async () => {
        const repoId = body.querySelector('#hf-push-repo').value.trim();
        if (!repoId) {
          showToast(T('Please enter a repository ID'), 'ask');
          return;
        }
        submitBtn.disabled = true;
        statusEl.textContent = T('Pushing to Hugging Face...');
        try {
          const filters = getDatasetFilterParams();
          const res = await api('/api/huggingface/push', {
            method: 'POST',
            body: {
              datasetId: dsId,
              repoId,
              repoType: body.querySelector('#hf-push-type').value,
              format: body.querySelector('#hf-push-format').value,
              commitMessage: body.querySelector('#hf-push-msg').value.trim(),
              isPrivate: body.querySelector('#hf-push-private').checked,
              createRepo: body.querySelector('#hf-push-create').checked,
              source: filters.source,
              project: filters.project,
              q: filters.q,
              maskSecrets: filters.maskSecrets !== '0',
            },
          });
          await loadHuggingFaceConfig();
          const msg = T('Pushed {n} rows to {repo}', { n: res.rowCount, repo: res.repoId });
          statusEl.innerHTML = `${escapeHtml(msg)} · <a href="${escapeHtml(res.commitUrl || res.repoUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(T('Open on Hugging Face'))}</a>`;
          showToast(msg, 'saved');
        } catch (err) {
          statusEl.textContent = err.message;
          showToast(T('Error: {error}', { error: err.message }), 'oops');
        } finally {
          submitBtn.disabled = false;
        }
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Connect / Settings View
  // ---------------------------------------------------------------------------
  let semanticPollTimer = null;
  async function loadSemanticStatus() {
    let s;
    try {
      s = await api('/api/semantic/status');
    } catch {
      return;
    }
    const badge = document.getElementById('semantic-badge');
    const statusEl = document.getElementById('semantic-status');
    const urlInp = document.getElementById('semantic-url');
    const modelInp = document.getElementById('semantic-model');
    if (document.activeElement !== urlInp) urlInp.value = s.url || '';
    if (document.activeElement !== modelInp) modelInp.value = s.model || '';
    document.getElementById('semantic-enabled').checked = Boolean(s.enabled);
    document.getElementById('btn-semantic-reindex').disabled = !s.enabled || s.indexing;

    if (!s.enabled) badge.textContent = T('Off');
    else if (s.indexing) badge.textContent = T('Indexing {done}/{total}', { done: s.progress.done, total: s.progress.total });
    else if (s.ready) badge.textContent = T('On · {n}/{total} items indexed', { n: s.indexedItems, total: s.totalItems });
    else badge.textContent = T('On · not indexed yet');
    statusEl.textContent = s.lastError ? `${T('Last warning')}: ${s.lastError}` : '';

    clearTimeout(semanticPollTimer);
    if (s.indexing && state.view === 'connect') semanticPollTimer = setTimeout(loadSemanticStatus, 1500);
  }

  /** Fills an avatar: the cached Google picture, else the name's first letter. */
  function fillAvatar(el, s) {
    if (!el) return;
    el.textContent = '';
    if (s.accountAvatar) {
      const img = document.createElement('img');
      img.alt = '';
      // checked time busts the cache when the picture changes
      img.src = `/api/cloud-sync/avatar?v=${encodeURIComponent(s.accountCheckedAt || '')}`;
      img.onerror = () => { el.textContent = initialOf(s); };
      el.appendChild(img);
    } else {
      el.textContent = initialOf(s);
    }
  }

  function initialOf(s) {
    const src = (s.accountName || s.accountEmail || '').trim();
    return src ? src.charAt(0).toLocaleUpperCase(i18n.locale) : '';
  }

  /** Shows who is signed in: sidebar chip and the Connect page card. */
  function renderAccount(s) {
    const linked = Boolean(s && s.configured);
    const invalid = linked && s.accountValid === false;
    let statusText = T('Connect your Google account');
    if (invalid) statusText = T('Connection expired, connect again');
    else if (linked && s.accountProvider === 'google') statusText = T('Connected with Google');
    else if (linked && s.accountProvider === 'email') statusText = T('Connected with email');
    else if (linked) statusText = T('Connected');
    const name = linked ? (s.accountName || s.accountEmail || T('Connected')) : T('Not connected');
    const cleanAccountName = linked && !invalid ? String(s.accountName || '').trim() : '';
    state.accountFirstName = cleanAccountName ? cleanAccountName.split(/\s+/)[0] : '';

    const chip = document.getElementById('sidebar-account');
    if (chip) {
      chip.classList.toggle('is-connected', linked && !invalid);
      chip.classList.toggle('is-invalid', invalid);
      document.getElementById('sidebar-account-name').textContent = name;
      document.getElementById('sidebar-account-sub').textContent = linked && s.accountEmail && !invalid ? s.accountEmail : statusText;
      fillAvatar(document.getElementById('sidebar-account-avatar'), linked ? s : {});
    }

    const card = document.getElementById('cloud-account-card');
    if (card) {
      card.classList.toggle('is-connected', linked && !invalid);
      card.classList.toggle('is-invalid', invalid);
      document.getElementById('cloud-account-name').textContent = name;
      document.getElementById('cloud-account-email').textContent = linked && s.accountName ? (s.accountEmail || '') : '';
      const st = document.getElementById('cloud-account-status');
      st.innerHTML = '<span class="account-dot"></span><span></span>';
      st.lastElementChild.textContent = statusText;
      fillAvatar(document.getElementById('cloud-account-avatar'), linked ? s : {});
      const pairBtn = document.getElementById('btn-cloud-google-pair');
      if (pairBtn) pairBtn.textContent = linked && !invalid ? T('Change Account') : T('Connect Your Google Account (omnibase.com.tr)');
    }

    renderWelcomeTexts();
  }

  async function loadAccountChip() {
    try {
      let s = await api('/api/cloud-sync/status');
      renderAccount(s);
      // Linked before this version: ask the cloud once for the name and picture
      if (s.configured && !s.accountCheckedAt) {
        const r = await api('/api/cloud-sync/profile', { method: 'POST' });
        s = r.status || s;
        renderAccount(s);
      }
    } catch {
      // local server not ready: the chip keeps its default text
    }
  }

  async function loadCloudSyncStatus() {
    try {
      const s = await api('/api/cloud-sync/status');
      const urlInp = document.getElementById('cloud-sync-url');
      const tokenInp = document.getElementById('cloud-sync-token');
      const autoInp = document.getElementById('cloud-sync-auto');
      const badge = document.getElementById('cloud-sync-badge');
      const statusEl = document.getElementById('cloud-sync-status');

      urlInp.value = s.url || 'https://omnibase.com.tr/api.php';
      tokenInp.placeholder = s.hasToken ? T('Token saved (linked with Google)') : T('Sync Token (filled in automatically, or enter it manually)');
      autoInp.checked = Boolean(s.autoSync);
      renderAccount(s);

      if (s.configured) {
        badge.textContent = s.lastPushAt
          ? `${T('Last backup')}: ${new Date(s.lastPushAt).toLocaleString(i18n.locale, { dateStyle: 'short', timeStyle: 'short' })}`
          : T('Connected (not backed up yet)');
      } else {
        badge.textContent = T('Not set up');
      }
      statusEl.textContent = s.lastError ? `${T('Last warning')}: ${s.lastError}` : '';
      renderEncryptionBox(s);
    } catch {
      // ignore
    }
  }

  // End-to-end encryption controls. Mode: enable (set a passphrase), unlock (enter the existing one), on.
  let e2eForcedMode = null;
  function renderEncryptionBox(s) {
    const box = document.getElementById('e2e-box');
    box.classList.toggle('hidden', !s.configured);
    if (!s.configured) return;
    let mode = s.encryption ? 'on' : 'enable';
    if (s.lastErrorCode === 'e2e-locked') mode = 'unlock';
    if (e2eForcedMode && !s.encryption) mode = e2eForcedMode;
    const badge = document.getElementById('e2e-badge');
    badge.textContent = mode === 'on' ? T('On') : mode === 'unlock' ? T('Locked') : T('Off');
    badge.classList.toggle('e2e-on', mode === 'on');
    document.getElementById('e2e-pass-row').classList.toggle('hidden', mode === 'on');
    document.getElementById('e2e-passphrase2').classList.toggle('hidden', mode !== 'enable');
    document.getElementById('e2e-passphrase').placeholder = mode === 'unlock'
      ? T('Your encryption passphrase')
      : T('Encryption passphrase (at least 10 characters)');
    document.getElementById('btn-e2e-enable').classList.toggle('hidden', mode !== 'enable');
    document.getElementById('btn-e2e-unlock').classList.toggle('hidden', mode !== 'unlock');
    document.getElementById('btn-e2e-disable').classList.toggle('hidden', mode !== 'on');
  }

  const E2E_ERRORS = {
    'e2e-weak': 'The passphrase must be at least 10 characters long',
    'e2e-exists': 'Your cloud backup is already encrypted. Enter its passphrase to unlock it.',
    'e2e-wrong-passphrase': 'Wrong encryption passphrase',
    'e2e-unsupported': 'The website does not support encryption yet. Update api.php on your hosting first.',
    'e2e-locked': 'Unlock encryption first',
    'e2e-not-set-up': 'Your cloud backup is not encrypted',
  };

  async function runEncryptionAction(action) {
    const statusEl = document.getElementById('e2e-status');
    const p1 = document.getElementById('e2e-passphrase');
    const p2 = document.getElementById('e2e-passphrase2');
    if (action === 'enable' && p1.value !== p2.value) {
      statusEl.textContent = T('The two passphrases do not match');
      return;
    }
    if (action === 'disable' && !confirm(T('Turn off encryption? The cloud copy will be uploaded again as readable text.'))) return;
    const buttons = ['btn-e2e-enable', 'btn-e2e-unlock', 'btn-e2e-disable'].map((id) => document.getElementById(id));
    buttons.forEach((b) => { b.disabled = true; });
    statusEl.textContent = action === 'disable' ? T('Uploading readable copy...') : T('Encrypting and uploading...');
    try {
      await api('/api/cloud-sync/encryption', { method: 'POST', body: { action, passphrase: p1.value } });
      p1.value = '';
      p2.value = '';
      e2eForcedMode = null;
      statusEl.textContent = '';
      showToast(action === 'disable' ? T('Encryption turned off') : action === 'unlock' ? T('Encrypted backup unlocked') : T('Encryption turned on'), 'saved');
      await refreshAllSidebarData();
    } catch (err) {
      if (err.code === 'e2e-exists') e2eForcedMode = 'unlock';
      statusEl.textContent = E2E_ERRORS[err.code] ? T(E2E_ERRORS[err.code]) : err.message;
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
      await loadCloudSyncStatus();
    }
  }

  async function loadSyncSourcesStatus() {
    const container = document.getElementById('sync-sources-list');
    if (!container) return;
    try {
      const data = await api('/api/sync/sources');
      const sources = Array.isArray(data.sources) ? data.sources : [];
      if (sources.length === 0) {
        container.innerHTML = '<span class="muted">' + escapeHtml(T('No sync records yet.')) + '</span><span></span>';
        return;
      }
      container.innerHTML = sources.map((s) => {
        const acct = s.accountEmail ? ` · ${escapeHtml(s.accountEmail)}` : '';
        const when = s.lastSyncAt
          ? new Date(s.lastSyncAt).toLocaleString(i18n.locale, { dateStyle: 'short', timeStyle: 'short' })
          : T('Not synced yet');
        const errPart = s.lastError ? ` · ${T('Warning')}: ${escapeHtml(s.lastError)}` : '';
        return `
          <span class="muted">${escapeHtml(s.label || s.source)}</span>
          <code>${T('{n} chats', { n: Number(s.totalSynced || 0) })} · ${T('Last')}: ${escapeHtml(when)}${acct}${errPart}</code>
        `;
      }).join('');
    } catch {
      container.innerHTML = '<span class="muted">' + escapeHtml(T('Could not get the sync status.')) + '</span><span></span>';
    }
  }

  // ---------------------------------------------------------------------------
  // Weekly summary
  // ---------------------------------------------------------------------------
  let weekOffset = 0;
  const WEEK_KINDS = [
    ['chats', '{n} chat', '{n} chats', 'Chats'],
    ['notes', '{n} note', '{n} notes', 'Notes'],
    ['facts', '{n} new fact', '{n} new facts', 'Facts'],
    ['decisions', '{n} decision', '{n} decisions', 'Decisions'],
  ];

  function weekCountsText(counts) {
    return WEEK_KINDS.filter(([k]) => counts[k] > 0)
      .map(([k, one, many]) => T(counts[k] === 1 ? one : many, { n: counts[k] })).join(', ');
  }

  /** "2026-12-21" as a local date; new Date() alone would read it as UTC */
  function localDate(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function weekSentence(week) {
    if (week.total === 0) return T(week.offset === 0 ? 'Nothing saved yet this week. I am ready when you are.' : 'Nothing was saved that week.');
    const parts = [T(week.offset === 0 ? 'So far this week: {list}.' : 'That week: {list}.', { list: weekCountsText(week.counts) })];
    if (week.topProject && week.topProject.count > 1) parts.push(T('Most of it was about {project}.', { project: week.topProject.name }));
    if (week.offset === 0 && week.openTasks > 0) parts.push(T(week.openTasks === 1 ? '{n} task is still open.' : '{n} tasks are still open.', { n: week.openTasks }));
    return parts.join(' ');
  }

  async function loadWeek() {
    const week = await api(`/api/weekly?offset=${weekOffset}`);
    const short = { day: 'numeric', month: 'short' };
    document.getElementById('week-title').textContent = T(week.offset === 0 ? 'This week' : week.offset === -1 ? 'Last week' : 'Week summary');
    document.getElementById('week-range').textContent = `${localDate(week.start).toLocaleDateString(i18n.locale, short)} – ${localDate(week.end).toLocaleDateString(i18n.locale, short)}`;
    document.getElementById('btn-week-next').disabled = week.offset === 0;
    const max = Math.max(1, ...week.days.map((d) => d.total));
    const today = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD in local time
    const body = document.getElementById('week-body');
    body.innerHTML = `
      <div class="week-say">${window.nodi(week.total === 0 ? 'idle' : 'talk', 4)}<div class="nodi-bubble">${escapeHtml(weekSentence(week))}</div></div>
      <div class="week-stats">
        ${WEEK_KINDS.map(([k, , , label]) => {
          const diff = week.counts[k] - week.previous[k];
          return `<div class="digest-kpi"><span class="muted-xs">${escapeHtml(T(label))}</span><strong>${week.counts[k]}</strong><span class="muted-xs">${escapeHtml(T('Week before: {n}', { n: week.previous[k] }))}${diff > 0 ? ` (+${diff})` : ''}</span></div>`;
        }).join('')}
      </div>
      <div class="week-bars" role="list" aria-label="${escapeHtml(T('Saved per day'))}">
        ${week.days.map((d) => {
          const name = localDate(d.date).toLocaleDateString(i18n.locale, { weekday: 'short' });
          const detail = `${localDate(d.date).toLocaleDateString(i18n.locale, { weekday: 'long', day: 'numeric', month: 'long' })}: ${weekCountsText(d) || T('nothing saved')}`;
          return `<div class="week-bar${d.date === today ? ' is-today' : ''}" role="listitem" title="${escapeHtml(detail)}" aria-label="${escapeHtml(detail)}"><span class="week-bar-n">${d.total || ''}</span><span class="week-bar-track"><i style="height:${Math.round((d.total / max) * 100)}%"></i></span><span class="week-bar-day">${escapeHtml(name)}</span></div>`;
        }).join('')}
      </div>
      <div class="week-chats">${week.chats.map((c) => `<button type="button" class="week-chat" data-chat="${escapeHtml(c.id)}">${sourceTagHtml(c.source)}<span>${escapeHtml(c.title)}</span></button>`).join('')}</div>
    `;
    body.querySelectorAll('.week-chat').forEach((btn) => {
      btn.onclick = async () => {
        switchView('chats');
        await openChatDetail(btn.dataset.chat);
      };
    });
  }

  /** Once a week, Nodi sums up the week that ended */
  async function greetNewWeek() {
    const now = new Date();
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7)).toLocaleDateString('sv-SE');
    if (localStorage.getItem('cv_week_seen') === monday) return;
    const week = await api('/api/weekly?offset=-1');
    if (week.total > 0) {
      if (!document.getElementById('nodi-card').classList.contains('hidden')) return; // a reminder comes first; try next time
      showNodiCard('wave', T('Last week you saved {list}.', { list: weekCountsText(week.counts) }), [
        [T('Show the summary'), () => { weekOffset = -1; switchView('digest'); }],
        [T('Close'), () => {}],
      ]);
    }
    localStorage.setItem('cv_week_seen', monday);
  }

  // ---------------------------------------------------------------------------
  // Reminders
  // ---------------------------------------------------------------------------
  const REMINDER_ERRORS = {
    REMINDER_PAST: 'That time has passed. Pick a later one.',
    REMINDER_INVALID: 'I could not understand that date or time.',
    REMINDER_WHEN: 'Add when, for example "Friday 3pm" or "in 2 hours".',
    REMINDER_WHAT: 'What should I remind you about?',
  };

  function reminderWhen(iso) {
    const d = new Date(iso);
    const now = new Date();
    const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
    const time = d.toLocaleTimeString(i18n.locale, { hour: '2-digit', minute: '2-digit' });
    const day = days === 0 ? T('Today') : days === 1 ? T('Tomorrow') : d.toLocaleDateString(i18n.locale, days > 1 && days < 7
      ? { weekday: 'long' }
      : { day: 'numeric', month: 'long', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
    return `${day} ${time}`;
  }

  function repeatLabel(repeat) {
    return { daily: T('every day'), weekly: T('every week'), monthly: T('every month') }[repeat] || '';
  }

  /** Nodi in the corner with something that waits for an answer; a toast moves up to stay readable */
  function showNodiCard(mood, text, actions, note = '') {
    const el = document.getElementById('nodi-card');
    el.innerHTML = `
      <div class="nodi-bubble"><span class="toast-name">Nodi</span>${escapeHtml(text)}${note ? `<span class="muted-xs nodi-card-note">${escapeHtml(note)}</span>` : ''}
        <div class="nodi-card-actions">${actions.map(([label], i) => `<button type="button" data-act="${i}">${escapeHtml(label)}</button>`).join('')}</div>
      </div>
      <button type="button" class="nodi-btn" title="Nodi" aria-label="Nodi">${window.nodi(mood, 3)}</button>
    `;
    el.querySelector('.nodi-btn').onclick = openNodiDialog;
    el.querySelectorAll('[data-act]').forEach((btn) => {
      btn.onclick = () => {
        hideNodiCard();
        actions[Number(btn.dataset.act)][1]();
      };
    });
    el.classList.remove('hidden');
    document.body.style.setProperty('--nodi-card-h', `${el.offsetHeight + 10}px`);
  }

  function hideNodiCard() {
    document.getElementById('nodi-card').classList.add('hidden');
    document.body.style.removeProperty('--nodi-card-h');
  }

  let shownReminderId = null;

  async function loadReminders() {
    const { reminders } = await api('/api/reminders');
    const due = reminders.filter((r) => r.isDue);
    const first = due[0];
    if (first) {
      const answer = (path, body = {}) => async () => {
        shownReminderId = null;
        try {
          await api(`/api/reminders/${encodeURIComponent(first.id)}/${path}`, { method: 'POST', body });
        } catch (err) {
          showToast(T('Error: {msg}', { msg: err.message }), 'oops');
        }
        await loadReminders();
      };
      const notes = [reminderWhen(first.dueAt), due.length > 1 ? T('{n} more waiting', { n: due.length - 1 }) : ''].filter(Boolean).join(' · ');
      showNodiCard('ask', first.text, [
        [T('Done'), answer('done')],
        [T('In 10 minutes'), answer('snooze', { minutes: 10 })],
        [T('In 1 hour'), answer('snooze', { minutes: 60 })],
      ], notes);
      shownReminderId = first.id;
      // A hidden window does not count: then the system notification should come
      if (document.visibilityState === 'visible') api('/api/reminders/seen', { method: 'POST', body: { ids: due.map((r) => r.id) } }).catch(() => {});
    } else if (shownReminderId) {
      shownReminderId = null;
      hideNodiCard();
    }

    const listEl = document.getElementById('reminders-list');
    listEl.innerHTML = reminders.length ? '' : `<div class="muted-xs">${escapeHtml(T('No reminders yet. You can also write "remind me on Friday" in the chat.'))}</div>`;
    for (const r of reminders) {
      const row = document.createElement('div');
      row.className = `digest-row reminder-row${r.isDue ? ' is-due' : ''}`;
      row.innerHTML = `
        <label class="digest-task-label"><input type="checkbox" /><span>${escapeHtml(r.text)}</span></label>
        <span class="muted-xs reminder-when">${escapeHtml([reminderWhen(r.dueAt), repeatLabel(r.repeat)].filter(Boolean).join(' · '))}</span>
        <button type="button" class="icon-btn-xs danger-hover" title="${escapeHtml(T('Delete'))}" aria-label="${escapeHtml(T('Delete'))}">${icon('trash', 12)}</button>
      `;
      const act = (url, opts) => async () => {
        try {
          await api(url, opts);
        } catch (err) {
          showToast(T('Error: {msg}', { msg: err.message }), 'oops');
        }
        await loadReminders();
      };
      row.querySelector('input').onchange = act(`/api/reminders/${encodeURIComponent(r.id)}/done`, { method: 'POST', body: {} });
      row.querySelector('button').onclick = act(`/api/reminders/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
      listEl.appendChild(row);
    }
  }

  function wireReminderForm() {
    const input = document.getElementById('reminder-input');
    const preview = document.getElementById('reminder-preview');
    let timer = null;
    let asked = 0;
    const say = (text, isError = false) => {
      preview.textContent = text;
      preview.classList.toggle('is-error', isError);
    };
    input.oninput = () => {
      clearTimeout(timer);
      const sentence = input.value.trim();
      const turn = ++asked;
      if (!sentence) return say('');
      timer = setTimeout(async () => {
        try {
          const p = await api('/api/reminders/preview', { method: 'POST', body: { sentence } });
          if (turn !== asked) return; // typed on in the meantime
          if (p.dueAt) say([p.text, reminderWhen(p.dueAt), repeatLabel(p.repeat)].filter(Boolean).join(' · '));
          else say(p.error ? T(REMINDER_ERRORS[p.error === 'past' ? 'REMINDER_PAST' : 'REMINDER_INVALID']) : T(REMINDER_ERRORS.REMINDER_WHEN));
        } catch {
          // the preview is optional; adding still reports problems
        }
      }, 250);
    };
    document.getElementById('reminder-form').onsubmit = async (e) => {
      e.preventDefault();
      const sentence = input.value.trim();
      if (!sentence) return input.focus();
      clearTimeout(timer);
      asked += 1;
      try {
        const { reminder } = await api('/api/reminders', { method: 'POST', body: { sentence } });
        input.value = '';
        say('');
        showToast(T('I will remind you: {when}', { when: reminderWhen(reminder.dueAt) }), 'saved');
        await loadReminders();
      } catch (err) {
        say(REMINDER_ERRORS[err.code] ? T(REMINDER_ERRORS[err.code]) : err.message, true);
      }
      input.focus();
    };
  }

  async function loadDigestView() {
    try {
      await Promise.all([loadWeek(), loadReminders()]);
      const days = Number(document.getElementById('digest-days-select').value || 7);
      const data = await api(`/api/digest?days=${days}&project=${encodeURIComponent(state.activeProject || 'all')}`);

      const tasksEl = document.getElementById('digest-tasks-list');
      const tasks = data.openTasks || [];
      tasksEl.innerHTML = '';
      if (!tasks.length) {
        tasksEl.innerHTML = `<div class="muted-xs">${escapeHtml(T('No open tasks found. Add - [ ] items in any note to track them here.'))}</div>`;
      } else {
        for (const task of tasks) {
          const row = document.createElement('div');
          row.className = 'digest-row';
          row.innerHTML = `
            <label class="digest-task-label">
              <input type="checkbox" />
              <span>${escapeHtml(task.text)}</span>
            </label>
            <button type="button" class="digest-row-link">${escapeHtml(task.noteTitle || task.path)}</button>
          `;
          row.querySelector('input').onchange = async (e) => {
            try {
              await api('/api/digest/toggle-task', {
                method: 'POST',
                body: { path: task.path, text: task.text, done: Boolean(e.target.checked) },
              });
              showToast(T('Task updated'));
              await Promise.all([loadDigestView(), refreshAllSidebarData()]);
            } catch (err) {
              showToast(T('Error: {msg}', { msg: err.message }), 'oops');
            }
          };
          row.querySelector('.digest-row-link').onclick = () => {
            switchView('editor');
            openNote(task.path);
          };
          tasksEl.appendChild(row);
        }
      }

      const pulseEl = document.getElementById('digest-pulse-list');
      const pulse = data.projectPulse || [];
      pulseEl.innerHTML = pulse.length
        ? pulse.map((p) => `<div class="digest-row"><strong>${escapeHtml(p.name)}</strong><span class="muted-xs">${p.openTasks} ${escapeHtml(T('open tasks'))} · ${p.recentChats} ${escapeHtml(T('chats'))} · ${p.notes} ${escapeHtml(T('notes'))}</span></div>`).join('')
        : `<div class="muted-xs">${escapeHtml(T('No project activity yet.'))}</div>`;

      const decEl = document.getElementById('digest-decisions-list');
      const combined = [
        ...(data.recentDecisions || []).map((d) => ({ tag: d.kind || 'karar', text: d.title, sub: d.rationale || d.project_slug })),
        ...(data.recentFacts || []).map((f) => ({ tag: f.category || 'hafiza', text: f.fact_value, sub: f.source_ai || '' })),
      ];
      decEl.innerHTML = combined.length
        ? combined.slice(0, 12).map((item) => `<div class="digest-row"><div><strong>${escapeHtml(item.text)}</strong><div class="muted-xs">${escapeHtml(item.sub)}</div></div><span class="muted-xs">${escapeHtml(item.tag)}</span></div>`).join('')
        : `<div class="muted-xs">${escapeHtml(T('No recent decisions or facts.'))}</div>`;

      const notesEl = document.getElementById('digest-notes-list');
      const notes = data.recentNotes || [];
      notesEl.innerHTML = '';
      if (!notes.length) {
        notesEl.innerHTML = `<div class="muted-xs">${escapeHtml(T('No recently updated notes.'))}</div>`;
      } else {
        for (const n of notes) {
          const row = document.createElement('div');
          row.className = 'digest-row';
          row.innerHTML = `<div><strong>${escapeHtml(n.title)}</strong><div class="muted-xs">${escapeHtml(n.isWebClip ? 'Web Clipper' : n.project)}</div></div><button type="button" class="digest-row-link">${escapeHtml(T('Open'))}</button>`;
          row.querySelector('.digest-row-link').onclick = () => {
            switchView('editor');
            openNote(n.path);
          };
          notesEl.appendChild(row);
        }
      }
    } catch (err) {
      showToast(T('Error: {msg}', { msg: err.message }), 'oops');
    }
  }

  function formatBuildDate(iso) {
    const d = new Date(iso || '');
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString(document.documentElement.lang || undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  /** Shows which version runs now and what the last update changed, also when the update server is unreachable. */
  function renderInstalledVersion(res) {
    const installedEl = document.getElementById('update-installed-text');
    const lastEl = document.getElementById('update-last-text');
    const built = formatBuildDate(res.currentBuiltAt);
    installedEl.textContent = built
      ? T('Installed version: v{ver} (build of {date})', { ver: res.currentVersion, date: built })
      : T('Installed version: v{ver}', { ver: res.currentVersion });
    installedEl.classList.remove('hidden');

    const when = formatBuildDate(res.installedAt);
    let last = '';
    if (when && res.previousVersion) {
      last = T('Last update: {date} (v{from} → v{to})', { date: when, from: res.previousVersion, to: res.currentVersion });
    } else if (when) {
      last = T('Last update: {date}', { date: when });
    }
    lastEl.textContent = last;
    lastEl.classList.toggle('hidden', !last);
  }

  /** Says once, after an update, that the new version is the one now running. */
  function announceNewVersion(res) {
    const KEY = 'omnibase-last-version';
    try {
      const seen = localStorage.getItem(KEY);
      if (seen === res.currentVersion) return;
      localStorage.setItem(KEY, res.currentVersion);
      if (seen) showToast(T('OmniBase updated: v{from} → v{to}', { from: seen, to: res.currentVersion }), 'party', 8000);
    } catch { /* storage is off: Settings still shows the version */ }
  }

  async function checkAppUpdate(force = false) {
    const statusEl = document.getElementById('update-status-text');
    const applyBtn = document.getElementById('btn-apply-update');
    const bannerBtn = document.getElementById('update-banner-btn');
    const bannerTxt = document.getElementById('update-banner-text');
    try {
      const res = await api(`/api/app/update-check${force ? '?force=1' : ''}`);
      renderInstalledVersion(res);
      announceNewVersion(res);
      if (!res.ok) {
        if (statusEl) statusEl.textContent = T('Could not check updates');
        return;
      }
      if (res.rejected) {
        if (statusEl) statusEl.textContent = T('A new version ({ver}) was announced, but its signature is not ours. It will not be installed.', { ver: res.latestVersion });
        if (applyBtn) applyBtn.classList.add('hidden');
        if (bannerBtn) bannerBtn.classList.add('hidden');
      } else if (res.available) {
        if (statusEl) {
          const built = formatBuildDate(res.latestBuiltAt);
          statusEl.textContent = built
            ? T('New version ready: v{ver} (build of {date})', { ver: res.latestVersion, date: built })
            : T('New version ready ({ver})', { ver: res.latestVersion });
        }
        if (applyBtn) applyBtn.classList.toggle('hidden', !res.canAutoApply);
        if (bannerBtn) {
          bannerBtn.classList.remove('hidden');
          if (bannerTxt) bannerTxt.textContent = T('Update available ({ver})', { ver: res.latestVersion });
        }
      } else {
        if (statusEl) statusEl.textContent = T('Up to date, this is the latest version');
        if (applyBtn) applyBtn.classList.add('hidden');
        if (bannerBtn) bannerBtn.classList.add('hidden');
      }
    } catch {
      if (statusEl) statusEl.textContent = T('Could not check updates');
    }
  }

  async function waitForServerAndReload() {
    // Give the previous server a moment to shut down so we don't reload against the dying process
    await new Promise((r) => setTimeout(r, 1100));
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`/api/health?_=${Date.now()}`, { cache: 'no-store' });
        if (res.ok) {
          if ('serviceWorker' in navigator) {
            try {
              const reg = await navigator.serviceWorker.getRegistration();
              if (reg) await reg.update();
            } catch { /* ignore */ }
          }
          window.location.reload();
          return;
        }
      } catch {
        // server is restarting — retry shortly
      }
      await new Promise((r) => setTimeout(r, 450));
    }
    window.location.reload();
  }

  async function applyAppUpdate() {
    const applyBtn = document.getElementById('btn-apply-update');
    if (applyBtn) applyBtn.disabled = true;
    showToast(T('Downloading and verifying update (SHA-256)...'), 'think');
    try {
      const res = await api('/api/app/update-apply', { method: 'POST' });
      if (res.ok) {
        showToast(T('v{ver} installed! Refreshing page...', { ver: res.version }), 'party', 20000);
        waitForServerAndReload();
      }
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
      if (applyBtn) applyBtn.disabled = false;
    }
  }

  async function loadConnectTab() {
    const info = await api('/api/setup-info');
    document.getElementById('setup-ext-path').textContent = info.extensionDir;
    document.getElementById('setup-mcp-json').textContent = JSON.stringify(info.claudeDesktopConfig, null, 2);
    document.getElementById('setup-sys-prompt').textContent = info.systemPromptSnippet;
    document.getElementById('setup-vault-path').textContent = info.vaultDir;
    document.getElementById('setup-db-path').textContent = info.dbPath;
    await Promise.all([loadCloudSyncStatus(), loadSemanticStatus(), loadSyncSourcesStatus(), loadAssistantProviderConfig(), loadHuggingFaceConfig(), generateContextPack(), checkAppUpdate(false)]);
  }

  async function generateContextPack() {
    const proj = document.getElementById('ctx-project-select').value || 'all';
    const q = document.getElementById('ctx-query-input').value.trim();
    const res = await api(`/api/context-pack?project=${encodeURIComponent(proj)}&q=${encodeURIComponent(q)}`);
    document.getElementById('ctx-output').value = res.text;
    const approxTokens = Math.ceil((res.text || '').length / 3.8);
    document.getElementById('ctx-token-badge').textContent = T('~{tokens} tokens · {chars} characters', { tokens: approxTokens, chars: (res.text || '').length });
  }

  function fileToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function documentErrorText(err) {
    const byCode = {
      unsupported: T('Unsupported file type. Upload a PDF, DOCX, TXT or MD file.'),
      empty: T('The file is empty'),
      invalid: T('The file is damaged or not in the expected format'),
      encrypted: T('Password-protected PDFs are not supported'),
      'no-text': T('No readable text found (it may be a scanned document)'),
    };
    return byCode[err.code] || err.message;
  }

  async function handleDocumentFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const statusBox = document.getElementById('doc-result');
    const list = document.getElementById('doc-result-list');
    const project = document.getElementById('doc-project-select').value;
    let added = 0;
    for (const file of files) {
      statusBox.textContent = T('Processing "{name}"...', { name: file.name });
      const li = document.createElement('li');
      try {
        const res = await api('/api/ingest/document', {
          method: 'POST',
          body: { filename: file.name, contentBase64: fileToBase64(await file.arrayBuffer()), project },
        });
        if (!res.duplicate) added += 1;
        const detail = res.duplicate
          ? T('already in memory')
          : (res.pages ? T('{pages} pages · {chars} characters', { pages: res.pages, chars: res.chars.toLocaleString(i18n.locale) })
            : T('{chars} characters', { chars: res.chars.toLocaleString(i18n.locale) }));
        li.innerHTML = `<span class="doc-ok">${icon('check', 13)}</span><span class="doc-name">${escapeHtml(file.name)}</span>`
          + `<span class="muted-xs">${escapeHtml(detail)}</span>`
          + `<button type="button" class="btn btn-sm" data-open="${escapeHtml(res.path)}">${escapeHtml(T('Open Note'))}</button>`;
        li.querySelector('[data-open]').onclick = () => openNote(res.path);
      } catch (err) {
        li.innerHTML = `<span class="doc-err">${icon('alert-triangle', 13)}</span><span class="doc-name">${escapeHtml(file.name)}</span>`
          + `<span class="muted-xs">${escapeHtml(documentErrorText(err))}</span>`;
      }
      list.prepend(li);
    }
    statusBox.textContent = T('Documents added: {n}', { n: added });
    if (added) {
      await refreshAllSidebarData();
      showToast(T('Documents added: {n}', { n: added }), 'saved');
    }
  }

  async function handleExportFile(file) {
    const statusBox = document.getElementById('import-result');
    statusBox.textContent = T('Processing "{name}"...', { name: file.name });
    const sourceHint = document.getElementById('import-source-hint').value;
    const project = document.getElementById('import-project-select').value;

    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const contentBase64 = btoa(binary);

    try {
      const res = await api('/api/ingest/export', {
        method: 'POST',
        body: { filename: file.name, contentBase64, sourceHint, project },
      });
      statusBox.textContent = T('{n} chats imported.', { n: res.importedCount });
      await refreshAllSidebarData();
      showToast(T('{n} chats imported', { n: res.importedCount }), 'saved');
    } catch (err) {
      statusBox.textContent = T('Error: {error}', { error: err.message });
    }
  }

  // ---------------------------------------------------------------------------
  // Modals & Keyboard-Navigable Command Palette
  // ---------------------------------------------------------------------------
  function openDialog(title, bodyHtml, onMount) {
    document.getElementById('dialog-title').textContent = title;
    const body = document.getElementById('dialog-body');
    body.innerHTML = bodyHtml;
    document.getElementById('dialog-modal').classList.remove('hidden');
    if (onMount) onMount(body);
  }

  function closeDialog() {
    document.getElementById('dialog-modal').classList.add('hidden');
  }

  function openNewNoteDialog() {
    const opts = state.projects.map((p) => `<option value="${escapeHtml(p.slug)}" ${p.slug === state.activeProject ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('');
    openDialog(T('New Note'), `
      <div style="display:flex;flex-direction:column;gap:10px;">
        <input id="nn-title" type="text" placeholder="${escapeHtml(T('Note title'))}" />
        <select id="nn-proj" class="styled-select">${opts}</select>
        <input id="nn-tags" type="text" placeholder="${escapeHtml(T('Tags (comma-separated)'))}" />
        <button class="btn btn-primary" id="nn-submit">${T('Create')}</button>
      </div>
    `, (body) => {
      const inp = body.querySelector('#nn-title');
      inp.focus();
      const submit = async () => {
        const title = inp.value.trim();
        if (!title) return;
        const project = body.querySelector('#nn-proj').value;
        const tags = body.querySelector('#nn-tags').value.split(',').map((s) => s.trim()).filter(Boolean);
        const created = await api('/api/notes', { method: 'POST', body: { title, project, tags } });
        closeDialog();
        await refreshAllSidebarData();
        await openNote(created.path);
        setEditorMode('edit');
      };
      body.querySelector('#nn-submit').onclick = submit;
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    });
  }

  function openPasteChatDialog() {
    const opts = state.projects.map((p) => `<option value="${escapeHtml(p.slug)}">${escapeHtml(p.name)}</option>`).join('');
    openDialog(T('Add Chat'), `
      <div style="display:flex;flex-direction:column;gap:10px;">
        <div class="inline-row">
          <select id="pc-src" class="styled-select">
            <option value="chatgpt">ChatGPT</option>
            <option value="gemini">Gemini</option>
            <option value="claude">Claude</option>
          </select>
          <select id="pc-proj" class="styled-select"><option value="">${T('Pick project automatically')}</option>${opts}</select>
        </div>
        <textarea id="pc-text" rows="8" placeholder="User: ...&#10;Claude: ..."></textarea>
        <button class="btn btn-primary" id="pc-submit">${T('Save')}</button>
      </div>
    `, (body) => {
      body.querySelector('#pc-submit').onclick = async () => {
        const text = body.querySelector('#pc-text').value.trim();
        if (!text) return;
        const sourceHint = body.querySelector('#pc-src').value;
        const project = body.querySelector('#pc-proj').value;
        const res = await api('/api/ingest/export', { method: 'POST', body: { text, sourceHint, project } });
        closeDialog();
        await refreshAllSidebarData();
        if (state.view === 'chats') await loadChats();
        showToast(T('{n} chats saved', { n: res.importedCount }), 'saved');
      };
    });
  }

  function openPalette() {
    document.getElementById('palette-modal').classList.remove('hidden');
    const inp = document.getElementById('palette-input');
    inp.value = '';
    state.paletteIndex = 0;
    inp.focus();
    runPaletteSearch('');
  }

  function updatePaletteSelection() {
    const items = document.querySelectorAll('#palette-results .palette-item');
    items.forEach((el, idx) => el.classList.toggle('selected', idx === state.paletteIndex));
  }

  async function runPaletteSearch(q) {
    const out = document.getElementById('palette-results');
    state.paletteIndex = 0;
    if (!q.trim()) {
      out.innerHTML = state.notes.slice(0, 12).map((n) => `
        <div class="palette-item" data-type="note" data-path="${escapeHtml(n.path)}">
          <div class="palette-item-left">${icon('file-text', 14)}<span>${escapeHtml(n.title)}</span></div>
          <span class="muted-xs">${escapeHtml(n.projectSlug)}</span>
        </div>
      `).join('');
    } else {
      const res = await api(`/api/search?q=${encodeURIComponent(q)}&limit=10`);
      const items = [
        ...res.notes.map((n) => `<div class="palette-item" data-type="note" data-path="${escapeHtml(n.path)}"><div class="palette-item-left">${icon('file-text', 14)}<span>${escapeHtml(n.title)}</span>${n.matchedBy === 'meaning' ? `<span class="match-meaning">${escapeHtml(T('by meaning'))}</span>` : ''}</div><span class="muted-xs">${escapeHtml(n.projectSlug)}</span></div>`),
        ...res.conversations.map((c) => `<div class="palette-item" data-type="chat" data-id="${escapeHtml(c.id)}"><div class="palette-item-left">${sourceTagHtml(c.source)}<span>${escapeHtml(c.title)}</span></div><span class="muted-xs">${escapeHtml(c.projectSlug)}</span></div>`),
        ...res.facts.map((f) => `<div class="palette-item" data-type="fact"><div class="palette-item-left">${icon('layers', 14)}<span>${escapeHtml(f.fact_value)}</span></div><span class="muted-xs">${escapeHtml(f.source_ai)}</span></div>`),
      ];
      out.innerHTML = items.length ? items.join('') : '<div class="muted" style="padding:10px">' + escapeHtml(T('No results found')) + '</div>';
    }

    out.querySelectorAll('.palette-item').forEach((el) => {
      el.onclick = () => activatePaletteItem(el);
    });
    updatePaletteSelection();
  }

  function activatePaletteItem(el) {
    document.getElementById('palette-modal').classList.add('hidden');
    if (el.dataset.type === 'note') openNote(el.dataset.path);
    else if (el.dataset.type === 'chat') {
      switchView('chats');
      openChatDetail(el.dataset.id);
    } else {
      switchView('memory');
    }
  }

  // ---------------------------------------------------------------------------
  // Resizable Sidebar + Event Wiring
  // ---------------------------------------------------------------------------
  function initSidebarResizer() {
    const resizer = document.getElementById('sidebar-resizer');
    const savedW = Number(localStorage.getItem('cv_sidebar_w') || 244);
    document.documentElement.style.setProperty('--sidebar-w', `${Math.max(190, Math.min(360, savedW))}px`);

    let resizing = false;
    resizer.addEventListener('mousedown', () => {
      resizing = true;
      document.body.style.cursor = 'col-resize';
    });
    window.addEventListener('mousemove', (e) => {
      if (!resizing) return;
      const w = Math.max(190, Math.min(360, e.clientX));
      document.documentElement.style.setProperty('--sidebar-w', `${w}px`);
      localStorage.setItem('cv_sidebar_w', String(w));
    });
    window.addEventListener('mouseup', () => {
      if (resizing) {
        resizing = false;
        document.body.style.cursor = '';
      }
    });
  }

  function wireEvents() {
    initSidebarResizer();

    document.querySelectorAll('button[data-view]').forEach((btn) => {
      btn.onclick = () => switchView(btn.dataset.view);
    });

    const newAsstBtn = document.getElementById('btn-assistant-new');
    if (newAsstBtn) newAsstBtn.onclick = startNewAssistantChat;
    const delAsstBtn = document.getElementById('btn-assistant-delete-session');
    if (delAsstBtn) delAsstBtn.onclick = () => deleteAssistantSession(state.assistantActiveSessionId);
    const asstForm = document.getElementById('assistant-form');
    if (asstForm) {
      asstForm.onsubmit = (e) => {
        e.preventDefault();
        if (currentRun()) stopAssistantRun();
        else sendAssistantMessage();
      };
    }
    const asstInput = document.getElementById('assistant-input');
    if (asstInput) {
      asstInput.onkeydown = (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          sendAssistantMessage();
        }
      };
      asstInput.oninput = () => {
        asstInput.style.height = 'auto';
        asstInput.style.height = `${Math.min(160, asstInput.scrollHeight)}px`;
        renderComposer();
      };
      asstInput.onpaste = (e) => {
        if (!agentOn() || !e.clipboardData.files.length) return;
        e.preventDefault();
        addAssistantFiles(e.clipboardData.files);
      };
    }
    const fileInput = document.getElementById('assistant-file-input');
    document.getElementById('btn-assistant-attach').onclick = () => fileInput.click();
    fileInput.onchange = () => { addAssistantFiles(fileInput.files); fileInput.value = ''; };
    const dropArea = document.getElementById('assistant-main-col');
    dropArea.ondragover = (e) => {
      if (!agentOn() || ![...e.dataTransfer.types].includes('Files')) return;
      e.preventDefault();
      dropArea.classList.add('is-dropping');
    };
    dropArea.ondragleave = (e) => { if (!dropArea.contains(e.relatedTarget)) dropArea.classList.remove('is-dropping'); };
    dropArea.ondrop = (e) => {
      dropArea.classList.remove('is-dropping');
      if (!agentOn() || !e.dataTransfer.files.length) return;
      e.preventDefault();
      addAssistantFiles(e.dataTransfer.files);
    };
    document.getElementById('btn-assistant-folder').onclick = pickAssistantFolder;
    document.getElementById('btn-assistant-folder-clear').onclick = () => { agent.folder = ''; renderComposer(); };
    document.getElementById('assistant-mode').onchange = (e) => {
      agent.mode = e.target.value;
      localStorage.setItem('cv_assistant_mode', agent.mode);
      renderAssistantStatus();
      if (!state.assistantActiveSession) renderAssistantMessages();
    };
    document.getElementById('assistant-effort').onchange = (e) => selectAssistantModel({ effort: e.target.value });
    const modelPop = document.getElementById('assistant-model-popover');
    document.getElementById('btn-assistant-model').onclick = (e) => {
      e.stopPropagation();
      if (modelPop.classList.contains('hidden')) openModelPicker();
      else modelPop.classList.add('hidden');
    };
    document.getElementById('btn-assistant-model-settings').onclick = () => { modelPop.classList.add('hidden'); openAiSettings(); };
    document.addEventListener('click', (e) => { if (!modelPop.contains(e.target)) modelPop.classList.add('hidden'); });
    modelPop.onkeydown = (e) => { if (e.key === 'Escape') { modelPop.classList.add('hidden'); document.getElementById('btn-assistant-model').focus(); } };

    const shell = document.getElementById('app-shell');
    const mobileBackdrop = document.getElementById('mobile-backdrop');
    if (mobileBackdrop) mobileBackdrop.onclick = () => setMobileDrawer(false);
    document.getElementById('btn-toggle-left').onclick = () => {
      if (window.innerWidth <= 820) {
        setMobileDrawer(!shell.classList.contains('mobile-drawer-open'));
      } else {
        shell.classList.toggle('left-collapsed');
      }
    };
    document.getElementById('btn-toggle-right').onclick = () => shell.classList.toggle('right-collapsed');
    const langBtn = document.getElementById('btn-lang');
    if (langBtn) {
      langBtn.textContent = T('Türkçe (TR)');
      langBtn.title = T('Türkçe');
      langBtn.setAttribute('aria-label', T('Türkçe'));
      langBtn.onclick = async () => {
        if (state.dirty && state.currentNotePath) {
          try { await saveCurrentNote(true); } catch { /* keep going */ }
        }
        i18n.toggle();
      };
    }

    function switchSettingsTab(tabName) {
      document.querySelectorAll('button[data-settings-tab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.settingsTab === tabName);
      });
      document.querySelectorAll('.settings-panel').forEach((p) => {
        p.classList.toggle('active', p.id === `settings-panel-${tabName}`);
      });
    }
    state.switchSettingsTab = switchSettingsTab;
    document.querySelectorAll('button[data-settings-tab]').forEach((b) => {
      b.onclick = () => switchSettingsTab(b.dataset.settingsTab);
    });
    document.getElementById('btn-theme-toggle').onclick = (e) => {
      applyTheme(state.theme === 'dark' ? 'light' : 'dark');
      e.currentTarget.blur();
    };
    window.addEventListener('resize', () => {
      if (state.view === 'graph') resizeGraphCanvas();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.view === 'graph' && state.graphSimNodes.length > 0) {
        drawGraph();
      }
    });
    window.addEventListener('focus', () => {
      if (state.view === 'graph' && state.graphSimNodes.length > 0) {
        drawGraph();
      }
    });
    const graphWrap = document.getElementById('graph-canvas')?.parentElement;
    if (graphWrap && typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        if (state.view === 'graph') resizeGraphCanvas();
      }).observe(graphWrap);
    }

    document.getElementById('btn-daily').onclick = async () => {
      const daily = await api('/api/daily');
      await refreshAllSidebarData();
      await openNote(daily.path);
    };

    const copyActiveContext = async () => {
      const res = await api(`/api/context-pack?project=${encodeURIComponent(state.activeProject || 'all')}`);
      await navigator.clipboard.writeText(res.text);
      showToast(T('Context pack copied'), 'wink');
    };
    document.getElementById('btn-quick-copy-ctx').onclick = copyActiveContext;
    document.getElementById('btn-other-copy-ctx').onclick = copyActiveContext;

    document.getElementById('btn-new-note').onclick = openNewNoteDialog;
    document.getElementById('btn-paste-chat').onclick = openPasteChatDialog;
    document.getElementById('btn-palette').onclick = openPalette;
    document.getElementById('dialog-close').onclick = closeDialog;
    document.getElementById('palette-modal').addEventListener('click', (e) => {
      if (e.target.id === 'palette-modal') e.target.classList.add('hidden');
    });
    document.getElementById('dialog-modal').addEventListener('click', (e) => {
      if (e.target.id === 'dialog-modal') closeDialog();
    });

    const palInp = document.getElementById('palette-input');
    palInp.addEventListener('input', (e) => runPaletteSearch(e.target.value));
    palInp.addEventListener('keydown', (e) => {
      const items = document.querySelectorAll('#palette-results .palette-item');
      if (e.key === 'ArrowDown' && items.length) {
        e.preventDefault();
        state.paletteIndex = (state.paletteIndex + 1) % items.length;
        updatePaletteSelection();
      } else if (e.key === 'ArrowUp' && items.length) {
        e.preventDefault();
        state.paletteIndex = (state.paletteIndex - 1 + items.length) % items.length;
        updatePaletteSelection();
      } else if (e.key === 'Enter' && items[state.paletteIndex]) {
        e.preventDefault();
        activatePaletteItem(items[state.paletteIndex]);
      }
    });

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openPalette();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        openNewNoteDialog();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (state.view === 'editor') {
          e.preventDefault();
          saveCurrentNote(false);
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
        e.preventDefault();
        shell.classList.toggle('left-collapsed');
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') {
        if (state.view === 'editor') {
          e.preventDefault();
          setEditorMode(state.editorMode === 'preview' ? 'edit' : 'preview');
        }
      } else if (e.key === 'Escape') {
        document.getElementById('palette-modal').classList.add('hidden');
        closeNodiDialog();
        closeDialog();
        document.getElementById('wikilink-autocomplete').classList.add('hidden');
        setGraphSettingsOpen(false);
        if (state.view === 'graph' && state.graphSelectedNode) showGraphNodeCard(null);
      }
    });

    document.addEventListener('click', (e) => {
      const btn = e.target.closest('.nodi-spot .nodi-btn');
      if (btn) onNodiClick(btn.parentElement);
    });
    document.getElementById('btn-meet-nodi').onclick = openNodiDialog;
    document.getElementById('nodi-modal-close').onclick = closeNodiDialog;
    document.getElementById('nodi-modal').onclick = (e) => { if (e.target.id === 'nodi-modal') closeNodiDialog(); };

    // Editor toggles
    document.getElementById('btn-toggle-edit').onclick = () => {
      setEditorMode(state.editorMode === 'preview' ? 'edit' : 'preview');
    };
    document.getElementById('btn-split-mode').onclick = () => {
      setEditorMode(state.editorMode === 'split' ? 'preview' : 'split');
    };
    document.querySelectorAll('.fmt-btn').forEach((btn) => {
      btn.onclick = () => insertFormatting(btn.dataset.fmt);
    });

    const editor = document.getElementById('md-editor');
    let autosaveTimer = null;
    editor.addEventListener('input', () => {
      state.dirty = true;
      const saveBadge = document.getElementById('editor-save-state');
      saveBadge.textContent = T('Unsaved');
      saveBadge.classList.add('dirty');
      renderPreviewAndMeta({ tags: [], projectSlug: state.activeProject });
      clearTimeout(autosaveTimer);
      autosaveTimer = setTimeout(() => saveCurrentNote(true), 1200);

      const pos = editor.selectionStart;
      const before = editor.value.slice(0, pos);
      const match = before.match(/\[\[([^\[\]\n]{0,30})$/);
      const menu = document.getElementById('wikilink-autocomplete');
      if (match) {
        const q = match[1].toLowerCase();
        const hits = state.notes.filter((n) => n.title.toLowerCase().includes(q)).slice(0, 7);
        if (hits.length > 0) {
          menu.innerHTML = hits.map((n) => `<div class="ac-item" data-title="${escapeHtml(n.title)}">${icon('file-text', 12)}<span>${escapeHtml(n.title)}</span></div>`).join('');
          menu.classList.remove('hidden');
          menu.querySelectorAll('.ac-item').forEach((item) => {
            item.onclick = () => {
              const replacement = `[[${item.dataset.title}]]`;
              editor.value = before.slice(0, match.index) + replacement + editor.value.slice(pos);
              menu.classList.add('hidden');
              editor.dispatchEvent(new Event('input'));
              editor.focus();
            };
          });
          return;
        }
      }
      menu.classList.add('hidden');
    });

    document.getElementById('md-preview').addEventListener('click', async (e) => {
      const copyBtn = e.target.closest('.code-copy-inline');
      if (copyBtn) {
        const code = copyBtn.parentElement.querySelector('code')?.textContent || '';
        await navigator.clipboard.writeText(code);
        showToast(T('Code copied'), 'wink');
        return;
      }
      const wl = e.target.closest('.wikilink');
      if (wl) {
        e.preventDefault();
        await navigateWikilink(wl.dataset.target);
        return;
      }
      if (e.target.classList.contains('task-chk')) {
        const taskNo = Array.from(document.querySelectorAll('#md-preview .task-chk')).indexOf(e.target);
        const fmMatch = editor.value.match(/^---\n[\s\S]*?\n---(?:\n|$)/);
        const prefix = fmMatch ? fmMatch[0] : '';
        const rawLines = editor.value.slice(prefix.length).split('\n');
        // The n-th checkbox on screen is the n-th task line outside code blocks
        let inCode = false;
        const taskLines = [];
        rawLines.forEach((l, idx) => {
          if (l.trim().startsWith('```')) inCode = !inCode;
          else if (!inCode && /^\s*[-*]\s+\[[ xX]\]\s+/.test(l)) taskLines.push(idx);
        });
        const targetIdx = taskNo >= 0 && taskLines[taskNo] !== undefined ? taskLines[taskNo] : -1;
        if (targetIdx !== -1) {
          rawLines[targetIdx] = e.target.checked
            ? rawLines[targetIdx].replace(/\[ \]/, '[x]')
            : rawLines[targetIdx].replace(/\[[xX]\]/, '[ ]');
          editor.value = prefix + rawLines.join('\n');
          await saveCurrentNote(true);
        }
      }
    });

    // Inspector tabs & outline jump
    document.querySelectorAll('.inspector-tabs .u-tab').forEach((tab) => {
      tab.onclick = () => {
        document.querySelectorAll('.inspector-tabs .u-tab').forEach((t) => t.classList.remove('active'));
        document.querySelectorAll('.inspector-panel').forEach((p) => p.classList.remove('active'));
        tab.classList.add('active');
        document.getElementById(`inspector-panel-${tab.dataset.tab}`).classList.add('active');
      };
    });

    document.getElementById('sidebar-right').addEventListener('click', async (e) => {
      const outlineJump = e.target.closest('.outline-jump');
      if (outlineJump) {
        const target = document.querySelector(`#md-preview [data-hidx="${outlineJump.dataset.hidx}"]`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      const linkBtn = e.target.closest('.link-mention-btn');
      if (linkBtn) {
        await api('/api/notes/link-mention', {
          method: 'POST',
          body: { sourcePath: linkBtn.dataset.src, targetTitle: linkBtn.dataset.target },
        });
        await loadInspector(state.currentNotePath);
        showToast(T('Link added'));
        return;
      }
      const inspItem = e.target.closest('.insp-item');
      if (inspItem && inspItem.dataset.path) {
        openNote(inspItem.dataset.path);
      } else if (inspItem && inspItem.dataset.id) {
        switchView('chats');
        openChatDetail(inspItem.dataset.id);
      }
    });

    document.getElementById('btn-save-note').onclick = () => saveCurrentNote(false);
    document.getElementById('btn-delete-note').onclick = async () => {
      if (!state.currentNotePath) return;
      if (!confirm(T('Delete "{path}"?', { path: state.currentNotePath }))) return;
      await api(`/api/notes?path=${encodeURIComponent(state.currentNotePath)}`, { method: 'DELETE' });
      state.openTabs = state.openTabs.filter((t) => t.path !== state.currentNotePath);
      await refreshAllSidebarData();
      if (state.notes[0]) await openNote(state.notes[0].path);
      showToast(T('Note deleted'));
    };

    document.getElementById('btn-new-project').onclick = () => {
      openDialog(T('New Project'), `
        <div style="display:flex;flex-direction:column;gap:10px;">
          <input id="np-name" type="text" placeholder="${escapeHtml(T('Project name'))}" />
          <input id="np-desc" type="text" placeholder="${escapeHtml(T('Short description'))}" />
          <input id="np-kw" type="text" placeholder="${escapeHtml(T('Keywords (comma-separated)'))}" />
          <button class="btn btn-primary" id="np-submit">${T('Create')}</button>
        </div>
      `, (body) => {
        body.querySelector('#np-name').focus();
        body.querySelector('#np-submit').onclick = async () => {
          const name = body.querySelector('#np-name').value.trim();
          if (!name) return;
          const description = body.querySelector('#np-desc').value.trim();
          const keywords = body.querySelector('#np-kw').value.split(',').map((s) => s.trim()).filter(Boolean);
          await api('/api/projects', { method: 'POST', body: { name, description, keywords } });
          closeDialog();
          await refreshAllSidebarData();
          showToast(T('"{name}" created', { name }));
        };
      });
    };

    // Inline Quick Fact Add
    document.getElementById('quick-fact-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const inp = document.getElementById('quick-fact-input');
      const val = inp.value.trim();
      if (!val) return;
      const category = document.getElementById('quick-fact-cat').value;
      await api('/api/facts', {
        method: 'POST',
        body: {
          category,
          value: val,
          sourceAi: 'manual',
          project: state.activeProject === 'all' ? 'genel' : state.activeProject,
        },
      });
      inp.value = '';
      await refreshAllSidebarData();
      await loadFacts();
      showToast(T('Saved to memory'), 'saved');
    });

    // Graph interactions
    const canvas = document.getElementById('graph-canvas');
    let dragNode = null;
    let panning = false;
    let panMoved = false;
    let panStart = { x: 0, y: 0 };

    const toWorld = (e) => {
      const rect = canvas.getBoundingClientRect();
      return {
        x: (e.clientX - rect.left - state.graphTransform.x) / state.graphTransform.k,
        y: (e.clientY - rect.top - state.graphTransform.y) / state.graphTransform.k,
      };
    };

    const hitTestNode = (pt) => {
      const invScale = 1 / Math.min(1, state.graphTransform.k);
      for (let i = state.graphSimNodes.length - 1; i >= 0; i--) {
        const n = state.graphSimNodes[i];
        const hitR = Math.max(13, graphNodeRadius(n) + 5) * invScale;
        if (Math.hypot(n.x - pt.x, n.y - pt.y) <= hitR) return n;
      }
      return null;
    };

    canvas.addEventListener('mousedown', (e) => {
      if (e.target !== canvas) return;
      state.graphTargetTransform = null;
      const pt = toWorld(e);
      const hit = hitTestNode(pt);
      if (hit) {
        dragNode = hit;
        hit.dragging = true;
        state.graphAlpha = Math.max(state.graphAlpha, 0.28);
        showGraphNodeCard(hit);
        canvas.style.cursor = 'grabbing';
        scheduleGraphFrame();
      } else {
        panning = true;
        panMoved = false;
        panStart = { x: e.clientX - state.graphTransform.x, y: e.clientY - state.graphTransform.y };
        canvas.style.cursor = 'grabbing';
      }
    });

    canvas.addEventListener('mousemove', (e) => {
      if (dragNode) {
        const pt = toWorld(e);
        dragNode.x = pt.x;
        dragNode.y = pt.y;
        state.graphAlpha = Math.max(state.graphAlpha, 0.22);
        scheduleGraphFrame();
        return;
      }
      if (panning) {
        const nextX = e.clientX - panStart.x;
        const nextY = e.clientY - panStart.y;
        if (Math.abs(nextX - state.graphTransform.x) > 2 || Math.abs(nextY - state.graphTransform.y) > 2) {
          panMoved = true;
        }
        state.graphTransform.x = nextX;
        state.graphTransform.y = nextY;
        drawGraph();
        return;
      }
      const pt = toWorld(e);
      const hit = hitTestNode(pt);
      const nextHover = hit ? hit.id : null;
      if (nextHover !== state.graphHoveredId) {
        state.graphHoveredId = nextHover;
        drawGraph();
      }
      canvas.style.cursor = hit ? 'pointer' : 'grab';
    });

    window.addEventListener('mouseup', (e) => {
      if (dragNode) {
        dragNode.dragging = false;
        dragNode = null;
        canvas.style.cursor = 'grab';
        scheduleGraphFrame();
      }
      if (panning) {
        panning = false;
        canvas.style.cursor = 'grab';
        if (!panMoved && e.target === canvas) {
          setGraphSettingsOpen(false);
          if (state.graphSelectedNode) showGraphNodeCard(null);
        }
      }
    });

    canvas.addEventListener('mouseleave', () => {
      if (state.graphHoveredId) {
        state.graphHoveredId = null;
        drawGraph();
      }
    });

    canvas.addEventListener('dblclick', (e) => {
      const hit = hitTestNode(toWorld(e));
      if (hit) openNote(hit.id);
    });

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      zoomGraphAround(sx, sy, factor);
      drawGraph();
    }, { passive: false });

    document.getElementById('graph-search').addEventListener('input', () => drawGraph());
    document.getElementById('graph-show-chats').onchange = loadAndRenderGraph;
    document.getElementById('graph-show-orphans').onchange = () => rebuildGraphSimulation({ preservePositions: true, autoFit: true });
    document.getElementById('graph-show-templates').onchange = () => rebuildGraphSimulation({ preservePositions: true, autoFit: true });
    document.getElementById('graph-show-arrows').onchange = () => {
      syncGraphSettingsFromControls();
      drawGraph();
    };
    document.getElementById('graph-repulsion').addEventListener('input', () => {
      syncGraphSettingsFromControls();
      state.graphAlpha = Math.max(state.graphAlpha, 0.55);
      scheduleGraphFrame();
    });
    document.getElementById('graph-link-dist').addEventListener('input', () => {
      syncGraphSettingsFromControls();
      state.graphAlpha = Math.max(state.graphAlpha, 0.55);
      scheduleGraphFrame();
    });

    const settingsBtn = document.getElementById('btn-graph-settings');
    const settingsPanel = document.getElementById('graph-settings-panel');
    settingsBtn.addEventListener('mousedown', (e) => e.stopPropagation());
    settingsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setGraphSettingsOpen(!state.graphSettingsOpen);
    });
    settingsPanel.addEventListener('mousedown', (e) => e.stopPropagation());
    settingsPanel.addEventListener('click', (e) => e.stopPropagation());

    document.getElementById('btn-graph-reheat').onclick = () => rebuildGraphSimulation({ preservePositions: false, autoFit: true });
    document.getElementById('btn-graph-zoom-in').onclick = () => {
      const { width, height } = getGraphCanvasMetrics();
      zoomGraphAround(width / 2, height / 2, 1.24);
      drawGraph();
    };
    document.getElementById('btn-graph-zoom-out').onclick = () => {
      const { width, height } = getGraphCanvasMetrics();
      zoomGraphAround(width / 2, height / 2, 0.8);
      drawGraph();
    };
    document.getElementById('btn-graph-center').onclick = () => fitGraphToView(true);
    document.getElementById('graph-node-close').onclick = () => showGraphNodeCard(null);
    document.getElementById('graph-node-open').onclick = () => {
      if (state.graphSelectedNode) openNote(state.graphSelectedNode.id);
    };

    document.querySelectorAll('#graph-legend .legend-chip').forEach((chip) => {
      chip.onclick = () => {
        const kind = chip.dataset.kind;
        state.graphFilterKind = state.graphFilterKind === kind ? null : kind;
        document.querySelectorAll('#graph-legend .legend-chip').forEach((c) => {
          const isMatch = state.graphFilterKind && c.dataset.kind === state.graphFilterKind;
          c.classList.toggle('active', Boolean(isMatch));
          c.classList.toggle('dimmed', Boolean(state.graphFilterKind && !isMatch));
        });
        drawGraph();
      };
    });

    document.querySelectorAll('#chat-source-tabs .u-tab').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('#chat-source-tabs .u-tab').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.chatSourceFilter = btn.dataset.source;
        loadChats();
      };
    });
    document.getElementById('chat-search-input').oninput = loadChats;

    document.querySelectorAll('#fact-status-pills .u-tab').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('#fact-status-pills .u-tab').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.factStatusFilter = btn.dataset.status;
        loadFacts();
      };
    });
    document.getElementById('fact-cat-select').onchange = loadFacts;
    document.getElementById('fact-search-input').oninput = renderFacts;
    document.getElementById('btn-open-profile-md').onclick = () => openNote('00-Merkez-Beyin/Benim-Profilim.md');

    // Code Projects View wiring
    document.getElementById('btn-add-code-project').onclick = () => openAddCodeProjectDialog();
    document.getElementById('btn-code-empty-add').onclick = () => openAddCodeProjectDialog();
    document.getElementById('btn-code-index-self').onclick = async () => {
      try {
        const info = await ensureSetupInfo();
        const res = await api('/api/code-projects', {
          method: 'POST',
          body: {
            name: 'OmniBase',
            rootPath: info.rootDir,
            activeFocus: T('Claude Code, Antigravity & Codex shared code memory'),
            tokenBudget: 700,
          },
        });
        await refreshAllSidebarData();
        await loadCodeProjects(res.project.slug);
        showToast(T('{name} indexed ({n} files)', { name: 'OmniBase', n: res.indexStats.fileCount }));
      } catch (err) {
        showToast(T('Error: {error}', { error: err.message }), 'oops');
      }
    };
    document.getElementById('code-proj-search').oninput = renderCodeProjectsList;

    document.querySelectorAll('#code-subtabs .u-tab').forEach((btn) => {
      btn.onclick = () => setCodeSubTab(btn.dataset.ctab);
    });

    document.querySelectorAll('#code-budget-pills .budget-pill').forEach((btn) => {
      btn.onclick = () => {
        state.codeSelectedBudget = Number(btn.dataset.budget) || 700;
        updateCodeBudgetPills();
      };
    });

    document.getElementById('btn-code-save-meta').onclick = async () => {
      if (!state.selectedCodeSlug) return;
      const activeFocus = document.getElementById('code-focus-input').value.trim();
      await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}`, {
        method: 'PATCH',
        body: { activeFocus, tokenBudget: state.codeSelectedBudget },
      });
      await loadCodeProjects(state.selectedCodeSlug);
      showToast(T('Project focus and token budget saved'), 'saved');
    };

    document.getElementById('btn-code-reindex').onclick = async () => {
      if (!state.selectedCodeSlug) return;
      const res = await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/index`, { method: 'POST' });
      await loadCodeProjects(state.selectedCodeSlug);
      showToast(T('Index updated ({changed} changed, {total} files in total)', { changed: res.stats.updatedCount, total: res.stats.fileCount }));
    };

    document.getElementById('btn-code-copy-brief').onclick = async () => {
      const txt = document.getElementById('code-brief-output').value;
      await navigator.clipboard.writeText(txt);
      showToast(T('Low-token project capsule copied'), 'wink');
    };

    document.getElementById('btn-code-delete').onclick = async () => {
      if (!state.selectedCodeSlug) return;
      if (!confirm(T('Remove this code project from the index? (Your local source files are not touched)'))) return;
      await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}`, { method: 'DELETE' });
      state.selectedCodeSlug = null;
      await refreshAllSidebarData();
      await loadCodeProjects();
      showToast(T('Code project removed from the index'));
    };

    document.getElementById('btn-code-refresh-brief').onclick = async () => {
      if (!state.selectedCodeSlug || !state.codeDetail) return;
      const q = document.getElementById('code-brief-query').value.trim();
      const brief = await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/brief?maxTokens=${state.codeSelectedBudget}&q=${encodeURIComponent(q)}`);
      renderCodeBriefPanel(brief, state.codeDetail.project);
    };

    document.getElementById('code-checkpoint-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedCodeSlug) return;
      const sumInp = document.getElementById('code-chk-summary');
      const nextInp = document.getElementById('code-chk-next');
      const summary = sumInp.value.trim();
      if (!summary) return;
      const nextSteps = nextInp.value.split(',').map((s) => s.trim()).filter(Boolean);
      await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/checkpoints`, {
        method: 'POST',
        body: { summary, nextSteps, triggerKind: 'milestone', sourceTool: 'manual' },
      });
      sumInp.value = '';
      nextInp.value = '';
      await openCodeProjectDetail(state.selectedCodeSlug);
      showToast(T('Checkpoint saved'), 'saved');
    });

    document.getElementById('btn-code-analyze-q').onclick = async () => {
      if (!state.selectedCodeSlug) return;
      const inp = document.getElementById('code-ask-input');
      const question = inp.value.trim();
      if (!question) {
        showToast(T('Please type a question first'), 'ask');
        inp.focus();
        return;
      }
      const btn = document.getElementById('btn-code-analyze-q');
      const prevLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = T('Resolving...');
      try {
        const [res, created] = await Promise.all([
          api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/analyze-question`, {
            method: 'POST',
            body: { question, maxTokens: Math.min(600, state.codeSelectedBudget) },
          }),
          api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/questions`, {
            method: 'POST',
            body: { question, sourceTool: 'manual' },
          }),
        ]);
        document.getElementById('code-analyze-output').value = res.compactContext || (created.question && created.question.retrievedContext) || '';
        const matchedCount = Array.isArray(res.matchedFiles) ? res.matchedFiles.length : 0;
        const baseTokensText = formatTokenCount(res.matchedBaselineTokens || res.approxTokens || 0);
        document.getElementById('code-analyze-stats').textContent = matchedCount > 0
          ? T('~{tokens} tokens ({pct}% saved vs. {n} matched files ~{base})', {
              tokens: res.approxTokens,
              pct: res.savedPct,
              n: matchedCount,
              base: baseTokensText,
            })
          : T('~{tokens} tokens', { tokens: res.approxTokens });
        document.getElementById('code-analyze-result').classList.remove('hidden');
        inp.value = '';
        await refreshAllSidebarData();
        await openCodeProjectDetail(state.selectedCodeSlug, { preserveUi: true });
        document.getElementById('code-analyze-result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        showToast(T('Question resolved with memory and added to the flow'), 'saved');
      } catch (err) {
        showToast(T('Resolve error: {error}', { error: err.message }), 'oops');
      } finally {
        btn.disabled = false;
        btn.textContent = prevLabel;
      }
    };

    document.getElementById('btn-code-create-q').onclick = async () => {
      if (!state.selectedCodeSlug) return;
      const inp = document.getElementById('code-ask-input');
      const question = inp.value.trim();
      if (!question) {
        showToast(T('Please type a question first'), 'ask');
        inp.focus();
        return;
      }
      const btn = document.getElementById('btn-code-create-q');
      btn.disabled = true;
      try {
        const res = await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/questions`, {
          method: 'POST',
          body: { question, sourceTool: 'claude-code' },
        });
        if (res && res.question && res.question.retrievedContext) {
          document.getElementById('code-analyze-output').value = res.question.retrievedContext;
          document.getElementById('code-analyze-stats').textContent = `~${res.question.tokenEstimate || 0} token`;
          document.getElementById('code-analyze-result').classList.remove('hidden');
        }
        inp.value = '';
        await refreshAllSidebarData();
        await openCodeProjectDetail(state.selectedCodeSlug, { preserveUi: true });
        showToast(T('Question added to the queue'), 'saved');
      } catch (err) {
        showToast(T('Could not save the question: {error}', { error: err.message }), 'oops');
      } finally {
        btn.disabled = false;
      }
    };

    document.getElementById('code-ask-input').addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('btn-code-analyze-q').click();
      }
    });

    document.getElementById('btn-code-copy-analysis').onclick = async () => {
      const txt = document.getElementById('code-analyze-output').value;
      await navigator.clipboard.writeText(txt);
      showToast(T('Compact question context copied'), 'wink');
    };

    document.getElementById('code-decision-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedCodeSlug) return;
      const kind = document.getElementById('code-dec-kind').value;
      const titleInp = document.getElementById('code-dec-title');
      const ratInp = document.getElementById('code-dec-rationale');
      const filesInp = document.getElementById('code-dec-files');
      const title = titleInp.value.trim();
      if (!title) return;
      const files = filesInp.value.split(',').map((s) => s.trim()).filter(Boolean);
      await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/decisions`, {
        method: 'POST',
        body: { kind, title, rationale: ratInp.value.trim(), files, sourceTool: 'manual' },
      });
      titleInp.value = '';
      ratInp.value = '';
      filesInp.value = '';
      await openCodeProjectDetail(state.selectedCodeSlug);
      showToast(T('Architecture decision saved'), 'saved');
    });

    let codeFileSearchTimer = null;
    document.getElementById('code-files-search').addEventListener('input', (e) => {
      clearTimeout(codeFileSearchTimer);
      codeFileSearchTimer = setTimeout(async () => {
        if (!state.selectedCodeSlug) return;
        const q = e.target.value.trim();
        const res = await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/files?q=${encodeURIComponent(q)}&limit=35`);
        renderCodeFiles(res.files || []);
      }, 160);
    });
    document.getElementById('code-files-list').addEventListener('click', (e) => {
      const trigger = e.target.closest('[data-slice-path]');
      if (!trigger) return;
      previewCodeSlice(trigger.dataset.slicePath, Number(trigger.dataset.sliceLine || 1));
    });
    document.getElementById('btn-code-slice-close').onclick = () => {
      document.getElementById('code-slice-preview').classList.add('hidden');
    };

    document.getElementById('btn-code-install-proj').onclick = async () => {
      if (!state.selectedCodeSlug || !state.codeDetail) return;
      const root = state.codeDetail.project.rootPath;
      if (!confirm(T('Install the Claude Code, Antigravity and Codex settings into "{root}"? (Existing settings are kept and merged)', { root }))) return;
      try {
        const res = await api(`/api/code-projects/${encodeURIComponent(state.selectedCodeSlug)}/install-integration`, {
          method: 'POST',
          body: {
            includeMcp: true,
            includeClaudeHooks: true,
            includeAntigravitySkill: true,
            includeAntigravityHooks: true,
            includeAntigravityRule: true,
            includeAntigravityGlobalMcp: true,
            includeCodex: true,
          },
        });
        const mcpNote = res.globalMcpPath ? ' (+ Antigravity Global MCP)' : '';
        document.getElementById('code-install-status').textContent = `${T('{n} files installed', { n: res.written.length })}${mcpNote}`;
        if (res.codexConfigSkipped) {
          showToast(T('.codex/config.toml was left as it is because its server list is written on one line. Add the settings below to it yourself.'), 'ask');
          return;
        }
        showToast(T('Claude Code, Antigravity & Codex are set up. In Codex, trust the project and approve the hooks.'));
      } catch (err) {
        showToast(T('Error: {error}', { error: err.message }), 'oops');
      }
    };

    document.getElementById('btn-build-context').onclick = generateContextPack;
    document.getElementById('btn-copy-context').onclick = async () => {
      await navigator.clipboard.writeText(document.getElementById('ctx-output').value);
      showToast(T('Context pack copied'), 'wink');
    };

    document.querySelectorAll('.copy-code-btn').forEach((btn) => {
      btn.onclick = async () => {
        const txt = document.getElementById(btn.dataset.target).textContent;
        await navigator.clipboard.writeText(txt);
        showToast(T('Copied to clipboard'), 'wink');
      };
    });

    document.getElementById('btn-shutdown-server').onclick = async () => {
      if (!confirm(T('Stop the local OmniBase background server?'))) return;
      try {
        await api('/api/app/shutdown', { method: 'POST' });
        showToast(T('Server stopped'));
        setTimeout(() => window.close(), 400);
      } catch {
        showToast(T('Server shut down'));
      }
    };

    document.getElementById('btn-semantic-save').onclick = async () => {
      try {
        await api('/api/semantic/config', {
          method: 'POST',
          body: {
            enabled: document.getElementById('semantic-enabled').checked,
            url: document.getElementById('semantic-url').value.trim(),
            model: document.getElementById('semantic-model').value.trim(),
          },
        });
        showToast(T('Search settings saved'), 'saved');
      } catch (err) {
        showToast(T('Error: {error}', { error: err.message }), 'oops');
      }
      await loadSemanticStatus();
    };

    document.getElementById('btn-semantic-reindex').onclick = async () => {
      const statusEl = document.getElementById('semantic-status');
      statusEl.textContent = T('Checking Ollama...');
      try {
        await api('/api/semantic/reindex', { method: 'POST' });
      } catch (err) {
        statusEl.textContent = `${T('Last warning')}: ${err.message}`;
        return;
      }
      await loadSemanticStatus();
    };

    const docDz = document.getElementById('doc-dropzone');
    const docInp = document.getElementById('doc-file-input');
    docDz.onclick = () => docInp.click();
    docDz.ondragover = (e) => { e.preventDefault(); docDz.classList.add('dragover'); };
    docDz.ondragleave = () => docDz.classList.remove('dragover');
    docDz.ondrop = (e) => {
      e.preventDefault();
      docDz.classList.remove('dragover');
      handleDocumentFiles(e.dataTransfer.files);
    };
    docInp.onchange = () => {
      handleDocumentFiles(docInp.files);
      docInp.value = '';
    };

    const dz = document.getElementById('import-dropzone');
    const fileInp = document.getElementById('import-file-input');

    // Cloud Sync controls (omnibase.com.tr + 1-Click Google Pairing)
    document.getElementById('btn-cloud-google-pair').onclick = async () => {
      try {
        const current = await api('/api/cloud-sync/status');
        const switchAccount = Boolean(current.configured) && current.accountValid !== false;
        if (switchAccount) {
          const question = [
            T('Switch to another Google account? Everything saved on this computer will also be backed up to the account you choose, and that account\'s records will be added here.'),
            current.encryption ? T('Encryption will be off for the new account until you turn it on again.') : '',
          ].filter(Boolean).join('\n\n');
          if (!confirm(question)) return;
        }
        const cloudUrl = document.getElementById('cloud-sync-url').value.trim() || 'https://omnibase.com.tr/api.php';
        const res = await api('/api/cloud-sync/pair-start', { method: 'POST', body: { cloudUrl, switchAccount } });
        window.location.href = res.pairUrl;
      } catch (err) {
        showToast(T('Could not start pairing: {error}', { error: err.message }), 'oops');
      }
    };

    const extInstallBtn = document.getElementById('btn-install-extension');
    if (extInstallBtn) {
      extInstallBtn.onclick = async () => {
        try {
          const res = await api('/api/extension/open-installer', { method: 'POST' });
          if (res.mode === 'store') {
            showToast('Chrome Web Mağazası açıldı — Chrome’a Ekle butonuna tıkla');
            return;
          }
          try { await navigator.clipboard.writeText(res.extensionDir || ''); } catch { /* ignore */ }
          openDialog(
            'Tarayıcı Eklentisini Kur (30 Saniye)',
            `<div class="form-stack">
              <p class="muted">Eklenti klasörü bilgisayarında otomatik açıldı ve klasör yolu panona kopyalandı. Chrome güvenlik politikası gereği eklentiyi şu 3 kısa adımda ekle:</p>
              <ol class="muted" style="padding-left:18px;display:flex;flex-direction:column;gap:8px;margin:4px 0;">
                <li>Chrome veya Edge adres çubuğuna <code>chrome://extensions</code> yapıştırıp Enter’a bas.</li>
                <li>Sağ üstteki <b>Geliştirici modu (Developer mode)</b> anahtarını aç.</li>
                <li>Açılan <b>extension</b> klasörünü doğrudan o sayfaya <b>sürükleyip bırak</b> (veya <b>Paketlenmemiş öğe yükle</b> → Ctrl+V).</li>
              </ol>
              <div class="code-row">
                <code id="dlg-ext-url">chrome://extensions</code>
                <button type="button" class="btn btn-sm" id="dlg-copy-ext-url">Adresi Kopyala</button>
              </div>
              <div class="code-row">
                <code id="dlg-ext-dir">${escapeHtml(res.extensionDir || '')}</code>
                <button type="button" class="btn btn-sm" id="dlg-copy-ext-dir">Klasör Yolunu Kopyala</button>
              </div>
            </div>`,
            () => {
              const bUrl = document.getElementById('dlg-copy-ext-url');
              if (bUrl) bUrl.onclick = () => copyText('chrome://extensions', 'chrome://extensions kopyalandı');
              const bDir = document.getElementById('dlg-copy-ext-dir');
              if (bDir) bDir.onclick = () => copyText(res.extensionDir || '', 'Klasör yolu kopyalandı');
            }
          );
        } catch (err) {
          showToast(T('Error: {msg}', { msg: err.message }), 'oops');
        }
      };
    }

    document.getElementById('btn-cloud-save').onclick = async () => {
      try {
        const url = document.getElementById('cloud-sync-url').value.trim();
        const token = document.getElementById('cloud-sync-token').value.trim();
        const autoSync = document.getElementById('cloud-sync-auto').checked;
        await api('/api/cloud-sync/config', { method: 'POST', body: { url, token, autoSync } });
        document.getElementById('cloud-sync-token').value = '';
        await loadCloudSyncStatus();
        showToast(T('Cloud backup settings saved'), 'saved');
      } catch (err) {
        showToast(T('Error: {error}', { error: err.message }), 'oops');
      }
    };

    document.getElementById('btn-cloud-sync').onclick = async () => {
      const statusEl = document.getElementById('cloud-sync-status');
      statusEl.textContent = T('Syncing both ways with the cloud...');
      try {
        const res = await api('/api/cloud-sync/sync', { method: 'POST' });
        const p = res.pushed || {};
        statusEl.textContent = T('Sync complete: {notes} notes, {facts} memories, {chats} chats backed up.', { notes: p.notes || 0, facts: p.facts || 0, chats: p.conversations || 0 });
        await loadCloudSyncStatus();
        await refreshAllSidebarData();
        showToast(T('Synced with omnibase.com.tr'), 'saved');
      } catch (err) {
        statusEl.textContent = T('Error: {error}', { error: err.message });
        showToast(T('Sync error: {error}', { error: err.message }), 'oops');
      }
    };

    document.getElementById('btn-e2e-enable').onclick = () => runEncryptionAction('enable');
    document.getElementById('btn-e2e-unlock').onclick = () => runEncryptionAction('unlock');
    document.getElementById('btn-e2e-disable').onclick = () => runEncryptionAction('disable');

    document.getElementById('btn-cloud-pull').onclick = async () => {
      const statusEl = document.getElementById('cloud-sync-status');
      statusEl.textContent = T('Pulling data from the cloud...');
      try {
        const res = await api('/api/cloud-sync/pull', { method: 'POST' });
        const a = res.applied || {};
        statusEl.textContent = T('Pulled: {notes} new/updated notes, {facts} memories, {chats} chats.', { notes: a.notes || 0, facts: a.facts || 0, chats: a.conversations || 0 });
        await loadCloudSyncStatus();
        await refreshAllSidebarData();
        showToast(T('Cloud backup pulled to this computer'), 'saved');
      } catch (err) {
        statusEl.textContent = T('Error: {error}', { error: err.message });
        showToast(T('Pull error: {error}', { error: err.message }), 'oops');
      }
    };
    dz.onclick = () => fileInp.click();
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('dragover'); };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (e.dataTransfer.files[0]) handleExportFile(e.dataTransfer.files[0]);
    };
    fileInp.onchange = () => {
      if (fileInp.files[0]) handleExportFile(fileInp.files[0]);
    };
  }

  // ---------------------------------------------------------------------------
  // Live SSE Updates
  // ---------------------------------------------------------------------------
  function connectLiveEvents() {
    const es = new EventSource('/api/events');
    // The browser keeps retrying; a short gap, such as a restart after an update, is not worth showing
    let offlineTimer = null;
    es.onopen = () => {
      clearTimeout(offlineTimer);
      offlineTimer = null;
      setOffline(false);
    };
    es.onerror = () => {
      if (!offlineTimer) offlineTimer = setTimeout(() => setOffline(true), 4000);
    };
    es.onmessage = async (ev) => {
      try {
        const data = JSON.parse(ev.data);
        // After a pause a reminder may have become due while nobody was listening
        if (data.type === 'connected' || data.type === 'reminder-due' || data.type === 'reminders-changed') {
          await loadReminders();
          return;
        }
        await refreshAllSidebarData();
        if (state.view === 'chats') await loadChats();
        if (state.view === 'memory') await loadFacts();
        if (state.view === 'graph') await loadAndRenderGraph();
        if (state.view === 'flow') await loadMemoryFlowView();
        if (state.view === 'downloads' && data.type === 'dataset-downloads') await loadDownloadsView();
        if (state.view === 'code' && String(data.type || '').startsWith('code-')) {
          if (state.selectedCodeSlug) await openCodeProjectDetail(state.selectedCodeSlug, { preserveUi: true });
          else await loadCodeProjects();
        }
        if (state.view === 'editor' && state.currentNotePath && !state.dirty) {
          const note = await api(`/api/notes?path=${encodeURIComponent(state.currentNotePath)}`);
          if (note.content !== state.currentNoteRaw) {
            state.currentNoteRaw = note.content;
            document.getElementById('md-editor').value = note.content;
            renderPreviewAndMeta(note);
          }
          await loadInspector(state.currentNotePath);
        }
        if (data.type === 'code-question') {
          showToast(T('{tool} asked a new question (Code Projects)', { tool: toolLabel(data.source) }), 'ask');
        } else if (data.type === 'code-checkpoint') {
          showToast(T('{tool} saved a checkpoint', { tool: toolLabel(data.source) }), 'saved');
        } else if (data.type === 'code-index' && data.auto) {
          const ch = Number(data.updatedCount || 0) + Number(data.removedCount || 0);
          if (ch > 0) showToast(T('Code change indexed automatically ({n} files)', { n: ch }));
        } else if (data.type === 'auto-update' || data.type === 'conversation') {
          showToast(T('Brain updated from {source}', { source: data.source || 'AI' }), 'saved');
        }
      } catch {
        // ignore
      }
    };
  }

  async function ensureAuthenticated() {
    try {
      const status = await api('/api/auth/status');
      if (!status.authRequired || status.authenticated) return true;
    } catch {
      return true;
    }

    const overlay = document.getElementById('auth-overlay');
    const form = document.getElementById('auth-form');
    const input = document.getElementById('auth-password-input');
    const errEl = document.getElementById('auth-error');
    overlay.classList.remove('hidden');
    input.value = '';
    errEl.classList.add('hidden');
    setTimeout(() => input.focus(), 60);

    return new Promise((resolve) => {
      form.onsubmit = async (e) => {
        e.preventDefault();
        errEl.classList.add('hidden');
        try {
          await api('/api/auth/login', { method: 'POST', body: { password: input.value } });
          overlay.classList.add('hidden');
          resolve(true);
        } catch (err) {
          errEl.textContent = err.message || T('Sign-in failed');
          errEl.classList.remove('hidden');
          input.select();
        }
      };
    });
  }

  window.addEventListener('beforeinstallprompt', (evt) => {
    evt.preventDefault();
    state.deferredPwaPrompt = evt;
    refreshPwaInstallUi();
  });

  window.addEventListener('appinstalled', () => {
    state.deferredPwaPrompt = null;
    closePwaInstallModal();
    const statusEl = document.getElementById('pwa-install-status');
    if (statusEl) {
      statusEl.textContent = T('OmniBase is installed with its own Start Menu and Taskbar icon.');
    }
    showToast(T('OmniBase desktop app icon installed'));
  });

  function refreshPwaInstallUi() {
    const modalBtn = document.getElementById('btn-pwa-modal-install');
    const fallbackEl = document.getElementById('pwa-modal-fallback');
    if (state.deferredPwaPrompt) {
      if (modalBtn) {
        modalBtn.disabled = false;
        modalBtn.textContent = T('Install OmniBase');
      }
      if (fallbackEl) fallbackEl.classList.add('hidden');
    }
  }

  let pwaFallbackTimer = null;

  function openPwaInstallModal() {
    const modal = document.getElementById('pwa-install-modal');
    const desc = document.getElementById('pwa-modal-desc');
    const fallback = document.getElementById('pwa-modal-fallback');
    const btn = document.getElementById('btn-pwa-modal-install');
    if (!modal) return;

    modal.classList.remove('hidden');
    if (state.deferredPwaPrompt) {
      if (desc) desc.textContent = T("Click Install below to open your browser's native install dialog, then check Pin to Start and Pin to Taskbar.");
      if (fallback) fallback.classList.add('hidden');
      if (btn) {
        btn.disabled = false;
        btn.textContent = T('Install OmniBase');
      }
    } else {
      if (desc) desc.textContent = T('Preparing native browser install prompt...');
      if (fallback) fallback.classList.add('hidden');
      if (btn) {
        btn.disabled = false;
        btn.textContent = T('Install OmniBase');
      }
      if (pwaFallbackTimer) clearTimeout(pwaFallbackTimer);
      pwaFallbackTimer = setTimeout(() => {
        if (!state.deferredPwaPrompt) {
          if (desc) desc.textContent = T("Click Install below to open your browser's native install dialog, then check Pin to Start and Pin to Taskbar.");
          if (fallback) fallback.classList.remove('hidden');
        }
      }, 2200);
    }
  }

  function closePwaInstallModal() {
    if (pwaFallbackTimer) {
      clearTimeout(pwaFallbackTimer);
      pwaFallbackTimer = null;
    }
    const modal = document.getElementById('pwa-install-modal');
    if (modal) modal.classList.add('hidden');
  }

  async function triggerNativePwaPrompt() {
    if (!state.deferredPwaPrompt) {
      const fallback = document.getElementById('pwa-modal-fallback');
      if (fallback) fallback.classList.remove('hidden');
      showToast(T('Use the App Install icon in the address bar to finish setup'), 'ask');
      return false;
    }
    const promptEvt = state.deferredPwaPrompt;
    state.deferredPwaPrompt = null;
    try {
      await promptEvt.prompt();
      const choice = await promptEvt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        closePwaInstallModal();
        showToast(T('OmniBase desktop app icon installed'));
        return true;
      }
    } catch {
      // ignore cancelled prompt
    }
    return false;
  }

  async function loadAutostartStatus() {
    const row = document.getElementById('autostart-setting-row');
    const btn = document.getElementById('btn-toggle-autostart');
    const statusText = document.getElementById('autostart-status-text');
    if (!row || !btn) return;
    try {
      const data = await api('/api/app/autostart');
      state.autostartSupported = Boolean(data.supported);
      state.autostartEnabled = Boolean(data.enabled);
      if (!data.supported) {
        row.classList.add('hidden');
        return;
      }
      row.classList.remove('hidden');
      btn.textContent = data.enabled ? T('Enabled (Turn Off)') : T('Enable');
      btn.classList.toggle('btn-primary', !data.enabled);
      if (statusText) {
        statusText.textContent = data.enabled
          ? T('Active — the local OmniBase server starts silently when you sign in to Windows.')
          : T('Keep the local background server running after restart so pinned Start Menu icons open instantly.');
      }
    } catch {
      row.classList.add('hidden');
    }
  }

  async function toggleAutostart() {
    const btn = document.getElementById('btn-toggle-autostart');
    if (btn) btn.disabled = true;
    try {
      const next = !state.autostartEnabled;
      const res = await api('/api/app/autostart', { method: 'POST', body: { enabled: next } });
      state.autostartEnabled = Boolean(res.enabled);
      await loadAutostartStatus();
      showToast(res.enabled ? T('Background server will start automatically with Windows') : T('Automatic startup disabled'));
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function handleInstallPwaClick() {
    if (state.autostartSupported && !state.autostartEnabled) {
      try {
        await api('/api/app/autostart', { method: 'POST', body: { enabled: true } });
        await loadAutostartStatus();
      } catch {
        // non-fatal
      }
    }

    if (state.deferredPwaPrompt) {
      await triggerNativePwaPrompt();
      return;
    }

    try {
      const res = await api('/api/app/open-pwa-install', {
        method: 'POST',
        body: { enableAutostart: true },
      });
      if (res.autostart) {
        await loadAutostartStatus();
      }
      showToast(T('Opened your browser for 1-click app icon installation'));
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    }
  }

  let assistantProviderPresets = null;

  /** Shows the fields of a service: what is saved for it, or its usual address and model */
  function showAssistantProvider(providerId, cfg) {
    const saved = ((cfg && cfg.providers) || []).find((p) => p.id === providerId);
    const preset = (assistantProviderPresets || {})[providerId] || (assistantProviderPresets || {}).custom || {};
    const isCustom = providerId.startsWith('custom');
    const keyEl = document.getElementById('ai-cfg-key');
    const labelEl = document.getElementById('ai-cfg-label');
    const linkEl = document.getElementById('ai-cfg-key-link');
    document.getElementById('ai-cfg-provider').value = providerId;
    document.getElementById('ai-cfg-model').value = saved ? saved.model : preset.defaultModel || '';
    document.getElementById('ai-cfg-url').value = saved ? saved.baseUrl : preset.baseUrl || '';
    document.getElementById('ai-cfg-models').innerHTML = '';
    labelEl.value = saved && isCustom ? saved.label : '';
    labelEl.closest('label').classList.toggle('hidden', !isCustom);
    keyEl.value = '';
    keyEl.placeholder = saved && saved.hasApiKey
      ? T('Saved ({preview}); leave blank to keep it', { preview: saved.apiKeyPreview })
      : preset.requiresKey ? T('Paste your API key') : T('Not needed for this service');
    linkEl.classList.toggle('hidden', !preset.keyUrl);
    if (preset.keyUrl) linkEl.href = preset.keyUrl;
  }

  function renderAssistantProviderConfig(cfg) {
    if (!cfg) return;
    if (cfg.presets) assistantProviderPresets = cfg.presets;
    agent.config = cfg;
    const providers = cfg.providers || [];
    const badge = document.getElementById('ai-cfg-badge');
    const providerEl = document.getElementById('ai-cfg-provider');
    const savedCustom = providers.filter((p) => p.id.startsWith('custom'));
    providerEl.innerHTML = [
      ...Object.values(assistantProviderPresets || {}).filter((p) => p.id !== 'custom').map((p) => [p.id, p.label]),
      ...savedCustom.map((p) => [p.id, p.label]),
      ['custom-new', T('Add another service (OpenAI-compatible)')],
    ].map(([id, label]) => `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`).join('');
    showAssistantProvider(cfg.provider || 'openai', cfg);
    document.getElementById('ai-cfg-limit').value = String(cfg.dailyRequestLimit || 100);
    document.getElementById('ai-cfg-token-limit').value = String(cfg.dailyTokenLimit || 1000000);

    if (badge) badge.textContent = cfg.configured ? [T('Active'), cfg.label, cfg.model].filter(Boolean).join(' · ') : T('Not set up');

    const listEl = document.getElementById('ai-cfg-saved');
    listEl.classList.toggle('hidden', !providers.length);
    listEl.innerHTML = providers.map((p) => `
      <div class="ai-cfg-saved-row ${p.active ? 'active' : ''}">
        <div class="ai-cfg-saved-text"><strong>${escapeHtml(p.label)}</strong><span class="muted-xs">${escapeHtml([p.model, p.apiKeyPreview].filter(Boolean).join(' · '))}</span></div>
        ${p.active ? `<span class="muted-xs">${escapeHtml(T('In use'))}</span>` : `<button type="button" class="btn btn-sm" data-use="${escapeHtml(p.id)}">${escapeHtml(T('Use'))}</button>`}
        <button type="button" class="btn btn-sm" data-edit="${escapeHtml(p.id)}">${escapeHtml(T('Edit'))}</button>
        <button type="button" class="icon-btn danger-hover" data-remove="${escapeHtml(p.id)}" title="${escapeHtml(T('Remove'))}" aria-label="${escapeHtml(T('Remove {name}', { name: p.label }))}">${icon('trash', 14)}</button>
      </div>`).join('');
    listEl.querySelectorAll('[data-use]').forEach((btn) => {
      btn.onclick = async () => { await selectAssistantModel({ provider: btn.dataset.use }); await loadAssistantProviderConfig(); };
    });
    listEl.querySelectorAll('[data-edit]').forEach((btn) => { btn.onclick = () => showAssistantProvider(btn.dataset.edit, cfg); });
    listEl.querySelectorAll('[data-remove]').forEach((btn) => { btn.onclick = () => removeAssistantProvider(btn.dataset.remove); });
  }

  async function loadAssistantProviderConfig() {
    try {
      const res = await api('/api/assistant/config');
      if (res && res.config) renderAssistantProviderConfig(res.config);
    } catch {
      // non-fatal
    }
    try {
      renderAssistantConnections((await api('/api/assistant/connections')).connections);
    } catch {
      document.getElementById('ai-conn-section').classList.add('hidden'); // only on this computer
    }
  }

  function assistantProviderForm() {
    const value = (id) => document.getElementById(id).value.trim();
    return { provider: value('ai-cfg-provider'), label: value('ai-cfg-label'), model: value('ai-cfg-model'), baseUrl: value('ai-cfg-url'), apiKey: value('ai-cfg-key') };
  }

  async function saveAssistantProviderConfig() {
    const saveBtn = document.getElementById('btn-ai-cfg-save');
    const statusEl = document.getElementById('ai-cfg-status');
    const dailyRequestLimit = Number(document.getElementById('ai-cfg-limit').value) || 100;
    const dailyTokenLimit = Number(document.getElementById('ai-cfg-token-limit').value) || 1000000;

    if (saveBtn) saveBtn.disabled = true;
    if (statusEl) statusEl.textContent = '';
    try {
      const res = await api('/api/assistant/config', { method: 'POST', body: { ...assistantProviderForm(), dailyRequestLimit, dailyTokenLimit } });
      if (res && res.config) renderAssistantProviderConfig(res.config);
      if (res && res.status) {
        state.assistantStatus = { ...state.assistantStatus, ...res.status };
        renderAssistantStatus();
      }
      if (statusEl) statusEl.textContent = T('AI provider saved locally. Chat is ready to use.');
      showToast(T('AI provider settings saved'), 'saved');
    } catch (err) {
      if (statusEl) statusEl.textContent = err.message || T('Could not save settings');
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function testAssistantProviderConfig() {
    const testBtn = document.getElementById('btn-ai-cfg-test');
    const statusEl = document.getElementById('ai-cfg-status');
    const form = assistantProviderForm();

    if (testBtn) testBtn.disabled = true;
    if (statusEl) statusEl.textContent = T('Testing connection...');
    try {
      const res = await api('/api/assistant/test', { method: 'POST', body: form });
      const msg = T('Connection successful ({model} · {ms} ms)', { model: res.model || form.model, ms: res.latencyMs || 0 });
      if (statusEl) statusEl.textContent = msg;
      showToast(msg);
    } catch (err) {
      const errMsg = err.message || T('Connection failed');
      if (statusEl) statusEl.textContent = errMsg;
      showToast(T('Error: {error}', { error: errMsg }), 'oops');
    } finally {
      if (testBtn) testBtn.disabled = false;
    }
  }

  /** Fills the suggestions of the model box with what the service offers for this key */
  async function listAssistantModels() {
    const btn = document.getElementById('btn-ai-cfg-models');
    const statusEl = document.getElementById('ai-cfg-status');
    btn.disabled = true;
    statusEl.textContent = T('Loading models...');
    try {
      const { models } = await api('/api/assistant/models', { method: 'POST', body: assistantProviderForm() });
      document.getElementById('ai-cfg-models').innerHTML = models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
      statusEl.textContent = models.length ? T('{n} models found. Clear the model box and click it to see them.', { n: models.length }) : T('This service gave no model list. Type the model name above.');
    } catch (err) {
      statusEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function removeAssistantProvider(id) {
    const found = ((agent.config && agent.config.providers) || []).find((p) => p.id === id);
    if (!confirm(T('Remove {name} and its key from this computer?', { name: found ? found.label : id }))) return;
    try {
      const res = await api(`/api/assistant/config?provider=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (res && res.config) renderAssistantProviderConfig(res.config);
      if (res && res.status) {
        state.assistantStatus = { ...state.assistantStatus, ...res.status };
        renderAssistantStatus();
      }
      showToast(T('Saved API key removed.'));
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    }
  }

  const CONNECTION_INPUTS = { githubToken: 'ai-conn-github', kaggleUsername: 'ai-conn-kaggle-user', kaggleKey: 'ai-conn-kaggle-key', tavilyKey: 'ai-conn-tavily', braveKey: 'ai-conn-brave' };

  function renderAssistantConnections(c) {
    const saved = { githubToken: c.github, kaggleKey: c.kaggle, tavilyKey: c.tavily, braveKey: c.brave };
    for (const [key, id] of Object.entries(CONNECTION_INPUTS)) {
      const el = document.getElementById(id);
      el.value = key === 'kaggleUsername' ? c.kaggleUsername || '' : '';
      if (key !== 'kaggleUsername') el.placeholder = saved[key] ? T('Saved; leave blank to keep it') : T('Optional');
    }
    document.getElementById('btn-ai-conn-clear').classList.toggle('hidden', !Object.values(saved).some(Boolean) && !c.kaggleUsername);
  }

  async function saveAssistantConnections(clear = null) {
    const body = clear ? { clear } : Object.fromEntries(Object.entries(CONNECTION_INPUTS).map(([key, id]) => [key, document.getElementById(id).value.trim()]));
    const statusEl = document.getElementById('ai-conn-status');
    try {
      renderAssistantConnections((await api('/api/assistant/connections', { method: 'POST', body })).connections);
      statusEl.textContent = clear ? T('Connections removed.') : T('Connections saved on this computer.');
    } catch (err) {
      statusEl.textContent = err.message;
    }
  }

  async function loadMemoryFlowView() {
    try {
      const data = await api('/api/memory-flow');
      state.flowData = data;
      renderMemoryFlow(data);
      requestAnimationFrame(() => drawFlowWires());
    } catch (err) {
      showToast(T('Error: {error}', { error: err.message }), 'oops');
    }
  }

  function renderMemoryFlow(data) {
    if (!data) return;
    const src = data.sources || {};
    const v = data.vault || {};
    const c = data.code || {};
    const a = data.assistant || {};
    const cl = data.cloud || {};

    const sumEl = document.getElementById('flow-summary-pill');
    if (sumEl) {
      sumEl.textContent = T('{notes} notes · {facts} memories · {chats} chats', {
        notes: v.notesCount || 0,
        facts: v.factsCount || 0,
        chats: v.conversationsCount || 0,
      });
    }

    const setDot = (id, stateKind) => {
      const d = document.getElementById(id);
      if (!d) return;
      d.classList.remove('on', 'warn');
      if (stateKind === 'on') d.classList.add('on');
      else if (stateKind === 'warn') d.classList.add('warn');
    };

    for (const key of ['chatgpt', 'claude', 'gemini']) {
      const item = src[key] || { count: 0, lastSyncAt: null };
      const valEl = document.getElementById(`flow-val-${key}`);
      const subEl = document.getElementById(`flow-sub-${key}`);
      if (valEl) valEl.textContent = T('{n} chats', { n: item.count || 0 });
      if (subEl) subEl.textContent = item.lastSyncAt ? T('Synced {date}', { date: formatShortDate(item.lastSyncAt) }) : T('Browser Extension');
      setDot(`flow-dot-${key}`, item.count > 0 ? 'on' : '');
    }

    const docs = src.docs || { webClipsCount: 0, docsCount: 0, totalCount: 0 };
    const docsVal = document.getElementById('flow-val-docs');
    const docsSub = document.getElementById('flow-sub-docs');
    if (docsVal) docsVal.textContent = T('{n} items', { n: docs.totalCount || 0 });
    if (docsSub) docsSub.textContent = T('{clips} clips · {docs} docs', { clips: docs.webClipsCount || 0, docs: docs.docsCount || 0 });
    setDot('flow-dot-docs', docs.totalCount > 0 ? 'on' : '');

    const vaultVal = document.getElementById('flow-val-vault');
    if (vaultVal) vaultVal.textContent = T('{notes} notes · {facts} facts', { notes: v.notesCount || 0, facts: v.factsCount || 0 });
    const tagsEl = document.getElementById('flow-tags-vault');
    if (tagsEl) {
      const tags = ['Obsidian .md', 'SQLite FTS5'];
      if (v.encryption) tags.push('AES-256');
      if (v.semanticEnabled) tags.push('Ollama');
      tagsEl.innerHTML = tags.map((tag) => `<span>${escapeHtml(tag)}</span>`).join('');
    }
    const hubPill = document.getElementById('flow-hub-pill');
    if (hubPill) hubPill.textContent = cl.configured ? T('auto-synced!') : T('local live!');

    const codeVal = document.getElementById('flow-val-code');
    const codeSub = document.getElementById('flow-sub-code');
    if (codeVal) codeVal.textContent = T('{n} code projects', { n: c.projectCount || 0 });
    if (codeSub) {
      codeSub.textContent = c.totalCalls > 0 && c.measuredSavedPct != null
        ? T('{pct}% measured · {saved} saved', { pct: c.measuredSavedPct, saved: formatTokenCount(c.totalSavedTokens || 0) })
        : T('{files} files · {symbols} symbols', { files: c.totalFiles || 0, symbols: c.totalSymbols || 0 });
    }
    setDot('flow-dot-code', c.projectCount > 0 ? 'on' : '');

    const asstVal = document.getElementById('flow-val-assistant');
    const asstSub = document.getElementById('flow-sub-assistant');
    if (asstVal) asstVal.textContent = a.configured ? (a.model || T('Active')) : T('Not set up');
    if (asstSub) {
      asstSub.textContent = a.configured
        ? T('{n} own chats indexed', { n: a.totalOwnConversations || 0 })
        : T('Add API key in Settings');
    }
    setDot('flow-dot-assistant', a.configured ? 'on' : 'warn');

    const cloudVal = document.getElementById('flow-val-cloud');
    const cloudSub = document.getElementById('flow-sub-cloud');
    if (cloudVal) cloudVal.textContent = cl.configured ? (cl.encryption ? T('Encrypted Sync') : T('Connected')) : T('Offline');
    if (cloudSub) cloudSub.textContent = cl.accountEmail || 'omnibase.com.tr';
    setDot('flow-dot-cloud', cl.configured ? 'on' : 'warn');

    selectFlowNode(state.flowSelectedNode || 'vault');
  }

  function formatShortDate(iso) {
    if (!iso) return '—';
    return String(iso).replace('T', ' ').slice(0, 16);
  }

  function selectFlowNode(nodeId) {
    state.flowSelectedNode = nodeId;
    document.querySelectorAll('.flow-node[data-flow-node]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.flowNode === nodeId);
    });
    renderFlowInspector(nodeId, state.flowData);
    requestAnimationFrame(() => drawFlowWires());
  }

  function drawFlowWires() {
    const stage = document.getElementById('flow-stage');
    const svg = document.getElementById('flow-wires-svg');
    const hub = document.getElementById('flow-node-vault');
    if (!stage || !svg || !hub || state.view !== 'flow') return;

    const stageRect = stage.getBoundingClientRect();
    if (stageRect.width < 520) {
      svg.innerHTML = '';
      return;
    }

    const w = Math.max(stage.scrollWidth, stageRect.width);
    const h = Math.max(stage.scrollHeight, stageRect.height);
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

    const getRelRect = (el) => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left - stageRect.left + stage.scrollLeft,
        right: r.right - stageRect.left + stage.scrollLeft,
        top: r.top - stageRect.top + stage.scrollTop,
        midY: (r.top + r.bottom) / 2 - stageRect.top + stage.scrollTop,
      };
    };

    const hubR = getRelRect(hub);
    const data = state.flowData || {};
    const sel = state.flowSelectedNode;
    const parts = [];

    const addCurve = (x1, y1, x2, y2, isActive, isSelected) => {
      const dx = Math.abs(x2 - x1) * 0.48;
      const cls = isSelected ? 'flow-wire selected' : (isActive ? 'flow-wire active' : 'flow-wire idle');
      const dotColor = isSelected ? '#d97706' : (isActive ? 'var(--green)' : 'var(--border-strong)');
      parts.push(`<path class="${cls}" d="M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}" />`);
      parts.push(`<circle cx="${x1.toFixed(1)}" cy="${y1.toFixed(1)}" r="3.2" fill="${dotColor}" />`);
      parts.push(`<circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="3.2" fill="${dotColor}" />`);
    };

    const inputDefs = [
      { id: 'chatgpt', active: Boolean(data.sources && data.sources.chatgpt && data.sources.chatgpt.count > 0) },
      { id: 'claude', active: Boolean(data.sources && data.sources.claude && data.sources.claude.count > 0) },
      { id: 'gemini', active: Boolean(data.sources && data.sources.gemini && data.sources.gemini.count > 0) },
      { id: 'docs', active: Boolean(data.sources && data.sources.docs && data.sources.docs.totalCount > 0) },
    ];
    inputDefs.forEach((item, idx) => {
      const el = document.getElementById(`flow-node-${item.id}`);
      if (!el) return;
      const r = getRelRect(el);
      const targetY = hubR.midY + (idx - 1.5) * 14;
      addCurve(r.right, r.midY, hubR.left, targetY, item.active, sel === item.id || sel === 'vault');
    });

    const outputDefs = [
      { id: 'code', active: Boolean(data.code && data.code.projectCount > 0) },
      { id: 'assistant', active: Boolean(data.assistant && data.assistant.configured) },
      { id: 'cloud', active: Boolean(data.cloud && data.cloud.configured) },
    ];
    outputDefs.forEach((item, idx) => {
      const el = document.getElementById(`flow-node-${item.id}`);
      if (!el) return;
      const r = getRelRect(el);
      const startY = hubR.midY + (idx - 1) * 18;
      addCurve(hubR.right, startY, r.left, r.midY, item.active, sel === item.id || sel === 'vault');
    });

    svg.innerHTML = parts.join('');
  }

  function renderFlowInspector(nodeId, data) {
    const iconEl = document.getElementById('flow-ins-icon');
    const titleEl = document.getElementById('flow-ins-title');
    const subEl = document.getElementById('flow-ins-sub');
    const bodyEl = document.getElementById('flow-ins-body');
    const actEl = document.getElementById('flow-ins-actions');
    if (!bodyEl || !actEl || !data) return;

    const addAction = (label, primary, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = primary ? 'btn btn-primary btn-sm' : 'btn btn-sm';
      b.textContent = label;
      b.onclick = onClick;
      actEl.appendChild(b);
    };

    bodyEl.innerHTML = '';
    actEl.innerHTML = '';

    if (nodeId === 'chatgpt' || nodeId === 'claude' || nodeId === 'gemini') {
      const labelMap = { chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini' };
      const s = (data.sources && data.sources[nodeId]) || { count: 0, recent: [] };
      iconEl.innerHTML = icon(nodeId, 16);
      titleEl.textContent = labelMap[nodeId];
      subEl.textContent = T('{n} synced conversations', { n: s.count || 0 });
      bodyEl.innerHTML = `
        <div>
          <div class="flow-ins-section-label">${escapeHtml(T('Status'))}</div>
          <div class="flow-ins-kv">
            <div class="flow-ins-row"><span>${escapeHtml(T('Total Chats'))}</span><strong>${s.count || 0}</strong></div>
            <div class="flow-ins-row"><span>${escapeHtml(T('Last Sync'))}</span><strong>${escapeHtml(formatShortDate(s.lastSyncAt))}</strong></div>
          </div>
        </div>
        <div>
          <div class="flow-ins-section-label">${escapeHtml(T('Recent Chats'))}</div>
          <div class="flow-ins-list" id="flow-ins-dyn-list"></div>
        </div>
      `;
      const list = bodyEl.querySelector('#flow-ins-dyn-list');
      if (!s.recent || s.recent.length === 0) {
        list.innerHTML = `<div class="muted-xs">${escapeHtml(T('No chats synced from this source yet.'))}</div>`;
      } else {
        for (const ch of s.recent) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'flow-ins-item';
          item.innerHTML = `<span class="flow-ins-item-title">${escapeHtml(ch.title)}</span><span class="flow-ins-item-meta">${escapeHtml(T('{n} messages', { n: ch.messageCount || 0 }))} · ${escapeHtml(formatShortDate(ch.updatedAt))}</span>`;
          item.onclick = () => {
            state.chatSourceFilter = nodeId;
            state.selectedChatId = ch.id;
            switchView('chats');
          };
          list.appendChild(item);
        }
      }
      addAction(T('Open Chats'), true, () => {
        state.chatSourceFilter = nodeId;
        switchView('chats');
      });
      addAction(T('Extension Settings'), false, () => {
        switchView('connect');
        if (state.switchSettingsTab) state.switchSettingsTab('connections');
      });
      return;
    }

    if (nodeId === 'docs') {
      const d = (data.sources && data.sources.docs) || { webClipsCount: 0, docsCount: 0, recent: [] };
      iconEl.innerHTML = icon('file-text', 16);
      titleEl.textContent = T('Web Clipper & Docs');
      subEl.textContent = T('{clips} clips · {docs} docs', { clips: d.webClipsCount || 0, docs: d.docsCount || 0 });
      bodyEl.innerHTML = `
        <div>
          <div class="flow-ins-section-label">${escapeHtml(T('Captured Content'))}</div>
          <div class="flow-ins-kv">
            <div class="flow-ins-row"><span>${escapeHtml(T('Web Clips'))}</span><strong>${d.webClipsCount || 0}</strong></div>
            <div class="flow-ins-row"><span>${escapeHtml(T('Documents (PDF/Word)'))}</span><strong>${d.docsCount || 0}</strong></div>
          </div>
        </div>
        <div>
          <div class="flow-ins-section-label">${escapeHtml(T('Recent Captures'))}</div>
          <div class="flow-ins-list" id="flow-ins-dyn-list"></div>
        </div>
      `;
      const list = bodyEl.querySelector('#flow-ins-dyn-list');
      if (!d.recent || d.recent.length === 0) {
        list.innerHTML = `<div class="muted-xs">${escapeHtml(T('Use Web Clipper or upload PDF/Word files in Import & Files.'))}</div>`;
      } else {
        for (const n of d.recent) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'flow-ins-item';
          item.innerHTML = `<span class="flow-ins-item-title">${escapeHtml(n.title)}</span><span class="flow-ins-item-meta">${escapeHtml(n.path)}</span>`;
          item.onclick = () => {
            openNote(n.path);
            switchView('editor');
          };
          list.appendChild(item);
        }
      }
      addAction(T('Upload Documents'), true, () => {
        switchView('connect');
        if (state.switchSettingsTab) state.switchSettingsTab('import');
      });
      return;
    }

    if (nodeId === 'code') {
      const c = data.code || { projectCount: 0, totalFiles: 0, totalSymbols: 0, projects: [] };
      iconEl.innerHTML = icon('code', 16);
      titleEl.textContent = T('Code Memory (MCP)');
      subEl.textContent = 'Claude Code · Antigravity · Codex';
      bodyEl.innerHTML = `
        <div>
          <div class="flow-ins-section-label">${escapeHtml(T('Measured Telemetry'))}</div>
          <div class="flow-ins-kv">
            <div class="flow-ins-row"><span>${escapeHtml(T('Indexed Projects'))}</span><strong>${c.projectCount || 0}</strong></div>
            <div class="flow-ins-row"><span>${escapeHtml(T('Code Map'))}</span><strong>${escapeHtml(T('{files} files · {symbols} symbols', { files: c.totalFiles || 0, symbols: c.totalSymbols || 0 }))}</strong></div>
            <div class="flow-ins-row"><span>${escapeHtml(T('Measured Token Savings'))}</span><strong>${c.totalCalls > 0 && c.measuredSavedPct != null ? escapeHtml(T('{pct}%', { pct: c.measuredSavedPct }) + ' · ' + formatTokenCount(c.totalSavedTokens || 0)) : '—'}</strong></div>
          </div>
        </div>
        <div>
          <div class="flow-ins-section-label">${escapeHtml(T('Code Projects'))}</div>
          <div class="flow-ins-list" id="flow-ins-dyn-list"></div>
        </div>
      `;
      const list = bodyEl.querySelector('#flow-ins-dyn-list');
      if (!c.projects || c.projects.length === 0) {
        list.innerHTML = `<div class="muted-xs">${escapeHtml(T('No code projects yet.'))}</div>`;
      } else {
        for (const p of c.projects) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'flow-ins-item';
          const meta = p.totalCalls > 0 && p.measuredSavedPct != null
            ? T('{n} files', { n: p.fileCount }) + ' · ' + T('{pct}% measured', { pct: p.measuredSavedPct })
            : T('{files} files · {symbols} symbols', { files: p.fileCount, symbols: p.symbolCount });
          item.innerHTML = `<span class="flow-ins-item-title">${escapeHtml(p.name)}</span><span class="flow-ins-item-meta">${escapeHtml(meta)}</span>`;
          item.onclick = () => {
            state.selectedCodeSlug = p.slug;
            switchView('code');
          };
          list.appendChild(item);
        }
      }
      addAction(T('Open Code Projects'), true, () => switchView('code'));
      return;
    }

    if (nodeId === 'assistant') {
      const a = data.assistant || {};
      iconEl.innerHTML = icon('sparkles', 16);
      titleEl.textContent = T('AI Assistant');
      subEl.textContent = a.configured ? (a.model || T('Active')) : T('Not set up');
      bodyEl.innerHTML = `
        <div>
          <div class="flow-ins-section-label">${escapeHtml(T('Chat Engine'))}</div>
          <div class="flow-ins-kv">
            <div class="flow-ins-row"><span>${escapeHtml(T('Status'))}</span><strong>${escapeHtml(a.configured ? T('Active') : T('Not set up'))}</strong></div>
            <div class="flow-ins-row"><span>${escapeHtml(T('Indexed Own Chats'))}</span><strong>${a.totalOwnConversations || 0}</strong></div>
            <div class="flow-ins-row"><span>${escapeHtml(T('Daily Quota'))}</span><strong>${a.dailyRequestsUsed || 0} / ${a.dailyRequestsLimit || 100}</strong></div>
          </div>
        </div>
        <p class="muted-xs">${escapeHtml(T('Does jobs with tools: memory, files, data analysis, the web and code. A chat-only mode without external access is also available.'))}</p>
      `;
      addAction(T('Open Chat'), true, () => switchView('assistant'));
      addAction(T('Add API Key'), false, () => {
        switchView('connect');
        if (state.switchSettingsTab) state.switchSettingsTab('developer');
      });
      return;
    }

    if (nodeId === 'cloud') {
      const cl = data.cloud || {};
      iconEl.innerHTML = icon('shield', 16);
      titleEl.textContent = T('Cloud & Mobile PWA');
      subEl.textContent = cl.accountEmail || 'omnibase.com.tr';
      bodyEl.innerHTML = `
        <div>
          <div class="flow-ins-section-label">${escapeHtml(T('Cloud Vault'))}</div>
          <div class="flow-ins-kv">
            <div class="flow-ins-row"><span>${escapeHtml(T('Status'))}</span><strong>${escapeHtml(cl.configured ? T('Connected') : T('Offline'))}</strong></div>
            <div class="flow-ins-row"><span>${escapeHtml(T('End-to-End Encryption'))}</span><strong>${escapeHtml(cl.encryption ? 'AES-256-GCM' : T('Off'))}</strong></div>
            <div class="flow-ins-row"><span>${escapeHtml(T('Last Push'))}</span><strong>${escapeHtml(formatShortDate(cl.lastPushAt))}</strong></div>
          </div>
        </div>
      `;
      if (cl.configured) {
        addAction(T('Sync Now'), true, async () => {
          try {
            await api('/api/cloud-sync/sync', { method: 'POST', body: {} });
            showToast(T('Synced with omnibase.com.tr'), 'saved');
            await loadMemoryFlowView();
          } catch (err) {
            showToast(T('Sync error: {error}', { error: err.message }), 'oops');
          }
        });
      }
      addAction(T('Account & Cloud'), !cl.configured, () => {
        switchView('connect');
        if (state.switchSettingsTab) state.switchSettingsTab('account');
      });
      return;
    }

    // Default: Central Local Vault Hub
    const v = data.vault || {};
    iconEl.innerHTML = icon('layers', 16);
    titleEl.textContent = T('Local Vault & Index');
    subEl.textContent = 'Obsidian .md · SQLite FTS5';
    bodyEl.innerHTML = `
      <div>
        <div class="flow-ins-section-label">${escapeHtml(T('Vault Health'))}</div>
        <div class="flow-ins-kv">
          <div class="flow-ins-row"><span>${escapeHtml(T('Notes'))}</span><strong>${v.notesCount || 0}</strong></div>
          <div class="flow-ins-row"><span>${escapeHtml(T('Learned Memory'))}</span><strong>${v.factsCount || 0}</strong></div>
          <div class="flow-ins-row"><span>${escapeHtml(T('Open Tasks'))}</span><strong>${v.openTasksCount || 0}</strong></div>
          <div class="flow-ins-row"><span>${escapeHtml(T('Semantic Search'))}</span><strong>${escapeHtml(v.semanticEnabled ? T('On') : T('Off'))}</strong></div>
        </div>
      </div>
      <div>
        <div class="flow-ins-section-label">${escapeHtml(T('Recently Updated Notes'))}</div>
        <div class="flow-ins-list" id="flow-ins-dyn-list"></div>
      </div>
    `;
    const list = bodyEl.querySelector('#flow-ins-dyn-list');
    if (!v.recentNotes || v.recentNotes.length === 0) {
      list.innerHTML = `<div class="muted-xs">${escapeHtml(T('No recently updated notes.'))}</div>`;
    } else {
      for (const n of v.recentNotes) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'flow-ins-item';
        item.innerHTML = `<span class="flow-ins-item-title">${escapeHtml(n.title)}</span><span class="flow-ins-item-meta">${escapeHtml(n.path)}</span>`;
        item.onclick = () => {
          openNote(n.path);
          switchView('editor');
        };
        list.appendChild(item);
      }
    }
    addAction(T('Open Notes'), true, () => switchView('editor'));
    addAction(T('Summary & Reminders'), false, () => switchView('digest'));
  }

  async function boot() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    hydrateIcons();
    applyTheme(state.theme);
    wireEvents();
    await ensureAuthenticated();
    await refreshAllSidebarData();
    loadAccountChip();
    const accountChip = document.getElementById('sidebar-account');
    if (accountChip) {
      accountChip.onclick = () => {
        switchView('connect');
        if (state.switchSettingsTab) state.switchSettingsTab('account');
      };
    }
    switchView('assistant');
    connectLiveEvents();

    const histBtn = document.getElementById('btn-assistant-history');
    const histPop = document.getElementById('assistant-history-popover');
    if (histBtn && histPop) {
      histBtn.onclick = (e) => {
        e.stopPropagation();
        histPop.classList.toggle('hidden');
      };
      document.addEventListener('click', (e) => {
        if (!histPop.classList.contains('hidden') && !histPop.contains(e.target) && e.target !== histBtn && !histBtn.contains(e.target)) {
          histPop.classList.add('hidden');
        }
      });
    }

    wireReminderForm();
    document.getElementById('btn-week-prev').onclick = () => { weekOffset -= 1; loadWeek(); };
    document.getElementById('btn-week-next').onclick = () => { weekOffset = Math.min(0, weekOffset + 1); loadWeek(); };
    setTimeout(() => greetNewWeek().catch(() => {}), 4000);
    document.getElementById('btn-digest-refresh').onclick = () => loadDigestView();
    document.getElementById('digest-days-select').onchange = () => loadDigestView();
    document.getElementById('btn-flow-refresh').onclick = () => loadMemoryFlowView().then(() => showToast(T('Memory flow refreshed')));
    document.getElementById('btn-flow-sync-now').onclick = async () => {
      try {
        await api('/api/cloud-sync/sync', { method: 'POST', body: {} });
        showToast(T('Synced with omnibase.com.tr'), 'saved');
        await loadMemoryFlowView();
      } catch (err) {
        showToast(T('Sync error: {error}', { error: err.message }), 'oops');
      }
    };
    document.querySelectorAll('.flow-node[data-flow-node]').forEach((btn) => {
      btn.onclick = () => selectFlowNode(btn.dataset.flowNode);
    });
    window.addEventListener('resize', () => {
      if (state.view === 'flow') drawFlowWires();
    });
    document.getElementById('btn-check-update').onclick = () => checkAppUpdate(true).then(() => showToast(T('Update check complete')));
    document.getElementById('btn-apply-update').onclick = () => applyAppUpdate();
    document.getElementById('btn-install-pwa').onclick = () => handleInstallPwaClick();
    document.getElementById('btn-toggle-autostart').onclick = () => toggleAutostart();
    document.getElementById('ai-cfg-provider').onchange = (e) => showAssistantProvider(e.target.value, agent.config);
    document.getElementById('btn-ai-cfg-save').onclick = () => saveAssistantProviderConfig();
    document.getElementById('btn-ai-cfg-test').onclick = () => testAssistantProviderConfig();
    document.getElementById('btn-ai-cfg-models').onclick = () => listAssistantModels();
    document.getElementById('btn-ai-conn-save').onclick = () => saveAssistantConnections();
    document.getElementById('btn-ai-conn-clear').onclick = () => {
      if (confirm(T('Remove the saved GitHub, Kaggle and search keys from this computer?'))) saveAssistantConnections(Object.keys(CONNECTION_INPUTS));
    };
    document.getElementById('btn-hf-cfg-save').onclick = () => saveHuggingFaceConfig();
    document.getElementById('btn-hf-cfg-test').onclick = () => testHuggingFaceConfig();
    document.getElementById('btn-hf-cfg-clear').onclick = () => clearHuggingFaceConfig();
    document.getElementById('pwa-modal-close').onclick = () => closePwaInstallModal();
    document.getElementById('btn-pwa-modal-cancel').onclick = () => closePwaInstallModal();
    document.getElementById('btn-pwa-modal-install').onclick = () => triggerNativePwaPrompt();
    document.getElementById('update-banner-btn').onclick = () => {
      switchView('connect');
      if (state.switchSettingsTab) state.switchSettingsTab('general');
    };
    loadAutostartStatus();
    setTimeout(() => checkAppUpdate(false).catch(() => {}), 4000);

    const refreshSyncBtn = document.getElementById('btn-refresh-sync-sources');
    if (refreshSyncBtn) {
      refreshSyncBtn.onclick = () => loadSyncSourcesStatus();
    }

    // Dataset Hub events
    const dsSearchEl = document.getElementById('ds-search');
    let dsSearchTimer = null;
    if (dsSearchEl) {
      dsSearchEl.oninput = () => {
        if (dsSearchTimer) clearTimeout(dsSearchTimer);
        dsSearchTimer = setTimeout(() => {
          state.dsOffset = 0;
          loadSelectedDatasetRows();
        }, 250);
      };
    }
    for (const id of ['ds-filter-source', 'ds-filter-project', 'ds-mask-secrets']) {
      const el = document.getElementById(id);
      if (el) {
        el.onchange = () => {
          state.dsOffset = 0;
          loadSelectedDatasetRows();
        };
      }
    }
    const dsPageSizeEl = document.getElementById('ds-page-size');
    if (dsPageSizeEl) {
      dsPageSizeEl.onchange = () => {
        state.dsLimit = Number(dsPageSizeEl.value) || 50;
        state.dsOffset = 0;
        loadSelectedDatasetRows();
      };
    }
    document.getElementById('btn-ds-prev').onclick = () => {
      state.dsOffset = Math.max(0, state.dsOffset - state.dsLimit);
      loadSelectedDatasetRows();
    };
    document.getElementById('btn-ds-next').onclick = () => {
      state.dsOffset += state.dsLimit;
      loadSelectedDatasetRows();
    };
    document.getElementById('btn-ds-xlsx').onclick = () => triggerDatasetExport(state.selectedDatasetId, 'xlsx');
    document.getElementById('btn-ds-csv').onclick = () => triggerDatasetExport(state.selectedDatasetId, 'csv');
    document.getElementById('btn-ds-sql').onclick = () => triggerDatasetExport(state.selectedDatasetId, 'sql');
    document.getElementById('btn-ds-jsonl').onclick = () => triggerDatasetExport(state.selectedDatasetId, 'jsonl');
    document.getElementById('btn-ds-json').onclick = () => triggerDatasetExport(state.selectedDatasetId, 'json');
    document.getElementById('btn-ds-safetensors').onclick = () => triggerDatasetExport(state.selectedDatasetId, 'safetensors');
    document.getElementById('btn-hf-pull').onclick = () => openHfPullDialog();
    document.getElementById('btn-hf-push').onclick = () => openHfPushDialog();
    document.getElementById('btn-ds-hf-push').onclick = () => openHfPushDialog();
    document.getElementById('btn-ds-export-all-xlsx').onclick = () => triggerDatasetExport('all', 'xlsx');
    document.getElementById('btn-ds-export-all-sql').onclick = () => triggerDatasetExport('all', 'sql');
    document.getElementById('btn-ds-new').onclick = () => openCreateDatasetDialog(false);
    document.getElementById('btn-ds-snapshot').onclick = () => openCreateDatasetDialog(true);
    document.getElementById('btn-ds-delete').onclick = async () => {
      const dsId = state.selectedDatasetId;
      if (!dsId) return;
      try {
        await api(`/api/datasets/${encodeURIComponent(dsId)}`, { method: 'DELETE' });
        state.selectedDatasetId = 'conversations';
        state.dsOffset = 0;
        await loadDatasetsHub();
        showToast(T('Custom dataset deleted'));
      } catch (err) {
        showToast(T('Could not delete: {error}', { error: err.message }), 'oops');
      }
    };

    // Downloads view events
    const dlSearchEl = document.getElementById('dl-search');
    let dlSearchTimer = null;
    if (dlSearchEl) {
      dlSearchEl.oninput = () => {
        if (dlSearchTimer) clearTimeout(dlSearchTimer);
        dlSearchTimer = setTimeout(() => loadDownloadsView(), 220);
      };
    }
    const dlFormatEl = document.getElementById('dl-format-filter');
    if (dlFormatEl) dlFormatEl.onchange = () => loadDownloadsView();
    const dlRefreshBtn = document.getElementById('btn-dl-refresh');
    if (dlRefreshBtn) dlRefreshBtn.onclick = () => loadDownloadsView();

    const params = new URLSearchParams(window.location.search);
    if (params.get('paired') === '1') {
      const email = params.get('email') || '';
      const pulled = Number(params.get('pulled') || 0);
      switchView('connect');
      const pulledText = pulled > 0 ? ` · ${T('{n} cloud records downloaded', { n: pulled })}` : '';
      showToast(email ? T('Your Google account is connected ({email}{extra})', { email, extra: pulledText }) : T('Your Google account is connected{extra}', { extra: pulledText }));
      history.replaceState({}, '', '/');
    } else if (params.get('pair_error') === 'cancelled') {
      switchView('connect');
      showToast(T('No account was chosen, nothing changed'), 'talk');
      history.replaceState({}, '', '/');
    } else if (params.get('pair_error') === '1') {
      switchView('connect');
      showToast(T('Google pairing check was invalid or expired, please try again'), 'oops');
      history.replaceState({}, '', '/');
    } else if (params.get('install-pwa') === '1') {
      history.replaceState({}, '', '/');
      openPwaInstallModal();
    }
  }

  boot().catch((err) => {
    console.error(err);
    showToast(T('Error: {error}', { error: err.message }), 'oops');
  });
})();
