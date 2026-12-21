import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Textarea, TextareaState } from "gpui-base";
import { HARNESSES, HARNESS_ORDER } from "./terminal-icon.js";
import { section, row, field, segmented, toggleSwitch, chips, stepper, dropdown } from "./controls.js";

const CUSTOM = "__custom__";
const FREQUENCIES = [["once", "Once"], ["interval", "Interval"], ["daily", "Daily"], ["weekly", "Weekly"], ["monthly", "Monthly"], ["cron", "Cron"], ["manual", "Manual"]];
const WEEKDAYS = [[1, "M"], [2, "T"], [3, "W"], [4, "T"], [5, "F"], [6, "S"], [7, "S"]];
const PRESETS = [[15, "15m"], [30, "30m"], [60, "1h"], [1440, "1d"]];

export class JobForm {
  constructor(data, job, changed) {
    this.data = data;
    // The live model catalog: the panel passes each refreshed one (render), so an open form never keeps a stale list.
    this.models = data.models;
    this.original = job;
    this.changed = changed;
    this.zoneOptions = [];
    this.openMenu = null;
    const { folder: _folder, fresh: _fresh, ...definition } = job ?? {};
    this.values = { name: "", prompt: "", harness: "claude", model: "", effort: "",
      permission: "normal", enabled: true, timeout: 0, ...definition };
    this.spec = { kind: "daily", zone: data.zone, time: "09:00", weekdays: [1, 2, 3, 4, 5], day: 1, minutes: 60, cron: "0 9 * * *", at: "", ...job?.timing };
    const [date, clock] = (this.spec.at || "").split("T");
    const initial = { name: this.values.name, prompt: this.values.prompt, model: this.values.model,
      effort: this.values.effort,
      timeout: this.values.timeout, time: this.spec.time, day: this.spec.day, minutes: this.spec.minutes, cron: this.spec.cron,
      date: date ?? "", clock: clock ?? "09:00", zoneSearch: "", modelSearch: "" };
    const placeholders = { date: "YYYY-MM-DD", clock: "HH:MM", time: "HH:MM", cron: "0 9 * * 1-5", zoneSearch: "Search time zones…",
      modelSearch: "Search models…", model: "Provider model ID", effort: "Harness default", name: "Daily report" };
    this.inputs = {};
    for (const [key, value] of Object.entries(initial)) {
      const state = key === "prompt" ? TextareaState.new({ placeholder: "What should this job do?" }) : InputState.new({ placeholder: placeholders[key] ?? "" });
      state.set_value(String(value ?? ""));
      if (key === "prompt") { state.set_soft_wrap(true); state.set_auto_grow(4, 12); }
      state.on("change", (_event, cx) => this.touch(cx));
      this.inputs[key] = state;
    }
    this.custom = Boolean(this.values.model) && !this.known(this.values.harness, this.values.model);
  }

  setZones(zones) {
    this.zoneOptions = zones.map(zone => [zone, zone.replaceAll("_", " "), ""]);
  }

  known(harness, model) {
    return (this.models[harness] ?? []).find(item => item.id === model);
  }

  touch(cx) {
    this.changed(cx);
    cx.notify();
  }

  profile() {
    const harness = this.values.harness;
    const model = this.inputs.model.value().trim();
    const effort = this.known(harness, model) ? this.values.effort : this.inputs.effort.value().trim();
    return { harness, model, effort };
  }

  timing() {
    const spec = { kind: this.spec.kind, zone: this.spec.zone };
    if (spec.kind === "interval") {
      spec.minutes = Number(this.inputs.minutes.value());
      if (this.original?.timing.kind === "interval" && this.original.timing.minutes === spec.minutes) spec.anchor = this.original.timing.anchor;
    } else if (spec.kind === "once") spec.at = `${this.inputs.date.value().trim()}T${this.inputs.clock.value().trim()}`;
    else if (spec.kind === "cron") spec.cron = this.inputs.cron.value().trim();
    else if (spec.kind !== "manual") {
      spec.time = this.inputs.time.value().trim();
      if (spec.kind === "weekly") spec.weekdays = [...this.spec.weekdays].sort((a, b) => a - b);
      if (spec.kind === "monthly") spec.day = Number(this.inputs.day.value());
    }
    return spec;
  }

  payload() {
    const { harness, model, effort } = this.profile();
    // MANUAL JOBS: a manual job has no schedule to pause; it is always saved enabled.
    const timing = this.timing();
    return { ...this.values, harness, model, effort, enabled: timing.kind === "manual" || this.values.enabled,
      name: this.inputs.name.value(), prompt: this.inputs.prompt.value(),
      timeout: Number(this.inputs.timeout.value()), timing, revision: this.data.revision };
  }

