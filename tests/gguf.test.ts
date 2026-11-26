import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { writeGguf } from "./_gguf.ts";
import { scratch } from "./_env.ts";
import { ggufSettings, mtpLayers } from "../src/gguf.ts";

test("a model file's settings, its vocabulary skipped over (more than a read's worth of it)", async () => {
  const dir = scratch("gguf");
  const file = join(dir, "model.gguf");
  // 200,000 words: some MB, read in more than one piece
  const words = Array.from({ length: 200_000 }, (_, i) => `word${i}`);
  writeGguf(file, {
    "general.architecture": "qwen35",
    "tokenizer.ggml.tokens": words,
    "tokenizer.ggml.token_type": { i32: words.map(() => 1) },
    "general.tags": [["nested"], ["lists"]],
    "qwen35.block_count": 65,
    "qwen35.nextn_predict_layers": 1,
    "general.finetune": true,
  });
  const s = await ggufSettings(file);
  expect(s.get("general.architecture")).toBe("qwen35");
  expect(s.get("qwen35.block_count")).toBe(65);
  expect(s.get("general.finetune")).toBe(true);
  expect(s.has("tokenizer.ggml.tokens")).toBe(false); // lists left out
  expect(await mtpLayers(file)).toBe(1);
});

test("a model without the layer to guess ahead, one that uses it for something else, and what isn't a model", async () => {
  const dir = scratch("gguf-none");
  const without = join(dir, "without.gguf");
  writeGguf(without, { "general.architecture": "qwen35", "qwen35.block_count": 32 });
  expect(await mtpLayers(without)).toBe(0);
  // (Granite Switch puts a router there: llama.cpp won't guess with it)
  const router = join(dir, "router.gguf");
  writeGguf(router, { "general.architecture": "granite-switch", "granite-switch.nextn_predict_layers": 1 });
  expect(await mtpLayers(router)).toBe(0);
  const text = join(dir, "notes.gguf");
  writeFileSync(text, "not a model");
  await expect(ggufSettings(text)).rejects.toThrow(/not a GGUF/);
  expect(await mtpLayers(text)).toBe(0);
  const cut = join(dir, "cut.gguf");
  writeGguf(cut, { "general.architecture": "qwen35", "qwen35.nextn_predict_layers": 1 });
  writeFileSync(cut, Buffer.from("GGUF\x03\x00\x00\x00", "latin1"));
  expect(await mtpLayers(cut)).toBe(0);
  expect(await mtpLayers(join(dir, "gone.gguf"))).toBe(0);
});
