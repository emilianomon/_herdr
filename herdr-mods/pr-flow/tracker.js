// Finds PRs from live agents and keeps their data fresh. It only reads. Everything it touches
// is passed in, so the loop runs against fakes in tests and has no timers of its own.
import { parsePrUrl } from './gh.js';
import { prState } from './status.js';
import { sanitize } from './text.js';
import { flowActive } from './flow.js';

const DISCOVER_WORKING_MS = 30_000;
const DISCOVER_IDLE_MS = 120_000;
const REMOTE_TTL_MS = 60_000;
const SETTLED_FACTOR = 4;
const MERGED_KEEP_MS = 24 * 3_600_000;
const CONCURRENCY = 4;
const FLOW_POLL_MS = 15_000;
const MINE_MS = 60_000; // _herdr: was 5 min
const WORKSPACE_MS = 3 * 60_000; // _herdr: every repo of the workspace
const LIST_CHECKS = 100; // _herdr: `gh pr list` gives at most this many checks of a PR, `gh pr view` all of them
const NO_ACCESS_MS = 30 * 60_000; // a repo no account can read is asked again after this
const CARDS_TTL_MS = 1000;

function clean(pr) {
  return { ...pr, title: sanitize(pr.title), body: sanitize(pr.body) };
}

export function createTracker({ gh, remoteOf, store, settings, now = Date.now, workspaceRepos = async () => [], onProgress = () => {} }) {
  const tracked = store.load();
  // _herdr: the last PR data is kept (store.loadLive / saveLive), so rows show at once after a reload.
  const live = new Map(Object.entries((store.loadLive?.() ?? {})).filter(([url]) => tracked[url])); // url -> { pr, threads, issues, fetchedAt, error, scanned }
  let liveDirty = false, trackedDirty = false;
  const saveLive = () => {
    if (!liveDirty) return;
    try { store.saveLive?.(Object.fromEntries(live)); liveDirty = false; } catch { /* cache only */ }
  };
  const saveTracked = () => {
    if (!trackedDirty) return;
    store.save(tracked);
    trackedDirty = false;
  };
  let version = 0;
  let cache = null;
  const shownData = (data) => JSON.stringify([data?.pr, data?.threads, data?.issues, data?.error]);
  const setLive = (url, next) => {
    if (shownData(live.get(url)) !== shownData(next)) liveDirty = true;
    live.set(url, next);
    version++;
  };
  const flows = new Map(); // url -> { runs, jobs: { runId: { jobs, final } }, checkedAt }
  const discovered = new Map(); // repo:branch -> at
  const previous = new Map(); // address -> status
  const remotes = new Map(); // on:cwd -> { at, repo }
  let agents = [];
  let lastError = '';
  let mineAt = -Infinity;
  const own = new Set(); // _herdr: urls of the PRs you authored (discoverMine)
  let workspaceAt = -Infinity;
  const noAccess = new Map(Object.entries(store.loadNoAccess?.() ?? {})); // repo -> at; _herdr: kept across reloads

  async function repoOf(agent) {
    const key = `${agent.on ?? ''}:${agent.cwd}`;
    const hit = remotes.get(key);
    if (hit && now() - hit.at < REMOTE_TTL_MS) return hit.repo;
    const repo = await remoteOf(agent.cwd, agent.on).catch(() => null);
    remotes.set(key, { at: now(), repo });
    return repo;
  }

  function track(url, branch) {
    const parsed = parsePrUrl(url);
    if (!parsed) return null;
    if (!tracked[parsed.url]) {
      tracked[parsed.url] = { url: parsed.url, repo: parsed.repo, number: parsed.number, branch: '', headSha: '', headSeenAt: now() };
      trackedDirty = true;
      version++;
    }
    const entry = tracked[parsed.url];
    if (branch && entry.branch !== branch) { entry.branch = branch; trackedDirty = true; version++; }
    return entry;
  }

  // A working agent may open a PR at any moment; an idle one rarely does.
  async function discover(agent) {
    const { repo, branch } = agent;
    if (Object.values(tracked).some((t) => t.repo === repo && t.branch === branch)) return;
    const key = `${repo}:${branch}`;
    const wait = agent.status === 'working' ? DISCOVER_WORKING_MS : DISCOVER_IDLE_MS;
    if (now() - (discovered.get(key) ?? -Infinity) < wait) return;
    discovered.set(key, now());
    const url = await gh.discover(repo, branch).catch((error) => { lastError = error.message; return null; });
    if (!url) return;
    const entry = track(url, branch);
    saveTracked();
    await refresh(entry.url);
  }

  // With `mine`, every open PR you authored is listed too, agent or not. One search every few minutes;
  // once listed, a PR refreshes like any other and leaves when it closes or 24 hours after a merge.
  async function discoverMine(force = false) {
    if (!settings.mine || (!force && now() - mineAt < MINE_MS)) return;
    mineAt = now();
    const urls = await gh.mine().catch((error) => { lastError = error.message; return null; });
    if (!urls) return;
    // Only added to: a search that failed for one account brings none of its PRs. prune drops the closed ones.
    for (const url of urls) { const entry = track(url); if (entry) own.add(entry.url); }
    saveTracked();
  }

  // _herdr: every open PR of every GitHub repo in the workspace folder, agent or not. One call for the
  // PRs of a repo and one for their threads, so these PRs (`scanned`) need no single refresh; rows fill in per batch.
  async function discoverWorkspace(force = false) {
    if (!settings.workspace || (!force && now() - workspaceAt < WORKSPACE_MS)) return;
    workspaceAt = now();
    const repos = (await workspaceRepos().catch(() => [])).filter((r) => now() - (noAccess.get(r) ?? -Infinity) >= NO_ACCESS_MS);
    let blocked = false;
    await inBatches(repos, async (repo) => {
      // A scan that works clears an earlier error, as a single refresh does.
      const prs = await gh.repoPrs(repo).then((list) => { lastError = ''; return list; }, () => { noAccess.set(repo, now()); blocked = true; return []; });
      // After the list, for as many PRs as it holds: a repo without open PRs costs no thread call.
      const threads = prs.length ? await gh.repoThreads(repo, prs.length).catch(() => null) : null;
      // A PR this scan does not bring again (merged, closed, a failed scan) goes back to single refreshes at once.
      for (const [url, data] of live) if (tracked[url]?.repo === repo) data.scanned = false;
      for (const pr of prs) {
        if (!parsePrUrl(pr.url)) continue;
        const entry = track(pr.url);
        const extra = threads?.[pr.number];
        // No thread data: keep the PR shown, but leave it due so a single refresh fills the threads.
        if (extra) { apply(entry, pr, extra); live.get(entry.url).scanned = (pr.statusCheckRollup?.length ?? 0) < LIST_CHECKS; }
        else { const old = live.get(entry.url); apply(entry, pr, { threads: old?.threads ?? [], issues: old?.issues ?? [] }); live.get(entry.url).fetchedAt = old?.fetchedAt ?? 0; }
      }
    }, () => { saveLive(); onProgress(); });
    saveTracked();
    if (blocked) store.saveNoAccess?.(Object.fromEntries(noAccess));
  }

  // The PR and thread data of one PR into `live` (same shape for single and per-repo fetches). _herdr: always without
  // `scanned`, which only a workspace scan sets.
  function apply(entry, pr, extra) {
    if (pr.headRefOid !== entry.headSha) {
      entry.headSha = pr.headRefOid;
      // A PR first seen long after its last commit should not wait for CI to appear.
      const committed = extra.headCommittedAt ? Date.parse(extra.headCommittedAt) : now();
      entry.headSeenAt = Math.min(committed, now());
      trackedDirty = true;
    }
    if (!entry.branch && pr.headRefName) { entry.branch = pr.headRefName; trackedDirty = true; }
    const issues = (extra.issues ?? []).map((i) => ({ ...i, title: sanitize(i.title) }));
    setLive(entry.url, { pr: clean(pr), threads: extra.threads, issues, fetchedAt: now() });
  }

  async function refresh(url) {
    const entry = tracked[url];
    if (!entry) return;
    try {
      const [pr, extra] = await Promise.all([gh.fetchPr(url), gh.fetchThreads(url)]);
      apply(entry, pr, extra);
      lastError = '';
      if (pr.state === 'MERGED') await refreshFlow(url);
      prune();
    } catch (error) {
      lastError = error.message;
      setLive(url, { ...live.get(url), error: error.message, fetchedAt: now(), scanned: false });
    }
    saveTracked();
  }

  // After a merge only Actions changes, so this is all a merged PR costs. Jobs are fetched for
  // unfinished runs; a finished run's jobs are fetched once, when someone opens it.
  async function refreshFlow(url) {
    const entry = tracked[url];
    const sha = live.get(url)?.pr?.mergeCommit?.oid;
    if (!entry || !sha) return;
    const old = flows.get(url) ?? { runs: [], jobs: {} };
    const runs = await gh.fetchRuns(entry.repo, sha).catch(() => old.runs);
    const jobs = { ...old.jobs };
    await Promise.all(runs.filter((r) => r.status !== 'completed' || (old.runs.some((o) => o.id === r.id && o.status !== 'completed') && !jobs[r.id]?.final)).map(async (r) => {
      const list = await gh.fetchJobs(entry.repo, r.id).catch(() => null);
      if (list) jobs[r.id] = { jobs: list, final: r.status === 'completed' };
    }));
    flows.set(url, { runs, jobs, checkedAt: now() });
    version++;
  }

  const flowBusy = (url) => {
    const pr = live.get(url)?.pr;
    return pr?.state === 'MERGED' && Boolean(pr.mergeCommit?.oid) && flowActive(flows.get(url)?.runs, pr.mergedAt, now());
  };

  async function loadJobs(url, runId) {
    const entry = tracked[url], flow = flows.get(url);
    if (!entry || !flow || flow.jobs[runId]?.final) return;
    const run = flow.runs.find((r) => r.id === runId);
    const list = await gh.fetchJobs(entry.repo, runId).catch(() => null);
    if (list) { flow.jobs[runId] = { jobs: list, final: run?.status === 'completed' }; version++; }
  }

  function prune() {
    for (const entry of Object.values(tracked)) {
      const pr = live.get(entry.url)?.pr;
      if (!pr) continue;
      const mergedAt = pr.mergedAt ? Date.parse(pr.mergedAt) : 0;
      if (pr.state === 'CLOSED' || (pr.state === 'MERGED' && now() - mergedAt > MERGED_KEEP_MS && !flowBusy(entry.url))) {
        delete tracked[entry.url];
        live.delete(entry.url);
        flows.delete(entry.url);
        own.delete(entry.url);
        liveDirty = trackedDirty = true;
        version++;
      }
    }
  }

  const agentFor = (entry) => {
    const mine = agents.filter((a) => a.repo === entry.repo && a.branch === entry.branch);
    return mine.find((a) => a.status === 'working') ?? mine[0] ?? null;
  };

  async function inBatches(items, fn, after = () => {}) {
    for (let i = 0; i < items.length; i += CONCURRENCY) {
      await Promise.all(items.slice(i, i + CONCURRENCY).map(fn));
      try { after(); } catch { /* the view only redraws */ }
    }
  }

  // _herdr: redraw after each batch of refreshes, so rows fill in as they load.
  async function refreshBatches(entries) {
    for (let i = 0; i < entries.length; i += CONCURRENCY) {
      await Promise.all(entries.slice(i, i + CONCURRENCY).map((e) => refresh(e.url)));
      saveLive();
      try { onProgress(); } catch { /* the view only redraws */ }
    }
  }

  // One round: `list` is what the app says about its agents right now.
  async function tick(list) {
    const withRepo = await Promise.all(list.filter((a) => a.cwd).map(async (a) => ({ ...a, repo: await repoOf(a) })));
    agents = withRepo;
    version++;
    // An agent that just finished has probably pushed or opened a PR, so look now.
    const finished = agents.filter((a) => previous.get(a.address) === 'working' && a.status !== 'working');
    for (const a of finished) if (a.repo && a.branch) discovered.delete(`${a.repo}:${a.branch}`);
    for (const a of agents) previous.set(a.address, a.status);
    const seen = new Set();
    const unique = agents.filter((a) => {
      const key = `${a.repo}:${a.branch}`;
      if (!a.repo || !a.branch || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // _herdr: workspace repos first: they bring the data of most PRs in a few calls.
    await discoverWorkspace();
    await inBatches(unique, discover);
    await discoverMine();
    const fresh = new Set(finished.flatMap((a) => Object.values(tracked).filter((t) => t.repo === a.repo && t.branch === a.branch).map((t) => t.url)));
    const due = Object.values(tracked).filter((entry) => {
      const data = live.get(entry.url);
      if (!data) return true;
      if (['MERGED', 'CLOSED'].includes(data.pr?.state)) return false;
      if (fresh.has(entry.url)) return true;
      if (agentFor(entry)) return now() - data.fetchedAt >= settings.pollMs;
      const settled = settings.pollMs * SETTLED_FACTOR;
      // _herdr: the next workspace scan brings a scanned PR; your own PRs keep the shorter wait.
      return now() - data.fetchedAt >= (data.scanned && !own.has(entry.url) ? Math.max(settled, WORKSPACE_MS) : settled);
    });
    await refreshBatches(due);
    const flowing = Object.values(tracked).filter((e) => !due.includes(e) && flowBusy(e.url) && now() - (flows.get(e.url)?.checkedAt ?? -Infinity) >= FLOW_POLL_MS);
    await inBatches(flowing, (e) => refreshFlow(e.url));
    prune();
    saveTracked();
    saveLive();
  }

  // Open PRs by latest activity, then merged ones.
  function cards() {
    if (cache && cache.version === version && now() - cache.at < CARDS_TTL_MS) return cache.list;
    const out = [];
    for (const entry of Object.values(tracked)) {
      const data = live.get(entry.url);
      const agent = agentFor(entry);
      const base = { key: entry.url, url: entry.url, repo: entry.repo, number: entry.number, agent };
      if (!data?.pr) {
        out.push({ ...base, loading: true, error: data?.error });
        continue;
      }
      const status = prState(data.pr, { now: now(), headSeenAt: entry.headSeenAt, threads: data.threads }, settings);
      const flow = data.pr.state === 'MERGED' && data.pr.mergeCommit?.oid ? { ...(flows.get(entry.url) ?? { runs: [], jobs: {} }), active: flowBusy(entry.url) } : null;
      out.push({ ...base, pr: data.pr, threads: data.threads, issues: data.issues ?? [], status, flow });
    }
    const rank = (c) => (c.pr?.state === 'MERGED' && !c.flow?.active ? 1 : 0);
    const time = (c) => Date.parse(c.pr?.updatedAt ?? 0) || 0;
    cache = { version, at: now(), list: out.sort((a, b) => rank(a) - rank(b) || time(b) - time(a)) };
    return cache.list;
  }

  return {
    tick,
    refresh,
    loadJobs,
    // _herdr: workspace PRs come in per repo; only the rest get single refreshes.
    refreshAll: async () => {
      const start = now();
      await discoverWorkspace(true);
      await discoverMine(true);
      await refreshBatches(Object.values(tracked).filter((e) => !(live.get(e.url)?.fetchedAt >= start)));
      prune();
      saveTracked();
      saveLive();
    },
    track,
    cards,
    lastError: () => lastError,
  };
}
