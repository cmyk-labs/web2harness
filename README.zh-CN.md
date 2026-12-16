<p align="center">
  <img src="assets/readme/hero.zh-CN.svg" width="960" alt="WEB2HARNESS · CHATGPT WEB × CODEX — 用 Web 模型推理。让 Codex 把事做完。你的 ChatGPT 订阅。你的 Codex 工作流。让可用的 Web 模型参与更多实际任务。">
</p>

**Web2Harness** — 在 Codex 中使用 ChatGPT 网页版模型，包括账号有权使用的 Pro，支持原生工具调用、任务上下文、流式响应和图片输入。可选实验性三倍上下文预算。默认采用原生工具模式，无需 MCP 连接器或隧道。

> [!IMPORTANT]
> **停更声明**
>
> 自 [2026 年 12 月 14 日](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)起，OpenAI 开始面向 ChatGPT Plus、Pro 和 Business 用户分批推行共享额度。新规则下，ChatGPT 网页版的高阶推理和高级模型与 Codex 共用同一份额度。
>
> 鉴于这一变化，**Web2Harness 自 2026 年 12 月 17 日起停止更新与维护**。

<p align="center">
  <a href="https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-win-x64.exe"><img src="assets/readme/download-windows.svg" width="224" height="64" alt="Windows · x64 · 最新正式版"></a>&nbsp;
  <a href="https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-mac-arm64.dmg"><img src="assets/readme/download-macos.svg" width="224" height="64" alt="macOS · Apple silicon · 最新正式版"></a>&nbsp;
  <a href="https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-linux-x64.AppImage"><img src="assets/readme/download-linux.svg" width="224" height="64" alt="Linux · x64 · 最新正式版"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#how-it-works">工作原理</a> · <a href="#get-started">快速开始</a> · <a href="#modes">工具模式</a> · <a href="#features">功能与偏好</a> · <a href="#development">源码运行</a> · <a href="#faq">常见问题</a>
</p>

<div id="overview"></div>
<a id="features"></a>

## 能做什么

在 Codex 中选择 **(Web)** 模型，即可使用已登录 ChatGPT 账号的网页模型完成仓库分析、代码修改、命令检查和本地文件处理。任务仍在 Codex 中进行，工具继续遵守当前任务的沙箱与审批规则。

| 功能 | 使用效果 |
| --- | --- |
| Web 模型与思考强度 | 在原有 Codex 模型之外增加账号可用的 Web 模型，包括账号有权使用的 Pro，并提供各模型支持的强度选项。 |
| 工具执行 | 原生模式保留 Codex Code Mode 与带命名空间的自定义工具，由 Codex 执行当前任务允许的文件读取、代码修改和命令。 |
| 连续对话 | 同一任务的工具往返和后续追问可复用符合条件的网页会话，减少重复发送上下文。 |
| 聊天历史与任务上下文 | 新配置默认使用临时聊天。自动 Sol/Pro 路由默认采用网页安全预算并开启上下文文件兜底，可选标准预算或实验性三倍预算。Luna 与手动路由使用标准预算。 |
| 流式响应 | 支持向 Codex 返回流式响应。原生工具模式会在网页回答结束并完成解析校验后，再返回正文与工具调用。 |
| 图片与附件 | 自动交互可发送图片、PDF、UTF-8 文本和源码。超出单条消息容量的上下文优先分段发送并逐段确认，无法分段时按设置使用文件兜底。所选技能也可作为文本附件发送。 |
| 模型切换与子代理 | 在任务中切换原生与 Web 模型，并按所选兼容协议委派子代理任务。 |
| 桌面管理 | 在应用内完成登录、模式配置、连接检查、运行诊断和安全日志导出。 |

