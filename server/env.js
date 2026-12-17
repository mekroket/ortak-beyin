'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Loads key=value pairs from a .env file into process.env without overwriting existing vars.
 * Zero external dependencies.
 * @param {string} [rootDir]
 * @returns {{ loaded: boolean, filePath: string, count: number }}
 */
function loadEnvFile(rootDir = path.resolve(__dirname, '..')) {
  const filePath = path.join(rootDir, '.env');
  if (!fs.existsSync(filePath)) {
    return { loaded: false, filePath, count: 0 };
  }
  let count = 0;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
      count += 1;
    }
  }
  return { loaded: true, filePath, count };
}

module.exports = { loadEnvFile };
