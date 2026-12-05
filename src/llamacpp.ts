// What Inktyset needs to know of a llama.cpp program: the options it takes (its --help), whether a model can guess
// ahead with it (MTP), and, from llama-fit-params (beside the server, in llama.cpp's releases), where a model would
// go, in a few seconds and without loading it: on the graphics chip (the model's part, the context, the scratch),
// in the computer's memory. Compare models asks the latter to give a thinking column the largest context that
// keeps the model where it is (src/showdown.ts). How llama.cpp is started beyond that is llamatop's to set
// (src/llamatop.ts), not Inktyset's.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mtpLayers } from "./gguf.ts";

/** What an option takes after it: nothing, a value, or a value it may go without ("[on|off|auto]"). */
export type Arity = "none" | "value" | "optional";
export type Flags = Map<string, Arity>;

/**
 * The options in a llama.cpp program's --help: each line that starts with them, as
 * "-ub,   --ubatch-size N      physical maximum batch size", the value's name one space after the last.
 */
export function parseHelp(help: string): Flags {
  const flags: Flags = new Map();
  for (const line of help.split("\n")) {
    if (!line.startsWith("-")) continue;
    const names: string[] = [];
    let rest = line;
    for (;;) {
      const m = /^(-{1,2}[A-Za-z0-9][\w.-]*)(,\s*)?/.exec(rest);
      if (!m) break;
      names.push(m[1]);
      rest = rest.slice(m[0].length);
      if (!m[2]) break;
    }
    // the value's name is one space after the options; the description is further
    const value = /^ (\S+)/.exec(rest)?.[1];
    const arity: Arity = !value ? "none" : value.startsWith("[") ? "optional" : "value";
    for (const n of names) flags.set(n, arity);
  }
  return flags;
}

const helps = new Map<string, Promise<string>>();

/** A llama.cpp program's --help, once per program file. */
export async function programHelp(bin: string): Promise<string> {
  const { mtimeMs } = await stat(bin);
  const key = `${bin}\n${mtimeMs}`;
  let help = helps.get(key);
  if (!help) {
    help = new Promise<string>((resolve, reject) =>
      execFile(bin, ["--help"], { timeout: 15_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) =>
        err && !stdout ? reject(err) : resolve(stdout + stderr),
      ),
    );
    help.catch(() => helps.delete(key));
    helps.set(key, help);
  }
  return await help;
}

/** The options a llama.cpp program knows (its --help). */
export async function programFlags(bin: string): Promise<Flags> {
  return parseHelp(await programHelp(bin));
}

/** Models that would not start guessing ahead (this run of Inktyset): they start without it. */
export const noMtp = new Set<string>();

/**
 * The options that make `model` guess a few words ahead with its own layer for it (MTP: llama.cpp's
 * `--spec-type draft-mtp`), when its file has one and the engine `bin` can: the words are guessed cheaply and checked
 * at once, so it writes about twice as fast (a Qwen3.8 27B: 16 to 36 tokens a second). The reading is nearly the same:
 * checked several at once, the sums are added in another order, and now and then a word comes out otherwise. None when
 * the options already say (`--spec-type`, `--spec-type none` to read without).
 */
export async function mtpArgs(bin: string, model: string, args: readonly string[]): Promise<string[]> {
  if (args.includes("--spec-type") || noMtp.has(model)) return [];
  if (!(await mtpLayers(model))) return [];
  const help = await programHelp(bin).catch(() => "");
  return parseHelp(help).has("--spec-type") && help.includes("draft-mtp") ? ["--spec-type", "draft-mtp"] : [];
}

