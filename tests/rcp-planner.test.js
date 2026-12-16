const test = require('node:test');
const assert = require('node:assert/strict');

global.window = global;
require('../js/rcp-rules.js');
require('../js/rcp-planner.js');

const { starterSet } = global.CrediffRcp.Rules;
const { Planner } = global.CrediffRcp;
const rules = starterSet();

function rectangleRoom(id, type, width, depth) {
  return {
    id,
    name: type,
    rcpType: type,
    polygonMm: [
      { x: 0, y: 0 },
      { x: width, y: 0 },
      { x: width, y: depth },
      { x: 0, y: depth }
    ]
  };
}

test('does not draw fittings when a rectangular room cannot meet required distances', () => {
  const room = rectangleRoom('too-small', 'Office', 200, 200);
  const result = Planner.generateLayout([room], [], rules);

  assert.equal(result.fixtures.length, 0);
  assert.ok(result.issues.some((issue) => issue.kind === 'Unplaced' && issue.category === 'Lights'));
  assert.ok(result.issues.some((issue) => issue.kind === 'Unplaced' && issue.category === 'Diffusers'));
  assert.ok(result.issues.some((issue) => issue.kind === 'Unplaced' && issue.category === 'Sprinklers'));
  assert.ok(result.issues.some((issue) => issue.kind === 'Unplaced' && issue.category === 'Detectors'));
  assert.ok(!result.issues.some((issue) => ['Wall', 'Clash', 'Spacing'].includes(issue.kind)));
});

test('reports a required bedroom diffuser when bed clearance leaves no legal position', () => {
  const room = rectangleRoom('small-bedroom', 'Bedroom', 3000, 2600);
  const bed = { centre: { x: 1500, y: 1300 }, lengthMm: 2000, widthMm: 1500, angleRad: 0 };
  const result = Planner.generateLayout([room], [bed], rules);
  const issue = result.issues.find((item) => item.kind === 'Unplaced' && item.category === 'Diffusers');

  assert.equal(result.fixtures.filter((fixture) => fixture.category === 'Diffusers').length, 0);
  assert.equal(issue.missingCount, 1);
  assert.match(issue.message, /Check the detected room outline and bed/);
});

test('keeps rectangular living-room lights on a regular wall-clear grid', () => {
  const room = rectangleRoom('living', 'Living', 6000, 4500);
  const result = Planner.generateLayout([room], [], rules);
  const lights = result.fixtures.filter((fixture) => fixture.category === 'Lights');
  const rows = new Set(lights.map((fixture) => fixture.point.y));
  const columns = new Set(lights.map((fixture) => fixture.point.x));

  // 27 m2 at 100 lux needs ~7: a 3 x 2 grid of ~2 m square bays beats 8 lights crammed 1.5 m apart
  assert.equal(lights.length, 6);
  assert.equal(rows.size, 2);
  assert.equal(columns.size, 3);
  assert.ok(lights.every((fixture) => fixture.point.x >= 600 && fixture.point.x <= 5400));
  assert.ok(lights.every((fixture) => fixture.point.y >= 600 && fixture.point.y <= 3900));
  assert.deepEqual(result.issues, []);
});

test('keeps all fixture categories clear of a detected interior wall', () => {
  const room = rectangleRoom('living-wall', 'Living', 6000, 4500);
  const isOnWall = (point) => Math.abs(point.x - 3000) < 250;
  const result = Planner.generateLayout([room], [], rules, { isOnWall, snapGridMm: 100 });

  assert.ok(result.fixtures.length > 0);
  assert.ok(result.fixtures.every((fixture) => !isOnWall(fixture.point)));
  assert.ok(result.fixtures.every((fixture) => fixture.point.x % 100 === 0 && fixture.point.y % 100 === 0));
  assert.ok(!result.issues.some((issue) => issue.kind === 'Wall'));
});

test('keeps fixtures on the 100 mm module across starter room types', () => {
  for (const type of rules.roomTypes) {
    const room = rectangleRoom(`grid-${type}`, type, 6000, 6000);
    const result = Planner.generateLayout([room], [], rules, { snapGridMm: 100 });

    assert.ok(
      result.fixtures.every((fixture) => fixture.point.x % 100 === 0 && fixture.point.y % 100 === 0),
      `${type} fixtures should align to the 100 mm module`
    );
    assert.ok(!result.issues.some((issue) => issue.kind === 'Wall'));
  }
});

