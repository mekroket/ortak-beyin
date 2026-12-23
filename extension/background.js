'use strict';

const BRAIN_BASES = ['http://127.0.0.1:3847', 'http://localhost:3847'];
const QUEUE_KEY = 'cortexvault_pending_queue';
const SETTINGS_KEY = 'omnibase_sync_settings';
const PROGRESS_KEY = 'omnibase_sync_progress';
const ALARM_NAME = 'omnibase-periodic-sync';

const DEFAULT_SETTINGS = {
  autoSync: true,
  autoEnrichPrompt: true,
  captureUploads: true,
  periodicEnabled: true,
  intervalMinutes: 15,
  autoPullCloud: true,
  lastAlarmRunAt: null,
};

const PLATFORM_SPECS = {
  chatgpt: {
    label: 'ChatGPT',
    homeUrl: 'https://chatgpt.com/',
    patterns: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
  },
  claude: {
    label: 'Claude',
    homeUrl: 'https://claude.ai/chats',
    patterns: ['https://claude.ai/*'],
  },
  gemini: {
    label: 'Gemini',
    homeUrl: 'https://gemini.google.com/app',
    patterns: ['https://gemini.google.com/*'],
  },
};

const AI_URL_PATTERNS = [
  ...PLATFORM_SPECS.chatgpt.patterns,
  ...PLATFORM_SPECS.claude.patterns,
  ...PLATFORM_SPECS.gemini.patterns,
];

async function getSettings() {
  const res = await chrome.storage.local.get([SETTINGS_KEY, 'cv_autosync']);
  const stored = (res && res[SETTINGS_KEY]) || {};
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  if (stored.autoSync === undefined && res && res.cv_autosync !== undefined) {
    merged.autoSync = Boolean(res.cv_autosync);
  }
  return merged;
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = {
    ...current,
    ...patch,
    intervalMinutes: Math.max(5, Math.min(180, Number(patch.intervalMinutes ?? current.intervalMinutes) || 15)),
  };
  await chrome.storage.local.set({
    [SETTINGS_KEY]: next,
    cv_autosync: Boolean(next.autoSync),
  });
  await configureAlarm(next);
  return next;
}

async function configureAlarm(settingsInput) {
  const settings = settingsInput || (await getSettings());
  try {
    await chrome.alarms.clear(ALARM_NAME);
    if (settings.periodicEnabled) {
      chrome.alarms.create(ALARM_NAME, {
        delayInMinutes: Math.min(2, settings.intervalMinutes),
        periodInMinutes: settings.intervalMinutes,
      });
    }
  } catch {
    // ignore alarm scheduling errors
  }
}

async function getProgressMap() {
  const res = await chrome.storage.local.get(PROGRESS_KEY);
  return (res && res[PROGRESS_KEY]) || {};
}

