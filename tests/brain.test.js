'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const {
  slugify,
  parseFrontmatter,
  serializeFrontmatter,
  extractLinksAndTags,
  updateManagedSection,
} = require('../server/markdown');

const {
  parseExportPayload,
} = require('../server/intelligence');

const { BrainEngine } = require('../server/brain');
const { createBrainServer } = require('../server/index');
const { handleMcpJsonRpc } = require('../server/mcp-server');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cortexvault-test-'));
}

/**
 * Builds a minimal valid single-file ZIP buffer (Deflate method 8) for testing ZIP export parsing.
 */
function buildSingleFileZip(filename, contentBuffer) {
  const nameBuf = Buffer.from(filename, 'utf8');
  const compressed = zlib.deflateRawSync(contentBuffer);

  // Local file header (30 bytes + name)
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4); // version needed
  localHeader.writeUInt16LE(0, 6); // flags
  localHeader.writeUInt16LE(8, 8); // compression: deflate
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(0, 14); // crc32 (not checked by our reader)
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(contentBuffer.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + compressed.length;
  // Central directory header (46 bytes + name)
  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(0, 8);
  cdHeader.writeUInt16LE(8, 10); // deflate
  cdHeader.writeUInt32LE(0, 16); // crc32
  cdHeader.writeUInt32LE(compressed.length, 20);
  cdHeader.writeUInt32LE(contentBuffer.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt16LE(0, 30);
  cdHeader.writeUInt16LE(0, 32);
  cdHeader.writeUInt32LE(0, 42); // local header offset = 0
  nameBuf.copy(cdHeader, 46);

  // EOCD (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, compressed, cdHeader, eocd]);
}

test('1. Markdown frontmatter, Turkish wikilinks/tags, and managed section preservation', () => {
  assert.equal(slugify('Şekerleme Ölçüm Projesi İleri'), 'sekerleme-olcum-projesi-ileri');

  const md = serializeFrontmatter({
    title: 'Veri Bilimi Notu',
    project: 'ml-pipeline',
    tags: ['yapay-zeka', 'türkçe-nlp'],
  }, `# Başlık\n\nBu not [[Benim-Profilim|Profil]] ve [[Mimari#Özet]] ile bağlantılıdır.\nEtiket: #veri_bilimi/analiz\n\n\`\`\`js\n// [[KodIciLink]] #yoksay\n\`\`\`\n\n- [ ] Görev 1\n- [x] Görev 2`);

  const parsed = parseFrontmatter(md);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.frontmatter.title, 'Veri Bilimi Notu');
  assert.deepEqual(parsed.frontmatter.tags, ['yapay-zeka', 'türkçe-nlp']);

  const extracted = extractLinksAndTags(parsed.body);
  assert.equal(extracted.wikilinks.length, 2);
  assert.equal(extracted.wikilinks[0].target, 'Benim-Profilim');
  assert.equal(extracted.wikilinks[0].alias, 'Profil');
  assert.equal(extracted.wikilinks[1].target, 'Mimari');
  assert.equal(extracted.wikilinks[1].heading, 'Özet');
  assert.ok(extracted.tags.includes('veri_bilimi/analiz'));
  assert.equal(extracted.tasks.length, 2);
  assert.equal(extracted.tasks[0].done, false);
  assert.equal(extracted.tasks[1].done, true);

  // Managed section preserves manual text outside markers
  const manualPlusAuto = updateManagedSection('Kullanıcı el yazısı notu.\n', 'USER_FACTS', '- İlk otomatik bilgi');
  const updated = updateManagedSection(manualPlusAuto, 'USER_FACTS', '- Güncel otomatik bilgi');
  assert.ok(updated.includes('Kullanıcı el yazısı notu.'));
  assert.ok(!updated.includes('İlk otomatik bilgi'));
  assert.ok(updated.includes('Güncel otomatik bilgi'));
});

