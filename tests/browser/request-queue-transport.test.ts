import { test, expect, spyOn } from "bun:test";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { queueRequest } from "../../src/browser/request-queue-client";
import { runInIsolatedNetworkProcess } from "../fixtures/isolated-network-process";
import { LAUNCHER_BROWSER_HOST_KIND, LAUNCHER_BROWSER_IDLE_URL } from "../../src/browser/launcher-client";

async function fixture(run: (descriptor: string, requests: Array<{ path: string; body: string }>, setFailure: (kind: string) => void) => Promise<void>) {
  const root = resolve(await mkdtemp(join(tmpdir(), "w2h-poll-transport-")));
  const requests: Array<{ path: string; body: string }> = [];
  let failure = "reset-once";
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url!, body: Buffer.concat(chunks).toString("utf8") });
    if (failure === "reset-always" || failure === "reset-once" && requests.length === 1) { request.socket.destroy(); return; }
    if (failure === "denied") { response.writeHead(403); response.end(JSON.stringify({ error: "Wrong owner", code: "queue_lease_invalid" })); return; }
    if (failure === "invalid-json") { response.writeHead(200); response.end("PRIVATE_BODY incomplete{"); return; }
    const malformed: Record<string, unknown> = { null: null, array: [], string: "PRIVATE_BODY", number: 7, "null-error": null };
    if (Object.hasOwn(malformed, failure)) { response.writeHead(failure === "null-error" ? 500 : 200); response.end(JSON.stringify(malformed[failure])); return; }
    response.writeHead(200); response.end(JSON.stringify({ record: { state: "running" } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const descriptor = join(root, "launcher.json");
  await writeFile(descriptor, JSON.stringify({ version: 3, kind: LAUNCHER_BROWSER_HOST_KIND,
    profile: "development", pid: process.pid, endpoint, control: { endpoint, token: "PRIVATE_TOKEN_".repeat(5) },
    helper: { executable: process.execPath, script: import.meta.path }, partition: "persist:web2harness-dev-chatgpt",
    idleUrl: LAUNCHER_BROWSER_IDLE_URL, surfaceId: "launcher_surface_id_0123456789AB", createdAt: new Date().toISOString(),
    surfaceTargets: { launcher_surface_id_0123456789AB: "fixture-target" } }), { mode: 0o600 });
  try { await run(descriptor, requests, kind => { failure = kind; }); }
  finally {
    server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
    if (dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith("w2h-poll-transport-")) throw new Error("Unexpected poll fixture");
    await rm(root, { recursive: true });
  }
}

test("a reset queue poll retries the same owner once without exposing its ticket", async () => {
  if (await runInIsolatedNetworkProcess(import.meta.path, "a reset queue poll retries the same owner once without exposing its ticket")) return;
  const logs: string[] = [], log = spyOn(console, "error").mockImplementation(line => { logs.push(String(line)); });
  try { await fixture(async (descriptor, requests) => {
    const ticket = { id: "owned-job", secret: "PRIVATE_TICKET" };
    expect(await queueRequest<{ record: { state: string } }>(descriptor, "poll", ticket)).toEqual({ record: { state: "running" } });
    expect(requests).toEqual([{ path: "/v1/queue/poll", body: JSON.stringify(ticket) }, { path: "/v1/queue/poll", body: JSON.stringify(ticket) }]);
    expect(logs.join("\n")).toContain("browser.queue_poll_transport_retry");
    expect(logs.join("\n")).not.toContain("PRIVATE");
  }); } finally { log.mockRestore(); }
});

test.each(["send-begin", "send-end", "enqueue", "settle"])("an ambiguous %s transport failure is never replayed", async action => {
  if (await runInIsolatedNetworkProcess(import.meta.path, `an ambiguous ${action} transport failure is never replayed`)) return;
  await fixture(async (descriptor, requests) => {
    await expect(queueRequest(descriptor, action, { id: "owned-job", secret: "PRIVATE_TICKET" })).rejects.toBeDefined();
    expect(requests).toHaveLength(1);
  });
});

test.each(["reset-always", "denied", "invalid-json"])("queue poll %s remains a failure with a bounded retry budget", async kind => {
  if (await runInIsolatedNetworkProcess(import.meta.path, `queue poll ${kind} remains a failure with a bounded retry budget`)) return;
  await fixture(async (descriptor, requests, setFailure) => {
    setFailure(kind);
    const attempt = queueRequest(descriptor, "poll", { id: "owned-job", secret: "PRIVATE_TICKET" });
    if (kind === "denied") await expect(attempt).rejects.toMatchObject({ code: "queue_lease_invalid", retryable: false });
    else if (kind === "invalid-json") await expect(attempt).rejects.toMatchObject({ code: "queue_response_invalid", retryable: false });
    else await expect(attempt).rejects.toBeDefined();
    expect(requests).toHaveLength(kind === "reset-always" ? 2 : 1);
  });
});

test.each(["null", "array", "string", "number", "null-error"])("malformed %s queue response is a typed failure, not success or a transport retry", async kind => {
  if (await runInIsolatedNetworkProcess(import.meta.path, `malformed ${kind} queue response is a typed failure, not success or a transport retry`)) return;
  await fixture(async (descriptor, requests, setFailure) => {
    setFailure(kind);
    const error = await queueRequest(descriptor, "poll", { id: "owned-job", secret: "PRIVATE_TICKET" }).catch(error => error);
    if (!(error instanceof Error)) throw new Error("Malformed queue response was incorrectly accepted");
    expect(error).toMatchObject({ code: "queue_response_invalid", retryable: false, message: "Invalid request queue response" });
    expect(requests).toHaveLength(1);
    expect(error.message).not.toContain("PRIVATE");
  });
});
