// Every call here only reads. PR Flow never writes to GitHub.
// `exec` is the app's: (command, args, options) => Promise<{code, stdout, stderr}>.
const PR_FIELDS = [
  'number', 'title', 'body', 'url', 'state', 'isDraft', 'headRefName', 'headRefOid', 'baseRefName',
  'statusCheckRollup', 'reviewDecision', 'latestReviews', 'mergeStateStatus', 'mergeable',
  'additions', 'deletions', 'changedFiles', 'files', 'createdAt', 'mergedAt', 'closedAt', 'updatedAt', 'mergeCommit',
  'author', 'assignees', // _herdr: who is responsible for the PR
].join(',');
const FEW_PRS = 20, MOST_PRS = 100;

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  reviewThreads(first:100){nodes{isResolved isOutdated path line comments(first:1){nodes{author{login} body}}}}
  commits(last:1){nodes{commit{committedDate}}}
  closingIssuesReferences(first:10){nodes{number title state stateReason url repository{nameWithOwner}}}
}}}`;

// _herdr: the same thread data for the open PRs of one repo, in one call. GitHub counts it against the hourly limit by the
// PRs asked for ($count, about one point each), not by those there are.
const REPO_THREADS_QUERY = `query($owner:String!,$name:String!,$count:Int!){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:$count){nodes{number
  reviewThreads(first:100){nodes{isResolved isOutdated path line comments(first:1){nodes{author{login} body}}}}
  commits(last:1){nodes{commit{committedDate}}}
  closingIssuesReferences(first:10){nodes{number title state stateReason url repository{nameWithOwner}}}
}}}}`;

const threadsOf = (pull) => ({ threads: pull.reviewThreads.nodes, issues: pull.closingIssuesReferences?.nodes ?? [], headCommittedAt: pull.commits.nodes[0]?.commit.committedDate ?? null });

export function parsePrUrl(url) {
  const m = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(String(url));
  return m ? { owner: m[1], name: m[2], repo: `${m[1]}/${m[2]}`, number: Number(m[3]), url: `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` } : null;
}

export function parseRemote(remote) {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(remote).trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

// `gh run view --log-failed` prefixes every line with job, step and timestamp.
export function cleanRunLog(log) {
  return String(log)
    .split('\n')
    .map((line) => line.replace(/^[^\t]*\t[^\t]*\t﻿?\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/, ''))
    .filter((line) => !/^##\[(group|endgroup)\]/.test(line))
    .map((line) => line.replace(/^##\[[a-z]+\]/, ''))
    .join('\n');
}

export function runIdFromUrl(url) {
  const m = /\/actions\/runs\/(\d+)/.exec(url ?? '');
  return m ? m[1] : null;
}

// _herdr: several gh accounts. Each owner's calls go to the account that can read it: the
// active one first, else the others (the one that worked is remembered in `accounts`).
const WITH_ACCOUNT = 't=$(gh auth token --user "$1") || exit 1; shift; GH_TOKEN="$t" exec gh "$@"';
export const ghAs = (exec, login, args) => (login ? exec('sh', ['-c', WITH_ACCOUNT, 'sh', login, ...args]) : exec('gh', args));

// [active, ...others]
export async function ghLogins(exec) {
  const r = await exec('gh', ['auth', 'status', '--json', 'hosts']).catch(() => null);
  try {
    return (JSON.parse(String(r?.stdout ?? '{}')).hosts?.['github.com'] ?? [])
      .filter((a) => a.state === 'success').sort((a, b) => Number(b.active) - Number(a.active)).map((a) => a.login);
  } catch { return []; }
}

export function ownerOf(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    let m = /github\.com\/([^/\s]+)\//.exec(a) ?? /^repos\/([^/]+)\//.exec(a) ?? /^owner=(.+)$/.exec(a);
    if (!m && a === '-R') m = /^([^/]+)\//.exec(String(args[i + 1] ?? ''));
    if (m) return m[1].toLowerCase();
  }
  return null;
}

export function memoryAccounts() {
  const map = {};
  return { get: (owner) => map[owner] ?? null, set: (owner, login) => { map[owner] = login; } };
}

export function createGh(exec, accounts = memoryAccounts()) {
  let logins = null;
  const loginList = async () => (logins ??= await ghLogins(exec));
  const attempt = async (login, args) => {
    const r = await ghAs(exec, login, args);
    if (r.code !== 0) throw new Error(String(r.stderr).trim() || `gh ${args[0]} failed`);
    return String(r.stdout);
  };
  const run = async (args) => {
    const owner = ownerOf(args), known = owner ? accounts.get(owner) : null;
    try { return await attempt(known, args); } catch (error) {
      if (!owner) throw error;
      for (const login of await loginList()) {
        if (login === known) continue;
        try { const out = await attempt(login, args); accounts.set(owner, login); return out; } catch { /* next account */ }
      }
      throw error;
    }
  };
  const json = async (args) => JSON.parse(await run(args));
  return {
    // Open PRs only: an agent sitting on `main` would otherwise pick up an old merged PR.
    discover: async (repo, branch) => (await json(['pr', 'list', '-R', repo, '--head', branch, '--state', 'open', '--limit', '1', '--json', 'url']))[0]?.url ?? null,
    // Every open PR you authored, for the `mine` prop.
    // _herdr: every logged-in account's own open PRs; each owner found is remembered for that account.
    mine: async () => {
      const urls = [];
      for (const login of await loginList()) {
        const r = await ghAs(exec, login, ['search', 'prs', '--author', login, '--state', 'open', '--limit', '100', '--json', 'url']).catch(() => null);
        if (r?.code !== 0) continue;
        for (const { url } of JSON.parse(String(r.stdout))) {
          const p = parsePrUrl(url);
          if (p && !accounts.get(p.owner.toLowerCase())) accounts.set(p.owner.toLowerCase(), login);
          urls.push(url);
        }
      }
      return urls;
    },
    // _herdr: every open PR of one repo (100 at most), whoever opened it, with the same fields as fetchPr. Few first: the
    // hourly limit counts the PRs asked for.
    repoPrs: async (repo) => {
      const newest = (limit) => json(['pr', 'list', '-R', repo, '--state', 'open', '--limit', String(limit), '--json', PR_FIELDS]);
      const prs = await newest(FEW_PRS);
      return prs.length < FEW_PRS ? prs : newest(MOST_PRS);
    },
    // _herdr: fetchThreads for the `count` open PRs of one repo: { number: { threads, issues, headCommittedAt } }.
    repoThreads: async (repo, count) => {
      const [owner, name] = String(repo).split('/');
      const data = await json(['api', 'graphql', '-f', `query=${REPO_THREADS_QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `count=${count}`]);
      return Object.fromEntries(data.data.repository.pullRequests.nodes.map((pull) => [pull.number, threadsOf(pull)]));
    },
    fetchPr: (url) => json(['pr', 'view', url, '--json', PR_FIELDS]),
    fetchThreads: async (url) => {
      const p = parsePrUrl(url);
      const data = await json(['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-F', `owner=${p.owner}`, '-F', `name=${p.name}`, '-F', `number=${p.number}`]);
      return threadsOf(data.data.repository.pullRequest);
    },
    fetchRuns: async (repo, sha) => (await json(['api', `repos/${repo}/actions/runs?head_sha=${sha}&per_page=50`])).workflow_runs.map((r) => ({
      id: r.id, name: r.name ?? r.display_title ?? 'workflow', status: r.status, conclusion: r.conclusion, url: r.html_url, updatedAt: r.updated_at,
    })),
    fetchJobs: async (repo, runId) => (await json(['api', `repos/${repo}/actions/runs/${runId}/jobs?per_page=50`])).jobs.map((j) => ({
      id: j.id, name: j.name, status: j.status, conclusion: j.conclusion, steps: (j.steps ?? []).map((x) => ({ number: x.number, name: x.name, status: x.status, conclusion: x.conclusion })),
    })),
    fetchIssue: (url) => json(['issue', 'view', url, '--json', 'number,title,state,stateReason,body,author,labels,comments,url,createdAt']),
    fetchDiff: (url) => run(['pr', 'diff', url, '--color', 'never']),
    // _herdr: one file's text at a commit (the viewer's VS Code icon); rejects when the file is not there.
    fileAt: (repo, path, ref) => run(['api', '-H', 'Accept: application/vnd.github.raw',
      `repos/${repo}/contents/${String(path).split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`]),
    failedLog: async (repo, runId) => cleanRunLog(await run(['run', 'view', runId, '-R', repo, '--log-failed'])),
    authOk: async () => (await loginList()).length > 0,
    logins: () => loginList(), // _herdr: the logged-in accounts, for the "Mine" chip
  };
}
