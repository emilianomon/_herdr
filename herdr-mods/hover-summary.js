// Hover summaries (_herdr). Copied into herdr-spaces, herdr-tabs, herdr-menu and herdr-questions by
// bin/tab-namer-install.sh, next to the generated config.js with the _herdr path.
// Resting the pointer for 3 s (CARD AFTER 3 S) on a space row or a terminal row (herdr-spaces) or a tab (herdr-tabs)
// opens a card with ONE paragraph on what it has worked on and is working on now, written by Claude Haiku through
// bin/space-summary.py (agents' session transcripts, screens, branches). Made on hover, then cached
// (localStorage) until the fingerprint changes: a terminal finishes a turn, or terminals are added /
// removed. One run per key at a time. A terminal's summary is also shared by every mod (SHARED TERMINAL SUMMARIES), and
// the Questions cards show it without a hover (CARD SUMMARIES, fill).
// CARD NOW TEXT: under it, a hover card also tells what its working agents do now ("Now: ...", space-summary.py --now):
// an agent's own activity, or an overview for a space and an Orchestrator (makeNow).
// A terminal's card (agent row, plain terminal row, tab) shows its branch under the title (`⎇ <branch>`, from the
// HEAD file, git-head.js) and an agent's name, model and effort badges (CARD AGENT BADGES). The card holds no actions
// (RIGHT-CLICK ACTIONS): "Go to <Orchestrator tab>" (orchestratorOf), the space's links (Orchestrator provider verb
// space-info) and the open PR (shared pr-flow.branches, command pr-flow.show) are items of the right-click menus of the
// same rows and tabs (rowActions / rowActionItems below: herdr-menu, herdr-tabs). A space row's menu also lists every PR
// of the space (SPACE PRS, spacePrs below), each opening its URL.
import { div } from "gpui-kit";
import { v_flex, h_flex, Popup } from "gpui-base";
import { exec, terminals, panes, spaces, run, shared, setShared, readTextFile, writeTextFile, window as appWindow } from "herdr";
import { HERDR_DIR, HERDR_STATE } from "./config.js";
import { PROTECTED_BRANCHES, ORC_SPACES, refreshSettings, providerJson } from "./settings.js"; // INTEGRATION CONTRACT
import { runsAgent, isAgentPane, inOrchestratorHome } from "./terminal-icon.js";
import { branchOf } from "./git-head.js";
import { openPanel, isPhone, fitWidth } from "./responsive.js"; // RESPONSIVE MODES

const SCRIPT = `${HERDR_DIR}/bin/space-summary.py`;
const STORE = "hover.summaries.v3"; // v3: work done only, no state (older ones dropped)
const KEEP = 7 * 24 * 3600 * 1000; // entries unused this long are dropped
// SHARED TERMINAL SUMMARIES: localStorage is one mod's own, so a terminal's summary also goes to this shared entry,
// { <address>: { fp, text, at } }: a terminal summarized by one mod gets no second run (or other wording) in another.
const SHARED = "hover.terminal-summaries";
// CARD AGENT BADGES: { <address>: { model, model_name, effort, ultracode } } of every local agent, written by herdr-spaces
// (publishAgentInfo, its bin/agent-effort.py poll) and read by every mod's cards. herdr-tabs clears it at its start.
export const AGENT_INFO = "hover.agent-info";
const RETRY_MS = 30 * 1000; // after a failed run
// CARD SUMMARIES (fill): a Questions panel stays open for hours, so a text is written again at most this often, and
// failures in a row wait longer.
const FILL_KEEP = 10 * 60 * 1000, FILL_RETRY = [RETRY_MS, 2 * 60 * 1000, 8 * 60 * 1000, 30 * 60 * 1000];
// CARD NOW TEXT: while a card is open and an agent of it works, its Now text is written again this often; an older one than
// NOW_SHOWN is not shown any more. In memory only: it is soon out of date.
// A card under a pointer that rests for NOW_REST starts no more runs until the pointer moves.
const NOW_KEEP = 30 * 1000, NOW_SHOWN = 2 * 60 * 1000, NOW_REST = 3 * 60 * 1000;
const OPEN_MS = 3000; // CARD AFTER 3 S: a card opens only after the pointer rests this long
// POINTER GUARD (tab cards stayed stuck after the pointer left them): GPUI sends a hover exit
// only on a mouse move inside the window, so an open card also checks the pointer itself this often.
const GUARD_MS = 150;
// Half-open, as GPUI's hitbox test (the far edge pixel is outside, where exitEdge reports an exit).
const within = (p, b) => Boolean(p && b) && p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;

const isEntry = (e) => Boolean(e) && typeof e.text === "string" && Number.isFinite(e.at);

const load = () => {
  try {
    const value = JSON.parse(localStorage.getItem(STORE) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([, entry]) => entry && typeof entry.text === "string")) : {};
  } catch { return {}; }
};

