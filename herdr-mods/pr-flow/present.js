// Turns a card into what the screens say. Facts only: no "needs you" or "in progress" buckets.
import { prepareQuery, scoreItem, compareScored } from './fuzzy.js';
import { relative } from './i18n.js';
import { flowSummary, orderedRuns, position, runState, visibleSteps } from './flow.js';

const latest = (values) => values.map((v) => Date.parse(v) || 0).reduce((a, b) => Math.max(a, b), 0);

function ciFact(ci, t) {
  if (ci.kind === 'failed') return { tone: 'bad', label: t('ci_failed') };
  if (ci.kind === 'running') return { tone: 'run', label: t('ci_running') };
  if (ci.kind === 'passed') return { tone: 'ok', label: t('ci') };
  return { tone: 'dim', label: t('ci_none') };
}

const REVIEW = {
  approved: ['ok', 'r_approved'], changes: ['warn', 'r_changes'], ai_running: ['run', 'r_ai'],
  required: ['wait', 'r_wait'], reviewed: ['ok', 'r_reviewed'], none: ['dim', 'r_none'],
};

// The list row's line: what finished and what is happening, in order.
export function facts(card, t) {
  const { status, pr } = card;
  if (status.name === 'merged') return [{ tone: 'merged', label: pr.baseRefName ? t('merged_to', pr.baseRefName) : t('merged') }];
  if (status.name === 'closed') return [{ tone: 'dim', label: t('closed') }];
  const out = [];
  if (status.name === 'draft') out.push({ tone: 'dim', label: t('draft') });
  out.push(ciFact(status.ci, t));
  if (status.ci.kind === 'running' && status.ci.total) out.push({ tone: 'dim', label: `${status.ci.checks.filter((c) => c.state !== 'running').length}/${status.ci.total}` });
  const [tone, key] = REVIEW[status.review];
  if (status.name !== 'draft') out.push({ tone, label: t(key) });
  if (status.comments) out.push({ tone: 'comment', label: String(status.comments) });
  if (pr.mergeable === 'CONFLICTING') out.push({ tone: 'bad', label: t('conflict') }); // _herdr: drafts too (the Fix button shows for them)
  // UNKNOWN means GitHub hasn't worked it out yet, so don't claim anything.
  if (status.name === 'ready' && pr.mergeable === 'MERGEABLE') out.push({ tone: 'merge', label: t('ready') });
  return out;
}

function ciStep(status, t, ago) {
  const { ci } = status;
  if (ci.kind === 'failed') return { tone: 'bad', label: t('ci_failed'), checks: true, note: t('failed_names', ci.total, ci.failed.map((c) => c.name).join(', ')) };
  if (ci.kind === 'running') return { tone: 'run', label: t('ci_running'), checks: true, note: ci.total ? t('n_of', ci.checks.filter((c) => c.state !== 'running').length, ci.total) : '' };
  if (ci.kind === 'passed') {
    const at = latest(ci.checks.map((c) => c.at));
    return { tone: 'ok', label: t('ci_passed'), checks: true, note: [at ? ago(at) : '', t('n_checks', ci.total)].filter(Boolean).join(' · ') };
  }
  return { tone: 'todo', label: t('ci_none'), note: '' };
}

function reviewStep(card, t, ago) {
  const { status, pr } = card;
  const reviews = pr.latestReviews ?? [];
  const by = (state) => reviews.filter((r) => r.state === state);
  const note = (list) => {
    if (!list.length) return '';
    const at = latest(list.map((r) => r.submittedAt));
    return [at ? ago(at) : '', list.map((r) => r.author?.login).filter(Boolean).join(', ')].filter(Boolean).join(' · ');
  };
  switch (status.review) {
    case 'approved': return { tone: 'ok', label: t('r_approved'), note: note(by('APPROVED')) };
    case 'changes': return { tone: 'warn', label: t('r_changes'), note: note(by('CHANGES_REQUESTED')) };
    case 'ai_running': return { tone: 'run', label: t('r_ai'), note: status.ci.ai.filter((c) => c.state === 'running').map((c) => c.name).join(', ') };
    case 'required': return { tone: 'wait', label: t('r_wait'), note: '' };
    case 'reviewed': return { tone: 'ok', label: t('r_reviewed'), note: note(reviews) };
    default: return { tone: 'todo', label: t('review'), note: '' };
  }
}

