// Modified from herdr-t3-code's t3-limits (Apache-2.0); see NOTICE and UPSTREAM.
// Usage limits for coding-agent subscriptions, as T3 Code reads and shows them: one row per provider that has at
// least one limit window, its tightest window as a thin bar, the percent used and when that window resets. Hover a
// row for every window with its exact reset time; click it to read again. In the sidebar (props.node: this block's
// layout id) it's one heading line with a chip per provider that opens its card. Saved Claude accounts keep the
// Claude chip visible when its windows are unavailable. Without props it's a top bar of usage rows.
//
// What each provider reads, after T3's own probes:
//   Claude Code  `claude -p` asked `get_usage` over stream-json, as T3's SDK probe: the CLI uses its own login.
//   Codex        `codex app-server` asked `account/rateLimits/read`; else the newest rollout's `rate_limits`.
// Local change (not upstream): only the harnesses _herdr runs (Claude, Codex, in that order); T3's Cursor, OpenCode,
// Antigravity and Grok readers are removed.
// Credentials stay in the reader that sends them: never stored, shown, logged or shared.
// Local change (not upstream): T3's saved accounts (+ Add account, Use for new agents) are removed. Every provider instead
// has switchable subscription accounts (_herdr bin/claude-account.py for Claude, CC Switch's design; bin/agent-account.py
// for Codex): the chip and the card's windows are the live account's (the CLI's own home). SUBSCRIPTIONS TAB: the
// Settings dialog's tab Subscriptions is a copy of this mod (role "subscriptions", settings-frame.js) with an Accounts
// section per provider: every stored account with its limits (a parked one read in its own CLAUDE_CONFIG_DIR /
// CODEX_HOME, by the Usage block; the tab shows usage.json), makes one live ("Use") and manages them from each row's
// ⋯, a menu drawn over the tab (rename and add in a dialog, account-dialog.js; sign in again, reorder, remove after a
// confirm dialog, the live one too: the next account takes over, else the CLI signs out; save a live login that is
// not stored) and the footer (+ Add account; Claude also imports from CC Switch). Below them, the ACCOUNT FEATURES
// switches (bin/features.py, each off until turned on). After an action the tab asks the Usage block to read again
// (shared SUBS_KEY). The Usage card links to the tab. Logins stay in the keychain or the CLIs' own files, never here.
// Local change (not upstream): the heading's cost badge opens what the rolling 24-hour, 7-day and 30-day use would cost
// at API list prices, in all and per harness, with the top models, from the session files on this machine (_herdr
// bin/agent-costs.py; nothing is sent anywhere). The provider cards hold only usage and accounts.
// Local change (not upstream): each sidebar chip part and account row part shows when its window resets, the largest
// unit only (2d, 4h, 12m), in place of its window tag (5h, 7d); the tag stays only when the reset time is unknown.
// Local change (not upstream): subscription rotation (_herdr bin/account-rotate.py): every save writes usage.json for it,
// and each Accounts section shows its last decision.
// Local change (not upstream): AUTO RESUME (bin/account-rotate.py): each Accounts section shows what it did last
// (sessions a usage limit stopped continue once an account is free). RESET CREDITS (while its switch is on): Codex's
// free rate limit resets (rateLimitResetCredits of every read) show under the live account and on each parked row's ⋯
// menu; one is used only after a confirm dialog (bin/agent-account.py codex reset). Claude's (the usage endpoint's
// cedar_ember part, read by bin/claude-account.py resets after a good read, at most every CLAUDE_RESETS_GAP) show the
// same way; after the confirm dialog a tab opens Claude Code's own /limit-reset for that account, where the reset is
// chosen and used. Every subscription's reset check runs at least once an hour, backoff included (RESET_CHECK).

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Popover, Popup } from "gpui-base";
import { exec, readTextFile, writeTextFile, home, theme, props, run, focused, shared, setShared, nextCommand, checking } from "herdr";
import { HERDR_DIR } from "./config.js";
import { HEAD } from "./fold-section.js";
import { AcctDialog, openAccountDialog, REQUEST_KEY } from "./account-dialog.js";
// _herdr: RESPONSIVE MODES: cards and menus fitted to the window.
import { fitWidth } from "./responsive.js";
// _herdr: SETTINGS DIALOG: the Subscriptions tab's frame; the card's link opens it.
import { settingsFrame, openSettings } from "./settings-frame.js";

// _herdr's harness order (models.json p1, p2: Claude, Codex) with T3's colors (usageProviders.ts). Codex's is
// T3's contrast foreground: the theme's here. Icons are Herdr's shipped full-color pictures.
const PROVIDERS = [
  { key: "claude", label: "Claude Code", color: "#d97757", icon: "icons/claude.svg" },
  { key: "codex", label: "Codex", color: null, icon: "icons/codex.svg" },
];
const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
// Read every minute; a failing provider waits twice as long each time, up to an hour.
const POLL = MINUTE, MAX_WAIT = HOUR;
// Local change: RESET CREDITS: each subscription is read (its reset check) at least once an hour, backoff or not.
const RESET_CHECK = HOUR;
// Local change: RESET CREDITS: Claude's resets are asked at most this often per subscription (each read in the 10 min
// after a /limit-reset tab opened: CLAUDE_RESETS_FAST).
const CLAUDE_RESETS_GAP = 15 * MINUTE, CLAUDE_RESETS_FAST = 10 * MINUTE;
// A click reads again unless the last read is this fresh.
const CLICK_GAP = 30000;
const ROW = 20;
const WARN = 75, NEAR = 90;
// Local change: API-equivalent cost of the last COST_DAYS days, read every COST_POLL (bin/agent-costs.py).
const COSTS_SCRIPT = `${HERDR_DIR}/bin/agent-costs.py`;
const COST_DAYS = 30, COST_POLL = MINUTE, COST_MODELS = 5;
// Local change: each provider's stored accounts (bin/claude-account.py, bin/agent-account.py). A parked account is read
// in its own folder, only one under that provider's store; its login tab runs the CLI's own login there.
const ACCOUNT_SCRIPTS = {
  claude: [`${HERDR_DIR}/bin/claude-account.py`],
  codex: [`${HERDR_DIR}/bin/agent-account.py`, "codex"],
};
const ACCOUNT_DIR = /\/t3-limits\/accounts\/(claude|codex)\/[0-9a-f]{12}$/;
const accountDir = (provider, dir) => typeof dir === "string" && ACCOUNT_DIR.exec(dir)?.[1] === provider;
const LOGIN_ARGV = {
  claude: (dir) => ["env", "-u", "CLAUDE_SECURESTORAGE_CONFIG_DIR", `CLAUDE_CONFIG_DIR=${dir}`, "claude", "auth", "login"],
  codex: (dir) => ["env", `CODEX_HOME=${dir}`, "codex", "login"],
};
// Local change: RESET CREDITS: Claude Code's own /limit-reset, in the account's folder (dir null: the live login).
const CLAUDE_RESET_ARGV = (dir) => dir
  ? ["env", "-u", "CLAUDE_SECURESTORAGE_CONFIG_DIR", `CLAUDE_CONFIG_DIR=${dir}`, "claude", "/limit-reset"]
  : ["env", "-u", "CLAUDE_CONFIG_DIR", "-u", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "claude", "/limit-reset"];
// While a login tab is open its folder is checked every LOGIN_GAP, for LOGIN_WAIT at most (then each round checks it).
// A switch can wait on Claude Code's locks and the keychain: the script gets ACCOUNTS_TIMEOUT.
const LOGIN_GAP = 4000, LOGIN_WAIT = 10 * MINUTE, ACCOUNTS_TIMEOUT = 120000;
// Local change: subscription rotation (_herdr bin/account-rotate.py, AGENTS.md SUBSCRIPTION ROTATION). Each save writes
// every reading to usage.json (the live key with the account that was live when it was read); the Subscriptions tab
// shows the rotation's switch and its last decision, from the script's status.
const ROTATE_SCRIPT = `${HERDR_DIR}/bin/account-rotate.py`;
const SNAPSHOT_PATH = () => `${home()}/.config/herdr-app/data/t3-limits/usage.json`;
// Local change: NO OS BACKGROUND JOBS: this mod is the rotation's runner, one tick about every
// minute while Herdr is open (no LaunchAgent); the card warns when the last round is older than ROTATE_STALE. Two copies
// run it (the Usage block in the sidebar and a 1 px `rotation-runner` block in `work`, for an app start with the
// sidebar hidden); each starts `tick --spaced` every ROTATE_TICK, and the script skips it when a round started less than
// 55 s ago (rotation/started), so the copies share one round a minute.
const ROTATE_TICK = MINUTE, ROTATE_STALE = 5 * MINUTE;
const ROTATE_ERR = () => `${home()}/.config/herdr-app/data/t3-limits/rotation/runner.err`;
// Local change: SUBSCRIPTIONS TAB: the ACCOUNT FEATURES switches (bin/features.py json; set with account-rotate.py
// feature). The tab reads usage.json every SUBS_POLL while open; after an account action it sets SUBS_KEY (see bump)
// and the Usage block, which checks it every 2 s and marks it in SUBS_TAKEN, reads again. LOGIN_KEY: the outcome of
// the register of a login that both copies wait for (shareLogin).
const FEATURES_SCRIPT = `${HERDR_DIR}/bin/features.py`;
// ACCOUNTS IN SYNC: the card's Accounts and the Subscriptions tab show and change the same accounts. An account action
// of either copy holds both (ACCT_BUSY_KEY: { <provider>: { what, at, copy } }) and, once done, tells the other copy
// to list that provider's accounts again (ACCT_CHANGED_KEY: { seq, at, provider }); each checks both every 2 s.
const ACCT_BUSY_KEY = "t3-limits.accounts-busy", ACCT_CHANGED_KEY = "t3-limits.accounts-changed";
const SUBS_KEY = "t3-limits.accounts-seq", SUBS_TAKEN = "t3-limits.accounts-taken", LOGIN_KEY = "t3-limits.login-result", SUBS_POLL = 5000, ROTATION_POLL = 60000;
// The switches of each provider: [feature, label, what it does]. Off until the user turns one on (ACCOUNT FEATURES).
const FEATURE_ROWS = {
  claude: [
    ["enabled", "Auto rotate", "Use the account whose weekly window ends first; move on at 99% of its 5h or weekly window"],
    ["resume", "Auto resume", "Continue sessions a usage limit stopped as soon as an account is free"],
    ["resetCredits", "Reset credits", "Read each account's free limit resets; one is used only after your confirm"],
    ["ccSwitch", "Import from CC Switch", "Offer CC Switch's Claude accounts for import"],
    ["approveMoves", "Answer account-move dialogs", "Approve session moves between stored accounts of one organization"],
  ],
  codex: [
    ["enabled", "Auto rotate", "Use the account whose weekly window ends first; move on at 99% of its 5h or weekly window"],
    ["resume", "Auto resume", "Continue sessions a usage limit stopped as soon as an account is free"],
    ["resetCredits", "Reset credits", "Show each account's free rate limit resets; one is used only after your confirm"],
  ],
};
const TERMS_NOTE = "Several subscriptions of one provider, and switching between them by script, may be against that "
  + "provider's terms: read them before you turn these on.";
// Local change: a dialog choice older than REQUEST_TTL is dropped; a row's ⋯ menu has rows MENU_ROW high; a press on ⋯
// within MENU_GAP of the menu closing (the same press closed it) doesn't open it again.
const REQUEST_TTL = 30000, MENU_ROW = 30, MENU_GAP = 400;
// Local change: account rows give their usage parts and their Use / Active a fixed width each; a By harness cell of
// the cost card is COST_CELL wide.
const ACCT_USAGE = 56, ACCT_STATUS = 52, COST_CELL = 56;
// Local change: the heading badge gives up its width to the chips first: flex shrinks in proportion to factor x width.
const BADGE_SHRINK = 1000;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// One window, T3's ServerProviderUsageWindow with times in ms: used 0-100, resetsAt null when unknown.
function win(id, label, used, resetsAt, mins) {
  const pct = Number.isFinite(used) ? Math.max(0, Math.min(100, used)) : 0;
  return { id, label, used: pct, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, mins: mins ?? null };
}
const isoMs = (s) => (typeof s === "string" ? Date.parse(s) : NaN);
const secMs = (n) => (typeof n === "number" && n > 0 ? n * 1000 : NaN);
const num = (n) => typeof n === "number" && Number.isFinite(n);

