# 私有离线签发工具

Git 跟踪本工具的源码、测试、文档、Windows 桌面版和命令行版。签发工具不放入客户安装包。维护者须单独保管私钥、口令和签发记录，密钥目录应放在仓库之外。正式密钥由维护者在工具中创建并备份，只向发布流程提供配套公钥。

算法、密钥管理、有效期规则及正式构建配置集中在 [维护说明](MAINTAINER.md)，不放入主项目公开文档。

## 日常使用（Windows x64）

双击 `dist/windows/Web2Harness-LicenseIssuer.exe` 即可，无需安装 Bun、Node.js 或 Electron。它是免安装桌面程序；不要直接打开 `index.html`，该文件只是桌面界面资源，浏览器没有本地签发接口。

界面全中文，使用紧凑表单、标准分组和底部状态栏。背景、面板、输入框、按钮及文字颜色来自主项目 `launcher/src/tokens.css`，每次开发启动或构建时同步。

图标保留主项目标志，在右下角增加金色钥匙角标，区分签发工具。私有 `issuer-icon.svg` 为派生源图，`render-icon.mjs` 生成透明PNG及16–256像素ICO，不修改主项目图标。

1. 首次点击「新建密钥」，选择正式发行，填写密钥编号及至少16位密码，确认密码后选择保管目录。生成加密私钥及配套公钥；同一组密钥可为多个客户签发。私钥、密码分别备份，配套公钥用于构建客户端。
2. 日常点击「打开私钥」，选择已有私钥，输入密码和客户设备码。
3. 有效期默认永久，也可选择按天/按月及正整数数量。Luxon 根据当前签发时刻、北京时间执行日历运算，自动处理月底和闰年。
4. 点击「生成授权码」，下方「签发结果」显示授权码和实际到期时间，可以复制或保存 `.w2h` 文件。内部备注只写入本地签发记录。生成失败会清空旧结果，避免误发。

设备码旁的「获取方式」提供两条命令及复制按钮。让客户在自己的电脑运行：未安装客户端时，先发送 `output/device-code/Web2Harness-DeviceCode.exe`，由其在工具目录运行 `.\Web2Harness-DeviceCode.exe`；已可使用CLI时运行 `web2harness license device`。两者输出同一设备码。

## 开发与构建

在项目根目录运行：

```powershell
bun install --cwd tools/license-issuer --frozen-lockfile
bun run --cwd tools/license-issuer start
bun run --cwd tools/license-issuer test
bun run --cwd tools/license-issuer typecheck
bun run --cwd tools/license-issuer package:win
```

打包复用项目已有的 Electron 与构建器。仅复制明确列出的界面文件、编译后的签发核心、图标与许可材料；私钥、签发记录、测试数据和浏览器状态均不打包。不创建系统服务、文件关联或安装卸载项。

本地构建清单 `dist/windows/build.json` 中的 `executable` 和 `unpacked` 都以清单所在目录为基准。生成清单时若没有解包目录，`unpacked` 为 `null`。清单不提交到 Git。

```powershell
bun run --cwd tools/license-issuer smoke-cli.ts
node tools/license-issuer/smoke-gui.mjs
node tools/license-issuer/smoke-portable.mjs
```

签发 smoke 仅使用开发测试密钥；GUI 检查创建自己的窗口并自动关闭，证据保存在本目录忽略的 `dist/`。`smoke-gui.mjs` 可接收 `win-unpacked/Web2Harness-LicenseIssuer.exe` 的绝对路径验证打包的全部签发功能。单文件免安装启动器不转发Node调试器输出，使用 `smoke-portable.mjs` 验证其实际解包启动、桌面接口和正常关闭；该检查为子进程仅保留系统PATH，确认无需另装JS运行环境。

命令行程序为 `dist/Web2Harness-LicenseIssuer-CLI.exe`，与桌面程序区分。它支持 `init` / `issue`，JSON 配置从标准输入读取。`init` 字段为 `directory,password,keyId,purpose`；`issue` 为 `privateKeyFile,password,keyId,deviceCode,validity,note,output`。`validity` 可省略（永久），或 `{ "kind": "days", "amount": 30 }`、`{ "kind": "months", "amount": 3 }`。口令不应放入命令参数、环境变量或Shell历史，CLI不覆盖已有输出文件。

工具能防止无私钥者伪造签名，不承诺离线客户端无法被修改、快照恢复或系统时钟回拨。签发工具与正式密钥永远不发送给客户。
