import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as hardware } from "@/app/api/v1/system/hardware/route";
import { buildGguf } from "@/core/gguf.testkit";
import type { Scope } from "@/core/scopes";
import type { ContainerStatus } from "@/server/adapters/types";
import { issueApiToken } from "@/server/auth";
import { createModelBenchmarkLock } from "@/server/benchmark/httpProbe";
import { openDb, runMigrations } from "@/server/db";
import { createModelRepo } from "@/server/repo/models";
import { createTuningRepo } from "@/server/repo/tuning";
import { createRunsRepo } from "@/server/runs";
import { POST as benchmark } from "./benchmark/route";
import { GET as experiments } from "./experiments/route";
import { GET as inspect } from "./inspect/route";
import { GET as preflight } from "./preflight/route";
import { POST as rollback } from "./rollback/route";
import { PUT as update } from "./route";

vi.mock("@/server/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/db")>(), getDb: () => db,
}));
vi.mock("@/server/locators", () => ({
  getHardwareProbe: () => ({ getProfile: profile, sampleGpus }),
  getRuntimeService: () => ({ getRuntimeStatus: runtimeStatus, restartModel }),
  getSharedDockerAdapter: () => ({ runOneShot, status: containerStatus }),
  getPanelModelsRoot: () => dir,
  getModelBenchmarkLock: () => lock,
  getRunsRepo: () => createRunsRepo(db),
  getMetricsCollector: () => ({ nvidiaDevices: () => [] }),
}));
vi.mock("@/server/readiness", () => ({ probeReady: (port: number) => Promise.resolve(port === 19001) }));
vi.mock("@/server/snapshot", () => ({ maybeAutoSnapshot: vi.fn() }));

let db: ReturnType<typeof openDb>;
let dir: string;
const profile = vi.fn(async (_options?: { refresh?: boolean }) => ({ fingerprint: "abcd1234" }));
const sampleGpus = async () => [
  { index: 0, memUsedMib: 450, tempC: 55, powerW: 100 },
  { index: 1, memUsedMib: 900, tempC: 65, powerW: 200 },
];
const restartModel = vi.fn(async (_name: string, _options?: { drain?: boolean }) => ({ id: "new-container" }));
const runOneShot = vi.fn(async () => ({ exitCode: 0, stdout: '[{"avg_ts":42}]', stderr: "", timedOut: false }));
const entry = { model: "demo", container: "llama-server", startedAt: "2020-01-01T00:00:00Z", hostPort: 19001 };
const runtimeStatus = vi.fn(async () => ({ models: [entry] }));
const containerStatus = vi.fn(async (_name: string): Promise<ContainerStatus> => ({
  id: "abc", name: entry.container, state: "running", startedAt: entry.startedAt,
}));
const lock = createModelBenchmarkLock();
const context = { params: Promise.resolve({ name: "demo" }) };

