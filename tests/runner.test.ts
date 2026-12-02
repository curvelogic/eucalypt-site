import { describe, expect, it } from "vitest";
import {
  createRunner,
  formatElapsed,
  playgroundNotes,
  DEFAULT_STEPS,
  NO_LIMIT,
  type RunMessage,
  type WorkerLike,
} from "../src/runner";

/** A stand-in worker: it records what it is sent, and the test answers for it. */
class FakeWorker implements WorkerLike {
  sent: unknown[] = [];
  terminated = false;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage(message: unknown) {
    this.sent.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }
  runs() {
    return this.sent.filter((m) => (m as RunMessage).type === "run") as RunMessage[];
  }
}

function setup() {
  const workers: FakeWorker[] = [];
  const runner = createRunner(() => {
    const w = new FakeWorker();
    workers.push(w);
    return w;
  }, "MODULE");
  workers[0].reply({ type: "ready", formats: ["yaml", "json"] });
  return { runner, workers };
}

const request = { source: "x: 1", format: "yaml", mode: "unit" as const, maxSteps: DEFAULT_STEPS };

describe("runner", () => {
  it("starts a worker from the compiled engine and reports its formats", async () => {
    const { runner, workers } = setup();
    expect(workers[0].sent[0]).toEqual({ type: "init", module: "MODULE" });
    expect(await runner.ready).toEqual(["yaml", "json"]);
  });

  it("passes the run, step limit included, and returns the worker's result unchanged", async () => {
    const { runner, workers } = setup();
    const outcome = runner.run(request);
    expect(runner.busy()).toBe(true);
    const [msg] = workers[0].runs();
    expect(msg).toMatchObject({ ...request, type: "run" });
    const result = { success: true, output: "x: 1\n" };
    workers[0].reply({ type: "result", id: msg.id, result });
    expect(await outcome).toEqual({ kind: "done", result });
    expect(runner.busy()).toBe(false);
  });

  it("stops a long run by replacing the worker, and the next run uses the new one", async () => {
    const { runner, workers } = setup();
    const long = runner.run({ ...request, maxSteps: NO_LIMIT });
    runner.stop();
    expect(await long).toEqual({ kind: "stopped" });
    expect(workers[0].terminated).toBe(true);
    expect(workers).toHaveLength(2);
    expect(workers[1].sent[0]).toEqual({ type: "init", module: "MODULE" });
    expect(runner.busy()).toBe(false);

    const next = runner.run(request);
    const [msg] = workers[1].runs();
    workers[1].reply({ type: "result", id: msg.id, result: { success: true, output: "ok" } });
    expect(await next).toEqual({ kind: "done", result: { success: true, output: "ok" } });
  });

  it("ignores a late reply from a stopped worker", async () => {
    const { runner, workers } = setup();
    void runner.run(request);
    runner.stop();
    const next = runner.run(request);
    workers[0].reply({ type: "result", id: 1, result: { success: true, output: "stale" } });
    expect(runner.busy()).toBe(true);
    workers[1].reply({ type: "result", id: workers[1].runs()[0].id, result: { success: true, output: "fresh" } });
    expect(await next).toEqual({ kind: "done", result: { success: true, output: "fresh" } });
  });

  it("a new run stops the one going", async () => {
    const { runner, workers } = setup();
    const first = runner.run(request);
    const second = runner.run({ ...request, format: "json" });
    expect(await first).toEqual({ kind: "stopped" });
    expect(workers[0].terminated).toBe(true);
    const [msg] = workers[1].runs();
    expect(msg.format).toBe("json");
    workers[1].reply({ type: "result", id: msg.id, result: { success: true, output: "{}" } });
    expect((await second).kind).toBe("done");
  });

  it("stop with nothing running keeps the worker", () => {
    const { runner, workers } = setup();
    runner.stop();
    expect(workers).toHaveLength(1);
    expect(workers[0].terminated).toBe(false);
  });

  it("replaces a worker whose engine trapped", async () => {
    const { runner, workers } = setup();
    const outcome = runner.run(request);
    const result = { success: false, error: { message: "RuntimeError: unreachable" } };
    workers[0].reply({ type: "result", id: workers[0].runs()[0].id, result, broken: true });
    expect(await outcome).toEqual({ kind: "done", result });
    expect(workers[0].terminated).toBe(true);
    expect(workers).toHaveLength(2);
  });

  it("turns a worker crash into an error and starts afresh", async () => {
    const { runner, workers } = setup();
    const outcome = runner.run(request);
    workers[0].onerror?.({ message: "out of memory" } as ErrorEvent);
    expect(await outcome).toEqual({ kind: "done", result: { success: false, error: { message: "out of memory" } } });
    expect(workers).toHaveLength(2);
  });
});

describe("runner, when a worker cannot load", () => {
  it("does not start worker after worker, and tries again only when asked to run", async () => {
    const workers: FakeWorker[] = [];
    const runner = createRunner(() => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    }, "MODULE");
    workers[0].onerror?.({ message: "404" } as ErrorEvent);
    await expect(runner.ready).rejects.toThrow("404");
    expect(workers).toHaveLength(1);
    expect(workers[0].terminated).toBe(true);

    const outcome = runner.run(request);
    expect(workers).toHaveLength(2);
    workers[1].onerror?.({ message: "404" } as ErrorEvent);
    expect(await outcome).toEqual({ kind: "done", result: { success: false, error: { message: "404" } } });
    expect(workers).toHaveLength(2);
  });

  it("treats an engine that fails to start the same way", async () => {
    const workers: FakeWorker[] = [];
    const runner = createRunner(() => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    }, "MODULE");
    workers[0].reply({ type: "failed", message: "CompileError" });
    await expect(runner.ready).rejects.toThrow("CompileError");
    expect(workers).toHaveLength(1);
  });
});

describe("playgroundNotes", () => {
  const engineNote =
    "The step limit is 50000000 steps; evaluate_with_options and evaluate_expr_with_options take a max_steps option to raise it.";

  it("points at the toolbar instead of the WebAssembly API", () => {
    expect(playgroundNotes(["other", engineNote], 50_000_000)).toEqual([
      "other",
      "The step limit is 50,000,000 steps; choose a higher one in the toolbar, or No limit.",
    ]);
  });

  it("says when even No limit was reached", () => {
    expect(playgroundNotes([engineNote], NO_LIMIT)).toEqual([
      "The run reached the most steps the engine allows in the browser.",
    ]);
  });
});

describe("formatElapsed", () => {
  it("shows tenths of a second, then minutes", () => {
    expect(formatElapsed(420)).toBe("0.4 s");
    expect(formatElapsed(12_345)).toBe("12.3 s");
    expect(formatElapsed(125_000)).toBe("2 min 05 s");
  });
});