function endStep(card, t, ago) {
  const { status, pr } = card;
  if (status.name === 'merged') return { tone: 'ok', label: pr.baseRefName ? t('merged_to', pr.baseRefName) : t('merged'), note: pr.mergedAt ? ago(Date.parse(pr.mergedAt)) : '' };
  if (status.name === 'closed') return { tone: 'todo', label: t('closed'), note: pr.closedAt ? ago(Date.parse(pr.closedAt)) : '' };
  if (pr.mergeable === 'CONFLICTING') return { tone: 'bad', label: t('conflict'), note: '', conflict: true }; // _herdr: drafts too; the detail's Fix button sits on this row
  if (pr.mergeStateStatus === 'BEHIND') return { tone: 'warn', label: t('behind'), note: '' };
  if (pr.mergeStateStatus === 'BLOCKED' && status.ci.kind !== 'failed' && status.review === 'approved') return { tone: 'warn', label: t('blocked'), note: '' };
  if (status.name === 'ready' && pr.mergeable === 'MERGEABLE') return { tone: 'wait', label: t('ready'), note: '' };
  return { tone: 'todo', label: t('merge'), note: '' };
}

export function steps(card, t, now) {
  const ago = (at) => relative(now - at, t);
  const { pr, status } = card;
  return [
    { tone: 'ok', label: t('pr_opened'), note: pr.createdAt ? ago(Date.parse(pr.createdAt)) : '' },
    ...(pr.isDraft ? [{ tone: 'wait', label: t('draft'), note: '' }] : []),
    ciStep(status, t, ago),
    reviewStep(card, t, ago),
    endStep(card, t, ago),
  ];
}

export function openThreads(card) {
  return (card.threads ?? []).filter((x) => !x.isResolved && !x.isOutdated).map((x) => {
    const first = x.comments?.nodes?.[0];
    return { where: x.line ? `${x.path}:${x.line}` : String(x.path ?? ''), who: first?.author?.login ?? '', body: first?.body ?? '' };
  });
}

