const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("签发工具仅在 Windows x64 上打包。");
const root = path.resolve(__dirname, "../..");
const { build, Platform, Arch } = require(path.join(root, "launcher", "node_modules", "electron-builder"));
const electron = require(path.join(root, "launcher", "node_modules", "electron", "package.json"));
const workspace = path.join(__dirname, "dist", "packages", `build-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
const stage = path.join(workspace, "app");
const artifacts = path.join(workspace, "artifacts");
fs.mkdirSync(stage, { recursive: true });

// Explicit input list: never copy the source tree, keys, issuance records or test profiles.
const files = ["main.cjs", "preload.cjs", "renderer.js", "index.html", "style.css", "theme.css"];
for (const file of files) fs.copyFileSync(path.join(__dirname, file), path.join(stage, file));
fs.copyFileSync(path.join(__dirname, "dist", "issuer-core.mjs"), path.join(stage, "issuer-core.mjs"));
fs.copyFileSync(path.join(__dirname, "icon.ico"), path.join(stage, "icon.ico"));
fs.copyFileSync(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));
fs.copyFileSync(path.join(__dirname, "node_modules", "luxon", "LICENSE.md"), path.join(stage, "LUXON-LICENSE.md"));
fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ name: "web2harness-private-license-issuer", version: "1.0.0", private: true,
  main: "main.cjs", description: "Web2Harness 离线授权签发工具", author: "Web2Harness", license: "MIT" }, null, 2));
process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";

void build({ projectDir: stage, targets: Platform.WINDOWS.createTarget(["portable"], Arch.x64), publish: "never",
  config: { appId: "dev.web2harness.private-license-issuer", productName: "Web2Harness 授权签发工具",
    executableName: "Web2Harness-LicenseIssuer", electronVersion: electron.version,
    electronDist: path.join(root, "launcher", "node_modules", "electron", "dist"),
    directories: { output: artifacts }, asar: true, npmRebuild: false,
    files: [...files, "issuer-core.mjs", "icon.ico", "package.json", "LICENSE", "LUXON-LICENSE.md"],
    win: { icon: path.join(stage, "icon.ico"), signExecutable: false, artifactName: "Web2Harness-LicenseIssuer.exe" },
    portable: { requestExecutionLevel: "user" },
  },
}).then(() => {
  const output = path.join(__dirname, "dist", "windows");
  fs.mkdirSync(output, { recursive: true });
  const executable = path.join(output, "Web2Harness-LicenseIssuer.exe");
  fs.copyFileSync(path.join(artifacts, "Web2Harness-LicenseIssuer.exe"), executable);
  fs.writeFileSync(path.join(output, "使用说明.txt"), "Web2Harness 授权签发工具（Windows x64）\r\n\r\n双击 Web2Harness-LicenseIssuer.exe 即可运行，无需安装 Bun 或 Node.js。\r\n仅供发行方使用，请勿交给客户。私钥不包含在程序中。\r\n首次新建密钥，之后打开私钥，填写客户设备码及有效期并生成授权。\r\n可在“获取方式”中复制客户设备码命令。\r\n");
  const unpacked = path.join(artifacts, "win-unpacked");
  fs.writeFileSync(path.join(output, "build.json"), JSON.stringify({
    executable: path.relative(output, executable),
    unpacked: fs.existsSync(unpacked) ? path.relative(output, unpacked) : null,
    sha256: crypto.createHash("sha256").update(fs.readFileSync(executable)).digest("hex"), sourceFiles: [...files, "issuer-core.mjs"] }, null, 2));
  process.stdout.write(`Windows 桌面程序：${executable}\n`);
}).catch(error => { console.error(error.message); process.exitCode = 1; });
