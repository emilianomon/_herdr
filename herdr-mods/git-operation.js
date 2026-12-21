import { shared, setShared } from "herdr";

const KEY = "herdr-git.busy", LEASE = 30_000, BEAT = 10_000;
export const operationId = ({ root, on }) => JSON.stringify([on ?? null, root]);
export const operationBusy = (ctx) => (shared(KEY) ?? {})[operationId(ctx)]?.expiresAt > Date.now();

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
