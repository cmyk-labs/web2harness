import { splitNativeToolCallBlocks } from "../../../../src/adapters/chatgpt-web/tools/native-tool-call-block";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import type { Locator } from "playwright-core";
import { CHATGPT_DOM_REVISION_ATTRIBUTES, type ChatGptResponseComponentAudit } from "../../../../src/adapters/chatgpt-web/browser/response-dom";
import { safeDetail } from "../../../../launcher/shared/diagnostic-event.cjs";
import { ChatGptBrowserWorker, ChatGptCompletionTracker, ChatGptVisibleTraceTracker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { ChatGptMarkdownBuffer, ChatGptMarkdownConsistencyError, type ChatGptMarkdownSegment } from "../../../../src/adapters/chatgpt-web/markdown";

const smokeHtml = readFileSync(new URL("../../../fixtures/chatgpt-dil-smoke.html", import.meta.url), "utf8");
const powerCompleteHtml = readFileSync(new URL("../../../fixtures/chatgpt-power-complete.html", import.meta.url), "utf8");
const powerStreamingHtml = readFileSync(new URL("../../../fixtures/chatgpt-power-streaming.html", import.meta.url), "utf8");
// These captures are also edited as strings below. Windows checkouts use CRLF;
// normalize before inserting test variants so they exercise the same DOM everywhere.
const powerActivityHtml = readFileSync(new URL("../../../fixtures/chatgpt-power-activity.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const activitySummariesHtml = readFileSync(new URL("../../../fixtures/chatgpt-activity-summaries.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
type Snapshot = {
  responsePresent: boolean;
  contentState: "complete" | "partial" | "unsupported" | "absent";
  contentReason?: string;
  componentAudit?: ChatGptResponseComponentAudit;
  visibleText: string;
  fullHtml: string;
  markdownSegments: ChatGptMarkdownSegment[];
  completionActionVisible: boolean;
  traceBlocks: { kind: "answer" | "commentary" | "status"; text: string }[];
};

test("a tail marker does not make a virtualized code viewport a complete answer", async () => {
  const lines = Array.from({ length: 57 }, (_, i) => '<div class="cm-line">value_' + i + ' = ' + i + '</div>').join("");
  const partial = await snapshot('<section id="turn"><div class="markdown"><div class="cm-editor"><div class="cm-content">'
    + lines + '</div></div><p>END-120</p></div></section>');
  expect(partial.contentState).toBe("partial");
  expect(partial.contentReason).toBe("virtualized_content");
  expect(partial.visibleText).toEndWith("END-120");
});

test("complete DOM retains semantic images and separates decorations from unsupported components", async () => {
  const wrap = (body: string) => '<section id="turn"><div class="markdown">' + body + '</div></section>';
  const image = await snapshot(wrap('<p>Plot</p><img src="https://example.com/plot.png" alt="Plot"><p>Done</p>'));
  expect(image.contentState).toBe("complete");
  const buffer = new ChatGptMarkdownBuffer(undefined, "buffered");
  buffer.observe(image.markdownSegments);
  expect(buffer.finish().markdown).toContain("![Plot](https://example.com/plot.png)");
  expect((await snapshot(wrap('<p>Answer <span aria-hidden="true"><svg></svg></span></p>'))).contentState).toBe("complete");
  expect((await snapshot(wrap('<p>Answer</p><svg><text>semantic chart</text></svg>'))).contentState).toBe("unsupported");
  expect((await snapshot('<section id="turn"></section>')).contentState).toBe("absent");
});

test("component diagnostics retain only fixed types, counts and answer-root ordinals", async () => {
  const response = await snapshot(`<section id="turn" data-message-id="PRIVATE_MESSAGE_ID">
    <svg><text>PRIVATE_OUTSIDE</text></svg>
    <div data-streaming-response-status><div class="markdown"><svg><text>PRIVATE_COMMENTARY</text></svg></div></div>
    <div class="markdown" hidden><canvas>PRIVATE_HIDDEN_ROOT</canvas></div>
    <div class="markdown PRIVATE_CLASS" data-PRIVATE_ATTRIBUTE="PRIVATE_VALUE">
      <svg id="PRIVATE_NODE_ID" aria-label="PRIVATE_LABEL"><text>PRIVATE_BODY</text></svg>
      <canvas>PRIVATE_CANVAS</canvas><iframe src="https://example.test/PRIVATE_URL"></iframe>
      <audio src="https://example.test/PRIVATE_AUDIO"></audio><video title="PRIVATE_TITLE"></video>
      <div class="chart-widget-container PRIVATE_WIDGET">PRIVATE_CHART</div>
      <div data-code-block-preview-pane="PRIVATE_PREVIEW">PRIVATE_CODE</div>
      <span role="link" data-destination="PRIVATE_DESTINATION">PRIVATE_LINK</span>
      <private-component data-type="PRIVATE_TYPE">PRIVATE_UNKNOWN_COMPONENT</private-component>
    </div>
    <div class="markdown"><div data-chatgpt-copy-reference="PRIVATE_REFERENCE" data-markdown-copy="contents">
      <span class="group/resource-row">PRIVATE_FILENAME</span>
    </div></div>
  </section>`);
  expect(response.contentState).toBe("unsupported");
  expect(response.contentReason).toBe("semantic_component_unsupported");
  const audit = response.componentAudit!;
  expect(audit).toMatchObject({ version: 1, answerRootCount: 2, matchCount: 9, blockingCount: 9,
    excludedCount: 0, omittedComponents: 0, componentCounts: { svg: 1, canvas: 1, iframe: 1,
      audio: 1, video: 1, chart: 1, code_preview: 1, unlinked_role_link: 1, unlinked_resource: 1 } });
  expect(audit.components.map(item => [item.type, item.answerRootOrdinal])).toEqual([
    ["svg", 0], ["canvas", 0], ["iframe", 0], ["audio", 0], ["video", 0], ["chart", 0],
    ["code_preview", 0], ["unlinked_role_link", 0], ["unlinked_resource", 1],
  ]);
  expect(audit.components.every(item => !item.excluded && Object.values(item.exclusion).every(value => !value))).toBeTrue();
  expect(safeDetail({ componentAudit: audit })).toEqual({ componentAudit: audit });
  expect(JSON.stringify(audit)).not.toMatch(/PRIVATE|example\.test|private-component/);
});

test("component diagnostics distinguish decoration exclusions without relaxing resource guards", async () => {
  const response = await snapshot(`<section id="turn"><div class="markdown">
    <span aria-hidden="true"><svg></svg></span>
    <span hidden><canvas></canvas></span>
    <div data-markdown-copy="exclude"><iframe></iframe></div>
    <button><svg></svg></button>
    <span aria-hidden="true" hidden data-markdown-copy="exclude"><button><svg></svg></button></span>
    <div aria-hidden="PRIVATE_NOT_TRUE"><video></video></div>
    <div hidden><div data-chatgpt-copy-reference="PRIVATE_REFERENCE" data-markdown-copy="contents">
      <span class="group/resource-row">PRIVATE_FILENAME</span>
    </div></div>
  </div></section>`);
  const audit = response.componentAudit!;
  expect(response.contentState).toBe("unsupported");
  expect(audit).toMatchObject({ matchCount: 7, blockingCount: 2, excludedCount: 5 });
  expect(audit.components).toEqual([
    { type: "svg", answerRootOrdinal: 0, excluded: true, exclusion: { ariaHidden: true, hidden: false, copyExcluded: false, button: false } },
    { type: "canvas", answerRootOrdinal: 0, excluded: true, exclusion: { ariaHidden: false, hidden: true, copyExcluded: false, button: false } },
    { type: "iframe", answerRootOrdinal: 0, excluded: true, exclusion: { ariaHidden: false, hidden: false, copyExcluded: true, button: false } },
    { type: "svg", answerRootOrdinal: 0, excluded: true, exclusion: { ariaHidden: false, hidden: false, copyExcluded: false, button: true } },
    { type: "svg", answerRootOrdinal: 0, excluded: true, exclusion: { ariaHidden: true, hidden: true, copyExcluded: true, button: true } },
    { type: "video", answerRootOrdinal: 0, excluded: false, exclusion: { ariaHidden: false, hidden: false, copyExcluded: false, button: false } },
    { type: "unlinked_resource", answerRootOrdinal: 0, excluded: false, exclusion: { ariaHidden: false, hidden: true, copyExcluded: false, button: false } },
  ]);
  const decorations = await snapshot('<section id="turn"><div class="markdown"><p>Answer</p><button><svg></svg></button></div></section>');
  expect(decorations.contentState).toBe("complete");
  expect(decorations.componentAudit).toMatchObject({ matchCount: 1, blockingCount: 0, excludedCount: 1 });
  expect<unknown>(safeDetail(audit)).toEqual(audit);
  expect(JSON.stringify(audit)).not.toContain("PRIVATE");
});

test("bounded component details preserve all counts and cannot hide a later blocking root", async () => {
  const response = await snapshot(`<section id="turn">
    <div class="markdown"><button>${"<svg></svg>".repeat(40)}</button></div>
    <div class="markdown"><svg class="chart-widget-container"></svg></div>
  </section>`);
  const audit = response.componentAudit!;
  expect(response.contentState).toBe("unsupported");
  expect(audit).toMatchObject({ answerRootCount: 2, matchCount: 42, blockingCount: 2,
    excludedCount: 40, componentCounts: { svg: 41, chart: 1 }, omittedComponents: 10 });
  expect(audit.components).toHaveLength(32);
  expect(audit.components.filter(item => item.answerRootOrdinal === 0 && item.excluded)).toHaveLength(30);
  expect(audit.components.slice(-2)).toMatchObject([
    { type: "svg", answerRootOrdinal: 1, excluded: false },
    { type: "chart", answerRootOrdinal: 1, excluded: false },
  ]);
  expect<unknown>(safeDetail(audit)).toEqual(audit);
});

test("component diagnostics preserve partial precedence and follow changed known attributes", async () => {
  const html = '<section id="turn"><div class="markdown"><span id="target"><svg></svg></span></div></section>';
  const frames = await snapshots(html, [
    document => document.getElementById("target")!.setAttribute("data-markdown-copy", "exclude"),
    document => document.getElementById("target")!.removeAttribute("data-markdown-copy"),
    document => document.getElementById("target")!.setAttribute("data-code-block-preview-pane", "PRIVATE_VALUE"),
  ]);
  expect(frames.map(frame => frame.contentState)).toEqual(["unsupported", "complete", "unsupported", "unsupported"]);
  expect(frames.map(frame => frame.componentAudit!.blockingCount)).toEqual([1, 0, 1, 2]);
  expect(frames[3]!.componentAudit!.componentCounts.code_preview).toBe(1);
  for (const body of ['<div class="cm-editor"><div class="cm-content">partial</div></div>', '<a>Pending destination</a>']) {
    const response = await snapshot(`<section id="turn"><div class="markdown"><svg></svg>${body}</div></section>`);
    expect(response.contentState).toBe("partial");
    expect(response.componentAudit).toMatchObject({ matchCount: 1, blockingCount: 1 });
  }
  for (const attribute of ["data-markdown-copy", "data-chatgpt-copy-reference", "data-code-block-preview-pane"] as const) {
    expect(CHATGPT_DOM_REVISION_ATTRIBUTES).toContain(attribute);
  }
});

test("tool-only handoff completion still requires fresh UI evidence, a bound idle response and no MCP activity", () => {
  const tracker = new ChatGptCompletionTracker();
  const empty = { responsePresent: true, running: false, normalCompletion: false, completionRevision: 0 };
  expect(tracker.update(empty)).toBeFalse();
  const complete = { ...empty, normalCompletion: true, completionRevision: 1 };
  expect(tracker.update({ ...complete, running: true })).toBeFalse();
  expect(tracker.update({ ...complete, responsePresent: false })).toBeFalse();
  expect(tracker.update({ ...complete, externalToolCallsInFlight: true })).toBeFalse();
  expect(tracker.update(complete)).toBeTrue();
});

// Execute the production page callback, with only missing Domino browser APIs supplied.
async function snapshot(html: string): Promise<Snapshot> {
  return (await snapshots(html, []))[0]!;
}

async function snapshots(html: string, changes: Array<(document: Document) => void>): Promise<Snapshot[]> {
  const { createWindow } = require("@mixmark-io/domino");
  const window = createWindow(html);
  const innerText = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, "innerText");
  const append = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, "append");
  Object.defineProperty(window.HTMLElement.prototype, "innerText", {
    configurable: true, get() { return this.textContent; },
  });
  Object.defineProperty(window.HTMLElement.prototype, "append", {
    configurable: true, value(this: HTMLElement, ...nodes: Node[]) { nodes.forEach(node => this.appendChild(node)); },
  });
  const collections = [window.document.querySelectorAll("div"), window.document.body.children].map(Object.getPrototypeOf);
  const iterators = collections.map(prototype => Object.getOwnPropertyDescriptor(prototype, Symbol.iterator));
  for (const prototype of collections) Object.defineProperty(prototype, Symbol.iterator, {
    configurable: true, value: Array.prototype[Symbol.iterator],
  });
  try {
    const context = createContext({
      document: window.document, HTMLElement: window.HTMLElement, Element: window.Element,
      Node: window.Node, NodeFilter: window.NodeFilter, performance: { timeOrigin: 1 },
      getComputedStyle: (element: HTMLElement) => ({
        display: element.style.display || "block", visibility: "visible", opacity: "1",
      }),
      MutationObserver: class { observe() {} },
    });
    const errors: unknown[] = [];
    const locator = {
      evaluateAll: async (callback: Function, options: unknown) => {
        try { return runInContext(`(${callback.toString()})`, context)([window.document.getElementById("turn")], options); }
        catch (error) { errors.push(error); throw error; }
      },
      page: () => ({ isClosed: () => false }),
    } as unknown as Locator;
    const worker = Object.create(ChatGptBrowserWorker.prototype) as {
      responseDomSnapshot(locator: Locator): Promise<Snapshot>;
    };
    const result = [await worker.responseDomSnapshot(locator)];
    for (const change of changes) {
      change(window.document);
      result.push(await worker.responseDomSnapshot(locator));
    }
    expect(errors).toEqual([]);
    return result;
  } finally {
    collections.forEach((prototype, index) => {
      if (iterators[index]) Object.defineProperty(prototype, Symbol.iterator, iterators[index]!);
      else delete prototype[Symbol.iterator];
    });
    if (innerText) Object.defineProperty(window.HTMLElement.prototype, "innerText", innerText);
    else delete window.HTMLElement.prototype.innerText;
    if (append) Object.defineProperty(window.HTMLElement.prototype, "append", append);
    else delete window.HTMLElement.prototype.append;
  }
}

test("plain wrappers may merge, split and remount without changing semantic blocks or streamed Markdown", async () => {
  const body = '<p>Alpha.</p><ul><li>First</li><li>Second</li></ul><blockquote><p>Quote</p></blockquote><pre><code>  code\nnext</code></pre><p>End.</p>';
  const stages = await snapshots(`<section id="turn"><div class="markdown">${body}</div></section>`, [
    document => { document.querySelector(".markdown")!.innerHTML = `<div><div>${body}</div></div>`; },
    document => { document.querySelector(".markdown")!.innerHTML = body; },
  ]);
  const buffer = new ChatGptMarkdownBuffer(undefined);
  let delivered = "";
  for (const [i, stage] of stages.entries()) {
    expect(stage.markdownSegments.map(s => s.tag)).toEqual(["p", "ul:item", "ul:item", "blockquote", "pre", "p"]);
    delivered += buffer.observe(stage.markdownSegments);
  }
  const final = buffer.finish();
  delivered += final.delta;
  expect(delivered).toBe(final.markdown);
  expect(delivered.match(/Alpha/g)).toHaveLength(1);
  expect(delivered).toContain("  code\nnext");
  expect(delivered).toContain("> Quote");
});

test("a remounted growing list label preserves delivered prefix and full pending content", async () => {
  // Minimal structure from the authenticated DEV capture: polling may skip the final
  // streaming frames and next see newly mounted nodes containing the completed label.
  const stages = await snapshots('<section id="turn"><div class="markdown"><p>验收记录。</p><ul><li><strong>校验</strong></li></ul></div></section>', [
    document => { document.querySelector('.markdown')!.innerHTML = '<p>验收记录。</p><ul><li><strong>校验标识</strong>：<code>MAPLE</code></li><li>完成。</li></ul>'; },
  ]);
  expect(stages[0]!.markdownSegments[1]!.key).not.toBe(stages[1]!.markdownSegments[1]!.key);
  for (const delivery of ['append', 'buffered'] as const) {
    const buffer = new ChatGptMarkdownBuffer(undefined, delivery);
    const first = buffer.observe(stages[0]!.markdownSegments);
    const next = buffer.observe(stages[1]!.markdownSegments);
    const final = buffer.finish();
    expect(first + next + final.delta).toBe('验收记录。\n\n- **校验标识**：`MAPLE`\n- 完成。');
    expect(final.markdown).toBe(first + next + final.delta);
    expect(buffer.finish().delta).toBe('');
  }
});

test("captured Activity progress is commentary before any assistant answer exists", async () => {
  const progress = await snapshot(powerActivityHtml);
  expect(progress.responsePresent).toBeTrue();
  expect(progress.markdownSegments).toEqual([]);
  expect(progress.completionActionVisible).toBeFalse();
  expect(progress.traceBlocks.filter(block => block.kind === "commentary").map(block => block.text)).toEqual(["Text 5\nText 6\nText 4\nText 8"]);
  const marker = '<span hidden="" data-chatgpt-agent-turn-start="">\n</span>';
  expect(powerActivityHtml).toContain(marker);
  const combined = powerActivityHtml.replace(marker, marker + '<div data-content-search-unit-key="answer"><h4 data-conversation-role="assistant"></h4><div data-markdown-text-style="assistant-message"><p>Final answer.</p></div></div>');
  const answer = await snapshot(combined);
  expect(answer.visibleText).toBe("Final answer.");
  expect(answer.traceBlocks.some(block => block.kind === "commentary")).toBeTrue();
});

test("pending paragraphs may hydrate into setext headings without losing their text or delivered prefix", async () => {
  // Authenticated DEV observed the paragraph before the following setext underline
  // remounted it as H2. The original words remained, with additional trailing text.
  for (const heading of ['h1', 'h2']) {
    const stages = await snapshots('<section id="turn"><div class="markdown"><p>Checkpoint.</p><p><span>The </span><span>user instructed </span></p></div></section>', [
      document => { document.querySelector('.markdown')!.innerHTML = `<p>Checkpoint.</p><${heading}><span>The user instructed Codex to:</span></${heading}><p>Keep all identifiers.</p>`; },
    ]);
    for (const delivery of ['append', 'buffered'] as const) {
      const buffer = new ChatGptMarkdownBuffer(undefined, delivery);
      const first = buffer.observe(stages[0]!.markdownSegments);
      const next = buffer.observe(stages[1]!.markdownSegments);
      const final = buffer.finish();
      expect(final.markdown).toBe(`Checkpoint.\n\n${heading === 'h1' ? '#' : '##'} The user instructed Codex to:\n\nKeep all identifiers.`);
      expect(first + next + final.delta).toBe(final.markdown);
      expect(buffer.finish().delta).toBe('');
    }
  }
});

test("an unfinished list marker can temporarily promote a pending paragraph to a heading", async () => {
  const stages = await snapshots('<section id="turn"><div class="markdown"><p>Checkpoint.</p><p>The user instructed</p></div></section>', [
    document => { document.querySelector('.markdown')!.innerHTML = '<p>Checkpoint.</p><h2>The user instructed Codex to:</h2>'; },
    document => { document.querySelector('.markdown')!.innerHTML = '<p>Checkpoint.</p><p>The user instructed Codex to:</p><ul><li>Keep all identifiers.</li></ul>'; },
  ]);
  const b = new ChatGptMarkdownBuffer(undefined);
  let delivered = '';
  stages.forEach((s, i) => { delivered += b.observe(s.markdownSegments); });
  delivered += b.finish().delta;
  expect(delivered).toBe('Checkpoint.\n\nThe user instructed Codex to:\n\n- Keep all identifiers.');
});

test("captured activity summaries use the status stream and keep actual commentary and answers separate", async () => {
  const result = await snapshot(activitySummariesHtml);
  expect(result.visibleText).toBe("answer 1");
  expect(result.traceBlocks.filter(block => block.kind === "status").map(block => block.text))
    .toEqual(Array.from({ length: 10 }, (_, index) => `status ${index + 1}`));
  expect(result.traceBlocks.filter(block => block.kind === "commentary").map(block => block.text))
    .toEqual(["commentary 1", "commentary 2"]);
  const tracker = new ChatGptVisibleTraceTracker(0);
  const events = tracker.observe(result.traceBlocks, true);
  expect(events.map(event => event.kind)).toEqual([
    "reasoning", "commentary", ...Array(8).fill("reasoning"), "commentary", "reasoning",
  ]);
  expect(tracker.observe(result.traceBlocks, true)).toEqual([]);

  // Text, colour, and header placement do not determine the channel. The final
  // answer owns its own unit even if its renderer uses the same tone attribute.
  const changed = await snapshot(activitySummariesHtml
    .replaceAll("status 1", "commentary 1")
    .replace('data-markdown-text-style="assistant-message">\n<p>answer 1',
      'data-markdown-text-style="assistant-message" data-markdown-text-tone="tertiary">\n<p>answer 1'));
  expect(changed.visibleText).toBe("answer 1");
  expect(changed.traceBlocks.filter(block => block.kind === "commentary").map(block => block.text))
    .toEqual(["commentary 1", "commentary 2"]);
  expect(changed.traceBlocks.find(block => block.kind === "status")?.text).toBe("commentary 1");

  const hidden = await snapshot(activitySummariesHtml
    .replace('<div data-markdown-text-style="assistant-message" data-markdown-text-tone="tertiary">',
      '<div style="display:none"><div data-markdown-text-style="assistant-message" data-markdown-text-tone="tertiary">')
    .replace('<p>status 1</p>\n</div>', '<p>status 1</p>\n</div></div>'));
  expect(hidden.traceBlocks.some(block => block.text === "status 1")).toBeFalse();
});

test("keeps an unfinished hyperlink buffered and detects changed destinations after delivery", async () => {
  const page = (href: string) => `<section id="turn"><div class="markdown"><p data-start="0" data-end="99"><strong><a${href}>Open report</a></strong>.</p><p data-start="100" data-end="115">Next paragraph.</p></div></section>`;
  const buffer = new ChatGptMarkdownBuffer(markdown => markdown);
  const pending = await snapshot(page(""));
  expect(buffer.observe(pending.markdownSegments)).toBe("");
  const linked = await snapshot(page(' href="https://example.com/report#details"'));
  expect(buffer.observe(linked.markdownSegments)).toBe("**[Open report](https://example.com/report#details)**.");
  expect(buffer.finish().markdown).toBe("**[Open report](https://example.com/report#details)**.\n\nNext paragraph.");
  const changed = await snapshot(page(' href="https://example.com/different"'));
  expect(() => buffer.observe(changed.markdownSegments)).toThrow("already emitted");
});

test("captured DIL smoke response reaches Markdown delivery and stable completion", async () => {
  // Also cover a changed CSS module hash and nested Markdown without duplicate delivery.
  for (const html of [
    smokeHtml,
    smokeHtml.replaceAll("fv0XaG_", "changed_"),
    smokeHtml.replace('<p class="w6asjq_TextBase _85PZeG_Text">', '<p class="markdown">'),
    '<section id="turn"><div class="markdown"><p>WEB2HARNESS READY</p></div><button data-testid="copy-turn-action-button"></button></section>',
  ]) {
    const response = await snapshot(html);
    expect(response.visibleText).toBe("WEB2HARNESS READY");
    expect(response.completionActionVisible).toBeTrue();
    const buffer = new ChatGptMarkdownBuffer();
    buffer.observe(response.markdownSegments);
    expect(buffer.finish().markdown).toBe("WEB2HARNESS READY");
    const tracker = new ChatGptCompletionTracker();
    const state = { ...response, running: false, normalCompletion: false, completionRevision: 0 };
    expect(tracker.update({ ...state, running: true })).toBeFalse();
    expect(tracker.update(state)).toBeFalse();
    expect(tracker.update({ ...state, normalCompletion: true, completionRevision: 1 })).toBeTrue();
    expect(response.traceBlocks.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "answer", text: "WEB2HARNESS READY" },
    ]);
  }
});

