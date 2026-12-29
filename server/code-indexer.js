'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.agents',
  '.claude',
  '.obsidian',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'out',
  'coverage',
  'vendor',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'target',
  'bin',
  'obj',
  '.cache',
  '.turbo',
  '.parcel-cache',
  '.idea',
  '.vs',
  '.gradle',
  'Pods',
  'desktop-profile',
  'user-data',
  'browser-profile',
  'vault',
  'tmp',
  'temp',
  'logs',
  'Extensions',
  'Service Worker',
  'Cache',
  'Code Cache',
  'GPUCache',
  'IndexedDB',
  'Local Storage',
  'Session Storage',
  'blob_storage',
]);

const IGNORED_FILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock',
  'composer.lock',
  'Gemfile.lock',
  '.DS_Store',
  'Thumbs.db',
]);

// Files that usually hold passwords or keys: never indexed and never handed to an AI tool.
const SECRET_FILE_RE = /^(?:\.env(?:\..+)?|\.npmrc|\.netrc|\.pgpass|\.git-credentials|\.htpasswd|credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk))$/i;
const SECRET_TEMPLATE_RE = /\.(?:example|sample|template|dist)$/i;

function isSecretPath(relPath) {
  const parts = String(relPath || '').split('/');
  const base = parts[parts.length - 1];
  return parts.includes('.git') || (SECRET_FILE_RE.test(base) && !SECRET_TEMPLATE_RE.test(base));
}

const EXT_LANG = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.cs': 'csharp',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.c': 'c',
  '.h': 'c',
  '.hpp': 'cpp',
  '.rb': 'ruby',
  '.php': 'php',
  '.swift': 'swift',
  '.dart': 'dart',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.html': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.sql': 'sql',
  '.sh': 'shell',
  '.ps1': 'powershell',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.json': 'json',
  '.md': 'markdown',
};

const MAX_FILES = 600;
const MAX_FILE_BYTES = 256 * 1024;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function estimateTokens(charCount) {
  return Math.max(1, Math.ceil(Number(charCount || 0) / 3.8));
}

function parseRootGitignore(rootDir) {
  const ignorePath = path.join(rootDir, '.gitignore');
  const dirNames = new Set();
  const relPrefixes = [];
  if (!fs.existsSync(ignorePath)) return { dirNames, relPrefixes };
  try {
    const raw = fs.readFileSync(ignorePath, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      const clean = line.replace(/^\.?\//, '').replace(/\/+$/, '');
      if (!clean || clean.includes('*')) continue;
      if (!clean.includes('/')) {
        dirNames.add(clean);
      } else {
        relPrefixes.push(clean.toLowerCase());
      }
    }
  } catch {
    // ignore unreadable .gitignore
  }
  return { dirNames, relPrefixes };
}

/**
 * Detects tech stack markers from root directory config files.
 * @param {string} rootDir
 * @param {Map<string, number>} langCounts
 * @returns {string[]}
 */
function detectTechStack(rootDir, langCounts) {
  const stack = new Set();

  const pkgPath = path.join(rootDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    stack.add('Node.js');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (deps.typescript) stack.add('TypeScript');
      if (deps.next) stack.add('Next.js');
      else if (deps.react) stack.add('React');
      if (deps.vue) stack.add('Vue');
      if (deps.svelte) stack.add('Svelte');
      if (deps.express) stack.add('Express');
      if (deps.fastify) stack.add('Fastify');
      if (deps.prisma || deps['@prisma/client']) stack.add('Prisma');
      if (deps.tailwindcss) stack.add('Tailwind');
      if (deps.electron) stack.add('Electron');
      if (deps.vite) stack.add('Vite');
    } catch {
      // ignore invalid package.json
    }
  }
  if (fs.existsSync(path.join(rootDir, 'tsconfig.json'))) stack.add('TypeScript');
  if (fs.existsSync(path.join(rootDir, 'pyproject.toml')) || fs.existsSync(path.join(rootDir, 'requirements.txt'))) {
    stack.add('Python');
  }
  if (fs.existsSync(path.join(rootDir, 'go.mod'))) stack.add('Go');
  if (fs.existsSync(path.join(rootDir, 'Cargo.toml'))) stack.add('Rust');
  if (fs.existsSync(path.join(rootDir, 'pom.xml')) || fs.existsSync(path.join(rootDir, 'build.gradle'))) {
    stack.add('Java');
  }
  if (fs.existsSync(path.join(rootDir, 'Dockerfile'))) stack.add('Docker');

  // Fallback to dominant source languages
  if (stack.size === 0) {
    const sorted = Array.from(langCounts.entries())
      .filter(([l]) => !['json', 'markdown', 'yaml', 'toml'].includes(l))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
    for (const [lang] of sorted) stack.add(lang);
  }
  return Array.from(stack).slice(0, 8);
}

