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

  assert.equal(lights.length, 8);
  assert.equal(rows.size, 2);
  assert.equal(columns.size, 4);
  assert.ok(lights.every((fixture) => fixture.point.x >= 600 && fixture.point.x <= 5400));
  assert.ok(lights.every((fixture) => fixture.point.y >= 600 && fixture.point.y <= 3900));
  assert.deepEqual(result.issues, []);
});

test('keeps all fixture categories clear of a detected interior wall', () => {
  const room = rectangleRoom('living-wall', 'Living', 6000, 4500);
  const isOnWall = (point) => Math.abs(point.x - 3000) < 250;
  const result = Planner.generateLayout([room], [], rules, { isOnWall });

  assert.ok(result.fixtures.length > 0);
  assert.ok(result.fixtures.every((fixture) => !isOnWall(fixture.point)));
  assert.ok(!result.issues.some((issue) => issue.kind === 'Wall'));
});

test('keeps bedroom lights in a regular grid and coordinates services on grid axes around varied beds', () => {
  const room = rectangleRoom('bedroom', 'Bedroom', 4200, 3600);
  const beds = [
    { centre: { x: 2100, y: 1800 }, lengthMm: 2000, widthMm: 1500, angleRad: 0 },
    { centre: { x: 1050, y: 1200 }, lengthMm: 2000, widthMm: 1500, angleRad: 0 },
    { centre: { x: 2100, y: 1800 }, lengthMm: 2000, widthMm: 1500, angleRad: Math.PI / 2 }
  ];

  for (const bed of beds) {
    const result = Planner.generateLayout([room], [bed], rules);
    const lights = result.fixtures.filter((fixture) => fixture.category === 'Lights');
    const lightRows = [...new Set(lights.map((fixture) => fixture.point.y))];
    const lightColumns = [...new Set(lights.map((fixture) => fixture.point.x))];

    assert.equal(lights.length, 4);
    assert.equal(lightRows.length, 2);
    assert.equal(lightColumns.length, 2);
    assert.ok(result.fixtures.every((fixture) =>
      lightRows.some((row) => Math.abs(fixture.point.y - row) <= 500) ||
      lightColumns.some((column) => Math.abs(fixture.point.x - column) <= 500)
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
