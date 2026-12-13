// Patterns without tile frames: pieces cut to fit the paper end in a straight edge with a capital letter just inside it, and
// the matching edge of the next fragment carries the same letter. Fixtures are built from the same geometry the real
// Pine Patterns files use (solid outlines, blue 24 pt letters, a piece number) at a smaller size.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, StandardFonts, rgb } from "@cantoo/pdf-lib";
import { tile, inspect } from "../tiler/tiler.js";

const DPI = 150, pt = v => v / 25.4 * 72, k = rgb(0, 0, 0), blue = rgb(0.1, 0.2, 0.9);
const opts = { paper: "fit", dpi: DPI, margin: 10, gap: 10, log: () => {} };

// Everything is in millimetres from the top-left of a 200x280 mm page.
async function build(draw) {
  const doc = await PDFDocument.create(), font = await doc.embedFont(StandardFonts.Helvetica);
  const page = () => {
    const p = doc.addPage([pt(200), pt(280)]);
    return {
      rect: (x, y, w, h) => p.drawRectangle({ x: pt(x), y: pt(280 - y - h), width: pt(w), height: pt(h), borderWidth: 1, borderColor: k }),
      line: (x0, y0, x1, y1) => p.drawLine({ start: { x: pt(x0), y: pt(280 - y0) }, end: { x: pt(x1), y: pt(280 - y1) }, thickness: 1, color: k }),
      text: (s, x, y, size = 24, color = k) => p.drawText(s, { x: pt(x), y: pt(280 - y), size, font, color }),
    };
  };
  draw(page);
  return Buffer.from(await doc.save());
}

test("a piece split over two pages is joined along its lettered cut", async () => {
  // 90 mm of a 100 mm tall piece on page 1 (cut on its right edge), 80 mm on page 2 (cut on its left edge).
  const pdf = await build(page => {
    const a = page(), b = page();
    a.rect(10, 60, 90, 100); a.text("A", 86, 115, 24, blue); a.text("#1", 40, 115);
    b.rect(20, 60, 80, 100); b.text("A", 25, 115, 24, blue);
  });
  const joined = await tile(pdf, opts);
  assert.equal(joined.report.pieces, 1);
  // One 170 mm long piece (the 90 and 80 mm fragments share the cut line) plus margins: the sheet is as long as the piece
  // and no longer than margins and the footer add.
  const [w, h] = joined.report.paperMm;
  assert.ok(Math.max(w, h) >= 190 && Math.max(w, h) <= 215, `size ${w}x${h}`);
});

// The app preselects the pages inspect() marks `tile`. A boxed cover passes for a tile frame, so without the letter pages
// taking over, 1.2.2 sent only the cover to the tiler and found no pieces.
test("inspect marks the lettered pages as pattern pages, not a boxed cover", async () => {
  const pdf = await build(page => {
    const cover = page(), a = page(), b = page();
    cover.rect(10, 15, 180, 250); cover.text("Pine Patterns", 40, 60, 18); cover.text("How to print this pattern at full size", 20, 90, 10);
    a.rect(10, 60, 90, 100); a.text("A", 86, 115, 24, blue); a.text("#1", 40, 115);
    b.rect(20, 60, 80, 100); b.text("A", 25, 115, 24, blue);
  });
  const { pages } = await inspect(pdf);
  assert.deepEqual(pages.map(p => p.tile), [false, true, true]);
});

test("two strips on one page are joined end to end by a letter pair", async () => {
  // A 170 mm strap printed as 90 + 80 mm strips one above the other: "J" ends the first, starts the second.
  const pdf = await build(page => {
    const a = page();
    a.rect(10, 40, 90, 30); a.text("J", 86, 61, 24, blue); a.text("#2", 30, 61);
    a.rect(20, 120, 80, 30); a.text("J", 25, 141, 24, blue);
  });
  const { report } = await tile(pdf, opts);
  assert.equal(report.pieces, 1);
  const [w, h] = report.paperMm;
  assert.ok(Math.max(w, h) >= 190 && Math.max(w, h) <= 215, `size ${w}x${h}`);
});

test("letters on a piece that is not cut do not join anything", async () => {
  // Same letter on two pages, but the pieces they sit in are whole (a letter inside a closed outline is not on a cut): no
  // pair of cut edges faces the other way, so nothing may be merged.
  const pdf = await build(page => {
    const a = page(), b = page();
    a.rect(10, 60, 90, 100); a.text("#1", 40, 115);
    b.rect(10, 60, 90, 100); b.text("#2", 40, 115);
  });
  await assert.rejects(tile(pdf, opts), /No tile border boxes found|No pattern pieces found/);
});

// The tile-grid path must not be pulled into the letter path by single capital letters (match marks) on its pages.
test("a tile grid whose pages carry stray capital letters still stitches by its frames", async () => {
  const doc = await PDFDocument.create(), font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 4; i++) {
    const p = doc.addPage([pt(160), pt(160)]);
    p.drawRectangle({ x: pt(5), y: pt(5), width: pt(150), height: pt(150), borderWidth: 0.6, borderColor: k, borderDashArray: [8, 5] });
    if (i === 0 || i === 3) p.drawRectangle({ x: pt(15), y: pt(35), width: pt(130), height: pt(90), borderWidth: 1, borderColor: k });
    p.drawText("A", { x: pt(80), y: pt(130), size: 12, font, color: k });
  }
  const { report } = await tile(Buffer.from(await doc.save()), { ...opts, cols: 2 });
  assert.deepEqual(report.grid, [2, 2]);
  assert.equal(report.pieces, 2);
});
