// End-to-end checks of the built playground in headless Chromium.
//
//   npm run build && npm run e2e [-- --screenshots DIR]
//
// Serves dist/ with `astro preview` and checks the playground at /play/: the engine version is shown;
// examples run; pasted source and #gh= views of every examples/aoc25 file
// are highlighted exactly as `cargo xtask highlight-html` renders them
// (vendor/fixtures, from scripts/vendor-eucalypt.sh --fixtures); #gh= views
// are read-only, link back to their source and pick out lines; share links
// are compressed and still read the old form. The #gh= checks fetch from
// raw.githubusercontent.com. Code runs in a worker: every example's output
// is the engine's own, and Stop ends a run that never finishes while the
// page stays usable. Runnable blocks in the docs and the homepage
// tour show their pre-rendered output, load no engine until "Run live" is
// turned on, then re-run as the source is edited, and stop when it is
// turned off. The homepage hero goes live on idle and
// re-evaluates its source as it is edited, and its code fits at every width.
// At 390px the header's links collapse into a menu (a disclosure) on the
// homepage and /play, and the docs' Starlight menu carries the same links.
// Then scripts/redirects-e2e.mjs checks the redirect pages for the old
// addresses against the same build.
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { classesByLine, fragmentClasses } from "./fragment-classes.mjs";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");

const root = new URL("..", import.meta.url).pathname;
const engine = JSON.parse(readFileSync(join(root, "vendor/eucalypt.json"), "utf8"));
const fixtures = join(root, "vendor/fixtures");
const shotsArg = process.argv.indexOf("--screenshots");
const shots = shotsArg > 0 ? process.argv[shotsArg + 1] : null;
if (shots) mkdirSync(shots, { recursive: true });