**2.2.0 更新：**优化窗口尺寸与登录恢复，新增浏览器输入保护及确认后手动解除、可配置运行参数和原生工具上下文恢复。2.2.0 当时为支持的自动模式引入了标准预算和上下文文件传输。升级时保留用户明确选择的偏好。同步改进错误处理、工具控制、响应终态、配置持久化和更新进程启动检查。验收范围与已知限制见[版本更新记录](#release-history)及[发布说明](.github/release-notes.md)。

可用模型与档位取决于登录账号和浏览器检查结果。详见[配置与模型参考](docs/reference.zh-CN.md)；应用不会放宽账号限制或解锁未开放的模型。

[观看演示](#demo) · [快速开始](#get-started) · [查阅手册](#documentation)

<a id="product-overview"></a>

## 产品介绍

<p align="center">
  <a href="assets/posters/web2harness-overview.zh-CN.png"><img src="assets/posters/web2harness-overview.zh-CN.png" width="49%" alt="Web2Harness 产品介绍与架构海报"></a>
  <a href="assets/posters/web2harness-features.zh-CN.png"><img src="assets/posters/web2harness-features.zh-CN.png" width="49%" alt="Web2Harness 功能与上手指南海报"></a>
</p>

<a id="modes"></a>

## 选择工具模式

首次使用建议选择**原生工具 + 自动交互**。

| 模式 | 如何执行任务 | 配置要求 |
| --- | --- | --- |
| **原生工具，默认** | 自动发送网页请求，将校验后的工具请求交给 Codex 执行。 | 登录 ChatGPT 并应用配置；无需 MCP 连接器或隧道。 |
| **MCP Bridge** | 通过 ChatGPT 连接器、隧道和本地 MCP 服务，把请求交给活动 Codex 任务。 | 另需隧道凭据和匹配的连接器；支持自动或手动交互。 |
| **仅浏览器，CLI 提供** | 返回网页模型回答，不执行本地工具。 | 通过 CLI 配置，并保持浏览器会话可用。 |

**自动／手动是网页交互方式**。自动由应用发送提示词；手动由操作者在 ChatGPT 中粘贴并发送，仅适用于 MCP Bridge。配置步骤见[使用手册](docs/user-guide.zh-CN.md)。

<a id="demo"></a>

## 演示与任务示例

演示展示在 Codex 中选择 Web 模型与思考强度，并通过原生工具分析项目的过程。

<p align="center">
  <img src="assets/demos/demo.gif" width="960" alt="在 Codex 中选择 Web 模型与思考强度，通过原生工具分析项目的演示">
</p>

首次连接后，可以在 Codex 中尝试：

> 列出这个项目的顶层文件，解释主要入口和启动流程，先不要修改文件。

需要实际修改时，可以明确任务和验收条件：

> 检查这个项目的启动流程，修复一个能够复现的问题。运行相关测试，并说明修改内容、测试结果和仍未验证的部分。

一次任务通常会经历：**选择 Web 模型 → 提交任务 → 网页模型回答或请求工具 → Codex 审批并执行 → 返回结果并继续推理**。工具可能调用多轮，完成情况应以实际文件变化、命令输出和测试结果判断。

<div id="get-started"><a id="quick-start"></a></div>
<a id="installation"></a>

## 快速开始

准备好本机可用的 Codex 和能登录的 ChatGPT 账号。顶部按钮直接下载 Windows x64、macOS Apple silicon 或 Linux x64 安装包。macOS Intel、Linux arm64 及其他下载项见 [v2.6.0 发布页](https://github.com/cmyk-labs/web2harness/releases/tag/v2.6.0)。下载后可用 [SHA-256 校验和](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/checksums.txt) 核对文件。已安装的应用可在「关于」中检查更新。安装方式与平台要求见[使用手册](docs/user-guide.zh-CN.md)，也可从[源码运行](#development)。

1. **启动 Web2Harness**。使用与你的平台、架构匹配的安装包，或从源码启动。未激活时先打开「产品授权」，其他页面仍可浏览。输入发行方提供的本机授权码后启用受保护操作，首次语言选择在激活后进行；从 1.x 升级也需要激活，详见[授权说明](docs/licensing.zh-CN.md)。
2. **完成浏览器登录**。打开「连接与模型」，在应用浏览器中登录 ChatGPT，运行「检查连接」。
3. **应用配置**。选择「原生工具」和「自动」，然后选择「应用配置」。
4. **选择 Web 模型**。按提示刷新 Codex 模型目录或重启受影响的客户端，选择带 **(Web)** 标记的模型及其支持的思考强度。
5. **开始任务**。先尝试上面的只读示例，确认回答及工具结果能返回 Codex。使用集成期间保持 Web2Harness 运行。

集成成功后，Codex 保留原生模型并增加可用 Web 模型。出现问题时，按[故障排查](docs/troubleshooting.zh-CN.md)检查失败环节。

<a id="how-it-works"></a>

## 工作原理

![Codex 通过本地 Web2Harness 服务访问 ChatGPT Web；工具仍由 Codex 执行。](assets/diagrams/system-context.zh-CN.svg)

Web2Harness 管理浏览器会话，并在 Codex 请求与网页模型响应之间转换格式。默认的原生工具模式将经过校验的工具请求返回 Codex，工具结果进入后续推理。MCP Bridge 使用连接器与隧道传递工具请求。

组件职责、调用时序、会话复用和数据边界见[架构设计](docs/architecture.zh-CN.md)。

<a id="development"></a>

## 从源码运行

项目源码位于 [cmyk-labs/web2harness](https://github.com/cmyk-labs/web2harness)。源码运行需要 Bun 1.4.0，以及 Node.js 22.12.0 或更高版本。在已有源码目录的根目录执行：

```bash
bun install --frozen-lockfile
bun install --cwd launcher --frozen-lockfile
bun run app
```

修改代码或验证修复时，使用独立 DEV 配置启动：

先按[授权说明](docs/licensing.zh-CN.md)准备独立测试授权和公钥清单。源码运行需设置 `WEB2HARNESS_LICENSE_KEYS_FILE`，正式构建会将公钥固化到运行时。

```bash
bun run dev:launcher
```

开发环境准备、独立登录和隔离验收见[开发指南](docs/development.zh-CN.md)。打包及安装验收见[发布手册](docs/release.zh-CN.md)。

<a id="faq"></a>

## 常见问题

- **使用网页模型会影响 Codex 的可用额度吗？** 如果你的账号已启用[共享额度](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits)，使用高阶推理或高级模型会消耗这份额度。Instant 文字聊天不计入额度，但自动切换到高阶推理的部分会计入。可在 ChatGPT 的「设置 → 用量」中查看剩余额度和重置时间。
- **实验性三倍预算会增加网页模型的实际容量吗？** 支持的自动 Sol/Pro 路由开启文件兜底后，可将标准目录窗口和压缩阈值扩大至三倍。账号限制和内容召回仍取决于网页模型。上下文放得进单条消息时直接内联发送。编码后超过 32 KiB 仍可内联或分段发送。只有两种方式都不可行且已开启兜底时，才会作为 TXT 附件发送。详见[上下文预算与文件传输](docs/reference.zh-CN.md#context-files)。
- **原有 Codex 模型还能用吗**？可以，Web 模型是新增入口。应用管理路由期间，原生请求也经过本地服务；需要停用应用时，先按[使用手册](docs/user-guide.zh-CN.md)移除集成。
- **保存到历史就一定复用同一个网页聊天吗**？两者独立。保存历史决定 ChatGPT 是否保留记录；会话复用还取决于模式、任务归属和上下文连续性。
- **为什么模型与强度选项和别人不同**？目录根据账号能力生成；上下文预算不同的 Instant 和 Thinking 可能分开显示。准确映射见[配置与模型参考](docs/reference.zh-CN.md)。

<a id="release-history"></a>

## 版本更新记录

按版本记录用户可见的功能、修复与兼容性变化，最新版本在前。

| 版本 | 日期 | 更新内容 |
| --- | --- | --- |
| 2.6.0 | 2026-12-17 | 大段上下文可分段发送并逐段确认，原生压缩保留任务目标与委派信息。支持集中应用上下文和会话设置、查看退出进度及强制退出。优化安装升级、模型菜单恢复、目录刷新和工具交付。 |
| 2.5.6 | 2026-10-22 | 补齐中文推理档位识别，授权无效时开放配置并保留执行限制，明确启动开关命名，修复隐藏附件控件识别及已知元数据删除帧兼容。独立主会话三子任务70次请求全部交付；配置一致性及数组补丁边界审查问题仍为已知限制。 |
| 2.5.5 | 2026-10-22 | 改进发送兜底、严格模型菜单恢复、响应与工具交付诊断、队列重连和单页面故障隔离；新增可选MCP v2宿主提交身份，升级Electron。已执行认证Native Tools、MCP／Zero Risk及独立主会话三子任务验收；历史未知根因与人工安装验收缺口保留。 |
| 2.5.4 | 2026-10-22 | 修复成功完成时公开进度尾段丢失；串联首次中断、请求、队列尝试和辅助进程，保留模型状态历史及有界故障上下文并纳入诊断导出。保持Codex工具、权限和等待行为；历史连接重置与模型校验失败根因仍未证实。 |
| 2.5.3 | 2026-10-21 | 区分浏览器连接与发送阻断，保留结构化错误，使过时检查结果失效；保留阻断摘要并提供受保护的队列恢复，保持Codex原生工具与未知发送保护。 |
| 2.5.2 | 2026-10-21 | 点击优先，在实际输入前增加受保护的Enter兜底；保留输入失败证据、展示队列发送阶段，改进暂停计时与模型标题精确核验。历史事故底层原因仍未证实。 |
| 2.5.1 | 2026-10-21 | 区分附件观察未确认与上传失败；有界补读原处理响应，保护取消和超时终态，避免对永久失败重传，增加附件阶段与公开正文交付摘要；更新Vite安全补丁。历史超时底层原因仍未全部证实。 |
| 2.5.0 | 2026-10-20 | 等待网页生成完成后提取完整正文；拆分操作超时，普通上传失败重传一次；扩展原生搜索、附件、原始音频与WebSocket续接，验证结构化输出、图片编辑及任务追加指令；大窗口保持正常控件比例，统一浏览器窗口栏。既有兼容边界继续明确保留。 |
| 2.4.0 | 2026-10-17 | 修复托盘及桌面快捷方式无法唤起隐藏窗口；自动回收旧运行时，保留当前版、一个回退版及使用中／恢复引用版本；新增存储占用展示和缓存清理，统一辅助日志轮转，精简安装包资源。 |
| 2.3.1 | 2026-10-17 | 修复新增应用目录导致无法彻底卸载的问题；完善默认目录归属标记缺失、目录已删除及清理失败重试；避免重复写入无变化的安装记录；下载按钮直达对应平台安装包。 |
| 2.3.0 | 2026-10-17 | 浏览器空闲、登录及手动页面默认禁止操作；固定标准／三倍上下文预算；新增MCP冷却调度与传输健康恢复；改进网页回复完整性、原生工具交付和当前／历史诊断展示。 |
| 2.2.0 | 2026-10-16 | 优化窗口尺寸、登录恢复和关于页展示；新增浏览器输入保护及确认后手动解除、可配置运行参数与原生工具上下文重同步。统一上下文默认值和偏好来源保存，改进错误原因、工具控制、JSON/SSE终态、配置持久化及更新进程启动检查。 |
| 2.1.0 | 2026-10-16 | 新增全局网页请求队列及并发、排队超时和发送间隔设置；改进多代理工具交接、保留会话输入准备与模型目录恢复；支持完整长上下文TXT附件并改进请求诊断。 |
| 2.0.0 | 2026-10-10 | 统一桌面布局与用量展示；运行日志支持原始 JSON、全局搜索、关联请求及可配置分页；新增按日期导出诊断包，补全关键事件与脱敏记录，优化大量日志的查询和显示性能。 |
| 1.2.0 | 2026-10-09 | 适配 GPT-6、GPT-5.6 Sol 系列与思考档位，增加按模型汇总的本地用量及可恢复发送回执；新配置默认临时聊天。修复浏览器视口、重复段落及公式提取，更新安全依赖。 |
| 1.1.1 | 2026-10-05 | 保留 Codex 原始上下文、工具声明、命名空间、调用范围及 exec 原文，桥接传输协议独立组织；续聊校验历史前缀，不支持的内容明确报错、不静默裁剪。升级后需刷新 MCP 工具定义。修复并行任务自动切页打断模型选择的问题，新增三项每次发布必测的真实能力验收用例。 |
| 1.1.0 | 2026-10-05 | 保留原生 Code Mode、带命名空间的自定义工具、输入格式与调用身份。内联 PDF／文本／源码通过真实附件传输，保留图片清晰度参数。新增手动及定时检查更新、检查时间、下载进度、异步校验与可读日志说明。 |
| 1.0.2 | 2026-10-05 | 新增侧栏蓝色更新提醒，同步显示下载／安装状态。Windows 更新使用独立安装进度窗口，完成后重新打开应用；快捷方式图标保存到应用替换目录之外，并记录安装阶段耗时。修复套餐参考下拉列表深色配色，默认参考 Pro $200。由 1.0.1 等旧更新程序升级的那一次仍沿用原静默流程，新进度窗口用于后续更新。 |
| 1.0.1 | 2026-10-05 | 保存的聊天统一使用创建时间、固定任务名和对话／压缩独立编号；增量续聊发送前核验保存会话的对话 ID，工具往返时重新建立自有页面的可用尺寸，保持会话复用。默认记录本地用量，按模型展示滚动统计与官方公开上限参考，明确标注官方周期未确认；健康检查使用易懂名称与明确状态，修正原生工具诊断提示并持久保留漏记告警。 |
| 1.0.0 | 2026-10-04 | Web2Harness 初始版本。按账号能力向 Codex 提供 Web 模型与思考强度，默认使用原生工具，支持会话复用、聊天历史保存及上下文管理。提供 MCP Bridge、仅浏览器模式，以及支持中英文的桌面工作区、连接设置、运行控制和诊断功能。支持 Windows、macOS、Linux 原生打包，Windows 在安装阶段准备运行环境，重复启动执行轻量检查。 |

<a id="documentation"></a>

## 文档导航

初次使用从使用手册开始；遇到异常直接查故障排查，其余手册按需阅读。

| 需要了解什么 | 手册 |
| --- | --- |
| 安装、连接、模式配置、日常操作、升级与卸载 | [使用手册](docs/user-guide.zh-CN.md) |
| 启动、模型目录、任务执行或安装异常 | [故障排查](docs/troubleshooting.zh-CN.md) |
| 设置默认值、模型强度、上下文预算、命令与数据位置 | [配置与模型参考](docs/reference.zh-CN.md) |
| 系统组件、请求流程、会话生命周期及权限边界 | [架构设计](docs/architecture.zh-CN.md) |
| 源码开发、贡献评审、隔离测试、命名与文档维护 | [开发手册](docs/development.zh-CN.md) |
| 构建、打包、验收、发布、回滚与安全维护 | [发布手册](docs/release.zh-CN.md) |
| 能力用例、人工验收记录与扩展方式 | [能力验收用例](docs/acceptance-tests.zh-CN.md) |
| 正文交付调查、历史失败、分析结论与对应证据 | [调查归档 · 2026-10-19](docs/investigations/2026-10-19-answer-delivery/README.zh-CN.md) |

提交变更见[参与贡献与评审](docs/development.zh-CN.md#contributing)；私密报告见[报告漏洞](docs/release.zh-CN.md#vulnerability-reporting)；自动化代理遵守[仓库协作规则](AGENTS.zh-CN.md)。


<a id="project-notes"></a>

## 项目说明

Web2Harness 是独立开源研究项目，用于技术研究、学习和实验，不建议用于生产环境。本项目与 OpenAI 无关联，也未获得 OpenAI 的授权、赞助或背书。浏览器集成依赖 ChatGPT 界面和服务行为。请使用本人拥有或获授权的账户，并遵守适用的服务条款和工作区政策。

本项目基于 [miuuyy/codex-chatgpt-web](https://github.com/miuuyy/codex-chatgpt-web) 的提交 `7579422` 继续开发，该提交为 2026 年 9 月 23 日的 6.0.0 代码基线。Web2Harness 独立维护应用身份、文档和发布生命周期。

本项目采用 [MIT 许可证](LICENSE)。原始版权声明与 MIT 许可全文保存在 [LICENSES/codex-chatgpt-web-MIT.txt](LICENSES/codex-chatgpt-web-MIT.txt)，根目录许可证标识 Web2Harness 的后续贡献。研究用途的项目定位不改变许可证授予的权限。
