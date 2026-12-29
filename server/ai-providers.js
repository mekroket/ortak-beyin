'use strict';

/**
 * The AI services the assistant can talk to, and one common way to call them.
 *
 * Two wire formats cover every preset: "anthropic" (/messages) and "openai"
 * (/chat/completions, also spoken by Gemini, Groq, Mistral, Ollama, ...).
 * No npm dependency: the app ships without node_modules.
 *
 * Common message shape used by the agent:
 *   { role: 'user', text, images?: [{ mime, base64 }] }
 *   { role: 'assistant', text, raw? }            raw = the provider's own message, sent back unchanged
 *   { role: 'tool', results: [{ id, name, content, isError }] }
 */

const CALL_TIMEOUT_MS = 280000;
const MAX_RETRY_WAIT_MS = 30000;

const PROVIDER_PRESETS = {
  openai: { id: 'openai', label: 'OpenAI (ChatGPT)', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', protocol: 'openai', requiresKey: true, keyUrl: 'https://platform.openai.com/api-keys' },
  gemini: { id: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultModel: 'gemini-2.5-flash', protocol: 'openai', requiresKey: true, keyUrl: 'https://aistudio.google.com/apikey' },
  anthropic: { id: 'anthropic', label: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com/v1', defaultModel: 'claude-opus-5-6', protocol: 'anthropic', requiresKey: true, keyUrl: 'https://platform.claude.com/settings/keys' },
  deepseek: { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', protocol: 'openai', requiresKey: true, keyUrl: 'https://platform.deepseek.com/api_keys' },
  openrouter: { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: 'https://openrouter.ai/keys' },
  // Model names change often, so the newer presets have none: the user picks from the service's own list.
  groq: { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: 'https://console.groq.com/keys' },
  mistral: { id: 'mistral', label: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: 'https://console.mistral.ai/api-keys' },
  xai: { id: 'xai', label: 'xAI (Grok)', baseUrl: 'https://api.x.ai/v1', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: 'https://console.x.ai' },
  together: { id: 'together', label: 'Together AI', baseUrl: 'https://api.together.xyz/v1', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: 'https://api.together.ai/settings/api-keys' },
  cerebras: { id: 'cerebras', label: 'Cerebras', baseUrl: 'https://api.cerebras.ai/v1', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: 'https://cloud.cerebras.ai' },
  huggingface: { id: 'huggingface', label: 'Hugging Face Inference', baseUrl: 'https://router.huggingface.co/v1', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: 'https://huggingface.co/settings/tokens' },
  moonshot: { id: 'moonshot', label: 'Moonshot (Kimi)', baseUrl: 'https://api.moonshot.ai/v1', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: 'https://platform.moonshot.ai/console/api-keys' },
  qwen: { id: 'qwen', label: 'Alibaba Qwen', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: 'https://modelstudio.console.alibabacloud.com' },
  ollama: { id: 'ollama', label: 'Ollama (Local / Free)', baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'llama3.1', protocol: 'openai', requiresKey: false, keyUrl: '' },
  lmstudio: { id: 'lmstudio', label: 'LM Studio (Local / Free)', baseUrl: 'http://127.0.0.1:1234/v1', defaultModel: '', protocol: 'openai', requiresKey: false, keyUrl: '' },
  custom: { id: 'custom', label: 'Custom (OpenAI-Compatible)', baseUrl: '', defaultModel: '', protocol: 'openai', requiresKey: true, keyUrl: '' },
};

/** Claude models that may decline a request and can hand it to another model on Anthropic's side. */
const CLAUDE_FALLBACK_RE = /^claude-(?:fable-5-[12]|opus-5(?:-[56])?|sonnet-5-[56])$/;

function hasPreset(id) {
  return Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, id);
}

/** "custom" and any number of extra ones ("custom-ab12cd") share the custom preset. */
function presetFor(id) {
  if (hasPreset(id)) return PROVIDER_PRESETS[id];
  if (/^custom-[a-z0-9]{1,24}$/.test(String(id || ''))) return PROVIDER_PRESETS.custom;
  return null;
}

function providerError(message, statusCode = 502) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readErrorDetail(response, apiKey) {
  let text = '';
  try { text = typeof response.text === 'function' ? await response.text() : ''; } catch { text = ''; }
  let detail = text;
  try {
    const parsed = JSON.parse(text);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const inner = first && first.error;
    detail = (inner && typeof inner === 'object' && inner.message) || (typeof inner === 'string' && inner) || (first && first.message) || text;
  } catch { /* not JSON */ }
  detail = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  // A service may repeat the key in its message
  return apiKey ? detail.split(apiKey).join('***') : detail;
}

function describeHttpError(status, detail, model) {
  const tail = detail ? ` ${detail}` : '';
  if (status === 401 || status === 403) return `API anahtarı geçersiz veya yetkisiz (${status}).${tail}`;
  if (status === 402) return `API hesabının bakiyesi yetersiz (402).${tail}`;
  if (status === 404) return `Model veya adres bulunamadı: ${model} (404).${tail}`;
  if (status === 429) return `API hız sınırına veya kotasına ulaşıldı (429).${tail}`;
  if (/tool|function/i.test(detail) && /support|not allowed|unsupported/i.test(detail)) {
    return `"${model}" araç kullanamıyor. Başka bir model seç veya "Yalnız sohbet" kipine geç.${tail}`;
  }
  return `API yanıt veremedi (HTTP ${status}).${tail}`;
}

/** Optional settings a model may not know. After a 400 that names one, the call is repeated without it. */
const OPTIONAL_PARAMS = {
  openai: {
    reasoning_effort: /reasoning[_ .]?effort|thinking/i,
    max_completion_tokens: /max_completion_tokens/i,
    max_tokens: /max_tokens/i,
    parallel_tool_calls: /parallel_tool_calls/i,
  },
  anthropic: {
    output_config: /output_config|effort/i,
    fallbacks: /fallback/i,
    cache_control: /cache_control/i,
  },
};

const rejectedParams = new Map(); // "baseUrl|model" -> Set of names

function toOpenAiMessages(system, messages) {
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({
        role: 'user',
        content: m.images && m.images.length
          ? [{ type: 'text', text: m.text }, ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.base64}` } }))]
          : m.text,
      });
    } else if (m.role === 'assistant') {
      out.push(m.raw || { role: 'assistant', content: m.text });
    } else {
      for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.id, content: r.content });
    }
  }
  return out;
}

function toAnthropicMessages(messages) {
  return messages.map((m) => {
    if (m.role === 'user') {
      return {
        role: 'user',
        content: m.images && m.images.length
          ? [...m.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.base64 } })), { type: 'text', text: m.text }]
          : m.text,
      };
    }
    if (m.role === 'assistant') return { role: 'assistant', content: m.raw || m.text };
    return {
      role: 'user',
      content: m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })),
    };
  });
}

function buildRequest(cfg, { system, messages, tools, maxTokens, effort }) {
  if (cfg.protocol === 'anthropic') {
    const official = /^https:\/\/api\.anthropic\.com\//.test(`${cfg.baseUrl}/`);
    const body = {
      model: cfg.model,
      max_tokens: maxTokens,
      system,
      messages: toAnthropicMessages(messages),
    };
    if (tools && tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    if (effort) body.output_config = { effort };
    if (official) {
      body.cache_control = { type: 'ephemeral' }; // repeated steps read the earlier ones from the cache
      if (CLAUDE_FALLBACK_RE.test(cfg.model)) body.fallbacks = 'default';
    }
    return { url: `${cfg.baseUrl}/messages`, body };
  }
  const body = { model: cfg.model, messages: toOpenAiMessages(system, messages), stream: false };
  body[cfg.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
  if (tools && tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }
  if (effort) body.reasoning_effort = effort;
  return { url: `${cfg.baseUrl}/chat/completions`, body };
}

function buildHeaders(cfg, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.protocol === 'anthropic') {
    headers['x-api-key'] = cfg.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    if (body && body.fallbacks) headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    return headers;
  }
  const token = cfg.apiKey || (cfg.requiresKey === false || cfg.provider === 'ollama' ? 'local' : '');
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return { args: raw };
  const text = String(raw || '').trim();
  if (!text) return { args: {} };
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { args: parsed } : { args: {}, invalid: true };
  } catch {
    return { args: {}, invalid: true };
  }
}

function parseAnthropic(data) {
  const blocks = Array.isArray(data && data.content) ? data.content : [];
  const usage = (data && data.usage) || {};
  const cached = Number(usage.cache_read_input_tokens || 0);
  const input = Number(usage.input_tokens || 0) + Number(usage.cache_creation_input_tokens || 0) + cached;
  const stop = String((data && data.stop_reason) || '');
  return {
    text: blocks.filter((b) => b && b.type === 'text' && b.text).map((b) => b.text).join('\n').trim(),
    // Only a finished "tool_use" turn holds complete calls
    toolCalls: stop === 'tool_use' || !stop
      ? blocks.filter((b) => b && b.type === 'tool_use').map((b) => ({ id: String(b.id), name: String(b.name), ...parseArguments(b.input) }))
      : [],
    raw: blocks,
    truncated: stop === 'max_tokens',
    refused: stop === 'refusal',
    usage: { input, output: Number(usage.output_tokens || 0), cached },
  };
}

function parseOpenAi(data) {
  const choice = (data && Array.isArray(data.choices) && data.choices[0]) || {};
  const message = choice.message || {};
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls.filter((c) => c && c.function && c.function.name) : [];
  const truncated = choice.finish_reason === 'length';
  const toolCalls = truncated ? [] : calls.map((c, i) => ({ id: String(c.id || `call_${i}`), name: String(c.function.name), ...parseArguments(c.function.arguments) }));
  let text = message.content;
  if (Array.isArray(text)) text = text.map((p) => (p && p.text) || '').join('');
  text = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  // Sent back unchanged: some services need their own reasoning fields again on the next call
  const raw = { role: 'assistant', content: message.content == null ? '' : message.content };
  if (toolCalls.length) raw.tool_calls = calls.map((c, i) => ({ ...c, id: toolCalls[i].id, type: 'function' }));
  if (message.reasoning_content) raw.reasoning_content = message.reasoning_content;
  if (message.reasoning_details) raw.reasoning_details = message.reasoning_details;
  const usage = (data && data.usage) || {};
  return {
    text,
    toolCalls,
    raw,
    truncated,
    refused: Boolean(message.refusal) && !text,
    usage: {
      input: Number(usage.prompt_tokens || 0),
      output: Number(usage.completion_tokens || 0),
      cached: Number((usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || usage.prompt_cache_hit_tokens || 0),
    },
  };
}

/**
 * One call to a model.
 * @param {{ provider: string, protocol: string, baseUrl: string, apiKey: string, model: string, requiresKey?: boolean }} cfg
 * @param {{ system: string, messages: object[], tools?: object[], maxTokens?: number, effort?: string, signal?: AbortSignal }} input
 */
async function callModel(cfg, input, { fetchImpl = globalThis.fetch, waitImpl = sleep } = {}) {
  const { url, body } = buildRequest(cfg, { maxTokens: 16000, ...input });
  const optional = OPTIONAL_PARAMS[cfg.protocol] || OPTIONAL_PARAMS.openai;
  const memoKey = `${cfg.baseUrl}|${cfg.model}`;
  const rejected = rejectedParams.get(memoKey) || new Set();
  for (const name of rejected) delete body[name];

  let retries = 0;
  for (;;) {
    let response;
    try {
      const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
      response = await fetchImpl(url, {
        method: 'POST',
        headers: buildHeaders(cfg, body),
        body: JSON.stringify(body),
        signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
      });
    } catch (err) {
      if (input.signal && input.signal.aborted) throw input.signal.reason;
      if (err && err.name === 'TimeoutError') throw providerError('API zaman aşımına uğradı. Tekrar dene veya daha hızlı bir model seç.', 504);
      if (retries < 1) { retries += 1; await waitImpl(1000, input.signal); continue; }
      throw providerError('API adresine ulaşılamadı. İnternet bağlantısını ve API adresini kontrol et.');
    }

    if (response.ok) {
      let data;
      try { data = await response.json(); } catch { throw providerError('API geçersiz bir yanıt döndürdü.'); }
      const parsed = cfg.protocol === 'anthropic' ? parseAnthropic(data) : parseOpenAi(data);
      parsed.model = String((data && data.model) || cfg.model);
      return parsed;
    }

    const detail = await readErrorDetail(response, cfg.apiKey);
    if (response.status === 400 || response.status === 422) {
      const bad = Object.keys(optional).find((name) => body[name] !== undefined && optional[name].test(detail));
      if (bad) {
        // OpenAI's newer models only know the second name
        if (bad === 'max_tokens' && /max_completion_tokens/i.test(detail)) body.max_completion_tokens = body.max_tokens;
        delete body[bad];
        rejected.add(bad);
        rejectedParams.set(memoKey, rejected);
        continue;
      }
    }
    if ((response.status === 429 || response.status >= 500) && retries < 2) {
      const header = response.headers && typeof response.headers.get === 'function' ? Number(response.headers.get('retry-after')) : 0;
      const wait = header > 0 ? header * 1000 : 1500 * 2 ** retries;
      if (wait <= MAX_RETRY_WAIT_MS) {
        retries += 1;
        await waitImpl(wait, input.signal);
        continue;
      }
    }
    throw providerError(describeHttpError(response.status, detail, cfg.model), response.status === 429 ? 429 : 502);
  }
}

const NON_CHAT_MODEL_RE = /embed|whisper|tts|transcri|moderation|dall-e|image|imagen|veo|sora|realtime|audio|rerank|guard|speech|babbage|davinci|aqa/i;

/** Names of the models this key can use, straight from the service. */
async function listModels(cfg, { fetchImpl = globalThis.fetch } = {}) {
  let response;
  try {
    response = await fetchImpl(`${cfg.baseUrl}/models${cfg.protocol === 'anthropic' ? '?limit=200' : ''}`, {
      method: 'GET',
      headers: buildHeaders(cfg),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw providerError('Model listesi alınamadı: API adresine ulaşılamadı.');
  }
  if (!response.ok) throw providerError(describeHttpError(response.status, await readErrorDetail(response, cfg.apiKey), 'models'));
  const data = await response.json();
  const list = Array.isArray(data) ? data : (data.data || data.models || []);
  const ids = list
    .map((m) => String((m && (m.id || m.name)) || '').replace(/^models\//, ''))
    .filter((id) => id && !NON_CHAT_MODEL_RE.test(id));
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b)).slice(0, 600);
}

module.exports = { PROVIDER_PRESETS, hasPreset, presetFor, callModel, listModels, providerError };
