import { expect, test } from "bun:test";
import { defaultConfig } from "../../src/config";
import { modelsRequest, startServer } from "../../src/server";
import { ModelCatalogFetches } from "../../src/codex/model-catalog-fetches";

const catalog = () => Response.json({ models: [{ slug: "fixture-native", display_name: "Fixture",
  visibility: "list", supported_in_api: true, tool_mode: "code_mode_only",
  supported_reasoning_levels: [{ effort: "medium", description: "Medium" }] }] });
const request = (signal?: AbortSignal) => new Request("http://127.0.0.1/v1/models?client_version=fixture", {
  headers: { authorization: "Bearer isolated-fixture" }, signal,
});
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };

test("catalog diagnostics distinguish upstream cancellation and wrapped network errors without secrets", async () => {
  for (const [error, code] of [
    [new DOMException("private", "AbortError"), "ABORT_ERR"],
    [new DOMException("private", "TimeoutError"), "ETIMEDOUT"],
    [new TypeError("private", { cause: { code: "ECONNRESET" } }), "ECONNRESET"],
    [{ code: "https://private/token", cause: { code: "/private/key" } }, undefined],
  ] as const) {
    let failure: unknown;
    const response = await modelsRequest(request(), defaultConfig("browser-only"), async () => { throw error; },
      undefined, value => { failure = value; });
    expect(response.status).toBe(502);
    expect(failure).toEqual({ stage: "transport", ...(code ? { code } : {}) });
  }
});

const rawCatalog = () => JSON.stringify({ models: [{ slug: "fixture-native", display_name: "Fixture", visibility: "list",
  supported_in_api: true, tool_mode: "code_mode_only", supported_reasoning_levels: [{ effort: "medium", description: "Medium" }] }] });

test("an unreachable catalog service reuses this identity's last catalog so Web models stay known", async () => {
  const shared = new ModelCatalogFetches();
  const first = await modelsRequest(request(), defaultConfig("browser-only"), async () => new Response(rawCatalog()),
    undefined, undefined, undefined, shared);
  const fresh = await first.json() as { models: Array<{ slug: string }> };
  expect(fresh.models.some(model => model.slug.startsWith("chatgpt-web/"))).toBeTrue();
  for (const fail of [async () => { throw new TypeError("offline"); }, async () => new Response("bad gateway", { status: 502 })]) {
    const failures: unknown[] = [];
    const response = await modelsRequest(request(), defaultConfig("browser-only"), fail, undefined, value => failures.push(value), undefined, shared);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(fresh);
    expect(failures).toHaveLength(1);
  }
});

test("a remembered catalog never crosses identities or hides an authentication failure", async () => {
  const shared = new ModelCatalogFetches();
  await (await modelsRequest(request(), defaultConfig("browser-only"), async () => new Response(rawCatalog()),
    undefined, undefined, undefined, shared)).arrayBuffer();
  const other = new Request("http://127.0.0.1/v1/models?client_version=fixture", { headers: { authorization: "Bearer other-account" } });
  const offline = await modelsRequest(other, defaultConfig("browser-only"), async () => { throw new TypeError("offline"); },
    undefined, undefined, undefined, shared);
  expect(offline.status).toBe(502);
  const refused = await modelsRequest(request(), defaultConfig("browser-only"), async () => new Response("no", { status: 401 }),
    undefined, undefined, undefined, shared);
  expect(refused.status).toBe(401);
});

test("a remembered catalog expires, and recall uses the settings current at that moment", async () => {
  const shared = new ModelCatalogFetches(), at = 1_000_000;
  shared.remember(request(), rawCatalog(), at);
  expect(shared.recall(request(), at + 60_000)).toEqual({ body: rawCatalog(), ageMs: 60_000 });
  expect(shared.recall(request(), at + 24 * 60 * 60_000)).toBeUndefined();
  shared.remember(request(), rawCatalog(), at);
  shared.close();
  expect(shared.recall(request(), at)).toBeUndefined();
});