async function updateProgress(platform, patch) {
  if (!platform) return;
  const map = await getProgressMap();
  map[platform] = {
    ...(map[platform] || {}),
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  await chrome.storage.local.set({ [PROGRESS_KEY]: map });
  return map[platform];
}

async function getQueue() {
  const res = await chrome.storage.local.get(QUEUE_KEY);
  return Array.isArray(res[QUEUE_KEY]) ? res[QUEUE_KEY] : [];
}

async function setQueue(items) {
  await chrome.storage.local.set({ [QUEUE_KEY]: items.slice(-500) });
}

async function enqueueOffline(item) {
  const queue = await getQueue();
  const extId = item && item.body && item.body.externalId ? String(item.body.externalId) : '';
  if (extId && item.path === '/api/ingest/chat') {
    const idx = queue.findIndex((q) => q.path === '/api/ingest/chat' && q.body && q.body.externalId === extId);
    if (idx >= 0) {
      queue[idx] = item;
      await setQueue(queue);
      return;
    }
  }
  queue.push(item);
  await setQueue(queue);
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

let flushInProgress = null;

/** Sends queued items to the app. Calls that overlap share one run, so nothing is sent twice. */
function flushPendingQueue() {
  if (!flushInProgress) {
    flushInProgress = flushQueueOnce().finally(() => { flushInProgress = null; });
  }
  return flushInProgress;
}

async function flushQueueOnce() {
  const queue = await getQueue();
  if (queue.length === 0) return { flushed: 0, remaining: 0 };

  const done = new Set(); // queue entries that are finished, by their JSON text
  let flushed = 0;

  for (const item of queue) {
    try {
      const resp = await fetchBrain(item.path, {
        method: item.method || 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: item.body ? JSON.stringify(item.body) : undefined,
      });
      if (resp.ok) {
        flushed++;
        done.add(JSON.stringify(item));
      } else if ([400, 413, 422].includes(resp.status)) {
        done.add(JSON.stringify(item)); // the app will never accept this one
      }
    } catch {
      break; // the app is closed: keep this item and everything after it
    }
  }

  // Read the queue again: chats may have been added while the requests were running
  const remaining = (await getQueue()).filter((item) => !done.has(JSON.stringify(item)));
  await setQueue(remaining);
  return { flushed, remaining: remaining.length };
}

// The only app routes the script inside ChatGPT, Claude and Gemini pages needs. If such a page is
// ever compromised, it still cannot read notes, delete anything or change settings through us.
const CONTENT_SCRIPT_ROUTES = new Set([
  'GET /api/health',
  'GET /api/projects',
  'GET /api/context-pack',
  'GET /api/sync/known-ids',
  'POST /api/ingest/chat',
  'POST /api/ingest/batch',
  'POST /api/ingest/document',
  'POST /api/memory/match-prompt',
  'POST /api/memory/auto-update',
]);

function isAllowedApiCall(msg, sender) {
  const fromExtensionPage = Boolean(sender && sender.url && sender.url.startsWith(chrome.runtime.getURL('')));
  if (fromExtensionPage) return true;
  try {
    const url = new URL(String(msg.path || '/api/health'), BRAIN_BASES[0]);
    return url.origin === BRAIN_BASES[0]
      && CONTENT_SCRIPT_ROUTES.has(`${String(msg.method || 'GET').toUpperCase()} ${url.pathname}`);
  } catch {
    return false;
  }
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
    // Attached documents are not queued: a few MB of file would not fit the extension's storage
    if (
      (method === 'POST' || method === 'PATCH') &&
      path !== '/api/ingest/document' &&
      (path.startsWith('/api/ingest') || path === '/api/memory/auto-update' || path.startsWith('/api/facts'))
    ) {
      await enqueueOffline({ method, path, body: msg.body, queuedAt: new Date().toISOString() });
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
    await chrome.scripting.executeScript({ target: { tabId }, files: ['upload-hook.js'], world: 'MAIN' });
  } catch {
    // ignore: older Chrome or restricted page; drag & drop and page inputs still work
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

function sendTabMessage(tabId, payload) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, payload, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false, error: 'Sekmeden yanıt alınamadı' });
      }
    });
  });
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(ok);
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        setTimeout(() => finish(true), 1200);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (t) => {
      if (!chrome.runtime.lastError && t && t.status === 'complete') {
        setTimeout(() => finish(true), 1000);
      }
    });
  });
}

async function findOrOpenPlatformTab(platform, openIfMissing = false) {
  const spec = PLATFORM_SPECS[platform];
  if (!spec) return null;
  const tabs = await chrome.tabs.query({ url: spec.patterns });
  if (tabs.length > 0) {
    const preferred = tabs.find((t) => t.active) || tabs[0];
    return preferred;
  }
  if (!openIfMissing) return null;
  const created = await chrome.tabs.create({ url: spec.homeUrl, active: false });
  if (created && created.id) {
    await waitForTabComplete(created.id, 22000);
  }
  return created;
}

async function triggerPlatformHistorySync(platform, { mode = 'incremental', openIfMissing = false, maxChats = 200 } = {}) {
  const spec = PLATFORM_SPECS[platform];
  if (!spec) return { ok: false, error: 'Bilinmeyen platform' };

  const tab = await findOrOpenPlatformTab(platform, openIfMissing);
  if (!tab || !tab.id) {
    await updateProgress(platform, {
      state: 'waiting_tab',
      message: `${spec.label} sekmesi açık değil`,
    });
    return { ok: false, skipped: true, reason: 'tab_not_open', platform };
  }

  await injectIntoTab(tab.id);
  await updateProgress(platform, {
    state: 'running',
    mode,
    tabId: tab.id,
    message: mode === 'full' ? `${spec.label} tam geçmişi taranıyor...` : `${spec.label} güncellemeleri kontrol ediliyor...`,
  });

  const resp = await sendTabMessage(tab.id, {
    type: 'ACTION_SYNC_HISTORY',
    mode,
    maxChats,
  });

  if (!resp || !resp.ok) {
    await updateProgress(platform, {
      state: 'error',
      message: (resp && resp.error) || `${spec.label} senkron başlatılamadı`,
    });
  }
  return { ...(resp || { ok: false }), platform, tabId: tab.id };
}

async function stopPlatformHistorySync(platform = 'all') {
  const targets = platform === 'all' ? ['chatgpt', 'claude', 'gemini'] : [platform];
  for (const p of targets) {
    const spec = PLATFORM_SPECS[p];
    if (!spec) continue;
    const tabs = await chrome.tabs.query({ url: spec.patterns });
    for (const tab of tabs) {
      if (tab.id) {
        sendTabMessage(tab.id, { type: 'ACTION_STOP_HISTORY' }).catch(() => {});
      }
    }
    await updateProgress(p, { state: 'stopped', message: 'Kullanıcı tarafından durduruldu' });
  }
  return { ok: true };
}