const port = 4173;
const base = `http://localhost:${port}/play/`;
// strictPort: if the port is taken, fail rather than test whatever
// else is listening there (the astro CLI has no --strictPort flag).
const { preview } = await import("astro");
const server = await preview({ root, logLevel: "warn", server: { port }, vite: { preview: { strictPort: true } } });

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${String(e?.message ?? e).split("\n").join("\n     ")}`);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

/** Per-line, per-character innermost ts- class list of the rendered editor. */
async function editorClasses(page) {
  return page.$$eval("#editor-container .cm-content .cm-line", (lines) =>
    lines.map((line) => {
      const out = [];
      const walk = (node, cls) => {
        if (node.nodeType === Node.TEXT_NODE) {
          for (const _ of node.data) out.push(cls);
        } else if (node.nodeType === Node.ELEMENT_NODE && !node.classList.contains("cm-widgetBuffer")) {
          const own = [...node.classList].filter((c) => c.startsWith("ts-")).join(" ");
          for (const child of node.childNodes) walk(child, own || cls);
        }
      };
      for (const child of line.childNodes) walk(child, null);
      return out;
    }),
  );
}

function compareLines(actual, expected) {
  // The renderer drops a file's final newline; CodeMirror shows an empty last line.
  while (actual.length > expected.length && actual[actual.length - 1].length === 0) actual.pop();
  assert(actual.length === expected.length, `rendered ${actual.length} lines, expected ${expected.length}`);
  for (let n = 0; n < expected.length; n++) {
    const a = JSON.stringify(actual[n]);
    const e = JSON.stringify(expected[n]);
    assert(a === e, `line ${n + 1} differs:\n  playground ${a}\n  xtask      ${e}`);
  }
}

function expectedLines(name) {
  const { text, classes } = fragmentClasses(readFileSync(join(fixtures, `${name}.html`), "utf8"));
  return classesByLine(text, classes);
}

const browser = await chromium.launch();
// Tall enough that CodeMirror renders every line of the longest file.
const context = await browser.newContext({
  viewport: { width: 1280, height: 9000 },
  deviceScaleFactor: shots ? 2 : 1,
});
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));
// The overlay goes, then the first run finishes (a #gh= view runs nothing).
const ready = async () => {
  await page.waitForSelector("#loading-overlay", { state: "hidden" });
  await idle();
};
/** Wait for the run that is going, if any, to finish. */
const idle = () => page.waitForFunction(() => document.body.dataset.run !== "running");
/** Press Run and wait for the result. */
async function runIt() {
  await page.click("#run-btn");
  await idle();
}
/** The playground's output, as Copy copies it. */
async function copied() {
  await page.click("#copy-btn");
  return page.evaluate(() => navigator.clipboard.readText());
}
/** Replace the editor's contents with `text`. */
async function typeSource(text) {
  await page.click("#editor-container .cm-content");
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Delete");
  await page.evaluate((t) => navigator.clipboard.writeText(t), text);
  await page.keyboard.press("ControlOrMeta+V");
}

/** A countdown that runs in constant memory for far longer than any test. */
const ENDLESS = "c(n): (n = 0) then(0, c(n - 1))\nx: c(1000000000000)";

// The engine on the page, as the site's inline examples run it, to compare
// the playground's worker against.
const engineMod = await import(join(root, "vendor/engine/eucalypt.js"));
await engineMod.default({ module_or_path: readFileSync(join(root, "vendor/engine/eucalypt_bg.wasm")) });
// A fresh load: a hash-only navigation would instead fire the page's own
// hashchange reload.
async function open(url) {
  await page.goto("about:blank");
  await page.goto(url);
  await ready();
}
const files = readdirSync(fixtures).filter((f) => f.endsWith(".eu")).map((f) => f.slice(0, -3)).sort();

try {
  await check("shows the engine version", async () => {
    await open(base);
    const text = await page.textContent("#engine-version");
    assert(text === `eucalypt ${engine.version} (${engine.commit.slice(0, 7)})`, `version shown as ${text}`);
    assert(/runs in your browser/.test(await page.textContent("#engine-note")), "no note that the engine runs in the browser");
    const href = await page.getAttribute("#engine-version", "href");
    assert(href.endsWith(engine.commit), `version links to ${href}`);
  });

  await check("runs the default example", async () => {
    await runIt();
    const out = await page.textContent("#output");
    assert(out.includes("hello: world"), `output ${out}`);
    assert((await page.textContent("#file-tab")) === "main.eu", "default file tab is not main.eu");
  });

  await check("runs every example in the worker with the engine's own output", async () => {
    const names = await page.$$eval("#example-select option", (os) => os.map((o) => o.value).filter(Boolean));
    assert(names.length > 5, `only ${names.length} examples`);
    for (const name of names) {
      await page.selectOption("#example-select", name);
      await idle();
      const source = await page.evaluate(() => [...document.querySelectorAll("#editor-container .cm-line")].map((l) => l.textContent).join("\n"));
      const format = await page.getAttribute("#format-tabs [aria-checked=true]", "data-fmt");
      const mode = await page.inputValue("#mode-select");
      const want = JSON.parse((mode === "expr" ? engineMod.evaluate_expr : engineMod.evaluate)(source, format));
      assert(want.success, `${name} fails on the engine: ${want.error?.message}`);
      const got = await copied();
      assert(got === want.output, `${name} (${format}) differs:\n  playground ${JSON.stringify(got)}\n  engine     ${JSON.stringify(want.output)}`);
    }
  });

  await check("Stop ends a run that never finishes, and the playground stays usable", async () => {
    await open(base);
    await page.selectOption("#steps-select", "4294967295");
    await typeSource(ENDLESS);
    await page.click("#run-btn");
    assert((await page.textContent("#run-btn")).includes("Stop"), "Run did not become Stop");
    // The page answers while the worker runs, and the time goes up.
    await page.waitForFunction(() => /Running… [1-9]\d*\.\d s/.test(document.querySelector("#status-indicator").textContent));
    const t0 = Date.now();
    await page.evaluate(() => 1);
    assert(Date.now() - t0 < 500, "the page did not answer while a run was going");
    await page.click("#run-btn");
    await idle();
    assert((await page.textContent("#status-indicator")) === "Stopped", await page.textContent("#status-indicator"));
    assert(/^Stopped after/.test(await page.textContent("#error-message")), await page.textContent("#error-message"));
    assert((await page.textContent("#run-btn")).includes("Run"), "Stop did not become Run again");
    // A fresh worker runs the next code.
    await typeSource("x: 6 * 7");
    await runIt();
    const after = await copied();
    assert(/^(---\n)?x: 42\n$/.test(after), `output after Stop: ${JSON.stringify(after)}`);
    assert((await page.textContent("#problems-count")) === "No problems", "the stop is still reported");
  });

  await check("a run over the step limit says how to raise it; Esc stops a run", async () => {
    await open(base);
    await page.selectOption("#steps-select", "1000000");
    await typeSource(ENDLESS);
    await runIt();
    const notes = await page.textContent("#error-notes");
    assert(/step limit is 1,000,000 steps; choose a higher one/.test(notes), `notes: ${notes}`);
    await page.selectOption("#steps-select", "4294967295");
    await page.click("#run-btn");
    await page.waitForFunction(() => document.body.dataset.run === "running");
    await page.keyboard.press("Escape");
    await idle();
    assert((await page.textContent("#status-indicator")) === "Stopped", "Esc did not stop the run");
  });

  await check("colours YAML, JSON and TOML output in either theme; EDN stays plain", async () => {
    const link = (source, format) => base + "#" + Buffer.from(JSON.stringify({ source, format })).toString("base64");
    // The colour of each highlighted run in the output, by its text.
    const runs = () =>
      page.$$eval("#output .cm-line span", (spans) => Object.fromEntries(spans.map((s) => [s.textContent.trim(), getComputedStyle(s).color])));
    // What a Ghost Gum syntax token resolves to in the current theme.
    const token = (name) =>
      page.$eval("#output", (out, name) => {
        const probe = out.appendChild(document.createElement("span"));
        probe.style.color = `var(--gg-sx-${name})`;
        const colour = getComputedStyle(probe).color;
        probe.remove();
        return colour;
      }, name);
    const source = 'service: { name: "web" port: 8080 live: true }';
    const want = { yaml: ["service", "8080"], json: ['"service"', "8080"], toml: ["[service]", "8080"] };
    for (const [format, [key, num]] of Object.entries(want)) {
      await open(link(source, format));
      await page.waitForSelector("#output .cm-line span");
      for (const theme of ["light", "dark"]) {
        await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
        const r = await runs();
        assert(r[key] === (await token("key")), `${format}, ${theme}: key ${key} is ${r[key]}`);
        assert(r[num] === (await token("num")), `${format}, ${theme}: number ${num} is ${r[num]}`);
        const str = format === "yaml" ? null : '"web"';
        if (str) assert(r[str] === (await token("string")), `${format}, ${theme}: string is ${r[str]}`);
      }
      if (shots && format === "toml") await page.screenshot({ path: join(shots, "output-toml-dark.png") });
      await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    }
    await open(link(source, "edn"));
    await page.waitForFunction(() => document.querySelector("#output").textContent.includes("8080"));
    const spans = await page.$$eval("#output .cm-line span", (s) => s.length);
    assert(spans === 0, `EDN output has ${spans} highlighted runs`);
  });

  await check("highlights pasted source as xtask highlight-html does", async () => {
    for (const name of files) {
      const source = readFileSync(join(fixtures, `${name}.eu`), "utf8").replace(/\n+$/, "");
      await page.click("#editor-container .cm-content");
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.press("Delete");
      await page.evaluate((t) => navigator.clipboard.writeText(t), source);
      await page.keyboard.press("ControlOrMeta+V");
      await page.waitForTimeout(50);
      try {
        compareLines(await editorClasses(page), expectedLines(name));
      } catch (e) {
        throw new Error(`${name}.eu: ${e.message}`);
      }
    }
  });

  if (shots) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => document.querySelector(".cm-scroller").scrollTo(0, 0));
    await page.screenshot({ path: join(shots, "pasted.png") });
    await page.setViewportSize({ width: 1280, height: 9000 });
  }

  await check("choosing an example names the file tab after it", async () => {
    await page.selectOption("#example-select", "List Operations");
    const tab = await page.textContent("#file-tab");
    assert(tab === "list-operations.eu", `file tab reads ${tab}`);
  });

  await check("compresses share links and reads them back", async () => {
    await page.click("#share-btn");
    await page.waitForFunction(() => document.querySelector("#share-btn").textContent === "Copied!");
    const hash = await page.evaluate(() => location.hash);
    assert(hash.startsWith("#z="), `hash ${hash.slice(0, 20)}`);
    const before = await page.$$eval("#editor-container .cm-line", (l) => l.map((x) => x.textContent).join("\n"));
    await open(base + hash);
    const after = await page.$$eval("#editor-container .cm-line", (l) => l.map((x) => x.textContent).join("\n"));
    assert(after === before, `shared source did not round-trip: ${before.length} chars became ${after.length}: ${after.slice(0, 80)}`);
  });

  await check("reads share links from before compression", async () => {
    const legacy = Buffer.from(JSON.stringify({ source: "x: 41 + 1", format: "json" })).toString("base64");
    await open(base + "#" + legacy);
    await page.waitForFunction(() => document.querySelector("#output").textContent.includes("42"));
  });

  for (const name of files) {
    await check(`#gh= view of examples/aoc25/${name}.eu matches xtask highlight-html`, async () => {
      await open(`${base}#gh=${engine.repository}/${engine.commit}/examples/aoc25/${name}.eu`);
      await page.waitForSelector("#editor-container .cm-content");
      compareLines(await editorClasses(page), expectedLines(name));
      assert(!(await page.isVisible("#run-btn")), "Run is visible in a repository view");
      assert((await page.getAttribute("#editor-container .cm-content", "contenteditable")) === "false", "view is editable");
    });
  }

  await check("#gh= view picks out lines and links back to them", async () => {
    const path = `${engine.repository}/${engine.commit}/examples/aoc25/day01.eu`;
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(`${base}#gh=${path}&L20-L24`);
    await page.waitForSelector(".cm-picked-line");
    const picked = await page.$$eval(".cm-picked-line", (l) => l.length);
    assert(picked === 5, `${picked} lines picked`);
    const href = await page.getAttribute("#view-source", "href");
    assert(href === `https://github.com/${engine.repository}/blob/${engine.commit}/examples/aoc25/day01.eu#L20-L24`, href);
    const tab = await page.textContent("#file-tab");
    assert(tab === "day01.eu", `file tab reads ${tab}`);
    if (shots) await page.screenshot({ path: join(shots, "gh-view.png") });
    await page.click(".cm-lineNumbers .cm-gutterElement:text-is('26')");
    const hash = await page.evaluate(() => location.hash);
    assert(hash.endsWith("&L26"), `hash after click ${hash}`);
    await page.click(".cm-lineNumbers .cm-gutterElement:text-is('29')", { modifiers: ["Shift"] });
    assert((await page.evaluate(() => location.hash)).endsWith("&L26-L29"), "shift-click did not extend");
  });

  await check("#gh= view shows the file plain when the highlighter fails to load", async () => {
    const grammar = /tree-sitter-eucalypt[^/]*\.wasm/;
    await page.route(grammar, (route) => route.abort());
    try {
      await open(`${base}#gh=${engine.repository}/${engine.commit}/examples/aoc25/day01.eu&L2`);
      await page.waitForSelector("#editor-container .cm-picked-line");
      const text = await page.textContent("#editor-container .cm-line");
      const first = readFileSync(join(root, "vendor/fixtures/day01.eu"), "utf8").split("\n")[0];
      assert(text === first, `first line reads ${text}`);
      assert((await page.$$("#editor-container [class*='ts-']")).length === 0, "the file is highlighted");
      assert(!(await page.isVisible("#view-error")), "an error is shown");
    } finally {
      await page.unroute(grammar);
    }
  });

  await check("#gh= view explains a missing file", async () => {
    await open(`${base}#gh=${engine.repository}/${engine.commit}/no-such-file.eu`);
    const text = await page.textContent("#view-error");
    assert(/not found/.test(text) && /public repositories/.test(text), text);
  });

  await check("#gh= rejects a malformed link", async () => {
    await open(`${base}#gh=not-a-link`);
    assert(/not a valid repository file link/.test(await page.textContent("#view-error")), "no error shown");
  });

  await check("homepage hero switches example and format", async () => {
    await page.goto(new URL("/", base).href);
    await page.click("[data-pick=pipelines]");
    await page.click("#ex-pipelines [data-fmt=json]");
    const out = await page.textContent("#ex-pipelines [data-out=json]");
    assert(out.includes('"ADA"') && out.includes('"GRACE"'), `output ${out}`);
    assert(await page.isHidden("#ex-layers"), "the first example is still shown");
  });

  await check("homepage hero opens its example in the playground", async () => {
    await page.goto(new URL("/", base).href);
    await page.click("[data-pick=generate]");
    await page.click("#ex-generate .ed-foot a");
    await ready();
    await page.waitForFunction(() => document.querySelector("#output").textContent.includes("web-2"));
  });

  await check("homepage hero goes live and re-evaluates as the source changes", async () => {
    await page.goto(new URL("/", base).href);
    // Live on idle, without taking focus.
    await page.waitForSelector("#ex-layers .cm-editor");
    await page.waitForFunction(() => document.querySelector("#ex-layers [data-state]").textContent === "Live");
    const pre = await page.textContent("#ex-layers [data-out=yaml]");
    assert(pre.includes("db.staging"), "pre-rendered output gone before any edit");
    await page.click("#ex-layers .cm-content");
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("\nextra: 6 * 7");
    await page.waitForFunction(() => document.querySelector("#ex-layers [data-live]")?.textContent.includes("extra: 42"));
    assert(await page.isHidden("#ex-layers [data-out=yaml]"), "pre-rendered output still shown after an edit");
    // The format buttons evaluate the edited source.
    await page.click("#ex-layers [data-fmt=json]");
    await page.waitForFunction(() => document.querySelector("#ex-layers [data-live]").textContent.includes('"extra": 42'));
    assert((await page.textContent("#ex-layers .ed-foot [data-cmd]")) === "eu -j layers.eu", "command not switched");
    assert((await page.textContent("#ex-layers [data-fmt=yaml]")).trim() === "YAML", "format button relabelled");
    // A diagnostic, laid out as the command line does, disables the formats.
    await page.click("#ex-layers .cm-content");
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(" + nope");
    await page.waitForFunction(() => document.querySelector("#ex-layers [data-live].err")?.textContent.includes("┌─ layers.eu:"));
    assert(await page.isDisabled("#ex-layers [data-fmt=yaml]"), "formats not disabled on an error");
    assert((await page.textContent("#ex-layers [data-label]")) === "Error", "pane not labelled Error");
    // Another example keeps its pre-rendered output, and its picker works.
    await page.click("[data-pick=pipelines]");
    assert((await page.textContent("#ex-pipelines [data-out=json]")).includes('"ADA"'), "pipelines output lost");
  });

  await check("homepage hero source does not overflow, side by side or stacked", async () => {
    for (const width of [1101, 1280, 1440]) {
      const p = await browser.newPage({ viewport: { width, height: 900 } });
      await p.goto(new URL("/", base).href);
      for (const id of await p.$$eval("[data-pick]", (els) => els.map((e) => e.dataset.pick))) {
        await p.click(`[data-pick=${id}]`);
        const over = await p.$$eval(`#ex-${id} :is(pre, .cm-scroller)`, (els) =>
          els.filter((e) => e.offsetParent && e.scrollWidth > e.clientWidth).map((e) => `${e.className.split(" ")[0]} +${e.scrollWidth - e.clientWidth}px`),
        );
        assert(over.length === 0, `${id} at ${width}px: ${over.join(", ")}`);
        // And once edited, its live output in each format.
        await p.click(`#ex-${id} [data-src]`);
        await p.waitForSelector(`#ex-${id} .cm-editor`);
        await p.click(`#ex-${id} .cm-content`);
        await p.keyboard.press("ControlOrMeta+End");
        await p.keyboard.type(" ");
        await p.waitForSelector(`#ex-${id} [data-live]:not([hidden])`);
        for (const fmt of ["yaml", "json", "toml"]) {
          const button = p.locator(`#ex-${id} [data-fmt=${fmt}]`);
          if (await button.isEnabled()) await button.click();
          await p.waitForTimeout(100);
          const live = await p.$eval(`#ex-${id} [data-live]`, (e) => e.scrollWidth - e.clientWidth);
          assert(live <= 0, `${id} live ${fmt} output at ${width}px: +${live}px`);
        }
      }
      await p.close();
    }
  });

  await check("a docs block too long to run live shows its output and opens in the playground", async () => {
    await page.goto(new URL("/docs/guide/advent-of-code/", base).href);
    const block = page.locator("[data-run]").filter({ hasText: "times(+ 3, 100000, 0)" });
    assert((await block.count()) === 1, `${await block.count()} blocks for times(+ 3, 100000, 0)`);
    assert((await block.locator("[data-run-out]").textContent()).includes("final: 300000"), "no pre-rendered output");
    assert((await block.locator(".gg-run-note").textContent()) === "too long to run live", "no note in place of Run live");
    assert((await block.locator("[data-run-btn]").count()) === 0, "it has a Run live toggle");
    const href = await block.locator("[data-run-link]").getAttribute("href");
    assert(href.startsWith("/play/#z="), `playground link ${href}`);
    // It runs in the playground, at the default limit.
    await open(new URL(href, base).href);
    assert((await copied()).includes("final: 300000"), "the playground did not run it");
  });

  await check("docs blocks show their output and load no engine until Run live", async () => {
    const wasm = [];
    const onRequest = (r) => r.url().endsWith(".wasm") && wasm.push(r.url());
    page.on("request", onRequest);
    await page.goto(new URL("/docs/guide/string-interpolation/", base).href);
    const block = page.locator("[data-run]").first();
    assert((await block.locator("[data-run-out]").textContent()).includes("Hello"), "no pre-rendered output");
    const toggle = page.getByRole("button", { name: "Run live" }).first();
    assert(await toggle.isVisible(), "no Run live toggle");
    assert((await toggle.getAttribute("aria-pressed")) === "false", "Run live is not an unpressed toggle");
    assert((await block.locator("[data-run-link]").getAttribute("href")).startsWith("/play/#z="), "no playground link");
    await page.waitForTimeout(500);
    page.off("request", onRequest);
    assert(wasm.length === 0, `fetched ${wasm.join(", ")} before Run`);
  });

  await check("Run live makes a docs block editable and re-runs it on each edit", async () => {
    await page.goto(new URL("/docs/guide/string-interpolation/", base).href);
    const block = page.locator("[data-run]").first();
    const before = await block.locator("[data-run-link]").getAttribute("href");
    await block.locator("[data-run-btn]").click();
    await page.waitForFunction(() => document.querySelector("[data-run] [data-run-btn]").getAttribute("aria-pressed") === "true");
    const editor = block.locator(".cm-content");
    await editor.waitFor();
    await editor.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("\nadded: 6 * 7");
    await page.waitForFunction(() => document.querySelector("[data-run] .gg-run-live")?.textContent.includes("added: 42"));
    // The link is re-encoded just after the output is shown.
    await page.waitForFunction((h) => document.querySelector("[data-run] [data-run-link]").getAttribute("href") !== h, before);
    await page.keyboard.type("\nbroken: no-such-name");
    await page.waitForFunction(() => document.querySelector("[data-run] .gg-run-live.err")?.textContent.includes("no-such-name"));
  });

  await check("Run live turns off from the keyboard, keeping the last output, and on again", async () => {
    await page.goto(new URL("/docs/guide/string-interpolation/", base).href);
    const block = page.locator("[data-run]").first();
    const toggle = block.getByRole("button", { name: "Run live" });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("[data-run] [data-run-btn]").getAttribute("aria-pressed") === "true");
    await block.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("\nadded: 6 * 7");
    await page.waitForFunction(() => document.querySelector("[data-run] .gg-run-live")?.textContent.includes("added: 42"));
    // Off: the output stays, the source is read-only and nothing re-runs.
    await toggle.focus();
    await page.keyboard.press("Space");
    assert((await toggle.getAttribute("aria-pressed")) === "false", "Space did not turn live mode off");
    assert((await block.locator(".cm-content").getAttribute("contenteditable")) === "false", "source still editable when off");
    assert((await block.locator(".gg-run-live").textContent()).includes("added: 42"), "last output lost when off");
    await block.locator(".cm-content").click();
    await page.keyboard.type("more: 1");
    assert(!(await block.locator(".cm-content").textContent()).includes("more: 1"), "typed into the source when off");
    // On again: editable, and it evaluates at once.
    await toggle.focus();
    await page.keyboard.press("Enter");
    assert((await toggle.getAttribute("aria-pressed")) === "true", "Enter did not turn live mode on again");
    await block.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("\nagain: 2 + 2");
    await page.waitForFunction(() => document.querySelector("[data-run] .gg-run-live")?.textContent.includes("again: 4"));
  });

  await check("homepage tour cards run in place", async () => {
    await page.goto(new URL("/#tour", base).href);
    const card = page.locator(".tcard[data-run]").first();
    await card.locator("[data-run-btn]").click();
    await card.locator(".cm-content").waitFor();
    await card.locator(".gg-run-live").waitFor();
  });

  await check("at 390px the header's links collapse into a menu on home, /play and the docs", async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p = await ctx.newPage();
    for (const path of ["/", "/play/"]) {
      await p.goto(new URL(path, base).href);
      assert(await p.locator(".gg-nav").isHidden(), `${path}: header links still shown`);
      const button = p.getByRole("button", { name: "Menu" });
      assert(await button.isVisible(), `${path}: no menu button`);
      assert((await button.getAttribute("aria-expanded")) === "false", `${path}: menu not collapsed`);
      const panel = p.locator(`#${await button.getAttribute("aria-controls")}`);
      assert(await panel.isHidden(), `${path}: menu panel shown before a press`);
      // Keyboard: Enter opens it, its links are reachable, Escape closes it.
      await button.focus();
      await p.keyboard.press("Enter");
      assert((await button.getAttribute("aria-expanded")) === "true", `${path}: Enter did not open the menu`);
      assert(await panel.getByRole("link", { name: /Playground/ }).isVisible(), `${path}: no Playground link in the menu`);
      assert(await panel.locator("gg-theme-select select").isVisible(), `${path}: no theme select in the menu`);
      await p.keyboard.press("Tab");
      assert(await p.evaluate(() => document.activeElement?.closest("[data-menu]") !== null), `${path}: Tab does not reach the menu`);
      await p.keyboard.press("Escape");
      assert((await button.getAttribute("aria-expanded")) === "false" && (await panel.isHidden()), `${path}: Escape did not close the menu`);
      assert(await button.evaluate((b) => b === document.activeElement), `${path}: focus not back on the menu button`);
      // A click outside closes it too.
      await button.click();
      await p.mouse.click(200, 800);
      assert(await panel.isHidden(), `${path}: a click outside did not close the menu`);
      // Widening past the breakpoint closes it, and the links return.
      await button.click();
      await p.setViewportSize({ width: 1000, height: 844 });
      // Hidden when wide, so out of the accessibility tree: find it by its hook.
      const hook = p.locator("[data-menu-btn]");
      await p.waitForFunction(() => document.querySelector("[data-menu-btn]").getAttribute("aria-expanded") === "false", null, { timeout: 2000 }).catch(() => {});
      assert((await hook.getAttribute("aria-expanded")) === "false" && (await panel.isHidden()), `${path}: widening did not close the menu`);
      assert(await p.locator(".gg-nav").isVisible(), `${path}: header links not back when wide`);
      await p.setViewportSize({ width: 390, height: 844 });
    }
    // The docs keep Starlight's menu, which carries the same links.
    await p.goto(new URL("/docs/guide/string-interpolation/", base).href);
    await p.locator(".sl-menu-button").click();
    assert(await p.locator("#starlight__sidebar").getByRole("link", { name: /Playground/ }).isVisible(), "docs menu has no Playground link");
    // Nothing overflows the narrowest phone.
    await p.setViewportSize({ width: 320, height: 700 });
    for (const path of ["/", "/play/", "/docs/"]) {
      await p.goto(new URL(path, base).href);
      const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(over <= 0, `${path} at 320px overflows by ${over}px`);
    }
    await ctx.close();
  });

  await check("theme is light by default, and a choice carries to the docs", async () => {
    const fresh = await browser.newContext({ colorScheme: "dark" });
    const p = await fresh.newPage();
    await p.goto(new URL("/", base).href);
    assert((await p.getAttribute("html", "data-theme")) === "light", "not light by default on a dark system");
    await p.selectOption("gg-theme-select select", "dark");
    await p.goto(new URL("/docs/", base).href);
    assert((await p.getAttribute("html", "data-theme")) === "dark", "dark not remembered on the docs");
    assert((await p.inputValue("gg-theme-select select")) === "dark", "docs select does not show dark");
    await p.selectOption("gg-theme-select select", "auto");
    await p.goto(new URL("/play/", base).href);
    assert((await p.getAttribute("html", "data-theme")) === "dark", "auto does not follow a dark system");
    await fresh.close();
  });

  await check("format tabs rerun the code; errors go to the problems panel", async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(base);
    await page.click("#format-tabs [data-fmt=json]");
    assert((await page.textContent("#output-label")) === "output.json", await page.textContent("#output-label"));
    await page.waitForFunction(() => document.querySelector("#output").textContent.includes('"hello": "world"'));
    await page.click("#editor-container .cm-content");
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("x: no-such-name");
    await runIt();
    assert((await page.textContent("#problems-count")) === "1 error", await page.textContent("#problems-count"));
    assert(await page.isVisible("#error-message"), "the error is not shown");
    assert(await page.isHidden("#output"), "the output is still shown");
    await page.setViewportSize({ width: 1280, height: 9000 });
  });

  await check("Share is a secondary button in the header", async () => {
    await open(base);
    const style = await page.$eval("#share-btn", (b) => {
      const s = getComputedStyle(b);
      const probe = document.body.appendChild(document.createElement("i"));
      probe.style.color = "var(--gg-line-strong)";
      const want = getComputedStyle(probe).color;
      probe.remove();
      return { inHeader: !!b.closest(".gg-site-header"), size: s.fontSize, weight: s.fontWeight, border: s.borderTopColor, want };
    });
    assert(style.inHeader, "Share is not in the header");
    assert(style.size === "14px" && style.weight === "600", `Share is ${style.size} weight ${style.weight}`);
    assert(style.border === style.want, `Share border ${style.border}, not ${style.want}`);
  });

  await check("/play fits phone widths without sideways overflow", async () => {
    const phone = await browser.newContext({ viewport: { width: 320, height: 640 } });
    const p = await phone.newPage();
    try {
      for (const width of [320, 360, 375, 390, 414]) {
        await p.setViewportSize({ width, height: 740 });
        await p.goto("about:blank");
        await p.goto(base);
        await p.waitForSelector("#loading-overlay", { state: "hidden" });
        const over = await p.evaluate(() => {
          const out = [];
          if (document.documentElement.scrollWidth > innerWidth) out.push(`page ${document.documentElement.scrollWidth}`);
          for (const el of document.querySelectorAll(".gg-site-header, .gg-site-header *, #toolbar, #toolbar *, #status-bar, #status-bar *, .tabs, .tabs *")) {
            const r = el.getBoundingClientRect();
            if (r.width && r.right > innerWidth + 0.5) out.push(`${el.id ? "#" + el.id : el.className || el.tagName} ends at ${Math.round(r.right)}`);
            if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible" && !el.matches(".sr-only, #engine-version"))
              out.push(`${el.id || el.className || el.tagName} scrolls by ${el.scrollWidth - el.clientWidth}`);
          }
          return out;
        });
        assert(over.length === 0, `at ${width}: ${over.slice(0, 5).join("; ")}`);
      }
    } finally {
      await phone.close();
    }
  });

  await check("on a phone, a long program scrolls by touch in the source and output panes", async () => {
    const longest = files
      .map((name) => [name, readFileSync(join(fixtures, `${name}.eu`), "utf8")])
      .sort((a, b) => b[1].split("\n").length - a[1].split("\n").length)[0][0];
    const typed = Array.from({ length: 120 }, (_, i) => `line${i}: ${i}`).join("\n");
    const views = [
      { name: `#gh= view of ${longest}.eu`, url: `${base}#gh=${engine.repository}/${engine.commit}/examples/aoc25/${longest}.eu`, panes: ["#editor-container"] },
      { name: "typed-in program", url: base + "#" + Buffer.from(JSON.stringify({ source: typed, format: "yaml" })).toString("base64"), panes: ["#editor-container", "#output"] },
    ];
    for (const device of ["iPhone 13", "Pixel 7"]) {
      const phone = await browser.newContext({ ...devices[device], deviceScaleFactor: shots ? undefined : 1 });
      const p = await phone.newPage();
      const touch = await phone.newCDPSession(p);
      try {
        for (const view of views) {
          await p.goto(view.url);
          await p.waitForSelector("#loading-overlay", { state: "hidden" });
          await p.waitForFunction(() => document.body.dataset.run !== "running");
          await p.waitForSelector("#output .cm-line, body.viewing #editor-container .cm-line");
          for (const pane of view.panes) {
            const where = `${device}, ${view.name}, ${pane}`;
            const box = await p.$eval(`${pane} .cm-scroller`, (s) => {
              const r = s.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom, vh: innerHeight, more: s.scrollHeight - s.clientHeight };
            });
            assert(box.bottom <= box.vh + 0.5, `${where}: the pane ends at ${Math.round(box.bottom)}, below the screen (${box.vh})`);
            assert(box.more > 0, `${where}: the code is not longer than its pane, so nothing is checked`);
            // A finger drags the code up.
            const x = Math.round(box.x + box.width / 2);
            const y = Math.round(box.y + box.height * 0.8);
            await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
            for (let i = 1; i <= 10; i++) {
              await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - i * Math.floor((box.height * 0.6) / 10) }] });
            }
            await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            await p.waitForFunction((pane) => document.querySelector(`${pane} .cm-scroller`).scrollTop > 0, pane, { timeout: 3000 }).catch(() => {
              throw new Error(`${where}: a touch swipe did not scroll the code`);
            });
            // The last line can be brought into sight.
            await p.$eval(`${pane} .cm-scroller`, (s) => (s.scrollTop = s.scrollHeight));
            await p.waitForTimeout(100);
            const last = await p.$eval(`${pane} .cm-content`, (c) => {
              const lines = c.querySelectorAll(".cm-line");
              return lines[lines.length - 1].getBoundingClientRect().bottom;
            });
            assert(last <= box.vh + 0.5, `${where}: the last line stays below the screen, at ${Math.round(last)}`);
          }
          if (shots) await p.screenshot({ path: join(shots, `phone-scroll-${device.replace(/\W+/g, "-")}-${view.panes.length > 1 ? "play" : "gh"}.png`) });
        }
      } finally {
        await phone.close();
      }
    }
  });

  await check("/play does not scroll sideways at tablet and desktop widths", async () => {
    for (const width of [768, 772, 901, 1024, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await open(base);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert(over <= 0, `${over}px wider than the screen at ${width}`);
    }
    await page.setViewportSize({ width: 1280, height: 9000 });
  });

  await check("no page errors", async () => {
    assert(pageErrors.length === 0, pageErrors.join("\n"));
  });
} finally {
  await browser.close();
  await server.stop();
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");

// The redirect pages for the old addresses, against the same build.
console.log("\nredirects from the old addresses:");
const { spawnSync } = await import("node:child_process");
const redirectArgs = shots ? ["--report", join(shots, "redirects.json")] : [];
const redirectRun = spawnSync(process.execPath, [join(root, "scripts/redirects-e2e.mjs"), ...redirectArgs], { stdio: "inherit" });
process.exit(redirectRun.status ?? 1);
