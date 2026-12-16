import { expect, test } from "bun:test";
import { hasReviewReport, readReviewObservation, ReviewProgress } from "../../scripts/acceptance/review-progress";

const minute = 60_000;
const turn = { id: "turn", status: "inProgress" };
const command = { id: "c", type: "commandExecution", status: "completed" };
const scopes = new Map([["root", turn], ["a", turn], ["b", turn], ["c", turn]]);

test("at the fixed cap a recent command, stale child, unknown turn and failed parent remain distinct", () => {
  const monitor = new ReviewProgress(0);
  monitor.completed("a", "turn", command, 60 * minute - 9000);
  monitor.completed("b", "turn", command, 31 * minute);
  monitor.completed("b", "turn", command, 59 * minute);
  monitor.completed("b", "turn", { id: "wait", type: "collabAgentToolCall", tool: "wait" }, 59 * minute);
  monitor.completed("c", "previous", command, 59 * minute);
  const current = new Map(scopes).set("root", { ...turn, status: "failed" });
  expect(monitor.snapshot(current, 60 * minute)).toMatchObject({
    expired: true, deadline: 60 * minute, activity: {
      root: { state: "terminal", status: "failed" }, a: { state: "recent_progress", idleMs: 9000 },
      b: { state: "no_recent_progress", idleMs: 29 * minute }, c: { state: "unobserved" },
    },
  });
});

test("only an explicitly larger budget lets current work extend observation within its hard cap", () => {
  const monitor = new ReviewProgress(0, 75 * minute);
  monitor.completed("foreign", turn.id, command, 58 * minute);
  expect(monitor.snapshot(scopes, 58 * minute).deadline).toBe(60 * minute);
  monitor.completed("b", turn.id, command, 59 * minute);
  expect(monitor.snapshot(scopes, 59 * minute).deadline).toBe(69 * minute);
  monitor.completed("c", turn.id, command, 68 * minute);
  expect(monitor.snapshot(scopes, 68 * minute).deadline).toBe(75 * minute);
  expect(monitor.snapshot(scopes, 75 * minute).expired).toBeTrue();
  const expired = new ReviewProgress(0, 80 * minute);
  expired.completed("a", turn.id, command, 61 * minute);
  expect(expired.snapshot(scopes, 61 * minute).expired).toBeTrue();
});

test("a failed or empty final cannot complete a review, even with earlier successful work", () => {
  const final = { type: "agentMessage", phase: "final_answer", text: "report" };
  expect(hasReviewReport({ ...turn, status: "completed", items: [final] })).toBeTrue();
  expect(hasReviewReport({ ...turn, status: "completed", items: [{ ...final, text: " " }] })).toBeFalse();
  expect(hasReviewReport({ ...turn, status: "failed", items: [final] })).toBeFalse();
  expect(hasReviewReport({ ...turn, status: "completed", items: [{ ...final, phase: "commentary" }] })).toBeFalse();
});

test("a hung read times out once without retry or late acceptance", async () => {
  let calls = 0, finish!: () => void;
  const read = () => new Promise<void>(resolve => { calls++; finish = resolve; });
  await expect(readReviewObservation(read, 10)).rejects.toThrow("timed out");
  finish();
  await expect(readReviewObservation(read, 0)).rejects.toThrow("deadline");
  expect(calls).toBe(1);
});
