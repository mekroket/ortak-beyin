#!/usr/bin/env node
'use strict';

/**
 * OmniBase Claude Code & Codex Hook Runner (Zero-Dependency, Fail-Open)
 * Codex uses the same hook input and output, and is told apart by the second argument:
 *   omnibase-hook.js <mode> codex [--data-home=<folder>]
 * - session-start: Injects ONLY a tight token-budgeted Project Capsule (~350-550 tokens)
 *   for the current working directory when registered in OmniBase.
 * - pre-compact: Auto-saves a compaction checkpoint (branch + changed files) before
 *   Claude Code compacts its context window so progress and decisions are never lost.
 */

const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PORT = Number(process.env.OMNIBASE_PORT || process.env.ORTAK_BEYIN_PORT || 3847);
const MODE = process.argv[2] || 'session-start';
const SOURCE_TOOL = process.argv[3] === 'codex' ? 'codex' : 'claude-code';
// Where the installed app keeps its notes; needed when the hook opens them without the app
const DATA_HOME_ARG = process.argv.find((arg) => arg.startsWith('--data-home='));
if (DATA_HOME_ARG && !process.env.OMNIBASE_DATA_HOME) {
  process.env.OMNIBASE_DATA_HOME = DATA_HOME_ARG.slice('--data-home='.length);
}

function readStdinJson() {
  return new Promise((resolve) => {
    let raw = '';
    const timer = setTimeout(() => resolve({}), 600);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve({});
    });
  });
}

function httpJson(method, reqPath, payload = null) {
  return new Promise((resolve, reject) => {
    const body = payload ? JSON.stringify(payload) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: reqPath,
      method,
      headers: body
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        : undefined,
      timeout: 1600,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(data || '{}') });
        } catch {
          resolve({ status: res.statusCode, data: {} });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    if (body) req.write(body);
    req.end();
  });
}

function getGitSnapshot(cwd) {
  const out = { branch: '', changedFiles: [] };
  try {
    out.branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      timeout: 600,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // not a git repo or git unavailable
  }
  try {
    const st = execFileSync('git', ['status', '--short'], {
      cwd,
      encoding: 'utf8',
      timeout: 600,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    out.changedFiles = st
      .split(/\r?\n/)
      .map((l) => l.slice(3).trim())
      .filter(Boolean)
      .slice(0, 10);
  } catch {
    // ignore
  }
  return out;
}

function loadLocalEngineFallback() {
  const home = os.homedir();
  const candidates = [
    process.env.OMNIBASE_ROOT,
    process.env.ORTAK_BEYIN_ROOT,
    path.resolve(__dirname, '..', '..'),
    path.join(home, 'OmniBase'),
    path.join(home, 'Desktop', 'OmniBase'),
    path.join(home, 'Desktop', 'ortak-beyin'),
    path.join(home, 'Applications', 'OmniBase'),
  ].filter(Boolean);
  const rootDir = candidates.find((dir) => fs.existsSync(path.join(dir, 'server', 'brain.js')));
  if (!rootDir) throw new Error('OmniBase rootDir not found');
  const { BrainEngine } = require(path.join(rootDir, 'server', 'brain.js'));
  const brain = new BrainEngine({ rootDir });
  brain.init();
  return brain;
}

async function runSessionStart(hookInput) {
  const cwd = hookInput.cwd || process.cwd();
  const isCompactResume = hookInput.source === 'compact';
  const maxTokens = isCompactResume ? 480 : 560;
  const briefMode = isCompactResume ? 'compact' : 'session';

  let brief = null;
  try {
    const qs = `/api/code-projects/resolve-brief?cwd=${encodeURIComponent(cwd)}&maxTokens=${maxTokens}&mode=${briefMode}`;
    const res = await httpJson('GET', qs);
    if (res.status === 200 && res.data && res.data.matched) {
      brief = res.data;
    }
  } catch {
    try {
      const brain = loadLocalEngineFallback();
      brief = brain.buildCodeProjectBrief(cwd, { maxTokens, mode: briefMode });
      brain.stop();
    } catch {
      return;
    }
  }

  if (!brief || !brief.text) return;

  const header = isCompactResume
    ? '[OmniBase — Bağlam Daralması Sonrası Kompakt Hafıza]'
    : '[OmniBase — Token-Bütçeli Kod Projesi Hafızası]';
  const footer = `[Tasarruf: ~${brief.approxTokens} token / Ham depo ~${brief.rawRepoTokens} token (%${brief.savedPct})]`;

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `${header}\n${brief.text}\n${footer}`,
    },
  }));
}

async function runPreCompact(hookInput) {
  const cwd = hookInput.cwd || process.cwd();
  const git = getGitSnapshot(cwd);
  const trigger = hookInput.trigger || 'auto';
  const summaryParts = [`Bağlam daralması öncesi otomatik kayıt (${trigger})`];
  if (git.branch) summaryParts.push(`dal: ${git.branch}`);
  if (git.changedFiles.length) summaryParts.push(`${git.changedFiles.length} değişen dosya`);
  const summary = summaryParts.join(' · ');

  const payload = {
    cwd,
    triggerKind: 'pre-compact',
    sourceTool: SOURCE_TOOL,
    summary,
    changedFiles: git.changedFiles,
  };

  try {
    await httpJson('POST', '/api/code-projects/hook-checkpoint', payload);
  } catch {
    try {
      const brain = loadLocalEngineFallback();
      const proj = brain.resolveCodeProject(cwd);
      if (proj) {
        brain.addCodeCheckpoint(proj.slug, payload);
      }
      brain.stop();
    } catch {
      // fail-open silently
    }
  }
}

async function runUserPrompt(hookInput) {
  const prompt = String(hookInput.prompt || hookInput.user_prompt || '').trim();
  if (prompt.length < 6) return;

  let matchData = null;
  try {
    const res = await httpJson('POST', '/api/memory/match-prompt', {
      prompt,
      maxChars: 1400,
    });
    if (res.status === 200 && res.data && res.data.matched && res.data.appendixText) {
      matchData = res.data;
    }
  } catch {
    try {
      const brain = loadLocalEngineFallback();
      const res = brain.matchPromptMemory({ prompt, maxChars: 1400 });
      brain.stop();
      if (res && res.matched && res.appendixText) {
        matchData = res;
      }
    } catch {
      return;
    }
  }

  if (!matchData || !matchData.appendixText) return;

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: matchData.appendixText,
    },
  }));
}

async function runPostEdit(hookInput) {
  const cwd = hookInput.cwd || process.cwd();
  const toolInput = hookInput.tool_input || {};
  const filePath = toolInput.file_path || toolInput.path || '';
  try {
    await httpJson('POST', '/api/code-projects/hook-reindex', {
      cwd,
      filePath,
      sourceTool: SOURCE_TOOL,
    });
  } catch {
    try {
      const brain = loadLocalEngineFallback();
      const proj = brain.resolveCodeProject(cwd);
      if (proj) brain.indexCodeProject(proj.slug, { emitOnlyIfChanged: true });
      brain.stop();
    } catch {
      // fail-open silently
    }
  }
}

async function main() {
  try {
    const hookInput = await readStdinJson();
    if (MODE === 'pre-compact') {
      await runPreCompact(hookInput);
    } else if (MODE === 'user-prompt') {
      await runUserPrompt(hookInput);
    } else if (MODE === 'post-edit') {
      await runPostEdit(hookInput);
    } else {
      await runSessionStart(hookInput);
    }
  } catch {
    // Always fail-open so the coding tool is never blocked
  }
}

main();
