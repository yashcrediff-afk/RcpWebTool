(function (global) {
  'use strict';

  const { Rules, Planner, AI, Export } = global.CrediffRcp;
  const { RcpCategory, MatchKind, SKIP_ROOM_TYPE } = Rules;

  const state = {
    ruleSet: Rules.starterSet(),
    baseCanvas: document.createElement('canvas'),
    hasPlan: false,
    fileName: 'rcp-plan',
    sourcePdfBytes: null,
    pdfDoc: null,
    pageIndex: 0,
    pageCount: 0,
    pdfTextHints: [],
    hasExactPdfScale: false,

    mmPerPx: 10,
    ceilingMm: 2600,
    snapGridMm: 0,
    specMode: 'standard',

    // Stored in baseCanvas pixel coordinates so changing scale keeps walls aligned
    rooms: [], // { id, name, rcpType, skipped, polygonPx: [{x,y}] }
    beds: [],  // { id, centrePx: {x,y}, lengthPx, widthPx, angleRad }
    fixtures: [], // output from Planner in mm coordinates
    roomResults: [],
    issues: [],

    selectedRoomId: null,
    selectedBedId: null,
    selectedFixtureId: null,
    focusRoomId: null,
    undoStack: [],

    tool: 'select',
    spacePanning: false,
    zoom: 1,
    panX: 20,
    panY: 20,

    // Transient drawing state
    dragStartScreen: null,
    dragStartWorldPx: null,
    currentWorldPx: null,
    polyDraftPx: [],
    scalePtsPx: [],
    pendingScalePxDist: 0,
    draggingFixtureId: null
  };

  let nextRoomNum = 1;
  let nextBedNum = 1;
  let nextManualFxNum = 1;

  const $ = (id) => document.getElementById(id);

  function setStatus(msg) {
    $('hudStatus').textContent = msg;
  }

  function cloneSnapshot() {
    return {
      mmPerPx: state.mmPerPx,
      rooms: JSON.parse(JSON.stringify(state.rooms)),
      beds: JSON.parse(JSON.stringify(state.beds)),
      fixtures: JSON.parse(JSON.stringify(state.fixtures))
    };
  }

  function pushUndo() {
    state.undoStack.push(cloneSnapshot());
    if (state.undoStack.length > 30) state.undoStack.shift();
    if ($('btnUndo')) $('btnUndo').disabled = state.undoStack.length === 0;
  }

  function performUndo() {
    if (state.undoStack.length === 0) return;
    const prev = state.undoStack.pop();
    state.mmPerPx = prev.mmPerPx;
    state.rooms = prev.rooms;
    state.beds = prev.beds;
    state.fixtures = prev.fixtures;
    state.selectedFixtureId = null;
    state.selectedBedId = null;
    if ($('btnUndo')) $('btnUndo').disabled = state.undoStack.length === 0;
    runCheckOnly();
    setStatus('Undid last change.');
  }

  function activeCategories() {
    return Array.from(document.querySelectorAll('.cat-toggle:checked')).map((el) => el.value);
  }

  function roomsInMm() {
    const s = state.mmPerPx;
    return state.rooms.map((r) => ({
      id: r.id,
      name: r.name,
      rcpType: r.rcpType,
      skipped: r.skipped,
      polygonMm: r.polygonPx.map((p) => ({ x: p.x * s, y: p.y * s }))
    }));
  }

  function bedsInMm() {
    const s = state.mmPerPx;
    return state.beds.map((b) => ({
      id: b.id,
      centre: { x: b.centrePx.x * s, y: b.centrePx.y * s },
      lengthMm: b.lengthPx * s,
      widthMm: b.widthPx * s,
      angleRad: b.angleRad || 0
    }));
  }

  function applyAiFloorPlanResult(res, options = {}) {
    const W = state.baseCanvas.width;
    const H = state.baseCanvas.height;
    const mergeRegion = options.mergeRegion || null;

    if (res.scaleCalibration?.found && res.scaleCalibration.mm > 0 && res.scaleCalibration.p1 && res.scaleCalibration.p2) {
      const dx = (res.scaleCalibration.p2[0] - res.scaleCalibration.p1[0]) * W;
      const dy = (res.scaleCalibration.p2[1] - res.scaleCalibration.p1[1]) * H;
      const pxDist = Math.hypot(dx, dy);
      const isEstimated = res.scaleCalibration.confidence === 'estimated';
      // Keep exact 1:N PDF scale over AI guesses; allow explicit numeric dimensions from AI
      if (pxDist > 10 && (!state.hasExactPdfScale || !isEstimated)) {
        state.mmPerPx = res.scaleCalibration.mm / pxDist;
        const note = res.scaleCalibration.note ? ` (${res.scaleCalibration.note})` : '';
        const conf = isEstimated ? ' — estimated, verify with 2-Click Set' : '';
        setStatus(`AI set scale: ${state.mmPerPx.toFixed(2)} mm/px${note}${conf}`);
      }
    }

    const inMerge = (ptPx) => {
      if (!mergeRegion) return true;
      const nx = ptPx.x / (W || 1);
      const ny = ptPx.y / (H || 1);
      return nx >= mergeRegion.x0 && nx <= mergeRegion.x0 + mergeRegion.w && ny >= mergeRegion.y0 && ny <= mergeRegion.y0 + mergeRegion.h;
    };

    if (Array.isArray(res.rooms) && res.rooms.length > 0) {
      const newRooms = res.rooms
        .filter((r) => Array.isArray(r.polygon) && r.polygon.length >= 3)
        .map((r) => ({
          id: `ai_r_${nextRoomNum++}`,
          name: r.name || `Room ${nextRoomNum}`,
          rcpType: r.roomType && state.ruleSet.roomTypes.includes(r.roomType) ? r.roomType : null,
          skipped: false,
          polygonPx: r.polygon.map(([nx, ny]) => ({ x: nx * W, y: ny * H }))
        }));
      if (mergeRegion && state.rooms.length > 0) {
        const kept = state.rooms.filter((rm) => !inMerge(Planner.Geo.centroid(rm.polygonPx)));
        state.rooms = kept.concat(newRooms);
      } else {
        state.rooms = newRooms;
      }
    }

    if (Array.isArray(res.beds)) {
      const newBeds = res.beds
        .filter((b) => Array.isArray(b.centre))
        .map((b) => {
          const wPx = (b.widthNorm || b.lengthNorm || 0.14) * W;
          const hPx = (b.heightNorm || b.widthNorm || 0.12) * H;
          return {
            id: `ai_b_${nextBedNum++}`,
            centrePx: { x: b.centre[0] * W, y: b.centre[1] * H },
            lengthPx: wPx,
            widthPx: hPx,
            angleRad: 0
          };
        });
      if (mergeRegion && state.beds.length > 0) {
        const keptBeds = state.beds.filter((bd) => !inMerge(bd.centrePx));
        state.beds = keptBeds.concat(newBeds);
      } else {
        state.beds = newBeds;
      }
      // Guard against wildly inflated/tiny scales using detected double bed dimensions (~2000 mm)
      const isEstimated = !res.scaleCalibration?.found || res.scaleCalibration.confidence === 'estimated';
      if (!state.hasExactPdfScale && newBeds.length > 0) {
        const bedLens = newBeds.map((b) => Math.max(b.lengthPx, b.widthPx)).filter((v) => v > 25).sort((a, b) => a - b);
        if (bedLens.length > 0) {
          const medPx = bedLens[Math.floor(bedLens.length / 2)];
          const curMm = medPx * state.mmPerPx;
          if (curMm > 2550 || curMm < 1450 || (isEstimated && (curMm > 2400 || curMm < 1550))) {
            state.mmPerPx = 2000 / medPx;
            setStatus(`Adjusted scale from bed size (${state.mmPerPx.toFixed(2)} mm/px) — verify with 2-Click Set if needed.`);
          }
        }
      }
    }

    if (!mergeRegion && state.hasPlan) {
      recoverMissingLowerLivingRoom();
    }
  }

  // If AI traced bedrooms/hall/bath/stores/terrace but skipped an unlabeled bottom Living/Kitchen/Dining area,
  // detect the bottom enclosed structural wall from baseCanvas and wrap Open Plan K/D/L cleanly around any Terrace.
  function recoverMissingLowerLivingRoom() {
    if (!state.rooms || state.rooms.length < 3 || !state.baseCanvas.width || !state.baseCanvas.height) return;
    const hasLiving = state.rooms.some((r) =>
      /living|k\/d\/l|kdl|kitchen|lounge|studio|office|retail|plant/i.test(`${r.rcpType || ''} ${r.name || ''}`)
    );
    if (hasLiving) return;

    const isExt = (r) => r.rcpType === 'External' || /\b(terrace|balcony|patio)\b/i.test(r.name || '');
    const interior = state.rooms.filter((r) => !isExt(r));
    if (interior.length < 2) return;

    const minX = Math.min(...interior.flatMap((r) => r.polygonPx.map((p) => p.x)));
    const maxX = Math.max(...interior.flatMap((r) => r.polygonPx.map((p) => p.x)));
    const upperBotY = Math.max(...interior.flatMap((r) => r.polygonPx.map((p) => p.y)));
    const W = state.baseCanvas.width, H = state.baseCanvas.height;
    const spanW = maxX - minX;
    if (spanW < 2500 / (state.mmPerPx || 10) || upperBotY > H * 0.82) return;

    let data;
    try { data = state.baseCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data; } catch { return; }
    const x0 = Math.max(0, Math.round(minX + spanW * 0.06));
    const x1 = Math.min(W - 1, Math.round(maxX - spanW * 0.06));
    const checkW = Math.max(1, x1 - x0);
    const hist = new Uint32Array(256);
    const yScan0 = Math.max(0, Math.round(upperBotY));
    for (let y = yScan0; y < H; y += 2) {
      for (let x = x0; x <= x1; x += 2) {
        const j = (y * W + x) * 4;
        hist[(data[j] * 299 + data[j + 1] * 587 + data[j + 2] * 114) / 1000 | 0]++;
      }
    }
    let bg = 0;
    for (let v = 1; v < 256; v++) if (hist[v] > hist[bg]) bg = v;

    const extBelow = state.rooms
      .filter(isExt)
      .map((r) => ({
        minX: Math.min(...r.polygonPx.map((p) => p.x)),
        maxX: Math.max(...r.polygonPx.map((p) => p.x)),
        minY: Math.min(...r.polygonPx.map((p) => p.y)),
        maxY: Math.max(...r.polygonPx.map((p) => p.y))
      }))
      .find((b) => b.maxY > upperBotY + 30);

    const minYNeed = Math.max(
      Math.round(upperBotY + 1800 / (state.mmPerPx || 10)),
      extBelow ? Math.round(extBelow.maxY + 250 / (state.mmPerPx || 10)) : 0
    );
    let yBottom = -1;
    for (let y = minYNeed; y <= H - 4; y++) {
      let wallHits = 0;
      for (let x = x0; x <= x1; x++) {
        const j = (y * W + x) * 4;
        const L = (data[j] * 299 + data[j + 1] * 587 + data[j + 2] * 114) / 1000 | 0;
        if (Math.abs(L - bg) > 28) wallHits++;
      }
      if (wallHits / checkW >= 0.55) {
        yBottom = y - 1;
        break;
      }
    }
    if (yBottom <= upperBotY + 1400 / (state.mmPerPx || 10)) return;

    let poly;
    if (extBelow && extBelow.minX > minX + spanW * 0.35 && extBelow.maxY < yBottom - 500 / (state.mmPerPx || 10)) {
      poly = [
        { x: minX, y: upperBotY },
        { x: extBelow.minX, y: upperBotY },
        { x: extBelow.minX, y: extBelow.maxY },
        { x: maxX, y: extBelow.maxY },
        { x: maxX, y: yBottom },
        { x: minX, y: yBottom }
      ];
    } else if (extBelow && extBelow.maxX < maxX - spanW * 0.35 && extBelow.maxY < yBottom - 500 / (state.mmPerPx || 10)) {
      poly = [
        { x: extBelow.maxX, y: upperBotY },
        { x: maxX, y: upperBotY },
        { x: maxX, y: yBottom },
        { x: minX, y: yBottom },
        { x: minX, y: extBelow.maxY },
        { x: extBelow.maxX, y: extBelow.maxY }
      ];
    } else {
      poly = [
        { x: minX, y: upperBotY },
        { x: maxX, y: upperBotY },
        { x: maxX, y: yBottom },
        { x: minX, y: yBottom }
      ];
    }

    const s = state.mmPerPx || 10;
    const areaM2 = Planner.Geo.areaM2(poly.map((p) => ({ x: p.x * s, y: p.y * s })));
    if (areaM2 < 9) return;
    state.rooms.push({
      id: `ai_r_${nextRoomNum++}`,
      name: 'Open Plan K/D/L',
      rcpType: state.ruleSet.roomTypes.includes('Living') ? 'Living' : null,
      skipped: false,
      polygonPx: poly
    });
  }

  // If zoomed deeply onto one plan on a multi-plan sheet, detect ONLY the visible viewport slice at sharp native res
  async function runAiDetectSmart(cfg) {
    const W = state.baseCanvas.width || 1;
    const H = state.baseCanvas.height || 1;
    const pc = $('planCanvas');
    if (pc && state.zoom > 1.25) {
      const tl = screenToWorldPx(0, 0);
      const br = screenToWorldPx(pc.width, pc.height);
      const sx = Math.max(0, Math.floor(tl.x));
      const sy = Math.max(0, Math.floor(tl.y));
      const ex = Math.min(W, Math.ceil(br.x));
      const ey = Math.min(H, Math.ceil(br.y));
      const sw = ex - sx;
      const sh = ey - sy;
      const areaFrac = (sw * sh) / (W * H);
      if (sw > 120 && sh > 120 && areaFrac < 0.72) {
        const subCanvas = document.createElement('canvas');
        subCanvas.width = sw;
        subCanvas.height = sh;
        subCanvas.getContext('2d').drawImage(state.baseCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
        const visibleCrop = { x0: sx / W, y0: sy / H, w: sw / W, h: sh / H };
        const croppedHints = (state.pdfTextHints || [])
          .map((t) => ({
            text: t.text,
            x: Number(((t.x - visibleCrop.x0) / visibleCrop.w).toFixed(3)),
            y: Number(((t.y - visibleCrop.y0) / visibleCrop.h).toFixed(3))
          }))
          .filter((t) => t.x >= 0 && t.x <= 1 && t.y >= 0 && t.y <= 1);
        const res = await AI.detectFloorPlan(cfg, subCanvas, state.ruleSet.roomTypes, {
          specMode: state.specMode,
          pdfTextHints: croppedHints
        });
        const mapped = AI.unmapResultFromCrop(res, visibleCrop);
        return { res: mapped, mergeRegion: visibleCrop };
      }
    }
    const res = await AI.detectFloorPlan(cfg, state.baseCanvas, state.ruleSet.roomTypes, {
      specMode: state.specMode,
      pdfTextHints: state.pdfTextHints
    });
    return { res, mergeRegion: null };
  }

  // ---------- One-click: find the rooms with whatever AI is already available, then place the RCP ----------
  const lsGet = (k) => {
    try { return localStorage.getItem(k) || ''; } catch { return ''; }
  };
  const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

  // Order: the AI used last time, then any provider with a saved key (or set up on the server),
  // then a local Ollama / LM Studio that is running and has a vision model. No questions asked.
  async function availableAis() {
    const P = AI.PROVIDERS;
    const order = [lsGet('rcp_ai_provider'), 'gemini', 'openai', 'claude', 'openrouter', 'ollama', 'lmstudio'].filter(
      (p, i, a) => p && P[p] && a.indexOf(p) === i
    );
    const out = [];
    for (const prov of order) {
      const cfg = {
        provider: prov,
        endpoint: lsGet(`rcp_ai_${prov}_endpoint`) || P[prov].defaultEndpoint,
        model: lsGet(`rcp_ai_${prov}_model`) || P[prov].defaultModel,
        apiKey: AI.isHosted() ? 'server-managed' : lsGet(`rcp_ai_${prov}_key`)
      };
      if (AI.isHosted()) {
        if (state.hostedProviders && state.hostedProviders[prov]) out.push(cfg);
        continue;
      }
      if (P[prov].needsKey) {
        if (cfg.apiKey) out.push(cfg);
        continue;
      }
      try {
        const models = await withTimeout(AI.listModels(cfg), 2500);
        const vision = models.filter((m) => AI.isLikelyVisionModel(m));
        if (vision.length) {
          if (!vision.includes(cfg.model)) cfg.model = vision[0];
          out.push(cfg);
        }
      } catch { /* not running */ }
    }
    return out;
  }

  let findingRooms = false;
  let findEpoch = 0;
  async function autoFindRooms() {
    if (!state.hasPlan) return false;
    if (findingRooms) {
      findEpoch++;
      findingRooms = false;
      $('btnGenerate').textContent = 'Place RCP';
      setStatus('Stopped AI room scan. Use AI Detect or draw rooms directly.');
      return false;
    }
    const myEpoch = ++findEpoch;
    findingRooms = true;
    const btn = $('btnGenerate');
    btn.textContent = 'Stop AI...';
    let timer = null;
    const errors = [];
    try {
      setStatus('Finding the rooms on your plan...');
      const ais = await availableAis();
      if (!findingRooms || myEpoch !== findEpoch) return false;
      if (ais.length === 0) {
        setTool('rectRoom');
        setStatus('No AI is set up, so drag a box over each room: the RCP is placed as you go. (To find rooms automatically, add a Gemini or OpenAI key once in AI Detect.)');
        return false;
      }
      for (const cfg of ais) {
        if (!findingRooms || myEpoch !== findEpoch) return false;
        const label = AI.PROVIDERS[cfg.provider].label;
        const local = cfg.provider === 'ollama' || cfg.provider === 'lmstudio';
        const t0 = Date.now();
        const tick = () => {
          const sec = Math.round((Date.now() - t0) / 1000);
          btn.textContent = `Stop AI (${sec}s)`;
          setStatus(`Finding rooms with ${label}... ${sec}s${local ? ' (a local model can take a few minutes)' : ''}`);
        };
        tick();
        clearInterval(timer);
        timer = setInterval(tick, 1000);
        try {
          const { res, mergeRegion } = await runAiDetectSmart(cfg);
          if (!findingRooms || myEpoch !== findEpoch || state.rooms.length > 0) return state.rooms.length > 0;
          applyAiFloorPlanResult(res, { mergeRegion });
          try { localStorage.setItem('rcp_ai_provider', cfg.provider); localStorage.setItem(`rcp_ai_${cfg.provider}_model`, cfg.model); } catch { /* ignore */ }
          return state.rooms.length > 0;
        } catch (err) {
          errors.push(`${label}: ${err.message}`);
        }
      }
      if (!findingRooms || myEpoch !== findEpoch) return false;
      setTool('rectRoom');
      setStatus(`Could not find the rooms automatically (${errors.join(' | ')}). Drag a box over each room instead: the RCP is placed as you go.`);
      return false;
    } finally {
      clearInterval(timer);
      if (myEpoch === findEpoch) {
        btn.disabled = false;
        btn.textContent = 'Place RCP';
        findingRooms = false;
      }
    }
  }

  // A hand-drawn room gets a type straight away so fittings appear immediately:
  // the room label printed on the PDF inside it if there is one, otherwise a guess from its size and shape.
  function guessRoom(polygonPx, fallbackName) {
    const W = state.baseCanvas.width || 1, H = state.baseCanvas.height || 1;
    const norm = polygonPx.map((p) => ({ x: p.x / W, y: p.y / H }));
    const labels = (state.pdfTextHints || []).filter(
      (t) => /[a-z]{3,}/i.test(t.text) && Planner.Geo.pointInPolygon({ x: t.x, y: t.y }, norm)
    );
    for (const t of labels) {
      const m = state.ruleSet.matchByName({ name: t.text, rcpType: null });
      if (m && m.roomType) return { name: t.text, rcpType: m.roomType, guessed: false };
    }
    const s = state.mmPerPx;
    const xs = polygonPx.map((p) => p.x * s), ys = polygonPx.map((p) => p.y * s);
    const minSide = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    const area = Planner.Geo.areaM2(polygonPx.map((p) => ({ x: p.x * s, y: p.y * s })));
    let type = 'Bathroom';
    if (minSide < 1500 && area >= 2.5) type = 'Hall';
    else if (area >= 15) type = 'Living';
    else if (area >= 7) type = 'Bedroom';
    else if (area < 2.5) type = 'Utility';
    if (!state.ruleSet.roomTypes.includes(type)) return { name: fallbackName, rcpType: null, guessed: false };
    return { name: `${type} ${nextRoomNum}`, rcpType: type, guessed: true };
  }

  // ---------- Wall lines read from the plan image, so no fitting is placed on a wall ----------
  // Walls form the big connected network of lines on a plan; text, hatching dots, furniture blocks and symbols
  // are small separate pieces and are ignored. Distances are kept in plan pixels and turned into mm on use.
  const WALL_CLEAR_MM = 240;
  let wallField = null;
  let wallFieldKey = '';

  function buildWallField() {
    const W = state.baseCanvas.width, H = state.baseCanvas.height;
    if (!state.hasPlan || !W || !H) return null;
    const k = Math.min(1, 1400 / Math.max(W, H));
    const w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(state.baseCanvas, 0, 0, w, h);
    let data;
    try { data = ctx.getImageData(0, 0, w, h).data; } catch { return null; }
    const n = w * h;
    const lum = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      lum[i] = (data[j] * 299 + data[j + 1] * 587 + data[j + 2] * 114) / 1000 | 0;
    }

    // Exclude solid outer scanner/slide margins (e.g. bright white strips outside dark CAD frames)
    const extMargin = new Uint8Array(n);
    const edgeLuma = lum[0];
    const edgeMatch = (v) => Math.abs(v - edgeLuma) <= 12;
    const q = new Int32Array(n);
    let qh = 0, qt = 0;
    const seedEdge = (idx) => {
      if (!extMargin[idx] && edgeMatch(lum[idx])) {
        extMargin[idx] = 1;
        q[qt++] = idx;
      }
    };
    for (let x = 0; x < w; x++) { seedEdge(x); seedEdge((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { seedEdge(y * w); seedEdge(y * w + w - 1); }
    while (qh < qt) {
      const idx = q[qh++];
      const x = idx % w, y = (idx / w) | 0;
      if (x > 0) seedEdge(idx - 1);
      if (x < w - 1) seedEdge(idx + 1);
      if (y > 0) seedEdge(idx - w);
      if (y < h - 1) seedEdge(idx + w);
    }
    const useMarginMask = qt > n * 0.04 && qt < n * 0.7;
    if (!useMarginMask) extMargin.fill(0);

    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) {
      if (!extMargin[i]) hist[lum[i]]++;
    }
    let bg = 0;
    for (let v = 1; v < 256; v++) if (hist[v] > hist[bg]) bg = v; // interior paper colour (white PDF or dark CAD)

    const raw = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (!extMargin[i] && Math.abs(lum[i] - bg) > 32) raw[i] = 1;
    }

    // Detect BOTH (1) thick/filled structural walls (>= 3px core) AND (2) long straight H/V wall lines
    // (>= 22px run, catching hollow double-line CAD walls) while ignoring 1px speckles, door arcs, and diagonal 'X' crosses.
    const mask = new Uint8Array(n);
    const core = new Uint8Array(n);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        if (!raw[i]) continue;
        const nb =
          raw[i - 1] + raw[i + 1] + raw[i - w] + raw[i + w] +
          raw[i - w - 1] + raw[i - w + 1] + raw[i + w - 1] + raw[i + w + 1];
        if (nb >= 5) core[i] = 1;
      }
    }
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        if (!raw[i]) continue;
        if (
          core[i] || core[i - 1] || core[i + 1] || core[i - w] || core[i + w] ||
          core[i - w - 1] || core[i - w + 1] || core[i + w - 1] || core[i + w + 1]
        ) {
          mask[i] = 1;
        }
      }
    }

    const MIN_RUN = Math.max(18, Math.round(Math.max(w, h) * 0.018));
    // Horizontal straight wall runs
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let x = 0;
      while (x < w) {
        if (!raw[row + x]) { x++; continue; }
        let end = x + 1;
        while (end < w && raw[row + end]) end++;
        if (end - x >= MIN_RUN) {
          for (let k = x; k < end; k++) mask[row + k] = 1;
        }
        x = end;
      }
    }
    // Vertical straight wall runs
    for (let x = 0; x < w; x++) {
      let y = 0;
      while (y < h) {
        if (!raw[y * w + x]) { y++; continue; }
        let end = y + 1;
        while (end < h && raw[end * w + x]) end++;
        if (end - y >= MIN_RUN) {
          for (let k = y; k < end; k++) mask[k * w + x] = 1;
        }
        y = end;
      }
    }

    const parent = new Int32Array(n).fill(-1);
    const find = (a) => {
      while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; }
      return a;
    };
    const join = (a, b) => {
      a = find(a); b = find(b);
      if (a !== b) parent[b] = a;
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!mask[i]) continue;
        parent[i] = i;
        if (x > 0 && parent[i - 1] >= 0) join(i - 1, i);
        if (y > 0) {
          const u = i - w;
          if (parent[u] >= 0) join(u, i);
          if (x > 0 && parent[u - 1] >= 0) join(u - 1, i);
          if (x < w - 1 && parent[u + 1] >= 0) join(u + 1, i);
        }
      }
    }
    const box = new Map();
    for (let i = 0; i < n; i++) {
      if (parent[i] < 0) continue;
      const r = find(i), x = i % w, y = (i / w) | 0;
      const b = box.get(r);
      if (!b) box.set(r, [x, y, x, y]);
      else { if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y; }
    }
    const minSpan = 0.05 * Math.max(w, h);
    const big = new Set();
    for (const [r, b] of box) if (Math.max(b[2] - b[0], b[3] - b[1]) >= minSpan) big.add(r);
    // chamfer distance (small px) to the nearest wall pixel
    const INF = 1e9;
    const dist = new Float32Array(n);
    for (let i = 0; i < n; i++) dist[i] = parent[i] >= 0 && big.has(find(i)) ? 0 : INF;
    const D = 1.4142;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x > 0) d = Math.min(d, dist[i - 1] + 1);
      if (y > 0) {
        d = Math.min(d, dist[i - w] + 1);
        if (x > 0) d = Math.min(d, dist[i - w - 1] + D);
        if (x < w - 1) d = Math.min(d, dist[i - w + 1] + D);
      }
      dist[i] = d;
    }
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x < w - 1) d = Math.min(d, dist[i + 1] + 1);
      if (y < h - 1) {
        d = Math.min(d, dist[i + w] + 1);
        if (x < w - 1) d = Math.min(d, dist[i + w + 1] + D);
        if (x > 0) d = Math.min(d, dist[i + w - 1] + D);
      }
      dist[i] = d;
    }
    return { w, h, k, dist };
  }

  // true when a point (plan mm) is closer than WALL_CLEAR_MM to a wall line on the drawing
  function isOnWall(pMm) {
    const key = [state.fileName, state.baseCanvas.width, state.baseCanvas.height, state.pageIndex || 0].join('|');
    if (key !== wallFieldKey) {
      wallFieldKey = key;
      wallField = buildWallField();
    }
    if (!wallField || !(state.mmPerPx > 0)) return false;
    const f = wallField;
    const x = Math.round((pMm.x / state.mmPerPx) * f.k), y = Math.round((pMm.y / state.mmPerPx) * f.k);
    if (x < 0 || y < 0 || x >= f.w || y >= f.h) return false;
    return f.dist[y * f.w + x] * (state.mmPerPx / f.k) < WALL_CLEAR_MM;
  }

  async function runGenerate() {
    if (!state.hasPlan) {
      setStatus('Upload a PDF/Image or load the sample plan first.');
      return;
    }
    if (state.rooms.length === 0) {
      const found = await autoFindRooms();
      if (!found || state.rooms.length === 0) return;
    }
    const rMm = roomsInMm();
    const bMm = bedsInMm();
    const res = Planner.generateLayout(rMm, bMm, state.ruleSet, {
      activeCategories: activeCategories(),
      snapGridMm: state.snapGridMm,
      ceilingMm: state.ceilingMm,
      specMode: state.specMode,
      isOnWall
    });
    state.fixtures = res.fixtures;
    state.roomResults = res.roomResults;
    state.issues = res.issues;
    state.selectedFixtureId = null;
    updateAllPanels();
    draw();
    setStatus(
      `Placed ${res.fixtures.length} fittings across ${state.rooms.length} room(s). Issues: ${res.issues.length}.` +
        (state.lastGuess ? ` New room set as ${state.lastGuess}: change its type in the Rooms list if that is wrong.` : '')
    );
    state.lastGuess = null;
  }

  // ---------- MCP bridge: Claude (via mcp-server.js) can read this plan and place rooms/RCP without copy-paste ----------
  function startMcpBridge() {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    const clientId = 'tab_' + Math.random().toString(36).slice(2, 10);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const post = (url, body) =>
      fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let lastSig = '';
    let bridgeCropBox = null;

    async function pushPlan() {
      if (!state.hasPlan) return;
      const W = state.baseCanvas.width, H = state.baseCanvas.height;
      let thumb = 0;
      try {
        const t = document.createElement('canvas');
        t.width = t.height = 12;
        t.getContext('2d').drawImage(state.baseCanvas, 0, 0, 12, 12);
        const d = t.getContext('2d').getImageData(0, 0, 12, 12).data;
        for (let i = 0; i < d.length; i += 4) thumb = (thumb * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) % 1000003;
      } catch { /* ignore */ }
      const sig = [state.fileName, W, H, state.mmPerPx.toFixed(3), thumb].join('|');
      if (sig === lastSig) return;
      lastSig = sig;
      try {
        const prep = AI.prepareCanvasForAi(state.baseCanvas, 1800, true, true);
        bridgeCropBox = prep.cropBox || null;
        const cb = bridgeCropBox || { x0: 0, y0: 0, w: 1, h: 1 };
        const croppedHints = (state.pdfTextHints || [])
          .map((t) => ({
            text: t.text,
            x: Number(((t.x - cb.x0) / (cb.w || 1)).toFixed(3)),
            y: Number(((t.y - cb.y0) / (cb.h || 1)).toFixed(3))
          }))
          .filter((t) => t.x >= 0 && t.x <= 1 && t.y >= 0 && t.y <= 1);
        const cw = Math.round(W * cb.w), ch = Math.round(H * cb.h);
        const k = Math.min(1, 1800 / Math.max(cw, ch, 1));
        AI.setLastImageSize(Math.round(cw * k), Math.round(ch * k));
        await post('/api/bridge/plan', {
          clientId,
          name: state.fileName || 'plan',
          width: W,
          height: H,
          mmPerPx: state.mmPerPx,
          hasExactScale: !!state.hasExactPdfScale,
          roomTypes: state.ruleSet.roomTypes,
          specMode: state.specMode,
          pdfTextHints: croppedHints.slice(0, 120),
          png: prep.dataUrl
        });
      } catch {
        lastSig = '';
      }
    }

    function summarize(includePreview) {
      const rooms = (state.roomResults || []).map((rr) => {
        const c = { Lights: 0, Diffusers: 0, Sprinklers: 0, Detectors: 0 };
        for (const f of rr.fixtures || []) if (c[f.category] !== undefined) c[f.category]++;
        return {
          name: rr.roomName,
          type: rr.match && rr.match.roomType,
          areaM2: Number((rr.areaM2 || 0).toFixed(1)),
          lights: c.Lights,
          diffusers: c.Diffusers,
          sprinklers: c.Sprinklers,
          detectors: c.Detectors
        };
      });
      const out = {
        rooms,
        totalFittings: (state.fixtures || []).length,
        issueCount: (state.issues || []).length,
        issues: (state.issues || []).slice(0, 12).map((i) => (typeof i === 'string' ? i : i.message || i.text || JSON.stringify(i))),
        scaleMmPerPx: state.mmPerPx
      };
      if (includePreview) {
        try {
          fitToViewport();
          draw();
          const full = Export.renderPlanToCanvas({
            baseCanvas: state.baseCanvas,
            rooms: state.rooms,
            beds: state.beds,
            fixtures: state.fixtures,
            roomResults: state.roomResults,
            specMode: state.specMode,
            mmPerPx: state.mmPerPx,
            showRooms: true,
            showBeds: true,
            showCoverage: false,
            showLegend: false
          });
          const cb = bridgeCropBox || { x0: 0, y0: 0, w: 1, h: 1 };
          const sx = Math.round(cb.x0 * full.width), sy = Math.round(cb.y0 * full.height);
          const sw = Math.max(1, Math.round(cb.w * full.width)), sh = Math.max(1, Math.round(cb.h * full.height));
          const maxOut = 1400;
          const sc = Math.min(2, maxOut / Math.max(sw, sh));
          const pv = document.createElement('canvas');
          pv.width = Math.max(1, Math.round(sw * sc));
          pv.height = Math.max(1, Math.round(sh * sc));
          pv.getContext('2d').drawImage(full, sx, sy, sw, sh, 0, 0, pv.width, pv.height);
          out.previewPng = pv.toDataURL('image/png');
          out.previewMime = 'image/png';
        } catch { /* canvas not available */ }
      }
      return out;
    }

    async function handle(cmd) {
      let result;
      try {
        if (cmd.type === 'applyRooms') {
          findingRooms = false;
          findEpoch++;
          if ($('btnGenerate')) { $('btnGenerate').disabled = false; $('btnGenerate').textContent = 'Place RCP'; }
          let parsed = AI.sanitizeFloorPlanResult(cmd.payload, state.ruleSet.roomTypes, state.pdfTextHints);
          if (bridgeCropBox) parsed = AI.unmapResultFromCrop(parsed, bridgeCropBox);
          if (!parsed.rooms || parsed.rooms.length === 0) {
            throw new Error('No usable rooms in the request. Send polygons as normalized [x,y] points (0..1) of the plan image.');
          }
          pushUndo();
          applyAiFloorPlanResult(parsed);
          await runGenerate();
          setStatus(`Claude placed ${state.fixtures.length} fittings across ${state.rooms.length} room(s).`);
          result = summarize(true);
        } else if (cmd.type === 'loadFile') {
          const { name, mime, data } = cmd.payload || {};
          if (!name || !data) throw new Error('No file data received.');
          const bin = atob(data);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          state.hasPlan = false;
          await handleFile(new File([bytes], name, { type: mime || '' }));
          if (!state.hasPlan) throw new Error('The tool could not open that file.');
          lastSig = '';
          await pushPlan();
          result = { ok: true, name: state.fileName, width: state.baseCanvas.width, height: state.baseCanvas.height, pages: state.pageCount || 1 };
        } else if (cmd.type === 'getState') {
          result = summarize(true);
        } else if (cmd.type === 'clear') {
          pushUndo();
          state.rooms = [];
          state.beds = [];
          state.fixtures = [];
          state.roomResults = [];
          state.issues = [];
          updateAllPanels();
          draw();
          result = { ok: true };
        } else {
          throw new Error('Unknown command ' + cmd.type);
        }
      } catch (err) {
        result = { error: err.message || String(err) };
      }
      await post('/api/bridge/result', { id: cmd.id, result }).catch(() => {});
    }

    setInterval(pushPlan, 2000);
    (async function loop() {
      for (;;) {
        try {
          const vis = document.visibilityState === 'visible' ? '1' : '0';
          const r = await fetch(`/api/bridge/poll?wait=20000&clientId=${encodeURIComponent(clientId)}&visible=${vis}`, { cache: 'no-store' });
          const j = await r.json();
          if (j.command) await handle(j.command);
        } catch {
          await sleep(3000);
        }
      }
    })();
  }

  // Decides local vs hosted behaviour once at start-up
  async function initModeAndBridge() {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    let me = { mode: 'local' };
    try {
      const r = await fetch('/api/me', { cache: 'no-store' });
      if (r.status === 401) { location.replace('/login.html'); return; }
      me = await r.json();
    } catch { /* offline: stay in local mode */ }

    if (me.mode === 'hosted') {
      AI.setHosted(true, me.providers || {});
      state.hostedProviders = me.providers || {};
      const managedProviders = Object.entries(state.hostedProviders)
        .filter(([, available]) => available)
        .map(([provider]) => (AI.PROVIDERS[provider] || {}).label || provider);
      const hostedNotice = $('hostedAiSetupNotice');
      if (hostedNotice) {
        hostedNotice.textContent = managedProviders.length > 0
          ? `Automatic placement is ready with ${managedProviders.join(', ')}. Choose a provider and run; no plan or AI reply copy/paste is needed.`
          : 'One-time setup: choose an AI provider and enter its API key below. After that, the plan is sent directly for automatic room detection and RCP placement. The key is saved in this browser and sent only to the selected provider. A ChatGPT subscription does not include OpenAI API access.';
        hostedNotice.style.display = 'block';
        hostedNotice.style.borderColor = managedProviders.length > 0 ? 'rgba(16, 185, 129, 0.55)' : 'rgba(245, 158, 11, 0.55)';
        hostedNotice.style.color = managedProviders.length > 0 ? '#6ee7b7' : '#fcd34d';
      }
      if ($('aiTabs')) $('aiTabs').style.display = 'none';
      if ($('aiProviderSettings')) $('aiProviderSettings').style.gridTemplateColumns = '1fr';
      for (const id of ['desktopAppsCard', 'claudeExtCard']) {
        const el = $(id);
        if (el) el.style.display = 'none';
      }
      if ($('webExternalAiCard')) $('webExternalAiCard').style.display = 'flex';
      if ($('btnRunAi')) $('btnRunAi').textContent = 'Analyze Plan & Place RCP';
      const sel = $('aiProvider');
      if (sel) {
        for (const o of Array.from(sel.options)) {
          if (o.value === 'ollama' || o.value === 'lmstudio') o.remove();
        }
        if (!Array.from(sel.options).some((o) => o.value === sel.value) && sel.options.length > 0) {
          const pref = Array.from(sel.options).find((o) => o.value === 'gemini') || sel.options[0];
          sel.value = pref.value;
          try { localStorage.setItem('rcp_ai_provider', sel.value); } catch { /* ignore */ }
        }
      }
      if (me.user && $('lblUser')) {
        $('lblUser').textContent = me.user;
        $('lblUser').style.display = '';
        $('btnLogout').style.display = '';
        $('btnLogout').addEventListener('click', async () => {
          await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
          location.replace('/login.html');
        });
      }
      return;
    }

    if ($('tabAiDesktop')) $('tabAiDesktop').textContent = 'Desktop AI Apps';
    startMcpBridge();
    // An old server process keeps old code. A server started by Start-RcpWebTool.bat restarts itself;
    // otherwise show one clear instruction, and hide it as soon as the new server answers.
    let staleBar = null;
    const checkServer = async () => {
      let h = null;
      try { h = await (await fetch('/api/health', { cache: 'no-store' })).json(); } catch { return; }
      const stale = !h || h.stale !== false;
      if (!stale) {
        if (staleBar) { staleBar.remove(); staleBar = null; }
        return;
      }
      if (staleBar) return;
      staleBar = document.createElement('div');
      staleBar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#b45309;color:#fff;padding:8px 14px;font:13px sans-serif;text-align:center;';
      staleBar.innerHTML = h && h.supervised
        ? 'Updating the RCP server... this takes a few seconds.'
        : 'The RCP server on this PC is running old code. Close the black <b>Crediff RCP Web Tool</b> window and double-click <b>Start-RcpWebTool.bat</b> once. After that it updates itself.';
      document.body.appendChild(staleBar);
    };
    checkServer();
    setInterval(checkServer, 5000);
  }

  function runCheckOnly() {
    const rMm = roomsInMm();
    const bMm = bedsInMm();
    state.issues = Planner.checkLayout(rMm, bMm, state.fixtures, state.ruleSet, isOnWall);
    updateAllPanels();
    draw();
  }

  // Coordinate conversions between screen canvas pixels and baseCanvas plan pixels
  function screenToWorldPx(sx, sy) {
    return {
      x: (sx - state.panX) / state.zoom,
      y: (sy - state.panY) / state.zoom
    };
  }

  function fitToViewport() {
    const canvas = $('planCanvas');
    if (!state.hasPlan || !canvas.width || !canvas.height) return;
    const pad = 40;
    const zx = (canvas.width - pad * 2) / state.baseCanvas.width;
    const zy = (canvas.height - pad * 2) / state.baseCanvas.height;
    state.zoom = Math.max(0.1, Math.min(4, Math.min(zx, zy)));
    state.panX = (canvas.width - state.baseCanvas.width * state.zoom) / 2;
    state.panY = (canvas.height - state.baseCanvas.height * state.zoom) / 2;
    $('lblZoom').textContent = Math.round(state.zoom * 100) + '%';
    draw();
  }

  function resizeViewportCanvas() {
    const vp = $('viewport');
    const canvas = $('planCanvas');
    const rect = vp.getBoundingClientRect();
    canvas.width = Math.max(100, Math.floor(rect.width));
    canvas.height = Math.max(100, Math.floor(rect.height));
    draw();
  }

  function draw() {
    const canvas = $('planCanvas');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (!state.hasPlan) return;

    ctx.save();
    ctx.translate(state.panX, state.panY);
    ctx.scale(state.zoom, state.zoom);

    // Base architectural plan
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, state.baseCanvas.width, state.baseCanvas.height);
    ctx.drawImage(state.baseCanvas, 0, 0);

    const showRooms = $('chkShowRooms').checked;
    const showBeds = $('chkShowBeds').checked;
    const showCoverage = $('chkShowCoverage').checked;
    const pxPerMm = 1 / state.mmPerPx;
    const rMmList = roomsInMm();
    const bMmList = bedsInMm();

    // Draw rooms
    if (showRooms) {
      for (let idx = 0; idx < state.rooms.length; idx++) {
        const room = state.rooms[idx];
        const rMm = rMmList[idx];
        const match = state.ruleSet.match(rMm, bMmList, Planner.Geo);
        const area = Planner.Geo.areaM2(rMm.polygonMm);
        const selected = room.id === state.selectedRoomId;

        ctx.save();
        ctx.beginPath();
        room.polygonPx.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.closePath();
        ctx.fillStyle = room.skipped
          ? 'rgba(100,116,139,0.16)'
          : selected
            ? 'rgba(56,189,248,0.16)'
            : 'rgba(56,189,248,0.07)';
        ctx.fill();
        ctx.strokeStyle = selected ? '#38bdf8' : room.skipped ? '#64748b' : '#0284c7';
        ctx.lineWidth = (selected ? 2.6 : 1.6) / state.zoom;
        ctx.stroke();

        const bPx = Planner.Geo.bounds(room.polygonPx);
        const roomW = bPx.maxX - bPx.minX;
        const fontPx = Math.max(9, Math.min(13, Math.round(11 / Math.max(0.85, state.zoom))));
        ctx.font = `600 ${fontPx}px sans-serif`;
        let tagText = `${room.name || 'Room'} (${area.toFixed(1)} m²)`;
        if (ctx.measureText(tagText).width > roomW - 14) {
          tagText = room.name || 'Room';
        }
        const tw = Math.min(roomW - 10, ctx.measureText(tagText).width);
        const padX = 5;
        const bh = fontPx + 6;
        const lx = bPx.minX + 6;
        const ly = bPx.minY + 6;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
        ctx.fillRect(lx, ly, tw + padX * 2, bh);
        ctx.fillStyle = match.kind === MatchKind.None && !room.skipped ? '#fcd34d' : '#f8fafc';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tagText, lx + padX, ly + bh / 2, Math.max(20, roomW - 16));
        ctx.restore();
      }
    }

    // Draw beds
    if (showBeds) {
      for (const bed of state.beds) {
        ctx.save();
        ctx.translate(bed.centrePx.x, bed.centrePx.y);
        ctx.rotate(bed.angleRad || 0);
        const isBedSel = bed.id === state.selectedBedId;
        ctx.fillStyle = isBedSel ? 'rgba(168, 85, 247, 0.28)' : 'rgba(168, 85, 247, 0.16)';
        ctx.strokeStyle = isBedSel ? '#f0abfc' : '#a855f7';
        ctx.lineWidth = (isBedSel ? 2.6 : 1.6) / state.zoom;
        ctx.fillRect(-bed.lengthPx / 2, -bed.widthPx / 2, bed.lengthPx, bed.widthPx);
        ctx.strokeRect(-bed.lengthPx / 2, -bed.widthPx / 2, bed.lengthPx, bed.widthPx);
        ctx.fillStyle = '#7e22ce';
        ctx.font = `bold ${Math.max(9, Math.round(11 / state.zoom))}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('BED', 0, 0);
        ctx.restore();
      }
    }

    // Draw placed RCP fixtures
    const activeCats = activeCategories();
    for (const fx of state.fixtures) {
      if (!activeCats.includes(fx.category)) continue;
      Export.drawFixtureCanvas(ctx, fx, pxPerMm, {
        showCoverage,
        zoom: state.zoom,
        selected: fx.id === state.selectedFixtureId
      });
    }

    // Transient drafts
    if (state.tool === 'rectRoom' && state.dragStartWorldPx && state.currentWorldPx) {
      const a = state.dragStartWorldPx;
      const b = state.currentWorldPx;
      ctx.strokeStyle = '#38bdf8';
      ctx.setLineDash([6 / state.zoom, 4 / state.zoom]);
      ctx.lineWidth = 2 / state.zoom;
      ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      ctx.setLineDash([]);
    } else if (state.tool === 'bed' && state.dragStartWorldPx && state.currentWorldPx) {
      const a = state.dragStartWorldPx;
      const b = state.currentWorldPx;
      ctx.strokeStyle = '#a855f7';
      ctx.setLineDash([6 / state.zoom, 4 / state.zoom]);
      ctx.lineWidth = 2 / state.zoom;
      ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      ctx.setLineDash([]);
    } else if (state.tool === 'polyRoom' && state.polyDraftPx.length > 0) {
      ctx.beginPath();
      state.polyDraftPx.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
      if (state.currentWorldPx) ctx.lineTo(state.currentWorldPx.x, state.currentWorldPx.y);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2 / state.zoom;
      ctx.stroke();
      for (const p of state.polyDraftPx) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4 / state.zoom, 0, Math.PI * 2);
        ctx.fillStyle = '#38bdf8';
        ctx.fill();
      }
    } else if (state.tool === 'scale' && state.scalePtsPx.length > 0) {
      const p1 = state.scalePtsPx[0];
      const p2 = state.scalePtsPx[1] || state.currentWorldPx;
      if (p2) {
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.strokeStyle = '#f43f5e';
        ctx.lineWidth = 2.4 / state.zoom;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(p1.x, p1.y, 5 / state.zoom, 0, Math.PI * 2);
      ctx.fillStyle = '#f43f5e';
      ctx.fill();
    }

    ctx.restore();
  }

  function updateAllPanels() {
    // Totals
    const counts = { Lights: 0, Diffusers: 0, Sprinklers: 0, Detectors: 0 };
    for (const fx of state.fixtures) counts[fx.category] = (counts[fx.category] || 0) + 1;
    $('totLights').textContent = counts.Lights;
    $('totDiff').textContent = counts.Diffusers;
    $('totSprk').textContent = counts.Sprinklers;
    $('totDet').textContent = counts.Detectors;
    $('lblScaleBadge').textContent = `${state.mmPerPx.toFixed(2)} mm/px`;
    $('inpMmPerPx').value = Number(state.mmPerPx.toFixed(2));
    $('lblRuleSource').textContent = state.ruleSet.sourceName;

    // Selected fixture card
    const selFx = state.fixtures.find((f) => f.id === state.selectedFixtureId);
    if (selFx) {
      $('selectedFixtureCard').style.display = 'flex';
      $('selectedFixtureInfo').innerHTML =
        `<b>${selFx.category}</b> ${selFx.familyHint ? '(' + selFx.familyHint + ')' : ''}<br/>` +
        `Room: ${selFx.roomName} (${selFx.roomType})<br/>` +
        `Pos: (${selFx.point.x}, ${selFx.point.y}) mm` +
        (selFx.shiftMm > 0 ? `<br/>Shifted ${selFx.shiftMm} mm for clearance` : '');
    } else {
      $('selectedFixtureCard').style.display = 'none';
    }

    // Room list
    $('lblRoomCount').textContent = state.rooms.length;
    const roomListEl = $('roomList');
    roomListEl.innerHTML = '';
    const rMmList = roomsInMm();
    const bMmList = bedsInMm();
    const types = state.ruleSet.roomTypes;

    state.rooms.forEach((room, idx) => {
      const rMm = rMmList[idx];
      const match = state.ruleSet.match(rMm, bMmList, Planner.Geo);
      const area = Planner.Geo.areaM2(rMm.polygonMm);
      const rf = state.fixtures.filter((f) => f.roomId === room.id);
      const cL = rf.filter((f) => f.category === 'Lights').length;
      const cD = rf.filter((f) => f.category === 'Diffusers').length;
      const cS = rf.filter((f) => f.category === 'Sprinklers').length;
      const cF = rf.filter((f) => f.category === 'Detectors').length;

      const div = document.createElement('div');
      div.className = 'room-item' + (room.id === state.selectedRoomId ? ' selected' : '');
      div.addEventListener('click', () => {
        state.selectedRoomId = room.id;
        updateAllPanels();
        draw();
      });

      const top = document.createElement('div');
      top.className = 'room-top';
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'room-name-inp';
      nameInput.value = room.name;
      nameInput.addEventListener('click', (e) => e.stopPropagation());
      nameInput.addEventListener('change', () => {
        pushUndo();
        room.name = nameInput.value.trim() || room.id;
        runGenerate();
      });
      if (state.focusRoomId === room.id) {
        state.focusRoomId = null;
        setTimeout(() => {
          nameInput.focus();
          nameInput.select();
        }, 0);
      }

      const areaLbl = document.createElement('span');
      areaLbl.className = 'room-area-txt';
      areaLbl.textContent = `${area.toFixed(1)} m²`;

      const delBtn = document.createElement('button');
      delBtn.className = 'danger';
      delBtn.textContent = '×';
      delBtn.title = 'Delete room';
      delBtn.style.padding = '1px 6px';
      delBtn.style.fontSize = '11px';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pushUndo();
        state.rooms = state.rooms.filter((x) => x.id !== room.id);
        state.fixtures = state.fixtures.filter((f) => f.roomId !== room.id);
        if (state.selectedRoomId === room.id) state.selectedRoomId = null;
        runCheckOnly();
      });
      top.appendChild(nameInput);
      top.appendChild(areaLbl);
      top.appendChild(delBtn);

      const typeRow = document.createElement('div');
      typeRow.className = 'room-meta-row';

      const typeSel = document.createElement('select');
      typeSel.className = 'room-type-sel';
      const autoOpt = document.createElement('option');
      autoOpt.value = '';
      autoOpt.textContent = match.kind === MatchKind.None ? 'Auto (Unmatched)' : `${match.roomType}`;
      typeSel.appendChild(autoOpt);
      for (const t of types) {
        const opt = document.createElement('option');
        opt.value = t;
        opt.textContent = t;
        typeSel.appendChild(opt);
      }
      const skipOpt = document.createElement('option');
      skipOpt.value = SKIP_ROOM_TYPE;
      skipOpt.textContent = SKIP_ROOM_TYPE;
      typeSel.appendChild(skipOpt);
      typeSel.value = room.skipped ? SKIP_ROOM_TYPE : (room.rcpType || '');
      typeSel.addEventListener('click', (e) => e.stopPropagation());
      typeSel.addEventListener('change', () => {
        if (typeSel.value === SKIP_ROOM_TYPE) {
          room.skipped = true;
          room.rcpType = SKIP_ROOM_TYPE;
        } else {
          room.skipped = false;
          room.rcpType = typeSel.value || null;
        }
        runGenerate();
      });

      const cnts = document.createElement('div');
      cnts.className = 'room-counts';
      cnts.innerHTML = `<span class="tag l">L:${cL}</span><span class="tag d">D:${cD}</span><span class="tag s">Sp:${cS}</span><span class="tag f">Det:${cF}</span>`;

      typeRow.appendChild(typeSel);
      typeRow.appendChild(cnts);

      div.appendChild(top);
      div.appendChild(typeRow);
      const rr = (state.roomResults || []).find((x) => x.roomId === room.id);
      if (rr?.specNotes?.length) {
        const noteEl = document.createElement('div');
        noteEl.style.fontSize = '10px';
        noteEl.style.color = '#94a3b8';
        noteEl.textContent = rr.specNotes.join(' • ');
        div.appendChild(noteEl);
      }
      roomListEl.appendChild(div);
    });

    // Issues list
    $('lblIssueCount').textContent = state.issues.length;
    const issueEl = $('issueList');
    issueEl.innerHTML = '';
    if (state.issues.length === 0) {
      issueEl.innerHTML = '<div style="color:var(--ok);font-size:11px;">No rule or clearance issues found.</div>';
    } else {
      for (const iss of state.issues) {
        const d = document.createElement('div');
        d.className = `issue-item ${iss.severity}`;
        d.innerHTML = `<b>[${iss.kind}] ${iss.roomName}:</b> ${iss.message}`;
        issueEl.appendChild(d);
      }
    }
  }

  // File loading (PDF + Image)
  async function handleFile(file) {
    if (!file) return;
    state.fileName = file.name.replace(/\.[^.]+$/, '') || 'rcp-plan';
    state.rooms = [];
    state.beds = [];
    state.fixtures = [];
    state.issues = [];
    state.selectedRoomId = null;
    state.selectedFixtureId = null;

    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
      if (!global.pdfjsLib) {
        alert('PDF.js could not load (are you offline?). Try an Image (PNG/JPG) or connect to internet for PDF support.');
        return;
      }
      global.pdfjsLib.GlobalWorkerOptions.workerSrc =
        'vendor/pdf.worker.min.js';
      const bytes = new Uint8Array(await file.arrayBuffer());
      state.sourcePdfBytes = bytes.slice();
      state.pdfDoc = await global.pdfjsLib.getDocument({ data: bytes }).promise;
      state.pageCount = state.pdfDoc.numPages;
      state.pageIndex = 0;
      await renderPdfPage(0);
      $('pdfPageWrap').style.display = state.pageCount > 1 ? 'flex' : 'none';
    } else {
      state.hasExactPdfScale = false;
      state.sourcePdfBytes = null;
      state.pdfDoc = null;
      state.pageCount = 0;
      state.pdfTextHints = [];
      $('pdfPageWrap').style.display = 'none';
      const url = URL.createObjectURL(file);
      const img = new Image();
      await new Promise((resolve) => {
      img.onerror = () => resolve();
      img.onload = () => {
        state.baseCanvas.width = img.naturalWidth;
        state.baseCanvas.height = img.naturalHeight;
        const ctx = state.baseCanvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, state.baseCanvas.width, state.baseCanvas.height);
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        state.hasPlan = true;
        state.mmPerPx = Math.max(2, Math.min(25, Number((12000 / Math.max(img.naturalWidth, img.naturalHeight)).toFixed(2))));
        $('dropEmpty').classList.add('hidden');
        fitToViewport();
        updateAllPanels();
        setStatus(`Loaded image "${file.name}" (${img.naturalWidth}×${img.naturalHeight} px). Click AI Detect, Draw Room, or Place RCP.`);
        resolve();
      };
      img.src = url;
      });
    }
  }

  async function renderPdfPage(idx) {
    if (!state.pdfDoc) return;
    state.pageIndex = idx;
    const page = await state.pdfDoc.getPage(idx + 1);
    const vp1 = page.getViewport({ scale: 1 });
    // Render crisp raster capped <= 3200 px so large multi-plan A1/A0 PDFs stay sharp when zoomed
    const maxPt = Math.max(vp1.width, vp1.height) || 1;
    const targetScale = Math.min(3, Math.min(3200 / maxPt, Math.max(1.35, 2200 / maxPt)));
    const vp = page.getViewport({ scale: targetScale });
    state.baseCanvas.width = Math.round(vp.width);
    state.baseCanvas.height = Math.round(vp.height);
    const ctx = state.baseCanvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, state.baseCanvas.width, state.baseCanvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    // Extract concise room labels/dimensions (skip long spec notes) AND exact 1:N architectural scale
    state.pdfTextHints = [];
    let detectedRatio = null;
    try {
      const tc = await page.getTextContent();
      const vw = vp1.width || 1;
      const vh = vp1.height || 1;
      const noiseRe = /^(rev|revision|scale|do\s*not\s*scale|copyright|drawing\s*no|checked\s*by|approved|client|sheet\s*no|date|drawn\s*by)$/i;
      const ratioCounts = {};
      for (const item of tc.items || []) {
        const txt = String(item.str || '').trim();
        if (!txt) continue;
        const mScale = txt.match(/\b1\s*:\s*(10|20|25|50|75|100|125|200|250|500)\b/);
        if (mScale) {
          const rVal = Number(mScale[1]);
          ratioCounts[rVal] = (ratioCounts[rVal] || 0) + 1;
        }
        const wordCount = txt.split(/\s+/).length;
        // Skip long specification paragraphs/callout sentences so they don't trick AI into wrapping margins
        if (txt.length < 2 || txt.length > 28 || wordCount > 4 || noiseRe.test(txt)) continue;
        const tx = item.transform ? item.transform[4] : 0;
        const ty = item.transform ? item.transform[5] : 0;
        const nx = Number((tx / vw).toFixed(3));
        const ny = Number((1 - ty / vh).toFixed(3));
        if (nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1) {
          state.pdfTextHints.push({ text: txt, x: nx, y: ny });
        }
      }
      const bestRatio = Object.entries(ratioCounts).sort((a, b) => b[1] - a[1])[0];
      if (bestRatio) detectedRatio = Number(bestRatio[0]);
    } catch { /* ignore if PDF has no text layer */ }
    state.hasPlan = true;
    if (detectedRatio > 0) {
      state.mmPerPx = Number(((detectedRatio * 25.4) / (72 * targetScale)).toFixed(3));
      state.hasExactPdfScale = true;
    } else {
      state.hasExactPdfScale = false;
      state.mmPerPx = Math.max(2, Math.min(25, Number((12000 / Math.max(state.baseCanvas.width, state.baseCanvas.height)).toFixed(2))));
    }
    $('dropEmpty').classList.add('hidden');
    $('lblPageInfo').textContent = `Page ${idx + 1}/${state.pageCount}`;
    fitToViewport();
    updateAllPanels();
    const scaleMsg = detectedRatio ? ` (auto-detected 1:${detectedRatio} = ${state.mmPerPx.toFixed(2)} mm/px)` : '';
    setStatus(`Loaded PDF page ${idx + 1}/${state.pageCount}${scaleMsg}. Zoom onto 1 plan or click AI Detect.`);
  }

  function loadSamplePlan() {
    state.hasExactPdfScale = false;
    state.sourcePdfBytes = null;
    state.pdfDoc = null;
    state.pdfTextHints = [];
    $('pdfPageWrap').style.display = 'none';
    state.fileName = 'sample-apartment-rcp';
    state.mmPerPx = 10; // 1 px = 10 mm => 1200x800 px = 12.0m x 8.0m
    state.baseCanvas.width = 1200;
    state.baseCanvas.height = 800;
    const ctx = state.baseCanvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 1200, 800);

    // Draw clean architectural walls
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 6;
    ctx.strokeRect(60, 60, 1080, 680);

    const drawWall = (x1, y1, x2, y2) => {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    };
    drawWall(520, 60, 520, 440);
    drawWall(60, 440, 820, 440);
    drawWall(520, 440, 520, 580);
    drawWall(320, 440, 320, 740);
    drawWall(820, 60, 820, 740);

    // Draw architectural room labels
    ctx.fillStyle = '#475569';
    ctx.font = 'bold 16px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('MASTER BEDROOM', 290, 110);
    ctx.fillText('BEDROOM 2', 670, 110);
    ctx.fillText('BATHROOM', 190, 500);
    ctx.fillText('HALLWAY', 420, 500);
    ctx.fillText('UTILITY', 420, 680);
    ctx.fillText('OPEN PLAN K/D/L', 980, 110);

    // Scale bar on plan
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(60, 770);
    ctx.lineTo(360, 770);
    ctx.stroke();
    ctx.font = '12px sans-serif';
    ctx.fillText('Scale Bar: 3000 mm', 210, 762);

    // Populate rooms & bed in px (1 px = 10 mm)
    state.rooms = [
      { id: 'r1', name: 'Master Bedroom', rcpType: null, skipped: false, polygonPx: [{ x: 64, y: 64 }, { x: 516, y: 64 }, { x: 516, y: 436 }, { x: 64, y: 436 }] },
      { id: 'r2', name: 'Bedroom 2', rcpType: null, skipped: false, polygonPx: [{ x: 524, y: 64 }, { x: 816, y: 64 }, { x: 816, y: 436 }, { x: 524, y: 436 }] },
      { id: 'r3', name: 'Bathroom', rcpType: null, skipped: false, polygonPx: [{ x: 64, y: 444 }, { x: 316, y: 444 }, { x: 316, y: 736 }, { x: 64, y: 736 }] },
      { id: 'r4', name: 'Hallway', rcpType: null, skipped: false, polygonPx: [{ x: 324, y: 444 }, { x: 816, y: 444 }, { x: 816, y: 576 }, { x: 324, y: 576 }] },
      { id: 'r5', name: 'Utility', rcpType: null, skipped: false, polygonPx: [{ x: 324, y: 584 }, { x: 816, y: 584 }, { x: 816, y: 736 }, { x: 324, y: 736 }] },
      { id: 'r6', name: 'Open Plan K/D/L', rcpType: null, skipped: false, polygonPx: [{ x: 824, y: 64 }, { x: 1136, y: 64 }, { x: 1136, y: 736 }, { x: 824, y: 736 }] }
    ];
    state.beds = [
      { id: 'bed1', centrePx: { x: 190, y: 250 }, lengthPx: 200, widthPx: 160, angleRad: 0 }
    ];
    nextRoomNum = 7;
    nextBedNum = 2;
    state.hasPlan = true;
    $('dropEmpty').classList.add('hidden');
    fitToViewport();
    runGenerate();
  }

  function setTool(tool) {
    state.tool = tool;
    state.polyDraftPx = [];
    state.scalePtsPx = [];
    state.dragStartWorldPx = null;
    document.querySelectorAll('.tool-btn').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
    const canvas = $('planCanvas');
    canvas.style.cursor = tool === 'pan' ? 'grab' : tool === 'select' ? 'default' : 'crosshair';
    const hints = {
      select: 'Select or drag any fixture; click a room in the list to highlight.',
      pan: 'Drag to pan, scroll wheel to zoom.',
      scale: 'Click point 1 and point 2 of a known dimension (e.g. 900 mm door).',
      rectRoom: 'Drag a rectangle inside a room to add it.',
      polyRoom: 'Click each corner of an L-shaped room, then double-click to finish.',
      bed: 'Drag over a bed to mark its footprint.',
      addFixture: 'Click inside any room to place a manual fixture.'
    };
    setStatus(hints[tool] || '');
    draw();
  }

  function hitTestFixture(worldPx) {
    const pxPerMm = 1 / state.mmPerPx;
    const hitRadPx = Math.max(12, 14 / state.zoom);
    for (let i = state.fixtures.length - 1; i >= 0; i--) {
      const fx = state.fixtures[i];
      const x = fx.point.x * pxPerMm;
      const y = fx.point.y * pxPerMm;
      if (Math.hypot(worldPx.x - x, worldPx.y - y) <= hitRadPx) return fx;
    }
    return null;
  }

  function hitTestBed(worldPx) {
    for (let i = state.beds.length - 1; i >= 0; i--) {
      const b = state.beds[i];
      const cos = Math.cos(-(b.angleRad || 0));
      const sin = Math.sin(-(b.angleRad || 0));
      const dx = worldPx.x - b.centrePx.x;
      const dy = worldPx.y - b.centrePx.y;
      const lx = dx * cos - dy * sin;
      const ly = dx * sin + dy * cos;
      if (Math.abs(lx) <= b.lengthPx / 2 && Math.abs(ly) <= b.widthPx / 2) return b;
    }
    return null;
  }

  function findRoomAtWorldPx(worldPx) {
    for (const r of state.rooms) {
      if (Planner.Geo.pointInPolygon(worldPx, r.polygonPx)) return r;
    }
    return null;
  }

  function populateRulesModal() {
    $('rulesModalTitle').textContent = state.ruleSet.sourceName;
    const tbody = $('rulesTableBody');
    tbody.innerHTML = '';
    for (const r of state.ruleSet.rules) {
      const tr = document.createElement('tr');
      tr.innerHTML =
        `<td><b>${r.roomType}</b></td><td>${r.category}</td><td>${r.pattern}</td>` +
        `<td>${r.spacingMm}</td><td>${r.minSpacingMm}</td><td>${r.wallOffsetMm}</td>` +
        `<td>${r.fittingSizeMm}</td><td>${r.coverageRadiusMm || '-'}</td><td>${r.maxPerRoom || '-'}</td>` +
        `<td>${r.areaPerFittingM2 || '-'}</td><td>${r.minRoomAreaM2 || '-'}</td><td>${r.targetLux || '-'}</td>` +
        `<td>${r.family || '-'}</td>`;
      tbody.appendChild(tr);
    }
  }

  function openModal(id) {
    $(id).classList.add('open');
  }

  function closeModal(id) {
    $(id).classList.remove('open');
  }

  function initEvents() {
    window.addEventListener('resize', resizeViewportCanvas);

    // Upload buttons & drag-drop
    $('btnUpload').addEventListener('click', () => $('fileInput').click());
    $('btnEmptyUpload').addEventListener('click', () => $('fileInput').click());
    const openAndPlace = async (file) => {
      if (!file) return;
      await handleFile(file);
      if (state.hasPlan) runGenerate(); // find rooms + place RCP straight away
    };
    $('fileInput').addEventListener('change', (e) => openAndPlace(e.target.files[0]));
    $('btnDemo').addEventListener('click', () => {
      closeModal('toolsModal');
      loadSamplePlan();
    });
    $('btnEmptyDemo').addEventListener('click', loadSamplePlan);

    const vp = $('viewport');
    vp.addEventListener('dragover', (e) => e.preventDefault());
    vp.addEventListener('drop', (e) => {
      e.preventDefault();
      if (e.dataTransfer.files?.length) openAndPlace(e.dataTransfer.files[0]);
    });

    $('btnPrevPage').addEventListener('click', () => {
      if (state.pageIndex > 0) renderPdfPage(state.pageIndex - 1);
    });
    $('btnNextPage').addEventListener('click', () => {
      if (state.pageIndex + 1 < state.pageCount) renderPdfPage(state.pageIndex + 1);
    });

    // Tool buttons
    document.querySelectorAll('.tool-btn').forEach((btn) => {
      btn.addEventListener('click', () => setTool(btn.dataset.tool));
    });

    // Settings inputs
    $('inpMmPerPx').addEventListener('change', () => {
      const val = Number($('inpMmPerPx').value);
      if (val > 0) {
        state.mmPerPx = val;
        if (state.rooms.length > 0) runGenerate();
        else updateAllPanels();
      }
    });
    $('inpCeilingMm').addEventListener('change', () => {
      const val = Number($('inpCeilingMm').value);
      if (val >= 1500) state.ceilingMm = val;
    });
    $('selSnapMm').addEventListener('change', () => {
      state.snapGridMm = Number($('selSnapMm').value) || 0;
      if (state.rooms.length > 0) runGenerate();
    });
    $('selSpecMode').addEventListener('change', () => {
      state.specMode = $('selSpecMode').value || 'standard';
      if (state.rooms.length > 0) runGenerate();
    });
    document.querySelectorAll('.cat-toggle').forEach((cb) => cb.addEventListener('change', () => {
      if (state.rooms.length > 0) runGenerate();
      else draw();
    }));
    ['chkShowRooms', 'chkShowBeds', 'chkShowCoverage'].forEach((id) =>
      $(id).addEventListener('change', draw)
    );

    // Actions
    $('btnToolsModal').addEventListener('click', () => {
      openModal('toolsModal');
    });
    $('btnUndo').addEventListener('click', performUndo);
    $('btnZoomIn').addEventListener('click', () => {
      if (!state.hasPlan) return;
      const c = $('planCanvas');
      const cx = c.width / 2, cy = c.height / 2;
      const newZoom = Math.min(8, state.zoom * 1.2);
      state.panX = cx - ((cx - state.panX) * newZoom) / state.zoom;
      state.panY = cy - ((cy - state.panY) * newZoom) / state.zoom;
      state.zoom = newZoom;
      $('lblZoom').textContent = Math.round(state.zoom * 100) + '%';
      draw();
    });
    $('btnZoomOut').addEventListener('click', () => {
      if (!state.hasPlan) return;
      const c = $('planCanvas');
      const cx = c.width / 2, cy = c.height / 2;
      const newZoom = Math.max(0.1, state.zoom / 1.2);
      state.panX = cx - ((cx - state.panX) * newZoom) / state.zoom;
      state.panY = cy - ((cy - state.panY) * newZoom) / state.zoom;
      state.zoom = newZoom;
      $('lblZoom').textContent = Math.round(state.zoom * 100) + '%';
      draw();
    });
    $('btnSaveProject').addEventListener('click', () => {
      const payload = {
        version: 1,
        fileName: state.fileName,
        mmPerPx: state.mmPerPx,
        ceilingMm: state.ceilingMm,
        snapGridMm: state.snapGridMm,
        rooms: state.rooms,
        beds: state.beds,
        fixtures: state.fixtures,
        rulesCsv: Rules.exportRulesCsv(state.ruleSet)
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = (state.fileName || 'rcp-project') + '.rcp.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      setStatus('Saved project (.rcp.json).');
    });
    $('btnLoadProject').addEventListener('click', () => $('projectInput').click());
    $('projectInput').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        pushUndo();
        if (data.rulesCsv) state.ruleSet = Rules.parseRulesCsv(data.rulesCsv, 'project-rules.csv');
        if (data.mmPerPx > 0) state.mmPerPx = data.mmPerPx;
        if (data.ceilingMm > 0) { state.ceilingMm = data.ceilingMm; $('inpCeilingMm').value = data.ceilingMm; }
        state.snapGridMm = data.snapGridMm || 0;
        $('selSnapMm').value = String(state.snapGridMm);
        state.rooms = Array.isArray(data.rooms) ? data.rooms : [];
        state.beds = Array.isArray(data.beds) ? data.beds : [];
        state.fixtures = Array.isArray(data.fixtures) ? data.fixtures : [];
        nextRoomNum = state.rooms.length + 1;
        nextBedNum = state.beds.length + 1;
        runCheckOnly();
        closeModal('toolsModal');
        setStatus(`Loaded project "${f.name}" (${state.rooms.length} rooms, ${state.fixtures.length} fittings).`);
      } catch (err) {
        alert('Could not load project: ' + err.message);
      }
    });

    $('btnGenerate').addEventListener('click', runGenerate);
    $('btnRunCheck').addEventListener('click', runCheckOnly);
    $('btnFit').addEventListener('click', fitToViewport);
    $('btnClearAll').addEventListener('click', () => {
      pushUndo();
      state.rooms = [];
      state.beds = [];
      state.fixtures = [];
      state.issues = [];
      state.selectedRoomId = null;
      state.selectedBedId = null;
      state.selectedFixtureId = null;
      updateAllPanels();
      draw();
    });

    $('btnDeleteFixture').addEventListener('click', () => {
      if (!state.selectedFixtureId) return;
      pushUndo();
      state.fixtures = state.fixtures.filter((f) => f.id !== state.selectedFixtureId);
      state.selectedFixtureId = null;
      runCheckOnly();
    });

    // Rules buttons
    $('btnViewRules').addEventListener('click', () => {
      populateRulesModal();
      openModal('rulesModal');
    });
    $('btnImportCsv').addEventListener('click', () => $('csvInput').click());
    $('csvInput').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const text = await f.text();
        state.ruleSet = Rules.parseRulesCsv(text, f.name);
        if (state.rooms.length > 0) runGenerate();
        else updateAllPanels();
        setStatus(`Loaded custom ruleset "${f.name}" (${state.ruleSet.rules.length} rows).`);
      } catch (err) {
        alert(err.message);
      }
    });
    $('btnExportCsv').addEventListener('click', () => {
      const csv = Rules.exportRulesCsv(state.ruleSet);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'crediff-rcp-rules.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    });
    $('btnResetRules').addEventListener('click', () => {
      state.ruleSet = Rules.starterSet();
      if (state.rooms.length > 0) runGenerate();
      else updateAllPanels();
    });

    // Exports
    $('btnExportPng').addEventListener('click', () => {
      if (!state.hasPlan) return;
      Export.exportPng({
        baseCanvas: state.baseCanvas,
        rooms: roomsInMm(),
        beds: bedsInMm(),
        fixtures: state.fixtures,
        roomResults: state.roomResults,
        specMode: state.specMode,
        mmPerPx: state.mmPerPx,
        showRooms: $('chkShowRooms').checked,
        showBeds: $('chkShowBeds').checked,
        showCoverage: $('chkShowCoverage').checked,
        showLegend: $('chkShowLegend').checked,
        fileName: state.fileName + '-rcp'
      });
    });

    $('btnExportPdf').addEventListener('click', async () => {
      if (!state.hasPlan) return;
      try {
        await Export.exportPdf({
          sourcePdfBytes: state.sourcePdfBytes,
          pageIndex: state.pageIndex,
          baseCanvas: state.baseCanvas,
          rooms: roomsInMm(),
          beds: bedsInMm(),
          fixtures: state.fixtures,
          roomResults: state.roomResults,
          specMode: state.specMode,
          ceilingMm: state.ceilingMm,
          mmPerPx: state.mmPerPx,
          showRooms: $('chkShowRooms').checked,
          showBeds: $('chkShowBeds').checked,
          showCoverage: $('chkShowCoverage').checked,
          showLegend: $('chkShowLegend').checked,
          fileName: state.fileName + '-rcp'
        });
      } catch (err) {
        alert(err.message);
      }
    });

    // AI Connector helpers (per-provider profiles just like CrediffCommands.AI)
    function loadAiConfig(provider) {
      const defProv = AI.isHosted() ? 'gemini' : 'ollama';
      let prov = provider || lsGet('rcp_ai_provider') || defProv;
      if (AI.isHosted() && (prov === 'ollama' || prov === 'lmstudio')) prov = 'gemini';
      const meta = AI.PROVIDERS[prov] || AI.PROVIDERS[defProv];
      return {
        provider: prov,
        endpoint: lsGet(`rcp_ai_${prov}_endpoint`) || meta.defaultEndpoint,
        model: lsGet(`rcp_ai_${prov}_model`) || meta.defaultModel,
        apiKey: lsGet(`rcp_ai_${prov}_key`) || ''
      };
    }

    function saveAiConfig(cfg) {
      try {
        localStorage.setItem('rcp_ai_provider', cfg.provider);
        localStorage.setItem(`rcp_ai_${cfg.provider}_endpoint`, cfg.endpoint || '');
        localStorage.setItem(`rcp_ai_${cfg.provider}_model`, cfg.model || '');
        if (cfg.apiKey) localStorage.setItem(`rcp_ai_${cfg.provider}_key`, cfg.apiKey);
      } catch { /* ignore */ }
    }

    const RECOMMENDED_MODELS = {
      ollama: ['gemma4:12b', 'qwen3.5:4b', 'llama3.2-vision', 'qwen2.5vl'],
      lmstudio: ['local-model'],
      openai: ['gpt-4.1-mini', 'gpt-4.1', 'gpt-4o-mini', 'gpt-4o'],
      claude: ['claude-sonnet-4-20250514', 'claude-3-7-sonnet-latest', 'claude-3-5-haiku-latest'],
      gemini: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
      openrouter: ['openai/gpt-4.1-mini', 'google/gemini-2.5-flash', 'anthropic/claude-sonnet-4']
    };

    function populateModelSelect(models, preferred) {
      const sel = $('aiModelSelect');
      const customInp = $('aiModelCustom');
      const unique = [...new Set((models || []).filter(Boolean))];
      sel.innerHTML = '';
      for (const m of unique) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = m;
        sel.appendChild(opt);
      }
      const custOpt = document.createElement('option');
      custOpt.value = '__custom__';
      custOpt.textContent = 'Custom model ID...';
      sel.appendChild(custOpt);

      if (preferred && unique.includes(preferred)) {
        sel.value = preferred;
        customInp.style.display = 'none';
      } else if (preferred && unique.length === 0) {
        sel.value = '__custom__';
        customInp.value = preferred;
        customInp.style.display = 'block';
      } else if (unique.length > 0) {
        sel.value = unique[0];
        customInp.style.display = 'none';
      } else {
        sel.value = '__custom__';
        customInp.style.display = 'block';
      }
    }

    function readAiFormConfig() {
      const selVal = $('aiModelSelect').value;
      const model = selVal === '__custom__' ? $('aiModelCustom').value.trim() : selVal.trim();
      return {
        provider: $('aiProvider').value,
        endpoint: $('aiEndpoint').value.trim(),
        model,
        apiKey: $('aiApiKey').value.trim()
      };
    }

    function syncAiProviderFields(prov) {
      const meta = AI.PROVIDERS[prov] || AI.PROVIDERS.ollama;
      const cfg = loadAiConfig(prov);
      const serverManaged = AI.isHosted() && !!(state.hostedProviders && state.hostedProviders[prov]);
      $('aiEndpointWrap').style.display = meta.hasEndpoint ? 'flex' : 'none';
      $('aiApiKeyWrap').style.display = meta.needsKey && !serverManaged ? 'flex' : 'none';
      if ($('aiModelSettings')) $('aiModelSettings').style.display = AI.isHosted() ? 'none' : '';
      $('aiEndpoint').value = cfg.endpoint;
      $('aiApiKey').value = cfg.apiKey;
      $('aiProviderHint').textContent =
        serverManaged
          ? `Uses the ${meta.label} key configured by your administrator.`
          : prov === 'gemini'
            ? 'Free tier available at Google AI Studio (aistudio.google.com/apikey). Your key is saved in this browser and sent directly to Google.'
            : prov === 'openai'
              ? 'Requires an OpenAI API key with API billing enabled. A ChatGPT subscription does not include API usage.'
            : prov === 'ollama'
              ? 'Runs locally on this PC. Install Ollama and a vision model; no API key is needed.'
              : prov === 'lmstudio'
                ? "Runs locally on this PC. Start LM Studio's local server and load a vision model."
                : 'Enter your API key (stored only in your browser).';
      const defaults = RECOMMENDED_MODELS[prov] || [meta.defaultModel];
      const list = cfg.model && !defaults.includes(cfg.model) ? [cfg.model, ...defaults] : defaults;
      populateModelSelect(list, cfg.model || defaults[0]);
      $('aiConnStatus').textContent = '';
    }

    $('aiModelSelect').addEventListener('change', () => {
      const isCustom = $('aiModelSelect').value === '__custom__';
      $('aiModelCustom').style.display = isCustom ? 'block' : 'none';
      if (isCustom) $('aiModelCustom').focus();
    });

    // AI modal tabs
    function setAiTab(mode) {
      const direct = mode === 'direct';
      $('tabAiDirect').classList.toggle('active', direct);
      $('tabAiDesktop').classList.toggle('active', !direct);
      $('paneAiDirect').style.display = direct ? 'flex' : 'none';
      $('paneAiDesktop').style.display = direct ? 'none' : 'flex';
      $('btnRunAi').style.display = direct ? 'inline-flex' : 'none';
    }
    $('tabAiDirect').addEventListener('click', () => setAiTab('direct'));
    $('tabAiDesktop').addEventListener('click', () => setAiTab('desktop'));

    async function tryAutoFillLocalModels(prov) {
      if (prov !== 'ollama' && prov !== 'lmstudio') return;
      try {
        const models = await AI.listModels(readAiFormConfig());
        const current = readAiFormConfig().model;
        const visionFirst = models.find((m) => AI.isLikelyVisionModel(m));
        const pick = models.includes(current) ? current : (visionFirst || models[0]);
        if (models.length > 0) {
          populateModelSelect(models, pick);
          $('aiConnStatus').style.color = '#6ee7b7';
          $('aiConnStatus').textContent = `Local ${prov} ready: ${models.join(', ')}`;
        }
      } catch {
        // Local daemon not running right now
      }
    }

    $('btnAiDetect').addEventListener('click', () => {
      if (!state.hasPlan) {
        setStatus('Upload a PDF or Image first.');
        return;
      }
      const cfg = loadAiConfig();
      $('aiProvider').value = cfg.provider;
      syncAiProviderFields(cfg.provider);
      $('aiError').style.display = 'none';
      if ($('desktopLaunchMsg')) $('desktopLaunchMsg').textContent = '';
      setAiTab(AI.isHosted() ? 'direct' : 'desktop');
      openModal('aiModal');
      if (!AI.isHosted()) {
        tryAutoFillLocalModels(cfg.provider);
        refreshDesktopApps();
      }
    });

    $('aiProvider').addEventListener('change', () => {
      const prov = $('aiProvider').value;
      syncAiProviderFields(prov);
      tryAutoFillLocalModels(prov);
    });

    $('btnFetchModels').addEventListener('click', async () => {
      const cfg = readAiFormConfig();
      saveAiConfig(cfg);
      $('aiError').style.display = 'none';
      $('aiConnStatus').textContent = 'Fetching installed/available models...';
      try {
        const models = await AI.listModels(cfg);
        const visionFirst = models.find((m) => AI.isLikelyVisionModel(m));
        const pick = models.includes(cfg.model) ? cfg.model : (visionFirst || models[0]);
        populateModelSelect(models, pick);
        $('aiConnStatus').style.color = '#6ee7b7';
        $('aiConnStatus').textContent = `Found ${models.length} model(s). Select from Model ID dropdown.`;
      } catch (err) {
        $('aiConnStatus').style.color = '#fca5a5';
        $('aiConnStatus').textContent = err.message;
      }
    });

    $('btnTestAi').addEventListener('click', async () => {
      const cfg = readAiFormConfig();
      saveAiConfig(cfg);
      $('aiError').style.display = 'none';
      $('aiConnStatus').style.color = '#94a3b8';
      $('aiConnStatus').textContent = 'Testing connection...';
      try {
        const reply = await AI.testConnection(cfg);
        $('aiConnStatus').style.color = '#6ee7b7';
        $('aiConnStatus').textContent = `Connected OK (${reply.slice(0, 40)}).`;
      } catch (err) {
        $('aiConnStatus').style.color = '#fca5a5';
        $('aiConnStatus').textContent = err.message;
      }
    });

    const MCP_DESKTOP_PROMPT =
      'Use the Crediff RCP tools to inspect the open plan, trace every room and visible bed, place the RCP, and check the result. Keep rooms inside their walls, do not overlap rooms, keep lights out of bathrooms and off beds, and verify all wall and clearance checks before finishing.';
    const VISION_DESKTOP_PROMPT =
      'Analyze the attached floor plan. Return only the room, bed, and scale-calibration JSON requested below. Trace all rooms inside their walls and mark visible beds. Do not invent rooms, dimensions, or fixture locations; Crediff RCP will place and check the fixtures.';

    // Desktop AI Apps: detect installed apps, configure MCP, open & give prompt directly
    async function refreshDesktopApps() {
      if (AI.isHosted()) return;
      const listEl = $('desktopAppsList');
      if (!listEl) return;
      try {
        const res = await (await fetch('/api/desktop-apps', { cache: 'no-store' })).json();
        const apps = res.apps || [];
        listEl.innerHTML = '';
        const needsReply = apps.some((app) =>
          !app.mcpCapable && app.id !== 'ollama' && app.id !== 'lmstudio'
        );
        if ($('desktopReplyCard')) $('desktopReplyCard').style.display = needsReply ? 'flex' : 'none';
        if (apps.length === 0) {
          listEl.innerHTML = '<div style="color:var(--muted);padding:6px 0;">No supported desktop AI apps detected on this PC.</div>';
          return;
        }
        for (const app of apps) {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border:1px solid var(--border);border-radius:8px;background:rgba(15,23,42,0.55);';
          const left = document.createElement('div');
          left.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0;';
          const badgeTxt = app.liveConnected ? 'Connected' : app.mcpCapable ? (app.mcpConfigured ? 'Ready' : 'Auto-Setup') : 'Chat App';
          const badgeColor = app.liveConnected ? '#10b981' : app.mcpConfigured ? '#38bdf8' : '#94a3b8';
          left.innerHTML = `<span style="width:22px;height:22px;border-radius:6px;background:rgba(56,189,248,0.16);color:#38bdf8;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:11px;flex-shrink:0;">${app.name.slice(0, 1).toUpperCase()}</span>` +
            `<div style="min-width:0;"><div style="font-weight:600;color:#f1f5f9;">${app.name}</div></div>` +
            `<span class="pill" style="border-color:${badgeColor};color:${badgeColor};font-size:10px;padding:1px 6px;">${badgeTxt}</span>`;

          const btn = document.createElement('button');
          btn.className = app.mcpCapable || app.id === 'chatgpt' ? 'primary' : '';
          btn.style.cssText = 'padding:5px 10px;font-size:11px;flex-shrink:0;';
          btn.textContent = app.id === 'ollama' || app.id === 'lmstudio'
            ? 'Open App'
            : app.mcpCapable ? 'Open & Place RCP' : 'Send Plan & Prompt';
          btn.addEventListener('click', async () => {
            const msg = $('desktopLaunchMsg');
            btn.disabled = true;
            msg.style.color = '#94a3b8';
            msg.textContent = `Opening ${app.name} and sending prompt...`;
            try {
              const prompt = app.mcpCapable
                ? MCP_DESKTOP_PROMPT
                : `${VISION_DESKTOP_PROMPT}\n\n${AI.buildFloorPlanPrompt(state.ruleSet.roomTypes, state.specMode, state.pdfTextHints)}`;
              const imageDataUrl = !app.mcpCapable && state.hasPlan ? AI.canvasToPngDataUrl(state.baseCanvas, 1800, true) : '';
              if (imageDataUrl) {
                const W = state.baseCanvas.width || 1, H = state.baseCanvas.height || 1;
                const k = Math.min(1, 1800 / Math.max(W, H));
                AI.setLastImageSize(Math.round(W * k), Math.round(H * k));
              }
              const r = await fetch('/api/desktop-apps/open', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: app.id, path: app.path, prompt, imageDataUrl })
              });
              const d = await r.json().catch(() => ({ error: 'Failed to launch desktop app.' }));
              if (!r.ok) throw new Error(d.error || 'Failed to launch desktop app.');
              msg.style.color = '#6ee7b7';
              if (app.mcpCapable && d.configuredMcp) {
                msg.textContent = `Opened ${app.name} with Crediff MCP. Press Enter to place and check the RCP.`;
              } else if (app.mcpCapable) {
                msg.style.color = '#fcd34d';
                msg.textContent = `Opened ${app.name}, but Crediff MCP is not connected. Click Connect Claude once, then retry.`;
              } else if (app.id === 'ollama' || app.id === 'lmstudio') {
                msg.textContent = `Opened ${app.name}. To analyze this plan, select it under Use AI in RCP and choose a loaded vision model.`;
              } else if (d.savedPngPath) {
                msg.textContent = `Plan and JSON-only prompt opened in ${app.name}. Review them and press Enter; then paste its JSON reply below.`;
              } else {
                msg.style.color = '#fcd34d';
                msg.textContent = `Opened ${app.name}, but the plan image was not attached. Try again or choose another detected app.`;
              }
              refreshDesktopApps();
            } catch (err) {
              msg.style.color = '#fca5a5';
              msg.textContent = err.message;
            } finally {
              btn.disabled = false;
            }
          });
          row.appendChild(left);
          const actions = document.createElement('div');
          actions.style.cssText = 'display:flex;align-items:center;gap:6px;flex-shrink:0;';
          if (app.id === 'claude') {
            const extBtn = document.createElement('button');
            extBtn.style.cssText = 'padding:5px 8px;font-size:11px;';
            extBtn.textContent = app.liveConnected ? 'Update Ext' : 'Install Ext';
            extBtn.title = 'Install or update the Crediff RCP extension in Claude Desktop';
            extBtn.addEventListener('click', () => $('btnInstallClaude')?.click());
            actions.appendChild(extBtn);
          }
          actions.appendChild(btn);
          row.appendChild(actions);
          listEl.appendChild(row);
        }
      } catch {
        listEl.innerHTML = '<div style="color:#fca5a5;">Could not scan desktop apps.</div>';
      }
    }

    // Claude Desktop: live connection state from the RCP extension's heartbeat
    async function refreshClaudeState() {
      if (AI.isHosted()) return;
      const box = $('claudeState');
      const card = $('claudeExtCard');
      const btn = $('btnInstallClaude');
      if (!box) return;
      try {
        const st = await (await fetch('/api/bridge/status', { cache: 'no-store' })).json();
        if (st.claudeConnected) {
          box.innerHTML = '&#10003; <b>Claude Desktop is connected.</b>';
          box.style.borderColor = '#10b981';
          if (btn) { btn.textContent = 'Reinstall'; btn.className = ''; }
          if (card) card.style.display = 'none';
        } else {
          box.innerHTML = '<b>Claude Desktop is not connected yet.</b> Click Connect Claude once to enable live plan reading.';
          box.style.borderColor = '#f59e0b';
          if (btn) { btn.textContent = 'Connect Claude'; btn.className = 'primary'; }
          if (card) card.style.display = 'flex';
        }
      } catch {
        box.textContent = 'Could not check Claude Desktop.';
      }
    }
    setInterval(() => {
      if ($('aiModal').classList.contains('open') && $('paneAiDesktop').style.display !== 'none') refreshClaudeState();
    }, 4000);
    $('tabAiDesktop').addEventListener('click', () => {
      refreshClaudeState();
      refreshDesktopApps();
    });
    $('btnScanDesktopApps').addEventListener('click', refreshDesktopApps);

    $('btnInstallClaude').addEventListener('click', async () => {
      const msg = $('claudeInstallMsg');
      try {
        const r = await fetch('/api/claude/install', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (r.status === 404) {
          throw new Error('The RCP server on this PC is an older version. Close the black Crediff RCP Web Tool window and double-click Start-RcpWebTool.bat once, then click Install again.');
        }
        const d = await r.json().catch(() => ({ error: 'Unexpected reply from the RCP server.' }));
        if (!r.ok) throw new Error(d.error || 'Could not open the installer.');
        msg.style.color = '#6ee7b7';
        if (d.alreadyInstalled) {
          msg.textContent = 'Already installed: Claude started this copy of the tool. Ask Claude to place the RCP.';
          return;
        }
        msg.textContent = 'Claude Desktop is showing the install dialog: click Install. ' + (d.removedOld ? 'The old manual connection was removed. ' : '') + 'This box turns green when Claude is connected.';
      } catch (err) {
        msg.style.color = '#fca5a5';
        msg.textContent = err.message;
      }
    });

    // Hosted web fallback: copy Plan PNG + Prompt for external ChatGPT/Claude web tabs and apply pasted JSON
    $('btnCopyWebPng')?.addEventListener('click', async () => {
      const msg = $('webExternalMsg');
      if (!state.hasPlan) {
        msg.style.color = '#fca5a5';
        msg.textContent = 'Upload a PDF or Image first.';
        return;
      }
      try {
        const dataUrl = AI.canvasToPngDataUrl(state.baseCanvas, 1800, true);
        const W = state.baseCanvas.width || 1, H = state.baseCanvas.height || 1;
        const k = Math.min(1, 1800 / Math.max(W, H));
        AI.setLastImageSize(Math.round(W * k), Math.round(H * k));
        const [hdr, b64] = String(dataUrl).split(',');
        const mime = (/:(.*?);/.exec(hdr) || [])[1] || 'image/png';
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        const blob = new Blob([u8], { type: mime });
        if (navigator.clipboard && window.ClipboardItem) {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          msg.style.color = '#6ee7b7';
          msg.textContent = 'Plan PNG copied to clipboard — paste it into ChatGPT / Claude.';
        } else {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = (state.fileName || 'plan') + '-ai.png';
          a.click();
          msg.style.color = '#6ee7b7';
          msg.textContent = 'Downloaded Plan PNG — upload it into ChatGPT / Claude.';
        }
      } catch (err) {
        msg.style.color = '#fca5a5';
        msg.textContent = err.message || 'Could not copy Plan PNG.';
      }
    });

    $('btnCopyWebPrompt')?.addEventListener('click', async () => {
      const msg = $('webExternalMsg');
      try {
        const prompt = AI.buildFloorPlanPrompt(state.ruleSet.roomTypes, state.specMode, state.pdfTextHints);
        await navigator.clipboard.writeText(prompt);
        msg.style.color = '#6ee7b7';
        msg.textContent = 'Prompt copied — paste it into ChatGPT / Claude with the PNG.';
      } catch (err) {
        msg.style.color = '#fca5a5';
        msg.textContent = err.message || 'Could not copy prompt.';
      }
    });

    $('btnOpenChatGptWeb')?.addEventListener('click', () => window.open('https://chatgpt.com/', '_blank', 'noopener,noreferrer'));
    $('btnOpenClaudeWeb')?.addEventListener('click', () => window.open('https://claude.ai/', '_blank', 'noopener,noreferrer'));

    async function applyExternalAiReply(raw, msg) {
      try {
        if (!state.hasPlan) throw new Error('Upload a PDF or Image first.');
        if (!raw.trim()) throw new Error('Paste the AI JSON reply first.');
        const W = state.baseCanvas.width || 1, H = state.baseCanvas.height || 1;
        const k = Math.min(1, 1800 / Math.max(W, H));
        AI.setLastImageSize(Math.round(W * k), Math.round(H * k));
        const parsed = AI.parseJsonBlock(raw);
        const clean = AI.sanitizeFloorPlanResult(parsed, state.ruleSet.roomTypes, state.pdfTextHints);
        if (!Array.isArray(clean.rooms) || clean.rooms.length === 0) {
          throw new Error('The reply contains no usable rooms. Copy the complete JSON response and try again.');
        }
        applyAiFloorPlanResult(clean);
        msg.style.color = '#94a3b8';
        msg.textContent = 'Checking room geometry and placing RCP...';
        await runGenerate();
        closeModal('aiModal');
      } catch (err) {
        msg.style.color = '#fca5a5';
        msg.textContent = err.message || 'Could not apply the AI reply.';
      }
    }

    $('btnApplyWebReply')?.addEventListener('click', () =>
      applyExternalAiReply($('webExternalReply')?.value || '', $('webExternalMsg'))
    );
    $('btnApplyDesktopReply')?.addEventListener('click', () =>
      applyExternalAiReply($('desktopExternalReply')?.value || '', $('desktopExternalMsg'))
    );

    $('btnRunAi').addEventListener('click', async () => {
      const cfg = readAiFormConfig();
      saveAiConfig(cfg);
      const errBox = $('aiError');
      errBox.style.display = 'none';

      const btn = $('btnRunAi');
      btn.disabled = true;
      btn.textContent = 'Analyzing Plan...';
      try {
        const { res, mergeRegion } = await runAiDetectSmart(cfg);
        applyAiFloorPlanResult(res, { mergeRegion });
        closeModal('aiModal');
        runGenerate();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.style.display = 'block';
      } finally {
        btn.disabled = false;
        btn.textContent = 'Detect Rooms & Place RCP';
      }
    });

    // Scale modal
    $('btnApplyScale').addEventListener('click', () => {
      const mm = Number($('inpScaleMm').value);
      if (mm > 0 && state.pendingScalePxDist > 1) {
        state.mmPerPx = mm / state.pendingScalePxDist;
        closeModal('scaleModal');
        state.scalePtsPx = [];
        setTool('select');
        if (state.rooms.length > 0) runGenerate();
        else updateAllPanels();
      }
    });

    // Modal close buttons
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });

    // Canvas mouse & wheel events
    const canvas = $('planCanvas');
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (!state.hasPlan) return;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      const newZoom = Math.max(0.1, Math.min(8, state.zoom * factor));
      state.panX = sx - ((sx - state.panX) * newZoom) / state.zoom;
      state.panY = sy - ((sy - state.panY) * newZoom) / state.zoom;
      state.zoom = newZoom;
      $('lblZoom').textContent = Math.round(state.zoom * 100) + '%';
      draw();
    }, { passive: false });

    canvas.addEventListener('mousedown', (e) => {
      if (!state.hasPlan) return;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const w = screenToWorldPx(sx, sy);

      if (state.tool === 'pan' || state.spacePanning || e.button === 1) {
        state.dragStartScreen = { x: sx - state.panX, y: sy - state.panY };
        return;
      }

      if (state.tool === 'select') {
        const fx = hitTestFixture(w);
        if (fx) {
          pushUndo();
          state.selectedFixtureId = fx.id;
          state.selectedBedId = null;
          state.draggingFixtureId = fx.id;
          updateAllPanels();
          draw();
          return;
        }
        const bd = hitTestBed(w);
        if (bd) {
          state.selectedBedId = bd.id;
          state.selectedFixtureId = null;
          setStatus('Bed selected — press Delete to remove it.');
          updateAllPanels();
          draw();
          return;
        }
        const rm = findRoomAtWorldPx(w);
        state.selectedFixtureId = null;
        state.selectedBedId = null;
        state.selectedRoomId = rm ? rm.id : null;
        updateAllPanels();
        draw();
        return;
      }

      if (state.tool === 'scale') {
        state.scalePtsPx.push(w);
        if (state.scalePtsPx.length === 2) {
          const d = Math.hypot(
            state.scalePtsPx[1].x - state.scalePtsPx[0].x,
            state.scalePtsPx[1].y - state.scalePtsPx[0].y
          );
          state.pendingScalePxDist = d;
          $('scalePxInfo').textContent = `Measured ${d.toFixed(1)} pixels on screen.`;
          openModal('scaleModal');
          $('inpScaleMm').focus();
        }
        draw();
        return;
      }

      if (state.tool === 'rectRoom' || state.tool === 'bed') {
        state.dragStartWorldPx = w;
        state.currentWorldPx = w;
        draw();
        return;
      }

      if (state.tool === 'polyRoom') {
        state.polyDraftPx.push(w);
        draw();
        return;
      }

      if (state.tool === 'addFixture') {
        const rm = findRoomAtWorldPx(w);
        if (!rm) {
          setStatus('Click inside a room boundary to add a fixture.');
          return;
        }
        const cat = $('selManualCat').value;
        const mmPt = { x: Math.round(w.x * state.mmPerPx), y: Math.round(w.y * state.mmPerPx) };
        const rMm = roomsInMm().find((x) => x.id === rm.id);
        const match = state.ruleSet.match(rMm, bedsInMm(), Planner.Geo);
        const rule = match.ruleFor(cat);
        const fx = {
          id: `manual_${nextManualFxNum++}`,
          roomId: rm.id,
          roomName: rm.name,
          roomType: match.roomType || 'Manual',
          category: cat,
          familyHint: rule?.family || '',
          fittingSizeMm: rule?.fittingSizeMm || 150,
          coverageRadiusMm: rule?.coverageRadiusMm || 0,
          point: mmPt,
          ideal: mmPt,
          shiftMm: 0,
          axisAngle: Planner.Geo.axisAngle(rMm.polygonMm),
          ceilingMm: state.ceilingMm,
          byHand: true
        };
        state.fixtures.push(fx);
        state.selectedFixtureId = fx.id;
        runCheckOnly();
      }
    });

    canvas.addEventListener('mousemove', (e) => {
      if (!state.hasPlan) return;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const w = screenToWorldPx(sx, sy);
      state.currentWorldPx = w;

      if (state.dragStartScreen) {
        state.panX = sx - state.dragStartScreen.x;
        state.panY = sy - state.dragStartScreen.y;
        draw();
        return;
      }

      if (state.draggingFixtureId) {
        const fx = state.fixtures.find((f) => f.id === state.draggingFixtureId);
        if (fx) {
          fx.point = { x: Math.round(w.x * state.mmPerPx), y: Math.round(w.y * state.mmPerPx) };
          fx.byHand = true;
          draw();
        }
        return;
      }

      if (state.dragStartWorldPx || state.polyDraftPx.length > 0 || state.scalePtsPx.length === 1) {
        draw();
      }
    });

    canvas.addEventListener('mouseup', () => {
      if (state.dragStartScreen) {
        state.dragStartScreen = null;
        return;
      }
      if (state.draggingFixtureId) {
        state.draggingFixtureId = null;
        runCheckOnly();
        return;
      }
      if ((state.tool === 'rectRoom' || state.tool === 'bed') && state.dragStartWorldPx && state.currentWorldPx) {
        const a = state.dragStartWorldPx;
        const b = state.currentWorldPx;
        state.dragStartWorldPx = null;
        const w = Math.abs(b.x - a.x);
        const h = Math.abs(b.y - a.y);
        if (w < 12 || h < 12) {
          draw();
          return;
        }
        const minX = Math.min(a.x, b.x);
        const minY = Math.min(a.y, b.y);
        if (state.tool === 'rectRoom') {
          pushUndo();
          const id = `room_${nextRoomNum}`;
          const polygonPx = [
            { x: minX, y: minY },
            { x: minX + w, y: minY },
            { x: minX + w, y: minY + h },
            { x: minX, y: minY + h }
          ];
          const g = guessRoom(polygonPx, `Room ${nextRoomNum}`);
          nextRoomNum++;
          state.rooms.push({ id, name: g.name, rcpType: g.rcpType, skipped: false, polygonPx });
          state.lastGuess = g.guessed ? g.rcpType : null;
          state.selectedRoomId = id;
          state.focusRoomId = id;
          runGenerate();
        } else {
          pushUndo();
          const bedId = `bed_${nextBedNum++}`;
          state.beds.push({
            id: bedId,
            centrePx: { x: minX + w / 2, y: minY + h / 2 },
            lengthPx: Math.max(w, h),
            widthPx: Math.min(w, h),
            angleRad: w >= h ? 0 : Math.PI / 2
          });
          state.selectedBedId = bedId;
          runGenerate();
        }
      }
    });

    canvas.addEventListener('dblclick', () => {
      if (state.tool === 'polyRoom' && state.polyDraftPx.length >= 3) {
        // Ignore the extra click produced right before dblclick if duplicate
        const pts = state.polyDraftPx.slice();
        if (pts.length > 3 && Planner.Geo.dist(pts[pts.length - 1], pts[pts.length - 2]) < 4) pts.pop();
        state.polyDraftPx = [];
        if (pts.length >= 3) {
          pushUndo();
          const id = `room_${nextRoomNum}`;
          const g = guessRoom(pts, `Room ${nextRoomNum}`);
          nextRoomNum++;
          state.rooms.push({ id, name: g.name, rcpType: g.rcpType, skipped: false, polygonPx: pts });
          state.lastGuess = g.guessed ? g.rcpType : null;
          state.selectedRoomId = id;
          state.focusRoomId = id;
          runGenerate();
        } else {
          draw();
        }
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        performUndo();
        return;
      }
      if (e.code === 'Space') {
        state.spacePanning = true;
        $('planCanvas').style.cursor = 'grab';
      } else if (e.key === 'Escape') {
        state.polyDraftPx = [];
        state.scalePtsPx = [];
        state.dragStartWorldPx = null;
        draw();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (state.selectedFixtureId) {
          pushUndo();
          state.fixtures = state.fixtures.filter((f) => f.id !== state.selectedFixtureId);
          state.selectedFixtureId = null;
          runCheckOnly();
        } else if (state.selectedBedId) {
          pushUndo();
          state.beds = state.beds.filter((b) => b.id !== state.selectedBedId);
          state.selectedBedId = null;
          runGenerate();
        }
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        state.spacePanning = false;
        $('planCanvas').style.cursor = state.tool === 'pan' ? 'grab' : state.tool === 'select' ? 'default' : 'crosshair';
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    initEvents();
    resizeViewportCanvas();
    updateAllPanels();
    initModeAndBridge();
  });
})(window);
