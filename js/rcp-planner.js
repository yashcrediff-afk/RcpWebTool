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
  // Set per room by generateLayout: true when a point sits on (or too close to) a wall line drawn on the plan
  let currentWallTest = null;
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
    return Math.max(75, Math.round(sz * 0.5));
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
    const flipU = spaceBeforeHead > spaceAfterFoot + 150;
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

    for (const marginMm of [160, 75]) {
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
          const cost = ptsL.reduce((s, p, i) => s + Math.hypot(p.x - origL[i].x, p.y - origL[i].y), 0);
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

  function freeFloorGrid(pts, rule, beds, count) {
    if (count < 2 || !beds || beds.length === 0) return null;
    const angle = Geo.axisAngle(pts);
    const { toLocal, toWorld } = makeTransform(angle);
    const rL = pts.map(toLocal);
    const bL = beds.flatMap(bedCorners).map(toLocal);
    const u0 = Math.min(...rL.map((p) => p.x)), u1 = Math.max(...rL.map((p) => p.x));
    const v0 = Math.min(...rL.map((p) => p.y)), v1 = Math.max(...rL.map((p) => p.y));
    const bu0 = Math.min(...bL.map((p) => p.x)) - 100, bu1 = Math.max(...bL.map((p) => p.x)) + 100;
    const bv0 = Math.min(...bL.map((p) => p.y)) - 100, bv1 = Math.max(...bL.map((p) => p.y)) + 100;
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
      !beds.some((b) => pointOverBed(b, w, rule.category, 80));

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
        if (category === RcpCategory.Diffusers) return [colA, colB, rowFirst, rowLast];
        if (category === RcpCategory.Detectors) return [rowFirst, rowLast, colB, colA];
        if (category === RcpCategory.Sprinklers) return [rowLast, rowFirst, colB, colA];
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

            // When a cutout (e.g. Terrace/Riser) makes decomposeZones orphan >20% of a non-corridor room,
            // span one unified rectilinear bounding grid across all open bays around the cutout
            let builtCutoutGrid = false;
            if (!isNarrowCorridor && !isBedRoom && total / Math.max(areaM2, 0.1) < 0.80) {
              const fullZ = { u0: minU, v0: minV, u1: maxU, v1: maxV, width: maxU - minU, depth: maxV - minV };
              const baseN = Math.max(capTarget, centredLine(minU, maxU, rule).length * centredLine(minV, maxV, rule).length);
              let bestPts = [];
              for (let tryN = baseN; tryN <= Math.min(maxCap, baseN + 4); tryN++) {
                const [nu, nv] = gridFor(tryN, fullZ, rule, maxCap);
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
                if (bestPts.length >= capTarget && vs.length >= 2) break;
              }
              if (bestPts.length >= Math.max(3, capTarget)) {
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
    return true;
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
    const samples = samplePointsInRoom(pts, 100);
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
    const unplacedSprinklerRooms = new Map();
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
      // Keep fittings off wall lines drawn inside the room (nibs, recesses, partitions). If most of the room
      // reads as wall (e.g. heavy hatching), ignore the drawing for this room rather than pushing everything out.
      currentWallTest = roomWallTest(pts, options.isOnWall);
      const roomBeds = beds.filter((b) => Geo.pointInPolygon(b.centre, pts));
      const match = ruleSet.match(room, beds, Geo);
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
          }
          const isBedroomRoom = roomBeds.length > 0 || match.isBedroom;
          if (snapGridMm > 0 && !isBedroomRoom) {
            ideals = snapWholeLines(ideals, pts, rule, snapGridMm);
          }

          for (const ideal of ideals) {
            if (rule.maxPerRoom > 0 && roomPlacedByCat[category].length >= rule.maxPerRoom) break;
            // Drop ideals whose grid location sits inside an overlapping sub-room rather than shifting them awkwardly into adjacent aisles
            if (blockedPolys.some((bp) => Geo.pointInPolygon(ideal, bp))) continue;
            const placed = findNearestClearSpot(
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
            if (!placed.clear && category === RcpCategory.Sprinklers) {
              unplacedSprinklerRooms.set(room.id, {
                roomId: room.id,
                roomName: room.name || room.id
              });
              continue;
            }
            // Avoid stamping an unplaceable red error fitting in a narrow notch when valid fittings already exist
            if (!placed.clear && roomPlacedByCat[category].length >= 1) continue;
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
        }

        // If a compact room (<= 6 m2 like Utility) had any unplaced clearance conflict, re-spread MEP services cleanly
        if (areaM2 <= 6.0 && roomFixtures.some((f) => f.unplacedWarning && f.category !== RcpCategory.Lights)) {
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

    const issues = checkLayout(rooms, beds, fixtures, ruleSet, options.isOnWall);
    for (const room of unplacedSprinklerRooms.values()) {
      if (fixtures.some((fx) => fx.roomId === room.roomId && fx.category === RcpCategory.Sprinklers)) continue;
      issues.push({
        severity: 'Warning',
        kind: 'Unplaced',
        ...room,
        category: RcpCategory.Sprinklers,
        message: 'No sprinkler was placed because the required clearance could not be maintained.'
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
      const wallTest = roomWallTest(pts, isOnWall);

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

        if (roomBeds.some((b) => pointOverBed(b, a.point, a.category, Math.max(45, Math.round((a.fittingSizeMm || 150) * 0.35))))) {
          issues.push({
            severity: 'Warning',
            kind: 'Bed',
            roomId: room.id,
            roomName: room.name || room.id,
            category: a.category,
            fixtureId: a.id,
            message: `${RcpCategory.singular(a.category)} overlaps the bed.`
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

    return issues;
  }

  CrediffRcp.Planner = {
    Geo,
    generateLayout,
    checkLayout,
    pointOverBed
  };
})(window);
