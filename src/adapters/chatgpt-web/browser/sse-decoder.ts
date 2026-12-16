/** Incremental WHATWG event-stream framing. No transport chunks are treated as messages. */
export class ServerSentEventDecoder {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private line: string[] = [];
  private lineBytes = 0;
  private data: string[] = [];
  private event = "";
  private skipLf = false;
  private eventBytes = 0;
  private bytes = 0;
  constructor(private readonly consume: (data: string, event: string) => void,
    // A stream can contain arbitrarily many bounded events. Lifetime wire volume is not
    // retained memory or answer length; callers may impose an explicit transport budget.
    private readonly maxBytes = Number.POSITIVE_INFINITY, private readonly maxEventBytes = 16 * 1024 * 1024) {}

  push(bytes: Uint8Array): void {
    if ((this.bytes += bytes.byteLength) > this.maxBytes) throw new Error("response_stream_size_limit");
    this.text(this.decoder.decode(bytes, { stream: true }));
  }
  finish(): { discardedData: boolean } {
    this.text(this.decoder.decode());
    // EOF does not dispatch an unterminated event. The caller still needs its protocol terminator.
    const pending = this.line.join("");
    const discardedData = this.data.length > 0 || pending === "data" || pending.startsWith("data:");
    this.line = []; this.lineBytes = 0; this.data = []; this.eventBytes = 0;
    return { discardedData };
  }
  private text(text: string): void {
    let start = 0;
    if (this.skipLf && text.length) { this.skipLf = false; if (text[0] === "\n") start = 1; }
    const endings = /[\r\n]/g;
    endings.lastIndex = start;
    for (let match = endings.exec(text); match; match = endings.exec(text)) {
      this.appendLine(text.slice(start, match.index));
      const line = this.line.join(""); this.line = []; this.lineBytes = 0;
      this.readLine(line);
      start = match.index + 1;
      if (match[0] === "\r") {
        if (text[start] === "\n") start++;
        else if (start === text.length) this.skipLf = true;
      }
      endings.lastIndex = start;
    }
    this.appendLine(text.slice(start));
  }
  private appendLine(fragment: string): void {
    if (!fragment) return;
    this.lineBytes += Buffer.byteLength(fragment, "utf8");
    if (this.lineBytes + this.eventBytes > this.maxEventBytes) throw new Error("response_event_size_limit");
    this.line.push(fragment);
  }
  private readLine(line: string): void {
    if (!line) {
      const data = this.data, event = this.event;
      this.data = []; this.event = ""; this.eventBytes = 0;
      if (data.length) this.consume(data.join("\n"), event || "message");
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":"), field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") { this.data.push(value); this.eventBytes += Buffer.byteLength(value, "utf8") + 1; }
    else if (field === "event") this.event = value;
    // id/retry control EventSource reconnection; they never modify response content.
  }
}
