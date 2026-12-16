#!/usr/bin/env node
// Crediff RCP - MCP server (stdio). Lets connected AI clients read the plan open in the RCP Web Tool,
// trace rooms and place the RCP directly - no copy/paste. Zero dependencies.
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const T = require('./mcp-tools.js');

const MAX_FILE_BYTES = 40 * 1024 * 1024;
const FILE_TYPES = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

const BASE = process.env.RCP_URL || 'http://127.0.0.1:4173';
const SERVER_JS = path.join(__dirname, 'server.js');

function call(method, urlPath, body, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, BASE);
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, timeout: timeoutMs,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// The AI app's name (from MCP initialize) lets the RCP tool show which app is connected
let clientName = '';
let lastOpenedFile = '';
function hello() { return call('POST', '/api/bridge/mcp-hello', clientName ? { client: clientName } : {}, 2000).catch(() => {}); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function openBrowser(url) {
  try {
    const opts = { detached: true, stdio: 'ignore', windowsHide: true };
    const child =
      process.platform === 'win32' ? spawn('cmd.exe', ['/c', 'start', '', url], opts)
      : process.platform === 'darwin' ? spawn('open', [url], opts)
      : spawn('xdg-open', [url], opts);
    child.on('error', () => {});
    child.unref();
  } catch { /* the user can open it manually */ }
}

// Stops an OLD copy of this tool's server (only a node process on our port), so new code always runs
async function stopOldServer() {
  try { await call('POST', '/api/shutdown', {}, 1500); } catch { /* old builds have no shutdown endpoint */ }
  await sleep(700);
  if (process.platform !== 'win32') return;
  const port = new URL(BASE).port || '4173';
  const ps = `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }`;
  await new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 8000 }, () => resolve()));
  await sleep(600);
}

async function startServer() {
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: __dirname,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  });
  child.on('error', () => {});
  child.unref();
  for (let i = 0; i < 25; i++) {
    await sleep(400);
    try { const h = await call('GET', '/api/health', null, 1000); if (h && h.ok) return; } catch { /* wait */ }
  }
  throw new Error('Could not start the RCP Web Tool server (is Node.js installed and is port 4173 free?).');
}

async function ensureServer() {
  await ensureServerInner();
  await hello();
}

async function ensureServerInner() {
  let health = null;
  try { health = await call('GET', '/api/health', null, 1500); } catch { /* not running */ }
  if (health && health.ok && health.stale === false) return; // older builds report no 'stale' and get replaced
  if (health && health.ok) await stopOldServer(); // old version still running
  await startServer();
}

// This connector drives the Crediff RCP tool on THIS PC only. A plan open on the live website is reached through
// the live connector link (website: AI Detect > External AI Apps), not through this extension.
const LIVE_SITE = process.env.RCP_LIVE_SITE || 'https://rcp-web-tool.vercel.app';
const LIVE_HINT = `If the plan is open on the live website (${LIVE_SITE}), this PC connector cannot reach it: ` +
  'use the Crediff RCP live connector instead (on the website: AI Detect > External AI Apps > "Your personal connector link", added in Claude as a custom connector) and turn off the Crediff RCP extension in Claude Desktop (Settings > Extensions).';

async function requirePage({ needPlan = true, openIfMissing = false } = {}) {
  await ensureServer();
  let st = await call('GET', '/api/bridge/status');
  if (!st.pageConnected) {
    // Only open a browser tab when the user asked to open a plan file; otherwise just wait briefly for a tab
    if (openIfMissing) openBrowser(BASE);
    for (let i = 0; i < (openIfMissing ? 25 : 4) && !st.pageConnected; i++) {
      await sleep(1000);
      st = await call('GET', '/api/bridge/status');
    }
  }
  if (!st.pageConnected) {
    throw new Error('The Crediff RCP tool is not open on this PC (' + BASE + '). ' + LIVE_HINT +
      ' To work on this PC instead, open ' + BASE + ' and load the plan, or give the full path of the plan file (rcp_open_plan).');
  }
  // After a server restart the open page sends its plan again within a few seconds: wait for it
  for (let i = 0; i < 20 && needPlan && !st.hasPlan; i++) {
    await sleep(500);
    st = await call('GET', '/api/bridge/status');
  }
  if (needPlan && !st.hasPlan) {
    throw new Error('No plan is loaded in the Crediff RCP tool on this PC (' + BASE + '). ' + LIVE_HINT +
      ' To work on this PC: if a plan shows at ' + BASE + ', press Ctrl+F5 there and load it again; otherwise click "Upload PDF / Image" there, or use rcp_open_plan with the full path of the PDF/image.');
  }
  return st;
}

