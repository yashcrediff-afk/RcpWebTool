(function (global) {
  'use strict';

  const CrediffRcp = (global.CrediffRcp = global.CrediffRcp || {});

  // ---------------------------------------------------------------------------------------------
  // Providers. Cloud providers are called straight from the browser with the user's own key
  // (works on the live site with no server time/size limits); the local server proxy is only a
  // fallback, and is used for server-managed keys and for local Ollama / LM Studio.
  // ---------------------------------------------------------------------------------------------
  const PROVIDERS = {
    gemini: {
      label: 'Google Gemini',
      short: 'Gemini',
      needsKey: true,
      hasEndpoint: false,
      cloud: true,
      defaultEndpoint: 'https://generativelanguage.googleapis.com',
      defaultModel: 'gemini-flash-latest',
      keyUrl: 'https://aistudio.google.com/apikey',
      keySite: 'Google AI Studio',
      keyPattern: /^AIza[0-9A-Za-z_-]{30,}$/,
      keyHint: 'Gemini keys start with "AIza".'
    },
    openai: {
      label: 'OpenAI (ChatGPT models)',
      short: 'OpenAI',
      needsKey: true,
      hasEndpoint: false,
      cloud: true,
      defaultEndpoint: 'https://api.openai.com',
      defaultModel: 'gpt-4.1-mini',
      keyUrl: 'https://platform.openai.com/api-keys',
      keySite: 'OpenAI Platform',
      keyPattern: /^sk-(?!ant-|or-)[A-Za-z0-9_-]{20,}$/,
      keyHint: 'OpenAI keys start with "sk-".'
    },
    claude: {
      label: 'Claude (Anthropic)',
      short: 'Claude',
      needsKey: true,
      hasEndpoint: false,
      cloud: true,
      defaultEndpoint: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-5',
      keyUrl: 'https://console.anthropic.com/settings/keys',
      keySite: 'Anthropic Console',
      keyPattern: /^sk-ant-[A-Za-z0-9_-]{20,}$/,
      keyHint: 'Anthropic keys start with "sk-ant-".'
    },
    openrouter: {
      label: 'OpenRouter',
      short: 'OpenRouter',
      needsKey: true,
      hasEndpoint: false,
      cloud: true,
      defaultEndpoint: 'https://openrouter.ai',
      defaultModel: 'google/gemini-2.5-flash',
      keyUrl: 'https://openrouter.ai/keys',
      keySite: 'OpenRouter',
      keyPattern: /^sk-or-[A-Za-z0-9_-]{20,}$/,
      keyHint: 'OpenRouter keys start with "sk-or-".'
    },
    ollama: {
      label: 'Ollama (this PC)',
      short: 'Ollama',
      needsKey: false,
      hasEndpoint: true,
      cloud: false,
      localOnly: true,
      defaultEndpoint: 'http://127.0.0.1:11434',
      defaultModel: 'llama3.2-vision'
    },
    lmstudio: {
      label: 'LM Studio (this PC)',
      short: 'LM Studio',
      needsKey: false,
      hasEndpoint: true,
      cloud: false,
      localOnly: true,
      defaultEndpoint: 'http://127.0.0.1:1234',
      defaultModel: 'local-model'
    }
  };

  const VISION_MODEL_HINTS = ['vision', 'vl', 'llava', 'minicpm', 'bakllava', 'moondream', 'gemma3', 'gemma4', 'qwen3', 'qwen2.5', 'gpt-4', 'gpt-5', 'claude', 'gemini', 'pixtral', 'llama4', 'mistral-small'];

  function isLikelyVisionModel(name) {
    const n = String(name || '').toLowerCase();
    return VISION_MODEL_HINTS.some((h) => n.includes(h));
  }

  // Hosted version: supports either server-configured keys or each user's own API key
  let hostedMode = false;
  let hostedProviders = {};
  function setHosted(on, providers = null) {
    hostedMode = !!on;
    hostedProviders = providers && typeof providers === 'object' ? providers : {};
  }
  function isHosted() { return hostedMode; }
  function useServerKey(provider) { return !!(hostedMode && hostedProviders && hostedProviders[provider]); }

  function isLocalServerMode() {
    return !!(global.location && (global.location.protocol === 'http:' || global.location.protocol === 'https:'));
  }

  // Cloud provider + the user's own key: call the provider directly from the browser.
  function goesDirect(provider) {
    const meta = PROVIDERS[provider];
    return !!(meta && meta.cloud && !useServerKey(provider));
  }

  function checkKeyFormat(provider, key) {
    const meta = PROVIDERS[provider];
    const k = String(key || '').trim();
    if (!meta || !meta.needsKey) return { ok: true };
    if (!k) return { ok: false, message: `Paste your ${meta.short} API key.` };
    if (/\s/.test(k)) return { ok: false, message: 'The key contains spaces or line breaks. Copy it again.' };
    if (meta.keyPattern && !meta.keyPattern.test(k)) {
      // Wrong-provider keys are the most common mistake: say which provider the key belongs to
      for (const [id, other] of Object.entries(PROVIDERS)) {
        if (id !== provider && other.keyPattern && other.keyPattern.test(k)) {
          const an = (w) => (/^[aeiou]/i.test(w) ? 'an ' : 'a ') + w;
          return { ok: false, wrongProvider: id, message: `This looks like ${an(other.short)} key, not ${an(meta.short)} key.` };
        }
      }
      return { ok: false, message: `This does not look like a ${meta.short} key. ${meta.keyHint || ''}`.trim() };
    }
    return { ok: true };
  }

  class AiError extends Error {
    constructor(message, info = {}) {
      super(message);
      this.name = 'AiError';
      Object.assign(this, info);
    }
  }

  const sleep = (ms, signal) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new AiError('Stopped.', { aborted: true })); }, { once: true });
    });

  function extractErrorMessage(json, text) {
    if (json) {
      const e = json.error;
      if (typeof e === 'string') return e;
      if (e && typeof e === 'object') return e.message || e.status || JSON.stringify(e).slice(0, 300);
      if (json.message) return String(json.message);
    }
    return String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  }

  function retryDelayMs(json) {
    try {
      const details = (json && json.error && json.error.details) || [];
      for (const d of details) {
        const m = /^(\d+(?:\.\d+)?)s$/.exec(String(d.retryDelay || ''));
        if (m) return Math.ceil(Number(m[1]) * 1000);
      }
    } catch { /* ignore */ }
    return 0;
  }

  // Turns raw provider errors into one clear sentence a non-developer can act on
  function friendlyError(provider, status, raw) {
    const meta = PROVIDERS[provider] || { short: 'AI', label: 'AI service' };
    const msg = String(raw || '');
    const lower = msg.toLowerCase();
    const tail = msg ? ` (${msg.slice(0, 160)})` : '';
    if (/api key not valid|api_key_invalid|invalid api key|incorrect api key|invalid x-api-key|invalid_api_key|authentication_error|no auth credentials|user not found/i.test(msg) || status === 401) {
      return { message: `The ${meta.short} API key was not accepted. Copy it again from ${meta.keySite || 'the provider'} and paste it here.`, kind: 'key' };
    }
    if (status === 403 || /permission_denied|permission denied|forbidden/i.test(msg)) {
      if (/location|region|country/i.test(msg)) return { message: `${meta.short} is not available in your region for this key.${tail}`, kind: 'key' };
      return { message: `This ${meta.short} key has no access to the API. Check the key's project / permissions.${tail}`, kind: 'key' };
    }
    if (provider === 'gemini' && (status === 429 || /resource_exhausted/i.test(msg)) && /quota/i.test(msg)) {
      return /per day|daily|PerDay/i.test(msg)
        ? { message: 'This Gemini key has reached its limit for today. Try again tomorrow, or turn on billing for the key in Google AI Studio.', kind: 'rate' }
        : { message: 'Gemini usage limit reached. Wait a minute and try again.', kind: 'rate' };
    }
    if (status === 402 || /insufficient_quota|credit balance|billing|payment required|insufficient credits|exceeded your current quota/i.test(msg)) {
      return { message: `Your ${meta.short} account has no API credit or billing. Add billing there, or use a key from another service.`, kind: 'billing' };
    }
    if (status === 429 || /resource_exhausted|rate limit|too many requests/i.test(lower)) {
      return { message: `${meta.short} rate limit reached. Wait a minute and try again.`, kind: 'rate' };
    }
    if (status === 404 || /not[_ ]found|does not exist|model_not_found|unknown model|is not supported|no longer available|deprecated|invalid model/i.test(lower)) {
      return { message: `The selected ${meta.short} model is not available for this key.${tail}`, kind: 'model' };
    }
    if (status === 413 || /too large|payload|request entity/i.test(lower)) {
      return { message: 'The plan image is too large for the AI service. Zoom onto one plan and try again.', kind: 'size' };
    }
    if (status >= 500 || status === 529 || /overloaded|unavailable|internal error/i.test(lower)) {
      return { message: `${meta.short} is busy right now. Try again in a moment.${tail}`, kind: 'busy' };
    }
    if (status === 400) return { message: `${meta.short} rejected the request${tail}`, kind: 'request' };
    return { message: `${meta.short} error${status ? ' ' + status : ''}${tail}`, kind: 'other' };
  }

  async function rawFetch(url, { method = 'POST', headers = {}, body, signal, viaProxy }) {
    const bodyStr = body != null && method !== 'GET' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    if (viaProxy) {
      const res = await fetch('/api/ai/proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, method, headers, body: bodyStr }),
        signal
      });
      return { status: res.status, text: await res.text(), proxied: true };
    }
    const res = await fetch(url, { method, headers, body: bodyStr, signal, mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' });
    return { status: res.status, text: await res.text(), proxied: false };
  }

  // One HTTP call to a provider with: direct-or-proxy routing, timeout, cancel, retry on busy/rate limits,
  // and readable errors. Throws AiError { status, kind, raw }.
  async function requestJson(url, { method = 'POST', headers = {}, body = undefined, provider = '', signal = null } = {}) {
    const isLocalUrl = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(String(url));
    const timeoutMs = isLocalUrl ? 600000 : 240000;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) throw new AiError('Stopped.', { aborted: true });
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const direct = provider ? goesDirect(provider) : false;
    let viaProxy = !direct && isLocalServerMode();
    try {
      for (let attempt = 1; ; attempt++) {
        let r;
        try {
          r = await rawFetch(url, { method, headers, body, signal: controller.signal, viaProxy });
        } catch (err) {
          if (controller.signal.aborted) throw err;
          // Browser could not reach the provider (firewall, extension, CORS): try the RCP server instead
          if (!viaProxy && isLocalServerMode()) { viaProxy = true; continue; }
          const meta = PROVIDERS[provider] || { short: 'the AI service' };
          throw new AiError(`Could not reach ${meta.short}. Check your internet connection, VPN or firewall and try again.`, { kind: 'network', raw: err && err.message });
        }
        let json = null;
        try { json = r.text ? JSON.parse(r.text) : {}; } catch { /* not JSON */ }
        if (r.status >= 200 && r.status < 300) return json || {};

        const raw = extractErrorMessage(json, r.text);
        // Busy / overloaded: back off and retry (twice)
        if ((r.status === 503 || r.status === 529 || r.status === 500 || r.status === 502 || r.status === 504) && attempt <= 2) {
          await sleep(attempt * 2500, controller.signal);
          continue;
        }
        // Rate limit with a short server-given wait: wait once
        if (r.status === 429 && attempt === 1) {
          const wait = retryDelayMs(json) || 6000;
          if (wait <= 35000 && !/quota.*(day|daily)|per day|billing|insufficient_quota/i.test(raw)) {
            await sleep(wait + 500, controller.signal);
            continue;
          }
        }
        const f = friendlyError(provider, r.status, raw);
        throw new AiError(f.message, { status: r.status, kind: f.kind, raw });
      }
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.aborted)) {
        if (timedOut) {
          throw new AiError(`The AI did not answer within ${Math.round(timeoutMs / 1000)}s.${isLocalUrl ? ' The local model is too slow: use a smaller vision model, or a cloud AI service.' : ' Try again, or zoom onto one plan to make the job smaller.'}`, { kind: 'timeout' });
        }
        throw new AiError('Stopped.', { aborted: true });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  function cleanEndpoint(cfg) {
    const def = PROVIDERS[cfg.provider]?.defaultEndpoint || '';
    const ep = PROVIDERS[cfg.provider]?.hasEndpoint ? cfg.endpoint || def : def;
    return String(ep).trim().replace(/\/+$/, '');
  }

  function keyFor(cfg) {
    return useServerKey(cfg.provider) ? 'server-managed' : String(cfg.apiKey || '').trim();
  }

  // Gemini: key in a header for direct calls (stays out of URLs); in the query for the server proxy
  function geminiAuth(cfg, url) {
    const key = keyFor(cfg);
    if (goesDirect('gemini')) return { url, headers: { 'x-goog-api-key': key } };
    return { url: url + (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(key), headers: {} };
  }

  async function listModels(cfg, signal = null) {
    const provider = cfg.provider;
    const base = cleanEndpoint(cfg);
    const apiKey = keyFor(cfg);
    const opts = { method: 'GET', provider, signal };

    let list = [];
    if (provider === 'ollama') {
      const data = await requestJson(`${base}/api/tags`, opts);
      list = (data.models || []).map((m) => m.name).filter(Boolean);
    } else if (provider === 'lmstudio') {
      const data = await requestJson(`${base}/v1/models`, opts);
      list = (data.data || []).map((m) => m.id).filter(Boolean);
    } else if (provider === 'gemini') {
      if (!apiKey) throw new AiError('Paste your Gemini API key first.', { kind: 'key' });
      const a = geminiAuth(cfg, `${base}/v1beta/models?pageSize=1000`);
      const data = await requestJson(a.url, { ...opts, headers: a.headers });
      list = (data.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => (m.name || '').replace(/^models\//, ''))
        .filter(Boolean);
    } else if (provider === 'claude') {
      if (!apiKey) throw new AiError('Paste your Anthropic API key first.', { kind: 'key' });
      const data = await requestJson(`${base}/v1/models?limit=100`, {
        ...opts,
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }
      });
      list = (data.data || []).map((m) => m.id).filter(Boolean);
    } else if (provider === 'openrouter') {
      const data = await requestJson(`${base}/api/v1/models`, { ...opts, headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} });
      list = (data.data || [])
        .filter((m) => !m.architecture || !Array.isArray(m.architecture.input_modalities) || m.architecture.input_modalities.includes('image'))
        .map((m) => m.id)
        .filter(Boolean);
    } else {
      if (!apiKey) throw new AiError('Paste your OpenAI API key first.', { kind: 'key' });
      const data = await requestJson(`${base}/v1/models`, { ...opts, headers: { Authorization: `Bearer ${apiKey}` } });
      list = (data.data || []).map((m) => m.id).filter(Boolean);
    }

    // Put the models best suited to reading plans first
    return list.sort((a, b) => modelScore(provider, b) - modelScore(provider, a) || a.localeCompare(b));
  }

  // ---------- picking a good vision model automatically (no model IDs for the user to know) ----------
  function versionOf(name) {
    // "gemini-2.5-flash" -> 2.5, "claude-sonnet-4-5-20250929" -> 4.5, "claude-3-7-sonnet" -> 3.7, "gpt-4.1-mini" -> 4.1, "gpt-4o" -> 4.05
    const n = String(name).toLowerCase().replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, '');
    let m = /(?:^|[-/])(\d+)(?:[.-](\d{1,2}))?(?=[-a-z]|$)/.exec(n.replace(/^[a-z-]*\//, ''));
    if (!m) return 0;
    let v = Number(m[1]) + (m[2] ? Number(m[2]) / 10 : 0);
    if (/gpt-4o/.test(n)) v = 4.05;
    return v;
  }

  function modelScore(provider, name) {
    const n = String(name || '').toLowerCase();
    let s = 0;
    const dated = /-\d{8}$|-\d{4}-\d{2}-\d{2}$|-\d{3,4}$/.test(n) ? -0.5 : 0;
    const preview = /preview|exp|experimental/.test(n) ? -6 : 0;
    if (provider === 'gemini' || (provider === 'openrouter' && n.startsWith('google/gemini'))) {
      if (!/gemini/.test(n) || /tts|image|embedding|aqa|live|audio|learnlm|robotics|computer-use|native|thinking-exp/.test(n)) return -100;
      if (/flash-latest$/.test(n)) return 1000;
      if (/flash-lite/.test(n)) s += 10;
      else if (/flash/.test(n)) s += 40;
      else if (/pro/.test(n)) s += 25;
      s += versionOf(n) * 10 + dated + preview;
      return provider === 'openrouter' ? s + 50 : s;
    }
    if (provider === 'claude' || (provider === 'openrouter' && n.startsWith('anthropic/'))) {
      if (!/claude/.test(n)) return -100;
      if (/sonnet/.test(n)) s += 40;
      else if (/opus/.test(n)) s += 25;
      else if (/haiku/.test(n)) s += 15;
      s += versionOf(n) * 10 + dated;
      return provider === 'openrouter' ? s : s;
    }
    if (provider === 'openai' || (provider === 'openrouter' && n.startsWith('openai/'))) {
      const id = n.replace(/^openai\//, '');
      if (!/^(gpt-(4o|4\.1|5)|o[34])/.test(id) || /audio|realtime|search|transcribe|tts|image|codex|instruct|chat-latest|oss|-pro/.test(id)) return -100;
      if (/nano/.test(id)) s += 5;
      else if (/mini/.test(id)) s += 40;
      else s += 30;
      if (/^o[34]/.test(id)) s -= 15;
      s += versionOf(id) * 10 + dated + preview;
      return provider === 'openrouter' ? s - 5 : s;
    }
    if (provider === 'ollama' || provider === 'lmstudio') return isLikelyVisionModel(n) ? 10 : 0;
    return 0;
  }

  function pickBestModel(provider, models, exclude = []) {
    const pool = (models || []).filter((m) => m && !exclude.includes(m));
    if (!pool.length) return '';
    const best = pool.slice().sort((a, b) => modelScore(provider, b) - modelScore(provider, a))[0];
    return modelScore(provider, best) > -100 ? best : '';
  }

  // Checks the key with a free call (model list) and chooses the model to use. Returns { model, models }.
  async function verifyConnection(cfg, signal = null) {
    const fmt = checkKeyFormat(cfg.provider, keyFor(cfg) === 'server-managed' ? '' : cfg.apiKey);
    // Unknown key formats are still tried (providers change formats); empty, broken or wrong-provider keys are not
    const hardFail = !fmt.ok && (fmt.wrongProvider || !String(cfg.apiKey || '').trim() || /\s/.test(String(cfg.apiKey || '').trim()));
    if (PROVIDERS[cfg.provider]?.needsKey && !useServerKey(cfg.provider) && hardFail) throw new AiError(fmt.message, { kind: 'key', wrongProvider: fmt.wrongProvider });
    if (cfg.provider === 'openrouter') {
      // The OpenRouter model list is public, so check the key itself
      try {
        await requestJson(`${cleanEndpoint(cfg)}/api/v1/key`, { method: 'GET', provider: 'openrouter', signal, headers: { Authorization: `Bearer ${keyFor(cfg)}` } });
      } catch (err) {
        if (err.status === 404) await requestJson(`${cleanEndpoint(cfg)}/api/v1/auth/key`, { method: 'GET', provider: 'openrouter', signal, headers: { Authorization: `Bearer ${keyFor(cfg)}` } });
        else throw err;
      }
    }
    const models = await listModels(cfg, signal);
    const meta = PROVIDERS[cfg.provider] || {};
    let model = String(cfg.model || '').trim();
    if (!meta.cloud) {
      if (models.length === 0) throw new AiError(`${meta.short} is running but has no models. Download a vision model first.`, { kind: 'model' });
      if (!models.includes(model) || !isLikelyVisionModel(model)) model = models.find((m) => isLikelyVisionModel(m)) || models[0];
    } else if (!(cfg.modelPinned && models.includes(model))) {
      model = pickBestModel(cfg.provider, models) || model || meta.defaultModel || '';
    }
    return { model, models };
  }

  function dataUrlParts(dataUrl) {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(dataUrl || ''));
    return m ? { mime: m[1], b64: m[2] } : { mime: 'image/png', b64: String(dataUrl || '').split(',')[1] || '' };
  }

  const NO_TEMPERATURE = /^(openai\/)?(gpt-5|o\d)/i;

  async function sendOnce(cfg, promptText, dataUrlOrNull, model, opts) {
    const provider = cfg.provider;
    const base = cleanEndpoint(cfg);
    const apiKey = keyFor(cfg);
    const wantsJson = /JSON/.test(promptText);
    const img = dataUrlOrNull ? dataUrlParts(dataUrlOrNull) : null;
    const { signal, drop = {} } = opts;

    if (provider === 'gemini') {
      const parts = [{ text: promptText }];
      if (img) parts.push({ inline_data: { mime_type: img.mime, data: img.b64 } });
      const genCfg = { temperature: 0.1, maxOutputTokens: 32768 };
      if (wantsJson && !drop.json) genCfg.responseMimeType = 'application/json';
      if (drop.temperature) delete genCfg.temperature;
      const a = geminiAuth(cfg, `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`);
      const data = await requestJson(a.url, {
        method: 'POST',
        provider,
        signal,
        headers: { 'Content-Type': 'application/json', ...a.headers },
        body: { contents: [{ role: 'user', parts }], generationConfig: genCfg }
      });
      const cand = data.candidates && data.candidates[0];
      const text = cand?.content?.parts?.filter((p) => !p.thought).map((p) => p.text || '').join('') || '';
      if (!text) {
        const block = data.promptFeedback?.blockReason || cand?.finishReason;
        if (block === 'MAX_TOKENS') throw new AiError('Gemini ran out of output space on this sheet. Zoom onto one plan and try again.', { kind: 'size' });
        if (block) throw new AiError(`Gemini returned no answer (${block}). Try again or zoom onto one plan.`, { kind: 'empty' });
      }
      return text;
    }

    if (provider === 'claude') {
      const content = [];
      if (img) content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.b64 } });
      content.push({ type: 'text', text: promptText });
      const body = { model, max_tokens: 16000, messages: [{ role: 'user', content }] };
      if (!drop.temperature) body.temperature = 0.1;
      const data = await requestJson(`${base}/v1/messages`, {
        method: 'POST',
        provider,
        signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true'
        },
        body
      });
      if (data.stop_reason === 'max_tokens' && !(data.content || []).some((c) => c.text && c.text.includes('}'))) {
        throw new AiError('Claude ran out of output space on this sheet. Zoom onto one plan and try again.', { kind: 'size' });
      }
      return (data.content || []).map((c) => c.text || '').join('');
    }

    const local = provider === 'ollama' || provider === 'lmstudio';
    const chatUrl = provider === 'openrouter' ? `${base}/api/v1/chat/completions` : `${base}/v1/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const content = img
      ? [
          { type: 'text', text: promptText },
          { type: 'image_url', image_url: { url: dataUrlOrNull, detail: 'high' } }
        ]
      : promptText;
    const body = { model, messages: [{ role: 'user', content }] };
    const reasoning = NO_TEMPERATURE.test(model);
    if (!drop.temperature && !reasoning) body.temperature = 0.1;
    if (!local) {
      if (provider === 'openai') body.max_completion_tokens = 16000;
      else body.max_tokens = 16000;
      if (reasoning && !drop.reasoning) body.reasoning_effort = 'low';
      if (provider === 'openai' && wantsJson && !drop.json) body.response_format = { type: 'json_object' };
    }
    const data = await requestJson(chatUrl, { method: 'POST', provider, signal, headers, body });
    const msg = data.choices?.[0]?.message;
    let text = msg?.content || '';
    if (Array.isArray(text)) text = text.map((p) => p.text || '').join('');
    if (!text && msg?.refusal) throw new AiError(`The model refused: ${msg.refusal}`, { kind: 'empty' });
    if (!text && data.choices?.[0]?.finish_reason === 'length') throw new AiError('The model ran out of output space on this sheet. Zoom onto one plan and try again.', { kind: 'size' });
    return text;
  }

  // Sends a prompt (+ optional plan image). Self-heals the common failures: an unsupported parameter
  // (temperature / JSON mode / reasoning) is dropped and retried; a retired or missing model is replaced
  // by the best available model for this key (reported through cfg.onModelChange).
  async function sendVisionOrText(cfg, promptText, dataUrlOrNull, options = {}) {
    const provider = cfg.provider;
    const meta = PROVIDERS[provider];
    if (!meta) throw new AiError('Choose an AI service first.', { kind: 'key' });
    const apiKey = keyFor(cfg);
    if (meta.needsKey && !apiKey) throw new AiError(`Paste your ${meta.short} API key first.`, { kind: 'key' });
    let model = String(cfg.model || '').trim() || meta.defaultModel || '';
    const drop = {};
    const triedModels = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        return await sendOnce(cfg, promptText, dataUrlOrNull, model, { signal: options.signal, drop });
      } catch (err) {
        if (err.aborted) throw err;
        const raw = String(err.raw || err.message || '');
        if (err.status === 400 || err.kind === 'request') {
          if (/temperature/i.test(raw) && !drop.temperature) { drop.temperature = true; continue; }
          if (/reasoning/i.test(raw) && !drop.reasoning) { drop.reasoning = true; continue; }
          if (/response_format|json mode|responseMimeType|response_mime_type|json_object/i.test(raw) && !drop.json) { drop.json = true; continue; }
        }
        if (err.kind === 'model' || (err.status === 400 && /model/i.test(raw) && /not|invalid|unsupported|support/i.test(raw))) {
          triedModels.push(model);
          let next = '';
          try { next = pickBestModel(provider, await listModels(cfg, options.signal), triedModels); } catch { /* keep error */ }
          if (next) {
            model = next;
            if (typeof cfg.onModelChange === 'function') cfg.onModelChange(next);
            continue;
          }
        }
        throw err;
      }
    }
    throw new AiError('The AI service kept rejecting the request. Try another provider.', { kind: 'other' });
  }

  async function testConnection(cfg, signal = null) {
    const reply = await sendVisionOrText(cfg, 'Reply with OK only.', null, { signal });
    if (!reply) throw new AiError('The AI answered with an empty reply.', { kind: 'empty' });
    return reply.trim();
  }

  function buildFloorPlanPrompt(roomTypes, specMode = 'standard', pdfTextHints = []) {
    const specHint =
      specMode === 'btr'
        ? 'Building Spec: BTR (Blocks A-C) — distinguish Main Bedroom vs secondary Bedrooms, Open-Plan K/D/L, Kitchen, Bathroom/WC, Utility (MVHR/Water Heater), Hall, Store, External.'
        : specMode === 'lar'
          ? 'Building Spec: LAR (Block D) — distinguish Living, Kitchen, Bedrooms, Bathroom/WC, Utility (MVHR/Water Heater), Hall, Store, External.'
          : 'Building Spec: Standard UK Apartment/Building RCP.';

    const hintsBlock =
      pdfTextHints && pdfTextHints.length > 0
        ? [
            '',
            'Embedded text labels extracted directly from the PDF (normalized x,y in [0..1]):',
            JSON.stringify(pdfTextHints.slice(0, 120))
          ].join('\n')
        : '';

    return [
      'You are an expert architectural BIM & Reflected Ceiling Plan (RCP) reader.',
      'Inspect the floor plan image carefully and return ONLY valid JSON (no markdown, no explanation).',
      specHint,
      'Coordinate system: normalized [x, y] from 0.0 to 1.0 relative to full image width and height ([0,0]=top-left, [1,1]=bottom-right). Use the faint 0.1 dashed coordinate grid and edge ticks (0.1..0.9) on the image to place corners precisely.',
      '',
      'TASKS:',
      '1. ROOMS: Trace EVERY enclosed interior room/space across the ENTIRE apartment footprint (top to bottom, left to right) STRICTLY along its thick inner architectural walls (4 points for rectangles; 6+ points for L/U-shaped rooms, max 40 rooms). Never leave any interior floor area (such as an unlabeled Living / Kitchen / Dining zone next to a Terrace/Balcony) untraced.',
      '   - STRICT WALL BOUNDING: NEVER extend a room box outside the building perimeter walls into white-space margin specification notes, callout text, legend columns, title blocks, revision tables, schedules, or key plans.',
      '   - MULTI-DRAWING SHEETS: If multiple floor plans appear on one sheet, trace ONLY enclosed architectural rooms strictly on their structural/partition walls.',
      '   - Rooms MUST NOT overlap each other. Trace Bathroom / En-suite / WC strictly inside its tiled wet-room walls (do not include hallway door space). An L/U-shaped Hallway/Corridor must wrap around Utility/Bathroom using a 6+ point polygon without overlapping them.',
      '   - ROOMS VS FURNITURE: Create a room only when permanent walls enclose a floor area. Do not split out wardrobes, fitted cupboards, beds, counters, or other furniture as rooms; include them in the containing room. Treat a walk-in wardrobe separately only when it is enclosed by architectural walls and a doorway.',
      '   - Keep true rectangular rooms rectangular and trace L/U-shaped rooms with their actual wall outline; never use a bounding box that includes another room, furniture footprint, or open void.',
      '   - Do NOT merge a Balcony / Terrace / Patio (sliding doors, exterior railings, decking) into Living / K/D/L; trace outdoor spaces separately as "External" (0 ceiling fittings).',
      '   - Do NOT double-count open-plan K/D/L (trace it as one combined Living polygon).',
      '   - Use exact room label from the drawing (e.g. "Bedroom 1", "En-suite", "Open Plan K/D/L", "Utility", "Hallway", "Balcony").',
      '   - If the drawing writes the room\'s floor area (e.g. "12.5 m²", "12.5 sq m", "135 sq ft"), copy it as labelAreaM2 in m² (convert sq ft x 0.0929). Leave it out when no area is written; never estimate it.',
      `   - Map each room to the closest allowed roomType (use "Hall" for apartment internal hallways/foyers, reserve "Corridor" for common building corridors): ${roomTypes.join(', ')}`,
      '2. BEDS: Detect every bed rectangle shown in bedrooms: centre [x,y], horizontal extent widthNorm (left-to-right fraction of image), vertical extent heightNorm (top-to-bottom fraction of image), and headSide ("top"|"bottom"|"left"|"right" where pillows are).',
      '3. SCALE: If a numeric dimension (e.g. "3600", "4.2m", "12\'-0\"") or scale bar is visible, set scaleCalibration.found=true with exact two endpoints [p1, p2] and real distance in mm (convert meters/feet to mm).',
      '   - If NO numeric dimension is readable, estimate from a standard interior door (~850 mm) or double bed (~2000 mm long) and set confidence="estimated".',
      hintsBlock,
      '',
      'Return JSON matching this exact schema:',
      '{',
      '  "scaleCalibration": { "found": true, "confidence": "high", "p1": [0.1, 0.2], "p2": [0.3, 0.2], "mm": 3500, "note": "Width 3500mm" },',
      '  "rooms": [ { "name": "Master Bedroom", "roomType": "Bedroom", "labelAreaM2": 14.2, "polygon": [[0.08,0.10],[0.42,0.10],[0.42,0.48],[0.08,0.48]] } ],',
      '  "beds": [ { "centre": [0.22, 0.28], "widthNorm": 0.16, "heightNorm": 0.13, "headSide": "left" } ]',
      '}'
    ].join('\n');
  }

  // Tolerant JSON reader for replies pasted from desktop chat apps (prose around the JSON, ```json fences,
  // smart quotes, // comments, trailing commas, several {...} blocks).
  function repairJsonText(t) {
    return String(t)
      .replace(/[“”„‟]/g, '"')
      .replace(/[‘’]/g, "'")
      .replace(/ /g, ' ')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/,\s*([}\]])/g, '$1');
  }

  function extractJsonCandidates(text) {
    const src = String(text || '');
    const out = [];
    const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
    let m;
    while ((m = fence.exec(src))) out.push(m[1]);
    // balanced-brace scan for every top-level {...} in the text
    let depth = 0, start = -1, inStr = false, esc = false;
    for (let k = 0; k < src.length; k++) {
      const c = src[k];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') { if (depth === 0) start = k; depth++; }
      else if (c === '}' && depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) { out.push(src.slice(start, k + 1)); start = -1; }
      }
    }
    return out;
  }

  function parseJsonBlock(text) {
    const cands = extractJsonCandidates(text);
    let best = null;
    let lastErr = null;
    for (const c of cands) {
      for (const variant of [c.trim(), repairJsonText(c.trim())]) {
        try {
          const obj = JSON.parse(variant.slice(variant.indexOf('{'), variant.lastIndexOf('}') + 1));
          if (obj && typeof obj === 'object') {
            if (Array.isArray(obj.rooms) || Array.isArray(obj.fittings)) return obj;
            if (!best) best = obj;
          }
          break;
        } catch (e) { lastErr = e; }
      }
    }
    if (best) return best;
    throw new Error(
      lastErr
        ? `The pasted reply has JSON that could not be read (${lastErr.message}). Ask the AI: "Return only the corrected valid JSON".`
        : 'AI response did not contain valid JSON. Paste the full reply, including the { ... } block.'
    );
  }

  // Size (px) of the last plan image handed to a desktop AI app, for pixel-coordinate replies
  let lastImageSize = null;
  function setLastImageSize(w, h) {
    lastImageSize = w > 0 && h > 0 ? { w, h } : null;
  }

  // Desktop chat apps often answer in pixels or percentages instead of 0..1 - convert everything to 0..1
  function normalizeCoordinates(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    const nums = [];
    const visitPt = (pt) => { if (Array.isArray(pt) && pt.length >= 2) nums.push(Number(pt[0]), Number(pt[1])); };
    for (const r of raw.rooms || []) {
      if (Array.isArray(r.polygon)) {
        if (typeof r.polygon[0] === 'number') nums.push(...r.polygon.map(Number));
        else r.polygon.forEach(visitPt);
      }
      if (Array.isArray(r.bbox)) nums.push(...r.bbox.map(Number));
    }
    const maxV = Math.max(0, ...nums.filter((n) => Number.isFinite(n)));
    if (maxV <= 1.5) return raw;
    let fx, fy;
    if (maxV <= 100.5) { fx = fy = 100; }
    else if (lastImageSize && maxV <= Math.max(lastImageSize.w, lastImageSize.h) * 1.05) { fx = lastImageSize.w; fy = lastImageSize.h; }
    else { fx = fy = maxV * 1.02; }
    const nx = (v) => Number(v) / fx;
    const ny = (v) => Number(v) / fy;
    const pt = (p) => (Array.isArray(p) && p.length >= 2 ? [nx(p[0]), ny(p[1])] : p);
    const out = JSON.parse(JSON.stringify(raw));
    for (const r of out.rooms || []) {
      if (Array.isArray(r.polygon)) {
        if (typeof r.polygon[0] === 'number') r.polygon = r.polygon.map((v, i) => (i % 2 === 0 ? nx(v) : ny(v)));
        else r.polygon = r.polygon.map(pt);
      }
      if (Array.isArray(r.bbox)) r.bbox = r.bbox.map((v, i) => (i % 2 === 0 ? nx(v) : ny(v)));
    }
    for (const b of out.beds || []) {
      b.centre = pt(b.centre);
      if (b.widthNorm > 1.5) b.widthNorm = nx(b.widthNorm);
      if (b.heightNorm > 1.5) b.heightNorm = ny(b.heightNorm);
    }
    if (out.scaleCalibration) {
      out.scaleCalibration.p1 = pt(out.scaleCalibration.p1);
      out.scaleCalibration.p2 = pt(out.scaleCalibration.p2);
    }
    return out;
  }

  function orthogonalizePolygon(pts) {
    if (pts.length < 3) return pts;
    // If 4-vertex quad is roughly axis-aligned (within ~8 degrees), snap cleanly to exact rectangle
    if (pts.length === 4) {
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const minX = Math.min(...xs), maxX = Math.max(...xs);
      const minY = Math.min(...ys), maxY = Math.max(...ys);
      const w = maxX - minX, h = maxY - minY;
      const boxArea = w * h;
      let s = 0;
      for (let i = 0; i < 4; i++) {
        const a = pts[i], b = pts[(i + 1) % 4];
        s += a[0] * b[1] - b[0] * a[1];
      }
      const pArea = Math.abs(s) / 2;
      if (boxArea > 0 && pArea / boxArea >= 0.88) {
        return [
          [minX, minY],
          [maxX, minY],
          [maxX, maxY],
          [minX, maxY]
        ];
      }
    }
    // Otherwise snap consecutive near-horizontal / near-vertical segments onto shared axis lines
    const out = pts.map((p) => [p[0], p[1]]);
    for (let i = 0; i < out.length; i++) {
      const a = out[i];
      const b = out[(i + 1) % out.length];
      if (Math.abs(a[0] - b[0]) < 0.012) {
        const avgX = (a[0] + b[0]) / 2;
        a[0] = avgX;
        b[0] = avgX;
      }
      if (Math.abs(a[1] - b[1]) < 0.012) {
        const avgY = (a[1] + b[1]) / 2;
        a[1] = avgY;
        b[1] = avgY;
      }
    }
    return out;
  }

  function pointInNormPoly(x, y, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1];
      const xj = poly[j][0], yj = poly[j][1];
      const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function sanitizeFloorPlanResult(raw, roomTypes, pdfTextHints = []) {
    raw = normalizeCoordinates(raw);
    const clamp01 = (v) => Math.max(0.002, Math.min(0.998, Number(v) || 0));
    const polyArea = (pts) => {
      let s = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        s += a[0] * b[1] - b[0] * a[1];
      }
      return Math.abs(s) / 2;
    };

    const rooms = [];
    if (Array.isArray(raw?.rooms)) {
      for (let i = 0; i < raw.rooms.length; i++) {
        const r = raw.rooms[i];
        let rawPoly = r?.polygon;
        // Support [x1, y1, x2, y2] or bbox fallback from local/smaller vision models
        if (!Array.isArray(rawPoly) && Array.isArray(r?.bbox) && r.bbox.length === 4) {
          rawPoly = r.bbox;
        }
        if (Array.isArray(rawPoly) && rawPoly.length === 4 && typeof rawPoly[0] === 'number') {
          const [x1, y1, x2, y2] = rawPoly;
          rawPoly = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
        }
        if (!Array.isArray(rawPoly) || rawPoly.length < 3) continue;
        let pts = [];
        for (const p of rawPoly) {
          if (!Array.isArray(p) || p.length < 2) continue;
          const pt = [clamp01(p[0]), clamp01(p[1])];
          const prev = pts[pts.length - 1];
          if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 0.004) pts.push(pt);
        }
        pts = orthogonalizePolygon(pts);
        const area = polyArea(pts);
        if (pts.length < 3 || area < 0.0018 || area > 0.88) continue;

        let name = String(r.name || '').trim();
        // If name is missing or generic ("Room 1") and PDF has embedded text inside this room, use the best text label
        if ((!name || /^room\s*\d*$/i.test(name)) && pdfTextHints.length > 0) {
          const insideTexts = pdfTextHints
            .filter((t) => pointInNormPoly(t.x, t.y, pts) && /[a-zA-Z]{3,}/.test(t.text) && !/^(m2|mm|scale)$/i.test(t.text))
            .map((t) => t.text);
          if (insideTexts.length > 0) name = insideTexts.slice(0, 2).join(' ');
        }
        if (!name) name = `Room ${rooms.length + 1}`;

        // Reject hallucinated title-block/legend boxes unless they contain an actual space keyword
        const hasRealSpaceWord = /\b(bed|kitchen|bath|wc|toilet|ensuite|en-suite|living|lounge|dining|office|meeting|store|utility|hall|corridor|lobby|foyer|retail|gym|plant|stair|riser|bin|balcony|terrace|study|pod|studio)\b/i.test(name);
        if (!hasRealSpaceWord && /\b(title\s*block|legend|general\s*notes|revision|drawing\s*no|schedule|key\s*plan|scale\s*bar|north\s*arrow|copyright|do\s*not\s*scale|checked\s*by|sheet)\b/i.test(name)) {
          continue;
        }

        let matchedType = roomTypes.find((t) => t.toLowerCase() === String(r.roomType || '').trim().toLowerCase()) || null;
        if (matchedType === 'Corridor' && /\b(hallway|entrance\s*hall|hall|landing)\b/i.test(name)) {
          matchedType = roomTypes.find((t) => t.toLowerCase() === 'hall') || matchedType;
        }

        // Reject thin border slivers (aspect > 18:1) unless Corridor or External
        const pxs = pts.map((p) => p[0]), pys = pts.map((p) => p[1]);
        const bw = Math.max(...pxs) - Math.min(...pxs);
        const bh = Math.max(...pys) - Math.min(...pys);
        const aspect = Math.max(bw, bh) / Math.max(0.001, Math.min(bw, bh));
        if (aspect > 18 && matchedType !== 'Corridor' && matchedType !== 'External') continue;

        // Deduplicate near-identical overlapping rooms (keeps first tighter entry)
        const cx = pxs.reduce((s, v) => s + v, 0) / pxs.length;
        const cy = pys.reduce((s, v) => s + v, 0) / pys.length;
        const isDup = rooms.some((existing) => {
          const ex = existing.polygon.map((p) => p[0]);
          const ey = existing.polygon.map((p) => p[1]);
          const ecX = ex.reduce((s, v) => s + v, 0) / ex.length;
          const ecY = ey.reduce((s, v) => s + v, 0) / ey.length;
          const ea = polyArea(existing.polygon);
          return pointInNormPoly(cx, cy, existing.polygon) && pointInNormPoly(ecX, ecY, pts) && Math.abs(ea - area) / Math.max(ea, area) < 0.25;
        });
        if (isDup) continue;

        const labelAreaM2 = Number(r.labelAreaM2 ?? r.areaM2);
        rooms.push({
          name,
          roomType: matchedType,
          polygon: pts,
          ...(labelAreaM2 > 0.5 && labelAreaM2 < 2000 ? { labelAreaM2 } : {})
        });
        if (rooms.length >= 40) break;
      }
    }

    // Snap shared wall coordinates across adjacent rooms (within 1.4% of page) for clean alignment
    const snapAxisCoords = (idx) => {
      const vals = [];
      for (const rm of rooms) for (const p of rm.polygon) vals.push(p[idx]);
      vals.sort((a, b) => a - b);
      const clusters = [];
      for (const v of vals) {
        if (clusters.length > 0 && Math.abs(v - clusters[clusters.length - 1].avg) < 0.014) {
          const c = clusters[clusters.length - 1];
          c.items.push(v);
          c.avg = c.items.reduce((s, x) => s + x, 0) / c.items.length;
        } else {
          clusters.push({ items: [v], avg: v });
        }
      }
      for (const rm of rooms) {
        for (const p of rm.polygon) {
          const hit = clusters.find((c) => Math.abs(p[idx] - c.avg) < 0.014);
          if (hit) p[idx] = Number(hit.avg.toFixed(4));
        }
      }
    };
    snapAxisCoords(0);
    snapAxisCoords(1);

    // Trim rectangular Hall/Corridor edges back to adjacent enclosed rooms so they don't cut into bedrooms/bathrooms
    const isBox4 = (poly) => poly.length === 4 &&
      Math.abs(poly[0][1] - poly[1][1]) < 1e-3 &&
      Math.abs(poly[1][0] - poly[2][0]) < 1e-3 &&
      Math.abs(poly[2][1] - poly[3][1]) < 1e-3 &&
      Math.abs(poly[3][0] - poly[0][0]) < 1e-3;
    const isCirculationRoom = (rm) => rm.roomType === 'Hall' || rm.roomType === 'Corridor' || /\b(hall|hallway|corridor|landing|foyer)\b/i.test(rm.name || '');
    for (const hall of rooms) {
      if (!isCirculationRoom(hall) || !isBox4(hall.polygon)) continue;
      let hx0 = Math.min(...hall.polygon.map((p) => p[0])), hx1 = Math.max(...hall.polygon.map((p) => p[0]));
      let hy0 = Math.min(...hall.polygon.map((p) => p[1])), hy1 = Math.max(...hall.polygon.map((p) => p[1]));
      for (const enc of rooms) {
        if (enc === hall || isCirculationRoom(enc) || !isBox4(enc.polygon)) continue;
        const ex0 = Math.min(...enc.polygon.map((p) => p[0])), ex1 = Math.max(...enc.polygon.map((p) => p[0]));
        const ey0 = Math.min(...enc.polygon.map((p) => p[1])), ey1 = Math.max(...enc.polygon.map((p) => p[1]));
        const ox0 = Math.max(hx0, ex0), ox1 = Math.min(hx1, ex1);
        const oy0 = Math.max(hy0, ey0), oy1 = Math.min(hy1, ey1);
        const ow = ox1 - ox0, oh = oy1 - oy0;
        if (ow <= 0.004 || oh <= 0.004) continue;
        const hw = hx1 - hx0, hh = hy1 - hy0, ew = ex1 - ex0, eh = ey1 - ey0;
        if (ow >= hw * 0.65 || ow >= ew * 0.75) {
          if (ey1 <= hy1 && oh <= hh * 0.45 && ey1 < hy1 - 0.015) hy0 = ey1;
          else if (ey0 >= hy0 && oh <= hh * 0.45 && ey0 > hy0 + 0.015) hy1 = ey0;
        } else if (oh >= hh * 0.65 || oh >= eh * 0.75) {
          if (ex1 <= hx1 && ow <= hw * 0.45 && ex1 < hx1 - 0.015) hx0 = ex1;
          else if (ex0 >= hx0 && ow <= hw * 0.45 && ex0 > hx0 + 0.015) hx1 = ex0;
        }
      }
      if (hx1 - hx0 > 0.02 && hy1 - hy0 > 0.02) {
        hall.polygon = [[hx0, hy0], [hx1, hy0], [hx1, hy1], [hx0, hy1]];
      }
    }

    const beds = [];
    if (Array.isArray(raw?.beds)) {
      for (const b of raw.beds) {
        if (!Array.isArray(b?.centre) || b.centre.length < 2) continue;
        // Axis-aligned horizontal/vertical extents (fallback to lengthNorm/widthNorm if model used old schema)
        let wNorm = Number(b.widthNorm);
        let hNorm = Number(b.heightNorm);
        if (!(hNorm > 0)) {
          const deg = Math.abs(Number(b.angleDeg) || 0) % 180;
          const lOld = Number(b.lengthNorm) || 0.14;
          const wOld = Number(b.widthNorm) || 0.1;
          if (Math.abs(deg - 90) <= 20) {
            wNorm = wOld;
            hNorm = lOld;
          } else {
            wNorm = lOld;
            hNorm = wOld;
          }
        }
        wNorm = Math.max(0.025, Math.min(0.38, wNorm || 0.14));
        hNorm = Math.max(0.025, Math.min(0.38, hNorm || 0.12));
        const bCentre = [clamp01(b.centre[0]), clamp01(b.centre[1])];
        // Drop beds hallucinated outside all rooms (e.g. inside margins or title block)
        if (rooms.length > 0) {
          const hostRoom = rooms.find((rm) => pointInNormPoly(bCentre[0], bCentre[1], rm.polygon));
          if (!hostRoom) continue;
          if (hostRoom.roomType && !/bed|living|studio/i.test(hostRoom.roomType) && !/bed|studio/i.test(hostRoom.name)) {
            continue;
          }
        }
        beds.push({
          centre: bCentre,
          widthNorm: wNorm,
          heightNorm: hNorm,
          headSide: String(b.headSide || '').toLowerCase()
        });
      }
    }

    let scaleCalibration = null;
    const sc = raw?.scaleCalibration;
    if (sc?.found && Array.isArray(sc.p1) && Array.isArray(sc.p2)) {
      const mmVal = Number(sc.mm);
      const p1 = [clamp01(sc.p1[0]), clamp01(sc.p1[1])];
      const p2 = [clamp01(sc.p2[0]), clamp01(sc.p2[1])];
      const distNorm = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
      if (mmVal >= 300 && mmVal <= 50000 && distNorm > 0.01) {
        scaleCalibration = {
          found: true,
          confidence: sc.confidence || 'high',
          p1,
          p2,
          mm: mmVal,
          note: String(sc.note || '')
        };
      }
    }

    return { scaleCalibration, rooms, beds };
  }

  function bedGeometryFromNormalized(bed, imageWidth, imageHeight) {
    const horizontalPx = (Number(bed.widthNorm) || Number(bed.lengthNorm) || 0.14) * imageWidth;
    const verticalPx = (Number(bed.heightNorm) || Number(bed.widthNorm) || 0.12) * imageHeight;
    const horizontal = horizontalPx >= verticalPx;
    return {
      centrePx: {
        x: Number(bed.centre[0]) * imageWidth,
        y: Number(bed.centre[1]) * imageHeight
      },
      lengthPx: Math.max(horizontalPx, verticalPx),
      widthPx: Math.min(horizontalPx, verticalPx),
      angleRad: horizontal ? 0 : Math.PI / 2,
      // Which end the headboard is on (against the wall), when the AI says so
      ...(['top', 'bottom', 'left', 'right'].includes(String(bed.headSide || '').toLowerCase()) ? { headSide: String(bed.headSide).toLowerCase() } : {})
    };
  }

  function drawNormalizedGrid(ctx, w, h) {
    ctx.save();
    ctx.strokeStyle = 'rgba(37, 99, 235, 0.22)';
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 5]);
    const fontPx = Math.max(10, Math.round(Math.min(w, h) * 0.011));
    ctx.font = `700 ${fontPx}px sans-serif`;
    ctx.textBaseline = 'middle';
    for (let k = 1; k <= 9; k++) {
      const f = k / 10;
      const x = Math.round(f * w);
      const y = Math.round(f * h);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();

      const lbl = f.toFixed(1);
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.86)';
      ctx.fillRect(x - 13, 3, 26, fontPx + 4);
      ctx.fillRect(3, y - fontPx / 2 - 2, 26, fontPx + 4);
      ctx.fillStyle = '#1d4ed8';
      ctx.textAlign = 'center';
      ctx.fillText(lbl, x, 5 + fontPx / 2);
      ctx.textAlign = 'left';
      ctx.fillText(lbl, 6, y);
      ctx.setLineDash([5, 5]);
    }
    ctx.restore();
  }

  // Trim blank outer sheet margins (> 10% uniform border) and auto-invert dark CAD screenshots for crisp Vision AI precision
  function prepareCanvasForAi(canvas, maxDim = 1800, cropMargins = false, drawGrid = true, maxBytes = 0) {
    let sx = 0, sy = 0, sw = canvas.width || 1, sh = canvas.height || 1;
    let isDarkCad = false;
    let cadBg = 35;
    try {
      const probe = document.createElement('canvas');
      const ps = Math.min(1, 320 / Math.max(sw, sh));
      probe.width = Math.max(1, Math.round(sw * ps));
      probe.height = Math.max(1, Math.round(sh * ps));
      const pctx = probe.getContext('2d');
      pctx.drawImage(canvas, 0, 0, probe.width, probe.height);
      const pw = probe.width, ph = probe.height, tot = pw * ph;
      const pd = pctx.getImageData(0, 0, pw, ph).data;
      const lumas = new Float32Array(tot);
      const darkHist = new Uint32Array(120);
      let darkCount = 0;
      for (let i = 0; i < tot; i++) {
        const l = 0.299 * pd[i * 4] + 0.587 * pd[i * 4 + 1] + 0.114 * pd[i * 4 + 2];
        lumas[i] = l;
        if (l < 110) {
          darkCount++;
          darkHist[Math.max(0, Math.min(119, Math.round(l)))]++;
        }
      }
      isDarkCad = tot > 0 && darkCount / tot > 0.40;
      if (isDarkCad) {
        let bestL = 35;
        for (let v = 0; v < 100; v++) if (darkHist[v] > darkHist[bestL]) bestL = v;
        cadBg = bestL;
      }
      if (cropMargins) {
        // Flood-fill uniform outer white/black borders from all 4 corners so half-white margins don't shrink the plan
        const ext = new Uint8Array(tot);
        const seedCorner = (sx0, sy0) => {
          const base = lumas[sy0 * pw + sx0];
          const q = [sy0 * pw + sx0];
          ext[q[0]] = 1;
          for (let h = 0; h < q.length; h++) {
            const idx = q[h];
            const x = idx % pw, y = (idx / pw) | 0;
            const tryNb = (ni) => {
              if (!ext[ni] && Math.abs(lumas[ni] - base) <= 14) { ext[ni] = 1; q.push(ni); }
            };
            if (x > 0) tryNb(idx - 1);
            if (x < pw - 1) tryNb(idx + 1);
            if (y > 0) tryNb(idx - pw);
            if (y < ph - 1) tryNb(idx + pw);
          }
        };
        seedCorner(0, 0);
        seedCorner(pw - 1, 0);
        seedCorner(0, ph - 1);
        seedCorner(pw - 1, ph - 1);

        const bgRef = isDarkCad ? cadBg : lumas[0];
        let minPx = pw, minPy = ph, maxPx = -1, maxPy = -1;
        for (let y = 0; y < ph; y++) {
          for (let x = 0; x < pw; x++) {
            const idx = y * pw + x;
            if (ext[idx]) continue;
            if (Math.abs(lumas[idx] - bgRef) > 20) {
              if (x < minPx) minPx = x;
              if (x > maxPx) maxPx = x;
              if (y < minPy) minPy = y;
              if (y > maxPy) maxPy = y;
            }
          }
        }
        if (maxPx > minPx + 10 && maxPy > minPy + 10) {
          const pad = 6;
          const cx0 = Math.max(0, minPx - pad) / pw;
          const cy0 = Math.max(0, minPy - pad) / ph;
          const cx1 = Math.min(pw, maxPx + pad) / pw;
          const cy1 = Math.min(ph, maxPy + pad) / ph;
          const areaFrac = (cx1 - cx0) * (cy1 - cy0);
          if (areaFrac >= 0.25 && areaFrac <= 0.94) {
            sx = Math.round(cx0 * sw);
            sy = Math.round(cy0 * sh);
            sw = Math.max(1, Math.round((cx1 - cx0) * sw));
            sh = Math.max(1, Math.round((cy1 - cy0) * sh));
          }
        }
      }
    } catch { /* ignore if canvas tainted */ }

    const cropBox = {
      x0: sx / (canvas.width || 1),
      y0: sy / (canvas.height || 1),
      w: sw / (canvas.width || 1),
      h: sh / (canvas.height || 1)
    };

    const curMax = Math.max(sw, sh) || 1;
    const targetScale = curMax < 1100 ? Math.min(2, 1400 / curMax) : Math.min(1, maxDim / curMax);
    const tmp = document.createElement('canvas');
    tmp.width = Math.max(1, Math.round(sw * targetScale));
    tmp.height = Math.max(1, Math.round(sh * targetScale));
    const ctx = tmp.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, tmp.width, tmp.height);
    ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, tmp.width, tmp.height);

    if (isDarkCad) {
      try {
        const imgData = ctx.getImageData(0, 0, tmp.width, tmp.height);
        const d = imgData.data;
        const floorCut = cadBg + 7;
        for (let i = 0; i < d.length; i += 4) {
          const luma = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          if (luma <= floorCut) {
            d[i] = d[i + 1] = d[i + 2] = 255;
          } else {
            const rel = Math.min(1, (luma - floorCut) / 78);
            const ink = Math.round(255 * (1 - Math.pow(rel, 0.65)));
            d[i] = d[i + 1] = d[i + 2] = ink;
          }
        }
        ctx.putImageData(imgData, 0, 0);
      } catch { /* ignore */ }
    }

    if (drawGrid) drawNormalizedGrid(ctx, tmp.width, tmp.height);

    return { dataUrl: encodeForAi(tmp, maxBytes), cropBox, width: tmp.width, height: tmp.height };
  }

  // PNG keeps thin CAD lines sharp. Very dense sheets can exceed provider image limits (Claude 5 MB,
  // hosted proxy 4.5 MB), so fall back to a high-quality JPEG, then to a smaller size.
  const DEFAULT_MAX_IMAGE_BYTES = 3.4 * 1024 * 1024;
  function encodeForAi(canvas, limit) {
    const MAX_IMAGE_BYTES = limit > 0 ? limit : DEFAULT_MAX_IMAGE_BYTES;
    const bytesOf = (url) => Math.floor((url.length - url.indexOf(',') - 1) * 0.75);
    let url = canvas.toDataURL('image/png');
    if (bytesOf(url) <= MAX_IMAGE_BYTES) return url;
    url = canvas.toDataURL('image/jpeg', 0.92);
    if (bytesOf(url) <= MAX_IMAGE_BYTES) return url;
    const small = document.createElement('canvas');
    const k = Math.sqrt(MAX_IMAGE_BYTES / bytesOf(url)) * 0.9;
    small.width = Math.max(1, Math.round(canvas.width * k));
    small.height = Math.max(1, Math.round(canvas.height * k));
    const sctx = small.getContext('2d');
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(canvas, 0, 0, small.width, small.height);
    return small.toDataURL('image/jpeg', 0.9);
  }

  function unmapResultFromCrop(result, cropBox) {
    if (!cropBox || (cropBox.x0 === 0 && cropBox.y0 === 0 && cropBox.w === 1 && cropBox.h === 1)) {
      return result;
    }
    const mapPt = (pt) => [
      Math.max(0.002, Math.min(0.998, cropBox.x0 + pt[0] * cropBox.w)),
      Math.max(0.002, Math.min(0.998, cropBox.y0 + pt[1] * cropBox.h))
    ];
    return {
      scaleCalibration: result.scaleCalibration
        ? {
            ...result.scaleCalibration,
            p1: mapPt(result.scaleCalibration.p1),
            p2: mapPt(result.scaleCalibration.p2)
          }
        : null,
      rooms: (result.rooms || []).map((rm) => ({
        ...rm,
        polygon: (rm.polygon || []).map(mapPt)
      })),
      beds: (result.beds || []).map((b) => ({
        ...b,
        centre: mapPt(b.centre),
        widthNorm: b.widthNorm * cropBox.w,
        heightNorm: b.heightNorm * cropBox.h
      }))
    };
  }

  function canvasToPngDataUrl(canvas, maxDim = 1800, drawGrid = true) {
    return prepareCanvasForAi(canvas, maxDim, false, drawGrid).dataUrl;
  }

  async function detectFloorPlan(cfg, canvas, roomTypes, options = {}) {
    const progress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const isLocal = cfg.provider === 'ollama' || cfg.provider === 'lmstudio';
    const maxDim = isLocal ? 1600 : 2400;
    progress('prepare');
    const { dataUrl, cropBox, width, height } = prepareCanvasForAi(canvas, maxDim, true);
    setLastImageSize(width, height);
    const rawHints = options.pdfTextHints || [];
    const croppedHints = rawHints
      .map((t) => ({
        text: t.text,
        x: Number(((t.x - cropBox.x0) / (cropBox.w || 1)).toFixed(3)),
        y: Number(((t.y - cropBox.y0) / (cropBox.h || 1)).toFixed(3))
      }))
      .filter((t) => t.x >= 0 && t.x <= 1 && t.y >= 0 && t.y <= 1);
    const prompt = buildFloorPlanPrompt(roomTypes, options.specMode || 'standard', croppedHints);
    progress('send');
    let rawText = await sendVisionOrText(cfg, prompt, dataUrl, { signal: options.signal });
    progress('read');
    let parsed;
    try {
      parsed = parseJsonBlock(rawText);
    } catch (firstErr) {
      // One automatic repair round: ask the same model to return only valid JSON
      progress('repair');
      rawText = await sendVisionOrText(
        cfg,
        'Your previous answer was not valid JSON. Return ONLY the corrected JSON object (no markdown, no prose) for this answer:\n' + String(rawText || '').slice(0, 60000),
        null,
        { signal: options.signal }
      );
      parsed = parseJsonBlock(rawText);
    }
    const sanitized = sanitizeFloorPlanResult(parsed, roomTypes, croppedHints);
    const result = unmapResultFromCrop(sanitized, cropBox);
    if (!result.rooms || result.rooms.length === 0) {
      throw new AiError('The AI did not find any rooms on this plan. Zoom onto one floor plan and try again, or draw rooms with Draw Room.', { kind: 'empty' });
    }
    progress('done');
    return result;
  }

  async function improveRoomLayout(cfg, roomMm, bedsMm, match, ruleSet, currentFixtures, Geo) {
    const angle = Geo.axisAngle(roomMm.polygonMm);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const localPts = roomMm.polygonMm.map((p) => ({ x: p.x * cos + p.y * sin, y: -p.x * sin + p.y * cos }));
    const u0 = Math.min(...localPts.map((p) => p.x));
    const v0 = Math.min(...localPts.map((p) => p.y));
    const toLocal = (p) => ({ x: Math.round(p.x * cos + p.y * sin - u0), y: Math.round(-p.x * sin + p.y * cos - v0) });
    const toWorld = (q) => {
      const u = q.x + u0, v = q.y + v0;
      return { x: Math.round(u * cos - v * sin), y: Math.round(u * sin + v * cos) };
    };

    const outlineLocal = roomMm.polygonMm.map(toLocal).map((p) => [p.x, p.y]);
    const draftLocal = currentFixtures.map((f) => {
      const lp = toLocal(f.point);
      return { category: f.category, x: lp.x, y: lp.y };
    });
    const roomBeds = bedsMm.filter((b) => Geo.pointInPolygon(b.centre, roomMm.polygonMm)).map((b) => {
      const lc = toLocal(b.centre);
      return { x: lc.x, y: lc.y, lengthMm: Math.round(b.lengthMm), widthMm: Math.round(b.widthMm) };
    });

    const rulesSummary = match.rules.map((r) => ({
      category: r.category,
      pattern: r.pattern,
      spacingMm: r.spacingMm,
      minSpacingMm: r.minSpacingMm,
      wallOffsetMm: r.wallOffsetMm,
      coverageRadiusMm: r.coverageRadiusMm,
      maxPerRoom: r.maxPerRoom,
      targetLux: r.targetLux
    }));

    const prompt = [
      'You are a senior UK building services engineer laying out a reflected ceiling plan (RCP) for one room.',
      `Room: "${roomMm.name}" (${match.roomType}, ${Geo.areaM2(roomMm.polygonMm).toFixed(1)} m2).`,
      'Coordinates are in local millimetres relative to room lower-left [0,0].',
      `Outline polygon (mm): ${JSON.stringify(outlineLocal)}`,
      roomBeds.length ? `Beds (keep ALL fittings clear of bed): ${JSON.stringify(roomBeds)}` : 'Beds: none',
      `Rules: ${JSON.stringify(rulesSummary)}`,
      `Current rule draft: ${JSON.stringify(draftLocal)}`,
      'Align lights in clean straight rows/columns, place diffusers on grid midlines, keep sprinklers/detectors clear of walls and lights.',
      'Return ONLY JSON: {"summary":"short note","fittings":[{"category":"Lights|Diffusers|Sprinklers|Detectors","x":1200,"y":1500}]}'
    ].join('\n');

    const raw = await sendVisionOrText(cfg, prompt, null);
    const parsed = parseJsonBlock(raw);
    if (!Array.isArray(parsed.fittings) || parsed.fittings.length === 0) {
      throw new Error('AI returned no fittings for this room.');
    }

    const candidateFixtures = [];
    let idx = 1;
    for (const item of parsed.fittings) {
      const cat = CrediffRcp.Rules.RcpCategory.normalize(item.category);
      const rule = match.ruleFor(cat);
      if (!rule) continue;
      const worldPt = toWorld({ x: Number(item.x) || 0, y: Number(item.y) || 0 });
      if (!Geo.pointInPolygon(worldPt, roomMm.polygonMm)) {
        throw new Error(`AI placed a ${cat} outside the room boundary; keeping rule layout.`);
      }
      candidateFixtures.push({
        id: `ai_fx_${roomMm.id}_${idx++}`,
        roomId: roomMm.id,
        roomName: roomMm.name,
        roomType: match.roomType,
        category: cat,
        lightingStyle: currentFixtures.find((f) => f.category === cat)?.lightingStyle || '',
        familyHint: rule.family || '',
        fittingSizeMm: rule.fittingSizeMm,
        coverageRadiusMm: rule.coverageRadiusMm,
        point: worldPt,
        ideal: worldPt,
        shiftMm: 0,
        axisAngle: angle,
        ceilingMm: currentFixtures[0]?.ceilingMm || 2600,
        byHand: false,
        byAi: true
      });
    }

    const checkIssues = CrediffRcp.Planner.checkLayout([roomMm], bedsMm, candidateFixtures, ruleSet);
    const blocking = checkIssues.filter((i) => i.severity === 'Error' || i.kind === 'Wall' || i.kind === 'Clash' || i.kind === 'Bed');
    if (blocking.length > 0) {
      throw new Error(`AI layout rejected (${blocking[0].message}); rule layout kept.`);
    }
    for (const cat of CrediffRcp.Rules.RcpCategory.PlacementOrder) {
      const draftCount = currentFixtures.filter((f) => f.category === cat).length;
      const aiCount = candidateFixtures.filter((f) => f.category === cat).length;
      if (aiCount < draftCount) {
        throw new Error(`AI placed fewer ${cat} (${aiCount} vs ${draftCount}); rule layout kept.`);
      }
    }

    return { summary: parsed.summary || 'AI layout checked & applied.', fixtures: candidateFixtures };
  }

  // Moves each straight edge of an AI-traced room onto the inner face of the nearest wall drawn on the plan.
  // AI apps estimate outlines by eye from a scaled image, so edges are often a few hundred mm off: inside the
  // wall, into the next room or short of it. polyPx: [{x,y}] in plan px. field: { w, h, k, dist } where dist is
  // 0 on wall pixels (plan px * k = field px). Returns { polygon, snapped } (polygon unchanged when unsure).
  function snapRoomToWallField(polyPx, field, opts = {}) {
    const keep = { polygon: polyPx, snapped: 0 };
    if (!field || !field.dist || !Array.isArray(polyPx) || polyPx.length < 4) return keep;
    const { w, h, k, dist } = field;
    const P = polyPx.map((p) => ({ x: p.x * k, y: p.y * k }));
    const n = P.length;
    const isH = (a, b) => Math.abs(a.y - b.y) < 1 && Math.abs(a.x - b.x) >= 1;
    const isV = (a, b) => Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) >= 1;
    for (let i = 0; i < n; i++) {
      const a = P[i], b = P[(i + 1) % n];
      if (!isH(a, b) && !isV(a, b)) return keep; // only orthogonal outlines
    }
    const inside = (x, y) => {
      let ins = false;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = P[i].x, yi = P[i].y, xj = P[j].x, yj = P[j].y;
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi) ins = !ins;
      }
      return ins;
    };
    const area = (pts) => {
      let s = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        s += a.x * b.y - b.x * a.y;
      }
      return Math.abs(s) / 2;
    };
    const wallAt = (x, y) => {
      const xi = Math.round(x), yi = Math.round(y);
      if (xi < 0 || yi < 0 || xi >= w || yi >= h) return false;
      return dist[yi * w + xi] <= 0.5;
    };
    let tol = Math.max(6, Math.round(opts.tolFrac != null ? opts.tolFrac * Math.max(w, h) : 0.02 * Math.max(w, h)));
    // Never move an edge further than this (plan px), e.g. ~450 mm, so furniture lines far inside are ignored
    if (opts.maxShiftPx > 0) tol = Math.max(3, Math.round(opts.maxShiftPx * k));

    // Per edge: fixed coordinate (y for horizontal, x for vertical)
    const coord = [];
    let snapped = 0;
    for (let i = 0; i < n; i++) {
      const a = P[i], b = P[(i + 1) % n];
      const horiz = isH(a, b);
      const c0 = horiz ? a.y : a.x;
      const lo = horiz ? Math.min(a.x, b.x) : Math.min(a.y, b.y);
      const hi = horiz ? Math.max(a.x, b.x) : Math.max(a.y, b.y);
      const len = hi - lo;
      // Outward direction: the side of the edge midpoint that is outside the room
      const mid = (lo + hi) / 2;
      const probe = Math.min(3, len / 4);
      const outSign = horiz ? (inside(mid, c0 + probe) ? -1 : 1) : (inside(c0 + probe, mid) ? -1 : 1);
      if (len < 4) {
        coord.push(c0);
        continue;
      }
      const samples = [];
      const ns = Math.max(8, Math.min(80, Math.round(len / 3)));
      for (let s = 0; s < ns; s++) samples.push(lo + len * (0.1 + (0.8 * s) / (ns - 1)));
      const cov = new Map();
      const coverage = (d) => {
        if (cov.has(d)) return cov.get(d);
        const c = c0 + outSign * d;
        let hit = 0;
        for (const t of samples) if (horiz ? wallAt(t, c) : wallAt(c, t)) hit++;
        const v = hit / samples.length;
        cov.set(d, v);
        return v;
      };
      // Inner wall face: wall line at d, open floor just inside it (d - 1)
      let best = null;
      // Mostly-solid wall first; then a short wall that is largely a doorway (less wall, but clean floor inside)
      for (const [need, open] of [[0.5, 0.3], [0.22, 0.06]]) {
        for (let d = -tol; d <= tol; d++) {
          if (coverage(d) >= need && coverage(d - 1) < open) {
            if (best === null || Math.abs(d) < Math.abs(best)) best = d;
          }
        }
        if (best !== null) break;
      }
      if (best === null) {
        coord.push(c0);
      } else {
        coord.push(c0 + outSign * (best - 0.5));
        if (Math.abs(best - 0.5) > 0.75) snapped++;
      }
    }
    // Rebuild corners: vertex i joins edge i-1 and edge i (one horizontal, one vertical)
    const out = [];
    for (let i = 0; i < n; i++) {
      const prev = (i - 1 + n) % n;
      const a = P[i], b = P[(i + 1) % n];
      const horizHere = isH(a, b);
      out.push(horizHere ? { x: coord[prev], y: coord[i] } : { x: coord[i], y: coord[prev] });
    }
    for (let i = 0; i < n; i++) {
      const a = out[i], b = out[(i + 1) % n];
      if (Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1) return keep;
    }
    const ratio = area(out) / Math.max(1, area(P));
    if (!(ratio > 0.6 && ratio < 1.5)) return keep;
    return { polygon: out.map((p) => ({ x: p.x / k, y: p.y / k })), snapped };
  }

  CrediffRcp.AI = {
    PROVIDERS,
    snapRoomToWallField,
    AiError,
    checkKeyFormat,
    verifyConnection,
    pickBestModel,
    modelScore,
    goesDirect,
    useServerKey,
    sendVisionOrText,
    isLikelyVisionModel,
    listModels,
    testConnection,
    detectFloorPlan,
    improveRoomLayout,
    buildFloorPlanPrompt,
    parseJsonBlock,
    setHosted,
    isHosted,
    setLastImageSize,
    sanitizeFloorPlanResult,
    bedGeometryFromNormalized,
    unmapResultFromCrop,
    prepareCanvasForAi,
    canvasToPngDataUrl
  };
})(window);
