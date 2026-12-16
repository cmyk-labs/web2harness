const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { collectRuntimeLines } = require("../../electron/runtime/runtime-output.cjs");
const { PREFIX, MAX_DIAGNOSTIC_LINE_CHARS, createDiagnosticRecord, parseDiagnosticLine } = require("../../shared/diagnostic-event.cjs");

function collect(chunks) {
  const stream = new EventEmitter();
  const lines = [], errors = [];
  collectRuntimeLines(stream, line => lines.push(line), error => errors.push(error));
  for (const chunk of chunks) stream.emit("data", chunk);
  stream.emit("end");
  return { lines, errors };
}

function split(bytes, size) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += size) chunks.push(bytes.subarray(offset, offset + size));
  return chunks;
}

function diagnostic(detail = {}) {
  return PREFIX + JSON.stringify(createDiagnosticRecord("info", "runtime.fixture", detail));
}

test("UTF-8 text survives every byte boundary, CRLF and an unterminated final line", () => {
  const input = Buffer.from("首行🙂\r\n\n第二行€\n尾部中文");
  const expected = ["首行🙂", "第二行€", "尾部中文"];
  for (const size of [1, 2, 3, 7, input.length]) assert.deepEqual(collect(split(input, size)).lines, expected);
});

test("incomplete UTF-8 is flushed once on end and stream failures stay observable", () => {
  assert.deepEqual(collect([Buffer.from("tail "), Buffer.from([0xe2]), Buffer.from([0x82])]).lines, ["tail �"]);
  const stream = new EventEmitter(), errors = [], error = new Error("fixture stream failure");
  collectRuntimeLines(stream, () => {}, value => errors.push(value));
  stream.emit("error", error);
  assert.deepEqual(errors, [error]);
});

test("valid diagnostics above 64 Ki characters are independent of stream chunking", () => {
  const text = "x".repeat(14000);
  const line = diagnostic({ message: text, stack: text, reason: text, error: text, errorDescription: text });
  assert.ok(line.length > 64 * 1024 && line.length < 262144);
  assert.ok(parseDiagnosticLine(line));
  const bytes = Buffer.from(line + "\n");
  for (const size of [1, 1024, 32768, bytes.length]) {
    const lines = collect(split(bytes, size)).lines;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].length, line.length);
    assert.deepEqual(lines, [line]);
    assert.deepEqual(parseDiagnosticLine(lines[0]), parseDiagnosticLine(line));
  }
});

test("one oversized ordinary line is truncated once and cannot inject another diagnostic frame", () => {
  const fake = diagnostic({ message: "not an independent line" });
  const bytes = Buffer.from("x".repeat(64 * 1024 + 1) + fake + "\nafter\n");
  for (const size of [1024, 64 * 1024 + 1, bytes.length]) {
    const lines = collect(split(bytes, size)).lines;
    assert.equal(lines.length, 2);
    assert.equal(lines[0].length, 64 * 1024 + "…[truncated]".length);
    assert.deepEqual(lines, ["x".repeat(64 * 1024) + "…[truncated]", "after"]);
    assert.ok(lines.every(line => parseDiagnosticLine(line) === null));
  }
});

test("oversized diagnostic bodies are omitted, not logged as raw fragments, and the next frame survives", () => {
  const secret = "PRIVATE_BODY_MUST_NOT_REACH_FALLBACK_LOGGING";
  const valid = diagnostic({ message: "next frame" });
  const bytes = Buffer.from(PREFIX + JSON.stringify({ privateField: secret + "x".repeat(262144) }) + "\n" + valid + "\n");
  let expected;
  for (const size of [17, 64 * 1024, bytes.length]) {
    const lines = collect(split(bytes, size)).lines;
    assert.equal(lines.length, 2);
    assert.match(lines[0], /diagnostic.*omitted/i);
    assert.ok(!lines.join("\n").includes(secret));
    assert.equal(lines[1], valid);
    expected ??= lines;
    assert.deepEqual(lines, expected);
  }
});

test("CRLF framing does not consume the diagnostic budget or hide an oversized ordinary line", () => {
  assert.equal(MAX_DIAGNOSTIC_LINE_CHARS, 262144);
  const record = createDiagnosticRecord("info", "runtime.fixture", { message: "" });
  const empty = PREFIX + JSON.stringify(record);
  const line = PREFIX + JSON.stringify({ ...record, detail: { ...record.detail, message: "x".repeat(MAX_DIAGNOSTIC_LINE_CHARS - empty.length) } });
  assert.equal(line.length, MAX_DIAGNOSTIC_LINE_CHARS);
  assert.ok(parseDiagnosticLine(line));
  for (const chunks of [[Buffer.from(line + "\r\n")], [Buffer.from(line), Buffer.from("\r"), Buffer.from("\n")]]) {
    const lines = collect(chunks).lines;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].length, line.length);
    assert.equal(lines[0], line);
  }
  const tooLong = line.slice(0, -1) + " " + line.slice(-1);
  assert.equal(parseDiagnosticLine(tooLong), null);
  assert.match(collect([Buffer.from(tooLong + "\n")]).lines[0], /diagnostic.*omitted/i);
  const raw = "x".repeat(64 * 1024);
  assert.equal(collect([Buffer.from(raw + "\r\n")]).lines[0].length, raw.length);
  assert.deepEqual(collect([Buffer.from(raw + "\r"), Buffer.from("more\nok\n")]).lines, [raw + "…[truncated]", "ok"]);
});

test("ordinary line limits include newline-terminated and EOF lines consistently", () => {
  const exact = "x".repeat(64 * 1024);
  assert.deepEqual(collect([Buffer.from(exact + "\n")]).lines, [exact]);
  assert.deepEqual(collect([Buffer.from(exact)]).lines, [exact]);
  assert.deepEqual(collect([Buffer.from(exact + "more")]).lines, [exact + "…[truncated]"]);
});
