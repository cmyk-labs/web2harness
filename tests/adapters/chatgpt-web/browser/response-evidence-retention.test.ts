import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync, truncateSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ChatGptBrowserDiagnostics, persistChatGptResponseEvidence, pruneBrowserDiagnostics } from "../../../../src/adapters/chatgpt-web/browser/browser-diagnostics";

async function fixture(run: (root: string) => void | Promise<void>): Promise<void> {
  const parent = realpathSync(tmpdir()), root = mkdtempSync(join(parent, "web2harness-evidence-retention-"));
  try { await run(root); } finally {
    if (dirname(resolve(root)) !== parent || !basename(root).startsWith("web2harness-evidence-retention-")) throw Error("Unexpected fixture owner");
    rmSync(root, { recursive: true, force: true });
  }
}
const managed = (root: string) => join(root, "retained-v1");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
function trace(root: string, name: string, status: "active" | "failed" | "completed", ageDays = 0, bytes = 0, pid = process.pid) {
  const directory = join(managed(root), name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, ".capture-state.json"), JSON.stringify({ version: 1, status, pid }));
  const payload = join(directory, "capture.json");
  writeFileSync(payload, "{}");
  if (bytes) truncateSync(payload, bytes);
  const time = new Date(Date.now() - ageDays * 86400000);
  utimesSync(directory, time, time);
  return directory;
}
function size(directory: string): number {
  return readdirSync(directory, { withFileTypes: true }).reduce((bytes, entry) => bytes + (entry.isDirectory()
    ? size(join(directory, entry.name)) : statSync(join(directory, entry.name)).size), 0);
}

test("failed UI checkpoints survive successful capture rotation with sanitized state", () => fixture(async root => {
  const diagnostics = new ChatGptBrowserDiagnostics("fixture-failure", root, "fixture-app");
  const page = { evaluate: async () => ({ composer: { visibleCount: 1, textChars: [20] }, privateText: "must not persist" }),
    screenshot: async () => undefined };
  await diagnostics.capture(page as never, "turn-failed", new DOMException("cancelled", "AbortError"));
  await diagnostics.capture(page as never, "turn-failed", Object.assign(new Error("cancelled"), { code: "client_cancelled" }));
  expect(readdirSync(managed(root)).filter(name => name.startsWith("response-source-"))).toEqual([]);
  await diagnostics.capture(page as never, "turn-failed", new Error("send preflight timed out"));
  const name = readdirSync(managed(root)).find(name => name.startsWith("response-source-"))!;
  const archived = join(managed(root), name, "browser-failure.private.json");
  expect(read(archived)).toMatchObject({ checkpoint: "turn-failed", error: "send preflight timed out",
    state: { composer: { visibleCount: 1, textChars: [20] } } });
  expect(readFileSync(archived, "utf8")).not.toContain("must not persist");
  for (let i = 0; i < 20; i++) trace(root, `success-${i}`, "completed");
  pruneBrowserDiagnostics(root);
  expect(existsSync(archived)).toBeTrue();
  expect(readdirSync(managed(root)).filter(name => name.startsWith("success-"))).toHaveLength(10);
}));

test("all 64 historical slots, old traces and unrelated evidence remain byte-for-byte intact", () => fixture(root => {
  for (let i = 0; i < 64; i++) {
    const directory = join(root, `response-source-${String(i).padStart(2, "0")}`);
    mkdirSync(directory); writeFileSync(join(directory, "response-source.private.json"), `historical-${i}`);
    utimesSync(directory, 1, 1);
  }
  for (const name of ["normal-001-abcdef12", "response-source-legacy-abcdef12", "user-evidence"]) {
    mkdirSync(join(root, name)); writeFileSync(join(root, name, "keep.txt"), "keep");
  }
  const reference = persistChatGptResponseEvidence(root, { traceId: "new-failure", publicAnswer: "exact failure" });
  expect(read(join(root, reference)).publicAnswer).toBe("exact failure");
  pruneBrowserDiagnostics(root);
  for (let i = 0; i < 64; i++) expect(readFileSync(join(root, `response-source-${String(i).padStart(2, "0")}`, "response-source.private.json"), "utf8")).toBe(`historical-${i}`);
  for (const name of ["normal-001-abcdef12", "response-source-legacy-abcdef12", "user-evidence"]) expect(readFileSync(join(root, name, "keep.txt"), "utf8")).toBe("keep");
}));

