'use strict';

/**
 * Zero-dependency platform package builder for OmniBase.
 * Generates:
 *  - hosting-php/downloads/OmniBase-Windows.zip
 *  - hosting-php/downloads/OmniBase-macOS.zip
 *  - hosting-php/downloads/manifest.json
 *
 * Preserves POSIX executable bits (0755) inside the ZIP central directory so
 * macOS Finder Archive Utility and unzip keep .command launchers executable.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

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

const WINDOWS_EXTRA_FILES = [
  'Baslat-Ortak-Beyin.bat',
  'Ortak-Beyin.vbs',
  'Arka-Plani-Otomatik-Baslat.bat',
  'desktop/start-server.vbs',
  'desktop/app.ico',
];

const MAC_EXTRA_FILES = [
  'Baslat-Ortak-Beyin.command',
  'Arka-Plani-Otomatik-Baslat-Mac.command',
];

const WINDOWS_README = [
  '====================================================================',
  '  OmniBase — Windows Kurulum ve Baslatma Rehberi',
  '====================================================================',
  '',
  'Gereksinim: Node.js 22.13+ (onerilen: 24 LTS) — https://nodejs.org/',
  '(Ek npm paketi kurulumu gerekmez, %100 sifir bagimlilikla calisir.)',
  '',
  '1. BASLATMA:',
  '   - Bu klasordeki "Baslat-Ortak-Beyin.bat" dosyasina cift tiklayin.',
  '   - OmniBase masaustu penceresi (http://127.0.0.1:3847) otomatik acilir.',
  '',
  '2. WINDOWS ACILISINDA OTOMATIK BASLATMA (OPSIYONEL):',
  '   - "Arka-Plani-Otomatik-Baslat.bat" dosyasina bir kez cift tiklayin.',
  '',
  '3. BULUT YEDEKLEME & MOBIL ERISIM:',
  '   - Uygulamada "Baglanti" sekmesine girin.',
  '   - "Google ile Hesabini Bagla (omnibase.com.tr)" butonuna basin.',
  '',
  '4. TARAYICI EKLENTISI (ChatGPT / Gemini / Claude):',
  '   - Chrome/Edge uzerinde chrome://extensions acin.',
  '   - Gelistirici Modu -> Paketlenmemis oge yukle -> "extension" klasorunu secin.',
  '',
].join('\r\n');

const MAC_README = [
  '====================================================================',
  '  OmniBase — macOS Kurulum ve Baslatma Rehberi',
  '====================================================================',
  '',
  'Gereksinim: Node.js 22.13+ (onerilen: 24 LTS) — https://nodejs.org/',
  '(Homebrew varsa: brew install node)',
  '',
  '1. BASLATMA:',
  '   - Bu klasordeki "Baslat-Ortak-Beyin.command" dosyasina cift tiklayin.',
  '   - Ilk acilista macOS guvenlik uyarisi cikarsa:',
  '     Dosyaya SAG TIK -> "Ac" (Open) secenegini kullanin.',
  '   - OmniBase masaustu penceresi (http://127.0.0.1:3847) otomatik acilir.',
  '',
  '2. MAC ACILISINDA OTOMATIK BASLATMA (OPSIYONEL):',
  '   - "Arka-Plani-Otomatik-Baslat-Mac.command" dosyasina bir kez cift tiklayin.',
  '   - Kaldirmak icin ayni dosyayi tekrar calistirip [2] secenegini secin.',
  '',
  '3. TERMINALDEN CALISTIRMAK ISTERSENIZ:',
  '   - cd <bu-klasor> && npm start',
  '',
  '4. BULUT YEDEKLEME & MOBIL ERISIM:',
  '   - Uygulamada "Baglanti" sekmesine girin.',
  '   - "Google ile Hesabini Bagla (omnibase.com.tr)" butonuna basin.',
  '',
  '5. TARAYICI EKLENTISI (ChatGPT / Gemini / Claude):',
  '   - Chrome/Edge/Brave uzerinde chrome://extensions acin.',
  '   - Gelistirici Modu -> Paketlenmemis oge yukle -> "extension" klasorunu secin.',
  '',
].join('\n');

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

function collectEntries(rootDir, prefix, platform) {
  const relFiles = [...SHARED_FILES, ...SHARED_DESKTOP_FILES];
  for (const dir of SHARED_DIRS) {
    walkFiles(rootDir, dir, relFiles);
  }
  if (platform === 'windows') {
    relFiles.push(...WINDOWS_EXTRA_FILES);
  } else {
    relFiles.push(...MAC_EXTRA_FILES);
  }

  const seen = new Set();
  const entries = [];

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
      // Always package portable placeholder template so machine-specific paths never leak into release ZIPs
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
      // Ensure Unix LF line endings for macOS shell launchers
      data = Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
    }
    const mode = isExecutable ? 0o100755 : 0o100644;
    entries.push({
      name: `${prefix}/${normalized}`,
      data,
      mode,
      mtime: stat.mtime,
    });
  }

  entries.push({
    name: `${prefix}/${platform === 'windows' ? 'KURULUM-WINDOWS.txt' : 'KURULUM-MACOS.txt'}`,
    data: Buffer.from(platform === 'windows' ? WINDOWS_README : MAC_README, 'utf8'),
    mode: 0o100644,
    mtime: new Date(),
  });

  return entries;
}

function buildDownloads({ rootDir = ROOT, outputDir = OUTPUT_DIR } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  fs.mkdirSync(outputDir, { recursive: true });

  const specs = [
    { key: 'windows', prefix: 'OmniBase-Windows', filename: 'OmniBase-Windows.zip', downloadPath: '/indir/windows' },
    { key: 'mac', prefix: 'OmniBase-macOS', filename: 'OmniBase-macOS.zip', downloadPath: '/indir/mac' },
  ];

  const manifest = {
    version: pkg.version || '1.0.0',
    builtAt: new Date().toISOString(),
    platforms: {},
  };

  for (const spec of specs) {
    const entries = collectEntries(rootDir, spec.prefix, spec.key);
    const zipBuf = createZipBuffer(entries);
    const outPath = path.join(outputDir, spec.filename);
    fs.writeFileSync(outPath, zipBuf);
    const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

    manifest.platforms[spec.key] = {
      filename: spec.filename,
      bytes: zipBuf.length,
      fileCount: entries.length,
      sha256,
      downloadPath: spec.downloadPath,
    };
  }

  fs.writeFileSync(path.join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

module.exports = {
  crc32,
  createZipBuffer,
  buildDownloads,
};

if (require.main === module) {
  const manifest = buildDownloads();
  for (const [key, info] of Object.entries(manifest.platforms)) {
    const kb = Math.round(info.bytes / 1024);
    process.stdout.write(`[${key}] ${info.filename} -> ${kb} KB (${info.fileCount} dosya, sha256:${info.sha256.slice(0, 12)})\n`);
  }
}
