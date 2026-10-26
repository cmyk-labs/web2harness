import type { Locator, Page } from "playwright-core";
import type { ChatGptWebAccountCapabilities } from "../models/chatgpt-web-models";
export { CHATGPT_ASSISTANT_TURN_SELECTOR } from "../../launcher/shared/chatgpt-answer-dom.cjs";

export const CHATGPT_TEMPORARY_CHAT_URL = "https://chatgpt.com/?temporary-chat=true";
export const CHATGPT_SAVED_CHAT_URL = "https://chatgpt.com/";

export function chatGptNewChatUrl(useSavedChats = false): string {
  return useSavedChats ? CHATGPT_SAVED_CHAT_URL : CHATGPT_TEMPORARY_CHAT_URL;
}
export const CHATGPT_COMPOSER_SELECTOR = [
  '[data-testid="prompt-textarea"]',
  "#prompt-textarea",
  '[contenteditable="true"][data-lexical-editor="true"]',
  'form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]',
].join(", ");
export const CHATGPT_EFFORT_CONTROL_SELECTOR = [
  'button[aria-haspopup="menu"][data-tone="neutral"]',
  'button[data-testid="model-switcher-dropdown-button"][aria-haspopup="menu"]',
  'button[data-codex-intelligence-trigger="true"][data-composer-navigation-target="reasoning"][aria-haspopup="menu"]',
].join(", ");
export const CHATGPT_EFFORT_MENU_SELECTOR = [
  '[data-testid="composer-intelligence-picker-content"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])',
  '[role="menu"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])',
  '[role="group"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])',
  '[role="menu"]:has([data-model-picker-power-slider])',
].join(", ");
export const CHATGPT_EFFORT_ITEM_SELECTOR = '[role="menuitemradio"]';
export const CHATGPT_EFFORT_SLIDER_CONTAINER_SELECTOR = '[data-model-reasoning-effort-slider], [data-model-picker-power-slider]';
export const CHATGPT_EFFORT_SLIDER_SELECTOR = '[data-model-reasoning-effort-slider] [role="slider"], [data-model-picker-power-slider] [role="slider"]';
export const CHATGPT_EFFORT_SLIDER_MAX_OPTIONS = 5;
export const CHATGPT_MODEL_CONTROL_HYDRATION_MS = 120_000;
export const CHATGPT_UI_ACTION_TIMEOUT_MS = 60_000;
export const CHATGPT_MODEL_CONTROL_SETTLE_MS = 30_000;

/** Current pickers split the model version and effort across the active header and slider. */
export async function readChatGptModelAnnouncements(slider: Locator): Promise<string[]> {
  return (await readChatGptModelSnapshot(slider))?.descriptions ?? [];
}