test("new failures do not stop at 64 slots; oversized captures yield safe minimal metadata", () => fixture(root => {
  const paths = Array.from({ length: 70 }, (_, sequence) => persistChatGptResponseEvidence(root, { sequence }));
  expect(new Set(paths).size).toBe(70);
  expect(read(join(root, paths[0]!))).toEqual({ sequence: 0 });
  const reference = persistChatGptResponseEvidence(root, { traceId: "fixture-large", publicAnswer: "secret".repeat(1024 * 1024),
    error: "Bearer secret", prompt: "must not persist", summary: { events: 42, ended: true, secret: "private" } });
  expect(read(join(root, reference))).toMatchObject({ traceId: "fixture-large", storage: "metadata-only",
    reason: "response_evidence_too_large", summary: { events: 42, ended: true } });
  expect(readFileSync(join(root, reference), "utf8")).not.toContain("secret");
  expect(statSync(join(root, reference)).size).toBeLessThan(8192);
}));

test("seven-day expiry keeps live captures and treats dead owners as interrupted failures", () => fixture(root => {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  expect(child.status).toBe(0);
  const expired = trace(root, "expired-failure", "failed", 8);
  const recent = trace(root, "recent-failure", "failed", 2);
  const live = trace(root, "active-old", "active", 8);
  const dead = trace(root, "dead-old", "active", 8, 0, child.pid);
  const interrupted = trace(root, "dead-recent", "active", 2, 0, child.pid);
  pruneBrowserDiagnostics(root);
  expect(existsSync(expired)).toBeFalse(); expect(existsSync(dead)).toBeFalse();
  for (const directory of [recent, live, interrupted]) expect(existsSync(directory)).toBeTrue();
}));

test("aggregate byte budget prioritizes newest failures, counting active captures", () => fixture(root => {
  const old = trace(root, "older-failure", "failed", 2, 60 * 1024 * 1024);
  const recent = trace(root, "newer-failure", "failed", 1, 60 * 1024 * 1024);
  const success = trace(root, "newest-success", "completed", 0, 60 * 1024 * 1024);
  pruneBrowserDiagnostics(root);
  expect(existsSync(old)).toBeFalse(); expect(existsSync(success)).toBeFalse(); expect(existsSync(recent)).toBeTrue();
  expect(size(managed(root))).toBeLessThanOrEqual(100 * 1024 * 1024);
  const active = trace(root, "active", "active", 2, 50 * 1024 * 1024);
  const reference = persistChatGptResponseEvidence(root, { traceId: "newest-failure" });
  expect(read(join(root, reference))).toEqual({ traceId: "newest-failure" });
  expect(existsSync(active)).toBeTrue(); expect(existsSync(recent)).toBeFalse();
  expect(size(managed(root))).toBeLessThanOrEqual(100 * 1024 * 1024);
}));

test("saturated active captures retain new fault metadata without deleting active data", () => fixture(async root => {
  const active = trace(root, "active-full", "active", 8, 100 * 1024 * 1024);
  const reference = persistChatGptResponseEvidence(root, { traceId: "budget-failure", threadId: "thread-123", code: "response_output_limit",
    publicAnswer: "private text", arguments: { token: "secret" } });
  expect(read(join(root, reference))).toMatchObject({ traceId: "budget-failure", threadId: "thread-123",
    code: "response_output_limit", storage: "metadata-only", reason: "response_evidence_archive_full" });
  expect(readFileSync(join(root, reference), "utf8")).not.toContain("private text");
  let evaluated = false;
  await new ChatGptBrowserDiagnostics("budget-capture", root, "fixture").capture({ evaluate: async () => { evaluated = true; return {}; } } as never,
    "turn-failed", Object.assign(new Error("private secret"), { code: "response_output_limit" }));
  expect(evaluated).toBeFalse(); expect(existsSync(active)).toBeTrue();
  const receipts = readdirSync(managed(root)).filter(name => name.endsWith(".metadata.json"));
  expect(receipts.some(name => read(join(managed(root), name)).traceId === "budget-capture")).toBeTrue();
}));

