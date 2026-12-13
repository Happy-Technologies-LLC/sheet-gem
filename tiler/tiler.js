import { createRequire } from "node:module";
import path from "node:path";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { PDFDocument } from "@cantoo/pdf-lib";
import { createCanvas } from "@napi-rs/canvas";
import sharp from "sharp";
import { INK, dilate, dilate1D, erode, label, fillHoles, transpose, rot90 } from "./image.js";
import { pack } from "./pack.js";
import { labeledPieces, labeledPages } from "./labeled.js";
import { joinWholePages, pageEdges, planGrid } from "./whole.js";

export const PAPERS = { A0: [841, 1189], A1: [594, 841], A2: [420, 594], A3: [297, 420], "ARCH-E": [914, 1219], "ARCH-D": [610, 914] };
const FOOT = (i, n) => `Sheet ${i}/${n} - print at 100% / Actual Size. Verify the test square before cutting.`;
const median = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const groups = idx => { const g = []; for (const i of idx) { if (g.length && i - g.at(-1).at(-1) === 1) g.at(-1).push(i); else g.push([i]); } return g; };
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;

const pdfjsDir = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
// pdf.js in Node hands these straight to fs.readFile after appending a filename, so they must be plain paths ending in a separator.
const asset = d => path.join(pdfjsDir, d) + path.sep;

const openPdf = buf => pdfjs.getDocument({ data: new Uint8Array(buf), standardFontDataUrl: asset("standard_fonts"), cMapUrl: asset("cmaps"),
  wasmUrl: asset("wasm"), isEvalSupported: false });

async function render(page, dpi) {
  const viewport = page.getViewport({ scale: dpi / 72 });
  const w = Math.round(viewport.width), h = Math.round(viewport.height);
  const canvas = createCanvas(w, h), ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  const rgba = ctx.getImageData(0, 0, w, h).data, data = new Uint8Array(w * h);
  // Ink darkness = darkest channel, so pale coloured size lines (yellow, pink, cyan) come through as dark lines instead of
  // turning near-white the way plain luminance makes them.
  for (let i = 0, j = 0; i < data.length; i++, j += 4) data[i] = Math.min(rgba[j], rgba[j + 1], rgba[j + 2]);
  page.cleanup();
  return { data, w, h };
}

// Page borders come solid, dashed or dotted (dashes cover only ~35-45% of the line), so a line is judged by how much of
// its own extent is inked, not by the page height: a column qualifies when its ink spans at least 60% of the page and
// fills at least 30% of that span. `dark` is the ink cut-off; thumbnails are rendered so small that a hairline border
// anti-aliases to mid grey, so they pass a more lenient one. Text can't fake it: a letter-stem column is neither that
// long nor that regular, and both axes must produce a box covering at least half the page.
export function borderBox({ data, w, h }, dark = 110) {
  const cs = new Int32Array(w), rs = new Int32Array(h), cf = new Int32Array(w).fill(h), cl = new Int32Array(w).fill(-1), rf = new Int32Array(h).fill(w), rl = new Int32Array(h).fill(-1);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[y * w + x] < dark) { cs[x]++; rs[y]++; if (y < cf[x]) cf[x] = y; cl[x] = y; if (x < rf[y]) rf[y] = x; rl[y] = x; }
  const line = (n, len, c, f, l) => groups([...Array(n).keys()].filter(i => l[i] - f[i] >= len * 0.6 && c[i] >= (l[i] - f[i]) * 0.3));
  const gx = line(w, h, cs, cf, cl), gy = line(h, w, rs, rf, rl);
  if (gx.length < 2 || gy.length < 2) return null;
  // lw is the widest of the four edges: the mittens draw a 1 mm bottom edge but thinner dashed sides, and seam removal
  // sized from the sides left a grey line where the rows meet.
  const b = { x0: mean(gx[0]), x1: mean(gx.at(-1)), y0: mean(gy[0]), y1: mean(gy.at(-1)), lw: Math.max(gx[0].length, gx.at(-1).length, gy[0].length, gy.at(-1).length) };
  return b.x1 - b.x0 >= w * 0.5 && b.y1 - b.y0 >= h * 0.5 ? b : null;
}

async function loadTiles(buf, dpi, pages, log) {
  const task = openPdf(buf);
  const doc = await task.promise;
  const idx = pages ?? [...Array(doc.numPages).keys()];
  const found = [];
  for (const [k, i] of idx.entries()) {
    log(`Reading page ${k + 1} of ${idx.length}`);
    const page = await doc.getPage(i + 1), img = await render(page, dpi), b = borderBox(img);
    if (!b) { log(`page ${i + 1}: no tile border`); continue; }
    const cells = new Set((await page.getTextContent()).items.map(t => t.str.trim()).filter(s => CELL_LABEL.test(s)));
    found.push({ i, img, b, label: cells.size === 1 ? [...cells][0] : null });
  }
  await task.destroy();
  if (!found.length) throw new Error("No tile border boxes found");
  const W = median(found.map(t => t.b.x1 - t.b.x0)), H = median(found.map(t => t.b.y1 - t.b.y0));
  const tiles = found.filter(t => Math.abs(t.b.x1 - t.b.x0 - W) < W * 0.02 && Math.abs(t.b.y1 - t.b.y0 - H) < H * 0.02);
  const skipped = idx.filter(i => !tiles.some(t => t.i === i));
  return { tiles, W: Math.round(W), H: Math.round(H), lw: median(tiles.map(t => t.b.lw)), skipped };
}

// Each tile's border box is mapped exactly onto its W x H cell. Boxes differ by up to a millimetre (the mittens mix solid
// and dashed edges), and copying them unscaled left a tile's own border line a few pixels inside the cell, where seam
// removal missed it and the lines crossing it no longer met the next tile's. The resampling stays under 1%.
function stitch(tiles, cells, cols, rows, W, H) {
  const cw = cols * W + 1, ch = rows * H + 1;
  const data = new Uint8Array(cw * ch).fill(255), sx = new Int32Array(W + 1);
  tiles.forEach((t, k) => {
    const r = Math.floor(cells[k] / cols), c = cells[k] % cols, kx = (t.b.x1 - t.b.x0) / W, ky = (t.b.y1 - t.b.y0) / H;
    for (let x = 0; x <= W; x++) sx[x] = Math.round(t.b.x0 + x * kx);
    for (let y = 0; y <= H; y++) {
      const sy = Math.round(t.b.y0 + y * ky); if (sy >= t.img.h) break;
      const so = sy * t.img.w, d = (r * H + y) * cw + c * W;
      for (let x = 0; x <= W && sx[x] < t.img.w; x++) { const v = t.img.data[so + sx[x]]; if (v < data[d + x]) data[d + x] = v; }
    }
  });
  return { data, w: cw, h: ch, rows };
}

