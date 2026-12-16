import { expect, test } from "bun:test";
import { CompletionFenceWait } from "../../../../src/adapters/chatgpt-web/tools/completion-fence";
import { ChatGptMcpCallObservation } from "../../../../src/adapters/chatgpt-web/browser/mcp-call-observation";
import { decideBrowserReply } from "../../../../src/adapters/chatgpt-web/browser/reply-commit";

const options = { allowTools: false, needsConfirmation: () => false };

test("a late claim blocks delivery and a fresh revision commits the exact reply", async () => {
  const seen: unknown[] = [];
  for (const revision of [1, 2]) {
    const result = await decideBrowserReply("text  \n", { ...options, fence: {
      revision: { state: "ready", revision },
      observation: new ChatGptMcpCallObservation().snapshot(),
      wait: new CompletionFenceWait(),
      async commit(id, text) {
        seen.push([id, text]);
        return { state: id === 1 ? "revision_changed" : "committed", revision: 2 };
      },
    } });
    expect(result.action).toBe(revision === 1 ? "wait" : "deliver");
  }
  expect(seen).toEqual([[1, "text  \n"], [2, "text  \n"]]);
});

test("rejection or cancellation prevents both correction and delivery", async () => {
  for (const signal of [undefined, AbortSignal.abort()]) {
    let checked = false;
    const decision = decideBrowserReply("api_tool unavailable", {
      ...options, signal, needsConfirmation: () => { checked = true; return true; },
    });
    await expect(decision).rejects.toThrow(signal ? /abort/i : /api_tool unavailable/);
    expect(checked).toBeFalse();
  }
});
