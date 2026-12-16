// Independent review observer only. These facts do not authorize task control or publication.
const HOUR_MS = 60 * 60_000;
const RECENT_MS = 10 * 60_000;

interface ReviewItem {
  id?: string;
  type?: string;
  tool?: string;
  status?: string;
  phase?: string;
  text?: string;
}
interface ReviewTurn { id: string; status: string; items?: ReviewItem[] }

export function hasReviewReport(turn?: ReviewTurn): boolean {
  return turn?.status === "completed" && !!turn.items?.some(item => item.type === "agentMessage"
    && (item.phase === "final_answer" || item.phase === "final") && item.text?.trim());
}

/** Only completed work counts. Waiting, steering, queue heartbeats and repeated delivery
 * cannot extend the observation window. A silent turn may still be executing remotely. */
export class ReviewProgress {
  private readonly seen = new Set<string>();
  private readonly latest = new Map<string, number>();
  private readonly hardStop: number;
  private deadline: number;

  constructor(startedAt: number, approvedDurationMs = HOUR_MS) {
    if (!Number.isSafeInteger(approvedDurationMs) || approvedDurationMs <= 0) throw new RangeError("Invalid review budget");
    this.hardStop = startedAt + approvedDurationMs;
    this.deadline = Math.min(startedAt + HOUR_MS, this.hardStop);
  }

  completed(threadId: string, turnId: string, item: ReviewItem, now: number): void {
    if (!threadId || !turnId || !item?.id || now >= this.deadline) return;
    const work = item.type === "commandExecution" || item.type === "mcpToolCall"
      || item.type === "webSearch" || item.type === "contextCompaction"
      || (item.type === "agentMessage" && (item.phase === "final" || item.phase === "final_answer") && item.text?.trim());
    if (!work) return;
    const key = JSON.stringify([threadId, turnId, item.id]);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.latest.set(JSON.stringify([threadId, turnId]), now);
  }

  /** Pass only the latest native turns of the verified root and its direct children. */
  snapshot(turns: ReadonlyMap<string, ReviewTurn | undefined>, now: number) {
    const activity = Object.fromEntries(Array.from(turns, ([thread, turn]) => {
      const last = turn && this.latest.get(JSON.stringify([thread, turn.id]));
      const idleMs = last === undefined ? undefined : Math.max(0, now - last);
      const terminal = turn && ["completed", "failed", "interrupted"].includes(turn.status);
      const state = terminal ? "terminal" : idleMs === undefined ? "unobserved"
        : idleMs < RECENT_MS ? "recent_progress" : "no_recent_progress";
      if (state === "recent_progress" && turn?.status === "inProgress" && now < this.deadline) {
        this.deadline = Math.min(this.hardStop, Math.max(this.deadline, last! + RECENT_MS));
      }
      return [thread, { state, idleMs, status: turn?.status ?? "unknown" }] as const;
    }));
    return { activity, deadline: this.deadline, hardStop: this.hardStop, expired: now >= this.deadline };
  }
}

/** Bound a single read. No cancellation, resubmission or other mutation on timeout. */
export async function readReviewObservation<T>(read: () => Promise<T>, timeoutMs = 30_000): Promise<T> {
  if (timeoutMs <= 0) throw new Error("Review observation deadline reached");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Review observation timed out")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
