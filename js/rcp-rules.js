(function (global) {
  'use strict';

  const CrediffRcp = (global.CrediffRcp = global.CrediffRcp || {});

  const RcpCategory = {
    Lights: 'Lights',
    Diffusers: 'Diffusers',
    Sprinklers: 'Sprinklers',
    Detectors: 'Detectors',
    PlacementOrder: ['Lights', 'Diffusers', 'Sprinklers', 'Detectors'],
    normalize(name) {
      const n = (name || '').trim().toLowerCase();
      return this.PlacementOrder.find((c) => c.toLowerCase() === n) || (name || '').trim();
    },
    isKnown(name) {
      const n = (name || '').trim().toLowerCase();
      return this.PlacementOrder.some((c) => c.toLowerCase() === n);
    },
    singular(cat) {
      switch (this.normalize(cat)) {
        case 'Lights': return 'light';
        case 'Diffusers': return 'diffuser';
        case 'Sprinklers': return 'sprinkler';
        case 'Detectors': return 'detector';
        default: return String(cat || '').toLowerCase();
      }
    }
  };

  const PlacementPattern = {
    UniformGrid: 'UniformGrid',
    AroundBed: 'AroundBed',
    CentredGrid: 'CentredGrid',
    None: 'None'
  };

  const MatchKind = {
    None: 'None',
    Parameter: 'Parameter',
    Name: 'Name',
    Contents: 'Contents',
    Shape: 'Shape'
  };

  const STARTER_SET_NAME = 'Crediff starter set';
  const SKIP_ROOM_TYPE = '(skip this room)';
  const CORRIDOR_TYPE = 'Corridor';
  const UTILISATION_FACTOR = 0.5;
  const MAINTENANCE_FACTOR = 0.8;
  const DEFAULT_LAMP_LUMENS = 800;

  // Verbatim StarterRows from CrediffCommands.RCP/RcpRulesFile.cs
  const STARTER_ROWS_CSV = [
    'Shaft or lift,Shaft;Lift;Void;Duct;Chute,Lights,None,1,0,0,0,1,0,,0',
    'External,Balcony;Terrace;Garden;Courtyard;Loggia;Outdoor;Winter Garden,Lights,None,1,0,0,0,1,0,,0',
    'Riser,Riser,Lights,UniformGrid,3000,600,300,300,300,150,,0,1,,1.5',
    'Riser,,Sprinklers,None,1,0,0,0,1,0',
    'Riser,,Detectors,None,1,0,0,0,1,0',
    'Stair,Stair;Staircase;Stairwell;Stairs,Lights,UniformGrid,3000,600,500,600,300,150,,0,4',
    'Stair,,Sprinklers,None,1,0,0,0,1,0',
    'Stair,,Detectors,UniformGrid,10500,1000,500,2000,150,50,,7500,1',
    'Bin store,Bin;Refuse;Waste;Recycling;Cycle;Bike;Bicycle,Lights,UniformGrid,3000,600,600,600,300,150,,0',
    'Bin store,,Sprinklers,UniformGrid,4000,2000,300,500,100,100,,0,,12',
    'Bin store,,Detectors,UniformGrid,7500,1000,500,2000,150,50,Heat,5300',
    'Bathroom Pod,Bathroom Pod;Prefab Pod;Pod,Lights,None,1,0,0,0,1,0',
    'Bathroom Pod,,Diffusers,CentredGrid,3000,1000,300,800,200,250,Extract,0,1',
    'Bathroom Pod,,Sprinklers,None,1,0,0,0,1,0',
    'Bathroom Pod,,Detectors,None,1,0,0,0,1,0',
    'Bathroom,Bathroom;Bath;Shower;Ensuite;En-suite;En suite;WC;Toilet;Washroom;Restroom;Cloakroom,Lights,None,1,0,0,0,1,0',
    'Bathroom,,Diffusers,CentredGrid,3000,1000,300,800,200,250,Extract,0,1',
    'Bathroom,,Sprinklers,None,1,0,0,0,1,0',
    'Bathroom,,Detectors,None,1,0,0,0,1,0',
    'Utility,Utility;Laundry;Utility Cupboard;Plant Cupboard;Airing;Boiler;MVHR,Lights,CentredGrid,2400,600,300,400,150,150,,0,2,,1,100,1000',
    'Utility,,Diffusers,CentredGrid,3000,600,150,600,200,250,Extract,0,1',
    'Utility,,Sprinklers,CentredGrid,4000,2000,300,500,100,100,,0,1,,2',
    'Utility,,Detectors,CentredGrid,7500,1000,300,1000,120,50,Heat,5300,1,,4',
    'Bedroom,Bedroom;Bed;Guest;Nursery;Dorm;Sleeping;Master,Lights,CentredGrid,2600,600,350,400,150,150,,0,4,,,100,1000',
    'Bedroom,,Diffusers,CentredGrid,4000,1500,500,1500,200,250,Supply,0,1',
    'Bedroom,,Sprinklers,CentredGrid,4800,2000,300,800,100,100,,0,,25',
    'Bedroom,,Detectors,CentredGrid,10500,1000,300,1500,120,50,Smoke,7500',
    'Living,K/D/L;KDL;K-D-L;Kitchen/Living;Kitchen Living;Kitchen/Dining;Open Plan;Studio;Bedsit;Living;Lounge;Dining;Sitting;Family Room;Reception Room,Lights,CentredGrid,3000,600,600,400,150,150,,0,0,,,100,1000',
    'Living,,Diffusers,CentredGrid,4000,1500,500,1500,200,250,Supply,0,0,18',
    'Living,,Sprinklers,CentredGrid,4800,2000,300,800,100,100,,0,,20',
    'Living,,Detectors,CentredGrid,10500,1000,300,1500,120,50,Multi,7500',
    'Kitchen,Kitchen;Kitchenette;Pantry,Lights,CentredGrid,2400,600,400,400,150,150,,0,0,,,150,1000',
    'Kitchen,,Diffusers,CentredGrid,3500,1200,300,800,200,250,Extract,0,0,15',
    'Kitchen,,Sprinklers,CentredGrid,4800,2000,300,800,100,100,,0,,15',
    'Kitchen,,Detectors,CentredGrid,7500,1000,300,1500,120,50,Heat,5300',
    'Study,Home Office;Study;Den;Snug;Library,Lights,CentredGrid,2400,600,500,400,150,150,,0,4,,,100,1000',
    'Study,,Diffusers,CentredGrid,4000,1500,500,1500,200,250,Supply,0,1',
    'Study,,Sprinklers,CentredGrid,4800,2000,300,800,100,100,,0,,15',
    'Study,,Detectors,CentredGrid,10500,1000,300,1500,120,50,Smoke,7500',
    'Hall,Hallway;Hall;Entrance Hall;Landing;Lobby Flat,Lights,CentredGrid,2000,1200,350,400,150,150,,0,,,,100,1000',
    'Hall,,Sprinklers,CentredGrid,4800,2000,300,800,100,100,,0,,15',
    'Hall,,Detectors,CentredGrid,10500,1000,300,1500,120,50,Smoke,7500',
    'Corridor,Corridor;Passage;Circulation,Lights,UniformGrid,2400,600,500,600,300,150,,0',
    'Corridor,,Sprinklers,UniformGrid,4000,2000,300,500,100,100,,0',
    'Corridor,,Detectors,UniformGrid,10500,1000,500,2000,150,50,Smoke,7500',
    'Office,Office;Workstation;Cabin;Work;Admin,Lights,UniformGrid,2400,600,600,1200,600,150,,0',
    'Office,,Diffusers,UniformGrid,4800,1500,900,1200,600,300,,0,,15',
    'Office,,Sprinklers,UniformGrid,4000,2000,300,500,100,100,,0,,12',
    'Office,,Detectors,UniformGrid,10500,1000,500,2000,150,50,,7500',
    'Meeting,Meeting;Conference;Mtg;Board;Training;Discussion,Lights,UniformGrid,2400,600,600,1200,600,150,,0',
    'Meeting,,Diffusers,UniformGrid,4800,1500,900,1200,600,300,,0,,10',
    'Meeting,,Sprinklers,UniformGrid,4000,2000,300,500,100,100,,0,,12',
    'Meeting,,Detectors,UniformGrid,10500,1000,500,2000,150,50,,7500',
    'Lobby,Lift Lobby;Lobby;Reception;Foyer;Waiting;Entrance;Concierge,Lights,UniformGrid,2400,600,600,1200,300,150,,0',
    'Lobby,,Diffusers,UniformGrid,4800,1500,900,1200,600,300,,0,,20',
    'Lobby,,Sprinklers,UniformGrid,4000,2000,300,500,100,100,,0,,12',
    'Lobby,,Detectors,UniformGrid,10500,1000,500,2000,150,50,,7500',
    'Retail,Retail;Shop;Cafe;Restaurant;Gym;Amenity;Commercial,Lights,UniformGrid,2400,600,600,1200,600,150,,0',
    'Retail,,Diffusers,UniformGrid,4800,1500,900,1200,600,300,,0,,15',
    'Retail,,Sprinklers,UniformGrid,4000,2000,300,500,100,100,,0,,12',
    'Retail,,Detectors,UniformGrid,10500,1000,500,2000,150,50,,7500',
    'Store,Store;Storage;Cupboard;Janitor;Cleaner;Linen;Housekeeping;Wardrobe,Lights,CentredGrid,3200,600,300,600,300,150,,0,,,1,100,1000',
    'Store,,Sprinklers,UniformGrid,4000,2000,300,500,100,100,,0,,12,2',
    'Store,,Detectors,UniformGrid,10500,1000,500,2000,150,50,,7500,,,4',
    'Plant,Lift Motor Room;Plant;Mechanical;Electrical;MEP;Server;Switch;Pump;Generator;LV;HV;Comms;IT;Meter;Substation;Sprinkler Tank,Lights,UniformGrid,3000,600,600,600,600,150,,0',
    'Plant,,Sprinklers,UniformGrid,4000,2000,300,500,100,100,,0,,12',
    'Plant,,Detectors,UniformGrid,10500,1000,500,2000,150,50,,7500'
  ];

  // Verbatim StarterClearances from CrediffCommands.RCP/RcpRulesFile.cs
  const STARTER_CLEARANCES_CSV = [
    'Lights,Diffusers,600,,a light and a diffuser never share a ceiling tile (600 mm centre to centre)',
    'Sprinklers,Lights,300,,a light must not block the sprinkler\'s spray',
    'Sprinklers,Diffusers,500,,air from a grille must not deflect the spray or cool the head',
    'Detectors,Diffusers,1000,,air from a supply grille blows smoke away from the detector (1 m)',
    'Detectors,Lights,500,,heat from a light keeps smoke away from the detector',
    'Detectors,Sprinklers,500,,keeps the detector out of the sprinkler\'s spray',
    'Detectors,Lights,300,Bedroom;Living;Kitchen;Study;Hall;Corridor;Utility,BS 5839-6: at least 300 mm from any light',
    'Lights,Diffusers,500,Bedroom;Living;Kitchen;Study;Hall;Bathroom;Utility,a small ventilation valve needs less room than a 600 mm office grille',
    'Sprinklers,Diffusers,300,Bedroom;Living;Kitchen;Study;Hall;Bathroom;Utility,a small valve does not deflect a residential head\'s spray as a 600 mm grille does',
    'Detectors,Diffusers,500,Utility;Kitchen,extract valve with heat detector needs 500 mm clearance (not 1 m supply grille throw)'
  ];

  const RULES_HEADER = 'RoomType,MatchWords,Category,Pattern,SpacingMm,MinSpacingMm,WallOffsetMm,MaxShiftMm,FittingSizeMm,RequiredVoidMm,Family';
  const RULES_HEADER_FULL = RULES_HEADER + ',CoverageRadiusMm,MaxPerRoom,AreaPerFittingM2,MinRoomAreaM2,TargetLux,LampLumens';
  const CLEARANCE_HEADER = 'CategoryA,CategoryB,MinDistanceMm';
  const CLEARANCE_HEADER_FULL = CLEARANCE_HEADER + ',RoomTypes,Reason';

  function splitCsv(line) {
    const fields = [];
    let current = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"' && i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else if (c === '"') {
          quoted = false;
        } else {
          current += c;
        }
      } else if (c === '"') {
        quoted = true;
      } else if (c === ',') {
        fields.push(current);
        current = '';
      } else {
        current += c;
      }
    }
    fields.push(current);
    return fields;
  }

  function escapeCsv(value) {
    let v = String(value == null ? '' : value);
    if (v.length > 0 && '=+-@\t\r'.includes(v[0])) v = "'" + v;
    return /[,"\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  }

  function numStr(v) {
    if (!v && v !== 0) return '';
    return Number(v.toFixed(3)).toString();
  }

  function parseMm(text, col, line, errors, mustBePositive) {
    const t = (text || '').trim();
    const val = Number(t);
    if (t.length === 0 || !Number.isFinite(val) || val < 0 || (mustBePositive && val <= 0) || val > 1000000) {
      errors.push(`Line ${line}: ${col} "${t}" is not a valid distance in mm.`);
      return 0;
    }
    return val;
  }

  class RoomRule {
    constructor(data) {
      this.roomType = data.roomType || '';
      this.matchWords = data.matchWords || [];
      this.category = data.category || RcpCategory.Lights;
      this.pattern = data.pattern || PlacementPattern.UniformGrid;
      this.spacingMm = data.spacingMm || 0;
      this.minSpacingMm = data.minSpacingMm || 0;
      this.wallOffsetMm = data.wallOffsetMm || 0;
      this.maxShiftMm = data.maxShiftMm || 0;
      this.fittingSizeMm = data.fittingSizeMm || 150;
      this.requiredVoidMm = data.requiredVoidMm || 0;
      this.family = data.family || '';
      this.coverageRadiusMm = data.coverageRadiusMm || 0;
      this.maxPerRoom = data.maxPerRoom || 0;
      this.areaPerFittingM2 = data.areaPerFittingM2 || 0;
      this.minRoomAreaM2 = data.minRoomAreaM2 || 0;
      this.targetLux = data.targetLux || 0;
      this.lampLumens = data.lampLumens || 0;
    }

    get effectiveLumens() {
      return this.lampLumens > 0 ? this.lampLumens : DEFAULT_LAMP_LUMENS;
    }

    get isLifeSafety() {
      return this.category.toLowerCase() === 'sprinklers' || this.category.toLowerCase() === 'detectors';
    }

    lightsForLux(areaM2) {
      if (this.targetLux <= 0 || areaM2 <= 0) return 0;
      return Math.max(1, Math.ceil((this.targetLux * areaM2) / (this.effectiveLumens * UTILISATION_FACTOR * MAINTENANCE_FACTOR) - 1e-9));
    }

    noneIn(roomAreaM2) {
      return (
        this.pattern === PlacementPattern.None ||
        (this.minRoomAreaM2 > 0 && roomAreaM2 > 0 && roomAreaM2 < this.minRoomAreaM2 - 1e-6)
      );
    }

    static isBedroomType(roomType) {
      return (roomType || '').toLowerCase().includes('bed');
    }
  }

  class ClearanceRule {
    constructor(data) {
      this.categoryA = data.categoryA || '';
      this.categoryB = data.categoryB || '';
      this.minDistanceMm = data.minDistanceMm || 0;
      this.roomTypes = data.roomTypes || [];
      this.reason = data.reason || '';
    }

    isFor(a, b) {
      const la = (a || '').toLowerCase();
      const lb = (b || '').toLowerCase();
      const ca = this.categoryA.toLowerCase();
      const cb = this.categoryB.toLowerCase();
      return (ca === la && cb === lb) || (ca === lb && cb === la);
    }
  }

  function isPhrase(word) {
    return /[^a-zA-Z0-9]/.test((word || '').trim());
  }

  function splitWords(text) {
    const matches = (text || '').match(/[a-zA-Z0-9]+/g);
    return matches || [];
  }

  function wordMatches(word, roomName, nameWords) {
    const w = (word || '').trim();
    if (!w) return false;
    if (/[^a-zA-Z0-9]/.test(w)) {
      return (roomName || '').toLowerCase().includes(w.toLowerCase());
    }
    const wl = w.toLowerCase();
    return nameWords.some((n) => n.toLowerCase().startsWith(wl));
  }

  class RoomMatch {
    constructor(roomType, kind, rules, leftOut = []) {
      this.roomType = roomType;
      this.kind = kind;
      this.rules = rules;
      this.leftOut = leftOut;
    }

    forArea(areaM2) {
      if (this.rules.every((r) => !r.noneIn(areaM2))) return this;
      return new RoomMatch(
        this.roomType,
        this.kind,
        this.rules.filter((r) => !r.noneIn(areaM2)),
        this.rules.filter((r) => r.noneIn(areaM2) && r.pattern !== PlacementPattern.None)
      );
    }

    ruleFor(category) {
      const cat = (category || '').toLowerCase();
      return this.rules.find((r) => r.category.toLowerCase() === cat) || null;
    }

    get isBedroom() {
      return this.rules.some((r) => r.pattern === PlacementPattern.AroundBed) || RoomRule.isBedroomType(this.roomType);
    }
  }

  RoomMatch.NoMatch = new RoomMatch('', MatchKind.None, [], []);

  class RuleSet {
    constructor(rules, clearances, sourceName, isStarterSet) {
      this.rules = rules;
      this.clearances = clearances;
      this.sourceName = sourceName;
      this.isStarterSet = isStarterSet;
    }

    get roomTypes() {
      const seen = new Set();
      const out = [];
      for (const r of this.rules) {
        const k = r.roomType.toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          out.push(r.roomType);
        }
      }
      return out;
    }

    rulesOfType(roomType) {
      const t = (roomType || '').toLowerCase();
      return this.rules.filter((r) => r.roomType.toLowerCase() === t);
    }

    matchByName(room) {
      if (room.rcpType === SKIP_ROOM_TYPE) return RoomMatch.NoMatch;

      if (room.rcpType && room.rcpType.trim()) {
        let reqType = room.rcpType.trim();
        // Flat internal hallways labeled Corridor by AI should use residential Hall rules, not common commercial Corridor
        if (reqType.toLowerCase() === 'corridor' && /\b(hallway|entrance\s*hall|hall|landing)\b/i.test(room.name || '')) {
          reqType = 'Hall';
        }
        const byParam = this.rulesOfType(reqType);
        if (byParam.length > 0) {
          return new RoomMatch(byParam[0].roomType, MatchKind.Parameter, byParam);
        }
      }

      const matchText = (room.name || '').trim();
      const nameWords = splitWords(matchText);
      for (const phrases of [true, false]) {
        for (const roomType of this.roomTypes) {
          const rows = this.rulesOfType(roomType);
          const matches = rows
            .flatMap((r) => r.matchWords)
            .filter((w) => isPhrase(w) === phrases)
            .some((w) => wordMatches(w, matchText, nameWords));
          if (matches) return new RoomMatch(roomType, MatchKind.Name, rows);
        }
      }
      return RoomMatch.NoMatch;
    }

    match(room, bedsMm, geometryHelper) {
      const byName = this.matchByName(room);
      let m = byName;
      if (byName.kind === MatchKind.None && !room.skipped && room.polygonMm && room.polygonMm.length >= 3 && geometryHelper) {
        if (bedsMm && bedsMm.some((b) => geometryHelper.pointInPolygon(b.centre, room.polygonMm))) {
          const bedRow =
            this.rules.find((r) => r.pattern === PlacementPattern.AroundBed) ||
            this.rules.find((r) => RoomRule.isBedroomType(r.roomType));
          if (bedRow) {
            m = new RoomMatch(bedRow.roomType, MatchKind.Contents, this.rulesOfType(bedRow.roomType));
          }
        }
        if (m.kind === MatchKind.None && geometryHelper.isCorridorShape(room.polygonMm)) {
          const corr = this.rulesOfType(CORRIDOR_TYPE);
          if (corr.length > 0) {
            m = new RoomMatch(corr[0].roomType, MatchKind.Shape, corr);
          }
        }
      }
      const areaM2 = geometryHelper ? geometryHelper.areaM2(room.polygonMm) : (room.areaM2 || 0);
      return m.forArea(areaM2);
    }

    clearanceRow(a, b, roomType = '') {
      const pair = this.clearances.filter((c) => c.isFor(a, b));
      const rt = (roomType || '').toLowerCase();
      const own = rt ? pair.filter((c) => c.roomTypes.some((t) => t.toLowerCase() === rt)) : [];
      const use = own.length > 0 ? own : pair.filter((c) => c.roomTypes.length === 0);
      if (use.length === 0) return null;
      return use.slice().sort((x, y) => y.minDistanceMm - x.minDistanceMm)[0];
    }

    clearanceBetween(a, b, roomType = '') {
      const row = this.clearanceRow(a, b, roomType);
      return row ? row.minDistanceMm : 0;
    }
  }

  function parseRuleFields(f, line, errors) {
    const before = errors.length;
    if (f.length < 10) {
      errors.push(`Line ${line}: expected 11 to 17 columns, found ${f.length}.`);
      return null;
    }
    const roomType = (f[0] || '').trim();
    const category = RcpCategory.normalize(f[2] || '');
    const patRaw = (f[3] || '').trim().toLowerCase();
    const pattern = Object.values(PlacementPattern).find((p) => p.toLowerCase() === patRaw);

    if (!roomType) errors.push(`Line ${line}: RoomType is empty.`);
    if (!RcpCategory.isKnown(category)) errors.push(`Line ${line}: Category "${f[2]}" is invalid.`);
    if (!pattern) errors.push(`Line ${line}: Pattern "${f[3]}" is invalid.`);

    const spacingMm = parseMm(f[4], 'SpacingMm', line, errors, true);
    const minSpacingMm = parseMm(f[5], 'MinSpacingMm', line, errors, false);
    const wallOffsetMm = parseMm(f[6], 'WallOffsetMm', line, errors, false);
    const maxShiftMm = parseMm(f[7], 'MaxShiftMm', line, errors, false);
    const fittingSizeMm = parseMm(f[8], 'FittingSizeMm', line, errors, true);
    const requiredVoidMm = parseMm(f[9], 'RequiredVoidMm', line, errors, false);
    const coverageRadiusMm = f.length > 11 && f[11].trim() ? parseMm(f[11], 'CoverageRadiusMm', line, errors, false) : 0;

    let maxPerRoom = 0;
    if (f.length > 12 && f[12].trim()) {
      maxPerRoom = Number.parseInt(f[12].trim(), 10);
      if (!Number.isInteger(maxPerRoom) || maxPerRoom < 0) {
        errors.push(`Line ${line}: MaxPerRoom "${f[12]}" must be 0 or a positive integer.`);
        maxPerRoom = 0;
      }
    }

    const areaPerFittingM2 = f.length > 13 && f[13].trim() ? parseMm(f[13], 'AreaPerFittingM2', line, errors, false) : 0;
    const minRoomAreaM2 = f.length > 14 && f[14].trim() ? parseMm(f[14], 'MinRoomAreaM2', line, errors, false) : 0;
    const targetLux = f.length > 15 && f[15].trim() ? parseMm(f[15], 'TargetLux', line, errors, false) : 0;
    const lampLumens = f.length > 16 && f[16].trim() ? parseMm(f[16], 'LampLumens', line, errors, false) : 0;

    if (coverageRadiusMm > 0 && coverageRadiusMm < wallOffsetMm) {
      errors.push(`Line ${line}: CoverageRadiusMm (${coverageRadiusMm}) is smaller than WallOffsetMm (${wallOffsetMm}).`);
    }
    if (spacingMm > 0 && minSpacingMm >= spacingMm) {
      errors.push(`Line ${line}: MinSpacingMm (${minSpacingMm}) must be smaller than SpacingMm (${spacingMm}).`);
    }

    if (errors.length > before) return null;

    return new RoomRule({
      roomType,
      matchWords: (f[1] || '').split(';').map((w) => w.trim()).filter(Boolean),
      category,
      pattern,
      spacingMm,
      minSpacingMm,
      wallOffsetMm,
      maxShiftMm,
      fittingSizeMm,
      requiredVoidMm,
      family: f.length > 10 ? (f[10] || '').trim() : '',
      coverageRadiusMm,
      maxPerRoom,
      areaPerFittingM2,
      minRoomAreaM2,
      targetLux,
      lampLumens
    });
  }

  function parseClearanceFields(f, line, errors) {
    const before = errors.length;
    if (f.length < 3) {
      errors.push(`Line ${line}: clearance row needs CategoryA, CategoryB and MinDistanceMm.`);
      return null;
    }
    const a = RcpCategory.normalize(f[0]);
    const b = RcpCategory.normalize(f[1]);
    if (!RcpCategory.isKnown(a) || !RcpCategory.isKnown(b)) {
      errors.push(`Line ${line}: invalid clearance categories.`);
    }
    const minDistanceMm = parseMm(f[2], 'MinDistanceMm', line, errors, false);
    if (errors.length > before) return null;
    return new ClearanceRule({
      categoryA: a,
      categoryB: b,
      minDistanceMm,
      roomTypes: f.length > 3 ? f[3].split(';').map((t) => t.trim()).filter(Boolean) : [],
      reason: f.length > 4 ? f[4].trim() : ''
    });
  }

  function starterSet() {
    const errors = [];
    const rules = STARTER_ROWS_CSV.map((row, idx) => parseRuleFields(splitCsv(row), idx + 1, errors)).filter(Boolean);
    const clearances = STARTER_CLEARANCES_CSV.map((row, idx) => parseClearanceFields(splitCsv(row), idx + 1, errors)).filter(Boolean);
    return new RuleSet(rules, clearances, STARTER_SET_NAME, true);
  }

  function isSkippable(line) {
    const t = line.trim().replace(/^"|"$/g, '');
    return t.length === 0 || t.startsWith('#') || t.replace(/,/g, '').trim().length === 0;
  }

  function parseRulesCsv(csvText, fileName = 'custom-rules.csv') {
    const lines = csvText.replace(/^\uFEFF/, '').split(/\r?\n/);
    const errors = [];
    const rules = [];
    const clearances = [];

    const rulesAt = lines.findIndex((l) => l.trim().toLowerCase().startsWith(RULES_HEADER.toLowerCase()));
    if (rulesAt < 0) {
      throw new Error(`Header "${RULES_HEADER}" was not found in the CSV file.`);
    }

    let i = rulesAt + 1;
    for (; i < lines.length; i++) {
      if (lines[i].trim().toLowerCase().startsWith(CLEARANCE_HEADER.toLowerCase())) break;
      if (isSkippable(lines[i])) continue;
      const r = parseRuleFields(splitCsv(lines[i]), i + 1, errors);
      if (r) rules.push(r);
    }

    for (i++; i < lines.length; i++) {
      if (isSkippable(lines[i])) continue;
      const c = parseClearanceFields(splitCsv(lines[i]), i + 1, errors);
      if (c) clearances.push(c);
    }

    if (rules.length === 0 && errors.length === 0) {
      errors.push('The file has no rule rows under the header.');
    }
    if (errors.length > 0) {
      throw new Error('Rules file errors:\n' + errors.slice(0, 15).join('\n'));
    }
    return new RuleSet(rules, clearances, fileName, false);
  }

  function exportRulesCsv(ruleSet) {
    const out = [
      '#NOTE: Crediff RCP rules (compatible with CrediffCommands.RCP). Distances in millimetres.',
      '',
      RULES_HEADER_FULL
    ];
    for (const r of ruleSet.rules) {
      out.push([
        escapeCsv(r.roomType),
        escapeCsv((r.matchWords || []).join(';')),
        escapeCsv(r.category),
        r.pattern,
        numStr(r.spacingMm),
        numStr(r.minSpacingMm),
        numStr(r.wallOffsetMm),
        numStr(r.maxShiftMm),
        numStr(r.fittingSizeMm),
        numStr(r.requiredVoidMm),
        escapeCsv(r.family),
        numStr(r.coverageRadiusMm),
        r.maxPerRoom > 0 ? String(r.maxPerRoom) : '',
        r.areaPerFittingM2 > 0 ? numStr(r.areaPerFittingM2) : '',
        r.minRoomAreaM2 > 0 ? numStr(r.minRoomAreaM2) : '',
        r.targetLux > 0 ? numStr(r.targetLux) : '',
        r.lampLumens > 0 ? numStr(r.lampLumens) : ''
      ].join(','));
    }
    out.push('');
    out.push(CLEARANCE_HEADER_FULL);
    for (const c of ruleSet.clearances) {
      out.push([
        escapeCsv(c.categoryA),
        escapeCsv(c.categoryB),
        numStr(c.minDistanceMm),
        escapeCsv((c.roomTypes || []).join(';')),
        escapeCsv(c.reason)
      ].join(','));
    }
    return '\uFEFF' + out.join('\r\n');
  }

  const ApartmentSpecs = {
    MODES: {
      standard: 'Standard UK RCP',
      btr: 'BTR — Blocks A, B & C',
      lar: 'LAR — Block D'
    },

    lightingType(specMode, roomType, fittingSizeMm) {
      if ((fittingSizeMm || 150) >= 450) return 'Panel';
      const rt = (roomType || '').toLowerCase();
      if (specMode === 'btr') {
        if (rt === 'store') return 'Pendant';
        return 'Downlight';
      }
      if (specMode === 'lar') {
        if (['living', 'kitchen', 'store', 'bedroom'].includes(rt)) return 'Pendant';
        return 'Downlight';
      }
      return 'Downlight';
    },

    roomNotes(specMode, roomType, roomName, isMainBedroom) {
      const rt = (roomType || '').toLowerCase();
      const nm = (roomName || '').toLowerCase();
      const notes = [];

      // Apartment M&E equipment notes
      if (rt === 'utility') {
        notes.push('MVHR Unit (1 No.)', 'Water Heater (1 No.)');
      } else if (rt === 'external') {
        notes.push('Private outdoor space — no ceiling RCP');
      }

      if (specMode === 'btr') {
        if (rt === 'living') {
          notes.push('Recessed downlights', 'Media Plate Type 1 (TV/FM/DAB/SAT + 2 Data)');
          if (nm.includes('kdl') || nm.includes('k/d/l') || nm.includes('kitchen')) {
            notes.push('LED tape under kitchen wall units');
          }
        } else if (rt === 'kitchen') {
          notes.push('Recessed downlights', 'LED tape under wall units');
        } else if (rt === 'bedroom') {
          notes.push(
            'Recessed downlights',
            '1 USB socket at bedside',
            isMainBedroom ? 'Media Plate Type 2 (TV + Data)' : 'Media Plate Type 3 (TV only)'
          );
        } else if (rt === 'store') {
          notes.push('Pendant lighting');
        }
      } else if (specMode === 'lar') {
        if (rt === 'living') {
          notes.push('Pendant lighting', 'Media Plate Type 1 (TV/FM/DAB/SAT + 2 Data)');
          if (nm.includes('kdl') || nm.includes('k/d/l') || nm.includes('kitchen')) {
            notes.push('Undercabinet spotlights to kitchen wall units');
          }
        } else if (rt === 'kitchen') {
          notes.push('Pendant lighting', 'Undercabinet spotlights to wall units');
        } else if (rt === 'bedroom') {
          notes.push('Pendant lighting', 'Std bedside sockets (no USB)', 'No TV/data outlets');
        } else if (rt === 'store') {
          notes.push('Pendant lighting');
        }
      }

      return notes;
    }
  };

  CrediffRcp.Rules = {
    RcpCategory,
    PlacementPattern,
    MatchKind,
    RoomRule,
    ClearanceRule,
    RoomMatch,
    RuleSet,
    ApartmentSpecs,
    SKIP_ROOM_TYPE,
    CORRIDOR_TYPE,
    DEFAULT_LAMP_LUMENS,
    starterSet,
    parseRulesCsv,
    exportRulesCsv
  };
})(window);
