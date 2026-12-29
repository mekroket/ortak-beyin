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
    path.join(ROOT, 'server', 'updater.js'),
    path.join(ROOT, 'server', 'assistant-chat.js'),
    path.join(ROOT, 'server', 'assistant-agent.js'),
    path.join(ROOT, 'server', 'assistant-tools.js'),
    path.join(ROOT, 'server', 'assistant-web.js'),
    path.join(ROOT, 'server', 'assistant-formats.js'),
    path.join(ROOT, 'server', 'assistant-charts.js'),
    path.join(ROOT, 'server', 'ai-providers.js'),
    path.join(ROOT, 'server', 'statistics.js'),
    path.join(ROOT, 'server', 'datasets.js'),
    path.join(ROOT, 'server', 'huggingface.js'),
    path.join(ROOT, 'hosting-php', 'app.js'),
    path.join(ROOT, 'hosting-php', 'admin.js'),
    path.join(ROOT, 'hosting-php', 'landing.js'),
    path.join(ROOT, 'hosting-php', 'pages.js'),
    path.join(ROOT, 'hosting-php', 'sw.js'),
    path.join(ROOT, 'public', 'icons.js'),
    path.join(ROOT, 'public', 'app.js'),
    path.join(ROOT, 'public', 'nodi.js'),
    path.join(ROOT, 'public', 'welcome-bg.js'),
    path.join(ROOT, 'public', 'sw.js'),
    path.join(ROOT, 'desktop', 'build-icon.js'),
    path.join(ROOT, 'desktop', 'launch-app.js'),
    path.join(ROOT, 'desktop', 'run-server.js'),
    path.join(ROOT, 'desktop', 'setup-plugins.js'),
    path.join(ROOT, 'scripts', 'build-downloads.js'),
    path.join(ROOT, 'claude-code-plugin', 'mcp-launcher.js'),
    path.join(ROOT, 'extension', 'background.js'),
    path.join(ROOT, 'extension', 'content.js'),
    path.join(ROOT, 'extension', 'upload-hook.js'),
    path.join(ROOT, 'extension', 'popup.js'),
  ];
  for (const f of files) {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  }
});

