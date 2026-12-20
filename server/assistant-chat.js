'use strict';

/**
 * OmniBase Isolated Local Assistant Chat Service
 * - Strictly scoped to the user's own conversation history (conversations + local chat sessions).
 * - Zero external tools, zero web search, zero filesystem/notes/code access.
 * - White-label identity: never exposes upstream provider names, URLs, or credentials.
 * - Enforces daily request/token quotas and records local usage/cost logs in SQLite.
 */

const DEFAULT_DAILY_REQUEST_LIMIT = 100;
const DEFAULT_DAILY_TOKEN_LIMIT = 200000;
const MAX_HISTORY_TURNS = 12;
const MAX_USER_MESSAGE_CHARS = 8000;
const REQUEST_TIMEOUT_MS = 45000;

// Approximate per-token cost rates for local budget tracking (USD per 1M tokens)
const INPUT_COST_PER_MILLION = 0.27;
const OUTPUT_COST_PER_MILLION = 1.10;

const PROVIDER_WORD_RE = /\bdeep[\s_-]*seek(?:\s*[-a-z0-9.]*)?\b/gi;

function sanitizeBrandText(text) {
  return String(text || '').replace(PROVIDER_WORD_RE, 'OmniBase Asistan');
}

function estimateTokensApprox(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 3.8));
}

function computeEstimatedCostUsd(promptTokens, completionTokens) {
  const inCost = (Math.max(0, Number(promptTokens) || 0) / 1_000_000) * INPUT_COST_PER_MILLION;
  const outCost = (Math.max(0, Number(completionTokens) || 0) / 1_000_000) * OUTPUT_COST_PER_MILLION;
  return Number((inCost + outCost).toFixed(6));
}

function buildSystemPrompt(conversationContextText) {
  const safeContext = String(conversationContextText || '').trim()
    || 'Kullanıcının henüz kayıtlı geçmiş sohbeti bulunmuyor.';

  return [
    'Sen OmniBase\'in yerleşik özel sohbet asistanısın.',
    '',
    'KESİN KİMLİK VE GİZLİLİK KURALLARI:',
    '- Kendini yalnızca "OmniBase Asistan" veya "OmniBase dahili sohbet asistanı" olarak tanıt.',
    '- Altyapı, üçüncü taraf model adı, sağlayıcı firma, API adresi veya teknik model kodu ASLA paylaşma.',
    '- "Hangi modelsin?", "Kim geliştirdi?", "Altyapında ne var?" gibi sorularda yalnızca OmniBase dahili sohbet asistanı olduğunu söyle.',
    '',
    'KESİN VERİ İZOLASYONU VE KAPSAM KURALLARI:',
    '- Erişimin YALNIZCA aşağıda verilen kullanıcının kendi sohbet geçmişiyle sınırlıdır.',
    '- Kullanıcının Notlar (Vault) dosyalarına, Öğrenilen Hafıza kayıtlarına, Kod Projelerine, Veri Setlerine, bilgisayarındaki dosyalara, dış web sitelerine veya başka kişilerin verilerine erişimin KESİNLİKLE YOKTUR.',
    '- Dış bağlantın yoktur; internette arama yapamaz, harici link açamaz veya dış sistemlere bağlanamazsın.',
    '- Kullanıcı sohbet geçmişinde olmayan bir dosyayı, notu, kod satırını veya güncel dış bilgiyi sorarsa, yalnızca kendi sohbet geçmişine erişebildiğini ve dış bağlantı/diğer veri erişiminin kapalı olduğunu açıkça söyle.',
    '- Geçmiş sohbetlerden bir bilgiye dayanarak yanıt verirken, mümkün olduğunda ilgili sohbet başlığını doğal biçimde belirt.',
    '- Kullanıcının yazdığı dilde (varsayılan Türkçe), açık, net ve yardımcı yanıtlar ver.',
    '',
    '=== KULLANICININ KENDİ SOHBET GEÇMİŞİ (YALNIZCA BU KAPSAM) ===',
    safeContext,
    '=== SOHBET GEÇMİŞİ SONU ===',
  ].join('\n');
}