/** Observe one picker revision without auto-waiting for a menu that may have closed. */
export async function readChatGptModelSnapshot(slider: Locator) {
  return slider.evaluateAll((elements, controlSelector) => {
    if (elements.length !== 1) return undefined;
    const element = elements[0]!;
    const doc = element.ownerDocument;
    // Ephemeral node identity detects remounts without writing DOM attributes or page text.
    const nodeId = (node: Element | null): string | undefined => {
      if (!node) return undefined;
      try {
        const observedDoc = doc as Document & { __web2harnessModelControls?: WeakMap<Element, string> };
        const controls = observedDoc.__web2harnessModelControls ??= new WeakMap<Element, string>();
        let id = controls.get(node);
        if (!id) { id = crypto.randomUUID(); controls.set(node, id); }
        return id;
      } catch { return undefined; } // Optional diagnostic identity never changes verification.
    };
    const controlId = nodeId(element);
    const item = element.closest('[role="menuitem"]');
    const references = (item?.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    const descriptionNodes: (Element | null)[] = references.map(id => doc.getElementById(id));
    const descriptions = descriptionNodes.map(node => node?.textContent ?? "");
    const descriptionSources = descriptions.map(() => "aria" as "aria" | "header");
    const menu = element.closest('[role="menu"]');
    const rendered = (node: Element): boolean => {
      for (let parent: Element | null = node; parent; parent = parent.parentElement) {
        if (parent.matches('[hidden], [inert], [aria-hidden="true"]')) return false;
        const style = getComputedStyle(parent);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
      }
      return true;
    };
    const headers = [...(menu?.querySelectorAll('[data-model-picker-view-toggle="true"]') ?? [])]
      .filter(header => header.closest('[role="menu"]') === menu && rendered(header));
    if (headers.length > 1) throw new Error("ChatGPT model picker exposes multiple active model headers");
    if (headers.length === 1) {
      const content = headers[0]!.querySelector('[data-menu-row-content]') ?? headers[0]!;
      const words: string[] = [];
      const walker = doc.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.parentElement && rendered(node.parentElement)) {
          const word = node.textContent?.trim();
          if (word) words.push(word);
        }
      }
      descriptions.push(words.join(" "));
      descriptionSources.push("header");
      descriptionNodes.push(headers[0]!);
    }
    // Capture relationships from this same revision. Only a bounded private failure
    // sample contains reference strings/text; ordinary diagnostics project predicates.
    const descriptionEvidence = descriptions.slice(0, 8).map((text, index) => {
      const node = descriptionNodes[index] ?? null;
      return { source: descriptionSources[index]!, index, nodeId: nodeId(node), present: !!node,
        connected: node?.isConnected ?? false, visible: !!node && rendered(node),
        inMenu: !!menu && node?.closest('[role="menu"]') === menu,
        textChars: text.length, text: text.slice(0, 512), truncated: text.length > 512,
        ...(references[index] ? { reference: references[index]!.slice(0, 128) } : {}) };
    });
    const owners = [...doc.querySelectorAll(controlSelector)].filter(control => !!menu && (
      !!menu.id && (control.getAttribute("aria-controls") ?? "").split(/\s+/).includes(menu.id)
      || !!control.id && (menu.getAttribute("aria-labelledby") ?? "").split(/\s+/).includes(control.id)));
    const language = doc.documentElement.lang.toLowerCase();
    const relationships = { itemId: nodeId(item), menuId: nodeId(menu), ownerCount: owners.length,
      menuPresent: !!menu, menuVisible: !!menu && rendered(menu),
      owners: owners.slice(0, 4).map(owner => ({ nodeId: nodeId(owner), connected: owner.isConnected,
        visible: rendered(owner), expanded: owner.getAttribute("aria-expanded") === "true",
        closed: owner.getAttribute("aria-expanded") === "false" || owner.getAttribute("data-state") === "closed" })),
      language: /^en(?:-|$)/.test(language) ? "en" : /^zh(?:-|$)/.test(language) ? "zh" : language ? "other" : "unknown" };
    return { descriptions, descriptionSources, controlId, headerCount: headers.length,
      descriptionEvidence, relationships,
      connected: element.isConnected, visible: rendered(element), busy: menu?.getAttribute("aria-busy") === "true",
      min: element.getAttribute("aria-valuemin"),
      max: element.getAttribute("aria-valuemax"), value: element.getAttribute("aria-valuenow") };
  }, CHATGPT_EFFORT_CONTROL_SELECTOR);
}

