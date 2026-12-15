#!/usr/bin/env node
// Crediff RCP - MCP server (stdio). Lets connected AI clients read the plan open in the RCP Web Tool,
// trace rooms and place the RCP directly - no copy/paste. Zero dependencies.
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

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

function hello() { return call('POST', '/api/bridge/mcp-hello', {}, 2000).catch(() => {}); }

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

async function requirePage({ needPlan = true } = {}) {
  await ensureServer();
  let st = await call('GET', '/api/bridge/status');
  if (!st.pageConnected) {
    openBrowser(BASE); // open the tool for the user automatically
    for (let i = 0; i < 25 && !st.pageConnected; i++) {
      await sleep(1000);
      st = await call('GET', '/api/bridge/status');
    }
  }
  if (!st.pageConnected) {
    throw new Error('The RCP Web Tool page did not open. Open ' + BASE + ' in your browser and try again.');
  }
  if (needPlan && !st.hasPlan) {
    throw new Error('No plan is loaded yet. Use rcp_open_plan with the full path of the PDF/image, or click "Upload PDF / Image" in the tool.');
  }
  return st;
}

async function runCommand(type, payload, waitMs = 90000, needPlan = true) {
  await requirePage({ needPlan });
  const { id } = await call('POST', '/api/bridge/command', { type, payload });
  const r = await call('GET', `/api/bridge/result?id=${id}&wait=${waitMs}`, null, waitMs + 5000);
  if (r.timeout) throw new Error('The page did not answer in time. Is the RCP Web Tool tab open and visible?');
  if (r.result && r.result.error) throw new Error(r.result.error);
  return r.result;
}

function summaryText(r) {
  if (!r) return 'No result.';
  const lines = [`Placed ${r.totalFittings} fittings in ${r.rooms.length} room(s). Rule/clearance issues: ${r.issueCount}.`];
  for (const rm of r.rooms) {
    lines.push(`- ${rm.name} (${rm.type}, ${rm.areaM2} m2): Lights ${rm.lights}, Diffusers ${rm.diffusers}, Sprinklers ${rm.sprinklers}, Detectors ${rm.detectors}`);
  }
  if (r.issues && r.issues.length) lines.push('Issues: ' + r.issues.slice(0, 12).join(' | '));
  if (r.scaleMmPerPx) lines.push(`Scale: ${Number(r.scaleMmPerPx).toFixed(2)} mm/px`);
  return lines.join('\n');
}

function withPreview(text, r) {
  const content = [{ type: 'text', text }];
  if (r && r.previewPng) content.push({ type: 'image', data: r.previewPng.replace(/^data:image\/\w+;base64,/, ''), mimeType: r.previewMime || 'image/png' });
  return { content };
}

const ROOM_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Room label from the drawing, e.g. "Bedroom 1", "Open Plan K/D/L"' },
    roomType: { type: 'string', description: 'One of the allowed room types returned by rcp_get_plan' },
    polygon: {
      type: 'array',
      description: 'Room outline as [x,y] points normalized 0..1 of the plan image (0,0 = top-left). 4 points for rectangles, 6+ for L/U shapes. Trace along the inner face of the walls; rooms must not overlap.',
      items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }
    }
  },
  required: ['name', 'roomType', 'polygon']
};

