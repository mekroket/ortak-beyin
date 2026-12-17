'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const CVIcons = require('../public/icons');
const { BrainEngine } = require('../server/brain');
const { createBrainServer } = require('../server/index');

const ROOT = path.resolve(__dirname, '..');

test('UI 1. Syntax check on frontend, desktop launcher, and extension JS files', () => {
  const files = [
    path.join(ROOT, 'app.js'),
    path.join(ROOT, 'server', 'env.js'),
    path.join(ROOT, 'server', 'auth.js'),
    path.join(ROOT, 'server', 'mysql-store.js'),
    path.join(ROOT, 'server', 'cloud-sync.js'),
    path.join(ROOT, 'hosting-php', 'app.js'),
    path.join(ROOT, 'hosting-php', 'landing.js'),
    path.join(ROOT, 'hosting-php', 'sw.js'),
    path.join(ROOT, 'public', 'icons.js'),
    path.join(ROOT, 'public', 'app.js'),
    path.join(ROOT, 'public', 'sw.js'),
    path.join(ROOT, 'desktop', 'build-icon.js'),
    path.join(ROOT, 'desktop', 'launch-app.js'),
    path.join(ROOT, 'extension', 'background.js'),
    path.join(ROOT, 'extension', 'content.js'),
    path.join(ROOT, 'extension', 'popup.js'),
  ];
  for (const f of files) {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  }
});

test('UI 2. Every getElementById in app.js exists in index.html and zero emojis remain in index.html/app.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

  const htmlIds = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    htmlIds.add(m[1]);
  }
  for (const m of appJs.matchAll(/\bid="([^"]+)"/g)) {
    htmlIds.add(m[1]);
  }

  const missingIds = [];
  for (const m of appJs.matchAll(/document\.getElementById\(['"]([^'"]+)['"]\)/g)) {
    if (!htmlIds.has(m[1])) {
      missingIds.push(m[1]);
    }
  }
  assert.deepEqual(missingIds, [], `Missing DOM IDs in index.html: ${missingIds.join(', ')}`);

  // Verify zero emojis in UI markup/script and extension UI
  const emojiRegex = /[\u{1F300}-\u{1FAFF}]/u;
  assert.equal(emojiRegex.test(html), false, 'index.html must not contain emojis');
  assert.equal(emojiRegex.test(appJs), false, 'app.js must not contain emojis');
  const extPopup = fs.readFileSync(path.join(ROOT, 'extension', 'popup.html'), 'utf8');
  const extPopupJs = fs.readFileSync(path.join(ROOT, 'extension', 'popup.js'), 'utf8');
  const extContentJs = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
  assert.equal(emojiRegex.test(extPopup), false, 'extension/popup.html must not contain emojis');
  assert.equal(emojiRegex.test(extPopupJs), false, 'extension/popup.js must not contain emojis');
  assert.equal(emojiRegex.test(extContentJs), false, 'extension/content.js must not contain emojis');

  // Prevent binding click handlers to #app-shell[data-view]
  assert.equal(/querySelectorAll\(['"]\[data-view\]['"]\)/.test(appJs), false, 'app.js must scope data-view queries to button[data-view]');

  // Verify accessible contrast-friendly neutral CSS (no neon purple glow slop)
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  assert.equal(css.includes('#8b5cf6'), false, 'styles.css must not use purple neon accent');
  assert.equal(css.includes('radial-gradient'), false, 'styles.css must not use radial gradient backgrounds');
});

test('UI 3. Every icon() name in index.html and app.js exists in public/icons.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const validSet = new Set(CVIcons.names);

  const missing = [];
  for (const m of html.matchAll(/data-icon="([^"]+)"/g)) {
    if (!validSet.has(m[1])) missing.push(`html:${m[1]}`);
  }
  for (const m of appJs.matchAll(/\bicon\(['"]([a-z0-9-]+)['"]/g)) {
    if (!validSet.has(m[1])) missing.push(`app:${m[1]}`);
  }
  assert.deepEqual(missing, [], `Unknown icon names: ${missing.join(', ')}`);

  // Verify SVG markup output
  const sampleSvg = CVIcons.icon('brain', 18);
  assert.ok(sampleSvg.startsWith('<svg ') && sampleSvg.includes('</svg>'));
});

test('UI 4. Static HTTP serving of /, /styles.css, /icons.js, /app.js returns 200 with UTF-8 headers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortexvault-ui-test-'));
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const server = createBrainServer(brain);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const assets = [
      { path: '/', ct: 'text/html' },
      { path: '/styles.css', ct: 'text/css' },
      { path: '/icons.js', ct: 'application/javascript' },
      { path: '/app.js', ct: 'application/javascript' },
      { path: '/sw.js', ct: 'application/javascript' },
      { path: '/manifest.json', ct: 'application/json' },
      { path: '/icon.svg', ct: 'image/svg+xml' },
      { path: '/icon-32.png', ct: 'image/png' },
      { path: '/icon-192.png', ct: 'image/png' },
      { path: '/icon-512.png', ct: 'image/png' },
      { path: '/favicon.ico', ct: 'image/x-icon' },
    ];
    for (const a of assets) {
      const res = await fetch(`${base}${a.path}`);
      assert.equal(res.status, 200, `${a.path} status`);
      const ct = res.headers.get('content-type') || '';
      assert.ok(ct.includes(a.ct), `${a.path} content-type: ${ct}`);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.length > 50, `${a.path} non-empty`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UI 5. Extension manifest, icons, popup DOM IDs, and Trusted Types safety (zero innerHTML in content.js)', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('scripting'));
  for (const iconRel of Object.values(manifest.icons || {})) {
    assert.ok(fs.existsSync(path.join(ROOT, 'extension', iconRel)), `Missing icon: ${iconRel}`);
  }

  // Google gemini.google.com enforces Trusted Types CSP — content.js MUST NOT use .innerHTML
  const contentJs = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
  assert.equal(/\.innerHTML\s*=/.test(contentJs), false, 'extension/content.js must not assign innerHTML (Trusted Types CSP)');

  const popupHtml = fs.readFileSync(path.join(ROOT, 'extension', 'popup.html'), 'utf8');
  const popupJs = fs.readFileSync(path.join(ROOT, 'extension', 'popup.js'), 'utf8');
  const popupIds = new Set();
  for (const m of popupHtml.matchAll(/\bid="([^"]+)"/g)) popupIds.add(m[1]);
  const missing = [];
  for (const m of popupJs.matchAll(/document\.getElementById\(['"]([^'"]+)['"]\)/g)) {
    if (!popupIds.has(m[1])) missing.push(m[1]);
  }
  assert.deepEqual(missing, [], `Missing popup IDs: ${missing.join(', ')}`);

  const { isOriginAllowed } = require('../server/index');
  assert.equal(isOriginAllowed('chrome-extension://abcdefghijklmnop'), true);
  assert.equal(isOriginAllowed('extension://abcdefghijklmnop'), true);
  assert.equal(isOriginAllowed('ms-browser-extension://abcdefghijklmnop'), true);
  assert.equal(isOriginAllowed('https://gemini.google.com'), true);
  assert.equal(isOriginAllowed('https://evil.example.com'), false);
});