test("captured power UI excludes the user footer during streaming and completes the assistant answer", async () => {
  // Captured from the same live DEV turn on 2026-09-25. The user already has Copy/Share
  // controls while the assistant streams; both live under one data-turn-key.
  const streaming = await snapshot(powerStreamingHtml);
  expect(streaming.visibleText).toContain("How a Rainbow Begins");
  expect(streaming.visibleText).not.toContain("No tools or apps");
  expect(streaming.completionActionVisible).toBeFalse();
  const complete = await snapshot(powerCompleteHtml);
  expect(complete.visibleText).toEndWith("STREAM_END_927");
  expect(complete.completionActionVisible).toBeTrue();
  const buffer = new ChatGptMarkdownBuffer();
  buffer.observe(complete.markdownSegments);
  const markdown = buffer.finish().markdown;
  expect(markdown).toContain("## How a Rainbow Begins");
  expect(markdown).toContain("1. Sunlight enters the droplet and refracts.");
  expect(markdown).toEndWith("STREAM\\_END\\_927");
  const translated = await snapshot(powerCompleteHtml.replaceAll('aria-label="Copy"', 'aria-label="복사"'));
  expect(translated.completionActionVisible).toBeTrue();
  const noAssistant = await snapshot(powerCompleteHtml.replaceAll('data-conversation-role="assistant"', 'data-conversation-role="user"'));
  expect(noAssistant.visibleText).toBe("");
  expect(noAssistant.completionActionVisible).toBeFalse();
  const userMarkdown = await snapshot(powerCompleteHtml.replace('data-user-message-bubble="true">',
    'data-user-message-bubble="true"><div class="markdown">USER CONTENT</div>'));
  expect(userMarkdown.visibleText).toBe(complete.visibleText);
});

