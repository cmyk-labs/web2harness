# User guide

[English](user-guide.md) | [简体中文](user-guide.zh-CN.md) · [Documentation](../README.md#documentation)

This manual follows the application lifecycle: prepare an installation, connect Codex, run tasks, then update or remove the integration. Start with Native Tools unless your workflow requires MCP Bridge. Detailed settings, model mappings, and context budgets are in the [reference](reference.md); failures are covered in [troubleshooting](troubleshooting.md).

**Contents**

- [Requirements and distribution](#requirements)
- [Install and start](#installation)
- [First connection](#first-connection)
- [Daily use](#daily-use)
- [Tool modes](#tool-modes)
- [Conversation preferences](#conversation-preferences)
- [Models and subagents](#models-and-subagents)
- [Usage and diagnostics](#diagnostics)
- [Runtime controls](#runtime-controls)
- [About the project](#about)
- [Updates](#update)
- [Disconnection and removal](#disconnect-and-uninstall)
- [Manage the request queue](#manage-request-queue)

<a id="requirements"></a>

## Requirements and distribution

Desktop installers are available from the [latest stable release](https://github.com/cmyk-labs/web2harness/releases/latest). Choose the installer matching your operating system and processor; one installer is sufficient. Review its validation and signing limitations before use. Formal installer acceptance is tracked separately in the [release manual](release.md).

| Requirement | Details |
| --- | --- |
| ChatGPT account | Sign in inside the Web2Harness browser. Available Web models follow this account's capabilities. |
| Codex client | Use a working ChatGPT sign-in in Codex so it can request the integrated model catalog. This is a separate session from the launcher browser. |
| Network and local access | Allow access to ChatGPT and the required OpenAI endpoints, and writes to application data and the selected Codex configuration. Source installation also needs access to dependency registries. |
| Source tools | Git, Bun **1.4.0**, Node.js **22.12.0 or later**, and Codex CLI for source command workflows. |
| Desktop build targets | Windows x64; macOS arm64 and x64 on macOS 13 or later; Linux x64 and arm64. Build targets do not imply published or interactively accepted packages. See the [release target matrix](release.md#native-target-matrix). |

Native Tools requires no tunnel, connector, or inference API key. MCP Bridge additionally requires a tunnel, a regular API key with **Tunnels Read + Use** permissions, and connector access in the intended ChatGPT account and workspace.

Finish tasks in the Codex client before applying a route change. If another router or wrapper controls that route, choose one route owner; composition with another route manager is not supported. The [architecture manual](architecture.md) explains how project data and tool permissions cross component boundaries.

Ordinary users may install and use the application on their own workstation. Development and regression work must use the isolated DEV profile. Installer, updater, and removal acceptance requires a disposable VM or dedicated test OS; see the [development procedure](development.md#standard-isolated-test-procedure).

<a id="installation"></a>

## Install and start

The application opens in a 1000×660 DIP normal window with a 900×600 DIP minimum; a smaller display work area takes precedence. The first sizing migration caps legacy large bounds at the default. Saved windows at the previous 900×600 default grow once to 1000×660; other saved sizes remain subject to the new minimum and screen bounds. Subsequent manual sizes and positions are remembered. Startup does not restore maximized or fullscreen mode; native controls still maximize, restore or minimize to the taskbar. The interface fills the available area. Compact windows retain scaling against a 1120×720 baseline, while larger or maximized windows cap automatic app scaling at 100% and use the extra space for content. Normal system display scaling still applies. The sidebar and titlebar keep their normal proportions; long prose has a readable width, while logs, queues and the browser can use the remaining pane. Resizing or restoring does not close the sidebar; its manual state is saved. Existing long pages and log areas remain scrollable.

All workspace pages share the top window titlebar. In Browser, the tab strip and address toolbar sit beneath it, and the web page fills the remaining area. The About introduction uses the same width as its product information section and wraps naturally.

### Select a download

In the filenames below, `<version>` is the version shown on the selected release page. Download its matching asset.

| Device | Installer |
| --- | --- |
| Windows x64 | `web2harness-<version>-win-x64.exe` |
| macOS Apple silicon | `web2harness-<version>-mac-arm64.dmg` |
| macOS Intel | `web2harness-<version>-mac-x64.dmg` |
| Linux x64 | `web2harness-<version>-linux-x64.AppImage` |
| Linux arm64 | `web2harness-<version>-linux-arm64.AppImage` |

Verify the download against `checksums.txt` in the same release. On macOS, open the DMG and copy Web2Harness to Applications. On Linux, grant the AppImage execute permission and launch it from a supported desktop session. Windows installation is described below.

The macOS ZIPs support updates and terminal-only installation; they are not additional prerequisites for DMG users. Advanced users can obtain installation scripts from the matching release's Source code archive. Set `WEB2HARNESS_REPOSITORY=cmyk-labs/web2harness` explicitly. The macOS terminal script downloads the complete desktop ZIP and installs only its embedded runtime and licenses; it does not install the desktop application. To install a preview with the desktop scripts, also set `WEB2HARNESS_VERSION` to that published preview's version without the leading `v`, since automatic stable-version discovery excludes previews.

### Existing source checkout

Run the following from the repository root:

```bash
git --version
bun --version
node --version
codex --version
bun install --frozen-lockfile
bun install --cwd launcher --frozen-lockfile
bun run app
```

Check the required versions before installing. Both dependency installations must succeed; preserve the first failure and resolve the reported cause before continuing. Do not delete lockfiles to force installation. The startup command also checks the locked dependencies before opening the desktop interface.

The expected result is a completed startup screen and the regular Web2Harness workspace. This profile can configure the user's Codex installation. To change the software or validate a fix, use `bun run dev:launcher`, verify the **Web2Harness DEV** label and runtime ownership, and follow the [development manual](development.md) with independent DEV credentials.

### Windows package

For an available release or a controlled acceptance build:

1. Obtain the matching installer and its verification information. Confirm version and architecture; a source checkout alone does not establish the package's authenticity or signing status.
2. Finish affected tasks and choose **Exit** from the target application's tray menu. Closing its window may leave it running.
3. Run the installer as the current user. Windows uses a per-user installation without elevation. Choose a dedicated application directory; protected paths and directories containing unrecognized application files are rejected.
4. Wait for **Preparing and verifying application components** to complete. Do not start Web2Harness while setup or recovery is running.
5. Open the application and complete the connection procedure below.

Setup reports success after application files, the verified private runtime, and installation registration are ready. A registered Windows installation checks readiness during normal startup rather than deploying the runtime again. Missing or damaged runtime files require repair through the matching installer.

For repair, exit the affected application and rerun its installer. Setup retains recovery information and attempts rollback if replacement fails. If recovery also fails, preserve that information and rerun the installer before starting Web2Harness. Do not delete recovery directories or edit ownership records to bypass a failure. See [installation recovery](troubleshooting.md#startup-and-installation).

<a id="first-connection"></a>

## Connect Codex for the first time

Welcome uses a centered layout; short windows scroll to keep actions reachable. The welcome page places the product slogan and short introduction below the brand and version, followed by language selection and Continue setup. Workspace pages, including Product license, use a consistent left-aligned layout. The usage flow on Overview stays expanded, with an added license status and link.

On first use, activate the device license in **License**, choose the interface language, then select **Continue setup** to enter the workspace. Before activation, all pages are readable, but configuration, sign-in and runtime actions are disabled. Initial activation and later updates use the same License page. No GitHub sign-in or Star is required. Once first-run setup is complete, the welcome page does not appear on ordinary restarts.

Browser login, local configuration, and Codex catalog verification are separate checks. Complete them in order:

1. Open **Connection & Models** and select **Native Tools** with **Automatic** interaction.
2. Select **Open browser** and sign in to ChatGPT there. A login in another browser does not transfer automatically. If the page is already signed in but the launcher has not recognized it, use **Recheck sign-in**. The step distinguishes not checked, checking, signed out and verification failure; failures keep the retry action available. Only a verified sign-in enables **Check connection**. After an application upgrade, a connection check from an older version must be repeated.
3. Return to **Connection & Models** and select **Check connection**. Resolve any login dialog or browser check failure before continuing.
4. Select **Apply configuration**. This prepares the runtime and writes the Codex integration. Selecting a mode alone does not activate it.
5. Refresh the affected Codex client's model catalog. If it remains stale, finish its tasks, fully quit that client and its associated background process, then reopen it while keeping Web2Harness running.
6. Confirm that the launcher reports that Codex has read the Web catalog. Select a **(Web)** model and one of its available efforts in Codex.
7. Try a small read-only task: “List this project's top-level files and explain its main entry point.” Confirm the answer returns and inspect any actual tool results in Codex.

Connection is complete when the browser check passes, the intended configuration is active, the catalog is verified, and a task completes. A subsequent model-turn error should be diagnosed at that layer; repeatedly applying a verified route does not repair it.

Keep Web2Harness running while the integration is active. Native Codex models also use the configured local route. To use Codex without the launcher, [remove the integration](#disconnect-and-uninstall) and restart the affected Codex client.

<a id="daily-use"></a>

## Run and continue tasks

Choose the intended project and a **(Web)** model in Codex, then select an effort offered for it. Enter the task normally. During automatic interaction, Web2Harness submits the applicable context to ChatGPT and returns responses to Codex. The task's embedded browser page remains available for observation and is protected from manual input.

Review tool approvals in Codex. Tools remain restricted to the active task's tool access, sandbox, and approval policy. Confirm file changes and command output before treating a task as complete. Continue in the same Codex task when its history is relevant; start a new task when previous context or images should be excluded.

Use Codex's task controls for deliberate interruption. **Runtime controls → Cancel active Codex turn** can affect multiple active turns in the selected runtime profile. Check that scope before using it. During development, control only turns and processes whose DEV ownership has been verified.

| Launcher page | Purpose |
| --- | --- |
| **Overview** | Check the active configuration, readiness, and next incomplete setup step. |
| **Browser** | Sign in, observe automatic execution, or perform a manual handoff. |
| **Connection & Models** | Check connectivity, apply modes and credentials, and inspect model or connector readiness. |
| **Runtime parameters** | Set scheduling, waiting, the context budget, context transport, and ChatGPT conversation reuse and history. |
| **Preferences** | Set window and startup behavior and optional experimental features. |
| **Usage & Diagnostics** | Inspect observed usage, run diagnostics, control runtime turns, and export diagnostic bundles. |

The sidebar language control changes the launcher language. It does not change ChatGPT's website language. **Preferences** also controls background operation after window close, showing the browser when tasks start, and launch at system sign-in. DEV starts explicitly and does not offer sign-in autostart.

The embedded browser blocks human interaction by default on all pages, including idle home, retained conversations, manual Zero Risk and sign-in pages. The notice follows the application language. Mouse, keyboard, scrolling, drag/drop and navigation stay blocked until the user enables interaction; automatic browser input and uploads remain available. Task completion does not unlock the page. You can observe or switch tabs, hide the browser and minimize the launcher. **Stop browser task** stops the selected Web round; stop Codex to interrupt its local tools. Close retained tabs before changing the shared account.

Choose **Enable interaction** in the browser toolbar and confirm to unlock only the current page. This does not stop Codex; manual changes can affect an active task. **Block interaction** immediately protects the page again. New pages, app restart and the next automatic round restore protection. Sign-in popups have their own override, and closing one returns to a protected page. A changed page or task invalidates a pending confirmation. Global zoom remains locked while automatic pages or checks are active.

<a id="tool-modes"></a>

## Choose a tool mode

The tool mode selects the path to Codex tools. The interaction method selects who sends the browser prompt.

| Mode | Interaction | Execution and setup |
| --- | --- | --- |
| **Native Tools**, default | Automatic | Codex executes validated model tool requests. Requires browser login, a passed connection check, applied configuration, and a verified catalog. |
| **MCP Bridge** | Automatic | A ChatGPT connector reaches the active Codex task through a tunnel and local MCP server. Adds tunnel credentials and verified connector binding. |
| **MCP Bridge** | Manual, labelled Zero Risk | The operator sends prompts and MCP carries task responses and tool requests. Uses its own credentials and operator-verified remote binding. |
| **Browser-only**, CLI | Automatic | Returns model responses without local tool execution. Requires the CLI configuration and browser session, with no MCP tunnel. |

Finish active tasks before changing mode or interaction. Select the new values in **Connection & Models**, complete their prerequisites, and choose **Apply configuration**. Until application succeeds, **Active configuration** remains authoritative. Follow any catalog-refresh or client-restart instruction. Manual interaction is available only with MCP Bridge.

### Native tool and attachment support in 1.1.0

Native Tools preserves the installed Codex catalog's Code Mode setting. Codex owns `exec`/`wait`, nested tool execution, sandboxing and approval; Web2Harness transports the declared input format, namespace, call ID and result. Ordinary function tools and custom tools can share a name in different namespaces. Refresh the applied catalog and restart Codex after upgrading. MCP Bridge continues to use its ordinary tool registry.

Automatic interaction accepts inline `input_file.file_data` as canonical base64 or a base64 data URL, with a plain filename. Supported files are PDF and UTF-8 text/source files. They upload as attachments, including files returned by tools; image results remain images. Identical files in one request share an attachment. Provider `file_id` references, local paths, unsupported file types and malformed data fail explicitly. Manual Zero Risk does not automatically transfer these files.

The transport permits up to 10 combined context, skill, file and image attachments, 20 MB per input file/image and 50 MB total. Older image overflow retains the existing explicit omission notice. Text files count toward the token budget; PDF input uses a conservative byte-based reserve because the bridge cannot know ChatGPT's extracted token count. These limits do not imply complete parity with every hosted Codex capability: private encrypted V2 subagent content and remote file IDs remain unsupported.

<a id="mcp-bridge"></a>

### Configure automatic MCP Bridge

Start with a working automatic browser session and Codex catalog. Review the remote tool boundary in the [architecture manual](architecture.md).

1. Select **MCP Bridge** and **Automatic**. If needed, complete **Prepare model catalog** and refresh it in Codex.
2. Open **View credential setup guide**. Create the tunnel and a regular key with **Tunnels Read + Use**, then enter the **Tunnel ID** and **API key**. The key authenticates the tunnel; it is not an inference key.
3. Select **Apply configuration** and wait for the local tunnel to connect before creating the remote connector.
4. Enable ChatGPT **Developer Mode**. Create a new connector with the exact displayed name: **Codex Native2** for the regular automatic profile. Select the matching tunnel, **Authentication: None**, and **Allow all actions**. Connector, tunnel, and key must belong to the intended account and ChatGPT workspace.
5. Select **Verify connector binding** in the launcher and resolve failed checks. Run a small Codex task and inspect its actual tool result.

A running local tunnel alone does not prove a correct remote binding. Workspace policy can restrict connector access. When replacing credentials, use **Replace credentials**, apply the new values, and verify the corresponding binding. Automatic and manual interaction retain separate connection profiles.

DEV MCP testing additionally requires separate profiles, credentials, and tunnel resources, website verification of DEV ownership, and verification of the actual DEV connector binding. Creating fresh DEV resources when ownership is unclear and reusing the desktop ChatGPT web login if DEV logs out are authorized under the [development procedure](development.md#standard-isolated-test-procedure). Names alone do not establish isolation.

<a id="manual-handoff"></a>

### Perform a manual handoff

Apply MCP Bridge with **Manual** interaction using its separate tunnel and key. Create the displayed **Codex Zero Risk** connector and personally confirm the remote tunnel binding, then run **Check local runtime**. The connector name is shared by regular and DEV profiles; it does not prove isolation. The local check does not verify the remote binding.

1. Start a task using the manual Web model entry in Codex.
2. At the handoff prompt, use the prepared clipboard text; select **Copy prompt** again if needed.
3. In the launcher browser, choose the model and effort, attach **Codex Zero Risk**, paste the prompt, and send it. Add any task images yourself; this mode does not transfer them automatically.
4. Only after sending in ChatGPT, select **Sent** in the launcher. Wait for the connector to bind the active task.
5. Repeat the handoff and confirm the model, effort, and connector for each subsequent turn.

Keep the task page open to continue in the same conversation. Its normal address change after the first send preserves continuity. Reloading or switching conversations requires a fresh page with the full Codex context.

The application neither operates nor inspects the ChatGPT page in this mode. Browser usage inspection, automatic context-file and skill uploads, and automatic **New each turn** behavior are unavailable. The optional **Manual Pro model** advertises a larger context profile; enable it only with the required account access and manually select Pro each turn. The application cannot verify that choice, and the larger budget does not work with every effort. See the [model reference](reference.md).

The handoff succeeds when MCP binds the active task and a response returns to Codex. If it waits indefinitely, record the last completed handoff step. “Zero Risk” is the mode's label; account limits and Codex tool permissions still apply.

<a id="conversation-preferences"></a>

## Set conversation and context preferences

**Runtime parameters → Context and conversations** holds the context budget, **Send oversized context as a file**, **ChatGPT conversation reuse** and **ChatGPT history**. They save together with the other runtime parameters: one save checks the license once, runs one setup transaction and restarts the runtime once. Save while tasks are idle; after changing the context budget, restart Codex sessions that use Web models. **Preferences** keeps the window and startup settings and **Skills as files**; a setting there that restarts the runtime shows its new value while it applies. Saving a chat and reusing its conversation are independent choices.

| Setting | Default and behavior |
| --- | --- |
| **ChatGPT conversation reuse → Reuse conversation** | Default. Eligible automatic Sol/Pro routes in Native Tools or MCP Bridge retain the browser conversation associated with a verified Codex task. This reduces repeated context; compaction begins a new context epoch. Under the web-safe budget, a conversation that would outgrow the compaction threshold is replaced by a new one with complete context. |
| **ChatGPT conversation reuse → New each turn** | Off. Eligible automatic Sol/Pro routes create a new browser chat and resend the applicable context each turn. Useful when a connector disappears on follow-up messages, with more transfer and potentially longer waits. Unavailable with manual interaction (Zero Risk). |
| **ChatGPT history → Temporary** | Default for new configurations. Select **Save to history** to save tasks in ChatGPT history, where memory and custom instructions may apply. Upgrades preserve an existing explicit choice. |
| **Send oversized context as a file** | On by default. Context that fits one browser message is sent directly, and a larger one is always split across up to six messages. When on, a context that still does not fit (more than six messages, or one record larger than a message) is sent as one complete text file; when off, that request fails without uploading a file. The triple budget requires it. Requires automatic interaction and is unavailable for Luna. |
| **Context budget → Web-safe/Standard/Triple** | Web-safe is the default and follows the account; see [web-safe budgets](reference.md#web-safe-context-budgets). Standard windows are fixed at 80,000 tokens for Low (Instant) and 272,000 for the other efforts; triple at 240,000/816,000 and requires the file fallback. For standard and triple, usable capacity (95%) and auto-compaction (90%) are read-only derived values. Manual interaction (Zero Risk) uses the fixed budget of its profiles. Restart Codex sessions that use Web models after changing the budget; actual capacity and recall are not guaranteed. |
| **Skills as files (experimental)**, in Preferences | Off. Uploads explicitly selected Codex skills as named text files during automatic interaction. Other skills load through tools. Skills and images share attachment limits. |

File transport and budget record contextPreferenceSources.files/budget separately. Only explicit user choices survive; other sources use files on plus the web-safe budget, subject to mode support. A choice saved before the web-safe budget existed (standard or triple) is kept. Routine synchronization does not mark user intent. Triple multiplies each configured standard window by three: default windows are 240000 (Low/Instant) and 816000 (other efforts), with 95% usable and 90% compaction. Turning the file fallback off returns triple to the web-safe budget and clears its provenance. Manual mode and Luna do not support file transport.

Automatic launcher-hosted saved chats with a Codex thread identity are named after their first completed reply: `YYYY-MM-DD HH:mm · task name · 对话-01`. The short task name comes from the first available human request and remains stable. New dialogue chats increment `对话-02`, `对话-03`; separate summary chats use independent `压缩-01`, `压缩-02` numbers (dialogue / compaction). The timestamp is each chat's creation time in the machine's local timezone. Tool round trips and reconnects keep the title and number. Successful naming happens once, preserving later manual renames. Naming failures are logged without resending the task; an unnamed retained chat can retry naming after a later completed reply. Temporary chats and Zero Risk are not automatically renamed.

Saved-chat continuation checks the exact conversation ID before incremental submission. A changed chat or home screen is rejected; retry to start a new chat with full Codex context. Titles and numbering do not authorize reopening history after a launcher restart. Compaction still starts a new context epoch, and separate summary chats remain saved when history is enabled.

Luna uses native Codex compaction without private history replacement. Browser-only does not retain browser conversations, and manual interaction follows the operator's handoff. Their continuity differs from retained Sol/Pro routes; see the [architecture manual](architecture.md).

Both saved and temporary chats send prompts, files, and images to ChatGPT. Disabling history does not make processing local. Task images come from Codex's conversation context; earlier images can be attached again, without deleting older images. If one submission requires more than ten images, it fails explicitly. Start a new Codex task to exclude earlier task images.

Browser-based image generation is not a supported Web turn. Codex's native Image Gen tool follows its own native backend path, authentication, and allowance. Uninstalling Web2Harness does not remove conversations already saved in ChatGPT.

<a id="models-and-subagents"></a>

## Change models and use subagents

Inspect **Connection & Models → Web models** for the current account's model IDs and efforts, then make the selection in Codex. After account capabilities change, recheck the browser, apply configuration, and refresh the catalog. Local capability fields cannot unlock account features. Exact mappings and context budgets belong to the [reference](reference.md).

Keep Web2Harness as route owner when switching a task between Web and native Codex models. Its native route converts Web checkpoints while preserving native encrypted history. An external router can bypass that conversion. Preserve task history if a switch fails and use [routing diagnostics](troubleshooting.md#codex-routing-and-catalog).

**Compatibility V1** is the default subagent protocol for delegation between native and Web models. **Native** preserves Codex's native protocol settings. Under V2, Web-to-Web delegation uses an explicit plaintext marker; unreadable native encrypted task content is rejected. Child agents retain their selected model, tools, sandbox, and approval rules.

Parallel automatic tasks use separate browser tabs. Starting or resuming another task keeps the currently selected running tab in place, so its model controls are not interrupted by an automatic tab switch. You can still select a task tab explicitly; when the selected task is idle, the next task is shown automatically.

Where the CLI is installed:

```bash
web2harness subagents status
web2harness subagents compatibility-v1
web2harness subagents native
```

`status` reads the setting; the other commands change it. After a change, restart the affected Codex client and start a new task. Begin conservatively with one active agent task. The browser's five-tab ceiling is a local limit, not a safe account concurrency quota. Stop retries when ChatGPT reports an account limit; additional tabs or larger context budgets do not increase allowance.

<a id="diagnostics"></a>

## Inspect usage and diagnostics

**Usage & Diagnostics → Usage** automatically records accepted Web sends in Automatic mode, without an enable switch or an account-check prerequisite. Each accepted send counts as one conversation turn, including tool-result follow-ups and compaction; observing the same send again does not count twice. Counts are grouped by the observed model family (thinking levels combined), with rolling **last 24 hours** and **last 7 days** columns. They do not reset at midnight or at the start of a calendar week, and the overlapping columns must not be added together.

Local usage and model allowance references appear in two equal-height panels with aligned headings, toolbars and table headers. Both tables use the same column widths. Refresh sits beside the seven-day total; plan and reference-period labels sit above their selectors. Recording status and reference notes sit below their respective panels; limited content width stacks each panel with its notes.

Records are stored locally by hashed account identity; the page shows the last identified account and preserves its start time across restarts. All identified account tiers can record sends. Older records are retained during upgrade; previously unidentified models remain in an unknown/legacy category. Earlier sends and activity outside this application cannot be reconstructed. Missed-send warnings remain for seven days across restarts and account checks. Manual interaction does not inspect browser usage or add automatic records; existing history remains visible.

The page explicitly reports **Official usage period unconfirmed**: the current model documentation and verified DEV model menu do not provide this account’s complete Chat model-period boundaries. Rolling counts are auxiliary local statistics, not an implementation of official quota periods. Do not infer the official start from the first local record, your local midnight, Monday, or Work/Codex usage data.

**Official published conversation limits** retains the latest explicit counts found, with their scope, verification date and source links. **Plan reference** defaults to **Pro $200** and can be changed manually; this only selects the reference table and does not change the identified account or local usage records. Omission from a later article alone does not invalidate an earlier published number. The following references were checked on 2026-10-05; this is a verification date, not their publication date:

| Plan reference | Model | Published allowance |
| --- | --- | --- |
| Pro $200 · From 2026-10-30 | GPT-6 Pro | 100/week (subscriber notice transcript) |
| Pro $200 · From 2026-10-30 | GPT-5.6 Sol Pro | 170/day (prior reference; future applicability unconfirmed) |
| Pro $200 · From 2026-10-30 | Both Pro models combined | 200/day (prior reference; future applicability unconfirmed) |
| Pro $100 | Both Pro models combined | 50/week |
| Business Standard | Both Pro models combined | 15/month |
| Business Premium | Both Pro models combined | 50/week |

Pro $200 uses the **2026-10-30 onward** reference. The [official tier notice](https://help.openai.com/en/articles/9793128-about-chatgpt-pro-tiers) confirms that eligible previous allowances end after October 29, but does not print the new count. The 100/week figure comes from a [subscriber’s public transcript of the OpenAI notification](https://community.openai.com/t/pro-200-is-fine-please-don-t-improve-it/1402079); the original email has not been independently verified. Both daily figures and Pro $100 retain the latest explicit [official numeric references](https://help.openai.com/bs-ba/articles/20001354). The daily figures are labeled **prior reference**, with applicability after October 29 unconfirmed; they are not automatically halved. [Business limits](https://help.openai.com/en/articles/12003714-chatgpt-business-models-and-limits) confirms the Business figures. Pro $500 and other unverified models have no fixed count filled in. Choosing a reference plan does not change the logged-in account or local counts. Local rolling counts do not determine official remaining usage or reset times, or trigger quota warnings from these reference values.

For a failure, run **Usage & Diagnostics → Health checks → Run doctor**, then follow the earliest failed check. Checks use descriptive names and show **Passed**, **Not required**, **Needs attention**, or **Failed**. **Not required** means this mode does not need that component; it does not confirm a connection. Expand **Technical details** for the check identifier, original message and additional diagnostics. Production checks **Application configuration**; **Development configuration** appears only in the isolated DEV environment. Passing confirms only the reported configuration/service checks, not a real model or tool task. After one useful reproduction, select **Logs → Export diagnostics**. If startup is blocked, use the startup page's details and diagnostic export. Review the exported content before sharing and follow the [support-report checklist](troubleshooting.md#support-report).

Logs show complete redacted JSON records in a continuous text viewer, newest first. Compact JSON with word wrap is the default; Format JSON adds indentation for all displayed records. Event names, fields, messages and UTC timestamps remain unchanged when switching interface language. Search matches case-insensitive substrings in the full JSON of all available retained records, including field names and values, before pagination. Matches are highlighted in both compact and formatted views; level, source and exact trace/request filters narrow the results. Select a record with the mouse or keyboard to copy its complete JSON or Related logs. Reading or selecting records pauses updates; Show latest resumes them. The footer shows matching counts, retained time range and collection status.

History pages load on demand from a background disk index. Per page, beside Word wrap, offers 25, 50, 100 (default), or 200 records and remembers your choice. Changing it returns to the first page and clears selection while preserving search, filters and the paused/live state. Pages normally stay within 512 KiB, so long records can fill a page before the selected count. A single oversized record occupies its own page and remains complete. Initial indexing and a new keyword search can take longer; subsequent pages reuse cached match positions. Files are reindexed when they change. Browsing uses a fixed snapshot; if it expires, reload explicitly. Long records use simpler text rendering with up to 200 highlighted matches per record; copying preserves the complete redacted JSON. Date-based ZIP export remains independent of paging.

Export diagnostics defaults to all retained logs, with last-24-hours and custom local-time ranges available to the minute (start inclusive, end exclusive). Export ignores viewing filters. The ZIP contains a summary, redacted timeline, export-time environment/configuration snapshot, and collection manifest. Available browser checkpoints, update logs, and process errors are also collected. Missing, unreadable, corrupt, or truncated sources are listed; partial exports remain usable. Application logs rotate with a seven-day/100MiB retention bound; browser checkpoints retain the latest ten traces, and deleted history cannot be recovered. Credentials, conversation bodies, tool input/output, raw screenshots, and browser profiles are excluded by default; nothing is uploaded automatically.

### Storage and cache

Open **Usage & Diagnostics → Storage & cache** to measure installed runtimes, web resource and code caches, retained browser/site data, and logs. Refresh requests a new measurement; sizes are estimates while the application is running. **Clear caches** is available after startup when tasks are idle. It clears HTTP resources and generated code without signing out or deleting cookies, Local Storage, IndexedDB, service workers or saved settings. Caches can grow again as pages load.

After a packaged application starts successfully, background cleanup normally keeps its current runtime and one verified rollback version. Versions referenced by running processes or recovery/configuration records are retained additionally. Unrecognized or damaged directories are preserved; unavailable process information or unfinished installation recovery defers cleanup until a later start. Do not manually delete recovery directories.

Main and helper logs share rotation and archive retention: 4 MiB rotation, up to seven days and a 100 MiB budget per log directory. The launcher and daemon check legacy service stdout/stderr every 30 seconds, preserving a bounded tail while keeping open descriptors usable; these files can temporarily exceed the rotation size between checks. Update, fatal and stream-error archives remain available in diagnostic exports.

Explicitly opening the tray menu or desktop shortcut restores the existing window without waiting for hidden-page painting. Normal startup also has a page-load fallback; hidden sign-in autostart remains hidden until requested.

<a id="runtime-controls"></a>

## Runtime controls

Open **Workspace → Runtime controls** in the sidebar to review the active mode, connection readiness and observed activity. The page separates task control from integration management. Usage, health checks and logs remain under **Usage & Diagnostics**.

- **Cancel active Codex turn** stops requests handled by Web2Harness and their browser turns, keeping the integration configuration. The control shows progress while cancellation runs and reports failures.
- **Remove Codex integration** uses the existing confirmation dialog to disconnect Web2Harness and restore the previous model route. Finish active tasks first. Apply connection settings again before using Web models. This action is unavailable in DEV.

Activity reflects the current browser and application observations; it does not establish that other Codex clients are idle. Unknown or unavailable state is reported explicitly.

<a id="about"></a>

## About the project

The sidebar shows the product name and current version. **About** contains a short product description, platform and update status. Expand **How it works** to see the request flow between Codex, Web2Harness and ChatGPT Web, followed by a table comparing the two desktop modes, Native Tools and MCP Bridge, by execution capabilities, differences from native Codex and usage recommendations. Native Tools is recommended for everyday coding. Two short notes explain task permissions and code orchestration. On narrow windows, the table scrolls horizontally. Third-party notices remain in the repository and distribution.

When a release is available, a small blue update button appears at the bottom of the sidebar with the target version. **About** provides the same action. Both show downloading/installing states and are unavailable while a task is running. Preferences remains focused on conversations, window behavior and experimental features. Overview and Diagnostics continue to show connection and runtime status.

Packaged applications check for stable updates at startup and every six hours. **About → Check for updates** retries immediately and shows the last check time or failure. While downloading, the update button displays a percentage when the server provides a total size, otherwise downloaded MB. SHA-256 verification uses asynchronous file reads to keep the interface responsive; installation still requires verification to pass. Development/source runs keep application updates disabled.

**Usage & Diagnostics → Logs** shows full redacted JSON directly, without opening a separate detail panel. Informational severity and successful delivery do not by themselves mean that a model or tool task succeeded.

<a id="update"></a>

## Update an installation

Finish active tasks and record the current version, installation method, and mode. Preserve necessary configuration and diagnostic evidence locally.

| Installation | Update procedure |
| --- | --- |
| Source checkout | Close the affected launcher. Obtain the intended revision while preserving local changes, install both locked dependency sets, and run `bun run app`. Source runs do not enable automatic updates. |
| Packaged application | When a release is available, use the offered update action or matching platform package. Confirm the replacement starts and reports the expected version. |
| Registered Windows package | Follow the Windows installer procedure above. Runtime preparation is part of setup completion. A failed deployment with attempted recovery is not a successful update. |

After the update, check the browser connection and active mode, follow catalog-refresh instructions, and review the history preference before a sensitive task. Formal release and installer validation remain separate from ordinary use; developers must use the isolated environments specified in the [release manual](release.md).

On Windows, in-app updates download and verify the package before closing the app. The installer then displays a separate progress window, skips repeated configuration and the finish checkbox, and the updater reopens the app after successful installation. Installation details report actual stages and their durations; file progress is specific to each stage, not a whole-install estimate. Manual installation and `/S` silent installation remain supported. An older installed updater, including 1.0.1, still uses its original silent flow for the update that replaces it; the visible flow applies to subsequent updates.

Shortcut icons are stored outside the replaced application directory. Setup updates only existing shortcuts targeting this installation and preserves user-deleted shortcuts during normal upgrades. Icon recovery alone does not indicate installation completion. Local stage timings are stored in `%APPDATA%\Web2Harness-installations\<installation-key>\setup-timings.jsonl`; full data removal also removes these records and icon assets. No system icon-cache reset is required.

<a id="disconnect-and-uninstall"></a>

## Disconnect and uninstall

### Restore Codex without removing application data

1. Finish active tasks that use the integration.
2. In the regular launcher, select **Runtime controls → Remove Codex integration**, confirm and wait for completion.
3. Restart the affected Codex client and verify it works with the restored route before removing application files.

This restores the route recorded before Web2Harness took ownership. If another tool changed it, restoration can refuse to overwrite that configuration; use [route troubleshooting](troubleshooting.md#codex-routing-and-catalog). Production integration removal is unavailable in DEV.

CLI `web2harness route disconnect` temporarily restores the prior route. Restart the affected Codex client afterward. Starting the launcher reconnects an installed integration, so temporary disconnection does not permanently remove it.

### Remove the application and choose data retention

For a Windows package, finish tasks, exit through the tray, and run the platform uninstaller. It restores the managed Codex integration and offers **Also delete all Web2Harness local data**, unchecked by default.

| Choice | Result |
| --- | --- |
| Leave the option unchecked | Keep local data and settings in a disconnected state. The Codex integration is removed. |
| Select the option | Remove only verified installation-owned data roots: settings, launcher browser sign-in, cache, logs, and installed runtimes. Codex login, Codex chats, projects, and unrelated settings remain outside the cleanup scope. |

Full cleanup includes every ordinary file and subdirectory inside the verified application data roots, including new feature and browser data; do not store projects or exports you want to keep inside them. Already removed roots are skipped. If a default root's ownership marker was manually deleted, a matching existing installation record can establish ownership. Missing markers at custom roots, damaged/conflicting markers, or missing installation records require repair before full cleanup. You can leave the cleanup option unchecked to preserve data; integration restoration and file-access checks still apply. Do not manually clear directories or rewrite markers to bypass a failure.

If ownership, route restoration, or file removal cannot be verified, the uninstaller reports failure and stops further removal. Resolve that condition and retry. For source or other platforms, first remove the Codex integration, then quit and remove the application using its normal installation procedure. Identify the active data paths in the [reference](reference.md) before considering any data deletion; deleting program files alone does not prove that routing or local data was removed.

Local uninstall does not delete ChatGPT history or revoke remote connectors, tunnels, or API keys. Remove those separately in the appropriate account settings if they are no longer needed. At completion, verify that Codex uses the intended route and that the chosen local-data retention policy was honored.

<a id="manage-request-queue"></a>

## Manage the request queue

Browser checks show connection/page readiness and actual send verification separately. Paused dispatch does not pass send verification: follow the queue recovery link, review the blocker, then check again. Recovery preserves old outcomes and a separate manual pause; stale confirmations are rejected. Failed checks and authentication changes invalidate current proof. See [browser-check recovery](troubleshooting.md) for details.

In **Runtime parameters → Context and conversations → Context budget**, choose **Web-safe budget** (default), **Standard budget** or **Triple budget**. The web-safe budget keeps the whole task within one browser message and compacts before ChatGPT can lose earlier content; its values follow the account (see [web-safe budgets](reference.md#web-safe-context-budgets)). Standard fixes the Low (Instant) and the Medium/High/Extra High/Pro windows at the native Codex 80k/272k, and triple at 240k/816k (1k = 1,000 tokens). Values are read-only; for standard and triple, usable capacity (95%) and auto-compaction (90%) are derived automatically. Triple still requires the context file fallback and supported mode/account capabilities. Legacy custom windows normalize to the fixed values while preserving a valid standard/triple choice; reapply configuration and restart the corresponding Codex for a stale catalog. Restore defaults changes only the draft. Busy or queued tasks reject saves; idle saves synchronize runtime and catalog transactionally. Whether context becomes a file depends only on the browser message limit, not on the budget. Budgets do not guarantee actual web capacity or complete recall.

**Runtime parameters** is an independent page. Edit concurrent Web turns, queue timeout and minimum send interval, then save explicitly; defaults are four, 30 minutes and three seconds. The UI reports saved/applied status. Unlicensed users can inspect values but cannot save or resume dispatch. See the [parameter rules](reference.md#request-scheduling).

The page also groups automatic tab cleanup (target five tabs, idle retention 30 minutes) and execution waiting (15 minutes without progress; five minutes for automatic attachment processing). Advanced settings lets you lower the retry limit from three to zero. Manual mode instead shows submission waits: 60 seconds for ordinary requests and 120 seconds for compaction. Save explicitly; Restore defaults only edits the draft. Changes apply to new requests or newly retained tabs and do not interrupt existing work. Upload confirmation and protected tool-wait tabs remain enforced.

While the form has unsaved changes, a bar fixed at the bottom of the page offers **Save settings**, **Revert changes** and **Restore defaults**. When the tab retention target is not above the concurrent Web turns, the page notes that completed conversation pages are reclaimed quickly. **View task queue** opens the queue on Runtime controls, where the queue now comes before integration removal. Leaving an edited form offers **Save and leave**, **Discard changes**, or **Keep editing** (also Escape). Invalid settings cannot be saved; save failures preserve the draft. Automatic browser tasks leave edited settings visible and offer **View task**. Drafts are retained locally in this application profile across renderer/window restarts where storage is available. A draft based on an older saved revision cannot overwrite newer settings; discard and reopen to edit the current values. If saving succeeds but live application fails, the page reports that distinction and stays open. Hiding or closing the window keeps the existing background-task behavior.

Overview shows active and waiting counts. **Runtime controls → Request queue** provides state, session and keyword filters, with 25/50/100 rows per page. Session choices include only sessions with tasks matching the selected state and submitted search, across all pages. Finished-only sessions appear under Finished, and an empty result disables the session selector. Changing state or submitting a search resets the session selection. The first page updates automatically; later pages keep result membership stable until you refresh or return to the first page. Model labels preserve the requested family and Sol/Pro selection, with effort shown separately; older retained receipts keep their original labels. Pause new dispatches, cancel waiting requests or stop individual work. The log action opens that request's related logs. Unknown sends and rate limits do not retry automatically; investigate before confirming recovery.

After upgrading MCP Bridge, refresh the current connector's definitions. A registered batch ends its Web response before Codex executes it; real results enter a subsequent Web request. Zero Risk requires paste, send and Sent confirmation for every round, followed by explicit confirmation that the Web response has ended before slot release and tool delivery. It does not inspect or operate the Web DOM.

In Automatic mode, a normal completed reply ends the model round without an extra completion-tool call. Tool execution and a parent's wait for children do not occupy its Web slot. A further model request queues again and reuses its retained conversation when available. Waiting conversations are protected from ordinary idle eviction, with a separate 24-hour retention bound and a 32-page cache; the configurable Web concurrency limit stays unchanged. Cache exhaustion is reported explicitly. Zero Risk still submits replies through its connector and requires your completion confirmation.

### Standalone managed Chrome

Standalone CLI runtimes sharing the same canonical browser session path join one queue owner across processes. They share scheduling defaults, capacity and send spacing; Launcher has its own independent queue and controls.

For an already configured `managed-chrome` profile, replace `PATH` with its Web2Harness home. Status reads saved receipts and does not verify that an owner is alive. Stop that profile's runtime normally before configuring all three values; they apply on its next start.

```bash
web2harness --home PATH browser queue status
web2harness --home PATH browser queue configure --concurrency 4 --timeout-minutes 15 --send-interval-seconds 3
```

After a crash, lost owner, rate limit or uncertain send, inspect status and resolve the cause. Verify that the old runtime and its owned browsers have stopped before explicitly recovering:

```bash
web2harness --home PATH browser queue recover --confirm-browser-stopped
```

Recovery does not stop processes or resend requests. It marks unfinished receipts failed with an unknown outcome and clears the pause; there is no automatic takeover, recovery or replay. Retained request IDs remain protected against re-execution. Start new work after recovery. See the [standalone command contracts](reference.md#standalone-request-queue) for paths and limits.

### HTTP body overload

HTTP 503 `request_body_overloaded` means this request would exceed the service's separate 256 MiB body allocation estimate. Wait for pending requests to settle before retrying a rejected body; increasing Web slots does not raise this budget. HTTP 413 reports a per-request encoded/decoded size or nesting violation. The body estimate is not a hard process-memory cap, and it does not authorize retrying an uncertain browser send. See [HTTP body limits](reference.md#http-body-limits).