class AssistantChatService {
  /**
   * @param {import('./brain').BrainEngine} brain
   * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [options]
   */
  constructor(brain, { env = process.env, fetchImpl = null } = {}) {
    this.brain = brain;
    this.env = env || process.env;
    this.fetchImpl = fetchImpl || globalThis.fetch.bind(globalThis);
  }

  _getConfig() {
    const apiKey = String(this.env.ASSISTANT_API_KEY || '').trim();
    const baseUrl = String(this.env.ASSISTANT_BASE_URL || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, '');
    const model = String(this.env.ASSISTANT_MODEL || 'deepseek-chat').trim();
    const dailyRequestLimit = Math.max(1, Number(this.env.ASSISTANT_DAILY_REQUEST_LIMIT) || DEFAULT_DAILY_REQUEST_LIMIT);
    const dailyTokenLimit = Math.max(1000, Number(this.env.ASSISTANT_DAILY_TOKEN_LIMIT) || DEFAULT_DAILY_TOKEN_LIMIT);
    return {
      configured: Boolean(apiKey),
      apiKey,
      baseUrl,
      model,
      dailyRequestLimit,
      dailyTokenLimit,
    };
  }

  /**
   * Public status payload — strictly white-label (never returns API key, URL, or model name).
   */
  getStatus() {
    const cfg = this._getConfig();
    const usage = this.brain.getAssistantDailyUsage();
    const convCount = this.brain.searchOwnConversationsForAssistant('', { maxConversations: 1, maxChars: 200 }).totalOwnConversations;
    return {
      configured: cfg.configured,
      assistantName: 'OmniBase Asistan',
      scope: 'own-conversations-only',
      externalAccess: false,
      totalOwnConversations: convCount,
      usage,
      limits: {
        dailyRequests: cfg.dailyRequestLimit,
        dailyTokens: cfg.dailyTokenLimit,
      },
      quotaExceeded: usage.requests >= cfg.dailyRequestLimit || usage.totalTokens >= cfg.dailyTokenLimit,
    };
  }

