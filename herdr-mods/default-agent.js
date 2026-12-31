// The agent of a new Orchestrator (_herdr). Copied into tab-namer by bin/tab-namer-install.sh.
// Cmd+Shift+O (new Orchestrator) always starts p1Model's harness: usage never picks one (AGENTS.md, NO AUTO HARNESS
// SWITCH). The launchers add model and effort.
// Each starts through its launcher (bin/herdr-claude / herdr-codex); the list is terminal-icon.js HARNESSES.
import { HARNESSES } from "./terminal-icon.js";

// Cmd+Shift+O: p1Model's harness (m = models.json; missing or unknown = claude).
// -> { key, launcher }.
export function orchestratorAgent(m) {
  const key = m?.p1Model?.harness in HARNESSES ? m.p1Model.harness : "claude";
  return { key, launcher: HARNESSES[key].launcher };
}
