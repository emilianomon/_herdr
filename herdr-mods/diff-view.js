import { div } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { settings, shared, setShared } from "herdr";
import { rowSpans, syntaxColors } from "./syntax.js";

export const PAINT_ROWS = 250, PAINT_BUDGET = 30000;
const FILE_ROW = 24, DIFF_ROW = 20, FILES_WIDTH = 280, FILES_MIN = 160, MAX_ROWS = 3000, MAX_TEXT = 2000;
// RESPONSIVE MODES (panels.md, stacked diff): a view narrower than this stacks the file list above the diff.
export const STACK_BELOW = 560;

export function diffRows(text) {
  const all = text.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
  if (first < 0) return null;
  let old = 0, next = 0;
  const rows = all.slice(first, first + MAX_ROWS).map((raw) => {
    const line = (raw.length > MAX_TEXT ? raw.slice(0, MAX_TEXT) + "…" : raw).replace(/\t/g, "    ");
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (m) { old = +m[1]; next = +m[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: line.slice(1) || " " };
    if (kind === "+") return { kind, number: next++, text: line.slice(1) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: line.slice(1) || " " }; }
    return { kind: "", text: line };
  });
  const more = all.length - first - MAX_ROWS;
  if (more > 0) rows.push({ kind: "", text: `… ${more} more lines not shown` });
  return rows;
}

// WORD WRAP: a diff row longer
// than the pane shows as several visual rows. `cols` = the columns that fit; a row breaks after its last space past
// half the line, else at the limit; an East Asian wide character (and any outside the BMP) takes two columns. Each
// visual row is { row, start, end, first }: the source row and the text range it shows, so syntax colors painted later
// still apply. `widths` (rowWidths, optional): each row's columns, so a row that fits costs nothing per width.
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g;
const wide = (cp) => cp > 0xffff || (cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3)
  || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)));

// Each row's width in columns (a pair of surrogates is two code units, so two columns already).
export function rowWidths(rows) {
  return rows.map((r) => r.text.length + (r.text.match(WIDE)?.length ?? 0));
}

export function wrapRows(rows, cols, widths = null) {
  const out = [];
  rows.forEach((row, k) => {
    const text = row.text, width = widths ? widths[k] : text.length * 2;
    if (!Number.isFinite(cols) || width <= cols) { out.push({ row, start: 0, end: text.length, first: true }); return; }
    const narrow = widths && width === text.length; // one column per code unit: index math only
    for (let start = 0; start < text.length;) {
      let i = start, space = -1;
      if (narrow) {
        i = Math.min(text.length, start + cols);
        if (i < text.length && (text.charCodeAt(i - 1) & 0xfc00) === 0xd800) i--; // never split a surrogate pair
        // The last space past half the chunk only (a scan back to the row's start would cost the square of its length).
        if (i < text.length) for (let k = i - 1; k + 1 > start + (i - start) / 2; k--) if (text.charCodeAt(k) === 32) { space = k + 1; break; }
      } else {
        for (let used = 0; i < text.length;) {
          const cp = text.codePointAt(i), w = wide(cp) ? 2 : 1;
          if (used + w > cols && i > start) break;
          used += w;
          i += cp > 0xffff ? 2 : 1;
          if (cp === 32) space = i;
        }
      }
      const end = i < text.length && space > start + (i - start) / 2 ? space : i;
      out.push({ row, start, end, first: start === 0 });
      start = end;
    }
  });
  return out;
}

// The spans of a row's [start, end) range (null when the row has no colors yet).
export function sliceSpans(spans, start, end) {
  if (!spans) return null;
  const out = [];
  let at = 0;
  for (const s of spans) {
    const a = at, b = at + s.text.length;
    at = b;
    if (b <= start || a === b) continue;
    if (a >= end) break;
    out.push({ kind: s.kind, text: s.text.slice(Math.max(0, start - a), Math.min(b, end) - a) });
  }
  return out;
}

function fileRow(f, i, selected, t) {
  const parts = f.path.split("/"), name = parts.pop();
  const sc = f.status === "A" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : t.blocked;
  return h_flex().id(`gdf-${i}`).h(FILE_ROW).flex_none().px(8).gap(8).items_center().cursor_pointer()
    .when(i === selected, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
    .child(div().w(12).flex_none().text_size(11).text_color(sc).child(f.status))
    .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().min_w(0).truncate().child(name)))
    .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
    .when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)));
}

export function filesColumn(id, files, selected, width, scroll, t, pick) {
  return div().w(width).flex_none().h_full().relative().text_size(12)
    .child(v_virtual_list(id, files.length, FILE_ROW, (i) => `${i}:${files[i]?.path}`,
      (range) => files.slice(range.start, range.end).map((f, k) => fileRow(f, range.start + k, selected, t)))
      .track_scroll(scroll).size_full()
      .on_item_click((key, cx) => { const i = Number(key.split(":")[0]); if (i !== selected) pick(i, cx); }))
    .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0());
}

