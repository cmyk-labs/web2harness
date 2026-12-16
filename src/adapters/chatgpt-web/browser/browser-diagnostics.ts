/** Private browser diagnostics: redact captured state and bound trace retention. */

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, rmSync, lstatSync, realpathSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Locator, Page } from "playwright-core";
import { atomicWriteFile } from "../../../config";
import { diagnosticContext, diagnosticError, diagnosticEvent } from "../../../diagnostics";
import {
  CHATGPT_ASSISTANT_TURN_SELECTOR,
  CHATGPT_COMPLETION_ACTION_SELECTOR,
  CHATGPT_COMPOSER_SELECTOR,
  CHATGPT_EFFORT_CONTROL_SELECTOR,
  CHATGPT_EFFORT_ITEM_SELECTOR,
  CHATGPT_EFFORT_SLIDER_CONTAINER_SELECTOR,
  CHATGPT_STOP_BUTTON_SELECTOR,
  CHATGPT_SEND_BUTTON_SELECTOR,
  CHATGPT_USER_TURN_SELECTOR,
} from "../../../browser/session";
import { withChatGptBrowserObservationTimeout } from "./turn-observation";
import { chatGptModelFailureEvidence } from "./model-selection";

export function redactChatGptUiDiagnostic(value: string): string {
  return value
    .replace(/<codex_context_json>[\s\S]*?<\/codex_context_json>/gi, "<codex_context_json>[redacted]</codex_context_json>")
    .replace(/\b(turn|binding|call)_[A-Za-z0-9_-]{12,}\b/g, "$1_[redacted]");
}

const CHATGPT_DIAGNOSTIC_SAFE_STRING_KEYS = new Set([
  "tag",
  "role",
  "ariaExpanded",
  "ariaChecked",
  "dataState",
  "dataHighlighted",
  "origin",
]);

/** Defense in depth: persisted browser traces contain structure, never rendered UI text. */
export function sanitizeChatGptBrowserDiagnosticState(value: unknown): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(sanitizeChatGptBrowserDiagnosticState);
  if (!value || typeof value !== "object") return undefined;
  return Object.fromEntries(Object.entries(value).flatMap(([key, candidate]) => {
    if (typeof candidate === "string") {
      return CHATGPT_DIAGNOSTIC_SAFE_STRING_KEYS.has(key) && candidate.length <= 200
        ? [[key, candidate]]
        : [];
    }
    const sanitized = sanitizeChatGptBrowserDiagnosticState(candidate);
    return sanitized === undefined ? [] : [[key, sanitized]];
  }));
}

const CHATGPT_BROWSER_DIAGNOSTIC_TRACE_LIMIT = 10;
const RESPONSE_EVIDENCE_MAX_BYTES = 4 * 1024 * 1024;
// Same retention horizon/budget as launcher logs, for this separate diagnostic pool.
// Legacy archives are deliberately outside this managed namespace: no implicit migration.
const RETAINED_DIRECTORY = "retained-v1";
const STATE_FILE = ".capture-state.json";
const RETENTION_MS = 7 * 86400000;
const RETAINED_BYTES = 100 * 1024 * 1024;
const METADATA_SLOTS = 64;
const DELIVERY_METADATA_SLOTS = 8;
const METADATA_BYTES = 8 * 1024;
const PAYLOAD_BUDGET = RETAINED_BYTES - (METADATA_SLOTS + DELIVERY_METADATA_SLOTS) * METADATA_BYTES;
type CaptureState = { version: 1; status: "active" | "completed" | "failed"; pid: number };
type EvidenceFile = "response-source.private.json" | "response-dom.private.json" | "browser-failure.private.json" | "response-delivery.private.json";

export class ChatGptResponseEvidenceStorageError extends Error {
  constructor(readonly code: "response_evidence_too_large" | "response_evidence_archive_full" | "response_evidence_archive_busy") {
    super(code === "response_evidence_too_large" ? "Response evidence exceeds archive budget"
      : code === "response_evidence_archive_busy" ? "Response evidence archive is busy" : "Response evidence archive is full");
  }
}

