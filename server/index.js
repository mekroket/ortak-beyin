'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { execFile, spawn } = require('node:child_process');

const { BrainEngine } = require('./brain');
const { parseBrainUpdateBlocks, parseExportPayload } = require('./intelligence');
const { slugify } = require('./markdown');
const { handleMcpJsonRpc } = require('./mcp-server');
const { loadEnvFile } = require('./env');
const {
  safeEqual,
  getAuthConfig,
  createSessionToken,
  isRequestAuthenticated,
  buildSessionCookieHeader,
  buildClearCookieHeader,
} = require('./auth');
const { MySqlSyncStore } = require('./mysql-store');
const { CloudSyncClient } = require('./cloud-sync');
const { AssistantChatService } = require('./assistant-chat');
const { AssistantAgent } = require('./assistant-agent');
const { AppUpdater } = require('./updater');
const { ReminderService, parseReminder, notifyDesktop } = require('./reminders');
const { getWeeklySummary } = require('./weekly');
const { buildCodexMcpToml } = require('./codex-setup');
const datasetsModule = require('./datasets');
const {
  listAllDatasets,
  queryDatasetRows,
  createCustomDataset,
  deleteCustomDataset,
  exportDataset,
  saveDatasetDownload,
  listDatasetDownloads,
  getDatasetDownloadFile,
  deleteDatasetDownload,
} = datasetsModule;
const { HuggingFaceService } = require('./huggingface');

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Sent with every response. Scripts may only come from the app itself, and no other site may frame it.
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
};

const AUTH_MAX_FAILURES = 10;
const AUTH_LOCK_MS = 15 * 60 * 1000;

