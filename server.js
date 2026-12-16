'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 4173;
const ROOT = __dirname;

// ---------- Mode: "local" (your PC, 127.0.0.1) or "hosted" (team website behind HTTPS / Vercel) ----------
const IS_VERCEL = process.env.VERCEL === '1' || !!process.env.VERCEL_URL;
const HOSTED = IS_VERCEL || String(process.env.RCP_MODE || 'local').toLowerCase() === 'hosted';
const HOST = process.env.HOST || (HOSTED ? '0.0.0.0' : '127.0.0.1');
const VERCEL_ORIGIN = process.env.VERCEL_PROJECT_PRODUCTION_URL
  ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
  : process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : '';
const PUBLIC_ORIGIN = String(process.env.RCP_PUBLIC_ORIGIN || VERCEL_ORIGIN).replace(/\/+$/, ''); // e.g. https://rcp.example.com
const SESSION_SECRET = String(process.env.RCP_SESSION_SECRET || '');
const SESSION_HOURS = Number(process.env.RCP_SESSION_HOURS) || 8;
const AI_RATE_PER_10MIN = Number(process.env.RCP_AI_RATE) || 40;
const SECURE_COOKIE = PUBLIC_ORIGIN.startsWith('https://');
const SERVER_KEYS = {
  'generativelanguage.googleapis.com': process.env.GEMINI_API_KEY || '',
  'api.openai.com': process.env.OPENAI_API_KEY || '',
  'api.anthropic.com': process.env.ANTHROPIC_API_KEY || '',
  'openrouter.ai': process.env.OPENROUTER_API_KEY || ''
};

// RCP_USERS = "alice=scrypt$<salt>$<hash>;bob=scrypt$..."  (create entries with: node make-user.js)
const USERS = new Map();
for (const part of String(process.env.RCP_USERS || '').split(/[;\n]+/)) {
  const i = part.indexOf('=');
  if (i > 0) USERS.set(part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim());
}
const HAS_SERVER_KEYS = Object.values(SERVER_KEYS).some(Boolean);
const AUTH_ENABLED = HOSTED && (USERS.size > 0 || HAS_SERVER_KEYS);
let hostedConfigError = '';
if (AUTH_ENABLED) {
  const problems = [];
  if (!/^https:\/\//.test(PUBLIC_ORIGIN) && !/^http:\/\/localhost/.test(PUBLIC_ORIGIN)) problems.push('RCP_PUBLIC_ORIGIN must be your https:// address');
  if (SESSION_SECRET.length < 32) problems.push('RCP_SESSION_SECRET must be at least 32 characters');
  if (USERS.size === 0) problems.push('RCP_USERS is empty (run: node make-user.js)');
  if (problems.length) {
    hostedConfigError = 'Hosted mode is not configured:\n - ' + problems.join('\n - ');
    console.error(hostedConfigError);
    if (require.main === module) process.exit(1);
  }
}

const audit = (event, data) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));

function b64url(buf) { return Buffer.from(buf).toString('base64url'); }
function signSession(user) {
  const body = b64url(JSON.stringify({ u: user, exp: Date.now() + SESSION_HOURS * 3600 * 1000 }));
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function readSession(req) {
  const m = /(?:^|;\s*)rcp_session=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [body, sig] = m[1].split('.');
  if (!body || !sig) return null;
  const good = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(good);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const d = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return d.exp > Date.now() && USERS.has(d.u) ? d.u : null;
  } catch { return null; }
}
function verifyPassword(user, password) {
  const rec = USERS.get(String(user || '').toLowerCase());
  const dummy = 'scrypt$00000000000000000000000000000000$' + '0'.repeat(128);
  const [scheme, saltHex, hashHex] = (rec || dummy).split('$');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(password || ''), Buffer.from(saltHex, 'hex'), expected.length);
  return !!rec && crypto.timingSafeEqual(actual, expected);
}
// Tiny in-memory rate limiter: allow `max` hits per `windowMs` per key
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now);
  hits.set(key, arr);
  return false;
}
function rateCount(key, windowMs) {
  const now = Date.now();
  return (hits.get(key) || []).filter((t) => now - t < windowMs).length;
}
function rateAdd(key) {
  const arr = hits.get(key) || [];
  arr.push(Date.now());
  hits.set(key, arr);
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.every((t) => now - t > 3600e3)) hits.delete(k); }, 600e3).unref();
function clientIp(req) {
  if (process.env.RCP_TRUST_PROXY === '1' || IS_VERCEL) return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  return req.socket?.remoteAddress || 'unknown';
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf'
};

// Opens the bundled Claude Desktop extension (Crediff-RCP.mcpb): Claude shows its own install dialog.
// Also removes the old hand-written "crediff-rcp" entry from claude_desktop_config.json so tools are not listed twice.
function installClaudeExtension() {
  const pkg = path.join(ROOT, 'Crediff-RCP.mcpb');
  if (!fs.existsSync(pkg)) {
    if (appIsLive('claude')) return { alreadyInstalled: true }; // this copy was started by the Claude extension
    throw new Error('Crediff-RCP.mcpb is missing from the RcpWebTool folder. Run: node build-extension.js');
  }
  let removedOld = false;
  const cfgFile = path.join(process.env.APPDATA || '', 'Claude', 'claude_desktop_config.json');
  try {
    if (process.env.APPDATA && fs.existsSync(cfgFile)) {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^﻿/, '') || '{}');
      if (cfg.mcpServers && cfg.mcpServers['crediff-rcp']) {
        fs.copyFileSync(cfgFile, cfgFile + '.bak-rcp-ext');
        delete cfg.mcpServers['crediff-rcp'];
        fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
        removedOld = true;
      }
    }
  } catch { /* leave the config untouched if it cannot be read */ }
  if (process.platform === 'win32') {
    const c = spawn('cmd.exe', ['/c', 'start', '', pkg], { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => {});
    c.unref();
  } else {
    const c = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [pkg], { detached: true, stdio: 'ignore' });
    c.on('error', () => {});
    c.unref();
  }
  return { removedOld };
}

function expandWinEnv(raw) {
  return String(raw || '').replace(/%([^%]+)%/g, (_, name) => process.env[name] || `%${name}%`);
}

