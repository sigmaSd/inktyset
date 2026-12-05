import { createServer } from "node:http";
import { expect, test } from "vite-plus/test";
import { scratch } from "./_env.ts";
import { fakeGateway } from "./_gateway.ts";
import { type Delta, Model } from "../src/model.ts";

/**
 * A model server on this computer that answers as llama-server does when asked to stream: some thinking, then the
 * text, a token an event, then its timings and usage. `plain`: it ignores "stream" and answers at once.
 */
async function fakeServer(plain = false) {
  const asked: { stream?: boolean; messages: unknown[] }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "m" }] }));
      const ask = JSON.parse(body);
      asked.push(ask);
      if (plain)
        return res.end(
          JSON.stringify({
            choices: [{ message: { content: "$x$" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 50, completion_tokens: 3 },
          }),
        );
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send({ choices: [{ delta: { reasoning_content: "a sum" } }] });
      send({ choices: [{ delta: { content: "$a" } }] });
      send({ choices: [{ delta: { content: " + b$" }, finish_reason: "stop" }] });
      send({
        choices: [],
        timings: { predicted_n: 7, predicted_per_second: 40, prompt_n: 120, prompt_ms: 1500 },
        usage: { prompt_tokens: 900, completion_tokens: 7 },
      });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    asked,
    close: () => server.close(),
  };
}

test("a page is read streamed: its thinking and text as they come; the prompt's time and all its tokens are kept when the engine says them", async () => {
  const srv = await fakeServer();
  try {
    const model = new Model(scratch("model-stream"), () => {});
    model.config = { kind: "server", url: srv.url };
    const signal = new AbortController().signal;
    const page = Buffer.from("page");

    const seen: Delta[] = [];
    const r = await model.read(page, "Read it.", signal, [{ jpeg: Buffer.from("ex"), text: "$e$" }], (d) =>
      seen.push({ ...d }),
    );
    expect(r).toMatchObject({
      text: "$a + b$",
      thinking: "a sum",
      finish: "stop",
      tokens: 7,
      tps: 40,
      promptTokens: 120, // read now (the rest the engine had from the request before)
      promptSecs: 1.5,
      inTokens: 900, // all of it
    });
    expect(srv.asked[0].stream).toBe(true);
    expect(srv.asked[0].messages).toHaveLength(3); // the example asked and answered, then the page
    expect(seen.at(-1)).toEqual({ text: "$a + b$", thinking: "a sum", textTokens: 2, thinkTokens: 1 });

    const plain = await model.read(page, "Read it.", signal);
    expect(srv.asked[1].stream).toBe(true); // without examples too
    expect(plain.text).toBe("$a + b$");
  } finally {
    srv.close();
  }
});

test("a server that ignores the stream and answers at once is read all the same", async () => {
  const srv = await fakeServer(true);
  try {
    const model = new Model(scratch("model-plain"), () => {});
    model.config = { kind: "server", url: srv.url };
    const r = await model.read(Buffer.from("page"), "Read it.", new AbortController().signal);
    expect(r).toMatchObject({ text: "$x$", finish: "stop", tokens: 3, inTokens: 50, promptSecs: null });
  } finally {
    srv.close();
  }
});

test("a llamatop run reads as our engine does, its thinking turned off its template's way, and is stopped only if we started it", async () => {
  const gw = await fakeGateway(false);
  try {
    const model = new Model(scratch("model-llamatop"), () => {});
    model.config = { kind: "llamatop", name: "qwen4", url: gw.url, apiKey: "gw" };
    expect(model.label()).toBe("qwen4 · llamatop");
    expect(await model.missing()).toEqual({ engine: false, model: false });
    const r = await model.read(Buffer.from("page"), "Read it.", new AbortController().signal);
    expect(r.text).toBe("$x$");
    expect(gw.asked[0]).toMatchObject({
      model: "qwen4",
      temperature: 0,
      top_k: 1,
      chat_template_kwargs: { enable_thinking: false, reasoning_effort: "off" },
    });
    await model.stop(); // it wasn't loaded: our asking started it
    expect(gw.unloaded).toEqual(["qwen4"]);
  } finally {
    gw.close();
  }

  const up = await fakeGateway(true);
  try {
    const model = new Model(scratch("model-llamatop-up"), () => {});
    model.config = { kind: "llamatop", name: "qwen4", url: up.url, apiKey: "gw" };
    await model.read(Buffer.from("page"), "Read it.", new AbortController().signal);
    await model.stop(); // the user's, loaded before: it stays
    expect(up.unloaded).toEqual([]);

    // a run llamatop doesn't have, a wrong key: said
    model.config = { kind: "llamatop", name: "nope", url: up.url, apiKey: "gw" };
    await expect(model.ensure()).rejects.toThrow(/no run named/);
    model.config = { kind: "llamatop", name: "qwen4", url: up.url, apiKey: "wrong" };
    await expect(model.ensure()).rejects.toThrow(/refused the key/);
  } finally {
    up.close();
  }
});

