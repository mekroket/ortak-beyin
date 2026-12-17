'use strict';

const BRAIN_BASES = ['http://127.0.0.1:3847', 'http://localhost:3847'];
const QUEUE_KEY = 'cortexvault_pending_queue';
const AI_URL_PATTERNS = [
  'https://chatgpt.com/*',
  'https://chat.openai.com/*',
  'https://claude.ai/*',
  'https://gemini.google.com/*',
];

async function getQueue() {
  const res = await chrome.storage.local.get(QUEUE_KEY);
  return Array.isArray(res[QUEUE_KEY]) ? res[QUEUE_KEY] : [];
}

async function setQueue(items) {
  await chrome.storage.local.set({ [QUEUE_KEY]: items.slice(-50) });
}

async function fetchBrain(path, options) {
  let lastErr = null;
  for (const base of BRAIN_BASES) {
    try {
      const resp = await fetch(`${base}${path}`, options);
      return resp;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Yerel sunucuya ulaşılamadı');
}

async function flushPendingQueue() {
  const queue = await getQueue();
  if (queue.length === 0) return { flushed: 0, remaining: 0 };

  const remaining = [];
  let flushed = 0;

  for (const item of queue) {
    try {
      const resp = await fetchBrain(item.path, {
        method: item.method || 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: item.body ? JSON.stringify(item.body) : undefined,
      });
      if (!resp.ok) {
        remaining.push(item);
      } else {
        flushed++;
      }
    } catch {
      remaining.push(item);
      break;
    }
  }

  await setQueue(remaining);
  return { flushed, remaining: remaining.length };
}

async function callBrainApi(msg) {
  const method = (msg.method || 'GET').toUpperCase();
  const path = msg.path || '/api/health';

  try {
    const resp = await fetchBrain(path, {
      method,
      headers: method !== 'GET' ? { 'Content-Type': 'application/json' } : undefined,
      body: method !== 'GET' && msg.body !== undefined ? JSON.stringify(msg.body) : undefined,
    });
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }

    if (resp.ok) {
      if (path !== '/api/health') {
        flushPendingQueue().catch(() => {});
      }
      return { ok: true, status: resp.status, data };
    }
    return { ok: false, status: resp.status, error: (data && data.error) || `HTTP ${resp.status}`, data };
  } catch (err) {
    if ((method === 'POST' || method === 'PATCH') && (path.startsWith('/api/ingest') || path.startsWith('/api/memory') || path.startsWith('/api/facts'))) {
      const queue = await getQueue();
      queue.push({ method, path, body: msg.body, queuedAt: new Date().toISOString() });
      await setQueue(queue);
      return { ok: false, offline: true, queued: true, error: 'Sunucu kapalı — kuyruğa alındı' };
    }
    return { ok: false, offline: true, error: err && err.message ? err.message : 'Sunucuya ulaşılamadı (127.0.0.1:3847)' };
  }
}

async function injectIntoTab(tabId) {
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
  } catch {
    // ignore if already inserted or restricted
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'Enjekte edilemedi' };
  }
}

async function injectIntoAllOpenAiTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: AI_URL_PATTERNS });
    for (const tab of tabs) {
      if (tab.id) await injectIntoTab(tab.id);
    }
  } catch {
    // ignore
  }
}

chrome.runtime.onInstalled.addListener(() => {
  injectIntoAllOpenAiTabs();
});

chrome.runtime.onStartup.addListener(() => {
  injectIntoAllOpenAiTabs();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return false;
  if (message.type === 'BRAIN_API') {
    callBrainApi(message).then(sendResponse);
    return true;
  }
  if (message.type === 'ENSURE_INJECTED' && message.tabId) {
    injectIntoTab(message.tabId).then(sendResponse);
    return true;
  }
  return false;
});
