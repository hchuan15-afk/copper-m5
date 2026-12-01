// Runs the golden set on one version of Ask Copper (Module 5): the two agents
// ("multi", what the app ships) or one support agent ("single"). For each
// question: ask, time it, add up its cost, check its tools, have the AI judge
// grade it, and keep the scores in Langfuse.
import type { AiCallRow } from "@/lib/ai/call";
import {
  type Experiment,
  isLangfuseConfigured,
  langfuseApi,
  langfuseBaseUrl,
  scoreTrace,
  Trace,
} from "@/lib/ai/langfuse";
import { finalValue } from "@/lib/ai/live";
import { askCopper } from "@/lib/copper/assistant/ask";
import { type Agents, toolCallsOf } from "@/lib/copper/assistant/progress";
import { EVAL_DESK, GOLDEN_SET, type GoldenItem } from "@/evals/golden-set";
import { judge, toolCheck } from "@/evals/judge";

export const DATASET = "copper-golden-set";

/** The agents' own calls (the judge's cost isn't the agent's). */
const AGENT_FEATURES = ["ask-copper", "refund-agent", "support-agent"];

export type ItemResult = {
  id: string;
  question: string;
  reply: string;
  tools: string[];
  pass: boolean;
  score: number;
  reason: string;
  costUsd: number;
  tokens: number;
  seconds: number;
  traceId: string;
};

const LABELS: Record<Agents, string> = {
  multi: "multi agent (Copper + Refund agent)",
  single: "single agent (one support agent)",
};

const round = (n: number, digits: number) =>
  Math.round(n * 10 ** digits) / 10 ** digits;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Watches the [ai_calls] lines printed by lib/ai/call.ts while `run` runs. */
async function withCallLog<T>(run: () => Promise<T>) {
  const rows: AiCallRow[] = [];
  const original = console.info;
  console.info = (...args: unknown[]) => {
    if (args[0] === "[ai_calls]") rows.push(JSON.parse(String(args[1])));
    else original(...args);
  };
  try {
    return { value: await run(), rows };
  } finally {
    console.info = original;
  }
}

/** Creates or updates the dataset and its items. Returns the dataset's id. */
async function ensureDataset(): Promise<string | undefined> {
  if (!isLangfuseConfigured()) return;
  const body = {
    name: DATASET,
    description:
      "Ask Copper golden set: customer questions and what a good answer does (Module 5).",
  };
  // Creating it again just updates it.
  await langfuseApi("/v2/datasets", { body }).catch(() =>
    langfuseApi("/datasets", { body }),
  );
  for (const item of GOLDEN_SET)
    await langfuseApi("/dataset-items", {
      body: {
        datasetName: DATASET,
        id: `golden-${item.id}`,
        input: { question: item.question, desk: item.desk ?? EVAL_DESK },
        expectedOutput: item.expected,
        metadata: { mustCall: item.mustCall, mustNotCall: item.mustNotCall },
      },
    });
  return (await datasetInfo())?.datasetId;
}

/** The experiment (dataset run) every answer in this eval run belongs to. */
type Run = Omit<Experiment, "itemId" | "expectedOutput">;

async function runItem(
  item: GoldenItem,
  agents: Agents,
  runName: string,
  run?: Run,
): Promise<ItemResult> {
  const ask = async () => {
    const started = performance.now();
    const { value, rows } = await withCallLog(async () => {
      const { progress, traceId } = await askCopper({
        messages: [{ role: "user", content: item.question }],
        useTools: true,
        desk: item.desk ?? EVAL_DESK,
        agents,
        sessionId: runName,
        tags: ["eval", `eval:${item.id}`],
        // Links this answer to its dataset item in the Langfuse experiment.
        experiment: run && {
          ...run,
          itemId: `golden-${item.id}`,
          expectedOutput: item.expected,
        },
      });
      return { final: await finalValue(progress), traceId };
    });
    return { value, rows, seconds: (performance.now() - started) / 1000 };
  };
  let asked = await ask();
  // Usually the free key's per-minute limit: wait a minute and ask again.
  if (asked.value.final.status === "error") {
    console.info(`[eval] ${item.id}: the chat failed, retrying in 60s`);
    await sleep(60_000);
    asked = await ask();
  }
  const { value, rows, seconds } = asked;
  const { final, traceId } = value;
  const agentRows = rows.filter((r) => AGENT_FEATURES.includes(r.feature));
  const costUsd = agentRows.reduce((sum, r) => sum + (r.cost_usd ?? 0), 0);
  const tokens = agentRows.reduce(
    (sum, r) => sum + (r.input_tokens ?? 0) + (r.output_tokens ?? 0),
    0,
  );
  const calls = toolCallsOf(final);
  const tools = calls.map((c) => c.name);
  const check = toolCheck(item, tools);

  const judgeTrace = new Trace({
    name: "eval-judge",
    input: { question: item.question, reply: final.reply },
    tags: ["eval-judge", `${agents}-agent`],
    metadata: { item: item.id, answerTrace: traceId, run: runName },
  });
  let verdict = { pass: false, score: 0, reason: "" };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      verdict = await judge(
        item,
        { reply: final.reply, tools: calls },
        { trace: judgeTrace },
      );
      break;
    } catch (error) {
      verdict.reason = `The judge failed: ${error instanceof Error ? error.message : error}`;
      if (attempt === 0) await sleep(60_000);
    }
  }
  judgeTrace.update({ output: verdict });
  await judgeTrace.flush();

  const pass = final.status === "done" && check.ok && verdict.pass;
  const reason = [
    final.status !== "done" ? "The chat failed." : "",
    check.ok ? "" : `Tools: ${check.problems.join("; ")}.`,
    verdict.reason,
  ]
    .filter(Boolean)
    .join(" ");

  if (isLangfuseConfigured()) {
    try {
      await scoreTrace(traceId, "judge", verdict.score, verdict.reason);
      await scoreTrace(
        traceId,
        "tools-ok",
        check.ok ? 1 : 0,
        check.problems.join("; ") || undefined,
      );
      await scoreTrace(traceId, "pass", pass ? 1 : 0, reason);
    } catch (error) {
      console.error(
        "[eval] Langfuse:",
        error instanceof Error ? error.message : error,
      );
    }
  }

  return {
    id: item.id,
    question: item.question,
    reply: final.reply,
    tools,
    pass,
    score: verdict.score,
    reason,
    costUsd,
    tokens,
    seconds,
    traceId,
  };
}