test("captured power response retains emitted content through final rendering", async () => {
  const streaming = await snapshot(powerStreamingHtml);
  const complete = await snapshot(powerCompleteHtml);
  const buffer = new ChatGptMarkdownBuffer(markdown => markdown);
  buffer.observe(streaming.markdownSegments);
  buffer.observe(complete.markdownSegments);
  expect(buffer.finish().markdown).toEndWith("STREAM\\_END\\_927");
});

test("reported code-block containers preserve code while their localized toolbar changes", async () => {
  // #631 supplied the finished structure: a generic DIV around
  // [data-markdown-copy="code-block"] > DIV > CODE, without a PRE.
  // Exercise changing UI text inside that container through the production extraction callback.
  const code = '  first = "コード"\n\n  print(first)\n  # ```\n';
  for (const block of ["div", "pre"]) {
    for (const label of ["コード", "Code", "代码"]) {
      const html = (toolbar: string, value = code) => `<section id="turn" data-turn-key="response">
        <div data-content-search-unit-key="response:assistant"><h4 data-conversation-role="assistant">ChatGPT said:</h4>
        <div data-markdown-text-style="assistant-message">
          <p data-start="0" data-end="10">Example</p>
          <div data-start="12" data-end="100"><${block} data-markdown-copy="code-block">
            ${toolbar}<div class="overflow-auto p-2"><code class="language-python whitespace-pre block"><span>${value}</span></code></div>
          </${block}></div>
          <p data-start="102" data-end="120">Done.</p>
        </div></div></section>`;
      const during = await snapshot(html(`<div>${label}<button>Copy</button></div>`));
      const after = await snapshot(html(""));
      expect(during.markdownSegments[1]?.text).toBe(code.trim());
      expect(after.markdownSegments[1]?.text).toBe(code.trim());
      expect(during.markdownSegments[1]).toMatchObject({ sourceStart: 12, sourceEnd: 100 });
      const buffer = new ChatGptMarkdownBuffer(markdown => markdown);
      buffer.observe(during.markdownSegments);
      buffer.observe(after.markdownSegments);
      expect(buffer.finish().markdown).toBe(`Example\n\n\`\`\`python\n${code}\`\`\`\n\nDone.`);

      // Ignore the toolbar, never an actual change to code already sent to Codex.
      const changed = await snapshot(html("", code.replace("print(first)", "print(other)")));
      expect(() => buffer.observe(changed.markdownSegments)).toThrow("already emitted");
    }
  }
});

