// Letter-labeled patterns (Pine Patterns and similar). Pages carry no tile frame. Each holds whole pieces or fragments of
// pieces, and a piece that was cut to fit the paper ends in a straight edge with a capital letter just inside it. The same
// letter sits inside the matching edge of the fragment it continues into, on another page or beside it on the same one
// ("A" on the right edge of one page, "A" on the left edge of the next). Fragments are joined by laying matching edges
// on top of each other, letters on the same spot along the edge, then erasing the doubled cut line and the letters.
// Everything is read from the PDF itself: the letters from its text layer, the cut lines from the rendered page.
import { dilate, erode, label, fillHoles } from "./image.js";

const INK = 170;                       // line detection cut-off (hairlines anti-alias to light greys)
const DIRS = [{ ax: 0, s: 1 }, { ax: 0, s: -1 }, { ax: 1, s: 1 }, { ax: 1, s: -1 }]; // edge normals: right, left, down, up
const mmOf = (v, dpi) => Math.round(v / 25.4 * dpi);

// Text-layer items of a page: their pixel box at the render scale, font size and string.
async function readText(page, vp) {
  const { items } = await page.getTextContent(), out = [];
  for (const t of items) {
    const str = t.str.trim(); if (!str) continue;
    const [a, b, c, d, e, f] = t.transform, size = Math.hypot(a, b), vs = Math.hypot(c, d) || size;
    const xs = [], ys = [];
    for (const x of [0, t.width]) for (const y of [-0.25 * size, 0.85 * size]) {
      const [px, py] = vp.convertToViewportPoint(e + a / size * x + c / vs * y, f + b / size * x + d / vs * y); xs.push(px); ys.push(py);
    }
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    out.push({ str, size, x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 });
  }
  return out;
}

// Letters of one size that sit on a page more than once are candidates for join labels. The same letter set in a smaller
// font (a "(A)" in the instructions) is a different group, which is how an instruction page can't spoil a pair.
function letterGroups(texts) {
  const by = new Map();
  texts.forEach((items, page) => items.forEach(it => {
    if (/^[A-Z]$/.test(it.str)) (by.get(it.str) ?? by.set(it.str, []).get(it.str)).push({ page, it });
  }));
  const groups = [];
  for (const [letter, occ] of by) {
    occ.sort((p, q) => p.it.size - q.it.size);
    let g = [];
    for (const o of occ) {
      if (g.length && o.it.size > g[0].it.size * 1.08) { groups.push({ letter, occ: g }); g = []; }
      g.push(o);
    }
    groups.push({ letter, occ: g });
  }
  return groups.filter(g => g.occ.length >= 2 && g.occ.length <= 8);
}

// Erase the glyph of letter `it` and return its ink box. Only ink blobs lying inside the letter's own text box go, so a
// cut line a few millimetres away is untouched.
function eraseGlyph(img, it, dpi) {
  const { data, w, h } = img, pad = mmOf(2, dpi);
  const x0 = Math.max(Math.floor(it.x0) - pad, 0), y0 = Math.max(Math.floor(it.y0) - pad, 0), x1 = Math.min(Math.ceil(it.x1) + pad, w), y1 = Math.min(Math.ceil(it.y1) + pad, h);
  const cw = x1 - x0, ch = y1 - y0, m = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) m[y * cw + x] = data[(y0 + y) * w + x0 + x] < 200 ? 1 : 0;
  const { n, boxes } = label(dilate(m, cw, ch, 1), cw, ch);
  let u = null;
  for (let id = 1; id <= n; id++) {
    const b = boxes[id]; if (b.x0 === 0 || b.y0 === 0 || b.x1 === cw || b.y1 === ch) continue;   // runs off the crop: a line, not a glyph
    const cx = x0 + (b.x0 + b.x1) / 2, cy = y0 + (b.y0 + b.y1) / 2;
    if (cx < it.x0 || cx > it.x1 || cy < it.y0 || cy > it.y1) continue;
    u = u ? { x0: Math.min(u.x0, b.x0), y0: Math.min(u.y0, b.y0), x1: Math.max(u.x1, b.x1), y1: Math.max(u.y1, b.y1) } : { ...b };
  }
  if (!u) return null;
  const g = { x0: x0 + u.x0 + 1, y0: y0 + u.y0 + 1, x1: x0 + u.x1 - 1, y1: y0 + u.y1 - 1 };      // the dilation by 1 added a pixel each side
  for (let y = g.y0 - 2; y <= g.y1 + 2; y++) for (let x = g.x0 - 2; x <= g.x1 + 2; x++) if (x >= 0 && y >= 0 && x < w && y < h) data[y * w + x] = 255;
  return { cx: (g.x0 + g.x1) / 2, cy: (g.y0 + g.y1) / 2, hw: (g.x1 - g.x0) / 2, hh: (g.y1 - g.y0) / 2 };
}

