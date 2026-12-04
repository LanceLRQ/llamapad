import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const bridge = fileURLToPath(new URL("./index.mjs", import.meta.url));
// Keep the CLI, pipes and web streams real. The test sandbox cannot bind a loopback port.
const fetchMock = String.raw`
let releaseSlow;
let initialized = false;
globalThis.fetch = async (url, init) => {
  const request = JSON.parse(init.body);
  const { id, method } = request;
  const reply = (result) => Response.json({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize": return reply({ protocolVersion: "2025-06-18" });
    case "notifications/initialized":
      initialized = true;
      return new Response(null, { status: 202 });
    case "accepted": return new Response(null, { status: 202 });
    case "notify": return reply({ ignored: true });
    case "unauthorized": return new Response("Bearer lp_secret", { status: 401 });
    case "bad-response": return Response.json(null);
    case "slow":
      await new Promise((resolve) => { releaseSlow = resolve; });
      return reply("finished");
    case "ping":
      releaseSlow();
      return reply("pong");
    case "sse": {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({ start(controller) {
        controller.enqueue(encoder.encode(": comment\r\nid: 1\r\ndata: \r\n\r"));
        controller.enqueue(encoder.encode('\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\r\n\r\n'));
        controller.enqueue(encoder.encode('event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: '));
        controller.enqueue(encoder.encode(JSON.stringify({ id, result: "模型就绪" }).slice(1) + "\r\n\r\n"));
      } });
      return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    }
    default:
      return reply({ url: String(url), method: init.method, headers: Object.fromEntries(new Headers(init.headers)), request, initialized });
  }
};`;
const preload = `data:text/javascript,${encodeURIComponent(fetchMock)}`;

function runBridge(input: string, args: string[] = []) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(process.execPath, ["--import", preload, bridge, ...args], {
      env: { ...process.env, LLAMAPAD_URL: "http://127.0.0.1:28960/", LLAMAPAD_TOKEN: "lp_secret" },
      timeout: 3500,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || `桥接进程退出（${error.code ?? error.signal}）`));
      else resolve({ stdout, stderr });
    });
    child.stdin?.end(input);
  });
}

function frames(stdout: string): unknown[] {
  if (!stdout) return [];
  expect(stdout.endsWith("\n")).toBe(true);
  return stdout.slice(0, -1).split("\n").map((line) => JSON.parse(line));
}

describe("stdio MCP bridge", () => {
  it("posts with bearer auth and uses the negotiated MCP protocol version", async () => {
    const { stdout, stderr } = await runBridge([
      '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}',
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      '{"jsonrpc":"2.0","id":"tools","method":"tools/list"}',
      "",
    ].join("\n"));

    expect(frames(stdout)).toEqual([
      { jsonrpc: "2.0", id: 0, result: { protocolVersion: "2025-06-18" } },
      {
        jsonrpc: "2.0", id: "tools", result: {
          url: "http://127.0.0.1:28960/api/mcp",
          method: "POST",
          headers: {
            authorization: "Bearer lp_secret",
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": "2025-06-18",
          },
          request: { jsonrpc: "2.0", id: "tools", method: "tools/list" },
          initialized: true,
        },
      },
    ]);
    expect(stderr).toBe("");
  });

  it("lets CLI flags override the environment", async () => {
    const { stdout } = await runBridge('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n', [
      "--url", "https://panel.example", "--token=lp_flag",
    ]);
    expect(frames(stdout)).toMatchObject([{
      result: { url: "https://panel.example/api/mcp", headers: { authorization: "Bearer lp_flag" } },
    }]);
  });

  it("streams SSE data frames and finishes after the matching response", async () => {
    const { stdout, stderr } = await runBridge('{"jsonrpc":"2.0","id":"sse","method":"sse"}\n');
    expect(frames(stdout)).toEqual([
      { jsonrpc: "2.0", method: "notifications/message" },
      { jsonrpc: "2.0", id: "sse", result: "模型就绪" },
    ]);
    expect(stderr).toBe("");
  });

  it("keeps reading stdin while a request is pending", async () => {
    const { stdout } = await runBridge([
      '{"jsonrpc":"2.0","id":"slow","method":"slow"}',
      '{"jsonrpc":"2.0","id":"fast","method":"ping"}',
      "",
    ].join("\n"));
    expect(frames(stdout)).toHaveLength(2);
    expect(frames(stdout)).toEqual(expect.arrayContaining([
      { jsonrpc: "2.0", id: "slow", result: "finished" },
      { jsonrpc: "2.0", id: "fast", result: "pong" },
    ]));
  });

  it("omits stdout frames for notifications and HTTP 202", async () => {
    const { stdout, stderr } = await runBridge([
      '{"jsonrpc":"2.0","method":"notify"}',
      '{"jsonrpc":"2.0","id":1,"method":"accepted"}',
      "",
    ].join("\n"));
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  it("returns correlated JSON-RPC errors and keeps credentials out of diagnostics", async () => {
    const { stdout, stderr } = await runBridge([
      "{invalid",
      '{"jsonrpc":"2.0","id":1,"method":"unauthorized"}',
      '{"jsonrpc":"2.0","id":2,"method":"bad-response"}',
      '{"jsonrpc":"2.0","method":"unauthorized"}',
      "",
    ].join("\n"));
    const messages = frames(stdout);
    expect(messages).toHaveLength(3);
    expect(messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ jsonrpc: "2.0", id: null, error: expect.objectContaining({ code: -32700 }) }),
      expect.objectContaining({ jsonrpc: "2.0", id: 1, error: expect.objectContaining({ code: -32000 }) }),
      expect.objectContaining({ jsonrpc: "2.0", id: 2, error: expect.objectContaining({ code: -32000 }) }),
    ]));
    expect(stderr).toContain("401");
    expect(stdout + stderr).not.toContain("lp_secret");
  });
});
