// VS Code's Quick Open (Cmd+P) fuzzy file scorer, ported to plain JS.
// Source: microsoft/vscode src/vs/base/common/fuzzyScorer.ts (scoreFuzzy, scoreItemFuzzy,
// compareItemsByFuzzyScore, prepareQuery), MIT License, Copyright (c) Microsoft Corporation.
// Kept: the scorer matrix and its bonuses, label (file name) over path matches, prefix boost,
// multi-word queries (all words must match), "quoted" = contiguous match, the compare order.
// Dropped: the score cache, Windows separators, compareAnything (plain localeCompare instead).

const NO_MATCH = 0;
const PATH_IDENTITY_SCORE = 1 << 18;
const LABEL_PREFIX_SCORE_THRESHOLD = 1 << 17;
const LABEL_SCORE_THRESHOLD = 1 << 16;

const isUpper = (code) => code >= 65 && code <= 90;

function scoreSeparatorAtPos(code) {
  if (code === 47 || code === 92) return 5; // / \
  if (code === 95 || code === 45 || code === 46 || code === 32 || code === 39 || code === 34 || code === 58) return 4; // _ - . space ' " :
  return 0;
}

function considerAsEqual(a, b) {
  if (a === b) return true;
  if (a === "/" || a === "\\") return b === "/" || b === "\\";
  return false;
}

function computeCharScore(queryChar, queryLowerChar, target, targetLower, targetIndex, seqLength) {
  if (!considerAsEqual(queryLowerChar, targetLower[targetIndex])) return 0;
  let score = 1; // character match
  if (seqLength > 0) score += Math.min(seqLength, 3) * 6 + Math.max(0, seqLength - 3) * 3; // consecutive match
  if (queryChar === target[targetIndex]) score += 1; // same case
  if (targetIndex === 0) score += 8; // start of target
  else {
    const sep = scoreSeparatorAtPos(target.charCodeAt(targetIndex - 1));
    if (sep) score += sep; // after a separator
    else if (isUpper(target.charCodeAt(targetIndex)) && seqLength === 0) score += 2; // camelCase hump
  }
  return score;
}

// [score, matched positions]; score 0 = no match.
export function scoreFuzzy(target, query, queryLower, allowNonContiguous) {
  if (!target || !query) return [NO_MATCH, []];
  const tl = target.length, ql = query.length;
  if (tl < ql) return [NO_MATCH, []];
  const targetLower = target.toLowerCase();
  const scores = new Array(ql * tl), matches = new Array(ql * tl);
  for (let qi = 0; qi < ql; qi++) {
    const off = qi * tl, prevOff = off - tl, qGt0 = qi > 0;
    const qc = query[qi], qlc = queryLower[qi];
    for (let ti = 0; ti < tl; ti++) {
      const tGt0 = ti > 0, cur = off + ti, left = cur - 1, diag = prevOff + ti - 1;
      const leftScore = tGt0 ? scores[left] : 0;
      const diagScore = qGt0 && tGt0 ? scores[diag] : 0;
      const seq = qGt0 && tGt0 ? matches[diag] : 0;
      const score = !diagScore && qGt0 ? 0 : computeCharScore(qc, qlc, target, targetLower, ti, seq);
      if (score && diagScore + score >= leftScore && (allowNonContiguous || qGt0 || targetLower.startsWith(queryLower, ti))) {
        matches[cur] = seq + 1;
        scores[cur] = diagScore + score;
      } else {
        matches[cur] = NO_MATCH;
        scores[cur] = leftScore;
      }
    }
  }
  const positions = [];
  let qi = ql - 1, ti = tl - 1;
  while (qi >= 0 && ti >= 0) {
    if (matches[qi * tl + ti] === NO_MATCH) ti--;
    else { positions.push(ti); qi--; ti--; }
  }
  return [scores[ql * tl - 1], positions.reverse()];
}

function createMatches(offsets) {
  const out = [];
  let last = null;
  for (const pos of offsets ?? []) {
    if (last && last.end === pos) last.end++;
    else { last = { start: pos, end: pos + 1 }; out.push(last); }
  }
  return out;
}

function normalizeMatches(list) {
  const sorted = [...list].sort((a, b) => a.start - b.start), out = [];
  let cur;
  for (const m of sorted) {
    if (!cur || !(cur.end >= m.start && m.end >= cur.start)) { cur = { ...m }; out.push(cur); }
    else { cur.start = Math.min(cur.start, m.start); cur.end = Math.max(cur.end, m.end); }
  }
  return out;
}

