import type { ChatGptWebAccountCapabilities } from "../../src/models/chatgpt-web-models";
import languages from "../electron/languages.json";
import type { LimitsSnapshot } from "./features/limits/limits-types";
import type { RequestSchedulingSettings, QueueSnapshot, QueueQuery, QueuePage } from "../shared/request-scheduler.cjs";
import type { RuntimeParameters, RuntimeParameterSources, RuntimeParameterEdits } from "../shared/runtime-parameters.cjs";
import type { ContextBudget } from "../shared/context-budget-values";
export type { ContextBudget } from "../shared/context-budget-values";
import type { BrowserSurfaceActiveRequest, BrowserSurfaceActiveResult } from "../shared/browser-surface-ipc.cjs";
export type { RequestSchedulingSettings, QueueSnapshot, QueueQuery, QueuePage, QueueRecord } from "../shared/request-scheduler.cjs";
export interface RequestQueueStatus {
  status: "ready" | "stopped";
  currentMcpScope: string | null;
  settings: RequestSchedulingSettings;
  savedRevision: number;
  scheduler: (QueueSnapshot & { groups: string[] }) | null;
}

export type Language = keyof typeof languages;
export type LauncherProfile = "production" | "development";
export type BrowserInteractionMode = "automatic" | "manual";
export type Surface = "browser" | "setup" | "mcp" | "activity" | "limits" | "settings";
export type BrowserCheckStatus = "not_run" | "running" | "passed" | "blocked" | "failed" | "cancelled";
export interface BrowserCheck {
  id?: string;
  status: BrowserCheckStatus;
  version: string;
  startedAt?: number;
  finishedAt?: number;
  connection: BrowserCheckStatus;
  dispatch: BrowserCheckStatus;
  error?: { message: string; code?: string; diagnosticRef?: string; cleanupMessage?: string };
}

export interface LauncherState {
  version: 1;
  pendingSettings?: import("../shared/pending-settings.cjs").PendingSettings;
  requestScheduling: RequestSchedulingSettings;
  requestSchedulingRevision: number;
  runtimeParameters: RuntimeParameters;
  runtimeParameterSources: RuntimeParameterSources;
  language: Language | null;
  onboardingComplete: boolean;
  githubOpened: boolean;
  autoStart: boolean;
  keepRunningOnClose: boolean;
  showBrowserDuringTurns: boolean;
  browserInteractionMode: BrowserInteractionMode;
  contextPreferenceSources?: { files: "default" | "user"; budget: "default" | "user" };
  experimentalContextFiles: boolean;
  experimentalContextTripleBudget: boolean;
  contextBudget: ContextBudget;
  contextWindows?: import("../shared/context-budgets.cjs").ContextWindows;
  contextWindowSources?: import("../shared/context-budgets.cjs").ContextWindowSources;
  experimentalSkillAttachments: boolean;
  experimentalFreshConversationPerTurn: boolean;
  useSavedChats: boolean;
  zeroRiskProEnabled: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  logPageSize: number;
  browserSmokePassed?: boolean;
  browserSmokeVersion?: string | null;
  browserCheck?: BrowserCheck;
  lastBrowserCheckSuccess?: { at: number; version: string };
  coreSetupComplete?: boolean;
  codexCatalogVerified?: boolean;
  mcpSetupComplete?: boolean;
  mcpRuntimeInstalled?: boolean;
  codexRestartRequired?: boolean;
  mcpGuideStep: number;
  sessionRefreshReminderAt: string | null;
}

export interface BrowserState {
  status: "idle" | "loading" | "signed-out" | "ready" | "testing" | "running" | "error";
  message: string;
  url: string;
  title: string;
  authenticated: boolean;
  sessionEpoch?: string;
  authenticationStatus?: "unknown" | "checking" | "authenticated" | "signed-out" | "error";
  authenticationMessage?: string;
  visible: boolean;
  surfaceActive: boolean;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  activeTabId: string;
  maxTabs: number;
  tabs: BrowserTabState[];
  inputLocked?: boolean;
  inputLockReason?: "running" | "waiting-tools" | "stopping" | "retained" | "checking" | "failed-answer" | "protected" | "sign-in" | "manual" | null;
  automationBusy?: boolean;
  zoomLocked?: boolean;
  canOverrideInput?: boolean;
  inputOverrideActive?: boolean;
}