// SPACE PRS: the open and merged PRs of the space rows' branches, read by bin/space-prs.py (one gh call per repo) and
// kept in Herdr's own state, <HERDR_STATE>/.session/space-prs.json = { prs: [...], read: { "<repo>:<branch>": ms } }
// (every copy, across restarts); the file is read at most every 2 s. A menu never waits on gh: opening it starts, in
// herdr-spaces (refreshSpacePrsFor), one background run for its branches not read in the last 60 s (one run at a
// time); a repo whose read failed keeps its PRs.
const PRS_FILE = `${HERDR_STATE}/.session/space-prs.json`, PRS_SCRIPT = `${HERDR_DIR}/bin/space-prs.py`;
const PRS_TTL = 60 * 1000, PRS_KEEP = 7 * 24 * 3600 * 1000, PRS_TIMEOUT = 90 * 1000;
let cachedPrs = [], cachedRead = {}, prsAt = null, prsPending = null, prsRun = null;
const prsTried = new Map(); // "<repo>:<branch>" -> when this copy last asked gh for it (a failed read waits 60 s too)
const prKey = (pr) => `${String(pr?.repo ?? "").toLowerCase()}:${pr?.branch}`;
function parsePrs(text) {
  try {
    const value = JSON.parse(text);
    const read = value?.read && typeof value.read === "object" && !Array.isArray(value.read) ? value.read : {};
    return { prs: Array.isArray(value?.prs) ? value.prs : [], read };
  } catch { return { prs: [], read: {} }; }
}
async function readCachedPrs() {
  if (prsPending) return prsPending;
  if (prsAt !== null && Date.now() - prsAt < 2000) return;
  prsPending = (async () => {
    ({ prs: cachedPrs, read: cachedRead } = parsePrs(await readTextFile(PRS_FILE).catch(() => null)));
    prsAt = Date.now();
  })();
  try { await prsPending; } finally { prsPending = null; }
}
// The PRs of the `keys` just read replace theirs in the file; keys not read for 7 days go. Compare-and-set: another
// copy's write meanwhile is read and merged once more.
async function savePrs(keys, prs, at) {
  for (let tries = 0; tries < 2; tries++) {
    const text = await readTextFile(PRS_FILE).catch(() => null);
    const disk = parsePrs(text);
    const read = Object.fromEntries(Object.entries(disk.read).filter(([key, when]) => !keys.has(key) && at - Number(when) < PRS_KEEP));
    for (const key of keys) read[key] = at;
    const next = { prs: [...disk.prs.filter((pr) => read[prKey(pr)] && !keys.has(prKey(pr))), ...prs.filter((pr) => keys.has(prKey(pr)))], read };
    try {
      await writeTextFile(PRS_FILE, JSON.stringify(next), text);
      ({ prs: cachedPrs, read: cachedRead } = next);
      prsAt = Date.now();
      return;
    } catch { /* written meanwhile: read and merge again */ }
  }
}
function refreshSpacePrs(branches) {
  if (prsRun) return;
  const now = Date.now();
  const recent = (at) => Number.isFinite(at) && now - at < PRS_TTL;
  for (const [key, at] of prsTried) if (!recent(at)) prsTried.delete(key);
  const due = [...branches].filter((key) => !recent(Number(cachedRead[key])) && !recent(prsTried.get(key)));
  if (!due.length) return;
  for (const key of due) prsTried.set(key, now);
  const list = due.map((key) => ({ repo: key.slice(0, key.indexOf(":")), branch: key.slice(key.indexOf(":") + 1) }));
  prsRun = (async () => {
    const r = await exec("python3", [PRS_SCRIPT, "--branches", JSON.stringify(list), "--accounts", JSON.stringify(shared("pr-flow.accounts") ?? {})],
      { timeout: PRS_TIMEOUT }).catch(() => null);
    let out = null;
    try { out = r?.code === 0 ? JSON.parse(r.stdout) : null; } catch { /* no answer */ }
    if (!Array.isArray(out?.prs)) return;
    const failed = new Set(Array.isArray(out.failed) ? out.failed : []);
    const keys = new Set(list.filter((b) => !failed.has(b.repo)).map(prKey));
    if (keys.size) await savePrs(keys, out.prs, Date.now());
  })().catch((e) => console.log(`hover-summary: space PRs read failed: ${e}`)).finally(() => { prsRun = null; });
}

// SPACE LINKS: the links the Orchestrator provider gives for a space (`space-info --space <name>` -> { links:
// [{ title, url, kind }] }), cached per space name and never waited on: the first ask of a space starts the read and
// gives none, a cached answer is used at once and read again in the background once older than 60 s. No folder: none.
const LINKS_TTL = 60 * 1000;
const spaceLinks = new Map(); // space name -> { links, at }
const linksReads = new Map(); // space name -> its provider read in flight
function fetchLinks(name) {
  let read = linksReads.get(name);
  if (read) return read;
  read = providerJson(["space-info", "--space", name], null, 10000).then((info) => {
    const old = spaceLinks.get(name);
    if (info === null && old) return old.links;
    const links = (Array.isArray(info?.links) ? info.links : [])
      .filter((l) => typeof l?.title === "string" && l.title.trim() && /^https:\/\/[^\s]+$/i.test(String(l.url ?? "")))
      .map((l) => ({ title: l.title.trim(), url: String(l.url), kind: typeof l.kind === "string" ? l.kind : "" }));
    spaceLinks.set(name, { links, at: Date.now() });
    return links;
  }).finally(() => linksReads.delete(name));
  linksReads.set(name, read);
  return read;
}
async function linksOf(name) {
  if (!name) return [];
  const hit = spaceLinks.get(name);
  if (!hit || Date.now() - hit.at >= LINKS_TTL) fetchLinks(name).catch(() => {});
  return hit ? hit.links : [];
}

// The terminals whose branches a row stands for: the terminal itself, or, for an Orchestrator (folder in the Settings
// Orchestrator folder), its live hc children (in the row's space only, when the space is not an Orchestrator space).
function workTerminals(address, spaceId, snapshot) {
  const ps = snapshot.panes;
  const cwd = snapshot.byTerminal.get(address)?.cwd?.replace(/\/+$/, "");
  if (!cwd) return [];
  if (!inOrchestratorHome(cwd)) return [address];
  const byAddress = snapshot.byAddress;
  const space = snapshot.bySpace.get(spaceId);
  const tabs = space && !isOrcSpace(space) ? new Set((space.tabs ?? []).map((tab) => tab.id)) : null;
  return ps.filter((p) => {
    if (!p.terminal || !p.cwd || inOrchestratorHome(p.cwd) || (tabs && !tabs.has(p.tab))) return false;
    const seen = new Set([p.terminal]);
    let parent = byAddress.get(p.terminal)?.parent;
    while (parent && !seen.has(parent)) {
      if (parent === address) return true;
      seen.add(parent);
      parent = byAddress.get(parent)?.parent;
    }
    return false;
  }).map((p) => p.terminal);
}

function workAddresses(key, addresses, context = {}, snapshot = sidebarSnapshot()) {
  const source = context.terminals ?? (key.startsWith("agent:") ? [key.slice(6)] : addresses);
  return [...new Set(source.flatMap((a) => workTerminals(a, context.spaceId, snapshot)))];
}

function openUrl(url) {
  const platform = appWindow()?.platform;
  const [command, args] = platform === "windows" ? ["explorer.exe", [url]] : platform === "linux" ? ["xdg-open", [url]] : ["open", [url]];
  exec(command, args).catch(() => {});
}