function diffRow(v, t, colors) {
  const { row, start, end, first } = v, { kind, number } = row, text = start === 0 && end === row.text.length ? row.text : row.text.slice(start, end);
  if (kind === "@") return div().w_full().px(12).h(DIFF_ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
  const spans = sliceSpans(rowSpans(row), start, end), color = kind === "+" ? t.ansi2 : kind === "-" ? t.ansi1 : null;
  return h_flex().w_full().h(DIFF_ROW).flex_none().gap(10).border_l(3).border_color(color ?? "#00000000").when(Boolean(color), (e) => e.bg(color + "33"))
    .child(div().w(31).flex_none().text_right().text_color(color ?? t.dim).child(!first || number === undefined ? "" : String(number)))
    .child(spans
      ? h_flex().flex_1().min_w(0).overflow_hidden().children(spans.map((s) => div().flex_none().whitespace_nowrap().when(Boolean(s.kind), (e) => e.text_color(colors[s.kind])).child(s.text)))
      : div().flex_1().min_w(0).truncate().child(text));
}

// WORD WRAP: the pane's width (kept on the caller's `view`: one per diff view, so two views never share it) and the
// mono character width (a hidden probe of PROBE characters, the same font everywhere) are measured, in logical px; until
// then a row takes CHAR px per character. GUTTER = the row's border, number column, gap and scrollbar. A width that
// changes the columns applies once it held SETTLE_MS (a divider drag or a resize re-wraps once, at its end).
const CHAR = 6.6, GUTTER = 3 + 31 + 10 + 12, MIN_COLS = 20, SETTLE_MS = 120, PROBE = "0".repeat(20);
let charWidth = null;
const zoom = () => Number(settings()?.zoom) || 1;
const colsFor = (width) => (width ? Math.max(MIN_COLS, Math.floor((width - GUTTER) / (charWidth ?? CHAR))) : Infinity);

function measureChar(px, cx) {
  const w = px / zoom() / PROBE.length;
  if (!(w > 0) || Math.abs((charWidth ?? 0) - w) < 0.001) return;
  charWidth = w;
  cx.notify();
}

function measurePane(view, px, cx) {
  const w = px / zoom();
  if (!(w > 0)) return;
  const gen = view.paneGen = (view.paneGen ?? 0) + 1; // a newer size drops a pending one
  if (view.paneWidth != null && colsFor(w) === colsFor(view.paneWidth)) { view.paneWidth = w; return; }
  const apply = (cx) => { if (view.paneGen !== gen) return; view.paneWidth = w; cx.notify(); };
  if (view.paneWidth == null || !cx.timer?.after) apply(cx);
  else cx.timer.after(SETTLE_MS, apply);
}

// The diff's visual rows for this width, kept on the diff (one width; row widths once) until its rows change.
function wrapped(diff, cols) {
  let w = diff.wrap;
  if (w?.source !== diff.rows) w = diff.wrap = { source: diff.rows, widths: rowWidths(diff.rows), cols: null, rows: null };
  if (w.cols !== cols) { w.rows = wrapRows(diff.rows, cols, w.widths); w.cols = cols; }
  return w.rows;
}

// `view`: the caller's object that keeps this view's pane width (its FilesSplit).
export function diffPane(id, diff, t, mono, view) {
  const colors = syntaxColors(t), rows = diff ? wrapped(diff, colsFor(view.paneWidth)) : null;
  return div().id(`${id}-pane`).flex_1().min_w(0).h_full().relative().font_family(mono).text_size(11)
    .on_size_change((size, cx) => measurePane(view, size.width, cx))
    .child(div().id(`${id}-probe`).absolute().top(0).left(0).flex_none().whitespace_nowrap().text_color("#00000000").child(PROBE)
      .on_size_change((size, cx) => measureChar(size.width, cx)))
    .when(!diff, (e) => e.child(div().p(12).text_color(t.dim).child("Loading diff…")))
    .when(Boolean(diff), (e) => e.child(v_virtual_list(id, rows.length, DIFF_ROW, (i) => String(i),
        (range) => rows.slice(range.start, range.end).map((r) => diffRow(r, t, colors))).size_full())
      .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0()));
}

// PANEL VIEWS: `vertical` puts the file list on top and the diff below (the contained Review):
// the list takes a share of the height (`ratio`, 30% by default, kept in shared `key`), a drag on the divider moves it
// (list at least FILES_MIN_H px, the diff at least 30%), a double click puts it back to 30%; it never stacks.
const FILES_RATIO = 0.3, FILES_MIN_H = 80, DIFF_MIN_SHARE = 0.3;
export class FilesSplit {
  constructor(key, { vertical = false } = {}) {
    this.key = key;
    this.vertical = vertical;
    const saved = Number(shared(key));
    this.ratio = saved > 0 && saved < 1 ? saved : FILES_RATIO;
    this.width = Number(shared(key)) || FILES_WIDTH;
    this.total = null;
    this.totalH = null;
    this.drag = null;
    this.listOpen = false; // stacked mode: the file list shows in place of the diff
  }

