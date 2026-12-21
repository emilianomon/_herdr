// space-notes (_herdr, SPACE NOTES): a Markdown note per space, in the side panel (child
// "notes" of panel-body, button "Notes" left of Questions in herdr-tabs). Saved on disk as
// data/space-notes/<space id>.md (autosave 600 ms after the last key); deleted (moved to data/space-notes/trash/,
// purged after 7 days) when the space closes while Herdr runs; a shutdown + restore finds it again by space name. The
// cleanup runs in a second copy of this mod, the 1 px sidebar block "notes-controller" (props.mode "controller"); its
// rules are in ./store.js. Agents write a space's note with bin/space-note.py when asked (SPACE NOTES BY AGENTS); the
// panel watches the folder. PANEL VIEWS: a third copy is the expanded Notes, a full-window dialog with the dialog
// margin (props.view "dialog", opened by herdr-tabs); same editor and autosave, its header ends with the collapse
// button (the panel's: the expand button). Unsaved text goes over through the PENDING handoff, as between overlay
// copies. Source: _herdr/herdr-mods/space-notes, installed by bin/tab-namer-install.sh; layout blocks by
// bin/herdr-layout.py.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor } from "gpui-base";
import { spaces, machines, props, theme, shared, setShared, readTextFile, writeTextFile, exec, appHome, watchFolder, run, closeOverlay } from "herdr";
import { HERDR_STATE } from "./config.js";
import { newEditor } from "./code-editor.js";
import { TICK_MS, parseIndex, cleanupPlan, expiredTrash } from "./store.js";
// RESPONSIVE MODES: the panel's on-demand × (responsive.js, copied by bin/tab-namer-install.sh)
// PANEL VIEWS (responsive.js)
import { copyShown, panelCopyClose, panelRoot, panelCloseButton, viewButton, wantsFocus, dialogBox, focusLater } from "./responsive.js";

const NOTES_DIALOG = "space-notes.dialog"; // PANEL VIEWS: { overlay, at } of the open Notes dialog (herdr-tabs writes it)
const STALE_MS = 2000; // a dialog copy that never sees NOTES_DIALOG closes itself
const REV = "space-notes.rev"; // bumped by the controller after it moved or removed notes: the panel reloads
const SAVE_MS = 600;
const RESCAN_MS = 10 * 60000; // the controller reads the index at least this often (daily `seen`), else on a change
const PRUNE_MS = 3600000;
const RETRY_MS = 60000; // a failed cleanup write waits this long, doubled per failure up to RESCAN_MS
const WATCH_RETRY_MS = 5000; // a failed folder watch waits this long before the next one
const dir = () => `${appHome()}/data/space-notes`;
const indexPath = () => `${dir()}/index.json`;
const validId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
const notePath = (id) => `${dir()}/${id}.md`;
const message = (e) => String(e?.message ?? e);
const ok = (result) => result?.code === 0;

// PANEL OVERLAY: an overlay copy's unsaved text while its close still writes it ({space id: text}). The next overlay
// copy (each open is a new one) waits for that write before it reads the file, and takes the text over if it never lands.
const PENDING = "space-notes.pending";
const pendingText = (id) => { const text = shared(PENDING)?.[id]; return typeof text === "string" ? text : null; };
const dropPending = (id, text) => {
  const all = { ...(shared(PENDING) ?? {}) };
  if (!(id in all) || (text !== undefined && all[id] !== text)) return;
  delete all[id];
  setShared(PENDING, all);
};

let dirReady = false;
async function ensureDir() {
  if (dirReady) return;
  await exec("/bin/mkdir", ["-p", `${dir()}/trash`]);
  dirReady = true;
}

// Index writes are compare-and-set (the panel and the controller both write it): retried on a stale snapshot.
async function updateIndex(change) {
  await ensureDir();
  for (let tries = 0; ; tries++) {
    const disk = await readTextFile(indexPath());
    const next = change(parseIndex(disk));
    if (!next) return;
    try { await writeTextFile(indexPath(), JSON.stringify(next), disk); return; }
    catch (e) { if (tries >= 3) throw e; }
  }
}

