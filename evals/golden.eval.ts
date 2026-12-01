// @vitest-environment node
// Runs the golden set through Ask Copper and has the AI judge grade every
// answer (Module 5). Run it with `npm run eval` (both versions) or
// `npm run eval:multi` / `npm run eval:single`.
//
// Each answer is a Langfuse trace with the judge's scores on it, and each run
// is a Langfuse dataset run ("copper-golden-set"), so the two versions can be
// compared side by side in Langfuse: pass rate, cost and time.
// In GitHub Actions the scores also go in the job summary and as notes on the
// pull request's checks, and the run fails below EVAL_MIN_PASS_RATE (80%).
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

if (existsSync(".env.local")) process.loadEnvFile(".env.local");

const { isAiConfigured } = await import("@/lib/ai/call");
const { isLangfuseConfigured } = await import("@/lib/ai/langfuse");
const { runEval } = await import("@/evals/run");

// In GitHub Actions a missing key must fail the check, not skip the eval.
if (process.env.GITHUB_ACTIONS && !isAiConfigured())
  throw new Error(
    "Add GOOGLE_GENERATIVE_AI_API_KEY to the repo's Actions secrets to run the eval.",
  );

const MIN_PASS_RATE = Number(process.env.EVAL_MIN_PASS_RATE ?? 0.8);
const which = process.env.EVAL_AGENTS ?? "both";
const versions = (which === "both" ? ["multi", "single"] : [which]) as (
  "multi" | "single"
)[];

describe.skipIf(!isAiConfigured())("golden-set eval (AI judge)", () => {
  it.each(versions)(
    "%s-agent version passes the golden set",
    async (agents) => {
      if (!isLangfuseConfigured())
        console.warn("[eval] Langfuse keys aren't set: scores stay local.");
      const summary = await runEval(agents);

      mkdirSync("eval-results", { recursive: true });
      writeFileSync(
        `eval-results/${agents}.json`,
        JSON.stringify(summary, null, 2),
      );
      console.info(summary.markdown);
      if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.markdown);
      if (process.env.GITHUB_ACTIONS) {
        // A note on the pull request's checks with the headline numbers.
        console.log(
          `::notice title=Eval: ${summary.label}::Pass rate ${summary.passRatePct}% (${summary.passed}/${summary.total}), avg judge score ${summary.avgScore}, avg cost $${summary.avgCostUsd} per question, avg time ${summary.avgSeconds}s`,
        );
        for (const r of summary.results.filter((r) => !r.pass))
          console.log(`::warning title=Eval failed: ${r.id}::${r.reason}`);
      }

      expect(
        summary.passRate,
        `${summary.label}: pass rate ${summary.passRatePct}% is below ${MIN_PASS_RATE * 100}%`,
      ).toBeGreaterThanOrEqual(MIN_PASS_RATE);
    },
  );
});
