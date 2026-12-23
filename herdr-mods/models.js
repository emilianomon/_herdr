// Model constants (_herdr/models.json, the one place that names the models; bin/models.py reads the same file).
//   p1Model / p2Model = { harness, model, effort }   agents
//   cheapModel = { harness: "claude", model, effort }     quick `claude -p` routines (commit message, PR text), run at its effort
//   claudeReviewModel / codexReviewModel  _herdr's own reviewer subagents per harness (bin/models.py sync-agents)
//   claudeImpartialityModel  the impartiality-check reviewer on Claude (bin/models.py sync-agents)
import { readTextFile } from "herdr";
import { HERDR_DIR } from "./config.js";

const ROLES = ["cheapModel", "cheapFallbackModel", "p1Model", "p2Model", "claudeReviewModel", "codexReviewModel", "claudeImpartialityModel"];
const ALIASES = new Set(["default", "best", "fable", "opus", "sonnet", "haiku", "opusplan"]);
const isAlias = (model) => typeof model === "string" && ALIASES.has(model.trim().toLowerCase().replace(/\[1m\]$/, ""));

export async function models() {
  const data = JSON.parse(await readTextFile(`${HERDR_DIR}/models.json`));
  for (const role of ROLES) {
    if (isAlias(data[role]?.model)) throw new Error(`models.json: ${role} model "${data[role].model}" is an alias; use a specific version`);
  }
  return data;
}
export const cheapModel = async () => (await models()).cheapModel.model;
// The cheap model's effort ("" when unset: `claude -p` then takes the per-model settings default).
export const cheapEffort = async () => (await models()).cheapModel.effort ?? "";
