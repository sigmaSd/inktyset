// The engine that reads the pages. Four kinds, chosen in Settings:
//   builtin  llama.cpp's server with the downloaded Qwen3.5 9B (components/model, or the same files in a folder
//            chosen in the settings), on a free port of 127.0.0.1, started by Inktyset and stopped with it
//   files    the same server with any vision model llama.cpp runs: a .gguf and its mmproj .gguf
//   server   a model server already running on this computer or the local network (Ollama, LM Studio,
//            llama-server, vLLM…), through its OpenAI-style API. Never a cloud service: src/local.ts.
//   llamatop a run of llamatop's (src/llamatop.ts), which sets the engine up its own way: asked as our own engine
//            is (thinking off, its sampling), through llamatop's gateway, which starts the run when asked.
// The server program is the package's own (the Flatpak's) or the downloaded one (components/engine), unless a path
// is set in the settings.

import { msg } from "./i18n.ts";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { dirOf, MODEL_FILES, programPath } from "./components.ts";
import { effortOff, templateEffortOff } from "./gguf.ts";
import { mtpArgs, noMtp } from "./llamacpp.ts";
import * as llamatop from "./llamatop.ts";
import { checkLocalUrl } from "./local.ts";

export type ModelStatus = "missing" | "stopped" | "starting" | "ready" | "error";

export type ModelKind = "builtin" | "files" | "server" | "llamatop";

export interface ModelConfig {
  kind?: ModelKind;
  /** A llama-server the user chose, instead of the downloaded one. */
  serverPath?: string;
  /** builtin: a folder holding the model files, instead of the downloaded copy. */
  modelDir?: string;
  /** files: the model and its vision part. */
  modelFile?: string;
  mmprojFile?: string;
  /**
   * server: its address, the model to use there (empty: the server's own), and a key if it needs one. llamatop: the
   * run's name, and the gateway's address and key when not llamatop's own (src/llamatop.ts gateway).
   */
  url?: string;
  name?: string;
  apiKey?: string;
  /** How many tokens the engine holds (the instructions, the picture and the answer): more to think first. */
  ctx?: number;
}

/** "http://host:11434" or ".../v1/" → "http://host:11434/v1": where the OpenAI-style API is. */
export function apiBase(url: string) {
  const u = url.trim().replace(/\/+$/, "");
  return u.endsWith("/v1") ? u : `${u}/v1`;
}

/**
 * Our engines told to stop and not gone yet: the next one starts after them, so llama.cpp fits it (`--fit`) to the
 * graphics chip's memory with theirs freed, not to what a closing engine still held.
 */
const exiting = new Set<Promise<void>>();

/** How long a stopped engine has to free its memory and exit before it's killed outright. */
const STOP_GRACE_MS = 5000;