test('keeps compact-room redistributed services on the 100 mm module', () => {
  const room = rectangleRoom('compact-office', 'Office', 2400, 2200);
  const result = Planner.generateLayout([room], [], rules, { snapGridMm: 100 });
  const services = result.fixtures.filter((fixture) => fixture.category !== 'Lights');

  assert.ok(services.length > 0);
  assert.ok(services.every((fixture) => fixture.point.x % 100 === 0 && fixture.point.y % 100 === 0));
  assert.ok(!result.issues.some((issue) => ['Wall', 'Clash', 'Spacing'].includes(issue.kind)));
});

test('keeps bedroom lights in a regular grid and coordinates services on grid axes around varied beds', () => {
  const room = rectangleRoom('bedroom', 'Bedroom', 4200, 3600);
  const beds = [
    { centre: { x: 2100, y: 1800 }, lengthMm: 2000, widthMm: 1500, angleRad: 0 },
    { centre: { x: 1050, y: 1200 }, lengthMm: 2000, widthMm: 1500, angleRad: 0 },
    { centre: { x: 2100, y: 1800 }, lengthMm: 2000, widthMm: 1500, angleRad: Math.PI / 2 }
  ];

  for (const bed of beds) {
    const result = Planner.generateLayout([room], [bed], rules, { snapGridMm: 100 });
    const lights = result.fixtures.filter((fixture) => fixture.category === 'Lights');
    const lightRows = [...new Set(lights.map((fixture) => fixture.point.y))];
    const lightColumns = [...new Set(lights.map((fixture) => fixture.point.x))];

    assert.equal(lights.length, 4);
    assert.equal(lightRows.length, 2);
    assert.equal(lightColumns.length, 2);
    assert.ok(result.fixtures.every((fixture) => fixture.point.x % 100 === 0 && fixture.point.y % 100 === 0));
    // Grid axes = light rows/columns and the bay centre lines between them
    const sortedRows = lightRows.slice().sort((a, b) => a - b);
    const sortedCols = lightColumns.slice().sort((a, b) => a - b);
    const rowAxes = [...sortedRows, (sortedRows[0] + sortedRows[1]) / 2];
    const colAxes = [...sortedCols, (sortedCols[0] + sortedCols[1]) / 2];
    assert.ok(result.fixtures.every((fixture) =>
      rowAxes.some((row) => Math.abs(fixture.point.y - row) <= 500) ||
      colAxes.some((column) => Math.abs(fixture.point.x - column) <= 500)
    ));
    assert.ok(result.fixtures.every((fixture) =>
      !Planner.pointOverBed(bed, fixture.point, fixture.category, 250)
    ));
    assert.ok(!result.issues.some((issue) => ['Wall', 'Clash', 'Spacing', 'Bed'].includes(issue.kind)));
  }
});

test('keeps a rotated bed clear without reporting wall or bed conflicts', () => {
  const room = rectangleRoom('rotated-bedroom', 'Bedroom', 4200, 3600);
  const bed = { centre: { x: 2100, y: 1800 }, lengthMm: 2000, widthMm: 1500, angleRad: Math.PI / 4 };
  const result = Planner.generateLayout([room], [bed], rules);

  assert.ok(result.fixtures.every((fixture) =>
    !Planner.pointOverBed(bed, fixture.point, fixture.category, 250)
  ));
  assert.ok(!result.issues.some((issue) => ['Wall', 'Clash', 'Spacing', 'Bed'].includes(issue.kind)));
});

