import { AnimatePresence } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ErrorToast } from "./components/ErrorToast";
import { FatalMessage } from "./components/FatalMessage";
import { LauncherShell } from "./features/shell/LauncherShell";
import { Onboarding } from "./features/startup/Onboarding";
import { StartupScreen } from "./features/startup/StartupScreen";
import { ShutdownScreen } from "./features/startup/ShutdownScreen";
import { copyFor } from "./i18n";
import { api as launcherApi } from "./ipc";
import { LicenseProvider, useLicense } from "./features/licensing/LicenseContext";
import { messageOf } from "./lib/errors";
import type {
  BrowserState,
  Language,
  LauncherSnapshot,
  LauncherState,
  LogRecord,
  OperationState,
  StartupState,
  ShutdownState,
} from "./types";

export function App() {
  if (!launcherApi) return <FatalMessage message="Launcher IPC is unavailable." />;
  return <LicenseProvider api={launcherApi}><LauncherApp /></LicenseProvider>;
}

function LauncherApp() {
  const api = launcherApi;
  const license = useLicense();
  const [snapshot, setSnapshot] = useState<LauncherSnapshot | null>(null);
  const [shutdown, setShutdown] = useState<ShutdownState>();
  const [browser, setBrowser] = useState<BrowserState | null>(null);
  const [operation, setOperation] = useState<OperationState | null>(null);
  const [logs, setLogs] = useState<LogRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [snapshotFailure, setSnapshotFailure] = useState<string | null>(null);
  const retrySnapshot = useRef<() => Promise<void>>(async () => {});
  const systemLanguage: Language = navigator.language
    .toLowerCase()
    .startsWith("zh")
    ? "zh-CN"
    : "en";
  const documentLanguage = snapshot?.state.language ?? systemLanguage;

  useEffect(() => {
    document.documentElement.lang = documentLanguage;
  }, [documentLanguage]);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    let latestStartup: LauncherSnapshot["startup"] | undefined;
    let snapshotRequest = 0;
    const refreshSnapshot = () => {
      const request = ++snapshotRequest;
      setSnapshotFailure(null);
      return api
        .snapshot()
        .then((next) => {
          if (cancelled || request !== snapshotRequest) return;
          setSnapshot(
            latestStartup ? { ...next, startup: latestStartup } : next,
          );
          setBrowser(next.browser);
          setLogs(next.logs);
          setOperation(next.operation);
          if (
            next.operation?.status === "failed" &&
            next.operation.name !== "mcp-verification"
          ) {
            setError(next.operation.message);
          }
        })
        .catch((cause) => {
          if (!cancelled && request === snapshotRequest)
            setSnapshotFailure(messageOf(cause));
        });
    };
    retrySnapshot.current = refreshSnapshot;
    const unsubscribeStartup = api.onStartupState((startup) => {
      latestStartup = startup;
      // Enter the workspace only with its initialized snapshot, not a preparing snapshot
      // carrying a newer ready event. This also keeps first-run onboarding out of preparation.
      if (startup.status === "ready") void refreshSnapshot();
      else
        setSnapshot((current) => (current ? { ...current, startup } : current));
    });
    const unsubscribeShutdown = api.onShutdownState(setShutdown);
    void refreshSnapshot();
    const unsubscribeState = api.onStateChanged((state) => {
      setSnapshot((current) =>
        current
          ? {
              ...current,
              state,
              smokePassed:
                (state.browserSmokePassed === true &&
                  state.browserSmokeVersion === current.version),
            }
          : current,
      );
    });
    const unsubscribeBrowser = api.onBrowserState(setBrowser);
    const unsubscribeOperation = api.onOperation((next) => {
      setOperation(next);
      if (next.status === "failed" && next.name !== "mcp-verification")
        setError(next.message);
    });
    const unsubscribeLog = api.onLog((record) =>
      setLogs((current) => [...current.slice(-299), record]),
    );
    const unsubscribeUpdate = api.onUpdateState((update) => {
      setSnapshot((current) => (current ? { ...current, update } : current));
    });
    return () => {
      cancelled = true;
      unsubscribeStartup();
      unsubscribeShutdown();
      unsubscribeState();
      unsubscribeBrowser();
      unsubscribeOperation();
      unsubscribeLog();
      unsubscribeUpdate();
    };
  }, []);

  const updateState = useCallback((state: LauncherState) => {
    setSnapshot((current) =>
      current
        ? {
            ...current,
            state,
            smokePassed:
              (state.browserSmokePassed === true &&
                state.browserSmokeVersion === current.version),
          }
        : current,
    );
  }, []);

  if (!api) return <FatalMessage message="Launcher IPC is unavailable." />;
  const language = snapshot?.state.language ?? systemLanguage;
  const copy = copyFor(language);
  const startupState: StartupState = snapshotFailure
    ? {
        status: "failed",
        stage: "loading-shell",
        elapsedMs: 0,
        message: snapshotFailure,
      }
    : (snapshot?.startup ?? {
        status: "preparing",
        stage: "loading-shell",
        elapsedMs: 0,
      });

  const shutdownState = shutdown ?? snapshot?.shutdown;
  if (shutdownState?.admissionClosed) return <div className="app-root" data-theme="dark" data-language={language}
    data-platform={snapshot?.platform} data-profile={snapshot?.profile}>
    <ShutdownScreen state={shutdownState} language={language} version={snapshot?.version}
      retry={() => api.quit()} forceQuit={() => api.forceQuit()} exportLogs={() => api.exportLogs()} />
  </div>;

  if (!license.active && snapshot && (license.status || license.error)) {
    return <div className="app-root" data-theme="dark" data-language={language} data-platform={snapshot.platform} data-profile={snapshot.profile}>
      <LauncherShell browser={browser} copy={copy} language={language} logs={logs} operation={operation}
        setError={setError} snapshot={{ ...snapshot, state: { ...snapshot.state, language } }} updateState={updateState} />
    </div>;
  }

  if (!snapshot || startupState.status !== "ready" || !license.active) {
    return (
      <div
        className="app-root"
        data-language={language}
        data-platform={snapshot?.platform}
        data-profile={snapshot?.profile}
        data-theme="dark"
      >
        <StartupScreen
          version={snapshot?.version}
          state={startupState}
          language={language}
          devProfile={snapshot?.profile === "development"}
          retry={
            snapshotFailure
              ? () => retrySnapshot.current()
              : () => api.retryStartup()
          }
          retryLabel={
            snapshotFailure
              ? language === "zh-CN"
                ? "重试"
                : "Retry"
              : undefined
          }
          exportLogs={() => api.exportLogs()}
        />
      </div>
    );
  }

  return (
    <div
      className="app-root"
      data-language={language}
      data-platform={snapshot.platform}
      data-profile={snapshot.profile}
      data-theme="dark"
    >
      <AnimatePresence mode="wait">
        {!snapshot.state.onboardingComplete ? (
          <Onboarding
            key="onboarding"
            language={language}
            setError={setError}
            snapshot={snapshot}
            updateState={updateState}
          />
        ) : (
          <LauncherShell
            browser={browser}
            copy={copy}
            key="launcher"
            language={language}
            logs={logs}
            operation={operation}
            setError={setError}
            snapshot={snapshot}
            updateState={updateState}
          />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {error ? (
          <ErrorToast
            copy={copy}
            message={error}
            onDismiss={() => setError(null)}
          />
        ) : null}
      </AnimatePresence>
    </div>
  );
}
