import { diagnosticEvent } from "../../../diagnostics";
import { activateChatGptEffortMenu, CHATGPT_MODEL_CONTROL_SETTLE_MS, CHATGPT_UI_ACTION_TIMEOUT_MS,
  parseChatGptEffortSliderState, readChatGptModelSnapshot } from "../../../browser/session";
import type { ChatGptWebAdapterEffort, ChatGptWebModelFamily } from "../../../models/chatgpt-web-models";
import { ChatGptWebAdapterError } from "../adapter-error";
import { ChatGptModelMenuObservationUnavailableError } from "./model-menu-recovery";

type EffortMenu = Awaited<ReturnType<typeof activateChatGptEffortMenu>>;
type ModelSnapshot = NonNullable<Awaited<ReturnType<typeof readChatGptModelSnapshot>>>;
type PrivateModelEvidence = { version: 1; modelFamily: ChatGptWebModelFamily; requestedEffort: ChatGptWebAdapterEffort;
  reason: string; checks: Record<string, unknown>; sampledAttempt: number; terminalAttempt: number;
  descriptions: ModelSnapshot["descriptionEvidence"]; omittedDescriptions: number };
// Keep raw control samples out of Error properties, JSON responses and ordinary logs.
// The existing failure archive is the sole consumer; GC releases completed failures.
const privateModelEvidence = new WeakMap<Error, PrivateModelEvidence>();
export function chatGptModelFailureEvidence(error: unknown): PrivateModelEvidence | undefined {
  return error instanceof Error ? privateModelEvidence.get(error) : undefined;
}

function familyError(family: ChatGptWebModelFamily, cause?: unknown): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    `ChatGPT model ${family} could not be selected and verified. The pending message was not sent. Check the model in the browser; if ChatGPT uses an unsupported language, select English in Settings → General → Language and reload it.`,
    { status: 400, errorType: "invalid_request_error", code: "model_version_unavailable", retryable: false, cause },
  );
}

async function familyOption(menu: EffortMenu, family: ChatGptWebModelFamily) {
  const explicit = menu.menu.getByRole("menuitemradio", {
    name: family === "5.6" ? /^GPT[-\s]?5\.6\s+Sol(?:\s+Pro)?$/i
      : /^(?:GPT[-\s]?)?6(?:\s+Astra)?(?:\s+Pro)?$/i,
    exact: true,
    includeHidden: true,
  });
  // Adapt the named-row-first pattern from miuuyy/codex-chatgpt-web (MIT),
  // https://github.com/miuuyy/codex-chatgpt-web/commit/783181931a60c6cbaba50010e2e78fc9cfd58833
  // (src/chatgpt-ui/model-picker.ts).
  // Current pickers expose Latest AND an explicit 6. Prefer the exact family;
  // duplicate/disabled explicit rows must not fall back to a rolling alias.
  if (await explicit.count() > 0) return explicit;
  // Adapted for Web2Harness from miuuyy/codex-chatgpt-web (MIT, see LICENSES).
  // https://github.com/miuuyy/codex-chatgpt-web/commit/d9f98fd8260776f36e5c36757366e2aacd2fe327
  if (family === "5.6") {
    const plain = menu.menu.getByRole("menuitemradio", { name: /^GPT[-\s]?5\.6$/i, exact: true, includeHidden: true });
    // A retirement notice may be announced with the title. An explicit accessible name still wins.
    return plain.or(menu.menu.locator('[role="menuitemradio"]:not([aria-label], [aria-labelledby]):has('
      + '> [data-menu-row-content] > div:only-of-type > span:first-child:not([hidden], [aria-hidden="true"])'
      + ':text-is("GPT-5.6") + span:last-child)'));
  }
  return menu.menu.getByRole("menuitemradio", {
    // Legacy picker only. The final version/name/effort check remains mandatory.
    name: /^(?:Latest|最新|최신)$/i, exact: true, includeHidden: true,
  });
}

// Adapted for Web2Harness from miuuyy/codex-chatgpt-web (MIT, see LICENSES).
// https://github.com/miuuyy/codex-chatgpt-web/commit/3b666c136f6849221f64d40b28b1e4570b0d3be8
async function activatePickerRow(row: EffortMenu["menu"], signal?: AbortSignal) {
  const options = { timeout: CHATGPT_UI_ACTION_TIMEOUT_MS, signal };
  if (await row.getAttribute("data-radix-collection-item", options) !== null) await row.press("Enter", options);
  else await row.click(options);
}