// Continuation parts of a piece carry its number in pale grey. whitenPaper removes the broad strokes but leaves their
// anti-aliased fringes as specks, so inside a number's box every light pixel with no dark ink within 2 px is wiped. Dark
// ink under the box (stitch holes, outlines) keeps its own fringe.
function wipePale(img, it) {
  const { data, w, h } = img, x0 = Math.max(Math.floor(it.x0), 0), x1 = Math.min(Math.ceil(it.x1), w), y0 = Math.max(Math.floor(it.y0), 0), y1 = Math.min(Math.ceil(it.y1), h);
  const dark = (x, y) => { for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < w && yy < h && data[yy * w + xx] < 150) return true; } return false; };
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (data[y * w + x] >= 150 && data[y * w + x] < 245 && !dark(x, y)) data[y * w + x] = 255;
}

// Whole-page pieces at 1/4 resolution, the way tile() finds them: outlines (with everything inside them) are components,
// closed and filled so that dotted stitch lines, holes and text inside an outline belong to it. Only components of piece
// size qualify (a strip of the narrowest kind is about 9 mm wide), everything else on the page is furniture.
function fragments(img, dpi) {
  const { data, w, h } = img, f = 4, s = dpi / f / 25.4, sw = Math.floor(w / f), sh = Math.floor(h / f), cell = v => Math.round(v * s);
  let sm = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let min = 255; for (let dy = 0; dy < f; dy++) { const o = (y * f + dy) * w + x * f; for (let dx = 0; dx < f; dx++) if (data[o + dx] < min) min = data[o + dx]; }
    sm[y * sw + x] = min < 200 ? 1 : 0;
  }
  sm = dilate(sm, sw, sh, 2);
  const { lab, n, boxes } = label(sm, sw, sh), area = b => (b.y1 - b.y0) * (b.x1 - b.x0);
  const order = [...Array(n).keys()].map(i => i + 1).sort((a, b) => area(boxes[b]) - area(boxes[a]));
  const minShort = cell(5), minLong = cell(15), minThick = cell(3), closeR = cell(6), pad = closeR + 2, out = [];
  for (const id of order) {
    const b = boxes[id]; let host = null;
    for (const p of out) {
      if (b.x0 < p.x0 || b.y0 < p.y0 || b.x1 > p.x0 + p.w || b.y1 > p.y0 + p.h) continue;
      let inside = 0, tot = 0;
      for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) if (lab[y * sw + x] === id) { tot++; inside += p.fill[(y - p.y0) * p.w + x - p.x0]; }
      if (inside / tot > 0.9) { host = p; break; }
    }
    if (host) { host.ids.add(id); continue; }
    const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
    if (Math.min(bw, bh) < minShort || Math.max(bw, bh) < minLong) continue;
    const x0 = Math.max(b.x0 - pad, 0), y0 = Math.max(b.y0 - pad, 0), x1 = Math.min(b.x1 + pad, sw), y1 = Math.min(b.y1 + pad, sh), pw = x1 - x0, ph = y1 - y0;
    const m = new Uint8Array(pw * ph);
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) m[y * pw + x] = lab[(y + y0) * sw + x + x0] === id ? 1 : 0;
    const fill = fillHoles(erode(dilate(m, pw, ph, closeR), pw, ph, closeR), pw, ph);
    let filled = 0; for (let i = 0; i < m.length; i++) { fill[i] |= m[i]; filled += fill[i]; }
    // A scale bar with its caption has the extent of a strip but is a hairline, so the area it covers gives it away
    if (filled < minThick * Math.max(bw, bh)) continue;
    out.push({ x0, y0, w: pw, h: ph, fill, ids: new Set([id]) });
  }
  return out.map(p => {
    const loc = new Uint8Array(p.w * p.h);
    for (let y = 0; y < p.h; y++) for (let x = 0; x < p.w; x++) if (p.fill[y * p.w + x] || p.ids.has(lab[(y + p.y0) * sw + x + p.x0])) loc[y * p.w + x] = 1;
    return { x0: p.x0, y0: p.y0, w: p.w, h: p.h, mask: dilate(loc, p.w, p.h, 3), loc, f };
  });
}
const within = (fr, x, y) => { const cx = (x / fr.f | 0) - fr.x0, cy = (y / fr.f | 0) - fr.y0; return cx >= 0 && cy >= 0 && cx < fr.w && cy < fr.h && fr.loc[cy * fr.w + cx] === 1; };

