import { expect, test } from "bun:test";
import { CHATGPT_CONTEXT_MAX_MESSAGES, stageContext, stagedContextAcknowledgement } from "../../../../src/adapters/chatgpt-web/prompt/staged-context";
import { compileChatGptWebPrompt, CHATGPT_COMPACTION_PROMPT_JSON_BYTE_BUDGET, chatGptPromptJsonBytes } from "../../../../src/adapters/chatgpt-web/prompt/compile";
import { chatGptWebStageMessageFits, compiledChatGptWebMessages, compiledChatGptWebMessagesFit } from "../../../../src/adapters/chatgpt-web/prompt/input-tokens";
import type { CodexParsedRequest } from "../../../../src/types";

const encode = (value: unknown) => JSON.stringify(value);
const finalText = (json: string, note: string[]) => [json, ...note, "PROTOCOL"].join("\n");
const records = (count: number, size: number) => Array.from({ length: count }, (_, i) => ({ id: i, text: "x".repeat(size) }));
const partRecords = (stage: string) => JSON.parse(stage.split("\n")[1]!).records as unknown[];
const finalEnvelope = (text: string) => JSON.parse(text.split("\n")[0]!) as Record<string, any>;

test("stages carry the oldest whole records in order and the final message keeps the newest", () => {
  const input = records(20, 1_000);
  const staged = stageContext({ envelope: { version: 6, transport_context: { mode: "complete" }, instructions: "keep", input },
    encode, finalText, stageFits: text => text.length <= 6_000, finalFits: text => text.length <= 9_000 })!;
  expect(staged.stages.length).toBeGreaterThan(1);
  expect(staged.stages.length + 1).toBeLessThanOrEqual(CHATGPT_CONTEXT_MAX_MESSAGES);
  const final = finalEnvelope(staged.text);
  expect([...staged.stages.flatMap(partRecords), ...final.input]).toEqual(input);
  expect(final.input.at(-1)).toEqual(input.at(-1));
  expect(final.instructions).toBe("keep");
  expect(final.transport_context).toEqual({ mode: "complete", staged: { parts: staged.stages.length, records: input.length - final.input.length } });
  const parts = staged.stages.length + 1;
  staged.stages.forEach((stage, index) => {
    expect(stage.length).toBeLessThanOrEqual(6_000);
    expect(stage).toContain(`<codex_context_part index="${index + 1}" total="${parts}">`);
    expect(stage.endsWith(`Reply with exactly: ${stagedContextAcknowledgement(index + 1, parts)}`)).toBeTrue();
  });
  expect(staged.text).toContain(`one Codex context in ${parts} messages`);
});

test("the legacy messages list stages the same way", () => {
  const messages = records(12, 1_000);
  const staged = stageContext({ envelope: { version: 6, system: [], messages }, encode, finalText,
    stageFits: text => text.length <= 6_000, finalFits: text => text.length <= 6_000 })!;
  expect([...staged.stages.flatMap(partRecords), ...finalEnvelope(staged.text).messages]).toEqual(messages);
});

test("a context needing more than six messages, an oversized record or no room for the protocol is not staged", () => {
  const options = { encode, finalText, stageFits: (text: string) => text.length <= 6_000, finalFits: (text: string) => text.length <= 6_000 };
  expect(stageContext({ ...options, envelope: { input: records(60, 1_000) } })).toBeUndefined();
  expect(stageContext({ ...options, envelope: { input: [...records(2, 1_000), { id: "large", text: "x".repeat(7_000) }, ...records(2, 1_000)] } })).toBeUndefined();
  expect(stageContext({ ...options, finalFits: () => false, envelope: { input: records(4, 1_000) } })).toBeUndefined();
  expect(stageContext({ ...options, envelope: { tools: [] } })).toBeUndefined();
});

const pro = { localToolsEnabled: false, nativeToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true };
function conversation(count: number, words: number, compaction = false): CodexParsedRequest {
  return { modelId: "gpt-5.6-sol", stream: false, options: { reasoning: "high" }, ...(compaction ? { _compactionRequest: true } : {}),
    context: { systemPrompt: ["Keep the user's original constraints."], messages: Array.from({ length: count }, (_, i) => ({
      role: "user" as const, content: `record ${i} ${"word ".repeat(words)}`, timestamp: i + 1 })) } };
}
const compile = (parsed: CodexParsedRequest, stagedContext = true, experimentalContextFiles = true) =>
  compileChatGptWebPrompt(parsed, pro, undefined, { experimentalContextFiles, stagedContext });

test("a context beyond one Pro message is staged within every message limit instead of becoming a file", () => {
  // Ten records of ~12k tokens exceed the 103,000-token Pro message limit.
  const parsed = conversation(10, 12_000);
  const staged = compile(parsed);
  expect(staged.contextFile).toBeUndefined();
  expect(staged.stages!.length).toBeGreaterThanOrEqual(1);
  expect(compiledChatGptWebMessages(staged)).toEqual([...staged.stages!, staged.text]);
  for (const stage of staged.stages!) expect(chatGptWebStageMessageFits(stage, parsed.modelId, "high", pro)).toBeTrue();
  expect(compiledChatGptWebMessagesFit({ text: staged.text, images: [] }, parsed.modelId, "high", pro)).toBeTrue();
  const restored = [...staged.stages!.flatMap(partRecords),
    ...JSON.parse(staged.text.split("<codex_context_json>\n")[1]!.split("\n</codex_context_json>")[0]!).messages];
  expect(restored.map((message: any) => message.content)).toEqual(parsed.context.messages.map(message => message.content));
  expect(compile(parsed, false).contextFile).toBeDefined();
}, 60_000);

test("a context needing more than six messages falls back to the context file", () => {
  expect(compile(conversation(60, 12_000)).contextFile).toBeDefined();
}, 60_000);

test("staging does not depend on the context file fallback, which only replaces an unstageable context", () => {
  const staged = compile(conversation(10, 12_000), true, false);
  expect(staged.contextFile).toBeUndefined();
  expect(staged.stages!.length).toBeGreaterThanOrEqual(1);
  const compaction = compile(conversation(12, 4_000, true), true, false);
  expect(compaction.stages!.length).toBeGreaterThanOrEqual(1);
  // Without the fallback, an unstageable context stays inline and the browser rejects it as too large.
  const unstageable = compile(conversation(60, 12_000), true, false);
  expect(unstageable.contextFile).toBeUndefined();
  expect(unstageable.stages).toBeUndefined();
  expect(compiledChatGptWebMessagesFit(unstageable, "gpt-5.6-sol", "high", pro)).toBeFalse();
}, 60_000);

test("compaction stages keep every message within its JSON budget", () => {
  const parsed = conversation(12, 4_000, true);
  const staged = compile(parsed);
  expect(staged.stages!.length).toBeGreaterThanOrEqual(1);
  for (const message of compiledChatGptWebMessages(staged)) {
    expect(chatGptPromptJsonBytes(message)).toBeLessThanOrEqual(CHATGPT_COMPACTION_PROMPT_JSON_BYTE_BUDGET);
  }
}, 60_000);