/** Stop a server, and know when it's gone. */
function ended(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  const gone = new Promise<void>((resolve) => {
    const timer = setTimeout(() => proc.kill("SIGKILL"), STOP_GRACE_MS).unref(); // (never holds Inktyset open)
    proc.once("exit", () => {
      clearTimeout(timer);
      exiting.delete(gone);
      resolve();
    });
  });
  exiting.add(gone);
  proc.kill();
  return gone;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export class Model {
  status: ModelStatus = "stopped";
  detail = "";
  #proc: ChildProcess | null = null;
  #url = ""; // the API, ".../v1"
  /** How the model's chat template says "don't think" (src/gguf.ts effortOff): "none", or Qwen4's "off". */
  #noThinking: "off" | "none" = "none";
  #starting: Promise<void> | null = null;
  /** llamatop: its gateway, and whether the run was started by our asking (then stopped by stop()). */
  #gateway: llamatop.Gateway | null = null;
  #startedRun = false;
  /** A llamatop run's context, in tokens (0: not said). */
  #runCtx = 0;
  /** Only Inktyset may use the engine (a web page could otherwise reach 127.0.0.1). */
  readonly #key = randomBytes(24).toString("hex");
  readonly #base: string;
  readonly #changed: () => void;
  /** Its files in `base`: <name>.log and <name>.pid ("engine"; the showdown's own engine is another). */
  readonly #name: string;
  config: ModelConfig = {};

  get kind(): ModelKind {
    return this.config.kind ?? "builtin";
  }

  /** What reads the pages, as shown on each version. */
  label(): string {
    if (this.kind === "files") return basename(this.config.modelFile ?? "").replace(/\.gguf$/i, "");
    if (this.kind === "server") {
      let host = this.config.url ?? "";
      try {
        host = new URL(host).host;
      } catch {
        /* shown as typed */
      }
      return `${this.config.name || "model"} · ${host}`;
    }
    if (this.kind === "llamatop") return `${this.config.name || "?"} · llamatop`;
    return "Qwen3.5 9B";
  }

  constructor(base: string, changed: () => void, name = "engine") {
    this.#name = name;
    this.#base = base;
    this.#changed = changed;
  }

  #set(status: ModelStatus, detail = "") {
    if (status === this.status && detail === this.detail) return;
    this.status = status;
    this.detail = detail;
    this.#changed();
  }

  /** The engine program (null: not downloaded), for this model's settings or others'. */
  async serverPath(config = this.config): Promise<string | null> {
    if (config.serverPath) return existsSync(config.serverPath) ? config.serverPath : null;
    return await programPath(this.#base, "engine");
  }

  modelDir() {
    return this.config.modelDir || dirOf(this.#base, "model");
  }

  /** Are the model files there, at the right size? (Their checksums were checked when they arrived.) */
  async modelReady(): Promise<boolean> {
    if (this.kind === "server") return !!this.config.url;
    if (this.kind === "llamatop") return !!this.config.name;
    if (this.kind === "files")
      return (
        !!this.config.modelFile &&
        !!this.config.mmprojFile &&
        existsSync(this.config.modelFile) &&
        existsSync(this.config.mmprojFile)
      );
    for (const f of MODEL_FILES) {
      const st = await stat(join(this.modelDir(), f.file)).catch(() => null);
      if (!st || st.size !== f.size) return false;
    }
    return true;
  }

  async missing(): Promise<{ engine: boolean; model: boolean }> {
    // a model server, or llamatop, needs no engine of ours
    return {
      engine: this.kind !== "server" && this.kind !== "llamatop" && !(await this.serverPath()),
      model: !(await this.modelReady()),
    };
  }

  /** Start the server (once), and wait until it has loaded the model. */
  async ensure(): Promise<string> {
    if (this.status === "ready" && (this.#proc || (!this.ownEngine && this.#url))) return this.#url;
    this.#starting ??= this.#start().finally(() => (this.#starting = null));
    await this.#starting;
    return this.#url;
  }

  async #start(): Promise<void> {
    if (this.kind === "server") return await this.#connect();
    if (this.kind === "llamatop") return await this.#connectLlamatop();
    const bin = await this.serverPath();
    if (!bin || !(await this.modelReady())) {
      this.#set("missing", msg("notDownloaded"));
      throw new Error(this.detail);
    }
    await this.#killStale();
    await Promise.all(exiting);
    const port = await freePort();
    const dir = this.modelDir();
    const log = createWriteStream(join(this.#base, `${this.#name}.log`), { flags: "a" });
    log.write(`\n--- ${new Date().toISOString()} ${bin}\n`);
    const own = this.kind === "files";
    const model = own ? this.config.modelFile! : join(dir, MODEL_FILES[0].file);
    // guessing ahead with the model's own layer for it, when it has one (src/llamacpp.ts)
    const mtp = await mtpArgs(bin, model, []);
    this.#noThinking = await effortOff(model);
    const args = [
      "-m",
      model,
      "--mmproj",
      own ? this.config.mmprojFile! : join(dir, MODEL_FILES[1].file),
      // (no -ngl: llama.cpp fits the model to the graphics chip's memory itself, `--fit`: all of it there when
      // it holds it, and what it can't hold in the computer's memory, a mixture of experts' experts first, so a
      // 26B-A4B still reads on a 16 GB card; the CPU alone when there is no graphics chip)
      "-c",
      String(this.config.ctx ?? 12288),
      "-np",
      "1",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--jinja",
      // (thinking is chosen per request: off to read a page, on in the page chat)
      "--no-webui",
      "--api-key",
      this.#key,
      ...mtp,
    ];
    this.#set("starting");
    const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    proc.stdout?.pipe(log, { end: false });
    proc.stderr?.pipe(log, { end: false });
    this.#proc = proc;
    this.#url = `http://127.0.0.1:${port}/v1`;
    await writeFile(this.#pidFile(), `${proc.pid ?? ""}\n${bin}\n`);
    let exited = false;
    let ready = false;
    let failed = false; // exited by itself, not stopped
    proc.on("exit", (code) => {
      exited = true;
      if (this.#proc === proc) {
        failed = true;
        this.#proc = null;
        // (an engine that won't start guessing ahead starts again without, below)
        if (ready || !mtp.length) this.#set("error", msg("modelStoppedCode", { code }));
      }
    });
    // loading takes a while (seconds on a graphics chip, longer from a slow disk)
    for (let i = 0; i < 600 && !exited; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.ok) {
          ready = true;
          this.#set("ready");
          return;
        }
      } catch {
        /* not listening yet */
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!exited) proc.kill();
    else if (failed && mtp.length) {
      // it has the layer, but this engine won't guess with it: without, from now on (a failure that isn't the
      // guessing's fails again without it, and is said then)
      log.write("--- again, without guessing ahead (MTP)\n");
      noMtp.add(model);
      try {
        return await this.#start();
      } catch (e) {
        noMtp.delete(model);
        throw e;
      }
    }
    throw new Error(this.detail || msg("modelTimeout"));
  }

  /** A model server of the user's: on their own network, and answering. */
  async #connect() {
    const url = this.config.url ?? "";
    this.#set("starting");
    const fail = (text: string) => {
      this.#set("error", text);
      return new Error(text);
    };
    try {
      await checkLocalUrl(url);
    } catch (e) {
      throw fail((e as Error).message);
    }
    try {
      const r = await fetch(`${apiBase(url)}/models`, {
        headers: this.#headers(),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    } catch (e) {
      throw fail(msg("serverNoAnswer", { url, error: (e as Error).message }));
    }
    this.#url = apiBase(url);
    this.#set("ready");
  }

  /**
   * A run of llamatop's: listed by its gateway, then asked for its chat template (which starts it, if it isn't
   * running: the wait for it to load is here, not in the first page's).
   */
  async #connectLlamatop() {
    const name = this.config.name ?? "";
    this.#set("starting");
    try {
      if (!name) throw new Error(msg("llamatopNoRunChosen"));
      const gw = await llamatop.gateway({ url: this.config.url, key: this.config.apiKey });
      const run = (await llamatop.runs(gw)).find((r) => r.name === name);
      if (!run) throw new Error(msg("llamatopNoRun", { name }));
      this.#gateway = gw;
      this.#startedRun = !run.ready;
      this.#runCtx = run.ctx;
      this.#noThinking = templateEffortOff(await llamatop.chatTemplate(gw, name));
      this.#url = gw.url;
    } catch (e) {
      this.#set("error", (e as Error).message);
      throw e;
    }
    this.#set("ready");
  }

  /** How many tokens the engine holds, when it's known: ours (as started), a llamatop run's (once connected). */
  get context(): number | null {
    if (this.ownEngine) return this.config.ctx ?? 12288;
    return this.kind === "llamatop" && this.#runCtx ? this.#runCtx : null;
  }

  /** The engine is ours to start (built-in, model files), not another program's (a server, llamatop). */
  get ownEngine() {
    return this.kind !== "server" && this.kind !== "llamatop";
  }

  #headers(): Record<string, string> {
    const key =
      this.kind === "server" ? this.config.apiKey : this.kind === "llamatop" ? this.#gateway?.key : this.#key;
    return { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) };
  }

  /** The models a server offers (to choose one in the settings). */
  static async listModels(url: string, apiKey?: string): Promise<string[]> {
    await checkLocalUrl(url);
    const r = await fetch(`${apiBase(url)}/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(msg("serverNoAnswer", { url, error: `${r.status} ${r.statusText}` }));
    const data = (await r.json()) as { data?: { id: string }[]; models?: { name: string }[] };
    // llama-server answers in both shapes: each model once
    return [...new Set((data.data ?? []).map((m) => m.id).concat((data.models ?? []).map((m) => m.name)))];
  }

  #pidFile() {
    return join(this.#base, `${this.#name}.pid`);
  }

  /** A server left running by a Inktyset that crashed: stop it (only if it's the program we started). */
  async #killStale() {
    try {
      const [pid, bin] = (await readFile(this.#pidFile(), "utf8")).split("\n");
      const n = Number(pid);
      if (n && process.platform === "linux") {
        const cmd = await readFile(`/proc/${n}/cmdline`, "utf8").catch(() => "");
        if (cmd.startsWith(bin)) process.kill(n);
      } else if (n) {
        try {
          process.kill(n, 0);
          process.kill(n);
        } catch {
          /* already gone */
        }
      }
      await unlink(this.#pidFile());
    } catch {
      /* nothing left over */
    }
  }

  /**
   * Read one page image (JPEG bytes); `examples`: pages read before, with their text, shown to it first. Streamed:
   * `onDelta` gets the text (and any thinking) so far as it comes; and a long request (examples: minutes before the
   * first word) isn't cut off by fetch's wait for an answer to start (5 minutes).
   *
   * `tools`: what the model may do while it reads (Tools: look closer, cut a drawing out of the page).
   */
  async read(
    jpeg: Buffer,
    prompt: string,
    signal: AbortSignal,
    examples: Example[] = [],
    onDelta: (d: Delta) => void = () => {},
    tools: Tools = {},
  ) {
    const url = await this.ensure();
    const server = this.kind === "server";
    if (server) await checkLocalUrl(this.config.url ?? ""); // still on the user's network
    const asked = pageMessages(jpeg, prompt, examples);
    const offered = toolList(tools);
    // another program's server: only the standard fields (some refuse the others)
    const body = () =>
      server
        ? {
            ...(this.config.name ? { model: this.config.name } : {}),
            messages: asked,
            ...(offered.length ? { tools: offered } : {}),
            stream: true,
            temperature: 0,
            max_tokens: 4096,
          }
        : {
            ...(this.kind === "llamatop" ? { model: this.config.name } : {}), // the run, for llamatop's gateway
            messages: asked,
            ...(offered.length ? { tools: offered } : {}),
            stream: true,
            stream_options: { include_usage: true }, // how much it read and wrote, in the last event
            temperature: 0,
            top_k: 1,
            repeat_penalty: 1.05,
            max_tokens: 4096,
            // Qwen3.5 thinks by default, and so does Inkling 2 (its switch is the effort): we want the transcription
            chat_template_kwargs: { enable_thinking: false, reasoning_effort: this.#noThinking },
          };
    return await this.#rounds(url, body, asked, tools, onDelta, signal);
  }

  /**
   * A chat answer (src/chat.ts), streamed: `onDelta` gets the thinking and the answer so far. Thinking is on
   * for our own engine; another program's server gets only the standard fields and decides.
   *
   * `zoom`, `figure`: what the model may do (Tools), as often as it likes, until it writes its answer (#rounds).
   * The answer's thinking, text and tokens are those of all its rounds.
   */
  async chat(
    messages: unknown[],
    opts: { think: boolean; maxTokens?: number; onDelta: (d: Delta) => void } & Tools,
    signal: AbortSignal,
  ) {
    const url = await this.ensure();
    const server = this.kind === "server";
    if (server) await checkLocalUrl(this.config.url ?? "");
    const asked = [...messages];
    const offered = toolList(opts);
    const body = () =>
      server
        ? {
            ...(this.config.name ? { model: this.config.name } : {}),
            messages: asked,
            ...(offered.length ? { tools: offered } : {}),
            stream: true,
            ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}), // none: until done or the context is full
            temperature: 0.6,
          }
        : {
            ...(this.kind === "llamatop" ? { model: this.config.name } : {}),
            messages: asked,
            ...(offered.length ? { tools: offered } : {}),
            stream: true,
            stream_options: { include_usage: true }, // how much it wrote, in the last event
            ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}), // none: until done or the context is full
            // Qwen's advice with thinking; without, steadier than its advice (0.7): the chat's fixes must keep to
            // the change format, and at 0.7 one try in three didn't (tested, 2026-11-13)
            temperature: opts.think ? 0.6 : 0.3,
            top_p: opts.think ? 0.95 : 0.8,
            top_k: 20,
            chat_template_kwargs: {
              enable_thinking: opts.think,
              reasoning_effort: opts.think ? "high" : this.#noThinking,
            },
          };
    return await this.#rounds(url, body, asked, opts, opts.onDelta, signal);
  }

  /**
   * Ask, and answer the tools the model calls (Tools), until it writes its answer: each round's text is the
   * answer's, in order. When the context it has left wouldn't hold another picture and the rest (known for our
   * engine and llamatop's), or it has called MAX_TOOL_CALLS, it is told to write with what it has seen. The
   * thinking, text and tokens are those of all its rounds.
   */
  async #rounds(
    url: string,
    body: () => unknown,
    asked: unknown[],
    tools: Tools,
    onDelta: (d: Delta) => void,
    signal: AbortSignal,
  ) {
    const offered = toolList(tools).length > 0;
    // the rounds before this one: their thinking, text and tokens, to which this one's are added
    const before = { text: "", thinking: "", textTokens: 0, thinkTokens: 0 };
    const total = { written: 0, writeMs: 0, promptN: 0, promptMs: 0 };
    let refused = false;
    let rounds = 0;
    let figures = 0;
    let calls = 0;
    for (;;) {
      rounds++;
      const r = await this.#post(url, body(), signal);
      const round = await streamed(r, (d) =>
        onDelta({
          text: before.text + d.text,
          thinking: joined(before.thinking, d.thinking),
          textTokens: before.textTokens + d.textTokens,
          thinkTokens: before.thinkTokens + d.thinkTokens,
        }),
      );
      const split = splitThinking(round.raw, round.thinking);
      const t = round.used.timings;
      total.written += t?.predicted_n ?? round.used.usage?.completion_tokens ?? 0;
      total.writeMs += t?.predicted_ms ?? 0;
      total.promptN += t?.prompt_n ?? 0;
      total.promptMs += t?.prompt_ms ?? 0;
      before.text += split.text;
      before.thinking = joined(before.thinking, split.thinking);
      before.textTokens += round.textTokens;
      before.thinkTokens += round.thinkTokens;
      if (!offered || !round.calls.length || refused) {
        // (refused already, and it asks again: what it wrote is the answer)
        if (rounds === 1)
          return { text: before.text, thinking: before.thinking, finish: round.finish, ...speed(round.used) };
        return {
          text: before.text,
          thinking: before.thinking,
          finish: round.finish,
          tokens: total.written || null,
          tps: total.writeMs ? total.written / (total.writeMs / 1000) : (t?.predicted_per_second ?? null),
          promptTokens: total.promptN || null,
          promptSecs: total.promptMs ? total.promptMs / 1000 : null,
          inTokens: round.used.usage?.prompt_tokens ?? null,
        };
      }
      asked.push({
        role: "assistant",
        content: split.text,
        ...(split.thinking ? { reasoning_content: split.thinking } : {}),
        tool_calls: round.calls,
      });
      const used = (round.used.usage?.prompt_tokens ?? 0) + (round.used.usage?.completion_tokens ?? 0);
      const ctx = this.context;
      const full = ctx !== null && used > 0 && used + TOOL_ROOM > ctx;
      for (const c of round.calls) {
        const name = c.function.name;
        let box: number[] = [];
        try {
          box = (JSON.parse(c.function.arguments || "{}") as { box?: number[] }).box ?? [];
        } catch {
          /* said wrong: told so */
        }
        const known = (name === "zoom" && tools.zoom) || (name === "figure" && tools.figure);
        const ok = known && Array.isArray(box) && box.length === 4;
        const answer = (content: unknown) => asked.push({ role: "tool", tool_call_id: c.id, content });
        const enough = ++calls > MAX_TOOL_CALLS;
        if (full || enough || !ok) {
          refused ||= full || enough;
          answer(
            full || enough
              ? "There is no more room to look at pictures: write the page now, with what you have seen."
              : known
                ? `Not understood: call ${name} with {"box": [x1, y1, x2, y2]}, each from 0 to 1000.`
                : `There is no tool called ${JSON.stringify(name)}.`,
          );
          continue;
        }
        if (name === "zoom") {
          const part = await tools.zoom!.look(box);
          tools.zoom!.onZoom?.(part.box);
          answer([
            { type: "text", text: `The part [${part.box.join(", ")}] of the page, closer:` },
            {
              type: "image_url",
              image_url: { url: `data:image/jpeg;base64,${part.jpeg.toString("base64")}` },
            },
          ]);
          continue;
        }
        // (models call tools before they write, not in the middle of their text, and don't copy what a tool
        // answers into it: tested with Qwen3.5 9B, which asked to call it where the drawing is left that part of
        // the page out, and given a line to write where the drawing is never wrote it; so the drawings are found
        // first, and placed in the text afterwards: pipeline.ts placeFigures)
        const n = ++figures;
        const cut = await tools.figure!.cut(box, n);
        tools.figure!.onFigure?.(cut.box, n);
        answer([
          {
            type: "text",
            text:
              `Drawing ${n} [${cut.box.join(", ")}] is cut out of the page, as below: it will be placed in the ` +
              "page where it is. If it cuts off part of the drawing, or takes in writing that isn't part of it, call " +
              "figure again with a better box. Then write the page, without the drawings.",
          },
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${cut.jpeg.toString("base64")}` } },
        ]);
      }
    }
  }

  /** Ask the engine; an error answer becomes an error. */
  async #post(url: string, body: unknown, signal: AbortSignal) {
    const r = await fetch(`${url}/chat/completions`, {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify(body),
      signal,
    });
    if (!r.ok)
      throw new Error(msg("engineAnswered", { status: r.status, text: (await r.text()).slice(0, 200) }));
    return r;
  }

  /** Is our own engine running (loaded, or loading)? */
  get running() {
    return !!this.#proc;
  }

  /**
   * Stop our engine; settles once it has exited (its memory free). The next engine started waits for it anyway. A
   * llamatop run is stopped only if our asking started it: one the user had running stays.
   */
  stop(): Promise<void> {
    const p = this.#proc;
    this.#proc = null;
    void unlink(this.#pidFile()).catch(() => {});
    this.#url = "";
    this.status = "stopped";
    const gw = this.#gateway,
      started = this.#startedRun;
    this.#gateway = null;
    this.#startedRun = false;
    if (gw && started && this.config.name) return llamatop.unload(gw, this.config.name);
    return p ? ended(p) : Promise.resolve();
  }
}

/** An answer so far, as it is streamed: its text and thinking (<think> tags taken out), and the tokens of each. */
export interface Delta {
  text: string;
  thinking: string;
  textTokens: number;
  thinkTokens: number;
}

/**
 * A streamed answer, read to its end: the text, the thinking, why it ended, what it says of its making. `onDelta`
 * after each piece; the tokens counted as the events that carry one (llama-server sends a token an event). A server
 * that answers at once instead (it ignored "stream"): read as such.
 */
async function streamed(r: Response, onDelta: (d: Delta) => void) {
  let raw = "",
    thinking = "",
    finish = "",
    rest = "",
    whole = "",
    events = 0,
    rawTokens = 0,
    thinkTokens = 0,
    used: Usage = {};
  const calls: ToolCall[] = [];
  const counts = () => {
    const split = splitThinking(raw, thinking);
    // thinking between <think> tags in the text: its tokens are the thinking's (as near as can be told)
    const inTags = raw.length ? Math.round((rawTokens * (raw.length - split.text.length)) / raw.length) : 0;
    return { split, textTokens: rawTokens - inTags, thinkTokens: thinkTokens + inTags };
  };
  if (!r.body) return { raw, thinking, finish, used, calls, textTokens: 0, thinkTokens: 0 };
  const decoder = new TextDecoder();
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
    const piece = decoder.decode(chunk, { stream: true });
    if (!events) whole += piece;
    rest += piece;
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const data = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (!data || data === "[DONE]") continue;
      try {
        const event = JSON.parse(data) as { choices?: StreamChoice[] } & Usage;
        events++;
        if (event.usage) used = { ...used, usage: event.usage };
        if (event.timings) used = { ...used, timings: event.timings };
        const c = event.choices?.[0];
        const said = c?.delta?.content ?? "",
          thought = c?.delta?.reasoning_content ?? c?.delta?.reasoning ?? "";
        raw += said;
        thinking += thought;
        if (said) rawTokens++;
        if (thought) thinkTokens++;
        for (const t of c?.delta?.tool_calls ?? []) {
          const at = t.index ?? calls.length;
          calls[at] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
          if (t.id) calls[at].id = t.id;
          calls[at].function.name += t.function?.name ?? "";
          calls[at].function.arguments += t.function?.arguments ?? "";
        }
        if (c?.finish_reason) finish = c.finish_reason;
      } catch {
        /* a line that isn't an event: not worth failing for */
      }
    }
    const n = counts();
    onDelta({ ...n.split, textTokens: n.textTokens, thinkTokens: n.thinkTokens });
  }
  if (!events && whole.trim().startsWith("{")) {
    try {
      const resp = JSON.parse(whole) as {
        choices?: {
          message?: { content?: string; reasoning_content?: string; tool_calls?: ToolCall[] };
          finish_reason?: string;
        }[];
      } & Usage;
      raw = resp.choices?.[0]?.message?.content ?? "";
      thinking = resp.choices?.[0]?.message?.reasoning_content ?? "";
      calls.push(...(resp.choices?.[0]?.message?.tool_calls ?? []));
      finish = resp.choices?.[0]?.finish_reason ?? "";
      used = resp;
    } catch {
      /* not an answer either: nothing said */
    }
  }
  const n = counts();
  return { raw, thinking, finish, used, calls, textTokens: n.textTokens, thinkTokens: n.thinkTokens };
}

/** A tool the model asked for, as OpenAI's API says it. */
interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** Thinking of two rounds, one after the other. */
const joined = (a: string, b: string) => (a && b ? `${a}\n\n${b}` : a || b);

/**
 * The model looking closer (Model's tools): `look` gives the part of the page a box says ([x1, y1, x2, y2], 0–1000
 * across and down what it was shown) as a JPEG, and the box it is (made larger when it was too small); `onZoom`
 * is told each part looked at.
 */
export interface Zooming {
  look(box: number[]): Promise<{ jpeg: Buffer; box: number[] }>;
  onZoom?: (box: number[]) => void;
}

/**
 * The model cutting a drawing out of the page (Model's tools): `cut` makes drawing `n` (1, 2…, each call) from the
 * part of the page a box says ([x1, y1, x2, y2], 0–1000 across and down what it was shown): the picture as it will
 * be placed (JPEG), and the box it is; `onFigure` is told each one. They are placed in the text once it is written
 * (pipeline.ts placeFigures).
 */
export interface Figuring {
  cut(box: number[], n: number): Promise<{ jpeg: Buffer; box: number[] }>;
  onFigure?: (box: number[], n: number) => void;
}

/** What the model may do while it reads or answers: look closer at the page, cut a drawing out of it. */
export interface Tools {
  zoom?: Zooming;
  figure?: Figuring;
}

/** The tools offered, in OpenAI's format. */
const toolList = (t: Tools) => [...(t.zoom ? [ZOOM_TOOL] : []), ...(t.figure ? [FIGURE_TOOL] : [])];

/** The most tools a model may call for one answer (a model that keeps calling, at temperature 0, would never end). */
const MAX_TOOL_CALLS = 16;

/** Room a tool's answer needs in the context: its picture, and the page still to be written after it. */
const TOOL_ROOM = 2500 + 4096;

/** The tool that lets a model look closer at part of the page (OpenAI's tools format). */
export const ZOOM_TOOL = {
  type: "function",
  function: {
    name: "zoom",
    description:
      "Look closer at part of the page: that part is shown again, larger and sharper. Use it where the writing " +
      "is small, crowded or unclear (indices, exponents, primes, signs, a letter that could be another) before " +
      "writing it down, as often as you need.",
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

/**
 * The tool that cuts a drawing out of the page, to be placed in the text where it is (OpenAI's tools format):
 * figures, diagrams, graphs and sketches stay as drawn instead of being described or redrawn.
 */
export const FIGURE_TOOL = {
  type: "function",
  function: {
    name: "figure",
    description:
      "Cut a drawing of the page (a figure, diagram, graph, sketch, picture) out of it, as an image that is " +
      "placed in the page where the drawing is, instead of describing it or drawing it again in LaTeX. Call it " +
      "first, once for each drawing, before you write the page. Its box holds the whole drawing with its labels, " +
      "and not the writing around it, which you write as text.",
    parameters: {
      type: "object",
      properties: {
        box: {
          type: "array",
          items: { type: "number" },
          description:
            "[x1, y1, x2, y2]: the drawing, from 0 to 1000 across the page's width and down its height " +
            "(0, 0 the top left corner)",
        },
      },
      required: ["box"],
    },
  },
};

/** A page read before and its text (the user's, checked): shown to the model before the page to read. */
export interface Example {
  jpeg: Buffer;
  text: string;
}

/**
 * The conversation that reads a page: each example as a page asked with the same instructions and answered with
 * its text, then the page itself.
 */
export function pageMessages(jpeg: Buffer, prompt: string, examples: Example[] = []) {
  const ask = (j: Buffer) => ({
    role: "user",
    content: [
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${j.toString("base64")}` } },
      { type: "text", text: prompt },
    ],
  });
  return [...examples.flatMap((e) => [ask(e.jpeg), { role: "assistant", content: e.text }]), ask(jpeg)];
}

/** What an answer tells of its making: the tokens written (OpenAI's usage), and llama.cpp's own timings. */
interface Usage {
  usage?: { completion_tokens?: number; prompt_tokens?: number };
  timings?: {
    predicted_n?: number;
    predicted_ms?: number;
    predicted_per_second?: number;
    prompt_n?: number;
    prompt_ms?: number;
  };
}

/**
 * Tokens written, and how fast (tokens a second, the writing alone); the prompt's tokens read (those the engine
 * didn't have already from the request before) and the seconds it took to read them: null where the server
 * doesn't say (only llama.cpp does).
 */
function speed(u: Usage) {
  const ms = u.timings?.prompt_ms;
  return {
    tokens: u.timings?.predicted_n ?? u.usage?.completion_tokens ?? null,
    tps: u.timings?.predicted_per_second ?? null,
    promptTokens: u.timings?.prompt_n ?? null,
    promptSecs: typeof ms === "number" ? ms / 1000 : null,
    /** The whole prompt's tokens, those the engine had already from the request before too. */
    inTokens: u.usage?.prompt_tokens ?? null,
  };
}

interface StreamChoice {
  delta?: {
    content?: string;
    reasoning_content?: string;
    reasoning?: string;
    tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
  };
  finish_reason?: string | null;
}

/** Servers that don't separate the thinking send it in the answer, between <think> tags: taken out. */
export function splitThinking(raw: string, thinking: string): { text: string; thinking: string } {
  const m = /^\s*<think>([\s\S]*?)(?:<\/think>|$)/.exec(raw);
  if (!m) return { text: raw, thinking };
  return { text: raw.slice(m[0].length).trimStart(), thinking: thinking + m[1] };
}
