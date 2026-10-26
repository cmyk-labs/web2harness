import { z } from "zod";

// Presentation schemas from the official frontend build 67419903. Invalid presentation
// payloads produce no update there; they must not invalidate an otherwise complete answer.
const schemas = {
  perf_stats: z.object({ type: z.literal("perf_stats") }),
  instant_answer_debug: z.object({ type: z.literal("instant_answer_debug"), conversation_id: z.string(), payload: z.record(z.string(), z.unknown()) }),
  user_signal_metadata: z.object({ type: z.literal("user_signal_metadata"), conversation_id: z.string(), message_id: z.string(),
    entry: z.object({ name: z.string(), version: z.number().int().positive(), payload: z.record(z.string(), z.unknown()) }) }),
  client_delight_effect: z.object({ type: z.literal("client_delight_effect"), version: z.literal(1), id: z.string().min(1),
    effect_id: z.string().min(1), variant_id: z.string().min(1).max(64).nullish(), asset_path: z.string().min(1).max(512),
    layout: z.enum(["single", "repeat"]).default("single"), conversation_id: z.string().min(1), assistant_message_id: z.string().min(1) }),
  toast: z.object({ type: z.literal("toast"), level: z.enum(["warning", "danger", "success"]), message: z.string(), toast_id: z.string().nullish() }),
};
type NotificationType = keyof typeof schemas;
// These top-level keys belong to message, delta, selection, terminal or routing envelopes.
// A notification name must not conceal an unprocessed mutation. Nested notification payloads
// remain opaque and are never projected into answers or retained in diagnostic artifacts.
export const responseSemanticKeys: ReadonlySet<string> = new Set(["message", "input_message", "v", "p", "o", "c", "op", "error", "error_code",
  "status", "end_turn", "is_complete", "finish_details", "content", "metadata", "parent_id",
  "model_slug", "requested_model_slug", "thinking_effort", "options", "topic_id", "conduit_token",
  "content_references", "writing_blocks", "author", "role", "channel", "recipient", "content_type", "id", "message_id", "turn_exchange_id"]);

/** The official dispatcher recognizes a message before inspecting its notification type. */
export function hasResponseMessage(value: Record<string, unknown>): boolean {
  const message = value.message as Record<string, unknown> | null | undefined;
  const author = message?.author as Record<string, unknown> | null | undefined;
  return !!message && typeof message === "object" && !Array.isArray(message) && typeof message.id === "string"
    && !!author && typeof author === "object" && !Array.isArray(author) && typeof author.role === "string" && "content" in message;
}

export function responseNotification(value: unknown, event = "message"): { type: string; valid: boolean } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (event === "message" && hasResponseMessage(v)) return;
  const type = event === "ping" && v.type === undefined ? "ping"
    : event === "message" && typeof v.type === "string" && Object.hasOwn(schemas, v.type) ? v.type as NotificationType : undefined;
  if (!type) return;
  // A presentation schema only owns its declared fields. Never hide a delta, terminal,
  // selection or malformed message envelope under a recognized notification name.
  if (Object.keys(v).some(key => responseSemanticKeys.has(key) && (type === "ping" || !Object.hasOwn(schemas[type].shape, key)))) {
    throw Error("response_event_unsupported");
  }
  return { type, valid: type === "ping" || schemas[type].safeParse(v).success };
}