function exitEdge(from, to, bounds) {
  if (!from || !bounds) return null;
  const dx = to.x - from.x, dy = to.y - from.y;
  const edges = [];
  if (dx > 0 && to.x >= bounds.x + bounds.width) edges.push(["right", (bounds.x + bounds.width - from.x) / dx]);
  if (dx < 0 && to.x <= bounds.x) edges.push(["left", (bounds.x - from.x) / dx]);
  if (dy > 0 && to.y >= bounds.y + bounds.height) edges.push(["bottom", (bounds.y + bounds.height - from.y) / dy]);
  if (dy < 0 && to.y <= bounds.y) edges.push(["top", (bounds.y - from.y) / dy]);
  return edges.filter(([, at]) => at >= 0 && at <= 1).sort((a, b) => a[1] - b[1])[0]?.[0] ?? null;
}

// Fingerprint of a set of terminals: address and turn count of each (a status change alone adds no work).
function fingerprint(addresses, byAddress = new Map(terminals().map(t => [t.address, t]))) {
  return JSON.stringify([...addresses].sort().map((a) => {
    const t = byAddress.get(a);
    return [a, t?.turn ?? null];
  }));
}

// CARD NOW TEXT: the agents of a card that work now (the sidebar's spinner status), as "<address>:<turn>": a space's own
// terminals, or a terminal and its live hc descendants (an Orchestrator's agents), as bin/space-summary.py --now reads them.
function workingNow(key) {
  const live = terminals().filter((x) => (!x.state || x.state === "live") && !x.address.includes("/"));
  const space = key.startsWith("space:") ? spaces().find((s) => s.id === key.slice(6)) : null;
  const wanted = new Set(space ? spaceTerminals(space) : key.startsWith("agent:") ? [key.slice(6)] : []);
  if (!space) for (const address of wanted) for (const x of live) if (x.parent === address) wanted.add(x.address); // a Set's loop visits what it adds
  return live.filter((x) => x.status === "working" && wanted.has(x.address)).map((x) => `${x.address}:${x.turn ?? 0}`);
}

// A-Z, case-insensitive, digit runs by value ("acme2" before "acme10"). Herdr's localeCompare
// compares character codes only, so it is not used.
export function naturalCompare(x, y) {
  const parts = (s) => (s ?? "").toLowerCase().match(/\d+|\D+/g) ?? [];
  const a = parts(x), b = parts(y);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    const na = /^\d/.test(a[i]), nb = /^\d/.test(b[i]);
    if (na && nb && Number(a[i]) !== Number(b[i])) return Number(a[i]) - Number(b[i]);
    return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

// The live terminals shown in a space's tabs.
export function spaceTerminals(space, ps = panes()) {
  const tabs = new Set((space.tabs ?? []).map((t) => t.id));
  return ps.filter((p) => tabs.has(p.tab) && p.terminal).map((p) => p.terminal);
}

// An Orchestrator space (Settings: the Orchestrator folder's name and the provider's orchestratorSpaces): it gets no
// aliases or "Go to" item.
const isOrcSpace = (space) => ORC_SPACES.includes(String(space?.name ?? "").toLowerCase());
// A home Orchestrator tab: holding an agent in the Settings Orchestrator folder. In another space it is a real tab there
// and the target of the right-click "Go to" item.
const isHomeOrcTab = (tab, ps = panes()) => ps.some((p) => p.tab === tab?.id && isAgentPane(p) && inOrchestratorHome(p.cwd));

// The sidebar data read once per render: lookups by address, pane, tab and space, live hc children, and the Orchestrator
// candidates (an Orchestrator tab: a home Orchestrator tab with a live agent, or a tab with a terminal that has live hc
// children). orchestratorOf / orchestratorsOf below read it.
export function sidebarSnapshot(all = spaces(), ps = panes(), ts = terminals()) {
  refreshSettings();
  const snapshot = { spaces: all, panes: ps, terminals: ts, byAddress: new Map(), byPane: new Map(),
    byTerminal: new Map(), byTab: new Map(), tabSpace: new Map(), bySpace: new Map(),
    panesByTab: new Map(), children: new Map(), candidates: [], orcByTerminal: new Map(), connections: new Map() };
  for (const terminal of ts) {
    snapshot.byAddress.set(terminal.address, terminal);
    if (terminal.state === "live" && terminal.parent) {
      if (!snapshot.children.has(terminal.parent)) snapshot.children.set(terminal.parent, []);
      snapshot.children.get(terminal.parent).push(terminal);
    }
  }
  for (const pane of ps) {
    snapshot.byPane.set(pane.pane, pane);
    if (!snapshot.byTerminal.has(pane.terminal)) snapshot.byTerminal.set(pane.terminal, pane);
    if (!snapshot.panesByTab.has(pane.tab)) snapshot.panesByTab.set(pane.tab, []);
    snapshot.panesByTab.get(pane.tab).push(pane);
  }
  for (const space of all) {
    snapshot.bySpace.set(space.id, space);
    for (const tab of space.tabs ?? []) {
      snapshot.byTab.set(tab.id, tab);
      snapshot.tabSpace.set(tab.id, space);
      const mine = snapshot.panesByTab.get(tab.id) ?? [];
      if (space.machine) continue;
      // An Orchestrator tab (ORCHESTRATOR BY CHILDREN): a home Orchestrator tab with a live agent, or a tab with a
      // terminal that has live hc children; the row's pane: that agent, else the first terminal with children.
      const live = (p) => snapshot.byAddress.get(p.terminal)?.state === "live";
      const home = isHomeOrcTab(tab, mine) ? mine.find(p => isAgentPane(p) && live(p) && !p.terminal.includes("/")) : null;
      const pane = home ?? mine.find(p => p.terminal && !p.terminal.includes("/") && live(p) && snapshot.children.has(p.terminal));
      if (!pane) continue;
      const candidate = { id: tab.id, pane: pane.pane, terminal: pane.terminal, name: tab.name, program: pane.program, status: pane.status ?? tab.status };
      snapshot.candidates.push(candidate);
      for (const p of mine) if (p.terminal) snapshot.orcByTerminal.set(p.terminal, candidate);
    }
  }
  return snapshot;
}

function connectedOrchestrators(spaceId, snapshot) {
  if (snapshot.connections.has(spaceId)) return snapshot.connections.get(spaceId);
  const space = snapshot.bySpace.get(spaceId);
  if (!space || space.machine || isOrcSpace(space)) return [];
  // The space's own tabs are real tabs there: a terminal with children in it gets no alias; only a home Orchestrator
  // tab there gets the "Go to" item (orchestratorOf).
  // Votes are tallied first; only the candidates that got one are copied (the Spaces list asks this for every space on
  // every render).
  const outside = (c) => c && snapshot.tabSpace.get(c.id)?.id !== spaceId;
  const votes = new Map(), primary = new Map();
  const addresses = new Set((space.tabs ?? []).flatMap(tab => (snapshot.panesByTab.get(tab.id) ?? []).map(p => p.terminal)).filter(Boolean));
  for (const address of addresses) {
    const visited = new Set([address]), found = new Set();
    let parent = snapshot.byAddress.get(address)?.parent;
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      const candidate = snapshot.orcByTerminal.get(parent);
      if (outside(candidate) && !found.has(candidate.id)) {
        votes.set(candidate.id, (votes.get(candidate.id) ?? 0) + 1);
        if (!found.size) primary.set(candidate.id, (primary.get(candidate.id) ?? 0) + 1);
        found.add(candidate.id);
      }
      parent = snapshot.byAddress.get(parent)?.parent;
    }
  }
  const candidates = snapshot.candidates
    .filter(c => outside(c) && votes.has(c.id))
    .map(c => ({ ...c, votes: votes.get(c.id) ?? 0, primaryVotes: primary.get(c.id) ?? 0 }));
  snapshot.connections.set(spaceId, candidates);
  return candidates;
}

