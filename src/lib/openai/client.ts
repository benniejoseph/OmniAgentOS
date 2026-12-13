import OpenAI from "openai";
import { embedGeminiTexts } from "@/lib/google/ai";
import type { ResponseFormatTextJSONSchemaConfig } from "openai/resources/responses/responses";
import {
  AGENT_MODEL,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  geminiEmbeddingModel,
  hasGeminiKey,
  isGeminiOnlyDeployment,
  getOpenAIGatewayConfig,
  hasOpenAIKey,
} from "@/lib/config";
import { estimateModelCostUsd } from "@/lib/models/pricing";
import { openAIResponseUsage } from "@/lib/openai/usage";
import {
  attachModelProviderResponseReceipt,
  getModelProviderResponseReceipt,
  ModelProviderError,
  sumModelUsage,
  type ModelAttemptReceipt,
  type ModelProviderResponseReceipt,
  type ModelUsage,
} from "@/lib/models/types";
import {
  parseGrownModelConversation,
  renderUntrustedObservation,
  type ModelConversationItem,
  type ModelConversationSeedItem,
} from "@/lib/models/conversation";
import {
  renderModelComputerObservation,
  type ModelComputerObservation,
} from "@/lib/models/computer-observation";
import {
  openAIMaxOutputTokens,
  resolveModelReasoningEffort,
} from "@/lib/models/reasoning-effort";
import { promptCacheKeyForScope } from "@/lib/models/prompt-cache";
import { recordAiUsageSafely } from "@/lib/usage/ledger";
import type { AiUsageScope } from "@/lib/usage/types";

let client: OpenAI | null = null;
let readinessCache:
  | {
      checkedAt: number;
      result: OpenAIReadiness;
    }
  | undefined;

export type OpenAIReadiness = {
  configured: boolean;
  reachable: boolean;
  model: string;
  checkedAt: string;
  error?: string;
};

/**
 * A client for a request's key, or for the deployment's. The deployment's
 * goes through its egress gateway when there is one, and tells the gateway
 * which work each call belongs to, so the gateway's logs join the app's.
 */
export function getOpenAIClient(options: { apiKey?: string; correlationId?: string } = {}) {
  const requestApiKey = options.apiKey?.trim();
  if (requestApiKey) {
    return createOpenAIClient(requestApiKey, false);
  }
  if (!hasOpenAIKey()) {
    throw new Error("OPENAI_API_KEY is not configured.");
  }
  const correlationId = options.correlationId && GATEWAY_CORRELATION_ID.test(options.correlationId)
    ? options.correlationId
    : undefined;
  if (correlationId && getOpenAIGatewayConfig()) {
    return createOpenAIClient(process.env.OPENAI_API_KEY!, true, correlationId);
  }

  if (!client) {
    client = createOpenAIClient(process.env.OPENAI_API_KEY!, true);
  }

  return client;
}

/** The correlation ids the gateway logs; it ignores any other. */
const GATEWAY_CORRELATION_ID = /^[A-Za-z0-9:._-]{1,128}$/;

function createOpenAIClient(
  apiKey: string,
  useDeploymentGateway: boolean,
  correlationId?: string,
) {
  const gateway = useDeploymentGateway ? getOpenAIGatewayConfig() : undefined;
  const scopedClient = new OpenAI({
    apiKey,
    ...(gateway
      ? {
          baseURL: gateway.baseURL,
          defaultHeaders: {
            "x-asael-gateway-token": gateway.token,
            ...(correlationId ? { "x-omni-correlation-id": correlationId } : {}),
          },
        }
      : {}),
  });
  const createResponse = scopedClient.responses.create.bind(scopedClient.responses);
  scopedClient.responses.create = ((body, options) =>
    createResponse({ ...body, store: false }, options)) as typeof scopedClient.responses.create;
  return scopedClient;
}

export async function getOpenAIReadiness(
  options: { timeoutMs?: number; maxAgeMs?: number } = {},
): Promise<OpenAIReadiness> {
  const now = Date.now();
  const maxAgeMs = options.maxAgeMs ?? 60_000;
  if (readinessCache && now - readinessCache.checkedAt < maxAgeMs) {
    return readinessCache.result;
  }
  const checkedAt = new Date(now).toISOString();
  if (!hasOpenAIKey()) {
    return {
      configured: false,
      reachable: false,
      model: AGENT_MODEL,
      checkedAt,
      error: "OPENAI_API_KEY is not configured.",
    };
  }

  const controller = new AbortController();
  const timeoutMs = Math.min(
    Math.max(options.timeoutMs ?? 5_000, 1_000),
    15_000,
  );
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let result: OpenAIReadiness;
  try {
    const timeoutError = new Error("OpenAI readiness probe timed out.");
    timeoutError.name = "AbortError";
    await Promise.race([
      getOpenAIClient().models.retrieve(AGENT_MODEL, {
        signal: controller.signal,
        maxRetries: 0,
        timeout: timeoutMs,
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(timeoutError);
        }, timeoutMs);
      }),
    ]);
    result = {
      configured: true,
      reachable: true,
      model: AGENT_MODEL,
      checkedAt,
    };
  } catch (error) {
    result = {
      configured: true,
      reachable: false,
      model: AGENT_MODEL,
      checkedAt,
      error: error instanceof Error
        ? error.name === "AbortError"
          ? "OpenAI readiness probe timed out."
          : error.message.slice(0, 500)
        : "OpenAI readiness probe failed.",
    };
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
  readinessCache = { checkedAt: now, result };
  return result;
}

