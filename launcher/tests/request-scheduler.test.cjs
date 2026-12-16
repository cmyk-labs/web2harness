const { test } = require("node:test");
const assert = require("node:assert/strict");
const { RequestScheduler, validateRequestScheduling, DEFAULT_REQUEST_SCHEDULING, canIsolateNativeSend, sharedQueueFailure } = require("../shared/request-scheduler.cjs");

function fixture(settings = {}, options = {}) {
  let monotonic = 0, wall = 1_800_000_000_000;
  const events = [];
  const scheduler = new RequestScheduler({
    settings: { ...DEFAULT_REQUEST_SCHEDULING, ...settings },
    now: () => wall, monotonicNow: () => monotonic,
    onEvent: (name, fields) => events.push({ name, fields }), ...options,
  });
  return {
    scheduler, events,
    advance(ms) { monotonic += ms; wall += ms; scheduler.tick(); },
    moveWall(ms) { wall += ms; },
    add(id, groupId = id, extra = {}) { return scheduler.enqueue({ id, groupId, model: "gpt-6", mode: "native-tools", bytes: 100, ...extra }); },
    finish(id, outcome = "succeeded") { return scheduler.settle(id, scheduler.lease(id), outcome); },
  };
}

test("host-proven local send uncertainty keeps its slot and global interval without blocking siblings", () => {
  const f = fixture({ maxConcurrent: 2, minSendIntervalSeconds: 1 });
  f.add("uncertain"); f.add("sibling"); f.add("waiting");
  const lease = f.scheduler.lease("uncertain");
  const permit = f.scheduler.beginSend("uncertain", lease).permit;
  f.scheduler.endSend("uncertain", lease, permit, "unknown", "task");
  assert.equal(f.scheduler.snapshot().pausedReason, null);
  assert.equal(f.scheduler.snapshot().active, 2);
  assert.equal(f.scheduler.get("waiting").state, "queued");
  assert.equal(f.scheduler.get("uncertain").sendFailureScope, "task");
  assert.equal(f.scheduler.beginSend("sibling", f.scheduler.lease("sibling")).reason, "send_interval");
  assert.throws(() => f.scheduler.endSend("uncertain", lease, permit, "confirmed"), { code: "send_permit_invalid" });
  f.advance(1000);
  assert.equal(f.scheduler.beginSend("sibling", f.scheduler.lease("sibling")).allowed, true);
  f.scheduler.settle("uncertain", lease, "failed", "chatgpt_send_outcome_unknown");
  assert.equal(f.scheduler.get("waiting").state, "preparing");
  assert.equal(f.scheduler.settle("uncertain", lease, "succeeded").state, "failed");
});

test("send isolation requires worker settlement and independent resource-owner proof", () => {
  const proof = { version: 1, inputSettled: true, helperPid: 45 };
  assert.equal(canIsolateNativeSend(proof, "native-tools", () => true), true);
  for (const value of [undefined, {}, { ...proof, version: 0 }, { ...proof, inputSettled: false }, { ...proof, helperPid: 0 }]) {
    assert.equal(canIsolateNativeSend(value, "native-tools", () => true), false);
  }
  assert.equal(canIsolateNativeSend(proof, "mcp-bridge", () => true), false);
  assert.equal(canIsolateNativeSend(proof, "native-tools", () => false), false);
  assert.equal(canIsolateNativeSend(proof, "native-tools", () => { throw Error("owner unavailable"); }), false);
  assert.equal(sharedQueueFailure("chatgpt_sign_in_required"), "browser_unavailable");
  assert.equal(sharedQueueFailure("chatgpt_session_expired"), "browser_unavailable");
  assert.equal(sharedQueueFailure("rate_limit_exceeded"), "account_rate_limited");
  assert.equal(sharedQueueFailure("chatgpt_browser_unresponsive"), undefined);
});

