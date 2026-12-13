// Tile border detection must cope with solid and dashed page frames without mistaking page text for one, and "Fit to
// contents" must crop the sheet to the packed pieces.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument, rgb } from "@cantoo/pdf-lib";
import { borderBox, labelGrid, tile } from "../tiler/tiler.js";

const DPI = 150, mm = v => Math.round(v / 25.4 * DPI);
const PW = mm(210), PH = mm(297);

// A white A4 page at 150 dpi, handed to `draw`, returned as the grayscale buffer borderBox works on.
function page(draw) {
  const c = createCanvas(PW, PH), ctx = c.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, PW, PH); ctx.fillStyle = ctx.strokeStyle = "#000"; draw(ctx);
  const rgba = ctx.getImageData(0, 0, PW, PH).data, data = new Uint8Array(PW * PH);
  for (let i = 0; i < data.length; i++) data[i] = Math.min(rgba[4 * i], rgba[4 * i + 1], rgba[4 * i + 2]);
  return { data, w: PW, h: PH };
}
const frame = (ctx, dash, lw = 0.5) => { ctx.lineWidth = mm(lw); ctx.setLineDash(dash.map(mm)); ctx.strokeRect(mm(10), mm(15), mm(190), mm(267)); };
const near = (a, b, tol = 2) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

test("finds a solid page border and keeps its line width", () => {
  const b = borderBox(page(ctx => frame(ctx, [])));
  assert.ok(b); near(b.x0, mm(10)); near(b.x1, mm(200)); near(b.y0, mm(15)); near(b.y1, mm(282));
  near(b.lw, mm(0.5), 2);
});

test("finds a dashed border at the correct position", () => {
  const b = borderBox(page(ctx => frame(ctx, [3, 4.5], 0.4)));
  assert.ok(b); near(b.x0, mm(10)); near(b.x1, mm(200)); near(b.y0, mm(15)); near(b.y1, mm(282));
});

test("finds a border on a page where most of the area is pattern ink", () => {
  const b = borderBox(page(ctx => { frame(ctx, [3, 4.5], 0.4); ctx.lineWidth = mm(0.3); ctx.beginPath(); ctx.ellipse(PW / 2, PH / 2, mm(60), mm(100), 0, 0, 7); ctx.stroke(); }));
  assert.ok(b); near(b.x0, mm(10)); near(b.x1, mm(200));
});

test("does not mistake text or short rules for a border", () => {
  const img = page(ctx => {
    // A left-aligned paragraph whose lines all start with a vertical stem is the closest thing to a dashed vertical line.
    ctx.font = `${mm(5)}px sans-serif`;
    for (let y = mm(30); y < mm(270); y += mm(7)) { ctx.fillText("IIIII Lorem ipsum dolor sit amet, consectetur adipiscing", mm(20), y); ctx.fillText("IIIII sed do eiusmod tempor incididunt ut labore", mm(20), y + mm(3)); }
    ctx.lineWidth = mm(0.4); for (const y of [40, 120, 200]) { ctx.beginPath(); ctx.moveTo(mm(20), mm(y)); ctx.lineTo(mm(80), mm(y)); ctx.stroke(); }
  });
  assert.equal(borderBox(img), null);
});

test("a single long line is not a box", () => {
  assert.equal(borderBox(page(ctx => { ctx.lineWidth = mm(0.5); ctx.beginPath(); ctx.moveTo(mm(30), mm(10)); ctx.lineTo(mm(30), mm(285)); ctx.stroke(); })), null);
});

// Four 160x160 mm pages (2x2 tiles), dashed frame; pages 1 and 4 each carry one 130x90 mm piece (large enough to count as a
// pattern piece rather than an info block; tile() refuses text-only output).
async function sheet() {
  const doc = await PDFDocument.create(), pt = v => v / 25.4 * 72;
  for (let i = 0; i < 4; i++) {
    const p = doc.addPage([pt(160), pt(160)]);
    p.drawRectangle({ x: pt(5), y: pt(5), width: pt(150), height: pt(150), borderWidth: 0.6, borderColor: rgb(0, 0, 0), borderDashArray: [8, 5] });
    if (i === 0 || i === 3) p.drawRectangle({ x: pt(15), y: pt(35), width: pt(130), height: pt(90), borderWidth: 1, borderColor: rgb(0, 0, 0) });
  }
  return Buffer.from(await doc.save());
}

test("FIT crops the single sheet to the pieces plus margin and the footer", async () => {
  const { report } = await tile(await sheet(), { paper: "fit", dpi: DPI, cols: 2, margin: 10, gap: 10, log: () => {} });
  assert.equal(report.sheets, 1);
  assert.equal(report.pieces, 2);
  // Two 130x90 mm pieces either stack (~150x223 mm with margins and footer) or sit side by side (~290x123 mm).
  // Either way the sheet hugs them: nothing like A0 (841x1189).
  const [w, h] = report.paperMm;
  assert.ok(Math.min(w, h) >= 110 && Math.max(w, h) <= 300, `size ${w}x${h}`);
  assert.ok(w * h <= 40000, `area ${w}x${h}`);
});

