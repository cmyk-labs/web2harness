const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { normalizeRuntimeParameters } = require("../../shared/runtime-parameters.cjs");

test("legacy custom windows normalize and invalidate the catalog while preserving explicit budget choice", t => {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "web2harness-budget-migration-"));
  t.after(() => { assert.equal(path.dirname(root), parent); assert.match(path.basename(root), /^web2harness-budget-migration-/); fs.rmSync(root, { recursive: true }); });
  const file = path.join(root, "state.json");
  for (const triple of [false, true]) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, coreSetupComplete: true, language: "zh-CN",
      contextWindows: { fast: 96000, standard: 300000 }, contextWindowSources: { fast: "user", standard: "user" },
      experimentalContextFiles: true, experimentalContextTripleBudget: triple,
      contextPreferenceSources: { files: "user", budget: "user" }, codexCatalogVerified: true }));
    const state = createStateStore(file).read();
    assert.deepEqual(state.contextWindows, { fast: 80000, standard: 272000 });
    assert.equal(state.experimentalContextTripleBudget, triple);
    assert.equal(state.contextBudget, triple ? "triple" : "standard", "a legacy explicit choice survives the web-safe default");
    assert.equal(state.language, "zh-CN");
    assert.equal(state.codexCatalogVerified, false);
    assert.equal(state.codexRestartRequired, true);
    assert.equal(require("../../shared/config-migration.cjs").needsRuntimeConfigMigration({ version: 5, contextWindows: { fast: 96000, standard: 300000 } }), true);
  }
});

test("runtime parameter values and their user sources survive a store restart", t => {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "web2harness-runtime-parameters-")), file = path.join(root, "state.json");
  t.after(() => { assert.equal(path.dirname(root), parent); assert.match(path.basename(root), /^web2harness-runtime-parameters-/); fs.rmSync(root, { recursive: true }); });
  const store = createStateStore(file);
  const state = store.read();
  store.update({ runtimeParameters: { ...state.runtimeParameters, idleTabMinutes: 120, maxRetries: 0 },
    runtimeParameterSources: { ...state.runtimeParameterSources, idleTabMinutes: "user", maxRetries: "user" } });
  const loaded = createStateStore(file).read();
  assert.equal(loaded.runtimeParameters.idleTabMinutes, 120);
  assert.equal(loaded.runtimeParameters.maxRetries, 0);
  assert.equal(loaded.runtimeParameterSources.maxRetries, "user");
});
const {
  SESSION_REFRESH_REMINDER_INTERVAL_MS,
  createStateStore,
  nextSessionRefreshReminderAt,
  validateSidebarState,
  validateLogPageSize,
} = require("../../electron/state.cjs");

test("log page size is validated at IPC, persisted, and defaults safely for old or corrupt settings", t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "web2harness-log-page-size-")), file = path.join(root, "state.json");
  t.after(() => { assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir())); assert.match(path.basename(root), /^web2harness-log-page-size-/); fs.rmSync(root, { recursive: true }); });
  const main = fs.readFileSync(path.join(__dirname, "../../electron/main.cjs"), "utf8"), handlers = {};
  const store = createStateStore(file);
  vm.runInNewContext(main.slice(main.indexOf('handle("launcher:set-preference",'), main.indexOf('handle("launcher:sidebar-state",')), {
    handle: (name, callback) => { handlers[name] = callback; }, stateStore: store, validateLogPageSize,
  });
  const set = value => handlers["launcher:set-preference"]({}, "logPageSize", value);
  assert.equal(store.read().logPageSize, 100);
  for (const value of [25, 50, 100, 200]) { set(value); assert.equal(createStateStore(file).read().logPageSize, value); }
  for (const value of [0, 26, 1000000, "50", true, null, undefined]) {
    assert.throws(() => set(value), /Unsupported log page size/);
    assert.equal(store.read().logPageSize, 200); assert.equal(createStateStore(file).read().logPageSize, 200);
  }
  for (const value of [undefined, null, "200", 999]) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, logPageSize: value, language: "zh-CN", keepRunningOnClose: false }));
    const state = createStateStore(file).read();
    assert.equal(state.logPageSize, 100); assert.equal(state.language, "zh-CN"); assert.equal(state.keepRunningOnClose, false);
  }
});

