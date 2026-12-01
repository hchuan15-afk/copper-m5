// Langfuse (Module 5): every chat is traced, so you can see which agent
// answered, which tools it used, and the tokens, cost and time of each step.
// The evals keep their scores here too.
//
// Langfuse takes traces as OpenTelemetry (OTLP) spans: each step is a span
// with `langfuse.*` attributes (its type, input, output, model, tokens, cost),
// all sharing one trace id, under one root span for the whole turn. This file
// builds them with fetch, so there's no SDK to set up. Spans are kept in
// memory and sent in one request by `flush()`, which the chat awaits before
// it finishes (so nothing is lost on Vercel). Scores go to /api/public/scores.
// Without the keys, every call does nothing and the app works as before.
//
// Keys: LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL
// (for example https://us.cloud.langfuse.com) in .env.local.

export function isLangfuseConfigured(): boolean {
  return Boolean(
    process.env.LANGFUSE_PUBLIC_KEY?.trim() &&
    process.env.LANGFUSE_SECRET_KEY?.trim(),
  );
}

export function langfuseBaseUrl(): string {
  return (
    process.env.LANGFUSE_BASE_URL?.trim() || "https://cloud.langfuse.com"
  ).replace(/\/+$/, "");
}

function authHeader() {
  return `Basic ${Buffer.from(
    `${process.env.LANGFUSE_PUBLIC_KEY?.trim()}:${process.env.LANGFUSE_SECRET_KEY?.trim()}`,
  ).toString("base64")}`;
}

