// Seam matching in tiler.js: how ink crossing a tile's border is paired with the neighbouring tile's. Each test is a
// two-page PDF whose pages do NOT really belong side by side except where stated; the grid tile() picks (report.grid)
// shows whether the seam rule under test let the pages join. A join makes a 1x2 grid, a refusal stacks them as 2x1
// (the squarest tie-break and the score of the empty top/bottom seam, 0, beat a negative side-by-side score).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, rgb } from "@cantoo/pdf-lib";
import { tile } from "../tiler/tiler.js";

const DPI = 150, pt = v => v / 25.4 * 72, k = rgb(0, 0, 0);

// A 160x160 mm page with a dashed 150 mm frame, wrapped in helpers that draw in mm from the top left corner.
function addPage(doc) {
  const p = doc.addPage([pt(160), pt(160)]);
  p.drawRectangle({ x: pt(5), y: pt(5), width: pt(150), height: pt(150), borderWidth: 0.6, borderColor: k, borderDashArray: [8, 5] });
  return {
    line: (x0, y0, x1, y1) => p.drawLine({ start: { x: pt(x0), y: pt(160 - y0) }, end: { x: pt(x1), y: pt(160 - y1) }, thickness: 1, color: k }),
    // A stitch hole: a 1.4 mm square.
    hole: (x, y) => p.drawRectangle({ x: pt(x - 0.7), y: pt(160 - y - 0.7), width: pt(1.4), height: pt(1.4), color: k }),
    box: (x0, y0, x1, y1) => p.drawRectangle({ x: pt(x0), y: pt(160 - y1), width: pt(x1 - x0), height: pt(y1 - y0), borderWidth: 1, borderColor: k }),
  };
}
const run = async doc => (await tile(Buffer.from(await doc.save()), { paper: "fit", dpi: DPI, log: () => {} })).report;

// The left shoe is printed as a mirror image of the right one, page for page. Page 2 mirrors page 1 left to right: its
// left edge shows page 1's right-edge crossings at the very same heights, but every slanted line leans the other way.
// All of them line up in position, so without the mirror rule the two pages look like a perfect seam.
test("a page and its mirror image do not join across the mirrored edge", async () => {
  const doc = await PDFDocument.create();
  const shoe = flip => {
    const p = addPage(doc), x = v => (flip ? 160 - v : v);
    p.box(flip ? 60 : 15, 35, flip ? 145 : 100, 125); // 85x90 mm outline
    for (const y of [35, 55, 75]) p.line(x(100), y, x(155), y + 55); // three 45 degree lines out to the right (left) border
    for (const y of [100, 115]) p.line(x(100), y, x(155), y); // two square to it: these still match their reflection
  };
  shoe(false); shoe(true);
  const r = await run(doc);
  assert.deepEqual(r.grid, [2, 1]);
  assert.equal(r.pieces, 2);
});

// Stitch holes run along the seam at one spacing per size. Page 1's right edge carries a row of holes 4.00 mm apart; page
// 2's left edge a row 4.12 mm apart (another size's), which stays within 1 mm of every hole of the first row. Seam lines
// on each side that do not meet the other page make the seam a poor one, and the row alone must not outweigh them:
// counted hole by hole it makes eight joins, counted as the single row it is, one.
test("two rows of stitch holes at slightly different spacing do not make a join", async () => {
  const doc = await PDFDocument.create();
  const side = (right, step) => {
    const p = addPage(doc), x = right ? 153.5 : 6.5;
    p.box(15, 35, 145, 125); // 130x90 mm, big enough to count as a piece
    for (let i = 0; i < 8; i++) p.hole(x, 40 + i * step); // 40 .. 68 mm up the seam
    for (const y of right ? [85, 100, 115] : [92, 108, 130]) p.line(right ? 140 : 20, y, right ? 155 : 5, y); // lines meeting nothing across
  };
  side(true, 4); side(false, 4.12);
  const r = await run(doc);
  assert.deepEqual(r.grid, [2, 1]);
});

// A fringe edge runs 15 degrees off the seam: the two sides sample it about 2 mm apart along the seam normal, which moves
// it several millimetres along the seam, so the positions must be carried out to the border before they are compared.
test("a steep line is matched across the seam at the border, not where it was sampled", async () => {
  const doc = await PDFDocument.create();
  const a = addPage(doc), b = addPage(doc);
  a.box(17, 20, 147, 130); b.box(13, 60, 143, 145);
  // Each line reaches the seam at 75 degrees off the seam normal (dy = 3.75 dx): 8 mm over, 30 mm along.
  for (const y of [50, 95]) { a.line(147, y - 30, 155, y); b.line(5, y, 13, y + 30); }
  const r = await run(doc);
  assert.deepEqual(r.grid, [1, 2]);
  assert.equal(r.pieces, 1);
});

// Where a line meets the seam at one angle and leaves it at another (a fringe tooth, a chevron arm), carrying each side
// out to the border would put the two ends 1.6 mm apart; the positions where they were sampled are 0.1 mm apart, and those
// are what is compared when the slopes differ.
test("lines that change slope at the seam are matched where they were sampled", async () => {
  const doc = await PDFDocument.create();
  const a = addPage(doc), b = addPage(doc);
  a.box(17, 40, 147, 135); b.box(13, 60, 143, 145);
  for (const y of [100, 120]) { a.line(147, y - 1.3, 155, y); b.line(5, y + 1.6, 13, y - 11.4); }
  const r = await run(doc);
  assert.deepEqual(r.grid, [1, 2]);
  assert.equal(r.pieces, 1);
});
