const { PREFERENCE_KEYS, RUNTIME_PREFERENCE_KEYS, settingsForEditing, validatePendingSettings } = require("../../shared/pending-settings.cjs");
const { validateRequestScheduling } = require("../../shared/request-scheduler.cjs");
const { validateRuntimeParameters, runtimeParameterSourcesForSave } = require("../../shared/runtime-parameters.cjs");
const budgetOptions = require("../../shared/context-budget-options.json");

// Serialize saves and explicit application; keep pending values out of runtime state.
function createPendingSettings({ stateStore, license, ready, assertIdle, publish, applyPreference, applyPreferences, applyQueue }) {
  let tail = Promise.resolve();
  const serialize = action => {
    const result = tail.then(action);
    tail = result.catch(() => {});
    return result;
  };
  const update = patch => { const state = stateStore.update(patch); publish(state); return state; };
  const hasPending = () => Object.keys(stateStore.read().pendingSettings ?? {}).length > 0;
  // False only after a current license check reports active; that check authorizes the immediate
  // application, so callers do not launch the verifier again.
  async function defer() {
    try { return hasPending() || !ready() || (await license.status()).state !== "active"; }
    catch { return true; }
  }
  function validatePreference(key, value) {
    if (key === "contextBudget" ? !budgetOptions.budgets.includes(value) : !PREFERENCE_KEYS.includes(key) || typeof value !== "boolean") {
      throw new Error("Invalid preference");
    }
    const state = settingsForEditing(stateStore.read());
    if (state.browserInteractionMode === "manual" && key !== "useSavedChats") {
      throw new Error("This preference is unavailable in Zero Risk mode / 手动模式不支持此设置");
    }
    if (((key === "experimentalContextTripleBudget" && value) || (key === "contextBudget" && value === "triple")) && !state.experimentalContextFiles) {
      throw new Error("Enable the context file fallback before triple budget / 请先开启超长上下文用文件发送");
    }
  }
  function validatePreferences(preferences) {
    if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) throw new Error("Invalid preferences");
    const keys = Object.keys(preferences);
    if (keys.some(key => !RUNTIME_PREFERENCE_KEYS.includes(key))) throw new Error("Invalid preference");
    const state = { ...settingsForEditing(stateStore.read()), ...preferences };
    for (const key of keys) {
      const value = preferences[key];
      if (key === "contextBudget" ? !budgetOptions.budgets.includes(value) : typeof value !== "boolean") throw new Error("Invalid preference");
      if (state.browserInteractionMode === "manual" && key !== "useSavedChats") {
        throw new Error("This preference is unavailable in Zero Risk mode / 手动模式不支持此设置");
      }
    }
    if (preferences.contextBudget === "triple" && !state.experimentalContextFiles) {
      throw new Error("Enable the context file fallback before triple budget / 请先开启超长上下文用文件发送");
    }
  }
  // A triple budget needs the file fallback; without it a pending triple returns to the default.
  // Setup clears the legacy triple flag with the fallback, so it is not applied separately.
  const withoutTripleWhenFilesOff = pendingSettings => {
    if (pendingSettings.experimentalContextFiles !== false) return pendingSettings;
    const { experimentalContextTripleBudget: _legacyTriple, ...result } = pendingSettings;
    if (settingsForEditing({ ...stateStore.read(), pendingSettings: result }).contextBudget === "triple") {
      result.contextBudget = budgetOptions.defaultBudget;
    }
    return result;
  };
  async function saveQueue(value, expectedRevision, parameters, edits, preferences = {}) {
    const settings = validateRequestScheduling(value);
    const current = stateStore.read(), desired = settingsForEditing(current);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== current.requestSchedulingRevision) {
      throw new Error("Settings changed. Reopen the page before saving / 设置已变更，请重新打开页面后保存。");
    }
    const runtimeParameters = parameters === undefined ? undefined : validateRuntimeParameters(parameters);
    if (edits !== undefined && !runtimeParameters) throw new Error("Runtime parameter edits require values");
    const sources = runtimeParameters && runtimeParameterSourcesForSave(desired.runtimeParameters,
      desired.runtimeParameterSources, runtimeParameters, edits);
    if (!await defer()) {
      // Context and conversation settings restart the runtime once, before the scheduling update.
      if (Object.keys(preferences).length) await applyPreferences(preferences);
      return applyQueue(settings, expectedRevision, runtimeParameters, edits, { licenseVerified: true });
    }
    const state = update({ requestSchedulingRevision: expectedRevision + 1,
      pendingSettings: validatePendingSettings(withoutTripleWhenFilesOff({ ...current.pendingSettings, ...preferences,
        requestScheduling: settings, ...(runtimeParameters ? { runtimeParameters, runtimeParameterSources: sources } : {}) })) });
    return { state, persistedRevision: state.requestSchedulingRevision, appliedRevision: null, applyState: "pending-activation" };
  }
  const clear = keys => {
    const pendingSettings = { ...stateStore.read().pendingSettings };
    for (const key of keys) delete pendingSettings[key];
    return update({ pendingSettings });
  };
  return {
    preference: (key, value) => serialize(async () => {
      validatePreference(key, value);
      if (!await defer()) return applyPreference(key, value);
      const pendingSettings = withoutTripleWhenFilesOff({ ...stateStore.read().pendingSettings, [key]: value });
      return update({ pendingSettings: validatePendingSettings(pendingSettings) });
    }),
    queue: (value, expectedRevision, parameters, edits) => serialize(() => saveQueue(value, expectedRevision, parameters, edits)),
    /** Runtime parameters page: scheduling, parameters and context/conversation settings in one save. */
    settings: (preferences, value, expectedRevision, parameters, edits) => serialize(async () => {
      validatePreferences(preferences);
      return saveQueue(value, expectedRevision, parameters, edits, preferences);
    }),
    apply: () => serialize(async () => {
      await license.assertActive();
      if (!ready()) throw new Error("Initialize the connection before applying saved settings / 请先完成连接配置");
      assertIdle();
      // Context and conversation settings apply together in one setup run.
      const saved = stateStore.read().pendingSettings ?? {};
      const batch = Object.fromEntries(RUNTIME_PREFERENCE_KEYS.filter(key => Object.hasOwn(saved, key)).map(key => [key, saved[key]]));
      if (Object.keys(batch).length) {
        // The license was verified just above; later steps verify again before each application.
        validatePreferences(batch);
        await applyPreferences(batch);
        clear(Object.keys(batch));
      }
      // Remaining single preferences; a legacy triple flag follows the file fallback applied above.
      for (const key of PREFERENCE_KEYS) {
        const pending = stateStore.read().pendingSettings ?? {};
        if (!Object.hasOwn(pending, key)) continue;
        validatePreference(key, pending[key]);
        await license.assertActive(); assertIdle();
        await applyPreference(key, pending[key]);
        clear([key]);
      }
      const state = stateStore.read(), pending = state.pendingSettings ?? {};
      if (pending.requestScheduling || pending.runtimeParameters) {
        await license.assertActive(); assertIdle();
        const result = await applyQueue(pending.requestScheduling ?? state.requestScheduling,
          state.requestSchedulingRevision, pending.runtimeParameters, pending.runtimeParameterSources, { licenseVerified: true });
        if (result.applyState === "apply-failed") throw new Error("Saved settings could not be applied; retry after checking the runtime / 设置应用失败，请检查运行状态后重试");
        clear(["requestScheduling", "runtimeParameters", "runtimeParameterSources"]);
      }
      return stateStore.read();
    }),
  };
}
module.exports = { createPendingSettings };
