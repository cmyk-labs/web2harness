import { useEffect, useRef, useState } from "react";
import { Button } from "../../../components/Buttons";
import { copyFor } from "../../../i18n";
import { useLicense } from "../../licensing/LicenseContext";
import type { ContextBudget, LauncherState, RequestSchedulingSettings, RequestQueueStatus, RuntimePreferences } from "../../../types";
import type { RuntimeParameters as ExecutionParameters, RuntimeParameterEdits } from "../../../../shared/runtime-parameters.cjs";
import parameterOptions from "../../../../shared/runtime-parameter-options.json";
import budgetOptions from "../../../../shared/context-budget-options.json";
import { contextBudgetValues, isContextBudget, webContextBudgetValues } from "../../../../shared/context-budget-values";
import { PageIntro, Row, Section, Segment, Toggle } from "../controls";
import { workspaceBusy } from "../status";
import { translate } from "../labels";
import type { WorkspaceProps } from "../types";
import "./queue.css";
import { settingsForEditing } from "../settings";
import { PendingSettings } from "../PendingSettings";
import { usePageNavigationGuard } from "../../shell/PageNavigationGuard";

// Context and conversation settings apply through one setup run that restarts the runtime.
type ConversationDraft = { budget: ContextBudget; contextFiles: boolean; freshConversation: boolean; savedChats: boolean };
type Draft = RequestSchedulingSettings & { runtimeParameters: ExecutionParameters } & ConversationDraft;
const defaults: Draft = { ...parameterOptions.requestScheduling.defaults, runtimeParameters: parameterOptions.defaults,
  budget: "web", contextFiles: true, freshConversation: false, savedChats: false };