test("launcher state persists onboarding, language, and autostart atomically", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-launcher-state-"));
  const file = path.join(root, "state.json");
  try {
    const store = createStateStore(file);
    assert.deepEqual(store.read(), {
      version: 1,
      requestScheduling: { maxConcurrent: 4, queueTimeoutMinutes: 30, minSendIntervalSeconds: 3 },
      requestSchedulingRevision: 1,
      pendingSettings: {},
      ...normalizeRuntimeParameters(),
      contextWindows: { fast: 80000, standard: 272000 },
      contextWindowSources: { fast: "default", standard: "default" },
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
      logPageSize: 100,
      mcpGuideStep: 0,
      sessionRefreshReminderAt: null,
    });
    store.update({
      language: "zh-CN",
      onboardingComplete: true,
      keepRunningOnClose: false,
      browserSmokePassed: true,
      browserSmokeVersion: "0.2.0",
      useSavedChats: false,
    });
    assert.deepEqual(createStateStore(file).read(), {
      version: 1,
      requestScheduling: { maxConcurrent: 4, queueTimeoutMinutes: 30, minSendIntervalSeconds: 3 },
      requestSchedulingRevision: 1,
      pendingSettings: {},
      ...normalizeRuntimeParameters(),
      contextWindows: { fast: 80000, standard: 272000 },
      contextWindowSources: { fast: "default", standard: "default" },
      language: "zh-CN",
      onboardingComplete: true,
      githubOpened: false,
      autoStart: true,
      keepRunningOnClose: false,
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
      browserSmokePassed: true,
      browserSmokeVersion: "0.2.0",
      sidebarOpen: true,
      sidebarWidth: 252,
      logPageSize: 100,
      mcpGuideStep: 0,
      sessionRefreshReminderAt: null,
    });
    store.update({ useSavedChats: true });
    assert.equal(createStateStore(file).read().useSavedChats, true, "explicit history preference survives reload");
    store.update({ useSavedChats: false });
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...saved, xOpened: true }));
    const upgraded = createStateStore(file).read();
    assert.equal(Object.hasOwn(upgraded, "xOpened"), false);
    assert.equal(upgraded.onboardingComplete, true, "retired social state must not repeat onboarding");
    assert.equal(upgraded.useSavedChats, false, "explicit preferences survive social-state retirement");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.equal(fs.readdirSync(root).some(name => name.includes(".tmp-")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sidebar state accepts only bounded native shell dimensions", () => {
  assert.deepEqual(validateSidebarState({ open: false, width: 300.4 }), {
    sidebarOpen: false,
    sidebarWidth: 300,
  });
  assert.throws(() => validateSidebarState({ open: "yes", width: 300 }), /invalid/);
  assert.throws(() => validateSidebarState({ open: true, width: 100 }), /between 240 and 420/);
  assert.throws(() => validateSidebarState({ open: true, width: 900 }), /between 240 and 420/);
});

