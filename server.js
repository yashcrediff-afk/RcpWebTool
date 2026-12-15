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
    if (Date.now() - bridge.mcpSeen < 45000) return { alreadyInstalled: true }; // this copy was started by the Claude extension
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

function getMcpConfigStatus(appId) {
  const home = os.homedir();
  const appData = process.env.APPDATA || '';
  const local = process.env.LOCALAPPDATA || '';
  const hasServer = (file) => {
    try {
      if (!file || !fs.existsSync(file)) return false;
      const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') || '{}');
      return !!(j.mcpServers && (j.mcpServers['crediff-rcp'] || j.mcpServers['Crediff-RCP']));
    } catch { return false; }
  };
  if (appId === 'claude') {
    if (Date.now() - bridge.mcpSeen < 45000) return { mcpCapable: true, mcpConfigured: true, liveConnected: true };
    const cfgPaths = [path.join(appData, 'Claude', 'claude_desktop_config.json')];
    try {
      for (const d of fs.readdirSync(path.join(local, 'Packages'))) {
        if (/^Claude_/i.test(d)) cfgPaths.push(path.join(local, 'Packages', d, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
      }
    } catch { /* ignore */ }
    return { mcpCapable: true, mcpConfigured: cfgPaths.some(hasServer), liveConnected: false };
  }
  if (appId === 'cursor') return { mcpCapable: true, mcpConfigured: hasServer(path.join(home, '.cursor', 'mcp.json')), liveConnected: false };
  if (appId === 'windsurf') return { mcpCapable: true, mcpConfigured: hasServer(path.join(home, '.codeium', 'windsurf', 'mcp_config.json')), liveConnected: false };
  if (appId === 'antigravity') return { mcpCapable: true, mcpConfigured: hasServer(path.join(home, '.gemini', 'antigravity', 'mcp_config.json')), liveConnected: false };
  return { mcpCapable: false, mcpConfigured: false, liveConnected: false };
}

function configureMcpClient(appId) {
  const home = os.homedir();
  const appData = process.env.APPDATA || '';
  const local = process.env.LOCALAPPDATA || '';
  const mcpServerPath = path.join(ROOT, 'mcp-server.js');
  const writeEntry = (cfgFile) => {
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    let cfg = {};
    if (fs.existsSync(cfgFile)) {
      const raw = fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '').trim();
      if (raw) cfg = JSON.parse(raw);
    }
    cfg.mcpServers = cfg.mcpServers || {};
    cfg.mcpServers['crediff-rcp'] = { command: 'node', args: [mcpServerPath] };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  };
  try {
    if (appId === 'claude') {
      if (Date.now() - bridge.mcpSeen < 45000) return true; // extension is already active
      const targets = [path.join(appData, 'Claude', 'claude_desktop_config.json')];
      try {
        for (const d of fs.readdirSync(path.join(local, 'Packages'))) {
          if (/^Claude_/i.test(d)) targets.push(path.join(local, 'Packages', d, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
        }
      } catch { /* ignore */ }
      let wrote = false;
      for (const f of targets) {
        if (fs.existsSync(path.dirname(f)) || f.startsWith(path.join(appData, 'Claude'))) {
          try { writeEntry(f); wrote = true; } catch { /* ignore */ }
        }
      }
      return wrote;
    }
    if (appId === 'cursor') { writeEntry(path.join(home, '.cursor', 'mcp.json')); return true; }
    if (appId === 'windsurf') { writeEntry(path.join(home, '.codeium', 'windsurf', 'mcp_config.json')); return true; }
    if (appId === 'antigravity') { writeEntry(path.join(home, '.gemini', 'antigravity', 'mcp_config.json')); return true; }
  } catch { /* ignore */ }
  return false;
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
    configuredMcp = configureMcpClient(app.id);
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

const BUILD = 'rcp-2026-12-15l';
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
const bridge = { mcpSeen: 0, plan: null, activeClientId: '', cmdSeq: 0, queue: [], pollWaiters: [], results: new Map(), resultWaiters: new Map(), lastPoll: 0 };

function bridgeDeliver() {
  while (bridge.queue.length > 0 && bridge.pollWaiters.length > 0) {
    let idx = bridge.activeClientId
      ? bridge.pollWaiters.findIndex((x) => x.clientId === bridge.activeClientId)
      : -1;
    if (idx < 0) idx = bridge.pollWaiters.findIndex((x) => x.visible);
    if (idx < 0) idx = bridge.pollWaiters.length - 1;
    const [w] = bridge.pollWaiters.splice(idx, 1);
    clearTimeout(w.timer);
    sendJson(w.res, 200, { command: bridge.queue.shift() });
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
    bridge.mcpSeen = Date.now();
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (route === '/api/bridge/status' && req.method === 'GET') {
    const p = bridge.plan;
    sendJson(res, 200, {
      pageConnected: Date.now() - bridge.lastPoll < 8000,
      claudeConnected: Date.now() - bridge.mcpSeen < 45000,
      hasPlan: !!(p && p.png),
      plan: p ? { name: p.name, width: p.width, height: p.height, mmPerPx: p.mmPerPx } : null
    });
    return true;
  }
  if (route === '/api/bridge/poll' && req.method === 'GET') {
    bridge.lastPoll = Date.now();
    const wait = Math.min(Number(u.searchParams.get('wait')) || 20000, 30000);
    const clientId = u.searchParams.get('clientId') || '';
    const visible = u.searchParams.get('visible') === '1';
    if (clientId) {
      for (let i = bridge.pollWaiters.length - 1; i >= 0; i--) {
        if (bridge.pollWaiters[i].clientId === clientId) {
          const old = bridge.pollWaiters.splice(i, 1)[0];
          clearTimeout(old.timer);
          try { sendJson(old.res, 200, {}); } catch { /* ignore */ }
        }
      }
    }
    const waiter = { res, timer: null, clientId, visible };
    waiter.timer = setTimeout(() => {
      bridge.pollWaiters = bridge.pollWaiters.filter((x) => x !== waiter);
      bridge.lastPoll = Date.now();
      sendJson(res, 200, {});
    }, wait);
    req.on('close', () => {
      clearTimeout(waiter.timer);
      bridge.pollWaiters = bridge.pollWaiters.filter((x) => x !== waiter);
    });
    bridge.pollWaiters.push(waiter);
    bridgeDeliver();
    return true;
  }
  if (route === '/api/bridge/command' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!['applyRooms', 'getState', 'clear', 'loadFile'].includes(body.type)) {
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
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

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
  if (req.method !== 'GET' && req.method !== 'HEAD') {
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

function prepareUpstream(targetUrl, headers) {
  if (!HOSTED) return { url: targetUrl, headers: headers || {} };
  const u = new URL(targetUrl);
  const src = headers || {};
  const serverKey = SERVER_KEYS[u.hostname] || '';
  const queryKey = u.searchParams.get('key') || '';
  const hdrKey = src['x-api-key'] || src['X-Api-Key'] || '';
  const authHdr = src.authorization || src.Authorization || '';
  const clientBearer = authHdr.replace(/^Bearer\s+/i, '').trim();
  const isManaged = queryKey === 'server-managed' || hdrKey === 'server-managed' || clientBearer === 'server-managed';

  const h = {};
  for (const name of Object.keys(src)) {
    const l = name.toLowerCase();
    if (l === 'content-type' || l === 'anthropic-version') h[name] = src[name];
  }

  if (serverKey && (isManaged || (!queryKey && !hdrKey && !clientBearer))) {
    u.searchParams.delete('key');
    if (u.hostname === 'generativelanguage.googleapis.com') u.searchParams.set('key', serverKey);
    else if (u.hostname === 'api.anthropic.com') h['x-api-key'] = serverKey;
    else h.Authorization = `Bearer ${serverKey}`;
  } else {
    if (isManaged) throw new Error('Enter your own API key for this provider.');
    if (hdrKey) h['x-api-key'] = hdrKey;
    if (authHdr) h.Authorization = authHdr;
    if (u.hostname === 'generativelanguage.googleapis.com' && !u.searchParams.get('key')) {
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
  if (rawUrl === '/favicon.ico') {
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

  // ----- hosted mode: login, sessions, no local-machine features -----
  let sessionUser = null;
  if (HOSTED) {
    if (/^\/api\/(bridge|claude|desktop-apps|shutdown)/.test(rawUrl)) {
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
      user: sessionUser,
      providers: HOSTED ? Object.fromEntries([['gemini', !!SERVER_KEYS['generativelanguage.googleapis.com']], ['openai', !!SERVER_KEYS['api.openai.com']], ['claude', !!SERVER_KEYS['api.anthropic.com']], ['openrouter', !!SERVER_KEYS['openrouter.ai']]]) : null
    });
    return;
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