test("text-only pages are an error, not an empty sheet", async () => {
  const doc = await PDFDocument.create(), pt = v => v / 25.4 * 72;
  for (let i = 0; i < 4; i++) {
    const p = doc.addPage([pt(110), pt(110)]);
    p.drawRectangle({ x: pt(5), y: pt(5), width: pt(100), height: pt(100), borderWidth: 0.6, borderColor: rgb(0, 0, 0), borderDashArray: [8, 5] });
    p.drawRectangle({ x: pt(20), y: pt(50), width: pt(30), height: pt(10), borderWidth: 1, borderColor: rgb(0, 0, 0) });
  }
  await assert.rejects(tile(Buffer.from(await doc.save()), { paper: "A0", dpi: DPI, cols: 2, log: () => {} }), /No pattern pieces found/);
});

// Three 160x160 mm pages printed as one strip (the mitten layout): one piece runs from page 1 into page 2, another from
// page 2 into page 3. Only a 1x3 grid joins both; the old detector never tried a single row and folded it into 2 columns.
test("detects a one-row strip and joins pieces across both seams", async () => {
  const doc = await PDFDocument.create(), pt = v => v / 25.4 * 72, k = rgb(0, 0, 0);
  const line = (p, x0, y0, x1, y1) => p.drawLine({ start: { x: pt(x0), y: pt(y0) }, end: { x: pt(x1), y: pt(y1) }, thickness: 1, color: k });
  // An open-ended 80 mm tall box from x0 to x1; `open` names the side that continues on the neighbouring page.
  const half = (p, x0, x1, open) => { line(p, x0, 40, x1, 40); line(p, x0, 120, x1, 120); line(p, open === "right" ? x0 : x1, 40, open === "right" ? x0 : x1, 120); };
  const pages = [...Array(3)].map(() => {
    const p = doc.addPage([pt(160), pt(160)]);
    p.drawRectangle({ x: pt(5), y: pt(5), width: pt(150), height: pt(150), borderWidth: 0.6, borderColor: k, borderDashArray: [8, 5] });
    return p;
  });
  // Both pieces are 140x80 mm, large enough to count as pattern pieces rather than info blocks.
  half(pages[0], 60, 155, "right"); half(pages[1], 5, 50, "left");
  half(pages[1], 105, 155, "right"); half(pages[2], 5, 95, "left");
  const { report } = await tile(Buffer.from(await doc.save()), { paper: "fit", dpi: DPI, log: () => {} });
  assert.deepEqual(report.grid, [1, 3]);
  assert.equal(report.pieces, 2);
});

// The moccasins print each size as a cover page (size text, nothing touching the frame) followed by the tiles, and some
// sizes run a shoe's 2x2 tiles down the columns. No column count over that page order joins them; assembling the tiles by
// their seams does.
test("a cover page and column-by-column page order still join the pieces", async () => {
  const doc = await PDFDocument.create(), pt = v => v / 25.4 * 72, k = rgb(0, 0, 0);
  const line = (p, x0, y0, x1, y1) => p.drawLine({ start: { x: pt(x0), y: pt(y0) }, end: { x: pt(x1), y: pt(y1) }, thickness: 1, color: k });
  const [cover, tl, bl, tr, br] = [...Array(5)].map(() => {
    const p = doc.addPage([pt(160), pt(160)]);
    p.drawRectangle({ x: pt(5), y: pt(5), width: pt(150), height: pt(150), borderWidth: 0.6, borderColor: k, borderDashArray: [8, 5] });
    return p;
  });
  cover.drawRectangle({ x: pt(50), y: pt(60), width: pt(60), height: pt(40), borderWidth: 1, borderColor: k });
  // A 150x150 mm square centred on the four-page corner, a quarter on each page, with a seam line 10 mm inside it, so every
  // seam is crossed twice (pdf-lib's y runs upwards).
  for (const d of [0, 10]) {
    const lo = 80 - d, hi = 80 + d;
    line(tl, hi, lo, 155, lo); line(tl, hi, 5, hi, lo); line(tr, 5, lo, lo, lo); line(tr, lo, 5, lo, lo);
    line(bl, hi, hi, 155, hi); line(bl, hi, hi, hi, 155); line(br, 5, hi, lo, hi); line(br, lo, hi, lo, 155);
  }
  const { report } = await tile(Buffer.from(await doc.save()), { paper: "fit", dpi: DPI, log: () => {} });
  assert.equal(report.pieces, 1); // the whole square, not four quarters
});

// The Sienna blouse prints its 4x4 grid as 14 pages, A3 A4 B1..D4: A1 and A2 have nothing on them and are left out.
test("page labels place tiles in a grid with left-out cells", () => {
  const labels = ["A3", "A4", "B1", "B2", "B3", "B4", "C1", "C2", "C3", "C4", "D1", "D2", "D3", "D4"];
  assert.deepEqual(labelGrid(labels), { rows: 4, cols: 4, cells: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] });
  assert.deepEqual(labelGrid(["B 2", "B-3", "C 2"]), { rows: 2, cols: 2, cells: [0, 1, 2] });
});

test("page labels are ignored unless every tile has its own", () => {
  assert.equal(labelGrid(["A1", null, "A3"]), null);
  assert.equal(labelGrid(["A1", "A1"]), null);
  assert.equal(labelGrid(["A1", "D9"]), null); // 4x9 cells for 2 tiles: stray text, not a grid
});