test("a code toolbar before body hydration is not pending answer text", async () => {
  const html = (body: string) => '<section id="turn"><div class="markdown">'
    + '<div data-markdown-copy="code-block"><div data-markdown-copy="exclude"><div>codex_tool_calls</div><button>Copy</button></div>'
    + body + '</div></div></section>';
  const placeholder = await snapshot(html(''));
  const buffer = new ChatGptMarkdownBuffer(undefined, "buffered");
  buffer.observe(placeholder.markdownSegments);
  expect(buffer.preview()).toBe("");
  buffer.observe((await snapshot(html('<code>{"calls":[]}</code>'))).markdownSegments);
  expect(buffer.finish().markdown).toBe('```codex_tool_calls\n{"calls":[]}\n```');
  const raw = await snapshot('<section id="turn"><div class="markdown"><pre>raw code without CODE</pre></div></section>');
  const rawBuffer = new ChatGptMarkdownBuffer(undefined);
  rawBuffer.observe(raw.markdownSegments);
  expect(rawBuffer.finish().markdown).toContain('raw code without CODE');
});

test("empty renderer placeholders never stabilize a growing remounted table", async () => {
  const table = (tail: string) => `<table><thead><tr><th>Item</th><th>Result</th></tr></thead><tbody><tr><td>One</td><td><strong>${tail}</strong></td></tr></tbody></table>`;
  const html = `<section id="turn"><div class="markdown"><p>Intro</p>${table("Par")}<div><span></span><span></span></div></div></section>`;
  const [first, stable, complete] = await snapshots(html, [() => {}, document => {
    document.querySelector("table")!.outerHTML = table("Paragraph");
    document.querySelector(".markdown")!.insertAdjacentHTML("beforeend", "<p>Done</p>");
  }]);
  expect(first!.markdownSegments.find(s => s.tag === "table")!.streamable).toBeFalse();
  expect(stable!.markdownSegments.find(s => s.tag === "table")!.streamable).toBeFalse();
  expect(complete!.markdownSegments.find(s => s.tag === "table")!.streamable).toBeTrue();
  for (const delivery of ["append", "buffered"] as const) {
    const buffer = new ChatGptMarkdownBuffer(undefined, delivery);
    buffer.observe(first!.markdownSegments);buffer.observe(stable!.markdownSegments);
    expect(buffer.deliveryState().emittedChars).toBe(delivery === "append" ? "Intro".length : 0);
    buffer.observe(complete!.markdownSegments);
    expect(buffer.finish().markdown).toContain("**Paragraph**");
    expect(buffer.finish().delta).toBe("");
  }
  // A structural rule is real Markdown content even though its textContent is empty.
  const ruled = await snapshot(`<section id="turn"><div class="markdown">${table("Complete")}<hr></div></section>`);
  expect(ruled.markdownSegments.find(s => s.tag === "table")!.streamable).toBeTrue();
});

