const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { clipboard, WebContentsView, powerMonitor, powerSaveBlocker, shell } = require("electron");
const { writePrivateFileAtomic } = require("../common/atomic-file.cjs");
const { savedChatId, validSavedChatTask } = require("../../shared/saved-chat.cjs");
const { SavedChatHistory } = require("./saved-chat-history.cjs");
const { BrowserInputGuard } = require("./browser-input-guard.cjs");
const { browserInputCopy } = require("./browser-input-copy.cjs");
const { CHATGPT_ASSISTANT_TURN_SELECTOR, CHATGPT_ANSWER_ROOT_SELECTOR, readUnverifiedAnswerText } = require("../../shared/chatgpt-answer-dom.cjs");
const { automaticTabBusy, browserInputPolicy } = require("./browser-input-policy.cjs");
const {
  runBrowserHelperOperation,
  verifyConnectorWithBrowserHelper,
} = require("./browser-helper-verifier.cjs");
const { validateConnectorName } = require("../connector-identity.cjs");
const { browserOperationError, browserFailureKind } = require("../../shared/browser-operation-error.cjs");
const { processRunning } = require("../common/process-tree.cjs");
const { validatePasskeyLoginState } = require("./passkey-login-state.cjs");
const {
  refreshTurnLeasesAfterSuspension,
  shouldBlockSleepForTurns,
  sweepGapIndicatesSuspension,
} = require("../runtime/turn-suspension.cjs");
const {
  browserViewVisible,
  constrainBrowserBounds,
  navigateBrowser,
  readBrowserNavigationState,
  scaleBrowserBounds,
  shellZoomActionForInput,
} = require("./browser-state.cjs");

const TEMPORARY_CHAT_URL = "https://chatgpt.com/?temporary-chat=true";
const CHATGPT_ORIGIN = "https://chatgpt.com";
const IDLE_BROWSER_URL = "data:text/html;charset=utf-8,%3C!doctype%20html%3E%3Chtml%3E%3Chead%3E%3Cmeta%20charset%3D%22utf-8%22%3E%3Ctitle%3ECodex%20Web%20GPT%3C%2Ftitle%3E%3C%2Fhead%3E%3Cbody%3E%3C%2Fbody%3E%3C%2Fhtml%3E#web2harness-browser-host";
const PRIMARY_VIEW_BOOTSTRAP_TIMEOUT_MS = 10_000;
const MAX_BROWSER_VIEW_DIMENSION = 16_384;
const MAX_BROWSER_TABS = 5;
const { DEFAULT_RUNTIME_PARAMETERS } = require("../../shared/runtime-parameters.cjs");
function runtimeParametersFor(host) { return host.getRuntimeParameters?.() ?? DEFAULT_RUNTIME_PARAMETERS; }
// Cached conversations are independent of active Web execution. Waiting parents must not
// consume active slots or be evicted to make room for their children.
const MAX_CONVERSATION_TABS = 32;
const MAX_CANCELLED_TURN_TRACES = 256;
const MANUAL_SUBMIT_TIMEOUT_MS = 60_000;
const MANUAL_COMPACTION_SUBMIT_TIMEOUT_MS = 120_000;
const MAX_MANUAL_TERMINAL_SIGNALS = 256;
const MAX_MANUAL_PROMPT_CHARS = 1_000_000;
const INTERACTION_MODE_CHANGE_OPERATION = "browser interaction mode change";
const HIDDEN_TURN_VIEWPORT = Object.freeze({ width: 800, height: 600 });
// These are lease/initialization guards only. They do not limit a live ChatGPT turn: active turns
// stay alive as long as the helper keeps heartbeating. They only reclaim a blank surface or a turn
// whose helper disappeared without delivering the normal /v1/turn/end event.
const TURN_HEARTBEAT_SWEEP_MS = 5_000;
const TURN_HEARTBEAT_TIMEOUT_MS = 60_000;
const TURN_TAB_BOOTSTRAP_TIMEOUT_MS = 120_000;
const RETAINED_TURN_TAB_TTL_MS = 30 * 60 * 1000;
const FAILED_ANSWER_REVIEW_TTL_MS = 10 * 60 * 1000;
const WAITING_TOOL_TAB_TTL_MS = 24 * 60 * 60 * 1000;
const BROWSER_NAVIGATION_TIMEOUT_MS = 60_000;
const CHATGPT_AUTH_SESSION_TIMEOUT_MS = 5_000;
// The renderer's fetch abort cannot settle executeJavaScript after its document disappears.
const CHATGPT_AUTH_PROBE_TIMEOUT_MS = CHATGPT_AUTH_SESSION_TIMEOUT_MS + 1_000;
const WINDOW_VISIBILITY_EVENTS = ["show", "hide", "minimize", "restore"];
const CHATGPT_BACKEND_REQUEST_FILTER = { urls: [`${CHATGPT_ORIGIN}/backend-api/*`] };
const ZOOM_FACTORS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const SHELL_ZOOM_LEVEL_STEP = 0.5;
const SHELL_ZOOM_LEVEL_LIMIT = 5;
const AUTH_PROVIDER_HOSTS = new Set([
  "auth.openai.com",
  "auth0.openai.com",
  "login.openai.com",
  "accounts.openai.com",
  "accounts.google.com",
  "login.microsoftonline.com",
  "appleid.apple.com",
  "idmsa.apple.com",
]);
const CLOUDFLARE_CHALLENGE_RECOVERY_DELAY_MS = 500;
const CLOUDFLARE_CHALLENGE_RECOVERY_SETTLE_MS = 1_000;
const COMPOSER_SELECTOR = [
  '[data-testid="prompt-textarea"]',
  "#prompt-textarea",
  '[contenteditable="true"][data-lexical-editor="true"]',
  'form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]',
].join(", ");
const CHATGPT_VIEWPORT_CSS = `
  * {
    scrollbar-width: none !important;
    scrollbar-gutter: auto !important;
  }

  *::-webkit-scrollbar {
    display: none !important;
    width: 0 !important;
    height: 0 !important;
  }

  html,
  body {
    width: 100% !important;
    max-width: 100% !important;
    overflow-x: hidden !important;
    overscroll-behavior-x: none !important;
  }

  #__next {
    width: 100% !important;
    max-width: 100% !important;
    min-width: 0 !important;
    overflow-x: hidden !important;
  }
`;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function javaScriptLiteral(value) {
  return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function combinedError(primary, label, secondary) {
  const first = primary instanceof Error ? primary.message : String(primary);
  const second = secondary instanceof Error ? secondary.message : String(secondary);
  return new Error(`${first}; ${label}: ${second}`);
}

function visibleElementScript(selector) {
  return `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return element.isConnected
      && bounds.width > 0
      && bounds.height > 0
      && style.display !== "none"
      && style.visibility !== "hidden"
      && style.opacity !== "0";
  })`;
}

function normalizeBounds(bounds) {
  const read = (value) => Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  return {
    x: Math.min(MAX_BROWSER_VIEW_DIMENSION, read(bounds?.x)),
    y: Math.min(MAX_BROWSER_VIEW_DIMENSION, read(bounds?.y)),
    width: Math.min(MAX_BROWSER_VIEW_DIMENSION, Math.max(1, read(bounds?.width))),
    height: Math.min(MAX_BROWSER_VIEW_DIMENSION, Math.max(1, read(bounds?.height))),
  };
}

function allowedAuthUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.hostname === "chatgpt.com") {
    return parsed.pathname === "/auth"
      || parsed.pathname.startsWith("/auth/")
      || parsed.pathname === "/login";
  }
  return AUTH_PROVIDER_HOSTS.has(parsed.hostname);
}

function navigationOriginForLog(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.origin
      : parsed.protocol;
  } catch {
    return "invalid-url";
  }
}

function navigationErrorForLog(error) {
  if (!error || typeof error !== "object") return { errorType: typeof error };
  const detail = {
    errorType: typeof error.name === "string" && error.name ? error.name : "Error",
  };
  if (typeof error.code === "string" || typeof error.code === "number") {
    detail.errorCode = error.code;
  }
  return detail;
}

function isAbortedNavigationError(error) {
  if (error && typeof error === "object"
    && (error.code === -3 || error.code === "ERR_ABORTED")) {
    return true;
  }
  return error instanceof Error && /\bERR_ABORTED\b/.test(error.message);
}

function isTemporaryChatUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.origin === CHATGPT_ORIGIN
    && parsed.pathname === "/"
    && parsed.searchParams.get("temporary-chat") === "true";
}

function isChatGptBackendUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.origin === CHATGPT_ORIGIN && parsed.pathname.startsWith("/backend-api/");
}

function responseHeaderIncludes(responseHeaders, name, expectedValue) {
  const expected = expectedValue.toLowerCase();
  return Object.entries(responseHeaders || {}).some(([headerName, rawValues]) => {
    if (headerName.toLowerCase() !== name.toLowerCase()) return false;
    const values = Array.isArray(rawValues) ? rawValues : [rawValues];
    return values.some(value => String(value)
      .split(",")
      .some(candidate => candidate.trim().toLowerCase() === expected));
  });
}

function isChatGptCloudflareChallengeResponse(details) {
  return details?.statusCode === 403
    && isChatGptBackendUrl(details.url)
    && responseHeaderIncludes(details.responseHeaders, "cf-mitigated", "challenge");
}

function manualPromptDigest(prompt) {
  return createHash("sha256").update(prompt, "utf8").digest("hex");
}

function browserInteractionModeFor(host) {
  const mode = host.interactionModeOverride ?? host.getBrowserInteractionMode?.() ?? "automatic";
  if (mode !== "automatic" && mode !== "manual") {
    throw new Error("Launcher browser interaction mode is invalid");
  }
  return mode;
}

function requireAutomaticBrowserInspection(host, operation) {
  if (browserInteractionModeFor(host) === "manual") {
    const error = new Error(`${operation} is disabled in Zero Risk mode`);
    error.code = "manual_browser_inspection_disabled";
    throw error;
  }
}

class BrowserTurnCancelledError extends Error {
  constructor(traceId) {
    super(`Browser turn ${traceId} was cancelled by the user`);
    this.name = "BrowserTurnCancelledError";
    this.code = "turn_cancelled";
  }
}

