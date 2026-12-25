// App link: the pane header of the layout "herdr". Same as Herdr's shipped "pane" header (program icon,
// name, agent status, split / zoom / close on hover), plus a pinned link to the localhost URL of the
// app the pane's folder runs (the Orchestrator provider's `app-links`, read every 5 s; none without an Orchestrator
// folder in the Settings).
// In place of the folder it shows the git branch of the pane's folder (the folder is the tooltip). Read again
// every 2 s, so it follows a checkout made inside a running session. Outside a repo: the folder.
// Click the link: opens the URL in the macOS default browser (cx.open_url); agents keep the debug Chrome for their checks.
// Handoff pill (far right of every Claude / Codex pane in a folder `app-links` lists or in the Orchestrator folder):
// "Handoff" opens a menu of the other harnesses. Choosing one confirms, then moves that one agent to the chosen
// harness with its context (bin/transfer.py).
// Auto-approve button (left of the Handoff pill, every Claude / Codex pane): turns AUTO-APPROVE PLANS off or on
// for that one terminal (shared "herdr-plans.off" = the addresses turned off; tab-namer reads it). On by default.
// While it runs the pill shows the step, read from <Herdr state>/.session/transfer/<terminal address>.json; a toast
// says when it is done or failed.
// VS Code and Fork buttons (left of the Auto-approve button, every pane with a local folder; macOS, only for an
// installed app, found by bundle id): open the repo root of the pane's folder (the folder itself outside a repo) in that app.
// Proxy tag: a pane whose terminal carries the hc labels proxy.* (set by whoever starts the proxy) shows
// the proxy's hc name, a pill "<ENV> <service> :<port>" (env "prod" in the error color, any other env in the working color) and,
// in place of the branch, "→ <target>" (the database / instance it connects to).
// RESPONSIVE MODES (tabs-panes.md, compact pane header): in phone mode, or while this header is narrower than 420 px
// (a wide window can still split narrow panes), the name gets at most 120 px, the URL pill truncates its host:port (an
// icon only below 300 px), split / zoom / close fold into one ⋯ menu and the Handoff pill shows an icon only.
// The order of the elements does not change.
// Source: herdr-mods/app-link (copied into the Herdr mods folder by bin/tab-namer-install.sh,
// which also writes config.js with the repo path).
import { terminalIcon, isOrchestratorTerminal, displayProgram, isAgentPane, HARNESSES, HARNESS_ORDER, harnessOf } from "./terminal-icon.js";
import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spinner, SpinPool, beginSpinners } from "./spinner.js"; // _herdr: stepped spinner views (spinner.js)
import { panes, props, run, theme, home, exec, notify, openOverlay, closeOverlay, nextCommand, readTextFile, knownAgents, terminals, agents, shared, setShared, settings, window } from "herdr";
import { HERDR_DIR, HERDR_STATE } from "./config.js";
import { ORC_HOMES, PROVIDER, refreshSettings, providerJson } from "./settings.js"; // the Settings Orchestrator folder
import { branchOf } from "./git-head.js"; // _herdr: branch from the HEAD file, no git process
import { closePane } from "./tab-pins.js"; // _herdr: a space's last pane closes it without core's ask
// RESPONSIVE MODES: the phone mode and fitted overlays (responsive.js, copied by bin/tab-namer-install.sh)
import { isPhone, fit, fitDialog } from "./responsive.js";

// RESPONSIVE MODES: header widths (logical px) below which it is compact, and below which the URL pill is an icon.
const COMPACT_HEADER = 420;
const ICON_URL = 300;
const widthClass = (w) => (w == null ? 0 : w < ICON_URL ? 2 : w < COMPACT_HEADER ? 1 : 0);

// Folders with work of the Orchestrator: [{ path, url }] from the provider's `app-links` (url: the app the folder
// runs, or null). Read at most every 5 s for every pane header of this mod; none without a provider.
const LINKS_EVERY_MS = 5000;
let CLONES = [];
let TASK_PATHS = []; // every listed folder (with or without an app): the transfer pill shows only there
let linksText = null;
let linksVersion = 0; // goes up when CLONES changes; every pane header redraws on a new version
let linksAt = 0;
let linksRead = null;

const clean = (path) => String(path || "").replace(/\/+$/, "");