// How well two tiles join along one edge. A line crossing the seam leaves a short run of ink just inside each tile's
// border at the same spot. Each tile is sampled against its own border box (box widths vary by a few pixels, so a shared
// stitched grid puts one tile's dashed border inside the sample band). Matched crossings count +1, unmatched ones -0.5,
// so a grid scores by how many real joins it makes; a ratio would reward two blank edges ("perfect", 0/0) over a real
// seam with a few stray marks, which folded the one-row mitten strips into a wrong 3x2 grid. Runs longer than 5 mm are
// lines parallel to the seam, and runs at the corners are the border box itself; neither says anything about the join.
// Each crossing is { c: position along the edge, d: how far the line drifts along the edge across the band }. The band
// runs in +x (or +y) on every edge, so a straight line drifts the same way on both sides of its seam. A mirrored page
// (the left shoe beside the right one) repeats its twin's right-edge crossings on its own left edge, but every slanted
// line drifts the opposite way. A real seam never reflects a line, so two such reflections rule the pair out entirely:
// the mirror twin otherwise shares more crossings than the true neighbour (all its square-on lines match too).
// A row of stitch holes running along the seam inside the band crosses it every few millimetres at an even spacing.
// It fixes nothing but its phase, and another size's row, a little wider spaced, matched it over several holes (the
// 2+2 mittens joined M to L that way), so three or more evenly spaced crossings share a `row` number and joinScore
// counts the row once. A slanted line's position is carried from the band's middle out to the border line along its
// drift: the two sides sample it about 2 mm apart, and a steep fringe edge moves 3-4 mm along the seam over that gap.
function crossings(t, edge, len, dpi) {
  const mm = v => Math.round(v * dpi / 25.4), hw = (t.b.lw >> 1) + 3, band = mm(1), maxRun = mm(5), corner = mm(3);
  const { data, w } = t.img, horiz = edge === "top" || edge === "bottom", far = edge === "right" || edge === "bottom";
  const at = edge === "right" ? t.b.x1 - hw - band : edge === "left" ? t.b.x0 + hw : edge === "bottom" ? t.b.y1 - hw - band : t.b.y0 + hw;
  const o0 = Math.round(at), s0 = Math.round(horiz ? t.b.x0 : t.b.y0), p = new Uint8Array(len).fill(255);
  const ink = (i, k) => { const x = horiz ? s0 + i : o0 + k, y = horiz ? o0 + k : s0 + i; return x < w && y < t.img.h && data[y * w + x] < 128; };
  for (let i = 0; i < len; i++) for (let k = 0; k <= band; k++) if (ink(i, k)) { p[i] = 0; break; }
  const mid = (s, e, k) => { let sum = 0, c = 0; for (let i = s; i <= e; i++) if (ink(i, k)) { sum += i; c++; } return c ? sum / c : null; };
  return runs(p, len, 0).filter(([s, e]) => { const c = (s + e) / 2; return e - s <= maxRun && c > corner && c < len - corner; })
    .map(([s, e]) => {
      const a = mid(s, e, 0), b = mid(s, e, band), d = a == null || b == null ? 0 : b - a;
      return { c: (s + e) / 2 + (far ? 1 : -1) * d * (band / 2 + hw) / band, r: (s + e) / 2, d };
    })
    .map((x, i, l) => (evenRow(l, i, mm(6)) ? { ...x, row: 1 } : x))
    .map((x, i, l) => { if (x.row) x.row = i && l[i - 1].row && x.c - l[i - 1].c <= mm(6) ? l[i - 1].row : i + 1; return x; });
}
// Whether crossing i belongs to a run of three or more along the edge with near-equal gaps (within 15%) under maxGap.
function evenRow(l, i, maxGap) {
  const gap = (j, k) => l[k].c - l[j].c, even = (j, k) => {
    if (j < 0 || k + 1 >= l.length) return false;
    const g = gap(j, j + 1), h = gap(k, k + 1);
    return g <= maxGap && h <= maxGap && Math.abs(g - h) <= 0.15 * Math.min(g, h);
  };
  return even(i - 2, i - 1) || even(i - 1, i) || even(i, i + 1);
}
// Drift under 2 px is a line square to the seam (or anti-aliasing noise) and matches either way. Each crossing matches
// the nearest one across the seam, and a match loses up to a quarter point with its offset, so of two seams with the same
// count the closer one wins (the left and right insoles cross a seam within a millimetre of each other). m is the count.
// A stitch-hole row is one item: matched once against a row across the seam, unmatched once if none of its holes match.
// Positions carried out to the border (c) are compared only for two crossings of the same slope; otherwise the drift is
// not one straight line (a chevron arm, a fringe tooth) and the band-middle positions (r) are compared instead.
function joinScore(a, b, tol) {
  const slope = (p, q) => Math.abs(p.d - q.d) <= Math.max(4, Math.abs(p.d + q.d) / 4);
  const dist = (p, q) => (slope(p, q) ? Math.abs(p.c - q.c) : Math.abs(p.r - q.r));
  const used = new Set(), near = (p, q) => dist(p, q) <= tol;
  const flips = (p, q) => p.d * q.d < 0 && Math.abs(p.d) >= 2 && Math.abs(q.d) >= 2;
  const item = (x, i) => x.row ?? -1 - i, items = l => new Set(l.map(item)).size;
  const hitA = new Set(), hitB = new Set(), rowPairs = new Set();
  let m = 0, off = 0, mirrored = 0;
  a.forEach((p, i) => {
    let j = -1;
    b.forEach((q, k) => { if (!used.has(k) && near(p, q) && !flips(p, q) && (j < 0 || dist(p, q) < dist(p, b[j]))) j = k; });
    if (j < 0) { if (b.some(q => near(p, q) && flips(p, q))) mirrored++; return; }
    const q = b[j], pair = `${p.row},${q.row}`; used.add(j); hitA.add(item(p, i)); hitB.add(item(q, j));
    if (p.row && q.row) { if (rowPairs.has(pair)) return; rowPairs.add(pair); }
    m++; off += dist(p, q) / tol;
  });
  if (mirrored >= 2) return { score: -(items(a) + items(b)) / 2, m: 0 };
  return { score: m - 0.25 * off - 0.5 * (items(a) - hitA.size + items(b) - hitB.size), m };
}
// Which 3 mm cells of a tile's inside hold ink.
function inkCells(t, dpi) {
  const cell = Math.round(3 * dpi / 25.4), pad = Math.round(2 * dpi / 25.4), { x0, y0, x1, y1 } = t.b, { data, w } = t.img;
  const gw = Math.floor((x1 - x0) / cell), gh = Math.floor((y1 - y0) / cell), g = new Uint8Array(gw * gh);
  for (let y = Math.round(y0 + pad); y < y1 - pad; y++) for (let x = Math.round(x0 + pad); x < x1 - pad; x++) {
    if (data[y * w + x] >= 128) continue;
    const cx = Math.floor((x - x0) / cell), cy = Math.floor((y - y0) / cell); if (cx < gw && cy < gh) g[cy * gw + cx] = 1;
  }
  return { g, gw, gh };
}
// Overlap of tile a's ink with tile b's flipped left-right (horiz) or top-bottom. The moccasins print the left shoe as a
// mirror copy of the right one, page for page: twins overlap 0.8-0.9, any other two pages under 0.3.
function mirrorOverlap(A, B, horiz) {
  const gw = Math.min(A.gw, B.gw), gh = Math.min(A.gh, B.gh); let i = 0, u = 0;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    const p = A.g[y * A.gw + x], q = horiz ? B.g[y * B.gw + B.gw - 1 - x] : B.g[(B.gh - 1 - y) * B.gw + x]; i += p & q; u += p | q;
  }
  return u ? i / u : 0;
}
// Join scores for every ordered pair of tiles: h[a][b] with b right of a, v[a][b] with b below a; hm and vm count the
// matched crossings. th and tv flag mirror twins across a vertical or horizontal axis.
function pairScores(tiles, W, H, dpi) {
  const tol = Math.round(dpi / 25.4), n = tiles.length;
  const e = tiles.map(t => Object.fromEntries(["left", "right", "top", "bottom"].map(s => [s, crossings(t, s, s === "left" || s === "right" ? H : W, dpi)])));
  const ink = tiles.map(t => inkCells(t, dpi));
  const h = [], v = [], hm = [], vm = [], th = [], tv = [];
  for (let a = 0; a < n; a++) {
    h.push([]); v.push([]); hm.push([]); vm.push([]); th.push([]); tv.push([]);
    for (let b = 0; b < n; b++) {
      const sh = a === b ? { score: 0, m: 0 } : joinScore(e[a].right, e[b].left, tol), sv = a === b ? { score: 0, m: 0 } : joinScore(e[a].bottom, e[b].top, tol);
      h[a].push(sh.score); v[a].push(sv.score); hm[a].push(sh.m); vm[a].push(sv.m);
      th[a].push(a !== b && mirrorOverlap(ink[a], ink[b], true) >= 0.6); tv[a].push(a !== b && mirrorOverlap(ink[a], ink[b], false) >= 0.6);
    }
  }
  return { h, v, hm, vm, th, tv };
}
// Total join score of tile k sitting in cell cells[k] of a cols-wide grid.
function gridScore({ h, v }, cells, cols) {
  const at = new Map(cells.map((p, k) => [p, k])); let score = 0;
  cells.forEach((p, k) => {
    if (p % cols < cols - 1 && at.has(p + 1)) score += h[k][at.get(p + 1)];
    if (at.has(p + cols)) score += v[k][at.get(p + cols)];
  });
  return score;
}

