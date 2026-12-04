import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_DEFAULT_CONFIG } from "@/core/config";
import { buildGguf } from "@/core/gguf.testkit";
import { expandScopes, type Scope } from "@/core/scopes";
import { openDb, runMigrations } from "@/server/db";
import { createModelRepo } from "@/server/repo/models";
import { createTuningRepo } from "@/server/repo/tuning";
import { createRunsRepo } from "@/server/runs";
import { createLlamapadMcpServer, type McpDependencies } from ".";

const mock = vi.hoisted(() => ({
  runtime: vi.fn(),
  container: vi.fn(),
  restart: vi.fn(),
  start: vi.fn(),
  logs: vi.fn(),
  ready: vi.fn(),
  snapshot: vi.fn(),
}));
vi.mock("@/server/locators", () => ({
  getHardwareProbe: () => ({ getProfile: async () => ({ fingerprint: "hardware-demo" }) }),
  getRuntimeService: () => ({
    getRuntimeStatus: mock.runtime, restartModel: mock.restart, startModel: mock.start,
  }),
  getSharedDockerAdapter: () => ({ status: mock.container, logs: mock.logs }),
  getLogStore: () => ({ tail: async () => [] }),
  getPanelModelsRoot: () => dir,
  getRunsRepo: () => createRunsRepo(db),
  getMetricsCollector: () => ({
    nvidiaDevices: () => [], nvidiaStatus: () => "unavailable",
    hostDenominators: () => ({}), latestFastSamples: () => ({}), lastCpuCount: () => 12,
  }),
  getMetricsStore: () => ({ queryRange: () => ({}) }),
  getUpstreamMonitor: () => ({ snapshot: () => ({ state: "unknown", lastCheckedAt: null, lastError: null }) }),
}));
vi.mock("@/server/mcp/doctor", () => ({
  getDoctorReport: async () => ({ items: [{ key: "docker", status: "ok" }] }),
}));
vi.mock("@/server/readiness", () => ({ probeReady: mock.ready }));
vi.mock("@/server/snapshot", () => ({ maybeAutoSnapshot: mock.snapshot }));

let db: ReturnType<typeof openDb>;
let dir: string;
const clients: Client[] = [];
const model = "demo";
const entry = { model, container: "llamapad-demo", hostPort: 19001, startedAt: "2022-01-01T00:00:00Z" };