// Reads the provider's folders (shared by every pane header of this mod); not while the window is hidden. A failed
// read keeps the last list.
function readLinks() {
  if (linksRead) return linksRead;
  if (Date.now() - linksAt < LINKS_EVERY_MS - 500 || window()?.visible === false) return Promise.resolve();
  linksAt = Date.now();
  linksRead = (async () => {
    refreshSettings();
    const v = PROVIDER ? await providerJson(["app-links"], null, 15000) : [];
    if (v === null) return;
    const list = (Array.isArray(v) ? v : []).filter((c) => c && typeof c.path === "string" && c.path);
    const text = JSON.stringify(list);
    if (text === linksText) return;
    linksText = text;
    linksVersion++;
    CLONES = list.filter((c) => typeof c.url === "string" && c.url).map((c) => ({ path: clean(c.path), url: c.url }));
    TASK_PATHS = list.map((c) => clean(c.path)).filter(Boolean);
  })().finally(() => { linksRead = null; });
  return linksRead;
}

// The app URL of the listed folder a folder is in (host and port only), or null.
export function urlFor(cwd) {
  if (!cwd) return null;
  const d = cwd.replace(/\/+$/, "");
  const c = CLONES.find((x) => d === x.path || d.startsWith(x.path + "/"));
  return c ? c.url : null;
}

function inTaskClone(cwd) {
  const d = (cwd || "").replace(/\/+$/, "");
  return Boolean(d) && TASK_PATHS.some((x) => d === x || d.startsWith(x + "/"));
}

// --- Auto-approve plans, per terminal ---------------------------------------------------------------------------
// AUTO-APPROVE PLANS (herdr-dev skill, references/system.md): the Spaces heading switch turns it off for every terminal;
// this button turns it off for one. Same keys as notices.js AUTO_PLANS / AUTO_PLANS_OFF (tab-namer).
const AUTO_PLANS = "herdr-plans.auto";
const AUTO_PLANS_OFF = "herdr-plans.off";
const plansOffList = () => { const v = shared(AUTO_PLANS_OFF); return Array.isArray(v) ? v.filter((a) => typeof a === "string" && a) : []; };

// Flips one terminal's opt-out: its address leaves the list (on) or joins it (off).
function togglePlanOff(address) {
  const list = plansOffList();
  setShared(AUTO_PLANS_OFF, list.includes(address) ? list.filter((a) => a !== address) : [...list, address]);
}

// --- Open in VS Code / Fork -----------------------------------------------------------------------------------
// Calls like openInVSCode (folder only) of herdr-mods/open-vscode.js and openInFork of herdr-mods/git-graph/open-fork.js,
// written here so app-link needs no copy of those files (bin/tab-namer-install.sh). macOS only, and only for an app
// that is installed: each app is opened and found by its bundle id, never by a path or name of one machine.
const OPEN_IN = {
  vscode: { name: "VS Code", icon: "mods/git-graph/vscode.svg", bundle: "com.microsoft.VSCode" },
  fork: { name: "Fork", icon: "mods/git-graph/icons/fork.svg", bundle: "com.DanPristupov.Fork" },
};

// The apps of OPEN_IN found on this machine (Spotlight, by bundle id, as vscodeCli of open-vscode.js), read once per
// mod load; empty on any other platform, or when mdfind fails or finds nothing. Null (nothing read, asked again later)
// while the window does not know its platform yet.
const installed = new Set();
let installedRead = null;
function readInstalled() {
  if (installedRead) return installedRead;
  const platform = window()?.platform;
  if (!platform) return null;
  installedRead = platform !== "macos" ? Promise.resolve() : Promise.all(Object.entries(OPEN_IN).map(([app, { bundle }]) =>
    exec("mdfind", [`kMDItemCFBundleIdentifier == '${bundle}'`])
      .then((r) => { if (r.code === 0 && String(r.stdout ?? "").trim()) installed.add(app); })
      .catch(() => {})));
  return installedRead;
}

// The repo root of the folder (one git process, on click only), else the folder; then `open` in that app.
async function openFolderIn(app, cwd) {
  const { name, bundle } = OPEN_IN[app];
  try {
    const top = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"]).catch(() => null);
    const root = (top?.code === 0 && String(top.stdout ?? "").trim()) || cwd;
    const r = await exec("open", ["-b", bundle, root]);
    if (r.code !== 0) notify({ title: `Open in ${name} failed`, body: r.stderr || r.stdout, level: "error" });
  } catch (e) {
    notify({ title: `Open in ${name} failed`, body: String(e?.message ?? e), level: "error" });
  }
}

