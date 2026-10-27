const languages = require("./languages.json");
const { DEFAULT_REQUEST_SCHEDULING, validateRequestScheduling } = require("../shared/request-scheduler.cjs");
const { normalizeRuntimeParameters } = require("../shared/runtime-parameters.cjs");
const { defaultPageSize, pageSizes } = require("../shared/log-pagination.json");
const fs = require("node:fs");
const { writePrivateFileAtomic } = require("./common/atomic-file.cjs");
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 420;
const SESSION_REFRESH_REMINDER_INTERVAL_MS = 48 * 60 * 60 * 1000;

const { normalizeContextPreferences } = require("../shared/context-preferences.cjs");
const { normalizeContextWindows } = require("../shared/context-budgets.cjs");
const { validatePendingSettings } = require("../shared/pending-settings.cjs");
const budgetOptions = require("../shared/context-budget-options.json");

const DEFAULT_STATE = Object.freeze({
  version: 1,
  pendingSettings: {},
  requestScheduling: DEFAULT_REQUEST_SCHEDULING,
  requestSchedulingRevision: 1,
  ...normalizeRuntimeParameters(),
  ...normalizeContextWindows(),
  language: null,
  onboardingComplete: false,
  githubOpened: false,
  autoStart: true,
  keepRunningOnClose: true,
  showBrowserDuringTurns: true,
  browserInteractionMode: "automatic",
  experimentalContextFiles: true,
  contextPreferenceSources: { files: "default", budget: "default" },
  experimentalContextTripleBudget: false,
  contextBudget: "web",
  experimentalSkillAttachments: false,
  experimentalFreshConversationPerTurn: false,
  useSavedChats: false,
  zeroRiskProEnabled: false,
  browserSmokePassed: false,
  browserSmokeVersion: null,
  sidebarOpen: true,
  sidebarWidth: 252,
  logPageSize: defaultPageSize,
  mcpGuideStep: 0,
  sessionRefreshReminderAt: null,
});

function nextSessionRefreshReminderAt(now = Date.now()) {
  if (!Number.isFinite(now)) throw new Error("Session refresh reminder time must be finite");
  return new Date(now + SESSION_REFRESH_REMINDER_INTERVAL_MS).toISOString();
}