/** Options typed on one line: by spaces, a quoted part kept whole. */
export function splitArgs(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/** Where a model would go, in MiB (llama-fit-params's figures). */
export interface FitPreview {
  /** The graphics chips (none: the processor alone): their memory, and what would be on each. */
  devices: { name: string; total: number; free: number; model: number; context: number; compute: number }[];
  /** What would be in the computer's memory. */
  host: { model: number; context: number; compute: number };
  /**
   * The layers on the chips as llama.cpp counts them, and how many of those keep part of their weights (a mixture
   * of experts' experts) in the computer's memory. Null: it all fits as asked, nothing moved.
   */
  layers: { total: number; partial: number } | null;
  /** The vision part (its file's size): on the chip besides the above. */
  vision: number;
  /** The options llama.cpp chose (-ngl, -ot…). */
  fitted: string;
  /** What llama.cpp said went wrong ("" nothing). */
  problem: string;
}

const MEMORY_TABLE = "memory breakdown [MiB]";
const DEVICE_ROW = /\|\s+- (.+?)\s*\|\s*(\d+) = (\d+) \+ \(\s*(\d+) =\s*(\d+) \+\s*(\d+) \+\s*(\d+)\s*\)/;
const HOST_ROW = /\|\s+- Host\s*\|\s*(\d+) =\s*(\d+) \+\s*(\d+) \+\s*(\d+)/;
const LAYERS_ROW = /common_params_fit_impl:\s+- .+?: +(\d+) layers(?: \((\d+) overflowing\))?, +\d+ MiB used/;

/**
 * llama-fit-params's answer, read: its log (-lv 4) and the options it printed. Its last memory table is the layout
 * it chose (or, when nothing had to move, the one asked for).
 */
export function parseFit(log: string, printed: string): Omit<FitPreview, "vision"> {
  let devices: FitPreview["devices"] = [];
  let host: FitPreview["host"] = { model: 0, context: 0, compute: 0 };
  let layers: FitPreview["layers"] = null;
  const problems: string[] = [];
  for (const line of log.split("\n")) {
    // each layout it tries has its table, and its summary after it: the last one's are the choice
    if (line.includes(MEMORY_TABLE)) {
      devices = [];
      host = { model: 0, context: 0, compute: 0 };
      layers = null;
      continue;
    }
    const d = DEVICE_ROW.exec(line);
    if (d) {
      const [, name, total, free, , model, context, compute] = d;
      devices.push({ name, total: +total, free: +free, model: +model, context: +context, compute: +compute });
      continue;
    }
    const h = HOST_ROW.exec(line);
    if (h) {
      host = { model: +h[2], context: +h[3], compute: +h[4] };
      continue;
    }
    const l = LAYERS_ROW.exec(line);
    if (l) {
      layers ??= { total: 0, partial: 0 };
      layers.total += +l[1];
      layers.partial += +(l[2] ?? 0);
      continue;
    }
    // "0.00.382.131 W common_fit_params: failed to fit params…", or an error
    const said = /^\S+ ([EW]) (.*)$/.exec(line);
    if (said && (said[1] === "E" || /fail|abort/i.test(said[2]))) problems.push(said[2].trim());
  }
  return { devices, host, layers, fitted: printed.trim(), problem: problems.join("\n") };
}

/** How many more layers may keep experts in the computer's memory for a larger context (keepsLayout). */
export const MORE_EXPERTS_OFF = 5;

/**
 * Does a larger context (`fit`) leave the model where a smaller one (`base`) has it: as many layers on the card,
 * and at most MORE_EXPERTS_OFF more with experts moved to the computer's memory? llama.cpp's `--fit` keeps the
 * context it's given and moves the model off the card instead (Inkling 2 Mini at 49152 tokens: 1 of 49 layers left
 * there), so a context is only worth what it doesn't cost the model.
 */
export function keepsLayout(
  base: Pick<FitPreview, "layers" | "problem">,
  fit: Pick<FitPreview, "layers" | "problem">,
) {
  if (fit.problem || base.problem) return false;
  if (!fit.layers) return true; // all of it where it was asked
  if (!base.layers) return false; // it all fitted, and now some moves
  return (
    fit.layers.total >= base.layers.total && fit.layers.partial <= base.layers.partial + MORE_EXPERTS_OFF
  );
}

/** llama-fit-params, beside a llama.cpp server program (null: this engine came without it). */
export function fitTool(server: string): string | null {
  const f = join(dirname(server), process.platform === "win32" ? "llama-fit-params.exe" : "llama-fit-params");
  return existsSync(f) ? f : null;
}

/** Where llama.cpp would put a model with `ctx` tokens of context, without loading it. */
export async function fitPreview(o: {
  server: string;
  model: string;
  mmproj?: string;
  ctx: number;
}): Promise<FitPreview> {
  const tool = fitTool(o.server);
  if (!tool) throw new Error(`no llama-fit-params beside ${o.server}`);
  const { log, printed, failed } = await new Promise<{ log: string; printed: string; failed: string }>(
    (resolve) =>
      execFile(
        tool,
        ["-m", o.model, "-c", String(o.ctx), "-np", "1", "-lv", "4"],
        { timeout: 120_000, maxBuffer: 32 << 20 },
        (err, stdout, stderr) => resolve({ log: stderr, printed: stdout, failed: err ? err.message : "" }),
      ),
  );
  const fit = parseFit(log, printed);
  const vision = o.mmproj ? ((await stat(o.mmproj)).size / 2 ** 20) | 0 : 0;
  // a failure it didn't explain in its log: the program's own (a model it can't read)
  const problem = fit.problem || (failed ? log.trim().split("\n").at(-1) || failed : "");
  return { ...fit, vision, problem };
}
