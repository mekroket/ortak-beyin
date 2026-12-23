'use strict';

/**
 * Zero-dependency platform package builder for OmniBase.
 * Generates:
 *  - hosting-php/downloads/OmniBase-Setup.exe  (Windows installer; built with the
 *    IExpress tool that ships with Windows, so this step runs on Windows only)
 *  - hosting-php/downloads/OmniBase-macOS.zip  (contains OmniBase.app)
 *  - hosting-php/downloads/install-mac.sh      (Terminal installer for the zip,
 *    served as https://omnibase.com.tr/install-mac.sh; pins the zip's SHA-256)
 *  - hosting-php/downloads/manifest.json
 *
 * Neither package carries Node.js: on install (Windows) or first launch (macOS)
 * the official runtime is downloaded from nodejs.org and checked against the
 * SHA-256 pinned in packaging/node-runtime.json.
 *
 * Preserves POSIX executable bits (0755) inside the ZIP central directory so
 * macOS Archive Utility keeps the app launcher executable.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { compareSemver } = require('../server/updater');
const { TRUSTED_UPDATE_KEYS, signManifest, verifyManifest } = require('../server/update-signature');

const ROOT = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT, 'hosting-php', 'downloads');

// Precomputed CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return { dosDate, dosTime };
}

/**
 * Builds a standards-compliant ZIP archive buffer from an array of entries.
 * @param {Array<{ name: string, data: Buffer, mode?: number, mtime?: Date }>} entries
 * @returns {Buffer}
 */
function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    const deflated = zlib.deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.length < rawData.length;
    const compData = useDeflate ? deflated : rawData;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawData);
    const { dosDate, dosTime } = dosDateTime(entry.mtime || new Date());
    const unixMode = (entry.mode || 0o100644) & 0xffff;
    const externalAttr = (unixMode << 16) >>> 0;

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4);         // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);     // compression method
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);         // extra len

    localParts.push(localHeader, nameBuf, compData);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3) + 2.0
    centralHeader.writeUInt16LE(20, 6);         // version needed
    centralHeader.writeUInt16LE(0x0800, 8);     // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);         // extra len
    centralHeader.writeUInt16LE(0, 32);         // comment len
    centralHeader.writeUInt16LE(0, 34);         // disk number start
    centralHeader.writeUInt16LE(0, 36);         // internal file attr
    centralHeader.writeUInt32LE(externalAttr, 38); // external file attr (Unix permissions)
    centralHeader.writeUInt32LE(offset, 42);    // local header offset

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compData.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);            // EOCD signature
  eocd.writeUInt16LE(0, 4);                     // disk number
  eocd.writeUInt16LE(0, 6);                     // start disk
  eocd.writeUInt16LE(entries.length, 8);        // entries on disk
  eocd.writeUInt16LE(entries.length, 10);       // total entries
  eocd.writeUInt32LE(centralDir.length, 12);    // central dir size
  eocd.writeUInt32LE(offset, 16);               // central dir offset
  eocd.writeUInt16LE(0, 20);                    // comment len

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const SHARED_FILES = [
  'package.json',
  'app.js',
  '.env.example',
  'README.md',
  'HOSTING.md',
  'packaging/extension-store.json',
];

const SHARED_DIRS = [
  '.claude-plugin',
  'server',
  'public',
  'extension',
  'claude-code-plugin',
  'antigravity-plugin',
];

const SHARED_DESKTOP_FILES = [
  'desktop/build-icon.js',
  'desktop/launch-app.js',
  'desktop/run-server.js',
  'desktop/setup-plugins.js',
];

function walkFiles(baseDir, relDir, out) {
  const absDir = path.join(baseDir, relDir);
  if (!fs.existsSync(absDir)) return;
  const items = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    if (item.name === '.DS_Store' || item.name === 'Thumbs.db') continue;
    const childRel = path.posix.join(relDir.replace(/\\/g, '/'), item.name);
    if (item.isDirectory()) {
      walkFiles(baseDir, childRel, out);
    } else if (item.isFile()) {
      out.push(childRel);
    }
  }
}