test("writing card controls cannot rewrite delivered content, but edited email text still can", async () => {
  const html = (toolbar: string, body = "Hello <strong>Alex</strong>.") => `<section id="turn"><div class="markdown">
    <p data-start="0" data-end="10">Drafts</p>
    <div data-markdown-copy="rich-block" data-start="12" data-end="200">
      <div>${toolbar}<button>Copy</button></div>
      <div data-markdown-copy-content="true"><p>${body}</p><p>See <a href="https://example.com/">details</a>.</p>
        <pre><code class="language-text">line 1\n  line 2</code></pre></div>
      <footer>Email format</footer>
    </div><p data-start="202" data-end="220">Done.</p></div></section>`;
  const during = await snapshot(html("メール"));
  const complete = await snapshot(html(""));
  expect(during.markdownSegments).toEqual(complete.markdownSegments);
  expect(during.markdownSegments.map(segment => segment.text).join("\n")).not.toContain("メール");
  expect(during.markdownSegments.map(segment => segment.text).join("\n")).not.toContain("Email format");
  const buffer = new ChatGptMarkdownBuffer(markdown => markdown);
  buffer.observe(during.markdownSegments);
  buffer.observe(complete.markdownSegments);
  const output = buffer.finish().markdown;
  expect(output).toContain("Hello **Alex**.");
  expect(output).toContain("[details](https://example.com/)");
  expect(output).toContain("line 1\n  line 2");
  const edited = await snapshot(html("", "Hello Sam."));
  expect(() => buffer.observe(edited.markdownSegments)).toThrow("already emitted");
});

