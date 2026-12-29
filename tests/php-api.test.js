'use strict';

// Runs hosting-php/api.php for real, against an empty MySQL database. Needs PHP, so it is skipped unless
// OMNIBASE_PHP_TEST_DB names a throw-away database (GitHub Actions sets it, see .github/workflows/tests.yml).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');

const dbName = process.env.OMNIBASE_PHP_TEST_DB || '';

test('PHP cloud API: isolation, deletions, stale devices, Google linking and sign-up limit', { skip: !dbName && 'OMNIBASE_PHP_TEST_DB is not set' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-php-'));

  // Stand-in for Google's two endpoints
  let googleProfile = {};
  const google = http.createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/token' ? { access_token: 'x' } : googleProfile));
  });
  await new Promise((resolve) => google.listen(0, '127.0.0.1', resolve));
  const googleBase = `http://127.0.0.1:${google.address().port}`;

  const source = fs.readFileSync(path.join(__dirname, '..', 'hosting-php', 'api.php'), 'utf8');
  const patched = source
    .replace('https://oauth2.googleapis.com/token', `${googleBase}/token`)
    .replace('https://openidconnect.googleapis.com/v1/userinfo', `${googleBase}/userinfo`);
  assert.equal(patched.includes('googleapis.com/token'), false);
  fs.writeFileSync(path.join(dir, 'api.php'), patched);

  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${port}`;
  const q = (v) => `'${String(v).replace(/[\\']/g, '\\$&')}'`;
  fs.writeFileSync(path.join(dir, 'config.php'), `<?php return [
    'domain' => '127.0.0.1', 'base_url' => ${q(base)},
    'db' => ['host' => ${q(process.env.OMNIBASE_PHP_TEST_DB_HOST || '127.0.0.1')}, 'port' => ${Number(process.env.OMNIBASE_PHP_TEST_DB_PORT) || 3306}, 'name' => ${q(dbName)},
             'user' => ${q(process.env.OMNIBASE_PHP_TEST_DB_USER || 'root')}, 'pass' => ${q(process.env.OMNIBASE_PHP_TEST_DB_PASS || '')}],
    'owner_email' => 'owner@example.com', 'owner_name' => 'Owner', 'auth_password' => 'owner-password-1',
    'sync_token' => 'owner-token-for-tests-only', 'session_secret' => 'secret-for-tests-only',
    'admin_emails' => ['Boss@example.com'],
    'google_client_id' => 'test-client', 'google_client_secret' => 'test-secret',
  ];`);

  const php = spawn('php', ['-d', 'display_errors=stderr', '-S', `127.0.0.1:${port}`, '-t', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
  let phpLog = '';
  php.stderr.on('data', (c) => { phpLog += c; });

  const api = async (route, { method = 'GET', token, cookie, csrf, body, query = '' } = {}) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${base}/api.php?route=${route}${query}`, { method, headers, body: body && JSON.stringify(body), redirect: 'manual' });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { /* redirect */ }
    const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0]).filter((c) => !/=(deleted)?$/.test(c)); // like a browser, drop cookies that were cleared
    return { status: res.status, data, cookie: cookies.join('; '), location: res.headers.get('location') || '' };
  };
  const tokenOf = async (cookie) => {
    const res = await api('auth/desktop-pair', { cookie, query: '&port=3847&nonce=0123456789abcdef0123' });
    return new URL(res.location).searchParams.get('token');
  };
  const googleLogin = async (profile) => {
    googleProfile = profile;
    const start = await api('auth/google-start');
    const state = new URL(start.location).searchParams.get('state');
    return api('auth/google-callback', { cookie: start.cookie, query: `&code=abc&state=${state}` });
  };
  const at = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();

  try {
    for (let i = 0; i < 50; i += 1) {
      try { await fetch(`${base}/api.php?route=health`); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.equal((await api('health')).status, 200, phpLog);

    const reg = await api('auth/register', { method: 'POST', body: { name: 'Ayse Test', email: 'ayse@example.com', password: 'parola-12345' } });
    assert.equal(reg.status, 200, JSON.stringify(reg.data) + phpLog);
    const session = { cookie: reg.cookie, csrf: reg.data.csrfToken };
    const token = await tokenOf(reg.cookie);
    assert.ok(token && token.startsWith('ob_sync_'));
    const push = (body, t = token) => api('sync/push', { method: 'POST', token: t, body });
    const pull = async (t = token) => (await api('sync/pull', { token: t })).data;

    // Upload, then an older device must not overwrite newer data
    const note = (p, content, updated) => ({ rel_path: p, title: p, content, updated_at: updated, content_hash: 'h' });
    const conv = (title, updated) => ({ id: 'c1', source_ai: 'chatgpt', title, messages: [], created_at: at(-900), updated_at: updated });
    const first = await push({
      notes: [note('a.md', 'eski', at(-600)), note('b.md', 'kalacak', at(-600))],
      facts: [{ id: 'f1', category: 'genel', fact_key: 'renk', value: 'mavi', created_at: at(-600), updated_at: at(-600) }],
      conversations: [conv('yeni', at(-100))],
      codeCheckpoints: [{ id: 'cp1', project_slug: 'p', summary: 's', created_at: at(-600) }],
    });
    assert.equal(first.status, 200, JSON.stringify(first.data) + phpLog);
    await push({ conversations: [conv('eski', at(-500))] });
    let state = await pull();
    assert.equal(state.conversations[0].title, 'yeni');
    assert.equal(state.notes.length, 2);

    // Another account sees nothing of it and cannot delete it
    assert.equal((await pull('owner-token-for-tests-only')).notes.length, 0);
    await push({ deletions: [{ kind: 'note', id: 'b.md', deleted_at: at(0) }] }, 'owner-token-for-tests-only');

    // Deletions: applied, reported, and an old copy cannot come back; a newer edit can
    const deletions = [
      { kind: 'note', id: 'a.md', deleted_at: at(-60) },
      { kind: 'fact', id: 'f1', deleted_at: at(-60) },
      { kind: 'codeCheckpoint', id: 'cp1', deleted_at: at(-60) },
      { kind: 'users', id: 'owner', deleted_at: at(-60) },
    ];
    assert.equal((await push({ deletions })).data.counts.deleted, 3);
    await push({ notes: [note('a.md', 'eski', at(-600))], codeCheckpoints: [{ id: 'cp1', project_slug: 'p', summary: 's', created_at: at(-600) }] });
    state = await pull();
    assert.deepEqual(state.notes.map((n) => n.rel_path), ['b.md']);
    assert.equal(state.facts.length, 0);
    assert.equal(state.codeCheckpoints.length, 0);
    assert.deepEqual(state.deletions.map((d) => d.id).sort(), ['a.md', 'cp1', 'f1']);
    await push({ notes: [note('a.md', 'yeniden', at(-10))] });
    state = await pull();
    assert.equal(state.notes.find((n) => n.rel_path === 'a.md').content, 'yeniden');
    assert.ok(!state.deletions.some((d) => d.id === 'a.md'));

    // Web vault: CSRF, no overwrite of a note with the same name, delete is remembered, no duplicate facts
    const webNote = { rel_path: 'web.md', title: 'web', content: 'bir', is_new: true };
    assert.equal((await api('note', { method: 'POST', cookie: session.cookie, body: webNote })).status, 403);
    assert.equal((await api('note', { method: 'POST', ...session, body: webNote })).data.rel_path, 'web.md');
    assert.equal((await api('note', { method: 'POST', ...session, body: webNote })).data.rel_path, 'web-2.md');
    await api('note', { method: 'DELETE', ...session, query: '&path=web.md' });
    await push({ notes: [note('web.md', 'bir', at(-30))] });
    assert.ok(!(await pull()).notes.some((n) => n.rel_path === 'web.md'));
    await api('fact', { method: 'POST', ...session, body: { category: 'genel', value: 'webden' } });
    await push({ facts: (await pull()).facts });
    assert.equal((await pull()).facts.length, 1);

    // Google proves who owns the address: earlier password, sync token and session stop working
    const linked = await googleLogin({ sub: 'g-1', email: 'ayse@example.com', email_verified: true, name: 'Ayse' });
    assert.equal(linked.status, 302);
    assert.ok(!linked.location.includes('auth_error'), linked.location);
    assert.equal((await api('sync/pull', { token })).status, 401);
    assert.equal((await api('bootstrap', { cookie: session.cookie })).status, 401);
    assert.equal((await api('auth/login', { method: 'POST', body: { email: 'ayse@example.com', password: 'parola-12345' } })).status, 401);
    const newToken = await tokenOf(linked.cookie);
    assert.ok((await pull(newToken)).notes.some((n) => n.rel_path === 'b.md'));

    // The same Google account keeps its token next time; a different one cannot take the address over
    const again = await googleLogin({ sub: 'g-1', email: 'ayse@example.com', email_verified: true, name: 'Ayse' });
    assert.equal(await tokenOf(again.cookie), newToken);
    // "Change Account" in the desktop app: asks Google although a session is open, then pairs the chosen account
    const nonce = '0123456789abcdef0123';
    const direct = await api('auth/desktop-pair', { cookie: again.cookie, query: `&port=3847&nonce=${nonce}` });
    assert.ok(direct.location.startsWith('http://127.0.0.1:3847/'));
    const change = await api('auth/desktop-pair', { cookie: again.cookie, query: `&port=3847&nonce=${nonce}&switch=1` });
    assert.ok(change.location.endsWith('route=auth/google-start'), change.location);
    const chooser = await api('auth/google-start', { cookie: `${again.cookie}; ${change.cookie}` });
    assert.equal(new URL(chooser.location).searchParams.get('prompt'), 'select_account');
    const pairState = new URL(chooser.location).searchParams.get('state');
    const cookie = `${again.cookie}; ${change.cookie}; ${chooser.cookie}`;
    const cancelled = await api('auth/google-callback', { cookie, query: `&error=access_denied&state=${pairState}` });
    assert.equal(cancelled.location, `http://127.0.0.1:3847/api/cloud-sync/oauth-callback?nonce=${nonce}&cancelled=1`);
    googleProfile = { sub: 'g-helper', email: 'yardimci@example.com', email_verified: true, name: 'yardimci' };
    const chosen = new URL((await api('auth/google-callback', { cookie, query: `&code=abc&state=${pairState}` })).location);
    assert.equal(chosen.host, '127.0.0.1:3847');
    assert.equal(chosen.searchParams.get('email'), 'yardimci@example.com');

    const other = await googleLogin({ sub: 'g-2', email: 'ayse@example.com', email_verified: true, name: 'X' });
    assert.ok(other.location.includes('auth_error'));

    // Admin panel: only for a Google-proven address from config.php (or admins it appoints), only in a web session
    const signIn = async (sub, email) => {
      const login = await googleLogin({ sub, email, email_verified: true, name: email.split('@')[0] });
      const status = (await api('auth/status', { cookie: login.cookie })).data;
      return { cookie: login.cookie, csrf: status.csrfToken, id: status.user && status.user.id, isAdmin: status.user && status.user.isAdmin, location: login.location };
    };
    const fake = await api('auth/register', { method: 'POST', body: { name: 'Sahte', email: 'boss@example.com', password: 'parola-12345' } });
    assert.equal((await api('auth/status', { cookie: fake.cookie })).data.user.isAdmin, false);
    assert.equal((await api('admin/overview', { cookie: fake.cookie })).status, 403);
    const boss = await signIn('g-boss', 'boss@example.com');
    assert.equal(boss.isAdmin, true);
    // The head admin lands in the panel, everybody else in the vault
    assert.ok(boss.location.endsWith('/admin'), boss.location);
    assert.equal((await api('auth/status', { cookie: boss.cookie })).data.user.adminOnly, true);
    assert.equal((await api('admin/overview', { cookie: fake.cookie })).status, 401);
    assert.equal((await api('admin/overview')).status, 401);
    assert.equal((await api('admin/overview', { token: await tokenOf(boss.cookie) })).status, 403);

    // With admin_emails set, the shared owner password no longer works
    for (const email of ['', 'owner@example.com']) {
      assert.equal((await api('auth/login', { method: 'POST', body: { email, password: 'owner-password-1' } })).status, 401);
    }

    const user = await signIn('g-1', 'ayse@example.com');
    const helper = await signIn('g-helper', 'yardimci@example.com');
    assert.equal(user.isAdmin, false);
    assert.ok(user.location.endsWith('/app.html'), user.location);
    for (const route of ['overview', 'data', 'users', 'audit', 'settings']) {
      assert.equal((await api(`admin/${route}`, { cookie: user.cookie })).status, 403, route);
      assert.equal((await api(`admin/${route}`, { cookie: boss.cookie })).status, 200, `${route} ${phpLog}`);
    }
    const overview = (await api('admin/overview', { cookie: boss.cookie })).data;
    assert.equal(overview.users.total, 4); // owner, ayse, boss, yardimci
    assert.equal(overview.users.newInPeriod, 4);
    const sum = (series) => series.reduce((n, d) => n + d.count, 0);
    assert.equal(overview.signups.length, 30);
    assert.equal(sum(overview.signups), 4);
    assert.ok(sum(overview.logins) >= 5 && sum(overview.backups) >= 5);
    assert.equal(overview.users.backingUp, 2); // ayse and owner
    assert.equal(overview.newest.length, 4);
    assert.equal((await api('admin/overview', { cookie: boss.cookie, query: '&days=7' })).data.signups.length, 7);
    const data = (await api('admin/data', { cookie: boss.cookie })).data;
    assert.ok(data.content.notes.count >= 2 && data.content.notes.bytes > 0 && data.content.notes.users === 1);
    assert.deepEqual(data.sources, [{ source: 'chatgpt', count: 1, users: 1 }]);
    assert.equal(data.largest[0].email, 'ayse@example.com');
    assert.equal(sum(data.newChats), 1);
    assert.ok(overview.users.active7 >= 3);
    assert.ok(overview.content.notes >= 2 && data.system.databaseBytes > 0);

    const list = async (query = '') => (await api('admin/users', { cookie: boss.cookie, query })).data;
    const found = await list('&q=AYSE&sort=active');
    assert.equal(found.total, 1);
    assert.ok(found.users[0].content.notes.count >= 2 && found.users[0].bytes > 0 && found.users[0].lastActiveAt && found.users[0].lastBackupAt);
    assert.equal((await list('&sort=size')).users[0].email, 'ayse@example.com');
    assert.equal((await list('&filter=google')).total, 3);
    assert.equal((await list('&filter=email')).total, 1);
    assert.equal((await list('&filter=inactive')).total, 0);
    const person = (await api('admin/user', { cookie: boss.cookie, query: `&id=${user.id}` })).data;
    assert.equal(person.user.email, 'ayse@example.com');
    assert.ok(person.sessions.length >= 1 && person.events.length >= 5 && sum(person.logins) >= 1 && sum(person.backups) >= 5);
    assert.deepEqual(person.sources, [{ source: 'chatgpt', count: 1 }]);
    assert.equal((await api('admin/user', { cookie: user.cookie, query: `&id=${boss.id}` })).status, 403);
    assert.equal((await api('admin/user', { cookie: boss.cookie, query: '&id=yok' })).status, 404);
    assert.equal((await list('&q=%25')).total, 0);
    // Neither content nor credentials leave the server
    const everything = JSON.stringify([overview, data, person, await list(), (await api('admin/audit', { cookie: boss.cookie })).data]);
    for (const secret of ['kalacak', 'webden', 'b.md', 'yeniden', 'ob_sync_', 'token_hash', 'csrf', 'password', '$2y$', 'owner-token']) assert.ok(!everything.includes(secret), secret);

    const act = (who, id, action, extra = {}) => api('admin/user-action', { method: 'POST', cookie: who.cookie, csrf: who.csrf, body: { id, action, ...extra } });
    assert.equal((await api('admin/user-action', { method: 'POST', cookie: boss.cookie, body: { id: user.id, action: 'suspend' } })).status, 403); // no CSRF token
    assert.equal((await act(boss, boss.id, 'suspend')).status, 403);
    assert.equal((await act(boss, 'owner', 'delete', { confirm: 'owner@example.com' })).status, 403);
    assert.equal((await act(user, helper.id, 'suspend')).status, 403);
    assert.equal((await act(boss, helper.id, 'make-admin')).status, 200);
    assert.equal((await api('admin/overview', { cookie: helper.cookie })).status, 200);
    assert.equal((await act(helper, boss.id, 'suspend')).status, 403);
    assert.equal((await act(helper, user.id, 'make-admin')).status, 403);
    assert.equal((await api('admin/settings', { method: 'POST', cookie: helper.cookie, csrf: helper.csrf, body: { registrationOpen: false } })).status, 403);

    // Suspended: web session, sync token and Google sign-in all stop; reactivating brings the data back
    assert.equal((await act(helper, user.id, 'suspend')).status, 200);
    assert.equal((await api('sync/pull', { token: newToken })).data.code, 'account-suspended');
    assert.equal((await api('bootstrap', { cookie: user.cookie })).status, 401);
    assert.ok((await signIn('g-1', 'ayse@example.com')).location.includes('auth_error'));
    assert.equal((await list('&filter=suspended')).total, 1);
    assert.equal((await act(helper, user.id, 'activate')).status, 200);
    assert.ok((await pull(newToken)).notes.length >= 2);
    assert.equal((await act(helper, user.id, 'sign-out')).status, 200);
    assert.equal((await api('sync/pull', { token: newToken })).status, 401);

    // Settings: closed sign-up and the announcement
    const setSettings = (body) => api('admin/settings', { method: 'POST', cookie: boss.cookie, csrf: boss.csrf, body });
    assert.equal((await setSettings({ registrationOpen: false, announcement: 'Bakım <b>22:00</b>' })).status, 200);
    assert.equal((await api('auth/register', { method: 'POST', body: { name: 'Yeni', email: 'yeni@example.com', password: 'parola-12345' } })).status, 403);
    assert.ok((await signIn('g-new', 'yeni@example.com')).location.includes('auth_error'));
    const userAgain = await signIn('g-1', 'ayse@example.com');
    assert.equal((await api('auth/status', { cookie: userAgain.cookie })).data.announcement, 'Bakım <b>22:00</b>');
    assert.equal((await api('auth/status')).data.announcement, '');
    assert.equal((await setSettings({ registrationOpen: true, announcement: '' })).status, 200);

    // Deleting needs the address typed, removes everything of that account and nothing of others
    const before = (await list()).users.find((u) => u.id === boss.id);
    assert.equal((await act(boss, user.id, 'delete', { confirm: 'baska@example.com' })).status, 400);
    assert.equal((await act(boss, user.id, 'delete', { confirm: 'ayse@example.com' })).status, 200);
    assert.equal((await list('&q=ayse')).total, 0);
    assert.equal((await api('bootstrap', { cookie: userAgain.cookie })).status, 401);
    assert.equal((await api('admin/overview', { cookie: boss.cookie })).data.content.notes, 0);
    assert.ok(before && (await list()).users.some((u) => u.id === boss.id));
    const log = (await api('admin/audit', { cookie: boss.cookie, query: '&group=admin' })).data.events.map((e) => e.event_type);
    assert.ok(log.includes('admin_delete') && log.includes('admin_suspend') && log.every((e) => e.startsWith('admin_')));

    // Sign-up limit per address
    let last;
    for (let i = 0; i < 11; i += 1) last = await api('auth/register', { method: 'POST', body: { name: 'x' } });
    assert.equal(last.status, 429);
    assert.ok(!/(Warning|Notice|Fatal|Deprecated)/.test(phpLog), phpLog);

    // The example values of config.example.php are public: they open no account, old or new
    const example = 'change-me-long-random-sync-token';
    assert.ok(fs.readFileSync(path.join(__dirname, '..', 'hosting-php', 'config.example.php'), 'utf8').includes(example));
    const configPath = path.join(dir, 'config.php');
    const sql = (statement) => execFileSync('php', ['-r', `$d=(require $argv[1])['db'];$p=new PDO("mysql:host={$d['host']};port={$d['port']};dbname={$d['name']}",$d['user'],$d['pass']);echo json_encode($p->query($argv[2])->fetchAll(PDO::FETCH_COLUMN));`, configPath, statement], { encoding: 'utf8' });
    sql(`UPDATE ob_users SET sync_token = '${example}' WHERE id = 'owner'`);
    assert.equal((await api('sync/pull', { token: example })).status, 401);
    sql("DELETE FROM ob_users WHERE id = 'owner'");
    fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('owner-token-for-tests-only', example));
    await new Promise((r) => setTimeout(r, 2500)); // PHP may keep the old config.php for 2 seconds
    await api('health');
    await api('sync/pull', { token: example });
    const [ownerToken] = JSON.parse(sql("SELECT sync_token FROM ob_users WHERE id = 'owner'"));
    assert.match(ownerToken, /^ob_sync_[0-9a-f]{40}$/);
  } finally {
    php.kill();
    google.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
