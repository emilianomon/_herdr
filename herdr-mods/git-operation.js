import { shared, setShared } from "herdr";

const KEY = "herdr-git.busy", LEASE = 30_000, BEAT = 10_000;
export const operationId = ({ root, on }) => JSON.stringify([on ?? null, root]);
export const operationBusy = (ctx) => (shared(KEY) ?? {})[operationId(ctx)]?.expiresAt > Date.now();
export const anyOperationBusy = (now) => Object.values(shared(KEY) ?? {}).some((lock) => lock?.expiresAt > now);

export function acquireOperation(ctx, timer) {
  const id = operationId(ctx), now = Date.now();
  const locks = Object.fromEntries(Object.entries(shared(KEY) ?? {}).filter(([, lock]) => lock?.expiresAt > now));
  if (locks[id]) throw new Error("A Git or PR action is already running for this repository");
  const token = `${now}-${Math.random()}`;
  const held = () => (shared(KEY) ?? {})[id]?.token === token;
  const extend = () => setShared(KEY, { ...(shared(KEY) ?? {}), [id]: { token, expiresAt: Date.now() + LEASE } });
  const beat = timer.every(BEAT, (cx) => { if (cx.timer && held()) extend(); });
  setShared(KEY, { ...locks, [id]: { token, expiresAt: now + LEASE } });
  const verify = () => { if (!held()) throw new Error("The Git action expired; refresh and retry"); };
  return {
    verify,
    renew() { verify(); extend(); },
    release() {
      beat.cancel();
      const current = { ...(shared(KEY) ?? {}) };
      if (current[id]?.token === token) { delete current[id]; setShared(KEY, current); }
    },
  };
}

// GIT ACCOUNT OF THE URL (panels.md, PUSH / FETCH): the git args of every no-prompt network call (Fetch, Push, the PR
// panel's push and base fetch). A last credential helper: when no earlier helper answered and the remote URL names a
// user (`https://<user>@<host>/...`), the token of that gh account (`gh auth token --hostname --user`); gh's own
// helper answers only for its active account. No URL user, no gh or no such account: it answers nothing.
export const GH_URL_USER = ["-c", 'credential.helper=!f() { test "$1" = get || exit 0; h=; u=; while IFS== read -r k v; do case "$k" in host) h=$v;; username) u=$v;; esac; done; test -n "$h" && test -n "$u" && command -v gh >/dev/null 2>&1 || exit 0; t=$(gh auth token --hostname "$h" --user "$u" 2>/dev/null) && test -n "$t" && printf "username=%s\\npassword=%s\\n" "$u" "$t"; exit 0; }; f'];