test("nested writing cards keep the outer prose and cards without a unique body lose nothing", async () => {
  const response = await snapshot(`<section id="turn"><div class="markdown">
    <div data-markdown-copy="rich-block"><p>Outer prose</p>
      <div data-markdown-copy="rich-block"><div>Toolbar</div>
        <div data-markdown-copy-content="true"><p>Inner body</p></div></div></div>
    <div data-markdown-copy="rich-block"><div data-markdown-copy-content="true">First</div>
      <div data-markdown-copy-content="true">Second</div></div>
    <p>End</p></div></section>`);
  const text = response.markdownSegments.map(segment => segment.text).join("\n");
  expect(text).toContain("Outer prose");
  expect(text).toContain("Inner body");
  expect(text).toContain("First");
  expect(text).toContain("Second");
  expect(text).not.toContain("Toolbar");
});

test("ordinary prose, inline code and legacy fenced code keep their meaning", async () => {
  const response = await snapshot(`<section id="turn" data-turn="assistant">
    <div data-message-author-role="assistant"><div class="markdown">
      <p>Code: <code>/tmp/file.ts</code></p>
      <pre data-start="30" data-end="80"><code class="language-text">/tmp/file.ts\n\n[[note]]\n\`\`\`\nend</code></pre>
      <p>Done.</p>
    </div></div></section>`);
  const buffer = new ChatGptMarkdownBuffer();
  buffer.observe(response.markdownSegments);
  expect(buffer.finish().markdown).toBe("Code: [/tmp/file.ts](</tmp/file.ts>)\n\n````text\n/tmp/file.ts\n\n[[note]]\n```\nend\n````\n\nDone.");
});