/** Calls the Langfuse public API. Throws with Langfuse's message on failure. */
export async function langfuseApi<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`${langfuseBaseUrl()}/api/public${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      authorization: authHeader(),
      "content-type": "application/json",
      // Shows new traces right away instead of minutes later.
      "x-langfuse-ingestion-version": "4",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(
      `Langfuse ${path} failed (${response.status}): ${text.slice(0, 600)}`,
    );
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Langfuse's kinds of steps. Agents and tools get their own icons. */
export type ObservationType =
  "span" | "agent" | "tool" | "generation" | "event" | "evaluator";

export type Usage = { input: number; output: number; total: number };

export type ObservationOptions = {
  type?: ObservationType;
  name: string;
  parentId?: string;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  startTime?: Date;
  endTime?: Date;
  level?: "DEFAULT" | "WARNING" | "ERROR";
  statusMessage?: string;
  /** Generations only. */
  model?: string;
  usage?: Usage;
  costUsd?: number;
};

/**
 * An eval run in Langfuse (an "experiment" on a dataset): each golden-set
 * answer is one trace, linked to its dataset item, so the runs can be
 * compared on the dataset's Experiments page.
 */
export type Experiment = {
  id: string;
  name: string;
  description?: string;
  datasetId: string;
  itemId: string;
  expectedOutput?: unknown;
  metadata?: Record<string, unknown>;
};

export type TraceOptions = {
  name: string;
  input?: unknown;
  sessionId?: string;
  userId?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  experiment?: Experiment;
};

/** One OTLP attribute value (OTLP/JSON encoding). */
type AttributeValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { doubleValue: number }
  | { arrayValue: { values: { stringValue: string }[] } };

type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: AttributeValue }[];
  status: { code: number; message?: string };
};

/** Random hex id: 32 characters for a trace, 16 for a span (OTel's sizes). */
const hexId = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

const nanos = (date: Date) => `${BigInt(date.getTime()) * BigInt(1_000_000)}`;
const json = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value);

type Attribute = { key: string; value: AttributeValue };

function attribute(key: string, value: unknown): Attribute[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value) && value.every((v) => typeof v === "string"))
    return [
      {
        key,
        value: {
          arrayValue: { values: value.map((v) => ({ stringValue: v })) },
        },
      },
    ];
  if (typeof value === "boolean") return [{ key, value: { boolValue: value } }];
  return [{ key, value: { stringValue: json(value) } }];
}

/** Metadata: one attribute per top-level key, so Langfuse can filter on it. */
const metadataAttributes = (
  prefix: string,
  metadata?: Record<string, unknown>,
) =>
  Object.entries(metadata ?? {}).flatMap(([k, v]) =>
    attribute(`${prefix}.${k}`, v),
  );

/** One trace: a chat turn (or a judge's grading). Its steps nest inside it. */
export class Trace {
  /** Langfuse's trace id (OTel's 32 hex characters). */
  readonly id = hexId(16);
  /** The root step: the whole turn. Every other step sits under it. */
  readonly rootId = hexId(8);
  private readonly started = new Date();
  private options: TraceOptions & { output?: unknown; public?: boolean };
  private spans: Span[] = [];
  private scores: { name: string; value: number; comment?: string }[] = [];
  private readonly enabled = isLangfuseConfigured();

  constructor(options: TraceOptions) {
    this.options = { ...options };
  }

  /** The trace's own attributes, put on every step so Langfuse can filter. */
  private traceAttributes() {
    const o = this.options;
    return [
      ...attribute("langfuse.trace.name", o.name),
      ...attribute("langfuse.session.id", o.sessionId),
      ...attribute("langfuse.user.id", o.userId),
      ...attribute("langfuse.trace.tags", o.tags),
      ...attribute("langfuse.trace.public", o.public),
      ...metadataAttributes("langfuse.trace.metadata", o.metadata),
      // The run this trace belongs to, on every step (like OTel baggage).
      ...(o.experiment
        ? [
            ...attribute("langfuse.experiment.id", o.experiment.id),
            ...attribute("langfuse.experiment.name", o.experiment.name),
            ...attribute(
              "langfuse.experiment.dataset.id",
              o.experiment.datasetId,
            ),
            ...metadataAttributes(
              "langfuse.experiment.metadata",
              o.experiment.metadata,
            ),
          ]
        : []),
    ];
  }

  /** On the root step only: which dataset item this trace answers. */
  private experimentItemAttributes() {
    const e = this.options.experiment;
    if (!e) return [];
    return [
      ...attribute("langfuse.experiment.item.id", e.itemId),
      ...attribute("langfuse.experiment.item.root_observation_id", this.rootId),
      ...attribute(
        "langfuse.experiment.item.expected_output",
        e.expectedOutput === undefined
          ? undefined
          : JSON.stringify(e.expectedOutput),
      ),
      ...attribute("langfuse.experiment.description", e.description),
    ];
  }

  private span(id: string, o: ObservationOptions, root = false): Span {
    const start = o.startTime ?? new Date();
    const end = o.endTime ?? start;
    return {
      traceId: this.id,
      spanId: id,
      parentSpanId: root ? undefined : (o.parentId ?? this.rootId),
      name: o.name,
      kind: 1,
      startTimeUnixNano: nanos(start),
      endTimeUnixNano: nanos(end),
      attributes: [
        ...attribute("langfuse.observation.type", o.type ?? "span"),
        ...attribute("langfuse.observation.input", o.input),
        ...attribute("langfuse.observation.output", o.output),
        ...attribute("langfuse.observation.level", o.level),
        ...attribute("langfuse.observation.status_message", o.statusMessage),
        ...attribute("langfuse.observation.model.name", o.model),
        ...attribute("langfuse.observation.usage_details", o.usage),
        ...attribute(
          "langfuse.observation.cost_details",
          o.costUsd === undefined ? undefined : { total: o.costUsd },
        ),
        ...metadataAttributes("langfuse.observation.metadata", o.metadata),
        ...this.traceAttributes(),
      ],
      status:
        o.level === "ERROR"
          ? { code: 2, message: o.statusMessage }
          : { code: 0 },
    };
  }

  /** Records a step that already happened (start and end known). */
  observe(options: ObservationOptions): string {
    const id = hexId(8);
    if (this.enabled) this.spans.push(this.span(id, options));
    return id;
  }

  /** Starts a step now; call the returned `end` when it's over. */
  start(options: ObservationOptions) {
    const id = hexId(8);
    const startTime = options.startTime ?? new Date();
    return {
      id,
      end: (more: Partial<ObservationOptions> = {}) => {
        if (this.enabled)
          this.spans.push(
            this.span(id, {
              ...options,
              ...more,
              startTime,
              endTime: more.endTime ?? new Date(),
            }),
          );
      },
    };
  }

  /** Sets the trace's output, tags, metadata or sharing. Sent at flush. */
  update(
    options: Partial<TraceOptions> & { output?: unknown; public?: boolean },
  ) {
    this.options = {
      ...this.options,
      ...options,
      metadata: { ...this.options.metadata, ...options.metadata },
    };
  }

  /** A score on the trace, like the AI judge's verdict. Sent at flush. */
  score(name: string, value: number, comment?: string) {
    this.scores.push({ name, value, comment });
  }

  /** The spans as Langfuse receives them, root step last. */
  otlp() {
    const root = this.span(
      this.rootId,
      {
        type: "span",
        name: this.options.name,
        input: this.options.input,
        output: this.options.output,
        startTime: this.started,
        endTime: new Date(),
      },
      true,
    );
    root.attributes.push(...this.experimentItemAttributes());
    // Every step now carries the trace's final name, tags and metadata.
    const traceAttributes = this.traceAttributes();
    const keys = new Set(traceAttributes.map((a) => a.key));
    const spans = [...this.spans, root].map((span) => ({
      ...span,
      attributes: [
        ...span.attributes.filter((a) => !keys.has(a.key)),
        ...traceAttributes,
      ],
    }));
    return {
      resourceSpans: [
        {
          resource: {
            attributes: attribute("service.name", "copper-state-labs"),
          },
          scopeSpans: [{ scope: { name: "copper-langfuse" }, spans }],
        },
      ],
    };
  }

  /** Sends the trace and its scores. Never throws: tracing can't break a chat. */
  async flush(): Promise<void> {
    if (!this.enabled) return;
    try {
      await langfuseApi("/otel/v1/traces", { body: this.otlp() });
      for (const s of this.scores)
        await scoreTrace(this.id, s.name, s.value, s.comment);
    } catch (error) {
      console.error(
        "[langfuse]",
        error instanceof Error ? error.message : error,
      );
    }
    this.spans = [];
    this.scores = [];
  }
}

/** A score on a trace that was already sent (the evals score the chat's trace). */
export async function scoreTrace(
  traceId: string,
  name: string,
  value: number,
  comment?: string,
): Promise<void> {
  if (!isLangfuseConfigured()) return;
  await langfuseApi("/scores", {
    body: { traceId, name, value, dataType: "NUMERIC", comment },
  });
}

/** Langfuse's page for one trace. */
export async function traceUrl(traceId: string): Promise<string | null> {
  if (!isLangfuseConfigured()) return null;
  const projects = await langfuseApi<{ data: { id: string }[] }>("/projects");
  return `${langfuseBaseUrl()}/project/${projects.data[0].id}/traces/${traceId}`;
}

/** Where a model call sits in a trace: lib/ai/call.ts records it there. */
export type TraceParent = { trace: Trace; parentId?: string };
