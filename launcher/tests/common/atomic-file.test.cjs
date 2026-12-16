const test = require("node:test");
const assert = require("node:assert/strict");
const {
  WINDOWS_RENAME_RETRY_DELAYS_MS,
  renameAtomicFile,
  renameAtomicFileAsync,
} = require("../../electron/common/atomic-file.cjs");

test("atomic replacement retries bounded transient Windows file locks", () => {
  const waits = [];
  let attempts = 0;
  renameAtomicFile("source", "destination", {
    platform: "win32",
    rename() {
      attempts += 1;
      if (attempts < 4) {
        const error = new Error("temporarily locked");
        error.code = attempts === 1 ? "EPERM" : attempts === 2 ? "EACCES" : "EBUSY";
        throw error;
      }
    },
    wait(milliseconds) {
      waits.push(milliseconds);
    },
  });

  assert.equal(attempts, 4);
  assert.deepEqual(waits, WINDOWS_RENAME_RETRY_DELAYS_MS.slice(0, 3));
});

test("atomic replacement fails closed after its bounded Windows retry budget", () => {
  const waits = [];
  let attempts = 0;
  assert.throws(() => renameAtomicFile("source", "destination", {
    platform: "win32",
    rename() {
      attempts += 1;
      const error = new Error("still locked");
      error.code = "EPERM";
      throw error;
    },
    wait(milliseconds) {
      waits.push(milliseconds);
    },
  }), /still locked/);

  assert.equal(attempts, WINDOWS_RENAME_RETRY_DELAYS_MS.length + 1);
  assert.deepEqual(waits, WINDOWS_RENAME_RETRY_DELAYS_MS);
});

test("atomic replacement never retries a structural filesystem failure", () => {
  let attempts = 0;
  assert.throws(() => renameAtomicFile("source", "destination", {
    platform: "win32",
    rename() {
      attempts += 1;
      const error = new Error("missing parent");
      error.code = "ENOENT";
      throw error;
    },
    wait() {
      assert.fail("structural errors must not be retried");
    },
  }), /missing parent/);
  assert.equal(attempts, 1);
});

test("async atomic rename shares the Windows lock budget and stops on unrelated errors", async () => {
  for (const [platform, code, retry] of [["win32", "EBUSY", true], ["win32", "EACCES", true],
    ["win32", "EPERM", true], ["win32", "ENOENT", false], ["linux", "EBUSY", false]]) {
    const waits = [], error = Object.assign(new Error("locked"), { code });
    let attempts = 0;
    await assert.rejects(renameAtomicFileAsync("source", "destination", { platform,
      async rename() { attempts++; throw error; },
      async wait(ms) { waits.push(ms); },
    }), e => e === error);
    assert.deepEqual(waits, retry ? WINDOWS_RENAME_RETRY_DELAYS_MS : []);
    assert.equal(attempts, waits.length + 1);
  }
});
