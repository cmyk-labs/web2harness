import { expect, test } from "bun:test";
import { normalizeContextWindows, rejectContextWindowEdits } from "../../launcher/shared/context-budgets.cjs";
import { contextBudgetValues } from "../../launcher/shared/context-budget-values";
import { rejectContextWindowOptions } from "../../src/context-window-options";
import { defaultConfig, providerConfig } from "../../src/config";
import { resolveChatGptWebContextLimits, CHATGPT_WEB_BACKEND_MODEL, CHATGPT_WEB_ZERO_RISK_PRO_BACKEND_MODEL } from "../../src/models/chatgpt-web-models";
import { estimateChatGptWebUsage } from "../../src/adapters/chatgpt-web/usage";
import type { CodexParsedRequest } from "../../src/types";

test("old custom windows normalize to fixed budgets regardless of provenance", () => {
  for (const source of [undefined, "default", "legacy", "user"]) {
    const config = normalizeContextWindows({ contextWindows: { fast: 90000, standard: 500000 }, contextWindowSources: { fast: source, standard: source } });
    expect(config.contextWindows).toEqual({ fast: 80000, standard: 272000 });
  }
  for (const edits of [{ fast: 80000 }, { fast: "default" }, {}, null])
    expect(() => rejectContextWindowEdits(edits)).toThrow("fixed");
  expect(() => rejectContextWindowEdits(undefined)).not.toThrow();
});

test("retired CLI numeric and default edits are explicitly rejected", () => {
  expect(rejectContextWindowOptions()).toBeUndefined();
  for (const value of ["default", "80000", "", "8e4", "80000x", "0", "-1"]) {
    expect(() => rejectContextWindowOptions(value)).toThrow("fixed");
    expect(() => rejectContextWindowOptions(undefined, value)).toThrow("fixed");
  }
});

test("renderer and model contracts use fixed windows despite legacy custom values, including Pro and triples", () => {
  const config = { ...defaultConfig("native-tools"), proAvailable: true, extraHighAvailable: true,
    contextWindows: { fast: 96000, standard: 300000 }, contextWindowSources: { fast: "user", standard: "user" } as const };
  const provider = providerConfig(config);
  expect(provider.chatgptWeb?.contextWindows).toEqual({ fast: 80000, standard: 272000 });
  for (const triple of [false, true]) {
    for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
      const capabilities = { ...config, contextBudget: triple ? "triple" as const : "standard" as const, experimentalContextTripleBudget: triple };
      const window = effort === "low" ? 80000 : 272000;
      const preview = contextBudgetValues(window, triple);
      const limits = resolveChatGptWebContextLimits(CHATGPT_WEB_BACKEND_MODEL, effort, capabilities);
      expect(limits).toEqual({ contextWindow: preview.contextWindow, effectiveContextWindowPercent: 95, autoCompactTokenLimit: preview.autoCompactTokenLimit });
      expect(preview.usableWindow).toBe(window * (triple ? 3 : 1) * .95);
    }
  }
  expect(resolveChatGptWebContextLimits(CHATGPT_WEB_ZERO_RISK_PRO_BACKEND_MODEL, "low", { ...config, contextBudget: "standard", experimentalContextFiles: false }).contextWindow).toBe(272000);
  expect(contextBudgetValues(80000, true)).toMatchObject({ contextWindow: 240000, usableWindow: 228000, autoCompactTokenLimit: 216000 });
  expect(contextBudgetValues(272000, true)).toMatchObject({ contextWindow: 816000, usableWindow: 775200, autoCompactTokenLimit: 734400 });
});

test("the web-safe default compacts before one browser message fills; Luna and Zero Risk keep the standard window", () => {
  const config = defaultConfig("native-tools");
  expect(config.contextBudget).toBe("web");
  expect(providerConfig(config).chatgptWeb?.contextBudget).toBe("web");
  const pro = { ...config, proAvailable: true, extraHighAvailable: true };
  for (const effort of ["low", "medium", "high", "xhigh"] as const) {
    expect(resolveChatGptWebContextLimits(CHATGPT_WEB_BACKEND_MODEL, effort, pro))
      .toEqual({ contextWindow: 111_193, effectiveContextWindowPercent: 95, autoCompactTokenLimit: 95_000 });
  }
  expect(resolveChatGptWebContextLimits(CHATGPT_WEB_BACKEND_MODEL, "max", pro))
    .toEqual({ contextWindow: 112_193, effectiveContextWindowPercent: 95, autoCompactTokenLimit: 95_000 });
  const plus = { ...config, proAvailable: false, extraHighAvailable: true };
  expect(resolveChatGptWebContextLimits(CHATGPT_WEB_BACKEND_MODEL, "low", plus))
    .toEqual({ contextWindow: 41_000, effectiveContextWindowPercent: 95, autoCompactTokenLimit: 32_000 });
  for (const effort of ["medium", "high", "xhigh"] as const) {
    expect(resolveChatGptWebContextLimits(CHATGPT_WEB_BACKEND_MODEL, effort, plus))
      .toEqual({ contextWindow: 90_000, effectiveContextWindowPercent: 95, autoCompactTokenLimit: 80_000 });
  }
  expect(resolveChatGptWebContextLimits("gpt-5.6-luna", "medium", pro).contextWindow).toBe(272000);
  expect(resolveChatGptWebContextLimits(CHATGPT_WEB_ZERO_RISK_PRO_BACKEND_MODEL, "low", { ...pro, experimentalContextFiles: false }).contextWindow).toBe(272000);
  // Each window leaves the one-message limit plus the 8,192-token platform reserve.
  expect(111_193 - 8_192 - 1).toBe(103_000);
});

test("changing the declared window does not rescale token usage or rewrite native task content", () => {
  const parsed: CodexParsedRequest = { modelId: CHATGPT_WEB_BACKEND_MODEL, stream: false,
    context: { messages: [{ role: "user", timestamp: 1, content: "Remember the unchanged native task context." }] }, options: { reasoning: "medium" }, _rawBody: {} };
  const original = structuredClone(parsed);
  const caps = { localToolsEnabled: false, nativeToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: false };
  expect(estimateChatGptWebUsage(parsed, { answer: "ok" }, { ...caps, contextWindows: { fast: 80000, standard: 272000 } }))
    .toEqual(estimateChatGptWebUsage(parsed, { answer: "ok" }, { ...caps, contextWindows: { fast: 96000, standard: 300000 } }));
  expect(parsed).toEqual(original);
});