// Claude's get_usage reply (percent already 0-100), as claudeUsageResponseToLimits. null: no subscription windows.
function claudeWindows(r) {
  if (!r?.rate_limits_available || !r.rate_limits) return null;
  const rl = r.rate_limits, out = [];
  for (const [id, label, mins] of [["five_hour", "5h", 300], ["seven_day", "Weekly", 10080]]) {
    const w = rl[id];
    if (num(w?.utilization)) out.push(win(id, label, w.utilization, isoMs(w.resets_at), mins));
  }
  for (const e of Array.isArray(rl.model_scoped) ? rl.model_scoped : []) {
    if (typeof e?.display_name !== "string" || !num(e.utilization)) continue;
    const id = `seven_day_${e.display_name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
    out.push(win(id, `Weekly · ${e.display_name}`, e.utilization, isoMs(e.resets_at), 10080));
  }
  const spend = claudeSpend(rl);
  if (spend !== null) out.push(win("monthly_spend", "Monthly spend", spend, NaN));
  return out;
}

// The monthly spend budget, else extra usage, as readSpendPercent: minor units only compare in one currency.
function claudeSpend(rl) {
  const ratio = (used, limit) => (num(used) && num(limit) && used >= 0 && limit > 0 ? (used / limit) * 100 : null);
  const s = rl.spend;
  if (s?.enabled === true && s.used?.currency?.trim() && s.used.currency.trim() === s.limit?.currency?.trim()
    && s.used.exponent === s.limit.exponent) {
    const p = ratio(s.used.amount_minor, s.limit.amount_minor);
    if (p !== null) return p;
  }
  const x = rl.extra_usage;
  if (x?.is_enabled !== true) return null;
  const p = ratio(x.used_credits, x.monthly_limit) ?? x.utilization;
  return num(p) && p >= 0 ? p : null;
}

// Local change: while a Claude session keeps Claude Code's own usage snapshot fresh (`cachedUsageUtilization` in its
// .claude.json), get_usage answers from it with `rate_limits: null`. claudeReply marks that answer
// CLAUDE_SNAPSHOT and readClaude reads the snapshot itself; it is never "nothing to read".
const CLAUDE_SNAPSHOT = "claude-snapshot";
const CLAUDE_SNAPSHOT_AGE = 10 * MINUTE;

// The stream-json reply: only the get_usage answer is read; the rest (account, commands) is dropped unread.
function claudeReply(stdout) {
  for (const line of stdout.split("\n")) {
    if (!line.includes('"request_id":"usage"')) continue;
    const d = JSON.parse(line).response;
    if (d?.subtype !== "success") throw new Error(String(d?.error ?? "Claude did not answer"));
    if (d.response?.rate_limits_available === true && d.response.rate_limits == null) return CLAUDE_SNAPSHOT;
    return claudeWindows(d.response);
  }
  throw new Error("Claude did not answer");
}

// Local change: Claude Code's snapshot ({ account: oauthAccount.accountUuid, cache: cachedUsageUtilization }) as
// { windows, at (when Claude Code fetched it) }; null when it is missing, older than 10 min or another account's.
// It holds the usage endpoint's answer; its model limits are only in `limits` (kind weekly_scoped).
function claudeSnapshotWindows(cfg, now) {
  const c = cfg?.cache, u = c?.utilization;
  if (!u || typeof u !== "object" || !num(c.fetchedAtMs) || now - c.fetchedAtMs > CLAUDE_SNAPSHOT_AGE || c.fetchedAtMs > now + MINUTE) return null;
  if (typeof cfg.account !== "string" || !cfg.account || c.accountUuid !== cfg.account) return null;
  const scoped = (Array.isArray(u.limits) ? u.limits : [])
    .filter((l) => l?.kind === "weekly_scoped" && typeof l.scope?.model?.display_name === "string")
    .map((l) => ({ display_name: l.scope.model.display_name, utilization: l.percent, resets_at: l.resets_at }));
  const windows = claudeWindows({ rate_limits_available: true,
    rate_limits: { ...u, model_scoped: Array.isArray(u.model_scoped) ? u.model_scoped : scoped } });
  return windows?.length ? { windows, at: c.fetchedAtMs } : null;
}

// A Codex snapshot (app-server camelCase), as codexRateLimitsToWindows: primary/secondary are positions,
// and without a window length paid plans mean 5h/weekly, Free and Go monthly.
function codexWindows(snap) {
  if (!snap || (snap.limitId && snap.limitId !== "codex")) return [];
  const monthly = snap.planType === "free" || snap.planType === "go", out = [];
  for (const [id, w, fallback] of [["primary", snap.primary, monthly ? 43200 : 300], ["secondary", snap.secondary, 10080]]) {
    if (!w || !num(w.usedPercent)) continue;
    const mins = num(w.windowDurationMins) ? w.windowDurationMins : fallback;
    const label = mins >= 43200 ? "Monthly" : mins >= 10080 ? "Weekly" : `${Math.round(mins / 60)}h`;
    out.push(win(id, label, w.usedPercent, secMs(w.resetsAt), mins));
  }
  const ind = snap.individualLimit;
  if (ind && num(ind.remainingPercent)) out.push(win("individual", "Monthly credit limit", 100 - ind.remainingPercent, secMs(ind.resetsAt)));
  return out;
}

// account/rateLimits/read's result: the main allowance by its id, else the snapshot.
function codexReply(result) {
  return codexWindows(result?.rateLimitsByLimitId?.codex ?? result?.rateLimits);
}

// Local change: RESET CREDITS: the free rate limit resets the same read reports, { available, expiresAt (ms, the
// first available credit to expire; null when unknown) }; null when the reply has none.
function codexResets(result) {
  const s = result?.rateLimitResetCredits;
  if (!s || !num(s.availableCount)) return null;
  const exp = (Array.isArray(s.credits) ? s.credits : [])
    .filter((c) => c?.status === "available" && num(c.expiresAt)).map((c) => c.expiresAt * 1000);
  return { available: Math.max(0, s.availableCount), expiresAt: exp.length ? Math.min(...exp) : null };
}

// A rollout's token_count event (snake_case, as written to ~/.codex/sessions), into the same snapshot.
function codexRollout(line) {
  const p = JSON.parse(line)?.payload, r = p?.type === "token_count" ? p.rate_limits : null;
  if (!r) return null;
  const w = (x) => x && { usedPercent: x.used_percent, windowDurationMins: x.window_minutes, resetsAt: x.resets_at };
  const ind = r.individual_limit;
  return codexWindows({ limitId: r.limit_id, planType: r.plan_type, primary: w(r.primary), secondary: w(r.secondary),
    individualLimit: ind && { remainingPercent: ind.remaining_percent, resetsAt: ind.resets_at } });
}

// A window that has reset since it was read is empty again.
const usedNow = (w, now) => (w.resetsAt !== null && w.resetsAt <= now ? 0 : w.used);

// The window closest to its limit.
function tightest(windows, now) {
  let best = null;
  for (const w of windows ?? []) if (!best || usedNow(w, now) > usedNow(best, now)) best = w;
  return best;
}

// T3's formatDuration: 2d 4h, 4h 12m, 12m.
function duration(ms) {
  const left = Math.max(0, ms), d = Math.floor(left / DAY), h = Math.floor((left % DAY) / HOUR), m = Math.floor((left % HOUR) / MINUTE);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}
function resetsIn(w, now) {
  return !w || w.resetsAt === null ? "" : w.resetsAt <= now ? "now" : duration(w.resetsAt - now);
}
// Local change: a chip part's or account row part's countdown, the largest unit only: 2d, 4h, 12m.
function chipTime(w, now) {
  const full = resetsIn(w, now);
  return full === "now" ? full : full.split(" ")[0];
}
// The exact time: Thu Nov 5, 07:59.
function exactTime(ms) {
  const d = new Date(ms), pad = (n) => String(n).padStart(2, "0");
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function ago(ms, now) {
  const m = Math.floor((now - ms) / MINUTE);
  return m < 1 ? "just now" : `${duration(now - ms)} ago`;
}
// $1,234.56; under a cent: <$0.01.
function usd(n) {
  if (!(n > 0)) return "$0.00";
  if (n < 0.01) return "<$0.01";
  const [int, dec] = n.toFixed(2).split(".");
  return `$${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${dec}`;
}

// Local change: a cost table cell: whole dollars from $100 up ($6,136), else as usd.
function usdShort(n) {
  return n >= 100 ? `$${String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}` : usd(n);
}

// Local change: an account row's two usage parts, [short, long] (either null): the 5h window, then the tightest of the
// rest. Each is labelled by its reset countdown, else by its length (5h, 7d, mo).
function accountParts(windows, now) {
  const all = windows ?? [], short = all.filter((w) => w.mins === 300), rest = all.filter((w) => w.mins !== 300);
  const part = (w, tag) => (w ? { tag: chipTime(w, now) || tag, used: usedNow(w, now) } : null);
  const long = tightest(rest, now);
  const tag = !long ? "" : long.mins === 10080 ? "7d" : long.mins >= 43200 || /^Monthly/.test(long.label) ? "mo" : "";
  return [part(tightest(short, now), "5h"), part(long, tag)];
}

// Local change: one provider of agent-costs.py's answer, checked. null when it has nothing to show.
function costOf(data, provider) {
  const c = data?.[provider];
  if (!c || !num(c.total) || c.total < 0 || !Array.isArray(c.models)) return null;
  // A model without a price is named on the "No price" line, not as $0.00.
  const models = c.models.filter((m) => typeof m?.model === "string" && num(m.cost) && m.cost > 0);
  const unpriced = Array.isArray(c.unpriced) ? c.unpriced.filter((m) => typeof m === "string") : [];
  return { total: c.total, models, unpriced };
}
// Local change: every provider's cost added up, for the heading badge. null when no provider has one.
function costSum(data) {
  const parts = PROVIDERS.map((p) => [p.label, costOf(data, p.key)?.total]).filter(([, total]) => num(total));
  return parts.length ? { total: parts.reduce((s, [, total]) => s + total, 0), parts } : null;
}
const COST_WINDOWS = [["24h", "Last 24 hours"], ["7d", "Last 7 days"], ["30d", "Last 30 days"]];
// Local change: one period of agent-costs.py's answer; an answer without windows counts as its 30 days.
function costWindow(data, key) {
  return data?.windows?.[key] ?? (key === "30d" && (!data?.days || data.days === 30) ? data : null);
}
function periodCosts(data, provider = null) {
  return COST_WINDOWS.map(([key, label]) => {
    const window = costWindow(data, key);
    return { label, cost: provider ? costOf(window, provider) : costSum(window) };
  });
}

// Local change: every provider's tokens in one period, priced or not. Input is every prompt token (uncached, cache
// writes, cache reads); total = input + output. null when the period has no valid provider entry.
function tokensOf(window) {
  const lists = PROVIDERS.map((p) => window?.[p.key]?.models).filter(Array.isArray);
  if (!lists.length) return null;
  const n = (x) => (num(x) && x > 0 ? x : 0);
  let input = 0, output = 0;
  for (const m of lists.flat()) {
    input += n(m?.input) + n(m?.cache_write) + n(m?.cache_read);
    output += n(m?.output);
  }
  return { input, output, total: input + output };
}
// Local change: a token count in a table cell: 950, 1.5K, 150K, 9.1M, 2.2B.
function tokenShort(n) {
  if (!(n > 0)) return "0";
  if (n < 1000) return String(Math.round(n));
  const units = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (let i = 0; i < units.length; i++) {
    const [size, unit] = units[i];
    if (n < size) continue;
    const v = n / size, text = v < 10 ? v.toFixed(1).replace(/\.0$/, "") : String(Math.round(v));
    // 999.6K rounds to 1000K: show it as the next unit up.
    if (text === "1000" && i > 0) return `1${units[i - 1][1]}`;
    return `${text}${unit}`;
  }
  return String(n);
}

// Local change: the developer percentile of the Tokens table, against a published industry benchmark (log-normal
// fit of its median and 90th percentile, tokens per month). Static numbers, no network.
const PEERS = { source: "Jellyfish, Q1 2026 · 12,000 developers", median: 51e6, p90: 380e6 };
const PEER_DAYS = { "24h": 1, "7d": 7, "30d": 30 };
// 1 − Φ(z), through the Numerical Recipes erfc (fractional error under 1.2e-7, so deep tails stay usable).
function normalTail(z) {
  const x = z / Math.SQRT2, a = Math.abs(x), t = 1 / (1 + 0.5 * a);
  const r = t * Math.exp(-a * a - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806
    + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return (x >= 0 ? r : 2 - r) / 2;
}
// The share of developers above this use: the period's tokens scaled to 30 days. null for invalid input.
function peerTop(total, days) {
  if (typeof total !== "number" || Number.isNaN(total) || !(days > 0)) return null;
  if (total <= 0) return 1;
  if (!Number.isFinite(total)) return 0;
  const sigma = (Math.log(PEERS.p90) - Math.log(PEERS.median)) / 1.2815516;
  return normalTail((Math.log(total * 30 / days) - Math.log(PEERS.median)) / sigma);
}
// A percentile cell: floored, never rounded up; decimals only from P99 up, capped at P99.99.
function percentileShort(top) {
  if (!num(top)) return "—";
  const p = 100 * (1 - Math.min(1, Math.max(0, top)));
  const floor = (v, d) => (Math.floor(v * 10 ** d + 1e-9) / 10 ** d).toFixed(d).replace(/\.?0+$/, "");
  if (p >= 99.99) return "P99.99";
  if (p >= 99.9) return `P${floor(p, 2)}`;
  if (p >= 99) return `P${floor(p, 1)}`;
  return `P${Math.floor(p + 1e-9)}`;
}
// The exact share for a percentile cell's tooltip: 2 significant digits.
function topShare(top) {
  const pct = 100 * top;
  if (pct >= 10) return String(Math.round(pct));
  if (pct < 1e-4) return pct > 0 ? "<0.0001" : "0";
  return String(Number(pct.toPrecision(2)));
}

// The most expensive models, the rest summed as Other.
function costLines(models) {
  const sorted = [...models].sort((a, b) => b.cost - a.cost);
  if (sorted.length <= COST_MODELS) return sorted.map((m) => [m.model, m.cost]);
  const head = sorted.slice(0, COST_MODELS - 1).map((m) => [m.model, m.cost]);
  return [...head, ["Other", sorted.slice(COST_MODELS - 1).reduce((s, m) => s + m.cost, 0)]];
}

// --- Readers. Each resolves to windows, null (present, nothing to read), or throws (keep the last good ones).

// Which providers this machine has: their CLI on PATH or their data folder.
const DETECT = [
  'for p in claude codex; do command -v "$p" >/dev/null 2>&1 && echo "$p"; done',
  '[ -d "${CODEX_HOME:-$HOME/.codex}/sessions" ] && echo codex',
  "true",
].join("\n");
async function detect() {
  const r = await exec("sh", ["-c", DETECT], { cwd: home() });
  return new Set(r.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
}

// T3's capabilities probe: no prompt reaches the model, hooks and MCP servers stay off, nothing is saved.
// `exec` makes the shell become claude, so a timeout that stops it stops claude too.
const CLAUDE = [
  "export ENABLE_CLAUDEAI_MCP_SERVERS=false CLAUDE_CODE_AUTO_CONNECT_IDE=0 CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL=1",
  "exec claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence " +
    `--settings '{"disableAllHooks":true}' --strict-mcp-config --mcp-config '{"mcpServers":{}}' <<'EOF'`,
  '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}',
  '{"type":"control_request","request_id":"usage","request":{"subtype":"get_usage","skip_behaviors":true}}',
  "EOF",
].join("\n");
// Local change: only the two keys of Claude Code's .claude.json the snapshot needs (the file is hundreds of KB). As
// Claude Code (and claude-account.py): in the default home a non-empty legacy ~/.claude/.config.json wins.
const CLAUDE_CONFIG = [
  "import json, os, sys",
  'c = sys.argv[1] or os.environ.get("CLAUDE_CONFIG_DIR")',
  'legacy = os.path.expanduser("~/.claude/.config.json")',
  'f = os.path.join(c, ".claude.json") if c else legacy if os.path.isfile(legacy) and os.path.getsize(legacy) > 0 else os.path.expanduser("~/.claude.json")',
  "d = json.load(open(f))",
  'print(json.dumps({"account": (d.get("oauthAccount") or {}).get("accountUuid"), "cache": d.get("cachedUsageUtilization")}))',
].join("\n");
// Local change: `dir` reads a parked account in its own CLAUDE_CONFIG_DIR (Claude Code keeps its login there).
// An answer from Claude Code's snapshot reads the snapshot (`s.readAt`: when it was fetched); with none usable it
// throws, so the last good windows stay.
async function readClaude(dir = null, s = null) {
  if (s) delete s.readAt;
  const pick = 'if [ -n "$1" ]; then unset CLAUDE_SECURESTORAGE_CONFIG_DIR; export CLAUDE_CONFIG_DIR="$1"; fi';
  const r = await exec("sh", ["-c", `${pick}\n${CLAUDE}`, "sh", dir ?? ""], { cwd: home() });
  const windows = claudeReply(r.stdout);
  // Local change: RESET CREDITS: get_usage answered, so the login's token is fresh: its resets are asked now.
  if (s) await readClaudeResets(dir, s);
  if (windows !== CLAUDE_SNAPSHOT) return windows;
  const c = await exec("python3", ["-c", CLAUDE_CONFIG, dir ?? ""], { cwd: home() }).catch(() => null);
  let cfg = null;
  try { cfg = JSON.parse(c?.stdout || "null"); } catch {}
  const got = claudeSnapshotWindows(cfg, Date.now());
  if (!got) throw Object.assign(new Error("Claude answered without its limits"), { noLimits: true });
  if (s) s.readAt = got.at;
  return got.windows;
}

// Local change: RESET CREDITS: Claude's free limit resets (bin/claude-account.py resets: { available, expiresAt }), kept
// per account (s.readFor: its id, `live:<key>` or `live`; resetsOf shows a count only for the account a row names).
// Another account's count is never shown; a failed ask keeps the
// last count of the same account (none: no row) and is tried again within 5 minutes.
async function readClaudeResets(dir, s) {
  const who = s.readFor ?? (dir ? dir.split("/").pop() : "live"), now = Date.now();
  const gap = s.resetsFastUntil > now ? 0 : CLAUDE_RESETS_GAP;
  if (s.resetsReadFor === who && now - (s.resetsReadAt ?? 0) < gap) return;
  if (s.resetsReadFor !== who) delete s.resets;
  s.resetsReadFor = who;
  try {
    // The account by its id (`live:<key>` / `live` for a login that is not stored): the script refuses or reads the
    // right slot when a switch landed since this round listed the accounts.
    const r = await exec("python3", [ACCOUNT_SCRIPTS.claude[0], "resets", who], { cwd: home(), timeout: 30000 });
    const out = JSON.parse(r?.stdout || "null");
    // ACCOUNT FEATURES: the switch is off, so no count is kept (turning it on asks again at once: setFeature).
    if (out?.ok && out.off) {
      delete s.resets;
      s.resetsReadAt = now;
      return;
    }
    if (!out?.ok || !num(out.available)) throw new Error(out?.error ?? "no answer");
    s.resets = { available: Math.max(0, out.available), expiresAt: num(out.expiresAt) ? out.expiresAt : null };
    s.resetsReadAt = now;
  } catch {
    s.resetsReadAt = now - CLAUDE_RESETS_GAP + 5 * MINUTE;
  }
}

// codex app-server answers only while its input is open: it reads a fifo the shell holds open until the answer
// is in (10 s at most). On any exit, or when stopped, the shell kills it and removes its files.
const CODEX = [
  "command -v codex >/dev/null 2>&1 || exit 127",
  'd=$(mktemp -d) || exit 1',
  'mkfifo "$d/in" || exit 1',
  'codex app-server <"$d/in" >"$d/out" 2>/dev/null &',
  "pid=$!",
  'stop() { kill "$pid" 2>/dev/null; rm -rf "$d"; }',
  "trap stop EXIT",
  "trap 'exit 1' TERM INT HUP",
  'exec 3>"$d/in"',
  "printf '%s\\n' " + [
    '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"t3-limits","title":"t3-limits","version":"1.0.0"}}}',
    '{"method":"initialized"}',
    '{"id":2,"method":"account/rateLimits/read"}',
  ].map((s) => `'${s}'`).join(" ") + " >&3",
  `i=0; while [ $i -lt 100 ] && ! grep -q '"id":2' "$d/out"; do sleep 0.1; i=$((i+1)); done`,
  `grep '"id":2' "$d/out"`,
].join("\n");
// The newest rollout (their paths sort by start time) and its last rate_limits line.
const ROLLOUT = [
  `f=$(find "\${CODEX_HOME:-$HOME/.codex}/sessions" -name 'rollout-*.jsonl' -type f 2>/dev/null | sort | tail -1)`,
  `[ -n "$f" ] && grep '"rate_limits"' "$f" | tail -1`,
].join("\n");
// The newest rollout stands in when the app-server doesn't answer. Local change: `dir` reads a parked account in its own
// CODEX_HOME (no rollout stand-in: those are the live home's); `s` (its state) keeps the read's reset credits.
async function readCodex(dir = null, s = null) {
  const pick = 'if [ -n "$1" ]; then export CODEX_HOME="$1"; fi';
  const live = await exec("sh", ["-c", `${pick}\n${CODEX}`, "sh", dir ?? ""], { cwd: home() }).catch(() => null);
  const line = live?.stdout.split("\n").find((l) => l.includes('"id":2'));
  const reply = line ? JSON.parse(line) : null;
  if (reply?.result) {
    if (s) s.resets = codexResets(reply.result);
    return codexReply(reply.result);
  }
  if (dir) throw new Error(reply?.error?.message ?? "Codex did not report usage");
  if (s) delete s.resets; // the rollout stand-in has no reset count: an old one is not shown
  const old = await exec("sh", ["-c", ROLLOUT], { cwd: home() });
  const windows = old.stdout.trim() ? codexRollout(old.stdout.trim()) : null;
  if (!windows) throw new Error(reply?.error?.message ?? "Codex did not report usage");
  return windows;
}

const READERS = { claude: readClaude, codex: readCodex };

export default class Limits extends View {
  init(_props, cx) {
    // Local change: an account dialog is a copy of this mod over the window: no state, polls or reads.
    this.part = props()?.role === "acct-dialog" ? new AcctDialog() : null;
    if (this.part) { this.part.init(cx); return; }
    // Local change: the 1 px work-side copy only runs the rotation (NO OS BACKGROUND JOBS).
    if (props()?.role === "rotation-runner") {
      this.runnerOnly = true;
      cx.timer.every(ROTATE_TICK, () => this.rotateTick());
      this.rotateTick();
      return;
    }
    // Local change: SUBSCRIPTIONS TAB: the Settings dialog's copy (no reads of its own: usage.json).
    this.subs = props()?.role === "subscriptions";
    // provider key -> { windows (null or []: nothing), checkedAt, error, failures, nextAt }.
    // Only windows and times are cached.
    this.state = {};
    this.reading = new Set();
    let cache = {};
    try { cache = JSON.parse(localStorage.getItem("cache") ?? "{}") ?? {}; } catch {}
    for (const [key, c] of Object.entries(cache)) {
      if (READERS[key.split("@")[0]]) this.state[key] = { windows: c.windows ?? null, checkedAt: c.checkedAt ?? null, error: null, failures: 0, nextAt: 0 };
    }
    this.present = new Set(Object.keys(this.state).map((k) => k.split("@")[0]));
    // Local change: each provider's stored accounts (its account script's list) and the account actions, by provider:
    // the one running (busy), errors by account id ("" = the section) and the accounts whose login tab is open. In the
    // Subscriptions tab also the row whose ⋯ menu is open (acctMenu: { provider, id }, its highlighted item menuAt).
    // Dialogs send their choice to the tab as the "request" command.
    this.accounts = {};
    this.acct = {};
    for (const p of PROVIDERS) {
      this.accounts[p.key] = { accounts: [], unknownLive: null, ccSwitch: 0, blocked: null };
      this.acct[p.key] = { busy: null, errors: {}, notes: {}, waiting: new Set() };
    }
    this.copyId = Math.random().toString(16).slice(2, 10);
    this.seenChange = shared(ACCT_CHANGED_KEY)?.seq ?? null;
    this.rotation = null;
    if (this.subs) {
      this.acctMenu = null;
      this.menuAt = 0;
      this.menuShut = null;
      this.menuFocus = cx.focus_handle();
      this.handle = cx.focus_handle();
      this.features = null;
      this.startedAt = Date.now();
      this.lastRequest = shared(REQUEST_KEY)?.seq ?? null;
      cx.spawn(async (cx) => {
        for (;;) {
          if ((await nextCommand()) === "request") this.request(shared(REQUEST_KEY), cx);
          cx.notify();
        }
      });
      // A request whose command reached another copy (the Usage or rotation-runner block) still runs: request() is
      // idempotent (seq, done), so this check only picks up one nextCommand() did not deliver here.
      cx.timer.every(2000, (cx) => {
        const r = shared(REQUEST_KEY);
        if (r?.seq && !r.done && r.seq !== this.lastRequest) { this.request(r, cx); cx.notify(); }
        this.syncAccounts(cx);
      });
      cx.spawn(async (cx) => {
        await Promise.all([this.loadSnapshot(), ...PROVIDERS.map((p) => this.loadAccounts(p.key)), this.loadRotation(), this.loadFeatures()]);
        cx.notify();
      });
      // usage.json every SUBS_POLL (a redraw only when it changed), the rotation status every ROTATION_POLL.
      this.polls = 0;
      cx.timer.every(SUBS_POLL, (cx) => cx.spawn(async (cx) => {
        const rotation = ++this.polls % (ROTATION_POLL / SUBS_POLL) === 0;
        const [changed] = await Promise.all([this.loadSnapshot(), ...(rotation ? [this.loadRotation()] : [])]);
        if (changed || rotation) cx.notify();
      }));
      return;
    }
    // Local change: SUBSCRIPTIONS TAB: the tab's account actions ask this block to read again (takeBump).
    this.lastBump = shared(SUBS_KEY)?.seq ?? null;
    cx.timer.every(2000, (cx) => { this.takeBump(cx); this.syncAccounts(cx); });
    // Local change: { data (agent-costs.py's answer), checkedAt }, kept between starts.
    this.costs = { data: null, checkedAt: 0 };
    try { this.costs = { data: null, checkedAt: 0, ...JSON.parse(localStorage.getItem("costs") ?? "{}") }; } catch {}
    // The open card's row.
    this.openKey = null;
    this.fit();
    cx.timer.every(POLL, (cx) => this.refresh(cx, null, { scheduled: true }));
    cx.timer.every(POLL, (cx) => this.refreshCodex(cx, true));
    cx.timer.every(COST_POLL, (cx) => this.readCosts(cx, true));
    this.readCosts(cx);
    // The reset times count down by the minute.
    cx.timer.every(MINUTE, (cx) => cx.notify());
    // Local change: the subscription rotation's round (NO OS BACKGROUND JOBS).
    this.startedAt = Date.now();
    cx.timer.every(ROTATE_TICK, () => this.rotateTick());
    this.rotateTick();
    this.refresh(cx);
  }

  // ACCOUNTS IN SYNC: a copy that closes mid-action (its call is cancelled) no longer holds the other copy. The account
  // dialog and rotation-runner copies keep no accounts.
  close() {
    if (!this.acct) return;
    for (const p of PROVIDERS) if (this.acct[p.key].busy) this.setBusy(p.key, null);
  }

  // Local change: one account-rotate.py tick, detached: a round can relaunch agents for minutes and must finish when
  // the app quits (exec would also end it at its timeout); the script's own lock skips a round while one runs.
  rotateTick() {
    if (checking()) return;
    exec("/bin/sh", ["-c", 'mkdir -p "${2%/*}" && nohup python3 -B "$1" tick --spaced >/dev/null 2>>"$2" &', "sh", ROTATE_SCRIPT, ROTATE_ERR()], { cwd: home() })
      .then((r) => { if (r.code !== 0) console.log(`t3-limits: rotation tick not started (${r.code}): ${(r.stderr || r.stdout || "").slice(-200)}`); })
      .catch((e) => console.log(`t3-limits: rotation tick not started: ${e}`));
  }

  // What to read: each present provider in its CLI's own home (the live account). Local change: and each parked
  // account in its own folder.
  targets() {
    return [...this.present].filter((p) => READERS[p]).flatMap((p) => [
      { key: p, provider: p, dir: null },
      ...this.parked(p).map((a) => ({ key: `${p}@${a.id}`, provider: p, dir: a.readDir })),
    ]);
  }

  // Local change: a provider's stored accounts that are signed in and not live.
  parked(p) {
    return (this.accounts[p]?.accounts ?? []).filter((a) => !a.live && !a.pending && accountDir(p, a.readDir));
  }

  // Local change: runs the provider's account script; resolves to its JSON answer, { ok: false, error } when it fails.
  async script(p, args) {
    try {
      const r = await exec("python3", [...ACCOUNT_SCRIPTS[p], ...args], { cwd: home(), timeout: ACCOUNTS_TIMEOUT });
      const out = JSON.parse(r?.stdout || "null");
      return out && typeof out === "object" ? out : { ok: false, error: "no answer" };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 120) };
    }
  }

  // Local change: the provider's stored accounts; a failed read keeps the last list.
  async loadAccounts(p) {
    const r = await this.script(p, ["list"]);
    if (r.ok && Array.isArray(r.accounts)) {
      const before = this.subs ? null : JSON.stringify(this.accounts[p]);
      this.accounts[p] = { accounts: r.accounts, unknownLive: r.unknownLive ?? null, ccSwitch: r.ccSwitch ?? 0,
        blocked: typeof r.blocked === "string" ? r.blocked : null };
      // ACCOUNTS IN SYNC: a change the Usage block finds on its own (a rotation switch, a login made outside Herdr)
      // reaches an open Subscriptions tab too; the first list after start is not a change.
      if (!this.subs) {
        if (this.listed?.has(p) && before !== JSON.stringify(this.accounts[p])) this.changed(p);
        (this.listed ??= new Set()).add(p);
      }
      // Local change: an open ⋯ menu whose row is gone closes.
      const m = this.acctMenu;
      if (m?.provider === p && !(m.id === "live" ? this.accounts[p].unknownLive : r.accounts.some((a) => a.id === m.id))) this.acctMenu = null;
    }
  }

  async read({ key, provider, dir }) {
    if (this.reading.has(key)) return;
    this.reading.add(key);
    const s = (this.state[key] ??= { windows: null, checkedAt: null, error: null, failures: 0, nextAt: 0 });
    // Local change: RESET CREDITS: when this subscription's reset check was last tried (resetDue).
    s.resetsTriedAt = Date.now();
    // Local change: the account a live read belongs to, for the rotation snapshot; a live login that is not stored is
    // named by its key (login), so AUTO RESUME can tell a fresh reading of it.
    const account = dir ? null : this.accounts[provider]?.accounts.find((a) => a.live)?.id ?? null;
    const login = dir || account ? null : this.accounts[provider]?.unknownLive?.key ?? null;
    // Local change: RESET CREDITS: which account this read is for (Claude's resets are kept per account).
    s.readFor = dir ? dir.split("/").pop() : account ?? (login ? `live:${login}` : "live");
    try {
      const windows = await READERS[provider](dir, s);
      // Local change: a reading from Claude Code's snapshot counts from when it was fetched; one older than the
      // windows already shown for the same account keeps those.
      const at = s.readAt ?? Date.now();
      if (!(s.windows?.length && s.checkedAt > at && s.account === account && s.login === login)) Object.assign(s, { windows, checkedAt: at, account, login });
      // readDoneAt: when this read ended (a card open within CLICK_GAP reuses it; checkedAt is the data's age).
      Object.assign(s, { error: null, failures: 0, nextAt: Date.now() + POLL, readDoneAt: Date.now() });
    } catch (e) {
      // Local change: an unusable Claude Code snapshot is no broken login: the last windows stay, no long backoff.
      if (e?.noLimits) {
        Object.assign(s, { error: String(e.message).slice(0, 120), failures: 0, nextAt: Date.now() + POLL });
        return;
      }
      s.failures++;
      s.error = String(e?.message ?? e).slice(0, 120);
      // Local change: a parked Codex account backs off like the others; the live one keeps the fixed schedule.
      s.nextAt = Date.now() + (provider === "codex" && !dir ? POLL : Math.min(POLL * 2 ** s.failures, MAX_WAIT));
    } finally {
      this.reading.delete(key);
    }
  }

  save() {
    if (this.subs) return; // SUBSCRIPTIONS TAB: only the Usage block writes the cache and usage.json
    const cache = {};
    for (const { key } of this.targets()) if (this.state[key]?.checkedAt) cache[key] = { windows: this.state[key].windows, checkedAt: this.state[key].checkedAt };
    localStorage.setItem("cache", JSON.stringify(cache));
    // Local change: the rotation's snapshot. A live key read before the current live account (a switch since) has
    // no account and is left out; a parked key names its account; a live login that is not stored names its key.
    const readings = {};
    for (const [key, c] of Object.entries(cache)) {
      const s = this.state[key], account = key.includes("@") ? key.split("@")[1] : s?.account;
      // SUBSCRIPTIONS TAB: the tab shows each reading's resets and read error from here.
      const extra = { ...(s?.resets ? { resets: s.resets, resetsReadFor: s.resetsReadFor ?? null } : {}),
        ...(s?.error ? { readError: s.error } : {}) };
      if (account) readings[key] = { ...c, account, ...extra };
      else if (!key.includes("@") && s?.login) readings[key] = { ...c, login: s.login, ...extra };
    }
    // SUBSCRIPTIONS TAB: a parked account that never read shows its error (and its Sign in link) from here.
    const errors = {};
    for (const { key } of this.targets()) {
      if (key.includes("@") && !cache[key] && this.state[key]?.error) errors[key] = this.state[key].error;
    }
    this.writeSnapshot(JSON.stringify({ writtenAt: Date.now(), readings, errors }));
  }

  // Local change: writeTextFile replaces a file only when given its current text (null only creates one): read it
  // first, once more when another write came in between. Writes run one at a time; a newer one waits its turn.
  writeSnapshot(text) {
    if (checking()) return; // herdr-app check runs init() for real: it never replaces the live snapshot
    this.snapshotNext = text;
    if (this.snapshotBusy) return;
    this.snapshotBusy = true;
    (async () => {
      try {
        while (this.snapshotNext !== null) {
          const next = this.snapshotNext;
          this.snapshotNext = null;
          let error = null;
          for (let i = 0; i < 2; i++) {
            try { await writeTextFile(SNAPSHOT_PATH(), next, await readTextFile(SNAPSHOT_PATH())); error = null; break; } catch (e) { error = e; }
          }
          if (error && !this.snapshotWarned) {
            this.snapshotWarned = true;
            console.log(`t3-limits: usage.json not written: ${String(error?.message ?? error).slice(0, 200)}`);
          }
        }
      } finally {
        this.snapshotBusy = false;
      }
    })();
  }

  // Local change: the rotation's status (account-rotate.py status), kept from the last good answer.
  async loadRotation() {
    try {
      const r = await exec("python3", [ROTATE_SCRIPT, "status", "--json"], { cwd: home(), timeout: 30000 });
      const out = JSON.parse(r?.stdout || "null");
      if (out?.providers) this.rotation = out;
    } catch {}
  }

  // Local change: SUBSCRIPTIONS TAB: the readings the Usage block wrote (usage.json), as this copy's state; true when
  // the file changed since the last load.
  async loadSnapshot() {
    try {
      const text = await readTextFile(SNAPSHOT_PATH());
      if (text === this.snapshotText) return false;
      const snap = JSON.parse(text ?? "null"), readings = snap?.readings;
      if (!readings || typeof readings !== "object") return false;
      this.snapshotText = text;
      const state = {};
      for (const [key, r] of Object.entries(readings)) {
        if (!READERS[key.split("@")[0]] || !Array.isArray(r?.windows)) continue;
        state[key] = { windows: r.windows, checkedAt: r.checkedAt ?? null, account: r.account ?? null, login: r.login ?? null,
          resets: r.resets ?? null, resetsReadFor: r.resetsReadFor ?? null, error: r.readError ?? null, failures: 0, nextAt: 0 };
      }
      for (const [key, error] of Object.entries(snap.errors ?? {})) {
        if (!state[key] && READERS[key.split("@")[0]] && typeof error === "string") {
          state[key] = { windows: null, checkedAt: null, account: key.split("@")[1] ?? null, error, failures: 0, nextAt: 0 };
        }
      }
      this.state = state;
      return true;
    } catch {
      return false;
    }
  }

  // Local change: ACCOUNT FEATURES: every switch (bin/features.py json), kept from the last good answer.
  async loadFeatures() {
    try {
      const r = await exec("python3", [FEATURES_SCRIPT, "json"], { cwd: home(), timeout: 30000 });
      const out = JSON.parse(r?.stdout || "null");
      if (out && typeof out === "object") this.features = out;
    } catch {}
  }

  // Local change: ACCOUNT FEATURES: one switch of the Subscriptions tab.
  setFeature(p, feature, on, cx) {
    cx.spawn(async (cx) => {
      await exec("python3", [ROTATE_SCRIPT, "feature", p, feature, on ? "on" : "off"], { cwd: home(), timeout: 30000 }).catch(() => null);
      await Promise.all([this.loadFeatures(), this.loadRotation(), ...(feature === "ccSwitch" ? [this.loadAccounts(p)] : [])]);
      // Reset credits turned on: the Usage block reads this provider's resets now, not at their next 15 min ask.
      if (feature === "resetCredits" && on) this.bump(p, [], Object.keys(this.state).filter((k) => k.split("@")[0] === p));
      cx.notify();
    });
  }

  // Local change: SUBSCRIPTIONS TAB: state `key` is read at the next round (the Usage block: `due` of the next bump).
  markDue(key) {
    if (this.state[key]) this.state[key].nextAt = 0;
    if (this.subs) (this.due ??= new Set()).add(key);
  }

  // Local change: SUBSCRIPTIONS TAB: asks the Usage block to list provider `p`'s accounts and read again.
  // `fast`: keys whose resets are asked on every read for CLAUDE_RESETS_FAST; `ask`: keys whose resets are read now.
  // A bump the block has not taken yet (two actions within its 2 s check) is merged into this one, not replaced.
  bump(p, fast = [], ask = []) {
    const prev = shared(SUBS_KEY), open = prev?.seq && prev.seq !== shared(SUBS_TAKEN) && Date.now() - (prev.at ?? 0) < REQUEST_TTL ? prev : null;
    const union = (a, b) => [...new Set([...(a ?? []), ...b])];
    setShared(SUBS_KEY, { seq: `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`, at: Date.now(),
      provider: open && open.provider !== (p ?? null) ? null : p ?? null, due: union(open?.due, this.due ?? []),
      fast: union(open?.fast, fast), ask: union(open?.ask, ask), swaps: [...(open?.swaps ?? []), ...(this.swaps ?? [])],
      logins: [...new Map([...(open?.logins ?? []), ...(this.logins?.values() ?? [])].map((l) => [`${l.provider}:${l.id}`, l])).values()] });
    this.due = null;
    this.swaps = null;
  }

  // Local change: SUBSCRIPTIONS TAB: the Usage block takes a fresh bump once.
  takeBump(cx) {
    const b = shared(SUBS_KEY);
    if (!b?.seq || b.seq === this.lastBump) return;
    this.lastBump = b.seq;
    setShared(SUBS_TAKEN, b.seq);
    if (!(Date.now() - (b.at ?? 0) < REQUEST_TTL)) return;
    const known = PROVIDERS.some((p) => p.key === b.provider), ours = (p) => PROVIDERS.some((x) => x.key === p);
    for (const s of b.swaps ?? []) if (ours(s?.provider)) this.swapReadings(s.provider, s);
    for (const l of b.logins ?? []) if (ours(l?.provider) && typeof l.id === "string") this.waitLogin(l.provider, l.id, cx);
    for (const key of b.due ?? []) if (this.state[key]) this.state[key].nextAt = 0;
    for (const key of b.fast ?? []) if (this.state[key]) Object.assign(this.state[key], { resetsFastUntil: Date.now() + CLAUDE_RESETS_FAST, nextAt: 0 });
    for (const key of b.ask ?? []) if (this.state[key]) Object.assign(this.state[key], { resetsReadAt: 0, nextAt: 0 });
    this.refresh(cx, known ? b.provider : null);
  }

  // Local change: RESET CREDITS: uses one of an account's free rate limit resets (`id` "live": the live login), after
  // its confirm dialog. The outcome shows under the section; the account is read again at once, and a reset of the
  // live login runs AUTO RESUME for Codex right away. Claude: a tab opens Claude Code's own /limit-reset for that
  // account (the reset is chosen and used there); its resets and usage are read every minute for CLAUDE_RESETS_FAST.
  useReset(p, id, cx) {
    const acct = this.acct[p], a = this.accounts[p].accounts.find((x) => x.id === id), live = (id === "live" || id.startsWith("live:")) || a?.live;
    delete acct.notes[""];
    if (p === "claude") {
      if (id.startsWith("live:") && this.accounts[p].unknownLive?.key !== id.slice(5)) {
        acct.errors[""] = "Another login is live now: nothing was opened";
        return;
      }
      if (!live && !accountDir(p, a?.readDir)) {
        acct.errors[""] = "That account is gone or not signed in: nothing was opened";
        return;
      }
      const space = focused()?.space;
      run("tab.new", { ...(space ? { space } : {}), name: "claude limit reset", argv: CLAUDE_RESET_ARGV(live ? null : a.readDir) });
      const s = this.state[live ? p : `${p}@${id}`];
      if (s) Object.assign(s, { resetsFastUntil: Date.now() + CLAUDE_RESETS_FAST, nextAt: 0 });
      if (this.subs) this.bump(p, [live ? p : `${p}@${id}`]);
      acct.notes[""] = "Claude Code's /limit-reset opened in a new tab: choose the reset there";
      cx.notify();
      return;
    }
    this.act(cx, p, ["reset", id], live ? "" : id, (r, cx) => {
      acct.notes[""] = { reset: "Reset done: the usage windows start again", nothingToReset: "Nothing to reset: no window is at a limit",
        noCredit: "No reset left on this account", alreadyRedeemed: "That reset was already used" }[r.outcome] ?? `Reset: ${r.outcome}`;
      if (!live) this.markDue(`${p}@${id}`);
      if (live && r.outcome === "reset") {
        cx.spawn(async (cx) => {
          // --since: the readings taken before the reset still show its limit; the live account is read again.
          await exec("python3", [ROTATE_SCRIPT, "resume", p, "--json", "--since", String(Date.now())], { cwd: home(), timeout: 180000 }).catch(() => null);
          await this.loadRotation();
          cx.notify();
        });
      }
    });
  }

  // Reads every target that's due (or all of provider `only`, now). One round at a time.
  // Local change: RESET CREDITS: a subscription whose reset check was last tried RESET_CHECK ago, less two timer ticks
  // (a round's setup delay varies and a busy round skips a tick), is read even in backoff.
  resetDue(key, now) {
    return now - (this.state[key]?.resetsTriedAt ?? 0) >= RESET_CHECK - 2 * POLL;
  }

  // Local change: the live Codex account is read every time; a parked one when due (a failing one backs off), and by
  // the one-minute timer (scheduled) also when it read fine last time.
  refreshCodex(cx, scheduled = false) {
    const now = Date.now(), due = (t) => !(this.state[t.key]?.nextAt > now) || this.resetDue(t.key, now);
    const targets = this.targets().filter((t) => t.provider === "codex" && !this.reading.has(t.key)
      && (!t.dir || due(t) || (scheduled && !this.state[t.key]?.failures)));
    if (!targets.length) return;
    cx.spawn(async (cx) => {
      await Promise.all(targets.map((t) => this.read(t)));
      this.save();
      this.fit();
      cx.notify();
    });
  }

  refresh(cx, only = null, { scheduled = false, ifStale = false } = {}) {
    // Local change: SUBSCRIPTIONS TAB: the tab reads nothing itself; the Usage block reads again.
    if (this.subs) { this.bump(only); return; }
    // A card open can use the result of a read already in progress or completed while it waited.
    if (ifStale && (this.reading.has(only) || (this.state[only]?.readDoneAt ?? this.state[only]?.checkedAt) > Date.now() - CLICK_GAP)) return;
    // Local change: Codex reads on its own; its accounts list is read first, as a round does for the others.
    if (only === "codex") {
      cx.spawn(async (cx) => { if (this.present.has("codex")) await this.loadAccounts("codex"); this.refreshCodex(cx); });
      return;
    }
    // Wait for the round to end. A required account-action read takes precedence over a card open.
    if (this.busy) {
      if (only) {
        const again = (this.again ??= new Map());
        if (!ifStale || !again.has(only)) again.set(only, ifStale);
      }
      return;
    }
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        this.present = await detect().catch(() => this.present);
        // Local change: a round lists every provider's accounts; a read asked for one provider lists only its own.
        const owned = PROVIDERS.map((p) => p.key).filter((p) => this.present.has(p) && (!only || p === only));
        const hadClaudeAccounts = this.accounts.claude.accounts.length > 0;
        await Promise.all(owned.map((p) => this.loadAccounts(p)));
        if (hadClaudeAccounts !== (this.accounts.claude.accounts.length > 0)) {
          this.fit();
          cx.notify();
        }
        // Local change: asked for a provider (card open, an account action), its live account is read now; parked ones
        // only when due, so their backoff holds (a switched or new account is due at once).
        const now = Date.now();
        // Keep every check that read fine on the one-minute timer even when its previous read finished after its tick.
        const due = (t) => !(this.state[t.key]?.nextAt > now)
          || (scheduled && !this.state[t.key]?.failures) || this.resetDue(t.key, now);
        await Promise.all(this.targets().filter((t) =>
          (!scheduled || t.provider !== "codex") &&
          (only ? t.key === only || (t.provider === only && due(t)) : due(t))
        ).map((t) => this.read(t)));
        this.save();
        // Local change: a login finished while its tab was not checked (after LOGIN_WAIT, or across a restart): taken
        // after the reads, so a slow keychain never holds them up; a new account is read in one more round.
        for (const p of owned) {
          const pending = new Set([...this.accounts[p].accounts.filter((a) => a.pending).map((a) => a.id), ...this.acct[p].waiting]);
          for (const id of pending) if (await this.register(p, id)) (this.again ??= new Map()).set(p, false);
        }
      } finally {
        this.busy = false;
      }
      this.fit();
      cx.notify();
      const again = this.again;
      this.again = null;
      for (const [p, ifStale] of again ?? []) this.refresh(cx, p, { ifStale });
    });
  }

  // --- Local change: account actions, for provider `p`. Each runs its account script, shows its error in the tab,
  // then reads the accounts and the provider's limits again.
  // `reread`: the action can change which account is live or which are read (not a rename or a move).
  act(cx, p, args, errKey, after = null, reread = true) {
    const acct = this.acct[p];
    if (this.busyOf(p)) return;
    acct.busy = `${args[0]}:${args[1] ?? ""}`;
    this.setBusy(p, acct.busy);
    delete acct.errors[errKey];
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await this.script(p, args);
      acct.busy = null;
      this.setBusy(p, null);
      if (!r.ok) acct.errors[errKey] = r.error ?? "failed";
      else after?.(r, cx);
      await this.loadAccounts(p);
      // An error for an account that is gone (e.g. a login of an account already stored) shows on the section.
      if (acct.errors[errKey] && errKey && !this.accounts[p].accounts.some((a) => a.id === errKey)) {
        acct.errors[""] = acct.errors[errKey];
        delete acct.errors[errKey];
      }
      // Also after a bump: the bump's read waits while a round runs, the list does not.
      this.changed(p);
      if (reread) this.refresh(cx, p);
      cx.notify();
    });
  }

  // ACCOUNTS IN SYNC: the account action running for provider `p` in this copy or the other one (null: none). A mark
  // older than an action can take is ignored, so a copy that closed mid-action holds nothing.
  busyOf(p) {
    const s = (shared(ACCT_BUSY_KEY) ?? {})[p];
    return this.acct[p].busy ?? (s && s.copy !== this.copyId && Date.now() - (s.at ?? 0) < ACCOUNTS_TIMEOUT + LOGIN_GAP ? s.what : null);
  }

  setBusy(p, what) {
    const all = { ...(shared(ACCT_BUSY_KEY) ?? {}) };
    if (what) all[p] = { what, at: Date.now(), copy: this.copyId };
    else if (all[p]?.copy === this.copyId) delete all[p];
    else return;
    setShared(ACCT_BUSY_KEY, all);
  }

  // ACCOUNTS IN SYNC: provider `p`'s accounts changed here; the other copy lists them again.
  changed(p) {
    this.seenChange = `${Date.now()}-${this.copyId}`;
    setShared(ACCT_CHANGED_KEY, { seq: this.seenChange, at: Date.now(), provider: p });
  }

  // ACCOUNTS IN SYNC: a change made in the other copy is listed (and, in the tab, its readings read from usage.json);
  // an action starting or ending there redraws this one.
  syncAccounts(cx) {
    const busy = JSON.stringify(shared(ACCT_BUSY_KEY) ?? {}), c = shared(ACCT_CHANGED_KEY);
    if (busy !== this.seenBusy) { this.seenBusy = busy; cx.notify(); }
    if (!c?.seq || c.seq === this.seenChange) return;
    this.seenChange = c.seq;
    if (!PROVIDERS.some((p) => p.key === c.provider)) return;
    cx.spawn(async (cx) => {
      await Promise.all([this.loadAccounts(c.provider), ...(this.subs ? [this.loadSnapshot()] : [])]);
      cx.notify();
    });
  }

  // "Use": the account becomes live. Its last numbers move to the chip at once, the old live one's to its row.
  use(p, a, cx) {
    const old = this.accounts[p].accounts.find((x) => x.live);
    this.act(cx, p, ["switch", a.id], a.id, (r) => {
      // Switched with a note (e.g. an old copy could not be cleared, or running sessions keep the old account).
      if (r.warning) this.acct[p].errors[a.id] = `Switched; ${r.warning}`;
      if (!r.switched) return;
      this.swapReadings(p, { from: old?.id ?? null, to: a.id });
    });
  }

  // The live and parked readings after a switch (`from` the old live account, `to` the new one) or a removal
  // (`removed`). The Subscriptions tab sends the same swap to the Usage block with its bump (takeBump), which writes
  // it to usage.json, so the chip and the tab show the new pairing at once.
  swapReadings(p, { from = null, to = null, removed = null }) {
    // A live reading taken after the switch (the block read before it took the bump) already belongs to `to`: it is
    // neither moved to `from` nor replaced by the older parked one.
    const was = this.state[p], next = to ? this.state[`${p}@${to}`] : null, fresh = Boolean(to) && was?.account === to;
    if (from && was && !fresh) this.state[`${p}@${from}`] = { ...was, nextAt: 0 };
    if (next && !fresh) this.state[p] = { ...next, nextAt: 0 };
    if (to) delete this.state[`${p}@${to}`];
    if (removed) delete this.state[`${p}@${removed}`];
    if (this.subs) (this.swaps ??= []).push({ provider: p, from, to, removed });
    else this.save();
  }

  // Opens the CLI's own login in the account's folder in a new tab, then takes the login once it is written there:
  // checked every LOGIN_GAP (a keychain write gives no file event), one check loop per account.
  login(p, a, cx) {
    if (!accountDir(p, a.dir)) return;
    const acct = this.acct[p], space = focused()?.space;
    run("tab.new", { ...(space ? { space } : {}), name: `${p} login`, argv: LOGIN_ARGV[p](a.dir) });
    this.shareLogin(`${p}:${a.id}`, null); // a new login: an outcome of an earlier one no longer counts
    // SUBSCRIPTIONS TAB: the Usage block waits for this login too (takeBump), so it is taken after the dialog closes.
    // Every bump names it until this wait ends; the block waits once per login.
    if (this.subs) { (this.logins ??= new Map()).set(`${p}:${a.id}`, { provider: p, id: a.id }); this.bump(p); }
    this.waitLogin(p, a.id, cx);
  }

  // Takes account `id`'s login once it is written: register every LOGIN_GAP for up to LOGIN_WAIT. The tab and the
  // Usage block may both wait for one login; register shares the outcome, so only one of them takes it.
  waitLogin(p, id, cx) {
    const acct = this.acct[p];
    if (acct.waiting.has(id)) { cx.notify(); return; }
    acct.waiting.add(id);
    cx.notify();
    const until = Date.now() + LOGIN_WAIT;
    cx.spawn(async (cx) => {
      while (acct.waiting.has(id) && Date.now() < until) {
        await new Promise((done) => cx.timer.after(LOGIN_GAP, () => done()));
        if (!acct.waiting.has(id)) break;
        if (await this.register(p, id)) {
          this.logins?.delete(`${p}:${id}`); // taken: the next bump hands the block no wait
          this.refresh(cx, p);
        }
        if (!acct.waiting.has(id)) cx.notify();
      }
      // Given up: a pending account is still taken by each round; a signed-in one stops showing "Waiting".
      this.logins?.delete(`${p}:${id}`);
      if (acct.waiting.delete(id)) cx.notify();
    });
  }

  // Takes a finished login; "not signed in yet" keeps waiting without an error. Resolves true when it took one.
  async register(p, id) {
    const acct = this.acct[p], key = `${p}:${id}`;
    const outcome = () => {
      const o = (shared(LOGIN_KEY) ?? {})[key];
      return o && Date.now() - (o.at ?? 0) < LOGIN_WAIT ? o : null;
    };
    // The other copy's register already ended this login: take its outcome, never a second register (it would find
    // the live login moved into Claude Code's or Codex's own slot, or the account dropped).
    let r = outcome();
    if (!r) {
      r = await this.script(p, ["register", id]);
      const error = String(r.error ?? "");
      if (!r.ok && (error.startsWith("no account") || error.startsWith("not signed in yet"))) r = outcome() ?? r;
      // Only an outcome that settles the login is shared; a passing failure (no answer, a lock, a timeout) is not.
      else if (r.ok || /^(Already added|this folder is now signed in to)/.test(error)) this.shareLogin(key, r.ok ? { ok: true } : { ok: false, error });
    }
    if (r.ok) {
      acct.waiting.delete(id);
      delete acct.errors[id];
      // A new login is read at once, even when the old one was in backoff.
      this.markDue(`${p}@${id}`);
      await this.loadAccounts(p);
      this.changed(p);
      return true;
    } else if (!String(r.error ?? "").startsWith("not signed in yet")) {
      acct.waiting.delete(id);
      await this.loadAccounts(p);
      // The account can be gone (a login of one already stored drops it): then the section shows the error. One that
      // is gone with no outcome shared was removed meanwhile: nothing to show.
      const error = String(r.error ?? "").startsWith("no account") ? null : r.error ?? "failed";
      if (error) acct.errors[this.accounts[p].accounts.some((a) => a.id === id) ? id : ""] = error;
    }
    return false;
  }

  // LOGIN_KEY: the outcome of each login's register, `{ "<provider>:<id>": { ok, error?, at } }`, kept for LOGIN_WAIT
  // (`o` null drops it).
  shareLogin(key, o) {
    const now = Date.now(), all = Object.fromEntries(Object.entries(shared(LOGIN_KEY) ?? {})
      .filter(([k, v]) => k !== key && now - (v?.at ?? 0) < LOGIN_WAIT));
    setShared(LOGIN_KEY, o ? { ...all, [key]: { ...o, at: now } } : all);
  }

  // Local change: a choice made in an account dialog (account-dialog.js request()); each runs once (marked done for any
  // other copy of the tab), and only while fresh (a request left in the shared store is never replayed).
  request(r, cx) {
    if (!r?.seq || r.done || r.seq === this.lastRequest || !(Date.now() - (r.at ?? 0) < REQUEST_TTL)) return;
    this.lastRequest = r.seq;
    setShared(REQUEST_KEY, { ...r, done: true });
    if (this.subs) this.handle.focus(); // the account dialog closed: Esc closes the Settings dialog again
    this.runAccount(r.provider, r.cmd, r.id, r.key, r.label, cx);
  }

  // Local change: runs an account menu item or a dialog choice for account `id` of provider `p`.
  runAccount(p, cmd, id, key, label, cx) {
    const acct = this.acct[p];
    if (!acct) return;
    const name = String(label ?? "").trim(), a = this.accounts[p].accounts.find((x) => x.id === id);
    if (this.busyOf(p) && cmd !== "login") {
      acct.errors[a ? a.id : ""] = "Another account action is running; try again when it ends";
      return;
    }
    if (cmd === "add" && name) this.act(cx, p, ["add", "--label", name], "", (res, cx) => this.login(p, { id: res.id, dir: res.dir }, cx));
    else if (cmd === "rename" && a && name) this.act(cx, p, ["rename", a.id, name], a.id, null, false);
    else if (cmd === "login" && a) this.login(p, a, cx);
    else if ((cmd === "up" || cmd === "down") && a) this.act(cx, p, ["move", a.id, cmd], a.id, null, false);
    else if (cmd === "capture") this.act(cx, p, ["capture"], "");
    else if (cmd === "remove" && (a || id === "live")) this.remove(p, id, cx, id === "live" ? key : null);
    else if (cmd === "reset" && (a || id === "live" || id.startsWith("live:"))) this.useReset(p, id, cx);
  }

  // Local change: an account dialog, over the Subscriptions tab (the open ⋯ menu closes).
  dialog(spec) {
    this.acctMenu = null;
    openAccountDialog(spec);
  }

  // Local change: RESET CREDITS: the resets of state `key` when they were read for account `who` (else null): a switch
  // never shows one account's count under another's name. Codex keeps its resets per read: no account check.
  // The live row's account: its id, `live:<key>` for a live login that is not stored, else `live`.
  liveWho(p) {
    const mine = this.accounts[p].accounts.find((a) => a.live), other = this.accounts[p].unknownLive;
    return mine ? mine.id : other?.key ? `live:${other.key}` : "live";
  }

  resetsOf(p, key, who) {
    const s = this.state[key];
    return s?.resets && (p !== "claude" || s.resetsReadFor === who) ? s.resets : null;
  }

  // Local change: RESET CREDITS: the confirm dialog before a reset credit is used (`id`: an account, `live:<key>` a live
  // login that is not stored, refused when another login is live by then).
  resetDialog(p, id, label) {
    const live = (id === "live" || id.startsWith("live:")) || this.accounts[p].accounts.find((x) => x.id === id)?.live;
    const who = live ? this.liveWho(p) : id;
    const r = this.resetsOf(p, live ? p : `${p}@${id}`, who), n = r?.available ?? 0;
    if (!(n > 0)) return;
    const first = r.expiresAt ? ` The first expires ${exactTime(r.expiresAt)}.` : "";
    const title = `Use a ${PROVIDERS.find((x) => x.key === p)?.label ?? p} reset?`;
    // Local change: Claude's reset is chosen and used in Claude Code's own /limit-reset, opened in a tab.
    if (p === "claude") {
      this.dialog({ provider: p, id, mode: "confirm", cmd: "reset", confirm: "Open /limit-reset", tone: "normal", title,
        detail: `${label} has ${n} free limit reset${n === 1 ? "" : "s"}.${first} Claude Code's /limit-reset opens in a new tab; choose and confirm the reset there.` });
      return;
    }
    this.dialog({ provider: p, id, mode: "confirm", cmd: "reset", confirm: "Use reset", tone: "normal", title,
      detail: `Use one of ${n} free rate limit reset${n === 1 ? "" : "s"} on ${label}? Its usage windows start again now.${first}` });
  }

  // Local change: a row's ⋯ menu item, chosen.
  chooseMenu(m, it, cx) {
    if (!it?.enabled) return;
    this.acctMenu = null;
    this.handle.focus(); // the frame keeps Esc; an account dialog takes the focus itself
    const base = { provider: m.provider, id: m.id, ...(m.key ? { key: m.key } : {}) };
    if (it.cmd === "rename") this.dialog({ ...base, mode: "input", cmd: "rename", title: `Rename ${m.label}`, value: m.label });
    else if (it.cmd === "remove") this.dialog({ ...base, mode: "confirm", cmd: "remove", title: `Remove ${m.label}?`, detail: m.detail() });
    else if (it.cmd === "reset") this.resetDialog(m.provider, m.id, m.label);
    else this.runAccount(m.provider, it.cmd, m.id, m.key, null, cx);
    cx.notify();
  }

  // "Remove": a parked account goes; the live one (`id` "live": the live login that is not stored) hands over to the
  // next stored account first, whose numbers move to the chip, or signs the CLI out (the chip keeps the last numbers,
  // so the card stays reachable).
  remove(p, id, cx, key = null) {
    const acct = this.acct[p];
    acct.waiting.delete(id);
    this.act(cx, p, id === "live" ? ["remove-live", ...(key ? [key] : [])] : ["remove", id], id, (r) => {
      if (r.warning) acct.errors[""] = `Removed; ${r.warning}`;
      this.swapReadings(p, { to: r.switchedTo ?? null, removed: id });
    });
  }

  // Local change: reads the costs when due, in its own round (the first scan of the transcripts takes a while and
  // must not hold up the limits). A failed read keeps the last answer.
  readCosts(cx, scheduled = false) {
    if (this.costBusy || (!scheduled && this.costs.data?.windows && Date.now() - (this.costs.checkedAt ?? 0) < COST_POLL)) return;
    this.costBusy = true;
    const args = [COSTS_SCRIPT, "--days", String(COST_DAYS)];
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", args, { cwd: home() });
        if (r?.code === 0) {
          const data = JSON.parse(r.stdout);
          if (!costSum(data?.windows?.["30d"] ?? data)) throw new Error("Invalid cost report");
          this.costs = { data, checkedAt: Date.now() };
          localStorage.setItem("costs", JSON.stringify(this.costs));
        }
      } catch {
      } finally {
        this.costBusy = false;
      }
      cx.notify();
    });
  }

  // The sidebar also gives access to saved Claude accounts when its live usage is unavailable.
  rows(sidebar = false) {
    return PROVIDERS.filter((p) => this.present.has(p.key) && (this.state[p.key]?.windows?.length
      || (sidebar && p.key === "claude" && this.accounts.claude.accounts.length)));
  }

  // The rows drawn: one per provider, its tightest window. Local change (not upstream): Claude gets its 5h window as
  // a row of its own, above a row for the tightest of the rest (Weekly, model-scoped weekly, spend).
  entries() {
    return this.rows().flatMap((p) => {
      const all = this.state[p.key].windows;
      if (p.key !== "claude") return [{ p, rowKey: p.key, windows: all, tag: null }];
      const five = all.filter((w) => w.id === "five_hour"), rest = all.filter((w) => w.id !== "five_hour");
      return [
        ...(five.length ? [{ p, rowKey: "claude-5h", windows: five, tag: "5h" }] : []),
        ...(rest.length ? [{ p, rowKey: "claude", windows: rest, tag: "7d" }] : []),
      ];
    });
  }

  fit() {
    const node = props()?.node;
    if (!node) return;
    const px = this.rows(true).length ? HEAD + 1 : 0;
    if (px === this.px) return;
    if (!px) run("layout.hide", { id: node });
    else {
      if (!this.px) run("layout.show", { id: node });
      run("layout.resize", { id: node, px });
    }
    this.px = px;
  }

  // A press on the open row's trigger closes its card. The card's own outside-press close can land first in that
  // same press and the trigger then asks to open again: that reopen is ignored.
  // rowKey is the clicked row (Claude has two), provider the card it opens.
  toggle(rowKey, provider, open, cx) {
    const now = Date.now();
    if (open) {
      if (this.shut?.key === rowKey && now - this.shut.at < 400) return;
      this.openKey = rowKey;
      if (provider === "cost") this.readCosts(cx);
      else this.refresh(cx, provider, { ifStale: true });
    } else if (this.openKey === rowKey) {
      this.openKey = null;
      this.shut = { key: rowKey, at: now };
    }
    cx.notify();
  }

  render(cx) {
    if (this.part) return this.part.render(cx);
    if (this.runnerOnly) return div();
    const t = theme(), now = Date.now(), sidebar = Boolean(props()?.node);
    const tone = (used) => (used >= NEAR ? t.blocked : used >= WARN ? t.ansi3 : null);
    const colorOf = (p) => p.color ?? t.foreground;
    const icon = (p, size) => image(p.icon).w(size).h(size).flex_none();
    const bar = (p, w, h) => {
      const used = usedNow(w, now);
      return div().flex_1().min_w(0).h(h).rounded(h).bg(t.border).overflow_hidden()
        .child(div().h_full().rounded(h).bg(tone(used) ?? colorOf(p)).w(`${Math.round(used)}%`).transition("width", { duration: 300, easing: "ease-out" }));
    };

    // Every window, with its exact reset.
    const windows = (p, key) => (this.state[key]?.windows ?? []).map((w) => v_flex().gap(3)
      .child(h_flex().gap(8)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(w.label))
        .child(div().flex_none().text_color(tone(usedNow(w, now)) ?? t.foreground).child(`${Math.round(usedNow(w, now))}%`)))
      .child(h_flex().child(bar(p, w, 4)))
      .when(w.resetsAt !== null, (el) => el.child(div().text_size(11).text_color(t.dim)
        .child(w.resetsAt <= now ? `Reset ${exactTime(w.resetsAt)}` : `Resets in ${resetsIn(w, now)} · ${exactTime(w.resetsAt)}`))));

    // Local change: the cost card's total rows; a period without a report shows —.
    const costRows = () => periodCosts(this.costs.data).map(({ label, cost }) => h_flex().gap(8)
      .child(div().flex_1().min_w(0).text_color(t.muted).child(label))
      .child(div().flex_none().font_medium().text_color(t.foreground).child(cost ? usd(cost.total) : "—")));
    // A fixed-width, right-aligned period cell of the By harness table.
    const cell = (text, color) => div().w(COST_CELL).flex_none().text_right().text_color(color).child(text);

    // Local change: SUBSCRIPTIONS TAB: every provider's Accounts section. A row per stored account (and one for a live
    // login that is not stored): its 5h and longer use in a fixed column after the name, "Active" or "Use" in a fixed
    // column, then ⋯, which opens that row's menu over the tab. The footer adds (a name dialog) or imports (CC Switch:
    // Claude only, while its switch is on).
    const feature = (p, name) => this.features?.[p]?.[name] === true;
    const link = (id, text, act, enabled = true, tip = null) => {
      const el = div().id(id).h(20).px(6).flex().flex_none().items_center().rounded(4).text_size(11)
        .text_color(enabled ? t.muted : t.dim).when(Boolean(tip), (e) => e.tooltip(tip)).child(text);
      if (!enabled) return el;
      return el.hover((st) => st.bg(t.hover).text_color(t.foreground)).cursor_pointer().role("button").accessibility_label(text)
        .on_click((_e, cx) => { cx.stop_propagation(); act(cx); cx.notify(); });
    };
    const usage = (key) => h_flex().id(`limits-acct-usage-${key}`).w(ACCT_USAGE * 2 + 4).flex_none().gap(4).text_size(11)
      .children(accountParts(this.state[key]?.windows, now).map((part) => h_flex().w(ACCT_USAGE).flex_none().gap(3)
        .when(Boolean(part), (el) => el
          .child(div().w(22).flex_none().whitespace_nowrap().text_color(t.dim).child(part.tag))
          .child(div().text_color(tone(part.used) ?? t.muted).child(`${Math.round(part.used)}%`)))));
    const statusCell = (child) => h_flex().w(ACCT_STATUS).flex_none().justify_end().child(child);
    // What removing an account does, for its confirmation. The live login: the next stored account that can take
    // over (after index `from`) becomes live first, else the CLI signs out. A guess: the card skips an account whose
    // last read failed (likely signed out); the script checks that the account's own slot holds its login.
    const canTakeOver = (p, x) => {
      const s = this.state[`${p.key}@${x.id}`];
      return !x.live && !x.pending && !(s?.error && !s?.windows?.length);
    };
    const removeDetail = (p, a, rest, from) => {
      if (a && !a.live) {
        return a.pending ? "Deletes this unfinished account." : "Deletes its saved login on this machine. Nothing is revoked; you can add it again.";
      }
      const next = [...rest.slice(from), ...rest.slice(0, from)].find((x) => canTakeOver(p, x));
      return next ? `${next.label} becomes the active ${p.label} account first, then this login is deleted on this machine. Nothing is revoked.`
        : `No other account can take over: ${p.label} is signed out on this machine (a backup of the login is kept). Nothing is revoked.`;
    };
    // ⋯ opens the row's menu, drawn over the tab (a Popup paints above it). Its items run here (chooseMenu); items are
    // off while another account action runs. `detail` (the remove confirmation) is worked out when Remove… is chosen,
    // from the accounts as they are then.
    const menuLink = (p, id, label, items, detail, key = null) => {
      const which = `${p.key}:${id}`, open = this.acctMenu?.provider === p.key && this.acctMenu?.id === id;
      const busy = Boolean(this.busyOf(p.key));
      const rows = items.map((it) => ({ ...it, enabled: it.enabled !== false && !busy }));
      const trigger = link(`limits-acct-menu-${id}`, "⋯", () => {
        if (this.menuShut?.id === which && Date.now() - this.menuShut.at < MENU_GAP) return;
        this.acctMenu = { provider: p.key, id };
        this.menuAt = Math.max(0, rows.findIndex((it) => it.enabled));
        this.menuFocus.focus();
      }, true, "Actions");
      if (!open) return Popup.new(`limits-acct-menu-pop-${id}`, trigger).flex_none();
      const m = { provider: p.key, id, label, detail, key };
      const step = (by) => {
        for (let n = 1; n <= rows.length; n++) {
          const i = (this.menuAt + by * n + rows.length * n) % rows.length;
          if (rows[i].enabled) return i;
        }
        return this.menuAt;
      };
      const menu = v_flex().id("limits-acct-menu").w(fitWidth(170)).p(4).rounded(8).bg(t.popover).border_1().border_color(t.border).text_size(12)
        .track_focus(this.menuFocus)
        .on_mouse_down_out((_e, cx) => { this.acctMenu = null; this.menuShut = { id: which, at: Date.now() }; this.handle.focus(); cx.notify(); })
        .on_key_down((e, cx) => {
          if (e.key === "down") this.menuAt = step(1);
          else if (e.key === "up") this.menuAt = step(-1);
          else if (e.key === "enter") this.chooseMenu(m, rows[this.menuAt], cx);
          else if (e.key === "escape") { this.acctMenu = null; this.handle.focus(); }
          else return;
          cx.stop_propagation();
          cx.notify();
        })
        .children(rows.map((it, i) => {
          const row = h_flex().id(`limits-acct-menu-${it.cmd}`).h(MENU_ROW).px(8).rounded(6).items_center()
            .text_color(it.enabled ? (it.cmd === "remove" ? t.ansi1 : t.foreground) : t.dim)
            .when(it.enabled && i === this.menuAt, (el) => el.bg(t.selected))
            .child(div().flex_1().child(it.label));
          return it.enabled ? row.hover((st) => st.bg(t.hover)).cursor_pointer()
            .on_click((_e, cx) => { cx.stop_propagation(); this.chooseMenu(m, it, cx); }) : row;
        }));
      return Popup.new(`limits-acct-menu-pop-${id}`, trigger).flex_none().anchor("top_right").content(menu);
    };
    const accountRow = (p, a, i, list) => {
      const acct = this.acct[p.key], key = a.live ? p.key : `${p.key}@${a.id}`, s = this.state[key], busy = this.busyOf(p.key);
      const error = acct.errors[a.id];
      const status = a.pending || acct.waiting.has(a.id) ? "Waiting for sign-in in its tab…"
        : !a.live && s?.error && !s?.windows?.length ? `Could not read: ${s.error}` : null;
      const items = [
        { label: "Rename…", cmd: "rename" },
        { label: a.pending ? "Sign in" : "Sign in again", cmd: "login" },
        ...(a.pending ? [] : [{ label: "Move up", cmd: "up", enabled: i > 0 }, { label: "Move down", cmd: "down", enabled: i < list.length - 1 }]),
        // Local change: RESET CREDITS: a parked account's resets (the live one's are under the section), while on.
        ...(!a.live && !a.pending && feature(p.key, "resetCredits") ? [{ label: `Use a reset (${this.resetsOf(p.key, key, a.id)?.available ?? 0})…`, cmd: "reset",
          enabled: (this.resetsOf(p.key, key, a.id)?.available ?? 0) > 0 }] : []),
        { label: "Remove…", cmd: "remove" },
      ];
      const head = h_flex().id(`limits-acct-${a.id}`).h(22).gap(6).items_center()
        .child(div().w(6).h(6).flex_none().rounded(3).bg(a.live ? colorOf(p) : t.border))
        .child(div().flex_1().min_w(0).truncate().text_color(a.live ? t.foreground : t.muted).child(a.label))
        .when(!a.pending, (el) => el.child(usage(key)))
        .when(a.live, (el) => el.child(statusCell(div().text_size(11).text_color(t.muted).child("Active"))))
        .when(!a.live && !a.pending, (el) => el.child(statusCell(busy === `switch:${a.id}`
          ? div().text_size(11).text_color(t.dim).child("Switching…")
          : link(`limits-acct-use-${a.id}`, "Use", (cx) => this.use(p.key, a, cx), !busy))))
        .child(menuLink(p, a.id, a.label, items, () => removeDetail(p, a, list.filter((x) => x !== a), i)));
      return v_flex().gap(2).child(head)
        .when(Boolean(status), (el) => el.child(h_flex().pl(12).gap(4).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(status))
          .when(!a.live && Boolean(s?.error) && !a.pending, (e) => e.child(link(`limits-acct-signin-${a.id}`, "Sign in", (cx) => this.login(p.key, a, cx), !busy)))))
        .when(Boolean(error), (el) => el.child(div().pl(12).text_size(11).text_color(t.blocked).child(error)));
    };
    // The live login that is not stored: Active, and ⋯ with Save (capture) and Remove… (remove-live).
    const liveRow = (p, u, list) => {
      const label = u.email ?? "Current login";
      return h_flex().id("limits-acct-live").h(22).gap(6).items_center()
        .child(div().w(6).h(6).flex_none().rounded(3).bg(colorOf(p)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(label))
        .child(usage(p.key))
        .child(statusCell(div().text_size(11).text_color(t.muted).child("Active")))
        .child(menuLink(p, "live", label, [{ label: "Save as an account", cmd: "capture" }, { label: "Remove…", cmd: "remove" }],
          () => removeDetail(p, null, list, 0), u.key));
    };
    // Local change: the rotation runner's heartbeat, while Auto rotate or Auto resume is on.
    const staleLine = () => {
      const tick = this.rotation?.runner?.lastTick;
      if (tick && now - tick > ROTATE_STALE) return `Auto rotate last ran ${ago(tick, now)}`;
      if (!tick && now - this.startedAt > ROTATE_STALE) return "Auto rotate has not run yet (rotation/runner.err)";
      return null;
    };
    // Local change: the rotation switch (2+ stored accounts) and its last decision.
    const rotationLine = (p, list) => {
      const r = this.rotation?.providers?.[p.key];
      if (!r?.enabled) return null;
      const label = (id) => list.find((a) => a.id === id)?.label ?? id;
      const d = r.decision, last = r.lastSwitch, parts = [];
      if (last?.at && now - last.at < DAY) parts.push(`Rotated to ${label(last.to)} ${ago(last.at, now)}: ${last.reason}`);
      if (d && ["alert", "wait", "idle"].includes(d.action)) parts.push(d.reason);
      if (r.hold) parts.push("your choice is held until it reaches 99% of its 5h or weekly window");
      return parts.join(" · ") || null;
    };
    // Local change: AUTO RESUME: what it did in the last hour and what still waits for a free account.
    const resumeLine = (p) => {
      const r = this.rotation?.providers?.[p.key]?.resume;
      if (!r?.enabled) return null;
      const parts = [], n = (k) => `${k} session${k === 1 ? "" : "s"}`;
      if (r.last?.at) parts.push(`Auto resumed ${n(r.last.count)} ${ago(r.last.at, now)}`);
      if (r.waiting > 0) parts.push(`${n(r.waiting)} ${r.waiting === 1 ? "waits" : "wait"} for a free account`
        + (r.nextReset > now ? ` (limit resets in ${duration(r.nextReset - now)})` : ""));
      return parts.join(" · ") || null;
    };
    const accountsSection = (p) => {
      const { accounts: list, unknownLive, ccSwitch, blocked } = this.accounts[p.key], acct = this.acct[p.key], busy = this.busyOf(p.key);
      const auto = list.filter((a) => !a.pending).length >= 2 && Boolean(this.rotation?.providers?.[p.key]?.enabled);
      const resume = Boolean(this.rotation?.providers?.[p.key]?.resume?.enabled);
      const rot = [auto || resume ? staleLine() : null, auto ? rotationLine(p, list) : null, resumeLine(p)]
        .filter(Boolean).join(" · ") || null;
      const note = acct.notes[""];
      return v_flex().id(`limits-acct-section-${p.key}`).gap(4)
        .child(h_flex().h(20).items_center()
          .child(div().flex_1().font_medium().text_color(t.foreground).child("Accounts")))
        .when(Boolean(unknownLive), (el) => el.child(liveRow(p, unknownLive, list)))
        .children(list.map((a, i) => accountRow(p, a, i, list)))
        .when(Boolean(blocked), (el) => el.child(div().text_size(11).text_color(t.dim).child(blocked)))
        .when(Boolean(rot), (el) => el.child(div().text_size(11).text_color(t.dim).child(rot)))
        .when(!blocked, (el) => el.child(h_flex().gap(0).flex_wrap().items_center()
          .child(link("limits-acct-add-btn", "+ Add account", () => this.dialog({ provider: p.key, id: null, mode: "input", cmd: "add",
            title: `Add ${p.label} account` }), !busy))
          .when(p.key === "claude" && ccSwitch > 0, (el) => el.child(link("limits-acct-import", "Import from CC Switch", (cx) => this.act(cx, p.key, ["import-cc-switch"], "", (r) => {
            const skipped = (r.skipped ?? []).filter((x) => x.why !== "already stored");
            if (skipped.length) acct.errors[""] = `Not imported: ${skipped.map((x) => x.label ?? x.key).join(", ")} (no usable login)`;
          }), !busy)))))
        .when(Boolean(note), (el) => el.child(div().text_size(11).text_color(t.dim).child(note)))
        .when(Boolean(acct.errors[""]), (el) => el.child(div().text_size(11).text_color(t.blocked).child(acct.errors[""])));
    };
    // Local change: RESET CREDITS: the live login's free rate limit resets, under its Accounts section, while on.
    const resetsRow = (p) => {
      const r = feature(p.key, "resetCredits") ? this.resetsOf(p.key, p.key, this.liveWho(p.key)) : null;
      if (!r) return null;
      const n = r.available, busy = Boolean(this.busyOf(p.key));
      const mine = this.accounts[p.key].accounts.find((a) => a.live), other = this.accounts[p.key].unknownLive;
      const label = mine?.label ?? other?.email ?? "the live account";
      // The account named, so a switch before the confirm never spends another account's reset.
      const target = mine ? mine.id : other?.key ? `live:${other.key}` : "live";
      return h_flex().id(`limits-resets-${p.key}`).h(20).gap(4).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(n > 0 ? t.muted : t.dim)
          .child(n > 0 ? `Resets: ${n} available` : "No resets available"))
        .child(link(`limits-reset-btn-${p.key}`, "Use a reset…", () => this.resetDialog(p.key, target, label), n > 0 && !busy,
          n > 0 ? "Start every usage window again now, with a free reset" : null));
    };

    // Local change: SUBSCRIPTIONS TAB: the Settings dialog's tab. Per provider: its Accounts section, the live
    // account's resets, then its ACCOUNT FEATURES switches; the terms note above them.
    if (this.subs) {
      const toggle = (p, [name, label, tip]) => {
        const on = feature(p.key, name), known = Boolean(this.features);
        return h_flex().id(`limits-feature-${p.key}-${name}`).min_h(24).gap(8).items_center()
          .child(v_flex().flex_1().min_w(0)
            .child(div().text_color(t.foreground).child(label))
            .child(div().text_size(11).text_color(t.dim).child(tip)))
          .child(link(`limits-feature-${p.key}-${name}-btn`, known ? (on ? "On" : "Off") : "…", (cx) => this.setFeature(p.key, name, !on, cx), known));
      };
      const section = (p) => {
        const resets = resetsRow(p);
        return v_flex().id(`limits-subs-${p.key}`).gap(10)
          .child(h_flex().gap(8).items_center().child(icon(p, 14)).child(div().flex_1().font_semibold().text_color(t.foreground).child(p.label)))
          .child(accountsSection(p))
          .when(Boolean(resets), (el) => el.child(resets))
          .child(v_flex().id(`limits-features-${p.key}`).gap(6)
            .child(div().font_medium().text_color(t.foreground).child("Automatic"))
            .children(FEATURE_ROWS[p.key].map((row) => toggle(p, row))));
      };
      const body = v_flex().gap(18).text_size(12)
        .child(div().text_size(11.5).text_color(t.muted).child(TERMS_NOTE))
        .children(PROVIDERS.map(section));
      // The frame takes the keyboard once, so Esc closes the dialog before anything was clicked.
      if (!this.focused) { this.focused = true; this.handle.focus(); }
      return settingsFrame({ t, tab: "subscriptions", body, id: "limits-subscriptions", handle: this.handle });
    }

    // ACCOUNTS IN SYNC: the card's quick switch, with 1+ stored accounts: each one's name, its 5h and weekly use, and
    // Active or Use (the same switch as the Subscriptions tab's row). Everything else is in that tab.
    const quickAccounts = (p) => {
      const { accounts: list, unknownLive } = this.accounts[p.key], acct = this.acct[p.key], busy = this.busyOf(p.key);
      const stored = list.filter((a) => !a.pending);
      if (!stored.length) return null;
      const row = (id, label, key, live, status) => h_flex().id(`limits-quick-${id}`).h(22).gap(6).items_center()
        .child(div().w(6).h(6).flex_none().rounded(3).bg(live ? colorOf(p) : t.border))
        .child(div().flex_1().min_w(0).truncate().text_color(live ? t.foreground : t.muted).child(label))
        .child(usage(key))
        .child(statusCell(status));
      const active = () => div().text_size(11).text_color(t.muted).child("Active");
      return v_flex().id(`limits-quick-${p.key}`).gap(2)
        .child(div().font_medium().text_color(t.foreground).child("Accounts"))
        .when(Boolean(unknownLive), (el) => el.child(row("live", unknownLive?.email ?? "Current login", p.key, true, active())))
        .children(stored.map((a) => {
          const status = a.live ? active() : busy === `switch:${a.id}` ? div().text_size(11).text_color(t.dim).child("Switching…")
            : link(`limits-quick-use-${a.id}`, "Use", (cx) => this.use(p.key, a, cx), !busy);
          return v_flex().child(row(a.id, a.label, a.live ? p.key : `${p.key}@${a.id}`, a.live, status))
            .when(Boolean(acct.errors[a.id]), (el) => el.child(div().pl(12).text_size(11).text_color(t.blocked).child(acct.errors[a.id])));
        }));
    };

    // The card: the provider's windows, its accounts' quick switch, then when they were read.
    const card = (p) => {
      const s = this.state[p.key], read = s?.checkedAt ?? 0, quick = quickAccounts(p);
      const status = s?.windows?.length ? null : !s?.checkedAt ? (s?.error ? `Could not read: ${s.error}` : "Reading…") : "No limits to read.";
      return v_flex().id(`limits-card-${p.key}`).w(fitWidth(330)).p(10).gap(10).rounded(10).bg(t.popover).border_1().border_color(t.border).text_size(12)
        .on_click((_e, cx) => cx.stop_propagation())
        .child(h_flex().gap(8).items_center().child(icon(p, 14)).child(div().flex_1().font_medium().text_color(t.foreground).child(p.label)))
        .child(v_flex().id(`limits-windows-${p.key}`).gap(6)
          .children(windows(p, p.key))
          .when(Boolean(status), (el) => el.child(div().text_size(11).text_color(t.dim).child(status))))
        .when(Boolean(quick), (el) => el.child(quick))
        .child(h_flex().child(link(`limits-subs-link-${p.key}`, "Subscriptions…", () => { this.openKey = null; openSettings("subscriptions"); })))
        .when(read > 0, (el) => el.child(div().text_size(11).text_color(t.dim)
          .child(`Read ${ago(read, now)}${s?.error ? " · a read failed, retrying" : ""}`)));
    };

    const row = ({ p, rowKey, windows, tag }) => {
      const w = tightest(windows, now), id = `limits-${rowKey}`;
      const trigger = h_flex().id(id).h(ROW).gap(8).flex_none().items_center().rounded(4)
        .w(196).px(4)
        .when(this.openKey === rowKey, (el) => el.bg(t.hover))
        .hover((st) => st.bg(t.hover)).cursor_pointer().role("button")
        .accessibility_label(`${p.label}: ${Math.round(usedNow(w, now))}% of ${w.label} used`)
        .child(icon(p, 12))
        .when(Boolean(tag), (el) => el.child(div().w(18).flex_none().text_size(11).text_color(t.dim).child(tag)))
        .child(bar(p, w, 3))
        .child(div().w(30).flex_none().text_right().text_size(11).text_color(tone(usedNow(w, now)) ?? t.muted).child(`${Math.round(usedNow(w, now))}%`))
        .child(div().w(40).flex_none().text_right().text_size(11).text_color(t.dim).child(resetsIn(w, now)));
      return Popover.new(`${id}-pop`).anchor("top_left").open(this.openKey === rowKey)
        .on_open_change((open, cx) => this.toggle(rowKey, p.key, open, cx))
        .trigger(trigger).content(this.openKey === rowKey ? card(p) : div());
    };

    const rows = this.rows(sidebar);
    if (!rows.length) return div().id("limits");
    const entries = this.entries();
    if (!sidebar) {
      return h_flex().id("limits").size_full().px(8).gap(12).items_center().bg(t.chrome).text_size(11).children(entries.map(row));
    }

    const partsOf = (p) => entries.filter((e) => e.p.key === p.key).map((e) => {
      const w = tightest(e.windows, now);
      return { ...e, used: usedNow(w, now), left: chipTime(w, now), full: resetsIn(w, now) };
    });
    const chip = (p) => {
      const parts = partsOf(p);
      const usage = parts.map(({ tag, used, full }) =>
        `${tag ? `${tag} ` : ""}${Math.round(used)}%${full ? ` (resets in ${full})` : ""}`).join(", ");
      const trigger = h_flex().id(`limits-${p.key}`).h(22).px(6).gap(4).flex_none().items_center().rounded(4)
        .when(this.openKey === p.key, (el) => el.bg(t.hover))
        .hover((st) => st.bg(t.hover)).cursor_pointer().role("button")
        .accessibility_label(`${p.label}: ${usage ? `${usage} used` : "usage unavailable"}`)
        .child(icon(p, 12))
        .when(!parts.length, (el) => el.child(div().text_size(11).text_color(t.dim).child("—")))
        .children(parts.map(({ rowKey, tag, used, left }) => h_flex().id(`limits-sum-${rowKey}`).flex_none().gap(3).items_center()
          .when(Boolean(left || tag), (el) => el.child(div().text_size(10).text_color(t.dim).child(left || tag)))
          .child(div().text_size(11).text_color(tone(used) ?? t.muted).child(`${Math.round(used)}%`))));
      return Popover.new(`limits-${p.key}-pop`).anchor("bottom_right").open(this.openKey === p.key)
        .on_open_change((open, cx) => this.toggle(p.key, p.key, open, cx))
        .trigger(trigger).content(this.openKey === p.key ? card(p) : div());
    };
    // Local change: what all providers' last 30 days would cost at API list prices, at the start of the heading.
    const sum = costSum(this.costs.data?.windows?.["30d"] ?? this.costs.data);
    const costTrigger = h_flex().id("limits-cost-total").h(22).w_full().min_w(0).px(6).gap(4).items_center().rounded(4)
      .when(this.openKey === "cost", (el) => el.bg(t.hover))
      .hover((st) => st.bg(t.hover)).cursor_pointer().role("button")
      .accessibility_label(`Estimated API cost, last 30 days: ${sum ? usd(sum.total) : "unavailable"}`)
      .tooltip([`Estimated API cost · last 30 days: ${sum ? usd(sum.total) : "—"}`, ...(sum?.parts ?? []).map(([label, total]) => `${label} ${usd(total)}`)].join(" · "))
      .child(svg("mods/t3-limits/currency.svg").size(12).flex_none().text_color(t.muted))
      .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(sum ? usd(sum.total) : "—"));
    // A closed card draws nothing: its rows are built only while it is open.
    const costCard = () => {
      const month = this.costs.data?.windows?.["30d"] ?? this.costs.data;
      const missingPrices = [...new Set(PROVIDERS.flatMap(({ key: p }) => costOf(month, p)?.unpriced ?? []))];
      // Local change: per harness, its three periods; then each harness's top models of the last 30 days.
      const harnesses = PROVIDERS.map((p) => ({ p, periods: periodCosts(this.costs.data, p.key) }))
        .filter(({ periods }) => periods.some(({ cost }) => cost));
      const models = PROVIDERS.flatMap((p) => costLines(costOf(month, p.key)?.models ?? []).map(([model, cost]) => ({ p, model, cost })));
      // Local change: every harness's input, output and total tokens per period.
      const tokens = COST_WINDOWS.map(([key]) => tokensOf(costWindow(this.costs.data, key)));
      const tokenRow = (id, label, field, strong = false) => h_flex().id(`limits-cost-tokens-${id}`).gap(0).items_center().text_size(11)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).when(strong, (el) => el.font_medium()).child(label))
        .children(tokens.map((x) => cell(x ? tokenShort(x[field]) : "—", t.foreground)));
      // Local change: where each period's total sits among developers (PEERS), 24h and 7d scaled to 30 days.
      const peerTip = `${PEERS.source} · median ${tokenShort(PEERS.median)}, P90 ${tokenShort(PEERS.p90)} tokens / month · 24h and 7d scaled to 30 days`;
      const percentileRow = h_flex().id("limits-cost-tokens-percentile").gap(0).items_center().text_size(11)
        .child(div().id("limits-cost-percentile-label").flex_1().min_w(0).truncate().text_color(t.muted).tooltip(peerTip).child("Percentile"))
        .children(COST_WINDOWS.map(([key], i) => {
          const top = tokens[i] ? peerTop(tokens[i].total, PEER_DAYS[key]) : null;
          return top === null ? cell("—", t.foreground)
            : div().id(`limits-cost-percentile-${key}`).w(COST_CELL).flex_none().text_right().text_color(t.foreground)
              .tooltip(`Top ${topShare(top)}% of developers`).child(percentileShort(top));
        }));
      return v_flex().id("limits-card-cost").w(fitWidth(300)).p(10).gap(8).rounded(10).bg(t.popover).border_1().border_color(t.border).text_size(12)
        .on_click((_e, cx) => cx.stop_propagation())
        .child(h_flex().gap(8).items_center()
          .child(svg("mods/t3-limits/currency.svg").size(14).flex_none().text_color(t.foreground))
          .child(div().font_medium().text_color(t.foreground).child("Estimated API cost")))
        .child(v_flex().id("limits-cost-totals").gap(3).children(costRows()))
        .when(harnesses.length > 0, (el) => el.child(v_flex().id("limits-cost-harness").gap(3)
          .child(h_flex().gap(0).items_center().text_size(11)
            .child(div().flex_1().min_w(0).font_medium().text_color(t.foreground).child("By harness"))
            .children(COST_WINDOWS.map(([key]) => cell(key, t.dim))))
          .children(harnesses.map(({ p, periods }) => h_flex().id(`limits-cost-harness-${p.key}`).gap(0).items_center().text_size(11)
            .child(h_flex().flex_1().min_w(0).gap(6).items_center().child(icon(p, 11))
              .child(div().min_w(0).truncate().text_color(t.muted).child(p.label)))
            .children(periods.map(({ cost }) => cell(cost ? usdShort(cost.total) : "—", t.foreground)))))))
        .when(tokens.some(Boolean), (el) => el.child(v_flex().id("limits-cost-tokens").gap(3)
          .child(h_flex().gap(0).items_center().text_size(11)
            .child(div().flex_1().min_w(0).font_medium().text_color(t.foreground).child("Tokens"))
            .children(COST_WINDOWS.map(([key]) => cell(key, t.dim))))
          .child(tokenRow("input", "Input", "input"))
          .child(tokenRow("output", "Output", "output"))
          .child(tokenRow("total", "Total", "total", true))
          .child(percentileRow)))
        .when(models.length > 0, (el) => el.child(v_flex().id("limits-cost-models").gap(3)
          .child(div().text_size(11).text_color(t.dim).child("Models · last 30 days"))
          .children(models.map(({ p, model, cost }) => h_flex().gap(6).items_center().text_size(11)
            .child(icon(p, 10))
            .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(model))
            .child(div().flex_none().text_color(t.muted).child(usd(cost)))))))
        .when(missingPrices.length > 0, (el) => el.child(div().text_size(11).text_color(t.dim).child(`No price: ${missingPrices.join(", ")}`)));
    };
    const costPopover = Popover.new("limits-cost-pop").anchor("bottom_right").open(this.openKey === "cost")
      .on_open_change((open, cx) => this.toggle("cost", "cost", open, cx))
      .trigger(costTrigger).content(this.openKey === "cost" ? costCard() : div());
    const frame = v_flex().id("limits").size_full().min_h(0).bg(t.chrome).text_size(12).border_t(1).border_color(t.border);
    return frame
      .child(h_flex().id("limits-head").h(HEAD).flex_none().pl(10).pr(8).gap(2).items_center()
        .when(Boolean(sum), (el) => el.child(div().id("limits-cost-slot").min_w(0).flex_shrink(BADGE_SHRINK).child(costPopover)))
        .child(h_flex().flex_grow(1).min_w(0).gap(2).justify_end().overflow_hidden().children(rows.map(chip))));
  }
}