function stateDraft(raw: LauncherState): Draft {
  const state = settingsForEditing(raw);
  return { ...(state.requestScheduling ?? defaults), runtimeParameters: state.runtimeParameters ?? parameterOptions.defaults,
    budget: state.contextBudget ?? "web", contextFiles: state.experimentalContextFiles === true,
    freshConversation: state.experimentalFreshConversationPerTurn === true, savedChats: state.useSavedChats === true };
}
function validParameters(value: ExecutionParameters) {
  return Object.entries(parameterOptions.choices).every(([key, choices]) => choices.includes(value[key as keyof ExecutionParameters]));
}
const optionalBoolean = (value: unknown) => value === undefined || typeof value === "boolean";
const draftKey = "web2harness.runtimeParametersDraft.v1";
function loadDraft(settings: Draft, revision: number) {
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey) ?? "null");
    if (saved && Number.isSafeInteger(saved.revision) && saved.baseline && saved.draft
      && [saved.baseline, saved.draft].every(item => [1, 2, 3, 4, 5].includes(item.maxConcurrent)
        && parameterOptions.requestScheduling.queueTimeoutChoices.includes(item.queueTimeoutMinutes)
        && (item.minSendIntervalSeconds === null || typeof item.minSendIntervalSeconds === "number")
        && validParameters(item.runtimeParameters ?? parameterOptions.defaults)
        && (item.budget === undefined || isContextBudget(item.budget))
        && (item.tripleBudget === undefined || typeof item.tripleBudget === "boolean")
        && optionalBoolean(item.contextFiles) && optionalBoolean(item.freshConversation) && optionalBoolean(item.savedChats))
      && (saved.parameterEdits === undefined || (saved.parameterEdits && typeof saved.parameterEdits === "object"
        && !Array.isArray(saved.parameterEdits) && Object.entries(saved.parameterEdits).every(([key, source]) =>
          Object.hasOwn(parameterOptions.defaults, key) && (source === "default" || source === "user"))))) {
      // Drop retired custom windows from old drafts while keeping unsaved mode/settings.
      const restore = (item: Draft & { tripleBudget?: boolean }): Draft => ({ maxConcurrent: item.maxConcurrent,
        queueTimeoutMinutes: item.queueTimeoutMinutes, minSendIntervalSeconds: item.minSendIntervalSeconds ?? NaN,
        runtimeParameters: item.runtimeParameters ?? settings.runtimeParameters,
        // Drafts saved before the web-safe budget carry only the triple flag.
        budget: item.budget ?? (item.tripleBudget === true ? "triple" : settings.budget),
        // Drafts saved before these settings moved here keep their current values.
        contextFiles: item.contextFiles ?? settings.contextFiles,
        freshConversation: item.freshConversation ?? settings.freshConversation,
        savedChats: item.savedChats ?? settings.savedChats });
      return { revision: saved.revision,
        parameterEdits: saved.parameterEdits ?? {},
        baseline: restore(saved.baseline), draft: restore(saved.draft) } as {
        baseline: Draft; draft: Draft; revision: number; parameterEdits: RuntimeParameterEdits;
      };
    }
  } catch { /* Storage may be unavailable; in-memory navigation protection still applies. */ }
  return { baseline: settings, draft: settings, revision, parameterEdits: {} as RuntimeParameterEdits };
}
/** Only changed context and conversation settings, so an unchanged setting never reruns setup. */
function preferenceChanges(draft: Draft, baseline: Draft): RuntimePreferences {
  return {
    ...(draft.budget !== baseline.budget ? { contextBudget: draft.budget } : {}),
    ...(draft.contextFiles !== baseline.contextFiles ? { experimentalContextFiles: draft.contextFiles } : {}),
    ...(draft.freshConversation !== baseline.freshConversation ? { experimentalFreshConversationPerTurn: draft.freshConversation } : {}),
    ...(draft.savedChats !== baseline.savedChats ? { useSavedChats: draft.savedChats } : {}),
  };
}
export function RuntimeParameters(p: WorkspaceProps) {
  const { api, snapshot, updateState, browser, operation } = p;
  const language = snapshot.state.language ?? "en";
  const t = translate(language), copy = copyFor(language);
  const { active: licensed } = useLicense();
  const manual = snapshot.state.browserInteractionMode === "manual";
  const [initial] = useState(() => loadDraft(stateDraft(snapshot.state), snapshot.state.requestSchedulingRevision));
  const [draft, setDraft] = useState(initial.draft);
  const [parameterEdits, setParameterEdits] = useState(initial.parameterEdits);
  const [baseline, setBaseline] = useState({ settings: initial.baseline, revision: initial.revision });
  const [status, setStatus] = useState<RequestQueueStatus | null>(null);
  const [feedback, setFeedback] = useState<string | { zh: string; en: string }>("");
  const [failed, setFailed] = useState(false);
  const [working, setWorking] = useState(false);
  const saving = useRef(false);
  useEffect(() => {
    let disposed = false;
    api.queueStatus().then(value => { if (!disposed) setStatus(value); }).catch(error => {
      if (!disposed) { setFeedback(String(error)); setFailed(true); }
    });
    return () => { disposed = true; };
  }, [api]);
  const preferences = preferenceChanges(draft, baseline.settings);
  const runtimeChanged = Object.keys(preferences).length > 0;
  const contextBusy = licensed && snapshot.state.coreSetupComplete === true && snapshot.startup.status === "ready"
    && !Object.keys(snapshot.state.pendingSettings ?? {}).length && workspaceBusy(browser, operation);
  const changed = JSON.stringify(draft) !== JSON.stringify(baseline.settings) || Object.keys(parameterEdits).length > 0;
  useEffect(() => {
    try {
      if (changed) localStorage.setItem(draftKey, JSON.stringify({ draft, baseline: baseline.settings, revision: baseline.revision, parameterEdits }));
      else localStorage.removeItem(draftKey);
    } catch { /* Do not block editing when storage is unavailable. */ }
  }, [draft, baseline, changed, parameterEdits]);
  useEffect(() => {
    if (!changed && !working && (baseline.revision !== snapshot.state.requestSchedulingRevision
      || JSON.stringify(stateDraft(snapshot.state)) !== JSON.stringify(baseline.settings))) {
      setDraft(stateDraft(snapshot.state));
      setBaseline({ settings: stateDraft(snapshot.state), revision: snapshot.state.requestSchedulingRevision });
    }
  }, [changed, working, baseline.revision, snapshot.state]);
  const valid = Number.isInteger(draft.minSendIntervalSeconds) && draft.minSendIntervalSeconds >= 1 && draft.minSendIntervalSeconds <= 60 && validParameters(draft.runtimeParameters)
    && isContextBudget(draft.budget) && (draft.budget !== "triple" || draft.contextFiles);
  async function save() {
    if (saving.current || !changed || !valid || (runtimeChanged && contextBusy)) return false;
    saving.current = true;
    setWorking(true); setFeedback(""); setFailed(false);
    try {
      const { runtimeParameters, budget: _budget, contextFiles: _files, freshConversation: _fresh, savedChats: _saved, ...scheduling } = draft;
      const current = stateDraft(snapshot.state);
      if (runtimeChanged && (baseline.revision !== snapshot.state.requestSchedulingRevision
        || Object.keys(preferenceChanges(current, baseline.settings)).length > 0)) {
        throw new Error(t("设置已在其他位置修改，请放弃草稿后重新编辑。", "Settings changed elsewhere. Discard the draft and edit again."));
      }
      // One transaction: one license check, and at most one setup run and runtime restart.
      const result = runtimeChanged
        ? await api.saveRuntimeSettings(preferences, scheduling, baseline.revision, runtimeParameters, parameterEdits)
        : await api.saveQueueSettings(scheduling, baseline.revision, runtimeParameters, parameterEdits);
      updateState(result.state);
      setBaseline({ settings: stateDraft(result.state), revision: result.persistedRevision });
      setDraft(stateDraft(result.state));
      setParameterEdits({});
      setFailed(result.applyState === "apply-failed");
      setFeedback(result.applyState === "applied" ? preferences.contextBudget !== undefined
        ? { zh: "已保存，运行服务已重启。请重启使用 Web 模型的 Codex，使新的上下文预算生效。", en: "Saved and the runtime restarted. Restart Codex sessions that use Web models to load the new context budget." }
        : runtimeChanged ? { zh: "已保存，运行服务已重启并生效。", en: "Saved; the runtime restarted with the new settings." }
        : { zh: "已保存并生效", en: "Saved and applied" }
        : result.applyState === "pending-activation" ? { zh: "已保存，尚未应用。请使用上方的应用按钮。", en: "Saved but not applied. Use the apply button above." }
        : result.applyState === "pending-start" ? { zh: "已保存，服务启动后生效", en: "Saved; applies when the service starts" }
        : { zh: "设置已保存，但运行时应用未完成。请检查运行状态，重启服务后生效。", en: "Settings saved, but runtime application did not complete. Check runtime status; settings apply after the service restarts." });
      // Show a failed-apply result on this page before allowing another navigation.
      return result.applyState !== "apply-failed";
    } catch (error) { setFeedback(String(error)); setFailed(true); return false; }
    finally { saving.current = false; setWorking(false); }
  }
  const discard = () => {
    setDraft(stateDraft(snapshot.state));
    setParameterEdits({});
    setBaseline({ settings: stateDraft(snapshot.state), revision: snapshot.state.requestSchedulingRevision });
    try { localStorage.removeItem(draftKey); } catch { /* best effort */ }
  };
  usePageNavigationGuard({ dirty: changed, canSave: valid && changed && !(runtimeChanged && contextBusy), busy: working, save, discard });
  const parameter = (key: keyof ExecutionParameters, title: string, description: string, unit: string) => (
    <Row key={key} title={title} description={description}>
      <select aria-label={title} disabled={working} value={draft.runtimeParameters[key]}
        onChange={event => {
          setDraft({ ...draft, runtimeParameters: { ...draft.runtimeParameters, [key]: Number(event.target.value) } });
          setParameterEdits({ ...parameterEdits, [key]: "user" });
        }}>
        {parameterOptions.choices[key].map(value => <option key={value} value={value}>{key === "maxRetries" && value === 0 ? t("不重试", "No retries") : `${value} ${unit}`}</option>)}
      </select>
    </Row>
  );
  // Web-safe windows depend on the account; an unknown account shows the Plus values.
  const accountKnown = p.status?.capabilities != null;
  const proAccount = p.status?.capabilities?.proAvailable === true;
  const contextWindow = (key: "fast" | "standard" | "pro", title: string) => {
    const values = draft.budget === "web" ? webContextBudgetValues(key, proAccount)
      : contextBudgetValues(budgetOptions.defaults[key === "fast" ? "fast" : "standard"], draft.budget === "triple");
    const number = (label: string, tokens: number) => <td>
      <div className="context-window-number">
        <output aria-label={label} aria-describedby="context-budget-unit">{Math.round(tokens / 100) / 10}</output>
        <span>k tokens</span>
      </div>
    </td>;
    return <tr>
      <th scope="row">{title}</th>
      {number(title, values.contextWindow)}
      {number(`${title} ${t("自动压缩", "auto-compaction")}`, values.autoCompactTokenLimit)}
    </tr>;
  };
  const budgetChoices: { value: ContextBudget; label: string }[] = [
    { value: "web", label: t("网页安全预算（推荐）", "Web-safe budget (recommended)") },
    { value: "standard", label: t("标准预算", "Standard budget") },
    // The triple budget requires the context file fallback.
    ...(draft.contextFiles || draft.budget === "triple"
      ? [{ value: "triple" as const, label: t("三倍预算（实验性）", "Triple budget (experimental)") }] : []),
  ];
  return <>
    <PageIntro title={t("运行参数", "Runtime parameters")} subtitle={t("设置所有 Codex 会话共享的调度、等待、上下文与对话参数。", "Scheduling, waiting, context and conversation settings shared by all Codex sessions.")} />
    <PendingSettings p={p} disabled={working || changed} />
    <form className="panel queue-settings" onSubmit={event => { event.preventDefault(); void save(); }}>
      <Section title={t("请求调度", "Request scheduling")}
        meta={<Button type="button" onClick={() => p.navigate("runtime-controls")}>{t("查看任务队列", "View task queue")}</Button>} />
      <Row title={t("Web 同时执行数", "Concurrent Web turns")} description={t("所有 Codex 会话共享，超出后排队。", "Shared by all Codex sessions. Additional requests wait in the queue.")}>
        <select aria-label={t("Web 同时执行数", "Concurrent Web turns")} disabled={working} value={draft.maxConcurrent} onChange={event => setDraft({ ...draft, maxConcurrent: Number(event.target.value) })}>
          {[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value}</option>)}
        </select>
      </Row>
      <Row title={t("排队超时", "Queue timeout")} description={t("超过期限仍未开始的请求将结束。", "Requests expire if they have not started by this deadline.")}>
        <select aria-label={t("排队超时", "Queue timeout")} disabled={working} value={draft.queueTimeoutMinutes} onChange={event => setDraft({ ...draft, queueTimeoutMinutes: Number(event.target.value) })}>
          {parameterOptions.requestScheduling.queueTimeoutChoices.map(value => <option key={value} value={value}>{value} {t("分钟", "minutes")}</option>)}
        </select>
      </Row>
      <Row title={t("最小发送间隔", "Minimum send interval")} description={t("自动发送的最短间隔；手动点击不受此项限制。", "Minimum interval between automatic sends; manual clicks are not controlled.")}>
        <div className="queue-number"><input type="number" min={1} max={60} step={1} aria-label={t("最小发送间隔", "Minimum send interval")} disabled={working} value={Number.isNaN(draft.minSendIntervalSeconds) ? "" : draft.minSendIntervalSeconds} onChange={event => setDraft({ ...draft, minSendIntervalSeconds: event.target.valueAsNumber })} /><span>{t("秒", "seconds")}</span></div>
      </Row>
      <Section title={t("标签页自动回收", "Automatic tab cleanup")} />
      {parameter("retainedTabTarget", t("标签页保留数量", "Tab retention target"), t("达到目标后，新任务优先回收旧的空闲标签；执行中或等待工具结果的页面受保护，实际数量可能超过目标。", "New tasks reclaim older idle tabs at this target. Running tabs and tabs awaiting tool results are protected, so the actual count may be higher."), t("个", "tabs"))}
      {draft.runtimeParameters.retainedTabTarget <= draft.maxConcurrent && <p className="muted runtime-hint">{t(
        "保留数量不大于同时执行数时，已完成的对话页很快会被回收，下一条消息需要重新发送完整上下文。",
        "With a retention target no higher than the concurrent Web turns, completed conversation pages are reclaimed quickly and the next message resends the complete context.")}</p>}
      {parameter("idleTabMinutes", t("空闲标签保留时间", "Idle tab retention"), t("已完成且没有等待工具结果的标签，按最后任务活动计时；仅查看页面不会延长保留时间。", "Applies to completed tabs without pending tool results, measured from task activity. Viewing a tab does not extend its retention."), t("分钟", "minutes"))}
      <Section title={t("执行等待", "Execution waiting")} />
      {parameter("stallMinutes", t("网页无进展超时", "Web inactivity timeout"), t("持续没有收到运行进展时结束等待；不是整个任务的时长上限。", "Ends the wait when no runtime progress arrives. This does not limit total task duration."), t("分钟", "minutes"))}
      {!manual && parameter("attachmentMinutes", t("附件处理超时", "Attachment processing timeout"), t("等待本轮附件上传并处理完成；明确失败时立即停止发送。", "Waits for this round's attachments to upload and finish processing. A confirmed failure stops submission immediately."), t("分钟", "minutes"))}
      {manual && <>
        {parameter("manualSubmitSeconds", t("普通请求提交超时", "Manual request submission timeout"), t("等待你粘贴、发送并确认已提交。", "Waits for you to paste, send and confirm submission."), t("秒", "seconds"))}
        {parameter("manualCompactionSubmitSeconds", t("压缩请求提交超时", "Manual compaction submission timeout"), t("压缩请求需要你手动提交时的等待时间。", "Time allowed to manually submit a compaction request."), t("秒", "seconds"))}
      </>}
      <div className="context-budget-settings">
        <Section title={t("上下文与对话", "Context and conversations")} />
        <Row title={t("上下文预算", "Context budget")} description={manual
          ? t("手动交互（Zero Risk）使用固定的手动档位预算，此处不可更改。", "Manual interaction (Zero Risk) uses the fixed budget of its manual profiles; it cannot be changed here.")
          : t("决定 Codex 何时压缩上下文。", "Decides when Codex compacts the context.")}>{null}</Row>
        <div className="context-budget-mode">
          <Segment label={t("上下文预算", "Context budget")} value={draft.budget}
            disabled={working || manual}
            options={budgetChoices}
            onChange={value => setDraft({ ...draft, budget: value })} />
        </div>
        {/* Manual profiles have their own fixed budget; these previews would not apply. */}
        {!manual && <>
        <table className="context-budget-table" aria-label={t("上下文窗口设置", "Context window settings")}>
          <colgroup><col /><col /><col /></colgroup>
          <thead><tr>
            <th scope="col">{t("推理强度", "Reasoning effort")}</th>
            <th scope="col">{t("上下文窗口", "Context window")}</th>
            <th scope="col">{t("自动压缩阈值", "Auto-compaction")}</th>
          </tr></thead>
          <tbody>
            {contextWindow("fast", t("低（即时）", "Low (Instant)"))}
            {contextWindow("standard", t("中 / 高 / 极高", "Medium / High / Extra High"))}
            {proAccount && contextWindow("pro", "Pro")}
          </tbody>
        </table>
        <div className="context-budget-notes muted">
          <p id="context-budget-unit">1k = 1,000 tokens</p>
          <p>{draft.budget === "web"
            ? t("网页安全预算让整个任务始终放得进一条网页消息，并在 ChatGPT 看不到较早内容之前压缩。上表为当前账户的数值。",
              "The web-safe budget keeps the whole task within one browser message and compacts before ChatGPT can lose earlier content. The table shows this account's values.")
            : draft.budget === "standard"
              ? t("标准预算使用 Codex 原生窗口；可用容量 95%，90% 时自动压缩。超过一条网页消息的上下文分段发送，ChatGPT 可能看不到较早的内容。",
                "The standard budget uses the native Codex window; usable capacity is 95% and compaction starts at 90%. Context beyond one browser message is sent in parts, and ChatGPT may lose earlier content.")
              : t("三倍预算按标准窗口×3计算，需开启“超长上下文用文件发送”。ChatGPT 可能看不到较早的内容。",
                "The triple budget uses the standard window ×3 and requires Send oversized context as a file. ChatGPT may lose earlier content.")}</p>
          {draft.budget === "web" && !accountKnown && <p>{t("尚未读取账户类型，暂按 Plus 账户显示。", "The account type has not been read yet; Plus values are shown.")}</p>}
        </div>
        </>}
        <Row title={copy.contextFiles} description={manual ? copy.manualContextFilesUnavailable : copy.contextFilesBody}>
          <Toggle label={copy.contextFiles} value={draft.contextFiles} disabled={working || manual}
            // A triple budget cannot stay selected without the file fallback.
            onChange={value => setDraft({ ...draft, contextFiles: value, ...(!value && draft.budget === "triple" ? { budget: "web" as const } : {}) })} />
        </Row>
        <Row title={t("ChatGPT 对话复用", "ChatGPT conversation reuse")} description={manual ? copy.manualFreshConversationUnavailable
          : t("继续已有对话可减少重复发送上下文；每轮新建可能更慢。", "Reusing a conversation reduces repeated context. Starting a new one each turn may be slower.")}>
          <Segment label={t("ChatGPT 对话复用", "ChatGPT conversation reuse")} value={!draft.freshConversation} disabled={working || manual}
            options={[{ value: true, label: t("继续已有对话", "Reuse conversation") }, { value: false, label: t("每轮新建", "New each turn") }]}
            onChange={value => setDraft({ ...draft, freshConversation: !value })} />
        </Row>
        <Row title={t("ChatGPT 历史记录", "ChatGPT history")} description={t("临时聊天不保留在 ChatGPT 历史中；保存到历史时可能应用 ChatGPT 的记忆和自定义指令。", "Temporary chats stay out of ChatGPT history. Saved chats may use ChatGPT memory and custom instructions.")}>
          <Segment label={t("ChatGPT 历史记录", "ChatGPT history")} value={draft.savedChats} disabled={working}
            options={[{ value: false, label: t("临时聊天", "Temporary") }, { value: true, label: t("保存到历史", "Save to history") }]}
            onChange={value => setDraft({ ...draft, savedChats: value })} />
        </Row>
        <p className="muted">{t("上下文与对话设置需在任务空闲时保存，保存时会重启运行服务；更改上下文预算后，请重启使用 Web 模型的 Codex。",
          "Save context and conversation settings while tasks are idle; saving restarts the runtime. After changing the context budget, restart Codex sessions that use Web models.")}</p>
      </div>
      <details className="runtime-advanced"><summary>{t("高级设置", "Advanced settings")}</summary>
        {parameter("maxRetries", t("失败重试次数", "Failure retry limit"), t("首次尝试之外的重试上限，仅适用于明确允许重试的网页失败。", "Maximum retries after the first attempt, only for explicitly retryable Web failures."), t("次", "retries"))}
      </details>
      <div className="queue-settings-footer">
        <p className="muted">{t("修改不打断已有任务。执行等待用于新请求，保留时间用于下一次进入空闲的标签；排队超时仅用于新入队请求。", "Changes do not interrupt running tasks. Execution waits apply to new requests, retention to newly idle tabs, and queue timeout to newly queued requests.")}</p>
      </div>
      {/* A direct child of the form, so it stays in view while the long form scrolls. */}
      <div className={`settings-save-bar${changed ? " is-dirty" : ""}`}>
        {runtimeChanged && contextBusy && <p className="muted" role="status">{t("任务进行中，上下文与对话设置需在任务空闲时保存。", "Tasks are running; save context and conversation settings when tasks are idle.")}</p>}
        <div className="queue-actions">{changed && <span className="settings-save-state">{t("有未保存的修改", "Unsaved changes")}</span>}
          <Button type="submit" disabled={working || !changed || !valid || (runtimeChanged && contextBusy)}>{working
          ? runtimeChanged ? t("正在应用并重启运行服务…", "Applying and restarting the runtime…") : t("保存中…", "Saving…")
          : t("保存设置", "Save settings")}</Button>
          {changed && <Button type="button" disabled={working} onClick={() => { discard(); setFeedback(""); setFailed(false); }}>{t("撤销修改", "Revert changes")}</Button>}
          <Button type="button" disabled={working} onClick={() => {
            // Settings unavailable in manual interaction keep their current values.
            setDraft({ ...defaults, ...(manual ? { budget: draft.budget, contextFiles: draft.contextFiles, freshConversation: draft.freshConversation } : {}) });
            setParameterEdits(Object.fromEntries(Object.keys(parameterOptions.defaults).map(key => [key, "default"])));
            setFeedback({ zh: "已恢复默认值，保存后生效", en: "Defaults restored; save to apply" }); setFailed(false);
          }}>{t("恢复默认值", "Restore defaults")}</Button></div>
        <div className={`queue-feedback${failed ? " error" : ""}`} role={failed ? "alert" : "status"}>{(typeof feedback === "string" ? feedback : t(feedback.zh, feedback.en)) || (status?.status === "stopped" ? t("服务未启动", "Service not running") : " ")}</div>
      </div>
    </form>
  </>;
}