// The alias tabs of a space: its single Orchestrator (orchestratorOf) when it lives in another space, none when its own
// tab is in the space.
export function orchestratorsOf(spaceId, snapshot = sidebarSnapshot()) {
  const orc = orchestratorOf(spaceId, snapshot);
  return orc && snapshot.tabSpace.get(orc.id)?.id !== spaceId ? [orc] : [];
}

// The single Orchestrator of a space: { id, pane, terminal, name, program, status } or null.
// 1. a home Orchestrator tab inside the space itself;
// 2. else the Orchestrator most of the space's terminals report to first (hc parent chain).
// None for a remote space or an Orchestrator space.
export function orchestratorOf(spaceId, snapshot = sidebarSnapshot()) {
  // One answer per space and snapshot (the Spaces list asks for every task space on every render).
  snapshot.orcOf ??= new Map();
  if (snapshot.orcOf.has(spaceId)) return snapshot.orcOf.get(spaceId);
  const found = findOrchestrator(spaceId, snapshot);
  snapshot.orcOf.set(spaceId, found);
  return found;
}

function findOrchestrator(spaceId, snapshot) {
  const space = snapshot.bySpace.get(spaceId);
  if (!space || space.machine || isOrcSpace(space)) return null;
  // The space's own candidates, grouped once per snapshot.
  if (!snapshot.candidatesBySpace) {
    snapshot.candidatesBySpace = new Map();
    for (const c of snapshot.candidates) {
      const id = snapshot.tabSpace.get(c.id)?.id;
      if (!snapshot.candidatesBySpace.has(id)) snapshot.candidatesBySpace.set(id, []);
      snapshot.candidatesBySpace.get(id).push(c);
    }
  }
  const own = (snapshot.candidatesBySpace.get(spaceId) ?? [])
    .find(c => isHomeOrcTab(snapshot.byTab.get(c.id), snapshot.panesByTab.get(c.id) ?? []));
  if (own) return own;
  const candidates = connectedOrchestrators(spaceId, snapshot);
  return candidates.filter(c => c.primaryVotes > 0).sort((a, b) => b.primaryVotes - a.primaryVotes)[0] ?? null;
}

export function openOrchestratorShortcut(spaceId, tabId) {
  const candidate = orchestratorsOf(spaceId).find((c) => c.id === tabId);
  if (!candidate) return;
  setShared("herdr-tabs.open-alias", { space: spaceId, id: candidate.id, terminal: candidate.terminal });
  run("herdr-tabs.open-alias");
}

// The GitHub "owner/repo" of a folder's origin, lowercase; cached per folder.
const REPO_TTL = 5 * 60 * 1000, REPO_MISS_TTL = 30 * 1000; // a miss (no origin, failed git) is asked again sooner
const repoRequests = new Map();
const repos = new Map(); // folder -> { repo, at }
async function repoOf(cwd) {
  const hit = repos.get(cwd);
  if (hit && Date.now() - hit.at < (hit.repo ? REPO_TTL : REPO_MISS_TTL)) return hit.repo;
  if (repoRequests.has(cwd)) return repoRequests.get(cwd);
  const pending = (async () => {
    const r = await exec("git", ["--no-optional-locks", "remote", "get-url", "origin"], { cwd }).catch(() => null);
    const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(r?.code === 0 ? r.stdout : "").trim());
    const repo = m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
    repos.set(cwd, { repo, at: Date.now() });
    return repo;
  })();
  repoRequests.set(cwd, pending);
  try { return await pending; } finally { repoRequests.delete(cwd); }
}

// Opens the PR panel (side panel, tab "pr") on the details of the PR at `url`.
function showPr(url) {
  setShared("pr-flow.show", { url, at: Date.now() });
  run("pr-flow.show");
  openPanel("pr"); // RESPONSIVE MODES: the panel (phone: the panel region)
}

// A folder's GitHub repo and branch (HEAD read fresh).
async function locate(cwd) {
  const repo = await repoOf(cwd);
  const branch = await branchOf(cwd, true).catch(() => null);
  return { branch, repo, cwd };
}

// RIGHT-CLICK ACTIONS: what a row's or tab's right-click menu offers, read once when the menu
// opens. `key`: "space:<id>" or "agent:<terminal>", `spaceId`: the row's space, `context`: { terminals, spaceId } overrides (workAddresses).
// { orc: the space's Orchestrator tab (not on the Orchestrator's own row), links: the space's links (SPACE LINKS),
// pr: the open PR of an agent row's repo + branch, prs: a space row's PRs (SPACE PRS) }.
export async function rowActions(key, spaceId, context = {}) {
  const snapshot = sidebarSnapshot();
  const orc = rowOrc(key, spaceId, snapshot);
  const space = snapshot.bySpace.get(spaceId ?? context.spaceId);
  const own = key.startsWith("agent:") ? key.slice(6) : null;
  const addresses = workAddresses(key, space ? spaceTerminals(space, snapshot.panes) : [], { spaceId, ...context }, snapshot);
  const [at, , links] = await Promise.all([
    locateAll([...addresses, ...(own ? [own] : [])], snapshot),
    readCachedPrs(),
    space && !space.machine && !isOrcSpace(space) ? linksOf(space.name).catch(() => []) : [],
  ]);
  const branches = workBranches(addresses, at);
  const mine = own ? at(own) : null;
  const prs = shared("pr-flow.branches");
  const listed = mine?.repo && mine.branch && Array.isArray(prs) ? prs.find((x) => x.repo === mine.repo && x.branch === mine.branch) : null;
  const pr = listed?.url ? { url: listed.url, number: listed.number, title: listed.title ?? "" } : null;
  return { orc, links, pr, prs: key.startsWith("space:") ? spacePrs(branches, prs) : [] };
}

