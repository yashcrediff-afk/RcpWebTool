// Adds the Crediff RCP MCP server to Claude Desktop's config (one-time setup). Run via Connect-Claude.bat
'use strict';
const fs = require('fs');
const path = require('path');

const serverPath = path.join(__dirname, 'mcp-server.js');
const appData = process.env.APPDATA || '';
const local = process.env.LOCALAPPDATA || '';

const targets = new Set();
if (appData) targets.add(path.join(appData, 'Claude', 'claude_desktop_config.json'));
// Microsoft Store / MSIX installs keep their roaming data inside the package folder
try {
  const pk = path.join(local, 'Packages');
  for (const d of fs.readdirSync(pk)) {
    if (/^Claude_/i.test(d) || /AnthropicPBC/i.test(d)) {
      targets.add(path.join(pk, d, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
    }
  }
} catch { /* no packages folder */ }

let done = 0;
for (const file of targets) {
  const dir = path.dirname(file);
  // Only touch real Claude folders (always the standard one, others only if the app folder exists)
  if (!fs.existsSync(dir) && !file.startsWith(path.join(appData, 'Claude'))) continue;
  try {
    fs.mkdirSync(dir, { recursive: true });
    let cfg = {};
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
      if (raw.trim()) cfg = JSON.parse(raw);
      if (!fs.existsSync(file + '.bak-rcp')) fs.copyFileSync(file, file + '.bak-rcp');
    }
    cfg.mcpServers = cfg.mcpServers || {};
    cfg.mcpServers['crediff-rcp'] = { command: 'node', args: [serverPath] };
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    console.log('Configured Claude Desktop: ' + file);
    done++;
  } catch (err) {
    console.log('Could not update ' + file + ': ' + err.message);
  }
}
if (done === 0) {
  console.log('\nCould not find the Claude Desktop config. Add this manually in Claude > Settings > Developer > Edit Config:\n');
  console.log(JSON.stringify({ mcpServers: { 'crediff-rcp': { command: 'node', args: [serverPath] } } }, null, 2));
} else {
  console.log('\nDone. Fully quit Claude Desktop (tray icon > Quit) and open it again. Then ask Claude:');
  console.log('  "Place the RCP on the plan open in the Crediff RCP tool"');
}
