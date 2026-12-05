// The reading benchmark (bench/README.md): pages with a known right answer, read by local models as Inktyset reads
// a page (src/model.ts read(): its instructions, temperature 0, thinking off, at most 4096 tokens written), timed,
// and scored as Compare models scores a reading against a checked page (src/diff.ts distance).
//   node tools/bench.ts [--pages id,id] [--models text] [--ctx 12288] [--engine path/to/llama-server] [--size 1600]
//   node tools/bench.ts --rescore bench/runs/<time>     (the scores of a run again, from its saved texts)
// --models keeps the models whose name contains the text (any case). --size: the page's long side in pixels, 1600 as
// Inktyset sends it (more: a closer look, and more of the picture's tokens; past 4096 of them, add --image-max-tokens).
// --think: the model thinks before it writes (up to 12288 tokens in all; give it --ctx 20480).
// --zoom: the model may look closer at parts of the page (a "zoom" tool: the part rendered again from the PDF, its
// long side 1600), up to 6 times a page; best with --think, and a context of 32768.
// --run <name>: read with a llamatop run, through llamatop's gateway (src/llamatop.ts), instead of models.json.
//
// Two scores, each the share of tokens that differ from the page's answer (0% the same), as Compare models shows
// them: "off" on the whole LaTeX; "content off" on what it says, the layout aside (src/score.ts: the math parsed by
// KaTeX), so a misread symbol isn't drowned by a choice between align* and $...$ lines; and the formulas of the
// answer found exactly in the reading.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { programPath } from "../src/components.ts";
import { distance } from "../src/diff.ts";
import { mtpArgs, splitArgs } from "../src/llamacpp.ts";
import { effortOff, templateEffortOff } from "../src/gguf.ts";
import { chatTemplate, gateway } from "../src/llamatop.ts";
import { pageMessages } from "../src/model.ts";
import { cleanLatex, PROMPT } from "../src/pipeline.ts";
import { scorePage } from "../src/score.ts";

const BENCH = fileURLToPath(new URL("../bench/", import.meta.url));
const run = promisify(execFile);

interface Page {
  id: string;
  about: string;
  pdf: string;
  sha256: string;
}
interface ModelEntry {
  name: string;
  model: string;
  mmproj: string;
  /** More options for llama-server, typed as on its command line. */
  args?: string;
}

const { values } = parseArgs({
  options: {
    pages: { type: "string" },
    models: { type: "string" },
    ctx: { type: "string", default: "12288" },
    engine: { type: "string" },
    rescore: { type: "string" },
    size: { type: "string", default: "1600" },
    think: { type: "boolean", default: false },
    zoom: { type: "boolean", default: false },
    run: { type: "string" },
  },
});
const home = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

const score = (text: string, right: string) => {
  const said = scorePage(text, right);
  return { off: distance(text, right), contentOff: said.off, formulas: said.formulas };
};

const pages = (JSON.parse(readFileSync(join(BENCH, "pages.json"), "utf8")) as Page[]).filter(
  (p) => !values.pages || values.pages.split(",").includes(p.id),
);
// (a run scored again needs neither models nor an engine)
const reading = !values.rescore;
const own = reading && !values.run; // an engine of our own (else a llamatop run's)
const modelsFile = join(BENCH, "models.json");
if (own && !existsSync(modelsFile)) {
  console.error(
    "no bench/models.json: copy bench/models.example.json and point it at this computer's models",
  );
  process.exit(2);
}
const models = (own ? (JSON.parse(readFileSync(modelsFile, "utf8")) as ModelEntry[]) : [])
  .filter((m) => !values.models || m.name.toLowerCase().includes(values.models.toLowerCase()))
  .map((m) => ({ ...m, model: home(m.model), mmproj: home(m.mmproj), args: splitArgs(m.args ?? "") }));
const userData = process.env.INKTYSET_USERDATA ?? join(homedir(), ".config", "Inktyset");
const server = own ? (values.engine ?? (await programPath(userData, "engine"))) : null;
if (own && !server) {
  console.error(`no engine: --engine, or download it in Inktyset (looked in ${userData})`);
  process.exit(2);
}
if (own && (!pages.length || !models.length)) {
  console.error("no pages or no models to run");
  process.exit(2);
}

