import type Database from "better-sqlite3";
import type { ModelConfig } from "@/core/schemas";

export type BenchmarkMode = "http_probe" | "llama_bench";
type Overrides = NonNullable<ModelConfig["overrides"]>;

export interface ConfigRevision {
  id: number;
  model: string;
  overrides: Overrides;
  reason: string | null;
  actor: string;
  createdAt: number;
}

export interface TuningExperiment {
  id: number;
  model: string;
  revisionBeforeId: number | null;
  revisionAfterId: number | null;
  mode: BenchmarkMode;
  hardwareFingerprint: string | null;
  paramsDiff: unknown;
  metrics: unknown;
  verdict: string;
  note: string | null;
  createdAt: number;
}

interface RecordExperimentInput {
  model: string;
  mode: BenchmarkMode;
  metrics: unknown;
  revisionBeforeId?: number;
  revisionAfterId?: number;
  hardwareFingerprint?: string;
  paramsDiff?: unknown;
  verdict?: string;
  note?: string;
}

type RevisionRow = Omit<ConfigRevision, "overrides"> & { overridesJson: string };
type ExperimentRow = Omit<TuningExperiment, "paramsDiff" | "metrics"> & {
  paramsDiffJson: string | null;
  metricsJson: string;
};

const REVISION_FIELDS = "id, model, overrides_json AS overridesJson, reason, actor, created_at AS createdAt";
const EXPERIMENT_FIELDS = `
  id, model, revision_before_id AS revisionBeforeId, revision_after_id AS revisionAfterId,
  mode, hardware_fingerprint AS hardwareFingerprint, params_diff_json AS paramsDiffJson,
  metrics_json AS metricsJson, verdict, note, created_at AS createdAt
`;

function toRevision({ overridesJson, ...row }: RevisionRow): ConfigRevision {
  return { ...row, overrides: JSON.parse(overridesJson) };
}

function toExperiment({ paramsDiffJson, metricsJson, ...row }: ExperimentRow): TuningExperiment {
  return { ...row, paramsDiff: paramsDiffJson === null ? null : JSON.parse(paramsDiffJson), metrics: JSON.parse(metricsJson) };
}

export function createTuningRepo(db: Database.Database) {
  return {
    recordRevision(model: string, overrides: Overrides, { reason, actor }: { reason?: string; actor: string }) {
      const row = db.prepare(`
        INSERT INTO config_revisions(model, overrides_json, reason, actor, created_at)
        VALUES (?, ?, ?, ?, ?) RETURNING ${REVISION_FIELDS}
      `).get(model, JSON.stringify(overrides), reason ?? null, actor, Date.now()) as RevisionRow;
      return toRevision(row);
    },
    listRevisions(model: string, limit: number) {
      const rows = db.prepare(`
        SELECT ${REVISION_FIELDS} FROM config_revisions WHERE model = ? ORDER BY id DESC LIMIT ?
      `).all(model, limit) as RevisionRow[];
      return rows.map(toRevision);
    },
    getRevision(id: number) {
      const row = db.prepare(`SELECT ${REVISION_FIELDS} FROM config_revisions WHERE id = ?`).get(id) as RevisionRow | undefined;
      return row ? toRevision(row) : null;
    },
    recordExperiment(input: RecordExperimentInput) {
      const row = db.prepare(`
        INSERT INTO tuning_experiments(model, revision_before_id, revision_after_id, mode,
          hardware_fingerprint, params_diff_json, metrics_json, verdict, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${EXPERIMENT_FIELDS}
      `).get(
        input.model, input.revisionBeforeId ?? null, input.revisionAfterId ?? null, input.mode,
        input.hardwareFingerprint ?? null, input.paramsDiff == null ? null : JSON.stringify(input.paramsDiff),
        JSON.stringify(input.metrics), input.verdict ?? "recorded", input.note ?? null, Date.now(),
      ) as ExperimentRow;
      return toExperiment(row);
    },
    listExperiments(model: string, limit: number) {
      const rows = db.prepare(`
        SELECT ${EXPERIMENT_FIELDS} FROM tuning_experiments WHERE model = ? ORDER BY id DESC LIMIT ?
      `).all(model, limit) as ExperimentRow[];
      return rows.map(toExperiment);
    },
    updateExperimentVerdict(id: number, verdict: string, note?: string) {
      return db.prepare("UPDATE tuning_experiments SET verdict = ?, note = COALESCE(?, note) WHERE id = ?")
        .run(verdict, note ?? null, id).changes > 0;
    },
  };
}