beforeEach(() => {
  db = openDb(":memory:");
  runMigrations(db);
  dir = mkdtempSync(path.join(tmpdir(), "llamapad-tuning-"));
  vi.stubEnv("PANEL_MODELS_HOST", "/srv/models");
  createModelRepo(db).createModel({
    name: "demo", display_name: "Demo", namespace: "main", gguf_file: "demo-00001-of-00002.gguf",
    mmproj_file: "missing.gguf", overrides: { server: { ctx_size: 4096 } },
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function request(method: string, scopes: Scope[], body?: unknown, suffix = "") {
  const token = issueApiToken(db, null, { storePlain: false, scopes });
  return new Request(`http://panel/api/v1/models/demo${suffix}`, {
    method, headers: { authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("调优 API", () => {
  it("硬件画像需要受信任的读取者并接收刷新参数", async () => {
    expect((await hardware(new Request("http://panel/api/v1/system/hardware"))).status).toBe(401);
    expect(await (await hardware(request("GET", ["read"], undefined, "?refresh=1"))).json()).toEqual({
      fingerprint: "abcd1234",
    });
    expect(profile).toHaveBeenCalledWith({ refresh: true });
  });

  it("保存前自动留档，最近快照可通过 Tune Token 恢复并排空重启", async () => {
    expect((await update(request("PUT", ["tune"], { overrides: { server: { ctx_size: 8192 } } }), context)).status).toBe(200);
    const first = createTuningRepo(db).listRevisions("demo", 10);
    expect(first).toEqual([expect.objectContaining({
      overrides: { server: { ctx_size: 4096 } }, actor: expect.stringMatching(/^token:\d+$/),
    })]);
    expect((await rollback(request("POST", ["read"], {}), context)).status).toBe(403);
    const response = await rollback(request("POST", ["tune"], { restart: true, drain: true }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ model: { overrides: { server: { ctx_size: 4096 } } }, restart: { id: "new-container" } });
    expect(restartModel).toHaveBeenCalledWith("demo", { drain: true });
    expect(createTuningRepo(db).listRevisions("demo", 1)[0]?.overrides).toEqual({ server: { ctx_size: 8192 } });
  });

  it("失败的更新不留空快照，回滚拒绝跨模型和特权变更", async () => {
    db.exec("CREATE TRIGGER fail_update BEFORE UPDATE ON models BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
    expect((await update(request("PUT", ["tune"], { overrides: {} }), context)).status).toBe(400);
    const tuning = createTuningRepo(db);
    expect(tuning.listRevisions("demo", 10)).toEqual([]);
    const other = tuning.recordRevision("other", {}, { actor: "session" });
    const privileged = tuning.recordRevision("demo", { docker: { image: "custom:image" } }, { actor: "session" });
    expect((await rollback(request("POST", ["tune"], { revisionId: other.id }), context)).status).toBe(404);
    expect((await rollback(request("POST", ["tune"], { revisionId: privileged.id }), context)).status).toBe(403);
    expect(tuning.listRevisions("demo", 10)).toEqual([privileged]);
  });

  it("inspect 汇总配置、实际端口、同组文件、GGUF 和该模型的账本", async () => {
    const gguf = buildGguf([
      ["general.architecture", { t: 8, v: "llama" }],
      ["llama.block_count", { t: 4, v: 20 }],
      ["llama.embedding_length", { t: 4, v: 2048 }],
      ["tokenizer.chat_template", { t: 8, v: "{{ reasoning_effort }}" }],
    ]);
    writeFileSync(path.join(dir, "demo-00001-of-00002.gguf"), gguf);
    writeFileSync(path.join(dir, "demo-00002-of-00002.gguf"), Buffer.alloc(120));
    const runs = createRunsRepo(db);
    for (let i = 0; i < 11; i++) runs.openRun("demo", null, null);
    runs.openRun("other", null, null);
    createTuningRepo(db).recordRevision("demo", {}, { actor: "session" });

    const response = await inspect(request("GET", ["read"]), context);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({
      model: { name: "demo" },
      effective: {
        server: { ctx_size: 4096 },
        args: expect.arrayContaining(["-m", "/models/demo-00001-of-00002.gguf"]),
      },
      files: {
        gguf: { status: "resolved", shardCount: 2, totalBytes: gguf.length + 120 },
        mmproj: { status: "missing" }, draft: { status: "not_configured" },
      },
      ggufMeta: { embeddingLength: 2048, reasoningEffortSupport: { state: "supported" } },
      runtime: { running: true, hostPort: 19001, ready: true, configStale: true },
      vramEstimate: { totalMib: expect.any(Number) },
      revisions: [{ actor: "session" }], recentExperiments: [],
    });
    expect(payload.preflight).toEqual(await (await preflight(request("GET", ["read"]), context)).json());
    expect(payload.ggufMeta).not.toHaveProperty("chatTemplate");
    expect(payload.recentRuns).toHaveLength(10);
    expect(payload.recentRuns.every((run: { model: string }) => run.model === "demo")).toBe(true);
  });

  it("inspect 用已启动容器的参数确认原生思考参数", async () => {
    const preview = await (await inspect(request("GET", ["read"]), context)).json();
    const nativeArgs = preview.effective.nativeReasoningArgs as string[];
    expect(nativeArgs).toEqual(expect.arrayContaining(["--reasoning", "off"]));
    containerStatus.mockResolvedValueOnce({
      id: "abc", name: entry.container, state: "running", startedAt: entry.startedAt, args: nativeArgs, gpu: "none",
    });
    const payload = await (await inspect(request("GET", ["read"]), context)).json();
    expect(payload.effective.args).toEqual(nativeArgs);
    expect(payload.runtime.args).toEqual(nativeArgs);
  });

  it("执行两种压测并写入实验账本，未授权、非法参数和冲突不启动实验", async () => {
    writeFileSync(path.join(dir, "demo-00001-of-00002.gguf"), Buffer.alloc(16));
    const fetchImpl = vi.fn(async (_url: string) => Response.json({
      timings: { prompt_n: 64, predicted_n: 16, prompt_ms: 200, predicted_ms: 400 },
    }));
    vi.stubGlobal("fetch", fetchImpl);
    expect((await benchmark(request("POST", ["read"], { mode: "http_probe" }), context)).status).toBe(403);
    expect((await benchmark(request("POST", ["tune"], { mode: "llama_bench", args: ["-m"] }), context)).status).toBe(400);
    await lock.run("demo", async () => {
      expect((await benchmark(request("POST", ["tune"], { mode: "http_probe" }), context)).status).toBe(409);
    });
    containerStatus.mockResolvedValueOnce({
      id: "abc", name: entry.container, state: "running", startedAt: entry.startedAt, gpu: "device=1",
    });
    const http = await benchmark(request("POST", ["tune"], { mode: "http_probe", runs: 1 }), context);
    expect(http.status).toBe(200);
    expect(await http.json()).toMatchObject({
      experiment: { mode: "http_probe", hardwareFingerprint: "abcd1234", paramsDiff: { configStale: true } },
      metrics: { genPerSec: { avg: 40 }, gpuPeaks: { memUsedMib: 900, tempC: 65, powerW: 200 } },
    });
    expect(fetchImpl.mock.calls[0]?.[0]).toMatch(/:19001\/completion$/);
    const previous = createTuningRepo(db).recordRevision("demo", { server: { ctx_size: 2048 } }, { actor: "session" });
    createModelRepo(db).updateModel("demo", { overrides: { server: { ctx_size: 4096, split_mode: "none", main_gpu: 1 } } });
    const local = await benchmark(request("POST", ["tune"], { mode: "llama_bench" }), context);
    expect(local.status).toBe(200);
    expect(await local.json()).toMatchObject({
      experiment: { mode: "llama_bench", revisionBeforeId: null }, metrics: { results: [{ avg_ts: 42 }] },
    });
    expect(runOneShot).toHaveBeenCalledWith(expect.objectContaining({ gpu: "device=1" }));
    const history = await (await experiments(request("GET", ["read"]), context)).json();
    expect(history.experiments.map(({ mode }: { mode: string }) => mode)).toEqual(["llama_bench", "http_probe"]);
    expect(history.revisions).toEqual([previous]);
  });
});
