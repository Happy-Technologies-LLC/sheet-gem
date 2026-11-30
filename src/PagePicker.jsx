import { useEffect, useRef } from "react";

/** Thumbnail grid of every PDF page; click toggles, shift-click extends a range. `focus` ({ i, n }) scrolls page i into view. */
export default function PagePicker({ pages, sel, onToggle, focus }) {
  const ref = useRef(null);
  useEffect(() => {
    if (focus) ref.current?.querySelector(`[data-i="${focus.i}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focus]);
  return (
    <div className="pagepick" ref={ref}>
      <p className="pagepick-hint">Click pages to select them. Shift-click to select a range. Faded pages look like instructions, not tiles.</p>
      <div className="pagegrid" role="group" aria-label="Pattern pages">
        {pages.map(p => (
          <button key={p.index} data-i={p.index} type="button" aria-pressed={sel.has(p.index)}
            className={"pg" + (sel.has(p.index) ? " on" : "") + (p.tile ? "" : " notile")}
            title={p.tile ? undefined : "No tile border found: probably an instruction page"}
            onClick={e => onToggle(p.index, e.shiftKey)}>
            <img src={p.thumb} alt="" draggable={false} style={{ aspectRatio: `${p.wMm} / ${p.hMm}` }} />
            <span className="pgn">{sel.has(p.index) && <i className="fa-solid fa-check" aria-hidden="true" />}{p.index + 1}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
