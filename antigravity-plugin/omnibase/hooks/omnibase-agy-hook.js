#!/usr/bin/env node
'use strict';

/**
 * OmniBase Antigravity Hook Runner (Zero-Dependency, Fail-Open)
 * Implements official Antigravity .agents/hooks.json stdin/stdout contract:
 *  - session-start: Injects live token-budgeted Project Capsule via injectSteps
 *  - pre-invocation: Refreshes stale code index and injects query-focused code
 *    pointers + matched cross-AI memory into the prompt turn (deduplicated per turn)
 *  - post-edit: Triggers immediate delta re-index after file edits / commands
 */

const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.OMNIBASE_PORT || process.env.ORTAK_BEYIN_PORT || 3847);
const MODE = process.argv[2] || 'session-start';

function readStdinJson() {
  return new Promise((resolve) => {
    let raw = '';
    const timer = setTimeout(() => resolve({}), 800);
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

function httpJson(method, reqPath, payload = null, timeoutMs = 2400) {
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
      timeout: timeoutMs,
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

function loadLocalEngineFallback() {
  const home = os.homedir();
  const candidates = [
    process.env.OMNIBASE_ROOT,
    process.env.ORTAK_BEYIN_ROOT,
    path.resolve(__dirname, '..', '..', '..'),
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

function resolveCandidateCwds(hookInput) {
  const list = [];
  const push = (p) => {
    if (typeof p === 'string' && p.trim()) {
      const cleaned = p.trim();
      if (!list.includes(cleaned)) list.push(cleaned);
    }
  };
  push(hookInput.cwd);
  if (Array.isArray(hookInput.workspacePaths)) {
    for (const wp of hookInput.workspacePaths) push(wp);
  }
  const toolArgs = (hookInput.toolCall && hookInput.toolCall.arguments) || hookInput.tool_input || {};
  const filePath = toolArgs.Path || toolArgs.path || toolArgs.TargetFile || toolArgs.targetFile || toolArgs.file_path || '';
  if (typeof filePath === 'string' && filePath.trim()) {
    push(path.dirname(filePath.trim()));
  }
  push(process.cwd());
  return list;
}

function writeAgySystemMessage(message) {
  const text = String(message || '').trim();
  if (!text) {
    process.stdout.write('{}\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  }) + '\n');
}

function shouldSkipDuplicatePrompt(hookInput, prompt) {
  try {
    const convId = String(hookInput.conversationId || hookInput.sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    const hash = crypto.createHash('sha1').update(`${convId}:${prompt}`).digest('hex').slice(0, 16);
    const stampPath = path.join(os.tmpdir(), `omnibase-agy-preinv-${convId}.json`);
    const now = Date.now();
    if (fs.existsSync(stampPath)) {
      const prev = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      if (prev && prev.hash === hash && (now - Number(prev.ts || 0)) < 20000) {
        return true;
      }
    }
    fs.writeFileSync(stampPath, JSON.stringify({ hash, ts: now }), 'utf8');
  } catch {
    // ignore dedup cache errors
  }
  return false;
}

async function fetchBriefForCandidates(candidates, { query = '', maxTokens = 620, mode = 'session', refresh = true } = {}) {
  for (const cwd of candidates) {
    try {
      const qs = `/api/code-projects/resolve-brief?cwd=${encodeURIComponent(cwd)}&maxTokens=${maxTokens}&mode=${encodeURIComponent(mode)}&query=${encodeURIComponent(query)}&refresh=${refresh ? '1' : '0'}`;
      const res = await httpJson('GET', qs);
      if (res.status === 200 && res.data && res.data.matched) {
        return res.data;
      }
    } catch {
      // HTTP server unavailable -> fallback directly to SQLite BrainEngine
      try {
        const brain = loadLocalEngineFallback();
        const brief = brain.buildCodeProjectBrief(cwd, { maxTokens, query, mode, refresh, autoRefresh: true });
        brain.stop();
        if (brief && brief.text) return brief;
      } catch {
        // continue trying other candidates
      }
    }
  }
  return null;
}

async function fetchMatchedMemory(prompt) {
  try {
    const res = await httpJson('POST', '/api/memory/match-prompt', {
      prompt,
      maxChars: 1400,
    }, 1800);
    if (res.status === 200 && res.data && res.data.matched && res.data.appendixText) {
      return res.data.appendixText;
    }
  } catch {
    try {
      const brain = loadLocalEngineFallback();
      const res = brain.matchPromptMemory({ prompt, maxChars: 1400 });
      brain.stop();
      if (res && res.matched && res.appendixText) return res.appendixText;
    } catch {
      // ignore
    }
  }
  return '';
}

async function runSessionStart(hookInput) {
  const candidates = resolveCandidateCwds(hookInput);
  const brief = await fetchBriefForCandidates(candidates, { maxTokens: 640, mode: 'session', refresh: true });
  if (!brief || !brief.text) {
    process.stdout.write('{}\n');
    return;
  }

  const lines = [
    '[OmniBase — Canlı Kod Projesi Hafızası (Otomatik Yüklendi)]',
    brief.text,
    `[Güncel İndeks: ${brief.project ? `${brief.project.fileCount} dosya, ${brief.project.symbolCount} sembol` : 'aktif'} | Kapsül: ~${brief.approxTokens} token | Tasarruf: %${brief.savedPct}]`,
    'Kullanım: Dosyaların tamamını okumak yerine omnibase MCP araçlarını (`code_search_symbols`, `code_read_slice`, `code_ask_memory`, `code_log_decision`, `code_save_checkpoint`) kullan.',
  ];
  writeAgySystemMessage(lines.join('\n'));
}

async function runPreInvocation(hookInput) {
  const prompt = String(hookInput.lastUserInput || hookInput.prompt || hookInput.user_prompt || '').trim();
  if (prompt.length < 6) {
    process.stdout.write('{}\n');
    return;
  }
  if (shouldSkipDuplicatePrompt(hookInput, prompt)) {
    process.stdout.write('{}\n');
    return;
  }

  const candidates = resolveCandidateCwds(hookInput);
  const [brief, memoryText] = await Promise.all([
    fetchBriefForCandidates(candidates, { query: prompt, maxTokens: 560, mode: 'query', refresh: true }),
    fetchMatchedMemory(prompt),
  ]);

  const sections = [];
  if (brief && brief.text) {
    sections.push(`[OmniBase — Sorguya Göre Güncel Kod Haritası (${brief.project ? brief.project.name : 'Proje'})]\n${brief.text}`);
  }
  if (memoryText) {
    sections.push(memoryText);
  }

  if (sections.length === 0) {
    process.stdout.write('{}\n');
    return;
  }

  writeAgySystemMessage(sections.join('\n\n'));
}

async function runPostEdit(hookInput) {
  const candidates = resolveCandidateCwds(hookInput);
  const toolArgs = (hookInput.toolCall && hookInput.toolCall.arguments) || hookInput.tool_input || {};
  const filePath = toolArgs.Path || toolArgs.path || toolArgs.TargetFile || toolArgs.targetFile || toolArgs.file_path || '';

  for (const cwd of candidates) {
    try {
      const res = await httpJson('POST', '/api/code-projects/hook-reindex', {
        cwd,
        filePath,
        sourceTool: 'antigravity',
      }, 2500);
      if (res.status === 200 && res.data && res.data.matched) {
        break;
      }
    } catch {
      try {
        const brain = loadLocalEngineFallback();
        const proj = brain.resolveCodeProject(cwd);
        if (proj) {
          brain.indexCodeProject(proj.slug, { emitOnlyIfChanged: true });
          brain.stop();
          break;
        }
        brain.stop();
      } catch {
        // ignore
      }
    }
  }
  process.stdout.write('{}\n');
}

async function main() {
  try {
    const hookInput = await readStdinJson();
    if (MODE === 'pre-invocation') {
      await runPreInvocation(hookInput);
    } else if (MODE === 'post-edit') {
      await runPostEdit(hookInput);
    } else {
      await runSessionStart(hookInput);
    }
  } catch {
    process.stdout.write('{}\n');
  }
}

main();