// Fraction of the samples along [a0-win, a0+win] at normal coordinate n that are inked, for an edge whose normal is d.
function inked(img, d, n, a0, win) {
  const { data, w, h } = img; let c = 0;
  for (let a = a0 - win; a <= a0 + win; a++) {
    const x = d.ax === 0 ? n : a, y = d.ax === 0 ? a : n;
    if (x >= 0 && y >= 0 && x < w && y < h && data[y * w + x] < INK) c++;
  }
  return c / (2 * win + 1);
}

// The nearest solid line beyond the letter in direction d (within 20 mm), its position and thickness.
function scanDir(img, g, d, dpi) {
  const win = mmOf(2.5, dpi), a0 = Math.round(d.ax === 0 ? g.cy : g.cx), n0 = d.ax === 0 ? g.cx : g.cy, half = d.ax === 0 ? g.hw : g.hh;
  const n1 = Math.round(n0 + d.s * (half + mmOf(0.3, dpi))), reach = mmOf(20, dpi), { data, w } = img;
  for (let k = 0; k <= reach; k++) {
    const n = n1 + d.s * k; if (inked(img, d, n, a0, win) < 0.9) continue;
    let sum = 0, wt = 0, m = n;
    // centre of the line: darkness-weighted over the rows it spans, so a hairline straddling two pixel rows lands between them
    for (; inked(img, d, m, a0, win) >= 0.9 || m === n; m += d.s) {
      for (let a = a0 - win; a <= a0 + win; a++) { const v = 255 - data[(d.ax === 0 ? a * w + m : m * w + a)]; sum += m * v; wt += v; }
    }
    return { n: sum / wt, thick: Math.abs(m - n), dist: Math.abs(sum / wt - n0) };
  }
  return null;
}

// Where along the edge the line runs: from the letter's own position outwards while the line is inked (gaps up to 3 px).
function lineExtent(img, d, n, a0) {
  const { data, w, h } = img, nr = Math.round(n);
  const on = a => { for (let k = -1; k <= 1; k++) { const x = d.ax === 0 ? nr + k : a, y = d.ax === 0 ? a : nr + k; if (x >= 0 && y >= 0 && x < w && y < h && data[y * w + x] < INK) return true; } return false; };
  const lim = d.ax === 0 ? h : w, run = s => { let a = Math.round(a0), gap = 0, last = a; while (a >= 0 && a < lim && gap <= 3) { if (on(a)) { last = a; gap = 0; } else gap++; a += s; } return last; };
  return [run(-1), run(1)];
}

// The cut edge a letter marks: the line it sits just inside. A real edge has the interior on its far side; a letter set in a
// narrow strip is also near the two long sides, but those come in a pair, one each side, so they cancel.
function findEdge(img, g, dpi) {
  const c = DIRS.map(d => scanDir(img, g, d, dpi)), slack = mmOf(4, dpi);
  let best = null;
  c.forEach((e, i) => {
    if (!e || e.dist > mmOf(15, dpi)) return;
    const o = c[i ^ 1]; if (o && o.dist <= 2.5 * e.dist + slack) return;
    if (!best || e.dist < best.e.dist) best = { i, e };
  });
  if (!best) return null;
  const d = DIRS[best.i], a = d.ax === 0 ? g.cy : g.cx, [e0, e1] = lineExtent(img, d, best.e.n, a);
  return { dir: best.i, n: best.e.n, thick: best.e.thick, a, e0, e1 };
}

// Erase the cut line itself and nothing else: where ink stands beside the line (a stitch hole on it, the outline meeting it
// at a corner) the column is left alone, so outlines stay joined and holes stay whole.
function eraseLine(img, edge, dpi) {
  const { data, w, h } = img, d = DIRS[edge.dir], core = Math.ceil(edge.thick / 2) + 1, reach = core + mmOf(0.4, dpi), nr = Math.round(edge.n);
  const at = (a, k) => { const x = d.ax === 0 ? nr + k : a, y = d.ax === 0 ? a : nr + k; return x >= 0 && y >= 0 && x < w && y < h ? y * w + x : -1; };
  for (let a = edge.e0; a <= edge.e1; a++) {
    let beside = false;
    for (let k = core + 1; k <= reach && !beside; k++) for (const s of [-1, 1]) { const i = at(a, s * k); if (i >= 0 && data[i] < INK) { beside = true; break; } }
    if (beside) continue;
    for (let k = -core; k <= core; k++) { const i = at(a, k); if (i >= 0) data[i] = 255; }
  }
}

