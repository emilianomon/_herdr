// OVERSEER SUGGESTIONS (_herdr; spec: herdr-dev skill, references/panels.md): the permanent Orchestrator's workflow
// suggestions, one card each above the note, and the user's answer to each one (Edit, Decline, Approve), which
// bin/suggestions.py sends back to it. An approved card gets a new Orchestrator, started by the permanent one.
// Two parts: SuggestionReader (the controller copy) scans the cards into the shared SUGGESTIONS; SuggestionCards (each
// drawn copy of the Notes) shows them. A text field cannot be made in a render: a copy that finds a draft of another copy
// makes its field right after.
import { div } from "gpui-kit";
import { v_flex, h_flex, TextView, Textarea, TextareaState } from "gpui-base";
import { checking, exec, panes, props, run, shared, setShared, spaces, terminals, watchFolder } from "herdr";
import { HERDR_DIR, HERDR_STATE } from "./config.js";
import { openNotice } from "./notices.js";
import { closePanel } from "./responsive.js";
import { hasOrchestrator, refreshSettings } from "./settings.js";
import { spinner } from "./spinner.js";
import { overseerTerminal } from "./terminal-icon.js";

const SUGGESTIONS = "space-notes.suggestions"; // { items, waiting }: the last scan, written only on a change
const SUGGESTION_DRAFTS = "space-notes.suggestion-drafts"; // { [card id]: { text, card } }: open for editing, not saved
const SUGGESTION_SCRIPT = `${HERDR_DIR}/bin/suggestions.py`;
const SUGGESTION_DIR = `${HERDR_STATE}/.session/suggestions`;
const SCAN_TICK_MS = 2000, SCAN_RETRY_MS = 6000, SCAN_SLOW_MS = 60000;
const STARTED_MS = 86400000; // bin/suggestions.py STARTED_FOR
const STALE_ANSWER_MS = 600000; // bin/suggestions.py STALE_FOR
const DRAFT_MS = 600; // a typed text is kept this long after the last key
const OWN_WRITE_MS = 2000; // this copy's own write counts until the shared state reads it back, at most this long

const draftsOf = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});

export class SuggestionReader {
  start(cx) {
    if (checking()) return;
    this.cx = cx;
    this.tick();
    cx.timer.every(SCAN_TICK_MS, () => this.tick());
  }

  // A scan when the cards folder changed, the permanent Orchestrator came or went, a started card ran out, and now and
  // then while an answer waits (its worker may have ended).
  tick(now = Date.now()) {
    refreshSettings();
    if (!hasOrchestrator()) {
      if (shared(SUGGESTIONS)) setShared(SUGGESTIONS, null);
      this.failed = true; // scan when a folder is set again
      return;
    }
    if (!this.watching) { this.watching = true; this.watchCards(); return; }
    let all;
    try { all = terminals() ?? []; } catch { return; } // not available while the mod reloads
    if (!all.length) return;
    const { items = [], waiting = false } = shared(SUGGESTIONS) ?? {};
    if ((items.length || waiting) && overseerTerminal(all) !== this.overseer) { this.scan(now); return; }
    const over = items.some((c) => c.state === "started"
      && (now - c.state_at > STARTED_MS || !all.some((t) => t.address === c.terminal && t.state === "live")));
    const wait = this.failed ? SCAN_RETRY_MS : waiting || over ? SCAN_SLOW_MS : Infinity;
    if (now - (this.scannedAt ?? 0) >= wait || (over && !this.over)) this.scan(now);
    this.over = over;
  }

  watchCards() {
    this.cx.spawn(async (cx) => {
      const pause = () => new Promise((resolve) => cx.timer.after(SCAN_RETRY_MS, resolve));
      for (;;) {
        const started = Date.now();
        let changed = null;
        try {
          await exec("/bin/mkdir", ["-p", SUGGESTION_DIR]);
          const watch = watchFolder(SUGGESTION_DIR);
          this.scan(); // after the watch started, so no write falls between two watches
          changed = await watch;
        } catch { changed = null; }
        if (!changed || (!changed.length && Date.now() - started < 100)) await pause();
      }
    });
  }