test('UI 6. Claude Code Marketplace, plugin bundles, hooks, and commands are valid', () => {
  const marketplace = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.equal(marketplace.name, 'omnibase-marketplace');
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.some((p) => p.name === 'omnibase' && p.source === './claude-code-plugin'));

  const claudeManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'claude-code-plugin', '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(claudeManifest.name, 'omnibase');

  const claudeMcp = JSON.parse(fs.readFileSync(path.join(ROOT, 'claude-code-plugin', '.mcp.json'), 'utf8'));
  assert.ok(claudeMcp.mcpServers.omnibase);
  assert.equal(
    claudeMcp.mcpServers.omnibase.args.some((a) => String(a).includes('..')),
    false,
    '.mcp.json must use absolute path so cached Marketplace installs resolve server/mcp-server.js'
  );

  const claudeHooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'claude-code-plugin', 'hooks', 'hooks.json'), 'utf8'));
  assert.ok(Array.isArray(claudeHooks.hooks.SessionStart));
  assert.ok(Array.isArray(claudeHooks.hooks.PreCompact));

  const hookJs = path.join(ROOT, 'claude-code-plugin', 'hooks', 'omnibase-hook.js');
  execFileSync(process.execPath, ['--check', hookJs], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'server', 'code-indexer.js')], { stdio: 'pipe' });

  for (const cmd of ['beyin.md', 'karar.md', 'checkpoint.md', 'soru.md']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'claude-code-plugin', 'commands', cmd)), `Missing command ${cmd}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'claude-code-plugin', 'skills', 'omnibase-memory', 'SKILL.md')));

  const agyManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'antigravity-plugin', 'omnibase', 'plugin.json'), 'utf8'));
  assert.equal(agyManifest.name, 'omnibase');
  const agyMcp = JSON.parse(fs.readFileSync(path.join(ROOT, 'antigravity-plugin', 'omnibase', 'mcp_config.json'), 'utf8'));
  assert.ok(agyMcp.mcpServers.omnibase);
  assert.ok(fs.existsSync(path.join(ROOT, 'antigravity-plugin', 'omnibase', 'rules', 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(ROOT, 'antigravity-plugin', 'omnibase', 'skills', 'omnibase-code-memory', 'SKILL.md')));
});