// --- Transfer (Claude, Codex) ----------------------------------------------------------------------------------
const TRANSFER_DIR = `${HERDR_STATE}/.session/transfer`;
const label = (key) => HARNESSES[key]?.label ?? null;
const TARGET_RETRY_STEPS = ["start", "plan", "continue"];
const CONFIRM_TTL = 60000;
const RUNNING_MAX_MS = 45 * 60000;
const STARTUP_WAIT_MS = 120000;
const pending = new Map(); // confirm nonce -> { address, to, at }
const acknowledged = new Map();
const transfers = {}; // terminal address -> last status file contents
const probed = new Set();
let lastPoll = 0;
let transferVersion = 0;

// Orchestrators run in the Orchestrator folder (ORC_HOMES; bin/transfer.py, the same test).
function inOrchestratorDir(cwd) {
  const d = clean(cwd);
  return Boolean(d) && (ORC_HOMES ?? []).includes(d);
}

// Herdr's known agents (icon, tint, color), loaded once: the handoff menu rows use them.
let KNOWN = null;
function loadKnown() {
  if (KNOWN) return;
  KNOWN = [];
  knownAgents().then((k) => { KNOWN = k ?? []; }).catch(() => {});
}
function agentIcon(key, size, color) {
  const k = (KNOWN ?? []).find((x) => x.key === key && x.icon);
  if (!k?.icon) return null;
  return k.tint ? svg(k.icon).size(size).flex_none().text_color(k.color ?? color) : image(k.icon).w(size).h(size).flex_none();
}

function canRetryFromShell(p, failure) {
  return Boolean(failure && !harnessOf(p) && p.program?.shell !== false && (failure.failed_step === "start" || (failure.handoff && ["stop", "plan", "continue"].includes(failure.failed_step)))
    && (failure.prompt || failure.fresh) && label(failure.to));
}

function canRetry(p, failure) {
  if (!failure || !label(failure.to)) return false;
  const current = harnessOf(p);
  if (!current) return canRetryFromShell(p, failure);
  return Boolean(failure.attempt_log || failure.handoff ||
    (failure.to === current && TARGET_RETRY_STEPS.includes(failure.failed_step) && failure.prompt));
}

function openHandoffMenu(p, from) {
  const targets = HARNESS_ORDER.filter((key) => key !== from);
  openOverlay({ mod: "app-link", kind: "popup", at: "pointer", ...fit(180, 8 + targets.length * 28),
    props: { handoff: { address: p.terminal, targets } } });
}

// RESPONSIVE MODES: the compact header's ⋯ menu: the hover buttons (split right, split down, zoom, close) as rows.
const PANE_ACTIONS = ["split-right", "split-down", "zoom", "close"];
function openPaneMenu(p) {
  openOverlay({ mod: "app-link", kind: "popup", at: "pointer", ...fit(180, 8 + PANE_ACTIONS.length * 28), props: { paneMenu: { pane: p.pane } } });
}

