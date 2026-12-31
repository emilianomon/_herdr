import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, VirtualListScrollHandle, InputState, Input } from "gpui-base";
import { exec, readTextFile, theme, settings } from "herdr";
import { READ, diffArgs, diffAllArgs, diffContent, rawArgs } from "./git.js";
import { diffRows, filesColumn, diffPane, DiffSelection, FilesSplit, PAINT_ROWS, STACK_BELOW } from "./diff-view.js";
import { highlighter } from "./syntax.js";
import { openInVSCode } from "./open-vscode.js";
import { openInFork } from "./open-fork.js";
import { MAX_EDIT, newEditor } from "./code-editor.js";
import { agentButton } from "./agent-button.js";

const CACHED_ROWS = 30000, MAX_SEARCH_TEXT = 400000, REFILTER_EVERY = 25, HUGE_CHANGE = 20000, READ_BATCH = 100;

const changedText = (rows) => rows.filter((r) => r.kind === "+" || r.kind === "-").map((r) => r.text.toLowerCase()).join("\n");

async function loadDiff({ root, head, base }, file) {
  let rows;
  try {
    if (file.untracked || !head) {
      const text = await readTextFile(`${root}/${file.path}`).catch(() => null);
      if (text === null) return { rows: [{ kind: "", text: "Unreadable file" }], failed: true };
      rows = text.includes("\0") ? [{ kind: "", text: "Binary file" }]
        : diffRows(`@@ -0,0 +1 @@\n${text.slice(0, 400000).split("\n").slice(0, 3000).map((l) => `+${l}`).join("\n")}`);
    } else {
      const r = await exec("git", [...READ, ...diffArgs(base, file.path)], { cwd: root });
      if (r.code !== 0) throw new Error(r.stderr.trim());
      rows = diffRows(r.stdout) ?? [{ kind: "", text: file.binary ? "Binary file changed" : "No text changes" }];
    }
  } catch (e) { return { rows: [{ kind: "", text: `Can't show this diff: ${e?.message ?? e}` }], failed: true }; }
  return { rows, paint: highlighter(rows, file.path) };
}

export class DiffDialog {
  // REVIEW DIALOG: review.js passes each project tab's spec (key: an id prefix, so a tab's diff scroll state is its own)
  // and closes the dialog (Esc, an outside press). PANEL VIEWS: passive (the contained Review): it takes no keyboard as
  // it is made; inPanel: the files on top of the diff; footer(t, wrap, edit): the Review's footer around this view's Edit.
  init(cx, spec) {
    this.spec = spec;
    this.files = this.spec.files ?? [];
    this.diffs = new Map();
    this.list = VirtualListScrollHandle.new();
    this.handle = cx.focus_handle();
    if (!this.spec.passive) this.handle.focus();
    // DIFF TEXT SELECTION: the diff's text selection; a press in it gives this view the keyboard (Cmd+C, Cmd+A).
    this.textSel = new DiffSelection(() => this.handle.focus());
    // PANEL VIEWS: the contained Review lists its files on top of the diff (30/70, resizable); the dialog keeps the side split.
    this.split = this.spec.inPanel ? new FilesSplit("git-graph.review-panel-files", { vertical: true }) : new FilesSplit("git-graph.diff-files-width");
    this.mode = "diff";
    this.raw = null;
    // File search: a path or a changed (+ / -) line holding the query. content: path -> changed lines, read on the first query.
    this.query = "";
    this.restoring = false; // a re-opened view searches its kept filter again: its file stays selected meanwhile
    this.shown = this.files.map((_f, i) => i);
    this.content = null;
    this.indexing = null;
    this.searchFocused = false;
    this.search = InputState.new({ placeholder: "Filter by name or diff…" });
    this.search.on("change", (_e, cx) => this.setQuery(this.search.value(), cx));
    this.search.on("submit", (_e, cx) => { this.handle.focus(); cx.notify(); });
    this.search.on("focus", (_e, cx) => { this.searchFocused = true; cx.notify(); });
    this.search.on("blur", (_e, cx) => { this.searchFocused = false; cx.notify(); });
    this.select(Math.min(Math.max(0, this.spec.index ?? 0), this.files.length - 1), cx, !this.spec.passive);
  }

  matches(file, q) {
    return file.path.toLowerCase().includes(q) || Boolean(this.content?.get(file.path)?.includes(q));
  }

  setQuery(query, cx) {
    if (query !== this.query) this.restoring = false;
    this.query = query;
    if (query.trim() && !this.content) this.indexContent(cx);
    this.refilter(cx);
  }