  scan(now = Date.now()) {
    if (!hasOrchestrator()) return;
    if (this.scanning) { this.again = true; return; }
    this.scanning = true;
    this.scannedAt = now;
    this.overseer = overseerTerminal();
    this.cx.spawn(async () => {
      let found = null;
      try {
        const r = await exec("python3", [SUGGESTION_SCRIPT, "scan"], { timeout: 120000 });
        if (r?.code === 0) found = JSON.parse(r.stdout);
      } catch { found = null; }
      this.scanning = false;
      this.failed = !Array.isArray(found?.items);
      if (!this.failed && hasOrchestrator() && JSON.stringify(found) !== JSON.stringify(shared(SUGGESTIONS))) setShared(SUGGESTIONS, found);
      if (this.again) { this.again = false; this.scan(); }
    });
  }
}

const HELD_ANSWER = {
  dialog: "Held: the Overseer has a dialog open. Your answer is sent once it closes.",
  working: "Held: the Overseer is busy. Your answer is sent once it can take a message.",
  draft: "Held: the Overseer's input box holds an unsent draft. Your answer is sent once you send or clear it.",
  gone: "Held: your answer is sent once the Overseer is back.",
  error: "Held: the Overseer did not take the message. It is tried again.",
};

// What a card says below its text: { text, warn, busy, retry }, or null for one that waits for the user.
function suggestionState(card) {
  if (card.state === "failed") return { text: `Not started: ${card.why ?? ""}`, warn: true, retry: true };
  if (card.state === "started") return { text: "Started" };
  if (card.state !== "approved") return null;
  const a = card.answer;
  if (a?.state === "held" && a.why) return { text: HELD_ANSWER[a.why] ?? "Held: your answer is sent as soon as the Overseer can take it." };
  if (a?.state !== "sent") return { text: "Sending…", busy: true };
  if (Date.now() - a.sent_at > STALE_ANSWER_MS) return { text: "The Overseer has not started it yet.", warn: true, retry: true };
  return { text: "Starting…", busy: true };
}

const dayOf = (at) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

export class SuggestionCards {
  constructor(cx) {
    this.cx = cx;
    this.fields = new Map(); // card id -> { state, kept }: the open text fields; `kept`: the draft this copy last saw or wrote
    this.busy = {}; // card id -> true while its command runs
    this.errors = {}; // card id -> the refusal of its last command
    this.now = {}; // card id -> { base, patch }: what its last command left, until a scan brings another card
    this.own = null; // { value, base, at }: this copy's own write of the drafts
  }

  drafts() {
    const s = shared(SUGGESTION_DRAFTS) ?? null;
    if (this.own && Date.now() - this.own.at < OWN_WRITE_MS && JSON.stringify(s) === this.own.base) return this.own.value;
    this.own = null;
    return draftsOf(s);
  }

  writeDrafts(value) {
    this.own = { value, base: JSON.stringify(shared(SUGGESTION_DRAFTS) ?? null), at: Date.now() };
    setShared(SUGGESTION_DRAFTS, value);
  }

  // The shown cards, oldest first. A card taken back while its field is open stays, from the copy kept with its draft.
  cards() {
    if (!hasOrchestrator()) return [];
    const out = [], items = shared(SUGGESTIONS)?.items ?? [], drafts = this.drafts();
    for (const item of items) {
      const left = this.now[item.id];
      if (left && left.base !== JSON.stringify(item)) delete this.now[item.id];
      const card = this.now[item.id] ? { ...item, ...this.now[item.id].patch } : item;
      if (!card.gone) out.push(card);
    }
    for (const [id, draft] of Object.entries(drafts)) if (draft?.card && !items.some((c) => c.id === id)) out.push({ ...draft.card, back: true });
    return out.sort((a, b) => a.at - b.at);
  }

  // One field per open draft, made and freed outside a render.
  sync(cx) {
    if (this.closed) return;
    const drafts = this.drafts();
    for (const [id, field] of this.fields) if (!drafts[id]) { this.fields.delete(id); field.timer?.cancel(); field.state.release(); }
    for (const [id, draft] of Object.entries(drafts)) {
      const field = this.fields.get(id);
      if (!field) this.open(id, draft.text);
      else if (draft.text !== field.kept) { field.kept = draft.text; field.state.set_value(draft.text); }
    }
    cx?.notify?.();
  }

