const test = require('node:test');
const assert = require('node:assert/strict');

global.window = global;
require('../js/rcp-ai.js');
const AI = global.CrediffRcp.AI;

function mockFetch(handler) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), init, body });
    const r = await handler(String(url), init, body, calls.length);
    return { status: r.status || 200, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body || {})) };
  };
  return calls;
}

test('picks a sensible vision model for each provider', () => {
  assert.equal(AI.pickBestModel('gemini', ['gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-preview-tts', 'gemma-3-27b-it']), 'gemini-2.5-flash');
  assert.equal(AI.pickBestModel('gemini', ['gemini-2.5-flash', 'gemini-flash-latest']), 'gemini-flash-latest');
  assert.equal(AI.pickBestModel('claude', ['claude-3-7-sonnet-20250219', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001']), 'claude-sonnet-4-5-20250929');
  assert.equal(AI.pickBestModel('openai', ['gpt-4o', 'gpt-4.1-mini', 'gpt-4o-realtime-preview', 'gpt-image-1']), 'gpt-4.1-mini');
  assert.equal(AI.pickBestModel('openai', ['tts-1', 'whisper-1']), '');
});

test('recognises keys pasted into the wrong provider', () => {
  assert.equal(AI.checkKeyFormat('gemini', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz').wrongProvider, 'claude');
  assert.equal(AI.checkKeyFormat('openai', 'sk-or-v1-abcdefghijklmnopqrstuvwxyz0123').wrongProvider, 'openrouter');
  assert.equal(AI.checkKeyFormat('claude', 'AIzaSyA1234567890abcdefghijklmnopqrstu').wrongProvider, 'gemini');
  assert.equal(AI.checkKeyFormat('openai', 'sk-proj-abcdefghijklmnopqrstuvwxyz123').ok, true);
  assert.equal(AI.checkKeyFormat('gemini', '').ok, false);
});

test('preserves horizontal and vertical bed orientations when converting plan coordinates', () => {
  const horizontal = AI.bedGeometryFromNormalized(
    { centre: [0.4, 0.6], widthNorm: 0.2, heightNorm: 0.1 },
    1000,
    800
  );
  assert.deepEqual(horizontal, {
    centrePx: { x: 400, y: 480 },
    lengthPx: 200,
    widthPx: 80,
    angleRad: 0
  });

  const vertical = AI.bedGeometryFromNormalized(
    { centre: [0.4, 0.6], widthNorm: 0.1, heightNorm: 0.2 },
    1000,
    800
  );
  assert.deepEqual(vertical, {
    centrePx: { x: 400, y: 480 },
    lengthPx: 160,
    widthPx: 100,
    angleRad: Math.PI / 2
  });
});

test('verifyConnection checks the Gemini key with a header and picks the model', async () => {
  const calls = mockFetch((url) => ({
    body: { models: [
      { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] }
    ] }
  }));
  const r = await AI.verifyConnection({ provider: 'gemini', apiKey: 'AIzaSyA1234567890abcdefghijklmnopqrstu', model: '' });
  assert.equal(r.model, 'gemini-2.5-flash');
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'AIzaSyA1234567890abcdefghijklmnopqrstu');
  assert.ok(!calls[0].url.includes('key='), 'key must not be in the URL for direct calls');
});

test('hosted Gemini key falls back through the same-site proxy if direct access fails', async () => {
  const previousLocation = global.location;
  const wasHosted = AI.isHosted();
  const key = 'AIzaSyA1234567890abcdefghijklmnopqrstu';
  const calls = [];
  AI.setHosted(true, {});
  global.location = { protocol: 'https:' };
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith('https://generativelanguage.googleapis.com/')) throw new TypeError('Failed to fetch');
    return {
      status: 200,
      text: async () => JSON.stringify({
        models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }]
      })
    };
  };
  try {
    const r = await AI.verifyConnection({ provider: 'gemini', apiKey: key, model: '' });
    assert.equal(r.model, 'gemini-2.5-flash');
    assert.equal(calls[1].url, '/api/ai/proxy');
    const proxyBody = JSON.parse(calls[1].init.body);
    assert.equal(proxyBody.headers['x-goog-api-key'], key);
    assert.ok(!proxyBody.url.includes(key));
  } finally {
    AI.setHosted(wasHosted, {});
    if (previousLocation === undefined) delete global.location;
    else global.location = previousLocation;
  }
});

test('a rejected key gives a clear message', async () => {
  mockFetch(() => ({ status: 400, body: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } } }));
  await assert.rejects(
    AI.verifyConnection({ provider: 'gemini', apiKey: 'AIzaSyA1234567890abcdefghijklmnopqrstu' }),
    (err) => err.kind === 'key' && /not accepted/.test(err.message)
  );
});

test('retired model is replaced automatically and reported', async () => {
  let changed = '';
  const calls = mockFetch((url) => {
    if (url.includes('/models?')) return { body: { models: [{ name: 'models/gemini-3-flash', supportedGenerationMethods: ['generateContent'] }] } };
    if (url.includes('gemini-1.5-flash')) return { status: 404, body: { error: { code: 404, message: 'models/gemini-1.5-flash is not found for API version v1beta', status: 'NOT_FOUND' } } };
    return { body: { candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] } };
  });
  const reply = await AI.testConnection({ provider: 'gemini', apiKey: 'AIzaSyA1234567890abcdefghijklmnopqrstu', model: 'gemini-1.5-flash', onModelChange: (m) => { changed = m; } });
  assert.equal(reply, 'OK');
  assert.equal(changed, 'gemini-3-flash');
  assert.ok(calls.some((c) => c.url.includes('gemini-3-flash:generateContent')));
});

test('GPT-5 style models get no temperature, and unsupported params are dropped and retried', async () => {
  const calls = mockFetch((url, init, body, n) => {
    if (body && body.response_format && n === 1) return { status: 400, body: { error: { message: "Unsupported parameter: 'response_format' is not supported with this model." } } };
    return { body: { choices: [{ message: { content: '{"rooms":[]}' } }] } };
  });
  const out = await AI.sendVisionOrText({ provider: 'openai', apiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz123', model: 'gpt-5-mini' }, 'Return JSON', null);
  assert.equal(out, '{"rooms":[]}');
  assert.equal(calls[0].body.temperature, undefined);
  assert.equal(calls[0].body.reasoning_effort, 'low');
  assert.equal(calls[1].body.response_format, undefined);
});

test('busy service is retried, then succeeds', async () => {
  const calls = mockFetch((url, init, body, n) => (n === 1 ? { status: 529, body: { error: { type: 'overloaded_error', message: 'Overloaded' } } } : { body: { content: [{ type: 'text', text: 'OK' }] } }));
  const out = await AI.testConnection({ provider: 'claude', apiKey: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz', model: 'claude-sonnet-4-5' });
  assert.equal(out, 'OK');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.headers['anthropic-dangerous-direct-browser-access'], 'true');
});

test('no API credit is explained in plain words', async () => {
  mockFetch(() => ({ status: 429, body: { error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota' } } }));
  await assert.rejects(
    AI.testConnection({ provider: 'openai', apiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz123', model: 'gpt-4.1-mini' }),
    (err) => err.kind === 'billing'
  );
});