async function syncCloudAccountIfConfigured() {
  const statusRes = await callBrainApi({ path: '/api/cloud-sync/status', method: 'GET' });
  if (!statusRes.ok || !statusRes.data) return { ok: false, configured: false };
  if (!statusRes.data.configured) {
    return { ok: true, configured: false };
  }
  const syncRes = await callBrainApi({ path: '/api/cloud-sync/sync', method: 'POST', body: {} });
  return {
    ok: Boolean(syncRes.ok),
    configured: true,
    accountEmail: statusRes.data.accountEmail || null,
    data: syncRes.data || null,
    error: syncRes.error || null,
  };
}

async function pairOrPullGoogleAccount() {
  const statusRes = await callBrainApi({ path: '/api/cloud-sync/status', method: 'GET' });
  if (!statusRes.ok) {
    return { ok: false, error: statusRes.error || 'Yerel OmniBase sunucusu kapalı (127.0.0.1:3847)' };
  }

  if (statusRes.data && statusRes.data.configured) {
    const pullRes = await callBrainApi({ path: '/api/cloud-sync/sync', method: 'POST', body: {} });
    return {
      ok: Boolean(pullRes.ok),
      paired: true,
      accountEmail: statusRes.data.accountEmail || null,
      accountName: statusRes.data.accountName || null,
      pulled: pullRes.data && pullRes.data.pulled ? pullRes.data.pulled : null,
      error: pullRes.error || null,
    };
  }

  const pairRes = await callBrainApi({
    path: '/api/cloud-sync/pair-start',
    method: 'POST',
    body: { cloudUrl: 'https://omnibase.com.tr/api.php' },
  });
  if (!pairRes.ok || !pairRes.data || !pairRes.data.pairUrl) {
    return { ok: false, error: pairRes.error || 'Google eşleştirme başlatılamadı' };
  }

  await chrome.tabs.create({ url: pairRes.data.pairUrl, active: true });
  return {
    ok: true,
    paired: false,
    startedPairing: true,
    pairUrl: pairRes.data.pairUrl,
  };
}

async function runScheduledSync(trigger = 'alarm') {
  const settings = await getSettings();
  await flushPendingQueue().catch(() => {});

  const health = await callBrainApi({ path: '/api/health', method: 'GET' });
  if (!health.ok) {
    return { ok: false, offline: true, error: 'Yerel sunucu kapalı' };
  }

  let cloudResult = null;
  if (settings.autoPullCloud) {
    cloudResult = await syncCloudAccountIfConfigured().catch(() => null);
  }

  const results = {};
  for (const platform of ['chatgpt', 'claude', 'gemini']) {
    results[platform] = await triggerPlatformHistorySync(platform, {
      mode: 'incremental',
      openIfMissing: false,
      maxChats: 60,
    });
  }

  await chrome.storage.local.set({
    [SETTINGS_KEY]: { ...settings, lastAlarmRunAt: new Date().toISOString() },
  });

  return { ok: true, trigger, cloud: cloudResult, platforms: results };
}

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await getSettings();
  await saveSettings(settings);
  await injectIntoAllOpenAiTabs();
});

