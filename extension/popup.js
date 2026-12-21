'use strict';

let activeAiTab = null;
let pollTimer = null;

function setMsg(text, isErr = false) {
  const el = document.getElementById('msg');
  el.textContent = text;
  el.className = isErr ? 'err' : '';
}

function sendBg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false, error: 'Yanıt alınamadı' });
      }
    });
  });
}

function sendApi(path, method = 'GET', body = undefined) {
  return sendBg({ type: 'BRAIN_API', path, method, body });
}

function sendToTab(tabId, payload) {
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

function isSupportedAiUrl(url) {
  return /^https:\/\/(chatgpt\.com|chat\.openai\.com|claude\.ai|gemini\.google\.com)\//i.test(url || '');
}

function formatShortTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

async function detectActiveTab() {
  const hint = document.getElementById('active-tab-hint');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id && isSupportedAiUrl(tab.url)) {
    activeAiTab = tab;
    const site = tab.url.includes('gemini') ? 'Gemini' : tab.url.includes('claude') ? 'Claude' : 'ChatGPT';
    hint.textContent = `Bağlı sekme: ${site}`;
    await sendBg({ type: 'ENSURE_INJECTED', tabId: tab.id });
  } else {
    activeAiTab = null;
    hint.textContent = 'ChatGPT, Gemini veya Claude sekmesi açın.';
  }
}

async function loadStats() {
  const badge = document.getElementById('conn-badge');
  const res = await sendApi('/api/health', 'GET');
  if (res.ok && res.data && res.data.stats) {
    badge.textContent = 'Bağlı';
    badge.className = 'badge ok';
    document.getElementById('st-notes').textContent = res.data.stats.notesCount;
    document.getElementById('st-chats').textContent = res.data.stats.conversationsCount;
    document.getElementById('st-facts').textContent = res.data.stats.activeFactsCount;
  } else {
    badge.textContent = 'Kapalı';
    badge.className = 'badge err';
    setMsg(res.error || 'Yerel sunucu kapalı (127.0.0.1:3847)', true);
  }
}

async function loadSyncDashboard() {
  const res = await sendBg({ type: 'GET_SYNC_STATE' });
  if (!res || !res.ok) return;

  const settings = res.settings || {};
  document.getElementById('chk-periodic').checked = Boolean(settings.periodicEnabled);
  document.getElementById('chk-auto-enrich').checked = settings.autoEnrichPrompt !== false;
  document.getElementById('chk-capture-uploads').checked = settings.captureUploads !== false;
  document.getElementById('sel-interval').value = String(settings.intervalMinutes || 15);

  const qBadge = document.getElementById('queue-badge');
  qBadge.textContent = res.queueLength > 0 ? `Kuyruk: ${res.queueLength}` : '';

  const acct = res.account;
  const gTag = document.getElementById('google-status-tag');
  const gText = document.getElementById('google-account-text');
  const gBtn = document.getElementById('btn-google-sync');
  if (acct && acct.configured) {
    gTag.textContent = 'Bağlı';
    const who = acct.accountEmail
      ? (acct.accountName ? `${acct.accountName} (${acct.accountEmail})` : acct.accountEmail)
      : 'omnibase.com.tr';
    const lastPull = acct.lastPullAt ? ` · Son çekim: ${formatShortTime(acct.lastPullAt)}` : '';
    gText.textContent = `${who}${lastPull}`;
    gBtn.textContent = 'Google Hesabından Verileri Çek';
  } else {
    gTag.textContent = res.serverOnline ? 'Bağlı Değil' : 'Sunucu Kapalı';
    gText.textContent = 'Google ile omnibase.com.tr hesabını bağlayıp tüm verilerini çek.';
    gBtn.textContent = 'Google Hesabını Bağla & Verileri Çek';
  }

  const sourcesByKey = {};
  for (const s of res.sources || []) {
    sourcesByKey[s.source] = s;
  }
  const progress = res.progress || {};

  for (const key of ['chatgpt', 'claude', 'gemini']) {
    const srv = sourcesByKey[key] || { totalSynced: 0, accountEmail: '', lastSyncAt: null };
    const prog = progress[key] || {};
    document.getElementById(`cnt-${key}`).textContent = `${srv.totalSynced || 0} sohbet`;

    const metaEl = document.getElementById(`meta-${key}`);
    if (prog.state === 'running' && prog.message) {
      metaEl.textContent = prog.message;
    } else if (prog.state === 'error' && prog.message) {
      metaEl.textContent = prog.message;
    } else {
      const parts = [];
      const email = prog.accountEmail || srv.accountEmail || '';
      if (email) parts.push(email);
      if (srv.lastSyncAt) parts.push(`Son: ${formatShortTime(srv.lastSyncAt)}`);
      else if (prog.message) parts.push(prog.message);
      metaEl.textContent = parts.length ? parts.join(' · ') : 'Hazır (otomatik senkron açık)';
    }
  }
}