// Traced from a real apartment plan where fittings used to bunch up and overlap (34 mm per traced unit)
function apartmentPlan() {
  const K = 34;
  const R = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const rooms = [
    ['Bedroom 1', 'Bedroom', R(137, 187, 277, 337)],
    ['Bedroom 2', 'Bedroom', R(277, 187, 418, 337)],
    ['Store 1', 'Store', R(137, 337, 185, 405)],
    ['Hall', 'Hall', [[185, 337], [385, 337], [385, 475], [318, 475], [318, 383], [185, 383]]],
    ['Store 2', 'Store', R(185, 383, 230, 405)],
    ['Store 3', 'Store', R(385, 337, 418, 383)],
    ['Store 4', 'Store', R(385, 383, 418, 475)],
    ['Riser', 'Riser', R(137, 405, 230, 475)],
    ['Bathroom', 'Bathroom', R(232, 383, 318, 475)],
    ['Open Plan K/D/L', 'Living', [[147, 500], [293, 500], [293, 562], [432, 562], [432, 625], [147, 625]]],
    ['Balcony', 'External', R(293, 500, 393, 562)],
    ['Riser 2', 'Riser', R(393, 500, 432, 562)]
  ].map(([name, type, poly], i) => ({ id: 'r' + i, name, rcpType: type, polygonMm: poly.map(([x, y]) => ({ x: x * K, y: y * K })) }));
  const beds = [
    { centre: { x: 190 * K, y: 257 * K }, lengthMm: 60 * K, widthMm: 54 * K, angleRad: Math.PI / 2 },
    { centre: { x: 365 * K, y: 257 * K }, lengthMm: 60 * K, widthMm: 54 * K, angleRad: Math.PI / 2 }
  ];
  return { rooms, beds };
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

test('keeps every pair of fittings well apart across a whole apartment', () => {
  const { rooms, beds } = apartmentPlan();
  const result = Planner.generateLayout(rooms, beds, rules, { snapGridMm: 100 });
  const fx = result.fixtures;

  assert.ok(fx.length > 40);
  for (let i = 0; i < fx.length; i++) {
    for (let j = i + 1; j < fx.length; j++) {
      const d = dist(fx[i].point, fx[j].point);
      assert.ok(d >= 600, `${fx[i].roomName} ${fx[i].category} and ${fx[j].roomName} ${fx[j].category} are only ${Math.round(d)} mm apart`);
    }
  }
  assert.ok(!result.issues.some((issue) => ['Wall', 'Clash', 'Spacing', 'Bed', 'Overlap', 'Unplaced'].includes(issue.kind)));
});

test('never puts a bedroom light in line with the pillows', () => {
  const { rooms, beds } = apartmentPlan();
  const result = Planner.generateLayout(rooms, beds, rules, { snapGridMm: 100 });

  for (const [roomIdx, bed] of [[0, beds[0]], [1, beds[1]]]) {
    const lights = result.fixtures.filter((f) => f.roomId === rooms[roomIdx].id && f.category === 'Lights');
    assert.equal(lights.length, 4);
    // Bed runs along y with its head towards the top wall: no light between the head wall and the bed's middle
    // while also within the bed's width
    const headY = bed.centre.y - bed.lengthMm / 2;
    assert.ok(lights.every((f) => !(Math.abs(f.point.x - bed.centre.x) <= bed.widthMm / 2 && f.point.y <= headY + bed.lengthMm * 0.15)));
    // Still a clean 2 x 2 rectangle, symmetric about the bed
    const cols = [...new Set(lights.map((f) => f.point.x))].sort((a, b) => a - b);
    const rows = [...new Set(lights.map((f) => f.point.y))];
    assert.equal(cols.length, 2);
    assert.equal(rows.length, 2);
    assert.ok(Math.abs((cols[0] + cols[1]) / 2 - bed.centre.x) <= 400);
  }
});

test('sets out a narrow utility in one evenly spaced line', () => {
  const room = rectangleRoom('utility', 'Utility', 4900, 1500);
  const result = Planner.generateLayout([room], [], rules, { snapGridMm: 100 });
  const fx = result.fixtures;
  const ys = new Set(fx.map((f) => f.point.y));

  assert.equal(fx.length, 5);
  assert.equal(ys.size, 1);
  const xs = fx.map((f) => f.point.x).sort((a, b) => a - b);
  for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] >= 900);
  assert.deepEqual(result.issues, []);
});

test('lines up living-room services on the light grid and keeps light rows straight', () => {
  const room = rectangleRoom('living', 'Living', 6000, 4500);
  const result = Planner.generateLayout([room], [], rules, { snapGridMm: 100 });
  const lights = result.fixtures.filter((f) => f.category === 'Lights');
  const services = result.fixtures.filter((f) => f.category !== 'Lights');
  const rows = [...new Set(lights.map((f) => f.point.y))].sort((a, b) => a - b);
  const cols = [...new Set(lights.map((f) => f.point.x))].sort((a, b) => a - b);
  const axes = (lines) => lines.concat(lines.slice(1).map((v, i) => (v + lines[i]) / 2));

  assert.ok(services.length >= 4);
  for (const s of services) {
    const onRow = axes(rows).some((r) => Math.abs(s.point.y - r) <= 100);
    const onCol = axes(cols).some((c) => Math.abs(s.point.x - c) <= 100);
    assert.ok(onRow && onCol, `${s.category} at ${s.point.x},${s.point.y} is off the grid`);
  }
});

