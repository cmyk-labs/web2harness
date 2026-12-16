const { StringDecoder } = require("node:string_decoder");
const { PREFIX, MAX_DIAGNOSTIC_LINE_CHARS } = require("../../shared/diagnostic-event.cjs");

const MAX_RUNTIME_LOG_LINE_CHARS = 64 * 1024;

/** Shared by setup/control commands and the supervised runtime. Limits are UTF-16 code units,
 * matching the diagnostic parser; the caller's raw command-output byte budget is independent. */
function collectRuntimeLines(stream, onLine, onError) {
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  let dropping = false;
  let diagnostic;
  function accept(text) {
    let offset = 0;
    while (offset < text.length) {
      const newline = text.indexOf("\n", offset);
      const end = newline < 0 ? text.length : newline;
      if (!dropping) {
        const part = text.slice(offset, end);
        if (diagnostic === undefined) {
          const prefix = buffered + part.slice(0, PREFIX.length);
          if (prefix.length >= PREFIX.length) diagnostic = prefix.startsWith(PREFIX);
          else if (!PREFIX.startsWith(prefix)) diagnostic = false;
        }
        const limit = diagnostic ? MAX_DIAGNOSTIC_LINE_CHARS : MAX_RUNTIME_LOG_LINE_CHARS;
        const length = buffered.length + part.length;
        // A single pending CR may be the CRLF delimiter, including when split across chunks.
        const pendingCR = length === limit + 1 && (part.length ? part : buffered).endsWith("\r");
        if (length > limit && !pendingCR) {
          // Never forward a broken diagnostic body to the ordinary text-log fallback. Nor may
          // the rest of this physical line masquerade as a fresh diagnostic frame.
          const line = diagnostic
            ? `[runtime diagnostic line omitted: exceeds ${limit} characters]`
            : buffered.slice(0, limit) + part.slice(0, Math.max(0, limit - buffered.length)) + "…[truncated]";
          buffered = "";
          dropping = true;
          onLine(line);
        } else {
          buffered += part;
        }
      }
      if (newline < 0) break;
      if (!dropping) {
        const line = buffered.trimEnd();
        if (line) onLine(line);
      }
      buffered = "";
      dropping = false;
      diagnostic = undefined;
      offset = newline + 1;
    }
  }
  stream.on("data", chunk => accept(decoder.write(chunk)));
  stream.on("end", () => {
    accept(decoder.end());
    const line = dropping ? "" : buffered.trim();
    buffered = "";
    if (line) onLine(line);
  });
  stream.on("error", error => onError?.(error));
}

module.exports = { collectRuntimeLines };
