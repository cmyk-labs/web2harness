import { formatNativeToolCallCorrection, splitNativeToolCallBlocks, type NativeToolCallIssue } from "./native-tool-call-block";

/**
 * Native-tools corrective feedback. A malformed codex_tool_calls block never enters the Responses
 * history; instead the turn fails retryably and the next browser attempt for the same Codex turn
 * replays this correction alongside the transport contract. The retry budget bounds the loop and a
 * successful reply clears the entry, so stale feedback can never leak into later rounds.
 * Entries are best-effort hints: eviction never clears retry budgets, execution journals,
 * permission checks or duplicate-send denials.
 */
export class NativeToolCorrections {
  private readonly entries = new Map<string, { text: string; at: number; bytes: number }>();
  private bytes = 0;
  constructor(private readonly ttlMs = 10 * 60_000, private readonly maxEntries = 256, private readonly maxBytes = 2 * 1024 * 1024) {}
  get size(): number { return this.entries.size; }

  record(key: string, answer: string, issues: readonly NativeToolCallIssue[], now = Date.now()): void {
    this.prune(now); this.clear(key);
    const previous = splitNativeToolCallBlocks(answer).blocks.map(block => block.body).join("\n").slice(0, 4_000);
    const text = formatNativeToolCallCorrection(issues, previous), bytes = Buffer.byteLength(text);
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { text, at: now, bytes }); this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) this.clear(this.entries.keys().next().value!);
  }
  peek(key: string, now = Date.now()): string | undefined {
    this.prune(now); return this.entries.get(key)?.text;
  }
  clear(key: string): void {
    const entry = this.entries.get(key);
    if (entry) { this.bytes -= entry.bytes; this.entries.delete(key); }
  }
  private prune(now: number): void {
    for (const [key, entry] of this.entries) if (now - entry.at >= this.ttlMs) this.clear(key);
  }
}

export const nativeToolCorrections = new NativeToolCorrections();