// ------------------------------------------------------------------------------------------------ the pages

/**
 * The page as Inktyset sends it: its PDF (downloaded once, checked) rendered as a JPEG, long side 1600 (or --size),
 * 0.92.
 */
async function pagePicture(p: Page): Promise<Buffer> {
  const cache = join(BENCH, "cache");
  mkdirSync(cache, { recursive: true });
  const pdf = join(cache, `${p.id}.pdf`);
  const size = Number(values.size);
  const name = size === 1600 ? p.id : `${p.id}-${size}`;
  const jpg = join(cache, `${name}.jpg`);
  if (!existsSync(jpg)) {
    if (!existsSync(pdf)) {
      const r = await fetch(p.pdf);
      if (!r.ok) throw new Error(`${p.id}: ${r.status} ${p.pdf}`);
      const bytes = Buffer.from(await r.arrayBuffer());
      const sum = createHash("sha256").update(bytes).digest("hex");
      if (sum !== p.sha256) throw new Error(`${p.id}: the PDF isn't the one listed (sha256 ${sum})`);
      await writeFile(pdf, bytes);
    }
    const out = join(cache, name);
    await run("pdftoppm", [
      "-jpeg",
      "-jpegopt",
      "quality=92",
      "-scale-to",
      String(size),
      "-singlefile",
      pdf,
      out,
    ]);
  }
  return await readFile(jpg);
}

const answer = (p: Page) => {
  const f = join(BENCH, "answers", `${p.id}.tex`);
  return existsSync(f) ? readFileSync(f, "utf8") : null;
};

// ------------------------------------------------------------------------------------------------ the engine

/** The graphics card with the most memory (Linux, amdgpu): how much of it is in use, in MiB; null elsewhere. */
const vramFile = (() => {
  try {
    const cards = readdirSync("/sys/class/drm").filter((c) => /^card\d+$/.test(c));
    const total = (c: string) =>
      Number(readFileSync(`/sys/class/drm/${c}/device/mem_info_vram_total`, "utf8"));
    const best = cards
      .filter((c) => existsSync(`/sys/class/drm/${c}/device/mem_info_vram_used`))
      .sort((a, b) => total(b) - total(a))[0];
    return best ? `/sys/class/drm/${best}/device/mem_info_vram_used` : null;
  } catch {
    return null;
  }
})();
const vramMiB = () => (vramFile ? Math.round(Number(readFileSync(vramFile, "utf8")) / 2 ** 20) : null);

function freePort(): Promise<number> {
  return new Promise((ok) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => ok(port));
    });
  });
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** An engine as Inktyset starts it (src/model.ts), with the model's options; resolves once it answers /health. */
async function start(m: (typeof models)[number], logs: string) {
  const port = await freePort();
  const extra = [...m.args, ...(await mtpArgs(server!, m.model, m.args))]; // guessing ahead, as Inktyset does
  const c = extra.findLastIndex((a) => a === "-c" || a === "--ctx-size");
  const ctx = c >= 0 ? Number(extra[c + 1]) : Number(values.ctx);
  const args = ["-m", m.model, "--mmproj", m.mmproj, "-c", String(ctx), "-np", "1", "--host", "127.0.0.1"];
  args.push("--port", String(port), "--jinja", "--no-webui", ...extra);
  const log = openSync(join(logs, `${slug(m.name)}.log`), "w");
  const t0 = Date.now();
  const proc = spawn(server!, args, { stdio: ["ignore", log, log] });
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`the engine exited (${proc.exitCode}): see its log`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { proc, url: `http://127.0.0.1:${port}/v1`, loadSecs: (Date.now() - t0) / 1000, args: extra, ctx };
}

function stop(proc: ChildProcess) {
  return new Promise<void>((ok) => {
    if (proc.exitCode !== null) return ok();
    const kill = setTimeout(() => proc.kill("SIGKILL"), 10_000);
    proc.once("exit", () => {
      clearTimeout(kill);
      ok();
    });
    proc.kill();
  });
}

/** Where to ask: an engine of ours, or a llamatop run (its gateway's key, and the run's name). */
interface Endpoint {
  url: string;
  key?: string;
  model?: string;
}

