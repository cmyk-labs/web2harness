import type { NativeTurnTerminal } from "../../../codex/turn-lifecycle";

interface LifecycleWatch {
  namespace: string;
  threadId: string;
  turnId: string;
  parentThreadId: string;
  reader: { poll(): NativeTurnTerminal | undefined; close(): void };
  hasScope(): boolean;
  prepare(terminal: NativeTurnTerminal): () => Promise<void>;
}
interface Observation extends LifecycleWatch {
  unavailable?: boolean;
  readFailures?: number;
  retry?: () => Promise<void>;
  pending?: Promise<void>;
  cleanupFailed?: boolean;
}

/** Bounded observation/cleanup, never an agent scheduler or a model/tool retry loop. */
export class NativeSubagentLifecycle {
  private readonly observations = new Map<string, Observation>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly onFailure: (stage: "observation" | "cleanup" | "reader_close", threadId: string, turnId: string) => void,
    private readonly maxEntries = 256,
    private readonly pollMs = 1000,
  ) {}

  has(namespace: string, threadId: string, turnId: string): boolean {
    return this.observations.has(JSON.stringify([namespace, threadId, turnId]));
  }

  assertCapacity(namespace: string, threadId: string, turnId: string): void {
    if (!this.has(namespace, threadId, turnId) && this.observations.size >= this.maxEntries) {
      throw new Error("Native lifecycle observer and retained cleanup capacity is full");
    }
  }

  watch(watch: LifecycleWatch): void {
    const key = JSON.stringify([watch.namespace, watch.threadId, watch.turnId]);
    const existing = this.observations.get(key);
    if (existing) {
      this.closeReader(watch);
      if (existing.parentThreadId !== watch.parentThreadId) throw new Error("Native lifecycle parent identity changed");
      return;
    }
    if (this.observations.size >= this.maxEntries) {
      this.closeReader(watch);
      throw new Error("Native lifecycle observer and retained cleanup capacity is full");
    }
    this.observations.set(key, { ...watch });
    this.poll();
    if (this.observations.size && !this.timer) {
      this.timer = setInterval(() => this.poll(), this.pollMs);
      this.timer.unref?.();
    }
  }

  /** Exact committed response replay needs no new browser work and is not gated by cleanup. */
  async beforeAdmission(namespace: string, threadId: string): Promise<void> {
    for (const [key, observation] of this.observations) {
      if (observation.namespace !== namespace || observation.threadId !== threadId || !observation.retry) continue;
      await this.runCleanup(key, observation);
    }
  }

  poll(): void {
    for (const [key, observation] of this.observations) {
      // Pending/failed cleanup remains an owned obligation even after logical entries disappear.
      if (observation.retry) continue;
      try {
        if (!observation.hasScope()) { this.remove(key, observation); continue; }
        if (observation.unavailable) continue;
        let terminal: NativeTurnTerminal | undefined;
        try {
          terminal = observation.reader.poll();
          observation.readFailures = 0;
        } catch (error) {
          // Only transient reads before the rollout cursor advances are safe to repeat.
          // Each subsequent poll checks ownership again. Never repeat prepare or cleanup here.
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if ((code === "EBUSY" || code === "EAGAIN" || code === "EINTR") && (observation.readFailures ?? 0) < 2) {
            if (!observation.readFailures) this.report("observation", observation);
            observation.readFailures = (observation.readFailures ?? 0) + 1;
            continue;
          }
          throw error;
        }
        if (!terminal) continue;
        if (terminal.threadId !== observation.threadId || terminal.turnId !== observation.turnId) {
          throw new Error("Native lifecycle terminal belongs to another scope");
        }
        observation.retry = observation.prepare(terminal);
        void this.runCleanup(key, observation).catch(() => {});
      } catch {
        // No path, prompt, JSON parse excerpt, or credential-bearing payload reaches diagnostics.
        if (!observation.unavailable && !observation.readFailures) this.report("observation", observation);
        observation.unavailable = true;
      }
    }
  }

  private runCleanup(key: string, observation: Observation): Promise<void> {
    if (observation.pending) return observation.pending;
    const operation = Promise.resolve().then(() => observation.retry!());
    observation.pending = operation;
    void operation.then(() => this.remove(key, observation), () => {
      if (observation.pending === operation) observation.pending = undefined;
      observation.cleanupFailed = true;
      this.report("cleanup", observation);
      // Keep the exact retry closure and capacity slot. A new admission retries only physical
      // cleanup; timer ticks do not repeatedly hammer a failed control channel.
    });
    return operation;
  }

  private remove(key: string, observation: Observation): void {
    if (this.observations.get(key) !== observation) return;
    this.observations.delete(key);
    this.closeReader(observation);
    if (!this.observations.size && this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }

  private report(stage: "observation" | "cleanup" | "reader_close", observation: LifecycleWatch): void {
    try { this.onFailure(stage, observation.threadId, observation.turnId); }
    catch { /* A diagnostic callback cannot turn an observation failure into a daemon failure. */ }
  }

  private closeReader(observation: LifecycleWatch): void {
    try { observation.reader.close(); }
    catch {
      // Do not blindly retry an ambiguous descriptor close: the OS may already have reused it.
      // This warning is separate from proof that browser cleanup completed.
      this.report("reader_close", observation);
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const observation of this.observations.values()) this.closeReader(observation);
    this.observations.clear();
  }
}
