/**
 * Eucalypt Playground — entry point.
 *
 * Wires together the editor, evaluator, examples, and sharing; or, for a
 * `#gh=` link, a read-only view of a repository file.
 */

import "../styles/playground.css";
import "../vendor/highlight.css";
import engine from "../vendor/eucalypt.json";
import { createRunner, formatElapsed, playgroundNotes, DEFAULT_STEPS, STEP_LIMITS, type Runner } from "./runner";
import { createEditor, createViewer } from "./editor";
import { createOutputView, type OutputView } from "./output";
import { EXAMPLES, exampleFileName } from "./examples";
import { decodeState, writeStateToUrl, copyShareLink } from "./share";
import { fetchGitHubFile, fileName, gitHubHash, parseGitHubLink, sourceUrl, type GitHubFile } from "./github";
import { loadHighlighter } from "./highlight/browser";
import type { EuHighlighter } from "./highlight/core";
import { EditorView } from "@codemirror/view";

// ── DOM references ────────────────────────────────────────────────────────────

const loadingOverlay = document.getElementById("loading-overlay")!;
const editorContainer = document.getElementById("editor-container")!;
const outputEl = document.getElementById("output")!;
const errorPanel = document.getElementById("error-panel")!;
const problemsCount = document.getElementById("problems-count")!;
const outputLabel = document.getElementById("output-label")!;
const copyBtn = document.getElementById("copy-btn") as HTMLButtonElement;
const engineState = document.getElementById("engine-state")!;
const errorMessage = document.getElementById("error-message")!;
const errorNotes = document.getElementById("error-notes")!;
const statusIndicator = document.getElementById("status-indicator")!;
const runBtn = document.getElementById("run-btn")! as HTMLButtonElement;
const runLabel = document.getElementById("run-label")!;
const stepsSelect = document.getElementById("steps-select") as HTMLSelectElement;
const shareBtn = document.getElementById("share-btn")! as HTMLButtonElement;
const formatTabs = document.getElementById("format-tabs")!;
const exampleSelect = document.getElementById("example-select") as HTMLSelectElement;
const modeSelect = document.getElementById("mode-select") as HTMLSelectElement;
const fileTab = document.getElementById("file-tab")!;

// ── State ─────────────────────────────────────────────────────────────────────

let editor: EditorView | null = null;
let output: OutputView | null = null;
let runner: Runner | null = null;
let format = "yaml";
/** Counts runs, so only the latest one updates the page. */
let generation = 0;
let ticker: ReturnType<typeof setInterval> | undefined;

/** File extensions for the output tab's name. */
const EXTENSIONS: Record<string, string> = { text: "txt" };

function setFormat(f: string): void {
  format = f;
  for (const tab of formatTabs.querySelectorAll<HTMLButtonElement>("[data-fmt]")) {
    tab.setAttribute("aria-checked", String(tab.dataset.fmt === f));
  }
}

function getSource(): string {
  return editor?.state.doc.toString() ?? "";
}

function setSource(source: string): void {
  if (!editor) return;
  editor.dispatch({
    changes: { from: 0, to: editor.state.doc.length, insert: source },
  });
}

function getMode(): "unit" | "expr" {
  return modeSelect?.value === "expr" ? "expr" : "unit";
}

// ── Evaluation ────────────────────────────────────────────────────────────────

/**
 * Run the code in the evaluator worker. The page stays responsive while it
 * runs: Run becomes Stop, and the status shows the time so far. A run
 * started while another is going (Ctrl/Cmd+Enter, a format tab, an
 * example) replaces it.
 */
async function runCode(): Promise<void> {
  if (!runner) return;
  const run = ++generation;
  const source = getSource();
  const mode = getMode();
  const fmt = format;
  const maxSteps = Number(stepsSelect.value) || DEFAULT_STEPS;
  outputLabel.textContent = `output.${EXTENSIONS[fmt] ?? fmt}`;

  // Persist state in URL
  void writeStateToUrl({ source, format: fmt, mode });

  const started = performance.now();
  const elapsed = () => formatElapsed(performance.now() - started);
  setRunning(true);
  clearInterval(ticker);
  statusIndicator.textContent = "";
  statusIndicator.className = "running";
  ticker = setInterval(() => {
    statusIndicator.textContent = `Running… ${elapsed()}`;
  }, 100);

  const outcome = await runner.run({ source, format: fmt, mode, maxSteps });
  if (run !== generation) return;
  clearInterval(ticker);
  setRunning(false);
  const took = performance.now() - started;
  // A quick run shows just its tick, as before; a slow one, its time too.
  const time = took >= 1000 ? ` ${formatElapsed(took)}` : "";

  if (outcome.kind === "stopped") {
    output?.show("", fmt);
    outputEl.classList.add("hidden");
    showProblems(`Stopped after ${elapsed()}, before the run finished.`);
    statusIndicator.textContent = "Stopped";
    statusIndicator.className = "error";
    return;
  }
  const result = outcome.result;
  if (result.success && result.output !== undefined) {
    output?.show(result.output, fmt);
    outputEl.classList.remove("hidden");
    showProblems(null);
    statusIndicator.textContent = `✓${time}`;
    statusIndicator.className = "success";
  } else {
    output?.show("", fmt);
    outputEl.classList.add("hidden");
    showProblems(result.error?.message ?? "No output", playgroundNotes(result.error?.notes ?? [], maxSteps));
    statusIndicator.textContent = `✗${time}`;
    statusIndicator.className = "error";
  }
}

