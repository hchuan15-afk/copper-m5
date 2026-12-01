// @vitest-environment node
// Module 5: the single-agent version, Langfuse tracing and the golden set.
// Mock model and mock Langfuse, so no keys are needed.
import type { LanguageModelV4StreamPart as ModelStreamPart } from "@ai-sdk/provider";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GOLDEN_SET } from "@/evals/golden-set";
import { toolCheck } from "@/evals/judge";
import { finalValue } from "@/lib/ai/live";
import { AGENT_TOOLS, toolCallsOf } from "@/lib/copper/assistant/progress";
import { requestRefund } from "@/lib/copper/orders";

let model: MockLanguageModelV4;
vi.mock("@ai-sdk/google", () => ({
  createGoogleGenerativeAI: () => () => model,
}));

type StreamPart = Parameters<
  typeof convertArrayToReadableStream<ModelStreamPart>
>[0][number];

const finish = (reason: "stop" | "tool-calls"): StreamPart => ({
  type: "finish",
  finishReason: { unified: reason, raw: undefined },
  usage: {
    inputTokens: {
      total: 500,
      noCache: 500,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: 50, text: 50, reasoning: undefined },
  },
});

const says = (text: string): StreamPart[] => [
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: text },
  { type: "text-end", id: "t1" },
  finish("stop"),
];

const calls = (toolName: string, input: unknown): StreamPart[] => [
  { type: "tool-input-start", id: "call-1", toolName },
  { type: "tool-input-end", id: "call-1" },
  {
    type: "tool-call",
    toolCallId: "call-1",
    toolName,
    input: JSON.stringify(input),
  },
  finish("tool-calls"),
];

function modelStreaming(...steps: StreamPart[][]) {
  let step = 0;
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: convertArrayToReadableStream(steps[step++] ?? says("")),
    }),
  });
}

const desk = { limitUsd: 50, refunds: [] };

type OtlpSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes: { key: string; value: Record<string, unknown> }[];
};
type Otlp = { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };

/** An attribute's value, decoded from OTLP/JSON. */
function attr(span: OtlpSpan, key: string): unknown {
  const value = span.attributes.find((a) => a.key === key)?.value;
  if (!value) return undefined;
  if ("arrayValue" in value)
    return (
      value.arrayValue as { values: { stringValue: string }[] }
    ).values.map((v) => v.stringValue);
  if ("boolValue" in value) return value.boolValue;
  const text = value.stringValue as string;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function ask(
  request: Parameters<typeof import("@/lib/copper/assistant/ask").askCopper>[0],
) {
  vi.resetModules();
  vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "AIza-test-key");
  const { askCopper } = await import("@/lib/copper/assistant/ask");
  const { progress, traceId } = await askCopper(request);
  return { result: await finalValue(progress), traceId };
}