function normalizeQuery(original) {
  const pathNormalized = original.replace(/\\/g, "/");
  const normalized = pathNormalized.replace(/[\*…\s"]/g, "").replace(/(.)#$/, "$1");
  return { pathNormalized, normalized, normalizedLowercase: normalized.toLowerCase() };
}

const expectsExact = (q) => q.length > 1 && q.startsWith('"') && q.endsWith('"');

export function prepareQuery(original) {
  original = typeof original === "string" ? original : "";
  const q = { original, ...normalizeQuery(original), expectContiguousMatch: expectsExact(original), values: undefined };
  q.containsPathSeparator = q.pathNormalized.includes("/");
  const parts = original.split(" ");
  if (parts.length > 1) for (const part of parts) {
    const n = normalizeQuery(part);
    if (n.normalized) (q.values = q.values || []).push({ original: part, ...n, expectContiguousMatch: expectsExact(part) });
  }
  return q;
}

function scoreSingle(label, description, query, preferLabel, allowNonContiguous) {
  const fuzzy = allowNonContiguous && !query.expectContiguousMatch;
  if (preferLabel || !description) {
    const [labelScore, labelPositions] = scoreFuzzy(label, query.normalized, query.normalizedLowercase, fuzzy);
    if (labelScore) {
      const prefix = label.toLowerCase().startsWith(query.normalizedLowercase);
      const base = prefix ? LABEL_PREFIX_SCORE_THRESHOLD + Math.round((query.normalized.length / label.length) * 100) : LABEL_SCORE_THRESHOLD;
      return { score: base + labelScore, labelMatch: prefix ? [{ start: 0, end: query.normalized.length }] : createMatches(labelPositions) };
    }
  }
  if (description) {
    const prefix = `${description}/`, plen = prefix.length;
    const [score, positions] = scoreFuzzy(prefix + label, query.normalized, query.normalizedLowercase, fuzzy);
    if (score) {
      const labelMatch = [], descriptionMatch = [];
      for (const h of createMatches(positions)) {
        if (h.start < plen && h.end > plen) { labelMatch.push({ start: 0, end: h.end - plen }); descriptionMatch.push({ start: h.start, end: plen }); }
        else if (h.start >= plen) labelMatch.push({ start: h.start - plen, end: h.end - plen });
        else descriptionMatch.push(h);
      }
      return { score, labelMatch, descriptionMatch };
    }
  }
  return { score: NO_MATCH };
}

// item: { label: file name, description: folder ("" at the root), path: relative path }.
export function scoreItem(item, query, allowNonContiguous = true) {
  const { label, description, path } = item;
  const preferLabel = !path || !query.containsPathSeparator;
  if (path && query.pathNormalized.toLowerCase() === path.toLowerCase())
    return { score: PATH_IDENTITY_SCORE, labelMatch: [{ start: 0, end: label.length }], descriptionMatch: description ? [{ start: 0, end: description.length }] : undefined };
  if (query.values && query.values.length > 1) {
    let score = 0;
    const lm = [], dm = [];
    for (const piece of query.values) {
      const s = scoreSingle(label, description, piece, preferLabel, allowNonContiguous);
      if (!s.score) return { score: NO_MATCH };
      score += s.score;
      if (s.labelMatch) lm.push(...s.labelMatch);
      if (s.descriptionMatch) dm.push(...s.descriptionMatch);
    }
    return { score, labelMatch: normalizeMatches(lm), descriptionMatch: normalizeMatches(dm) };
  }
  return scoreSingle(label, description, query, preferLabel, allowNonContiguous);
}

function matchLength(m) { return m?.length ? m[m.length - 1].end - m[0].start : 0; }

function matchDistance(item, s) {
  let start = -1, end = -1;
  if (s.descriptionMatch?.length) start = s.descriptionMatch[0].start;
  else if (s.labelMatch?.length) start = s.labelMatch[0].start;
  if (s.labelMatch?.length) { end = s.labelMatch[s.labelMatch.length - 1].end; if (s.descriptionMatch?.length && item.description) end += item.description.length; }
  else if (s.descriptionMatch?.length) end = s.descriptionMatch[s.descriptionMatch.length - 1].end;
  return end - start;
}

// a, b: { item, s } with s = scoreItem(item, query). Negative = a first.
export function compareScored(a, b) {
  const sa = a.s.score, sb = b.s.score;
  if ((sa === PATH_IDENTITY_SCORE || sb === PATH_IDENTITY_SCORE) && sa !== sb) return sa === PATH_IDENTITY_SCORE ? -1 : 1;
  if (sa > LABEL_SCORE_THRESHOLD || sb > LABEL_SCORE_THRESHOLD) {
    if (sa !== sb) return sa > sb ? -1 : 1;
    if (sa < LABEL_PREFIX_SCORE_THRESHOLD && sb < LABEL_PREFIX_SCORE_THRESHOLD) {
      const la = a.s.labelMatch?.length ? matchLength(a.s.labelMatch) : 0, lb = b.s.labelMatch?.length ? matchLength(b.s.labelMatch) : 0;
      if (la && lb && la !== lb) return la - lb;
      if (la && !lb) return -1;
      if (lb && !la) return 1;
    }
    if (a.item.label.length !== b.item.label.length) return a.item.label.length - b.item.label.length;
  }
  if (sa !== sb) return sa > sb ? -1 : 1;
  const ha = Boolean(a.s.labelMatch?.length), hb = Boolean(b.s.labelMatch?.length);
  if (ha !== hb) return ha ? -1 : 1;
  const da = matchDistance(a.item, a.s), db = matchDistance(b.item, b.s);
  if (da && db && da !== db) return da - db;
  const lenA = a.item.label.length + a.item.description.length, lenB = b.item.label.length + b.item.description.length;
  if (lenA !== lenB) return lenA - lenB;
  return a.item.path.localeCompare(b.item.path);
}
