import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

for (const phase of ["queued", "prepared"])
for (const reason of ["cancelled", "superseded"])
test(`MCP ${phase} ${reason} after observer disconnect keeps the daemon usable`, async () => {
  const parent = realpathSync(tmpdir());
  const root = realpathSync(mkdtempSync(join(parent, "web2harness-cancel-process-")));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const spawned = Bun.spawn([process.execPath, fileURLToPath(new URL("../../fixtures/chatgpt-cancellation-process.ts", import.meta.url)), phase, reason], {
      cwd: root, env: { ...process.env, WEB2HARNESS_HOME: root }, stdout: "pipe", stderr: "pipe",
    });
    child = spawned;
    const [stdout, stderr, exit] = await Promise.all([
      new Response(spawned.stdout).text(), new Response(spawned.stderr).text(), spawned.exited,
    ]);
    const failure = stderr.split("\n").filter(line => !line.startsWith("@web2harness/diagnostic ")).join("\n");
    expect({ exit, stderr: exit === 0 ? "" : failure }).toEqual({ exit: 0, stderr: "" });
    expect(stdout).toContain("CANCELLATION_PROCESS_OK");
  } finally {
    if (child?.exitCode === null) { child.kill(); await child.exited; }
    if (dirname(root) !== parent || !basename(root).startsWith("web2harness-cancel-process-")) throw new Error("Fixture ownership mismatch");
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