export async function embedTexts(
  input: string[],
  abortSignal?: AbortSignal,
  usageScope?: AiUsageScope,
  beforeProvider?: () => Promise<void>,
) {
  const result = beforeProvider ? await embedTextsWithRuntime(input, abortSignal, usageScope, beforeProvider)
    : await embedTextsWithRuntime(input, abortSignal, usageScope);
  return result?.vectors || null;
}

export async function embedTextsWithRuntime(
  input: string[],
  abortSignal?: AbortSignal,
  usageScope?: AiUsageScope,
  beforeProvider?: () => Promise<void>,
) {
  if (input.length === 0) {
    return null;
  }

  const { resolveSpecializedRuntime } = await import(
    "@/lib/settings/specialized-runtime"
  );
  const runtimeModel = await resolveSpecializedRuntime({
    tenantId: usageScope?.tenantId,
    actorId: usageScope?.actorId,
    scope: "embeddings",
    requiredCapability: "embeddings",
    ...(isGeminiOnlyDeployment()
      ? {
          deploymentProvider: "google" as const,
          deploymentModel: geminiEmbeddingModel(),
          deploymentConfigured: hasGeminiKey(),
        }
      : { deploymentModel: EMBEDDING_MODEL, deploymentConfigured: hasOpenAIKey() }),
  });
  if (!runtimeModel.configured) return null;
  const meteredUsageScope = usageScope
    ? { ...usageScope, ...runtimeModel.usageReceipt }
    : undefined;

  const startedAt = Date.now();
  let dispatched = false;
  const provider = runtimeModel.provider === "google" ? "google" as const : "openai" as const;
  try {
    if (provider === "google") {
      const vectors = await runtimeModel.withApiKey(async (apiKey) => {
        await beforeProvider?.(); abortSignal?.throwIfAborted(); dispatched = true;
        return embedGeminiTexts({ input, model: runtimeModel.model, dimensions: EMBEDDING_DIMENSIONS, abortSignal, apiKey });
      });
      if (meteredUsageScope) {
        await recordAiUsageSafely({
          ...meteredUsageScope,
          status: "completed",
          provider,
          model: runtimeModel.model,
          usage: {},
          providerCallCount: 1,
          attemptCount: 1,
          failedAttemptCount: 0,
          latencyMs: Date.now() - startedAt,
        });
      }
      return { vectors, provider, model: runtimeModel.model, dimensions: vectors[0]?.length || EMBEDDING_DIMENSIONS };
    }
    const response = await runtimeModel.withApiKey(async (apiKey) => {
      await beforeProvider?.(); abortSignal?.throwIfAborted(); dispatched = true;
      return getOpenAIClient({ apiKey, correlationId: usageScope?.correlationId }).embeddings.create(
        {
          model: runtimeModel.model,
          input,
          ...(runtimeModel.model.startsWith("text-embedding-3")
            ? { dimensions: EMBEDDING_DIMENSIONS }
            : {}),
        },
        { signal: abortSignal,...(beforeProvider ? { maxRetries: 0 } : {}) },
      ); }
    );
    if (meteredUsageScope) {
      const inputTokens = finiteToken(response.usage?.prompt_tokens);
      await recordAiUsageSafely({
        ...meteredUsageScope,
        status: "completed",
        provider: "openai",
        model: runtimeModel.model,
        usage: {
          inputTokens,
          totalTokens: finiteToken(response.usage?.total_tokens) || inputTokens,
        },
        providerCallCount: 1,
        attemptCount: 1,
        failedAttemptCount: 0,
        latencyMs: Date.now() - startedAt,
        estimatedCostUsd: estimateModelCostUsd("openai", runtimeModel.model, {
          inputTokens,
          outputTokens: 0,
          cachedInputTokens: 0,
          totalTokens: finiteToken(response.usage?.total_tokens) || inputTokens,
        }),
      });
    }
    const vectors = response.data.map((item) => item.embedding);
    return {
      vectors,
      provider: "openai" as const,
      model: runtimeModel.model,
      dimensions: vectors[0]?.length || EMBEDDING_DIMENSIONS,
    };
  } catch (error) {
    if (beforeProvider && !dispatched) throw error;
    if (meteredUsageScope) {
      await recordAiUsageSafely({
        ...meteredUsageScope,
        status: "failed",
        provider,
        model: runtimeModel.model,
        usage: {},
        providerCallCount: 1,
        attemptCount: 1,
        failedAttemptCount: 1,
        latencyMs: Date.now() - startedAt,
        failureKind: abortSignal?.aborted ? "abort" : "provider_error",
        retryable: !abortSignal?.aborted,
      });
    }
    throw error;
  }
}

