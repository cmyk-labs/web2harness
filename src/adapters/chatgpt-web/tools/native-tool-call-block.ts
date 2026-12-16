import Ajv, { type ValidateFunction } from "ajv";
import { createHash } from "node:crypto";
import addFormats from "ajv-formats";
import { toolIdentityKey, type CodexTool } from "../../../types";

/**
 * Native-tools reply contract.
 *
 * In native-tools mode ChatGPT Web never executes tools itself: it only DECIDES tool calls by
 * writing one fenced block into its reply, and this module turns that text into validated
 * CodexToolCall material. The bridge relays each call back as a Responses function_call /
 * custom_tool_call / tool_search_call item; Codex executes everything under its own sandbox and
 * approvals, then returns the results as function_call_output in the next request.
 */

export const CODEX_TOOL_CALLS_FENCE = "codex_tool_calls";

export interface NativeToolCall {
  /** Internal routing key; never shown as a model-facing tool name. */
  wireName: string;
  name: string;
  namespace?: string;
  freeform: boolean;
  toolSearch: boolean;
  arguments: Record<string, unknown>;
}

export interface NativeToolCallIssue {
  /** 0-based position inside the merged call list; null for block-level problems. */
  callIndex: number | null;
  wireName?: string;
  problem: string;
  /** Static classification only. problem/wireName are private corrective feedback, never logs. */
  category?: "block_json" | "block_shape" | "call_shape" | "tool_name" | "tool_namespace"
    | "tool_kind" | "call_fields" | "arguments_shape" | "arguments_schema" | "empty_block" | "batch_constraints";
  schemaKeywords?: string[];
  /** Private feedback derived only from the current top-level registry; never execution aliases. */
  identityCorrection?: string;
  /** Structural facts only: unknown supplied names and namespaces must not enter diagnostics. */
  identity?: {
    declaredToolCount: number;
    standardTool?: string;
    standardNamespace?: string;
    catalogFingerprint?: string;
    namespaceSupplied: boolean;
    exactNameMatches: number;
    joinedNameMatches: number;
    execGatewayAvailable: boolean;
    toolSearchAvailable: boolean;
  };
}

const SCHEMA_KEYWORDS = new Set("type required additionalProperties enum const anyOf oneOf allOf not if false schema maximum minimum exclusiveMaximum exclusiveMinimum multipleOf maxLength minLength pattern format maxItems minItems uniqueItems contains maxContains minContains maxProperties minProperties dependencies dependentRequired propertyNames additionalItems items".split(" "));

const STANDARD_TOOL_NAMES = new Set(["exec_command", "write_stdin", "apply_patch", "read_file", "list_dir", "update_plan", "spawn_agent", "send_input", "wait", "close_agent", "tool_search", "exec", "parallel"]);
const STANDARD_NAMESPACES = new Set(["functions", "multi_tool_use"]);

/** Only allowlisted standard identities and a whole-catalog digest; never custom names,
 * error messages, schema paths, property names or argument values. */
export function nativeToolCallIssueDiagnostics(issues: readonly NativeToolCallIssue[]) {
  return {
    issueCount: issues.length,
    issues: issues.slice(0, 16).map(issue => ({
      category: issue.category ?? "internal_error", callIndex: issue.callIndex,
      ...(issue.schemaKeywords ? { keywords: [...new Set(issue.schemaKeywords)]
        .filter(keyword => SCHEMA_KEYWORDS.has(keyword)).slice(0, 16).map(code => ({ code })) } : {}),
      ...(issue.identity ? { identity: {
        declaredToolCount: issue.identity.declaredToolCount,
        ...(STANDARD_TOOL_NAMES.has(issue.identity.standardTool ?? "") ? { standardTool: issue.identity.standardTool } : {}),
        ...(STANDARD_NAMESPACES.has(issue.identity.standardNamespace ?? "") ? { standardNamespace: issue.identity.standardNamespace } : {}),
        ...(/^[a-f0-9]{64}$/.test(issue.identity.catalogFingerprint ?? "") ? { catalogFingerprint: issue.identity.catalogFingerprint } : {}),
        namespaceSupplied: issue.identity.namespaceSupplied,
        exactNameMatches: issue.identity.exactNameMatches,
        joinedNameMatches: issue.identity.joinedNameMatches,
        execGatewayAvailable: issue.identity.execGatewayAvailable,
        toolSearchAvailable: issue.identity.toolSearchAvailable,
      } } : {}),
    })),
    omittedIssues: Math.max(0, issues.length - 16),
  };
}

