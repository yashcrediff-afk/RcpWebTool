// Crediff RCP connector: tool definitions and texts shared by the PC connector (mcp-server.js, stdio)
// and the live website connector (server.js, /mcp/<link-id> over HTTPS). Zero dependencies.
'use strict';

const ROOM_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Room label from the drawing, e.g. "Bedroom 1", "Open Plan K/D/L"' },
    roomType: { type: 'string', description: 'One of the allowed room types returned by rcp_get_plan' },
    labelAreaM2: { type: 'number', description: 'Only if the drawing writes this room\'s floor area (e.g. "12.5 m²"): that number in m² (sq ft x 0.0929). Never estimate it. Used to set the real scale.' },
    polygon: {
      type: 'array',
      description: 'Room outline as [x,y] points normalized 0..1 of the plan image (0,0 = top-left). 4 points for rectangles, 6+ for L/U shapes. Trace along the inner face of the walls; rooms must not overlap.',
      items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }
    }
  },
  required: ['name', 'roomType', 'polygon']
};

const BED_SCHEMA = {
  type: 'object',
  properties: {
    centre: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
    widthNorm: { type: 'number' },
    heightNorm: { type: 'number' },
    headSide: { type: 'string', enum: ['top', 'bottom', 'left', 'right'] }
  },
  required: ['centre', 'widthNorm', 'heightNorm']
};

