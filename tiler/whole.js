// Whole-page patterns. Some designers ship a few full-size pages (two A0 sheets, say) instead of tiles. The pages butt
// edge to edge with no overlap and no border frame; a line that runs over the seam leaves a short run of ink on the last
// pixels of one page and on the first pixels of the next, at the same spot. Those runs, compared edge against edge, say
// which pages are neighbors. The sheet is then built as a vector page (embedded pages, no resampling), so colored size
// lines stay colored and keep their weight.
import { PDFDocument, degrees } from "@cantoo/pdf-lib";
import { createCanvas } from "@napi-rs/canvas";

export const WHOLE_DPI = 50;
// Ink cut-off on the darkest channel. A 0.1 mm line renders at 50 dpi as one pixel at ~20% coverage, and the pale size
// colors (pink, orange) only reach ~215-235 in a pixel, so the cut-off sits close to white. Pixels are the minimum over a
// 2 px band, which also absorbs the half pixel a seam can fall on.
const INK = 215, BAND = 2;
const MM = 25.4, SIZE_TOL = 2, MATCH_TOL = 1, MIN_MATCH = 3, MIN_RATIO = 0.6;

// Ink runs along one edge: [{ c: center, l: length }] in mm along the edge. get(k, i) is band pixel k of position i.
function edgeRuns(len, get, dpi) {
  const runs = []; let s = -1;
  for (let i = 0; i <= len; i++) {
    let ink = false;
    if (i < len) for (let k = 0; k < BAND; k++) if (get(k, i) < INK) { ink = true; break; }
    if (ink && s < 0) s = i;
    else if (!ink && s >= 0) { runs.push({ c: (s + i) / 2 * MM / dpi, l: (i - s) * MM / dpi }); s = -1; }
  }
  return runs;
}

// Edge strips of a rendered page: runs on its right/left (along y) and bottom/top (along x) edges, and its size in mm.
export function pageEdges({ data, w, h }, dpi = WHOLE_DPI) {
  return {
    wMm: w * MM / dpi, hMm: h * MM / dpi,
    R: edgeRuns(h, (k, y) => data[y * w + w - 1 - k], dpi), L: edgeRuns(h, (k, y) => data[y * w + k], dpi),
    B: edgeRuns(w, (k, x) => data[(h - 1 - k) * w + x], dpi), T: edgeRuns(w, (k, x) => data[k * w + x], dpi),
  };
}

// Crossings of a's edge against b's: each run pairs with the nearest unused run across the seam within MATCH_TOL mm.
// Holds when at least MIN_MATCH runs pair up and they are MIN_RATIO of the larger side's runs: a stray mark or two on an
// otherwise matching seam is fine, a seam where most lines end unmatched is not.
export function joinScore(a, b) {
  const used = new Set(); let matched = 0;
  for (const r of a) {
    let best = -1, bd = MATCH_TOL;
    b.forEach((q, j) => { const d = Math.abs(q.c - r.c); if (!used.has(j) && d <= bd) { best = j; bd = d; } });
    if (best >= 0) { used.add(best); matched++; }
  }
  const total = Math.max(a.length, b.length);
  return { matched, total, ok: matched >= MIN_MATCH && matched >= total * MIN_RATIO };
}

// Layouts: pages in row-major order on a grid of `cols` columns (last row may be short). Every neighbor pair, across and
// down, must be a holding join. Returns the best by total matched crossings, ties to the squarest sheet.
export function planGrid(E, log = () => {}) {
  const n = E.length, near = (x, y) => Math.abs(x - y) <= SIZE_TOL;
  const memo = new Map();
  const pair = (a, b, right) => {
    const key = `${a},${b},${+right}`;
    if (!memo.has(key)) {
      const A = E[a], B = E[b], fits = right ? near(A.hMm, B.hMm) : near(A.wMm, B.wMm);
      const s = fits ? (right ? joinScore(A.R, B.L) : joinScore(A.B, B.T)) : { matched: 0, total: 0, ok: false };
      memo.set(key, s);
      if (fits && s.total) log(`${right ? "right" : "down"} ${a + 1}->${b + 1}: ${s.matched}/${s.total} crossings${s.ok ? " (holds)" : ""}`);
    }
    return memo.get(key);
  };
  let best = null;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols); let score = 0, ok = true;
    for (let i = 0; i < n && ok; i++) {
      if (i % cols < cols - 1 && i + 1 < n) { const s = pair(i, i + 1, true); ok = s.ok; score += s.matched; }
      if (ok && i + cols < n) { const s = pair(i, i + cols, false); ok = s.ok; score += s.matched; }
    }
    if (!ok) continue;
    const sq = Math.abs(Math.log((cols * E[0].wMm) / (rows * E[0].hMm)));
    if (!best || score > best.score || (score === best.score && sq < best.sq)) best = { cols, rows, score, sq };
  }
  return best;
}

