import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { embedMany, generateText, Output, streamText } from "ai";
import type { z } from "zod";
import {
  defaultModel,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  MODELS,
  type ModelId,
} from "@/lib/ai/models";
import type { TraceParent } from "@/lib/ai/langfuse";
import { costUsd } from "@/lib/ai/pricing";

// Every model call in the app goes through this file, so each one is logged
// with its tokens, cost and how long it took. The log goes to the terminal
// running the app, as a line starting "[ai_calls]".
// Module 5: a call made inside a Langfuse trace (info.trace) is also recorded
// there as a "generation", with its model, tokens, cost and time, and each
// tool the model ran is recorded as a "tool" step.

export class AiNotConfiguredError extends Error {
  constructor() {
    super(
      "Set up AI to use this feature: add GOOGLE_GENERATIVE_AI_API_KEY to .env.local.",
    );
    this.name = "AiNotConfiguredError";
  }
}

export function isAiConfigured(): boolean {
  return Boolean(process.env.GOOGLE_GENERATIVE_AI_API_KEY);
}

/** Which module and feature made the call, for the ai_calls log. */
export type CallInfo = {
  module: number;
  feature: string;
  model?: ModelId;
  /** Module 5: the Langfuse trace (and step) this call belongs to. */
  trace?: TraceParent;
};

// Omit that keeps generateText's "prompt or messages" union intact.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
type TextOptions = DistributiveOmit<
  Parameters<typeof generateText>[0],
  "model" | "output"
>;

export type AiCallRow = {
  module: number;
  feature: string;
  model: ModelId | typeof EMBEDDING_MODEL;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number;
  ok: boolean;
  created_at: string;
};

function google() {
  const googleKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
  if (!googleKey) throw new AiNotConfiguredError();
  return createGoogleGenerativeAI({ apiKey: googleKey });
}

function languageModel(model: ModelId) {
  const entry = MODELS.find((m) => m.id === model);
  const id =
    entry && "googleId" in entry
      ? entry.googleId
      : model.slice("google/".length);
  return google()(id);
}

/** Prints one line per model call, so the cost and time are visible. */
async function logCall(row: AiCallRow): Promise<void> {
  console.info("[ai_calls]", JSON.stringify(row));
}

type Usage = { inputTokens?: number; outputTokens?: number };