function findMsixAppIds() {
  const out = [];
  if (process.platform !== 'win32') return out;
  const local = process.env.LOCALAPPDATA || '';
  if (!local) return out;
  try {
    const pkDir = path.join(local, 'Packages');
    for (const d of fs.readdirSync(pkDir)) {
      if (/^Claude_/i.test(d) || /^AnthropicPBC/i.test(d)) {
        out.push({ id: 'claude', name: 'Claude Desktop', launchTarget: `shell:AppsFolder\\${d}!Claude`, kind: 'msix', procHints: ['Claude'] });
      } else if (/^OpenAI\.(ChatGPT|Codex)/i.test(d)) {
        out.push({ id: 'chatgpt', name: 'ChatGPT', launchTarget: `shell:AppsFolder\\${d}!App`, kind: 'msix', procHints: ['ChatGPT', 'Codex'] });
      }
    }
  } catch { /* ignore */ }
  return out;
}

// Which AI app is talking to mcp-server.js right now (from the MCP client name it reports)
const MCP_CLIENT_MATCH = {
  claude: /claude/i,
  cursor: /cursor/i,
  windsurf: /windsurf|codeium/i,
  antigravity: /antigravity/i,
  vscode: /visual studio code|vscode|copilot/i
};
function isMcpClientLive(appId, clients, now = Date.now()) {
  for (const [name, seen] of clients) {
    if (now - seen > 45000) continue;
    if (appId === 'vscode' && /cursor/i.test(name)) continue;
    if (MCP_CLIENT_MATCH[appId] && MCP_CLIENT_MATCH[appId].test(name)) return true;
  }
  return false;
}

function appIsLive(appId) {
  return isMcpClientLive(appId, bridge.mcpClients);
}

// Node to start the connector with: the real node.exe, unless this server runs inside Claude's built-in Node
const NODE_CMD = process.env.ELECTRON_RUN_AS_NODE ? 'node' : process.execPath;

function mcpTargets(appId) {
  const home = os.homedir();
  const appData = process.env.APPDATA || '';
  const local = process.env.LOCALAPPDATA || '';
  if (appId === 'claude') {
    const t = [path.join(appData, 'Claude', 'claude_desktop_config.json')];
    try {
      for (const d of fs.readdirSync(path.join(local, 'Packages'))) {
        if (/^Claude_/i.test(d)) t.push(path.join(local, 'Packages', d, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
      }
    } catch { /* ignore */ }
    return t.map((file) => ({ file, key: 'mcpServers' }));
  }
  if (appId === 'cursor') return [{ file: path.join(home, '.cursor', 'mcp.json'), key: 'mcpServers' }];
  if (appId === 'windsurf') return [{ file: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), key: 'mcpServers' }];
  if (appId === 'antigravity') return [{ file: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'), key: 'mcpServers' }];
  if (appId === 'vscode') {
    const userDir = process.platform === 'win32'
      ? path.join(appData, 'Code', 'User')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'Code', 'User')
        : path.join(home, '.config', 'Code', 'User');
    return [{ file: path.join(userDir, 'mcp.json'), key: 'servers', vscode: true }];
  }
  return [];
}

function readJsonFile(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch {
    // VS Code / Cursor allow comments and trailing commas in their JSON files
    return JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/,\s*([}\]])/g, '$1'));
  }
}

function mcpEntry(vscode) {
  const e = { command: NODE_CMD, args: [path.join(ROOT, 'mcp-server.js')] };
  return vscode ? { type: 'stdio', ...e } : e;
}

function getMcpConfigStatus(appId) {
  const targets = mcpTargets(appId);
  if (!targets.length) return { mcpCapable: false, mcpConfigured: false, liveConnected: false };
  const live = appIsLive(appId);
  const configured = live || targets.some(({ file, key }) => {
    try {
      if (!fs.existsSync(file)) return false;
      const j = readJsonFile(file);
      return !!(j[key] && (j[key]['crediff-rcp'] || j[key]['Crediff-RCP']));
    } catch { return false; }
  });
  return { mcpCapable: true, mcpConfigured: configured, liveConnected: live };
}

// Adds (or updates) the "crediff-rcp" connector in the app's MCP settings file. Keeps a one-time backup.
function configureMcpClient(appId) {
  if (appId === 'claude' && appIsLive('claude')) return { ok: true, file: '' }; // the extension is already active
  const written = [];
  for (const { file, key, vscode } of mcpTargets(appId)) {
    const dir = path.dirname(file);
    const isMainClaude = appId === 'claude' && file.startsWith(path.join(process.env.APPDATA || '', 'Claude'));
    if (appId === 'claude' && !fs.existsSync(dir) && !isMainClaude) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      let cfg = {};
      if (fs.existsSync(file)) {
        cfg = readJsonFile(file);
        if (!fs.existsSync(file + '.bak-rcp')) fs.copyFileSync(file, file + '.bak-rcp');
      }
      cfg[key] = cfg[key] || {};
      cfg[key]['crediff-rcp'] = mcpEntry(vscode);
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
      written.push(file);
    } catch { /* try the next location */ }
  }
  return { ok: written.length > 0, file: written[0] || '' };
}

