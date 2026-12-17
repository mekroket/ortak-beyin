'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 3847);
const APP_URL = `http://127.0.0.1:${PORT}`;
const PROFILE_DIR = path.join(ROOT, 'data', 'desktop-profile');

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(`${APP_URL}/api/health`, { timeout: 1000 }, (res) => {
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
  const child = spawn(process.execPath, ['--use-system-ca', '--no-warnings', serverScript], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT) },
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await checkHealth()) return true;
  }
  return false;
}

function findDesktopRuntime() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

async function main() {
  const ok = await ensureServerRunning();
  if (!ok) {
    process.stderr.write('Yerel Ortak Beyin sunucusu başlatılamadı.\n');
    process.exit(1);
  }

  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const browserBin = findDesktopRuntime();

  if (browserBin) {
    const appProc = spawn(browserBin, [
      `--app=${APP_URL}`,
      `--user-data-dir=${PROFILE_DIR}`,
      '--window-size=1320,840',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
    ], {
      detached: true,
      windowsHide: false,
      stdio: 'ignore',
    });
    appProc.unref();
  } else {
    // Fallback to OS default browser
    const fallback = spawn('cmd.exe', ['/c', 'start', '', APP_URL], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    fallback.unref();
  }
}

main().catch((err) => {
  process.stderr.write(String(err) + '\n');
  process.exit(1);
});