/** Adapted retention semantics from codex-chatgpt-web (MIT; notice in LICENSES):
 * https://github.com/miuuyy/codex-chatgpt-web/commit/6f43747eb5585ca623c0617e729826dfd680c5b7
 * Local differences: preserve legacy evidence, count active bytes, serialize writers, reserve
 * bounded minimal metadata, and use our existing seven-day log retention horizon.
 */
function ownerIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function privateFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw Error("Unsafe diagnostic file");
  return stat;
}

function managedRoot(root: string): string {
  privateDirectory(root);
  const directory = join(realpathSync(root), RETAINED_DIRECTORY);
  privateDirectory(directory);
  return directory;
}

// Never wait for another helper on the request path. Contention uses the metadata reserve.
function withRetentionLock<T>(root: string, action: () => T): T {
  const lock = join(root, ".retention-lock");
  const previous = privateFile(lock);
  if (previous) {
    const pid = Number(readFileSync(lock, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0 || ownerIsAlive(pid)) {
      throw new ChatGptResponseEvidenceStorageError("response_evidence_archive_busy");
    }
    // Serialize dead-owner recovery too: two cleaners must not unlink a new owner's lock.
    const recovery = join(root, ".retention-recovery");
    try { writeFileSync(recovery, String(process.pid), { flag: "wx", mode: 0o600 }); }
    catch { throw new ChatGptResponseEvidenceStorageError("response_evidence_archive_busy"); }
    try {
      if (privateFile(lock)) {
        const current = Number(readFileSync(lock, "utf8"));
        if (!Number.isSafeInteger(current) || current <= 0 || ownerIsAlive(current)) {
          throw new ChatGptResponseEvidenceStorageError("response_evidence_archive_busy");
        }
        unlinkSync(lock);
      }
    } finally { unlinkSync(recovery); }
  }
  try { writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ChatGptResponseEvidenceStorageError("response_evidence_archive_busy");
    throw error;
  }
  try { return action(); }
  finally { unlinkSync(lock); }
}

function writeState(directory: string, status: CaptureState["status"]): void {
  // Fixed length: publishing the terminal status does not grow an already budgeted capture.
  atomicWriteFile(join(directory, STATE_FILE), JSON.stringify({ version: 1, status, pid: process.pid } satisfies CaptureState).padEnd(256));
}

function managedCaptures(root: string) {
  // Public structural checkpoints keep their existing one-level export layout. Only traces
  // carrying our new ownership marker join this pool; historical unmarked traces stay intact.
  return [root, dirname(root)].flatMap(parent => readdirSync(parent, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory() || entry.isSymbolicLink()) return [];
    if (parent !== root && !/^[A-Za-z0-9_-]{6,128}-[a-f0-9]{8}$/.test(entry.name)) return [];
    const directory = join(parent, entry.name);
    const statePath = join(directory, STATE_FILE);
    if (!privateFile(statePath)) return []; // Unmarked/user-owned material is never adopted.
    const state = JSON.parse(readFileSync(statePath, "utf8")) as CaptureState;
    if (state.version !== 1 || !["active", "completed", "failed"].includes(state.status)
      || !Number.isSafeInteger(state.pid) || state.pid <= 0) throw Error("Invalid diagnostic ownership");
    let bytes = 0;
    for (const name of readdirSync(directory)) {
      const stat = privateFile(join(directory, name));
      if (stat) bytes += stat.size; // Reject links/nested directories, never traverse them.
    }
    return [{ parent, directory, bytes, at: lstatSync(directory).mtimeMs,
      active: state.status === "active" && ownerIsAlive(state.pid), failed: state.status !== "completed" }];
  }));
}

function removeCapture(root: string, directory: string): void {
  if (lstatSync(directory).isSymbolicLink() || dirname(realpathSync(directory)) !== realpathSync(root)
    || dirname(resolve(directory)) !== resolve(root)) throw Error("Diagnostic ownership changed");
  rmSync(directory, { recursive: true, force: true });
}