/**
 * Collects the app's own files (server, UI, plugins, extension).
 * @param {string} rootDir
 * @returns {Array<{ rel: string, data: Buffer, mode: number, mtime: Date }>}
 */
function collectAppFiles(rootDir) {
  const relFiles = [...SHARED_FILES, ...SHARED_DESKTOP_FILES, 'desktop/app.ico'];
  for (const dir of SHARED_DIRS) {
    walkFiles(rootDir, dir, relFiles);
  }

  const seen = new Set();
  const files = [];
  for (const rel of relFiles) {
    const normalized = rel.replace(/\\/g, '/');
    if (seen.has(normalized)) continue;
    seen.add(normalized);

    const abs = path.join(rootDir, normalized);
    if (!fs.existsSync(abs)) {
      throw new Error(`Paketleme hatasi: dosya bulunamadi -> ${normalized}`);
    }
    const stat = fs.statSync(abs);
    let data = fs.readFileSync(abs);
    if (normalized === 'antigravity-plugin/omnibase/mcp_config.json') {
      // Always package portable placeholder template so machine-specific paths never leak into release packages
      const portableMcp = {
        mcpServers: {
          omnibase: {
            command: 'node',
            args: ['--no-warnings', '{{OMNIBASE_MCP_SCRIPT}}'],
            env: {
              OMNIBASE_PORT: '3847',
            },
          },
        },
      };
      data = Buffer.from(JSON.stringify(portableMcp, null, 2) + '\n', 'utf8');
    }
    const isExecutable = normalized.endsWith('.command') || normalized.endsWith('.sh');
    if (isExecutable) {
      data = Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
    }
    files.push({ rel: normalized, data, mode: isExecutable ? 0o100755 : 0o100644, mtime: stat.mtime });
  }
  return files;
}

function loadRuntimePin(rootDir) {
  const pin = JSON.parse(fs.readFileSync(path.join(rootDir, 'packaging', 'node-runtime.json'), 'utf8'));
  for (const key of ['win-x64.zip', 'win-arm64.zip', 'darwin-arm64.tar.gz', 'darwin-x64.tar.gz']) {
    if (!/^[0-9a-f]{64}$/.test(pin.sha256[key] || '')) throw new Error(`packaging/node-runtime.json: missing sha256 for ${key}`);
  }
  if (!/^v\d+\.\d+\.\d+$/.test(pin.version)) throw new Error('packaging/node-runtime.json: bad version');
  return pin;
}

function fillTemplate(text, values) {
  let out = text;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`__${key}__`).join(value);
  }
  const left = out.match(/__[A-Z0-9_]+__/);
  if (left) throw new Error(`Template value missing: ${left[0]}`);
  return out;
}

function readTemplate(rootDir, rel, values, { crlf = false } = {}) {
  let text = fillTemplate(fs.readFileSync(path.join(rootDir, rel), 'utf8').replace(/\r\n/g, '\n'), values);
  if (crlf) text = text.replace(/\n/g, '\r\n');
  return Buffer.from(text, 'utf8');
}

/**
 * Entries of OmniBase-macOS.zip: a single OmniBase.app bundle.
 */
function buildMacEntries(rootDir, appFiles, pin, appVersion) {
  const values = {
    APP_VERSION: appVersion,
    NODE_VERSION: pin.version,
    SHA_DARWIN_ARM64: pin.sha256['darwin-arm64.tar.gz'],
    SHA_DARWIN_X64: pin.sha256['darwin-x64.tar.gz'],
  };
  const now = new Date();
  const base = 'OmniBase.app/Contents';
  const icnsPath = path.join(os.tmpdir(), `omnibase-icon-${process.pid}.icns`);
  require('../desktop/build-icon').buildIcnsFile(icnsPath);
  const icns = fs.readFileSync(icnsPath);
  fs.rmSync(icnsPath, { force: true });

  const entries = [
    { name: `${base}/Info.plist`, data: readTemplate(rootDir, 'packaging/macos/Info.plist', values), mode: 0o100644, mtime: now },
    { name: `${base}/MacOS/OmniBase`, data: readTemplate(rootDir, 'packaging/macos/launcher.sh', values), mode: 0o100755, mtime: now },
    { name: `${base}/PkgInfo`, data: Buffer.from('APPL????', 'ascii'), mode: 0o100644, mtime: now },
    { name: `${base}/Resources/OmniBase.icns`, data: icns, mode: 0o100644, mtime: now },
  ];
  for (const f of appFiles) {
    entries.push({ name: `${base}/Resources/app/${f.rel}`, data: f.data, mode: f.mode, mtime: f.mtime });
  }
  return entries;
}

