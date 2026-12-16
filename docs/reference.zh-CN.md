# 配置与模型参考

[English](reference.md) | [简体中文](reference.zh-CN.md) · [项目文档](../README.zh-CN.md#documentation)

本手册集中说明配置字段、模型目录、上下文预算、数据位置和命令接口。首次连接及日常操作见[使用手册](user-guide.zh-CN.md)，设计依据和权限边界见[架构设计](architecture.zh-CN.md)。

默认值适用于新配置；现有明确设置按下文的加载和应用规则处理。模型表描述本仓库实现的路由与运行预算，不代表 OpenAI 服务可用性清单或 API 模型规格。

**本页内容**

- [配置归属与生效](#configuration-ownership)
- [运行时与启动器设置](#runtime-settings)
- [独立队列控制](#standalone-request-queue)
- [HTTP 请求正文限制](#http-body-limits)
- [模型目录与推理强度](#models)
- [上下文与传输预算](#context-budgets)
- [Responses 传输与续接](#responses-transport)
- [附件引用解析](#input-references)
- [环境与数据位置](#data-locations)
- [环境变量](#environment-overrides)
- [命令接口](#commands)
- [模型选择与失败处理](#selection-and-failure-handling)
- [实现依据](#implementation-references)

<a id="configuration-ownership"></a>

## 配置归属与生效

| 层级 | 归属与用途 | 生效方式 |
| --- | --- | --- |
| 运行配置 | 所选 Web2Harness 目录中的 `config.json`；记录浏览器宿主、工具模式、账户能力、传输、隧道及本地端点 | 启动器配置流程或支持的 setup 命令验证并写入配置。正在运行的服务不会监视任意 JSON 文件编辑。 |
| 启动器偏好 | Electron 用户数据中的 `launcher-state.json`；保存语言、窗口行为及界面状态 | 使用「偏好设置」。涉及运行时的选项会调用运行时控制器；启动器状态中的副本不是另一套独立运行配置。 |
| Codex 集成 | 所选 Codex 目录的受管理路由设置及集成日志 | 配置流程、连接控制和子代理协议控制会更新集成。按客户端重启或模型目录验证提示操作。 |
| 浏览器会话 | 所选浏览器配置及其已认证的 ChatGPT 会话 | 在该配置中登录。配置文件本身不会提供账户能力或浏览器登录状态。 |

在「连接与模型」中选择工具模式只会修改待应用选项，点击「应用配置」后才运行配置流程。上下文与对话设置在**运行参数**中保存，通过运行时控制器在一次配置事务中生效；技能作为文件等偏好设置单独生效。修改运行时传输或交互设置前，先完成或取消正在执行的回合；浏览器忙碌时，启动器会拒绝这些修改。模型目录发生变化时，对应 Codex 客户端需要刷新或重启。

CLI 的 `setup` 解析器在未传入模式参数时始终采用原生工具，即使现有配置使用其他模式。每次调用 setup 都应明确指定需要的模式。大多数可选偏好在未传入对应开关时保留现值；`--auto-approve-tool-calls` 是例外，常规 CLI setup 未提供此参数时会传入 `false`。

<a id="runtime-settings"></a>

原生工具配置流程管理 `[features].standalone_web_search = true`，让支持该能力的 Codex 客户端通过 `/v1/alpha/search` 执行原生 `web.run`。用户的 `web_search` 模式、域名过滤与位置保持不变。集成日志记录原值，在断开、移除或切换模式时恢复；用户修改冲突会明确报告。已有安装需要重新应用原生工具配置并重启 Codex。这不等于支持任意 Responses 请求中的托管 `web_search` 声明，详见[兼容性与限制](native-tools-compatibility.zh-CN.md)。

## 运行时与启动器设置

下列字段分别由运行时配置与启动器偏好管理。标识符用于配置文件和命令；界面中使用可读的模式名称。

<a id="runtime-modes"></a>

### 运行模式与交互方式

以下默认值适用于新建运行配置。配置流程可能保留已有值；桌面启动器会为内嵌浏览器选择 `browserHost: "launcher"`。

| 配置项 | 默认值 | 可选值与作用 |
| --- | --- | --- |
| `mode` | `native-tools` | `native-tools`：将结构化浏览器响应转换为 Codex 执行的工具调用。`mcp-bridge`：通过隧道将连接器调用转发到活动 Codex 任务。`browser-only`：仅浏览器模型响应，不提供本地工具或隧道。 |
| `browserInteractionMode` | `automatic` | `automatic`：浏览器自动化负责选择、提交及观察 ChatGPT 回合。`manual`：界面中的 **Zero Risk** 模式，由用户选择模型、粘贴并提交，连接器传递回合、工具及完成消息。要求 `mode: "mcp-bridge"` 且 `browserHost: "launcher"`。 |
| `subagentProtocol` | `compatibility-v1` | `compatibility-v1`：对任务中的原生与 Web 模型目录条目使用 V1 协作协议，保留原生明确禁用的能力。`native`：遵循原生模型目录的协作协议。切换协议后需要重启 Codex 和启动器。 |
| `mcpHandoffProtocol` | 缺省为 `web2harness-handoff-v1` | 明确选择 MCP handoff 版本：`web2harness-handoff-v1` 或 `web2harness-handoff-v2`。v2由宿主派生提交身份并使用版本化提交工具，不改变模型、档位、连接器、工具权限或交互模式。待活动资源结算后应用，重启runtime/helper和隧道worker，再刷新并检查连接器目录。 |
| `browserHost` | `managed-chrome` | `managed-chrome`：使用配置的 Chrome 可执行文件与已保存会话。`launcher`：通过描述文件连接启动器拥有的浏览器。 |
| `autoApproveToolCalls` | `false` | 布尔值。允许自动点击浏览器中的 **Allow once／允许一次** 提示。识别中英文审批卡片；默认等待逐次决定，绝不选择 **Always allow／始终允许**。不替代 Codex 沙箱或审批策略。 |
| `zeroRiskProEnabled` | `false` | 布尔值。在手动模式中额外发布Pro专用模型条目。用户必须在每个回合选择 ChatGPT Pro，启动器不能验证该选择。 |

自动和手动 MCP 配置使用不同的隧道 ID 与连接器身份。常规自动交互连接器为 `Codex Native2`，DEV 自动交互连接器为 `Codex Native2 DEV`，手动交互连接器为 `Codex Zero Risk`。当前 `appName` 和 `tunnel` 必须与所选交互方式一致。一条交互路径验证成功，不代表另一条也已验证。


<a id="request-scheduling"></a>

### 全局 Web 请求调度

在独立的 **运行参数 → 请求调度** 页面编辑后点击 **保存设置**；恢复默认值只修改表单，保存后才生效。配置保存在当前 Launcher 的 `launcher-state.json`，不是各会话的独立参数。

| 参数 | 默认值 | 可选值 | 生效方式 |
| --- | --- | --- | --- |
| Web 同时执行数 | 4 | 1～5 | 新派发立即采用；调低不终止已运行任务 |
| 排队超时 | 30 分钟 | 5、10、15、30、60、120 分钟 | 只决定新入队请求的等待截止时间 |
| 最小发送间隔 | 3 秒 | 1～60 秒整数 | 自动模式按真实发送许可控制；不控制手动点击 |

同一 Launcher 浏览器环境的会话、模型、主代理和子代理共享队列；DEV 与生产独立。独立 managed Chrome 按配置档案拥有单独队列，使用相同的调度器实现、默认值和取值范围，不加入或控制 Launcher 队列。公平派发按会话轮转，并优先处理等待至少 60 秒的任务。每个队列最多保留 64 个等待请求和 256 MiB 的等待正文估算预算，与 [HTTP 正文预算](#http-body-limits)分别计量。这两项都不是进程内存硬上限或 Codex 子代理数量限制。超出资源保护会明确拒绝。

排队期间不占网页名额，执行超时在获得名额后开始。暂停只停止新派发；已有任务继续。取消运行任务须等待物理清理后释放名额。限流或发送结果不明会暂停派发；未发送任务保持可取消状态，沿用原截止时间和排队资源预算，不再立即失败。停止已有运行任务、检查原因并明确确认恢复后，才可派发仍有所有者的未发送任务；失败或发送未知请求不自动补发。已观察到的 “Our systems have detected unusual activity … from your system” 警告在告警／对话框中出现，或与绑定回复的错误操作同时出现时，按账号级限制处理：返回不可自动重试的限流错误并暂停派发，不点击重试、不关闭该警告；正常回答仅引用这段文字不会触发此分类。

Launcher 的脱敏队列回执保存在当前应用目录 `runtime/request-queue.json`，最多 4096 条、保留 24 小时，不保存提示词、工具参数或租约密钥。重启后未结束任务记为中断，不自动重发；长期排查使用运行日志和诊断包。

<a id="browser-execution-parameters"></a>

### 浏览器回收与执行参数

同一 **运行参数** 表单也保存以下启动器管理的设置；默认值更新时保留用户明确保存的选项。它们共用显式保存、草稿恢复、修订冲突检查和已保存／已生效反馈。

| 设置 | 默认值 | 可选值 | 作用范围 |
| --- | --- | --- | --- |
| 标签页保留数量 | 5 个 | 5、8、12、16 | 新任务需要标签时，达到目标后回收较旧的可回收空闲页。执行中和等待工具结果的标签受保护；不是执行并发数，也不是严格总量上限。 |
| 空闲标签保留时间 | 30 分钟 | 5、15、30、60、120 | 已完成且没有待返回工具结果的标签。按任务活动计时，查看或切换标签不会续期。 |
| 网页无进展超时 | 15 分钟 | 2、5、10、15、30 | 适配器持续无事件的保护期限，不是任务总时长。 |
| 附件处理超时 | 5 分钟 | 2、3、5、10 | 仅自动模式。每个附件、每次尝试分别等待上传处理确认。普通明确失败等待3秒后仅重传该附件一次；明确HTTP 429额度错误立即返回。输入就绪、卡片显示和发送就绪分别独立计时。 |
| 失败重试次数 | 3 次 | 0、1、2、3 | 位于折叠的高级设置。首次尝试之外，仅对明确允许重试的失败生效；0 表示不重试，传输重连不计为新尝试。 |
| 普通请求提交超时 | 60 秒 | 60、120、300、600 | 仅手动模式；等待粘贴、发送并确认提交。 |
| 压缩请求提交超时 | 120 秒 | 120、300、600 | 仅手动模式；与后续压缩生成分别独立计时。 |

执行参数用于新请求，已有重试序列保留原重试上限。保留时间在标签下次进入保留状态时固定，修改不会缩短已有期限。手动提交的重复请求沿用原截止时间，确认已发送后结束提交计时。等待工具结果的页面仍使用独立的24小时保护，总任务标签硬上限仍为32。回收标签不会删除ChatGPT历史或退出登录，但后续续聊可能需要重建页面及上下文。

数值和每个字段的`user`／`default`来源保存在`launcher-state.json`。只有有效且明确标为`user`的值在默认值迁移时保留，缺失或其他来源使用当前默认值。私有、进程绑定的启动器描述文件向共享运行时发布已校验的执行设置，后续请求无需重启服务即可采用。在Launcher模式下，此界面管理实际`stallTimeoutSec`；独立managed Chrome保留原配置／默认值，不读取其他启动器的设置。

**恢复默认值**在保存前仍是草稿。保存时，这些执行设置的来源恢复为`default`，即使数值本来就与当前默认相等，后续也会跟随默认值迁移。之后单独修改某项，只把该项标为`user`；数值恰好等于默认值并不代表默认来源。未保存草稿会保留这项操作意图。

<a id="independent-operation-timeouts"></a>

### 各操作独立超时

自动浏览器流程不设跨步骤的准备总额度或任务总截止时间。下表各操作从自身开始时独立计时，不扣除前一步耗时。取消、进程退出和连接断开仍会终止所属工作。外层组合流程等待已有超时的子操作，不再增加一个更短的总上限。

| 功能 | 默认阈值 |
| --- | --- |
| 入队等待 | 30 分钟；等待期间不占网页执行名额 |
| 浏览器连接、页面导航、输入框就绪 | 每项 120 秒 |
| 模型控件加载／菜单状态／模型家族最终确认 | 120／30／15 秒 |
| 常规 UI 操作／引导弹窗操作 | 每项 60 秒 |
| 输入框定位／Escape、聚焦、全选、删除／空状态确认 | 60／各 30／60 秒 |
| 提示词写入／回读／精确文本确认 | 60／60／30 秒 |
| 文件输入控件就绪／上传处理／附件卡片／可发送状态 | 60 秒／每文件 5 分钟／每卡片 120 秒／120 秒 |
| 明确附件失败恢复 | 仅移除失败附件，等待3秒，使用独立处理超时重传一次；明确HTTP 429不重传 |
| 原生上游WebSocket连接／物理清理／背压 | 分别独立120／120／30秒；请求和输入队列各64 MiB、单个输出事件16 MiB、输出缓冲32 MiB |
| 发送按钮可见／可用／点击／提交确认／迟到回执核对 | 60／120／60／120／30 秒；发送结果不明后不自动再次点击 |
| 发送前内部激活确认 | 60 秒；超时后不能再触发迟到点击 |
| 响应 DOM 缺失／最终正文提取 | 各120秒；提取从正常生成结束后独立计时 |
| 公开源CDP操作／单次正文DOM或控件读取／观察器释放 | 分别独立120／120／30秒；读取间没有共享总额度 |
| 压缩生成／结果交付收尾／原所有者释放 | 15 分钟／180 秒／120 秒；生成从提交确认开始计时，纠正消息会重新计时 |
| 远程附件 DNS／连接与响应头／响应体 | 30／60／120 秒；各文件和各次重定向重新获得对应阈值 |
| helper 启动／helper 进程退出清理 | 30／120 秒；浏览器操作使用自身阈值 |
| Passkey 浏览器启动／页面加载／用户确认／结果验证 | 60 秒／120 秒／15 分钟／120 秒 |
| 维护命令单项配置／单文件下载／组件就绪／验证 | 60 秒／5 分钟／120 秒／120 秒 |
| 隧道日志检查／指标检查 | 每项 10 秒 |
| WebSocket 清理 | 每连接 30 秒，并行执行 |

15 分钟无进展检测由有效适配器进展重置，不是任务总时长额度。普通生成默认没有绝对总时限；显式配置的 `chatgptWeb.turnTimeoutMs` 从提交确认开始限制生成，不包含准备阶段，也不覆盖使用独立阶段计时的压缩。恢复次数、用户显式设置、原生工具和原生 `wait` 语义保持不变。

Web 上下文迁移须逐请求明确选择：`X-Web2Harness-Reasoning-Migration: visible-history` 从可见历史重新推理；缺省或 `strict` 保留严格密文检查。这不是原生密文解码，压缩历史、agent 消息和加密工具结果仍须完整原始来源。参见[上下文兼容说明](native-tools-compatibility.zh-CN.md)。流结束且无公开答案时，在活动停止后单独给予120秒只读复核，仍无答案则返回 `chatgpt_public_answer_missing`，不重发生成请求。

<a id="standalone-request-queue"></a>

### 独立队列控制

使用 `browserHost: "managed-chrome"` 时，规范化后的 `storageStatePath` 标识跨进程唯一的队列所有者。文件系统别名和 Windows 路径大小写归并到同一所有者，其他运行时通过经过认证的回环传输加入。不同规范路径的档案与 Launcher 环境仍相互独立；加入不会创建第二个执行池。

私有状态位于 `<canonical storageStatePath>.request-queue/`：`owner.json` 保存所有者身份与传输凭据；`receipts.json` 保存设置、暂停/发送状态及脱敏回执（最多 4096 条、保留 24 小时）。不要公开所有者描述符；仍保留的请求 ID 不能再次执行。

CLI 读取所选应用目录的运行配置并输出 JSON。下列命令拒绝 Launcher 宿主配置，应使用其界面控制。

| 命令 | 契约 |
| --- | --- |
| `browser queue status` | 读取持久化回执，不联系或启动浏览器。`ownerPresent` 只表示描述符存在，不证明所有者存活。 |
| `browser queue configure --concurrency N --timeout-minutes N --send-interval-seconds N` | 三项整数参数各提供一次，使用上表范围。要求队列当前无所有者；保存的设置用于下一次独立运行时启动，不热更新运行中的所有者。 |
| `browser queue recover --confirm-browser-stopped` | 旧运行时及其拥有的浏览器停止后离线恢复。拒绝存活或无法核验的所有者；将未结束回执记为失败，原因为 `runtime_restarted_outcome_unknown`，清除暂停/未知发送状态并保留回执，不重放。 |

所有者丢失、遗留锁或未结束回执都不会触发自动接管或恢复。PID 消失或心跳过期不能证明浏览器已清理。未知发送和限流会暂停派发；查明原因、停止归属明确的运行时与浏览器后，再显式恢复。恢复命令不会停止进程或补发请求；解决原因后再发起新请求。

<a id="http-body-limits"></a>

### HTTP 请求正文限制

每个 Responses 服务的 `/v1/responses` 与 `/v1/responses/compact` 共用一份 **256 MiB 分配估算预算**，包含原生透传请求。不同服务实例使用各自预算。这是固定保护，与 Web 执行名额及队列等待正文计量相互独立。

| 限制 | 数值 | 拒绝结果 |
| --- | --- | --- |
| 编码后请求正文 | 每请求 64 MiB | HTTP 413 `request_body_too_large` |
| 解码后 JSON 正文 | 每请求 128 MiB | HTTP 413 `request_body_too_large` |
| JSON 容器嵌套 | 512 层 | HTTP 413 `request_body_too_large` |
| 总分配估算 | 每服务 256 MiB | HTTP 503 `request_body_overloaded`、`retryable: true`、`Retry-After: 1` |

支持 identity 与 zstd 编码。增量计量覆盖读取器/解码器开销、zstd 窗口、保留的编码字节，以及解析前估算的 JSON 字符串、结构和副本；密集 JSON 与压缩不能绕过预算。即使请求低于单项大小上限，总估算仍可能拒绝它。这**不是 RSS 硬上限**，也不是进程总内存测量值。

请求等待、执行及交付响应期间保留预算占用；断开连接不会在执行清理结束前释放其内存预算。解析/解压失败及取消会在读取器/解码器清理后释放相应预留。HTTP 503 表示正文接收过载，不代表队列恢复，也不授权重放发送结果不明的浏览器请求。

<a id="conversation-and-attachments"></a>

### 会话与附件设置

| 配置项 | 默认值 | 作用与限制 |
| --- | --- | --- |
| `useSavedChats` | `false` | 任务会话默认使用临时聊天；`true` 保存到 ChatGPT 历史记录。MCP 连接器验证遵守此选择，账号检查仍使用空白临时聊天；即使临时聊天没有插件入口，也保留已有明确选择。此设置与会话是否复用相互独立。 |
| `experimentalFreshConversationPerTurn` | `false` | `false` 允许原生工具或 MCP Bridge 复用启动器宿主上符合条件的 Sol／Pro 会话；`true` 为每个自动回合新建浏览器会话。仅浏览器与 Luna 使用其他连续性机制。手动配置流程拒绝显式启用。参见[对话状态](architecture.zh-CN.md#conversation-state-and-compaction)。 |
| `experimentalContextFiles` | 支持的自动模式下为 `true` | 上下文文件兜底。放得进一条浏览器消息的上下文直接发送，更大的始终分段发送；此项只决定无法分段的上下文是否作为一个文件发送。手动模式不可用。 |
| `experimentalContextTripleBudget` | `false` | 文件传输开启时可选。各组配置的标准窗口乘三（Fast/非Fast默认240000/816000），可用与压缩仍为95%/90%。单次消息与账号限制不变，关闭文件清除该设置。 |
| `experimentalSkillAttachments` | `false` | 将选中的 skill 内容作为文本附件发送。手动模式不可用。 |

文件传输只改变发送方式，不改变分组上下文预算。切换到手动模式清除文件传输与skill附件；手动模式仍拒绝登录探测及不支持功能。

<a id="endpoint-and-browser"></a>

### 端点、浏览器与内部字段

这些字段用于运行时集成及诊断。应优先通过配置流程修改，避免直接编辑。

| 配置项 | 默认值或生成值 | 校验与用途 |
| --- | --- | --- |
| `host` | `127.0.0.1` | Responses 监听地址只接受此 IPv4 回环地址。 |
| `port` | 常规环境为 `17841` | `1` 至 `65535` 的整数；DEV 独立选取端口。本地 Responses 基地址为 `http://127.0.0.1:<port>/v1`。 |
| `contextWindow` | `256000` | 通用 provider 配置使用的正安全整数。Web 模型目录窗口与发送前预算按路由单独计算；此字段不覆盖[模型预算策略](#context-budgets)。 |
| `stallTimeoutSec` | 未设置；有效默认值为 `900` 秒 | 有限正数。桥接层向上取整，并限制在 `1`–`3600` 秒；适配器连续无事件超过该时间后报告 `upstream_stall_timeout`。它不是回合总时长限制。 |
| `chromeExecutablePath` | macOS：`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`；Windows：`%PROGRAMFILES%\Google\Chrome\Application\chrome.exe`，缺省根目录为 `C:\Program Files`；Linux：`/usr/bin/google-chrome` | 受管理浏览器及登录路径使用的非空可执行文件路径，可通过 `--chrome` 覆盖。 |
| `headed` | `true` | 布尔值，控制受管理浏览器是否显示窗口。 |
| `storageStatePath` | `<主目录>/browser/storage-state.json` | 受管理浏览器使用的非空会话文件路径；启动器持久浏览器分区单独保存会话。 |
| `browserHostDescriptorPath` | 启动器提供 | `browserHost: "launcher"` 时必需的绝对路径；setup在校验和保存前展开`~`并将相对输入转为绝对路径。描述浏览器所属进程及私有控制端点。 |
| `brokerSocketPath` | Unix：`<主目录>/runtime/turn-broker.sock`；Windows：`\\.\pipe\web2harness-<主目录哈希>` | 根据平台使用绝对 Unix socket 路径或有效 Windows 命名管道。Windows 身份从解析后的主目录派生。 |
| `controlToken` | 从 32 个随机字节生成 | 私有 base64url 控制凭据；解析器要求至少 40 个字符，且仅含字母、数字、`_` 和 `-`。 |
| `runtimeCommand` | 当前持久安装的运行时可执行文件及可选入口文件 | 非空字符串数组；首项必须是存在的绝对可执行文件路径。命令中的绝对路径不能位于临时目录。 |
| `solAvailable` / `extraHighAvailable` / `proAvailable` | 初始为 `true` / `false` / `false`；配置流程读取账户能力 | 账户能力观察值，不是权限开关。Extra High 和 Pro 均要求 Sol；Extra High 数据缺失时必须探测后才能显示。 |
| `version` / `releaseVersion` | 配置架构 `5` / 当前包版本 | 受管理元数据。支持的旧架构在加载时归一化，常规配置流程持久保存迁移后的配置；不支持的架构会校验失败。 |
| `purpose` | 常规配置缺省；DEV 配置流程写入 `dev-harness` | 可选用途标记，不接受其他值。环境归属还需结合路径、描述文件及进程检查。 |
| `acknowledgedUnofficialAt` | 配置流程记录 | 必需的非官方浏览器自动化声明确认时间。 |

<a id="tunnel"></a>

#### 隧道对象

`mode` 为 `"mcp-bridge"` 时，必须提供有效的当前 `tunnel` 对象。`automaticTunnel` 与 `manualTunnel` 各自保留配置；存在这些字段时，当前交互方式对应的对象必须与 `tunnel` 相同，且两种方式的隧道 ID 必须不同。

| 字段 | 接受的值 |
| --- | --- |
| `tunnelId` | `tunnel_` 后跟恰好 32 个小写十六进制字符 |
| `runtimeKeyFile` | 保存隧道运行凭据的私有文件绝对路径 |
| `binaryPath` | 受管理 tunnel-client 可执行文件的绝对路径 |
| `profileDir` | tunnel-client 配置目录的绝对路径 |
| `profileName`、`alias` | 仅含字母、数字、`.`、`_` 和 `-` 的非空字符串 |

配置流程管理当前隧道对象和凭据文件。DEV MCP Bridge 的远程隔离不能仅由本地名称及路径证明：[开发流程](development.zh-CN.md#mcp-bridge-isolation)要求从网页核实 DEV 归属及连接器的实际绑定；无法确认归属时，已授权自行新建 DEV 资源。

<a id="launcher-preferences"></a>

### 启动器偏好

| 偏好项 | 默认值 | 作用 |
| --- | --- | --- |
| `language` | 引导完成前未设置 | `en` 或 `zh-CN`，控制启动器界面语言，不修改 ChatGPT 语言。 |
| `autoStart` | 常规启动器状态为 `true` | **开机启动（登录后）**在登录桌面账户后后台启动 Web2Harness，不是在登录前启动系统服务。任务执行仍需有效授权；DEV 禁用该控制，需显式启动。 |
| `keepRunningOnClose` | `true` | 有托盘时，关闭窗口会隐藏窗口；没有托盘时按正常关闭行为处理。 |
| `showBrowserDuringTurns` | `true` | 自动任务开始时显示浏览器；手动回合独立于此偏好显示浏览器。 |
| `sidebarOpen` / `sidebarWidth` | `true` / `252` | 保存的侧栏布局；宽度限制为 `240`–`420`。 |

无有效授权时，**偏好设置**和**运行参数**两页均可编辑、保存及使用已有的恢复默认功能。语言及窗口／启动偏好立即生效。聊天及执行参数在未授权或连接未就绪时单独保存在 `pendingSettings`，当前运行值保持不变。激活并完成连接配置后，在任务空闲时点击**应用已保存设置**。成功项清除，失败后保留剩余项以便重试；上下文预算应用后仍需重启对应 Codex。模式／平台限制、数值校验和版本冲突检查继续生效。应用连接、启动业务服务和新任务执行仍需有效授权。

配置完成、模型目录验证、浏览器检查和重启指示均由启动器维护，不能通过手工修改这些状态字段将失败检查标记为通过。

<a id="models"></a>

## 模型目录与推理强度

Web2Harness 在经过身份验证的原生 Codex 目录中追加账户允许的 Web 条目。原生模型继续使用原生路由；Web 条目使用已登录的 ChatGPT 浏览器会话。

目录返回并验证成功耗时达到五秒时，十秒内下一个相同请求可以复用一次原始响应。账号、查询参数和请求头均须匹配。Web2Harness 重新应用当前设置，保留原始响应时间。首次冷启动仍可能超时。若 Codex 提示已使用默认模型元数据，请在启动任务前刷新目录。

<a id="model-identifiers"></a>

### 模型标识与名称

| 概念 | 示例 | 含义 |
| --- | --- | --- |
| Codex 模型 ID | `chatgpt-web/gpt-6-pro` | Codex 及已保存任务使用的精确路由标识；命令要求模型 ID 时应使用此值。 |
| 显示名称 | `GPT-6 Pro (Web)` | 模型选择器中的可读名称，不是路由 ID。 |
| 浏览器模型家族 | `6` | 独立于推理强度，选择并验证需要的 ChatGPT 模型家族。 |
| 内部适配器模型 | `gpt-5.6-sol` | Sol／Pro 浏览器适配器与上下文策略共用的实现标识。路由的 `modelFamily` 选择实际浏览器家族；此内部名称不代表 GPT-6 请求会被发送给 GPT-5.6。 |
| 推理强度 | `max` | 所选路由支持的值；可用值随路由和账户能力变化。 |

没有 `chatgpt-web/` 前缀的原生 ID 保持原生路由。Web ID、浏览器标签与名称相近的原生／API 模型，不足以证明上下文容量、服务档位、响应行为或可用性相同。

自动 Web 条目公布文本与图片输入能力，手动条目仅公布文本输入能力。工具访问单独设置：原生工具将验证后的浏览器工具请求交给 Codex，MCP Bridge 通过隧道转发连接器调用，仅浏览器不提供本地工具。修改模型 ID 不会改变工具模式。

<a id="automatic-catalog"></a>

### 自动模式模型目录

启动器从已认证浏览器记录 `solAvailable`、`extraHighAvailable` 和 `proAvailable`，模型解析器据此构建目录。`solAvailable: false` 选择仅 Luna 的目录；`proAvailable: true` 启用 Pro 条目。Extra High 必须有独立的正向能力观察结果。

| 模型 ID | 显示名称 | 目录条件 | 强度与默认值 |
| --- | --- | --- | --- |
| `chatgpt-web/gpt-5.6-luna` | GPT-5.6 Luna · Ordinary / Think (Web) | `solAvailable: false` | `low` 为 Ordinary，`medium` 为 Think；默认 `low` |
| `chatgpt-web/gpt-5.6-sol-instant` | GPT-5.6 Sol · Fast (Web) | Sol可用；独立Fast条目 | 固定 `low` |
| `chatgpt-web/gpt-5.6-sol` | GPT-5.6 Sol (Web) | Sol 可用 | `medium`、`high`；探测可用时提供 `xhigh`；默认 `high` |
| `chatgpt-web/gpt-5.6-pro` | GPT-5.6 Sol Pro (Web) | Sol 与 Pro 可用 | 固定 `max` |
| `chatgpt-web/gpt-6-sol-instant` | GPT-6 · Fast (Web) | Sol可用；独立Fast条目 | 固定 `low` |
| `chatgpt-web/gpt-6-sol` | GPT-6 (Web) | Sol 可用 | `medium`、`high`；探测可用时提供 `xhigh`；默认 `high` |
| `chatgpt-web/gpt-6-pro` | GPT-6 Pro (Web) | Sol 与 Pro 可用 | 固定 `max` |

GPT-5.6 Sol 与 GPT-6 按下述账户和预算规则提供 Fast、Medium、High、Extra High；两个 Pro 条目固定为 `max`。GPT-6 沿用 GPT-5.6 的本地账户／档位预算策略，采用独立Fast与非Fast预算。模型选择器兼容 `6` 与 `GPT-6`，明确的家族行优先于 Latest。选择 5.6 时优先使用 Sol 行，也识别标题精确为 GPT-5.6 的行，包括带下线提示副标题的情况。必要时可展开当前高级菜单中唯一的折叠组。已禁用的选项即使被勾选也不可用。发送前须通过当前控件核对家族和推理强度。新版中文网页的“停止”按钮也作为正在生成的证据，避免 Pro 在助手节点尚未出现时被误判为无响应。

模型目录判断记录的是通用 Sol／Extra High／Pro 能力，不是每个模型家族各自的可用性标记。在提交具有明确家族名称的自动路由前，适配器会选择并验证浏览器家族和推理强度。只有一个通用 Pro 标签不足以通过验证。无法验证目标家族时返回 `model_version_unavailable`，待发送消息不会提交，也不会静默换用其他家族。

当输入框所属菜单同时提供随版本变化的 `Latest`／“最新”入口和明确的 `6` 入口时，GPT-6 选择与最终单选状态核验优先使用明确家族入口。仅在明确入口不存在时才考虑旧别名；明确入口重复或不可用不授权退回“最新”。最终版本、模型名称及强度校验仍须通过，不能仅凭别名认定支持 GPT-6。标题可能拼接两段相同版本标签（`6` + `6 Instant`，或 `5.6 Sol` + `5.6 Pro`），只对这种相同版本重复进行规范化。版本不同、模型名称或强度冲突、未知标签仍会失败；不能因滑块提示匹配就丢弃标题证据。`browser.model_family_selection_state` 在选择前记录候选项数量，不记录选项原文。

`browser.model_verification_failed` 区分观察失败与选择不匹配，记录目标家族／强度、选项数量和选中状态、滑块当前／目标数值，以及说明文字的匹配条件，不保存选择器原文。滑块提示和活动标题中的精确简体中文标签“即时”“中”“高”“极高”分别按 Instant（`low`）、Medium（`medium`）、High（`high`）、Extra High（`xhigh`）识别，也支持中英文观察同时存在；原有 `Pro`（`max`）标签继续支持。未知或冲突的描述仍校验失败。仅滑块数值正确不能证明模型选择正确，严格校验标准保持不变。

原生工具契约诊断可保留白名单中的标准工具身份及整个目录的 SHA-256 指纹。自定义／未知名称、参数、schema 属性名和凭据仍不进入普通日志；私有纠正反馈不是公开诊断导出。

故障关联使用独立的WebSocket、HTTP、物理执行尝试ID及散列任务／轮次引用。辅助进程IPC只携带已校验的关联与中断引用，`helperRequestId` 与HTTP `requestId` 分开。`firstEventId` 表示本地最先观察到的中断，不代表已证明的外部根因。模型校验保留最多32个不同的结构状态。桌面故障记录器最多保留32个历史，每个48条／32 KiB，空闲30分钟后移除并明确计数丢失；快照沿用受管日志保留及诊断导出。见[故障诊断与覆盖范围](troubleshooting.zh-CN.md#support-report)。

<a id="instant-grouping"></a>

#### Fast 的分组规则

现有 `chatgpt-web/gpt-5.6-sol-instant` 和 `chatgpt-web/gpt-6-sol-instant` slug 保持不变，显示 Fast，固定 `low`，始终作为独立条目。普通条目提供 `medium`、`high` 和账号可用时的 `xhigh`，与固定 `max` 的 Pro 共用非Fast预算；窗口数值相同也不合并 Fast。

<a id="effort-mapping"></a>

#### 推理强度映射

| Codex 强度 | 自动 Sol／Pro 浏览器选择 | 限制 |
| --- | --- | --- |
| `low` | Fast（网页Instant），滑块位置 `0` | 独立Fast条目固定档位。 |
| `medium` | Medium，位置 `1` | 标准 Sol 思考选项。 |
| `high` | High，位置 `2` | 主 Sol 条目的默认值。 |
| `xhigh` | Extra High，位置 `3` | 要求 `extraHighAvailable: true`。 |
| `max` | Pro，位置 `4` | 具有明确名称的 Pro 条目仅支持此强度。 |

Luna 使用上方目录表中的 Ordinary／Think 映射，不使用 Sol 的五档映射。新的 Pro 路由 ID 使用 `max`；`ultra` 只作为旧兼容路由的技术强度保留。强度名称描述浏览器控制项，不代表独立底层模型，也不是原生 Codex Fast 服务档位。

<a id="manual-catalog"></a>

### 手动模式模型目录

手动交互发布手动配置档位，替代自动模式的家族条目。启动器的历史名称 **Zero Risk** 指手动交互，不保证免受账号限制、远程数据暴露或本地工具影响；该模式要求 MCP Bridge 和启动器内嵌浏览器，详见[配置参考](#runtime-settings)。

| 模型 ID | 显示名称 | 可用性与用户操作 |
| --- | --- | --- |
| `chatgpt-web/zero-risk` | ChatGPT Web — Zero Risk | 默认手动条目；用户选择浏览器模型并提交每个增量提示。 |
| `chatgpt-web/zero-risk-pro` | ChatGPT Web — Zero Risk Pro | 仅在 `zeroRiskProEnabled: true` 时添加；用户必须每回合选择 ChatGPT Pro，以匹配配置的较大预算。 |

两个档位均使用技术强度 `low`，且只接受文本输入；该值不会选择 Instant 或其他 ChatGPT 模型。手动模式不检查浏览器中所选模型，也不刷新账户能力。Pro专用条目来自用户显式设置，不代表已探测到使用权限。Context as File 与 skill 附件不可用。

<a id="saved-task-compatibility"></a>

### 已保存任务兼容

当前账户和交互方式允许时，兼容路由 ID 仍可解析。它们在普通选择器中隐藏。

| 兼容 ID | 保留的选择 |
| --- | --- |
| `chatgpt-web/light` | Sol 适配器 Instant |
| `chatgpt-web/medium` | Sol 适配器 Medium |
| `chatgpt-web/high` | Sol 适配器 High |
| `chatgpt-web/extra-high` | Sol 适配器 Extra High，受账户能力限制 |
| `chatgpt-web/pro` | Sol 适配器 Pro；技术 Codex 强度 `ultra` 映射为浏览器 `max` |
| `chatgpt-web/luna` | Luna Ordinary，仅限 Luna 账户 |
| `chatgpt-web/think` | Luna Think，仅限 Luna 账户 |
| `chatgpt-web/gpt-5.6-sol-instant` | GPT-5.6 Sol Fast，固定 `low`，slug不变 |
| `chatgpt-web/gpt-6-sol-instant` | GPT-6 Fast，固定 `low`，slug不变 |

较旧的固定路由保留原适配器绑定，不会自动获得新命名路由的模型家族固定选择。需要明确选择家族时，应使用当前命名路由。命名路由收到不支持的推理强度时会拒绝请求，不会静默重新映射。

<a id="context-budgets"></a>

## 上下文与传输预算

三类限制具有不同用途：

1. **目录上下文窗口**：Web 模型条目向 Codex 公布的窗口，也是适配器发送前输入检查使用的窗口。
2. **自动压缩阈值**：任务历史达到该规模后，Codex 应在后续浏览器回合前执行压缩。
3. **浏览器消息限制**：单条已提交浏览器消息独立的 token 或字符边界。

权威实现位于[上下文策略](../src/models/chatgpt-web-context.ts)。这些数值是运行预算配置，文件上传成功、原生／API 模型规格或较小提示成功，都不能证明浏览器能够使用更大的上下文。

自动 Sol/Pro 路由默认使用网页安全预算，支持的路由可明确选择标准或三倍预算。Luna 和手动 Zero Risk 使用标准预算。Codex原生模型条目保留自身元数据；原生模型、工具、历史和过程进度协议不被替换。

<a id="web-safe-context-budgets"></a>

### 网页安全目录预算（默认）

网页安全预算旨在将任务上下文控制在一条浏览器消息内，并让 Codex 较早压缩。单次输入、工具结果或附件仍可能超限，预算不能保证完整召回。它适用于自动 Sol/Pro 路由；Luna 和手动档位仍使用标准预算。窗口包含8,192 token平台预留。数值采用 miuuyy/codex-chatgpt-web 公布的实测结果。2026-10-27 的 DEV 任务中，Pro 账户的 GPT-5.6 Sol High 在约116k token时丢失较早内容，约157k token的完整重发也无法恢复，均超过本预算的压缩点。

| 账户与模式 | 上下文窗口 | 自动压缩阈值 |
| --- | ---: | ---: |
| Pro 账户，Instant／Medium／High／可用的 Extra High | 111,193 tokens | 95,000 tokens |
| Pro 账户，GPT-5.6 Sol Pro 或 GPT-6 Pro | 112,193 tokens | 95,000 tokens |
| Plus 账户，Medium／High／可用的 Extra High | 90,000 tokens | 80,000 tokens |
| Plus 账户，Instant | 41,000 tokens | 32,000 tokens |

可用容量为窗口的95%。与标准预算相比压缩更频繁、保留的细节更少；需要保留更长历史的任务可选择标准或三倍预算，但须接受 ChatGPT 可能看不到较早的内容。

追加回合只发送新增输入项和简短的协议提醒：指令和工具目录的哈希与对话已有内容一致时不再重发，并由 `transport_context.unchanged` 列出被省略的字段；手动 Zero Risk 回合保持完整形式。一个压缩周期只用一个对话，桥接不会因为体量把运行中的任务移到新对话。续用对话仍可能比 Codex 历史占用更多，因为其中还保留着可见回复和每轮提醒。网页安全预算下，桥接取 Codex 输入估算量与本次回答生成前的页面估算量（含平台预留）中的较大值作为 Responses 输入用量。当前回答只计一次输出，后续轮次才将它计入页面输入。新页面或压缩后重新估算，由 Codex 决定压缩时机。该估算只保存在进程内，守护进程重启后不保留（重启后本来就会发送完整上下文）。标准、三倍、Luna 和手动档位（Zero Risk）只上报 Codex 上下文。

<a id="standard-context-budgets"></a>

### 标准目录预算

Fast与非Fast标准上下文窗口默认分别为80,000/272,000 tokens；95%可用容量和90%自动压缩阈值为只读派生值。支持的路由可选三倍预算，窗口默认分别为240,000/816,000。Luna和手动档位使用非Fast预算，技术low不代表Fast；三倍只适用于支持文件传输的自动Sol/Pro路由。

| 预算 | 上下文窗口 | 有效窗口百分比 | 界面可用容量 | 自动压缩阈值 |
| --- | ---: | ---: | ---: | ---: |
| Fast标准 | 80,000 tokens | 95% | 76,000 tokens | 72,000 tokens |
| 非Fast标准 | 272,000 tokens | 95% | 258,400 tokens | 244,800 tokens |
| Fast三倍 | 240,000 tokens | 95% | 228,000 tokens | 216,000 tokens |
| 非Fast三倍 | 816,000 tokens | 95% | 775,200 tokens | 734,400 tokens |

表中为默认值；可用容量为所选窗口的95%，压缩阈值为90%，均为只读派生值。压缩仍由 Codex 原生机制触发；不会裁剪原始历史、替换工具或制造过程进度。工具结果可能使输入一次越过阈值，下一次请求仍须满足总窗口与传输限制。升级后刷新模型目录并重启对应 Codex。

这是本地声明预算，不是对每个网页模型实际容量的承诺。GPT-6 和 GPT-5.6 Sol 的 Extra High 在独立 DEV 中已验证约254k总估算量附近的原生自动压缩、分布事实和压缩后工具续接。两种模型的 Fast 另以80,000窗口在独立DEV中验证，原生显示76,000可用容量，合成材料的分布事实回忆及自动压缩后的原生工具执行通过。这些有界测试不证明其他任务、档位或账号具有相同容量或召回效果。上传成功不代表模型完整利用所有内容。单次消息与账号限制仍独立生效。

<a id="message-budgets"></a>

Responses用量由宿主估算（`estimated: true`），不是平台计费回执。网页安全预算下，续用对话大于 Codex 上下文时[按对话实际体量上报](#web-safe-context-budgets)。估算包含所选MCP v1/v2 handoff契约、与宿主句柄形状一致的自动／手动绑定占位符，以及完整上下文与附件计数；实际随机句柄、浏览器处理和平台开销可能不同。模拟器占用量使用同一估算器及明确的协议／文件偏好。字节数、估算token、上传完成与模型完整读取上下文是不同事实，都不产生额外工具权限。

### 单条消息传输预算

| 自动路由／账户策略 | 明确的可见消息 token 上限 | 内联字符上限 |
| --- | ---: | ---: |
| 未具备 Pro 能力的 Sol Instant | 无独立上限；仍检查总上下文 | 211,256 |
| 未具备 Pro 能力的 Sol Medium／High／可用 Extra High | 无独立上限；仍检查总上下文 | 500,000 |
| Pro 账户的 Sol Instant | 103,000 | 545,000 |
| Pro 账户的 Sol Medium／High／可用 Extra High | 103,000 | 500,000 |
| GPT-5.6 Sol Pro 或 GPT-6 Pro | 104,000 | 1,635,000 |

输入必须同时满足所有适用限制。输入估算包含可见文本、上下文文件内容、所选 skill 附件、`8192` 平台预留以及图片预留。每张图片预留 `4096` token，`detail: "original"` 时预留 `8192`。编码音频字节不计为文本token；Web没有暴露其真实上下文成本，本地usage不包含这项未知成本，上传／内存及Web侧限制仍适用。字符与 token 限制相互独立：消息可能符合 token 预算，却超过字符上限。字符检查采用 JavaScript 字符串长度。

Sol/Pro的单次可见文本规划预算独立于总上下文：无图片时，非Pro Instant为32807、非Pro思考为81807、Pro账户普通Sol为103000、Pro模型为104000 tokens。图片预留从中扣除。它们是传输规划边界，不是自动压缩阈值。

<a id="context-files"></a>

### 分段发送、文件兜底与上下文预算

在 **运行参数 → 上下文预算** 中选择**网页安全预算**（默认）、**标准预算**或**三倍预算**。网页安全预算以单条浏览器消息容纳任务上下文为目标，数值按账户类型确定（见[网页安全预算](#web-safe-context-budgets)）。标准预算把Fast（Instant/low）与非Fast（medium/high/xhigh/Pro）窗口固定为 Codex 原生的80k/272k，三倍固定为240k/816k（1k = 1,000 tokens），数值只读。标准与三倍的95%可用容量和90%自动压缩阈值自动派生，不可编辑。三倍仍须开启上下文文件传输并符合模式及账户能力。旧自定义窗口统一归一到固定值，保留有效的标准/三倍选择；旧目录需要重新应用配置并重启对应 Codex。恢复默认只改草稿；任务忙碌或排队时拒绝保存，空闲保存通过配置事务同步运行时和目录。下面的传输规则适用于每种预算。预算不保证实际网页容量或完整召回。

CLI 的 `setup` 与 `dev setup` 通过 `--web-context-budget`、`--standard-context-budget` 或 `--context-triple-budget` 选择预算。已停用的 `--fast-context-window` 和 `--standard-context-window` 参数会明确报错，包括数值和 `default` 输入。配置、模型目录与浏览器预检统一采用固定窗口。

编译器按以下顺序选择传输方式。

1. 完整提示词符合输入框、单条消息及适用的压缩 JSON 限制时，直接内联发送。仅超过 32 KiB 不会触发文件上传。
2. 序列化上下文**大于 32 KiB**（32,768 个 UTF-8 字节）、无法放进一条消息且路由支持分段时，尝试按顺序发送完整记录，最多六条消息。分开发送开场上下文的 Native Tools 回合为最后的工作指令预留一条消息。分段失败即停止发送。MCP Bridge 不分段。
3. 上下文超过上述大小且无法内联或分段时，已开启的文件兜底可发送一份经过完整性校验的 TXT 附件。其余超限请求在发送前报错。文件检索可能只向模型展示片段，输入用量仍计入完整上下文。

编码体积包括 JSON 转义、角色、工具声明和结果。阈值仅适用于上下文封装，普通用户文件和图片另有规则。本轮所有附件均须在发送前完成处理。

仅当 MIME 类型、原扩展名和文件名主体相符时，上传观察器才将 PNG 或 JPEG 输入与转换后的 WebP 匹配。允许数字重名后缀，归属不唯一的处理回执不能证明上传完成。重试仍使用原始文件，发送前必须收到匹配的处理完成事件。

已绑定的响应流若报告 `input_too_large`，原因是 `last_user_message` 并带有服务错误，即使页面随后取消响应流，桥接仍会返回 `context_length_exceeded`。该错误不授权重发消息。

文件与预算分别记录contextPreferenceSources.files/budget；仅保留明确user选择，否则采用文件开启＋网页安全预算（受模式支持限制）；网页安全预算推出前保存的标准或三倍选择保持不变。用户操作才记录user，普通同步不修改来源。三倍将固定标准窗口乘三：Fast/非Fast为240000/816000，可用与压缩仍为95%/90%；关闭文件则三倍回到网页安全预算并清除来源。手动模式和Luna不支持文件传输。

<a id="luna-continuity"></a>

### Luna 连续性与浏览器边界

Luna Ordinary与Think采用配置的非Fast窗口（默认272000）及其90%压缩阈值（默认244800），仍由原生Codex压缩，不使用私有滚动检查点替换历史。Luna未完成该规模的真实容量标定，也不支持文件传输；实际网页拒绝输入时明确报告，不自动裁剪或改选模型。

<a id="native-context-preservation"></a>

### 原生 Codex 上下文保留

Web2Harness 从原生模型目录模板创建 Web 条目，再写入 Web 路由自己的上下文元数据。Web 条目移除原生模板的 `comp_hash`，也不继承原生速度／服务档位。目录中的 `supported_in_api: true` 表示本地桥接实现了这些 ID，不代表 OpenAI 公共 API 提供这些模型。

原生条目保留自己的 `context_window`、压缩元数据与预算。集成不会将 Web 预算写入用户顶层的 `model_context_window` 或 `model_auto_compact_token_limit`。如果用户已设置正整数 `model_context_window`，目录扩展可以提高原生条目的 `max_context_window`，以保留该显式覆盖；不会降低原有更大的最大值，也不会修改原生条目的上下文／压缩字段。Codex 仍负责应用自身配置。

`compatibility-v1` 子代理设置会另外修改原生与 Web 条目的协作元数据；保留上下文并不代表原生目录中的每个字段逐字节不变。

<a id="responses-transport"></a>

### Responses 传输与续接

以下为未发布源码契约，**已发布 2.4.0 不变**。更新后的 `runtime-bundle-verified` 构建及搬迁烟测已通过。保留 DEV 失败；真实 CLI resume／取消恢复，以及公开 PDF URL、独立 prefill 通道和自然边界 steering 组件检查均通过。组件结果不代表远程图片 live、原始媒体或 Codex 文件工具端到端验收。详见[证据边界](native-tools-compatibility.zh-CN.md#evidence)。

| 接口 | 契约 |
| --- | --- |
| WebSocket `response.create` | 共用 HTTP Responses 调度。具名 `stream_id` 和默认通道各自 FIFO，不同通道可并发。每连接默认 16 个活动响应、32 个具名通道加默认通道、128 个待处理请求／64 MiB；不增加 Web 执行名额。 |
| `previous_response_id` | 历史来源与通道名独立。进程内有界缓存按传入授权／账号／组织／项目摘要分区；作用域不是身份认证。缓存丢失须提交包含工具结果的完整原历史，不重新执行。 |
| WebSocket／预填历史 | 保持纯内存，包括后续改走 HTTP 的后代；其他请求刷盘时同样排除。缓存上限一小时、1,000 项、64 MiB UTF-8 历史项数据；不保证重启持久性或上游 ZDR 认证。 |
| Web `generate:false` | 校验并预填纯内存请求状态，返回可续接空响应，input／output／total Token 均为零。不执行模型／浏览器／工具，不下载 URL，不预热 KV 缓存。provider 文件 ID 仍失败；原生预填返回 `unsupported_native_prewarm`。 |
| `response.steer` | 在自然完成边界续接，限受支持的普通自动交互 GPT-6 Native Tools 请求。accepted 表示排队，后继 `response.created` 才提交输入；自动后继保留原模型／effort／工具／设置。未实现更早输出项边界打断。 |
| 所需工具结果／审批 | Steering 保持待处理；同连接／通道上匹配的显式 create 提交结果／决定并保留其自身设置，已接受输入仅前置一次。识别 hosted 审批结构不表示实现了该 hosted 工具。 |
| 取消 | 断连仅取消归属连接的工作；原生精确轮次 interrupt 有独立身份／授权校验。没有已核实的 Responses `response.cancel` 客户端帧，不能套用 Realtime 或后台 HTTP 取消语义。 |

队列／通道／steering 超限会明确失败（`websocket_queue_full`、`websocket_stream_limit_reached`、`too_many_pending_steers`）。Steering 默认最多 64 条待处理输入／8 MiB，校验时限 10 秒。`steering_required_input_missing` 保留待处理输入，不启动模型请求。Web 后台／非流式生成、不支持的 steering 路由和原生预填仍是明确边界；不会为通过检查而改变原模型／effort。

<a id="output-recovery"></a>

完整最终正文没有产品字符数上限，但仍须满足传输内存入场约束。已验证的上游输出截断在自动模式下，只要每次续接都有新增公开正文就继续，保持同任务、同网页对话，每次计入发送用量。某段没有新增内容、到达配置的响应时限，或首次截断后满 30 分钟时停止。Native Tools 续接可以在末尾返回一个完整工具块，该块必须完全位于这一段内。压缩摘要被截断时同样续接，完整后才提交；保留对话的 MCP 压缩仍走 broker 交接，不按纯文本续接。MCP Automatic 另须取得空闲 daemon 预留，Zero Risk 保持手动。续接停止或失败时保留已验证部分正文，`incomplete_details.reason` 为 `max_output_tokens` 或 `continuation_failed`。不完整的压缩不提交检查点；无法安全验证任何公开正文的来源仍明确失败。上游 `max_tokens` 不代表回答过长：曾在公开正文仅 299 字符时出现，而 6,489 字符的回复成功，因此不能靠要求缩短回答来避免。

上游目录不可达或返回服务端错误时，`GET /v1/models` 复用同一调用身份最近一次成功的目录（最长 24 小时），并记录 `http.model_catalog_recalled`。否则 Codex 会把 Web 模型当作未知模型并使用默认元数据，包括另一种子 agent 协议和上下文窗口。认证失败原样返回，目录绝不跨身份复用。

自动 Native Tools 回合会统计发给 ChatGPT 网页自身运行环境的 assistant 消息（`candidateAudit.pageToolCalls`，按白名单类别统计，其他名称记为 `other`），并记录 ChatGPT 为每条 assistant 消息报告的模型和档位（`candidateAudit.serverModels`）。

未声明工具、允许列表为空或指定 `tool_choice: none` 时，保留原始任务数据，不引导工具调用，不发送工具纠正或带调用指引的续接提示。重新允许调用时恢复完整调用格式。指定或强制调用的选择同样适用于简短工作提示。

允许调用工具时，自动 Native Tools 的新对话先用低成本档发送完整上下文和协议，只要求模型回复确认，再以所选档位发送一条简短的继续指令。上下文消息计入发送用量。追加回合、压缩、带附件的请求和未声明工具的请求保持单条消息，确认回复不符合预期时只记录 `browser.context_stage_reply_unexpected`。

网页回复不能证明用户任务成功。在允许纠正的自动 Native Tools 回合中，桥接仅在缺少公开正文，或观察到页面工具活动却没有 Codex 工具块时，最多发送一次简短纠正追问。普通纯文本回答不再额外发送确认消息。该消息不运行 Codex 工具，也不会重复执行工具。仅在紧邻的纠正回复中解析末尾确认标记，`CODEX_TASK_COMPLETE` 可用于保留已有回答。原始正文、代码示例、空白与续接内容不做末行剥离。允许纠正的回合若只收到裸标记，按缺少正文处理，最多请求一次实际内容。空确认或普通纠正失败保留原有完整回复，实质性纠正不论长短均替换原回复。取消和账号限制继续向上传播，不转为成功。第二次仍未结束的回复会原样交付，所以回合不会循环。

压缩没有工具副作用，Codex 也不会重试压缩，所以压缩回复没有公开内容时会追问一次摘要，续接为空时保留已有段落再续一次，仍然失败时在新对话中重来一次。只有完整摘要才会提交。压缩、MCP Bridge、Zero Risk 及不允许调用工具的请求均不使用 Native Tools 的回答确认流程。

Native Tools 完整和追加提示都要求模型按 `call_id` 核对 Codex 回执，复用返回的子任务或作业 ID，并在重试失败或未结束的脚本前检查已发生的操作。在可重放期内，相同请求重连会复用已记录的决策和调用 ID。收到新回执后，新的决策可以再次调用相同命令。桥接不根据脚本文本推断完成状态，也不按参数相同与否拦截调用。

恢复按阶段区分：未发送的阻塞任务可在原截止时间内恢复；触发 Send 后只观察同一请求，不再次提交；已交付工具调用不由正文恢复重复执行。纯压缩保留有界重试，不提交部分检查点。取消和账号限制终止自动恢复。单消息压缩编码预算定义于 `src/adapters/chatgpt-web/prompt/compile.ts`，沿用上游 6.1.19（2026-11-22 核对），是兼容参数，不保证模型／账号实际容量，也不授权裁剪任务历史；标准及三倍上下文预算同样仍属实验选项，不是容量保证。

资源边界针对传输表示，不是答案字符数：浏览器 SSE 解析每个事件最多 16 MiB UTF-8，不限制整个流的累计传输量；CDP 缓冲数据按 64 KiB base64 分块解码。激活前积压及一次性响应／历史回读仍各有有界缓冲。Responses WebSocket 默认每个序列化事件 16 MiB、积压输出 32 MiB，终态事件也包含完整正文。Broker JSONL 保留原有每帧 67,108,864 个 UTF-16 代码单元入场约束。MCP SDK stdio 传输保留 10 MiB 的序列化输入缓冲限制。超大帧明确失败，不静默截断或冒充完成；诊断与缓存预算不缩短实际交付正文。

<a id="input-references"></a>

### 附件引用解析

远程 `input_image.image_url` 和 `input_file.file_url` 仅在共享历史／上下文／模型／effort／工具／控制校验后解析。服务器从已校验任务输入产生精确 URL 授权，绑定任务／provider／账号作用域；任意元数据不是授权。预填保留未解析原引用，不做 DNS／HTTP；生成时先解析再走普通附件校验。原生透传绕过此 Web 专用路径。

仅支持公开 HTTPS 的 443 端口。所有 DNS 结果须为公网地址，socket 固定到已检查地址并验证主机名／TLS。不转发授权头、Cookie、浏览器身份、环境凭据或代理；每个重定向目标须有独立精确 URL 授权。展开请求中的内联与远程图片／文件附件合计最多 10 个、内容总计 50,000,000 字节，同时计入内联和下载字节；单附件最多 20,000,000 字节。同名且数据相同的重复内联文件只计一次，图片和 URL 引用逐项计数。DNS、连接／响应头及每个文件正文分别独立限时30、60、120秒，最多三次重定向各自重新计时，并受共享请求分配预留和取消约束。解析器可施加更低的下载预算，但不能提高内置上限。

保留原字节及支持的明确 MIME。含糊的 octet-stream／ZIP MIME、不支持的字符集／HTTP 压缩、不支持的音频格式及原始视频被拒绝。内联Codex input_audio支持WAV、MP3/MPEG、OGG Opus/Vorbis、FLAC、纯音频M4A/MP4与WebM，经原始字节附件链路传递，包括原生工具结果。公开HTTPS音频URL沿用同一授权下载器和无下载预填规则；裸PCM与独立AAC流仍不支持。provider `file_id` 在预填和生成均报 `unsupported_provider_file_reference`，因为尚无已确认兼容认证的 Codex／ChatGPT 文件服务；API Files 端点本身不是该契约。不以转录、抽帧或猜测端点作为等价回退。详见[附件边界](native-tools-compatibility.zh-CN.md#data-contracts)。

自动Web模型行声明音频输入，使Codex能够传递音频工具结果；该声明启用传输，不证明Web处理或音频理解已通过。手动行仍仅文本，原生模型声明保持原样。详见[当前媒体验收限制](investigations/2026-10-20-capability-followup/README.zh-CN.md)。

<a id="data-locations"></a>

## 环境与数据位置

`~` 表示当前用户主目录。下表说明存放位置，不是清理操作指令。

| 数据 | 常规环境 | 隔离 DEV 环境 |
| --- | --- | --- |
| Web2Harness 主目录 | `~/.web2harness/` | `~/.web2harness-dev/` |
| 运行配置 | `<主目录>/config.json` | `<DEV 主目录>/config.json` |
| Codex 主目录 | `CODEX_HOME`，未设置时为 `~/.codex/` | `<DEV 主目录>/codex-home/` |
| Electron 用户数据 | Electron 对应系统应用数据目录下的 `Web2Harness/` | `<DEV 主目录>/launcher/` |
| 启动器偏好 | `<Electron 用户数据>/launcher-state.json` | `<DEV 主目录>/launcher/launcher-state.json` |
| 持久浏览器分区 | `persist:web2harness-chatgpt` | `persist:web2harness-dev-chatgpt` |
| 浏览器宿主描述文件 | `<主目录>/runtime/launcher-browser.json` | `<DEV 主目录>/runtime/launcher-browser.json` |
| 保存聊天命名记录 | 浏览器宿主描述文件旁的 `conversation-history.json` | DEV 描述文件旁的同名文件 |
| 受管理 Chrome 会话文件 | 默认 `<主目录>/browser/storage-state.json` | 各环境独立保存，不从常规环境复制 |
| 受管理自动交互隧道密钥 | `<主目录>/secrets/tunnel-runtime-automatic.key` | DEV 主目录内的相同相对位置 |
| 受管理手动交互隧道密钥 | `<主目录>/secrets/tunnel-runtime-zero-risk.key` | DEV 主目录内的相同相对位置 |
| 命名 DEV 工作区 | 不适用 | `<DEV 主目录>/workspaces/<name>/` |
| DEV 聊天及传输状态 | 不适用 | `<DEV 主目录>/chats/` 和 `<DEV 主目录>/runtime/dev-chat/` |

浏览器会话、隧道密钥、配置中的控制令牌及描述文件均属于私有数据。原始诊断、浏览器状态和配置备份不能进入受版本管理的文档。边界说明见[安全架构](architecture.zh-CN.md#security-boundaries)，隔离测试见[开发指南](development.zh-CN.md)。

DEV 拒绝与生产数据目录重叠，使用独立浏览器登录及 Codex 主目录，并分配不同于常规默认值 `17841` 的回环端口。使用 `bun run dev:launcher` 启动；通过 `bun run src/cli.ts dev status --json` 检查当前环境和端点。不要让测试指向常规环境，也不要复制生产凭据。

<a id="environment-overrides"></a>

## 环境变量

覆盖值仅对接收它的进程生效。以下为支持的启动覆盖项，不包含全部内部测试变量。

| 变量 | 范围与作用 |
| --- | --- |
| `WEB2HARNESS_HOME` | 常规核心目录；CLI `--home PATH` 为当前调用选择相同范围，支持 `~` 展开。 |
| `WEB2HARNESS_DEV_HOME` | 独立 DEV 根目录，不能与生产目录重叠；DEV 拒绝 `--home`。 |
| `CODEX_HOME` | 常规 Codex 主目录；DEV 将其子进程环境设置为 `<DEV 主目录>/codex-home`。 |
| `WEB2HARNESS_LAUNCHER_DATA_DIR` | 常规 Electron 用户数据目录；DEV 改用 `<DEV 主目录>/launcher`。 |
| `WEB2HARNESS_CODEX_EXECUTABLE` | 为 DEV 可执行文件发现指定 Codex 可执行文件或 npm JavaScript 入口。 |
| `WEB2HARNESS_LAUNCHER_EXECUTABLE` | 为 DEV 指定打包启动器，该构建必须支持 DEV 环境。显式路径为空、不存在或不可执行时直接失败，不选择其他安装；没有此覆盖项时，源码目录可使用自己的启动器开发脚本。 |
| `WEB2HARNESS_BUN` | 运行时发现使用的持久安装 Bun 可执行文件；安装运行命令时拒绝临时可执行文件。 |
| `WEB2HARNESS_REPOSITORY` | 显式 `OWNER/REPOSITORY` 发布源；打包元数据可提供启动器的缺省值。显式值无效时不会静默回退。安装脚本要求见[发布指南](release.zh-CN.md)。 |

不要修改全局环境变量将测试重定向到生产环境。DEV 命令自行构造隔离的子进程环境。

<a id="commands"></a>

## 命令接口

安装后的可执行命令为 `web2harness`；源码目录中可替换为 `bun run src/cli.ts`。Linux 桌面入口为 `web2harness-desktop`。

| 命令 | 用途与副作用 |
| --- | --- |
| `--help`、`--version` | 输出 CLI 帮助或版本。 |
| `doctor --json` / `status --json` | 执行诊断并返回结构化结果；报告不健康时返回非零退出码。 |
| `route status` | 检查受管理 Codex 路由是否已安装及启用。 |
| `route connect` / `route disconnect` | 启用或恢复受管理路由设置；发生修改后重启 Codex。 |
| `subagents status` | 检查已配置的协作协议和路由状态。 |
| `subagents compatibility-v1` / `subagents native` | 修改协议；需重启 Codex 和启动器。 |
| `browser check` | 检查配置的浏览器引擎或启动器浏览器；手动模式仅检查宿主存活，不检查 ChatGPT DOM。 |
| `browser queue status`、`configure …`、`recover --confirm-browser-stopped` | 查看独立队列保存的回执、配置下次运行时或显式恢复已停止的所有者。仅适用于 managed Chrome，详见[独立队列控制](#standalone-request-queue)。 |
| `setup [options]` | 验证并配置运行时、账户能力及 Codex 集成，会修改所选环境。 |
| `login` | 执行支持的浏览器登录流程；启动器拥有的登录仍由启动器控制。 |
| `serve` | 在前台启动所选运行时的 Responses 服务。 |
| `service status` / `tunnel status` | 检查所选环境的服务或隧道状态。 |
| `service install`、`start`、`restart`、`stop`、`cancel-turns` | 修改服务生命周期或取消活动回合；可用性取决于运行时平台和归属。 |
| `tunnel start`、`restart`、`stop`、`key-import` | 修改隧道生命周期或导入私有运行密钥。 |
| `open tunnels`、`open runtime-keys`、`open connectors` | macOS 打开对应设置网址，其他平台输出该网址。 |
| `uninstall --yes [--keep-data]` | 恢复受管理 Codex 集成并移除安装，可选保留私有数据。启动器拥有的集成必须从启动器「设置」中移除，以便先安全结束其运行时任务。 |
| `dev launcher`、`dev status --json`、`dev setup`、`dev codex -- …`、`dev chat NAME`、`dev list` | 使用隔离开发环境；实时测试前遵循[开发指南](development.zh-CN.md)。 |

<a id="setup-options"></a>

### Setup 选项分组

| 选项 | 对应设置与限制 |
| --- | --- |
| `--native-tools`、`--browser-only`、`--mcp-bridge` | 互斥运行模式，默认 `--native-tools`。 |
| `--automatic-browser-interaction`、`--zero-risk-browser-interaction` | 互斥交互方式；手动方式要求 MCP Bridge 和启动器描述文件。 |
| `--port NUMBER`、`--chrome PATH`、`--browser-host-descriptor PATH` | 端点与浏览器选择；描述文件选择启动器宿主，只有 Chrome 覆盖而没有描述文件时选择受管理 Chrome。 |
| `--subagent-protocol compatibility-v1\|native` | 选择协作协议。 |
| `--handoff-protocol web2harness-handoff-v1\|web2harness-handoff-v2` | 正常或DEV setup的明确MCP契约。省略时保留已有选择，新配置使用v1；配置MCP时明确传入`--mcp-bridge`。 |
| `--refresh-account-capabilities`、`--login` | 重新检查账户能力或刷新受管理浏览器登录；手动模式不可用，启动器会话登录由其界面控制。 |
| `--tunnel-id ID`、`--runtime-key-file PATH` | 为所选交互路径提供 MCP Bridge 连接凭据。 |
| `--saved-chats` / `--temporary-chats` | 设置 `useSavedChats`。 |
| `--fresh-conversation` / `--retained-conversation` | 设置自动交互的会话复用。 |
| `--context-files` / `--no-context-files` | 开启或关闭上下文文件兜底；分段发送不受影响。 |
| `--web-context-budget` / `--standard-context-budget` / `--context-triple-budget` | 选择网页安全（默认）、标准或三倍预算，三倍须先开启文件传输。 |
| `--skill-attachments` / `--inline-skills` | 设置所选 skill 的附件传输。 |
| `--zero-risk-pro` / `--zero-risk-default` | 添加或移除Pro专用手动模型条目；仅能在手动模式中配置。 |
| `--auto-approve-tool-calls` | 启用浏览器 Allow once 自动点击。 |
| `--replace-codex-route` | 显式允许可逆替换现有 Responses 或 Voice 路由设置。 |
| `--restart-service` | 允许配置流程在需要时重启本项目守护进程。 |
| `--acknowledge-unofficial` | 提供配置流程要求的声明确认；未提供时必须进行交互式确认。 |

每对启用／关闭参数互斥。开发测试不能针对用户当前运行的安装执行常规 setup 或服务命令。

<a id="selection-and-failure-handling"></a>

## 模型选择与失败处理

应用配置或刷新账户能力后，按启动器提示刷新对应 Codex 模型目录。账户或浏览器界面发生变化时，已保存的能力观察可能过期。编辑 `proAvailable` 等字段不能解锁服务能力。

隔离命令行使用时，选择精确路由 ID，例如：

```bash
bun run dev:codex -m chatgpt-web/gpt-5.6-sol
bun run dev:codex -m chatgpt-web/gpt-6-pro
```

这些命令启动真实 DEV Codex 会话，要求先完成[开发配置与隔离流程](development.zh-CN.md)。本文列出命令不代表当前账户支持对应条目。

| 现象 | 含义及后续操作 |
| --- | --- |
| 找不到Instant条目 | 现有instant slug显示Fast，固定 `low`；普通条目提供非Fast思考档位。 |
| Sol 条目拒绝 `low` | 刷新模型目录并重启对应 Codex，检查账号能力和请求的模型 ID。 |
| 没有 Extra High | 未保存正向 Extra High 能力观察；在自动模式刷新账户能力。 |
| Pro 条目没有更低强度 | 具有明确名称的 Pro 路由按设计固定为 `max`。 |
| `model_version_unavailable` | 无法验证目标浏览器家族／强度；重试前检查浏览器选择及受支持的界面语言。 |
| `context_length_exceeded` | 超过适用的 token、字符或总输入限制；减少输入或对支持的路由执行压缩。文件传输不能消除全部限制。 |
| 主选择器有 Web 条目，但子代理覆盖不可用 | 客户端的子代理模型覆盖列表可能小于主模型目录；检查实际提供的覆盖值和所选子代理协议。 |

<a id="implementation-references"></a>

## 实现依据

以下模块定义本参考手册中的契约。目录职责与修改流程见[开发手册的仓库地图](development.zh-CN.md#repository-map)。

| 契约 | 实现 |
| --- | --- |
| 配置与命令 | [运行配置结构及默认值](../src/config.ts)、[配置应用规则](../src/setup.ts)、[CLI 解析器](../src/cli.ts)。 |
| 持久化结构迁移 | [共享迁移](../launcher/shared/config-migration.cjs)，供 Bun 与桌面共用的纯模块；校验和文件写入仍由调用方负责。 |
| 环境与桌面偏好 | [启动器环境](../launcher/electron/profile.cjs)、[启动器状态](../launcher/electron/state.cjs)、[DEV 环境](../src/dev/profile.ts)、[DEV 命令](../src/dev/cli.ts)。 |
| 运行控制 | [停滞检测](../src/stall-timeout.ts)、[隧道存储](../src/runtime/tunnel.ts)。 |
| 请求调度 | [共享调度器](../launcher/shared/request-scheduler.cjs)、[Launcher 所有者](../launcher/electron/runtime/request-queue.cjs)、[独立所有者](../src/browser/standalone-request-queue.ts)、[CLI 控制](../src/browser/standalone-queue-command.ts)、[跨进程传输](../src/browser/standalone-queue-transport.ts)。 |
| HTTP 正文接收 | [流式读取器](../src/http-body.ts)、[服务分配预算](../src/http-body-budget.ts)、[zstd 窗口检查](../src/http-body-zstd.ts)、[端点生命周期](../src/server.ts)。 |
| 模型身份与可用性 | [路由注册表](../src/models/chatgpt-web-model-registry.ts)、[账户感知解析](../src/models/chatgpt-web-models.ts)、[模型类型](../src/models/chatgpt-web-model-types.ts)。 |
| 上下文与压缩预算 | [上下文与传输策略](../src/models/chatgpt-web-context.ts)、[输入估算与 Luna 边界](../src/adapters/chatgpt-web/prompt/input-tokens.ts)、[原始上下文保留](../src/adapters/chatgpt-web/prompt/source-context.ts)。 |
| 目录与选择校验 | [模型目录扩展](../src/models/model-catalog.ts)、[原生上下文覆盖读取](../src/codex/integration-document.ts)、[浏览器家族验证](../src/adapters/chatgpt-web/browser/model-selection.ts)。 |

[返回项目文档](../README.zh-CN.md#documentation) · [使用手册](user-guide.zh-CN.md) · [故障排查](troubleshooting.zh-CN.md)


## 本地用量与限额参考

用量与诊断统计的是**本应用网页发送次数**。自动模式每次观察到网页接受提交计一次，包含工具结果续发和压缩；原生工具调用本身不增加次数。分段发送的上下文中，每条确认消息都是一次独立的网页接受提交，按发送它的模式各计一次；除此之外，上下文文件和所选上下文预算不会将次数相乘。其他设备、浏览器及开始记录之前的用量不包含，因此不能计算官方剩余额度或重置时间。

模型表格上方保留近7天所有已记录模型的总次数。GPT-5.6 Sol、GPT-5.6 Sol Pro、GPT-6、GPT-6 Pro 分别显示滚动24小时/7天总数，两个窗口重叠。同模型合并所有思考档位和发送用途，不另列档位明细。Pro 合计包含两种 Pro 模型和已知属于 Pro、但型号未识别的旧记录，后者仍单列显示。账本保留经确认的档位和用途供诊断；旧记录保留ID与时间，缺失维度保持未知。Token用量仍是估算，不是官方账单。

有界的私有回执队列分别记录发送开始与接受确认。接受状态未知的项目单列，不计为已接受；已接受回执使用相同ID重试，重启后自动补记。丢失确认不能造成重复计数或再次向网页发送。账号不可识别或记录损坏时提示缺口。手动模式暂停自动记录和补记，保留已有历史。记录和待处理项保留七天；队列最多2000项，账本最多64个账号共20000条回执。元数据不包含提示正文或认证。存储故障仍可能导致漏记，但不能因此重放已接受的请求。

**模型限额参考**是独立的手动查表视图，初始不假定金额档位；识别到Pro类别不等于已确认价格。每条数字规则在内置政策数据中保留来源、来源类型、核对日期、参考时期与核验状态。界面仅显示模型、周期、次数，未知值统一为“-”，核对日期与“仅供参考”位于表后。本地统计也将简短范围说明、最近记录时间和待确认/异常状态统一放在表后。Pro $200保留用户选择的2026-10-30起参考，并可查看此前历史资料。通知转录与沿用历史值在政策元数据中保留未确认状态；日期到达不等于规则已独立核验。普通GPT-6等未知次数不从Pro推导。内置政策经来源核验后更新，本地次数不生成官方使用比例、余额预警或额度拦截。
