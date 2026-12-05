// TE-0568 / LC3 — draw only the rows near the viewport. Windowed keeps a
// slice of `items` mounted: measured row heights feed prefix sums, the
// scroll position picks the slice, and two pads hold the skipped height
// so the scrollbar still tells the truth. Rows outside the slice never
// reach the DOM — the de_tasks board first-paints a few dozen cards, not
// every card in every column.
//
//   <Windowed items=${rows} estimate=${30} first=${40}>
//     ${(row, i, rowRef) => html`<div key=${row.id} ref=${rowRef}>…</div>`}
//   </Windowed>
//
// `pad` renders one spacer for a pixel height — the default is a div;
// the list view passes a table-row pad. `children` is called once per
// rendered row with (item, index, refCallback); the ref measures the row.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { html } from "../kit/index.js";

const rowKey = (items, i) => {
  const it = items[i];
  if (it && typeof it === "object") return it.key ?? it.id ?? i;
  return it ?? i;
};

// the nearest vertically scrolling ancestor — .col-body inside a board
// column, the document for the page-level views
const scrollParentOf = (el) => {
  for (let p = el?.parentElement; p && p !== document.body; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight + 1) return p;
  }
  return null;
};

// largest i with pref[i] <= y — the row index containing item-space y
const floorIdx = (pref, y) => {
  let lo = 0;
  let hi = pref.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pref[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};

const padDiv = (h, key) =>
  html`<div key=${key} class="te-win-space" style=${{ height: `${h}px`, flex: "0 0 auto" }} />`;

export const Windowed = ({ items, children, pad = padDiv, estimate = 96, overscan = 8, first = 36 }) => {
  const count = items.length;
  const heights = useRef(new Map()); // row key → px (offsetHeight + row gap)
  const els = useRef(new Map()); // row key → element
  const bindCache = useRef(new Map()); // row key → stable ref callback
  const scroller = useRef(null); // resolved scroll element; null = document or not yet known
  const gapPx = useRef({ sc: null, px: 0 });
  const [hv, setHv] = useState(0); // bump after measuring so the pads recompute
  const [win, setWin] = useState({ from: 0, to: Math.min(first, count) });
  const live = useRef(null);
  const winRef = useRef(win);

  // prefix sums of row heights — measured where known, the running
  // average elsewhere, so the pads hold the scrollbar at the right length
  const { pref, avg } = useMemo(() => {
    const hs = new Array(count);
    let m = 0;
    let s = 0;
    for (let i = 0; i < count; i++) {
      const h = heights.current.get(rowKey(items, i));
      hs[i] = h ?? null;
      if (h) {
        m++;
        s += h;
      }
    }
    const a = m ? s / m : estimate;
    const p = new Float64Array(count + 1);
    for (let i = 0; i < count; i++) p[i + 1] = p[i] + (hs[i] ?? a);
    return { pref: p, avg: a };
  }, [items, hv, count, estimate]);

  // clamp the slice into range — a shrunken list never renders out of bounds
  const w = (() => {
    const f = Math.min(win.from, count);
    const t = Math.min(win.to, count);
    return t > f ? { from: f, to: t } : { from: 0, to: Math.min(first, count) };
  })();
  winRef.current = w;
  live.current = { items, pref, avg, count, overscan, first };

  const scrollerEl = () => {
    if (scroller.current) return scroller.current;
    const anyEl = els.current.values().next().value;
    if (!anyEl) return null;
    const found = scrollParentOf(anyEl);
    if (found) scroller.current = found; // null stays unresolved — overflow can appear later
    return found;
  };

  const gapOf = (sc) => {
    const el = sc ?? document.scrollingElement ?? document.documentElement;
    if (gapPx.current.sc !== el) {
      const g = parseFloat(getComputedStyle(el).rowGap);
      gapPx.current = { sc: el, px: Number.isFinite(g) ? g : 0 };
    }
    return gapPx.current.px;
  };

  // pick the slice that covers the viewport — everything reads through
  // live.current so the scroll listener keeps the latest items/prefix
  const recenter = () => {
    const L = live.current;
    if (!L || !L.count) return;
    const w = winRef.current;
    const sc = scrollerEl();
    const firstEl = els.current.get(rowKey(L.items, w.from));
    if (!firstEl) return;
    const rowTop = firstEl.getBoundingClientRect().top;
    const isDoc = !sc;
    const vt = isDoc ? 0 : sc.getBoundingClientRect().top;
    const vb = isDoc ? window.innerHeight : sc.getBoundingClientRect().bottom;
    // item-space y of the viewport edges: the rendered block starts at
    // pref[w.from] and its first row sits rowTop px down the viewport
    const posTop = L.pref[w.from] + (vt - rowTop);
    const posBot = L.pref[w.from] + (vb - rowTop);
    const margin = L.overscan * L.avg;
    let from = Math.max(0, floorIdx(L.pref, posTop - margin));
    let to = Math.min(L.count, floorIdx(L.pref, posBot + margin) + 1);
    const minWin = Math.min(L.first, L.count);
    if (to - from < minWin) {
      from = Math.max(0, Math.min(from, L.count - minWin));
      to = Math.min(L.count, from + minWin);
    }
    if (from !== w.from || to !== w.to) setWin({ from, to });
  };

  // measure the mounted rows after every commit — heights feed the pads
  useEffect(() => {
    const g = gapOf(scrollerEl());
    let changed = false;
    for (const [key, el] of els.current) {
      const h = el.offsetHeight + g;
      if (h > 0 && Math.abs((heights.current.get(key) ?? -1) - h) > 0.5) {
        heights.current.set(key, h);
        changed = true;
      }
    }
    if (changed) setHv((v) => v + 1);
  });
  useEffect(() => {
    recenter();
  });

  useEffect(() => {
    let raf = 0;
    const on = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        recenter();
      });
    };
    // capture: scroll does not bubble, but the capture phase still
    // delivers a descendant scroller's events to window
    addEventListener("scroll", on, true);
    addEventListener("resize", on);
    on();
    return () => {
      removeEventListener("scroll", on, true);
      removeEventListener("resize", on);
      if (raf) cancelAnimationFrame(raf);
    };
    // recenter reads live.current — the first-render closure stays correct
  }, []);

  // one stable ref callback per row key — a fresh closure each render
  // would re-fire every ref (and break memoized row props)
  const bind = (i) => {
    const key = rowKey(items, i);
    let fn = bindCache.current.get(key);
    if (!fn) {
      fn = (el) => {
        if (el) els.current.set(key, el);
        else els.current.delete(key);
      };
      bindCache.current.set(key, fn);
    }
    return fn;
  };

  const slice = items.slice(w.from, w.to);
  const nodes = slice.map((it, j) => children(it, w.from + j, bind(w.from + j)));
  if (!pad) return nodes;
  const out = [];
  const topPad = pref[w.from];
  const botPad = pref[count] - pref[w.to];
  if (topPad > 0.5) out.push(pad(topPad, "te-window-pad-top"));
  out.push(...nodes);
  if (botPad > 0.5) out.push(pad(botPad, "te-window-pad-bot"));
  return out;
};