export type ResponseFunctionTool = {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict: false;
};

export type ResponseFunctionCall = {
  callId: string;
  name: string;
  argumentsJson: string;
};

export type ResponseFunctionCallItem = {
  type: "function_call";
  id: string;
  call_id: string;
  name: string;
  arguments: string;
};

/**
 * A reasoning item a response returned, kept as the encrypted content the API
 * reads on the next turn. Its summary and any readable reasoning are dropped,
 * so a run never stores the model's private reasoning.
 */
export type ResponseReasoningItem = {
  type: "reasoning";
  id: string;
  summary: [];
  encrypted_content: string;
};

/** An assistant message a response returned, with the phase it gave it. */
export type ResponseOutputMessageItem = {
  type: "message";
  id: string;
  role: "assistant";
  status: "completed";
  content: Array<{ type: "output_text"; text: string; annotations: [] }>;
  phase?: "commentary" | "final_answer";
};

export type ConversationItem =
  | ModelConversationSeedItem
  | ResponseReasoningItem
  | ResponseOutputMessageItem
  | ResponseFunctionCallItem
  | { type: "function_call_output"; call_id: string; output: string }
  | {
      type: "ephemeral_computer_function_output";
      call_id: string;
      output: string;
      observation: ModelComputerObservation;
    };

export type ResponseTurnInput = string | ConversationItem[];

/**
 * Streams one model turn. Text deltas flow through onDelta. The turn's output
 * items, its encrypted reasoning, assistant messages and function calls in
 * output order, are returned so the caller can build a full conversation
 * array for the next turn (ZDR-safe, no previous_response_id).
 */
