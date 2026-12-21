// Space notes (_herdr, SPACE NOTES): pure rules of the notes index, no Herdr imports (space-notes/check-notes.cjs).
// Index (data/space-notes/index.json) = { <space id>: { name, seen } }: one entry per space that has a note file
// (<space id>.md). The controller copy of the mod applies cleanupPlan() every TICK_MS:
//   closed   a local space seen live earlier in this session, missing for CLOSE_TICKS ticks in a row, while the local
//            layout is ready and no shutdown runs (_herdr/.session/frozen absent): its note goes to the trash.
//   adopt    an entry whose space is gone and whose name matches a live local space with no note (a restore gave the
//            space a new id): the note moves to the new id.
//   orphan   an entry whose space has been gone ORPHAN_MS: trash.
//   refresh  a live entry's name follows its space; `seen` is written at most once a day.

export const TICK_MS = 3000;
export const CLOSE_TICKS = 2;
export const ORPHAN_MS = 30 * 86400000;
export const SEEN_STEP_MS = 86400000;
export const TRASH_MS = 7 * 86400000;

export function parseIndex(text) {
  try {
    const value = JSON.parse(text ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out = {};
    for (const [id, e] of Object.entries(value)) {
      if (typeof id === "string" && id && e && typeof e === "object") out[id] = { name: typeof e.name === "string" ? e.name : "", seen: Number(e.seen) || 0 };
    }
    return out;
  } catch { return {}; }
}

// `live`: [{ id, name }] local spaces now. `seen`: Set of ids seen live in an earlier tick of this session (mutated:
// the live ids are added; an id gone while not safe is dropped). `missing`: Map id -> ticks missing in a row
// (mutated). `safe`: no shutdown runs (_herdr/.session/frozen absent). `ready`: the local layout is ready. Returns { index, trash: [id], adopt: [[from, to]] }; index === null when nothing changed.
export function cleanupPlan({ index, live, seen, missing, safe, now, ready = true }) {
  // The local layout not ready (loading, herdr-core offline): no decision at all. Every id seen so far is forgotten, so
  // a space that comes back under its id keeps its note and one gone meanwhile is adopted by name or ages out.
  if (!ready) { seen.clear(); missing.clear(); return { index: null, trash: [], adopt: [] }; }
  const liveIds = new Map(live.map((s) => [s.id, s.name ?? ""]));
  const next = { ...index };
  const trash = [], adopt = [];
  let changed = false;
  for (const id of [...missing.keys()]) if (liveIds.has(id) || !(id in index)) missing.delete(id);
  for (const [id, e] of Object.entries(index)) {
    if (liveIds.has(id)) {
      const name = liveIds.get(id);
      const seenAt = now - e.seen < SEEN_STEP_MS ? e.seen : now;
      if (name !== e.name || seenAt !== e.seen) { next[id] = { name, seen: seenAt }; changed = true; }
      continue;
    }
    if (seen.has(id)) {
      // Closed while Herdr runs: only when safe, after CLOSE_TICKS ticks. Gone while not safe (a shutdown, the layout
      // lost): forgotten, so the restore's new space can adopt the note by name.
      if (!safe) { seen.delete(id); missing.delete(id); continue; }
      const ticks = (missing.get(id) ?? 0) + 1;
      missing.set(id, ticks);
      if (ticks >= CLOSE_TICKS) { delete next[id]; trash.push(id); missing.delete(id); seen.delete(id); changed = true; }
    }
  }
  // Adopt by name: a gone entry (never seen this session) whose name a live space with no note carries.
  const taken = new Set(Object.keys(next).filter((id) => liveIds.has(id)));
  for (const [id, e] of Object.entries(next)) {
    if (liveIds.has(id) || seen.has(id) || !e.name) continue;
    const match = live.find((s) => s.name === e.name && !taken.has(s.id) && !(s.id in next));
    if (match) {
      delete next[id];
      next[match.id] = { name: e.name, seen: now };
      taken.add(match.id);
      adopt.push([id, match.id]);
      changed = true;
    } else if (now - e.seen >= ORPHAN_MS) {
      delete next[id];
      trash.push(id);
      changed = true;
    }
  }
  for (const s of live) seen.add(s.id);
  return { index: changed ? next : null, trash, adopt };
}

// The trash files (`<id>-<ms>.md`) older than TRASH_MS.
export function expiredTrash(names, now) {
  return names.filter((n) => {
    const at = Number(/-(\d+)\.md$/.exec(n)?.[1]);
    return at > 0 && now - at >= TRASH_MS;
  });
}
