import { createServer } from "node:http";

/**
 * llamatop's gateway (src/llamatop.ts), as llamatop 0.1.11 answers: its runs with whether each is loaded, a run's
 * /props (Qwen4's template, which takes "off"), the reading, and /models/unload; the key checked.
 */
export async function fakeGateway(loaded: boolean) {
  const asked: Record<string, unknown>[] = [];
  const unloaded: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.headers.authorization !== "Bearer gw") {
        res.writeHead(401);
        return res.end("{}");
      }
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/v1/models")
        return res.end(JSON.stringify({ data: [{ id: "qwen4", meta: { ready: loaded, n_ctx: 32768 } }] }));
      if (url.pathname === "/props")
        return res.end(
          JSON.stringify({
            chat_template: `{%- if reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}${url.searchParams.get("model")}`,
          }),
        );
      if (url.pathname === "/models/unload") {
        unloaded.push(JSON.parse(body).model);
        return res.end('{"success":true}');
      }
      asked.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "$x$" }, finish_reason: "stop" }] })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    asked,
    unloaded,
    close: () => server.close(),
  };
}