/** Resolve only inside the verified composer's form; multiple submitters are an error. */
export const CHATGPT_SEND_BUTTON_SELECTOR = '[data-testid="send-button"], button[type="submit"]';
// The product supports English and Simplified Chinese ChatGPT interfaces only. Web build 67419903
// (2026-10-26) titles the zh-CN expired-session dialog "登录会话已过期"; earlier zh-CN wording stays recognized.
export const CHATGPT_SIGN_IN_PATTERN = /^(?:Log in|Sign in|登录)$/i;
export const CHATGPT_SESSION_EXPIRED_PATTERN = /Your session has expired|登录会话已过期|你的会话已过期|您的会话已过期/i;
export const CHATGPT_STOP_BUTTON_SELECTOR ='[data-testid="stop-button"], form[data-chatgpt-composer] button[type="button"]:is([aria-label="Stop"], [aria-label="停止"])';
// The new footer is shared with user messages. Response extraction additionally requires
// this control to FOLLOW the last assistant answer, excluding the user's earlier footer.
export const CHATGPT_COMPLETION_ACTION_SELECTOR = 'button[data-testid="copy-turn-action-button"], [data-turn-key] .turn-action-controls button';
export const CHATGPT_USER_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="user"]:not([data-turn-key] *)',
  '[data-testid^="conversation-turn-"][data-message-author-role="user"]:not([data-turn-key] *)',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="user"]):not([data-turn-key] *)',
  '[data-turn-key]:has([data-user-message-bubble])',
].join(", ");

/** The new renderer groups both roles under the user's stable turn key. */
export function chatGptAssistantTurnSelector(identity: string): string {
  const prefix = "group:assistant:";
  return identity.startsWith(prefix)
    ? `[data-turn-key=${JSON.stringify(identity.slice(prefix.length))}]:has([data-conversation-role="assistant"], [data-chatgpt-agent-turn-start])`
    : `[data-turn-id=${JSON.stringify(identity)}]`;
}

export interface ChatGptEffortSliderState {
  min: number;
  max: number;
  value: number;
}

export interface ChatGptEffortActivation {
  method: "already-open" | "click" | "pointerdown";
  menu: Locator;
  sliderContainer: Locator;
  slider: Locator;
}

export function chatGptEffortSlider(page: Page): { sliderContainer: Locator; slider: Locator } {
  const sliderContainer = page.locator(CHATGPT_EFFORT_SLIDER_CONTAINER_SELECTOR).filter({ visible: true });
  // The current picker keeps ARIA values on a zero-width, aria-hidden semantic input.
  // Its visible container proves the active surface; the input proves the effort range.
  return { sliderContainer, slider: sliderContainer.locator('[role="slider"]') };
}

function effortMenuSelectorForId(menuId: string): string {
  return `[id=${JSON.stringify(menuId)}]`;
}

async function readEffortOwner(control: Locator) {
  return control.evaluateAll(elements => {
    if (elements.length !== 1) return undefined;
    const element = elements[0]!;
    return { id: element.id, menuId: element.getAttribute("aria-controls"),
      expanded: element.getAttribute("aria-expanded"), state: element.getAttribute("data-state") };
  });
}

function effortMenuForOwner(page: Page, owner: NonNullable<Awaited<ReturnType<typeof readEffortOwner>>>): Locator {
  if (owner.menuId) return page.locator(effortMenuSelectorForId(owner.menuId));
  if (owner.id) return page.locator(`[role="menu"][aria-labelledby~=${JSON.stringify(owner.id)}]`).filter({ visible: true });
  return page.locator(CHATGPT_EFFORT_MENU_SELECTOR).filter({ visible: true });
}

export async function chatGptEffortMenuForControl(page: Page, control: Locator): Promise<Locator> {
  const owner = await readEffortOwner(control);
  if (!owner) throw new Error("ChatGPT effort picker owner state is unavailable");
  return effortMenuForOwner(page, owner);
}

async function visibleEffortSurface(
  page: Page,
  control: Locator,
): Promise<Omit<ChatGptEffortActivation, "method"> | undefined> {
  // The exit animation keeps a closed menu's slider visible after Escape. Read the
  // owner state first: selecting that outgoing range races its removal from the DOM.
  const owner = await readEffortOwner(control);
  if (!owner || owner.expanded === "false" || owner.state === "closed") return undefined;
  const menu = effortMenuForOwner(page, owner);
  const surface = chatGptEffortSlider(page);
  // An open menu is not yet a usable effort picker: hydration can leave its slider absent.
  // Returning early made the next snapshot wait on a stale locator for the default 30 seconds.
  if (await surface.sliderContainer.isVisible().catch(() => false)) {
    return { menu, ...surface };
  }
  return undefined;
}