const MAX_ZOOMS = 6;
const ZOOM_TOOL = {
  type: "function",
  function: {
    name: "zoom",
    description:
      "Look closer at part of the page: that part is shown again, larger and sharper. Use it where the writing is " +
      "small, crowded or unclear (indices, exponents, primes, signs, a letter that could be another) before " +
      `writing it down; at most ${MAX_ZOOMS} times a page.`,
    parameters: {
      type: "object",
      properties: {
        box: {
          type: "array",
          items: { type: "number" },
          description:
            "[x1, y1, x2, y2]: the part to look at, from 0 to 1000 across the page's width and down its height " +
            "(0, 0 the top left corner)",
        },
      },
      required: ["box"],
    },
  },
};

/** The page's scan size in pixels (its one picture), to know how far a zoom can go. */
const scans = new Map<string, Promise<{ w: number; h: number }>>();
function scanSize(p: Page) {
  if (!scans.has(p.id))
    scans.set(
      p.id,
      run("pdfimages", ["-list", join(BENCH, "cache", `${p.id}.pdf`)]).then(({ stdout }) => {
        const f = stdout.trim().split("\n")[2]?.trim().split(/\s+/) ?? [];
        return { w: Number(f[3]) || 1000, h: Number(f[4]) || 1000 };
      }),
    );
  return scans.get(p.id)!;
}

/**
 * A part of the page (0–1000 boxes), rendered from its PDF with its long side 1600: past the scan's own detail
 * when the part is small (at most 3× it), as a closer look shows a small letter over more of the picture's tokens.
 */
async function zoomPicture(p: Page, box: number[], file: string): Promise<{ jpeg: Buffer; box: number[] }> {
  const [x1, y1, x2, y2] = box.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
  // at least a tenth of the page each way, around what was asked
  const span = (a: number, b: number) => {
    const lo = Math.min(a, b),
      hi = Math.max(a, b);
    if (hi - lo >= 100) return [lo, hi];
    const mid = Math.max(50, Math.min(950, (lo + hi) / 2));
    return [mid - 50, mid + 50];
  };
  const [l, rt] = span(x1, x2),
    [t, b] = span(y1, y2);
  const scan = await scanSize(p);
  const long = Math.max(scan.w, scan.h);
  const fw = ((rt - l) / 1000) * (scan.w / long),
    fh = ((b - t) / 1000) * (scan.h / long);
  const scale = Math.round(Math.min(3 * long, 1600 / Math.max(fw, fh)));
  const pw = (scale * scan.w) / long,
    ph = (scale * scan.h) / long;
  const out = file.replace(/\.jpg$/, "");
  await run("pdftoppm", [
    "-jpeg",
    "-jpegopt",
    "quality=92",
    "-scale-to",
    String(scale),
    "-x",
    String(Math.round((l / 1000) * pw)),
    "-y",
    String(Math.round((t / 1000) * ph)),
    "-W",
    String(Math.round(((rt - l) / 1000) * pw)),
    "-H",
    String(Math.round(((b - t) / 1000) * ph)),
    "-singlefile",
    join(BENCH, "cache", `${p.id}.pdf`),
    out,
  ]);
  return { jpeg: await readFile(file), box: [l, t, rt, b].map(Math.round) };
}

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/**
 * One reading, as Inktyset's read() asks it (streamed, so a slow one isn't cut off), timed. With --zoom, the model's
 * zooms are answered and it goes on, each round's time and tokens added up; the parts it looked at are saved
 * (`zoomed`: the file names beside the reading).
 */