test("local uncertainty cannot create capacity at concurrency one or bypass shared failure", () => {
  const f = fixture({ maxConcurrent: 1 }); f.add("uncertain"); f.add("waiting");
  const lease = f.scheduler.lease("uncertain"), permit = f.scheduler.beginSend("uncertain", lease).permit;
  f.scheduler.endSend("uncertain", lease, permit, "unknown", "task");
  assert.equal(f.scheduler.snapshot().active, 1); assert.equal(f.scheduler.get("waiting").state, "queued");
  f.scheduler.pause("account_rate_limited", "uncertain");
  assert.equal(f.scheduler.get("waiting").state, "queued");
  f.scheduler.settle("uncertain", lease, "failed");
  assert.equal(f.scheduler.snapshot().pausedReason, "account_rate_limited");
  assert.equal(f.scheduler.get("waiting").state, "queued");
});

test("an unproven or MCP unknown send retains global protection", () => {
  for (const extra of [{}, { mode: "mcp-bridge" }]) {
    const f = fixture(); f.add("unknown", "unknown", extra);
    const lease = f.scheduler.lease("unknown"), permit = f.scheduler.beginSend("unknown", lease).permit;
    f.scheduler.endSend("unknown", lease, permit, "unknown", extra.mode ? "task" : undefined);
    assert.equal(f.scheduler.snapshot().pausedReason, "send_outcome_unknown");
    assert.equal(f.scheduler.get("unknown").sendFailureScope, "global");
  }
});

test("send progress cannot grant authority, confirm input or overwrite a terminal receipt", () => {
  const f = fixture(); f.add("first"); f.add("next");
  const lease = f.scheduler.lease("first");
  f.scheduler.setSendProgress("first", lease, "preflight");
  f.scheduler.setSendProgress("first", lease, "waiting_permit");
  assert.equal(f.scheduler.get("first").sendAttemptedAt, undefined);
  assert.throws(() => f.scheduler.setSendProgress("first", "foreign", "sending"));
  assert.throws(() => f.scheduler.setSendProgress("first", lease, "confirmed"));
  const permit = f.scheduler.beginSend("first", lease).permit;
  for (const progress of ["sending", "awaiting_ack", "reconciling"]) f.scheduler.setSendProgress("first", lease, progress);
  assert.throws(() => f.scheduler.setSendProgress("first", lease, "waiting_permit"), /retired/);
  assert.equal(f.scheduler.beginSend("next", f.scheduler.lease("next")).reason, "send_in_progress");
  assert.equal(f.scheduler.get("first").sendConfirmedAt, undefined);
  f.scheduler.endSend("first", lease, permit, "unknown");
  assert.equal(f.scheduler.get("first").sendProgress, "unknown");
  assert.throws(() => f.scheduler.setSendProgress("first", lease, "awaiting_ack"), /retired/);
  assert.equal(f.scheduler.snapshot().pausedReason, "send_outcome_unknown");
  assert.ok(f.events.some(e => e.name === "queue.send_permit_granted"));
  assert.equal(f.events.some(e => e.name === "queue.send_attempted"), false);
});

test("fifty mixed model/session requests share the same four slots", () => {
  const f = fixture();
  for (let i = 0; i < 50; i++) f.add(`job${i}`, `session${i % 5}`, { model: i % 2 ? "gpt-6-pro" : "gpt-5.6-sol" });
  assert.equal(f.scheduler.snapshot().active, 4);
  assert.equal(f.scheduler.snapshot().waiting, 46);
  for (let i = 0; i < 50; i++) {
    const next = f.scheduler.query({ state: "running" }).items[0];
    assert.ok(next);
    f.finish(next.id);
    assert.ok(f.scheduler.snapshot().active <= 4);
  }
  assert.equal(f.scheduler.query({ state: "succeeded", limit: 100 }).total, 50);
});

test("invalid effort cannot enter the queue and break metadata search", () => {
  const f = fixture();
  assert.throws(() => f.add("bad", "session", { effort: {} }), /Invalid queue effort/);
  assert.equal(f.scheduler.snapshot().active, 0);
  f.add("ok", "session", { effort: "high" });
  assert.equal(f.scheduler.query({ search: "high" }).total, 1);
});

