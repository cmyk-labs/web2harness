const test = require("node:test");
const assert = require("node:assert/strict");
const { StartupState } = require("../../electron/startup-state.cjs");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const main = fs.readFileSync(path.join(__dirname, "../../electron/main.cjs"), "utf8");
const { createQuitCoordinator } = require("../../electron/runtime/quit-coordinator.cjs");
// Exercise the real dependency wiring as well as the coordinator's behavioral suite.
function installQuit(sandbox) {
  Object.assign(sandbox, { createQuitCoordinator, send() {}, startupLogger: null, safeDetail: value => value });
  const begin = main.indexOf("const quitCoordinator = createQuitCoordinator({");
  const end = main.indexOf("async function start()", begin);
  assert.ok(begin >= 0 && end > begin);
  vm.runInNewContext(main.slice(begin, end), sandbox);
}

test("storage measurement remains available during startup and failure; cleanup waits for readiness", () => {
  const state = new StartupState();
  for (const failed of [false, true]) {
    if (failed) state.fail(new Error("fixture failure"));
    assert.doesNotThrow(() => state.assertAvailable("launcher:storage-usage"));
    assert.throws(() => state.assertAvailable("launcher:clear-caches"));
  }
  state.ready();
  assert.doesNotThrow(() => state.assertAvailable("launcher:clear-caches"));
});

test("initial shell snapshot is available without runtime or browser construction", async () => {
  let snapshot;
  const state = { language: "en", onboardingComplete: true };
  vm.runInNewContext(main.slice(main.indexOf('handle("launcher:snapshot",'), main.indexOf('handle("launcher:set-language",')), {
    createQueueSettingsSaver: require("../../electron/runtime/queue-settings.cjs").createQueueSettingsSaver,
    createPendingSettings: require("../../electron/runtime/pending-settings.cjs").createPendingSettings, licenseController: {},
    handle: (channel, handler) => { if (channel === "launcher:snapshot") snapshot = handler; },
    startup: new StartupState(), startupFailed: false, runtimeHost: null, browserHost: null, requestQueue: null,
    quitting: false, quitCoordinator: { snapshot: () => ({ status: "idle", admissionClosed: false }) },
    LAUNCHER_PROFILE: { kind: "development", codexHome: "/fixture/codex" }, CORE_HOME: "/fixture/core",
    launcherUserData: "/fixture/launcher", stateStore: { read: () => state }, logger: { recent: () => [] },
    GITHUB_URL: "", projectLinks: require("../../electron/project-links.cjs").projectLinks,
    CONNECTORS_URL: "", TUNNELS_URL: "", KEYS_URL: "",
    process: { platform: "win32" }, app: { isPackaged: true, getVersion: () => "test" },
    smokePassedThisSession: false, smokePassedForCurrentVersion: () => false, lastOperation: null, updateController: null,
  });
  const result = await snapshot();
  assert.equal(result.state, state);
  assert.equal(result.startup.status, "preparing");
  assert.equal(result.browser, null);
});

test("quit waits for the installation transaction and prevents startup continuation", async () => {
  let finish;
  const calls = [];
  const sandbox = {
    exitCommitted: false, quitting: false, diagnosticHistory: null,
    updateController: { stop: () => calls.push("updates stopped") },
    runtimePreparation: new Promise(resolve => { finish = resolve; }), runtimeHost: null, browserHost: null, requestQueue: null, browserControl: null,
    runtimeSupervisor: { shutdown: async () => { calls.push("shutdown"); return { status: "stopped" }; } },
    stopCatalogVerificationMonitor() {}, app: { quit: () => calls.push("quit") },
    showMainWindow() {}, publishOperation: () => assert.fail("Quit should succeed"),
  };
  installQuit(sandbox);
  const quitting = sandbox.requestQuit();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sandbox.quitting, true);
  assert.deepEqual(calls, []);
  finish();
  assert.equal((await quitting).ok, true);
  assert.deepEqual(calls, ["shutdown", "updates stopped", "quit"]);
});

