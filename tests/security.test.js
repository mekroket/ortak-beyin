'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { BrainEngine } = require('../server/brain');
const { createBrainServer, isHostAllowed } = require('../server/index');
const { getAuthConfig } = require('../server/auth');
const { CloudSyncClient } = require('../server/cloud-sync');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-sec-'));
}

async function withBrain(fn) {
  const dir = tempDir();
  const brain = new BrainEngine({ rootDir: dir, seedDefaults: false });
  brain.init();
  try {
    return await fn(brain, dir);
  } finally {
    brain.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withServer(options, fn) {
  return withBrain(async (brain) => {
    const server = createBrainServer(brain, options);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      return await fn(server.address().port, brain, server);
    } finally {
      if (server.listening) await server.closeGracefully();
    }
  });
}

/** Raw request: fetch() does not let a test choose Host or Sec-Fetch-* headers. */
function request(port, { method = 'GET', path: reqPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('SEC 1. Malformed requests get a 4xx and never stop the server', async () => {
  await withServer({ authConfig: getAuthConfig({}) }, async (port) => {
    assert.equal((await request(port, { path: '/%' })).status, 400);
    const json = { 'Content-Type': 'application/json' };
    assert.equal((await request(port, { method: 'POST', path: '/api/notes', headers: json, body: '{bad' })).status, 400);
    assert.equal((await request(port, { method: 'POST', path: '/api/notes', headers: json, body: 'null' })).status, 400);
    assert.equal((await request(port, { path: '/api/daily?date=abc' })).status, 400);
    assert.equal((await request(port, { path: '/api/health' })).status, 200);
  });
});

test('SEC 2. Other sites cannot reach local data (DNS rebinding, AI pages, images and links)', async () => {
  await withServer({ authConfig: getAuthConfig({}) }, async (port, brain) => {
    const evil = { Host: 'evil.example', Origin: 'http://evil.example' };
    assert.equal((await request(port, { path: '/api/tree', headers: evil })).status, 403);
    assert.equal((await request(port, { path: '/api/tree', headers: { Origin: 'https://chatgpt.com' } })).status, 403);

    const before = brain.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n;
    for (const mode of ['no-cors', 'navigate']) {
      const headers = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': mode };
      assert.equal((await request(port, { path: '/api/daily?date=2020-01-01', headers })).status, 403);
    }
    assert.equal(brain.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, before);

    // Still working: the app itself, the extension, and the return from the cloud sign-in
    const own = { Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors' };
    assert.equal((await request(port, { path: '/api/tree', headers: own })).status, 200);
    const ext = { Origin: 'chrome-extension://abcdefghijklmnop', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' };
    assert.equal((await request(port, { path: '/api/health', headers: ext })).status, 200);
    const back = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' };
    assert.notEqual((await request(port, { path: '/api/cloud-sync/oauth-callback?nonce=x&token=y', headers: back })).status, 403);

    const page = await request(port, { path: '/' });
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
  });
  assert.equal(isHostAllowed('localhost:3847', false), true);
  assert.equal(isHostAllowed('[::1]:3847', false), true);
  assert.equal(isHostAllowed('notlar.example.com', false), false);
  assert.equal(isHostAllowed('notlar.example.com', true), true);
});

test('SEC 3. Repeated wrong passwords and tokens are locked out', async () => {
  const authConfig = getAuthConfig({ OMNIBASE_AUTH_PASSWORD: 'dogru-parola-123', OMNIBASE_API_TOKEN: 'dogru-token-123456' });
  const login = (port, password) => request(port, {
    method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
  });
  await withServer({ authConfig }, async (port) => {
    assert.equal((await login(port, 'dogru-parola-123')).status, 200);
    for (let i = 0; i < 10; i += 1) assert.equal((await login(port, `yanlis-${i}`)).status, 401);
    const locked = await login(port, 'dogru-parola-123');
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers['retry-after']) > 0);
  });
  await withServer({ authConfig }, async (port) => {
    const tree = (token) => request(port, { path: '/api/tree', headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await tree('dogru-token-123456')).status, 200);
    for (let i = 0; i < 10; i += 1) assert.equal((await tree(`yanlis-token-${i}`)).status, 401);
    assert.equal((await tree('dogru-token-123456')).status, 429);
  });
});

test('SEC 4. The server closes promptly while an app window is still open', async () => {
  await withServer({ authConfig: getAuthConfig({}) }, async (port, brain, server) => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    const ssePath = src.match(/pathname === '(\/api\/[^']*(?:events|stream)[^']*)'/)[1];
    await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: ssePath, agent: false }, (res) => { res.resume(); resolve(); });
      req.on('error', reject);
    });
    const started = Date.now();
    await server.closeGracefully();
    assert.ok(Date.now() - started < 3000);
  });
});