export async function streamResponseTurn({
  instructions,
  input,
  tools,
  toolChoice,
  parallelToolCalls,
  onDelta,
  abortSignal,
  reasoningEffort,
  serviceTier,
  maxOutputTokens,
  model,
  fallbackModel,
  apiKey,
  usageScope,
  usageRecordId,
  promptCacheKey,
  keepTruncatedAnswer,
  maxAttempts,
}: {
  instructions?: string;
  input: ResponseTurnInput;
  tools?: ResponseFunctionTool[];
  /** "none" keeps the tools declared but asks for a reply without a call. */
  toolChoice?: "auto" | "none";
  /** false asks for at most one tool call in the reply. */
  parallelToolCalls?: boolean;
  onDelta: (text: string) => void | Promise<void>;
  abortSignal?: AbortSignal;
  reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** Internal request pin for callers admitted against Standard pricing. */
  serviceTier?: "default";
  maxOutputTokens?: number;
  model: string;
  fallbackModel?: string;
  /** Server-only request credential. Never persist or include in receipts. */
  apiKey?: string;
  /** Optional provider-bound metering scope for calls that are not metered by the gateway. */
  usageScope?: AiUsageScope;
  /** Stable receipt id lets a later run-event fallback converge without double counting. */
  usageRecordId?: string;
  /** Opaque provider cache bucket. Tenant, actor, and content must never appear here. */
  promptCacheKey?: string;
  /**
   * Returns a reply the output limit cut off as truncated, instead of
   * failing, once it holds answer text and started no tool call.
   */
  keepTruncatedAnswer?: boolean;
  /** Internal bounded calls disable SDK retries; only this explicit fallback may retry. */
  maxAttempts?: number;
}): Promise<{
  responseId: string;
  functionCalls: ResponseFunctionCall[];
  /** What to send back after the turn's input, before any tool results. */
  outputItems: ConversationItem[];
  text: string;
  model: string;
  fallbackUsed: boolean;
  latencyMs: number;
  usage: ModelUsage;
  estimatedCostUsd?: number;
  attempts: ModelAttemptReceipt[];
  usageReceiptRecorded: boolean;
  usageReceiptId?: string;
  /** The answer stopped at the output limit. */
  truncated?: true;
}> {
  if (maxAttempts !== undefined && maxAttempts !== 1 && maxAttempts !== 2) {
    throw new Error("A bounded OpenAI turn requires one or two explicit attempts.");
  }
  if (maxAttempts === 1) fallbackModel = undefined;
  const startedAt = Date.now();
  let activeModel = model;
  let fallbackUsed = false;
  let emittedOutput = false;
  let attemptStartedAt = startedAt;
  const failedAttempts: ModelAttemptReceipt[] = [];
  let stream: Awaited<ReturnType<ReturnType<typeof getOpenAIClient>["responses"]["create"]>>;
  try {
    stream = await createTurnStream(activeModel);
  } catch (error) {
    addFailedAttempt(error);
    if (!fallbackModel || fallbackModel === activeModel) {
      throw attachResponseTurnAttempts(error, failedAttempts);
    }
    activeModel = fallbackModel;
    fallbackUsed = true;
    attemptStartedAt = Date.now();
    try {
      stream = await createTurnStream(activeModel);
    } catch (fallbackError) {
      addFailedAttempt(fallbackError);
      throw attachResponseTurnAttempts(fallbackError, failedAttempts);
    }
  }

  function createTurnStream(selectedModel: string) {
    const scopedPromptCacheKey = promptCacheKey ||
      promptCacheKeyForScope(usageScope);
    const effectiveReasoningEffort = resolveModelReasoningEffort(
      "openai",
      selectedModel,
      reasoningEffort,
    );
    return getOpenAIClient({ apiKey, correlationId: usageScope?.correlationId }).responses.create(
    {
      model: selectedModel,
      ...(serviceTier === "default" ? { service_tier: "default" as const } : {}),
      ...(instructions ? { instructions } : {}),
      input: openAIResponseInput(input) as never,
      ...(tools && tools.length ? { tools: tools as never } : {}),
      ...(tools?.length && toolChoice === "none"
        ? { tool_choice: "none" as const }
        : {}),
      ...(tools?.length && parallelToolCalls === false
        ? { parallel_tool_calls: false }
        : {}),
      ...(effectiveReasoningEffort
        ? { reasoning: { effort: effectiveReasoningEffort } }
        : {}),
      ...(maxOutputTokens
        ? {
            max_output_tokens: openAIMaxOutputTokens(
              maxOutputTokens,
              effectiveReasoningEffort,
            ),
          }
        : {}),
      stream: true,
      store: false,
      ...(scopedPromptCacheKey
        ? { prompt_cache_key: scopedPromptCacheKey }
        : {}),
    },
    { signal: abortSignal, ...(maxAttempts !== undefined ? { maxRetries: 0 } : {}) },
  );
  }

  function addFailedAttempt(error: unknown) {
    const aborted = Boolean(abortSignal?.aborted) ||
      (error instanceof Error && error.name === "AbortError");
    const providerFailure = error instanceof ModelProviderError ? error : undefined;
    const responseReceipt = getModelProviderResponseReceipt(error);
    failedAttempts.push({
      provider: "openai",
      model: responseReceipt?.model || activeModel,
      status: "failed",
      latencyMs: responseReceipt?.latencyMs ??
        Math.max(0, Date.now() - attemptStartedAt),
      ...(responseReceipt?.usage ? { usage: responseReceipt.usage } : {}),
      ...(responseReceipt?.estimatedCostUsd !== undefined
        ? { estimatedCostUsd: responseReceipt.estimatedCostUsd }
        : {}),
      ...(responseReceipt?.providerRequestId
        ? { providerRequestId: responseReceipt.providerRequestId }
        : {}),
      ...(aborted
        ? { failureKind: "abort" as const, retryable: false }
        : providerFailure
          ? {
              failureKind: providerFailure.kind,
              retryable: providerFailure.retryable,
            }
          : {}),
    });
  }

  let responseId = "";
  let text = "";
  const callsByItemId = new Map<string, { itemId: string; callId: string; name: string; argumentsJson: string; outputIndex: number }>();
  // Reasoning and assistant messages as they finished, by output index.
  const finishedItems = new Map<number, ResponseReasoningItem | ResponseOutputMessageItem>();
  let usage: ModelUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };
  let usageObserved = false;
  let terminalSeen = false;
  let terminalFailure: ModelProviderError | undefined;
  let truncated = false;
  const billableFailureReceipts: ModelProviderResponseReceipt[] = [];

  async function consumeStreamEvent(rawEvent: Record<string, unknown>) {
    const eventType = String(rawEvent.type || "");
    const response = rawEvent.response as {
      id?: string;
      usage?: Record<string, unknown>;
      incomplete_details?: { reason?: string };
    } | undefined;

    if (
      eventType === "response.created" ||
      eventType === "response.completed" ||
      eventType === "response.failed" ||
      eventType === "response.incomplete"
    ) {
      responseId = response?.id || responseId;
    }
    if (
      (eventType === "response.completed" ||
        eventType === "response.failed" ||
        eventType === "response.incomplete") &&
      response?.usage
    ) {
      usage = openAIResponseUsage(response.usage);
      usageObserved = true;
    }
    if (eventType === "response.completed") terminalSeen = true;
    if (eventType === "response.failed") {
      terminalSeen = true;
      terminalFailure = new ModelProviderError(
        "OpenAI could not complete the response.",
        "openai",
        "unavailable",
        true,
      );
    }
    if (eventType === "response.incomplete") {
      terminalSeen = true;
      const reason = response?.incomplete_details?.reason || "";
      if (
        keepTruncatedAnswer &&
        reason === "max_output_tokens" &&
        text.trim() &&
        !callsByItemId.size
      ) {
        truncated = true;
      } else {
        terminalFailure = openAIIncompleteResponseError(reason);
      }
      if (reason === "content_filter") emittedOutput = true;
    }
    if (eventType.startsWith("response.refusal.")) {
      emittedOutput = true;
      terminalFailure = new ModelProviderError(
        "OpenAI refused the request.",
        "openai",
        "safety",
        false,
      );
    }

    if (eventType === "response.output_text.delta" && typeof rawEvent.delta === "string" && rawEvent.delta) {
      text += rawEvent.delta;
      emittedOutput = true;
      await onDelta(rawEvent.delta);
    }

    if (eventType === "response.output_item.added") {
      const item = rawEvent.item as
        | { id?: string; type?: string; call_id?: string; name?: string; arguments?: string }
        | undefined;
      if (item?.type === "function_call" && item.id) {
        emittedOutput = true;
        callsByItemId.set(item.id, {
          itemId: item.id,
          callId: item.call_id || item.id,
          name: item.name || "",
          argumentsJson: item.arguments || "",
          outputIndex: outputIndexOf(rawEvent),
        });
      }
    }

    if (eventType === "response.output_item.done") {
      const item = replayableOutputItem(rawEvent.item);
      if (item) finishedItems.set(outputIndexOf(rawEvent), item);
    }

    if (eventType === "response.function_call_arguments.done") {
      const itemId = typeof rawEvent.item_id === "string" ? rawEvent.item_id : "";
      const call = callsByItemId.get(itemId);
      if (call && typeof rawEvent.arguments === "string") {
        call.argumentsJson = rawEvent.arguments;
      }
    }
  }

  function currentResponseFailure(error: unknown) {
    return attachModelProviderResponseReceipt(error, {
      ...(usageObserved ? { usage } : {}),
      latencyMs: Date.now() - attemptStartedAt,
      model: activeModel,
      estimatedCostUsd: usageObserved
        ? estimateModelCostUsd("openai", activeModel, usage)
        : undefined,
      providerRequestId: responseId,
    });
  }

  try {
    for await (const rawEvent of stream as AsyncIterable<Record<string, unknown>>) {
      await consumeStreamEvent(rawEvent);
    }
    if (!terminalSeen) {
      throw currentResponseFailure(
        new ModelProviderError(
          "OpenAI ended the stream without a terminal response.",
          "openai",
          "unavailable",
          true,
        ),
      );
    }
    if (terminalFailure) throw currentResponseFailure(terminalFailure);
  } catch (error) {
    const meteredError = getModelProviderResponseReceipt(error)
      ? error
      : currentResponseFailure(error);
    addFailedAttempt(meteredError);
    const failedReceipt = getModelProviderResponseReceipt(meteredError);
    if (emittedOutput || fallbackUsed || !fallbackModel || fallbackModel === activeModel) {
      throw attachResponseTurnAttempts(meteredError, failedAttempts);
    }
    if (failedReceipt?.usage) billableFailureReceipts.push(failedReceipt);
    activeModel = fallbackModel;
    fallbackUsed = true;
    attemptStartedAt = Date.now();
    responseId = "";
    usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };
    usageObserved = false;
    terminalSeen = false;
    terminalFailure = undefined;
    // Reasoning from the failed response is not the fallback model's.
    finishedItems.clear();
    try {
      stream = await createTurnStream(activeModel);
      for await (const rawEvent of stream as AsyncIterable<Record<string, unknown>>) {
        await consumeStreamEvent(rawEvent);
      }
      if (!terminalSeen) {
        throw currentResponseFailure(
          new ModelProviderError(
            "OpenAI ended the fallback stream without a terminal response.",
            "openai",
            "unavailable",
            true,
          ),
        );
      }
      if (terminalFailure) throw currentResponseFailure(terminalFailure);
    } catch (fallbackError) {
      const meteredFallbackError = getModelProviderResponseReceipt(fallbackError)
        ? fallbackError
        : currentResponseFailure(fallbackError);
      addFailedAttempt(meteredFallbackError);
      const fallbackReceipt = getModelProviderResponseReceipt(meteredFallbackError);
      const billedReceipts = [
        ...billableFailureReceipts,
        ...(fallbackReceipt ? [fallbackReceipt] : []),
      ];
      const combinedError = billedReceipts.length
        ? attachModelProviderResponseReceipt(meteredFallbackError, {
            usage: sumModelUsage(billedReceipts.map((receipt) => receipt.usage)),
            latencyMs: Date.now() - startedAt,
            model: fallbackReceipt?.model || activeModel,
            estimatedCostUsd: sumKnownModelCost(billedReceipts),
            providerRequestId: fallbackReceipt?.providerRequestId,
          })
        : meteredFallbackError;
      throw attachResponseTurnAttempts(combinedError, failedAttempts);
    }
  }

  const calls = [...callsByItemId.values()];
  const activeEstimatedCostUsd = estimateModelCostUsd("openai", activeModel, usage);
  const turnLatencyMs = Date.now() - startedAt;
  const completedReceipt: ModelProviderResponseReceipt = {
    usage,
    latencyMs: Math.max(0, Date.now() - attemptStartedAt),
    model: activeModel,
    estimatedCostUsd: activeEstimatedCostUsd,
    providerRequestId: responseId,
  };
  const billedReceipts = [...billableFailureReceipts, completedReceipt];
  const attempts: ModelAttemptReceipt[] = [
    ...failedAttempts,
    {
      provider: "openai",
      model: activeModel,
      status: "completed",
      latencyMs: completedReceipt.latencyMs,
      usage,
      estimatedCostUsd: activeEstimatedCostUsd,
      ...(responseId ? { providerRequestId: responseId } : {}),
    },
  ];
  const totalUsage = sumModelUsage(billedReceipts.map((receipt) => receipt.usage));
  const estimatedCostUsd = sumKnownModelCost(billedReceipts);
  const usageReceiptRecorded = usageScope
    ? Boolean(await recordAiUsageSafely({
        ...usageScope,
        ...(usageRecordId ? { id: usageRecordId } : {}),
        status: "completed",
        provider: "openai",
        model: activeModel,
        usage: totalUsage,
        providerCallCount: attempts.length,
        attemptCount: attempts.length,
        failedAttemptCount: failedAttempts.length,
        callReceipts: attempts.map((attempt) => ({
          provider: attempt.provider,
          model: attempt.model,
          status: attempt.status,
          usage: attempt.usage || {},
          latencyMs: attempt.latencyMs,
          estimatedCostUsd: attempt.estimatedCostUsd,
          providerRequestId: attempt.providerRequestId,
          failureKind: attempt.failureKind,
          retryable: attempt.retryable,
        })),
        latencyMs: turnLatencyMs,
        estimatedCostUsd,
        providerRequestId: responseId,
      }))
    : false;
  return {
    responseId,
    text,
    functionCalls: calls.map((call) => ({
      callId: call.callId,
      name: call.name,
      argumentsJson: call.argumentsJson,
    })),
    outputItems: turnOutputItems(finishedItems, calls, text),
    model: activeModel,
    fallbackUsed,
    latencyMs: turnLatencyMs,
    usage: totalUsage,
    estimatedCostUsd,
    attempts,
    usageReceiptRecorded,
    ...(usageRecordId ? { usageReceiptId: usageRecordId } : {}),
    ...(truncated ? { truncated: true as const } : {}),
  };
}

