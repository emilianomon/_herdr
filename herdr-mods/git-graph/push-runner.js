// _herdr: PUSH RUNNER (herdr-dev skill, references/panels.md, REVIEW DIALOG, PUSH). Herdr cancels a copy's pending
// calls when the copy closes, so a Push run inside the Review dialog's copy kept the dialog open until it ended. Each
// Push is now a job that runs in the push runner: a 1 px git-graph copy in `work` (role "push-runner",
// bin/herdr-layout.py) that never closes. git-graph copies share this module, so the dialog hands the job over here and
// reads its state (label, error, end) from the same object; a dialog closed meanwhile leaves the job running, and one
// opened again during it follows it. A job ended while no shown dialog follows it ends in a macOS notification (NO
// IN-APP TOASTS drops notify()). With no runner (a layout before it, its block not shown yet) the dialog runs the job
// in its own copy (pinned) and stays open until it ends, as before.
import { div } from "gpui-kit";
import { exec, notify } from "herdr";
import { runPush, pipelineFor } from "./push.js";
import { generateMessage } from "./commit-message.js";
import { acquireOperation, operationId } from "./git-operation.js";
import { READ } from "./git.js";
import { HERDR_DIR } from "./config.js";

const RUNNERS = new Set(); // the live runner copies (one in the layout; the newest takes new jobs)
const JOBS = new Map(); // operationId -> the newest job of that repo, while it runs
const TICK_MS = 40;
const TELL_MS = 1500;
const NOTE_SCRIPT = `${HERDR_DIR}/bin/review-chat.py`;
const NOTE_MS = 60000;
// One macOS notification: the Herdr Notify bundle (as bin/session.py mac_notify), else osascript with the text as
// arguments (no quoting of an error message into a script).
const NOTIFY_SH = 'tool="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/data/herdr-notify/Herdr Notify Orchestrator.app/Contents/MacOS/terminal-notifier"; '
  + 'if [ -x "$tool" ]; then exec "$tool" -title "$1" -message "$2" -group herdr-push -execute "open -b dev.herdr.app"; fi; '
  + 'exec osascript -e "on run argv" -e "display notification (item 2 of argv) with title (item 1 of argv)" -e "end run" "$1" "$2"';

// A new job for ctx (the Push's ctx, or the reconcile ctx); state is what the dialog draws (busy, label, error, reconcile).
export function makeJob(ctx, reconcile = false) {
  const job = { id: operationId(ctx), ctx: { ...ctx }, reconcile: Boolean(reconcile), rev: 0, pushed: false, pinned: false,
    home: null, after: null, result: null, status: null, watchers: new Set(),
    state: { busy: true, label: "Checking", error: null, reconcile: null } };
  JOBS.set(job.id, job);
  return job;
}

// The running job of ctx's repo, or null.
export function pushJob(ctx) {
  const job = ctx?.root ? JOBS.get(operationId(ctx)) : null;
  return job?.state.busy ? job : null;
}

// A shown dialog follows the job (seen: () => boolean, true while the user can see its tab); no notification then.
export function watchJob(job, seen) { job?.watchers.add(seen); }
export function unwatchJob(job, seen) { job?.watchers.delete(seen); }
const seen = (job) => [...job.watchers].some((f) => { try { return Boolean(f()); } catch { return false; } });

// The runner takes the job (true); false: no runner, the caller runs it itself (runJob, pinned to its copy).
export function queueJob(job) {
  const runner = [...RUNNERS].pop();
  if (!runner) { job.pinned = true; return false; }
  runner.queue.push(job);
  return true;
}

// A pinned job whose copy closes (a reload, a layout change: Herdr cancels its calls) ends as failed, so no dialog
// waits on it for ever.
export function failJob(job, error) {
  if (!job?.state.busy) return;
  job.state.error = error;
  end(job);
}

async function headNow({ ctx, made }) {
  const opts = { cwd: ctx.root, on: ctx.on };
  const [head, branch] = await Promise.all([exec("git", [...READ, "rev-parse", "--verify", "-q", "HEAD"], opts),
    exec("git", [...READ, "symbolic-ref", "--quiet", "--short", "HEAD"], opts)]).catch(() => [null, null]);
  return { ...ctx, ...(ctx.branch && made.length ? { branch: made.at(-1).branch } : {}),
    head: head?.code === 0 ? head.stdout.trim() : ctx.head, current: branch?.code === 0 ? branch.stdout.trim() : ctx.current };
}