test('warns when fittings of two overlapping room outlines land on top of each other', () => {
  const a = { id: 'a', name: 'Store A', rcpType: 'Store', polygonMm: [{ x: 0, y: 0 }, { x: 1500, y: 0 }, { x: 1500, y: 1500 }, { x: 0, y: 1500 }] };
  const b = { id: 'b', name: 'Store B', rcpType: 'Store', polygonMm: [{ x: 0, y: 0 }, { x: 1500, y: 0 }, { x: 1500, y: 1500 }, { x: 0, y: 1500 }] };
  const fixtures = [
    { id: 'f1', roomId: 'a', category: 'Lights', point: { x: 750, y: 750 }, fittingSizeMm: 150 },
    { id: 'f2', roomId: 'b', category: 'Lights', point: { x: 800, y: 750 }, fittingSizeMm: 150 }
  ];
  const issues = Planner.checkLayout([a, b], [], fixtures, rules);
  assert.ok(issues.some((issue) => issue.kind === 'Overlap'));
});

test('does not over-light an L-shaped open plan that wraps around a balcony', () => {
  const { rooms, beds } = apartmentPlan();
  const result = Planner.generateLayout(rooms, beds, rules, { snapGridMm: 100 });
  const openPlan = rooms.find((r) => r.name === 'Open Plan K/D/L');
  const lights = result.fixtures.filter((f) => f.roomId === openPlan.id && f.category === 'Lights');
  const lightRule = rules.rulesOfType('Living').find((r) => r.category === 'Lights');
  const luxTarget = lightRule.lightsForLux(Planner.Geo.areaM2(openPlan.polygonMm));
  const cols = [...new Set(lights.map((f) => f.point.x))].sort((a, b) => a - b);
  const rows = [...new Set(lights.map((f) => f.point.y))];

  assert.ok(lights.length <= luxTarget, `${lights.length} lights for a target of ${luxTarget}`);
  assert.ok(lights.length >= Math.ceil(luxTarget * 0.85));
  assert.equal(rows.length, 2);
  for (let i = 1; i < cols.length; i++) assert.ok(cols[i] - cols[i - 1] >= 1800, 'columns crammed together');
});

test('keeps light gaps equal and puts every service on a light grid point', () => {
  const { rooms, beds } = apartmentPlan();
  const result = Planner.generateLayout(rooms, beds, rules, { snapGridMm: 100 });

  for (const room of rooms) {
    const fx = result.fixtures.filter((f) => f.roomId === room.id);
    const lights = fx.filter((f) => f.category === 'Lights');
    if (lights.length < 2) continue;
    const xs = [...new Set(lights.map((f) => f.point.x))].sort((a, b) => a - b);
    const ys = [...new Set(lights.map((f) => f.point.y))].sort((a, b) => a - b);
    for (const line of [xs, ys]) {
      const gaps = line.slice(1).map((v, i) => v - line[i]);
      if (gaps.length > 1) assert.equal(new Set(gaps).size, 1, `${room.name} light gaps ${gaps.join('/')}`);
    }
    const axes = (line) => line.concat(line.slice(1).map((v, i) => (v + line[i]) / 2));
    for (const s of fx.filter((f) => f.category !== 'Lights')) {
      assert.ok(
        axes(xs).some((a) => Math.abs(a - s.point.x) <= 50) && axes(ys).some((a) => Math.abs(a - s.point.y) <= 50),
        `${room.name} ${s.category} at ${s.point.x},${s.point.y} is off the light grid`
      );
    }
  }
});

test('uses the head side given for the bed to keep lights off the pillows', () => {
  // Bed in the middle of the room, equal space at both ends: only headSide says where the head is
  const room = rectangleRoom('bed-head', 'Bedroom', 4000, 5200);
  for (const headSide of ['top', 'bottom']) {
    const bed = { centre: { x: 2000, y: 2600 }, lengthMm: 2000, widthMm: 1600, angleRad: Math.PI / 2, headSide };
    const result = Planner.generateLayout([room], [bed], rules, { snapGridMm: 100 });
    const lights = result.fixtures.filter((f) => f.category === 'Lights');
    const headY = headSide === 'top' ? 1600 : 3600;
    const towardsHead = headSide === 'top' ? -1 : 1;
    assert.ok(lights.length >= 2);
    // No light in line with the pillows: within the bed width and beyond the head third of the bed
    assert.ok(lights.every((f) =>
      !(Math.abs(f.point.x - 2000) <= 800 && towardsHead * (f.point.y - headY) >= -650)
    ), `${headSide}: ${lights.map((f) => f.point.x + ',' + f.point.y).join(' ')}`);
  }
});

