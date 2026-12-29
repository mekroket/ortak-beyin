'use strict';

/**
 * AI services of the assistant (keys, models, daily limits) and its private "chat only" mode.
 *
 * Chat only mode, sendMessage():
 * - Strictly scoped to the user's own conversation history (conversations + local chat sessions).
 * - Zero external tools, zero web search, zero filesystem/notes/code access.
 * - White-label identity: never exposes upstream provider names, URLs, or credentials.
 *
 * The mode that uses tools is in assistant-agent.js and shares the settings and limits kept here.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { toTurkishLower } = require('./intelligence');
const { isReminderRequest } = require('./reminders');
const { PROVIDER_PRESETS, presetFor, callModel, listModels } = require('./ai-providers');

const DEFAULT_DAILY_REQUEST_LIMIT = 100;
const DEFAULT_DAILY_TOKEN_LIMIT = 1000000;
const EFFORTS = ['low', 'medium', 'high'];
const MAX_HISTORY_TURNS = 12;
const MAX_USER_MESSAGE_CHARS = 8000;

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

function isLocalAddress(url) {
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname);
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

  /** Settings on disk; the older one-service format is read as version 2 */
  _readLocalConfig() {
    if (!this.configFile) return null;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    if (!raw.providers && raw.provider) {
      raw = {
        active: raw.provider,
        providers: { [raw.provider]: { baseUrl: raw.baseUrl, model: raw.model, apiKey: raw.apiKey } },
        dailyRequestLimit: raw.dailyRequestLimit,
      };
    }
    const providers = {};
    for (const [id, entry] of Object.entries(raw.providers || {})) {
      const preset = presetFor(id);
      if (!preset || !entry || typeof entry !== 'object') continue;
      providers[id] = {
        label: String(entry.label || preset.label),
        baseUrl: String(entry.baseUrl || preset.baseUrl || '').trim().replace(/\/+$/, ''),
        model: String(entry.model || preset.defaultModel || '').trim(),
        apiKey: String(entry.apiKey || '').trim(),
      };
    }
    const ids = Object.keys(providers);
    if (!ids.length) return null;
    return {
      active: providers[raw.active] ? raw.active : ids[0],
      providers,
      effort: EFFORTS.includes(raw.effort) ? raw.effort : 'medium',
      dailyRequestLimit: Number(raw.dailyRequestLimit) || 0,
      dailyTokenLimit: Number(raw.dailyTokenLimit) || 0,
    };
  }

  _writeLocalConfig(config) {
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
    const tmp = `${this.configFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 2, ...config, updatedAt: new Date().toISOString() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.configFile);
  }

  /** Adds or changes one service. Its key stays when no new one is typed, unless the address moved to another host. */
  saveLocalConfig(input = {}) {
    if (!this.configFile) throw new Error('Yapılandırma dizini bulunamadı.');
    const config = this._readLocalConfig() || { active: '', providers: {}, effort: 'medium', dailyRequestLimit: 0, dailyTokenLimit: 0 };
    let id = String(input.provider || config.active || 'openai');
    if (id === 'custom-new') id = config.providers.custom ? `custom-${crypto.randomBytes(3).toString('hex')}` : 'custom';
    const preset = presetFor(id);
    if (!preset) throw new Error('Bilinmeyen AI sağlayıcısı.');
    const existing = config.providers[id] || {};

    const typedUrl = input.baseUrl !== undefined ? String(input.baseUrl).trim() : (existing.baseUrl || '');
    const baseUrl = normalizeBaseUrl(typedUrl || preset.baseUrl);
    if (!baseUrl) throw new Error('API Base URL boş bırakılamaz.');

    let apiKey = isSameHost(existing.baseUrl, baseUrl) ? (existing.apiKey || '') : '';
    if (input.clearApiKey === true) apiKey = '';
    else if (typeof input.apiKey === 'string' && input.apiKey.trim()) apiKey = input.apiKey.trim();
    if (/[^\x21-\x7e]/.test(apiKey)) throw new Error('API anahtarında geçersiz karakter var. Anahtarı yeniden kopyala.');
    if (preset.requiresKey && !apiKey && !isLocalAddress(baseUrl)) throw new Error('Bu sağlayıcı için API anahtarı gereklidir.');

    config.providers[id] = {
      label: String(input.label || existing.label || preset.label).trim().slice(0, 60),
      baseUrl,
      model: String(input.model !== undefined ? input.model : (existing.model || preset.defaultModel)).trim().slice(0, 200),
      apiKey,
    };
    config.active = id;
    this._applyLimits(config, input);
    this._writeLocalConfig(config);
    return this.getPublicConfig();
  }

  _applyLimits(config, input) {
    if (Number(input.dailyRequestLimit) > 0) config.dailyRequestLimit = Math.max(1, Math.min(5000, Math.round(Number(input.dailyRequestLimit))));
    if (Number(input.dailyTokenLimit) > 0) config.dailyTokenLimit = Math.max(1000, Math.min(1_000_000_000, Math.round(Number(input.dailyTokenLimit))));
    if (EFFORTS.includes(input.effort)) config.effort = input.effort;
  }

  /** The model picker of the chat: another saved service, another model or another thinking level */
  selectModel({ provider = '', model, effort } = {}) {
    const config = this._readLocalConfig();
    if (!config) throw new Error('Önce ayarlardan bir AI servisi ekle.');
    const id = provider || config.active;
    if (!config.providers[id]) throw new Error('Bu AI servisi kayıtlı değil.');
    config.active = id;
    if (typeof model === 'string' && model.trim()) config.providers[id].model = model.trim().slice(0, 200);
    this._applyLimits(config, { effort });
    this._writeLocalConfig(config);
    return this.getPublicConfig();
  }

  /** Removes one service, or every setting when no name is given */
  clearLocalConfig(provider = '') {
    const config = this._readLocalConfig();
    if (provider && config && config.providers[provider] && Object.keys(config.providers).length > 1) {
      delete config.providers[provider];
      if (config.active === provider) config.active = Object.keys(config.providers)[0];
      this._writeLocalConfig(config);
    } else if (this.configFile && (!provider || (config && config.providers[provider]))) {
      fs.rmSync(this.configFile, { force: true });
    }
    return this.getPublicConfig();
  }

  _limits(config) {
    return {
      dailyRequestLimit: Math.max(1, (config && config.dailyRequestLimit) || Number(this.env.ASSISTANT_DAILY_REQUEST_LIMIT) || DEFAULT_DAILY_REQUEST_LIMIT),
      dailyTokenLimit: Math.max(1000, (config && config.dailyTokenLimit) || Number(this.env.ASSISTANT_DAILY_TOKEN_LIMIT) || DEFAULT_DAILY_TOKEN_LIMIT),
    };
  }

  /** Everything the settings page shows; keys only as a short preview */
  getPublicConfig() {
    const local = this._readLocalConfig();
    const limits = this._limits(local);
    if (local) {
      const active = local.providers[local.active];
      return {
        configured: this._getConfig().configured,
        source: 'local',
        provider: local.active,
        label: active.label,
        baseUrl: active.baseUrl,
        model: active.model,
        hasApiKey: Boolean(active.apiKey),
        apiKeyPreview: maskApiKey(active.apiKey),
        effort: local.effort,
        ...limits,
        providers: Object.entries(local.providers).map(([id, p]) => ({
          id, label: p.label, baseUrl: p.baseUrl, model: p.model, hasApiKey: Boolean(p.apiKey), apiKeyPreview: maskApiKey(p.apiKey), active: id === local.active,
        })),
        presets: PROVIDER_PRESETS,
      };
    }
    const envKey = String(this.env.ASSISTANT_API_KEY || '').trim();
    return {
      configured: Boolean(envKey),
      source: envKey ? 'env' : 'none',
      provider: 'openai',
      label: '',
      baseUrl: PROVIDER_PRESETS.openai.baseUrl,
      model: PROVIDER_PRESETS.openai.defaultModel,
      hasApiKey: Boolean(envKey),
      apiKeyPreview: envKey ? 'env' : '',
      effort: 'medium',
      ...limits,
      providers: [],
      presets: PROVIDER_PRESETS,
    };
  }

  /** The service to call. `override` holds unsaved values from the settings form or a choice for one run. */
  _getConfig(override = null) {
    const local = this._readLocalConfig();
    const limits = this._limits(local);
    if (local || override) {
      const wanted = String((override && override.provider) || (local && local.active) || 'openai');
      const id = wanted === 'custom-new' ? 'custom' : wanted;
      const preset = presetFor(id) || PROVIDER_PRESETS.custom;
      const saved = (wanted !== 'custom-new' && local && local.providers[id]) || {};
      const baseUrl = normalizeBaseUrl((override && override.baseUrl) || saved.baseUrl || preset.baseUrl);
      const model = String((override && override.model) || saved.model || preset.defaultModel || '').trim();
      const typedKey = String((override && override.apiKey) || '').trim();
      const apiKey = typedKey || (isSameHost(saved.baseUrl, baseUrl) ? saved.apiKey || '' : '');
      const requiresKey = preset.requiresKey && !isLocalAddress(baseUrl);
      return {
        configured: Boolean(baseUrl && model && (apiKey || !requiresKey)),
        provider: id,
        label: saved.label || preset.label,
        protocol: preset.protocol,
        requiresKey,
        apiKey,
        baseUrl,
        model,
        effort: EFFORTS.includes(override && override.effort) ? override.effort : ((local && local.effort) || 'medium'),
        ...limits,
      };
    }

    const apiKey = String(this.env.ASSISTANT_API_KEY || '').trim();
    return {
      configured: Boolean(apiKey),
      provider: 'env',
      label: 'env',
      protocol: 'openai',
      requiresKey: true,
      apiKey,
      baseUrl: String(this.env.ASSISTANT_BASE_URL || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, ''),
      model: String(this.env.ASSISTANT_MODEL || 'deepseek-chat').trim(),
      effort: 'medium',
      ...limits,
    };
  }

  async _invokeCompletion(cfg, { systemPrompt, historyMsgs = [], userMessage, maxTokens }) {
    const result = await callModel(cfg, {
      system: systemPrompt,
      messages: [...historyMsgs.map((m) => ({ role: m.role, text: m.content })), { role: 'user', text: userMessage }],
      maxTokens,
    }, { fetchImpl: this.fetchImpl });
    return {
      rawReply: result.text,
      refused: result.refused,
      promptTokens: result.usage.input,
      completionTokens: result.usage.output,
      totalTokens: result.usage.input + result.usage.output,
    };
  }

  /** Models the given key can use; works before the settings are saved */
  async listModels(override = null) {
    const cfg = this._getConfig(override);
    if (cfg.requiresKey && !cfg.apiKey) {
      const err = new Error('Model listesi için önce API anahtarını gir.');
      err.statusCode = 400;
      throw err;
    }
    return listModels(cfg, { fetchImpl: this.fetchImpl });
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
        maxTokens: 2000, // thinking models need room before the first word
      });
      if (!result.rawReply && !result.completionTokens) {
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
      modes: {
        agent: { externalAccess: true },
        private: { scope: 'own-conversations-only', externalAccess: false },
      },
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
        maxTokens: 8000,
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
  computeEstimatedCostUsd,
  estimateTokensApprox,
  sanitizeBrandText,
  buildSystemPrompt,
  isSmallTalk,
};
