// ORCHESTRATOR FEEDBACKS (_herdr; spec: herdr-dev skill, references/panels.md): the shared parts of the Feedbacks panel
// (mod herdr-feedbacks): its shared keys, the open cards as the feed shows them, the state line of a card, and the one
// reader of the cards (FeedbackReader, run by the always-shown tab bar). Copied into herdr-feedbacks and herdr-tabs by
// bin/tab-namer-install.sh, next to questions.js, whose feed helpers both panels use.
import { checking, exec, shared, setShared, terminals, watchFolder } from "herdr";
import { HERDR_DIR, HERDR_STATE } from "./config.js";
import { runsAgent } from "./terminal-icon.js";
import { hasOrchestrator, inOrchestratorHome, refreshSettings } from "./settings.js";
import { questionsOpen, normLater } from "./questions.js";

export const FEEDBACKS_OPEN = "herdr-feedbacks.open"; // { overlay, seen }: the dialog's flag, as questions.js OPEN
export const FEEDBACK_CARDS = "herdr-feedbacks.cards"; // { items, at }: the last scan, written only on a change
export const FEEDBACK_DRAFTS = "herdr-feedbacks.drafts"; // { [card id]: text }: typed, not sent; goes only with its card
export const FEEDBACK_FILTER = "herdr-feedbacks.filter";
export const FEEDBACK_LATER = "herdr-feedbacks.later";
export const FEEDBACK_SCRIPT = `${HERDR_DIR}/bin/feedbacks.py`;
const FEEDBACK_DIR = `${HERDR_STATE}/.session/feedbacks`;
const FEEDBACK_TICK_MS = 2000, FEEDBACK_RETRY_MS = 6000, FEEDBACK_BACK_MS = 60000;

// Open the Feedbacks dialog (a phone, or a layout with no panel child), or close it when it is open; `api` as
// questions.js toggleQuestions.
export function toggleFeedbacks(api) {
  const flag = questionsOpen(api.shared(FEEDBACKS_OPEN));
  if (flag) {
    api.setShared(FEEDBACKS_OPEN, null);
    if (flag.overlay) api.closeOverlay(flag.overlay);
    return;
  }
  const overlay = api.openOverlay({ mod: "herdr-feedbacks", kind: "dialog", modal: true, ...api.box });
  api.setShared(FEEDBACKS_OPEN, { overlay: overlay ?? null, seen: Date.now() });
}

export const feedbackDrafts = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
export function withDraft(store, id, text) {
  const out = { ...feedbackDrafts(store) };
  if (String(text ?? "").trim()) out[id] = String(text);
  else delete out[id];
  return out;
}

// The cards the feed shows, in the shape of the Questions feed items (one free text row each), so its grouping, filter,
// Later and cursor work on them. A card its Orchestrator took back stays only while it holds text of the user.
const TEXT_ROW = [{ text: "", options: [], multi: false, other: true }];
export function feedbackItems(cards, drafts, editing = null) {
  const typed = feedbackDrafts(drafts);
  return (cards?.items ?? []).filter((c) => !c.withdrawn || c.feedback || typed[c.id] || editing === c.id)
    .map((c) => ({ ...c, questions: TEXT_ROW }));
}

const HELD = {
  dialog: "Held: the Orchestrator has a dialog open. It is sent once the dialog closes.",
  working: "Held: the Orchestrator is busy. It is sent once it can take a message.",
  draft: "Held: its input box holds an unsent draft. It is sent once you send or clear that draft in its terminal.",
  gone: "Held: it is sent once the Orchestrator is back.",
};
// The state lines of a card: [{ text, warn }].
export function feedbackState(card) {
  const out = [], fb = card.feedback;
  if (card.withdrawn) out.push({ text: "Taken back by the Orchestrator.", warn: true });
  if (card.gone) out.push({ text: "The Orchestrator has closed.", warn: true });
  if (fb?.state === "maybe") out.push({ text: "Sending was cut off: it may have arrived. Look at its terminal before you send it again.", warn: true });
  else if (fb?.state === "held") out.push({ text: card.gone ? HELD.gone : HELD[fb.why] ?? "Held: it is sent as soon as the Orchestrator can take it.", warn: false });
  else if (!fb && card.gone) out.push({ text: "Feedback you send is kept and goes out once it is back.", warn: false });
  return out;
}