/** Where an item stands in a response's output. An event without one sorts last. */
function outputIndexOf(event: Record<string, unknown>) {
  return typeof event.output_index === "number"
    ? event.output_index
    : Number.MAX_SAFE_INTEGER;
}

/**
 * What the next turn needs of a finished reasoning item or assistant message.
 * Reasoning without encrypted content cannot be sent back when responses are
 * not stored, so it is dropped.
 */
function replayableOutputItem(
  value: unknown,
): ResponseReasoningItem | ResponseOutputMessageItem | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as {
    type?: unknown;
    id?: unknown;
    phase?: unknown;
    encrypted_content?: unknown;
    content?: unknown;
  };
  if (typeof item.id !== "string" || !item.id) return undefined;
  if (item.type === "reasoning") {
    return typeof item.encrypted_content === "string" && item.encrypted_content
      ? {
          type: "reasoning",
          id: item.id,
          summary: [],
          encrypted_content: item.encrypted_content,
        }
      : undefined;
  }
  if (item.type !== "message" || !Array.isArray(item.content)) return undefined;
  const content = item.content.flatMap((part: unknown) => {
    const candidate = part as { type?: unknown; text?: unknown } | null;
    return candidate?.type === "output_text" && typeof candidate.text === "string"
      ? [{ type: "output_text" as const, text: candidate.text, annotations: [] as [] }]
      : [];
  });
  if (!content.length) return undefined;
  return {
    type: "message",
    id: item.id,
    role: "assistant",
    status: "completed",
    content,
    ...(item.phase === "commentary" || item.phase === "final_answer"
      ? { phase: item.phase }
      : {}),
  };
}