// SPACE PRS: herdr-spaces starts the background read as it opens a space row's menu. The menu is a popup whose pending
// calls Herdr cancels when it closes; the Spaces list stays, so the read ends and the next menu shows its PRs.
export async function refreshSpacePrsFor(spaceId) {
  const snapshot = sidebarSnapshot();
  const space = snapshot.bySpace.get(spaceId);
  if (!space || space.machine) return;
  const addresses = workAddresses(`space:${spaceId}`, spaceTerminals(space, snapshot.panes), { spaceId }, snapshot);
  const [at] = await Promise.all([locateAll(addresses, snapshot), readCachedPrs()]);
  refreshSpacePrs(workBranches(addresses, at));
}

// The repo and branch of each terminal's folder: at(address) -> { repo, branch, cwd } | null. A terminal whose folder
// changed during the reads is left out (its old branch is not its branch any more).
async function locateAll(addresses, snapshot) {
  const cwdOf = new Map();
  for (const a of new Set(addresses)) {
    const cwd = snapshot.byTerminal.get(a)?.cwd;
    if (cwd) cwdOf.set(a, cwd);
  }
  const reads = [...new Set(cwdOf.values())].map(async (cwd) => [cwd, await locate(cwd).catch(() => null)]);
  const where = new Map(await Promise.all(reads));
  const now = new Map(panes().map((p) => [p.terminal, p.cwd]));
  return (a) => (cwdOf.has(a) && now.get(a) === cwdOf.get(a) ? where.get(cwdOf.get(a)) : null);
}

// "<repo>:<branch>" of the work terminals; a protected branch, a detached HEAD or the Orchestrator home has no work PR.
function workBranches(addresses, at) {
  const branches = new Set(), protectedBranches = new Set(PROTECTED_BRANCHES);
  for (const address of addresses) {
    const w = at(address);
    if (!w?.repo || !w.branch || w.branch.startsWith("detached ") || inOrchestratorHome(w.cwd)) continue;
    if (!protectedBranches.has(w.branch)) branches.add(`${w.repo}:${w.branch}`);
  }
  return branches;
}

const SPACE_PR_MAX = 5; // the menu does not scroll: at most this many PR items (open ones first, then the newest)
const GITHUB_PR = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?$/i;

// SPACE PRS: every PR of a space row, for its right-click menu: the open PRs of its terminals'
// repo + branch (shared pr-flow.branches) and the open and merged PRs read for them (SPACE PRS cache). One per URL,
// by repo, then number. Only github.com PR links. A protected branch brings no PR; at most SPACE_PR_MAX items, open PRs
// first, then the newest.
function spacePrs(branches, live) {
  const found = new Map();
  const add = (pr, open = pr?.state === "OPEN") => {
    const m = GITHUB_PR.exec(String(pr?.url ?? ""));
    if (!m || found.has(m[0].toLowerCase().replace(/\/$/, ""))) return;
    found.set(m[0].toLowerCase().replace(/\/$/, ""), { url: m[0].replace(/\/$/, ""), repo: `${m[1]}/${m[2]}`.toLowerCase(), number: Number(m[3]),
      title: typeof pr.title === "string" ? pr.title : "", open });
  };
  const onBranch = (pr) => branches.has(`${String(pr?.repo ?? "").toLowerCase()}:${pr?.branch}`);
  for (const pr of Array.isArray(live) ? live : []) if (onBranch(pr)) add(pr, true);
  for (const pr of cachedPrs) if (onBranch(pr)) add(pr);
  const kept = new Set([...found.values()].sort((a, b) => b.open - a.open || b.number - a.number).slice(0, SPACE_PR_MAX));
  return [...kept].sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
}

// The Orchestrator part of rowActions, read at once (no git or file reads): a menu whose other actions are slow still
// offers it.
export function rowOrc(key, spaceId, snapshot = sidebarSnapshot()) {
  const found = spaceId ? orchestratorOf(spaceId, snapshot) : null;
  return found && key !== `agent:${found.terminal}` ? { spaceId, pane: found.pane, name: found.name } : null;
}

// The menu items of rowActions' result: { key, label, icon (svg path), run }. The Orchestrator is looked up again at the
// click (the menu may be older than a closed or renamed Orchestrator tab).
export function rowActionItems(actions) {
  if (!actions) return [];
  const { orc, links = [], pr, prs = [] } = actions;
  const items = [];
  if (orc) items.push({ key: "orc", label: `Go to ${orc.name}`, icon: "mods/herdr-tabs/crown.svg",
    run: () => { const now = orchestratorOf(orc.spaceId); if (now) run("pane.focus", { pane: now.pane }); } });
  links.forEach((link, i) => items.push({ key: `link-${i}`, label: link.title,
    icon: "mods/herdr-tabs/link.svg", run: () => openUrl(link.url) }));
  if (pr) items.push({ key: "pr", label: `Open PR #${pr.number}`, icon: "mods/herdr-tabs/rocket.svg", run: () => showPr(pr.url) });
  // SPACE PRS: a space row's PRs, each opening its GitHub page in the default browser.
  const several = new Set(prs.map((x) => x.repo)).size > 1;
  prs.forEach((x, i) => items.push({ key: `pr-${i}`,
    label: `${several ? `${x.repo.split("/").pop()} · ` : ""}${x.title ? `#${x.number} · ${x.title}` : `PR #${x.number}`}`,
    icon: "mods/herdr-tabs/rocket.svg", run: () => openUrl(x.url) }));
  return items;
}

