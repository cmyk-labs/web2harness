import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";

export interface NativeTurnTerminal {
  threadId: string;
  turnId: string;
  kind: "aborted" | "completed";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const READ_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
function fileByteLength(size: bigint): number {
  if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Native lifecycle file position exceeds its exact range");
  return Number(size);
}

/**
 * Read-only observation of ONE caller-bound native rollout. This never discovers descendants,
 * grants tool authority, or accepts a path from model output. A caller must first resolve the
 * canonical rollout of an already registered native thread/turn inside its configured Codex home.
 *
 * Codex rust-v0.155.1 and 4889e4123a06 (core/src/hook_runtime.rs) explicitly skip Interrupt
 * hooks for subagents. Their own event_msg terminal records remain exact-turn evidence; socket
 * close, idle counters, prose and subagent inventory are not substitutes.
 */
export class NativeTurnLifecycleReader {
  private readonly fd: number;
  private readonly fileIdentity: { dev: bigint; ino: bigint };
  private readonly canonicalPath: string;
  private position: number;
  private carry = Buffer.alloc(0);
  private skipPartial: boolean;
  private closed = false;
  private terminal?: NativeTurnTerminal;

  constructor(private readonly options: {
    codexHome: string;
    rolloutPath: string;
    threadId: string;
    turnId: string;
    parentThreadId: string;
  }) {
    if (![options.threadId, options.turnId, options.parentThreadId].every(id => UUID.test(id))) {
      throw new Error("Native lifecycle observation requires exact native identifiers");
    }
    const root = realpathSync(join(options.codexHome, "sessions"));
    const file = realpathSync(options.rolloutPath);
    const rel = relative(root, file);
    if (rel.startsWith("..") || isAbsolute(rel) || lstatSync(options.rolloutPath).isSymbolicLink()) {
      throw new Error("Native lifecycle rollout escapes its configured sessions directory");
    }
    const name = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${options.threadId}(?:_[0-9a-f-]{36})?\\.jsonl$`, "i");
    if (!name.test(basename(file))) throw new Error("Native lifecycle rollout filename has another owner");
    this.canonicalPath = file;
    this.fd = openSync(file, "r");
    try {
      const stat = fstatSync(this.fd, { bigint: true }), pathStat = lstatSync(file, { bigint: true });
      const size = fileByteLength(stat.size);
      if (!stat.isFile() || stat.dev !== pathStat.dev || stat.ino !== pathStat.ino) {
        throw new Error("Native lifecycle rollout changed while opening");
      }
      this.fileIdentity = { dev: stat.dev, ino: stat.ino };
      let header = Buffer.alloc(0), newline = -1;
      while (header.length < Math.min(size, MAX_LINE_BYTES)) {
        const chunk = Buffer.alloc(Math.min(READ_BYTES, size - header.length, MAX_LINE_BYTES - header.length));
        const count = readSync(this.fd, chunk, 0, chunk.length, header.length);
        if (count === 0) break;
        header = Buffer.concat([header, chunk.subarray(0, count)]);
        newline = header.indexOf(0x0a);
        if (newline >= 0) break;
      }
      if (newline < 0) throw new Error("Native lifecycle rollout has no bounded complete session metadata");
      const meta = JSON.parse(header.subarray(0, newline).toString("utf8").replace(/^\uFEFF/, ""));
      if (meta?.type !== "session_meta" || meta.payload?.id !== options.threadId
        || meta.payload?.source?.subagent?.thread_spawn?.parent_thread_id !== options.parentThreadId) {
        throw new Error("Native lifecycle rollout metadata does not prove the registered child");
      }
      // Start with a bounded tail, not an unbounded scan of prompt/tool history. Interrupted and
      // failed-turn markers are small. Missing/oversized historical evidence remains unknown.
      this.position = Math.max(0, size - READ_BYTES);
      const preceding = Buffer.alloc(1);
      this.skipPartial = this.position > 0
        && (readSync(this.fd, preceding, 0, 1, this.position - 1) !== 1 || preceding[0] !== 0x0a);
    } catch (error) {
      closeSync(this.fd);
      throw error;
    }
  }

  /** At most 64 KiB per poll; partial UTF-8/JSON records are never interpreted. */
  poll(): NativeTurnTerminal | undefined {
    if (this.closed) throw new Error("Native lifecycle reader is closed");
    if (this.terminal) return this.terminal;
    const stat = fstatSync(this.fd, { bigint: true });
    const pathStat = lstatSync(this.options.rolloutPath, { bigint: true });
    const size = fileByteLength(stat.size);
    if (stat.dev !== this.fileIdentity.dev || stat.ino !== this.fileIdentity.ino
      || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino
      || pathStat.isSymbolicLink() || size < this.position
      || realpathSync(this.options.rolloutPath) !== this.canonicalPath) {
      throw new Error("Native lifecycle rollout was replaced or truncated");
    }
    const length = Math.min(READ_BYTES, size - this.position);
    if (length === 0) return undefined;
    const chunk = Buffer.alloc(length);
    const count = readSync(this.fd, chunk, 0, length, this.position);
    this.position += count;
    let data = Buffer.concat([this.carry, chunk.subarray(0, count)]);
    this.carry = Buffer.alloc(0);
    while (true) {
      const newline = data.indexOf(0x0a);
      if (newline < 0) break;
      const line = data.subarray(0, newline);
      data = data.subarray(newline + 1);
      if (this.skipPartial) { this.skipPartial = false; continue; }
      if (line.length === 0) continue;
      if (line.length > MAX_LINE_BYTES) throw new Error("Native lifecycle JSONL record exceeds its bound");
      const row = JSON.parse(line.toString("utf8").replace(/^\uFEFF/, ""));
      const payload = row?.payload;
      if (row?.type !== "event_msg" || payload?.turn_id !== this.options.turnId) continue;
      if (payload.type === "turn_aborted" || payload.type === "task_complete") {
        this.terminal = { threadId: this.options.threadId, turnId: this.options.turnId,
          kind: payload.type === "turn_aborted" ? "aborted" : "completed" };
        return this.terminal;
      }
    }
    if (data.length > MAX_LINE_BYTES) throw new Error("Native lifecycle JSONL record exceeds its bound");
    this.carry = Buffer.from(data);
    return undefined;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.carry = Buffer.alloc(0);
    closeSync(this.fd);
  }
}
