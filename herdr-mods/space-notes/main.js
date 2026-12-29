// space-notes (_herdr, SPACE NOTES): one Markdown note, the same in every space, in the side panel child "notes" (button
// "Notes" left of Questions in herdr-tabs) beside the permanent Orchestrator's terminal (NOTES VIEW, ./notes-view.js).
// Saved on disk as data/space-notes/note.md (autosave 600 ms after the last key). Agents write it with bin/space-note.py
// (SPACE NOTES BY AGENTS); the panel watches the folder. PANEL VIEWS: another copy is the expanded Notes (props.view
// "dialog", opened by notes-view.js; props.framed: a block of a dialog that has its own frame); same note and autosave,
// its header ends with the collapse button (the panel's: the expand button). Unsaved text goes over through the PENDING
// handoff, as between overlay copies. A further copy is the 1 px block "notes-controller" (props.mode "controller"): it
// keeps the permanent Orchestrator running and the views in step with it (./overseer.js); props.view "overseer" is the
// line shown in the terminal's place while it is missing. FORMATTED NOTE: the note shows rendered; its pencil or
// a double-click opens the editor, Esc, the pencil or leaving the note closes it. OVERSEER SUGGESTIONS: the permanent
// Orchestrator's suggestions are cards above the note (./suggestions.js). Source:
// _herdr/herdr-mods/space-notes, installed by bin/tab-namer-install.sh; layout blocks by bin/herdr-layout.py.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, TextView } from "gpui-base";
import { props, theme, shared, setShared, readTextFile, writeTextFile, exec, appHome, watchFolder, run, closeOverlay, checking, window } from "herdr";
import { newEditor } from "./code-editor.js";
import { TICK_MS, MISSING, Overseer } from "./overseer.js";
import { NOTES_DIALOG, TERMINAL_KEYS } from "./notes-view.js";
import { refreshSettings } from "./settings.js";
import { notesIcon, notesName, overseerTerminal, overseerWorks } from "./terminal-icon.js";
import { spinner, SpinPool, beginSpinners } from "./spinner.js";
import { SuggestionCards, SuggestionReader } from "./suggestions.js";
// RESPONSIVE MODES: the panel's on-demand × (responsive.js, copied by bin/tab-namer-install.sh)
// PANEL VIEWS (responsive.js)
import { copyShown, panelCopyClose, panelRoot, panelCloseButton, closePanel, viewButton, wantsFocus, dialogBox, focusLater } from "./responsive.js";

const STALE_MS = 2000; // a dialog copy that never sees NOTES_DIALOG closes itself
const SAVE_MS = 600;
const LEAVE_MS = 150; // the keyboard left the editor for this long: formatted again
const WATCH_RETRY_MS = 5000; // a failed folder watch waits this long before the next one
const dir = () => `${appHome()}/data/space-notes`;
const notePath = () => `${dir()}/note.md`;
const message = (e) => String(e?.message ?? e);

// PANEL OVERLAY: an overlay copy's unsaved text while its close still writes it. The next overlay copy (each open is a new
// one) waits for that write before it reads the file, and takes the text over if it never lands.
const PENDING = "space-notes.pending";
const CLOSED_DIALOG = "space-notes.closed-dialog";
const pendingText = () => { const text = shared(PENDING); return typeof text === "string" ? text : null; };
const dropPending = (text) => { if (pendingText() === text) setShared(PENDING, null); };