export interface ParsedNativeToolCallReply {
  calls: NativeToolCall[];
  issues: NativeToolCallIssue[];
  /** Reply text with every tool-call block removed — the user-visible assistant text. */
  visibleText: string;
  blockCount: number;
  /** Missing namespaces restored from a sole current declaration; no response text is rewritten. */
  namespaceCompletions: number;
}

interface ToolIndexEntry {
  tool: CodexTool;
  wireName: string;
  validate: ValidateFunction | undefined;
}

function buildToolIndex(tools: readonly CodexTool[]) {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    coerceTypes: false,
    removeAdditional: false,
    useDefaults: false,
    validateFormats: false,
  });
  addFormats(ajv);
  const exact = new Map<string, ToolIndexEntry[]>();
  const byName = new Map<string, ToolIndexEntry[]>();
  for (const tool of tools) {
    const wireName = toolIdentityKey(tool.namespace, tool.name);
    let validate: ValidateFunction | undefined;
    try {
      validate = ajv.compile(tool.parameters as object | boolean);
    } catch {
      // A tool schema Codex cannot express for ajv must not poison the whole reply; the call
      // still reaches Codex, which validates authoritatively and can self-correct via feedback.
      validate = undefined;
    }
    const entry = { tool, wireName, validate };
    exact.set(wireName, [...(exact.get(wireName) ?? []), entry]);
    byName.set(tool.name, [...(byName.get(tool.name) ?? []), entry]);
  }
  return { exact, byName };
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface SplitBlock {
  body: string;
  /** Line range of the whole block, used to strip it from the visible text. */
  startLine: number;
  endLine: number; // exclusive
}

/**
 * Turndown escapes `_` in plain DOM text, and ChatGPT renders the fence's info string as a label
 * chip OUTSIDE the `<pre>` (see P5 incident: the live DOM yields `codex\_tool\_calls` as a text
 * paragraph followed by an anonymous fence). Un-escape only the token we compare, never the body.
 */
function unescapeMarkdownToken(token: string): string {
  return token.replaceAll("\\_", "_");
}

/**
 * Line-based fence scanner. A model's reply must never be parsed with a heroic regex: fences can
 * be indented, carry an info string, or be left unclosed. A block is recognized in either of the
 * two shapes the reply can reach us in:
 *
 *  1. Authored shape — an opening fence whose info token is exactly `codex_tool_calls`
 *     (what the model writes and in-process/dev paths see verbatim).
 *  2. DOM-extracted shape — a standalone `codex_tool_calls` label line (possibly escaped by
 *     turndown) followed by blank lines and a bare opening fence (what the browser Markdown
 *     extraction produces, because ChatGPT's DOM drops the info string from the `<pre>`).
 *
 * Each matched block ends at the next bare closing fence or the completed reply's EOF.
 */
export function splitNativeToolCallBlocks(text: string): {
  visibleText: string;
  blocks: SplitBlock[];
  unclosed: boolean;
} {
  const lines = text.split("\n");
  const kept: string[] = [];
  const blocks: SplitBlock[] = [];
  let unclosed = false;
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index]!.trim();
    let bodyStart: number | undefined;
    if (trimmed.startsWith("```")) {
      const infoToken = trimmed.slice(3).trimStart().split(/[ \t]/, 1)[0] ?? "";
      if (unescapeMarkdownToken(infoToken) === CODEX_TOOL_CALLS_FENCE) bodyStart = index + 1;
    } else if (unescapeMarkdownToken(trimmed) === CODEX_TOOL_CALLS_FENCE) {
      // Detached label: the marker survived as text, so the JSON must sit in the next bare fence.
      let probe = index + 1;
      while (probe < lines.length && lines[probe]!.trim() === "") probe += 1;
      if (probe < lines.length && lines[probe]!.trim() === "```") {
        // The paragraph separator before the label belonged to the block being removed.
        while (kept.length > 0 && kept.at(-1)!.trim() === "") kept.pop();
        bodyStart = probe + 1;
      }
    }
    if (bodyStart === undefined) {
      kept.push(lines[index]!);
      index += 1;
      continue;
    }
    const startLine = index;
    const body: string[] = [];
    index = bodyStart;
    let closed = false;
    while (index < lines.length) {
      if (lines[index]!.trim() === "```") {
        closed = true;
        index += 1;
        break;
      }
      body.push(lines[index]!);
      index += 1;
    }
    if (!closed) unclosed = true;
    blocks.push({ body: body.join("\n"), startLine, endLine: index });
  }
  return { visibleText: kept.join("\n"), blocks, unclosed };
}

