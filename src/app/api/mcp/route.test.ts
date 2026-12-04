import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueApiToken } from "@/server/auth";
import { openDb, runMigrations } from "@/server/db";
import { DELETE, GET, POST } from "./route";

vi.mock("@/server/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/db")>(), getDb: () => db,
}));

let db: ReturnType<typeof openDb>;
beforeEach(() => {
  db = openDb(":memory:");
  runMigrations(db);
});
afterEach(() => db.close());

const url = "http://panel.test/api/mcp";
const protocolVersion = "2025-11-25";

function request(method: string, token?: string, body?: object, headers?: HeadersInit) {
  const reqHeaders = new Headers(headers);
  reqHeaders.set("accept", "application/json, text/event-stream");
  if (token) reqHeaders.set("authorization", `Bearer ${token}`);
  if (body) reqHeaders.set("content-type", "application/json");
  return new Request(url, { method, headers: reqHeaders, body: body && JSON.stringify(body) });
}

describe("/api/mcp", () => {
  it("先对 POST、GET、DELETE 鉴权，并拒绝缺少 read 的 Token", async () => {
    const token = issueApiToken(db, null, { scopes: ["read"], storePlain: false });
    db.prepare("UPDATE api_tokens SET scopes = '[]'").run();
    for (const [method, handle] of [["POST", POST], ["GET", GET], ["DELETE", DELETE]] as const) {
      expect((await handle(request(method))).status).toBe(401);
      expect((await handle(request(method, "wrong-token"))).status).toBe(401);
      expect((await handle(request(method, token))).status).toBe(403);
    }
  });

  it("完成 JSON-RPC 初始化、通知和工具列表，每次请求按当前 Token 裁剪", async () => {
    const tuner = issueApiToken(db, null, { scopes: ["read", "tune"], storePlain: false });
    const reader = issueApiToken(db, null, { scopes: ["read"], storePlain: false });
    const initialized = await POST(request("POST", tuner, {
      jsonrpc: "2.0", id: "init", method: "initialize",
      params: { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }));
    expect(initialized.status).toBe(200);
    expect(initialized.headers.get("mcp-session-id")).toBeNull();
    expect(await initialized.json()).toMatchObject({ id: "init", result: { protocolVersion, serverInfo: { name: "llamapad" } } });
    const headers = { "mcp-protocol-version": protocolVersion };
    const notification = await POST(request("POST", reader, { jsonrpc: "2.0", method: "notifications/initialized" }, headers));
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");
    const message = { jsonrpc: "2.0", id: 2, method: "tools/list" };
    const ids = async (token: string) => {
      const listed = await POST(request("POST", token, message, headers));
      expect(listed.status).toBe(200);
      const payload = await listed.json();
      expect(payload.id).toBe(2);
      return payload.result.tools.map(({ name }: { name: string }) => name);
    };
    expect(await ids(tuner)).toContain("model_patch_params");
    expect(await ids(reader)).not.toContain("model_patch_params");
    const call = await POST(request("POST", reader, {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "llama_options_search", arguments: { limit: 1 } },
    }, headers));
    expect(await call.json()).toMatchObject({ id: 3, result: { structuredContent: { options: [expect.any(Object)] } } });
  });

  it("无状态端点拒绝会话方法和非同源浏览器请求", async () => {
    const tok = issueApiToken(db, null, { scopes: ["read"], storePlain: false });
    for (const [method, handle] of [["GET", GET], ["DELETE", DELETE]] as const) {
      const response = await handle(request(method, tok));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
    const res = await POST(request("POST", tok, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://other.test" }));
    expect(res.status).toBe(403);
  });
});