// The line in the terminal's place (NOTES VIEW).
function missingText(missing, now = Date.now()) {
  if (missing?.held) return missing.held === "shutdown" ? "Herdr is shutting down" : "Waits for the session restore";
  const at = Number(missing?.retry_at) * 1000;
  if (!(at > now)) return "Starting…";
  const time = new Date(at);
  return `Starts again at ${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
}

let dirReady = false;
async function ensureDir() {
  if (dirReady) return;
  await exec("/bin/mkdir", ["-p", dir()]);
  dirReady = true;
}

export default class SpaceNotes extends View {
  init(_props, cx) {
    this.cx = cx;
    this.mode = props()?.mode ?? null;
    if (this.mode === "controller") {
      if (checking()) return;
      const overseer = new Overseer();
      cx.timer.every(TICK_MS, () => overseer.tick());
      new SuggestionReader().start(cx);
      return;
    }
    this.placeholder = props()?.view === "overseer";
    if (this.placeholder) return;
    this.keysAt = shared(TERMINAL_KEYS);
    this.dialog = props()?.view === "dialog"; // PANEL VIEWS: the expanded Notes
    this.own = props()?.overlay ?? null;
    // The overlay copy and the dialog copy are new copies on each open: their unsaved text goes over through PENDING.
    this.overlay = Boolean(props()?.panelOverlay) || this.dialog;
    if (this.dialog && !shared(NOTES_DIALOG) && shared(CLOSED_DIALOG)?.overlay === this.own) setShared(NOTES_DIALOG, shared(CLOSED_DIALOG));
    if (this.dialog) cx.timer.after(STALE_MS, () => this.closeStale());
    this.note = { state: null, disk: null, dirty: false, saving: false, again: false, status: "loading", error: "", timer: null, task: null };
    this.spin = new SpinPool(cx, 2);
    this.cards = new SuggestionCards(cx);
    this.watchNotes();
  }

  // Outside writes (bin/space-note.py): a loaded note whose file changed is reloaded when it is not being edited; one being
  // edited merges the appended text at its next save (save()).
  watchNotes() {
    const pause = () => new Promise((resolve) => this.cx.timer.after(WATCH_RETRY_MS, () => resolve()));
    this.cx.spawn(async (cx) => {
      while (!this.closed) {
        let changed = null;
        const started = Date.now();
        try {
          await ensureDir();
          this.watch = watchFolder(dir());
          changed = await this.watch;
        } catch { changed = null; }
        this.watch = null;
        if (this.closed) return;
        if (!changed) { await pause(); continue; }
        // An empty batch (an idle watch Herdr reclaimed, or cancelled) may have missed writes: reload like a folder event;
        // one that came back at once waits before the next watch, so the loop never spins.
        const folder = !changed.length || changed.some((p) => p.replace(/\/+$/, "") === dir());
        if (!changed.length && Date.now() - started < 100) { await pause(); if (this.closed) return; }
        const n = this.note;
        if (!n.state || !(folder || changed.some((p) => p.endsWith("/note.md")))) continue;
        if (n.dirty || n.saving) n.stale = true; // reloaded when its save ends with nothing left to write
        else this.load();
      }
    });
  }

  load() {
    const n = this.note;
    n.asked = true;
    this.cx.spawn(async (cx) => {
      try {
        for (let i = 0; i < 20 && pendingText() !== null; i++) await cx.sleep(100); // PANEL OVERLAY: the last copy's write
        const text = await readTextFile(notePath());
        if (n.dirty || n.saving) return; // typed meanwhile: the editor wins
        n.stale = false;
        n.disk = text;
        let redraw = n.status !== "saved" || n.error !== "";
        if (!n.state) {
          n.state = newEditor(text ?? "", "note.md", false, { soft_wrap: true, line_numbers: false, folding: false });
          n.state.on("change", (_e, cx) => this.changed(cx));
          n.state.on("focus", () => this.leaving?.cancel());
          n.state.on("blur", (_e, cx) => this.left(cx));
          redraw = true;
        } else if (n.state.value() !== (text ?? "")) { this.replace(text ?? ""); redraw = true; }
        n.status = "saved"; n.error = "";
        const left = pendingText(); // a closed copy's text that never reached the file: unsaved here, saved again
        if (left !== null) {
          dropPending(left);
          if (left !== (text ?? "")) { n.silent = true; try { n.state.set_value(left); } finally { n.silent = false; } this.changed(cx); redraw = true; }
        }
        if (redraw) cx.notify(); // the reload after this panel's own save changes nothing: no redraw
      } catch (e) { n.status = "error"; n.error = message(e); cx.notify(); }
    });
  }

  // Another writer's text in the editor: the cursor stays where it is while the text before it is the same.
  replace(text) {
    const n = this.note, old = n.state.value(), at = n.state.selected_range?.();
    n.silent = true;
    try {
      n.state.set_value(text);
      if (at && text.startsWith(old.slice(0, at.end))) n.state.set_selected_range?.(at);
    } finally { n.silent = false; }
  }

  // FORMATTED NOTE
  edit(cx) {
    if (!this.note.state || this.editing) return;
    this.editing = true;
    cx.notify();
    focusLater(this.cx, () => this.note.state?.focus());
  }

  endEdit(cx) {
    if (!this.editing) return;
    this.editing = false;
    this.leaving?.cancel();
    this.note.state?.blur();
    cx.notify();
  }

  // The keyboard went elsewhere in Herdr; another app in front leaves the editor open.
  left(cx) {
    this.leaving?.cancel();
    this.leaving = cx.timer.after(LEAVE_MS, (cx) => { if (window()?.active !== false) this.endEdit(cx); });
  }

  // Every key: one debounce task (the last one wins); a redraw only when the label turns to "Saving…".
  changed(cx) {
    const n = this.note;
    if (!n.state || n.silent) return;
    const was = n.dirty;
    n.dirty = true;
    n.timer?.cancel();
    n.timer = cx.timer.after(SAVE_MS, (cx) => { n.timer = null; this.save(cx); });
    if (!was) cx.notify();
  }

  // Writes the editor text. A note that had a file when loaded: a stale snapshot (changed elsewhere) is overwritten, this
  // editor wins. A new note whose file appeared meanwhile (an agent wrote it): never overwritten, the typed text goes after
  // the file's text. `last`: this copy closes (written once more, no reload).
  save(cx, last = false) {
    const n = this.note;
    if (!n.state) return n.task ?? null;
    if (n.saving) { n.again = true; return n.task; }
    n.saving = true;
    n.status = "saving";
    const run = async () => {
      try {
        do {
          n.again = false;
          let text = n.state.value();
          if (text === (n.disk ?? "")) break;
          await ensureDir();
          try { await writeTextFile(notePath(), text, n.disk); }
          catch (e) {
            const current = await readTextFile(notePath());
            const base = (n.disk ?? "").replace(/\n+$/, "");
            const tail = current?.slice(base.length) ?? "";
            if (n.disk !== null && current !== null && current !== n.disk && current.startsWith(base) && (!base || tail.startsWith("\n")) && tail.trim()) {
              // Text appended outside (bin/space-note.py) while this editor had unsaved keys: the keys, then the added text.
              const typed = n.state.value();
              const added = tail.replace(/^\n+/, "");
              text = typed.trim() ? `${typed.replace(/\n+$/, "")}\n\n${added}` : added;
              n.silent = true;
              try { n.state.set_value(text); } finally { n.silent = false; }
              n.disk = current;
            } else if (n.disk === null && current !== null) {
              const typed = n.state.value(); // the live editor: keys typed while this save waited count too
              text = current === "" ? typed : `${current}${current.endsWith("\n") ? "" : "\n"}\n${typed}`;
              n.silent = true;
              try { n.state.set_value(text); } finally { n.silent = false; }
              n.disk = current; // a failed write below retries as an overwrite, never a second merge
            } else if (n.disk === null && current === null) throw e;
            await writeTextFile(notePath(), text, current);
          }
          n.disk = text;
        } while (n.again);
        n.dirty = n.state.value() !== (n.disk ?? "");
        n.status = "saved"; n.error = "";
      } catch (e) { n.status = "error"; n.error = message(e); }
      finally { n.saving = false; }
      if (n.dirty && n.status === "saved" && !last) await this.save(cx);
      else if (n.stale && !n.dirty && !last) this.load(); // an outside write seen while saving
    };
    n.task = run();
    cx?.spawn?.(async (cx) => { await n.task; cx.notify(); });
    return n.task;
  }

  // PANEL VIEWS: the dialog copy closes its own overlay once herdr-tabs cleared (or never wrote) NOTES_DIALOG.
  closeStale() {
    if (!this.dialog || this.closing || shared(NOTES_DIALOG)?.overlay === this.own) return;
    this.closing = true;
    try { closeOverlay(this.own); } catch { /* already gone */ }
  }

  // PANEL VIEWS: the expand button of the panel copy: its unsaved text goes to the dialog copy (PENDING), then is saved.
  handoff() {
    this.cards?.keepAll();
    const n = this.note;
    if (!n.state || !n.dirty || this.dialog) return;
    const text = n.state.value();
    setShared(PENDING, text);
    n.timer?.cancel();
    Promise.resolve(this.save(this.cx)).catch(() => null).then(() => { if (!n.dirty && n.status === "saved") dropPending(text); });
  }

  // The panel closes (quit, reload): wait for a running write, then write what is still unsaved.
  async close() {
    if (this.mode === "controller" || this.placeholder) return;
    panelCopyClose(); // PANEL OVERLAY
    if (this.dialog && shared(NOTES_DIALOG)?.overlay === this.own) {
      setShared(CLOSED_DIALOG, shared(NOTES_DIALOG));
      setShared(NOTES_DIALOG, null);
    }
    this.closed = true;
    this.spin?.stop();
    this.cards?.close();
    this.watch?.cancel();
    const n = this.note;
    n.timer?.cancel();
    this.leaving?.cancel();
    const pending = this.overlay && n.dirty && n.state ? n.state.value() : null;
    if (pending !== null) setShared(PENDING, pending);
    await Promise.resolve(n.task).catch(() => null);
    if (n.dirty) await Promise.resolve(this.save(null, true)).catch(() => null);
    // The write landed (a merged one included: its text is the merge, not the typed text): the handoff is done.
    if (pending !== null && !n.dirty && n.status === "saved") dropPending(pending);
  }

  // Pressing it takes the keyboard from the editor, which ends the editing by itself: what counts is the state at the press.
  editButton(t) {
    if (!this.note.state) return null;
    return div().id("note-edit").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
      .when(Boolean(this.editing), (el) => el.bg(t.hover)).hover((s) => s.bg(t.hover)).tooltip(this.editing ? "Show formatted (Esc)" : "Edit the note")
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.pressed = Boolean(this.editing); })
      .on_click((_e, cx) => { cx.stop_propagation(); if (this.pressed) this.endEdit(cx); else this.edit(cx); })
      .child(svg("mods/space-notes/pencil.svg").size(14).text_color(this.editing ? t.foreground : t.muted));
  }

  noteBody(t) {
    const { state } = this.note, box = div().flex_1().min_h(0).flex().flex_col().px(14).pt(12).pb(10);
    if (this.editing) return box.id("note-editor").child(Editor.new(state).flex_1().min_h(0))
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.endEdit(cx); } });
    const text = state.value();
    return div().id("note-text").flex_1().min_h(0).overflow_y_scrollbar().px(14).pt(12).pb(10).text_size(12.5).text_color(t.foreground)
      .on_mouse_down("left", (e, cx) => { if (e.click_count === 2) this.edit(cx); })
      .child(text.trim() ? TextView.markdown("note-markdown", text).selectable(true).raw_html(false)
        : div().text_size(12).text_color(t.dim).child("The note is empty. Double-click here or use the pencil to write."));
  }

  render() {
    if (this.mode === "controller") return div();
    beginSpinners(this.spin);
    refreshSettings();
    const t = theme();
    if (this.placeholder) {
      const missing = shared(MISSING);
      return h_flex().id("overseer-missing").size_full().px(14).items_center().justify_center().bg(t.background).text_size(12).text_color(t.dim)
        .when(Boolean(missing?.why), (el) => el.tooltip(missing.why)).child(missingText(missing));
    }
    // PANEL VIEWS: the dialog copy shows while herdr-tabs keeps NOTES_DIALOG on it; closed elsewhere, it closes itself.
    const dialog = this.dialog;
    if (dialog) {
      const open = shared(NOTES_DIALOG)?.overlay === this.own;
      if (open) this.seenOpen = true;
      else { if (this.seenOpen) this.closeStale(); return div(); }
    }
    // The header ends with the expand button (the dialog's: collapse); RESPONSIVE MODES (panels.md, PANEL ALWAYS OPEN
    // exception): outside wide mode the panel's header then ends with a × that hides the panel.
    // With suggestions the note has its own bar below them, which holds the status and the pencil.
    const visible = dialog || copyShown("notes"); // PANEL OVERLAY: the overlay copy always shows; PANEL VIEWS: the dialog too
    const cards = visible ? this.cards?.element(t) ?? null : null;
    const ends = [cards ? null : this.editButton(t), viewButton("notes", dialog, { t, before: () => this.handoff() }), dialog ? null : panelCloseButton(t)].filter(Boolean);
    const header = (status) => h_flex().h(42).px(14).gap(8).flex_none().items_center().border_b(1).border_color(t.border)
      .child(visible && overseerWorks() ? spinner("space-notes", 14, t.working) : svg(notesIcon()).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(notesName()))
      .children(status ? [status] : [])
      .children(ends);
    // PANEL OVERLAY: the overlay copy as the panel card. PANEL VIEWS: the dialog copy as a card in the dialog margin;
    // an outside press or Esc closes it (herdr-tabs close-notes: closes only); framed, the dialog around it does.
    const shell = (status, body) => {
      const inner = v_flex().size_full().min_h(0).bg(t.background).child(header(status)).child(body);
      if (props()?.framed) return panelRoot(inner.id("notes-framed").on_key_down((e, cx) => {
        if (e.key === "escape") { cx.stop_propagation(); if (dialog) run("herdr-tabs.close-notes"); else closePanel(); } }));
      if (!dialog) return panelRoot(inner);
      const box = dialogBox();
      return v_flex().id("notes-dialog").size_full().min_w(0).pt(box.top).pr(box.right).pb(box.bottom).pl(box.left)
        .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); run("herdr-tabs.close-notes"); } })
        .child(v_flex().id("notes-dialog-card").flex_1().min_h(0).min_w(0).overflow_hidden().rounded(12).border(1).border_color(t.border)
          .bg(t.background).shadow_lg().on_mouse_down_out((_e, cx) => { cx.stop_propagation(); run("herdr-tabs.close-notes"); })
          .child(inner));
    };
    const hint = (text) => div().px(14).py(12).text_size(12).text_color(t.dim).child(text);
    // Read the note and build its editor only while the Notes show (layout() redraws this copy when it opens).
    const n = this.note;
    // NOTES VIEW: pane.focus takes the keyboard from a pane, not from this editor, which gives it back first.
    const keysAt = shared(TERMINAL_KEYS);
    if (keysAt !== this.keysAt) {
      this.keysAt = keysAt;
      if (visible) focusLater(this.cx, () => { n.state?.blur(); this.cards?.blur(); run("pane.focus", { terminal: overseerTerminal() }); });
    }
    if (!visible) {
      this.editing = false;
      return shell(null, hint(""));
    }
    if (!n.asked) this.load();
    // PANEL VIEWS: a collapse (or a key) shows this always-mounted copy again: it reads the note first, so the dialog's last
    // keys (saved, or handed over as PENDING) show here.
    const at = dialog ? 0 : wantsFocus("notes", this.focusAt);
    if (at) {
      this.focusAt = at;
      this.editing = false;
      if (!n.dirty && !n.saving) this.load();
    }
    const status = n.status === "error"
      ? div().id("notes-status").text_size(11).text_color(t.ansi1 ?? t.foreground).tooltip(n.error || "Save failed").child("Save failed")
      : div().text_size(11).text_color(t.dim).child(n.status === "loading" ? "Loading…" : n.saving || n.dirty ? "Saving…" : "Saved");
    const body = n.state ? this.noteBody(t)
      : n.status === "error" ? hint(`Could not read the note: ${n.error}`) : hint("Loading…");
    // OVERSEER SUGGESTIONS: the cards above, the note in the lower third (half while it is edited). With no card the note keeps
    // its place in the tree, so its editor is the same one when a card comes or goes.
    return shell(cards ? null : status, v_flex().flex_1().min_h(0)
      .child(cards ? v_flex().flex_basis(0).flex_grow(this.editing ? 1 : 2).min_h(0).child(cards) : div())
      .child(v_flex().id("note-part").flex_basis(0).flex_grow(1).min_h(0).when(Boolean(cards), (el) => el.border_t(1).border_color(t.border))
        .child(!cards ? div() : h_flex().h(32).pl(14).pr(14).gap(8).flex_none().items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child("Note"))
          .child(status).children([this.editButton(t)].filter(Boolean)))
        .child(body)));
  }
}