test("DIL response extraction preserves ownership, commentary and completion boundaries", async () => {
  for (const html of [
    smokeHtml.replace('data-message-author-role="assistant"', 'data-message-author-role="user"'),
    smokeHtml.replace("fv0XaG_DilResponseRoot", "unrelated-widget"),
    smokeHtml.replace('dir="auto"', 'dir="auto" style="display:none"'),
    smokeHtml.replace('class="grow"', 'class="grow" data-streaming-response-status="thinking"'),
    smokeHtml.replace('class="grow"', 'class="grow" data-testid="cot-v5"'),
  ]) {
    const response = await snapshot(html);
    expect(response.visibleText).toBe("");
    expect(response.completionActionVisible).toBeFalse();
  }
  const noCopy = await snapshot(smokeHtml.replace('data-testid="copy-turn-action-button"', 'data-testid="other-action"'));
  expect(noCopy.visibleText).toBe("WEB2HARNESS READY");
  expect(noCopy.completionActionVisible).toBeFalse();
});

test("power code toolbar preserves explicit native tool language without inferring calls from JSON", async () => {
  const payload = JSON.stringify({calls:[{name:"exec_command",arguments:{cmd:"echo fixture"}}]});
  for (const label of ["codex_tool_calls", "json", "", "codex_tool_calls extra"]) {
    const response = await snapshot('<section id="turn" data-turn-key="response">'
      + '<div data-content-search-unit-key="response:assistant"><div data-conversation-role="assistant"></div>'
      + '<div data-markdown-text-style="assistant-message"><div data-markdown-copy="code-block">'
      + '<div data-markdown-copy="exclude"><div>' + label + '</div><div><button>Copy</button></div></div>'
      + '<div><code class="whitespace-pre">' + payload + '</code></div></div></div></div></section>');
    const buffer = new ChatGptMarkdownBuffer();
    buffer.observe(response.markdownSegments);
    const markdown = buffer.finish().markdown;
    const parsed = splitNativeToolCallBlocks(markdown);
    expect(parsed.blocks.length).toBe(label === "codex_tool_calls" ? 1 : 0);
    expect(markdown).toContain(payload);
  }
});

