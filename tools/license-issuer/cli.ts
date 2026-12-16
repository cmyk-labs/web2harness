import { initializeIssuer, issueLicense, type IssueInput } from "./core";
import { writeFileSync } from "node:fs";

// Credentials arrive through stdin, never command-line arguments or an environment variable.
const command = process.argv[2];
try {
  if (process.argv.length !== 3 || !["init", "issue"].includes(command || "")) throw new Error("Usage: license-issuer <init|issue>; JSON input on stdin");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 32_768) throw new Error("Issuer input is too large");
    chunks.push(Buffer.from(chunk));
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (command === "init") {
    initializeIssuer(input.directory, input.password, input.keyId, input.purpose);
    process.stdout.write("Signing key and public manifest created. Keep the private key offline.\n");
  } else {
    if (typeof input.output !== "string" || !input.output) throw new Error("An output license file is required");
    const result = issueLicense(input as IssueInput);
    writeFileSync(input.output, `${result.code}\n`, { flag: "wx", mode: 0o600 });
    process.stdout.write(`${JSON.stringify({ licenseId: result.payload.licenseId, expiresAt: result.payload.expiresAt })}\n`);
  }
} catch (error) { process.stderr.write(`${error instanceof SyntaxError ? "Invalid issuer JSON input" : error instanceof Error ? error.message : "Issuer failed"}\n`); process.exitCode = 1; }