test("group round-robin serves another conversation before a burst of siblings", () => {
  const f = fixture({ maxConcurrent: 1 });
  f.add("a1", "a"); f.add("a2", "a"); f.add("a3", "a"); f.add("b1", "b"); f.add("c1", "c");
  f.finish("a1"); assert.equal(f.scheduler.get("b1").state, "preparing");
  f.finish("b1"); assert.equal(f.scheduler.get("c1").state, "preparing");
  f.finish("c1"); assert.equal(f.scheduler.get("a2").state, "preparing");
});

test("replay retains one ticket and its first deadline; changed identity fails", () => {
  const f = fixture({ maxConcurrent: 1 });
  f.add("running"); const first = f.add("queued");
  f.advance(60_000);
  assert.equal(f.add("queued").deadlineAt, first.deadlineAt);
  assert.equal(f.scheduler.snapshot().waiting, 1);
  assert.throws(() => f.add("queued", "different"), { code: "queue_identity_conflict" });
  f.advance((DEFAULT_REQUEST_SCHEDULING.queueTimeoutMinutes - 1) * 60_000);
  assert.equal(f.add("queued").state, "timed-out");
  f.finish("running"); assert.equal(f.scheduler.snapshot().active, 0);
});

test("queue timeout applies while paused and is independent of system-clock changes", () => {
  const f = fixture({ queueTimeoutMinutes: 5 });
  f.scheduler.pause(); f.add("waiting"); f.moveWall(-24 * 60 * 60_000);
  f.advance(5 * 60_000);
  assert.equal(f.scheduler.get("waiting").state, "timed-out");
  assert.equal(f.scheduler.get("waiting").waitMs, 300_000);
});

test("reconnect byte estimates retain the first reservation and terminal receipt", () => {
  const f = fixture({ maxConcurrent: 1 }, { maxWaitingBytes: 200 });
  f.add("running");
  const queued = f.add("queued", "task", { bytes: 150, effort: "high" });
  assert.deepEqual(f.add("queued", "task", { bytes: 900, effort: "high" }), queued);
  assert.equal(f.scheduler.snapshot().waitingBytes, 150);
  assert.throws(() => f.add("overflow", "other", { bytes: 51 }), { code: "scheduler_overloaded" });
  for (const changed of [{ model: "another" }, { effort: "low" }, { mode: "browser-only" }]) {
    assert.throws(() => f.add("queued", "task", { bytes: 900, effort: "high", ...changed }), { code: "queue_identity_conflict" });
  }
  f.finish("running");
  f.scheduler.settle("queued", f.scheduler.lease("queued"), "failed", "chatgpt_attachment_upload_failed");
  const replay = f.add("queued", "task", { bytes: 180, effort: "high" });
  assert.equal(replay.state, "failed");
  assert.equal(replay.reason, "chatgpt_attachment_upload_failed");
  assert.equal(f.scheduler.snapshot().active, 0);
  assert.equal(f.events.filter(e => e.name === "queue.dispatched" && e.fields.id === "queued").length, 1);
});

test("lowering concurrency drains active work and changes timeout for new tickets only", () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) f.add(`j${i}`);
  const oldDeadline = f.scheduler.get("j4").deadlineAt;
  f.scheduler.updateSettings({ maxConcurrent: 1, queueTimeoutMinutes: 5, minSendIntervalSeconds: 8 });
  const newJob = f.add("new");
  assert.equal(f.scheduler.snapshot().active, 4);
  assert.equal(f.scheduler.get("j4").deadlineAt, oldDeadline);
  assert.equal(newJob.deadlineAt, newJob.queuedAt + 300_000);
  for (let i = 0; i < 3; i++) f.finish(`j${i}`);
  assert.equal(f.scheduler.get("j4").state, "queued");
  f.finish("j3"); assert.equal(f.scheduler.get("j4").state, "preparing");
});

test("queued cancellation never dispatches and replay remains cancelled", () => {
  const f = fixture({ maxConcurrent: 1 });
  f.add("running"); f.add("waiting");
  f.scheduler.cancel("waiting"); f.finish("running");
  assert.equal(f.add("waiting").state, "cancelled");
  assert.equal(f.scheduler.snapshot().active, 0);
  assert.equal(f.events.filter(event => event.name === "queue.dispatched" && event.fields.id === "waiting").length, 0);
});