// Designers don't always print the tiles row by row. The moccasins put a cover page before each size's tiles, and some
// sizes run one shoe's pages down the columns and the other shoe's along the rows, so no column count over the page order
// joins them. Assembly ignores page order. Their seams are noisy (stitch holes and angled lines leave crossings on one
// side only), so a true join can score below zero; what marks it is being each side's clear best: a link needs at least
// two matched crossings and a score above every other tile's on both edges. Links merge groups of tiles strongest first,
// at the offset they imply, unless that puts two tiles in one cell. A page beside its own mirror twin joins perfectly on
// the mirror axis (every line meets its reflection), so the moccasins' left-shoe pages outscore the true neighbours of the
// right-shoe ones. Twin pairs neither compete with other pairs for a link nor link before every other pair has; a piece
// that really is symmetric about a seam still joins then. The groups (a cover page is a group of one) are then
// laid out in page order, shelf by shelf, on a grid as wide as the widest group and at least the square root of the count.
function assemble(S, n) {
  const pos = [...Array(n)].map(() => [0, 0]), group = [...Array(n).keys()], members = group.map(k => [k]), links = [];
  // A twin link (all = true) has to beat every pair; any other link only the pairs that are not twins.
  const best = (M, T, a, b, all) => {
    for (let k = 0; k < n; k++) if (k !== a && k !== b && ((M[a][k] >= M[a][b] && (all || !T[a][k])) || (M[k][b] >= M[a][b] && (all || !T[k][b])))) return false;
    return true;
  };
  const tiers = [[], []];
  for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) if (a !== b) {
    if (S.hm[a][b] >= 2 && best(S.h, S.th, a, b, S.th[a][b])) tiers[+S.th[a][b]].push([S.h[a][b], a, b, 0, 1]);
    if (S.vm[a][b] >= 2 && best(S.v, S.tv, a, b, S.tv[a][b])) tiers[+S.tv[a][b]].push([S.v[a][b], a, b, 1, 0]);
  }
  for (const t of tiers) links.push(...t.sort((x, y) => y[0] - x[0]));
  const used = [];
  for (const [, a, b, dr, dc] of links) {
    const A = group[a], B = group[b]; if (A === B) continue;
    const or = pos[a][0] + dr - pos[b][0], oc = pos[a][1] + dc - pos[b][1];
    const taken = new Set(members[A].map(k => `${pos[k][0]},${pos[k][1]}`));
    if (members[B].some(k => taken.has(`${pos[k][0] + or},${pos[k][1] + oc}`))) continue;
    for (const k of members[B]) { pos[k] = [pos[k][0] + or, pos[k][1] + oc]; group[k] = A; }
    members[A].push(...members[B]); members[B] = []; used.push([a, b, dr, dc]);
  }
  const blocks = members.filter(m => m.length).map(m => {
    const r0 = Math.min(...m.map(k => pos[k][0])), c0 = Math.min(...m.map(k => pos[k][1]));
    return { m, r0, c0, w: Math.max(...m.map(k => pos[k][1])) - c0 + 1, h: Math.max(...m.map(k => pos[k][0])) - r0 + 1 };
  }).sort((x, y) => Math.min(...x.m) - Math.min(...y.m));
  const cols = Math.max(Math.ceil(Math.sqrt(n)), ...blocks.map(b => b.w)), cells = new Array(n);
  let x = 0, y = 0, shelf = 0;
  for (const b of blocks) {
    if (x + b.w > cols) { y += shelf; x = 0; shelf = 0; }
    for (const k of b.m) cells[k] = (y + pos[k][0] - b.r0) * cols + x + pos[k][1] - b.c0;
    x += b.w; shelf = Math.max(shelf, b.h);
  }
  return { cols, rows: y + shelf, cells, groups: blocks.length, links: used };
}

// Many patterns print each tile's grid cell as text, a row letter and a column number ("A3", "B 1", "C-4"). When every
// tile has one, and no two share it, they place the tiles exactly, including grids that leave out empty pages (the
// Sienna blouse prints a 4x4 grid as 14 pages without A1 and A2), which no count of columns over the page order can.
const CELL_LABEL = /^([A-Z])\s*-?\s*(\d{1,2})$/;
export function labelGrid(labels) {
  const at = labels.map(s => { const m = CELL_LABEL.exec(s ?? ""); return m && { r: m[1].charCodeAt(0) - 65, c: +m[2] }; });
  if (!at.length || at.some(p => !p)) return null;
  const r0 = Math.min(...at.map(p => p.r)), c0 = Math.min(...at.map(p => p.c));
  const rows = Math.max(...at.map(p => p.r)) - r0 + 1, cols = Math.max(...at.map(p => p.c)) - c0 + 1;
  const cells = at.map(p => (p.r - r0) * cols + p.c - c0);
  if (new Set(cells).size !== cells.length || rows * cols > 2 * cells.length) return null;
  return { rows, cols, cells };
}