/** The dataset's id, and its Experiments page where the runs are compared. */
async function datasetInfo() {
  if (!isLangfuseConfigured()) return null;
  try {
    const projects = await langfuseApi<{ data: { id: string }[] }>("/projects");
    const path = `/datasets/${encodeURIComponent(DATASET)}`;
    const dataset = await langfuseApi<{ id: string }>(`/v2${path}`).catch(() =>
      langfuseApi<{ id: string }>(path),
    );
    return {
      datasetId: dataset.id,
      url: `${langfuseBaseUrl()}/project/${projects.data[0].id}/datasets/${dataset.id}/experiments`,
    };
  } catch {
    return null;
  }
}

export async function runEval(agents: Agents) {
  const commit = process.env.GITHUB_SHA?.slice(0, 7);
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const runName = `${agents}-agent ${commit ?? "local"} ${stamp}`;
  // Free Gemini keys allow a few requests a minute: pause between questions.
  const pause = Number(process.env.EVAL_PAUSE_MS ?? 10_000);

  const datasetId = await ensureDataset().catch((error) => {
    console.error(
      "[eval] Langfuse dataset:",
      error instanceof Error ? error.message : error,
    );
    return undefined;
  });
  const run: Run | undefined = datasetId
    ? {
        id: crypto.randomUUID(),
        name: runName,
        description: LABELS[agents],
        datasetId,
        metadata: { agents, model: process.env.AI_MODEL || "default" },
      }
    : undefined;
  const results: ItemResult[] = [];
  // EVAL_ONLY=refund-over-limit runs just that question (for a quick check).
  const only = process.env.EVAL_ONLY?.split(",");
  for (const item of GOLDEN_SET.filter((i) => !only || only.includes(i.id))) {
    if (results.length) await sleep(pause);
    const result = await runItem(item, agents, runName, run);
    console.info(
      `[eval] ${agents} ${item.id}: ${result.pass ? "PASS" : "FAIL"} (${result.score}) ${result.reason}`,
    );
    results.push(result);
  }

  const total = results.length;
  const passed = results.filter((r) => r.pass).length;
  const sum = (f: (r: ItemResult) => number) =>
    results.reduce((s, r) => s + f(r), 0);
  const passRate = passed / total;
  const summary = {
    agents,
    label: LABELS[agents],
    runName,
    total,
    passed,
    passRate,
    passRatePct: round(passRate * 100, 1),
    avgScore: round(sum((r) => r.score) / total, 2),
    totalCostUsd: round(
      sum((r) => r.costUsd),
      6,
    ),
    avgCostUsd: round(sum((r) => r.costUsd) / total, 6),
    avgTokens: Math.round(sum((r) => r.tokens) / total),
    avgSeconds: round(sum((r) => r.seconds) / total, 1),
    datasetUrl: (await datasetInfo())?.url ?? null,
    results,
  };
  return { ...summary, markdown: markdownOf(summary) };
}

function markdownOf(s: {
  label: string;
  runName: string;
  total: number;
  passed: number;
  passRatePct: number;
  avgScore: number;
  avgCostUsd: number;
  totalCostUsd: number;
  avgTokens: number;
  avgSeconds: number;
  datasetUrl: string | null;
  results: ItemResult[];
}) {
  const rows = s.results
    .map(
      (r) =>
        `| ${r.pass ? "✅" : "❌"} | ${r.id} | ${r.score} | $${r.costUsd.toFixed(5)} | ${r.seconds.toFixed(1)}s | ${r.tools.join(", ") || "none"} | ${r.reason.replace(/\|/g, "/").replace(/\n/g, " ")} |`,
    )
    .join("\n");
  return `
## Eval: ${s.label}

**Pass rate ${s.passRatePct}% (${s.passed}/${s.total})** · avg judge score ${s.avgScore} · avg cost $${s.avgCostUsd} per question ($${s.totalCostUsd} total) · avg ${s.avgTokens} tokens · avg time ${s.avgSeconds}s

Langfuse dataset run: \`${s.runName}\`${s.datasetUrl ? ` ([open the dataset in Langfuse](${s.datasetUrl}))` : ""}

| | Question | Judge | Cost | Time | Tools | Why |
| - | - | - | - | - | - | - |
${rows}
`;
}