/** Stop the run that is going; the page shows that it stopped. */
function stopRun(): void {
  runner?.stop();
}

/** Run becomes Stop while a run is going; the page's state is on <body> for the tests. */
function setRunning(on: boolean): void {
  document.body.dataset.run = on ? "running" : "idle";
  runBtn.classList.toggle("stop", on);
  runBtn.title = on ? "Stop the run (Esc)" : "Run (Ctrl+Enter)";
  runLabel.textContent = on ? "■ Stop" : "▶ Run";
}

/** Show an error and its notes in the problems panel, or clear it. */
function showProblems(message: string | null, notes: string[] = []): void {
  document.body.classList.toggle("has-problems", message !== null);
  errorPanel.classList.toggle("hidden", message === null);
  problemsCount.textContent = message === null ? "No problems" : "1 error";
  errorMessage.textContent = message ?? "";
  errorNotes.textContent = notes.join("\n");
  errorNotes.style.display = notes.length ? "block" : "none";
}

// ── Examples ──────────────────────────────────────────────────────────────────

function populateExamples(): void {
  for (const example of EXAMPLES) {
    const option = document.createElement("option");
    option.value = example.name;
    option.textContent = example.name;
    exampleSelect.appendChild(option);
  }

  exampleSelect.addEventListener("change", () => {
    const name = exampleSelect.value;
    if (!name) return;
    const example = EXAMPLES.find((e) => e.name === name);
    if (example) {
      fileTab.textContent = exampleFileName(example.name);
      setSource(example.source);
      setFormat(example.format);
      modeSelect.value = example.mode ?? "unit";
      void runCode();
    }
    exampleSelect.value = "";
  });
}

// ── Format selector ───────────────────────────────────────────────────────────

/** One tab per format the engine offers; choosing one runs the code in it. */
function populateFormats(formats: string[]): void {
  formatTabs.replaceChildren(
    ...formats.map((fmt) => {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "fmt";
      tab.setAttribute("role", "radio");
      tab.dataset.fmt = fmt;
      tab.textContent = fmt.toUpperCase();
      tab.addEventListener("click", () => {
        setFormat(fmt);
        void runCode();
      });
      return tab;
    }),
  );
  setFormat("yaml");
}

// ── Step limit ────────────────────────────────────────────────────────────────

/** The step limits on offer; the playground's default is far above the inline examples'. */
function populateSteps(): void {
  stepsSelect.replaceChildren(
    ...STEP_LIMITS.map(([steps, label]) => {
      const option = document.createElement("option");
      option.value = String(steps);
      option.textContent = label;
      return option;
    }),
  );
  stepsSelect.value = String(DEFAULT_STEPS);
}

// ── Engine ────────────────────────────────────────────────────────────────────

/**
 * Compile the engine once and start the evaluator worker
 * (src/eval-worker.ts) from it; Stop starts a fresh worker from the same
 * compiled module.
 */
async function startRunner(): Promise<void> {
  // The same URL the engine's own loader uses (src/live.ts), so the hero and the docs share the download.
  const wasmUrl = new URL("../vendor/engine/eucalypt_bg.wasm", import.meta.url);
  let module: WebAssembly.Module;
  try {
    module = await WebAssembly.compileStreaming(fetch(wasmUrl));
  } catch {
    // A server that does not send application/wasm.
    module = await WebAssembly.compile(await (await fetch(wasmUrl)).arrayBuffer());
  }
  const spawn = () => new Worker(new URL("./eval-worker.ts", import.meta.url), { type: "module" });
  runner = createRunner(spawn, module);
  await runner.ready;
}

// ── Share ─────────────────────────────────────────────────────────────────────

shareBtn.addEventListener("click", async () => {
  try {
    await copyShareLink({ source: getSource(), format, mode: getMode() });
    shareBtn.textContent = "Copied!";
  } catch {
    shareBtn.textContent = "Link in address bar";
  }
  setTimeout(() => {
    shareBtn.textContent = "Share";
  }, 2000);
});

copyBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(output?.view.state.doc.toString() ?? "");
    copyBtn.textContent = "Copied!";
  } catch {
    copyBtn.textContent = "Not copied";
  }
  setTimeout(() => {
    copyBtn.textContent = "Copy";
  }, 2000);
});

// ── Engine version ────────────────────────────────────────────────────────────

function showEngineVersion(): void {
  const el = document.getElementById("engine-version") as HTMLAnchorElement;
  el.textContent = `eucalypt ${engine.version} (${engine.commit.slice(0, 7)})`;
  el.href = `https://github.com/${engine.repository}/tree/${engine.commit}`;
  el.title = `Engine and grammar ${engine.grammar_version} built from ${engine.repository} at ${engine.commit}`;
}

/** The highlighter, or null if it fails to load: code is then shown plain. */
function highlighterOrNull(): Promise<EuHighlighter | null> {
  return loadHighlighter().catch((e) => {
    console.error("Highlighting unavailable:", e);
    return null;
  });
}

// ── Repository file view ──────────────────────────────────────────────────────

async function initViewer(file: GitHubFile): Promise<void> {
  document.body.classList.add("viewing");
  const title = document.getElementById("view-title")!;
  const source = document.getElementById("view-source") as HTMLAnchorElement;
  const errorEl = document.getElementById("view-error")!;
  fileTab.textContent = fileName(file);
  title.textContent = `${file.owner}/${file.repo} · ${file.ref} · ${file.path}`;
  source.href = sourceUrl(file);
  document.title = `${file.path} · Eucalypt Playground`;
  try {
    engineState.textContent = "Read-only";
    const [highlighter, text] = await Promise.all([highlighterOrNull(), fetchGitHubFile(file)]);
    createViewer(editorContainer, text, highlighter, file.lines, (lines) => {
      const picked = { ...file, lines };
      history.replaceState(null, "", "#" + gitHubHash(picked));
      source.href = sourceUrl(picked);
    });
  } catch (e) {
    errorEl.textContent = e instanceof Error ? e.message : String(e);
    errorEl.classList.remove("hidden");
  }
  loadingOverlay.style.display = "none";
}

// ── Initialisation ────────────────────────────────────────────────────────────

async function initPlayground(hash: string): Promise<void> {
  // URL hash takes precedence over the default example
  const urlState = hash ? await decodeState(hash) : null;
  const initialExample = EXAMPLES[0];
  const initialSource = urlState?.source ?? initialExample.source;
  const initialFormat = urlState?.format ?? initialExample.format;
  const initialMode = urlState?.mode ?? initialExample.mode ?? "unit";

  const [highlighter] = await Promise.all([
    highlighterOrNull(),
    startRunner(),
  ]);
  editor = createEditor(editorContainer, initialSource, highlighter, () => void runCode());
  output = createOutputView(outputEl);
  runBtn.addEventListener("click", () => (runner?.busy() ? stopRun() : void runCode()));
  document.addEventListener("keydown", (e) => {
    // Not when the editor used Esc itself (to close its search or completions).
    if (e.key === "Escape" && !e.defaultPrevented && runner?.busy()) stopRun();
  });

  populateFormats(await runner!.ready);
  populateSteps();
  populateExamples();
  setFormat(initialFormat);
  modeSelect.value = initialMode;
  if (/Mac|iPhone|iPad/.test(navigator.platform)) document.getElementById("run-key")!.textContent = "⌘↵";
  engineState.textContent = "Engine ready";
  engineState.className = "ready";

  loadingOverlay.style.display = "none";

  // Open with the output already there, as the design has it.
  void runCode();
}

async function init(): Promise<void> {
  showEngineVersion();
  const hash = window.location.hash.slice(1);
  // A link pasted into the address bar replaces the page's content.
  window.addEventListener("hashchange", () => window.location.reload());
  if (hash.startsWith("gh=")) {
    const file = parseGitHubLink(hash.slice(3));
    if (file) return initViewer(file);
    document.body.classList.add("viewing");
    const errorEl = document.getElementById("view-error")!;
    errorEl.textContent =
      "This link is not a valid repository file link. The form is #gh=<owner>/<repo>/<ref>/<path>.eu, " +
      "optionally followed by &L<n> or &L<n>-L<m>.";
    errorEl.classList.remove("hidden");
    loadingOverlay.style.display = "none";
    return;
  }
  return initPlayground(hash);
}

init().catch((err) => {
  console.error("Failed to initialise playground:", err);
  const loadingText = document.getElementById("loading-text");
  if (loadingText) {
    loadingText.textContent = `Failed to load: ${String(err)}`;
    loadingText.style.color = "#f87171";
  }
});