export default class SpaceNotes extends View {
  init(_props, cx) {
    this.cx = cx;
    this.mode = props()?.mode ?? null;
    if (this.mode === "controller") {
      this.seen = new Set();
      this.missing = new Map();
      this.sig = "";
      this.scanAt = 0;
      this.pruneAt = 0;
      cx.timer.every(TICK_MS, (cx) => this.tick(cx));
      return;
    }
    this.dialog = props()?.view === "dialog"; // PANEL VIEWS: the expanded Notes
    this.own = props()?.overlay ?? null;
    // The overlay copy and the dialog copy are new copies on each open: their unsaved text goes over through PENDING.
    this.overlay = Boolean(props()?.panelOverlay) || this.dialog;
    if (this.dialog) cx.timer.after(STALE_MS, () => this.closeStale());
    this.notes = new Map(); // space id -> { id, name, state, disk, dirty, saving, again, indexed, status, error, timer, task }
    this.shown = null;
    this.rev = shared(REV) ?? 0;
    this.watchNotes();
  }

  // ---- controller ----

  async tick(cx) {
    if (this.busy) return;
    const now = Date.now();
    const ready = machines().find((m) => m.name === null)?.layout === "ready";
    // One live set for every decision: nothing counts as live (or gone) while the local layout is not ready.
    const local = ready ? spaces().filter((s) => !s.machine && validId(s.id)).map((s) => ({ id: s.id, name: s.name ?? "" })) : [];
    const sig = `${ready}|${local.map((s) => `${s.id}:${s.name}`).join("|")}`;
    if (now < (this.retryAt ?? 0)) return;
    if (sig === this.sig && !this.missing.size && now - this.scanAt < RESCAN_MS) return;
    this.busy = true;
    try {
      if (now - this.pruneAt >= PRUNE_MS) { this.pruneAt = now; await this.pruneTrash(now); }
      const disk = await readTextFile(indexPath());
      const index = parseIndex(disk);
      const liveIds = new Set(local.map((s) => s.id));
      const gone = ready && Object.keys(index).some((id) => !liveIds.has(id) && this.seen.has(id));
      const safe = !gone || (await readTextFile(`${HERDR_STATE}/.session/frozen`)) === null;
      // The plan works on copies: they are kept only when its index write lands (a stale write retries next tick).
      const seen = new Set(this.seen), missing = new Map(this.missing);
      const plan = cleanupPlan({ index, live: local, seen, missing, safe, now, ready });
      let next = plan.index;
      // Files first, each checked: a failed move keeps its entry, so no note is left on disk without one.
      for (const id of plan.trash) {
        if (!validId(id)) continue;
        await ensureDir();
        const moved = await exec("/bin/mv", ["-f", notePath(id), `${dir()}/trash/${id}-${now}.md`]).catch(() => null);
        if (!ok(moved) && (await readTextFile(notePath(id))) !== null) next = { ...next, [id]: index[id] };
      }
      const adopted = [];
      for (const [from, to] of plan.adopt) {
        if (!validId(from) || !validId(to)) continue;
        // The target has a note already (typed before this tick, or an earlier move whose index write failed): no move;
        // the target keeps an entry, the old one stays while its file does (30-day orphan rule).
        const free = (await readTextFile(notePath(to))) === null;
        const moved = free && ok(await exec("/bin/mv", ["-n", notePath(from), notePath(to)]).catch(() => null));
        const left = (await readTextFile(notePath(from))) !== null;
        if (moved && !left) { adopted.push(to); continue; }
        if (!free) adopted.push(to); // an earlier move whose index write failed: the panel still reloads the target
        next = { ...next };
        if (left) next[from] = index[from]; else delete next[from];
        if (free) delete next[to];
      }
      if (next) {
        try { await writeTextFile(indexPath(), JSON.stringify(next), disk); }
        catch (e) { throw new Error(`index write failed: ${message(e)}`); }
      }
      this.seen = seen; this.missing = missing;
      this.sig = sig; this.scanAt = now; this.failures = 0; this.retryAt = 0;
      if (plan.trash.length || adopted.length) setShared(REV, now);
    } catch (e) {
      console.log(`space-notes: cleanup failed: ${message(e)}`);
      this.sig = "";
      this.failures = (this.failures ?? 0) + 1;
      this.retryAt = this.failures > 1 ? now + Math.min(RETRY_MS * 2 ** (this.failures - 2), RESCAN_MS) : 0;
    }
    finally { this.busy = false; }
  }