function pruneManagedCaptures(root: string, incomingBytes = 0, failure = true): boolean {
  const captures = managedCaptures(root);
  let retained = captures.filter(entry => entry.active).reduce((sum, entry) => sum + entry.bytes, 0);
  const canAdmit = retained + incomingBytes <= PAYLOAD_BUDGET;
  let successes = 0;
  const candidates = captures.filter(entry => !entry.active)
    .sort((a, b) => Number(b.failed) - Number(a.failed) || b.at - a.at || a.directory.localeCompare(b.directory));
  for (const entry of candidates) {
    // New successes cannot consume capacity reserved by retained failures.
    const reserve = canAdmit && (failure || !entry.failed) ? incomingBytes : 0;
    const expired = entry.at < Date.now() - RETENTION_MS;
    if (expired || (!entry.failed && ++successes > CHATGPT_BROWSER_DIAGNOSTIC_TRACE_LIMIT)
      || retained + entry.bytes + reserve > PAYLOAD_BUDGET) removeCapture(entry.parent, entry.directory);
    else retained += entry.bytes;
  }
  for (const [prefix, limit] of [["failure", METADATA_SLOTS], ["delivery", DELIVERY_METADATA_SLOTS]] as const) {
    for (let slot = 0; slot < limit; slot++) {
      const file = join(root, `${prefix}-${String(slot).padStart(2, "0")}.metadata.json`);
      const stat = privateFile(file);
      if (stat && stat.mtimeMs < Date.now() - RETENTION_MS) unlinkSync(file);
    }
  }
  return retained + incomingBytes <= PAYLOAD_BUDGET;
}

/** Only identifiers, finite counters and booleans; never error messages, bodies, URLs or arguments. */
function minimalMetadata(artifact: unknown, reason: string, file: EvidenceFile) {
  const source = artifact && typeof artifact === "object" ? artifact as Record<string, unknown> : {};
  const context = diagnosticContext.getStore() ?? {};
  const identity: Record<string, string> = {};
  for (const key of ["traceId", "threadId", "parentThreadId", "turnId", "requestId", "groupId", "attemptId", "checkpoint", "phase", "code", "causeCode", "finishReason"]) {
    const value = source[key] ?? context[key];
    if (typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)) identity[key] = value;
  }
  const counters: Record<string, number | boolean> = {};
  const summary = source.summary && typeof source.summary === "object" ? source.summary as Record<string, unknown> : {};
  for (const key of ["events", "retained", "retainedBytes", "projected", "withheld", "dropped", "framingIncomplete", "ended", "replayable", "publicTextChars", "continuationCount"]) {
    const value = summary[key] ?? source[key];
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) counters[key] = value;
  }
  return { version: 1, capturedAt: new Date().toISOString(), captureId: randomUUID(),
    storage: "metadata-only", reason, artifact: file, ...identity, summary: counters };
}

function persistMinimalMetadata(root: string, artifact: unknown, reason: string, file: EvidenceFile): string {
  const metadata = minimalMetadata(artifact, reason, file);
  const delivery = file === "response-delivery.private.json";
  const slots = Array.from({ length: delivery ? DELIVERY_METADATA_SLOTS : METADATA_SLOTS }, (_, slot) => {
    const name = `${delivery ? "delivery" : "failure"}-${String(slot).padStart(2, "0")}.metadata.json`;
    try { return [{ name, at: privateFile(join(root, name))?.mtimeMs ?? 0 }]; }
    catch { return []; } // A redirected slot is protected, not replaced.
  }).flat().sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
  if (!slots.length) throw Error("No safe diagnostic metadata slot");
  const reference = `${RETAINED_DIRECTORY}/${slots[0]!.name}`;
  // Fixed slots and bounded records also bound concurrent fallbacks when the main lock is busy.
  const serialized = JSON.stringify(metadata);
  if (Buffer.byteLength(serialized) > METADATA_BYTES) throw Error("Diagnostic metadata exceeds reserved budget");
  atomicWriteFile(join(root, slots[0]!.name), serialized);
  diagnosticEvent("warning", "browser.response_evidence_metadata_only", { ...metadata, evidence: reference });
  return reference;
}

