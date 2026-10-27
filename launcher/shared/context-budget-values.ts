import options from "./context-budget-options.json";

export type ContextBudget = "web" | "standard" | "triple";
export type ContextBudgetGroup = "fast" | "standard" | "pro";

/** Shared by the renderer preview and the native Codex model contract. */
export function contextBudgetValues(window: number, triple = false) {
  if (window !== options.defaults.fast && window !== options.defaults.standard) {
    throw new Error(`Invalid context window: ${window}`);
  }
  const multiplier = triple ? options.tripleMultiplier : 1;
  return {
    contextWindow: window * multiplier,
    effectiveContextWindowPercent: options.effectivePercent,
    usableWindow: Math.floor(window * multiplier * options.effectivePercent / 100),
    autoCompactTokenLimit: Math.floor(window * multiplier * options.compactPercent / 100),
  };
}

/**
 * Web-safe budget: the whole task fits one browser message, and Codex compacts at an explicit
 * threshold before ChatGPT can drop earlier content from the model's view. Windows include the
 * 8,192-token platform reserve. Values follow the measurements of miuuyy/codex-chatgpt-web
 * (chatgpt-web-models.ts): Pro message limits 103,000/104,000 tokens with compaction at 95,000;
 * Plus Medium/High 90,000/80,000 and Instant 41,000/32,000.
 */
export function webContextBudgetValues(group: ContextBudgetGroup, proAvailable: boolean) {
  if (group === "pro" && !proAvailable) throw new Error("The Pro context budget requires a Pro account");
  const limits = group === "pro" ? options.web.pro.pro : (proAvailable ? options.web.pro : options.web.plus)[group];
  return {
    contextWindow: limits.window,
    effectiveContextWindowPercent: options.effectivePercent,
    usableWindow: Math.floor(limits.window * options.effectivePercent / 100),
    autoCompactTokenLimit: limits.compact,
  };
}

export function isContextBudget(value: unknown): value is ContextBudget {
  return typeof value === "string" && (options.budgets as string[]).includes(value);
}