function blockCalls(body: string): { calls: unknown[] } | { invalid: string; category: "block_json" | "block_shape" } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    return { invalid: `block is not valid JSON (${error instanceof Error ? error.message : String(error)})`, category: "block_json" };
  }
  if (Array.isArray(parsed)) return { calls: parsed };
  if (isObj(parsed) && Array.isArray(parsed.calls)) return { calls: parsed.calls };
  return { invalid: 'block must be a JSON object of the shape {"calls":[…]} (or a JSON array of calls)', category: "block_shape" };
}

function issueFor(
  callIndex: number | null,
  problem: string,
  wireName?: string,
  category: NativeToolCallIssue["category"] = "call_shape",
  schemaKeywords?: string[],
): NativeToolCallIssue {
  return { callIndex, ...(wireName !== undefined ? { wireName } : {}), problem, category,
    ...(schemaKeywords ? { schemaKeywords } : {}) };
}

function compactAjvErrors(validate: ValidateFunction): string {
  const errors = validate.errors ?? [];
  return errors
    .slice(0, 5)
    .map(error => {
      const path = error.instancePath || "(root)";
      return `${path}: ${error.message ?? "invalid value"}`;
    })
    .join("; ");
}

/** A joined identity may explain a rejection, but must never select a tool for execution. */
function withIdentityCorrection(issue: NativeToolCallIssue, raw: Record<string, unknown>, tools: readonly CodexTool[]): NativeToolCallIssue {
  const sameName = tools.filter(tool => tool.name === raw.name);
  const joinedName = tools.filter(tool => tool.namespace !== undefined
    && (raw.name === `${tool.namespace}.${tool.name}` || raw.name === `${tool.namespace}__${tool.name}`));
  const related = tools.filter(tool => sameName.includes(tool) || joinedName.includes(tool));
  const gateways = tools.filter(tool => tool.freeform && tool.name === "exec" && (tool.namespace === undefined || tool.namespace === "functions"));
  const discovery = tools.filter(tool => tool.toolSearch);
  const declarations = (entries: readonly CodexTool[]) => JSON.stringify(entries.slice(0, 8).map(tool => ({
    type: tool.toolSearch ? "tool_search_call" : tool.freeform ? "custom_tool_call" : "function_call",
    ...(tool.namespace !== undefined ? { namespace: tool.namespace } : {}), name: tool.name,
  }))) + (entries.length > 8 ? ` (${entries.length - 8} more declarations; consult the current catalog)` : "");
  const identityCorrection = [
    "Copy the separate namespace and name fields and the declared call type. These are top-level identities, not aliases or nested exports.",
    `${related.length ? "Matching current declarations" : "Current top-level declarations"}: ${declarations(related.length ? related : tools)}.`,
    ...(discovery.length ? [
      `Declared top-level discovery calls: ${declarations(discovery)}. Use their supplied argument schemas. Discovery extends the top-level catalog through real tool_search_output or additional_tools declarations in a subsequent Codex request.`,
    ] : []),
    ...(gateways.length ? [
      `Declared Code Mode gateways: ${declarations(gateways)}. A result from ALL_TOOLS or a search inside exec does not add top-level declarations. To use an actual discovered nested export, return a custom_tool_call to the declared exec identity with JavaScript in raw input, invoking its exact tools export as documented. Do not put that nested export in the outer name field. If not yet discovered, use only the discovery mechanism in exec's supplied description.`,
    ] : []),
    "Use only this request's declarations and schemas; do not guess a replacement tool or reuse a stale declaration.",
  ].join("\n");
  const standard = related.find(tool => STANDARD_TOOL_NAMES.has(tool.name)
    && (tool.namespace === undefined || STANDARD_NAMESPACES.has(tool.namespace)));
  return { ...issue, identityCorrection, identity: {
    ...(standard ? { standardTool: standard.name, ...(standard.namespace ? { standardNamespace: standard.namespace } : {}) } : {}),
    catalogFingerprint: createHash("sha256").update(JSON.stringify(tools.map(tool => [tool.namespace ?? null, tool.name]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))).digest("hex"),
    declaredToolCount: tools.length, namespaceSupplied: Object.hasOwn(raw, "namespace"),
    exactNameMatches: sameName.length, joinedNameMatches: joinedName.length,
    execGatewayAvailable: gateways.length > 0, toolSearchAvailable: discovery.length > 0,
  } };
}