test("running cancellation holds its slot until physical settlement and rejects new sends", () => {
  const f = fixture({ maxConcurrent: 1 });
  f.add("running"); f.add("waiting");
  const lease = f.scheduler.lease("running");
  f.scheduler.cancel("running");
  assert.equal(f.scheduler.get("waiting").state, "queued");
  assert.throws(() => f.scheduler.beginSend("running", lease), { code: "queue_cancelled" });
  f.scheduler.settle("running", lease, "succeeded");
  assert.equal(f.scheduler.get("running").state, "cancelled");
  assert.equal(f.scheduler.get("waiting").state, "preparing");
  f.scheduler.settle("running", lease, "succeeded");
  assert.equal(f.scheduler.snapshot().active, 1);
  assert.throws(() => f.scheduler.settle("waiting", lease, "succeeded"), { code: "queue_lease_invalid" });
});

test("send permits serialize slow sends and observe changed spacing at the actual boundary", () => {
  const f = fixture();
  f.add("a"); f.add("b");
  const a = f.scheduler.lease("a"), b = f.scheduler.lease("b");
  const first = f.scheduler.beginSend("a", a);
  f.advance(10_000);
  assert.equal(f.scheduler.beginSend("b", b).reason, "send_in_progress");
  f.scheduler.endSend("a", a, first.permit, "confirmed");
  assert.equal(f.scheduler.beginSend("b", b).retryAfterMs, 3000);
  f.scheduler.updateSettings({ ...DEFAULT_REQUEST_SCHEDULING, minSendIntervalSeconds: 8 });
  f.advance(3000); assert.equal(f.scheduler.beginSend("b", b).retryAfterMs, 5000);
  f.advance(5000); assert.equal(f.scheduler.beginSend("b", b).allowed, true);
});

test("unknown send pauses dispatch and cannot be cleared by an ordinary user resume", () => {
  const f = fixture({ maxConcurrent: 1 });
  f.add("a"); f.add("b");
  const lease = f.scheduler.lease("a"), permit = f.scheduler.beginSend("a", lease).permit;
  f.scheduler.endSend("a", lease, permit, "unknown");
  f.scheduler.pause("user");
  assert.equal(f.scheduler.snapshot().pausedReason, "send_outcome_unknown");
  f.scheduler.resume();
  assert.equal(f.scheduler.snapshot().pausedReason, "send_outcome_unknown");
  assert.throws(() => f.scheduler.resume(), { code: "queue_pause_changed" });
  f.finish("a", "failed"); assert.equal(f.scheduler.get("b").state, "queued");
  assert.equal(f.scheduler.get("b").reason, "queue_blocked_send_outcome_unknown");
  assert.deepEqual(f.scheduler.get("b").blockedBy, { reason: "send_outcome_unknown", requestId: "a" });
  f.scheduler.resume("send_outcome_unknown"); assert.equal(f.scheduler.get("b").state, "preparing");
  assert.equal(f.scheduler.get("b").blockedBy, undefined);
  assert.equal(f.add("new").state, "queued");
});

test("late send confirmation keeps shared capacity occupied until physical cleanup", () => {
  const f = fixture({ maxConcurrent: 2, minSendIntervalSeconds: 1 });
  f.add("reconciling"); f.add("other-active"); f.add("waiting");
  const lease = f.scheduler.lease("reconciling");
  const permit = f.scheduler.beginSend("reconciling", lease).permit;
  f.advance(5000);
  assert.deepEqual(f.scheduler.beginSend("other-active", f.scheduler.lease("other-active")), { allowed: false, reason: "send_in_progress" });
  assert.equal(f.scheduler.get("waiting").state, "queued");
  f.scheduler.endSend("reconciling", lease, permit, "confirmed");
  assert.equal(f.scheduler.snapshot().pausedReason, null);
  assert.equal(f.scheduler.snapshot().active, 2);
  assert.equal(f.scheduler.get("waiting").state, "queued");
  f.scheduler.settle("reconciling", lease, "failed", "fixture_after_acceptance");
  assert.equal(f.scheduler.get("waiting").state, "preparing");
  assert.equal(f.scheduler.snapshot().active, 2);
});