// Log shown in the panel: the end of it, where the failure usually is.
export function logTail(log, count = 8) {
  const lines = String(log ?? '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  return lines.slice(-count);
}

const TONE = { ok: 'ok', bad: 'bad', running: 'run', waiting: 'wait', queued: 'wait', cancelled: 'todo' };

function whereNow(run, jobs, t) {
  const state = runState(run);
  if (state === 'waiting') return t('flow_waiting');
  if (state === 'queued') return t('flow_queued');
  const at = position(jobs);
  return at?.step ? `${at.step} (${at.index}/${at.total})` : '';
}

// The list row's second line after a merge. Null when nothing runs.
export function flowLine(card, t) {
  const flow = card.flow;
  if (!flow) return null;
  const summary = flowSummary(flow.runs);
  if (summary.kind === 'none') return flow.active ? { tone: 'run', label: t('flow_checking'), more: '' } : null;
  const more = summary.more ? t('flow_more', summary.more) : '';
  if (summary.kind === 'done') return { tone: 'ok', label: t('flow_done', summary.total), more: '' };
  const { lead } = summary;
  if (summary.kind === 'failed') return { tone: 'bad', label: t('flow_failed', lead.name), more };
  const where = whereNow(lead, flow.jobs?.[lead.id]?.jobs, t);
  return { tone: TONE[runState(lead)], label: where ? `${lead.name} · ${where}` : lead.name, more };
}

// One timeline row per workflow run, most urgent first.
export function flowRows(card, t, now) {
  const flow = card.flow;
  if (!flow) return [];
  return orderedRuns(flow.runs).map((run) => {
    const state = runState(run);
    const when = run.updatedAt ? relative(now - Date.parse(run.updatedAt), t) : '';
    const note = state === 'ok' ? when
      : state === 'bad' ? [t('flow_failed_note'), when].filter(Boolean).join(' · ')
      : state === 'cancelled' ? [t('flow_cancelled'), when].filter(Boolean).join(' · ')
      : whereNow(run, flow.jobs?.[run.id]?.jobs, t);
    return { id: run.id, url: run.url, tone: TONE[state], label: run.name, note, failed: state === 'bad' };
  });
}

// The steps under an opened run, without the ones GitHub adds to every job.
export function jobSteps(jobs) {
  return (jobs ?? []).map((job) => ({ name: job.name, tone: TONE[runState(job)] ?? 'todo', steps: visibleSteps(job).map((s) => ({ name: s.name, tone: s.status === 'pending' ? 'todo' : TONE[runState(s)] ?? 'todo' })) }));
}

export function issueState(issue, t) {
  if (issue.state === 'OPEN') return { tone: 'ok', label: t('issue_open') };
  if (issue.stateReason === 'NOT_PLANNED') return { tone: 'dim', label: t('issue_not_planned') };
  return { tone: 'merged', label: t('issue_closed') };
}

// Shown on every row, like "no CI": a missing link is a fact too.
export function issueLabel(card, t) {
  const issues = card.issues ?? [];
  if (!issues.length) return t('issue_none');
  return issues.length === 1 ? t('issue_one', issues[0].number) : t('issue_many', issues.length);
}

// The owners (users or organizations) in the list, most PRs first: [[owner, count]].
export function orgsOf(cards) {
  const counts = new Map();
  for (const c of cards) { const owner = String(c.repo).split('/')[0]; counts.set(owner, (counts.get(owner) ?? 0) + 1); }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// _herdr: the cards of the chosen owners (any of them); all of them when none is chosen.
export function byOrgs(cards, orgs) {
  const set = new Set(orgs ?? []);
  return set.size ? cards.filter((c) => set.has(String(c.repo).split('/')[0])) : cards;
}

// _herdr: the status filters of the list, in chip order. A PR can match several of them.
export const STATE_FILTERS = ['ci_failed', 'conflict', 'ready', 'draft'];

export function hasState(card, key) {
  const pr = card?.pr, status = card?.status;
  if (!pr) return false;
  if (key === 'ci_failed') return status?.ci?.kind === 'failed';
  if (key === 'conflict') return pr.mergeable === 'CONFLICTING';
  if (key === 'ready') return status?.name === 'ready' && pr.mergeable === 'MERGEABLE'; // same test as the row's "Ready to merge"
  if (key === 'draft') return Boolean(pr.isDraft);
  return false;
}

// _herdr: the cards that match ANY chosen status (union); all of them when none is chosen.
export function byStates(cards, keys) {
  const list = [...(keys ?? [])];
  return list.length ? cards.filter((c) => list.some((k) => hasState(c, k))) : cards;
}

// _herdr: a PR is "mine" when its author or an assignee is one of the logged-in gh accounts.
export function isMine(card, logins) {
  const set = new Set((logins ?? []).map((l) => String(l).toLowerCase()));
  const pr = card?.pr;
  if (!pr || !set.size) return false;
  return [pr.author?.login, ...(pr.assignees ?? []).map((a) => a?.login)].some((l) => l && set.has(String(l).toLowerCase()));
}

// _herdr: only my PRs when `on`; no fallback to all (the list shows an empty note instead).
export function byMine(cards, on, logins) {
  return on ? cards.filter((c) => isMine(c, logins)) : cards;
}

// _herdr: who is responsible for a PR: its author, plus its assignees when they are someone else.
export function owners(pr) {
  const author = pr?.author?.login ?? '';
  const assignees = (pr?.assignees ?? []).map((a) => a?.login).filter((l) => l && l !== author);
  return { author, assignees, label: [author && `@${author}`, assignees.length ? `→ ${assignees.map((l) => `@${l}`).join(', ')}` : ''].filter(Boolean).join(' ') };
}

// _herdr: local search uses the shared fuzzy.js scorer (VS Code's Quick Open). Title matches take priority.
export function byQuery(cards, text) {
  const query = prepareQuery(String(text ?? '').trim());
  if (!query.normalized) return cards;
  const scored = [];
  for (const card of cards) {
    const pr = card.pr;
    const item = {
      label: pr?.title || `${card.repo} #${card.number}`,
      description: [card.repo, `#${card.number}`, pr?.author?.login && `@${pr.author.login}`,
        ...(pr?.assignees ?? []).map((a) => a?.login && `@${a.login}`), pr?.headRefName, pr?.baseRefName].filter(Boolean).join(' '),
      path: `${card.repo}/pull/${card.number}`,
    };
    const s = scoreItem(item, query);
    if (s.score) scored.push({ item, s, card });
  }
  return scored.sort(compareScored).map((x) => x.card);
}

// _herdr: what the PR panel's "Fix" button fixes: failed checks and / or a merge conflict,
// open PRs only. GitHub runs no pull_request workflow on a conflicting PR, so a conflict alone also gets the button.
export function fixNeed(card) {
  const open = card?.pr?.state === 'OPEN';
  return { ci: open && card?.status?.ci?.kind === 'failed', conflict: open && card?.pr?.mergeable === 'CONFLICTING' };
}

// _herdr: the first prompt of the Orchestrator the "Fix" button starts.
export function fixPrompt(card) {
  const { pr, status } = card;
  const need = fixNeed(card);
  const failed = (status?.ci?.failed ?? []).map((c) => `${c.name} ${c.url}`.trim()).join('; ') || (need.ci ? 'see the PR checks' : 'none');
  return `PR FIX REQUEST for ${card.url} · repo ${card.repo} · broken branch ${pr.headRefName} · target ${pr.baseRefName} · merge conflict with ${pr.baseRefName}: ${need.conflict ? 'yes' : 'no'} · failed checks: ${failed}`;
}
