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
    assert.equal(chatgptRes.status, 200);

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
    const inst = brain.installCodeProjectIntegration('sample-saas');
    assert.equal(inst.written.length, 3);
    assert.ok(fs.existsSync(path.join(sampleRepo, '.mcp.json')));
    assert.ok(fs.existsSync(path.join(sampleRepo, '.claude', 'settings.local.json')));
    assert.ok(fs.existsSync(path.join(sampleRepo, '.agents', 'skills', 'omnibase-code-memory', 'SKILL.md')));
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
  } finally {
    await new Promise((resolve) => server.close(resolve));
    brain.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