test('2. Cross-AI ingestion (ChatGPT, Gemini, Claude), project routing, fact superseding & idempotency', () => {
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();

  try {
    brain.ensureProject({
      name: 'Müşteri Churn Analizi',
      slug: 'musteri-churn',
      description: 'Telekom müşteri kaybı tahmini XGBoost modeli',
      keywords: ['churn', 'xgboost', 'müşteri', 'tahmin'],
    });

    // ChatGPT Free conversation with heuristic Turkish fact
    const r1 = brain.ingestConversation({
      source: 'chatgpt',
      externalId: 'cgpt-100',
      title: 'Churn verisi özellik mühendisliği',
      messages: [
        { role: 'user', content: 'Ben bir veri bilimciyim ve müşteri churn tahmini için XGBoost kullanıyorum.' },
        { role: 'assistant', content: 'Karar: Eksik değerler için medyan imputasyonu ve SHAP analizi uygulayalım.' },
      ],
    });
    assert.equal(r1.conversation.project_slug, 'musteri-churn');

    // Re-ingest same externalId with an extra turn -> idempotent update (not duplicated)
    const r1Updated = brain.ingestConversation({
      source: 'chatgpt',
      externalId: 'cgpt-100',
      title: 'Churn verisi özellik mühendisliği',
      messages: [
        { role: 'user', content: 'Ben bir veri bilimciyim ve müşteri churn tahmini için XGBoost kullanıyorum.' },
        { role: 'assistant', content: 'Karar: Eksik değerler için medyan imputasyonu ve SHAP analizi uygulayalım.' },
        { role: 'user', content: 'Tamam, şimdi LightGBM ile kıyaslayalım.' },
      ],
    });
    assert.equal(r1Updated.conversation.id, r1.conversation.id);
    assert.equal(r1Updated.conversation.message_count, 3);
    assert.equal(brain.listConversations({ source: 'chatgpt' }).length, 1);

    // Claude Pro conversation with <brain_update> establishing a fact
    brain.ingestConversation({
      source: 'claude',
      externalId: 'claude-200',
      title: 'Churn API Mimarisi',
      messages: [
        { role: 'user', content: 'Churn servisi için hızlı bir API seçelim.' },
        {
          role: 'assistant',
          content: `FastAPI öneriyorum.\n<brain_update>\n{"project":"musteri-churn","summary":"API katmanı belirlendi","facts":[{"category":"teknoloji","key":"api-framework","value":"FastAPI"}]}\n</brain_update>`,
        },
      ],
    });

    // Gemini Pro conversation superseding the same key 'api-framework'
    brain.ingestConversation({
      source: 'gemini',
      externalId: 'gemini-300',
      title: 'API değişikliği',
      messages: [
        { role: 'user', content: 'Churn projesinde Node.js HTTP sunucusuna geçmeye karar verdik.' },
        {
          role: 'assistant',
          content: `Tamamdır, güncelledim.\n<brain_update>\n{"project":"musteri-churn","summary":"Node.js HTTP tercih edildi","facts":[{"category":"teknoloji","key":"api-framework","value":"Bağımlılıksız Node.js HTTP"}]}\n</brain_update>`,
        },
      ],
    });

    const activeFacts = brain.listFacts({ status: 'active' });
    const supersededFacts = brain.listFacts({ status: 'superseded' });
    assert.ok(activeFacts.some((f) => f.fact_key === 'api-framework' && f.fact_value === 'Bağımlılıksız Node.js HTTP'));
    assert.ok(supersededFacts.some((f) => f.fact_key === 'api-framework' && f.fact_value === 'FastAPI'));

    // Verify Benim-Profilim.md & Tum-Sohbetler-Merkezi.md & Project Index updated
    const profil = brain.readNote('00-Merkez-Beyin/Benim-Profilim.md');
    assert.ok(profil.content.includes('Bağımlılıksız Node.js HTTP'));
    assert.ok(!profil.content.includes('api-framework**: FastAPI'));

    const hub = brain.readNote('03-Sohbet-Arsivi/Tum-Sohbetler-Merkezi.md');
    assert.ok(hub.content.includes('ChatGPT'));
    assert.ok(hub.content.includes('Claude'));
    assert.ok(hub.content.includes('Gemini'));

    const projIdx = brain.readNote('02-Projeler/musteri-churn/Müşteri-Churn-Analizi-Index.md');
    assert.ok(projIdx.content.includes('Churn API Mimarisi'));
  } finally {
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. Export parsers: ChatGPT DAG JSON + ZIP, Claude chat_messages JSON, and raw transcript', () => {
  // ChatGPT DAG mapping inside a ZIP
  const chatGptExport = [
    {
      id: 'cgpt-zip-1',
      title: 'Vektör Veritabanı Seçimi',
      create_time: 1700000000,
      update_time: 1700000100,
      current_node: 'node-3',
      mapping: {
        'node-1': { id: 'node-1', parent: null, children: ['node-2'], message: null },
        'node-2': {
          id: 'node-2',
          parent: 'node-1',
          children: ['node-3'],
          message: { author: { role: 'user' }, content: { parts: ['Lokal arama için ne önerirsin?'] }, create_time: 1700000010 },
        },
        'node-3': {
          id: 'node-3',
          parent: 'node-2',
          children: [],
          message: { author: { role: 'assistant' }, content: { parts: ['SQLite FTS5 + TF-IDF harika çalışır.'] }, create_time: 1700000020 },
        },
      },
    },
  ];
  const zipBuf = buildSingleFileZip('conversations.json', Buffer.from(JSON.stringify(chatGptExport), 'utf8'));
  const parsedZip = parseExportPayload({ buffer: zipBuf, filename: 'chatgpt-export.zip' });
  assert.equal(parsedZip.length, 1);
  assert.equal(parsedZip[0].source, 'chatgpt');
  assert.equal(parsedZip[0].messages.length, 2);
  assert.equal(parsedZip[0].messages[1].content, 'SQLite FTS5 + TF-IDF harika çalışır.');

  // Claude chat_messages JSON
  const claudeJson = JSON.stringify([
    {
      uuid: 'cl-uuid-1',
      name: 'Claude Proje Planı',
      created_at: '2026-01-10T10:00:00Z',
      chat_messages: [
        { sender: 'human', text: 'Merhaba Claude' },
        { sender: 'assistant', content: [{ type: 'text', text: 'Merhaba! Nasıl yardımcı olabilirim?' }] },
      ],
    },
  ]);
  const parsedClaude = parseExportPayload({ text: claudeJson, filename: 'conversations.json' });
  assert.equal(parsedClaude.length, 1);
  assert.equal(parsedClaude[0].source, 'claude');
  assert.equal(parsedClaude[0].messages.length, 2);

  // Raw transcript
  const raw = 'Sen: Merhaba Gemini\nGemini: Selam, projeni dinliyorum.';
  const parsedRaw = parseExportPayload({ text: raw });
  assert.equal(parsedRaw.length, 1);
  assert.equal(parsedRaw[0].source, 'gemini');
  assert.equal(parsedRaw[0].messages.length, 2);
});

test('4. HTTP API server: search, graph, backlinks/unlinked mentions, context pack, and Origin security', async () => {
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const server = createBrainServer(brain);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // Health
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    // Origin security checks
    const evilRes = await fetch(`${base}/api/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(evilRes.status, 403);

    const chatgptRes = await fetch(`${base}/api/health`, {
      headers: { Origin: 'https://chatgpt.com' },
    });
    assert.equal(chatgptRes.status, 403); // the extension calls from its own background page

    const extRes = await fetch(`${base}/api/health`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    });
    assert.equal(extRes.status, 200);

    // Notes with backlinks and unlinked mentions
    await fetch(`${base}/api/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '04-Bilgi-Bankasi/Kuantum-Arama.md',
        content: '# Kuantum Arama\n\nDetaylı not içeriği.\n',
      }),
    });
    await fetch(`${base}/api/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '04-Bilgi-Bankasi/Baglayan-Not.md',
        content: '# Bağlayan Not\n\n[[Kuantum Arama]] ile doğrudan bağlıdır.\n',
      }),
    });
    await fetch(`${base}/api/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '04-Bilgi-Bankasi/Bahseden-Not.md',
        content: '# Bahseden Not\n\nBurada Kuantum Arama ifadesi linksiz geçiyor.\n',
      }),
    });

    const metaRes = await fetch(`${base}/api/notes/meta?path=${encodeURIComponent('04-Bilgi-Bankasi/Kuantum-Arama.md')}`);
    const meta = await metaRes.json();
    assert.equal(meta.backlinks.length, 1);
    assert.equal(meta.backlinks[0].path, '04-Bilgi-Bankasi/Baglayan-Not.md');
    assert.equal(meta.unlinkedMentions.length, 1);
    assert.equal(meta.unlinkedMentions[0].path, '04-Bilgi-Bankasi/Bahseden-Not.md');

    // Ingest chat & search
    await fetch(`${base}/api/ingest/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'gemini',
        title: 'Kuantum Arama Algoritması',
        messages: [{ role: 'user', content: 'Grover algoritması ile kuantum arama hızı nedir?' }],
      }),
    });

    const searchRes = await fetch(`${base}/api/search?q=${encodeURIComponent('Kuantum Arama')}`);
    const searchData = await searchRes.json();
    assert.ok(searchData.notes.length >= 1);
    assert.ok(searchData.conversations.length >= 1);

    // Graph
    const graphRes = await fetch(`${base}/api/graph`);
    const graphData = await graphRes.json();
    assert.ok(graphData.nodes.length >= 5);
    assert.ok(graphData.edges.length >= 1);

    // Context pack
    const ctxRes = await fetch(`${base}/api/context-pack?q=${encodeURIComponent('Kuantum')}`);
    const ctxData = await ctxRes.json();
    assert.ok(ctxData.text.includes('OMNIBASE BAĞLAM PAKETİ'));
    assert.ok(ctxData.text.includes('<brain_update>'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. MCP JSON-RPC protocol (in-process + stdio server spawn)', async () => {
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();

  try {
    const initResp = handleMcpJsonRpc(brain, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initResp.result.serverInfo.name, 'omnibase');

    const toolsResp = handleMcpJsonRpc(brain, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const toolNames = toolsResp.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('brain_get_context'));
    assert.ok(toolNames.includes('brain_remember_fact'));
    assert.ok(toolNames.includes('brain_search'));

    const remResp = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'brain_remember_fact',
        arguments: { category: 'tercih', key: 'tema', value: 'Koyu tema Obsidian görünümü', sourceAi: 'claude' },
      },
    });
    assert.ok(remResp.result.content[0].text.includes('Koyu tema Obsidian görünümü'));

    const ctxResp = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'brain_get_context', arguments: { query: 'Obsidian' } },
    });
    assert.ok(ctxResp.result.content[0].text.includes('Koyu tema Obsidian görünümü'));

    const searchResp = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'brain_search', arguments: { query: 'Obsidian' } },
    });
    assert.ok(searchResp.result.content[0].text.includes('Koyu tema Obsidian görünümü'));
  } finally {
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Spawn actual stdio MCP server and exchange JSON-RPC lines
  const mcpPath = path.resolve(__dirname, '..', 'server', 'mcp-server.js');
  const child = spawn(process.execPath, ['--no-warnings', mcpPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const lines = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP stdio timeout')), 8000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const p of parts) {
        if (p.trim()) lines.push(JSON.parse(p.trim()));
      }
      if (lines.length >= 2) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }) + '\n');
  });

  child.stdin.end();
  assert.equal(lines[0].id, 10);
  assert.equal(lines[0].result.protocolVersion, '2024-11-05');
  assert.equal(lines[1].id, 11);
  assert.ok(lines[1].result.tools.length >= 12);
});

test('6. Code Projects memory: local indexing, token-budgeted brief, question bridge, MCP code_* tools & PreCompact hook API', async () => {
  const tmpDir = createTempDir();
  const sampleRepo = path.join(tmpDir, 'sample-saas-repo');
  fs.mkdirSync(path.join(sampleRepo, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(sampleRepo, 'node_modules', 'ignored-pkg'), { recursive: true });

  fs.writeFileSync(path.join(sampleRepo, 'package.json'), JSON.stringify({
    name: 'sample-saas',
    dependencies: { express: '^4.0.0', prisma: '^5.0.0' },
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(sampleRepo, 'src', 'auth', 'jwt.js'), [
    '// JWT kimlik doğrulama ve yenileme token yardımcıları',
    'export function verifyAccessToken(token) {',
    '  return Boolean(token);',
    '}',
    'export class SessionManager {',
    '  refreshSession(id) { return id; }',
    '}',
    ...Array.from({ length: 80 }, (_, i) => `// padding comment line ${i + 1} for token savings test`),
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(sampleRepo, 'src', 'server.js'), [
    'const express = require("express");',
    'const app = express();',
    'app.post("/api/billing/webhook", function handleBillingWebhook(req, res) {',
    '  res.json({ ok: true });',
    '});',
  ].join('\n'), 'utf8');
  // Must be ignored by indexer
  fs.writeFileSync(path.join(sampleRepo, 'node_modules', 'ignored-pkg', 'index.js'), 'export function shouldNotAppear() {}', 'utf8');

  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const server = createBrainServer(brain);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Register & index code project
    const reg = brain.registerCodeProject({
      name: 'Sample SaaS',
      rootPath: sampleRepo,
      activeFocus: 'JWT yenileme ve ödeme webhook güvenliği',
      tokenBudget: 500,
    });
    assert.equal(reg.project.slug, 'sample-saas');
    assert.ok(reg.project.stack.includes('Express'));
    assert.ok(reg.project.stack.includes('Prisma'));
    assert.equal(reg.indexStats.fileCount, 3); // package.json, jwt.js, server.js (node_modules ignored!)

    // Subdirectory cwd resolution (Claude Code running inside src/auth)
    const resolved = brain.resolveCodeProject(path.join(sampleRepo, 'src', 'auth'));
    assert.equal(resolved.slug, 'sample-saas');

    // Delta re-index skips unchanged files
    const reindex = brain.indexCodeProject('sample-saas');
    assert.equal(reindex.updatedCount, 0);
    assert.equal(reindex.unchangedCount, 3);

    // Log architectural decision & compaction checkpoint via MCP tools
    const decResp = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: {
        name: 'code_log_decision',
        arguments: {
          cwd: sampleRepo,
          kind: 'kisit',
          title: 'JWT tokenlar localStorage yerine HttpOnly cookie içinde tutulur',
          rationale: 'XSS koruması için zorunlu mimari kural',
          files: ['src/auth/jwt.js'],
          sourceTool: 'claude-code',
        },
      },
    });
    assert.ok(decResp.result.content[0].text.includes('HttpOnly cookie'));

    // Before any MCP/hook usage, measured telemetry must be empty (no inflated 99% vanity number)
    const beforeTelemetry = brain.getCodeTokenTelemetry('sample-saas');
    assert.equal(beforeTelemetry.totalCalls, 0);
    assert.equal(beforeTelemetry.measuredSavedPct, null);

    // PreCompact hook HTTP endpoint
    const hookRes = await fetch(`${base}/api/code-projects/hook-checkpoint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cwd: path.join(sampleRepo, 'src'),
        summary: 'Webhook imza doğrulaması eklendi, entegrasyon testleri kaldı',
        nextSteps: ['Webhook replay testini yaz'],
        changedFiles: ['src/server.js'],
      }),
    });
    assert.equal(hookRes.status, 200);
    const hookData = await hookRes.json();
    assert.equal(hookData.matched, true);
    assert.ok(hookData.brief.text.includes('HttpOnly cookie'));
    assert.ok(hookData.brief.approxTokens <= 550);

    // MCP code_search_symbols & code_read_slice (path traversal blocked)
    const symResp = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: { name: 'code_search_symbols', arguments: { cwd: sampleRepo, query: 'verifyAccessToken' } },
    });
    assert.ok(symResp.result.content[0].text.includes('src/auth/jwt.js'));
    assert.ok(symResp.result.content[0].text.includes('verifyAccessToken:L2'));

    const sliceResp = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 103,
      method: 'tools/call',
      params: { name: 'code_read_slice', arguments: { cwd: sampleRepo, relPath: 'src/auth/jwt.js', startLine: 1, endLine: 6 } },
    });
    assert.ok(sliceResp.result.content[0].text.includes('2: export function verifyAccessToken'));

    const httpSliceRes = await fetch(`${base}/api/code-projects/sample-saas/slice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relPath: 'src/auth/jwt.js', startLine: 1, endLine: 6 }),
    });
    assert.equal(httpSliceRes.status, 200);
    const httpSlice = await httpSliceRes.json();
    assert.ok(httpSlice.content.includes('verifyAccessToken'));
    assert.ok(httpSlice.fullFileTokens >= httpSlice.approxTokens);

    // Verify real cumulative token telemetry after hook + symbol search + slice read
    const afterTelemetry = brain.getCodeTokenTelemetry('sample-saas');
    assert.ok(afterTelemetry.totalCalls >= 3, `expected >= 3 measured calls, got ${afterTelemetry.totalCalls}`);
    assert.equal(afterTelemetry.sliceCalls, 1);
    assert.equal(afterTelemetry.savedTokens, afterTelemetry.baselineTokens - afterTelemetry.deliveredTokens);
    assert.equal(typeof afterTelemetry.measuredSavedPct, 'number');

    assert.throws(() => brain.readCodeSlice('sample-saas', '../../secret.txt', 1, 10));

    // Question Bridge: Claude Code asks user via MCP -> user answers in UI -> Claude checks answer -> promote to decision
    const askResp = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 104,
      method: 'tools/call',
      params: {
        name: 'code_ask_user',
        arguments: {
          cwd: sampleRepo,
          question: 'Webhook retry sayısı 3 mü 5 mi olsun?',
          contextHint: 'Exponential backoff uygulanacak',
          sourceTool: 'claude-code',
        },
      },
    });
    const askPayload = JSON.parse(askResp.result.content[0].text);
    assert.equal(askPayload.status, 'open');
    assert.ok(askPayload.instantMemoryContext.includes('Sample SaaS'));

    const ansRes = await fetch(`${base}/api/code-projects/questions/${encodeURIComponent(askPayload.questionId)}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer: 'En fazla 3 deneme olsun, sonra dead-letter kuyruğuna düşsün.' }),
    });
    assert.equal(ansRes.status, 200);

    const checkResp = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 105,
      method: 'tools/call',
      params: { name: 'code_ask_user', arguments: { questionId: askPayload.questionId } },
    });
    const checkedQ = JSON.parse(checkResp.result.content[0].text);
    assert.equal(checkedQ.status, 'answered');
    assert.ok(checkedQ.answer.includes('dead-letter'));

    const promRes = await fetch(`${base}/api/code-projects/questions/${encodeURIComponent(askPayload.questionId)}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'karar' }),
    });
    assert.equal(promRes.status, 200);

    // Vault Markdown note synced automatically
    const vaultNote = brain.readNote('02-Projeler/sample-saas/Kod-Hafizasi.md');
    assert.ok(vaultNote && vaultNote.content.includes('HttpOnly cookie'));
    assert.ok(vaultNote.content.includes('dead-letter'));

    // Non-destructive integration installer into sampleRepo
    const inst = brain.installCodeProjectIntegration('sample-saas', {
      antigravityMcpConfigPath: path.join(tmpDir, 'agy-mcp.json'),
    });
    assert.equal(inst.written.length, 8);
    assert.ok(fs.existsSync(path.join(sampleRepo, '.mcp.json')));
    assert.ok(fs.existsSync(path.join(sampleRepo, '.claude', 'settings.local.json')));
    assert.ok(fs.existsSync(path.join(sampleRepo, '.agents', 'skills', 'omnibase-code-memory', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(sampleRepo, '.agents', 'hooks.json')));
    assert.ok(fs.existsSync(path.join(sampleRepo, 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'agy-mcp.json')));
    assert.ok(fs.existsSync(path.join(sampleRepo, '.codex', 'config.toml')));
    assert.ok(fs.existsSync(path.join(sampleRepo, '.codex', 'hooks.json')));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. Hosting auth protection, Bearer token, cookie session, and custom domain origin check', async () => {
  const { getAuthConfig } = require('../server/auth');
  const { isOriginAllowed } = require('../server/index');

  assert.equal(isOriginAllowed('https://omnibase.example.com', 'omnibase.example.com'), true);
  assert.equal(isOriginAllowed('https://evil.example.com', 'omnibase.example.com'), false);

  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const authConfig = getAuthConfig({
    OMNIBASE_AUTH_PASSWORD: 'test-secret-password',
    OMNIBASE_API_TOKEN: 'test-api-token',
  });
  const server = createBrainServer(brain, { authConfig });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // Public health & auth status work without login
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.authRequired, true);

    // Protected route blocked when unauthenticated
    const unauthRes = await fetch(`${base}/api/stats`);
    assert.equal(unauthRes.status, 401);

    // Bearer token grants access
    const bearerRes = await fetch(`${base}/api/stats`, {
      headers: { Authorization: 'Bearer test-api-token' },
    });
    assert.equal(bearerRes.status, 200);

    // Password login returns Set-Cookie which grants access
    const badLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-secret-password' }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('omnibase_session='));

    const cookieHeader = setCookie.split(';')[0];
    const authedRes = await fetch(`${base}/api/stats`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(authedRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. CloudSyncClient bidirectional push backup and pull restore against PHP API contract', async () => {
  const http = require('node:http');
  const { CloudSyncClient } = require('../server/cloud-sync');

  const cloudState = {
    projects: [],
    notes: [
      {
        rel_path: '04-Bilgi-Bankasi/Telefondan-Not.md',
        title: 'Telefondan Not',
        project_slug: null,
        content: '# Telefondan Not\n\nMobil PWA üzerinden eklendi.',
        updated_at: new Date(Date.now() + 60000).toISOString(),
        content_hash: 'mobile-hash-1',
      },
    ],
    facts: [
      {
        id: 'fact_mob_test_1',
        category: 'hedef',
        fact_key: 'mobil-hedef',
        value: 'omnibase.com.tr üzerinden her yerden erişim',
        project_slug: null,
        source_ai: 'manual',
        confidence: 0.95,
        status: 'active',
        created_at: new Date().toISOString(),
        updated_at: new Date(Date.now() + 60000).toISOString(),
      },
    ],
    conversations: [],
    codeDecisions: [],
    codeCheckpoints: [],
  };
  let receivedPush = null;

  const mockCloud = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer mock-sync-token') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = url.searchParams.get('route');
    if (route === 'sync/pull' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...cloudState }));
      return;
    }
    if (route === 'sync/push' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        receivedPush = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          counts: {
            notes: (receivedPush.notes || []).length,
            facts: (receivedPush.facts || []).length,
          },
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockCloud.listen(0, '127.0.0.1', resolve));
  const mockPort = mockCloud.address().port;

  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();

  try {
    const syncClient = new CloudSyncClient(brain, { env: {} });
    syncClient.configure({
      url: `http://127.0.0.1:${mockPort}/api.php`,
      token: 'mock-sync-token',
      autoSync: false,
    });

    const result = await syncClient.syncNow();
    assert.equal(result.ok, true);
    assert.equal(result.pulled.notes, 1);
    assert.equal(result.pulled.facts, 1);
    assert.ok(receivedPush && receivedPush.notes.length >= 2);

    const pulledNote = brain.readNote('04-Bilgi-Bankasi/Telefondan-Not.md');
    assert.ok(pulledNote && pulledNote.content.includes('Mobil PWA üzerinden eklendi'));
  } finally {
    await new Promise((resolve) => mockCloud.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. Desktop 1-click Google pairing validates one-time nonce and stores account + sync token', async () => {
  const { CloudSyncClient } = require('../server/cloud-sync');
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const cloudSync = new CloudSyncClient(brain, { env: {} });
  const server = createBrainServer(brain, { cloudSync });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const startRes = await fetch(`${base}/api/cloud-sync/pair-start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cloudUrl: 'https://omnibase.com.tr/api.php' }),
    });
    assert.equal(startRes.status, 200);
    const startData = await startRes.json();
    assert.ok(startData.pairUrl.includes('route=auth/desktop-pair'));
    assert.ok(startData.nonce && startData.nonce.length === 32);

    // Forged nonce must be rejected
    const badCb = await fetch(`${base}/api/cloud-sync/oauth-callback?nonce=badnonce&token=stolen`, {
      redirect: 'manual',
    });
    assert.equal(badCb.status, 302);
    assert.ok(badCb.headers.get('location').includes('pair_error=1'));
    assert.equal(cloudSync.isConfigured(), false);

    // Valid one-time nonce configures cloudSync cleanly
    const okCb = await fetch(
      `${base}/api/cloud-sync/oauth-callback?nonce=${startData.nonce}&token=ob_sync_personal_123&email=user@gmail.com&name=Test+User`,
      { redirect: 'manual' }
    );
    assert.equal(okCb.status, 302);
    assert.ok(okCb.headers.get('location').includes('paired=1'));
    assert.equal(cloudSync.isConfigured(), true);
    assert.equal(cloudSync.getStatus().accountEmail, 'user@gmail.com');
    assert.equal(cloudSync.getStatus().accountName, 'Test User');

    // "Change Account" asks the site to show the account chooser; the first connection does not need it
    const pairStart = async (body) => (await fetch(`${base}/api/cloud-sync/pair-start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cloudUrl: 'https://omnibase.com.tr/api.php', ...body }),
    })).json();
    assert.equal(startData.pairUrl.includes('switch=1'), false);
    const switching = await pairStart({ switchAccount: true });
    assert.ok(switching.pairUrl.includes('&switch=1'));

    // Cancelling at Google leaves the connected account alone, and the nonce is used up
    const cancelUrl = `${base}/api/cloud-sync/oauth-callback?nonce=${switching.nonce}`;
    assert.equal((await fetch(`${cancelUrl}&cancelled=1`, { redirect: 'manual' })).headers.get('location'), '/?pair_error=cancelled');
    assert.equal((await fetch(`${cancelUrl}&token=late`, { redirect: 'manual' })).headers.get('location'), '/?pair_error=1');
    assert.equal(cloudSync.token, 'ob_sync_personal_123');

    // The same account with a new token keeps its key; another account gets neither key nor deletions
    const { fact } = brain.upsertFact({ category: 'tercih', key: 'gecici', value: 'Silinecek bilgi' });
    brain.deleteFact(fact.id);
    cloudSync.e2eKey = { test: true };
    cloudSync.lastPushAt = new Date().toISOString();
    cloudSync._saveConfig = () => {};
    cloudSync.configure({ token: 'ob_sync_personal_456', accountEmail: 'User@gmail.com' });
    assert.ok(cloudSync.e2eKey);
    assert.equal(brain.listDeletions().length, 1);
    cloudSync.configure({ token: 'ob_sync_other', accountEmail: 'other@gmail.com' });
    assert.equal(cloudSync.e2eKey, null);
    assert.equal(cloudSync.lastPushAt, null);
    assert.equal(brain.listDeletions().length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cloudSync.stop();
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. Batch history ingest, incremental known-ids, sync source reporting, and cloud conversation pull', async () => {
  const { CloudSyncClient } = require('../server/cloud-sync');
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const cloudSync = new CloudSyncClient(brain, { env: {} });
  const server = createBrainServer(brain, { cloudSync });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Batch ingest 2 ChatGPT conversations with accountEmail
    const batchPayload = {
      source: 'chatgpt',
      accountEmail: 'ikinci.hesap@example.com',
      items: [
        {
          externalId: 'chatgpt:hist-101',
          title: 'macOS Mimari Plan',
          updatedAt: '2026-12-18T10:00:00.000Z',
          messages: [
            { role: 'user', content: 'macOS uyumlu paket nasil hazirlanir?' },
            { role: 'assistant', content: 'LaunchAgent ve .command baslatici ile sifir bagimlilikli paket hazirlanir.' },
          ],
        },
        {
          externalId: 'chatgpt:hist-102',
          title: 'Bulut Senkron Stratejisi',
          updatedAt: '2026-12-18T11:00:00.000Z',
          messages: [
            { role: 'user', content: 'Google hesabiyla bulut senkronu nasil calisir?' },
            { role: 'assistant', content: 'Bearer sync token ile her kullanici kendi izole kasasini esitler.' },
          ],
        },
      ],
    };

    const b1 = await fetch(`${base}/api/ingest/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batchPayload),
    });
    assert.equal(b1.status, 200);
    const b1Data = await b1.json();
    assert.equal(b1Data.ok, true);
    assert.equal(b1Data.ingestedCount, 2);
    assert.equal(b1Data.skippedCount, 0);

    // 2. Re-sending identical batch must skip both (idempotent incremental sync)
    const b2 = await fetch(`${base}/api/ingest/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batchPayload),
    });
    const b2Data = await b2.json();
    assert.equal(b2Data.ingestedCount, 0);
    assert.equal(b2Data.skippedCount, 2);

    // 3. Known IDs lookup and sync sources report
    const knownRes = await fetch(`${base}/api/sync/known-ids?source=chatgpt`);
    const knownData = await knownRes.json();
    assert.ok(knownData.byExternalId['chatgpt:hist-101']);
    assert.equal(knownData.byExternalId['chatgpt:hist-101'].accountEmail, 'ikinci.hesap@example.com');

    const repRes = await fetch(`${base}/api/sync/sources/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'gemini',
        accountEmail: 'ikinci.hesap@example.com',
        status: 'done',
        lastBatchCount: 3,
        markSynced: true,
      }),
    });
    assert.equal(repRes.status, 200);

    const srcRes = await fetch(`${base}/api/sync/sources`);
    const srcData = await srcRes.json();
    const cg = srcData.sources.find((s) => s.source === 'chatgpt');
    const gm = srcData.sources.find((s) => s.source === 'gemini');
    assert.equal(cg.totalSynced, 2);
    assert.equal(cg.accountEmail, 'ikinci.hesap@example.com');
    assert.equal(gm.accountEmail, 'ikinci.hesap@example.com');

    // 4. Cloud snapshot pull writes Markdown archive + FTS5 + checkpoints
    const applied = cloudSync.importSnapshot({
      conversations: [
        {
          id: 'conv_claude_cloud_99',
          external_id: 'claude:cloud-99',
          source_ai: 'claude',
          title: 'Buluttan Gelen Claude Sohbeti',
          project_slug: 'genel',
          summary: 'Google bulut kasasindan indirildi',
          created_at: '2026-12-18T12:00:00.000Z',
          updated_at: '2026-12-18T12:05:00.000Z',
          messages: [
            { role: 'user', content: 'Bulut hesabimdaki eski sohbetler de gelsin.' },
            { role: 'assistant', content: 'Obsidian arsiv notu ve FTS5 arama indeksi birlikte olusturuldu.' },
          ],
        },
      ],
      codeCheckpoints: [
        {
          id: 'cp_cloud_1',
          project_slug: 'ortak-beyin-sistemi',
          trigger_kind: 'manual',
          source_tool: 'claude-code',
          summary: 'Bulut checkpoint geri yuklendi',
          created_at: '2026-12-18T12:10:00.000Z',
        },
      ],
    });
    assert.equal(applied.conversations, 1);
    assert.equal(applied.codeCheckpoints, 1);

    const pulledConv = brain.getConversation('conv_claude_cloud_99');
    assert.ok(pulledConv && pulledConv.note_path);
    const mdNote = brain.readNote(pulledConv.note_path);
    assert.ok(mdNote && mdNote.content.includes('FTS5 arama indeksi'));

    const searchRes = brain.hybridSearch({ query: 'FTS5 arama indeksi' });
    assert.ok((searchRes.conversations || []).length > 0 || (searchRes.notes || []).length > 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cloudSync.stop();
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11. Auto prompt-memory matcher enriches relevant prompts, skips greetings, and filters secrets', async () => {
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const server = createBrainServer(brain);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    brain.upsertFact({
      category: 'teknoloji',
      key: 'odeme-saglayici',
      value: 'Iyzico sanal POS ve 3D Secure akisi kullaniliyor',
      sourceAi: 'claude',
      projectSlug: 'genel',
    });
    brain.upsertFact({
      category: 'kisit',
      key: 'secret-token',
      value: 'api_key = sk-supersecrettoken1234567890abcdef',
      sourceAi: 'manual',
      projectSlug: 'genel',
    });
    brain.saveNote({
      notePath: '04-Bilgi-Bankasi/Kargo-Entegrasyonu.md',
      title: 'Kargo Entegrasyonu',
      project: 'genel',
      content: '# Kargo Entegrasyonu\n\nYurtici Kargo API webhooklari 15 dakikada bir teslimat durumunu gunceller.',
    });

    // 1. Relevant prompt matches stored fact + note
    const hitRes = await fetch(`${base}/api/memory/match-prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Iyzico odeme akisi ve Yurtici Kargo webhooklarini guncelle' }),
    });
    assert.equal(hitRes.status, 200);
    const hit = await hitRes.json();
    assert.equal(hit.matched, true);
    assert.ok(hit.matchCount >= 2);
    assert.ok(hit.appendixText.includes('[OmniBase Hafıza Bağlamı'));
    assert.ok(hit.appendixText.includes('3D Secure'));
    assert.ok(hit.appendixText.includes('Yurtici Kargo'));

    // 2. Casual greeting must NOT attach unrelated memory
    const greetRes = await fetch(`${base}/api/memory/match-prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Merhaba nasılsın?' }),
    });
    const greet = await greetRes.json();
    assert.equal(greet.matched, false);
    assert.equal(greet.appendixText, '');

    // 3. Secret / API key facts must NEVER leak into prompt appendix
    const secretRes = await fetch(`${base}/api/memory/match-prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'secret token api_key degerini kontrol et' }),
    });
    const secretMatch = await secretRes.json();
    assert.equal(secretMatch.appendixText.includes('sk-supersecrettoken'), false);

    // 4. Already-enriched prompt must not double-append
    const dupRes = await fetch(`${base}/api/memory/match-prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: `Iyzico kontrol\n\n---\n${hit.appendixText}` }),
    });
    const dup = await dupRes.json();
    assert.equal(dup.matched, false);
    assert.equal(dup.alreadyEnriched, true);

    // 5. Explicit platform recall ("GEMİNİDEN PROJE PLANI VE GANTT ŞEMASI sohbetini getir")
    //    must prioritize Gemini over Claude chats and return rich cleaned multi-turn content
    brain.ingestConversation({
      source: 'claude',
      externalId: 'claude:noise-1',
      title: 'Bilisim projeler dersi sinav calismasi',
      messages: [
        { role: 'user', content: 'Proje yonetimi sinavina calisalim' },
        { role: 'assistant', content: 'Kavramsal sistemler ve Gantt kavrami sinavda cikar.' },
      ],
    });
    brain.ingestConversation({
      source: 'gemini',
      externalId: 'gemini:gantt-real',
      title: 'Proje Planı ve Gantt Analizi - Google Gemini',
      messages: [
        { role: 'user', content: 'Şunu dediniz: gantt şeması hazırlayacağım\n\ngantt şeması hazırlayacağım' },
        { role: 'assistant', content: 'Kodu göster\nGemini şunu dedi:\n\nBayi Performans ve Telematik Analiz Platformu 82 iş günlük kritik yol ve Düzeltilmiş Proje Planı hazır.' },
      ],
    });

    const recallRes = await fetch(`${base}/api/memory/match-prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'GEMİNİDEN PROJE PLANI VE GANTT ŞEMASI sohbetini getir', maxChars: 4800 }),
    });
    const recall = await recallRes.json();
    assert.equal(recall.matched, true);
    assert.equal(recall.requestedSource, 'gemini');
    assert.equal(recall.isRecallIntent, true);
    assert.ok(recall.appendixText.includes('Bayi Performans ve Telematik Analiz Platformu'));
    assert.ok(recall.appendixText.includes('82 iş günlük'));
    assert.equal(recall.appendixText.includes('Gemini şunu dedi:'), false);
    assert.equal(recall.appendixText.includes('Kodu göster'), false);

    // 6. Cloud sync must strip repeated usr_<hex>: prefixes and never duplicate rows
    const { CloudSyncClient } = require('../server/cloud-sync');
    const sync = new CloudSyncClient(brain, { env: {} });
    sync.importSnapshot({
      conversations: [
        {
          id: 'usr_61738bb79405837e49a7:usr_61738bb79405837e49a7:conv_gemini_gemini-gantt-real',
          external_id: 'gemini:gantt-real',
          source_ai: 'gemini',
          title: 'Proje Planı ve Gantt Analizi',
          messages: [
            { role: 'user', content: 'gantt şeması hazırlayacağım' },
            { role: 'assistant', content: '82 iş günlük plan' },
          ],
        },
      ],
    });
    const prefixedCount = brain.db.prepare("SELECT COUNT(*) AS cnt FROM conversations WHERE id LIKE 'usr_%:%'").get().cnt;
    assert.equal(prefixedCount, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12. Dataset Hub: built-in datasets, QA extraction, custom CSV/snapshot storage, Excel (.xlsx), CSV, SQL, and JSONL exports', async () => {
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const server = createBrainServer(brain);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    brain.ingestConversation({
      source: 'claude',
      externalId: 'claude:ds-1',
      title: 'Veri Seti Mimarisi',
      accountEmail: 'ikinci.hesap@example.com',
      messages: [
        { role: 'user', content: 'Excel ve SQL export nasil yapilir?' },
        { role: 'assistant', content: 'OpenXML xlsx ve SQL dump ile. Token ornegi: sk-secretvalue1234567890abcd' },
      ],
    });
    brain.upsertFact({
      category: 'tercih',
      key: 'excel-formula-test',
      value: '=SUM(A1:A5) formulu calismamali',
      sourceAi: 'manual',
    });

    // 1. List built-in datasets
    const listRes = await fetch(`${base}/api/datasets`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.ok(listData.datasets.length >= 6);
    assert.ok(listData.datasets.some((d) => d.id === 'qa_pairs' && d.rowCount >= 1));

    // 2. Query QA pairs with secret masking enabled
    const qaRes = await fetch(`${base}/api/datasets/qa_pairs/rows?maskSecrets=1`);
    const qaData = await qaRes.json();
    assert.equal(qaData.filteredCount, 1);
    assert.equal(qaData.rows[0].instruction, 'Excel ve SQL export nasil yapilir?');
    assert.equal(qaData.rows[0].response.includes('sk-secretvalue'), false);
    assert.ok(qaData.rows[0].response.includes('[GIZLI]'));

    // 3. Export multi-sheet Excel (.xlsx) for ALL datasets
    const xlsxRes = await fetch(`${base}/api/datasets/all/export?format=xlsx&maskSecrets=1`);
    assert.equal(xlsxRes.status, 200);
    assert.ok(xlsxRes.headers.get('content-type').includes('spreadsheetml.sheet'));
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    assert.equal(xlsxBuf.subarray(0, 4).toString('hex'), '504b0304'); // Valid PKZIP OpenXML

    // 4. Export CSV with UTF-8 BOM + formula injection guard
    const csvRes = await fetch(`${base}/api/datasets/facts/export?format=csv&maskSecrets=1`);
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    assert.equal(csvBuf[0], 0xef);
    assert.equal(csvBuf[1], 0xbb);
    assert.equal(csvBuf[2], 0xbf);
    const csvText = csvBuf.toString('utf8');
    assert.ok(csvText.includes("'=SUM(A1:A5)"));

    // 5. Export SQL across SQLite, MySQL, PostgreSQL dialects
    for (const dialect of ['sqlite', 'mysql', 'postgres']) {
      const sqlRes = await fetch(`${base}/api/datasets/all/export?format=sql&dialect=${dialect}&maskSecrets=1`);
      assert.equal(sqlRes.status, 200);
      const sqlText = await sqlRes.text();
      assert.ok(sqlText.includes('CREATE TABLE IF NOT EXISTS'));
      assert.ok(sqlText.includes('INSERT INTO'));
      assert.ok(sqlText.includes('COMMIT;'));
      assert.equal(sqlText.includes('sk-secretvalue'), false);
    }

    // 6. Export Hugging Face JSONL
    const jsonlRes = await fetch(`${base}/api/datasets/qa_pairs/export?format=jsonl&maskSecrets=1`);
    const jsonlText = (await jsonlRes.text()).trim();
    const parsedLine = JSON.parse(jsonlText.split('\n')[0]);
    assert.equal(parsedLine.source, 'claude');

    // 7. Create & delete custom CSV dataset
    const createRes = await fetch(`${base}/api/datasets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Musteri Geri Bildirimleri',
        description: 'CSV iceriginden ayrıştırıldı',
        rawText: 'musteri,puan,yorum\nAyse,5,"Cok hizli calisiyor"\nMehmet,4,"Excel export harika"',
        formatHint: 'csv',
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.dataset.rowCount, 2);

    const customRowsRes = await fetch(`${base}/api/datasets/${encodeURIComponent(created.dataset.id)}/rows`);
    const customRows = await customRowsRes.json();
    assert.equal(customRows.rows[0].musteri, 'Ayse');

    const delRes = await fetch(`${base}/api/datasets/${encodeURIComponent(created.dataset.id)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('13. Antigravity MCP, non-destructive hooks/rules install, live auto-refresh, and hook runner contract', async () => {
  const tmpDir = createTempDir();
  const repoDir = path.join(tmpDir, 'sample-agy-repo');
  const fakeGlobalMcp = path.join(tmpDir, 'fake-gemini', 'mcp_config.json');
  fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
  fs.mkdirSync(path.dirname(fakeGlobalMcp), { recursive: true });

  // Seed sample PHP + JS project
  fs.writeFileSync(path.join(repoDir, 'index.php'), '<?php\nfunction bootApp() { return true; }\n', 'utf8');
  // Pre-existing Antigravity hook & global MCP & AGENTS.md must be preserved!
  fs.writeFileSync(path.join(repoDir, '.agents', 'hooks.json'), JSON.stringify({
    'existing-custom-hook': { enabled: true, SessionStart: [{ type: 'command', command: 'echo keep-me', timeout: 5 }] },
  }, null, 2), 'utf8');
  fs.writeFileSync(fakeGlobalMcp, JSON.stringify({
    mcpServers: {
      'deeprecall-local': { command: '/usr/bin/php', args: ['/tmp/dr.php'] },
    },
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Existing Project Rules\n- Keep this rule.\n', 'utf8');

  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  brain.startWatcher();
  const server = createBrainServer(brain);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const reg = brain.registerCodeProject({ name: 'SampleAgy', rootPath: repoDir });
    assert.equal(reg.project.fileCount, 2); // index.php + AGENTS.md (.agents/ ignored)

    // 1. Non-destructive integration install
    const inst = brain.installCodeProjectIntegration('sampleagy', {
      antigravityMcpConfigPath: fakeGlobalMcp,
    });
    assert.ok(inst.written.length >= 6);

    const hooksCfg = JSON.parse(fs.readFileSync(path.join(repoDir, '.agents', 'hooks.json'), 'utf8'));
    assert.ok(hooksCfg['existing-custom-hook'], 'Existing Antigravity hook must be preserved');
    assert.ok(hooksCfg['omnibase-memory'], 'omnibase-memory hook group must be installed');
    assert.equal(hooksCfg['omnibase-memory'].enabled, true);
    assert.ok(Array.isArray(hooksCfg['omnibase-memory'].SessionStart) && hooksCfg['omnibase-memory'].SessionStart.length === 1);
    assert.ok(Array.isArray(hooksCfg['omnibase-memory'].PreInvocation) && hooksCfg['omnibase-memory'].PreInvocation.length === 1);
    assert.ok(Array.isArray(hooksCfg['omnibase-memory'].PostToolUse) && hooksCfg['omnibase-memory'].PostToolUse.length === 1);

    const globalMcpCfg = JSON.parse(fs.readFileSync(fakeGlobalMcp, 'utf8'));
    assert.ok(globalMcpCfg.mcpServers['deeprecall-local'], 'Existing global MCP server must be preserved');
    assert.ok(globalMcpCfg.mcpServers.omnibase, 'omnibase must be added to global Antigravity MCP config');
    assert.equal(globalMcpCfg.mcpServers.omnibase.command, process.execPath);

    const agentsMd = fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('# Existing Project Rules'), 'Existing AGENTS.md content must be preserved');
    assert.ok(agentsMd.includes('<!-- OMNIBASE:START -->'), 'Managed OmniBase rule block must be appended');

    // 2. Create a brand-new PHP file WITHOUT manual re-index -> MCP auto-refresh must detect it!
    fs.writeFileSync(
      path.join(repoDir, 'paymentService.php'),
      '<?php\nclass PaymentGateway {\n  public function verifyWebhookSignature($payload) { return true; }\n}\n',
      'utf8'
    );

    const searchRpc = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: {
        name: 'code_search_symbols',
        arguments: { cwd: repoDir, query: 'verifyWebhookSignature', refresh: true },
      },
    });
    const searchText = searchRpc.result.content[0].text;
    assert.ok(searchText.includes('paymentService.php'), 'MCP code_search_symbols must auto-detect newly created code file');
    assert.ok(searchText.includes('verifyWebhookSignature'), 'MCP code_search_symbols must auto-extract newly created PHP symbol');

    // 3. Run real Antigravity hook script (session-start, pre-invocation, post-edit)
    const agyHookPath = path.resolve(__dirname, '..', 'antigravity-plugin', 'omnibase', 'hooks', 'omnibase-agy-hook.js');
    const runHook = (mode, stdinObj) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--no-warnings', agyHookPath, mode], {
        env: { ...process.env, OMNIBASE_PORT: String(port), OMNIBASE_ROOT: tmpDir },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d) => { err += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`Hook ${mode} exited ${code}: ${err}`));
        resolve(JSON.parse(out.trim() || '{}'));
      });
      child.stdin.end(JSON.stringify(stdinObj));
    });

    const ssOut = await runHook('session-start', { hookEventName: 'SessionStart', cwd: repoDir });
    assert.ok(Array.isArray(ssOut.injectSteps) && ssOut.injectSteps.length === 1);
    assert.ok(ssOut.injectSteps[0].systemMessage.systemMessage.includes('SampleAgy'));
    assert.ok(ssOut.injectSteps[0].systemMessage.systemMessage.includes('paymentService.php'));

    // Add another file and trigger post-edit hook -> must immediately re-index!
    fs.writeFileSync(path.join(repoDir, 'syncWorker.js'), 'function runDeltaSyncJob() { return 42; }\n', 'utf8');
    const peOut = await runHook('post-edit', {
      hookEventName: 'PostToolUse',
      cwd: repoDir,
      toolCall: { name: 'write_file', arguments: { Path: path.join(repoDir, 'syncWorker.js') } },
    });
    assert.deepEqual(peOut, {});

    const piOut = await runHook('pre-invocation', {
      hookEventName: 'PreInvocation',
      conversationId: `test-conv-${process.pid}-${Date.now()}`,
      cwd: repoDir,
      lastUserInput: 'runDeltaSyncJob fonksiyonunu kontrol et',
    });
    assert.ok(Array.isArray(piOut.injectSteps) && piOut.injectSteps.length === 1);
    assert.ok(piOut.injectSteps[0].systemMessage.systemMessage.includes('syncWorker.js'));
    assert.ok(piOut.injectSteps[0].systemMessage.systemMessage.includes('runDeltaSyncJob'));

    // 4. Explicit MCP code_reindex reflects file deletion
    fs.unlinkSync(path.join(repoDir, 'syncWorker.js'));
    const reindexRpc = handleMcpJsonRpc(brain, {
      jsonrpc: '2.0',
      id: 202,
      method: 'tools/call',
      params: { name: 'code_reindex', arguments: { cwd: repoDir } },
    });
    const reindexStats = JSON.parse(reindexRpc.result.content[0].text);
    assert.equal(reindexStats.removedCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 14. Document import (PDF, DOCX, TXT)
// ---------------------------------------------------------------------------
function buildTestPdf(objectBodies, extraTrailer = '') {
  let out = '%PDF-1.4\n';
  const offsets = [];
  objectBodies.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objectBodies.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objectBodies.length + 1} /Root 1 0 R ${extraTrailer}>>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function pdfStream(text) {
  const data = zlib.deflateSync(Buffer.from(text, 'latin1')).toString('latin1');
  return `<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n${data}\nendstream`;
}

function buildSamplePdf(extraTrailer = '') {
  // Page 1: simple font, WinAnsi + /Differences for Turkish letters; page 2: Type0 font with a ToUnicode CMap.
  const page1 = 'BT /F1 12 Tf 72 720 Td (Da\xf0 ve \xfeehir) Tj 0 -14 Td (Kap\xfd) Tj 0 -14 Td [(Hello) -300 (World)] TJ ET';
  const page2 = 'BT /F2 12 Tf 72 720 Td <000100020003> Tj ET';
  const cmap = [
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
    '1 begincodespacerange <0000> <FFFF> endcodespacerange',
    '2 beginbfchar <0001> <0130> <0002> <007A> endbfchar',
    '1 beginbfrange <0003> <0004> <00E7> endbfrange',
    'endcmap end end',
  ].join('\n');
  return buildTestPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>',
    '<< /Type /Page /Parent 2 0 R /Contents 8 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [240 /gbreve 253 /dotlessi 254 /scedilla] >> >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [9 0 R] /ToUnicode 10 0 R >>',
    pdfStream(page1),
    pdfStream(page2),
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /DW 1000 >>',
    pdfStream(cmap),
  ], extraTrailer);
}