test("owner loss while reconciling cannot be mistaken for safe per-page isolation", () => {
  const f = fixture({ maxConcurrent: 2 });
  f.add("lost-owner"); f.add("other-active"); f.add("waiting");
  const lease = f.scheduler.lease("lost-owner");
  f.scheduler.beginSend("lost-owner", lease);
  f.scheduler.cancel("lost-owner");
  f.scheduler.settle("lost-owner", lease, "cancelled", "owner_disconnected");
  assert.equal(f.scheduler.snapshot().pausedReason, "send_outcome_unknown");
  assert.equal(f.scheduler.get("waiting").reason, "queue_blocked_send_outcome_unknown");
  assert.equal(f.scheduler.beginSend("other-active", f.scheduler.lease("other-active")).reason, "send_outcome_unknown");
});

test("user pause stops new admissions but lets already admitted turns finish sending", () => {
  const f = fixture({ maxConcurrent: 1 });
  f.add("a"); f.scheduler.pause(); f.add("b");
  assert.equal(f.scheduler.beginSend("a", f.scheduler.lease("a")).allowed, true);
  assert.equal(f.scheduler.get("b").state, "queued");
});

test("recovering one pause cause cannot clear another unresolved failure", () => {
  const f = fixture();
  f.scheduler.pause("send_outcome_unknown");
  f.scheduler.pause("account_rate_limited");
  f.add("waiting");
  f.scheduler.resume("account_rate_limited");
  assert.equal(f.scheduler.get("waiting").state, "queued");
  assert.equal(f.scheduler.get("waiting").reason, "queue_blocked_send_outcome_unknown");
  assert.equal(f.scheduler.snapshot().pausedReason, "send_outcome_unknown");
});

test("fault pauses retain unsent waiters and their original deadline even with free capacity", () => {
  for (const reason of ["send_outcome_unknown", "browser_unavailable", "account_rate_limited"]) {
    const f = fixture({ maxConcurrent: 1 });
    f.add("owner"); f.add("waiting"); f.scheduler.pause(reason, "owner");
    const blocked = f.scheduler.get("waiting");
    assert.equal(blocked.state, "queued"); assert.equal(blocked.reason, `queue_blocked_${reason}`);
    assert.equal(blocked.waitMs, 0); assert.deepEqual(blocked.blockedBy, { reason, requestId: "owner" });
    f.finish("owner"); assert.equal(f.scheduler.snapshot().active, 0);
    assert.equal(f.add("later").reason, `queue_blocked_${reason}`);
    f.advance(DEFAULT_REQUEST_SCHEDULING.queueTimeoutMinutes * 60000); assert.equal(f.scheduler.get("waiting").reason, "queue_wait_timeout");
    f.scheduler.resume(reason); assert.equal(f.scheduler.get("waiting").state, "timed-out");
    assert.equal(f.add("recovered").state, "preparing");
  }
});

test("number and byte budgets reject overload without charging exact replay twice", () => {
  const f = fixture({ maxConcurrent: 1 }, { maxWaiting: 2, maxWaitingBytes: 200 });
  f.add("running"); f.add("a"); f.add("a"); f.add("b");
  assert.equal(f.scheduler.snapshot().waitingBytes, 200);
  assert.throws(() => f.add("c"), { code: "scheduler_overloaded" });
  f.scheduler.cancel("a");
  assert.throws(() => f.add("oversize", "oversize", { bytes: 201 }), { code: "scheduler_overloaded" });
  f.add("c"); assert.equal(f.scheduler.snapshot().waiting, 2);
});

test("bounded receipts cannot be evicted early to revive a cancelled request", () => {
  const f = fixture({}, { maxRecords: 2, receiptTtlMs: 1000 });
  f.scheduler.pause(); f.add("a"); f.scheduler.cancel("a"); f.add("b");
  assert.throws(() => f.add("c"), { code: "scheduler_overloaded" });
  assert.equal(f.add("a").state, "cancelled");
  f.advance(1001); f.add("c");
  assert.equal(f.scheduler.get("b").state, "queued");
});

