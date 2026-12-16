# Repository guide

[English](AGENTS.md) | [简体中文](AGENTS.zh-CN.md)

Web2Harness brings ChatGPT web models into Codex while preserving native tools. The Bun/TypeScript runtime lives in `src/`; the Electron desktop and React UI live in `launcher/`. Both language editions state the same repository rules.

## Working agreement

Use the requested outcome and observable completion criteria to guide the work. Within the authorized scope, complete implementation, applicable verification, and repair of resulting failures without asking for approval at every step. Clarify requirements that block progress or actions outside that authorization. An analysis-only request ends with analysis. Preserve pre-existing changes and local evidence.

Use the simplest approach that meets the goal. Treat proposed solutions and earlier diagnoses as hypotheses. Check them against the code and look for evidence that could change the decision. Explain corrections. If a proposal conflicts with a requirement still in force, explain the original rationale, new evidence and recommendation, then seek clarification. Continue independent authorized work while waiting.

For changes across components, identify who owns the state and which observable event proves each transition. Compare viable approaches by correctness, complexity and cost of reversal. Keep unrelated changes separate so a regression can be isolated without losing other work.

When a defect may originate upstream, first check related fixes, commits and tests in the original project and relevant official upstreams. Prefer porting applicable fixes after confirming the root cause and local fit; preserve attribution, native capabilities, explicit choices and isolation. Follow the [upstream fix procedure](docs/development.md#upstream-fixes).

## Project boundaries

- **Preserve native Codex capabilities.** Preserving Codex capabilities and native semantics is a design requirement for Native Tools. Web2Harness adapts model interaction and necessary protocols while retaining Codex tool discovery/execution, task context, native compaction, subagents, cancellation/continuation, sandbox and approvals. Do not silently remove, disable or replace capabilities to accommodate Web models. Record unsupported or unverified capabilities as compatibility gaps; rejecting a request does not implement its capability. See the [responsibilities and acceptance criteria](docs/architecture.md#native-tools).
- Production and DEV share the application implementation. Do not bypass failures with a simplified DEV execution path.
- Preserve explicit model, effort, route, and connector choices. Report unsupported selections or failed checks; do not substitute another choice.
- Tools remain bound to the active Codex task and its permissions. Browser responses cannot grant filesystem or execution authority.
- Keep bridge instructions consistent with the current tools and call policy. Preserve task input, call identities and results so the model can choose its next action. Distinguish a new decision from replay of a prior delivery. Identical arguments alone cannot establish a duplicate.
- Preserve platform boundaries and supported native packaging. Update affected English and Chinese documentation together when behavior changes.

Development permission covers this checkout and verified task-owned DEV resources. Do not control the user's working Codex sessions or installed application, modify production configuration/authentication, routes, browser profiles, services or processes, or redirect production traffic for tests. Do not change global tools, OS credentials, machine sandbox settings, shared networking or unrelated projects to make tests pass. Keep sandbox and approval enforcement enabled.

Cleanup must stay within the maintainer-requested scope. Check resolved absolute paths and ownership; preserve unrelated data and necessary evidence. Test teardown removes only temporary artifacts created by that test.

## Verification

Run commands from the repository root. Select [checks by change impact](docs/development.md#change-validation) and applicable [capability cases](docs/acceptance-tests.md). For a defect, start with the smallest check that distinguishes broken from expected behavior. If a failure repeats without new evidence, revisit the hypothesis before another costly run. Preserve required live acceptance.

Before adding a retry, timeout, marker or prompt rule, identify the failure it addresses and when recovery must stop. Check affected cancellation, reconnect and partial execution paths. Browser completion, delivery to Codex, tool execution and physical cleanup each need their own evidence.

| Area | Typecheck | Test suite |
| --- | --- | --- |
| Core (`src/`, `tests/`) | `bun run typecheck` | `bun run test` |
| Desktop (`launcher/`) | `bun run launcher:typecheck` | `bun run launcher:test` |

For focused checks, replace the placeholders with explicit file paths. Core tests require the license preload; desktop tests use Node:

```text
bun test --preload ./tests/fixtures/license-preload.ts ./tests/<file>.test.ts
node --test ./launcher/tests/<file>.test.cjs
```

Keep Bun and Node test discovery separate. Use broader suites and `bun run verify` when the change impact or integration/release stage requires them. Reuse prior evidence only after checking applicability; a new source digest or report alone does not require repeating unaffected flows.

## Read when relevant

| Task | Required context |
| --- | --- |
| API or configuration changes | [Reference](docs/reference.md) |
| Component boundaries | [Architecture](docs/architecture.md) |
| Environment setup or contributions | [Source environment](docs/development.md#source-environment), [contributing](docs/development.md#contributing) |
| Before application or real-account tests | [Isolated test procedure](docs/development.md#standard-isolated-test-procedure); verify DEV ownership before control. This includes existing web-login reuse authorizations. |
| Before MCP Bridge tasks | [Tunnel and connector isolation](docs/development.md#mcp-bridge-isolation), including existing creation authorizations |
| Packaging, installer, updater or service tests | [Release manual](docs/release.md); use a disposable VM or dedicated test OS when required to preserve isolation. |

When completed work enters release preparation, ask the maintainer whether to run the [complete independent-session review regression](docs/development.md#independent-review-regression) for that release. If approved, a new DEV main session must delegate the three specified tasks and aggregate their results; the implementation agent cannot replace it. Prior approval is not standing permission, and this decision neither replaces other checks nor authorizes publication.

## Task continuity

Only complex work needing continuity across sessions uses one stable `dev-notes/<topic>.md` per active topic. Keep current scope, decisions, verification limits, blockers and next action at the top. Reference detailed evidence separately. On resumption, check the note against the working tree, evidence and current authorization. Follow the [record lifecycle](docs/development.md#development-records), with second-precision times in Asia/Shanghai (`+08:00`). At completion, integrate durable knowledge into documentation or tests, handle unresolved items and necessary evidence, then remove the temporary note.

## Handoff

State the result and distinguish passed, failed, unexecuted and maintainer-deferred checks. Preserve material failures and explain remaining limitations. Fixtures, authenticated DEV acceptance and real installer validation establish different evidence; a zero exit status or model success statement alone cannot prove live end-to-end success.

Keep raw logs, credentials, browser state, configuration backups and production baselines in ignored `output/` or private DEV storage. Share only redacted conclusions and safe references.