/**
 * Extracts compact symbol skeletons (name + line number) and imports from source text.
 * Designed for low-token retrieval: never returns full source bodies.
 * @param {string} relPath
 * @param {string} lang
 * @param {string} content
 */
function extractFileSkeleton(relPath, lang, content) {
  const lines = content.split(/\r?\n/);
  const symbols = [];
  const imports = [];
  const seenSymbols = new Set();
  const seenImports = new Set();

  const addSymbol = (name, kind, line) => {
    const clean = String(name || '').trim();
    if (!clean || clean.length < 2 || clean.length > 64) return;
    if (['if', 'for', 'while', 'switch', 'catch', 'return', 'constructor'].includes(clean)) return;
    const key = `${kind}:${clean}`;
    if (seenSymbols.has(key) || symbols.length >= 28) return;
    seenSymbols.add(key);
    symbols.push({ name: clean, kind, line });
  };

  const addImport = (mod) => {
    const clean = String(mod || '').trim();
    if (!clean || seenImports.has(clean) || imports.length >= 12) return;
    seenImports.add(clean);
    imports.push(clean);
  };

  let topComment = '';

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i];
    const trimmed = line.trim();

    // Capture first meaningful doc comment near top of file
    if (!topComment && lineNum <= 18) {
      if (lang === 'markdown' && /^#\s+(.+)/.test(trimmed)) {
        topComment = trimmed.replace(/^#+\s+/, '').trim();
      } else if (/^\/\*\*\s*$/.test(trimmed) && lines[i + 1]) {
        const next = lines[i + 1].trim().replace(/^\*\s*/, '').trim();
        if (next && !next.startsWith('@') && !next.startsWith('/')) topComment = next;
      } else if (/^\/\/\s+([A-Za-zÇĞİÖŞÜçğıöşü0-9].{8,})/.test(trimmed)) {
        const m = trimmed.match(/^\/\/\s+(.+)/);
        if (m && !m[1].startsWith('eslint') && !m[1].startsWith('ts-')) topComment = m[1].trim();
      } else if (lang === 'python' && /^"""([^"]{6,})/.test(trimmed)) {
        topComment = trimmed.replace(/^"""/, '').replace(/"""$/, '').trim();
      }
    }

    if (['javascript', 'typescript', 'jsx', 'tsx', 'vue', 'svelte'].includes(lang)) {
      let m;
      if ((m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/))) {
        addSymbol(m[1], 'fn', lineNum);
      } else if ((m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/))) {
        addSymbol(m[1], 'class', lineNum);
      } else if ((m = trimmed.match(/^(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/))) {
        addSymbol(m[1], 'type', lineNum);
      } else if ((m = trimmed.match(/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/))) {
        addSymbol(m[1], 'fn', lineNum);
      } else if (/^\s{2,4}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/.test(line)) {
        const mm = line.match(/^\s{2,4}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/);
        if (mm && !mm[1].startsWith('_')) addSymbol(mm[1], 'method', lineNum);
      } else if ((m = trimmed.match(/(?:pathname\s*===\s*|app\.(?:get|post|put|patch|delete)\(\s*|router\.(?:get|post|put|patch|delete)\(\s*)['"`](\/[A-Za-z0-9_/:.-]+)['"`]/))) {
        addSymbol(m[1], 'route', lineNum);
      }

      if ((m = trimmed.match(/require\(\s*['"]([^'"]+)['"]\s*\)/))) {
        addImport(m[1]);
      } else if ((m = trimmed.match(/^import\s+.*?\s+from\s+['"]([^'"]+)['"]/))) {
        addImport(m[1]);
      }
    } else if (lang === 'python') {
      let m;
      if ((m = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/))) {
        if (!m[1].startsWith('__')) addSymbol(m[1], 'fn', lineNum);
      } else if ((m = trimmed.match(/^class\s+([A-Za-z_][\w]*)/))) {
        addSymbol(m[1], 'class', lineNum);
      } else if ((m = trimmed.match(/^(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/))) {
        addImport(m[1] || m[2]);
      }
    } else if (lang === 'go') {
      let m;
      if ((m = trimmed.match(/^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][\w]*)\s*\(/))) {
        addSymbol(m[1], 'fn', lineNum);
      } else if ((m = trimmed.match(/^type\s+([A-Za-z_][\w]*)\s+(?:struct|interface)/))) {
        addSymbol(m[1], 'type', lineNum);
      }
    } else if (lang === 'rust') {
      let m;
      if ((m = trimmed.match(/^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/))) {
        addSymbol(m[1], 'fn', lineNum);
      } else if ((m = trimmed.match(/^(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_][\w]*)/))) {
        addSymbol(m[1], 'type', lineNum);
      }
    } else if (['csharp', 'java', 'kotlin', 'swift', 'dart'].includes(lang)) {
      let m;
      if ((m = trimmed.match(/^(?:public|private|protected|internal|export)?\s*(?:static\s+)?(?:abstract\s+|sealed\s+|data\s+)?(?:class|interface|struct|enum|record)\s+([A-Za-z_][\w]*)/))) {
        addSymbol(m[1], 'class', lineNum);
      } else if ((m = trimmed.match(/(?:public|private|protected|internal|fun|func)\s+(?:static\s+)?(?:async\s+)?(?:[\w<>[\]?]+\s+)?([A-Za-z_][\w]*)\s*\(/))) {
        addSymbol(m[1], 'fn', lineNum);
      }
    } else if (lang === 'php') {
      let m;
      if ((m = trimmed.match(/^(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?\s*([A-Za-z_][\w]*)\s*\(/i))) {
        if (!m[1].startsWith('__')) addSymbol(m[1], 'fn', lineNum);
      } else if ((m = trimmed.match(/^(?:final\s+|abstract\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_][\w]*)/i))) {
        addSymbol(m[1], 'class', lineNum);
      } else if ((m = trimmed.match(/(?:\$(?:route|action|cmd|method)\s*===\s*|case\s+)['"]([A-Za-z0-9_/:.-]{2,48})['"]/))) {
        addSymbol(m[1], 'route', lineNum);
      } else if ((m = trimmed.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([A-Za-z_][\w]*)`?/i))) {
        addSymbol(m[1], 'table', lineNum);
      }
      if ((m = trimmed.match(/(?:require|require_once|include|include_once)\s*(?:\(|\s)+.*?['"]([^'"]+\.php)['"]/i))) {
        addImport(m[1]);
      }
    } else if (lang === 'sql') {
      let m;
      if ((m = trimmed.match(/^CREATE\s+(?:VIRTUAL\s+)?(?:TABLE|VIEW|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w]*)/i))) {
        addSymbol(m[1], 'table', lineNum);
      }
    } else if (lang === 'markdown') {
      const m = trimmed.match(/^#{1,3}\s+(.+)/);
      if (m) addSymbol(m[1].slice(0, 56), 'heading', lineNum);
    }
  }

  let summary = topComment;
  if (!summary) {
    if (symbols.length > 0) {
      const preview = symbols.slice(0, 5).map((s) => `${s.name}:L${s.line}`).join(', ');
      summary = `${lang} (${lines.length} satır) — ${preview}`;
    } else {
      summary = `${lang} dosyası (${lines.length} satır)`;
    }
  } else if (summary.length > 140) {
    summary = `${summary.slice(0, 137)}...`;
  }

  return {
    relPath,
    lang,
    lineCount: lines.length,
    byteSize: Buffer.byteLength(content, 'utf8'),
    approxTokens: estimateTokens(content.length),
    symbols,
    imports,
    summary,
    contentHash: sha256(content),
  };
}

/**
 * Scans a local repository into lightweight file skeletons without storing raw source blobs.
 * Supports delta re-indexing via existingHashes map (relPath -> contentHash).
 * @param {string} rootPath
 * @param {Map<string, string>} [existingHashes]
 */
function scanCodeRepository(rootPath, existingHashes = new Map()) {
  const resolvedRoot = path.resolve(String(rootPath || ''));
  if (!resolvedRoot || !fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Geçerli bir proje klasörü bulunamadı: ${rootPath}`);
  }

  const gitignore = parseRootGitignore(resolvedRoot);
  const langCounts = new Map();
  const discoveredPaths = new Set();
  const updatedFiles = [];
  let unchangedCount = 0;
  let skippedCount = 0;

  const walk = (dir) => {
    if (discoveredPaths.size >= MAX_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    // Prioritize top-level source directories deterministically
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if (discoveredPaths.size >= MAX_FILES) break;
      const name = ent.name;
      const full = path.join(dir, name);
      const rel = path.relative(resolvedRoot, full).replace(/\\/g, '/');
      const relLower = rel.toLowerCase();

      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(name) || gitignore.dirNames.has(name)) continue;
        if (name.startsWith('.') && name !== '.claude' && name !== '.agents') continue;
        if (gitignore.relPrefixes.some((p) => relLower === p || relLower.startsWith(`${p}/`))) continue;
        // Skip Chromium profile directories or SQLite/Obsidian data folders automatically
        if (
          fs.existsSync(path.join(full, 'Local State')) ||
          fs.existsSync(path.join(full, 'brain.sqlite')) ||
          fs.existsSync(path.join(full, '.obsidian'))
        ) {
          continue;
        }
        walk(full);
        continue;
      }

      if (!ent.isFile()) continue;
      if (isSecretPath(rel) || gitignore.dirNames.has(name) || IGNORED_FILES.has(name) || /\.min\.(js|css)$/i.test(name) || /\.map$/i.test(name)) {
        skippedCount++;
        continue;
      }
      if (gitignore.relPrefixes.some((p) => relLower === p || relLower.startsWith(`${p}/`))) {
        skippedCount++;
        continue;
      }

      const ext = path.extname(name).toLowerCase();
      const lang = EXT_LANG[ext];
      if (!lang) {
        skippedCount++;
        continue;
      }

      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) {
        skippedCount++;
        continue;
      }

      discoveredPaths.add(rel);
      langCounts.set(lang, (langCounts.get(lang) || 0) + 1);

      let content;
      try {
        content = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      // Skip binary-looking files
      if (content.includes('\u0000')) {
        discoveredPaths.delete(rel);
        skippedCount++;
        continue;
      }

      const hash = sha256(content);
      if (existingHashes.get(rel) === hash) {
        unchangedCount++;
        continue;
      }

      updatedFiles.push(extractFileSkeleton(rel, lang, content));
    }
  };

  walk(resolvedRoot);
  const stack = detectTechStack(resolvedRoot, langCounts);

  return {
    rootPath: resolvedRoot,
    stack,
    discoveredPaths,
    updatedFiles,
    unchangedCount,
    skippedCount,
  };
}

/**
 * Safely reads a small line window from a file inside rootPath (max 120 lines to protect token budgets).
 * @param {string} rootPath
 * @param {string} relPath
 * @param {number} [startLine=1]
 * @param {number} [endLine=60]
 */
function readCodeFileSlice(rootPath, relPath, startLine = 1, endLine = 60) {
  const resolvedRoot = path.resolve(String(rootPath || ''));
  const target = path.resolve(resolvedRoot, String(relPath || '').replace(/^[/\\]+/, ''));
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  if (target !== resolvedRoot && !target.startsWith(rootPrefix)) {
    throw new Error('Proje klasörü dışındaki dosyalara erişilemez.');
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new Error(`Dosya bulunamadı: ${relPath}`);
  }
  // Follow links before deciding: a link inside the project may point outside it or at a secret
  const realRoot = fs.realpathSync(resolvedRoot);
  const realRel = path.relative(realRoot, fs.realpathSync(target)).replace(/\\/g, '/');
  if (realRel === '..' || realRel.startsWith('../') || path.isAbsolute(realRel)) {
    throw new Error('Proje klasörü dışındaki dosyalara erişilemez.');
  }
  const gitignore = parseRootGitignore(resolvedRoot);
  const targetRel = path.relative(resolvedRoot, target).replace(/\\/g, '/');
  if ([targetRel, realRel].some((rel) => isSecretPath(rel)
    || gitignore.dirNames.has(path.posix.basename(rel)) || gitignore.relPrefixes.includes(rel.toLowerCase()))) {
    throw new Error('Bu dosya gizli bilgi içerebilir (.env, anahtar veya .gitignore kaydı); okunmadı.');
  }
  const content = fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
  const lines = content.split('\n');
  const s = Math.max(1, Math.min(lines.length, Number(startLine) || 1));
  const maxEnd = Math.min(lines.length, s + 119);
  const e = Math.max(s, Math.min(maxEnd, Number(endLine) || (s + 59)));
  const sliceLines = lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`);
  const text = sliceLines.join('\n');
  const approxTokens = estimateTokens(text.length);
  const fullFileTokens = Math.max(approxTokens, estimateTokens(content.length));
  const savedTokens = Math.max(0, fullFileTokens - approxTokens);
  const savedPct = fullFileTokens > 0 ? Math.min(99, Math.round((savedTokens / fullFileTokens) * 100)) : 0;
  return {
    relPath: path.relative(resolvedRoot, target).replace(/\\/g, '/'),
    startLine: s,
    endLine: e,
    totalLines: lines.length,
    approxTokens,
    fullFileTokens,
    savedTokens,
    savedPct,
    content: text,
  };
}

module.exports = {
  scanCodeRepository,
  extractFileSkeleton,
  readCodeFileSlice,
  estimateTokens,
  isSecretPath,
};
