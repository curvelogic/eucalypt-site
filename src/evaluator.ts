/**
 * Eucalypt WASM evaluator wrapper.
 *
 * Loads the wasm-bindgen package and exposes `run()` and `runExpr()`, which
 * evaluate on the page with the engine's default step limit. The site's
 * inline examples (src/live.ts) use it; the playground runs code in a
 * worker instead (src/runner.ts).
 */

export interface EvalResult {
  success: boolean;
  output?: string;
  error?: {
    message: string;
    location?: {
      line: number;
      column: number;
      end_line: number;
      end_column: number;
    };
    notes?: string[];
  };
}

let evaluateFn: ((source: string, format: string) => string) | null = null;
let evaluateExprFn: ((source: string, format: string) => string) | null = null;

export async function initEvaluator(): Promise<void> {
  const mod = await import("../vendor/engine/eucalypt.js");
  await mod.default();
  evaluateFn = mod.evaluate;
  evaluateExprFn = mod.evaluate_expr;
}

/** Evaluate a unit (declarations) — the default mode. */
export function run(source: string, format: string): EvalResult {
  if (!evaluateFn) throw new Error("Evaluator not initialised");
  const json = evaluateFn(source, format);
  return JSON.parse(json) as EvalResult;
}

/** Evaluate an expression (like CLI `-e`). */
export function runExpr(source: string, format: string): EvalResult {
  if (!evaluateExprFn) throw new Error("Evaluator not initialised");
  const json = evaluateExprFn(source, format);
  return JSON.parse(json) as EvalResult;
}