/** Diagnostic capacity is not a task failure. A saturated archive retains a small safe receipt. */
export function persistChatGptResponseEvidence(root: string, artifact: unknown,
  file: EvidenceFile = "response-source.private.json"): string {
  const directoryRoot = managedRoot(root);
  try {
    const serialized = JSON.stringify(artifact);
    if (Buffer.byteLength(serialized) > RESPONSE_EVIDENCE_MAX_BYTES) throw new ChatGptResponseEvidenceStorageError("response_evidence_too_large");
    return withRetentionLock(directoryRoot, () => {
      const failure = file !== "response-delivery.private.json";
      if (!pruneManagedCaptures(directoryRoot, Buffer.byteLength(serialized) + 256, failure)) {
        throw new ChatGptResponseEvidenceStorageError("response_evidence_archive_full");
      }
      const name = `${failure ? "response-source" : "response-delivery"}-${randomUUID()}`;
      const directory = join(directoryRoot, name);
      mkdirSync(directory, { mode: 0o700 });
      writeState(directory, "active");
      try { atomicWriteFile(join(directory, file), serialized); }
      finally { writeState(directory, failure ? "failed" : "completed"); }
      return `${RETAINED_DIRECTORY}/${name}/${file}`;
    });
  } catch (error) {
    const reason = error instanceof ChatGptResponseEvidenceStorageError ? error.code : "response_evidence_write_failed";
    // Even if storage itself fails, the supervising log gets a safe, correlated receipt.
    diagnosticEvent("warning", "browser.response_evidence_degraded", minimalMetadata(artifact, reason, file));
    return persistMinimalMetadata(directoryRoot, artifact, reason, file);
  }
}

export function browserDiagnosticCheckpoint(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return safe || "checkpoint";
}

function privateDirectory(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("Unsafe diagnostic directory");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch { /* Windows ACLs are managed by the installer. */ }
}

export function pruneBrowserDiagnostics(root: string): void {
  try {
    const directory = managedRoot(root);
    withRetentionLock(directory, () => pruneManagedCaptures(directory));
  } catch { /* Retention is best-effort and never changes task execution. */ }
}

export class ChatGptBrowserDiagnostics {
  private readonly directory: string;
  private sequence = 0;
  private captures = 0;
  private failed = false;

