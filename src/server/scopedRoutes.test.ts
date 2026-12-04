import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_DEFAULT_CONFIG } from "@/core/config";
import type { Scope } from "@/core/scopes";
import { toExportYaml } from "@/core/yamlIo";
import { POST as importConfig } from "@/app/api/v1/import/route";
import { GET as tailLogs } from "@/app/api/v1/logs/tail/route";
import { POST as migrate } from "@/app/api/v1/migrate/bash/route";
import { POST as create } from "@/app/api/v1/models/route";
import { PUT as update } from "@/app/api/v1/models/[name]/route";
import { DELETE as deleteRepo } from "@/app/api/v1/repos/[id]/route";
import { issueApiToken } from "./auth";
import { openDb, runMigrations } from "./db";
import { getDiscoveredMounts, setDiscoveredMounts } from "./mounts";
import { createModelRepo } from "./repo/models";

vi.mock("@/server/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/db")>(),
  getDb: () => db,
}));
vi.mock("@/server/locators", () => ({
  getRuntimeService: () => ({ getRuntimeStatus: async () => ({ models: [], defaultModel: null }) }),
  getPanelModelsRoot: () => "/host-models",
  getSharedDockerAdapter: () => ({ logs: async () => "" }),
  getLogStore: () => ({ tail: async () => [] }),
}));
vi.mock("@/server/snapshot", () => ({ maybeAutoSnapshot: vi.fn() }));

let db: ReturnType<typeof openDb>;
const originalMounts = getDiscoveredMounts();
const model = { name: "demo", display_name: "Demo", gguf_file: "main/demo.gguf", namespace: "main", overrides: {} };
const modelContext = { params: Promise.resolve({ name: model.name }) };

beforeEach(() => {
  db = openDb(":memory:");
  runMigrations(db);
  vi.stubEnv("PANEL_MODELS_HOST", "/srv/models");
  vi.stubEnv("PANEL_ALLOW_ARBITRARY_MOUNTS", "false");
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  setDiscoveredMounts(originalMounts);
});

function request(method: string, path: string, scopes: Scope[], body: unknown) {
  const token = issueApiToken(db, null, { storePlain: false, scopes });
  return new Request(`http://panel/api/v1/${path}`, {
    method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
}

describe("Scoped Token 路由权限", () => {
  it("模型创建需要 ops，写入特权字段还需要 container_admin", async () => {
    expect((await create(request("POST", "models", ["tune"], model))).status).toBe(403);
    const custom = { ...model, overrides: { docker: { image: "llama:test" } } };
    const denied = await create(request("POST", "models", ["ops"], custom));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden", requiredScope: "container_admin", fields: ["image"] });
    expect((await create(request("POST", "models", ["ops", "container_admin"], custom))).status).toBe(201);
  });

  it("调优令牌可改普通参数，等价数组保留，移除特权字段会被拒绝", async () => {
    const repo = createModelRepo(db);
    repo.createModel({ ...model, overrides: { docker: { env: ["X=1"] } } });
    const ordinary = { overrides: { docker: { env: ["X=1"], gpu: "none", host_port: 18081 }, server: { ctx_size: 8192 } } };
    const response = await update(request("PUT", "models/demo", ["tune"], ordinary), modelContext);
    expect(response.status).toBe(200);
    expect(repo.getModel("demo")?.overrides).toEqual(ordinary.overrides);

    const denied = await update(request("PUT", "models/demo", ["tune"], { overrides: {} }), modelContext);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden", requiredScope: "container_admin", fields: ["env"] });
  });

  it("创建和更新都校验宿主机挂载路径，接受已发现的导入根", async () => {
    setDiscoveredMounts([{ host: "/mnt/imports", panel: "/imports" }]);
    const valid = { ...model, overrides: { docker: { model_volume: "/mnt/imports/weights:/models" } } };
    const invalid = { overrides: { docker: { model_volume: "/srv/models-other/weights:/models" } } };
    expect((await create(request("POST", "models", ["ops", "container_admin"], { ...model, ...invalid }))).status).toBe(400);
    expect((await create(request("POST", "models", ["ops", "container_admin"], valid))).status).toBe(201);
    const response = await update(request("PUT", "models/demo", ["tune", "container_admin"], invalid), modelContext);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_model_volume" });
  });

  it("运维令牌可请求删除档案，删除磁盘文件还需要 files_write", async () => {
    const context = { params: Promise.resolve({ id: "1" }) };
    const denied = await deleteRepo(request("DELETE", "repos/1", ["ops"], { deleteFiles: true }), context);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden", requiredScope: "files_write" });
    expect((await deleteRepo(request("DELETE", "repos/1", ["ops"], {}), context)).status).toBe(404);
  });

  it("导入检查将要写入的特权字段，并回滚已写入的默认配置", async () => {
    const defaults = structuredClone(BUILTIN_DEFAULT_CONFIG);
    defaults.server.ctx_size = 8192;
    const custom = { ...model, overrides: { docker: { image: "llama:test" } } };
    const body = { format: "llamapad", content: toExportYaml({ defaults, models: [custom], namespaces: ["main"] }) };
    const denied = await importConfig(request("POST", "import", ["ops"], body));
    expect(denied.status).toBe(403);
    expect(createModelRepo(db).getDefaultConfig()).toEqual(BUILTIN_DEFAULT_CONFIG);
    expect((await importConfig(request("POST", "import", ["ops", "container_admin"], body))).status).toBe(200);
    expect((await importConfig(request("POST", "import", ["ops"], body))).status).toBe(200);
  });

  it("迁移旧 YAML 时变更特权字段也需要 container_admin", async () => {
    const body = { files: [{ name: "default.yaml", content: "docker:\n  image: llama:test\n" }] };
    const denied = await migrate(request("POST", "migrate/bash", ["ops"], body));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden", requiredScope: "container_admin", fields: ["image"] });
    expect(createModelRepo(db).getDefaultConfig()).toEqual(BUILTIN_DEFAULT_CONFIG);
  });

  it("日志 Tail 需要读取权限，非法正则返回 400", async () => {
    const url = "http://panel/api/v1/logs/tail";
    expect((await tailLogs(new Request(url))).status).toBe(401);

    const token = issueApiToken(db, null, { storePlain: false, scopes: ["read"] });
    const headers = { authorization: `Bearer ${token}` };
    const invalid = await tailLogs(new Request(`${url}?filter=%2F%5B%2F`, { headers }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_filter" });

    const response = await tailLogs(new Request(url, { headers }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      model: null, container: null, source: "none", lines: [], totalMatched: 0, truncated: false,
    });
  });
});