function buildSampleDocx() {
  const { createZipBuffer } = require('../scripts/build-downloads');
  const styles = '<?xml version="1.0"?><w:styles xmlns:w="w"><w:style w:type="paragraph" w:styleId="Balk1"><w:name w:val="heading 1"/></w:style></w:styles>';
  const doc = [
    '<?xml version="1.0"?><w:document xmlns:w="w"><w:body>',
    '<w:p><w:pPr><w:pStyle w:val="Balk1"/></w:pPr><w:r><w:t>Yöntem</w:t></w:r></w:p>',
    '<w:p><w:r><w:t xml:space="preserve">SQLite &amp; Node </w:t></w:r><w:r><w:t>seçildi.</w:t></w:r></w:p>',
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Birinci madde</w:t></w:r></w:p>',
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Aşama</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Süre</w:t></w:r></w:p></w:tc></w:tr>',
    '<w:tr><w:tc><w:p><w:r><w:t>Literatür</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>3 ay</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    '</w:body></w:document>',
  ].join('');
  return createZipBuffer([
    { name: 'word/document.xml', data: Buffer.from(doc, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(styles, 'utf8') },
  ]);
}

test('14. Document import: PDF (simple + ToUnicode fonts), DOCX to Markdown, legacy TXT, duplicates and errors', async () => {
  const { extractDocumentText } = require('../server/documents');

  const pdf = extractDocumentText({ buffer: buildSamplePdf(), filename: 'ornek.pdf' });
  assert.equal(pdf.kind, 'pdf');
  assert.equal(pdf.pages, 2);
  assert.ok(pdf.text.includes('Dağ ve şehir\nKapı\nHello World'), pdf.text);
  assert.ok(pdf.text.includes('<!-- page 2 -->\nİzç'), pdf.text);

  assert.throws(() => extractDocumentText({ buffer: buildSamplePdf('/Encrypt 11 0 R '), filename: 'kilitli.pdf' }), { code: 'encrypted' });
  assert.throws(() => extractDocumentText({ buffer: Buffer.from('not a pdf'), filename: 'x.pdf' }), { code: 'invalid' });
  assert.throws(() => extractDocumentText({ buffer: Buffer.from('a'), filename: 'x.exe' }), { code: 'unsupported' });

  const docx = extractDocumentText({ buffer: buildSampleDocx(), filename: 'tez.docx' });
  assert.equal(docx.text, '## Yöntem\n\nSQLite & Node seçildi.\n\n- Birinci madde\n\n| Aşama | Süre |\n| --- | --- |\n| Literatür | 3 ay |');

  // Windows-1254 (Turkish) text falls back cleanly when it is not valid UTF-8
  const txt = extractDocumentText({ buffer: Buffer.from([0xde, 0x69, 0xfe, 0x6c, 0x69]), filename: 'eski.txt' });
  assert.equal(txt.text, 'Şişli');

  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  try {
    const first = brain.importDocument({ filename: 'Tez Planı.pdf', buffer: buildSamplePdf() });
    assert.equal(first.duplicate, false);
    assert.equal(first.note.path, '04-Bilgi-Bankasi/Belgeler/tez-plani-pdf.md');
    assert.equal(first.note.title, 'Tez Planı');
    assert.ok(first.note.content.includes('Dağ ve şehir'));

    const again = brain.importDocument({ filename: 'Tez Planı.pdf', buffer: buildSamplePdf() });
    assert.equal(again.duplicate, true);

    // Same name, different type: separate note
    const word = brain.importDocument({ filename: 'Tez Planı.docx', buffer: buildSampleDocx(), project: 'Ortak Beyin Sistemi' });
    assert.equal(word.note.path, '02-Projeler/ortak-beyin-sistemi/Belgeler/tez-plani-docx.md');

    const hits = brain.hybridSearch({ query: 'Literatür', limit: 5 });
    assert.ok(hits.notes.some((n) => n.path === word.note.path));

    assert.throws(
      () => brain.importDocument({ filename: 'bos.pdf', buffer: buildTestPdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R >>']) }),
      { code: 'no-text' }
    );
  } finally {
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 15. Meaning-based search (Ollama embeddings, mocked)
// ---------------------------------------------------------------------------
function createMockOllama() {
  // Each concept is one dimension; words that mean the same thing share it.
  const concepts = [
    ['veritabanı', 'database', 'sqlite', 'postgres'],
    ['kedi', 'cat', 'pamuk'],
    ['hava', 'weather', 'yağmur'],
  ];
  const embedOne = (text) => {
    const words = String(text).toLocaleLowerCase('tr').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const vec = concepts.map((group) => words.filter((w) => group.some((c) => w.startsWith(c))).length);
    vec.push(0.1);
    return vec;
  };
  const mock = {
    calls: 0,
    embeddedTexts: 0,
    down: false,
    async fetchImpl(url, init) {
      if (mock.down) throw new TypeError('fetch failed');
      mock.calls += 1;
      const body = JSON.parse(init.body);
      assert.ok(url.endsWith('/api/embed'));
      mock.embeddedTexts += body.input.length;
      return { ok: true, status: 200, json: async () => ({ embeddings: body.input.map(embedOne) }) };
    },
  };
  return mock;
}

test('15. Meaning-based search: indexes notes and facts, finds by meaning, re-embeds only changes, falls back without Ollama', async () => {
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir, seedDefaults: false });
  brain.init();
  const mock = createMockOllama();
  brain.semantic.fetchImpl = mock.fetchImpl;
  try {
    brain.saveNote({ title: 'Teknik Karar', content: '# Teknik Karar\n\nProjede SQLite seçildi, kurulum gerektirmiyor.' });
    brain.saveNote({ title: 'Evcil Hayvan', content: '# Evcil Hayvan\n\nPamuk bütün gün uyuyor.' });
    brain.upsertFact({ category: 'teknik', key: 'sunucu-tercihi', value: 'Postgres kullanılmayacak' });

    // Off by default: plain keyword search, no Ollama calls
    const off = await brain.semantic.searchHybrid({ query: 'veritabanı kararı' });
    assert.equal(off.semantic, false);
    assert.equal(mock.calls, 0);

    brain.semantic.configure({ enabled: true });
    let status = await brain.semantic.indexPending();
    assert.equal(status.ready, true);
    assert.equal(status.indexedItems, status.totalItems);
    assert.ok(status.indexedItems >= 3);

    const res = await brain.semantic.searchHybrid({ query: 'veritabanı kararı' });
    assert.equal(res.semantic, true);
    assert.equal(res.notes[0].title, 'Teknik Karar');
    assert.equal(res.notes[0].matchedBy, 'meaning');
    assert.ok(!res.notes.some((n) => n.title === 'Evcil Hayvan'));
    assert.ok(res.facts.some((f) => f.fact_key === 'sunucu-tercihi' && f.matchedBy === 'meaning'));

    // Only the changed note is embedded again
    const before = mock.embeddedTexts;
    brain.saveNote({ notePath: '04-Bilgi-Bankasi/evcil-hayvan.md', title: 'Evcil Hayvan', content: '# Evcil Hayvan\n\nKedi yağmurda dışarı çıkmadı.' });
    status = await brain.semantic.indexPending();
    assert.equal(mock.embeddedTexts - before, 1);
    const weather = await brain.semantic.searchHybrid({ query: 'hava durumu' });
    assert.equal(weather.notes[0].title, 'Evcil Hayvan');

    // MCP brain_search goes through meaning-based search when it is ready
    const rpc = await handleMcpJsonRpc(brain, {
      jsonrpc: '2.0', id: 9, method: 'tools/call',
      params: { name: 'brain_search', arguments: { query: 'database' } },
    });
    const mcpHits = JSON.parse(rpc.result.content[0].text);
    assert.equal(mcpHits.semantic, true);
    assert.equal(mcpHits.notes[0].title, 'Teknik Karar');

    // Ollama stops: search still answers with keyword results and says why
    mock.down = true;
    const fallback = await brain.semantic.searchHybrid({ query: 'SQLite' });
    assert.equal(fallback.semantic, false);
    assert.match(fallback.semanticError, /not reachable/);
    assert.equal(fallback.notes[0].title, 'Teknik Karar');

    // Changing the model drops old vectors
    mock.down = false;
    status = brain.semantic.configure({ model: 'nomic-embed-text' });
    assert.equal(status.indexedChunks, 0);
  } finally {
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 16. End-to-end encrypted cloud backup
// ---------------------------------------------------------------------------
function createFakeCloud() {
  // Minimal stand-in for hosting-php/api.php sync routes, with the same encryption rules.
  const cloud = { meta: null, rows: { projects: new Map(), notes: new Map(), facts: new Map(), conversations: new Map(), codeDecisions: new Map(), codeCheckpoints: new Map() } };
  const keyOf = { projects: 'slug', notes: 'rel_path', facts: 'id', conversations: 'id', codeDecisions: 'id', codeCheckpoints: 'id' };
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
  cloud.fetchImpl = async (url, init = {}) => {
    const route = new URL(url).searchParams.get('route');
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : {};
    if (route === 'sync/e2e' && method === 'GET') return reply(200, { ok: true, e2e: cloud.meta });
    if (route === 'sync/e2e' && method === 'POST') {
      if (cloud.meta) return reply(409, { ok: false, code: 'e2e-exists', error: 'exists' });
      cloud.meta = { v: 1, salt: body.salt, iterations: body.iterations, check: body.check };
      return reply(200, { ok: true, e2e: cloud.meta });
    }
    if (route === 'sync/e2e' && method === 'DELETE') { cloud.meta = null; return reply(200, { ok: true }); }
    if (route === 'sync/push') {
      if (cloud.meta && body.e2e !== true) return reply(409, { ok: false, code: 'e2e-locked', error: 'encrypted vault' });
      if (!cloud.meta && body.e2e === true) return reply(409, { ok: false, code: 'e2e-mismatch', error: 'not set up' });
      for (const [name, map] of Object.entries(cloud.rows)) {
        for (const item of body[name] || []) map.set(item[keyOf[name]], item);
      }
      return reply(200, { ok: true, counts: {} });
    }
    if (route === 'sync/pull') {
      const out = { ok: true, e2e: cloud.meta };
      for (const [name, map] of Object.entries(cloud.rows)) out[name] = [...map.values()];
      return reply(200, out);
    }
    return reply(404, { ok: false, error: 'Endpoint bulunamadı' });
  };
  return cloud;
}

test('16. End-to-end encryption: same code on web and desktop, nothing readable in the cloud, unlock on a second device, turn off', async () => {
  const e2e = require('../server/e2e');
  const { CloudSyncClient } = require('../server/cloud-sync');

  // The web vault loads a byte-for-byte copy of the module
  assert.equal(
    fs.readFileSync(path.join(__dirname, '..', 'hosting-php', 'e2e.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'server', 'e2e.js'), 'utf8')
  );

  // Known-answer check of the key derivation (PBKDF2-SHA256), so a change of algorithm cannot slip in
  const kat = await e2e.deriveKey('parola', Buffer.from('0123456789abcdef').toString('base64'), 1000);
  const expected = require('node:crypto').pbkdf2Sync('parola', '0123456789abcdef', 1000, 32, 'sha256').toString('base64');
  assert.equal(kat, expected);

  const salt = e2e.newSalt();
  const key = await e2e.deriveKey('uzun-bir-parola', salt, 1000);
  const sealed = await e2e.encryptString(key, 'Türkçe metin ğüşıöç');
  assert.ok(sealed.startsWith('obenc:v1:'));
  assert.equal(await e2e.decryptString(key, sealed), 'Türkçe metin ğüşıöç');
  const other = await e2e.deriveKey('baska-parola-xx', salt, 1000);
  await assert.rejects(() => e2e.decryptString(other, sealed), { code: 'e2e-bad-key' });
  assert.equal(e2e.clampUtf8('ş'.repeat(400), 300).length <= 300, true);

  const cloud = createFakeCloud();
  const dirs = [createTempDir(), createTempDir()];
  const [brainA, brainB] = dirs.map((d) => { const b = new BrainEngine({ rootDir: d, seedDefaults: false }); b.init(); return b; });
  const [a, b] = [brainA, brainB].map((brain) => {
    const cs = new CloudSyncClient(brain, { env: {}, fetchImpl: cloud.fetchImpl });
    cs.configure({ url: 'https://vault.test/api.php', token: 't', autoSync: false });
    return cs;
  });
  try {
    brainA.saveNote({ title: 'Gizli Plan', content: '# Gizli Plan\n\nProje kodu MAVİ-KUŞ.' });
    brainA.upsertFact({ category: 'kisisel', key: 'dogum-gunu', value: 'Doğum günüm 3 Mart' });

    await assert.rejects(() => a.enableEncryption('kisa'), { code: 'e2e-weak' });
    const on = await a.enableEncryption('uzun-bir-parola-2026');
    assert.equal(on.status.encryption, true);
    const stored = JSON.stringify([...cloud.rows.notes.values(), ...cloud.rows.facts.values()]);
    for (const secret of ['MAVİ-KUŞ', 'Gizli Plan', 'Doğum günüm']) assert.ok(!stored.includes(secret), secret);
    assert.ok(cloud.rows.notes.get('04-Bilgi-Bankasi/gizli-plan.md').content_hash.match(/^[0-9a-f]{64}$/));

    // Second device: locked until the right passphrase, never uploads plaintext
    await assert.rejects(() => b.pullBackup(), { code: 'e2e-locked' });
    await assert.rejects(() => b.pushBackup(), { code: 'e2e-locked' });
    await assert.rejects(() => b.enableEncryption('baska-bir-parola-99'), { code: 'e2e-exists' });
    await assert.rejects(() => b.unlockEncryption('yanlis-parola-0000'), { code: 'e2e-wrong-passphrase' });
    await b.unlockEncryption('uzun-bir-parola-2026');
    assert.ok(brainB.readNote('04-Bilgi-Bankasi/gizli-plan.md').content.includes('MAVİ-KUŞ'));
    assert.deepEqual(brainB.listFacts({}).map((f) => f.fact_value), ['Doğum günüm 3 Mart']);
    assert.equal(b.getStatus().encryption, true);
    assert.ok(!JSON.stringify(b.getStatus()).includes('uzun-bir-parola'));

    // Turn off: readable again; the other device notices
    await a.disableEncryption();
    assert.equal(cloud.meta, null);
    assert.ok(cloud.rows.notes.get('04-Bilgi-Bankasi/gizli-plan.md').content.includes('MAVİ-KUŞ'));
    await assert.rejects(() => b.pullBackup(), { code: 'e2e-mismatch' });
  } finally {
    brainA.stop();
    brainB.stop();
    dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  }
});

test('17. Captured chats drop button/icon text (content_copy, Düzenle, ...) and old chats are repaired once', () => {
  const { stripUiNoise, UI_ICON_TOKENS, UI_BUTTON_LABELS } = require('../server/chat-noise');

  // Gemini user and model turns as innerText reads them
  assert.equal(stripUiNoise('selamın aleyküm\n\ncontent_copy\nedit'), 'selamın aleyküm');
  assert.equal(
    stripUiNoise('Aleyküm selam! Nasılsın?\n\nthumb_up\nthumb_down\nrefresh\ncontent_copy\nmore_horiz'),
    'Aleyküm selam! Nasılsın?'
  );
  // Copy button inside a code block goes; code and prose mentioning "edit" stay
  assert.equal(stripUiNoise('Kod:\nPython\ncontent_copy\nprint("edit")\nedit komutunu kullan.'), 'Kod:\nPython\nprint("edit")\nedit komutunu kullan.');
  // A lone ordinary word at the end is kept; two labels in a row are not
  assert.equal(stripUiNoise('Dosyayı nasıl açarım?\nedit'), 'Dosyayı nasıl açarım?\nedit');
  assert.equal(stripUiNoise('Merhaba\nKopyala\nDüzenle'), 'Merhaba');
  // Texts read from the page's own buttons go anywhere
  assert.equal(stripUiNoise('a\nCopy code\nb', { extraNoise: ['Copy code'] }), 'a\nb');

  // The extension carries the same lists
  const contentJs = fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf8');
  const readList = (name) => {
    const m = contentJs.match(new RegExp(`const ${name} = (\\[[\\s\\S]*?\\]);`));
    assert.ok(m, `${name} missing in extension/content.js`);
    return new Function(`return ${m[1]};`)();
  };
  assert.deepEqual(readList('UI_ICON_TOKENS'), UI_ICON_TOKENS);
  assert.deepEqual(readList('UI_BUTTON_LABELS'), UI_BUTTON_LABELS);

  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir, seedDefaults: false });
  brain.init();
  try {
    // New captures are stored clean
    const res = brain.ingestConversation({
      source: 'gemini',
      externalId: 'gemini:noise-1',
      title: 'Selamlaşma',
      messages: [
        { role: 'user', content: 'selamın aleyküm\ncontent_copy\nedit' },
        { role: 'assistant', content: 'Aleyküm selam!\nthumb_up\nthumb_down\nrefresh\ncontent_copy\nmore_horiz' },
        { role: 'assistant', content: 'content_copy\nmore_horiz' }, // nothing left: dropped
      ],
    });
    const conv = brain.getConversation(res.conversation ? res.conversation.id : 'conv_gemini_gemini-noise-1');
    assert.deepEqual(conv.messages.map((m) => m.content), ['selamın aleyküm', 'Aleyküm selam!']);
    const note = fs.readFileSync(path.join(brain.vaultDir, conv.note_path), 'utf8');
    assert.equal(/content_copy|thumb_up|more_horiz/.test(note), false);

    // Chats stored before the filter existed are repaired once at startup
    brain.db.prepare("UPDATE messages SET content = content || char(10) || 'content_copy' || char(10) || 'edit' WHERE conversation_id = ?").run(conv.id);
    const notePath = path.join(brain.vaultDir, conv.note_path);
    fs.writeFileSync(notePath, fs.readFileSync(notePath, 'utf8').replace('Aleyküm selam!', 'Aleyküm selam!\ncontent_copy\nedit'), 'utf8');
    const marker = path.join(brain.dataDir, 'ui-noise-clean-v2.done');
    assert.ok(fs.existsSync(marker), 'first start writes the marker');
    fs.rmSync(marker);
    assert.equal(brain._cleanStoredUiNoiseOnce(), 1);
    const repaired = brain.getConversation(conv.id);
    assert.deepEqual(repaired.messages.map((m) => m.content), ['selamın aleyküm', 'Aleyküm selam!']);
    assert.equal(repaired.note_path, conv.note_path, 'same note file');
    assert.equal(/content_copy/.test(fs.readFileSync(notePath, 'utf8')), false);
    assert.equal(brain._cleanStoredUiNoiseOnce(), 0, 'runs only once');
  } finally {
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('18. Documents attached in a chat become notes linked from the chat note, and the link survives re-syncs', () => {
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir, seedDefaults: false });
  brain.init();
  try {
    const doc = brain.importDocument({ filename: 'DeepRecall Sunumu.pdf', buffer: buildSamplePdf(), capturedFrom: 'gemini' });
    assert.equal(doc.duplicate, false);
    const docNote = fs.readFileSync(path.join(brain.vaultDir, doc.note.path), 'utf8');
    assert.ok(docNote.includes('captured_from: gemini'));
    assert.ok(docNote.includes('Gemini sohbetine eklendi'));
    assert.ok(docNote.includes('Hello World'), 'document text is in the note');

    const base = {
      source: 'gemini',
      externalId: 'gemini:attach-1',
      title: 'Sunum hakkında',
      messages: [
        { role: 'user', content: 'Bu sunumu özetler misin?' },
        { role: 'assistant', content: 'Elbette, sunum üç bölümden oluşuyor.' },
      ],
    };
    // Unknown or missing paths are ignored
    const first = brain.ingestConversation({ ...base, attachments: [doc.note.path, '04-Bilgi-Bankasi/Belgeler/yok.md', '../dışarı.md'] });
    const convId = first.conversation ? first.conversation.id : 'conv_gemini_gemini-attach-1';
    let conv = brain.getConversation(convId);
    assert.deepEqual(JSON.parse(conv.attachments_json), [doc.note.path]);
    const notePath = path.join(brain.vaultDir, conv.note_path);
    let chatNote = fs.readFileSync(notePath, 'utf8');
    const linkTarget = doc.note.path.replace(/\.md$/, '');
    assert.ok(chatNote.includes('## Ekli Belgeler'));
    assert.ok(chatNote.includes(`[[${linkTarget}|DeepRecall Sunumu]]`), chatNote);

    // The document note gets a backlink from the chat
    const linkRow = brain.db.prepare('SELECT target_path FROM links WHERE source_path = ? AND target_name = ?').get(conv.note_path, linkTarget);
    assert.equal(linkRow && linkRow.target_path, doc.note.path);

    // A later live sync without attachments keeps the section
    brain.ingestConversation({ ...base, messages: [...base.messages, { role: 'user', content: 'Teşekkürler' }] });
    conv = brain.getConversation(convId);
    assert.deepEqual(JSON.parse(conv.attachments_json), [doc.note.path]);
    chatNote = fs.readFileSync(notePath, 'utf8');
    assert.ok(chatNote.includes(`[[${linkTarget}|DeepRecall Sunumu]]`));
    assert.ok(chatNote.includes('Teşekkürler'));

    // The same file attached again is a duplicate, not a second note
    assert.equal(brain.importDocument({ filename: 'DeepRecall Sunumu.pdf', buffer: buildSamplePdf(), capturedFrom: 'gemini' }).duplicate, true);
    // Unknown sites are not recorded
    const other = brain.importDocument({ filename: 'not.txt', buffer: Buffer.from('Merhaba dünya'), capturedFrom: 'evil' });
    assert.equal(fs.readFileSync(path.join(brain.vaultDir, other.note.path), 'utf8').includes('captured_from'), false);
  } finally {
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('19. Connected account shows the Google name and picture, cached locally; a revoked token is flagged', async () => {
  const { CloudSyncClient } = require('../server/cloud-sync');
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const png = fs.readFileSync(path.join(__dirname, '..', 'public', 'icon-32.png'));
  const calls = [];
  let tokenValid = true;
  let avatarUrl = 'https://lh3.googleusercontent.com/a/abc=s96-c';
  const fetchImpl = async (url, opts = {}) => {
    calls.push(String(url));
    if (String(url).includes('route=auth/status')) {
      assert.equal(opts.headers.Authorization, 'Bearer ob_sync_profile_123');
      const body = tokenValid
        ? { ok: true, authenticated: true, user: { email: 'ayse@gmail.com', name: 'Ayşe Yılmaz', avatar_url: avatarUrl, provider: 'google' } }
        : { ok: true, authenticated: false, user: null };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (String(url).startsWith('https://lh3.googleusercontent.com/')) return new Response(png, { status: 200 });
    throw new Error(`unexpected fetch ${url}`);
  };
  const cloudSync = new CloudSyncClient(brain, { env: {}, fetchImpl });
  const server = createBrainServer(brain, { cloudSync });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Not linked: no profile request, no picture
    assert.equal((await cloudSync.refreshProfile()).configured, false);
    assert.equal(calls.length, 0);
    assert.equal((await fetch(`${base}/api/cloud-sync/avatar`)).status, 404);

    cloudSync.configure({ url: 'https://omnibase.com.tr', token: 'ob_sync_profile_123', autoSync: false });
    const res = await fetch(`${base}/api/cloud-sync/profile`, { method: 'POST' });
    const { status } = await res.json();
    assert.equal(status.accountName, 'Ayşe Yılmaz');
    assert.equal(status.accountEmail, 'ayse@gmail.com');
    assert.equal(status.accountProvider, 'google');
    assert.equal(status.accountAvatar, true);
    assert.equal(status.accountValid, true);
    assert.ok(status.accountCheckedAt);

    const img = await fetch(`${base}/api/cloud-sync/avatar`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.ok(Buffer.from(await img.arrayBuffer()).equals(png));

    // Same picture: not downloaded again; survives a restart (config + cached file)
    const avatarFetches = () => calls.filter((u) => u.includes('googleusercontent')).length;
    await cloudSync.refreshProfile();
    assert.equal(avatarFetches(), 1);
    const reloaded = new CloudSyncClient(brain, { env: {}, fetchImpl });
    assert.equal(reloaded.getStatus().accountName, 'Ayşe Yılmaz');
    assert.equal(reloaded.getStatus().accountAvatar, true);

    // Pictures from anywhere but Google's image host are refused
    avatarUrl = 'http://169.254.169.254/latest/meta-data';
    await cloudSync.refreshProfile();
    assert.equal(cloudSync.getStatus().accountAvatar, false);
    assert.ok(!calls.some((u) => u.includes('169.254')));

    // Token revoked on the site: still configured, but flagged so the app asks to connect again
    tokenValid = false;
    await cloudSync.refreshProfile();
    assert.equal(cloudSync.getStatus().accountValid, false);
    assert.equal(cloudSync.getStatus().configured, true);

    // A different token is another account: the old name is forgotten
    cloudSync.configure({ token: 'ob_sync_other_456' });
    assert.equal(cloudSync.getStatus().accountName, null);
    assert.equal(cloudSync.getStatus().accountValid, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cloudSync.stop();
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('20. Web Clipper, Daily Digest & Open Tasks toggle, and In-App Auto-Updater check', async () => {
  const { AppUpdater } = require('../server/updater');
  const tmpDir = createTempDir();
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();

  const crypto = require('node:crypto');
  const { signManifest } = require('../server/update-signature');
  const keys = crypto.generateKeyPairSync('ed25519');
  const mockManifestFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      const manifest = {
        version: '1.2.0',
        builtAt: new Date(Date.now() + 60000).toISOString(),
        platforms: {
          windows: {
            filename: 'OmniBase-Setup.exe',
            sha256: 'c'.repeat(64),
            appZipFilename: 'OmniBase-Windows-App.zip',
            appZipSha256: 'a'.repeat(64),
            installCommand: 'irm https://omnibase.com.tr/install-win.ps1 | iex',
          },
          mac: {
            filename: 'OmniBase-macOS.zip',
            sha256: 'b'.repeat(64),
            installCommand: 'curl -fsSL https://omnibase.com.tr/install-mac.sh | bash',
          },
        },
      };
      return { ...manifest, signature: signManifest(manifest, keys.privateKey.export({ type: 'pkcs8', format: 'pem' })) };
    },
  });

  const updater = new AppUpdater({
    rootDir: tmpDir,
    manifestUrl: 'https://omnibase.com.tr/downloads/manifest.json',
    fetchImpl: mockManifestFetch,
    trustedKeys: [keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')],
  });

  const server = createBrainServer(brain, { updater });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const clipRes = await fetch(`${base}/api/clip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://example.com/ai-memory-guide',
        title: 'AI Memory Architecture Guide',
        text: 'Long-term memory keeps context concise.\n\n- [ ] Test web clipper digest integration',
        siteName: 'Example Docs',
      }),
    });
    assert.equal(clipRes.status, 200);
    const clipped = await clipRes.json();
    assert.equal(clipped.ok, true);
    assert.ok(clipped.path.startsWith('04-Bilgi-Bankasi/Web-Kayitlari/'));

    const digRes = await fetch(`${base}/api/digest?days=7`);
    assert.equal(digRes.status, 200);
    const digest = await digRes.json();
    assert.ok(digest.openTasks.some((t) => t.text === 'Test web clipper digest integration'));
    assert.ok(digest.recentNotes.some((n) => n.path === clipped.path && n.isWebClip === true));

    const togRes = await fetch(`${base}/api/digest/toggle-task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: clipped.path,
        text: 'Test web clipper digest integration',
        done: true,
      }),
    });
    assert.equal(togRes.status, 200);
    const updatedNote = brain.readNote(clipped.path);
    assert.ok(updatedNote.content.includes('- [x] Test web clipper digest integration'));

    const updRes = await fetch(`${base}/api/app/update-check?force=1`);
    assert.equal(updRes.status, 200);
    const upd = await updRes.json();
    assert.equal(upd.ok, true);
    assert.equal(upd.available, true);
    assert.equal(upd.latestVersion, '1.2.0');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Codex setup keeps the user\'s own .codex settings and its hooks answer in the Codex format', async () => {
  const { mergeCodexMcpToml, mergeCodexHooks, shellCommand } = require('../server/codex-setup');
  const entry = { command: 'C:\\Program Files\\node.exe', args: ['--no-warnings', 'C:\\a "b"\\mcp.js'], env: { OMNIBASE_PORT: '3847' } };

  // The user's tables, comments, tool approvals and extra keys survive; ours are refreshed in place
  const mine = [
    'model = "gpt-x" # my model',
    'notes = """',
    '[mcp_servers.omnibase]',
    '"""',
    '',
    '[mcp_servers.omnibase]',
    'command = "old"',
    'args = [',
    '  "a]", # old',
    '',
    '  "b",',
    ']',
    'enabled = false',
    '',
    '[mcp_servers.omnibase.tools.code_get_brief]',
    'approval_mode = "approve"',
    '',
    '# other server',
    '[mcp_servers."other.one"]',
    'command = "other"',
    '',
  ].join('\r\n');
  const once = mergeCodexMcpToml(mine, entry);
  assert.equal(mergeCodexMcpToml(once, entry), once, 'installing twice changes nothing');
  assert.equal(once.split('[mcp_servers.omnibase]').length, 3, 'one real table plus the one inside the text');
  for (const kept of ['model = "gpt-x" # my model', 'enabled = false', 'approval_mode = "approve"', '# other server\n[mcp_servers."other.one"]\ncommand = "other"']) {
    assert.ok(once.includes(kept), kept);
  }
  assert.ok(!once.includes('"old"') && !once.includes('"b",'));
  assert.ok(once.includes('command = "C:\\\\Program Files\\\\node.exe"'));
  assert.ok(once.includes('args = ["--no-warnings", "C:\\\\a \\"b\\"\\\\mcp.js"]'));
  assert.ok(once.includes('[mcp_servers.omnibase.env]\nOMNIBASE_PORT = "3847"'));
  // A table cannot be added to these forms without making the file invalid
  assert.equal(mergeCodexMcpToml('mcp_servers = { a = { command = "x" } }\n', entry), null);
  assert.equal(mergeCodexMcpToml('[mcp_servers]\nomnibase = { command = "x" }\n', entry), null);

  // A hook of the user next to ours is kept, and ours is not added twice
  const own = { type: 'command', command: 'my-check' };
  const hooks = mergeCodexHooks({ hooks: { PreCompact: [{ matcher: 'auto', hooks: [own, { type: 'command', command: 'node old/omnibase-hook.js pre-compact codex' }] }], Stop: [{ hooks: [own] }] } }, (mode) => `node omnibase-hook.js ${mode} codex`);
  assert.deepEqual(hooks.hooks.PreCompact[0], { matcher: 'auto', hooks: [own] });
  assert.equal(hooks.hooks.PreCompact.length, 2);
  assert.deepEqual(hooks.hooks.Stop, [{ hooks: [own] }]);
  const again = JSON.stringify(hooks);
  assert.equal(JSON.stringify(mergeCodexHooks(JSON.parse(again), (mode) => `node omnibase-hook.js ${mode} codex`)), again);

  // Codex runs hooks with PowerShell on Windows: without "&" a quoted program is only printed
  assert.equal(shellCommand(['C:\\Program Files\\node.exe', "C:\\O'Neil $x\\h.js", 'pre-compact'], 'win32'), "& 'C:\\Program Files\\node.exe' 'C:\\O''Neil $x\\h.js' 'pre-compact'");
  assert.equal(shellCommand(['/opt/my node', "/it's/h.js"], 'darwin'), "'/opt/my node' '/it'\\''s/h.js'");

  // The installed hook script, run the way Codex runs it, against a live server
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibase-codex-'));
  const repo = path.join(tmpDir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'pay.js'), 'function chargeCard() { return 1; }\n');
  const brain = new BrainEngine({ rootDir: tmpDir });
  brain.init();
  const server = createBrainServer(brain);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const slug = brain.registerCodeProject({ name: 'CodexRepo', rootPath: repo }).project.slug;
    brain.indexCodeProject(slug);
    const script = path.resolve(__dirname, '..', 'claude-code-plugin', 'hooks', 'omnibase-hook.js');
    const run = (mode, input) => new Promise((resolve, reject) => {
      const command = shellCommand([process.execPath, '--no-warnings', script, mode, 'codex']);
      const [shell, args] = process.platform === 'win32'
        ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]]
        : ['/bin/sh', ['-c', command]];
      const child = spawn(shell, args, {
        env: { ...process.env, OMNIBASE_PORT: String(server.address().port) },
      });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', reject);
      child.on('close', () => resolve(out));
      child.stdin.end(JSON.stringify({ cwd: repo, ...input }));
    });
    const start = JSON.parse(await run('session-start', { source: 'startup' }));
    assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.ok(start.hookSpecificOutput.additionalContext.includes('CodexRepo'));
    await run('pre-compact', { trigger: 'auto' });
    assert.equal(brain.listCodeCheckpoints(slug)[0].sourceTool, 'codex');
    assert.equal(await run('post-edit', { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch' } }), '');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