test("every supported launcher language survives a state update and reload", () => {
  const languages = require("../../electron/languages.json");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-locale-state-"));
  const file = path.join(root, "state.json");
  try {
    for (const language of Object.keys(languages)) {
      const store = createStateStore(file);
      store.update({ language, onboardingComplete: true });
      assert.equal(createStateStore(file).read().language, language);
      assert.equal(createStateStore(file).read().onboardingComplete, true);
    }
    for (const [language, expected] of [["zh-TW", "zh-CN"], ["ja", "en"], ["ko", "en"]]) {
      const saved = { version: 1, language, onboardingComplete: true, coreSetupComplete: true,
        browserInteractionMode: "manual", keepRunningOnClose: false };
      fs.writeFileSync(file, JSON.stringify(saved));
      const store = createStateStore(file);
      assert.equal(store.read().language, expected);
      assert.equal(store.read().onboardingComplete, true);
      assert.equal(store.read().coreSetupComplete, true);
      assert.equal(store.read().browserInteractionMode, "manual");
      assert.equal(store.read().keepRunningOnClose, false);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), saved, "read must not rewrite settings");
      store.update({ sidebarOpen: false });
      assert.equal(createStateStore(file).read().language, expected);
    }
    for (const language of ["__proto__", "constructor", "unknown", [], {}]) {
      fs.writeFileSync(file, JSON.stringify({ version: 1, language, onboardingComplete: true }));
      const state = createStateStore(file).read();
      assert.equal(state.language, null);
      assert.equal(state.onboardingComplete, true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("persisted sidebar corruption is repaired without changing the rest of launcher state", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-sidebar-state-"));
  const file = path.join(root, "state.json");
  try {
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      language: "zh-CN",
      onboardingComplete: "yes",
      autoStart: "yes",
      experimentalFreshConversationPerTurn: "true",
      bridgeEnabled: false,
      browserSmokePassed: "yes",
      browserSmokeVersion: { invalid: true },
      sidebarOpen: "yes",
      sidebarWidth: 900,
      mcpGuideStep: 99,
      sessionRefreshReminderAt: "not-a-date",
      coreSetupComplete: "yes",
    }));
    assert.deepEqual(createStateStore(file).read(), {
      version: 1,
      requestScheduling: { maxConcurrent: 4, queueTimeoutMinutes: 30, minSendIntervalSeconds: 3 },
      requestSchedulingRevision: 1,
      pendingSettings: {},
      ...normalizeRuntimeParameters(),
      contextWindows: { fast: 80000, standard: 272000 },
      contextWindowSources: { fast: "default", standard: "default" },
      language: "zh-CN",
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
      logPageSize: 100,
      mcpGuideStep: 0,
      sessionRefreshReminderAt: null,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("browser interaction defaults to Automatic and preserves a completed onboarding choice", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "web2harness-interaction-state-"));
  const file = path.join(root, "state.json");
  try {
    const store = createStateStore(file);
    assert.equal(store.read().browserInteractionMode, "automatic");
    store.update({ browserInteractionMode: "manual", onboardingComplete: true });
    assert.equal(createStateStore(file).read().browserInteractionMode, "manual");
    assert.equal(createStateStore(file).read().zeroRiskProEnabled, false);
    store.update({ coreSetupComplete: true, zeroRiskProEnabled: true, experimentalFreshConversationPerTurn: true });
    assert.equal(createStateStore(file).read().zeroRiskProEnabled, true);
    assert.equal(createStateStore(file).read().experimentalFreshConversationPerTurn, true);
    store.update({ browserInteractionMode: "automatic" });
    assert.equal(createStateStore(file).read().experimentalFreshConversationPerTurn, true);
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      browserInteractionMode: "manual",
      zeroRiskProEnabled: true,
    }));
    assert.equal(createStateStore(file).read().browserInteractionMode, "automatic");
    assert.equal(createStateStore(file).read().zeroRiskProEnabled, false);
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      onboardingComplete: true,
      browserInteractionMode: "manual",
    }));
    assert.equal(createStateStore(file).read().browserInteractionMode, "manual");
    fs.writeFileSync(file, JSON.stringify({ version: 1, browserInteractionMode: "unsafe" }));
    assert.equal(createStateStore(file).read().browserInteractionMode, "automatic");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("session refresh reminders are deferred by exactly 48 hours", () => {
  const now = Date.UTC(2026, 7, 5, 12, 0, 0);
  assert.equal(SESSION_REFRESH_REMINDER_INTERVAL_MS, 48 * 60 * 60 * 1000);
  assert.equal(nextSessionRefreshReminderAt(now), "2026-08-07T12:00:00.000Z");
  assert.throws(() => nextSessionRefreshReminderAt(Number.NaN), /must be finite/);
});


test("legacy context preference migrates to files with standard budget and never retains old keys", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-context-file-state-"));
  const file = path.join(root, "state.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, experimentalBiggerContext: true }));
  let state = createStateStore(file).read();
  assert.equal(state.experimentalContextFiles, true);
  assert.equal(state.experimentalContextTripleBudget, false);
  assert.equal(Object.hasOwn(state, "experimentalBiggerContext"), false);
  fs.writeFileSync(file, JSON.stringify({ version: 1, experimentalBiggerContext: true, experimentalContextFiles: false, experimentalContextTripleBudget: true }));
  state = createStateStore(file).read();
  assert.equal(state.experimentalContextFiles, true);
  assert.equal(state.experimentalContextTripleBudget, false);
  fs.unlinkSync(file);
  fs.rmdirSync(root);
});