test("close cancels queued tickets but still waits for active physical cleanup", () => {
  const f = fixture({ maxConcurrent: 1 });
  f.add("a"); f.add("b"); const lease = f.scheduler.lease("a");
  assert.equal(f.scheduler.close().length, 1);
  assert.equal(f.scheduler.get("b").state, "cancelled");
  assert.throws(() => f.add("c"), { code: "scheduler_closed" });
  f.scheduler.settle("a", lease, "cancelled");
  assert.equal(f.scheduler.snapshot().active, 0);
});

test("queries page metadata without disclosing leases or carrying request bodies", () => {
  const f = fixture(); f.scheduler.pause();
  for (let i = 0; i < 60; i++) f.add(`j${i}`, "session", { prompt: "must not persist" });
  const page = f.scheduler.query({ limit: 25, offset: 25, groupId: "session" });
  assert.equal(page.total, 60); assert.equal(page.items.length, 25); assert.equal(page.items[0].id, "j25");
  assert.ok(!JSON.stringify(page).includes("must not persist"));
  assert.ok(!JSON.stringify(page).includes("lease"));
});

test("settings validate the complete object and do not silently clamp invalid input", () => {
  for (const field of Object.keys(DEFAULT_REQUEST_SCHEDULING)) {
    for (const value of [null, "4", 0, 1.5, 61, NaN]) {
      assert.throws(() => validateRequestScheduling({ ...DEFAULT_REQUEST_SCHEDULING, [field]: value }));
    }
  }
  assert.throws(() => validateRequestScheduling({ ...DEFAULT_REQUEST_SCHEDULING, other: true }));
  assert.deepEqual(validateRequestScheduling(DEFAULT_REQUEST_SCHEDULING), DEFAULT_REQUEST_SCHEDULING);
});

test("an accepted context stage keeps the task preparing for its own send under the global interval", () => {
  const f = fixture({ maxConcurrent: 2, minSendIntervalSeconds: 1 });
  f.add("staged"); f.add("sibling");
  const lease = f.scheduler.lease("staged");
  f.scheduler.setSendProgress("staged", lease, "sending");
  const stage = f.scheduler.beginSend("staged", lease).permit;
  f.scheduler.endSend("staged", lease, stage, "staged");
  assert.equal(f.scheduler.get("staged").state, "preparing");
  assert.equal(f.scheduler.get("staged").sendProgress, undefined);
  assert.ok(f.events.some(event => event.name === "queue.send_staged"));
  // The next stage reports progress again and waits for the shared interval like any send.
  f.scheduler.setSendProgress("staged", lease, "preflight");
  assert.equal(f.scheduler.beginSend("sibling", f.scheduler.lease("sibling")).reason, "send_interval");
  assert.equal(f.scheduler.beginSend("staged", lease).reason, "send_interval");
  f.advance(1000);
  const final = f.scheduler.beginSend("staged", lease).permit;
  f.scheduler.endSend("staged", lease, final, "confirmed");
  assert.equal(f.scheduler.get("staged").sendProgress, "confirmed");
  f.scheduler.setPhase("staged", lease, "running");
  const late = (() => { f.advance(1000); return f.scheduler.beginSend("staged", lease).permit; })();
  assert.throws(() => f.scheduler.endSend("staged", lease, late, "staged"), /Only a preparing task/);
  // A rejected stage outcome leaves the permit with its owner to settle normally.
  f.scheduler.endSend("staged", lease, late, "confirmed");
});

