// The shared values one copy of a mod writes and reads (_herdr; herdr-questions, herdr-feedbacks, the suggestion cards of
// space-notes). Right after a write this copy's own value until the shared state reads it back (at most 2 s, so a lost
// write never keeps this copy apart from the others): a quick next pick never rebuilds from an older draft. Only while
// the shared value is still the one before that write: any other value is another copy's write, taken as it is.
import { shared, setShared } from "herdr";

const OWN_WRITE_MS = 2000;

export class OwnWrites {
  constructor() { this.last = {}; } // shared key -> { value, base, at }: this copy's last write

  get(key) {
    const s = shared(key) ?? {}, p = this.last[key];
    if (p && Date.now() - p.at < OWN_WRITE_MS && JSON.stringify(s) === p.base) return p.value;
    delete this.last[key];
    return s;
  }

  set(key, value) {
    this.last[key] = { value, base: JSON.stringify(shared(key) ?? {}), at: Date.now() };
    setShared(key, value);
  }
}
