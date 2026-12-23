'use strict';

/**
 * OmniBase Isolated Local Assistant Chat Service
 * - Strictly scoped to the user's own conversation history (conversations + local chat sessions).
 * - Zero external tools, zero web search, zero filesystem/notes/code access.
 * - White-label identity: never exposes upstream provider names, URLs, or credentials.
 * - Enforces daily request/token quotas and records local usage/cost logs in SQLite.
 */

const fs = require('node:fs');
const path = require('node:path');
const { toTurkishLower } = require('./intelligence');
const { isReminderRequest } = require('./reminders');

const DEFAULT_DAILY_REQUEST_LIMIT = 100;
const DEFAULT_DAILY_TOKEN_LIMIT = 200000;
const MAX_HISTORY_TURNS = 12;
const MAX_USER_MESSAGE_CHARS = 8000;
const REQUEST_TIMEOUT_MS = 45000;

const PROVIDER_PRESETS = {
  openai: {
    id: 'openai',
    label: 'OpenAI (ChatGPT)',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    protocol: 'openai',
    requiresKey: true,
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    protocol: 'openai',
    requiresKey: true,
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    protocol: 'anthropic',
    requiresKey: true,
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    protocol: 'openai',
    requiresKey: true,
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    protocol: 'openai',
    requiresKey: true,
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama (Local / Free)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'llama3.1',
    protocol: 'openai',
    requiresKey: false,
  },
  custom: {
    id: 'custom',
    label: 'Custom (OpenAI-Compatible)',
    baseUrl: '',
    defaultModel: '',
    protocol: 'openai',
    requiresKey: true,
  },
};

