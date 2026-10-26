const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createQuitCoordinator } = require("../../electron/runtime/quit-coordinator.cjs");

function fixture() {
  const calls = [], states = [], logs = [];
  let failure, runtimeResult = { status: "stopped" }, clock = 0;
  const action = name => async () => { calls.push(name); clock += 5; if (failure === name || failure === `force:${name}` && calls.includes("force")) throw Error(`fixture ${name}`); };
  const coordinator = createQuitCoordinator({
    preflight() { calls.push("preflight"); if (failure === "preflight") throw Error("busy"); },
    blockAdmission: action("admission"), cancelTasks: action("cancel-tasks"),
    async stopRuntime() { await action("runtime")(); return runtimeResult; },
    persistSession: action("session"), closeQueue: action("queue"), destroyBrowser: action("browser"),
    closeControl: action("control"), stopUpdates: action("updates"), closeDiagnostics: action("diagnostics"),
    commitExit() { calls.push("exit"); if (failure === "exit") throw Error("fixture exit"); },
    forceExit() { calls.push("force-exit"); },
    onState: state => states.push(state), log: (event, state) => logs.push({ event, state }), now: () => clock,
  });
  return { coordinator, calls, states, logs, fail: stage => { failure = stage; }, result: value => { runtimeResult = value; } };
}

test("successful shutdown saves the session before permanent teardown and coalesces requests", async () => {
  const f = fixture(), first = f.coordinator.requestQuit();
  assert.equal(f.coordinator.requestQuit(), first);
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(f.calls, ["preflight", "admission", "cancel-tasks", "runtime", "session", "queue", "browser", "control", "updates", "diagnostics", "exit"]);
  assert.deepEqual(await f.coordinator.requestQuit(), { ok: true });
  assert.equal(f.calls.filter(name => name === "exit").length, 1);
  assert.equal(f.coordinator.snapshot().status, "exited");
});

test("each completed stage logs its duration for slow-shutdown diagnosis", async () => {
  const f = fixture();
  assert.deepEqual(await f.coordinator.requestQuit(), { ok: true });
  const completed = f.logs.filter(row => row.event === "launcher.quit_stage_completed");
  assert.deepEqual(completed.map(row => row.state.stage), ["admission", "cancel-tasks", "runtime", "session", "queue", "browser", "control", "updates", "diagnostics"]);
  assert.ok(completed.every(row => row.state.durationMs === 5));
  // Durations belong to diagnostics only; renderer state keeps its shape.
  assert.ok(f.states.every(state => !("durationMs" in state)));
});

test("busy preflight leaves the workspace available and retries the check", async () => {
  const f = fixture(); f.fail("preflight");
  assert.equal((await f.coordinator.requestQuit()).ok, false);
  assert.deepEqual(f.calls, ["preflight"]);
  assert.equal(f.coordinator.snapshot().admissionClosed, false);
  assert.doesNotThrow(() => f.coordinator.assertAvailable("launcher:setup-core"));
  assert.equal((await f.coordinator.forceQuit()).ok, false, "a usable workspace is never force-exited");
  f.fail(undefined); assert.equal((await f.coordinator.requestQuit()).ok, true);
  assert.equal(f.calls.filter(name => name === "preflight").length, 2);
  assert.equal(f.calls.includes("force-exit"), false);
});

for (const stage of ["admission", "cancel-tasks", "runtime", "session", "queue", "browser", "control", "updates", "diagnostics", "exit"]) {
  test(`failure at ${stage} preserves degraded ownership and retries only unfinished stages`, async () => {
    const f = fixture(); f.fail(stage);
    const result = await f.coordinator.requestQuit();
    assert.equal(result.ok, false); assert.equal(result.stage, stage);
    assert.equal(f.calls.at(-1), stage);
    assert.equal(f.coordinator.snapshot().admissionClosed, true);
    assert.throws(() => f.coordinator.assertAvailable("launcher:setup-core"), /Quit failed/);
    assert.doesNotThrow(() => f.coordinator.assertAvailable("launcher:export-logs"));
    assert.doesNotThrow(() => f.coordinator.assertAvailable("launcher:force-quit"));
    const completed = f.calls.slice(0, -1);
    f.fail(undefined); assert.equal((await f.coordinator.requestQuit()).ok, true);
    for (const name of completed) assert.equal(f.calls.filter(value => value === name).length, 1);
    assert.equal(f.calls.filter(value => value === stage).length, 2);
    assert.ok(f.logs.some(row => row.event === "launcher.quit_failed" && row.state.stage === stage));
  });
}

test("forced-partial cannot close the queue or browser or authorize update exit", async () => {
  const f = fixture(); f.result({ status: "forced-partial", failures: ["daemon remains alive"] });
  const result = await f.coordinator.requestQuit();
  assert.equal(result.ok, false); assert.match(result.message, /forced-partial.*daemon remains alive/);
  assert.deepEqual(f.calls, ["preflight", "admission", "cancel-tasks", "runtime"]);
  f.result({ status: "forced" }); assert.equal((await f.coordinator.requestQuit()).ok, true);
  assert.equal(f.calls.filter(name => name === "runtime").length, 2);
});

test("force exit is available only after a failed shutdown and never while one is running", async () => {
  const idle = fixture();
  assert.equal((await idle.coordinator.forceQuit()).ok, false);
  const running = fixture(), quitting = running.coordinator.requestQuit();
  assert.equal((await running.coordinator.forceQuit()).ok, false);
  assert.deepEqual(await quitting, { ok: true });
  assert.equal(running.calls.includes("force-exit"), false);
});

test("force exit after a partial runtime stop releases remaining resources once more and exits", async () => {
  const f = fixture(); f.result({ status: "forced-partial", failures: ["daemon remains alive"] });
  assert.equal((await f.coordinator.requestQuit()).ok, false);
  f.calls.push("force");
  assert.deepEqual(await f.coordinator.forceQuit(), { ok: true });
  assert.deepEqual(f.calls.slice(f.calls.indexOf("force") + 1),
    ["runtime", "session", "queue", "browser", "control", "updates", "diagnostics", "force-exit"]);
  assert.equal(f.coordinator.snapshot().status, "exited");
  assert.ok(f.logs.some(row => row.event === "launcher.quit_forced"));
  assert.deepEqual(await f.coordinator.forceQuit(), { ok: true });
  assert.equal(f.calls.filter(name => name === "force-exit").length, 1);
});

test("a failing release during force exit is recorded and does not block the requested exit", async () => {
  const f = fixture(); f.fail("session");
  assert.equal((await f.coordinator.requestQuit()).ok, false);
  f.fail("force:session"); f.calls.push("force");
  assert.deepEqual(await f.coordinator.forceQuit(), { ok: true });
  assert.deepEqual(f.calls.slice(f.calls.indexOf("force") + 1),
    ["session", "queue", "browser", "control", "updates", "diagnostics", "force-exit"]);
  const failed = f.logs.find(row => row.event === "launcher.quit_force_release_failed");
  assert.equal(failed?.state.stage, "session"); assert.match(failed?.state.error ?? "", /fixture session/);
});
