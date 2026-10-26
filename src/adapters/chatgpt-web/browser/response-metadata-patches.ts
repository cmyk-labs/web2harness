import { responseSemanticKeys } from "./response-notifications";

type Json = Record<string, unknown>;
const record = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

export type ResponseMetadataPatch =
  | { type: "content_references_patch"; message_id: string; op: "append" | "replace"; content_references: Json[] }
  | { type: "writing_blocks_metadata_patch"; message_id: string };

/** Official build 67419903 names these message-table updates separately from the delta cursor.
 * Validate before dispatch: a recognized name must not conceal a message, terminal or delta. */
export function responseMetadataPatch(value: unknown, event = "message"): ResponseMetadataPatch | undefined {
  if (!record(value) || !["content_references_patch", "writing_blocks_metadata_patch"].includes(value.type as string)) return;
  const references = value.type === "content_references_patch";
  // The official schema is loose. Ignore trace/presentation extensions, but reject known
  // message, terminal, route and delta semantics that this named update cannot process.
  const fields = references ? ["message_id", "op", "content_references"] : ["message_id", "writing_blocks"];
  if (event !== "message" || typeof value.message_id !== "string" || !value.message_id || value.message_id.length > 256
    || Object.keys(value).some(key => responseSemanticKeys.has(key) && !fields.includes(key))) throw Error("response_event_unsupported");
  if (references) {
    if (value.op !== undefined && value.op !== "append" && value.op !== "replace"
      || !Array.isArray(value.content_references) || !value.content_references.every(record)) throw Error("response_event_unsupported");
    return { type: "content_references_patch", message_id: value.message_id,
      op: value.op === "replace" ? "replace" : "append", content_references: value.content_references };
  }
  // Writing blocks change how the website renders an answer. The SSE projection does not
  // render them, so the caller defers that answer to the independent DOM validator.
  if (!record(value.writing_blocks)) throw Error("response_event_unsupported");
  return { type: "writing_blocks_metadata_patch", message_id: value.message_id };
}