/**
 * A server whose model looks closer once, then writes: asked a page, it thinks and calls zoom; given the part
 * (a tool answer), it thinks again and writes. As llamatop's gateway when `ctx` (its run's context), the key not
 * checked; `used`: the prompt's tokens it says it holds.
 */
async function zoomServer(ctx = 0, used = 900) {
  const asked: { tools?: unknown[]; messages: { role: string; content: unknown; tool_calls?: unknown }[] }[] =
    [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/v1/models")
        return res.end(JSON.stringify({ data: [{ id: "m", meta: { ready: true, n_ctx: ctx } }] }));
      if (url.pathname === "/props") return res.end(JSON.stringify({ chat_template: "" }));
      const ask = JSON.parse(body);
      asked.push(ask);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (ask.messages.at(-1).role !== "tool") {
        send({ choices: [{ delta: { reasoning_content: "where?" } }] });
        send({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "z1",
                    type: "function",
                    function: { name: "zoom", arguments: '{"box": [100,' },
                  },
                ],
              },
            },
          ],
        });
        send({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: " 200, 400, 300]}" } }] } }],
        });
        send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      } else {
        send({ choices: [{ delta: { reasoning_content: "seen" } }] });
        send({ choices: [{ delta: { content: "$x_1$" }, finish_reason: "stop" }] });
      }
      send({
        choices: [],
        timings: { predicted_n: 5, predicted_ms: 100, prompt_n: 100, prompt_ms: 1000 },
        usage: { prompt_tokens: used, completion_tokens: 5 },
      });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    asked,
    close: () => server.close(),
  };
}

test("a model that looks closer is shown the part it asked for and goes on; its rounds' thinking and tokens add up", async () => {
  const srv = await zoomServer();
  try {
    const model = new Model(scratch("model-zoom"), () => {});
    model.config = { kind: "server", url: srv.url };
    const looked: number[][] = [];
    const zoomed: number[][] = [];
    const seen: Delta[] = [];
    const r = await model.chat(
      [{ role: "user", content: "read it" }],
      {
        think: true,
        onDelta: (d) => seen.push({ ...d }),
        zoom: {
          look: async (box) => (looked.push(box), { jpeg: Buffer.from("part"), box }),
          onZoom: (box) => zoomed.push(box),
        },
      },
      new AbortController().signal,
    );
    expect(looked).toEqual([[100, 200, 400, 300]]);
    expect(zoomed).toEqual(looked);
    expect(r).toMatchObject({ text: "$x_1$", thinking: "where?\n\nseen", tokens: 10, promptTokens: 200 });
    expect(seen.at(-1)).toMatchObject({ thinking: "where?\n\nseen", text: "$x_1$" });
    expect(srv.asked).toHaveLength(2);
    expect(srv.asked[0].tools).toHaveLength(1);
    const [, call, part] = srv.asked[1].messages;
    expect(call).toMatchObject({ role: "assistant", tool_calls: [{ id: "z1", function: { name: "zoom" } }] });
    expect(part).toMatchObject({
      role: "tool",
      content: [
        { type: "text" },
        {
          type: "image_url",
          image_url: { url: `data:image/jpeg;base64,${Buffer.from("part").toString("base64")}` },
        },
      ],
    });
  } finally {
    srv.close();
  }
});

test("a model whose context has no room for another part is told to write with what it has seen", async () => {
  const srv = await zoomServer(8000, 3000); // 3000 held: a part and the page still to write wouldn't fit in 8000
  try {
    const model = new Model(scratch("model-zoom-full"), () => {});
    model.config = { kind: "llamatop", name: "m", url: srv.url, apiKey: "k" };
    let looked = 0;
    const r = await model.chat(
      [{ role: "user", content: "read it" }],
      {
        think: true,
        onDelta: () => {},
        zoom: { look: async (box) => (looked++, { jpeg: Buffer.from(""), box }) },
      },
      new AbortController().signal,
    );
    expect(looked).toBe(0);
    expect(srv.asked[1].messages.at(-1)).toMatchObject({
      role: "tool",
      content: expect.stringContaining("no more room"),
    });
    expect(r.text).toBe("$x_1$");
  } finally {
    srv.close();
  }
});