function runs(data, w, y) {
  const out = []; let s = -1; const o = y * w;
  for (let x = 0; x <= w; x++) { const d = x < w && data[o + x] < 128; if (d && s < 0) s = x; if (!d && s >= 0) { out.push([s, x - 1]); s = -1; } }
  return out;
}
function bridge(data, w, h, seams, hw) {
  const ctr = r => (r[0] + r[1]) / 2;
  for (const s of seams) {
    const a = s - hw - 1, b = s + hw + 1; if (a - 6 < 0 || b + 6 >= h) continue;
    const T = runs(data, w, a), B = runs(data, w, b), Ta = runs(data, w, a - 6); const used = new Set();
    for (const t of T) {
      if (t[1] - t[0] > 80) continue;
      let slope = 0;
      if (Ta.length) { const o = Ta.reduce((p, q) => Math.abs(ctr(q) - ctr(t)) < Math.abs(ctr(p) - ctr(t)) ? q : p);
        if (Math.abs(ctr(o) - ctr(t)) < 40) slope = (ctr(t) - ctr(o)) / 6; }
      const pred = ctr(t) + slope * (b - a); let best = null;
      B.forEach((q, j) => { if (used.has(j) || q[1] - q[0] > 80) return; const d = Math.abs(ctr(q) - pred); if (!best || d < best.d) best = { d, j }; });
      if (!best || best.d > 12) continue;
      used.add(best.j); const q = B[best.j];
      for (let y = a; y <= b; y++) { const f = (y - a) / (b - a);
        const l = Math.round(t[0] + (q[0] - t[0]) * f), r = Math.round(t[1] + (q[1] - t[1]) * f);
        for (let x = Math.max(l, 0); x <= Math.min(r, w - 1); x++) data[y * w + x] = INK; }
    }
  }
}
function removeSeams(cv, cols, W, H, lw, dpi) {
  const { w, h, rows } = cv; let data = cv.data.slice(); const hw = (lw >> 1) + 2;
  whitenPaper(data, w, h, dpi);
  for (let i = 0; i <= cols; i++) { const x = i * W; for (let y = 0; y < h; y++) for (let xx = Math.max(x - hw, 0); xx <= Math.min(x + hw, w - 1); xx++) data[y * w + xx] = 255; }
  for (let i = 0; i <= rows; i++) { const y = i * H; for (let yy = Math.max(y - hw, 0); yy <= Math.min(y + hw, h - 1); yy++) data.fill(255, yy * w, yy * w + w); }
  bridge(data, w, h, [...Array(rows - 1)].map((_, i) => (i + 1) * H), hw);
  let t = transpose(data, w, h); bridge(t, h, w, [...Array(cols - 1)].map((_, i) => (i + 1) * W), hw);
  return { data: transpose(t, h, w), w, h };
}

// Anything lighter than this is paper. Hairlines (0.25 pt is ~1 px at 300 dpi) anti-alias to light greys, so the cut-off
// sits close to white; a lower one erases thin lines and leaves gaps in piece outlines.
const PAPER = 245;
// Designers print page furniture (big watermark page numbers) as broad pale-grey shapes. Only pale pixels that are
// part of a broad pale region (at least 1 mm across both ways) and don't touch real ink are dropped. Thin pale strokes,
// i.e. genuinely faint pattern lines and the anti-aliased edges of hairlines, are kept. Pale thin furniture such as
// corner circles therefore stays as a faint line.
const PALE = 200, DARK = 160;
export function whitenPaper(data, w, h, dpi) {
  const T = Math.round(dpi / 25.4), m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, v = data[i]; if (v < PALE) continue;
    if (v > PAPER) { data[i] = 255; continue; }
    let ink = false;
    for (let dy = -1; dy <= 1 && !ink; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx >= 0 && xx < w && data[yy * w + xx] < DARK) { ink = true; break; } } }
    if (!ink) m[i] = 1;
  }
  // keep only runs at least T long horizontally, then of those, at least T long vertically
  for (let y = 0; y < h; y++) { const o = y * w; for (let x = 0; x < w;) {
    if (!m[o + x]) { x++; continue; } let e = x; while (e < w && m[o + e]) e++; if (e - x < T) m.fill(0, o + x, o + e); x = e; } }
  for (let x = 0; x < w; x++) for (let y = 0; y < h;) {
    if (!m[y * w + x]) { y++; continue; } let e = y; while (e < h && m[e * w + x]) e++;
    for (let k = y; k < e; k++) if (e - y >= T) data[k * w + x] = 255; y = e;
  }
}

// Opt-in. Print-at-home patterns put matching letters beside each tile corner, one copy in each of the four pages
// ("B B / B B"). Remove small letter-shaped marks that sit within 16 mm of an interior tile corner and have a same-sized
// twin mirrored across the seam. Works on vertical seams; horizontal seams go through transpose(). Sizes are judged on
// the ink itself (the grown box minus the growth). Dashes of size lines also come in mirrored pairs, so pairs with a
// third look-alike one step further along the same direction (a dashed line) are kept, and only corner areas qualify:
// on the vest, unrestricted pairing along the whole seam erased dashes far from any corner.
// Known gaps: thin glyphs ("I", "1") and letters touching a line are skipped; markers at edge midpoints are not handled.
function removeMatchMarks(data, w, h, seams, cross, dpi) {
  const mm = v => Math.round(v / 25.4 * dpi), D = mm(16), tol = mm(3), lo = mm(0.8), hi = mm(12), r = mm(0.5);
  const atCorner = y => cross.some(cy => Math.abs(y - cy) <= D);
  let removed = 0;
  for (const sx of seams) {
    const x0 = Math.max(sx - 3 * D, 0), x1 = Math.min(sx + 3 * D, w), bw = x1 - x0, band = new Uint8Array(bw * h);
    for (let y = 0; y < h; y++) { const o = y * w; for (let x = 0; x < bw; x++) band[y * bw + x] = data[o + x0 + x] < PAPER ? 1 : 0; }
    const grown = dilate(band, bw, h, r), { lab, boxes } = label(grown, bw, h);
    const marks = [];
    for (let id = 1; id < boxes.length; id++) {
      const b = boxes[id], bwid = b.x1 - b.x0 - 2 * r, bht = b.y1 - b.y0 - 2 * r;
      if (bwid < lo || bht < lo || bwid > hi || bht > hi) continue;           // dots/thin dashes, or labels and pieces
      if (bwid > 2 * bht || bht > 2 * bwid) continue;                          // letter-shaped; dash pieces are longer
      marks.push({ id, cx: x0 + (b.x0 + b.x1) / 2 - sx, cy: (b.y0 + b.y1) / 2, bwid, bht, edge: b.x0 === 0 || b.x1 === bw, hit: false });
    }
    const like = (a, b) => Math.abs(a.bwid - b.bwid) <= Math.max(a.bwid, b.bwid) * 0.3 + 2 && Math.abs(a.bht - b.bht) <= Math.max(a.bht, b.bht) * 0.3 + 2;
    const near = (x, y, a) => marks.some(c => c !== a && like(a, c) && Math.abs(c.cx - x) <= tol && Math.abs(c.cy - y) <= tol);
    const cand = marks.filter(m => !m.edge && Math.abs(m.cx) >= mm(0.5) && Math.abs(m.cx) <= D && atCorner(m.cy));
    for (const a of cand) for (const b of cand) {
      if (a === b || Math.sign(a.cx) === Math.sign(b.cx) || Math.abs(a.cx + b.cx) > tol || Math.abs(a.cy - b.cy) > tol || !like(a, b)) continue;
      const vx = b.cx - a.cx, vy = b.cy - a.cy;
      if (near(b.cx + vx, b.cy + vy, b) || near(a.cx - vx, a.cy - vy, a)) continue; // periodic: dashes of a line
      a.hit = b.hit = true;
    }
    const kill = new Set(marks.filter(m => m.hit).map(m => m.id)); removed += kill.size;
    if (kill.size) for (let y = 0; y < h; y++) for (let x = 0; x < bw; x++) if (kill.has(lab[y * bw + x])) data[y * w + x0 + x] = 255;
  }
  return removed;
}
export function removePageMarks(clean, cols, rows, W, H, dpi) {
  const { w, h } = clean; let data = clean.data;
  const vs = [...Array(cols - 1)].map((_, i) => (i + 1) * W), hs = [...Array(rows - 1)].map((_, i) => (i + 1) * H);
  let n = removeMatchMarks(data, w, h, vs, hs, dpi);
  const t = transpose(data, w, h); n += removeMatchMarks(t, h, w, hs, vs, dpi);
  data = transpose(t, h, w);
  n += removeTileFurniture(data, w, h, cols, rows, W, H, dpi);
  return { clean: { data, w, h }, removed: n };
}

