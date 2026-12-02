/**
 * The playground's side of src/eval-worker.ts: runs code in the worker,
 * one run at a time, and stops a run by terminating the worker and
 * starting a fresh one from the already compiled engine.
 *
 * The step limits are the playground's own. The site's inline examples
 * (the hero, the docs' runnable blocks) run on the page through
 * src/evaluator.ts with the engine's default limit, so they still fail
 * fast.
 */
import type { EvalResult } from "./evaluator";

/** The engine's own default limit, which the site's inline examples keep. */
export const ENGINE_DEFAULT_STEPS = 1_000_000;

/**
 * The largest limit the engine accepts in the browser (`usize::MAX` on
 * wasm32): about 4.3 billion steps, minutes of work, so in practice no
 * limit. Stop ends a run sooner.
 */
export const NO_LIMIT = 2 ** 32 - 1;

/** The playground's default: enough for both parts of most Advent of Code solutions. */
export const DEFAULT_STEPS = 50_000_000;

/** The step limits on offer, as [steps, label]. */
export const STEP_LIMITS: [number, string][] = [
  [ENGINE_DEFAULT_STEPS, "1M steps"],
  [10_000_000, "10M steps"],
  [DEFAULT_STEPS, "50M steps"],
  [500_000_000, "500M steps"],
  [NO_LIMIT, "No limit"],
];

export interface RunRequest {
  source: string;
  format: string;
  mode: "unit" | "expr";
  maxSteps: number;
}

export interface RunMessage extends RunRequest {
  type: "run";
  id: number;
}

export type WorkerReply =
  | { type: "ready"; formats: string[] }
  | { type: "result"; id: number; result: EvalResult; broken?: boolean }
  | { type: "failed"; message: string };

/** What a run comes to: a result, or stopped (by Stop, or by a newer run). */
export type Outcome = { kind: "done"; result: EvalResult } | { kind: "stopped" };

/** Just enough of a Worker for the runner, so tests can supply their own. */
export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export interface Runner {
  /** The engine's output formats, once the first worker has started. */
  ready: Promise<string[]>;
  /** Run code; a run already going is stopped first. */
  run(request: RunRequest): Promise<Outcome>;
  /** Stop the run that is going, if any, and start a fresh worker. */
  stop(): void;
  busy(): boolean;
}

/**
 * A runner over workers from `spawn`, each sent `module` (the compiled
 * engine) to start from.
 */
export function createRunner(spawn: () => WorkerLike, module: unknown): Runner {
  let worker: WorkerLike;
  let nextId = 1;
  let pending: { id: number; resolve: (o: Outcome) => void } | null = null;
  let readyResolve!: (formats: string[]) => void;
  let readyReject!: (e: Error) => void;
  let started = false;
  /**
   * Set when a worker failed before its engine was ready, so a new one
   * would most likely fail the same way (the script or engine cannot
   * load). No worker is started again until the next run asks for one, so
   * a failure never turns into a loop of workers.
   */
  let dead = false;
  const ready = new Promise<string[]>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });

  const settle = (outcome: Outcome) => {
    const p = pending;
    pending = null;
    p?.resolve(outcome);
  };

  const start = () => {
    const w = spawn();
    worker = w;
    dead = false;
    let loaded = false;
    // A worker that never got going: report it, and start no other.
    const failed = (message: string) => {
      if (!started) readyReject(new Error(message));
      settle({ kind: "done", result: { success: false, error: { message } } });
      w.onmessage = null;
      w.onerror = null;
      w.terminate();
      dead = true;
    };
    w.onmessage = ({ data }) => {
      if (w !== worker) return;
      const reply = data as WorkerReply;
      if (reply.type === "ready") {
        loaded = true;
        if (!started) readyResolve(reply.formats);
        started = true;
      } else if (reply.type === "failed") {
        failed(reply.message);
      } else if (reply.type === "result" && pending?.id === reply.id) {
        settle({ kind: "done", result: reply.result });
        if (reply.broken) restart();
      }
    };
    w.onerror = (event) => {
      if (w !== worker) return;
      const message = event.message || "The engine stopped unexpectedly";
      if (!loaded) return failed(message);
      // A worker that was running (out of memory, say): carry on with a fresh one.
      settle({ kind: "done", result: { success: false, error: { message } } });
      restart();
    };
    w.postMessage({ type: "init", module });
  };

  const restart = () => {
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
    start();
  };

  start();

  return {
    ready,
    busy: () => pending !== null,
    run(request) {
      if (pending) {
        settle({ kind: "stopped" });
        restart();
      } else if (dead) {
        // Try once more, as the reader asked for a run.
        start();
      }
      const id = nextId++;
      const message: RunMessage = { type: "run", id, ...request };
      return new Promise<Outcome>((resolve) => {
        pending = { id, resolve };
        worker.postMessage(message);
      });
    },
    stop() {
      if (!pending) return;
      settle({ kind: "stopped" });
      restart();
    },
  };
}

/**
 * The engine's notes, with its note on the step limit (which names the
 * WebAssembly API) put in the playground's terms.
 */
export function playgroundNotes(notes: string[], maxSteps: number): string[] {
  return notes.map((note) =>
    /^The step limit is \d+ steps/.test(note)
      ? maxSteps >= NO_LIMIT
        ? "The run reached the most steps the engine allows in the browser."
        : `The step limit is ${maxSteps.toLocaleString("en-GB")} steps; choose a higher one in the toolbar, or No limit.`
      : note,
  );
}

/** Elapsed time for the status line: "0.4 s", "12.3 s", "2 min 05 s". */
export function formatElapsed(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}