test("an awaited browser capture stays protected while other helpers prune", () => fixture(async root => {
  let release!: (value: unknown) => void;
  const state = new Promise(resolve => { release = resolve; });
  const diagnostics = new ChatGptBrowserDiagnostics("active-capture", root, "fixture");
  const capture = diagnostics.capture({ evaluate: () => state } as never, "waiting");
  const current = readdirSync(root).find(name => name.startsWith("active-capture-"))!;
  utimesSync(join(root, current), 1, 1);
  for (let i = 0; i < 20; i++) trace(root, `later-${i}`, "completed");
  pruneBrowserDiagnostics(root);
  expect(read(join(root, current, ".capture-state.json")).status).toBe("active");
  release({ titleChars: 3 }); await capture;
  expect(read(join(root, current, ".capture-state.json")).status).toBe("completed");
  expect(read(join(root, current, "01-waiting.json")).state).toEqual({ titleChars: 3 });
}));

test("success deliveries cannot evict failure evidence to admit their payload", () => fixture(root => {
  const failed = trace(root, "failure", "failed", 1, 99 * 1024 * 1024);
  const reference = persistChatGptResponseEvidence(root, { delivered: "x".repeat(1024 * 1024) }, "response-delivery.private.json");
  expect(read(join(root, reference))).toMatchObject({ storage: "metadata-only", reason: "response_evidence_archive_full" });
  expect(existsSync(failed)).toBeTrue();
}));

test("lock contention is nonblocking with bounded metadata and dead locks recover", () => fixture(root => {
  mkdirSync(managed(root)); const lock = join(managed(root), ".retention-lock");
  writeFileSync(lock, String(process.pid));
  for (let i = 0; i < 70; i++) {
    const reference = persistChatGptResponseEvidence(root, { traceId: `busy-${i}` });
    expect(read(join(root, reference)).reason).toBe("response_evidence_archive_busy");
  }
  expect(readdirSync(managed(root)).filter(name => name.endsWith(".metadata.json"))).toHaveLength(64);
  expect(size(managed(root))).toBeLessThan(64 * 8192);
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  writeFileSync(lock, String(child.pid));
  const reference = persistChatGptResponseEvidence(root, { recovered: true });
  expect(read(join(root, reference))).toEqual({ recovered: true });
}));

test("retention does not follow root, capture, file links or unmarked directories", () => fixture(root => {
  const protectedDirectory = join(root, "protected"); mkdirSync(protectedDirectory);
  writeFileSync(join(protectedDirectory, "keep.txt"), "keep");
  mkdirSync(managed(root));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(protectedDirectory, join(managed(root), "linked-capture"), linkType);
  const unmarked = join(managed(root), "unmarked"); mkdirSync(unmarked); writeFileSync(join(unmarked, "keep.txt"), "keep");
  utimesSync(unmarked, 1, 1);
  pruneBrowserDiagnostics(root);
  expect(readFileSync(join(protectedDirectory, "keep.txt"), "utf8")).toBe("keep");
  expect(existsSync(unmarked)).toBeTrue();
  const linkedRoot = join(root, "linked-root"); symlinkSync(protectedDirectory, linkedRoot, linkType);
  expect(() => persistChatGptResponseEvidence(linkedRoot, {})).toThrow("Unsafe diagnostic directory");
  const directory = trace(root, "linked-child", "failed", 8);
  symlinkSync(protectedDirectory, join(directory, "nested-link"), linkType);
  pruneBrowserDiagnostics(root);
  expect(existsSync(directory)).toBeTrue();
  expect(readFileSync(join(protectedDirectory, "keep.txt"), "utf8")).toBe("keep");
}));

