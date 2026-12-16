import { resolve } from "node:path";

/** Bun may capture proxy/NO_PROXY settings at startup. Changing process.env inside a
 * test cannot isolate its native HTTP/WS transport. Run only this fixture in a clean
 * child, preserving the caller's process and all machine/application configuration.
 */
export async function runInIsolatedNetworkProcess(file: string, testName: string): Promise<boolean> {
  const marker = `${file}#${testName}`;
  if (process.env.WEB2HARNESS_NETWORK_FIXTURE_CHILD === marker) return false;
  const env = { ...process.env, WEB2HARNESS_NETWORK_FIXTURE_CHILD: marker };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"]) {
    delete (env as Record<string, string | undefined>)[key];
  }
  const pattern = `^${testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
  const child = Bun.spawn([process.execPath, "test", "--preload", resolve("tests/fixtures/license-preload.ts"),
    "--test-name-pattern", pattern, file], { env, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 20_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`Isolated network fixture failed (${code}):\n${stdout}\n${stderr}`);
  } finally {
    clearTimeout(timer);
  }
  return true;
}