for (const shutdownFails of [false, true]) test(`package smoke follows normal shutdown before closing its window (failure=${shutdownFails})`, async () => {
  const calls = [];
  let browserDestroyed = false;
  let windowDestroyed = false;
  const sandbox = {
    requestQueue: null, Error, exitCommitted: false, quitting: false, runtimePreparation: Promise.resolve(), diagnosticHistory: null,
    updateController: { stop: () => calls.push("updates stopped") },
    runtimeRootProvider: () => "/fixture/runtime", runtimeHost: { currentOperation: () => null },
    runtimeSupervisor: { runtimeCommand: () => ({ executable: "/fixture/bun", args: ["--version"], cwd: "/fixture" }),
      shutdown: async () => { calls.push("runtime stopped"); return { status: "stopped" }; } },
    browserHost: { currentOperation: () => null,
      persistSession: async () => {
        assert.equal(browserDestroyed, false);
        assert.equal(windowDestroyed, false);
        if (shutdownFails) throw new Error("Fixture persistence failure");
        calls.push("session saved");
      },
      destroy: () => { browserDestroyed = true; calls.push("browser closed"); } },
    browserControl: { close: async () => calls.push("control closed") },
    mainWindow: { destroy: () => { windowDestroyed = true; calls.push("window closed"); } },
    app: { isPackaged: true, getVersion: () => "1.0.0", quit: () => {
      assert.equal(sandbox.exitCommitted, true, "before-quit must not intercept completed shutdown");
      windowDestroyed = true; calls.push("quit");
    } },
    spawnSync: () => ({ status: 0, stdout: "1.0.0\n", stderr: "" }),
    fs: { mkdirSync() {}, writeFileSync: () => calls.push("verified marker") }, path,
    process: { platform: "fixture", argv: ["--launcher-smoke-test"], env: { WEB2HARNESS_SMOKE_FILE: path.resolve("fixture-ready.json") } },
    licenseController: {}, verifyUnactivatedPackage: async () => calls.push("verified marker"),
    logger: { info() {} }, stopCatalogVerificationMonitor() {},
    showMainWindow() {}, publishOperation() {},
  };
  installQuit(sandbox);
  const branch = main.slice(main.indexOf('  if (process.argv.includes("--launcher-smoke-test")) {'), main.indexOf("  // Activation precedes"));
  assert.ok(branch.includes("verifyUnactivatedPackage"));
  const result = vm.runInNewContext(`(async () => { ${branch} })()`, sandbox);
  if (shutdownFails) {
    await assert.rejects(result, /Package smoke shutdown failed: Quit failed at session: Fixture persistence failure/);
    assert.equal(windowDestroyed, false);
    assert.equal(browserDestroyed, false);
    assert.deepEqual(calls, ["verified marker", "runtime stopped"]);
  } else {
    await result;
    assert.deepEqual(calls, ["verified marker", "runtime stopped", "session saved", "browser closed", "control closed", "updates stopped", "quit"]);
    assert.equal(windowDestroyed, true);
  }
});

for (const smoke of [false, true]) test(`preparation failure preserves diagnostics only for interactive startup (smoke=${smoke})`, async () => {
  const calls = [];
  const startup = new StartupState();
  const sandbox = {
    start: async () => { throw new Error("Fixture disk error"); }, startup, startupFailed: false,
    startupLogger: { error: () => calls.push("logged"), warn() {} }, rendererLoaded: true, quitting: false,
    mainWindow: { isDestroyed: () => false }, browserHost: { destroy: () => calls.push("browser closed") },
    browserControl: { close: async () => calls.push("control closed") },
    fs: { appendFileSync() {} }, path, app: { getPath: () => "/fixture/logs", exit: () => calls.push("exited") },
    process: { argv: smoke ? ["--launcher-smoke-test"] : [] }, showMainWindow: () => calls.push("shown"),
  };
  vm.runInNewContext(main.slice(main.indexOf("void start().catch(")), sandbox);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(startup.snapshot().status, "failed");
  assert.deepEqual(calls, ["logged", "browser closed", "control closed", smoke ? "exited" : "shown"]);
  if (!smoke) assert.equal(sandbox.browserHost, null);
});

test("settings and diagnostics remain available while runtime actions fail closed until initialization completes", () => {
  const events = [];
  const startup = new StartupState(state => events.push(state));
  for (const status of ["preparing", "failed"]) {
    if (status === "failed") startup.fail(new Error("Access denied"));
    for (const channel of ["snapshot", "set-language", "logs", "export-logs", "window-state", "set-preference"]) {
      assert.doesNotThrow(() => startup.assertAvailable(`launcher:${channel}`));
    }
    for (const channel of ["setup-core", "browser-login", "browser-authentication", "doctor", "uninstall-integration", "new-runtime-operation"]) {
      assert.throws(() => startup.assertAvailable(`launcher:${channel}`), /Workspace/);
    }
  }
  startup.update({ stage: "verifying-copy", elapsedMs: 10, completedFiles: 2, totalFiles: 5 });
  assert.equal(startup.snapshot().status, "preparing");
  assert.equal(events.at(-1).completedFiles, 2);
  startup.ready();
  assert.doesNotThrow(() => startup.assertAvailable("launcher:setup-core"));
});
