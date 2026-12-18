'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * Parses a Node.js version string like "22.15.0" or "v24.1.0".
 * @param {string} [versionStr]
 * @returns {{ major: number, minor: number, patch: number }}
 */
function parseNodeVersion(versionStr = process.versions.node) {
  const parts = String(versionStr || '0.0.0').replace(/^v/i, '').split('.');
  return {
    major: Number(parts[0]) || 0,
    minor: Number(parts[1]) || 0,
    patch: Number(parts[2]) || 0,
  };
}

/**
 * Checks if the Node.js version meets OmniBase's minimum requirement (>= 22.13.0 for node:sqlite).
 * @param {string} [versionStr]
 * @returns {boolean}
 */
function isSupportedNodeVersion(versionStr = process.versions.node) {
  const v = parseNodeVersion(versionStr);
  return v.major > 22 || (v.major === 22 && v.minor >= 13);
}

/**
 * Checks if Node.js supports the --use-system-ca flag (added in Node 22.15.0 / 23.9.0 / 24+).
 * @param {string} [versionStr]
 * @returns {boolean}
 */
function supportsUseSystemCa(versionStr = process.versions.node) {
  const v = parseNodeVersion(versionStr);
  if (v.major >= 24) return true;
  if (v.major === 23 && v.minor >= 9) return true;
  if (v.major === 22 && v.minor >= 15) return true;
  return false;
}

/**
 * Builds safe Node.js CLI arguments for starting server/index.js on any OS & Node 22.13+ version.
 * @param {string} serverScript
 * @param {string} [versionStr]
 * @returns {string[]}
 */
function getServerNodeArgs(serverScript, versionStr = process.versions.node) {
  const args = [];
  if (supportsUseSystemCa(versionStr)) {
    args.push('--use-system-ca');
  }
  args.push('--no-warnings', serverScript);
  return args;
}

function main() {
  if (!isSupportedNodeVersion()) {
    process.stderr.write(
      `OmniBase icin Node.js 22.13.0 veya uzeri gereklidir (mevcut surum: v${process.versions.node}).\n` +
      'Indirmek icin: https://nodejs.org/\n'
    );
    process.exit(1);
  }

  const serverScript = path.resolve(__dirname, '..', 'server', 'index.js');

  if (
    supportsUseSystemCa() &&
    !process.execArgv.includes('--use-system-ca') &&
    process.env.OMNIBASE_NO_REEXEC !== '1'
  ) {
    const child = spawn(process.execPath, getServerNodeArgs(serverScript), {
      cwd: path.resolve(__dirname, '..'),
      stdio: 'inherit',
      env: { ...process.env, OMNIBASE_NO_REEXEC: '1' },
    });

    const forwardSignal = (sig) => {
      if (!child.killed) {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };
    process.on('SIGINT', () => forwardSignal('SIGINT'));
    process.on('SIGTERM', () => forwardSignal('SIGTERM'));
    child.on('exit', (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
      } else {
        process.exit(code == null ? 0 : code);
      }
    });
    return;
  }

  const { startServer } = require(serverScript);
  startServer();
}

module.exports = {
  parseNodeVersion,
  isSupportedNodeVersion,
  supportsUseSystemCa,
  getServerNodeArgs,
};

if (require.main === module) {
  main();
}
