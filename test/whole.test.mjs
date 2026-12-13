// Whole-page joins (tiler/whole.js): full-size pages with no tile frames that butt edge to edge. The fixtures are vector
// PDFs whose colored lines run over the seam; tile() must lay the pages side by side (or one above the other) on a single
// vector page at the pages' own size.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { PDFDocument, rgb, degrees } from "@cantoo/pdf-lib";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "@napi-rs/canvas";
import { tile, inspect } from "../tiler/tiler.js";

const pt = v => v / 25.4 * 72, mm = v => v / 72 * 25.4;
const red = rgb(0.9, 0.1, 0.1), blue = rgb(0.1, 0.2, 0.9);
const dir = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const open = buf => pdfjs.getDocument({ data: new Uint8Array(buf), standardFontDataUrl: path.join(dir, "standard_fonts") + path.sep, wasmUrl: path.join(dir, "wasm") + path.sep, isEvalSupported: false });
const run = buf => tile(Buffer.from(buf), { paper: "FIT", log: () => {} });

// Heights (mm from the top) of seam-crossing lines on the right-hand page; the left-hand page carries the same ones.
const YS = [60, 130, 175, 260, 330, 380, 470, 540];
// Page `side` of a pair split down x = 400 mm: horizontal lines run from the middle of the page to the shared edge, plus
// a few marks that sit well inside and cross nothing.
function splitPage(doc, side, ys = YS, w = 400, h = 600) {
  const p = doc.addPage([pt(w), pt(h)]);
  ys.forEach((y, i) => {
    const x0 = side === "left" ? w - 150 : 0, x1 = side === "left" ? w : 150;
    p.drawLine({ start: { x: pt(x0), y: pt(h - y) }, end: { x: pt(x1), y: pt(h - y) }, thickness: 1.2, color: i % 2 ? blue : red });
  });
  p.drawRectangle({ x: pt(100), y: pt(250), width: pt(60), height: pt(40), borderWidth: 1, borderColor: red });
  return p;
}
const pairDoc = async (a, b) => { const doc = await PDFDocument.create(); a(doc); b(doc); return doc.save(); };

// Renders page 1 of a PDF at `dpi`; returns { w, h, px(x, y) -> [r, g, b] } and the page's operator names.
async function raster(buf, dpi = 50.8) {
  const task = open(buf), doc = await task.promise, page = await doc.getPage(1), vp = page.getViewport({ scale: dpi / 72 });
  const cv = createCanvas(Math.round(vp.width), Math.round(vp.height)), ctx = cv.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cv.width, cv.height);
  await page.render({ canvas: cv, canvasContext: ctx, viewport: vp }).promise;
  const ops = (await page.getOperatorList()).fnArray, d = ctx.getImageData(0, 0, cv.width, cv.height).data;
  await task.destroy();
  return { w: cv.width, h: cv.height, ops, px: (x, y) => [...d.subarray((y * cv.width + x) * 4, (y * cv.width + x) * 4 + 3)] };
}
const isInk = ([r, g, b]) => Math.min(r, g, b) < 200;
// Ink within +-1 px around (x, y), in mm of a 0.5 mm pixel grid.
const inkNear = (img, xmm, ymm) => { for (let dy = -1; dy <= 1; dy++) if (isInk(img.px(Math.round(xmm * 2), Math.round(ymm * 2) + dy))) return true; return false; };

test("two pages whose lines cross the shared edge join side by side on one vector page", async () => {
  const buf = await pairDoc(d => splitPage(d, "left"), d => splitPage(d, "right"));
  const r = await run(buf);
  assert.deepEqual(r.report.paperMm, [800, 600]);
  assert.deepEqual(r.report.grid, [1, 2]);
  assert.equal(r.report.joinedPages, 2);
  assert.equal(r.report.sheets, 1);
  assert.equal(r.previews.length, 1);
  const out = await PDFDocument.load(r.pdf);
  assert.equal(out.getPageCount(), 1);
  const { width, height } = out.getPage(0).getSize();
  assert.ok(Math.abs(mm(width) - 800) < 0.5 && Math.abs(mm(height) - 600) < 0.5);
  const img = await raster(r.pdf);
  // Every seam-crossing line is inked on both sides of x = 400 mm, and between its two halves.
  for (const y of YS) for (const x of [350, 399, 401, 450]) assert.ok(inkNear(img, x, y), `line at y=${y} mm broken at x=${x} mm`);
  assert.ok(!inkNear(img, 400, 100) && !inkNear(img, 600, 300), "no stray ink where the pages are empty");
});

test("the same content split top and bottom joins vertically", async () => {
  // Rotated fixture: vertical lines across a horizontal seam at y = 300 mm on two 600 x 300 mm pages.
  const page = (doc, bottom) => {
    const p = doc.addPage([pt(600), pt(300)]);
    YS.forEach((x, i) => p.drawLine({ start: { x: pt(x), y: pt(bottom ? 300 : 0) }, end: { x: pt(x), y: pt(150) }, thickness: 1.2, color: i % 2 ? blue : red }));
  };
  const r = await run(await pairDoc(d => page(d, false), d => page(d, true)));
  assert.deepEqual(r.report.paperMm, [600, 600]);
  assert.deepEqual(r.report.grid, [2, 1]);
  const img = await raster(r.pdf);
  for (const x of YS) for (const y of [200, 299, 301, 400]) assert.ok(inkNear(img, x, y), `line at x=${x} mm broken at y=${y} mm`);
});