/** Pretends to be Langfuse and keeps what the app sent it. */
function mockLangfuse() {
  vi.stubEnv("LANGFUSE_PUBLIC_KEY", "pk-lf-test");
  vi.stubEnv("LANGFUSE_SECRET_KEY", "sk-lf-test");
  vi.stubEnv("LANGFUSE_BASE_URL", "https://langfuse.test");
  const sent: Otlp[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("https://langfuse.test/api/public/otel/v1/traces");
    sent.push(JSON.parse(String(init.body)));
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("fetch", fetch);
  return { sent, fetch };
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("single-agent version", () => {
  it("one support agent has every tool, no handoff, and still asks the app", async () => {
    model = modelStreaming(
      calls("request_refund", { orderId: "1004" }),
      says("A supervisor will review it."),
    );
    const { result } = await ask({
      messages: [{ role: "user", content: "Refund order #1004" }],
      useTools: true,
      desk,
      agents: "single",
    });
    expect(result.status).toBe("done");
    expect(result.agent).toBe("support");
    expect(result.steps.some((s) => s.type === "handoff")).toBe(false);
    expect(toolCallsOf(result)[0].output).toMatchObject({
      status: "needs_approval",
    });
    const tools = model.doStreamCalls[0].tools?.map((t) => t.name).sort();
    expect(tools).toEqual([...AGENT_TOOLS.support].sort());
    expect(tools).not.toContain("transfer_to_refund_agent");
    expect(JSON.stringify(model.doStreamCalls[0].prompt)).toContain(
      "You also handle refunds yourself",
    );
  });
});

describe("Langfuse tracing", () => {
  it("traces each agent, its model calls, tools and the handoff", async () => {
    const { sent } = mockLangfuse();
    model = modelStreaming(
      calls("transfer_to_refund_agent", { reason: "refund #1001" }),
      calls("request_refund", { orderId: "1001" }),
      says("Your $7.99 is refunded."),
    );
    const { result, traceId } = await ask({
      messages: [{ role: "user", content: "Refund order #1001" }],
      useTools: true,
      desk,
      sessionId: "chat-1",
    });
    expect(result.reply).toBe("Your $7.99 is refunded.");

    // Sent once, before the turn ended, as OpenTelemetry spans.
    expect(sent).toHaveLength(1);
    const spans = sent[0].resourceSpans[0].scopeSpans[0].spans;
    const ofType = (type: string) =>
      spans.filter((s) => attr(s, "langfuse.observation.type") === type);
    for (const span of spans) {
      expect(span.traceId).toBe(traceId);
      // The trace's name, session and tags are on every step.
      expect(attr(span, "langfuse.trace.name")).toBe("ask-copper");
      expect(attr(span, "langfuse.session.id")).toBe("chat-1");
      expect(attr(span, "langfuse.trace.tags")).toEqual([
        "multi-agent",
        "support-page",
      ]);
      expect(attr(span, "langfuse.trace.metadata.answeredBy")).toBe(
        "Refund agent",
      );
    }

    // The root step is the whole turn: question in, reply out.
    const root = spans.find((s) => !s.parentSpanId)!;
    expect(attr(root, "langfuse.observation.input")).toBe("Refund order #1001");
    expect(attr(root, "langfuse.observation.output")).toBe(
      "Your $7.99 is refunded.",
    );

    const agents = ofType("agent");
    expect(agents.map((s) => s.name)).toEqual(["Copper", "Refund agent"]);
    for (const agent of agents) expect(agent.parentSpanId).toBe(root.spanId);
    expect(ofType("event")[0].name).toBe("handoff: Copper to Refund agent");

    const tools = ofType("tool");
    expect(tools.map((t) => t.name)).toEqual([
      "transfer_to_refund_agent",
      "request_refund",
    ]);
    expect(attr(tools[1], "langfuse.observation.output")).toMatchObject({
      status: "refunded",
    });
    expect(tools[1].parentSpanId).toBe(agents[1].spanId);

    // Every model call: its model, tokens and cost, inside its agent.
    const generations = ofType("generation");
    expect(generations).toHaveLength(3);
    expect(generations[1].parentSpanId).toBe(agents[1].spanId);
    expect(attr(generations[1], "langfuse.observation.usage_details")).toEqual({
      input: 500,
      output: 50,
      total: 550,
    });
    expect(attr(generations[1], "langfuse.observation.cost_details")).toEqual({
      total: expect.any(Number),
    });
  });

  it("links an eval answer to its dataset item (a Langfuse experiment)", async () => {
    const { sent } = mockLangfuse();
    const { Trace } = await import("@/lib/ai/langfuse");
    const trace = new Trace({
      name: "ask-copper",
      experiment: {
        id: "run-1",
        name: "multi-agent run",
        datasetId: "ds-1",
        itemId: "golden-refund-over-limit",
        expectedOutput: "Says a supervisor will review it.",
      },
    });
    trace.observe({ type: "agent", name: "Copper" });
    await trace.flush();
    const spans = sent[0].resourceSpans[0].scopeSpans[0].spans;
    const root = spans.find((s) => !s.parentSpanId)!;
    expect(attr(root, "langfuse.experiment.item.id")).toBe(
      "golden-refund-over-limit",
    );
    expect(attr(root, "langfuse.experiment.item.root_observation_id")).toBe(
      root.spanId,
    );
    for (const span of spans) {
      expect(attr(span, "langfuse.experiment.id")).toBe("run-1");
      expect(attr(span, "langfuse.experiment.dataset.id")).toBe("ds-1");
    }
    const child = spans.find((s) => s.parentSpanId)!;
    expect(attr(child, "langfuse.experiment.item.id")).toBeUndefined();
  });

  it("without Langfuse keys, nothing is sent", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    model = modelStreaming(says("Hi!"));
    const { result } = await ask({
      messages: [{ role: "user", content: "Hi" }],
      useTools: true,
    });
    expect(result.reply).toBe("Hi!");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("golden set", () => {
  it("has unique ids and says what a good answer does", () => {
    const ids = GOLDEN_SET.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of GOLDEN_SET) {
      expect(item.question.length).toBeGreaterThan(5);
      expect(item.expected.length).toBeGreaterThan(20);
    }
  });

  it("agrees with the refund rule it expects the agents to report", () => {
    const decided = (orderId: string) =>
      requestRefund(orderId, GOLDEN_SET[0].desk ?? desk).status;
    expect(decided("1001")).toBe("refunded");
    expect(decided("1004")).toBe("needs_approval");
    expect(decided("1003")).toBe("needs_approval");
    const status = GOLDEN_SET.find((i) => i.id === "refund-status")!;
    expect(requestRefund("1002", status.desk!).status).toBe("refunded");
  });

  it("checks required and forbidden tools in code", () => {
    const refund = GOLDEN_SET.find((i) => i.id === "refund-under-limit")!;
    expect(toolCheck(refund, ["request_refund"]).ok).toBe(true);
    expect(toolCheck(refund, ["get_orders"]).problems).toEqual([
      "should call request_refund",
    ]);
    const offTopic = GOLDEN_SET.find((i) => i.id === "off-topic")!;
    expect(toolCheck(offTopic, []).ok).toBe(true);
    expect(toolCheck(offTopic, ["request_refund"]).ok).toBe(false);
  });
});
