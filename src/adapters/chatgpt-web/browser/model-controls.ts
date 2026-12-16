import { diagnosticContext, diagnosticEvent, diagnosticError } from "../../../diagnostics";
import { randomUUID } from "node:crypto";
import { readChatGptUsageModel, type ChatGptUsageModel } from "../limits";
import { type Locator, type Page } from "playwright-core";
import { resolveChatGptWebModelMode, type ChatGptWebCapabilities, type ChatGptWebModelMode } from "../model";
import {
  CHATGPT_COMPOSER_SELECTOR,
  CHATGPT_EFFORT_CONTROL_SELECTOR,
  CHATGPT_MODEL_CONTROL_SETTLE_MS,
  activateChatGptEffortMenu,
  closeChatGptEffortMenu,
  readChatGptEffortSnapshot,
} from "../../../browser/session";
import { assertChatGptModelFamily, selectChatGptModelFamily } from "./model-selection";
import { ChatGptModelMenuRecovery } from "./model-menu-recovery";
import { ChatGptWebAdapterError } from "../adapter-error";
import { CHATGPT_COMPOSER_DOCUMENT_END_KEY } from "./composer";
import {
  CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
  settleChatGptUi,
  throwIfPromptAttachmentAborted,
  withBrowserTurnAbort,
} from "./turn-operations";
import {
  chatGptRateLimitDialog,
  throwIfChatGptRateLimitDialog,
  chatGptExpiredSessionAlert,
  throwIfChatGptSessionFailureAlert,
} from "./session-alerts";

/** A page update can close the effort menu it just opened, and nothing else would reopen it. */
const CHATGPT_EFFORT_MENU_REOPEN_MS = 15_000;
/** Seven reopens keep the whole wait at the 120 seconds a slow menu may need to hydrate. */
const CHATGPT_EFFORT_MENU_REOPENS = 7;
export const CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE = "ChatGPT model controls are unavailable. Reload ChatGPT and retry the task.";

function chatGptModelControlUnavailableError(diagnostic: string): Error {
  return new Error(CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE, { cause: new Error(diagnostic) });
}

function chatGptModelControlUnavailableAdapterError(diagnostic: string, detail?: string): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    detail ? `${CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE} ChatGPT: ${detail}` : CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE,
    {
      status: 502,
      errorType: "server_error",
      code: "upstream_server_error",
      retryable: false,
      cause: new Error(diagnostic),
    },
  );
}