  // RESPONSIVE MODES: under STACK_BELOW px (a phone, a narrow pane) a "Files ▾" bar replaces the side split.
  stacked() { return !this.vertical && this.total != null && this.total < STACK_BELOW; }

  toggleList(cx) { this.listOpen = !this.listOpen; cx?.notify(); }

  // A file picked from the stacked list: the list folds, the diff shows.
  picked() { this.listOpen = false; }

  // The stacked mode's bar: "Files ▾" with the count, then the shown file's name.
  bar(id, t, count, name) {
    return h_flex().id(id).h(30).flex_none().px(10).gap(8).items_center().border_b(1).border_color(t.border).cursor_pointer()
      .bg(this.listOpen ? t.selected : t.background).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.toggleList(cx))
      .child(div().flex_none().text_size(11.5).font_semibold().text_color(t.foreground).child(this.listOpen ? "Files ▴" : "Files ▾"))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(String(count)))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(name ?? ""));
  }

  // The stacked body: the bar, then the list (open) or the diff; list and diff are built only when shown.
  stack(id, t, count, name, list, diff) {
    return v_flex().flex_1().min_h(0).min_w(0).child(this.bar(id, t, count, name))
      .child(div().flex_1().min_h(0).flex().child(this.listOpen ? list() : diff()));
  }

  unit() { return settings().zoom ?? 1; }

  clamp(w) {
    return Math.round(Math.max(FILES_MIN, Math.min(Math.max(FILES_MIN, (this.total ?? Infinity) * 0.7), w)));
  }

  // Vertical: the list's height in px for this view's height (null before the first size).
  listHeight(ratio = this.ratio) {
    if (this.totalH == null) return null;
    const max = Math.max(FILES_MIN_H, this.totalH * (1 - DIFF_MIN_SHARE));
    return Math.round(Math.max(FILES_MIN_H, Math.min(max, ratio * this.totalH)));
  }

  start(e, cx) {
    cx.stop_propagation();
    if (this.vertical) {
      if (e.click_count < 2) { this.drag = { y: e.position.y, from: this.listHeight() ?? 0 }; cx.notify(); return; }
      this.ratio = FILES_RATIO;
      setShared(this.key, FILES_RATIO);
      cx.notify();
      return;
    }
    if (e.click_count < 2) { this.drag = { x: e.position.x, from: this.clamp(this.width) }; cx.notify(); return; }
    this.width = FILES_WIDTH;
    setShared(this.key, FILES_WIDTH);
    cx.notify();
  }

  move(e, cx) {
    const d = this.drag;
    if (!d) return;
    if (this.vertical) {
      if (!this.totalH) return;
      const h = this.listHeight((d.from + (e.position.y - d.y) / this.unit()) / this.totalH), r = h / this.totalH;
      if (r !== this.ratio) { this.ratio = r; d.moved = true; cx.notify(); }
      return;
    }
    const w = this.clamp(d.from + (e.position.x - d.x) / this.unit());
    if (w !== this.width) { this.width = w; d.moved = true; cx.notify(); }
  }

  end(cx) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (d.moved) setShared(this.key, this.vertical ? Math.round(this.ratio * 1000) / 1000 : this.width);
    cx.notify();
  }

  track(el) {
    return el.on_size_change((size, cx) => {
      const total = size.width / this.unit();
      if (total !== this.total) { this.total = total; cx.notify(); }
    })
      .on_mouse_move((e, cx) => this.move(e, cx))
      .on_mouse_up("left", (_e, cx) => this.end(cx))
      .on_hover((hovered, cx) => { if (!hovered) this.end(cx); });
  }

  // Vertical: the body (list + divider + diff, below the header) measures the height the share applies to.
  // `first()` runs once the first height is known (the list had 0 px before: scroll the picked file into view again).
  trackBody(el, first = null) {
    return el.on_size_change((size, cx) => {
      const h = size.height / this.unit(), was = this.totalH;
      if (h === was) return;
      this.totalH = h;
      if (was == null) first?.();
      cx.notify();
    });
  }

  // Vertical: the bar between the list (above) and the diff (below).
  hdivider(id, t) {
    return div().id(id).h(5).flex_none().w_full().cursor_row_resize().bg(this.drag ? t.accent : t.border).hover((s) => s.bg(t.accent))
      .on_mouse_down("left", (e, cx) => this.start(e, cx));
  }

  divider(id, t) {
    return div().id(id).w(5).flex_none().h_full().cursor_col_resize().bg(this.drag ? t.accent : t.border).hover((s) => s.bg(t.accent))
      .on_mouse_down("left", (e, cx) => this.start(e, cx));
  }
}
