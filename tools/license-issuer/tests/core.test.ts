import { afterAll, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calculateDates, initializeIssuer, issueLicense } from "../core";
import { deviceCodeFromId } from "../../../src/licensing/device";
import { parseTrustedKeys, readTrustedKeysFile } from "../../../src/licensing/keys";
import { LICENSE_DOMAIN, type LicensePayload } from "../../../src/licensing/schema";
import { licenseStatus } from "../../../src/licensing/service";
import { verifyLicense } from "../../../src/licensing/verify";
import { removeApplicationData } from "../../../src/application-data";

const root = mkdtempSync(join(tmpdir(), "w2h-license-core-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const device = deviceCodeFromId("win32", "12345678-1234-1234-1234-123456789abc");
const now = new Date("2026-01-31T08:15:30.000Z");
const signer = join(root, "issuer");
const password = "fixture-password-not-a-production-key";
initializeIssuer(signer, password, "test-key", "development");
const keys = readTrustedKeysFile(join(signer, "public-keys.json"));
const issue = (validity?: Parameters<typeof calculateDates>[0]) => issueLicense({ privateKeyFile: join(signer, "signing-private.pem"), password, keyId: "test-key", deviceCode: device, validity }, now);

test("issuer defaults to perpetual and signs a device-bound payload", () => {
  const result = issue();
  expect(verifyLicense(result.code, keys, device, now.getTime())).toEqual(result.payload);
  expect(result.payload.expiresAt).toBeNull();
  expect(result.code).not.toContain(password);
  const records = readFileSync(join(signer, "issued-records.jsonl"), "utf8");
  expect(records).not.toContain(password);
  expect(records).not.toContain(result.code);
  expect(readFileSync(join(signer, "signing-private.pem"), "utf8")).toStartWith("-----BEGIN ENCRYPTED PRIVATE KEY-----");
});

test("calendar months clamp Jan 31 at month end and account for leap years", () => {
  expect(calculateDates({ kind: "months", amount: 1 }, now).expiresAt).toBe("2026-02-28T08:15:30.000Z");
  expect(calculateDates({ kind: "months", amount: 1 }, new Date("2024-01-31T08:15:30Z")).expiresAt).toBe("2024-02-29T08:15:30.000Z");
  expect(calculateDates({ kind: "months", amount: 12 }, new Date("2024-02-29T08:15:30Z")).expiresAt).toBe("2025-02-28T08:15:30.000Z");
  expect(calculateDates({ kind: "days", amount: 30 }, now).expiresAt).toBe("2026-03-02T08:15:30.000Z");
  expect(calculateDates({ kind: "days", amount: 1 }, new Date("2026-12-31T23:59:59Z")).expiresAt).toBe("2027-01-01T23:59:59.000Z");
});

test("duration validation rejects zero, fractional, negative and excessive values", () => {
  for (const kind of ["days", "months"] as const) {
    for (const amount of [0, -1, .5, NaN, Infinity, 100_000]) expect(() => calculateDates({ kind, amount }, now)).toThrow();
  }
});

test("device codes normalize ID casing and exclude raw identifiers", () => {
  expect(deviceCodeFromId("win32", " 12345678-1234-1234-1234-123456789ABC ")).toBe(device);
  expect(device).not.toContain("12345678");
  expect(deviceCodeFromId("linux", "12345678123412341234123456789abc")).not.toBe(device);
  for (const raw of ["", "unknown", "00000000-0000-0000-0000-000000000000", "ffffffffffffffffffffffffffffffff"]) expect(() => deviceCodeFromId("win32", raw)).toThrow();
});

test("a correct signature cannot be used on another device or outside its time range", () => {
  const result = issue({ kind: "days", amount: 1 });
  const expiry = Date.parse(result.payload.expiresAt!);
  expect(verifyLicense(result.code, keys, device, expiry - 1).licenseId).toBe(result.payload.licenseId);
  expect(() => verifyLicense(result.code, keys, device, expiry)).toThrow("expired");
  expect(() => verifyLicense(result.code, keys, device.replace(/.$/, device.endsWith("f") ? "e" : "f"), now.getTime())).toThrow("wrong-device");
  expect(() => verifyLicense(result.code, keys, device, now.getTime() - 600_000)).toThrow("clock-error");
});

test("tampering payload, signature, key ID, version and encodings fails closed", () => {
  const result = issue();
  const parts = result.code.split(".");
  const changed = Buffer.from(JSON.stringify({ ...result.payload, expiresAt: "2099-01-01T00:00:00.000Z" })).toString("base64url");
  for (const code of [
    `W2H1.${changed}.${parts[2]}`, `W2H1.${parts[1]}.${Buffer.alloc(64).toString("base64url")}`,
    result.code.replace("W2H1", "W2H2"), `${result.code}.extra`, `W2H1.${parts[1]}=.${parts[2]}`,
    `W2H1.${parts[1]}.${parts[2]}=`, "x".repeat(8193), "",
  ]) expect(() => verifyLicense(code, keys, device, now.getTime())).toThrow();
  expect(() => verifyLicense(result.code, { ...keys, keys: {} }, device, now.getTime())).toThrow();
});

test("even signed unknown fields and impossible dates are rejected", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const otherKeys = { ...keys, keys: { "test-key": publicKey.export({ format: "pem", type: "spki" }).toString() } };
  for (const payload of [
    { ...issue().payload, extra: "field" }, { ...issue().payload, issuedAt: "2026-02-30T00:00:00.000Z" },
    { ...issue().payload, product: "another-product" },
  ]) {
    const bytes = Buffer.from(JSON.stringify(payload));
    const code = `W2H1.${bytes.toString("base64url")}.${sign(null, Buffer.concat([Buffer.from(LICENSE_DOMAIN), bytes]), privateKey).toString("base64url")}`;
    expect(() => verifyLicense(code, otherKeys, device, now.getTime())).toThrow();
  }
});

test("public manifest rejects private keys and other signing algorithms", () => {
  expect(() => parseTrustedKeys({ ...keys, keys: { private: readFileSync(join(signer, "signing-private.pem"), "utf8") } })).toThrow("PUBLIC KEY");
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  expect(() => parseTrustedKeys({ ...keys, keys: { ec: publicKey.export({ format: "pem", type: "spki" }).toString() } })).toThrow("Ed25519");
  expect(() => parseTrustedKeys({ ...keys, keys: {} })).toThrow();
});

test("private-key initialization cannot overwrite existing keys; signing validates password and key ID", () => {
  expect(() => initializeIssuer(signer, password, "test-key", "development")).toThrow();
  const input = { privateKeyFile: join(signer, "signing-private.pem"), password, keyId: "test-key", deviceCode: device };
  expect(() => issueLicense({ ...input, password: "wrong" }, now)).toThrow("Unable to unlock");
  expect(() => issueLicense({ ...input, keyId: "typo" }, now)).toThrow("does not match");
});

test("invalid imports preserve activation, while deletion, tampering and clock rollback are detected", async () => {
  const file = join(root, "storage", "license.w2h");
  let time = now.getTime();
  const context = { file, keys, device: async () => device, now: () => time };
  const result = issue();
  expect((await licenseStatus(context)).state).toBe("missing");
  expect((await licenseStatus(context, result.code)).state).toBe("active");
  const previous = readFileSync(file, "utf8");
  expect((await licenseStatus(context, "bad-code")).state).toBe("invalid");
  expect(readFileSync(file, "utf8")).toBe(previous);
  expect((await licenseStatus(context)).state).toBe("active");
  time += 3_600_000;
  expect((await licenseStatus(context)).state).toBe("active");
  time -= 3_600_000;
  expect((await licenseStatus(context)).state).toBe("clock-error");
  writeFileSync(`${file}.clock`, "broken");
  expect((await licenseStatus(context)).state).toBe("clock-error");
  writeFileSync(file, "tampered");
  expect((await licenseStatus(context)).state).toBe("invalid");
});

test("disconnect preserves the license; explicit full removal removes it", async () => {
  const home = join(root, "disconnect");
  const file = join(home, "licensing", "license.w2h");
  expect((await licenseStatus({ file, keys, device: async () => device, now: () => now.getTime() }, issue().code)).state).toBe("active");
  writeFileSync(join(home, "config.json"), "{}");
  removeApplicationData(home, true);
  expect(existsSync(file)).toBe(true);
  expect(existsSync(join(home, "config.json"))).toBe(false);
  removeApplicationData(home);
  expect(existsSync(file)).toBe(false);
});
