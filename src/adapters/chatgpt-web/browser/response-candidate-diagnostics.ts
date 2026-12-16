/** Structural diagnostics only. This module neither reads bodies nor authorizes an answer.
 * Values crossing the diagnostic boundary are fixed enums, booleans, counts, local ordinals and
 * plain model slugs; unknown roles/channels/recipients are never echoed (they may contain private data).
 */
export interface ResponseCandidateStructure {
  id: string;
  role: unknown;
  channel: unknown;
  recipient: unknown;
  status: unknown;
  endTurn: unknown;
  contentType: unknown;
  hidden: boolean;
  parent?: string;
  complete?: boolean;
  finishType?: string;
  serverModel?: string;
  serverEffort?: string;
}

const enumValue = <T extends string>(value: unknown, allowed: readonly T[]): T | "missing" | "null" | "other" =>
  value === undefined ? "missing" : value === null ? "null"
    : allowed.includes(value as T) ? value as T : "other";
const booleanState = (value: unknown) => value === undefined ? "missing" : value === null ? "null"
  : value === true ? "true" : value === false ? "false" : "other";

export type ResponseEventDispatchStage = "notification" | "ping" | "metadata_patch"
  | "stream_handoff" | "message_or_delta" | "unrecognized";

/** A rejected frame's location and fixed top-level key census, never its values or unknown keys.
 * frameIndex is one-based across transports, including encoding/notification data frames.
 * SSE names outside the known protocol are reduced to "other", even if they look innocuous.
 */
export function responseUnsupportedEventDiagnostics(frameIndex: number, event: string,
  stage: ResponseEventDispatchStage, value: unknown) {
  const object = value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  const has = (key: string) => object !== undefined && Object.hasOwn(object, key);
  return { frameIndex, sse: { type: enumValue(event, ["message", "delta", "delta_encoding", "ping", "error"]) }, stage,
    keys: { hasType: has("type"), hasMessage: has("message"), hasInputMessage: has("input_message"),
      hasValue: has("v"), hasPath: has("p"), hasOperation: has("o"), hasCursor: has("c"), hasOp: has("op"),
      hasError: has("error"), hasErrorCode: has("error_code"), hasStatus: has("status"),
      hasEndTurn: has("end_turn"), hasIsComplete: has("is_complete"), hasFinishDetails: has("finish_details"),
      hasContent: has("content"), hasMetadata: has("metadata"), hasParentId: has("parent_id"),
      hasConversationId: has("conversation_id"), hasMessageId: has("message_id"),
      hasContentReferences: has("content_references"), hasWritingBlocks: has("writing_blocks"),
      hasAuthor: has("author"), hasRole: has("role"), hasChannel: has("channel"), hasRecipient: has("recipient"),
      hasContentType: has("content_type"), hasId: has("id"), hasTurnExchangeId: has("turn_exchange_id"),
      hasModelSlug: has("model_slug"), hasRequestedModelSlug: has("requested_model_slug"),
      hasThinkingEffort: has("thinking_effort"), hasOptions: has("options"), hasTopicId: has("topic_id"),
      // Presence only; the routing credential is never accessed. Avoid a credential-key name
      // so the normal log sanitizer can retain this safe boolean instead of removing it.
      hasConduitRouting: has("conduit_token") } };
}

/** Allowlisted page-runtime families. An unmatched recipient stays "other"; its text never crosses. */
const pageToolFamilies = [
  ["functions", /^functions(?:[._]|$)/],
  ["python", /^python(?:_user_visible)?(?:\.|$)/],
  ["container", /^container(?:\.|$)/],
  ["web", /^(?:web|browser|web_search)(?:\.|$)/],
  ["file_search", /^(?:file_search|myfiles_browser)(?:\.|$)/],
  ["canvas", /^(?:canmore|canvas)(?:\.|$)/],
  ["image_gen", /^(?:image_gen|dalle)(?:\.|$)/],
  ["api_tool", /^api_tool(?:\.|$)/],
] as const;
type PageToolFamily = typeof pageToolFamilies[number][0] | "other";

export function responsePageToolFamily(recipient: string): PageToolFamily {
  return pageToolFamilies.find(([, pattern]) => pattern.test(recipient))?.[0] ?? "other";
}

/** Assistant messages addressed to this page's runtime. Codex never sees these calls or results. */
export function responsePageToolCalls(messages: readonly Pick<ResponseCandidateStructure, "role" | "recipient">[]) {
  const families: Partial<Record<PageToolFamily, number>> = {};
  let total = 0;
  for (const { role, recipient } of messages) {
    if (role !== "assistant" || typeof recipient !== "string" || recipient === "all") continue;
    const family = responsePageToolFamily(recipient);
    families[family] = (families[family] ?? 0) + 1;
    total++;
  }
  return { total, families };
}