function maskApiKey(key) {
  const clean = String(key || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '****';
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`;
}

function normalizeBaseUrl(url) {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('Geçersiz API adresi (Base URL). https:// veya http:// ile başlamalıdır.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('API adresi yalnızca http:// veya https:// olabilir.');
  }
  return clean;
}

// Approximate per-token cost rates for local budget tracking (USD per 1M tokens)
const INPUT_COST_PER_MILLION = 0.27;
const OUTPUT_COST_PER_MILLION = 1.10;

const PROVIDER_WORD_RE = /\bdeep[\s_-]*seek(?:-[a-z0-9.]+)*\b/gi;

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

const SMALL_TALK_WORDS = new Set((
  'selam selamlar selamün aleyküm merhaba merhabalar slm mrb hey günaydın iyi günler akşamlar geceler sabahlar '
  + 'naber nasılsın nasıl gidiyor teşekkür teşekkürler ederim sağol sağ ol eyvallah tamam görüşürüz '
  + 'hi hello good morning afternoon evening night thanks thank you ok okay bye'
).split(' '));

/** A greeting or thanks is about no chat, so none is looked up, sent along or listed as a reference */
function isSmallTalk(message) {
  const words = toTurkishLower(String(message)).match(/[\p{L}\p{N}]+/gu) || [];
  return words.length > 0 && words.length <= 5 && words.every((word) => SMALL_TALK_WORDS.has(word));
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

/** A stored key belongs to the service it was entered for; it is never sent to another host. */
function isSameHost(urlA, urlB) {
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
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
    this.configFile = this.brain && this.brain.dataDir
      ? path.join(this.brain.dataDir, 'assistant-config.json')
      : null;
  }

  _readLocalConfig() {
    if (!this.configFile) return null;
    try {
      if (!fs.existsSync(this.configFile)) return null;
      const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return null;
      return raw;
    } catch {
      return null;
    }
  }

  saveLocalConfig(input = {}) {
    if (!this.configFile) throw new Error('Yapılandırma dizini bulunamadı.');
    const existing = this._readLocalConfig() || {};
    const providerId = Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, input.provider)
      ? input.provider
      : (existing.provider && Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, existing.provider) ? existing.provider : 'openai');
    const preset = PROVIDER_PRESETS[providerId];

    const keptBaseUrl = providerId === existing.provider ? existing.baseUrl : '';
    const rawBaseUrl = input.baseUrl !== undefined ? String(input.baseUrl).trim() : (keptBaseUrl || preset.baseUrl);
    const baseUrl = normalizeBaseUrl(rawBaseUrl || preset.baseUrl);
    if (!baseUrl) {
      throw new Error('API Base URL boş bırakılamaz.');
    }

    const model = String(input.model !== undefined ? input.model : (existing.model || preset.defaultModel)).trim();
    if (!model) {
      throw new Error('Model adı boş bırakılamaz.');
    }

    let apiKey = isSameHost(existing.baseUrl, baseUrl) ? String(existing.apiKey || '').trim() : '';
    if (input.clearApiKey === true) {
      apiKey = '';
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      apiKey = input.apiKey.trim();
    }

    if (preset.requiresKey && !apiKey) {
      throw new Error('Bu sağlayıcı için API anahtarı gereklidir.');
    }

    const dailyRequestLimit = Math.max(
      1,
      Math.min(5000, Number(input.dailyRequestLimit || existing.dailyRequestLimit || DEFAULT_DAILY_REQUEST_LIMIT))
    );

    const payload = {
      provider: providerId,
      protocol: preset.protocol,
      baseUrl,
      model,
      apiKey,
      dailyRequestLimit,
      updatedAt: new Date().toISOString(),
    };

    fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
    fs.writeFileSync(this.configFile, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    return this.getPublicConfig();
  }

  clearLocalConfig() {
    if (this.configFile && fs.existsSync(this.configFile)) {
      fs.rmSync(this.configFile, { force: true });
    }
    return this.getPublicConfig();
  }

  getPublicConfig() {
    const local = this._readLocalConfig();
    if (local && (local.apiKey || local.provider === 'ollama')) {
      const providerId = Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, local.provider) ? local.provider : 'custom';
      return {
        configured: true,
        source: 'local',
        provider: providerId,
        baseUrl: String(local.baseUrl || PROVIDER_PRESETS[providerId].baseUrl || ''),
        model: String(local.model || PROVIDER_PRESETS[providerId].defaultModel || ''),
        hasApiKey: Boolean(local.apiKey),
        apiKeyPreview: maskApiKey(local.apiKey),
        dailyRequestLimit: Number(local.dailyRequestLimit) || DEFAULT_DAILY_REQUEST_LIMIT,
        presets: PROVIDER_PRESETS,
      };
    }

    const envKey = String(this.env.ASSISTANT_API_KEY || '').trim();
    return {
      configured: Boolean(envKey),
      source: envKey ? 'env' : 'none',
      provider: 'openai',
      baseUrl: PROVIDER_PRESETS.openai.baseUrl,
      model: PROVIDER_PRESETS.openai.defaultModel,
      hasApiKey: Boolean(envKey),
      apiKeyPreview: envKey ? 'env' : '',
      dailyRequestLimit: Math.max(1, Number(this.env.ASSISTANT_DAILY_REQUEST_LIMIT) || DEFAULT_DAILY_REQUEST_LIMIT),
      presets: PROVIDER_PRESETS,
    };
  }

  _getConfig(overrideInput = null) {
    const local = this._readLocalConfig();
    if (overrideInput && typeof overrideInput === 'object') {
      const providerId = Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, overrideInput.provider)
        ? overrideInput.provider
        : ((local && local.provider) || 'openai');
      const preset = PROVIDER_PRESETS[providerId];
      const keptBaseUrl = local && local.provider === providerId ? local.baseUrl : '';
      const baseUrl = normalizeBaseUrl(overrideInput.baseUrl || keptBaseUrl || preset.baseUrl);
      const model = String(overrideInput.model || (local && local.model) || preset.defaultModel).trim();
      const storedKey = local && isSameHost(local.baseUrl, baseUrl) ? local.apiKey : '';
      const apiKey = String(overrideInput.apiKey || storedKey || '').trim();
      const configured = Boolean(baseUrl && model && (apiKey || !preset.requiresKey));
      return {
        configured,
        provider: providerId,
        protocol: preset.protocol,
        apiKey,
        baseUrl,
        model,
        dailyRequestLimit: Math.max(1, Number(overrideInput.dailyRequestLimit || (local && local.dailyRequestLimit) || DEFAULT_DAILY_REQUEST_LIMIT)),
        dailyTokenLimit: Math.max(1000, Number(this.env.ASSISTANT_DAILY_TOKEN_LIMIT) || DEFAULT_DAILY_TOKEN_LIMIT),
      };
    }

    if (local && (local.apiKey || local.provider === 'ollama')) {
      const providerId = Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, local.provider) ? local.provider : 'custom';
      const preset = PROVIDER_PRESETS[providerId];
      const baseUrl = String(local.baseUrl || preset.baseUrl || '').trim().replace(/\/+$/, '');
      const model = String(local.model || preset.defaultModel || '').trim();
      const apiKey = String(local.apiKey || '').trim();
      return {
        configured: Boolean(baseUrl && model && (apiKey || !preset.requiresKey)),
        provider: providerId,
        protocol: local.protocol || preset.protocol || 'openai',
        apiKey,
        baseUrl,
        model,
        dailyRequestLimit: Math.max(1, Number(local.dailyRequestLimit) || DEFAULT_DAILY_REQUEST_LIMIT),
        dailyTokenLimit: Math.max(1000, Number(this.env.ASSISTANT_DAILY_TOKEN_LIMIT) || DEFAULT_DAILY_TOKEN_LIMIT),
      };
    }

    const apiKey = String(this.env.ASSISTANT_API_KEY || '').trim();
    const baseUrl = String(this.env.ASSISTANT_BASE_URL || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, '');
    const model = String(this.env.ASSISTANT_MODEL || 'deepseek-chat').trim();
    const dailyRequestLimit = Math.max(1, Number(this.env.ASSISTANT_DAILY_REQUEST_LIMIT) || DEFAULT_DAILY_REQUEST_LIMIT);
    const dailyTokenLimit = Math.max(1000, Number(this.env.ASSISTANT_DAILY_TOKEN_LIMIT) || DEFAULT_DAILY_TOKEN_LIMIT);
    return {
      configured: Boolean(apiKey),
      provider: 'env',
      protocol: 'openai',
      apiKey,
      baseUrl,
      model,
      dailyRequestLimit,
      dailyTokenLimit,
    };
  }

  async _invokeCompletion(cfg, { systemPrompt, historyMsgs = [], userMessage, maxTokens = 1600 }) {
    if (cfg.protocol === 'anthropic') {
      const endpoint = `${cfg.baseUrl}/messages`;
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': cfg.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: maxTokens,
          system: systemPrompt,
          messages: [
            ...historyMsgs,
            { role: 'user', content: userMessage },
          ],
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        let userFriendly = `Sohbet servisi yanıt veremedi (HTTP ${response.status}).`;
        if (response.status === 401 || response.status === 403) {
          userFriendly = 'API anahtarı geçersiz veya yetkisiz (401/403).';
        } else if (response.status === 402) {
          userFriendly = 'API hesabı kullanım bakiyesi yetersiz (402).';
        } else if (response.status === 404) {
          userFriendly = `Model bulunamadı: ${cfg.model} (404).`;
        } else if (response.status === 429) {
          userFriendly = 'API hız sınırına ulaşıldı, lütfen kısa süre sonra tekrar deneyin (429).';
        }
        const err = new Error(userFriendly);
        err.statusCode = response.status === 429 ? 429 : 502;
        throw err;
      }

      const data = await response.json();
      const blocks = Array.isArray(data?.content) ? data.content : [];
      const rawReply = blocks
        .filter((b) => b && b.type === 'text' && b.text)
        .map((b) => b.text)
        .join('\n')
        .trim();
      const promptTokens = Number(data?.usage?.input_tokens || 0);
      const completionTokens = Number(data?.usage?.output_tokens || 0);
      return {
        rawReply,
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      };
    }

    const apiMessages = [
      { role: 'system', content: systemPrompt },
      ...historyMsgs,
      { role: 'user', content: userMessage },
    ];
    const endpoint = `${cfg.baseUrl}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    const authToken = cfg.apiKey || (cfg.provider === 'ollama' ? 'ollama' : '');
    if (authToken) headers.Authorization = `Bearer ${authToken}`;

    const response = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cfg.model,
        messages: apiMessages,
        temperature: 0.4,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      let userFriendly = `Sohbet servisi şu an yanıt veremedi (HTTP ${response.status}).`;
      if (response.status === 401 || response.status === 403) {
        userFriendly = 'Sohbet servisi kimlik doğrulaması başarısız oldu (API anahtarını kontrol et).';
      } else if (response.status === 402) {
        userFriendly = 'Sohbet servisi kullanım bakiyesi yetersiz.';
      } else if (response.status === 404) {
        userFriendly = `Model veya uç nokta bulunamadı: ${cfg.model} (404).`;
      } else if (response.status === 429) {
        userFriendly = 'Sohbet servisi şu an yoğun, lütfen kısa süre sonra tekrar deneyin.';
      }
      const err = new Error(userFriendly);
      err.statusCode = response.status === 429 ? 429 : 502;
      throw err;
    }

    const data = await response.json();
    const rawReply = String(data?.choices?.[0]?.message?.content || '').trim();
    const promptTokens = Number(data?.usage?.prompt_tokens || 0);
    const completionTokens = Number(data?.usage?.completion_tokens || 0);
    const totalTokens = Number(data?.usage?.total_tokens || (promptTokens + completionTokens));
    return { rawReply, promptTokens, completionTokens, totalTokens };
  }

  async testConnection(overrideInput = null) {
    const cfg = this._getConfig(overrideInput);
    if (!cfg.configured) {
      const err = new Error('Lütfen önce sağlayıcı, model ve API anahtarını girin.');
      err.statusCode = 400;
      throw err;
    }
    const started = Date.now();
    try {
      const result = await this._invokeCompletion(cfg, {
        systemPrompt: 'Respond concisely.',
        historyMsgs: [],
        userMessage: 'Reply with OK.',
        maxTokens: 16,
      });
      if (!result.rawReply) {
        throw new Error('Model boş yanıt döndürdü.');
      }
      return {
        ok: true,
        provider: cfg.provider,
        model: cfg.model,
        latencyMs: Date.now() - started,
        replyPreview: sanitizeBrandText(result.rawReply).slice(0, 60),
      };
    } catch (err) {
      if (err && err.statusCode) throw err;
      const wrapped = new Error(
        err && err.name === 'TimeoutError'
          ? 'Bağlantı zaman aşımına uğradı.'
          : (err && err.message ? err.message : 'API sunucusuna ulaşılamadı.')
      );
      wrapped.statusCode = 502;
      throw wrapped;
    }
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

  _answerReminder(sessionId, message, cfg) {
    const english = /\b(remind me|set a reminder)\b/i.test(message);
    let reminder = null;
    let reply;
    try {
      reminder = this.reminders.add({ sentence: message });
      const when = new Date(reminder.dueAt).toLocaleString(english ? 'en-US' : 'tr-TR', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
      const repeat = english
        ? { none: '', daily: ' It repeats every day.', weekly: ' It repeats every week.', monthly: ' It repeats every month.' }[reminder.repeat]
        : { none: '', daily: ' Her gün tekrarlanacak.', weekly: ' Her hafta tekrarlanacak.', monthly: ' Her ay tekrarlanacak.' }[reminder.repeat];
      reply = english ? `Done. I will remind you on **${when}**: ${reminder.text}.${repeat}` : `Tamam, **${when}** için kurdum: ${reminder.text}.${repeat}`;
    } catch (err) {
      if (!err.code) throw err;
      reply = english ? {
        REMINDER_PAST: 'That time has passed. Can you give me a later one?',
        REMINDER_INVALID: 'I could not understand that date or time.',
        REMINDER_WHEN: 'When should I remind you? For example: "Friday at 3pm" or "in 2 hours".',
        REMINDER_WHAT: 'What should I remind you about?',
      }[err.code] : err.message;
    }
    const session = (sessionId && this.brain.getAssistantSession(sessionId)) || this.brain.createAssistantSession('Yeni Sohbet');
    const userMessage = this.brain.appendAssistantMessage(session.id, { role: 'user', content: message, sources: [] });
    const assistantMessage = this.brain.appendAssistantMessage(session.id, { role: 'assistant', content: reply, sources: [] });
    return {
      session: this.brain.getAssistantSession(session.id),
      userMessage,
      assistantMessage,
      reminder,
      sources: [],
      usage: this.brain.getAssistantDailyUsage(),
      limits: { dailyRequests: cfg.dailyRequestLimit, dailyTokens: cfg.dailyTokenLimit },
    };
  }

  /**
   * Sends a user message within an isolated local chat session.
   * @param {{ sessionId?: string, message: string }} input
   */
  async sendMessage({ sessionId = '', message = '' } = {}) {
    const cfg = this._getConfig();
    // Reminders are set on this computer: no AI, no quota, and it works without a configured service
    if (this.reminders && isReminderRequest(message)) return this._answerReminder(sessionId, String(message).trim(), cfg);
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
      maxConversations: isSmallTalk(cleanMessage) ? 0 : 5,
      maxChars: 7200,
    });

    // 4. Build strict message context (zero tools, zero web access)
    const systemPrompt = buildSystemPrompt(retrieval.contextText);
    const historyMsgs = (session.messages || [])
      .slice(-MAX_HISTORY_TURNS)
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || '').slice(0, 3000),
      }));

    // 5. Call configured completion provider (single outbound HTTPS call, zero tools)
    let rawReply = '';
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;

    try {
      const result = await this._invokeCompletion(cfg, {
        systemPrompt,
        historyMsgs,
        userMessage: cleanMessage,
        maxTokens: 1600,
      });
      rawReply = result.rawReply;
      if (!rawReply) {
        const err = new Error('Sohbet servisi boş yanıt döndürdü. Lütfen tekrar deneyin.');
        err.statusCode = 502;
        throw err;
      }
      promptTokens = result.promptTokens;
      completionTokens = result.completionTokens;
      totalTokens = result.totalTokens;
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
      promptTokens = estimateTokensApprox([systemPrompt, ...historyMsgs.map((m) => m.content), cleanMessage].join('\n'));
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
  isSmallTalk,
  computeEstimatedCostUsd,
};