/**
 * Parse and validate the ```codex_tool_calls blocks of one completed ChatGPT reply against the tools the
 * current Codex round actually declared. Unknown names, malformed JSON, and schema violations are
 * returned as issues (never thrown) so the caller can feed them back for a corrected block
 * instead of failing the turn.
 */
export function parseNativeToolCallReply(text: string, tools: readonly CodexTool[]): ParsedNativeToolCallReply {
  const index = buildToolIndex(tools);
  const { visibleText, blocks } = splitNativeToolCallBlocks(text);
  const calls: NativeToolCall[] = [];
  const issues: NativeToolCallIssue[] = [];
  let namespaceCompletions = 0;
  // Markdown allows EOF to close a fence. Only completed replies reach this parser;
  // JSON parsing and the declared tool contract still reject truncated or invalid calls.
  for (const block of blocks) {
    const decoded = blockCalls(block.body);
    if ("invalid" in decoded) {
      issues.push(issueFor(null, decoded.invalid, undefined, decoded.category));
      continue;
    }
    for (const raw of decoded.calls) {
      const callIndex = calls.length + issues.filter(issue => issue.callIndex !== null).length;
      if (!isObj(raw)) {
        issues.push(issueFor(callIndex, "call entry must be a JSON object"));
        continue;
      }
      const name = raw.name;
      if (typeof name !== "string" || name.length === 0) {
        issues.push(withIdentityCorrection(issueFor(callIndex, 'call entry is missing the required string field "name"', undefined, "tool_name"), raw, tools));
        continue;
      }
      const namespace = raw.namespace;
      const hasNamespace = Object.hasOwn(raw, "namespace");
      if (hasNamespace && (typeof namespace !== "string" || namespace.length === 0)) {
        issues.push(withIdentityCorrection(issueFor(callIndex, "namespace must be a nonempty string when supplied", name, "tool_namespace"), raw, tools));
        continue;
      }
      // Preserve an existing exact identity first, including a declared global tool.
      // Only an otherwise unmatched bare name may recover a sole current declaration.
      // Never use kind, arguments or stale history to break a collision.
      const exact = index.exact.get(toolIdentityKey(namespace as string | undefined, name));
      const candidates = exact ?? (!hasNamespace ? index.byName.get(name) : undefined) ?? [];
      if (candidates.length !== 1) {
        issues.push(withIdentityCorrection(issueFor(callIndex, candidates.length > 1
          ? `ambiguous tool ${JSON.stringify(name)} — supply an exact, uniquely declared namespace/name pair`
          : `unknown tool ${JSON.stringify(name)} — use an exact declared tool name`, name,
          index.byName.has(name) ? "tool_namespace" : "tool_name"), raw, tools));
        continue;
      }
      const entry = candidates[0]!;
      const expectedType = entry.tool.toolSearch ? "tool_search_call" : entry.tool.freeform ? "custom_tool_call" : "function_call";
      if (raw.type !== undefined && raw.type !== expectedType) {
        issues.push(issueFor(callIndex, `tool requires type ${expectedType}`, name, "tool_kind"));
        continue;
      }
      // Untyped legacy calls remain readable. Payloads are validated, never repaired.
      const args = entry.tool.freeform && typeof raw.input === "string"
        ? { input: raw.input } : raw.arguments;
      const fields = entry.tool.freeform && raw.input !== undefined
        ? ["type", "name", "namespace", "input"] : ["type", "name", "namespace", "arguments"];
      const unexpectedKeys = Object.keys(raw).filter(key => !fields.includes(key));
      if (unexpectedKeys.length) {
        issues.push(issueFor(callIndex, `unsupported field(s): ${unexpectedKeys.join(", ")}`, name, "call_fields"));
        continue;
      }
      if (!isObj(args)) {
        issues.push(issueFor(callIndex, entry.tool.freeform ? "custom tool requires raw string input" : '"arguments" must be a JSON object', name, "arguments_shape"));
        continue;
      }
      if (entry.tool.freeform && raw.type !== undefined && typeof raw.input !== "string") {
        issues.push(issueFor(callIndex, "custom_tool_call requires input, not a synthetic arguments wrapper", name, "arguments_shape"));
        continue;
      }
      const validate = entry.validate;
      if (validate && !validate(args)) {
        issues.push(issueFor(callIndex, `arguments for ${name} do not match its schema: ${compactAjvErrors(validate)}`, name,
          "arguments_schema", (validate.errors ?? []).map(error => error.keyword)));
        continue;
      }
      calls.push({
        wireName: entry.wireName,
        name: entry.tool.name,
        ...(entry.tool.namespace ? { namespace: entry.tool.namespace } : {}),
        freeform: entry.tool.freeform === true,
        toolSearch: entry.tool.toolSearch === true,
        arguments: structuredClone(args),
      });
      if (!hasNamespace && entry.tool.namespace !== undefined) namespaceCompletions += 1;
    }
  }
  if (blocks.length > 0 && calls.length === 0 && issues.length === 0) {
    issues.push(issueFor(null, "tool-call block contained no calls — omit the block entirely when no tool is needed", undefined, "empty_block"));
  }
  return { calls, issues, visibleText: visibleText.trim(), blockCount: blocks.length, namespaceCompletions };
}

