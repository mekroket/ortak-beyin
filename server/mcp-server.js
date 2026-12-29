'use strict';

const path = require('node:path');
const http = require('node:http');
const readline = require('node:readline');
const { BrainEngine } = require('./brain');

// Used when the AI does not say which tool it is; the Codex setup sets it to "codex"
const DEFAULT_SOURCE_TOOL = process.env.OMNIBASE_SOURCE_TOOL || 'claude-code';

function notifyLocalUi(payload) {
  try {
    const body = JSON.stringify(payload || { type: 'mcp-update' });
    const port = Number(process.env.OMNIBASE_PORT || process.env.PORT || 3847);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/internal/ping',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 200,
    }, (res) => { res.resume(); });
    req.on('error', () => {});
    req.on('timeout', () => req.destroy());
    req.write(body);
    req.end();
  } catch {
    // ignore if desktop UI server is not running
  }
}

const MCP_TOOLS = [
  {
    name: 'brain_get_context',
    description: 'OmniBase (Obsidian Vault) hafızasından kullanıcı profili, aktif projeler, ilgili notlar ve son sohbetlerden oluşan kompakt bağlam paketini getirir.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Odaklanılacak proje slug adı (varsayılan: all)' },
        query: { type: 'string', description: 'Ek ilgili notları getirmek için konu/arama sorgusu' },
        maxChars: { type: 'number', description: 'Maksimum karakter uzunluğu (varsayılan: 6000)' },
      },
    },
  },
  {
    name: 'brain_remember_fact',
    description: 'Kullanıcı hakkında öğrenilen yeni bir bilgi, tercih, araç, kısıt, hedef veya mimari kararı kalıcı hafızaya kaydeder ve Benim-Profilim.md dosyasını günceller.',
    inputSchema: {
      type: 'object',
      required: ['value'],
      properties: {
        category: {
          type: 'string',
          description: 'Kategori: kimlik | teknoloji | tercih | kisit | hedef | karar | genel',
        },
        key: { type: 'string', description: 'Kısa tanımlayıcı anahtar (ör. editor-tercihi)' },
        value: { type: 'string', description: 'Öğrenilen kalıcı bilgi' },
        sourceAi: { type: 'string', description: 'chatgpt | gemini | claude | manual' },
        project: { type: 'string', description: 'İlgili proje slug adı' },
      },
    },
  },
  {
    name: 'brain_upsert_note',
    description: 'Vault içinde yeni bir Markdown notu oluşturur veya mevcut notu günceller.',
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        notePath: { type: 'string', description: 'Örn: 02-Projeler/my-app/Mimari.md' },
        title: { type: 'string', description: 'Not başlığı' },
        project: { type: 'string', description: 'Proje slug adı' },
        content: { type: 'string', description: 'Markdown içeriği' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Etiket listesi' },
      },
    },
  },
  {
    name: 'brain_log_conversation',
    description: 'Yapay zeka sohbetini birleşik arşive ve ilgili proje klasörüne Markdown olarak kaydeder, bilgileri otomatik çıkarır.',
    inputSchema: {
      type: 'object',
      required: ['messages'],
      properties: {
        source: { type: 'string', description: 'chatgpt | gemini | claude | manual' },
        externalId: { type: 'string', description: 'Sohbet ID (tekrarları önler)' },
        title: { type: 'string', description: 'Sohbet başlığı' },
        project: { type: 'string', description: 'Proje adı veya slug (boşsa otomatik sınıflandırılır)' },
        messages: {
          type: 'array',
          items: {
            type: 'object',
            required: ['role', 'content'],
            properties: {
              role: { type: 'string' },
              content: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'brain_search',
    description: 'Tüm notlarda, AI sohbetlerinde ve öğrenilen hafıza kayıtlarında hibrit (FTS5 + TF-IDF) arama yapar.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Arama sorgusu' },
        project: { type: 'string', description: 'Proje filtresi (opsiyonel)' },
        source: { type: 'string', description: 'AI filtresi: chatgpt | gemini | claude | all' },
        limit: { type: 'number', description: 'Maksimum sonuç sayısı' },
      },
    },
  },
  {
    name: 'code_get_brief',
    description: 'Claude Code, Antigravity ve Codex için token-bütçeli (varsayılan ~400-600 token) kod projesi hafıza kapsülünü getirir: aktif odak, son daralma/checkpoint özeti, mimari kararlar, kısıtlar ve sadece dosya:satır işaretçileri. Oturum başında veya bağlam daralması (compaction) sonrası ilk bunu çağır.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Kayıtlı kod projesi slug adı (boşsa cwd ile otomatik eşleşir)' },
        cwd: { type: 'string', description: 'Çalışma klasörü yolu (proje slug bilinmiyorsa otomatik bulur)' },
        query: { type: 'string', description: 'Şu anki görev veya sorun odağı (ilgili sembolleri ve kararları önceliklendirir)' },
        maxTokens: { type: 'number', description: 'Maksimum token bütçesi (250-2400, varsayılan proje bütçesi)' },
        mode: { type: 'string', description: 'session | compact | query' },
      },
    },
  },
  {
    name: 'code_search_symbols',
    description: 'Kayıtlı kod projesinde tam dosyaları okumadan FTS5 indeksinde dosya, fonksiyon, sınıf, rota ve satır numaralarını arar. Yüksek token tasarrufu sağlar.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        project: { type: 'string', description: 'Kod projesi slug adı' },
        cwd: { type: 'string', description: 'Çalışma klasörü yolu (opsiyonel)' },
        query: { type: 'string', description: 'Aranacak fonksiyon, sınıf, rota veya konu' },
        limit: { type: 'number', description: 'Maksimum dosya sayısı (varsayılan: 8)' },
      },
    },
  },
  {
    name: 'code_read_slice',
    description: 'Kayıtlı kod projesindeki bir dosyadan sadece hedeflenen satır aralığını (en fazla 120 satır) okur. Tam dosya okuyup token israf etmemek için code_search_symbols sonrası kullan.',
    inputSchema: {
      type: 'object',
      required: ['relPath'],
      properties: {
        project: { type: 'string', description: 'Kod projesi slug adı' },
        cwd: { type: 'string', description: 'Çalışma klasörü yolu (opsiyonel)' },
        relPath: { type: 'string', description: 'Proje köküne göre göreli dosya yolu (örn: server/brain.js)' },
        startLine: { type: 'number', description: 'Başlangıç satırı (1-tabanlı)' },
        endLine: { type: 'number', description: 'Bitiş satırı (en fazla startLine + 119)' },
      },
    },
  },
  {
    name: 'code_log_decision',
    description: 'Kod projesinde alınan mimari kararı, değişmez kısıtı veya çözülen hata dersini OmniBase hafızasına kaydeder (Claude Code, Antigravity ve Codex paylaşır).',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        project: { type: 'string', description: 'Kod projesi slug adı' },
        cwd: { type: 'string', description: 'Çalışma klasörü yolu (opsiyonel)' },
        kind: { type: 'string', description: 'karar | kisit | mimari | hata-cozumu' },
        title: { type: 'string', description: 'Kısa, net karar başlığı' },
        rationale: { type: 'string', description: 'Neden bu karar alındı ve neye dikkat edilmeli' },
        files: { type: 'array', items: { type: 'string' }, description: 'İlgili göreli dosya yolları' },
        sourceTool: { type: 'string', description: 'claude-code | antigravity | codex | manual' },
      },
    },
  },
  {
    name: 'code_save_checkpoint',
    description: 'Bağlam daralması (compaction) veya görev bitimi öncesinde projenin kompakt durum özetini, tamamlananları, sonraki adımları ve değişen dosyaları kaydeder.',
    inputSchema: {
      type: 'object',
      required: ['summary'],
      properties: {
        project: { type: 'string', description: 'Kod projesi slug adı' },
        cwd: { type: 'string', description: 'Çalışma klasörü yolu (opsiyonel)' },
        summary: { type: 'string', description: 'Kısa durum özeti (1-3 cümle)' },
        triggerKind: { type: 'string', description: 'pre-compact | session-end | milestone | manual' },
        sourceTool: { type: 'string', description: 'claude-code | antigravity | codex' },
        completed: { type: 'array', items: { type: 'string' }, description: 'Tamamlanan işler' },
        nextSteps: { type: 'array', items: { type: 'string' }, description: 'Sıradaki net adımlar' },
        changedFiles: { type: 'array', items: { type: 'string' }, description: 'Değişen dosyalar' },
        openBlockers: { type: 'array', items: { type: 'string' }, description: 'Açık engeller veya riskler' },
      },
    },
  },
  {
    name: 'code_ask_memory',
    description: 'Kullanıcıya soru sormadan veya çok sayıda dosya okumadan önce projenin geçmiş kararlarını, checkpoint kayıtlarını, önceki soru-cevapları ve kod haritasını sorgulayıp düşük tokenli kanıt paketi döndürür.',
    inputSchema: {
      type: 'object',
      required: ['question'],
      properties: {
        project: { type: 'string', description: 'Kod projesi slug adı' },
        cwd: { type: 'string', description: 'Çalışma klasörü yolu (opsiyonel)' },
        question: { type: 'string', description: 'Projeyle ilgili soru' },
        maxTokens: { type: 'number', description: 'Maksimum token bütçesi (varsayılan: 550)' },
      },
    },
  },
  {
    name: 'code_ask_user',
    description: 'Kullanıcının karar vermesi gereken soruyu OmniBase uygulamasındaki Kod Projeleri > Sorular & Köprü sekmesine gönderir (ilgili proje geçmişiyle birlikte). Mevcut bir sorunun yanıtlanıp yanıtlanmadığını kontrol etmek için questionId parametresini ver.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Kod projesi slug adı' },
        cwd: { type: 'string', description: 'Çalışma klasörü yolu (opsiyonel)' },
        question: { type: 'string', description: 'Kullanıcıya sorulacak net soru' },
        contextHint: { type: 'string', description: 'Seçenekler veya kısa teknik bağlam' },
        sourceTool: { type: 'string', description: 'claude-code | antigravity | codex' },
        questionId: { type: 'string', description: 'Daha önce açılan sorunun yanıtını kontrol etmek için soru ID' },
      },
    },
  },
  {
    name: 'code_reindex',
    description: 'Kayıtlı kod projesindeki yeni, değişen veya silinen dosyaları anında delta-indeksler ve güncel dosya/sembol istatistiklerini döndürür.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Kod projesi slug adı' },
        cwd: { type: 'string', description: 'Çalışma klasörü yolu (opsiyonel)' },
      },
    },
  },
];