export interface BrowserTabState {
  id: string;
  traceId: string | null;
  title: string;
  status: "idle" | "loading" | "signed-out" | "ready" | "testing" | "running" | "error" | "aborted";
  loading: boolean;
  active: boolean;
  closable: boolean;
  inputLocked?: boolean;
  awaitingToolResults?: boolean;
  stopping?: boolean;
  canStop?: boolean;
  interactionMode?: BrowserInteractionMode;
  manualState?: "awaiting-finish" | "awaiting-user" | "sent" | "running" | "completed" | "timed-out" | "cancelled" | "failed";
  manualDeadlineAt?: string;
  canCopyPrompt?: boolean;
  failureReviewUntil?: string;
  canConfirmSent?: boolean;
}

export interface LogRecord {
  schemaVersion?: number;
  eventId?: string;
  component?: string;
  id?: string;
  source?: string;
  at: string;
  level: "debug" | "info" | "warning" | "error";
  event: string;
  detail: Record<string, unknown>;
}

export interface DoctorCheck {
  id: string;
  status: "ok" | "warning" | "error";
  message: string;
  detail?: string;
}

export interface DoctorReport {
  ok: boolean;
  mode?: "browser-only" | "native-tools" | "mcp-bridge";
  checks: DoctorCheck[];
}

export interface OperationState {
  name: string;
  status: "running" | "completed" | "failed";
  message: string;
}

export type UpdateState = { lastCheckedAt?: string; downloadedBytes?: number; totalBytes?: number } & (
  | { status: "disabled" | "idle" | "checking" | "up-to-date" }
  | { status: "available" | "downloading" | "installing"; version: string }
  | { status: "error"; message: string });

export interface StartupState {
  status: "preparing" | "ready" | "failed";
  stage: string;
  elapsedMs: number;
  completedFiles?: number;
  totalFiles?: number;
  reason?: string;
  message?: string;
}

export interface ShutdownState {
  status: "idle" | "stopping" | "failed" | "forcing" | "exited";
  stage: string;
  admissionClosed: boolean;
  message?: string;
}

export interface DiagnosticRange {
  range: "all" | "24h" | "custom";
  start?: string;
  end?: string;
  timeZone?: string;
}
export interface LogQuery {
    pageSize?: number;
  correlation?: { field: "traceId" | "requestId"; value: string };
  level?: string;
  source?: string;
  search?: string;
    cursor?: string;
  before?: string;
}
export interface LogPage {
    pageSize?: number;
  records: LogRecord[];
  total: number;
  available: { start: string | null; end: string | null };
    partial: boolean;
    offset?: number;
    cursor?: string;
    nextCursor?: string | null;
    previousCursor?: string | null;
    pageBytes?: number;
    expired?: boolean;
    superseded?: boolean;
}
export interface DiagnosticExport {
  path: string;
  partial: boolean;
  recordCount: number;
}

export interface LauncherSnapshot {
  startup: StartupState;
  shutdown?: ShutdownState;
  profile: LauncherProfile;
  profilePaths: {
    coreHome: string;
    codexHome: string;
    userData: string;
  };
  state: LauncherState;
  browser: BrowserState | null;
  connectorName: string;
  connectorNames: Record<BrowserInteractionMode, string>;
  mcpCredentialsConfigured: boolean;
  logs: LogRecord[];
  urls: {
    github: string;
    documentation: string;
    documentationZhCN: string;
    license: string;
    connectors: string;
    tunnels: string;
    keys: string;
  };
  platform: string;
  packaged: boolean;
  version: string;
  smokePassed: boolean;
  operation: OperationState | null;
  update: UpdateState;
}