  refilter(cx) {
    const q = this.query.trim().toLowerCase(), before = this.shown.indexOf(this.index);
    this.shown = this.files.flatMap((f, i) => (!q || this.matches(f, q) ? [i] : []));
    const at = this.shown.indexOf(this.index);
    if (this.restoring && this.indexing === "loading") { cx.notify(); return; } // the kept file stays until every diff is searched
    if (this.shown.length && at < 0) this.select(this.shown[0], cx, false);
    else if (at >= 0 && at !== before) this.list.scroll_to_item(at);
    cx.notify();
  }

  // Untracked (or, with no HEAD, all) files: the first 400 KB of each, one process per batch, never a large file whole.
  // Each batch lands in this.content as it arrives: lowercase text, "" for a binary or unreadable file.
  async readHeads(files, cx) {
    const { root } = this.spec;
    for (let i = 0; i < files.length && !this.closed; i += READ_BATCH) {
      const batch = files.slice(i, i + READ_BATCH), sep = `\n<herdr-search-${Math.random().toString(36).slice(2)}>\n`;
      const r = await exec("sh", ["-c", `for f do head -c ${MAX_SEARCH_TEXT} -- "$f" 2>/dev/null; printf '%s' "$0"; done`, sep, ...batch.map((f) => f.path)], { cwd: root });
      const parts = r.stdout.split(sep);
      if (this.closed) return;
      batch.forEach((f, k) => { const text = parts[k] ?? ""; this.content.set(f.path, text.includes("\0") ? "" : text.toLowerCase()); });
      this.refilter(cx);
    }
  }

  indexContent(cx) {
    this.content = new Map();
    this.indexing = "loading";
    const { root, head, base } = this.spec;
    const whole = (f) => f.untracked || !head;
    cx.spawn(async (cx) => {
      // A huge change (a dump, a generated file) is found by its name only: its patch is never read.
      for (const f of this.files) if ((f.add ?? 0) + (f.del ?? 0) > HUGE_CHANGE) this.content.set(f.path, "");
      const tracked = this.files.filter((f) => !whole(f) && !this.content.has(f.path));
      if (tracked.length) {
        try {
          const r = await exec("git", [...READ, ...diffAllArgs(base, tracked.map((f) => f.path))], { cwd: root });
          if (r.code !== 0) throw new Error(r.stderr.trim());
          for (const [path, text] of diffContent(r.stdout, new Set(tracked.map((f) => f.path)), MAX_SEARCH_TEXT)) this.content.set(path, text);
        } catch { this.indexing = "failed"; }
        if (this.closed) return;
        this.refilter(cx);
      }
      const untracked = this.files.filter((f) => whole(f) && !this.content.has(f.path));
      if (untracked.length) {
        try { await this.readHeads(untracked, cx); } catch { this.indexing = "failed"; }
        if (this.closed) return;
      }
      // Files the patch did not hold (quoted paths), one at a time; the list redraws every few files. A failed patch: names only.
      let read = 0;
      for (const file of this.files) {
        if (this.closed) return;
        if (this.indexing === "failed") break;
        if (this.content.has(file.path) || file.binary || whole(file)) continue;
        let text = null;
        try {
          const have = this.diffs.get(file.path), diff = have && !have.failed ? have : await loadDiff(this.spec, file);
          if (!diff.failed) text = changedText(diff.rows).slice(0, MAX_SEARCH_TEXT);
        } catch {}
        if (this.closed) return;
        this.content.set(file.path, text ?? "");
        if (++read % REFILTER_EVERY === 0) this.refilter(cx);
      }
      if (this.indexing === "loading") this.indexing = "done";
      this.refilter(cx);
    });
  }

  select(index, cx, focus = true) {
    const file = this.files[index];
    if (!file) return;
    this.index = index;
    const at = this.shown.indexOf(index);
    if (at >= 0) this.list.scroll_to_item(at);
    if (focus) this.handle.focus();
    if (this.raw && this.raw.path !== file.path) this.dropRaw();
    this.textSel.clear();
    const cached = this.diffs.get(file.path);
    if (this.showingRaw()) this.openRaw(file, cx);
    else if (cached && !cached.failed) { this.diffs.delete(file.path); this.diffs.set(file.path, cached); if (cached.paint) this.load(cx); }
    else this.load(cx);
    cx.notify();
  }