function askTransfer(p, to, orc) {
  if (transferState(p.terminal) === "running") return;
  for (const [key, value] of pending) if (Date.now() - value.at > CONFIRM_TTL || value.address === p.terminal) pending.delete(key);
  const nonce = Array.from({ length: 16 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  const failure = transferState(p.terminal) === "failed" ? transfers[p.terminal] : null;
  const shell = canRetryFromShell(p, failure) && to === failure.to;
  const same = Boolean(failure) && to === harnessOf(p);
  const retry = failure?.to === to && canRetry(p, failure);
  const resend = retry && (failure.delivery === "unknown" || (!failure.delivery && failure.failed_step === "continue"));
  const acknowledge = same && !retry;
  pending.set(nonce, { address: p.terminal, to, at: Date.now(), acknowledge, retry, resend,
    failure: failure ? `${failure.started}:${failure.updated}` : null });
  const reason = failure ? `Previous attempt failed${failure.failed_step ? ` during ${failure.failed_step}` : ""}: ${failure.message || "Reason unavailable; inspect the handoff log."}\n\nInspect the terminal before retrying. ${failure.attempt_log ? `Attempt log: ${failure.attempt_log}\n\n` : ""}` : "";
  const launchError = failure?.launchError ? `Retry launcher: ${failure.launchError}\n\n` : "";
  const name = label(to);
  const detail = shell
    ? `${reason}This terminal is back at its shell. Confirm to start ${name} in it in plan mode${failure.fresh ? " (fresh start, no prompt)." : ` and send the saved continuation prompt (${failure.prompt}).`}`
    : retry
    ? `${reason}Retry the saved handoff to ${name} in this terminal.${failure.prompt ? ` Saved prompt: ${failure.prompt}.` : ""}`
    : acknowledge
      ? `${reason}${name} is already running. Confirm to restore the normal Handoff action. This does not send a prompt or switch harnesses. Saved failure and recovery files are retained.`
      : reason + `Save the full session history and stop this terminal, including any active turn. Start a ${name} ${orc ? "Orchestrator" : "agent"} in this same tab in plan mode to plan the remaining work.`;
  openOverlay({
    mod: "confirm", kind: "dialog", ...fitDialog(failure ? 560 : 420, failure ? 320 : 190),
    props: {
      title: resend ? `Resend continuation to ${name}?` : retry ? `Retry handoff to ${name}?` : acknowledge ? "Acknowledge failed handoff?" : `${failure ? "Retry handoff" : "Handoff"} to ${name}?`,
      detail: launchError + (resend ? `${detail} Delivery is uncertain. Confirm only if the prompt needs to be sent again.` : detail),
      command: { name: `app-link.transfer-${nonce}` },
    },
  });
}

// Runs from the confirm dialog only: its nonce, within a minute.
function onCommand(c) {
  const m = /^transfer-([0-9a-f]{16})$/.exec(String(c));
  const t = m && pending.get(m[1]);
  if (m) pending.delete(m[1]);
  if (!t || Date.now() - t.at > CONFIRM_TTL || transferState(t.address) === "running") return;
  if (t.acknowledge) {
    const current = transfers[t.address];
    if (current?.step === "failed" && `${current.started}:${current.updated}` === t.failure) {
      acknowledged.set(t.address, t.failure);
      transferVersion++;
    }
    return;
  }
  if (t.failure && t.failure !== `${transfers[t.address]?.started}:${transfers[t.address]?.updated}`) return;
  acknowledged.delete(t.address);
  const attempt = { step: "start", to: t.to, message: "starting", updated: Date.now() / 1000, requested: Date.now() / 1000 };
  if (t.failure) attempt.previousFailure = transfers[t.address];
  transfers[t.address] = attempt;
  transferVersion++;
  const guard = t.retry && Number.isFinite(attempt.previousFailure?.updated) ? ["--if-updated", String(attempt.previousFailure.updated)] : [];
  const args = t.retry ? (t.resend ? ["--retry", "--resend"] : ["--retry"]) : ["--to", t.to];
  return exec("sh", ["-c", 'script="$1"; shift; nohup python3 "$script" "$@" >/dev/null 2>&1 &', "sh",
    `${HERDR_DIR}/bin/transfer.py`, ...guard, "--terminal", t.address, ...args])
    .then((result) => {
      if (result.code !== 0) failTransfer(t.address, result.stderr || result.stdout || "Could not start handoff", attempt);
    })
    .catch((e) => failTransfer(t.address, String(e), attempt));
}

function failTransfer(address, message, expected) {
  if (transfers[address] !== expected) return;
  const saved = expected.previousFailure;
  transfers[address] = saved
    ? { ...saved, launchError: message }
    : { ...expected, step: "failed", failed_step: "launch", error_code: "launch_failed", message, updated: Date.now() / 1000 };
  transferVersion++;
  notify({ title: "Handoff failed", body: message, level: "error" });
}

// Reads the status files of the transfers this module knows of (any pane copy calls it; at most every 2 s).
// A step moving to done / failed shows one toast, even when the source pane is already gone.
async function pollTransfers(addresses) {
  if (Date.now() - lastPoll < 1800) return;
  lastPoll = Date.now();
  const all = new Set([...addresses, ...Object.keys(transfers)]);
  for (const p of panes()) {
    if (!p.terminal || !(inTaskClone(p.cwd) || inOrchestratorDir(p.cwd))) continue;
    if (harnessOf(p)) all.add(p.terminal);
    else if (!probed.has(p.terminal)) { probed.add(p.terminal); all.add(p.terminal); }
  }
  if (acknowledged.size) {
    const records = terminals();
    if (Array.isArray(records)) {
      const live = new Set(records.map(t => t.address));
      for (const address of acknowledged.keys()) if (!live.has(address)) acknowledged.delete(address);
    }
  }
  for (const a of all) {
    const text = await readTextFile(`${TRANSFER_DIR}/${a}.json`).catch(() => null);
    const prev = transfers[a];
    let s;
    try { s = JSON.parse(text || "null"); } catch { s = null; }
    const newerFailure = prev?.previousFailure && s?.step === "failed" && s.updated > prev.previousFailure.updated;
    if (!s || typeof s !== "object" || (prev?.requested && !(s.started >= prev.requested) && !newerFailure)) {
      if (prev?.step === "start" && Date.now() - prev.requested * 1000 >= STARTUP_WAIT_MS) {
        failTransfer(a, "Handoff did not report startup progress; inspect its log and retry", prev);
      }
      continue;
    }
    if (prev && prev.updated === s.updated && prev.step === s.step) continue;
    transfers[a] = { ...s, requested: prev?.requested };
    transferVersion++;
    const wasRunning = prev && !["done", "failed"].includes(prev.step);
    if (wasRunning && s.step === "done") notify({ title: "Handoff done", body: s.message, level: "info" });
    if (wasRunning && s.step === "failed") notify({ title: "Handoff failed", body: s.message, level: "error" });
  }
}

// The transfer state a pane shows: "running" / "failed" / null.
function transferState(address) {
  const s = transfers[address];
  if (!s) return null;
  const age = Date.now() - (s.updated || 0) * 1000;
  if (s.step === "failed") return acknowledged.get(address) === `${s.started}:${s.updated}` ? null : "failed";
  if (s.step === "done") return null;
  return age < RUNNING_MAX_MS ? "running" : null;
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

const BRANCH_EVERY_MS = 2000;

// What the header shows for a folder: "⎇ <branch>" ("⎇ detached <sha>" on a detached HEAD). Null outside a git repo.
// The branch comes from the git HEAD file (git-head.js): no git process.
async function headerBranch(cwd) {
  const b = await branchOf(cwd);
  return b ? `⎇ ${b}` : null;
}

// The proxy.* labels of a pane's terminal (set by whoever starts the proxy), with its hc name; null for others.
// One shared map for every pane header, built from terminals() at most every 3 s.
const PROXY_EVERY_MS = 3000;
let proxyMap = new Map();
let proxyAt = 0;
function proxyOf(terminal) {
  if (!terminal) return null;
  const now = Date.now();
  if (now - proxyAt > PROXY_EVERY_MS) {
    proxyAt = now;
    try {
      const m = new Map();
      for (const x of terminals() ?? []) {
        const l = x?.labels;
        if (l && l["proxy.env"]) {
          m.set(x.address, { name: x.name || null, env: l["proxy.env"], service: l["proxy.service"] || "",
            port: l["proxy.port"] || "", target: l["proxy.target"] || "" });
        }
      }
      proxyMap = m;
    } catch { /* not available while the mod reloads: keep the last map */ }
  }
  return proxyMap.get(terminal) ?? null;
}

export default class AppLink extends View {
  init(_props, cx) {
    if (props()?.handoff || props()?.paneMenu) return; // the Handoff / ⋯ menu popups: rows only, no header state, timers or polls
    this.spin = new SpinPool(cx, 1); // _herdr: stepped spinner (one per header)
    this.hovered = false;
    this.branch = null; // branch of this.branchCwd
    this.branchCwd = null;
    this.reading = false;
    this.readApps(cx);
    cx.timer.every(BRANCH_EVERY_MS, (cx) => {
      const p = this.me(); // read once for all of them: each read converts every pane of the app
      this.readApps(cx);
      this.readBranch(cx, p);
      this.readTransfer(cx, p);
      this.readAutoPlan(cx, p);
    });
    cx.spawn(async (cx) => {
      for (;;) {
        onCommand(await nextCommand());
        cx.notify();
      }
    });
    this.readBranch(cx, this.me());
    this.linksSeen = -1;
    const reg = (cx) => readLinks().then(() => {
      if (this.linksSeen === linksVersion) return;
      this.linksSeen = linksVersion;
      try { cx.notify(); } catch { /* build reloaded */ }
    });
    cx.timer.every(LINKS_EVERY_MS, reg);
    reg(cx);
  }

  // Starts the installed-app read once the platform is known (readInstalled); redraws once when it found an app.
  readApps(cx) {
    if (this.appsRead) return;
    const read = readInstalled();
    if (!read) return;
    this.appsRead = true;
    read.then(() => { if (installed.size) try { cx.notify(); } catch { /* build reloaded */ } });
  }

  // Reads the branch of the current folder of pane p; redraws only when it changed.
  readBranch(cx, p) {
    const cwd = p?.cwd;
    if (this.reading || !cwd) return;
    this.reading = true;
    headerBranch(cwd)
      .catch(() => null)
      .then((branch) => {
        this.reading = false;
        if (branch === this.branch && cwd === this.branchCwd) return;
        this.branch = branch;
        this.branchCwd = cwd;
        try { cx.notify(); } catch { /* build reloaded */ }
      });
  }

  // Redraws when this pane's auto-approve state changed outside its own button (the Spaces switch, a prune).
  readAutoPlan(cx, p) {
    const key = p?.terminal ? `${shared(AUTO_PLANS) !== false}|${plansOffList().includes(p.terminal)}` : "";
    if (key === this.autoPlanKey) return;
    const first = this.autoPlanKey === undefined;
    this.autoPlanKey = key;
    if (!first) try { cx.notify(); } catch { /* build reloaded */ }
  }

  // Status files of this pane's agent (and of every transfer this module started).
  readTransfer(cx, p) {
    const mine = p?.terminal && harnessOf(p) && (inTaskClone(p.cwd) || inOrchestratorDir(p.cwd)) ? [p.terminal] : [];
    // Redraw once Herdr's agent icons have loaded (the first draw may have none).
    const iconsReady = Boolean(KNOWN?.length) && !this.iconsDrawn;
    if (iconsReady) this.iconsDrawn = true;
    pollTransfers(mine).then(() => {
      if (this.transferVersion === transferVersion && !iconsReady) return;
      this.transferVersion = transferVersion;
      try { cx.notify(); } catch {}
    });
  }

  // compact (RESPONSIVE MODES): an icon only, the words in the tooltip.
  transferPill(t, p, compact = false) {
    const from = harnessOf(p);
    const orc = inOrchestratorDir(p.cwd);
    if (!p.terminal || !(orc || inTaskClone(p.cwd))) return null;
    const ts = transferState(p.terminal);
    const s = transfers[p.terminal];
    if (!from && !(ts === "running" || (ts === "failed" && canRetryFromShell(p, s)))) return null;
    loadKnown();
    const base = div()
      .id(`ph-transfer-${p.pane}`)
      .flex_none()
      .px(compact ? 0 : 6)
      .h(20)
      .when(compact, (el) => el.w(20).justify_center())
      .flex()
      .items_center()
      .gap(5)
      .rounded(5)
      .font_medium();
    const target = transfers[p.terminal]?.to;
    const ic = (color) => (label(target) ? agentIcon(target, 13, color) : null);
    const handoffIcon = () => svg("mods/app-link/handoff.svg").size(13).flex_none();
    const body = (el, color, text) => {
      const i = ic(color);
      if (compact) return el.child(i ?? handoffIcon());
      return (i ? el.child(i) : el).child(text);
    };
    if (ts === "running") {
      return body(base.bg(t.working + "26").text_color(t.working).tooltip(compact ? `Handingoff: ${s.message || ""}` : s.message || ""), t.working, "Handingoff");
    }
    if (ts === "failed") {
      return body(base.bg(t.blocked + "26").text_color(t.blocked).cursor_pointer()
        .tooltip(`${compact ? "Handoff failed: " : ""}${s.message || "Handoff failed"} Click to retry.`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (!from || canRetry(p, s)) askTransfer(p, s.to, orc);
          else if (s.to === from) askTransfer(p, from, orc);
          else openHandoffMenu(p, from);
        }), t.blocked, "Handoff failed");
    }
    const tip = s?.step === "failed" ? s.message || "Previous handoff failed; recovery files retained." : s?.warnings?.length ? s.warnings.join(" ") : null;
    return base
      .bg(t.accent + "1f")
      .text_color(t.accent)
      .cursor_pointer()
      .hover((st) => st.bg(t.accent + "33"))
      .tooltip(compact ? (tip ? `Handoff: ${tip}` : "Handoff") : tip ?? `Hand off to ${HARNESS_ORDER.filter((key) => key !== from).map(label).join(" or ")}. The chosen harness plans the remaining work in this same tab.`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        openHandoffMenu(p, from);
      })
      .child(compact ? handoffIcon() : "Handoff");
  }

  // The per-terminal auto-approve button (agent panes only): accent while this terminal's plans are approved
  // automatically, dim while it is turned off here or the Spaces heading switch is off.
  autoPlanButton(t, p) {
    if (!p.terminal || !harnessOf(p)) return null;
    const global = shared(AUTO_PLANS) !== false;
    const mine = !plansOffList().includes(p.terminal);
    const on = global && mine;
    return div()
      .id(`ph-auto-plan-${p.pane}`)
      .flex_none()
      .size(20)
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .when(on, (el) => el.bg(t.accent + "1f"))
      .text_color(on ? t.accent : t.dim)
      .cursor_pointer()
      .hover((st) => st.bg((on ? t.accent : t.dim) + "33"))
      .tooltip(global
        ? `Auto-approve plans for this terminal: ${mine ? "on" : "off"}`
        : `Auto-approve plans is off for every terminal (Spaces heading switch). This terminal: ${mine ? "on" : "off"}`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        togglePlanOff(p.terminal);
        cx.notify();
      })
      .child(svg("mods/herdr-spaces/auto-plan.svg").size(14));
  }

  // The VS Code / Fork button of a pane with a local folder (none for a remote terminal), when that app is installed.
  openButton(t, p, app) {
    if (!installed.has(app) || !p.cwd || p.terminal?.includes("/")) return null;
    return div()
      .id(`ph-${app}-${p.pane}`)
      .flex_none()
      .size(20)
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .cursor_pointer()
      .hover((st) => st.bg(t.hover))
      .tooltip(`Open in ${OPEN_IN[app].name}`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        openFolderIn(app, p.cwd);
      })
      .child(image(OPEN_IN[app].icon).w(14).h(14));
  }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (typeof command !== "function") run(command, args);
        else try { command(); } catch (e) { console.log(`app-link: ${id} failed: ${e}`); }
      })
      .child(svg(`mods/pane/${icon}.svg`).size(14));
  }

  // size (RESPONSIVE MODES): 0 full, 1 host:port truncated, 2 an icon only (the host:port in the tooltip).
  link(t, pane, url, size = 0) {
    const host = url.replace(/^https?:\/\//, "");
    return div()
      .id(`ph-url-${pane}`)
      .flex_none()
      .px(size === 2 ? 0 : 6)
      .h(20)
      .when(size === 1, (el) => el.max_w(150).overflow_hidden())
      .when(size === 2, (el) => el.w(20).justify_center())
      .flex()
      .items_center()
      .rounded(5)
      .bg(t.accent + "1f")
      .text_color(t.accent)
      .font_medium()
      .cursor_pointer()
      .hover((s) => s.bg(t.accent + "33").underline())
      .tooltip(size ? `Open ${host} in the default browser` : "Open in the default browser")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        cx.open_url(url);
      })
      .child(size === 2 ? svg("mods/app-link/link.svg").size(13).flex_none() : size === 1 ? div().min_w(0).truncate().child(host) : host);
  }

  // RESPONSIVE MODES: the compact header's one ⋯ button in place of split / zoom / close.
  moreButton(t, p) {
    return div()
      .id(`ph-more-${p.pane}`)
      .flex_none()
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip("Pane actions")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        openPaneMenu(p);
      })
      .child(svg("mods/app-link/more.svg").size(14));
  }

  // The ⋯ menu popup: one row per pane action, closed before the action runs.
  paneMenu(t, menu) {
    const p = panes().find((x) => x.pane === menu.pane);
    const rows = [
      ["split-right", "split-right", "Split right", () => run("pane.split", { direction: "right", pane: menu.pane })],
      ["split-down", "split-down", "Split down", () => run("pane.split", { direction: "down", pane: menu.pane })],
      ["zoom", p?.zoomed ? "unzoom" : "zoom", p?.zoomed ? "Unzoom" : "Zoom", () => run("pane.zoom", { pane: menu.pane })],
      ["close", "close", "Close", () => closePane(menu.pane)],
    ];
    return div().id("pane-menu").w_full().py(4).children(rows.map(([key, glyph, text, action]) =>
      div().id(`pane-menu-${key}`).h(28).px(10).flex().items_center().gap(8)
        .cursor_pointer().text_color(t.foreground).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          closeOverlay(props()?.overlay);
          try { action(); } catch (e) { console.log(`app-link: ${key} failed: ${e}`); }
        })
        .child(svg(`mods/pane/${glyph}.svg`).size(14).flex_none().text_color(t.dim))
        .child(text)));
  }

  proxyTag(t, pane, px) {
    const prod = px.env === "prod";
    const color = prod ? (t.error ?? t.blocked) : (t.working ?? t.accent);
    return div()
      .id(`ph-proxy-${pane}`)
      .flex_none()
      .px(6)
      .h(20)
      .flex()
      .items_center()
      .gap(4)
      .rounded(5)
      .bg(color + "26")
      .text_color(color)
      .font_semibold()
      .tooltip(`${prod ? "PRODUCTION" : px.env.toUpperCase()} ${px.service} proxy on 127.0.0.1:${px.port} → ${px.target}`)
      .child(`${px.env.toUpperCase()} ${px.service}${px.port ? ` :${px.port}` : ""}`);
  }

  handoffMenu(t, menu) {
    loadKnown();
    const rows = Array.isArray(menu.targets) ? menu.targets : [];
    return div().id("handoff-menu").w_full().py(4).children(rows.map((key) => {
      const icon = agentIcon(key, 14, t.foreground);
      return div().id(`handoff-to-${key}`).h(28).px(10).flex().items_center().gap(8)
        .cursor_pointer().text_color(t.foreground).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          const p = panes().find((x) => x.terminal === menu.address);
          closeOverlay(props()?.overlay);
          if (p && label(key)) askTransfer(p, key, inOrchestratorDir(p.cwd));
        })
        .when(Boolean(icon), (el) => el.child(icon))
        .child(label(key) || key);
    }));
  }

  render() {
    const menu = props()?.handoff;
    if (menu) return this.handoffMenu(theme(), menu);
    const paneMenu = props()?.paneMenu;
    if (paneMenu) return this.paneMenu(theme(), paneMenu);
    beginSpinners(this.spin); // _herdr
    const t = theme();
    const p = this.me();
    if (!p) return div();
    const px = proxyOf(p.terminal);
    const name = (px && px.name) || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const inHerdr = isOrchestratorTerminal(p);
    const tab = !inHerdr && isAgentPane(p) && harnessOf(p) && !p.terminal?.includes("/")
      ? { name: agents().find(agent => agent.pane === p.pane)?.tab_name } : null;
    const pic = terminalIcon(displayProgram(p), 14, t.dim, inHerdr || isOrchestratorTerminal(p, tab));
    const st = p.status;
    const pane = p.pane;
    const url = urlFor(p.cwd);
    const branch = this.branchCwd === p.cwd ? this.branch : null;
    // RESPONSIVE MODES: compact in phone mode or below COMPACT_HEADER; the URL pill turns to an icon below ICON_URL.
    const size = Math.max(isPhone() ? 1 : 0, widthClass(this.width));
    const compact = size > 0;
    const transfer = this.transferPill(t, p, compact);
    const autoPlan = this.autoPlanButton(t, p);
    const vscode = this.openButton(t, p, "vscode");
    const fork = this.openButton(t, p, "fork");
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.background)
      .border_b(1)
      .border_color(t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_size_change((box, cx) => {
        const width = box.width / (Number(settings()?.zoom) || 1);
        const redraw = widthClass(width) !== widthClass(this.width);
        this.width = width;
        if (redraw) cx.notify();
      })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(pic))
      // The name gives way (min_w 0) before the fixed buttons on its right are pushed out.
      .child(div().min_w(0).truncate().max_w(compact ? 120 : 260).font_medium().text_color(t.foreground).child(name))
      .when(Boolean(px), (el) => el.child(this.proxyTag(t, pane, px)))
      .when(Boolean(url), (el) => el.child(this.link(t, pane, url, size)))
      .child(div().id(`ph-where-${pane}`).flex_1().truncate().text_color(t.dim)
        .when(Boolean(px?.target), (el) => el.tooltip([folder(p.cwd), branch].filter(Boolean).join("  ")))
        .when(!px?.target && Boolean(branch), (el) => el.tooltip(folder(p.cwd)))
        .child(px?.target ? `→ ${px.target}` : (branch || folder(p.cwd))))
      .when(st === "working", el => el.child(spinner("app-link", 12, t.working)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered && compact, el => el.child(this.moreButton(t, p)))
      .when(this.hovered && !compact, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", () => closePane(pane))))
      .when(Boolean(vscode), (el) => el.child(vscode))
      .when(Boolean(fork), (el) => el.child(fork))
      .when(Boolean(autoPlan), (el) => el.child(autoPlan))
      .when(Boolean(transfer), (el) => el.child(transfer));
  }
}
