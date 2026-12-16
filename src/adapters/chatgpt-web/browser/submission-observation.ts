import { readCompletionAnnouncement } from "./completion-announcement";
import { type Locator, type Page, type Request, type Response } from "playwright-core";
import { CHATGPT_ASSISTANT_TURN_SELECTOR, CHATGPT_STOP_BUTTON_SELECTOR, CHATGPT_USER_TURN_SELECTOR } from "../../../browser/session";
import { ChatGptWebAdapterError } from "../adapter-error";
import { type ChatGptTurnProgressReader } from "../tools/turn-progress";
import { ChatGptCompletionTracker, withChatGptBrowserObservationTimeout, type ChatGptSubmissionEvidence } from "./turn-observation";
import { CHATGPT_DOM_REVISION_ATTRIBUTES } from "./response-dom";
import { throwIfPromptAttachmentAborted, withBrowserTurnAbort } from "./turn-operations";
import { throwIfChatGptRateLimitDialog, throwIfChatGptSessionFailureAlert } from "./session-alerts";

export function inputSizeRejection(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    "ChatGPT rejected this message because it exceeds the selected mode's input-size limit. Compact the task before retrying.",
    { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
  );
}

// The current UI renders message_length_exceeds_limit as an ordinary response error.
// Observe only browser-issued submissions from this owned page after Send is activated;
// an old response, another tab, or a background endpoint cannot classify this turn.
export class ChatGptSubmissionRejectionObserver {
  private page?: Page;
  private readonly requests = new Set<Request>();
  private checks: Array<Promise<ChatGptWebAdapterError | undefined>> = [];

  private readonly onRequest = (request: Request): void => {
    if (!this.page || request.method() !== "POST"
      || request.url() !== "https://chatgpt.com/backend-api/f/conversation"
      || request.frame() !== this.page.mainFrame()) return;
    this.requests.add(request);
  };

  private readonly onResponse = (response: Response): void => {
    if (!this.requests.delete(response.request()) || response.status() !== 413
      || !response.headers()["content-type"]?.includes("application/json")) return;
    this.checks.push(withChatGptBrowserObservationTimeout(response.json(), 3_000)
      .then(body => body?.detail?.code === "message_length_exceeds_limit"
        ? inputSizeRejection() : undefined)
      // Unreadable or unfamiliar responses do not establish a size rejection. The normal
      // bound-response DOM error remains authoritative in that case.
      .catch(() => undefined));
  };

  begin(page: Page): void {
    this.dispose();
    this.checks = [];
    this.page = page;
    page.on("request", this.onRequest);
    page.on("response", this.onResponse);
  }

  async failure(): Promise<ChatGptWebAdapterError | undefined> {
    return (await Promise.all(this.checks)).find(error => error !== undefined);
  }

  dispose(): void {
    this.page?.off("request", this.onRequest);
    this.page?.off("response", this.onResponse);
    this.page = undefined;
    this.requests.clear();
  }
}

export interface ChatGptSubmissionBaseline {
  userTurns: Locator;
  responseTurns: Locator;
  initialTurnIdentities: readonly string[];
  domCache: ChatGptSubmissionDomCache;
  submittedText?: string;
  acceptedUserIdentity?: string;
}

export interface ChatGptSubmissionDomState {
  userTurnCount: number;
  assistantTurnCount: number;
  visibleStopButtonCount: number;
  turnIdentities: string[];
  userIdentities: string[];
  responseIdentities: string[];
  observedTurnIdentities: string[];
}

export interface ChatGptSubmissionDomCache {
  key?: string;
  snapshot?: ChatGptSubmissionDomState;
  fullScans?: number;
  cacheHits?: number;
}

interface SubmissionProbe {
  currentSubmissionAnswerText(page: Page, baseline: ChatGptSubmissionBaseline, signal?: AbortSignal): Promise<string>;
  currentSubmissionEvidence(page: Page, baseline: ChatGptSubmissionBaseline, signal?: AbortSignal): Promise<ChatGptSubmissionEvidence | undefined>;
  waitForTurnDomOrExternalProgress(page: Page, revision: number, progress?: ChatGptTurnProgressReader, signal?: AbortSignal): Promise<void>;
}