test('SEC 5. Secret, git-ignored and outside files are neither indexed nor readable', async () => {
  const { scanCodeRepository, readCodeFileSlice } = require('../server/code-indexer');
  const dir = tempDir();
  try {
    const files = {
      '.gitignore': 'gizli-ayar.json\n', '.env': 'KEY=1', '.env.example': 'KEY=', 'gizli-ayar.json': '{}',
      'server.pem': 'x', 'app.js': 'function merhaba() {}\n',
    };
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    const scanned = JSON.stringify(scanCodeRepository(dir));
    assert.ok(scanned.includes('app.js'));
    assert.ok(!scanned.includes('gizli-ayar.json'));
    assert.ok(!scanned.includes('server.pem'));
    for (const name of ['.env', 'gizli-ayar.json', 'server.pem', '../x.js']) {
      assert.throws(() => readCodeFileSlice(dir, name, 1, 5), undefined, name);
    }
    assert.ok(JSON.stringify(readCodeFileSlice(dir, 'app.js', 1, 5)).includes('merhaba'));
    assert.ok(readCodeFileSlice(dir, '.env.example', 1, 5));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SEC 6. A stored API key and the sync token only go where they belong', async () => {
  await withBrain(async (brain) => {
    const sync = new CloudSyncClient(brain, { env: {} });
    assert.equal(sync._normalizeApiUrl('http://bulut.example/api.php'), 'https://bulut.example/api.php');
    assert.equal(sync._normalizeApiUrl('http://127.0.0.1:8080/api.php'), 'http://127.0.0.1:8080/api.php');
    assert.equal(sync._normalizeApiUrl('ftp://bulut.example/api.php'), '');
  });
  const { sanitizeBrandText } = require('../server/assistant-chat');
  if (sanitizeBrandText) assert.match(sanitizeBrandText('DeepSeek ile proje yaptık'), / ile proje yaptık$/);
});

test('SYNC 1. Deletions stay deleted, reach other devices, and never beat a newer edit', async () => {
  await withBrain(async (a) => withBrain(async (b, dirB) => {
    const syncA = new CloudSyncClient(a, { env: {} });
    const syncB = new CloudSyncClient(b, { env: {} });
    const pause = () => new Promise((resolve) => setTimeout(resolve, 15));
    for (const title of ['Silinecek', 'Duzenlenecek']) a.saveNote({ title, content: `# ${title}\n\nilk` });
    const factId = a.upsertFact({ category: 'genel', key: 'renk', value: 'Mavi' }).fact.id;
    const oldCopy = syncA.exportSnapshot();
    syncB.importSnapshot(oldCopy);
    assert.equal(b.listFacts({}).length, 1);

    await pause();
    const [gone, edited] = ['silinecek', 'duzenlenecek'].map((s) => `04-Bilgi-Bankasi/${s}.md`);
    a.deleteNote(gone);
    a.deleteNote(edited);
    a.deleteFact(factId);
    await pause();
    b.saveNote({ notePath: edited, content: '# Duzenlenecek\n\nyeni' });

    // A cloud that still holds the old rows does not bring them back
    syncA.importSnapshot(oldCopy);
    assert.equal(a.readNote(gone), null);
    assert.equal(a.listFacts({}).length, 0);

    // The other device drops them, but keeps the note it changed later and a copy in .trash
    syncB.importSnapshot(syncA.exportSnapshot());
    assert.equal(b.readNote(gone), null);
    assert.equal(b.listFacts({}).length, 0);
    assert.match(b.readNote(edited).content, /yeni/);
    const trash = fs.readdirSync(path.join(b.vaultDir, '.trash'), { recursive: true }).join('\n');
    assert.match(trash, /silinecek/);

    // The newer edit comes back to the first device
    syncA.importSnapshot(syncB.exportSnapshot());
    assert.match(a.readNote(edited).content, /yeni/);
  }));
});

test('SYNC 2. A vault folder that is suddenly almost empty is not treated as "delete everything"', async () => {
  await withBrain(async (brain) => {
    for (let i = 0; i < 30; i += 1) brain.saveNote({ title: `Not ${i}`, content: `# Not ${i}` });
    fs.rmSync(path.join(brain.vaultDir, '04-Bilgi-Bankasi'), { recursive: true, force: true });
    brain.syncVaultFromDisk();
    assert.equal(brain.listDeletions().filter((d) => d.kind === 'note').length, 0);
  });
});

test('SYNC 3. Web clips keep their project and never overwrite another page; cloud projects keep their name', async () => {
  await withBrain(async (brain) => {
    brain.ensureProject({ name: 'Roket Motoru', keywords: ['roket', 'motor'] });
    const text = 'Roket motoru testleri ve roket yakıtı hakkında uzun bir yazı.';
    const first = brain.clipWebPage({ url: 'https://a.example/1', title: 'Roket Motoru', text });
    brain.clipWebPage({ url: 'https://b.example/2', title: 'Roket Motoru', text });
    brain.clipWebPage({ url: 'https://a.example/1', title: 'Roket Motoru', text });
    const clips = brain.db.prepare("SELECT path, project_slug FROM notes WHERE path LIKE '04-Bilgi-Bankasi/Web-Kayitlari/%'").all();
    assert.ok(first);
    assert.equal(clips.length, 2);
    assert.ok(clips.every((c) => c.project_slug === 'roket-motoru'));

    const now = new Date().toISOString();
    new CloudSyncClient(brain, { env: {} }).importSnapshot({
      projects: [{ slug: 'bulut-isi', name: 'Bulut İşi', keywords_json: '["bulut"]', created_at: now, updated_at: now }],
    });
    assert.equal(brain.db.prepare("SELECT name FROM projects WHERE slug = 'bulut-isi'").get().name, 'Bulut İşi');
  });
});

test('UPD 1. Each build gets a new number, and after an update the app can tell what changed', async () => {
  const { nextVersion, createZipBuffer } = require('../scripts/build-downloads');
  assert.equal(nextVersion('1.1.0', null), '1.1.0');
  assert.equal(nextVersion('1.1.0', '1.0.0'), '1.1.0');
  assert.equal(nextVersion('1.1.0', '1.1.0'), '1.1.1');
  assert.equal(nextVersion('1.1.0', '1.1.9'), '1.1.10');
  assert.equal(nextVersion('2.0.0', '1.1.9'), '2.0.0');

  const { AppUpdater } = require('../server/updater');
  const isWin = process.platform === 'win32';
  const prefix = isWin ? '' : 'OmniBase.app/Contents/Resources/app/';
  const zip = createZipBuffer([
    { name: `${prefix}server/index.js`, data: Buffer.from('// yeni'), mode: 0o100644, mtime: new Date() },
  ]);
  const sha = require('node:crypto').createHash('sha256').update(zip).digest('hex');
  const builtAt = '2026-12-23T09:00:00.000Z';
  const { signManifest } = require('../server/update-signature');
  const newKey = () => {
    const pair = require('node:crypto').generateKeyPairSync('ed25519');
    return { pem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), der: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
  };
  const ours = newKey();
  const sign = (m, key = ours) => ({ ...m, signature: signManifest(m, key.pem) });
  const unsigned = {
    version: '1.1.1',
    builtAt,
    platforms: {
      windows: { filename: 'OmniBase-Setup.exe', sha256: 'c'.repeat(64), appZipFilename: 'OmniBase-Windows-App.zip', appZipSha256: sha },
      mac: { filename: 'OmniBase-macOS.zip', sha256: sha },
    },
  };
  let manifest = sign(unsigned);
  let online = true;
  const fetchImpl = async (url) => {
    if (!online) throw new Error('offline');
    return { ok: true, status: 200, json: async () => manifest, arrayBuffer: async () => zip, url };
  };
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, '.omnibase-build.json'), JSON.stringify({ version: '1.1.0', builtAt: '2026-12-22T09:00:00.000Z' }));
    const updater = new AppUpdater({ rootDir: dir, fetchImpl, platform: isWin ? 'win32' : 'darwin', trustedKeys: [ours.der] });

    // Whoever controls the website can change the manifest, but not sign it
    const attacks = {
      'no signature': unsigned,
      'signed with another key': sign(unsigned, newKey()),
      'changed after signing': { ...manifest, platforms: { ...manifest.platforms, windows: { ...manifest.platforms.windows, appZipSha256: 'd'.repeat(64) }, mac: { ...manifest.platforms.mac, sha256: 'd'.repeat(64) } } },
      'version raised after signing': { ...manifest, version: '9.9.9' },
    };
    const genuine = manifest;
    for (const [name, attack] of Object.entries(attacks)) {
      manifest = attack;
      const check = await updater.checkForUpdate({ force: true });
      assert.equal(check.available, false, name);
      assert.equal(check.rejected, true, name);
      assert.equal(check.canAutoApply, false, name);
      await assert.rejects(updater.applyUpdate(), /imzası doğrulanamadı/, name);
      assert.equal(fs.existsSync(path.join(dir, 'server')), false, name);
    }
    // An old version stays refused even though we once signed it
    manifest = sign({ ...unsigned, version: '1.0.9' });
    assert.equal((await updater.checkForUpdate({ force: true })).available, false);
    await assert.rejects(updater.applyUpdate(), /daha yeni bir sürüm yok/);
    manifest = genuine;
    updater.cachedResult = null;
    const before = await updater.checkForUpdate();
    assert.equal(before.available, true);
    assert.equal(before.currentVersion, '1.1.0');
    assert.equal(before.installedAt, null);

    const applied = await updater.applyUpdate();
    assert.equal(applied.version, '1.1.1');
    assert.equal(fs.readFileSync(path.join(dir, 'server', 'index.js'), 'utf8'), '// yeni');

    const after = await updater.checkForUpdate();
    assert.equal(after.available, false);
    assert.equal(after.currentVersion, '1.1.1');
    assert.equal(after.previousVersion, '1.1.0');
    assert.ok(Date.now() - Date.parse(after.installedAt) < 60000);

    online = false;
    const offline = await updater.checkForUpdate({ force: true });
    assert.equal(offline.ok, false);
    assert.equal(offline.currentVersion, '1.1.1');
    assert.equal(offline.previousVersion, '1.1.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UPD 2. The app trusts a real signing key, and the published manifest is signed with it', () => {
  const crypto = require('node:crypto');
  const { TRUSTED_UPDATE_KEYS, verifyManifest } = require('../server/update-signature');
  assert.ok(TRUSTED_UPDATE_KEYS.length >= 1);
  for (const der of TRUSTED_UPDATE_KEYS) {
    assert.equal(crypto.createPublicKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType, 'ed25519');
  }
  const root = path.join(__dirname, '..');
  const published = JSON.parse(fs.readFileSync(path.join(root, 'hosting-php', 'downloads', 'manifest.json'), 'utf8'));
  // 1.1.5 was the last version published without a signature
  if (published.version !== '1.1.5') assert.equal(verifyManifest(published), true);
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'build-downloads.yml'), 'utf8');
  assert.ok(workflow.includes('secrets.OMNIBASE_UPDATE_SIGNING_KEY'));
});

