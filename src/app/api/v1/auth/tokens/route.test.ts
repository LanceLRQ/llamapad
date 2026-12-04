import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_TOKEN_SCOPES } from "@/core/scopes";
import { createSession, getOrCreateSessionSecret, issueApiToken, SESSION_COOKIE } from "@/server/auth";
import { openDb, runMigrations } from "@/server/db";
import { GET, POST } from "./route";

vi.mock("@/server/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/db")>(),
  getDb: () => db,
}));

let db: ReturnType<typeof openDb>;
let cookie: string;

beforeEach(() => {
  vi.useFakeTimers();
  db = openDb(":memory:");
  runMigrations(db);
  cookie = `${SESSION_COOKIE}=${createSession(getOrCreateSessionSecret(db), 600)}`;
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
});

function post(body: unknown) {
  return POST(new Request("http://panel/api/v1/auth/tokens", {
    method: "POST", headers: { cookie }, body: JSON.stringify(body),
  }));
}

describe("API Token 签发", () => {
  it("保存去重后的作用域、计算过期时间并写审计事件", async () => {
    const response = await post({ name: "tuner", scopes: ["read", "tune", "read"], expiresInDays: 7 });
    expect(response.status).toBe(201);
    const { token } = await response.json();
    const result = await GET(new Request("http://panel/api/v1/auth/tokens", { headers: { cookie } }));
    expect(await result.json()).toEqual({ tokens: [{
      id: 1, name: "tuner", createdAt: new Date().toISOString(), tail: token.slice(-4), hasPlain: false,
      scopes: ["read", "tune"], expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), lastUsedAt: null,
    }] });
    expect(db.prepare("SELECT message FROM events WHERE kind = 'auth.token_issue'").get())
      .toEqual({ message: expect.stringContaining("read、tune") });
  });

  it.each([{}, { expiresInDays: null }])("支持不传作用域和永不过期 %j", async (body) => {
    expect((await post(body)).status).toBe(201);
    expect(db.prepare("SELECT scopes, expires_at FROM api_tokens").get()).toEqual({
      scopes: JSON.stringify(LEGACY_TOKEN_SCOPES), expires_at: null,
    });
  });

  it.each([{ scopes: [] }, { scopes: ["bogus"] }, { scopes: "read" }, { scopes: null }])("拒绝非法作用域 %j", async (body) => {
    expect((await post(body)).status).toBe(400);
  });

  it.each([0, -1, 1.5, 3651, "7"])("拒绝非法有效期 %j", async (expiresInDays) => {
    expect((await post({ expiresInDays })).status).toBe(400);
  });

  it("即使 Bearer 具有全部作用域也不能签发令牌", async () => {
    const token = issueApiToken(db, null, { storePlain: false, scopes: [...LEGACY_TOKEN_SCOPES, "shell"] });
    const response = await POST(new Request("http://panel/api/v1/auth/tokens", {
      method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}",
    }));
    expect(response.status).toBe(401);
  });
});
