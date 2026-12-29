'use strict';

/**
 * Internet access for the assistant.
 *
 * Every address is checked after its name is resolved, so a web page cannot steer the assistant to this
 * computer or the home network. A page that needs JavaScript is drawn by the installed Chrome/Edge without
 * a window and with an empty profile; all its traffic goes through the same check.
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dns = require('node:dns');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { findDesktopRuntime } = require('../desktop/launch-app');

const USER_AGENT = 'Mozilla/5.0 (compatible; OmniBase assistant)';
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

class WebError extends Error {}

const blocked = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(ip, bits, 'ipv6');

function isPrivateAddress(ip) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const address = mapped ? mapped[1] : ip;
  const family = net.isIP(address);
  if (!family) return true;
  if (family === 6 && /^::ffff:/i.test(address)) return true;
  return blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** dns.lookup that refuses private addresses; the connection then uses exactly the address checked here */
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const open = addresses.filter((a) => !isPrivateAddress(a.address));
    if (!open.length) return callback(new WebError('Bu adres yerel ağa ait; güvenlik için açılmıyor.'));
    if (options.all) return callback(null, open);
    return callback(null, open[0].address, open[0].family);
  });
}

function checkUrl(raw) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { throw new WebError('Geçersiz web adresi. https:// ile başlayan tam adres gerekli.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new WebError('Yalnızca http ve https adresleri açılabilir.');
  if (url.username || url.password) throw new WebError('Kullanıcı adı veya şifre içeren adresler açılmaz.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && isPrivateAddress(host)) throw new WebError('Bu adres yerel ağa ait; güvenlik için açılmıyor.');
  if (url.href.length > 4000) throw new WebError('Web adresi çok uzun.');
  return url;
}

function requestOnce(url, { method, headers, body, maxBytes, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method, headers, lookup: guardedLookup, signal }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { req.destroy(new WebError(`Dosya çok büyük (sınır ${Math.round(maxBytes / 1048576)} MB).`)); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        let buffer = Buffer.concat(chunks);
        const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          const opts = { maxOutputLength: maxBytes };
          if (encoding === 'gzip') buffer = zlib.gunzipSync(buffer, opts);
          else if (encoding === 'br') buffer = zlib.brotliDecompressSync(buffer, opts);
          else if (encoding === 'deflate') buffer = zlib.inflateSync(buffer, opts);
        } catch { return reject(new WebError('Sayfanın içeriği açılamadı.')); }
        return resolve({ status: res.statusCode, headers: res.headers, buffer, url: url.href });
      });
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new WebError('Site zamanında yanıt vermedi.')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** One web request with redirects; extra headers (keys) stay with the host they were meant for */
async function webRequest(rawUrl, { method = 'GET', headers = {}, body = null, maxBytes = MAX_PAGE_BYTES, signal, timeoutMs = 30000 } = {}) {
  let url = checkUrl(rawUrl);
  let extra = headers;
  for (let hop = 0; hop < 7; hop++) {
    let res;
    try {
      res = await requestOnce(url, { method, body, maxBytes, signal, timeoutMs, headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'gzip, br', 'Accept-Language': 'tr,en;q=0.8', Accept: '*/*', ...extra } });
    } catch (err) {
      if (err instanceof WebError || (signal && signal.aborted)) throw err;
      throw new WebError(`${url.hostname} adresine ulaşılamadı (${err.code || err.message}).`);
    }
    if (![301, 302, 303, 307, 308].includes(res.status) || !res.headers.location) return res;
    if (method !== 'GET') throw new WebError('Site isteği başka bir adrese yönlendirdi.');
    const next = checkUrl(new URL(res.headers.location, url).href);
    if (next.origin !== url.origin) extra = {};
    url = next;
  }
  throw new WebError('Site çok fazla yönlendirme yaptı.');
}

