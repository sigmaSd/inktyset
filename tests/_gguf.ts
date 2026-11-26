// A GGUF file's header, written for the tests: settings (numbers, words, true or false, lists) and no weights.

import { writeFileSync } from "node:fs";

export type Setting = string | number | boolean | Setting[] | { i32: number[] };

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const str = (s: string) => {
  const b = Buffer.from(s, "utf8");
  return Buffer.concat([u64(b.length), b]);
};

/** The value's GGUF type (4 a number, 7 true or false, 8 words, 9 a list), and its bytes. */
function encode(v: Setting): [number, Buffer] {
  if (typeof v === "string") return [8, str(v)];
  if (typeof v === "boolean") return [7, Buffer.from([v ? 1 : 0])];
  if (typeof v === "number") return [4, u32(v)];
  if (Array.isArray(v)) {
    const items = v.map(encode);
    const type = items[0]?.[0] ?? 8;
    return [9, Buffer.concat([u32(type), u64(items.length), ...items.map(([, b]) => b)])];
  }
  const nums = v.i32.map((n) => {
    const b = Buffer.alloc(4);
    b.writeInt32LE(n);
    return b;
  });
  return [9, Buffer.concat([u32(5), u64(nums.length), ...nums])];
}

export function writeGguf(file: string, settings: Record<string, Setting>) {
  const entries = Object.entries(settings);
  const parts: Buffer[] = [Buffer.from("GGUF"), u32(3), u64(0), u64(entries.length)];
  for (const [key, value] of entries) {
    const [type, bytes] = encode(value);
    parts.push(str(key), u32(type), bytes);
  }
  writeFileSync(file, Buffer.concat(parts));
}
