import type { Writable } from "node:stream";

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export interface ProcessLineWriter {
  /** True means accepted, including while the underlying stream is backpressured. */
  write(line: string): boolean;
  /** Wait for every line accepted before this call to finish writing, or reject on failure. */
  flush(): Promise<void>;
  /** Stop accepting new lines. Accepted lines still drain; await flush() before forced exit. */
  close(): void;
}

export function createProcessLineWriter(
  stream: Writable,
  onFailure: (error: Error) => void,
): ProcessLineWriter {
  let accepting = true;
  let failure: Error | undefined;
  let blocked = false, pumping = false;
  let accepted = 0, completed = 0, head = 0;
  const pending: ({ line: string; sequence: number } | undefined)[] = [];
  const flushes = new Set<{ through: number; resolve: () => void; reject: (error: Error) => void }>();

  const stopObserving = (): void => {
    stream.off("drain", drained);
    stream.off("finish", ended);
    stream.off("close", ended);
  };

  const fail = (error: unknown): void => {
    if (failure) return;
    failure = asError(error);
    accepting = false;
    pending.length = 0; head = 0;
    stopObserving();
    for (const waiter of flushes) waiter.reject(failure);
    flushes.clear();
    onFailure(failure);
  };

  const settle = (): void => {
    for (const waiter of flushes) {
      if (waiter.through > completed) continue;
      flushes.delete(waiter); waiter.resolve();
    }
    if (!accepting && completed === accepted) stopObserving();
  };

  const pump = (): void => {
    if (pumping || failure) return;
    pumping = true;
    try {
      while (!blocked && !failure && head < pending.length) {
        if (stream.destroyed || stream.writableEnded) {
          fail(new Error("Process output closed before accepted lines were flushed"));
          break;
        }
        const { line, sequence } = pending[head]!;
        pending[head++] = undefined; // Release the large line after its single write.
        // write(false) already accepted this line. Wait for drain before the NEXT line;
        // never retry this entry, which would duplicate a protocol message.
        blocked = !stream.write(`${line}\n`, error => {
          if (error) { fail(error); return; }
          completed = sequence;
          settle();
        });
      }
      if (head === pending.length) { pending.length = 0; head = 0; }
    } catch (error) {
      fail(error);
    } finally { pumping = false; }
  };

  function drained(): void { blocked = false; pump(); }
  function ended(): void {
    accepting = false;
    if (completed !== accepted) fail(new Error("Process output closed before accepted lines were flushed"));
    else stopObserving();
  }

  // A failed Windows anonymous pipe emits an error even when write() also receives
  // an error callback. Keeping this listener installed prevents an Electron helper
  // from turning an expected parent disconnect into an uncaught main-process error.
  stream.on("error", fail);
  stream.on("drain", drained);
  stream.on("finish", ended);
  stream.on("close", ended);

  return {
    write(line: string): boolean {
      if (!accepting || stream.destroyed || stream.writableEnded) return false;
      pending.push({ line, sequence: ++accepted });
      pump();
      return !failure;
    },
    flush(): Promise<void> {
      if (failure) return Promise.reject(failure);
      if (completed === accepted) return Promise.resolve();
      return new Promise<void>((resolve, reject) => { flushes.add({ through: accepted, resolve, reject }); });
    },
    close(): void {
      accepting = false;
      settle();
    },
  };
}