/** Model and effort are separate browser controls; a generic Pro label proves neither family. */
export async function selectChatGptModelFamily(
  menu: EffortMenu,
  family: ChatGptWebModelFamily,
  activate: () => Promise<EffortMenu>,
  signal?: AbortSignal,
): Promise<EffortMenu> {
  try {
    signal?.throwIfAborted();
    let option = await familyOption(menu, family);
    const count = await option.count();
    diagnosticEvent("info", "browser.model_family_selection_state", {
      modelFamily: family, stage: "family_radio", checks: { radio: { count } },
    });
    if (count > 1) throw familyError(family);
    if (count === 1 && await option.getAttribute("aria-checked", { timeout: CHATGPT_UI_ACTION_TIMEOUT_MS }) === "true") {
      if (!await option.isEnabled({ timeout: CHATGPT_UI_ACTION_TIMEOUT_MS, signal })) throw familyError(family);
      diagnosticEvent("info", "browser.model_family_verified", { modelFamily: family, outcome: "already-selected" });
      return menu;
    }
    // The attached radio rows are inert while this composer-owned advanced view is collapsed.
    const powerView = menu.menu.locator('[data-model-picker-view]');
    if (await powerView.count() === 1) {
      const view = await powerView.getAttribute("data-model-picker-view", { timeout: CHATGPT_UI_ACTION_TIMEOUT_MS });
      if (view === "simple") {
        // Current pickers put aria-hidden on the view track, not on the toggle.
        const trigger = powerView.locator('[data-model-picker-view-toggle="true"]:not([hidden], [inert], [aria-hidden="true"], [hidden] *, [inert] *, [aria-hidden="true"] *)')
          .filter({ visible: true });
        if (await trigger.count() !== 1) throw familyError(family);
        signal?.throwIfAborted();
        await trigger.click({ timeout: CHATGPT_UI_ACTION_TIMEOUT_MS, signal });
      } else if (view !== "advanced") throw familyError(family);
    } else {
      const trigger = menu.menu.locator('[role="menuitem"][aria-expanded][aria-hidden="false"]');
      const triggerCount = await trigger.count();
      if (count === 0 && triggerCount === 0 && await menu.menu.count() === 0) {
        throw new ChatGptModelMenuObservationUnavailableError("ChatGPT model picker unmounted during family selection");
      }
      if (await powerView.count() !== 0 || triggerCount !== 1) throw familyError(family);
      if (await trigger.getAttribute("aria-expanded", { timeout: CHATGPT_UI_ACTION_TIMEOUT_MS }) === "false") {
        signal?.throwIfAborted();
        await trigger.click({ timeout: CHATGPT_UI_ACTION_TIMEOUT_MS, signal });
      }
    }
    // The advanced list can mount its older rows only when expanded.
    // Re-resolve after the view switch since the preferred explicit row may have changed.
    option = await familyOption(menu, family);
    if (family === "5.6" && (await option.count() === 0 || !await option.isVisible())) {
      const advanced = menu.menu.locator(':scope[data-model-picker-view="advanced"], [data-model-picker-view="advanced"]');
      if (await advanced.count() === 1) {
        const collapsed = advanced.locator('[role="menuitem"][aria-expanded="false"]'
          + ':not([data-model-picker-view-toggle], [data-reasoning-slider], [inert] *, [aria-hidden="true"] *)').filter({ visible: true });
        const groups = await collapsed.count();
        if (groups > 1) throw familyError(family);
        if (groups === 1) {
          await activatePickerRow(collapsed, signal);
          option = await familyOption(menu, family);
        }
      }
    }
    await option.waitFor({ state: "visible", timeout: CHATGPT_MODEL_CONTROL_SETTLE_MS, signal });
    signal?.throwIfAborted();
    if (!await option.isEnabled({ timeout: CHATGPT_UI_ACTION_TIMEOUT_MS, signal })) throw familyError(family);
    await activatePickerRow(option, signal);
    diagnosticEvent("info", "browser.model_family_action", { modelFamily: family, outcome: "action-returned" });
    // Choosing a family returns the open picker to its slider. Keep that surface:
    // Escape followed by an immediate reopen races the outgoing menu's cleanup.
    // Activation reuses the open menu and verifies its owner before returning it.
    const selected = await activate();
    const deadline = Date.now() + 15_000;
    do {
      signal?.throwIfAborted();
      const current = await familyOption(selected, family);
      const state = await current.evaluateAll(rows => ({ count: rows.length, checked: rows[0]?.getAttribute("aria-checked") }));
      if (state.count > 1) throw familyError(family);
      if (state.count === 1 && state.checked === "true") { diagnosticEvent("info", "browser.model_family_verified", { modelFamily: family, outcome: "verified" }); return selected; }
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw familyError(family);
  } catch (cause) {
    signal?.throwIfAborted();
    if (cause instanceof ChatGptWebAdapterError) throw cause;
    throw familyError(family, cause);
  }
}

export function chatGptModelFamilyMatches(
  descriptions: readonly string[],
  family: ChatGptWebModelFamily,
  effort: ChatGptWebAdapterEffort,
): boolean {
  const states = modelDescriptionChecks(descriptions, family, effort).filter(state => state.recognized);
  return states.length > 0 && states.every(state => state.familyMatches && state.nameMatches && state.effortMatches);
}

/** Record predicates, never arbitrary picker text (which can contain account/page content). */
function modelDescriptionChecks(descriptions: readonly string[], family: ChatGptWebModelFamily, effort: ChatGptWebAdapterEffort) {
  // An older Latest picker can still use 5.6 below Pro. That does not prove a GPT-6 request.
  const expectedName = family === "6" && effort === "max" ? "astra" : "sol";
  // Adapted from miuuyy/codex-chatgpt-web (MIT): require the exact effort,
  // and normalize only an identical version repeated across separate header labels.
  // https://github.com/miuuyy/codex-chatgpt-web/commit/6f43747eb5585ca623c0617e729826dfd680c5b7
  // Explicit numeric rows can also repeat a bare version: "6" + "6 Instant".
  // Conflicting versions, names, efforts and further repeated tokens still fail.
  const expectedMode = { low: "instant", medium: "medium", high: "high", xhigh: "extra high", max: "pro" }[effort];
  return descriptions.map(text => {
    const normalized = text.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim()
      .replace(/^((?:GPT[-\s]?)?(\d+(?:\.\d+)?)(?:\s+(?:Sol|Astra))?)\s+(?:GPT[-\s]?)?\2\s+/i, "$1 ");
    const match = /^(?:GPT[-\s]?)?(\d+(?:\.\d+)?)(?:\s+(Sol|Astra))?\s+([^\p{P}]+)(?:\p{P}|$)/iu.exec(normalized);
    let mode = match?.[3]?.trim().toLowerCase();
    // Exact Simplified Chinese picker labels share the existing English effort checks.
    switch (mode) {
      case "即时": mode = "instant"; break;
      case "中": mode = "medium"; break;
      case "高": mode = "high"; break;
      case "极高": mode = "extra high"; break;
    }
    return { recognized: !!match, familyMatches: match?.[1] === family,
      modelFamily: match?.[1] === "6" || match?.[1] === "5.6" ? match[1] : "unknown",
      model: ["sol", "astra"].includes(match?.[2]?.toLowerCase() ?? "") ? match![2]!.toLowerCase() : "unknown",
      effort: ["instant", "medium", "high", "extra high", "pro"].includes(mode ?? "") ? mode : "unknown",
      nameMatches: !!match && (!match[2] || match[2].toLowerCase() === expectedName),
      effortMatches: mode === expectedMode };
  });
}

export async function assertChatGptModelFamily(
  menu: EffortMenu,
  family: ChatGptWebModelFamily,
  effort: ChatGptWebAdapterEffort,
  effortIndex: number,
  settleMs = 0,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + settleMs;
  let checks: Record<string, unknown> = {};
  let stage = "family_radio";
  let attempts = 0;
  const started = performance.now();
  const history: Record<string, unknown>[] = [];
  let lastState = "", droppedStates = 0;
  let sawReadableMismatch = false;
  let menuObservationMissing = false;
  let lastReadable: { snapshot: ModelSnapshot; checks: Record<string, unknown>; attempt: number } | undefined;
  let reason = "selection_mismatch";
  const observe = () => {
    const state = JSON.stringify({ stage, checks });
    if (state === lastState) return;
    lastState = state;
    const entry = { stage, checks, elapsedMs: Math.round(performance.now() - started), attempts };
    // Retain the first observation and latest 31 changes. Report loss explicitly.
    if (history.length >= 32) { history.splice(1, 1); droppedStates++; }
    history.push(entry);
    diagnosticEvent("info", "browser.model_verification_state", { modelFamily: family, requestedEffort: effort, ...entry });
  };
  try {
    do {
      signal?.throwIfAborted();
      attempts++;
      stage = "family_radio";
      const option = await familyOption(menu, family);
      const radio = await option.evaluateAll(rows => ({ count: rows.length,
        checked: rows.length === 1 && rows[0]!.getAttribute("aria-checked") === "true" }));
      checks = { radio };
      stage = "model_snapshot";
      const snapshot = await readChatGptModelSnapshot(menu.slider);
      const state = snapshot && parseChatGptEffortSliderState(snapshot.min, snapshot.max, snapshot.value);
      const sliderMatches = !!state && state.value === state.min + effortIndex;
      const descriptions = modelDescriptionChecks(snapshot?.descriptions ?? [], family, effort)
        .map((description, index) => ({ ...description, source: snapshot?.descriptionSources?.[index] ?? "unknown" }));
      const recognized = descriptions.filter(description => description.recognized);
      const descriptionsMatch = recognized.length > 0 && recognized.every(description =>
        description.familyMatches && description.nameMatches && description.effortMatches);
      // An unrecognized description is uncertainty, not proof of another selection.
      // This only improves diagnosis: the acceptance predicates remain unchanged.
      reason = !snapshot ? "observation_failed" : radio.checked && sliderMatches && !descriptionsMatch
        && !recognized.some(description => !description.familyMatches || !description.nameMatches
          || description.effort !== "unknown" && !description.effortMatches)
        ? "description_unknown" : "selection_mismatch";
      checks = { radio, snapshotPresent: !!snapshot, sliderValid: !!state,
        ...(snapshot ? { controlId: snapshot.controlId, headerCount: snapshot.headerCount, connected: snapshot.connected, visible: snapshot.visible, busy: snapshot.busy } : {}),
        ...(snapshot?.relationships ? { relationships: snapshot.relationships } : {}),
        ...(snapshot?.descriptionEvidence ? { descriptionNodes: snapshot.descriptionEvidence.map(({ text, reference, ...structure }) => structure) } : {}),
        ...(state ? { slider: { ...state, target: state.min + effortIndex } } : {}),
        sliderMatches, descriptions: descriptions.slice(0, 8), descriptionCount: descriptions.length,
        omittedDescriptions: Math.max(0, descriptions.length - 8), descriptionsMatch };
      if (snapshot) lastReadable = { snapshot, checks, attempt: attempts };
      observe();
      if (radio.checked && sliderMatches && descriptionsMatch) return;
      if (snapshot && radio.count > 0) sawReadableMismatch = true;
      menuObservationMissing = !snapshot;
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (true);
  } catch (error) {
    observe();
    diagnosticEvent("warning", "browser.model_verification_failed", { modelFamily: family, requestedEffort: effort,
      stage, reason: "observation_failed", attempts, checks, history, droppedStates, submission: "not-sent" });
    throw error;
  }
  if (menuObservationMissing && !sawReadableMismatch) {
    diagnosticEvent("warning", "browser.model_verification_failed", { modelFamily: family, requestedEffort: effort,
      stage, reason: "observation_failed", attempts, checks, history, droppedStates, submission: "not-sent" });
    throw new ChatGptModelMenuObservationUnavailableError("ChatGPT model menu disappeared before its selection could be read");
  }
  diagnosticEvent("warning", "browser.model_verification_failed", { modelFamily: family, requestedEffort: effort,
    stage: "selection_confirmation", reason, attempts, checks, history, droppedStates, submission: "not-sent" });
  const failure = familyError(family);
  if (lastReadable) privateModelEvidence.set(failure, { version: 1, modelFamily: family, requestedEffort: effort,
    reason, checks: lastReadable.checks, sampledAttempt: lastReadable.attempt, terminalAttempt: attempts,
    descriptions: lastReadable.snapshot.descriptionEvidence ?? [],
    omittedDescriptions: Math.max(0, lastReadable.snapshot.descriptions.length - (lastReadable.snapshot.descriptionEvidence?.length ?? 0)) });
  throw failure;
}