  open(id, text) {
    const state = TextareaState.new({ placeholder: "What the new Orchestrator should do", value: text });
    const field = { state, kept: text, timer: null };
    state.set_soft_wrap(true);
    state.set_auto_grow(3, 14);
    state.on("change", (_e, cx) => { field.timer?.cancel(); field.timer = cx.timer.after(DRAFT_MS, () => { field.timer = null; this.keep(id); }); });
    state.on("blur", () => this.keep(id));
    this.fields.set(id, field);
    return field;
  }

  keep(id) {
    const field = this.fields.get(id), drafts = this.drafts();
    if (!field || !drafts[id]) return;
    const text = String(field.state.value() ?? "");
    if (text === field.kept) return;
    field.kept = text;
    this.writeDrafts({ ...drafts, [id]: { ...drafts[id], text } });
  }

  // The view goes, or another copy of it opens: what was typed since the last write.
  keepAll() { for (const id of this.fields.keys()) this.keep(id); }

  blur() { for (const field of this.fields.values()) field.state.blur(); }

  close() {
    this.keepAll();
    this.closed = true;
    for (const field of this.fields.values()) { field.timer?.cancel(); try { field.state.release(); } catch { /* already gone */ } }
    this.fields.clear();
  }

  edit(card, cx) {
    if (this.busy[card.id]) return;
    delete this.errors[card.id];
    this.writeDrafts({ ...this.drafts(), [card.id]: { text: card.text, card } });
    this.open(card.id, card.text).state.focus();
    cx.notify();
  }

  endEdit(id, cx) {
    const { [id]: _gone, ...rest } = this.drafts();
    this.writeDrafts(rest);
    this.sync(cx);
  }

  save(card, cx) {
    const text = String(this.fields.get(card.id)?.state.value() ?? this.drafts()[card.id]?.text ?? "").trim();
    if (!text) { this.errors[card.id] = "The text is empty."; cx.notify(); return; }
    this.keep(card.id);
    this.command(card, ["edit", "--id", card.id, `--text=${text}`], cx, (out, cx) => { this.endEdit(card.id, cx); return { text, rev: out.rev }; });
  }

  approve(card, cx) {
    this.command(card, ["approve", "--id", card.id, "--rev", String(card.rev)], cx, () => ({ state: "approved", answer: { state: "held" } }));
  }

  decline(card, cx) {
    this.command(card, ["decline", "--id", card.id], cx, () => ({ gone: true }));
  }

  retry(card, cx) {
    this.command(card, ["retry", "--id", card.id], cx, () => ({ state: "approved", answer: { state: "held" } }));
  }

  // One bin/suggestions.py command of a card; `then` gives what the card looks like until the next scan. A refusal shows on
  // the card.
  command(card, args, cx, then) {
    if (this.busy[card.id]) return;
    this.busy[card.id] = true;
    delete this.errors[card.id];
    cx.notify();
    const item = (shared(SUGGESTIONS)?.items ?? []).find((c) => c.id === card.id);
    cx.spawn(async (cx) => {
      let out = null;
      try {
        const r = await exec("python3", [SUGGESTION_SCRIPT, ...args], { timeout: 60000 });
        out = JSON.parse(r.stdout);
      } catch (e) {
        out = { ok: false, error: `not done: ${String(e?.message ?? e)}` };
      }
      delete this.busy[card.id];
      if (this.closed && args[0] !== "edit") return;
      if (out.ok) {
        const patch = then(out, cx);
        if (item) this.now[card.id] = { base: JSON.stringify(item), patch };
      } else this.errors[card.id] = out.error ?? "not done";
      cx.notify();
    });
  }

  showTerminal(card) {
    if (props()?.view === "dialog") run("herdr-tabs.close-notes");
    else if (props()?.panelOverlay) closePanel(); // PANEL OVERLAY: the card goes with the terminal shown
    openNotice(run, panes(), { terminal: card.terminal }, spaces(), setShared);
  }

  // The cards, or null when there is none.
  element(t) {
    const cards = this.cards(), drafts = this.drafts(), ids = Object.keys(drafts);
    if (ids.length !== this.fields.size || ids.some((id) => this.fields.get(id)?.kept !== drafts[id].text)) this.cx.timer.after(0, (cx) => this.sync(cx));
    if (!cards.length) return null;
    const names = new Map(spaces().map((s) => [s.id, s.name]));
    return v_flex().id("suggestions").size_full().min_h(0).overflow_y_scrollbar().px(14).py(10).gap(10)
      .children(cards.map((card) => this.card(t, card, drafts[card.id], names)));
  }

