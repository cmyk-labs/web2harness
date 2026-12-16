import Ajv from "ajv";
import { createHash, randomUUID } from "node:crypto";
import { toolIdentityKey, type CodexRequestOptions, type CodexTool } from "../../../types";
import type { BrokerToolRequest } from "./turn-broker";
import { validateDeclaredToolCallBatch } from "./tool-call-policy";
import { chatGptResponseFailure } from "../adapter-error";
import { modelToolChoice } from "../../../responses/tool-choice";
import type { TextContinuationDenial } from "./completion-fence";
import { HANDOFF_V1, HANDOFF_V2, handoffProtocol, type HandoffProtocol } from "../../../../launcher/shared/handoff-protocol.cjs";

export const TOOL_BATCH_HANDOFF_PROTOCOL = HANDOFF_V1;
export type HandoffToolPolicy = Pick<CodexRequestOptions, "toolChoice" | "parallelToolCalls">;
export interface HandoffCall {
  name: string;
  namespace?: string;
  arguments?: Record<string, unknown>;
  input?: string;
}
export interface HandoffReceipt {
  protocol: HandoffProtocol;
  /** v2 only: host-generated identity, never a model-supplied authority. */
  submission_id?: string;
  round_id: string;
  batch_id: string;
  call_ids: string[];
  execution_state: "not_executed";
  next_action: "yield_web_turn" | "end_web_response";
  sealed?: true;
}
export interface HandoffRoundState {
  round_id: string;
  round_state: "open" | "submitted" | "finished";
  sealed: boolean;
  next_action: "continue_current_round" | "end_web_response";
}
export type HandoffTerminal = { kind: "tools"; batchId: string } | { kind: "final"; answer: string };
/** Persist before exposing calls to Codex. Contains no tool input, result, token or private path. */
export interface HandoffDeliveryReceipt {
  protocol: HandoffProtocol;
  roundId: string;
  batchId: string;
  callIds: string[];
  digest: string;
  state: "delivery_prepared";
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
}

/** One Web inference round, not a task/session and not an executor. */
export class ToolBatchHandoff {
  readonly roundId = `round_${randomUUID()}`;
  private readonly tools: CodexTool[];
  private readonly policy: HandoffToolPolicy;
  private batch?: { submissionId: string; digest: string; requests: BrokerToolRequest[]; receipt: HandoffReceipt };
  private terminal?: HandoffTerminal;
  private physicallySettled = false;
  private deliveryRecorded = false;
  private cancelled = false;
  readonly protocol: HandoffProtocol;
  private readonly contractDigest: string;

  constructor(tools: readonly CodexTool[], policy: HandoffToolPolicy = {}, private readonly allowBrowserReply = false,
    options: { protocol?: HandoffProtocol; contract?: "native" | "safe" } = {}) {
    this.tools = structuredClone([...tools]);
    this.policy = structuredClone(policy);
    this.protocol = handoffProtocol(options.protocol);
    this.contractDigest = this.protocol === HANDOFF_V2 ? createHash("sha256").update(canonical(JSON.parse(JSON.stringify({
      tools: this.tools, policy: this.policy, contract: options.contract ?? "native",
    })))).digest("hex") : "";
  }

  get canFinishWebRound(): boolean { return !this.cancelled && this.terminal !== undefined; }
  /** Automatic browser owner may commit observed prose; never bypass an unsealed batch. */
  get canAcceptBrowserReply(): boolean {
    return this.allowBrowserReply && !this.cancelled && !this.batch && !this.terminal;
  }
  /** Read-only eligibility: preserve the original inventory and explicit tool policy. */
  get textContinuationDenial(): TextContinuationDenial | undefined {
    if (this.cancelled || this.terminal) return "terminal";
    if (this.batch) return "pending_batch";
    if (!this.allowBrowserReply) return "unsupported";
    try { validateDeclaredToolCallBatch(this.tools, this.policy, []); }
    catch { return "tool_required"; }
    return undefined;
  }
  get terminalIntent(): HandoffTerminal | undefined { return this.terminal && structuredClone(this.terminal); }
  get roundState(): HandoffRoundState {
    this.assertActive();
    return {
      round_id: this.roundId,
      round_state: this.terminal?.kind === "final" ? "finished" : this.batch ? "submitted" : "open",
      sealed: this.terminal !== undefined,
      // A legacy two-step submission still needs its yield before the Web response can end.
      next_action: this.canFinishWebRound ? "end_web_response" : "continue_current_round",
    };
  }
  get callControls() {
    return { tool_choice: modelToolChoice(this.policy.toolChoice, this.tools),
      parallel_tool_calls: this.policy.parallelToolCalls ?? true,
      max_calls_per_batch: this.policy.parallelToolCalls === false ? 1 : 32 };
  }