chrome.runtime.onStartup.addListener(async () => {
  await configureAlarm();
  await injectIntoAllOpenAiTabs();
  setTimeout(() => {
    runScheduledSync('startup').catch(() => {});
  }, 5000);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === ALARM_NAME) {
    runScheduledSync('alarm').catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return false;

  if (message.type === 'BRAIN_API') {
    if (!isAllowedApiCall(message, sender)) {
      sendResponse({ ok: false, status: 403, error: 'Bu işleme sayfa içinden izin verilmiyor' });
      return false;
    }
    callBrainApi(message).then(sendResponse);
    return true;
  }

  if (message.type === 'ENSURE_INJECTED' && message.tabId) {
    injectIntoTab(message.tabId).then(sendResponse);
    return true;
  }

  if (message.type === 'GET_SYNC_SETTINGS') {
    getSettings().then((settings) => sendResponse({ ok: true, settings }));
    return true;
  }

  if (message.type === 'SET_SYNC_SETTINGS') {
    saveSettings(message.patch || {}).then((settings) => sendResponse({ ok: true, settings }));
    return true;
  }

  if (message.type === 'GET_SYNC_STATE') {
    (async () => {
      const [settings, progress, queue, sourcesRes] = await Promise.all([
        getSettings(),
        getProgressMap(),
        getQueue(),
        callBrainApi({ path: '/api/sync/sources', method: 'GET' }),
      ]);
      sendResponse({
        ok: true,
        settings,
        progress,
        queueLength: queue.length,
        serverOnline: Boolean(sourcesRes.ok),
        account: sourcesRes.ok && sourcesRes.data ? sourcesRes.data.account : null,
        sources: sourcesRes.ok && sourcesRes.data ? sourcesRes.data.sources : [],
      });
    })();
    return true;
  }

  if (message.type === 'SYNC_PROGRESS' && message.platform) {
    (async () => {
      const entry = await updateProgress(message.platform, message.progress || {});
      if (message.reportToServer) {
        callBrainApi({
          path: '/api/sync/sources/report',
          method: 'POST',
          body: {
            source: message.platform,
            accountEmail: entry.accountEmail || '',
            status: entry.state || 'idle',
            lastBatchCount: entry.synced || 0,
            lastError: entry.state === 'error' ? (entry.message || '') : '',
            markSynced: entry.state === 'done',
          },
        }).catch(() => {});
      }
      sendResponse({ ok: true, entry });
    })();
    return true;
  }

  if (message.type === 'START_HISTORY_SYNC') {
    (async () => {
      const platform = message.platform || 'all';
      const mode = message.mode || 'full';
      const openIfMissing = Boolean(message.openIfMissing);
      const maxChats = Number(message.maxChats) || (mode === 'full' ? 2000 : 100);
      const targets = platform === 'all' ? ['chatgpt', 'claude', 'gemini'] : [platform];
      const results = {};
      for (const p of targets) {
        results[p] = await triggerPlatformHistorySync(p, { mode, openIfMissing, maxChats });
      }
      sendResponse({ ok: true, results });
    })();
    return true;
  }

  if (message.type === 'STOP_HISTORY_SYNC') {
    stopPlatformHistorySync(message.platform || 'all').then(sendResponse);
    return true;
  }

  if (message.type === 'RUN_SCHEDULED_SYNC') {
    runScheduledSync('manual').then(sendResponse);
    return true;
  }

  if (message.type === 'PAIR_AND_PULL_GOOGLE') {
    pairOrPullGoogleAccount().then(sendResponse);
    return true;
  }

  if (message.type === 'CLIP_ACTIVE_TAB') {
    clipTabToOmniBase(message.tabId).then(sendResponse);
    return true;
  }

  return false;
});

function extractClippedPageContent() {
  const pickRoot = () => (
    document.querySelector('article') ||
    document.querySelector('main') ||
    document.querySelector('[role="main"]') ||
    document.body
  );
  const root = pickRoot();
  const title = (document.querySelector('meta[property="og:title"]')?.content || document.title || location.hostname).trim();
  const siteName = (document.querySelector('meta[property="og:site_name"]')?.content || location.hostname.replace(/^www\./i, '')).trim();
  const desc = (document.querySelector('meta[name="description"]')?.content || document.querySelector('meta[property="og:description"]')?.content || '').trim();
  const selected = String(window.getSelection ? window.getSelection().toString() : '').trim();

  let bodyText = selected;
  if (!bodyText && root) {
    const clone = root.cloneNode(true);
    clone.querySelectorAll('script, style, noscript, svg, nav, footer, aside, iframe').forEach((n) => n.remove());
    bodyText = String(clone.innerText || clone.textContent || '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 50000);
  }
  const markdown = desc && !bodyText.startsWith(desc) ? `_${desc}_\n\n${bodyText}` : bodyText;
  return {
    url: location.href,
    title,
    siteName,
    text: bodyText,
    markdown,
  };
}

async function clipTabToOmniBase(tabIdInput) {
  try {
    let tab = null;
    if (tabIdInput) {
      tab = await chrome.tabs.get(tabIdInput);
    } else {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      tab = active || null;
    }
    if (!tab || !tab.id || !/^https?:\/\//i.test(tab.url || '')) {
      return { ok: false, error: 'Yalnızca http/https web sayfaları kaydedilebilir.' };
    }
    const injected = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractClippedPageContent,
    });
    const payload = injected && injected[0] && injected[0].result;
    if (!payload || !payload.text) {
      return { ok: false, error: 'Sayfadan okunabilir metin alınamadı.' };
    }
    const apiRes = await callBrainApi({
      path: '/api/clip',
      method: 'POST',
      body: payload,
    });
    if (!apiRes.ok) {
      return { ok: false, error: apiRes.error || 'OmniBase yerel sunucusu kapalı.' };
    }
    return { ok: true, ...(apiRes.data || {}) };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

try {
  chrome.runtime.onInstalled.addListener(() => {
    try {
      chrome.contextMenus.removeAll(() => {
        chrome.contextMenus.create({
          id: 'omnibase-clip-page',
          title: "Sayfayı OmniBase'e Kaydet",
          contexts: ['page', 'selection'],
        });
      });
    } catch { /* ignore */ }
  });

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'omnibase-clip-page' && tab && tab.id) {
      clipTabToOmniBase(tab.id).catch(() => {});
    }
  });
} catch { /* ignore */ }