function loadCommittedBrowserSurface(
  contents,
  url,
  timeoutMs = PRIMARY_VIEW_BOOTSTRAP_TIMEOUT_MS,
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Browser idle document timeout must be positive");
  }
  if (!contents || contents.isDestroyed()) {
    return Promise.reject(new Error("Browser closed before idle document bootstrap"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      contents.off("did-stop-loading", onReady);
      contents.off("did-finish-load", onReady);
      contents.off("did-fail-load", onFailed);
      contents.off("render-process-gone", onRendererGone);
      contents.off("destroyed", onDestroyed);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onReady = () => {
      if (contents.isDestroyed()) {
        finish(new Error("Browser closed during idle document bootstrap"));
        return;
      }
      if (contents.getURL() === url) finish();
    };
    const onFailed = (_event, errorCode, errorDescription, failedUrl, mainFrame) => {
      if (!mainFrame) return;
      finish(new Error(
        `Browser idle document failed: ${errorDescription} (${errorCode}) at ${failedUrl}`,
      ));
    };
    const onRendererGone = (_event, details) => {
      finish(new Error(`Browser renderer stopped during idle document bootstrap: ${details.reason}`));
    };
    const onDestroyed = () => finish(new Error("Browser closed during idle document bootstrap"));
    const timeout = setTimeout(() => {
      finish(new Error(`Browser idle document did not commit within ${timeoutMs}ms`));
      if (!contents.isDestroyed()) contents.stop();
    }, timeoutMs);
    timeout.unref?.();
    contents.on("did-stop-loading", onReady);
    contents.on("did-finish-load", onReady);
    contents.on("did-fail-load", onFailed);
    contents.on("render-process-gone", onRendererGone);
    contents.on("destroyed", onDestroyed);
    try {
      Promise.resolve(contents.loadURL(url)).then(onReady, error => {
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

class AuthenticationProbeLifetime {
  constructor(host) {
    this.host = host;
    this.view = host.view;
    this.authView = host.authView;
    this.bindings = new Map();
    this.cancelled = new Promise(resolve => { this.resolveCancellation = resolve; });
    this.watch(this.view?.webContents);
    this.watch(this.authView?.webContents);
  }

  watch(contents) {
    if (!contents) return;
    const onNavigation = (details, url, inPlace, mainFrame) => {
      if (!(details.isMainFrame ?? mainFrame)) return;
      if (this.navigation?.contents === contents
        && this.navigation.url === (details.url ?? url)
        && !(details.isSameDocument ?? inPlace)) {
        this.navigation = null;
        return;
      }
      this.invalidate("ChatGPT authentication probe was interrupted by navigation");
    };
    const onInPage = (_event, _url, mainFrame) => {
      if (mainFrame) this.invalidate("ChatGPT authentication probe was interrupted by navigation");
    };
    const onGone = () => this.invalidate("ChatGPT authentication probe lost its browser renderer");
    const bindings = [["did-start-navigation", onNavigation], ["did-navigate-in-page", onInPage],
      ["render-process-gone", onGone], ["destroyed", onGone]];
    this.bindings.set(contents, bindings);
    for (const [event, listener] of bindings) contents.on?.(event, listener);
  }

  unwatch(contents) {
    for (const [event, listener] of this.bindings.get(contents) || []) contents.off?.(event, listener);
    this.bindings.delete(contents);
  }

  dispose() {
    clearTimeout(this.timer);
    for (const contents of this.bindings.keys()) this.unwatch(contents);
    if (this.host.authenticationProbeLifetime === this) {
      this.host.authenticationProbeLifetime = null;
      this.host.authenticationProbe = null;
    }
  }

  invalidate(message, reportError = false) {
    if (this.error) return;
    this.error = new Error(message);
    if (reportError && this.host.authenticationProbeLifetime === this
      && this.host.view === this.view && this.host.authView === this.authView
      && this.view && !this.view.webContents.isDestroyed()
      && !this.authView?.webContents.isDestroyed()) {
      this.host.setState({ status: "error", message, authenticated: false });
    }
    this.dispose();
    this.resolveCancellation();
  }

  assertCurrent() {
    if (!this.error && (this.host.authenticationProbeLifetime !== this
      || this.host.view !== this.view || this.host.authView !== this.authView
      || !this.view || this.view.webContents.isDestroyed()
      || this.authView?.webContents.isDestroyed())) {
      this.invalidate("ChatGPT authentication probe no longer owns its browser surface");
    }
    if (!this.error && Date.now() >= this.deadline) this.invalidate(this.timeoutMessage, true);
    if (this.error) throw this.error;
  }

  async wait(action, timeoutMs, message) {
    this.assertCurrent();
    this.deadline = Date.now() + timeoutMs;
    this.timeoutMessage = message;
    this.timer = setTimeout(() => this.invalidate(message, true), timeoutMs);
    try {
      // Only the raw renderer/navigation promise may outlive this wait. All host-side
      // continuations must check ownership again before touching the current surface.
      const result = await Promise.race([action(), this.cancelled]);
      this.assertCurrent();
      return result;
    } catch (error) {
      this.assertCurrent();
      throw error;
    } finally {
      clearTimeout(this.timer);
    }
  }

  closeAuthView() {
    this.assertCurrent();
    const authView = this.authView;
    this.unwatch(authView?.webContents);
    this.authView = null;
    this.host.closeAuthView(authView, true, false);
  }

  async navigateHome() {
    this.assertCurrent();
    const contents = this.view.webContents;
    // Consume exactly the navigation initiated here; later navigation invalidates us.
    this.navigation = { contents, url: TEMPORARY_CHAT_URL };
    await this.wait(() => contents.loadURL(TEMPORARY_CHAT_URL), BROWSER_NAVIGATION_TIMEOUT_MS,
      "ChatGPT authentication navigation timed out. Check your connection and retry.");
    this.assertCurrent();
    this.navigation = null;
  }
}

class BrowserHost {
  constructor({
    window,
    descriptorPath,
    cdpPort,
    control,
    cancelTurn,
    getConnectorName,
    helper,
    logger,
    loginWithPasskey,
    partition = "persist:web2harness-chatgpt",
    profile = "production",
    publishState,
    showWindow = () => {},
    clipboardApi = clipboard,
    getBrowserInteractionMode = () => "automatic",
    getLanguage = () => "en",
    getUseSavedChats = () => false,
    getRuntimeParameters = () => DEFAULT_RUNTIME_PARAMETERS,
    getQueueStatus = () => null,
  }) {
    if (typeof getConnectorName !== "function") {
      throw new Error("Browser host connector-name resolver is unavailable");
    }
    if (typeof loginWithPasskey !== "function") {
      throw new Error("Browser host passkey login operation is unavailable");
    }
    this.window = window;
    this.descriptorPath = descriptorPath;
    this.cdpPort = cdpPort;
    this.control = control;
    this.cancelTurn = cancelTurn;
    this.getConnectorName = getConnectorName;
    this.helper = helper;
    this.logger = logger;
    this.loginWithPasskey = loginWithPasskey;
    if (profile !== "production" && profile !== "development") {
      throw new Error("Browser host profile is invalid");
    }
    const expectedPartition = profile === "development"
      ? "persist:web2harness-dev-chatgpt"
      : "persist:web2harness-chatgpt";
    if (partition !== expectedPartition) throw new Error("Browser host partition does not match its profile");
    this.partition = partition;
    this.profile = profile;
    this.publishState = publishState;
    this.showWindow = showWindow;
    this.clipboard = clipboardApi;
    this.getBrowserInteractionMode = getBrowserInteractionMode;
    this.getLanguage = getLanguage;
    this.getUseSavedChats = getUseSavedChats;
    this.getRuntimeParameters = getRuntimeParameters;
    this.getQueueStatus = getQueueStatus;
    this.runBrowserHelperOperation = runBrowserHelperOperation;
    this.verifyConnectorWithBrowserHelper = verifyConnectorWithBrowserHelper;
    this.surfaceId = randomBytes(24).toString("base64url");
    this.visible = false;
    this.surfaceActive = true;
    this.turnTabs = new Map();
    this.closedTurnOwners = new Map();
    this.userCancelledTurnOwners = new Map();
    this.manualTerminalSignals = new Map();
    this.manualCompletionSignals = new Map();
    this.interactionModeOverride = null;
    this.selectedTabId = "home";
    this.manualOperation = null;
    this.loginOperation = null;
    this.sessionRefreshOperation = null;
    this.cloudflareChallengeRecovery = null;
    this.cloudflareChallengeRecoveryArmed = true;
    this.cloudflareChallengeRecoveryDelayMs = CLOUDFLARE_CHALLENGE_RECOVERY_DELAY_MS;
    this.cloudflareChallengeRecoverySettleMs = CLOUDFLARE_CHALLENGE_RECOVERY_SETTLE_MS;
    this.primaryRendererReady = false;
    this.primaryDeviceEmulationViewport = null;
    this.primaryDeviceEmulationDirty = true;
    this.viewportCssKey = null;
    this.shellZoomShortcutBindings = new Map();
    this.authView = null;
    this.authNavigationError = null;
    this.homeNavigationTimeout = null;
    this.lastTurnSweepAt = Date.now();
    this.powerSaveBlockerId = null;
    this.turnLeaseSweep = setInterval(() => { void this.reapExpiredTurnTabs(); }, TURN_HEARTBEAT_SWEEP_MS);
    this.turnLeaseSweep.unref?.();
    this.resumeListener = () => this.refreshTurnLeases("system_resume");
    if (powerMonitor && typeof powerMonitor.on === "function") {
      powerMonitor.on("resume", this.resumeListener);
    } else {
      this.resumeListener = null;
    }
    this.boundsReady = false;
    this.bounds = { x: 0, y: 0, width: 1, height: 1 };
    this.state = {
      status: "idle",
      message: "No active task",
      url: "about:blank",
      title: "ChatGPT",
      authenticated: false,
      sessionEpoch: randomBytes(16).toString("hex"),
      authenticationStatus: "unknown",
      authenticationMessage: "",
      visible: false,
      surfaceActive: true,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
    };
    this.view = new WebContentsView({
      webPreferences: {
        partition: this.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
        backgroundThrottling: true,
      },
    });
    window.contentView.addChildView(this.view);
    this.inputGuard = new BrowserInputGuard(window, { language: getLanguage, logger });
    this.bindWindowVisibility();
    this.view.webContents.setZoomFactor(this.state.zoomFactor);
    this.bindShellZoomShortcuts(this.window.webContents);
    this.bindShellZoomShortcuts(this.view.webContents);
    this.bindChatGptBackendRecovery();
    this.bindWebContents();
    this.initializationReady = this.initializePrimaryView().catch((error) => {
      this.logger.error("browser.initialization_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      this.setState({ status: "error", message: "Embedded browser failed to initialize" });
      throw error;
    });
  }

  async ready() {
    await this.initializationReady;
    await this.inputGuard?.ready;
  }

  bindWindowVisibility() {
    this.windowVisibilityListener = () => this.syncViewVisibility();
    for (const event of WINDOW_VISIBILITY_EVENTS) {
      this.window.on(event, this.windowVisibilityListener);
    }
  }

  async initializePrimaryView() {
    this.view.setBounds(this.hiddenTurnBounds());
    this.view.setVisible(true);
    try {
      await loadCommittedBrowserSurface(this.view.webContents, IDLE_BROWSER_URL);
      if (browserInteractionModeFor(this) === "automatic") await this.markOwnedSurface();
    } finally {
      this.syncViewVisibility();
    }
    this.writeDescriptor();
    this.logger.info("browser.initialized", { url: this.view.webContents.getURL() });
  }

  currentOperation({ includeTasks = true } = {}) {
    return this.manualOperation || (this.loginOperation ? "ChatGPT login"
      : includeTasks && [...this.turnTabs.values()].some(tab => automaticTabBusy(tab) && tab.status !== "running")
        ? "automatic task awaiting completion" : null);
  }

  assertTurnTabsCanResetForInteractionModeChange() {
    if ([...this.turnTabs.values()].some(tab => tab.status === "running" || automaticTabBusy(tab))) {
      throw new Error("Finish or cancel active ChatGPT turns before changing browser interaction mode");
    }
  }

  async withInteractionModeChange(mode, action) {
    if (mode !== "automatic" && mode !== "manual") {
      throw new Error("Browser interaction mode must be automatic or manual");
    }
    if (this.manualOperation) {
      throw new Error(`ChatGPT browser is already busy with ${this.manualOperation}`);
    }
    this.assertTurnTabsCanResetForInteractionModeChange();
    this.cancelAuthenticationCheck();
    this.interactionModeOverride = mode;
    this.manualOperation = INTERACTION_MODE_CHANGE_OPERATION;
    this.syncInputProtection();
    let succeeded = false;
    try {
      // Setup inspects the primary surface before committing runtime changes. Publish
      // its native target in the same mode as that inspection, including Zero Risk's exclusion.
      this.writeDescriptor();
      let browserCommitted = false;
      const commitBrowserChange = async () => {
        if (browserCommitted) throw new Error("Browser interaction mode change was committed more than once");
        // The runtime setup invokes this callback inside its own rollback boundary. Existing tabs
        // are mode-bound and remain valid history, so the browser commit has no irreversible tab
        // mutation that could survive a runtime rollback.
        if (mode === "automatic") await this.markOwnedSurface();
        browserCommitted = true;
      };
      const result = await action(commitBrowserChange);
      if (!browserCommitted) {
        throw new Error("Runtime setup returned before committing the browser interaction mode");
      }
      succeeded = true;
      return result;
    } finally {
      this.manualOperation = null;
      this.interactionModeOverride = null;
      this.syncInputProtection();
      // main persists the target mode after success; a failed setup keeps the old mode.
      if (!succeeded) this.writeDescriptor();
    }
  }

  browserInteractionMode() {
    return browserInteractionModeFor(this);
  }

  requireAutomaticBrowserInspection(operation) {
    requireAutomaticBrowserInspection(this, operation);
  }

  get activeTraceId() {
    return [...this.turnTabs.values()].find((tab) => tab.status === "running")?.traceId || null;
  }

  tabSnapshot(tab) {
    const snapshot = {
      id: tab.id,
      traceId: tab.traceId,
      title: tab.label,
      status: tab.status,
      loading: tab.loading === true,
      active: this.selectedTabId === tab.id,
      closable: !automaticTabBusy(tab),
      inputLocked: browserInputPolicy(this, tab.id).inputLocked,
      awaitingToolResults: tab.awaitingToolResults === true,
      stopping: tab.stopping === true,
      canStop: automaticTabBusy(tab) && !tab.awaitingToolResults && !tab.stopping,
      ...(tab.failureReviewUntil ? { failureReviewUntil: new Date(tab.failureReviewUntil).toISOString() } : {}),
    };
    if (tab.interactionMode === "manual") {
      Object.assign(snapshot, {
        interactionMode: "manual",
        manualState: tab.manualState,
        ...(tab.manualDeadlineAt ? { manualDeadlineAt: new Date(tab.manualDeadlineAt).toISOString() } : {}),
        canCopyPrompt: typeof tab.prompt === "string" && tab.prompt.length > 0,
        canConfirmSent: tab.manualState === "awaiting-user" || tab.manualState === "awaiting-finish",
      });
    }
    return snapshot;
  }

  selectedTurnTab() {
    return this.turnTabs.get(this.selectedTabId) || null;
  }

  async createTurnTab(traceId, helperPid, conversationKey, connectorIdentity, signal) {
    signal?.throwIfAborted();
    const ordinal = BrowserHost.prototype.allocateTurnTabOrdinal.call(this);
    const id = randomBytes(12).toString("base64url");
    const surfaceId = randomBytes(24).toString("base64url");
    const view = new WebContentsView({
      webPreferences: {
        partition: this.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
        backgroundThrottling: false,
      },
    });
    const tab = {
      id,
      surfaceId,
      traceId,
      conversationKey,
      connectorIdentity,
      connectorBound: false,
      helperPid,
      view,
      status: "running",
      ordinal,
      label: `ChatGPT ${ordinal}`,
      pageTitle: "ChatGPT",
      url: IDLE_BROWSER_URL,
      loading: true,
      message: "ChatGPT is working",
      interactionMode: "automatic",
      initializingSurface: true,
      bootstrapReady: false,
      rendererReady: false,
      deviceEmulationViewport: null,
      deviceEmulationDirty: true,
      bootstrapDeadlineAt: Date.now() + TURN_TAB_BOOTSTRAP_TIMEOUT_MS,
      lastHeartbeatAt: Date.now(),
    };
    this.turnTabs.set(id, tab);
    this.syncPowerSaveBlocker();
    this.window.contentView.addChildView(view);
    this.presentTurnView(tab, false);
    view.webContents.setZoomFactor(this.state.zoomFactor);
    this.bindShellZoomShortcuts(view.webContents);
    this.bindTurnContents(tab);
    tab.inputOwnerActive = true;
    this.resetInputOverride(tab);
    this.syncInputProtection();
    await this.initializeTurnTab(tab, signal);
    return tab;
  }

  async initializeTurnTab(tab, signal) {
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      signal?.throwIfAborted();
      await Promise.race([(async () => {
        await loadCommittedBrowserSurface(tab.view.webContents, IDLE_BROWSER_URL);
        signal?.throwIfAborted();
        await this.markTurnTabSurface(tab);
      })(), aborted]);
      signal?.throwIfAborted();
      tab.initializingSurface = false;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error("browser.tab_initialization_failed", {
        tabId: tab.id,
        traceId: tab.traceId,
        message,
      });
      // Destroy the exact pending document too: abandoning its promise alone leaves renderer
      // work running and lets a late ownership mark race a future browser turn.
      if (this.turnTabs.get(tab.id) === tab) this.removeTurnTab(tab, true);
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  createManualTurnTab(traceId, helperPid, conversationKey, prompt, manualSubmitTimeoutMs) {
    const ordinal = BrowserHost.prototype.allocateTurnTabOrdinal.call(this);
    const id = randomBytes(12).toString("base64url");
    const view = new WebContentsView({
      webPreferences: {
        partition: this.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
        backgroundThrottling: false,
      },
    });
    const tab = {
      id,
      surfaceId: null,
      traceId,
      conversationKey,
      connectorIdentity: null,
      connectorBound: false,
      helperPid,
      view,
      status: "running",
      ordinal,
      label: `ChatGPT ${ordinal}`,
      pageTitle: "ChatGPT",
      url: this.getUseSavedChats() ? "https://chatgpt.com/" : TEMPORARY_CHAT_URL,
      loading: true,
      message: "Paste the copied prompt, add any images yourself because Zero Risk cannot transfer them, choose a model and effort, then press Sent",
      interactionMode: "manual",
      manualState: "awaiting-user",
      manualSubmitTimeoutMs,
      manualDeadlineAt: Date.now() + manualSubmitTimeoutMs,
      manualDeadlineTimer: null,
      manualWaiters: new Set(),
      manualTerminalWaiters: new Set(),
      manualTerminalResolutionSuppressed: false,
      prompt,
      promptDigest: manualPromptDigest(prompt),
      manualConversationReused: false,
      sentAt: null,
      bootstrapReady: false,
      rendererReady: false,
      lastHeartbeatAt: Date.now(),
    };
    this.turnTabs.set(id, tab);
    this.window.contentView.addChildView(view);
    this.presentTurnView(tab, true);
    view.webContents.setZoomFactor(this.state.zoomFactor);
    this.bindShellZoomShortcuts(view.webContents);
    this.bindManualTurnContents(tab);
    void this.initializeManualTurnTab(tab);
    return tab;
  }

  async initializeManualTurnTab(tab) {
    const contents = tab.view.webContents;
    const chatUrl = tab.url;
    try {
      await loadCommittedBrowserSurface(contents, IDLE_BROWSER_URL);
    } catch (error) {
      if (this.turnTabs.get(tab.id) !== tab || contents.isDestroyed()) return;
      this.logger.error("browser.manual_tab_initialization_failed", {
        tabId: tab.id,
        traceId: tab.traceId,
        ...navigationErrorForLog(error),
      });
      this.signalManualTerminal(tab, "failed");
      this.removeTurnTab(tab, true);
      return;
    }
    if (this.turnTabs.get(tab.id) !== tab || contents.isDestroyed()) return;
    try {
      await contents.loadURL(chatUrl);
    } catch (error) {
      if (this.turnTabs.get(tab.id) !== tab || contents.isDestroyed()) return;
      if (isAbortedNavigationError(error)) {
        this.logger.info("browser.manual_tab_navigation_superseded", {
          tabId: tab.id,
          traceId: tab.traceId,
          ...navigationErrorForLog(error),
        });
        return;
      }
      this.logger.error("browser.manual_tab_navigation_failed", {
        tabId: tab.id,
        traceId: tab.traceId,
        ...navigationErrorForLog(error),
      });
      this.signalManualTerminal(tab, "failed");
      this.removeTurnTab(tab, true);
    }
  }

  allocateTurnTabOrdinal() {
    const active = [...this.turnTabs.values()].filter(tab => tab.status !== "ready" && !["aborted", "error"].includes(tab.status));
    if (active.length >= MAX_BROWSER_TABS) {
      throw new Error(`ChatGPT Web already has ${MAX_BROWSER_TABS} browser tabs executing; close one before starting another turn to avoid excessive parallel traffic on the ChatGPT account`);
    }
    if (this.turnTabs.size >= runtimeParametersFor(this).retainedTabTarget) BrowserHost.prototype.evictOldestReclaimableTurnTab.call(this);
    if (this.turnTabs.size >= MAX_CONVERSATION_TABS) throw new Error("ChatGPT conversation cache is full; finish or close a retained task before starting another");
    const ordinal = Array.from({ length: MAX_CONVERSATION_TABS }, (_unused, index) => index + 1)
      .find(candidate => ![...this.turnTabs.values()].some(tab => tab.ordinal === candidate));
    if (!ordinal) throw new Error("ChatGPT Web browser tab allocation is inconsistent");
    return ordinal;
  }

  evictOldestRetainedTurnTab() {
    const retained = [...this.turnTabs.values()]
      .filter(tab => tab.status === "ready" && !tab.awaitingToolResults)
      .sort((left, right) => (left.lastHeartbeatAt ?? 0) - (right.lastHeartbeatAt ?? 0))[0];
    if (!retained) return false;
    this.removeTurnTab(retained, false);
    return true;
  }

  evictOldestReclaimableTurnTab() {
    const failedAnswer = [...this.turnTabs.values()].filter(tab => tab.failureReviewUntil)
      .sort((a, b) => a.failureReviewUntil - b.failureReviewUntil)[0];
    if (failedAnswer) {
      this.removeTurnTab(failedAnswer, false);
      return true;
    }
    const terminalManual = [...this.turnTabs.values()]
      .filter(tab => tab.interactionMode === "manual"
        && tab.status === "error"
        && ["timed-out", "failed", "cancelled"].includes(tab.manualState))
      .sort((left, right) => (left.lastHeartbeatAt ?? 0) - (right.lastHeartbeatAt ?? 0))[0];
    if (terminalManual) {
      this.removeTurnTab(terminalManual, false);
      return true;
    }
    return BrowserHost.prototype.evictOldestRetainedTurnTab.call(this);
  }

  zoomShell(action) {
    if (action === "reset" && this.window.fitContentLayout) return this.window.fitContentLayout();
    const contents = this.window.webContents;
    if (!contents || contents.isDestroyed()) throw new Error("Launcher shell is unavailable for zoom");
    const current = contents.getZoomLevel();
    if (!Number.isFinite(current)) throw new Error("Launcher shell zoom state is invalid");
    const next = action === "reset"
      ? 0
      : action === "in"
        ? Math.min(SHELL_ZOOM_LEVEL_LIMIT, current + SHELL_ZOOM_LEVEL_STEP)
        : Math.max(-SHELL_ZOOM_LEVEL_LIMIT, current - SHELL_ZOOM_LEVEL_STEP);
    contents.setZoomLevel(next);
  }

  bindShellZoomShortcuts(contents) {
    if (!contents || contents.isDestroyed() || this.shellZoomShortcutBindings.has(contents)) return;
    const policyFor = () => {
      if (contents === this.authView?.webContents) return browserInputPolicy(this);
      const tab = [...this.turnTabs.values()].find(candidate => candidate.view?.webContents === contents);
      return browserInputPolicy(this, tab?.id || "home");
    };
    if (contents !== this.window.webContents) this.inputGuard?.bind(contents, policyFor);
    const handler = (event, input) => {
      const action = shellZoomActionForInput(input);
      if (!action) return;
      event.preventDefault();
      if (browserInputPolicy(this).zoomLocked) {
        this.inputGuard?.notify();
        return;
      }
      try {
        this.zoomShell(action);
      } catch (error) {
        this.logger.error("launcher.shell_zoom_shortcut_failed", {
          action,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };
    this.shellZoomShortcutBindings.set(contents, handler);
    contents.on("before-input-event", handler);
    contents.once("destroyed", () => this.shellZoomShortcutBindings.delete(contents));
  }

  bindTurnContents(tab) {
    const contents = tab.view.webContents;
    contents.setWindowOpenHandler(({ url }) => {
      if (allowedAuthUrl(url)) {
        this.logger.warn("browser.turn_authentication_blocked", { tabId: tab.id, traceId: tab.traceId });
        return { action: "deny" };
      }
      let parsed;
      try { parsed = new URL(url); } catch { return { action: "deny" }; }
      if (parsed.protocol === "https:" || parsed.protocol === "http:") void shell.openExternal(parsed.toString());
      return { action: "deny" };
    });
    const blockAuthenticationNavigation = (event, url) => {
      if (!allowedAuthUrl(url)) return;
      event.preventDefault();
      tab.message = "ChatGPT requires a fresh sign-in; finish this turn, then sign in from Setup";
      this.logger.warn("browser.turn_authentication_blocked", { tabId: tab.id, traceId: tab.traceId });
      this.publishState?.(this.snapshot());
    };
    contents.on("will-navigate", blockAuthenticationNavigation);
    contents.on("will-redirect", blockAuthenticationNavigation);
    contents.on("did-start-navigation", (_event, url, inPlace, mainFrame) => {
      if (!mainFrame) return;
      tab.url = url;
      tab.loading = true;
      if (!inPlace) {
        tab.rendererReady = false;
        tab.deviceEmulationDirty = true;
      }
      this.publishState?.(this.snapshot());
    });
    contents.on("did-start-loading", () => {
      tab.loading = true;
      this.publishState?.(this.snapshot());
    });
    contents.on("did-stop-loading", () => {
      tab.loading = false;
      tab.url = contents.getURL();
      this.publishState?.(this.snapshot());
    });
    contents.on("did-finish-load", () => {
      tab.url = contents.getURL();
      tab.loading = false;
      tab.rendererReady = true;
      if (tab.url.startsWith(CHATGPT_ORIGIN)) tab.bootstrapReady = true;
      this.syncViewVisibility();
      if (browserInteractionModeFor(this) !== "automatic") {
        this.publishState?.(this.snapshot());
        return;
      }
      if (tab.initializingSurface) {
        this.publishState?.(this.snapshot());
        return;
      }
      void this.markTurnTabSurface(tab).then(
        () => this.publishState?.(this.snapshot()),
        (error) => {
          tab.status = "error";
          tab.message = `Browser ownership failed: ${error instanceof Error ? error.message : String(error)}`;
          this.syncPowerSaveBlocker();
          this.publishState?.(this.snapshot());
        },
      );
    });
    contents.on("page-title-updated", (_event, title) => {
      if (browserInteractionModeFor(this) !== "automatic") return;
      if (typeof title === "string" && title.trim()) tab.pageTitle = title.trim();
      this.publishState?.(this.snapshot());
    });
    contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
      if (mainFrame) tab.url = url;
      this.publishState?.(this.snapshot());
    });
    contents.on("did-fail-load", (_event, errorCode, errorDescription, url, mainFrame) => {
      if (!mainFrame || errorCode === -3) return;
      tab.url = url;
      tab.message = errorDescription;
      this.logger.error("browser.tab_navigation_failed", {
        tabId: tab.id,
        traceId: tab.traceId,
        errorCode,
        errorDescription,
        url,
      });
      this.removeTurnTab(tab, true);
    });
    contents.on("render-process-gone", (_event, details) => {
      tab.message = `Browser renderer stopped: ${details.reason}`;
      this.logger.error("browser.tab_renderer_gone", {
        tabId: tab.id,
        traceId: tab.traceId,
        reason: details.reason,
        exitCode: details.exitCode,
      });
      this.removeTurnTab(tab, true);
    });
    contents.on("unresponsive", () => {
      this.logger.warn("browser.tab_unresponsive", { tabId: tab.id, traceId: tab.traceId });
    });
    contents.on("responsive", () => {
      this.logger.info("browser.tab_responsive", { tabId: tab.id, traceId: tab.traceId });
    });
  }

  async markTurnTabSurface(tab) {
    requireAutomaticBrowserInspection(this, "ChatGPT turn surface ownership marking");
    const contents = tab?.view?.webContents;
    if (!contents || contents.isDestroyed()) {
      throw new Error("ChatGPT turn browser closed before ownership was established");
    }
    void contents.insertCSS(CHATGPT_VIEWPORT_CSS).catch(() => {});
    const encoded = JSON.stringify(tab.surfaceId);
    await contents.executeJavaScript(`(() => {
      Object.defineProperty(globalThis, "__WEB2HARNESS_SURFACE_ID__", {
        value: ${encoded}, configurable: true, enumerable: false, writable: false,
      });
      document.documentElement.dataset.web2harnessSurface = ${encoded};
    })()`, true);
  }

  bindManualTurnContents(tab) {
    const contents = tab.view.webContents;
    const invalidateConversation = (url, inPlace) => {
      // History state updates and anchor scrolling keep the same document/context.
      if (inPlace && url.split("#", 1)[0] === tab.url?.split("#", 1)[0]) return;
      // A first send promotes ChatGPT's local draft URL to its server conversation ID.
      // This is still the initial full-context document, even if Sent was already confirmed.
      // Only accept the observed root -> local UUID -> server UUID route sequence;
      // reloads, other chats, origins, queries and resumed turns remain invalidating.
      if (inPlace && !tab.manualConversationReused && tab.status === "running"
        && ["awaiting-user", "sent", "running", "awaiting-finish"].includes(tab.manualState)) {
        try {
          const previous = new URL(tab.url);
          const next = new URL(url);
          const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
          const local = new RegExp(`^/c/local-chatgpt:${uuid}$`, "i");
          const saved = new RegExp(`^/c/${uuid}$`, "i");
          const from = decodeURIComponent(previous.pathname);
          const to = decodeURIComponent(next.pathname);
          if (previous.origin === CHATGPT_ORIGIN && next.origin === CHATGPT_ORIGIN
            && previous.search === next.search
            && ((from === "/" && local.test(to))
              || (local.test(from) && saved.test(to)))) return;
        } catch { /* An unrecognized URL cannot establish continuity. */ }
      }
      // Initial login/navigation still carries full context. A later document change
      // cannot prove that an incremental continuation belongs to the same conversation.
      if (!tab.conversationKey
        || (!tab.manualConversationReused && tab.manualState === "awaiting-user")) return;
      tab.conversationKey = undefined;
      if (tab.manualConversationReused && tab.status === "running") {
        tab.status = "error";
        tab.message = "ChatGPT page changed during a resumed Zero Risk turn. Start a new Codex turn to resend the full context.";
        this.signalManualTerminal(tab, "failed");
      }
      this.logger.info("browser.manual_conversation_invalidated", {
        tabId: tab.id,
        traceId: tab.traceId,
      });
    };
    contents.setWindowOpenHandler(({ url }) => {
      let parsed;
      try { parsed = new URL(url); } catch { return { action: "deny" }; }
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        void shell.openExternal(parsed.toString()).catch((error) => {
          this.logger.warn("browser.manual_external_url_failed", {
            origin: parsed.origin,
            errorType: error?.name || "Error",
          });
        });
      }
      return { action: "deny" };
    });
    contents.on("did-start-navigation", (_event, url, inPlace, mainFrame) => {
      if (!mainFrame) return;
      invalidateConversation(url, inPlace);
      tab.url = url;
      tab.loading = true;
      this.publishState?.(this.snapshot());
    });
    contents.on("did-start-loading", () => {
      tab.loading = true;
      this.publishState?.(this.snapshot());
    });
    contents.on("did-stop-loading", () => {
      tab.loading = false;
      tab.url = contents.getURL();
      this.publishState?.(this.snapshot());
    });
    contents.on("did-finish-load", () => {
      tab.url = contents.getURL();
      tab.loading = false;
      tab.rendererReady = true;
      tab.bootstrapReady = tab.url.startsWith(CHATGPT_ORIGIN);
      this.syncViewVisibility();
      this.publishState?.(this.snapshot());
    });
    contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
      if (mainFrame) {
        invalidateConversation(url, true);
        tab.url = url;
      }
      this.publishState?.(this.snapshot());
    });
    contents.on("did-fail-load", (_event, errorCode, errorDescription, url, mainFrame) => {
      if (!mainFrame || errorCode === -3) return;
      tab.url = url;
      tab.message = errorDescription;
      this.logger.error("browser.manual_tab_navigation_failed", {
        tabId: tab.id,
        traceId: tab.traceId,
        errorCode,
        origin: navigationOriginForLog(url),
      });
      this.signalManualTerminal(tab, "failed");
      this.removeTurnTab(tab, true);
    });
    contents.on("render-process-gone", (_event, details) => {
      tab.message = `Browser renderer stopped: ${details.reason}`;
      this.logger.error("browser.manual_tab_renderer_gone", {
        tabId: tab.id,
        traceId: tab.traceId,
        reason: details.reason,
        exitCode: details.exitCode,
      });
      this.signalManualTerminal(tab, "failed");
      this.removeTurnTab(tab, true);
    });
  }

  bindWebContents() {
    const contents = this.view.webContents;
    contents.setWindowOpenHandler(({ url }) => {
      if (allowedAuthUrl(url)) {
        return {
          action: "allow",
          createWindow: (options) => this.createAuthView(options, url),
        };
      }
      let parsed;
      try { parsed = new URL(url); } catch { return { action: "deny" }; }
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        void shell.openExternal(parsed.toString()).catch((error) => {
          const message = `Could not open the external link: ${error instanceof Error ? error.message : String(error)}`;
          this.logger.error("browser.external_url_open_failed", { url: parsed.toString(), message });
          this.setState({ status: "error", message, loading: false });
        });
      } else {
        this.logger.warn("browser.external_url_rejected", { protocol: parsed.protocol });
      }
      return { action: "deny" };
    });
    contents.on("did-start-navigation", (_event, url, inPlace, mainFrame) => {
      if (!mainFrame) return;
      if (inPlace) {
        this.setState({ url });
        return;
      }
      this.primaryRendererReady = false;
      this.primaryDeviceEmulationDirty = true;
      this.armHomeNavigationTimeout(contents, url);
      if (this.manualOperation === "ChatGPT login") {
        this.logger.info("browser.auth_navigation_started", {
          surface: "primary",
          origin: navigationOriginForLog(url),
        });
      }
      this.setState(this.activeTraceId || this.manualOperation
        ? { url, loading: true }
        : { status: "loading", message: "Opening ChatGPT", url, loading: true });
    });
    contents.on("did-finish-load", () => {
      this.clearHomeNavigationTimeout();
      this.primaryRendererReady = true;
      this.syncViewVisibility();
      if (this.manualOperation === "ChatGPT login") {
        this.logger.info("browser.auth_navigation_completed", {
          surface: "primary",
          origin: navigationOriginForLog(contents.getURL()),
        });
      }
      const url = contents.getURL();
      if (browserInteractionModeFor(this) === "manual") {
        this.setState({ status: "idle", message: "No active task", url, loading: false });
        return;
      }
      this.setState({ url, loading: false });
      void this.applyViewportCss();
      void this.markOwnedSurface()
        .then(() => this.checkAuthentication())
        .catch((error) => {
          this.logger.error("browser.surface_mark_failed", {
            message: error instanceof Error ? error.message : String(error),
          });
          this.setState({ status: "error", message: "Embedded browser ownership could not be established" });
        });
    });
    contents.on("did-start-loading", () => this.setState({ loading: true }));
    contents.on("did-stop-loading", () => {
      this.clearHomeNavigationTimeout();
      if (browserInteractionModeFor(this) === "manual"
        && this.state.status === "loading"
        && !this.activeTraceId
        && !this.manualOperation) {
        this.setState({
          status: "idle",
          message: "No active task",
          url: contents.getURL(),
          loading: false,
        });
        return;
      }
      this.setState({ loading: false });
    });
    contents.on("page-title-updated", (_event, title) => {
      if (browserInteractionModeFor(this) === "manual") return;
      this.setState({ title: typeof title === "string" && title.trim() ? title.trim() : "ChatGPT" });
    });
    contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
      if (mainFrame) {
        this.setState({ url });
        this.queueAuthenticationCheck();
      }
    });
    contents.on("did-fail-load", (_event, errorCode, errorDescription, url, mainFrame) => {
      if (!mainFrame || errorCode === -3) return;
      this.primaryRendererReady = false;
      this.clearHomeNavigationTimeout();
      this.logger.error(
        this.manualOperation === "ChatGPT login"
          ? "browser.auth_navigation_failed"
          : "browser.navigation_failed",
        {
          ...(this.manualOperation === "ChatGPT login" ? { surface: "primary" } : {}),
          errorCode,
          errorDescription,
          origin: navigationOriginForLog(url),
        },
      );
      this.setState({ status: "error", message: errorDescription, url, loading: false });
    });
    contents.on("render-process-gone", (_event, details) => {
      this.primaryRendererReady = false;
      this.clearHomeNavigationTimeout();
      this.logger.error("browser.renderer_gone", { reason: details.reason, exitCode: details.exitCode });
      this.setState({ status: "error", message: `Browser renderer stopped: ${details.reason}`, loading: false });
    });
  }

  armHomeNavigationTimeout(contents, url) {
    this.clearHomeNavigationTimeout();
    this.homeNavigationTimeout = setTimeout(() => {
      this.homeNavigationTimeout = null;
      if (contents.isDestroyed() || !contents.isLoadingMainFrame()) return;
      this.primaryRendererReady = false;
      contents.stop();
      const message = "ChatGPT did not finish loading within 60 seconds. Check your connection and retry.";
      this.logger.error("browser.navigation_timeout", { origin: navigationOriginForLog(url) });
      this.setState({ status: "error", message, url, loading: false });
    }, BROWSER_NAVIGATION_TIMEOUT_MS);
    this.homeNavigationTimeout.unref?.();
  }

  clearHomeNavigationTimeout() {
    if (!this.homeNavigationTimeout) return;
    clearTimeout(this.homeNavigationTimeout);
    this.homeNavigationTimeout = null;
  }

  async hardRefreshHome(timeoutMs = BROWSER_NAVIGATION_TIMEOUT_MS, loadUrl = null) {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) {
      throw new Error("The managed ChatGPT page is not available for connector verification");
    }
    this.setState({
      status: "loading",
      message: "Refreshing the ChatGPT connector catalog",
      loading: true,
    });
    await new Promise((resolve, reject) => {
      let settled = false;
      let mainNavigationStarted = false;
      const cleanup = () => {
        clearTimeout(timeout);
        contents.off("did-start-navigation", onStarted);
        contents.off("did-stop-loading", onStopped);
        contents.off("did-finish-load", onFinished);
        contents.off("did-fail-load", onFailed);
        contents.off("render-process-gone", onRendererGone);
        contents.off("destroyed", onDestroyed);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const onStarted = (details, _url, inPlace, mainFrame) => {
        if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? inPlace)) mainNavigationStarted = true;
      };
      const onStopped = () => { if (mainNavigationStarted) finish(); };
      const onFinished = () => { if (mainNavigationStarted) finish(); };
      const onFailed = (_event, errorCode, errorDescription, url, mainFrame) => {
        if (!mainFrame || errorCode === -3) return;
        finish(new Error(`ChatGPT hard refresh failed: ${errorDescription} (${url})`));
      };
      const onRendererGone = (_event, details) => {
        finish(new Error(`ChatGPT renderer stopped during hard refresh: ${details.reason}`));
      };
      const onDestroyed = () => finish(new Error("ChatGPT closed during hard refresh"));
      const timeout = setTimeout(() => {
        finish(new Error(`ChatGPT hard refresh did not finish within ${timeoutMs / 1_000} seconds`));
        if (!contents.isDestroyed()) contents.stop();
      }, timeoutMs);
      timeout.unref?.();
      contents.on("did-start-navigation", onStarted);
      contents.on("did-stop-loading", onStopped);
      contents.on("did-finish-load", onFinished);
      contents.on("did-fail-load", onFailed);
      contents.on("render-process-gone", onRendererGone);
      contents.on("destroyed", onDestroyed);
      try {
        if (loadUrl) {
          Promise.resolve(contents.loadURL(loadUrl)).then(() => finish(), error => finish(error));
        } else {
          contents.reloadIgnoringCache();
        }
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async refreshChatGptHomeDocument(options = {}) {
    // A navigation from the idle host already creates a fresh ChatGPT document. Reload only an
    // existing document of the selected chat type so the helper observes one SPA bootstrap.
    options.onStage?.("page-load");
    try {
      const useSavedChats = options.useSavedChats === true;
      const currentUrl = this.view.webContents.getURL();
      const alreadyHome = useSavedChats ? currentUrl === "https://chatgpt.com/" : isTemporaryChatUrl(currentUrl);
      await this.hardRefreshHome(120_000, alreadyHome ? undefined : useSavedChats ? "https://chatgpt.com/" : TEMPORARY_CHAT_URL);
    } catch (error) {
      // A failed navigation is connection evidence, unlike a later connector/plan failure.
      if (browserFailureKind(error) === "failed") this.setState({ status: "error", loading: false, message: error.message });
      throw error;
    }
    if (options.abortSignal?.aborted) throw new DOMException("Session inspection aborted", "AbortError");
    options.onStage?.("controls");
    await this.waitForAuthenticated(120_000);
  }

  bindChatGptBackendRecovery() {
    this.view.webContents.session.webRequest.onCompleted(
      CHATGPT_BACKEND_REQUEST_FILTER,
      details => browserInteractionModeFor(this) === "automatic"
        ? this.handleChatGptBackendResponse(details)
        : undefined,
    );
  }

  handleChatGptBackendResponse(details) {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed() || details?.webContentsId !== contents.id) return false;
    if (!isChatGptBackendUrl(details.url)) return false;

    if (details.statusCode >= 200 && details.statusCode < 400) {
      this.cloudflareChallengeRecoveryArmed = true;
      return false;
    }
    if (!isChatGptCloudflareChallengeResponse(details)) return false;
    if (this.cloudflareChallengeRecovery) {
      this.cloudflareChallengeRecoveryArmed = false;
      return true;
    }
    if (this.activeTraceId || this.manualOperation) {
      this.logger.warn("browser.cloudflare_challenge_not_reloaded", {
        reason: this.activeTraceId ? "turn-active" : "manual-operation-active",
        url: details.url,
      });
      return true;
    }
    if (!this.cloudflareChallengeRecoveryArmed) {
      this.logger.warn("browser.cloudflare_challenge_persisted", { url: details.url });
      return true;
    }
    this.cloudflareChallengeRecoveryArmed = false;
    this.logger.warn("browser.cloudflare_challenge_detected", { url: details.url });
    const recovery = this.reloadHomeAfterCloudflareChallenge();
    const tracked = recovery
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error("browser.cloudflare_challenge_recovery_failed", { message });
        this.setState({ status: "error", message, loading: false });
      })
      .finally(() => {
        if (this.cloudflareChallengeRecovery === tracked) this.cloudflareChallengeRecovery = null;
      });
    this.cloudflareChallengeRecovery = tracked;
    return true;
  }

  async reloadHomeAfterCloudflareChallenge() {
    const contents = this.view.webContents;
    this.setState({
      status: "loading",
      message: "Refreshing ChatGPT security check",
      loading: true,
    });
    await sleep(this.cloudflareChallengeRecoveryDelayMs);
    if (contents.isDestroyed()) throw new Error("ChatGPT browser closed during security-check recovery");
    const url = contents.getURL();
    if (!url.startsWith(CHATGPT_ORIGIN)) {
      throw new Error("ChatGPT security-check recovery lost its owned browser page");
    }

    // Only responses from this new document may prove that the challenge cleared.
    this.cloudflareChallengeRecoveryArmed = false;
    await contents.loadURL(url);
    await sleep(this.cloudflareChallengeRecoverySettleMs);
    if (!this.cloudflareChallengeRecoveryArmed) {
      throw new Error("ChatGPT security check is still blocking backend requests. Reload ChatGPT and retry.");
    }
    await this.probeAuthentication();
    this.logger.info("browser.cloudflare_challenge_recovered", { url });
  }

  snapshot() {
    this.syncInputProtection?.();
    const contents = this.activeView()?.webContents;
    const selected = this.selectedTurnTab();
    const manualInteraction = browserInteractionModeFor(this) === "manual";
    const homeTab = {
      id: "home",
      traceId: null,
      title: manualInteraction ? "ChatGPT" : this.state.title || "ChatGPT",
      status: this.state.status,
      loading: this.state.loading === true,
      active: this.selectedTabId === "home",
      closable: false,
    };
    const state = selected
      ? {
          ...this.state,
          status: selected.status,
          message: selected.message,
          url: selected.url,
          title: selected.interactionMode === "manual" ? selected.label : selected.pageTitle,
          loading: selected.loading,
        }
      : manualInteraction
        ? { ...this.state, title: "ChatGPT" }
        : this.state;
    return {
      ...readBrowserNavigationState(contents, {
        ...state,
        visible: this.visible,
        surfaceActive: this.surfaceActive,
      }, {
        readPageTitle: !manualInteraction,
      }),
      activeTabId: this.selectedTabId,
      ...browserInputPolicy(this),
      tabs: this.turnTabs.size > 0
        ? [
            homeTab,
            ...[...this.turnTabs.values()].map((tab) => this.tabSnapshot(tab)),
          ]
        : [homeTab],
      maxTabs: MAX_CONVERSATION_TABS,
    };
  }

  setState(patch) {
    if (patch.authenticated !== undefined && patch.authenticationStatus === undefined) {
      patch = { ...patch, authenticationStatus: patch.authenticated ? "authenticated" : patch.status === "error" ? "error" : "signed-out",
        authenticationMessage: !patch.authenticated && patch.status === "error" ? patch.message ?? "" : "" };
    }
    this.state = {
      ...this.state,
      ...patch,
      visible: this.visible,
      surfaceActive: this.surfaceActive,
    };
    this.publishState?.(this.snapshot());
  }

  heartbeatTurn(traceId, helperPid, refreshViewport = false) {
    if (typeof refreshViewport !== "boolean") throw new Error("refreshViewport is invalid");
    const tab = [...this.turnTabs.values()].find(candidate => candidate.traceId === traceId);
    if (!tab) {
      const closedOwner = this.closedTurnOwners.get(traceId);
      if (closedOwner === helperPid) throw new Error(`Browser turn ${traceId} was already released`);
      throw new Error(`Browser turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    if (tab.helperPid !== helperPid) {
      throw new Error(`Browser helper ownership mismatch: expected ${tab.helperPid}, received ${helperPid}`);
    }
    if (tab.status !== "running") throw new Error(`Browser turn ${traceId} is no longer running`);
    tab.lastHeartbeatAt = Date.now();
    if (refreshViewport) {
      // Closing an external Playwright CDP session can clear Chromium's effective emulation while
      // Electron still remembers the old dimensions. Mark the exact owned tab dirty and reapply
      // the existing hidden-surface contract before a replacement CDP session is allowed to open.
      tab.deviceEmulationDirty = true;
      this.syncViewVisibility();
    }
    return this.snapshot();
  }

  refreshTurnLeases(reason, now = Date.now()) {
    const refreshed = refreshTurnLeasesAfterSuspension(
      [...this.turnTabs.values()],
      now,
      TURN_TAB_BOOTSTRAP_TIMEOUT_MS,
    );
    if (refreshed.length > 0) {
      this.logger.warn("browser.turn_leases_refreshed_after_suspension", { reason, traceIds: refreshed });
    }
  }

  syncPowerSaveBlocker() {
    // Under plain Node (the launcher test harness) require("electron") exposes no APIs; the
    // blocker is an Electron-only concern and its absence must not break lease bookkeeping.
    if (!powerSaveBlocker || typeof powerSaveBlocker.start !== "function") return;
    const wanted = shouldBlockSleepForTurns([...this.turnTabs.values()]);
    const active = this.powerSaveBlockerId !== null && powerSaveBlocker.isStarted(this.powerSaveBlockerId);
    if (wanted && !active) {
      this.powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
      this.logger.info("browser.sleep_blocked_for_turns", { blockerId: this.powerSaveBlockerId });
    } else if (!wanted && active) {
      powerSaveBlocker.stop(this.powerSaveBlockerId);
      this.logger.info("browser.sleep_block_released", { blockerId: this.powerSaveBlockerId });
      this.powerSaveBlockerId = null;
    }
  }

  reapExpiredTurnTabs(now = Date.now()) {
    const cancellations = [];
    const lastSweepAt = this.lastTurnSweepAt;
    this.lastTurnSweepAt = now;
    if (sweepGapIndicatesSuspension(lastSweepAt, now, TURN_HEARTBEAT_SWEEP_MS)) {
      // The launcher itself was frozen, so missing heartbeats prove suspension rather than a dead
      // helper. Re-baseline every active lease before ordinary reaping resumes.
      this.refreshTurnLeases("sweep_gap", now);
      return;
    }
    for (const tab of [...this.turnTabs.values()]) {
      if (tab.failureReviewUntil) {
        if (now >= tab.failureReviewUntil) {
          this.logger.info("browser.failed_answer_expired", { tabId: tab.id, traceId: tab.traceId });
          this.removeTurnTab(tab, false);
        }
        continue;
      }
      if (tab.interactionMode === "manual") {
        if (tab.status === "ready") {
          if (now - (tab.lastHeartbeatAt ?? 0) < (tab.awaitingToolResults ? WAITING_TOOL_TAB_TTL_MS : tab.retainedTtlMs ?? RETAINED_TURN_TAB_TTL_MS)) continue;
          this.logger.info("browser.retained_tab_expired", { tabId: tab.id, traceId: tab.traceId });
          this.removeTurnTab(tab, false);
          continue;
        }
        if (tab.status === "running" && !processRunning(tab.helperPid)) {
          this.logger.warn("browser.manual_orphan_turn_reaped", {
            tabId: tab.id,
            traceId: tab.traceId,
            helperPid: tab.helperPid,
            evidence: "owner_process_exited",
          });
          this.signalManualTerminal(tab, "failed");
          this.removeTurnTab(tab, true);
        }
        continue;
      }
      if (tab.status === "ready") {
        if (now - (tab.lastHeartbeatAt ?? 0) < (tab.awaitingToolResults ? WAITING_TOOL_TAB_TTL_MS : tab.retainedTtlMs ?? RETAINED_TURN_TAB_TTL_MS)) continue;
        this.logger.info("browser.retained_tab_expired", { tabId: tab.id, traceId: tab.traceId });
        this.removeTurnTab(tab, false);
        continue;
      }
      if (tab.status !== "running") continue;
      const bootstrapExpired = tab.bootstrapReady !== true
        && now >= (tab.bootstrapDeadlineAt ?? Number.POSITIVE_INFINITY);
      const heartbeatExpired = tab.bootstrapReady === true
        && now - (tab.lastHeartbeatAt ?? 0) >= TURN_HEARTBEAT_TIMEOUT_MS;
      if (!bootstrapExpired && !heartbeatExpired) continue;
      if (tab.expiryCancellation) {
        cancellations.push(tab.expiryCancellation);
        continue;
      }
      const evidence = bootstrapExpired ? "browser_surface_bootstrap_timeout" : "helper_heartbeat_expired";
      const expiredOwner = {
        tabId: tab.id,
        traceId: tab.traceId,
        helperPid: tab.helperPid,
        evidence,
      };
      this.logger.warn("browser.orphan_turn_expired", expiredOwner);
      if (!this.cancelTurn) {
        this.removeTurnTab(tab, true);
        this.logger.warn("browser.orphan_turn_reaped", expiredOwner);
        continue;
      }
      // Release runtime ownership before destroying its document, just as for an explicit close.
      // Coalesce overlapping sweeps; a failed control request leaves the lease available for cleanup.
      const { traceId, helperPid } = tab;
      tab.expiryCancellation = Promise.resolve().then(async () => {
        try {
          await this.cancelTurn(traceId, evidence);
          if (this.turnTabs.get(tab.id) === tab && tab.traceId === traceId
            && tab.helperPid === helperPid && tab.status === "running") {
            this.removeTurnTab(tab, true);
          }
          this.logger.warn("browser.orphan_turn_reaped", expiredOwner);
        } catch (error) {
          this.logger.warn("browser.orphan_turn_cancel_failed", {
            tabId: tab.id, traceId, evidence, errorType: error?.name || "Error",
          });
        } finally {
          delete tab.expiryCancellation;
        }
      });
      cancellations.push(tab.expiryCancellation);
    }
    return Promise.all(cancellations);
  }

  setBounds(bounds, rendererZoomFactor = 1) {
    const [width, height] = this.window.getContentSize();
    const measured = normalizeBounds(scaleBrowserBounds(bounds, rendererZoomFactor));
    // Windows may report 0x0 for the native window while its renderer has valid pane
    // measurements. Do not collapse those measurements to a synthetic 1x1 viewport.
    this.bounds = constrainBrowserBounds(
      measured,
      {
        width: width > 0 ? width : measured.x + measured.width,
        height: height > 0 ? height : measured.y + measured.height,
      },
    );
    this.boundsReady = true;
    this.authView?.setBounds(this.bounds);
    this.syncViewVisibility();
    if (browserInteractionModeFor(this) === "automatic") {
      void this.view.webContents.executeJavaScript("window.dispatchEvent(new Event('resize'))", true).catch(() => {});
      if (this.authView && !this.authView.webContents.isDestroyed()) {
        void this.authView.webContents.executeJavaScript("window.dispatchEvent(new Event('resize'))", true).catch(() => {});
      }
    }
  }

  activeView() {
    return this.authView || this.selectedTurnTab()?.view || this.view;
  }

  hiddenTurnBounds() {
    const [nativeWidth, nativeHeight] = this.window.getContentSize();
    const contentWidth = nativeWidth > 0 ? nativeWidth
      : this.boundsReady ? this.bounds.x + this.bounds.width : HIDDEN_TURN_VIEWPORT.width;
    const contentHeight = nativeHeight > 0 ? nativeHeight
      : this.boundsReady ? this.bounds.y + this.bounds.height : HIDDEN_TURN_VIEWPORT.height;
    // Once measured, every tab uses the browser pane's dimensions, including offscreen tabs.
    // Using the whole window here resized a running page when another task finished and its
    // tab became selected. ChatGPT closes its model picker on that resize, aborting selection.
    const width = this.boundsReady ? this.bounds.width
      : Math.max(HIDDEN_TURN_VIEWPORT.width, Math.round(contentWidth || 0));
    const height = this.boundsReady ? this.bounds.height
      : Math.max(HIDDEN_TURN_VIEWPORT.height, Math.round(contentHeight || 0));
    return {
      // Electron collapses a hidden WebContentsView's renderer viewport to 0x0. Keep running
      // turn views visible to Chromium and move them wholly outside the launcher content area so
      // Playwright retains a real viewport without exposing the task to the user.
      // Anchor above/left of the content origin. Bottom/right placement can be exposed
      // for a frame when the native window grows, before a JS resize listener runs.
      // This stays outside every window size without moving or resizing active pages.
      x: -width - 1,
      y: -height - 1,
      width,
      height,
    };
  }

  enableBrowserViewport(contents, { width, height }) {
    contents.enableDeviceEmulation({
      screenPosition: "desktop",
      screenSize: { width, height },
      viewPosition: { x: 0, y: 0 },
      deviceScaleFactor: 0,
      viewSize: { width, height },
      scale: 1,
    });
  }

  presentTurnView(tab, visible) {
    if (tab.interactionMode === "manual") {
      tab.view.setBounds(visible ? this.bounds : this.hiddenTurnBounds());
      tab.view.setVisible(visible || tab.status === "running");
      return;
    }
    // Hidden BrowserWindows need an explicit renderer viewport. Keep that same contract when
    // a task becomes visible: disabling emulation emits resize even when the dimensions match,
    // which closes ChatGPT menus midway through another helper's model selection.
    const bounds = visible ? this.bounds : this.hiddenTurnBounds();
    if (tab.rendererReady
      && (tab.deviceEmulationDirty
        || tab.deviceEmulationViewport?.width !== bounds.width
        || tab.deviceEmulationViewport?.height !== bounds.height)) {
      this.enableBrowserViewport(tab.view.webContents, bounds);
      tab.deviceEmulationViewport = { width: bounds.width, height: bounds.height };
      tab.deviceEmulationDirty = false;
    }
    tab.view.setBounds(bounds);
    tab.view.setVisible(visible || tab.status === "running");
  }

  presentPrimaryView(visible) {
    // The descriptor advertises this exact WebContents for the lifetime of the launcher. Hiding
    // the native View can make Windows drop it from the remote-debugging target set, leaving a
    // live descriptor whose ownership id cannot be leased. Keep the View attached and drawable
    // offscreen; only its placement, never its ownership lifetime, follows the launcher UI.
    // As with task views, automatic primary inspection needs a renderer viewport
    // even when Windows reports the native view as visible with a zero-sized renderer.
    const automatic = browserInteractionModeFor(this) === "automatic";
    const bounds = visible ? this.bounds : this.hiddenTurnBounds();
    if (!automatic) {
      this.view.setBounds(bounds);
      if (this.primaryRendererReady && this.primaryDeviceEmulationViewport) {
        this.view.webContents.disableDeviceEmulation();
        this.primaryDeviceEmulationViewport = null;
      }
      if (this.primaryRendererReady) this.primaryDeviceEmulationDirty = false;
    } else {
      if (this.primaryRendererReady
        && (this.primaryDeviceEmulationDirty
          || this.primaryDeviceEmulationViewport?.width !== bounds.width
          || this.primaryDeviceEmulationViewport?.height !== bounds.height)) {
        this.enableBrowserViewport(this.view.webContents, bounds);
        this.primaryDeviceEmulationViewport = { width: bounds.width, height: bounds.height };
        this.primaryDeviceEmulationDirty = false;
      }
      this.view.setBounds(bounds);
    }
    this.view.setVisible(true);
  }

  activateHomeSurface() {
    this.selectedTabId = "home";
    this.syncViewVisibility();
    if (this.visible && this.surfaceActive) this.focusBrowserSurface();
    this.publishState?.(this.snapshot());
    this.writeDescriptor();
  }

  syncViewVisibility() {
    const windowVisible = this.window.isVisible() && !this.window.isMinimized();
    const visible = windowVisible
      && browserViewVisible(this.visible, this.surfaceActive, this.boundsReady);
    const selected = this.selectedTurnTab();
    this.presentPrimaryView(visible && !this.authView && !selected);
    for (const tab of this.turnTabs.values()) {
      const tabVisible = visible && !this.authView && selected?.id === tab.id;
      this.presentTurnView(tab, tabVisible);
    }
    this.authView?.setVisible(visible);
    this.syncInputProtection();
  }

  syncInputProtection() {
    if (!this.inputGuard || this.authenticationHostDestroyed) return;
    this.inputGuard.sync({
      bounds: this.bounds,
      visible: this.boundsReady && this.visible && this.surfaceActive
        && this.window.isVisible() && !this.window.isMinimized(),
      policy: browserInputPolicy(this),
      zoomFactor: this.window.webContents.getZoomFactor(),
    });
  }

  focusBrowserSurface() {
    if (browserInputPolicy(this).inputLocked) this.inputGuard?.focus();
    else this.activeView().webContents.focus();
  }

  rejectProtectedInput(key) {
    this.inputGuard?.notify();
    throw new Error(browserInputCopy(this.getLanguage?.())[key]);
  }

  resetInputOverride(tab) {
    this.inputProtectionRevision = (this.inputProtectionRevision || 0) + 1;
    this.homeInputOverride = false;
    if (tab) tab.inputOverride = false;
    if (this.authView) this.authView.inputOverride = false;
  }

  inputOverrideContext(tabId) {
    if (tabId !== this.selectedTabId || (tabId !== "home" && !this.turnTabs.has(tabId))
      || !browserInputPolicy(this, tabId).canOverrideInput) this.rejectProtectedInput("changed");
    return this.inputProtectionRevision || 0;
  }

  setInputOverride(tabId, allowed, expectedRevision) {
    if (typeof allowed !== "boolean" || this.inputOverrideContext(tabId) !== expectedRevision) {
      this.rejectProtectedInput("changed");
    }
    if (this.authView) this.authView.inputOverride = allowed;
    else if (tabId === "home") this.homeInputOverride = allowed;
    else this.turnTabs.get(tabId).inputOverride = allowed;
    this.syncInputProtection();
    if (this.visible && this.surfaceActive) this.focusBrowserSurface();
    this.logger.info("browser.input_override", { tabId, allowed });
    this.publishState?.(this.snapshot());
    return this.snapshot();
  }

  selectTab(tabId) {
    if (tabId !== "home" && !this.turnTabs.has(tabId)) throw new Error("Browser tab does not exist");
    if (this.authView) this.closeAuthView(this.authView, true);
    this.selectedTabId = tabId;
    this.syncViewVisibility();
    if (this.visible && this.surfaceActive) this.focusBrowserSurface();
    this.publishState?.(this.snapshot());
    this.writeDescriptor();
    return this.snapshot();
  }

  removeTurnTab(tab, abortRunning) {
    if (!this.turnTabs.has(tab.id)) return;
    this.turnTabs.delete(tab.id);
    if (tab.interactionMode === "manual") {
      if (tab.manualDeadlineTimer) clearTimeout(tab.manualDeadlineTimer);
      tab.manualDeadlineTimer = null;
      tab.manualDeadlineAt = null;
      tab.prompt = null;
      tab.promptDigest = null;
      for (const resolve of tab.manualWaiters || []) resolve({ status: "cancelled" });
      tab.manualWaiters?.clear();
      if (!tab.manualTerminalResolutionSuppressed) {
        for (const resolve of tab.manualTerminalWaiters || []) resolve({ status: "cancelled" });
      }
      tab.manualTerminalWaiters?.clear();
    }
    this.syncPowerSaveBlocker();
    if (abortRunning && tab.status === "running") {
      this.closedTurnOwners.set(tab.traceId, tab.helperPid);
      tab.status = "aborted";
    }
    try { this.window.contentView.removeChildView(tab.view); } catch {}
    const contents = tab.view.webContents;
    if (contents && !contents.isDestroyed()) contents.close();
    if (this.selectedTabId === tab.id) {
      this.selectedTabId = [...this.turnTabs.keys()].at(-1) || "home";
      const homeContents = this.view?.webContents;
      if (this.selectedTabId === "home"
        && !this.activeTraceId
        && homeContents
        && typeof homeContents.getURL === "function"
        && homeContents.getURL() === IDLE_BROWSER_URL) {
        // Never reveal the unhydrated about:blank host after a turn tab disappears. It renders as a
        // gray, apparently frozen ChatGPT tab even though there is no browser turn left to show.
        this.hide?.();
      }
    }
    this.syncViewVisibility();
    this.publishState?.(this.snapshot());
    this.writeDescriptor();
  }

  rememberUserCancelledTurn(traceId, helperPid) {
    this.userCancelledTurnOwners.delete(traceId);
    this.userCancelledTurnOwners.set(traceId, helperPid);
    while (this.userCancelledTurnOwners.size > MAX_CANCELLED_TURN_TRACES) {
      const oldest = this.userCancelledTurnOwners.keys().next();
      if (oldest.done) break;
      this.userCancelledTurnOwners.delete(oldest.value);
    }
  }

  stopTab(tabId) {
    return this.closeTab(tabId, true);
  }

  async closeTab(tabId, explicitStop = false) {
    const tab = this.turnTabs.get(tabId);
    if (!tab) throw new Error("Browser tab does not exist");
    const running = tab.status === "running" || tab.inputOwnerActive === true;
    if (automaticTabBusy(tab) && !explicitStop) {
      this.rejectProtectedInput("close");
    }
    if (tab.interactionMode !== "manual" && tab.awaitingToolResults) {
      this.rejectProtectedInput("tools");
    }
    if (tab.stopping) this.rejectProtectedInput("stopping");
    if (tab.interactionMode === "manual") {
      this.signalManualTerminal(tab, "cancelled");
      if (running && this.cancelTurn) {
        try {
          await this.cancelTurn(tab.traceId);
        } catch (error) {
          this.logger.warn("browser.manual_turn_cancel_failed", {
            tabId: tab.id,
            traceId: tab.traceId,
            errorType: error?.name || "Error",
          });
        }
      }
      if (this.turnTabs.get(tabId) === tab) this.removeTurnTab(tab, true);
      this.logger.info("browser.tab_closed", { tabId, traceId: tab.traceId, status: tab.status });
      return this.snapshot();
    }
    if (running) {
      if (!this.cancelTurn) throw new Error("Browser task cancellation is unavailable");
      tab.stopping = true;
      this.syncInputProtection();
      this.publishState?.(this.snapshot());
      this.rememberUserCancelledTurn(tab.traceId, tab.helperPid);
      // A running tab is the browser document for one exact Codex turn. Keep that document alive
      // until the runtime acknowledges cancellation; otherwise a failed control request would
      // destroy the only DOM source while leaving an orphaned Codex turn running.
      try {
        await this.cancelTurn(tab.traceId);
      } catch (error) {
        tab.stopping = false;
        this.syncInputProtection();
        this.publishState?.(this.snapshot());
        throw error;
      }
    }
    // The helper can deliver /v1/turn/end while targeted cancellation is in flight. In that case
    // endTurn already released this exact tab and there is nothing left to destroy here.
    if (this.turnTabs.get(tabId) === tab) this.removeTurnTab(tab, true);
    this.logger.info("browser.tab_closed", { tabId, traceId: tab.traceId, status: tab.status });
    return this.snapshot();
  }

  createAuthView(options = {}, requestedUrl = "") {
    this.closeAuthView(this.authView, true);
    const authView = new WebContentsView({ webContents: options.webContents });
    this.authView = authView;
    this.resetInputOverride(this.selectedTurnTab());
    this.authNavigationError = null;
    this.window.contentView.addChildView(authView);
    authView.setBounds(this.bounds);
    authView.setVisible(false);
    authView.webContents.setZoomFactor(this.state.zoomFactor);
    this.bindShellZoomShortcuts(authView.webContents);
    const contents = authView.webContents;
    const clearNavigationTimeout = () => {
      if (!authView.navigationTimeout) return;
      clearTimeout(authView.navigationTimeout);
      authView.navigationTimeout = null;
    };
    const armNavigationTimeout = (url) => {
      clearNavigationTimeout();
      authView.navigationTimeout = setTimeout(() => {
        authView.navigationTimeout = null;
        if (this.authView !== authView || contents.isDestroyed()) return;
        contents.stop();
        const message = "The ChatGPT sign-in page did not finish loading within 60 seconds. Check your connection and try again.";
        this.authNavigationError = new Error(message);
        this.logger.error("browser.auth_navigation_timeout", {
          surface: "popup",
          origin: navigationOriginForLog(url),
        });
        this.closeAuthView(authView, true, false);
        this.setState({ status: "error", message, url, loading: false });
      }, BROWSER_NAVIGATION_TIMEOUT_MS);
      authView.navigationTimeout.unref?.();
    };
    armNavigationTimeout(requestedUrl);
    this.setState({
      status: "loading",
      message: "Opening ChatGPT sign-in",
      url: requestedUrl || contents.getURL(),
      loading: true,
    });
    contents.on("did-start-navigation", (_event, url, _inPlace, mainFrame) => {
      if (!mainFrame) return;
      armNavigationTimeout(url);
      this.logger.info("browser.auth_navigation_started", {
        surface: "popup",
        origin: navigationOriginForLog(url),
      });
    });
    contents.on("did-start-loading", () => this.setState({ loading: true }));
    contents.on("did-stop-loading", () => {
      clearNavigationTimeout();
      this.setState({ loading: false });
    });
    contents.on("did-finish-load", () => {
      clearNavigationTimeout();
      this.logger.info("browser.auth_navigation_completed", {
        surface: "popup",
        origin: navigationOriginForLog(contents.getURL()),
      });
      this.setState({ url: contents.getURL(), loading: false });
      if (browserInteractionModeFor(this) === "automatic") void this.probeAuthentication();
    });
    contents.on("page-title-updated", (_event, title) => {
      if (browserInteractionModeFor(this) === "manual") return;
      this.setState({ title: typeof title === "string" && title.trim() ? title.trim() : "ChatGPT" });
    });
    contents.on("close", () => this.closeAuthView(authView, true));
    contents.on("destroyed", () => this.closeAuthView(authView, false));
    contents.on("did-fail-load", (_event, errorCode, errorDescription, url, mainFrame) => {
      if (!mainFrame || errorCode === -3) return;
      clearNavigationTimeout();
      const message = `ChatGPT sign-in page failed to load: ${errorDescription}`;
      this.authNavigationError = new Error(message);
      this.logger.error("browser.auth_navigation_failed", {
        surface: "popup",
        errorCode,
        errorDescription,
        origin: navigationOriginForLog(url),
      });
      this.closeAuthView(authView, true, false);
      this.setState({ status: "error", message, url, loading: false });
    });
    contents.on("render-process-gone", (_event, details) => {
      clearNavigationTimeout();
      const message = `ChatGPT sign-in renderer stopped: ${details.reason}`;
      this.authNavigationError = new Error(message);
      this.logger.error("browser.auth_renderer_gone", { reason: details.reason, exitCode: details.exitCode });
      this.closeAuthView(authView, false);
      this.setState({ status: "error", message, loading: false });
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (allowedAuthUrl(url)) {
        armNavigationTimeout(url);
        void contents.loadURL(url).catch((error) => {
          if (error && typeof error === "object" && error.code === "ERR_ABORTED") return;
          if (this.authView !== authView || contents.isDestroyed()) return;
          clearNavigationTimeout();
          const message = `ChatGPT sign-in page failed to open: ${error instanceof Error ? error.message : String(error)}`;
          this.authNavigationError = new Error(message);
          this.logger.error("browser.auth_window_open_failed", {
            surface: "popup",
            origin: navigationOriginForLog(url),
            ...navigationErrorForLog(error),
          });
          this.closeAuthView(authView, true, false);
          this.setState({ status: "error", message, url, loading: false });
        });
      } else {
        let parsed;
        try { parsed = new URL(url); } catch { return { action: "deny" }; }
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          void shell.openExternal(parsed.toString()).catch((error) => {
            const message = `Could not open the external link: ${error instanceof Error ? error.message : String(error)}`;
            this.logger.error("browser.external_url_open_failed", { url: parsed.toString(), message });
            this.setState({ status: "error", message, loading: false });
          });
        }
      }
      return { action: "deny" };
    });
    this.syncViewVisibility();
    this.logger.info("browser.auth_surface_opened");
    return contents;
  }

  closeAuthView(authView, closeContents, refreshMain = true) {
    if (!authView || this.authView !== authView) return;
    if (authView.navigationTimeout) {
      clearTimeout(authView.navigationTimeout);
      authView.navigationTimeout = null;
    }
    this.authView = null;
    this.resetInputOverride(this.selectedTurnTab());
    try { this.window.contentView.removeChildView(authView); } catch {}
    const contents = authView.webContents;
    if (closeContents && contents && !contents.isDestroyed()) contents.close();
    this.syncViewVisibility();
    this.logger.info("browser.auth_surface_closed");
    const homeContents = this.view?.webContents;
    if (refreshMain && this.manualOperation === "ChatGPT login" && homeContents && !homeContents.isDestroyed()) {
      void homeContents.loadURL(TEMPORARY_CHAT_URL).catch((error) => {
        this.logger.error("browser.auth_refresh_failed", {
          origin: navigationOriginForLog(TEMPORARY_CHAT_URL),
          ...navigationErrorForLog(error),
        });
      });
    }
  }

  async applyViewportCss() {
    requireAutomaticBrowserInspection(this, "ChatGPT viewport CSS injection");
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (this.viewportCssKey) {
      await contents.removeInsertedCSS(this.viewportCssKey).catch(() => {});
      this.viewportCssKey = null;
    }
    this.viewportCssKey = await contents.insertCSS(CHATGPT_VIEWPORT_CSS).catch(() => null);
  }

  async markOwnedSurface() {
    requireAutomaticBrowserInspection(this, "ChatGPT DOM surface ownership marking");
    const surfaceId = JSON.stringify(this.surfaceId);
    await this.view.webContents.executeJavaScript(`(() => {
      Object.defineProperty(globalThis, "__WEB2HARNESS_SURFACE_ID__", {
        value: ${surfaceId},
        configurable: true,
        enumerable: false,
        writable: false,
      });
      document.documentElement.dataset.web2harnessSurface = ${surfaceId};
    })()`, true);
  }

  show() {
    this.visible = true;
    this.syncViewVisibility();
    this.setState({ visible: true });
    if (this.surfaceActive && this.boundsReady) this.focusBrowserSurface();
  }

  async reveal(inspectSession = true) {
    if (inspectSession) requireAutomaticBrowserInspection(this, "ChatGPT session inspection");
    this.show();
    if (!this.selectedTurnTab() && this.view.webContents.getURL() === IDLE_BROWSER_URL) {
      await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
    }
    if (inspectSession) await this.checkAuthentication();
    return this.snapshot();
  }

  hide() {
    this.visible = false;
    this.syncViewVisibility();
    this.setState({ visible: false });
  }

  setSurfaceActive(active) {
    this.surfaceActive = active === true;
    this.syncViewVisibility();
    this.setState({ surfaceActive: this.surfaceActive });
    return this.snapshot();
  }

  async waitForSurfaceReady(timeoutMs = 15_000, pollMs = 50) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.surfaceActive && this.boundsReady) return;
      await sleep(pollMs);
    }
    throw new Error(
      "Embedded browser surface did not receive measured bounds before the operation",
    );
  }

  navigate(action) {
    const policy = browserInputPolicy(this);
    if (policy.inputLocked) {
      this.rejectProtectedInput("navigation");
    }
    if (this.activeTraceId && !policy.inputOverrideActive) {
      throw new Error("Browser navigation is locked while ChatGPT is running a Codex turn");
    }
    if (this.manualOperation && !policy.inputOverrideActive) {
      throw new Error(`Browser navigation is locked during ${this.manualOperation}`);
    }
    const contents = this.activeView().webContents;
    navigateBrowser(contents, action);
    return this.snapshot();
  }

  zoom(action) {
    if (browserInputPolicy(this).zoomLocked) {
      this.rejectProtectedInput("zoom");
    }
    if (action !== "in" && action !== "out" && action !== "reset") {
      throw new Error(`Unknown browser zoom action: ${action}`);
    }
    const current = this.state.zoomFactor;
    const currentIndex = ZOOM_FACTORS.indexOf(current);
    if (currentIndex < 0) throw new Error(`Browser zoom state is invalid: ${current}`);
    const next = action === "reset"
      ? 1
      : action === "in"
        ? ZOOM_FACTORS[Math.min(currentIndex + 1, ZOOM_FACTORS.length - 1)]
        : ZOOM_FACTORS[Math.max(currentIndex - 1, 0)];
    const contents = [this.view, ...[...this.turnTabs.values()].map((tab) => tab.view)]
      .map((view) => view?.webContents)
      .filter((candidate) => candidate && !candidate.isDestroyed());
    if (contents.length === 0) throw new Error("ChatGPT browser is unavailable for zoom");
    for (const candidate of contents) candidate.setZoomFactor(next);
    this.setState({ zoomFactor: next });
    return this.snapshot();
  }

  rememberManualTerminal(traceId, helperPid, status) {
    this.manualTerminalSignals.delete(traceId);
    this.manualTerminalSignals.set(traceId, { helperPid, status });
    while (this.manualTerminalSignals.size > MAX_MANUAL_TERMINAL_SIGNALS) {
      const oldest = this.manualTerminalSignals.keys().next();
      if (oldest.done) break;
      this.manualTerminalSignals.delete(oldest.value);
    }
  }

  rememberManualCompletion(traceId, helperPid) {
    this.manualCompletionSignals.delete(traceId);
    this.manualCompletionSignals.set(traceId, { helperPid });
    while (this.manualCompletionSignals.size > MAX_MANUAL_TERMINAL_SIGNALS) {
      const oldest = this.manualCompletionSignals.keys().next();
      if (oldest.done) break;
      this.manualCompletionSignals.delete(oldest.value);
    }
  }

  signalManualTerminal(tab, status) {
    if (tab.interactionMode !== "manual") return;
    if (tab.manualDeadlineTimer) clearTimeout(tab.manualDeadlineTimer);
    tab.manualDeadlineTimer = null;
    tab.manualDeadlineAt = null;
    tab.manualState = status === "timeout" ? "timed-out" : status;
    tab.lastHeartbeatAt = Date.now();
    tab.prompt = null;
    tab.promptDigest = null;
    this.rememberManualTerminal(tab.traceId, tab.helperPid, status);
    for (const resolve of tab.manualWaiters || []) resolve({ status });
    tab.manualWaiters?.clear();
    for (const resolve of tab.manualTerminalWaiters || []) resolve({ status });
    tab.manualTerminalWaiters?.clear();
  }

  armManualTurnDeadline(tab) {
    if (tab.interactionMode !== "manual"
      || tab.manualState !== "awaiting-user"
      || !tab.manualDeadlineAt) return;
    if (tab.manualDeadlineTimer) clearTimeout(tab.manualDeadlineTimer);
    const delay = Math.max(0, tab.manualDeadlineAt - Date.now());
    tab.manualDeadlineTimer = setTimeout(() => {
      if (this.turnTabs.get(tab.id) !== tab
        || tab.manualState !== "awaiting-user") return;
      const timeoutSeconds = Math.round(tab.manualSubmitTimeoutMs / 1_000);
      tab.status = "error";
      tab.message = `Prompt submission was not confirmed within ${timeoutSeconds} seconds`;
      this.signalManualTerminal(tab, "timeout");
      this.publishState?.(this.snapshot());
      this.logger.warn("browser.manual_turn_timed_out", {
        tabId: tab.id,
        traceId: tab.traceId,
        phase: "sent-confirmation",
      });
    }, delay);
    tab.manualDeadlineTimer.unref?.();
  }

  writeManualPrompt(prompt) {
    if (!this.clipboard || typeof this.clipboard.writeText !== "function") {
      throw new Error("Electron clipboard is unavailable");
    }
    this.clipboard.writeText(prompt);
  }

  beginManualTurn(traceId, helperPid, prompt, conversationKey, resumePrompt, compaction = false) {
    if (this.manualOperation) {
      throw new Error(`ChatGPT browser is busy with ${this.manualOperation}`);
    }
    if (typeof prompt !== "string" || prompt.length < 1 || prompt.length > MAX_MANUAL_PROMPT_CHARS) {
      throw new Error(`Manual prompt must contain between 1 and ${MAX_MANUAL_PROMPT_CHARS} characters`);
    }
    if (resumePrompt !== undefined
      && (typeof resumePrompt !== "string"
        || resumePrompt.length < 1
        || resumePrompt.length > MAX_MANUAL_PROMPT_CHARS)) {
      throw new Error(`Manual resume prompt must contain between 1 and ${MAX_MANUAL_PROMPT_CHARS} characters`);
    }
    if (typeof compaction !== "boolean") throw new Error("Manual compaction flag must be boolean");
    const previousManualTab = [...this.turnTabs.values()].find(tab => tab.traceId === traceId);
    const manualParameters = runtimeParametersFor(this);
    const manualSubmitTimeoutMs = previousManualTab?.manualCompaction === compaction
      ? previousManualTab.manualSubmitTimeoutMs
      : (compaction ? manualParameters.manualCompactionSubmitSeconds : manualParameters.manualSubmitSeconds) * 1000;
    const completion = this.manualCompletionSignals.get(traceId);
    if (completion) {
      throw new Error(completion.helperPid === helperPid
        ? `Zero Risk turn ${traceId} is already completed`
        : `Zero Risk turn ${traceId} is owned by another process`);
    }
    const terminal = this.manualTerminalSignals.get(traceId);
    if (terminal?.helperPid === helperPid) {
      const error = new Error(terminal.status === "timeout"
        ? `Zero Risk turn ${traceId} timed out before Sent confirmation`
        : `Zero Risk turn ${traceId} is already ${terminal.status}`);
      error.code = terminal.status === "timeout" ? "manual_turn_timed_out" : "turn_cancelled";
      throw error;
    }
    const sameTrace = [...this.turnTabs.values()].find(tab => tab.traceId === traceId);
    if (sameTrace) {
      if (sameTrace.interactionMode !== "manual") {
        throw new Error(`Browser turn ${traceId} already belongs to automatic interaction`);
      }
      if (sameTrace.helperPid !== helperPid) {
        if (processRunning(sameTrace.helperPid)) {
          throw new Error(`Zero Risk turn ${traceId} is owned by another process`);
        }
        this.signalManualTerminal(sameTrace, "failed");
        this.removeTurnTab(sameTrace, true);
        this.rememberManualTerminal(traceId, helperPid, "failed");
        const error = new Error(
          `Zero Risk turn ${traceId} lost its original runtime owner and cannot be resumed; start a new Codex turn`,
        );
        error.code = "manual_turn_owner_lost";
        throw error;
      }
      if ((sameTrace.manualCompaction !== undefined && sameTrace.manualCompaction !== compaction)
        || sameTrace.manualSubmitTimeoutMs !== manualSubmitTimeoutMs) {
        throw new Error(`Zero Risk turn ${traceId} was retried with a different compaction mode`);
      }
      const retryPrompt = sameTrace.manualConversationReused ? resumePrompt : prompt;
      if (typeof retryPrompt !== "string"
        || sameTrace.promptDigest !== manualPromptDigest(retryPrompt)) {
        throw new Error(`Zero Risk turn ${traceId} was retried with a different prompt`);
      }
      sameTrace.helperPid = helperPid;
      this.selectedTabId = sameTrace.id;
      this.showWindow();
      this.show();
      this.publishState?.(this.snapshot());
      return {
        tabId: sameTrace.id,
        reused: true,
        deadlineAt: sameTrace.manualDeadlineAt ? new Date(sameTrace.manualDeadlineAt).toISOString() : null,
        state: sameTrace.manualState,
      };
    }
    const retained = conversationKey
      ? [...this.turnTabs.values()].filter(tab => (
          tab.interactionMode === "manual"
          && tab.status === "ready"
          && tab.conversationKey === conversationKey
        ))
      : [];
    if (retained.length > 1) {
      throw new Error(`Manual ChatGPT conversation ${conversationKey} owns multiple browser tabs`);
    }
    let tab = retained[0];
    if (tab) {
      if (typeof resumePrompt !== "string" || !resumePrompt) {
        throw new Error("A retained Zero Risk conversation requires an incremental resume prompt");
      }
      this.writeManualPrompt(resumePrompt);
      tab.traceId = traceId;
      tab.helperPid = helperPid;
      tab.status = "running";
      tab.loading = false;
      tab.awaitingToolResults = false;
      tab.message = "Paste the copied prompt, add any images yourself because Zero Risk cannot transfer them, choose a model and effort, then press Sent";
      tab.manualState = "awaiting-user";
      tab.manualSubmitTimeoutMs = manualSubmitTimeoutMs;
      tab.manualDeadlineAt = Date.now() + manualSubmitTimeoutMs;
      tab.prompt = resumePrompt;
      tab.promptDigest = manualPromptDigest(resumePrompt);
      tab.manualConversationReused = true;
      tab.sentAt = null;
      tab.manualTerminalResolutionSuppressed = false;
    } else {
      tab = this.createManualTurnTab(
        traceId,
        helperPid,
        conversationKey,
        prompt,
        manualSubmitTimeoutMs,
      );
      try {
        this.writeManualPrompt(prompt);
      } catch (error) {
        this.signalManualTerminal(tab, "failed");
        this.removeTurnTab(tab, true);
        throw error;
      }
    }
    tab.manualCompaction = compaction;
    this.armManualTurnDeadline(tab);
    this.selectedTabId = tab.id;
    this.showWindow();
    this.show();
    this.publishState?.(this.snapshot());
    this.writeDescriptor();
    this.logger.info("browser.manual_turn_started", {
      tabId: tab.id,
      traceId,
      reused: retained.length === 1,
    });
    return {
      tabId: tab.id,
      reused: retained.length === 1,
      deadlineAt: new Date(tab.manualDeadlineAt).toISOString(),
      state: tab.manualState,
    };
  }

  async waitManualSent(traceId, helperPid, observerTimeoutMs = 35_000) {
    const tab = [...this.turnTabs.values()].find(candidate => candidate.traceId === traceId);
    if (!tab) {
      const terminal = this.manualTerminalSignals.get(traceId);
      if (terminal?.helperPid === helperPid) return { status: terminal.status };
      throw new Error(`Zero Risk turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    if (tab.interactionMode !== "manual" || tab.helperPid !== helperPid) {
      throw new Error(`Zero Risk turn ${traceId} ownership is invalid`);
    }
    if (["sent", "running", "completed"].includes(tab.manualState)) {
      return { status: "sent", sentAt: tab.sentAt };
    }
    if (tab.manualState !== "awaiting-user") {
      return { status: tab.manualState === "timed-out" ? "timeout" : tab.manualState };
    }
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(observerTimer);
        tab.manualWaiters.delete(finish);
        resolve(result);
      };
      const observerTimer = setTimeout(() => finish({ status: "pending" }), observerTimeoutMs);
      observerTimer.unref?.();
      tab.manualWaiters.add(finish);
    });
  }

  async waitManualTerminal(traceId, helperPid, observerTimeoutMs = 35_000) {
    const terminal = this.manualTerminalSignals.get(traceId);
    if (terminal?.helperPid === helperPid) return { status: terminal.status };
    const tab = [...this.turnTabs.values()].find(candidate => candidate.traceId === traceId);
    if (!tab || tab.interactionMode !== "manual" || tab.helperPid !== helperPid) {
      throw new Error(`Zero Risk turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(observerTimer);
        tab.manualTerminalWaiters.delete(finish);
        resolve(result);
      };
      const observerTimer = setTimeout(() => finish({ status: "pending" }), observerTimeoutMs);
      observerTimer.unref?.();
      tab.manualTerminalWaiters.add(finish);
    });
  }

  copyManualPrompt(tabId) {
    const tab = this.turnTabs.get(tabId);
    if (!tab || tab.interactionMode !== "manual" || typeof tab.prompt !== "string") {
      throw new Error("Manual prompt is no longer available");
    }
    this.writeManualPrompt(tab.prompt);
    this.logger.info("browser.manual_prompt_copied", { tabId: tab.id, traceId: tab.traceId });
    return this.snapshot();
  }

  async copyFailedAnswer(tabId) {
    const tab = this.turnTabs.get(tabId);
    const unavailable = () => new Error(this.getLanguage?.() === "zh-CN"
      ? "失败回答已不可用，请查看当前浏览器标签。" : "The failed answer is no longer available. Check the current browser tabs.");
    if (!tab?.failureReviewUntil || Date.now() >= tab.failureReviewUntil || tabId !== this.selectedTabId
      || tab.view.webContents.isDestroyed()) throw unavailable();
    // User-requested recovery only: plaintext from the failed page, never a verified reply or
    // a tool instruction. Keep it out of diagnostics, disk, and the Codex execution pipeline.
    const value = await tab.view.webContents.executeJavaScript(`(${readUnverifiedAnswerText.toString()})(${JSON.stringify({
      turnSelector: CHATGPT_ASSISTANT_TURN_SELECTOR, answerSelector: CHATGPT_ANSWER_ROOT_SELECTOR,
    })})`);
    if (this.turnTabs.get(tabId) !== tab || this.selectedTabId !== tabId
      || Date.now() >= tab.failureReviewUntil || tab.view.webContents.isDestroyed()) throw unavailable();
    if (typeof value !== "string" || !value.trim()) throw unavailable();
    this.clipboard.writeText(value);
    this.logger.info("browser.failed_answer_copied", { tabId, traceId: tab.traceId });
    return this.snapshot();
  }

  confirmManualSent(tabId) {
    const tab = this.turnTabs.get(tabId);
    if (!tab || tab.interactionMode !== "manual") throw new Error("Zero Risk tab does not exist");
    if (tab.manualState === "awaiting-finish") {
      tab.manualFinishConfirmed = true;
      tab.manualState = "running";
      this.publishState?.(this.snapshot());
      this.logger.info("browser.manual_round_finish_confirmed", { tabId, traceId: tab.traceId });
      return this.snapshot();
    }
    if (tab.manualState !== "awaiting-user") {
      if (["sent", "running", "completed"].includes(tab.manualState)) return this.snapshot();
      throw new Error("Zero Risk turn can no longer be marked as sent");
    }
    if (tab.manualDeadlineTimer) clearTimeout(tab.manualDeadlineTimer);
    tab.manualDeadlineTimer = null;
    tab.manualFinishConfirmed = false;
    tab.manualState = "sent";
    // Sent ends the human handoff deadline. Model thinking is owned by the live turn and
    // remains cancellable through its helper or tab, including before the first MCP bind.
    tab.manualDeadlineAt = null;
    tab.sentAt = new Date().toISOString();
    tab.prompt = null;
    tab.message = "Prompt sent; waiting for ChatGPT to start through the Codex harness";
    for (const resolve of tab.manualWaiters) resolve({ status: "sent", sentAt: tab.sentAt });
    tab.manualWaiters.clear();
    this.publishState?.(this.snapshot());
    this.logger.info("browser.manual_prompt_confirmed", { tabId: tab.id, traceId: tab.traceId });
    return this.snapshot();
  }

  markManualTurnStarted(traceId, helperPid) {
    const tab = [...this.turnTabs.values()].find(candidate => candidate.traceId === traceId);
    if (!tab || tab.interactionMode !== "manual" || tab.helperPid !== helperPid) {
      throw new Error(`Zero Risk turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    if (tab.manualState !== "sent" && tab.manualState !== "running") {
      throw new Error(`Zero Risk turn ${traceId} was not confirmed as sent`);
    }
    if (tab.manualDeadlineTimer) clearTimeout(tab.manualDeadlineTimer);
    tab.manualDeadlineTimer = null;
    tab.manualDeadlineAt = null;
    tab.manualState = "running";
    tab.message = "ChatGPT is working through the Codex harness";
    tab.lastHeartbeatAt = Date.now();
    this.publishState?.(this.snapshot());
    return this.snapshot();
  }

  requestManualFinish(traceId, helperPid) {
    const tab = [...this.turnTabs.values()].find(candidate => candidate.traceId === traceId);
    if (!tab || tab.interactionMode !== "manual" || tab.helperPid !== helperPid) throw new Error("Manual round owner unavailable");
    if (!["running", "awaiting-finish"].includes(tab.manualState)) throw new Error("Manual round is not running");
    if (!tab.manualFinishConfirmed) tab.manualState = "awaiting-finish";
    this.publishState?.(this.snapshot());
    return { status: tab.manualFinishConfirmed ? "finished" : "pending" };
  }

  endManualTurn(traceId, helperPid, status, retain = false, awaitingToolResults = false) {
    const completion = this.manualCompletionSignals.get(traceId);
    if (completion?.helperPid === helperPid) return { cancelledByUser: false };
    const tab = [...this.turnTabs.values()].find(candidate => candidate.traceId === traceId);
    if (!tab || tab.interactionMode !== "manual" || tab.helperPid !== helperPid) {
      const terminal = this.manualTerminalSignals.get(traceId);
      if (terminal?.helperPid === helperPid) return { cancelledByUser: terminal.status === "cancelled" };
      throw new Error(`Zero Risk turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    if (tab.manualState === "completed") {
      this.rememberManualCompletion(traceId, helperPid);
      return { cancelledByUser: false };
    }
    if (status === "completed" && tab.manualState !== "sent" && tab.manualState !== "running") {
      throw new Error(`Zero Risk turn ${traceId} cannot complete before Sent confirmation`);
    }
    if (status === "completed" && retain && tab.conversationKey) {
      if (tab.manualDeadlineTimer) clearTimeout(tab.manualDeadlineTimer);
      tab.manualDeadlineTimer = null;
      tab.manualDeadlineAt = null;
      tab.prompt = null;
      tab.promptDigest = null;
      tab.manualState = "completed";
      tab.retainedTtlMs = runtimeParametersFor(this).idleTabMinutes * 60_000;
      tab.status = "ready";
      tab.awaitingToolResults = awaitingToolResults;
      tab.message = awaitingToolResults ? "Waiting for tool results" : "Web round completed";
      tab.loading = false;
      tab.lastHeartbeatAt = Date.now();
      this.rememberManualCompletion(traceId, helperPid);
      this.logger.info("browser.manual_turn_completed", { tabId: tab.id, traceId, status: "completed", retained: true });
      this.publishState?.(this.snapshot());
      return { cancelledByUser: false };
    }
    const cancelledByUser = this.manualTerminalSignals.get(traceId)?.status === "cancelled";
    if (status === "completed") {
      if (tab.manualDeadlineTimer) clearTimeout(tab.manualDeadlineTimer);
      tab.manualDeadlineTimer = null;
      tab.manualDeadlineAt = null;
      tab.prompt = null;
      tab.promptDigest = null;
      tab.manualState = "completed";
      tab.manualTerminalResolutionSuppressed = true;
      this.rememberManualCompletion(traceId, helperPid);
    } else {
      this.signalManualTerminal(tab, status === "aborted" ? "cancelled" : status);
    }
    this.removeTurnTab(tab, false);
    if (status === "completed") {
      this.logger.info("browser.manual_turn_completed", { tabId: tab.id, traceId, status: "completed", retained: false });
    }
    return { cancelledByUser };
  }

  cancelManualTurn(traceId, helperPid) {
    const tab = [...this.turnTabs.values()].find(candidate => candidate.traceId === traceId);
    if (!tab || tab.interactionMode !== "manual" || tab.helperPid !== helperPid) {
      throw new Error(`Zero Risk turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    this.signalManualTerminal(tab, "cancelled");
    this.removeTurnTab(tab, true);
    return { cancelledByUser: true };
  }

  async beginTurn(
    traceId,
    reveal,
    helperPid,
    conversationKey,
    connectorIdentity,
    requireRetainedConversation = false,
    signal,
    savedChat,
  ) {
    signal?.throwIfAborted();
    if (savedChat !== undefined && !validSavedChatTask(savedChat)) throw new Error("Invalid saved chat metadata");
    // A launcher-owned smoke helper uses the normal queued turn lifecycle. Admit only the
    // exact operation/process registered before its private IPC dispatch; all other work stays blocked.
    const ownsSmoke = this.manualOperation === "browser smoke test"
      && this.smokeTurnOwner?.traceId === traceId && this.smokeTurnOwner?.helperPid === helperPid;
    if (this.manualOperation && !ownsSmoke) {
      throw new Error(`ChatGPT browser is busy with ${this.manualOperation}`);
    }
    if (this.userCancelledTurnOwners.has(traceId)) {
      throw new BrowserTurnCancelledError(traceId);
    }
    const sameTrace = [...this.turnTabs.values()].find((tab) => tab.traceId === traceId);
    if (sameTrace?.failureReviewUntil) throw new Error("A failed answer review page cannot resume automatic execution");
    if (sameTrace && sameTrace.interactionMode !== "automatic") {
      throw new Error(`Browser turn ${traceId} already belongs to Zero Risk interaction`);
    }
    if (sameTrace && (sameTrace.conversationKey !== conversationKey
      || sameTrace.connectorIdentity !== connectorIdentity)) {
      throw new Error(`ChatGPT browser turn ${traceId} conversation metadata does not match its owned tab`);
    }
    const retainedMatches = conversationKey ? [...this.turnTabs.values()].filter((tab) => (
      tab.interactionMode === "automatic"
      && tab.status === "ready"
      && tab.conversationKey === conversationKey
      && tab.connectorIdentity === connectorIdentity
      && (!connectorIdentity || tab.connectorBound === true)
    )) : [];
    if (retainedMatches.length > 1) {
      throw new Error(`ChatGPT retained conversation ${conversationKey} owns multiple browser tabs`);
    }
    const exactRetained = retainedMatches[0];
    if (sameTrace?.status === "ready" && sameTrace !== exactRetained) {
      throw new Error(`ChatGPT browser turn ${traceId} is retained under different conversation metadata`);
    }
    const existing = sameTrace?.status === "running" ? sameTrace : exactRetained;
    if (existing) {
      if (existing.stopping) throw new BrowserTurnCancelledError(traceId);
      const reused = existing.status === "ready";
      if (reused && existing.savedConversationId
        && savedChatId(existing.view.webContents.getURL()) !== existing.savedConversationId) {
        this.removeTurnTab(existing, false);
        this.logger.warn("browser.saved_conversation_changed", { traceId });
        const error = new Error("The retained ChatGPT conversation changed. Retry to start with the full Codex context.");
        error.code = "retained_conversation_unavailable";
        throw error;
      }
      if (savedChat && existing.savedChat && savedChat.taskKey !== existing.savedChat.taskKey) {
        throw new Error("Saved chat task ownership mismatch");
      }
      if (existing.status === "running" && existing.helperPid !== helperPid) {
        if (processRunning(existing.helperPid)) {
          throw new Error(`ChatGPT browser turn ${traceId} is owned by another helper process`);
        }
        this.logger.warn("browser.stale_turn_owner_replaced", {
          tabId: existing.id,
          traceId,
          previousHelperPid: existing.helperPid,
          helperPid,
          evidence: "previous helper exited",
        });
      }
      existing.helperPid = helperPid;
      existing.traceId = traceId;
      existing.status = "running";
      existing.inputOwnerActive = true;
      this.resetInputOverride(existing);
      existing.awaitingToolResults = false;
      existing.loading = true;
      existing.message = "ChatGPT is working";
      if (!reused) {
        existing.bootstrapReady = false;
        existing.bootstrapDeadlineAt = Date.now() + TURN_TAB_BOOTSTRAP_TIMEOUT_MS;
      }
      existing.lastHeartbeatAt = Date.now();
      // The previous helper closed its CDP session between tool rounds. Chromium may have
      // cleared emulation even though Electron still caches its dimensions; reacquire the
      // same surface with a fresh viewport contract instead of failing into a new chat.
      existing.deviceEmulationDirty = true;
      if (!existing.view.webContents.isDestroyed()) {
        existing.view.webContents.setBackgroundThrottling(false);
      }
      // Switching a running surface changes its viewport and can dismiss an open model menu.
      // Parallel automatic turns keep the selected running tab stable; explicit UI selection
      // remains available through selectTab.
      if (this.selectedTurnTab()?.status !== "running") this.selectedTabId = existing.id;
      // Publishing a parallel task must not refocus the shield over an
      // already visible picker. syncViewVisibility still enforces input protection.
      if (reveal && (!this.visible || this.selectedTabId === existing.id)) this.show();
      else this.syncViewVisibility();
      this.publishState?.(this.snapshot());
      this.writeDescriptor();
      this.logger.info("browser.tab_reused", { tabId: existing.id, traceId });
      return {
        surfaceId: existing.surfaceId,
        tabId: existing.id,
        reused,
        connectorBound: existing.connectorBound === true,
        ...(existing.savedConversationId ? { expectedConversationId: existing.savedConversationId } : {}),
      };
    }
    if (requireRetainedConversation) {
      const error = new Error("The retained ChatGPT conversation is no longer available");
      error.code = "retained_conversation_unavailable";
      throw error;
    }
    const tab = await this.createTurnTab(traceId, helperPid, conversationKey, connectorIdentity, signal);
    if (savedChat) tab.savedChat = savedChat;
    tab.chatCreatedAt = Date.now();
    if (this.selectedTurnTab()?.status !== "running") this.selectedTabId = tab.id;
    if (reveal && (!this.visible || this.selectedTabId === tab.id)) this.show();
    else this.syncViewVisibility();
    this.publishState?.(this.snapshot());
    this.logger.info("browser.tab_created", { tabId: tab.id, traceId, tabCount: this.turnTabs.size });
    this.writeDescriptor();
    return { surfaceId: tab.surfaceId, tabId: tab.id, reused: false, connectorBound: false };
  }

  bindSavedConversation(traceId, helperPid, conversationId, named = false) {
    requireAutomaticBrowserInspection(this, "Saved chat identity verification");
    this.heartbeatTurn(traceId, helperPid);
    const tab = [...this.turnTabs.values()].find(candidate => candidate.traceId === traceId);
    if (!this.getUseSavedChats() || tab.view.webContents.isDestroyed()
      || savedChatId(tab.view.webContents.getURL()) !== conversationId
      || (tab.savedConversationId && tab.savedConversationId !== conversationId)) {
      throw new Error("Saved conversation identity does not match the owned browser page");
    }
    tab.savedConversationId = conversationId;
    if (!tab.savedChat) return {};
    try {
      this.savedChatHistory ??= new SavedChatHistory(path.join(path.dirname(this.descriptorPath), "conversation-history.json"));
      const record = this.savedChatHistory.bind(conversationId, tab.savedChat, tab.chatCreatedAt, tab.conversationKey);
      if (named) this.savedChatHistory.markNamed(conversationId);
      return !named && !record.named ? { conversationTitle: record.title } : {};
    } catch {
      // Naming failure cannot retry an accepted task or silently reset numbering.
      this.logger.warn("browser.saved_chat_naming_unavailable", { traceId });
      return {};
    }
  }

  ownsIsolatedSendResource(traceId, proof) {
    if (typeof proof.surfaceId !== "string" || !proof.surfaceId) return false;
    const matches = [...this.turnTabs.values()].filter(tab => tab.traceId === traceId);
    if (matches.length !== 1 || [...this.turnTabs.values()].filter(tab => tab.surfaceId === proof.surfaceId).length !== 1) return false;
    const tab = matches[0];
    return tab.surfaceId === proof.surfaceId && tab.helperPid === proof.helperPid && tab.status === "running"
      && tab.interactionMode !== "manual" && !tab.manualState
      && !tab.view.webContents.isDestroyed() && !tab.view.webContents.isCrashed();
  }

  async endTurn(
    traceId,
    helperPid,
    status,
    hideAfterTurn,
    message,
    retain = false,
    connectorBound = false,
    awaitingToolResults = false,
    failureCode,
  ) {
    const tab = [...this.turnTabs.values()].find((candidate) => candidate.traceId === traceId);
    if (!tab) {
      const closedOwner = this.closedTurnOwners.get(traceId);
      if (closedOwner === helperPid) {
        const cancelledByUser = this.userCancelledTurnOwners.get(traceId) === helperPid;
        this.closedTurnOwners.delete(traceId);
        return { cancelledByUser };
      }
      throw new Error(`Browser turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    if (tab.helperPid !== helperPid) {
      throw new Error(
        `Browser helper ownership mismatch: expected ${tab.helperPid}, received ${helperPid}`,
      );
    }
    const cancelledByUser = this.userCancelledTurnOwners.get(traceId) === helperPid;
    if (tab.failureReviewUntil) {
      if (status !== "failed" || failureCode !== "browser_stream_inconsistent") {
        throw new Error("A failed answer review page cannot change its terminal status");
      }
      return { cancelledByUser };
    }
    tab.status = status === "completed" ? "ready" : status === "aborted" ? "aborted" : "error";
    tab.inputOwnerActive = false;
    this.syncPowerSaveBlocker();
    tab.awaitingToolResults = status === "completed" && retain && awaitingToolResults;
    tab.message = status === "completed" ? (tab.awaitingToolResults ? "Waiting for tool results" : "Web round completed") : message || `ChatGPT turn ${status}`;
    tab.loading = false;
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.setBackgroundThrottling(true);
    if (status === "completed") {
      this.logger.info("browser.tab_completed", { tabId: tab.id, traceId });
    }
    if (status === "failed" && failureCode === "browser_stream_inconsistent"
      && !cancelledByUser && !tab.stopping && !tab.view.webContents.isDestroyed()) {
      tab.failureReviewUntil = Date.now() + FAILED_ANSWER_REVIEW_TTL_MS;
      tab.conversationKey = undefined;
      tab.connectorIdentity = undefined;
      tab.connectorBound = false;
      tab.inputOverride = false;
      this.syncInputProtection?.();
      this.logger.info("browser.failed_answer_retained", { tabId: tab.id, traceId });
      this.publishState?.(this.snapshot());
      this.writeDescriptor();
      return { cancelledByUser };
    }
    if (status === "completed"
      && retain
      && !tab.stopping
      && tab.conversationKey
      && (!this.getUseSavedChats?.() || tab.savedConversationId)
      && (!tab.connectorIdentity || connectorBound)) {
      tab.connectorBound = connectorBound === true;
      tab.retainedTtlMs = runtimeParametersFor(this).idleTabMinutes * 60_000;
      tab.lastHeartbeatAt = Date.now();
      this.syncInputProtection?.();
      if (hideAfterTurn && !this.activeTraceId) this.hide();
      this.logger.info("browser.tab_retained", { tabId: tab.id, traceId });
      this.publishState?.(this.snapshot());
      this.writeDescriptor();
      return { cancelledByUser };
    }
    // A browser tab represents an active Codex turn, not durable task history. The result already
    // lives in Codex, so release the terminal browser document without touching concurrent turns.
    this.removeTurnTab(tab, false);
    if (hideAfterTurn && !this.activeTraceId) this.hide();
    this.logger.info("browser.tab_released", { tabId: tab.id, traceId, status: tab.status });
    return { cancelledByUser };
  }

  async returnToIdle() {
    this.hide();
    this.view.webContents.setBackgroundThrottling(true);
    if (this.view.webContents.getURL() !== IDLE_BROWSER_URL) {
      await this.view.webContents.loadURL(IDLE_BROWSER_URL);
    }
    this.setState({
      status: this.state.authenticated ? "ready" : "signed-out",
      message: this.state.authenticated ? "No active task" : "Sign in to ChatGPT",
    });
  }

  openLogin() {
    requireAutomaticBrowserInspection(this, "Automated ChatGPT sign-in verification");
    if (this.state.authenticated) {
      this.activateHomeSurface();
      this.show();
      return Promise.resolve(this.snapshot());
    }
    if (this.loginOperation) {
      this.activateHomeSurface();
      this.show();
      return this.loginOperation;
    }
    const operation = (async () => {
      const sessionRefresh = this.sessionRefreshOperation;
      if (sessionRefresh) {
        try {
          await sessionRefresh;
        } catch {
          // An explicit login is the recovery path after a failed saved-session refresh.
        }
      }
      return await this.withManualOperation("ChatGPT login", async () => {
        this.authNavigationError = null;
        this.show();
        this.logger.info("browser.login_opened");
        const current = this.view.webContents.getURL();
        if (!current.startsWith(CHATGPT_ORIGIN)) {
          await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
        }
        await this.probeAuthentication();
        const authenticated = await this.waitForAuthenticated();
        await this.runSessionInspection(false);
        return authenticated;
      });
    })();
    const tracked = operation.finally(() => {
      if (this.loginOperation === tracked) this.loginOperation = null;
    });
    this.loginOperation = tracked;
    return tracked;
  }

  openPasskeyLogin() {
    requireAutomaticBrowserInspection(this, "Automated ChatGPT passkey import");
    if (this.state.authenticated) {
      this.activateHomeSurface();
      this.show();
      return Promise.resolve(this.snapshot());
    }
    if (this.loginOperation) return this.loginOperation;
    const operation = (async () => {
      const sessionRefresh = this.sessionRefreshOperation;
      if (sessionRefresh) {
        try {
          await sessionRefresh;
        } catch {
          // Explicit sign-in is the recovery path after a failed saved-session refresh.
        }
      }
      return await this.withManualOperation("ChatGPT passkey login", async () => {
        this.authNavigationError = null;
        this.setState({
          authenticated: false,
          status: "loading",
          message: "Waiting for passkey sign-in in Chrome",
          loading: true,
        });
        this.logger.info("browser.passkey_login_started");
        const transfer = await this.loginWithPasskey();
        return await this.installPasskeyLogin(transfer);
      });
    })();
    const tracked = operation.finally(() => {
      if (this.loginOperation === tracked) this.loginOperation = null;
    });
    this.loginOperation = tracked;
    return tracked;
  }

  async clearOwnedSessionForPasskey() {
    if (!(this.turnTabs instanceof Map)) throw new Error("Owned ChatGPT tab registry is unavailable");
    if (this.authView) this.closeAuthView(this.authView, true, false);
    const tabs = [...this.turnTabs.values()];
    const contents = [this.view, ...tabs.map(tab => tab.view)]
      .map(view => view?.webContents)
      .filter(candidate => candidate && !candidate.isDestroyed());
    if (contents.length === 0) throw new Error("Owned ChatGPT browser session is unavailable");
    const browserSession = contents[0].session;
    if (contents.some(candidate => candidate.session !== browserSession)) {
      throw new Error("Owned ChatGPT views do not share one browser session");
    }
    await Promise.all(contents.map(candidate => candidate.loadURL(IDLE_BROWSER_URL)));
    await browserSession.clearStorageData();
    browserSession.flushStorageData();
    await browserSession.cookies.flushStore();
    for (const tab of tabs) this.removeTurnTab(tab, false);
  }

  async resetFailedPasskeyLogin() {
    await this.clearOwnedSessionForPasskey();
    const contents = this.view.webContents;
    await contents.loadURL(TEMPORARY_CHAT_URL);
    const browser = await this.probeAuthentication();
    if (browser.authenticated) throw new Error("Partial passkey session remained authenticated after cleanup");
    this.setState({ authenticated: false, loading: false, status: "signed-out", message: "Sign in to ChatGPT" });
  }

  async waitForPasskeyBrowserStage(contents, action, label) {
    let timer;
    try {
      const result = await Promise.race([action(), new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Passkey ${label} timed out after 120000ms`));
          if (this.view?.webContents === contents && !contents.isDestroyed()) contents.stop();
        }, 120_000);
      })]);
      if (this.view?.webContents !== contents || contents.isDestroyed()) {
        throw new Error("Passkey sign-in lost its owned browser surface");
      }
      return result;
    } finally { clearTimeout(timer); }
  }

  async installPasskeyLogin(transfer) {
    requireAutomaticBrowserInspection(this, "Automated ChatGPT session import");
    if (!transfer || typeof transfer !== "object" || typeof transfer.cleanup !== "function") {
      throw new Error("Passkey sign-in returned an invalid transfer handle");
    }
    let error = null;
    let result = null;
    let sessionMutated = false;
    let sessionDiscarded = false;
    let state;
    try {
      state = validatePasskeyLoginState(transfer.storageState);
      const contents = this.view?.webContents;
      if (!contents || contents.isDestroyed()) throw new Error("Owned ChatGPT browser session is unavailable");
      sessionMutated = true;
      await this.clearOwnedSessionForPasskey();
      for (const cookie of state.cookies) await contents.session.cookies.set(cookie);
      contents.session.flushStorageData();
      await contents.session.cookies.flushStore();
      await this.waitForPasskeyBrowserStage(contents, () => contents.loadURL(TEMPORARY_CHAT_URL), "page load");
      if (state.localStorage.length > 0) {
        const entries = javaScriptLiteral(state.localStorage);
        await this.waitForPasskeyBrowserStage(contents, () => contents.executeJavaScript(`(() => {
          if (location.origin !== ${JSON.stringify(CHATGPT_ORIGIN)}) {
            throw new Error("Passkey storage import reached an unexpected origin");
          }
          for (const entry of ${entries}) localStorage.setItem(entry.name, entry.value);
        })()`, true), "storage verification");
        await this.waitForPasskeyBrowserStage(contents, () => contents.loadURL(TEMPORARY_CHAT_URL), "page load");
      }
      result = await this.waitForAuthenticated(120_000);
      await this.runSessionInspection(false);
      this.activateHomeSurface();
      this.show();
      this.logger.info("browser.passkey_login_imported");
    } catch (caught) {
      error = caught;
    }

    if (error && sessionMutated) {
      try {
        await this.resetFailedPasskeyLogin();
        sessionDiscarded = true;
      } catch (cleanupError) {
        error = combinedError(error, "clearing the partial passkey session failed", cleanupError);
      }
    }
    try {
      await transfer.cleanup();
    } catch (cleanupError) {
      error = error
        ? combinedError(error, "removing temporary passkey state failed", cleanupError)
        : new Error(`Removing temporary passkey state failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
    }
    if (error && sessionMutated && !sessionDiscarded) {
      try {
        await this.resetFailedPasskeyLogin();
        sessionDiscarded = true;
      } catch (cleanupError) {
        error = combinedError(error, "retrying partial passkey session cleanup failed", cleanupError);
      }
    }
    if (error) throw error;
    if (!result?.authenticated) throw new Error("Passkey sign-in completed without an authenticated Launcher session");
    return this.snapshot();
  }

  async logout() {
    requireAutomaticBrowserInspection(this, "Automated ChatGPT logout verification");
    return await this.withManualOperation("ChatGPT logout", async () => {
      if (this.authView) this.closeAuthView(this.authView, true, false);
      const contents = this.view.webContents;
      await contents.session.clearStorageData();
      this.setState({
        authenticated: false,
        loading: true,
        message: "Signing out of ChatGPT",
        status: "loading",
      });
      await contents.loadURL(TEMPORARY_CHAT_URL);
      const browser = await this.probeAuthentication();
      if (browser.authenticated) {
        throw new Error("ChatGPT session remained authenticated after local session data was cleared");
      }
      this.activateHomeSurface();
      this.show();
      this.logger.info("browser.logout_completed");
      return this.snapshot();
    });
  }

  refreshAuthentication() {
    requireAutomaticBrowserInspection(this, "ChatGPT authentication refresh");
    if (this.sessionRefreshOperation) return this.sessionRefreshOperation;
    const operation = this.withManualOperation("session refresh", async () => {
      this.setState({ status: "loading", message: "Checking saved ChatGPT session" });
      if (this.view.webContents.getURL() === IDLE_BROWSER_URL) {
        await this.view.webContents.loadURL(TEMPORARY_CHAT_URL);
      }
      const state = await this.checkAuthentication();
      if (state.authenticated) {
        this.setState({ status: "ready", message: "ChatGPT is ready" });
      }
      return this.snapshot();
    });
    let tracked;
    tracked = operation.finally(() => {
      if (this.sessionRefreshOperation === tracked) this.sessionRefreshOperation = null;
    });
    this.sessionRefreshOperation = tracked;
    return tracked;
  }

  cancelAuthenticationCheck() {
    clearTimeout(this.authenticationEventTimer);
    this.authenticationEventTimer = null;
    const token = this.authenticationCheckToken;
    if (token) {
      token.cancelled = true;
      clearTimeout(token.timer);
      token.resume?.();
      this.authenticationCheckToken = null;
      this.authenticationCheck = null;
    }
    this.authenticationProbeLifetime?.invalidate("ChatGPT authentication check was cancelled");
    if (this.state?.authenticationStatus === "checking") {
      this.setState({ authenticationStatus: "unknown", authenticationMessage: "", authenticated: false });
    }
  }

  queueAuthenticationCheck() {
    if (browserInteractionModeFor(this) !== "automatic" || this.authenticationHostDestroyed) return;
    clearTimeout(this.authenticationEventTimer);
    this.authenticationEventTimer = setTimeout(() => {
      this.authenticationEventTimer = null;
      void this.checkAuthentication().catch(error => this.logger.error("browser.session_refresh_failed", { message: String(error) }));
    }, 250);
  }

  checkAuthentication() {
    requireAutomaticBrowserInspection(this, "ChatGPT session inspection");
    if (this.authenticationCheck) return this.authenticationCheck;
    const view = this.view;
    const safe = () => !this.authenticationHostDestroyed && this.view === view && view?.webContents && !view.webContents.isDestroyed()
      && browserInteractionModeFor(this) === "automatic" && !this.activeTraceId
      && (!this.manualOperation || ["session refresh", "ChatGPT login"].includes(this.manualOperation));
    if (!safe()) return Promise.resolve(this.snapshot());
    const token = { cancelled: false, timer: null, resume: null };
    this.authenticationCheckToken = token;
    const current = () => !token.cancelled && this.authenticationCheckToken === token && safe();
    const operation = Promise.resolve().then(async () => {
      for (let attempt = 0; attempt < 3 && current(); attempt += 1) {
        this.setState({ authenticationStatus: "checking", authenticationMessage: "" });
        const result = await this.probeAuthentication();
        if (!current()) return this.snapshot();
        if (!result.authenticationInterrupted && (result.authenticated || result.status !== "loading")) {
          const authenticationStatus = result.authenticated ? "authenticated" : result.status === "error" ? "error" : "signed-out";
          this.setState({ authenticationStatus, authenticationMessage: authenticationStatus === "error" ? result.message : "" });
          if (authenticationStatus === "error") this.logger.error("browser.session_refresh_failed", { message: result.message, attempts: attempt + 1 });
          return this.snapshot();
        }
        if (attempt < 2) await new Promise(resolve => {
          token.resume = resolve;
          token.timer = setTimeout(resolve, 300);
        });
      }
      if (current()) {
        this.logger.error("browser.session_refresh_failed", { reason: "navigation_interrupted", attempts: 3 });
        const message = "ChatGPT sign-in verification was interrupted. Wait for the page to finish loading and retry.";
        this.setState({ authenticated: false, authenticationStatus: "error", authenticationMessage: message, status: "error", message });
      }
      return this.snapshot();
    }).catch(error => {
      if (current()) {
        const message = error instanceof Error ? error.message : String(error);
        this.setState({ authenticated: false, authenticationStatus: "error", authenticationMessage: message, status: "error", message });
        this.logger.error("browser.session_refresh_failed", { message });
      }
      return this.snapshot();
    });
    const tracked = operation.then(() => {
      // A renderer loss or newly active task can make current() false mid-probe.
      // Settle only our own pending UI state; never overwrite a newer check.
      if (this.authenticationCheckToken === token && this.state.authenticationStatus === "checking") {
        const unavailable = !view?.webContents || view.webContents.isDestroyed();
        this.setState({ authenticated: false, authenticationStatus: unavailable ? "error" : "unknown",
          authenticationMessage: unavailable ? "ChatGPT browser closed during sign-in verification. Open the browser and retry." : "" });
      }
      return this.snapshot();
    }).finally(() => {
      clearTimeout(token.timer);
      if (this.authenticationCheckToken === token) {
        this.authenticationCheckToken = null;
        this.authenticationCheck = null;
      }
    });
    this.authenticationCheck = tracked;
    return tracked;
  }

  async probeAuthentication() {
    requireAutomaticBrowserInspection(this, "ChatGPT authentication probe");
    if (this.authenticationProbe) return this.authenticationProbe;
    const lifetime = new AuthenticationProbeLifetime(this);
    this.authenticationProbeLifetime = lifetime;
    // did-finish-load and the login polling loop can arrive together. Only one probe may
    // navigate the shared primary surface; overlapping loadURL calls abort one another.
    const operation = Promise.resolve().then(async () => {
      lifetime.assertCurrent();
      const contents = lifetime.view.webContents;
      let url = contents.getURL();
      if (url === IDLE_BROWSER_URL) {
        this.setState({
          status: this.state.authenticated ? "ready" : "signed-out",
          message: this.state.authenticated ? "No active task" : "Sign in to ChatGPT",
          url,
        });
        return this.snapshot();
      }
      if (!url.startsWith(CHATGPT_ORIGIN)) {
        this.setState({ status: "signed-out", message: "Sign in to ChatGPT", authenticated: false, url });
        return this.snapshot();
      }
      const probe = (contents) => lifetime.wait(() => contents.executeJavaScript(`(async () => {
        const expectedUrl = new URL(${JSON.stringify(TEMPORARY_CHAT_URL)});
        const readSurface = () => {
          const composer = ${visibleElementScript(COMPOSER_SELECTOR)};
          const actualUrl = new URL(location.href);
          return {
            url: actualUrl.href,
            composer: Boolean(composer),
            temporary: actualUrl.origin === expectedUrl.origin
              && actualUrl.pathname === expectedUrl.pathname
              && actualUrl.searchParams.get("temporary-chat") === "true",
            readyState: document.readyState,
          };
        };
        const initialSurface = readSurface();
        let sessionAuthenticated = false;
        let sessionAccountKey = null;
        let sessionCheckError = null;
        if (new URL(initialSurface.url).origin === expectedUrl.origin) {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), ${CHATGPT_AUTH_SESSION_TIMEOUT_MS});
          let responseReceived = false;
          try {
            const response = await fetch("/api/auth/session", {
              credentials: "include",
              cache: "no-store",
              headers: { accept: "application/json" },
              signal: controller.signal,
            });
            responseReceived = true;
            const responseUrl = new URL(response.url);
            let payload = null;
            if (responseUrl.origin !== expectedUrl.origin || responseUrl.pathname !== "/api/auth/session") {
              sessionCheckError = "ChatGPT session verification received an unexpected response. Check your connection and retry.";
            } else if (response.status !== 401) {
              if (!response.ok) {
                sessionCheckError = "ChatGPT session verification failed (HTTP " + response.status + "). Check your connection and retry.";
              } else if (!response.headers.get("content-type")?.includes("application/json")) {
                sessionCheckError = "ChatGPT session verification received an unexpected response. Check your connection and retry.";
              } else {
                payload = await response.json();
                if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
                  sessionCheckError = "ChatGPT session verification received an invalid response. Retry after the page finishes loading.";
                }
              }
            }
            const user = payload?.user && typeof payload.user === "object" && !Array.isArray(payload.user)
              ? payload.user
              : null;
            const sessionHasUser = user !== null && Object.keys(user).length > 0;
            const sessionHasNoError = payload?.error === undefined || payload.error === null || payload.error === "";
            const sessionExpiryIsValid = payload?.expires === undefined || payload.expires === null
              ? true
              : typeof payload.expires === "string"
                && Number.isFinite(Date.parse(payload.expires))
                && Date.parse(payload.expires) > Date.now();
            sessionAuthenticated = sessionHasUser
              && sessionHasNoError
              && sessionExpiryIsValid;
            if (sessionAuthenticated && typeof user.id === "string" && user.id) {
              const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(user.id));
              sessionAccountKey = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
            }
          } catch {
            sessionCheckError = controller.signal.aborted
              ? "ChatGPT session verification timed out. Check your network or proxy and retry."
              : responseReceived
                ? "ChatGPT session verification received an invalid response. Retry after the page finishes loading."
                : "ChatGPT session verification failed. Check your network or proxy and retry.";
          }
          finally { clearTimeout(timeout); }
        }
        return { ...readSurface(), sessionAuthenticated, sessionCheckError, sessionAccountKey };
      })()`, true).catch(() => ({
        url: "",
        composer: false,
        temporary: false,
        sessionAuthenticated: false,
        sessionCheckError: "ChatGPT session verification could not inspect the browser. Retry after the page finishes loading.",
        readyState: "unknown",
      })), CHATGPT_AUTH_PROBE_TIMEOUT_MS,
      "ChatGPT session verification timed out. Check your network or proxy and retry.");
      let result = await probe(contents);
      lifetime.assertCurrent();
      if (!(result.composer && result.temporary && result.sessionAuthenticated)
        && this.authView
        && !this.authView.webContents.isDestroyed()) {
        const authResult = await probe(lifetime.authView.webContents);
        lifetime.assertCurrent();
        if (authResult.sessionAuthenticated) {
          lifetime.closeAuthView();
          await lifetime.navigateHome();
          lifetime.assertCurrent();
          url = contents.getURL();
          result = await probe(contents);
          lifetime.assertCurrent();
        }
      }
      if (this.manualOperation === "ChatGPT login"
        && result.sessionAuthenticated
        && !result.temporary
        && !this.view.webContents.isDestroyed()) {
        await lifetime.navigateHome();
        lifetime.assertCurrent();
        url = contents.getURL();
        result = await probe(contents);
        lifetime.assertCurrent();
      }
      // Authentication comes from the verified session endpoint. Composer hydration,
      // visibility and the current conversation URL are separate readiness checks.
      if (result.sessionAuthenticated) {
        if (this.authView && !this.authView.webContents.isDestroyed()) {
          lifetime.closeAuthView();
        }
        const wasAuthenticated = this.state.authenticated;
        if (result.sessionAccountKey && result.sessionAccountKey !== this.authenticatedAccountKey) {
          if (this.authenticatedAccountKey) this.setState({ sessionEpoch: randomBytes(16).toString("hex") });
          this.authenticatedAccountKey = result.sessionAccountKey;
        }
        const availability = this.activeTraceId
          ? { status: "running", message: "ChatGPT is working" }
          : this.manualOperation
            ? {}
            : { status: "ready", message: "ChatGPT is ready" };
        this.setState({ ...availability, authenticated: true, url: result.url });
        if (!wasAuthenticated) this.logger.info("browser.authenticated", { url: result.url });
      } else if (result.sessionCheckError) {
        this.setState({ status: "error", message: result.sessionCheckError, authenticated: false, url: result.url || url });
      } else {
        const loaded = result.readyState === "complete";
        this.setState({
          status: loaded ? "signed-out" : "loading",
          message: loaded ? "Sign in to ChatGPT" : "Waiting for ChatGPT",
          authenticated: false,
          url: result.url || url,
        });
      }
      return this.snapshot();
    }).catch(error => {
      if (!lifetime.error) throw error;
      // Invalidation must neither overwrite newer state nor return cached authentication
      // as proof for this document. Polling may inspect the new document on its next pass.
      return { ...this.snapshot(), authenticated: false,
        authenticationInterrupted: /interrupted by navigation/.test(lifetime.error.message) };
    });
    const tracked = operation.finally(() => {
      lifetime.dispose();
    });
    this.authenticationProbe = tracked;
    return tracked;
  }

  async waitForAuthenticated(timeoutMs = 180_000) {
    const deadline = Date.now() + timeoutMs;
    const timeoutError = () => new Error("ChatGPT login was not completed before the timeout");
    while (Date.now() < deadline) {
      if (this.authNavigationError) {
        const error = this.authNavigationError;
        this.authNavigationError = null;
        throw error;
      }
      const probe = this.probeAuthentication();
      const lifetime = this.authenticationProbeLifetime;
      let timer;
      let state;
      try {
        state = await Promise.race([probe, new Promise((_resolve, reject) => {
          timer = setTimeout(() => {
            lifetime?.invalidate("ChatGPT authentication wait timed out");
            reject(timeoutError());
          }, Math.max(0, deadline - Date.now()));
        })]);
      } finally {
        clearTimeout(timer);
      }
      if (Date.now() >= deadline) {
        lifetime?.invalidate("ChatGPT authentication wait timed out");
        throw timeoutError();
      }
      if (state.authenticated) return state;
      await sleep(Math.min(750, Math.max(0, deadline - Date.now())));
    }
    throw timeoutError();
  }

  async smokeTest(onCheck) {
    requireAutomaticBrowserInspection(this, "ChatGPT browser smoke test");
    return await this.withManualOperation("browser smoke test", () => this.runSmokeTest(onCheck));
  }

  connectorName() {
    if (typeof this.getConnectorName !== "function") {
      throw new Error("Browser host connector-name resolver is unavailable");
    }
    return validateConnectorName(this.getConnectorName());
  }

  async runSmokeTest(onCheck) {
    requireAutomaticBrowserInspection(this, "ChatGPT browser smoke test");
    const connectorName = this.connectorName();
    this.show();
    await this.waitForSurfaceReady();
    this.setState({ status: "testing", message: "Running browser smoke test" });
    this.logger.info("smoke.started");
    let result;
    const paused = this.getQueueStatus?.()?.pausedReason;
    let connected = false;
    try {
      result = await this.runBrowserHelperOperation({
        helper: this.helper,
        descriptorPath: this.descriptorPath,
        appName: connectorName,
        operation: "smoke",
        payload: { skipSend: Boolean(paused) },
        onCheck: phase => {
          if (phase === "connection") {
            connected = true;
            this.setState({ status: "testing", authenticated: true, message: "Browser connection verified" });
          }
          onCheck?.(phase);
        },
        logger: this.logger,
        onStarted: ({ id, pid }) => {
          if (!Number.isSafeInteger(pid) || pid < 1 || !/^smoke-[a-f0-9]{24}$/.test(id)) {
            throw new Error("Browser smoke helper ownership is invalid");
          }
          this.smokeTurnOwner = { traceId: id, helperPid: pid };
        },
      });
    } catch (error) {
      if (!connected && browserFailureKind(error) === "failed") {
        this.setState({ status: "error", message: error.message });
      }
      throw error;
    } finally {
      this.smokeTurnOwner = null;
    }
    const evidence = result?.value;
    if (paused && connected && evidence?.sendSkipped === true) {
      this.setState({ status: "ready", authenticated: true, message: "Browser connected; send verification blocked by queue" });
      throw Object.assign(new Error("Send verification was not run. Review the task queue and resume dispatch."), {
        code: `queue_blocked_${paused}`, status: 503, errorType: "server_error", retryable: false,
      });
    }
    if (!connected || !evidence
      || typeof evidence.effort !== "string"
      || !evidence.effort
      || evidence.response !== "WEB2HARNESS READY") {
      throw new Error("Browser helper returned invalid smoke-test evidence");
    }
    this.logger.info("smoke.completed", { effort: evidence.effort, responseChars: evidence.response.length });
    this.setState({ status: "ready", message: "Smoke test passed", authenticated: true });
    return { ok: true, ...evidence };
  }

  async verifyConnector(appName) {
    requireAutomaticBrowserInspection(this, "ChatGPT connector verification");
    return await this.withManualOperation("connector verification", () => this.runConnectorVerification(appName));
  }

  async runConnectorVerification(appName) {
    requireAutomaticBrowserInspection(this, "ChatGPT connector verification");
    const connectorName = validateConnectorName(appName);
    this.setState({ status: "testing", message: "Checking ChatGPT connector" });
    const useSavedChats = this.getUseSavedChats?.() === true;
    await this.refreshChatGptHomeDocument({ useSavedChats });
    try {
      const result = await this.verifyConnectorWithBrowserHelper({
        helper: this.helper,
        descriptorPath: this.descriptorPath,
        appName: connectorName,
        useSavedChats,
        logger: this.logger,
      });
      this.logger.info("connector.verified", { appName: connectorName });
      this.setState({ status: "ready", message: "ChatGPT connector is available", authenticated: true });
      return result;
    } catch (error) {
      this.logger.error("connector.verification_failed", {
        appName: connectorName,
        ...(error && typeof error.operationId === "string" ? { traceId: error.operationId } : {}),
        errorName: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async inspectSession(detectCapabilities = false, options = {}) {
    requireAutomaticBrowserInspection(this, "ChatGPT session and capability inspection");
    if (this.manualOperation === INTERACTION_MODE_CHANGE_OPERATION) {
      return await this.runSessionInspection(detectCapabilities, options);
    }
    options.onStage?.("connection");
    return await this.withManualOperation("session inspection", () => this.runSessionInspection(detectCapabilities, options));
  }

  async runSessionInspection(detectCapabilities = false, options = {}) {
    requireAutomaticBrowserInspection(this, "ChatGPT session and capability inspection");
    const connectorName = this.connectorName();
    const initialUrl = this.view.webContents.getURL();
    const startedIdle = initialUrl === IDLE_BROWSER_URL;
    if (options.abortSignal?.aborted) throw new DOMException("Session inspection aborted", "AbortError");
    if (detectCapabilities) {
      await this.refreshChatGptHomeDocument(options);
    }
    const result = await this.runBrowserHelperOperation({
      helper: this.helper,
      descriptorPath: this.descriptorPath,
      appName: connectorName,
      operation: "inspect",
      payload: { detectCapabilities },
      logger: this.logger,
      onStage: options.onStage,
      abortSignal: options.abortSignal,
    });
    const inspected = result?.value;
    if (!inspected || inspected.authenticated !== true || inspected.temporary !== true || typeof inspected.url !== "string") {
      throw new Error("Browser helper returned invalid ChatGPT session evidence");
    }
    if (detectCapabilities
      && (typeof inspected.solAvailable !== "boolean" || typeof inspected.extraHighAvailable !== "boolean" || typeof inspected.proAvailable !== "boolean")) {
      throw new Error("Browser helper returned incomplete ChatGPT capability evidence");
    }
    if (detectCapabilities && (inspected.proAvailable || inspected.extraHighAvailable) && !inspected.solAvailable) {
      throw new Error("Browser helper returned contradictory ChatGPT capability evidence");
    }
    if (startedIdle) {
      options.onStage?.("page-load");
      await this.returnToIdle();
    }
    return inspected;
  }

  async inspectLimitsPlan() {
    requireAutomaticBrowserInspection(this, "Limits plan detection");
    return this.withManualOperation("Limits plan detection", async () => {
      const result = await this.runBrowserHelperOperation({
        helper: this.helper,
        descriptorPath: this.descriptorPath,
        appName: this.connectorName(),
        operation: "limits",
        logger: this.logger,
      });
      const plan = result?.value;
      if (!plan || !/^[a-f0-9]{64}$/.test(plan.accountKey)
        || !["pro_100", "pro_200", "unsupported"].includes(plan.plan)) {
        throw new Error("Browser helper returned invalid Limits plan evidence");
      }
      return plan;
    });
  }

  async withManualOperation(name, action) {
    await this.ready();
    if ([...this.turnTabs.values()].some(automaticTabBusy)) {
      this.rejectProtectedInput("operation");
    }
    if (["ChatGPT logout", "ChatGPT login", "ChatGPT passkey login"].includes(name)
      && [...this.turnTabs.values()].some(tab => tab.interactionMode !== "manual")) {
      this.rejectProtectedInput("account");
    }
    if (this.activeTraceId) {
      throw new Error(`ChatGPT browser is running Codex turn ${this.activeTraceId}`);
    }
    if (this.manualOperation) {
      throw new Error(`ChatGPT browser is already busy with ${this.manualOperation}`);
    }
    this.manualOperation = name;
    const prior = { status: this.state.status, message: this.state.message };
    this.resetInputOverride();
    this.activateHomeSurface();
    const contents = this.view?.webContents;
    if (contents && !contents.isDestroyed()) contents.setBackgroundThrottling(false);
    try {
      return await action();
    } catch (error) {
      // Operation failure is not browser-health evidence. Navigation/authentication
      // observers and explicit connection checks own genuine health transitions.
      this.setState({ ...(this.state.status === "testing" ? prior : {}),
        lastOperation: { name, status: browserFailureKind(error), error: browserOperationError(error) } });
      throw error;
    } finally {
      if (contents && !contents.isDestroyed()) contents.setBackgroundThrottling(true);
      this.manualOperation = null;
      this.syncInputProtection();
      this.publishState?.(this.snapshot());
    }
  }

  writeDescriptor() {
    const surfaceTargets = {};
    if (browserInteractionModeFor(this) === "automatic") {
      const surfaces = [[this.surfaceId, this.view?.webContents],
        ...[...this.turnTabs.values()].filter(tab => tab.interactionMode === "automatic")
          .map(tab => [tab.surfaceId, tab.view.webContents])];
      for (const [surfaceId, contents] of surfaces) {
        if (!contents || contents.isDestroyed()) continue;
        if (Object.hasOwn(surfaceTargets, surfaceId)) throw new Error("Browser surface ownership is duplicated");
        surfaceTargets[surfaceId] = contents.getOrCreateDevToolsTargetId();
      }
    }
    const descriptor = {
      version: 3,
      kind: "web2harness-launcher",
      profile: this.profile,
      pid: process.pid,
      endpoint: `http://127.0.0.1:${this.cdpPort}`,
      control: this.control,
      helper: this.helper,
      partition: this.partition,
      idleUrl: IDLE_BROWSER_URL,
      surfaceId: this.surfaceId,
      surfaceTargets,
      runtimeParameters: runtimeParametersFor(this),
      language: this.getLanguage?.() === "zh-CN" ? "zh-CN" : "en",
      createdAt: new Date().toISOString(),
    };
    writePrivateFileAtomic(this.descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);
  }

  async persistSession() {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) return;
    const browserSession = contents.session;
    browserSession.flushStorageData();
    await browserSession.cookies.flushStore();
  }

  destroy() {
    this.authenticationHostDestroyed = true;
    this.inputGuard?.destroy();
    this.cancelAuthenticationCheck();
    this.authenticationProbeLifetime?.invalidate("ChatGPT authentication probe host was destroyed");
    try {
      const current = JSON.parse(fs.readFileSync(this.descriptorPath, "utf8"));
      if (current.pid === process.pid) fs.rmSync(this.descriptorPath, { force: true });
    } catch {}
    for (const [contents, handler] of this.shellZoomShortcutBindings) {
      if (!contents.isDestroyed()) contents.off("before-input-event", handler);
    }
    this.shellZoomShortcutBindings.clear();
    for (const event of WINDOW_VISIBILITY_EVENTS) {
      this.window.off(event, this.windowVisibilityListener);
    }
    this.closeAuthView(this.authView, true);
    this.clearHomeNavigationTimeout();
    if (this.turnLeaseSweep) clearInterval(this.turnLeaseSweep);
    if (this.resumeListener && powerMonitor && typeof powerMonitor.removeListener === "function") {
      powerMonitor.removeListener("resume", this.resumeListener);
      this.resumeListener = null;
    }
    if (this.powerSaveBlockerId !== null && powerSaveBlocker && typeof powerSaveBlocker.stop === "function") {
      powerSaveBlocker.stop(this.powerSaveBlockerId);
      this.powerSaveBlockerId = null;
    }
    for (const tab of this.turnTabs.values()) {
      if (tab.interactionMode === "manual") {
        if (tab.manualDeadlineTimer) clearTimeout(tab.manualDeadlineTimer);
        tab.prompt = null;
        tab.promptDigest = null;
        for (const resolve of tab.manualWaiters || []) resolve({ status: "cancelled" });
        tab.manualWaiters?.clear();
        for (const resolve of tab.manualTerminalWaiters || []) resolve({ status: "cancelled" });
        tab.manualTerminalWaiters?.clear();
      }
      try { this.window.contentView.removeChildView(tab.view); } catch {}
      // Electron releases view.webContents after the contents have been closed.
      const contents = tab.view.webContents;
      if (contents && !contents.isDestroyed()) contents.close();
    }
    this.turnTabs.clear();
    const contents = this.view?.webContents;
    if (contents && !contents.isDestroyed()) contents.close();
  }
}

module.exports = {
  allowedAuthUrl,
  BrowserHost,
  BrowserTurnCancelledError,
  CHATGPT_VIEWPORT_CSS,
  IDLE_BROWSER_URL,
  isChatGptCloudflareChallengeResponse,
  isTemporaryChatUrl,
  loadCommittedBrowserSurface,
  MANUAL_SUBMIT_TIMEOUT_MS,
  MANUAL_COMPACTION_SUBMIT_TIMEOUT_MS,
  navigationErrorForLog,
  navigationOriginForLog,
  TEMPORARY_CHAT_URL,
};