test("a settled Native Tools output-limit failure records an incomplete reply without holding capacity or becoming success", () => {
  const f = fixture({ maxConcurrent: 1 });
  f.add("incomplete", "session"); f.add("next", "session");
  const lease = f.scheduler.lease("incomplete");
  const send = f.scheduler.beginSend("incomplete", lease);
  assert.equal(send.allowed, true);
  f.scheduler.endSend("incomplete", lease, send.permit, "confirmed");
  f.scheduler.setPhase("incomplete", lease, "running");
  assert.throws(() => f.scheduler.setNativeDelivery("incomplete", lease,
    { deliveryState: "response_incomplete", sequence: 1 }), { code: "queue_delivery_owner_invalid" });
  assert.equal(f.scheduler.get("next").state, "queued");
  f.advance(1000);
  const settled = f.scheduler.settle("incomplete", lease, "failed", "chatgpt_output_limit");
  assert.equal(settled.nativeDelivery, undefined);
  assert.equal(f.scheduler.get("next").state, "preparing");
  const capacity = f.scheduler.snapshot();
  f.advance(100);
  const receipt = f.scheduler.setNativeDelivery("incomplete", lease, { deliveryState: "response_incomplete", sequence: 1 });
  assert.deepEqual(receipt, { ...settled, nativeDelivery: {
    deliveryState: "response_incomplete", sequence: 1, updatedAt: settled.endedAt + 100,
  } });
  assert.equal(receipt.state, "failed"); assert.equal(receipt.reason, "chatgpt_output_limit");
  assert.deepEqual(f.scheduler.snapshot(), capacity);
  assert.deepEqual(f.scheduler.query({ state: "failed" }).items, [receipt]);
  assert.equal(f.scheduler.query({ state: "succeeded" }).total, 0);
  const deliveries = f.events.filter(event => event.name === "queue.native_delivery");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].fields.state, "failed");
  assert.equal(deliveries[0].fields.reason, "chatgpt_output_limit");
  assert.equal(deliveries[0].fields.nativeDelivery.deliveryState, "response_incomplete");
  assert.equal(f.events.some(event => event.name === "queue.succeeded" && event.fields.id === "incomplete"), false);
  assert.deepEqual(f.scheduler.settle("incomplete", lease, "succeeded"), receipt);
  assert.throws(() => f.scheduler.setPhase("incomplete", lease, "running"), { code: "queue_lease_invalid" });
});

test("output-limit failures cannot claim response_written or validation_failed", () => {
  const f = fixture(); f.add("incomplete");
  const lease = f.scheduler.lease("incomplete");
  const settled = f.scheduler.settle("incomplete", lease, "failed", "chatgpt_output_limit");
  const before = f.events.length;
  for (const deliveryState of ["response_written", "validation_failed"]) {
    assert.throws(() => f.scheduler.setNativeDelivery("incomplete", lease,
      { deliveryState, sequence: 1 }), /Invalid native delivery update/);
    assert.deepEqual(f.scheduler.get("incomplete"), settled);
  }
  assert.equal(f.events.length, before);
  assert.equal(f.scheduler.setNativeDelivery("incomplete", lease,
    { deliveryState: "response_incomplete", sequence: 1 }).nativeDelivery.deliveryState, "response_incomplete");
});

test("successful browser receipts reject response_incomplete before and after a valid native write", () => {
  const f = fixture(); f.add("success");
  const lease = f.scheduler.lease("success"), settled = f.scheduler.settle("success", lease, "succeeded");
  const before = f.events.length;
  assert.throws(() => f.scheduler.setNativeDelivery("success", lease,
    { deliveryState: "response_incomplete", sequence: 1 }), /Invalid native delivery update/);
  assert.deepEqual(f.scheduler.get("success"), settled); assert.equal(f.events.length, before);
  const written = f.scheduler.setNativeDelivery("success", lease, { deliveryState: "response_written", sequence: 1 });
  assert.throws(() => f.scheduler.setNativeDelivery("success", lease,
    { deliveryState: "response_incomplete", sequence: 2 }), /Invalid native delivery update/);
  assert.deepEqual(f.scheduler.get("success"), written); assert.equal(f.events.length, before + 1);
});