async function runCommand(type, payload, waitMs = 90000, needPlan = true) {
  await requirePage({ needPlan, openIfMissing: type === 'loadFile' });
  const { id } = await call('POST', '/api/bridge/command', { type, payload });
  const r = await call('GET', `/api/bridge/result?id=${id}&wait=${waitMs}`, null, waitMs + 5000);
  if (r.timeout) throw new Error('The page did not answer in time. Is the RCP Web Tool tab open and visible?');
  if (r.result && r.result.error) throw new Error(r.result.error);
  return r.result;
}

async function handleTool(name, args) {
  if (name === 'rcp_open_plan') {
    const file = path.resolve(String(args.path || '').trim().replace(/^"|"$/g, ''));
    const ext = path.extname(file).toLowerCase();
    if (!FILE_TYPES[ext]) throw new Error('Only .pdf, .png, .jpg and .jpeg plans can be opened.');
    let stat;
    try { stat = fs.statSync(file); } catch { throw new Error('File not found: ' + file); }
    if (!stat.isFile()) throw new Error('That path is not a file.');
    if (stat.size > MAX_FILE_BYTES) throw new Error('The file is larger than 40 MB.');
    const data = fs.readFileSync(file).toString('base64');
    const r = await runCommand('loadFile', { name: path.basename(file), mime: FILE_TYPES[ext], data }, 120000, false);
    lastOpenedFile = file;
    return { content: [{ type: 'text', text: `Opened ${path.basename(file)} (${r.width}x${r.height}px${r.pages > 1 ? ', ' + r.pages + ' pages - page 1 shown' : ''}). Now call rcp_get_plan to see it.` }] };
  }
  if (name === 'rcp_get_plan') {
    await requirePage();
    const p = await call('GET', '/api/bridge/plan', null, 60000);
    return { content: [{ type: 'text', text: T.planText(p) }, T.imageContent(p.png)] };
  }
  if (name === 'rcp_place_rooms') {
    const r = await runCommand('applyRooms', T.placeArgs(args));
    return T.withPreview(T.summaryText(r), r);
  }
  if (name === 'rcp_get_status') {
    const r = await runCommand('getState', {});
    return T.withPreview(T.summaryText(r), r);
  }
  if (name === 'rcp_export') {
    const format = String(args.format || '').toLowerCase() === 'png' ? 'png' : 'pdf';
    const r = await runCommand('export', { format }, 120000);
    let target = String(args.path || '').trim().replace(/^"|"$/g, '');
    if (target) {
      target = path.resolve(target);
      let isDir = false;
      try { isDir = fs.statSync(target).isDirectory(); } catch { isDir = !path.extname(target); }
      if (isDir) target = path.join(target, r.name);
      else if (path.extname(target).toLowerCase() !== '.' + format) target += '.' + format;
    } else {
      const dir = lastOpenedFile ? path.dirname(lastOpenedFile) : path.join(os.homedir(), 'Downloads');
      target = path.join(fs.existsSync(dir) ? dir : os.homedir(), r.name);
    }
    // Never overwrite an existing drawing: add (2), (3) ...
    if (fs.existsSync(target)) {
      const ext = path.extname(target), stem = target.slice(0, -ext.length);
      let n = 2;
      while (fs.existsSync(`${stem} (${n})${ext}`)) n++;
      target = `${stem} (${n})${ext}`;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from(r.base64, 'base64'));
    return { content: [{ type: 'text', text: `Saved the RCP (${r.totalFittings} fittings) as ${format.toUpperCase()}: ${target}` }] };
  }
  if (name === 'rcp_clear') {
    const r = await runCommand('clear', {});
    return { content: [{ type: 'text', text: 'Cleared all rooms and fittings.' }] };
  }
  throw new Error('Unknown tool: ' + name);
}

// ---- minimal MCP (JSON-RPC 2.0 over newline-delimited stdio) ----
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

async function onMessage(msg) {
  const out = await T.dispatch(msg, 'local', handleTool, (params) => {
    clientName = String((params.clientInfo && params.clientInfo.name) || '').slice(0, 80);
    hello();
  });
  if (out) send(out);
}

// First hello comes from initialize (with the app's name); keep-alive after that
setInterval(hello, 15000).unref();

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try { onMessage(JSON.parse(line)); } catch { /* ignore malformed line */ }
  }
});
process.stdin.on('end', () => process.exit(0));