/**
 * Corrective feedback for a reply whose blocks failed parsing or validation. Sent back to the
 * same ChatGPT conversation so the model can re-issue one corrected block; nothing here reaches
 * Codex, keeping malformed text out of the Responses history entirely. The failing block text is
 * quoted because the retry may run in a fresh browser conversation that never saw the attempt.
 */
export function formatNativeToolCallCorrection(
  issues: readonly NativeToolCallIssue[],
  previousBlockText?: string,
): string {
  const lines = issues.map(issue => {
    const where = issue.callIndex === null
      ? "block"
      : `call ${issue.callIndex + 1}${issue.wireName ? ` (${issue.wireName})` : ""}`;
    return `- ${where}: ${issue.problem}`;
  });
  return [
    "<codex_tool_call_correction>",
    "Your previous tool-call block could not be used:",
    ...(previousBlockText !== undefined && previousBlockText.length > 0
      ? ["<previous_tool_call_block>", previousBlockText, "</previous_tool_call_block>"]
      : []),
    ...lines,
    ...new Set(issues.flatMap(issue => issue.identityCorrection ? [issue.identityCorrection] : [])),
    "No calls from the rejected block were executed. Re-issue the whole intended batch, including any otherwise valid calls, subject to the current call controls.",
    "Re-issue exactly one corrected ```codex_tool_calls block now, or answer normally without any block when no tool is needed.",
    "Use {\"calls\":[…]} with the original type, namespace and name. Function calls use arguments; custom calls use raw input. Fix only the listed errors.",
    "</codex_tool_call_correction>",
  ].join("\n");
}

/**
 * Transport-contract lines describing how ChatGPT must express tool-call decisions. Appended to
 * the native-tools prompt (prompt.ts wiring lives in the mode integration).
 */
/** A statement of fact, not a ban: models try page tools regardless, and only the final reply decides a round. */
const PAGE_TOOL_FACT = "Only a fenced codex_tool_calls JSON block reaches Codex. Page tools and connectors are separate. Their failures do not mean Codex tools are unavailable.";

const PAGE_WEB_RULE = "When the task needs public internet sources and no declared Codex tool provides them, this page's own web search and page reading may gather them. Cite the URLs in reply text and report pages you could not open; such results are public-web evidence, never a Codex execution.";

