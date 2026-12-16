import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DateTime } from "luxon";
import { LICENSE_DOMAIN, type LicensePayload, type TrustedLicenseKeys } from "../../src/licensing/schema";
import { validateLicensePayload } from "../../src/licensing/verify";
import { readTrustedKeysFile } from "../../src/licensing/keys";

export type Validity = { kind: "permanent" } | { kind: "days" | "months"; amount: number };

export function calculateDates(validity: Validity = { kind: "permanent" }, now = new Date()): { issuedAt: string; expiresAt: string | null } {
  const start = DateTime.fromJSDate(now, { zone: "Asia/Shanghai" });
  if (!start.isValid) throw new Error("Invalid issuance time");
  if (validity.kind === "permanent") return { issuedAt: start.toUTC().toISO()!, expiresAt: null };
  if (!["days", "months"].includes(validity.kind) || !Number.isSafeInteger(validity.amount) || validity.amount <= 0
    || validity.amount > (validity.kind === "days" ? 36_500 : 1_200)) {
    throw new Error("Validity must be a positive integer (up to 36500 days or 1200 months)");
  }
  const end = start.plus({ [validity.kind]: validity.amount });
  if (!end.isValid || end.year > 9999) throw new Error("Expiry is outside the supported date range");
  return { issuedAt: start.toUTC().toISO()!, expiresAt: end.toUTC().toISO()! };
}

export function initializeIssuer(directory: string, password: string, keyId: string, purpose: TrustedLicenseKeys["purpose"]): void {
  if (typeof password !== "string" || password.length < 16) throw new Error("Use a private-key password of at least 16 characters");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(keyId) || ["constructor", "prototype", "__proto__"].includes(keyId)) throw new Error("Invalid key ID");
  if (!["development", "production"].includes(purpose)) throw new Error("Choose the key purpose explicitly");
  // A new directory and exclusive files prevent accidental replacement of a signing key.
  mkdirSync(directory, { mode: 0o700 });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(join(directory, "signing-private.pem"), privateKey.export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase: password }), { flag: "wx", mode: 0o600 });
  writeFileSync(join(directory, "public-keys.json"), `${JSON.stringify({ version: 1, purpose, keys: { [keyId]: publicKey.export({ type: "spki", format: "pem" }).toString() } }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}

export interface IssueInput {
  privateKeyFile: string;
  password: string;
  keyId: string;
  deviceCode: string;
  validity?: Validity;
  note?: string;
}

export function issueLicense(input: IssueInput, now = new Date()): { code: string; payload: LicensePayload } {
  const payload = validateLicensePayload({ version: 1, product: "web2harness", keyId: input.keyId,
    licenseId: randomUUID(), deviceCode: input.deviceCode.trim(), ...calculateDates(input.validity, now) });
  const pem = readFileSync(input.privateKeyFile, "utf8");
  if (pem.length > 16_384 || !pem.startsWith("-----BEGIN ENCRYPTED PRIVATE KEY-----")) throw new Error("An encrypted signing private key is required");
  let privateKey;
  try { privateKey = createPrivateKey({ key: pem, format: "pem", passphrase: input.password }); }
  catch { throw new Error("Unable to unlock the signing key; check the password and file"); }
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("Signing requires an Ed25519 key");
  // Require the matching public manifest so a mistyped key ID cannot create unusable licenses.
  const manifest = readTrustedKeysFile(join(dirname(input.privateKeyFile), "public-keys.json"));
  const expected = createPublicKey(privateKey.export({ format: "pem", type: "pkcs8" })).export({ type: "spki", format: "pem" }).toString();
  if (manifest.keys[input.keyId] !== expected) throw new Error("The key ID does not match the public manifest");
  const bytes = Buffer.from(JSON.stringify(payload));
  const signature = sign(null, Buffer.concat([Buffer.from(LICENSE_DOMAIN), bytes]), privateKey);
  const code = `W2H1.${bytes.toString("base64url")}.${signature.toString("base64url")}`;
  // Private bookkeeping is separate from the customer license and public project.
  appendFileSync(join(dirname(input.privateKeyFile), "issued-records.jsonl"), `${JSON.stringify({ ...payload, note: (input.note || "").slice(0, 2000) })}\n`, { mode: 0o600 });
  return { code, payload };
}