/**
 * The items to send back after a turn: its reasoning, assistant messages and
 * function calls in output order. Text a stream sent without its message item
 * goes back as a plain assistant message before the calls.
 */
function turnOutputItems(
  finished: ReadonlyMap<number, ResponseReasoningItem | ResponseOutputMessageItem>,
  calls: ReadonlyArray<{
    itemId: string;
    callId: string;
    name: string;
    argumentsJson: string;
    outputIndex: number;
  }>,
  text: string,
): ConversationItem[] {
  const indexed: Array<{ outputIndex: number; item: ConversationItem }> = [
    ...[...finished].map(([outputIndex, item]) => ({ outputIndex, item })),
    ...calls.map((call) => ({
      outputIndex: call.outputIndex,
      item: {
        type: "function_call" as const,
        id: call.itemId,
        call_id: call.callId,
        name: call.name,
        arguments: call.argumentsJson,
      },
    })),
  ];
  const ordered = indexed
    .sort((a, b) => a.outputIndex - b.outputIndex)
    .map(({ item }) => item);
  if (!text || ordered.some((item) => item.type === "message")) return ordered;
  const firstCall = ordered.findIndex((item) => item.type === "function_call");
  const at = firstCall < 0 ? ordered.length : firstCall;
  return [
    ...ordered.slice(0, at),
    { type: "message", role: "assistant", content: text },
    ...ordered.slice(at),
  ];
}

