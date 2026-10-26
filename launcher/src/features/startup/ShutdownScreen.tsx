import { useState } from "react";
import { EntryBrand } from "./EntryBrand";
import type { Language, ShutdownState } from "../../types";
import "./StartupScreen.css";

export function ShutdownScreen({ state, language, version, retry, forceQuit, exportLogs }: {
  state: ShutdownState; language: Language; version?: string;
  retry: () => Promise<{ ok: boolean; message?: string }>;
  forceQuit: () => Promise<{ ok: boolean; message?: string }>;
  exportLogs: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string>(), [confirmForce, setConfirmForce] = useState(false);
  const t = (zh: string, en: string) => language === "zh-CN" ? zh : en;
  const failed = state.status === "failed";
  async function act(action: () => Promise<unknown>) {
    setBusy(true); setMessage(undefined);
    try { await action(); } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  const requireOk = (action: () => Promise<{ ok: boolean; message?: string }>) => async () => {
    const result = await action(); if (!result.ok) throw Error(result.message);
  };
  return <main className="startup-screen entry-screen" aria-labelledby="shutdown-title">
    <header className="startup-titlebar draggable" />
    <div className="startup-content entry-content">
      <EntryBrand version={version} />
      <h1 id="shutdown-title" aria-live={failed ? "assertive" : "polite"}>{failed
        ? t("退出尚未完成", "Unable to finish quitting") : t("正在退出", "Quitting Web2Harness")}</h1>
      <p>{failed ? t("部分资源可能已关闭。请重试退出，或导出诊断包。", "Some resources may already be closed. Retry quitting or export diagnostics.")
        : t("正在停止任务并保存会话。", "Stopping tasks and saving your session.")}</p>
      {failed && <div className="startup-failure">
        <details className="startup-details"><summary>{t("查看详情", "View details")}</summary><pre>{state.message}</pre></details>
        <div className="startup-actions">
          <button disabled={busy} onClick={() => void act(requireOk(retry))}>{t("重试退出", "Retry quitting")}</button>
          <button disabled={busy} onClick={() => void act(exportLogs)}>{t("导出诊断包", "Export diagnostics")}</button>
          {!confirmForce && <button disabled={busy} onClick={() => setConfirmForce(true)}>{t("强制退出", "Force quit")}</button>}
        </div>
        {confirmForce && <div className="startup-actions" role="group" aria-label={t("确认强制退出", "Confirm force quit")}>
          <p role="alert">{t("强制退出会跳过失败的步骤：应用会尽力停止自己的后台进程后直接退出，未保存的会话状态可能丢失。",
            "Force quit skips the failed step: the app makes a best effort to stop its own background processes and then exits. Unsaved session state may be lost.")}</p>
          <button disabled={busy} onClick={() => void act(requireOk(forceQuit))}>{t("确认强制退出", "Confirm force quit")}</button>
          <button disabled={busy} onClick={() => setConfirmForce(false)}>{t("取消", "Cancel")}</button>
        </div>}
      </div>}
      {message && <p role="alert">{message}</p>}
    </div>
  </main>;
}