test("unlinked resource cards remain evidence but cannot masquerade as a complete transferable answer", async () => {
  // Structural fragment supplied in #769; only the title/filename/type are generic.
  for (const root of ['class="markdown"', 'data-markdown-text-style="assistant-message"']) {
    const page = (label: string, type: string) => `<section id="turn"><div data-content-search-unit-key="answer">
      <h4 data-conversation-role="assistant"></h4><div ${root}>
      <p>The layout was updated.</p>
      <div data-chatgpt-copy-reference="0" data-markdown-copy="contents">
        <div><span><span class="group/resource-row relative"><span>
          <span title="${label}">${label}</span><span>${type}</span>
        </span></span></span></div>
      </div><p>Validation completed.</p>
    </div></div><button aria-label="Copy"></button></section>`;
    const before = await snapshot(page("Layout", ""));
    const after = await snapshot(page("candidate-overview.png", "PNG"));
    expect(before.contentState).toBe("unsupported");
    expect(after.contentState).toBe("unsupported");
    expect(after.markdownSegments.map(segment => segment.html).join("")).toContain("candidate-overview.png");
    expect(after.fullHtml).toContain("candidate-overview.png");

  }
});

test("removal from a complete final snapshot is permitted only before outward delivery", async () => {
  for (const remount of [false, true]) {
    const html = `<div id="turn"><div class="markdown">
      <p>Report saved:</p><p id="file">report.md</p><p id="tail">Validation completed.</p>
    </div><button aria-label="Copy"></button></div>`;
    const [before, moved, repeated, continued, changed] = await snapshots(html, [
      document => {
        const root = document.querySelector(".markdown")!;
        const file = document.querySelector("#file")!;
        root.parentElement!.appendChild(file);
        if (remount) root.innerHTML = root.innerHTML;
      },
      () => {},
      document => {
        const next = document.createElement("p");
        next.textContent = "The task is finished.";
        document.querySelector(".markdown")!.appendChild(next);
      },
      document => { document.querySelector(".markdown p")!.textContent = "A changed report."; },
    ]);
    const append = new ChatGptMarkdownBuffer();
    expect(append.observe(before!.markdownSegments)).toBe("Report saved:\n\nreport.md");
    expect(() => append.observe(moved!.markdownSegments)).toThrow("already emitted");
    const buffered = new ChatGptMarkdownBuffer(undefined, "buffered");
    for (const current of [before!, moved!, repeated!, continued!]) {
      expect(current.contentState).toBe("complete");
      expect(buffered.observe(current.markdownSegments)).toBe("");
    }
    expect(buffered.finish().markdown).toBe("Report saved:\n\nValidation completed.\n\nThe task is finished.");
    expect(() => buffered.observe(changed!.markdownSegments)).not.toThrow();
    // Even buffered mode must respect the bytes recorded by finish().
    expect(() => buffered.prepareFinal()).toThrow(ChatGptMarkdownConsistencyError);
  }
});

test("resource preview filtering preserves actual links, plain file labels and ordinary wrappers", async () => {
  const result = await snapshot(`<section id="turn"><div class="markdown">
    <div data-markdown-copy="contents">Ordinary content.</div>
    <div data-chatgpt-copy-reference="0" data-markdown-copy="contents">report.md</div>
    <div><span class="group/resource-row">Ordinary label.</span></div>
    <div data-chatgpt-copy-reference="1" data-markdown-copy="contents">
      <span class="group/resource-row"><a href="https://example.com/report">Download report</a></span>
    </div><p>Done.</p>
  </div><button aria-label="Copy"></button></section>`);
  const buffer = new ChatGptMarkdownBuffer(undefined);
  buffer.observe(result.markdownSegments);
  expect(buffer.finish().markdown).toBe("Ordinary content.\n\nreport.md\n\nOrdinary label.\n\n[Download report](https://example.com/report)\n\nDone.");
});

test("KaTeX hydration keeps the same formula identity while real formula edits still fail", async () => {
  const html = (rendered: string, source = "x_1") => `<section id="turn"><div class="markdown">
    <p>Value <span class="katex"><span class="katex-mathml"><math><semantics>
      <mrow><mi>x</mi><mn>1</mn></mrow><annotation encoding="application/x-tex">${source}</annotation>
    </semantics></math></span><span class="katex-html" aria-hidden="true">${rendered}</span></span>.</p>
    <p>Done.</p></div></section>`;
  const initial = await snapshot(html("x 1"));
  const hydrated = await snapshot(html("x1"));
  expect(initial.markdownSegments[0]?.text).toBe("Value x_1.");
  expect(hydrated.markdownSegments[0]?.text).toBe(initial.markdownSegments[0]?.text);
  const buffer = new ChatGptMarkdownBuffer(undefined);
  buffer.observe(initial.markdownSegments);
  buffer.observe(hydrated.markdownSegments);
  expect(buffer.finish().markdown).toBe(String.raw`Value \(x_1\).` + "\n\nDone.");
  const edited = await snapshot(html("x2", "x_2"));
  expect(() => buffer.observe(edited.markdownSegments)).toThrow(ChatGptMarkdownConsistencyError);
});
