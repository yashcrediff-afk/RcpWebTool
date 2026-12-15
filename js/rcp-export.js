(function (global) {
  'use strict';

  const CrediffRcp = (global.CrediffRcp = global.CrediffRcp || {});

  const CATEGORY_STYLES = {
    Lights: {
      color: '#f59e0b',
      fill: 'rgba(245, 158, 11, 0.22)',
      stroke: '#d97706',
      pdfRgb: [0.92, 0.58, 0.04],
      label: 'Light'
    },
    Diffusers: {
      color: '#0ea5e9',
      fill: 'rgba(14, 165, 233, 0.22)',
      stroke: '#0284c7',
      pdfRgb: [0.02, 0.56, 0.84],
      label: 'Diffuser'
    },
    Sprinklers: {
      color: '#ef4444',
      fill: 'rgba(239, 68, 68, 0.20)',
      stroke: '#dc2626',
      pdfRgb: [0.86, 0.16, 0.16],
      label: 'Sprinkler'
    },
    Detectors: {
      color: '#10b981',
      fill: 'rgba(16, 185, 129, 0.20)',
      stroke: '#059669',
      pdfRgb: [0.04, 0.65, 0.45],
      label: 'Detector'
    }
  };

  function drawFixtureCanvas(ctx, fx, pxPerMm, options = {}) {
    const st = CATEGORY_STYLES[fx.category] || CATEGORY_STYLES.Lights;
    const x = fx.point.x * pxPerMm;
    const y = fx.point.y * pxPerMm;
    const sizePx = options.fixedSizePx || Math.max(10, Math.min(44, (fx.fittingSizeMm || 150) * pxPerMm));
    const r = sizePx / 2;
    const zoom = options.zoom || 1;
    const lw = Math.max(1.2, 1.8 / zoom);

    ctx.save();
    if (options.showCoverage && fx.coverageRadiusMm > 0) {
      ctx.beginPath();
      ctx.arc(x, y, fx.coverageRadiusMm * pxPerMm, 0, Math.PI * 2);
      ctx.strokeStyle = st.color;
      ctx.globalAlpha = 0.28;
      ctx.setLineDash([6 / zoom, 5 / zoom]);
      ctx.lineWidth = 1.2 / zoom;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    ctx.translate(x, y);
    ctx.rotate(fx.axisAngle || 0);

    if (options.selected) {
      ctx.beginPath();
      ctx.arc(0, 0, r + 6 / zoom, 0, Math.PI * 2);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.2 / zoom;
      ctx.stroke();
    }

    ctx.strokeStyle = st.stroke;
    ctx.fillStyle = st.fill;
    ctx.lineWidth = lw;

    if (fx.category === 'Lights') {
      if (fx.lightingStyle === 'Panel' || (fx.fittingSizeMm || 150) >= 450) {
        ctx.fillRect(-r, -r, sizePx, sizePx);
        ctx.strokeRect(-r, -r, sizePx, sizePx);
        ctx.beginPath();
        ctx.moveTo(-r, -r); ctx.lineTo(r, r);
        ctx.moveTo(r, -r); ctx.lineTo(-r, r);
        ctx.stroke();
      } else if (fx.lightingStyle === 'Pendant') {
        // Pendant symbol: outer circle + inner circle + center dot
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.52, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, Math.max(1.5, r * 0.18), 0, Math.PI * 2);
        ctx.fillStyle = st.stroke;
        ctx.fill();
      } else {
        // Recessed downlight: circle + cross
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-r * 0.65, -r * 0.65); ctx.lineTo(r * 0.65, r * 0.65);
        ctx.moveTo(r * 0.65, -r * 0.65); ctx.lineTo(-r * 0.65, r * 0.65);
        ctx.stroke();
      }
    } else if (fx.category === 'Diffusers') {
      ctx.fillRect(-r, -r, sizePx, sizePx);
      ctx.strokeRect(-r, -r, sizePx, sizePx);
      ctx.beginPath();
      ctx.moveTo(-r, -r); ctx.lineTo(r, r);
      ctx.moveTo(r, -r); ctx.lineTo(-r, r);
      ctx.stroke();
      ctx.rotate(-(fx.axisAngle || 0));
      const tag = (fx.familyHint || '').toLowerCase().includes('extract') ? 'E' : 'S';
      ctx.fillStyle = options.darkLabel ? '#0f172a' : '#e0f2fe';
      ctx.font = `bold ${Math.max(8, Math.round(r * 0.95))}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(tag, 0, 0.5);
    } else if (fx.category === 'Sprinklers') {
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(6, r), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      const s = Math.max(5, r * 0.75);
      ctx.beginPath();
      ctx.moveTo(0, -s);
      ctx.lineTo(s * 0.86, s * 0.55);
      ctx.lineTo(-s * 0.86, s * 0.55);
      ctx.closePath();
      ctx.stroke();
    } else if (fx.category === 'Detectors') {
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(7, r), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.rotate(-(fx.axisAngle || 0));
      const hint = (fx.familyHint || '').toLowerCase();
      const tag = hint.includes('heat') ? 'H' : hint.includes('multi') ? 'M' : 'S';
      ctx.fillStyle = options.darkLabel ? '#065f46' : '#d1fae5';
      ctx.font = `bold ${Math.max(8, Math.round(r * 1.05))}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(tag, 0, 0.5);
    }

    if (fx.unplacedWarning) {
      ctx.rotate(-(fx.axisAngle || 0));
      ctx.beginPath();
      ctx.arc(r, -r, Math.max(4, 5 / zoom), 0, Math.PI * 2);
      ctx.fillStyle = '#ef4444';
      ctx.fill();
    }
    ctx.restore();
  }

  function buildLegendEntries(fixtures, specMode) {
    const counts = {
      Downlight: 0,
      Pendant: 0,
      Panel: 0,
      DiffSupply: 0,
      DiffExtract: 0,
      Sprinklers: 0,
      DetSmoke: 0,
      DetHeat: 0,
      DetMulti: 0
    };
    for (const fx of fixtures) {
      if (fx.category === 'Lights') {
        if (fx.lightingStyle === 'Pendant') counts.Pendant++;
        else if (fx.lightingStyle === 'Panel' || (fx.fittingSizeMm || 150) >= 450) counts.Panel++;
        else counts.Downlight++;
      } else if (fx.category === 'Diffusers') {
        if ((fx.familyHint || '').toLowerCase().includes('extract')) counts.DiffExtract++;
        else counts.DiffSupply++;
      } else if (fx.category === 'Sprinklers') {
        counts.Sprinklers++;
      } else if (fx.category === 'Detectors') {
        const h = (fx.familyHint || '').toLowerCase();
        if (h.includes('heat')) counts.DetHeat++;
        else if (h.includes('multi')) counts.DetMulti++;
        else counts.DetSmoke++;
      }
    }

    const entries = [
      {
        sample: { category: 'Lights', lightingStyle: 'Downlight', fittingSizeMm: 150 },
        title: `Recessed Downlight (${counts.Downlight})`,
        meaning: 'Ceiling downlight placed by lux & spacing rules'
      },
      {
        sample: { category: 'Lights', lightingStyle: 'Pendant', fittingSizeMm: 150 },
        title: `Pendant Light (${counts.Pendant})`,
        meaning: specMode === 'lar' ? 'Ceiling pendant (LAR Block D spec)' : 'Ceiling pendant (Store / LAR spec)'
      },
      {
        sample: { category: 'Lights', lightingStyle: 'Panel', fittingSizeMm: 600 },
        title: `600x600 Panel (${counts.Panel})`,
        meaning: 'Recessed modular luminaire (Office / Plant / Retail)'
      },
      {
        sample: { category: 'Diffusers', familyHint: 'Supply', fittingSizeMm: 200 },
        title: `Supply Diffuser [S] (${counts.DiffSupply})`,
        meaning: 'Fresh air / MVHR ceiling supply grille or valve'
      },
      {
        sample: { category: 'Diffusers', familyHint: 'Extract', fittingSizeMm: 200 },
        title: `Extract Diffuser [E] (${counts.DiffExtract})`,
        meaning: 'Kitchen / Bathroom / Utility mechanical extract'
      },
      {
        sample: { category: 'Sprinklers', fittingSizeMm: 100 },
        title: `Fire Sprinkler (${counts.Sprinklers})`,
        meaning: 'Automatic sprinkler head (BS 9251 / BS EN 12845)'
      },
      {
        sample: { category: 'Detectors', familyHint: 'Smoke', fittingSizeMm: 150 },
        title: `Smoke Detector [S] (${counts.DetSmoke})`,
        meaning: 'Optical smoke alarm (7.5 m reach, BS 5839)'
      },
      {
        sample: { category: 'Detectors', familyHint: 'Heat', fittingSizeMm: 150 },
        title: `Heat Detector [H] (${counts.DetHeat})`,
        meaning: 'Heat alarm for Kitchen / Utility / Bin store (5.3 m)'
      },
      {
        sample: { category: 'Detectors', familyHint: 'Multi', fittingSizeMm: 150 },
        title: `Multi-Sensor [M] (${counts.DetMulti})`,
        meaning: 'Combined smoke/heat sensor for Open-Plan K/D/L'
      }
    ];
    return entries;
  }

  function renderPlanToCanvas({ baseCanvas, rooms, beds, fixtures, roomResults, specMode, mmPerPx, showRooms, showBeds, showCoverage, showLegend }) {
    const pxPerMm = 1 / mmPerPx;
    const legendWidth = showLegend ? 410 : 0;
    const neededLegendH = 390 + (rooms ? rooms.length : 0) * 48;
    const out = document.createElement('canvas');
    out.width = baseCanvas.width + legendWidth;
    out.height = Math.max(baseCanvas.height, showLegend ? Math.max(720, neededLegendH) : baseCanvas.height);
    const ctx = out.getContext('2d');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(baseCanvas, 0, 0);

    if (showRooms) {
      for (const room of rooms) {
        if (!room.polygonMm || room.polygonMm.length < 3) continue;
        ctx.save();
        ctx.beginPath();
        room.polygonMm.forEach((p, idx) => {
          const x = p.x * pxPerMm;
          const y = p.y * pxPerMm;
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.closePath();
        ctx.fillStyle = room.skipped ? 'rgba(100,116,139,0.12)' : 'rgba(56,189,248,0.07)';
        ctx.fill();
        ctx.strokeStyle = room.skipped ? '#64748b' : '#0284c7';
        ctx.lineWidth = 1.6;
        ctx.stroke();

        const b = CrediffRcp.Planner.Geo.bounds(room.polygonMm);
        const area = CrediffRcp.Planner.Geo.areaM2(room.polygonMm);
        const roomW = (b.maxX - b.minX) * pxPerMm;
        ctx.font = '600 11px sans-serif';
        let label = `${room.name || 'Room'} (${area.toFixed(1)} m²)`;
        if (ctx.measureText(label).width > roomW - 12) label = room.name || 'Room';
        const tw = Math.min(roomW - 10, ctx.measureText(label).width);
        const lx = b.minX * pxPerMm + 6;
        const ly = b.minY * pxPerMm + 6;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
        ctx.fillRect(lx, ly, tw + 10, 17);
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, lx + 5, ly + 8.5, Math.max(20, roomW - 14));
        ctx.restore();
      }
    }

    if (showBeds) {
      for (const bed of beds) {
        ctx.save();
        ctx.translate(bed.centre.x * pxPerMm, bed.centre.y * pxPerMm);
        ctx.rotate(bed.angleRad || 0);
        const w = bed.lengthMm * pxPerMm;
        const h = bed.widthMm * pxPerMm;
        ctx.fillStyle = 'rgba(168, 85, 247, 0.14)';
        ctx.strokeStyle = '#9333ea';
        ctx.lineWidth = 1.5;
        ctx.fillRect(-w / 2, -h / 2, w, h);
        ctx.strokeRect(-w / 2, -h / 2, w, h);
        ctx.restore();
      }
    }

    for (const fx of fixtures) {
      drawFixtureCanvas(ctx, fx, pxPerMm, { showCoverage, zoom: 1, darkLabel: true });
    }

    if (showLegend) {
      const lx = baseCanvas.width;
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(lx, 0, legendWidth, out.height);
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(lx, 0);
      ctx.lineTo(lx, out.height);
      ctx.stroke();

      let y = 26;
      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 15px sans-serif';
      ctx.fillText('WHAT EACH SYMBOL MEANS (RCP KEY)', lx + 18, y);
      y += 18;
      const specLabel = CrediffRcp.Rules.ApartmentSpecs?.MODES?.[specMode || 'standard'] || 'Standard UK RCP';
      ctx.fillStyle = '#38bdf8';
      ctx.font = '600 11px sans-serif';
      ctx.fillText(`Spec: ${specLabel}  |  Scale: ${mmPerPx.toFixed(2)} mm/px`, lx + 18, y);
      y += 22;

      const entries = buildLegendEntries(fixtures, specMode);
      for (const item of entries) {
        drawFixtureCanvas(
          ctx,
          { ...item.sample, point: { x: (lx + 30) / pxPerMm, y: y / pxPerMm }, axisAngle: 0 },
          pxPerMm,
          { zoom: 1, fixedSizePx: 18, darkLabel: false }
        );
        ctx.fillStyle = '#f1f5f9';
        ctx.font = 'bold 11px sans-serif';
        ctx.fillText(item.title, lx + 48, y - 2);
        ctx.fillStyle = '#94a3b8';
        ctx.font = '10px sans-serif';
        ctx.fillText(item.meaning, lx + 48, y + 11);
        y += 30;
      }

      y += 8;
      ctx.strokeStyle = '#334155';
      ctx.beginPath();
      ctx.moveTo(lx + 18, y);
      ctx.lineTo(lx + legendWidth - 18, y);
      ctx.stroke();
      y += 18;

      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText('ROOM SCHEDULE & APARTMENT NOTES', lx + 18, y);
      y += 18;

      const rrList = roomResults || [];
      for (let i = 0; i < rooms.length; i++) {
        if (y > out.height - 26) break;
        const r = rooms[i];
        const rr = rrList.find((x) => x.roomId === r.id);
        const rf = fixtures.filter((f) => f.roomId === r.id);
        const area = CrediffRcp.Planner.Geo.areaM2(r.polygonMm).toFixed(1);
        const cL = rf.filter((f) => f.category === 'Lights').length;
        const cD = rf.filter((f) => f.category === 'Diffusers').length;
        const cS = rf.filter((f) => f.category === 'Sprinklers').length;
        const cF = rf.filter((f) => f.category === 'Detectors').length;
        ctx.fillStyle = '#f8fafc';
        ctx.font = 'bold 11px sans-serif';
        ctx.fillText(`${r.name || 'Room'} (${rr?.match?.roomType || 'Unmatched'}, ${area} m²)`, lx + 18, y);
        y += 14;
        ctx.fillStyle = '#7dd3fc';
        ctx.font = '10px sans-serif';
        ctx.fillText(`L:${cL}   Diff:${cD}   Sprk:${cS}   Det:${cF}`, lx + 24, y);
        y += 13;
        if (rr?.specNotes?.length) {
          ctx.fillStyle = '#94a3b8';
          ctx.fillText(rr.specNotes.join(' • '), lx + 24, y, legendWidth - 42);
          y += 14;
        }
        y += 4;
      }
    }

    return out;
  }

  function drawPdfSymbol(page, fx, x, y, rad, font, rgb) {
    const st = CATEGORY_STYLES[fx.category] || CATEGORY_STYLES.Lights;
    const [rC, gC, bC] = st.pdfRgb;
    const col = rgb(rC, gC, bC);

    if (fx.category === 'Diffusers') {
      page.drawRectangle({
        x: x - rad,
        y: y - rad,
        width: rad * 2,
        height: rad * 2,
        color: col,
        opacity: 0.22,
        borderColor: col,
        borderWidth: 1.2
      });
      const tag = (fx.familyHint || '').toLowerCase().includes('extract') ? 'E' : 'S';
      page.drawText(tag, { x: x - rad * 0.34, y: y - rad * 0.36, size: Math.max(6, rad * 0.95), font, color: col });
      return;
    }

    if (fx.category === 'Lights' && (fx.lightingStyle === 'Panel' || (fx.fittingSizeMm || 150) >= 450)) {
      page.drawRectangle({
        x: x - rad,
        y: y - rad,
        width: rad * 2,
        height: rad * 2,
        color: col,
        opacity: 0.2,
        borderColor: col,
        borderWidth: 1.2
      });
      page.drawLine({ start: { x: x - rad, y: y - rad }, end: { x: x + rad, y: y + rad }, thickness: 0.9, color: col });
      page.drawLine({ start: { x: x + rad, y: y - rad }, end: { x: x - rad, y: y + rad }, thickness: 0.9, color: col });
      return;
    }

    page.drawCircle({
      x,
      y,
      size: rad,
      color: col,
      opacity: 0.22,
      borderColor: col,
      borderWidth: 1.2
    });

    if (fx.category === 'Lights') {
      if (fx.lightingStyle === 'Pendant') {
        page.drawCircle({ x, y, size: rad * 0.5, borderColor: col, borderWidth: 1 });
        page.drawCircle({ x, y, size: Math.max(1.2, rad * 0.18), color: col });
      } else {
        page.drawLine({ start: { x: x - rad * 0.65, y: y - rad * 0.65 }, end: { x: x + rad * 0.65, y: y + rad * 0.65 }, thickness: 1, color: col });
        page.drawLine({ start: { x: x + rad * 0.65, y: y - rad * 0.65 }, end: { x: x - rad * 0.65, y: y + rad * 0.65 }, thickness: 1, color: col });
      }
    } else if (fx.category === 'Detectors') {
      const hint = (fx.familyHint || '').toLowerCase();
      const tag = hint.includes('heat') ? 'H' : hint.includes('multi') ? 'M' : 'S';
      page.drawText(tag, { x: x - rad * 0.32, y: y - rad * 0.35, size: Math.max(6, rad * 0.95), font, color: col });
    } else if (fx.category === 'Sprinklers') {
      page.drawText('SP', { x: x - rad * 0.55, y: y - rad * 0.32, size: Math.max(5, rad * 0.78), font, color: col });
    }
  }

  async function exportPng(opts) {
    const out = renderPlanToCanvas(opts);
    if (opts.returnDataUrl) return out.toDataURL('image/png');
    const link = document.createElement('a');
    link.download = (opts.fileName || 'rcp-placed') + '.png';
    link.href = out.toDataURL('image/png');
    link.click();
  }

  async function exportPdf({ sourcePdfBytes, pageIndex, baseCanvas, rooms, beds, fixtures, roomResults, specMode, ceilingMm, mmPerPx, showRooms, showBeds, showCoverage, showLegend, fileName, returnBytes }) {
    if (!global.PDFLib) {
      throw new Error('pdf-lib is still loading or offline. Use Download PNG, or connect to internet for PDF export.');
    }
    const { PDFDocument, rgb, StandardFonts } = global.PDFLib;
    const pxPerMm = 1 / mmPerPx;
    let pdfDoc;
    let page;

    if (sourcePdfBytes) {
      const srcDoc = await PDFDocument.load(sourcePdfBytes);
      pdfDoc = await PDFDocument.create();
      const [copied] = await pdfDoc.copyPages(srcDoc, [pageIndex || 0]);
      pdfDoc.addPage(copied);
      page = pdfDoc.getPage(0);
    } else {
      pdfDoc = await PDFDocument.create();
      const pngDataUrl = baseCanvas.toDataURL('image/png');
      const pngImage = await pdfDoc.embedPng(pngDataUrl);
      page = pdfDoc.addPage([baseCanvas.width, baseCanvas.height]);
      page.drawImage(pngImage, { x: 0, y: 0, width: baseCanvas.width, height: baseCanvas.height });
    }

    const crop = typeof page.getCropBox === 'function' ? page.getCropBox() : null;
    const box = crop && crop.width > 0 && crop.height > 0 ? crop : { x: 0, y: 0, ...page.getSize() };
    const pageW = box.width;
    const pageH = box.height;
    const scaleX = pageW / baseCanvas.width;
    const scaleY = pageH / baseCanvas.height;
    const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

    const toPdfPt = (mmPt) => ({
      x: box.x + mmPt.x * pxPerMm * scaleX,
      y: box.y + pageH - mmPt.y * pxPerMm * scaleY
    });

    if (showRooms) {
      for (const room of rooms) {
        if (!room.polygonMm || room.polygonMm.length < 3) continue;
        const pts = room.polygonMm.map(toPdfPt);
        for (let i = 0; i < pts.length; i++) {
          page.drawLine({
            start: pts[i],
            end: pts[(i + 1) % pts.length],
            thickness: 0.9,
            color: room.skipped ? rgb(0.4, 0.45, 0.52) : rgb(0.02, 0.52, 0.78),
            opacity: 0.75
          });
        }
        const b = CrediffRcp.Planner.Geo.bounds(room.polygonMm);
        const topLeft = toPdfPt({ x: b.minX, y: b.minY });
        const area = CrediffRcp.Planner.Geo.areaM2(room.polygonMm).toFixed(1);
        const fontSize = Math.max(6.5, Math.min(9.5, pageW * 0.01));
        page.drawText(`${room.name || 'Room'} (${area} m2)`, {
          x: topLeft.x + 5,
          y: topLeft.y - fontSize - 4,
          size: fontSize,
          font,
          color: rgb(0.06, 0.14, 0.28)
        });
      }
    }

    if (showBeds) {
      for (const bed of beds) {
        const hw = (bed.lengthMm / 2);
        const hh = (bed.widthMm / 2);
        const cos = Math.cos(bed.angleRad || 0);
        const sin = Math.sin(bed.angleRad || 0);
        const corners = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([u, v]) =>
          toPdfPt({ x: bed.centre.x + u * cos - v * sin, y: bed.centre.y + u * sin + v * cos })
        );
        for (let i = 0; i < 4; i++) {
          page.drawLine({ start: corners[i], end: corners[(i + 1) % 4], thickness: 1, color: rgb(0.58, 0.2, 0.92), opacity: 0.75 });
        }
      }
    }

    for (const fx of fixtures) {
      const st = CATEGORY_STYLES[fx.category] || CATEGORY_STYLES.Lights;
      const [rC, gC, bC] = st.pdfRgb;
      const pt = toPdfPt(fx.point);
      const minRad = Math.max(4.5, Math.min(8, pageW * 0.0055));
      const maxRad = Math.max(13, pageW * 0.015);
      const rad = Math.max(minRad, Math.min(maxRad, ((fx.fittingSizeMm || 150) * pxPerMm * scaleX) / 2));

      if (showCoverage && fx.coverageRadiusMm > 0) {
        page.drawCircle({
          x: pt.x,
          y: pt.y,
          size: fx.coverageRadiusMm * pxPerMm * scaleX,
          borderColor: rgb(rC, gC, bC),
          borderWidth: 0.6,
          borderOpacity: 0.3
        });
      }
      drawPdfSymbol(page, fx, pt.x, pt.y, rad, font, rgb);
    }

    // Small unobtrusive note on Page 1 pointing to Page 2 legend & schedule
    if (showLegend) {
      page.drawText('RCP Placed by Crediff Rules — See Page 2 for Symbol Meanings, Room Schedule & M&E Notes', {
        x: box.x + 12,
        y: box.y + 8,
        size: 7,
        font,
        color: rgb(0.15, 0.24, 0.38)
      });

      // Page 2: Clean A4 Landscape RCP Symbol Meanings & Apartment Schedule
      const p2 = pdfDoc.addPage([842, 595]);
      p2.drawRectangle({ x: 0, y: 0, width: 842, height: 595, color: rgb(0.99, 0.995, 1) });
      p2.drawRectangle({ x: 0, y: 542, width: 842, height: 53, color: rgb(0.06, 0.1, 0.18) });

      const specTitle = CrediffRcp.Rules.ApartmentSpecs?.MODES?.[specMode || 'standard'] || 'Standard UK RCP';
      p2.drawText('CREDIFF RCP — SYMBOL MEANINGS, SCHEDULE & APARTMENT SPEC', {
        x: 24,
        y: 568,
        size: 13,
        font,
        color: rgb(1, 1, 1)
      });
      p2.drawText(`Spec: ${specTitle}   |   Scale: ${mmPerPx.toFixed(2)} mm/px   |   Ceiling: ${ceilingMm || 2600} mm   |   Rooms: ${rooms.length}   |   Total Fittings: ${fixtures.length}`, {
        x: 24,
        y: 551,
        size: 8.5,
        font: fontRegular,
        color: rgb(0.65, 0.85, 0.98)
      });

      // Left column: Visual Symbol Meanings ("What Each Symbol Means")
      p2.drawText('WHAT EACH SYMBOL MEANS (RCP KEY)', { x: 24, y: 518, size: 10.5, font, color: rgb(0.07, 0.12, 0.22) });
      p2.drawLine({ start: { x: 24, y: 512 }, end: { x: 315, y: 512 }, thickness: 1, color: rgb(0.8, 0.85, 0.9) });

      const entries = buildLegendEntries(fixtures, specMode);
      let sy = 492;
      for (const item of entries) {
        drawPdfSymbol(p2, item.sample, 36, sy, 7.5, font, rgb);
        p2.drawText(item.title, { x: 52, y: sy + 2, size: 8.5, font, color: rgb(0.08, 0.12, 0.2) });
        p2.drawText(item.meaning, { x: 52, y: sy - 9, size: 7.2, font: fontRegular, color: rgb(0.35, 0.42, 0.52) });
        sy -= 31;
      }

      // Boundary & Bed zone key
      p2.drawRectangle({ x: 28, y: sy - 4, width: 16, height: 10, borderColor: rgb(0.02, 0.52, 0.78), borderWidth: 1.2 });
      p2.drawText('Room Boundary (Detected / Marked)', { x: 52, y: sy - 2, size: 8, font, color: rgb(0.08, 0.12, 0.2) });
      sy -= 20;
      p2.drawRectangle({ x: 28, y: sy - 4, width: 16, height: 10, borderColor: rgb(0.58, 0.2, 0.92), borderWidth: 1.2 });
      p2.drawText('Bed Footprint (Keep Fittings Clear)', { x: 52, y: sy - 2, size: 8, font, color: rgb(0.08, 0.12, 0.2) });

      // Clearances summary box at bottom-left
      sy -= 28;
      p2.drawText('COORDINATED CLEARANCE RULES', { x: 24, y: sy, size: 9, font, color: rgb(0.07, 0.12, 0.22) });
      const clrLines = [
        '- Lights <-> Diffusers: 600 mm (500 mm residential)',
        '- Sprinklers <-> Lights: 300 mm | Diffusers: 500 mm (300 mm res)',
        '- Detectors <-> Diffusers: 1000 mm | Lights: 500 mm (300 mm res)',
        '- Detectors <-> Sprinklers: 500 mm'
      ];
      sy -= 14;
      for (const cl of clrLines) {
        p2.drawText(cl, { x: 24, y: sy, size: 7, font: fontRegular, color: rgb(0.3, 0.36, 0.45) });
        sy -= 11;
      }

      // Right column: Room-by-Room Schedule & Apartment M&E Notes
      const tx = 340;
      p2.drawText('ROOM SCHEDULE & APARTMENT M&E / ELECTRICAL NOTES', { x: tx, y: 518, size: 10.5, font, color: rgb(0.07, 0.12, 0.22) });
      p2.drawRectangle({ x: tx, y: 492, width: 478, height: 18, color: rgb(0.92, 0.95, 0.98) });
      p2.drawText('Room', { x: tx + 6, y: 498, size: 8, font, color: rgb(0.1, 0.15, 0.25) });
      p2.drawText('Type', { x: tx + 115, y: 498, size: 8, font, color: rgb(0.1, 0.15, 0.25) });
      p2.drawText('m2', { x: tx + 178, y: 498, size: 8, font, color: rgb(0.1, 0.15, 0.25) });
      p2.drawText('L  D  Sp Det', { x: tx + 212, y: 498, size: 8, font, color: rgb(0.1, 0.15, 0.25) });
      p2.drawText('Spec / Equipment Notes', { x: tx + 278, y: 498, size: 8, font, color: rgb(0.1, 0.15, 0.25) });

      let ry = 478;
      const rrList = roomResults || [];
      for (const r of rooms) {
        if (ry < 36) break;
        const rr = rrList.find((x) => x.roomId === r.id);
        const rf = fixtures.filter((f) => f.roomId === r.id);
        const area = CrediffRcp.Planner.Geo.areaM2(r.polygonMm).toFixed(1);
        const cL = rf.filter((f) => f.category === 'Lights').length;
        const cD = rf.filter((f) => f.category === 'Diffusers').length;
        const cS = rf.filter((f) => f.category === 'Sprinklers').length;
        const cF = rf.filter((f) => f.category === 'Detectors').length;
        const notes = (rr?.specNotes || []).join('; ');

        p2.drawText((r.name || 'Room').slice(0, 18), { x: tx + 6, y: ry, size: 8, font, color: rgb(0.08, 0.12, 0.2) });
        p2.drawText((rr?.match?.roomType || '-').slice(0, 11), { x: tx + 115, y: ry, size: 7.5, font: fontRegular, color: rgb(0.2, 0.26, 0.35) });
        p2.drawText(area, { x: tx + 178, y: ry, size: 7.5, font: fontRegular, color: rgb(0.2, 0.26, 0.35) });
        p2.drawText(`${cL}  ${cD}  ${cS}  ${cF}`, { x: tx + 214, y: ry, size: 8, font, color: rgb(0.05, 0.35, 0.55) });
        p2.drawText(notes.slice(0, 44), { x: tx + 278, y: ry, size: 7, font: fontRegular, color: rgb(0.28, 0.34, 0.42) });
        if (notes.length > 44) {
          ry -= 10;
          p2.drawText(notes.slice(44, 88), { x: tx + 278, y: ry, size: 7, font: fontRegular, color: rgb(0.28, 0.34, 0.42) });
        }
        p2.drawLine({ start: { x: tx, y: ry - 6 }, end: { x: tx + 478, y: ry - 6 }, thickness: 0.4, color: rgb(0.86, 0.9, 0.94) });
        ry -= 18;
      }
    }

    const pdfBytes = await pdfDoc.save();
    if (returnBytes) return pdfBytes;
    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = (fileName || 'rcp-placed') + '.pdf';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  CrediffRcp.Export = {
    CATEGORY_STYLES,
    drawFixtureCanvas,
    renderPlanToCanvas,
    exportPng,
    exportPdf
  };
})(window);