export function openAIResponseInput(input: ResponseTurnInput) {
  if (typeof input === "string") return input;
  return input.map((item) => {
    if (item.type === "message") {
      // A message the model returned goes back as it came, with its phase.
      return "id" in item ? item : { role: item.role, content: item.content };
    }
    if (item.type === "observation") {
      return {
        role: "user" as const,
        content: renderUntrustedObservation(item),
      };
    }
    if (item.type === "ephemeral_computer_function_output") {
      const screenshot = item.observation.screenshot;
      return {
        type: "function_call_output" as const,
        call_id: item.call_id,
        output: [
          { type: "input_text" as const, text: item.output },
          {
            type: "input_text" as const,
            text: renderModelComputerObservation(item.observation),
          },
          ...(screenshot
            ? [{
                type: "input_image" as const,
                detail: "high" as const,
                image_url: `data:${screenshot.mimeType};base64,${screenshot.dataBase64}`,
              }]
            : []),
        ],
      };
    }
    return item;
  });
}

export function canonicalConversationFromOpenAIItems(
  items: readonly ConversationItem[],
) {
  const callNames = new Map<string, string>();
  const conversation: ModelConversationItem[] = [];
  for (const item of items) {
    if (item.type === "reasoning") {
      // Encrypted reasoning only OpenAI can read has no provider-neutral form.
      continue;
    } else if (item.type === "message" && "id" in item) {
      const content = item.content.map((part) => part.text).join("");
      const previous = conversation.at(-1);
      if (!content) continue;
      // One turn's messages read as one reply, as its streamed text did.
      if (previous?.type === "message" && previous.role === "assistant") {
        conversation[conversation.length - 1] = {
          ...previous,
          content: previous.content + content,
        };
      } else {
        conversation.push({ type: "message", role: "assistant", content });
      }
    } else if (item.type === "message" || item.type === "observation") {
      conversation.push(item);
    } else if (item.type === "function_call") {
      callNames.set(item.call_id, item.name);
      conversation.push({
        type: "tool_call",
        callId: item.call_id,
        name: item.name,
        argumentsJson: item.arguments,
      });
    } else if (item.type === "function_call_output") {
      conversation.push({
        type: "tool_result",
        callId: item.call_id,
        name: callNames.get(item.call_id) || "unknown_tool",
        content: item.output.slice(0, 8_000),
      });
    } else {
      conversation.push({
        type: "tool_result",
        callId: item.call_id,
        name: callNames.get(item.call_id) || "unknown_tool",
        content: item.output.slice(0, 8_000),
      });
    }
  }
  return parseGrownModelConversation(conversation);
}

function attachResponseTurnAttempts(
  error: unknown,
  attempts: ModelAttemptReceipt[],
) {
  const target = error instanceof Error
    ? error
    : new Error("OpenAI response turn failed.", { cause: error });
  try {
    Object.defineProperty(target, "attempts", {
      value: [...attempts],
      enumerable: false,
      configurable: true,
    });
    return target;
  } catch {
    const wrapped = new Error(target.message, { cause: target });
    Object.defineProperty(wrapped, "attempts", {
      value: [...attempts],
      enumerable: false,
      configurable: false,
    });
    const responseReceipt = getModelProviderResponseReceipt(target);
    return responseReceipt
      ? attachModelProviderResponseReceipt(wrapped, responseReceipt)
      : wrapped;
  }
}

function sumKnownModelCost(
  receipts: readonly ModelProviderResponseReceipt[],
) {
  if (
    !receipts.length ||
    receipts.some((receipt) => receipt.estimatedCostUsd === undefined)
  ) {
    return undefined;
  }
  return Math.round(
    receipts.reduce(
      (total, receipt) => total + (receipt.estimatedCostUsd || 0),
      0,
    ) * 1_000_000,
  ) / 1_000_000;
}

function finiteToken(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : 0;
}

export async function createStructuredResponse({
  instructions,
  input,
  schema,
  name,
  abortSignal,
  reasoningEffort,
  maxOutputTokens,
  model,
  apiKey,
  usageScope,
}: {
  instructions: string;
  input: string;
  schema: ResponseFormatTextJSONSchemaConfig["schema"];
  name: string;
  abortSignal?: AbortSignal;
  reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  maxOutputTokens?: number;
  model: string;
  apiKey?: string;
  usageScope?: AiUsageScope;
}) {
  return (await createStructuredResponseWithMetrics({
    instructions,
    input,
    schema,
    name,
    abortSignal,
    reasoningEffort,
    maxOutputTokens,
    model,
    apiKey,
    usageScope,
  })).text;
}

