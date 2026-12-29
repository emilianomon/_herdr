import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { exec, theme, props, shared, setShared, openOverlay, closeOverlay, nextCommand, settings } from "herdr";
import { HERDR_DIR } from "./config.js";
import { JobForm } from "./form.js";
import { button, primaryButton } from "./controls.js";
// RESPONSIVE MODES: the panel's on-demand × and fitted dialogs (responsive.js, copied by bin/tab-namer-install.sh)
import { panelOnDemand, closePanel, fitDialog, panelShows, panelCopyInit, panelCopyClose, panelRoot, panelViewLoad, panelViewSave } from "./responsive.js";

const DATA = "herdr-jobs.data";
// NO OS BACKGROUND JOBS: the controller is the job runner. jobs.py tick (due runs, run reconcile)
// at most once per TICK_MS while Herdr is open; poll (reconcile only) in between. No LaunchAgent.
// A tick can start a run (hc run, tab placement): it gets TICK_TIMEOUT, not exec's 30 s default.
export const TICK_MS = 55000, TICK_TIMEOUT = 180000;
const date = (at, zone) => at ? new Date(at * 1000).toLocaleString("en-US", { timeZone: zone }) : "—";
const shortDate = (at, zone) => {
  try { return new Date(at * 1000).toLocaleString("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }); }
  catch { return date(at, "UTC"); }
};
const STATUS = { "awaiting-status": "Starting", starting: "Starting", working: "Running", blocked: "Blocked", completed: "Completed",
  failed: "Failed", "timed-out": "Timed out", stopped: "Stopped", skipped: "Skipped", "needs-review": "Needs review" };

export async function api(action, values = {}, timeout) {
  const args = [`${HERDR_DIR}/bin/jobs.py`, action];
  if (values.id) args.push("--id", values.id);
  if (values.data) args.push("--data", JSON.stringify(values.data));
  const result = await exec("/usr/bin/python3", args, timeout ? { timeout } : undefined);
  let data;
  try { data = JSON.parse(result.stdout); } catch { throw new Error(result.stderr || result.stdout || "Job runner unavailable"); }
  if (result.code !== 0 || data.error) throw new Error(data.error || result.stderr);
  return data;
}

export default class Jobs extends View {
  init(_props, cx) {
    this.mode = props()?.mode;
    if (this.mode !== "controller") panelCopyInit(); // PANEL OVERLAY
    this.error = "";
    this.busy = false;
    this.form = null;
    this.preview = null;
    this.confirm = null;
    this.filter = InputState.new({ placeholder: "Search jobs…" });
    this.filter.on("change", (_e, cx) => cx.notify());
    if (this.mode === "controller") {
      this.starting = true;
      this.refresh(cx);
      cx.timer.every(5000, cx => {
        const visible = panelShows("jobs"); // PANEL OVERLAY: the layout panel or the overlay
        const now = Date.now();
        if (visible || now - (this.lastPoll ?? 0) >= 30000 || now - (this.lastTick ?? 0) >= TICK_MS) this.refresh(cx);
      });
    } else if (!this.mode) {
      cx.spawn(async cx => {
        for (;;) {
          const command = await nextCommand();
          const data = shared(DATA);
          if (data && command === "new") this.edit(data, null, cx);
        }
      });
      // PANEL OVERLAY: each open is a new copy; the last overlay copy's search and open form come back.
      const view = panelViewLoad();
      if (typeof view?.filter === "string" && view.filter) this.filter.set_value(view.filter);
      if (view?.form) this.resumeForm(view.form, cx);
    }
  }

  // PANEL OVERLAY: the form the last overlay copy left open, with its unsaved values and typed text (search fields
  // excepted) and its delete confirmation. A job deleted since drops it; the jobs list not read yet is waited for.
  resumeForm(f, cx, tries = 0) {
    const data = shared(DATA);
    if (!data) {
      if (tries < 20) cx.spawn(async cx => { await cx.sleep(250); if (!this.form) this.resumeForm(f, cx, tries + 1); });
      return;
    }
    const job = f.id ? data.jobs.find(j => j.id === f.id) : null;
    if (f.id && !job) return;
    // The registry revision the form was opened with: a job changed since makes Save refuse ("Jobs changed").
    this.edit(Number.isInteger(f.revision) ? { ...data, revision: f.revision } : data, job, cx);
    const form = this.form;
    if (f.values && typeof f.values === "object") Object.assign(form.values, f.values);
    if (f.spec && typeof f.spec === "object") form.spec = { ...form.spec, ...f.spec, weekdays: [...(Array.isArray(f.spec.weekdays) ? f.spec.weekdays : form.spec.weekdays)] };
    form.custom = Boolean(f.custom);
    for (const [key, text] of Object.entries(f.inputs ?? {})) if (form.inputs[key] && !key.endsWith("Search")) form.inputs[key].set_value(String(text ?? ""));
    if (f.confirm === "delete" && job) { this.confirm = "delete"; this.confirmFor = job.id; }
    this.previewKey = null;
    this.schedulePreview(cx);
  }

  viewState() {
    const form = this.form;
    return {
      filter: this.filter?.value() ?? "",
      form: form ? {
        id: form.original?.id ?? null, revision: form.data?.revision ?? null, values: form.values, spec: form.spec, custom: Boolean(form.custom),
        inputs: Object.fromEntries(Object.entries(form.inputs).filter(([key]) => !key.endsWith("Search")).map(([key, state]) => [key, state.value()])),
        confirm: this.confirm === "delete" && form.original && this.confirmFor === form.original.id ? "delete" : null,
      } : null,
    };
  }

  refresh(cx) {
    if (this.busy) return;
    const startup = Boolean(this.starting);
    this.busy = true;
    cx.spawn(async cx => {
      try {
        const at = Date.now(), due = startup || at - (this.lastTick ?? 0) >= TICK_MS;
        const { app_started: appStarted, ...data } = await api(startup ? "bootstrap" : due ? "tick" : "poll", {}, due ? TICK_TIMEOUT : undefined);
        this.starting = false;
        if (startup && appStarted !== false) setShared("herdr-jobs.prompt", false);
        if (due) this.lastTick = at; // the tick's start: jobs.py measures continuity between starts
        const current = shared(DATA);
        if (data.revision < current?.revision && this.retryRevision !== current.revision) {
          this.retryRevision = current.revision;
          return;
        }
        this.retryRevision = null;
        if (JSON.stringify(current) !== JSON.stringify(data)) setShared(DATA, data);
        if (shared("herdr-jobs.error")) setShared("herdr-jobs.error", "");
        const pending = data.jobs.filter(r => r.runtime.pending);
        if (pending.length && !shared("herdr-jobs.prompt")) {
          setShared("herdr-jobs.prompt", true);
          openOverlay({ mod: "herdr-jobs", props: { mode: "missed" }, kind: "dialog", ...fitDialog(620, 460) });
        }
        if (!pending.length && shared("herdr-jobs.prompt")) setShared("herdr-jobs.prompt", false);
        this.lastPoll = Date.now();
      } catch (error) {
        if (!String(error).includes("temporarily unavailable") && shared("herdr-jobs.error") !== String(error)) setShared("herdr-jobs.error", String(error));
      } finally { this.busy = false; cx.notify(); }
    });
  }

  perform(action, cx, id, data) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    cx.spawn(async cx => {
      try {
        const result = await api(action, { id, data });
        if (action === "delete") {
          if (result.revision > (shared(DATA)?.revision ?? -1)) setShared(DATA, result);
        } else {
          setShared(DATA, await api("list"));
        }
        if (action === "save" || (action === "delete" && this.form?.original?.id === id)) this.form = null;
        this.confirm = null;
      } catch (error) { this.error = String(error); }
      finally { this.busy = false; cx.notify(); }
    });
  }

  // A click on a job card, or New job: the settings form (there is no detail view).
  edit(data, job, cx) {
    this.confirm = null;
    this.form = new JobForm(data, job, cx => this.schedulePreview(cx));
    this.error = "";
    this.previewKey = null;
    if (this.zones) this.form.setZones(this.zones);
    else cx.spawn(async cx => {
      try {
        this.zones = await api("zones");
        if (this.form) this.form.setZones(this.zones);
      } catch (error) { this.error = String(error); }
      cx.notify();
    });
    this.schedulePreview(cx);
    cx.notify();
  }

  schedulePreview(cx) {
    const key = JSON.stringify(this.form?.timing() ?? null);
    if (key === this.previewKey) return;
    this.previewKey = key;
    const ticket = this.previewTicket = (this.previewTicket ?? 0) + 1;
    this.previewError = "";
    // MANUAL JOBS: nothing to preview, so no jobs.py call and no wait before Save.
    if (this.form?.spec.kind === "manual") { this.preview = []; return; }
    this.preview = null;
    cx.timer.after(350, cx => {
      if (ticket !== this.previewTicket || !this.form) return;
      const timing = this.form.timing();
      cx.spawn(async cx => {
        let result = [], failure = "";
        try { result = await api("preview", { data: timing }); } catch (error) { failure = String(error).replace(/^Error: /, ""); }
        if (ticket !== this.previewTicket) return;
        if (failure) this.previewKey = null;
        this.preview = result;
        this.previewError = failure;
        cx.notify();
      });
    });
  }

  // The form footer: next runs; for a saved job Run now and Remove job; then Cancel and Save.
  formFooter(data, t) {
    const zone = this.form.spec.zone;
    // MANUAL JOBS: no schedule, so no next runs; Save needs no preview run.
    const manual = this.form.spec.kind === "manual";
    const text = this.preview === null ? "Checking schedule…"
      : this.previewError || (manual ? "Manual: runs only with Run now"
        : this.preview.length ? "Next: " + this.preview.map(at => shortDate(at, zone)).join("  ·  ") : "No future runs");
    const job = this.form.original && data.jobs.find(r => r.id === this.form.original.id);
    const confirming = Boolean(job) && this.confirm === "delete" && this.confirmFor === job.id;
    const buttons = h_flex().w_full().gap(8).items_center();
    if (job?.runtime.pending) buttons.child(this.action("accept", "Run", job, t, Boolean(job.runtime.active))).child(this.action("skip", "Skip", job, t));
    else if (job) buttons.child(this.action("run", "Run now", job, t, Boolean(job.runtime.active)));
    if (job && !confirming) buttons.child(this.removeButton(job, t));
    buttons.child(div().flex_1())
      .child(button("form-cancel", "Cancel", (_e, cx) => { this.form = null; this.confirm = null; cx.notify(); }, t))
      .child(primaryButton("save", this.form.original ? "Save changes" : "Create job", (_e, cx) => this.perform("save", cx, null, this.form.payload()), t,
        this.busy || this.preview === null || Boolean(this.previewError) || (!manual && !this.preview.length)));
    const footer = v_flex().w_full().flex_none().gap(8).px(14).py(10).border_t(1).border_color(t.border)
      .child(div().w_full().min_w(0).text_size(11).text_color(this.previewError ? t.ansi1 : t.muted).child(text))
      .child(buttons);
    if (confirming) footer.child(h_flex().w_full().gap(6).items_center()
      .child(div().flex_1().min_w(0).text_size(12).text_color(t.ansi1).child(`Remove “${job.name}” and its run history?`))
      .child(button(`remove-cancel-${job.id}`, "Cancel", (_e, cx) => { this.confirm = null; cx.notify(); }, t, this.busy))
      .child(this.removeButton(job, t, true)));
    return footer;
  }

  action(name, label, job, t, disabled = false) {
    return button(`job-${name}-${job.id}`, label, (_e, cx) => {
      cx.stop_propagation();
      this.perform(name, cx, job.id);
    }, t, disabled || this.busy).on_mouse_down("left", (_e, cx) => cx.stop_propagation());
  }

  removeButton(job, t, confirming = false) {
    const disabled = this.busy || Boolean(job.runtime.active);
    return button(confirming ? `remove-confirm-${job.id}` : `remove-${job.id}`, "Remove job", (_e, cx) => {
      if (confirming) this.perform("delete", cx, job.id);
      else {
        this.confirm = "delete";
        this.confirmFor = job.id;
        cx.notify();
      }
    }, t, disabled).when(!disabled, el => el.text_color(t.ansi1).border_color(t.ansi1));
  }

  stateText(job) {
    const active = job.runtime.history?.find(r => r.id === job.runtime.active);
    if (active) return STATUS[active.status] ?? active.status;
    if (job.runtime.pending) return "Missed window: " + date(job.runtime.pending, job.timing.zone);
    const last = job.runtime.history?.slice(-1)[0];
    return last ? `Last run: ${STATUS[last.status] ?? last.status}` : "Never run";
  }

  // A job card: a click opens its form; Run now, and Run / Skip while a missed window waits.
  listRow(data, job, t) {
    const active = Boolean(job.runtime.active), manual = job.timing.kind === "manual";
    const actions = h_flex().gap(6).flex_wrap();
    if (job.runtime.pending) actions.child(this.action("accept", "Run", job, t, active)).child(this.action("skip", "Skip", job, t));
    else actions.child(this.action("run", "Run now", job, t, active));
    return v_flex().id(`job-${job.id}`).w_full().min_w(0).p(10).gap(5).rounded(7).bg(t.raised)
      .cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => this.edit(data, job, cx))
      .child(div().text_size(13).child(job.name))
      .child(div().text_size(11).text_color(job.configuration_error ? t.ansi1 : t.muted)
        .child(`${manual ? "Manual" : job.enabled ? "Enabled" : "Paused"} · ${job.configuration_error || this.stateText(job)}`))
      .child(div().text_size(11).text_color(t.muted).child(manual ? "Next: manual, Run now" : "Next: " + date(job.next[0], job.timing.zone)))
      .child(actions);
  }

  missed(data, t) {
    const pending = data.jobs.filter(r => r.runtime.pending);
    const all = (action, cx) => {
      if (this.busy) return;
      this.busy = true;
      cx.spawn(async cx => {
        try {
          for (const job of pending) await api(action, { id: job.id });
          setShared(DATA, await api("list"));
        } catch (error) { this.error = String(error); }
        finally { this.busy = false; cx.notify(); }
      });
    };
    return v_flex().size_full().p(16).gap(12).bg(t.surface)
      .child(div().text_size(18).child("Missed jobs"))
      .child(div().text_size(12).text_color(t.muted).child("One pending window per job. Choose what to run."))
      .child(v_flex().id("missed-list").flex_1().min_h(0).overflow_y_scrollbar().gap(10).children(pending.map(r =>
        v_flex().gap(5).child(div().child(r.name)).child(div().text_size(11).text_color(t.muted).child(date(r.runtime.pending, r.timing.zone)))
          .child(h_flex().gap(6).child(this.action("accept", "Run", r, t)).child(this.action("skip", "Skip", r, t))))))
      .child(div().text_color(t.ansi1).text_size(12).child(this.error))
      .child(h_flex().gap(8).child(button("run-all", "Run all", (_e, cx) => all("accept", cx), t, this.busy || !pending.length))
        .child(button("skip-all", "Skip all", (_e, cx) => all("skip", cx), t, this.busy || !pending.length))
        .child(button("missed-close", "Close", () => closeOverlay(props().overlay), t)));
  }

  close() { // PANEL OVERLAY
    if (this.mode === "controller") return;
    if (!this.mode) panelViewSave(this.viewState());
    panelCopyClose();
  }

  render() {
    if (this.mode === "controller") return div();
    return panelRoot(this.renderView());
  }

  renderView() {
    const t = theme();
    const data = shared(DATA);
    if (!data) return div().p(12).text_color(t.muted).child(shared("herdr-jobs.error") || "Loading jobs…");
    if (this.mode === "missed") return this.missed(data, t);
    const head = h_flex().w_full().h(42).flex_none().px(14).items_center().gap(8).border_b(1).border_color(t.border)
      .child(div().flex_1().font_semibold().child(this.form ? (this.form.original ? "Edit job" : "New job") : "Jobs"));
    const shell = v_flex().size_full().min_w(0).min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      // RESPONSIVE MODES: the panel's width, for the form's dropdown popovers (controls.js popoverWidth).
      .on_size_change(size => { this.width = size.width / (Number(settings()?.zoom) || 1); });
    // RESPONSIVE MODES (panels.md, PANEL ALWAYS OPEN exception): outside wide mode the head ends with a × that hides the panel.
    const close = panelOnDemand() ? [h_flex().id("panel-close").size(26).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .hover(s => s.bg(t.hover)).tooltip("Close the panel").on_click(() => closePanel()).child(svg("mods/pane/close.svg").size(13).text_color(t.muted))] : [];
    const content = v_flex().flex_1().min_h(0).p(10).gap(10);
    if (this.error || shared("herdr-jobs.error")) content.child(div().text_size(12).text_color(t.ansi1).child(this.error || shared("herdr-jobs.error")));
    if (this.form) { this.form.panelWidth = this.width; if (data.models) this.form.models = data.models; }
    if (this.form) return shell.child(head.children(close))
      .child(content.child(v_flex().id("job-form").flex_1().min_h(0).overflow_y_scrollbar().child(this.form.render(t))))
      .child(this.formFooter(data, t));
    head.child(button("create", "New job", (_e, cx) => this.edit(data, null, cx), t)).children(close);
    content.child(Input.new(this.filter).h(30).w_full().text_size(12));
    const shown = data.jobs.filter(r => r.name.toLowerCase().includes(this.filter.value().toLowerCase()));
    return shell.child(head).child(content.child(v_flex().id("job-list").flex_1().min_h(0).overflow_y_scrollbar().gap(8)
      .when(!shown.length, el => el.child(div().text_color(t.muted).child(data.jobs.length ? "No matching jobs." : "No jobs yet. Create your first job.")))
      .children(shown.map(job => this.listRow(data, job, t)))));
  }
}