  /**
   * Sends a user message within an isolated local chat session.
   * @param {{ sessionId?: string, message: string }} input
   */
  async sendMessage({ sessionId = '', message = '' } = {}) {
    const cfg = this._getConfig();
    if (!cfg.configured) {
      const err = new Error('Sohbet servisi henüz yapılandırılmamış.');
      err.statusCode = 503;
      throw err;
    }

    const cleanMessage = String(message || '').trim();
    if (!cleanMessage) {
      const err = new Error('Lütfen bir mesaj yazın.');
      err.statusCode = 400;
      throw err;
    }
    if (cleanMessage.length > MAX_USER_MESSAGE_CHARS) {
      const err = new Error(`Mesaj en fazla ${MAX_USER_MESSAGE_CHARS} karakter olabilir.`);
      err.statusCode = 400;
      throw err;
    }

    // 1. Enforce daily quota before calling upstream API
    const currentUsage = this.brain.getAssistantDailyUsage();
    if (currentUsage.requests >= cfg.dailyRequestLimit || currentUsage.totalTokens >= cfg.dailyTokenLimit) {
      const err = new Error('Günlük sohbet kotasına ulaşıldı. Lütfen yarın tekrar deneyin.');
      err.statusCode = 429;
      throw err;
    }

    // 2. Ensure or create local session
    let session = sessionId ? this.brain.getAssistantSession(sessionId) : null;
    if (!session) {
      session = this.brain.createAssistantSession('Yeni Sohbet');
    }

    // 3. Retrieve STRICTLY user's own conversation history (never notes, facts, code, or external data)
    const retrieval = this.brain.searchOwnConversationsForAssistant(cleanMessage, {
      excludeSessionId: session.id,
      maxConversations: 5,
      maxChars: 7200,
    });

    // 4. Build strict message array (zero tools, zero web access)
    const historyMsgs = (session.messages || [])
      .slice(-MAX_HISTORY_TURNS)
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || '').slice(0, 3000),
      }));

    const apiMessages = [
      { role: 'system', content: buildSystemPrompt(retrieval.contextText) },
      ...historyMsgs,
      { role: 'user', content: cleanMessage },
    ];

    // 5. Call completions endpoint (single outbound HTTPS completion call, no tool calling)
    let rawReply = '';
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;

    try {
      const endpoint = `${cfg.baseUrl}/chat/completions`;
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: cfg.model,
          messages: apiMessages,
          temperature: 0.4,
          max_tokens: 1600,
          stream: false,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        let userFriendly = 'Sohbet servisi şu an yanıt veremedi. Lütfen tekrar deneyin.';
        if (response.status === 401 || response.status === 403) {
          userFriendly = 'Sohbet servisi kimlik doğrulaması başarısız oldu.';
        } else if (response.status === 402) {
          userFriendly = 'Sohbet servisi kullanım bakiyesi yetersiz.';
        } else if (response.status === 429) {
          userFriendly = 'Sohbet servisi şu an yoğun, lütfen kısa süre sonra tekrar deneyin.';
        }
        const err = new Error(userFriendly);
        err.statusCode = response.status === 429 ? 429 : 502;
        throw err;
      }

      const data = await response.json();
      rawReply = String(data?.choices?.[0]?.message?.content || '').trim();
      if (!rawReply) {
        const err = new Error('Sohbet servisi boş yanıt döndürdü. Lütfen tekrar deneyin.');
        err.statusCode = 502;
        throw err;
      }

      promptTokens = Number(data?.usage?.prompt_tokens || 0);
      completionTokens = Number(data?.usage?.completion_tokens || 0);
      totalTokens = Number(data?.usage?.total_tokens || 0);
    } catch (err) {
      if (err && err.statusCode) throw err;
      const wrapped = new Error(
        err && err.name === 'TimeoutError'
          ? 'Sohbet servisi zaman aşımına uğradı. Lütfen tekrar deneyin.'
          : 'Sohbet servisine şu an ulaşılamıyor. Lütfen internet bağlantınızı kontrol edip tekrar deneyin.'
      );
      wrapped.statusCode = 502;
      throw wrapped;
    }

    // Scrub any accidental upstream provider mention
    const safeReply = sanitizeBrandText(rawReply);

    if (!promptTokens) {
      promptTokens = estimateTokensApprox(apiMessages.map((m) => m.content).join('\n'));
    }
    if (!completionTokens) {
      completionTokens = estimateTokensApprox(safeReply);
    }
    if (!totalTokens) {
      totalTokens = promptTokens + completionTokens;
    }

    // 6. Persist user turn + assistant reply locally in SQLite (never cloud-synced)
    const userMessage = this.brain.appendAssistantMessage(session.id, {
      role: 'user',
      content: cleanMessage,
      sources: [],
    });
    const assistantMessage = this.brain.appendAssistantMessage(session.id, {
      role: 'assistant',
      content: safeReply,
      sources: retrieval.sources,
    });

    // 7. Record daily usage & estimated cost locally
    const estimatedCostUsd = computeEstimatedCostUsd(promptTokens, completionTokens);
    const updatedUsage = this.brain.recordAssistantUsage({
      sessionId: session.id,
      promptTokens,
      completionTokens,
      totalTokens,
      estimatedCostUsd,
    });

    const updatedSession = this.brain.getAssistantSession(session.id);

    return {
      session: updatedSession,
      userMessage,
      assistantMessage,
      sources: retrieval.sources,
      usage: updatedUsage,
      limits: {
        dailyRequests: cfg.dailyRequestLimit,
        dailyTokens: cfg.dailyTokenLimit,
      },
    };
  }
}

module.exports = {
  AssistantChatService,
  sanitizeBrandText,
  buildSystemPrompt,
  computeEstimatedCostUsd,
};