function splitEnvList(value) {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function hostNameOf(hostHeader) {
  try {
    return new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Stops DNS rebinding: a web page whose domain is re-pointed at 127.0.0.1 looks "same-origin"
 * to the browser, but its Host header still carries that domain. Without a password only
 * localhost, IP addresses and explicitly configured names are answered.
 * @param {string|undefined} reqHost
 * @param {boolean} authEnabled
 */
function isHostAllowed(reqHost, authEnabled) {
  if (authEnabled) return true; // every data route needs a password or token anyway
  const name = hostNameOf(reqHost);
  if (!name) return false;
  if (name === 'localhost' || name.endsWith('.localhost') || net.isIP(name)) return true;
  if (splitEnvList(process.env.OMNIBASE_ALLOWED_HOSTS).some((h) => hostNameOf(h) === name)) return true;
  return splitEnvList(process.env.OMNIBASE_ALLOWED_ORIGINS).some((o) => {
    try { return new URL(o).hostname.toLowerCase() === name; } catch { return false; }
  });
}

/**
 * Checks if an Origin header is trusted (localhost, 127.0.0.1, browser extension,
 * same-host deployed domain, or OMNIBASE_ALLOWED_ORIGINS). The AI web apps are not on the
 * list: the browser extension talks to this server from its own background page.
 * @param {string|undefined} origin
 * @param {string|undefined} [reqHost]
 * @returns {boolean}
 */
function isOriginAllowed(origin, reqHost) {
  if (!origin) return true; // Same-origin, curl, CLI, or MCP
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return true;
  if (/^(chrome-extension|moz-extension|extension|ms-browser-extension):\/\/[a-z0-9_-]+$/i.test(origin)) return true;

  if (reqHost) {
    try {
      const parsed = new URL(origin);
      if (parsed.host.toLowerCase() === String(reqHost).toLowerCase()) return true;
    } catch {
      // ignore invalid origin
    }
  }

  return splitEnvList(process.env.OMNIBASE_ALLOWED_ORIGINS).includes(origin);
}

function setCorsHeaders(res, origin, reqHost) {
  if (origin && isOriginAllowed(origin, reqHost)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', 'http://127.0.0.1:3847');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function sendJson(res, statusCode, payload, origin, extraHeaders = null, reqHost = undefined) {
  setCorsHeaders(res, origin, reqHost);
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function readRequestBody(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        chunks.length = 0;
        reject(httpError(413, 'İstek boyutu sınırı aşıldı (64 MB)'));
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readRequestBody(req);
  if (buf.length === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw httpError(400, 'Geçersiz JSON gövdesi');
  }
  if (parsed === null || typeof parsed !== 'object') throw httpError(400, 'Geçersiz JSON gövdesi');
  return parsed;
}

function isLocalhostRequest(req) {
  const ip = String((req && req.socket && req.socket.remoteAddress) || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/** Someone sitting at this computer: a visitor coming through a local reverse proxy also connects from 127.0.0.1 */
function isThisComputer(req) {
  return isLocalhostRequest(req) && !req.headers['x-forwarded-for'] && !req.headers.forwarded
    && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(req.headers.host || ''));
}

/** The address failed sign-ins are counted against; behind a local reverse proxy, the one the proxy saw. */
function getClientAddress(req) {
  const forwarded = splitEnvList(req.headers['x-forwarded-for']);
  if ((isLocalhostRequest(req) || !req.socket.remoteAddress) && forwarded.length) return forwarded[forwarded.length - 1];
  return String(req.socket.remoteAddress || 'local');
}

/** Counts failed passwords/tokens per address and locks that address for a while after too many. */
function createAuthThrottle() {
  const failures = new Map(); // address -> { count, resetAt }
  const current = (key) => {
    const rec = failures.get(key);
    if (rec && rec.resetAt <= Date.now()) {
      failures.delete(key);
      return null;
    }
    return rec || null;
  };
  return {
    retryAfterSeconds(key) {
      const rec = current(key);
      return rec && rec.count >= AUTH_MAX_FAILURES ? Math.ceil((rec.resetAt - Date.now()) / 1000) : 0;
    },
    fail(key) {
      if (failures.size > 5000) failures.clear();
      const rec = current(key) || { count: 0, resetAt: 0 };
      rec.count += 1;
      rec.resetAt = Date.now() + AUTH_LOCK_MS;
      failures.set(key, rec);
    },
    clear(key) { failures.delete(key); },
  };
}

/**
 * Opens a native OS folder picker dialog (macOS Finder, Windows Explorer, or Linux Zenity)
 * and resolves with the chosen absolute filesystem path.
 * @returns {Promise<{ cancelled: boolean, path: string, name: string }>}
 */
function pickNativeFolder() {
  return new Promise((resolve, reject) => {
    const normalizePicked = (raw) => {
      let cleaned = String(raw || '').trim();
      if (!cleaned) return { cancelled: true, path: '', name: '' };
      if (cleaned.length > 1 && /[\\/]$/.test(cleaned) && !/^[A-Za-z]:\\$/.test(cleaned)) {
        cleaned = cleaned.replace(/[\\/]+$/, '');
      }
      return { cancelled: false, path: cleaned, name: path.basename(cleaned) };
    };

    if (process.platform === 'darwin') {
      const script = [
        'try',
        '  tell application "System Events" to activate',
        '  set chosenFolder to choose folder with prompt "Kod Projesi Klasörünü Seçin"',
        '  return POSIX path of chosenFolder',
        'on error number -128',
        '  return ""',
        'end try',
      ].join('\n');
      execFile('osascript', ['-e', script], { timeout: 120000 }, (err, stdout) => {
        if (err) {
          if (err.code === 1 || /(-128|cancelled|iptal)/i.test(String(err.message || ''))) {
            return resolve({ cancelled: true, path: '', name: '' });
          }
          return reject(new Error(`Klasör seçici açılamadı: ${err.message}`));
        }
        resolve(normalizePicked(stdout));
      });
      return;
    }

    if (process.platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
        '$d.Description = "Kod Projesi Klasörünü Seçin";',
        '$d.UseDescriptionForTitle = $true;',
        'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
      ].join(' ');
      execFile('powershell', ['-NoProfile', '-STA', '-Command', psScript], { timeout: 120000, windowsHide: true }, (err, stdout) => {
        if (err) return reject(new Error(`Klasör seçici açılamadı: ${err.message}`));
        resolve(normalizePicked(stdout));
      });
      return;
    }

    // Linux fallback (zenity)
    execFile('zenity', ['--file-selection', '--directory', '--title=Kod Projesi Klasörünü Seçin'], { timeout: 120000 }, (err, stdout) => {
      if (err) {
        if (err.code === 1) return resolve({ cancelled: true, path: '', name: '' });
        return reject(new Error(`Klasör seçici açılamadı (zenity gerekli): ${err.message}`));
      }
      resolve(normalizePicked(stdout));
    });
  });
}

function getWindowsStartupShortcutPath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'OmniBase-Server.lnk');
}

function getMacLaunchAgentPath() {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', 'tr.com.omnibase.server.plist');
}

function getAutostartStatus() {
  if (process.platform === 'win32') {
    const shortcutPath = getWindowsStartupShortcutPath();
    return { supported: true, platform: 'win32', enabled: fs.existsSync(shortcutPath), path: shortcutPath };
  }
  if (process.platform === 'darwin') {
    const plistPath = getMacLaunchAgentPath();
    return { supported: true, platform: 'darwin', enabled: fs.existsSync(plistPath), path: plistPath };
  }
  return { supported: false, platform: process.platform, enabled: false, path: '' };
}

function setAutostartEnabled(rootDir, enabled) {
  return new Promise((resolve, reject) => {
    const launcherJs = path.join(rootDir, 'desktop', 'launch-app.js');

    if (process.platform === 'win32') {
      const shortcutPath = getWindowsStartupShortcutPath();
      if (!enabled) {
        try {
          if (fs.existsSync(shortcutPath)) fs.rmSync(shortcutPath, { force: true });
        } catch (err) {
          return reject(err);
        }
        return resolve(getAutostartStatus());
      }

      const parentIcon = path.resolve(rootDir, '..', 'OmniBase.ico');
      const localIcon = path.join(rootDir, 'desktop', 'app.ico');
      const iconPath = fs.existsSync(parentIcon) ? parentIcon : (fs.existsSync(localIcon) ? localIcon : '');
      fs.mkdirSync(path.dirname(shortcutPath), { recursive: true });

      const psScript = [
        '$ErrorActionPreference = "Stop";',
        '$s = New-Object -ComObject WScript.Shell;',
        '$lnk = $s.CreateShortcut($env:OB_LNK_PATH);',
        '$lnk.TargetPath = $env:OB_NODE_BIN;',
        '$lnk.Arguments = "--no-warnings `"$($env:OB_LAUNCHER_JS)`" --server-only";',
        '$lnk.WorkingDirectory = $env:OB_WORKDIR;',
        '$lnk.WindowStyle = 7;',
        'if ($env:OB_ICON_PATH) { $lnk.IconLocation = "$($env:OB_ICON_PATH),0" }',
        '$lnk.Description = "OmniBase Background Server";',
        '$lnk.Save();',
      ].join(' ');

      execFile(
        'powershell.exe',
        ['-NoProfile', '-Command', psScript],
        {
          timeout: 15000,
          windowsHide: true,
          env: {
            ...process.env,
            OB_LNK_PATH: shortcutPath,
            OB_NODE_BIN: process.execPath,
            OB_LAUNCHER_JS: launcherJs,
            OB_WORKDIR: rootDir,
            OB_ICON_PATH: iconPath,
          },
        },
        (err) => {
          if (err) return reject(new Error(`Otomatik başlatma ayarlanamadı: ${err.message}`));
          resolve(getAutostartStatus());
        }
      );
      return;
    }

    if (process.platform === 'darwin') {
      const plistPath = getMacLaunchAgentPath();
      if (!enabled) {
        try {
          if (fs.existsSync(plistPath)) fs.rmSync(plistPath, { force: true });
        } catch (err) {
          return reject(err);
        }
        return resolve(getAutostartStatus());
      }
      try {
        fs.mkdirSync(path.dirname(plistPath), { recursive: true });
        const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const plist = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
          '<plist version="1.0"><dict>',
          '  <key>Label</key><string>tr.com.omnibase.server</string>',
          '  <key>ProgramArguments</key><array>',
          `    <string>${xmlEsc(process.execPath)}</string>`,
          '    <string>--no-warnings</string>',
          `    <string>${xmlEsc(launcherJs)}</string>`,
          '    <string>--server-only</string>',
          '  </array>',
          '  <key>RunAtLoad</key><true/>',
          '</dict></plist>',
        ].join('\n');
        fs.writeFileSync(plistPath, plist, 'utf8');
        resolve(getAutostartStatus());
      } catch (err) {
        reject(err);
      }
      return;
    }

    resolve(getAutostartStatus());
  });
}

function openPwaInstallBrowser(installUrl) {
  try {
    if (process.platform === 'win32') {
      const candidates = [
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ];
      const browserBin = candidates.find((p) => p && fs.existsSync(p));
      if (browserBin) {
        spawn(browserBin, [installUrl], { detached: true, stdio: 'ignore' }).unref();
        return { opened: true, browser: path.basename(browserBin) };
      }
      spawn('cmd.exe', ['/c', 'start', '', installUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      return { opened: true, browser: 'default' };
    }
    if (process.platform === 'darwin') {
      spawn('open', [installUrl], { detached: true, stdio: 'ignore' }).unref();
      return { opened: true, browser: 'default' };
    }
    spawn('xdg-open', [installUrl], { detached: true, stdio: 'ignore' }).unref();
    return { opened: true, browser: 'default' };
  } catch {
    return { opened: false, browser: '' };
  }
}

/** Runs, files, connections and model choice of the assistant; the caller has checked who is asking */
async function handleAgentRequest(req, res, { url, pathname, agent, chat, origin, reqHost }) {
  const reply = (status, body) => sendJson(res, status, body, origin, null, reqHost);
  const [, , , area, id = '', action = ''] = pathname.split('/');
  try {
    if (area === 'runs') {
      if (req.method === 'POST' && !id) {
        const run = agent.start(await readJsonBody(req));
        return reply(202, { runId: run.id, sessionId: run.sessionId });
      }
      if (req.method === 'GET' && !id) {
        const run = agent.activeRun(url.searchParams.get('sessionId') || '');
        return reply(200, { runId: run ? run.id : '' });
      }
      if (req.method === 'POST' && action === 'approve') {
        const body = await readJsonBody(req);
        return agent.decide(id, String(body.approvalId || ''), body.decision) ? reply(200, { ok: true }) : reply(404, { error: 'Bu onay artık beklemiyor' });
      }
      if (req.method === 'POST' && action === 'cancel') return reply(200, { ok: agent.cancel(id) });
      if (req.method === 'GET' && action === 'stream') {
        if (!agent.runs.has(id)) return reply(404, { error: 'İş bulunamadı' });
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        const beat = setInterval(() => res.write('\n'), 15000); // keeps the connection open during long steps
        let stop = null;
        const close = () => { clearInterval(beat); if (stop) stop(); };
        res.on('close', close);
        stop = agent.follow(id, Number(url.searchParams.get('after')) || 0, (event) => {
          res.write(`${JSON.stringify(event)}\n`);
          if (event.type === 'done') { close(); res.end(); }
        });
        return undefined;
      }
    }
    if (area === 'files') {
      if (req.method === 'POST' && !id) {
        const body = await readJsonBody(req);
        const buffer = Buffer.from(String(body.base64 || ''), 'base64');
        if (!buffer.length) return reply(400, { error: 'Dosya boş' });
        return reply(201, { file: agent.files.save(body.name, buffer) });
      }
      const file = agent.files.get(id);
      if (!file) return reply(404, { error: 'Dosya bulunamadı' });
      if (req.method === 'DELETE') { agent.files.remove(id); return reply(200, { deleted: true }); }
      if (req.method === 'GET') {
        const inline = /^image\//.test(file.mime) && !url.searchParams.has('download');
        res.writeHead(200, {
          'Content-Type': file.mime,
          'Content-Length': file.size,
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=3600',
        });
        fs.createReadStream(file.path).on('error', () => res.destroy()).pipe(res);
        return undefined;
      }
    }
    if (area === 'connections') {
      if (req.method === 'GET') return reply(200, { connections: agent.connections.status() });
      if (req.method === 'POST') return reply(200, { connections: agent.connections.save(await readJsonBody(req)) });
    }
    if (req.method === 'POST' && area === 'models') return reply(200, { models: await chat.listModels(await readJsonBody(req)) });
    if (req.method === 'POST' && area === 'select') return reply(200, { config: chat.selectModel(await readJsonBody(req)) });
    if (req.method === 'POST' && area === 'folder') return reply(200, agent.checkFolder((await readJsonBody(req)).path));
    return reply(404, { error: 'Bulunamadı' });
  } catch (err) {
    if (res.headersSent) { res.destroy(); return undefined; }
    return reply(Number(err && err.statusCode) || 400, { error: (err && err.message) || 'İşlem başarısız' });
  }
}

/**
 * Creates the HTTP server bound to a BrainEngine instance.
 * @param {BrainEngine} brain
 * @param {{ mysqlStore?: MySqlSyncStore, authConfig?: ReturnType<typeof getAuthConfig> }} [options]
 * @returns {http.Server}
 */
function createBrainServer(brain, options = {}) {
  const sseClients = new Set();
  const mysqlStore = options.mysqlStore || null;
  const cloudSync = options.cloudSync || new CloudSyncClient(brain);
  const authConfig = options.authConfig || getAuthConfig(process.env);
  const assistantChat = options.assistantChat || new AssistantChatService(brain, { env: process.env });
  const huggingFace = options.huggingFace || new HuggingFaceService(brain, { env: process.env, fetchImpl: options.hfFetchImpl });
  const reminders = options.reminders || new ReminderService(brain);
  assistantChat.reminders = reminders;
  const assistantAgent = options.assistantAgent || new AssistantAgent(brain, { chat: assistantChat, huggingFace, cloudSync, reminders, ...options.agentOptions });
  const updater = options.updater || new AppUpdater({ rootDir: brain.rootDir });
  const authThrottle = createAuthThrottle();
  let pendingPair = null; // { nonce, cloudOrigin, expiresAt }

  const onBrainChange = (evt) => {
    const line = `data: ${JSON.stringify(evt)}\n\n`;
    for (const clientRes of sseClients) {
      try {
        clientRes.write(line);
      } catch {
        sseClients.delete(clientRes);
      }
    }
  };
  brain.events.on('change', onBrainChange);
  brain.events.on('reminder', onBrainChange); // separate, so reminders do not start a cloud backup

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const reqHost = req.headers.host;
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (!isHostAllowed(reqHost, authConfig.enabled)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'İzin verilmeyen Host. Alan adıyla erişim için OMNIBASE_AUTH_PASSWORD veya OMNIBASE_ALLOWED_HOSTS ayarlayın.' }));
      return;
    }
    if (!isOriginAllowed(origin, reqHost)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'İzin verilmeyen Origin' }));
      return;
    }

    if (req.method === 'OPTIONS') {
      setCorsHeaders(res, origin, reqHost);
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    let pathname;
    try {
      url = new URL(req.url || '/', `http://${reqHost || '127.0.0.1:3847'}`);
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: 'Geçersiz adres' }, origin, null, reqHost);
    }

    const isApiPath = pathname.startsWith('/api/') || pathname === '/mcp';
    // Images, links and frames on other sites send no Origin header, so they are recognised by
    // Sec-Fetch-*. The only page that may send the browser here is the cloud sign-in callback.
    if (
      isApiPath &&
      pathname !== '/api/cloud-sync/oauth-callback' &&
      ['cross-site', 'same-site'].includes(String(req.headers['sec-fetch-site'] || '')) &&
      ['no-cors', 'navigate'].includes(String(req.headers['sec-fetch-mode'] || ''))
    ) {
      return sendJson(res, 403, { error: 'Başka bir siteden gelen istek engellendi' }, origin, null, reqHost);
    }
    // Without a password the data is for this computer only, even when HOST opens the port to the network.
    if (isApiPath && !authConfig.enabled && !isLocalhostRequest(req)) {
      return sendJson(res, 403, { error: 'Ağdan erişim için önce OMNIBASE_AUTH_PASSWORD ayarlayın' }, origin, null, reqHost);
    }

    try {
      // -----------------------------------------------------------------------
      // Public Auth & Health Endpoints (always reachable for PWA login screen)
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          name: 'OmniBase',
          authRequired: authConfig.enabled,
          storage: mysqlStore ? mysqlStore.getStatus() : { mode: 'sqlite', connected: false },
          stats: authConfig.enabled && !isRequestAuthenticated(req, authConfig) ? undefined : brain.getStats(),
        }, origin, null, reqHost);
      }

      if (req.method === 'GET' && pathname === '/api/auth/status') {
        return sendJson(res, 200, {
          authRequired: authConfig.enabled,
          authenticated: isRequestAuthenticated(req, authConfig),
        }, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        if (!authConfig.enabled) {
          return sendJson(res, 200, { ok: true, authRequired: false }, origin, null, reqHost);
        }
        const clientKey = getClientAddress(req);
        const retryAfter = authThrottle.retryAfterSeconds(clientKey);
        if (retryAfter) {
          return sendJson(res, 429, { error: 'Çok fazla hatalı deneme. Daha sonra tekrar deneyin.' }, origin, { 'Retry-After': String(retryAfter) }, reqHost);
        }
        const body = await readJsonBody(req);
        const candidate = String(body.password || body.token || '').trim();
        const valid =
          (authConfig.password && safeEqual(candidate, authConfig.password)) ||
          (authConfig.apiToken && safeEqual(candidate, authConfig.apiToken));
        if (!valid) {
          authThrottle.fail(clientKey);
          return sendJson(res, 401, { error: 'Hatalı şifre veya erişim anahtarı' }, origin, null, reqHost);
        }
        authThrottle.clear(clientKey);
        const token = createSessionToken(authConfig.secret);
        return sendJson(
          res,
          200,
          { ok: true, authenticated: true },
          origin,
          { 'Set-Cookie': buildSessionCookieHeader(token, req) },
          reqHost
        );
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        return sendJson(
          res,
          200,
          { ok: true },
          origin,
          { 'Set-Cookie': buildClearCookieHeader(req) },
          reqHost
        );
      }

      // Auth Gate for all protected API and MCP routes when OMNIBASE_AUTH_PASSWORD/TOKEN is configured
      if (authConfig.enabled && isApiPath) {
        const clientKey = getClientAddress(req);
        const hasBearer = /^bearer\s/i.test(String(req.headers.authorization || ''));
        const retryAfter = hasBearer ? authThrottle.retryAfterSeconds(clientKey) : 0;
        if (retryAfter) {
          return sendJson(res, 429, { error: 'Çok fazla hatalı deneme. Daha sonra tekrar deneyin.' }, origin, { 'Retry-After': String(retryAfter) }, reqHost);
        }
        if (!isRequestAuthenticated(req, authConfig)) {
          if (hasBearer) authThrottle.fail(clientKey);
          return sendJson(res, 401, { error: 'Oturum gerekli', authRequired: true }, origin, null, reqHost);
        }
      }

      if (req.method === 'POST' && pathname === '/api/sync/mysql') {
        if (!mysqlStore || !mysqlStore.connected) {
          return sendJson(res, 200, {
            ok: false,
            storage: mysqlStore ? mysqlStore.getStatus() : { mode: 'sqlite', connected: false },
          }, origin, null, reqHost);
        }
        const result = await mysqlStore.pushToMySql();
        return sendJson(res, 200, { ok: result.synced, ...result, storage: mysqlStore.getStatus() }, origin, null, reqHost);
      }

      // -----------------------------------------------------------------------
      // HTTPS Cloud Backup & Bidirectional Sync (e.g. omnibase.com.tr)
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/cloud-sync/status') {
        return sendJson(res, 200, cloudSync.getStatus(), origin, null, reqHost);
      }

      if (req.method === 'GET' && pathname === '/api/cloud-sync/avatar') {
        const avatar = cloudSync.readAvatar();
        if (!avatar) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('No avatar');
          return;
        }
        res.writeHead(200, {
          'Content-Type': avatar.type,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(avatar.data);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/cloud-sync/profile') {
        const status = await cloudSync.refreshProfile();
        return sendJson(res, 200, { ok: true, status }, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/cloud-sync/config') {
        const body = await readJsonBody(req);
        cloudSync.configure({
          url: body.url,
          token: body.token,
          autoSync: body.autoSync,
        });
        const status = await Promise.race([
          cloudSync.refreshProfile(),
          new Promise((resolve) => setTimeout(() => resolve(cloudSync.getStatus()), 4000)),
        ]);
        return sendJson(res, 200, { ok: true, status }, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/cloud-sync/push') {
        const result = await cloudSync.pushBackup();
        return sendJson(res, 200, { ...result, status: cloudSync.getStatus() }, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/cloud-sync/pull') {
        const result = await cloudSync.pullBackup();
        return sendJson(res, 200, { ...result, status: cloudSync.getStatus() }, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/cloud-sync/encryption') {
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        try {
          let result;
          if (action === 'enable') result = await cloudSync.enableEncryption(String(body.passphrase || ''));
          else if (action === 'unlock') result = await cloudSync.unlockEncryption(String(body.passphrase || ''));
          else if (action === 'disable') result = await cloudSync.disableEncryption();
          else return sendJson(res, 400, { error: 'Unknown action' }, origin, null, reqHost);
          return sendJson(res, 200, { ...result, status: cloudSync.getStatus() }, origin, null, reqHost);
        } catch (err) {
          return sendJson(res, 400, { error: err.message, code: err.code || 'error', status: cloudSync.getStatus() }, origin, null, reqHost);
        }
      }

      if (req.method === 'POST' && pathname === '/api/cloud-sync/sync') {
        const result = await cloudSync.syncNow();
        return sendJson(res, 200, result, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/cloud-sync/pair-start') {
        const body = await readJsonBody(req);
        const apiUrl = cloudSync._normalizeApiUrl(body.cloudUrl || cloudSync.url || 'https://omnibase.com.tr/api.php');
        if (!apiUrl) return sendJson(res, 400, { error: 'Geçersiz bulut adresi' }, origin, null, reqHost);
        const nonce = crypto.randomBytes(16).toString('hex');
        const port = server.address() ? server.address().port : Number(process.env.PORT || 3847);
        pendingPair = {
          nonce,
          apiUrl,
          expiresAt: Date.now() + 10 * 60 * 1000,
        };
        const pairUrl = `${apiUrl}?route=auth/desktop-pair&port=${port}&nonce=${nonce}${body.switchAccount ? '&switch=1' : ''}`;
        return sendJson(res, 200, { ok: true, pairUrl, nonce }, origin, null, reqHost);
      }

      if (req.method === 'GET' && pathname === '/api/cloud-sync/oauth-callback') {
        const nonce = String(url.searchParams.get('nonce') || '').trim();
        const token = String(url.searchParams.get('token') || '').trim();
        const email = String(url.searchParams.get('email') || '').trim();
        const name = String(url.searchParams.get('name') || '').trim();

        if (!pendingPair || pendingPair.expiresAt < Date.now() || !safeEqual(pendingPair.nonce, nonce) || !token) {
          // Cancelled at Google: the account that was connected stays as it is
          const cancelled = Boolean(pendingPair) && safeEqual(pendingPair.nonce, nonce) && url.searchParams.get('cancelled') === '1';
          if (cancelled) pendingPair = null;
          res.writeHead(302, { Location: cancelled ? '/?pair_error=cancelled' : '/?pair_error=1' });
          res.end();
          return;
        }
        const targetApiUrl = pendingPair.apiUrl;
        pendingPair = null;

        cloudSync.configure({
          url: targetApiUrl,
          token,
          accountEmail: email,
          accountName: name,
          autoSync: true,
        });
        // Name, Google link and picture of the account just connected (bounded wait)
        try {
          await Promise.race([
            cloudSync.refreshProfile(),
            new Promise((resolve) => setTimeout(resolve, 3000)),
          ]);
        } catch {
          // shown on the next refresh
        }
        // Pull the signed-in Google account's cloud data immediately (bounded wait), then push local diffs in background
        let pulledSummary = '';
        try {
          const pullRes = await Promise.race([
            cloudSync.pullBackup(),
            new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 4500)),
          ]);
          if (pullRes && pullRes.ok && pullRes.applied) {
            const a = pullRes.applied;
            const total = (a.notes || 0) + (a.conversations || 0) + (a.facts || 0);
            pulledSummary = `&pulled=${total}`;
          }
        } catch {
          // non-fatal; periodic & manual sync remain available
        }
        cloudSync.schedulePush(2000);

        const redirectQs = email
          ? `?paired=1&email=${encodeURIComponent(email)}${pulledSummary}`
          : `?paired=1${pulledSummary}`;
        res.writeHead(302, { Location: `/${redirectQs}` });
        res.end();
        return;
      }

      // -----------------------------------------------------------------------
      // SSE Live Updates
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/events') {
        setCorsHeaders(res, origin, reqHost);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // -----------------------------------------------------------------------
      // App Shutdown, Stats & Setup Info
      // -----------------------------------------------------------------------

      if (req.method === 'POST' && pathname === '/api/app/shutdown') {
        sendJson(res, 200, { ok: true, message: 'Sunucu kapatılıyor' }, origin);
        setTimeout(() => stopAndExit(), 120);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/stats') {
        const stats = brain.getStats();
        const digest = brain.getDailyDigest({ days: 7 });
        return sendJson(res, 200, { ...stats, openTasksCount: digest.summary.openTasksCount }, origin);
      }

      // -----------------------------------------------------------------------
      // In-App Auto-Updater
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/app/update-check') {
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        const result = await updater.checkForUpdate({ force });
        return sendJson(res, 200, result, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/app/update-apply') {
        const result = await updater.applyUpdate({
          onRestart: () => stopAndExit(),
        });
        return sendJson(res, 200, result, origin, null, reqHost);
      }

      if (req.method === 'GET' && pathname === '/api/app/autostart') {
        if (!isLocalhostRequest(req)) {
          return sendJson(res, 403, { error: 'Yalnızca yerel bilgisayardan erişilebilir' }, origin, null, reqHost);
        }
        return sendJson(res, 200, { ok: true, ...getAutostartStatus() }, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/app/autostart') {
        if (!isLocalhostRequest(req)) {
          return sendJson(res, 403, { error: 'Yalnızca yerel bilgisayardan erişilebilir' }, origin, null, reqHost);
        }
        const body = await readJsonBody(req);
        const status = await setAutostartEnabled(brain.rootDir, Boolean(body.enabled));
        return sendJson(res, 200, { ok: true, ...status }, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/app/open-pwa-install') {
        if (!isLocalhostRequest(req)) {
          return sendJson(res, 403, { error: 'Yalnızca yerel bilgisayardan erişilebilir' }, origin, null, reqHost);
        }
        const body = await readJsonBody(req);
        let autostart = getAutostartStatus();
        if (body.enableAutostart !== false && autostart.supported && !autostart.enabled) {
          try {
            autostart = await setAutostartEnabled(brain.rootDir, true);
          } catch {
            // non-fatal; still open browser install tab
          }
        }
        const port = server.address() ? server.address().port : Number(process.env.PORT || 3847);
        const installUrl = `http://127.0.0.1:${port}/?install-pwa=1`;
        const launched = openPwaInstallBrowser(installUrl);
        return sendJson(res, 200, { ok: true, url: installUrl, ...launched, autostart }, origin, null, reqHost);
      }

      // -----------------------------------------------------------------------
      // Web Clipper & Daily Digest / Open Tasks Radar
      // -----------------------------------------------------------------------
      if (req.method === 'POST' && pathname === '/api/clip') {
        const body = await readJsonBody(req);
        const clipped = brain.clipWebPage({
          url: body.url,
          title: body.title,
          text: body.text,
          markdown: body.markdown,
          project: body.project,
          tags: body.tags,
          siteName: body.siteName,
        });
        return sendJson(res, 200, clipped, origin, null, reqHost);
      }

      if (req.method === 'GET' && pathname === '/api/digest') {
        const days = Number(url.searchParams.get('days') || 7);
        const project = url.searchParams.get('project') || 'all';
        return sendJson(res, 200, brain.getDailyDigest({ days, project }), origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/digest/toggle-task') {
        const body = await readJsonBody(req);
        const result = brain.toggleNoteTask(body.path, body.text, Boolean(body.done));
        return sendJson(res, 200, result, origin, null, reqHost);
      }

      if (req.method === 'GET' && pathname === '/api/weekly') {
        return sendJson(res, 200, getWeeklySummary(brain, { offset: Number(url.searchParams.get('offset') || 0) }), origin, null, reqHost);
      }

      // -----------------------------------------------------------------------
      // Reminders
      // -----------------------------------------------------------------------
      if (pathname === '/api/reminders' || pathname.startsWith('/api/reminders/')) {
        const [id, action] = pathname.slice('/api/reminders/'.length).split('/');
        if (req.method === 'GET' && !id) {
          return sendJson(res, 200, { reminders: reminders.list() }, origin, null, reqHost);
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (!id) {
            try {
              return sendJson(res, 200, { reminder: reminders.add(body) }, origin, null, reqHost);
            } catch (err) {
              if (!err.code) throw err;
              return sendJson(res, err.statusCode, { error: err.message, code: err.code }, origin, null, reqHost);
            }
          }
          if (id === 'preview') {
            const { text, dueAt, repeat, error } = parseReminder(String(body.sentence || '').slice(0, 400));
            return sendJson(res, 200, { text, dueAt, repeat, error: error || null }, origin, null, reqHost);
          }
          if (id === 'seen') {
            reminders.markSeen(body.ids);
            return sendJson(res, 200, { ok: true }, origin, null, reqHost);
          }
          if (action === 'done' || action === 'snooze') {
            const reminder = action === 'done' ? reminders.done(id) : reminders.snooze(id, body.minutes);
            return sendJson(res, reminder ? 200 : 404, reminder ? { reminder } : { error: 'Hatırlatma bulunamadı' }, origin, null, reqHost);
          }
        }
        if (req.method === 'DELETE' && id && !action) {
          const removed = reminders.remove(id);
          return sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { error: 'Hatırlatma bulunamadı' }, origin, null, reqHost);
        }
      }

      if (req.method === 'GET' && pathname === '/api/memory-flow') {
        const stats = brain.getStats();
        const digest = brain.getDailyDigest({ days: 14 });
        const syncSources = brain.listSyncSources();
        const syncMap = new Map(syncSources.map((s) => [s.source, s]));

        const buildSourceNode = (srcId) => {
          const rec = syncMap.get(srcId) || null;
          const recent = brain.listConversations({ source: srcId, limit: 5 }).map((c) => ({
            id: c.id,
            title: c.title,
            projectSlug: c.project_slug || 'genel',
            messageCount: c.message_count || 0,
            updatedAt: c.updated_at || c.created_at,
          }));
          return {
            id: srcId,
            count: Number((stats.bySource && stats.bySource[srcId]) || 0),
            status: rec ? rec.status : 'idle',
            lastSyncAt: rec ? rec.last_sync_at : null,
            accountEmail: rec ? rec.account_email : '',
            recent,
          };
        };

        const tree = brain.getTree();
        const allNotes = (Array.isArray(tree && tree.notes) ? tree.notes : [])
          .slice()
          .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
        const webClips = allNotes.filter((n) => String(n.path || '').startsWith('04-Bilgi-Bankasi/Web-Kayitlari/'));
        const docNotes = allNotes.filter((n) => String(n.path || '').includes('/Belgeler/') || String(n.tags_json || n.tags || '').includes('belge'));
        const recentNotes = allNotes.slice(0, 6).map((n) => ({
          path: n.path,
          title: n.title,
          projectSlug: n.project_slug || 'genel',
          updatedAt: n.updated_at,
        }));

        const codeProjects = brain.listCodeProjects();
        let totalFiles = 0;
        let totalSymbols = 0;
        let totalCalls = 0;
        let totalSavedTokens = 0;
        let totalBaselineTokens = 0;
        for (const cp of codeProjects) {
          totalFiles += Number(cp.fileCount || 0);
          totalSymbols += Number(cp.symbolCount || 0);
          if (cp.tokenTelemetry) {
            totalCalls += Number(cp.tokenTelemetry.totalCalls || 0);
            totalSavedTokens += Number(cp.tokenTelemetry.savedTokens || 0);
            totalBaselineTokens += Number(cp.tokenTelemetry.baselineTokens || 0);
          }
        }
        const measuredSavedPct = totalCalls > 0 && totalBaselineTokens > 0
          ? Math.min(99, Math.round((totalSavedTokens / totalBaselineTokens) * 100))
          : null;

        const semanticStatus = brain.semantic ? brain.semantic.getStatus() : { enabled: false, ready: false, indexedItems: 0, totalItems: 0 };
        const cloudStatus = cloudSync.getStatus();
        const asstStatus = assistantChat.getStatus();
        const asstCfg = isLocalhostRequest(req) ? assistantChat.getPublicConfig() : null;
        const asstSessions = brain.listAssistantSessions(5).map((s) => ({
          id: s.id,
          title: s.title,
          messageCount: s.message_count || 0,
          updatedAt: s.updated_at || s.created_at,
        }));

        return sendJson(res, 200, {
          ok: true,
          generatedAt: new Date().toISOString(),
          sources: {
            chatgpt: buildSourceNode('chatgpt'),
            claude: buildSourceNode('claude'),
            gemini: buildSourceNode('gemini'),
            docs: {
              id: 'docs',
              webClipsCount: webClips.length,
              docsCount: docNotes.length,
              totalCount: webClips.length + docNotes.length,
              recent: [...webClips.slice(0, 3), ...docNotes.slice(0, 3)].slice(0, 5).map((n) => ({
                path: n.path,
                title: n.title,
                updatedAt: n.updated_at,
              })),
            },
          },
          vault: {
            vaultDir: brain.vaultDir,
            dbPath: brain.dbPath,
            notesCount: stats.notesCount || 0,
            factsCount: stats.activeFactsCount || 0,
            projectsCount: stats.projectsCount || 0,
            conversationsCount: stats.conversationsCount || 0,
            linksCount: stats.linksCount || 0,
            openTasksCount: digest.summary ? digest.summary.openTasksCount : 0,
            semanticEnabled: Boolean(semanticStatus.enabled),
            semanticReady: Boolean(semanticStatus.ready),
            semanticIndexed: Number(semanticStatus.indexedItems || 0),
            semanticModel: semanticStatus.model || '',
            encryption: Boolean(cloudStatus.encryption),
            recentNotes,
          },
          code: {
            projectCount: codeProjects.length,
            totalFiles,
            totalSymbols,
            openQuestionsCount: stats.openCodeQuestionsCount || 0,
            totalCalls,
            totalSavedTokens,
            measuredSavedPct,
            projects: codeProjects.slice(0, 5).map((p) => ({
              slug: p.slug,
              name: p.name,
              fileCount: p.fileCount,
              symbolCount: p.symbolCount,
              measuredSavedPct: p.tokenTelemetry ? p.tokenTelemetry.measuredSavedPct : null,
              totalCalls: p.tokenTelemetry ? p.tokenTelemetry.totalCalls : 0,
            })),
          },
          assistant: {
            configured: Boolean(asstStatus.configured),
            provider: asstCfg && asstCfg.source === 'local' ? asstCfg.provider : (asstStatus.configured ? 'configured' : ''),
            model: asstCfg && asstCfg.source === 'local' ? asstCfg.model : '',
            totalOwnConversations: asstStatus.totalOwnConversations || 0,
            sessionsCount: asstSessions.length,
            dailyRequestsUsed: asstStatus.usage ? asstStatus.usage.requests : 0,
            dailyRequestsLimit: asstStatus.limits ? asstStatus.limits.dailyRequests : 100,
            recentSessions: asstSessions,
          },
          cloud: {
            configured: Boolean(cloudStatus.configured),
            accountEmail: cloudStatus.accountEmail || '',
            accountName: cloudStatus.accountName || '',
            autoSync: Boolean(cloudStatus.autoSync),
            encryption: Boolean(cloudStatus.encryption),
            lastPushAt: cloudStatus.lastPushAt || null,
            lastPullAt: cloudStatus.lastPullAt || null,
            lastError: cloudStatus.lastError || '',
          },
        }, origin, null, reqHost);
      }

      if (req.method === 'POST' && pathname === '/api/extension/open-installer') {
        const extensionDir = path.join(brain.rootDir, 'extension');
        let chromeWebStoreId = '';
        try {
          const storeFile = path.join(brain.rootDir, 'packaging', 'extension-store.json');
          if (fs.existsSync(storeFile)) {
            const parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
            if (/^[a-p]{32}$/.test(String(parsed.chromeWebStoreId || '').trim())) {
              chromeWebStoreId = String(parsed.chromeWebStoreId).trim();
            }
          }
        } catch {
          chromeWebStoreId = '';
        }

        const { spawn } = require('node:child_process');
        if (chromeWebStoreId) {
          const storeUrl = `https://chromewebstore.google.com/detail/${chromeWebStoreId}`;
          try {
            if (process.platform === 'win32') {
              spawn('cmd.exe', ['/c', 'start', '', storeUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
            } else if (process.platform === 'darwin') {
              spawn('open', [storeUrl], { detached: true, stdio: 'ignore' }).unref();
            } else {
              spawn('xdg-open', [storeUrl], { detached: true, stdio: 'ignore' }).unref();
            }
          } catch { /* non-fatal */ }
          return sendJson(res, 200, { ok: true, mode: 'store', storeUrl, extensionDir }, origin, null, reqHost);
        }

        // Open the local extension folder in Explorer / Finder so non-technical users can drag & drop it directly
        let openedFolder = false;
        try {
          if (fs.existsSync(extensionDir)) {
            if (process.platform === 'win32') {
              spawn('explorer.exe', [extensionDir], { detached: true, stdio: 'ignore' }).unref();
              openedFolder = true;
            } else if (process.platform === 'darwin') {
              spawn('open', [extensionDir], { detached: true, stdio: 'ignore' }).unref();
              openedFolder = true;
            } else {
              spawn('xdg-open', [extensionDir], { detached: true, stdio: 'ignore' }).unref();
              openedFolder = true;
            }
          }
        } catch { /* non-fatal */ }

        return sendJson(res, 200, {
          ok: true,
          mode: 'unpacked',
          openedFolder,
          extensionDir,
          extensionsUrl: 'chrome://extensions',
        }, origin, null, reqHost);
      }

      if (req.method === 'GET' && pathname === '/api/setup-info') {
        const rootDir = brain.rootDir;
        const mcpScriptPath = path.join(rootDir, 'server', 'mcp-server.js');
        const extensionDir = path.join(rootDir, 'extension');
        const claudePluginDir = path.join(rootDir, 'claude-code-plugin');
        const antigravityPluginDir = path.join(rootDir, 'antigravity-plugin', 'omnibase');
        const port = server.address() ? server.address().port : 3847;
        const serverUrl = `http://127.0.0.1:${port}`;
        const nodeBin = process.execPath || 'node';
        const antigravityGlobalMcpPath = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
        const mcpServerEntry = {
          command: nodeBin,
          args: ['--no-warnings', mcpScriptPath],
          env: {
            OMNIBASE_ROOT: rootDir,
            OMNIBASE_PORT: String(port),
            ...(brain.dataRoot !== rootDir ? { OMNIBASE_DATA_HOME: brain.dataRoot } : {}),
          },
        };
        return sendJson(res, 200, {
          rootDir,
          vaultDir: brain.vaultDir,
          dbPath: brain.dbPath,
          mcpScriptPath,
          extensionDir,
          claudePluginDir,
          antigravityPluginDir,
          antigravityGlobalMcpPath,
          claudeMarketplaceAddCmd: `claude plugin marketplace add "${rootDir}"`,
          claudeMarketplaceInstallCmd: 'claude plugin install omnibase@omnibase-marketplace --scope user',
          claudePluginCmd: `claude --plugin-dir "${claudePluginDir}"`,
          claudeMcpAddCmd: `claude mcp add omnibase -- "${nodeBin}" --no-warnings "${mcpScriptPath}"`,
          serverUrl,
          claudeDesktopConfig: {
            mcpServers: {
              omnibase: mcpServerEntry,
            },
          },
          codexMcpToml: buildCodexMcpToml({
            ...mcpServerEntry,
            env: { ...mcpServerEntry.env, OMNIBASE_SOURCE_TOOL: 'codex' },
          }),
          geminiMcpConfig: {
            mcpServers: {
              omnibase: mcpServerEntry,
            },
          },
          systemPromptSnippet: `Sen benim OmniBase yerel ortak hafıza sistemime bağlı bir uzmansın. Her yanıtın sonunda benim hakkımda veya aktif proje hakkında yeni bir kalıcı bilgi, tercih, kısıt, hedef ya da karar öğrendiysen aşağıdaki formatta JSON bloğu üret:\n<brain_update>\n{"project":"genel","summary":"Özet","facts":[{"category":"tercih|teknoloji|kisit|hedef|kimlik|karar","key":"kisa-anahtar","value":"Net bilgi"}],"decisions":[],"tasks":[]}\n</brain_update>`,
        }, origin);
      }

      // Internal notification ping from stdio MCP server so the live desktop UI refreshes via SSE
      if (req.method === 'POST' && pathname === '/api/internal/ping') {
        const body = await readJsonBody(req);
        brain.events.emit('change', {
          type: body.type || 'mcp-update',
          project: body.project || null,
          source: body.source || 'mcp',
          questionId: body.questionId || null,
          at: new Date().toISOString(),
        });
        return sendJson(res, 200, { ok: true }, origin);
      }

      // -----------------------------------------------------------------------
      // Vault Tree & Notes
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/tree') {
        return sendJson(res, 200, brain.getTree(), origin);
      }

      if (req.method === 'GET' && pathname === '/api/notes') {
        const relPath = url.searchParams.get('path');
        if (!relPath) return sendJson(res, 400, { error: 'path parametresi gerekli' }, origin);
        const note = brain.readNote(relPath);
        if (!note) return sendJson(res, 404, { error: 'Not bulunamadı' }, origin);
        return sendJson(res, 200, note, origin);
      }

      if (req.method === 'POST' && pathname === '/api/notes') {
        const body = await readJsonBody(req);
        const saved = brain.saveNote({
          notePath: body.path || body.notePath || '',
          content: body.content,
          title: body.title,
          project: body.project,
          tags: body.tags,
        });
        return sendJson(res, 200, saved, origin);
      }

      if (req.method === 'DELETE' && pathname === '/api/notes') {
        const relPath = url.searchParams.get('path');
        if (!relPath) return sendJson(res, 400, { error: 'path parametresi gerekli' }, origin);
        const deleted = brain.deleteNote(relPath);
        return sendJson(res, deleted ? 200 : 404, { deleted }, origin);
      }

      if (req.method === 'GET' && pathname === '/api/notes/meta') {
        const relPath = url.searchParams.get('path');
        if (!relPath) return sendJson(res, 400, { error: 'path parametresi gerekli' }, origin);
        const meta = brain.getNoteMeta(relPath);
        if (!meta) return sendJson(res, 404, { error: 'Not bulunamadı' }, origin);
        return sendJson(res, 200, meta, origin);
      }

      if (req.method === 'POST' && pathname === '/api/notes/link-mention') {
        const body = await readJsonBody(req);
        const result = brain.linkUnlinkedMention(body.sourcePath, body.targetTitle);
        return sendJson(res, 200, result, origin);
      }

      if (req.method === 'GET' && pathname === '/api/daily') {
        const dateStr = url.searchParams.get('date') || null;
        return sendJson(res, 200, brain.getOrCreateDailyNote(dateStr), origin);
      }

      // -----------------------------------------------------------------------
      // Projects
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/projects') {
        return sendJson(res, 200, { projects: brain.listProjects() }, origin);
      }

      if (req.method === 'POST' && pathname === '/api/projects') {
        const body = await readJsonBody(req);
        if (!body.name && !body.slug) {
          return sendJson(res, 400, { error: 'Proje adı gerekli' }, origin);
        }
        const project = brain.ensureProject({
          name: body.name,
          slug: body.slug,
          description: body.description || '',
          keywords: Array.isArray(body.keywords) ? body.keywords : [],
        });
        brain.refreshCoreBrainFiles();
        brain.events.emit('change', { type: 'project', project: project.slug, at: new Date().toISOString() });
        return sendJson(res, 200, { project }, origin);
      }

      // -----------------------------------------------------------------------
      // Conversations & Ingestion
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/conversations') {
        const source = url.searchParams.get('source') || 'all';
        const project = url.searchParams.get('project') || 'all';
        const search = url.searchParams.get('q') || '';
        const limit = Number(url.searchParams.get('limit') || 100);
        return sendJson(res, 200, {
          conversations: brain.listConversations({ source, project, search, limit }),
        }, origin);
      }

      const convMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
      if (req.method === 'GET' && convMatch) {
        const conv = brain.getConversation(convMatch[1]);
        if (!conv) return sendJson(res, 404, { error: 'Sohbet bulunamadı' }, origin);
        return sendJson(res, 200, conv, origin);
      }

      const convMoveMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/project$/);
      if (req.method === 'PATCH' && convMoveMatch) {
        const body = await readJsonBody(req);
        const updated = brain.moveConversationProject(convMoveMatch[1], body.project || 'genel');
        return sendJson(res, 200, { conversation: updated }, origin);
      }

      const convExtractMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/extract$/);
      if (req.method === 'POST' && convExtractMatch) {
        const resExtract = brain.extractMemoryFromConversation(convExtractMatch[1]);
        return sendJson(res, 200, resExtract, origin);
      }

      if (req.method === 'POST' && pathname === '/api/ingest/chat') {
        const body = await readJsonBody(req);
        const result = brain.ingestConversation({
          source: body.source || 'manual',
          externalId: body.externalId || null,
          title: body.title || '',
          project: body.project || '',
          messages: body.messages || [],
          createdAt: body.createdAt || null,
          updatedAt: body.updatedAt || null,
          tags: body.tags || [],
          accountEmail: body.accountEmail || cloudSync.accountEmail || '',
          attachments: Array.isArray(body.attachments) ? body.attachments : [],
        });
        return sendJson(res, 200, result, origin);
      }

      if (req.method === 'POST' && pathname === '/api/ingest/batch') {
        const body = await readJsonBody(req);
        const result = brain.ingestConversationBatch({
          items: body.items || [],
          source: body.source || '',
          accountEmail: body.accountEmail || cloudSync.accountEmail || '',
          project: body.project || '',
          force: Boolean(body.force),
        });
        return sendJson(res, 200, result, origin);
      }

      if (req.method === 'GET' && pathname === '/api/sync/known-ids') {
        const source = url.searchParams.get('source') || '';
        return sendJson(res, 200, brain.getKnownConversationIndex(source), origin);
      }

      if (req.method === 'GET' && pathname === '/api/sync/sources') {
        return sendJson(res, 200, {
          account: cloudSync.getStatus(),
          sources: brain.listSyncSources(),
        }, origin);
      }

      if (req.method === 'POST' && pathname === '/api/sync/sources/report') {
        const body = await readJsonBody(req);
        const updated = brain.reportSyncSource({
          source: body.source,
          accountEmail: body.accountEmail || '',
          status: body.status || 'idle',
          lastBatchCount: body.lastBatchCount || 0,
          lastError: body.lastError || '',
          markSynced: Boolean(body.markSynced),
        });
        brain.events.emit('change', {
          type: 'sync-source-status',
          source: body.source || '',
          status: body.status || 'idle',
          at: new Date().toISOString(),
        });
        return sendJson(res, 200, { ok: true, source: updated, sources: brain.listSyncSources() }, origin);
      }

      if (req.method === 'POST' && pathname === '/api/ingest/document') {
        const body = await readJsonBody(req);
        const buffer = body.contentBase64 ? Buffer.from(body.contentBase64, 'base64') : null;
        try {
          const result = brain.importDocument({
            filename: body.filename || '',
            buffer,
            project: body.project || '',
            capturedFrom: body.capturedFrom || '',
          });
          return sendJson(res, 200, {
            ok: true,
            duplicate: result.duplicate,
            path: result.note.path,
            title: result.note.title,
            kind: result.kind,
            pages: result.pages,
            chars: result.chars,
          }, origin);
        } catch (err) {
          if (err && err.code && ['unsupported', 'empty', 'invalid', 'encrypted', 'no-text'].includes(err.code)) {
            return sendJson(res, 422, { error: err.message, code: err.code }, origin);
          }
          throw err;
        }
      }

      if (req.method === 'POST' && pathname === '/api/ingest/export') {
        const body = await readJsonBody(req);
        const buffer = body.contentBase64 ? Buffer.from(body.contentBase64, 'base64') : null;
        const parsedList = parseExportPayload({
          buffer,
          text: body.text || '',
          filename: body.filename || '',
          sourceHint: body.sourceHint || '',
        });
        if (parsedList.length === 0) {
          return sendJson(res, 400, { error: 'İçe aktarılacak geçerli sohbet bulunamadı' }, origin);
        }
        const results = [];
        for (const conv of parsedList) {
          results.push(brain.ingestConversation({
            ...conv,
            project: body.project || '',
          }));
        }
        return sendJson(res, 200, {
          importedCount: results.length,
          conversations: results.map((r) => ({
            id: r.conversation.id,
            title: r.conversation.title,
            source: r.conversation.source,
            projectSlug: r.conversation.project_slug,
            factsProcessed: r.factsProcessed,
          })),
        }, origin);
      }

      // -----------------------------------------------------------------------
      // Memory Facts & Autonomous Updates
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/facts') {
        const category = url.searchParams.get('category') || 'all';
        const status = url.searchParams.get('status') || 'active';
        const project = url.searchParams.get('project') || 'all';
        return sendJson(res, 200, { facts: brain.listFacts({ category, status, project }) }, origin);
      }

      if (req.method === 'POST' && pathname === '/api/facts') {
        const body = await readJsonBody(req);
        const result = brain.upsertFact({
          category: body.category || 'genel',
          key: body.key,
          value: body.value,
          confidence: body.confidence !== undefined ? Number(body.confidence) : 0.9,
          sourceAi: body.sourceAi || 'manual',
          sourceRef: body.sourceRef || 'Web Studio',
          projectSlug: body.project || 'genel',
        });
        brain.refreshCoreBrainFiles();
        if (result.fact && result.fact.project_slug !== 'genel') {
          brain._refreshProjectIndexFile(result.fact.project_slug);
        }
        brain.events.emit('change', { type: 'facts', at: new Date().toISOString() });
        return sendJson(res, 200, result, origin);
      }

      const factDeleteMatch = pathname.match(/^\/api\/facts\/([^/]+)$/);
      if (req.method === 'DELETE' && factDeleteMatch) {
        const deleted = brain.deleteFact(factDeleteMatch[1]);
        return sendJson(res, deleted ? 200 : 404, { deleted }, origin);
      }

      if (req.method === 'POST' && pathname === '/api/memory/match-prompt') {
        const body = await readJsonBody(req);
        const result = brain.matchPromptMemory({
          prompt: body.prompt || '',
          project: body.project || 'all',
          maxChars: body.maxChars !== undefined ? Number(body.maxChars) : 60000,
        });
        return sendJson(res, 200, result, origin);
      }

      if (req.method === 'POST' && pathname === '/api/memory/auto-update') {
        const body = await readJsonBody(req);
        const sourceAi = body.source || 'manual';
        const parsed = body.update
          ? {
              found: true,
              facts: Array.isArray(body.update.facts) ? body.update.facts : [],
              project: body.update.project || body.project || null,
              decisions: Array.isArray(body.update.decisions) ? body.update.decisions : [],
            }
          : parseBrainUpdateBlocks(body.rawText || '');

        if (!parsed.found) {
          return sendJson(res, 200, { updated: false, factsProcessed: 0 }, origin);
        }

        const projSlug = parsed.project ? slugify(parsed.project) : slugify(body.project || 'genel');
        if (projSlug && projSlug !== 'genel') {
          brain.ensureProject({ name: parsed.project || projSlug, slug: projSlug });
        }

        const applied = [];
        for (const f of parsed.facts) {
          applied.push(brain.upsertFact({
            category: f.category || 'genel',
            key: f.key,
            value: f.value,
            confidence: f.confidence || 0.9,
            sourceAi,
            sourceRef: body.title || 'Otomatik AI Güncellemesi',
            projectSlug: projSlug || 'genel',
          }));
        }
        for (const d of parsed.decisions || []) {
          applied.push(brain.upsertFact({
            category: 'karar',
            key: `karar-${slugify(String(d).split(/\s+/).slice(0, 4).join(' '))}`,
            value: String(d),
            confidence: 0.92,
            sourceAi,
            sourceRef: body.title || 'Otomatik AI Güncellemesi',
            projectSlug: projSlug || 'genel',
          }));
        }

        brain.refreshCoreBrainFiles();
        if (projSlug && projSlug !== 'genel') {
          brain._refreshProjectIndexFile(projSlug);
        }
        brain.events.emit('change', {
          type: 'auto-update',
          source: sourceAi,
          factsProcessed: applied.length,
          at: new Date().toISOString(),
        });

        return sendJson(res, 200, {
          updated: true,
          factsProcessed: applied.length,
          project: projSlug || 'genel',
        }, origin);
      }

      // -----------------------------------------------------------------------
      // Search, Graph & Context Pack
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/search') {
        const q = url.searchParams.get('q') || '';
        const project = url.searchParams.get('project') || 'all';
        const source = url.searchParams.get('source') || 'all';
        const limit = Number(url.searchParams.get('limit') || 20);
        return sendJson(res, 200, await brain.semantic.searchHybrid({ query: q, project, source, limit }), origin);
      }

      if (req.method === 'GET' && pathname === '/api/semantic/status') {
        return sendJson(res, 200, brain.semantic.getStatus(), origin);
      }

      if (req.method === 'POST' && pathname === '/api/semantic/config') {
        const body = await readJsonBody(req);
        try {
          return sendJson(res, 200, brain.semantic.configure(body), origin);
        } catch (err) {
          return sendJson(res, 400, { error: err.message }, origin);
        }
      }

      if (req.method === 'POST' && pathname === '/api/semantic/reindex') {
        if (!brain.semantic.config.enabled) {
          return sendJson(res, 400, { error: 'Meaning-based search is turned off', code: 'disabled' }, origin);
        }
        // Check Ollama first so the answer says what is wrong; the rest runs in the background.
        try {
          await brain.semantic.embed(['test'], { timeoutMs: 15000 });
        } catch (err) {
          brain.semantic.lastError = err.message;
          return sendJson(res, 502, { error: err.message, code: err.code || 'ollama-error' }, origin);
        }
        brain.semantic.indexPending().catch(() => { /* kept in lastError */ });
        return sendJson(res, 200, brain.semantic.getStatus(), origin);
      }

      if (req.method === 'GET' && pathname === '/api/graph') {
        const project = url.searchParams.get('project') || 'all';
        const includeChats = url.searchParams.get('includeChats') !== 'false';
        return sendJson(res, 200, brain.getGraphData({ project, includeChats }), origin);
      }

      if (req.method === 'GET' && pathname === '/api/context-pack') {
        const project = url.searchParams.get('project') || 'all';
        const query = url.searchParams.get('q') || '';
        const maxChars = Number(url.searchParams.get('maxChars') || 6000);
        const includeProtocol = url.searchParams.get('protocol') !== 'false';
        const text = brain.buildContextPack({ project, query, maxChars, includeProtocol });
        return sendJson(res, 200, { text, project, length: text.length }, origin);
      }

      // -----------------------------------------------------------------------
      // Structured Dataset Hub (Hugging Face-style Data Warehouse & Export)
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/datasets') {
        return sendJson(res, 200, listAllDatasets(brain), origin);
      }

      if (req.method === 'POST' && pathname === '/api/datasets') {
        const body = await readJsonBody(req);
        const created = createCustomDataset(brain, {
          name: body.name,
          description: body.description || '',
          sourceDatasetId: body.sourceDatasetId || '',
          source: body.source || 'all',
          project: body.project || 'all',
          q: body.q || '',
          maskSecrets: body.maskSecrets !== false,
          rawText: body.rawText || '',
          formatHint: body.formatHint || '',
          safetensorsBase64: body.safetensorsBase64 || '',
          rows: body.rows || null,
          tags: body.tags || [],
        });
        brain.events.emit('change', { type: 'datasets', datasetId: created.id, at: new Date().toISOString() });
        return sendJson(res, 200, { ok: true, dataset: { ...created, rows: undefined } }, origin);
      }

      if (req.method === 'GET' && pathname === '/api/datasets/downloads') {
        const format = url.searchParams.get('format') || 'all';
        const q = url.searchParams.get('q') || '';
        const limit = Number(url.searchParams.get('limit') || 100);
        return sendJson(res, 200, listDatasetDownloads(brain, { format, q, limit }), origin);
      }

      const dsDownloadFileMatch = pathname.match(/^\/api\/datasets\/downloads\/([^/]+)\/file$/);
      if (req.method === 'GET' && dsDownloadFileMatch) {
        const dlId = decodeURIComponent(dsDownloadFileMatch[1]);
        const file = getDatasetDownloadFile(brain, dlId);
        if (!file) return sendJson(res, 404, { error: 'İndirilen dosya bulunamadı' }, origin);
        setCorsHeaders(res, origin, reqHost);
        res.writeHead(200, {
          'Content-Type': file.mimeType,
          'Content-Disposition': `attachment; filename="${file.filename}"`,
          'Content-Length': String(file.buffer.length),
          'Cache-Control': 'no-store',
        });
        res.end(file.buffer);
        return;
      }

      const dsDownloadDeleteMatch = pathname.match(/^\/api\/datasets\/downloads\/([^/]+)$/);
      if (req.method === 'DELETE' && dsDownloadDeleteMatch) {
        const dlId = decodeURIComponent(dsDownloadDeleteMatch[1]);
        const deleted = deleteDatasetDownload(brain, dlId);
        if (!deleted) return sendJson(res, 404, { error: 'İndirme kaydı bulunamadı' }, origin);
        brain.events.emit('change', { type: 'dataset-downloads', deleted: dlId, at: new Date().toISOString() });
        return sendJson(res, 200, { ok: true, deleted: true }, origin);
      }

      const dsRowsMatch = pathname.match(/^\/api\/datasets\/([^/]+)\/rows$/);
      if (req.method === 'GET' && dsRowsMatch) {
        const dsId = decodeURIComponent(dsRowsMatch[1]);
        const result = queryDatasetRows(brain, dsId, {
          source: url.searchParams.get('source') || 'all',
          project: url.searchParams.get('project') || 'all',
          q: url.searchParams.get('q') || '',
          limit: Number(url.searchParams.get('limit') || 50),
          offset: Number(url.searchParams.get('offset') || 0),
          maskSecrets: url.searchParams.get('maskSecrets') !== '0',
        });
        if (!result) return sendJson(res, 404, { error: 'Veri seti bulunamadı' }, origin);
        return sendJson(res, 200, result, origin);
      }

      const dsExportMatch = pathname.match(/^\/api\/datasets\/([^/]+)\/export$/);
      if (req.method === 'GET' && dsExportMatch) {
        const dsId = decodeURIComponent(dsExportMatch[1]);
        const reqFormat = url.searchParams.get('format') || 'xlsx';
        const reqDialect = url.searchParams.get('dialect') || 'sqlite';
        const exported = exportDataset(brain, dsId, {
          format: reqFormat,
          dialect: reqDialect,
          source: url.searchParams.get('source') || 'all',
          project: url.searchParams.get('project') || 'all',
          q: url.searchParams.get('q') || '',
          maskSecrets: url.searchParams.get('maskSecrets') !== '0',
        });
        if (!exported) return sendJson(res, 404, { error: 'Veri seti bulunamadı' }, origin);
        try {
          const saved = saveDatasetDownload(brain, exported, {
            datasetId: dsId,
            format: reqFormat,
            dialect: reqDialect,
          });
          if (saved) {
            brain.events.emit('change', { type: 'dataset-downloads', downloadId: saved.id, at: new Date().toISOString() });
          }
        } catch {
          // Never block the user's download if archiving fails
        }
        setCorsHeaders(res, origin, reqHost);
        res.writeHead(200, {
          'Content-Type': exported.mimeType,
          'Content-Disposition': `attachment; filename="${exported.filename}"`,
          'Content-Length': String(exported.buffer.length),
          'Cache-Control': 'no-store',
        });
        res.end(exported.buffer);
        return;
      }

      const dsDeleteMatch = pathname.match(/^\/api\/datasets\/([^/]+)$/);
      if (req.method === 'DELETE' && dsDeleteMatch) {
        const dsId = decodeURIComponent(dsDeleteMatch[1]);
        const deleted = deleteCustomDataset(brain, dsId);
        if (!deleted) return sendJson(res, 404, { error: 'Özel veri seti bulunamadı (yerleşik veri setleri silinemez)' }, origin);
        brain.events.emit('change', { type: 'datasets', deleted: dsId, at: new Date().toISOString() });
        return sendJson(res, 200, { ok: true, deleted: true }, origin);
      }

      // -----------------------------------------------------------------------
      // Hugging Face Hub & Safetensors Integration (Pull & Push)
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && pathname === '/api/huggingface/config') {
        return sendJson(res, 200, { ok: true, config: huggingFace.getPublicConfig() }, origin);
      }

      if (req.method === 'POST' && pathname === '/api/huggingface/config') {
        const body = await readJsonBody(req);
        const config = huggingFace.saveLocalConfig({
          token: body.token,
          defaultNamespace: body.defaultNamespace,
          hubUrl: body.hubUrl,
          datasetsServerUrl: body.datasetsServerUrl,
          username: body.username,
        });
        return sendJson(res, 200, { ok: true, config }, origin);
      }

      if (req.method === 'DELETE' && pathname === '/api/huggingface/config') {
        const config = huggingFace.clearLocalConfig();
        return sendJson(res, 200, { ok: true, config }, origin);
      }

      if (req.method === 'POST' && pathname === '/api/huggingface/test') {
        const body = await readJsonBody(req);
        const result = await huggingFace.verifyConnection({ token: body.token });
        return sendJson(res, 200, result, origin);
      }

      if (req.method === 'GET' && pathname === '/api/huggingface/search') {
        const q = url.searchParams.get('q') || '';
        const repoType = url.searchParams.get('repoType') || 'dataset';
        const limit = Number(url.searchParams.get('limit') || 12);
        const result = await huggingFace.searchHub({ q, repoType, limit });
        return sendJson(res, 200, { ok: true, ...result }, origin);
      }

      if (req.method === 'GET' && pathname === '/api/huggingface/inspect') {
        const repoId = url.searchParams.get('repoId') || '';
        const repoType = url.searchParams.get('repoType') || 'dataset';
        const result = await huggingFace.inspectRepo({ repoId, repoType });
        return sendJson(res, 200, { ok: true, ...result }, origin);
      }

      if (req.method === 'POST' && pathname === '/api/huggingface/pull') {
        const body = await readJsonBody(req);
        const result = await huggingFace.pullFromHub(datasetsModule, {
          repoId: body.repoId,
          repoType: body.repoType || 'dataset',
          mode: body.mode || 'auto',
          filePath: body.filePath || '',
          config: body.config || '',
          split: body.split || '',
          offset: Number(body.offset || 0),
          length: Number(body.length || 100),
          datasetName: body.datasetName || '',
          importIntoSemantic: Boolean(body.importIntoSemantic),
        });
        brain.events.emit('change', {
          type: 'datasets',
          source: 'huggingface',
          datasetId: result.dataset.id,
          at: new Date().toISOString(),
        });
        return sendJson(res, 200, result, origin);
      }

      if (req.method === 'POST' && pathname === '/api/huggingface/push') {
        const body = await readJsonBody(req);
        const result = await huggingFace.pushToHub(datasetsModule, {
          datasetId: body.datasetId || 'tensors',
          repoId: body.repoId,
          repoType: body.repoType || 'dataset',
          format: body.format || 'both',
          filePath: body.filePath || '',
          isPrivate: body.isPrivate !== false,
          createRepo: body.createRepo !== false,
          commitMessage: body.commitMessage || '',
          source: body.source || 'all',
          project: body.project || 'all',
          q: body.q || '',
          maskSecrets: body.maskSecrets !== false,
        });
        brain.events.emit('change', {
          type: 'huggingface-push',
          repoId: result.repoId,
          at: new Date().toISOString(),
        });
        return sendJson(res, 200, result, origin);
      }

      if (req.method === 'GET' && pathname === '/api/huggingface/history') {
        const limit = Number(url.searchParams.get('limit') || 30);
        return sendJson(res, 200, { ok: true, history: huggingFace.listHistory(limit) }, origin);
      }

      // -----------------------------------------------------------------------
      // Code Projects (Claude Code & Antigravity Memory Hub)
      // -----------------------------------------------------------------------
      if (req.method === 'POST' && pathname === '/api/system/pick-folder') {
        if (!isLocalhostRequest(req)) {
          return sendJson(res, 403, { error: 'Klasör seçici yalnızca yerel bilgisayardan kullanılabilir' }, origin);
        }
        const picked = await pickNativeFolder();
        return sendJson(res, 200, { ok: true, ...picked }, origin);
      }

      if (req.method === 'GET' && pathname === '/api/code-projects') {
        return sendJson(res, 200, { projects: brain.listCodeProjects() }, origin);
      }

      if (req.method === 'POST' && pathname === '/api/code-projects') {
        const body = await readJsonBody(req);
        const result = brain.registerCodeProject({
          name: body.name,
          rootPath: body.rootPath,
          description: body.description || '',
          activeFocus: body.activeFocus || '',
          tokenBudget: body.tokenBudget,
          preferredTools: body.preferredTools,
        });
        return sendJson(res, 200, result, origin);
      }

      // Fast hook endpoint: resolve token-budgeted brief by cwd or project slug (Claude Code & Antigravity hooks)
      if (req.method === 'GET' && pathname === '/api/code-projects/resolve-brief') {
        const key = url.searchParams.get('project') || url.searchParams.get('cwd') || '';
        const maxTokens = url.searchParams.get('maxTokens') ? Number(url.searchParams.get('maxTokens')) : undefined;
        const query = url.searchParams.get('query') || '';
        const mode = url.searchParams.get('mode') || 'session';
        const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
        const brief = brain.buildCodeProjectBrief(key, {
          maxTokens,
          query,
          mode,
          refresh,
          autoRefresh: true,
          recordUsage: true,
          sourceTool: 'hook',
        });
        if (!brief) return sendJson(res, 404, { matched: false }, origin);
        return sendJson(res, 200, { matched: true, ...brief }, origin);
      }

      // Fast hook endpoint: delta re-index after Antigravity / Claude Code file edit
      if (req.method === 'POST' && pathname === '/api/code-projects/hook-reindex') {
        const body = await readJsonBody(req);
        const candidates = [
          body.project,
          body.cwd,
          body.filePath ? path.dirname(String(body.filePath)) : '',
        ].filter(Boolean);
        let proj = null;
        for (const c of candidates) {
          proj = brain.resolveCodeProject(c);
          if (proj) break;
        }
        if (!proj) return sendJson(res, 404, { ok: false, matched: false }, origin);
        const stats = brain.indexCodeProject(proj.slug, { emitOnlyIfChanged: true });
        return sendJson(res, 200, { ok: true, matched: true, project: brain.resolveCodeProject(proj.slug), stats }, origin);
      }

      // Fast hook endpoint: save PreCompact checkpoint matched by cwd and return recovery brief
      if (req.method === 'POST' && pathname === '/api/code-projects/hook-checkpoint') {
        const body = await readJsonBody(req);
        const key = body.project || body.cwd || '';
        const proj = brain.resolveCodeProject(key);
        if (!proj) return sendJson(res, 404, { matched: false }, origin);
        const checkpoint = brain.addCodeCheckpoint(proj.slug, {
          triggerKind: body.triggerKind || 'pre-compact',
          sourceTool: body.sourceTool || 'claude-code',
          summary: body.summary || `Bağlam daralması (compaction) kaydı — ${proj.activeFocus || proj.name}`,
          completed: body.completed || [],
          nextSteps: body.nextSteps || [],
          changedFiles: body.changedFiles || [],
          openBlockers: body.openBlockers || [],
        });
        const brief = brain.buildCodeProjectBrief(proj.slug, {
          maxTokens: Math.min(450, proj.tokenBudget),
          mode: 'compact',
          recordUsage: true,
          sourceTool: body.sourceTool || 'hook',
        });
        return sendJson(res, 200, { matched: true, checkpoint, brief }, origin);
      }

      const codeDecDelMatch = pathname.match(/^\/api\/code-projects\/decisions\/([^/]+)$/);
      if (req.method === 'DELETE' && codeDecDelMatch) {
        const resDel = brain.deleteCodeDecision(decodeURIComponent(codeDecDelMatch[1]));
        return sendJson(res, resDel.deleted ? 200 : 404, resDel, origin);
      }

      const codeQAnswerMatch = pathname.match(/^\/api\/code-projects\/questions\/([^/]+)\/answer$/);
      if (req.method === 'POST' && codeQAnswerMatch) {
        const body = await readJsonBody(req);
        const updated = brain.answerCodeQuestion(decodeURIComponent(codeQAnswerMatch[1]), { answer: body.answer });
        return sendJson(res, 200, { question: updated }, origin);
      }

      const codeQPromoteMatch = pathname.match(/^\/api\/code-projects\/questions\/([^/]+)\/promote$/);
      if (req.method === 'POST' && codeQPromoteMatch) {
        const body = await readJsonBody(req);
        const promoted = brain.promoteCodeQuestionToDecision(decodeURIComponent(codeQPromoteMatch[1]), { kind: body.kind || 'karar' });
        return sendJson(res, 200, promoted, origin);
      }

      const codeProjSubMatch = pathname.match(/^\/api\/code-projects\/([^/]+)(?:\/([^/]+))?$/);
      if (codeProjSubMatch) {
        const slug = decodeURIComponent(codeProjSubMatch[1]);
        const sub = codeProjSubMatch[2] || '';

        if (!sub && req.method === 'GET') {
          const project = brain.resolveCodeProject(slug);
          if (!project) return sendJson(res, 404, { error: 'Kod projesi bulunamadı' }, origin);
          return sendJson(res, 200, {
            project,
            brief: brain.buildCodeProjectBrief(project.slug, { mode: 'session' }),
            decisions: brain.listCodeDecisions(project.slug),
            checkpoints: brain.listCodeCheckpoints(project.slug, 12),
            questions: brain.listCodeQuestions(project.slug),
            files: brain.searchCodeFiles(project.slug, '', 30),
          }, origin);
        }

        if (!sub && req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const project = brain.updateCodeProject(slug, body);
          return sendJson(res, 200, { project }, origin);
        }

        if (!sub && req.method === 'DELETE') {
          return sendJson(res, 200, brain.deleteCodeProject(slug), origin);
        }

        if (sub === 'index' && req.method === 'POST') {
          const stats = brain.indexCodeProject(slug);
          return sendJson(res, 200, { project: brain.resolveCodeProject(slug), stats }, origin);
        }

        if (sub === 'brief' && req.method === 'GET') {
          const maxTokens = url.searchParams.get('maxTokens') ? Number(url.searchParams.get('maxTokens')) : undefined;
          const query = url.searchParams.get('q') || url.searchParams.get('query') || '';
          const mode = url.searchParams.get('mode') || 'session';
          const brief = brain.buildCodeProjectBrief(slug, { maxTokens, query, mode });
          if (!brief) return sendJson(res, 404, { error: 'Kod projesi bulunamadı' }, origin);
          return sendJson(res, 200, brief, origin);
        }

        if (sub === 'files' && req.method === 'GET') {
          const q = url.searchParams.get('q') || '';
          const limit = Number(url.searchParams.get('limit') || 30);
          return sendJson(res, 200, { files: brain.searchCodeFiles(slug, q, limit) }, origin);
        }

        if (sub === 'slice' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const slice = brain.readCodeSlice(slug, body.relPath, body.startLine, body.endLine, {
            recordUsage: Boolean(body.recordUsage),
            sourceTool: body.sourceTool || 'ui',
          });
          return sendJson(res, 200, slice, origin);
        }

        if (sub === 'decisions' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const decision = brain.addCodeDecision(slug, body);
          return sendJson(res, 200, { decision }, origin);
        }

        if (sub === 'checkpoints' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const checkpoint = brain.addCodeCheckpoint(slug, body);
          return sendJson(res, 200, { checkpoint }, origin);
        }

        if (sub === 'questions' && req.method === 'GET') {
          const status = url.searchParams.get('status') || 'all';
          return sendJson(res, 200, { questions: brain.listCodeQuestions(slug, status) }, origin);
        }

        if (sub === 'questions' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const question = brain.createCodeQuestion(slug, body);
          return sendJson(res, 200, { question }, origin);
        }

        if (sub === 'analyze-question' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const analysis = brain.analyzeCodeQuestion(slug, body.question || '', {
            maxTokens: body.maxTokens || 550,
            recordUsage: true,
            sourceTool: body.sourceTool || 'ui',
          });
          return sendJson(res, 200, analysis, origin);
        }

        if (sub === 'install-integration' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = brain.installCodeProjectIntegration(slug, {
            includeMcp: body.includeMcp !== false,
            includeClaudeHooks: body.includeClaudeHooks !== false,
            includeAntigravitySkill: body.includeAntigravitySkill !== false,
            includeAntigravityHooks: body.includeAntigravityHooks !== false,
            includeAntigravityRule: body.includeAntigravityRule !== false,
            includeAntigravityGlobalMcp: body.includeAntigravityGlobalMcp !== false,
            includeCodex: body.includeCodex !== false,
          });
          return sendJson(res, 200, result, origin);
        }
      }

      // -----------------------------------------------------------------------
      // Assistant: runs with tools (this computer only) and the private chat-only mode
      // -----------------------------------------------------------------------
      if (pathname.startsWith('/api/assistant/')) {
        // Extra isolation: never allow external AI web origins to invoke local assistant chat
        if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
          let sameHost = false;
          if (reqHost) {
            try {
              sameHost = new URL(origin).host.toLowerCase() === String(reqHost).toLowerCase();
            } catch {
              sameHost = false;
            }
          }
          if (!sameHost) {
            return sendJson(res, 403, { error: 'Dış kaynaklardan sohbet servisine erişilemez' }, origin, null, reqHost);
          }
        }

        if (req.method === 'GET' && pathname === '/api/assistant/status') {
          return sendJson(res, 200, { ...assistantChat.getStatus(), agentAvailable: isThisComputer(req) }, origin, null, reqHost);
        }

        if (/^\/api\/assistant\/(runs|files|connections|models|select|folder)(\/|$)/.test(pathname)) {
          // These can run commands and read files: only the app's own window on this computer, not another local page
          const ownPage = !origin || (() => { try { return new URL(origin).host.toLowerCase() === String(reqHost || '').toLowerCase(); } catch { return false; } })();
          if (!isThisComputer(req) || !ownPage) {
            return sendJson(res, 403, { error: 'Asistanın araçları yalnızca bu bilgisayardaki OmniBase penceresinden kullanılabilir' }, origin, null, reqHost);
          }
          return await handleAgentRequest(req, res, { url, pathname, agent: assistantAgent, chat: assistantChat, origin, reqHost });
        }

        if (req.method === 'GET' && pathname === '/api/assistant/config') {
          if (!isLocalhostRequest(req)) {
            return sendJson(res, 403, { error: 'AI sağlayıcı ayarları yalnızca yerel bilgisayardan görüntülenebilir' }, origin, null, reqHost);
          }
          return sendJson(res, 200, { ok: true, config: assistantChat.getPublicConfig() }, origin, null, reqHost);
        }

        if (req.method === 'POST' && pathname === '/api/assistant/config') {
          if (!isLocalhostRequest(req)) {
            return sendJson(res, 403, { error: 'AI sağlayıcı ayarları yalnızca yerel bilgisayardan değiştirilebilir' }, origin, null, reqHost);
          }
          const body = await readJsonBody(req);
          try {
            const config = assistantChat.saveLocalConfig({
              provider: body.provider,
              apiKey: body.apiKey,
              baseUrl: body.baseUrl,
              model: body.model,
              label: body.label,
              dailyRequestLimit: body.dailyRequestLimit,
              dailyTokenLimit: body.dailyTokenLimit,
              clearApiKey: Boolean(body.clearApiKey),
            });
            return sendJson(res, 200, { ok: true, config, status: assistantChat.getStatus() }, origin, null, reqHost);
          } catch (cfgErr) {
            return sendJson(res, 400, { error: cfgErr && cfgErr.message ? cfgErr.message : 'Ayarlar kaydedilemedi' }, origin, null, reqHost);
          }
        }

        if (req.method === 'DELETE' && pathname === '/api/assistant/config') {
          if (!isLocalhostRequest(req)) {
            return sendJson(res, 403, { error: 'AI sağlayıcı ayarları yalnızca yerel bilgisayardan sıfırlanabilir' }, origin, null, reqHost);
          }
          const config = assistantChat.clearLocalConfig(url.searchParams.get('provider') || '');
          return sendJson(res, 200, { ok: true, config, status: assistantChat.getStatus() }, origin, null, reqHost);
        }

        if (req.method === 'POST' && pathname === '/api/assistant/test') {
          if (!isLocalhostRequest(req)) {
            return sendJson(res, 403, { error: 'Bağlantı testi yalnızca yerel bilgisayardan çalıştırılabilir' }, origin, null, reqHost);
          }
          const body = await readJsonBody(req);
          try {
            const hasOverride = body && (body.provider || body.baseUrl || body.model || body.apiKey);
            const result = await assistantChat.testConnection(hasOverride ? body : null);
            return sendJson(res, 200, result, origin, null, reqHost);
          } catch (testErr) {
            const statusCode = Number(testErr?.statusCode) || 502;
            return sendJson(res, statusCode, { error: testErr?.message || 'Bağlantı testi başarısız' }, origin, null, reqHost);
          }
        }

        if (req.method === 'GET' && pathname === '/api/assistant/sessions') {
          const limit = Number(url.searchParams.get('limit') || 50);
          return sendJson(res, 200, { sessions: brain.listAssistantSessions(limit) }, origin, null, reqHost);
        }

        if (req.method === 'POST' && pathname === '/api/assistant/sessions') {
          const body = await readJsonBody(req);
          const session = brain.createAssistantSession(body.title || '');
          return sendJson(res, 201, { session }, origin, null, reqHost);
        }

        if (pathname.startsWith('/api/assistant/sessions/')) {
          const sessId = pathname.slice('/api/assistant/sessions/'.length).trim();
          if (!sessId || sessId.includes('/')) {
            return sendJson(res, 400, { error: 'Geçersiz oturum kimliği' }, origin, null, reqHost);
          }
          if (req.method === 'GET') {
            const session = brain.getAssistantSession(sessId);
            if (!session) return sendJson(res, 404, { error: 'Sohbet oturumu bulunamadı' }, origin, null, reqHost);
            return sendJson(res, 200, { session }, origin, null, reqHost);
          }
          if (req.method === 'DELETE') {
            const deleted = assistantAgent.deleteSession(sessId);
            if (!deleted) return sendJson(res, 404, { error: 'Sohbet oturumu bulunamadı' }, origin, null, reqHost);
            return sendJson(res, 200, { deleted: true }, origin, null, reqHost);
          }
        }

        if (req.method === 'POST' && pathname === '/api/assistant/chat') {
          const body = await readJsonBody(req);
          try {
            const result = await assistantChat.sendMessage({
              sessionId: body.sessionId || '',
              message: body.message || '',
            });
            return sendJson(res, 200, result, origin, null, reqHost);
          } catch (chatErr) {
            const statusCode = Number(chatErr?.statusCode) || 500;
            return sendJson(res, statusCode, { error: chatErr?.message || 'Sohbet yanıtı üretilemedi' }, origin, null, reqHost);
          }
        }
      }

      // -----------------------------------------------------------------------
      // HTTP MCP Endpoint
      // -----------------------------------------------------------------------
      if (req.method === 'POST' && pathname === '/mcp') {
        const rpcReq = await readJsonBody(req);
        const rpcRes = await handleMcpJsonRpc(brain, rpcReq);
        if (rpcRes === null) {
          setCorsHeaders(res, origin);
          res.writeHead(204);
          res.end();
          return;
        }
        return sendJson(res, 200, rpcRes, origin);
      }

      // -----------------------------------------------------------------------
      // Static Files (public/)
      // -----------------------------------------------------------------------
      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        const targetRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, targetRel);
        if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-cache',
          });
          fs.createReadStream(resolved).pipe(res);
          return;
        }
      }

      return sendJson(res, 404, { error: 'Endpoint bulunamadı' }, origin);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return undefined;
      }
      const statusCode = err && err.statusCode ? err.statusCode : 500;
      // The rest of an oversized upload is not read, so the connection cannot be reused.
      const headers = statusCode === 413 ? { Connection: 'close' } : null;
      return sendJson(res, statusCode, { error: err && err.message ? err.message : String(err) }, origin, headers, reqHost);
    }
  });

  /**
   * Closes the server even while app windows are open: their live-update streams never end
   * on their own, so a plain server.close() would wait for them forever.
   * @returns {Promise<void>}
   */
  server.closeGracefully = () => new Promise((resolve) => {
    server.close(() => resolve());
    for (const c of sseClients) {
      try { c.end(); } catch { /* ignore */ }
    }
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 700).unref();
  });

  async function stopAndExit() {
    await server.closeGracefully();
    reminders.stop();
    cloudSync.stop();
    if (mysqlStore) {
      try { await mysqlStore.stop(); } catch { /* ignore */ }
    }
    brain.stop();
    process.exit(0);
  }

  server.on('close', () => {
    assistantAgent.stopAll();
    brain.events.removeListener('change', onBrainChange);
    brain.events.removeListener('reminder', onBrainChange);
    reminders.stop();
    for (const c of sseClients) {
      try { c.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
  });

  return server;
}

function startServer() {
  const rootDir = path.resolve(__dirname, '..');
  if (process.env.OMNIBASE_DATA_HOME) {
    loadEnvFile(path.resolve(process.env.OMNIBASE_DATA_HOME));
  }
  loadEnvFile(rootDir);

  const brain = new BrainEngine({ rootDir });
  brain.init();
  brain.startWatcher();
  brain.semantic.start();

  const mysqlStore = new MySqlSyncStore(brain, process.env);
  const cloudSync = new CloudSyncClient(brain, { env: process.env });
  cloudSync.start();
  const authConfig = getAuthConfig(process.env);

  const port = Number(process.env.PORT || 3847);
  const host = String(process.env.HOST || '127.0.0.1').trim();
  const reminders = new ReminderService(brain, {
    notify: (title, body) => notifyDesktop(title, body, {
      url: `http://127.0.0.1:${port}/`,
      iconPath: path.join(rootDir, 'public', 'icon-192.png'),
    }),
  });
  reminders.start();
  const server = createBrainServer(brain, { mysqlStore, cloudSync, authConfig, reminders });

  mysqlStore.init().catch((err) => {
    console.warn(`[OmniBase MySQL] Başlatma uyarısı: ${err && err.message ? err.message : err}`);
  });

  server.listen(port, host, () => {
    console.log(`OmniBase çalışıyor: http://${host}:${port}`);
    console.log(`Obsidian Vault Dizini: ${brain.vaultDir}`);
    console.log(`Veritabanı Modu: ${mysqlStore.mode}${cloudSync.isConfigured() ? ` | Bulut Yedek: ${cloudSync.url}` : ''}${authConfig.enabled ? ' | Oturum Koruması: AKTİF' : ''}`);
  });

  const shutdown = async () => {
    await server.closeGracefully();
    cloudSync.stop();
    try { await mysqlStore.stop(); } catch { /* ignore */ }
    brain.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, brain, mysqlStore, cloudSync };
}

if (require.main === module) {
  startServer();
}

module.exports = {
  createBrainServer,
  isOriginAllowed,
  isHostAllowed,
  startServer,
};
