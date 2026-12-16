import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readTrustedKeysFile } from "../../src/licensing/keys";
import { verifyLicense } from "../../src/licensing/verify";
import { deviceCodeFromId } from "../../src/licensing/device";

// Exercise the built executable using disposable development credentials over stdin.
const directory = join(import.meta.dir, "dist", `smoke-${randomUUID()}`);
mkdirSync(directory, { recursive: true });
const keyDirectory = join(directory, "development-key");
const password = randomBytes(32).toString("base64url");
const deviceCode = deviceCodeFromId("win32", "12345678-1234-1234-1234-123456789abc");
const executable = join(import.meta.dir, "dist", `Web2Harness-LicenseIssuer-CLI${process.platform === "win32" ? ".exe" : ""}`);
async function run(command: string, input: unknown, expectedExit = 0) {
  const child = Bun.spawn([executable, command], {
    stdin: new Blob([typeof input === "string" ? input : JSON.stringify(input)]), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (stdout.includes(password) || stderr.includes(password)) throw new Error("Credential appeared in output");
  if (code !== expectedExit) throw new Error(`Unexpected ${command} exit code ${code}`);
}
await run("init", { directory: keyDirectory, password, keyId: "cli-test", purpose: "development" });
const keys = readTrustedKeysFile(join(keyDirectory, "public-keys.json"));
for (const validity of [undefined, { kind: "days", amount: 7 }, { kind: "months", amount: 2 }]) {
  const output = join(directory, `${validity?.kind || "perpetual"}.w2h`);
  await run("issue", { privateKeyFile: join(keyDirectory, "signing-private.pem"), password, keyId: "cli-test", deviceCode, validity, output });
  const result = verifyLicense(readFileSync(output, "utf8").trim(), keys, deviceCode, Date.now());
  if (validity ? !result.expiresAt || Date.parse(result.expiresAt) <= Date.now() : result.expiresAt !== null) throw new Error("Invalid expiry");
}
await run("issue", { privateKeyFile: join(keyDirectory, "signing-private.pem"), password: "incorrect", keyId: "cli-test", deviceCode, output: join(directory, "rejected.w2h") }, 1);
await run("init", `{"password":"${password}", broken`, 1);
process.stdout.write("Built issuer: perpetual, days, months, password rejection and sanitized JSON errors passed. Development evidence retained in its ignored dist directory.\n");