  modelControls(t) {
    const harness = this.values.harness;
    const { model: modelInput, effort: effortInput } = this.inputs;
    const catalog = this.models[harness] ?? [];
    const model = modelInput.value().trim();
    const known = this.known(harness, model);
    const options = [...catalog.map(item => [item.id, item.name, item.id]), [CUSTOM, "Custom model ID…", ""]];
    const rows = [
      row("Harness", segmented("primary-harness", HARNESS_ORDER.map(key => [key, HARNESSES[key].label]), harness, (value, cx) => {
        this.values.harness = value;
        modelInput.set_value(""); effortInput.set_value(""); this.values.effort = ""; this.custom = false; this.touch(cx);
      }, t), t),
      row("Model", dropdown("primary-model", options, this.custom ? CUSTOM : model, (value, cx) => {
        this.custom = value === CUSTOM;
        modelInput.set_value(value === CUSTOM ? "" : value); effortInput.set_value(""); this.values.effort = ""; this.touch(cx);
      }, t, this, this.inputs.modelSearch), t)];
    if (this.custom) rows.push(row("Model ID", field(modelInput, t), t, "Any model ID this provider accepts; a specific version, not an alias"));
    rows.push(known
      ? row("Reasoning effort", segmented("primary-effort", known.efforts.map(value => [value, value || "Default"]),
        this.values.effort, (value, cx) => { this.values.effort = value; this.touch(cx); }, t), t)
      : row("Reasoning effort", field(effortInput, t), t, "Optional; empty uses the harness default"));
    return rows;
  }

  schedule(t) {
    const kind = this.spec.kind;
    const frequency = segmented("frequency", FREQUENCIES, kind, (value, cx) => { this.spec.kind = value; this.touch(cx); }, t);
    // MANUAL JOBS: no schedule, no time zone row (the zone is kept only to show run times).
    if (kind === "manual") return [row("Frequency", frequency, t, "No schedule; runs only with Run now")];
    const rows = [row("Frequency", frequency, t)];
    if (kind === "interval") rows.push(row("Every", h_flex().gap(10).items_center().flex_wrap()
      .child(stepper("minutes", this.inputs.minutes, 1, 525600, t, "minutes", cx => this.touch(cx)))
      .child(segmented("presets", PRESETS, Number(this.inputs.minutes.value()), (value, cx) => { this.inputs.minutes.set_value(String(value)); this.touch(cx); }, t)), t));
    if (kind === "once") rows.push(row("Date and time", h_flex().gap(8)
      .child(div().w(150).child(field(this.inputs.date, t))).child(div().w(90).child(field(this.inputs.clock, t))), t));
    if (kind === "weekly") rows.push(row("Days", chips("weekdays", WEEKDAYS, this.spec.weekdays, (day, cx) => {
      this.spec.weekdays = this.spec.weekdays.includes(day) ? this.spec.weekdays.filter(value => value !== day) : [...this.spec.weekdays, day];
      this.touch(cx);
    }, t), t));
    if (kind === "monthly") rows.push(row("Day of month", stepper("day", this.inputs.day, 1, 31, t, "", cx => this.touch(cx)), t, "Months without that day are skipped"));
    if (["daily", "weekly", "monthly"].includes(kind)) rows.push(row("Time", div().w(90).child(field(this.inputs.time, t)), t));
    if (kind === "cron") rows.push(row("Cron expression", field(this.inputs.cron, t), t, "minute hour day-of-month month day-of-week"));
    rows.push(row("Time zone", dropdown("zone", this.zoneOptions.some(([zone]) => zone === this.spec.zone) ? this.zoneOptions
      : [[this.spec.zone, this.spec.zone.replaceAll("_", " "), ""], ...this.zoneOptions],
      this.spec.zone, (value, cx) => { this.spec.zone = value; this.touch(cx); }, t, this, this.inputs.zoneSearch), t));
    return rows;
  }

  render(t) {
    const general = section("form-general", "General", [
      row("Name", field(this.inputs.name, t), t),
      row("Prompt", field(this.inputs.prompt, t, Textarea.new(this.inputs.prompt)), t,
        "Each run starts a new Orchestrator in the Settings Orchestrator folder with this as its first prompt")], t);
    const agent = section("form-agent", "Agent", this.modelControls(t), t);
    const schedule = section("form-schedule", "Schedule", this.schedule(t), t);
    const behavior = section("form-behavior", "Behavior", [
      row("Permissions", segmented("permission", [["normal", "Normal"], ["review", "Plan / review"]], this.values.permission, (value, cx) => { this.values.permission = value; this.touch(cx); }, t), t),
      row("Timeout", stepper("timeout", this.inputs.timeout, 0, 10080, t, "minutes · 0 = off", cx => this.touch(cx)), t),
      ...this.spec.kind === "manual" ? [] : [h_flex().w_full().items_center().child(div().flex_1().text_size(11).text_color(t.muted).child("Enabled"))
        .child(toggleSwitch("enabled", this.values.enabled, (value, cx) => { this.values.enabled = value; this.touch(cx); }, t))]], t);
    return v_flex().w_full().gap(10).child(general).child(agent).child(schedule).child(behavior);
  }
}