async function webJson(url, options) {
  const res = await webRequest(url, options);
  let data = null;
  try { data = JSON.parse(res.buffer.toString('utf8')); } catch { /* handled below */ }
  if (res.status >= 400 || data === null) {
    const detail = data && (data.message || data.error);
    const err = new WebError(`${new URL(url).hostname} yanıtı: HTTP ${res.status}${typeof detail === 'string' ? ` ${detail.slice(0, 200)}` : ''}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// HTML to text
// ---------------------------------------------------------------------------
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©', middot: '·', bull: '•', laquo: '«', raquo: '»', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
function decodeEntities(s) {
  return s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, d, h, n) => {
    if (n) return NAMED[n.toLowerCase()] ?? m;
    const code = d ? Number(d) : parseInt(h, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

function htmlToText(html, baseUrl = '') {
  const title = decodeEntities(((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '').replace(/\s+/g, ' ')).trim();
  let body = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|svg|template|iframe|head|title)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const main = /<(main|article)\b[\s\S]*<\/\1>/i.exec(body);
  if (main && main[0].length > 1500) body = main[0];
  body = body.replace(/<(nav|footer|aside|form)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const text = decodeEntities(body
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, inner) => {
      const label = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (!label) return ' ';
      let full = '';
      try { full = new URL(decodeEntities(href), baseUrl || undefined).href; } catch { return label; }
      return /^https?:/.test(full) && full.length < 300 ? `[${label}](${full})` : label;
    })
    .replace(/<h([1-6])\b[^>]*>/gi, (m, n) => `\n\n${'#'.repeat(Number(n))} `)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/t[dh]>\s*<t[dh]\b[^>]*>/gi, ' | ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|section|article|tr|table|ul|ol|h[1-6]|pre|blockquote|dl|dt|dd|header)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\r\f\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

function decodePage(res) {
  const head = res.buffer.subarray(0, 2048).toString('latin1');
  const charset = (/charset=["']?([\w-]+)/i.exec(String(res.headers['content-type'] || '')) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1] || 'utf-8';
  try { return new TextDecoder(charset).decode(res.buffer); } catch { return res.buffer.toString('utf8'); }
}

// ---------------------------------------------------------------------------
// Browser without a window
// ---------------------------------------------------------------------------
/** The browser's only way out: a local proxy that applies the address check to everything a page loads */
function startGuardProxy() {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let url;
    try { url = checkUrl(req.url); } catch { res.writeHead(403); res.end(); return; }
    const out = http.request(url, { method: req.method, headers: req.headers, lookup: guardedLookup, agent: false }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    out.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.on('connect', (req, client, head) => {
    client.on('error', () => {});
    let target;
    try { target = checkUrl(`https://${req.url}`); } catch { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const up = net.connect({ host: target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port) || 443, lookup: guardedLookup }, () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    sockets.add(up);
    up.on('close', () => { sockets.delete(up); client.destroy(); });
    up.on('error', () => client.destroy());
    client.on('close', () => up.destroy());
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => { for (const s of sockets) s.destroy(); server.close(); } }));
  });
}

