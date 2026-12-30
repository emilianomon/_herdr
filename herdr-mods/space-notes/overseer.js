// PERMANENT ORCHESTRATOR (_herdr; herdr-dev skill, references/system.md), the app's half: the controller copy of
// space-notes runs `bin/overseer.py tick` (it starts the terminal, brings it back and tells it what changed) and keeps the
// Notes view in step with that terminal (./notes-view.js). NO OS BACKGROUND JOBS: only while the app is open.
import { exec, setShared, spaces, terminals } from "herdr";
import { HERDR_DIR } from "./config.js";
import { ORCHESTRATOR_DIR, refreshSettings } from "./settings.js";
import { overseerTerminal, questionOwners, runsAgent } from "./terminal-icon.js";
import { syncNotesPanel, refitNotesViews } from "./notes-view.js";

export const TICK_MS = 2000;
export const MISSING = "space-notes.overseer"; // {held, retry_at, why} of the last run that left no terminal, else null
const MISSING_MS = 5000; // its terminal is gone: the next run at once, then this far apart (RUN_MS while it is held)
const RUN_MS = 30000;    // something changed or a line waits: at most this often

export class Overseer {
  constructor() {
    this.told = "";      // the signature of the last run
    this.waiting = false;
    this.againAt = 0;    // a waiting line is not due before this
    this.lookAt = 0;     // the next look for conflicts (bin/conflicts.py), 0: none, no two Orchestrators share a repo
    this.worked = false; // an agent worked since the last look: without that no file changed worth one
    this.nextAt = 0;     // no run before this (a missing terminal)
    this.ranAt = 0;
    this.running = false;
    this.views = null;   // what the last tick saw open (refitNotesViews)
    this.failed = "";
  }

  tick(now = Date.now()) {
    refreshSettings();
    let all;
    try { all = terminals() ?? []; } catch { return; } // not available while the mod reloads
    if (!all.length) return;
    const terminal = overseerTerminal(all);
    try {
      syncNotesPanel(terminal);
      this.views = refitNotesViews(this.views, (address) => all.some((t) => t.address === address && t.state === "live"), terminal);
    } catch (e) { this.log(`notes view: ${String(e?.message ?? e)}`); }
    if (this.running || (!ORCHESTRATOR_DIR && !terminal)) return;
    this.worked ||= all.some((t) => t.address !== terminal && t.status === "working");
    if (terminal ? now - this.ranAt < RUN_MS : now < this.nextAt) return;
    const sig = this.signature(all, terminal);
    const due = (this.waiting && now >= this.againAt) || (this.lookAt > 0 && this.worked && now >= this.lookAt);
    if (terminal && sig === this.told && !due) return;
    this.run(sig, now);
  }

  // The sessions as bin/overseer.py compares them: spaces, and each local agent, with the turn of those that lead others
  // and whether it waits; and its own turn, so the state keeps the session it is in now (a /clear starts another).
  signature(all, terminal) {
    const local = all.filter((t) => t.state === "live" && !t.address.includes("/") && t.address !== terminal && runsAgent(t));
    const sp = spaces();
    const { leads } = questionOwners(all, undefined, sp);
    return JSON.stringify([ORCHESTRATOR_DIR, terminal, all.find((t) => t.address === terminal)?.turn ?? null,
      sp.filter((s) => !s.machine).map((s) => [s.id, s.name]),
      local.map((t) => [t.address, leads(t.address) ? t.turn ?? null : null, t.status === "blocked"])]);
  }

  async run(sig, now) {
    this.running = true;
    this.ranAt = now;
    const worked = this.worked;
    this.worked = false;
    let looked = false;
    try {
      const r = await exec("python3", [`${HERDR_DIR}/bin/overseer.py`, "tick"], { cwd: HERDR_DIR, timeout: 150000 });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).slice(-200));
      const reply = JSON.parse(r.stdout);
      this.told = sig;
      this.waiting = Boolean(reply.waiting);
      this.againAt = (Number(reply.again_at) || 0) * 1000;
      this.lookAt = (Number(reply.look_at) || 0) * 1000;
      looked = Boolean(reply.looked);
      this.nextAt = Number(reply.retry_at) > 0 ? reply.retry_at * 1000 : Date.now() + (reply.held ? RUN_MS : MISSING_MS);
      const { held, retry_at, why } = reply;
      setShared(MISSING, !reply.address && (held || retry_at) ? { held, retry_at, why } : null);
      this.log(why ? `overseer: ${why}` : "");
    } catch (e) {
      this.waiting = true;
      this.againAt = 0;
      this.nextAt = Date.now() + RUN_MS;
      setShared(MISSING, { retry_at: this.nextAt / 1000, why: String(e?.message ?? e) });
      this.log(`overseer: ${String(e?.message ?? e)}`);
    } finally {
      this.running = false;
      if (!looked) this.worked ||= worked;
    }
  }

  // One line per new reason, not one per tick.
  log(text) {
    if (text && text !== this.failed) console.log(`space-notes: ${text}`);
    this.failed = text;
  }
}