test('reads room areas written on a drawing in m2 and sq ft', () => {
  assert.deepEqual(Planner.parseAreaLabelsM2('Bedroom 1 24.2 m² Hall 17,5m2 Store 3.8 sq m'), [24.2, 17.5, 3.8]);
  const ft = Planner.parseAreaLabelsM2('Living 260 sq ft');
  assert.equal(ft.length, 1);
  assert.ok(Math.abs(ft[0] - 24.15) < 0.01);
  assert.deepEqual(Planner.parseAreaLabelsM2('Bedroom 1  3600  1:100'), []);
});

test('finds the real scale from the areas written in the rooms and ignores a wrong label', () => {
  // True scale 34 mm/px; room outline areas in px2
  const px = (m2) => (m2 * 1e6) / (34 * 34);
  const est = Planner.scaleFromAreaLabels([
    { areaPx: px(24.2), labelsM2: [24.2] },
    { areaPx: px(17.5), labelsM2: [17.5] },
    { areaPx: px(30.9), labelsM2: [30.9] },
    { areaPx: px(5.0), labelsM2: [9.0] } // typo on the drawing
  ]);
  assert.ok(Math.abs(est.mmPerPx - 34) < 0.01);
  assert.equal(est.rooms, 3);

  // Two labels that contradict each other: no scale
  assert.equal(Planner.scaleFromAreaLabels([{ areaPx: px(10), labelsM2: [10] }, { areaPx: px(10), labelsM2: [20] }]), null);
  // No labels at all: no scale
  assert.equal(Planner.scaleFromAreaLabels([{ areaPx: px(10), labelsM2: [] }]), null);
});

test('with the real scale the apartment gets real areas and the matching fitting counts', () => {
  // Same plan traced in screen px (34 mm/px), placed once with a guessed scale and once with the label scale
  const { rooms, beds } = apartmentPlan();
  const truePx = 34;
  const asPx = rooms.map((r) => r.polygonMm.map((p) => ({ x: p.x / truePx, y: p.y / truePx })));
  const labels = { 'Bedroom 1': 24.2, 'Hall': 17.5, 'Open Plan K/D/L': 30.9 };
  const est = Planner.scaleFromAreaLabels(rooms.map((r, i) => ({
    areaPx: Math.abs(Planner.Geo.polygonAreaSigned(asPx[i])),
    labelsM2: labels[r.name] ? [labels[r.name]] : []
  })));
  const atScale = (s) => rooms.map((r, i) => ({ ...r, polygonMm: asPx[i].map((p) => ({ x: p.x * s, y: p.y * s })) }));
  const bedsAt = (s) => beds.map((b) => ({ ...b, centre: { x: b.centre.x / truePx * s, y: b.centre.y / truePx * s }, lengthMm: b.lengthMm / truePx * s, widthMm: b.widthMm / truePx * s }));
  const count = (s) => Planner.generateLayout(atScale(s), bedsAt(s), rules, { snapGridMm: 100 }).fixtures.length;

  const openPlan = atScale(est.mmPerPx).find((r) => r.name === 'Open Plan K/D/L');
  assert.ok(Math.abs(Planner.Geo.areaM2(openPlan.polygonMm) - 30.9) < 1.2);
  assert.equal(count(est.mmPerPx), count(truePx));
  assert.notEqual(count(25), count(truePx), 'a guessed scale gives different counts');
});

test('lights a small living room as a 2 x 2 rectangle, not one row along the walls (as the Revit add-in)', () => {
  const room = rectangleRoom('small-living', 'Living', 3600, 3300);
  const result = Planner.generateLayout([room], [], rules);
  const lights = result.fixtures.filter((f) => f.category === 'Lights');
  assert.equal(lights.length, 4);
  const xs = [...new Set(lights.map((f) => Math.round(f.point.x)))];
  const ys = [...new Set(lights.map((f) => Math.round(f.point.y)))];
  assert.equal(xs.length, 2);
  assert.equal(ys.length, 2);
  for (const cat of ['Diffusers', 'Sprinklers', 'Detectors']) {
    assert.equal(result.fixtures.filter((f) => f.category === cat).length, 1, cat);
  }
});

test('completes a long living room to a 3 x 2 rectangle rather than 5 lights in one row', () => {
  const room = rectangleRoom('long-living', 'Living', 6000, 3200);
  const lights = Planner.generateLayout([room], [], rules).fixtures.filter((f) => f.category === 'Lights');
  assert.equal(lights.length, 6);
  assert.equal(new Set(lights.map((f) => Math.round(f.point.y))).size, 2);
});
