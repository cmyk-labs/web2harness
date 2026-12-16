<p align="center">
  <img src="assets/readme/hero.svg" width="960" alt="WEB2HARNESS · CHATGPT WEB × CODEX — Reason with web models. Get it done in Codex. Your ChatGPT plan. Your Codex workflow. Put your available web models to work.">
</p>

**Web2Harness** — Use ChatGPT web models, including Pro when available to your account, in Codex with native tool calls, task context, streaming, and image inputs. Optional experimental 3× context budget. Native Tools is the default; no MCP connector or tunnel required.

> [!IMPORTANT]
> **End of maintenance**
>
> On [December 14, 2026](https://help.openai.com/en/articles/6825453-chatgpt-release-notes), OpenAI began rolling out a shared usage allowance to ChatGPT Plus, Pro, and Business users. Under the new policy, higher reasoning and advanced models in ChatGPT on the web draw from the same allowance as Codex.
>
> In light of this change, **updates and maintenance for Web2Harness ended on December 17, 2026**.

<p align="center">
  <a href="https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-win-x64.exe"><img src="assets/readme/download-windows.svg" width="224" height="64" alt="Windows · x64 · Latest stable release"></a>&nbsp;
  <a href="https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-mac-arm64.dmg"><img src="assets/readme/download-macos.svg" width="224" height="64" alt="macOS · Apple silicon · Latest stable release"></a>&nbsp;
  <a href="https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/web2harness-2.6.0-linux-x64.AppImage"><img src="assets/readme/download-linux.svg" width="224" height="64" alt="Linux · x64 · Latest stable release"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#how-it-works">How it works</a> · <a href="#get-started">Get started</a> · <a href="#modes">Tool modes</a> · <a href="#features">Features</a> · <a href="#development">From source</a> · <a href="#faq">FAQ</a>
</p>

<div id="overview"></div>
<a id="features"></a>

## What you can do

Select a **(Web)** model in Codex to use your signed-in ChatGPT account for repository analysis, code changes, command checks, and local file tasks. Work stays in Codex, and tools remain subject to the active task's sandbox and approval rules.

| Feature | What it provides |
| --- | --- |
| Web models and reasoning effort | Adds the Web models available to your account, including Pro when available, alongside native Codex models, with the efforts each route supports. |
| Tool execution | Native mode preserves Codex Code Mode and namespaced custom tools; Codex executes file reads, code changes, and commands permitted for the active task. |
| Conversation continuity | Eligible routes reuse the task's web conversation across tool round trips and follow-up questions, reducing repeated context transfer. |
| History and task context | New configurations use Temporary Chat. Automatic Sol/Pro routes default to the web-safe budget and enable the context file fallback. Standard and experimental 3× budgets are optional. Luna and manual routes use the standard budget. |
| Streaming responses | Supports streaming responses to Codex. In Native Tools mode, answer text and tool calls are returned after the completed web response has been parsed and validated. |
| Images and attachments | Automatic interaction sends images, PDFs, UTF-8 text and source files. Large contexts are sent in acknowledged stages, with an optional file fallback when staging is unavailable. Selected skills can also be sent as text files. |
| Model switching and subagents | Use native and Web models within a task, with subagent delegation governed by the selected compatibility protocol. |
| Desktop management | Sign in, configure modes, check connections, inspect runtime health, and export safe logs in the application. |

**2.2.0 updates:** Refines window sizing and login recovery, adds browser input protection with a confirmed manual override, exposes runtime parameters, and improves Native Tools context recovery. Version 2.2.0 introduced the standard budget with context-file transfer for supported automatic modes. Upgrades preserve explicit user choices. Also improves error handling, tool controls, response completion, configuration persistence and updater launch checks. See the [release history](#release-history) and [release notes](.github/release-notes.md) for validation scope and known limitations.

Available models and efforts depend on the signed-in account and browser checks. See the [configuration and model reference](docs/reference.md); the application does not raise account limits or unlock unavailable models.

[Watch the demonstration](#demo) · [Get started](#get-started) · [Browse the manuals](#documentation)

<a id="product-overview"></a>

## Product overview

<p align="center">
  <a href="assets/posters/web2harness-overview.en.png"><img src="assets/posters/web2harness-overview.en.png" width="49%" alt="Web2Harness product overview and architecture"></a>
  <a href="assets/posters/web2harness-features.en.png"><img src="assets/posters/web2harness-features.en.png" width="49%" alt="Web2Harness features and quick start guide"></a>
</p>

<a id="modes"></a>

## Choose a tool mode

Start with **Native Tools + Automatic interaction**.

| Mode | How tasks run | Required setup |
| --- | --- | --- |
| **Native Tools, default** | Sends web requests automatically and returns validated tool requests to Codex for execution. | ChatGPT sign-in and applied configuration; no MCP connector or tunnel. |
| **MCP Bridge** | Connects requests to the active Codex task through a ChatGPT connector, tunnel, and local MCP service. | Additional tunnel credentials and a matching connector; supports automatic or manual interaction. |
| **Browser-only, available through CLI** | Returns web model answers without local tool execution. | CLI configuration and an available browser session. |

**Automatic and Manual describe browser interaction.** Automatic sends prompts through the application; Manual asks the operator to paste and send them in ChatGPT and requires MCP Bridge. Follow the [user guide](docs/user-guide.md) for configuration.

<a id="demo"></a>

## Demonstration and task examples

The recording shows selecting a Web model and reasoning effort in Codex, then using native tools to inspect a project.

<p align="center">
  <img src="assets/demos/demo.gif" width="960" alt="Selecting a Web model and reasoning effort in Codex, then inspecting a project with native tools">
</p>

After connecting, try this in Codex:

> List this project's top-level files and explain its main entry points and startup flow. Do not change files yet.

For a task that changes files, state the goal and acceptance criteria:

> Inspect this project's startup flow and fix one reproducible issue. Run the relevant tests, then explain the changes, test results, and anything that remains unverified.

A task typically follows **select a Web model → submit a task → receive a web answer or tool request → approve and execute in Codex → return results and continue reasoning**. It may require several tool round trips. Assess completion through actual file changes, command output, and test results.

<div id="get-started"><a id="quick-start"></a></div>
<a id="installation"></a>

## Get started

You need Codex on your computer and a ChatGPT account you can sign in to. The header buttons download the Windows x64, macOS Apple silicon and Linux x64 installers directly. The [v2.6.0 release page](https://github.com/cmyk-labs/web2harness/releases/tag/v2.6.0) also includes macOS Intel and Linux arm64 builds. Verify the file against the [SHA-256 checksums](https://github.com/cmyk-labs/web2harness/releases/download/v2.6.0/checksums.txt). Installed apps can check for updates in **About**. See the [user guide](docs/user-guide.md) for platform requirements or [run from source](#development).

1. **Start Web2Harness.** Use a package matching your platform and architecture, or run from source. Without activation, Product license opens first and other pages remain available for browsing. Enter the publisher's license for this device to enable protected actions; first-time language selection follows activation. Upgrades from 1.x also require activation. See [licensing](docs/licensing.md).
2. **Sign in through the browser.** Open **Connection & Models**, sign in to ChatGPT in the application browser, and run **Check connection**.
3. **Apply configuration.** Select **Native Tools** and **Automatic**, then choose **Apply configuration**.
4. **Choose a Web model.** Refresh the Codex model catalog or restart the affected client as prompted. Select a model marked **(Web)** and one of its supported reasoning efforts.
5. **Run a task.** Start with the read-only example above and confirm that the answer and tool results return to Codex. Keep Web2Harness running while the integration is in use.

A successful setup preserves native Codex models and adds available Web models. If a step fails, use [troubleshooting](docs/troubleshooting.md) to identify the failing layer.

<a id="how-it-works"></a>

## How it works

![Codex accesses ChatGPT Web through the local Web2Harness service; Codex retains tool execution.](assets/diagrams/system-context.svg)

Web2Harness manages browser sessions and translates between Codex requests and web model responses. The default Native Tools mode returns validated tool requests to Codex, and tool results become input to subsequent reasoning. MCP Bridge transports tool requests through a connector and tunnel.

See [architecture](docs/architecture.md) for component responsibilities, request sequences, conversation reuse, and data boundaries.

<a id="development"></a>

## Run from source

The source repository is [cmyk-labs/web2harness](https://github.com/cmyk-labs/web2harness). Source development requires Bun 1.4.0. Node.js 22.12.0 or later is also required. From the root of an existing checkout:

```bash
bun install --frozen-lockfile
bun install --cwd launcher --frozen-lockfile
bun run app
```

For code changes or fix validation, launch the independent DEV profile:

Prepare an isolated test license and public-key manifest as described in [licensing](docs/licensing.md) first. Source execution requires `WEB2HARNESS_LICENSE_KEYS_FILE`; release builds pin those public keys into the runtime.

```bash
bun run dev:launcher
```

See the [development guide](docs/development.md) for environment setup, independent sign-in, and isolated acceptance. Packaging and installer acceptance are covered in the [release manual](docs/release.md).

<a id="faq"></a>

## FAQ

- **Does using web models affect my remaining Codex allowance?** If your account has [shared usage](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits), higher reasoning and advanced models count toward that allowance. Text chats on Instant are exempt, but any step that automatically switches to higher reasoning counts. Check **Settings → Usage** in ChatGPT for your remaining allowance and reset time.
- **Does the experimental 3× budget increase the web model's capacity?** It triples the standard catalog window and compaction threshold on supported automatic Sol/Pro routes with file fallback enabled. Account limits and recall still depend on the web model. The bridge keeps context inline when it fits. An encoded context over 32 KiB can still fit inline or be sent in stages. Only when neither works can the enabled fallback send it as a TXT file. See [context budgets and file transport](docs/reference.md#context-files).
- **Can I still use native Codex models?** Yes; Web models are additional entries. Native requests also pass through the local service while it manages the route. Before discontinuing the application, remove its integration as described in the [user guide](docs/user-guide.md).
- **Does saving history guarantee reuse of the same web chat?** These settings are independent. History controls whether ChatGPT retains the chat; reuse also depends on the mode, task ownership, and context continuity.
- **Why do my models and effort choices differ from someone else's?** The catalog follows account capabilities. Instant and Thinking may have separate entries when their context budgets differ. Exact mappings are in the [configuration and model reference](docs/reference.md).

<a id="release-history"></a>

## Version history

User-visible features, fixes, and compatibility changes are recorded by version, newest first.

| Version | Date | Changes |
| --- | --- | --- |
| 2.6.0 | 2026-12-17 | Sends long contexts in acknowledged stages and retains goals and delegated tasks across native compaction. Adds grouped conversation settings, shutdown progress and force quit. Improves installation, model picker recovery, catalog refresh and tool delivery. |
| 2.5.6 | 2026-10-22 | Recognizes Chinese effort labels, allows configuration without a valid license while keeping execution gated, clarifies startup options, and fixes hidden attachment-control detection and known metadata-removal frames. An independent main/three-agent DEV task delivered all 70 requests; configuration consistency and array-patch boundary findings remain known limitations. |
| 2.5.5 | 2026-10-22 | Improves send fallback and strict model-menu recovery, response/tool delivery diagnostics, queue reconnection and per-page failure isolation; adds optional host-derived MCP v2 submission identity and updates Electron. Authenticated Native Tools, MCP/Zero Risk and an independent main/three-agent task were exercised; historical unknown causes and manual installation gaps remain. |
| 2.5.4 | 2026-10-22 | Preserves the complete public progress tail at successful completion; traces first-observed interruptions across requests, queue attempts and helpers; retains model-state history and bounded failure context in diagnostic exports. Preserves Codex tool, permission and wait behavior; historical reset and model-check causes remain unproven. |
| 2.5.3 | 2026-10-21 | Separates browser connectivity from blocked send verification, preserves structured errors, invalidates stale check results, and adds guarded queue recovery with retained blocker summaries. Preserves native Codex tools and unknown-send protection. |
| 2.5.2 | 2026-10-21 | Keeps click as the preferred send action with a guarded Enter fallback before any real input; retains input failure evidence, exposes queue send stages, and improves suspension timing and exact model-header checks. Historical incident root causes remain unproven. |
| 2.5.1 | 2026-10-21 | Distinguishes unconfirmed attachment observations from upload failures; adds bounded reads of the original processing response, protects cancellation and timeout states, avoids retries for permanent failures, and records attachment stages and public-text delivery fingerprints. Updates Vite to its security patch. Historical timeout root causes remain unproven. |
| 2.5.0 | 2026-10-20 | Extracts complete answers after generation finishes; separates operation timeouts and retries a failed upload once; extends native search, attachments, original audio and WebSocket continuation; validates structured output, image editing and task steering; keeps controls at normal size in large windows and unifies browser window chrome. Documented compatibility limits remain. |
| 2.4.0 | 2026-10-17 | Fixes hidden-window activation from tray and desktop shortcuts; automatically reclaims old runtimes while retaining the current version, one rollback and active/recovery references; adds storage usage and cache cleanup, bounded auxiliary logs and smaller packages. |
| 2.3.1 | 2026-10-17 | Fixes full-data uninstall rejecting new application directories; handles missing default-directory ownership markers, already removed data and cleanup retries; avoids rewriting unchanged installation records; makes download buttons link directly to platform installers. |
| 2.3.0 | 2026-10-17 | Extends default browser protection to idle, sign-in and manual pages; fixes Standard/Triple context budgets; adds MCP cooldown scheduling and transport-health recovery; improves web answer integrity, native tool delivery and current/history diagnostics. |
| 2.2.0 | 2026-10-16 | Refines window sizing, login recovery and About presentation; adds browser input protection with a confirmed manual override, configurable runtime parameters and Native Tools context resynchronization. Makes context defaults and saved preference sources consistent; improves error causes, tool controls, JSON/SSE completion, configuration persistence and updater process-launch checks. |
| 2.1.0 | 2026-10-16 | Adds a shared web-request queue with concurrency, expiry and send-interval controls; improves multi-agent tool handoff, retained-chat input preparation and model catalog recovery; supports complete long-context TXT attachments and improves request diagnostics. |
| 2.0.0 | 2026-10-10 | Refines desktop layouts and usage views; adds raw JSON logs, full-history search, related-request filtering and configurable pagination; exports diagnostic bundles by date range, improves event coverage and redaction, and speeds up large log histories. |
| 1.2.0 | 2026-10-09 | Adds GPT-6 and GPT-5.6 Sol family/effort selection, model-level local usage and recoverable send receipts. New configurations default to Temporary Chat. Stabilizes browser viewports, repeated paragraphs and formula extraction; updates security dependencies. |
| 1.1.1 | 2026-10-05 | Preserve original Codex context and tool declarations, namespaces, call scopes, and raw exec input. Separate bridge transport instructions; verify retained-history prefixes and reject unsupported content without silent trimming. Refresh MCP tool definitions after upgrading. Fix automatic tab switches interrupting model selection during parallel tasks, and add three mandatory live release acceptance cases. |
| 1.1.0 | 2026-10-05 | Preserve native Code Mode and namespaced custom tools, input formats and call identities. Transfer inline PDF/text/source files through real attachments and preserve image fidelity hints. Add manual and periodic update checks, check timestamps, download progress, responsive checksum verification and readable log summaries. |
| 1.0.2 | 2026-10-05 | Adds a blue sidebar update notice with download/install states. Windows updates show a separate installer progress window and reopen the app after completion; setup keeps shortcut icons outside the replaced application directory and records stage durations. Fixes the plan-reference dropdown's dark colors and defaults its reference table to Pro $200. The update from an older updater such as 1.0.1 still uses its original silent flow; the new window applies to subsequent updates. |
| 1.0.1 | 2026-10-05 | Saved chats use creation time, a stable task name, and separate dialogue/compaction sequence numbers. Retained saved conversations are checked by conversation ID before incremental submission; tool round trips refresh the owned browser viewport to preserve reuse. Local usage recording is automatic, with per-model rolling counts and published policy references clearly separated from unconfirmed official periods. Health checks show readable names and distinct statuses; Native Tools diagnostics and persistent missing-record warnings are corrected. |
| 1.0.0 | 2026-10-04 | Initial Web2Harness version. Adds account-aware Web models and reasoning efforts to Codex, defaults to native tools, and supports conversation reuse, saved chat history, and context management. Includes MCP Bridge and Browser-only modes, an English and Simplified Chinese desktop workspace, connection settings, runtime controls, and diagnostics. Provides native packaging for Windows, macOS, and Linux, with runtime preparation during Windows setup and lightweight warm-start checks. |

<a id="documentation"></a>

## Documentation

Start with the user guide. Go directly to troubleshooting for a failure, and consult the other manuals as needed.

| What you need | Manual |
| --- | --- |
| Installation, connection, mode setup, daily use, upgrades, and removal | [User guide](docs/user-guide.md) |
| Startup, model catalog, task execution, or installation failures | [Troubleshooting](docs/troubleshooting.md) |
| Setting defaults, model efforts, context budgets, commands, and storage | [Configuration and model reference](docs/reference.md) |
| Components, request flow, conversation lifecycle, and permission boundaries | [Architecture](docs/architecture.md) |
| Source development, contributions and review, isolated tests, naming, and documentation maintenance | [Development manual](docs/development.md) |
| Builds, packages, acceptance, publication, rollback, and security maintenance | [Release manual](docs/release.md) |
| Capability cases, manual acceptance records and case extensions | [Acceptance tests](docs/acceptance-tests.md) |
| Dated answer-delivery findings, historical failures, and supporting evidence | [Investigation archive · 2026-10-19](docs/investigations/2026-10-19-answer-delivery/README.md) |

See [Contributing and review](docs/development.md#contributing) for submissions, [Report a vulnerability](docs/release.md#vulnerability-reporting) for private reports, and the [repository instructions](AGENTS.md) for automated work.


<a id="project-notes"></a>

## Project notes

Web2Harness is an independent open-source research project for technical research, learning, and experimentation. It is not recommended for production use and is not affiliated with, authorized, sponsored, or endorsed by OpenAI. Its browser integration depends on ChatGPT interface and service behavior. Use accounts that you own or are authorized to use, subject to applicable service terms and workspace policies.

The project continues development from [miuuyy/codex-chatgpt-web](https://github.com/miuuyy/codex-chatgpt-web) at commit `7579422`, the 6.0.0 code baseline dated September 23, 2026. Web2Harness maintains its own application identity, documentation, and release lifecycle.

The project is distributed under the [MIT License](LICENSE). The original copyright notice and MIT license are preserved in [LICENSES/codex-chatgpt-web-MIT.txt](LICENSES/codex-chatgpt-web-MIT.txt). The root license identifies subsequent Web2Harness contributions. The research positioning does not change the permissions in the license.