test("simultaneous clients share raw bytes but receive independent current configuration augmentation", async () => {
  const shared = new ModelCatalogFetches(), done = deferred<void>(); let calls = 0;
  const upstream = async () => { calls++; await done.promise; return catalog(); };
  try {
    const basic = defaultConfig("browser-only"), pro = { ...basic, proAvailable: true };
    const first = modelsRequest(request(), basic, upstream, undefined, undefined, undefined, shared);
    const second = modelsRequest(request(), pro, upstream, undefined, undefined, undefined, shared);
    done.resolve();
    const a = await (await first).json() as any, b = await (await second).json() as any;
    expect(calls).toBe(1);
    expect(a.models.some((m: any) => m.slug === "chatgpt-web/gpt-6-pro")).toBeFalse();
    expect(b.models.some((m: any) => m.slug === "chatgpt-web/gpt-6-pro")).toBeTrue();
    await (await modelsRequest(request(), basic, upstream, undefined, undefined, undefined, shared)).text();
    expect(calls).toBe(2); // A delivered response is never a persistent catalog cache.
  } finally { done.resolve(); shared.close(); }
});

test("different authorization, query, account or client headers never share a catalog attempt", async () => {
  const shared = new ModelCatalogFetches(), done = deferred<void>(); let calls = 0;
  try {
    const variants = [request(), new Request(request(), { headers: { authorization: "Bearer second" } }),
      new Request("http://127.0.0.1/v1/models?client_version=other", { headers: request().headers }),
      new Request(request(), { headers: { ...Object.fromEntries(request().headers), "chatgpt-account-id": "second" } }),
      new Request(request(), { headers: { ...Object.fromEntries(request().headers), "user-agent": "other" } })];
    const pending = variants.map(req => shared.fetch(req, async (_, mark) => { mark(); calls++; await done.promise; return catalog(); }));
    expect(calls).toBe(5); done.resolve();
    expect((await Promise.all(pending)).every(r => r.ok)).toBeTrue();
  } finally { done.resolve(); shared.close(); }
});

test("a late validated catalog survives a missing disconnect once, with fresh Web settings", async () => {
  const shared = new ModelCatalogFetches();
  const basic = defaultConfig("browser-only");
  let calls = 0;
  const upstream = async () => { calls++; return catalog(); };
  try {
    const now = Date.now();
    shared.remember(request(), rawCatalog(), now, 7_412);
    const pro = await modelsRequest(request(), { ...basic, proAvailable: true }, upstream, undefined, undefined, undefined, shared);
    expect((await pro.json() as any).models.some((m: any) => m.slug === "chatgpt-web/gpt-6-pro")).toBeTrue();
    expect(calls).toBe(0);
    const denied = await modelsRequest(request(), basic, async () => new Response(null, { status: 401 }),
      undefined, undefined, undefined, shared);
    expect(denied.status).toBe(401);
  } finally { shared.close(); }
});

test("late catalog handoff keeps request scope, expires, and never extends freshness", () => {
  const shared = new ModelCatalogFetches();
  const body = rawCatalog(), at = 100_000;
  shared.remember(request(), body, at, 4_999);
  expect(shared.claimLate(request(), at)).toBeUndefined();
  shared.remember(request(), body, at, 5_000);
  for (const key of ["authorization", "chatgpt-account-id", "openai-project", "user-agent"]) {
    const other = request();
    other.headers.set(key, "different");
    expect(shared.claimLate(other, at)).toBeUndefined();
  }
  expect(shared.claimLate(request(), at + 10_000)).toBeUndefined();
  shared.remember(request(), body, at, 5_001);
  expect(shared.claimLate(request(), at + 55)).toBe(body);
  expect(shared.claimLate(request(), at + 56)).toBeUndefined();
  expect(shared.recall(request(), at + 100)?.ageMs).toBe(100);
  shared.close();
});

test("a successful unclaimed response can be claimed once and expires without a retry", async () => {
  for (const expire of [false, true]) {
    const shared = new ModelCatalogFetches(200, 25), done = deferred<void>(), controller = new AbortController(); let calls = 0;
    const forward = async (_: Request, mark: () => void) => { calls++; mark(); await done.promise; return catalog(); };
    try {
      const first = shared.fetch(request(controller.signal), forward); controller.abort(); expect((await first).ok).toBeFalse();
      done.resolve(); await Bun.sleep(expire ? 60 : 0);
      expect((await shared.fetch(request(), forward)).ok).toBeTrue();
      expect(calls).toBe(expire ? 2 : 1);
      await shared.fetch(request(), forward); expect(calls).toBe(expire ? 3 : 2);
    } finally { done.resolve(); shared.close(); }
  }
});

