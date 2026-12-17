'use strict';

let activeAiTab = null;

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

async function detectActiveTab() {
  const hint = document.getElementById('active-tab-hint');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id && isSupportedAiUrl(tab.url)) {
    activeAiTab = tab;
    const site = tab.url.includes('gemini') ? 'Gemini' : tab.url.includes('claude') ? 'Claude' : 'ChatGPT';
    hint.textContent = `Bağlı sekme: ${site}`;
    // Ensure content script is mounted even if tab was open before extension install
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
    loadStats();
  } else {
    setMsg(res.error || 'Sohbet kaydedilemedi', true);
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
