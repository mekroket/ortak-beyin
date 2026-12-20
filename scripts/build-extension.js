'use strict';

// Packs extension/ into the zip the Chrome Web Store expects (manifest.json at
// the archive root). Output: dist/OmniBase-Extension-<version>.zip
// Usage: npm run build:extension

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createZipBuffer } = require('./build-downloads');

const ROOT = path.resolve(__dirname, '..');
// Files that belong in the store package; anything else in extension/ (notes,
// listing drafts) stays out.
const INCLUDE = /\.(js|json|html|css|png)$/i;

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(abs, base));
    else if (INCLUDE.test(entry.name)) out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out.sort();
}

function buildExtension({ rootDir = ROOT, outputDir = path.join(rootDir, 'dist') } = {}) {
  const extDir = path.join(rootDir, 'extension');
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  const files = listFiles(extDir);
  const entries = files.map((name) => ({ name, data: fs.readFileSync(path.join(extDir, name)) }));
  const zip = createZipBuffer(entries);

  fs.mkdirSync(outputDir, { recursive: true });
  const filename = `OmniBase-Extension-${manifest.version}.zip`;
  const outPath = path.join(outputDir, filename);
  fs.writeFileSync(outPath, zip);
  return {
    path: outPath,
    filename,
    version: manifest.version,
    files,
    bytes: zip.length,
    sha256: crypto.createHash('sha256').update(zip).digest('hex'),
  };
}

module.exports = { buildExtension };

if (require.main === module) {
  const info = buildExtension();
  process.stdout.write(`${info.filename} -> ${Math.round(info.bytes / 1024)} KB, ${info.files.length} files\n`);
  process.stdout.write(`${info.files.join('\n')}\n`);
}
