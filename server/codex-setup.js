'use strict';

/**
 * Connects OpenAI Codex (desktop app, CLI and IDE extension) to OmniBase for one code project.
 * Only the project's own .codex/ folder is written; ~/.codex/config.toml belongs to Codex and
 * is never touched. Codex reads .codex/ once the user has marked the project as trusted, and
 * runs the hooks once the user has approved them.
 */

const fs = require('node:fs');
const path = require('node:path');

const SERVER_NAME = 'omnibase';
const HOOK_SCRIPT = 'omnibase-hook.js';

/** TOML basic strings use the same escapes as JSON; only DEL needs extra care. */
function tomlString(value) {
  return JSON.stringify(String(value)).replace(/\u007f/g, '\\u007F');
}

/** Finds `[table]` headers, ignoring lines that only look like one inside a multi-line string. */
function splitTables(text) {
  const tables = [{ name: null, header: '', body: [] }];
  let openQuote = '';
  for (const line of text.split('\n')) {
    const header = openQuote ? null : line.match(/^\s*(\[\[?)\s*(.+?)\s*\]\]?\s*(?:#.*)?$/);
    if (header) {
      const parts = header[2].match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^.\s]+/g) || [];
      const name = header[1] === '[' ? parts.map((p) => p.replace(/^(["'])(.*)\1$/, '$2')).join('.') : '';
      tables.push({ name, header: line, body: [] });
      continue;
    }
    tables[tables.length - 1].body.push(line);
    for (const quote of line.match(/"""|'''/g) || []) {
      if (!openQuote) openQuote = quote;
      else if (openQuote === quote) openQuote = '';
    }
  }
  return tables;
}

/** Splits a table body into the settings we manage (dropped) and everything the user added (kept). */
function keepOtherKeys(body, managedKeys) {
  const kept = [];
  let dropping = false;
  let depth = 0;
  for (const line of body) {
    if (depth <= 0) {
      const key = line.match(/^\s*("[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\s*(?:\.[^=]*)?=/);
      dropping = Boolean(key) && managedKeys.includes(key[1].replace(/^["']|["']$/g, ''));
      depth = 0;
    }
    // A list may go on over several lines, with comments in between
    const bare = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '').replace(/#.*/, '');
    depth += (bare.match(/[[{]/g) || []).length - (bare.match(/[\]}]/g) || []).length;
    if (!dropping) kept.push(line);
  }
  return kept;
}

function mcpTableLines(entry) {
  return [
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(', ')}]`,
    'startup_timeout_sec = 20',
  ];
}

function envTableLines(entry) {
  return Object.entries(entry.env || {}).map(([key, value]) => `${key} = ${tomlString(value)}`);
}

/**
 * The config.toml text that starts the OmniBase MCP server.
 * @param {{ command: string, args: string[], env?: Record<string, string> }} entry
 */
function buildCodexMcpToml(entry) {
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    ...mcpTableLines(entry),
    '',
    `[mcp_servers.${SERVER_NAME}.env]`,
    ...envTableLines(entry),
    '',
  ].join('\n');
}

/**
 * Adds or refreshes the OmniBase server in a config.toml text. Other tables, comments and the
 * user's own settings for this server (such as tool approvals) stay as they are.
 * @returns {string|null} null when the file declares its servers in a form that cannot be
 *   extended with a table, so writing one would make the file invalid
 */
function mergeCodexMcpToml(text, entry) {
  const source = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const tables = splitTables(source);
  const main = `mcp_servers.${SERVER_NAME}`;
  const inline = (table, key) => table && table.body.some((l) => new RegExp(`^\\s*["']?${key}["']?\\s*[.=]`).test(l));
  if (inline(tables[0], 'mcp_servers') || inline(tables.find((t) => t.name === 'mcp_servers'), SERVER_NAME)) return null;

  const wanted = [
    { name: main, lines: mcpTableLines(entry), keys: ['command', 'args', 'env', 'url', 'startup_timeout_sec'] },
    { name: `${main}.env`, lines: envTableLines(entry), keys: Object.keys(entry.env || {}) },
  ];
  const missing = [];
  for (const { name, lines, keys } of wanted) {
    const table = tables.find((t) => t.name === name);
    if (table) table.body = [...lines, ...keepOtherKeys(table.body, keys)];
    else missing.push([`[${name}]`, ...lines, ''].join('\n'));
  }

  const kept = tables
    .flatMap((t) => (t.name === null ? t.body : [t.header, ...t.body]))
    .join('\n')
    .trimEnd();
  return [kept, missing.join('\n').trimEnd()].filter(Boolean).join('\n\n') + '\n';
}

/** Adds or refreshes the OmniBase hooks in a parsed hooks.json; other hooks are kept. */
function mergeCodexHooks(config, commandFor) {
  if (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) config.hooks = {};
  const wanted = [
    ['SessionStart', 'startup|resume|clear|compact|fork', 'session-start', 10],
    ['UserPromptSubmit', null, 'user-prompt', 8],
    ['PreCompact', 'manual|auto', 'pre-compact', 10],
    ['PostToolUse', 'apply_patch|Edit|Write', 'post-edit', 10],
  ];
  const isOurs = (hook) => String((hook && hook.command) || '').includes(HOOK_SCRIPT);
  for (const [event, matcher, mode, timeout] of wanted) {
    const groups = Array.isArray(config.hooks[event]) ? config.hooks[event] : [];
    const next = {
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: 'command', command: commandFor(mode), timeout }],
    };
    let placed = false;
    const merged = [];
    for (const group of groups) {
      const hooks = group && Array.isArray(group.hooks) ? group.hooks : [];
      if (!hooks.some(isOurs)) {
        merged.push(group);
        continue;
      }
      const others = hooks.filter((hook) => !isOurs(hook));
      if (others.length > 0) merged.push({ ...group, hooks: others });
      if (!placed) merged.push(next);
      placed = true;
    }
    if (!placed) merged.push(next);
    config.hooks[event] = merged;
  }
  return config;
}

/**
 * One command line from a program and its arguments. Codex runs hooks with PowerShell on
 * Windows, where a quoted program needs "&" in front, and with sh elsewhere. Single quotes
 * keep both from expanding $ and backticks in folder names.
 */
function shellCommand(parts, platform = process.platform) {
  if (platform === 'win32') return `& ${parts.map((p) => `'${String(p).replace(/'/g, "''")}'`).join(' ')}`;
  return parts.map((p) => `'${String(p).replace(/'/g, "'\\''")}'`).join(' ');
}

/**
 * Writes <project>/.codex/config.toml and <project>/.codex/hooks.json.
 * @returns {{ written: string[], configPath: string, hooksPath: string, configSkipped: boolean }}
 */
function installCodexProject({ projectRoot, mcpEntry, nodeBin, hookScript, dataRoot = '', readJsonConfig }) {
  const dir = path.join(projectRoot, '.codex');
  fs.mkdirSync(dir, { recursive: true });
  const configPath = path.join(dir, 'config.toml');
  const hooksPath = path.join(dir, 'hooks.json');
  const written = [];

  // Decisions and questions coming through this server are labelled as Codex
  const entry = { ...mcpEntry, env: { ...mcpEntry.env, OMNIBASE_SOURCE_TOOL: 'codex' } };
  const previous = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const config = mergeCodexMcpToml(previous, entry);
  if (config !== null) {
    fs.writeFileSync(configPath, config, 'utf8');
    written.push(configPath);
  }

  const dataArg = dataRoot ? [`--data-home=${dataRoot}`] : [];
  const hooks = mergeCodexHooks(
    fs.existsSync(hooksPath) ? readJsonConfig(hooksPath) : {},
    (mode) => shellCommand([nodeBin, '--no-warnings', hookScript, mode, 'codex', ...dataArg])
  );
  fs.writeFileSync(hooksPath, JSON.stringify(hooks, null, 2) + '\n', 'utf8');
  written.push(hooksPath);

  return { written, configPath, hooksPath, configSkipped: config === null };
}

module.exports = { buildCodexMcpToml, mergeCodexMcpToml, mergeCodexHooks, shellCommand, installCodexProject };