test("incomplete delivery requires the exact settled owner, not a sibling in the same session", () => {
  const f = fixture(); f.add("first", "shared-session"); f.add("sibling", "shared-session");
  const first = f.scheduler.lease("first"), sibling = f.scheduler.lease("sibling");
  f.scheduler.settle("first", first, "failed", "chatgpt_output_limit");
  f.scheduler.settle("sibling", sibling, "failed", "chatgpt_output_limit");
  const settled = f.scheduler.get("first"), before = f.events.length;
  for (const lease of [undefined, "", "foreign", sibling]) {
    assert.throws(() => f.scheduler.setNativeDelivery("first", lease,
      { deliveryState: "response_incomplete", sequence: 1 }), { code: "queue_delivery_owner_invalid" });
    assert.deepEqual(f.scheduler.get("first"), settled);
  }
  assert.throws(() => f.scheduler.setNativeDelivery("missing", first,
    { deliveryState: "response_incomplete", sequence: 1 }), { code: "queue_delivery_owner_invalid" });
  assert.equal(f.events.length, before); assert.equal(f.scheduler.get("sibling").nativeDelivery, undefined);
  assert.equal(f.scheduler.setNativeDelivery("first", first,
    { deliveryState: "response_incomplete", sequence: 1 }).nativeDelivery.deliveryState, "response_incomplete");
});

test("only failed chatgpt_output_limit Native Tools receipts accept incomplete delivery", () => {
  for (const options of [
    { outcome: "failed", reason: undefined, mode: "native-tools" },
    { outcome: "failed", reason: "response_output_limit", mode: "native-tools" },
    { outcome: "failed", reason: "chatgpt_public_answer_missing", mode: "native-tools" },
    { outcome: "cancelled", reason: "chatgpt_output_limit", mode: "native-tools" },
    { outcome: "failed", reason: "chatgpt_output_limit", mode: "mcp-bridge" },
    { outcome: "failed", reason: "chatgpt_output_limit", mode: "browser-only" },
  ]) {
    const f = fixture(); f.add("other", "session", { mode: options.mode });
    const lease = f.scheduler.lease("other");
    const settled = f.scheduler.settle("other", lease, options.outcome, options.reason), before = f.events.length;
    assert.throws(() => f.scheduler.setNativeDelivery("other", lease,
      { deliveryState: "response_incomplete", sequence: 1 }), { code: "queue_delivery_owner_invalid" }, JSON.stringify(options));
    assert.deepEqual(f.scheduler.get("other"), settled); assert.equal(f.events.length, before);
  }
});

test("incomplete delivery recovers write_failed but rejects stale sequences and terminal rewrites", () => {
  const f = fixture(); f.add("incomplete");
  const lease = f.scheduler.lease("incomplete");
  const settled = f.scheduler.settle("incomplete", lease, "failed", "chatgpt_output_limit");
  const update = (deliveryState, sequence) => f.scheduler.setNativeDelivery("incomplete", lease, { deliveryState, sequence });
  for (const sequence of [0, -1, 1.5, NaN, Infinity, "1", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => update("response_incomplete", sequence), /Invalid native delivery update/);
    assert.deepEqual(f.scheduler.get("incomplete"), settled);
  }
  assert.equal(update("write_failed", 1).nativeDelivery.deliveryState, "write_failed");
  f.advance(100);
  const receipt = update("response_incomplete", 2), before = f.events.length;
  assert.equal(receipt.state, "failed"); assert.equal(receipt.nativeDelivery.deliveryState, "response_incomplete");
  assert.equal(receipt.endedAt, settled.endedAt);
  for (const sequence of [1, 2]) assert.throws(() => update("response_incomplete", sequence), { code: "queue_delivery_stale" });
  for (const deliveryState of ["write_failed", "delivery_failed"]) assert.deepEqual(update(deliveryState, 3), receipt);
  assert.throws(() => update("response_written", 3), /Invalid native delivery update/);
  assert.deepEqual(f.scheduler.get("incomplete"), receipt); assert.equal(f.events.length, before);
  assert.equal(f.scheduler.snapshot().active, 0);

  f.add("delivery-failed"); const otherLease = f.scheduler.lease("delivery-failed");
  f.scheduler.settle("delivery-failed", otherLease, "failed", "chatgpt_output_limit");
  const failed = f.scheduler.setNativeDelivery("delivery-failed", otherLease, { deliveryState: "delivery_failed", sequence: 1 });
  const terminalEvents = f.events.length;
  assert.deepEqual(f.scheduler.setNativeDelivery("delivery-failed", otherLease,
    { deliveryState: "response_incomplete", sequence: 2 }), failed);
  assert.deepEqual(f.scheduler.get("delivery-failed"), failed); assert.equal(f.events.length, terminalEvents);
});
