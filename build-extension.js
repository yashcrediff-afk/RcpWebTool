// Builds Crediff-RCP.mcpb - a Claude Desktop Extension (MCPB). Double-clicking the file installs the
// Crediff RCP tools in Claude Desktop with its built-in Node, no config editing. Run: node build-extension.js
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'Crediff-RCP.mcpb');
const VERSION = '1.3.5';

const FILES = [
  'mcp-server.js', 'mcp-tools.js', 'server.js', 'index.html', 'login.html', 'styles.css',
  'js/app.js', 'js/login.js', 'js/rcp-ai.js', 'js/rcp-export.js', 'js/rcp-planner.js', 'js/rcp-rules.js',
  'vendor/pdf.min.js', 'vendor/pdf.worker.min.js', 'vendor/pdf-lib.min.js',
  'vendor/LICENSE-pdfjs.txt', 'vendor/LICENSE-pdf-lib.txt'
];

const manifest = {
  manifest_version: '0.2',
  name: 'crediff-rcp',
  display_name: 'Crediff RCP',
  version: VERSION,
  description: 'Lets Claude read the floor plan open in the Crediff RCP Web Tool, trace the rooms and place the RCP (lights, diffusers, sprinklers, detectors) with the Crediff rules.',
  long_description:
    'Ask Claude: "Place the RCP on the plan open in Crediff RCP" or "Place the RCP on C:\\\\Plans\\\\Level10.pdf". ' +
    'The extension starts the RCP Web Tool on this PC (127.0.0.1:4173 only), opens it in your browser and works on the plan there. ' +
    'It does not change Revit models.',
  author: { name: 'Crediff' },
  server: {
    type: 'node',
    entry_point: 'server/mcp-server.js',
    mcp_config: { command: 'node', args: ['${__dirname}/server/mcp-server.js'], env: {} }
  },
  tools: [
    { name: 'rcp_open_plan', description: 'Open a PDF/PNG/JPG floor plan from this PC in the RCP Web Tool.' },
    { name: 'rcp_get_plan', description: 'Get the plan open in the RCP Web Tool as an image plus the allowed room types.' },
    { name: 'rcp_place_rooms', description: 'Send traced rooms; the tool places all RCP elements and returns counts, issues and a preview.' },
    { name: 'rcp_get_status', description: 'Show the current RCP result with a preview.' },
    { name: 'rcp_export', description: 'Save the placed RCP as a marked-up PDF or PNG file on this PC.' },
    { name: 'rcp_clear', description: 'Remove all rooms and fittings from the tool.' }
  ],
  keywords: ['rcp', 'reflected ceiling plan', 'mep', 'crediff'],
  compatibility: { platforms: ['win32', 'darwin'], runtimes: { node: '>=18.0.0' } }
};

// ---- minimal ZIP writer (deflate) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const { time, date } = dosTime(new Date());
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) }];
for (const f of FILES) {
  const full = path.join(ROOT, f);
  if (!fs.existsSync(full)) {
    console.error('Missing file: ' + f);
    process.exit(1);
  }
  entries.push({ name: 'server/' + f, data: fs.readFileSync(full) });
}
fs.writeFileSync(OUT, buildZip(entries));
console.log(`Built ${path.basename(OUT)} (${entries.length} files, ${(fs.statSync(OUT).size / 1024 / 1024).toFixed(2)} MB). Double-click it to install in Claude Desktop.`);
