import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { openDb, runMigrations } from "../db";
import { createTuningRepo } from "./tuning";

let db: Database.Database;

beforeEach(() => {
  db = openDb(":memory:");
  runMigrations(db);
});
afterEach(() => db.close());

describe("调优账本", () => {
  it("按模型倒序读取配置快照并解码 overrides", () => {
    const repo = createTuningRepo(db);
    const first = repo.recordRevision("one", { server: { ctx_size: 4096 } }, { actor: "session" });
    repo.recordRevision("two", {}, { actor: "session" });
    const latest = repo.recordRevision("one", {}, { reason: "model.put", actor: "token:3" });
    expect(repo.listRevisions("one", 1)).toEqual([latest]);
    expect(repo.getRevision(first.id)?.overrides).toEqual({ server: { ctx_size: 4096 } });
    expect(repo.getRevision(latest.id)).toMatchObject({ reason: "model.put", actor: "token:3" });
    expect(repo.getRevision(999)).toBeNull();
  });

  it("序列化压测指标和参数，更新结论并遵循快照外键", () => {
    const repo = createTuningRepo(db);
    const before = repo.recordRevision("model", {}, { actor: "session" });
    const experiment = repo.recordExperiment({
      model: "model", mode: "http_probe", revisionBeforeId: before.id, hardwareFingerprint: "abc",
      paramsDiff: { concurrency: 2 }, metrics: { aggregateTokensPerSec: 77 },
    });
    expect(experiment).toMatchObject({
      verdict: "recorded", note: null, paramsDiff: { concurrency: 2 }, metrics: { aggregateTokensPerSec: 77 },
    });
    expect(repo.updateExperimentVerdict(experiment.id, "accepted", "valid sample")).toBe(true);
    expect(repo.updateExperimentVerdict(999, "accepted")).toBe(false);
    db.prepare("DELETE FROM config_revisions WHERE id = ?").run(before.id);
    expect(repo.listExperiments("model", 5)).toEqual([
      { ...experiment, revisionBeforeId: null, verdict: "accepted", note: "valid sample" },
    ]);
    expect(repo.listExperiments("other", 5)).toEqual([]);
  });
});
