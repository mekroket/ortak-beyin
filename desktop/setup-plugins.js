'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function buildOmnibaseMcpServerEntry({ rootDir = ROOT, port = process.env.OMNIBASE_PORT || process.env.PORT || 3847, nodePath = process.execPath } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const mcpScriptPath = path.join(resolvedRoot, 'server', 'mcp-server.js');
  return {
    command: nodePath || 'node',
    args: ['--no-warnings', mcpScriptPath],
    env: {
      OMNIBASE_ROOT: resolvedRoot,
      OMNIBASE_PORT: String(port || 3847),
      // The installed app keeps notes outside the app folder; MCP servers must use the same place.
      ...(process.env.OMNIBASE_DATA_HOME ? { OMNIBASE_DATA_HOME: path.resolve(process.env.OMNIBASE_DATA_HOME) } : {}),
    },
  };
}

/**
 * Reads a JSON settings file that is about to be rewritten. If it cannot be parsed (a typo, or
 * comments in it), the original is kept next to it as a .bak file so nothing the user wrote is lost.
 * @param {string} filePath
 * @returns {Record<string, any>}
 */
function readJsonConfig(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // fall through to the backup
  }
  fs.copyFileSync(filePath, `${filePath}.${Date.now()}.bak`);
  return {};
}

/**
 * Non-destructively registers/updates the `omnibase` MCP server in Antigravity's
 * global config (~/.gemini/config/mcp_config.json) while preserving all existing servers.
 * @param {{ rootDir?: string, port?: number|string, configPath?: string, nodePath?: string }} [options]
 * @returns {{ configPath: string, updated: boolean, entry: object }}
 */
function registerAntigravityGlobalMcp({ rootDir = ROOT, port = process.env.OMNIBASE_PORT || process.env.PORT || 3847, configPath, nodePath = process.execPath } = {}) {
  const targetPath = configPath
    ? path.resolve(configPath)
    : path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  const cfg = fs.existsSync(targetPath) ? readJsonConfig(targetPath) : {};
  if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object') {
    cfg.mcpServers = {};
  }

  const entry = buildOmnibaseMcpServerEntry({ rootDir, port, nodePath });
  cfg.mcpServers.omnibase = entry;
  fs.writeFileSync(targetPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return { configPath: targetPath, updated: true, entry };
}

/**
 * Updates local plugin MCP config files so they point to the current machine's
 * OmniBase installation path on macOS, Windows, or Linux.
 * @param {{ rootDir?: string, onlyIfPlaceholder?: boolean, syncGlobalAntigravity?: boolean, globalConfigPath?: string }} [options]
 * @returns {{ updated: string[], mcpScriptPath: string }}
 */
function syncLocalPluginConfigs({ rootDir = ROOT, onlyIfPlaceholder = false, syncGlobalAntigravity = false, globalConfigPath } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const mcpScriptPath = path.join(resolvedRoot, 'server', 'mcp-server.js');
  const updated = [];

  // 1. Antigravity plugin mcp_config.json
  const agyConfigPath = path.join(resolvedRoot, 'antigravity-plugin', 'omnibase', 'mcp_config.json');
  if (fs.existsSync(agyConfigPath)) {
    let raw = '';
    try {
      raw = fs.readFileSync(agyConfigPath, 'utf8');
    } catch {
      raw = '';
    }
    const hasPlaceholder = raw.includes('{{OMNIBASE_MCP_SCRIPT}}') || raw.includes('C:/Users/oguz9');
    if (!onlyIfPlaceholder || hasPlaceholder) {
      let cfg = { mcpServers: {} };
      try {
        cfg = JSON.parse(raw);
      } catch {
        cfg = { mcpServers: {} };
      }
      if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object') {
        cfg.mcpServers = {};
      }
      cfg.mcpServers.omnibase = buildOmnibaseMcpServerEntry({ rootDir: resolvedRoot });
      fs.writeFileSync(agyConfigPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      updated.push(agyConfigPath);
    }
  }

  // 2. Optional global Antigravity ~/.gemini/config/mcp_config.json
  if (syncGlobalAntigravity) {
    const res = registerAntigravityGlobalMcp({ rootDir: resolvedRoot, configPath: globalConfigPath });
    if (res.updated) updated.push(res.configPath);
  }

  return { updated, mcpScriptPath };
}

module.exports = {
  buildOmnibaseMcpServerEntry,
  readJsonConfig,
  registerAntigravityGlobalMcp,
  syncLocalPluginConfigs,
};

if (require.main === module) {
  const onlyIfPlaceholder = process.argv.includes('--if-placeholder');
  const silent = process.argv.includes('--silent');
  const result = syncLocalPluginConfigs({ onlyIfPlaceholder });
  if (!silent) {
    if (result.updated.length) {
      process.stdout.write(`Eklenti MCP yollari guncellendi:\n- ${result.updated.join('\n- ')}\n`);
    } else {
      process.stdout.write(`Eklenti MCP yollari zaten hazir (${result.mcpScriptPath}).\n`);
    }
  }
}
