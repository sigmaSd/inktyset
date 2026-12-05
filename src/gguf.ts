// A model file's settings (a .gguf's header), read without loading the model: the few kilobytes before its weights,
// and its vocabulary skipped over (a few MB of words). Only what Inktyset asks of a model: does it have the layer that
// guesses the next words (MTP, "next-n prediction"), so llama.cpp can write faster with it.

import { open, stat } from "node:fs/promises";

type Value = string | number | bigint | boolean;

/** Its header's settings, numbers and words (lists left out): "general.architecture" → "qwen35". */
export async function ggufSettings(file: string): Promise<Map<string, Value>> {
  const fh = await open(file, "r");
  try {
    let buf = Buffer.alloc(0);
    let pos = 0; // in the file, of buf[0]
    let at = 0; // in buf
    /** At least `n` bytes ahead in buf. */
    const need = async (n: number) => {
      if (buf.length - at >= n) return;
      const rest = buf.subarray(at);
      const chunk = Buffer.alloc(Math.max(n - rest.length, 1 << 20));
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos + buf.length);
      pos += at;
      buf = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
      at = 0;
      if (buf.length < n) throw new Error(`${file}: not a whole GGUF header`);
    };
    const u32 = async () => (await need(4), (at += 4), buf.readUInt32LE(at - 4));
    const u64 = async () => (await need(8), (at += 8), buf.readBigUInt64LE(at - 8));
    const count = async () => {
      const n = await u64();
      if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${file}: not a GGUF header`);
      return Number(n);
    };
    const str = async () => {
      const n = await count();
      await need(n);
      at += n;
      return buf.toString("utf8", at - n, at);
    };
    // the value types' sizes (8 a string, 9 a list): GGUF's own numbering
    const SIZE: Record<number, number> = {
      0: 1,
      1: 1,
      2: 2,
      3: 2,
      4: 4,
      5: 4,
      6: 4,
      7: 1,
      10: 8,
      11: 8,
      12: 8,
    };
    const value = async (type: number): Promise<Value> => {
      if (type === 8) return await str();
      const size = SIZE[type];
      if (!size) throw new Error(`${file}: a value of unknown type ${type}`);
      await need(size);
      at += size;
      const o = at - size;
      switch (type) {
        case 0:
          return buf.readUInt8(o);
        case 1:
          return buf.readInt8(o);
        case 2:
          return buf.readUInt16LE(o);
        case 3:
          return buf.readInt16LE(o);
        case 4:
          return buf.readUInt32LE(o);
        case 5:
          return buf.readInt32LE(o);
        case 6:
          return buf.readFloatLE(o);
        case 7:
          return buf.readUInt8(o) !== 0;
        case 10:
          return buf.readBigUInt64LE(o);
        case 11:
          return buf.readBigInt64LE(o);
        default:
          return buf.readDoubleLE(o);
      }
    };
    /** Past `n` bytes, however many chunks they take. */
    const skip = async (n: number) => {
      while (n > 0) {
        await need(1);
        const step = Math.min(n, buf.length - at);
        at += step;
        n -= step;
      }
    };
    const skipList = async (): Promise<void> => {
      const type = await u32();
      const n = await count();
      if (type === 8) for (let i = 0; i < n; i++) await skip(await count());
      else if (type === 9) for (let i = 0; i < n; i++) await skipList();
      else if (SIZE[type]) await skip(n * SIZE[type]);
      else throw new Error(`${file}: a list of unknown type ${type}`);
    };
    await need(4);
    if (buf.toString("latin1", 0, 4) !== "GGUF") throw new Error(`${file}: not a GGUF file`);
    at = 4;
    const version = await u32();
    if (version < 2) throw new Error(`${file}: GGUF version ${version}, too old`);
    await u64(); // its tensors: not read
    const n = await count();
    const settings = new Map<string, Value>();
    for (let i = 0; i < n; i++) {
      const key = await str();
      const type = await u32();
      if (type === 9) await skipList();
      else settings.set(key, await value(type));
    }
    return settings;
  } finally {
    await fh.close();
  }
}

/** effortOff, from the chat template's text (a llamatop run's, from its server's /props). */
export function templateEffortOff(template: string): "off" | "none" {
  // "reasoning_effort not in ('xhigh', 'high', 'low', 'off')"
  const listed = /reasoning_effort\b[^\n]*?not in\s*\(([^)]*)\)/.exec(template)?.[1] ?? "";
  return /'off'/.test(listed) && !/'none'/.test(listed) ? "off" : "none";
}

const efforts = new Map<string, Promise<"off" | "none">>();

/**
 * The reasoning effort that turns the model's thinking off, as its chat template spells it: "off" when the template
 * lists its efforts and "off" is one of them (Qwen4's: xhigh, high, low or off, anything else refused), else "none"
 * (Inkling 2's, which thinks unless told "none"). Once per file, as mtpLayers.
 */
export async function effortOff(file: string): Promise<"off" | "none"> {
  const st = await stat(file).catch(() => null);
  if (!st) return "none";
  const key = `${file}\n${st.size}\n${st.mtimeMs}`;
  let e = efforts.get(key);
  if (!e) {
    e = ggufSettings(file).then(
      (s) => templateEffortOff(String(s.get("tokenizer.chat_template") ?? "")),
      () => "none" as const,
    );
    efforts.set(key, e);
  }
  return await e;
}

const mtps = new Map<string, Promise<number>>();

/**
 * How many layers the model has to guess the next words with (llama.cpp's MTP, `<architecture>.nextn_predict_layers`,
 * what llama.cpp itself reads), 0 none or an unreadable file; once per file (and again when it changes).
 */
export async function mtpLayers(file: string): Promise<number> {
  const st = await stat(file).catch(() => null);
  if (!st) return 0;
  const key = `${file}\n${st.size}\n${st.mtimeMs}`;
  let n = mtps.get(key);
  if (!n) {
    n = ggufSettings(file).then(
      (s) => {
        const arch = String(s.get("general.architecture") ?? "");
        // (Granite Switch puts a router there, not a layer that guesses: llama.cpp refuses it MTP)
        return arch && arch !== "granite-switch" ? Number(s.get(`${arch}.nextn_predict_layers`) ?? 0) : 0;
      },
      () => 0,
    );
    mtps.set(key, n);
  }
  return await n;
}
