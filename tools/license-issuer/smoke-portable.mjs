import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The portable wrapper does not forward the Node inspector output used by
// Playwright's Electron launcher. Check its actual desktop through its own CDP file.
const tool = dirname(fileURLToPath(import.meta.url));
const evidence = join(tool, "dist", `portable-smoke-${randomUUID()}`);
const profile = join(evidence, "profile");
mkdirSync(profile, { recursive: true });
const executable = join(tool, "dist", "windows", "Web2Harness-LicenseIssuer.exe");
const env = { ...process.env, WEB2HARNESS_ISSUER_DATA: profile };
delete env.ELECTRON_RUN_AS_NODE;
delete env.WEB2HARNESS_ISSUER_CORE;
// Prove the distributed app does not need a separately installed JS runtime.
for (const name of Object.keys(env)) if (name.toLowerCase() === "path") env[name] = join(process.env.SystemRoot || "C:\\Windows", "System32");
const child = spawn(executable, ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"], { env, stdio: "ignore", windowsHide: true });
const exited = new Promise(resolve => child.once("exit", code => resolve(code)));
child.on("error", error => { console.error(error.message); });
writeFileSync(join(evidence, "owner.json"), JSON.stringify({ pid: child.pid, executable, profile }));
let browser;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
try {
  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 90_000;
  while (!existsSync(portFile) && Date.now() < deadline && child.exitCode === null) await delay(200);
  if (!existsSync(portFile)) throw new Error("Portable app did not publish its owned endpoint");
  const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
  if (!Number.isInteger(port) || port < 1) throw new Error("Invalid owned port");
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  let page;
  while (!(page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().endsWith("/resources/app.asar/index.html"))) && Date.now() < deadline) await delay(100);
  if (!page) throw new Error("Portable issuer window missing");
  await page.locator("#key-status").waitFor();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const result = await page.evaluate(async () => ({ title: document.title,
    desktopInterface: typeof window.issuer?.preview === "function", noBridgeWarning: document.getElementById("desktop-error").hidden,
    permanentExpiry: (await window.issuer.preview({ kind: "permanent" })).expiresAt,
    timedExpiry: (await window.issuer.preview({ kind: "months", amount: 1 })).expiresAt,
    background: getComputedStyle(document.documentElement).backgroundColor,
    noHorizontalOverflow: document.documentElement.scrollWidth <= innerWidth,
  }));
  if (!result.desktopInterface || !result.noBridgeWarning || result.permanentExpiry !== null || !result.timedExpiry
    || result.background !== "rgb(27, 31, 36)" || !result.noHorizontalOverflow) throw new Error("Portable desktop check failed");
  await page.bringToFront();
  await page.locator("#device-help").click();
  if (!await page.locator('[data-device-command="standalone"]').isEnabled()) throw new Error("Desktop copy command is unavailable");
  await page.locator('[data-close="device-dialog"]').click();
  if (errors.length) throw new Error("Portable renderer errors");
  writeFileSync(join(evidence, "results.json"), JSON.stringify({ ...result, errors, independentRuntime: true }, null, 2));
  console.log(JSON.stringify({ evidence, ...result, errors }));
} finally {
  if (browser) {
    const session = await browser.newBrowserCDPSession();
    await Promise.race([session.send("Browser.close").catch(() => {}), delay(1_000)]);
    await browser.close().catch(() => {});
    const exitCode = await Promise.race([exited, delay(30_000).then(() => "timeout")]);
    if (exitCode !== 0) throw new Error(`Portable wrapper did not close cleanly (${exitCode})`);
  }
}