async function read(at: Endpoint, p: Page, noThinking: "off" | "none", base: string) {
  let peak = vramMiB();
  const sample = setInterval(() => {
    const v = vramMiB();
    if (v !== null) peak = Math.max(peak ?? 0, v);
  }, 1000);
  const t0 = Date.now();
  const messages: unknown[] = pageMessages(pictures.get(p.id)!, PROMPT);
  const zooms: number[][] = [];
  let raw = "",
    thinking = "",
    finish = "",
    promptTokens = 0,
    promptMs = 0,
    written = 0,
    writeMs = 0;
  for (;;) {
    const r = await fetch(`${at.url}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(at.key ? { authorization: `Bearer ${at.key}` } : {}),
      },
      body: JSON.stringify({
        ...(at.model ? { model: at.model } : {}),
        messages,
        ...(values.zoom ? { tools: [ZOOM_TOOL] } : {}),
        temperature: 0,
        top_k: 1,
        repeat_penalty: 1.05,
        max_tokens: values.think ? 12288 : 4096,
        chat_template_kwargs: values.think
          ? { enable_thinking: true }
          : { enable_thinking: false, reasoning_effort: noThinking },
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    if (!r.ok || !r.body) throw new Error(`${r.status} ${await r.text()}`);
    let said = "",
      thought = "",
      rest = "";
    const calls: ToolCall[] = [];
    finish = "";
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      rest += Buffer.from(chunk).toString("utf8");
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        const e = JSON.parse(line.slice(6));
        const delta = e.choices?.[0]?.delta ?? {};
        said += delta.content ?? "";
        thought += delta.reasoning_content ?? "";
        for (const c of (delta.tool_calls ?? []) as {
          index: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        }[]) {
          calls[c.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
          if (c.id) calls[c.index].id = c.id;
          calls[c.index].function.name += c.function?.name ?? "";
          calls[c.index].function.arguments += c.function?.arguments ?? "";
        }
        if (e.choices?.[0]?.finish_reason) finish = e.choices[0].finish_reason;
        if (e.timings) {
          promptTokens += e.timings.prompt_n ?? 0;
          promptMs += e.timings.prompt_ms ?? 0;
          written += e.timings.predicted_n ?? 0;
          writeMs += e.timings.predicted_ms ?? 0;
        }
      }
    }
    thinking += (thinking && thought ? "\n\n" : "") + thought;
    raw += said;
    if (!calls.length) break;
    messages.push({ role: "assistant", content: said, reasoning_content: thought, tool_calls: calls });
    for (const c of calls) {
      let box: number[] = [];
      try {
        box = (JSON.parse(c.function.arguments) as { box?: number[] }).box ?? [];
      } catch {
        /* said wrong: answered as such */
      }
      if (c.function.name !== "zoom" || box.length !== 4 || zooms.length >= MAX_ZOOMS) {
        messages.push({
          role: "tool",
          tool_call_id: c.id,
          content:
            zooms.length >= MAX_ZOOMS
              ? "No more zooms on this page: write it now."
              : 'Not understood: call zoom with {"box": [x1, y1, x2, y2]}, from 0 to 1000.',
        });
        continue;
      }
      const z = await zoomPicture(p, box, `${base}.zoom${zooms.length + 1}.jpg`);
      zooms.push(z.box);
      console.log(`    zoom ${zooms.length}: [${z.box.join(", ")}]`);
      messages.push({
        role: "tool",
        tool_call_id: c.id,
        content: [
          { type: "text", text: `The part [${z.box.join(", ")}] of the page, closer:` },
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${z.jpeg.toString("base64")}` } },
        ],
      });
    }
  }
  clearInterval(sample);
  return {
    totalSecs: (Date.now() - t0) / 1000,
    promptTokens: promptTokens || null,
    promptSecs: promptMs ? promptMs / 1000 : null,
    writtenTokens: written || null,
    writeTps: writeMs ? written / (writeMs / 1000) : null,
    finish,
    zooms,
    peakVramMiB: peak,
    text: cleanLatex(raw),
    thinking,
  };
}

// ------------------------------------------------------------------------------------------------ the run

if (values.rescore) {
  // a run's scores again: its texts against the answers as they are now
  const dir = values.rescore;
  const rows = JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) as Record<string, unknown>[];
  for (const r of rows) {
    if (r.error) continue;
    const p = pages.find((x) => x.id === r.page);
    const right = p && answer(p);
    if (!right) continue;
    Object.assign(
      r,
      score(readFileSync(join(dir, `${r.page}--${slug(String(r.model))}.tex`), "utf8"), right),
    );
  }
  await writeFile(join(dir, "results.json"), JSON.stringify(rows, null, 2));
  table(rows);
  process.exit(0);
}

const out = join(BENCH, "runs", new Date().toISOString().replace(/[:.]/g, "-"));
const logs = join(out, "logs");
mkdirSync(logs, { recursive: true });
const pictures = new Map<string, Buffer>();
for (const p of pages) pictures.set(p.id, await pagePicture(p));

