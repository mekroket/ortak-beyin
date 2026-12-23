'use strict';

// Runs hosting-php/api.php for real, against an empty MySQL database. Needs PHP, so it is skipped unless
// OMNIBASE_PHP_TEST_DB names a throw-away database (GitHub Actions sets it, see .github/workflows/tests.yml).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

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
    'db' => ['host' => ${q(process.env.OMNIBASE_PHP_TEST_DB_HOST || '127.0.0.1')}, 'port' => 3306, 'name' => ${q(dbName)},
             'user' => ${q(process.env.OMNIBASE_PHP_TEST_DB_USER || 'root')}, 'pass' => ${q(process.env.OMNIBASE_PHP_TEST_DB_PASS || '')}],
    'owner_email' => 'owner@example.com', 'owner_name' => 'Owner', 'auth_password_hash' => '',
    'sync_token' => 'owner-token-for-tests-only', 'session_secret' => 'secret-for-tests-only',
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
    const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0]).filter((c) => !c.endsWith('='));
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
    const other = await googleLogin({ sub: 'g-2', email: 'ayse@example.com', email_verified: true, name: 'X' });
    assert.ok(other.location.includes('auth_error'));

    // Sign-up limit per address
    let last;
    for (let i = 0; i < 11; i += 1) last = await api('auth/register', { method: 'POST', body: { name: 'x' } });
    assert.equal(last.status, 429);
    assert.ok(!/(Warning|Notice|Fatal|Deprecated)/.test(phpLog), phpLog);
  } finally {
    php.kill();
    google.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