const TOOLS = [
  {
    name: 'rcp_open_plan',
    description: 'Crediff RCP Web Tool (the browser app at 127.0.0.1:4173, NOT Revit). Open a floor plan file (PDF, PNG or JPG) from the user\'s computer in the Crediff RCP Web Tool. The tool starts and opens in the browser by itself. Call this when the user gives a file path, then call rcp_get_plan.',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Full path of the .pdf/.png/.jpg file, e.g. C:\\Plans\\Level10.pdf' } }, required: ['path'] }
  },
  {
    name: 'rcp_get_plan',
    description: 'Crediff RCP Web Tool (the browser app at 127.0.0.1:4173, NOT Revit). Get the floor plan currently open in the Crediff RCP Web Tool as an image, plus the allowed room types, the coordinate system and the current scale. Call this first, look at the image, then call rcp_place_rooms.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'rcp_place_rooms',
    description: 'Crediff RCP Web Tool (the browser app at 127.0.0.1:4173, NOT Revit). Send the rooms (and beds) you traced on the plan. The tool places all RCP elements (lights, diffusers, sprinklers, detectors) with the Crediff rules and returns the fitting counts, any rule/clearance issues and a preview image of the result. Replaces rooms already in the tool.',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        rooms: { type: 'array', items: ROOM_SCHEMA },
        beds: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              centre: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
              widthNorm: { type: 'number' }, heightNorm: { type: 'number' },
              headSide: { type: 'string', enum: ['top', 'bottom', 'left', 'right'] }
            },
            required: ['centre', 'widthNorm', 'heightNorm']
          }
        },
        scale: {
          type: 'object',
          description: 'Optional: set the scale from a known dimension. p1/p2 are normalized points, mm is their real distance.',
          properties: { p1: { type: 'array', items: { type: 'number' } }, p2: { type: 'array', items: { type: 'number' } }, mm: { type: 'number' } }
        }
      },
      required: ['rooms']
    }
  },
  {
    name: 'rcp_get_status',
    description: 'Crediff RCP Web Tool (the browser app at 127.0.0.1:4173, NOT Revit). Show the current RCP result in the tool: counts per room, issues and a preview image.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'rcp_clear',
    description: 'Crediff RCP Web Tool (the browser app at 127.0.0.1:4173, NOT Revit). Remove all rooms and fittings from the tool so you can start again.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: { type: 'object', properties: {} }
  }
];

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
    return { content: [{ type: 'text', text: `Opened ${path.basename(file)} (${r.width}x${r.height}px${r.pages > 1 ? ', ' + r.pages + ' pages - page 1 shown' : ''}). Now call rcp_get_plan to see it.` }] };
  }
  if (name === 'rcp_get_plan') {
    const st = await requirePage();
    const p = await call('GET', '/api/bridge/plan', null, 60000);
    const text = [
      `Plan: ${p.name || 'plan'} (${p.width}x${p.height}px, ${p.mmPerPx ? Number(p.mmPerPx).toFixed(2) : '?'} mm/px${p.hasExactScale ? ', exact PDF scale' : ''}).`,
      `Allowed roomType values: ${(p.roomTypes || []).join(', ')}.`,
      'Coordinates: normalized [x,y] 0..1 of this image, [0,0] top-left (use the 0.1 dashed reference grid & edge ticks for accuracy). Trace EVERY enclosed room across the ENTIRE building footprint from top to bottom STRICTLY along its INNER wall faces (rectangles = 4 points; L/U rooms = 6+ points). NEVER skip large unlabeled Living / Kitchen / Dining areas (often at the bottom/side wrapping around a Terrace/Balcony with 6+ points). NEVER include exterior walls, partition thickness, or balconies inside Living / K/D/L. Rooms must not overlap. Use "Hall" for apartment hallways, trace balconies/terraces separately as "External", and do not trace title blocks, notes or legends.',
      'Then call rcp_place_rooms with ALL rooms (and every bed shown: centre [x,y], widthNorm, heightNorm, headSide). Bathrooms/WCs/En-suites never get ceiling lights (only 1 centered Extract Diffuser); the tool applies all Crediff rules and rectangular light grids automatically. After calling rcp_place_rooms, inspect the high-res preview image carefully: if any interior area (especially Living / K/D/L) was missed or overlaps a wall/balcony, fix it and call rcp_place_rooms again.',
      Array.isArray(p.pdfTextHints) && p.pdfTextHints.length > 0 ? `PDF text labels [0..1]: ${JSON.stringify(p.pdfTextHints)}` : '',
      p.specMode ? `Spec mode: ${p.specMode}.` : ''
    ].filter(Boolean).join('\n');
    return { content: [{ type: 'text', text }, { type: 'image', data: String(p.png || '').replace(/^data:image\/\w+;base64,/, ''), mimeType: 'image/png' }] };
  }
  if (name === 'rcp_place_rooms') {
    if (!Array.isArray(args.rooms) || args.rooms.length === 0) throw new Error('rooms is required (at least one room).');
    const r = await runCommand('applyRooms', { rooms: args.rooms, beds: args.beds || [], scaleCalibration: args.scale ? { found: true, confidence: 'high', ...args.scale } : null });
    return withPreview(summaryText(r), r);
  }
  if (name === 'rcp_get_status') {
    const r = await runCommand('getState', {});
    return withPreview(summaryText(r), r);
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
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'crediff-rcp-web', version: '1.1.0' },
        instructions: 'Use these rcp_* tools whenever the user mentions Crediff RCP, the RCP web tool, or placing the RCP on a plan/PDF/image open in Crediff RCP. They work on the browser RCP Web Tool, not on the Revit model, so do not use Revit tools for these requests. Steps: rcp_open_plan if the user gives a file path, then rcp_get_plan (look at the image), then rcp_place_rooms with every room traced, then check the returned preview and fix rooms if needed.'
      } });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      try {
        const out = await handleTool(params.name, params.arguments || {});
        return send({ jsonrpc: '2.0', id, result: out });
      } catch (err) {
        return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(err.message || err) }] } });
      }
    }
    if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
  } catch (err) {
    if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err.message || err) } });
  }
}

hello();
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
