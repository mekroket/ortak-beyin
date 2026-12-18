'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

/**
 * Updates local plugin MCP config files so they point to the current machine's
 * OmniBase installation path on macOS, Windows, or Linux.
 * @param {{ rootDir?: string, onlyIfPlaceholder?: boolean }} [options]
 * @returns {{ updated: string[], mcpScriptPath: string }}
 */
function syncLocalPluginConfigs({ rootDir = ROOT, onlyIfPlaceholder = false } = {}) {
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
      cfg.mcpServers.omnibase = {
        command: 'node',
        args: ['--no-warnings', mcpScriptPath],
        env: {
          OMNIBASE_ROOT: resolvedRoot,
          OMNIBASE_PORT: String(process.env.OMNIBASE_PORT || process.env.PORT || 3847),
        },
      };
      fs.writeFileSync(agyConfigPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      updated.push(agyConfigPath);
    }
  }

  return { updated, mcpScriptPath };
}

module.exports = { syncLocalPluginConfigs };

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
