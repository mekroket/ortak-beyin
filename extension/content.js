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
  let lastHref = window.location.href;
  let autoSyncEnabled = true;
  let autoEnrichEnabled = true;
  let captureUploadsEnabled = true;
  let selectedProject = 'all';
  let detectedAccountEmail = '';
  let observerTimer = null;
  let historyRunning = false;
  let historyStopRequested = false;
  let isBypassingSend = false;
  let isEnrichingSend = false;
  let prefetchTimer = null;
  let cachedMatchPrompt = '';
  let cachedMatchResult = null;

  let statusEl = null;
  let dotEl = null;
  let pillDotEl = null;
  let projectSelectEl = null;
  let historyBtnEl = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function sendBg(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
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

  function sendApi(path, method = 'GET', body = undefined) {
    return sendBg({ type: 'BRAIN_API', path, method, body });
  }

  function reportProgress(progress, reportToServer = false) {
    const payload = {
      ...progress,
      accountEmail: progress.accountEmail || detectedAccountEmail || '',
    };
    if (payload.message) {
      updateStatusLine(payload.message);
    }
    sendBg({
      type: 'SYNC_PROGRESS',
      platform: SOURCE,
      progress: payload,
      reportToServer,
    }).catch(() => {});
  }

  function simpleHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function extractEmailFromString(str) {
    const m = String(str || '').match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    return m ? m[0].toLowerCase() : '';
  }

  function detectAccountEmailFromDom() {
    if (detectedAccountEmail) return detectedAccountEmail;
    try {
      const candidates = document.querySelectorAll('[aria-label*="@"], [title*="@"], a[href*="accounts.google.com"][aria-label]');
      for (const el of candidates) {
        const email = extractEmailFromString(el.getAttribute('aria-label') || el.getAttribute('title') || '');
        if (email) {
          detectedAccountEmail = email;
          return email;
        }
      }
    } catch {
      // ignore DOM inspection errors
    }
    return '';
  }

  function getExternalConversationId() {
    const p = window.location.pathname || '';
    const m = p.match(/\/(?:c|chat|app)\/([a-zA-Z0-9_-]{6,})/);
    if (m) return `${SOURCE}:${m[1]}`;
    return `${SOURCE}:${p}:${document.title || 'chat'}`;
  }

  // ---------------------------------------------------------------------------
  // UI text filter: chat sites render buttons as icon-font words ("content_copy",
  // "thumb_up") or labels ("Kopyala"), which innerText picks up with the message.
  // Same lists and rules as server/chat-noise.js (a test keeps them in step).
  // ---------------------------------------------------------------------------
  const UI_ICON_TOKENS = [
    'content_copy', 'copy_all', 'thumb_up', 'thumb_down', 'thumb_up_off_alt', 'thumb_down_off_alt',
    'more_horiz', 'more_vert', 'volume_up', 'volume_off', 'expand_more', 'expand_less',
    'keyboard_arrow_down', 'keyboard_arrow_up', 'keyboard_arrow_right', 'keyboard_arrow_left',
    'chevron_right', 'chevron_left', 'arrow_drop_down', 'arrow_drop_up', 'arrow_upward', 'arrow_downward',
    'open_in_new', 'edit_note', 'edit_square', 'mode_edit', 'play_arrow', 'stop_circle', 'pause_circle',
    'add_photo_alternate', 'attach_file', 'drive_file_rename_outline', 'content_paste', 'file_download',
    'file_copy', 'library_add', 'fact_check', 'travel_explore', 'auto_awesome', 'spark_icon',
    'google_plus_reshare', 'ios_share', 'share_reviews', 'outlined_flag', 'flag_2', 'report_problem',
  ];

  const UI_BUTTON_LABELS = [
    'edit', 'refresh', 'share', 'delete', 'check', 'done', 'close', 'flag', 'download', 'upload',
    'mic', 'stop', 'pause', 'replay', 'redo', 'undo', 'autorenew', 'sync', 'report', 'tune', 'speaker',
    'copy', 'copy code', 'copied!', 'copied', 'retry', 'regenerate', 'show code', 'show thinking', 'show drafts',
    'good response', 'bad response', 'read aloud', 'more options', 'edit message', 'edit prompt',
    'kopyala', 'kodu kopyala', 'kopyalandı', 'düzenle', 'sil', 'paylaş', 'yeniden dene', 'yeniden oluştur',
    'kodu göster', 'düşünme sürecini göster', 'taslakları göster', 'iyi yanıt', 'kötü yanıt', 'sesli oku',
    'diğer seçenekler', 'istemi düzenle',
  ];

  const ICON_SET = new Set(UI_ICON_TOKENS);
  const LABEL_SET = new Set(UI_BUTTON_LABELS);

  function normLine(line) {
    return String(line || '').trim().toLocaleLowerCase('tr');
  }

  /**
   * @param {string} text
   * @param {{ extraNoise?: Iterable<string> }} [options]
   *   extraNoise: exact texts of buttons/icons read from the page; removed anywhere.
   * @returns {string}
   */
  function stripUiNoise(text, { extraNoise = [] } = {}) {
    const extra = new Set();
    for (const t of extraNoise) {
      const n = normLine(t);
      if (n) extra.add(n);
    }
    const isHardNoise = (n) => ICON_SET.has(n) || extra.has(n);
    const isSoftNoise = (n) => isHardNoise(n) || LABEL_SET.has(n);

    let lines = String(text || '').split(/\r?\n/);

    // A run of UI lines at either edge goes when it holds an icon name or at
    // least two labels ("content_copy" + "edit", "Kopyala" + "Düzenle");
    // a lone ordinary word such as "edit" at the end of a message stays.
    const trimEdge = (arr) => {
      let end = arr.length;
      let count = 0;
      let hasHard = false;
      while (end > 0) {
        const n = normLine(arr[end - 1]);
        if (n === '') { end -= 1; continue; }
        if (!isSoftNoise(n)) break;
        count += 1;
        if (isHardNoise(n)) hasHard = true;
        end -= 1;
      }
      return (hasHard || count >= 2) ? arr.slice(0, end) : arr;
    };
    lines = trimEdge(lines);
    lines = trimEdge(lines.slice().reverse()).reverse();

    // Icon names left in the middle (e.g. a code block's copy button)
    lines = lines.filter((line) => !isHardNoise(normLine(line)));

    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  const UI_NOISE_SELECTOR = [
    'button', '[role="button"]', 'mat-icon', '.material-icons', '.material-symbols-outlined',
    '.material-symbols-rounded', '.google-symbols', '[data-mat-icon-name]',
  ].join(', ');

  // Exact texts of the buttons and icons inside a message element
  function collectUiNoise(el) {
    const out = new Set();
    try {
      el.querySelectorAll(UI_NOISE_SELECTOR).forEach((node) => {
        const raw = String(node.innerText || node.textContent || '');
        if (raw.length > 80) return; // a container, not a control
        raw.split(/\n+/).forEach((part) => {
          const t = part.trim();
          if (t && t.length <= 40) out.add(t);
        });
      });
    } catch {
      // ignore
    }
    return out;
  }

  function readMessageText(el) {
    return stripUiNoise(String(el.innerText || ''), { extraNoise: collectUiNoise(el) });
  }

  // ---------------------------------------------------------------------------
  // Attached documents: a PDF / Word / text file the user attaches in the chat
  // is sent to the local OmniBase app, saved as its own note and linked from
  // this chat's note ("Ekli Belgeler"). Images and other types are left alone.
  // ---------------------------------------------------------------------------
  const CAPTURE_EXTENSIONS = ['pdf', 'docx', 'txt', 'md', 'markdown'];
  const CAPTURE_MAX_BYTES = 25 * 1024 * 1024;
  const capturedFileKeys = new Set();
  // Notes made from files attached in the chat open on this page; 'new' until the chat has an id
  let chatAttachments = { convKey: null, paths: [] };

  function currentConvKey() {
    const m = (window.location.pathname || '').match(/\/(?:c|chat|app)\/([a-zA-Z0-9_-]{6,})/);
    return m ? `${SOURCE}:${m[1]}` : 'new';
  }

  function attachmentsForSync(extId) {
    if (chatAttachments.paths.length === 0) return [];
    if (chatAttachments.convKey === 'new' || chatAttachments.convKey === extId) {
      chatAttachments.convKey = extId; // a new chat got its id: the files belong to it
      return chatAttachments.paths.slice();
    }
    return [];
  }

  function rememberAttachment(notePath) {
    const key = currentConvKey();
    if (chatAttachments.convKey === 'new' && key !== 'new') {
      chatAttachments.convKey = key; // the new chat just got its id
    } else if (chatAttachments.convKey !== key) {
      chatAttachments = { convKey: key, paths: [] };
    }
    if (!chatAttachments.paths.includes(notePath)) chatAttachments.paths.push(notePath);
  }

  function bufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  async function captureAttachedFile(file) {
    if (!captureUploadsEnabled || !(file instanceof File)) return;
    const ext = String(file.name || '').split('.').pop().toLowerCase();
    if (!CAPTURE_EXTENSIONS.includes(ext)) return;
    const key = `${file.name}|${file.size}|${file.lastModified}`;
    if (capturedFileKeys.has(key)) return;
    capturedFileKeys.add(key);
    if (file.size > CAPTURE_MAX_BYTES) {
      showToast(`${file.name}: 25 MB'tan büyük, notlara eklenmedi`);
      return;
    }
    try {
      const contentBase64 = bufferToBase64(await file.arrayBuffer());
      const res = await sendApi('/api/ingest/document', 'POST', {
        filename: file.name,
        contentBase64,
        project: selectedProject === 'all' ? '' : selectedProject,
        capturedFrom: SOURCE,
      });
      if (res.ok && res.data && res.data.path) {
        rememberAttachment(res.data.path);
        showToast(res.data.duplicate ? `${file.name} zaten notlarda` : `${file.name} notlara eklendi`);
        // Link it from this chat's note right away if the chat is already saved
        if (autoSyncEnabled && currentConvKey() !== 'new') {
          lastSyncedSignature = '';
          setTimeout(() => syncConversationNow(false), 400);
        }
      } else if (res.data && res.data.code === 'no-text') {
        showToast(`${file.name}: okunabilir metin yok (taranmış belge olabilir)`);
      } else if (res.data && res.data.code === 'encrypted') {
        showToast(`${file.name}: şifreli PDF okunamadı`);
      } else if (res.offline) {
        capturedFileKeys.delete(key);
        showToast(`${file.name}: OmniBase uygulaması kapalı, belge eklenemedi`);
      } else {
        showToast(`${file.name}: ${res.error || 'notlara eklenemedi'}`);
      }
    } catch (err) {
      capturedFileKeys.delete(key);
      showToast(`${file.name}: okunamadı`);
    }
  }

  function captureFiles(files) {
    Array.from(files || []).forEach((f) => { captureAttachedFile(f); });
  }

  function attachUploadCapture() {
    if (window.__omnibaseUploadCapture) return;
    window.__omnibaseUploadCapture = true;
    // Picker inputs that are part of the page
    document.addEventListener('change', (e) => {
      const t = e.target;
      if (t && t.tagName === 'INPUT' && t.type === 'file') captureFiles(t.files);
    }, true);
    // Drag & drop and pasted files
    document.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files) captureFiles(e.dataTransfer.files);
    }, true);
    document.addEventListener('paste', (e) => {
      if (e.clipboardData && e.clipboardData.files) captureFiles(e.clipboardData.files);
    }, true);
    // Inputs the page never adds to the document (upload-hook.js, page context)
    window.addEventListener('message', (e) => {
      if (e.source !== window || !e.data || e.data.__omnibase !== 'upload') return;
      captureFiles(e.data.files);
    });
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
          const text = readMessageText(el);
          if (text) messages.push({ role, content: text });
        });
      } else {
        const turns = document.querySelectorAll('article[data-testid^="conversation-turn-"]');
        turns.forEach((el, idx) => {
          const text = readMessageText(el);
          if (text) messages.push({ role: idx % 2 === 0 ? 'user' : 'assistant', content: text });
        });
      }
    } else if (SOURCE === 'claude') {
      const combined = dedupeOutermost(document.querySelectorAll(
        '[data-testid="user-message"], .font-user-message, [data-testid="assistant-message"], .font-claude-message, .font-claude-response, [data-is-streaming]'
      ));
      combined.forEach((el) => {
        const isUser = el.matches('[data-testid="user-message"], .font-user-message');
        const text = readMessageText(el);
        if (text) messages.push({ role: isUser ? 'user' : 'assistant', content: text });
      });
    } else if (SOURCE === 'gemini') {
      const combined = dedupeOutermost(document.querySelectorAll(
        'user-query, model-response, [data-test-id="user-query"], [data-test-id="model-response"]'
      ));
      combined.forEach((el) => {
        const tag = el.tagName.toLowerCase();
        const isUser = tag === 'user-query' || el.matches('[data-test-id="user-query"]');
        let text = readMessageText(el);
        text = text
          .replace(/^(?:Kodu göster\s*\n+)+/i, '')
          .replace(/^(?:Gemini şunu dedi:\s*\n*)+/i, '')
          .replace(/^(?:You said:\s*\n*)+/i, '')
          .replace(/^(?:Şunu dediniz:\s*)+/i, '')
          .trim();
        if (text) messages.push({ role: isUser ? 'user' : 'assistant', content: text });
      });
    }

    if (messages.length === 0) {
      const articles = dedupeOutermost(document.querySelectorAll('main article, main [role="article"]'));
      articles.forEach((el, idx) => {
        const text = readMessageText(el);
        if (text && text.length > 1) {
          messages.push({ role: idx % 2 === 0 ? 'user' : 'assistant', content: text });
        }
      });
    }

    return messages;
  }

  function findPromptInput() {
    const selectors = [
      'div#prompt-textarea[contenteditable="true"]',
      '#prompt-textarea[contenteditable="true"]',
      'rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea div[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      '#prompt-textarea',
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

      // Trusted-Types-safe DOM fallback (zero innerHTML)
      const p = document.createElement('p');
      p.textContent = payload;
      el.prepend(p);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload }));
      return true;
    }
    return false;
  }

  function getPromptText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      return String(el.value || '').trim();
    }
    return String(el.innerText || el.textContent || '').trim();
  }

  /**
   * Appends matched memory details to the END of the user's prompt input
   * across ProseMirror (ChatGPT/Claude), Quill (Gemini), and textarea editors.
   * 100% Trusted-Types-safe (zero innerHTML).
   */
  function appendTextToInput(el, appendixText) {
    if (!el || !appendixText) return false;
    const suffix = `\n\n---\n${appendixText}`;
    el.focus();

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      const nextVal = `${el.value || ''}${suffix}`;
      if (setter) setter.call(el, nextVal);
      else el.value = nextVal;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }

    if (el.isContentEditable) {
      const beforeLen = (el.innerText || '').trim().length;

      const placeCaretAtEnd = () => {
        el.focus();
        const sel = window.getSelection();
        if (!sel) return;
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      };

      // 1. Place caret at END and use execCommand insertText (works inline & synchronously on ChatGPT ProseMirror, Claude ProseMirror, Gemini Quill)
      try {
        placeCaretAtEnd();
        const ok = document.execCommand('insertText', false, suffix);
        if (ok && (el.innerText || '').trim().length > beforeLen) {
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: suffix }));
          return true;
        }
      } catch {
        // continue to DOM fallback
      }

      // 2. Trusted-Types-safe DOM paragraph append fallback (zero innerHTML, works on ChatGPT/Gemini/Claude)
      try {
        const lines = suffix.split('\n');
        for (const line of lines) {
          const p = document.createElement('p');
          p.textContent = line || '\u00A0';
          el.appendChild(p);
        }
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: suffix }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if ((el.innerText || '').trim().length > beforeLen) {
          return true;
        }
      } catch {
        // continue
      }

      // 3. Final fallback: synthetic paste (non-ChatGPT editors where paste is handled inline)
      if (SOURCE !== 'chatgpt') {
        try {
          placeCaretAtEnd();
          const dt = new DataTransfer();
          dt.setData('text/plain', suffix);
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
          // ignore
        }
      }
      return false;
    }
    return false;
  }

  function findSendButton() {
    const selectorsBySource = {
      chatgpt: [
        'button#composer-submit-button',
        'button[data-testid="send-button"]',
        'form button[type="submit"]',
        'button[aria-label*="Send" i]',
        'button[aria-label*="gönder"]',
        'button[aria-label*="Gönder"]',
      ],
      claude: [
        'button[aria-label="Send Message"]',
        'button[aria-label="Send message"]',
        'button[aria-label*="gönder"]',
        'button[aria-label*="Gönder"]',
        'fieldset button[type="button"]:not([disabled])',
      ],
      gemini: [
        'button.send-button',
        '.send-button-container button',
        'button[aria-label*="Send" i]',
        'button[aria-label*="gönder"]',
        'button[aria-label*="Gönder"]',
      ],
    };
    const list = selectorsBySource[SOURCE] || [
      'button#composer-submit-button',
      'button[data-testid="send-button"]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="gönder"]',
      'button[aria-label*="Gönder"]',
    ];
    for (const sel of list) {
      const btn = document.querySelector(sel);
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
        const rect = btn.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return btn;
      }
    }
    return null;
  }

  async function queryPromptMemoryMatch(promptText, timeoutMs = 1200) {
    const clean = String(promptText || '').trim();
    if (clean.length < 6 || clean.includes('[OmniBase Hafıza Bağlamı')) {
      return { ok: true, data: { matched: false } };
    }
    if (cachedMatchPrompt === clean && cachedMatchResult) {
      return cachedMatchResult;
    }
    const res = await Promise.race([
      sendApi('/api/memory/match-prompt', 'POST', {
        prompt: clean,
        project: selectedProject === 'all' ? '' : selectedProject,
        maxChars: 60000,
      }),
      sleep(timeoutMs).then(() => ({ ok: false, timedOut: true })),
    ]);
    if (res && res.ok && res.data) {
      cachedMatchPrompt = clean;
      cachedMatchResult = res;
    }
    return res;
  }

  async function enrichAndDispatchSend(inputEl, explicitSendBtn = null) {
    if (isEnrichingSend) return;
    isEnrichingSend = true;

    try {
      const promptText = getPromptText(inputEl);
      if (promptText.length >= 6 && !promptText.includes('[OmniBase Hafıza Bağlamı')) {
        const res = await queryPromptMemoryMatch(promptText, 1200);
        if (res && res.ok && res.data && res.data.matched && res.data.appendixText) {
          const appended = appendTextToInput(inputEl, res.data.appendixText);
          if (appended) {
            showToast(`Hafızadan ${res.data.matchCount} ilgili kayıt (tam içerik) promptun sonuna eklendi`);
            updateStatusLine(`Prompta +${res.data.matchCount} hafıza kaydı eklendi (${res.data.appendixText.length} karakter)`);
            await sleep(res.data.appendixText.length > 3000 ? 140 : 60);
          }
        }
      }
    } catch {
      // Fail-open: never block user from sending
    } finally {
      cachedMatchPrompt = '';
      cachedMatchResult = null;
      isBypassingSend = true;
      try {
        const btn = explicitSendBtn && !explicitSendBtn.disabled ? explicitSendBtn : findSendButton();
        if (btn) {
          btn.click();
        } else if (inputEl) {
          inputEl.focus();
          inputEl.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          }));
        }
      } finally {
        setTimeout(() => {
          isBypassingSend = false;
          isEnrichingSend = false;
        }, 120);
      }
    }
  }

  function attachAutoPromptEnricher() {
    const isInsidePromptInput = (target, inputEl) => {
      if (!inputEl) return false;
      if (target === inputEl || (target instanceof Node && inputEl.contains(target))) return true;
      const active = document.activeElement;
      return Boolean(active && (active === inputEl || inputEl.contains(active)));
    };

    // 1. Pre-fetch matching memory while user pauses typing for 0ms send latency
    window.addEventListener('input', (e) => {
      if (!autoEnrichEnabled || historyRunning || isBypassingSend || isEnrichingSend) return;
      const inputEl = findPromptInput();
      if (!isInsidePromptInput(e.target, inputEl)) return;

      const text = getPromptText(inputEl);
      if (text.length < 6 || text.includes('[OmniBase Hafıza Bağlamı')) {
        cachedMatchPrompt = '';
        cachedMatchResult = null;
        return;
      }
      if (prefetchTimer) clearTimeout(prefetchTimer);
      prefetchTimer = setTimeout(async () => {
        if (!autoEnrichEnabled || historyRunning) return;
        const latest = getPromptText(findPromptInput());
        if (!latest || latest !== text) return;
        const res = await queryPromptMemoryMatch(latest, 1500);
        if (res && res.ok && res.data && res.data.matched) {
          updateStatusLine(`Hafızada ${res.data.matchCount} ilgili kayıt var — gönderince sona eklenecek`);
        }
      }, 400);
    }, true);

    // 2. Intercept Enter key submission on window capture phase (fires before ProseMirror/Quill/React)
    window.addEventListener('keydown', (e) => {
      if (!autoEnrichEnabled || historyRunning || isBypassingSend || isEnrichingSend) return;
      if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
      const inputEl = findPromptInput();
      if (!isInsidePromptInput(e.target, inputEl)) return;

      const promptText = getPromptText(inputEl);
      if (promptText.length < 6 || promptText.includes('[OmniBase Hafıza Bağlamı')) return;

      e.preventDefault();
      e.stopImmediatePropagation();
      enrichAndDispatchSend(inputEl, null);
    }, true);

    // 3. Intercept Send button click on window capture phase
    window.addEventListener('click', (e) => {
      if (!autoEnrichEnabled || historyRunning || isBypassingSend || isEnrichingSend) return;
      const sendBtn = findSendButton();
      const targetBtn = e.target instanceof Element ? e.target.closest('button') : null;
      const isSendTarget = Boolean(
        (sendBtn && (e.target === sendBtn || (e.target instanceof Node && sendBtn.contains(e.target)))) ||
        (targetBtn && targetBtn.id === 'composer-submit-button') ||
        (targetBtn && targetBtn.type === 'submit' && targetBtn.form && targetBtn.form.contains(findPromptInput()))
      );
      if (!isSendTarget) return;

      const inputEl = findPromptInput();
      if (!inputEl) return;
      const promptText = getPromptText(inputEl);
      if (promptText.length < 6 || promptText.includes('[OmniBase Hafıza Bağlamı')) return;

      e.preventDefault();
      e.stopImmediatePropagation();
      enrichAndDispatchSend(inputEl, targetBtn || sendBtn);
    }, true);

    // 4. Intercept composer <form> submit (ChatGPT fallback)
    window.addEventListener('submit', (e) => {
      if (!autoEnrichEnabled || historyRunning || isBypassingSend || isEnrichingSend) return;
      const inputEl = findPromptInput();
      if (!inputEl || !(e.target instanceof Element) || !e.target.contains(inputEl)) return;

      const promptText = getPromptText(inputEl);
      if (promptText.length < 6 || promptText.includes('[OmniBase Hafıza Bağlamı')) return;

      e.preventDefault();
      e.stopImmediatePropagation();
      enrichAndDispatchSend(inputEl, findSendButton());
    }, true);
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
    setTimeout(() => toast.classList.remove('visible'), 3400);
  }

  function updateStatusLine(text) {
    if (statusEl) statusEl.textContent = text;
  }

  function updateHistoryButtonState() {
    if (!historyBtnEl) return;
    historyBtnEl.textContent = historyRunning ? 'Geçmiş Çekimini Durdur' : 'Tüm Geçmişi Çek';
  }

  async function syncConversationNow(manualTrigger = false, overrideMeta = null) {
    const messages = extractMessagesFromDom();
    if (messages.length === 0) {
      if (manualTrigger) showToast('Sohbet mesajı algılanamadı (önce bir sohbet aç)');
      return { ok: false, error: 'Sohbet mesajı algılanamadı' };
    }
    const extId = (overrideMeta && overrideMeta.externalId) || getExternalConversationId();
    const sig = simpleHash(`${extId}::${JSON.stringify(messages)}`);
    if (!manualTrigger && sig === lastSyncedSignature) return { ok: true, skipped: true };

    const accountEmail = detectAccountEmailFromDom();
    const title = ((overrideMeta && overrideMeta.title) || document.title || `${SOURCE} Sohbeti`)
      .replace(/\s*[-|]\s*(Google Gemini|ChatGPT|Claude|Gemini).*$/i, '')
      .trim();
    const res = await sendApi('/api/ingest/chat', 'POST', {
      source: SOURCE,
      externalId: extId,
      title,
      project: selectedProject === 'all' ? '' : selectedProject,
      accountEmail,
      messages,
      attachments: overrideMeta ? [] : attachmentsForSync(extId),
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
      if (manualTrigger) showToast('Sunucu kapalı — sohbet kuyruğa alındı');
      return res;
    }
    if (manualTrigger) {
      showToast(`Hata: ${res.error || 'Sunucuya ulaşılamadı'}`);
    }
    return res;
  }

  // ---------------------------------------------------------------------------
  // Full & Incremental History Sync Engines (User's Own Active Browser Session)
  // ---------------------------------------------------------------------------

  async function fetchKnownIds() {
    const res = await sendApi(`/api/sync/known-ids?source=${encodeURIComponent(SOURCE)}`, 'GET');
    if (res.ok && res.data && res.data.byExternalId) {
      return res.data.byExternalId;
    }
    return {};
  }

  async function flushBatchToBrain(batchItems) {
    if (!batchItems.length) return { ingestedCount: 0, skippedCount: 0 };
    const res = await sendApi('/api/ingest/batch', 'POST', {
      source: SOURCE,
      accountEmail: detectedAccountEmail || '',
      project: selectedProject === 'all' ? '' : selectedProject,
      items: batchItems,
    });
    if (!res.ok) {
      return { ingestedCount: 0, skippedCount: 0, error: res.error || 'Toplu kayıt hatası' };
    }
    return res.data || { ingestedCount: batchItems.length, skippedCount: 0 };
  }

  function extractChatGptMessagesFromMapping(convObj) {
    const mapping = convObj && convObj.mapping;
    if (!mapping || typeof mapping !== 'object') return [];

    // Walk active branch from current_node back to root
    const chain = [];
    const visited = new Set();
    let cur = convObj.current_node;
    while (cur && mapping[cur] && !visited.has(cur)) {
      visited.add(cur);
      chain.push(mapping[cur]);
      cur = mapping[cur].parent;
    }

    const nodes = chain.length > 0
      ? chain.reverse()
      : Object.values(mapping).sort((a, b) => ((a.message?.create_time || 0) - (b.message?.create_time || 0)));

    const messages = [];
    for (const node of nodes) {
      const msg = node && node.message;
      if (!msg || !msg.author) continue;
      const rawRole = msg.author.role;
      if (rawRole !== 'user' && rawRole !== 'assistant') continue;
      const content = msg.content || {};
      let text = '';
      if (Array.isArray(content.parts)) {
        text = content.parts
          .map((p) => {
            if (typeof p === 'string') return p;
            if (p && typeof p.text === 'string') return p.text;
            return '';
          })
          .filter(Boolean)
          .join('\n')
          .trim();
      } else if (typeof content.text === 'string') {
        text = content.text.trim();
      }
      if (!text) continue;
      const ts = msg.create_time ? new Date(Number(msg.create_time) * 1000).toISOString() : null;
      messages.push({ role: rawRole, content: text, timestamp: ts });
    }
    return messages;
  }

  async function syncChatGptHistory(mode, maxChats) {
    reportProgress({ state: 'running', processed: 0, total: 0, synced: 0, skipped: 0, message: 'ChatGPT oturumu kontrol ediliyor...' }, true);

    const sessResp = await fetch('/api/auth/session', { credentials: 'include' });
    if (sessResp.status === 401 || sessResp.status === 403) {
      throw new Error('ChatGPT oturumu kapalı — lütfen giriş yapın');
    }
    if (!sessResp.ok) {
      throw new Error(`ChatGPT oturumu okunamadı (HTTP ${sessResp.status})`);
    }
    const session = await sessResp.json();
    const accessToken = session && session.accessToken;
    if (!accessToken) {
      throw new Error('ChatGPT giriş yapılmamış — tarayıcıda oturum açın');
    }
    if (session.user && session.user.email) {
      detectedAccountEmail = String(session.user.email).toLowerCase();
    }

    const headers = { Authorization: `Bearer ${accessToken}` };
    const known = await fetchKnownIds();

    // Collect conversation metadata list with pagination
    const allItems = [];
    let offset = 0;
    const limit = 50;
    let consecutiveUnchanged = 0;

    while (allItems.length < maxChats && !historyStopRequested) {
      const listResp = await fetch(`/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`, {
        credentials: 'include',
        headers,
      });
      if (listResp.status === 429) {
        throw new Error('ChatGPT hız sınırı — daha sonra otomatik devam edilecek');
      }
      if (!listResp.ok) {
        throw new Error(`ChatGPT sohbet listesi alınamadı (HTTP ${listResp.status})`);
      }
      const listData = await listResp.json();
      const items = Array.isArray(listData.items) ? listData.items : [];
      if (items.length === 0) break;

      for (const item of items) {
        if (allItems.length >= maxChats) break;
        const extId = `chatgpt:${item.id}`;
        const existing = known[extId];
        const remoteUpdatedMs = item.update_time
          ? (typeof item.update_time === 'number' ? item.update_time * 1000 : Date.parse(item.update_time))
          : 0;
        const localUpdatedMs = existing ? (Date.parse(existing.updatedAt || '') || 0) : 0;

        if (existing && remoteUpdatedMs > 0 && remoteUpdatedMs <= localUpdatedMs + 2000) {
          consecutiveUnchanged += 1;
          if (mode === 'incremental' && consecutiveUnchanged >= 8) {
            break;
          }
          continue;
        }
        consecutiveUnchanged = 0;
        allItems.push(item);
      }

      if (mode === 'incremental' && consecutiveUnchanged >= 8) break;
      if (items.length < limit) break;
      offset += limit;
      await sleep(450);
    }

    const total = allItems.length;
    if (total === 0) {
      reportProgress({
        state: 'done',
        processed: 0,
        total: 0,
        synced: 0,
        skipped: 0,
        message: 'ChatGPT güncel (yeni sohbet yok)',
      }, true);
      return { ok: true, synced: 0, skipped: 0, total: 0 };
    }

    let processed = 0;
    let synced = 0;
    let skipped = 0;
    let batch = [];

    for (const item of allItems) {
      if (historyStopRequested) break;
      processed += 1;
      reportProgress({
        state: 'running',
        processed,
        total,
        synced,
        skipped,
        message: `ChatGPT çekiliyor: ${processed}/${total}`,
      });

      const convResp = await fetch(`/backend-api/conversation/${encodeURIComponent(item.id)}`, {
        credentials: 'include',
        headers,
      });
      if (convResp.status === 429) {
        if (batch.length) {
          const fl = await flushBatchToBrain(batch);
          synced += fl.ingestedCount || 0;
          skipped += fl.skippedCount || 0;
        }
        throw new Error(`ChatGPT hız sınırı (${synced} sohbet kaydedildi) — sonraki periyotta devam edilecek`);
      }
      if (!convResp.ok) {
        skipped += 1;
        await sleep(500);
        continue;
      }

      const convData = await convResp.json();
      const messages = extractChatGptMessagesFromMapping(convData);
      if (messages.length === 0) {
        skipped += 1;
        await sleep(400);
        continue;
      }

      const createdIso = item.create_time
        ? (typeof item.create_time === 'number' ? new Date(item.create_time * 1000).toISOString() : item.create_time)
        : null;
      const updatedIso = item.update_time
        ? (typeof item.update_time === 'number' ? new Date(item.update_time * 1000).toISOString() : item.update_time)
        : null;

      batch.push({
        source: 'chatgpt',
        externalId: `chatgpt:${item.id}`,
        title: convData.title || item.title || 'ChatGPT Sohbeti',
        createdAt: createdIso,
        updatedAt: updatedIso,
        accountEmail: detectedAccountEmail,
        messages,
      });

      if (batch.length >= 10) {
        const fl = await flushBatchToBrain(batch);
        synced += fl.ingestedCount || 0;
        skipped += fl.skippedCount || 0;
        batch = [];
      }

      await sleep(500);
    }

    if (batch.length > 0) {
      const fl = await flushBatchToBrain(batch);
      synced += fl.ingestedCount || 0;
      skipped += fl.skippedCount || 0;
    }

    const doneMsg = historyStopRequested
      ? `ChatGPT durduruldu (${synced} sohbet kaydedildi)`
      : `ChatGPT tamamlandı (+${synced} sohbet)`;
    reportProgress({
      state: historyStopRequested ? 'stopped' : 'done',
      processed,
      total,
      synced,
      skipped,
      message: doneMsg,
    }, true);

    return { ok: true, synced, skipped, total };
  }

  function extractClaudeMessagesFromPayload(convData) {
    const rawMsgs = Array.isArray(convData && convData.chat_messages) ? convData.chat_messages : [];
    const messages = [];
    for (const m of rawMsgs) {
      if (!m) continue;
      const role = m.sender === 'human' || m.role === 'user' ? 'user' : 'assistant';
      let text = '';
      if (typeof m.text === 'string' && m.text.trim()) {
        text = m.text.trim();
      } else if (Array.isArray(m.content)) {
        text = m.content
          .map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join('\n')
          .trim();
      }
      if (!text) continue;
      messages.push({
        role,
        content: text,
        timestamp: m.created_at || m.updated_at || null,
      });
    }
    return messages;
  }

  async function syncClaudeHistory(mode, maxChats) {
    reportProgress({ state: 'running', processed: 0, total: 0, synced: 0, skipped: 0, message: 'Claude oturumu kontrol ediliyor...' }, true);

    const orgResp = await fetch('/api/organizations', { credentials: 'include' });
    if (orgResp.status === 401 || orgResp.status === 403) {
      throw new Error('Claude oturumu kapalı veya doğrulama gerekiyor — sekmede giriş yapın');
    }
    if (!orgResp.ok) {
      throw new Error(`Claude organizasyonu alınamadı (HTTP ${orgResp.status})`);
    }
    const orgs = await orgResp.json();
    if (!Array.isArray(orgs) || orgs.length === 0) {
      throw new Error('Claude hesabı bulunamadı');
    }
    const org = orgs.find((o) => Array.isArray(o.capabilities) && o.capabilities.includes('chat')) || orgs[0];
    const orgId = org.uuid;

    try {
      const acctResp = await fetch('/api/auth/current_account', { credentials: 'include' });
      if (acctResp.ok) {
        const acct = await acctResp.json();
        const email = extractEmailFromString(acct?.account?.email_address || acct?.email_address || acct?.email || '');
        if (email) detectedAccountEmail = email;
      }
    } catch {
      // optional metadata
    }

    const listResp = await fetch(`/api/organizations/${encodeURIComponent(orgId)}/chat_conversations`, {
      credentials: 'include',
    });
    if (listResp.status === 429) {
      throw new Error('Claude hız sınırı — daha sonra otomatik devam edilecek');
    }
    if (!listResp.ok) {
      throw new Error(`Claude sohbet listesi alınamadı (HTTP ${listResp.status})`);
    }
    const convList = await listResp.json();
    if (!Array.isArray(convList)) {
      throw new Error('Claude sohbet listesi formatı tanınamadı');
    }

    const sorted = [...convList].sort((a, b) => (Date.parse(b.updated_at || '') || 0) - (Date.parse(a.updated_at || '') || 0));
    const known = await fetchKnownIds();
    const toFetch = [];

    for (const item of sorted) {
      if (toFetch.length >= maxChats) break;
      const extId = `claude:${item.uuid}`;
      const existing = known[extId];
      const remoteMs = Date.parse(item.updated_at || '') || 0;
      const localMs = existing ? (Date.parse(existing.updatedAt || '') || 0) : 0;
      if (existing && remoteMs > 0 && remoteMs <= localMs + 2000) {
        if (mode === 'incremental' && toFetch.length === 0) continue;
        continue;
      }
      toFetch.push(item);
    }

    const total = toFetch.length;
    if (total === 0) {
      reportProgress({
        state: 'done',
        processed: 0,
        total: 0,
        synced: 0,
        skipped: 0,
        message: 'Claude güncel (yeni sohbet yok)',
      }, true);
      return { ok: true, synced: 0, skipped: 0, total: 0 };
    }

    let processed = 0;
    let synced = 0;
    let skipped = 0;
    let batch = [];

    for (const item of toFetch) {
      if (historyStopRequested) break;
      processed += 1;
      reportProgress({
        state: 'running',
        processed,
        total,
        synced,
        skipped,
        message: `Claude çekiliyor: ${processed}/${total}`,
      });

      const detailUrl = `/api/organizations/${encodeURIComponent(orgId)}/chat_conversations/${encodeURIComponent(item.uuid)}?tree=True&rendering_mode=messages&render_all_tools=true`;
      let convResp = await fetch(detailUrl, { credentials: 'include' });
      if (convResp.status === 400 || convResp.status === 404) {
        convResp = await fetch(`/api/organizations/${encodeURIComponent(orgId)}/chat_conversations/${encodeURIComponent(item.uuid)}`, {
          credentials: 'include',
        });
      }
      if (convResp.status === 429) {
        if (batch.length) {
          const fl = await flushBatchToBrain(batch);
          synced += fl.ingestedCount || 0;
          skipped += fl.skippedCount || 0;
        }
        throw new Error(`Claude hız sınırı (${synced} sohbet kaydedildi) — sonraki periyotta devam edilecek`);
      }
      if (!convResp.ok) {
        skipped += 1;
        await sleep(550);
        continue;
      }

      const convData = await convResp.json();
      const messages = extractClaudeMessagesFromPayload(convData);
      if (messages.length === 0) {
        skipped += 1;
        await sleep(450);
        continue;
      }

      batch.push({
        source: 'claude',
        externalId: `claude:${item.uuid}`,
        title: convData.name || item.name || 'Claude Sohbeti',
        createdAt: convData.created_at || item.created_at || null,
        updatedAt: convData.updated_at || item.updated_at || null,
        accountEmail: detectedAccountEmail,
        messages,
      });

      if (batch.length >= 10) {
        const fl = await flushBatchToBrain(batch);
        synced += fl.ingestedCount || 0;
        skipped += fl.skippedCount || 0;
        batch = [];
      }

      await sleep(550);
    }

    if (batch.length > 0) {
      const fl = await flushBatchToBrain(batch);
      synced += fl.ingestedCount || 0;
      skipped += fl.skippedCount || 0;
    }

    const doneMsg = historyStopRequested
      ? `Claude durduruldu (${synced} sohbet kaydedildi)`
      : `Claude tamamlandı (+${synced} sohbet)`;
    reportProgress({
      state: historyStopRequested ? 'stopped' : 'done',
      processed,
      total,
      synced,
      skipped,
      message: doneMsg,
    }, true);

    return { ok: true, synced, skipped, total };
  }

  function collectGeminiSidebarLinks() {
    const seen = new Map();
    const anchors = document.querySelectorAll('a[href*="/app/"]');
    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/\/app\/([a-zA-Z0-9_-]{6,})/);
      if (!m) continue;
      const chatId = m[1];
      if (seen.has(chatId)) continue;
      const title = (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      seen.set(chatId, { chatId, externalId: `gemini:${chatId}`, title, element: a });
    }
    return Array.from(seen.values());
  }

  async function expandGeminiSidebarList(maxScrollSteps = 40) {
    // Open collapsed Gemini sidebar menu automatically if no chat links are visible
    if (document.querySelectorAll('a[href*="/app/"]').length === 0) {
      const menuBtn = document.querySelector(
        'button[data-test-id="side-nav-menu-button"], button[aria-label*="Ana menü" i], button[aria-label*="Main menu" i], button[aria-label*="Menü" i]'
      );
      if (menuBtn) {
        menuBtn.click();
        await sleep(800);
      }
    }

    const scrollContainer =
      document.querySelector('conversations-list') ||
      document.querySelector('[data-test-id="all-conversations"]') ||
      document.querySelector('side-navigation-content') ||
      document.querySelector('nav');

    let prevCount = 0;
    let stagnantSteps = 0;
    for (let i = 0; i < maxScrollSteps; i++) {
      if (historyStopRequested) break;
      // Click "Show more / Daha fazla göster" buttons inside Gemini sidebar if present
      const moreBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => {
        const txt = (b.innerText || b.getAttribute('aria-label') || '').toLowerCase();
        return txt.includes('daha fazla') || txt.includes('show more') || txt.includes('tümünü gör');
      });
      for (const btn of moreBtns) {
        if (btn.closest('nav, side-navigation-content, conversations-list, mat-sidenav')) {
          try { btn.click(); } catch { /* ignore */ }
        }
      }

      if (scrollContainer) {
        scrollContainer.scrollTop = scrollContainer.scrollHeight;
      }
      await sleep(600);

      const curCount = document.querySelectorAll('a[href*="/app/"]').length;
      if (curCount === prevCount) {
        stagnantSteps += 1;
        if (stagnantSteps >= 3) break;
      } else {
        stagnantSteps = 0;
        prevCount = curCount;
      }
    }
  }

  async function waitForGeminiChatReady(expectedChatId, timeoutMs = 9000) {
    const started = Date.now();
    let stableCount = 0;
    let lastMsgCount = -1;

    while (Date.now() - started < timeoutMs) {
      if (historyStopRequested) return [];
      const inTarget = window.location.pathname.includes(expectedChatId);
      const msgs = extractMessagesFromDom();
      if (inTarget && msgs.length > 0) {
        if (msgs.length === lastMsgCount) {
          stableCount += 1;
          if (stableCount === 2) {
            // Scroll chat container to top once so lazy-loaded earlier Gemini turns also mount
            const chatScroller = document.querySelector('infinite-scroller, .chat-history-scroll-container, main');
            if (chatScroller && chatScroller.scrollTop > 0) {
              chatScroller.scrollTop = 0;
              await sleep(750);
              const reloaded = extractMessagesFromDom();
              if (reloaded.length > msgs.length) {
                lastMsgCount = reloaded.length;
                stableCount = 0;
                continue;
              }
            }
            return extractMessagesFromDom();
          }
        } else {
          stableCount = 0;
          lastMsgCount = msgs.length;
        }
      }
      await sleep(450);
    }
    return extractMessagesFromDom();
  }

  async function syncGeminiHistory(mode, maxChats) {
    detectAccountEmailFromDom();

    // Always capture the currently open Gemini chat first without disrupting navigation
    const activeRes = await syncConversationNow(false);
    let synced = activeRes.ok && !activeRes.skipped ? 1 : 0;

    if (mode !== 'full') {
      reportProgress({
        state: 'done',
        processed: 1,
        total: 1,
        synced,
        skipped: synced ? 0 : 1,
        message: synced ? 'Gemini aktif sohbet kaydedildi' : 'Gemini güncel',
      }, true);
      return { ok: true, synced, skipped: synced ? 0 : 1, total: 1 };
    }

    reportProgress({
      state: 'running',
      processed: 0,
      total: 0,
      synced,
      skipped: 0,
      message: 'Gemini geçmiş listesi taranıyor...',
    }, true);

    await expandGeminiSidebarList(40);
    const links = collectGeminiSidebarLinks().slice(0, maxChats);
    const known = await fetchKnownIds();
    const pending = links.filter((item) => !known[item.externalId]);
    const total = pending.length;

    if (total === 0) {
      reportProgress({
        state: 'done',
        processed: 0,
        total: 0,
        synced,
        skipped: links.length,
        message: links.length > 0
          ? `Gemini geçmişi güncel (${links.length} sohbet zaten kayıtlı)`
          : 'Gemini kenar çubuğu kapalı — sol menüyü açıp tekrar deneyin',
      }, true);
      return { ok: true, synced, skipped: links.length, total: 0 };
    }

    let processed = 0;
    let skipped = 0;

    for (const item of pending) {
      if (historyStopRequested) break;
      processed += 1;
      reportProgress({
        state: 'running',
        processed,
        total,
        synced,
        skipped,
        message: `Gemini çekiliyor: ${processed}/${total}`,
      });

      // Re-query link in case Angular re-rendered sidebar
      const liveLink = document.querySelector(`a[href*="/app/${item.chatId}"]`) || item.element;
      if (!liveLink || !document.contains(liveLink)) {
        skipped += 1;
        continue;
      }

      liveLink.click();
      const msgs = await waitForGeminiChatReady(item.chatId, 9000);
      if (msgs.length === 0) {
        skipped += 1;
        await sleep(500);
        continue;
      }

      const saveRes = await syncConversationNow(false, {
        externalId: item.externalId,
        title: item.title || document.title || 'Gemini Sohbeti',
      });
      if (saveRes.ok && !saveRes.skipped) {
        synced += 1;
      } else {
        skipped += 1;
      }
      await sleep(700);
    }

    const doneMsg = historyStopRequested
      ? `Gemini durduruldu (${synced} sohbet kaydedildi)`
      : `Gemini tamamlandı (+${synced} sohbet)`;
    reportProgress({
      state: historyStopRequested ? 'stopped' : 'done',
      processed,
      total,
      synced,
      skipped,
      message: doneMsg,
    }, true);

    return { ok: true, synced, skipped, total };
  }

  async function startHistorySync(mode = 'full', maxChats = 200) {
    if (historyRunning) {
      return { ok: false, error: 'Bu platformda geçmiş çekimi zaten sürüyor' };
    }
    historyRunning = true;
    historyStopRequested = false;
    updateHistoryButtonState();

    try {
      if (SOURCE === 'chatgpt') return await syncChatGptHistory(mode, maxChats);
      if (SOURCE === 'claude') return await syncClaudeHistory(mode, maxChats);
      if (SOURCE === 'gemini') return await syncGeminiHistory(mode, maxChats);
      return { ok: false, error: 'Desteklenmeyen platform' };
    } catch (err) {
      const msg = err && err.message ? err.message : 'Geçmiş çekimi başarısız';
      reportProgress({ state: 'error', message: msg }, true);
      showToast(msg);
      return { ok: false, error: msg };
    } finally {
      historyRunning = false;
      historyStopRequested = false;
      updateHistoryButtonState();
    }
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
          showToast(`OmniBase güncellendi (+${res.data.factsProcessed})`);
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
    if (!historyRunning) {
      updateStatusLine(online
        ? `Bağlı · ${health.data?.stats?.conversationsCount || 0} sohbet · ${health.data?.stats?.activeFactsCount || 0} hafıza`
        : 'Sunucu kapalı (OmniBase uygulamasını aç)');
    }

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
    pillLabel.textContent = 'OmniBase';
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
    titleText.textContent = `OmniBase (${SOURCE.toUpperCase()})`;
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
    saveBtn.textContent = 'Bu Sohbeti Kaydet';

    historyBtnEl = document.createElement('button');
    historyBtnEl.className = 'cv-btn cv-btn-secondary';
    historyBtnEl.id = 'cv-history-btn';
    historyBtnEl.type = 'button';
    historyBtnEl.textContent = 'Tüm Geçmişi Çek';

    const toggleRow = document.createElement('label');
    toggleRow.className = 'cv-toggle-row';
    const toggleSpan = document.createElement('span');
    toggleSpan.textContent = 'Otomatik Sohbet Senkronu';
    const autoSyncChk = document.createElement('input');
    autoSyncChk.type = 'checkbox';
    autoSyncChk.id = 'cv-autosync-chk';
    toggleRow.append(toggleSpan, autoSyncChk);

    const enrichRow = document.createElement('label');
    enrichRow.className = 'cv-toggle-row';
    const enrichSpan = document.createElement('span');
    enrichSpan.textContent = 'Prompta Otomatik Hafıza Ekle';
    const autoEnrichChk = document.createElement('input');
    autoEnrichChk.type = 'checkbox';
    autoEnrichChk.id = 'cv-autoenrich-chk';
    enrichRow.append(enrichSpan, autoEnrichChk);

    statusEl = document.createElement('div');
    statusEl.className = 'cv-status-line';
    statusEl.id = 'cv-status-line';
    statusEl.textContent = 'Bağlanıyor...';

    panel.append(header, field, injectBtn, saveBtn, historyBtnEl, toggleRow, enrichRow, statusEl);
    root.append(panel, pill);
    document.body.appendChild(root);

    chrome.storage.local.get(['omnibase_sync_settings', 'cv_autosync', 'cv_project'], (cfg) => {
      const settings = (cfg && cfg.omnibase_sync_settings) || {};
      autoSyncEnabled = settings.autoSync !== undefined
        ? Boolean(settings.autoSync)
        : (cfg && cfg.cv_autosync !== undefined ? Boolean(cfg.cv_autosync) : true);
      autoEnrichEnabled = settings.autoEnrichPrompt !== undefined
        ? Boolean(settings.autoEnrichPrompt)
        : true;
      captureUploadsEnabled = settings.captureUploads !== false;
      selectedProject = (cfg && cfg.cv_project) || 'all';
      autoSyncChk.checked = autoSyncEnabled;
      autoEnrichChk.checked = autoEnrichEnabled;
      projectSelectEl.value = selectedProject;
      refreshConnectionAndProjects();
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.omnibase_sync_settings) return;
      const next = changes.omnibase_sync_settings.newValue || {};
      if (next.autoSync !== undefined) {
        autoSyncEnabled = Boolean(next.autoSync);
        autoSyncChk.checked = autoSyncEnabled;
      }
      if (next.autoEnrichPrompt !== undefined) {
        autoEnrichEnabled = Boolean(next.autoEnrichPrompt);
        autoEnrichChk.checked = autoEnrichEnabled;
      }
      if (next.captureUploads !== undefined) {
        captureUploadsEnabled = Boolean(next.captureUploads);
      }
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
      sendBg({ type: 'SET_SYNC_SETTINGS', patch: { autoSync: autoSyncEnabled } }).catch(() => {});
      if (autoSyncEnabled) syncConversationNow(false);
    });

    autoEnrichChk.addEventListener('change', (e) => {
      autoEnrichEnabled = Boolean(e.target.checked);
      sendBg({ type: 'SET_SYNC_SETTINGS', patch: { autoEnrichPrompt: autoEnrichEnabled } }).catch(() => {});
      showToast(autoEnrichEnabled ? 'Prompta otomatik hafıza ekleme açıldı' : 'Prompta otomatik hafıza ekleme kapatıldı');
    });

    injectBtn.addEventListener('click', injectContextPack);
    saveBtn.addEventListener('click', () => syncConversationNow(true));
    historyBtnEl.addEventListener('click', () => {
      if (historyRunning) {
        historyStopRequested = true;
        updateStatusLine('Durduruluyor...');
      } else {
        startHistorySync('full', 2000);
      }
    });
  }

  function startObserver() {
    if (!document.body) return;
    const obs = new MutationObserver(() => {
      if (!document.getElementById('cv-brain-widget')) {
        buildWidget();
      }
      if (historyRunning) return;

      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        lastSyncedSignature = '';
      }

      if (observerTimer) clearTimeout(observerTimer);
      observerTimer = setTimeout(async () => {
        if (historyRunning) return;
        await scanForBrainUpdates();
        if (autoSyncEnabled) {
          await syncConversationNow(false);
        }
      }, 2500);
    });
    obs.observe(document.body, { childList: true, subtree: true });

    // Catch SPA URL navigation even when DOM mutation settles quickly
    setInterval(() => {
      if (historyRunning) return;
      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        lastSyncedSignature = '';
        if (autoSyncEnabled) {
          setTimeout(() => {
            if (!historyRunning) syncConversationNow(false);
          }, 2200);
        }
      }
    }, 2000);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'ACTION_PING') {
      sendResponse({ ok: true, source: SOURCE, historyRunning, accountEmail: detectAccountEmailFromDom() });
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
    if (msg.type === 'ACTION_SYNC_HISTORY') {
      startHistorySync(msg.mode || 'incremental', msg.maxChats || 200).then(sendResponse);
      return true;
    }
    if (msg.type === 'ACTION_STOP_HISTORY') {
      historyStopRequested = true;
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  attachUploadCapture();
  if (document.body) {
    buildWidget();
    startObserver();
    attachAutoPromptEnricher();
  } else {
    window.addEventListener('DOMContentLoaded', () => {
      buildWidget();
      startObserver();
      attachAutoPromptEnricher();
    });
  }
})();