test('UI 1b. Every website file is deployed, and the admin panel is translated and safe under the site CSP', () => {
  const site = path.join(ROOT, 'hosting-php');
  const deploy = fs.readFileSync(path.join(ROOT, '.cpanel.yml'), 'utf8');
  const missing = fs.readdirSync(site, { withFileTypes: true })
    .filter((f) => f.isFile() && f.name !== 'config.php' && !deploy.includes(`hosting-php/${f.name} `))
    .map((f) => f.name);
  assert.deepEqual(missing, [], 'missing in .cpanel.yml');
  assert.deepEqual(require('../scripts/stamp-site').outdatedPages().map(([page]) => page), [], 'run: node scripts/stamp-site.js');

  const js = fs.readFileSync(path.join(site, 'admin.js'), 'utf8');
  assert.equal(/innerHTML|insertAdjacentHTML|document\.write/.test(js), false, 'user names must never be parsed as HTML');
  const html = fs.readFileSync(path.join(site, 'admin.html'), 'utf8');
  assert.equal(/<script(?![^>]*src=)|\sstyle=|\son\w+=/.test(html), false);
  // eslint-style check without a dependency: both languages have the same keys, and every used key exists
  const { en, tr } = new Function(`return ${js.match(/const TEXT = (\{[\s\S]*?\n  \});/)[1]}`)();
  assert.deepEqual(Object.keys(tr).sort(), Object.keys(en).sort());
  assert.deepEqual(Object.keys(tr.ev).sort(), Object.keys(en.ev).sort());
  for (const m of js.matchAll(/\bt\('(\w+)'/g)) assert.ok(en[m[1]], `missing text: ${m[1]}`);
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

test('UI 3b. Every Nodi mood used by the app can be drawn', () => {
  const window = {};
  new Function('window', fs.readFileSync(path.join(ROOT, 'public', 'nodi.js'), 'utf8'))(window);
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const used = new Set([...appJs.matchAll(/showToast\(.*, '([a-z]+)'(?:, \d+)?\)/g), ...appJs.matchAll(/nodi(?:Spot)?\('([a-z]+)'/g), ...appJs.matchAll(/^ {6}\['([a-z]+)', '/gm)].map((m) => m[1]));
  assert.ok(used.size >= 10, `moods found: ${[...used].join(', ')}`);
  for (const mood of [...used, 'talk', 'love', 'dizzy']) assert.match(window.nodi(mood, 2), /^<svg .*<\/svg>$/, mood);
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
    const autoRes = await fetch(`${base}/api/app/autostart`);
    assert.equal(autoRes.status, 200);
    const autoJson = await autoRes.json();
    assert.equal(autoJson.ok, true);
    assert.equal(typeof autoJson.enabled, 'boolean');

    const flowRes = await fetch(`${base}/api/memory-flow`);
    assert.equal(flowRes.status, 200);
    const flowJson = await flowRes.json();
    assert.equal(flowJson.ok, true);
    assert.ok(flowJson.sources && flowJson.sources.chatgpt && flowJson.sources.claude && flowJson.sources.gemini);
    assert.ok(flowJson.vault && typeof flowJson.vault.notesCount === 'number');
    assert.ok(flowJson.code && typeof flowJson.code.projectCount === 'number');
    assert.ok(flowJson.assistant && typeof flowJson.assistant.configured === 'boolean');
    assert.ok(flowJson.cloud && typeof flowJson.cloud.configured === 'boolean');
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
  assert.ok(Array.isArray(manifest.permissions) && manifest.permissions.includes('alarms'), 'extension manifest must include alarms permission for periodic sync');
  assert.ok(Array.isArray(manifest.host_permissions) && manifest.host_permissions.includes('https://omnibase.com.tr/*'), 'extension manifest must include omnibase.com.tr host permission');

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
  assert.equal(isOriginAllowed('https://gemini.google.com'), false);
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
  assert.ok(Array.isArray(claudeHooks.hooks.UserPromptSubmit));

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

test('UI 7. Cross-platform macOS/Windows launchers, OS-aware landing page, and download packages', () => {
  const { supportsUseSystemCa, isSupportedNodeVersion, getServerNodeArgs } = require('../desktop/run-server');
  assert.equal(isSupportedNodeVersion('22.12.0'), false);
  assert.equal(isSupportedNodeVersion('22.13.0'), true);
  assert.equal(isSupportedNodeVersion('24.0.0'), true);
  assert.equal(supportsUseSystemCa('22.13.0'), false);
  assert.equal(supportsUseSystemCa('22.15.0'), true);
  assert.equal(supportsUseSystemCa('23.9.0'), true);
  assert.equal(supportsUseSystemCa('24.1.0'), true);
  assert.deepEqual(getServerNodeArgs('/app/server/index.js', '22.13.0'), ['--no-warnings', '/app/server/index.js']);
  assert.deepEqual(getServerNodeArgs('/app/server/index.js', '24.0.0'), ['--use-system-ca', '--no-warnings', '/app/server/index.js']);

  const { getBrowserCandidates, getFallbackOpenCommand } = require('../desktop/launch-app');
  const macCandidates = getBrowserCandidates('darwin', {}, '/Users/tester');
  assert.ok(macCandidates.some((p) => p.includes('Google Chrome.app')));
  assert.ok(macCandidates.some((p) => p.includes('Microsoft Edge.app')));
  const winCandidates = getBrowserCandidates('win32', { ProgramFiles: 'C:\\Program Files' }, 'C:\\Users\\tester');
  assert.ok(winCandidates.some((p) => p.includes('msedge.exe')));
  assert.deepEqual(getFallbackOpenCommand('http://127.0.0.1:3847', 'darwin'), { cmd: 'open', args: ['http://127.0.0.1:3847'] });
  assert.equal(getFallbackOpenCommand('http://127.0.0.1:3847', 'win32').cmd, 'cmd.exe');
  assert.equal(getFallbackOpenCommand('http://127.0.0.1:3847', 'linux').cmd, 'xdg-open');

  // macOS launchers exist and have LF line endings
  for (const cmdFile of ['Baslat-Ortak-Beyin.command', 'Arka-Plani-Otomatik-Baslat-Mac.command']) {
    const abs = path.join(ROOT, cmdFile);
    assert.ok(fs.existsSync(abs), `Missing macOS launcher: ${cmdFile}`);
    const content = fs.readFileSync(abs, 'utf8');
    assert.ok(content.startsWith('#!/bin/bash\n'), `${cmdFile} must start with Unix bash shebang`);
    assert.equal(content.includes('\r\n'), false, `${cmdFile} must use LF line endings`);
  }

  // No hardcoded personal paths remain in plugin configs
  const PERSONAL_PATH = /[A-Z]:[\\/]+Users[\\/]|\/Users\/\w|\/home\/\w/i;
  const agyMcpRaw = fs.readFileSync(path.join(ROOT, 'antigravity-plugin', 'omnibase', 'mcp_config.json'), 'utf8');
  const claudeMcpRaw = fs.readFileSync(path.join(ROOT, 'claude-code-plugin', '.mcp.json'), 'utf8');
  const hookRaw = fs.readFileSync(path.join(ROOT, 'claude-code-plugin', 'hooks', 'omnibase-hook.js'), 'utf8');
  assert.doesNotMatch(agyMcpRaw, PERSONAL_PATH, 'antigravity mcp_config.json must not hardcode personal path');
  assert.doesNotMatch(claudeMcpRaw, PERSONAL_PATH, 'claude-code .mcp.json must not hardcode personal path');
  assert.doesNotMatch(hookRaw, PERSONAL_PATH, 'omnibase-hook.js must not hardcode personal path');

  // Landing page OS detection DOM IDs all exist and match landing.js
  const landingHtml = fs.readFileSync(path.join(ROOT, 'hosting-php', 'index.html'), 'utf8');
  const landingJs = fs.readFileSync(path.join(ROOT, 'hosting-php', 'landing.js'), 'utf8');
  const landingIds = new Set();
  for (const m of landingHtml.matchAll(/\bid="([^"]+)"/g)) landingIds.add(m[1]);
  const missingLandingIds = [];
  for (const m of landingJs.matchAll(/\bel\(['"]([^'"]+)['"]\)/g)) {
    if (!landingIds.has(m[1])) missingLandingIds.push(m[1]);
  }
  assert.deepEqual(missingLandingIds, [], `Missing DOM IDs in hosting-php/index.html: ${missingLandingIds.join(', ')}`);
  assert.ok(landingHtml.includes('/indir/windows'));
  assert.ok(landingHtml.includes('/indir/mac'));

  // Build download packages into a temp dir: Windows installer (on Windows) + macOS app bundle
  const { buildDownloads, collectAppFiles, buildMacEntries } = require('../scripts/build-downloads');
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'packaging', 'node-runtime.json'), 'utf8'));
  assert.match(pin.version, /^v\d+\.\d+\.\d+$/);
  for (const v of Object.values(pin.sha256)) assert.match(v, /^[0-9a-f]{64}$/);

  // macOS bundle layout, executable launcher, pinned runtime and no template leftovers
  const macEntries = buildMacEntries(ROOT, collectAppFiles(ROOT), pin, '1.0.0');
  const byName = new Map(macEntries.map((e) => [e.name, e]));
  const launcher = byName.get('OmniBase.app/Contents/MacOS/OmniBase');
  assert.ok(launcher, 'macOS launcher missing');
  assert.equal(launcher.mode, 0o100755);
  const launcherText = launcher.data.toString('utf8');
  assert.ok(launcherText.startsWith('#!/bin/bash\n'));
  assert.equal(launcherText.includes('\r'), false);
  assert.ok(launcherText.includes(`NODE_VERSION="${pin.version}"`));
  assert.ok(launcherText.includes(pin.sha256['darwin-arm64.tar.gz']));
  assert.equal(/__[A-Z0-9_]+__/.test(launcherText), false);
  assert.ok(byName.get('OmniBase.app/Contents/Info.plist').data.toString('utf8').includes('<string>OmniBase</string>'));
  assert.ok(byName.has('OmniBase.app/Contents/Resources/OmniBase.icns'));
  assert.ok(byName.has('OmniBase.app/Contents/Resources/app/server/index.js'));
  assert.ok(byName.has('OmniBase.app/Contents/Resources/app/desktop/launch-app.js'));
  assert.equal([...byName.keys()].some((n) => /\/(data|vault)\//.test(n)), false, 'no user data in the app bundle');

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-dl-test-'));
  try {
    if (process.platform === 'win32') {
      const manifest = buildDownloads({ rootDir: ROOT, outputDir: tmpOut });
      assert.equal(manifest.nodeRuntime, pin.version);
      assert.ok(manifest.platforms.windows.bytes > 10000);
      assert.ok(manifest.platforms.mac.bytes > 10000);
      assert.ok(fs.existsSync(path.join(tmpOut, 'manifest.json')));
      // PE ("MZ") and PKZIP magic bytes
      assert.equal(fs.readFileSync(path.join(tmpOut, 'OmniBase-Setup.exe')).subarray(0, 2).toString('latin1'), 'MZ');
      assert.equal(fs.readFileSync(path.join(tmpOut, 'OmniBase-macOS.zip')).subarray(0, 4).toString('hex'), '504b0304');
      assert.equal(fs.existsSync(path.join(tmpOut, 'OmniBase-Windows.zip')), false);
      // Terminal installer pins the zip it installs, uses LF and keeps everything inside main()
      const installSh = fs.readFileSync(path.join(tmpOut, 'install-mac.sh'), 'utf8');
      assert.ok(installSh.startsWith('#!/bin/bash\n'));
      assert.equal(installSh.includes('\r'), false);
      assert.ok(installSh.includes(`ZIP_SHA256="${manifest.platforms.mac.sha256}"`));
      assert.equal(/__[A-Z0-9_]+__/.test(installSh), false);
      assert.ok(installSh.trimEnd().endsWith('main "$@"'));
      // It fetches the same pinned Node.js runtime the app uses, so the app's first start is not a silent 50 MB download
      const runtimePin = JSON.parse(fs.readFileSync(path.join(ROOT, 'packaging', 'node-runtime.json'), 'utf8'));
      assert.ok(installSh.includes(`NODE_VERSION="${runtimePin.version}"`));
      assert.ok(installSh.includes(runtimePin.sha256['darwin-arm64.tar.gz']));
      assert.ok(installSh.includes('/api/health'));
      // Pinned to the Dock once (the app process exits, so macOS never offers Keep in Dock), with an opt-out
      assert.ok(installSh.includes('persistent-apps -array-add'));
      assert.ok(installSh.includes('OMNIBASE_NO_DOCK'));
      assert.equal(manifest.platforms.mac.installCommand, 'curl -fsSL https://omnibase.com.tr/install-mac.sh | bash');
      // Windows 1-line PowerShell installer avoids Chrome Safe Browsing / SmartScreen unsigned .exe blocks
      assert.equal(manifest.platforms.windows.installCommand, 'irm https://omnibase.com.tr/install-win.ps1 | iex');
      assert.equal(fs.readFileSync(path.join(tmpOut, 'OmniBase-Windows-App.zip')).subarray(0, 4).toString('hex'), '504b0304');
      const installPs1 = fs.readFileSync(path.join(tmpOut, 'install-win.ps1'), 'utf8');
      assert.ok(installPs1.includes(manifest.platforms.windows.appZipSha256));
      assert.ok(installPs1.includes('OmniBase-Server.lnk'));
      assert.ok(installPs1.includes('--server-only'));
      assert.ok(installPs1.includes('OMNIBASE_NO_AUTOSTART'));
      assert.equal(/__[A-Z0-9_]+__/.test(installPs1), false);
      const uninstallPs1 = fs.readFileSync(path.join(ROOT, 'packaging', 'windows', 'uninstall.ps1'), 'utf8');
      assert.ok(uninstallPs1.includes('OmniBase-Server.lnk'));
      const wfRaw = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build-downloads.yml'), 'utf8');
      assert.ok(wfRaw.includes('OmniBase-Windows-App.zip'), 'CI workflow must commit OmniBase-Windows-App.zip with manifest.json');
      assert.ok(wfRaw.includes('install-win.ps1'), 'CI workflow must commit install-win.ps1 with manifest.json');
    }
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('UI 8. Isolated Assistant Chat: own-conversations-only scope, white-label hiding, quota, and Chat home layout', async () => {
  // 1. Verify default home view is assistant chat and Notes remains in sidebar; zero provider branding in UI
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const i18nJs = fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');

  assert.ok(html.includes('id="app-shell" data-view="assistant"'), 'default shell view must be assistant');
  assert.ok(html.includes('id="view-assistant" class="view active"'), 'assistant view must be active on startup');
  assert.ok(html.includes('data-view="editor"') && html.includes('id="vault-tree"'), 'Notes view & vault tree must remain in sidebar');
  assert.ok(html.includes('<option value="deepseek">DeepSeek</option>'), 'BYOK provider dropdown must include DeepSeek');
  const assistantSectionMatch = html.match(/<section id="view-assistant"[\s\S]*?<\/section>/);
  assert.ok(assistantSectionMatch, 'view-assistant section must exist');
  assert.equal(/deep\s*seek/i.test(assistantSectionMatch[0]), false, 'assistant chat view must not expose provider name');
  assert.equal(/deep\s*seek/i.test(appJs), false, 'app.js must not hardcode provider name');
  assert.equal(/deep\s*seek/i.test(css), false, 'styles.css must not expose provider name');

  // 2. Live HTTP & isolation test with mocked completion fetch
  const { AssistantChatService } = require('../server/assistant-chat');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-asst-test-'));
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();

  // Seed one user conversation + one secret note + one user fact
  brain.ingestConversation({
    source: 'gemini',
    externalId: 'conv-iso-1',
    title: 'İngilizce Reflexive Pronouns Çalışması',
    messages: [
      { role: 'user', content: 'Reflexive pronouns nedir?' },
      { role: 'assistant', content: 'Myself, yourself, himself gibi dönüşlü zamirlerdir.' },
    ],
  });
  brain.saveNote('04-Bilgi-Bankasi/Gizli-Not.md', '# Gizli Not\n\nSECRET_NOTE_TOKEN_998877');
  brain.upsertFact({ category: 'kisit', key: 'secret-fact', value: 'SECRET_FACT_TOKEN_554433' });

  let lastPayload = null;
  const mockFetch = async (_url, opts) => {
    lastPayload = JSON.parse(opts.body);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{ message: { content: 'DeepSeek yerine kendi sohbetine göre: Reflexive pronouns dönüşlü zamirlerdir.' } }],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
        };
      },
    };
  };

  const assistantChat = new AssistantChatService(brain, {
    env: {
      ASSISTANT_API_KEY: 'sk-test-secret-do-not-leak',
      ASSISTANT_BASE_URL: 'https://example.invalid/v1',
      ASSISTANT_MODEL: 'private-model',
      ASSISTANT_DAILY_REQUEST_LIMIT: '1',
      ASSISTANT_DAILY_TOKEN_LIMIT: '50000',
    },
    fetchImpl: mockFetch,
  });

  const server = createBrainServer(brain, { assistantChat });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Status must NOT leak API key, model, or URL
    const statusRes = await fetch(`${base}/api/assistant/status`);
    assert.equal(statusRes.status, 200);
    const statusText = await statusRes.text();
    assert.equal(statusText.includes('sk-test-secret'), false);
    assert.equal(statusText.includes('example.invalid'), false);
    assert.equal(/deep\s*seek/i.test(statusText), false);
    const statusJson = JSON.parse(statusText);
    assert.equal(statusJson.modes.private.scope, 'own-conversations-only');
    assert.equal(statusJson.modes.private.externalAccess, false);

    // External web origin (e.g. chatgpt.com) must be rejected on /api/assistant/*
    const crossRes = await fetch(`${base}/api/assistant/status`, {
      headers: { Origin: 'https://chatgpt.com' },
    });
    assert.equal(crossRes.status, 403);

    // Send a chat message — must include user's conversation, exclude notes & facts, scrub brand name, and pass zero tools
    const chatRes = await fetch(`${base}/api/assistant/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Reflexive pronouns hakkında ne konuşmuştuk?' }),
    });
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();

    assert.ok(lastPayload, 'upstream completion must be called');
    assert.equal(lastPayload.tools, undefined, 'must not pass external tools');
    const sysPrompt = lastPayload.messages[0].content;
    assert.ok(sysPrompt.includes('Reflexive Pronouns'), 'must include matching user conversation');
    assert.equal(sysPrompt.includes('SECRET_NOTE_TOKEN_998877'), false, 'must NOT leak Vault notes');
    assert.equal(sysPrompt.includes('SECRET_FACT_TOKEN_554433'), false, 'must NOT leak user_facts');
    assert.equal(/deep\s*seek/i.test(chatJson.assistantMessage.content), false, 'brand mention must be scrubbed');
    assert.ok(chatJson.sources.some((s) => s.title.includes('Reflexive Pronouns')));
    assert.equal(chatJson.usage.requests, 1);
    assert.equal(chatJson.usage.totalTokens, 150);

    // A greeting is about no chat: nothing is looked up, sent along or shown as a reference
    const { isSmallTalk } = require('../server/assistant-chat');
    for (const text of ['selam', 'Selam! 👋', 'İyi günler', 'Teşekkür ederim.', 'hello']) assert.equal(isSmallTalk(text), true, text);
    for (const text of ['Selam dün ne konuşmuştuk?', 'tamam özetle', 'Reflexive pronouns', '???', '']) assert.equal(isSmallTalk(text), false, text);
    const greeting = brain.searchOwnConversationsForAssistant('Reflexive', { maxConversations: 0 });
    assert.deepEqual(greeting.sources, []);
    assert.equal(greeting.contextText.includes('###'), false, 'no chat contents for a greeting');

    // Second request must hit daily quota limit (limit=1 -> 429)
    const quotaRes = await fetch(`${base}/api/assistant/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: chatJson.session.id, message: 'İkinci mesaj' }),
    });
    assert.equal(quotaRes.status, 429);

    // Local BYOK provider config: save, verify raw API key is never returned in GET, test connection, then clear
    const saveCfgRes = await fetch(`${base}/api/assistant/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai',
        model: 'gpt-4o-mini',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-byok-secret-9876543210',
        dailyRequestLimit: 50,
      }),
    });
    assert.equal(saveCfgRes.status, 200);
    const saveCfgText = await saveCfgRes.text();
    assert.equal(saveCfgText.includes('sk-byok-secret-9876543210'), false, 'saved config response must never leak raw key');
    const saveCfgJson = JSON.parse(saveCfgText);
    assert.equal(saveCfgJson.config.source, 'local');
    assert.equal(saveCfgJson.config.model, 'gpt-4o-mini');
    assert.equal(saveCfgJson.config.hasApiKey, true);

    const testCfgRes = await fetch(`${base}/api/assistant/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(testCfgRes.status, 200);
    const testCfgJson = await testCfgRes.json();
    assert.equal(testCfgJson.ok, true);
    assert.equal(testCfgJson.model, 'gpt-4o-mini');

    const delCfgRes = await fetch(`${base}/api/assistant/config`, { method: 'DELETE' });
    assert.equal(delCfgRes.status, 200);
    const delCfgJson = await delCfgRes.json();
    assert.equal(delCfgJson.config.source, 'env');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UI 9. Dataset Downloads archive stores exported Excel & SQL files, lists, re-downloads, and deletes them', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('data-view="downloads"'), 'sidebar must include Downloads nav item');
  assert.ok(html.includes('id="view-downloads"'), 'Downloads view section must exist');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-dl-archive-test-'));
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  brain.ingestConversation({
    source: 'chatgpt',
    externalId: 'dl-test-1',
    title: 'Örnek İndirme Sohbeti',
    messages: [{ role: 'user', content: 'Merhaba' }, { role: 'assistant', content: 'Selam' }],
  });

  const server = createBrainServer(brain);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Export Excel (.xlsx) and SQLite SQL (.sql)
    const xlsxRes = await fetch(`${base}/api/datasets/conversations/export?format=xlsx`);
    assert.equal(xlsxRes.status, 200);
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    assert.equal(xlsxBuf.subarray(0, 4).toString('hex'), '504b0304');

    const sqlRes = await fetch(`${base}/api/datasets/conversations/export?format=sql&dialect=sqlite`);
    assert.equal(sqlRes.status, 200);
    const sqlText = await sqlRes.text();
    assert.ok(sqlText.includes('CREATE TABLE'));

    // List all downloads
    const listRes = await fetch(`${base}/api/datasets/downloads`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.totalCount, 2);
    assert.equal(listJson.downloads.length, 2);
    assert.ok(listJson.downloads.every((d) => d.exists === true && d.byteSize > 0));

    // Filter by format=sql
    const sqlListRes = await fetch(`${base}/api/datasets/downloads?format=sql`);
    const sqlListJson = await sqlListRes.json();
    assert.equal(sqlListJson.downloads.length, 1);
    assert.equal(sqlListJson.downloads[0].format, 'sql');
    assert.equal(sqlListJson.downloads[0].dialect, 'sqlite');

    // Re-download the saved xlsx file
    const xlsxItem = listJson.downloads.find((d) => d.format === 'xlsx');
    const redlRes = await fetch(`${base}/api/datasets/downloads/${encodeURIComponent(xlsxItem.id)}/file`);
    assert.equal(redlRes.status, 200);
    const redlBuf = Buffer.from(await redlRes.arrayBuffer());
    assert.equal(redlBuf.length, xlsxBuf.length);

    // Delete the xlsx download record & file
    const delRes = await fetch(`${base}/api/datasets/downloads/${encodeURIComponent(xlsxItem.id)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const afterList = await (await fetch(`${base}/api/datasets/downloads`)).json();
    assert.equal(afterList.totalCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UI 10. Hugging Face Hub & Safetensors integration: codec round-trip, token safety, Pull & Push', async () => {
  const {
    encodeSafetensors,
    decodeSafetensors,
    datasetRowsToSafetensors,
    safetensorsToDatasetRows,
  } = require('../server/huggingface');

  // 1. Native Safetensors codec round-trip
  const f32 = new Float32Array([0.5, -0.25, 1.0, 0.0, 0.75, -0.5]);
  const rawSt = encodeSafetensors(
    { embeddings: { dtype: 'F32', shape: [2, 3], data: f32 } },
    { source: 'unit-test' }
  );
  const decodedSt = decodeSafetensors(rawSt);
  assert.equal(decodedSt.metadata.source, 'unit-test');
  assert.equal(decodedSt.tensors.length, 1);
  assert.deepEqual(decodedSt.tensors[0].shape, [2, 3]);
  assert.equal(decodedSt.tensors[0].dtype, 'F32');
  assert.equal(decodedSt.tensors[0].preview[0], 0.5);

  // Tabular dataset round-trip through Safetensors
  const sampleRows = [
    { id: 1, title: 'Merhaba Tensör', score: 0.95 },
    { id: 2, title: 'İkinci Kayıt', score: 0.42 },
  ];
  const packedDs = datasetRowsToSafetensors(sampleRows, [
    { name: 'id', type: 'INTEGER' },
    { name: 'title', type: 'TEXT' },
    { name: 'score', type: 'REAL' },
  ]);
  const unpackedDs = safetensorsToDatasetRows(packedDs.buffer);
  assert.equal(unpackedDs.kind, 'omnibase-dataset');
  assert.equal(unpackedDs.rows.length, 2);
  assert.equal(unpackedDs.rows[0].title, 'Merhaba Tensör');
  assert.equal(unpackedDs.rows[1].id, 2);

  // 2. Full HTTP API test with mocked Hugging Face Hub
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-hf-test-'));
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();

  // Seed a semantic vector row into semantic_chunks to exercise the built-in `tensors` dataset
  brain.db.exec(`
    CREATE TABLE IF NOT EXISTS semantic_chunks (
      item_type TEXT NOT NULL,
      item_id TEXT NOT NULL,
      chunk INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      vector BLOB NOT NULL,
      PRIMARY KEY (item_type, item_id, chunk)
    );
  `);
  const seedVec = Buffer.from(new Float32Array([0.6, 0.8, 0.0, 0.0]).buffer);
  brain.db.prepare(
    'INSERT INTO semantic_chunks (item_type, item_id, chunk, content_hash, model, vector) VALUES (?, ?, ?, ?, ?, ?)'
  ).run('note', '04-Bilgi-Bankasi/tensor-test.md', 0, 'hash123', 'bge-m3', seedVec);

  const recordedCommits = [];
  const remoteTensorFile = encodeSafetensors(
    {
      embeddings: { dtype: 'F32', shape: [1, 4], data: new Float32Array([0.0, 0.0, 0.6, 0.8]) },
      chunk_indices: { dtype: 'I32', shape: [1], data: new Int32Array([0]) },
      item_id__utf8: { dtype: 'U8', shape: [12], data: Buffer.from('remote-doc-1', 'utf8') },
      item_id__offsets: { dtype: 'I64', shape: [2], data: new BigInt64Array([0n, 12n]) },
      item_type__utf8: { dtype: 'U8', shape: [4], data: Buffer.from('note', 'utf8') },
      item_type__offsets: { dtype: 'I64', shape: [2], data: new BigInt64Array([0n, 4n]) },
      content_hash__utf8: { dtype: 'U8', shape: [6], data: Buffer.from('rmhash', 'utf8') },
      content_hash__offsets: { dtype: 'I64', shape: [2], data: new BigInt64Array([0n, 6n]) },
    },
    { format: 'omnibase-semantic-vectors', version: '1', count: '1', dim: '4', model: 'bge-m3' }
  );

  const mockHfFetch = async (url, opts = {}) => {
    const u = String(url);
    const jsonResp = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(obj),
      arrayBuffer: async () => Buffer.from(JSON.stringify(obj)),
    });

    if (u.endsWith('/api/whoami-v2')) {
      return jsonResp({ name: 'seyma-hf', fullname: 'Seyma Test', orgs: [], auth: { accessToken: { role: 'write' } } });
    }
    if (u.includes('/api/datasets?')) {
      return jsonResp([{ id: 'seyma-hf/turkish-tensors', author: 'seyma-hf', downloads: 420, likes: 12, private: false, tags: ['safetensors'] }]);
    }
    if (u.includes('/api/datasets/seyma-hf/turkish-tensors/tree/main')) {
      return jsonResp([{ type: 'file', path: 'data/vectors.safetensors', size: remoteTensorFile.length }]);
    }
    if (u.includes('/splits?dataset=')) {
      return jsonResp({ splits: [{ config: 'default', split: 'train' }] });
    }
    if (u.includes('/datasets/seyma-hf/turkish-tensors/resolve/main/data/vectors.safetensors')) {
      return {
        ok: true,
        status: 200,
        text: async () => '',
        arrayBuffer: async () => remoteTensorFile,
      };
    }
    if (u.includes('/rows?dataset=seyma-hf%2Fqa-ds')) {
      return jsonResp({
        rows: [
          { row: { prompt: 'Tensör nedir?', answer: 'Çok boyutlu sayısal dizi.' } },
          { row: { prompt: 'Safetensors nedir?', answer: 'Hugging Face güvenli tensör formatı.' } },
        ],
      });
    }
    if (u.endsWith('/api/repos/create')) {
      return jsonResp({ url: 'https://huggingface.co/datasets/seyma-hf/omnibase-tensors' }, 200);
    }
    if (u.includes('/preupload/main')) {
      const body = JSON.parse(opts.body);
      return jsonResp({ files: body.files.map((f) => ({ path: f.path, uploadMode: 'regular' })) });
    }
    if (u.includes('/commit/main')) {
      recordedCommits.push({ url: u, body: String(opts.body || '') });
      return jsonResp({
        commitUrl: 'https://huggingface.co/datasets/seyma-hf/omnibase-tensors/commit/abc123',
        commitOid: 'abc123',
      });
    }
    return jsonResp({ error: `Unexpected mock URL: ${u}` }, 404);
  };

  const server = createBrainServer(brain, { hfFetchImpl: mockHfFetch });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Save HF token and verify raw token is NEVER leaked
    const secretToken = 'hf_superSecretTokenValue987654321';
    const saveRes = await fetch(`${base}/api/huggingface/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: secretToken, defaultNamespace: 'seyma-hf' }),
    });
    assert.equal(saveRes.status, 200);
    const saveText = await saveRes.text();
    assert.equal(saveText.includes(secretToken), false, 'HF config response must never leak raw token');
    const saveJson = JSON.parse(saveText);
    assert.equal(saveJson.config.configured, true);
    assert.equal(saveJson.config.hasToken, true);

    // Test connection
    const testRes = await fetch(`${base}/api/huggingface/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);
    assert.equal(testJson.username, 'seyma-hf');

    // Search & inspect
    const searchRes = await fetch(`${base}/api/huggingface/search?q=turkish&repoType=dataset`);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.items.length, 1);
    assert.equal(searchJson.items[0].id, 'seyma-hf/turkish-tensors');

    // Export built-in `tensors` dataset as .safetensors
    const expStRes = await fetch(`${base}/api/datasets/tensors/export?format=safetensors`);
    assert.equal(expStRes.status, 200);
    const expStBuf = Buffer.from(await expStRes.arrayBuffer());
    const expDecoded = decodeSafetensors(expStBuf);
    assert.equal(expDecoded.metadata.format, 'omnibase-semantic-vectors');
    assert.deepEqual(expDecoded.tensorMap.embeddings.shape, [1, 4]);

    // PUSH `tensors` to Hugging Face Hub (safetensors + jsonl + README.md)
    const pushRes = await fetch(`${base}/api/huggingface/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        datasetId: 'tensors',
        repoId: 'seyma-hf/omnibase-tensors',
        repoType: 'dataset',
        format: 'both',
        isPrivate: true,
      }),
    });
    assert.equal(pushRes.status, 200);
    const pushJson = await pushRes.json();
    assert.equal(pushJson.ok, true);
    assert.equal(pushJson.rowCount, 1);
    assert.ok(pushJson.files.some((f) => f.endsWith('.safetensors')));
    assert.ok(pushJson.files.some((f) => f.endsWith('.jsonl')));
    assert.equal(recordedCommits.length, 1);
    assert.ok(recordedCommits[0].body.includes('README.md'));

    // PULL .safetensors from Hugging Face Hub + import into semantic_chunks
    const pullStRes = await fetch(`${base}/api/huggingface/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoId: 'seyma-hf/turkish-tensors',
        repoType: 'dataset',
        mode: 'safetensors',
        filePath: 'data/vectors.safetensors',
        importIntoSemantic: true,
      }),
    });
    assert.equal(pullStRes.status, 200);
    const pullStJson = await pullStRes.json();
    assert.equal(pullStJson.ok, true);
    assert.equal(pullStJson.format, 'safetensors');
    assert.equal(pullStJson.semanticImported, 1);
    const semCount = brain.db.prepare('SELECT COUNT(*) AS cnt FROM semantic_chunks').get().cnt;
    assert.equal(semCount, 2, 'pulled semantic vector should be imported into semantic_chunks');

    // PULL dataset rows via datasets-server
    const pullRowsRes = await fetch(`${base}/api/huggingface/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoId: 'seyma-hf/qa-ds',
        repoType: 'dataset',
        mode: 'rows',
        config: 'default',
        split: 'train',
        length: 10,
      }),
    });
    assert.equal(pullRowsRes.status, 200);
    const pullRowsJson = await pullRowsRes.json();
    assert.equal(pullRowsJson.ok, true);
    assert.equal(pullRowsJson.rowCount, 2);

    // Verify transfer history recorded all 3 operations (1 push + 2 pulls)
    const histRes = await fetch(`${base}/api/huggingface/history`);
    const histJson = await histRes.json();
    assert.equal(histJson.history.length, 3);

    // Clear token
    const delCfgRes = await fetch(`${base}/api/huggingface/config`, { method: 'DELETE' });
    const delCfgJson = await delCfgRes.json();
    assert.equal(delCfgJson.config.configured, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
