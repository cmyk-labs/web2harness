import type { ChatGptOutputContinuation } from "./output-continuation";

type Recovery =
  | { kind: "resync"; attempted: boolean; reused?: boolean }
  | { kind: "correction"; correcting: boolean; observingSource: boolean; compaction: boolean; continuing: boolean; permitted: boolean }
  | { kind: "continuation"; segments: ChatGptOutputContinuation; brokerCompaction: boolean; deadline?: number };

/** Admission only. A correction and a context rebuild each have their own
 * one-shot owner. Continuations share the original time window and must
 * make progress. The caller still needs a fresh send permit and any MCP reservation. */
export function replyRecovery(request: Recovery, signal?: AbortSignal): "allow" | "stop" | "expired" {
  signal?.throwIfAborted();
  switch (request.kind) {
    case "resync":
      return request.attempted || request.reused === false ? "stop" : "allow";
    case "correction":
      return !request.correcting && request.observingSource
        && (request.compaction || (!request.continuing && request.permitted)) ? "allow" : "stop";
    case "continuation": {
      if (request.brokerCompaction || !request.segments.canContinue()) return "stop";
      const now = Date.now();
      return request.segments.expired(now) || (request.deadline !== undefined && now >= request.deadline) ? "expired" : "allow";
    }
  }
}