async function runBrowser(args, { online = false, signal, timeoutMs = 40000 } = {}) {
  const bin = findDesktopRuntime();
  if (!bin) throw new WebError('Bu işlem için bilgisayarda Chrome, Edge veya Brave kurulu olmalı.');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-web-'));
  const proxy = online ? await startGuardProxy() : null;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(bin, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update', '--mute-audio', '--deny-permission-prompts',
        `--user-data-dir=${profile}`,
        ...(proxy ? [`--proxy-server=http://127.0.0.1:${proxy.port}`, '--proxy-bypass-list=<-loopback>', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] : ['--host-resolver-rules=MAP * ~NOTFOUND']),
        ...args,
      ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const out = [];
      let size = 0;
      let failure = null;
      const stop = (err) => { failure = failure || err; child.kill('SIGKILL'); };
      const timer = setTimeout(() => stop(new WebError('Tarayıcı sayfayı zamanında açamadı.')), timeoutMs);
      const onAbort = () => stop(signal.reason);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d) => { size += d.length; if (size > 4 * MAX_PAGE_BYTES) stop(new WebError('Sayfa çok büyük.')); else out.push(d); });
      child.on('error', (err) => { failure = failure || new WebError(`Tarayıcı başlatılamadı: ${err.message}`); });
      child.on('close', () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (failure) reject(failure); else resolve(Buffer.concat(out).toString('utf8'));
      });
    });
  } finally {
    if (proxy) proxy.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** The page as the browser shows it after its scripts ran */
async function renderPage(rawUrl, { signal } = {}) {
  const url = checkUrl(rawUrl);
  const html = await runBrowser(['--virtual-time-budget=8000', '--dump-dom', url.href], { online: true, signal });
  return { html, url: url.href };
}

async function withTempFile(content, ext, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-doc-'));
  try {
    const input = path.join(dir, `in.${ext}`);
    fs.writeFileSync(input, content);
    return await fn(input, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function htmlToPdf(html, { signal } = {}) {
  return withTempFile(html, 'html', async (input, dir) => {
    const out = path.join(dir, 'out.pdf');
    await runBrowser([`--print-to-pdf=${out}`, '--no-pdf-header-footer', `file://${input}`], { signal });
    if (!fs.existsSync(out)) throw new WebError('PDF oluşturulamadı.');
    return fs.readFileSync(out);
  });
}

function svgToPng(svg, width, height, { signal } = {}) {
  return withTempFile(`<!DOCTYPE html><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;background:#fff}svg{display:block}</style>${svg}`, 'html', async (input, dir) => {
    const out = path.join(dir, 'out.png');
    await runBrowser([`--screenshot=${out}`, `--window-size=${width},${height}`, '--force-device-scale-factor=2', '--hide-scrollbars', `file://${input}`], { signal });
    if (!fs.existsSync(out)) throw new WebError('Görsel oluşturulamadı.');
    return fs.readFileSync(out);
  });
}

/** Opens an address in the user's own browser window */
function openInBrowser(rawUrl) {
  const url = checkUrl(rawUrl).href;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
  return url;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------
async function webSearch(query, { keys = {}, request = webRequest, signal } = {}) {
  const json = async (url, options) => JSON.parse((await request(url, { ...options, signal })).buffer.toString('utf8'));
  if (keys.tavily) {
    const data = await json('https://api.tavily.com/search', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keys.tavily}` }, body: JSON.stringify({ query, max_results: 8 }) });
    if (Array.isArray(data.results)) return { engine: 'Tavily', results: data.results.map((r) => ({ title: r.title, url: r.url, snippet: String(r.content || '').slice(0, 300) })) };
  }
  if (keys.brave) {
    const data = await json(`https://api.search.brave.com/res/v1/web/search?count=8&q=${encodeURIComponent(query)}`, { headers: { 'X-Subscription-Token': keys.brave } });
    if (data.web) return { engine: 'Brave', results: (data.web.results || []).map((r) => ({ title: r.title, url: r.url, snippet: decodeEntities(String(r.description || '').replace(/<[^>]+>/g, '')).slice(0, 300) })) };
  }
  let note = '';
  try {
    const res = await request(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, { signal });
    const html = res.buffer.toString('utf8');
    const clean = (s) => decodeEntities(String(s || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    const results = [];
    for (const part of html.split(/<div[^>]+class="[^"]*\bresult\b/).slice(1)) {
      const link = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(part);
      if (!link) continue;
      const href = decodeEntities(link[1]);
      const target = /[?&]uddg=([^&]+)/.exec(href);
      const url = target ? decodeURIComponent(target[1]) : href;
      if (!/^https?:/.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue; // ads
      results.push({ title: clean(link[2]), url, snippet: clean((/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(part) || [])[1]).slice(0, 300) });
      if (results.length >= 8) break;
    }
    if (results.length) return { engine: 'DuckDuckGo', results };
    note = /anomaly|captcha|challenge/i.test(html) ? 'DuckDuckGo robot doğrulaması istedi, geçilmedi.' : 'DuckDuckGo sonuç vermedi.';
  } catch (err) {
    if (signal && signal.aborted) throw err;
    note = err.message;
  }
  const lang = /[çğıöşü]/i.test(query) ? 'tr' : 'en';
  const wiki = await json(`https://${lang}.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=6&srsearch=${encodeURIComponent(query)}`);
  return {
    engine: 'Wikipedia',
    note: `${note} Yalnızca Vikipedi arandı. Daha sağlam arama için Ayarlar > Bağlantılar bölümüne ücretsiz bir Tavily veya Brave anahtarı eklenebilir.`,
    results: ((wiki.query && wiki.query.search) || []).map((r) => ({ title: r.title, url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`, snippet: decodeEntities(r.snippet.replace(/<[^>]+>/g, '')).slice(0, 300) })),
  };
}

module.exports = { WebError, isPrivateAddress, checkUrl, webRequest, webJson, webSearch, htmlToText, decodePage, renderPage, htmlToPdf, svgToPng, openInBrowser };
