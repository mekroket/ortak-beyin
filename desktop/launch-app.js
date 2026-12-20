'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { getServerNodeArgs } = require('./run-server');
const { syncLocalPluginConfigs } = require('./setup-plugins');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 3847);
const APP_URL = `http://127.0.0.1:${PORT}`;
const DATA_ROOT = process.env.OMNIBASE_DATA_HOME ? path.resolve(process.env.OMNIBASE_DATA_HOME) : ROOT;
const PROFILE_DIR = path.join(DATA_ROOT, 'data', 'desktop-profile');

function checkHealth(appUrl = APP_URL) {
  return new Promise((resolve) => {
    const req = http.get(`${appUrl}/api/health`, { timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureServerRunning() {
  if (await checkHealth()) return true;

  const serverScript = path.join(ROOT, 'server', 'index.js');
  const spawnOpts = {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT) },
  };
  if (process.platform === 'win32') {
    spawnOpts.windowsHide = true;
  }

  const child = spawn(process.execPath, getServerNodeArgs(serverScript), spawnOpts);
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await checkHealth()) return true;
  }
  return false;
}

/**
 * Returns candidate Chromium-based desktop browser binaries for the given OS.
 * @param {NodeJS.Platform} [platform]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [homeDir]
 * @returns {string[]}
 */
function getBrowserCandidates(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (platform === 'darwin') {
    const appRoots = ['/Applications', path.join(homeDir || '', 'Applications')];
    const macBrowsers = [
      ['Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'],
      ['Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'],
      ['Brave Browser.app', 'Contents', 'MacOS', 'Brave Browser'],
      ['Arc.app', 'Contents', 'MacOS', 'Arc'],
      ['Chromium.app', 'Contents', 'MacOS', 'Chromium'],
    ];
    const out = [];
    for (const root of appRoots) {
      if (!root) continue;
      for (const parts of macBrowsers) {
        out.push(path.join(root, ...parts));
      }
    }
    return out;
  }

  if (platform === 'win32') {
    return [
      path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ];
  }

  // Linux / other POSIX
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
    '/snap/bin/chromium',
  ];
}

function findDesktopRuntime(platform = process.platform, env = process.env, homeDir = os.homedir(), existsFn = fs.existsSync) {
  const candidates = getBrowserCandidates(platform, env, homeDir);
  return candidates.find((p) => p && existsFn(p)) || null;
}

/**
 * Returns the OS-native command & arguments to open a URL in the default browser.
 * @param {string} url
 * @param {NodeJS.Platform} [platform]
 * @returns {{ cmd: string, args: string[], windowsHide?: boolean }}
 */
function getFallbackOpenCommand(url, platform = process.platform) {
  if (platform === 'darwin') {
    return { cmd: 'open', args: [url] };
  }
  if (platform === 'win32') {
    return { cmd: 'cmd.exe', args: ['/c', 'start', '', url], windowsHide: true };
  }
  return { cmd: 'xdg-open', args: [url] };
}

function openFallbackBrowser(url = APP_URL, platform = process.platform) {
  const spec = getFallbackOpenCommand(url, platform);
  const opts = {
    detached: true,
    stdio: 'ignore',
  };
  if (spec.windowsHide) {
    opts.windowsHide = true;
  }
  const proc = spawn(spec.cmd, spec.args, opts);
  proc.unref();
}

async function main() {
  // Auto-configure MCP plugin paths on first run in extracted release packages (outside git dev checkouts)
  if (!fs.existsSync(path.join(ROOT, '.git'))) {
    try {
      syncLocalPluginConfigs({ rootDir: ROOT, onlyIfPlaceholder: true });
    } catch {
      // non-fatal
    }
  }

  const ok = await ensureServerRunning();
  if (!ok) {
    process.stderr.write('Yerel OmniBase sunucusu baslatilamadi.\n');
    process.exit(1);
  }

  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const browserBin = findDesktopRuntime();

  if (browserBin) {
    const launchArgs = [
      `--app=${APP_URL}`,
      `--user-data-dir=${PROFILE_DIR}`,
      '--window-size=1320,840',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
    ];
    const opts = {
      detached: true,
      stdio: 'ignore',
    };
    if (process.platform === 'win32') {
      opts.windowsHide = false;
    }
    const appProc = spawn(browserBin, launchArgs, opts);
    appProc.unref();
  } else {
    openFallbackBrowser(APP_URL);
  }
}

module.exports = {
  getBrowserCandidates,
  findDesktopRuntime,
  getFallbackOpenCommand,
  openFallbackBrowser,
  ensureServerRunning,
};

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(String(err) + '\n');
    process.exit(1);
  });
}