function discoverDesktopApps() {
  const candidates = [
    { id: 'claude', name: 'Claude Desktop', rawPath: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Claude.lnk', procHints: ['Claude'] },
    { id: 'claude', name: 'Claude Desktop', rawPath: '%LOCALAPPDATA%\\AnthropicClaude\\Claude.exe', procHints: ['Claude'] },
    { id: 'claude', name: 'Claude Desktop', rawPath: '%LOCALAPPDATA%\\Programs\\Claude\\Claude.exe', procHints: ['Claude'] },
    { id: 'claude', name: 'Claude Desktop', rawPath: '%LOCALAPPDATA%\\Claude\\Claude.exe', procHints: ['Claude'] },
    { id: 'chatgpt', name: 'ChatGPT', rawPath: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\ChatGPT.lnk', procHints: ['ChatGPT'] },
    { id: 'chatgpt', name: 'ChatGPT', rawPath: '%LOCALAPPDATA%\\Programs\\ChatGPT\\ChatGPT.exe', procHints: ['ChatGPT'] },
    { id: 'antigravity', name: 'Antigravity', rawPath: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Antigravity.lnk', procHints: ['Antigravity'] },
    { id: 'antigravity', name: 'Antigravity', rawPath: '%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity.exe', procHints: ['Antigravity'] },
    { id: 'cursor', name: 'Cursor', rawPath: '%LOCALAPPDATA%\\Programs\\cursor\\Cursor.exe', procHints: ['Cursor'] },
    { id: 'cursor', name: 'Cursor', rawPath: '%LOCALAPPDATA%\\Cursor\\Cursor.exe', procHints: ['Cursor'] },
    { id: 'windsurf', name: 'Windsurf', rawPath: '%LOCALAPPDATA%\\Programs\\Windsurf\\Windsurf.exe', procHints: ['Windsurf'] },
    { id: 'vscode', name: 'VS Code', rawPath: '%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code.exe', procHints: ['Code'] },
    { id: 'vscode', name: 'VS Code', rawPath: '%ProgramFiles%\\Microsoft VS Code\\Code.exe', procHints: ['Code'] },
    { id: 'windsurf', name: 'Windsurf', rawPath: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Windsurf\\Windsurf.lnk', procHints: ['Windsurf'] },
    { id: 'cursor', name: 'Cursor', rawPath: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Cursor\\Cursor.lnk', procHints: ['Cursor'] },
    { id: 'ollama', name: 'Ollama', rawPath: '%LOCALAPPDATA%\\Programs\\Ollama\\ollama app.exe', procHints: ['ollama app', 'ollama'] },
    { id: 'ollama', name: 'Ollama', rawPath: '%ProgramFiles%\\Ollama\\ollama app.exe', procHints: ['ollama app', 'ollama'] },
    { id: 'lmstudio', name: 'LM Studio', rawPath: '%LOCALAPPDATA%\\LM-Studio\\LM Studio.exe', procHints: ['LM Studio'] },
    { id: 'lmstudio', name: 'LM Studio', rawPath: '%LOCALAPPDATA%\\Programs\\LM Studio\\LM Studio.exe', procHints: ['LM Studio'] }
  ];

  const found = new Map();
  for (const c of candidates) {
    if (found.has(c.id)) continue;
    const p = expandWinEnv(c.rawPath);
    try {
      if (fs.existsSync(p)) {
        found.set(c.id, { id: c.id, name: c.name, path: p, procHints: c.procHints, ...getMcpConfigStatus(c.id) });
      }
    } catch { /* ignore */ }
  }
  for (const msix of findMsixAppIds()) {
    if (!found.has(msix.id)) {
      found.set(msix.id, { id: msix.id, name: msix.name, path: msix.launchTarget, procHints: msix.procHints, ...getMcpConfigStatus(msix.id) });
    }
  }
  return Array.from(found.values());
}

function launchDesktopAppWithPrompt(payload) {
  const apps = discoverDesktopApps();
  const app = apps.find((a) => a.id === payload.id || a.path === payload.path);
  if (!app) throw new Error('Desktop app was not found on this PC.');

  let configuredMcp = false;
  if (app.mcpCapable) {
    configuredMcp = app.mcpConfigured || configureMcpClient(app.id).ok;
  }

  let savedPngPath = '';
  if (payload.imageDataUrl && /^data:image\/png;base64,/i.test(payload.imageDataUrl) && !app.mcpCapable && app.id !== 'ollama' && app.id !== 'lmstudio') {
    try {
      const b64 = payload.imageDataUrl.replace(/^data:image\/png;base64,/i, '');
      savedPngPath = path.join(os.tmpdir(), 'crediff-rcp-plan.png');
      fs.writeFileSync(savedPngPath, Buffer.from(b64, 'base64'));
    } catch { savedPngPath = ''; }
  }

  if (process.platform !== 'win32') {
    const c = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [app.path], { detached: true, stdio: 'ignore' });
    c.on('error', () => {});
    c.unref();
    return { app: app.name, configuredMcp, pasted: false, savedPngPath };
  }

  const promptB64 = Buffer.from(String(payload.prompt || ''), 'utf8').toString('base64');
  const targetB64 = Buffer.from(String(app.path), 'utf8').toString('base64');
  const pngB64 = Buffer.from(savedPngPath, 'utf8').toString('base64');
  const hintsJson = JSON.stringify(app.procHints || [app.name]);
  const isOllama = app.id === 'ollama';

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$target = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${targetB64}'))
$prompt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${promptB64}'))
$pngPath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${pngB64}'))
$hints = '${hintsJson}' | ConvertFrom-Json

if ($prompt) {
  [System.Windows.Forms.Clipboard]::SetText($prompt)
}

Start-Process -FilePath $target | Out-Null

if (${isOllama ? '$true' : '$false'}) { exit 0 }

$wshell = New-Object -ComObject WScript.Shell
$focused = $false
for ($i = 0; $i -lt 16; $i++) {
  Start-Sleep -Milliseconds 350
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($hints -contains $_.ProcessName -or $_.MainWindowTitle -match ($hints -join '|')) }
  $p = $procs | Select-Object -First 1
  if ($p) {
    $wshell.AppActivate($p.Id) | Out-Null
    Start-Sleep -Milliseconds 250
    $focused = $true
    break
  }
}

if ($focused) {
  if ($pngPath -and (Test-Path -LiteralPath $pngPath)) {
    try {
      $img = [System.Drawing.Image]::FromFile($pngPath)
      [System.Windows.Forms.Clipboard]::SetImage($img)
      Start-Sleep -Milliseconds 180
      $wshell.SendKeys('^v')
      Start-Sleep -Milliseconds 500
      $img.Dispose()
    } catch {}
  }
  if ($prompt) {
    [System.Windows.Forms.Clipboard]::SetText($prompt)
    Start-Sleep -Milliseconds 180
    $wshell.SendKeys('^v')
  }
}
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const c = spawn('powershell.exe', ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  c.on('error', () => {});
  c.unref();
  return { app: app.name, configuredMcp, mcpCapable: app.mcpCapable, savedPngPath };
}

function readJsonBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') return Promise.resolve(req.body ? JSON.parse(req.body) : {});
    if (Buffer.isBuffer(req.body)) {
      const txt = req.body.toString('utf8');
      return Promise.resolve(txt ? JSON.parse(txt) : {});
    }
    if (typeof req.body === 'object' && req.body !== null) return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 60 * 1024 * 1024) {
        reject(new Error('Request payload too large (max 60 MB).'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

const BUILD = 'rcp-2026-12-16a';
// Detects when server.js on disk is newer than the code this process is running.
function fileHash(f) {
  try { return crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex'); } catch { return ''; }
}
const SELF_HASH = fileHash(__filename);
const SUPERVISED = process.env.RCP_SUPERVISED === '1'; // started by Start-RcpWebTool.bat, which restarts it
function codeIsStale() {
  const h = fileHash(__filename);
  return !!h && h !== SELF_HASH;
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}


// ---------- MCP bridge: lets Claude (via mcp-server.js) read the plan and place rooms/RCP in the open page ----------
const BRIDGE_POLL_WAIT_MS = 20000;
const BRIDGE_PAGE_STALE_MS = 30000;
const bridge = { mcpSeen: 0, mcpClients: new Map(), plan: null, activeClientId: '', cmdSeq: 0, queue: [], pollWaiters: [], results: new Map(), resultWaiters: new Map(), lastPoll: 0 };

function isBridgePageConnected(lastPoll, hasPendingPoll, now = Date.now()) {
  return hasPendingPoll || now - lastPoll < BRIDGE_PAGE_STALE_MS;
}

function bridgeDeliver() {
  while (bridge.queue.length > 0 && bridge.pollWaiters.length > 0) {
    let idx = bridge.activeClientId
      ? bridge.pollWaiters.findIndex((x) => x.clientId === bridge.activeClientId)
      : -1;
    if (idx < 0) idx = bridge.pollWaiters.findIndex((x) => x.visible);
    if (idx < 0) idx = bridge.pollWaiters.length - 1;
    const [w] = bridge.pollWaiters.splice(idx, 1);
    clearTimeout(w.timer);
    sendJson(w.res, 200, { command: bridge.queue.shift(), hasPlan: !!bridge.plan });
  }
}

async function handleBridge(req, res, rawUrl) {
  const u = new URL(rawUrl, 'http://127.0.0.1');
  const route = u.pathname;

  if (route === '/api/bridge/plan' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (body.clientId) bridge.activeClientId = String(body.clientId);
    bridge.plan = { ...body, at: Date.now() };
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (route === '/api/bridge/plan' && req.method === 'GET') {
    sendJson(res, 200, bridge.plan || { empty: true });
    return true;
  }
  if (route === '/api/bridge/mcp-hello' && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    bridge.mcpSeen = Date.now();
    const client = String((body && body.client) || '').slice(0, 80);
    if (client) bridge.mcpClients.set(client, Date.now());
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (route === '/api/bridge/status' && req.method === 'GET') {
    const p = bridge.plan;
    sendJson(res, 200, {
      pageConnected: isBridgePageConnected(bridge.lastPoll, bridge.pollWaiters.length > 0),
      claudeConnected: appIsLive('claude'),
      aiAppConnected: Date.now() - bridge.mcpSeen < 45000,
      aiApps: [...bridge.mcpClients].filter(([, t]) => Date.now() - t < 45000).map(([n]) => n),
      hasPlan: !!(p && p.png),
      plan: p ? { name: p.name, width: p.width, height: p.height, mmPerPx: p.mmPerPx } : null
    });
    return true;
  }
  if (route === '/api/bridge/poll' && req.method === 'GET') {
    bridge.lastPoll = Date.now();
    const wait = Math.min(Number(u.searchParams.get('wait')) || BRIDGE_POLL_WAIT_MS, 30000);
    const clientId = u.searchParams.get('clientId') || '';
    const visible = u.searchParams.get('visible') === '1';
    if (clientId) {
      for (let i = bridge.pollWaiters.length - 1; i >= 0; i--) {
        if (bridge.pollWaiters[i].clientId === clientId) {
          const old = bridge.pollWaiters.splice(i, 1)[0];
          clearTimeout(old.timer);
          try { sendJson(old.res, 200, { hasPlan: !!bridge.plan }); } catch { /* ignore */ }
        }
      }
    }
    const waiter = { res, timer: null, clientId, visible };
    waiter.timer = setTimeout(() => {
      bridge.pollWaiters = bridge.pollWaiters.filter((x) => x !== waiter);
      bridge.lastPoll = Date.now();
      sendJson(res, 200, { hasPlan: !!bridge.plan });
    }, wait);
    req.on('close', () => {
      clearTimeout(waiter.timer);
      bridge.pollWaiters = bridge.pollWaiters.filter((x) => x !== waiter);
    });
    bridge.pollWaiters.push(waiter);
    // A restarted server has no plan but the page still shows one: tell the page right away so it sends it again
    if (!bridge.plan && u.searchParams.get('has') === '1') {
      bridge.pollWaiters = bridge.pollWaiters.filter((x) => x !== waiter);
      clearTimeout(waiter.timer);
      if (bridge.queue.length > 0) {
        sendJson(res, 200, { command: bridge.queue.shift(), hasPlan: false });
      } else {
        sendJson(res, 200, { hasPlan: false });
      }
      return true;
    }
    bridgeDeliver();
    return true;
  }
  if (route === '/api/bridge/command' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!['applyRooms', 'getState', 'clear', 'loadFile', 'export'].includes(body.type)) {
      sendJson(res, 400, { error: 'Unknown command type.' });
      return true;
    }
    const id = ++bridge.cmdSeq;
    bridge.queue.push({ id, type: body.type, payload: body.payload || {} });
    bridgeDeliver();
    sendJson(res, 200, { id });
    return true;
  }
  if (route === '/api/bridge/result' && req.method === 'POST') {
    const body = await readJsonBody(req);
    bridge.results.set(body.id, body.result);
    const w = bridge.resultWaiters.get(body.id);
    if (w) {
      clearTimeout(w.timer);
      bridge.resultWaiters.delete(body.id);
      sendJson(w.res, 200, { result: body.result });
      bridge.results.delete(body.id);
    }
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (route === '/api/bridge/result' && req.method === 'GET') {
    const id = Number(u.searchParams.get('id'));
    const wait = Math.min(Number(u.searchParams.get('wait')) || 60000, 120000);
    if (bridge.results.has(id)) {
      const r = bridge.results.get(id);
      bridge.results.delete(id);
      sendJson(res, 200, { result: r });
      return true;
    }
    const timer = setTimeout(() => {
      bridge.resultWaiters.delete(id);
      sendJson(res, 200, { timeout: true });
    }, wait);
    bridge.resultWaiters.set(id, { res, timer });
    return true;
  }
  return false;
}



// ---------- Live connector: AI apps (Claude, ChatGPT, Cursor, VS Code ...) reach the RCP page through ----------
// https://<site>/mcp/<link-id>. The page and the AI app never talk directly, so commands and results go through
// a small store: Upstash Redis when configured (needed on Vercel, where requests land on different instances),
// otherwise memory (local PC / single Docker server).
const MCP_TOOLS = require('./mcp-tools.js');
const KV_URL = String(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const KV_TOKEN = String(process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '');
const LIVE_STORE = KV_URL && KV_TOKEN ? 'redis' : 'memory';
const memStore = new Map();
function memAlive(k) {
  const e = memStore.get(k);
  if (!e) return null;
  if (e.exp && e.exp < Date.now()) { memStore.delete(k); return null; }
  return e;
}
async function store(cmds) {
  if (LIVE_STORE === 'redis') {
    const r = await fetch(KV_URL + '/pipeline', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds)
    });
    if (!r.ok) throw new Error('Live connector storage error ' + r.status);
    return (await r.json()).map((x) => (x && !x.error ? x.result : null));
  }
  return cmds.map(([op, k, ...a]) => {
    const e = memAlive(k);
    if (op === 'SET') { memStore.set(k, { v: a[0], exp: a[1] === 'EX' ? Date.now() + Number(a[2]) * 1000 : 0 }); return 'OK'; }
    if (op === 'GET') return e && !Array.isArray(e.v) ? e.v : null;
    if (op === 'EXISTS') return e ? 1 : 0;
    if (op === 'DEL') { memStore.delete(k); return 1; }
    if (op === 'RPUSH') { const l = e && Array.isArray(e.v) ? e : { v: [], exp: 0 }; l.v.push(a[0]); memStore.set(k, l); return l.v.length; }
    if (op === 'LPOP') return e && Array.isArray(e.v) && e.v.length ? e.v.shift() : null;
    if (op === 'EXPIRE') { if (e) e.exp = Date.now() + Number(a[0]) * 1000; return e ? 1 : 0; }
    return null;
  });
}
setInterval(() => { for (const k of memStore.keys()) memAlive(k); }, 60e3).unref();

// Link ids are random; with a session secret they are also signed so only ids issued by this site work
const LINK_SECRET = SESSION_SECRET.length >= 32 ? SESSION_SECRET : '';
function newLinkId() {
  const r = crypto.randomBytes(18).toString('base64url');
  return LINK_SECRET ? `${r}.${crypto.createHmac('sha256', LINK_SECRET).update('mcp:' + r).digest('base64url').slice(0, 16)}` : r;
}
function validLinkId(id) {
  const m = /^([A-Za-z0-9_-]{22,64})(?:\.([A-Za-z0-9_-]{16}))?$/.exec(String(id || ''));
  if (!m) return false;
  if (!LINK_SECRET) return true;
  if (!m[2]) return false;
  const good = crypto.createHmac('sha256', LINK_SECRET).update('mcp:' + m[1]).digest('base64url').slice(0, 16);
  return crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(good));
}
const lk = (id, part) => `rcp:${crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 32)}:${part}`;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
function siteOrigin(req) {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return `${HOSTED ? 'https' : 'http'}://${host}`;
}

async function liveCommand(id, type, payload, req, waitMs = 45000) {
  let [page] = await store([['GET', lk(id, 'page')]]);
  for (let i = 0; !page && i < 8; i++) { await sleepMs(1000); [page] = await store([['GET', lk(id, 'page')]]); }
  if (!page) throw new Error(`Crediff RCP is not open. Open ${siteOrigin(req)} in your browser, load the plan, and ask again.`);
  const cmdId = crypto.randomBytes(8).toString('hex');
  await store([['RPUSH', lk(id, 'cmd'), JSON.stringify({ id: cmdId, type, payload })], ['EXPIRE', lk(id, 'cmd'), 300]]);
  const t0 = Date.now();
  let wait = 300;
  while (Date.now() - t0 < waitMs) {
    await sleepMs(wait);
    wait = Math.min(900, wait + 150);
    const [res] = await store([['GET', lk(id, 'res:' + cmdId)]]);
    if (res) {
      store([['DEL', lk(id, 'res:' + cmdId)]]).catch(() => {});
      const r = JSON.parse(res);
      if (r && r.error) throw new Error(r.error);
      return r;
    }
  }
  throw new Error('Crediff RCP did not answer in time. Keep the Crediff RCP tab open (it can be in the background) and ask again.');
}

async function liveTool(id, name, args, req) {
  if (name === 'rcp_get_plan') {
    const [raw] = await store([['GET', lk(id, 'plan')]]);
    if (!raw) {
      const [page] = await store([['GET', lk(id, 'page')]]);
      throw new Error(page
        ? 'No plan is loaded in Crediff RCP yet. Ask the user to click "Upload PDF / Image" there.'
        : `Crediff RCP is not open. Open ${siteOrigin(req)} in your browser, load the plan, and ask again.`);
    }
    const p = JSON.parse(raw);
    return { content: [{ type: 'text', text: MCP_TOOLS.planText(p) }, MCP_TOOLS.imageContent(p.png)] };
  }
  if (name === 'rcp_place_rooms') {
    const r = await liveCommand(id, 'applyRooms', MCP_TOOLS.placeArgs(args), req);
    return MCP_TOOLS.withPreview(MCP_TOOLS.summaryText(r), r);
  }
  if (name === 'rcp_get_status') {
    const r = await liveCommand(id, 'getState', {}, req);
    return MCP_TOOLS.withPreview(MCP_TOOLS.summaryText(r), r);
  }
  if (name === 'rcp_export') {
    const format = String(args.format || '').toLowerCase() === 'png' ? 'png' : 'pdf';
    const r = await liveCommand(id, 'download', { format }, req);
    return { content: [{ type: 'text', text: `The RCP ${format.toUpperCase()} (${r.totalFittings} fittings) was downloaded in the user's browser as ${r.name}.` }] };
  }
  if (name === 'rcp_clear') {
    await liveCommand(id, 'clear', {}, req);
    return { content: [{ type: 'text', text: 'Cleared all rooms and fittings.' }] };
  }
  throw new Error('Unknown tool: ' + name);
}

function prettyClient(name) {
  const n = String(name || '');
  if (/claude/i.test(n)) return 'Claude';
  if (/openai|chatgpt/i.test(n)) return 'ChatGPT';
  if (/cursor/i.test(n)) return 'Cursor';
  if (/visual studio code|vscode/i.test(n)) return 'VS Code';
  if (/windsurf|codeium/i.test(n)) return 'Windsurf';
  return n ? n.slice(0, 40) : 'Your AI app';
}

async function handleLiveMcp(req, res, id) {
  if (!validLinkId(id)) { sendJson(res, 404, { error: 'This Crediff RCP connector link is not valid. Copy it again from AI Detect > External AI Apps.' }); return; }
  if (req.method === 'GET') { res.writeHead(405, { Allow: 'POST, DELETE' }); res.end(); return; }
  if (req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
  let body;
  try { body = await readJsonBody(req); } catch { sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  const msgs = Array.isArray(body) ? body : [body];
  const out = [];
  let client = '';
  for (const m of msgs) {
    const r = await MCP_TOOLS.dispatch(m, 'live', (name, args) => liveTool(id, name, args, req), (params) => {
      client = String((params.clientInfo && params.clientInfo.name) || 'AI app').slice(0, 80);
    });
    if (r) out.push(r);
  }
  // Tell the page an AI app is active (it then answers within about a second) and which app it is
  try {
    if (client) await store([['SET', lk(id, 'client'), client, 'EX', 30 * 86400]]);
    else [client] = await store([['GET', lk(id, 'client')]]);
    await store([['SET', lk(id, 'seen'), JSON.stringify({ t: Date.now(), client: prettyClient(client) }), 'EX', 600]]);
  } catch { /* status only */ }
  if (!out.length) { res.writeHead(202); res.end(); return; }
  sendJson(res, 200, Array.isArray(body) ? out : out[0]);
}

// Page side of the live connector
async function handleLive(req, res, rawUrl) {
  const u = new URL(req.url || rawUrl, 'http://x');
  const route = rawUrl.split('?')[0];
  if (route === '/api/live/link' && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    const id = validLinkId(body.id) ? body.id : newLinkId();
    sendJson(res, 200, { id, url: `${siteOrigin(req)}/mcp/${id}`, store: LIVE_STORE, vercel: IS_VERCEL });
    return true;
  }
  const id = String(req.headers['x-rcp-link'] || u.searchParams.get('id') || '');
  if (!route.startsWith('/api/live/')) return false;
  if (!validLinkId(id)) { sendJson(res, 400, { error: 'invalid link id' }); return true; }
  if (route === '/api/live/plan' && req.method === 'POST') {
    const body = await readJsonBody(req);
    await store([['SET', lk(id, 'plan'), JSON.stringify(body), 'EX', 86400]]);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (route === '/api/live/poll' && req.method === 'GET') {
    const touch = u.searchParams.get('touch') === '1';
    const cmds = [['LPOP', lk(id, 'cmd')], ['GET', lk(id, 'seen')]];
    if (touch) cmds.push(['SET', lk(id, 'page'), String(Date.now()), 'EX', 60], ['EXISTS', lk(id, 'plan')]);
    const r = await store(cmds);
    let seen = null;
    try { seen = r[1] ? JSON.parse(r[1]) : null; } catch { /* ignore */ }
    sendJson(res, 200, { command: r[0] ? JSON.parse(r[0]) : null, app: seen, hasPlan: touch ? !!r[3] : undefined });
    return true;
  }
  if (route === '/api/live/result' && req.method === 'POST') {
    const body = await readJsonBody(req);
    await store([['SET', lk(id, 'res:' + String(body.id || '')), JSON.stringify(body.result || {}), 'EX', 300]]);
    sendJson(res, 200, { ok: true });
    return true;
  }
  sendJson(res, 404, { error: 'Not found' });
  return true;
}

// ---------- Local-only security guard ----------
// The server listens on 127.0.0.1 only. These checks also stop other websites you visit from talking to it
// (cross-site requests and DNS rebinding): the Host and Origin must be this app, and writes must be JSON.
const HOSTED_ORIGINS = [
  PUBLIC_ORIGIN,
  process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
  process.env.VERCEL_BRANCH_URL ? `https://${process.env.VERCEL_BRANCH_URL}` : '',
  process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : ''
].map((s) => String(s || '').replace(/\/+$/, '')).filter(Boolean);
const ALLOWED_HOSTS = new Set(
  HOSTED ? HOSTED_ORIGINS.map((o) => { try { return new URL(o).host.toLowerCase(); } catch { return ''; } }).filter(Boolean) : [`127.0.0.1:${PORT}`, `localhost:${PORT}`]
);
const ALLOWED_ORIGINS = new Set(HOSTED ? HOSTED_ORIGINS : [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
// Explicit literal fs.promises.readFile paths so Vercel's @vercel/nft bundles every static file
const STATIC_READERS = Object.freeze({
  'index.html': () => fs.promises.readFile(path.join(__dirname, 'index.html')),
  'login.html': () => fs.promises.readFile(path.join(__dirname, 'login.html')),
  'styles.css': () => fs.promises.readFile(path.join(__dirname, 'styles.css')),
  'js/app.js': () => fs.promises.readFile(path.join(__dirname, 'js', 'app.js')),
  'js/login.js': () => fs.promises.readFile(path.join(__dirname, 'js', 'login.js')),
  'js/rcp-ai.js': () => fs.promises.readFile(path.join(__dirname, 'js', 'rcp-ai.js')),
  'js/rcp-export.js': () => fs.promises.readFile(path.join(__dirname, 'js', 'rcp-export.js')),
  'js/rcp-planner.js': () => fs.promises.readFile(path.join(__dirname, 'js', 'rcp-planner.js')),
  'js/rcp-rules.js': () => fs.promises.readFile(path.join(__dirname, 'js', 'rcp-rules.js')),
  'vendor/pdf-lib.min.js': () => fs.promises.readFile(path.join(__dirname, 'vendor', 'pdf-lib.min.js')),
  'vendor/pdf.min.js': () => fs.promises.readFile(path.join(__dirname, 'vendor', 'pdf.min.js')),
  'vendor/pdf.worker.min.js': () => fs.promises.readFile(path.join(__dirname, 'vendor', 'pdf.worker.min.js'))
});
const PUBLIC_STATIC = /^(login\.html|styles\.css|js\/login\.js)$/;
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https://generativelanguage.googleapis.com https://api.openai.com https://api.anthropic.com https://openrouter.ai; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function guardRequest(req, res, rawUrl) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (HOSTED && SECURE_COOKIE) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  const deny = (msg) => {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: msg }));
    return false;
  };
  const hostHdr = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!ALLOWED_HOSTS.has(hostHdr)) return deny('Blocked: unexpected Host header.');
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) return deny('Blocked: request from another website.');
  const rawPath = (rawUrl || '/').split('?')[0];
  const isApiOrMutation = rawPath.startsWith('/api/') || (req.method !== 'GET' && req.method !== 'HEAD');
  const site = req.headers['sec-fetch-site'];
  if (isApiOrMutation && site && !['same-origin', 'none'].includes(site)) return deny('Blocked: cross-site request.');
  if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'DELETE' && rawPath.startsWith('/mcp/'))) {
    if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) return deny('Blocked: JSON body required.');
  }
  return true;
}

function isAllowedTarget(urlStr) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return false;
  }
  if (u.protocol === 'http:') {
    if (HOSTED) return false; // a hosted server must never call its own localhost
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  }
  if (u.protocol === 'https:') {
    const allowedHosts = new Set([
      'api.openai.com',
      'api.anthropic.com',
      'generativelanguage.googleapis.com',
      'openrouter.ai'
    ]);
    return allowedHosts.has(u.hostname);
  }
  return false;
}

function prepareUpstream(targetUrl, headers, hosted = HOSTED, serverKeys = SERVER_KEYS) {
  if (!hosted) return { url: targetUrl, headers: headers || {} };
  const u = new URL(targetUrl);
  const src = headers || {};
  const serverKey = serverKeys[u.hostname] || '';
  const queryKey = u.searchParams.get('key') || '';
  const hdrKey = src['x-api-key'] || src['X-Api-Key'] || '';
  const googleHdrKey = src['x-goog-api-key'] || src['X-Goog-Api-Key'] || '';
  const authHdr = src.authorization || src.Authorization || '';
  const clientBearer = authHdr.replace(/^Bearer\s+/i, '').trim();
  const isManaged = queryKey === 'server-managed' || hdrKey === 'server-managed' || googleHdrKey === 'server-managed' || clientBearer === 'server-managed';

  const h = {};
  for (const name of Object.keys(src)) {
    const l = name.toLowerCase();
    if (l === 'content-type' || l === 'anthropic-version') h[name] = src[name];
  }

  if (serverKey && (isManaged || (!queryKey && !hdrKey && !googleHdrKey && !clientBearer))) {
    u.searchParams.delete('key');
    if (u.hostname === 'generativelanguage.googleapis.com') u.searchParams.set('key', serverKey);
    else if (u.hostname === 'api.anthropic.com') h['x-api-key'] = serverKey;
    else h.Authorization = `Bearer ${serverKey}`;
  } else {
    if (isManaged) throw new Error('Enter your own API key for this provider.');
    if (hdrKey) h['x-api-key'] = hdrKey;
    if (googleHdrKey) h['x-goog-api-key'] = googleHdrKey;
    if (authHdr) h.Authorization = authHdr;
    if (u.hostname === 'generativelanguage.googleapis.com' && !u.searchParams.get('key') && !h['x-goog-api-key']) {
      throw new Error('Enter your own Gemini API key.');
    }
    if (u.hostname === 'api.anthropic.com' && !h['x-api-key']) {
      throw new Error('Enter your own Anthropic API key.');
    }
    if ((u.hostname === 'api.openai.com' || u.hostname === 'openrouter.ai') && !h.Authorization && u.hostname !== 'openrouter.ai') {
      throw new Error('Enter your own OpenAI API key.');
    }
  }
  return { url: u.toString(), headers: h };
}

async function forwardRequest(targetUrl, method, headers, bodyStr) {
  // Google/OpenAI edges sometimes reset a long-idle or reused socket (ECONNRESET): retry once on a fresh connection
  for (let attempt = 1; ; attempt++) {
    try {
      const up = prepareUpstream(targetUrl, headers);
      return await forwardRequestOnce(up.url, method, up.headers, bodyStr);
    } catch (err) {
      const transient = err && (err.code === 'ECONNRESET' || err.code === 'EPIPE' || /socket hang up/i.test(err.message || ''));
      if (!transient || attempt >= 2) {
        if (err && err.code === 'ECONNRESET') {
          err.message = 'Connection to the AI service was reset (ECONNRESET). Check internet/VPN/firewall/antivirus, then try again.';
        }
        throw err;
      }
    }
  }
}

function forwardRequestOnce(targetUrl, method, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const transport = u.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: method || 'POST',
        agent: false,
        headers: Object.assign(
          {},
          headers || {},
          bodyStr && method !== 'GET' ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {}
        ),
        timeout: 600000
      },
      (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          resolve({
            status: resp.statusCode || 500,
            contentType: resp.headers['content-type'] || 'application/json; charset=utf-8',
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Upstream AI request timed out.')));
    req.on('error', reject);
    if (bodyStr && method !== 'GET') req.write(bodyStr);
    req.end();
  });
}

async function requestHandler(req, res) {
  const parsedReq = new URL(req.url || '/', 'http://127.0.0.1');
  const rawUrl = parsedReq.searchParams.get('__path') || parsedReq.pathname || '/';
  if (rawUrl === '/healthz') {
    sendJson(res, 200, { ok: true });
    return;
  }
  // No icon, and nothing for Chrome DevTools' automatic workspace probe: answer "no content" instead of a 404
  if (rawUrl === '/favicon.ico' || rawUrl === '/.well-known/appspecific/com.chrome.devtools.json') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (hostedConfigError) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(hostedConfigError);
    return;
  }
  if (!guardRequest(req, res, rawUrl)) return;

  // ----- live connector for AI apps: https://<site>/mcp/<link-id> (the link id is the credential) -----
  const mcpMatch = /^\/mcp\/([^/?#]+)\/?$/.exec(rawUrl.split('?')[0]);
  if (mcpMatch) {
    try { await handleLiveMcp(req, res, mcpMatch[1]); } catch (err) { sendJson(res, 500, { error: err.message || 'Connector error' }); }
    return;
  }

  // ----- hosted mode: login, sessions, no local-machine features -----
  let sessionUser = null;
  if (HOSTED) {
    if (/^\/api\/(bridge|claude|desktop-apps|shutdown|mcp)/.test(rawUrl)) {
      sendJson(res, 404, { error: 'Not available on the hosted version.' });
      return;
    }
    if (rawUrl === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (rateCount('login:' + ip, 15 * 60e3) >= 8) {
        audit('login_blocked', { ip });
        sendJson(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const user = String(body.username || '').trim().toLowerCase();
        if (verifyPassword(user, body.password)) {
          audit('login_ok', { user, ip });
          res.setHeader('Set-Cookie', `rcp_session=${signSession(user)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}${SECURE_COOKIE ? '; Secure' : ''}`);
          sendJson(res, 200, { ok: true });
        } else {
          rateAdd('login:' + ip); // only failed attempts count
          audit('login_failed', { user, ip });
          sendJson(res, 401, { error: 'Wrong username or password.' });
        }
      } catch (err) {
        sendJson(res, 400, { error: 'Invalid request.' });
      }
      return;
    }
    if (rawUrl === '/api/logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', `rcp_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${SECURE_COOKIE ? '; Secure' : ''}`);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (rawUrl === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }
    const relForAuth = rawUrl === '/' ? 'index.html' : rawUrl.replace(/^\/+/, '');
    if (AUTH_ENABLED) {
      sessionUser = readSession(req);
      if (!sessionUser && !PUBLIC_STATIC.test(relForAuth)) {
        if (rawUrl.startsWith('/api/')) sendJson(res, 401, { error: 'Please sign in.' });
        else { res.writeHead(302, { Location: '/login.html' }); res.end(); }
        return;
      }
    }
  }

  if (rawUrl === '/api/me' && req.method === 'GET') {
    sendJson(res, 200, {
      mode: HOSTED ? 'hosted' : 'local',
      auth: AUTH_ENABLED,
      liveStore: LIVE_STORE,
      vercel: IS_VERCEL,
      user: sessionUser,
      providers: HOSTED ? Object.fromEntries([['gemini', !!SERVER_KEYS['generativelanguage.googleapis.com']], ['openai', !!SERVER_KEYS['api.openai.com']], ['claude', !!SERVER_KEYS['api.anthropic.com']], ['openrouter', !!SERVER_KEYS['openrouter.ai']]]) : null
    });
    return;
  }

  if (rawUrl.startsWith('/api/live/')) {
    try {
      if (await handleLive(req, res, rawUrl)) return;
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Live connector error' });
      return;
    }
  }

  if (rawUrl.startsWith('/api/bridge/')) {
    try {
      if (await handleBridge(req, res, req.url || rawUrl)) return;
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Bridge error' });
      return;
    }
  }

  if (rawUrl === '/api/shutdown' && req.method === 'POST') {
    sendJson(res, 200, { ok: true, stopping: true });
    setTimeout(() => process.exit(3), 150); // 3 = asked to stop: Start-RcpWebTool.bat does not restart
    return;
  }

  if (rawUrl === '/api/health') {
    sendJson(res, 200, { ok: true, localProxy: !HOSTED, mode: HOSTED ? 'hosted' : 'local', build: BUILD, stale: codeIsStale(), supervised: SUPERVISED });
    return;
  }

  if (rawUrl === '/api/claude/install' && req.method === 'POST') {
    try {
      await readJsonBody(req);
      sendJson(res, 200, { ok: true, ...installClaudeExtension() });
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Could not open the Claude extension.' });
    }
    return;
  }

  if (rawUrl === '/api/desktop-apps' && req.method === 'GET') {
    sendJson(res, 200, { apps: discoverDesktopApps() });
    return;
  }

  if (rawUrl === '/api/desktop-apps/open' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const out = launchDesktopAppWithPrompt(payload || {});
      sendJson(res, 200, { ok: true, ...out });
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Could not open desktop app.' });
    }
    return;
  }

  if (rawUrl === '/api/mcp/connect' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const id = String(body.id || '');
      if (!['claude', 'cursor', 'windsurf', 'antigravity', 'vscode'].includes(id)) throw new Error('This app cannot use the Crediff connector.');
      const out = configureMcpClient(id);
      if (!out.ok) throw new Error('Could not write the app settings. Use "Copy the connector settings" and add them by hand.');
      sendJson(res, 200, { ok: true, file: out.file });
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Could not connect the app.' });
    }
    return;
  }

  if (rawUrl === '/api/mcp/config' && req.method === 'GET') {
    sendJson(res, 200, { config: { mcpServers: { 'crediff-rcp': mcpEntry(false) } } });
    return;
  }

  if (rawUrl === '/api/ai/proxy' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      if (!payload.url || !isAllowedTarget(payload.url)) {
        sendJson(res, 400, { error: 'Target AI URL is not allowed. Use localhost HTTP (Ollama/LM Studio) or official HTTPS AI endpoints.' });
        return;
      }
      const method = (payload.method || 'POST').toUpperCase();
      const bodyStr = payload.body != null ? (typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body)) : undefined;
      if (HOSTED && rateLimited('ai:' + (sessionUser || clientIp(req)), AI_RATE_PER_10MIN, 10 * 60e3)) {
        sendJson(res, 429, { error: 'AI request limit reached for now. Please wait a few minutes.' });
        return;
      }
      const t0 = Date.now();
      const upstream = await forwardRequest(payload.url, method, payload.headers || {}, bodyStr);
      if (HOSTED) audit('ai_call', { user: sessionUser, host: new URL(payload.url).hostname, status: upstream.status, ms: Date.now() - t0 });
      res.writeHead(upstream.status, { 'Content-Type': upstream.contentType });
      res.end(upstream.body);
    } catch (err) {
      sendJson(res, 502, { error: err.message || 'AI proxy request failed.' });
    }
    return;
  }

  const relPath = rawUrl === '/' ? 'index.html' : rawUrl.split('?')[0].replace(/^\/+/, '');
  const loadStatic = Object.prototype.hasOwnProperty.call(STATIC_READERS, relPath) ? STATIC_READERS[relPath] : null;
  if (!loadStatic) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }

  try {
    const data = await loadStatic();
    const ext = path.extname(relPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream', 'Cache-Control': 'no-store, must-revalidate' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

function localRequest(method, urlPath, timeoutMs) {
  return new Promise((resolve) => {
    const rq = http.request(
      { hostname: '127.0.0.1', port: PORT, path: urlPath, method, timeout: timeoutMs,
        headers: method === 'POST' ? { 'Content-Type': 'application/json', 'Content-Length': 2 } : {} },
      (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); } });
      }
    );
    rq.on('error', () => resolve(null));
    rq.on('timeout', () => { rq.destroy(); resolve(null); });
    if (method === 'POST') rq.write('{}');
    rq.end();
  });
}