/**
 * Builds OmniBase-Windows-App.zip (pure app files, zero unsigned .exe) for the PowerShell 1-line installer.
 */
function buildWindowsAppZip(rootDir, appFiles, pin, appVersion, builtAt) {
  const values = {
    APP_VERSION: appVersion,
    NODE_VERSION: pin.version,
    SHA_WIN_X64: pin.sha256['win-x64.zip'],
    SHA_WIN_ARM64: pin.sha256['win-arm64.zip'],
  };
  const now = new Date();
  const payload = appFiles.map((f) => ({ name: f.rel, data: f.data, mode: f.mode, mtime: f.mtime }));
  payload.push(
    { name: 'packaging-windows/OmniBase.vbs', data: readTemplate(rootDir, 'packaging/windows/OmniBase.vbs', values, { crlf: true }), mode: 0o100644, mtime: now },
    { name: 'packaging-windows/uninstall.ps1', data: readTemplate(rootDir, 'packaging/windows/uninstall.ps1', values, { crlf: true }), mode: 0o100644, mtime: now },
    { name: '.omnibase-build.json', data: Buffer.from(JSON.stringify({ version: appVersion, builtAt }, null, 2) + '\n', 'utf8'), mode: 0o100644, mtime: now },
  );
  return createZipBuffer(payload);
}

/**
 * Builds OmniBase-Setup.exe with IExpress (C:\Windows\System32\iexpress.exe).
 * The exe unpacks install.ps1 + app.zip to a temp folder and runs the installer.
 */
