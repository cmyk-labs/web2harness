## 简体中文

Web2Harness 2.6.0（`v2.6.0`）改进了长任务的上下文传递、桌面退出和原生工具交付。

- **长上下文**　自动交互会将超出单条消息容量的上下文分段发送，逐段确认后再提交任务。无法分段时，按用户设置使用上下文文件兜底。原生压缩会保留任务目标和已委派任务的信息。
- **桌面与安装**　上下文和会话设置可一次应用。退出时显示清理进度，必要时可强制退出。安装和升级减少了逐文件校验及重复迁移快捷方式的开销。
- **模型与工具**　后台标签创建和复用减少了焦点干扰。发送前若确认模型菜单意外关闭或重建，可恢复一次并重新核验模型与档位。迟到的有效模型目录允许相同请求短时复用一次。
- **响应与依赖**　改进 Pro 回答从响应流转到页面核验时的处理、工具结果交付与连接中断诊断。更新桌面依赖，修复 semver 范围解析问题。

### 验证范围与已知限制

Windows 隔离 DEV 中，GPT-6 (Web) 高档位单主任务完成了读取、原生补丁、命令断言和最终回复。4 次请求全部交付，6 次模型选择全部通过。启动预检首次刷新模型目录超时，重读后取得正确元数据。若 Codex 提示使用默认模型元数据，请先刷新目录或重启受影响的客户端。

中高难度三子任务复测仍待完成。Electron 连续测试曾出现输入保护层可见性断言失败。未完成本版本的真实安装、升级、卸载及跨平台账号验收。Windows 安装包未签名，macOS 使用临时签名，未进行 Developer ID 签名或公证。

## English

Web2Harness 2.6.0 (`v2.6.0`) improves context transfer for long tasks, desktop shutdown and native tool delivery.

- **Long conversations.** Automatic interaction sends large contexts in stages and waits for each acknowledgment before submitting the task. When staging is unavailable, the context file fallback follows your settings. Native compaction retains goals and delegated task information.
- **Desktop and installation.** Apply context and conversation settings together. The launcher shows shutdown progress and offers a force quit option. Installation and upgrades reduce repeated file checks and shortcut migration.
- **Models and tools.** Background tabs avoid unnecessary focus changes. If the model picker closes or is rebuilt during a read, selection can recover once and must verify the requested model and effort again. An identical request can briefly reuse a validated late model catalog once.
- **Responses and dependencies.** Improves page verification after a Pro stream handoff, tool delivery and diagnostics for interrupted connections. Updates desktop dependencies to address the semver range parsing advisory.

### Validation and known limitations

An isolated Windows DEV session with one GPT-6 (Web) High agent completed a file read, native patch, command assertion and final response. All four requests were delivered and all six model selections verified. The first catalog refresh timed out during startup checks. A subsequent read confirmed the required metadata. If Codex reports fallback metadata, refresh the catalog or restart the affected client before starting work.

The higher-difficulty three-agent retest remains pending. One repeated Electron test failed an input shield visibility assertion. Real installation, upgrade, uninstall and cross-platform account checks remain incomplete for this version. Windows packages are unsigned. macOS packages are ad hoc signed without Developer ID signing or notarization.

## 下载与校验 · Downloads and checksums

| 平台 · Platform | 安装包 · Installer | 更新包 · Update archive |
| --- | --- | --- |
| Windows x64 | [EXE](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-win-x64.exe) | — |
| macOS Apple silicon | [DMG](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-mac-arm64.dmg) | [ZIP](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-mac-arm64.zip) |
| macOS Intel | [DMG](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-mac-x64.dmg) | [ZIP](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-mac-x64.zip) |
| Linux x64 | [AppImage](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-linux-x64.AppImage) | — |
| Linux arm64 | [AppImage](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-linux-arm64.AppImage) | — |

[SHA-256 校验和 · Checksums](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/checksums.txt) · [完整变更 · Full changelog](https://github.com/cmyk-labs/web2harness/compare/v2.5.6...v2.6.0)