// Page numbers sit at the same spot on every page, so remove small marks found at the same tile-relative position
// and height on at least half the pages. This can also catch genuine pattern marks that happen to repeat at the page
// pitch (quilting guides, button or drill marks); part of the opt-in removePageMarks pass for that reason.
function removeTileFurniture(data, w, h, cols, rows, W, H, dpi) {
  const mm = v => Math.round(v / 25.4 * dpi), tol = mm(2.5), lo = mm(0.8), hi = mm(15), r = mm(0.5), tiles = [];
  for (let tr = 0; tr < rows; tr++) for (let tc = 0; tc < cols; tc++) {
    const x0 = tc * W, y0 = tr * H, tw = Math.min(W, w - x0), th = Math.min(H, h - y0); if (tw <= 0 || th <= 0) continue;
    const m = new Uint8Array(tw * th);
    for (let y = 0; y < th; y++) { const o = (y0 + y) * w + x0; for (let x = 0; x < tw; x++) m[y * tw + x] = data[o + x] < PAPER ? 1 : 0; }
    const { lab, boxes } = label(dilate(m, tw, th, r), tw, th), marks = [];
    for (let id = 1; id < boxes.length; id++) {
      const b = boxes[id], bw = b.x1 - b.x0 - 2 * r, bh = b.y1 - b.y0 - 2 * r;
      if (b.x0 === 0 || b.y0 === 0 || b.x1 === tw || b.y1 === th) continue;    // cut by the page edge: part of something larger
      if (bw < lo || bh < lo || bw > hi || bh > hi || bw > 5 * bh || bh > 5 * bw) continue;
      marks.push({ id, cx: (b.x0 + b.x1) / 2, cy: (b.y0 + b.y1) / 2, bh, hits: 0 });
    }
    tiles.push({ x0, y0, tw, th, lab, marks });
  }
  if (tiles.length < 3) return 0;
  const need = Math.max(3, Math.ceil(tiles.length / 2));
  for (const t of tiles) for (const a of t.marks) for (const u of tiles) {
    if (u.marks.some(b => Math.abs(a.cx - b.cx) <= tol && Math.abs(a.cy - b.cy) <= tol && Math.abs(a.bh - b.bh) <= Math.max(a.bh, b.bh) * 0.3 + 2)) a.hits++;
  }
  let removed = 0;
  for (const t of tiles) {
    const kill = new Set(t.marks.filter(a => a.hits >= need).map(a => a.id)); removed += kill.size; if (!kill.size) continue;
    for (let y = 0; y < t.th; y++) for (let x = 0; x < t.tw; x++) if (kill.has(t.lab[y * t.tw + x])) data[(t.y0 + y) * w + t.x0 + x] = 255;
  }
  return removed;
}

// Copy-shop plotters print 1-pixel hairlines faint and broken. Darken anti-aliased greys and thicken every line by one
// pixel (0.085 mm at 300 dpi: far below cutting accuracy) so dashed size lines stay readable.
function boldLines(data, w, h) {
  const lut = new Uint8Array(256); for (let v = 0; v < 256; v++) lut[v] = v > PAPER ? 255 : Math.round(255 * (v / 255) ** 2.2);
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x; let v = data[i];
    if (x > 0 && data[i - 1] < v) v = data[i - 1];
    if (y > 0) { if (data[i - w] < v) v = data[i - w]; if (x > 0 && data[i - w - 1] < v) v = data[i - w - 1]; }
    data[i] = lut[v];
  }
}