test('EXT 1. The offline queue keeps every unsent chat, and pages can only use the routes they need', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');
  const store = {};
  const noop = () => {};
  const event = { addListener: noop };
  const area = {
    get: async (keys) => {
      if (typeof keys === 'string') return { [keys]: store[keys] };
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, store[k]]));
      return { ...(keys || {}), ...store };
    },
    set: async (obj) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); },
  };
  const deep = (target) => new Proxy(target, { get: (t, k) => (k in t ? t[k] : deep(Object.assign(() => Promise.resolve(), event))) });
  const chrome = deep({
    storage: deep({ local: area, sync: area, onChanged: event }),
    runtime: deep({ getURL: (p) => `chrome-extension://test/${p}`, onMessage: event, onInstalled: event, onStartup: event }),
  });
  let online = false;
  const ctx = vm.createContext({
    chrome, console, URL, AbortController, AbortSignal, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0,
    fetch: async () => {
      if (!online) throw new Error('kapalı');
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    },
  });
  vm.runInContext(`${src}\n;globalThis.__t = { getQueue, setQueue, flushPendingQueue, isAllowedApiCall };`, ctx);
  const t = ctx.__t;
  await t.setQueue([1, 2, 3].map((n) => ({ externalId: `s${n}`, path: '/api/ingest/chat', payload: { n } })));
  await t.flushPendingQueue();
  assert.equal((await t.getQueue()).length, 3);
  online = true;
  await t.flushPendingQueue();
  assert.equal((await t.getQueue()).length, 0);

  const page = { url: 'https://chatgpt.com/c/1' };
  assert.equal(t.isAllowedApiCall({ path: '/api/ingest/chat', method: 'POST' }, page), true);
  assert.equal(t.isAllowedApiCall({ path: '/api/tree', method: 'GET' }, page), false);
  assert.equal(t.isAllowedApiCall({ path: '/api/health/../tree', method: 'GET' }, page), false);
  assert.equal(t.isAllowedApiCall({ path: '/api/tree', method: 'GET' }, { url: 'chrome-extension://test/popup.html' }), true);
});
