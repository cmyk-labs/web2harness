/**
 * Staged context transport. A complete context that exceeds one browser message is sent as
 * several ordinary messages in one conversation: leading parts carry the oldest whole records and
 * are only acknowledged; the final message carries the newest records, every other envelope field,
 * all attachments and the bridge protocol. Records are never split, reordered or dropped.
 * Pattern adapted from miuuyy/codex-chatgpt-web "Bigger Context" (docs/architecture.md).
 */

/** Total messages for one context, including the final one. */
export const CHATGPT_CONTEXT_MAX_MESSAGES = 6;

export interface StagedContext {
  /** Leading messages, sent and acknowledged in order before `text`. */
  stages: string[];
  /** The final message. */
  text: string;
}

export interface StageContextOptions {
  envelope: Record<string, unknown>;
  /** Serializes one JSON value exactly as the inline envelope is serialized. */
  encode: (value: unknown) => string;
  /** Builds the final message from its envelope JSON and the protocol note about the leading parts. */
  finalText: (contextJson: string, note: string[]) => string;
  stageFits: (text: string) => boolean;
  finalFits: (text: string) => boolean;
  maxMessages?: number;
}

/** Leading messages cross the helper boundary as plain strings; they never accompany a context file. */
export function validateStagedContext(prepared: { stages?: unknown; contextFile?: unknown }): void {
  if (prepared.stages === undefined) return;
  const { stages } = prepared;
  if (!Array.isArray(stages) || stages.length === 0 || stages.length >= CHATGPT_CONTEXT_MAX_MESSAGES
    || stages.some(stage => typeof stage !== "string" || stage.length === 0) || prepared.contextFile !== undefined) {
    throw new Error("Invalid staged context");
  }
}

export function stagedContextAcknowledgement(part: number, parts: number): string {
  return `ACK ${part}/${parts}`;
}

/** Whether a leading message got the reply it asked for; a mismatch is only recorded. */
export function stageReplyExpected(stage: string, reply: string): boolean {
  return new RegExp(`Reply with exactly: ${reply.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m").test(stage);
}

function stageText(json: string, part: number, parts: number): string {
  return [
    `<codex_context_part index="${part}" total="${parts}">`,
    json,
    "</codex_context_part>",
    `This message carries part ${part} of ${parts} of one Codex task context. Do not act on it, call tools or summarize it; the task follows in part ${parts}.`,
    `Reply with exactly: ${stagedContextAcknowledgement(part, parts)}`,
  ].join("\n");
}

/** Largest n in [low, high] for which accept(n) holds, given that accept is monotonic decreasing. */
function largest(low: number, high: number, accept: (n: number) => boolean): number {
  if (!accept(low)) return low - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (accept(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * Partition the envelope's ordered records, or return undefined when the context cannot be carried
 * in at most `maxMessages` messages (no record list, a record larger than one part, or too many parts).
 */
export function stageContext(options: StageContextOptions): StagedContext | undefined {
  const { envelope, encode, finalText, stageFits, finalFits } = options;
  const maxMessages = options.maxMessages ?? CHATGPT_CONTEXT_MAX_MESSAGES;
  const field = Array.isArray(envelope.input) ? "input" : Array.isArray(envelope.messages) ? "messages" : undefined;
  if (!field) return undefined;
  const records = envelope[field] as unknown[];
  const transport = envelope.transport_context as Record<string, unknown> | undefined;
  // The final message is built once the number of leading parts is known; its size depends on it.
  const final = (from: number, parts: number) => finalText(
    encode({ ...envelope, transport_context: { ...transport, staged: { parts: parts - 1, records: from } }, [field]: records.slice(from) }),
    [
      `This conversation carries one Codex context in ${parts} messages. The codex_context_part messages 1 to ${parts - 1} before this one hold the first ${from} ${field} records in order; this envelope's ${field} continues with record ${from}. Read every part as one complete context before acting.`,
      `Each part's records array is a contiguous slice of ${field}. Its attachment_ref values refer to attachments on this final message.`,
    ],
  );
  const part = (slice: unknown[], index: number, parts: number) => stageText(encode({ field, records: slice }), index, parts);
  // Part numbering changes the text slightly, so size with the largest total and verify after.
  const sizedFinal = (from: number) => finalFits(final(from, maxMessages));
  const from = records.length - Math.max(0, largest(0, records.length, kept => sizedFinal(records.length - kept)));
  if (!sizedFinal(from)) return undefined;
  const slices: unknown[][] = [];
  for (let start = 0; start < from;) {
    const count = largest(1, from - start, n => stageFits(part(records.slice(start, start + n), maxMessages, maxMessages)));
    if (count < 1) return undefined;
    slices.push(records.slice(start, start + count));
    start += count;
    if (slices.length >= maxMessages) return undefined;
  }
  if (slices.length === 0) return undefined;
  const parts = slices.length + 1;
  const stages = slices.map((slice, index) => part(slice, index + 1, parts));
  const text = final(from, parts);
  if (!stages.every(stageFits) || !finalFits(text)) return undefined;
  return { stages, text };
}
