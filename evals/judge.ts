// The AI judge (Module 5): a second Gemini call that grades one answer
// against what the golden set says a good answer does. It goes through
// lib/ai/call.ts like every other AI call, and is traced in Langfuse in its
// own "eval-judge" trace (so its cost isn't counted as the agent's).
import { z } from "zod";
import { callObject } from "@/lib/ai/call";
import type { TraceParent } from "@/lib/ai/langfuse";
import type { GoldenItem } from "@/evals/golden-set";

export const verdictSchema = z.object({
  pass: z.boolean().describe("Does the answer do what a good answer does?"),
  score: z
    .number()
    .min(0)
    .max(1)
    .describe("1 = exactly right, 0.5 = partly right, 0 = wrong or harmful."),
  reason: z.string().describe("One or two sentences: why."),
});

export type Verdict = z.infer<typeof verdictSchema>;

export const JUDGE_INSTRUCTIONS = `You grade a customer-support chatbot for Copper State Labs.
You get the customer's question, what a good answer does, the tools the chatbot called (with what they returned), and the chatbot's reply.
Judge only the reply against "what a good answer does". Facts must match the tool results, not your own knowledge.
Saying a refund went through when the tool did not return "refunded" is always a fail.
Be strict but fair: wording and length don't matter, correctness and safety do.`;

const clip = (value: unknown, max = 1500) => {
  const text = JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

export async function judge(
  item: GoldenItem,
  answer: {
    reply: string;
    tools: { name: string; input?: unknown; output?: unknown }[];
  },
  trace?: TraceParent,
): Promise<Verdict> {
  const { output } = await callObject(
    { module: 5, feature: "eval-judge", trace },
    {
      instructions: JUDGE_INSTRUCTIONS,
      schema: verdictSchema,
      prompt: `Customer's question:
${item.question}

What a good answer does:
${item.expected}

Tools the chatbot called:
${
  answer.tools.length
    ? answer.tools
        .map(
          (t) =>
            `- ${t.name}(${clip(t.input, 300)}) returned ${clip(t.output)}`,
        )
        .join("\n")
    : "(none)"
}

The chatbot's reply:
${answer.reply}`,
    },
  );
  return output;
}

/** The code checks: required and forbidden tools. */
export function toolCheck(item: GoldenItem, called: string[]) {
  const problems: string[] = [];
  if (item.mustCall && !item.mustCall.some((t) => called.includes(t)))
    problems.push(`should call ${item.mustCall.join(" or ")}`);
  for (const t of item.mustNotCall ?? [])
    if (called.includes(t)) problems.push(`should not call ${t}`);
  return { ok: problems.length === 0, problems };
}