function readState(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || parsed.version !== 1) return { ...DEFAULT_STATE };
    const state = { ...DEFAULT_STATE, ...parsed };
    try { state.requestScheduling = validateRequestScheduling(state.requestScheduling); }
    catch { state.requestScheduling = { ...DEFAULT_REQUEST_SCHEDULING }; }
    if (!Number.isSafeInteger(state.requestSchedulingRevision) || state.requestSchedulingRevision < 1) state.requestSchedulingRevision = 1;
    Object.assign(state, normalizeRuntimeParameters(parsed.runtimeParameters, parsed.runtimeParameterSources));
    try { state.pendingSettings = validatePendingSettings(parsed.pendingSettings ?? {}); }
    catch { state.pendingSettings = {}; }
    delete state.bridgeEnabled;
    delete state.xOpened;
    delete state.experimentalBiggerContext;
    // Preserve completed setup when a saved UI locale is retired.
    if (state.language === "zh-TW") state.language = "zh-CN";
    else if (state.language === "ja" || state.language === "ko") state.language = "en";
    if (state.language !== null && (typeof state.language !== "string" || !Object.hasOwn(languages, state.language))) {
      state.language = DEFAULT_STATE.language;
    }
    for (const key of [
      "onboardingComplete",
      "githubOpened",
      "autoStart",
      "keepRunningOnClose",
      "showBrowserDuringTurns",
      "experimentalContextFiles",
      "experimentalContextTripleBudget",
      "experimentalSkillAttachments",
      "experimentalFreshConversationPerTurn",
      "useSavedChats",
      "zeroRiskProEnabled",
      "browserSmokePassed",
      "sidebarOpen",
    ]) {
      if (typeof state[key] !== "boolean") state[key] = DEFAULT_STATE[key];
    }
    if (state.browserInteractionMode !== "automatic" && state.browserInteractionMode !== "manual") {
      state.browserInteractionMode = DEFAULT_STATE.browserInteractionMode;
    }
    if (state.coreSetupComplete !== true) {
      if (state.onboardingComplete !== true) state.browserInteractionMode = "automatic";
      state.zeroRiskProEnabled = false;
    }
    if (state.browserSmokeVersion !== null
      && (typeof state.browserSmokeVersion !== "string" || state.browserSmokeVersion.length > 128)) {
      state.browserSmokeVersion = DEFAULT_STATE.browserSmokeVersion;
    }
    if (!Number.isFinite(state.sidebarWidth)
      || state.sidebarWidth < SIDEBAR_MIN_WIDTH
      || state.sidebarWidth > SIDEBAR_MAX_WIDTH) {
      state.sidebarWidth = DEFAULT_STATE.sidebarWidth;
    }
    if (!Number.isInteger(state.mcpGuideStep) || state.mcpGuideStep < 0 || state.mcpGuideStep > 2) {
      state.mcpGuideStep = DEFAULT_STATE.mcpGuideStep;
    }
    if (!pageSizes.includes(state.logPageSize)) state.logPageSize = defaultPageSize;
    if (state.sessionRefreshReminderAt !== null
      && (typeof state.sessionRefreshReminderAt !== "string"
        || !Number.isFinite(Date.parse(state.sessionRefreshReminderAt)))) {
      state.sessionRefreshReminderAt = DEFAULT_STATE.sessionRefreshReminderAt;
    }
    for (const key of [
      "coreSetupComplete",
      "codexCatalogVerified",
      "mcpSetupComplete",
      "mcpRuntimeInstalled",
      "codexRestartRequired",
    ]) {
      if (state[key] !== undefined && typeof state[key] !== "boolean") delete state[key];
    }
    // Pass the stored budget, not the default: a legacy explicit standard choice has no contextBudget.
    const preferences = normalizeContextPreferences({ ...state, contextPreferenceSources: parsed.contextPreferenceSources,
      contextBudget: budgetOptions.budgets.includes(parsed.contextBudget) ? parsed.contextBudget : undefined,
      contextWindows: parsed.contextWindows, contextWindowSources: parsed.contextWindowSources });
    for (const key of ["experimentalContextFiles", "experimentalContextTripleBudget", "contextBudget", "contextPreferenceSources", "contextWindows", "contextWindowSources"]) state[key] = preferences[key];
    if (state.coreSetupComplete && ["fast", "standard"].some(key =>
      parsed.contextWindows?.[key] !== undefined && parsed.contextWindows[key] !== state.contextWindows[key])) {
      state.codexCatalogVerified = false;
      state.codexRestartRequired = true;
    }
    return state;
  } catch {
    return { ...DEFAULT_STATE };
  }
}

function writeState(filePath, state) {
  writePrivateFileAtomic(filePath, `${JSON.stringify(state, null, 2)}\n`);
}

function validateSidebarState(value) {
  if (!value || typeof value !== "object" || typeof value.open !== "boolean") {
    throw new Error("Sidebar state is invalid");
  }
  if (!Number.isFinite(value.width) || value.width < SIDEBAR_MIN_WIDTH || value.width > SIDEBAR_MAX_WIDTH) {
    throw new Error(`Sidebar width must be between ${SIDEBAR_MIN_WIDTH} and ${SIDEBAR_MAX_WIDTH}`);
  }
  return { sidebarOpen: value.open, sidebarWidth: Math.round(value.width) };
}

function validateLogPageSize(value) {
  if (!pageSizes.includes(value)) throw new Error("Unsupported log page size");
  return value;
}

function createStateStore(filePath) {
  let state = readState(filePath);
  let observer;
  return {
    observeChanges(callback) { observer = callback; },
    read() {
      return structuredClone(state);
    },
    update(patch) {
      const next = { ...state, ...patch, version: 1 };
      writeState(filePath, next);
      const changed = Object.keys(patch).filter(key => ["language", "autoStart", "keepRunningOnClose", "browserInteractionMode", "experimentalContextFiles", "experimentalContextTripleBudget", "contextBudget", "experimentalSkillAttachments", "experimentalFreshConversationPerTurn", "useSavedChats", "zeroRiskProEnabled"].includes(key) && state[key] !== next[key]);
      const changes = changed.map(changedKey => ({ changedKey, previous: state[changedKey], next: next[changedKey] }));
      state = next;
      if (changes.length) { try { observer?.({ changes, outcome: "persisted" }); } catch {} }
      return structuredClone(next);
    },
  };
}

module.exports = {
  SESSION_REFRESH_REMINDER_INTERVAL_MS,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  createStateStore,
  nextSessionRefreshReminderAt,
  validateSidebarState,
  validateLogPageSize,
};