test("metadata reserves expire and delivery fallback cannot replace fault receipts", () => fixture(root => {
  mkdirSync(managed(root)); writeFileSync(join(managed(root), ".retention-lock"), String(process.pid));
  const failure = persistChatGptResponseEvidence(root, { traceId: "important-fault" });
  for (let i = 0; i < 12; i++) persistChatGptResponseEvidence(root, { traceId: `delivery-${i}` }, "response-delivery.private.json");
  expect(read(join(root, failure)).traceId).toBe("important-fault");
  expect(readdirSync(managed(root)).filter(name => name.startsWith("delivery-"))).toHaveLength(8);
  utimesSync(join(root, failure), 1, 1);
  // Only this fixture's lock is removed; live lock contention has already been exercised above.
  rmSync(join(managed(root), ".retention-lock"));
  pruneBrowserDiagnostics(root);
  expect(existsSync(join(root, failure))).toBeFalse();
}));

test("concurrent helper processes stay within the shared budget and never fail a task at capacity", () => fixture(async root => {
  const moduleUrl = pathToFileURL(resolve("src/adapters/chatgpt-web/browser/browser-diagnostics.ts")).href;
  const children = Array.from({ length: 4 }, (_, worker) => {
    const source = `import { persistChatGptResponseEvidence } from ${JSON.stringify(moduleUrl)};
      const body = 'x'.repeat(3 * 1024 * 1024);
      for (let index = 0; index < 12; index++) persistChatGptResponseEvidence(${JSON.stringify(root)},
        { traceId: 'worker-${worker}-' + index, publicAnswer: body });`;
    return Bun.spawn([process.execPath, "--preload", resolve("tests/fixtures/license-preload.ts"), "-e", source],
      { stdout: "pipe", stderr: "pipe" });
  });
  const results = await Promise.all(children.map(async child => {
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
    return { code, stderr };
  }));
  for (const result of results) expect(result.code, result.stderr.slice(-1000)).toBe(0);
  expect(size(managed(root))).toBeLessThanOrEqual(100 * 1024 * 1024);
  expect(existsSync(join(managed(root), ".retention-lock"))).toBeFalse();
  const last = persistChatGptResponseEvidence(root, { traceId: "after-concurrency" });
  expect(read(join(root, last))).toEqual({ traceId: "after-concurrency" });
}), 30000);

test("screenshots yield to the shared budget while structural fault checkpoints remain exportable", () => fixture(async root => {
  const browserRoot = join(root, "diagnostics", "browser-turns"), logs = join(root, "logs");
  mkdirSync(logs); mkdirSync(browserRoot, { recursive: true });
  const active = trace(browserRoot, "active-capture", "active", 0, 95 * 1024 * 1024);
  const previous = process.env.WEB2HARNESS_BROWSER_DIAGNOSTICS;
  process.env.WEB2HARNESS_BROWSER_DIAGNOSTICS = "1";
  try {
    await new ChatGptBrowserDiagnostics("export-capture", browserRoot, "fixture").capture({
      evaluate: async () => ({ titleChars: 4, privateText: "PRIVATE_PAGE" }),
      screenshot: async () => Buffer.alloc(5 * 1024 * 1024),
    } as never, "turn-failed", new Error("<codex_context_json>PRIVATE_CONTEXT</codex_context_json> timeout"));
  } finally {
    if (previous === undefined) delete process.env.WEB2HARNESS_BROWSER_DIAGNOSTICS;
    else process.env.WEB2HARNESS_BROWSER_DIAGNOSTICS = previous;
  }
  const name = readdirSync(browserRoot).find(name => name.startsWith("export-capture-"))!;
  expect(existsSync(join(browserRoot, name, "01-turn-failed.png"))).toBeFalse();
  expect(existsSync(active)).toBeTrue();
  expect(size(browserRoot)).toBeLessThanOrEqual(100 * 1024 * 1024);
  const { collectDiagnostics } = require("../../../../launcher/electron/diagnostics/bundle.cjs");
  const collection = collectDiagnostics({ logsDirectory: logs, coreHome: root });
  expect(collection.records.some((record: { event: string; detail: { traceId: string } }) =>
    record.event === "browser.checkpoint" && record.detail.traceId === "export-capture")).toBeTrue();
  expect(JSON.stringify(collection)).not.toContain("PRIVATE");
  expect(collection.sources.some((source: { file: string }) => source.file.includes("private.json"))).toBeFalse();
}));