async function renderEdges(buf, pages, log, { openPdf, render }) {
  const task = openPdf(buf);
  try {
    const doc = await task.promise, idx = pages ?? [...Array(doc.numPages).keys()], E = [];
    for (const [k, i] of idx.entries()) {
      log(`Reading page ${k + 1} of ${idx.length}`);
      const page = await doc.getPage(i + 1);
      E.push(pageEdges(await render(page, WHOLE_DPI)));
    }
    return { E, idx };
  } finally { await task.destroy(); }
}

async function loadLib(buf) {
  try { return await PDFDocument.load(buf, { password: "" }); }
  catch { return PDFDocument.load(buf, { ignoreEncryption: true }); }
}

// Draws pages at their grid offsets on one page. Row 0 is the top; PDF y runs up. An embedded page keeps its CropBox
// (its visible area), and a /Rotate turns it with the page as a viewer shows it.
async function build(buf, idx, grid) {
  const src = await loadLib(buf), srcPages = idx.map(i => src.getPage(i));
  const out = await PDFDocument.create();
  const emb = await out.embedPages(srcPages, srcPages.map(p => { const b = p.getCropBox(); return { left: b.x, bottom: b.y, right: b.x + b.width, top: b.y + b.height }; }));
  const { cols, rows } = grid, n = idx.length;
  const size = srcPages.map((p, i) => { const r = ((p.getRotation().angle % 360) + 360) % 360, { width: w, height: h } = emb[i]; return { r, w: r % 180 ? h : w, h: r % 180 ? w : h, ew: w, eh: h }; });
  const colW = [...Array(cols)].map((_, c) => Math.max(...size.filter((_, i) => i % cols === c).map(s => s.w)));
  const rowH = [...Array(rows)].map((_, r) => Math.max(...size.filter((_, i) => Math.floor(i / cols) === r).map(s => s.h)));
  const W = colW.reduce((s, v) => s + v, 0), H = rowH.reduce((s, v) => s + v, 0);
  const page = out.addPage([W, H]);
  for (let i = 0; i < n; i++) {
    const c = i % cols, r = Math.floor(i / cols), s = size[i];
    const x = colW.slice(0, c).reduce((t, v) => t + v, 0), top = rowH.slice(0, r).reduce((t, v) => t + v, 0), y = H - top - s.h;
    // Rotating by the page's /Rotate (clockwise) about the draw point, then shifting the turned box back to the cell.
    const at = { 0: [x, y], 90: [x, y + s.ew], 180: [x + s.ew, y + s.eh], 270: [x + s.eh, y] }[s.r];
    page.drawPage(emb[i], { x: at[0], y: at[1], rotate: degrees(-s.r) });
  }
  return { pdf: await out.save(), W, H };
}

// Joins whole pages edge to edge. Returns null unless two or more pages form a grid whose every seam holds.
// host: { openPdf, render } from tiler.js; dpi and previewScale are the tiler's, so the preview matches its other sheets.
export async function joinWholePages(buf, { pages, log = () => {}, host, dpi = 300, previewScale = 10 } = {}) {
  const { E, idx } = await renderEdges(buf, pages, log, host);
  if (E.length < 2) return null;
  const grid = planGrid(E, log);
  if (!grid) { log("pages do not join edge to edge"); return null; }
  log(`joining ${E.length} pages on a ${grid.rows}x${grid.cols} grid`);
  const { pdf, W, H } = await build(buf, idx, grid);
  // Previews use the scale output() gives its sheets (dpi / previewScale), in color.
  const task = host.openPdf(pdf), doc = await task.promise, pg = await doc.getPage(1), vp = pg.getViewport({ scale: dpi / previewScale / 72 });
  const canvas = createCanvas(Math.round(vp.width), Math.round(vp.height)), ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  await pg.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
  await task.destroy();
  return { pdf, previews: [canvas.toBuffer("image/png")], report: { sheets: 1, paperMm: [Math.round(W / 72 * MM), Math.round(H / 72 * MM)], grid: [grid.rows, grid.cols],
    tiles: E.length, skippedPages: [], pieces: 0, infoBlocks: 0, rotated: 0, matchMarks: 0, joinedPages: E.length } };
}