beforeEach(() => {
  db = openDb(":memory:");
  runMigrations(db);
  dir = mkdtempSync(join(tmpdir(), "llamapad-mcp-"));
  vi.stubEnv("PANEL_MODELS_HOST", "/srv/models");
  const repo = createModelRepo(db);
  const defaults = structuredClone(BUILTIN_DEFAULT_CONFIG);
  defaults.server.extra = { parallel: 4 };
  repo.setDefaultConfig(defaults);
  repo.createModel({
    name: model, display_name: "Demo", namespace: "main", gguf_file: "demo.gguf",
    overrides: { docker: { gpu: "all", env: ["PRIVATE_KEY=secret-from-docker"] }, server: { ctx_size: 4096, extra: { parallel: 2, threads: 8 } } },
  });
  writeFileSync(join(dir, "demo.gguf"), buildGguf([
    ["general.architecture", { t: 8, v: "llama" }],
    ["llama.block_count", { t: 4, v: 20 }],
    ["llama.embedding_length", { t: 4, v: 2048 }],
  ]));
  mock.runtime.mockResolvedValue({ models: [], running: null, defaultModel: null, starting: [] });
  mock.container.mockResolvedValue(null);
  mock.ready.mockResolvedValue(false);
  mock.logs.mockResolvedValue("");
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

async function connect(scopes: ReadonlySet<Scope>, extra?: Omit<McpDependencies, "db">) {
  const server = createLlamapadMcpServer({ ok: true, kind: "token", tokenId: 17, scopes }, { db, ...extra });
  const client = new Client({ name: "mcp-test", version: "1.0.0" });
  clients.push(client);
  const [toClient, toServer] = InMemoryTransport.createLinkedPair();
  await server.connect(toServer);
  await client.connect(toClient);
  return client;
}

function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  return client.callTool({ name, arguments: args });
}

function auditEvents() {
  return (db.prepare("SELECT message FROM events WHERE kind = 'mcp.tool_call' ORDER BY id")
    .all() as { message: string }[]).map(({ message }) => JSON.parse(message));
}

describe("Llamapad MCP", () => {
  it("只列出获授权的工具，文件动作和已注册工具执行前再检查权限", async () => {
    const read = await connect(expandScopes(["read"]));
    const listed = (await read.listTools()).tools;
    expect(listed.map(({ name }) => name).sort()).toEqual([
      "events_list", "file_manage", "llama_options_search", "model_get_logs", "model_inspect",
      "model_list", "runtime_status", "system_doctor", "system_get_hardware_profile", "system_get_metrics",
    ]);
    expect(listed.find(({ name }) => name === "system_get_hardware_profile")?.annotations).toMatchObject({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect((await call(read, "model_patch_params", { name: model, serverPatch: { ctx_size: 8192 } })).isError).toBe(true);
    expect((await call(read, "file_manage", { action: "delete", path: "demo.gguf" })).isError).toBe(true);
    const scopes = new Set<Scope>(expandScopes(["tune"]));
    const tuner = await connect(scopes);
    expect((await tuner.listTools()).tools.map(({ name }) => name)).toContain("model_patch_params");
    scopes.delete("tune");
    expect((await call(tuner, "model_patch_params", { name: model, serverPatch: { ctx_size: 8192 } })).isError).toBe(true);
    expect(createModelRepo(db).getModel(model)?.overrides.server?.ctx_size).toBe(4096);
    expect(auditEvents()).toEqual([]);
  });

  it("开放运维和管理员工具，并根据 shell Scope 挂载扩展", async () => {
    const registerShellTools = vi.fn();
    const tuner = await connect(expandScopes(["tune"]), { registerShellTools });
    expect((await tuner.listTools()).tools).toHaveLength(17);
    expect(registerShellTools).not.toHaveBeenCalled();
    const admin = await connect(expandScopes(["ops", "files_write", "container_admin", "shell"]), { registerShellTools });
    expect((await admin.listTools()).tools).toHaveLength(25);
    expect(registerShellTools).toHaveBeenCalledTimes(1);
  });

  it("能检查、只读预演、局部更新、留档并恢复改参前的覆盖值", async () => {
    const client = await connect(expandScopes(["tune"]));
    const serverPatch = { ctx_size: 8192, extra: { parallel: null } };
    const args = { name: model, serverPatch, gpu: "none" };
    const tuning = createTuningRepo(db);
    const preview = await call(client, "model_patch_params", { ...args, dryRun: true });
    expect(preview.structuredContent).toMatchObject({
      valid: true,
      effectiveBefore: { server: { ctx_size: 4096, extra: { parallel: 2, threads: 8 } } },
      effectiveAfter: { server: { ctx_size: 8192, extra: { parallel: 4, threads: 8 } } },
      cliArgsDiff: { before: expect.arrayContaining(["4096"]), after: expect.arrayContaining(["8192"]) },
      vramEstimateBefore: { totalMib: expect.any(Number) },
      vramEstimateAfter: { totalMib: 0 },
      hints: expect.any(Array),
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM gguf_meta").get()).toEqual({ count: 0 });
    expect(tuning.listRevisions(model, 10)).toEqual([]);
    expect(auditEvents()).toEqual([]);
    expect(mock.snapshot).not.toHaveBeenCalled();
    const inspected = await call(client, "model_inspect", { name: model });
    expect(inspected.structuredContent).toMatchObject({
      model: { name: model }, ggufMeta: { architecture: "llama", blockCount: 20 },
    });
    expect(JSON.stringify(inspected)).not.toContain("secret-from-docker");
    const token = "lp_" + "s".repeat(43);
    const changed = await call(client, "model_patch_params", { ...args, reason: `regression test ${token}` });
    expect(changed.structuredContent).toMatchObject({ revisionId: expect.any(Number), changed: true });
    expect(createModelRepo(db).getModel(model)?.overrides.server).toEqual({ ctx_size: 8192, extra: { threads: 8 } });
    expect(tuning.listRevisions(model, 1)[0]).toMatchObject({ actor: "token:17" });
    const { revisionId } = changed.structuredContent as { revisionId: number };
    const restored = await call(client, "tuning_rollback", { name: model, revisionId });
    expect(restored.isError).not.toBe(true);
    expect(createModelRepo(db).getModel(model)?.overrides.server).toEqual({ ctx_size: 4096, extra: { parallel: 2, threads: 8 } });
    expect(auditEvents()).toMatchObject([
      { tool: "model_patch_params", actor: "token:17", target: model },
      { tool: "tuning_rollback", actor: "token:17", target: model },
    ]);
    expect(JSON.stringify(auditEvents())).not.toContain(token);
    expect(mock.snapshot).toHaveBeenCalledTimes(2);
  });

  it("拒绝把容器字段混进参数补丁，且回滚仍走容器护栏", async () => {
    const client = await connect(expandScopes(["tune"]));
    expect((await call(client, "model_patch_params", { name: model, dockerPatch: { image: "evil:test" } })).isError).toBe(true);
    expect((await call(client, "model_patch_params", { name: model, serverPatch: { image: null } })).isError).toBe(true);
    expect((await call(client, "model_patch_params", { name: model, serverPatch: { extra: { mcp_servers_json: "{}" } } })).isError).toBe(true);
    const revision = createTuningRepo(db).recordRevision(model, { docker: { image: "custom:test" } }, { actor: "session" });
    const denied = await call(client, "tuning_rollback", { name: model, revisionId: revision.id });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({ requiredScope: "container_admin" });
    expect(createTuningRepo(db).listRevisions(model, 10)).toHaveLength(1);
    expect(auditEvents()).toContainEqual(expect.objectContaining({ tool: "tuning_rollback", outcome: "error" }));
  });

  it("等待重启就绪，并报告启动日志与容器意外退出", async () => {
    mock.runtime.mockResolvedValue({ models: [entry], running: entry, defaultModel: model, starting: [] });
    mock.container.mockResolvedValueOnce({ id: "new", name: entry.container, state: "running" });
    mock.restart.mockResolvedValue({ id: "new" });
    mock.start.mockResolvedValue({ id: "gone" });
    mock.ready.mockResolvedValueOnce(true);
    mock.logs.mockResolvedValue("loader: offloaded 20/20 layers to GPU\nCUDA0 model buffer size = 51 MiB\n");
    const client = await connect(expandScopes(["tune"]));
    const restarted = await call(client, "model_control", { name: model, action: "restart", drain: true, waitReady: true });
    expect(mock.restart).toHaveBeenCalledWith(model, expect.objectContaining({ drain: true }));
    expect(mock.ready).toHaveBeenCalledWith(entry.hostPort);
    expect(restarted.structuredContent).toMatchObject({ ready: true, startupLogs: { offload: ["loader: offloaded 20/20 layers to GPU"] } });
    const failed = await call(client, "model_control", { name: model, action: "start", waitReady: true });
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toMatchObject({ readiness: "container_exited", startupLogs: expect.any(Object) });
  });

  it("读取四个静态资源和一个模型资源模板", async () => {
    const client = await connect(expandScopes(["read"]));
    const { resources } = await client.listResources();
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resources.map(({ uri }) => uri).sort()).toEqual([
      "llamapad://catalog/llama-options", "llamapad://presets", "llamapad://system/hardware", "llamapad://system/overview",
    ]);
    expect(resourceTemplates).toMatchObject([{ uriTemplate: "llamapad://models/{name}" }]);
    const read = async (uri: string) => {
      const { contents } = await client.readResource({ uri });
      const content = contents[0];
      expect(content?.mimeType).toBe("application/json");
      if (!content || !("text" in content)) throw new Error("资源缺少 JSON 文本");
      return JSON.parse(content.text);
    };
    const [profile, overview, options, presets, inspect] = await Promise.all([
      read("llamapad://system/hardware"), read("llamapad://system/overview"), read("llamapad://catalog/llama-options"),
      read("llamapad://presets"), read(`llamapad://models/${model}`),
    ]);
    expect(profile.fingerprint).toBe("hardware-demo");
    expect(overview).toMatchObject({ models: [], defaultModel: null, doctor: expect.any(Object), metrics: { gpu: expect.any(Object) } });
    expect(options.total).toBe(222);
    expect(Object.values(options.groups).flat()).toHaveLength(222);
    expect(presets).toMatchObject({ builtin: expect.any(Array), custom: [] });
    expect(inspect.model.name).toBe(model);
    expect(JSON.stringify(inspect)).not.toContain("secret-from-docker");
  });

  it("允许局部修改全局设置，同时保护容器配置与 YAML 导出里的凭据", async () => {
    const { fromExportYaml } = await import("@/core/yamlIo");
    const ops = await connect(expandScopes(["ops"]));
    const repo = createModelRepo(db);
    repo.updateModel(model, {
      download: { source: "url", url: "https://example.invalid/demo.gguf?token=download-secret", file: "demo.gguf" },
      overrides: {
        docker: { env: ["PRIVATE_KEY=secret-from-docker"], extra_args: ["--api-key", "secret-from-argv"] },
        server: { extra: { threads: 8, hf_token: "secret-from-hf-option" } },
      },
    });

    const denied = await call(ops, "config_default_patch", { dockerPatch: { image: "custom:image" } });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({ requiredScope: "container_admin" });
    const patch = await call(ops, "config_default_patch", { serverPatch: { extra: { threads: 6 } } });
    expect(patch.isError).not.toBe(true);
    expect(repo.getDefaultConfig().server.extra).toEqual({ parallel: 4, threads: 6 });
    const exported = await call(ops, "config_backup_restore", { action: "export_model_yaml", name: model });
    const { yaml, omittedFields } = (exported.structuredContent ?? {}) as { yaml: string; omittedFields: string[] };
    expect(yaml).not.toMatch(/secret-from-|download-secret|\[redacted\]/);
    expect(omittedFields).toEqual(expect.arrayContaining([
      "models.demo.overrides.docker.env", "models.demo.overrides.docker.extra_args",
      "models.demo.overrides.server.extra.hf_token", "models.demo.download",
    ]));
    expect(fromExportYaml(yaml).models[0]).toMatchObject({ name: model, overrides: { server: { extra: { threads: 8 } } } });
    const importResult = await call(ops, "config_backup_restore", { action: "import_apply", content: yaml, strategy: "overwrite" });
    expect(importResult.isError).toBe(true);
    expect(importResult.structuredContent).toMatchObject({ requiredScope: "container_admin" });
    expect(repo.getModel(model)?.overrides.docker?.env).toEqual(["PRIVATE_KEY=secret-from-docker"]);
  });

  it("运维查询和更新响应省略 Webhook、短上游密钥与 HF 代理凭据", async () => {
    const { createUpstream } = await import("@/server/repo/upstreams");
    createUpstream(db, { name: "other", displayName: "Other", baseUrl: "https://example.invalid", apiKey: "tiny" });
    const ops = await connect(expandScopes(["ops"]));
    const upstreams = await call(ops, "upstream_manage", { action: "list" });
    expect(upstreams.structuredContent).toMatchObject({ upstreams: [{ name: "other", hasApiKey: true, apiKeyTail: null }] });
    expect(JSON.stringify(upstreams)).not.toContain("tiny");
    const updated = await call(ops, "settings_manage", {
      domain: "webhooks", action: "update", patch: {
        channels: [{ id: "hook", type: "telegram", url: "https://example.invalid/url-secret", token: "hook-secret", enabled: false, kinds: [] }],
      },
    });
    expect(updated.structuredContent).toMatchObject({ channels: [{ id: "hook", tokenSet: true }] });
    const hf = await call(ops, "settings_manage", {
      domain: "hf", action: "update", patch: { token: "hf_x", proxy: "http://user:proxy-secret@localhost:7890" },
    });
    expect(hf.structuredContent).toMatchObject({ tokenSet: true, proxy: "http://localhost:7890" });
    expect(JSON.stringify([updated, hf, auditEvents()])).not.toMatch(/url-secret|hook-secret|hf_x|proxy-secret/);
  });

  it("文件工具拒绝别名路径和运行中权重的删除，改名后同步引用", async () => {
    const { existsSync } = await import("node:fs");
    const files = await connect(expandScopes(["files_write"]));
    mock.runtime.mockResolvedValue({ models: [entry], running: entry, defaultModel: model, starting: [] });
    expect((await call(files, "file_manage", { action: "delete", path: "./demo.gguf", force: true })).isError).toBe(true);
    expect((await call(files, "file_manage", { action: "delete", path: "*.gguf", force: true })).isError).toBe(true);
    const blocked = await call(files, "file_manage", { action: "delete", path: "demo.gguf", force: true });
    expect(blocked.structuredContent).toMatchObject({ deleted: [], skipped: [{ path: "demo.gguf", reason: "locked" }] });
    expect(existsSync(join(dir, "demo.gguf"))).toBe(true);

    mock.runtime.mockResolvedValue({ models: [], running: null, defaultModel: null, starting: [] });
    const renamed = await call(files, "file_manage", { action: "rename", from: "demo.gguf", newName: "renamed.gguf" });
    expect(renamed.structuredContent).toMatchObject({ moved: ["renamed.gguf"] });
    expect(createModelRepo(db).getModel(model)?.gguf_file).toBe("renamed.gguf");
    expect(existsSync(join(dir, "renamed.gguf"))).toBe(true);
  });
});