const results: Record<string, unknown>[] = [];

/** Each page read with one model, its rows saved as they come. */
async function readPages(
  name: string,
  at: Endpoint,
  noThinking: "off" | "none",
  more: Record<string, unknown>,
) {
  for (const p of pages) {
    const base = join(out, `${p.id}--${slug(name)}`);
    const { text, thinking, ...timed } = await read(at, p, noThinking, base);
    const right = answer(p);
    const scored = right === null ? { off: null, contentOff: null, formulas: null } : score(text, right);
    await writeFile(`${base}.tex`, text);
    if (thinking) await writeFile(`${base}.thinking.txt`, thinking);
    const row = {
      model: name,
      page: p.id,
      size: Number(values.size),
      think: values.think,
      zoom: values.zoom,
      ...more,
      ...timed,
      thinkingChars: thinking.length,
      ...scored,
    };
    results.push(row);
    console.log(
      `  ${p.id}: ${timed.totalSecs.toFixed(1)} s` +
        (scored.off === null
          ? ""
          : `, ${(scored.off * 100).toFixed(1)}% off, ${(scored.contentOff! * 100).toFixed(1)}% content off, ` +
            `formulas ${scored.formulas!.right}/${scored.formulas!.of}`) +
        (values.zoom ? `, ${timed.zooms.length} zooms` : "") +
        (timed.finish === "length" ? " (cut at its most tokens)" : ""),
    );
    await writeFile(join(out, "results.json"), JSON.stringify(results, null, 2));
  }
}

if (values.run) {
  const gw = await gateway();
  const name = `${values.run} (llamatop)${values.think ? ", thinking" : ""}${values.zoom ? ", zoom" : ""}`;
  console.log(`${name}: through ${gw.url}`);
  const noThinking = templateEffortOff(await chatTemplate(gw, values.run)); // (asking starts the run)
  await readPages(name, { url: gw.url, key: gw.key, model: values.run }, noThinking, { engine: "llamatop" });
}
for (const m of models) {
  console.log(`${m.name}: starting the engine…`);
  let e: Awaited<ReturnType<typeof start>>;
  try {
    e = await start(m, logs);
  } catch (err) {
    console.log(`  ${(err as Error).message}`);
    results.push({ model: m.name, error: (err as Error).message });
    continue;
  }
  try {
    const loadedVramMiB = vramMiB();
    console.log(`  loaded in ${e.loadSecs.toFixed(0)} s`);
    await readPages(m.name, { url: e.url }, await effortOff(m.model), {
      engine: e.args,
      ctx: e.ctx,
      loadSecs: e.loadSecs,
      loadedVramMiB,
    });
  } finally {
    await stop(e.proc);
  }
}

table(results);
console.log(`\nsaved in ${out}`);

function table(results: Record<string, unknown>[]) {
  const cell = (v: unknown, digits = 1) => (typeof v === "number" ? v.toFixed(digits) : "–");
  const pct = (v: unknown) => cell(typeof v === "number" ? v * 100 : null);
  console.log(
    `\n${"model".padEnd(48)} ${"page".padEnd(12)} total s  prompt s  prompt t/s  write t/s  off %  content off %  formulas  card GB`,
  );
  for (const r of results) {
    if (r.error) {
      console.log(`${String(r.model).padEnd(48)} ${String(r.error)}`);
      continue;
    }
    const promptTps =
      typeof r.promptTokens === "number" && typeof r.promptSecs === "number"
        ? r.promptTokens / r.promptSecs
        : null;
    console.log(
      [
        String(r.model).padEnd(48),
        String(r.page).padEnd(12),
        cell(r.totalSecs).padStart(7),
        cell(r.promptSecs).padStart(9),
        cell(promptTps, 0).padStart(11),
        cell(r.writeTps).padStart(10),
        pct(r.off).padStart(6),
        pct(r.contentOff).padStart(14),
        (r.formulas
          ? `${(r.formulas as { right: number }).right}/${(r.formulas as { of: number }).of}`
          : "–"
        ).padStart(9),
        cell(typeof r.peakVramMiB === "number" ? r.peakVramMiB / 1024 : null).padStart(8),
      ].join(" "),
    );
  }
}