// Pair up the edges that carry one letter: one facing each way, best matched by the length of their cut line. Two copies of
// a strap printed on one page give a letter four times; any pairing of the ends then makes the same straps.
function pairEdges(occ) {
  const joins = [];
  for (const axis of [0, 2]) {
    const a = occ.filter(o => o.edge.dir === axis), b = occ.filter(o => o.edge.dir === axis + 1), cost = (p, q) => Math.abs((p.edge.e1 - p.edge.e0) - (q.edge.e1 - q.edge.e0));
    const used = new Set();
    for (const p of a) {
      let best = null;
      for (const q of b) if (!used.has(q) && q.frag !== p.frag && (!best || cost(p, q) < cost(p, best))) best = q;
      if (best) { used.add(best); joins.push([p, best]); }
    }
  }
  return joins;
}

// A page can hold pieces when it carries join letters, or a piece number and little else (instruction and diagram pages
// are full of text). Others are skipped.
const piecePages = (idx, texts, groups) => {
  const lettered = new Set(groups.flatMap(g => g.occ.map(o => o.page)));
  return idx.filter(i => lettered.has(i) || (texts.get(i).some(t => /^#\d+$/.test(t.str)) && texts.get(i).length <= 15));
};

// The pages of an open document that the letter path would read, for the page picker's default selection; [] when the
// document has no join letters.
export async function labeledPages(doc) {
  const idx = [...Array(doc.numPages).keys()], texts = new Map();
  for (const i of idx) { const page = await doc.getPage(i + 1); texts.set(i, await readText(page, page.getViewport({ scale: 1 }))); }
  const groups = letterGroups(texts);
  return groups.length ? piecePages(idx, texts, groups) : [];
}

export async function labeledPieces(buf, { dpi, pages, log = () => {}, host }) {
  const task = host.openPdf(buf), doc = await task.promise;
  try {
    const idx = pages ?? [...Array(doc.numPages).keys()], texts = new Map(), pageObj = new Map();
    for (const i of idx) { const page = await doc.getPage(i + 1); pageObj.set(i, page); texts.set(i, await readText(page, page.getViewport({ scale: dpi / 72 }))); }
    const groups = letterGroups(texts);
    if (!groups.length) return null;
    const wanted = piecePages(idx, texts, groups);
    const frags = [], occs = [];
    for (const i of wanted) {
      log(`Reading page ${i + 1}`);
      const img = await host.render(pageObj.get(i), dpi); host.whitenPaper(img.data, img.w, img.h, dpi);
      for (const t of texts.get(i)) if (/^#\d+$/.test(t.str)) wipePale(img, t);
      const mine = [];
      for (const g of groups) for (const o of g.occ) if (o.page === i) { const gl = eraseGlyph(img, o.it, dpi); if (gl) mine.push({ ...o, letter: g.letter, glyph: gl, group: g }); }
      const fs = fragments(img, dpi).map(fr => ({ ...fr, page: i, img, labels: [] }));
      for (const t of texts.get(i)) if (/#\d|^back$/i.test(t.str)) fs.find(fr => within(fr, t.cx, t.cy))?.labels.push(t.str);
      for (const o of mine) {
        const frag = fs.find(fr => within(fr, o.glyph.cx, o.glyph.cy)), edge = frag && findEdge(img, o.glyph, dpi);
        if (frag && edge) occs.push({ ...o, frag, edge });
      }
      frags.push(...fs);
    }
    const joins = [];
    for (const g of groups) joins.push(...pairEdges(occs.filter(o => o.group === g)));
    if (!joins.length) return null;
    log(`${joins.length} joins from letters ${[...new Set(joins.map(([p]) => p.letter))].sort().join("")}`);
    // Each join places one fragment against the other with their cut lines coincident and level along the edge. The two cut
    // lines are the same stretch of the piece's outline, so when they are as long as each other their ends line up exactly;
    // the letters, which the designer centres by eye, are only good to a few pixels and serve when the lines differ.
    const adj = new Map(frags.map(fr => [fr, []]));
    for (const [p, q] of joins) { adj.get(p.frag).push([p, q]); adj.get(q.frag).push([q, p]); }
    const pos = new Map(), clusters = [], mm = v => mmOf(v, dpi);
    const shift = (p, q) => { // where q's fragment sits relative to p's: {x, y}, p being the fixed one
      const same = Math.abs((p.edge.e1 - p.edge.e0) - (q.edge.e1 - q.edge.e0)) <= 3;
      const ap = same ? (p.edge.e0 + p.edge.e1) / 2 : p.edge.a, aq = same ? (q.edge.e0 + q.edge.e1) / 2 : q.edge.a;
      return DIRS[p.edge.dir].ax === 0 ? { x: p.edge.n - q.edge.n, y: ap - aq } : { x: ap - aq, y: p.edge.n - q.edge.n };
    };
    for (const root of frags) {
      if (pos.has(root) || !(adj.get(root).length || root.labels.length)) continue;
      pos.set(root, { x: 0, y: 0 }); const members = [root], queue = [root];
      while (queue.length) {
        const a = queue.shift();
        for (const [mine, theirs] of adj.get(a)) {
          const b = theirs.frag, pa = pos.get(a), s = shift(mine, theirs);
          if (pos.has(b)) { // an extra join closing a loop: report how far apart it would put the edges
            const pb = pos.get(b), off = Math.hypot(pa.x + s.x - pb.x, pa.y + s.y - pb.y);
            if (off > mm(1.5)) log(`join ${mine.letter}: edges off by ${(off / dpi * 25.4).toFixed(1)} mm`);
            continue;
          }
          pos.set(b, { x: pa.x + s.x, y: pa.y + s.y });
          members.push(b); queue.push(b);
        }
      }
      clusters.push(members);
    }
    // Cut lines go once every join is placed, then the fragments of a cluster are laid on one canvas.
    for (const [p, q] of joins) { eraseLine(p.frag.img, p.edge, dpi); eraseLine(q.frag.img, q.edge, dpi); }
    const imgs = [], used = new Set();
    for (const members of clusters) {
      const boxes = members.map(fr => { const o = pos.get(fr), ox = Math.round(o.x), oy = Math.round(o.y); return { fr, ox, oy, x0: fr.x0 * fr.f + ox, y0: fr.y0 * fr.f + oy, x1: (fr.x0 + fr.w) * fr.f + ox, y1: (fr.y0 + fr.h) * fr.f + oy }; });
      const X = Math.min(...boxes.map(b => b.x0)), Y = Math.min(...boxes.map(b => b.y0)), cw = Math.max(...boxes.map(b => b.x1)) - X, ch = Math.max(...boxes.map(b => b.y1)) - Y;
      const data = new Uint8Array(cw * ch).fill(255);
      for (const { fr, ox, oy } of boxes) {
        const { data: src, w: sw, h: sh } = fr.img;
        for (let cy = 0; cy < fr.h; cy++) for (let cx = 0; cx < fr.w; cx++) {
          if (!fr.mask[cy * fr.w + cx]) continue;
          for (let dy = 0; dy < fr.f; dy++) {
            const sy = (fr.y0 + cy) * fr.f + dy; if (sy >= sh) break;
            for (let dx = 0; dx < fr.f; dx++) {
              const sx = (fr.x0 + cx) * fr.f + dx; if (sx >= sw) break;
              const i = (sy + oy - Y) * cw + sx + ox - X, v = src[sy * sw + sx]; if (v < data[i]) data[i] = v;
            }
          }
        }
        used.add(fr.page);
      }
      // trim to the ink, with a millimetre of margin
      let x0 = cw, y0 = ch, x1 = 0, y1 = 0;
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (data[y * cw + x] < 245) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 < x0) continue;
      const m = mm(1); x0 = Math.max(x0 - m, 0); y0 = Math.max(y0 - m, 0); x1 = Math.min(x1 + m, cw - 1); y1 = Math.min(y1 + m, ch - 1);
      const w = x1 - x0 + 1, h = y1 - y0 + 1, out = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) out.set(data.subarray((y0 + y) * cw + x0, (y0 + y) * cw + x0 + w), y * w);
      imgs.push({ kind: "piece", data: out, w, h });
    }
    if (!imgs.length) return null;
    log(`${imgs.length} pieces from ${used.size} pages`);
    return { imgs, tiles: used.size, skipped: idx.filter(i => !used.has(i)), marks: joins.length * 2 };
  } finally { await task.destroy(); }
}