function segment(clean, dpi) {
  const f = 4, s = dpi / f, sw = Math.floor(clean.w / f), sh = Math.floor(clean.h / f);
  let sm = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let min = 255; for (let dy = 0; dy < f; dy++) { const o = (y * f + dy) * clean.w + x * f; for (let dx = 0; dx < f; dx++) if (clean.data[o + dx] < min) min = clean.data[o + dx]; }
    sm[y * sw + x] = min < 200 ? 1 : 0; } // any ink in the block counts: averaging erased hairlines and split pieces apart
  sm = dilate(sm, sw, sh, 2);
  const { lab, n, boxes } = label(sm, sw, sh);
  const area = b => (b.y1 - b.y0) * (b.x1 - b.x0);
  const order = [...Array(n).keys()].map(i => i + 1).sort((a, b) => area(boxes[b]) - area(boxes[a]));
  const pieces = [], orphans = []; const closeR = Math.round(0.25 * s), bigThr = (4 * s) ** 2;
  for (const id of order) {
    const b = boxes[id]; let host = null;
    for (const p of pieces) {
      if (b.x0 < p.x0 || b.y0 < p.y0 || b.x1 > p.x0 + p.w || b.y1 > p.y0 + p.h) continue;
      let inside = 0, tot = 0;
      for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) if (lab[y * sw + x] === id) { tot++; inside += p.fill[(y - p.y0) * p.w + x - p.x0]; }
      if (inside / tot > 0.9) { host = p; break; }
    }
    if (host) { host.ids.push(id); continue; }
    if (area(b) > bigThr) {
      const pad = closeR + 2, x0 = Math.max(b.x0 - pad, 0), y0 = Math.max(b.y0 - pad, 0), x1 = Math.min(b.x1 + pad, sw), y1 = Math.min(b.y1 + pad, sh);
      const pw = x1 - x0, ph = y1 - y0, m = new Uint8Array(pw * ph);
      for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) m[y * pw + x] = lab[(y + y0) * sw + x + x0] === id ? 1 : 0;
      const closed = erode(dilate(m, pw, ph, closeR), pw, ph, closeR);
      const fill = fillHoles(closed, pw, ph); for (let i = 0; i < m.length; i++) fill[i] |= m[i];
      pieces.push({ x0, y0, w: pw, h: ph, fill, ids: [id] });
    } else orphans.push(id);
  }
  const parts = [];
  for (const p of pieces) { // full-size mask at 1/4 res
    const mask = new Uint8Array(sw * sh); const ids = new Set(p.ids);
    for (let y = 0; y < p.h; y++) for (let x = 0; x < p.w; x++) { const g = (y + p.y0) * sw + x + p.x0; if (p.fill[y * p.w + x] || ids.has(lab[g])) mask[g] = 1; }
    parts.push({ kind: "piece", mask });
  }
  const keep = new Set(orphans.filter(id => boxes[id].size > 60));
  const om = new Uint8Array(sw * sh); for (let i = 0; i < om.length; i++) if (keep.has(lab[i])) om[i] = 1;
  const cl = label(dilate(om, sw, sh, Math.round(0.6 * s)), sw, sh);
  const blocks = new Map();
  for (let i = 0; i < om.length; i++) if (om[i]) { const c = cl.lab[i]; if (!blocks.has(c)) blocks.set(c, new Uint8Array(sw * sh)); blocks.get(c)[i] = 1; }
  for (const m of blocks.values()) { let c = 0; for (const v of m) c += v; if (c > 150) parts.push({ kind: "info", mask: m }); }
  return { parts: mergeNearby(parts, sw, sh, Math.round(5 / 25.4 * s)), f, sw, sh };
}

// Multi-size patterns draw the larger sizes as separate dashed/dotted lines a few millimetres outside the smallest
// outline, so one garment piece arrives as several bands of lines. Parts within `r` cells (5 mm) of each other belong
// together: merge them so the piece keeps all its size lines and the packer can't pull the bands apart.
function mergeNearby(parts, sw, sh, r) {
  const halo = parts.map(p => dilate(p.mask, sw, sh, r)), root = parts.map((_, i) => i);
  const find = i => root[i] === i ? i : (root[i] = find(root[i]));
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    if (find(i) === find(j)) continue;
    const a = halo[i], b = parts[j].mask; for (let k = 0; k < a.length; k++) if (a[k] && b[k]) { root[find(j)] = find(i); break; }
  }
  const groups = new Map();
  parts.forEach((p, i) => {
    const g = groups.get(find(i));
    if (!g) { groups.set(find(i), { kind: p.kind, mask: p.mask.slice() }); return; }
    for (let k = 0; k < p.mask.length; k++) g.mask[k] |= p.mask[k];
    if (p.kind === "piece") g.kind = "piece";
  });
  return [...groups.values()];
}

function extract(clean, mask, f, sw, sh) {
  const m = dilate(mask, sw, sh, 3); let x0 = sw, y0 = sh, x1 = 0, y1 = 0;
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) if (m[y * sw + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  x1++; y1++; const w = (x1 - x0) * f, h = (y1 - y0) * f; const out = new Uint8Array(w * h).fill(255);
  for (let y = 0; y < h; y++) { const my = y0 + ((y / f) | 0); for (let x = 0; x < w; x++) {
    if (m[my * sw + x0 + ((x / f) | 0)]) { const sy = y0 * f + y, sx = x0 * f + x; if (sy < clean.h && sx < clean.w) out[y * w + x] = clean.data[sy * clean.w + sx]; } } }
  return { data: out, w, h };
}

export function paperPx(spec, dpi) {
  const s = spec.toUpperCase(); const px = mm => Math.round(mm / 25.4 * dpi);
  if (s.startsWith("ROLL")) return [px(parseFloat(s.slice(4))), null];
  if (PAPERS[s]) return PAPERS[s].map(px);
  const m = s.match(/^([\d.]+)X([\d.]+)(MM)?$/); if (!m) throw new Error(`Unknown paper "${spec}"`);
  return [px(+m[1]), px(+m[2])];
}

export async function tile(buf, opts = {}) {
  const { paper = "A0", dpi = 300, previewScale = 10, margin = 10, gap = 10, keepSeams = false, rotate = true, boldLines: bold = true,
    removePageMarks: pageMarks = false, log = () => {} } = opts;
  // Patterns whose pages carry paired join letters instead of tile frames are assembled from those letters.
  const joined = opts.cols ? null : await labeledPieces(buf, { dpi, pages: opts.pages, log, host: { openPdf, render, whitenPaper } });
  if (joined) return output(joined.imgs, { dpi, paper, previewScale, margin, gap, rotate, bold, log }, { tiles: joined.tiles, grid: null, skipped: joined.skipped, marks: joined.marks });
  let loaded;
  try { loaded = await loadTiles(buf, dpi, opts.pages, log); }
  catch (e) {
    // Full-size pages that butt edge to edge carry no tile frames; the error stands when they don't join either.
    const whole = opts.cols || e.message !== "No tile border boxes found" ? null : await joinWholePages(buf, { pages: opts.pages, log, dpi, previewScale, host: { openPdf, render } });
    if (whole) return whole;
    throw e;
  }
  const { tiles, W, H, lw, skipped } = loaded;
  const n = tiles.length;
  log(`${n} tiles, tile ${(W / dpi * 25.4).toFixed(1)}x${(H / dpi * 25.4).toFixed(1)}mm, skipped pages [${skipped.map(i => i + 1)}]`);
  let grid = opts.cols ? { cols: opts.cols, rows: Math.ceil(n / opts.cols), cells: [...Array(n).keys()] } : labelGrid(tiles.map(t => t.label));
  if (grid && !opts.cols) log(`grid from page labels ${tiles[0].label}…${tiles[n - 1].label}`);
  if (!grid) {
    // Every column count from 1 (one column) to n (one row) is a candidate: some patterns (e.g. the mittens) print one
    // strip of pages per size, which a rows>1 restriction forced into a wrong 3x2 grid.
    const S = pairScores(tiles, W, H, dpi), order = [...Array(n).keys()];
    const inner = [...Array(Math.max(n - 2, 0)).keys()].map(c => c + 2), exact = inner.filter(c => n % c === 0);
    const asm = assemble(S, n);
    // The seam links are the joins assembly is sure of. A page-order grid that keeps every one of them is preferred: its
    // weak joins (noisy seams scoring below zero) are usually real, and assembly leaves those apart, splitting pieces.
    // When no column count keeps them all (a cover page, pages run down the columns), the assembled layout is used.
    // Whole grids (n a multiple of the column count) come first, as before; others only when they alone keep the links.
    // A leading cover page (o = 1) shifts every page after it; the cover then goes after the last page.
    const keeps = (c, o = 0) => asm.links.every(([a, b, dr, dc]) => a >= o && b - a === dr * c + dc && (dc === 0 || (a - o) % c < c - 1));
    let cands = [...new Set([1, ...(exact.length ? exact : inner), n])].filter(c => keeps(c));
    if (!cands.length) cands = inner.filter(c => keeps(c));
    log(`assembled from seams: ${asm.groups} group(s), ${asm.links.length} link(s)`);
    const covered = cands.length ? [] : inner.filter(c => keeps(c, 1));
    if (covered.length) {
      const cells = order.map(k => (k ? k - 1 : n - 1));
      const scores = Object.fromEntries(covered.map(c => [c, gridScore(S, cells, c)]));
      const cols = covered.reduce((a, b) => (scores[b] > scores[a] ? b : a));
      log(`cover page first, grid scores: ${JSON.stringify(scores)}`);
      grid = { cols, rows: Math.ceil(n / cols), cells };
    } else if (!cands.length) grid = asm;
    else {
      const scores = Object.fromEntries(cands.map(c => [c, gridScore(S, order, c)]));
      // Ties (e.g. pages that never join, all scoring 0) go to the squarest grid.
      const sq = c => Math.abs(Math.log(c * W / (Math.ceil(n / c) * H)));
      const cols = cands.reduce((a, b) => scores[b] > scores[a] || (scores[b] === scores[a] && sq(b) < sq(a)) ? b : a);
      log("grid scores: " + JSON.stringify(Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, +v.toFixed(3)]))));
      grid = { cols, rows: Math.ceil(n / cols), cells: order };
    }
  }
  const { cols } = grid;
  log("Stitching tiles");
  const cv = stitch(tiles, grid.cells, cols, grid.rows, W, H); tiles.length = 0;
  const blank = [...Array(grid.rows * cols).keys()].filter(p => !grid.cells.includes(p));
  log(`grid ${cv.rows}x${cols}${blank.length ? `, blank cells [${blank}]` : ""}, assembled ${(cv.w / dpi * 25.4).toFixed(0)}x${(cv.h / dpi * 25.4).toFixed(0)}mm`);
  log(keepSeams ? "Cleaning page numbers" : "Removing tile seams");
  let clean;
  if (keepSeams) { clean = { data: cv.data, w: cv.w, h: cv.h }; whitenPaper(clean.data, clean.w, clean.h, dpi); }
  else clean = removeSeams(cv, cols, W, H, lw, dpi);
  let marks = 0;
  if (!keepSeams && pageMarks) { log("Removing page letters and numbers"); ({ clean, removed: marks } = removePageMarks(clean, cols, cv.rows, W, H, dpi)); }
  log("Finding pattern pieces");
  const { parts, f, sw, sh } = segment(clean, dpi);
  // Text-only output (instruction pages, unsupported layouts such as edge-letter jigsaws) must not look like a success.
  if (!parts.some(p => p.kind === "piece")) throw new Error("No pattern pieces found");
  const imgs = parts.map(p => ({ kind: p.kind, ...extract(clean, p.mask, f, sw, sh) }));
  return output(imgs, { dpi, paper, previewScale, margin, gap, rotate, bold, log }, { tiles: n, grid: [cv.rows, cols], skipped, marks });
}