/** Records one model call in the Langfuse trace, if there is one. */
function traceGeneration(
  info: CallInfo,
  model: ModelId,
  call: {
    name?: string;
    startTime: Date;
    input?: unknown;
    output?: unknown;
    usage?: Usage;
    ok?: boolean;
    error?: unknown;
  },
) {
  if (!info.trace) return;
  const input = call.usage?.inputTokens ?? 0;
  const output = call.usage?.outputTokens ?? 0;
  info.trace.trace.observe({
    type: "generation",
    name: call.name ?? info.feature,
    parentId: info.trace.parentId,
    model: model.replace(/^google\//, ""),
    startTime: call.startTime,
    endTime: new Date(),
    input: call.input,
    output: call.output,
    usage: call.usage ? { input, output, total: input + output } : undefined,
    costUsd: call.usage ? costUsd(model, input, output) : undefined,
    metadata: { module: info.module, feature: info.feature },
    level: call.ok === false ? "ERROR" : undefined,
    statusMessage: call.error instanceof Error ? call.error.message : undefined,
  });
}

/** Builds the ai_calls row for a call that started at `started`. */
function rowFor(info: CallInfo, model: ModelId, started: number) {
  return (ok: boolean, usage?: Usage): AiCallRow => {
    const input = usage?.inputTokens ?? null;
    const output = usage?.outputTokens ?? null;
    return {
      module: info.module,
      feature: info.feature,
      model,
      input_tokens: input,
      output_tokens: output,
      cost_usd:
        input !== null && output !== null
          ? costUsd(model, input, output)
          : null,
      latency_ms: Math.round(performance.now() - started),
      ok,
      created_at: new Date().toISOString(),
    };
  };
}

async function tracked<T extends { usage: Usage }>(
  info: CallInfo,
  run: (model: ModelId) => Promise<T>,
  traceInput?: unknown,
): Promise<T> {
  const model = info.model ?? defaultModel();
  const row = rowFor(info, model, performance.now());
  const startTime = new Date();
  try {
    const result = await run(model);
    await logCall(row(true, result.usage));
    traceGeneration(info, model, {
      startTime,
      input: traceInput,
      output:
        (result as { output?: unknown; text?: string }).output ??
        (result as { text?: string }).text,
      usage: result.usage,
    });
    return result;
  } catch (error) {
    if (!(error instanceof AiNotConfiguredError)) {
      await logCall(row(false));
      traceGeneration(info, model, {
        startTime,
        input: traceInput,
        ok: false,
        error,
      });
    }
    throw error;
  }
}

/** What a call was asked, for the Langfuse trace. */
function promptOf(options: {
  instructions?: unknown;
  system?: unknown;
  prompt?: unknown;
  messages?: unknown;
}) {
  return {
    instructions: options.instructions ?? options.system,
    prompt: options.prompt,
    messages: options.messages,
  };
}

/** Generates text. Example: callText({ module: 3, feature: "support-answer" }, { prompt }) */
export async function callText(info: CallInfo, options: TextOptions) {
  return tracked(
    info,
    (model) => generateText({ ...options, model: languageModel(model) }),
    promptOf(options),
  );
}

/** Generates an object that matches a zod schema; read it from `result.output`. */
export async function callObject<Schema extends z.ZodType>(
  info: CallInfo,
  options: TextOptions & { schema: Schema },
) {
  const { schema, ...rest } = options;
  const result = await tracked(
    info,
    (model) =>
      generateText({
        ...rest,
        model: languageModel(model),
        output: Output.object({ schema }),
      }),
    promptOf(rest),
  );
  // Spreading `rest` loses generateText's output type; Output.object has
  // already validated it against `schema`, so restore the type here.
  return result as typeof result & { output: z.infer<Schema> };
}

/**
 * Embeds many texts in one go; read `result.embeddings` (same order as `values`).
 * Example: callEmbedMany({ module: 3, feature: "embed-docs" }, passages)
 */
export async function callEmbedMany(
  info: Omit<CallInfo, "model">,
  values: string[],
) {
  const started = performance.now();
  // Google doesn't report tokens for embeddings, so tokens and cost are null.
  const log = (ok: boolean) =>
    logCall({
      module: info.module,
      feature: info.feature,
      model: EMBEDDING_MODEL,
      input_tokens: null,
      output_tokens: null,
      cost_usd: null,
      latency_ms: Math.round(performance.now() - started),
      ok,
      created_at: new Date().toISOString(),
    });
  try {
    const result = await embedMany({
      model: google().embedding(EMBEDDING_MODEL.slice("google/".length)),
      values,
      providerOptions: {
        google: { outputDimensionality: EMBEDDING_DIMENSIONS },
      },
    });
    await log(true);
    return result;
  } catch (error) {
    if (!(error instanceof AiNotConfiguredError)) await log(false);
    throw error;
  }
}

type StreamOptions = DistributiveOmit<
  Parameters<typeof streamText>[0],
  "model" | "output" | "onFinish" | "onError"
>;

/**
 * Streams a reply: read `result.fullStream` to see each step as it happens
 * (thinking, tool calls, tool results, text). Logged to ai_calls when it ends.
 * Example: callStream({ module: 2, feature: "ask-copper" }, { messages })
 */
export function callStream(info: CallInfo, options: StreamOptions) {
  const model = info.model ?? defaultModel();
  const row = rowFor(info, model, performance.now());
  // Module 5: each step (one model call) is a generation in the trace, and
  // each tool it ran is a tool step, both inside the agent's step.
  let stepStart = new Date();
  return streamText({
    ...options,
    model: languageModel(model),
    onStepEnd: (step) => {
      traceGeneration(info, model, {
        name: `${info.feature} (step ${step.stepNumber + 1})`,
        startTime: stepStart,
        input:
          step.stepNumber === 0
            ? promptOf(options)
            : { note: "Same conversation plus the tool results above." },
        output: {
          text: step.text || undefined,
          toolCalls: step.toolCalls.map((c) => ({
            name: c.toolName,
            input: c.input,
          })),
        },
        usage: step.usage,
      });
      stepStart = new Date();
    },
    onToolExecutionEnd: (event) => {
      if (!info.trace) return;
      const out = event.toolOutput as {
        type: string;
        output?: unknown;
        error?: unknown;
      };
      const failed = out.type === "tool-error";
      info.trace.trace.observe({
        type: "tool",
        name: event.toolCall.toolName,
        parentId: info.trace.parentId,
        startTime: new Date(Date.now() - event.toolExecutionMs),
        endTime: new Date(),
        input: event.toolCall.input,
        output: failed ? String(out.error) : out.output,
        level: failed ? "ERROR" : undefined,
      });
    },
    onFinish: ({ totalUsage }) => logCall(row(true, totalUsage)),
    onError: () => logCall(row(false)),
  });
}

// Asking for some thinking (rather than letting the model decide) is what
// makes Gemini write a summary even for an easy question.
const THINKING = { includeThoughts: true, thinkingBudget: 1024 };

/**
 * Asks Gemini to include a summary of its thinking in the stream (as
 * reasoning parts). Other models ignore it. Pass as `providerOptions`.
 */
export const THOUGHT_SUMMARIES = {
  google: { thinkingConfig: THINKING },
};