test("abandoned HTTP and transport failures are not retained for another client", async () => {
  for (const status of [401, 503, 0]) {
    const shared = new ModelCatalogFetches(), done = deferred<void>(), controller = new AbortController(); let calls = 0;
    const forward = async (_: Request, mark: () => void) => {
      calls++; mark(); await done.promise;
      if (!status) throw new TypeError("fixture connection reset");
      return new Response("failure", { status });
    };
    try {
      const first = shared.fetch(request(controller.signal), forward); controller.abort(); await first;
      done.resolve(); await Bun.sleep(0);
      await shared.fetch(request(), forward); expect(calls).toBe(2);
    } finally { done.resolve(); shared.close(); }
  }
});

test("abandonment aborts the owned upstream; shutdown also cancels active attempts and rejects new work", async () => {
  for (const shutdown of [false, true]) {
    const shared = new ModelCatalogFetches(15), controller = new AbortController(), stopped = deferred<void>();
    let signal: AbortSignal | undefined;
    const pending = shared.fetch(request(controller.signal), async (req, mark) => {
      signal = req.signal; mark();
      return await new Promise<Response>((_, reject) => req.signal.addEventListener("abort", () => {
        stopped.resolve(); reject(req.signal.reason);
      }, { once: true }));
    });
    try {
      if (shutdown) shared.close(); else controller.abort();
      expect((await pending).ok).toBeFalse(); await stopped.promise; expect(signal!.aborted).toBeTrue();
      if (shutdown) {
        let called = false; const result = await shared.fetch(request(), async () => { called = true; return catalog(); });
        expect(result.ok).toBeFalse(); expect(called).toBeFalse();
      } else expect((await shared.fetch(request(), async () => catalog())).ok).toBeTrue();
    } finally { shared.close(); }
  }
});

test("already disconnected model clients do not contact upstream or record a server failure", async () => {
  let calls = 0, failures = 0;
  const response = await modelsRequest(request(AbortSignal.abort()), defaultConfig("browser-only"), async () => {
    calls++; return catalog();
  }, undefined, () => { failures++; });
  expect([response.status, calls, failures]).toEqual([499, 0, 0]);
});

test("a short-lived catalog client can retry the same pending cold upstream connection", async () => {
  const { runInIsolatedNetworkProcess } = await import("../fixtures/isolated-network-process");
  if (await runInIsolatedNetworkProcess(import.meta.path, "a short-lived catalog client can retry the same pending cold upstream connection")) return;
  const started = deferred<void>(), finish = deferred<void>();
  const attempts: AbortSignal[] = [];
  const oldInt = new Set(process.listeners("SIGINT")), oldTerm = new Set(process.listeners("SIGTERM"));
  const server = startServer({ ...defaultConfig("browser-only"), host: "127.0.0.1", port: 0 }, {
    fetchUpstream: async input => {
      attempts.push(input.signal); started.resolve();
      await Promise.race([finish.promise, new Promise<never>((_, reject) => {
        const abort = () => reject(input.signal.reason);
        if (input.signal.aborted) abort(); else input.signal.addEventListener("abort", abort, { once: true });
      })]);
      return catalog();
    },
  });
  const url = `http://127.0.0.1:${server.port}/v1/models?client_version=fixture`;
  const headers = { authorization: "Bearer isolated-fixture" };
  try {
    const abort = new AbortController();
    const first = fetch(url, { headers, signal: abort.signal }).catch(() => null);
    await started.promise;
    abort.abort(); await first;
    // Give the server a chance to observe the client disconnect before its retry.
    await Bun.sleep(30);
    const second = fetch(url, { headers });
    await Bun.sleep(30);
    finish.resolve();
    const response = await second;
    expect(response.status).toBe(200);
    expect((await response.json() as any).models.some((row: any) => row.slug.startsWith("chatgpt-web/"))).toBeTrue();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.aborted).toBeFalse();
    const health = await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).json() as any;
    expect(health.last_model_catalog_result.status).toBe(200);
    expect(health.successful_model_catalog_requests).toBe(1);
  } finally {
    finish.resolve(); await server.stop(true);
    for (const listener of process.listeners("SIGINT")) if (!oldInt.has(listener)) process.off("SIGINT", listener);
    for (const listener of process.listeners("SIGTERM")) if (!oldTerm.has(listener)) process.off("SIGTERM", listener);
  }
});
