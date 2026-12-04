import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { gpuSchema, modelSchema, partialServerConfigSchema } from "@/core/schemas";
import { builtinPresetServer } from "@/lib/param-presets";
import { ContainerConfigWriteError } from "@/server/containerGuard";
import { chooseDefaultModel } from "@/server/defaultModelChoice";
import { getRuntimeService } from "@/server/locators";
import { createModelRepo } from "@/server/repo/models";
import { createPreset, deletePreset, getPreset, updatePreset } from "@/server/repo/presets";
import { createTuningRepo } from "@/server/repo/tuning";
import { maybeAutoSnapshot } from "@/server/snapshot";
import { maskTokens, McpToolError, readAnnotations, type McpContext } from "../context";
import { assertLlamaConfigWrite } from "../llama-guard";
import { benchmarkBodySchema, benchmarkModel } from "../model-benchmark";
import { controlModel } from "../model-control";
import { buildModelPlan, readModelArtifacts } from "../model-inspect";
import { patchModelOverrides, saveModelPatch } from "../model-patch";
import { rollbackModel } from "../model-rollback";
import { getPresets } from "../resources";

const writeAnnotations = {
  readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
};

export function registerTuningTools(ctx: McpContext): void {
  const { db, principal, tool } = ctx;
  const write = { scope: "tune", annotations: writeAnnotations } as const;
  const nameSchema = modelSchema.shape.name;
  const targetAudit = ({ name }: { name: string }) => ({ target: name });
  const positiveId = z.number().int().positive();
  const limitSchema = z.number().int().min(1).max(100).optional();

  tool("model_patch_params", {
    ...write,
    annotations: { ...writeAnnotations, idempotentHint: true },
    description: "Patch llama-server parameters and GPU selection. Null clears individual overrides. Preview CLI and VRAM changes with dryRun before saving.",
    inputSchema: {
      name: nameSchema, serverPatch: z.record(z.string(), z.unknown()).optional(),
      gpu: gpuSchema.nullable().optional(), dryRun: z.boolean().optional(), reason: z.string().max(500).optional(),
    },
    audit: ({ name, dryRun }) => dryRun ? false : { target: name },
  }, async ({ name, serverPatch, gpu, dryRun, reason }) => {
    const dockerPatch = gpu === undefined ? undefined : { gpu };
    if (!dryRun) return saveModelPatch(ctx, name, reason ?? "model_patch_params", serverPatch, dockerPatch);

    const repo = createModelRepo(db);
    const model = repo.getModel(name);
    if (!model) throw new Error(`模型不存在: ${name}`);
    const defaults = repo.getDefaultConfig();
    const artifacts = await readModelArtifacts(db, model, false);
    const before = buildModelPlan(model, defaults, artifacts);
    try {
      const overrides = patchModelOverrides(principal.scopes, model.overrides, serverPatch, dockerPatch);
      const after = buildModelPlan({ ...model, overrides }, defaults, artifacts);
      const hints = [...after.vramEstimate.notes];
      if (after.merged.server.ubatch_size > after.merged.server.batch_size) hints.push("ubatch_size 大于 batch_size");
      return {
        valid: true,
        effectiveBefore: before.merged, effectiveAfter: after.merged,
        cliArgsDiff: { before: before.spec.args, after: after.spec.args, changed: !isDeepStrictEqual(before.spec.args, after.spec.args) },
        vramEstimateBefore: before.vramEstimate, vramEstimateAfter: after.vramEstimate, hints,
      };
    } catch (error) {
      if (error instanceof ContainerConfigWriteError) throw error;
      return {
        valid: false,
        effectiveBefore: before.merged, effectiveAfter: null, cliArgsDiff: null,
        vramEstimateBefore: before.vramEstimate, vramEstimateAfter: null,
        hints: [error instanceof Error ? error.message : String(error)],
      };
    }
  });

  tool("model_control", {
    ...write,
    annotations: { ...writeAnnotations, destructiveHint: true, openWorldHint: true },
    description: "Start, stop or restart a model. Use drain for production changes and waitReady to return readiness and the last 30 startup log lines.",
    inputSchema: {
      name: nameSchema, action: z.enum(["start", "stop", "restart"]),
      drain: z.boolean().optional(), drainTimeoutMs: z.number().int().min(0).max(2_147_483_647).optional(),
      waitReady: z.boolean().optional(), readyTimeoutSec: z.number().int().positive().max(2_147_483).optional(),
    },
    audit: ({ name, action }) => ({ target: name, action }),
  }, ({ name, action, ...options }, signal) => controlModel(name, action, options, signal));

  tool("runtime_set_default", {
    ...write, annotations: { ...writeAnnotations, idempotentHint: true },
    description: "Set the relay default to a running managed model or an enabled external upstream.",
    inputSchema: { target: z.string().min(1) },
    audit: ({ target }) => ({ target }),
  }, async ({ target }) => {
    const choice = await chooseDefaultModel(db, getRuntimeService(), target);
    if (choice.kind === "upstream-disabled") throw new Error(`外部上游 ${target} 已停用`);
    if (choice.kind === "not-running") throw new Error(choice.message);
    return { defaultModel: target };
  });

  tool("model_benchmark", {
    ...write, annotations: { ...writeAnnotations, openWorldHint: true },
    description: "Benchmark and record an experiment. http_probe measures the running server and accepts concurrency. llama_bench runs a one-shot benchmark.",
    inputSchema: {
      name: nameSchema, mode: z.enum(["http_probe", "llama_bench"]).optional(),
      promptTokens: z.number().int().min(0).max(32768).optional(),
      genTokens: z.number().int().min(0).max(2048).optional(),
      concurrency: z.number().int().min(1).max(8).optional(), runs: z.number().int().min(1).max(5).optional(),
      note: z.string().max(1000).optional(),
    },
    audit: targetAudit,
  }, async ({ name, mode = "http_probe", promptTokens, genTokens, concurrency, runs, note }) => {
    if (mode === "llama_bench" && concurrency !== undefined && concurrency !== 1) {
      throw new Error("concurrency 仅适用于 http_probe");
    }
    const params = benchmarkBodySchema.parse(mode === "http_probe"
      ? { mode, promptTokens, genTokens, concurrency, runs }
      : { mode, p: promptTokens, n: genTokens, r: runs });
    const result = await benchmarkModel(db, name, params, note && maskTokens(note));
    if (result.status >= 400) throw new McpToolError(result.data.error ?? "模型压测失败", result.data);
    return result.data;
  });

  tool("tuning_experiments_list", {
    ...write, annotations: readAnnotations,
    description: "List recent tuning experiments and configuration revisions for a model.",
    inputSchema: { name: nameSchema, limit: limitSchema },
  }, ({ name, limit = 20 }) => {
    if (!createModelRepo(db).getModel(name)) throw new Error(`模型不存在: ${name}`);
    const repo = createTuningRepo(db);
    return { experiments: repo.listExperiments(name, limit), revisions: repo.listRevisions(name, limit) };
  });

  tool("tuning_rollback", {
    ...write, annotations: { ...writeAnnotations, destructiveHint: true, openWorldHint: true },
    description: "Restore a model configuration revision, defaulting to its most recent revision. Optionally restart with drain.",
    inputSchema: { name: nameSchema, revisionId: positiveId.optional(), restart: z.boolean().optional(), drain: z.boolean().optional() },
    audit: targetAudit,
  }, async ({ name, ...input }) => {
    const result = await rollbackModel(db, name, principal, input,
      (before, after) => assertLlamaConfigWrite(principal.scopes, before, after));
    if (result.status >= 400) throw new McpToolError(result.data.error ?? "模型配置回滚失败", result.data);
    return result.data;
  });

  tool("preset_manage", {
    ...write, annotations: { ...writeAnnotations, destructiveHint: true },
    description: "List, create, update, delete and apply parameter presets. Apply copies preset parameters into model overrides and records a revision.",
    inputSchema: {
      action: z.enum(["list", "create", "update", "delete", "apply"]),
      id: z.union([positiveId, z.enum(["conservative", "balanced", "full"])]).optional(),
      name: z.string().min(1).optional(), description: z.string().nullable().optional(),
      server: partialServerConfigSchema.optional(), modelName: nameSchema.optional(),
    },
    audit: ({ action, modelName, id }) => action === "list" ? false : { action, target: modelName ?? id?.toString() },
  }, ({ action, id, name, description, server, modelName }) => {
    if (action === "list") return getPresets(db);
    if (action === "apply") {
      if (id === undefined || modelName === undefined) throw new Error("apply 需要 id 和 modelName");
      const patch = typeof id === "number" ? getPreset(db, id)?.server : builtinPresetServer(id);
      if (!patch) throw new Error(`预设不存在: ${id}`);
      return saveModelPatch(ctx, modelName, `应用参数预设 ${id}`, patch);
    }
    let result;
    if (action === "create") {
      if (name === undefined || server === undefined) throw new Error("create 需要 name 和 server");
      result = createPreset(db, { name, description, server });
    } else {
      if (typeof id !== "number") throw new Error(`${action} 需要自定义预设的数字 id`);
      if (action === "update") result = updatePreset(db, id, { name, description, server });
      else {
        deletePreset(db, id);
        result = { id, deleted: true };
      }
    }
    maybeAutoSnapshot(db);
    return result;
  });
}
