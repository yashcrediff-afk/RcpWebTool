const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const requestHandler = require('../server.js');

const isMcpClientLive = requestHandler.isMcpClientLive;
const isBridgePageConnected = requestHandler.isBridgePageConnected;
const prepareUpstream = requestHandler.prepareUpstream;

function callHandler(method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.url = url;
  req.headers = {
    host: `127.0.0.1:${process.env.PORT || 4173}`,
    ...(body === undefined ? {} : { 'content-type': 'application/json' })
  };
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode;
      Object.assign(this.headers, headers);
    },
    end(data = '') { this.body += data; }
  };
  return requestHandler(req, res).then(() => ({
    statusCode: res.statusCode,
    body: res.body ? JSON.parse(res.body) : null
  }));
}

test('only a recent, named MCP client is reported connected to its matching app', () => {
  const now = 100000;
  assert.equal(isMcpClientLive('claude', new Map(), now), false);
  assert.equal(isMcpClientLive('claude', new Map([['Cursor', now]]), now), false);
  assert.equal(isMcpClientLive('claude', new Map([['Claude Desktop', now]]), now), true);
  assert.equal(isMcpClientLive('claude', new Map([['Claude Desktop', now - 45001]]), now), false);
  assert.equal(isMcpClientLive('vscode', new Map([['Cursor', now]]), now), false);
  assert.equal(isMcpClientLive('vscode', new Map([['vscode-agent-host', now]]), now), true);
});

test('a pending long poll keeps the local RCP page connected through the poll interval', () => {
  const now = 100000;
  assert.equal(isBridgePageConnected(now - 15000, false, now), true);
  assert.equal(isBridgePageConnected(now - 31000, false, now), false);
  assert.equal(isBridgePageConnected(now - 60000, true, now), true);
});

test('hosted Gemini proxy preserves a user API key in the Google auth header', () => {
  const key = 'AIzaSyA1234567890abcdefghijklmnopqrstu';
  const result = prepareUpstream(
    'https://generativelanguage.googleapis.com/v1beta/models',
    { 'content-type': 'application/json', 'x-goog-api-key': key },
    true,
    {}
  );
  assert.equal(result.url, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(result.headers['x-goog-api-key'], key);
  assert.ok(!result.url.includes(key));
});

test('live MCP endpoint initializes and advertises the hosted RCP tools', async () => {
  const linkResponse = await callHandler('POST', '/api/live/link', {});
  assert.equal(linkResponse.statusCode, 200);
  const mcpPath = new URL(linkResponse.body.url).pathname;

  const initialize = await callHandler('POST', mcpPath, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'ChatGPT diagnostic', version: '1' }
    }
  });
  assert.equal(initialize.statusCode, 200);
  assert.equal(initialize.body.result.serverInfo.name, 'crediff-rcp-web');

  const listed = await callHandler('POST', mcpPath, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {}
  });
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(
    listed.body.result.tools.map((tool) => tool.name),
    ['rcp_get_plan', 'rcp_place_rooms', 'rcp_get_status', 'rcp_export', 'rcp_clear']
  );
});

// Like callHandler, but resolves when the response is actually sent (long polls answer later)
function callUntilEnd(method, url, body) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.url = url;
    req.headers = { host: `127.0.0.1:${process.env.PORT || 4173}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
    const res = {
      statusCode: 200, headers: {}, body: '',
      setHeader(n, v) { this.headers[n] = v; },
      writeHead(code, h = {}) { this.statusCode = code; Object.assign(this.headers, h); },
      end(data = '') { this.body += data; resolve({ statusCode: this.statusCode, body: this.body ? JSON.parse(this.body) : null }); }
    };
    requestHandler(req, res).catch(reject);
  });
}

test('a restarted server asks the page to send its plan again, but lets a page without a plan wait', async () => {
  const start = Date.now();
  const withPlan = await callUntilEnd('GET', '/api/bridge/poll?wait=5000&clientId=t1&has=1');
  assert.equal(withPlan.statusCode, 200);
  assert.equal(withPlan.body.hasPlan, false);
  assert.ok(Date.now() - start < 1000, 'page with a plan must be told at once');

  const t0 = Date.now();
  const noPlan = await callUntilEnd('GET', '/api/bridge/poll?wait=300&clientId=t2&has=0');
  assert.equal(noPlan.body.hasPlan, false);
  assert.ok(Date.now() - t0 >= 250, 'page without a plan keeps long-polling (no busy loop)');

  await callUntilEnd('POST', '/api/bridge/plan', { clientId: 't1', name: 'plan', png: 'data:image/png;base64,AA' });
  const status = await callUntilEnd('GET', '/api/bridge/status');
  assert.equal(status.body.hasPlan, true);
  const after = await callUntilEnd('GET', '/api/bridge/poll?wait=300&clientId=t1&has=1');
  assert.equal(after.body.hasPlan, true);
});
