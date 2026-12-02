/**
 * The playground's evaluator, in a dedicated Web Worker, so a long run
 * never freezes the page and Stop can end it (src/runner.ts terminates the
 * worker and starts a fresh one).
 *
 * The page compiles the engine's WebAssembly once and sends the module in
 * the first message; each worker instantiates it. Messages are:
 *
 *   in:  { type: "init", module }
 *        { type: "run", id, source, format, mode, maxSteps }
 *   out: { type: "ready", formats }
 *        { type: "result", id, result, broken? }
 *        { type: "failed", message }      (the engine could not start)
 *
 * `broken` marks a result from a WebAssembly trap: the instance may be left
 * in a bad state, so the runner replaces the worker.
 */
import init, { evaluate_with_options, evaluate_expr_with_options, formats } from "../vendor/engine/eucalypt.js";
import type { RunMessage, WorkerReply } from "./runner";

let ready: Promise<unknown> | null = null;

const post = (msg: WorkerReply) => (self as unknown as Worker).postMessage(msg);

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data as { type: "init"; module: WebAssembly.Module } | RunMessage;
  if (msg.type === "init") {
    ready = init({ module_or_path: msg.module });
    try {
      await ready;
      post({ type: "ready", formats: JSON.parse(formats()) as string[] });
    } catch (e) {
      post({ type: "failed", message: String(e) });
    }
    return;
  }
  try {
    await ready;
  } catch (e) {
    post({ type: "result", id: msg.id, result: { success: false, error: { message: String(e) } } });
    return;
  }
  const options = JSON.stringify({ max_steps: msg.maxSteps });
  try {
    const json =
      msg.mode === "expr"
        ? evaluate_expr_with_options(msg.source, msg.format, options)
        : evaluate_with_options(msg.source, msg.format, options);
    post({ type: "result", id: msg.id, result: JSON.parse(json) });
  } catch (e) {
    post({ type: "result", id: msg.id, result: { success: false, error: { message: String(e) } }, broken: true });
  }
};
