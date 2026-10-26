# 仓库协作指南

[English](AGENTS.md) | [简体中文](AGENTS.zh-CN.md)

Web2Harness 将 ChatGPT 网页模型接入 Codex，并保留原生工具。Bun／TypeScript 运行时位于 `src/`，Electron 桌面端和 React 界面位于 `launcher/`。中英文版本规定同一套仓库规则。

## 工作约定

以用户要求的结果和可观察的完成条件推进工作。在已授权范围内连续完成实现、适用验证和相关失败修复，无须每一步重复请求确认。阻碍进展的需求疑点或超出授权的操作须澄清。仅要求分析时交付分析结果。保留已有修改和本地证据。

根据代码和证据重新评估历史结论，并说明纠正依据。建议变更若与仍有效的明确要求冲突，应说明原依据、新证据和建议，向维护者澄清；等待时继续不依赖该决定的已授权工作。

问题可能源自上游时，优先检查原作者项目及相关官方上游的修复、提交和测试。确认根因与本项目适用性后，优先迁移适用修复，保留来源署名、原生能力、明确选择和隔离边界，遵循[上游修复迁移流程](docs/development.zh-CN.md#upstream-fixes)。

## 项目边界

- **保留 Codex 原生能力。** 原生工具模式以保持 Codex 的能力和原生行为语义为兼容目标。Web2Harness 负责模型交互及必要的协议适配，保留 Codex 的工具发现与执行、任务上下文、原生压缩、子代理、取消与续接，以及沙箱和审批机制。不得为适配网页模型而静默删减、禁用或替换这些能力。尚未支持或验证的能力须明确记录为兼容缺口；明确拒绝请求不代表已经实现该能力。职责与验收见[架构约定](docs/architecture.zh-CN.md#native-tools)。
- 生产与 DEV 使用共享的应用实现，不得通过简化 DEV 执行路径绕过失败。
- 保留明确的模型、思考强度、路由和连接器选择。不支持的选项或检查失败必须报告，不得擅自替换选择。
- 工具始终绑定当前 Codex 任务及其权限，浏览器响应不能授予文件系统或执行权限。
- 保留平台边界及受支持的原生打包方式。行为变化时同步更新受影响的中英文文档。

开发授权覆盖当前源码目录及归属已确认的本次 DEV 资源。不得控制用户正在使用的 Codex 会话或已安装应用，不得为测试修改生产配置／认证、路由、浏览器配置、服务或进程，或转移生产流量。不得为了使测试通过而修改全局工具、操作系统凭据、机器级沙箱、共享网络设置或无关项目。保持沙箱和审批生效。

清理须限定在维护者要求的范围内，核实解析后的绝对路径和归属，保留无关数据和必要证据。测试收尾只能移除该测试创建的临时材料。

## 验证入口

从仓库根目录运行命令。[按变更影响选择检查](docs/development.zh-CN.md#change-validation)及适用的[能力用例](docs/acceptance-tests.zh-CN.md)。

| 范围 | 类型检查 | 测试套件 |
| --- | --- | --- |
| 核心（`src/`、`tests/`） | `bun run typecheck` | `bun run test` |
| 桌面（`launcher/`） | `bun run launcher:typecheck` | `bun run launcher:test` |

专项检查时将占位符替换为明确的文件路径。核心测试需要预加载测试许可证，桌面测试使用 Node：

```text
bun test --preload ./tests/fixtures/license-preload.ts ./tests/<file>.test.ts
node --test ./launcher/tests/<file>.test.cjs
```

保留 Bun 与 Node 各自的测试发现边界。变更影响或集成／发布阶段需要时，再运行更大范围的套件及 `bun run verify`。复核适用性后才能复用旧证据；不得仅因新增源码摘要或报告而重复未受影响的流程。

## 按任务查阅

| 任务 | 所需上下文 |
| --- | --- |
| API 或配置变更 | [参考手册](docs/reference.zh-CN.md) |
| 组件边界 | [架构手册](docs/architecture.zh-CN.md) |
| 环境准备或参与贡献 | [源码环境](docs/development.zh-CN.md#source-environment)、[贡献要求](docs/development.zh-CN.md#contributing) |
| 应用或真实账户测试前 | [隔离测试流程](docs/development.zh-CN.md#standard-isolated-test-procedure)，控制资源前核实 DEV 归属；其中包含既有网页登录态复用授权。 |
| MCP Bridge 任务前 | [隧道与连接器隔离](docs/development.zh-CN.md#mcp-bridge-isolation)，包括既有创建授权。 |
| 打包、安装器、更新器或服务测试 | [发布手册](docs/release.zh-CN.md)；需要时使用一次性虚拟机或专用测试系统以保持隔离。 |

完成的工作进入发布准备阶段时，询问维护者是否执行本次发布的[独立主会话完整审核任务回归](docs/development.zh-CN.md#independent-review-regression)。批准后，由新的 DEV 主会话委派三个指定任务并汇总，实施 agent 不得代替该主会话。历史同意不是以后自动执行的许可；该决定不替代其他检查，也不授权发布。

## 跨会话接续

仅为需要跨会话接续的复杂工作维护一份稳定的 `dev-notes/<topic>.md`，每个活动主题一份。恢复任务时对照工作树和证据核实记录。保留目标、决定、验证边界、阻塞和下一步；遵循[记录生命周期](docs/development.zh-CN.md#development-records)，时间采用 Asia/Shanghai（`+08:00`）并精确到秒。完成后将长期有效知识归入文档或测试，处理遗留事项和必要证据，再删除临时记录。

## 交付要求

说明结果，分别标识通过、失败、未执行和维护者暂缓的检查。保留重要失败并说明剩余限制。夹具、已认证 DEV 验收与真实安装验证属于不同证据；零退出码或模型成功声明均不能单独证明真实端到端通过。

原始日志、凭据、浏览器状态、配置备份和生产基线放在忽略的 `output/` 或 DEV 私有存储，仅分享脱敏结论及安全引用。
