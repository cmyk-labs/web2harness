import { useLicense } from "../../licensing/LicenseContext";
import { useState } from "react";
import { Button } from "../../../components/Buttons";
import { copyFor } from "../../../i18n";
import type { LauncherState } from "../../../types";
import { PageIntro, Row, Section, Toggle } from "../controls";
import { Feedback } from "../Feedback";
import { translate } from "../labels";
import { workspaceBusy } from "../status";
import type { WorkspaceProps } from "../types";
import { useFeedback } from "../useFeedback";
import { settingsForEditing } from "../settings";
import { PendingSettings } from "../PendingSettings";

type PreferenceKey = "keepRunningOnClose" | "showBrowserDuringTurns" | "autoStart" | "experimentalSkillAttachments";

export function Preferences(p: WorkspaceProps) {
  const { api, snapshot, updateState, setError, refresh, browser, operation, navigate } =
    p;
  const { active: licensed } = useLicense();
  const settings = settingsForEditing(snapshot.state);
  const t = translate(snapshot.state.language ?? "en"),
    copy = copyFor(snapshot.state.language ?? "en");
  // Only the control being saved is locked; the others stay usable.
  const [working, setWorking] = useState<PreferenceKey | null>(null),
    // A setting that restarts the runtime shows its new value while it is applied.
    [applying, setApplying] = useState<boolean | null>(null),
    [message, setMessage, dismissMessage] = useFeedback();
  const manual = snapshot.state.browserInteractionMode === "manual",
    runtimeBusy = licensed && snapshot.startup.status === "ready" && snapshot.state.coreSetupComplete === true
      && !Object.keys(snapshot.state.pendingSettings ?? {}).length && workspaceBusy(browser, operation);
  const run = async (key: PreferenceKey, action: () => Promise<LauncherState | void>, runtime = false) => {
    if (working === key) return;
    setWorking(key);
    setError(null);
    setMessage("");
    try {
      const state = await action();
      if (state) updateState(state);
      await refresh();
      setMessage(runtime && state && Object.keys(state.pendingSettings ?? {}).length
        ? { zh: "偏好已保存，待应用。", en: "Preferences saved; waiting to be applied." } : { zh: "偏好已更新", en: "Preferences updated" });
    } catch (error) {
      setError(String(error));
    } finally {
      setWorking(null);
    }
  };
  const toggle = (
    key: "keepRunningOnClose" | "showBrowserDuringTurns",
    label: string,
  ) => (
    <Toggle
      label={label}
      value={snapshot.state[key]}
      disabled={working === key || (key === "showBrowserDuringTurns" && manual)}
      onChange={(value) => void run(key, () => api.setPreference(key, value))}
    />
  );
  return (
    <>
      <PageIntro
        title={t("偏好设置", "Preferences")}
        subtitle={t(
          "让窗口和启动方式，按你习惯的方式工作。",
          "Make the window and startup work your way.",
        )}
      />
      <PendingSettings p={p} disabled={working !== null} />
      <div className="note preferences-moved" role="note">
        <p>{t(
          "上下文预算、超长上下文用文件发送、ChatGPT 对话复用和历史记录，已移到“运行参数 → 上下文与对话”。",
          "Context budget, Send oversized context as a file, ChatGPT conversation reuse and history are now in Runtime parameters → Context and conversations.",
        )}</p>
        <Button onClick={() => navigate("runtime-parameters")}>{t("前往运行参数", "Open Runtime parameters")}</Button>
      </div>
      <Section title={t("窗口与启动", "Window & startup")} />
      <div className="panel">
        <Row
          title={t("关闭窗口后在后台运行", "Keep running in the background after closing")}
          description={
            snapshot.profile === "development"
              ? copy.devKeepRunningBody
              : t(
                  "有系统托盘时，关闭窗口后程序继续在后台运行；关闭此选项则退出程序。",
                  "When a system tray is available, closing the window keeps the app running in the background. Turn this off to quit when closing.",
                )
          }
        >
          {toggle(
            "keepRunningOnClose",
            t("关闭窗口后在后台运行", "Keep running in the background after closing"),
          )}
        </Row>
        <Row
          title={t("自动任务开始时显示内置浏览器", "Show the built-in browser when an automatic task starts")}
          description={t(
            "自动任务开始时显示内置 ChatGPT 页面；关闭只取消自动显示，任务仍会执行。手动交互始终显示。",
            "Show the built-in ChatGPT page for automatic tasks. Turning this off only stops automatic display. Manual interaction always shows it.",
          )}
        >
          {toggle(
            "showBrowserDuringTurns",
            t("自动任务开始时显示内置浏览器", "Show the built-in browser when an automatic task starts"),
          )}
        </Row>
        <Row
          title={t("开机启动（登录后）", "Start automatically at sign-in")}
          description={
            snapshot.profile === "development"
              ? t(
                  "DEV 环境通过仓库命令启动，此选项不可用。",
                  "DEV starts explicitly from the repository; this option is unavailable.",
                )
              : t(
                  "登录电脑账户后，在后台启动 Web2Harness；执行任务仍需要有效授权。",
                  "Start Web2Harness in the background when you sign in to your computer. Tasks still require a valid license.",
                )
          }
        >
          <Toggle
            label={t("开机启动（登录后）", "Start automatically at sign-in")}
            value={snapshot.state.autoStart}
            disabled={working === "autoStart" || snapshot.profile === "development"}
            onChange={(value) =>
              void run("autoStart", async () => {
                const result = await api.setAutostart(value);
                if (!result.supported)
                  throw new Error(
                    t(
                      "当前平台不支持开机启动",
                      "Autostart is unavailable on this platform",
                    ),
                  );
                return result.state;
              })
            }
          />
        </Row>
      </div>
      <details>
        <summary>
          {t("实验功能", "Experimental features")} · {t("按需调整", "Optional settings")}
        </summary>
        <Row
          title={copy.skillAttachments}
          description={
            manual
              ? copy.manualSkillAttachmentsUnavailable
              : copy.skillAttachmentsBody
          }
        >
          <Toggle
            label={copy.skillAttachments}
            value={applying ?? settings.experimentalSkillAttachments}
            disabled={working === "experimentalSkillAttachments" || manual || runtimeBusy}
            onChange={(value) => {
              setApplying(value);
              void run("experimentalSkillAttachments", () => api.setSkillAttachments(value), true)
                .finally(() => setApplying(null));
            }}
          />
        </Row>
        {applying !== null && (
          <p className="muted" role="status">
            {t("正在应用，运行服务将重启…", "Applying; the runtime will restart…")}
          </p>
        )}
      </details>
      {message && (
        <Feedback
          key={message.id}
          notice={message}
          dismiss={dismissMessage}
          t={t}
        />
      )}
    </>
  );
}