// The one reader: a scan at the start, on a change of the cards folder and when an Orchestrator terminal appears or
// ends. An Orchestrator that comes back is known by its session, which its terminal shows only later (its launcher, a
// /resume): while a card's Orchestrator is closed and another is live, it looks again. No scan while no Orchestrator
// folder is set. Every write of a shared key redraws every mod, so the cards
// are written only when they changed.
export class FeedbackReader {
  start(cx) {
    if (checking()) return;
    this.cx = cx;
    this.tick();
    cx.timer?.every?.(FEEDBACK_TICK_MS, () => this.tick());
  }

  close() {
    this.closed = true;
    try { this.watch?.cancel?.(); } catch {}
  }

  tick(now = Date.now()) {
    if (this.closed) return;
    refreshSettings();
    if (!hasOrchestrator()) {
      if (shared(FEEDBACK_CARDS)) setShared(FEEDBACK_CARDS, null);
      this.failed = true; // scan when a folder is set again
      return;
    }
    if (!this.watching) { this.watching = true; this.watchCards(); return; }
    const items = shared(FEEDBACK_CARDS)?.items ?? [];
    const live = items.length ? this.orchestrators() : "";
    if (items.length > 0 && live !== this.live) { this.scan(now); return; }
    // An answer that was not final: hc was silent, a line was on its way, or the scan failed.
    const open = this.failed || items.some((c) => c.gone === null || c.feedback?.state === "sending");
    const back = live && items.some((c) => c.gone);
    if (!open && !back) return;
    const wait = open || now - this.changedAt < FEEDBACK_BACK_MS ? FEEDBACK_RETRY_MS : FEEDBACK_BACK_MS;
    if (now - (this.scannedAt ?? 0) >= wait) this.scan(now);
  }

  orchestrators() {
    return (terminals() ?? []).filter((t) => t?.address && !t.address.includes("/") && (!t.state || t.state === "live")
      && runsAgent(t) && inOrchestratorHome(t.cwd)).map((t) => t.address).sort().join(" ");
  }

  watchCards() {
    this.cx.spawn(async (cx) => {
      const pause = () => new Promise((resolve) => cx.timer.after(FEEDBACK_RETRY_MS, resolve));
      while (!this.closed) {
        const started = Date.now();
        let changed = null;
        try {
          await exec("mkdir", ["-p", FEEDBACK_DIR]);
          this.watch = watchFolder(FEEDBACK_DIR);
          this.scan(); // after the watch started, so no write falls between two watches
          changed = await this.watch;
        } catch { changed = null; }
        if (this.closed) return;
        if (!changed || (!changed.length && Date.now() - started < 100)) await pause();
      }
    });
  }

  scan(now = Date.now()) {
    if (this.closed || !hasOrchestrator()) return;
    if (this.scanning) { this.again = true; return; }
    this.scanning = true;
    this.scannedAt = now;
    const live = this.orchestrators();
    if (live !== this.live) this.changedAt = now;
    this.live = live;
    this.cx.spawn(async () => {
      let items = null;
      try {
        const keep = Object.keys(feedbackDrafts(shared(FEEDBACK_DRAFTS))).join(",");
        const r = await exec("python3", [FEEDBACK_SCRIPT, "scan", ...(keep ? ["--keep", keep] : [])], { timeout: 120000 });
        if (r?.code === 0) items = JSON.parse(r.stdout).items;
      } catch { items = null; }
      this.scanning = false;
      this.failed = !Array.isArray(items);
      if (this.closed) return;
      if (!this.failed && hasOrchestrator()) this.publish(items);
      if (this.again) { this.again = false; this.scan(); }
    });
  }

  publish(items) {
    const ids = new Set(items.map((c) => c.id));
    if (JSON.stringify(items) !== JSON.stringify(shared(FEEDBACK_CARDS)?.items)) setShared(FEEDBACK_CARDS, { items, at: Date.now() });
    for (const [key, store] of [[FEEDBACK_DRAFTS, feedbackDrafts(shared(FEEDBACK_DRAFTS))], [FEEDBACK_LATER, normLater(shared(FEEDBACK_LATER))]]) {
      const kept = Object.entries(store).filter(([id]) => ids.has(id));
      if (kept.length !== Object.keys(store).length) setShared(key, Object.fromEntries(kept));
    }
  }
}