if (require.main === module) {
  const server = http.createServer(requestHandler);
  let retriedPort = false;
  server.on('error', async (err) => {
    if (err.code === 'EADDRINUSE' && !HOSTED) {
      const other = await localRequest('GET', '/api/health', 1500);
      if (other && other.ok && other.stale === false) {
        // A copy with the current code is already serving: leave it running, nothing to do
        console.log(`Crediff RCP Web Tool is already running at http://127.0.0.1:${PORT}`);
        process.exit(3);
      }
      if (!retriedPort) {
        retriedPort = true; // an older copy: ask it to stop, then take over the port
        await localRequest('POST', '/api/shutdown', 1500);
        setTimeout(() => server.listen(PORT, HOST), 1500);
        return;
      }
      console.log(`Port ${PORT} is used by another program. Close it and run Start-RcpWebTool.bat again.`);
      process.exit(3);
    }
    console.error(err);
    process.exit(1);
  });

  if (SUPERVISED && !HOSTED) {
    // Updated code on disk: exit so Start-RcpWebTool.bat starts the new version a moment later
    setInterval(() => {
      if (codeIsStale()) {
        console.log('server.js changed on disk - restarting with the new version...');
        server.close();
        setTimeout(() => process.exit(0), 300);
      }
    }, 3000).unref();
  }

  server.listen(PORT, HOST, () => {
    console.log(
      HOSTED
        ? `Crediff RCP Web Tool (HOSTED) listening on ${HOST}:${PORT} for ${PUBLIC_ORIGIN}  [build ${BUILD}]`
        : `Crediff RCP Web Tool running at http://127.0.0.1:${PORT}  [build ${BUILD}]`
    );
  });
}

module.exports = requestHandler;
module.exports.isMcpClientLive = isMcpClientLive;
module.exports.isBridgePageConnected = isBridgePageConnected;
module.exports.prepareUpstream = prepareUpstream;