// Packs the pieces onto sheets and writes the PDF and previews.
async function output(imgs, { dpi, paper, previewScale, margin, gap, rotate, bold, log }, { tiles, grid, skipped, marks }) {
  const mm = v => Math.round(v / 25.4 * dpi);
  const m = mm(margin), g = mm(gap), fit = /^FIT$/i.test(paper);
  let SW, SH, roll = false, place, count, fs = Math.round(dpi * 0.2);
  log(`Packing ${imgs.length} pieces`);
  if (fit) {
    // Fit to contents: one sheet cropped to the packed pieces. Try widths from the narrowest workable one upward and keep the
    // most compact result; portrait sheets are penalised a little since projector boards are landscape.
    const dims = imgs.map(i => [i.w, i.h]), tall = Math.max(...dims.map(d => Math.max(...d)));
    const lo = Math.max(...dims.map(([w, h]) => rotate ? Math.min(w, h) : w)), area = dims.reduce((s, [w, h]) => s + (w + g) * (h + g), 0);
    const hi = Math.max(tall, Math.ceil(Math.sqrt(area) * 2.5)), step = Math.max(mm(10), (hi - lo) / 80), bigH = dims.reduce((s, d) => s + Math.max(...d) + g, 0) + 1;
    let best = null;
    for (let cw = lo; ; cw = Math.min(cw + step, hi)) {
      const r = pack(dims, cw + g, bigH, g, rotate); let bw = 0, bh = 0;
      r.place.forEach((p, i) => { bw = Math.max(bw, p.x + (p.r ? dims[i][1] : dims[i][0])); bh = Math.max(bh, p.y + (p.r ? dims[i][0] : dims[i][1])); });
      const ar = bh / bw, score = bw * bh * (ar > 1 ? 1 + 0.25 * (ar - 1) : ar < 0.5 ? 1 + 0.25 * (0.5 / ar - 1) : 1);
      if (!best || score < best.score) best = { score, place: r.place, count: r.count, bw, bh };
      if (cw >= hi) break;
    }
    ({ place, count } = best);
    // Footer: shrink the font (down to 0.1 in) to fit the contents' width, and widen the sheet if even that doesn't fit.
    const chars = FOOT(1, 1).length * 0.62; fs = Math.max(Math.round(dpi * 0.1), Math.min(fs, Math.floor(best.bw / chars)));
    SW = Math.max(best.bw, Math.ceil(chars * fs)) + 2 * m; SH = best.bh + g + fs * 2 + 2 * m;
  } else {
    [SW, SH] = paperPx(paper, dpi); roll = SH == null;
    if (roll) SH = imgs.reduce((s, i) => s + Math.max(i.w, i.h), 0) + 10 * g;
    ({ place, count } = pack(imgs.map(i => [i.w, i.h]), SW - 2 * m + g, SH - 2 * m + g, g, rotate));
  }
  const sheets = [...Array(count)].map(() => ({ data: new Uint8Array(SW * SH).fill(255), w: SW, h: SH, used: 0 }));
  imgs.forEach((im, i) => {
    const p = place[i]; const img = p.r ? rot90(im) : im; const S = sheets[p.sheet]; const X = p.x + m, Y = p.y + m;
    for (let y = 0; y < img.h; y++) { const so = y * img.w, d = (Y + y) * SW + X; for (let x = 0; x < img.w; x++) { const v = img.data[so + x]; if (v < S.data[d + x]) S.data[d + x] = v; } }
    S.used = Math.max(S.used, Y + img.h);
  });
  if (roll) for (const S of sheets) { S.h = Math.min(S.used + m + mm(8), SH); S.data = S.data.subarray(0, S.w * S.h); }
  if (bold) for (const S of sheets) boldLines(S.data, S.w, S.h);
  log("Writing PDF");
  const out = await PDFDocument.create(); const previews = [];
  for (const [si, S] of sheets.entries()) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${S.w}" height="${fs * 2}"><text x="${m}" y="${fs * 1.2}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${fs}" fill="#000">${FOOT(si + 1, count)}</text></svg>`;
    const base = sharp(Buffer.from(S.data.buffer, S.data.byteOffset, S.w * S.h), { raw: { width: S.w, height: S.h, channels: 1 }, limitInputPixels: false });
    const png = await base.composite([{ input: Buffer.from(svg), top: S.h - m - fs * 2, left: 0 }]).toColourspace("b-w").png({ compressionLevel: 9 }).toBuffer();
    const wpt = S.w * 72 / dpi, hpt = S.h * 72 / dpi;
    out.addPage([wpt, hpt]).drawImage(await out.embedPng(png), { x: 0, y: 0, width: wpt, height: hpt });
    previews.push(await sharp(png, { limitInputPixels: false }).resize(Math.round(S.w / previewScale)).png().toBuffer());
  }
  const pdf = await out.save();
  const report = { sheets: count, paperMm: [Math.round(SW / dpi * 25.4), Math.round(sheets[0].h / dpi * 25.4)], grid, tiles,
    skippedPages: skipped.map(i => i + 1), pieces: imgs.filter(i => i.kind === "piece").length, infoBlocks: imgs.filter(i => i.kind === "info").length,
    rotated: place.filter(p => p.r).length, matchMarks: marks };
  return { pdf, previews, report };
}