function buildWindowsSetup(rootDir, appFiles, pin, appVersion, outPath) {
  const iexpress = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'iexpress.exe');
  if (process.platform !== 'win32' || !fs.existsSync(iexpress)) {
    return null;
  }
  const values = {
    APP_VERSION: appVersion,
    NODE_VERSION: pin.version,
    SHA_WIN_X64: pin.sha256['win-x64.zip'],
    SHA_WIN_ARM64: pin.sha256['win-arm64.zip'],
  };
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-setup-'));
  try {
    const now = new Date();
    const payload = appFiles.map((f) => ({ name: f.rel, data: f.data, mode: f.mode, mtime: f.mtime }));
    payload.push(
      { name: 'packaging-windows/OmniBase.vbs', data: readTemplate(rootDir, 'packaging/windows/OmniBase.vbs', values, { crlf: true }), mode: 0o100644, mtime: now },
      { name: 'packaging-windows/uninstall.ps1', data: readTemplate(rootDir, 'packaging/windows/uninstall.ps1', values, { crlf: true }), mode: 0o100644, mtime: now },
    );
    fs.writeFileSync(path.join(stage, 'app.zip'), createZipBuffer(payload));
    fs.writeFileSync(path.join(stage, 'install.ps1'), readTemplate(rootDir, 'packaging/windows/install.ps1', values, { crlf: true }));
    fs.writeFileSync(path.join(stage, 'setup.cmd'), readTemplate(rootDir, 'packaging/windows/setup.cmd', values, { crlf: true }));

    const target = path.join(stage, 'OmniBase-Setup.exe');
    const sed = [
      '[Version]',
      'Class=IEXPRESS',
      'SEDVersion=3',
      '[Options]',
      'PackagePurpose=InstallApp',
      'ShowInstallProgramWindow=0',
      'HideExtractAnimation=1',
      'UseLongFileName=1',
      'InsideCompressed=0',
      'CAB_FixedSize=0',
      'CAB_ResvCodeSigning=0',
      'RebootMode=N',
      'InstallPrompt=%InstallPrompt%',
      'DisplayLicense=%DisplayLicense%',
      'FinishMessage=%FinishMessage%',
      'TargetName=%TargetName%',
      'FriendlyName=%FriendlyName%',
      'AppLaunched=%AppLaunched%',
      'PostInstallCmd=%PostInstallCmd%',
      'AdminQuietInstCmd=%AdminQuietInstCmd%',
      'UserQuietInstCmd=%UserQuietInstCmd%',
      'SourceFiles=SourceFiles',
      '[Strings]',
      'InstallPrompt=',
      'DisplayLicense=',
      'FinishMessage=',
      `TargetName=${target}`,
      'FriendlyName=OmniBase Setup',
      'AppLaunched=cmd.exe /c setup.cmd',
      'PostInstallCmd=<None>',
      'AdminQuietInstCmd=',
      'UserQuietInstCmd=',
      'FILE0="install.ps1"',
      'FILE1="setup.cmd"',
      'FILE2="app.zip"',
      '[SourceFiles]',
      `SourceFiles0=${stage}\\`,
      '[SourceFiles0]',
      '%FILE0%=',
      '%FILE1%=',
      '%FILE2%=',
      '',
    ].join('\r\n');
    const sedPath = path.join(stage, 'setup.sed');
    fs.writeFileSync(sedPath, sed, 'latin1');
    execFileSync(iexpress, ['/N', '/Q', sedPath], { stdio: 'ignore', windowsHide: true });
    if (!fs.existsSync(target)) throw new Error('IExpress did not produce OmniBase-Setup.exe');
    fs.copyFileSync(target, outPath);
    return fs.readFileSync(outPath);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function describe(buf, filename, downloadPath, extra = {}) {
  return {
    filename,
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    downloadPath,
    ...extra,
  };
}

/**
 * Every published build gets its own number, so the app can show that an update really changed something:
 * package.json sets it when it is ahead (e.g. 1.2.0), otherwise the last published patch number goes up.
 */
function nextVersion(packageVersion, publishedVersion) {
  const base = String(packageVersion || '1.0.0');
  if (!publishedVersion || compareSemver(base, publishedVersion) > 0) return base;
  const [major, minor, patch] = String(publishedVersion).split('.').map((n) => parseInt(n, 10) || 0);
  return `${major}.${minor}.${(patch || 0) + 1}`;
}

function buildDownloads({ rootDir = ROOT, outputDir = OUTPUT_DIR, signingKey = '', trustedKeys = TRUSTED_UPDATE_KEYS } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const pin = loadRuntimePin(rootDir);
  fs.mkdirSync(outputDir, { recursive: true });

  const appFiles = collectAppFiles(rootDir);
  const manifestPath = path.join(outputDir, 'manifest.json');
  const previous = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  const appVersion = nextVersion(pkg.version, previous && previous.version);

  const manifest = {
    version: appVersion,
    builtAt: new Date().toISOString(),
    nodeRuntime: pin.version,
    platforms: {},
  };

  const macEntries = buildMacEntries(rootDir, appFiles, pin, appVersion);
  macEntries.push({
    name: 'OmniBase.app/Contents/Resources/app/.omnibase-build.json',
    data: Buffer.from(JSON.stringify({ version: appVersion, builtAt: manifest.builtAt }, null, 2) + '\n', 'utf8'),
    mode: 0o100644,
    mtime: new Date(),
  });
  const macBuf = createZipBuffer(macEntries);
  fs.writeFileSync(path.join(outputDir, 'OmniBase-macOS.zip'), macBuf);
  manifest.platforms.mac = describe(macBuf, 'OmniBase-macOS.zip', '/indir/mac', {
    kind: 'app',
    installCommand: 'curl -fsSL https://omnibase.com.tr/install-mac.sh | bash',
  });
  let chromeExtId = '';
  try {
    const extStore = JSON.parse(fs.readFileSync(path.join(rootDir, 'packaging', 'extension-store.json'), 'utf8'));
    if (/^[a-p]{32}$/.test(String(extStore.chromeWebStoreId || '').trim())) {
      chromeExtId = String(extStore.chromeWebStoreId).trim();
    }
  } catch {
    chromeExtId = '';
  }

  // Files curl downloads carry no quarantine flag, so this path opens without the Gatekeeper prompt
  const installer = readTemplate(rootDir, 'packaging/macos/install-mac.sh', {
    APP_VERSION: appVersion,
    ZIP_SHA256: manifest.platforms.mac.sha256,
    CHROME_EXT_ID: chromeExtId,
    NODE_VERSION: pin.version,
    SHA_DARWIN_ARM64: pin.sha256['darwin-arm64.tar.gz'],
    SHA_DARWIN_X64: pin.sha256['darwin-x64.tar.gz'],
  });
  fs.writeFileSync(path.join(outputDir, 'install-mac.sh'), installer);

  const winAppZipBuf = buildWindowsAppZip(rootDir, appFiles, pin, appVersion, manifest.builtAt);
  fs.writeFileSync(path.join(outputDir, 'OmniBase-Windows-App.zip'), winAppZipBuf);
  const winAppZipSha = crypto.createHash('sha256').update(winAppZipBuf).digest('hex');
  const winPsInstaller = readTemplate(rootDir, 'packaging/windows/install-win.ps1', {
    APP_VERSION: appVersion,
    ZIP_SHA256: winAppZipSha,
    CHROME_EXT_ID: chromeExtId,
    NODE_VERSION: pin.version,
    SHA_WIN_X64: pin.sha256['win-x64.zip'],
    SHA_WIN_ARM64: pin.sha256['win-arm64.zip'],
  }, { crlf: true });
  fs.writeFileSync(path.join(outputDir, 'install-win.ps1'), winPsInstaller);

  const exePath = path.join(outputDir, 'OmniBase-Setup.exe');
  const exeBuf = buildWindowsSetup(rootDir, appFiles, pin, appVersion, exePath);
  if (exeBuf) {
    manifest.platforms.windows = describe(exeBuf, 'OmniBase-Setup.exe', '/indir/windows', {
      kind: 'installer',
      installCommand: 'irm https://omnibase.com.tr/install-win.ps1 | iex',
      appZipFilename: 'OmniBase-Windows-App.zip',
      appZipSha256: winAppZipSha,
    });
  } else if (previous && previous.platforms && previous.platforms.windows && fs.existsSync(exePath)) {
    // Not on Windows: keep the installer that is already there.
    manifest.platforms.windows = {
      ...previous.platforms.windows,
      installCommand: 'irm https://omnibase.com.tr/install-win.ps1 | iex',
      appZipFilename: 'OmniBase-Windows-App.zip',
      appZipSha256: winAppZipSha,
    };
    process.stderr.write('Windows kurulum dosyasi yalnizca Windows uzerinde derlenebilir; mevcut OmniBase-Setup.exe korundu.\n');
  } else {
    throw new Error('OmniBase-Setup.exe yalnizca Windows uzerinde (IExpress ile) derlenebilir.');
  }

  // Old portable zip is replaced by the installer + clean app zip.
  fs.rmSync(path.join(outputDir, 'OmniBase-Windows.zip'), { force: true });

  if (signingKey) {
    manifest.signature = signManifest(manifest, signingKey);
    // A wrong key would publish an update that every installed copy refuses
    if (!verifyManifest(manifest, trustedKeys)) throw new Error('The signing key does not belong to a key in server/update-signature.js');
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

module.exports = {
  crc32,
  createZipBuffer,
  collectAppFiles,
  buildMacEntries,
  buildDownloads,
  nextVersion,
};

if (require.main === module) {
  const signingKey = process.env.OMNIBASE_UPDATE_SIGNING_KEY || '';
  if (!signingKey && !process.argv.includes('--unsigned')) {
    process.stderr.write('OMNIBASE_UPDATE_SIGNING_KEY is missing. Installed copies refuse unsigned updates; add --unsigned only for a local try-out.\n');
    process.exit(1);
  }
  const manifest = buildDownloads({ signingKey });
  for (const [key, info] of Object.entries(manifest.platforms)) {
    const kb = Math.round(info.bytes / 1024);
    process.stdout.write(`[${key}] ${info.filename} -> ${kb} KB (sha256:${info.sha256.slice(0, 12)})\n`);
  }
}