function toolList(mode) {
  const where = mode === 'live'
    ? 'Crediff RCP web app open in the user\'s browser (NOT Revit).'
    : 'Crediff RCP Web Tool on THIS PC (the browser app at 127.0.0.1:4173, NOT Revit; a plan open on the live website is reached through the Crediff RCP live connector instead).';
  const tools = [];
  if (mode !== 'live') {
    tools.push({
      name: 'rcp_open_plan',
      description: `${where} Open a floor plan file (PDF, PNG or JPG) from the user's computer in the tool. The tool starts and opens in the browser by itself. Call this when the user gives a file path, then call rcp_get_plan.`,
      annotations: { title: 'Open plan file', readOnlyHint: false, destructiveHint: false },
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Full path of the .pdf/.png/.jpg file, e.g. C:\\Plans\\Level10.pdf' } }, required: ['path'] }
    });
  }
  tools.push(
    {
      name: 'rcp_get_plan',
      description: `${where} Get the floor plan currently open in Crediff RCP as an image, plus the allowed room types, the coordinate system and the current scale. Call this first, look at the image, then call rcp_place_rooms.`,
      annotations: { title: 'Get plan', readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'rcp_place_rooms',
      description: `${where} Send the rooms (and beds) you traced on the plan. Crediff RCP places all RCP elements (lights, diffusers, sprinklers, detectors) with the Crediff rules and returns the fitting counts, any rule/clearance issues and a preview image. Replaces rooms already placed.`,
      annotations: { title: 'Place RCP', readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          rooms: { type: 'array', items: ROOM_SCHEMA },
          beds: { type: 'array', items: BED_SCHEMA },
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
      description: `${where} Show the current RCP result: counts per room, issues and a preview image.`,
      annotations: { title: 'RCP status', readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object', properties: {} }
    },
    mode === 'live'
      ? {
          name: 'rcp_export',
          description: `${where} Download the placed RCP as a marked-up PDF (default) or PNG in the user's browser.`,
          annotations: { title: 'Download RCP', readOnlyHint: false, destructiveHint: false },
          inputSchema: { type: 'object', properties: { format: { type: 'string', enum: ['pdf', 'png'], description: 'pdf (default) or png' } } }
        }
      : {
          name: 'rcp_export',
          description: `${where} Save the placed RCP as a marked-up PDF (default) or PNG file on this computer. Without a path it is saved next to the plan opened with rcp_open_plan, otherwise in the Downloads folder. Returns the saved file path.`,
          annotations: { title: 'Save RCP file', readOnlyHint: false, destructiveHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              format: { type: 'string', enum: ['pdf', 'png'], description: 'pdf (default) or png' },
              path: { type: 'string', description: 'Optional full path of the file or folder to save to, e.g. C:\\Plans\\Level10-rcp.pdf' }
            }
          }
        },
    {
      name: 'rcp_clear',
      description: `${where} Remove all rooms and fittings so you can start again.`,
      annotations: { title: 'Clear RCP', readOnlyHint: false, destructiveHint: true },
      inputSchema: { type: 'object', properties: {} }
    }
  );
  return tools;
}

function instructions(mode) {
  return 'For any request about the plan open in Crediff RCP or placing its RCP, use only these rcp_* tools. ' +
    'They operate on the Crediff RCP app, not the Revit model: never call Revit tools or claim to have changed Revit. ' +
    'If these tools are unavailable, stop and ask the user to reconnect Crediff RCP instead of switching to another integration. ' +
    (mode === 'live' ? '' : 'If the user gives a file path, call rcp_open_plan first. ') +
    'Steps: rcp_get_plan (look at the image), then rcp_place_rooms with every room traced, check the returned preview and fix rooms if needed, and rcp_export when the user wants the PDF/PNG.';
}

// Areas and fitting counts are only real with a measured scale: tell the AI app what it must send
function scaleAdvice(source) {
  const s = String(source || '');
  if (s === 'user' || s === 'labels') return 'Scale: measured (' + (s === 'user' ? 'set by the user' : 'from the room areas written on the drawing') + '). Do not send a scale.';
  const ask = 'Wherever the drawing writes a room\'s floor area (e.g. "12.5 m²"), give it as labelAreaM2 for that room: the tool then sets the real scale itself. ' +
    'Also, if a dimension line with a printed length (e.g. "3600") or a scale bar is readable, send scale {p1, p2, mm} with its two ends.';
  if (s === 'pdf' || s === 'ai') return 'Scale: taken from the drawing; confirm it. ' + ask;
  return 'SCALE NOT MEASURED: room areas and fitting counts will be wrong until it is. ' + ask;
}

function planText(p) {
  return [
    `Plan: ${p.name || 'plan'} (${p.width}x${p.height}px, ${p.mmPerPx ? Number(p.mmPerPx).toFixed(2) : '?'} mm/px${p.hasExactScale ? ', exact PDF scale' : ''}).`,
    scaleAdvice(p.scaleSource),
    `Allowed roomType values: ${(p.roomTypes || []).join(', ')}.`,
    'Coordinates: normalized [x,y] 0..1 of this image, [0,0] top-left (use the 0.1 dashed reference grid & edge ticks for accuracy). Trace EVERY enclosed room across the ENTIRE building footprint from top to bottom STRICTLY along its INNER wall faces (rectangles = 4 points; L/U rooms = 6+ points). NEVER skip large unlabeled Living / Kitchen / Dining areas (often at the bottom/side wrapping around a Terrace/Balcony with 6+ points). NEVER include exterior walls, partition thickness, or balconies inside Living / K/D/L. Rooms must not overlap. Use "Hall" for apartment hallways, trace balconies/terraces separately as "External", and do not trace title blocks, notes or legends.',
    'The tool moves each traced edge onto the nearest wall face drawn on the plan (up to ~450 mm), so give every room and its correct roomType, keep rooms that share a wall on the same coordinate, and give 3-decimal coordinates; perfect wall lines are not needed. ' +
    'Then call rcp_place_rooms with ALL rooms (and every bed shown: centre [x,y], widthNorm, heightNorm, and headSide = the side of the bed where the headboard/pillows are, usually against a wall). Bathrooms/WCs/En-suites never get ceiling lights (only 1 centered Extract Diffuser); the tool applies all Crediff rules and rectangular light grids automatically. After calling rcp_place_rooms, inspect the preview image carefully: if any interior area (especially Living / K/D/L) was missed or overlaps a wall/balcony, fix it and call rcp_place_rooms again.',
    Array.isArray(p.pdfTextHints) && p.pdfTextHints.length > 0 ? `PDF text labels [0..1]: ${JSON.stringify(p.pdfTextHints)}` : '',
    p.specMode ? `Spec mode: ${p.specMode}.` : ''
  ].filter(Boolean).join('\n');
}

function imageContent(dataUrl) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(dataUrl || ''));
  return { type: 'image', data: m ? m[2] : String(dataUrl || ''), mimeType: m ? m[1] : 'image/png' };
}

