const { app, BrowserWindow, ipcMain, dialog, clipboard, nativeTheme } = require("electron");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const fs = require("node:fs");

app.setName("Web2Harness License Issuer");
app.setAppUserModelId("dev.web2harness.private-license-issuer");
nativeTheme.themeSource = "dark";
app.setPath("userData", process.env.WEB2HARNESS_ISSUER_DATA || path.join(app.getPath("appData"), "Web2Harness-LicenseIssuer"));
let window, selectedKey = null, lastIssued = null;
const keySummary = file => {
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(file), "public-keys.json"), "utf8"));
  if (!manifest.keys || Object.keys(manifest.keys).length !== 1) throw new Error("Choose the original issuer manifest containing one signing key");
  return { keyId: Object.keys(manifest.keys)[0], purpose: manifest.purpose, name: path.basename(path.dirname(file)), path: file };
};

app.whenReady().then(async () => {
  const coreFile = app.isPackaged ? path.join(__dirname, "issuer-core.mjs") : process.env.WEB2HARNESS_ISSUER_CORE || path.join(__dirname, "dist", "issuer-core.mjs");
  const core = await import(pathToFileURL(coreFile).href);
  window = new BrowserWindow({ width: 840, height: 780, minWidth: 740, minHeight: 730, backgroundColor: "#1b1f24", autoHideMenuBar: true,
    title: "Web2Harness 授权签发工具", icon: path.join(__dirname, "icon.ico"),
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  window.setMenu(null);
  window.webContents.on("preload-error", () => { dialog.showErrorBox("授权工具启动失败", "桌面接口加载失败，请重新解压完整程序后运行 EXE。"); app.quit(); });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_details, callback) => callback({ cancel: true }));
  const handle = (name, action) => ipcMain.handle(`issuer:${name}`, async (event, input) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error("Untrusted issuer request");
    try { return await action(input); }
    catch (error) { throw new Error(error instanceof SyntaxError ? "Invalid issuer data" : error.message || "Issuer operation failed"); }
  });
  handle("select-key", async () => {
    const result = await dialog.showOpenDialog(window, { title: "选择签发私钥", properties: ["openFile"], filters: [{ name: "加密私钥", extensions: ["pem"] }] });
    if (result.canceled) return null;
    const info = keySummary(result.filePaths[0]);
    selectedKey = result.filePaths[0]; lastIssued = null;
    return info;
  });
  handle("initialize", async input => {
    const result = await dialog.showOpenDialog(window, { title: "选择私钥保存目录", properties: ["openDirectory", "createDirectory"] });
    if (result.canceled) return null;
    if (!input || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(input.keyId)) throw new Error("Invalid key ID");
    const directory = path.join(result.filePaths[0], `issuer-${input.keyId}`);
    core.initializeIssuer(directory, input.password, input.keyId, input.purpose);
    selectedKey = path.join(directory, "signing-private.pem"); lastIssued = null;
    return keySummary(selectedKey);
  });
  handle("preview", validity => core.calculateDates(validity));
  handle("copy-device-command", kind => {
    const commands = { standalone: ".\\Web2Harness-DeviceCode.exe", installed: "web2harness license device" };
    if (!Object.hasOwn(commands, kind)) throw new Error("Unknown device-code command");
    clipboard.writeText(commands[kind]);
  });
  handle("issue", input => {
    lastIssued = null;
    if (!selectedKey) throw new Error("Select a signing key first");
    const info = keySummary(selectedKey);
    lastIssued = core.issueLicense({ ...input, keyId: info.keyId, privateKeyFile: selectedKey });
    return lastIssued;
  });
  handle("copy", () => { if (!lastIssued) throw new Error("Generate a license first"); clipboard.writeText(lastIssued.code); });
  handle("save", async () => {
    if (!lastIssued) throw new Error("Generate a license first");
    const result = await dialog.showSaveDialog(window, { defaultPath: `license-${lastIssued.payload.licenseId}.w2h`, filters: [{ name: "Web2Harness 授权文件", extensions: ["w2h"] }] });
    if (result.canceled) return false;
    fs.writeFileSync(result.filePath, `${lastIssued.code}\n`, { mode: 0o600 });
    return true;
  });
  await window.loadFile(path.join(__dirname, "index.html"));
}).catch(() => { dialog.showErrorBox("授权工具启动失败", "无法加载签发程序，请重新打开完整的 Windows EXE。"); app.exit(1); });
app.on("window-all-closed", () => app.quit());
