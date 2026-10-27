const { normalizeContextWindows } = require("./context-budgets.cjs");
const budgetOptions = require("./context-budget-options.json");
// Persisted values alone do not prove a user choice. Only an explicit source does.
function normalizeContextPreferences(config) {
  for (const key of ["experimentalContextFiles", "experimentalContextTripleBudget", "experimentalBiggerContext"]) {
    if (config[key] !== undefined && typeof config[key] !== "boolean") throw new Error(`Invalid ${key}`);
  }
  if (config.contextBudget !== undefined && !budgetOptions.budgets.includes(config.contextBudget)) {
    throw new Error("Invalid contextBudget");
  }
  const sources = config.contextPreferenceSources;
  if (sources !== undefined && (!sources || typeof sources !== "object" || Array.isArray(sources))) {
    throw new Error("Invalid contextPreferenceSources");
  }
  const filesSource = sources?.files === "user" ? "user" : "default";
  let budgetSource = sources?.budget === "user" ? "user" : "default";
  if (filesSource === "user" && typeof config.experimentalContextFiles !== "boolean") throw new Error("Missing user experimentalContextFiles");
  // Before the web-safe budget, a user choice was stored only as the triple flag; false meant standard.
  if (budgetSource === "user" && config.contextBudget === undefined && typeof config.experimentalContextTripleBudget !== "boolean") {
    throw new Error("Missing user contextBudget");
  }
  const supported = config.browserInteractionMode !== "manual" && config.solAvailable !== false;
  const files = filesSource === "user" ? config.experimentalContextFiles : supported;
  if (files && !supported) throw new Error(`${config.browserInteractionMode === "manual" ? "Zero Risk" : "Luna"} does not support Context as File`);
  // A version that predates contextBudget writes only the triple flag. When the two disagree the
  // flag is the later write: true selects triple, and false clears a stored triple to standard.
  let requested = config.contextBudget;
  if (config.experimentalContextTripleBudget === true) requested = "triple";
  else if (config.experimentalContextTripleBudget === false && requested === "triple") requested = "standard";
  let budget = budgetSource === "user" ? requested ?? "standard" : budgetOptions.defaultBudget;
  // Turning transport off clears the triple budget, including its provenance.
  if (!files && budget === "triple") {
    budget = budgetOptions.defaultBudget;
    budgetSource = "default";
  }
  const next = { ...config, ...normalizeContextWindows(config), experimentalContextFiles: files, contextBudget: budget,
    experimentalContextTripleBudget: budget === "triple", contextPreferenceSources: { files: filesSource, budget: budgetSource } };
  delete next.experimentalBiggerContext;
  return next;
}

module.exports = { normalizeContextPreferences };