  load(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      let last = null;
      for (;;) {
        const file = this.files[this.index], have = file && this.diffs.get(file.path);
        if (have && !have.failed && have.paint && !this.closed && !this.showingRaw()) {
          if (have.paint.step(PAINT_ROWS)) have.paint = null;
          cx.notify();
          await cx.sleep(0);
          continue;
        }
        if (!file || file.path === last || (have && !have.failed)) break;
        last = file.path;
        const diff = await loadDiff(this.spec, file);
        this.diffs.delete(file.path);
        this.diffs.set(file.path, diff);
        this.trim();
        cx.notify();
      }
      this.loading = false;
    });
  }

  trim() {
    const current = this.files[this.index]?.path;
    let rows = 0;
    for (const diff of this.diffs.values()) rows += diff.rows.length;
    for (const [path, diff] of this.diffs) {
      if (rows <= CACHED_ROWS) break;
      if (path !== current) { this.diffs.delete(path); rows -= diff.rows.length; }
    }
    // WORD WRAP: only the shown diff keeps its visual rows.
    for (const [path, diff] of this.diffs) if (path !== current) diff.wrap = null;
  }

  close() {
    this.closed = true;
    this.list.release();
    this.textSel.close();
    this.dropRaw();
    // REVIEW DIALOG: a re-read tab's old view goes while the Review stays: its caches go with it.
    this.diffs?.clear();
    this.content = null;
  }

  showingRaw() {
    return this.mode === "raw";
  }

  toggleMode(cx) {
    const file = this.files[this.index];
    this.textSel.clear();
    if (this.showingRaw()) {
      this.mode = "diff";
      this.handle.focus();
      if (!this.diffs.get(file.path) || this.diffs.get(file.path).paint) this.load(cx);
    } else {
      this.mode = "raw";
      this.openRaw(file, cx);
    }
    cx.notify();
  }

  openRaw(file, cx) {
    if (this.raw?.path === file.path && !this.raw.error) return;
    this.dropRaw();
    this.raw = { path: file.path, file, code: null, error: null, focused: false };
    if (this.reading) return;
    this.reading = true;
    cx.spawn(async (cx) => {
      for (let raw = this.raw; raw && !raw.code && !raw.error; raw = this.raw) {
        const { text, error } = await this.readFile(raw.file);
        if (this.raw !== raw) continue;
        if (error) raw.error = error;
        else if (text.length > MAX_EDIT) raw.error = "Large file (over 400 KB) · open it in VS Code";
        else this.attach(raw, text);
        cx.notify();
      }
      this.reading = false;
    });
  }

  // The whole text of `file` (Edit and COPY FILE): the working tree's, for a deleted file its last version (`git show`).
  // { text } or { error }.
  async readFile(file) {
    const { root, base } = this.spec;
    try {
      const args = rawArgs(base, file);
      let text;
      if (!args) text = await readTextFile(`${root}/${file.path}`);
      else {
        const r = await exec("git", [...READ, ...args], { cwd: root });
        text = r.code === 0 ? r.stdout : null;
      }
      if (text === null) return { error: "This file is not in this version" };
      if (text.includes("\0")) return { error: "Binary file" };
      return { text };
    } catch (e) { return { error: `Can't open this file: ${e?.message ?? e}` }; }
  }

  // COPY FILE (panels.md): the copy icon at the diff pane's top right copies the shown file's whole text, as Edit shows
  // it, read again on each click (line endings kept); only the last click's read is copied; a check
  // for 1.5 s, an error for 3 s (its tooltip).
  copyFile(cx) {
    const file = this.files[this.index];
    const ticket = this.copyTicket = {};
    cx.spawn(async (cx) => {
      const { text, error } = await this.readFile(file);
      if (this.closed || this.copyTicket !== ticket) return;
      if (!error) cx.write_to_clipboard(text);
      const copied = this.copied = { path: file.path, error: error ?? null };
      cx.timer?.after(error ? 3000 : 1500, (cx) => { if (this.copied === copied) { this.copied = null; cx.notify(); } });
      cx.notify();
    });
  }

  // COPY FILE: the shown pane (diff or Edit) with the copy icon over its top right, clear of the scrollbar; a press on
  // the icon starts no diff text selection.
  withCopy(t, pane) {
    const file = this.files[this.index];
    const state = this.copied?.path === file.path ? this.copied : null;
    const [name, color, tip] = !state ? ["copy-file", t.muted, "Copy file"] : state.error ? ["copy-file", t.ansi1, `Can't copy: ${state.error}`] : ["copied", t.ansi2, "Copied"];
    return div().flex_1().min_w(0).h_full().relative().flex().child(pane)
      .child(h_flex().id("git-diff-copy").absolute().top(6).right(16).size(24).items_center().justify_center().rounded(5).bg(t.popover)
        .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(tip).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.copyFile(cx); })
        .child(svg(`mods/git-graph/icons/${name}.svg`).size(14).flex_none().text_color(color)));
  }

  attach(raw, text) {
    // WORD WRAP (panels.md): Edit wraps long lines too.
    const code = newEditor(text, raw.path, true, { soft_wrap: true });
    raw.code = code;
    code.on("focus", () => { raw.focused = true; });
    code.on("blur", () => { raw.focused = false; });
  }

  dropRaw() {
    this.raw?.code?.release();
    this.raw = null;
  }

  // Up / Down walk the shown files; the search keeps the keyboard while it has it.
  step(delta, cx) {
    const n = this.shown.length;
    if (!n) return;
    const at = this.shown.indexOf(this.index);
    const next = at < 0 ? (delta > 0 ? 0 : n - 1) : (at + delta + n) % n;
    this.select(this.shown[next], cx, !this.searchFocused);
  }

  rawPane(t) {
    const raw = this.raw;
    return v_flex().flex_1().min_w(0).h_full()
      .when(raw?.file.status === "D", (e) => e.child(div().flex_none().px(12).py(4).border_b(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child("Read-only · deleted file, last version")))
      .child(raw?.code ? Editor.new(raw.code).flex_1().min_h(0) : div().p(12).text_color(t.dim).child(raw?.error ?? "Loading file…"));
  }

  footer(t) {
    // RESPONSIVE MODES: a narrow dialog lets the buttons wrap to a second row.
    // REVIEW CHAT IN THE DIALOG: the foot part spans the dialog's width, its buttons stay on one row.
    const wrap = !this.spec.parts && (this.split.stacked() || (this.split.vertical && (this.split.total ?? 0) < STACK_BELOW));
    return this.spec.footer(t, wrap, agentButton(t, "git-diff-raw", this.showingRaw() ? "Diff" : "Edit", false, this.spec.act((cx) => this.toggleMode(cx))));
  }

  // What the Review's re-open keeps of this view (review.js viewState), and its return: the file filter and, in Diff
  // mode, the source row at the top.
  kept() { return { query: this.query, row: this.showingRaw() ? 0 : this.textSel.topRow() }; }

  restore({ query, row }, cx) {
    if (row > 0) this.textSel.openAt = { id: `git-diff-${this.spec.key ?? ""}${this.index}`, row };
    if (!query) return;
    this.search.set_value(query);
    this.query = query;
    this.restoring = true;
    this.setQuery(query, cx);
  }

  clearSearch(cx) {
    this.search.set_value("");
    this.setQuery("", cx);
  }

  keyDown(e, cx) {
    if (e.key === "escape" && this.query) this.clearSearch(cx);
    else if (e.key === "f" && e.modifiers?.platform && !e.modifiers.shift) this.findFile();
    else if (this.showingRaw() && this.raw?.focused) return;
    else if (e.key === "c" && e.modifiers?.platform && this.diffShown()) { if (!this.copySelection(cx)) return; }
    else if (e.key === "a" && e.modifiers?.platform && this.diffShown()) { if (!this.textSel.selectAll(cx)) return; }
    else if (e.key === "/" && !this.searchFocused) this.findFile();
    else if (e.key === "up") this.step(-1, cx);
    else if (e.key === "down") this.step(1, cx);
    else return;
    cx.stop_propagation();
    cx.notify();
    return true;
  }

  // DIFF TEXT SELECTION: Cmd+C and Cmd+A act on the diff only while it shows (not in the search, Edit or a stacked
  // view's open file list).
  diffShown() {
    return !this.searchFocused && !this.showingRaw() && !(this.split.stacked() && this.split.listOpen);
  }

  // DIFF TEXT SELECTION: Cmd+C copies the selected diff text; false when nothing is selected (the key goes on).
  copySelection(cx) {
    const text = this.textSel.text();
    if (!text) return false;
    cx.write_to_clipboard(text);
    return true;
  }

  // The search lives in the file list: a stacked view opens the list first.
  findFile() {
    if (this.split.stacked()) this.split.listOpen = true;
    this.search.focus();
  }

  searchNote() {
    if (!this.query.trim()) return "";
    const count = `${this.shown.length} of ${this.files.length}`;
    return this.indexing === "loading" ? `${count} · searching diffs…` : this.indexing === "failed" ? `${count} · names only` : count;
  }

  filesPane(t, width) {
    // The click maps through the list as drawn, so a refilter between frames never opens another file.
    const drawn = this.shown, shown = drawn.map((i) => this.files[i]), note = this.searchNote();
    return v_flex().w(width).flex_none().h_full().min_h(0)
      .child(h_flex().h(36).flex_none().px(10).gap(6).items_center().border_b(1).border_color(this.searchFocused ? t.accent : t.border)
        .child(svg("mods/workspace-chrome/search.svg").size(13).flex_none().text_color(t.dim))
        .child(Input.new(this.search).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground))
        .when(Boolean(note), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(note)))
        .when(Boolean(this.query), (e) => e.child(div().id("git-diff-search-clear").flex_none().px(4).rounded(4).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Clear (Esc)").on_click((_e, cx) => this.clearSearch(cx)).child("×"))))
      .child(div().flex_1().min_h(0)
        .when(!shown.length, (e) => e.child(div().p(12).text_size(12).text_color(t.dim).child(this.indexing === "loading" ? "Searching diffs…" : "No files match")))
        .when(shown.length > 0, (e) => e.child(filesColumn("git-diff-files", shown, drawn.indexOf(this.index), width, this.list, t,
          (at, cx) => { this.split.picked(); this.select(drawn[at], cx); }))));
  }

  render() {
    const t = theme(), mono = settings().font_family ?? "JetBrains Mono";
    const file = this.files[this.index], stacked = this.split.stacked();
    const pane = () => this.withCopy(t, this.showingRaw() ? this.rawPane(t)
      : diffPane(`git-diff-${this.spec.key ?? ""}${this.index}`, this.diffs.get(file.path), t, mono, this.split, this.textSel));
    return this.split.track(v_flex().id("git-graph-diff").track_focus(this.handle).size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => { this.keyDown(e, cx); }))
      .when(!this.spec.parts, (e) => e.child(this.headerRow(t))) // REVIEW CHAT IN THE DIALOG: the head part draws it
      // RESPONSIVE MODES: a dialog under STACK_BELOW px stacks the file list (a Files ▾ bar) above the diff.
      .when(stacked, (e) => e.child(this.split.stack("git-diff-files-bar", t, this.query.trim() ? this.searchNote() : this.files.length,
        file.path.split("/").pop(), () => this.filesPane(t, this.split.total), pane)))
      .when(this.split.vertical, (e) => e.child(this.split.trackBody(v_flex().id("git-diff-vbody").flex_1().min_h(0).min_w(0), () => {
        const at = this.shown.indexOf(this.index);
        if (at >= 0) this.list.scroll_to_item(at);
      })
        .child(div().w_full().flex_none().h(this.split.listHeight() ?? 0).min_h(0).overflow_hidden().flex().child(this.filesPane(t, this.split.total ?? 0)))
        .child(this.split.hdivider("git-diff-vresize", t))
        .child(div().flex_1().min_h(0).min_w(0).flex().child(pane()))))
      .when(!stacked && !this.split.vertical, (e) => e.child(h_flex().flex_1().min_h(0)
        .child(this.filesPane(t, this.split.clamp(this.split.width)))
        .child(this.split.divider("git-diff-resize", t))
        .child(pane())))
      .when(!this.spec.parts, (e) => e.child(this.footer(t)));
  }

  // The header: its title, the Review's heading, VS Code, Fork and the keys. REVIEW CHAT IN THE DIALOG: review.js draws
  // it in the head part.
  headerRow(t) {
    const { root, heading } = this.spec, file = this.files[this.index], raw = this.showingRaw(), stacked = this.split.stacked();
    return h_flex().h(40).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().text_size(13).font_semibold().child("Review"))
      // REVIEW HEADING: the Review dialog's mode ("Uncommitted changes" / "Diff from <branch>
      // to origin/<target>"), highlighted.
      .child(div().id("graph-diff-heading").flex_none().max_w(420).px(8).py(2).rounded(6).border_1()
        .border_color(t.accent).text_color(t.accent).text_size(11.5).font_medium().truncate().tooltip(heading).child(heading)).child(div().flex_1())
      .child(div().id("graph-diff-vscode").flex_none().p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.hover))
        .tooltip("Open in VS Code (with this file)").on_click(() => openInVSCode(root, file.path))
        .child(image("mods/git-graph/vscode.svg").w(16).h(16)))
      .child(div().id("graph-diff-fork").flex_none().p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.hover))
        .tooltip("Open in Fork").on_click(() => openInFork(root))
        .child(image("mods/git-graph/icons/fork.svg").w(16).h(16)))
      .when(!stacked && !(this.split.vertical && (this.split.total ?? 0) < STACK_BELOW), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child((raw ? "⌘C · ⌘F" : "⌘C · ⌘F · ↑↓") + (this.spec.inPanel ? "" : " · Esc"))));
  }
}