  constructor(
    private readonly traceId: string,
    private readonly root: string,
    private readonly appName: string,
  ) {
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(traceId)) {
      throw new Error("ChatGPT browser diagnostic trace id is invalid");
    }
    this.directory = join(this.root, `${traceId}-${randomUUID().slice(0, 8)}`);
  }

  async capture(page: Page, checkpoint: string, error?: unknown): Promise<void> {
    let started = false;
    const failed = error !== undefined && diagnosticError(error).category !== "cancelled";
    try {
      const directoryRoot = managedRoot(this.root);
      withRetentionLock(directoryRoot, () => {
        if (!pruneManagedCaptures(directoryRoot, 256, failed)) throw new ChatGptResponseEvidenceStorageError("response_evidence_archive_full");
        privateDirectory(this.directory);
        writeState(this.directory, "active");
        this.captures++;
        this.failed ||= failed;
        started = true;
      });
      const sequence = String(++this.sequence).padStart(2, "0");
      const stem = `${sequence}-${browserDiagnosticCheckpoint(checkpoint)}`;
      const includeScreenshot = process.env.WEB2HARNESS_BROWSER_DIAGNOSTICS === "1";
      const [screenshotResult, stateResult] = await Promise.allSettled([
        includeScreenshot
          ? page.screenshot({ animations: "disabled", caret: "hide", timeout: 5_000, type: "png" })
          : Promise.resolve(undefined),
        withChatGptBrowserObservationTimeout(page.evaluate(({
          composerSelector,
          effortControlSelector,
          effortItemSelector,
          effortSliderContainerSelector,
          assistantTurnSelector,
          userTurnSelector,
          stopButtonSelector,
          sendButtonSelector,
          completionActionSelector,
          appName,
        }) => {
          const rendered = (element: Element): boolean => {
            const candidate = element as HTMLElement;
            const style = getComputedStyle(candidate);
            return candidate.isConnected
              && style.display !== "none"
              && style.visibility !== "hidden"
              && style.opacity !== "0";
          };

          const rows = (selector: string, limit = 40) => [...document.querySelectorAll(selector)]
            .filter(rendered)
            .slice(-limit)
            .map(element => {
              const rect = element.getBoundingClientRect();
              return {
                tag: element.tagName.toLowerCase(),
                role: element.getAttribute("role"),
                ariaExpanded: element.getAttribute("aria-expanded"),
                ariaChecked: element.getAttribute("aria-checked"),
                dataState: element.getAttribute("data-state"),
                dataHighlighted: element.getAttribute("data-highlighted"),
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                textChars: (element.textContent ?? "").length,
              };
            });
          const exactText = (element: Element, expected: string): boolean => (
            [element, ...element.querySelectorAll("*")].some(candidate => (
              candidate.children.length === 0
              && (candidate.textContent ?? "").replace(/\s+/g, " ").trim() === expected
            ))
          );
          const composers = [...document.querySelectorAll(composerSelector)].filter(rendered);
          const assistantTurns = [...document.querySelectorAll(assistantTurnSelector)].filter(rendered);
          const selectedConnectors = composers.flatMap(composer => (
            [...composer.querySelectorAll('[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"], [plugin-mention-path^="plugin://"][plugin-mention-display-name][contenteditable="false"]')]
          ))
            .filter(rendered);
          const exactConnectorRows = [...document.querySelectorAll('.__menu-item[tabindex="0"], [data-mention-list-scroll-area] button[data-list-navigation-item="true"]')]
            .filter(element => rendered(element) && exactText(element, appName));
          const currentUrl = new URL(location.href);
          const integerAttribute = (element: Element, name: string): number | null => {
            const raw = element.getAttribute(name);
            return raw !== null && /^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))
              ? Number(raw) : null;
          };
          return {
            location: {
              origin: currentUrl.origin,
              pathSegments: currentUrl.pathname.split("/").filter(Boolean).length,
              temporaryChat: currentUrl.searchParams.has("temporary-chat"),
            },
            titleChars: document.title.length,
            documentComplete: document.readyState === "complete",
            viewport: { width: innerWidth, height: innerHeight },
            visibility: { hidden: document.hidden, focused: document.hasFocus() },
            sendControls: composers.flatMap(composer => [...(composer.closest("form")?.querySelectorAll(sendButtonSelector) ?? [])])
              .slice(0, 4).map(element => {
                const rect = element.getBoundingClientRect();
                const x = Math.max(0, rect.left) + (Math.min(innerWidth, rect.right) - Math.max(0, rect.left)) / 2;
                const y = Math.max(0, rect.top) + (Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top)) / 2;
                const inViewport = rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0
                  && rect.left < innerWidth && rect.top < innerHeight;
                const hit = inViewport ? document.elementFromPoint(x, y) : null;
                return { connected: element.isConnected, rendered: rendered(element),
                  enabled: !element.matches(":disabled") && element.getAttribute("aria-disabled") !== "true",
                  rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, inViewport,
                  receivesPointer: !!hit && (element === hit || element.contains(hit)) };
              }),
            surfaceBound: typeof (globalThis as typeof globalThis & { __WEB2HARNESS_SURFACE_ID__?: unknown })
              .__WEB2HARNESS_SURFACE_ID__ === "string",
            // textContent avoids the synchronous layout forced by innerText on huge prompts.
            bodyTextChars: document.body?.textContent?.length ?? 0,
            composer: {
              visibleCount: composers.length,
              textChars: composers.map(element => (
                element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
                  ? element.value : element.textContent ?? ""
              ).length),
              editors: composers.map(element => {
                const textarea = element instanceof HTMLTextAreaElement ? element : undefined;
                const selection = element.ownerDocument.defaultView?.getSelection();
                return {
                  tag: element.tagName.toLowerCase(),
                  connected: element.isConnected,
                  contentEditable: (element as HTMLElement).isContentEditable,
                  readOnly: textarea ? textarea.readOnly : element.getAttribute("aria-readonly") === "true",
                  disabled: textarea ? textarea.matches(":disabled") : element.getAttribute("aria-disabled") === "true",
                  focused: element === document.activeElement,
                  caret: textarea ? {
                    available: textarea.selectionStart !== null && textarea.selectionEnd !== null,
                    collapsed: textarea.selectionStart !== null && textarea.selectionStart === textarea.selectionEnd,
                  } : {
                    available: Boolean(selection),
                    rangeCount: selection?.rangeCount ?? 0,
                    collapsed: selection?.isCollapsed ?? false,
                    anchorInside: Boolean(selection?.anchorNode && element.contains(selection.anchorNode)),
                    focusInside: Boolean(selection?.focusNode && element.contains(selection.focusNode)),
                  },
                };
              }),
              // When recognition fails, retain structure of the unmatched controls,
              // never their values, labels, HTML or other conversation contents.
              unrecognizedEditors: composers.length === 0
                ? [...document.querySelectorAll('textarea, [contenteditable="true"]')]
                  .filter(rendered).slice(0, 10).map(element => ({
                    tag: element.tagName.toLowerCase(),
                    role: element.getAttribute("role"),
                    attributes: Object.fromEntries([
                      "id", "data-testid", "data-lexical-editor", "data-composer-markdown",
                      "contenteditable", "placeholder", "autofocus", "disabled", "readonly",
                    ].map(name => [name, element.hasAttribute(name)])),
                    inForm: Boolean(element.closest("form")),
                    inComposerForm: Boolean(element.closest("form[data-chatgpt-composer]")),
                    focused: element === document.activeElement,
                  }))
                : [],
              selectedConnectorCount: selectedConnectors.length,
              exactSelectedConnectorCount: selectedConnectors.filter(
                element => (element.getAttribute("data-keyword") ?? element.getAttribute("app-mention-display-name")
                  ?? element.getAttribute("plugin-mention-display-name")) === appName,
              ).length,
            },
            focus: {
              tag: document.activeElement?.tagName.toLowerCase() ?? null,
              role: document.activeElement?.getAttribute("role") ?? null,
              documentFocused: document.hasFocus(),
            },
            effortControls: rows(effortControlSelector, 10),
            effortItems: rows(effortItemSelector, 20),
            effortSliders: [...document.querySelectorAll(effortSliderContainerSelector)]
              .filter(rendered).slice(-10)
              .flatMap(container => [...container.querySelectorAll('[role="slider"]')].map(element => ({
                min: integerAttribute(element, "aria-valuemin"),
                max: integerAttribute(element, "aria-valuemax"),
                value: integerAttribute(element, "aria-valuenow"),
                power: container.hasAttribute("data-model-picker-power-slider"),
                enabled: Boolean(container.querySelector('[data-orientation="horizontal"][aria-disabled="false"]')),
                ticks: [...container.querySelectorAll("[data-selected]")].slice(0, 10).map(tick => ({
                  locked: tick.getAttribute("data-locked") === "true" ? true
                    : tick.getAttribute("data-locked") === "false" ? false : null,
                })),
              }))),
            menus: rows('[role="menu"], [role="listbox"], [data-testid="composer-intelligence-picker-content"]', 20),
            connectorRows: exactConnectorRows.slice(-20).map(element => {
              const rect = element.getBoundingClientRect();
              return {
                tag: element.tagName.toLowerCase(),
                role: element.getAttribute("role"),
                dataState: element.getAttribute("data-state"),
                dataHighlighted: element.getAttribute("data-highlighted"),
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                textChars: (element.textContent ?? "").length,
              };
            }),
            overlays: rows('[role="dialog"], [role="alert"], [role="status"]', 30),
            turns: {
              user: document.querySelectorAll(userTurnSelector).length,
              stopButtonCount: [...document.querySelectorAll(stopButtonSelector)].filter(rendered).length,
              assistant: assistantTurns.map(element => ({
                textChars: (element.textContent ?? "").length,
                htmlChars: (element as HTMLElement).innerHTML.length,
                markdownCount: element.querySelectorAll('.markdown, [data-markdown-text-style="assistant-message"]').length,
                streamingStatusCount: element.querySelectorAll("[data-streaming-response-status]").length,
                completionActionCount: element.querySelectorAll(completionActionSelector).length,
                renderedCompletionActionCount: [...element.querySelectorAll(completionActionSelector)]
                  .filter(rendered).length,
              })),
            },
          };
        }, {
          composerSelector: CHATGPT_COMPOSER_SELECTOR,
          effortControlSelector: CHATGPT_EFFORT_CONTROL_SELECTOR,
          effortItemSelector: CHATGPT_EFFORT_ITEM_SELECTOR,
          effortSliderContainerSelector: CHATGPT_EFFORT_SLIDER_CONTAINER_SELECTOR,
          assistantTurnSelector: CHATGPT_ASSISTANT_TURN_SELECTOR,
          userTurnSelector: CHATGPT_USER_TURN_SELECTOR,
          stopButtonSelector: CHATGPT_STOP_BUTTON_SELECTOR,
          sendButtonSelector: CHATGPT_SEND_BUTTON_SELECTOR,
          completionActionSelector: CHATGPT_COMPLETION_ACTION_SELECTOR,
          appName: this.appName,
        })),
      ]);
      const capturedAt = new Date().toISOString();
      const captureErrors = Object.fromEntries([
        ...(screenshotResult.status === "rejected" ? [[
          "screenshot",
          redactChatGptUiDiagnostic(
            screenshotResult.reason instanceof Error ? screenshotResult.reason.message : String(screenshotResult.reason),
          ),
        ]] : []),
        ...(stateResult.status === "rejected" ? [[
          "state",
          redactChatGptUiDiagnostic(
            stateResult.reason instanceof Error ? stateResult.reason.message : String(stateResult.reason),
          ),
        ]] : []),
      ]);
      const artifact = {
        version: 2,
        capturedAt,
        traceId: this.traceId,
        checkpoint,
        ...(error !== undefined ? {
          error: redactChatGptUiDiagnostic(error instanceof Error ? error.message : String(error)),
          code: diagnosticError(error).code,
          causeCode: diagnosticError(error).cause?.code,
        } : {}),
        ...(stateResult.status === "fulfilled"
          ? { state: sanitizeChatGptBrowserDiagnosticState(stateResult.value) }
          : {}),
        ...(Object.keys(captureErrors).length > 0 ? { captureErrors } : {}),
      };
      const serialized = `${JSON.stringify(artifact, null, 2)}\n`;
      const screenshot = screenshotResult.status === "fulfilled" ? screenshotResult.value : undefined;
      withRetentionLock(directoryRoot, () => {
        if (!pruneManagedCaptures(directoryRoot, Buffer.byteLength(serialized), failed)) {
          throw new ChatGptResponseEvidenceStorageError("response_evidence_archive_full");
        }
        atomicWriteFile(join(this.directory, `${stem}.json`), serialized);
        if (screenshot) {
          if (pruneManagedCaptures(directoryRoot, screenshot.byteLength, false)) {
            atomicWriteFile(join(this.directory, `${stem}.png`), screenshot);
          } else {
            diagnosticEvent("warning", "browser.diagnostic_screenshot_omitted", { traceId: this.traceId, reason: "response_evidence_archive_full" });
          }
        }
      });
      if (failed) {
        const modelVerification = chatGptModelFailureEvidence(error);
        const reference = persistChatGptResponseEvidence(this.root,
          { ...artifact, ...(modelVerification ? { modelVerification } : {}) }, "browser-failure.private.json");
        console.info(`[chatgpt-web] browser failure retained trace=${this.traceId} reference=${reference}`);
      }
      if (Object.keys(captureErrors).length > 0) {
        console.warn(
          `[chatgpt-web] browser diagnostic partial capture trace=${this.traceId}`
          + ` checkpoint=${stem} failures=${Object.keys(captureErrors).join(",")}`,
        );
      }
      console.info(`[chatgpt-web] browser diagnostic trace=${this.traceId} checkpoint=${stem} path=${this.directory}`);
    } catch (captureError) {
      if (failed) {
        const reason = captureError instanceof ChatGptResponseEvidenceStorageError ? captureError.code : "response_evidence_write_failed";
        const failure = diagnosticError(error);
        const metadata = { traceId: this.traceId, checkpoint: browserDiagnosticCheckpoint(checkpoint), code: failure.code, causeCode: failure.cause?.code };
        diagnosticEvent("warning", "browser.response_evidence_degraded", minimalMetadata(metadata, reason, "browser-failure.private.json"));
        try { persistMinimalMetadata(managedRoot(this.root), metadata, reason, "browser-failure.private.json"); }
        catch { /* The safe event above remains available even on filesystem failure. */ }
      }
      console.warn(
        `[chatgpt-web] browser diagnostic capture failed trace=${this.traceId}`
        + ` checkpoint=${browserDiagnosticCheckpoint(checkpoint)}:`
        + ` ${captureError instanceof Error ? captureError.message : String(captureError)}`,
      );
    } finally {
      if (started && --this.captures === 0) {
        // Atomic terminal publication is the last write. Until then other helpers see active.
        try { writeState(this.directory, this.failed ? "failed" : "completed"); } catch { /* Still protected. */ }
        pruneBrowserDiagnostics(this.root);
      }
    }
  }
}