  card(t, card, draft, names) {
    const { id } = card, busy = Boolean(this.busy[id]), state = draft ? null : suggestionState(card);
    const place = card.space && (names.get(card.space) ?? card.space);
    const button = (name, label, tip, on, primary = false) => div().id(`${name}-${id}`).flex_none().px(9).py(3).rounded(5).text_size(11.5)
      .border(1).border_color(primary ? t.accent : t.border).bg(primary ? t.accent : t.background).text_color(primary ? t.background : t.foreground)
      .tooltip(tip).when(busy, (el) => el.opacity(0.5))
      .when(!busy, (el) => el.cursor_pointer().hover((s) => (primary ? s.opacity(0.85) : s.bg(t.hover))).on_click((_e, cx) => { cx.stop_propagation(); on(cx); }))
      .child(label);
    const buttons = [];
    if (draft) buttons.push(button("scancel", "Cancel", "Keep the text as it was", (cx) => this.endEdit(id, cx)), button("ssave", "Save", "Use your text", (cx) => this.save(card, cx), true));
    else if (card.state === "open") buttons.push(button("sedit", "Edit", "Change the text", (cx) => this.edit(card, cx)),
      button("sdecline", "Decline", "Close it; the Overseer does not suggest it again", (cx) => this.decline(card, cx)),
      button("sapprove", "Approve", "The Overseer starts a new Orchestrator for it", (cx) => this.approve(card, cx), true));
    else if (card.state === "started") buttons.push(button("sopen", "Open", "Show the new Orchestrator's terminal", () => this.showTerminal(card)));
    else if (state?.retry) buttons.push(...(card.state === "failed" ? [button("sdecline", "Decline", "Close it; the Overseer does not suggest it again", (cx) => this.decline(card, cx))] : []),
      button("sretry", "Retry", "Ask the Overseer again", (cx) => this.retry(card, cx), true));
    const line = (text, color) => div().flex_1().min_w(0).whitespace_normal().text_size(11).text_color(color).child(text);
    return v_flex().id(`suggestion-${id}`).flex_none().min_w(0).rounded(8).border(1).border_color(t.border).bg(t.background).p(12).gap(8)
      .child(h_flex().min_w(0).gap(8).items_start()
        .child(div().flex_1().min_w(0).whitespace_normal().text_size(13).font_semibold().text_color(t.foreground).child(card.title))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(dayOf(card.at))))
      .when(Boolean(place), (el) => el.child(h_flex().min_w(0).child(div().min_w(0).truncate().px(5).rounded(4).bg(t.hover).text_size(10.5).text_color(t.muted).child(place))))
      .child(draft && this.fields.has(id) ? this.field(t, id)
        : div().min_w(0).text_size(12).text_color(t.muted).child(TextView.markdown(`suggestion-text-${id}`, draft?.text ?? card.text).selectable(true).raw_html(false)))
      .when(card.links?.length > 0, (el) => el.child(h_flex().min_w(0).flex_wrap().gap(8).children(card.links.map((link, i) =>
        div().id(`slink-${id}-${i}`).min_w(0).truncate().cursor_pointer().text_size(11.5).text_color(t.accent).hover((s) => s.underline())
          .tooltip(link.url).on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(link.url); }).child(link.label || link.url)))))
      .when(Boolean(card.back), (el) => el.child(line("The Overseer took this suggestion back. Save keeps it with your text.", t.ansi3)))
      .when(Boolean(this.errors[id]), (el) => el.child(line(this.errors[id], t.ansi1)))
      .child(h_flex().min_w(0).gap(8).items_center()
        .when(Boolean(state?.busy), (el) => el.child(spinner("space-notes", 12, t.working)))
        .child(state ? line(state.text, state.warn ? t.ansi3 : t.muted) : div().flex_1())
        .children(buttons));
  }

  // Esc leaves the field and keeps the text; Enter is a new line.
  field(t, id) {
    const { state } = this.fields.get(id);
    return div().id(`sfield-${id}`).min_w(0).px(8).py(6).rounded(5).border(1).border_color(t.border)
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); state.blur(); } })
      .child(Textarea.new(state).w_full().text_size(12.5));
  }
}
