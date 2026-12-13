import { useEffect, useState, useCallback, useRef } from "react";
import Diamond from "./Diamond.jsx";
import GlitterText from "./GlitterText.jsx";
import PagePicker from "./PagePicker.jsx";
import { parseRanges, formatRanges } from "./pageRanges.js";
import { useSheetZoom } from "./useSheetZoom.js";

const PAPERS = [
  { id: "A0", dims: "841 × 1189 mm" }, { id: "A1", dims: "594 × 841 mm" }, { id: "A2", dims: "420 × 594 mm" },
  { id: "A3", dims: "297 × 420 mm" }, { id: "ARCH-D", dims: "24 × 36 in" }, { id: "ARCH-E", dims: "36 × 48 in" },
  { id: "ROLL", dims: "Any length" }, { id: "CUSTOM", dims: "Width × height" },
  { id: "FIT", dims: "To contents · projector" },
];
const api = window.tiler;
const baseName = p => p.split(/[\\/]/).pop();
const ipcMsg = e => String(e.message || e).replace(/^Error invoking remote method '[\w-]+': (Error: )?/, "");

export default function App() {
  const [file, setFile] = useState(null);
  const [paper, setPaper] = useState("A0");
  const [roll, setRoll] = useState(914);
  const [custom, setCustom] = useState({ w: 841, h: 1189 });
  const [margin, setMargin] = useState(10);
  const [gap, setGap] = useState(10);
  const [rotate, setRotate] = useState(true);
  const [keepSeams, setKeepSeams] = useState(false);
  const [boldLines, setBoldLines] = useState(true);
  const [pageMarks, setPageMarks] = useState(false);
  const [state, setState] = useState("idle"); // idle | running | done | error
  const [step, setStep] = useState("");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(null);
  const [dragging, setDragging] = useState(false);
  // Page picker: `pages` is null until the PDF has been inspected (or if inspecting failed). `sel` holds 0-based indexes;
  // `text` is the 1-based range field, kept in step with `sel` (typing updates `sel` only when the text parses).
  const [pages, setPages] = useState(null);
  const [sections, setSections] = useState([]);
  const [sel, setSel] = useState(() => new Set());
  const [text, setText] = useState("");
  const [hint, setHint] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [board, setBoard] = useState("pages"); // what the board shows once a result exists: "pages" | "layout"
  const [focus, setFocus] = useState(null);
  const inspectSeq = useRef(0), anchor = useRef(null);

  useEffect(() => api?.onLog(t => setStep(t)), []);

  const select = arr => { const s = new Set(arr); setSel(s); setText(formatRanges(s)); setHint(""); };

  const choose = useCallback(async path => {
    if (!path) return;
    if (!/\.pdf$/i.test(path)) { setError("That file isn’t a PDF. Choose the pattern’s PDF file."); setState("error"); return; }
    const id = ++inspectSeq.current; // a newer pick makes any inspect still in flight stale
    setFile({ path, name: baseName(path) }); setResult(null); setSaved(null); setError(""); setState("idle");
    setPages(null); setSections([]); setSel(new Set()); setText(""); setHint(""); anchor.current = null; setFocus(null);
    setBoard("pages"); setInspecting(true); setStep("Reading pages");
    try {
      const { pages: ps, sections: ss } = await api.inspect(path);
      if (id !== inspectSeq.current) return;
      setPages(ps); setSections(ss);
      // With size sections the user picks a size; otherwise start from every page that looks like a tile.
      select(ss.length ? [] : ps.filter(p => p.tile).map(p => p.index));
      setInspecting(false);
    } catch (e) {
      if (id !== inspectSeq.current) return;
      setInspecting(false);
      const msg = ipcMsg(e);
      if (msg === "Cancelled") { setFile(null); return; }
      setError(msg); setState("error");
    }
  }, []);

  const n = pages?.length ?? 0;
  const tilePages = pages ? pages.filter(p => p.tile).map(p => p.index) : [];
  const secIdx = sections.findIndex(s => s.pages.length === sel.size && s.pages.every(i => sel.has(i)));
  const busy = state === "running" || inspecting;
  const canRun = !!file && !inspecting && (!pages || sel.size > 0);

  const toggle = (i, shift) => {
    const next = new Set(sel);
    if (shift && anchor.current != null) { const [a, b] = anchor.current < i ? [anchor.current, i] : [i, anchor.current]; for (let k = a; k <= b; k++) next.add(k); }
    else if (!next.delete(i)) next.add(i);
    anchor.current = i; setSel(next); setText(formatRanges(next)); setHint("");
  };
  const typeText = v => {
    setText(v);
    const r = parseRanges(v, n);
    if (r.error) setHint(r.error); else { setHint(""); setSel(r.pages); }
  };
  const pickSection = e => {
    const s = sections[e.target.value]; if (!s) return;
    select(s.pages); setBoard("pages"); setFocus({ i: s.pages[0] });
  };

  const paperSpec = paper === "ROLL" ? `ROLL${roll}` : paper === "CUSTOM" ? `${custom.w}x${custom.h}mm` : paper;

  async function run() {
    setState("running"); setStep("Starting"); setResult(null); setSaved(null); setError("");
    try {
      const opts = { paper: paperSpec, margin: +margin, gap: +gap, rotate, keepSeams, boldLines, removePageMarks: pageMarks };
      if (pages) opts.pages = [...sel].sort((a, b) => a - b);
      const res = await api.run(file.path, opts);
      setResult({ ...res, fit: paper === "FIT", suffix: paper === "CUSTOM" ? "custom" : paper === "FIT" ? "fit" : paperSpec });
      setBoard("layout"); setState("done");
    } catch (e) {
      const msg = ipcMsg(e);
      if (msg === "Cancelled") { setState("idle"); return; }
      setError(msg.includes("larger than the sheet")
        ? "One piece is bigger than this paper. Pick a larger size or a plotter roll."
        : msg.includes("No tile border")
        ? "No tiled pages found in the selected pages. Select only the pattern pages (not the cover or instructions); each needs a border box."
        : msg.includes("No pattern pieces")
        ? "No pattern pieces found in the selected pages. This pattern's layout may not be supported, or only instruction pages are selected."
        : msg);
      setState("error");
    }
  }

  async function save() {
    const p = await api.save(file.name.replace(/\.pdf$/i, "") + `-${result.suffix}.pdf`);
    if (p) setSaved(p);
  }

  const onDrop = e => {
    e.preventDefault(); setDragging(false);
    const f = e.dataTransfer.files[0]; if (f && !busy) choose(api.pathFor(f));
  };

  const r = result?.report;
  const showLayout = !!result && state !== "running" && (board === "layout" || !pages);
  const showGrid = !!pages && !inspecting && state !== "running" && !showLayout;
  const view = useSheetZoom(showLayout ? r.paperMm : null);
  return (
    <div className="app" onDragOver={e => { e.preventDefault(); setDragging(true); }}
         onDragLeave={e => { if (e.currentTarget === e.target) setDragging(false); }} onDrop={onDrop}>
      <div className="titlebar" aria-hidden="true" />
      <aside className="panel">
        <header className="brand">
          <div className="logo">
            <Diamond />
            <div className="logo-text">
              <div className="wordmark"><GlitterText text="Sheet Gem" font={'"Dancing Script", cursive'} size={40} /></div>
              <div className="tagline">Jewels by Juls · Philadelphia</div>
            </div>
          </div>
          <h1>Turn a tape-together pattern into one big <em>sheet</em></h1>
          <p>Sheet Gem lays every piece out at true scale, ready for the print shop.</p>
        </header>

        <section>
          <h2 className="eyebrow">Pattern</h2>
          <button className={"file" + (file ? " has" : "")} onClick={async () => choose(await api.pickPdf())} disabled={state === "running"}>
            <i className={"fa-regular " + (file ? "fa-file-pdf" : "fa-folder-open")} aria-hidden="true" />
            {file ? <span><strong>{file.name}</strong><small>Choose a different file</small></span>
                  : <span><strong>Choose a pattern PDF</strong><small>or drop it anywhere in this window</small></span>}
          </button>
        </section>

        {pages && (
          <section>
            <h2 className="eyebrow">Pages</h2>
            {sections.length > 0 && (
              <label className="num sizepick">
                <span>Size</span>
                <select value={secIdx < 0 ? "" : String(secIdx)} onChange={pickSection} disabled={busy}>
                  <option value="">Choose a size…</option>
                  {sections.map((s, i) => <option key={i} value={i}>{s.label}</option>)}
                </select>
              </label>
            )}
            <label className="num">
              <span>Pages to combine</span>
              <input className={"pages-input" + (hint ? " bad" : "")} type="text" value={text} placeholder="e.g. 8-15, 20" spellCheck="false" autoComplete="off"
                disabled={busy} aria-invalid={!!hint} onChange={e => typeText(e.target.value)} onBlur={() => !hint && setText(formatRanges(sel))} />
            </label>
            {hint && <p className="field-hint" role="status">{hint}</p>}
            <div className="pagebtns">
              <button className="chip" disabled={busy || !tilePages.length} onClick={() => select(tilePages)}>All pattern pages</button>
              <button className="chip" disabled={busy || !sel.size} onClick={() => select([])}>Clear</button>
              <span className="count" aria-live="polite">{sel.size === 0 ? "No pages selected" : `${sel.size} ${sel.size === 1 ? "page" : "pages"} selected`}</span>
            </div>
          </section>
        )}

        <section>
          <h2 className="eyebrow">Paper</h2>
          <div className="papers" role="radiogroup" aria-label="Paper size">
            {PAPERS.map(p => (
              <label key={p.id} className={"paper" + (paper === p.id ? " on" : "") + (p.id === "FIT" ? " wide" : "")}>
                <input type="radio" name="paper" value={p.id} checked={paper === p.id} onChange={() => setPaper(p.id)} />
                <span className="pid">{p.id === "ROLL" ? "Roll" : p.id === "CUSTOM" ? "Custom" : p.id === "FIT" ? "Fit" : p.id}</span>
                <span className="pdims">{p.dims}</span>
              </label>
            ))}
          </div>
          {paper === "ROLL" && (
            <div className="fields"><Num label="Roll width" value={roll} onChange={setRoll} unit="mm" /></div>
          )}
          {paper === "CUSTOM" && (
            <div className="fields">
              <Num label="Width" value={custom.w} onChange={w => setCustom({ ...custom, w })} unit="mm" />
              <Num label="Height" value={custom.h} onChange={h => setCustom({ ...custom, h })} unit="mm" />
            </div>
          )}
        </section>

        <section>
          <h2 className="eyebrow">Layout</h2>
          <div className="fields">
            <Num label="Margin" value={margin} onChange={setMargin} unit="mm" />
            <Num label="Spacing" value={gap} onChange={setGap} unit="mm" />
          </div>
          <Toggle label="Turn pieces to save paper" checked={rotate} onChange={setRotate} />
          <Toggle label="Keep the page grid lines" checked={keepSeams} onChange={setKeepSeams} />
          <Toggle label="Darken thin lines for printing" checked={boldLines} onChange={setBoldLines} />
          <Toggle label="Remove page letters and numbers (check the result)" checked={pageMarks} onChange={setPageMarks} />
        </section>

        <footer className="actions">
          {busy ? (
            <div className="running">
              <div className="bar"><i /></div>
              <p aria-live="polite">{step}…</p>
              <button className="secondary small" onClick={() => api.cancel()}><i className="fa-solid fa-xmark" aria-hidden="true" /> Cancel</button>
            </div>
          ) : (
            <>
              <button className={result ? "secondary" : "primary"} disabled={!canRun} onClick={run}><i className="fa-solid fa-scissors" aria-hidden="true" /> {result ? "Combine again" : "Combine pattern"}</button>
              {pages && !sel.size && <p className="hint"><i className="fa-solid fa-hand-pointer" aria-hidden="true" /> {sections.length ? "Choose a size, or click the pages you want." : "Click the pages you want to combine."}</p>}
            </>
          )}
          {state === "error" && <p className="error" role="alert">{error}</p>}
          {state === "done" && r && (
            <div className="done">
              <p className="summary">
                {r.joinedPages ? `Joined ${r.joinedPages} full-size pages edge to edge, ${Math.round(r.paperMm[0])} × ${Math.round(r.paperMm[1])} mm. Colors and line weights are kept. Paper size, bold and rotate don't apply to a whole-page join.` : <>
                {r.pieces} {r.pieces === 1 ? "piece" : "pieces"} from {r.tiles} {r.tiles === 1 ? "page" : "pages"}
                {r.grid && !result.fit && r.tiles > 1 ? ` (${r.grid[0]} rows of ${r.grid[1]})` : ""} on{" "}
                {result.fit ? `one sheet, ${Math.round(r.paperMm[0])} × ${Math.round(r.paperMm[1])} mm` : r.sheets === 1 ? "one sheet" : `${r.sheets} sheets`}.{r.rotated ? ` ${r.rotated} turned to fit.` : ""}
                {r.matchMarks ? ` Removed ${r.matchMarks} page-matching ${r.matchMarks === 1 ? "mark" : "marks"}.` : ""}</>}
              </p>
              <button className="primary" onClick={save}><i className="fa-solid fa-download" aria-hidden="true" /> Save PDF</button>
              {saved && <p className="saved"><i className="fa-solid fa-circle-check" aria-hidden="true" /> Saved. <button className="link" onClick={() => api.reveal(saved)}>Show in folder</button></p>}
              <p className="hint"><i className="fa-solid fa-ruler" aria-hidden="true" /> {result.fit ? "Load the PDF into your projector software at 100% scale, then check the test square." : "Print at 100% (Actual Size), then measure the test square before you cut."}</p>
            </div>
          )}
        </footer>
      </aside>

      <main className="board"><div className="melamine">
        <div ref={view.matRef} style={view.matStyle} className={"mat" + (dragging ? " drag" : "") + (view.matStyle ? " scaled" : "")}>
        {showLayout ? (
          <div className="sheets">
            {result.previews.map((src, i) => (
              <figure key={i}>
                <img src={src} alt={`Sheet ${i + 1} preview`} style={{ width: view.sheetWidthPx }} onLoad={i === 0 ? view.onSheetLoad : undefined} />
                <figcaption>Sheet {i + 1} of {result.previews.length}, {Math.round(r.paperMm[0])} × {Math.round(r.paperMm[1])} mm</figcaption>
              </figure>
            ))}
          </div>
        ) : showGrid && !dragging ? (
          <PagePicker pages={pages} sel={sel} onToggle={toggle} focus={focus} />
        ) : (
          <div className="empty">
            <i className={"fa-solid " + (dragging ? "fa-file-arrow-down" : busy ? "fa-scissors spin" : "fa-ruler-combined")} aria-hidden="true" />
            <h2>{dragging ? "Drop to load the pattern" : inspecting ? "Reading your pattern" : state === "running" ? "Laying out your pieces" : "Your layout appears here"}</h2>
            {inspecting && !dragging && <p aria-live="polite">{step}…</p>}
            {!busy && !dragging && <p>Choose a pattern PDF, pick its pages and a paper size, then press Combine pattern.</p>}
          </div>
        )}
        </div>
        {result && state !== "running" && (
          <div className="zoombar" role="toolbar" aria-label="View">
            {pages && (
              <div className="seg" role="group" aria-label="Show">
                <button aria-pressed={showLayout} onClick={() => setBoard("layout")}><i className="fa-solid fa-table-cells-large" aria-hidden="true" /> Layout</button>
                <button aria-pressed={!showLayout} onClick={() => setBoard("pages")}><i className="fa-regular fa-file-lines" aria-hidden="true" /> Pages</button>
              </div>
            )}
            {showLayout && <>
              {view.scaleLabel && <span className="scale" title="Grid squares are drawn at the sheet's true scale"><i className="fa-regular fa-square" aria-hidden="true" /> = {view.scaleLabel}</span>}
              <button onClick={view.zoomOut} aria-label="Zoom out"><i className="fa-solid fa-minus" aria-hidden="true" /></button>
              <button className="pct" onClick={view.fitView} title="Fit to mat">{view.zoom === 1 ? "Fit" : `${Math.round(view.zoom * 100)}%`}</button>
              <button onClick={view.zoomIn} aria-label="Zoom in"><i className="fa-solid fa-plus" aria-hidden="true" /></button>
            </>}
          </div>
        )}
      </div></main>
    </div>
  );
}

function Num({ label, value, onChange, unit }) {
  return (
    <label className="num">
      <span>{label}</span>
      <span className="box"><input type="number" min="0" value={value} onChange={e => onChange(e.target.value)} /><em>{unit}</em></span>
    </label>
  );
}
function Toggle({ label, checked, onChange }) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
      <span className="sw" aria-hidden="true" /><span>{label}</span>
    </label>
  );
}