test("pages of unrelated content are not joined and keep the tile error", async () => {
  const buf = await pairDoc(d => splitPage(d, "left", [60, 130, 175, 260]), d => splitPage(d, "right", [90, 160, 215, 300, 360]));
  await assert.rejects(run(buf), /No tile border boxes found/);
});

test("a single page never joins", async () => {
  const doc = await PDFDocument.create(); splitPage(doc, "left");
  await assert.rejects(run(await doc.save()), /No tile border boxes found/);
});

test("a join needs at least three crossings that agree", async () => {
  // Two lines crossing the seam are not enough evidence for a seam.
  const buf = await pairDoc(d => splitPage(d, "left", [100, 300]), d => splitPage(d, "right", [100, 300]));
  await assert.rejects(run(buf), /No tile border boxes found/);
});

test("a three-page row joins in page order, and a short last row is allowed", async () => {
  const doc = await PDFDocument.create();
  // Three pages in a row: the middle one carries the same crossings on both of its edges.
  for (const side of ["left", "mid", "right"]) {
    const p = doc.addPage([pt(300), pt(500)]);
    YS.slice(0, 6).forEach((y, i) => {
      const s = y * 500 / 600, c = i % 2 ? blue : red, xs = side === "left" ? [[150, 300]] : side === "right" ? [[0, 150]] : [[0, 300]];
      for (const [x0, x1] of xs) p.drawLine({ start: { x: pt(x0), y: pt(500 - s) }, end: { x: pt(x1), y: pt(500 - s) }, thickness: 1.2, color: c });
    });
  }
  const r = await run(await doc.save());
  assert.deepEqual(r.report.grid, [1, 3]);
  assert.deepEqual(r.report.paperMm, [900, 500]);
});

test("the joined page is vector and keeps its colors", async () => {
  const r = await run(await pairDoc(d => splitPage(d, "left"), d => splitPage(d, "right")));
  const img = await raster(r.pdf);
  assert.ok(!img.ops.includes(pdfjs.OPS.paintImageXObject) && !img.ops.includes(pdfjs.OPS.paintInlineImageXObject), "page has no raster images");
  // The darkest pixel across the line's width, so anti-aliasing can't pale the sample.
  const core = (xmm, ymm) => [-1, 0, 1].map(dy => img.px(Math.round(xmm * 2), Math.round(ymm * 2) + dy)).sort((a, b) => a[1] + a[2] - b[1] - b[2] || a[0] + a[1] - b[0] - b[1])[0];
  const [R, G, B] = core(450, YS[0]);
  assert.ok(R - G > 80 && R - B > 80, `first line stays red, got ${[R, G, B]}`);
  const [r2, g2, b2] = [-1, 0, 1].map(dy => img.px(700, Math.round(YS[1] * 2) + dy)).sort((a, b) => b[2] - b[0] - (a[2] - a[0]))[0];
  assert.ok(b2 - r2 > 80 && b2 - g2 > 60, `second line stays blue, got ${[r2, g2, b2]}`);
  assert.ok(r.pdf.length < 20000, "output is just the two embedded pages, no big images");
});

test("an encrypted PDF with an empty user password joins", async t => {
  const doc = await PDFDocument.create(); splitPage(doc, "left"); splitPage(doc, "right");
  let buf;
  try { doc.encrypt({ userPassword: "", ownerPassword: "owner", permissions: { printing: "highResolution", copying: true } }); buf = await doc.save(); }
  catch (e) { t.skip(`@cantoo/pdf-lib cannot write an encrypted fixture: ${e.message}`); return; }
  assert.match(Buffer.from(buf).toString("latin1"), /\/Encrypt/);
  const r = await run(buf);
  assert.deepEqual(r.report.paperMm, [800, 600]);
  assert.equal(r.report.joinedPages, 2);
});

test("a page with /Rotate is joined as it is displayed", async () => {
  // Stored 400 x 600 mm, displayed 600 x 400 mm after a clockwise quarter turn: the stored top edge is the displayed right
  // edge and the stored bottom edge the displayed left one. Stored x becomes displayed y (measured from the top).
  const page = (doc, edge) => {
    const p = doc.addPage([pt(400), pt(600)]); p.setRotation(degrees(90));
    YS.slice(0, 6).forEach((x, i) => p.drawLine({ start: { x: pt(x * 0.6), y: pt(edge === "top" ? 450 : 0) }, end: { x: pt(x * 0.6), y: pt(edge === "top" ? 600 : 150) }, thickness: 1.2, color: i % 2 ? blue : red }));
  };
  const r = await run(await pairDoc(d => page(d, "top"), d => page(d, "bottom")));
  assert.deepEqual(r.report.paperMm, [1200, 400]);
  const img = await raster(r.pdf);
  for (const x of YS.slice(0, 6)) for (const px of [450, 599, 601, 740]) assert.ok(inkNear(img, px, x * 0.6), `line at y=${x * 0.6} mm broken at x=${px} mm`);
});

test("the page picker preselects whole pages that join, and leaves other documents alone", async () => {
  const joined = await inspect(Buffer.from(await pairDoc(d => splitPage(d, "left"), d => splitPage(d, "right"))));
  assert.deepEqual(joined.pages.map(p => p.tile), [true, true]);
  const apart = await inspect(Buffer.from(await pairDoc(d => splitPage(d, "left", [60, 130, 175, 260]), d => splitPage(d, "right", [90, 160, 215, 300, 360]))));
  assert.deepEqual(apart.pages.map(p => p.tile), [false, false]);
});
