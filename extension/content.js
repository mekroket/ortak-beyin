'use strict';

(() => {
  if (window.__ortakBeyinInjected) return;
  window.__ortakBeyinInjected = true;

  const host = window.location.hostname;
  const detectSource = () => {
    if (host.includes('chatgpt.com') || host.includes('chat.openai.com')) return 'chatgpt';
    if (host.includes('claude.ai')) return 'claude';
    if (host.includes('gemini.google.com')) return 'gemini';
    return 'manual';
  };

  const SOURCE = detectSource();
  const seenUpdateHashes = new Set();
  let lastSyncedSignature = '';
  let autoSyncEnabled = false;
  let selectedProject = 'all';
  let observerTimer = null;

  let statusEl = null;
  let dotEl = null;
  let pillDotEl = null;
  let projectSelectEl = null;

  function sendApi(path, method = 'GET', body = undefined) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'BRAIN_API', path, method, body }, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { ok: false, error: 'Yanıt alınamadı' });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: err && err.message ? err.message : 'Eklenti bağlantısı koptu' });
      }
    });
  }

  function simpleHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function getExternalConversationId() {
    const p = window.location.pathname || '';
    const m = p.match(/\/(?:c|chat|app)\/([a-zA-Z0-9_-]{6,})/);
    if (m) return `${SOURCE}:${m[1]}`;
    return `${SOURCE}:${p}:${document.title || 'chat'}`;
  }

  function dedupeOutermost(nodeList) {
    const arr = Array.from(nodeList);
    return arr.filter((el) => !arr.some((other) => other !== el && other.contains(el)));
  }

  function extractMessagesFromDom() {
    const messages = [];

    if (SOURCE === 'chatgpt') {
      const nodes = document.querySelectorAll('[data-message-author-role]');
      if (nodes.length > 0) {
        nodes.forEach((el) => {
          const roleRaw = el.getAttribute('data-message-author-role');
          const role = roleRaw === 'user' ? 'user' : (roleRaw === 'assistant' ? 'assistant' : null);
          if (!role) return;
          const text = (el.innerText || '').trim();
          if (text) messages.push({ role, content: text });
        });
      } else {
        const turns = document.querySelectorAll('article[data-testid^="conversation-turn-"]');
        turns.forEach((el, idx) => {
          const text = (el.innerText || '').trim();
          if (text) messages.push({ role: idx % 2 === 0 ? 'user' : 'assistant', content: text });
        });
      }
    } else if (SOURCE === 'claude') {
      const combined = dedupeOutermost(document.querySelectorAll(
        '[data-testid="user-message"], .font-user-message, [data-testid="assistant-message"], .font-claude-message, .font-claude-response, [data-is-streaming]'
      ));
      combined.forEach((el) => {
        const isUser = el.matches('[data-testid="user-message"], .font-user-message');
        const text = (el.innerText || '').trim();
        if (text) messages.push({ role: isUser ? 'user' : 'assistant', content: text });
      });
    } else if (SOURCE === 'gemini') {
      const combined = dedupeOutermost(document.querySelectorAll(
        'user-query, model-response, [data-test-id="user-query"], [data-test-id="model-response"]'
      ));
      combined.forEach((el) => {
        const tag = el.tagName.toLowerCase();
        const isUser = tag === 'user-query' || el.matches('[data-test-id="user-query"]');
        const text = (el.innerText || '').trim();
        if (text) messages.push({ role: isUser ? 'user' : 'assistant', content: text });
      });
    }

    if (messages.length === 0) {
      const articles = dedupeOutermost(document.querySelectorAll('main article, main [role="article"]'));
      articles.forEach((el, idx) => {
        const text = (el.innerText || '').trim();
        if (text && text.length > 1) {
          messages.push({ role: idx % 2 === 0 ? 'user' : 'assistant', content: text });
        }
      });
    }

    return messages;
  }

  function findPromptInput() {
    const selectors = [
      '#prompt-textarea',
      'rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea div[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'textarea[data-id="root"]',
      'textarea',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.getBoundingClientRect().height > 0) return el;
    }
    return null;
  }

  function injectTextIntoInput(el, text) {
    if (!el) return false;
    el.focus();

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      const nextVal = el.value ? `${text}\n\n---\n${el.value}` : `${text}\n\n`;
      if (setter) setter.call(el, nextVal);
      else el.value = nextVal;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }

    if (el.isContentEditable) {
      const payload = `${text}\n\n`;
      const beforeLen = (el.innerText || '').trim().length;

      // 1. Best cross-editor method (ProseMirror, Quill, Slate, React): execCommand insertText
      try {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        const ok = document.execCommand('insertText', false, payload);
        if (ok && (el.innerText || '').trim().length > beforeLen) {
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload }));
          return true;
        }
      } catch {
        // continue to fallback
      }

      // 2. Synthetic Paste event for ProseMirror / Quill
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', payload);
        const pasteEvt = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        el.dispatchEvent(pasteEvt);
        if ((el.innerText || '').trim().length > beforeLen) {
          return true;
        }
      } catch {
        // continue to DOM fallback
      }

      // 3. Trusted-Types-safe DOM fallback (zero innerHTML)
      const p = document.createElement('p');
      p.textContent = payload;
      el.prepend(p);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload }));
      return true;
    }
    return false;
  }

  function showToast(msg) {
    if (!document.body) return;
    let toast = document.getElementById('cv-brain-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'cv-brain-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.classList.add('visible');
    setTimeout(() => toast.classList.remove('visible'), 3200);
  }

  function updateStatusLine(text) {
    if (statusEl) statusEl.textContent = text;
  }

  async function syncConversationNow(manualTrigger = false) {
    const messages = extractMessagesFromDom();
    if (messages.length === 0) {
      if (manualTrigger) showToast('Sohbet mesajı algılanamadı (önce bir sohbet aç)');
      return { ok: false, error: 'Sohbet mesajı algılanamadı' };
    }
    const sig = simpleHash(JSON.stringify(messages));
    if (!manualTrigger && sig === lastSyncedSignature) return { ok: true, skipped: true };

    const title = (document.title || `${SOURCE} Sohbeti`).replace(/\s*[-|]\s*(ChatGPT|Claude|Gemini).*$/i, '').trim();
    const res = await sendApi('/api/ingest/chat', 'POST', {
      source: SOURCE,
      externalId: getExternalConversationId(),
      title,
      project: selectedProject === 'all' ? '' : selectedProject,
      messages,
    });

    if (res.ok) {
      lastSyncedSignature = sig;
      const proj = res.data?.conversation?.project_slug || 'genel';
      if (manualTrigger) {
        showToast(`Kaydedildi (${proj} · ${messages.length} mesaj)`);
      }
      updateStatusLine(`Son kayıt: ${proj} (${messages.length} mesaj)`);
      return { ok: true, project: proj, count: messages.length };
    }
    if (res.queued) {
      showToast('Sunucu kapalı — sohbet kuyruğa alındı');
      return res;
    }
    if (manualTrigger) {
      showToast(`Hata: ${res.error || 'Sunucuya ulaşılamadı'}`);
    }
    return res;
  }

  async function scanForBrainUpdates() {
    const messages = extractMessagesFromDom();
    const assistantTexts = messages.filter((m) => m.role === 'assistant').map((m) => m.content);
    const regex = /<brain_update>[\s\S]*?<\/brain_update>/gi;

    for (const txt of assistantTexts) {
      let m;
      regex.lastIndex = 0;
      while ((m = regex.exec(txt)) !== null) {
        const block = m[0];
        const h = simpleHash(block);
        if (seenUpdateHashes.has(h)) continue;
        seenUpdateHashes.add(h);

        const res = await sendApi('/api/memory/auto-update', 'POST', {
          rawText: block,
          source: SOURCE,
          project: selectedProject === 'all' ? '' : selectedProject,
          title: document.title || `${SOURCE} Sohbeti`,
        });
        if (res.ok && res.data && res.data.updated) {
          showToast(`Ortak Beyin güncellendi (+${res.data.factsProcessed})`);
        }
      }
    }
  }

  async function injectContextPack() {
    const queryParam = selectedProject !== 'all' ? `?project=${encodeURIComponent(selectedProject)}` : '';
    const res = await sendApi(`/api/context-pack${queryParam}`, 'GET');
    if (!res.ok || !res.data || !res.data.text) {
      showToast('Bağlam paketi alınamadı (yerel sunucu açık mı?)');
      return { ok: false, error: res.error || 'Bağlam alınamadı' };
    }
    const inputEl = findPromptInput();
    const injected = injectTextIntoInput(inputEl, res.data.text);
    if (injected) {
      showToast('Hafıza paketi sohbete eklendi');
      return { ok: true, injected: true };
    }
    try {
      await navigator.clipboard.writeText(res.data.text);
      showToast('Giriş kutusu bulunamadı — hafıza panoya kopyalandı');
      return { ok: true, copied: true };
    } catch {
      showToast('Giriş kutusuna tıklayıp tekrar deneyin');
      return { ok: false, error: 'Giriş kutusu bulunamadı' };
    }
  }

  function setProjectOptions(projects) {
    if (!projectSelectEl) return;
    const current = projectSelectEl.value || selectedProject;
    projectSelectEl.replaceChildren();

    const defaultOpt = document.createElement('option');
    defaultOpt.value = 'all';
    defaultOpt.textContent = 'Otomatik Sınıflandır (Tümü)';
    projectSelectEl.appendChild(defaultOpt);

    for (const p of projects) {
      const opt = document.createElement('option');
      opt.value = p.slug;
      opt.textContent = p.name;
      projectSelectEl.appendChild(opt);
    }
    projectSelectEl.value = current;
  }

  async function refreshConnectionAndProjects() {
    const health = await sendApi('/api/health', 'GET');
    const online = Boolean(health.ok);
    if (dotEl) dotEl.className = `cv-dot ${online ? 'online' : 'offline'}`;
    if (pillDotEl) pillDotEl.className = `cv-dot ${online ? 'online' : 'offline'}`;
    updateStatusLine(online
      ? `Bağlı · ${health.data?.stats?.activeFactsCount || 0} hafıza kaydı`
      : 'Sunucu kapalı (Ortak Beyin uygulamasını aç)');

    if (online && projectSelectEl) {
      const projRes = await sendApi('/api/projects', 'GET');
      if (projRes.ok && Array.isArray(projRes.data?.projects)) {
        setProjectOptions(projRes.data.projects);
      }
    }
  }

  function buildWidget() {
    if (!document.body || document.getElementById('cv-brain-widget')) return;

    // 100% Trusted-Types-safe DOM creation (ZERO innerHTML — works on gemini.google.com!)
    const root = document.createElement('div');
    root.id = 'cv-brain-widget';

    const pill = document.createElement('button');
    pill.id = 'cv-brain-pill';
    pill.type = 'button';
    pillDotEl = document.createElement('span');
    pillDotEl.className = 'cv-dot';
    const pillLabel = document.createElement('span');
    pillLabel.textContent = 'Ortak Beyin';
    pill.append(pillDotEl, pillLabel);

    const panel = document.createElement('div');
    panel.id = 'cv-brain-panel';

    const header = document.createElement('div');
    header.className = 'cv-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'cv-title';
    dotEl = document.createElement('span');
    dotEl.className = 'cv-dot';
    dotEl.id = 'cv-panel-dot';
    const titleText = document.createElement('span');
    titleText.textContent = `Ortak Beyin (${SOURCE.toUpperCase()})`;
    titleWrap.append(dotEl, titleText);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'cv-close';
    closeBtn.type = 'button';
    closeBtn.title = 'Küçült';
    closeBtn.textContent = '✕';
    header.append(titleWrap, closeBtn);

    const field = document.createElement('div');
    field.className = 'cv-field';
    const fieldLabel = document.createElement('label');
    fieldLabel.textContent = 'Aktif Proje Bağlamı';
    projectSelectEl = document.createElement('select');
    projectSelectEl.id = 'cv-project-select';
    const initOpt = document.createElement('option');
    initOpt.value = 'all';
    initOpt.textContent = 'Otomatik Sınıflandır (Tümü)';
    projectSelectEl.appendChild(initOpt);
    field.append(fieldLabel, projectSelectEl);

    const injectBtn = document.createElement('button');
    injectBtn.className = 'cv-btn cv-btn-primary';
    injectBtn.id = 'cv-inject-btn';
    injectBtn.type = 'button';
    injectBtn.textContent = 'Hafızayı Sohbete Ekle';

    const saveBtn = document.createElement('button');
    saveBtn.className = 'cv-btn cv-btn-secondary';
    saveBtn.id = 'cv-save-btn';
    saveBtn.type = 'button';
    saveBtn.textContent = 'Sohbeti Beyne Kaydet';

    const toggleRow = document.createElement('label');
    toggleRow.className = 'cv-toggle-row';
    const toggleSpan = document.createElement('span');
    toggleSpan.textContent = 'Otomatik Sohbet Senkronu';
    const autoSyncChk = document.createElement('input');
    autoSyncChk.type = 'checkbox';
    autoSyncChk.id = 'cv-autosync-chk';
    toggleRow.append(toggleSpan, autoSyncChk);

    statusEl = document.createElement('div');
    statusEl.className = 'cv-status-line';
    statusEl.id = 'cv-status-line';
    statusEl.textContent = 'Bağlanıyor...';

    panel.append(header, field, injectBtn, saveBtn, toggleRow, statusEl);
    root.append(panel, pill);
    document.body.appendChild(root);

    chrome.storage.local.get(['cv_autosync', 'cv_project'], (cfg) => {
      autoSyncEnabled = Boolean(cfg && cfg.cv_autosync);
      selectedProject = (cfg && cfg.cv_project) || 'all';
      autoSyncChk.checked = autoSyncEnabled;
      projectSelectEl.value = selectedProject;
      refreshConnectionAndProjects();
    });

    pill.addEventListener('click', () => {
      pill.style.display = 'none';
      panel.classList.add('open');
      refreshConnectionAndProjects();
    });

    closeBtn.addEventListener('click', () => {
      panel.classList.remove('open');
      pill.style.display = 'inline-flex';
    });

    projectSelectEl.addEventListener('change', (e) => {
      selectedProject = e.target.value;
      chrome.storage.local.set({ cv_project: selectedProject });
    });

    autoSyncChk.addEventListener('change', (e) => {
      autoSyncEnabled = Boolean(e.target.checked);
      chrome.storage.local.set({ cv_autosync: autoSyncEnabled });
      if (autoSyncEnabled) syncConversationNow(false);
    });

    injectBtn.addEventListener('click', injectContextPack);
    saveBtn.addEventListener('click', () => syncConversationNow(true));
  }

  function startObserver() {
    if (!document.body) return;
    const obs = new MutationObserver(() => {
      if (!document.getElementById('cv-brain-widget')) {
        buildWidget();
      }
      if (observerTimer) clearTimeout(observerTimer);
      observerTimer = setTimeout(async () => {
        await scanForBrainUpdates();
        if (autoSyncEnabled) {
          await syncConversationNow(false);
        }
      }, 2500);
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'ACTION_PING') {
      sendResponse({ ok: true, source: SOURCE });
      return false;
    }
    if (msg.type === 'ACTION_SAVE_CHAT') {
      syncConversationNow(true).then(sendResponse);
      return true;
    }
    if (msg.type === 'ACTION_INJECT_CONTEXT') {
      injectContextPack().then(sendResponse);
      return true;
    }
    return false;
  });

  if (document.body) {
    buildWidget();
    startObserver();
  } else {
    window.addEventListener('DOMContentLoaded', () => {
      buildWidget();
      startObserver();
    });
  }
})();