// ---- Page and size inspection (powers the page picker and the size picker) ----

const THUMB_DPI = 40, THUMB_W = 160;
// Hairline borders anti-alias to mid grey at 40 dpi, so the thumbnail pass uses a lenient ink cut-off.
const THUMB_DARK = 180;

async function destPage(doc, dest) {
  try {
    if (typeof dest === "string") dest = await doc.getDestination(dest);
    if (!Array.isArray(dest) || dest[0] == null) return null;
    const i = typeof dest[0] === "object" ? await doc.getPageIndex(dest[0]) : dest[0];
    return Number.isInteger(i) && i >= 0 && i < doc.numPages ? i : null;
  } catch { return null; }
}

// Turn entries [{label, start}] (every bookmark/link in the document, in any order) into sections: each runs from its
// start page to the page before the next entry of any kind (so "Copyright and licence" ends the last size), or to the
// last page. `pick` are the entries that become sections. Single-page ones are front matter, not sizes.
function toSections(all, pick, n) {
  const starts = [...new Set(all.map(e => e.start))].sort((a, b) => a - b), seen = new Set(), out = [];
  for (const e of [...pick].sort((a, b) => a.start - b.start)) {
    if (seen.has(e.start)) continue; seen.add(e.start);
    const next = starts.find(s => s > e.start) ?? n, pages = [...Array(next - e.start).keys()].map(k => e.start + k);
    if (pages.length > 1) out.push({ label: e.label, pages });
  }
  return out;
}

const cleanLabel = t => t.replace(/\s+/g, " ").trim();
const usable = e => e.label && !/^page\s*\d+$/i.test(e.label);

async function outlineSections(doc) {
  const ol = await doc.getOutline(); if (!ol?.length) return [];
  const all = [], groupsOf = [];
  const walk = async items => {
    const g = [];
    for (const it of items) {
      const start = await destPage(doc, it.dest), e = { label: cleanLabel(it.title ?? ""), start };
      if (start != null) { all.push(e); if (usable(e)) g.push(e); }
      if (it.items?.length) await walk(it.items);
    }
    groupsOf.push(g);
  };
  await walk(ol);
  // The bookmark level that holds the sizes is the one yielding the most multi-page sections; a parent like "Pattern pages"
  // loses to its own children.
  let best = [];
  for (const g of groupsOf) { const s = toSections(all, g, doc.numPages); if (s.length > best.length) best = s; }
  return best;
}

// No outline: designers sometimes print a clickable size index ("33 EU — p. 6") on the first pages.
async function linkSections(doc) {
  const all = [], byShape = new Map();
  for (let p = 0; p < Math.min(doc.numPages, 6); p++) {
    const page = await doc.getPage(p + 1), links = (await page.getAnnotations()).filter(a => a.subtype === "Link" && a.dest);
    if (!links.length) continue;
    const items = (await page.getTextContent()).items.filter(t => t.str.trim());
    for (const a of links) {
      const start = await destPage(doc, a.dest); if (start == null) continue;
      const [x0, y0, x1, y1] = a.rect;
      const text = items.filter(t => t.transform[4] < x1 && t.transform[4] + t.width > x0 && t.transform[5] < y1 && t.transform[5] + (t.height || 8) > y0)
        .sort((a, b) => a.transform[4] - b.transform[4]).map(t => t.str).join(" ");
      const e = { label: cleanLabel(text).replace(/\s*[—–-]+\s*p\.?\s*\d+\s*$/i, ""), start };
      all.push(e);
      // Index entries share a shape once numbers are blanked ("## EU"); links to other chapters don't.
      if (usable(e)) { const k = e.label.replace(/\d+/g, "#"); (byShape.get(k) ?? byShape.set(k, []).get(k)).push(e); }
    }
    page.cleanup();
  }
  let best = [];
  for (const g of byShape.values()) { const s = toSections(all, g, doc.numPages); if (s.length > best.length) best = s; }
  return best;
}

export async function inspect(buf, { log = () => {} } = {}) {
  const task = openPdf(buf);
  try {
    const doc = await task.promise, pages = [], edges = [];
    for (let i = 0; i < doc.numPages; i++) {
      if (i % 10 === 0) log(`Reading page ${i + 1} of ${doc.numPages}`);
      const page = await doc.getPage(i + 1), vp = page.getViewport({ scale: 1 });
      const img = await render(page, THUMB_DPI);
      const thumb = await sharp(Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length), { raw: { width: img.w, height: img.h, channels: 1 } })
        .resize({ width: THUMB_W }).toColourspace("b-w").png().toBuffer();
      edges.push(pageEdges(img, THUMB_DPI));
      pages.push({ index: i, wMm: Math.round(vp.width / 72 * 254) / 10, hMm: Math.round(vp.height / 72 * 254) / 10, tile: !!borderBox(img, THUMB_DARK), thumb });
    }
    // Letter-labeled patterns are tiled by their letters (tile() tries that first), so their piece pages are the default
    // selection; the boxes some of their pages carry would otherwise pass for tile frames.
    const lettered = new Set(await labeledPages(doc));
    if (lettered.size) for (const p of pages) p.tile = lettered.has(p.index);
    // Full-size pages that butt edge to edge have no tile frames; they are the default selection when they join.
    if (pages.length > 1 && !pages.some(p => p.tile) && planGrid(edges)) for (const p of pages) p.tile = true;
    log("Looking for size sections");
    let sections = await outlineSections(doc).catch(() => []);
    if (sections.length < 2) sections = await linkSections(doc).catch(() => []);
    return { pages, sections: sections.length >= 2 ? sections : [] };
  } finally { await task.destroy(); }
}
