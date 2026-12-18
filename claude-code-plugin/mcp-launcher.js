#!/usr/bin/env node
'use strict';

/**
 * Cross-platform OmniBase MCP Launcher for Claude Code Marketplace installs.
 * Resolves the local server/mcp-server.js on macOS, Windows, or Linux without
 * hardcoded user paths, and falls back to bridging stdio to the running local
 * OmniBase HTTP MCP endpoint (http://127.0.0.1:3847/mcp).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const readline = require('node:readline');

const PORT = Number(process.env.OMNIBASE_PORT || process.env.ORTAK_BEYIN_PORT || 3847);

function findLocalMcpServer() {
  const home = os.homedir();
  const candidates = [
    process.env.OMNIBASE_ROOT,
    process.env.ORTAK_BEYIN_ROOT,
    path.resolve(__dirname, '..'),
    path.join(home, 'OmniBase'),
    path.join(home, 'Desktop', 'OmniBase'),
    path.join(home, 'Desktop', 'OmniBase-macOS'),
    path.join(home, 'Desktop', 'OmniBase-Windows'),
    path.join(home, 'Desktop', 'ortak-beyin'),
    path.join(home, 'Desktop', 'repositories', 'ortak-beyin'),
    path.join(home, 'Applications', 'OmniBase'),
    path.join(home, 'Downloads', 'OmniBase-macOS'),
    path.join(home, 'Downloads', 'OmniBase-Windows'),
  ].filter(Boolean);

  for (const dir of candidates) {
    const script = path.join(dir, 'server', 'mcp-server.js');
    if (fs.existsSync(script)) {
      return { rootDir: dir, script };
    }
  }
  return null;
}

function forwardToLocalHttpMcp(line) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(line, 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: '/mcp',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
      },
      timeout: 15000,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('OmniBase MCP HTTP timeout'));
    });
    req.write(body);
    req.end();
  });
}

function runHttpBridge() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsedId = null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && parsed.id !== undefined) parsedId = parsed.id;
    } catch {
      // ignore parse error, let server respond
    }
    try {
      const res = await forwardToLocalHttpMcp(trimmed);
      if (res.body && res.body.trim()) {
        process.stdout.write(res.body.trim() + '\n');
      }
    } catch (err) {
      if (parsedId !== null) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: parsedId,
          error: {
            code: -32000,
            message: `OmniBase sunucusuna erisilemedi (http://127.0.0.1:${PORT}/mcp): ${err.message}`,
          },
        }) + '\n');
      }
    }
  });
}

function main() {
  const local = findLocalMcpServer();
  if (local) {
    if (!process.env.OMNIBASE_ROOT) {
      process.env.OMNIBASE_ROOT = local.rootDir;
    }
    require(local.script);
    return;
  }
  runHttpBridge();
}

module.exports = { findLocalMcpServer };

if (require.main === module) {
  main();
}