const MCP_RESOURCES = [
  {
    uri: 'brain://profile',
    name: 'Benim Profilim (OmniBase)',
    description: 'Tüm yapay zekaların öğrendiği kalıcı kullanıcı profili',
    mimeType: 'text/markdown',
  },
  {
    uri: 'brain://memory-summary',
    name: 'Ortak Hafıza Özeti',
    description: 'Aktif projeler ve son çapraz yapay zeka sohbetlerinin özeti',
    mimeType: 'text/markdown',
  },
  {
    uri: 'brain://projects',
    name: 'Projeler Listesi',
    description: 'Vault içindeki tüm projeler ve istatistikleri (JSON)',
    mimeType: 'application/json',
  },
  {
    uri: 'brain://code-projects',
    name: 'Kod Projeleri (Claude Code, Antigravity & Codex)',
    description: 'İndekslenmiş yerel yazılım projeleri, token bütçeleri ve açık soru sayıları (JSON)',
    mimeType: 'application/json',
  },
];

/**
 * Handles a single MCP JSON-RPC 2.0 request object against a BrainEngine instance.
 * Shared by stdio MCP server and HTTP POST /mcp endpoint.
 * @param {BrainEngine} brain
 * @param {Record<string, any>} req
 * @returns {Record<string, any>|null}
 */