function tell(job) {
  const first = (s) => String(s ?? "").split("\n").find((l) => l.trim())?.trim().slice(0, 200) ?? "";
  const branch = job.result?.branch ?? job.ctx.branch ?? job.ctx.current ?? "";
  const [title, body] = job.pushed ? ["Pushed", `${branch} · ${job.status?.message ?? "pushed to origin"}`]
    : ["Push failed", `${branch}: ${first(job.state.error) || "unknown error"}`];
  exec("sh", ["-c", NOTIFY_SH, "sh", title, body], { timeout: 30000 }).catch(() => {});
}

// REVIEW COMMIT NOTE: a job that made a commit tells its Review space's Orchestrator, pushed or not (bin/review-chat.py
// commit-note: one `Herdr note (not the user):` line; none when the space has no Orchestrator). The job's hold ends with it.
function noteCommits(job) {
  const space = job.ctx.space, commits = job.made ?? [];
  if (!space || !commits.length) return;
  const recut = job.result?.recut ? { from: job.result.recut.from, target: job.result.recut.target } : null;
  const note = { root: job.ctx.root, commits, pushed: job.pushed, run: job.status?.url ?? null, recut };
  return exec("python3", [NOTE_SCRIPT, "commit-note", "--space", space, "--json", JSON.stringify(note)], { timeout: NOTE_MS }).catch(() => {});
}

// Run the job in cx's copy (push.js runPush, then its Actions run). onEnd(cx, job): the owner's own end (a pinned job);
// with none, a job no shown dialog follows ends in a notification (after TELL_MS, so a dialog re-opened by a refit,
// which follows the job again, gets none). A job already ended (its runner or copy closed) is left as it is.
export function runJob(job, cx, onEnd = null) {
  const { state } = job;
  job.running = true;
  job.made = [];
  cx.spawn(async (cx) => {
    let hold = null, note = null;
    try {
      hold = acquireOperation({ root: `push-job:${job.ctx.root}:${Date.now()}`, on: job.ctx.on }, cx.timer);
      const result = await runPush(job.ctx, { exec, generate: generateMessage, timer: cx.timer, reconcile: job.reconcile, made: job.made,
        progress: (label) => { if (state.busy) { state.label = label; job.rev++; cx.notify(); } } });
      if (!state.busy) return;
      job.status = await pipelineFor(result, exec).catch(() => null);
      notify({ title: "Pushed", body: job.status?.message ?? `${result.branch} → origin`, level: "success" });
      job.result = result;
      job.pushed = true;
    } catch (e) {
      if (!state.busy) return;
      state.error = String(e?.message ?? e);
      state.reconcile = e?.reconcile ? e.context ?? job.ctx : null;
      // A commit made before the push failed moved HEAD, a recut also the branch: the retry starts from it.
      job.after = await headNow(job);
    } finally {
      if (state.busy) {
        end(job);
        try { note = noteCommits(job); } catch { /* the note never holds up the end */ }
        if (onEnd) onEnd(cx, job);
        else if (!seen(job)) {
          if (cx.timer?.after) cx.timer.after(TELL_MS, () => { if (!seen(job)) tell(job); });
          else tell(job);
        }
      }
      cx.notify();
      await note;
      hold?.release();
    }
  });
}

function end(job) {
  job.state.busy = false;
  job.running = false;
  job.rev++;
  if (JOBS.get(job.id) === job) JOBS.delete(job.id);
}

// The runner copy (main.js role "push-runner"): 1 px, draws nothing, runs the queued jobs.
export class PushRunner {
  init(cx) {
    this.queue = [];
    this.jobs = new Set();
    RUNNERS.add(this);
    cx.timer.every(TICK_MS, (cx) => {
      while (this.queue.length && !this.closed) {
        const job = this.queue.shift();
        this.jobs.add(job);
        runJob(job, cx);
      }
      for (const job of this.jobs) if (!job.running) this.jobs.delete(job);
    });
  }

  render() { return div().id("git-graph-push-runner").size_full(); }

  // A runner that goes (a layout change) cancels its calls: its jobs end as failed, so no dialog waits on them for ever.
  close() {
    this.closed = true;
    RUNNERS.delete(this);
    for (const job of [...this.queue, ...this.jobs]) {
      if (!job.state.busy) continue;
      failJob(job, "The push runner stopped; check the branch, then push again");
      if (!seen(job)) tell(job);
    }
    this.queue = [];
    this.jobs.clear();
  }
}