export interface WorkspaceStatus {
  configured: boolean;
  mode: "native-tools" | "mcp-bridge" | "browser-only" | null;
  interactionMode: BrowserInteractionMode;
  runtimeStatus: string;
  capabilities: ChatGptWebAccountCapabilities | null;
  credentials: Record<BrowserInteractionMode, boolean>;
}

export interface QueueSaveResult {
  state: LauncherState; persistedRevision: number; appliedRevision: number | null;
  applyState: "applied" | "pending-start" | "pending-activation" | "apply-failed";
}
/** Context and conversation settings saved on the runtime parameters page. */
export interface RuntimePreferences {
  experimentalContextFiles?: boolean;
  contextBudget?: ContextBudget;
  experimentalFreshConversationPerTurn?: boolean;
  useSavedChats?: boolean;
}
export interface LauncherApi {
  quit(): Promise<{ ok: boolean; message?: string }>;
  forceQuit(): Promise<{ ok: boolean; message?: string }>;
  onShutdownState(listener: (state: ShutdownState) => void): () => void;
  queueStatus(): Promise<RequestQueueStatus>;
  queryQueue(query?: QueueQuery & { snapshotId?: string }): Promise<QueuePage & { snapshotId: string }>;
  saveQueueSettings(settings: RequestSchedulingSettings, expectedRevision: number, parameters?: RuntimeParameters, parameterEdits?: RuntimeParameterEdits): Promise<QueueSaveResult>;
  /** Saves scheduling, runtime parameters and context/conversation settings with one setup run. */
  saveRuntimeSettings(preferences: RuntimePreferences, settings: RequestSchedulingSettings, expectedRevision: number,
    parameters?: RuntimeParameters, parameterEdits?: RuntimeParameterEdits): Promise<QueueSaveResult>;
  controlQueue(action: "pause" | "resume" | "recover" | "cancel" | "cancel-waiting" | "cancel-all", id?: string, recoveryToken?: string): Promise<QueueSnapshot>;
  licenseStatus(): Promise<import("../../src/licensing/schema").LicenseStatus>;
  importLicense(code: string): Promise<import("../../src/licensing/schema").LicenseStatus>;
  retryStartup(): Promise<void>;
  onStartupState(listener: (state: StartupState) => void): () => void;
  workspaceStatus(): Promise<WorkspaceStatus>;
  chooseRuntimeKeyFile(): Promise<string | null>;
  snapshot(): Promise<LauncherSnapshot>;
  getLimits(): Promise<LimitsSnapshot>;
  setupLimits(): Promise<LimitsSnapshot>;
  setLanguage(language: Language): Promise<LauncherState>;
  completeOnboarding(language: Language, browserInteractionMode: BrowserInteractionMode): Promise<LauncherState>;
  openExternal(url: string): Promise<boolean>;
  setBrowserBounds(bounds: { x: number; y: number; width: number; height: number }): Promise<boolean>;
  setBrowserSurfaceActive(active: BrowserSurfaceActiveRequest): Promise<BrowserSurfaceActiveResult<BrowserState>>;
  showBrowser(): Promise<BrowserState>;
  hideBrowser(): Promise<BrowserState>;
  navigateBrowser(action: "back" | "forward" | "reload"): Promise<BrowserState>;
  zoomBrowser(action: "in" | "out" | "reset"): Promise<BrowserState>;
  selectBrowserTab(tabId: string): Promise<BrowserState>;
  closeBrowserTab(tabId: string): Promise<BrowserState>;
  stopBrowserTab(tabId: string): Promise<BrowserState>;
  setBrowserInputOverride(tabId: string, allowed: boolean): Promise<BrowserState>;
  copyManualPrompt(tabId: string): Promise<BrowserState>;
  copyFailedAnswer(tabId: string): Promise<BrowserState>;
  confirmManualSent(tabId: string): Promise<BrowserState>;
  checkAuthentication(): Promise<BrowserState>;
  openLogin(): Promise<BrowserState>;
  openPasskeyLogin(): Promise<BrowserState>;
  continuePasskeyLogin(): Promise<boolean>;
  logoutChatGpt(): Promise<{ browser: BrowserState; state: LauncherState }>;
  dismissSessionReminder(): Promise<LauncherState>;
  smokeTest(): Promise<{ ok: boolean; effort?: string; response?: string; check?: BrowserCheck }>;
  verifyMcp(): Promise<DoctorReport>;
  doctor(): Promise<DoctorReport>;
  cancelTurns(): Promise<{ stdout: string }>;
  uninstallIntegration(): Promise<{ cancelled: true } | { cancelled: false; state: LauncherState }>;
  setupCore(): Promise<{ ok: boolean; stdout: string; restartRequired: boolean }>;
  setupMcp(input: {
    tunnelId?: string;
    runtimeKey?: string;
    runtimeKeyFile?: string;
    replace?: boolean;
    interactionMode?: BrowserInteractionMode;
  }): Promise<{ ok: boolean; stdout: string }>;
  setMcpStep(step: number): Promise<LauncherState>;
  setAutostart(enabled: boolean): Promise<{ state: LauncherState; supported: boolean; enabled: boolean }>;
  setContextFiles(enabled: boolean): Promise<LauncherState>;
  setContextTripleBudget(enabled: boolean): Promise<LauncherState>;
  setContextBudget(budget: ContextBudget): Promise<LauncherState>;
  applyPendingSettings(): Promise<LauncherState>;
  setSkillAttachments(enabled: boolean): Promise<LauncherState>;
  setFreshConversationPerTurn(enabled: boolean): Promise<LauncherState>;
  setUseSavedChats(enabled: boolean): Promise<LauncherState>;
  setZeroRiskPro(enabled: boolean): Promise<LauncherState>;
  setToolMode(mode: "native-tools" | "mcp-bridge", interactionMode?: BrowserInteractionMode): Promise<{
    state: LauncherState; credentialsRequired: boolean; targetMode: BrowserInteractionMode;
  }>;
  setBrowserInteractionMode(mode: BrowserInteractionMode): Promise<{
    state: LauncherState;
    credentialsRequired: boolean;
    targetMode: BrowserInteractionMode;
  }>;
  setPreference(
    key: "keepRunningOnClose" | "showBrowserDuringTurns",
    value: boolean,
  ): Promise<LauncherState>;
  setPreference(key: "logPageSize", value: number): Promise<LauncherState>;
  setSidebarState(state: { open: boolean; width: number }): Promise<LauncherState>;
  logs(limit?: number): Promise<LogRecord[]>;
  queryLogs(query?: LogQuery): Promise<LogPage>;
  exportLogs(range?: DiagnosticRange): Promise<DiagnosticExport | null>;
  storageUsage(): Promise<StorageUsage>;
  clearCaches(): Promise<StorageUsage>;
  installUpdate(): Promise<boolean>;
  checkUpdate(): Promise<UpdateState>;
  windowState(): Promise<{ fullScreen: boolean; maximized: boolean }>;
  windowControl(action: "close" | "minimize" | "zoom"): void;
  onWindowStateChanged(listener: (state: { fullScreen: boolean; maximized: boolean }) => void): () => void;
  onStateChanged(listener: (state: LauncherState) => void): () => void;
  onBrowserState(listener: (state: BrowserState) => void): () => void;
  onOperation(listener: (state: OperationState) => void): () => void;
  onLog(listener: (record: LogRecord) => void): () => void;
  onUpdateState(listener: (state: UpdateState) => void): () => void;
}

export interface StorageUsage {
  runtimeBytes: number; httpCacheBytes: number; codeCacheBytes: number;
  siteDataBytes: number; logBytes: number; measuredAt: string;
}

declare global {
  interface Window {
    codexWebLauncher?: LauncherApi;
  }
}