async function waitForEffortSurface(
  page: Page,
  control: Locator,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Omit<ChatGptEffortActivation, "method"> | undefined> {
  const deadline = Date.now() + timeoutMs;
  do {
    signal?.throwIfAborted();
    const surface = await visibleEffortSurface(page, control);
    if (surface) return surface;
    if (Date.now() >= deadline) return undefined;
    await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
  } while (true);
}

async function waitForEffortMenuOpen(page: Page, control: Locator, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    signal?.throwIfAborted();
    const owner = await readEffortOwner(control);
    if (owner && owner.expanded !== "false" && owner.state !== "closed"
      && await effortMenuForOwner(page, owner).isVisible().catch(() => false)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (true);
}

async function clearGhostEffortState(page: Page, control: Locator, signal?: AbortSignal): Promise<void> {
  const owner = await readEffortOwner(control);
  if (owner?.expanded === "true" || owner?.state === "open") {
    signal?.throwIfAborted();
    await page.keyboard.press("Escape").catch(() => {});
  }
}

export async function activateChatGptEffortMenu(
  page: Page,
  control: Locator,
  options: { settleMs?: number; signal?: AbortSignal } = {},
): Promise<ChatGptEffortActivation> {
  options.signal?.throwIfAborted();
  const openSurface = await visibleEffortSurface(page, control);
  if (openSurface) return { method: "already-open", ...openSurface };

  const settleMs = options.settleMs ?? CHATGPT_MODEL_CONTROL_HYDRATION_MS;
  const menuSettleMs = options.settleMs ?? CHATGPT_MODEL_CONTROL_SETTLE_MS;
  const actionTimeout = options.settleMs === undefined ? CHATGPT_UI_ACTION_TIMEOUT_MS : Math.max(1, settleMs);
  const waitForOpenedSurface = async () => await waitForEffortMenuOpen(page, control, menuSettleMs, options.signal)
    ? waitForEffortSurface(page, control, settleMs, options.signal) : undefined;
  await clearGhostEffortState(page, control, options.signal);
  // This control opens an in-document menu. Its owned surface below proves readiness;
  // waiting for unrelated navigation can time out after the click already succeeded.
  options.signal?.throwIfAborted();
  await control.click({ force: true, noWaitAfter: true, timeout: actionTimeout, signal: options.signal });
  const clickedSurface = await waitForOpenedSurface();
  if (clickedSurface) return { method: "click", ...clickedSurface };

  await clearGhostEffortState(page, control, options.signal);
  options.signal?.throwIfAborted();
  await control.dispatchEvent("pointerdown", {
    button: 0,
    buttons: 1,
    pointerType: "mouse",
    isPrimary: true,
  }, { timeout: actionTimeout, signal: options.signal });
  const pointerSurface = await waitForOpenedSurface();
  if (pointerSurface) return { method: "pointerdown", ...pointerSurface };
  throw new Error(
    "ChatGPT effort control did not expose its owned menu or structural slider after click and primary pointerdown",
  );
}

/** Close the composer-owned picker and acknowledge its state before reading its label.
 * Retained Electron surfaces can ignore an unfocused Escape. A still-open owner may
 * be toggled through its own pointer handler; never toggle an already-closed picker. */
export async function closeChatGptEffortMenu(
  page: Page, control: Locator, options: { settleMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const settleMs = options.settleMs ?? CHATGPT_MODEL_CONTROL_SETTLE_MS;
  const closed = async () => {
    const owner = await readEffortOwner(control);
    return owner?.expanded === "false" && owner.state !== "open";
  };
  const waitClosed = async () => {
    const deadline = Date.now() + settleMs;
    do {
      options.signal?.throwIfAborted();
      if (await closed()) return true;
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (true);
  };
  if (await closed()) return;
  if ((await readEffortOwner(control))?.expanded !== "true") throw new Error("ChatGPT effort picker owner state is unavailable");
  options.signal?.throwIfAborted();
  await page.keyboard.press("Escape");
  if (await waitClosed()) return;
  // Recheck immediately before acting: Escape may have committed after the wait.
  if (await closed()) return;
  if ((await readEffortOwner(control))?.expanded !== "true") throw new Error("ChatGPT effort picker owner changed while closing");
  options.signal?.throwIfAborted();
  await control.dispatchEvent("pointerdown", { button: 0, buttons: 1, pointerType: "mouse", isPrimary: true },
    { timeout: options.settleMs === undefined ? CHATGPT_UI_ACTION_TIMEOUT_MS : Math.max(1, settleMs), signal: options.signal });
  if (!await waitClosed()) throw new Error("ChatGPT effort picker did not close; model selection was not confirmed");
}

function safeIntegerAttribute(value: string | null): number | undefined {
  if (value === null || !/^-?\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function parseChatGptEffortSliderState(
  rawMin: string | null,
  rawMax: string | null,
  rawValue: string | null,
): ChatGptEffortSliderState | undefined {
  const min = safeIntegerAttribute(rawMin);
  const max = safeIntegerAttribute(rawMax);
  const value = safeIntegerAttribute(rawValue);
  if (min === undefined || max === undefined || value === undefined) return undefined;
  const optionCount = max - min + 1;
  if (optionCount < 1 || optionCount > CHATGPT_EFFORT_SLIDER_MAX_OPTIONS) return undefined;
  if (value < min || value > max) return undefined;
  return { min, max, value };
}

export async function readChatGptEffortSnapshot(
  sliderContainer: Locator,
  timeoutMs = CHATGPT_MODEL_CONTROL_SETTLE_MS,
  signal?: AbortSignal,
): Promise<ChatGptEffortSliderState & { available: boolean[] }> {
  const deadline = Date.now() + timeoutMs;
  do {
    signal?.throwIfAborted();
    // Read the range, selection and locks in one DOM revision. Separate Playwright
    // reads can straddle hydration and combine a five-step range with four ticks.
    const snapshot = await sliderContainer.evaluate(container => {
      const sliders = container.querySelectorAll('[role="slider"]');
      const slider = sliders.length === 1 ? sliders[0] : undefined;
      const power = container.hasAttribute("data-model-picker-power-slider")
        && Boolean(container.querySelector('[data-orientation="horizontal"][aria-disabled="false"]'));
      return {
        min: slider?.getAttribute("aria-valuemin") ?? null,
        max: slider?.getAttribute("aria-valuemax") ?? null,
        value: slider?.getAttribute("aria-valuenow") ?? null,
        locks: Array.from(container.querySelectorAll("[data-selected]"), tick =>
          tick.getAttribute("data-locked") ?? (power ? "false" : null)),
      };
    }, undefined, { timeout: Math.max(1, deadline - Date.now()), signal });
    const state = parseChatGptEffortSliderState(snapshot.min, snapshot.max, snapshot.value);
    if (!state) throw new Error("ChatGPT effort slider exposed an invalid ARIA range");
    if (snapshot.locks.some(lock => lock !== "true" && lock !== "false")) break;
    if (snapshot.locks.length === state.max - state.min + 1) {
      return { ...state, available: snapshot.locks.map(lock => lock === "false") };
    }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (true);
  throw new Error("ChatGPT effort availability could not be verified from its slider ticks");
}

async function anyVisible(locator: Locator): Promise<boolean> {
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    if (await locator.nth(index).isVisible().catch(() => false)) return true;
  }
  return false;
}

export async function assertAuthenticatedChatGptPage(page: Page): Promise<void> {
  const composer = page.locator(
    CHATGPT_COMPOSER_SELECTOR,
  );
  if (!await anyVisible(composer)) {
    throw new Error("ChatGPT authentication could not be verified: no visible composer is present");
  }
}

export async function assertTemporaryChatPage(page: Page): Promise<void> {
  await assertNewChatPage(page);
}

export async function assertNewChatPage(page: Page, useSavedChats = false): Promise<void> {
  const url = new URL(page.url());
  const expected = new URL(chatGptNewChatUrl(useSavedChats));
  if (url.origin !== expected.origin || url.pathname !== expected.pathname
    || (url.searchParams.get("temporary-chat") === "true") === useSavedChats) {
    throw new Error(`ChatGPT left the requested new ${useSavedChats ? "saved" : "Temporary"} Chat surface (${page.url()})`);
  }
}

export async function detectChatGptAccountCapabilities(
  page: Page,
  options: { selectorTimeoutMs?: number; stableAbsenceMs?: number } = {},
): Promise<ChatGptWebAccountCapabilities & { extraHighAvailable: boolean }> {
  const composers = page.locator(CHATGPT_COMPOSER_SELECTOR).filter({ visible: true });
  const composer = composers;
  const composerForm = composer.locator("xpath=ancestor::form[1]");
  const effortButton = composerForm.locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
  const deadline = Date.now() + (options.selectorTimeoutMs ?? CHATGPT_MODEL_CONTROL_HYDRATION_MS);
  const stableAbsenceMs = options.stableAbsenceMs ?? 3_000;
  let absenceSince: number | undefined;
  let presenceObservations = 0;
  while (true) {
    const effortVisible = await effortButton.isVisible();
    if (effortVisible) {
      presenceObservations += 1;
      absenceSince = undefined;
      if (presenceObservations >= 2) break;
      await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
      continue;
    }
    presenceObservations = 0;
    const composerReady = await composers.count().then(count => count === 1).catch(() => false);
    const formReady = await composerForm.count().then(count => count === 1).catch(() => false);
    const documentReady = await page.evaluate(() => document.readyState === "complete").catch(() => false);
    if (composerReady && formReady && documentReady) {
      absenceSince ??= Date.now();
    } else {
      absenceSince = undefined;
    }
    if (Date.now() >= deadline) {
      // ChatGPT can mount a usable composer before the account's model list arrives.
      // A short absence is not a capability result; use the complete inspection budget.
      if (absenceSince !== undefined && Date.now() - absenceSince >= stableAbsenceMs) {
        return { solAvailable: false, extraHighAvailable: false, proAvailable: false };
      }
      throw new Error("ChatGPT account capability probe did not reach a stable composer state");
    }
    await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
  }
  const menu = page.locator(CHATGPT_EFFORT_MENU_SELECTOR).last();
  const menuVisible = await menu.isVisible().catch(() => false);
  const menuExpanded = (await readEffortOwner(effortButton))?.expanded;
  if (!menuVisible && menuExpanded !== "true") await effortButton.press("Enter", { timeout: CHATGPT_UI_ACTION_TIMEOUT_MS });
  try {
    if (!await waitForEffortMenuOpen(page, effortButton, options.selectorTimeoutMs ?? CHATGPT_MODEL_CONTROL_SETTLE_MS)) {
      throw new Error("ChatGPT account capability picker did not open its owned menu");
    }
    const { sliderContainer, slider } = chatGptEffortSlider(page);
    const timeout = options.selectorTimeoutMs ?? CHATGPT_MODEL_CONTROL_HYDRATION_MS;
    // Model radio rows can hydrate before the effort control. They carry no evidence
    // of the account's reasoning range, so an absent slider must fail, not cache false.
    await sliderContainer.waitFor({ state: "visible", timeout });
    await slider.waitFor({ state: "attached", timeout });
    const { available } = await readChatGptEffortSnapshot(sliderContainer, options.selectorTimeoutMs ?? CHATGPT_MODEL_CONTROL_SETTLE_MS);
    return { solAvailable: true, extraHighAvailable: available[3] === true, proAvailable: available[4] === true };
  } finally {
    await page.keyboard.press("Escape").catch(() => {});
  }
}
