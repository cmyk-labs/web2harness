const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeContextPreferences: normalize } = require("../../shared/context-preferences.cjs");

test("only sourced user choices survive a default change, independently for each preference", () => {
  for (const source of [undefined, "default", "legacy"]) {
    const value = normalize({ experimentalContextFiles: false, experimentalContextTripleBudget: true,
      contextPreferenceSources: source ? { files: source, budget: source } : undefined });
    assert.equal(value.experimentalContextFiles, true);
    assert.equal(value.experimentalContextTripleBudget, false);
    assert.deepEqual(value.contextPreferenceSources, { files: "default", budget: "default" });
  }
  const disabled = normalize({ experimentalContextFiles: false, contextPreferenceSources: { files: "user" } });
  assert.equal(disabled.experimentalContextFiles, false);
  assert.deepEqual(normalize(disabled), disabled, "repeated reads preserve an explicit opt-out");
  const triple = normalize({ experimentalContextFiles: false, experimentalContextTripleBudget: true,
    contextPreferenceSources: { budget: "user" } });
  assert.equal(triple.experimentalContextFiles, true, "an unsourced file value uses the new default");
  assert.equal(triple.experimentalContextTripleBudget, true);
  assert.deepEqual(triple.contextPreferenceSources, { files: "default", budget: "user" });
  const standard = normalize({ experimentalContextTripleBudget: false, contextPreferenceSources: { budget: "user" } });
  assert.equal(standard.contextPreferenceSources.budget, "user", "choosing the default is still a user choice");
});

test("defaults obey mode support and do not silently accept invalid explicit choices", () => {
  for (const boundary of [{ browserInteractionMode: "manual" }, { solAvailable: false }]) {
    assert.equal(normalize({ ...boundary, experimentalContextFiles: true }).experimentalContextFiles, false);
    assert.throws(() => normalize({ ...boundary, experimentalContextFiles: true,
      contextPreferenceSources: { files: "user" } }), /does not support/);
  }
  assert.throws(() => normalize({ contextPreferenceSources: { files: "user" } }), /Missing user/);
  assert.throws(() => normalize({ experimentalContextFiles: "false" }), /Invalid/);
  const cleared = normalize({ experimentalContextFiles: false, experimentalContextTripleBudget: true,
    contextPreferenceSources: { files: "user", budget: "user" } });
  assert.equal(cleared.experimentalContextTripleBudget, false);
  assert.equal(cleared.contextPreferenceSources.budget, "default");
});

test("the web-safe budget is the default; explicit standard and triple choices survive the upgrade", () => {
  for (const source of [undefined, "default", "legacy"]) {
    const value = normalize({ experimentalContextTripleBudget: false, contextPreferenceSources: source ? { budget: source } : undefined });
    assert.equal(value.contextBudget, "web");
    assert.equal(value.experimentalContextTripleBudget, false);
    assert.equal(value.contextPreferenceSources.budget, "default");
  }
  // Before contextBudget existed, a sourced choice was stored only as the triple flag.
  assert.equal(normalize({ experimentalContextTripleBudget: false, contextPreferenceSources: { budget: "user" } }).contextBudget, "standard");
  assert.equal(normalize({ experimentalContextTripleBudget: true, contextPreferenceSources: { budget: "user" } }).contextBudget, "triple");
  for (const budget of ["web", "standard", "triple"]) {
    const value = normalize({ contextBudget: budget, experimentalContextTripleBudget: budget === "triple", contextPreferenceSources: { budget: "user" } });
    assert.equal(value.contextBudget, budget);
    assert.equal(value.experimentalContextTripleBudget, budget === "triple");
    assert.deepEqual(normalize(value), value, "repeated reads are stable");
  }
  assert.throws(() => normalize({ contextBudget: "double" }), /Invalid contextBudget/);
  assert.throws(() => normalize({ contextPreferenceSources: { budget: "user" } }), /Missing user contextBudget/);
});

test("a later triple flag from an older version wins over a disagreeing contextBudget", () => {
  const user = { contextPreferenceSources: { budget: "user" } };
  assert.equal(normalize({ ...user, contextBudget: "web", experimentalContextTripleBudget: true }).contextBudget, "triple");
  assert.equal(normalize({ ...user, contextBudget: "triple", experimentalContextTripleBudget: false }).contextBudget, "standard");
  assert.equal(normalize({ ...user, contextBudget: "web", experimentalContextTripleBudget: false }).contextBudget, "web");
  // Without file transport a triple choice returns to the default web-safe budget.
  const cleared = normalize({ experimentalContextFiles: false, contextBudget: "triple", experimentalContextTripleBudget: true,
    contextPreferenceSources: { files: "user", budget: "user" } });
  assert.equal(cleared.contextBudget, "web");
  assert.equal(cleared.contextPreferenceSources.budget, "default");
});