function summaryText(r) {
  if (!r || !Array.isArray(r.rooms)) return 'No result.';
  const lines = [`Placed ${r.totalFittings} fittings in ${r.rooms.length} room(s). Rule/clearance issues: ${r.issueCount}.`];
  for (const rm of r.rooms) {
    lines.push(`- ${rm.name} (${rm.type}, ${rm.areaM2} m2): Lights ${rm.lights}, Diffusers ${rm.diffusers}, Sprinklers ${rm.sprinklers}, Detectors ${rm.detectors}`);
  }
  if (r.roomsSnappedToWalls) lines.push(`${r.roomsSnappedToWalls} room outline(s) were moved onto the wall faces drawn on the plan; check the preview.`);
  if (r.issues && r.issues.length) lines.push('Issues: ' + r.issues.slice(0, 12).join(' | '));
  if (r.scaleMmPerPx) {
    const src = { user: 'set by the user', labels: 'from the room areas on the drawing', ai: 'from a dimension on the drawing', pdf: 'from the 1:N on the sheet', 'ai-estimated': 'ESTIMATED', bed: 'ESTIMATED from bed size', guess: 'GUESSED' }[r.scaleSource] || '';
    lines.push(`Scale: ${Number(r.scaleMmPerPx).toFixed(2)} mm/px${src ? ' (' + src + ')' : ''}`);
    if (['ai-estimated', 'bed', 'guess'].includes(r.scaleSource)) lines.push('Areas and counts are approximate: send labelAreaM2 for rooms that show their area, or a scale from a dimension line, and place again.');
  }
  return lines.join('\n');
}

function withPreview(text, r) {
  const content = [{ type: 'text', text }];
  if (r && r.previewPng) content.push(imageContent(r.previewPng));
  return { content };
}

function placeArgs(args) {
  if (!Array.isArray(args.rooms) || args.rooms.length === 0) throw new Error('rooms is required (at least one room).');
  return { rooms: args.rooms, beds: args.beds || [], scaleCalibration: args.scale ? { found: true, confidence: 'high', ...args.scale } : null };
}

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function initializeResult(params, mode) {
  const asked = params && params.protocolVersion;
  return {
    protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
    capabilities: { tools: { listChanged: false } },
    serverInfo: mode === 'live'
      ? { name: 'crediff-rcp-web', title: 'Crediff RCP (live website)', version: '1.3.4' }
      : { name: 'crediff-rcp-pc', title: 'Crediff RCP (this PC)', version: '1.3.4' },
    instructions: instructions(mode)
  };
}

// JSON-RPC dispatch shared by both connectors. callTool(name, args) does the actual work.
async function dispatch(msg, mode, callTool, onInit) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const isRequest = id !== undefined && id !== null;
  try {
    if (method === 'initialize') {
      if (onInit) await onInit(params || {});
      return reply(initializeResult(params, mode));
    }
    if (!isRequest) return null; // notifications
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: toolList(mode) });
    if (method === 'resources/list') return reply({ resources: [] });
    if (method === 'resources/templates/list') return reply({ resourceTemplates: [] });
    if (method === 'prompts/list') return reply({ prompts: [] });
    if (method === 'tools/call') {
      try {
        return reply(await callTool(params.name, params.arguments || {}));
      } catch (err) {
        return reply({ isError: true, content: [{ type: 'text', text: String((err && err.message) || err) }] });
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
  } catch (err) {
    return isRequest ? { jsonrpc: '2.0', id, error: { code: -32603, message: String((err && err.message) || err) } } : null;
  }
}

module.exports = { toolList, instructions, planText, imageContent, summaryText, withPreview, placeArgs, initializeResult, dispatch };