const serverSlug = (value: string | undefined) => value === undefined ? "missing"
  : /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) ? value : "other";

/** The model and effort ChatGPT reports for each reply, which the page label cannot show. */
export function responseServerModels(messages: readonly Pick<ResponseCandidateStructure, "role" | "serverModel" | "serverEffort">[]) {
  const models = new Map<string, { model: string; effort: string; count: number }>();
  for (const { role, serverModel, serverEffort } of messages) {
    if (role !== "assistant" || serverModel === undefined) continue;
    const model = serverSlug(serverModel), effort = serverSlug(serverEffort), key = `${model}/${effort}`;
    const entry = models.get(key) ?? { model, effort, count: 0 };
    entry.count++;
    models.set(key, entry);
  }
  return [...models.values()].slice(0, 8);
}

const reasons =["role_not_assistant", "channel_not_final", "recipient_not_all", "hidden",
  "content_not_text", "end_turn_not_true", "status_not_finished", "completion_incomplete",
  "finish_not_stop", "input_unbound"] as const;
type Rejection = typeof reasons[number];

/** Uses the merged structure, not the evidence projection. The caller retains its existing
 * identity, framing, ambiguity, content and completion checks. Even zero rejection reasons
 * here do not prove an answer is deliverable. Bounded details never truncate aggregate counts.
 * Enum wrappers use existing diagnostic type/status keys so safeDetail preserves them.
 */
export function responseCandidateDiagnostics(messages: readonly ResponseCandidateStructure[], userMessageId: string) {
  const byId = new Map(messages.map(message => [message.id, message]));
  const rejectionCounts = Object.fromEntries(reasons.map(reason => [reason, 0])) as Record<Rejection, number>;
  let assistantCount = 0, publicTextCount = 0, structuralFinalCount = 0;
  function inputRelation(message: ResponseCandidateStructure) {
    const seen = new Set<string>();
    let current: ResponseCandidateStructure | undefined = message;
    while (current) {
      if (current.id === userMessageId) return current.role === "user"
        ? message === current ? "current_input" : "descendant" : "unbound";
      if (seen.has(current.id)) return "cycle";
      if (current.role === "user") return "other_input";
      seen.add(current.id);
      current = current.parent === undefined ? undefined : byId.get(current.parent);
    }
    return "unbound";
  }
  const candidates: Array<ReturnType<typeof inspect>> = [];
  function inspect(message: ResponseCandidateStructure, ordinal: number) {
    const relation = inputRelation(message);
    const rejected: Partial<Record<Rejection, true>> = {};
    const reject = (reason: Rejection) => { rejected[reason] = true; rejectionCounts[reason]++; };
    if (message.role !== "assistant") reject("role_not_assistant");
    else assistantCount++;
    if (message.channel !== "final") reject("channel_not_final");
    if (message.recipient !== "all") reject("recipient_not_all");
    if (message.hidden) reject("hidden");
    if (message.contentType !== "text") reject("content_not_text");
    if (message.endTurn !== true) reject("end_turn_not_true");
    if (message.status !== "finished_successfully") reject("status_not_finished");
    if (message.complete === false) reject("completion_incomplete");
    if (message.finishType !== undefined && message.finishType !== "stop") reject("finish_not_stop");
    if (relation !== "descendant" && relation !== "current_input") reject("input_unbound");
    if (message.role === "assistant" && (message.channel === "final" || message.channel === "commentary")
      && message.recipient === "all" && !message.hidden && message.contentType === "text") publicTextCount++;
    if (Object.keys(rejected).length === 0) structuralFinalCount++;
    return { ordinal, role: enumValue(message.role, ["user", "assistant", "system", "tool", "developer"]),
      channel: enumValue(message.channel, ["final", "commentary", "analysis"]),
      recipient: { type: enumValue(message.recipient, ["all"]) },
      contentType: { type: enumValue(message.contentType, ["text", "code", "thoughts", "reasoning_recap",
        "model_editable_context", "execution_output", "multimodal_text", "tether_browsing_display"]) },
      status: enumValue(message.status, ["in_progress", "finished_successfully", "finished_partial"]),
      endTurn: { status: booleanState(message.endTurn) }, hidden: message.hidden,
      completion: { status: message.complete === undefined ? "missing" : message.complete ? "complete" : "incomplete" },
      finish: { type: enumValue(message.finishType, ["stop", "length", "max_tokens", "interrupted"]) },
      inputBinding: { status: relation }, rejected };
  }
  messages.forEach((message, index) => {
    const candidate = inspect(message, index);
    if (index < 32) candidates.push(candidate);
  });
  return { version: 1, messageCount: messages.length, assistantCount, publicTextCount, structuralFinalCount,
    rejectionCounts, pageToolCalls: responsePageToolCalls(messages), serverModels: responseServerModels(messages), candidates,
    omittedCandidates: Math.max(0, messages.length - candidates.length) };
}