export async function describeStalledChatGptTurn(page: Page, responseTurn: Locator): Promise<string> {
  const responseState = await responseTurn.count()
    ? await responseTurn.evaluate(element => {
      const root = element as HTMLElement;
      const descriptors = [...root.querySelectorAll<HTMLElement>("[role], [data-testid], button, [aria-label]")]
        .filter(candidate => {
          const style = getComputedStyle(candidate);
          return style.visibility !== "hidden" && style.display !== "none";
        })
        .slice(-80)
        .map(candidate => ({
          tag: candidate.tagName.toLowerCase(),
          role: candidate.getAttribute("role"),
          testId: candidate.getAttribute("data-testid"),
          ariaLabelChars: candidate.getAttribute("aria-label")?.length ?? 0,
          titleChars: candidate.getAttribute("title")?.length ?? 0,
          textChars: (candidate.innerText ?? candidate.textContent ?? "").trim().length,
        }));
      return {
        textChars: (root.innerText ?? root.textContent ?? "").trim().length,
        htmlChars: root.innerHTML.length,
        descriptors,
      };
    })
    : { text: "", descriptors: [] };
  const overlays = await page.locator('[role="dialog"], [role="alert"], [role="status"]').evaluateAll(elements => (
    elements
      .filter(element => {
        const candidate = element as HTMLElement;
        const style = getComputedStyle(candidate);
        return style.visibility !== "hidden" && style.display !== "none";
      })
      .slice(-30)
      .map(element => {
        const candidate = element as HTMLElement;
        return {
          role: candidate.getAttribute("role"),
          testId: candidate.getAttribute("data-testid"),
          ariaLabelChars: candidate.getAttribute("aria-label")?.length ?? 0,
          textChars: (candidate.innerText ?? candidate.textContent ?? "").trim().length,
        };
      })
  )).catch(() => [] as Array<Record<string, string | null>>);
  return redactChatGptUiDiagnostic(JSON.stringify({ response: responseState, overlays }));
}
