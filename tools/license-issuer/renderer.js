const byId = id => document.getElementById(id);
const api = window.issuer;
const available = Boolean(api && ["select-key", "initialize", "preview", "issue", "copy", "save", "copy-device-command"].every(name => typeof api[name] === "function"));
let busy = false, keySelected = false, hasResult = false, previewRevision = 0;
const validity = () => byId("validity").value === "permanent" ? { kind: "permanent" } : { kind: byId("validity").value, amount: Number(byId("amount").value) };
const dateLabel = value => value === null ? "永久" : new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + "（北京时间）";
const message = (text, error = false, target = "message") => { byId(target).textContent = text; byId(target).dataset.error = String(error); };
const updateControls = () => {
  document.querySelectorAll("[data-native]").forEach(element => { element.disabled = !available || busy; });
  byId("issue").disabled = !available || busy || !keySelected;
  byId("copy").disabled = byId("save").disabled = !available || busy || !hasResult;
  byId("amount").disabled = !available || busy || byId("validity").value === "permanent";
};
const clearResult = () => { hasResult = false; byId("code").value = ""; byId("issued-expiry").textContent = "尚未生成授权"; };
const selected = info => {
  if (!info) return;
  keySelected = true; clearResult();
  byId("key-file").value = info.path;
  byId("key-status").textContent = `编号：${info.keyId}    用途：${info.purpose === "production" ? "正式发行" : "开发测试"}`;
  byId("password").value = "";
  message("私钥已选择，请填写客户授权信息。");
};
const errorText = error => {
  const text = String(error?.message || "操作失败，请重试。").replace(/^Error invoking remote method '[^']+': Error: /, "");
  if (text.includes("Unable to unlock")) return "私钥密码错误，或私钥文件无法解锁。";
  if (text.includes("Web2Harness license:")) return "设备码格式不正确，请粘贴客户提供的完整设备码。";
  if (text.includes("Validity must")) return "有效期必须是正整数，最多 36500 天或 1200 个月。";
  if (text.includes("EEXIST")) return "同名密钥目录已存在，请更换编号或保存位置。";
  if (text.includes("ENOENT")) return "文件不存在，请确认私钥及配套公钥文件都在原目录。";
  if (text.includes("encrypted signing private key")) return "请选择加密的签发私钥文件。";
  if (text.includes("does not match the public manifest")) return "私钥与公钥清单中的密钥编号不匹配。";
  if (text.includes("original issuer manifest")) return "请选择含一组签发密钥的原始公钥清单对应的私钥。";
  if (text.includes("Invalid key ID")) return "密钥编号只能使用英文字母、数字、下划线和短横线。";
  if (text.includes("at least 16")) return "私钥密码至少需要 16 位。";
  return /[\u4e00-\u9fff]/.test(text) ? text : "操作失败，请检查所选文件及输入后重试。";
};
const run = async (action, target = "message") => {
  if (busy || !available) return;
  busy = true; updateControls(); message("", false, target);
  try { await action(); }
  catch (error) { message(errorText(error), true, target); }
  finally { busy = false; updateControls(); }
};
const preview = async () => {
  const revision = ++previewRevision;
  const kind = byId("validity").value;
  byId("amount-unit").textContent = kind === "days" ? "天" : kind === "months" ? "个月" : "无需填写数量";
  byId("amount").max = kind === "days" ? "36500" : "1200";
  updateControls();
  if (!available) return;
  try { const dates = await api.preview(validity()); if (revision === previewRevision) byId("preview").textContent = dateLabel(dates.expiresAt); }
  catch { if (revision === previewRevision) byId("preview").textContent = "请输入有效的正整数"; }
};
byId("validity").addEventListener("change", preview);
byId("amount").addEventListener("input", preview);
byId("new-key").onclick = () => { message("", false, "create-message"); byId("new-key-dialog").showModal(); };
byId("device-help").onclick = () => byId("device-dialog").showModal();
byId("help").onclick = () => byId("help-dialog").showModal();
document.querySelectorAll("[data-close]").forEach(button => { button.onclick = () => { if (!busy) byId(button.dataset.close).close(); }; });
document.querySelectorAll("dialog").forEach(dialog => { dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); }); });
byId("new-key-dialog").addEventListener("close", () => { byId("new-password").value = byId("confirm-password").value = ""; });
document.querySelectorAll("[data-device-command]").forEach(button => {
  button.onclick = () => run(async () => { await api["copy-device-command"](button.dataset.deviceCommand); message("命令已复制，可发给客户。", false, "device-command-status"); }, "device-command-status");
});
byId("select-key").onclick = () => run(async () => selected(await api["select-key"]()));
byId("new-key-form").onsubmit = event => {
  event.preventDefault();
  if (byId("new-password").value !== byId("confirm-password").value) { message("两次输入的密码不一致。", true, "create-message"); return; }
  void run(async () => {
    try {
      const info = await api.initialize({ keyId: byId("key-id").value.trim(), purpose: byId("purpose").value, password: byId("new-password").value });
      if (info) { selected(info); byId("new-key-dialog").close(); message("密钥已创建。请备份私钥与密码，并将配套公钥用于客户端构建。"); }
    } finally { byId("new-password").value = byId("confirm-password").value = ""; }
  }, "create-message");
};
byId("issue").onclick = () => run(async () => {
  clearResult();
  try {
    if (!byId("device").value.trim()) throw new Error("请先填写客户设备码。");
    if (!byId("password").value) throw new Error("请输入私钥密码。");
    const result = await api.issue({ deviceCode: byId("device").value.trim(), validity: validity(), password: byId("password").value, note: byId("note").value });
    byId("code").value = result.code; hasResult = true;
    byId("issued-expiry").textContent = `到期：${dateLabel(result.payload.expiresAt)}`;
    message("授权已生成，可复制或保存后交给客户。");
  } finally { byId("password").value = ""; }
});
byId("copy").onclick = () => run(async () => { await api.copy(); message("授权码已复制。"); });
byId("save").onclick = () => run(async () => { if (await api.save()) message("授权文件已保存。"); });
if (!available) { byId("desktop-error").hidden = false; message("桌面接口未加载，请使用 EXE 启动工具。", true); }
updateControls();