export async function createStructuredResponseWithMetrics({
  instructions,
  input,
  schema,
  name,
  abortSignal,
  reasoningEffort,
  maxOutputTokens,
  model,
  apiKey,
  usageScope,
  correlationId,
}: {
  instructions: string;
  input: string;
  schema: ResponseFormatTextJSONSchemaConfig["schema"];
  name: string;
  abortSignal?: AbortSignal;
  reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  maxOutputTokens?: number;
  model: string;
  /** Server-only request credential. Never persist or include in receipts. */
  apiKey?: string;
  usageScope?: AiUsageScope;
  /** Transport attribution when the caller owns usage recording. */
  correlationId?: string;
}) {
  const startedAt = Date.now();
  const effectiveReasoningEffort = resolveModelReasoningEffort(
    "openai",
    model,
    reasoningEffort,
  );
  try {
    const response = await getOpenAIClient({
      apiKey,
      correlationId: correlationId || usageScope?.correlationId,
    }).responses.create(
      {
        model,
        instructions,
        input,
        text: {
          format: {
            type: "json_schema",
            name,
            strict: true,
            schema,
          },
        },
        ...(effectiveReasoningEffort
          ? { reasoning: { effort: effectiveReasoningEffort } }
          : {}),
        ...(maxOutputTokens
          ? {
              max_output_tokens: openAIMaxOutputTokens(
                Math.min(Math.max(maxOutputTokens, 64), 16_000),
                effectiveReasoningEffort,
              ),
            }
          : {}),
        store: false,
      },
      { signal: abortSignal },
    );

    const usage = openAIResponseUsage(response.usage);
    const estimatedCostUsd = estimateModelCostUsd("openai", model, usage);
    const responseFailure = classifyOpenAITerminalResponse(response);
    if (responseFailure || !response.output_text?.trim()) {
      throw attachModelProviderResponseReceipt(
        responseFailure || new ModelProviderError(
          "OpenAI returned no structured output.",
          "openai",
          "unknown",
          false,
        ),
        {
          usage,
          latencyMs: Date.now() - startedAt,
          model,
          estimatedCostUsd,
          providerRequestId: response.id,
        },
      );
    }
    if (usageScope) {
      await recordAiUsageSafely({
        ...usageScope,
        status: "completed",
        provider: "openai",
        model,
        usage,
        providerCallCount: 1,
        attemptCount: 1,
        failedAttemptCount: 0,
        latencyMs: Date.now() - startedAt,
        estimatedCostUsd,
        providerRequestId: response.id,
      });
    }
    return {
      text: response.output_text,
      responseId: response.id,
      model,
      usage,
      latencyMs: Date.now() - startedAt,
      estimatedCostUsd,
    };
  } catch (error) {
    const responseReceipt = getModelProviderResponseReceipt(error);
    const providerFailure = error instanceof ModelProviderError ? error : undefined;
    if (usageScope) {
      await recordAiUsageSafely({
        ...usageScope,
        status: "failed",
        provider: "openai",
        model: responseReceipt?.model || model,
        usage: responseReceipt?.usage || {},
        providerCallCount: 1,
        attemptCount: 1,
        failedAttemptCount: 1,
        latencyMs: Date.now() - startedAt,
        estimatedCostUsd: responseReceipt?.estimatedCostUsd,
        providerRequestId: responseReceipt?.providerRequestId,
        failureKind: abortSignal?.aborted
          ? "abort"
          : providerFailure?.kind || "provider_error",
        retryable: abortSignal?.aborted
          ? false
          : providerFailure?.retryable ?? true,
      });
    }
    throw error;
  }
}

export function classifyOpenAITerminalResponse(response: unknown) {
  const value = response && typeof response === "object"
    ? response as Record<string, unknown>
    : {};
  const status = String(value.status || "");
  const output = Array.isArray(value.output) ? value.output : [];
  const refused = output.some((item) => {
    if (!item || typeof item !== "object") return false;
    const content = (item as Record<string, unknown>).content;
    return Array.isArray(content) && content.some((part) =>
      Boolean(
        part &&
        typeof part === "object" &&
        (part as Record<string, unknown>).type === "refusal",
      )
    );
  });
  if (refused) {
    return new ModelProviderError(
      "OpenAI refused the request.",
      "openai",
      "safety",
      false,
    );
  }
  if (status === "failed") {
    return new ModelProviderError(
      "OpenAI could not complete the response.",
      "openai",
      "unavailable",
      true,
    );
  }
  if (status === "incomplete") {
    const details = value.incomplete_details && typeof value.incomplete_details === "object"
      ? value.incomplete_details as Record<string, unknown>
      : {};
    return openAIIncompleteResponseError(details.reason);
  }
  if (status && status !== "completed") {
    return new ModelProviderError(
      `OpenAI response ended with status ${status}.`,
      "openai",
      status === "cancelled" ? "abort" : "unavailable",
      status !== "cancelled",
    );
  }
  return undefined;
}

function openAIIncompleteResponseError(reason: unknown) {
  if (reason === "content_filter") {
    return new ModelProviderError(
      "OpenAI blocked the response for safety.",
      "openai",
      "safety",
      false,
    );
  }
  return new ModelProviderError(
    reason === "max_output_tokens"
      ? "OpenAI reached the response token limit. Narrow the request or split it into smaller steps."
      : "OpenAI returned an incomplete response.",
    "openai",
    "unknown",
    false,
  );
}