  submit(submissionId: string | undefined, calls: HandoffCall[]): HandoffReceipt {
    this.assertActive();
    if (this.protocol === HANDOFF_V2 ? submissionId !== undefined
      : typeof submissionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(submissionId)) {
      throw new Error(this.protocol === HANDOFF_V2 ? "v2 submission_id is generated by the host" : "Invalid handoff submission_id");
    }
    if (!Array.isArray(calls) || calls.length < 1 || calls.length > 32) throw new Error("Handoff requires 1 to 32 calls");
    const json = JSON.stringify(calls);
    if (Buffer.byteLength(json) > 8 * 1024 * 1024) throw new Error("Handoff batch exceeds 8 MiB");
    // Detach JSON wire data rather than retaining references supplied by the caller.
    const copy = JSON.parse(json) as HandoffCall[];
    // Gateway-generated structured JSON is already stable; raw freeform input remains
    // an exact string. Canonicalization is for identity, not executable payload repair.
    const digest = createHash("sha256").update(canonical(copy)).digest("hex");
    const identity = this.protocol === HANDOFF_V2
      ? `submission_${createHash("sha256").update(canonical({ protocol: this.protocol,
        roundId: this.roundId, contract: this.contractDigest, digest })).digest("hex")}` : submissionId!;
    if (this.batch) {
      if (this.batch.submissionId !== identity || this.batch.digest !== digest) {
        throw new Error("This Web round already has a different batch; do not submit another batch");
      }
      return structuredClone(this.batch.receipt);
    }
    if (this.terminal) throw new Error("Web round is already sealed");
    const available = new Map(this.tools.map(tool => [toolIdentityKey(tool.namespace, tool.name), tool]));
    const ajv = new Ajv({ strict: false, allErrors: false, coerceTypes: false, useDefaults: false, removeAdditional: false, validateFormats: false });
    const requests = copy.map(call => {
      if (!call || typeof call !== "object" || Array.isArray(call)
        || typeof call.name !== "string" || !call.name
        || (call.namespace !== undefined && (typeof call.namespace !== "string" || !call.namespace))
        || Object.keys(call).some(key => !["name", "namespace", "arguments", "input"].includes(key))) {
        throw new Error("Invalid handoff tool call");
      }
      const wireName = toolIdentityKey(call.namespace, call.name);
      const tool = available.get(wireName);
      if (!tool) throw new Error("Tool identity is not available in the active Codex request");
      const freeform = tool.freeform === true;
      if (freeform) {
        if (typeof call.input !== "string" || call.arguments !== undefined) throw new Error("Freeform tool requires input only");
      } else {
        if (call.input !== undefined || !call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
          throw new Error("Function tool requires arguments only");
        }
        // Codex remains authoritative (including custom formats). As in native tools, a
        // schema unsupported by this validator is forwarded unchanged, never repaired.
        let validate;
        try { validate = ajv.compile(tool.parameters); } catch { /* authoritative Codex validation */ }
        if (validate && !validate(call.arguments)) throw new Error("Tool arguments do not match the declared schema");
      }
      return { callId: `call_${randomUUID()}`, wireName, freeform,
        ...(freeform ? { input: call.input! } : { arguments: call.arguments! }) };
    });
    validateDeclaredToolCallBatch(this.tools, this.policy, requests);
    const receipt: HandoffReceipt = {
      protocol: this.protocol, round_id: this.roundId,
      ...(this.protocol === HANDOFF_V2 ? { submission_id: identity } : {}),
      batch_id: `batch_${randomUUID()}`, call_ids: requests.map(call => call.callId),
      execution_state: "not_executed", next_action: "yield_web_turn",
    };
    this.batch = { submissionId: identity, digest, requests, receipt };
    return structuredClone(receipt);
  }

  seal(batchId: string): HandoffTerminal {
    this.assertActive();
    if (!this.batch || this.batch.receipt.batch_id !== batchId) throw new Error("Unknown handoff batch_id");
    if (this.terminal?.kind === "final") throw new Error("Web round already has a final answer");
    this.terminal = { kind: "tools", batchId };
    return structuredClone(this.terminal);
  }

  finish(answer: string): HandoffTerminal {
    this.assertActive();
    if (this.batch) throw new Error("Cannot finish the task with a pending handoff batch");
    if (typeof answer !== "string" || !answer.trim()) throw chatGptResponseFailure("chatgpt_empty_response");
    // Complete final prose has no business length ceiling here. Transport/resource admission
    // belongs to the owning layers; never truncate the answer while sealing this round.
    validateDeclaredToolCallBatch(this.tools, this.policy, []);
    if (this.terminal && (this.terminal.kind !== "final" || this.terminal.answer !== answer)) throw new Error("Conflicting final answer");
    this.terminal = { kind: "final", answer };
    return structuredClone(this.terminal);
  }

  /** Owner only, AFTER completion fence and actual browser/helper cleanup have succeeded. */
  confirmPhysicalSettlement(): void {
    this.assertActive();
    if (!this.terminal) throw new Error("Web round has not yielded or finished");
    this.physicallySettled = true;
  }

  /** The owner must supply a durable, idempotent write; failure prevents any delivery. */
  takeForDelivery(persist: (receipt: HandoffDeliveryReceipt) => void): BrokerToolRequest[] {
    this.assertActive();
    if (!this.physicallySettled || this.terminal?.kind !== "tools" || !this.batch) throw new Error("Handoff is not physically settled");
    if (!this.deliveryRecorded) {
      const recorded: unknown = persist({ protocol: this.protocol, roundId: this.roundId,
        batchId: this.batch.receipt.batch_id, callIds: [...this.batch.receipt.call_ids], digest: this.batch.digest, state: "delivery_prepared" });
      if (recorded && typeof (recorded as { then?: unknown }).then === "function") throw new Error("Handoff receipt persistence must finish synchronously");
      this.deliveryRecorded = true;
    }
    return structuredClone(this.batch.requests);
  }

  cancel(): void { this.cancelled = true; }
  private assertActive(): void { if (this.cancelled) throw new Error("Handoff round is cancelled"); }
}
