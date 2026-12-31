// The one reader of a folder of cards that a script keeps (_herdr; FeedbackReader in feedbacks.js, SuggestionReader in
// space-notes/suggestions.js): a scan at the start, on a change of the folder and when the reader's own look() asks for
// one. No scan while no Orchestrator folder is set. Every write of a shared key redraws every mod, so publish() writes
// the cards only when they changed.
import { checking, exec, shared, setShared, watchFolder } from "herdr";
import { hasOrchestrator, refreshSettings } from "./settings.js";

const CARD_TICK_MS = 2000;
export const CARD_RETRY_MS = 6000;

export class CardReader {
  constructor(key, script, folder) { Object.assign(this, { key, script, folder }); }

  start(cx) {
    if (checking()) return;
    this.cx = cx;
    this.tick();
    cx.timer?.every?.(CARD_TICK_MS, () => this.tick());
  }

  close() {
    this.closed = true;
    try { this.watch?.cancel?.(); } catch {}
  }

  tick(now = Date.now()) {
    if (this.closed) return;
    refreshSettings();
    if (!hasOrchestrator()) {
      if (shared(this.key)) setShared(this.key, null);
      this.failed = true; // scan when a folder is set again
      return;
    }
    if (!this.watching) { this.watching = true; this.watchCards(); return; }
    this.look(now);
  }

  watchCards() {
    this.cx.spawn(async (cx) => {
      const pause = () => new Promise((resolve) => cx.timer.after(CARD_RETRY_MS, resolve));
      while (!this.closed) {
        const started = Date.now();
        let changed = null;
        try {
          await exec("mkdir", ["-p", this.folder]);
          this.watch = watchFolder(this.folder);
          this.scan(); // after the watch started, so no write falls between two watches
          changed = await this.watch;
        } catch { changed = null; }
        if (this.closed) return;
        if (!changed || (!changed.length && Date.now() - started < 100)) await pause();
      }
    });
  }

  options() { return []; }

  scan(now = Date.now()) {
    if (this.closed || !hasOrchestrator()) return;
    if (this.scanning) { this.again = true; return; }
    this.scanning = true;
    this.scannedAt = now;
    this.starting(now);
    this.cx.spawn(async () => {
      let found = null;
      try {
        const r = await exec("python3", [this.script, "scan", ...this.options()], { timeout: 120000 });
        if (r?.code === 0) found = JSON.parse(r.stdout);
      } catch { found = null; }
      this.scanning = false;
      this.failed = !Array.isArray(found?.items);
      if (this.closed) return;
      if (!this.failed && hasOrchestrator()) this.publish(found);
      if (this.again) { this.again = false; this.scan(); }
    });
  }
}
