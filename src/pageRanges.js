// 1-based range text ("8-15, 20") <-> 0-based page index sets.

/** Parse `text` against `n` pages: { pages: Set<number> } on success (empty text = no pages), { error } with a short hint otherwise. */
export function parseRanges(text, n) {
  const pages = new Set();
  for (const tok of text.split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:\s*[-–—]\s*(\d+))?$/.exec(tok.replace(/\s+/g, ""));
    if (!m) return { error: `“${tok}” isn’t a page or range. Try 8-15, 20.` };
    const a = +m[1], b = m[2] ? +m[2] : a;
    if (a < 1 || b > n) return { error: `Pages run from 1 to ${n}.` };
    if (a > b) return { error: `“${tok}” runs backwards. Write it as ${b}-${a}.` };
    for (let i = a; i <= b; i++) pages.add(i - 1);
  }
  return { pages };
}

/** Compact, sorted 1-based text for a set of 0-based indexes: runs collapse to "a-b". */
export function formatRanges(set) {
  const s = [...set].sort((a, b) => a - b), out = [];
  for (let i = 0; i < s.length; ) {
    let j = i; while (s[j + 1] === s[j] + 1) j++;
    out.push(j > i ? `${s[i] + 1}-${s[j] + 1}` : `${s[i] + 1}`); i = j + 1;
  }
  return out.join(", ");
}