const FINAL_RULE = "While work remains, every reply must contain the next codex_tool_calls block after any progress text. A plan or status update is never enough on its own.";
const RECEIPT_RULE = "Match results by call_id. Reuse returned agent or job IDs. Print each target ID and status before long output. Failed, pending or truncated calls may have partial effects. Don't replay batches. Instead verify missing outcomes before retrying.";
const WAIT_RULE = "When only waiting for agents or jobs, use the declared wait tool's longest timeout. Each poll costs a message.";

/** What a retained conversation needs repeated each round; the complete contract was sent earlier. */
export function nativeToolCallReminderLines(): string[] {
  return [
    `${PAGE_TOOL_FACT} Use the block format of this conversation's bridge protocol.`,
    FINAL_RULE,
    RECEIPT_RULE,
    WAIT_RULE,
  ];
}

export function nativeToolCallContractLines(): string[] {
  return [
    "Codex executes the supplied tools under its own sandbox and approvals. This page only returns call decisions.",
    "This ChatGPT page's own runtime tools, including direct calls addressed to functions.*, python or canvas, cannot reach the Codex workspace, commands, agents or task state, and Codex never receives their calls or results.",
    PAGE_TOOL_FACT,
    PAGE_WEB_RULE,
    FINAL_RULE,
    RECEIPT_RULE,
    WAIT_RULE,
    'Return calls in one fenced codex_tool_calls JSON block: {"calls":[{"type":"function_call","namespace":"<namespace from declaration>","name":"<original name>","arguments":{...}}]}.',
    "The call block encodes tool calls only. Preserve any user-facing progress update or tool preamble required by the active Codex task as ordinary reply text before the block; the block does not replace that message. Keep private reasoning private, and never invent an execution result.",
    'For custom tools use {"type":"custom_tool_call","namespace":"<namespace from declaration>","name":"<original name>","input":"<raw source>"}. For tool_search use type tool_search_call with name tool_search and arguments.',
    "Use the exact declared namespace, name and kind. A namespace group supplies its namespace to its children. Omit namespace only for a tool declared outside a namespace. Never combine namespace and name into an alias.",
    "For every call to a namespaced tool, copy namespace and name separately from the current declaration, including after compaction and on follow-up turns. A summary or tool result mentioning only the name does not remove its declared namespace. An exact declared global identity remains valid without namespace. The bridge can restore an omitted namespace only from a sole current declaration with that exact name when no global identity matches; ambiguous unmatched names and explicit incorrect namespaces are rejected.",
    "The catalog describes top-level Codex tools. It does not declare members of exec's tools object. Inside exec use only the nested exports and globals declared by its original description or discovered from its runtime ALL_TOOLS; top-level tools do not imply nested exports.",
    "Results from ALL_TOOLS or a search inside exec describe nested exports only; they do not add top-level declarations. Invoke those exact exports inside JavaScript supplied as raw input to the declared custom exec tool. Top-level availability comes from the current Codex request's declarations, including actual tool_search_output/additional_tools; always use that request's namespace, name, type and schema.",
    "A requested capability may be deferred or available only through the declared exec gateway. If it is absent from the initial top-level catalog, use the supplied tool_search or exec discovery mechanism, if declared, before concluding it is unavailable. Discovery is itself an outer Codex call returned in a codex_tool_calls block; never invent tool names or schemas, and keep the original task permissions.",
    "For batched state changes in exec, capture each success or error separately. When closing agents, report only each ID and the state from previous_status or its error. A completed state can contain the entire report. Read reports separately before closing. Missing results are unknown. Leave confirmed actions alone.",
    "Return custom exec source unchanged in input. Codex executes it; this page's own tools and connectors cannot.",
    "Only original Codex function_call_output/custom_tool_call_output/tool_search_output items matched to their outer call_id prove a Codex execution or discovered capability. Webpage tool messages belong to a different runtime, even when their names are identical. After returning a call block, wait for the matching Codex tool output before reporting its outcome. When no call is needed, return the requested answer without a call block.",
    "JSON escaping is transport encoding only. Preserve raw custom input after JSON decoding, including newlines and backslashes.",
    "Answer with the detail the task requires. Keep every tool-call block complete and valid JSON; if a tool payload spans several rounds, make each call independently valid. A reply or tool block cut off before it finishes is incomplete and is never treated as a completed answer or executable call.",
  ];
}
