import { View, div } from "gpui-kit";
import { appHome, checking, exec, shared, setShared } from "herdr";
import { anyOperationBusy } from "./git-operation.js";

const CHECK_MS = 60_000;
const LOOP_STARTS = 3;
const LOOP_MS = 600_000;
const PAUSE_MS = 3_600_000;
const STATE = "mem-guard.engine";
const MARK = "__memGuardEngine";
const TOUCH_SH = '(sleep 0.2; touch -c "$1") >/dev/null 2>&1 &';
const LOG_SH = 'mkdir -p "$1" && printf "%s app=%s %s\\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" "$3" >> "$1/engine.log"';

export default class MemGuard extends View {
  init(_props, cx) {
    if (checking()) return;
    if (!globalThis[MARK]) {
      globalThis[MARK] = true;
      this.engineStarted().catch((e) => console.log(`mem-guard: engine start not recorded: ${e?.message ?? e}`));
    }
    cx.timer.every(CHECK_MS, () => this.check());
  }

  async engineStarted() {
    const app = (await this.sh("echo $PPID")).trim();
    const now = Date.now(), last = shared(STATE);
    const replaced = last?.app === app;
    const starts = (replaced ? last.starts : []).filter((at) => now - at < LOOP_MS).concat(now);
    const paused = starts.length >= LOOP_STARTS;
    setShared(STATE, { app, starts, pausedUntil: paused ? now + PAUSE_MS : replaced ? last.pausedUntil : 0, replacedAt: replaced ? now : 0 });
    const what = replaced ? "engine replaced" : "app started";
    await this.sh(LOG_SH, `${appHome()}/data/mem-guard`, app, paused ? `${what}; paused for ${PAUSE_MS / 60_000} min` : what);
  }

  async sh(script, ...args) {
    const r = await exec("sh", ["-c", script, "sh", ...args]);
    if (r.code !== 0) throw new Error(r.stderr || `exit ${r.code}`);
    return r.stdout;
  }

  check(now = Date.now()) {
    if (now < (shared(STATE)?.pausedUntil ?? 0) || anyOperationBusy(now)) return;
    this.sh(TOUCH_SH, `${appHome()}/mods/mem-guard/main.js`).catch((e) => console.log(`mem-guard: check failed: ${e?.message ?? e}`));
  }

  render() {
    return div();
  }
}