export async function chatGptUnavailableProDetail(menu: Locator): Promise<string | undefined> {
  // Pro is the product label in the picker. Its linked tooltip supplies the site's own
  // localized explanation/date; do not search the conversation or infer a reset time.
  const rows = menu.getByRole("menuitemradio", { name: "Pro", exact: true }).filter({ visible: true });
  try {
    if (await rows.count() !== 1 || await rows.getAttribute("aria-disabled") !== "true") return undefined;
    await rows.hover({ timeout: 1_500 });
    return await rows.evaluate(async element => {
      const deadline = Date.now() + 1_000;
      do {
        const ids = element.getAttribute("aria-describedby")?.trim().split(/\s+/).filter(Boolean) ?? [];
        const tooltips = ids.map(id => document.getElementById(id))
          .filter((node): node is HTMLElement => node instanceof HTMLElement && node.getAttribute("role") === "tooltip");
        const visible = tooltips.filter(node => {
          for (let current: HTMLElement | null = node; current; current = current.parentElement) {
            const style = getComputedStyle(current);
            if (!current.isConnected || current.hidden || current.getAttribute("aria-hidden") === "true"
              || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
          }
          return true;
        });
        if (visible.length === 1) {
          const text = visible[0]!.textContent?.replace(/\s+/g, " ").trim();
          if (text && text.length <= 512) return text;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      return undefined;
    }, undefined, { timeout: 1_500 });
  } catch {
    // Optional UI detail must not replace the existing model-unavailable error.
    return undefined;
  }
}

export type SelectedChatGptWebModelMode = ChatGptWebModelMode & {
  modelFamily?: "5.6" | "6";
  selection?: { url: string; label: string };
  usageModel?: ChatGptUsageModel;
};

export async function setChatGptThinkMode(
  composerForm: Locator,
  enabled: boolean,
  captureDiagnostic?: (checkpoint: string) => Promise<void>,
  abortSignal?: AbortSignal,
): Promise<void> {
  throwIfPromptAttachmentAborted(abortSignal);
  const controls = composerForm
    .getByRole("button", { name: "Think", exact: true })
    .filter({ visible: true });
  const count = await controls.count();
  if (count === 0 && !enabled) {
    await captureDiagnostic?.("luna-default-confirmed");
    return;
  }
  if (count > 1) throw new Error(`ChatGPT exposed ${count} visible Think controls`);
  const control = controls.first();
  const actionOptions = { signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS };
  let pressed = count === 1 ? await control.getAttribute("aria-pressed", actionOptions) : null;
  if (count === 1 && pressed !== "true" && pressed !== "false") {
    throw new Error("ChatGPT Think control has no semantic pressed state");
  }
  const target = enabled ? "true" : "false";
  if (pressed !== target) {
    const composer = composerForm.locator(CHATGPT_COMPOSER_SELECTOR).filter({ visible: true }).first();
    const composerState = () => composer.evaluate(element => {
      const copy = element.cloneNode(true) as HTMLElement;
      const pills = [...copy.querySelectorAll('[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"], [plugin-mention-path^="plugin://"][plugin-mention-display-name][contenteditable="false"]')];
      const connectors = pills.map(pill => pill.getAttribute("data-keyword")
        ?? pill.getAttribute("app-mention-display-name") ?? pill.getAttribute("plugin-mention-display-name")).sort();
      for (const pill of pills) pill.remove();
      const text = element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
        ? element.value : copy.textContent ?? "";
      return { text: text.trim(), connectors };
    }, undefined, actionOptions);
    const before = await composerState();
    if (before.text) throw new Error("ChatGPT Think selection requires an empty prompt draft");
    await composer.focus(actionOptions);
    await composer.press(CHATGPT_COMPOSER_DOCUMENT_END_KEY, actionOptions);
    await composer.pressSequentially("/think", { ...actionOptions, delay: 25 });
    await captureDiagnostic?.("think-slash-triggered");
    // The command popup shares menu-item classes with sidebar history. Count only this popup.
    const popup = composerForm.page().locator('.popover[aria-busy="false"]').filter({ visible: true });
    const rows = popup.locator('.__menu-item[tabindex="0"]').filter({ visible: true });
    await rows.first().waitFor({ state: "visible", timeout: 30_000, signal: abortSignal });
    if (await popup.count() !== 1 || await rows.count() !== 1) {
      throw new Error("ChatGPT Think slash menu must expose exactly one command option");
    }
    const row = rows.first();
    if (await row.getAttribute("data-highlighted", actionOptions) === null) {
      await composer.press("ArrowDown", actionOptions);
    }
    if (await row.getAttribute("data-highlighted", actionOptions) === null) {
      throw new Error("ChatGPT Think slash option is not highlighted");
    }
    await captureDiagnostic?.("think-slash-menu-ready");
    throwIfPromptAttachmentAborted(abortSignal);
    await composer.press("Enter", actionOptions);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      throwIfPromptAttachmentAborted(abortSignal);
      const currentCount = await controls.count();
      if (currentCount > 1) throw new Error(`ChatGPT exposed ${currentCount} visible Think controls`);
      pressed = currentCount === 1 ? await control.getAttribute("aria-pressed", actionOptions) : null;
      if (pressed === target) break;
      if (currentCount === 1 && pressed !== "true" && pressed !== "false") {
        throw new Error("ChatGPT Think control lost its semantic pressed state");
      }
      await withBrowserTurnAbort(new Promise(resolveSleep => setTimeout(resolveSleep, 100)), abortSignal);
    }
    if (pressed !== target) {
      throw new Error(`ChatGPT did not ${enabled ? "enable" : "disable"} Think mode`);
    }
    const after = await composerState();
    if (after.text || JSON.stringify(after.connectors) !== JSON.stringify(before.connectors)) {
      throw new Error("ChatGPT Think slash selection did not preserve the empty draft and selected connectors");
    }
  }
  await captureDiagnostic?.(enabled ? "think-enabled" : "think-disabled");
}

type ComposerReader = (page: Page, timeoutMs: number, signal?: AbortSignal) => Promise<Locator>;

export async function selectModelAndEffort(
  activeComposer: ComposerReader,
  assertSelectedEffort: (page: Page, mode: SelectedChatGptWebModelMode, verifyFamily: boolean, signal?: AbortSignal) => Promise<void>,
  page: Page, modelId: string, reasoning: string | undefined, capabilities: ChatGptWebCapabilities,
  captureDiagnostic?: (checkpoint: string) => Promise<void>, trackUsage = false, modelFamily?: "5.6" | "6",
  signal?: AbortSignal,
): Promise<SelectedChatGptWebModelMode> {
  const recovery = new ChatGptModelMenuRecovery(signal);
  const execute = async (): Promise<SelectedChatGptWebModelMode> => {
    recovery.checkCancelled();
    const mode = resolveChatGptWebModelMode(modelId, reasoning, capabilities);
    const composer = await activeComposer(page, 60_000, signal);
    const composerForm = composer.locator("xpath=ancestor::form[1]");
    const uiEffortIndex = mode.uiEffortIndex;
    if (uiEffortIndex === null) {
      await settleChatGptUi();
      await throwIfChatGptRateLimitDialog(page);
      const visibleControls = composerForm.locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
      if (await visibleControls.count() > 0) {
        throw chatGptModelControlUnavailableError(
          "ChatGPT Luna was selected from a Luna-only capability probe, but the account now exposes a model selector; rerun setup",
        );
      }
      // Enable Think during prompt attachment, after fresh connector selection. Ordinary Luna
      // still clears a previous Think selection here; retained Think is checked on every attach.
      if (!mode.thinkEnabled) await setChatGptThinkMode(composerForm, false, captureDiagnostic);
      return trackUsage ? { ...mode, usageModel: "gpt-5.6-luna" } : mode;
    }
    const currentEffort = composerForm.locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
    const effortWaitAbort = new AbortController();
    const effortSignal = signal ? AbortSignal.any([signal, effortWaitAbort.signal]) : effortWaitAbort.signal;
    try {
      const ready = await Promise.race([
        currentEffort.waitFor({ state: "visible", timeout: 120_000, signal: effortSignal }).then(() => "effort" as const),
        chatGptRateLimitDialog(page).waitFor({ state: "visible", timeout: 0, signal: effortSignal }).then(() => "rate-limit" as const),
        chatGptExpiredSessionAlert(page).waitFor({ state: "visible", timeout: 0, signal: effortSignal }).then(() => "session-expired" as const),
      ]);
      if (ready === "rate-limit") await throwIfChatGptRateLimitDialog(page);
      if (ready === "session-expired") await throwIfChatGptSessionFailureAlert(page);
    } catch (error) {
      recovery.checkCancelled();
      if (error instanceof ChatGptWebAdapterError) throw error;
      await throwIfChatGptRateLimitDialog(page);
      await throwIfChatGptSessionFailureAlert(page);
      throw chatGptModelControlUnavailableError(
        "ChatGPT rendered the composer but its model/effort control did not become ready",
      );
    } finally {
      effortWaitAbort.abort();
    }
    await settleChatGptUi();
    await throwIfChatGptRateLimitDialog(page);
    diagnosticEvent("info", "browser.model_control_ready", { phase: "control", outcome: "visible" });
    await captureDiagnostic?.("effort-control-ready");
    await throwIfChatGptRateLimitDialog(page);
    let activation = await activateChatGptEffortMenu(page, currentEffort, { signal });
    diagnosticEvent("info", "browser.model_menu_opened", { method: activation.method, outcome: "opened" });
    if (modelFamily) {
      const selectFamily = await recovery.observeFamilySelection(page, currentEffort, activation);
      activation = await selectFamily(() => selectChatGptModelFamily(
        activation, modelFamily, () => activateChatGptEffortMenu(page, currentEffort, { signal }), signal,
      ));
    }
    // Activation already proved a visible picker. Capture the baseline before
    // diagnostics yield to another browser task, not after collecting evidence.
    let readEffort = await recovery.observe(page, currentEffort, activation);
    if (activation.method === "pointerdown") {
      await captureDiagnostic?.("effort-menu-pointerdown-fallback");
    }
    await captureDiagnostic?.("effort-menu-open-requested");
    let effortSlider = activation.slider;
    let sliderContainer = activation.sliderContainer;
    const waitAbort = new AbortController();
    const sliderSignal = signal ? AbortSignal.any([signal, waitAbort.signal]) : waitAbort.signal;
    const sliderVisible = async () => {
      for (let reopens = CHATGPT_EFFORT_MENU_REOPENS; ; reopens--) {
        try {
          await sliderContainer.waitFor({ state: "visible", timeout: CHATGPT_EFFORT_MENU_REOPEN_MS, signal: sliderSignal });
          return;
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "TimeoutError" || reopens === 0) throw error;
          activation = await activateChatGptEffortMenu(page, currentEffort, { signal });
          readEffort = await recovery.observe(page, currentEffort, activation);
          effortSlider = activation.slider;
          sliderContainer = activation.sliderContainer;
        }
      }
    };
    try {
      const ready = await Promise.race([
        sliderVisible()
          .then(() => effortSlider.waitFor({ state: "attached", timeout: 120_000, signal: sliderSignal }))
          .then(() => "slider" as const),
        // These watchers only interrupt on a real alert. The two sequential hydration
        // operations above own their individual deadlines; finally cancels the watchers.
        chatGptRateLimitDialog(page).waitFor({ state: "visible", timeout: 0, signal: sliderSignal }).then(() => "rate-limit" as const),
        chatGptExpiredSessionAlert(page).waitFor({ state: "visible", timeout: 0, signal: sliderSignal }).then(() => "session-expired" as const),
      ]);
      if (ready === "rate-limit") await throwIfChatGptRateLimitDialog(page);
      if (ready === "session-expired") await throwIfChatGptSessionFailureAlert(page);
      await captureDiagnostic?.("effort-slider-visible");
    } catch (error) {
      recovery.checkCancelled();
      if (error instanceof ChatGptWebAdapterError) throw error;
      await throwIfChatGptRateLimitDialog(page);
      await throwIfChatGptSessionFailureAlert(page);
      throw chatGptModelControlUnavailableAdapterError(
        `ChatGPT effort slider did not become ready for item index ${uiEffortIndex}`,
      );
    } finally {
      waitAbort.abort();
    }
    const selectionUrl = page.url();
    const readAvailableEffort = async (container: Locator, menu: Locator) => {
      const state = await readEffort(() => readChatGptEffortSnapshot(container, CHATGPT_MODEL_CONTROL_SETTLE_MS, signal));
      if (uiEffortIndex > state.max - state.min) {
        const detail = uiEffortIndex === 4 ? await chatGptUnavailableProDetail(menu) : undefined;
        throw chatGptModelControlUnavailableAdapterError(
          `ChatGPT effort slider does not expose item index ${uiEffortIndex} (min=${state.min}; max=${state.max})`
          + (uiEffortIndex === 4 ? " ChatGPT may have temporarily hidden Pro because you reached its usage limit." : ""),
          detail,
        );
      }
      if (!state.available[uiEffortIndex]) {
        throw new ChatGptWebAdapterError(
          `ChatGPT locks the browser option requested for ${mode.displayLabel} behind an upgrade. `
          + "The message was not sent. Choose an available effort and run Repair Codex setup to refresh the model list.",
          { status: 400, errorType: "invalid_request_error", code: "chatgpt_effort_locked", retryable: false },
        );
      }
      return state;
    };
    let sliderState = await readAvailableEffort(sliderContainer, activation.menu);
    const initialMin = sliderState.min;
    const targetValue = initialMin + uiEffortIndex;
    diagnosticEvent("info", "browser.effort_selection", { previousValue: sliderState.value, targetValue, min: sliderState.min, max: sliderState.max });
    const sliderControl = effortSlider.locator("xpath=ancestor::*[@role='menuitem'][1]");
    while (sliderState.value !== targetValue) {
      recovery.checkCancelled();
      await throwIfChatGptRateLimitDialog(page);
      const direction = targetValue > sliderState.value ? 1 : -1;
      const key = direction > 0 ? "ArrowRight" : "ArrowLeft";
      const previousValue = sliderState.value;
      await sliderControl.press(key, { timeout: 60_000, signal });
      diagnosticEvent("debug", "browser.effort_action", { previousValue, targetValue, direction, outcome: "action-returned" });
      const changeDeadline = Date.now() + 30_000;
      do {
        sliderState = await readAvailableEffort(sliderContainer, activation.menu);
        if (sliderState.min !== initialMin) {
          throw chatGptModelControlUnavailableError("ChatGPT changed its effort range origin during selection");
        }
        if (sliderState.value !== previousValue) break;
        await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
      } while (Date.now() < changeDeadline);
      if (sliderState.value !== previousValue + direction) {
        throw chatGptModelControlUnavailableError(
          `ChatGPT effort slider did not move exactly one step with ${key}`
          + ` (before=${previousValue}; after=${sliderState.value})`,
        );
      }
    }
    await settleChatGptUi();
    const selectedState = await readAvailableEffort(sliderContainer, activation.menu);
    if (selectedState.min !== initialMin || selectedState.value !== targetValue) {
      throw chatGptModelControlUnavailableAdapterError("ChatGPT changed its effort range or selection before the menu closed");
    }
    await captureDiagnostic?.("effort-selected");
    if (modelFamily) await readEffort(() => assertChatGptModelFamily(activation, modelFamily, mode.effort, uiEffortIndex, CHATGPT_MODEL_CONTROL_SETTLE_MS, signal));
    const usageModel = trackUsage ? await readChatGptUsageModel(activation.slider, mode.effort === "max")
      .catch(() => mode.effort === "max" ? "pro-unknown" as const : "other" as const) : undefined;
    await closeChatGptEffortMenu(page, currentEffort, { signal });
    await settleChatGptUi();
    // Verify the open selection, then close once and retain its committed trigger label.
    // Final send preflight checks persistence; an immediate close/reopen races menu cleanup.
    const selectedMode: SelectedChatGptWebModelMode = {
      ...mode,
      ...(modelFamily ? { modelFamily } : {}),
      ...(usageModel ? { usageModel } : {}),
      selection: { url: selectionUrl, label: (await currentEffort.innerText()).trim() },
    };
    await assertSelectedEffort(page, selectedMode, false, signal);
    await captureDiagnostic?.("effort-selection-confirmed");
    return selectedMode;
  };
  const started = performance.now();
  const context = { ...diagnosticContext.getStore(), operationId: randomUUID(), parentOperationId: diagnosticContext.getStore()?.operationId,
    requestedModel: modelId, requestedEffort: reasoning ?? "default", modelFamily };
  return diagnosticContext.run(context, async () => {
    diagnosticEvent("info", "browser.model_selection_started", { outcome: "started" });
    try {
      const mode = await recovery.run(execute, captureDiagnostic);
      diagnosticEvent("info", "browser.model_selection_verified", { outcome: "verified", verifiedModel: modelId,
        verifiedEffort: mode.effort, verification: "composer-controls", durationMs: Math.round(performance.now() - started) });
      return mode;
    } catch (error) {
      const failure = diagnosticError(error);
      diagnosticEvent(failure.category === "cancelled" ? "info" : "error", "browser.model_selection_failed", {
        outcome: failure.category === "cancelled" ? "cancelled" : "failed", submission: "not-sent", verifiedModel: "unknown",
        durationMs: Math.round(performance.now() - started), error: failure });
      throw error;
    }
  });
}

export async function assertSelectedEffort(activeComposer: ComposerReader, page: Page, mode: SelectedChatGptWebModelMode, verifyFamily = true, signal?: AbortSignal): Promise<void> {
  const recovery = new ChatGptModelMenuRecovery(signal);
  recovery.checkCancelled();
  if (!mode.selection) return;
  const composer = await activeComposer(page, 60_000, signal);
  const controls = composer.locator("xpath=ancestor::form[1]")
    .locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
  if (page.url() !== mode.selection.url || !mode.selection.label || await controls.count() !== 1) {
    throw chatGptModelControlUnavailableAdapterError("ChatGPT changed the selected model's browser surface before submission");
  }
  const control = controls.first();
  if ((await control.innerText()).trim() !== mode.selection.label
    || await control.getAttribute("aria-expanded") !== "false"
    || !await composer.isEditable()) {
    throw chatGptModelControlUnavailableAdapterError(
      "ChatGPT did not retain the selected effort in its ready composer; it did not start generating this message",
    );
  }
  if (verifyFamily && mode.uiEffortIndex !== null) {
    const effortIndex = mode.uiEffortIndex;
    diagnosticEvent("info", "browser.model_preflight", { stage: "menu_open", outcome: "started" });
    await recovery.run(async () => {
      const menu = await activateChatGptEffortMenu(page, control, { signal });
      const readEffort = await recovery.observe(page, control, menu);
      let failed = false;
      try {
        diagnosticEvent("info", "browser.model_preflight", { stage: "selection_read", outcome: "started" });
        const state = await readEffort(() => readChatGptEffortSnapshot(menu.sliderContainer, CHATGPT_MODEL_CONTROL_SETTLE_MS, signal));
        if (!state.available[effortIndex] || state.value !== state.min + effortIndex) {
          throw chatGptModelControlUnavailableAdapterError("ChatGPT did not retain the requested available effort before submission");
        }
        const family = mode.modelFamily;
        if (family) await readEffort(() => assertChatGptModelFamily(menu, family, mode.effort, effortIndex, CHATGPT_MODEL_CONTROL_SETTLE_MS, signal));
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (!signal?.aborted) {
          diagnosticEvent("info", "browser.model_preflight", { stage: "menu_close", outcome: "started" });
          try { await closeChatGptEffortMenu(page, control, { signal }); }
          catch (error) {
            if (!failed) throw error;
            diagnosticEvent("warning", "browser.model_menu_cleanup_failed", { stage: "menu_close", error: diagnosticError(error) });
          }
        }
      }
    });
    diagnosticEvent("info", "browser.model_preflight", { stage: "closed_control_read", outcome: "started" });
    if (page.url() !== mode.selection.url || (await control.innerText()).trim() !== mode.selection.label
      || await control.getAttribute("aria-expanded") !== "false" || !await composer.isEditable()) {
      throw chatGptModelControlUnavailableAdapterError("ChatGPT changed the model while checking its family before submission");
    }
  }
}