function handleMcpJsonRpc(brain, req) {
  if (!req || typeof req !== 'object') {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const id = req.id !== undefined ? req.id : null;
  const method = req.method;
  const params = req.params || {};

  // Notifications without id do not require a JSON-RPC response
  if (method === 'notifications/initialized' || (req.id === undefined && String(method).startsWith('notifications/'))) {
    return null;
  }

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: 'omnibase',
            version: '1.0.0',
          },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (method === 'tools/call') {
      const toolName = params.name;
      const args = params.arguments || {};

      if (toolName === 'brain_get_context') {
        const pack = brain.buildContextPack({
          project: args.project || 'all',
          query: args.query || '',
          maxChars: args.maxChars || 6000,
          includeProtocol: true,
        });
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: pack }] },
        };
      }

      if (toolName === 'brain_remember_fact') {
        const res = brain.upsertFact({
          category: args.category || 'genel',
          key: args.key,
          value: args.value,
          sourceAi: args.sourceAi || 'claude',
          projectSlug: args.project || 'genel',
          confidence: 0.92,
        });
        brain.refreshCoreBrainFiles();
        brain.events.emit('change', { type: 'facts', at: new Date().toISOString() });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          },
        };
      }

      if (toolName === 'brain_upsert_note') {
        const saved = brain.saveNote({
          notePath: args.notePath,
          title: args.title,
          project: args.project,
          content: args.content,
          tags: args.tags,
        });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ path: saved.path, title: saved.title, projectSlug: saved.projectSlug }, null, 2) }],
          },
        };
      }

      if (toolName === 'brain_log_conversation') {
        const res = brain.ingestConversation({
          source: args.source || 'claude',
          externalId: args.externalId || null,
          title: args.title || '',
          project: args.project || '',
          messages: args.messages || [],
        });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          },
        };
      }

      if (toolName === 'brain_search') {
        const params = {
          query: args.query || '',
          project: args.project || 'all',
          source: args.source || 'all',
          limit: args.limit || 15,
        };
        // With meaning-based search ready the answer needs Ollama, so it comes back as a Promise.
        if (brain.semantic && brain.semantic.isReady()) {
          return brain.semantic.searchHybrid(params).then((hits) => ({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(hits, null, 2) }] },
          }));
        }
        const hits = brain.hybridSearch(params);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(hits, null, 2) }],
          },
        };
      }

      if (toolName === 'code_get_brief') {
        const key = args.project || args.cwd || process.cwd();
        const brief = brain.buildCodeProjectBrief(key, {
          maxTokens: args.maxTokens,
          query: args.query || '',
          mode: args.mode || 'session',
          refresh: Boolean(args.refresh),
          autoRefresh: true,
          recordUsage: true,
          sourceTool: 'mcp',
        });
        if (!brief) {
          const all = brain.listCodeProjects().map((p) => `${p.slug} (${p.rootPath})`);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: `Bu klasör için kayıtlı kod projesi bulunamadı (${key}). Kayıtlı projeler: ${all.join(', ') || 'Yok'}. OmniBase > Kod Projeleri ekranından projeyi ekleyebilirsin.`,
              }],
            },
          };
        }
        if (brief.refreshed) {
          notifyLocalUi({ type: 'code-index', project: brief.project.slug, source: 'mcp' });
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{
              type: 'text',
              text: `${brief.text}\n\n[Kapsül: ~${brief.approxTokens} token | Eşleşen ${brief.matchedFiles.length} dosya baz: ~${brief.matchedBaselineTokens} token | Bu çağrı: %${brief.savedPct}]`,
            }],
          },
        };
      }

      if (toolName === 'code_search_symbols') {
        const key = args.project || args.cwd || process.cwd();
        const refreshRes = brain.refreshCodeProjectIfStale(key, { force: Boolean(args.refresh) });
        if (refreshRes && refreshRes.changed) {
          notifyLocalUi({ type: 'code-index', project: refreshRes.slug, source: 'mcp' });
        }
        const hits = brain.searchCodeFiles(key, args.query || '', args.limit || 8, { autoRefresh: false });
        const compact = hits.map((f) => ({
          relPath: f.relPath,
          lineCount: f.lineCount,
          summary: f.summary,
          symbols: f.symbols.slice(0, 10).map((s) => `${s.name}:L${s.line}`),
        }));
        const outJson = JSON.stringify(compact, null, 2);
        const proj = brain.resolveCodeProject(key);
        if (proj && hits.length > 0) {
          const deliveredTokens = Math.max(1, Math.ceil(outJson.length / 4));
          const baselineTokens = hits.slice(0, 4).reduce((sum, f) => sum + Math.min(Number(f.approxTokens) || 0, 4000), 0);
          brain.recordCodeTokenEvent(proj.slug, {
            eventKind: 'search',
            sourceTool: 'mcp',
            deliveredTokens,
            baselineTokens: Math.max(deliveredTokens, baselineTokens),
            detail: String(args.query || 'symbols').slice(0, 60),
          });
        }
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: outJson }] },
        };
      }

      if (toolName === 'code_reindex') {
        const key = args.project || args.cwd || process.cwd();
        const proj = brain.resolveCodeProject(key);
        if (!proj) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32004, message: `Kod projesi bulunamadı: ${key}` },
          };
        }
        const stats = brain.indexCodeProject(proj.slug);
        notifyLocalUi({ type: 'code-index', project: proj.slug, source: 'mcp' });
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(stats, null, 2) }] },
        };
      }

      if (toolName === 'code_read_slice') {
        const key = args.project || args.cwd || process.cwd();
        const slice = brain.readCodeSlice(key, args.relPath, args.startLine || 1, args.endLine || 60, {
          recordUsage: true,
          sourceTool: 'mcp',
        });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{
              type: 'text',
              text: `# ${slice.relPath} (L${slice.startLine}-L${slice.endLine} / ${slice.totalLines} satır, ~${slice.approxTokens} token · tam dosya ~${slice.fullFileTokens} token, %${slice.savedPct} tasarruf)\n${slice.content}`,
            }],
          },
        };
      }

      if (toolName === 'code_log_decision') {
        const key = args.project || args.cwd || process.cwd();
        const dec = brain.addCodeDecision(key, {
          kind: args.kind || 'karar',
          title: args.title,
          rationale: args.rationale || '',
          files: args.files || [],
          sourceTool: args.sourceTool || DEFAULT_SOURCE_TOOL,
        });
        notifyLocalUi({ type: 'code-decision', project: dec.projectSlug, source: dec.sourceTool });
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(dec, null, 2) }] },
        };
      }

      if (toolName === 'code_save_checkpoint') {
        const key = args.project || args.cwd || process.cwd();
        const chk = brain.addCodeCheckpoint(key, {
          triggerKind: args.triggerKind || 'manual',
          sourceTool: args.sourceTool || DEFAULT_SOURCE_TOOL,
          summary: args.summary,
          completed: args.completed || [],
          nextSteps: args.nextSteps || [],
          changedFiles: args.changedFiles || [],
          openBlockers: args.openBlockers || [],
        });
        notifyLocalUi({ type: 'code-checkpoint', project: chk.projectSlug, source: chk.sourceTool });
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(chk, null, 2) }] },
        };
      }

      if (toolName === 'code_ask_memory') {
        const key = args.project || args.cwd || process.cwd();
        const analysis = brain.analyzeCodeQuestion(key, args.question || '', {
          maxTokens: args.maxTokens || 550,
          recordUsage: true,
          sourceTool: 'mcp',
        });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{
              type: 'text',
              text: `${analysis.compactContext}\n\n[Sorgu Paketi: ~${analysis.approxTokens} token | Eşleşen ${analysis.matchedFiles.length} dosya baz: ~${analysis.matchedBaselineTokens} token | Bu çağrı: %${analysis.savedPct}]`,
            }],
          },
        };
      }

      if (toolName === 'code_ask_user') {
        if (args.questionId) {
          const existing = brain.getCodeQuestion(args.questionId);
          if (!existing) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32004, message: `Soru bulunamadı: ${args.questionId}` },
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(existing, null, 2) }] },
          };
        }
        const key = args.project || args.cwd || process.cwd();
        const q = brain.createCodeQuestion(key, {
          question: args.question,
          contextHint: args.contextHint || '',
          sourceTool: args.sourceTool || DEFAULT_SOURCE_TOOL,
        });
        notifyLocalUi({ type: 'code-question', project: q.projectSlug, source: q.sourceTool, questionId: q.id });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                questionId: q.id,
                status: q.status,
                projectSlug: q.projectSlug,
                uiUrl: 'http://127.0.0.1:3847/',
                instruction: 'Soru OmniBase > Kod Projeleri > Sorular & Köprü sekmesine iletildi. Kullanıcı yanıtladığında aynı aracı questionId ile çağırarak yanıtı alabilirsin.',
                instantMemoryContext: q.retrievedContext,
              }, null, 2),
            }],
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Bilinmeyen araç: ${toolName}` },
      };
    }

    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { resources: MCP_RESOURCES },
      };
    }

    if (method === 'resources/read') {
      const uri = params.uri;
      if (uri === 'brain://profile') {
        const note = brain.readNote('00-Merkez-Beyin/Benim-Profilim.md');
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri, mimeType: 'text/markdown', text: note ? note.content : '' }],
          },
        };
      }
      if (uri === 'brain://memory-summary') {
        const note = brain.readNote('00-Merkez-Beyin/Ortak-Hafiza-Ozeti.md');
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri, mimeType: 'text/markdown', text: note ? note.content : '' }],
          },
        };
      }
      if (uri === 'brain://projects') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(brain.listProjects(), null, 2) }],
          },
        };
      }
      if (uri === 'brain://code-projects') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(brain.listCodeProjects(), null, 2) }],
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32002, message: `Kaynak bulunamadı: ${uri}` },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Desteklenmeyen MCP metodu: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err && err.message ? err.message : String(err) },
    };
  }
}

function startStdioMcpServer() {
  const rootDir = process.env.OMNIBASE_ROOT
    ? path.resolve(process.env.OMNIBASE_ROOT)
    : path.resolve(__dirname, '..');
  const brain = new BrainEngine({ rootDir });
  brain.init();
  brain.startWatcher();

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      process.stderr.write(`MCP JSON parse hatası: ${err.message}\n`);
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      }) + '\n');
      return;
    }

    Promise.resolve(handleMcpJsonRpc(brain, req)).then((resp) => {
      if (resp !== null) {
        process.stdout.write(JSON.stringify(resp) + '\n');
      }
    }).catch((err) => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: req && req.id !== undefined ? req.id : null,
        error: { code: -32603, message: err && err.message ? err.message : String(err) },
      }) + '\n');
    });
  });

  const cleanup = () => {
    brain.stop();
    process.exit(0);
  };
  rl.on('close', cleanup);
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

if (require.main === module) {
  startStdioMcpServer();
}

module.exports = {
  MCP_TOOLS,
  MCP_RESOURCES,
  handleMcpJsonRpc,
};
