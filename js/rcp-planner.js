(function (global) {
  'use strict';

  const CrediffRcp = (global.CrediffRcp = global.CrediffRcp || {});
  const { RcpCategory, PlacementPattern, MatchKind } = CrediffRcp.Rules;

  const EPS = 1e-6;
  const WALL_EPS = 2;
  const COVERAGE_SHARE = 0.72;
  const BED_SIDE_MARGIN_MM = 550;
  const BED_SIDE_CLEAR_MM = 250;
  const BED_FOOT_ROW_MM = 550;
  const BED_MIDDLE_SHARE = 0.33;
  // No two different fittings closer than this (their symbols would overlap on the drawing)
  const MIN_ANY_GAP_MM = 450;
  // Spacing the placer aims for between different fittings when the room allows it
  const GOOD_GAP_MM = 700;
  // Set per room by generateLayout: true when a point sits on (or too close to) a wall line drawn on the plan
  let currentWallTest = null;
  // Set per room by generateLayout: fittings already placed in other rooms near this one ({ category, point })
  let currentNeighbours = [];
  // Set per room by generateLayout: minimum gap between different fittings (0 while retrying in a cramped room)
  let currentGapMm = 0;
  // Set by generateLayout: ceiling module (e.g. 100 mm) that light grids and service points are kept on
  let currentSnapMm = 0;
  const WET_ROOM_TYPES = ['Bathroom', 'Bathroom Pod'];

  const Geo = {
    dist(a, b) {
      return Math.hypot(a.x - b.x, a.y - b.y);
    },

    roundPt(p) {
      return { x: Math.round(p.x), y: Math.round(p.y) };
    },

    polygonAreaSigned(pts) {
      if (!pts || pts.length < 3) return 0;
      let sum = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        sum += a.x * b.y - b.x * a.y;
      }
      return sum / 2;
    },

    areaM2(pts) {
      return Math.abs(this.polygonAreaSigned(pts)) / 1e6;
    },

    centroid(pts) {
      if (!pts || pts.length === 0) return { x: 0, y: 0 };
      const signed = this.polygonAreaSigned(pts);
      if (Math.abs(signed) < 1e-3) {
        const sx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
        const sy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
        return { x: sx, y: sy };
      }
      let cx = 0;
      let cy = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const cross = a.x * b.y - b.x * a.y;
        cx += (a.x + b.x) * cross;
        cy += (a.y + b.y) * cross;
      }
      return { x: cx / (6 * signed), y: cy / (6 * signed) };
    },

    bounds(pts) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      return { minX, minY, maxX, maxY };
    },

    axisAngle(pts) {
      if (!pts || pts.length < 2) return 0;
      let bestLen = -1;
      let bestAng = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len > bestLen) {
          bestLen = len;
          bestAng = Math.atan2(b.y - a.y, b.x - a.x);
        }
      }
      while (bestAng <= -Math.PI / 2) bestAng += Math.PI;
      while (bestAng > Math.PI / 2) bestAng -= Math.PI;
      return bestAng;
    },

    pointInPolygon(pt, pts) {
      if (!pts || pts.length < 3) return false;
      let inside = false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const xi = pts[i].x, yi = pts[i].y;
        const xj = pts[j].x, yj = pts[j].y;
        if (this.distToSegment(pt, pts[i], pts[j]) <= 1e-3) return true;
        const intersect = yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi;
        if (intersect) inside = !inside;
      }
      return inside;
    },

    distToSegment(p, a, b) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const l2 = dx * dx + dy * dy;
      if (l2 <= 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
      let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
      t = Math.max(0, Math.min(1, t));
      return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
    },

    distanceToEdge(pt, pts) {
      if (!pts || pts.length < 2) return 0;
      let min = Infinity;
      for (let i = 0; i < pts.length; i++) {
        const d = this.distToSegment(pt, pts[i], pts[(i + 1) % pts.length]);
        if (d < min) min = d;
      }
      return min;
    },

    isCorridorShape(pts) {
      if (!pts || pts.length < 3) return false;
      const ang = this.axisAngle(pts);
      const cos = Math.cos(ang), sin = Math.sin(ang);
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      for (const p of pts) {
        const u = p.x * cos + p.y * sin;
        const v = -p.x * sin + p.y * cos;
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      const length = Math.max(maxU - minU, maxV - minV);
      if (length <= 0) return false;
      const areaMm2 = Math.abs(this.polygonAreaSigned(pts));
      const width = areaMm2 / length;
      return width <= 2600 && length >= 3 * width;
    }
  };

  function makeTransform(angle) {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return {
      toLocal: (p) => ({ x: p.x * cos + p.y * sin, y: -p.x * sin + p.y * cos }),
      toWorld: (q) => Geo.roundPt({ x: q.x * cos - q.y * sin, y: q.x * sin + q.y * cos }),
      toWorldRaw: (q) => ({ x: q.x * cos - q.y * sin, y: q.x * sin + q.y * cos })
    };
  }

  function bedCorners(bed) {
    const cos = Math.cos(bed.angleRad || 0);
    const sin = Math.sin(bed.angleRad || 0);
    const hu = (bed.lengthMm || 2000) / 2;
    const hv = (bed.widthMm || 1500) / 2;
    return [[-hu, -hv], [hu, -hv], [hu, hv], [-hu, hv]].map(([u, v]) => ({
      x: bed.centre.x + u * cos - v * sin,
      y: bed.centre.y + u * sin + v * cos
    }));
  }

  function bedClearMm(ruleOrSize) {
    const sz = typeof ruleOrSize === 'number' ? ruleOrSize : (ruleOrSize && ruleOrSize.fittingSizeMm) || 150;
    return Math.max(BED_SIDE_CLEAR_MM, Math.round(sz * 0.5));
  }

  function pointOverBed(bed, p, category, marginMm = 0) {
    if (!bed) return false;
    const cos = Math.cos(bed.angleRad || 0);
    const sin = Math.sin(bed.angleRad || 0);
    const dx = p.x - bed.centre.x;
    const dy = p.y - bed.centre.y;
    const u = dx * cos + dy * sin;
    const v = -dx * sin + dy * cos;
    const hu = (bed.lengthMm || 2000) / 2 + marginMm;
    const hv = (bed.widthMm || 1500) / 2 + marginMm;
    return Math.abs(u) <= hu && Math.abs(v) <= hv;
  }

  function uniqueSortedCoords(values, tol = 20) {
    const sorted = values.slice().sort((a, b) => a - b);
    const out = [];
    for (const x of sorted) {
      if (out.length === 0 || x - out[out.length - 1] > tol) out.push(x);
    }
    return out;
  }

  function decomposeZones(pts, angle, minSideMm, minZoneAreaM2 = 2.5) {
    const { toLocal, toWorldRaw } = makeTransform(angle);
    const local = pts.map(toLocal);
    const us = uniqueSortedCoords(local.map((p) => p.x));
    const vs = uniqueSortedCoords(local.map((p) => p.y));

    function rectInside(u0, v0, u1, v1) {
      const inset = 2;
      const a0 = u0 + inset, a1 = u1 - inset, b0 = v0 + inset, b1 = v1 - inset;
      if (a1 <= a0 || b1 <= b0) return false;
      for (const q of local) {
        if (q.x > a0 && q.x < a1 && q.y > b0 && q.y < b1) return false;
      }
      const nu = Math.max(1, Math.ceil((a1 - a0) / 250));
      const nv = Math.max(1, Math.ceil((b1 - b0) / 250));
      for (let i = 0; i <= nu; i++) {
        const u = a0 + ((a1 - a0) * i) / nu;
        if (!Geo.pointInPolygon(toWorldRaw({ x: u, y: b0 }), pts) || !Geo.pointInPolygon(toWorldRaw({ x: u, y: b1 }), pts)) {
          return false;
        }
      }
      for (let j = 0; j <= nv; j++) {
        const v = b0 + ((b1 - b0) * j) / nv;
        if (!Geo.pointInPolygon(toWorldRaw({ x: a0, y: v }), pts) || !Geo.pointInPolygon(toWorldRaw({ x: a1, y: v }), pts)) {
          return false;
        }
      }
      return Geo.pointInPolygon(toWorldRaw({ x: (a0 + a1) / 2, y: (b0 + b1) / 2 }), pts);
    }

    const candidates = [];
    for (let i = 0; i < us.length; i++) {
      for (let j = i + 1; j < us.length; j++) {
        for (let k = 0; k < vs.length; k++) {
          for (let l = k + 1; l < vs.length; l++) {
            const w = us[j] - us[i];
            const d = vs[l] - vs[k];
            candidates.push({ u0: us[i], v0: vs[k], u1: us[j], v1: vs[l], width: w, depth: d, areaM2: (w * d) / 1e6 });
          }
        }
      }
    }
    candidates.sort((a, b) => b.areaM2 - a.areaM2);

    const overlaps = (a, b) => a.u0 < b.u1 - 1 && b.u0 < a.u1 - 1 && a.v0 < b.v1 - 1 && b.v0 < a.v1 - 1;
    const found = [];
    for (let step = 0; step < 5; step++) {
      let best = null;
      for (const c of candidates) {
        if (c.width < 600 || c.depth < 600 || found.some((f) => overlaps(f, c))) continue;
        if (rectInside(c.u0, c.v0, c.u1, c.v1)) {
          best = c;
          break;
        }
      }
      if (!best) break;
      found.push(best);
    }
    if (found.length <= 1) return found;
    const minArea = Math.max(minZoneAreaM2, 0.15 * found[0].areaM2);
    return [found[0], ...found.slice(1).filter((z) => z.width >= minSideMm && z.depth >= minSideMm && z.areaM2 >= minArea)];
  }

  function gridLineN(min, max, n) {
    const pitch = (max - min) / n;
    const out = [];
    for (let i = 0; i < n; i++) out.push(min + pitch * (i + 0.5));
    return out;
  }

  function gridLine(min, max, spacing) {
    const length = max - min;
    const count = Math.max(1, Math.ceil(length / spacing - 1e-9));
    return gridLineN(min, max, count);
  }

  function areaRowsForCount(n, lenU, lenV, allowExtra = true) {
    n = Math.max(1, n);
    let best = [n];
    let bestScore = Infinity;
    for (let nv = 1; nv <= n; nv++) {
      const rowHeight = Math.max(1, lenV / nv);
      const ragged = Array.from({ length: nv }, (_, i) => Math.floor(n / nv) + (i < n % nv ? 1 : 0));
      const nu = Math.ceil(n / nv);
      const full = Array.from({ length: nv }, () => nu);
      for (const counts of [full, ragged]) {
        const extra = counts.reduce((s, c) => s + c, 0) - n;
        if (extra > (allowExtra ? Math.max(1, Math.floor(n / 4)) : 0)) continue;
        const even = new Set(counts).size === 1;
        const score = Math.max(...counts.map((c) => Math.abs(Math.log(Math.max(1, lenU / c) / rowHeight)))) + (even ? 0 : 0.6) + 0.25 * extra;
        if (score < bestScore - 1e-9) {
          bestScore = score;
          best = counts;
        }
      }
    }
    return best;
  }

  function areaRows(areaM2, areaPer, lenU, lenV, allowExtra = true) {
    const n = Math.max(1, Math.ceil(areaM2 / areaPer - 1e-9));
    return areaRowsForCount(n, lenU, lenV, allowExtra);
  }

  function centredLineOf(min, max, rule, n) {
    const length = max - min;
    const pitch = length / n;
    if (n >= 2 && pitch / 2 < rule.wallOffsetMm) {
      const a = min + rule.wallOffsetMm;
      const b = max - rule.wallOffsetMm;
      if (b - a < Math.max(rule.minSpacingMm, 1)) return [(min + max) / 2];
      return Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1));
    }
    return Array.from({ length: n }, (_, i) => min + pitch * (i + 0.5));
  }

  function centredLine(min, max, rule, nOpt) {
    let n = nOpt != null ? Math.max(1, nOpt) : Math.max(1, Math.ceil((max - min) / rule.spacingMm - 1e-9));
    let lines = centredLineOf(min, max, rule, n);
    while (n > 1) {
      let tooClose = false;
      for (let i = 0; i < lines.length - 1; i++) {
        if (lines[i + 1] - lines[i] < rule.minSpacingMm - EPS) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) break;
      n--;
      lines = centredLineOf(min, max, rule, n);
    }
    return lines;
  }

  function gridFor(n, z, rule, maxLimit = Infinity) {
    const target = Math.max(1, n);
    let best = [1, 1];
    let bestScore = Infinity;
    for (let nu = 1; nu <= target; nu++) {
      const nv = Math.ceil(target / nu);
      if (nu * nv > maxLimit) continue;
      const bu = z.width / nu;
      const bv = z.depth / nv;
      let score = Math.abs(Math.log(Math.max(1, bu) / Math.max(1, bv))) + 0.35 * (nu * nv - target);
      if (bu > rule.spacingMm * 1.1 || bv > rule.spacingMm * 1.1) score += 5;
      if ((nu > 1 && bu < Math.max(rule.minSpacingMm, 1)) || (nv > 1 && bv < Math.max(rule.minSpacingMm, 1))) score += 10;
      // Wide rooms (>= ~2.2 m narrow side) with >= 4 lights should form a 2-row/col rectangle rather than collapsing onto 1 centre line
      const minRectSpan = 2 * rule.wallOffsetMm + Math.max(rule.minSpacingMm, 900);
      if (rule.category === RcpCategory.Lights && target >= 4 && maxLimit >= 6) {
        if ((nv === 1 && z.depth >= minRectSpan) || (nu === 1 && z.width >= minRectSpan)) score += 3.0;
      }
      if (score < bestScore - 1e-9) {
        bestScore = score;
        best = [nu, nv];
      }
    }
    if (bestScore === Infinity) {
      // Fallback strictly under maxLimit
      for (let nu = 1; nu <= maxLimit; nu++) {
        const nv = Math.max(1, Math.floor(maxLimit / nu));
        const bu = z.width / nu;
        const bv = z.depth / nv;
        const score = Math.abs(Math.log(Math.max(1, bu) / Math.max(1, bv))) + (maxLimit - nu * nv) * 0.5;
        if (score < bestScore) {
          bestScore = score;
          best = [nu, nv];
        }
      }
    }
    return best;
  }

  function lineUp(lines, used, min, max, rule) {
    if (lines.length === 0 || used.length === 0) return lines;
    if (lines.some((l) => used.some((o) => Math.abs(o - l) < 1))) return lines;
    const pitch = lines.length > 1 ? (lines[lines.length - 1] - lines[0]) / (lines.length - 1) : max - min;
    const limit = Math.min(400, pitch / 3);
    const lo = min + Math.min(rule.wallOffsetMm, (max - min) / 2);
    const hi = max - Math.min(rule.wallOffsetMm, (max - min) / 2);
    let best = null;
    for (const mine of lines) {
      for (const other of used) {
        const shift = other - mine;
        if (Math.abs(shift) < 1 || Math.abs(shift) > limit) continue;
        if (best !== null && Math.abs(shift) >= Math.abs(best)) continue;
        if (lines.every((l) => l + shift >= lo - EPS && l + shift <= hi + EPS)) best = shift;
      }
    }
    return best !== null ? lines.map((l) => l + best) : lines;
  }

  function aroundBedPositions(pts, rule, beds) {
    if (!beds || beds.length === 0) return null;
    const main = beds[0];
    const cos = Math.cos(main.angleRad || 0), sin = Math.sin(main.angleRad || 0);
    const localCorners = beds.flatMap(bedCorners).map((c) => {
      const dx = c.x - main.centre.x, dy = c.y - main.centre.y;
      return { u: dx * cos + dy * sin, v: -dx * sin + dy * cos };
    });
    const headRaw = Math.min(...localCorners.map((c) => c.u));
    const footRaw = Math.max(...localCorners.map((c) => c.u));
    const roomLocalU = pts.map((p) => {
      const dx = p.x - main.centre.x, dy = p.y - main.centre.y;
      return dx * cos + dy * sin;
    });
    const spaceBeforeHead = headRaw - Math.min(...roomLocalU);
    const spaceAfterFoot = Math.max(...roomLocalU) - footRaw;
    // Place foot row on whichever side of the bed has more open floor inside the room (handles mirrored left/right beds)
    const givenHead = headSignFromSide(main);
    const flipU = givenHead != null ? givenHead > 0 : spaceBeforeHead > spaceAfterFoot + 150;
    const head = flipU ? footRaw : headRaw;
    const foot = flipU ? headRaw : footRaw;
    const dirU = flipU ? -1 : 1;
    const left = Math.min(...localCorners.map((c) => c.v));
    const right = Math.max(...localCorners.map((c) => c.v));
    const mid = (left + right) / 2;
    const rowA = head + (foot - head) * BED_MIDDLE_SHARE;
    const rowB = foot + dirU * BED_FOOT_ROW_MM;

    const at = (u, v) => Geo.roundPt({ x: main.centre.x + u * cos - v * sin, y: main.centre.y + u * sin + v * cos });
    let wallOffset = rule.wallOffsetMm;
    const bedMargin = bedClearMm(rule);
    const fits = (p) =>
      Geo.pointInPolygon(p, pts) &&
      Geo.distanceToEdge(p, pts) >= wallOffset - WALL_EPS &&
      (!currentWallTest || !currentWallTest(p)) &&
      !beds.some((b) => pointOverBed(b, p, rule.category, bedMargin));

    const out = [];
    if (rule.category === RcpCategory.Lights) {
      const columns = [left - BED_SIDE_MARGIN_MM, right + BED_SIDE_MARGIN_MM];
      const usable = [false, false];
      const setbacks = rule.isLifeSafety ? [rule.wallOffsetMm] : [rule.wallOffsetMm, Math.min(rule.wallOffsetMm, 250)];
      for (const sb of setbacks) {
        wallOffset = sb;
        for (let i = 0; i < 2; i++) {
          if (usable[i]) continue;
          const sign = i === 0 ? -1 : 1;
          const edge = i === 0 ? left : right;
          for (let off = BED_SIDE_MARGIN_MM; off >= BED_SIDE_CLEAR_MM - EPS; off -= 25) {
            if (fits(at(rowA, edge + sign * off))) {
              columns[i] = edge + sign * off;
              usable[i] = true;
              break;
            }
          }
        }
      }
      if (!usable.some(Boolean)) return null;
      if (usable.filter(Boolean).length === 1) {
        const i = usable[0] ? 0 : 1;
        const other = 1 - i;
        const sign = i === 0 ? -1 : 1;
        wallOffset = rule.wallOffsetMm;
        for (let d = rule.spacingMm; d >= Math.max(rule.minSpacingMm, 900) - EPS; d -= 50) {
          if (fits(at(rowA, columns[i] + sign * d))) {
            columns[other] = columns[i] + sign * d;
            usable[other] = true;
            break;
          }
        }
      }
      let footRow = null;
      for (let step = 0; step <= BED_FOOT_ROW_MM + Math.abs(foot - head) / 3; step += 100) {
        const u = rowB - dirU * step;
        const activeCols = columns.filter((_, idx) => usable[idx]);
        if (activeCols.every((v) => fits(at(u, v)))) {
          footRow = u;
          break;
        }
      }
      for (let i = 0; i < 2; i++) {
        if (!usable[i]) continue;
        out.push(at(rowA, columns[i]));
        if (footRow !== null) out.push(at(footRow, columns[i]));
      }
    } else {
      for (const p of [at(rowA, mid), at(rowB, mid), at(foot + dirU * 400, mid), at(foot + dirU * 700, mid)]) {
        if (fits(p)) {
          out.push(p);
          break;
        }
      }
    }
    return out.length > 0 ? out : null;
  }

  function linesOffBeds(pts, rule, gridPts, beds, allowPartial = false) {
    if (!beds || beds.length === 0 || gridPts.length === 0) return null;
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const origL = gridPts.map(toLocal);
    const minSpc = Math.max(rule.minSpacingMm, 1);

    for (const marginMm of [bedClearMm(rule)]) {
      const clear = (u, v) => {
        const w = toWorld({ x: u, y: v });
        return (
          Geo.pointInPolygon(w, pts) &&
          Geo.distanceToEdge(w, pts) >= rule.wallOffsetMm - WALL_EPS &&
          (!currentWallTest || !currentWallTest(w)) &&
          !beds.some((b) => pointOverBed(b, w, rule.category, marginMm))
        );
      };

      // Try both axis orders (rows first vs cols first) and keep the symmetrical grid with minimal total shift
      let bestPts = null;
      let bestCost = Infinity;
      let bestPartial = null;
      let bestPartialCount = 0;

      for (const order of [[true, false], [false, true]]) {
        const ptsL = origL.map((p) => ({ x: p.x, y: p.y }));
        for (const rows of order) {
          const key = (p) => (rows ? p.y : p.x);
          const lines = uniqueSortedCoords(ptsL.map(key), 50);
          for (const line of lines) {
            const members = ptsL.map((_, idx) => idx).filter((i) => Math.abs(key(ptsL[i]) - line) <= 50);
            if (members.every((i) => clear(ptsL[i].x, ptsL[i].y))) continue;
            let best = null;
            for (let d = 50; d <= 1800 && best === null; d += 50) {
              for (const sh of [d, -d]) {
                const to = line + sh;
                if (lines.some((o) => Math.abs(o - line) > 50 && Math.abs(o - to) < minSpc)) continue;
                if (members.every((i) => (rows ? clear(ptsL[i].x, ptsL[i].y + sh) : clear(ptsL[i].x + sh, ptsL[i].y)))) {
                  best = sh;
                  break;
                }
              }
            }
            if (best !== null) {
              for (const i of members) {
                ptsL[i] = rows ? { x: ptsL[i].x, y: ptsL[i].y + best } : { x: ptsL[i].x + best, y: ptsL[i].y };
              }
            } else if (allowPartial) {
              // If full line cannot clear a corner bed, slide unobstructed-side nodes so remaining 3 L-corner nodes align
              const openOnly = members.filter((i) => {
                const alt = rows ? { x: ptsL[i].x, y: line } : { x: line, y: ptsL[i].y };
                return clear(alt.x, alt.y);
              });
              if (openOnly.length === 0) {
                for (let d = 50; d <= 1600 && best === null; d += 50) {
                  for (const sh of [d, -d]) {
                    const to = line + sh;
                    if (lines.some((o) => Math.abs(o - line) > 50 && Math.abs(o - to) < minSpc)) continue;
                    const hits = members.filter((i) => (rows ? clear(ptsL[i].x, ptsL[i].y + sh) : clear(ptsL[i].x + sh, ptsL[i].y)));
                    if (hits.length > 0 && hits.every((i) => clear(rows ? ptsL[i].x : ptsL[i].x + sh, rows ? ptsL[i].y + sh : ptsL[i].y))) {
                      best = sh;
                      break;
                    }
                  }
                }
                if (best !== null) {
                  for (const i of members) {
                    ptsL[i] = rows ? { x: ptsL[i].x, y: ptsL[i].y + best } : { x: ptsL[i].x + best, y: ptsL[i].y };
                  }
                }
              }
            }
          }
        }
        if (ptsL.every((p) => clear(p.x, p.y))) {
          const xs = uniqueSortedCoords(ptsL.map((p) => p.x), 50);
          const ys = uniqueSortedCoords(ptsL.map((p) => p.y), 50);
          const minSpan = Math.min(xs.length >= 2 ? xs[1] - xs[0] : Infinity, ys.length >= 2 ? ys[1] - ys[0] : Infinity);
          const crampPenalty = minSpan < 1100 ? (1100 - minSpan) * 2.5 : 0;
          const cost = ptsL.reduce((s, p, i) => s + Math.hypot(p.x - origL[i].x, p.y - origL[i].y), 0) + crampPenalty;
          if (cost < bestCost) {
            bestCost = cost;
            bestPts = ptsL.map(toWorld);
          }
        } else if (allowPartial) {
          const kept = ptsL.filter((p) => clear(p.x, p.y));
          const xs = uniqueSortedCoords(kept.map((p) => p.x), 50);
          const ys = uniqueSortedCoords(kept.map((p) => p.y), 50);
          if (kept.length >= 3 && xs.length >= 2 && ys.length >= 2 && kept.length > bestPartialCount) {
            bestPartialCount = kept.length;
            bestPartial = kept.map(toWorld);
          }
        }
      }
      if (bestPts) return bestPts;
      if (allowPartial && bestPartial) return bestPartial;
    }
    return null;
  }

  function freeFloorGrid(pts, rule, beds, count) {
    if (count < 2 || !beds || beds.length === 0) return null;
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const rL = pts.map(toLocal);
    const bL = beds.flatMap(bedCorners).map(toLocal);
    const u0 = Math.min(...rL.map((p) => p.x)), u1 = Math.max(...rL.map((p) => p.x));
    const v0 = Math.min(...rL.map((p) => p.y)), v1 = Math.max(...rL.map((p) => p.y));
    const bedMargin = bedClearMm(rule);
    const bu0 = Math.min(...bL.map((p) => p.x)) - bedMargin, bu1 = Math.max(...bL.map((p) => p.x)) + bedMargin;
    const bv0 = Math.min(...bL.map((p) => p.y)) - bedMargin, bv1 = Math.max(...bL.map((p) => p.y)) + bedMargin;
    const strips = [
      { u0, u1: bu0, v0, v1 },
      { u0: bu1, u1, v0, v1 },
      { u0, u1, v0, v1: bv0 },
      { u0, u1, v0: bv1, v1 }
    ]
      .filter((s) => s.u1 - s.u0 > 400 && s.v1 - s.v0 > 400)
      .sort((a, b) => (b.u1 - b.u0) * (b.v1 - b.v0) - (a.u1 - a.u0) * (a.v1 - a.v0));

    const clear = (w) =>
      Geo.pointInPolygon(w, pts) &&
      Geo.distanceToEdge(w, pts) >= rule.wallOffsetMm - WALL_EPS &&
      !beds.some((b) => pointOverBed(b, w, rule.category, bedMargin));

    for (const s of strips) {
      const z = { u0: s.u0, v0: s.v0, u1: s.u1, v1: s.v1, width: s.u1 - s.u0, depth: s.v1 - s.v0 };
      if (count >= 4 && (z.width < 1500 || z.depth < 1500)) continue;
      const [nu, nv] = gridFor(count, z, rule, count);
      const us = centredLine(s.u0, s.u1, rule, nu);
      const vs = centredLine(s.v0, s.v1, rule, nv);
      if (count >= 4 && (us.length < 2 || vs.length < 2)) continue;
      const out = [];
      for (const v of vs) for (const u of us) out.push(toWorld({ x: u, y: v }));
      if (out.length >= count && out.every(clear)) return out;
    }
    return null;
  }

  // Slide any wall-hitting row/column as a single straight line so rectangular grids stay aligned and wall-clear
  function linesOffWalls(pts, rule, gridPts, beds) {
    if (!currentWallTest || !gridPts || gridPts.length === 0) return gridPts;
    if (!gridPts.some((p) => currentWallTest(p))) return gridPts;
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const origL = gridPts.map(toLocal);
    const minSpc = Math.max(rule.minSpacingMm || 0, 1);
    const marginMm = beds && beds.length > 0 ? bedClearMm(rule) : 0;
    const clear = (u, v) => {
      const w = toWorld({ x: u, y: v });
      return (
        Geo.pointInPolygon(w, pts) &&
        Geo.distanceToEdge(w, pts) >= rule.wallOffsetMm - WALL_EPS &&
        !currentWallTest(w) &&
        (!beds || beds.length === 0 || !beds.some((b) => pointOverBed(b, w, rule.category, marginMm)))
      );
    };
    const ptsL = origL.map((p) => ({ x: p.x, y: p.y }));
    for (const rows of [true, false]) {
      const key = (p) => (rows ? p.y : p.x);
      const lines = uniqueSortedCoords(ptsL.map(key), 50);
      for (const line of lines) {
        const members = ptsL.map((_, idx) => idx).filter((i) => Math.abs(key(ptsL[i]) - line) <= 50);
        if (members.every((i) => clear(ptsL[i].x, ptsL[i].y))) continue;
        let best = null;
        for (let d = 50; d <= 1200 && best === null; d += 50) {
          for (const sh of [d, -d]) {
            const to = line + sh;
            if (lines.some((o) => Math.abs(o - line) > 50 && Math.abs(o - to) < minSpc)) continue;
            if (members.every((i) => (rows ? clear(ptsL[i].x, ptsL[i].y + sh) : clear(ptsL[i].x + sh, ptsL[i].y)))) {
              best = sh;
              break;
            }
          }
        }
        if (best !== null) {
          for (const i of members) {
            ptsL[i] = rows ? { x: ptsL[i].x, y: ptsL[i].y + best } : { x: ptsL[i].x + best, y: ptsL[i].y };
          }
        } else if (lines.length === 1 && members.length >= 2) {
          // Single-line hallway/utility row: slide only wall-hitting nodes along the same centerline axis
          for (const i of members) {
            if (clear(ptsL[i].x, ptsL[i].y)) continue;
            for (let d = 50; d <= 550; d += 50) {
              let moved = false;
              for (const sh of [d, -d]) {
                const cx = rows ? ptsL[i].x + sh : ptsL[i].x;
                const cy = rows ? ptsL[i].y : ptsL[i].y + sh;
                const tooClose = members.some((j) => j !== i && Math.hypot(ptsL[j].x - cx, ptsL[j].y - cy) < minSpc);
                if (!tooClose && clear(cx, cy)) {
                  ptsL[i] = { x: cx, y: cy };
                  moved = true;
                  break;
                }
              }
              if (moved) break;
            }
          }
        }
      }
    }
    return ptsL.map(toWorld);
  }

  function samplePointsInRoom(pts, stepMm = 350) {
    const b = Geo.bounds(pts);
    const out = [];
    for (let y = b.minY + stepMm / 2; y <= b.maxY; y += stepMm) {
      for (let x = b.minX + stepMm / 2; x <= b.maxX; x += stepMm) {
        const p = { x, y };
        if (Geo.pointInPolygon(p, pts)) out.push(p);
      }
    }
    if (out.length === 0) out.push(Geo.centroid(pts));
    return out;
  }

  function topUpCoverage(pts, rule, placed, beds, areaOverrideM2 = null) {
    if (rule.maxPerRoom > 0 && placed.length >= rule.maxPerRoom) return [];
    const areaM2 = areaOverrideM2 > 0 ? areaOverrideM2 : Geo.areaM2(pts);
    if (
      rule.category !== RcpCategory.Lights &&
      rule.areaPerFittingM2 > 0 &&
      rule.coverageRadiusMm <= 0 &&
      placed.length >= Math.max(1, Math.ceil(areaM2 / rule.areaPerFittingM2 - 1e-9))
    ) {
      return [];
    }
    const maxReach = rule.coverageRadiusMm > 0
      ? rule.coverageRadiusMm - 50
      : rule.pattern === PlacementPattern.AroundBed && rule.category === RcpCategory.Lights
        ? Infinity
        : rule.spacingMm * COVERAGE_SHARE;
    if (!Number.isFinite(maxReach) || maxReach <= 0) return [];

    const samples = samplePointsInRoom(pts, Math.max(250, Math.min(450, maxReach / 3)));
    const all = placed.slice();
    const added = [];
    for (let guard = 0; guard < 32; guard++) {
      if (rule.maxPerRoom > 0 && all.length >= rule.maxPerRoom) break;
      let worstPt = null;
      let worstDist = -1;
      for (const s of samples) {
        if (Geo.distanceToEdge(s, pts) < rule.wallOffsetMm * 0.5) continue;
        const dMin = all.length === 0 ? Infinity : Math.min(...all.map((p) => Geo.dist(s, p)));
        if (dMin > worstDist) {
          worstDist = dMin;
          worstPt = s;
        }
      }
      if (!worstPt || worstDist <= maxReach) break;
      if (Geo.distanceToEdge(worstPt, pts) < rule.wallOffsetMm) {
        const c = Geo.centroid(pts);
        const dirLen = Geo.dist(worstPt, c) || 1;
        const step = Math.min(rule.wallOffsetMm, dirLen * 0.4);
        worstPt = {
          x: worstPt.x + ((c.x - worstPt.x) / dirLen) * step,
          y: worstPt.y + ((c.y - worstPt.y) / dirLen) * step
        };
      }
      if (currentWallTest && currentWallTest(worstPt)) break;
      if (beds && beds.some((b) => pointOverBed(b, worstPt, rule.category, bedClearMm(rule)))) break;
      if (rule.minSpacingMm > 0 && all.some((p) => Geo.dist(p, worstPt) < rule.minSpacingMm - EPS)) break;
      const pt = Geo.roundPt(worstPt);
      all.push(pt);
      added.push(pt);
    }
    return added;
  }

  // Computes ordered LightLines from placed Lights (rows along angle, cols across angle)
  function buildLightLines(lights, angle) {
    if (!lights || lights.length < 2) return null;
    const { toLocal, toWorld } = makeTransform(angle);
    const lp = lights.map(toLocal);
    const groupLines = (vals) => {
      const sorted = vals.slice().sort((a, b) => a - b);
      const groups = [];
      for (const x of sorted) {
        if (groups.length > 0 && Math.abs(x - groups[groups.length - 1].avg) <= 150) {
          const g = groups[groups.length - 1];
          g.items.push(x);
          g.avg = g.items.reduce((s, v) => s + v, 0) / g.items.length;
        } else {
          groups.push({ items: [x], avg: x });
        }
      }
      return groups.map((g) => g.avg);
    };
    const rows = groupLines(lp.map((p) => p.y)); // V axis
    const cols = groupLines(lp.map((p) => p.x)); // U axis
    if (rows.length * cols.length > lights.length * 2) return null;
    return {
      rows,
      cols,
      at: (u, v) => toWorld({ x: u, y: v }),
      sideSpots(category, pts) {
        if (rows.length !== 2 || cols.length !== 2) return [];
        const r0 = rows[0], r1 = rows[1], c0 = cols[0], c1 = cols[1];
        const rm = (r0 + r1) / 2, cm = (c0 + c1) / 2;
        let colA = toWorld({ x: c0, y: rm });
        let colB = toWorld({ x: c1, y: rm });
        if (Geo.distanceToEdge(colB, pts) > Geo.distanceToEdge(colA, pts)) [colA, colB] = [colB, colA];
        const rowFirst = toWorld({ x: cm, y: r0 });
        const rowLast = toWorld({ x: cm, y: r1 });
        // Aligned quarter-offset grid spots along the 2x2 rectangle in case both colA/colB midpoints hit a bed
        const dr = r1 - r0, dc = c1 - c0;
        const aisleBackups = [
          toWorld({ x: c0, y: r0 + dr * 0.72 }),
          toWorld({ x: c1, y: r0 + dr * 0.72 }),
          toWorld({ x: c0, y: r0 + dr * 0.28 }),
          toWorld({ x: c1, y: r0 + dr * 0.28 }),
          toWorld({ x: c0 + dc * 0.34, y: r1 }),
          toWorld({ x: c0 + dc * 0.66, y: r1 }),
          toWorld({ x: c0 + dc * 0.34, y: r0 }),
          toWorld({ x: c0 + dc * 0.66, y: r0 })
        ];
        if (category === RcpCategory.Diffusers) return [colA, colB, rowFirst, rowLast, ...aisleBackups];
        if (category === RcpCategory.Detectors) return [rowFirst, rowLast, colB, colA, ...aisleBackups];
        if (category === RcpCategory.Sprinklers) return [rowLast, rowFirst, colB, colA, ...aisleBackups];
        return [];
      },
      // Midpoints & intersections on the light grid, prioritizing mid-bays so fittings never sit on lights
      midNodes(pts) {
        const uMids = [];
        for (let i = 0; i < cols.length - 1; i++) uMids.push((cols[i] + cols[i + 1]) / 2);
        const vMids = [];
        for (let i = 0; i < rows.length - 1; i++) vMids.push((rows[i] + rows[i + 1]) / 2);

        const uAll = [...uMids, ...cols];
        const vAll = [...vMids, ...rows];
        const out = [];
        // 1. Center of bays (mid-col x mid-row)
        for (const v of vMids) for (const u of uMids) out.push(toWorld({ x: u, y: v }));
        // 2. Mid-edge nodes (mid-col x light-row, then light-col x mid-row)
        for (const v of rows) for (const u of uMids) out.push(toWorld({ x: u, y: v }));
        for (const v of vMids) for (const u of cols) out.push(toWorld({ x: u, y: v }));
        // 3. Fallback intersections
        for (const v of vAll) for (const u of uAll) out.push(toWorld({ x: u, y: v }));
        return out.filter((p) => Geo.pointInPolygon(p, pts));
      }
    };
  }

  function idealPositions(pts, rule, beds, match, roomLights, areaOverrideM2 = null, blockedPolys = []) {
    if (rule.pattern === PlacementPattern.None) return [];
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const localPts = pts.map(toLocal);
    const minU = Math.min(...localPts.map((p) => p.x));
    const maxU = Math.max(...localPts.map((p) => p.x));
    const minV = Math.min(...localPts.map((p) => p.y));
    const maxV = Math.max(...localPts.map((p) => p.y));
    const areaM2 = areaOverrideM2 > 0 ? areaOverrideM2 : Geo.areaM2(pts);
    const isLights = rule.category === RcpCategory.Lights;

    // 1. Coordinate non-light fittings with an exact 2x2 light rectangle (Bedroom / Bathroom)
    const lightLines = !isLights && roomLights && roomLights.length >= 2 ? buildLightLines(roomLights, angle) : null;
    if (
      lightLines &&
      lightLines.rows.length === 2 &&
      lightLines.cols.length === 2 &&
      (rule.maxPerRoom === 1 || rule.areaPerFittingM2 >= areaM2 || match.isBedroom || match.roomType === 'Bathroom')
    ) {
      const sides = lightLines.sideSpots(rule.category, pts);
      const validSides = sides.filter((p) => !beds.some((b) => pointOverBed(b, p, rule.category, bedClearMm(rule))));
      if (validSides.length > 0 && (rule.maxPerRoom === 1 || (!isLights && rule.areaPerFittingM2 >= areaM2))) {
        return [validSides[0]];
      }
      if (validSides.length > 0 && rule.coverageRadiusMm > 0) {
        return [validSides[0]].concat(topUpCoverage(pts, rule, [validSides[0]], beds));
      }
    }

    // 2. Explicit AroundBed pattern
    if (rule.pattern === PlacementPattern.AroundBed && beds && beds.length > 0) {
      const ab = aroundBedPositions(pts, rule, beds);
      if (ab) return ab.concat(topUpCoverage(pts, rule, ab, beds));
    }

    // 3. CentredGrid
    if (rule.pattern === PlacementPattern.CentredGrid) {
      const isHallOrCorr = match.roomType === 'Hall' || match.roomType === 'Corridor';
      const minSide = isHallOrCorr ? Math.max(700, 2 * rule.wallOffsetMm + 100) : Math.max(1200, 2 * rule.wallOffsetMm + 200);
      const zones = decomposeZones(pts, angle, minSide, isHallOrCorr ? 1.0 : 2.5);
      if (zones.length > 0) {
        let centred = [];
        if (!isLights && rule.areaPerFittingM2 > 0) {
          const rawN = Math.max(1, Math.ceil(areaM2 / rule.areaPerFittingM2 - 1e-9));
          const n = rule.maxPerRoom > 0 ? Math.min(rawN, rule.maxPerRoom) : rawN;
          const total = zones.reduce((s, z) => s + z.areaM2, 0) || 1;
          const share = zones.map((z) => Math.floor((n * z.areaM2) / total));
          const order = zones.map((_, i) => i).sort((a, b) => (n * zones[b].areaM2) / total - share[b] - ((n * zones[a].areaM2) / total - share[a]) || a - b);
          for (const i of order) {
            if (share.reduce((s, v) => s + v, 0) < n) share[i]++;
          }
          if (n === 1 && isHallOrCorr && lightLines) {
            const mids = lightLines
              .midNodes(pts)
              .filter((p) => !beds.some((b) => pointOverBed(b, p, rule.category, bedClearMm(rule))))
              .filter((p) => !blockedPolys.some((bp) => Geo.pointInPolygon(p, bp)));
            if (mids.length > 0) {
              return [mids[0]].concat(topUpCoverage(pts, rule, [mids[0]], beds, areaM2));
            }
          }
          for (let i = 0; i < zones.length; i++) {
            if (share[i] === 0) continue;
            const z = zones[i];
            // Offset 2 Sprinklers onto outer light-column axes when 2x3+ lights exist so they stay clear of 1/4 & 3/4 Diffusers
            if (
              rule.category === RcpCategory.Sprinklers &&
              share[i] === 2 &&
              zones.length === 1 &&
              lightLines &&
              lightLines.rows.length >= 2 &&
              lightLines.cols.length >= 3
            ) {
              const vMid = (z.v0 + z.v1) / 2;
              for (const u of [lightLines.cols[0], lightLines.cols[lightLines.cols.length - 1]]) {
                const p = toWorld({ x: u, y: vMid });
                if (Geo.pointInPolygon(p, pts)) centred.push(p);
              }
              continue;
            }
            // Rectangular 2x3+ light grid: lock the mid-row MEP (diffusers, sprinkler, detector) onto vMidRow
            // cleanly on light columns or bay centers, avoiding any balcony/riser cutout or wall.
            if (
              zones.length === 1 &&
              lightLines &&
              lightLines.rows.length === 2 &&
              lightLines.cols.length >= 3 &&
              z.width >= 3200
            ) {
              const cs = lightLines.cols;
              const vMidRow = (lightLines.rows[0] + lightLines.rows[1]) / 2;
              const isFreeMid = (p) =>
                Geo.pointInPolygon(p, pts) &&
                (!blockedPolys || !blockedPolys.some((bp) => Geo.pointInPolygon(p, bp))) &&
                (!currentWallTest || !currentWallTest(p));

              let gridU = null;
              if (cs.length === 3 && blockedPolys.length === 0) {
                if (rule.category === RcpCategory.Diffusers && share[i] === 2) gridU = [cs[0], cs[2]];
                else if (rule.category === RcpCategory.Sprinklers && share[i] === 1 && match.ruleFor(RcpCategory.Detectors)) gridU = [(cs[0] + cs[1]) / 2];
                else if (rule.category === RcpCategory.Detectors && share[i] === 1 && match.ruleFor(RcpCategory.Sprinklers)) gridU = [(cs[1] + cs[2]) / 2];
              } else {
                const bayUs = [];
                for (let k = 0; k < cs.length - 1; k++) bayUs.push((cs[k] + cs[k + 1]) / 2);
                const openCols = cs.filter((u) => isFreeMid(toWorld({ x: u, y: vMidRow })));
                const openBays = bayUs.filter((u) => isFreeMid(toWorld({ x: u, y: vMidRow })));
                if (rule.category === RcpCategory.Diffusers && share[i] === 2 && openCols.length >= 2) {
                  gridU = [openCols[0], openCols[openCols.length - 1]];
                } else if (rule.category === RcpCategory.Sprinklers && openBays.length >= share[i]) {
                  gridU = share[i] === 1
                    ? [openBays[0]]
                    : [openBays[0], openBays[openBays.length - 1]];
                } else if (rule.category === RcpCategory.Detectors && share[i] === 1 && openBays.length >= 1) {
                  gridU = [openBays[openBays.length >= 3 ? Math.floor(openBays.length / 2) : openBays.length - 1]];
                }
              }
              if (gridU) {
                const pts2 = gridU.map((u) => toWorld({ x: u, y: vMidRow })).filter(isFreeMid);
                if (pts2.length === gridU.length) {
                  centred.push(...pts2);
                  continue;
                }
              }
            }
            const rows = areaRowsForCount(share[i], z.width, z.depth, false);
            const vs = gridLineN(z.v0, z.v1, rows.length);
            for (let r = 0; r < rows.length; r++) {
              for (const u of gridLineN(z.u0, z.u1, rows[r])) {
                const p = toWorld({ x: u, y: vs[r] });
                if (Geo.pointInPolygon(p, pts)) centred.push(p);
              }
            }
          }
        } else if (isLights) {
          const isBedRoom = CrediffRcp.Rules.RoomRule.isBedroomType(rule.roomType);
          const useZones = isBedRoom ? zones.slice(0, 1) : zones;

          // L-shaped & U-shaped narrow corridors/hallways: lock wing intersection(s) onto exact centerlines (midU, midV)
          let builtLGrid = false;
          const isNarrowCorridor = match.roomType === 'Hall' || match.roomType === 'Corridor';
          if (
            useZones.length >= 2 &&
            useZones.length <= 4 &&
            (isNarrowCorridor || useZones.every((z) => Math.min(z.width, z.depth) < 2200))
          ) {
            const armCoords = (cornerC, minC, maxC) => {
              const farC = Math.abs(cornerC - minC) >= Math.abs(maxC - cornerC) ? minC : maxC;
              const dir = farC < cornerC ? -1 : 1;
              const dist = Math.abs(cornerC - farC);
              let k = Math.max(0, Math.ceil((dist - 0.5 * rule.spacingMm) / Math.max(rule.spacingMm, 1)));
              while (k > 0 && dist / (k + 0.5) < Math.max(rule.minSpacingMm, 1)) k--;
              const coords = [cornerC];
              if (k > 0) {
                const pitch = dist / (k + 0.5);
                if (0.5 * pitch >= rule.wallOffsetMm - WALL_EPS) {
                  for (let step = 1; step <= k; step++) coords.push(cornerC + dir * step * pitch);
                }
              }
              return coords;
            };
            const spanBetween = (aC, bC) => {
              const dist = Math.abs(bC - aC);
              const steps = Math.max(1, Math.ceil(dist / Math.max(rule.spacingMm, 1)));
              const out = [];
              for (let s = 0; s <= steps; s++) out.push(aC + ((bC - aC) * s) / steps);
              return out;
            };

            const horiz = useZones.filter((z) => z.width >= z.depth * 1.15);
            const vert = useZones.filter((z) => z.depth >= z.width * 1.15);
            // Collapse stepped overlapping corridor segments (e.g. notched top hallway) onto one continuous centerline
            if (horiz.length >= 2) {
              const maxV0 = Math.max(...horiz.map((z) => z.v0));
              const minV1 = Math.min(...horiz.map((z) => z.v1));
              if (minV1 - maxV0 >= Math.max(500, 2 * rule.wallOffsetMm)) {
                const mu0 = Math.min(...horiz.map((z) => z.u0)), mu1 = Math.max(...horiz.map((z) => z.u1));
                horiz.splice(0, horiz.length, {
                  u0: mu0, u1: mu1, v0: maxV0, v1: minV1,
                  width: mu1 - mu0, depth: minV1 - maxV0,
                  areaM2: horiz.reduce((s, z) => s + z.areaM2, 0)
                });
              }
            }
            if (vert.length >= 2) {
              const maxU0 = Math.max(...vert.map((z) => z.u0));
              const minU1 = Math.min(...vert.map((z) => z.u1));
              if (minU1 - maxU0 >= Math.max(500, 2 * rule.wallOffsetMm)) {
                const mv0 = Math.min(...vert.map((z) => z.v0)), mv1 = Math.max(...vert.map((z) => z.v1));
                vert.splice(0, vert.length, {
                  u0: maxU0, u1: minU1, v0: mv0, v1: mv1,
                  width: minU1 - maxU0, depth: mv1 - mv0,
                  areaM2: vert.reduce((s, z) => s + z.areaM2, 0)
                });
              }
            }
            const pushUnique = (u, v) => {
              const p = toWorld({ x: u, y: v });
              if (
                Geo.pointInPolygon(p, pts) &&
                Geo.distanceToEdge(p, pts) >= rule.wallOffsetMm - WALL_EPS &&
                centred.every((q) => Geo.dist(q, p) > 50)
              ) {
                centred.push(p);
              }
            };

            if (horiz.length === 1 && vert.length >= 1) {
              const zH = horiz[0];
              const midV = (zH.v0 + zH.v1) / 2;
              const uMids = vert.map((zV) => (zV.u0 + zV.u1) / 2).sort((a, b) => a - b);
              const vMin = Math.min(zH.v0, ...vert.map((z) => z.v0));
              const vMax = Math.max(zH.v1, ...vert.map((z) => z.v1));

              if (uMids.length === 1) {
                const hMin = Math.min(zH.u0, vert[0].u0), hMax = Math.max(zH.u1, vert[0].u1);
                for (const u of armCoords(uMids[0], hMin, hMax)) pushUnique(u, midV);
                for (const v of armCoords(midV, vMin, vMax)) pushUnique(uMids[0], v);
              } else {
                const uL = uMids[0], uR = uMids[uMids.length - 1];
                for (const u of spanBetween(uL, uR)) pushUnique(u, midV);
                for (let idx = 0; idx < vert.length; idx++) {
                  const zV = vert[idx];
                  const uC = (zV.u0 + zV.u1) / 2;
                  for (const v of armCoords(midV, Math.min(zH.v0, zV.v0), Math.max(zH.v1, zV.v1))) pushUnique(uC, v);
                }
              }
              builtLGrid = centred.length >= 2;
              if (!builtLGrid) centred = [];
            } else if (vert.length === 1 && horiz.length >= 2) {
              const zV = vert[0];
              const midU = (zV.u0 + zV.u1) / 2;
              const vMids = horiz.map((zH) => (zH.v0 + zH.v1) / 2).sort((a, b) => a - b);
              const vT = vMids[0], vB = vMids[vMids.length - 1];
              for (const v of spanBetween(vT, vB)) pushUnique(midU, v);
              for (const zH of horiz) {
                const vC = (zH.v0 + zH.v1) / 2;
                for (const u of armCoords(midU, Math.min(zH.u0, zV.u0), Math.max(zH.u1, zV.u1))) pushUnique(u, vC);
              }
              builtLGrid = centred.length >= 2;
              if (!builtLGrid) centred = [];
            }
          }

          if (!builtLGrid) {
            const luxCount = rule.lightsForLux(areaM2);
            const maxCap = rule.maxPerRoom > 0 ? rule.maxPerRoom : Infinity;
            const total = useZones.reduce((s, z) => s + z.areaM2, 0) || 1;
            const capTarget = Math.min(luxCount, maxCap);

            // For multi-zone rooms (e.g. L-shaped Living/KDL wrapping around Balcony/Riser), span one unified
            // rectilinear bounding grid across open bays so lights form clean aligned rows and columns
            let builtCutoutGrid = false;
            if (!isNarrowCorridor && !isBedRoom) {
              const chosen = chooseLightGrid(pts, rule, capTarget, maxCap, blockedPolys);
              if (chosen && chosen.length > 0) {
                centred = chosen;
                builtCutoutGrid = true;
              }
            }
            const fullW = maxU - minU, fullD = maxV - minV;
            const min2DSpan = 2 * rule.wallOffsetMm + Math.max(rule.minSpacingMm, 900);
            if (!builtCutoutGrid && !isNarrowCorridor && !isBedRoom && (useZones.length >= 2 || total / Math.max(areaM2, 0.1) < 0.80) && fullW >= min2DSpan && fullD >= min2DSpan) {
              const fullZ = { u0: minU, v0: minV, u1: maxU, v1: maxV, width: fullW, depth: fullD };
              const baseN = Math.max(capTarget, centredLine(minU, maxU, rule).length * centredLine(minV, maxV, rule).length, 4);
              let bestPts = [];
              for (let tryN = baseN; tryN <= Math.min(maxCap, baseN + 4); tryN++) {
                const [nu, nv] = gridFor(tryN, fullZ, rule, maxCap);
                if (nu < 2 || nv < 2) continue;
                const us = centredLine(minU, maxU, rule, nu);
                const vs = centredLine(minV, maxV, rule, nv);
                const cands = [];
                for (const v of vs) {
                  for (const u of us) {
                    const p = toWorld({ x: u, y: v });
                    if (Geo.pointInPolygon(p, pts) && Geo.distanceToEdge(p, pts) >= rule.wallOffsetMm - WALL_EPS) {
                      cands.push(p);
                    }
                  }
                }
                if (cands.length > bestPts.length) bestPts = cands;
                if (bestPts.length >= Math.max(4, capTarget) && vs.length >= 2) break;
              }
              if (bestPts.length >= Math.max(4, capTarget)) {
                centred = bestPts;
                builtCutoutGrid = true;
              }
            }

            if (!builtCutoutGrid) {
              const share = useZones.map((z) => Math.floor((capTarget * z.areaM2) / total));
              const order = useZones.map((_, i) => i).sort((a, b) => (capTarget * useZones[b].areaM2) / total - share[b] - ((capTarget * useZones[a].areaM2) / total - share[a]) || a - b);
              for (const i of order) {
                if (share.reduce((s, v) => s + v, 0) < capTarget) share[i]++;
              }

              const usedU = [];
              const usedV = [];
              for (let i = 0; i < useZones.length; i++) {
                const z = useZones[i];
                const spacingCount = centredLine(z.u0, z.u1, rule).length * centredLine(z.v0, z.v1, rule).length;
                const zoneCap = useZones.length === 1 ? maxCap : Infinity;
                const want = Math.min(zoneCap, Math.max(spacingCount, share[i]));
                const [nu, nv] = gridFor(want, z, rule, zoneCap);
                let us = centredLine(z.u0, z.u1, rule, nu);
                let vs = centredLine(z.v0, z.v1, rule, nv);
                us = lineUp(us, usedU, z.u0, z.u1, rule);
                vs = lineUp(vs, usedV, z.v0, z.v1, rule);
                usedU.push(...us);
                usedV.push(...vs);
                for (const v of vs) {
                  for (const u of us) {
                    const p = toWorld({ x: u, y: v });
                    if (Geo.pointInPolygon(p, pts) && (i === 0 || centred.every((q) => Geo.dist(q, p) >= rule.minSpacingMm - EPS))) {
                      centred.push(p);
                    }
                  }
                }
              }
            }
          }
        } else {
          // Non-light CentredGrid (Diffusers/Detectors/Sprinklers without AreaPerFittingM2)
          const z = zones[0];
          const maxCap = rule.maxPerRoom > 0 ? rule.maxPerRoom : Infinity;
          const singleByRadius = isHallOrCorr && rule.coverageRadiusMm > 0 && Math.max(maxU - minU, maxV - minV) <= rule.coverageRadiusMm * 1.4;
          if ((maxCap === 1 || singleByRadius) && lightLines && lightLines.rows.length >= 1 && lightLines.cols.length >= 2) {
            const isFreeSpot = (p) =>
              Geo.pointInPolygon(p, pts) &&
              !beds.some((b) => pointOverBed(b, p, rule.category, bedClearMm(rule))) &&
              !blockedPolys.some((bp) => Geo.pointInPolygon(p, bp)) &&
              (!currentWallTest || !currentWallTest(p));
            const mids = lightLines.midNodes(pts).filter(isFreeSpot);
            // In 1x2 compact rooms (Utility/Store), keep Diffuser at center and Detector/Sprinkler cleanly aligned on the orthogonal centerline
            if (!isHallOrCorr && lightLines.rows.length === 1 && lightLines.cols.length === 2 && mids.length > 0 && rule.category !== RcpCategory.Diffusers) {
              const lm = toLocal(mids[0]);
              const stepOff = rule.category === RcpCategory.Detectors ? -520 : 420;
              const orthoCands = [
                toWorld({ x: lm.x, y: lm.y + stepOff }),
                toWorld({ x: lm.x, y: lm.y - stepOff }),
                toWorld({ x: lm.x + stepOff, y: lm.y }),
                toWorld({ x: lm.x - stepOff, y: lm.y })
              ].filter((p) => isFreeSpot(p) && Geo.distanceToEdge(p, pts) >= rule.wallOffsetMm - WALL_EPS);
              if (orthoCands.length > 0) centred = [orthoCands[0]];
            }
            if (centred.length === 0 && mids.length > 0) {
              const pickIdx = isHallOrCorr && rule.category === RcpCategory.Detectors && mids.length > 1 ? 1 : 0;
              centred = [mids[pickIdx]];
            }
          }
          if (centred.length === 0) {
            const sprkRule = match.ruleFor(RcpCategory.Sprinklers);
            if (
              rule.category === RcpCategory.Detectors &&
              zones.length === 1 &&
              lightLines &&
              lightLines.rows.length === 2 &&
              lightLines.cols.length >= 3 &&
              sprkRule &&
              sprkRule.areaPerFittingM2 >= areaM2 &&
              z.width >= 3200 &&
              (rule.coverageRadiusMm <= 0 || Math.max(z.width, z.depth) <= rule.coverageRadiusMm * 1.4)
            ) {
              const cs = lightLines.cols;
              const vMidRow = (lightLines.rows[0] + lightLines.rows[1]) / 2;
              const bayUs = [];
              for (let k = 0; k < cs.length - 1; k++) bayUs.push((cs[k] + cs[k + 1]) / 2);
              const prefBays = cs.length === 3 ? [(cs[1] + cs[2]) / 2, (cs[0] + cs[1]) / 2] : bayUs.slice().reverse();
              const uDet = prefBays.find((u) => {
                const p = toWorld({ x: u, y: vMidRow });
                return Geo.pointInPolygon(p, pts) && !blockedPolys.some((bp) => Geo.pointInPolygon(p, bp)) && (!currentWallTest || !currentWallTest(p));
              }) || (cs.length === 3 ? (cs[1] + cs[2]) / 2 : (z.u0 + z.u1) / 2);
              const p = toWorld({ x: uDet, y: vMidRow });
              if (Geo.pointInPolygon(p, pts)) centred.push(p);
            }
          }
          if (centred.length === 0) {
            const rawUs = centredLine(z.u0, z.u1, rule);
            const rawVs = centredLine(z.v0, z.v1, rule);
            const [nu, nv] = maxCap < rawUs.length * rawVs.length ? gridFor(maxCap, z, rule, maxCap) : [rawUs.length, rawVs.length];
            const us = maxCap < rawUs.length * rawVs.length ? gridLineN(z.u0, z.u1, nu) : rawUs;
            const vs = maxCap < rawUs.length * rawVs.length ? gridLineN(z.v0, z.v1, nv) : rawVs;
            for (const v of vs) {
              for (const u of us) {
                const p = toWorld({ x: u, y: v });
                if (Geo.pointInPolygon(p, pts)) centred.push(p);
              }
            }
          }
        }

        // Bedroom lights with a bed: keep a symmetrical 2x2 grid (or clean 3-node L-grid when a bed fills a tight corner)
        if (isLights && beds && beds.length > 0 && centred.some((p) => beds.some((b) => pointOverBed(b, p, rule.category, bedClearMm(rule))))) {
          const shifted = linesOffBeds(pts, rule, centred, beds, false);
          if (shifted && shifted.length >= centred.length) {
            centred = shifted;
          } else {
            const lGrid = linesOffBeds(pts, rule, centred, beds, true);
            if (lGrid && lGrid.length >= 3) {
              centred = lGrid;
              return centred;
            }
            const round = beds.length === 1 ? aroundBedPositions(pts, rule, beds) : null;
            if (round && round.length >= 4) {
              centred = round;
            } else {
              const free = freeFloorGrid(pts, rule, beds, centred.length);
              if (free && free.length > 0) centred = free;
              else if (round && round.length >= 2) centred = round;
            }
          }
        }
        return centred.concat(topUpCoverage(pts, rule, centred, beds, areaM2));
      }
    }

    // 4. UniformGrid (wall-safe centred spacing, respecting MaxPerRoom without slicing corners)
    let result = [];
    const maxCap = rule.maxPerRoom > 0 ? rule.maxPerRoom : Infinity;
    if (rule.areaPerFittingM2 > 0) {
      const rawN = Math.max(1, Math.ceil(areaM2 / rule.areaPerFittingM2 - 1e-9));
      const rows = areaRowsForCount(Math.min(rawN, maxCap), maxU - minU, maxV - minV);
      const vs = centredLine(minV, maxV, rule, rows.length);
      for (let r = 0; r < rows.length; r++) {
        for (const u of centredLine(minU, maxU, rule, rows[r])) {
          const p = toWorld({ x: u, y: vs[r] });
          if (Geo.pointInPolygon(p, pts)) result.push(p);
        }
      }
    } else {
      let us = centredLine(minU, maxU, rule);
      let vs = centredLine(minV, maxV, rule);
      const luxNeed = isLights ? rule.lightsForLux(areaM2) : 0;
      const want = Math.min(maxCap, Math.max(us.length * vs.length, luxNeed));
      if (want !== us.length * vs.length) {
        const [nu, nv] = gridFor(want, { width: maxU - minU, depth: maxV - minV }, rule, maxCap);
        us = centredLine(minU, maxU, rule, nu);
        vs = centredLine(minV, maxV, rule, nv);
      }
      for (const v of vs) {
        for (const u of us) {
          const p = toWorld({ x: u, y: v });
          if (Geo.pointInPolygon(p, pts)) result.push(p);
        }
      }
    }
    if (result.length === 0) {
      const c = Geo.roundPt(Geo.centroid(pts));
      if (Geo.pointInPolygon(c, pts)) result.push(c);
    }
    return result.concat(topUpCoverage(pts, rule, result, beds));
  }

  // Picks the light grid for a room (any shape, incl. L-shapes around a balcony or riser): tries every
  // columns x rows split of the room's bounding box and keeps the one that best meets the rules:
  //  - number of lights close to the lux target (never well over it; up to ~15% under is accepted for a cleaner grid)
  //  - no bay wider than the rule spacing, and every part of the floor within reach of a light
  //  - bays close to square, lights not crammed together
  function chooseLightGrid(pts, rule, target, maxCap, blockedPolys = []) {
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const local = pts.map(toLocal);
    const minU = Math.min(...local.map((p) => p.x)), maxU = Math.max(...local.map((p) => p.x));
    const minV = Math.min(...local.map((p) => p.y)), maxV = Math.max(...local.map((p) => p.y));
    const lenU = maxU - minU, lenV = maxV - minV;
    const spacing = Math.max(rule.spacingMm, 600);
    const minSpc = Math.max(rule.minSpacingMm, 600);
    // As the Revit add-in (Planner.CentredGridPositions): what the spacing needs, and at least what the lumen method
    // needs. A lux target lower than the spacing count must not leave a bay wider than the spacing (3 lights in one
    // row along a 3.3 m deep living room); the spacing count then sets the grid (2 x 2).
    const spacingCount = centredLine(minU, maxU, rule).length * centredLine(minV, maxV, rule).length;
    const goal = Math.min(maxCap, Math.max(target > 0 ? target : 0, spacingCount, 1));
    const low = Math.max(1, Math.ceil(goal * 0.85 - 1e-9));
    const samples = samplePointsInRoom(pts, Math.max(300, Math.min(500, spacing / 6)))
      .filter((p) => !blockedPolys.some((bp) => Geo.pointInPolygon(p, bp)));
    const reachOk = spacing * 0.8;
    const rawLine = (min, max, n) => {
      const pitch = (max - min) / n;
      if (n >= 2 && pitch / 2 < rule.wallOffsetMm) {
        const a = min + rule.wallOffsetMm, b = max - rule.wallOffsetMm;
        if (b - a < minSpc * (n - 1)) return null;
        return Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1));
      }
      return Array.from({ length: n }, (_, i) => min + pitch * (i + 0.5));
    };
    // On a square ceiling module the gaps between lights are made exactly equal and a multiple of two modules,
    // so every light AND every bay centre between lights lands on the module
    const onModule = currentSnapMm > 0 && Math.abs(Math.sin(2 * angle)) < 1e-6;
    const lineFor = (min, max, n) => {
      const raw = rawLine(min, max, n);
      if (!raw || !onModule) return raw;
      const m = currentSnapMm;
      const centre = (raw[0] + raw[raw.length - 1]) / 2;
      if (n === 1) return [Math.round(centre / m) * m];
      const rawPitch = (raw[raw.length - 1] - raw[0]) / (n - 1);
      const mod = 2 * m;
      for (const pitch of [Math.round(rawPitch / mod) * mod, Math.floor(rawPitch / mod) * mod]) {
        if (pitch < minSpc - EPS) continue;
        const start = Math.round((centre - (pitch * (n - 1)) / 2) / m) * m;
        const line = Array.from({ length: n }, (_, i) => start + pitch * i);
        if (line[0] >= min + rule.wallOffsetMm - WALL_EPS && line[n - 1] <= max - rule.wallOffsetMm + WALL_EPS) return line;
      }
      return raw;
    };

    let best = null;
    let bestScore = Infinity;
    const maxN = (len) => Math.max(1, Math.min(16, Math.floor(len / minSpc) + 1));
    for (let nu = 1; nu <= maxN(lenU); nu++) {
      const us = lineFor(minU, maxU, nu);
      if (!us) continue;
      for (let nv = 1; nv <= maxN(lenV); nv++) {
        const vs = lineFor(minV, maxV, nv);
        if (!vs) continue;
        const kept = [];
        for (const v of vs) {
          for (const u of us) {
            const p = toWorld({ x: u, y: v });
            if (!Geo.pointInPolygon(p, pts) || Geo.distanceToEdge(p, pts) < rule.wallOffsetMm - WALL_EPS) continue;
            if (blockedPolys.some((bp) => Geo.pointInPolygon(p, bp))) continue;
            kept.push(p);
          }
        }
        const n = kept.length;
        if (n === 0 || n > maxCap) continue;
        const bu = lenU / nu, bv = lenV / nv;
        let score = 0;
        if (n < low) score += 3 * (low - n);
        if (n > goal) score += (n - goal <= 1 ? 0.6 : 2.5 * (n - goal) - 1.9);
        score += 0.15 * Math.abs(n - goal);
        if (bu > spacing * 1.05) score += 8 * (bu / spacing - 1);
        if (bv > spacing * 1.05) score += 8 * (bv / spacing - 1);
        if (bu < spacing * 0.5 && nu > 1) score += 3 * (0.5 - bu / spacing);
        if (bv < spacing * 0.5 && nv > 1) score += 3 * (0.5 - bv / spacing);
        score += 1.2 * Math.abs(Math.log(Math.max(1, bu) / Math.max(1, bv)));
        // Dark corners: furthest floor point from its nearest light
        let worst = 0;
        for (const sp of samples) {
          let d = Infinity;
          for (const k of kept) {
            const dd = Math.hypot(sp.x - k.x, sp.y - k.y);
            if (dd < d) d = dd;
          }
          if (d > worst) worst = d;
        }
        if (worst > reachOk) score += 4 * (worst / reachOk - 1);
        if (score < bestScore - 1e-9) {
          bestScore = score;
          best = kept;
        }
      }
    }
    return best;
  }

  // Snaps each row and column of ideals as a whole line onto snapGridMm (keeping rows/cols straight)
  function snapWholeLines(ideals, pts, rule, snapGridMm) {
    if (!snapGridMm || snapGridMm <= 0 || ideals.length === 0) return ideals;
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const local = ideals.map(toLocal);

    for (const rows of [false, true]) {
      const getC = (p) => (rows ? p.y : p.x);
      const groups = [];
      const order = local.map((_, i) => i).sort((a, b) => getC(local[a]) - getC(local[b]));
      for (const idx of order) {
        const val = getC(local[idx]);
        if (groups.length === 0 || val - groups[groups.length - 1].start > 80) {
          groups.push({ start: val, indices: [idx] });
        } else {
          groups[groups.length - 1].indices.push(idx);
        }
      }
      for (const g of groups) {
        const avg = g.indices.reduce((s, i) => s + getC(local[i]), 0) / g.indices.length;
        const below = Math.floor(avg / snapGridMm) * snapGridMm;
        const above = below + snapGridMm;
        const countLegal = (target) =>
          g.indices.filter((i) => {
            const cand = toWorld(rows ? { x: local[i].x, y: target } : { x: target, y: local[i].y });
            return Geo.pointInPolygon(cand, pts) && Geo.distanceToEdge(cand, pts) >= rule.wallOffsetMm - WALL_EPS;
          }).length;
        const pick = countLegal(above) > countLegal(below)
          ? above
          : countLegal(below) > countLegal(above)
            ? below
            : Math.abs(avg - below) <= Math.abs(above - avg) ? below : above;
        for (const i of g.indices) {
          local[i] = rows ? { x: local[i].x, y: pick } : { x: pick, y: local[i].y };
        }
      }
    }
    return local.map(toWorld);
  }

  function isClearSpot(pt, pts, rule, ruleSet, roomType, roomPlacedByCat, beds, blockedPolys) {
    if (!Geo.pointInPolygon(pt, pts)) return false;
    if (blockedPolys && blockedPolys.some((bp) => Geo.pointInPolygon(pt, bp) || Geo.distanceToEdge(pt, bp) < Math.min(rule.wallOffsetMm, 250) - WALL_EPS)) return false;
    if (Geo.distanceToEdge(pt, pts) < rule.wallOffsetMm - WALL_EPS) return false;
    if (currentWallTest && currentWallTest(pt)) return false;
    if (beds && beds.some((b) => pointOverBed(b, pt, rule.category, bedClearMm(rule)))) return false;

    const own = roomPlacedByCat[rule.category] || [];
    if (rule.minSpacingMm > 0 && own.some((o) => Geo.dist(o, pt) < rule.minSpacingMm - EPS)) {
      return false;
    }
    for (const cat of RcpCategory.PlacementOrder) {
      if (cat === rule.category) continue;
      const req = ruleSet.clearanceBetween(rule.category, cat, roomType);
      if (req <= 0) continue;
      const others = roomPlacedByCat[cat] || [];
      if (others.some((o) => Geo.dist(o, pt) < req - EPS)) return false;
    }
    if (currentGapMm > 0) {
      for (const cat of RcpCategory.PlacementOrder) {
        if (cat === rule.category) continue;
        if ((roomPlacedByCat[cat] || []).some((o) => Geo.dist(o, pt) < currentGapMm - EPS)) return false;
      }
    }
    // Fittings of neighbouring rooms (shared walls, overlapping traced outlines) must not clash either
    for (const nb of currentNeighbours) {
      const d = Geo.dist(nb.point, pt);
      if (d >= 1200) continue;
      const need = nb.category === rule.category
        ? Math.min(rule.minSpacingMm || 0, MIN_ANY_GAP_MM)
        : Math.max(ruleSet.clearanceBetween(rule.category, nb.category, roomType), currentGapMm);
      if (d < need - EPS) return false;
    }
    return true;
  }

  // Head end from the bed's headSide ('top'/'bottom'/'left'/'right' on the plan), in the bed's own u axis:
  // -1 = head at the low-u end, +1 = high-u end, null = unknown
  function headSignFromSide(bed) {
    const side = String((bed && bed.headSide) || '').toLowerCase();
    if (!side) return null;
    const a = bed.angleRad || 0;
    const ux = Math.cos(a), uy = Math.sin(a);
    const dir = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1] }[side];
    if (!dir) return null;
    const dot = dir[0] * ux + dir[1] * uy;
    if (Math.abs(dot) < 0.5) return null; // headSide across the bed's length: ignore
    return dot > 0 ? 1 : -1;
  }

  // Bed frame: local u along the bed (head at headSign * lengthMm / 2), v across it
  function bedFrame(bed, pts) {
    const cos = Math.cos(bed.angleRad || 0), sin = Math.sin(bed.angleRad || 0);
    const local = (p) => {
      const dx = p.x - bed.centre.x, dy = p.y - bed.centre.y;
      return { u: dx * cos + dy * sin, v: -dx * sin + dy * cos };
    };
    const halfL = (bed.lengthMm || 2000) / 2;
    const halfW = (bed.widthMm || 1500) / 2;
    const roomU = pts.map((p) => local(p).u);
    const spaceBeforeHead = -halfL - Math.min(...roomU);
    const spaceAfterFoot = Math.max(...roomU) - halfL;
    // Head end as given by the bed's headSide, else the side with less open floor (same as aroundBedPositions)
    const given = headSignFromSide(bed);
    const headSign = given != null ? given : spaceBeforeHead > spaceAfterFoot + 150 ? 1 : -1;
    return { local, halfL, halfW, headSign };
  }

  // True when p is in line with the pillows: over the head third of the bed or between the headboard and the wall
  function inBedHeadZone(bed, pts, p) {
    const f = bedFrame(bed, pts);
    const q = f.local(p);
    return Math.abs(q.v) <= f.halfW && f.headSign * q.u >= f.halfL * 0.35;
  }

  // Scored search for diffusers, sprinklers and detectors: picks the clear spot that best balances staying near
  // the ideal position, lining up with the light grid (rows, columns, bay centres), keeping well away from every
  // other fitting and keeping off the bed head. Returns null when no clear spot exists within reach.
  function findBestServiceSpot(ideal, pts, rule, ruleSet, roomType, roomPlacedByCat, beds, snapGridMm, lightLines, blockedPolys, reachMm) {
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const snap = (p) => (snapGridMm > 0
      ? { x: Math.round(p.x / snapGridMm) * snapGridMm, y: Math.round(p.y / snapGridMm) * snapGridMm }
      : Geo.roundPt(p));
    const local = pts.map(toLocal);
    const minU = Math.min(...local.map((p) => p.x)), maxU = Math.max(...local.map((p) => p.x));
    const minV = Math.min(...local.map((p) => p.y)), maxV = Math.max(...local.map((p) => p.y));
    const reach = Math.max(300, reachMm);
    let step = snapGridMm > 0 ? snapGridMm : 100;
    while ((2 * reach) / step > 70) step += snapGridMm > 0 ? snapGridMm : 100;

    // Alignment axes (local coords) with a bonus weight
    const axesU = [];
    const axesV = [];
    if (lightLines) {
      lightLines.cols.forEach((c) => axesU.push({ c, w: 1 }));
      lightLines.rows.forEach((c) => axesV.push({ c, w: 1 }));
      for (let i = 0; i < lightLines.cols.length - 1; i++) axesU.push({ c: (lightLines.cols[i] + lightLines.cols[i + 1]) / 2, w: 1.15 });
      for (let i = 0; i < lightLines.rows.length - 1; i++) axesV.push({ c: (lightLines.rows[i] + lightLines.rows[i + 1]) / 2, w: 1.15 });
    } else {
      const lights = (roomPlacedByCat[RcpCategory.Lights] || []).filter((p) => Geo.dist(p, ideal) <= reachMm + 1500).map(toLocal);
      lights.forEach((p) => {
        axesU.push({ c: p.x, w: 0.9 });
        axesV.push({ c: p.y, w: 0.9 });
      });
    }
    axesU.push({ c: (minU + maxU) / 2, w: 0.7 });
    axesV.push({ c: (minV + maxV) / 2, w: 0.7 });
    for (const [cat, arr] of Object.entries(roomPlacedByCat)) {
      if (cat === RcpCategory.Lights) continue;
      for (const o of arr) {
        if (Geo.dist(o, ideal) > reachMm + 1500) continue;
        const q = toLocal(o);
        axesU.push({ c: q.x, w: 0.55 });
        axesV.push({ c: q.y, w: 0.55 });
      }
    }
    // Best matching axis counts fully; every further axis on the same line (e.g. another service's row) adds a little
    const alignW = (axes, c) => {
      const hits = axes.filter((a) => Math.abs(a.c - c) <= 60).map((a) => a.w).sort((x, y) => y - x);
      return hits.length === 0 ? 0 : hits[0] + 0.25 * hits.slice(1).reduce((s, w) => s + w, 0);
    };

    // Hull of the room's lights: services belong inside the lit grid, not out by the walls
    const lightLocal = (roomPlacedByCat[RcpCategory.Lights] || []).map(toLocal);
    const hull = lightLocal.length >= 2
      ? {
        u0: Math.min(...lightLocal.map((p) => p.x)) - 400, u1: Math.max(...lightLocal.map((p) => p.x)) + 400,
        v0: Math.min(...lightLocal.map((p) => p.y)) - 400, v1: Math.max(...lightLocal.map((p) => p.y)) + 400
      }
      : null;
    const li = toLocal(ideal);
    const seen = new Set();
    const cands = [];
    const add = (lp) => {
      if (Math.hypot(lp.x - li.x, lp.y - li.y) > reach + EPS) return;
      const w = snap(toWorld(lp));
      const key = `${w.x},${w.y}`;
      if (seen.has(key)) return;
      seen.add(key);
      cands.push(w);
    };
    add(li);
    for (const a of axesU) for (const b of axesV) add({ x: a.c, y: b.c });
    for (let du = -reach; du <= reach + EPS; du += step) {
      for (let dv = -reach; dv <= reach + EPS; dv += step) add({ x: li.x + du, y: li.y + dv });
    }

    // Only fittings that can matter for a spot within reach (keeps big open-plan floors fast)
    const near = (p) => Geo.dist(p, ideal) <= reach + 1500;
    const nearPlaced = {};
    for (const [cat, arr] of Object.entries(roomPlacedByCat)) nearPlaced[cat] = arr.filter(near);
    const savedNeighbours = currentNeighbours;
    currentNeighbours = savedNeighbours.filter((n) => near(n.point));
    const others = Object.values(nearPlaced).flat().concat(currentNeighbours.map((n) => n.point));
    const baseScore = (c, q) => {
      let score = -0.5 * Geo.dist(c, ideal);
      if (others.length > 0) {
        const minOther = Math.min(...others.map((o) => Geo.dist(o, c)));
        score += 0.6 * Math.min(minOther, 1200);
        if (minOther < GOOD_GAP_MM) score -= 2 * (GOOD_GAP_MM - minOther);
      }
      if (beds && beds.some((b) => inBedHeadZone(b, pts, c))) score -= 900;
      if (hull) {
        const out = Math.max(0, hull.u0 - q.x, q.x - hull.u1) + Math.max(0, hull.v0 - q.y, q.y - hull.v1);
        score -= 0.5 * out;
      }
      const wallD = Geo.distanceToEdge(c, pts);
      if (wallD < rule.wallOffsetMm + 150) score -= rule.wallOffsetMm + 150 - wallD;
      return score;
    };

    let best = null;
    let bestScore = -Infinity;

    // 1. Grid points of the light layout, best first: centre of a bay between four lights, then the midpoint
    //    between two lights in a row, then the midpoint between two lights in a column.
    if (lightLines && (lightLines.cols.length >= 2 || lightLines.rows.length >= 2)) {
      const cols = lightLines.cols, rows = lightLines.rows;
      const midCols = cols.slice(1).map((c, i) => (c + cols[i]) / 2);
      const midRows = rows.slice(1).map((r, i) => (r + rows[i]) / 2);
      const tiers = [];
      for (const u of midCols) for (const v of midRows) tiers.push({ u, v, bonus: 1000 });
      for (const u of midCols) for (const v of rows) tiers.push({ u, v, bonus: 700 });
      for (const u of cols) for (const v of midRows) tiers.push({ u, v, bonus: 300 });
      const seenL = new Set();
      for (const t of tiers) {
        const c = snap(toWorld({ x: t.u, y: t.v }));
        const key = `${c.x},${c.y}`;
        if (seenL.has(key) || Geo.dist(c, ideal) > reach + EPS) continue;
        seenL.add(key);
        if (!isClearSpot(c, pts, rule, ruleSet, roomType, nearPlaced, beds, blockedPolys)) continue;
        const score = t.bonus + baseScore(c, toLocal(c));
        if (score > bestScore) {
          bestScore = score;
          best = c;
        }
      }
      if (best) {
        currentNeighbours = savedNeighbours;
        return best;
      }
    }

    // 2. Anywhere clear, still preferring light rows / columns / bay lines
    for (const c of cands) {
      if (!isClearSpot(c, pts, rule, ruleSet, roomType, nearPlaced, beds, blockedPolys)) continue;
      const q = toLocal(c);
      const au = alignW(axesU, q.x);
      const av = alignW(axesV, q.y);
      const score = 260 * (au + av) + (au > 0 && av > 0 ? 200 : 0) + baseScore(c, q);
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    currentNeighbours = savedNeighbours;
    return best;
  }

  // Grid points of a light layout for services, best first: bay centre (between four lights), midpoint between
  // two lights in a row, midpoint between two lights in a column
  function serviceLatticeNodes(lightLines, toWorld, snap) {
    const cols = lightLines.cols, rows = lightLines.rows;
    const midCols = cols.slice(1).map((c, i) => (c + cols[i]) / 2);
    const midRows = rows.slice(1).map((r, i) => (r + rows[i]) / 2);
    const out = [];
    const seen = new Set();
    const push = (u, v, bonus) => {
      const pt = snap(toWorld({ x: u, y: v }));
      const key = `${pt.x},${pt.y}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ pt, bonus });
    };
    for (const u of midCols) for (const v of midRows) push(u, v, 1000);
    for (const u of midCols) for (const v of rows) push(u, v, 700);
    for (const u of cols) for (const v of midRows) push(u, v, 300);
    return out;
  }

  // Places all diffusers, sprinklers and detectors of a room together on the light grid points (instead of one at a
  // time, where the first fitting can take the spot that boxes the others out). Every rule is still checked.
  // Returns new points for the given services (same order) or null when the current layout is as good.
  function refineServicesOnLattice(pts, lights, services, match, ruleSet, roomBeds, snapGridMm, blockedPolys, roomDiag) {
    if (services.length === 0 || services.length > 7 || lights.length < 2) return null;
    const angle = Geo.axisAngle(pts);
    const { toWorld } = makeTransform(angle);
    const lightLines = buildLightLines(lights, angle);
    if (!lightLines || (lightLines.cols.length < 2 && lightLines.rows.length < 2)) return null;
    const snap = (p) => (snapGridMm > 0
      ? { x: Math.round(p.x / snapGridMm) * snapGridMm, y: Math.round(p.y / snapGridMm) * snapGridMm }
      : Geo.roundPt(p));
    const nodes = serviceLatticeNodes(lightLines, toWorld, snap);
    if (nodes.length === 0) return null;

    const order = services.map((_, i) => i).sort((a, b) =>
      RcpCategory.PlacementOrder.indexOf(services[a].category) - RcpCategory.PlacementOrder.indexOf(services[b].category));
    const perCat = {};
    services.forEach((f) => (perCat[f.category] = (perCat[f.category] || 0) + 1));
    const base = () => ({ Lights: lights.slice(), Diffusers: [], Sprinklers: [], Detectors: [] });
    const rules = services.map((f) => match.ruleFor(f.category));
    if (rules.some((r) => !r)) return null;
    const cands = services.map((f, i) => {
      const reach = perCat[f.category] <= 1 ? roomDiag : Math.max(rules[i].maxShiftMm * 2, 1500);
      return nodes
        .filter((n) => Geo.dist(n.pt, f.ideal || f.point) <= reach + EPS)
        .filter((n) => isClearSpot(n.pt, pts, rules[i], ruleSet, match.roomType, base(), roomBeds, blockedPolys));
    });

    const scoreOf = (assign) => {
      let total = 0;
      const all = lights.concat(assign);
      assign.forEach((p, i) => {
        const node = nodes.find((n) => Geo.dist(n.pt, p) <= 60);
        total += node ? node.bonus : 0;
        total -= 0.25 * Geo.dist(p, services[i].ideal || services[i].point);
        const minOther = Math.min(...all.filter((q) => q !== p).map((q) => Geo.dist(p, q)));
        total += 0.6 * Math.min(minOther, 1200);
        if (minOther < GOOD_GAP_MM) total -= 2 * (GOOD_GAP_MM - minOther);
        if (roomBeds.some((b) => inBedHeadZone(b, pts, p))) total -= 900;
      });
      return total;
    };

    const current = services.map((f) => f.point);
    let best = null;
    let bestScore = scoreOf(current) + 50;
    const assign = new Array(services.length);
    const placed = base();
    const used = new Set();
    let budget = 200000;
    const dfs = (k) => {
      if (budget-- <= 0) return;
      if (k === order.length) {
        const sc = scoreOf(assign);
        if (sc > bestScore) {
          bestScore = sc;
          best = assign.slice();
        }
        return;
      }
      const i = order[k];
      for (const n of cands[i]) {
        const key = `${n.pt.x},${n.pt.y}`;
        if (used.has(key)) continue;
        if (!isClearSpot(n.pt, pts, rules[i], ruleSet, match.roomType, placed, roomBeds, blockedPolys)) continue;
        used.add(key);
        placed[services[i].category].push(n.pt);
        assign[i] = n.pt;
        dfs(k + 1);
        placed[services[i].category].pop();
        used.delete(key);
      }
    };
    if (cands.every((c) => c.length > 0)) dfs(0);
    return best;
  }

  // Makes the gaps between light columns (and rows) equal when they differ only slightly (e.g. 1600/1600/1700),
  // keeping every light legal. Works on local coordinates; returns the new world points (same order).
  function equalizeLightGaps(pts, rule, ruleSet, roomType, lights, beds, snapGridMm, blockedPolys) {
    if (lights.length < 3) return lights;
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const m = snapGridMm > 0 ? snapGridMm : 1;
    const snap = (p) => (snapGridMm > 0
      ? { x: Math.round(p.x / snapGridMm) * snapGridMm, y: Math.round(p.y / snapGridMm) * snapGridMm }
      : Geo.roundPt(p));
    let local = lights.map(toLocal);
    let world = lights.slice();
    const legal = (cand) => {
      const w = cand.map((q) => snap(toWorld(q)));
      for (let i = 0; i < w.length; i++) {
        const others = { Lights: w.filter((_, j) => j !== i), Diffusers: [], Sprinklers: [], Detectors: [] };
        if (!isClearSpot(w[i], pts, rule, ruleSet, roomType, others, beds, blockedPolys)) return null;
      }
      return w;
    };
    for (const key of ['x', 'y']) {
      const lines = uniqueSortedCoords(local.map((q) => q[key]), 60);
      if (lines.length < 3) continue;
      const gaps = lines.slice(1).map((v, i) => v - lines[i]);
      if (Math.max(...gaps) - Math.min(...gaps) < 1 || Math.max(...gaps) - Math.min(...gaps) > Math.max(2 * m, 0.12 * Math.min(...gaps))) continue;
      const mean = (lines[lines.length - 1] - lines[0]) / (lines.length - 1);
      const pitches = [...new Set([Math.round(mean / (2 * m)) * 2 * m, Math.round(mean / m) * m])];
      let done = false;
      for (const pitch of pitches) {
        const span = pitch * (lines.length - 1);
        const centre = (lines[0] + lines[lines.length - 1]) / 2;
        for (const start of [lines[0], lines[lines.length - 1] - span, Math.round((centre - span / 2) / m) * m]) {
          const target = lines.map((_, i) => start + pitch * i);
          const cand = local.map((q) => {
            const idx = lines.findIndex((l) => Math.abs(l - q[key]) <= 60);
            return idx < 0 ? q : { ...q, [key]: target[idx] };
          });
          const ok = legal(cand);
          if (ok) {
            local = cand;
            world = ok;
            done = true;
            break;
          }
        }
        if (done) break;
      }
    }
    return world;
  }

  // Lights that ended up a little out of line (after wall/bed/snap shifts): pull each near-row and near-column
  // onto one shared line, as long as every light stays legal. Returns the new points (same order).
  function straightenLights(pts, rule, ruleSet, roomType, lights, beds, snapGridMm, blockedPolys) {
    if (lights.length < 2) return lights;
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const snap = (p) => (snapGridMm > 0
      ? { x: Math.round(p.x / snapGridMm) * snapGridMm, y: Math.round(p.y / snapGridMm) * snapGridMm }
      : Geo.roundPt(p));
    let local = lights.map(toLocal);
    const legal = (cand) => {
      const world = cand.map((q) => snap(toWorld(q)));
      for (let i = 0; i < world.length; i++) {
        const others = { Lights: world.filter((_, j) => j !== i), Diffusers: [], Sprinklers: [], Detectors: [] };
        if (!isClearSpot(world[i], pts, rule, ruleSet, roomType, others, beds, blockedPolys)) return null;
      }
      return world;
    };
    let world = lights.slice();
    for (const key of ['y', 'x']) {
      const order = local.map((_, i) => i).sort((a, b) => local[a][key] - local[b][key]);
      const groups = [];
      for (const i of order) {
        const g = groups[groups.length - 1];
        if (g && local[i][key] - local[g[g.length - 1]][key] <= 150) g.push(i);
        else groups.push([i]);
      }
      for (const g of groups) {
        const vals = g.map((i) => local[i][key]);
        if (g.length < 2 || Math.max(...vals) - Math.min(...vals) < 1) continue;
        // Try each member's coordinate, then the mean; keep the first that leaves every light legal
        const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
        const tries = [...new Set([...vals, mean])].sort((a, b) => Math.abs(a - mean) - Math.abs(b - mean));
        for (const t of tries) {
          const cand = local.map((q, i) => (g.includes(i) ? { ...q, [key]: t } : q));
          const ok = legal(cand);
          if (ok) {
            local = cand;
            world = ok;
            break;
          }
        }
      }
    }
    return world;
  }

  // Narrow or compact rooms (stores, utility cupboards, short corridors): when fittings end up bunched together,
  // set every fitting out evenly along the room's long centre line instead (light(s) symmetric, all rules kept).
  function spreadAlongCentreLine(pts, roomFixtures, match, ruleSet, roomBeds, snapGridMm, blockedPolys) {
    const k = roomFixtures.length;
    if (k < 2 || k > 6 || roomBeds.length > 0) return null;
    let currentMin = Infinity;
    for (let i = 0; i < k; i++) {
      for (let j = i + 1; j < k; j++) currentMin = Math.min(currentMin, Geo.dist(roomFixtures[i].point, roomFixtures[j].point));
    }
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const local = pts.map(toLocal);
    const minU = Math.min(...local.map((p) => p.x)), maxU = Math.max(...local.map((p) => p.x));
    const minV = Math.min(...local.map((p) => p.y)), maxV = Math.max(...local.map((p) => p.y));
    const lenU = maxU - minU, lenV = maxV - minV;
    const alongU = lenU >= lenV;
    const narrow = Math.min(lenU, lenV);
    if (narrow > 2000 && Geo.areaM2(pts) > 6) return null;
    const lo = alongU ? minU : minV;
    const len = alongU ? lenU : lenV;
    const mid = alongU ? (minV + maxV) / 2 : (minU + maxU) / 2;
    const pitch = len / k;
    if (pitch < MIN_ANY_GAP_MM) return null;
    const snap = (p) => (snapGridMm > 0
      ? { x: Math.round(p.x / snapGridMm) * snapGridMm, y: Math.round(p.y / snapGridMm) * snapGridMm }
      : Geo.roundPt(p));
    const slots = Array.from({ length: k }, (_, i) => {
      const c = lo + pitch * (i + 0.5);
      return snap(toWorld(alongU ? { x: c, y: mid } : { x: mid, y: c }));
    });

    const perms = [];
    const permute = (arr, used) => {
      if (arr.length === k) {
        perms.push(arr.slice());
        return;
      }
      for (let i = 0; i < k; i++) {
        if (used[i]) continue;
        used[i] = true;
        arr.push(i);
        permute(arr, used);
        arr.pop();
        used[i] = false;
      }
    };
    permute([], []);

    const centre = (k - 1) / 2;
    let best = null;
    let bestScore = Infinity;
    const seenOrders = new Set();
    for (const perm of perms) {
      // perm[i] = slot of fixture i; skip orders that only swap two fittings of the same category
      const sig = slots.map((_, s) => roomFixtures[perm.indexOf(s)].category).join('|');
      if (seenOrders.has(sig)) continue;
      seenOrders.add(sig);
      const placed = { Lights: [], Diffusers: [], Sprinklers: [], Detectors: [] };
      let ok = true;
      for (const cat of RcpCategory.PlacementOrder) {
        for (let i = 0; i < k && ok; i++) {
          const fx = roomFixtures[i];
          if (fx.category !== cat) continue;
          const rule = match.ruleFor(cat);
          if (!rule || !isClearSpot(slots[perm[i]], pts, rule, ruleSet, match.roomType, placed, roomBeds, blockedPolys)) ok = false;
          else placed[cat].push(slots[perm[i]]);
        }
        if (!ok) break;
      }
      if (!ok) continue;
      const lightSlots = roomFixtures.map((f, i) => (f.category === RcpCategory.Lights ? perm[i] : null)).filter((s) => s !== null);
      const lightMean = lightSlots.length ? lightSlots.reduce((s, v) => s + v, 0) / lightSlots.length : centre;
      const detSlot = roomFixtures.findIndex((f) => f.category === RcpCategory.Detectors);
      const score = Math.abs(lightMean - centre) * 10 + (detSlot >= 0 ? Math.abs(perm[detSlot] - centre) : 0);
      if (score < bestScore) {
        bestScore = score;
        best = perm;
      }
    }
    if (!best) return null;
    // Only worth it when the fittings end up clearly further apart than they are now
    if (currentMin >= GOOD_GAP_MM && pitch < currentMin + 300) return null;
    if (pitch < currentMin + 150) return null;
    return roomFixtures.map((_, i) => slots[best[i]]);
  }

  // Prefer orderly mid-grid nodes or aligned axis shifts before spiral search
  function findNearestClearSpot(ideal, pts, rule, ruleSet, roomType, roomPlacedByCat, beds, snapGridMm, lightLines, blockedPolys) {
    const snap = (p) => {
      if (!snapGridMm || snapGridMm <= 0) return p;
      return {
        x: Math.round(p.x / snapGridMm) * snapGridMm,
        y: Math.round(p.y / snapGridMm) * snapGridMm
      };
    };

    const start = snap(ideal);
    if (isClearSpot(start, pts, rule, ruleSet, roomType, roomPlacedByCat, beds, blockedPolys)) {
      return { point: start, shifted: false, clear: true };
    }

    const maxShift = Math.max(rule.maxShiftMm, 400);
    const extendedReach = Math.max(maxShift * 2.5, 2200);

    // 1. Try clean LightLines sideSpots & mid-nodes so fittings stay aligned on the ceiling grid and well-spaced
    if (lightLines && !snapGridMm) {
      const pool = [
        ...lightLines.sideSpots(rule.category, pts),
        ...lightLines.midNodes(pts)
      ];
      const otherPts = Object.entries(roomPlacedByCat)
        .filter(([k]) => k !== rule.category)
        .flatMap(([, arr]) => arr);
      const minOtherDist = (p) => (otherPts.length === 0 ? Infinity : Math.min(...otherPts.map((o) => Geo.dist(p, o))));
      const candidates = pool
        .filter((p) => Geo.dist(ideal, p) <= extendedReach + EPS && isClearSpot(p, pts, rule, ruleSet, roomType, roomPlacedByCat, beds, blockedPolys))
        .sort((a, b) => {
          const wellSpacedA = minOtherDist(a) >= 550 ? 0 : 1;
          const wellSpacedB = minOtherDist(b) >= 550 ? 0 : 1;
          return wellSpacedA - wellSpacedB || Geo.dist(ideal, a) - Geo.dist(ideal, b);
        });
      if (candidates.length > 0) {
        return { point: candidates[0], shifted: true, clear: true };
      }
    }

    // 2. Try straight shifts along room's primary axes (U and V) before diagonal circles
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const li = toLocal(ideal);
    const step = snapGridMm > 0 ? snapGridMm : 100;
    const axisRings = Math.ceil(extendedReach / step);
    const rings = Math.ceil(maxShift / step);
    for (let r = 1; r <= axisRings; r++) {
      const d = r * step;
      for (const candL of [
        { x: li.x + d, y: li.y },
        { x: li.x - d, y: li.y },
        { x: li.x, y: li.y + d },
        { x: li.x, y: li.y - d }
      ]) {
        const cand = snap(toWorld(candL));
        if (isClearSpot(cand, pts, rule, ruleSet, roomType, roomPlacedByCat, beds, blockedPolys)) {
          return { point: cand, shifted: true, clear: true };
        }
      }
    }

    // 3. Spiral fallback
    let bestPt = null;
    let bestDist = Infinity;
    for (let r = 1; r <= rings; r++) {
      const rad = r * step;
      const numAngles = Math.max(8, Math.round((2 * Math.PI * rad) / step));
      for (let a = 0; a < numAngles; a++) {
        const ang = (2 * Math.PI * a) / numAngles;
        const cand = Geo.roundPt(snap({ x: ideal.x + rad * Math.cos(ang), y: ideal.y + rad * Math.sin(ang) }));
        const d = Geo.dist(ideal, cand);
        if (d > maxShift + EPS || d >= bestDist) continue;
        if (isClearSpot(cand, pts, rule, ruleSet, roomType, roomPlacedByCat, beds, blockedPolys)) {
          bestDist = d;
          bestPt = cand;
        }
      }
      if (bestPt) break;
    }

    // 4. Whole-room grid fallback
    const roomB = Geo.bounds(pts);
    let bestAny = null;
    let bestAnyDist = Infinity;
    const scanStep = snapGridMm > 0 ? snapGridMm : 150;
    for (let y = roomB.minY + rule.wallOffsetMm; y <= roomB.maxY - rule.wallOffsetMm; y += scanStep) {
      for (let x = roomB.minX + rule.wallOffsetMm; x <= roomB.maxX - rule.wallOffsetMm; x += scanStep) {
        const cand = Geo.roundPt(snap({ x, y }));
        if (!isClearSpot(cand, pts, rule, ruleSet, roomType, roomPlacedByCat, beds, blockedPolys)) continue;
        const d = Geo.dist(ideal, cand);
        if (d < bestAnyDist) {
          bestAnyDist = d;
          bestAny = cand;
        }
      }
    }
    if (bestAny) return { point: bestAny, shifted: true, clear: true };

    if (bestPt) return { point: bestPt, shifted: true, clear: true };
    return { point: Geo.roundPt(ideal), shifted: false, clear: false };
  }

  // In compact rooms (<= 6 m2, e.g. Utility cupboard), spread non-light services to opposing clear corners
  // when centred placement caused a clearance conflict (e.g. 1000 mm Detector <-> Diffuser).
  function spreadCompactRoomServices(pts, match, ruleSet, activeCats, roomBeds, existingLights, ceilingMm, snapGridMm, nextIdRef) {
    const snap = (p) => {
      if (!snapGridMm || snapGridMm <= 0) return p;
      return {
        x: Math.round(p.x / snapGridMm) * snapGridMm,
        y: Math.round(p.y / snapGridMm) * snapGridMm
      };
    };
    const samples = [...new Map(samplePointsInRoom(pts, 100).map(snap).map((p) => {
      const point = Geo.roundPt(p);
      return [`${point.x},${point.y}`, point];
    })).values()];
    const angle = Geo.axisAngle(pts);
    const { toLocal } = makeTransform(angle);
    const lPts = pts.map(toLocal);
    const midU = (Math.min(...lPts.map((p) => p.x)) + Math.max(...lPts.map((p) => p.x))) / 2;
    const midV = (Math.min(...lPts.map((p) => p.y)) + Math.max(...lPts.map((p) => p.y))) / 2;
    const placedByCat = { Lights: existingLights.slice(), Diffusers: [], Sprinklers: [], Detectors: [] };
    const out = [];
    const order = [RcpCategory.Diffusers, RcpCategory.Detectors, RcpCategory.Sprinklers];

    for (const category of order) {
      if (!activeCats.includes(category)) continue;
      const rule = match.ruleFor(category);
      if (!rule || rule.pattern === PlacementPattern.None) continue;
      const count = rule.maxPerRoom > 0 ? Math.min(1, rule.maxPerRoom) : 1;
      for (let k = 0; k < count; k++) {
        const legal = samples.filter((p) => isClearSpot(p, pts, rule, ruleSet, match.roomType, placedByCat, roomBeds));
        if (legal.length === 0) continue;
        const others = [
          ...placedByCat.Diffusers,
          ...placedByCat.Detectors,
          ...placedByCat.Sprinklers
        ];
        // Prefer room centerlines (midU / midV) over random corners, while keeping services clear of each other
        let pick = legal[0];
        let bestScore = -Infinity;
        for (const c of legal) {
          const lc = toLocal(c);
          const onAxis = Math.abs(lc.x - midU) <= 80 || Math.abs(lc.y - midV) <= 80 ? 1500 : 0;
          const minOther = others.length === 0 ? 0 : Math.min(...others.map((o) => Geo.dist(c, o)));
          const minLight = placedByCat.Lights.length === 0 ? 0 : Math.min(...placedByCat.Lights.map((l) => Geo.dist(c, l)));
          const score = onAxis + minOther * 1.5 + minLight * 0.4;
          if (score > bestScore) {
            bestScore = score;
            pick = c;
          }
        }
        const pt = Geo.roundPt(pick);
        placedByCat[category].push(pt);
        out.push({
          id: `fx_${nextIdRef.val++}`,
          category,
          lightingStyle: '',
          familyHint: rule.family || '',
          fittingSizeMm: rule.fittingSizeMm,
          coverageRadiusMm: rule.coverageRadiusMm,
          point: pt,
          ideal: pt,
          shiftMm: 0,
          axisAngle: Geo.axisAngle(pts),
          ceilingMm,
          byHand: false,
          unplacedWarning: false
        });
      }
    }
    return out;
  }

  function generateLayout(rooms, beds, ruleSet, options = {}) {
    const activeCats = options.activeCategories || RcpCategory.PlacementOrder;
    const snapGridMm = options.snapGridMm || 0;
    const ceilingMm = options.ceilingMm || 2600;
    const specMode = options.specMode || 'standard';
    const { ApartmentSpecs } = CrediffRcp.Rules;
    const fixtures = [];
    const roomResults = [];
    const unplacedFixtures = new Map();
    let nextId = 1;

    // Identify main (largest) bedroom for BTR Media Plate Type 2 vs Type 3
    let mainBedroomId = null;
    let maxBedArea = -1;
    for (const room of rooms) {
      const m = ruleSet.match(room, beds, Geo);
      const a = Geo.areaM2(room.polygonMm);
      if (m.roomType === 'Bedroom' && a > maxBedArea) {
        maxBedArea = a;
        mainBedroomId = room.id;
      }
    }

    for (const room of rooms) {
      const pts = room.polygonMm;
      const areaM2 = Geo.areaM2(pts);
      // Exclude smaller enclosed rooms if a circulation box (like an AI-drawn Hallway) overlaps them
      const blockedPolys = rooms
        .filter((o) => o.id !== room.id && !o.skipped && Geo.areaM2(o.polygonMm) < areaM2 - 0.1)
        .map((o) => o.polygonMm)
        .filter((op) => samplePointsInRoom(op, 400).some((p) => Geo.pointInPolygon(p, pts)));
      let effectiveAreaM2 = areaM2;
      if (blockedPolys.length > 0) {
        const samples = samplePointsInRoom(pts, 350);
        if (samples.length > 0) {
          const freeCount = samples.filter((p) => !blockedPolys.some((bp) => Geo.pointInPolygon(p, bp))).length;
          effectiveAreaM2 = Math.max(0.5, areaM2 * (freeCount / samples.length));
        }
      }
      const roomBeds = beds.filter((b) => Geo.pointInPolygon(b.centre, pts));
      const match = ruleSet.match(room, beds, Geo);
      const isWetRoom = WET_ROOM_TYPES.includes(match.roomType);
      // In bathrooms/wet rooms, floor tiles and sanitary outlines are on the floor, not ceiling obstacles:
      // keep the extract diffuser centred on the ceiling rather than bumped by CAD tile lines
      currentWallTest = isWetRoom ? null : roomWallTest(pts, options.isOnWall);
      currentGapMm = MIN_ANY_GAP_MM;
      currentSnapMm = snapGridMm;
      const rb = Geo.bounds(pts);
      currentNeighbours = fixtures
        .filter((f) => f.roomId !== room.id)
        .filter((f) => f.point.x >= rb.minX - 1200 && f.point.x <= rb.maxX + 1200 && f.point.y >= rb.minY - 1200 && f.point.y <= rb.maxY + 1200)
        .map((f) => ({ category: f.category, point: f.point }));
      const axisAngle = Geo.axisAngle(pts);
      const isMainBedroom = room.id === mainBedroomId;
      const specNotes = ApartmentSpecs ? ApartmentSpecs.roomNotes(specMode, match.roomType, room.name, isMainBedroom) : [];

      const roomPlacedByCat = {
        Lights: [],
        Diffusers: [],
        Sprinklers: [],
        Detectors: []
      };
      const roomFixtures = [];
      const expectedByCat = new Map();
      let hasUnplacedMep = false;

      if (!room.skipped && match.kind !== MatchKind.None) {
        for (const category of RcpCategory.PlacementOrder) {
          if (!activeCats.includes(category)) continue;
          const rule = match.ruleFor(category);
          if (!rule || rule.pattern === PlacementPattern.None) continue;
          // Bathrooms / WCs / En-suites / pods never get ceiling lights (only Extract Diffuser)
          if (category === RcpCategory.Lights && WET_ROOM_TYPES.includes(match.roomType)) continue;

          const roomLights = roomPlacedByCat.Lights;
          const lightLines = category !== RcpCategory.Lights && roomLights.length >= 2 ? buildLightLines(roomLights, axisAngle) : null;
          let ideals = idealPositions(pts, rule, roomBeds, match, roomLights, effectiveAreaM2, blockedPolys);
          if (category === RcpCategory.Lights) {
            ideals = linesOffWalls(pts, rule, ideals, roomBeds);
            // Bedroom: never put a downlight in line with the pillows (over the bed head or behind the headboard).
            // Use the symmetric layout around the bed instead: one pair beside the bed, one pair past the foot.
            if (roomBeds.length === 1 && ideals.some((p) => inBedHeadZone(roomBeds[0], pts, p))) {
              const around = aroundBedPositions(pts, rule, roomBeds);
              if (around && around.length >= Math.min(4, ideals.length) && !around.some((p) => inBedHeadZone(roomBeds[0], pts, p))) {
                ideals = around;
              }
            }
          }
          const isBedroomRoom = roomBeds.length > 0 || match.isBedroom;
          if (snapGridMm > 0 && !isBedroomRoom) {
            ideals = snapWholeLines(ideals, pts, rule, snapGridMm);
          }

          const eligibleIdeals = ideals.filter((ideal) => !blockedPolys.some((bp) => Geo.pointInPolygon(ideal, bp)));
          const desiredCount = eligibleIdeals.length || (ideals.length === 0 ? 1 : 0);
          const expected = Math.min(desiredCount, rule.maxPerRoom > 0 ? rule.maxPerRoom : Infinity);
          expectedByCat.set(category, expected);

          for (const ideal of ideals) {
            if (rule.maxPerRoom > 0 && roomPlacedByCat[category].length >= rule.maxPerRoom) break;
            // Drop ideals whose grid location sits inside an overlapping sub-room rather than shifting them awkwardly into adjacent aisles
            if (blockedPolys.some((bp) => Geo.pointInPolygon(ideal, bp))) continue;
            let placed = null;
            if (category !== RcpCategory.Lights) {
              const roomDiag = Math.hypot(rb.maxX - rb.minX, rb.maxY - rb.minY);
              const reach = expected <= 1 ? roomDiag : Math.max(rule.maxShiftMm * 2, 1500);
              let spot = findBestServiceSpot(ideal, pts, rule, ruleSet, match.roomType, roomPlacedByCat, roomBeds, snapGridMm, lightLines, blockedPolys, reach);
              if (!spot) {
                // Cramped room: keep every rule from the rules table but drop the extra symbol gap
                currentGapMm = 0;
                spot = findBestServiceSpot(ideal, pts, rule, ruleSet, match.roomType, roomPlacedByCat, roomBeds, snapGridMm, lightLines, blockedPolys, reach);
                currentGapMm = MIN_ANY_GAP_MM;
              }
              if (spot) placed = { point: spot, shifted: Geo.dist(spot, ideal) > 1, clear: true };
            }
            if (!placed) placed = findNearestClearSpot(
              ideal,
              pts,
              rule,
              ruleSet,
              match.roomType,
              roomPlacedByCat,
              roomBeds,
              snapGridMm,
              lightLines,
              blockedPolys
            );
            if (blockedPolys.some((bp) => Geo.pointInPolygon(placed.point, bp))) continue;
            if (!placed.clear) {
              continue;
            }
            roomPlacedByCat[category].push(placed.point);
            const lightingStyle =
              category === RcpCategory.Lights && ApartmentSpecs
                ? ApartmentSpecs.lightingType(specMode, match.roomType, rule.fittingSizeMm)
                : '';
            const fx = {
              id: `fx_${nextId++}`,
              roomId: room.id,
              roomName: room.name || room.id,
              roomType: match.roomType,
              category,
              lightingStyle,
              familyHint: rule.family || '',
              fittingSizeMm: rule.fittingSizeMm,
              coverageRadiusMm: rule.coverageRadiusMm,
              point: placed.point,
              ideal,
              shiftMm: Math.round(Geo.dist(placed.point, ideal)),
              axisAngle,
              ceilingMm,
              byHand: false,
              unplacedWarning: !placed.clear
            };
            roomFixtures.push(fx);
            fixtures.push(fx);
          }
          if (category === RcpCategory.Lights && roomPlacedByCat.Lights.length >= 2) {
            const lightFx = roomFixtures.filter((f) => f.category === RcpCategory.Lights);
            let straight = straightenLights(pts, rule, ruleSet, match.roomType, lightFx.map((f) => f.point), roomBeds, snapGridMm, blockedPolys);
            straight = equalizeLightGaps(pts, rule, ruleSet, match.roomType, straight, roomBeds, snapGridMm, blockedPolys);
            lightFx.forEach((f, i) => {
              f.point = straight[i];
              f.shiftMm = Math.round(Geo.dist(f.point, f.ideal));
            });
            roomPlacedByCat.Lights = straight.slice();
          }
          if (
            category !== RcpCategory.Lights &&
            roomFixtures.filter((f) => f.category === category).length < expected
          ) {
            hasUnplacedMep = true;
          }
        }

        // Re-place all services of the room together on the light grid points when that gives a cleaner layout
        if (!hasUnplacedMep) {
          const lightPts = roomFixtures.filter((f) => f.category === RcpCategory.Lights).map((f) => f.point);
          const services = roomFixtures.filter((f) => f.category !== RcpCategory.Lights);
          const refined = refineServicesOnLattice(pts, lightPts, services, match, ruleSet, roomBeds, snapGridMm, blockedPolys,
            Math.hypot(rb.maxX - rb.minX, rb.maxY - rb.minY));
          if (refined) {
            services.forEach((f, i) => {
              f.point = refined[i];
              f.shiftMm = Math.round(Geo.dist(f.point, f.ideal));
            });
            for (const cat of RcpCategory.PlacementOrder) {
              roomPlacedByCat[cat] = roomFixtures.filter((f) => f.category === cat).map((f) => f.point);
            }
          }
        }

        // Narrow/compact room with bunched fittings: set them out evenly on the long centre line
        if (!hasUnplacedMep) {
          const line = spreadAlongCentreLine(pts, roomFixtures, match, ruleSet, roomBeds, snapGridMm, blockedPolys);
          if (line) {
            roomFixtures.forEach((fx, i) => {
              fx.point = line[i];
              fx.ideal = line[i];
              fx.shiftMm = 0;
            });
            for (const cat of RcpCategory.PlacementOrder) {
              roomPlacedByCat[cat] = roomFixtures.filter((f) => f.category === cat).map((f) => f.point);
            }
          }
        }

        // If a compact room (<= 6 m2 like Utility) had any unplaced clearance conflict, re-spread MEP services cleanly
        if (
          areaM2 <= 6.0 &&
          hasUnplacedMep
        ) {
          const lightOnly = roomFixtures.filter((f) => f.category === RcpCategory.Lights);
          const idRef = { val: nextId };
          const spreadMep = spreadCompactRoomServices(
            pts,
            match,
            ruleSet,
            activeCats,
            roomBeds,
            lightOnly.map((f) => f.point),
            ceilingMm,
            snapGridMm,
            idRef
          );
          if (spreadMep.length >= roomFixtures.filter((f) => f.category !== RcpCategory.Lights).length) {
            nextId = idRef.val;
            for (const f of roomFixtures) {
              if (f.category !== RcpCategory.Lights) {
                const idx = fixtures.indexOf(f);
                if (idx >= 0) fixtures.splice(idx, 1);
              }
            }
            const keptLights = lightOnly;
            roomFixtures.length = 0;
            roomFixtures.push(...keptLights);
            for (const sf of spreadMep) {
              sf.roomId = room.id;
              sf.roomName = room.name || room.id;
              sf.roomType = match.roomType;
              roomFixtures.push(sf);
              fixtures.push(sf);
            }
          }
        }
      }

      for (const [category, expected] of expectedByCat) {
        const placedCount = roomFixtures.filter((f) => f.category === category).length;
        const missingCount = expected - placedCount;
        const key = `${room.id}:${category}`;
        if (missingCount > 0) {
          unplacedFixtures.set(key, {
            roomId: room.id,
            roomName: room.name || room.id,
            category,
            missingCount,
            placedCount
          });
        } else {
          unplacedFixtures.delete(key);
        }
      }

      roomResults.push({
        roomId: room.id,
        roomName: room.name || room.id,
        areaM2,
        match,
        specNotes,
        leftOut: match.leftOut || [],
        fixtures: roomFixtures
      });
    }

    // Final pass: no lights inside wet rooms (Bathroom / En-suite / WC / Pod), even if a Hallway box overlaps them
    const wetPolys = roomResults
      .filter((rr) => WET_ROOM_TYPES.includes(rr.match.roomType))
      .map((rr) => rooms.find((r) => r.id === rr.roomId))
      .filter(Boolean)
      .map((r) => r.polygonMm);
    if (wetPolys.length > 0) {
      const inWet = (f) => f.category === RcpCategory.Lights && wetPolys.some((wp) => Geo.pointInPolygon(f.point, wp));
      for (let i = fixtures.length - 1; i >= 0; i--) if (inWet(fixtures[i])) fixtures.splice(i, 1);
      for (const rr of roomResults) rr.fixtures = rr.fixtures.filter((f) => !inWet(f));
    }

    currentWallTest = null;
    currentNeighbours = [];
    currentGapMm = 0;
    currentSnapMm = 0;
    const issues = checkLayout(rooms, beds, fixtures, ruleSet, options.isOnWall);
    for (const unplaced of unplacedFixtures.values()) {
      const count = unplaced.missingCount || 1;
      const noun = count === 1
        ? RcpCategory.singular(unplaced.category).toLowerCase()
        : unplaced.category.toLowerCase();
      const placed = unplaced.placedCount ? ` (${unplaced.placedCount} placed)` : '';
      issues.push({
        severity: 'Warning',
        kind: 'Unplaced',
        ...unplaced,
        message: `Could not place ${count} ${noun}${placed} because the required wall, fitting and bed clearances could not be maintained. Check the detected room outline and bed.`
      });
    }
    return { roomResults, fixtures, issues };
  }

  function roomWallTest(pts, isOnWall) {
    if (typeof isOnWall !== 'function') return null;
    const probe = samplePointsInRoom(pts, 300);
    const hit = probe.filter((p) => isOnWall(p)).length;
    return probe.length > 0 && hit / probe.length < 0.45 ? isOnWall : null;
  }

  function checkLayout(rooms, beds, fixtures, ruleSet, isOnWall) {
    const issues = [];

    for (const room of rooms) {
      const pts = room.polygonMm;
      const areaM2 = Geo.areaM2(pts);
      const match = ruleSet.match(room, beds, Geo);
      const roomFix = fixtures.filter((f) => f.roomId === room.id);
      const roomBeds = beds.filter((b) => Geo.pointInPolygon(b.centre, pts));
      const wallTest = WET_ROOM_TYPES.includes(match.roomType) ? null : roomWallTest(pts, isOnWall);

      if (room.skipped) continue;
      if (match.kind === MatchKind.None) {
        issues.push({
          severity: 'Warning',
          kind: 'Room',
          roomId: room.id,
          roomName: room.name || room.id,
          category: '',
          message: `"${room.name || 'Unnamed Room'}" did not match any rule type. Set its Room Type manually.`
        });
        continue;
      }

      for (let i = 0; i < roomFix.length; i++) {
        const a = roomFix[i];
        const rule = match.ruleFor(a.category);
        if (rule) {
          const wallDist = Geo.distanceToEdge(a.point, pts);
          if (wallDist < rule.wallOffsetMm - WALL_EPS) {
            issues.push({
              severity: rule.isLifeSafety ? 'Error' : 'Warning',
              kind: 'Wall',
              roomId: room.id,
              roomName: room.name || room.id,
              category: a.category,
              fixtureId: a.id,
              message: `${RcpCategory.singular(a.category)} is ${Math.round(wallDist)} mm from wall (min ${rule.wallOffsetMm} mm).`
            });
          }
        }

        if (wallTest && wallTest(a.point)) {
          issues.push({
            severity: 'Warning',
            kind: 'Wall',
            roomId: room.id,
            roomName: room.name || room.id,
            category: a.category,
            fixtureId: a.id,
            message: `${RcpCategory.singular(a.category)} sits on a wall line in the drawing.`
          });
        }

        const bedClearance = bedClearMm(a);
        if (roomBeds.some((b) => pointOverBed(b, a.point, a.category, bedClearance))) {
          issues.push({
            severity: 'Warning',
            kind: 'Bed',
            roomId: room.id,
            roomName: room.name || room.id,
            category: a.category,
            fixtureId: a.id,
            message: `${RcpCategory.singular(a.category)} is within ${bedClearance} mm of the bed.`
          });
        }

        for (let j = i + 1; j < roomFix.length; j++) {
          const b = roomFix[j];
          const d = Geo.dist(a.point, b.point);
          if (a.category === b.category && rule && rule.minSpacingMm > 0 && d < rule.minSpacingMm - EPS) {
            issues.push({
              severity: 'Warning',
              kind: 'Spacing',
              roomId: room.id,
              roomName: room.name || room.id,
              category: a.category,
              fixtureId: a.id,
              message: `Two ${a.category.toLowerCase()} are ${Math.round(d)} mm apart (min ${rule.minSpacingMm} mm).`
            });
          }
          if (a.category !== b.category) {
            const cRow = ruleSet.clearanceRow(a.category, b.category, match.roomType);
            if (!cRow && d < MIN_ANY_GAP_MM - EPS) {
              issues.push({
                severity: 'Warning',
                kind: 'Overlap',
                roomId: room.id,
                roomName: room.name || room.id,
                category: a.category,
                fixtureId: a.id,
                message: `${RcpCategory.singular(a.category)} and ${RcpCategory.singular(b.category)} are only ${Math.round(d)} mm apart, so their symbols overlap (keep at least ${MIN_ANY_GAP_MM} mm).`
              });
            }
            if (cRow && d < cRow.minDistanceMm - EPS) {
              issues.push({
                severity: 'Error',
                kind: 'Clash',
                roomId: room.id,
                roomName: room.name || room.id,
                category: a.category,
                fixtureId: a.id,
                message: `${a.category} ↔ ${b.category}: ${Math.round(d)} mm apart (need ${cRow.minDistanceMm} mm${cRow.reason ? ' — ' + cRow.reason : ''}).`
              });
            }
          }
        }
      }

      const lightRule = match.ruleFor(RcpCategory.Lights);
      if (lightRule && lightRule.targetLux > 0) {
        const need = lightRule.lightsForLux(areaM2);
        const have = roomFix.filter((f) => f.category === RcpCategory.Lights).length;
        if (have === 0 && need > 0) {
          issues.push({
            severity: 'Warning',
            kind: 'Count',
            roomId: room.id,
            roomName: room.name || room.id,
            category: RcpCategory.Lights,
            message: `No lights could be placed (${areaM2.toFixed(1)} m² needs ~${need}). Check room size or wall clearances.`
          });
        }
      }
    }

    // Fittings of different rooms on top of each other (usually overlapping room outlines)
    const roomName = new Map(rooms.map((r) => [r.id, r.name || r.id]));
    const sorted = fixtures.filter((f) => f.roomId != null).slice().sort((p, q) => p.point.x - q.point.x);
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      for (let j = i + 1; j < sorted.length && sorted[j].point.x - a.point.x < MIN_ANY_GAP_MM; j++) {
        const b = sorted[j];
        if (a.roomId === b.roomId) continue;
        const d = Geo.dist(a.point, b.point);
        if (d >= MIN_ANY_GAP_MM - EPS) continue;
        issues.push({
          severity: 'Warning',
          kind: 'Overlap',
          roomId: a.roomId,
          roomName: roomName.get(a.roomId) || a.roomId,
          category: a.category,
          fixtureId: a.id,
          message: `${RcpCategory.singular(a.category)} is ${Math.round(d)} mm from a ${RcpCategory.singular(b.category)} of "${roomName.get(b.roomId) || b.roomId}". Check that the room outlines do not overlap.`
        });
      }
    }

    return issues;
  }

  // ---------- Real scale from the room areas written on the drawing ----------
  // Every number with an area unit in a text: "24.2 m²", "24,2m2", "12.5 sq m", "260 sq ft" -> m2
  function parseAreaLabelsM2(text) {
    const out = [];
    const t = String(text || '');
    const m2 = /(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:m²|m2|m\^2|sq\.?\s*m(?:etres?|eters?)?\b|sqm\b)/gi;
    const ft2 = /(\d{1,5}(?:[.,]\d{1,2})?)\s*(?:ft²|ft2|sq\.?\s*ft\b|sqft\b|sf\b)/gi;
    let m;
    while ((m = m2.exec(t))) out.push(Number(m[1].replace(',', '.')));
    while ((m = ft2.exec(t))) out.push(Number(m[1].replace(',', '.')) * 0.092903);
    return out.filter((v) => v >= 0.5 && v <= 2000);
  }

  // samples: [{ areaPx, labelsM2: [..] }] (room outline area in plan px2 and the areas written inside it).
  // Each label gives mm/px = sqrt(m2 * 1e6 / areaPx). Returns the agreed scale, or null when the drawing has
  // no area labels or they disagree. One room alone is accepted only when nothing else is known (single: true).
  function scaleFromAreaLabels(samples) {
    const perRoom = [];
    for (const s of samples || []) {
      if (!(s.areaPx > 0)) continue;
      const ests = (s.labelsM2 || []).filter((a) => a > 0).map((a) => Math.sqrt((a * 1e6) / s.areaPx));
      if (ests.length) perRoom.push(ests);
    }
    if (perRoom.length === 0) return null;
    const all = perRoom.flat().sort((a, b) => a - b);
    // Pick the estimate that the most rooms agree with (within 6 %)
    let best = null;
    for (const c of all) {
      const agree = perRoom.map((ests) => ests.find((e) => Math.abs(e / c - 1) <= 0.06)).filter((e) => e != null);
      if (!best || agree.length > best.agree.length) best = { agree };
    }
    const n = best.agree.length;
    if (perRoom.length >= 2 && n < 2) return null; // labels contradict each other: do not trust them
    if (perRoom.length >= 3 && n < Math.ceil(perRoom.length / 2)) return null;
    const sorted = best.agree.slice().sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const mmPerPx = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return { mmPerPx, rooms: n, roomsWithLabels: perRoom.length, single: n === 1 };
  }

  CrediffRcp.Planner = {
    Geo,
    parseAreaLabelsM2,
    scaleFromAreaLabels,
    generateLayout,
    checkLayout,
    pointOverBed
  };
})(window);
