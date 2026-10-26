"use strict";

/** @typedef {{status: "idle" | "stopping" | "failed" | "forcing" | "exited", stage: string, admissionClosed: boolean, message?: string}} QuitState */
/** @typedef {{ok: true} | {ok: false, message: string, stage: string}} QuitResult */
/** @typedef {() => unknown | Promise<unknown>} Action */
/** @typedef {{durationMs?: number, stage?: string, error?: string}} QuitLogExtra */
/** @typedef {{preflight: () => void, blockAdmission: Action, cancelTasks: Action,
 * stopRuntime: () => Promise<{status: string, failures?: string[]}>, persistSession: Action,
 * closeQueue: Action, destroyBrowser: Action, closeControl: Action, stopUpdates: Action,
 * closeDiagnostics: Action, commitExit: () => void, forceExit: () => void,
 * onState?: (state: QuitState) => void, log?: (event: string, detail: QuitState & QuitLogExtra) => void,
 * now?: () => number}} QuitDependencies */

const READ_CHANNELS = new Set(["quit", "force-quit", "snapshot", "workspace-status", "logs", "query-logs", "export-logs", "window-state", "queue-status", "queue-query"]);

/** Fixed application shutdown stages. A successful stage is never replayed after
 * a later failure; incomplete resource operations must themselves be retryable.
 * @param {QuitDependencies} dependencies */
function createQuitCoordinator(dependencies) {
  const now = dependencies.now ?? Date.now;
  /** @type {QuitState} */
  let state = { status: "idle", stage: "preflight", admissionClosed: false };
  /** @type {Promise<QuitResult> | undefined} */
  let pending;
  let nextStage = 0;
  /** @param {string} event @param {QuitLogExtra} [extra] */
  const publish = (event, extra = {}) => {
    // Diagnostics or a destroyed renderer must never change shutdown ownership.
    try { dependencies.log?.(event, { ...state, ...extra }); } catch {}
    try { dependencies.onState?.({ ...state }); } catch {}
  };
  /** @param {unknown} error */
  const message = error => error instanceof Error ? error.message : String(error);
  /** @type {Array<[string, Action]>} */
  const stages = [
    ["admission", dependencies.blockAdmission],
    ["cancel-tasks", dependencies.cancelTasks],
    ["runtime", async () => {
      const result = await dependencies.stopRuntime();
      if (!["stopped", "forced"].includes(result?.status)) {
        throw new Error(`Runtime shutdown incomplete (${result?.status ?? "missing result"})${result?.failures?.length ? `: ${result.failures.join("; ")}` : ""}`);
      }
    }],
    ["session", dependencies.persistSession],
    ["queue", dependencies.closeQueue],
    ["browser", dependencies.destroyBrowser],
    ["control", dependencies.closeControl],
    ["updates", dependencies.stopUpdates],
    ["diagnostics", dependencies.closeDiagnostics],
  ];
  /** @returns {Promise<QuitResult>} */
  async function execute() {
    let started = now();
    try {
      if (!state.admissionClosed) {
        state = { status: "stopping", stage: "preflight", admissionClosed: false };
        dependencies.preflight();
        state.admissionClosed = true;
      }
      state.status = "stopping"; delete state.message;
      for (; nextStage < stages.length; nextStage++) {
        const [stage, action] = stages[nextStage];
        state.stage = stage; started = now(); publish("launcher.quit_stage_started");
        await action();
        publish("launcher.quit_stage_completed", { durationMs: now() - started });
      }
      state.stage = "exit"; publish("launcher.quit_stage_started");
      dependencies.commitExit();
      state.status = "exited"; publish("launcher.quit_completed");
      return { ok: true };
    } catch (error) {
      const text = `Quit failed at ${state.stage}: ${message(error)}`;
      state = { ...state, status: "failed", message: text };
      publish("launcher.quit_failed", { durationMs: now() - started });
      return { ok: false, message: text, stage: state.stage };
    }
  }
  /** Explicit user override after a failed quit. Every remaining owned resource gets one
   * best-effort release (including another forced runtime stop) before the process exits;
   * a failure is recorded and never blocks the exit the user asked for.
   * @returns {Promise<QuitResult>} */
  async function forceExecute() {
    const failedStage = state.stage;
    state = { ...state, status: "forcing", message: `Forced exit after quit failed at ${failedStage}` };
    publish("launcher.quit_force_started");
    /** @type {Array<[string, Action]>} */
    const releases = [
      ["runtime", () => dependencies.stopRuntime()],
      ["session", dependencies.persistSession],
      ["queue", dependencies.closeQueue],
      ["browser", dependencies.destroyBrowser],
      ["control", dependencies.closeControl],
      ["updates", dependencies.stopUpdates],
      ["diagnostics", dependencies.closeDiagnostics],
    ];
    for (const [stage, action] of releases.slice(Math.max(0, releases.findIndex(([name]) => name === failedStage)))) {
      const started = now();
      try { await action(); publish("launcher.quit_force_released", { durationMs: now() - started, stage }); }
      catch (error) { publish("launcher.quit_force_release_failed", { durationMs: now() - started, stage, error: message(error) }); }
    }
    state = { ...state, stage: "exit", status: "exited" };
    publish("launcher.quit_forced");
    dependencies.forceExit();
    return { ok: true };
  }
  return {
    snapshot: () => ({ ...state }),
    /** @param {string} channel */
    assertAvailable(channel) {
      if (state.admissionClosed && !READ_CHANNELS.has(channel.replace(/^launcher:/, ""))) {
        throw new Error(state.message ?? "Launcher is shutting down; wait or retry quitting / 应用正在退出，请等待或重试退出");
      }
    },
    /** @returns {Promise<QuitResult>} */
    requestQuit() {
      if (state.status === "exited") return Promise.resolve({ ok: true });
      if (!pending) pending = Promise.resolve().then(execute).finally(() => { pending = undefined; });
      return pending;
    },
    /** @returns {Promise<QuitResult>} */
    forceQuit() {
      if (state.status === "exited") return Promise.resolve({ ok: true });
      // A busy preflight leaves the workspace usable; only a failed shutdown can be forced.
      if (pending || state.status !== "failed" || !state.admissionClosed) {
        return Promise.resolve({ ok: false, message: "Force exit is available only after quitting failed", stage: state.stage });
      }
      const forced = Promise.resolve().then(forceExecute).finally(() => { pending = undefined; });
      pending = forced;
      return forced;
    },
  };
}

module.exports = { createQuitCoordinator };
