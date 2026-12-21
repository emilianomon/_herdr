// Default agent (_herdr). Copied into tab-namer, herdr-picker and pr-flow by bin/tab-namer-install.sh.
// The agent a new agent tab starts: Claude or Codex, the one most recently
// selected in the Cmd+P picker ("Default agent" toggle, or "New Claude / Codex terminal"). The toggle cycles Claude → Codex.
// Cmd+Shift+O (new Orchestrator) and the PR panel Fix button always start p1Model's harness: usage never picks one
// (AGENTS.md, NO AUTO HARNESS SWITCH). The launchers add model and effort.
// State: shared "herdr.default-agent" = "claude" | "codex" (kept in shared.json; missing = claude).
// Each starts through its launcher (bin/herdr-claude / herdr-codex); the list is terminal-icon.js HARNESSES.
import { shared, setShared } from "herdr";
import { HARNESSES, HARNESS_ORDER } from "./terminal-icon.js";

export const KEY = "herdr.default-agent";
const ORDER = HARNESS_ORDER;
export const AGENTS = HARNESSES;
export const defaultAgent = () => (shared(KEY) in AGENTS ? shared(KEY) : "claude");
export const otherAgent = () => ORDER[(ORDER.indexOf(defaultAgent()) + 1) % ORDER.length];
export const setDefaultAgent = (key) => setShared(KEY, key in AGENTS ? key : "claude");
export const launcher = () => AGENTS[defaultAgent()].launcher;

// Cmd+Shift+O and the PR panel Fix button: p1Model's harness (m = models.json; missing or unknown = claude).
// -> { key, launcher }.
export function orchestratorAgent(m) {
  const key = m?.p1Model?.harness in AGENTS ? m.p1Model.harness : "claude";
  return { key, launcher: AGENTS[key].launcher };
}
