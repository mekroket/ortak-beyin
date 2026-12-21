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
function resolveDefaultDataRoot() {
  if (process.env.OMNIBASE_DATA_HOME) return path.resolve(process.env.OMNIBASE_DATA_HOME);
  if (process.platform === 'win32') {
    const installedAppDir = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OmniBase', 'app').toLowerCase();
    if (installedAppDir && ROOT.toLowerCase() === installedAppDir) {
      return path.join(os.homedir(), 'OmniBase');
    }
  }
  return ROOT;
}

const DATA_ROOT = resolveDefaultDataRoot();
const PROFILE_DIR = path.join(DATA_ROOT, 'data', 'desktop-profile');
// The installed apps run without a console, so server output and start-up
// failures go to a log file the user (or support) can open.
const LOG_DIR = process.env.OMNIBASE_LOG_DIR
  ? path.resolve(process.env.OMNIBASE_LOG_DIR)
  : path.join(DATA_ROOT, 'data', 'logs');
const SERVER_LOG = path.join(LOG_DIR, 'server.log');
// First start on a new machine can be slow (macOS scans a new binary, the
// database and search index are created), so wait well past a few seconds.
const START_TIMEOUT_MS = Number(process.env.OMNIBASE_START_TIMEOUT_MS || 45000);

function openServerLog() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    let flags = 'a';
    try {
      if (fs.statSync(SERVER_LOG).size > 2 * 1024 * 1024) flags = 'w';
    } catch {
      // no log yet
    }
    const fd = fs.openSync(SERVER_LOG, flags);
    fs.writeSync(fd, `\n--- ${new Date().toISOString()} starting OmniBase server (node ${process.version})\n`);
    return fd;
  } catch {
    return 'ignore';
  }
}

function tailFile(file, lines = 15) {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/** Shows a native error dialog, since the installed app has no console. */
function showStartupError(message) {
  if (process.env.OMNIBASE_NO_DIALOG) return; // tests
  try {
    if (process.platform === 'darwin') {
      const text = message.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      spawn('/usr/bin/osascript', ['-e', `display dialog "${text}" with title "OmniBase" buttons {"OK"} default button "OK" with icon caution`], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      const text = message.replace(/'/g, "''");
      spawn('powershell.exe', ['-NoProfile', '-Command', `Add-Type -AssemblyName PresentationFramework; [void][System.Windows.MessageBox]::Show('${text}', 'OmniBase')`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  } catch {
    // best effort
  }
}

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
  const logFd = openServerLog();
  const spawnOpts = {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, PORT: String(PORT), OMNIBASE_DATA_HOME: DATA_ROOT },
  };
  if (process.platform === 'win32') {
    spawnOpts.windowsHide = true;
  }

  const child = spawn(process.execPath, getServerNodeArgs(serverScript), spawnOpts);
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.unref();
  if (typeof logFd === 'number') {
    try { fs.closeSync(logFd); } catch { /* the child keeps its own copy */ }
  }

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    if (await checkHealth()) return true;
    if (exited) break; // the server crashed: no point waiting
  }
  return checkHealth();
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
  const serverOnly = process.argv.includes('--server-only');
  const waitRestart = process.argv.includes('--wait-restart');

  // Auto-configure MCP plugin paths on first run in extracted release packages (outside git dev checkouts)
  if (!fs.existsSync(path.join(ROOT, '.git'))) {
    try {
      syncLocalPluginConfigs({ rootDir: ROOT, onlyIfPlaceholder: true });
    } catch {
      // non-fatal
    }
  }

  // When invoked by the in-app updater, wait for the previous server to release the port before starting the updated one
  if (waitRestart) {
    const downDeadline = Date.now() + 8000;
    while (Date.now() < downDeadline) {
      if (!(await checkHealth())) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const ok = await ensureServerRunning();
  if (!ok) {
    const tail = tailFile(SERVER_LOG);
    process.stderr.write(`OmniBase server could not start. Log: ${SERVER_LOG}\n${tail}\n`);
    if (!serverOnly) {
      showStartupError(
        `OmniBase could not start. Details are in:\n${SERVER_LOG}\n\n`
        + `OmniBase başlatılamadı. Ayrıntılar bu dosyada.`
        + (tail ? `\n\n${tail.split('\n').slice(-4).join('\n').slice(0, 600)}` : ''),
      );
    }
    process.exit(1);
  }

  if (serverOnly) {
    return;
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
  SERVER_LOG,
  getBrowserCandidates,
  findDesktopRuntime,
  getFallbackOpenCommand,
  openFallbackBrowser,
  ensureServerRunning,
};

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(String((err && err.stack) || err) + '\n');
    showStartupError(`OmniBase could not start / OmniBase başlatılamadı:\n${String((err && err.message) || err).slice(0, 400)}`);
    process.exit(1);
  });
}
