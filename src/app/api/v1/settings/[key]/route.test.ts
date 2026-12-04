import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_DEFAULT_CONFIG } from "@/core/config";
import { issueApiToken } from "@/server/auth";
import { openDb, runMigrations } from "@/server/db";
import { GET, PUT } from "./route";

vi.mock("@/server/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/db")>(),
  getDb: () => db,
}));
vi.mock("@/server/snapshot", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/snapshot")>(),
  maybeAutoSnapshot: vi.fn(),
}));

let db: ReturnType<typeof openDb>;

beforeEach(() => {
  db = openDb(":memory:");
  runMigrations(db);
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});

function requestFor(key: string, token: string, value?: string) {
  return new Request(`http://panel/api/v1/settings/${key}`, {
    headers: { authorization: `Bearer ${token}` },
    ...(value === undefined ? {} : { method: "PUT", body: JSON.stringify({ value }) }),
  });
}

describe("GET /api/v1/settings/[key]", () => {
  it.each(["session_secret", "llm_api_key", "outbound_proxy", "webhooks", "toString"])(
    "拒绝读取非白名单键 %s",
    async (key) => {
      db.prepare("INSERT INTO settings(key, value) VALUES (?, ?)").run(key, "private-test-value");
      const token = issueApiToken(db, null, { storePlain: false });
      const response = await GET(requestFor(key, token), { params: Promise.resolve({ key }) });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: expect.stringContaining(key) });
    },
  );

  it.each(["default_config", "auto_snapshot", "onboarding_playground_seen", "repo_readme_landing"])(
    "返回白名单键 %s 的存储值",
    async (key) => {
      db.prepare("INSERT INTO settings(key, value) VALUES (?, ?)").run(key, "stored-value");
      const token = issueApiToken(db, null, { storePlain: false, scopes: ["read"] });
      const response = await GET(requestFor(key, token), { params: Promise.resolve({ key }) });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ key, value: "stored-value" });
    },
  );

  it.each([
    ["auto_snapshot", 200, { key: "auto_snapshot", value: "1" }],
    ["default_config", 200, { key: "default_config", value: JSON.stringify(BUILTIN_DEFAULT_CONFIG) }],
    ["onboarding_playground_seen", 404, { error: expect.any(String) }],
    ["repo_readme_landing", 404, { error: expect.any(String) }],
  ] as const)("保留 %s 未设置时的响应", async (key, status, body) => {
    const token = issueApiToken(db, null, { storePlain: false, scopes: ["read"] });
    const response = await GET(requestFor(key, token), { params: Promise.resolve({ key }) });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(body);
  });
});

describe("PUT /api/v1/settings/default_config", () => {
  it("没有 container_admin 时只允许修改普通字段", async () => {
    const key = "default_config";
    const context = { params: Promise.resolve({ key }) };
    const token = issueApiToken(db, null, { storePlain: false, scopes: ["ops"] });
    const next = structuredClone(BUILTIN_DEFAULT_CONFIG);
    next.docker.host_port += 1;
    expect((await PUT(requestFor(key, token, JSON.stringify(next)), context)).status).toBe(200);

    next.docker.image = "llama:test";
    const response = await PUT(requestFor(key, token, JSON.stringify(next)), context);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "forbidden", requiredScope: "container_admin", fields: ["image"],
    });
  });

  it("修改挂载时校验宿主机根并尊重显式放行配置", async () => {
    vi.stubEnv("PANEL_MODELS_HOST", "/srv/models");
    vi.stubEnv("PANEL_ALLOW_ARBITRARY_MOUNTS", "false");
    const key = "default_config";
    const context = { params: Promise.resolve({ key }) };
    const token = issueApiToken(db, null, { storePlain: false, scopes: ["ops", "container_admin"] });
    const next = structuredClone(BUILTIN_DEFAULT_CONFIG);
    next.docker.model_volume = "/elsewhere/models:/models";
    const response = await PUT(requestFor(key, token, JSON.stringify(next)), context);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_model_volume", message: expect.any(String) });

    vi.stubEnv("PANEL_ALLOW_ARBITRARY_MOUNTS", "true");
    expect((await PUT(requestFor(key, token, JSON.stringify(next)), context)).status).toBe(200);
  });
});