const ago = (ms) => {
  const m = Math.round(ms / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

export class HoverSummaries {
  // `badges(t, id, name, info)`: the badges of an agent's card (agent-rows.js cardBadges, which only the mods that open
  // cards have).
  constructor({ badges = null } = {}) {
    this.badges = badges;
    this.cache = load(); // key -> { fp, text, at }
    this.busy = new Set();
    this.errors = {}; // key -> last error (not stored)
    this.where = {}; // terminal -> { branch, repo } of its folder, read on hover
    this.locating = new Map();
    this.locationReads = new Map();
    this.hover = null;
    this.failed = {}; // key -> { n, at }: failed runs in a row, the last one's time
    this.now = {}; // CARD NOW TEXT: key -> { text, at, of: the workingNow agents it tells about, late: all their turns had ended before it did }
    this.nowFailed = {}; // key -> { n, at }: failed Now runs in a row, the last one's time
    this.nowBusy = new Set();
    this.closed = false;
    this.visible = new Set();
    const now = Date.now();
    for (const [k, v] of Object.entries(this.cache)) if (now - (v.at ?? 0) > KEEP) delete this.cache[k];
  }

  save() {
    const entries = Object.entries(this.cache).filter(([, value]) => Date.now() - value.at <= KEEP).sort((a, b) => b[1].at - a[1].at);
    this.cache = Object.fromEntries(entries.slice(0, 512));
    try { localStorage.setItem(STORE, JSON.stringify(this.cache)); } catch {}
  }

  cancelHoverTimer(state) {
    state.timer?.cancel();
    state.timer = null;
    state.guarded = false; // a close the POINTER GUARD started
    state.version++;
  }

  hoverTimer(state, delay, action, cx) {
    this.cancelHoverTimer(state);
    const version = state.version;
    state.timer = cx.timer.after(delay, (cx) => {
      if (this.hover !== state || state.version !== version) return;
      state.timer = null;
      action(cx);
      cx.notify();
    });
  }

  begin(snapshot) {
    this.visible.clear();
    this.phone = isPhone(); // read once per render, not per row
    const addresses = snapshot.byAddress;
    for (const address of Object.keys(this.where)) if (!addresses.has(address)) delete this.where[address];
    const cwds = new Set(snapshot.panes.map(p => p.cwd));
    for (const cwd of repos.keys()) if (!cwds.has(cwd)) repos.delete(cwd);
  }

  end() {
    if (this.hover && !this.visible.has(this.hover.id)) this.clearHover();
  }

  clearHover() {
    if (this.hover) {
      this.cancelHoverTimer(this.hover);
      this.hover.refresh?.cancel();
      this.hover.guard?.cancel();
    }
    this.hover = null;
  }

  close() {
    this.closed = true;
    this.clearHover();
    this.locating.clear();
  }

  terminalCard(id, row, card, anchor, request, spaceCard = false, full) {
    const refresh = (state, cx, first = false) => {
      if (this.closed || this.hover !== state || !state.open) return;
      (state.request ?? request)?.(cx, !first);
      state.refresh?.cancel();
      state.refresh = cx.timer.after(2000, next => refresh(state, next));
    };
    const close = state => { state.open = false; state.refresh?.cancel(); state.guard?.cancel(); state.guard = null; };
    const delay = spaceCard ? 700 : 500;
    // POINTER GUARD: while the card is open, a pointer outside both the trigger and the card starts the normal close,
    // also when the hover exit never came; an inactive Herdr window closes it at once. A trigger or card with no
    // bounds read yet (no move on it) keeps its hover flag.
    const guard = (state, cx) => {
      state.guard?.cancel();
      state.guard = cx.timer.after(GUARD_MS, next => {
        state.guard = null;
        if (this.closed || this.hover !== state || !state.open) return;
        if (appWindow()?.active === false) { close(state); this.cancelHoverTimer(state); next.notify(); return; }
        let p = null;
        try { p = window.mouse_position(); } catch {}
        if (p && (p.x !== state.last?.x || p.y !== state.last?.y)) { state.last = { x: p.x, y: p.y }; state.movedAt = Date.now(); }
        // No reading: the hover flags decide, as before.
        const onTrigger = p && state.bounds ? within(p, state.bounds) : state.trigger;
        const onCard = p && state.cardBounds ? within(p, state.cardBounds) : state.card;
        if (!p || onTrigger || onCard) {
          // Back on the trigger or card after the guard's own close started: GPUI still counts the element whose exit
          // was lost as hovered, so no enter event comes; the guard cancels its close itself.
          if (p && state.guarded && state.timer) {
            this.cancelHoverTimer(state);
            state.trigger = Boolean(onTrigger);
            state.card = Boolean(onCard);
          }
        } else if (!state.timer) {
          state.trigger = state.card = false;
          this.hoverTimer(state, delay, () => close(state), next);
          state.guarded = true;
        }
        guard(state, next);
      });
    };
    const trigger = div().id(`${id}-trigger`).when(full, el => el.w_full())
      .on_mouse_move(event => {
        if (this.hover?.id !== id) return;
        this.hover.bounds = event.bounds;
        this.hover.position = event.position;
      })
      .on_hover((on, cx) => {
        if (on) {
          if (this.hover?.id !== id) {
            this.clearHover();
            this.hover = { id, open: false, trigger: false, card: false, version: 0 };
          }
          const state = this.hover;
          state.trigger = true;
          this.cancelHoverTimer(state);
          // An inactive window opens no card (POINTER GUARD would close it at its first tick).
          if (!state.open) this.hoverTimer(state, OPEN_MS, next => {
            if (appWindow()?.active === false) return;
            state.open = true; state.movedAt = Date.now(); refresh(state, next, true); guard(state, next);
          }, cx);
          cx.notify();
        } else {
          const state = this.hover;
          if (state?.id !== id) return;
          state.trigger = false;
          this.cancelHoverTimer(state);
          if (!state.open || state.card) return;
          const edge = spaceCard ? null : exitEdge(state.position, window.mouse_position(), state.bounds);
          if (spaceCard || edge === (anchor.startsWith("top") ? "bottom" : "right")) {
            this.hoverTimer(state, delay, () => close(state), cx);
          } else {
            close(state);
            cx.notify();
          }
        }
      }).child(row);
    return Popup.new(`${id}-hover`, trigger).anchor(anchor)
      .when(this.hover?.id === id && this.hover.open, el => el.content(div().id(`${id}-surface`)
        .on_mouse_move(event => { if (this.hover?.id === id) this.hover.cardBounds = event.bounds; })
        .on_hover((on, cx) => {
          const state = this.hover;
          if (state?.id !== id) return;
          state.card = on;
          this.cancelHoverTimer(state);
          if (!on && !state.trigger) this.hoverTimer(state, delay, () => close(state), cx);
        }).child(card())));
  }

  // On hover: start a run when the cached text is missing or stale. `args`: the script's arguments.
  want(key, addresses, args, cx, refresh = false) {
    if (this.closed) return;
    const snapshot = sidebarSnapshot();
    // The branch line only: a terminal card's own folder (the actions are read by the right-click menus, rowActions).
    this.locateMany(new Set(key.startsWith("agent:") ? [key.slice(6)] : []), cx, refresh === true, snapshot);
    this.make(key, addresses, args, cx, snapshot.byAddress);
    // A newly opened card tries again 30 s after a failure, however many came before.
    if (refresh !== true && this.nowFailed[key]) this.nowFailed[key].n = 1;
    this.makeNow(key, args, cx);
  }

  // CARD NOW TEXT: one run of bin/space-summary.py --now for an open hover card, while one of its agents works and the
  // text is missing or NOW_KEEP old, also inside one long turn; at most two at a time, apart from the summary runs.
  // Failures in a row wait longer (FILL_RETRY); a resting pointer (NOW_REST) starts none.
  makeNow(key, args, cx) {
    const failed = this.nowFailed[key];
    if (this.nowBusy.has(key) || this.nowBusy.size >= 2 || this.pointerRests()
      || (failed && Date.now() < failed.at + FILL_RETRY[Math.min(failed.n, FILL_RETRY.length) - 1])) return;
    const of = workingNow(key), old = this.nowEntry(key, of);
    if (!of.length || (old && Date.now() - old.at < NOW_KEEP)) return;
    // Turns shorter than a run: its text came too late to show, so the next run waits too.
    if (this.now[key]?.late && Date.now() - this.now[key].at < NOW_KEEP) return;
    this.nowBusy.add(key);
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", [SCRIPT, "--now", ...args]);
        if (r.code !== 0) throw new Error(`exit ${r.code}`);
        for (const [k, v] of Object.entries(this.now)) if (Date.now() - v.at >= NOW_SHOWN) delete this.now[k];
        const working = workingNow(key);
        this.now[key] = { text: r.stdout.trim(), at: Date.now(), of, // empty: its work ended meanwhile
          late: !working.some((x) => of.includes(x)) };
        delete this.nowFailed[key];
      } catch { this.nowFailed[key] = { n: (this.nowFailed[key]?.n ?? 0) + 1, at: Date.now() }; }
      finally {
        this.nowBusy.delete(key);
        if (!this.closed) cx.notify();
      }
    });
    cx.notify();
  }

  // The Now text of a card while at least one agent it tells about is still in the same turn (`working`: workingNow).
  nowEntry(key, working) {
    const now = this.now[key];
    return now?.of.some((x) => working.includes(x)) ? now : null;
  }

  pointerRests() {
    return Date.now() - (this.hover?.movedAt ?? Date.now()) >= NOW_REST;
  }

  // What a card shows after "Now: ": null when none of its agents works, else { text, at, dim }.
  nowText(key) {
    const working = workingNow(key);
    if (!working.length) return null;
    const now = this.nowEntry(key, working);
    if (now && Date.now() - now.at < NOW_SHOWN) return now.text ? { text: now.text, at: now.at, dim: false } : null;
    if (!this.nowBusy.has(key)) {
      if (this.nowFailed[key]) return { text: "not available", at: 0, dim: true };
      if (this.pointerRests()) return null; // no run is due until the pointer moves
    }
    return { text: "Summarizing…", at: 0, dim: true };
  }

  // The newest summary of a key: this mod's own or, for a terminal, the shared one.
  entry(key) {
    const own = this.cache[key];
    const other = key.startsWith("agent:") ? shared(SHARED)?.[key.slice(6)] : null;
    return isEntry(other) && !(own?.at >= other.at) ? other : own;
  }

  // SHARED TERMINAL SUMMARIES: entries of closed terminals and those older than KEEP go at each write.
  share(address, entry) {
    const live = new Set(terminals().filter((x) => !x.state || x.state === "live").map((x) => x.address));
    const kept = Object.entries(shared(SHARED) ?? {}).filter(([a, e]) => live.has(a) && isEntry(e) && Date.now() - e.at <= KEEP);
    setShared(SHARED, { ...Object.fromEntries(kept), [address]: entry });
  }

  // CARD SUMMARIES: the summaries of `addresses` (the Questions cards, in order) without a hover: missing ones, and those
  // older than FILL_KEEP whose terminal finished a turn since. `done(cx)` runs after each run, to start the next ones.
  fill(addresses, cx, done) {
    if (this.closed) return;
    const byAddress = new Map(terminals().map((x) => [x.address, x]));
    for (const address of addresses) {
      if (!byAddress.has(address) || address.includes("/")) continue; // gone, or on another machine
      const key = `agent:${address}`, entry = this.entry(key), failed = this.failed[key];
      if (entry && Date.now() - entry.at < FILL_KEEP) continue;
      if (failed && Date.now() < failed.at + FILL_RETRY[Math.min(failed.n, FILL_RETRY.length) - 1]) continue;
      this.make(key, [address], ["--terminal", address], cx, byAddress, { card: true, done });
    }
  }

  // What a Questions card shows of a terminal: { text, error }, both empty while its first run is due or running.
  terminalSummary(address) {
    const key = `agent:${address}`;
    return { text: this.entry(key)?.text ?? "", error: this.errors[key] ?? "" };
  }

  // One run of bin/space-summary.py, when the text is missing or stale; at most two at a time. A turn that ends during the
  // run makes its result obsolete, except for a Questions card (`card`): a terminal that keeps finishing turns would start
  // one run after another there, so its text and its failure count (FILL_KEEP, FILL_RETRY) while it is open and no other
  // mod shared a newer text meanwhile.
  make(key, addresses, args, cx, byAddress, { card = false, done } = {}) {
    const fp = fingerprint(addresses, byAddress), failed = this.failed[key];
    // Current text, also one another mod shared: an older failure here is over.
    if (this.entry(key)?.fp === fp) {
      const shown = this.errors[key];
      delete this.errors[key];
      delete this.failed[key];
      if (shown) cx.notify();
      return;
    }
    if (this.busy.has(key) || this.busy.size >= 2 || (failed && Date.now() < failed.at + RETRY_MS)) return;
    const started = Date.now();
    const counts = () => !this.closed && (card
      ? terminals().some((x) => x.address === addresses[0]) && !(this.entry(key)?.at > started)
      : fingerprint(addresses) === fp);
    this.busy.add(key);
    delete this.errors[key];
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", [SCRIPT, ...args]);
        const text = r.stdout.trim();
        if (r.code !== 0 || !text) throw new Error((r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}`);
        if (!counts()) return;
        this.cache[key] = { fp, text, at: Date.now() };
        this.save();
        delete this.failed[key];
        if (key.startsWith("agent:")) this.share(key.slice(6), this.cache[key]);
      } catch (e) {
        if (counts()) {
          this.errors[key] = String(e.message ?? e);
          this.failed[key] = { n: (this.failed[key]?.n ?? 0) + 1, at: Date.now() };
        }
      }
      finally {
        this.busy.delete(key);
        if (!this.closed) { cx.notify(); done?.(cx); }
      }
    });
    cx.notify();
  }

  // A terminal's branch and repo, for the card's branch line.
  async location(cwd) {
    if (this.locationReads.has(cwd)) return this.locationReads.get(cwd);
    const pending = locate(cwd);
    this.locationReads.set(cwd, pending);
    try { return await pending; } finally { this.locationReads.delete(cwd); }
  }

  locateMany(addresses, cx, keep, snapshot) {
    if (this.closed) return;
    const groups = new Map();
    for (const address of addresses) {
      const cwd = snapshot.byTerminal.get(address)?.cwd;
      if (!cwd) { delete this.where[address]; this.locating.delete(address); continue; }
      const pending = this.locating.get(address);
      if (pending?.cwd === cwd) { if (!keep) pending.again = true; continue; }
      const previous = this.where[address];
      const request = { address, cwd, previous };
      this.locating.set(address, request);
      if (!keep || previous?.cwd !== cwd) delete this.where[address];
      if (!groups.has(cwd)) groups.set(cwd, []);
      groups.get(cwd).push(request);
    }
    if (!groups.size) return;
    cx.spawn(async cx => {
      const results = await Promise.all([...groups].map(async ([cwd, requests]) => ({ requests, next: await this.location(cwd) })));
      if (this.closed) return;
      const current = new Map(panes().map(p => [p.terminal, p.cwd]));
      const again = [];
      let changed = false;
      for (const { requests, next } of results) for (const request of requests) {
        const { address, cwd, previous } = request;
        if (this.locating.get(address) !== request) continue;
        this.locating.delete(address);
        if (current.get(address) !== cwd) continue;
        this.where[address] = next;
        changed ||= !keep || JSON.stringify(previous) !== JSON.stringify(next);
        if (request.again) again.push(address);
      }
      if (again.length) this.locateMany(again, cx, true, sidebarSnapshot());
      if (changed) cx.notify();
    });
  }

  // The row wrapped in a hover card. The card only reads the cache; `want` (from the row's on_hover) fills it.
  // `anchor`: where the card opens (sidebar rows: to the right; the tab bar: below the tab).
  // `spaceId`: the row's space (the summary's terminals).
  // RESPONSIVE MODES: on a phone the sidebar fills the window, so a sidebar row's card opens below the row instead.
  wrap(id, row, key, title, t, anchor = "left_center", spaceId = null) {
    this.visible.add(id);
    const full = anchor.startsWith("left");
    if (full && (this.phone ?? isPhone())) anchor = "top_center";
    const request = (cx, refresh = false) => {
      const snapshot = sidebarSnapshot();
      const space = snapshot.bySpace.get(spaceId ?? key.slice(6));
      const addresses = key.startsWith("agent:") ? [key.slice(6)] : space ? spaceTerminals(space, snapshot.panes) : [];
      this.want(key, addresses, key.startsWith("agent:") ? ["--terminal", key.slice(6)] : [key.slice(6)], cx, refresh);
    };
    if (this.hover?.id === id) this.hover.request = request;
    return this.terminalCard(id, row, () => this.card(id, key, title, t, anchor), anchor, request, key.startsWith("space:"), full);
  }

  // CARD AGENT BADGES: an agent's name (its hc name), model and effort; none for an app terminal, a shell or a space.
  agentBadges(id, key, t) {
    if (!this.badges || !key.startsWith("agent:")) return [];
    const address = key.slice(6), info = shared(AGENT_INFO)?.[address];
    const terminal = terminals().find((x) => x.address === address);
    return info || runsAgent(terminal, panes().find((p) => p.terminal === address)) ? this.badges(t, id, terminal?.name, info) : [];
  }

  card(id, key, title, t, anchor) {
    const entry = this.entry(key);
    const badges = this.agentBadges(id, key, t);
    // A terminal's card: its branch (HEAD file, read on hover by locate).
    const branch = key.startsWith("agent:") ? this.where[key.slice(6)]?.branch ?? null : null;
    const busy = this.busy.has(key);
    const error = this.errors[key];
    const now = this.nowText(key);
    const foot = busy ? (entry ? "Updating…" : "Summarizing…") : error ? `Summary failed: ${error}` : entry ? `Updated ${ago(Date.now() - Math.max(entry.at, now?.at ?? 0))}` : "Summary queued…";
    const card = v_flex().id(`${id}-card`).w(isPhone() ? fitWidth(320) : 320).p(10).gap(6).rounded(10).bg(t.popover).border_1().border_color(t.border).text_size(12)
      // A small gap from the trigger: below a tab (top anchor), right of a sidebar row (left anchor).
      // The wrapper keeps the gap hoverable.
      .when(anchor.startsWith("top"), (el) => el.mt(6))
      .when(anchor.startsWith("left"), (el) => el.ml(6))
      .child(div().font_semibold().text_color(t.foreground).child(title))
      // Branch line.
      .when(Boolean(branch), (el) => el.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(`\u2387 ${branch}`)))
      .when(badges.length > 0, (el) => el.child(h_flex().id(`${id}-agent`).min_w(0).flex_wrap().gap(5).items_center().children(badges)))
      .when(Boolean(entry), (el) => el.child(div().text_color(t.muted).child(entry.text)))
      .when(Boolean(now), (el) => el.child(div().text_color(now.dim ? t.dim : t.foreground).child(`Now: ${now.text}`)))
      .when(Boolean(foot), (el) => el.child(div().text_size(11).text_color(error && !busy ? t.blocked : t.dim).child(foot)));
    return card;
  }
}