async function triggerSync(platform) {
  setMsg(platform === 'all' ? 'Tüm platformlarda geçmiş senkronu başlatılıyor...' : `${platform.toUpperCase()} geçmişi çekiliyor...`);
  const res = await sendBg({
    type: 'START_HISTORY_SYNC',
    platform,
    mode: 'full',
    openIfMissing: true,
    maxChats: 2000,
  });
  if (res && res.ok) {
    setMsg('Geçmiş taraması tamamlandı / sürüyor.');
  } else {
    setMsg((res && res.error) || 'Senkron başlatılamadı', true);
  }
  await Promise.all([loadStats(), loadSyncDashboard()]);
}

document.getElementById('btn-google-sync').addEventListener('click', async () => {
  const btn = document.getElementById('btn-google-sync');
  btn.disabled = true;
  setMsg('Google hesabı kontrol ediliyor...');
  try {
    const res = await sendBg({ type: 'PAIR_AND_PULL_GOOGLE' });
    if (!res || !res.ok) {
      setMsg((res && res.error) || 'Google eşleştirme başarısız', true);
    } else if (res.startedPairing) {
      setMsg('Google giriş sekmesi açıldı; giriş yapınca verilerin otomatik çekilecek.');
    } else {
      const p = res.pulled || {};
      setMsg(`Veriler çekildi: +${p.notes || 0} not, +${p.conversations || 0} sohbet, +${p.facts || 0} hafıza`);
    }
    await Promise.all([loadStats(), loadSyncDashboard()]);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('btn-sync-chatgpt').addEventListener('click', () => triggerSync('chatgpt'));
document.getElementById('btn-sync-claude').addEventListener('click', () => triggerSync('claude'));
document.getElementById('btn-sync-gemini').addEventListener('click', () => triggerSync('gemini'));
document.getElementById('btn-sync-all').addEventListener('click', () => triggerSync('all'));

document.getElementById('btn-sync-stop').addEventListener('click', async () => {
  await sendBg({ type: 'STOP_HISTORY_SYNC', platform: 'all' });
  setMsg('Geçmiş çekimi durduruldu.');
  loadSyncDashboard();
});

document.getElementById('chk-periodic').addEventListener('change', async (e) => {
  const periodicEnabled = Boolean(e.target.checked);
  await sendBg({ type: 'SET_SYNC_SETTINGS', patch: { periodicEnabled, autoSync: periodicEnabled } });
  setMsg(periodicEnabled ? 'Düzenli otomatik senkron açıldı.' : 'Otomatik periyodik senkron kapatıldı.');
});

document.getElementById('chk-auto-enrich').addEventListener('change', async (e) => {
  const autoEnrichPrompt = Boolean(e.target.checked);
  await sendBg({ type: 'SET_SYNC_SETTINGS', patch: { autoEnrichPrompt } });
  setMsg(autoEnrichPrompt ? 'Prompt sonuna otomatik hafıza ekleme açıldı.' : 'Prompt sonuna otomatik hafıza ekleme kapatıldı.');
});

document.getElementById('chk-capture-uploads').addEventListener('change', async (e) => {
  const captureUploads = Boolean(e.target.checked);
  await sendBg({ type: 'SET_SYNC_SETTINGS', patch: { captureUploads } });
  setMsg(captureUploads ? 'Sohbete eklenen belgeler notlara alınacak.' : 'Sohbete eklenen belgeler artık notlara alınmayacak.');
});

document.getElementById('sel-interval').addEventListener('change', async (e) => {
  const intervalMinutes = Number(e.target.value) || 15;
  await sendBg({ type: 'SET_SYNC_SETTINGS', patch: { intervalMinutes } });
  setMsg(`Senkron aralığı ${intervalMinutes} dakika olarak kaydedildi.`);
});

document.getElementById('btn-tab-inject').addEventListener('click', async () => {
  if (!activeAiTab) {
    setMsg('Önce bir ChatGPT, Gemini veya Claude sekmesine geçin.', true);
    return;
  }
  await sendBg({ type: 'ENSURE_INJECTED', tabId: activeAiTab.id });
  const res = await sendToTab(activeAiTab.id, { type: 'ACTION_INJECT_CONTEXT' });
  if (res.ok) setMsg(res.copied ? 'Hafıza panoya kopyalandı.' : 'Hafıza sohbete eklendi.');
  else setMsg(res.error || 'Eklenemedi', true);
});

document.getElementById('btn-tab-save').addEventListener('click', async () => {
  if (!activeAiTab) {
    setMsg('Önce bir ChatGPT, Gemini veya Claude sekmesine geçin.', true);
    return;
  }
  await sendBg({ type: 'ENSURE_INJECTED', tabId: activeAiTab.id });
  const res = await sendToTab(activeAiTab.id, { type: 'ACTION_SAVE_CHAT' });
  if (res.ok) {
    setMsg(`Kaydedildi (${res.project || 'genel'} · ${res.count || ''} mesaj)`);
    await Promise.all([loadStats(), loadSyncDashboard()]);
  } else {
    setMsg(res.error || 'Sohbet kaydedilemedi', true);
  }
});

document.getElementById('btn-clip-page').addEventListener('click', async () => {
  const btn = document.getElementById('btn-clip-page');
  btn.disabled = true;
  setMsg('Sayfa içeriği OmniBase kasasına kaydediliyor...');
  try {
    const res = await sendBg({ type: 'CLIP_ACTIVE_TAB' });
    if (res && res.ok) {
      setMsg(`Kaydedildi: ${res.title || res.path} (${res.project || 'genel'})`);
      await loadStats();
    } else {
      setMsg((res && res.error) || 'Sayfa kaydedilemedi', true);
    }
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('btn-copy-ctx').addEventListener('click', async () => {
  const res = await sendApi('/api/context-pack', 'GET');
  if (res.ok && res.data && res.data.text) {
    await navigator.clipboard.writeText(res.data.text);
    setMsg('Bağlam paketi panoya kopyalandı.');
  } else {
    setMsg(res.error || 'Bağlam paketi alınamadı', true);
  }
});

document.getElementById('save-fact').addEventListener('click', async () => {
  const category = document.getElementById('fact-cat').value;
  const value = document.getElementById('fact-val').value.trim();
  if (!value) return;
  const res = await sendApi('/api/facts', 'POST', { category, value, sourceAi: 'manual' });
  if (res.ok) {
    document.getElementById('fact-val').value = '';
    setMsg('Kalıcı hafızaya eklendi.');
    loadStats();
  } else {
    setMsg(res.error || 'Kaydedilemedi', true);
  }
});

document.getElementById('open-studio').addEventListener('click', () => {
  chrome.tabs.create({ url: 'http://127.0.0.1:3847' });
});

detectActiveTab();
loadStats();
loadSyncDashboard();
pollTimer = setInterval(() => {
  loadSyncDashboard();
}, 2000);
window.addEventListener('unload', () => {
  if (pollTimer) clearInterval(pollTimer);
});
