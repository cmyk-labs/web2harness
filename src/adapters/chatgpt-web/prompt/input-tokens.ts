import { CHATGPT_WEB_PLATFORM_RESERVE_TOKENS, chatGptWebImageTokenReserve } from "../../../models/chatgpt-web-models";
import { CHATGPT_WEB_BACKEND_MODEL, type ChatGptWebAccountCapabilities, type ChatGptWebAdapterEffort } from "../../../models/chatgpt-web-model-types";
import { resolveChatGptWebTransportLimits } from "../../../models/chatgpt-web-context";
import { skillFileTokens } from "./skill-attachments";
import { inputFileTokens } from "./file-attachments";
import { estimateTokens } from "../../../lib/token-estimate";
import type { CompiledChatGptWebPrompt } from "./compile";

export function compiledChatGptWebMessages(compiled: CompiledChatGptWebPrompt): string[] {
  return [compiled.text];
}

export function compiledChatGptWebMaxMessageChars(compiled: CompiledChatGptWebPrompt): number {
  return Math.max(...compiledChatGptWebMessages(compiled).map(message => message.length));
}

/** Tokens present in the one visible browser message, excluding hidden product/tool reserves. */
export function estimateCompiledChatGptWebMessageTokens(
  compiled: CompiledChatGptWebPrompt,
  modelId: string,
): number {
  const messages = compiledChatGptWebMessages(compiled);
  return Math.max(...messages.map((message, index) => estimateTokens(message, modelId)
    + (index === messages.length - 1 ? skillFileTokens(compiled.skillFiles, modelId) + inputFileTokens(compiled.files, modelId) : 0)));
}

/**
 * Whether every compiled browser message stays within the measured composer and message limits
 * that the worker enforces before sending. Other routes have no such limits.
 */
export function compiledChatGptWebMessagesFit(
  compiled: CompiledChatGptWebPrompt,
  modelId: string,
  effort: ChatGptWebAdapterEffort,
  capabilities: ChatGptWebAccountCapabilities,
): boolean {
  if (modelId !== CHATGPT_WEB_BACKEND_MODEL) return true;
  const { browserMessageTokenLimit, browserComposerCharLimit } = resolveChatGptWebTransportLimits(modelId, effort, capabilities);
  return (browserComposerCharLimit === undefined || compiledChatGptWebMaxMessageChars(compiled) <= browserComposerCharLimit)
    && (browserMessageTokenLimit === undefined || estimateCompiledChatGptWebMessageTokens(compiled, modelId) <= browserMessageTokenLimit);
}

export function estimateCompiledChatGptWebInputTokens(
  compiled: CompiledChatGptWebPrompt,
  modelId: string,
): number {
  const imageTokens = estimateChatGptWebImageTokens(compiled);
  const messageTokens = compiledChatGptWebMessages(compiled)
    .reduce((total, message) => total + estimateTokens(message, modelId), 0);
  const contextTokens = compiled.contextFile ? estimateTokens(compiled.contextFile.text, modelId) : 0;
  return CHATGPT_WEB_PLATFORM_RESERVE_TOKENS + messageTokens + contextTokens + imageTokens + skillFileTokens(compiled.skillFiles, modelId) + inputFileTokens(compiled.files, modelId);
}

export function estimateChatGptWebImageTokens(compiled: CompiledChatGptWebPrompt): number {
  return compiled.images.reduce(
    (total, image) => total + chatGptWebImageTokenReserve(image.detail),
    0,
  );
}
