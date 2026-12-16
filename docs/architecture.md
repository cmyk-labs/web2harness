# Architecture and design

[English](architecture.md) | [简体中文](architecture.zh-CN.md) · [Project documentation](../README.md#documentation)

Web2Harness connects Codex's task and tool environment to a signed-in ChatGPT browser session. Codex owns tasks, tool execution, sandbox enforcement, approvals, and workspace changes. Web2Harness owns model routing, browser interaction, protocol translation, and their lifecycle.

This manual follows the system components and execution flow, defining security constraints at the point where they apply. The bridge validates routes, tool inventories, and task ownership; it does not grant additional execution authority or make untrusted model output safe by itself. For operation, use the [user guide](user-guide.md); for fields and budgets, use the [configuration and model reference](reference.md).

**Contents**

- [System context](#system-context)
- [Components and responsibilities](#components)
- [Execution and interaction modes](#execution-modes)
- [Request and tool lifecycle](#request-lifecycle)
- [Conversation state and compaction](#conversation-state-and-compaction)
- [Installation, startup, and shutdown](#installation-and-lifecycle)
- [Security boundaries and data protection](#security-boundaries)
- [Model registry and protocol extension](#model-registry)
- [Failure contracts](#failure-contracts)
- [Runtime log history](#log-history)
- [Development isolation](#development-isolation)

<a id="system-context"></a>

## System context

![Local Codex, bridge, browser and tools; separate remote Web and native inference services](../assets/diagrams/system-context.svg)

*The left boundary contains every local component, including the workspace. Web and native model inference use separate remote paths; Codex retains local tool execution.*

Setup preserves Codex's built-in `openai` provider and directs its Responses traffic to the loopback daemon. The daemon forwards official native model requests to their original backend and adds routes in the `chatgpt-web/` namespace for the browser adapter. The authenticated official catalog remains the source for native models; Web2Harness augments it rather than installing an unrelated static catalog.

A ChatGPT Web route and a native/API model are different execution routes. Similar names do not establish identical capabilities, reasoning options, context capacities, availability, or behavior. Web routes are bound to observed browser families and account capabilities. The adapter does not silently replace a requested Web family, effort, or model version with another one.

The unreleased bridge supports HTTP Responses/SSE and WebSocket `response.create` through the same handler, body budget and lifecycle. Named/default lanes run FIFO; separate lanes can run concurrently within bounded connection queues and existing global Web capacity. Natural-completion steering is available for supported automatic GPT-6 Native Tools requests. Automatic successors inherit original model/effort/settings; pending client tools/approvals require explicit results before continuation. Earlier output-boundary interruption is not implemented. No documented Responses `response.cancel` frame was established; owned disconnect and native precise turn interrupt remain separate cancellation paths.

Continuation history is partitioned by a digest of incoming authorization/account/organization/project, not untrusted frame fields. This separates cache access without granting authentication or tool permissions. WebSocket/prepared history and descendants remain memory-only, including later HTTP continuation, with no snapshot fallback after restart. Cache misses require complete original history without repeating tools. Web `generate:false` retains validated request state with no generation, tool execution or URL download; native prewarm remains unsupported.

Native Search and Image Gen retain independent authenticated forwarding and Codex executors; they do not implement arbitrary hosted declarations. Voice session creation retains its official endpoint through separately managed configuration. Published 2.4.0 is unchanged; the failed DEV continuation remains recorded. Authenticated CLI resume/cancellation/recovery and the public-PDF URL, independent prefill-lane and natural-boundary steering component checks passed. These component results do not certify remote-image live input, raw media or Codex file-tool end-to-end execution. See [capability and evidence boundaries](native-tools-compatibility.md).

<a id="components"></a>

## Components and responsibilities

![Runtime components, process ownership, and transport boundaries](../assets/diagrams/components.svg)

*The upper path shows browser turn coordination. The lower path adds MCP Bridge transport; its tool requests return through the Responses service to Codex for execution.*

| Component | Responsibility | Primary implementation |
| --- | --- | --- |
| Desktop launcher | Onboarding, settings, login, diagnostics, startup gate, and process supervision | `launcher/electron/` and `launcher/src/` |
| Runtime supervisor | Start the optional tunnel and daemon, verify readiness, track owned processes, drain and stop safely | `launcher/electron/runtime/runtime-supervisor.cjs` |
| Responses server | Route models and requests, serve health and authenticated lifecycle controls, count active work | `src/server.ts`, `src/codex/native-passthrough.ts` |
| HTTP body admission | Bound encoded/decoded input and aggregate allocation estimates across Responses and compact requests | `src/http-body.ts`, `src/http-body-budget.ts`, `src/http-body-zstd.ts` |
| Web request scheduler | Share fairness, capacity and send pacing rules across independent Launcher and standalone owners | `launcher/shared/request-scheduler.cjs`, `launcher/electron/runtime/request-queue.cjs`, `src/browser/standalone-request-queue.ts` |
| Protocol bridge | Translate parsed requests and adapter events into native Responses items, SSE, usage, and terminal errors | `src/responses/` |
| Model catalog and registry | Define Web route identity, account gates, supported efforts, context budgets, and catalog augmentation | `src/models/` |
| ChatGPT adapter | Coordinate logical turns, retries, context preparation, tool transport, and compaction | `src/adapters/chatgpt-web/adapter.ts` |
| Browser host and helper | Own Electron views, lease exact surfaces, select and verify UI state, submit and observe turns | `launcher/electron/browser/`, `src/browser/`, and the adapter's `browser/` directory |
| Turn broker and MCP server | Bind connector actions to one active Codex turn and its advertised tools | The adapter's `tools/` directory |
| Codex integration | Apply and restore managed assignments, maintain the integration journal, hooks, and model cache | `src/codex/` |
| Installation helpers | Verify runtime manifests, publish versioned runtimes, and manage Windows install/uninstall transactions | `launcher/electron/installation/`, `src/platform/windows/` |
| Configuration migration | Translate supported persisted schemas into the current configuration contract without runtime-specific side effects | `launcher/shared/config-migration.cjs` |

Within `src/responses/`, `stream.ts` produces SSE events, `json.ts` builds non-streaming responses, and `encoding.ts` holds encoding rules used by both paths. Request parsing and state remain in the same protocol directory so transport differences do not duplicate the response contract.

Within `src/adapters/chatgpt-web/`, `browser/` handles page control and model selection, `conversation/` owns conversation identity and compaction continuity, `prompt/` prepares task context and attachments, and `tools/` owns tool transport and active-turn binding. `adapter.ts` coordinates those modules. These are code responsibilities within the shared adapter, not independent services or alternative DEV implementations.

The browser worker owns the selected page and coordinates the following modules for the active turn.

| Responsibility | Modules |
| --- | --- |
| Session alerts, personalization and cancellation | `session-alerts.ts`, `connector-personalization.ts`, `turn-operations.ts` |
| Model family and reasoning effort | `model-selection.ts`, `model-controls.ts` |
| Composer input, attachment identity and send acknowledgement | `composer.ts`, `attachment-name.ts`, `submission-observation.ts` |
| Independent stream and DOM evidence, deadlines and diagnostics | `response-stream.ts`, `response-dom.ts`, `turn-observation.ts`, `browser-diagnostics.ts` |
| Reply admission, broker commit and recovery | `reply-commit.ts`, `reply-recovery.ts` |

Electron's `runtime/` directory supervises the daemon, while `src/runtime/` implements service and tunnel operations used by the core. Desktop `runtime/setup-checkpoint.cjs` captures, compares, and restores the configuration files affected by setup; the supervisor owns the surrounding transaction and process lifecycle. `launcher/shared/` has no Electron dependency: the desktop package includes it, and the Bun runtime bundles the same pure migration implementation. Schema validation and persistence remain with the respective configuration controllers.

The packaged desktop includes Electron, a platform-matched Bun runtime, the bridge, browser helper, and required runtime resources. The normal desktop path uses its embedded browser and does not require a system Node, Bun, or Chrome installation. Optional macOS passkey login requires installed Chrome for a dedicated temporary login profile, then imports validated session state into Electron and cleans the temporary state; model turns remain in Electron. See [security](#local-and-network-surfaces) for this transfer boundary. MCP Bridge additionally requires the pinned official tunnel client, verified against its release checksum manifest.

Daemon and MCP commands reference the durable versioned runtime under the application home. Temporary package mount locations, such as an AppImage mount, must not become persisted integration commands. The advanced terminal path and its platform requirements are documented in [installation](user-guide.md).

<a id="execution-modes"></a>

## Execution and interaction modes

Runtime mode determines how a Web model reaches Codex tools. Browser interaction mode determines who operates the ChatGPT page. These are distinct settings.

| Runtime mode | Tool request path | Tool execution | Tunnel and MCP |
| --- | --- | --- | --- |
| Native Tools (default) | Structured browser reply → validated Responses tool call | Codex, under its existing sandbox and approval policy | Not started or attached |
| MCP Bridge | ChatGPT connector → tunnel → MCP server → active-turn broker → Codex tool call | Codex, under its existing sandbox and approval policy | Required |
| Browser-only | Browser answer only; Codex receives a notice that local tools are unavailable | No local tool requests from this Web route | Not started or attached |

### Context and transport separation

For batched tool actions the bridge asks the model to print each target ID and outcome before long output. A truncated receipt leaves missing outcomes unknown. Check them against native state before any retry. The bridge preserves the original call and receipt and does not suppress a new call based on matching arguments.

A browser submission contains one sentence defining the bridge role, the original structured request in `codex_context_json` (or its complete context-file equivalent), then a separate `codex_bridge_protocol`. The source snapshot preserves instructions, roles, item/block order, tool namespace trees, custom formats, request controls, call/result IDs, error fields and other input metadata. Runtime indexes are separate and are not replayed as substitute source context. Transport credentials and local routing metadata stay outside the source.

Binary image/file data is carried as validated attachments at its original position; bridge-owned reasoning and compaction envelopes have a reversible decoded view. Unknown content or unreadable provider-encrypted content fails explicitly. The bridge does not delete old model-switch instructions, rewrite handle-like strings, drop old images, trim compaction history or summarize on its own. Only native Codex compaction replaces canonical history. An upload that exceeds the browser limit is rejected; the explicitly enabled Context as File feature can carry complete supported input.

A verified retained prefix is labelled `transport_context.mode=append`, with its item count; fresh requests use `complete`. The host checks hashes of the original Codex prefix and instructions internally. It does not expose that hash for the Web model to recompute from attachment references or reconstructed history. Protocol version 6 starts a separate conversation scope. An appended round leaves out the instructions and tool catalog while their hashes match what the conversation already holds, names them in `transport_context.unchanged`, and carries a short protocol reminder instead of the complete contract; a changed catalog is sent again, and a model that can no longer read the earlier content reports it through context resynchronization. Manual Zero Risk rounds keep the complete form. These labels describe transport, not new Codex roles. Encoding several original roles into one browser message cannot reproduce native API role enforcement or guarantee identical model behavior. Execution, sandbox and approvals remain with Codex.

The MCP tool-call schema now separates `name`, `namespace` and `scope`. Refresh the selected connector's cached tool definitions before using this schema; an old ordinary `wire_name` call fails with a refresh instruction. The existing reserved compaction control still uses `wire_name`. No connector is silently substituted.

<a id="native-tools"></a>

### Native Tools

The adapter includes the current tool definitions in the compiled context. When the browser response completes, it parses structured tool requests against the tools declared by that Codex request. Valid requests become native function or freeform tool-call items. Codex executes them and sends their results in the next model request. A final browser answer becomes the Codex response.

The round prompt states when Codex disabled parallel tool calls, so a block holds exactly one call. Malformed tool blocks produce an explicit adapter failure. A bounded corrective retry can rebuild from canonical Codex history; invalid browser decisions are not adopted as successful tool execution. The adapter cannot add tools or grant permissions through the prompt.

Complete public answers have no bridge-defined character ceiling. An upstream `max_tokens` or `length` finish remains incomplete: only public content verified against the current user/message ancestry can be retained. Automatic recovery continues in the same conversation while each segment adds new public text, with unchanged model, effort, task and cancellation ownership, and stops on no progress, a configured deadline or a 30-minute window. Every send uses the existing queue and usage accounting. Segments preserve exact text; hidden content, incomplete tool blocks and incomplete compaction summaries never become executable calls or replacement history. If recovery cannot complete, JSON/SSE/WebSocket retain the verified text with an incomplete terminal. Exact reconnects replay that terminal without another generation; it does not itself guarantee that Codex will continue the task.

A web model reaches for its own tool channel in most rounds, most of all in the first reply of a conversation. ChatGPT limits that channel to the page's real tools, so a declared Codex tool cannot be called there and the call carries no usable arguments. This is ordinary model behaviour, not an error: only the final reply decides a round, and most rounds with such attempts still return a valid tool block. Repeated failures can still end in a stop or an apology. Nothing in the reply separates that stop from a finished task, and a marker requested in the same message does not help, because models add it to a plan or status update too. A corrective question has recovered some such replies, but is not a completion test and is not sent for every text answer. Historical acceptance also found short continuation messages more reliable than instructions at the end of very large inputs; this is not a universal model guarantee. A new Native Tools conversation therefore takes its context and complete protocol first, in the low-effort mode with only an acknowledgement in reply, and the instruction to continue follows as a short last message in the selected mode. The turn that does the work then has the same shape as an appended round. A request with image or file attachments keeps one message, because attachments stay on the message that refers to them. One compaction epoch keeps one conversation, so the task's momentum is lost only where Codex compaction already requires a new one.

Page tool calls cannot reach the workspace and their results never reach Codex. The worker counts them from the bound response source. When automatic Native Tools permits calls, missing public output or observed page-tool activity without a Codex tool block allows one corrective message in the same conversation. Ordinary replies pass through with their original text, including literal marker lines. A bare `CODEX_TASK_COMPLETE` alone counts as missing output on an eligible round. Only the immediate corrective reply can acknowledge an existing answer. An acknowledgement preserves that answer and a substantive correction replaces it regardless of length. Neither establishes task success. Ordinary correction failure retains the complete original reply, but cancellation and account restrictions still propagate. Hidden page content never becomes an answer. The contract states what page tools cannot reach instead of forbidding them, and that statement grants no authority. It still allows the page's own web search for public sources when no declared Codex tool provides them; those results stay public-web evidence in reply text and never count as Codex execution.

Automatic Native Tools replies can request context resynchronization with a standalone `codex_context_resync` block bound to the current browser attempt. Missing history, unreadable attachments or incomplete context are permitted reasons; stale bindings, extra content and mixed tool calls are rejected before delivery. After physical browser and queue settlement, the adapter invalidates only that retained source and submits the current complete Codex context to a new conversation once. The same model, effort, tools, controls, queue and cancellation boundaries apply. Reconnects share the same runtime and delivery journal, including when Codex appends the bridge's progress message to otherwise identical history and controls; this identity match never rewrites canonical context. Explicit cancellation remains bound to the native thread/turn even if the request fingerprint changes. The recovery has a distinct durable queue identity. A second resync or a failed recovery is terminal, with localized progress/error feedback. No control block becomes a final answer or a successful retained baseline. Manual and MCP modes gain no automatic resync sending, and context budgets, file thresholds and native compaction remain unchanged.

In Native Tools mode, the model catalog preserves Codex's original Code Mode setting. The request parser retains custom-tool format and namespace, and JSON/SSE output restores the same call identity. Top-level identity is the original name plus namespace and kind; internal routing keys never become model-facing aliases. Conflicting declarations for the same identity fail before dispatch. When a reply calls a tool by name without a namespace and no global tool has that exact name, the bridge restores the namespace only from a sole current declaration with that name; ambiguous names and explicitly incorrect namespaces are rejected with a correction, and completions are recorded as `browser.native_tool_namespace_completed`. `exec` and `wait` execute in the outer Codex process; the browser prompt distinguishes them from ChatGPT's own tools. Inline file data follows the same validated attachment path as images, with content-derived filenames and explicit helper capability negotiation. It does not resolve local paths or remote provider file IDs.

<a id="mcp-bridge"></a>

### MCP Bridge

Automatic prose recovery additionally requires a daemon-owned reservation on the same broker channel. Reservation atomically checks idle activity, no pending or sealed batch, and an original tool policy that permits prose; it then closes new tool admission until commit or retirement. Old bindings cannot submit through that lock. A separate reservation identity protects the final aggregate commit without inventing a tool-activity revision. Zero Risk cannot reserve an automatic continuation. The normal round keeps its original native tool capabilities; the lock applies only after verified output truncation and never authorizes a new tool.

The handoff version is fixed when the owner registers each round. Existing configurations default to v1. Explicit `mcpHandoffProtocol: "web2harness-handoff-v2"` uses `codex_submit_tool_call_v2` / `codex_submit_tool_batch_v2`, which omit the input `submission_id`. The host derives that identity from the round, snapshotted tool/policy contract and canonical batch digest, and returns it in the receipt. Only object-key order is ignored; array order and exact code/string content remain significant. Accepted retries reuse the original batch and call IDs. The existing gateway already stabilizes structured object keys; freeform code is not rewritten.

The prompt, inventory, broker binding and tunnel process must select the same version. The v2 endpoint does not advertise v1 submission names, and mixed bindings are rejected. After an explicit version change, finish existing rounds, restart runtime/helper and tunnel, and refresh the connector catalog. Check `protocol`, `submission_identity` and `submission_tool` in the inventory. A stale catalog is an explicit failure; no current round switches versions or guesses the latest token. Downgrading follows the same settled-resource and explicit-selection requirements. Neither version changes the physical completion fence or durable delivery gate.

The browser prompt carries an opaque capability bound to the current Codex request. By default, desktop runtimes use `web2harness-handoff-v1`: the connector reads the tool inventory, then `codex_submit_tool_batch` validates, registers and seals one batch atomically. Its receipt reports `sealed: true`, `execution_state: "not_executed"` and `next_action: "end_web_response"`; accepted does not mean executed. After success, end the Web response immediately. No separate yield call is required; `codex_yield_turn` is an optional, idempotent compatibility acknowledgement. Automatic interaction confirms response completion and physical page-lease release, and persists a durable delivery-intent receipt, before delivering calls to Codex for execution. Canonical tool results arrive in the next request, which enters the queue again. A parent waiting for a child therefore does not retain a Web execution slot.

Each physical MCP message selects the configured connector, including retained conversations. Inventory entries preserve inherited namespace identity alongside the original specification. A fresh document-level completion announcement can establish UI completion; stale announcements and quoted answer text cannot. Response ownership, idle generation, stable DOM and an inactive broker fence are required. In Automatic mode, a completed nonempty reply is a valid round result without a finish call. The owner captures the current answer and commits it against the activity revision; active calls, unsealed batches and a required tool choice cannot be bypassed by prose. Tool-only rounds still require a sealed batch. The owner fence identifies that sealed tool intent, so a normally completed, freshly observed turn may contain no final prose. Missing ordinary answers, partial or unsupported content, interrupted generation, active calls and changed fence revisions cannot use this exception; physical settlement and durable delivery remain mandatory.

Completion freshness follows the live region's semantic state and observed generation activity, not its DOM node identity. Replacing an old completion node does not announce a new completion. After the current generation displays Stop and an empty live region, the same completion text can establish a new completion once generation stops. Conflicting regions or wholly missed transitions do not establish completion. Once Send has acknowledged a grouped user turn, a different complete exchange cannot become its assistant response merely by remounting; the supported assistant-only Activity transition remains available.

Web-round completion does not prove that the user task succeeded. A round returns a reply or tool calls; the next model request continues with real Codex results and a new binding. Pending commands and children use their declared wait/result tools in Codex, outside Web execution slots. Automatic replies need no extra completion call; `codex_finish_turn` remains optional compatibility. Zero Risk requires explicit reply submission and the user's Finished confirmation because it does not inspect the page.

Inventory and manual-start replies identify the current `round_id`, server-derived `round_state`, `sealed` flag and `next_action`. A lookup leaves an open round open; only a sealed submission or final answer permits `end_web_response`. Prior-round receipts do not describe the new round. Duplicate starts are idempotent while the round is live; a committed round rejects them.

MCP inventory diagnostics correlate with the request trace and record loaded, matched and returned counts, pagination, query length and term counts, and exact tool-identifier term matches. They omit query text, tool schemas, task content and binding credentials. These observations do not change search or execution behavior.

Inventory search matches any whitespace/comma-separated keyword against loaded tool names, namespaces and descriptions, ranking exact tool identifiers first. Pagination follows this stable order. Repeated declarations may differ in their top-level display description (for example, Codex's plugin attribution); the current request declaration takes precedence, otherwise the latest successful discovery description is used. All other specification fields must agree structurally. Changes to argument schemas, tool kinds, custom formats or execution metadata remain conflicts. Original source declarations are preserved in the transported context.

The inventory reports the active Codex call controls and the matching `submission_tool`/`submission_field`. When `parallel_tool_calls=false`, use `codex_submit_tool_call` with a single `call` object; parallel requests use `codex_submit_tool_batch` with a `calls` array. The single-call schema rejects arrays before broker admission. A handoff batch still obeys the original call controls; this does not reduce the number of agent sessions admitted to the global queue. Rejected submissions return a specific error code and remain unexecuted. Diagnostics record the rejection category, call count and batch limit, without tool arguments or binding credentials. Validation failures do not authorize changing Codex permissions.

The read-only inventory supports query, offset, limit (default 20, maximum 50) and optional schemas. It labels the catalog as currently loaded tools, exposes discovery before the paged entries, and keeps one copy of each schema. A filtered miss does not prove a capability is unavailable. Deferred tools use the advertised `discovery_tools` entries, including the normalized schema for native `tool_search`. A null `nested_gateway` means no exec gateway is declared; it does not mean deferred tools such as subagents are unavailable. Discovery itself is handed to Codex after the Web round settles. Its real result and newly loaded tool declarations are used in the next queued request; discovery and dependent execution are not combined into one batch.

Top-level tools preserve names, namespaces, input schemas and freeform programs. A namespace is part of a tool's identity, not a reason to use an exec gateway: submit catalog entries with `scope: top_level` and separate `name` and `namespace` fields. Only exports discovered through an advertised exec gateway use `scope: exec`; its discovery query uses `scope: catalog`. The prompt and MCP server share this routing contract. Native `function_call_output`, `custom_tool_call_output` and `tool_search_output` remain in source context; normalized context uses `tool_result`. Codex retains execution, filesystem access, sandboxing and approvals. Zero Risk preserves its tool visibility boundary, excluding raw exec and recursive connector calls.

A redacted delivery-intent receipt is durably persisted before delivery, retaining a batch digest and stable call IDs without tool arguments; persistence failure blocks delivery. Before completion is committed, retries with the same `submission_id` and identical batch reuse the batch and call IDs, including when structured argument keys change order. Conflicts, protocol mixing, expired capabilities and uncertain outcomes fail explicitly. Cancellation before delivery prevents the accepted batch from being delivered or executed; physical cleanup still gates slot release. Restart does not automatically execute old batches. This is a local replay boundary, not a distributed exactly-once guarantee across Codex and the browser.

After upgrading, refresh the selected connector's definitions: `codex_submit_tool_call` and `codex_submit_tool_batch` must advertise atomic submission and sealing, `codex_yield_turn` remains for optional compatibility acknowledgement, and `codex_finish_turn` finishes a response without a pending batch. Automatic and manual interaction keep their explicitly configured identities and tunnels without substitution. The legacy synchronous MCP CLI endpoint remains for compatibility and cannot be mixed with the current round-based adapter. Desktop supervision and standard tunnel startup explicitly select the new protocol.

Completion fencing returns explicit `ready`, `already_committed`, `awaiting_intent`, or `activity_in_flight` states across the owner/helper boundary. Active requests take precedence over missing intent. Automatic reply-capable rounds can be ready without an MCP terminal signal; commit then validates the observed reply. Empty replies fail, and open tool batches remain blocked. The bounded settlement deadline reports `mcp_activity_unsettled` for active work and `mcp_handoff_missing` for a required but absent seal. A changed activity revision invalidates commit. No delivery precedes physical cleanup. Diagnostics distinguish submission received, validated/sealed, and response prepared; preparation does not prove remote receipt. Restart runtime and helper together after this internal contract upgrade.

Round replay uses a versioned semantic fingerprint covering complete input, instructions, tool declarations, call controls, parsed options, model family and compaction format. Object keys are recursively sorted only for hashing; arrays, freeform bytes and the transmitted request are preserved. Reordered object fields reuse the session and call IDs; changed authority or content isolates them. Transport flags do not alter this identity. Thread ownership and retry identities retain their separate roles, and a new request still waits for the old owner's physical settlement. Source and loaded-runtime identities are recorded for diagnostics and build provenance; they do not automatically approve or invalidate manual acceptance.

<a id="browser-interaction"></a>

### Automatic and Zero Risk interaction

Automatic interaction selects the requested browser model and effort, verifies them before Send, submits the prompt and attachments, and observes the response. It supports all three runtime modes. Model selection acknowledges that the composer-owned picker has closed before reading its selected label. Both connector typing and prompt insertion establish a focused, editable composer with a collapsed caret inside it; failure to establish this input state stops attachment. Authentication probes are bounded by host deadlines and invalidated when their page navigates or is replaced; late renderer results cannot overwrite current session state.

Starting or reusing a background task leaves the visible running tab's focus alone. If the picker closes or is rebuilt during a read in the same document, selection or preflight can recover once and must verify the requested family and effort. Recovery never resends a message. A locked option or a confirmed mismatch blocks submission.

Zero Risk is manual interaction, available only with MCP Bridge. The launcher opens the owned surface and copies the compiled prompt to the clipboard. The user pastes it, selects the model, effort, and connector, sends it, and confirms Sent. The launcher does not inspect or manipulate the ChatGPT DOM during manual interaction. After the selected submission tool atomically seals a batch or the connector submits its final answer, the user still confirms that this Web response has ended. Only that confirmation, physical resource release and a durable delivery-intent receipt permit tool delivery. Each subsequent round requires another paste, send and confirmation, with its own request identifier and local nonce.

Manual interaction changes the browser-control boundary. The clipboard prompt still contains sensitive task material, and the Zero Risk name is not a security guarantee: remote data handling, local tool permissions, and account restrictions still apply. Settings, deadlines, attachment limitations, and restart requirements are described in [usage](user-guide.md).

Automatic browser Allow once approval is disabled by default for MCP Bridge. Enabling it changes browser confirmation behavior, not Codex tool authority or approval policy. Browser-only exposes no local tools, but task context is still sent to ChatGPT.

<a id="request-lifecycle"></a>

## Request and tool lifecycle

| Owner | Evidence of a transition |
| --- | --- |
| Task and retained page | `ChatGptTurnSessions` ties the task to its owner key and the retained page to its conversation. A new owner waits for physical settlement and any pending release. |
| Inference round | `ChatGptTurnSession` commits the event journal for the request before writing to an observer. Reconnection reuses committed calls. New tool results can start a new round. |
| Browser send | The worker obtains a permit for each actual send. Input activation alone proves no acknowledgement. The current submission observer or a matching broker receipt must confirm acceptance. |
| Answer and resources | The stream or DOM independently proves identity and completeness. `reply-commit.ts` checks the broker revision before publication. Delivery metadata stays with its admission. The physical owner must acknowledge release separately. A failed cleanup retains its error and any outstanding release intent. |

![Request routing, browser submission, and Codex tool round trips](../assets/diagrams/request-sequence.svg)

*Read from top to bottom: the web model requests a tool, Codex executes it, and the result returns to the model for continued reasoning. Final answers also return through the browser and Web2Harness.*

1. **Accept and route.** The daemon tracks the request, parses native identity and separates original native forwarding from Web processing. Web continuation expands only within incoming auth/account scope. History, model/effort, tools, controls and reference shapes are validated before DNS/browser work; unsupported provider file IDs fail even during preparation.
2. **Queue and acquire ownership.** Web requests enter their Launcher or canonical standalone profile's queue. Admission precedes helper creation, prompt compilation and acquisition of an owned browser surface. With MCP Bridge, the broker also binds the turn capability to the current Codex environment.
3. **Build context.** The adapter compiles instructions, messages, tool definitions, and tool results. It estimates usage against the route's operating budget and the independent composer limit. Eligible retained conversations receive only the new suffix after the last assistant reply; a new surface receives complete canonical context. Image bytes are attached separately with stable references. Context stays inline while the prompt fits one browser message; a larger complete context is staged across at most six messages of whole records, with leading parts acknowledged in the low-effort mode and the task in the final message. Only a context that cannot be staged becomes a context file. Optional context-file and skill-file transport retain explicit read contracts and are gated by their supported modes.
4. **Submit and observe.** Automatic interaction verifies the browser selection and attachment readiness. Submission and response binding use logical ChatGPT turn identities, including virtualized history wrappers, rather than mutable display indexes. The document retains previously observed identities across helper replacement; each Send freezes that history before submission, so scrolling old groups back into view cannot acknowledge a new send. Later observations never extend that frozen baseline to hide a competing turn; a new document starts fresh. Ambiguous or missing identities fail explicitly.
5. **Relay tools or completion.** Native Tools validates the completed structured reply. MCP Bridge delivers a sealed batch after the Web round and physical cleanup; a new queued request carries the real results. Browser-only returns prose. Visible browser status can become reasoning summaries, and stable prose can become commentary.
6. **Settle and release.** A final response, failure, or cancellation settles the logical turn and its activity leases. Reconnects and completed-round replay attach to owned work where possible; they do not justify blindly submitting the same accepted message again.

Remote Web attachments use task/provider/account-bound exact URL grants, public HTTPS only, all-address DNS validation and a pinned connection retaining hostname/TLS checks. Redirects need their own grants. No ambient/browser/provider credentials or proxies are sent. Downloads and Office expansion reserve the request-owned body budget before retention; cancellation and actual cleanup control release. Preparation retains unresolved references with no download. See [reference limits](reference.md#input-references).

SSE heartbeats keep an otherwise quiet transport alive, while a separate adapter-progress watchdog detects a stalled model path. A heartbeat is not evidence that the browser or a tool made progress. HTTP accounting lasts through response-body settlement. Queue waiting and Web execution have separate clocks. Waiting for native tools or child agents does not occupy a Web slot; cancellation retains the slot until physical cleanup completes.

### Queue ownership and body admission

Launcher acquisition reports CDP endpoint discovery and Playwright attachment failures separately. Neither failure authorizes another send. Native target inspection shares the surface selection deadline across peers. A late session is detached without granting ownership. The native subagent observer can retry a transient rollout read (`EBUSY`, `EAGAIN`, `EINTR`) on the next two polls. Each poll rechecks scope. Invalid identity, malformed data and permission failures stop observation. A read retry never reissues a tool call or a cleanup command.

The v1 decoder accepts a nonnegative safe integer `truncate` only for the bound message's `metadata/tool_icons` and `metadata/safe_urls` lists. It still checks the rest of the batch. Rich references it cannot reconstruct require independent verification of the completed DOM for that reply.

After a broken response stream, the worker allows ten awake minutes without progress for same-request recovery. A new stream, visible content changes, trace progress or live external tool work reset this window. A stale Stop button alone cannot keep a broken stream alive. For unavailable or unsupported projections, this window applies only while generation has stopped and completion remains unconfirmed. Expiry reports `chatgpt_request_network_failed` or `chatgpt_completion_unconfirmed` without a resend. Normal generation, explicit user deadlines and post-completion extraction retain their own rules.

Automatic Native Tools and Browser-only turns reconstruct the public final text from the original ChatGPT response before committing it once. The observer is passive: it binds a post-activation generation POST to the owned page, exact prompt and user message, decodes bounded UTF-8/SSE and v1 patches, and verifies conversation identity, ancestry, final-message status and stream completion. Hidden reasoning and tool-message content are excluded. HTTP 200, `[DONE]`, word count and an input API return alone are insufficient. A short response may be read from the same CDP request body; no request is replayed. Native tool parsing, schema validation, sandboxing and duplicate-delivery protection still apply after reconstruction.

The observer subscribes to a bound request before its response headers arrive. It queues early bytes until HTTP 200 and SSE metadata are verified, then decodes the initial buffer before live chunks. Missing bytes invalidate private replay. A completed body read with a different byte count from the reported network data cannot replace the stream.

DOM remains an independently checked fallback for unavailable observation or unsupported presentation, including rich references; source and DOM fragments are never merged. Missing optional `is_complete` or finish metadata does not by itself reject an otherwise uniquely bound, successfully finished final with both stream terminators; input/conversation identity, public-message status and parent-lineage checks still apply. Explicit false completion, non-stop or malformed finish metadata, unfinished status, identity conflicts and late mutations still block fallback; explicit terminal failures retain `response_message_incomplete`. MCP Bridge and Luna checkpoint extraction retain their contracts. Final text waits for application/transport terminal evidence. Normal diagnostics retain bounded structural facts, not response bodies, private reasoning or tokens.

The observed Pro `stream_handoff` is a transport transfer, not a final answer or a server error. It is recognized by its type and the bound conversation ID; exchange IDs, topics and transport options are routing hints for the site's own client, may change shape, and are neither required nor used. A notice that also carries message, delta or terminal fields is rejected. It marks the initial response source as unsupported (`response_stream_handoff`); the existing independent same-turn DOM completion and Markdown coverage checks must validate the eventual answer. The bridge neither subscribes to the supplied routes nor sends another generation, merges fragments, or treats the initial `[DONE]` as completion. Handoffs on another event type or carrying answer semantics invalidate source projection and require independent DOM validation. Identity conflicts, explicit incomplete states and later source errors remain blocking. Private evidence keeps the conversation and known option kinds, redacts exchange/topic identifiers and drops other routing fields while preserving the classification for replay.

Presentation notifications from the official frontend (build `67419903`: `perf_stats`, `toast`, `client_delight_effect`, `user_signal_metadata`, `instant_answer_debug`, and SSE `ping`) are counted and ignored before the delta cursor, as the official client dispatches them; an invalid presentation payload is ignored as it is there. A notification that also carries message, delta, selection or terminal fields is rejected. `content_references_patch` updates the bound public message before content projection, which still defers unsupported references to the DOM. `writing_blocks_metadata_patch` and any other unknown message event without message, delta, selection, failure or terminal fields defer the answer to the independent DOM validator (`response_writing_blocks_unsupported`, `response_event_unrecognized`) instead of failing the turn; the website can add presentation events at any time. Unknown events carrying those fields, unknown patch operations and other SSE event names invalidate that extraction source, not the whole response: only independent current-turn DOM validation may recover it. They never authorize delivery of the rejected source's text. Explicit incomplete states, identity conflicts, server errors and post-termination data remain blocking, including negative evidence observed after projection becomes unsupported. Diagnostics count notification and unrecognized event types; private evidence keeps only notification types.

Separately, failure-only private evidence may retain public-response event data before detach (default 2 MiB / 2,048 events). Capture/replay admits the observed `delta_encoding`, `message` and `delta` names only with supported payload shapes. Hidden `model_editable_context` retains structural fields only; unknown events, error payloads and unsupported shapes remain withheld. Privacy projection removes known private bodies and records gaps; later hidden-channel transitions revoke earlier body-bearing entries. It is not original wire-byte capture. Normal logs contain only its reference/counts. Offline replay neither sends requests nor authorizes delivery; success/cancellation discards this capture. Missing historical failure streams remain missing.

Submission activates Send once, then checks semantic acceptance. After initial observation or stage timeout, read-only reconciliation may wait up to thirty seconds for the same source: confirmation requires one matched request, HTTP 200, input-bound acknowledgement and no identity/observation failure. It retains the send permit and physical cleanup gates; callbacks share one acknowledgement, and cancellation prevents late activation. No second click, reload, rebind or automatic resend occurs. A unique late acknowledgement can resolve this timing window, but does not establish the historical unknown-send cause.

Fault pauses (`send_outcome_unknown`, `browser_unavailable`, `account_rate_limited`) leave unsent requests queued with `blockedBy`, `queue_blocked_<reason>` and a blocking request ID when known. These waiters consume no Web slot, remain cancellable, count against waiting budgets, and expire at their original monotonic deadline. Explicit recovery can dispatch still-owned waiters; it never replays a failed or uncertain send. Restart still interrupts unfinished receipts rather than automatically restoring execution. User pause and ordinary capacity waiting retain the same deadlines. Unknown sends remain globally protected until physical and tool ownership can be reconciled; the absence of a network event is not proof of non-submission. A parent blocked in a native wait holds no Web slot; model rounds used to poll or do independent work do use a slot.

Queue controls require a JSON object response. Invalid JSON, `null`, arrays or primitives fail with `queue_response_invalid`, without exposing the response body or treating an error-page response as a dropped socket. Only the existing read-only `poll` retry for `ECONNRESET` may repeat the same owner/ticket once within its original deadline; enqueue, send and settlement mutations are never replayed on ambiguous transport failure.

The launcher retries only the atomic rename of a flushed queue receipt for transient Windows file locks, using the shared bounded delay schedule. On failure it pauses dispatch, retains dirty state and attempts to remove only the temporary file it created.

Launcher and standalone managed Chrome use the same scheduler core with independent owners and state. Standalone ownership is keyed by the canonical `storageStatePath`, resolving filesystem aliases and Windows casing. One process owns the ledger; other processes join it through an authenticated loopback endpoint bound to profile, owner generation and client identity. The transport carries scheduling metadata, not prompts or executable commands. Joining preserves one shared capacity and send interval for that profile; it does not join the Launcher pool or grant Codex tool authority.

Standalone receipts preserve settings, pauses, send uncertainty and redacted request outcomes. A disconnected client with an unreleased browser resource retains its slot and pauses dispatch. Owner loss does not create a replacement pool; PID death and heartbeat expiry cannot establish physical cleanup. Offline status reads receipts, configuration applies to the next runtime, and recovery requires `browser queue recover --confirm-browser-stopped` after the old runtime and owned browsers stop. Recovery records unfinished work as failed with an unknown outcome. There is no automatic recovery or replay. See the [command contracts](reference.md#standalone-request-queue).

Before route execution, Responses and compact share a **256 MiB service-wide HTTP body allocation estimate**, independent of the scheduler's 256 MiB waiting-body estimate. The reader incrementally enforces 64 MiB encoded input, 128 MiB decoded JSON and 512 nesting levels, charging decoding, retained input and JSON allocation estimates before parsing. Aggregate exhaustion returns HTTP 503 `request_body_overloaded`; per-request size/depth violations return 413. Reservations cover waiting work, native passthrough, response delivery and execution cleanup, including cancellation. The estimate is not a hard RSS cap, and a request below the byte limits may still exhaust it. [Body limits](reference.md#http-body-limits) define the client-visible contract.

<a id="mcp-capability-lifecycle"></a>

### MCP Bridge capability lifecycle

1. **Establish the native environment.** The bridge derives working directory, roots, sandbox policy, thread, and turn from the native Codex envelope. If a resumed task or subagent omits required context, the canonical local rollout must prove the exact identity and source turn. Request metadata may constrain that authority, not invent it. User-authored environment text and tool output are not recovery authority.
2. **Bind one turn.** A random capability is included in one browser task. Each connector action presents it. The MCP server obtains an internal binding and invocation activity lease, neither of which is exposed as a model-controlled authority object.
3. **Resolve an advertised tool.** Tool definitions come from the active request. Discovery and exact-name calls are restricted to that inventory, including supported code-mode tools. Raw exec code and original wait parameters pass through unchanged; Codex validates and executes them. The MCP deadline remains a separate transport limit and may return an explicit timeout. Zero Risk continues to hide its own connector namespace and raw exec to prevent recursive manual handoffs.
4. **Submit and seal.** Submission validates, registers and seals the batch atomically without executing it. End the Web response after acceptance; a separate yield call is optional. The activity lease remains live until the handler settles, including inventory operations that do not invoke a native tool.
5. **Fence delivery and execute through Codex.** Sealing is not execution. Automatic interaction uses the activity-revision fence to confirm Web completion; manual interaction additionally requires local completion confirmation. Only owner-confirmed physical settlement and a durable delivery-intent receipt permit returning native calls to Codex, which owns approval, sandboxing, command sessions and results. Committed rounds reject further connector calls.
6. **Retire.** Completion, cancellation, timeout, or owner cleanup settles the turn and revokes later use of its capability. Retries and reconnects must preserve exact turn ownership rather than create an unrelated authority scope.

Native compaction can replace the request's environment wrapper. Recovery therefore checks the current rollout's exact native replacement history and turn context before reconstructing working-directory and permission context. Repeated identical permission grants can be matched as a set; conflicting grants, unrelated histories, stale turns and user-authored substitutes remain invalid. Recovery never falls back to the server's working directory or broadens sandbox permissions.

If the delivery receipt cannot be persisted or conflicts with an incomplete receipt, delivery stops with `handoff_delivery_unknown`. The original receipt remains intact. Both interaction modes retain the terminal failure for the current native turn, including reconnects that append already delivered progress. They do not open another Web request or reissue tools to recover uncertain delivery. A new native user turn is independent; the operator must check the actual task state before retrying.

The public connector identity also identifies the MCP schema contract. Automatic and Zero Risk use distinct identities and configurations; an incompatible old identity is not a fallback. All supported Web efforts use the same MCP Bridge contract. Model unavailability, connector mismatch, and missing tools fail explicitly.

<a id="conversation-state-and-compaction"></a>

## Conversation state and compaction

When rebuilding v1 compact history, the bridge retains the newest user text within 80,000 UTF-16 code units. If the boundary splits a surrogate pair, the retained suffix starts after the pair. Empty text blocks are omitted. Image retention and the checkpoint summary have separate rules.

![Conversation ownership, retained turns, compaction, and a new context epoch](../assets/diagrams/conversation.svg)

*The left path handles ordinary requests and eligible reuse. The right path runs only when Codex requests compaction; a completed checkpoint starts a new context epoch.*

Three different kinds of state must be kept distinct:

| State | Meaning and lifetime |
| --- | --- |
| Codex history | Canonical task messages and tool results used to compile the next request |
| Local continuation and turn state | Bounded replay caches, round results, checkpoints, and ownership needed for reconnects and compaction |
| ChatGPT conversation | A browser document that may be retained locally and may also be saved in remote ChatGPT history |

**Temporary Chat is the default for new configurations and configurations without a history preference.** Existing explicit choices are preserved. Saved versus Temporary Chat is independent of local conversation reuse. Saved chats can be subject to the account's ChatGPT memory and custom instructions. Changing the saved-chat preference invalidates eligible idle retained surfaces; it never authorizes reopening an arbitrary conversation from remote history.

Retained reuse currently applies to eligible launcher-hosted Native Tools and MCP Bridge routes, excluding Luna and explicit fresh-conversation operation. The identity incorporates the task thread, model, effort/family, provider configuration, and compaction epoch. A retained surface is reused only when the launcher can prove that exact ownership. Before a suffix is sent, the bridge also verifies hashes of the complete previously submitted input prefix and instructions. Revised history starts a new browser conversation; missing prefix evidence sends complete context. Under the web-safe budget, retained conversation usage is reported to Codex so native compaction can occur; approaching the threshold alone does not rotate the conversation ([details](reference.md#web-safe-context-budgets)). Browser-only and Luna do not use this retained-conversation key. Luna uses the same native Codex compaction path, without private rolling checkpoints.

Each task surface is an independent Electron `WebContentsView`. Surfaces share login state through one private persistent partition, but they do not share chat documents or task ownership. Web requests share 1–5 configurable execution slots, with a default of four; additional requests wait in the queue. Closing a running tab destroys its page and terminates its browser turn.

Retained pages do not consume execution slots. A validated tool reply marks its retained page as waiting for tool results; the next admitted request clears that state and reuses the same conversation. When a tool-capable request starts a different conversation epoch, admission waits for the same owner's previous physical work to settle and releases its superseded pages. This applies to Native Tools and both MCP interaction modes; completed response receipts remain replayable and other threads are untouched. Ordinary idle pages remain reclaimable and expire after 30 minutes. Waiting pages are protected from ordinary eviction, with a separate 24-hour expiry and a maximum of 32 conversation pages including active pages. A full protected cache reports an explicit error instead of increasing execution concurrency or silently replacing a parent conversation. Explicit cancellation/closure, history changes and mode-specific retention rules still apply; retention is not unlimited or durable across application restart.

Logical reuse invalidation is separate from physical cleanup: a rejected reply loses reuse eligibility immediately, even if the release channel fails. When a full conversation retirement fails after logical detachment, its owner/key-bound cleanup intent remains in the bounded session registry. A later owned admission or explicit retirement wait retries only that idempotent release, not model or tool work; a continuing failure still blocks new work for that owner. Concurrent observers share cleanup, and aborting an observer does not cancel it. Already committed response receipts remain replayable. Pending/failed full releases count against registry admission capacity; they are not silently expired as if release had succeeded.

Codex 0.155.1 and the inspected official revision `4889e4123a06` skip `Interrupt` hooks for subagents. Automatic Native Tools therefore also observes the canonical local rollout of an already registered child, bound to the configured Codex home, exact thread/turn and parent metadata. This read-only observer does not discover or cancel a parent's other children, grant permissions, or infer termination from model text, socket closure or idle counters. Native `turn_aborted` retires only that turn; `task_complete` establishes that the native turn ended, **not that its task succeeded**, and releases abandoned tool-result pages while preserving committed response journals and healthy final-only conversations. Exact trace checks protect pages transferred to newer turns. Compaction owners use the same exact native identity. A `task_complete` carrying an error still establishes that exact turn's end, not success; an error record alone is not terminal evidence.

The `/admin/interrupt-turn` response's `cancelled_browser_turns` counts matching logical session entries, including committed replay journals whose pages may already have been released. It is not a count of remaining browser pages or proof of a leak. Diagnose physical cleanup using the bound terminal/release evidence and activity, queue and protected-page state recorded before operator teardown.

Lifecycle observation has a bounded 256-scope budget, a 64 KiB initial tail and per-poll read budget, and a 16 MiB JSONL-record bound. Partial records are not interpreted. Missing, corrupt or replaced evidence remains unknown and produces a sanitized warning, not a claim of successful cancellation. Device/inode identities use exact bigint comparisons, including Windows values beyond JavaScript's safe-integer range. Observation and diagnostic callback failures stay local rather than escaping timer/promise callbacks. An uncertain read-only reader close is reported separately from browser cleanup, without blindly retrying a descriptor the OS may already have reused. Failed physical cleanup retains its exact retry closure and capacity slot; a later admission for that thread retries cleanup, while timer ticks do not repeatedly retry it. This supplements the native root interrupt hook; it is not a new hook installed into Codex and does not change MCP Bridge or manual-mode semantics. Acceptance must check protected tool-result pages as well as active transport/browser counts; an operator's explicit teardown is separate evidence from automatic cancellation.

The optional fresh-conversation setting gives each automatic native turn a new chat and complete canonical context. Tool rounds and reconnects inside that turn retain the same owner. The setting is inactive in Zero Risk. It trades additional context transfer for independence from a retained follow-up page.

Automatic saved chats bind the remote conversation ID to their owned surface. Retained acquisition and pre-send validation reject a changed ID or home screen. The launcher serializes a private naming ledger beside its descriptor: hashed task identities, short task names, independent dialogue/compaction counters, creation times, conversation IDs, context keys and naming acknowledgements. Registration is idempotent and survives launcher restart; corrupt data is preserved rather than resetting counters. The ledger is not authority to reopen remote history. Renaming uses the exact conversation's history-row menu after a completed reply; cosmetic failure never resubmits a task. Manual Zero Risk preserves its no-DOM-control boundary. The [user guide](user-guide.md#set-conversation-and-context-preferences) describes naming and failure behavior.

Compaction follows an explicit control flow; it does not treat an ordinary task answer as a checkpoint:

- With MCP Bridge, an eligible retained conversation produces a structured checkpoint tied to its exact source identity. Its one-shot compaction control accepts only that checkpoint and cannot invoke the ordinary tool environment.
- If that retained conversation is unavailable during automatic interaction, or a fresh-conversation setting requires it, a dedicated read-only summarization chat receives canonical Codex history. Native Tools and Browser-only also use the read-only compaction path. Luna also uses the dedicated native compaction path.
- Zero Risk round handoff settles the current response and releases resources before a separate manual checkpoint round receives canonical history. Each round retains send and completion confirmation; results are not injected into an already-ended synchronous call.
- The transaction waits for response settlement and physical helper cleanup before closing the old surface. The native replacement-history or compaction item returned to Codex establishes the next epoch. Its first browser turn starts a new chat.
- Native compaction keeps older human messages but drops synthetic instructions: Codex goals and desktop cross-thread delegations. The completed checkpoint records whether its source was synthetic. An older retained human message then does not replace that task; across repeated compactions the synthetic source carries forward only through the exact earlier checkpoint, and new human input after the summary still takes precedence. This follows the original project's fixes (c168286, 4a9035f, 3b47927).
- Host-attributed goal edits (`user.goal` / `user.goal.omitted` with an `auto-compact-*` history ID) belong to the preceding active instruction, not a new execution owner. Their contents remain instructions and affect the execution revision; later filesystem updates are still checked. Automatic pre-turn compaction with no source instruction can identify exactly one earlier completed checkpoint from the same thread/model/effort, but this does not authorize ordinary replay of the old task. Adapted from upstream c3b24da038d7 and beee796101f4 (MIT).
- Full Access workspace lists describe context, not sandbox grants. A changed list can be corroborated by the current native rollout's `world_state` filesystem; partial merge patches, explicit clears and full snapshots are distinguished. Native task/turn, cwd and permission checks remain mandatory, and restricted policies do not inherit this exception. Midnight UUID subagent inventories are accepted as contextual formatting, never ownership proof.
- The MCP thread-environment cache is optional persistence, not a substitute for current authority checks. Invalid entries are excluded individually; unreadable or unknown-schema files supply no cached authority. A damaged cache or write failure preserves the original file and switches that store instance to memory-only mode with a sanitized warning. Independently verified current requests continue; unavailable authority still fails closed. Restart continuity is not guaranteed while persistence is unavailable.

The continuation cache is size- and time-bounded, with a best-effort private disk snapshot. It can preserve replay across a daemon restart, but it is not a durable task database or independent source of workspace authority. Context and composer limits remain separate: accepting a large attachment does not prove model utilization or a larger underlying model capacity.

Temporary Chat does not remove local continuation state or logs, and local uninstall does not delete remote ChatGPT conversations. Views share a login partition rather than forming separate security principals. Admission and automatic-send spacing limit this Launcher's account traffic.

A continuation after compaction must match the checkpoint and source instruction to the native thread, turn, model, and effort. An environment claim without a new human message must also match the canonical rollout's directory, roots, and sandbox policy. The summary itself never grants filesystem access. Local continuation snapshots are bounded, private caches; they are not independent sources of authority.

<a id="installation-and-lifecycle"></a>

## Installation, startup, and shutdown

![Windows installation, runtime reuse, pre-commit recovery, and read-only startup checks](../assets/diagrams/installation.svg)

*Installation publishes a verified runtime. Ordinary Windows production startup verifies that installation and directs integrity failures back to the installer.*

Installation, upgrade, and repair trust the checksummed package payload. They check the manifest identity, the exact file set and each file's type and size, and hash the four entry files (Bun, CLI, browser helper, command launcher); they then copy into a private staging location, apply the same check to the copy, and publish it through an atomic directory switch and receipt commit. An installed runtime with a valid receipt is reused after that check; one without a valid receipt is rebuilt from the payload. A failed receipt commit restores the previous runtime. The receipt records a completed integrity check; it is not a publisher signature.

On packaged Windows production installations, NSIS performs runtime deployment before reporting success. Its standalone helper records recovery state before replacing the application and refuses a running launcher. It can drain only verified orphan runtimes. Failure restores the prior installation, and an interrupted transaction is recovered on a later installer run. Recovery evidence is retained when recovery cannot complete.

The helper's recovery copy of the application is a copy, because NSIS runs the previous uninstaller from that directory. An existing runtime of the target version, which exists only when the same version is installed again, is moved into the recovery record instead, so rerunning the same installer rebuilds it from the payload. A runtime that cannot be moved, because a Codex hook has a file open or it is on another volume, stays in place with a recovery copy and is reused only with a valid receipt. Shortcuts already on the icon stored outside the application directory are not migrated again before replacement; rollback of a migration removes the icon it stored.

The application keeps its own runtime under `resources/runtime`: license activation and embedded runtime operations run it before any deployment, and packaged DEV profiles deploy from it. Setup therefore copies the runtime into its versioned directory instead of moving the extracted files there; after bundling, that copy is a few hundred files.

**Windows production startup never deploys or repairs runtime files.** It compares manifest and receipt identity and checks four execution entry files. An integrity failure asks the user to close the app and rerun the installer. Other platforms and isolated packaged DEV use their applicable runtime-preparation path. Full diagnostic verification is separate from the lightweight startup check and does not replace files used by running tasks.

Neither the installation check nor the lightweight startup check hashes the other dependency files; explicit diagnostics compare every file with its manifest hash and, on failure, invalidate the receipt so the next setup rebuilds the runtime. An installation receipt also cannot defend against a process with the same user's write access. Release authenticity, operating-system permissions, and runtime integrity are distinct controls.

The launcher initially displays its local startup screen. The workspace mounts after runtime readiness, browser initialization, and the initial snapshot are available. Measurable stages show file progress; other stages show activity without inventing an overall percentage. A preparation error stops the gate and exposes details, safe diagnostic export, and restart.

The launcher is the desktop runtime supervisor. When MCP Bridge is selected, it starts the tunnel and verifies readiness before starting the Responses daemon; otherwise, it starts the daemon directly. It validates versioned health and owned process identities. Autostart launches the application, which owns these child processes. Unexpected child exits have bounded recovery; a crash loop becomes an explicit launcher error.

A requested stop, restart, replacement, or uninstall first drains the runtime through an authenticated control endpoint. New work is rejected. Both active HTTP requests and active browser/tool sessions must reach zero before the supervisor stops the tunnel and requests daemon state flush and shutdown. Missing, malformed, or non-idle control evidence blocks the lifecycle operation. After cleanup the daemon streams its result to the supervisor and closes remaining idle client connections. Outbound keep-alive connections that a just-cancelled turn used (for example through a local proxy) can still hold the process open, so the daemon exits on its own one second after reporting completion (`runtime.daemon_exit_after_shutdown`) instead of waiting for the supervisor's 30-second forced stop. Setup does not implicitly restart an already loaded daemon.

Desktop quit uses one staged coordinator for window, tray, signal and update entry points. It closes admission, cancels owned tasks, verifies runtime shutdown and saves the browser session before permanently closing the queue and browser. `forced-partial` is a failure. After teardown begins, a failed stage keeps admission closed and displays a dedicated recovery screen with retry and diagnostic export; it never presents a partially closed workspace as ready. Retry resumes the first unfinished stage and does not repeat successful stages. A rejected preflight leaves the running workspace available. After a failed shutdown the user can explicitly confirm **Force quit**: each remaining owned resource, including another forced runtime stop, gets one best-effort release, failures are logged, and the application exits. Stage start, completion and failure events carry `durationMs` for slow-shutdown diagnosis.

Disconnecting Codex integration and removing the application are separate operations. The integration journal restores managed assignments and preserves unrelated configuration. Ordinary Windows uninstall disconnects integration, disables application autostart, and retains application data unless the user chooses full cleanup. It archives the active runtime configuration so reinstall does not reconnect automatically. Upgrade uninstallation bypasses this cleanup.

Full cleanup validates installation ownership and removes all ordinary contents of the dedicated core, desktop and installer-cache roots, including new feature or Chromium directories, without a child-name allowlist. Missing roots count as already cleaned. A missing marker is accepted only at an exact default root backed by a matching persisted installation record; custom roots still require their markers. Damaged/conflicting markers, links, path conflicts, or restoration conflicts block destructive cleanup. The independent uninstall helper refuses a running launcher rather than terminating by name. Codex authentication, history and unrelated settings, remote ChatGPT history, and projects/exports outside these dedicated roots remain outside its cleanup scope. Installation registration validates existing identity on startup but writes the profile only when it changes; missing markers can still be repaired. See [installation](user-guide.md) for platform-specific operation and [security](#security-boundaries) for the trust limits of these controls.

<a id="security-boundaries"></a>

## Security boundaries and data protection

The trusted local environment includes the operating-system user account, Codex, the installed Web2Harness runtime, and Electron. Remote dependencies include the selected ChatGPT account/workspace. MCP Bridge also depends on the exact configured connector and OpenAI tunnel service. Repository files, websites, attachments, tool output, and model prose are untrusted content even when they appear inside a valid task.

| Asset | Exposure and protection |
| --- | --- |
| Workspace files and command authority | Available only through tools supplied by the active Codex turn, subject to Codex policy |
| ChatGPT login state | Stored in the private persistent Electron partition and shared by that profile's task views; optional macOS passkey login imports validated state from a dedicated temporary Chrome profile |
| Task context and attachments | Sent to the selected ChatGPT conversation; this can include instructions, source content, images, tool schemas, arguments, and results. After browser automation fills the composer, the website itself may upload the draft through `f/conversation/prepare` before Send (observed on 2026-10-26 in build `67419903`), so a preparation failure that "did not start generating" does not mean the content stayed local |
| Tunnel runtime key | MCP Bridge credential stored in a private file and referenced by path; not placed in command arguments or generated profile text |
| Turn capabilities and lifecycle tokens | Separate secrets for connector turn binding and local lifecycle control; never interchangeable |
| Continuation snapshots and diagnostics | Private local state that can contain task data; raw files are not suitable for public issue reports |

Private files use user-only permissions where supported; Unix permission checks and Windows account access controls have different enforcement mechanisms. The security boundary is the user's private account and filesystem, not an assumption that a POSIX mode makes every Windows file inaccessible to other software. Runtime integrity receipts do not extend this boundary or protect against a compromised operating-system account.

<a id="local-and-network-surfaces"></a>

### Local and network surfaces

The Responses and health listener binds to `127.0.0.1`. Its public request surface has no independent Web2Harness bearer secret: the integration retains Codex's built-in provider and task identity. A local process able to reach the listener is therefore inside the assumed trust boundary. Loopback prevents exposure as a LAN service; it is not protection against a compromised local account.

The launcher's browser descriptor identifies its profile, process, private partition, helper, exact owned surfaces, loopback CDP endpoint, and authenticated control endpoint. The adapter checks that descriptor before attaching. CDP enables control of the owned browser and must remain private; the descriptor and control token must never be published as diagnostics. These ownership checks prevent accidental cross-profile attachment, not a malicious same-user process from using its existing privileges.

Normal sign-in and permitted identity-provider popups stay in launcher-owned views sharing that private partition. Setup requires a server-authenticated session as well as the expected Temporary Chat composer; a visible composer alone does not prove authentication. This normal path does not import an unrelated browser's session.

The optional macOS **Use passkey** flow opens installed Chrome with a dedicated temporary profile. After the user completes sign-in, the flow captures permitted ChatGPT/OpenAI cookies and ChatGPT local storage, validates that state, and imports it into the owned Electron partition. It then verifies the imported session and cleans the temporary transfer state. Import or cleanup failure is reported and triggers cleanup of the partially imported launcher session. This explicit transfer does not reuse the user's ordinary Chrome profile; model turns still run in Electron.

Lifecycle endpoints such as drain, resume, cancellation, interruption, and shutdown require a random application-owned bearer token. The supervisor proves both HTTP and browser/tool idleness before lifecycle replacement. A version string or process name alone is insufficient authority to stop a process.

MCP Bridge uses an outbound HTTPS tunnel and a local stdio MCP process backed by a private socket or named pipe. It does not require a public application listener or inbound firewall rule. The embedded browser contacts ChatGPT, permitted identity providers during sign-in, and authorized attachment resources. Native request forwarding uses the corresponding authenticated official service paths.

<a id="risks-and-controls"></a>

### Principal risks and responses

| Risk | Control and remaining limitation |
| --- | --- |
| Prompt injection | Treat repository content, websites, attachments, and tool output as data. Registry validation constrains available actions, but Codex policy and user review still govern destructive use. |
| Browser-session theft | Keep the private browser profile local. Sign out or revoke affected account sessions after exposure; reinstalling the app alone does not revoke a remote session. |
| Tunnel-key exposure | Use the documented minimum tunnel permissions, file-based storage, and rotation after exposure. Do not paste secrets into issue reports or command arguments. |
| Browser UI drift | Verify narrow model, effort, submission, and completion evidence. Fail rather than substitute another model or fabricate success. |
| Local-process compromise | Loopback and control tokens reduce unintended access but do not sandbox hostile code running as the trusted OS user. |
| Diagnostic leakage | Use **Usage & Diagnostics → Logs → Export safe log**, review it before sharing, and keep raw state and logs private. |
| Account or service limits | Surface the provider restriction; no retry, mode change, or alternate route is intended to evade it. |

The optional local Limits ledger records accepted-send receipts, account hashes, timestamps, and model families rather than prompts or authentication tokens. It is an estimate of submissions observed by this profile, not a remote quota authority or enforcement mechanism. Zero Risk performs no automatic account inspection or submission tracking.

The design does not claim to defend against a compromised OS user, Codex binary, Electron binary, or remote account. It does not bypass ChatGPT plan, workspace, model, or usage restrictions, or turn browser automation into a supported API contract. Private vulnerability reporting and exposure response follow the [security maintenance procedure](release.md#security-maintenance).

<a id="model-registry"></a>

## Model registry and protocol extension

Model definitions are centralized in `src/models/chatgpt-web-model-registry.ts`, with shared route types in `chatgpt-web-model-types.ts`. The `chatgpt-web-models.ts` facade resolves account eligibility and effort groups. `chatgpt-web-context.ts` separates route budgets, compaction thresholds, and single-message transport limits. `model-catalog.ts` combines those definitions with the authenticated native catalog.

A supported addition needs a stable route identity, an observed browser family/version, supported and default efforts, account gates, selector evidence, and an explicit budget policy. Efforts with incompatible budgets require distinct routes; catalog generation must reject unhandled mismatches rather than shrink or silently unify contracts. Hidden compatibility slugs retain their original bindings so saved tasks continue to resolve.

Native catalog entries, API model names, and the browser's Latest label are not evidence for a new Web route. Validate selection before Send, old-task routing, account gates, catalog preservation, and the affected real DEV tool round trip. Use [development](development.md) and [release validation](release.md) for acceptance. Documentation and visual conventions are maintained in the development guide.

Subagent compatibility is also explicit. Compatibility V1 applies a coordinated catalog/configuration contract for native and Web delegation. Native mode preserves the official protocol surface and supplies the selected surface to routed rows. Web-origin V2 collaboration messages use the protocol's plaintext marker; genuinely encrypted native-to-Web payloads are rejected before opening a browser. Existing tasks keep their pinned protocol, so switching requires restarting Codex and starting a new task. Exact managed settings are in [configuration](reference.md#runtime-settings).

<a id="failure-contracts"></a>

## Failure contracts

Error boundaries preserve explicit status, type, code and retryability instead of reclassifying structured errors from their message. Local diagnostics retain bounded, redacted cause and aggregate-error chains with correlation identifiers; internal stacks are not copied into public Responses payloads. Network wrappers retain the original cause. Updater relaunch waits for process creation or an asynchronous launch error: process creation is not proof that the application is ready.

JSON and SSE share terminal classification and compaction eligibility. The first terminal event is authoritative; filtered, truncated, failed or prematurely ended output cannot become replacement history. Tool-choice controls have an explicit conversion from internal identity keys to declared tool kind and separate namespace/name. A required empty allowed-tools set is rejected, while the original Codex source remains unchanged. Browser surface IPC explicitly allows a null result before browser construction and validates its boolean input.

Configuration persistence validates the serialized document through the same loading contract before replacing the existing file. Runtime and DEV preference readers accept UTF-8 BOM consistently; saving preserves an existing BOM and explicit preference provenance.

| Condition | Required behavior |
| --- | --- |
| Unsupported route, effort, account capability, or browser selector | Explicit error; no silent model or effort substitution |
| Ambiguous submission or response identity | Stop the turn; do not resend an accepted message to repair the DOM |
| Invalid structured tool output | Explicit failure and only the bounded corrective retry policy |
| Tool still running or concurrent MCP Bridge activity | Keep completion blocked until causal completion evidence is valid |
| Browser tab closed, task cancelled, or capability retired | Settle owned work and revoke its ability to invoke tools |
| Usage restriction | Surface the restriction; do not switch accounts, modes, or models to evade it |
| Busy runtime or uncertain process ownership | Block replacement/shutdown rather than act on unrelated processes |

<a id="log-history"></a>

## Runtime log history

Runtime and setup/control stdout/stderr share an incremental UTF-8 line decoder. Ordinary line content is bounded to 64 Ki UTF-16 code units before the truncation marker; diagnostic frames use the parser's 262,144-unit limit. Chunk boundaries and CRLF framing do not change a valid record. Oversized diagnostic bodies are omitted rather than forwarded as raw fragments, and collection resumes only after the physical newline. The independent 8 MiB raw command-output capture budget is unchanged.

Descriptor-held service logs retain their open inode with best-effort copy/truncate. Concurrent writes between copying and truncating can be lost; bounded retention is not a lossless audit guarantee.

Runtime log history uses a persistent background worker. It builds sanitized per-file disk caches and an in-memory index of record positions; unchanged files are reused. Search results retain matching positions in up to four snapshots, expiring after five minutes idle. Cursor paging offers 25/50/100/200 records (default 100) with a 512 KiB target; one larger record remains intact on its own page. The current index is bounded to 100,000 records and 128 MiB of cached JSON, with obsolete snapshots evicted to keep the steady-state cache within 256 MiB. The UI reports partial collection and expired snapshots explicitly. Page size is bound to each snapshot cursor and its page boundaries, while cached matching positions can be reused across sizes. The validated preference is stored in the launcher state. Only one query runs with one replaceable pending query, and cancellation cannot publish a partially rebuilt index. Date-based diagnostic export uses a separate collector and is independent of viewing filters and pagination.

## Window and storage lifecycle

Window visibility is independent of runtime verification. Explicit foreground requests survive window creation and restore/show/focus the owned window immediately. The first of `ready-to-show` and `did-finish-load` handles normal initial display exactly once, so a late event cannot reopen a window the user has since hidden. Hidden autostart uses the same controller.

Thirty seconds after packaged workspace initialization, a worker inspects the private version store. The current verified runtime and newest valid rollback are kept; additional process and configuration/recovery references protect older bundles. Full bundle verification precedes removal. Unknown entries, redirected paths and unexpected content are retained; unavailable process inventory or pending installation recovery fails closed. This does not add recursive work to the normal main-thread readiness check.

Storage measurements are asynchronous and on demand. Cache cleanup reserves the queue's idle admission gate and the browser's manual-operation lock, then calls only Electron `clearCache` and `clearCodeCaches` on the profile's shell and ChatGPT sessions. It never calls `clearStorageData`. Log rotation is shared with the detached updater and Bun daemon. Service logs with open descriptors use bounded-tail copy/truncate rather than renaming an inode still being written.

Packages retain English and Simplified Chinese native resources. Runtime staging removes audited, version-specific dependency test suites, preserving licenses and runtime assets; unknown dependency versions are left intact. Bun remains in the installation source, durable current/rollback runtimes and independent Windows uninstall helper because their repair, rollback and uninstall lifetimes differ.

<a id="development-isolation"></a>

## Development isolation

![Separate production and DEV state, endpoints, ownership, and connector binding](../assets/diagrams/isolation.svg)

*Both environments use the same code, shown by dashed links, but keep configuration, login, endpoints, and process ownership separate. A DEV label does not prove remote connector isolation.*

Development and acceptance must use the isolated DEV profile and fixture workspaces described in [development](development.md). Keep production and DEV configuration, credentials, `CODEX_HOME`, browser partitions, descriptors, endpoints, process ownership, and diagnostics separate. Use independent login and file-based credentials. Before MCP Bridge tests, verify remote DEV ownership and the actual connector binding under the development manual's existing creation authorizations.

Do not test by changing production routes, copying production authentication, weakening the machine sandbox, or stopping unrelated processes. Compare production configuration/authentication hashes and relevant process identities before and after live acceptance. Store raw evidence privately. Installer/updater/service checks that cannot respect these boundaries belong in a disposable VM or dedicated test OS. Follow [AGENTS](../AGENTS.md) for automated work and the [development manual](development.md#standard-isolated-test-procedure) for the isolation procedure.

DEV uses the shared server, adapter, model catalog, browser path, and Codex tools. Start live development with `bun run dev:launcher`, then run tasks through `bun run dev:codex` or `bun run dev:chat`. A browser simulator, successful process exit, or model success statement does not replace command-execution and file-change evidence.

[Project documentation](../README.md#documentation) · [Development](development.md) · [Release](release.md) · [Troubleshooting](troubleshooting.md)