export async function waitForSubmissionAccepted(
  probe: SubmissionProbe,
  page: Page,
  baseline: ChatGptSubmissionBaseline,
  signal?: AbortSignal,
  externalProgress?: ChatGptTurnProgressReader,
  initialToolBatchRevision = externalProgress?.snapshot().lastToolBatchRevision ?? 0,
  completionTracker?: ChatGptCompletionTracker,
  responseAccepted?: () => boolean,
  stopAfterProbe?: AbortSignal,
): Promise<ChatGptSubmissionEvidence> {
  if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
  for (;;) {
    if (signal?.aborted || stopAfterProbe?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if (responseAccepted?.()) return "response_stream";
    const progress = externalProgress?.snapshot();
    if (progress
      && externalProgress
      && completionTracker?.needsToolBatchObservation(progress.lastToolBatchRevision)) {
      await probe.currentSubmissionAnswerText(page, baseline, signal);
      const completion = await readCompletionAnnouncement(page, completionTracker.announcementKey);
      completionTracker.observeToolBatch(progress.lastToolBatchRevision, completion.revision);
      await externalProgress.acknowledgeToolBatch(progress.lastToolBatchRevision);
    }
    if (progress && progress.lastToolBatchRevision > initialToolBatchRevision) return "mcp_tool_call";
    await throwIfChatGptSessionFailureAlert(page);
    // The concurrent observer cannot press a modal button while another input owns the page.
    await throwIfChatGptRateLimitDialog(page, !stopAfterProbe);
    // Until the new response is bound, last() can still be a historical failed answer.
    // Response errors are checked against the bound current turn in the observation loops.
    let evidence: ChatGptSubmissionEvidence | undefined;
    if (externalProgress) {
      const progressWaitAbort = new AbortController();
      const progressSignal = signal
        ? AbortSignal.any([progressWaitAbort.signal, signal])
        : progressWaitAbort.signal;
      try {
        const observed = await withBrowserTurnAbort(Promise.race([
          probe.currentSubmissionEvidence(page, baseline, signal).then(value => ({ kind: "dom" as const, value })),
          externalProgress.waitForChange(progress?.revision ?? 0, progressSignal)
            .then(() => ({ kind: "external" as const })),
        ]), signal);
        if (observed.kind === "external") continue;
        evidence = observed.value;
      } finally {
        progressWaitAbort.abort();
      }
    } else {
      evidence = await probe.currentSubmissionEvidence(page, baseline, signal);
    }
    if (evidence) return evidence;
    if (responseAccepted?.()) return "response_stream";
    await probe.waitForTurnDomOrExternalProgress(
      page,
      progress?.revision ?? 0,
      externalProgress,
      stopAfterProbe ? signal ? AbortSignal.any([signal, stopAfterProbe]) : stopAfterProbe : signal,
    );
  }
}

export async function readSubmissionDomState(
  page: Page,
  cache?: ChatGptSubmissionDomCache,
  signal?: AbortSignal,
): Promise<ChatGptSubmissionDomState> {
  throwIfPromptAttachmentAborted(signal);
  const observed = await withChatGptBrowserObservationTimeout(withBrowserTurnAbort(page.evaluate(options => {
    type ObserverState = { id: string; revision: number; observer: MutationObserver; turnHistory?: Set<string> };
    const scope = globalThis as typeof globalThis & {
      __WEB2HARNESS_TURN_OBSERVER__?: ObserverState;
    };
    const observerState = scope.__WEB2HARNESS_TURN_OBSERVER__ ??= (() => {
      const state: ObserverState = {
        id: `${performance.timeOrigin}:${Math.random().toString(36).slice(2)}`,
        revision: 0,
        observer: undefined as unknown as MutationObserver,
      };
      state.observer = new MutationObserver(() => {
        state.revision += 1;
      });
      state.observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: options.attributeFilter,
      });
      return state;
    })();
    const observerKey = `${observerState.id}:${observerState.revision}`;
    if (options.knownKey === observerKey) return { key: observerKey };
    const identities = (elements: Element[], attribute: string): string[] => {
      const values = elements.map(element => element.getAttribute(attribute));
      if (values.some(value => typeof value !== "string" || value.trim().length === 0)) {
        throw new Error(`ChatGPT conversation turn has no stable ${attribute} identity`);
      }
      const typed = values as string[];
      if (new Set(typed).size !== typed.length) {
        throw new Error("ChatGPT exposed duplicate conversation turn identities");
      }
      return typed;
    };
    const visible = (element: Element): boolean => {
      const candidate = element as HTMLElement;
      const style = getComputedStyle(candidate);
      const bounds = candidate.getBoundingClientRect();
      return candidate.isConnected
        && style.visibility !== "hidden"
        && (bounds.width > 0 || bounds.height > 0);
    };
    // data-testid contains a display index: ChatGPT can renumber it while the same turn lives.
    // Virtualization removes a turn's section, but retains its outer identity container.
    const containers = [...document.querySelectorAll("[data-turn-id-container]")].filter(element =>
      !element.closest("[data-turn-key]")
      && element.parentElement?.closest("[data-turn-id-container]")?.getAttribute("data-turn-id-container")
        !== element.getAttribute("data-turn-id-container"));
    const turnIdentities = identities(containers, "data-turn-id-container");
    const legacyTurns = (selector: string) => [...document.querySelectorAll(selector)]
      .filter(element => element.getAttribute("data-turn-key") == null);
    const userIdentities = identities(legacyTurns(options.userTurnSelector), "data-turn-id");
    const responseIdentities = identities(legacyTurns(options.assistantTurnSelector), "data-turn-id");
    const knownTurns = new Set(turnIdentities);
    if ([...userIdentities, ...responseIdentities].some(identity => !knownTurns.has(identity))) {
      throw new Error("ChatGPT conversation turn has no matching identity container");
    }
    const groups = [...document.querySelectorAll("[data-turn-key]")];
    const groupKeys = identities(groups, "data-turn-key");
    groups.forEach((group, index) => {
      const user = `group:user:${groupKeys[index]}`;
      const assistant = `group:assistant:${groupKeys[index]}`;
      // Keep both logical roles in the baseline even when virtualization unmounts their
      // contents. Remounting an old answer must never acknowledge a new submission.
      turnIdentities.push(user, assistant);
      if (group.querySelector("[data-user-message-bubble]")) userIdentities.push(user);
      if (group.querySelector('[data-conversation-role="assistant"], [data-chatgpt-agent-turn-start]')) responseIdentities.push(assistant);
    });
    // Upstream 1be1e97c049b (#948): scrolling can unmount whole historical groups.
    // The retained document outlives helpers; a remount is not a new submission.
    // Remember only observed stable identities, never infer them from message text.
    const turnHistory = observerState.turnHistory ??= new Set<string>();
    for (const identity of turnIdentities) turnHistory.add(identity);
    return {
      key: observerKey,
      snapshot: {
        userTurnCount: userIdentities.length,
        assistantTurnCount: responseIdentities.length,
        visibleStopButtonCount: [...document.querySelectorAll(options.stopButtonSelector)].filter(visible).length,
        turnIdentities,
        userIdentities,
        responseIdentities,
        observedTurnIdentities: [...turnHistory],
      },
    };
  }, {
    userTurnSelector: CHATGPT_USER_TURN_SELECTOR,
    assistantTurnSelector: CHATGPT_ASSISTANT_TURN_SELECTOR,
    stopButtonSelector: CHATGPT_STOP_BUTTON_SELECTOR,
    knownKey: cache?.key,
    attributeFilter: [...CHATGPT_DOM_REVISION_ATTRIBUTES],
  }), signal));
  const snapshot = observed.snapshot ?? cache?.snapshot;
  if (!snapshot) throw new Error("ChatGPT turn DOM revision cache has no baseline snapshot");
  if (observed.snapshot && cache) {
    cache.key = observed.key;
    cache.snapshot = observed.snapshot;
    cache.fullScans = (cache.fullScans ?? 0) + 1;
  } else if (!observed.snapshot && cache?.snapshot) {
    cache.cacheHits = (cache.cacheHits ?? 0) + 1;
  }
  return snapshot;
}
