import { expect, spyOn, test } from "bun:test";
import { Writable } from "node:stream";
import { createProcessLineWriter } from "../../../src/adapters/chatgpt-web/process-line-writer";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function slowOutput() {
  const chunks: Buffer[] = [], callbacks: ((error?: Error | null) => void)[] = [];
  const failures: Error[] = [];
  const output = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) {
    chunks.push(Buffer.from(chunk)); callbacks.push(callback);
  } });
  const writes = spyOn(output, "write");
  const writer = createProcessLineWriter(output, error => failures.push(error));
  const release = async (error?: Error) => {
    const callback = callbacks.shift();
    if (!callback) throw new Error("No pending fixture write");
    callback(error); await tick();
  };
  return { output, chunks, callbacks, failures, writes, writer, release };
}

test("a >5M Unicode line is written once; drain preserves the queued terminal and close flushes accepted lines", async () => {
  const f = slowOutput();
  const text = "  汉字🙂\r\n".repeat(650_001) + "\t尾部  ";
  const first = JSON.stringify({ type: "event", text }), terminal = JSON.stringify({ type: "result", text: "完整🙂\r\n  " });
  try {
    expect(text.length).toBeGreaterThan(5_000_000);
    expect(f.writer.write(first)).toBe(true);
    expect(f.output.writableNeedDrain).toBe(true);
    expect(f.writer.write(terminal)).toBe(true);
    expect(f.writes).toHaveBeenCalledTimes(1);
    let flushed = false;
    const flush = f.writer.flush().then(() => { flushed = true; });
    f.writer.close(); f.writer.close();
    expect(f.writer.write("late message")).toBe(false);
    await tick();
    expect(flushed).toBe(false);
    await f.release();
    expect(f.writes).toHaveBeenCalledTimes(2);
    expect(flushed).toBe(false);
    await f.release(); await flush;
    expect(Buffer.concat(f.chunks).equals(Buffer.from(`${first}\n${terminal}\n`))).toBe(true);
    expect(f.failures).toEqual([]);
    expect(f.output.writableEnded).toBe(false); // stdout belongs to the caller.
    await f.writer.flush();
  } finally { f.output.destroy(); }
});

test("flush waits for write callbacks and snapshots accepted lines without waiting for future writes", async () => {
  const f = slowOutput();
  try {
    expect(f.writer.write("first")).toBe(true);
    let firstFlushed = false, allFlushed = false;
    const firstFlush = f.writer.flush().then(() => { firstFlushed = true; });
    expect(f.writer.write("terminal")).toBe(true);
    const allFlush = f.writer.flush().then(() => { allFlushed = true; });
    await tick();
    expect(firstFlushed).toBe(false);
    await f.release(); await firstFlush;
    expect(allFlushed).toBe(false);
    await f.release(); await allFlush;
    expect(f.chunks.map(chunk => chunk.toString())).toEqual(["first\n", "terminal\n"]);
    f.writer.close(); await f.writer.flush();
    f.output.end(); await tick();
    expect(f.failures).toEqual([]);
  } finally { f.output.destroy(); }
});

for (const failure of ["callback", "close", "end"] as const) test(`backpressured ${failure} failure rejects flush once, including after writer.close`, async () => {
  const f = slowOutput();
  try {
    f.writer.write("first"); f.writer.write("queued terminal");
    const flushed = f.writer.flush().then(() => "unexpected success", error => error);
    f.writer.close();
    if (failure === "callback") await f.release(new Error("fixture EOF"));
    else if (failure === "close") { f.output.destroy(); await tick(); }
    else { f.output.end(); await f.release(); }
    const error = await flushed;
    expect(error).toBeInstanceOf(Error);
    expect(f.failures).toEqual([error]);
    expect(f.writes).toHaveBeenCalledTimes(1);
    expect(f.writer.write("retry must not be accepted")).toBe(false);
    await expect(f.writer.flush()).rejects.toThrow(error.message);
    // Windows pipes may also emit a late error after a write callback failed.
    f.output.emit("error", new Error("late fixture pipe error"));
    expect(f.failures).toHaveLength(1);
  } finally { f.output.destroy(); }
});

test("synchronous stream write failure rejects admission and flush without retrying the line", async () => {
  const f = slowOutput();
  try {
    f.writes.mockImplementation(() => { throw new Error("fixture synchronous write failure"); });
    expect(f.writer.write("terminal")).toBe(false);
    expect(f.writer.write("retry")).toBe(false);
    expect(f.writes).toHaveBeenCalledTimes(1);
    expect(f.failures).toHaveLength(1);
    await expect(f.writer.flush()).rejects.toThrow("fixture synchronous write failure");
  } finally { f.output.destroy(); }
});

test("an unpressured write is not flushed until its callback completes", async () => {
  let callback!: (error?: Error | null) => void;
  const output = new Writable({ highWaterMark: 1024, write(_chunk, _encoding, done) { callback = done; } });
  const failures: Error[] = [], writer = createProcessLineWriter(output, error => failures.push(error));
  try {
    expect(writer.write("terminal")).toBe(true);
    expect(output.writableNeedDrain).toBe(false);
    let complete = false;
    const flush = writer.flush().then(() => { complete = true; });
    await tick(); expect(complete).toBe(false);
    callback(); await flush;
    expect(complete).toBe(true);
    writer.close(); await writer.flush();
    expect(failures).toEqual([]);
  } finally { output.destroy(); }
});

test("a fixture child flushes a large stdout line and queued terminal before explicit exit to a slow pipe reader", async () => {
  const moduleUrl = new URL("../../../src/adapters/chatgpt-web/process-line-writer.ts", import.meta.url).href;
  const child = Bun.spawn({ cmd: [process.execPath, "--eval", `
    import { createProcessLineWriter } from ${JSON.stringify(moduleUrl)};
    const writer = createProcessLineWriter(process.stdout, error => { throw error; });
    writer.write(JSON.stringify({ type: "event", text: "汉字🙂\\r\\n".repeat(900_001) }));
    writer.write(JSON.stringify({ type: "result", text: "完整🙂  " }));
    writer.close();
    await writer.flush();
    process.exit(0);
  `], stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    // Permit the fixture's pipe buffer to fill before the parent starts consuming it.
    await Bun.sleep(50);
    const [bytes, stderr, code] = await Promise.all([
      new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(code).toBe(0); expect(stderr).toBe("");
    const expected = JSON.stringify({ type: "event", text: "汉字🙂\r\n".repeat(900_001) }) + "\n"
      + JSON.stringify({ type: "result", text: "完整🙂  " }) + "\n";
    expect(Buffer.from(bytes).equals(Buffer.from(expected))).toBe(true);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}, 15_000);