  async pruneTrash(now) {
    const list = await exec("/bin/ls", [`${dir()}/trash`]).catch(() => null);
    if (list?.code !== 0) return;
    const old = expiredTrash(list.stdout.split("\n").filter(Boolean), now).filter((n) => /^[A-Za-z0-9_-]+\.md$/.test(n));
    if (old.length) await exec("/bin/rm", ["-f", ...old.map((n) => `${dir()}/trash/${n}`)]).catch(() => null);
  }

  // ---- panel ----

  // Outside writes (bin/space-note.py: an agent asked to write a note): a loaded note whose file changed is reloaded
  // when it is not being edited; one being edited merges the appended text at its next save (save()).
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
        for (const n of this.notes.values()) {
          if (!n.state || !(folder || changed.some((p) => p.endsWith(`/${n.id}.md`)))) continue;
          if (n.dirty || n.saving) n.stale = true; // reloaded when its save ends with nothing left to write
          else this.load(n);
        }
      }
    });
  }

  note(space) {
    let n = this.notes.get(space.id);
    if (n) { n.name = space.name ?? ""; return n; }
    n = { id: space.id, name: space.name ?? "", state: null, disk: null, dirty: false, saving: false, again: false, indexed: false, status: "loading", error: "", timer: null, task: null };
    this.notes.set(space.id, n);
    this.load(n);
    return n;
  }

  // `after`: runs once the read ended (the panel copy takes the keyboard only then: PANEL VIEWS).
  load(n, after = null) {
    this.cx.spawn(async (cx) => {
      try {
        for (let i = 0; i < 20 && pendingText(n.id) !== null; i++) await cx.sleep(100); // PANEL OVERLAY: the last copy's write
        const text = await readTextFile(notePath(n.id));
        if (this.notes.get(n.id) !== n) return;
        if (n.dirty || n.saving) return; // typed meanwhile: the editor wins
        n.stale = false;
        n.disk = text;
        let redraw = n.status !== "saved" || n.error !== "";
        if (!n.state) {
          n.state = newEditor(text ?? "", "note.md", false, { soft_wrap: true, line_numbers: false, folding: false });
          n.state.on("change", (_e, cx) => this.changed(n, cx));
          redraw = true;
        } else if (n.state.value() !== (text ?? "")) { n.silent = true; try { n.state.set_value(text ?? ""); } finally { n.silent = false; } redraw = true; }
        n.status = "saved"; n.error = "";
        const left = pendingText(n.id); // a closed copy's text that never reached the file: unsaved here, saved again
        if (left !== null) {
          dropPending(n.id, left);
          if (left !== (text ?? "")) { n.silent = true; try { n.state.set_value(left); } finally { n.silent = false; } this.changed(n, cx); redraw = true; }
        }
        if (redraw) cx.notify(); // the reload after this panel's own save changes nothing: no redraw
      } catch (e) { n.status = "error"; n.error = message(e); cx.notify(); }
      finally { after?.(); }
    });
  }

  // Every key: one debounce task per note (the last one wins); a redraw only when the label turns to "Saving…".
  changed(n, cx) {
    if (!n.state || n.silent) return;
    const was = n.dirty;
    n.dirty = true;
    n.timer?.cancel();
    n.timer = cx.timer.after(SAVE_MS, (cx) => { n.timer = null; this.save(n, cx); });
    if (!was) cx.notify();
  }

  // Writes the editor text. A note that had a file when loaded: a stale snapshot (changed elsewhere) is overwritten, this
  // editor wins. A new note whose file appeared meanwhile (adopted after a restore): never overwritten, the typed text
  // goes after the file's text. `gone`: the space just left spaces() (written once more; the controller decides).
  save(n, cx, gone = false) {
    if (!n.state) return n.task ?? null;
    if (!gone && !spaces().some((s) => s.id === n.id)) return n.task ?? null;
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
          try { await writeTextFile(notePath(n.id), text, n.disk); }
          catch (e) {
            const current = await readTextFile(notePath(n.id));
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
            await writeTextFile(notePath(n.id), text, current);
          }
          n.disk = text;
          if (!n.indexed) {
            await updateIndex((index) => index[n.id] ? null : { ...index, [n.id]: { name: n.name, seen: Date.now() } });
            n.indexed = true;
          }
        } while (n.again);
        n.dirty = n.state.value() !== (n.disk ?? "");
        n.status = "saved"; n.error = "";
      } catch (e) { n.status = "error"; n.error = message(e); }
      finally { n.saving = false; }
      if (n.dirty && n.status === "saved" && !gone) await this.save(n, cx);
      else if (n.stale && !n.dirty && !gone && this.notes.get(n.id) === n) this.load(n); // an outside write seen while saving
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
    const n = this.notes.get(this.shown);
    if (!n?.state || !n.dirty || this.dialog) return;
    const text = n.state.value();
    setShared(PENDING, { ...(shared(PENDING) ?? {}), [n.id]: text });
    n.timer?.cancel();
    Promise.resolve(this.save(n, this.cx)).catch(() => null).then(() => { if (!n.dirty && n.status === "saved") dropPending(n.id, text); });
  }

  // The panel closes (quit, reload): wait for running writes, then write what is still unsaved.
  async close() {
    if (this.mode === "controller") return;
    panelCopyClose(); // PANEL OVERLAY
    if (this.dialog && shared(NOTES_DIALOG)?.overlay === this.own) setShared(NOTES_DIALOG, null);
    this.closed = true;
    this.watch?.cancel();
    const notes = [...this.notes.values()];
    for (const n of notes) n.timer?.cancel();
    const pending = this.overlay ? Object.fromEntries(notes.filter((n) => n.dirty && n.state).map((n) => [n.id, n.state.value()])) : {};
    if (Object.keys(pending).length) setShared(PENDING, { ...(shared(PENDING) ?? {}), ...pending });
    await Promise.all(notes.map((n) => n.task).filter(Boolean)).catch(() => null);
    await Promise.all(notes.filter((n) => n.dirty).map((n) => this.save(n, null, true))).catch(() => null);
    // The write landed (a merged one included: its text is the merge, not the typed text): the handoff is done.
    for (const n of notes) if (n.id in pending && !n.dirty && n.status === "saved") dropPending(n.id, pending[n.id]);
  }

  render(cx) {
    if (this.mode === "controller") return div();
    const t = theme();
    const all = spaces();
    // Spaces gone (layout ready only): their unsaved text is written once more, then the editor goes (the controller
    // decides about the note: removed when the space closed, kept for a restore during a shutdown).
    if (machines().find((m) => m.name === null)?.layout === "ready") {
      for (const [id, n] of this.notes) {
        if (all.some((s) => s.id === id)) continue;
        this.notes.delete(id);
        n.timer?.cancel();
        const task = n.dirty ? this.save(n, cx, true) : n.task;
        Promise.resolve(task).catch(() => null).then(() => n.state?.release());
      }
    }
    // The controller moved notes (restore by name) or removed some: reload the ones not being edited.
    const rev = shared(REV) ?? 0;
    if (rev !== this.rev) { this.rev = rev; for (const n of this.notes.values()) if (!n.dirty && !n.saving) this.load(n); }
    const space = all.find((s) => s.active) ?? null;
    if ((space?.id ?? null) !== this.shown) {
      const previous = this.notes.get(this.shown);
      if (previous?.dirty) { previous.timer?.cancel(); this.save(previous, cx); }
      this.shown = space?.id ?? null;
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
    const ends = [viewButton("notes", dialog, { t, before: () => this.handoff() }), dialog ? null : panelCloseButton(t)].filter(Boolean);
    const header = (title, status) => h_flex().h(42).px(14).gap(8).flex_none().items_center().border_b(1).border_color(t.border)
      .child(svg("mods/space-notes/notebook-pen.svg").size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(title))
      .children(status ? [status] : [])
      .children(ends);
    // PANEL OVERLAY: the overlay copy as the panel card. PANEL VIEWS: the dialog copy as a card in the dialog margin;
    // an outside press or Esc closes it (herdr-tabs close-notes: closes only).
    const shell = (title, status, body) => {
      const inner = v_flex().size_full().min_h(0).bg(t.background).child(header(title, status)).child(body);
      if (!dialog) return panelRoot(inner);
      const box = dialogBox();
      return v_flex().id("notes-dialog").size_full().min_w(0).pt(box.top).pr(box.right).pb(box.bottom).pl(box.left)
        .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); run("herdr-tabs.close-notes"); } })
        .child(v_flex().id("notes-dialog-card").flex_1().min_h(0).min_w(0).overflow_hidden().rounded(12).border(1).border_color(t.border)
          .bg(t.background).shadow_lg().on_mouse_down_out((_e, cx) => { cx.stop_propagation(); run("herdr-tabs.close-notes"); })
          .child(inner));
    };
    const hint = (text) => div().px(14).py(12).text_size(12).text_color(t.dim).child(text);
    if (!space) return shell("Notes", null, hint("No space shown"));
    if (space.machine || !validId(space.id)) return shell(space.name, null, hint("Notes are for local spaces"));
    // Read and build a space's editor only while the Notes panel shows (layout() redraws this copy when it opens).
    const visible = dialog || copyShown("notes"); // PANEL OVERLAY: the overlay copy always shows; PANEL VIEWS: the dialog too
    if (!visible && !this.notes.has(space.id)) return shell(space.name, null, hint(""));
    const n = this.note(space);
    const status = n.status === "error"
      ? div().id("notes-status").text_size(11).text_color(t.ansi1 ?? t.foreground).tooltip(n.error || "Save failed").child("Save failed")
      : div().text_size(11).text_color(t.dim).child(n.status === "loading" ? "Loading…" : n.saving || n.dirty ? "Saving…" : "Saved");
    // PANEL VIEWS: the editor takes the keyboard as the dialog opens and when a key or button shows the panel.
    if (n.state) {
      const at = dialog ? (this.focusedOnce ? 0 : 1) : wantsFocus("notes", this.focusAt);
      if (at) {
        this.focusedOnce = true;
        // PANEL VIEWS: a collapse (or a key) shows this always-mounted copy again: it reads the note first, so the
        // dialog's last keys (saved, or handed over as PENDING) are not overwritten by older text here.
        // The keyboard comes only after that read, so no key makes the note dirty before it (the read would be skipped).
        if (!dialog) this.focusAt = at;
        // Never in render; the panel copy's late focus (after the read, up to ~2 s) only while it still shows for that request.
        const still = () => dialog || (copyShown("notes") && this.focusAt === at);
        if (dialog || n.dirty || n.saving) focusLater(this.cx, () => { if (still()) n.state?.focus(); });
        else this.load(n, () => { if (still()) n.state?.focus(); });
      }
    }
    const body = n.state ? div().flex_1().min_h(0).flex().flex_col().px(14).pt(12).pb(10).child(Editor.new(n.state).flex_1().min_h(0))
      : n.status === "error" ? hint(`Could not read the note: ${n.error}`) : hint("Loading…");
    return shell(space.name, status, body);
  }
}
